import { homedir } from "node:os";
import { chatMessageImageReadInputSchema, type ChatMessageImageReadOutput } from "../../shared/chat-image-contract.ts";
import { extractChatStripImageCandidates } from "../../shared/chat-image-strip.ts";
import { decodeLocalImageDestination } from "../../shared/local-image-reference.ts";
import { readSafeRasterImage, trustedQaImageRoots } from "../qa/images.ts";

const NOT_FOUND: ChatMessageImageReadOutput = { ok: false, code: "NOT_FOUND" };

export interface ChatImageStripHandlerOptions {
  /** Late-bound to the same host PaseoApi instance that serves the plugin's other RPCs. */
  getPaseo: () => any | null;
  /** Test seam; production uses current user's home for the existing trusted artifact roots. */
  trustedImageHome?: string;
  maxPages?: number;
}

/**
 * R208 authoritative reader. Client input is strictly {agentId,messageId,index}; the text,
 * destination and trust roots are recomputed server-side from Paseo's official timeline refetch.
 * All errors collapse to the four closed QA image codes, with no paths / names / stacks.
 */
export function createChatMessageImageHandler(options: ChatImageStripHandlerOptions) {
  const trustedHome = options.trustedImageHome ?? homedir();
  const maxPages = options.maxPages ?? 50;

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

  return async (rawInput: unknown): Promise<ChatMessageImageReadOutput> => {
    try {
      const parsed = chatMessageImageReadInputSchema.safeParse(rawInput);
      if (!parsed.success) return NOT_FOUND;
      const input = parsed.data;
      const paseo = options.getPaseo();
      if (!paseo) return NOT_FOUND;
      const agent = await refreshAgent(paseo, input.agentId);
      if (!agent) return NOT_FOUND;
      const text = await readAuthoritativeText(paseo, input.agentId, input.messageId);
      if (text === null) return NOT_FOUND;
      const candidate = extractChatStripImageCandidates(text).items[input.index];
      if (!candidate) return NOT_FOUND;
      const decoded = decodeLocalImageDestination(candidate.destination);
      if (!decoded.ok) return { ok: false, code: "NOT_ALLOWED" };
      const cwd = typeof agent.cwd === "string" && agent.cwd.length > 0 ? agent.cwd : undefined;
      // Single contract: reuse current trusted roots + realpath reader exactly; no extra link policy.
      return await readSafeRasterImage({ path: decoded.path, roots: trustedQaImageRoots(cwd, trustedHome) });
    } catch { return NOT_FOUND; }
  };
}
