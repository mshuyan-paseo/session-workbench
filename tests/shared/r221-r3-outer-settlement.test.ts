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
function toolDoc(): RequirementSessionDoc {
  const marker = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  return {
    version: 1, agentId: "a", nextSeq: 3, archivedAt: null, updatedAt: 1,
    items: [item({ id: "R1", title: "较小等待项", status: "pending", size: "small", latestNote: `暂不开工：等 ${marker} 完成后继续` })],
  };
}

/** 6000ms > outer 5000ms live budget. Both hosts.list and agents.list ignore signal and resolve only at 6000ms. */
function createSlow6000Service(doc: RequirementSessionDoc, slowTarget: "agents" | "hosts") {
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
          if (slowTarget === "agents") return await slow({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }, options?.signal as AbortSignal | undefined);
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
    hosts: {
      async list(options?: { signal?: AbortSignal }) {
        calls.hostListCalls += 1;
        if (slowTarget === "hosts") return await slow(quickDirectory, options?.signal);
        return quickDirectory;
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

async function legacyLiveWith(target: "agents" | "hosts") {
  const raw = createSlow6000Service(liveDoc(), target);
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
    const startedAt = Date.now();
    let elapsed = 0;
    try {
      result = await handlers.live({ agentId: "a" }, { paseo: scope.paseo } as any);
      elapsed = Date.now() - startedAt;
    } finally {
      pendingAtReturn = scope.state.pending.size;
      abortedAtReturn = raw.calls.aborted;
      await scope.dispose();
    }
    assert.equal(pendingAtReturn, 0, `${target}: legacy live returned with scoped work pending (${pendingAtReturn})`);
    assert.equal(abortedAtReturn, 1, `${target}: timeout abort fired before return`);
    assert.equal(result?.coverage.complete, false, `${target}: timeout must be incomplete coverage`);
    assert.equal(result?.coverage.timedOut, true, `${target}: outer 5s timeout must still classify timedOut after settlement`);
    assert.ok(elapsed >= SLOW_MS - 100, `${target}: handler must truly await 6000ms settlement, elapsed=${elapsed}`);
    assert.equal(raw.calls.hostListCalls >= 1 || raw.calls.probeCalls >= 1, true, `${target}: target slow probe actually ran`);
    assertNoScopeErrors(logs);
  } finally {
    console.warn = originalWarn;
    await handlers.dispose();
  }
}

async function legacyToolWith(target: "agents" | "hosts") {
  const raw = createSlow6000Service(toolDoc(), target);
  const scoped = createScopedPaseo(raw.service);
  const tx = new MetadataTransactionManager(raw.service.agents as any);
  const service = new RequirementService(new RequirementStore(raw.service.agents as any, tx));
  const tools = createRequirementTools(async () => service, () => undefined);
  const upsert = tools.find(tool => tool.name === REQUIREMENT_UPSERT_TOOL)!;
  const logs: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try {
    const scope = scoped.openScoped();
    let pendingAtReturn = -1;
    let abortedAtReturn = -1;
    const startedAt = Date.now();
    let elapsed = 0;
    try {
      const result: any = await upsert.execute(
        { items: [{ title: "新开工大项", status: "in_progress", doneWhen: "完成", size: "large" }] },
        { agent: { id: "a" }, paseo: scope.paseo } as any,
      );
      elapsed = Date.now() - startedAt;
      assert.ok(result && typeof result === "object", `${target}: legacy tool returns structured result`);
    } finally {
      pendingAtReturn = scope.state.pending.size;
      abortedAtReturn = raw.calls.aborted;
      await scope.dispose();
    }
    assert.equal(pendingAtReturn, 0, `${target}: legacy tool returned with scoped work pending (${pendingAtReturn})`);
    assert.equal(abortedAtReturn, 1, `${target}: timeout abort fired before tool return`);
    assert.ok(elapsed >= SLOW_MS - 100, `${target}: legacy tool must truly await 6000ms settlement, elapsed=${elapsed}`);
    assert.equal(raw.calls.hostListCalls >= 1 || raw.calls.probeCalls >= 1, true, `${target}: slow probe actually ran`);
    assertNoScopeErrors(logs);
  } finally {
    console.warn = originalWarn;
    await service.dispose().catch(() => {});
    await tx.dispose().catch(() => {});
  }
}

test("R221 R3-M01 legacy live 外层5s与内层agents.list 6000ms忽略signal：透传结算模式，等待至自然完成仍按超时降级，pendingAtReturn===0", async () => {
  await legacyLiveWith("agents");
});

test("R221 R3-M01 legacy live hosts.list 6000ms慢于外层总预算：目录探测同样等待结算并归类外层超时，pendingAtReturn===0 且 abortedAtReturn===1", async () => {
  await legacyLiveWith("hosts");
});

test("R221 R3-M01 legacy requirement_upsert 内层agents.list 6000ms忽略signal：工具等待真实结算后 fail-closed，pendingAtReturn===0", async () => {
  await legacyToolWith("agents");
});

test("R221 R3-M01 legacy requirement_upsert hosts.list 6000ms慢探针：目录调用同样进入结算链路，工具返回 pendingAtReturn===0", async () => {
  await legacyToolWith("hosts");
});

test("R221 R3-M01 0.23.0 servicePaseo live 6000ms忽略signal：长命服务路径保持硬超时返回不卡死，scoped pendingAtReturn===0", async () => {
  const raw = createSlow6000Service(liveDoc(), "agents");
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
      result = await handlers.live({ agentId: "a" }, { paseo: scope.paseo } as any);
      elapsed = Date.now() - startedAt;
    } finally {
      pendingAtReturn = scope.state.pending.size;
      abortedAtReturn = raw.calls.aborted;
      await scope.dispose();
    }
    assert.equal(pendingAtReturn, 0, "0.23 service path never uses scoped handle");
    assert.equal(abortedAtReturn, 1, "hard timeout aborts raw service request");
    assert.equal(result?.coverage.complete, false, "late natural resolve after hard timeout stays degraded");
    assert.ok(elapsed < 5_500, `0.23 hard timeout must return under outer 5.5s bound, elapsed=${elapsed}`);
    assertNoScopeErrors(logs);
  } finally {
    console.warn = originalWarn;
    await handlers.dispose();
  }
});
