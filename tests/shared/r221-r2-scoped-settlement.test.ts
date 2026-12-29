import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequirementHandlers } from "../../server/requirements/index.ts";
import { createRequirementTools, REQUIREMENT_UPSERT_TOOL } from "../../server/requirements/agent-tools.ts";
import { RequirementService } from "../../server/requirements/service.ts";
import { RequirementStore } from "../../server/requirements/store.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { METADATA_KEY, type RequirementItem, type RequirementLiveFacts, type RequirementSessionDoc } from "../../shared/contracts.ts";
import { createScopedPaseo, CALL_SCOPE_ENDED_MESSAGE, DAEMON_CLIENT_CLOSED_MESSAGE } from "./r221-faithful-host.ts";

const CHILD = "11111111-1111-4111-8111-111111111111";
const SLOW_MS = 3023;

function item(patch: Partial<RequirementItem> & { id: string }): RequirementItem {
  return { title: "需求", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1, ...patch } as RequirementItem;
}

function liveDoc(): RequirementSessionDoc {
  return {
    version: 1, agentId: "a", nextSeq: 2, archivedAt: null, updatedAt: 1,
    items: [item({ id: "R1", title: "慢探针在办需求", status: "in_progress", assignees: [CHILD] })],
  };
}

function toolDoc(): RequirementSessionDoc {
  const marker = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  return {
    version: 1, agentId: "a", nextSeq: 3, archivedAt: null, updatedAt: 1,
    items: [item({ id: "R1", title: "较小等待项", status: "pending", size: "small", latestNote: `暂不开工：等 ${marker} 完成后继续` })],
  };
}

/**
 * R225: 0.23.0 long-lived service may ignore the SDK signal and resolve late. The hard timeout
 * must still return promptly, abort the request, and never promote a late natural success.
 */
function createSlowService(doc: RequirementSessionDoc) {
  const metadata: Record<string, unknown> = { [METADATA_KEY]: structuredClone(doc) };
  const calls = { probeCalls: 0, aborted: 0 };
  const service = {
    agents: {
      async list(options: any = {}) {
        const parent = options?.filter?.labels?.["paseo.parent-agent-id"];
        if (typeof parent === "string" && parent.length > 0) {
          calls.probeCalls += 1;
          const signal = options?.signal as AbortSignal | undefined;
          return await new Promise((resolve) => {
            const timer = setTimeout(() => resolve({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }), SLOW_MS);
            const onAbort = () => { calls.aborted += 1; /* ignore-signal: abort observed, natural resolve still arrives late */ };
            if (signal?.aborted) onAbort();
            else signal?.addEventListener("abort", onAbort, { once: true });
            void timer;
          });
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
  };
  return { service, calls, metadata };
}

function assertNoScopeErrors(logs: string[]): void {
  assert.equal(
    logs.some(line => line.includes(DAEMON_CLIENT_CLOSED_MESSAGE) || line.includes(CALL_SCOPE_ENDED_MESSAGE) || line.includes("Caller-scoped")),
    false,
    `scope errors leaked: ${logs.join(" | ")}`,
  );
}

test("R221/R225 0.23.0 servicePaseo live：长命服务忽略 signal 晚到 resolve，硬超时3s降级且不冒充完整覆盖、scoped 零使用", async () => {
  const raw = createSlowService(liveDoc());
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
    try {
      result = await handlers.live({ agentId: "a" });
    } finally {
      pendingAtReturn = scope.state.pending.size;
      abortedAtReturn = raw.calls.aborted;
      await scope.dispose();
    }
    assert.equal(pendingAtReturn, 0, "0.23 service live never uses scoped context, pending stays 0");
    assert.equal(abortedAtReturn, 1, "raw service request aborted at hard timeout");
    assert.equal(result!.coverage.complete, false, "hard timeout degrades even if raw service resolves late");
    assert.equal(result!.coverage.unobservedHosts.some(h => h.hostId === "self"), true, "self host stays fail-closed unobserved");
    assertNoScopeErrors(logs);
  } finally {
    console.warn = originalWarn;
    await handlers.dispose();
  }
});

test("R221/R225 0.23.0 servicePaseo requirement_upsert 工具：长命句柄硬超时不挂死，scoped 零使用", async () => {
  const raw = createSlowService(toolDoc());
  const scoped = createScopedPaseo(raw.service);
  const tx = new MetadataTransactionManager(raw.service.agents as any);
  const service = new RequirementService(new RequirementStore(raw.service.agents as any, tx));
  const tools = createRequirementTools(async () => service, () => raw.service as any);
  const upsert = tools.find(tool => tool.name === REQUIREMENT_UPSERT_TOOL)!;
  const logs: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try {
    const scope = scoped.openScoped();
    let pendingAtReturn = -1;
    let abortedAtReturn = -1;
    try {
      const result: any = await upsert.execute(
        { items: [{ title: "新开工大项", status: "in_progress", doneWhen: "完成", size: "large" }] },
        { agent: { id: "a" }, paseo: scope.paseo } as any,
      );
      assert.ok(result && typeof result === "object", "0.23 tool returns structured result");
    } finally {
      pendingAtReturn = scope.state.pending.size;
      abortedAtReturn = raw.calls.aborted;
      await scope.dispose();
    }
    assert.equal(pendingAtReturn, 0, "tool uses long-lived service and scoped pending remains 0");
    assert.equal(abortedAtReturn, 1, "hard timeout aborts raw long-lived tool probe");
    assertNoScopeErrors(logs);
  } finally {
    console.warn = originalWarn;
    await service.dispose().catch(() => {});
    await tx.dispose().catch(() => {});
  }
});
