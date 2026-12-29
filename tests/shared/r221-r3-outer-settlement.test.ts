import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequirementHandlers } from "../../server/requirements/index.ts";
import { METADATA_KEY, type RequirementItem, type RequirementLiveFacts, type RequirementSessionDoc } from "../../shared/contracts.ts";
import { createScopedPaseo, CALL_SCOPE_ENDED_MESSAGE, DAEMON_CLIENT_CLOSED_MESSAGE } from "./r221-faithful-host.ts";

const CHILD = "11111111-1111-4111-8111-111111111111";
const SLOW_MS = 6_000;

function item(patch: Partial<RequirementItem> & { id: string }): RequirementItem {
  return { title: "需求", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1, ...patch } as RequirementItem;
}

function liveDoc(): RequirementSessionDoc {
  return {
    version: 1, agentId: "a", nextSeq: 2, archivedAt: null, updatedAt: 1,
    items: [item({ id: "R1", title: "慢于外层总预算的在办需求", status: "in_progress", assignees: [CHILD] })],
  };
}

/** 6000ms > inner 3000ms/outer 5000ms budgets. agents.list ignores signal and resolves only at 6000ms. */
function createSlow6000Service(doc: RequirementSessionDoc) {
  const metadata: Record<string, unknown> = { [METADATA_KEY]: structuredClone(doc) };
  const calls = { probeCalls: 0, hostListCalls: 0, aborted: 0 };
  const slow = <T>(value: T, signal: AbortSignal | undefined): Promise<T> => new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const timer = setTimeout(finish, SLOW_MS);
    const onAbort = () => {
      calls.aborted += 1;
      // Mode B: observe/count abort but ignore it; natural resolve arrives at 6000ms.
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
  const quickDirectory = { self: { serverId: "srv_self" }, hosts: [] };
  const service = {
    agents: {
      async list(options: any = {}) {
        const parent = options?.filter?.labels?.["paseo.parent-agent-id"];
        if (typeof parent === "string" && parent.length > 0) {
          calls.probeCalls += 1;
          return await slow({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }, options?.signal as AbortSignal | undefined);
        }
        return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref(agentId: string) {
        return {
          id: agentId,
          async refresh() {
            return { agent: { id: agentId, status: "idle", nextTurnPending: false, metadata: structuredClone(metadata) }, project: null };
          },
          async setMetadata(patch: Record<string, unknown>) {
            for (const [key, value] of Object.entries(patch)) {
              if (value === null || value === undefined) delete metadata[key];
              else metadata[key] = structuredClone(value);
            }
            return {};
          },
        };
      },
    },
    hosts: { async list() { calls.hostListCalls += 1; return quickDirectory; } },
  };
  return { service, calls, metadata };
}

test("R221/R225 0.23.0 servicePaseo live：内层 agents.list 6000ms 忽略 signal，长命服务保持硬超时返回不卡死，scoped pending 恒 0 且自机 fail-closed", async () => {
  const raw = createSlow6000Service(liveDoc());
  const scoped = createScopedPaseo(raw.service);
  const handlers = createRequirementHandlers({ paseo: raw.service as any });
  const logs: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try {
    const scope = scoped.openScoped();
    let result: RequirementLiveFacts | undefined;
    let pendingAtReturn = -1;
    let abortedAtReturn = -1;
    const startedAt = Date.now();
    let elapsed = 0;
    try {
      result = await handlers.live({ agentId: "a" });
      elapsed = Date.now() - startedAt;
    } finally {
      pendingAtReturn = scope.state.pending.size;
      abortedAtReturn = raw.calls.aborted;
      await scope.dispose();
    }
    assert.equal(pendingAtReturn, 0, "0.23 service path never uses scoped handle");
    assert.equal(abortedAtReturn, 1, "hard timeout aborts raw service request");
    assert.equal(result?.coverage.complete, false, "late natural resolve after hard timeout stays degraded");
    assert.equal(result?.coverage.unobservedHosts.some(h => h.hostId === "self"), true, "self host remains fail-closed unobserved");
    assert.ok(elapsed < 5_500, `0.23 hard timeout must return under outer 5.5s bound, elapsed=${elapsed}`);
    assert.ok(raw.calls.probeCalls >= 1, "slow local probe actually ran");
    const scopeError = logs.some(line => line.includes(DAEMON_CLIENT_CLOSED_MESSAGE) || line.includes(CALL_SCOPE_ENDED_MESSAGE) || line.includes("Caller-scoped"));
    assert.equal(scopeError, false, `scope errors leaked: ${logs.join(" | ")}`);
  } finally {
    console.warn = originalWarn;
    await handlers.dispose();
  }
});
