import { sanitizeText } from "../shared/sanitize.ts";

/** 目标状态观察/启动扫描首次失败的有界退避档位（保留原自举/扫描共用的 0.5/1/2/5/10 秒）。 */
export const RETRY_BACKOFF_MS = [500, 1_000, 2_000, 5_000, 10_000] as const;
export const RETRY_STEADY_MS = 30_000;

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
  const delays = options.delaysMs ?? RETRY_BACKOFF_MS;
  const steady = options.steadyMs ?? RETRY_STEADY_MS;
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
