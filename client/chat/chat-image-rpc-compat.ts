import type {
  ChatMessageImageReadOutput,
  ChatSessionImageReadOutput,
} from "../../shared/chat-image-contract.ts";

/**
 * R257 r5 / R4-B4: backward compatibility coordinator between the R258 client (always prefers the
 * new `textHash` field) and old strict servers (v0.9.8 / ae195be7) whose `.strict()` read-input
 * schemas reject `textHash` either by throwing at the Paseo RPC layer or by the old handler
 * returning `{ ok:false, code:"NOT_FOUND" }`.
 *
 * The capability is cached per hostId (bounded 64 hosts, 60s TTL) and list probes are shared by
 * `${hostId}\0${agentId}` so 8 concurrent strip thumbnails never stampede the list RPC. Safety is
 * never weakened: once a host is confirmed `supported`, NOT_FOUND is returned as-is and textHash is
 * never stripped/retried; only a real legacy server (strict throw fallback or an unhashed legacy
 * assistant list) may downgrade.
 */

type HostTextHashCapability = "unknown" | "supported" | "legacy";
type ListRpc = (input: { agentId: string }) => Promise<any>;
type CompatResponse = { ok?: unknown; code?: unknown } & Record<string, unknown>;

const TEXT_HASH_COMPAT_TTL_MS = 60_000;
const TEXT_HASH_COMPAT_MAX_HOSTS = 64;
const TEXT_HASH_RE = /^[0-9a-f]{16}$/;

interface HostCapabilityEntry {
  state: "supported" | "legacy";
  expiresAt: number;
}

const hostCapabilities = new Map<string, HostCapabilityEntry>();
const inFlightListProbes = new Map<string, Promise<HostTextHashCapability>>();

function probeKey(hostId: string, agentId: string): string {
  return `${hostId}\u0000${agentId}`;
}

function currentHostCapability(hostId: string): HostTextHashCapability {
  const entry = hostCapabilities.get(hostId);
  if (!entry) return "unknown";
  if (entry.expiresAt <= Date.now()) {
    hostCapabilities.delete(hostId);
    return "unknown";
  }
  return entry.state;
}

/** Record that a host accepted `textHash` (supported) or proved to be an old strict server (legacy). */
export function markHostTextHashSupport(hostId: string, supported: boolean): void {
  hostCapabilities.delete(hostId);
  hostCapabilities.set(hostId, {
    state: supported ? "supported" : "legacy",
    expiresAt: Date.now() + TEXT_HASH_COMPAT_TTL_MS,
  });
  while (hostCapabilities.size > TEXT_HASH_COMPAT_MAX_HOSTS) {
    const oldest = hostCapabilities.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    hostCapabilities.delete(oldest);
  }
}

/** Test-only isolation (clears capability cache and shared in-flight probes). */
export function resetChatImageRpcCompatForTests(): void {
  hostCapabilities.clear();
  inFlightListProbes.clear();
}
/** Alias for test harnesses that use the shorter reset name. */
export const resetChatImageRpcCompat = resetChatImageRpcCompatForTests;

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; code?: unknown };
  return candidate.name === "AbortError" || candidate.code === "ABORT_ERR";
}

/**
 * Probe the host capability through the gallery list RPC, single-flight per hostId+agentId.
 * Semantics are deliberately conservative:
 *  - any assistant item with a valid 16-hex textHash -> new server -> supported (never downgrade);
 *  - at least one assistant item and every assistant item lacks textHash -> old server -> legacy;
 *  - no assistant items / malformed or failed list / invalid-only hash fields -> unknown (no downgrade).
 */
async function probeHostTextHashSupport(hostId: string, agentId: string, listRpc: ListRpc): Promise<HostTextHashCapability> {
  const known = currentHostCapability(hostId);
  if (known !== "unknown") return known;
  const key = probeKey(hostId, agentId);
  const running = inFlightListProbes.get(key);
  if (running) return running;
  const task = (async (): Promise<HostTextHashCapability> => {
    try {
      const response: any = await listRpc({ agentId });
      if (!response || typeof response !== "object" || response.ok !== true || !Array.isArray(response.items)) return "unknown";
      const assistants = response.items.filter((item: any) => item && typeof item === "object" && item.kind === "assistant");
      if (assistants.length === 0) return "unknown";
      if (assistants.some((item: any) => typeof item.textHash === "string" && TEXT_HASH_RE.test(item.textHash))) {
        markHostTextHashSupport(hostId, true);
        return "supported";
      }
      if (assistants.every((item: any) => item.textHash === undefined)) {
        markHostTextHashSupport(hostId, false);
        return "legacy";
      }
      return "unknown";
    } catch {
      return "unknown";
    }
  })();
  inFlightListProbes.set(key, task);
  try {
    return await task;
  } finally {
    if (inFlightListProbes.get(key) === task) inFlightListProbes.delete(key);
  }
}

interface CompatReadCoreArgs {
  hostId: string;
  agentId: string;
  textHash?: string;
  newInput: Record<string, unknown>;
  legacyInput: Record<string, unknown>;
  invoke: (input: any) => Promise<any>;
  listRpc?: ListRpc;
}

async function readWithTextHashCompat({ hostId, agentId, textHash, newInput, legacyInput, invoke, listRpc }: CompatReadCoreArgs): Promise<any> {
  const hasTextHash = typeof textHash === "string" && textHash.length > 0;
  const initialState = currentHostCapability(hostId);
  // Legacy hosts (and calls without any hash) go straight to the old wire shape, zero textHash.
  if (!hasTextHash || initialState === "legacy") return await invoke(legacyInput);

  let result: CompatResponse | undefined;
  try {
    result = await invoke(newInput);
  } catch (error) {
    if (isAbortError(error)) throw error;
    // Branch B: only a host not yet confirmed supported may try the old shape once.
    if (currentHostCapability(hostId) === "supported") throw error;
    let legacyResult: unknown;
    try {
      legacyResult = await invoke(legacyInput);
    } catch {
      throw error; // old shape still throws -> propagate the ORIGINAL exception
    }
    if (legacyResult && typeof legacyResult === "object" && typeof (legacyResult as CompatResponse).ok === "boolean") {
      markHostTextHashSupport(hostId, false);
      return legacyResult;
    }
    throw error;
  }

  if (result && typeof result === "object") {
    // Branch A: accepted schema (ok true or any non-NOT_FOUND business error) proves new support.
    if (result.ok === true || (result.ok === false && result.code !== "NOT_FOUND")) {
      markHostTextHashSupport(hostId, true);
      return result;
    }
  }
  if (!(result && typeof result === "object" && result.ok === false && result.code === "NOT_FOUND")) {
    // Unexpected/malformed response: never downgrade, return as-is for caller error handling.
    return result;
  }

  // Branch C: new shape returned NOT_FOUND. Re-read capability after the await (a concurrent tile
  // may already have finished the shared probe).
  const afterState = currentHostCapability(hostId);
  if (afterState === "supported") return result;
  if (afterState === "legacy") return await invoke(legacyInput);
  if (!listRpc) return result;
  const verdict = await probeHostTextHashSupport(hostId, agentId, listRpc);
  if (verdict === "legacy") return await invoke(legacyInput);
  // supported or unknown (no assistant items / invalid-only / list failure) -> strict fail-closed.
  return result;
}

export interface ChatMessageImageCompatArgs {
  hostId: string;
  agentId: string;
  messageId: string;
  index: number;
  textHash?: string;
  oldReadRpc: (input: any) => Promise<any>;
  listRpc?: ListRpc;
}

/** Compat wrapper for `session-workbench.chat.message.image.read` (message-bottom strip RPC). */
export async function readChatMessageImageCompat({
  hostId, agentId, messageId, index, textHash, oldReadRpc, listRpc,
}: ChatMessageImageCompatArgs): Promise<ChatMessageImageReadOutput> {
  const hashField = typeof textHash === "string" && textHash.length > 0 ? { textHash } : {};
  return await readWithTextHashCompat({
    hostId, agentId, textHash,
    newInput: { agentId, messageId, index, ...hashField },
    legacyInput: { agentId, messageId, index },
    invoke: input => oldReadRpc(input),
    listRpc,
  });
}

export interface ChatSessionAssistantImageCompatArgs {
  hostId: string;
  agentId: string;
  locator: string;
  index: number;
  textHash?: string;
  readRpc: (input: any) => Promise<any>;
  listRpc?: ListRpc;
}

/** Compat wrapper for assistant reads through `session-workbench.chat.session.image.read`. */
export async function readChatSessionAssistantImageCompat({
  hostId, agentId, locator, index, textHash, readRpc, listRpc,
}: ChatSessionAssistantImageCompatArgs): Promise<ChatSessionImageReadOutput> {
  const hashField = typeof textHash === "string" && textHash.length > 0 ? { textHash } : {};
  return await readWithTextHashCompat({
    hostId, agentId, textHash,
    newInput: { agentId, kind: "assistant", locator, index, ...hashField },
    legacyInput: { agentId, kind: "assistant", locator, index },
    invoke: input => readRpc(input),
    listRpc,
  });
}
