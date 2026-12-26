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

test("R152-R134-H1-02 需求语义变化也绝不发布 R126 投影：历史残留键原样保留、零投影写入且重复事件不刷写", async () => {
  const f = setupEngine(["main-root"], { items: [req("R85", { title: "新增空着的 R85" })] });
  try {
    await f.engine.startupScan();
    await settle(30);
    const oldProjection = persistedProjection();
    assert.deepEqual(f.host.metadata("main-root")[PROJECTION_KEY], oldProjection, "R152 不再发布/续写/清理历史投影键，旧值逐字段原样保留");
    assert.equal(f.host.calls.filter(call => call.method === "setMetadata" && call.agentId === "main-root").length, 0, "R152 退役投影后即使需求语义变化也零 setMetadata");
    // 需求与需求守卫事件反复触发：仍零写、旧键不变。
    await f.engine.onChoicesChanged("main-root");
    await settle(30);
    assert.equal(f.host.calls.filter(call => call.method === "setMetadata" && call.agentId === "main-root").length, 0, "重复评估仍零投影写入");
    assert.deepEqual(f.host.metadata("main-root")[PROJECTION_KEY], oldProjection, "历史键静默忽略且绝不被改写");
    assert.equal(PROJECTION_TTL_MS, 15 * 60_000);
  } finally {
    await f.engine.dispose();
  }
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

test("R152-R134-r2-D3 退役投影生命周期：pause/resume 静默忽略历史投影键（不清理不重写不报错），恢复后目标正常运行", async () => {
  const f = setupEngine(["main-root"], { items: [] });
  try {
    await f.engine.startupScan();
    await settle(30);
    const oldProjection = persistedProjection();
    assert.deepEqual(f.host.metadata("main-root")[PROJECTION_KEY], oldProjection);
    assert.equal(f.host.calls.filter(call => call.method === "setMetadata").length, 0, "keep 零写");
    // 暂停：不再清理历史投影键（静默忽略，只保留其他插件/历史数据原样）。
    await f.engine.control({ agentId: "main-root", action: "pause" });
    await settle(80);
    assert.deepEqual(f.host.metadata("main-root")[PROJECTION_KEY], oldProjection, "pause 不清理也不重写历史投影键");
    assert.equal(f.host.goal("main-root").paused, true, "目标暂停正常落盘");
    // 恢复：不再发布新投影，旧键仍原样保留；恢复后的目标运行态正常。
    await f.engine.control({ agentId: "main-root", action: "resume" });
    await settle(100);
    assert.deepEqual(f.host.metadata("main-root")[PROJECTION_KEY], oldProjection, "resume 不重写历史投影键");
    assert.notEqual(f.host.goal("main-root").paused, true, "目标恢复正常");
    assert.equal(f.host.metadata("main-root")[PROJECTION_KEY].seq, 7, "历史键 seq 绝不递增");
    await f.engine.control({ agentId: "main-root", action: "pause" });
    await settle(80);
    await f.engine.control({ agentId: "main-root", action: "resume" });
    await settle(100);
    assert.deepEqual(f.host.metadata("main-root")[PROJECTION_KEY], oldProjection, "多轮 pause/resume 历史投影键始终原样保留");
  } finally {
    await f.engine.dispose();
  }
});
