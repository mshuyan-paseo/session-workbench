import { homedir } from "node:os";
import {
  CHAT_SESSION_GALLERY_MAX_ITEMS,
  chatSessionImageReadInputSchema,
  chatSessionImagesListInputSchema,
  chatMessageTextHash,
  type ChatSessionGalleryItem,
  type ChatSessionImagesListOutput,
  type ChatSessionImageReadOutput,
} from "../../shared/chat-image-contract.ts";
import { extractChatGalleryAssistantCandidates } from "../../shared/chat-image-strip.ts";
import { isLocalRasterPath } from "../../shared/local-image-reference.ts";
import { createFailureThrottle } from "../failure-throttle.ts";
import { readSafeRasterImage, resolveDecodedWorkspaceLocalImageTarget } from "../qa/images.ts";
import { scanTimeline, type TimelineLike, type TimelineReadReason } from "../timeline-reader.ts";

/**
 * R251 authoritative whole-session gallery reader + unified safe image reader.
 *
 * - Reuses the bounded scanTimeline budget (pages/entries/bytes/time) over timeline.pages();
 * - Collects assistant_message local-raster Markdown candidates and user_message.images[]
 *   attachments in chronological order (oldest -> newest), retaining at most the newest
 *   CHAT_SESSION_GALLERY_MAX_ITEMS entries (still ascending) with truncated:true;
 * - Public output never includes local paths, roots or user body text;
 * - Read accepts only {agentId, kind, locator, index, textHash?}. Assistant items carry R258
 *   textHash (16 hex of authoritative body) to disambiguate reused Antigravity `step-N` ids;
 *   old clients omitting textHash still fail closed on divergent duplicate locators. Assistant images reuse trusted roots via
 *   readSafeRasterImage({path, roots}); user images reuse readSafeRasterImage({path, trustedAttachment:true});
 * - A short-TTL single-flight metadata index cache (default 30s, bounded by entry count and
 *   character budget, failures never cached) avoids re-scanning the entire timeline on each swipe.
 *   Only metadata is cached; image bytes are always read fresh from disk (never cached here).
 */

const NOT_FOUND: ChatSessionImageReadOutput = { ok: false, code: "NOT_FOUND" };
const LIST_NOT_FOUND: ChatSessionImagesListOutput = { ok: false, code: "NOT_FOUND" };
const MAX_MESSAGE_ID_CHARS = 300;
const MAX_ALT_CHARS = 300;
const MAX_FILE_NAME_CHARS = 200;
const MAX_IMAGE_ID_CHARS = 300;
const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_MAX_CACHED_AGENTS = 64;
const DEFAULT_MAX_CACHED_CHARS = 2 * 1024 * 1024;
const BIDI_CONTROL_CHARS = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;
const ASCII_CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

export interface ChatSessionGalleryHandlerOptions {
  /** Late-bound to the same host PaseoApi instance that serves the plugin's other RPCs. */
  getPaseo: () => any | null;
  /** Test seam; production uses current user's home for the existing trusted artifact roots. */
  trustedImageHome?: string;
  maxPages?: number;
  maxEntries?: number;
  maxBytes?: number;
  timeoutMs?: number;
  /** Optional low-frequency structural diagnostic sink (never receives user text or paths). */
  log?: (line: string) => void;
  /** Test seam; production wall clock. */
  now?: () => number;
  /** Metadata index TTL; defaults to 30 seconds. Image bytes are never cached here. */
  cacheTtlMs?: number;
  /** Bounded metadata cache entry count; defaults to 64 agents. */
  maxCachedAgents?: number;
  /** Bounded metadata cache character budget; defaults to 2 MiB chars. */
  maxCachedChars?: number;
  /** R4-B5 internal test seam for deterministic 64-bit hash-collision simulation; default chatMessageTextHash. */
  hashText?: (text: string) => string;
}

export interface ChatSessionGalleryHandlers {
  list(rawInput: unknown): Promise<ChatSessionImagesListOutput>;
  read(rawInput: unknown): Promise<ChatSessionImageReadOutput>;
}

interface InternalGalleryItem {
  item: ChatSessionGalleryItem;
  /** Internal authoritative destination/path; never copied into any public output. */
  path: string;
  /** R254 / REQ-122: true only for decoded workspace-relative assistant candidates. */
  relative: boolean;
}

interface GalleryIndex {
  items: InternalGalleryItem[];
  truncated: boolean;
  /** True only when scanTimeline reached the proven history end (truncated may still be true for the 200-item cap). */
  complete: boolean;
  /** R4-B5: `(messageId \0 textHash)` keys whose colliding hash maps to two DIFFERENT raw assistant bodies. Never public, never text. */
  readonly ambiguousLocatorHashes: ReadonlySet<string>;
  /** R4-B5: legacy-client locators with >=2 distinct bodies where at least one body has no eligible image. */
  readonly ambiguousLegacyLocators: ReadonlySet<string>;
}

interface CachedIndex {
  index: GalleryIndex;
  expiresAt: number;
  chars: number;
}

const BUDGET_REASONS: ReadonlySet<TimelineReadReason> = new Set(["page_limit", "entries_limit", "bytes_limit", "time_limit"]);

function validLocator(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MAX_MESSAGE_ID_CHARS
    && value.trim().length > 0
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function stripControlChars(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
}

/** R251 r2 S-01: remove ASCII controls and Unicode bidi overrides/isolates from display names. */
function stripDisplayControls(raw: string): string {
  return raw.replace(BIDI_CONTROL_CHARS, "").replace(ASCII_CONTROL_CHARS, "");
}

function clampCodePoints(raw: string, max: number): string {
  return Array.from(raw).slice(0, max).join("");
}

/** Filename-only metadata: drop any directory component and control chars so paths never leak. */
function safeDisplayFileName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = stripDisplayControls(raw).trim();
  if (cleaned.length === 0) return "";
  // R251 r2 S-01: trailing separators denote a directory path/tail segment, never a safe file label.
  if (/[\\/]$/.test(cleaned)) return "";
  const segments = cleaned.split(/[\\/]/);
  let last = "";
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const segment = segments[i]!.trim();
    if (segment.length > 0) { last = segment; break; }
  }
  if (last.length === 0 || last === "." || last === "..") return "";
  return clampCodePoints(last, MAX_FILE_NAME_CHARS);
}

function safeImageId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return clampCodePoints(stripControlChars(raw), MAX_IMAGE_ID_CHARS);
}

function safeAlt(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = clampCodePoints(stripDisplayControls(raw).replace(/\s+/g, " ").trim(), MAX_ALT_CHARS);
  return cleaned.length > 0 ? cleaned : fallback;
}

function fileNameFromDestination(destination: string): string {
  const name = safeDisplayFileName(destination);
  return name.length > 0 ? name : "图片";
}

/** Stable authoritative locator for a user_message entry: messageId > clientMessageId > timeline seq. */
function resolveUserMessageLocator(entry: any, item: any): string | null {
  if (validLocator(item?.messageId)) return item.messageId;
  if (validLocator(item?.clientMessageId)) return item.clientMessageId;
  const seqStart = entry?.seqStart;
  if (typeof seqStart === "number" && Number.isFinite(seqStart)) {
    const locator = `seq:${seqStart}`;
    if (validLocator(locator)) return locator;
  }
  return null;
}

interface ValidUploadedImage {
  path: string;
  imageId: string;
  fileName: string;
  alt: string;
}

/** Normalize user images; only entries with a non-empty string path become gallery slots (contiguous indexes). */
function normalizeUserImages(rawImages: unknown): ValidUploadedImage[] {
  if (!Array.isArray(rawImages)) return [];
  const valid: ValidUploadedImage[] = [];
  for (const entry of rawImages) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.path !== "string" || record.path.length === 0) continue;
    const fileName = safeDisplayFileName(record.fileName);
    valid.push({
      path: record.path,
      imageId: safeImageId(record.id),
      fileName,
      alt: fileName.length > 0 ? fileName : "用户图片",
    });
  }
  return valid;
}

function buildGalleryIndexFromEntries(
  entries: readonly unknown[],
  hashText: (text: string) => string = chatMessageTextHash,
): Pick<GalleryIndex, "items" | "truncated" | "ambiguousLocatorHashes" | "ambiguousLegacyLocators"> {
  const all: InternalGalleryItem[] = [];
  let perMessageTruncated = false;
  // R4-B5: transient stack-only collision detectors. Raw bodies live only inside this function call;
  // neither map is ever stored on GalleryIndex or exposed through public list/read outputs.
  const seenTextByLocatorHash = new Map<string, string>();
  const ambiguousLocatorHashes = new Set<string>();
  const seenBodiesByLocator = new Map<string, Map<string, boolean>>();
  for (const rawEntry of entries) {
    const entry = rawEntry as { item?: any } | null;
    const item = entry?.item;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    if (item.type === "assistant_message") {
      if (!validLocator(item.messageId) || typeof item.text !== "string" || item.text.length === 0) continue;
      const textHash = hashText(item.text);
      const locatorHashKey = `${item.messageId}\u0000${textHash}`;
      const seenText = seenTextByLocatorHash.get(locatorHashKey);
      if (seenText === undefined) seenTextByLocatorHash.set(locatorHashKey, item.text);
      else if (seenText !== item.text) ambiguousLocatorHashes.add(locatorHashKey);
      let extracted: ReturnType<typeof extractChatGalleryAssistantCandidates> | null = null;
      try { extracted = extractChatGalleryAssistantCandidates(item.text); } catch { extracted = null; }
      const hasEligibleImage = extracted !== null && extracted.items.some(candidate => isLocalRasterPath(candidate.destination));
      let bodies = seenBodiesByLocator.get(item.messageId);
      if (!bodies) { bodies = new Map<string, boolean>(); seenBodiesByLocator.set(item.messageId, bodies); }
      bodies.set(item.text, hasEligibleImage);
      if (extracted === null) continue;
      for (const candidate of extracted.items) {
        // candidate.destination is already decoded exactly once by the shared recognizer.
        if (!isLocalRasterPath(candidate.destination)) continue;
        const fileName = fileNameFromDestination(candidate.destination);
        const publicItem: ChatSessionGalleryItem = {
          kind: "assistant",
          messageId: item.messageId,
          index: candidate.index,
          alt: safeAlt(candidate.alt, fileName),
          fileName,
          ...(candidate.stripIndex !== undefined ? { stripIndex: candidate.stripIndex } : {}),
          textHash,
        };
        all.push({ item: publicItem, path: candidate.destination, relative: candidate.relative === true });
      }
    } else if (item.type === "user_message") {
      const valid = normalizeUserImages(item.images);
      if (valid.length === 0) continue;
      const locator = resolveUserMessageLocator(entry, item);
      if (locator === null) continue;
      let kept = valid;
      if (valid.length > CHAT_SESSION_GALLERY_MAX_ITEMS) {
        kept = valid.slice(valid.length - CHAT_SESSION_GALLERY_MAX_ITEMS);
        perMessageTruncated = true;
      }
      kept.forEach((image, index) => {
        const publicItem: ChatSessionGalleryItem = {
          kind: "user",
          messageId: locator,
          imageId: image.imageId,
          index,
          alt: image.alt,
          ...(image.fileName.length > 0 ? { fileName: image.fileName } : {}),
        };
        all.push({ item: publicItem, path: image.path, relative: false });
      });
    }
  }
  let truncated = perMessageTruncated;
  let keptItems = all;
  if (all.length > CHAT_SESSION_GALLERY_MAX_ITEMS) {
    keptItems = all.slice(all.length - CHAT_SESSION_GALLERY_MAX_ITEMS);
    truncated = true;
  }
  const ambiguousLegacyLocators = new Set<string>();
  for (const [locator, bodies] of seenBodiesByLocator) {
    if (bodies.size < 2) continue;
    for (const hasEligibleImage of bodies.values()) {
      if (!hasEligibleImage) { ambiguousLegacyLocators.add(locator); break; }
    }
  }
  return { items: keptItems, truncated, ambiguousLocatorHashes, ambiguousLegacyLocators };
}

function indexChars(index: GalleryIndex): number {
  let total = 0;
  for (const entry of index.items) {
    total += JSON.stringify(entry.item).length + entry.path.length + 64;
  }
  for (const key of index.ambiguousLocatorHashes) total += key.length + 16;
  for (const key of index.ambiguousLegacyLocators) total += key.length + 16;
  return total;
}

function publicItemsOf(index: GalleryIndex): ChatSessionGalleryItem[] {
  return index.items.map(entry => entry.item);
}

export function createChatSessionGalleryHandlers(options: ChatSessionGalleryHandlerOptions): ChatSessionGalleryHandlers {
  const trustedHome = options.trustedImageHome ?? homedir();
  const hashText = options.hashText ?? chatMessageTextHash;
  const maxPages = options.maxPages ?? 200;
  const maxEntries = options.maxEntries ?? 20_000;
  const maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const now = options.now ?? Date.now;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const maxCachedAgents = Math.max(0, Math.floor(options.maxCachedAgents ?? DEFAULT_MAX_CACHED_AGENTS));
  const maxCachedChars = Math.max(0, Math.floor(options.maxCachedChars ?? DEFAULT_MAX_CACHED_CHARS));

  const indexCache = new Map<string, CachedIndex>();
  const inflight = new Map<string, Promise<GalleryIndex | null>>();
  let cachedChars = 0;
  const incompleteThrottle = createFailureThrottle({
    log: options.log ?? (() => {}),
    everyN: 10,
    everyMs: 60_000,
  });

  const sweepExpired = (at: number): void => {
    for (const [key, entry] of indexCache) {
      if (entry.expiresAt <= at) {
        indexCache.delete(key);
        cachedChars = Math.max(0, cachedChars - entry.chars);
      }
    }
  };

  const storeIndex = (agentId: string, index: GalleryIndex, at: number): void => {
    sweepExpired(at);
    if (cacheTtlMs <= 0 || maxCachedAgents <= 0) return;
    const chars = indexChars(index);
    if (chars > maxCachedChars) return;
    const existing = indexCache.get(agentId);
    if (existing) {
      indexCache.delete(agentId);
      cachedChars = Math.max(0, cachedChars - existing.chars);
    }
    indexCache.set(agentId, { index, expiresAt: at + cacheTtlMs, chars });
    cachedChars += chars;
    while (indexCache.size > maxCachedAgents || cachedChars > maxCachedChars) {
      const oldest = indexCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const evicted = indexCache.get(oldest);
      indexCache.delete(oldest);
      if (evicted) cachedChars = Math.max(0, cachedChars - evicted.chars);
    }
  };

  const refreshAgent = async (paseo: any, agentId: string): Promise<any | null> => {
    try {
      const raw: unknown = await paseo.agents.ref(agentId).refresh();
      if (!raw || typeof raw !== "object") return null;
      const record = raw as Record<string, unknown>;
      const candidate = Object.hasOwn(record, "agent") ? record.agent : record;
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
      const agent = candidate as any;
      return agent.id === agentId ? agent : null;
    } catch { return null; }
  };

  const scanIndex = async (paseo: any, agentId: string): Promise<GalleryIndex | null> => {
    let timeline: any;
    try { timeline = paseo.agents.ref(agentId).timeline; } catch { return null; }
    if (!timeline || typeof timeline.pages !== "function") return null;
    const scan = await scanTimeline<unknown>(timeline as TimelineLike<unknown>, {
      limit: 200,
      maxPages,
      maxEntries,
      maxBytes,
      timeoutMs,
    });
    if (!scan.complete) {
      const budgetExhausted = scan.reason !== undefined && BUDGET_REASONS.has(scan.reason);
      if (!budgetExhausted) {
        return null;
      }
      incompleteThrottle.failure(
        "session-gallery:index-budget",
        "[chat-gallery] 整场相册清单扫描预算未穷尽（返回部分并标记 truncated）",
        scan.reason,
      );
    } else {
      incompleteThrottle.recovered("session-gallery:index-budget", "[chat-gallery] 整场相册清单权威扫描已恢复");
    }
    const built = buildGalleryIndexFromEntries(scan.entries, hashText);
    return {
      items: built.items,
      truncated: built.truncated || !scan.complete,
      complete: scan.complete,
      ambiguousLocatorHashes: built.ambiguousLocatorHashes,
      ambiguousLegacyLocators: built.ambiguousLegacyLocators,
    };
  };

  const readIndexShared = (paseo: any, agentId: string): Promise<GalleryIndex | null> => {
    const atRead = now();
    sweepExpired(atRead);
    const cached = indexCache.get(agentId);
    if (cached && cached.expiresAt > atRead) return Promise.resolve(cached.index);
    const running = inflight.get(agentId);
    if (running) return running;
    const task = scanIndex(paseo, agentId).then(index => {
      // R251 r2 F-01: only a scan that reached the proven history end may enter the 30s metadata cache.
      // Budget-truncated partial scans are returned to this caller with truncated:true but never stored
      // (and can never overwrite a previously complete cached index).
      if (index !== null && index.complete) storeIndex(agentId, index, now());
      return index;
    }).finally(() => {
      if (inflight.get(agentId) === task) inflight.delete(agentId);
    });
    inflight.set(agentId, task);
    return task;
  };

  const list = async (rawInput: unknown): Promise<ChatSessionImagesListOutput> => {
    try {
      const parsed = chatSessionImagesListInputSchema.safeParse(rawInput);
      if (!parsed.success) return LIST_NOT_FOUND;
      const input = parsed.data;
      const paseo = options.getPaseo();
      if (!paseo) return LIST_NOT_FOUND;
      const agent = await refreshAgent(paseo, input.agentId);
      if (!agent) return LIST_NOT_FOUND;
      const index = await readIndexShared(paseo, input.agentId);
      if (index === null) return LIST_NOT_FOUND;
      return { ok: true, items: publicItemsOf(index), truncated: index.truncated };
    } catch {
      return LIST_NOT_FOUND;
    }
  };

  const read = async (rawInput: unknown): Promise<ChatSessionImageReadOutput> => {
    try {
      const parsed = chatSessionImageReadInputSchema.safeParse(rawInput);
      if (!parsed.success) return NOT_FOUND;
      const input = parsed.data;
      const paseo = options.getPaseo();
      if (!paseo) return NOT_FOUND;
      const agent = await refreshAgent(paseo, input.agentId);
      if (!agent) return NOT_FOUND;
      const index = await readIndexShared(paseo, input.agentId);
      if (index === null) return NOT_FOUND;
      let matches: InternalGalleryItem[];
      if (input.kind === "assistant") {
        const locatorEntries = index.items.filter(entry =>
          entry.item.kind === "assistant" && entry.item.messageId === input.locator,
        );
        if (input.textHash !== undefined) {
          // R4-B5: a colliding hash that maps to two DIFFERENT raw bodies (even if both cite the
          // exact same target image, or one has no image at all) is always fail-closed.
          if (index.ambiguousLocatorHashes.has(`${input.locator}\u0000${input.textHash}`)) return NOT_FOUND;
          // R258: exact (locator, textHash) lookup; only same-hash entries are considered, so the
          // other reused `step-67` message never participates in ambiguity or target resolution.
          matches = locatorEntries.filter(entry =>
            entry.item.kind === "assistant" && entry.item.textHash === input.textHash && entry.item.index === input.index,
          );
        } else {
          // R4-B5: legacy clients omit textHash. Any same-locator image-less divergent body, or any
          // colliding-hash divergent body belonging to this locator, fails closed.
          if (index.ambiguousLegacyLocators.has(input.locator)) return NOT_FOUND;
          const locatorHashPrefix = `${input.locator}\u0000`;
          for (const key of index.ambiguousLocatorHashes) {
            if (key.startsWith(locatorHashPrefix)) return NOT_FOUND;
          }
          // Legacy clients omit textHash. If the locator has multiple distinct bodies, fail closed
          // rather than silently reading an old reused-id image; the only safe legacy case is when
          // every distinct body resolves the requested index to the exact same target (existing
          // R251 compatibility: duplicate locator/same path).
          const groups = new Map<string, InternalGalleryItem[]>();
          for (const entry of locatorEntries) {
            const hash = entry.item.kind === "assistant" ? entry.item.textHash ?? "" : "";
            const list = groups.get(hash);
            if (list) list.push(entry);
            else groups.set(hash, [entry]);
          }
          const targetKeyOf = (entry: InternalGalleryItem): string => `${entry.relative ? "rel" : "abs"}\u0000${entry.path}`;
          if (groups.size > 1) {
            let commonTarget: string | null = null;
            for (const entries of groups.values()) {
              const atIndex = entries.filter(entry => entry.item.index === input.index);
              if (atIndex.length === 0) return NOT_FOUND;
              const groupTargets = new Set(atIndex.map(targetKeyOf));
              if (groupTargets.size !== 1) return NOT_FOUND;
              const target = groupTargets.values().next().value as string;
              if (commonTarget === null) commonTarget = target;
              else if (commonTarget !== target) return NOT_FOUND;
            }
          }
          matches = locatorEntries.filter(entry => entry.item.index === input.index);
        }
      } else {
        matches = index.items.filter(entry =>
          entry.item.kind === input.kind
          && entry.item.messageId === input.locator
          && entry.item.index === input.index,
        );
      }
      if (matches.length === 0) return NOT_FOUND;
      // R254: distinguish relative/absolute targets; duplicate locator pointing at divergent targets stays fail-closed.
      const targets = new Map<string, InternalGalleryItem>();
      for (const entry of matches) targets.set(`${entry.relative ? "rel" : "abs"}\u0000${entry.path}`, entry);
      if (targets.size !== 1) return NOT_FOUND;
      const targetEntry = targets.values().next().value as InternalGalleryItem;
      const path = targetEntry.path;
      if (input.kind === "assistant") {
        if (!isLocalRasterPath(path)) return { ok: false, code: "UNSUPPORTED" };
        // R254 / REQ-122: relative assistant images resolve ONLY against a valid absolute agent cwd
        // (roots strictly [cwd]); absolute paths keep existing trusted roots.
        const target = resolveDecodedWorkspaceLocalImageTarget(path, targetEntry.relative, { cwd: agent.cwd, trustedHome });
        if (!target.ok) return { ok: false, code: target.code };
        return await readSafeRasterImage({ path: target.path, roots: target.roots });
      }
      return await readSafeRasterImage({ path, trustedAttachment: true });
    } catch {
      return NOT_FOUND;
    }
  };

  return { list, read };
}
