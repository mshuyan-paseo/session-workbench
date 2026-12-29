import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { withPages } from "./helpers/timeline-pages.ts";

/**
 * 派单 67 单轨根治回归：
 * - closeGoal（delete/complete/cancel//goal clear）清除暂停/阻碍/意图等执行态且不再持久化旧 loop；
 * - resume 禁止复活 deleted/completed/cancelled 历史目标；
 * - 废弃 antigravity 原生宽限让出：创建不写原生段、回合结束引擎立即接管；
 * - 旧历史文档（nativeGoalProvider/native_loop_lost）无损解析并被引擎接管。
 * 假宿主契约与 engine.test.ts 同源（refresh 权威新鲜读、send messageId 判重、可注入时钟）。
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

interface FakeAgent {
  provider: string;
  model: string | null;
  status: string;
  metadata: Record<string, unknown>;
  backgroundWork?: { count: number };
  nextTurnPending?: boolean;
  waitingOn?: number;
  localWaitingOn?: number;
}

function createFakePaseo() {
  const agents = new Map<string, FakeAgent>();
  const timelines = new Map<string, Array<{ turnId: string | null; item: { type: string; text?: string } }>>();
  const sends: Array<{ agentId: string; text: string; messageId: string; activeTurnBehavior: string }> = [];
  const receipts = new Map<string, string>();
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
            sends.push({ agentId, text, messageId: id ?? "", activeTurnBehavior: options?.activeTurnBehavior ?? "" });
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
      async list() { return { entries: [], pageInfo: { hasMore: false } }; },
    },
  };
  return {
    api, agents, timelines, sends,
    seed(agentId: string, patch: Partial<FakeAgent> = {}) {
      agents.set(agentId, { provider: "claude", model: "m1", status: "idle", metadata: {}, ...patch });
    },
    goal(agentId: string): GoalDoc | null { return parseGoalDoc(agents.get(agentId)?.metadata, agentId); },
    setTimeline(agentId: string, entries: Array<{ turnId: string | null; item: { type: string; text?: string } }>) { timelines.set(agentId, entries); },
  };
}

function setup() {
  const fake = createFakePaseo();
  const clock = createClock();
  const logs: string[] = [];
  const tx = new MetadataTransactionManager(fake.api.agents);
  let nonceSeq = 0;
  const engine = new GoalEngine({
    tx, paseo: fake.api, clock,
    nonce: () => `n${++nonceSeq}`,
    log: message => logs.push(message),
    continuationDelayMs: 1500,
  });
  const turnBefore = (agentId: string, provider: string, turnId: string, userText: string) => {
    fake.setTimeline(agentId, [{ turnId, item: { type: "user_message", text: userText } }]);
    return engine.onTurnBefore({ agent: { id: agentId, provider }, turnId });
  };
  const turnAfter = (agentId: string, provider: string, turnId: string, outcome: { kind: string }, assistantText = "普通回复") => {
    fake.setTimeline(agentId, [
      { turnId, item: { type: "user_message", text: "继续" } },
      { turnId, item: { type: "assistant_message", text: assistantText } },
    ]);
    return engine.onTurnAfter({ agent: { id: agentId, provider }, turnId, outcome });
  };
  return { ...fake, engine, clock, logs, tx, turnBefore, turnAfter };
}

const flush = async (rounds = 12) => {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
};

// ---- closeGoal 清除执行态（旧 loop 仅入口迁移，新写入无 loop） ----

test("closeGoal 复位：delete/complete/cancel 均清除暂停/阻碍/续跑意图且结果与落盘均无 loop", async () => {
  for (const action of ["delete", "complete", "cancel"] as const) {
    for (const state of ["running", "waiting", "resuming", "stalled"] as const) {
      const f = setup();
      const legacyRaw = {
        ...newGoalDoc("a", "目标", BASE),
        loop: { state, reason: state === "stalled" ? "turn_failed" : null, since: BASE, attempts: 1, lastTurnId: "t0" },
      };
      f.seed("a", { metadata: { [GOAL_METADATA_KEY]: legacyRaw } });
      const closed = await f.engine.control({ agentId: "a", action });
      assert.equal(closed.goal!.active, false);
      assert.equal("loop" in closed.goal!, false, `${action} 后 ${state} 结果无 loop`);
      assert.equal(closed.goal!.paused, undefined, `${action} 后暂停事实清除`);
      assert.equal(closed.goal!.obstruction, undefined, `${action} 后阻碍清除`);
      assert.equal(closed.goal!.continuationIntent, undefined, `${action} 后续跑意图清除`);
      const stored = f.agents.get("a")!.metadata[GOAL_METADATA_KEY] as Record<string, unknown>;
      assert.equal("loop" in stored, false, `${action} 后 ${state} 落盘无旧 loop 残留`);
    }
  }
});

test("closeGoal 复位：/goal clear 同样将旧 loop 迁移清除且新落盘无 loop", async () => {
  const f = setup();
  f.seed("a", { metadata: { [GOAL_METADATA_KEY]: {
    ...newGoalDoc("a", "目标", BASE),
    loop: { state: "resuming", reason: null, since: BASE, attempts: 0, lastTurnId: null },
  } } });
  await f.turnBefore("a", "claude", "t2", "/goal clear");
  assert.equal(f.goal("a")!.active, false);
  assert.equal(f.goal("a")!.status, "cancelled");
  assert.equal(f.goal("a")!.continuationIntent, undefined, "/goal clear 后执行态必须清除");
  assert.equal("loop" in f.goal("a")!, false);
  assert.equal("loop" in (f.agents.get("a")!.metadata[GOAL_METADATA_KEY] as Record<string, unknown>), false);
});

// ---- resume 收紧 ----

test("resume 拒绝：已删除/已完成/已取消目标不得复活", async () => {
  for (const action of ["delete", "complete", "cancel"] as const) {
    const f = setup();
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "历史目标" });
    await f.engine.control({ agentId: "a", action });
    const before = f.goal("a")!;
    await assert.rejects(f.engine.control({ agentId: "a", action: "resume" }), /没有生效目标/);
    const after = f.goal("a")!;
    assert.equal(after.status, before.status, "状态不变");
    assert.equal(after.active, false, "绝不复活");
    assert.equal(after.revision, before.revision, "revision 不变");
    assert.equal(f.sends.length, 0, "拒绝不发送任何消息");
  }
});

test("resume 拒绝：无目标文档同样报错", async () => {
  const f = setup();
  f.seed("a");
  await assert.rejects(f.engine.control({ agentId: "a", action: "resume" }), /没有生效目标/);
  assert.equal(f.goal("a"), null);
});

// ---- 单轨：废弃原生宽限让出 ----

test("单轨：antigravity /goal 创建不写原生段，回合结束引擎立即续跑（无宽限等待）", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity", model: "gemini-3" });
  await f.turnBefore("a", "antigravity", "t1", "/goal 原生目标");
  assert.equal(f.goal("a")!.nativeGoalProvider, null, "单一权威不再写原生段标记");
  await f.turnAfter("a", "antigravity", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1, "回合结束立即续跑，不等 8s 宽限");
  assert.ok(f.sends[0]!.text.includes("原生目标"));
  // 派单 73-A：续跑 ref 定长 r{revision}-c{序号}-{turnId sha256 前 8 位}。
  assert.match(f.sends[0]!.messageId, /^session-workbench:goal-continue:a:r1-c1-[0-9a-f]{8}:n\d+$/);
});

test("单轨：antigravity 连续多回合持续续跑，不再依赖原生段判定", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity", model: "gemini-3" });
  await f.turnBefore("a", "antigravity", "t1", "/goal 持续目标");
  await f.turnAfter("a", "antigravity", "t1", { kind: "completed" });
  await flush();
  await f.turnAfter("a", "antigravity", "t2", { kind: "completed" });
  await flush();
  await f.turnAfter("a", "antigravity", "t3", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 3, "每回合都续跑，无静默停跑");
  assert.equal(f.goal("a")!.continuationCount, 3);
  assert.equal(f.goal("a")!.nativeGoalProvider, null);
});

// ---- 旧历史文档兼容 ----

test("旧文档兼容：nativeGoalProvider antigravity / native_loop_lost 无损解析并被引擎接管", async () => {
  const f = setup();
  const legacy = {
    ...newGoalDoc("a", "历史目标", BASE),
    nativeGoalProvider: "antigravity",
    loop: { state: "stalled", reason: "native_loop_lost", since: BASE, attempts: 1, lastTurnId: null },
  };
  f.seed("a", { provider: "antigravity", metadata: { [GOAL_METADATA_KEY]: legacy } });
  const parsed = parseGoalDoc(f.agents.get("a")!.metadata, "a")!;
  assert.equal(parsed.nativeGoalProvider, "antigravity", "旧字段无损解析");
  assert.deepEqual(parsed.obstruction, { reason: "native_loop_lost", since: BASE }, "旧 loop 原因在入口换算为阻碍");
  assert.equal("loop" in parsed, false);
  await f.turnAfter("a", "antigravity", "t2", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1, "引擎直接接管历史文档，无宽限等待");
  assert.ok(f.sends[0]!.text.includes("历史目标"));
  assert.equal(f.goal("a")!.nativeGoalProvider, null, "新写入统一 null");
  assert.equal(f.goal("a")!.obstruction, undefined, "真实用户回合正常完成清除故障阻碍");
});
