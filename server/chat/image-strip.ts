import { homedir } from "node:os";
import { chatMessageImageReadInputSchema, chatMessageTextHash, type ChatMessageImageReadOutput } from "../../shared/chat-image-contract.ts";
import { extractChatStripImageCandidates } from "../../shared/chat-image-strip.ts";
import { isLocalRasterPath } from "../../shared/local-image-reference.ts";
import { readSafeRasterImage, resolveDecodedWorkspaceLocalImageTarget } from "../qa/images.ts";
import { createFailureThrottle } from "../failure-throttle.ts";
import { scanTimeline, type TimelineLike } from "../timeline-reader.ts";

const NOT_FOUND: ChatMessageImageReadOutput = { ok: false, code: "NOT_FOUND" };

export interface ChatImageStripHandlerOptions {
  /** Late-bound to the same host PaseoApi instance that serves the plugin's other RPCs. */
  getPaseo: () => any | null;
  /** Test seam; production uses current user's home for the existing trusted artifact roots. */
  trustedImageHome?: string;
  maxPages?: number;
  /** R221 explicit protection budgets for the unified bounded timeline reader. */
  maxEntries?: number;
  maxBytes?: number;
  timeoutMs?: number;
  /** Optional low-frequency diagnostic sink (never receives user text or paths). */
  log?: (line: string) => void;
  /** R1-O-01 test seam; production wall clock. */
  now?: () => number;
  /** Authority-text cache TTL; defaults to 30 seconds. Image bytes are never cached here. */
  cacheTtlMs?: number;
  /** R2-S-02 test seam: total cached authoritative-text character budget (production default 2 MiB chars). */
  maxCachedChars?: number;
}

/**
 * R208 authoritative reader. Client input is strictly {agentId,messageId,index}; the text,
 * destination and trust roots are recomputed server-side from Paseo 0.23.0's official timeline.pages().
 * All errors collapse to the four closed QA image codes, with no paths / names / stacks.
 *
 * R1-MF-03 threat model: Paseo 0.22.4 PluginHandlerContext exposes only `{paseo}` (no caller
 * identity), and plugin RPCs are only reachable by an already-authenticated UI client. This is a
 * read-only attachment preview, not a control action; QA's guardQaControlTarget describes where
 * interactive QA controls are offered, not an authorization boundary. Applying it here would
 * break image strips in child/archived chats the user may already open. We deliberately do NOT
 * apply that guard: confidentiality/integrity come from the same trusted roots + realpath
 * containment + raster magic used by QA image reads, uniformly for root/child/archived/background
 * sessions. The RPC never accepts paths, never writes, and cannot target another host by URL.
 */
export function createChatMessageImageHandler(options: ChatImageStripHandlerOptions) {
  const trustedHome = options.trustedImageHome ?? homedir();
  // R221 D-C5: old 50-page cap collapsed under 0.23.0's 512 KiB page budget. Keep an explicit
  // large page/entry/byte/time budget and report "budget not exhausted" separately from "absent".
  const maxPages = options.maxPages ?? 200;
  const maxEntries = options.maxEntries ?? 20_000;
  const maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const now = options.now ?? Date.now;
  const cacheTtlMs = options.cacheTtlMs ?? 30_000;
  const authorityTextCache = new Map<string, { text: string; expiresAt: number }>();
  const inflightAuthority = new Map<string, Promise<string | null>>();
  const maxCachedTexts = 256;
  const maxCachedChars = Math.max(0, options.maxCachedChars ?? 2 * 1024 * 1024);
  let cachedAuthorityChars = 0;
  const incompleteThrottle = createFailureThrottle({
    log: options.log ?? (() => {}),
    everyN: 10,
    everyMs: 60_000,
  });
  const sweepExpiredAuthority = (at: number): void => {
    for (const [key, entry] of authorityTextCache) {
      if (entry.expiresAt <= at) {
        authorityTextCache.delete(key);
        cachedAuthorityChars -= entry.text.length;
      }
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

  /**
   * R221 D-C5 / R225: unified bounded pages reader using only 0.23.0 timeline.pages().
   * A repeated stable messageId with divergent text is ambiguous and fails closed; malformed/error
   * pages fail closed. Budget exhaustion is tracked separately from a confirmed absence and only
   * emits a throttled structural diagnostic.
   *
   * R258: when the client supplies the authoritative `textHash` (Antigravity account switches may
   * reuse `step-N` ids for different bodies), only entries whose recomputed text hash matches are
   * considered. Matching duplicate same-hash entries are not ambiguous unless two entries with the
   * same (messageId, textHash) actually carry different text. Without textHash the legacy scan is
   * unchanged: duplicate messageIds with divergent text still fail closed.
   */
  const readAuthoritativeText = async (paseo: any, agentId: string, messageId: string, textHash?: string): Promise<string | null> => {
    let timeline: any;
    try { timeline = paseo.agents.ref(agentId).timeline; } catch { return null; }
    if (!timeline || typeof timeline.pages !== "function") return null;
    let found: string | null = null;
    let ambiguous = false;
    const scan = await scanTimeline<unknown>(timeline as TimelineLike<unknown>, {
      limit: 200,
      maxPages,
      maxEntries,
      maxBytes,
      timeoutMs,
      onPage(entries) {
        for (let index = entries.length - 1; index >= 0; index -= 1) {
          const item = (entries[index] as { item?: { type?: unknown; messageId?: unknown; text?: unknown } } | null)?.item;
          if (!item || typeof item !== "object" || item.type !== "assistant_message"
            || item.messageId !== messageId || typeof item.text !== "string") continue;
          if (textHash !== undefined && chatMessageTextHash(item.text) !== textHash) continue;
          if (found !== null && found !== item.text) { ambiguous = true; return "stop"; }
          found = item.text;
        }
        return undefined;
      },
    });
    if (ambiguous) return null;
    if (found !== null) {
      incompleteThrottle.recovered("image-strip:authority-budget", "[chat-annotations] 主聊附图条权威原文读取已恢复");
      return found;
    }
    if (!scan.complete) {
      const budgetReason = scan.reason === "page_limit" || scan.reason === "entries_limit" || scan.reason === "bytes_limit" || scan.reason === "time_limit";
      if (budgetReason) {
        incompleteThrottle.failure(
          "image-strip:authority-budget",
          "[chat-annotations] 主聊附图条权威原文读取预算未穷尽（降级为不可用，未完成分页）",
          scan.reason,
        );
      }
      return null;
    }
    // Complete scan with no matching assistant_message: confirmed absence, never mislabeled as budget exhaustion.
    incompleteThrottle.recovered("image-strip:authority-budget", "[chat-annotations] 主聊附图条权威原文读取已恢复");
    return null;
  };

  /**
   * R1-O-01 + R2-S-02: cache only the authoritative text per (agentId,messageId) for a short TTL
   * and share one in-flight backward-pagination scan across concurrent image requests. The server
   * never caches image bytes (the client reuses its existing secure-image LRU by design, R2-O-01).
   * RPC shape is unchanged. Failures are not cached. Reads/writes opportunistically sweep expired
   * entries; capacity is bounded by both entry count (256) and total text characters (default 2 MiB
   * chars); an individually oversized text is never inserted. Eviction is oldest insertion first.
   */
  const readAuthoritativeTextShared = (paseo: any, agentId: string, messageId: string, textHash?: string): Promise<string | null> => {
    const key = `${agentId}\u0000${messageId}\u0000${textHash ?? ""}`;
    const atRead = now();
    sweepExpiredAuthority(atRead);
    const cached = authorityTextCache.get(key);
    if (cached && cached.expiresAt > atRead) return Promise.resolve(cached.text);
    const running = inflightAuthority.get(key);
    if (running) return running;
    const task = readAuthoritativeText(paseo, agentId, messageId, textHash).then(text => {
      const atWrite = now();
      sweepExpiredAuthority(atWrite);
      if (text !== null && cacheTtlMs > 0 && text.length <= maxCachedChars) {
        const existing = authorityTextCache.get(key);
        if (existing) {
          authorityTextCache.delete(key);
          cachedAuthorityChars -= existing.text.length;
        }
        authorityTextCache.set(key, { text, expiresAt: atWrite + cacheTtlMs });
        cachedAuthorityChars += text.length;
        while (authorityTextCache.size > maxCachedTexts || cachedAuthorityChars > maxCachedChars) {
          const oldest = authorityTextCache.keys().next().value as string | undefined;
          if (oldest === undefined) break;
          const evicted = authorityTextCache.get(oldest);
          if (evicted) cachedAuthorityChars -= evicted.text.length;
          authorityTextCache.delete(oldest);
        }
      }
      return text;
    }).finally(() => { inflightAuthority.delete(key); });
    inflightAuthority.set(key, task);
    return task;
  };

  return async (rawInput: unknown): Promise<ChatMessageImageReadOutput> => {
    try {
      const parsed = chatMessageImageReadInputSchema.safeParse(rawInput);
      if (!parsed.success) return NOT_FOUND;
      const input = parsed.data;
      const paseo = options.getPaseo();
      if (!paseo) return NOT_FOUND;
      const agent = await refreshAgent(paseo, input.agentId);
      if (!agent) return NOT_FOUND;
      const text = await readAuthoritativeTextShared(paseo, input.agentId, input.messageId, input.textHash);
      if (text === null) return NOT_FOUND;
      const candidate = extractChatStripImageCandidates(text).items[input.index];
      if (!candidate) return NOT_FOUND;
      // R1-MF-01: candidate.destination is already decoded exactly once by the shared recognizer.
      // Never percent-decode it again (that would turn literal %2520 -> %20 -> space).
      if (!isLocalRasterPath(candidate.destination)) return { ok: false, code: "UNSUPPORTED" };
      // R254 / REQ-122: candidate.destination is already decoded once. Absolute paths keep trusted roots;
      // workspace-relative paths require an absolute cwd and are confined strictly to [cwd] (never home artifact roots).
      const target = resolveDecodedWorkspaceLocalImageTarget(candidate.destination, candidate.relative === true, { cwd: agent.cwd, trustedHome });
      if (!target.ok) return { ok: false, code: target.code };
      return await readSafeRasterImage({ path: target.path, roots: target.roots });
    } catch { return NOT_FOUND; }
  };
}
