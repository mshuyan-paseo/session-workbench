import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { dirname, join } from "node:path";
import { resolvePaseoHome } from "../paseo-home.ts";

/**
 * R37（派单 107-C）：切号守卫读取器（目标引擎侧，零三方运行依赖）。
 *
 * 读取 antigravity-accounts 原子写入的 `<PASEO_HOME>/plugin-data/antigravity-accounts/switch-guard.json`，
 * 让目标引擎在真实切号期间暂缓一切合成续跑/接力/重试，落定后按权威快照按需续跑。
 *
 * fail-open 铁律（绝不永久锁死目标模式）：文件不存在、读取失败、JSON 非法、version/provider
 * 不符、字段类型非法、写入进程 PID 已死、心跳陈旧，一律返回 false。仅三种真实约束返回 true：
 *   1. active 且相位为 draining/switching/reloading/resuming；
 *   2. 关闸且该会话不在已核验放行名单（覆盖 recovery 阶段未核验会话）；
 *   3. 该会话仍在切号插件自己的待续跑名单（等待其续跑/补发落定，避免重复续跑）。
 *
 * watchAgent 仅在有会话因切号被暂缓时启动：目录级 fs.watch（容错不可用环境）+ 有界 1500ms
 * 轮询兜底（防跨平台/原子 rename 丢事件）；busy→idle 经短去抖二次确认后自动释放并回调。
 * 无暂缓会话时零常驻轮询、零文件句柄。路径/时钟/PID 存活检测均可注入用于确定性单测。
 */

export const STALE_GUARD_TTL_MS = 5 * 60_000;
export const RESUME_SETTLE_TTL_MS = 90_000;

const DEFAULT_POLL_MS = 1500;
const DEFAULT_DEBOUNCE_MS = 350;
const BUSY_PHASES = new Set(["draining", "switching", "reloading", "resuming"]);
const ALL_PHASES = new Set(["idle", "draining", "switching", "reloading", "resuming", "recovery"]);

export interface SwitchGuardOptions {
  /** 显式守卫文件路径（测试注入）；缺省按 PASEO_HOME 解析插件数据目录。 */
  filePath?: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => number;
  clearTimer?: (handle: number) => void;
  /** PID 存活检测注入；默认 process.kill(pid, 0)，ESRCH 为死，EPERM（跨权限）视为存活。 */
  isPidAlive?: (pid: number) => boolean;
  pollIntervalMs?: number;
  settleDebounceMs?: number;
  log?: (message: string) => void;
}

export type SwitchGuardStatus = "idle" | "switching" | "quota_wait";

/** 派单 145（设计四点五.9）：账号插件在确实换到另一账号且事务成功后写出的持久切号事实（不含账号信息）。 */
export interface SwitchGuardLastSwitch {
  id: string;
  at: number;
}

/** 派单147-S B-2：引擎绑定后的常驻切号观察事件（全局一份，不对每个会话分别订阅）。 */
export type SwitchGuardObservation =
  | { kind: "id-changed" }
  | { kind: "status"; status: "switching" | "quota_wait" }
  | { kind: "settled" };

export interface SwitchGuard {
  isBusy(provider: string, agentId: string): boolean;
  /** 派单 109-B（F4）：三态权威——idle 放行 / switching 切号进行中 / quota_wait 全耗尽等待额度恢复。 */
  status(provider: string, agentId: string): SwitchGuardStatus;
  /**
   * 派单 145：读取账号插件持久化的最近一次成功切号编号（switch-guard.json 可选字段 lastSwitch）。
   * 旧写入器缺省/非法/非 antigravity 文件一律 null；它是历史事实，不随心跳陈旧或进程退出消失，
   * 插件重启后仍可补判。守卫忙闲只决定“此刻能否处理”，由引擎另行查询 status。
   */
  lastSwitch(provider: string, agentId: string): SwitchGuardLastSwitch | null;
  /**
   * 派单147-S B-2：常驻守卫观察。目录 fs.watch + 1500ms 轮询兜底（与旧兼容接口共用同一轮循环）。
   * - lastSwitch.id 变化且文件仍忙：立即 id-changed；若已空闲：经 settleDebounceMs 去抖二次确认后 settled。
   * - 忙→空闲落定：经 settleDebounceMs 二次确认后 settled；去抖内回到忙则取消。
   * - switching ↔ quota_wait / 进入 quota_wait：立即 status。
   * 返回取消函数；无订阅（且无旧 watchAgent 订阅）时零轮询零句柄。
   */
  observe(listener: (event: SwitchGuardObservation) => void): () => void;
  /** 旧兼容适配；GoalEngine 已改用全局 observe，不再按会话调用。 */
  watchAgent(
    agentId: string,
    provider: string,
    onSettled: () => void,
    onStatusChange?: (status: "switching" | "quota_wait") => void,
  ): void;
  unwatchAgent(agentId: string): void;
  dispose(): void;
}

interface GuardFile {
  active: boolean;
  phase: string;
  gateBlocked: boolean;
  allowedAgentIds: string[];
  pendingResumeAgentIds: string[];
  updatedAt: number;
  pid: number;
  quotaWaiting: boolean;
  lastSwitch: SwitchGuardLastSwitch | null;
}

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** 严格解析守卫文件：任何非法形状一律 null（fail-open），绝不抛错。 */
function parseGuardFile(raw: string): GuardFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const v = parsed as Record<string, unknown>;
  if (v.version !== 1 || v.provider !== "antigravity") return null;
  if (typeof v.pid !== "number" || !Number.isSafeInteger(v.pid) || v.pid <= 0) return null;
  if (typeof v.epoch !== "string") return null;
  if (typeof v.active !== "boolean" || typeof v.gateBlocked !== "boolean") return null;
  if (typeof v.phase !== "string" || !ALL_PHASES.has(v.phase)) return null;
  if (!isStringArray(v.allowedAgentIds) || !isStringArray(v.pendingResumeAgentIds)) return null;
  if (v.txId !== null && typeof v.txId !== "string") return null;
  if (typeof v.updatedAt !== "number" || !Number.isFinite(v.updatedAt)) return null;
  // 派单 109-B（F4）：可选布尔 quotaWaiting——非布尔按非法文件 fail-open，缺省 false 兼容旧写入器。
  if (v.quotaWaiting !== undefined && typeof v.quotaWaiting !== "boolean") return null;
  // 派单 145：可选 lastSwitch 持久切号编号——旧写入器缺省 null；出现但形状非法同样 fail-open。
  let lastSwitch: SwitchGuardLastSwitch | null = null;
  if (v.lastSwitch !== undefined) {
    if (!v.lastSwitch || typeof v.lastSwitch !== "object" || Array.isArray(v.lastSwitch)) return null;
    const candidate = v.lastSwitch as Record<string, unknown>;
    if (typeof candidate.id !== "string" || candidate.id.trim().length === 0 || candidate.id.length > 256) return null;
    if (typeof candidate.at !== "number" || !Number.isFinite(candidate.at)) return null;
    lastSwitch = { id: candidate.id, at: candidate.at };
  }
  return {
    active: v.active,
    phase: v.phase,
    gateBlocked: v.gateBlocked,
    allowedAgentIds: v.allowedAgentIds,
    pendingResumeAgentIds: v.pendingResumeAgentIds,
    updatedAt: v.updatedAt,
    pid: v.pid,
    quotaWaiting: v.quotaWaiting === true,
    lastSwitch,
  };
}

export function createSwitchGuard(options: SwitchGuardOptions = {}): SwitchGuard {
  const filePath = options.filePath
    ?? join(resolvePaseoHome(options.env ?? process.env), "plugin-data", "antigravity-accounts", "switch-guard.json");
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms) as unknown as number);
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
  const pidAlive = options.isPidAlive ?? defaultPidAlive;
  const pollMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
  const debounceMs = options.settleDebounceMs ?? DEFAULT_DEBOUNCE_MS;
  const log = options.log ?? (() => {});

  let disposed = false;
  let pollTimer: number | null = null;
  let dirWatcher: FSWatcher | null = null;
  let globalListener: ((event: SwitchGuardObservation) => void) | null = null;
  let globalStatus: SwitchGuardStatus = "idle";
  let globalLastSwitchId: string | null = null;
  let globalDebounce: number | null = null;
  const watchers = new Map<string, {
    provider: string;
    onSettled: () => void;
    onStatusChange?: (status: "switching" | "quota_wait") => void;
    lastStatus: SwitchGuardStatus;
    debounce: number | null;
  }>();

  function readValid(): GuardFile | null {
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      return null;
    }
    return parseGuardFile(raw);
  }

  /**
   * 派单 109-B（F4）三态权威（fail-open 铁律不变：缺失/损坏/非法/PID 死/陈旧/非 antigravity 一律 idle）：
   *  - switching：active 四相位，或关闸未放行，或（非 quotaWaiting 的）待续跑名单在 90s settle TTL 内；
   *  - quota_wait：!active && !gateBlocked && quotaWaiting===true && 待续跑名单含该会话，5min 心跳 TTL 内
   *    （全耗尽 wait 期间写侧 30s 心跳保鲜，诚实展示等待额度恢复而非假黄接力中）；
   *  - idle：其余全部。isBusy === status !== "idle"，watchAgent 在两种 busy 态均保持武装。
   */
  function status(provider: string, agentId: string): "idle" | "switching" | "quota_wait" {
    if (provider !== "antigravity" && !provider.startsWith("antigravity/")) return "idle";
    const file = readValid();
    if (!file) return "idle";
    if (!pidAlive(file.pid)) return "idle";
    const age = now() - file.updatedAt;
    if (file.active && BUSY_PHASES.has(file.phase)) {
      return age > STALE_GUARD_TTL_MS ? "idle" : "switching";
    }
    if (file.gateBlocked && !file.allowedAgentIds.includes(agentId)) {
      return age > STALE_GUARD_TTL_MS ? "idle" : "switching";
    }
    if (!file.active && !file.gateBlocked && file.quotaWaiting && file.pendingResumeAgentIds.includes(agentId)) {
      return age > STALE_GUARD_TTL_MS ? "idle" : "quota_wait";
    }
    // 仅 pendingResume 形态（切号已结束、闸门已开、只剩待续跑落定）用更短的 settle TTL。
    if (!file.quotaWaiting && file.pendingResumeAgentIds.includes(agentId)) {
      return age > RESUME_SETTLE_TTL_MS ? "idle" : "switching";
    }
    return "idle";
  }

  function isBusy(provider: string, agentId: string): boolean {
    return status(provider, agentId) !== "idle";
  }

  /** 文件级三态（全局观察不区分待续跑名单里的具体 agentId；任一 pending 都算切号未落定）。 */
  function globalFileStatus(file: GuardFile | null): SwitchGuardStatus {
    if (!file) return "idle";
    if (!pidAlive(file.pid)) return "idle";
    const age = now() - file.updatedAt;
    if (file.active && BUSY_PHASES.has(file.phase)) return age > STALE_GUARD_TTL_MS ? "idle" : "switching";
    if (file.gateBlocked) return age > STALE_GUARD_TTL_MS ? "idle" : "switching";
    if (!file.active && !file.gateBlocked && file.quotaWaiting && file.pendingResumeAgentIds.length > 0) return age > STALE_GUARD_TTL_MS ? "idle" : "quota_wait";
    if (!file.active && !file.gateBlocked && !file.quotaWaiting && file.pendingResumeAgentIds.length > 0) return age > RESUME_SETTLE_TTL_MS ? "idle" : "switching";
    return "idle";
  }

  function emitGlobal(event: SwitchGuardObservation): void {
    try { globalListener?.(event); } catch { /* 阅读器不因消费者回调异常而崩溃 */ }
  }

  function scheduleGlobalSettle(): void {
    if (disposed || !globalListener || globalDebounce !== null) return;
    globalDebounce = setTimer(() => {
      globalDebounce = null;
      if (disposed || !globalListener) return;
      const file = readValid();
      const nextStatus = globalFileStatus(file);
      const nextId = file?.lastSwitch?.id ?? null;
      if (nextStatus !== "idle") {
        const previous = globalStatus;
        const changed = previous !== nextStatus;
        globalStatus = nextStatus;
        globalLastSwitchId = nextId;
        if (changed && (nextStatus === "quota_wait" || previous !== "idle")) emitGlobal({ kind: "status", status: nextStatus });
        return;
      }
      globalStatus = "idle";
      globalLastSwitchId = nextId;
      emitGlobal({ kind: "settled" });
    }, debounceMs);
  }

  function checkGlobal(): void {
    if (!globalListener || disposed) return;
    const file = readValid();
    const nextStatus = globalFileStatus(file);
    const nextId = file?.lastSwitch?.id ?? null;
    const idChanged = nextId !== globalLastSwitchId;
    if (nextStatus !== "idle") {
      if (globalDebounce !== null) { clearTimer(globalDebounce); globalDebounce = null; }
      const previous = globalStatus;
      const changed = previous !== nextStatus;
      globalStatus = nextStatus;
      globalLastSwitchId = nextId;
      if (idChanged) emitGlobal({ kind: "id-changed" });
      else if (changed && (nextStatus === "quota_wait" || previous !== "idle")) emitGlobal({ kind: "status", status: nextStatus });
      return;
    }
    if (idChanged) globalLastSwitchId = nextId;
    if (idChanged || globalStatus !== "idle") {
      // 空闲下新编号或忙→空闲：沿用现有短去抖二次确认，由 settled 统一驱动一次全目标 reconcile。
      scheduleGlobalSettle();
    } else {
      globalStatus = "idle";
    }
  }

  function observe(listener: (event: SwitchGuardObservation) => void): () => void {
    if (disposed) return () => {};
    globalListener = listener;
    globalStatus = "idle";
    globalLastSwitchId = readValid()?.lastSwitch?.id ?? null;
    if (globalDebounce !== null) { clearTimer(globalDebounce); globalDebounce = null; }
    ensurePolling();
    checkGlobal();
    return () => {
      if (globalListener !== listener) return;
      globalListener = null;
      if (globalDebounce !== null) { clearTimer(globalDebounce); globalDebounce = null; }
      globalStatus = "idle";
      globalLastSwitchId = null;
      if (watchers.size === 0) stopPolling();
    };
  }

  /**
   * 派单 145：持久切号事实读取。只受文件形状/版本/provider 与“是否 antigravity”约束；
   * 不检查 PID 存活、心跳 TTL 或忙闲相位（那些只决定此刻能否发消息），以便落定后/插件重启后补判。
   */
  function lastSwitch(provider: string, agentId: string): SwitchGuardLastSwitch | null {
    void agentId;
    if (provider !== "antigravity" && !provider.startsWith("antigravity/")) return null;
    const file = readValid();
    return file ? file.lastSwitch : null;
  }

  function stopPolling(): void {
    if (pollTimer !== null) { clearTimer(pollTimer); pollTimer = null; }
    if (dirWatcher) { dirWatcher.close(); dirWatcher = null; }
  }

  function ensurePolling(): void {
    if (disposed || pollTimer !== null || (watchers.size === 0 && !globalListener)) return;
    pollTimer = setTimer(() => {
      pollTimer = null;
      if (watchers.size > 0) checkAll();
      checkGlobal();
      ensurePolling();
    }, pollMs);
    // 目录级 watch 加速感知（原子 rename 在部分平台丢事件，轮询兜底）；不可用环境静默降级。
    if (!dirWatcher) {
      const dir = dirname(filePath);
      try {
        if (existsSync(dir)) {
          const watcher = watch(dir, () => { if (watchers.size > 0) checkAll(); checkGlobal(); });
          watcher.on("error", () => {
            if (dirWatcher === watcher) dirWatcher = null;
            watcher.close();
          });
          dirWatcher = watcher;
        }
      } catch (error) {
        log(`切号守卫目录监听不可用（降级为轮询）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  function evaluate(agentId: string, watcher: {
    provider: string;
    onSettled: () => void;
    onStatusChange?: (status: "switching" | "quota_wait") => void;
    lastStatus: SwitchGuardStatus;
    debounce: number | null;
  }): void {
    const current = status(watcher.provider, agentId);
    if (current !== "idle") {
      const prev = watcher.lastStatus;
      watcher.lastStatus = current;
      if (watcher.debounce !== null) { clearTimer(watcher.debounce); watcher.debounce = null; }
      // SW-01：switching ↔ quota_wait 跃迁时立即回调通知引擎 reconcile，保留 watcher 不取消。
      if (prev !== "idle" && prev !== current) watcher.onStatusChange?.(current);
      return;
    }
    if (watcher.debounce !== null) return;
    // busy→idle（或注册时已落定的竞态）：短去抖后二次确认仍 idle 才释放回调。
    watcher.debounce = setTimer(() => {
      watcher.debounce = null;
      if (disposed || watchers.get(agentId) !== watcher) return;
      const rechecked = status(watcher.provider, agentId);
      if (rechecked !== "idle") {
        const prev = watcher.lastStatus;
        watcher.lastStatus = rechecked;
        if (prev !== "idle" && prev !== rechecked) watcher.onStatusChange?.(rechecked);
        return;
      }
      watcher.lastStatus = "idle";
      unwatchAgent(agentId);
      watcher.onSettled();
    }, debounceMs);
  }

  function checkAll(): void {
    for (const [agentId, watcher] of [...watchers]) evaluate(agentId, watcher);
  }

  function watchAgent(
    agentId: string,
    provider: string,
    onSettled: () => void,
    onStatusChange?: (status: "switching" | "quota_wait") => void,
  ): void {
    if (disposed) return;
    const existing = watchers.get(agentId);
    if (existing) {
      existing.provider = provider;
      existing.onSettled = onSettled;
      existing.onStatusChange = onStatusChange;
    } else {
      watchers.set(agentId, { provider, onSettled, onStatusChange, lastStatus: status(provider, agentId), debounce: null });
    }
    ensurePolling();
    evaluate(agentId, watchers.get(agentId)!);
  }

  function unwatchAgent(agentId: string): void {
    const watcher = watchers.get(agentId);
    if (!watcher) return;
    if (watcher.debounce !== null) clearTimer(watcher.debounce);
    watchers.delete(agentId);
    if (watchers.size === 0 && !globalListener) stopPolling();
  }

  function dispose(): void {
    disposed = true;
    for (const watcher of watchers.values()) {
      if (watcher.debounce !== null) clearTimer(watcher.debounce);
    }
    watchers.clear();
    globalListener = null;
    if (globalDebounce !== null) { clearTimer(globalDebounce); globalDebounce = null; }
    globalStatus = "idle";
    globalLastSwitchId = null;
    stopPolling();
  }

  return { isBusy, status, lastSwitch, observe, watchAgent, unwatchAgent, dispose };
}
