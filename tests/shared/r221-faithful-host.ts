/**
 * R221 Wave 2A faithful host doubles (tests only).
 *
 * 1. createScopedPaseo() mirrors Paseo 0.23.0 plugin-process.js openScopedPaseo():
 *    - a call-scoped API is valid only while its RPC handler is alive;
 *    - after dispose every new access throws the exact caller-scoped error;
 *    - calls already in flight when dispose runs reject with "Daemon client closed".
 * 2. createBoundedTimeline() mirrors the public 0.23.0 bounded timeline pages():
 *    - maxRows = 200, maxBytes = 512 KiB, wholeTurns extension within the same budget;
 *    - monotonic startCursor + hasOlder across tail/before pages;
 *    - optional async iterable pages() (omitted to model 0.22.4 refetch-only hosts).
 */
import { Buffer } from "node:buffer";

export const CALL_SCOPE_ENDED_MESSAGE =
  "Caller-scoped context.paseo cannot be used after its handler returned; use the current handler's context.paseo or server.paseo.";
export const DAEMON_CLIENT_CLOSED_MESSAGE = "Daemon client closed";

export interface TimelineCursorLike {
  epoch: string;
  seq: number;
}

export interface BoundedTimelineEntry {
  turnId?: string | null;
  seqStart?: number;
  seqEnd?: number;
  item?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface BoundedTimelineOptions {
  maxRows?: number;
  maxBytes?: number;
  /** Default true: expose async-iterable pages() like Paseo 0.23.0. */
  pages?: boolean;
  /** Optional live source; when supplied the fixture reads it on every page call. */
  getEntries?: () => readonly BoundedTimelineEntry[];
  /** Clock used by pages() timeoutMs; production wall clock by default. */
  now?: () => number;
}

export interface BoundedTimelineStats {
  refetchCalls: Array<Record<string, unknown>>;
  pagesCalls: number;
  yieldedPages: number;
  lastError: string | null;
}

function entryTurnId(entry: unknown): string | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const id = (entry as { turnId?: unknown }).turnId;
  return typeof id === "string" && id.trim().length > 0 ? id : null;
}

function entrySeq(entry: unknown, fallback: number): number {
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const raw = (entry as { seqStart?: unknown }).seqStart;
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  }
  return fallback;
}

function entryBytes(entry: unknown): number {
  try {
    const serialized = JSON.stringify(entry);
    return Buffer.byteLength(serialized === undefined ? "null" : serialized, "utf8");
  } catch {
    return Buffer.byteLength(String(entry), "utf8");
  }
}

function sameCursor(a: unknown, b: unknown): boolean {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export function createBoundedTimeline(
  source: readonly BoundedTimelineEntry[] | (() => readonly BoundedTimelineEntry[]),
  options: BoundedTimelineOptions = {},
) {
  const maxRows = Math.max(1, Math.floor(options.maxRows ?? 200));
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? 512 * 1024));
  const exposePages = options.pages !== false;
  const epoch = "epoch-1";
  const stats: BoundedTimelineStats = { refetchCalls: [], pagesCalls: 0, yieldedPages: 0, lastError: null };
  const readSource = (): readonly BoundedTimelineEntry[] =>
    typeof source === "function" ? source() : source;

  const normalized = (): Array<{ entry: BoundedTimelineEntry; seq: number }> => {
    const list = readSource();
    const out: Array<{ entry: BoundedTimelineEntry; seq: number }> = [];
    let lastSeq = 0;
    for (let index = 0; index < list.length; index += 1) {
      const entry = list[index]!;
      let seq = entrySeq(entry, index + 1);
      // seqStart must be strictly increasing for cursor paging; keep already-valid inputs verbatim.
      if (seq <= lastSeq) seq = lastSeq + 1;
      lastSeq = seq;
      out.push({ entry, seq });
    }
    return out;
  };

  const makePage = (
    direction: "tail" | "before",
    limitRaw: number | undefined,
    wholeTurns: boolean,
    cursor: unknown,
  ): Record<string, unknown> => {
    const all = normalized();
    const requestedLimit = typeof limitRaw === "number" && Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.floor(limitRaw)
      : maxRows;
    const initialLimit = Math.min(maxRows, Math.max(1, requestedLimit));
    let end = all.length;
    if (direction === "before") {
      if (!cursor || typeof cursor !== "object") {
        return { entries: [], hasOlder: false, startCursor: null, endCursor: null, error: "cursor_missing", epoch };
      }
      const cursorSeq = Number((cursor as { seq?: unknown }).seq);
      if (!Number.isFinite(cursorSeq)) {
        return { entries: [], hasOlder: false, startCursor: null, endCursor: null, error: "cursor_invalid", epoch };
      }
      // Keep strictly older rows (seq < cursor.seq).
      let lo = 0;
      let hi = all.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (all[mid]!.seq < cursorSeq) lo = mid + 1;
        else hi = mid;
      }
      end = lo;
    }
    if (end <= 0) return { entries: [], hasOlder: false, startCursor: null, endCursor: null, error: null, epoch };

    let firstIndex = end;
    let rows = 0;
    let bytes = 0;
    // Phase 1: newest `initialLimit` rows that fit the page byte budget (always at least one row).
    while (firstIndex > 0 && rows < initialLimit) {
      const candidate = all[firstIndex - 1]!;
      const size = entryBytes(candidate.entry);
      if (rows > 0 && bytes + size > maxBytes) break;
      firstIndex -= 1;
      rows += 1;
      bytes += size;
    }
    // Phase 2: wholeTurns extends the oldest selected turn backwards within the same budget.
    if (wholeTurns && firstIndex < end) {
      const oldestTurn = entryTurnId(all[firstIndex]!.entry);
      if (oldestTurn !== null) {
        while (firstIndex > 0 && rows < maxRows) {
          const candidate = all[firstIndex - 1]!;
          if (entryTurnId(candidate.entry) !== oldestTurn) break;
          const size = entryBytes(candidate.entry);
          if (bytes + size > maxBytes) break;
          firstIndex -= 1;
          rows += 1;
          bytes += size;
        }
      }
    }
    const slice = all.slice(firstIndex, end);
    const first = slice[0];
    const last = slice[slice.length - 1];
    return {
      entries: slice.map(item => item.entry),
      hasOlder: firstIndex > 0,
      hasNewer: end < all.length,
      startCursor: first ? { epoch, seq: first.seq } : null,
      endCursor: last ? { epoch, seq: last.seq } : null,
      error: null,
      epoch,
    };
  };

  const refetch = async (opts: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    stats.refetchCalls.push(structuredClone(opts));
    const direction = opts.direction === "before" ? "before" : "tail";
    const page = makePage(
      direction,
      typeof opts.limit === "number" ? opts.limit : undefined,
      opts.wholeTurns === true,
      opts.cursor,
    );
    if (page.error) stats.lastError = String(page.error);
    // Old refetch payloads are often wrapped; return a flat 0.23-style payload with payload mirror
    // only where legacy consumers rely on either shape.
    return page;
  };

  async function* pages(opts: Record<string, unknown> = {}): AsyncGenerator<Record<string, unknown>, void, unknown> {
    stats.pagesCalls += 1;
    const timeoutMs = typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : 15_000;
    const startedAt = (options.now ?? Date.now)();
    const signal = opts.signal as AbortSignal | undefined;
    let direction: "tail" | "before" = opts.direction === "before" ? "before" : "tail";
    let cursor: TimelineCursorLike | undefined = opts.cursor as TimelineCursorLike | undefined;
    const limit = typeof opts.limit === "number" ? opts.limit : maxRows;
    const wholeTurns = opts.wholeTurns === true;
    const seen = new Set<string>();
    for (;;) {
      if (signal?.aborted) {
        stats.lastError = "aborted";
        throw new Error("timeline pages aborted");
      }
      if ((options.now ?? Date.now)() - startedAt > timeoutMs) {
        stats.lastError = "timeout";
        throw new Error("timeline pages timeout");
      }
      const page = makePage(direction, limit, wholeTurns, cursor);
      stats.yieldedPages += 1;
      yield page;
      if (page.hasOlder !== true) return;
      const next = page.startCursor as TimelineCursorLike | null | undefined;
      if (!next || typeof next !== "object") {
        stats.lastError = "cursor_missing";
        throw new Error("timeline page cursor missing while hasOlder=true");
      }
      const key = `${String(next.epoch)}:${String(next.seq)}`;
      if (seen.has(key)) {
        stats.lastError = "cursor_stuck";
        throw new Error("timeline page cursor did not advance");
      }
      seen.add(key);
      cursor = next;
      direction = "before";
    }
  }

  const timeline: Record<string, unknown> = { refetch };
  if (exposePages) timeline.pages = pages;
  return { timeline, stats, refetch, pages: exposePages ? pages : undefined };
}

interface ScopeState {
  disposed: boolean;
  pending: Set<(error: Error) => void>;
}

function hasCallable(value: unknown): value is Record<string | symbol, unknown> {
  if (!value || typeof value !== "object") return false;
  let target: object | null = value as object;
  while (target && target !== Object.prototype) {
    for (const key of Reflect.ownKeys(target)) {
      if (key === "constructor" || key === "then") continue;
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (descriptor && typeof descriptor.value === "function") return true;
    }
    target = Object.getPrototypeOf(target);
  }
  return false;
}

/**
 * Wraps a long-lived service API so each openScope() produces a caller-scoped facade with the exact
 * lifecycle guard of Paseo 0.23.0 plugin-process.js. The service object itself is never guarded.
 */
export function createScopedPaseo<T extends object>(service: T) {
  const openScoped = () => {
    const state: ScopeState = { disposed: false, pending: new Set() };
    const wrapValue = (value: unknown): unknown => {
      if (!value || typeof value !== "object") return value;
      if (Array.isArray(value) || value instanceof Date || value instanceof Error) return value;
      if (value instanceof Promise) return wrapPromise(value);
      if (typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function") {
        return wrapAsyncIterable(value as AsyncIterable<unknown>);
      }
      if (hasCallable(value)) return scopeProxy(value);
      return value;
    };
    const raceDispose = <V>(promise: Promise<V>): Promise<V> => new Promise<V>((resolve, reject) => {
      if (state.disposed) {
        reject(new Error(CALL_SCOPE_ENDED_MESSAGE));
        return;
      }
      let settled = false;
      const onDispose = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      state.pending.add(onDispose);
      promise.then(value => {
        if (settled) return;
        settled = true;
        state.pending.delete(onDispose);
        try { resolve(wrapValue(value) as V); } catch (error) { reject(error); }
      }, error => {
        if (settled) return;
        settled = true;
        state.pending.delete(onDispose);
        reject(error);
      });
    });
    const wrapPromise = (promise: Promise<unknown>): Promise<unknown> => raceDispose(promise);
    const assertAlive = (): void => {
      if (state.disposed) throw new Error(CALL_SCOPE_ENDED_MESSAGE);
    };
    const wrapCall = (fn: (...args: unknown[]) => unknown, receiver: unknown) => (...args: unknown[]): unknown => {
      assertAlive();
      let result: unknown;
      try {
        result = fn.apply(receiver, args);
      } catch (error) {
        throw error;
      }
      if (result && typeof (result as { then?: unknown }).then === "function") {
        return raceDispose(Promise.resolve(result));
      }
      return wrapValue(result);
    };
    const wrapAsyncIterable = (iterable: AsyncIterable<unknown>): AsyncIterable<unknown> => ({
      [Symbol.asyncIterator](): AsyncIterator<unknown> {
        const iterator = iterable[Symbol.asyncIterator]();
        return {
          async next() {
            assertAlive();
            const step = await raceDispose(Promise.resolve(iterator.next()));
            return step;
          },
          async return(value?: unknown) {
            const raw = iterator.return;
            if (typeof raw !== "function") return { done: true as const, value: undefined };
            const result = await Promise.resolve(raw.call(iterator, value));
            return result;
          },
          async throw(error?: unknown) {
            const raw = iterator.throw;
            if (typeof raw !== "function") throw error;
            return await Promise.resolve(raw.call(iterator, error));
          },
        };
      },
    });
    const proxyCache = new WeakMap<object, unknown>();
    const scopeProxy = (raw: object): unknown => {
      const cached = proxyCache.get(raw);
      if (cached !== undefined) return cached;
      const proxy = new Proxy(raw, {
        get(target, prop, receiver) {
          if (prop === "then") return undefined;
          assertAlive();
          const value = Reflect.get(target, prop, receiver);
          if (typeof value === "function") {
            return wrapCall(value as (...args: unknown[]) => unknown, target);
          }
          return wrapValue(value);
        },
        set(target, prop, value) {
          assertAlive();
          return Reflect.set(target, prop, value, target);
        },
      });
      proxyCache.set(raw, proxy);
      return proxy;
    };
    const paseo = scopeProxy(service) as T;
    return {
      paseo,
      state,
      dispose: async () => {
        if (state.disposed) return;
        state.disposed = true;
        const pending = [...state.pending];
        state.pending.clear();
        for (const reject of pending) reject(new Error(DAEMON_CLIENT_CLOSED_MESSAGE));
      },
    };
  };

  const invoke = async <R>(handler: (scoped: T) => Promise<R> | R): Promise<R> => {
    const scope = openScoped();
    try {
      return await handler(scope.paseo);
    } finally {
      await scope.dispose();
    }
  };

  return { service, openScoped, invoke };
}
