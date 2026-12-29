import { test } from "node:test";
import assert from "node:assert/strict";
import { withPages } from "./helpers/timeline-pages.ts";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as EngineModule from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY } from "../../shared/goal/contracts.ts";
import { decide } from "../../shared/goal/runtime.ts";
import { resolveGoalCadence, type GoalCadenceOverrides } from "../../shared/goal/cadence.ts";

/**
 * 派单 143-B（目标模式状态机 / R52）：远端等待防误续跑回归。
 * 准则：远端主机离线、无法确认子会话是否结束 → 视为仍在等待；不设上限、到期也绝不续跑；
 * 主机恢复且稳定后仍须探针确认记录主机上没有运行中的本会话子会话，且上一回合 completed、目标未停、次数未用尽。
 */

const GoalEngine: any = (EngineModule as any).GoalEngine;
const parseGoalDoc: any = (EngineModule as any).parseGoalDoc;
const MAX_MS: number = (EngineModule as any).GOAL_REMOTE_WAIT_MAX_MS ?? -1;
const POLL_MS: number = (EngineModule as any).GOAL_REMOTE_WAIT_POLL_MS;
const STABLE_MS: number = (EngineModule as any).GOAL_REMOTE_RECONNECT_STABLE_MS;
const QUERY_TIMEOUT_MS: number = (EngineModule as any).GOAL_REMOTE_QUERY_TIMEOUT_MS;

const BASE = Date.parse("2026-01-01T00:00:00.000Z");
const ONE_HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const legacyFixture = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures/legacy-goal-docs.json"), "utf8"));

function createClock() {
  let current = BASE;
  let nextId = 1;
  const timers = new Map<number, { callback: () => void; at: number }>();
  return {
    now: () => current,
    setTimer: (callback: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { callback, at: current + Math.max(0, ms) });
      return id;
    },
    clearTimer: (id: number) => timers.delete(id),
    advance: (ms: number) => {
      const target = current + ms;
      for (;;) {
        let earliest: { id: number; callback: () => void; at: number } | null = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (earliest === null || timer.at < earliest.at)) earliest = { id, ...timer };
        }
        if (!earliest) break;
        current = earliest.at;
        timers.delete(earliest.id);
        earliest.callback();
      }
      current = target;
    },
    pending: () => timers.size,
  };
}

const flush = async (rounds = 40) => {
  for (let i = 0; i < rounds; i += 1) await new Promise(resolve => setImmediate(resolve));
};

async function travel(clock: ReturnType<typeof createClock>, ms: number, step = 250) {
  let left = ms;
  while (left > 0) {
    const delta = Math.min(step, left);
    clock.advance(delta);
    await flush(30);
    left -= delta;
  }
  await flush(20);
}

function hostRow(serverId: string, label: string, status: string, connectedAtIso: string | null) {
  return {
    registrationId: `hst_${serverId}`,
    serverId,
    label,
    source: { id: "local-client", key: serverId },
    metadata: {},
    enabled: status !== "disabled",
    status,
    targetDescription: `ssh ${label}`,
    lastOnlineAt: connectedAtIso,
    nextRetryAt: null,
    error: status === "offline" ? { code: "host_offline", message: "Cannot reach host" } : null,
    ...(status === "online" && connectedAtIso ? { connectedAt: connectedAtIso, version: "0.22.2", lastOnlineAt: connectedAtIso } : {}),
  };
}

function createFakeHosts() {
  const rows = new Map<string, any>();
  const children = new Map<string, any[]>();
  const probeFailures = new Map<string, Error>();
  const probeCalls: Array<{ serverId: string; agentId: string | undefined; options: any }> = [];
  let listFailure: Error | null = null;
  let listCalls = 0;
  let clientCalls = 0;
  let disposeCalls = 0;
  const api = {
    async list() {
      listCalls += 1;
      if (listFailure) throw listFailure;
      return structuredClone({
        self: { serverId: "srv-self", label: "公司-pc" },
        hosts: [...rows.values()],
      });
    },
    async client(serverId: string) {
      clientCalls += 1;
      const row = rows.get(serverId);
      if (!row || row.status !== "online") {
        throw Object.assign(new Error(`Host ${serverId} is offline`), { code: "host_offline", serverId });
      }
      return {
        agents: {
          async list(options: any) {
            probeCalls.push({ serverId, agentId: options?.filter?.labels?.["paseo.parent-agent-id"], options });
            const failure = probeFailures.get(serverId);
            if (failure) throw failure;
            const entries = (children.get(serverId) ?? []).map(entry => ({ agent: { ...entry } }));
            return { entries, pageInfo: { hasMore: false } };
          },
        },
        async dispose() { disposeCalls += 1; },
      };
    },
  };
  return {
    api, rows, children, probeCalls,
    listCalls: () => listCalls,
    clientCalls: () => clientCalls,
    disposeCalls: () => disposeCalls,
    setListFailure(error: Error | null) { listFailure = error; },
    setProbeFailure(serverId: string, error: Error | null) {
      if (error) probeFailures.set(serverId, error);
      else probeFailures.delete(serverId);
    },
    online(serverId: string, label: string, atMs: number) { rows.set(serverId, hostRow(serverId, label, "online", iso(atMs))); },
    offline(serverId: string, label: string, atMs?: number) { rows.set(serverId, hostRow(serverId, label, "offline", atMs === undefined ? null : iso(atMs))); },
    setChildren(serverId: string, entries: any[]) { children.set(serverId, entries.map(entry => ({ ...entry }))); },
  };
}

function setup(cadenceOptions: { cadence?: GoalCadenceOverrides; random?: () => number; quotaResetAt?: number } = {}) {
  const agents = new Map<string, any>();
  const timelines = new Map<string, any[]>();
  const localChildren: Array<{ agent: any }> = [];
  const hosts = createFakeHosts();
  const receipts = new Map<string, string>();
  const sends: Array<{ agentId: string; text: string; messageId: string; activeTurnBehavior: string }> = [];
  let metadataWrites = 0;
  const api: any = {
    agents: {
      ref(agentId: string) {
        return {
          async refresh() {
            const record = agents.get(agentId);
            if (!record) return null;
            return { agent: { ...record, metadata: { ...record.metadata } } };
          },
          async send(text: string, options?: { messageId?: string; activeTurnBehavior?: string }) {
            const id = options?.messageId;
            if (id !== undefined) {
              if (receipts.has(id) && receipts.get(id) !== text) throw new Error("agent_request_key_conflict");
              receipts.set(id, text);
            }
            sends.push({ agentId, text, messageId: id ?? "", activeTurnBehavior: options?.activeTurnBehavior ?? "" });
          },
          async setMetadata(patch: Record<string, unknown>) {
            const record = agents.get(agentId);
            if (!record) throw new Error(`代理 ${agentId} 不存在`);
            metadataWrites += 1;
            for (const [key, value] of Object.entries(patch)) {
              if (value === null) delete record.metadata[key];
              else record.metadata[key] = value;
            }
          },
          timeline: withPages({ async refetch() { return { entries: timelines.get(agentId) ?? [] }; } }),
        };
      },
      async list(options: any) {
        if (options?.filter?.labels) return { entries: localChildren, pageInfo: { hasMore: false } };
        return { entries: [...agents.values()].map(agent => ({ agent: { ...agent, metadata: { ...agent.metadata } } })), pageInfo: { hasMore: false } };
      },
    },
    hosts: hosts.api,
    ...(cadenceOptions.quotaResetAt !== undefined ? {
      providers: {
        async listUsage() {
          return { providers: [{ providerId: "claude", status: "available", windows: [
            { label: "5小时", usedPct: 100, remainingPct: 0, resetsAt: new Date(cadenceOptions.quotaResetAt!).toISOString() },
            { label: "周", usedPct: 100, remainingPct: 0, resetsAt: null },
          ] }] };
        },
      },
    } : {}),
  };
  agents.set("p", {
    id: "p", provider: "claude", model: "m1", status: "idle", metadata: {}, labels: {},
    backgroundWork: { count: 0 }, waitingOn: 0, localWaitingOn: 0, pendingPermissions: [],
  });
  const clock = createClock();
  const tx = new MetadataTransactionManager(api.agents);
  let nonceSeq = 0;
  const logs: string[] = [];
  const cadenceConfig = resolveGoalCadence(cadenceOptions.cadence);
  const makeEngine = (sharedTx: any) => new GoalEngine({
    tx: sharedTx, paseo: api, clock,
    nonce: () => `n${++nonceSeq}`,
    log: (message: string) => logs.push(message),
    continuationDelayMs: 1500,
    resumeWindowMs: 30_000,
    reconcileDebounceMs: 200,
    cadence: cadenceOptions.cadence,
    random: cadenceOptions.random ?? (() => 0),
  });
  const engine = makeEngine(tx);
  const emitUpdate = (agentId = "p") => {
    const a = agents.get(agentId);
    if (!a) return;
    engine.onAgentUpdate({
      kind: "upsert",
      agent: {
        id: agentId, provider: a.provider, model: a.model, status: a.status,
        metadata: { ...a.metadata }, labels: { ...(a.labels ?? {}) },
        backgroundWork: a.backgroundWork, waitingOn: a.waitingOn, localWaitingOn: a.localWaitingOn,
        nextTurnPending: a.nextTurnPending, pendingPermissions: a.pendingPermissions,
      },
    });
  };
  return {
    api, agents, timelines, localChildren, hosts, sends, clock, tx, engine, logs, emitUpdate, makeEngine,
    metadataWrites: () => metadataWrites,
    goal(agentId = "p"): any { return parseGoalDoc(agents.get(agentId)?.metadata, agentId); },
    agent(agentId = "p"): any { return agents.get(agentId); },
    decision() {
      const a = agents.get("p");
      return decide({
        doc: parseGoalDoc(a.metadata, "p"),
        live: { status: a.status, waitingOn: a.waitingOn, localWaitingOn: a.localWaitingOn, backgroundWork: a.backgroundWork, nextTurnPending: a.nextTurnPending, pendingPermissions: a.pendingPermissions },
      }, clock.now(), 30_000, cadenceConfig);
    },
  };
}

type Fixture = ReturnType<typeof setup>;

/** 建立生效目标并报告上一回合正常结束（completed），再进入远端权威等待。 */
async function beginRemoteWait(f: Fixture, text = "远端目标") {
  await f.engine.control({ agentId: "p", action: "set", text });
  await f.engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "t0", outcome: { kind: "completed" } });
  await flush(60);
  // 清掉正常完成回合触发的续跑，仅保留“上一回合 completed、目标生效、计数 0”的事实。
  f.sends.length = 0;
  const doc = f.goal();
  doc.continuationCount = 0;
  doc.continuationIntent = undefined;
  doc.awaitingAutoTurn = undefined;
  doc.continuedTurnIds = undefined;
  doc.lastContinuedTurnId = null;
  f.agent().metadata[GOAL_METADATA_KEY] = doc;
  f.agent().waitingOn = 1;
  f.agent().localWaitingOn = 0;
  f.emitUpdate();
  await travel(f.clock, 200);
}

async function dropWaiting(f: Fixture) {
  f.agent().waitingOn = 0;
  f.agent().localWaitingOn = 0;
  f.emitUpdate();
  await travel(f.clock, 200);
}

const setWaiting = async (f: Fixture, waitingOn: number, localWaitingOn: number) => {
  f.agent().waitingOn = waitingOn;
  f.agent().localWaitingOn = localWaitingOn;
  f.emitUpdate();
  await travel(f.clock, 200);
};

// ---- 常量契约 ----
test("R52 常量：不再有等待上限；有界轮询、重连稳定期、查询超时常量", () => {
  assert.equal(MAX_MS, -1, "已取消 10 分钟续跑上限（常量不导出）");
  assert.equal(POLL_MS, 2_000);
  assert.equal(STABLE_MS, 5_000);
  assert.equal(QUERY_TIMEOUT_MS, 3_000);
});

test("R52 断开 13 秒后恢复：全程零误续跑，等待计数回升后继续等待", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRemoteWait(f);
  assert.equal(f.goal().remoteWait.hosts[0].serverId, "srv-cage");
  assert.equal(f.decision().state, "waiting");

  f.hosts.offline("srv-cage", "cage", BASE);
  await dropWaiting(f);
  assert.equal(f.sends.length, 0, "断线瞬间绝不误发续跑");
  assert.equal(f.decision().state, "waiting");
  assert.equal(f.decision().text, "等待子任务（cage 离线）");
  assert.ok(f.goal().remoteWait.offline.includes("cage"));

  await travel(f.clock, 13_000);
  assert.equal(f.sends.length, 0, "断线 13 秒内零误续跑");
  assert.equal(f.goal().remoteWait.offline?.includes("cage"), true);

  f.hosts.online("srv-cage", "cage", f.clock.now());
  await travel(f.clock, 1_000);
  assert.equal(f.sends.length, 0, "刚重连稳定期内保持等待");
  await setWaiting(f, 1, 0);
  assert.equal(f.sends.length, 0);
  assert.equal(f.decision().state, "waiting", "权威等待计数恢复后维持等待");
  assert.equal(f.goal().remoteWait?.offline ?? null, null, "权威恢复后不再标记离线");
  assert.equal(f.goal().continuationCount, 0);
  await travel(f.clock, 3_000);
  assert.equal(f.sends.length, 0, "子会话仍在运行，绝不续跑");
});

test("R52 断线期间子会话完成：重连稳定窗口结束后探测无运行子会话，恰好续跑一次", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRemoteWait(f);

  f.hosts.offline("srv-cage", "cage", BASE);
  await dropWaiting(f);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  await travel(f.clock, 13_000);
  assert.equal(f.sends.length, 0);

  f.hosts.online("srv-cage", "cage", f.clock.now());
  await travel(f.clock, STABLE_MS - 1_000);
  assert.equal(f.sends.length, 0, "重连稳定时间未到不得续跑");
  await travel(f.clock, 1_000 + 32_000);
  assert.equal(f.sends.length, 1, "稳定后探测远端无运行子会话，恰好续跑一次");
  assert.ok(f.sends[0]!.text.startsWith("【目标模式续跑 1】"));
  assert.equal(f.goal().continuationCount, 1);
  assert.equal(f.goal().remoteWait, undefined, "放行后续跑记录清除 remoteWait");
  assert.ok(f.hosts.probeCalls.length >= 1);
  assert.equal(f.hosts.probeCalls[0]!.serverId, "srv-cage");
  assert.deepEqual(f.hosts.probeCalls[0]!.options.filter, { labels: { "paseo.parent-agent-id": "p" }, includeBackground: true }, "R57 第四轮 D/T3：服务端按父标签过滤；同父同主机请求合并、完整翻页");
  assert.ok(f.hosts.disposeCalls() >= 1, "hosts.client 路由句柄用完释放");
});

test("R52 重连后订阅首帧延迟：查询到远端子会话仍运行则继续等待，首帧恢复后正常收尾", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRemoteWait(f);

  f.hosts.offline("srv-cage", "cage", BASE);
  await dropWaiting(f);
  await travel(f.clock, 6_000);
  f.hosts.online("srv-cage", "cage", f.clock.now());
  await travel(f.clock, STABLE_MS + 32_000);
  assert.equal(f.sends.length, 0, "首帧延迟期间不得误续跑（远端探测兜底）");
  assert.ok(f.hosts.probeCalls.length >= 1, "稳定后已实际探测远端子会话");
  assert.equal(f.decision().state, "waiting");

  await setWaiting(f, 1, 0);
  assert.equal(f.sends.length, 0);
  assert.equal(f.decision().state, "waiting");

  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  await dropWaiting(f);
  await flush(80);
  assert.equal(f.sends.length, 1, "同连接子完成后恰好续跑一次");
  assert.ok(f.sends[0]!.text.startsWith("【目标模式续跑 1】"));
});

test("R52 连续多次闪断：每轮重连都重新核验，全程总续跑恰一次", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRemoteWait(f);

  for (let cycle = 1; cycle <= 2; cycle += 1) {
    f.hosts.offline("srv-cage", "cage", BASE);
    await dropWaiting(f);
    await travel(f.clock, 1_000);
    assert.equal(f.sends.length, 0, `第 ${cycle} 次断线不误续跑`);
    f.hosts.online("srv-cage", "cage", f.clock.now());
    await travel(f.clock, 1_500);
    assert.equal(f.sends.length, 0, `第 ${cycle} 次重连后保持等待`);
    await setWaiting(f, 1, 0);
    assert.equal(f.sends.length, 0);
  }

  f.hosts.offline("srv-cage", "cage", BASE);
  await dropWaiting(f);
  await travel(f.clock, 1_000);
  assert.equal(f.sends.length, 0);
  f.hosts.online("srv-cage", "cage", f.clock.now());
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  await travel(f.clock, STABLE_MS - 1_500);
  assert.equal(f.sends.length, 0, "最后一次重连稳定期未满不得续跑");
  await travel(f.clock, 1_500 + 32_000);
  assert.equal(f.sends.length, 1, "稳定且探测无运行子会话后恰好续跑一次");
  assert.equal(f.goal().continuationCount, 1);
});

test("R52 主机一直离线：连续 1 小时零续跑零耗次，胶囊如实显示主机离线；恢复后仍按三条件判定", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRemoteWait(f);

  f.hosts.offline("srv-cage", "cage", BASE);
  await dropWaiting(f);
  assert.equal(f.decision().state, "waiting");
  assert.equal(f.decision().text, "等待子任务（cage 离线）");
  await travel(f.clock, ONE_HOUR, 1_000);
  assert.equal(f.sends.length, 0, "主机持续离线 1 小时仍零发送（没有到期强制续跑）");
  assert.equal(f.goal().continuationCount, 0, "零次数消耗");
  assert.equal(f.goal().active, true);
  assert.equal(f.decision().state, "waiting");
  assert.equal(f.decision().action, "none");
  assert.deepEqual(f.goal().remoteWait.offline, ["cage"]);
  assert.ok(f.goal().obstruction === undefined, "没有落入受阻/已停，只是仍在等待");

  // 恢复：新 connectedAt → 稳定期 + 探针无运行子会话 → 正常续跑一次。
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  f.hosts.online("srv-cage", "cage", f.clock.now());
  await travel(f.clock, STABLE_MS + 32_000 + 500);
  assert.equal(f.sends.length, 1, "主机恢复且子会话已结束后才续跑");
  assert.ok(f.sends[0]!.text.startsWith("【目标模式续跑 1】"));
  assert.ok(!f.sends[0]!.text.includes("等待上限提醒"));
  assert.equal(f.goal().continuationCount, 1);
});

test("R52 无关主机长期离线：不记录不查询，不影响正常续跑时机", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.offline("srv-home", "home-pc");
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRemoteWait(f);
  const rw = f.goal().remoteWait;
  assert.deepEqual(rw.hosts.map((h: any) => h.serverId), ["srv-cage"], "只记录当时在线的远端主机");
  await travel(f.clock, 60_000);
  assert.equal(f.sends.length, 0, "子运行期间正常等待");

  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  const before = f.clock.now();
  await dropWaiting(f);
  await flush(80);
  assert.equal(f.sends.length, 1, "无关主机长期离线不影响续跑");
  assert.ok(f.clock.now() - before <= 500, "及时续跑，不等无关主机");
  assert.ok(f.hosts.probeCalls.every(call => call.serverId !== "srv-home"), "从不查询无关主机");
});

test("R52 子会话正常完成：同一连接无需稳定等待，waitingOn 降 0 后立即恰好续跑一次", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRemoteWait(f);
  assert.equal(f.goal().remoteWait.hosts[0].connectedAt, iso(BASE));

  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  const before = f.clock.now();
  await dropWaiting(f);
  await flush(80);
  assert.equal(f.sends.length, 1, "正常完成及时续跑恰好一次");
  assert.ok(f.clock.now() - before <= 200, "仅去抖 200ms，无额外稳定延迟");
  assert.equal(f.goal().continuationCount, 1);
});

test("R52 纯本机子会话：不触碰 hosts 接口，本机运行阻塞与完成后及时续跑行为不变", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  await f.engine.control({ agentId: "p", action: "set", text: "本机目标" });
  f.agent().waitingOn = 1;
  f.agent().localWaitingOn = 1;
  f.emitUpdate();
  await travel(f.clock, 200);
  assert.equal(f.sends.length, 0);
  assert.equal(f.decision().state, "waiting");
  assert.equal(f.goal().remoteWait, undefined, "纯本机等待不写 remoteWait");
  assert.equal(f.hosts.listCalls(), 0, "纯本机等待不调用 hosts.list");

  // 上一回合 completed 后本机等待计数清零，但本机 agents.list 仍有 running 子会话：仍等待（事实 waitingLocal）。
  f.agent().waitingOn = 0;
  f.agent().localWaitingOn = 0;
  f.localChildren.push({ agent: { id: "local-child", status: "running" } });
  await f.engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "t1", outcome: { kind: "completed" } });
  await travel(f.clock, 200);
  assert.equal(f.sends.length, 0, "本机 running 子会话阻塞续跑");
  assert.equal(f.goal().waitingLocal, true, "等待事实写入文档供胶囊同口径显示");
  assert.equal(f.decision().state, "waiting");
  assert.equal(f.hosts.listCalls(), 0);

  // 本机子会话完成：下一次状态事件触发重判 → 及时续跑一次。
  f.localChildren.length = 0;
  f.localChildren.push({ agent: { id: "local-child", status: "idle" } });
  f.emitUpdate();
  // R57 第三轮：无订阅本机子会话完成后保留 500ms 稳定窗（步长250ms，推进到924ms覆盖）。
  await travel(f.clock, 924);
  await flush(80);
  assert.equal(f.sends.length, 1, "本机子会话完成后及时续跑一次");
  assert.equal(f.goal().continuationCount, 1);
  assert.equal(f.hosts.listCalls(), 0);
  assert.equal(f.hosts.clientCalls(), 0);
});

test("R52 等待期间用户插话：清空远端等待，实时 running → 运行中，不自动补发", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRemoteWait(f);
  f.hosts.offline("srv-cage", "cage", BASE);
  await dropWaiting(f);
  assert.ok(f.goal().remoteWait);

  f.timelines.set("p", [{ turnId: "u1", item: { type: "user_message", text: "用户主动补充要求" } }]);
  f.agent().status = "running";
  await f.engine.onTurnBefore({ agent: { id: "p", provider: "claude" }, turnId: "u1" });
  await flush(60);
  assert.equal(f.decision().state, "running", "真实用户回合实时 running 且目标无停止原因 → 运行中");
  assert.equal(f.goal().continuationIntent, undefined, "用户回合清除待发续跑意图");
  assert.equal(f.sends.length, 0, "不自动发续跑");
  await travel(f.clock, ONE_HOUR, 1_000);
  assert.equal(f.sends.length, 0, "越过原 10 分钟也绝不补发");
  assert.equal(f.decision().state, "running");
});

test("R52 等待期间用户暂停目标：保持已暂停、清远端等待，长时间零发送", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRemoteWait(f);
  f.hosts.offline("srv-cage", "cage", BASE);
  await dropWaiting(f);

  const out = await f.engine.control({ agentId: "p", action: "pause" });
  assert.equal(out.goal.paused, true);
  assert.equal(f.goal().remoteWait, undefined);
  assert.equal(f.decision().state, "paused");
  await travel(f.clock, ONE_HOUR, 1_000);
  assert.equal(f.sends.length, 0, "暂停后绝不自动续跑");
  assert.equal(f.decision().state, "paused");
});

test("R52 等待期间用户清除目标：保持删除态、清远端等待，长时间零发送", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRemoteWait(f);
  f.hosts.offline("srv-cage", "cage", BASE);
  await dropWaiting(f);

  const out = await f.engine.control({ agentId: "p", action: "delete" });
  assert.equal(out.goal.status, "deleted");
  assert.equal(out.goal.active, false);
  await travel(f.clock, ONE_HOUR, 1_000);
  assert.equal(f.sends.length, 0, "目标已删除绝不续跑");
  assert.equal(f.goal().status, "deleted");
  assert.equal(f.decision().state, "hidden");
});

test("R52 等待期间插件重启：恢复主机记录继续等待，主机恢复前零续跑零耗次，恢复后恰一次", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRemoteWait(f);
  f.hosts.offline("srv-cage", "cage", BASE);
  await dropWaiting(f);
  const persisted = structuredClone(f.goal().remoteWait);
  assert.deepEqual(persisted.offline, ["cage"]);

  await f.engine.dispose();
  const tx2 = new MetadataTransactionManager(f.api.agents);
  const engine2 = f.makeEngine(tx2);
  await engine2.startupScan();
  await flush(80);
  assert.equal(f.sends.length, 0, "重启后不立即续跑");
  assert.equal(f.decision().state, "waiting");
  assert.deepEqual(f.goal().remoteWait.hosts.map((h: any) => h.serverId), ["srv-cage"]);
  await travel(f.clock, ONE_HOUR, 1_000);
  assert.equal(f.sends.length, 0, "主机仍离线，重启后再等 1 小时也零续跑");
  assert.equal(f.goal().continuationCount, 0);

  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  f.hosts.online("srv-cage", "cage", f.clock.now());
  await travel(f.clock, STABLE_MS + 32_000 + 500);
  assert.equal(f.sends.length, 1, "恢复且稳定、探针无运行子会话后恰续跑一次");
  assert.equal(f.goal().continuationCount, 1);
  assert.equal(f.decision().state, "resuming");
  await engine2.dispose();
  await tx2.dispose();
});

test("R52 重启安全重新判断：正常等待记录在位但重启时 waitingOn=0，不立即续跑，探针确认子会话结束后才续跑", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRemoteWait(f);
  assert.equal(f.goal().awaitingAutoTurn, undefined);
  assert.ok(f.goal().remoteWait && f.goal().remoteWait.offline === undefined);

  await f.engine.dispose();
  f.agent().waitingOn = 0;
  f.agent().localWaitingOn = 0;
  const tx2 = new MetadataTransactionManager(f.api.agents);
  const engine2 = f.makeEngine(tx2);
  await engine2.startupScan();
  await flush(80);
  assert.equal(f.sends.length, 0, "重启扫描看到远端等待事实且 waitingOn=0 时不得立即续跑");
  assert.equal(f.decision().state, "waiting");
  assert.ok(f.hosts.probeCalls.length >= 1, "立即探针复核子会话");
  await travel(f.clock, 13_000, 500);
  assert.equal(f.sends.length, 0, "子会话仍运行保持等待");

  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  await travel(f.clock, 32_000, 250);
  assert.equal(f.sends.length, 1, "探针确认无运行子会话后恰好续跑一次");
  assert.equal(f.goal().continuationCount, 1);
  await engine2.dispose();
  await tx2.dispose();
});

test("R52 hosts.list 持续失败：视为无法确认继续等待，1 小时零续跑；恢复后仍按主机离线/在线探针判定", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRemoteWait(f);
  f.hosts.setListFailure(new Error("rpc unavailable"));
  await dropWaiting(f);
  await travel(f.clock, 20_000, 1_000);
  assert.equal(f.sends.length, 0, "查询失败绝不续跑");
  assert.equal(f.goal().remoteWait.unconfirmed, true);
  assert.equal(f.decision().state, "waiting");
  assert.ok(f.decision().text.includes("状态未知"));
  await travel(f.clock, ONE_HOUR, 1_000);
  assert.equal(f.sends.length, 0, "查询失败同样无限等待，不设上限");
  assert.equal(f.goal().continuationCount, 0);

  // 目录恢复但主机离线：继续等待并点名离线主机。
  f.hosts.setListFailure(null);
  f.hosts.offline("srv-cage", "cage", BASE);
  await travel(f.clock, 32_000, 250);
  assert.equal(f.sends.length, 0);
  assert.equal(f.decision().text, "等待子任务（cage 离线）");
  // 主机恢复。
  f.hosts.online("srv-cage", "cage", f.clock.now());
  await travel(f.clock, STABLE_MS + 32_000 + 500);
  assert.equal(f.sends.length, 1, "恢复后探针确认无运行子会话即恰好续跑一次");
});

test("R52 远端 agents.list 探针失败：继续等待零发送（1 小时也不发），探针恢复后下一轮即续跑", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRemoteWait(f);
  f.hosts.setProbeFailure("srv-cage", Object.assign(new Error("host route closed"), { code: "host_offline" }));
  await dropWaiting(f);
  assert.equal(f.sends.length, 0, "探针失败不续跑");
  assert.equal(f.decision().state, "waiting");
  assert.ok(f.goal().remoteWait.childrenUnknown === true);
  assert.ok(f.decision().text.includes("子会话状态未知"));
  const callsAfterFirst = f.hosts.probeCalls.length;
  assert.ok(callsAfterFirst >= 1);
  await travel(f.clock, ONE_HOUR, 1_000);
  assert.equal(f.sends.length, 0, "探针持续失败 1 小时仍继续等待");
  assert.ok(f.hosts.probeCalls.length > callsAfterFirst, "有界轮询重试探针");
  assert.equal(f.goal().continuationCount, 0);
  f.hosts.setProbeFailure("srv-cage", null);
  await travel(f.clock, 32_000, 250);
  assert.equal(f.sends.length, 1, "探针恢复后下一轮核验无运行子会话即恰好续跑一次");
});

test("R52 多主机：正常等待期间不抹掉离线的 B，A 完成仍因 B 等待，长时间零续跑且只点名 B", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.online("srv-laptop", "laptop", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-a", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  f.hosts.setChildren("srv-laptop", [{ id: "child-b", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await f.engine.control({ agentId: "p", action: "set", text: "双机目标" });
  await f.engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "t0", outcome: { kind: "completed" } });
  await flush(60);
  f.sends.length = 0;
  const reset = f.goal();
  reset.continuationCount = 0; reset.continuationIntent = undefined; reset.awaitingAutoTurn = undefined; reset.continuedTurnIds = undefined; reset.lastContinuedTurnId = null;
  f.agent().metadata[GOAL_METADATA_KEY] = reset;
  f.agent().waitingOn = 2;
  f.agent().localWaitingOn = 0;
  f.emitUpdate();
  await travel(f.clock, 200);
  let rw = f.goal().remoteWait;
  assert.deepEqual(rw.hosts.map((h: any) => h.serverId).sort(), ["srv-cage", "srv-laptop"], "记录当时在线的两台远端主机");
  assert.equal(rw.offline ?? undefined, undefined);

  // laptop 断线：其远端 watch 清零 → 父 waitingOn 2→1（cage 仍权威等待）。
  f.hosts.offline("srv-laptop", "laptop");
  await setWaiting(f, 1, 0);
  assert.equal(f.sends.length, 0);
  rw = f.goal().remoteWait;
  assert.ok(rw.hosts.some((h: any) => h.serverId === "srv-laptop"), "正常等待刷新不得把刚离线的主机从记录中抹掉");

  // cage 子会话完成：父 waitingOn 1→0 → B 离线仍等待。
  f.hosts.setChildren("srv-cage", [{ id: "child-a", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  await setWaiting(f, 0, 0);
  assert.equal(f.sends.length, 0, "记录中的 laptop 未恢复不得续跑");
  assert.equal(f.decision().state, "waiting");
  assert.equal(f.decision().text, "等待子任务（laptop 离线）");
  await travel(f.clock, ONE_HOUR, 1_000);
  assert.equal(f.sends.length, 0, "多主机其中一台离线 1 小时仍零续跑零耗次");
  assert.equal(f.goal().continuationCount, 0);
  const note = f.decision().note ?? "";
  assert.ok(note.includes("laptop"));
  assert.ok(!note.includes("cage"), "不得误报在线的 cage 离线");

  // B 恢复：新连接稳定期后探针两台均无运行子会话 → 恰一次。
  f.hosts.setChildren("srv-laptop", [{ id: "child-b", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  f.hosts.online("srv-laptop", "laptop", f.clock.now());
  await travel(f.clock, STABLE_MS + 32_000 + 500);
  assert.equal(f.sends.length, 1, "B 恢复且探针确认后恰续跑一次");
  assert.equal(f.goal().continuationCount, 1);
});

test("R52 主机在线但子会话持续运行到任何时刻都不续跑；子会话结束后下一轮即续跑", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRemoteWait(f);
  // 远端订阅异常清零 waitingOn，但主机在线且探针持续看到子会话 running。
  await dropWaiting(f);
  assert.ok(f.goal().remoteWait);
  await travel(f.clock, ONE_HOUR, 1_000);
  assert.equal(f.sends.length, 0, "子会话仍在运行：无论等多久都不续跑");
  assert.equal(f.decision().state, "waiting");
  assert.equal(f.decision().note, null, "主机在线不谎称离线");
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  await travel(f.clock, 32_000, 250);
  assert.equal(f.sends.length, 1, "子会话结束后恰续跑一次");
});

test("R52 探针持续失败 1 小时：如实显示子会话状态未知且不谎称主机离线，恢复后恰一次", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRemoteWait(f);
  f.hosts.setProbeFailure("srv-cage", new Error("timeout"));
  await dropWaiting(f);
  await travel(f.clock, ONE_HOUR, 1_000);
  assert.equal(f.sends.length, 0, "无法确认子会话结束 → 一直等待");
  const d = f.decision();
  assert.equal(d.state, "waiting");
  assert.ok(d.text.includes("子会话状态未知"));
  assert.ok(!d.text.includes("离线"), "目录显示主机在线，不谎称离线");
  f.hosts.setProbeFailure("srv-cage", null);
  await travel(f.clock, 32_000, 250);
  assert.equal(f.sends.length, 1, "探针恢复确认无运行子会话后恰续跑一次");
});

test("R52 兼容：旧 waiting 文档（无新事实字段、无 remoteWait）只读换算为上一回合正常结束，仍按新契约续跑一次", async () => {
  const f = setup();
  const sample = legacyFixture.generated.find((entry: any) => entry.id === "waiting/null").doc;
  // 线上旧版真实写出的 waiting 文档：仅换成本测试隔离 agentId/当前时钟，不手写猜测字段。
  const oldRaw = {
    ...sample,
    agentId: "p",
    loop: { ...sample.loop, since: f.clock.now(), lastTurnId: "old-t1" },
  };
  f.agent().metadata[GOAL_METADATA_KEY] = oldRaw;
  f.emitUpdate();
  await travel(f.clock, 200);
  await flush(60);
  assert.equal(f.sends.length, 1, "旧 waiting 文档换算 completed 后按新契约续跑一次");
  assert.equal(f.hosts.listCalls(), 0);
  assert.equal(f.goal().version, 1);
  assert.equal("loop" in f.goal(), false, "入口迁移后新写入不再保留旧结论 loop");
  assert.equal(f.goal().lastTurn?.outcome, "completed", "旧 waiting 已换算成新 lastTurn 事实");
});

async function beginRunningGoal(f: Fixture, text = "运行中派出远端子会话的目标") {
  await f.engine.control({ agentId: "p", action: "set", text, notify: false });
  f.timelines.set("p", [{ turnId: "u-run", item: { type: "user_message", text: "开始执行目标并在远端派生子会话" } }]);
  f.agent().status = "running";
  await f.engine.onTurnBefore({ agent: { id: "p", provider: "claude" }, turnId: "u-run" });
  await flush(40);
  assert.equal(f.sends.length, 0);
}

async function normalTurnEnds(f: Fixture) {
  f.timelines.get("p")!.push({ turnId: "u-run", item: { type: "assistant_message", text: "本轮已交代远端任务，等待子会话结果" } });
  f.agent().status = "idle";
  await f.engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "u-run", outcome: { kind: "completed" } });
  await flush(100);
}

test("R52 运行中派出远端子会话后主机离线：waitingOn 归零且回合正常结束也不误续跑；恢复后子在跑仍等，子确结束恰续跑一次", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRunningGoal(f);

  // 线上缺口起点：回合仍在运行，waitingOn 由 0→1，localWaitingOn=0。
  f.agent().waitingOn = 1;
  f.agent().localWaitingOn = 0;
  f.emitUpdate();
  await travel(f.clock, 200);
  assert.deepEqual(f.goal().remoteWait?.hosts?.map((h: any) => h.serverId), ["srv-cage"], "运行中的远端等待快照必须立即落盘为事实，不等 idle");
  assert.equal(f.goal().remoteWait?.hosts?.[0]?.connectedAt, iso(BASE));
  // 内容没变不重复写。
  const firstWrite = f.metadataWrites();
  const firstUpdatedAt = f.goal().updatedAt;
  f.emitUpdate();
  await travel(f.clock, 200);
  f.emitUpdate();
  await travel(f.clock, 200);
  assert.equal(f.metadataWrites(), firstWrite, "同一远端等待事实重复快照不得重复写 metadata");
  assert.equal(f.goal().updatedAt, firstUpdatedAt);
  assert.equal(f.sends.length, 0);

  // 主机离线，宿主的 waitingOn 先归零，回合随后正常结束（同一运行中回合内经历派出→断线）。
  f.hosts.offline("srv-cage", "cage", BASE);
  f.agent().waitingOn = 0;
  f.agent().localWaitingOn = 0;
  f.emitUpdate();
  await travel(f.clock, 200);
  await normalTurnEnds(f);
  assert.equal(f.goal().lastTurn?.outcome, "completed");
  assert.equal(f.sends.length, 0, "waitingOn 已归零且回合 completed 也不得误续跑");
  assert.equal(f.decision().state, "waiting");
  assert.ok(f.decision().text.includes("cage") && f.decision().text.includes("离线"), `应提示等待子任务（cage 离线），实际：${f.decision().text}`);
  assert.deepEqual(f.goal().remoteWait.offline, ["cage"]);
  assert.equal(f.goal().continuationCount, 0);
  await travel(f.clock, 61_000, 1_000);
  assert.equal(f.sends.length, 0, "断线 61 秒全程零误续跑、不耗次");
  assert.equal(f.goal().continuationCount, 0);

  // 主机已 online（新 connectedAt），但宿主 waitingOn 仍为 0，子会话实际仍在运行：稳定期后探针仍须等待。
  f.hosts.online("srv-cage", "cage", f.clock.now());
  await travel(f.clock, STABLE_MS + 32_000 + 500);
  assert.equal(f.sends.length, 0, "已 online 但 waitingOn 未恢复时，探针确认子仍在跑，不得误续跑");
  assert.equal(f.decision().state, "waiting");
  assert.equal(f.goal().continuationCount, 0);
  assert.ok(f.hosts.probeCalls.some(call => call.serverId === "srv-cage"));

  // 子会话确已结束：下一轮探针清零远端等待并恰好续跑一次。
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  await travel(f.clock, 32_000, 250);
  assert.equal(f.sends.length, 1, "探针确认远端无运行子会话后恰续跑一次");
  assert.ok(f.sends[0]!.text.startsWith("【目标模式续跑 1】"));
  assert.equal(f.goal().continuationCount, 1);
  assert.equal(f.goal().remoteWait, undefined);
  await travel(f.clock, 5_000, 250);
  assert.equal(f.sends.length, 1, "不重复续跑");
});

test("R52 运行中 waitingOn 一瞬升高随即归零（快照/去抖合并窗）：仍保留远端事实不误续跑，恢复后核验子结束才续跑一次", async () => {
  const f = setup();
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRunningGoal(f);

  // 两次原始快照在 200ms 去抖到期前同步到达：reconcile 只可能读到最终 waitingOn=0。
  f.agent().waitingOn = 1;
  f.emitUpdate();
  f.agent().waitingOn = 0;
  f.emitUpdate();
  await flush(100);
  await travel(f.clock, 200);
  assert.deepEqual(f.goal().remoteWait?.hosts?.map((h: any) => h.serverId), ["srv-cage"], "不能因去抖/合并丢掉先大于0的远端等待事实");
  assert.equal(f.sends.length, 0);

  f.hosts.offline("srv-cage", "cage", BASE);
  await normalTurnEnds(f);
  assert.equal(f.sends.length, 0, "一瞬升高后归零并正常结束回合也不得续跑");
  assert.equal(f.decision().state, "waiting");
  assert.deepEqual(f.goal().remoteWait.offline, ["cage"]);

  f.hosts.online("srv-cage", "cage", f.clock.now());
  await travel(f.clock, STABLE_MS + 32_000 + 500);
  assert.equal(f.sends.length, 0, "恢复但子仍运行继续保持等待");
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  await travel(f.clock, 32_000, 250);
  assert.equal(f.sends.length, 1);
  assert.equal(f.goal().continuationCount, 1);
});

test("R52 运行中观察到远端等待但主机目录已无在线候选：无法核实按等待离线处理，不误续跑；恢复探针确认子结束后恰一次", async () => {
  const f = setup();
  f.hosts.offline("srv-cage", "cage");
  await beginRunningGoal(f);

  f.agent().waitingOn = 1;
  f.agent().localWaitingOn = 0;
  f.emitUpdate();
  await travel(f.clock, 200);
  const observed = f.goal().remoteWait;
  assert.ok(observed, "运行中已观察到 waitingOn>localWaitingOn，必须留下远端等待事实");
  assert.ok(observed.hosts.some((h: any) => h.serverId === "srv-cage") || observed.unconfirmed === true, "无在线候选时不得伪造成空 hosts 的已确认记录");

  f.agent().waitingOn = 0;
  f.emitUpdate();
  await travel(f.clock, 200);
  await normalTurnEnds(f);
  assert.equal(f.sends.length, 0, "无法核实远端主机不得续跑");
  assert.equal(f.decision().state, "waiting");
  assert.ok(/cage|未知/.test(f.decision().text), `应如实说明等待离线/未知主机：${f.decision().text}`);
  await travel(f.clock, 20_000, 1_000);
  assert.equal(f.sends.length, 0);
  assert.equal(f.goal().continuationCount, 0);

  f.hosts.online("srv-cage", "cage", f.clock.now());
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await travel(f.clock, STABLE_MS + 32_000 + 500);
  assert.equal(f.sends.length, 0, "目录恢复后必须实际探针确认，不能仅因目录可读就续跑");
  assert.ok(f.hosts.probeCalls.some(call => call.serverId === "srv-cage"));
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  await travel(f.clock, 32_000, 250);
  assert.equal(f.sends.length, 1);
  assert.equal(f.goal().continuationCount, 1);
});

test("R52 从未派出远端子会话的目标：即使存在长期离线的无关主机，也零查询不受阻并正常续跑一次", async () => {
  const f = setup();
  f.hosts.offline("srv-home", "home-pc");
  await beginRunningGoal(f, "仅运行本机任务的目标");
  f.agent().waitingOn = 0;
  f.agent().localWaitingOn = 0;
  f.emitUpdate();
  await travel(f.clock, 200);
  await normalTurnEnds(f);
  assert.equal(f.sends.length, 1, "从未有远端等待的目标不得因无关主机离线停止续跑");
  assert.ok(f.sends[0]!.text.startsWith("【目标模式续跑 1】"));
  assert.equal(f.goal().continuationCount, 1);
  assert.equal(f.goal().remoteWait, undefined);
  assert.equal(f.hosts.listCalls(), 0);
  assert.equal(f.hosts.clientCalls(), 0);
});

// ---- 派单151追加（复测）：R57 节奏重试 × R52 远端等待/断线未确认 ----
const CADENCE_RW = {
  transientBackoffMs: [1_000, 2_000, 3_000, 4_000, 5_000], transientSteadyMs: 6_000, transientWindowMs: 600_000,
  quotaUnknownIntervalMs: 1_500, quotaUnknownWindowMs: 600_000,
  quotaResetBaseDelayMs: 1_000, quotaResetMaxDelayMs: 2_000, jitterMaxMs: 0,
  frequencyWindowMs: 300_000, frequencyLimit: 100,
};

/** 真实宿主 R52 路径：running 快照 waitingOn>local → 立刻捕获远端候选事实；随后断线归零、本轮以临时错误结束。 */
async function armRemoteThenFail(f: Fixture, error: { message: string; code?: string }) {
  f.hosts.online("srv-cage", "cage", BASE);
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
  await beginRunningGoal(f, "R57 远端等待遇临时失败");
  f.agent().waitingOn = 1;
  f.agent().localWaitingOn = 0;
  f.emitUpdate();
  await travel(f.clock, 200);
  assert.deepEqual(f.goal().remoteWait?.hosts?.map((h: any) => h.serverId), ["srv-cage"], "运行中快照已立即落盘远端事实");
  // 同一回合内主机断线、宿主等待数归零，随后本回合失败（宿主 error 镜像）。远端事实未核实前不得被重试节奏越过。
  f.hosts.offline("srv-cage", "cage", BASE);
  f.agent().waitingOn = 0;
  f.agent().localWaitingOn = 0;
  f.agent().status = "error";
  await f.engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "u-run", outcome: { kind: "failed", error } });
  await flush(120);
}

async function releaseRemoteAndAssertOnce(f: Fixture) {
  // 主机恢复在线（新 connectedAt）且远端记录的无运行子会话，宿主实时回到 idle。
  f.hosts.online("srv-cage", "cage", f.clock.now());
  f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "idle", labels: { "paseo.parent-agent-id": "p" } }]);
  f.agent().status = "idle";
  f.agent().waitingOn = 0;
  f.agent().localWaitingOn = 0;
  f.emitUpdate();
  // emitUpdate 复位退避；重连稳定窗 5s 后下一轮（退避已复位到2s）即确认。推进 9s 足够且不越过30s受理确认窗。
  await travel(f.clock, STABLE_MS + 4_000, 250);
  assert.equal(f.sends.length, 1, "远端等待确认解除后，到期计划恰好续跑一次");
  assert.equal(f.goal().continuationCount, 1);
  assert.equal(f.goal().remoteWait, undefined);
  assert.equal(f.goal().retryPlan, undefined);
  assert.equal(f.goal().obstruction, undefined);
  assert.equal(f.goal().awaitingAutoTurn, true);
  assert.ok(f.sends[0]!.messageId.startsWith("session-workbench:goal-continue:"));
  const sentAt = f.clock.now();
  await travel(f.clock, 5_000, 250);
  assert.equal(f.sends.length, 1, "释放后不重复触发同一计划");
  assert.ok(f.clock.now() - sentAt >= 5_000);
}

test("R57-W1 远端等待未解除（宿主 error 镜像）：1/2/5/10/30 分钟退避各档计划都不得触发/不挂重试定时器；解除后到期计划恰发一次", async () => {
  for (let tier = 0; tier < CADENCE_RW.transientBackoffMs.length; tier++) {
    const f = setup({ cadence: CADENCE_RW, random: () => 0 });
    try {
      await beginRunningGoal(f, `R57 远端等待 × 临时退避第${tier + 1}档`);
      // 复现运行中即时捕获。
      f.hosts.online("srv-cage", "cage", BASE);
      f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
      // beginRunningGoal 已启动；触发权威 waitingOn>local 快照。
      f.agent().waitingOn = 1; f.agent().localWaitingOn = 0; f.emitUpdate();
      await travel(f.clock, 200);
      assert.deepEqual(f.goal().remoteWait?.hosts?.map((h: any) => h.serverId), ["srv-cage"]);
      // 预置已有连续失败串，下一真实失败应落对应档位（注入缩短值 1/2/3/4/5 秒分别代表生产 1/2/5/10/30 分钟）。
      if (tier > 0) {
        const seeded = f.goal();
        seeded.failureStreak = { count: tier, firstFailureAt: f.clock.now() - 10_000, kind: "transient" };
        f.agent().metadata[GOAL_METADATA_KEY] = seeded;
      }
      f.hosts.offline("srv-cage", "cage", BASE);
      f.agent().waitingOn = 0; f.agent().localWaitingOn = 0; f.agent().status = "error";
      const failedAt = f.clock.now();
      await f.engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "u-run", outcome: { kind: "failed", error: { message: "socket hang up", code: "ECONNRESET" } } });
      await flush(120);
      const g = f.goal();
      assert.equal(g.retryPlan?.failures, tier + 1, `第${tier + 1}次连续失败`);
      assert.equal(g.retryPlan?.reason, "network_timeout");
      assert.equal(g.retryPlan?.mode, "transient");
      assert.equal(g.retryPlan?.at - failedAt, CADENCE_RW.transientBackoffMs[tier], "该档退避时间已按规则算好并持久化");
      assert.ok(g.remoteWait && g.remoteWait.hosts.length > 0, "断线未核实期间远端事实保持");
    assert.equal(f.clock.pending(), 1, "有未解除远端等待时只保留一个有界复核轮询，不挂重试发送唤醒");
      assert.equal(f.sends.length, 0, "失败本身零发送");
      await travel(f.clock, g.retryPlan!.at - f.clock.now() + 500, 100);
      f.emitUpdate(); await flush(80);
      assert.equal(f.sends.length, 0, `计划到点(${tier + 1}档)但远端仍未解除：零发送、不耗次`);
      assert.equal(f.goal().continuationCount, 0);
      assert.equal(f.goal().retryPlan?.id, g.retryPlan!.id, "计划未被误消费，保留原 id/at 等待解除");
      await releaseRemoteAndAssertOnce(f);
      assert.equal(f.goal().failureStreak?.count, tier + 1, "解除后只执行原计划一次，失败串直到该自动回合成功才清零");
    } finally { await f.engine.dispose(); }
  }
});

test("R57-W2 远端等待未解除：限额已知重置到点也不得触发；确认解除后已到期计划只续跑一次", async () => {
  const resetAt = BASE + 8_000;
  const f = setup({ cadence: CADENCE_RW, random: () => 0, quotaResetAt: resetAt });
  try {
    await beginRunningGoal(f, "R57 远端等待 × 限额重置到点");
    f.hosts.online("srv-cage", "cage", BASE);
    f.hosts.setChildren("srv-cage", [{ id: "child-1", status: "running", labels: { "paseo.parent-agent-id": "p" } }]);
    f.agent().waitingOn = 1; f.agent().localWaitingOn = 0; f.emitUpdate();
    await travel(f.clock, 200);
    assert.deepEqual(f.goal().remoteWait?.hosts?.map((h: any) => h.serverId), ["srv-cage"]);
    f.hosts.offline("srv-cage", "cage", BASE);
    f.agent().waitingOn = 0; f.agent().localWaitingOn = 0; f.agent().status = "error";
    await f.engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "u-run", outcome: { kind: "failed", error: { message: "insufficient quota", code: "rate_limit" } } });
    await flush(120);
    const g = f.goal();
    assert.equal(g.retryPlan?.reason, "quota_wait");
    assert.equal(g.retryPlan?.mode, "quota_reset");
    assert.equal(g.retryPlan?.at, resetAt + 1_000, "官方用量窗口最晚 resetsAt + 测试基础60s缩短值1s(错峰0)");
    assert.equal(f.clock.pending(), 1, "未解除远端等待只保留一个有界复核轮询，不挂限额发送唤醒");
    assert.equal(f.sends.length, 0);
    await travel(f.clock, g.retryPlan!.at - f.clock.now() + 700, 100);
    f.emitUpdate(); await flush(80);
    assert.ok(f.clock.now() >= g.retryPlan!.at + 700);
    assert.equal(f.sends.length, 0, "限额重置时刻已过但远端等待未解除：绝不触发");
    assert.equal(f.goal().retryPlan?.id, g.retryPlan!.id);
    await releaseRemoteAndAssertOnce(f);
  } finally { await f.engine.dispose(); }
});

test("R57-W3 远端等待未解除：限额无重置时间（未知档）到点不得触发；解除后恰好一次", async () => {
  const f = setup({ cadence: CADENCE_RW, random: () => 0 });
  try {
    await armRemoteThenFail(f, { message: "insufficient quota", code: "insufficient_quota" });
    const g = f.goal();
    assert.equal(g.retryPlan?.reason, "quota_wait");
    assert.equal(g.retryPlan?.mode, "quota_unknown");
    assert.equal(g.retryPlan?.at - g.lastTurn.at, CADENCE_RW.quotaUnknownIntervalMs, "未知限额每30分钟(测试缩短1.5s)");
    assert.equal(f.clock.pending(), 1, "未解除远端等待只保留一个有界复核轮询，不挂未知限额发送唤醒");
    await travel(f.clock, g.retryPlan!.at - f.clock.now() + 800, 100);
    f.emitUpdate(); await flush(80);
    assert.equal(f.sends.length, 0, "未知限额到点但远端仍未核实：零发送");
    assert.equal(f.goal().retryPlan?.id, g.retryPlan!.id);
    await releaseRemoteAndAssertOnce(f);
  } finally { await f.engine.dispose(); }
});


test("R57追加D 无订阅本机子会话完成事件：立即核对父目标但不抢发，稳定窗后恰好恢复一次", async () => {
  const f = setup({ cadence: { transientBackoffMs: [60_000], transientSteadyMs: 60_000, transientWindowMs: 600_000, jitterMaxMs: 0 } });
  try {
    await f.engine.control({ agentId: "p", action: "set", text: "本机无订阅子会话" });
    f.agent().waitingOn = 1; f.agent().localWaitingOn = 1; f.emitUpdate();
    await travel(f.clock, 200);
    f.agent().waitingOn = 0; f.agent().localWaitingOn = 0;
    f.localChildren.push({ agent: { id: "local-child", status: "running", labels: { "paseo.parent-agent-id": "p" } } });
    await f.engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "t-parent", outcome: { kind: "completed" } });
    await travel(f.clock, 200);
    assert.equal(f.goal().waitingLocal, true);
    assert.equal(f.sends.length, 0, "本机子会话运行中零发送");
    // 无订阅：宿主不推父事件，只有子代理 upsert 状态变 idle。
    f.localChildren[0]!.agent.status = "idle";
    f.engine.onAgentUpdate({ kind: "upsert", agent: { id: "local-child", provider: "claude", model: "m", status: "idle", metadata: {}, labels: { "paseo.parent-agent-id": "p" }, backgroundWork: { count: 0 }, waitingOn: 0, localWaitingOn: 0 } });
    await flush(120);
    assert.equal(f.goal().waitingLocal, true, "事件先核对，稳定窗内仍保留等待不抢发");
    assert.equal(f.sends.length, 0, "稳定窗内零发送");
    await travel(f.clock, 700);
    await flush(100);
    assert.equal(f.goal().waitingLocal, undefined, "子会话真实空闲后由自身事件解除等待事实");
    assert.equal(f.sends.length, 1, "稳定窗后确认宿主无排队回合，恰好恢复一次");
    assert.equal(f.goal().continuationCount, 1);
  } finally { await f.engine.dispose(); }
});

test("R57追加D 有订阅本机子会话完成先唤醒父回合：同段稳定窗绝不抢发；宿主回合结束只走正常一次续跑", async () => {
  const f = setup();
  try {
    await f.engine.control({ agentId: "p", action: "set", text: "本机有订阅子会话" });
    f.agent().waitingOn = 1; f.agent().localWaitingOn = 1; f.emitUpdate();
    await travel(f.clock, 200);
    f.agent().waitingOn = 0; f.agent().localWaitingOn = 0;
    f.localChildren.push({ agent: { id: "local-child-sub", status: "running", labels: { "paseo.parent-agent-id": "p" } } });
    await f.engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "t-parent", outcome: { kind: "completed" } });
    await travel(f.clock, 200);
    assert.equal(f.goal().waitingLocal, true);
    f.localChildren[0]!.agent.status = "idle";
    f.engine.onAgentUpdate({ kind: "upsert", agent: { id: "local-child-sub", provider: "claude", model: "m", status: "idle", metadata: {}, labels: { "paseo.parent-agent-id": "p" } } });
    await flush(80);
    // 宿主订阅通知先到：父回合启动，turn.before 清等待并使稳定窗失效。
    f.timelines.set("p", [{ turnId: "t-wake", item: { type: "user_message", text: "子会话完成，宿主唤醒父回合" } }, { turnId: "t-wake", item: { type: "assistant_message", text: "父回合处理完毕" } }]);
    f.agent().status = "running"; f.agent().nextTurnPending = true; f.emitUpdate();
    await f.engine.onTurnBefore({ agent: { id: "p", provider: "claude" }, turnId: "t-wake" } as any);
    await flush(100);
    assert.equal(f.goal().waitingLocal, undefined);
    assert.equal(f.sends.length, 0, "宿主正在运行/排队父回合，绝无抢发续跑");
    await travel(f.clock, 700);
    assert.equal(f.sends.length, 0, "稳定窗定时器已取消，不产生第二条续跑");
    f.agent().status = "idle"; f.agent().nextTurnPending = false;
    await f.engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "t-wake", outcome: { kind: "completed" } });
    await travel(f.clock, 1800);
    assert.equal(f.sends.length, 1, "父回合正常结束后只产生一次正常续跑");
  } finally { await f.engine.dispose(); }
});

test("R57追加D+裁决2 父回合在稳定窗之后才启动：发送前事务重读宿主事实/最新turnId，放弃发送零重复", async () => {
  const f = setup();
  try {
    await f.engine.control({ agentId: "p", action: "set", text: "迟到父回合不得抢发" });
    await f.engine.control({ agentId: "p", action: "pause" });
    await f.engine.control({ agentId: "p", action: "resume" });
    await flush(100);
    f.timelines.set("p", [{ turnId: "t-old", item: { type: "user_message", text: "旧回合" } }, { turnId: "t-old", item: { type: "assistant_message", text: "旧回合完成" } }]);
    f.agent().status = "idle"; f.agent().nextTurnPending = false;
    f.agent().metadata[GOAL_METADATA_KEY] = { ...f.goal(), lastTurn: { turnId: "t-old", outcome: "completed", at: BASE }, waitingLocal: true, obstruction: undefined, resumeRequestedAt: undefined, continuationIntent: undefined, retryPlan: undefined };
    f.sends.length = 0; // 清除准备阶段 pause/resume 的探针调用，只统计本场景发送
    f.localChildren.length = 0;
    // 用子完成事件进入稳定窗。
    f.engine.onAgentUpdate({ kind: "upsert", agent: { id: "late-child", provider: "claude", model: "m", status: "idle", metadata: {}, labels: { "paseo.parent-agent-id": "p" } } });
    await new Promise(resolve => setTimeout(resolve, 20));
    const apiAgents = f.api.agents;
    const originalRef = apiAgents.ref.bind(apiAgents);
    let raced = false;
    apiAgents.ref = (agentId: string) => {
      const r = originalRef(agentId);
      if (agentId === "p") {
        const originalTimeline = r.timeline.refetch.bind(r.timeline);
        r.timeline.refetch = async (opts: any) => {
          const page = await originalTimeline(opts);
          if (!raced) {
            raced = true;
            // 稳定窗已经结束后的同一发送核对窗口：宿主真实开启新父回合（running + nextTurnPending + 最新 turnId 变化）。
            f.agent().status = "running"; f.agent().nextTurnPending = true;
            return { ...page, entries: [{ turnId: "t-late-parent", item: { type: "user_message", text: "父回合在稳定窗之后开始" } }, { turnId: "t-late-parent", item: { type: "assistant_message", text: "处理中" } }] };
          }
          return page;
        };
      }
      return r;
    };
    await travel(f.clock, 700);
    await flush(140);
    assert.equal(raced, true, "确实走到了发送前宿主重读");
    assert.equal(f.sends.length, 0, "宿主事实改变，同事务授权放弃；绝无重复续跑");
    assert.equal(f.goal().continuationIntent, undefined);
  } finally { await f.engine.dispose(); }
});
