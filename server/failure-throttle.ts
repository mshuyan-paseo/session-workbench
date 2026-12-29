import { sanitizeText } from "../shared/sanitize.ts";

/**
 * R221 D-C8: state-keyed failure log throttle shared by periodic/background exits.
 *
 * Contract:
 * - first failure for a key is logged immediately;
 * - subsequent failures are logged on every Nth absolute failure (default 10) OR once the
 *   time window (default 60s) has elapsed since the last emitted line, whichever comes first;
 * - every emitted failure carries the cumulative failure count and is sanitized/limited;
 * - recovery clears the state and emits at most one summary with the previous cumulative count.
 *
 * The throttle stores only stable keys/counters/timestamps; callers must never put user text in
 * `key`. Error text is redacted through the repository's single sanitizeText funnel.
 */
export interface FailureThrottleOptions {
  log: (line: string) => void;
  everyN?: number;
  everyMs?: number;
  now?: () => number;
  /** R221 R1 SG-01: bounded state map capacity (LRU eviction; default 128). */
  maxKeys?: number;
}

export interface FailureThrottleState {
  count: number;
  lastEmittedAt: number;
}

export interface FailureThrottle {
  failure(key: string, message: string, error?: unknown): boolean;
  recovered(key: string, recoveryMessage: string): boolean;
  reset(key?: string): void;
  peek(key: string): Readonly<FailureThrottleState> | undefined;
  dispose(): void;
}

export function createFailureThrottle(options: FailureThrottleOptions): FailureThrottle {
  const rawN = options.everyN;
  const rawMs = options.everyMs;
  const everyN = typeof rawN === "number" && Number.isFinite(rawN) && rawN >= 1 ? Math.floor(rawN) : 10;
  const everyMs = typeof rawMs === "number" && Number.isFinite(rawMs) && rawMs >= 0 ? Math.floor(rawMs) : 60_000;
  const rawMaxKeys = options.maxKeys;
  const maxKeys = typeof rawMaxKeys === "number" && Number.isFinite(rawMaxKeys) && rawMaxKeys >= 1 ? Math.floor(rawMaxKeys) : 128;
  const now = options.now ?? Date.now;
  // Map insertion order doubles as LRU order: failures refresh the key, eviction removes the oldest.
  const states = new Map<string, FailureThrottleState>();
  let disposed = false;

  const emit = (line: string): void => {
    try { options.log(line); } catch { /* logging must never break the caller's retry loop */ }
  };

  return {
    failure(key, message, error) {
      if (disposed) return false;
      const at = now();
      const existing = states.get(key);
      if (existing) states.delete(key);
      const state: FailureThrottleState = existing ?? { count: 0, lastEmittedAt: 0 };
      state.count += 1;
      const first = state.count === 1;
      const nth = state.count % everyN === 0;
      const windowElapsed = !first && everyMs > 0 && at - state.lastEmittedAt >= everyMs;
      const shouldEmit = first || nth || windowElapsed;
      if (shouldEmit) {
        state.lastEmittedAt = at;
        const safeMessage = sanitizeText(message);
        const hasError = error !== undefined;
        const safeError = hasError ? sanitizeText(error) : "";
        emit(`${safeMessage}（累计失败 ${state.count} 次）${hasError ? `：${safeError}` : ""}`);
      }
      if (!existing && states.size >= maxKeys) {
        const oldest = states.keys().next();
        if (!oldest.done) states.delete(oldest.value);
      }
      states.set(key, state);
      return shouldEmit;
    },
    recovered(key, recoveryMessage) {
      if (disposed) return false;
      const existing = states.get(key);
      if (!existing) return false;
      states.delete(key);
      if (existing.count <= 0) return false;
      emit(`${sanitizeText(recoveryMessage)}（已恢复，此前累计失败 ${existing.count} 次）`);
      return true;
    },
    reset(key) {
      if (key === undefined) states.clear();
      else states.delete(key);
    },
    peek(key) {
      const state = states.get(key);
      return state ? { ...state } : undefined;
    },
    dispose() {
      disposed = true;
      states.clear();
    },
  };
}
