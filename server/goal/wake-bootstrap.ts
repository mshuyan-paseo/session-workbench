import { createLeanHostClient } from "@getpaseo/client/node/lean";
import { redactResidualEmails, sanitizeText } from "../../shared/sanitize.ts";
import {
  assertResolutionReady,
  createSanitizedSdkLogger,
  resolveLocalDaemonCandidates,
  resolvePaseoHome,
  strictOwnerValidator,
} from "../local-daemon-connection.ts";

/**
 * 派单147-S B-1：宿主只在 hook / RPC context 里给 PaseoApi，插件启动时没有直接公开的
 * PaseoApi 启动入口。因此贡献完成后由官方 lean client 回连本机 daemon，只调用本插件自己的
 * goal.wake（内部 RPC）；处理器仅执行 bind(context.paseo)。这条连接绝不发消息/读写会话/订阅，
 * 不会把合成续跑伪装成真实用户消息。
 */
export const GOAL_WAKE_BACKOFF_MS = [500, 1_000, 2_000, 5_000, 10_000] as const;
export const GOAL_WAKE_STEADY_MS = 30_000;

export interface RetrySchedulerOptions {
  label: string;
  /** true=已完成无需重试；false/reject=本次失败按退避再试。 */
  attempt: () => Promise<boolean>;
  isCancelled: () => boolean;
  log?: (line: string) => void;
  setTimer?: (callback: () => void, ms: number) => number;
  clearTimer?: (handle: number) => void;
  delaysMs?: readonly number[];
  steadyMs?: number;
  /** 测试观测用：每次失败回调（attemptNumber 从 1 起）。 */
  onFailure?: (attemptNumber: number, error: unknown) => void;
}

export interface RetryScheduler {
  start(): void;
  stop(): Promise<void>;
  readonly attempts: number;
  readonly failures: number;
}

/**
 * 有界退避：第1次失败后 delays[0]，依次…超过后每次 steadyMs；成功或取消即停。
 * 日志只在首次失败及每第10次失败输出（经脱敏）。dispose 同步取消定时器并等待在途 attempt settle。
 */
export function createRetryScheduler(options: RetrySchedulerOptions): RetryScheduler {
  const delays = options.delaysMs ?? GOAL_WAKE_BACKOFF_MS;
  const steady = options.steadyMs ?? GOAL_WAKE_STEADY_MS;
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms) as unknown as number);
  const clearTimer = options.clearTimer ?? ((handle: number) => clearTimeout(handle));
  let stopped = false;
  let timer: number | null = null;
  let inFlight: Promise<void> | null = null;
  let attempts = 0;
  let failures = 0;

  const schedule = (delay: number) => {
    if (stopped || options.isCancelled()) return;
    timer = setTimer(() => {
      timer = null;
      if (stopped || options.isCancelled()) return;
      run();
    }, Math.max(0, delay));
  };

  const run = () => {
    if (stopped || options.isCancelled() || inFlight !== null) return;
    attempts += 1;
    let succeeded = false;
    inFlight = (async () => {
      try {
        const ok = await options.attempt();
        if (ok) { succeeded = true; return; }
        throw new Error("attempt returned false");
      } catch (error) {
        if (stopped || options.isCancelled()) return;
        failures += 1;
        options.onFailure?.(failures, error);
        if (options.log && (failures === 1 || failures % 10 === 0)) {
          try { options.log(`${options.label}失败（非致命，第${failures}次，将退避重试）：${sanitizeText(error)}`); } catch { /* log must not break retry */ }
        }
      } finally {
        inFlight = null;
        if (!succeeded && !stopped && !options.isCancelled()) {
          const delay = failures <= delays.length ? delays[failures - 1]! : steady;
          schedule(delay);
        }
      }
    })();
  };

  return {
    start() {
      if (stopped || options.isCancelled()) return;
      // 让 contribute 先完成注册再发起首个异步尝试；不阻塞插件启动。
      void Promise.resolve().then(() => { if (!stopped && !options.isCancelled()) run(); });
    },
    async stop() {
      stopped = true;
      if (timer !== null) { clearTimer(timer); timer = null; }
      while (inFlight) await inFlight.catch(() => {});
    },
    get attempts() { return attempts; },
    get failures() { return failures; },
  };
}

export interface LocalWakeOptions {
  env?: Record<string, string | undefined>;
  clientId?: string;
  connectTimeoutMs?: number;
  /** 测试注入：替换整个唤醒调用。 */
  wake?: (signal: AbortSignal) => Promise<boolean>;
  createClient?: typeof createLeanHostClient;
}

/**
 * 默认唤醒：共享 local-daemon-connection 解析唯一合法的本机 loopback 候选（owner IPC 记录
 * 只用于校验优先级；lean client 走已验证的回环 TCP），连接后只调用本插件 goal.wake，finally 立刻断开。
 * 绝不调用 send/list 订阅/元数据读写。
 */
export function createLocalGoalWake(options: LocalWakeOptions = {}): (signal: AbortSignal) => Promise<boolean> {
  if (options.wake) return options.wake;
  const env = options.env ?? process.env;
  const home = resolvePaseoHome(env);
  let seq = 0;
  return async (signal: AbortSignal) => {
    if (signal.aborted) throw new Error("goal wake aborted");
    const resolution = resolveLocalDaemonCandidates(home, strictOwnerValidator);
    // 当前 Paseo 0.22.4 的 --home 隔离/多机环境都写 pid.listen 或 config listen；无合法回环候选时按未就绪重试。
    if (!resolution.fallbackListen) assertResolutionReady(resolution);
    const endpoint = resolution.fallbackListen as string;
    if (signal.aborted) throw new Error("goal wake aborted");
    const factory = options.createClient ?? createLeanHostClient;
    // 共享母版 logger 已脱敏/限长/限流；sink 再叠加本地残余邮箱兜底（覆盖句末标点紧邻邮箱的普通文本）。
    const logger = createSanitizedSdkLogger({
      sink: (line, level) => {
        const safe = redactResidualEmails(line);
        if (level === "error") console.error(safe);
        else if (level === "warn") console.warn(safe);
        else if (level === "info") console.info(safe);
        else console.debug(safe);
      },
    });
    const client = factory(endpoint, {
      clientId: `${options.clientId ?? "session-workbench-goal-wake"}-${process.pid}-${++seq}`,
      clientType: "cli",
      connectTimeoutMs: options.connectTimeoutMs ?? 3_000,
      reconnect: { enabled: false },
      // 派单 207-A：自建 lean client 同样注入共享母版的脱敏/限长/稳定键限流 SDK logger，
      // 不让 SDK 默认 console logger 绕过本仓统一日志漏斗直写原始 Error/路径/邮箱。
      logger,
    });
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      try { await client.close(); } catch { /* best effort */ }
    };
    const onAbort = () => { void close(); };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await client.connect();
      if (signal.aborted) throw new Error("goal wake aborted");
      // 仅此一次自有内部 RPC；无输入空对象，返回是否已绑定。绝不发送消息/读写会话/订阅。
      const bound = await (client as unknown as { invokePluginRpc: (pluginId: string, method: string, input: unknown) => Promise<unknown> })
        .invokePluginRpc("session-workbench", "session-workbench.goal.wake", {});
      return bound === true;
    } finally {
      signal.removeEventListener("abort", onAbort);
      await close();
    }
  };
}
