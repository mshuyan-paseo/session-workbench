import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequirementHandlers } from "../../server/requirements/index.ts";
import { createRequirementTools, REQUIREMENT_UPSERT_TOOL } from "../../server/requirements/agent-tools.ts";
import { RequirementService } from "../../server/requirements/service.ts";
import { RequirementStore } from "../../server/requirements/store.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { METADATA_KEY, type RequirementItem, type RequirementSessionDoc } from "../../shared/contracts.ts";
import { createScopedPaseo, CALL_SCOPE_ENDED_MESSAGE, DAEMON_CLIENT_CLOSED_MESSAGE } from "./r221-faithful-host.ts";

const CHILD = "11111111-1111-4111-8111-111111111111";
const SLOW_MS = 3023;

function item(patch: Partial<RequirementItem> & { id: string }): RequirementItem {
  return {
    title: "需求",
    detail: "",
    status: "pending",
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  } as RequirementItem;
}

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
          return await new Promise((resolve, reject) => {
            let settled = false;
            const finish = (fn: () => void) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              signal?.removeEventListener("abort", onAbort);
              fn();
            };
            const timer = setTimeout(() => finish(() => resolve({ entries: [], pageInfo: { hasMore: false, nextCursor: null } })), SLOW_MS);
            const onAbort = () => {
              calls.aborted += 1;
              finish(() => reject(new Error("slow agents.list aborted")));
            };
            if (signal?.aborted) onAbort();
            else signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref(agentId: string) {
        return {
          id: agentId,
          async refresh() {
            return {
              agent: {
                id: agentId,
                status: "idle",
                nextTurnPending: false,
                metadata: structuredClone(metadata),
              },
              project: null,
            };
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

test("R221 R1 MF-04 0.23.0 注入 servicePaseo：requirement_live 慢探针超时绝不把 scoped context.paseo 带出 handler，pendingAtReturn===0 且不逃逸", async (t) => {
  const doc: RequirementSessionDoc = {
    version: 1, agentId: "a", nextSeq: 2, archivedAt: null, updatedAt: 1,
    items: [item({ id: "R1", title: "在办需求", status: "in_progress", assignees: [CHILD] })],
  };
  const raw = createSlowService(doc);
  const scoped = createScopedPaseo(raw.service);
  const handlers = createRequirementHandlers({ paseo: raw.service as any });
  const logs: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try {
    const scope = scoped.openScoped();
    let result: unknown;
    try {
      result = await handlers.live({ agentId: "a" }, { paseo: scope.paseo } as any);
    } finally {
      const pendingAtReturn = scope.state.pending.size;
      await scope.dispose();
      assert.equal(pendingAtReturn, 0, `handler returned while scoped probe was still pending (${pendingAtReturn})`);
    }
    assert.ok(raw.calls.probeCalls >= 1, "the slow probe actually ran");
    assert.ok(raw.calls.aborted >= 1, "timeout must abort the in-flight long-lived probe");
    assert.equal(logs.some(line => line.includes(DAEMON_CLIENT_CLOSED_MESSAGE) || line.includes(CALL_SCOPE_ENDED_MESSAGE) || line.includes("Caller-scoped")), false, `no scope error logs: ${logs.join(" | ")}`);
    assert.ok(result && typeof result === "object", "live returns degraded facts on timeout");
  } finally {
    console.warn = origWarn;
    await handlers.dispose();
  }
});

test("R221 R1 MF-04 工具探针：requirement_upsert 在 0.23.0 使用注入长命 servicePaseo，慢 agents.list 超时先 abort 后返回 pendingAtReturn===0", async () => {
  const marker = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const doc: RequirementSessionDoc = {
    version: 1, agentId: "a", nextSeq: 3, archivedAt: null, updatedAt: 1,
    items: [item({
      id: "R1", title: "较小等待项", status: "pending", size: "small",
      latestNote: `暂不开工：等 ${marker} 完成后继续`,
    })],
  };
  const raw = createSlowService(doc);
  const scoped = createScopedPaseo(raw.service);
  const tx = new MetadataTransactionManager(raw.service.agents as any);
  const service = new RequirementService(new RequirementStore(raw.service.agents as any, tx));
  const tools = createRequirementTools(async () => service, () => raw.service as any);
  const upsert = tools.find(tool => tool.name === REQUIREMENT_UPSERT_TOOL)!;
  const logs: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try {
    const scope = scoped.openScoped();
    try {
      const result: any = await upsert.execute({ items: [{ title: "新开工大项", status: "in_progress", doneWhen: "完成", size: "large" }] }, { agent: { id: "a" }, paseo: scope.paseo } as any);
      assert.ok(result && typeof result === "object", "tool returns structured result");
    } finally {
      const pendingAtReturn = scope.state.pending.size;
      await scope.dispose();
      assert.equal(pendingAtReturn, 0, `tool returned while scoped probe still pending (${pendingAtReturn})`);
    }
    assert.ok(raw.calls.probeCalls >= 1, "upsert guard probe triggered");
    assert.ok(raw.calls.aborted >= 1, "tool probe timeout aborts the long-lived request");
    assert.equal(logs.some(line => line.includes(DAEMON_CLIENT_CLOSED_MESSAGE) || line.includes(CALL_SCOPE_ENDED_MESSAGE) || line.includes("Caller-scoped")), false, `no scope errors: ${logs.join(" | ")}`);
  } finally {
    console.warn = origWarn;
    await service.dispose().catch(() => {});
    await tx.dispose().catch(() => {});
  }
});

test("R221 R1 MF-04 0.22.4 无 servicePaseo 旧路径：scoped context.paseo 的慢探针在超时返回前 abort 取消在途请求，pendingAtReturn===0", async (t) => {
  const doc: RequirementSessionDoc = {
    version: 1, agentId: "a", nextSeq: 2, archivedAt: null, updatedAt: 1,
    items: [item({ id: "R1", title: "旧宿主在办需求", status: "in_progress", assignees: [CHILD] })],
  };
  const raw = createSlowService(doc);
  const scoped = createScopedPaseo(raw.service);
  const handlers = createRequirementHandlers();
  try {
    const scope = scoped.openScoped();
    try {
      await handlers.live({ agentId: "a" }, { paseo: scope.paseo } as any);
    } finally {
      const pendingAtReturn = scope.state.pending.size;
      await scope.dispose();
      assert.equal(pendingAtReturn, 0, `legacy scoped handler returned with ${pendingAtReturn} in-flight requests`);
    }
    assert.ok(raw.calls.probeCalls >= 1, "legacy local probe ran via scoped context");
    assert.ok(raw.calls.aborted >= 1, "legacy timeout must abort the in-flight scoped probe");
  } finally {
    await handlers.dispose();
  }
});
