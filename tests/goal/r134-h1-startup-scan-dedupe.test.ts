import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine } from "../../server/goal/engine.ts";
import { probeRequirementChildren } from "../../server/goal/remote-probe.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { RequirementService } from "../../server/requirements/service.ts";
import { RequirementStore } from "../../server/requirements/store.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { METADATA_KEY as REQUIREMENTS_METADATA_KEY, type RequirementItem } from "../../shared/contracts.ts";
import { isOpenRequirement } from "../../shared/requirements.ts";
import { R57FakeHost, iso, settle } from "./helpers/r57-round4-fake-host.ts";

/**
 * R134 / SW-H1：重载 startupScan 去重与跨重载投影保序防重写。
 * 先红后绿：记录 5 个活跃目标在全新引擎实例上的分方法 RPC 次数、零写投影与跨重载 seq 单调。
 */

const BASE = Date.parse("2026-02-01T00:00:00.000Z");
const PROJECTION_KEY = "session-workbench-requirement-wake";
const PROJECTION_SCHEMA = "session-workbench-requirement-wake/v1";
const CAPABILITIES = ["requirement_wake_projection", "suppress_empty_requirements"];
const PROJECTION_TTL_MS = 15 * 60_000;

function goalFor(agentId: string, extra: Partial<GoalDoc> = {}): GoalDoc {
  return {
    ...newGoalDoc(agentId, `持续推进 ${agentId} 的长期目标`, BASE - 10_000),
    lastActiveProvider: "claude",
    lastActiveModel: "m1",
    baselineTurnId: "seed-turn",
    baselineAt: BASE - 9_000,
    lastTurn: { turnId: "seed-turn", outcome: "completed", at: BASE - 8_000 },
    // 已由用户停止：重载仅做状态核对/投影发布，不续跑也不产生无关发送写入。
    obstruction: { reason: "user_stopped", since: BASE - 7_500 },
    ...extra,
  };
}

function persistedProjection(over: Record<string, unknown> = {}) {
  return {
    schema: PROJECTION_SCHEMA,
    instanceId: "old-engine-instance",
    seq: 7,
    publishedAt: BASE - 60_000,
    validUntil: BASE - 60_000 + PROJECTION_TTL_MS,
    capabilities: [...CAPABILITIES],
    hasDispatchableWork: false,
    emptyIds: [],
    emptyWakeEligible: false,
    fingerprint: null,
    ...over,
  };
}

function req(id: string, over: Partial<RequirementItem> = {}): RequirementItem {
  return {
    id,
    title: `需求 ${id}`,
    detail: `需求 ${id} 的完整说明`,
    status: "pending",
    revision: 1,
    createdAt: BASE - 1000,
    updatedAt: BASE - 1000,
    ...over,
  };
}

interface RpcTally {
  refresh: number;
  timelineRefetch: number;
  setMetadata: number;
  agentsList: number;
  hostsList: number;
  hostsClient: number;
  remoteAgentsList: number;
}

function tally(host: R57FakeHost): RpcTally {
  const count = (method: string) => host.calls.filter(call => call.method === method).length;
  return {
    refresh: count("refresh"),
    timelineRefetch: count("timeline.refetch"),
    setMetadata: count("setMetadata"),
    agentsList: count("agents.list"),
    hostsList: 0,
    hostsClient: 0,
    remoteAgentsList: 0,
  };
}

/** 安装一台在线远端主机：旧实现即使没有开放需求也会做远端 BFS（hosts.list → hosts.client → remote agents.list）。 */
function installRemote(host: R57FakeHost, counters: { hostsList: number; hostsClient: number; remoteAgentsList: number }): void {
  host.api.hosts = {
    async list() {
      counters.hostsList += 1;
      return {
        self: { serverId: "srv_self" },
        hosts: [{ serverId: "srv_remote", label: "远端开发机", status: "online", connectedAt: iso(BASE - 1000), enabled: true }],
      };
    },
    async client() {
      counters.hostsClient += 1;
      return {
        agents: {
          async list() {
            counters.remoteAgentsList += 1;
            return { entries: [], pageInfo: { hasMore: false } };
          },
        },
        async dispose() {},
      };
    },
  };
}

interface EngineFixture {
  host: R57FakeHost;
  engine: GoalEngine;
  legacyOpenCalls: () => number;
  legacyAllCalls: () => number;
  snapshotCalls: () => number;
  state: { items: RequirementItem[] };
  hostCounters: { hostsList: number; hostsClient: number; remoteAgentsList: number };
}

function setupEngine(agentIds: string[], options: { items?: RequirementItem[]; projection?: Record<string, unknown> | null } = {}): EngineFixture {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  const hostCounters = { hostsList: 0, hostsClient: 0, remoteAgentsList: 0 };
  installRemote(host, hostCounters);
  for (const agentId of agentIds) {
    const metadata: Record<string, any> = { [GOAL_METADATA_KEY]: goalFor(agentId) };
    if (options.projection !== null) metadata[PROJECTION_KEY] = options.projection ?? persistedProjection();
    if (options.items !== undefined) {
      metadata[REQUIREMENTS_METADATA_KEY] = {
        version: 1, agentId, nextSeq: 100, archivedAt: null, updatedAt: BASE, items: options.items,
      };
    }
    host.addAgent(agentId, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata });
  }
  const state = { items: options.items ?? [] };
  let legacyOpen = 0;
  let legacyAll = 0;
  let snapshots = 0;
  const tx = new MetadataTransactionManager(host.api.agents);
  const optionsObject: any = {
    tx,
    paseo: host.api,
    clock: host.clock,
    nonce: () => "r134-h1",
    log: () => {},
    continuationDelayMs: 1500,
    // 旧基线只认识这两个回调：各自 refresh 一次（现实生产接线的重复读取模型）。
    getOpenRequirements: async (agentId: string) => {
      legacyOpen += 1;
      await host.api.agents.ref(agentId).refresh();
      return state.items.filter(isOpenRequirement);
    },
    getAllRequirements: async (agentId: string) => {
      legacyAll += 1;
      await host.api.agents.ref(agentId).refresh();
      return state.items;
    },
    // R134 新生产接线：由 RequirementService 从引擎已取得的 metadata 快照解析（零额外 RPC）。
    getRequirementSnapshot: async (agentId: string, metadata?: Readonly<Record<string, unknown>> | null) => {
      snapshots += 1;
      const source = metadata === undefined ? (await host.api.agents.ref(agentId).refresh())?.agent?.metadata ?? null : metadata;
      const items = source?.[REQUIREMENTS_METADATA_KEY] ? state.items : [];
      return { openItems: items.filter(isOpenRequirement), allItems: items, metadata: source ?? null };
    },
  };
  const engine = new GoalEngine(optionsObject);
  return {
    host, engine, state, hostCounters,
    legacyOpenCalls: () => legacyOpen,
    legacyAllCalls: () => legacyAll,
    snapshotCalls: () => snapshots,
  };
}

test("R134-H1-01 5 活跃目标重载去重：需求 open/all 合并读取、无需求跳过远端/本机子会话探测、投影语义未变零写且旧投影原样保留", async () => {
  const agents = ["goal-1", "goal-2", "goal-3", "goal-4", "goal-5"];
  const f = setupEngine(agents, { items: [] });
  await f.engine.startupScan();
  const base = tally(f.host);
  const counted: RpcTally = { ...base, ...f.hostCounters };
  // 量化供报告：5 个活跃目标一次 startupScan 的分方法只读 RPC。
  console.log(`[R134-H1] reload-5-goals ${JSON.stringify(counted)} legacyOpen=${f.legacyOpenCalls()} legacyAll=${f.legacyAllCalls()} snapshot=${f.snapshotCalls()}`);

  // 生产合并快照：每目标恰好一次，不再分别调用 open/all 两回调。
  assert.equal(f.snapshotCalls(), 5, "每活跃目标需求快照只读一次");
  assert.equal(f.legacyOpenCalls(), 0, "有合并快照时不得再单独读 open");
  assert.equal(f.legacyAllCalls(), 0, "有合并快照时不得再单独读 all");
  // RPC 压降：旧实现每目标 reconcile refresh + open refresh + all refresh + publish tx.refresh = 4（5 目标 20）。
  assert.ok(counted.refresh <= 5, `5 目标重载 refresh 应仅剩每目标 reconcile 权威快照 1 次（实际 ${counted.refresh}）`);
  assert.equal(counted.refresh, 5, "每目标仅 1 次 refresh");
  // 投影语义未变且未过期：零 setMetadata，旧 instanceId/seq/publishedAt/validUntil 原样保留。
  assert.equal(counted.setMetadata, 0, "跨重载语义未变且未过期必须零写 setMetadata（旧实现每目标无条件重写并把 seq 归 1）");
  for (const agentId of agents) {
    const p = f.host.metadata(agentId)[PROJECTION_KEY];
    assert.deepEqual(p, persistedProjection(), `${agentId} 旧投影必须逐字段原样保留，不得被新实例改写`);
    assert.equal(p.seq, 7);
    assert.equal(p.instanceId, "old-engine-instance");
  }
  // 无任何开放需求：直接跳过远端主机 BFS 与本机子会话探测。
  assert.equal(f.hostCounters.hostsList, 0, "无需求不调用 hosts.list");
  assert.equal(f.hostCounters.hostsClient, 0, "无需求不获取远端 routed client");
  assert.equal(f.hostCounters.remoteAgentsList, 0, "无需求不调用远端 agents.list");
  // 自身枚举 1 次 + 每目标 hasLocalChildren 既有等待事实核对 1 次 = 6；需求守卫不再对零需求目标额外做本机 BFS 列表（旧 11）。
  assert.equal(counted.agentsList, 6, "仅保留 startupScan 枚举与既有 hasLocalChildren 等待事实核对，需求守卫零额外本机探测");
});

test("R134-H1-02 跨重载语义确有变化：基于持久化已有 seq 单调 +1（7→8 不归 1），新 instanceId 与有效期刷新", async () => {
  const f = setupEngine(["main-root"], { items: [req("R85", { title: "新增空着的 R85" })] });
  await f.engine.startupScan();
  const p = f.host.metadata("main-root")[PROJECTION_KEY];
  assert.ok(p, "语义变化必须写投影");
  assert.equal(p.seq, 8, "跨重载新实例发布必须沿用持久化 seq=7 单调 +1，绝不归 1");
  assert.notEqual(p.instanceId, "old-engine-instance", "语义变化由新引擎实例发布，instanceId 为新实例身份");
  assert.equal(p.publishedAt, BASE, "publishedAt 刷新为本次发布时刻");
  assert.equal(p.validUntil, BASE + PROJECTION_TTL_MS);
  assert.equal(p.hasDispatchableWork, true);
  assert.deepEqual(p.emptyIds, ["R85"]);
  assert.equal(f.host.calls.filter(call => call.method === "setMetadata" && call.agentId === "main-root").length, 1, "语义变化仅写 1 次投影");
  // 同一新实例再次重载同一语义：已写投影未过期 → 零写。
  const writesBefore = f.host.calls.filter(call => call.method === "setMetadata").length;
  await f.engine.onChoicesChanged("main-root");
  assert.equal(f.host.calls.filter(call => call.method === "setMetadata").length, writesBefore, "同一实例语义未变且未过期零写");
  assert.equal(f.host.metadata("main-root")[PROJECTION_KEY].seq, 8, "零写不递增 seq");
});

test("R134-H1-03 probeRequirementChildren skip：无可推进/等待远端的需求时直接返回完整空观测，零远端目录/客户端/本机查询", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  const counters = { hostsList: 0, hostsClient: 0, remoteAgentsList: 0 };
  installRemote(host, counters);
  const probe = await probeRequirementChildren(host.api as any, "main-root", { skip: true } as any);
  assert.deepEqual(probe, { children: [], observation: { directoryOk: true, localComplete: true, remotes: [] } });
  assert.deepEqual(counters, { hostsList: 0, hostsClient: 0, remoteAgentsList: 0 });
  assert.equal(host.calls.filter(call => call.method === "agents.list").length, 0, "跳过时也不做本机子会话列表查询");
  // 对照正控：不 skip 时仍完整走 hosts.list/远端 BFS（旧实现行为不回归）。
  const full = await probeRequirementChildren(host.api as any, "main-root");
  assert.ok(counters.hostsList >= 1 && counters.remoteAgentsList >= 1, "需要探测时必须走完整远端 BFS");
  assert.equal(full.children.length, 0);
  assert.equal(full.observation.directoryOk, true);
});

test("R134-H1-04 RequirementService 合并快照：同一次 metadata 同时给出 open/all 且从引擎已知 metadata 解析零刷新；无快照入参时只刷新一次", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  const items = [
    req("R1", { status: "pending", revision: 2 }),
    req("R2", { status: "done", revision: 3 }),
    req("R3", { status: "in_progress", revision: 1 }),
  ];
  const doc = { version: 1, agentId: "main-root", nextSeq: 4, archivedAt: null, updatedAt: BASE, items };
  host.addAgent("main-root", { status: "idle", labels: {}, metadata: { [REQUIREMENTS_METADATA_KEY]: doc } });
  const service = new RequirementService(new RequirementStore(host.api.agents, new MetadataTransactionManager(host.api.agents)));
  try {
    const snapshot = (service as any).itemsSnapshot;
    assert.equal(typeof snapshot, "function", "RequirementService 必须提供合并读取入口 itemsSnapshot");
    const before = host.calls.filter(call => call.method === "refresh").length;
    const fromMetadata = await snapshot.call(service, "main-root", host.metadata("main-root"));
    assert.equal(host.calls.filter(call => call.method === "refresh").length, before, "提供已知 metadata 时解析 open/all 零额外 refresh");
    assert.deepEqual(fromMetadata.openItems.map((item: RequirementItem) => item.id), ["R1", "R3"]);
    assert.deepEqual(fromMetadata.allItems.map((item: RequirementItem) => item.id), ["R1", "R2", "R3"]);
    assert.equal(fromMetadata.allItems.length, 3);
    const readBefore = host.calls.filter(call => call.method === "refresh").length;
    const fromRead = await snapshot.call(service, "main-root");
    assert.equal(host.calls.filter(call => call.method === "refresh").length, readBefore + 1, "未提供 metadata 时只做 1 次权威 refresh，同快照派生 open/all");
    assert.deepEqual(fromRead.openItems.map((item: RequirementItem) => item.id), ["R1", "R3"]);
    assert.deepEqual(fromRead.allItems.map((item: RequirementItem) => item.id), ["R1", "R2", "R3"]);
    // 归档 / 无文档与旧接口一致：均返回空。
    const archived = await snapshot.call(service, "main-root", { [REQUIREMENTS_METADATA_KEY]: { ...doc, archivedAt: BASE } });
    assert.deepEqual(archived.openItems, []);
    assert.deepEqual(archived.allItems, []);
    const none = await snapshot.call(service, "main-root", {});
    assert.deepEqual(none.openItems, []);
    assert.deepEqual(none.allItems, []);
  } finally {
    await service.dispose();
  }
});

test("R134-r2-D3 keep 旧投影同步本地单调高水位：跨重载保留 seq=7 后暂停清理投影再恢复，后续发布严格 seq>=高水位+1（7→8），清理绝不重置高水位", async () => {
  const f = setupEngine(["main-root"], { items: [] });
  try {
    await f.engine.startupScan();
    await settle(30);
    const kept = f.host.metadata("main-root")[PROJECTION_KEY];
    assert.equal(kept.seq, 7, "跨重载语义未变 keep 旧投影 seq=7 零写");
    assert.equal(kept.instanceId, "old-engine-instance");
    assert.equal(f.host.calls.filter(call => call.method === "setMetadata").length, 0, "keep 零写");

    // 暂停：清理投影键（仅内存中的单调高水位绝不可被清掉）。
    await f.engine.control({ agentId: "main-root", action: "pause" });
    await settle(80);
    assert.equal(f.host.metadata("main-root")[PROJECTION_KEY], undefined, "pause 清理投影自有键");

    // 恢复：新发布必须从持久化 keep 到的旧代际 seq=7 继续 +1，绝不归 1 倒退。
    await f.engine.control({ agentId: "main-root", action: "resume" });
    await settle(100);
    const resumed = f.host.metadata("main-root")[PROJECTION_KEY];
    assert.ok(resumed, "resume 后重新发布投影");
    assert.ok(resumed.seq >= 8, `keep seq=7 后暂停恢复必须单调 ≥8（旧实现因 keep 未记高水位而退回 seq=1，实际 ${resumed.seq}）`);
    assert.equal(resumed.seq, 8, "首次恢复发布严格 highWater(7)+1=8");

    // 再一轮暂停/恢复：清理仍不重置水位，严格 8→9。
    await f.engine.control({ agentId: "main-root", action: "pause" });
    await settle(80);
    assert.equal(f.host.metadata("main-root")[PROJECTION_KEY], undefined);
    await f.engine.control({ agentId: "main-root", action: "resume" });
    await settle(100);
    const resumedAgain = f.host.metadata("main-root")[PROJECTION_KEY];
    assert.ok(resumedAgain);
    assert.equal(resumedAgain.seq, 9, "暂停清理多次也绝不重置高水位，后续发布严格 +1");
  } finally {
    await f.engine.dispose();
  }
});
