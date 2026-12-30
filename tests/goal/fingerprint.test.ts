import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi, type GoalAgentSnapshot } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, type GoalDoc } from "../../shared/goal/contracts.ts";
import { withPages } from "./helpers/timeline-pages.ts";

/**
 * 派单 69 R2-G5-01：fingerprintOf 纳入宿主自有实时工作字段
 * （waitingOn/localWaitingOn/backgroundWork.count/nextTurnPending，严格区分 undefined 与 0）。
 * 这些字段完全由宿主维护、插件从不写回，不形成反馈环；工作清零应触发自动续跑。
 * 假宿主契约与 reconcile.test.ts 同源（agents.list({subscribe}) 观察 + agent_update upsert）。
 */

const BASE = Date.parse("2026-01-01T00:00:00Z");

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

interface FakeAgent extends GoalAgentSnapshot {
  id: string;
  metadata: Record<string, unknown>;
}

function createFakePaseo() {
  const agents = new Map<string, FakeAgent>();
  const timelines = new Map<string, Array<{ turnId: string | null; item: { type: string; text?: string } }>>();
  const sends: Array<{ agentId: string; text: string; messageId: string }> = [];
  const receipts = new Map<string, string>();
  const observers: Array<{ snapshot: (s: any) => void; update: (m: any) => void }> = [];
  const api: GoalPaseoApi = {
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
            sends.push({ agentId, text, messageId: id ?? "" });
          },
          async setMetadata(patch: Record<string, unknown>) {
            const record = agents.get(agentId);
            if (!record) throw new Error(`代理 ${agentId} 不存在`);
            for (const [key, value] of Object.entries(patch)) {
              if (value === null) delete record.metadata[key];
              else record.metadata[key] = value;
            }
          },
          timeline: withPages({ async refetch() { return { entries: timelines.get(agentId) ?? [] }; } }),
        };
      },
      async list(options: any) {
        if (options?.filter?.labels) return { entries: [], pageInfo: { hasMore: false } };
        const entries = [...agents.values()].map(agent => ({ agent: { ...agent, metadata: { ...agent.metadata } } }));
        const subscription = {
          ready: Promise.resolve({ entries, pageInfo: { hasMore: false }, subscriptionId: "sub" }),
          subscribe(observer: any) { observers.push(observer); return () => { const i = observers.indexOf(observer); if (i >= 0) observers.splice(i, 1); }; },
          release: async () => {},
        };
        return { entries, pageInfo: { hasMore: false }, subscription };
      },
    },
  };
  return {
    api, agents, timelines, sends, observers,
    seed(agentId: string, patch: Partial<FakeAgent> = {}) {
      agents.set(agentId, { id: agentId, provider: "claude", model: "m1", status: "idle", metadata: {}, ...patch });
    },
    goal(agentId: string): GoalDoc | null { return parseGoalDoc(agents.get(agentId)?.metadata, agentId); },
    setTimeline(agentId: string, entries: Array<{ turnId: string | null; item: { type: string; text?: string } }>) { timelines.set(agentId, entries); },
    emitUpdate(agentId: string) {
      const record = agents.get(agentId);
      const payload = record ? { kind: "upsert", agent: { ...record, metadata: { ...record.metadata } } } : { kind: "remove", agentId };
      for (const o of [...observers]) o.update({ type: "agent_update", payload });
    },
  };
}

function setup() {
  const fake = createFakePaseo();
  const clock = createClock();
  const tx = new MetadataTransactionManager(fake.api.agents);
  let nonceSeq = 0;
  const engine = new GoalEngine({
    tx, paseo: fake.api, clock,
    nonce: () => `n${++nonceSeq}`,
    log: () => {},
    continuationDelayMs: 1500,
    reconcileDebounceMs: 200,
  });
  const turnAfter = (agentId: string, turnId: string) => {
    fake.setTimeline(agentId, [
      { turnId, item: { type: "user_message", text: "继续" } },
      { turnId, item: { type: "assistant_message", text: "普通回复" } },
    ]);
    return engine.onTurnAfter({ agent: { id: agentId, provider: "claude" }, turnId, outcome: { kind: "completed" } });
  };
  return { ...fake, engine, clock, tx, turnAfter };
}

const flush = async (rounds = 16) => {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
};

test("指纹纳入宿主工作字段：waiting → backgroundWork.count 1→0 自动续跑恰好一次", async () => {
  const f = setup();
  f.seed("a", { status: "idle", backgroundWork: { count: 1 } });
  await f.engine.control({ agentId: "a", action: "set", text: "等待目标" });
  await f.engine.startObservation();
  await f.turnAfter("a", "t1");
  await flush();
  assert.equal(f.goal("a")!.lastTurn?.outcome, "completed");
  assert.equal(f.sends.length, 0, "有后台工作不续跑");
  // 先把指纹更新到 waiting+count1（reconcile 仍判 waiting，不发送）。
  f.emitUpdate("a");
  f.clock.advance(200);
  await flush();
  assert.equal(f.sends.length, 0);
  // 仅 backgroundWork.count 1→0（status 仍 idle、无新回合）→ 必须触发续跑。
  f.agents.get("a")!.backgroundWork = { count: 0 };
  f.emitUpdate("a");
  f.clock.advance(200);
  await flush();
  assert.equal(f.sends.length, 1, "工作清零自动续跑恰好一次");
  assert.ok(f.sends[0]!.text.includes("等待目标"));
  // 相同快照重复事件不重复发送。
  f.emitUpdate("a");
  f.clock.advance(200);
  await flush();
  assert.equal(f.sends.length, 1);
});

test("指纹纳入宿主工作字段：waiting → waitingOn 1→0 自动续跑恰好一次", async () => {
  const f = setup();
  f.seed("a", { status: "idle", waitingOn: 1 });
  await f.engine.control({ agentId: "a", action: "set", text: "跨主机等待目标" });
  await f.engine.startObservation();
  await f.turnAfter("a", "t1");
  await flush();
  assert.equal(f.goal("a")!.lastTurn?.outcome, "completed");
  assert.equal(f.sends.length, 0);
  f.emitUpdate("a");
  f.clock.advance(200);
  await flush();
  assert.equal(f.sends.length, 0);
  // 仅 waitingOn 1→0（status 仍 idle、无新回合）→ 必须触发续跑。
  f.agents.get("a")!.waitingOn = 0;
  f.emitUpdate("a");
  f.clock.advance(200);
  await flush();
  assert.equal(f.sends.length, 1, "等待清零自动续跑恰好一次");
  assert.ok(f.sends[0]!.text.includes("跨主机等待目标"));
  f.emitUpdate("a");
  f.clock.advance(200);
  await flush();
  assert.equal(f.sends.length, 1);
});

test("指纹严格区分 undefined 与 0：waitingOn 缺失→0 同样触发 reconcile", async () => {
  const f = setup();
  f.seed("a", { status: "idle", backgroundWork: { count: 0 } });
  await f.engine.control({ agentId: "a", action: "set", text: "字段缺失目标" });
  const doc = f.goal("a")!;
  doc.lastTurn = { turnId: "t-waiting", outcome: "completed", at: BASE };
  f.agents.get("a")!.metadata[GOAL_METADATA_KEY] = doc;
  await f.engine.startObservation();
  f.emitUpdate("a");
  f.clock.advance(200);
  await flush();
  const before = f.sends.length;
  // waitingOn 从 undefined（缺失）变为 0：指纹必须不同，触发 reconcile。
  f.agents.get("a")!.waitingOn = 0;
  f.emitUpdate("a");
  f.clock.advance(200);
  await flush();
  assert.equal(f.sends.length, before + 1, "undefined→0 是指纹变化，不得被去重吞掉");
});

test("指纹去重防反馈环：续跑后仅 metadata 自写入（状态/工作字段不变）不重复续跑", async () => {
  const f = setup();
  f.seed("a", { status: "idle", backgroundWork: { count: 1 } });
  await f.engine.control({ agentId: "a", action: "set", text: "防反馈目标" });
  await f.engine.startObservation();
  await f.turnAfter("a", "t1");
  await flush();
  f.agents.get("a")!.backgroundWork = { count: 0 };
  f.emitUpdate("a");
  f.clock.advance(200);
  await flush();
  assert.equal(f.sends.length, 1, "工作清零续跑一次");
  // 续跑自身写入 metadata（loop resuming/计数）→ 事件指纹变化但确认窗口拦截，不重复发送。
  f.emitUpdate("a");
  f.clock.advance(200);
  await flush();
  assert.equal(f.sends.length, 1);
  // 此后仅 updatedAt 自写入（状态/工作字段全不变）→ 指纹相同，彻底去重。
  const doc = f.goal("a")!;
  f.agents.get("a")!.metadata[GOAL_METADATA_KEY] = { ...doc, updatedAt: doc.updatedAt + 1 };
  f.emitUpdate("a");
  f.clock.advance(200);
  await flush();
  assert.equal(f.sends.length, 1, "自身 metadata 写入不形成反馈环");
});

test("R235-r2 D-C2 heartbeat-only backgroundWork（count:1 runningCount:0 heartbeatCount:1）不阻塞目标续跑；真实 runningCount:1 仍等待", async () => {
  // 仅挂活动计划任务/heartbeat：宿主 canonical counted 为 0，目标是唯一可推进工作，应续跑恰好一次。
  const heartbeat = setup();
  heartbeat.seed("a", { status: "idle", backgroundWork: { count: 1, runningCount: 0, heartbeatCount: 1 } as any });
  await heartbeat.engine.control({ agentId: "a", action: "set", text: "heartbeat 等待目标" });
  await heartbeat.engine.startObservation();
  await heartbeat.turnAfter("a", "t-hb");
  await flush();
  heartbeat.clock.advance(2000);
  await flush();
  assert.equal(heartbeat.goal("a")!.lastTurn?.outcome, "completed");
  assert.equal(heartbeat.sends.length, 1, "heartbeat-only 不得被误判为在跑后台工作而阻止续跑");
  assert.ok(heartbeat.sends[0]!.text.includes("heartbeat 等待目标"));

  // 真实在跑后台工作 runningCount:1：仍视为等待，不续跑。
  const running = setup();
  running.seed("a", { status: "idle", backgroundWork: { count: 1, runningCount: 1, heartbeatCount: 0 } as any });
  await running.engine.control({ agentId: "a", action: "set", text: "真实后台等待目标" });
  await running.engine.startObservation();
  await running.turnAfter("a", "t-run");
  await flush();
  running.clock.advance(2000);
  await flush();
  assert.equal(running.goal("a")!.lastTurn?.outcome, "completed");
  assert.equal(running.sends.length, 0, "真实运行中后台工作仍阻止续跑");
});
