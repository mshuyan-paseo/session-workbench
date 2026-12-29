import { homedir } from "node:os";
import { chatMessageImageReadInputSchema, type ChatMessageImageReadOutput } from "../../shared/chat-image-contract.ts";
import { extractChatStripImageCandidates } from "../../shared/chat-image-strip.ts";
import { isLocalRasterPath } from "../../shared/local-image-reference.ts";
import { readSafeRasterImage, trustedQaImageRoots } from "../qa/images.ts";

const NOT_FOUND: ChatMessageImageReadOutput = { ok: false, code: "NOT_FOUND" };

export interface ChatImageStripHandlerOptions {
  /** Late-bound to the same host PaseoApi instance that serves the plugin's other RPCs. */
  getPaseo: () => any | null;
  /** Test seam; production uses current user's home for the existing trusted artifact roots. */
  trustedImageHome?: string;
  maxPages?: number;
  /** R1-O-01 test seam; production wall clock. */
  now?: () => number;
  /** Authority-text cache TTL; defaults to 30 seconds. Image bytes are never cached here. */
  cacheTtlMs?: number;
}

/**
 * R208 authoritative reader. Client input is strictly {agentId,messageId,index}; the text,
 * destination and trust roots are recomputed server-side from Paseo's official timeline refetch.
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
  const maxPages = options.maxPages ?? 50;
  const now = options.now ?? Date.now;
  const cacheTtlMs = options.cacheTtlMs ?? 30_000;
  const authorityTextCache = new Map<string, { text: string; expiresAt: number }>();
  const inflightAuthority = new Map<string, Promise<string | null>>();
  const MAX_CACHED_AUTHORITY_TEXTS = 256;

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
   * Newest-pages-first bounded backward pagination through official timeline.refetch. A repeated
   * stable messageId with divergent text is ambiguous and fails closed; malformed/error pages fail closed.
   */
  const readAuthoritativeText = async (paseo: any, agentId: string, messageId: string): Promise<string | null> => {
    let timeline: any;
    try { timeline = paseo.agents.ref(agentId).timeline; } catch { return null; }
    if (!timeline || typeof timeline.refetch !== "function") return null;
    let found: string | null = null;
    let opts: { direction: "tail" | "before"; cursor?: unknown; limit: number } = { direction: "tail", limit: 200 };
    const seenCursors = new Set<string>();
    for (let page = 0; page < maxPages; page += 1) {
      let response: any;
      try { response = await timeline.refetch(opts); } catch { return null; }
      const payload = response?.payload ?? response;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)
        || (payload.error !== undefined && payload.error !== null) || !Array.isArray(payload.entries)) return null;
      for (let index = payload.entries.length - 1; index >= 0; index -= 1) {
        const item = (payload.entries[index] as any)?.item;
        if (!item || typeof item !== "object" || item.type !== "assistant_message"
          || item.messageId !== messageId || typeof item.text !== "string") continue;
        if (found !== null && found !== item.text) return null;
        found = item.text;
      }
      if (payload.hasOlder !== true) return found;
      const cursor = payload.startCursor;
      if (!cursor || typeof cursor !== "object") return null;
      let key: string;
      try { key = JSON.stringify(cursor); } catch { return null; }
      if (seenCursors.has(key)) return null;
      seenCursors.add(key);
      opts = { direction: "before", cursor, limit: 200 };
    }
    // Did not reach the oldest page within the bound: do not claim an unambiguous authoritative hit.
    return null;
  };

  /**
   * R1-O-01: cache only the authoritative text (never image bytes) per (agentId,messageId) for a
   * short TTL and share one in-flight backward-pagination scan across concurrent image requests.
   * RPC shape is unchanged. Failures are not cached so transient errors can recover on retry.
   */
  const readAuthoritativeTextShared = (paseo: any, agentId: string, messageId: string): Promise<string | null> => {
    const key = `${agentId}\u0000${messageId}`;
    const cached = authorityTextCache.get(key);
    if (cached) {
      if (cached.expiresAt > now()) return Promise.resolve(cached.text);
      authorityTextCache.delete(key);
    }
    const running = inflightAuthority.get(key);
    if (running) return running;
    const task = readAuthoritativeText(paseo, agentId, messageId).then(text => {
      if (text !== null && cacheTtlMs > 0) {
        authorityTextCache.delete(key);
        authorityTextCache.set(key, { text, expiresAt: now() + cacheTtlMs });
        while (authorityTextCache.size > MAX_CACHED_AUTHORITY_TEXTS) {
          const oldest = authorityTextCache.keys().next().value as string | undefined;
          if (oldest === undefined) break;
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
      const text = await readAuthoritativeTextShared(paseo, input.agentId, input.messageId);
      if (text === null) return NOT_FOUND;
      const candidate = extractChatStripImageCandidates(text).items[input.index];
      if (!candidate) return NOT_FOUND;
      // R1-MF-01: candidate.destination is already decoded exactly once by the shared recognizer.
      // Never percent-decode it again (that would turn literal %2520 -> %20 -> space).
      if (!isLocalRasterPath(candidate.destination)) return { ok: false, code: "UNSUPPORTED" };
      const cwd = typeof agent.cwd === "string" && agent.cwd.length > 0 ? agent.cwd : undefined;
      // Single contract: reuse current trusted roots + realpath reader exactly; no extra link policy.
      return await readSafeRasterImage({ path: candidate.destination, roots: trustedQaImageRoots(cwd, trustedHome) });
    } catch { return NOT_FOUND; }
  };
}
