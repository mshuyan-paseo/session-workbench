import type { QaDoc, QaReview, QaTopic } from "./qa-contract.ts";

/**
 * R174/R175 single curated Q&A stream projection.
 *
 * v0.8.5 and older stored multiple qa-N topics. The curated experience is now one chronological
 * stream per agent; legacy docs are projected (never rewritten destructively) into the same stream
 * by entrySeq (legacy topics fall back to their positive seq). New admissions stamp a strictly
 * monotonic entrySeq; readUpToSeq is a CRDT max-register that only ever advances.
 */
export interface QaCuratedEntry {
  topicId: string;
  entrySeq: number;
  topic: QaTopic;
}

export function qaEntrySeqOf(topic: Pick<QaTopic, "seq" | "entrySeq">): number {
  return typeof topic.entrySeq === "number" && Number.isFinite(topic.entrySeq) && topic.entrySeq > 0 ? Math.floor(topic.entrySeq) : topic.seq;
}

/** Chronological curated stream; legacy multi-topic docs seamlessly project with zero data loss. */
export function projectQaCuratedStream(doc: Pick<QaDoc, "topics"> | null | undefined): QaCuratedEntry[] {
  if (!doc) return [];
  return Object.values(doc.topics)
    .map(topic => ({ topicId: topic.topicId, entrySeq: qaEntrySeqOf(topic), topic }))
    .sort((a, b) => a.entrySeq - b.entrySeq || a.topic.createdAt - b.topic.createdAt || a.topic.topicId.localeCompare(b.topic.topicId));
}

/** Highest assigned admission ordinal; safe for both legacy and new docs. */
export function maxQaEntrySeq(doc: Pick<QaDoc, "topics" | "readUpToSeq"> | null | undefined): number {
  if (!doc) return 0;
  let max = typeof doc.readUpToSeq === "number" && Number.isFinite(doc.readUpToSeq) ? Math.max(0, Math.floor(doc.readUpToSeq)) : 0;
  for (const entry of projectQaCuratedStream(doc)) max = Math.max(max, entry.entrySeq);
  return max;
}

export function nextQaEntrySeq(doc: Pick<QaDoc, "topics" | "readUpToSeq"> | null | undefined): number {
  return maxQaEntrySeq(doc) + 1;
}

export function qaReadUpToSeq(doc: Pick<QaDoc, "readUpToSeq"> | null | undefined): number {
  return typeof doc?.readUpToSeq === "number" && Number.isFinite(doc.readUpToSeq) ? Math.max(0, Math.floor(doc.readUpToSeq)) : 0;
}

/**
 * R174 r3 audit #9: the ONLY authoritative unfinished predicate for pure Q&A is the per-entry unread bit.
 * Pending cards are tracked separately via hasPendingCard. The scalar readUpToSeq is just a cumulative ACK.
 */
export function isQaPureUnread(topic: Pick<QaTopic, "unreadAssistant">): boolean {
  return topic.unreadAssistant === true;
}

/**
 * R174 r3 audit #9: TCP-style cumulative ACK for readUpToSeq.
 * Advance only through the contiguous prefix of pure (non-pending) entries whose own unreadAssistant is false.
 * An earlier genuinely unread entry ALWAYS stops the prefix even when a later entry was explicitly marked read.
 * The register is monotonic: it never moves below its previous value.
 */
export function nextQaReadUpToSeqPrefix(doc: Pick<QaDoc, "topics" | "readUpToSeq">): number {
  let cursor = qaReadUpToSeq(doc);
  for (const entry of projectQaCuratedStream({ topics: doc.topics })) {
    if (entry.topic.awaiting !== null) continue;
    if (entry.entrySeq <= cursor) continue;
    if (entry.topic.unreadAssistant) break;
    cursor = entry.entrySeq;
  }
  return cursor;
}

/** CRDT max semantics: concurrent lower/older writers can never move the cursor backwards. */
export function advanceQaReadUpToSeq(current: number | undefined, candidate: number): number {
  const a = typeof current === "number" && Number.isFinite(current) ? Math.max(0, Math.floor(current)) : 0;
  const b = typeof candidate === "number" && Number.isFinite(candidate) ? Math.max(0, Math.floor(candidate)) : 0;
  return Math.max(a, b);
}

export function withQaReadUpToSeq<T extends Pick<QaDoc, "readUpToSeq">>(doc: T, upTo: number): T {
  const next = advanceQaReadUpToSeq(doc.readUpToSeq, upTo);
  return { ...doc, readUpToSeq: next };
}

/** Review projection remains the authoritative cross-plugin contract shape. */
export function curatedReview(doc: Pick<QaDoc, "topics">, review: QaReview): QaReview {
  return { ...review, items: [...review.items] };
}

export interface QaFirstUnreadTarget {
  topicId: string;
  entrySeq: number;
  kind: "pending" | "unread";
}

/**
 * Earliest actionable position in the stream: first pending choice card versus first unread
 * assistant entry, whichever comes first. Fully read streams return null (caller bottoms out).
 */
export function firstQaActionableEntry(
  doc: Pick<QaDoc, "topics" | "readUpToSeq"> | null | undefined,
  at: number,
  pendingCardIdsByTopic: Readonly<Record<string, readonly string[]>> = {},
): QaFirstUnreadTarget | null {
  for (const entry of projectQaCuratedStream(doc)) {
    const pending = entry.topic.awaiting !== null && entry.topic.awaiting.expiresAt > at
      ? entry.topic.awaiting.cardIds.length > 0
      : (pendingCardIdsByTopic[entry.topicId]?.length ?? 0) > 0;
    if (pending) return { topicId: entry.topicId, entrySeq: entry.entrySeq, kind: "pending" };
    if (isQaPureUnread(entry.topic)) {
      return { topicId: entry.topicId, entrySeq: entry.entrySeq, kind: "unread" };
    }
  }
  return null;
}

/** Stable key for the light divider above the first new entry; null once everything is read. */
export function qaNewMessageDividerSeq(doc: Pick<QaDoc, "topics" | "readUpToSeq"> | null | undefined, at: number): number | null {
  const target = firstQaActionableEntry(doc, at);
  return target ? target.entrySeq : null;
}

/**
 * R173 per-region single scroll authority for multiline inputs.
 * Normal editing up to 12 visual lines keeps internal scrolling disabled and grows naturally so the
 * one outer ScrollView can reach the caret; only extreme multiline pastes (>12 lines) enable a
 * bounded internal scroller.
 */
export const QA_MULTILINE_NATURAL_MAX_LINES = 12;
export function deriveMultilineInputScroll(value: string, compact = false, charsPerLine?: number): { lines: number; scrollEnabled: boolean } {
  const cols = charsPerLine ?? (compact ? 22 : 28);
  let lines = 0;
  for (const logical of String(value ?? "").split("\n")) {
    lines += Math.max(1, Math.ceil(Array.from(logical).length / cols));
  }
  return { lines, scrollEnabled: lines > QA_MULTILINE_NATURAL_MAX_LINES };
}
