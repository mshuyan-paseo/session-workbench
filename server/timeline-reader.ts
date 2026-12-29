import { Buffer } from "node:buffer";

/**
 * R221 Wave 2A unified bounded timeline reader (Paseo 0.22.4 + 0.23.0 dual-track).
 *
 * - Prefers the public 0.23.0 `handle.timeline.pages({...})` async iterator when present;
 * - falls back to the same bounded `refetch` + startCursor loop on 0.22.4 (or test doubles);
 * - every public helper requires explicit page/entry/byte/time limits and returns an explicit
 *   `{ entries, complete, truncated, pages }` result so callers can fail closed on partial data;
 * - a normal small turn finishes on its first page: exactly one RPC, zero extra calls.
 */

export type TimelineReadReason =
  | "unavailable"
  | "malformed"
  | "error"
  | "throw"
  | "cursor_missing"
  | "cursor_stuck"
  | "aborted"
  | "time_limit"
  | "page_limit"
  | "entries_limit"
  | "bytes_limit";

export interface TimelinePage<T = unknown> {
  entries: readonly T[];
  hasOlder: boolean;
  startCursor: TimelineCursor | null;
  endCursor?: TimelineCursor | null;
}

export type TimelineCursor = { epoch?: unknown; seq?: unknown; [key: string]: unknown };

export interface TimelineRefetchOptions {
  direction: "tail" | "before";
  limit: number;
  wholeTurns?: boolean;
  cursor?: TimelineCursor;
}

export interface TimelinePagesOptions {
  direction: "tail" | "before";
  limit: number;
  wholeTurns?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  cursor?: TimelineCursor;
}

export interface TimelineLike<T = unknown> {
  refetch?(options: TimelineRefetchOptions): Promise<unknown>;
  pages?(options: TimelinePagesOptions): AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>;
}

export const TIMELINE_PAGE_LIMIT = 200;
export const TIMELINE_DEFAULT_MAX_PAGES = 200;
export const TIMELINE_DEFAULT_MAX_ENTRIES = 2000;
export const TIMELINE_DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
export const TIMELINE_DEFAULT_TIMEOUT_MS = 15_000;

export interface TimelineScanOptions<T = unknown> {
  limit?: number;
  wholeTurns?: boolean;
  direction?: "tail" | "before";
  cursor?: TimelineCursor;
  maxPages?: number;
  maxEntries?: number;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onPage?: (
    entries: readonly T[],
    stats: { pages: number; totalEntries: number; bytes: number; hasOlder: boolean },
  ) => void | "stop";
}

export interface TimelineScanResult<T = unknown> {
  /** Chronological oldest -> newest entries accepted within the budget. */
  entries: T[];
  /** True only when the requested evidence/history end was proven within the budget. */
  complete: boolean;
  truncated: boolean;
  pages: number;
  bytes: number;
  stoppedEarly: boolean;
  reason?: TimelineReadReason;
  error?: unknown;
}

export interface ReadTurnOptions {
  /** Omit or null to target the newest turn found in the first page. */
  turnId?: string | null;
  /** Rows requested on the first bounded page; defaults to the 200-row host page budget. */
  limit?: number;
  maxPages?: number;
  maxEntries?: number;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ReadTurnResult<T = unknown> {
  entries: T[];
  /** All scanned rows (including adjacent turns used as boundary proof), oldest -> newest. */
  rawEntries: T[];
  complete: boolean;
  truncated: boolean;
  pages: number;
  bytes: number;
  found: boolean;
  targetTurnId: string | null;
  reason?: TimelineReadReason;
  error?: unknown;
}

class TimelineStreamError extends Error {
  reason: TimelineReadReason;
  causeValue: unknown;
  constructor(reason: TimelineReadReason, message: string, causeValue?: unknown) {
    super(message);
    this.name = "TimelineStreamError";
    this.reason = reason;
    this.causeValue = causeValue;
  }
}

interface NormalizedPage<T> {
  entries: readonly T[];
  hasOlder: boolean;
  startCursor: TimelineCursor | null;
}

function normalizePage<T>(raw: unknown): NormalizedPage<T> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TimelineStreamError("malformed", "timeline page is not an object");
  }
  const record = raw as Record<string, unknown>;
  const payload = record.payload && typeof record.payload === "object" && !Array.isArray(record.payload)
    ? record.payload as Record<string, unknown>
    : record;
  if (payload.error !== undefined && payload.error !== null) {
    throw new TimelineStreamError("error", "timeline page reported an error", payload.error);
  }
  if (!Array.isArray(payload.entries)) {
    throw new TimelineStreamError("malformed", "timeline page entries is not an array");
  }
  const cursorRaw = payload.startCursor;
  const cursor = cursorRaw && typeof cursorRaw === "object" && !Array.isArray(cursorRaw)
    ? cursorRaw as TimelineCursor
    : null;
  const endRaw = payload.endCursor;
  const endCursor = endRaw && typeof endRaw === "object" && !Array.isArray(endRaw)
    ? endRaw as TimelineCursor
    : null;
  return {
    entries: payload.entries as readonly T[],
    hasOlder: payload.hasOlder === true,
    startCursor: cursor,
    ...(endCursor ? { endCursor } : {}),
  };
}

function cursorKey(cursor: TimelineCursor): string | null {
  try {
    return JSON.stringify(cursor);
  } catch {
    return null;
  }
}

interface Deadline {
  signal: AbortSignal;
  race<V>(promise: Promise<V>): Promise<V>;
  dispose(): void;
  timedOut(): boolean;
}

function createDeadline(timeoutMs: number, externalSignal?: AbortSignal): Deadline {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onExternalAbort = (): void => { controller.abort(); };
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  let abortReject: ((error: Error) => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    abortReject = reject;
    if (controller.signal.aborted) reject(new TimelineStreamError("aborted", "timeline read aborted"));
  });
  // The rejection is only observed through race(); attach a no-op catch so an unobserved abort
  // after the operation completes can never become an unhandled rejection.
  void aborted.catch(() => {});
  const onControllerAbort = (): void => {
    abortReject?.(new TimelineStreamError(timedOut ? "time_limit" : "aborted", timedOut ? "timeline read timed out" : "timeline read aborted"));
  };
  controller.signal.addEventListener("abort", onControllerAbort, { once: true });
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 1;
  timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, limit);
  (timer as { unref?: () => void }).unref?.();
  return {
    signal: controller.signal,
    race<V>(promise: Promise<V>): Promise<V> {
      if (controller.signal.aborted) {
        void promise.catch(() => {});
        return Promise.reject(new TimelineStreamError(timedOut ? "time_limit" : "aborted", timedOut ? "timeline read timed out" : "timeline read aborted"));
      }
      return Promise.race([promise, aborted]);
    },
    timedOut: () => timedOut,
    dispose() {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      externalSignal?.removeEventListener("abort", onExternalAbort);
      controller.signal.removeEventListener("abort", onControllerAbort);
    },
  };
}

async function* streamPages<T>(
  timeline: TimelineLike<T> | null | undefined,
  options: {
    direction: "tail" | "before";
    limit: number;
    wholeTurns?: boolean;
    cursor?: TimelineCursor;
    timeoutMs: number;
    signal?: AbortSignal;
  },
): AsyncGenerator<NormalizedPage<T>, void, unknown> {
  if (!timeline) throw new TimelineStreamError("unavailable", "timeline is unavailable");
  const hasPages = typeof timeline.pages === "function";
  const hasRefetch = typeof timeline.refetch === "function";
  if (!hasPages && !hasRefetch) throw new TimelineStreamError("unavailable", "host provides neither timeline.pages nor timeline.refetch");
  const deadline = createDeadline(options.timeoutMs, options.signal);
  try {
    if (hasPages) {
      const pagesFn = timeline.pages!;
      const request: TimelinePagesOptions = {
        direction: options.direction,
        limit: options.limit,
        ...(options.wholeTurns !== undefined ? { wholeTurns: options.wholeTurns } : {}),
        ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
        timeoutMs: options.timeoutMs,
        signal: deadline.signal,
      };
      let iterable: AsyncIterable<unknown>;
      try {
        iterable = await deadline.race(Promise.resolve(pagesFn.call(timeline, request)));
      } catch (error) {
        if (error instanceof TimelineStreamError) throw error;
        throw new TimelineStreamError("throw", "timeline.pages failed", error);
      }
      if (!iterable || typeof (iterable as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] !== "function") {
        throw new TimelineStreamError("malformed", "timeline.pages did not return an async iterable");
      }
      const iterator = iterable[Symbol.asyncIterator]();
      try {
        for (;;) {
          let step: IteratorResult<unknown>;
          try {
            step = await deadline.race(Promise.resolve(iterator.next()));
          } catch (error) {
            if (error instanceof TimelineStreamError) throw error;
            throw new TimelineStreamError("throw", "timeline.pages next failed", error);
          }
          if (step.done) return;
          const page = normalizePage<T>(step.value);
          yield page;
          if (page.hasOlder !== true) return;
        }
      } finally {
        try {
          const returnFn = iterator.return;
          if (typeof returnFn === "function") void Promise.resolve(returnFn.call(iterator)).catch(() => {});
        } catch { /* iterator cleanup is best effort */ }
      }
    }
    // 0.22.4 compatible fallback: refetch tail then before with monotonic startCursor.
    const refetchFn = timeline.refetch!;
    let direction: "tail" | "before" = options.direction;
    let cursor: TimelineCursor | undefined = options.cursor;
    const seenCursors = new Set<string>();
    for (;;) {
      const request: TimelineRefetchOptions = {
        direction,
        limit: options.limit,
        ...(options.wholeTurns !== undefined ? { wholeTurns: options.wholeTurns } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
      };
      let raw: unknown;
      try {
        raw = await deadline.race(Promise.resolve(refetchFn.call(timeline, request)));
      } catch (error) {
        if (error instanceof TimelineStreamError) throw error;
        throw new TimelineStreamError("throw", "timeline.refetch failed", error);
      }
      const page = normalizePage<T>(raw);
      yield page;
      if (page.hasOlder !== true) return;
      if (!page.startCursor) throw new TimelineStreamError("cursor_missing", "hasOlder=true but startCursor is missing");
      const key = cursorKey(page.startCursor);
      const previousKey = cursor !== undefined ? cursorKey(cursor) : null;
      if ((key !== null && seenCursors.has(key)) || (key !== null && previousKey !== null && key === previousKey)) {
        throw new TimelineStreamError("cursor_stuck", "timeline cursor did not advance");
      }
      if (key !== null) seenCursors.add(key);
      cursor = page.startCursor;
      direction = "before";
    }
  } catch (error) {
    if (error instanceof TimelineStreamError) throw error;
    if (deadline.timedOut()) throw new TimelineStreamError("time_limit", "timeline read timed out", error);
    if (deadline.signal.aborted) throw new TimelineStreamError("aborted", "timeline read aborted", error);
    throw new TimelineStreamError("throw", "timeline read failed", error);
  } finally {
    deadline.dispose();
  }
}

function entryBytes(entry: unknown): number {
  try {
    const serialized = JSON.stringify(entry);
    return Buffer.byteLength(serialized === undefined ? "null" : serialized, "utf8");
  } catch {
    try { return Buffer.byteLength(String(entry), "utf8"); } catch { return 0; }
  }
}

function dedupeKey<T>(entry: T): { kind: "seq"; value: number } | { kind: "value"; value: unknown } {
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const seq = (entry as { seqStart?: unknown }).seqStart;
    if (typeof seq === "number" && Number.isFinite(seq)) return { kind: "seq", value: seq };
  }
  return { kind: "value", value: entry };
}

/**
 * Bounded chronological scan of newest -> older timeline pages. Stops when the host reports no
 * older rows, the optional onPage evidence callback returns "stop", or an explicit budget trips.
 * Budget/transport truncation is always explicit (`complete:false`, `truncated:true`, `reason`).
 */
export async function scanTimeline<T = unknown>(
  timeline: TimelineLike<T> | null | undefined,
  options: TimelineScanOptions<T> = {},
): Promise<TimelineScanResult<T>> {
  const limit = typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
    ? Math.min(TIMELINE_PAGE_LIMIT, Math.floor(options.limit))
    : TIMELINE_PAGE_LIMIT;
  const maxPages = typeof options.maxPages === "number" && Number.isFinite(options.maxPages) && options.maxPages > 0
    ? Math.floor(options.maxPages) : TIMELINE_DEFAULT_MAX_PAGES;
  const maxEntries = typeof options.maxEntries === "number" && Number.isFinite(options.maxEntries) && options.maxEntries > 0
    ? Math.floor(options.maxEntries) : TIMELINE_DEFAULT_MAX_ENTRIES;
  const maxBytes = typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? Math.floor(options.maxBytes) : TIMELINE_DEFAULT_MAX_BYTES;
  const timeoutMs = typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.floor(options.timeoutMs) : TIMELINE_DEFAULT_TIMEOUT_MS;
  const direction = options.direction ?? "tail";
  const newestFirst: T[] = [];
  const seenSeq = new Set<number>();
  const seenValues = new Set<unknown>();
  const seenObjects = new WeakSet<object>();
  let pages = 0;
  let bytes = 0;
  let reachedEnd = false;
  let stopped = false;
  let reason: TimelineReadReason | undefined;
  let error: unknown;
  const stream = streamPages<T>(timeline, {
    direction,
    limit,
    ...(options.wholeTurns !== undefined ? { wholeTurns: options.wholeTurns } : {}),
    ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
    timeoutMs,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  try {
    for (;;) {
      if (pages >= maxPages) { reason = "page_limit"; break; }
      let step: IteratorResult<NormalizedPage<T>>;
      try {
        step = await stream.next();
      } catch (caught) {
        if (caught instanceof TimelineStreamError) {
          reason = caught.reason;
          error = caught.causeValue ?? caught.message;
        } else {
          reason = "throw";
          error = caught;
        }
        break;
      }
      if (step.done) { reachedEnd = true; break; }
      pages += 1;
      const page = step.value;
      const acceptedNewestFirst: T[] = [];
      let budgetHit = false;
      for (let index = page.entries.length - 1; index >= 0; index -= 1) {
        const entry = page.entries[index]!;
        const key = dedupeKey(entry);
        if (key.kind === "seq") {
          if (seenSeq.has(key.value)) continue;
        } else if (key.value && typeof key.value === "object") {
          if (seenObjects.has(key.value as object)) continue;
        } else if (seenValues.has(key.value)) {
          continue;
        }
        if (newestFirst.length >= maxEntries) { reason = "entries_limit"; budgetHit = true; break; }
        const size = entryBytes(entry);
        if (bytes + size > maxBytes) { reason = "bytes_limit"; budgetHit = true; break; }
        bytes += size;
        newestFirst.push(entry);
        acceptedNewestFirst.push(entry);
        if (key.kind === "seq") seenSeq.add(key.value);
        else if (key.value && typeof key.value === "object") seenObjects.add(key.value as object);
        else seenValues.add(key.value);
      }
      const accepted = acceptedNewestFirst.reverse();
      let action: void | "stop" = undefined;
      if (options.onPage) {
        action = options.onPage(accepted, {
          pages,
          totalEntries: newestFirst.length,
          bytes,
          hasOlder: page.hasOlder,
        });
      }
      if (action === "stop") { stopped = true; break; }
      if (budgetHit) break;
      if (page.hasOlder !== true) { reachedEnd = true; break; }
    }
  } finally {
    try { await stream.return(undefined); } catch { /* stream cleanup is best effort */ }
  }
  const complete = reachedEnd || stopped;
  const result: TimelineScanResult<T> = {
    entries: [...newestFirst].reverse(),
    complete,
    truncated: !complete,
    pages,
    bytes,
    stoppedEarly: stopped,
    ...(complete ? {} : { reason: reason ?? "throw" }),
    ...(error !== undefined ? { error } : {}),
  };
  return result;
}

function turnIdOf(entry: unknown): string | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const id = (entry as { turnId?: unknown }).turnId;
  return typeof id === "string" && id.trim().length > 0 ? id : null;
}

/**
 * Reads the complete target turn across bounded pages (newest or historical). A turn is complete
 * only when its older boundary is proven by a strictly older turn or the true history end.
 */
export async function readTurn<T = unknown>(
  timeline: TimelineLike<T> | null | undefined,
  options: ReadTurnOptions = {},
): Promise<ReadTurnResult<T>> {
  let target: string | null = typeof options.turnId === "string" && options.turnId.length > 0 ? options.turnId : null;
  let found = false;
  let boundaryProven = false;
  // R221 R1 MF-05: request the full bounded host page (200 rows) by default. Ordinary multi-turn
  // chats then return the latest turn together with older boundary rows in ONE RPC; only an
  // oversized latest turn (page full of same turnId with hasOlder=true) needs a second before page.
  const firstPageLimit = typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
    ? Math.min(TIMELINE_PAGE_LIMIT, Math.floor(options.limit))
    : TIMELINE_PAGE_LIMIT;
  const scan = await scanTimeline<T>(timeline, {
    // wholeTurns still protects a target turn straddling the host's row/byte budget on both tracks.
    limit: firstPageLimit,
    wholeTurns: true,
    maxPages: options.maxPages ?? TIMELINE_DEFAULT_MAX_PAGES,
    maxEntries: options.maxEntries ?? TIMELINE_DEFAULT_MAX_ENTRIES,
    maxBytes: options.maxBytes ?? TIMELINE_DEFAULT_MAX_BYTES,
    timeoutMs: options.timeoutMs ?? TIMELINE_DEFAULT_TIMEOUT_MS,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    onPage(entries, stats) {
      if (!entries || entries.length === 0) return;
      if (target === null) {
        // Newest turn in this page: pages arrive newest -> older, so the last non-empty id is newest.
        for (let index = entries.length - 1; index >= 0; index -= 1) {
          const id = turnIdOf(entries[index]);
          if (id !== null) { target = id; break; }
        }
        if (target === null) return;
      }
      const targetNow = target;
      if (targetNow === null) return;
      let firstTargetIndex = -1;
      let hasNonTargetTurn = false;
      for (let index = 0; index < entries.length; index += 1) {
        const id = turnIdOf(entries[index]);
        if (id === targetNow) {
          if (firstTargetIndex < 0) firstTargetIndex = index;
        } else if (id !== null) {
          hasNonTargetTurn = true;
        }
      }
      const pageHasTarget = firstTargetIndex >= 0;
      if (!found) {
        if (!pageHasTarget) return;
        found = true;
        // On the page that first contains the target, only strictly older non-target rows before
        // the first target row prove the target's older boundary.
        for (let index = 0; index < firstTargetIndex; index += 1) {
          const id = turnIdOf(entries[index]);
          if (id !== null && id !== targetNow) { boundaryProven = true; break; }
        }
        if (!stats.hasOlder) boundaryProven = true;
      } else {
        // Older pages follow: any non-target turn is strictly older than the already-found target.
        if (hasNonTargetTurn) boundaryProven = true;
        if (!stats.hasOlder) boundaryProven = true;
      }
      if (boundaryProven) return "stop";
      return;
    },
  });
  const targetEntries = target === null ? [] : scan.entries.filter(entry => turnIdOf(entry) === target);
  // scan.complete is true only when either the host history truly ended (hasOlder=false) or
  // onPage stopped after proving the target's older boundary. Both make the target result final:
  // found => full target rows; not found => the target is absent from the complete history.
  const complete = scan.complete;
  const result: ReadTurnResult<T> = {
    entries: targetEntries,
    rawEntries: scan.entries,
    complete,
    truncated: !complete,
    pages: scan.pages,
    bytes: scan.bytes,
    found,
    targetTurnId: target,
    ...(complete ? {} : { reason: scan.reason ?? "throw" }),
    ...(scan.error !== undefined ? { error: scan.error } : {}),
  };
  return result;
}

export async function readRecentTurns<T = unknown>(
  timeline: TimelineLike<T> | null | undefined,
  options: TimelineScanOptions<T> = {},
): Promise<TimelineScanResult<T>> {
  return scanTimeline<T>(timeline, {
    ...options,
    limit: options.limit ?? TIMELINE_PAGE_LIMIT,
    wholeTurns: options.wholeTurns ?? true,
  });
}

/** Reads the newest row(s) and returns the latest non-empty turnId; errors/page exhaustion -> ok:false. */
export async function latestTurnId<T = unknown>(
  timeline: TimelineLike<T> | null | undefined,
  options: { timeoutMs?: number; signal?: AbortSignal; maxPages?: number } = {},
): Promise<{ ok: boolean; turnId: string | null; reason?: TimelineReadReason }> {
  const maxPages = typeof options.maxPages === "number" && Number.isFinite(options.maxPages) && options.maxPages > 0
    ? Math.floor(options.maxPages) : 20;
  const timeoutMs = typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.floor(options.timeoutMs) : TIMELINE_DEFAULT_TIMEOUT_MS;
  const stream = streamPages<T>(timeline, {
    direction: "tail",
    limit: 30,
    wholeTurns: false,
    timeoutMs,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  let pages = 0;
  try {
    for (;;) {
      if (pages >= maxPages) return { ok: false, turnId: null, reason: "page_limit" };
      const step = await stream.next();
      if (step.done) return { ok: true, turnId: null };
      pages += 1;
      const entries = step.value.entries;
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const id = turnIdOf(entries[index]);
        if (id !== null) return { ok: true, turnId: id };
      }
      if (step.value.hasOlder !== true) return { ok: true, turnId: null };
    }
  } catch (error) {
    const reason = error instanceof TimelineStreamError ? error.reason : "throw";
    return { ok: false, turnId: null, reason };
  } finally {
    try { await stream.return(undefined); } catch { /* best effort */ }
  }
}
