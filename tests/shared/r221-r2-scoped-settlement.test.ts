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
type SlowMode = "abort-delay-reject" | "ignore-signal";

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

/** Strict 0.22.4-like service: agents.list ignores SDK signal or rejects asynchronously 10ms after abort. */
function createModeService(doc: RequirementSessionDoc, mode: SlowMode) {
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
              if (mode === "abort-delay-reject") {
                // Real-world asynchronous cancellation path: reject 10ms AFTER abort(), not synchronously.
                setTimeout(() => finish(() => reject(new Error("slow agents.list rejected 10ms after abort"))), 10);
              }
              // ignore-signal mode: abort is observed/counted but the request naturally resolves at 3023ms.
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

async function runLegacyLive(mode: SlowMode) {
  const raw = createModeService(liveDoc(), mode);
  const scoped = createScopedPaseo(raw.service);
  const handlers = createRequirementHandlers();
  const logs: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try {
    const scope = scoped.openScoped();
    let result: RequirementLiveFacts | undefined;
    let pendingAtReturn = -1;
    let abortedAtReturn = -1;
    try {
      result = await handlers.live({ agentId: "a" }, { paseo: scope.paseo } as any);
    } finally {
      pendingAtReturn = scope.state.pending.size;
      abortedAtReturn = raw.calls.aborted;
      await scope.dispose();
    }
    assert.equal(pendingAtReturn, 0, `${mode}: legacy live returned with scoped work pending (${pendingAtReturn})`);
    assert.equal(abortedAtReturn, 1, `${mode}: timeout abort fired before handler return`);
    assert.ok(raw.calls.probeCalls >= 1, `${mode}: slow local probe actually ran`);
    assert.ok(result && typeof result === "object", `${mode}: live returns facts`);
    assert.equal(result!.coverage.complete, false, `${mode}: late natural success must still be treated as timeout/incomplete, never full coverage`);
    assert.equal(result!.coverage.unobservedHosts.some(h => h.hostId === "self"), true, `${mode}: self host is fail-closed unobserved`);
    assertNoScopeErrors(logs);
  } finally {
    console.warn = originalWarn;
    await handlers.dispose();
  }
}

async function runLegacyTool(mode: SlowMode) {
  const raw = createModeService(toolDoc(), mode);
  const scoped = createScopedPaseo(raw.service);
  const tx = new MetadataTransactionManager(raw.service.agents as any);
  const service = new RequirementService(new RequirementStore(raw.service.agents as any, tx));
  // Legacy wiring: no injected long-lived servicePaseo getter available.
  const tools = createRequirementTools(async () => service, () => undefined);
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
      assert.ok(result && typeof result === "object", `${mode}: legacy tool returns structured result`);
    } finally {
      pendingAtReturn = scope.state.pending.size;
      abortedAtReturn = raw.calls.aborted;
      await scope.dispose();
    }
    assert.equal(pendingAtReturn, 0, `${mode}: legacy tool returned with scoped work pending (${pendingAtReturn})`);
    assert.equal(abortedAtReturn, 1, `${mode}: tool timeout abort fired before return`);
    assert.ok(raw.calls.probeCalls >= 1, `${mode}: tool guard probe actually ran`);
    assertNoScopeErrors(logs);
  } finally {
    console.warn = originalWarn;
    await service.dispose().catch(() => {});
    await tx.dispose().catch(() => {});
  }
}

async function runPinnedLive(mode: SlowMode) {
  const raw = createModeService(liveDoc(), mode);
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
      result = await handlers.live({ agentId: "a" }, { paseo: scope.paseo } as any);
    } finally {
      pendingAtReturn = scope.state.pending.size;
      abortedAtReturn = raw.calls.aborted;
      await scope.dispose();
    }
    assert.equal(pendingAtReturn, 0, `${mode}: 0.23 service live never uses scoped context, pending stays 0`);
    assert.equal(abortedAtReturn, 1, `${mode}: raw service request aborted at hard timeout`);
    assert.equal(result!.coverage.complete, false, `${mode}: hard timeout degrades even if raw service resolves at 3023ms`);
    assertNoScopeErrors(logs);
  } finally {
    console.warn = originalWarn;
    await handlers.dispose();
  }
}

async function runPinnedTool(mode: SlowMode) {
  const raw = createModeService(toolDoc(), mode);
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
      assert.ok(result && typeof result === "object", `${mode}: 0.23 tool returns structured result`);
    } finally {
      pendingAtReturn = scope.state.pending.size;
      abortedAtReturn = raw.calls.aborted;
      await scope.dispose();
    }
    assert.equal(pendingAtReturn, 0, `${mode}: 0.23 tool uses long-lived service and scoped pending remains 0`);
    assert.equal(abortedAtReturn, 1, `${mode}: hard timeout aborts raw long-lived tool probe`);
    assertNoScopeErrors(logs);
  } finally {
    console.warn = originalWarn;
    await service.dispose().catch(() => {});
    await tx.dispose().catch(() => {});
  }
}

test("R221 R2-M01 legacy live 模式A：abort 后10ms异步 reject，handler 真正等待结算后仍超时降级，pendingAtReturn===0", async () => {
  await runLegacyLive("abort-delay-reject");
});

test("R221 R2-M01 legacy live 模式B：agents.list 忽略 signal 3023ms自然 resolve，handler 仍等待结算并按超时降级不冒充完整覆盖，pendingAtReturn===0", async () => {
  await runLegacyLive("ignore-signal");
});

test("R221 R2-M01 legacy requirement_upsert 工具模式A：abort 后10ms异步 reject，工具返回前等待结算且 pendingAtReturn===0", async () => {
  await runLegacyTool("abort-delay-reject");
});

test("R221 R2-M01 legacy requirement_upsert 工具模式B：agents.list 忽略 signal 3023ms自然 resolve，仍按超时fail-closed且 pendingAtReturn===0", async () => {
  await runLegacyTool("ignore-signal");
});

test("R221 R2-M01 0.23.0 servicePaseo live 模式B：长命服务忽略 signal 晚到 resolve，硬超时3s降级且 scoped pendingAtReturn===0", async () => {
  await runPinnedLive("ignore-signal");
});

test("R221 R2-M01 0.23.0 servicePaseo requirement_upsert 工具模式B：长命句柄硬超时不挂死，scoped pendingAtReturn===0", async () => {
  await runPinnedTool("ignore-signal");
});
