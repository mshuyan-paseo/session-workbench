import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi, type GoalAgentSnapshot } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, goalVisible, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { decide } from "../../shared/goal/runtime.ts";

/**
 * 派单 143-B：统一状态机下的 reconcile 回归（旧重试/接力/自动恢复断言已按新契约改写）。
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
  const timelines = new Map<string, Array<{ turnId: string | null; item: { type: string; text?: string; callId?: string; messageId?: string; clientMessageId?: string } }>>();
  const children: Array<{ agent: { status: string } }> = [];
  const sends: Array<{ agentId: string; text: string; messageId: string; activeTurnBehavior: string }> = [];
  const receipts = new Map<string, string>();
  const refreshFailures = new Map<string, Error>();
  const sendFailures = new Map<string, Error>();
  const observers: Array<{ snapshot: (s: any) => void; update: (m: any) => void }> = [];
  const api: GoalPaseoApi = {
    agents: {
      ref(agentId: string) {
        return {
          async refresh() {
            const failure = refreshFailures.get(agentId);
            if (failure) throw failure;
            const record = agents.get(agentId);
            if (!record) return null;
            return { agent: { ...record, metadata: { ...record.metadata } } };
          },
          async send(text: string, options?: { messageId?: string; activeTurnBehavior?: string }) {
            const failure = sendFailures.get(agentId);
            if (failure) throw failure;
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
          timeline: { async refetch() { return { entries: timelines.get(agentId) ?? [] }; } },
        };
      },
      async list(options: any) {
        if (options?.filter?.labels) return { entries: children, pageInfo: { hasMore: false } };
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
    api, agents, timelines, children, sends, receipts, refreshFailures, sendFailures, observers,
    seed(agentId: string, patch: Partial<FakeAgent> = {}) {
      agents.set(agentId, { id: agentId, provider: "claude", model: "m1", status: "idle", metadata: {}, ...patch });
    },
    goal(agentId: string): GoalDoc | null { return parseGoalDoc(agents.get(agentId)?.metadata, agentId); },
    setTimeline(agentId: string, entries: Array<{ turnId: string | null; item: { type: string; text?: string; callId?: string; messageId?: string; clientMessageId?: string } }>) { timelines.set(agentId, entries); },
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
  const logs: string[] = [];
  const tx = new MetadataTransactionManager(fake.api.agents);
  let nonceSeq = 0;
  const engine = new GoalEngine({
    tx, paseo: fake.api, clock,
    nonce: () => `n${++nonceSeq}`,
    log: message => logs.push(message),
    continuationDelayMs: 1500,
    resumeWindowMs: 30_000,
    reconcileDebounceMs: 200,
  });
  const openRequest = (agentId: string, provider: string, overrides: Record<string, unknown> = {}) => ({
    agentId, provider, cwd: "/w", workspaceId: "ws", reason: "resume", purpose: "interactive", title: null,
    background: false, labels: {}, metadata: { ...(fake.agents.get(agentId)?.metadata ?? {}) },
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
    appendSystemPrompt: [] as string[], tools: [] as any[], env: {}, mcpServers: {},
    ...overrides,
  }) as any;
  const turnAfter = (agentId: string, provider: string, turnId: string, outcome: { kind: string; error?: { message: string; code?: string }; reason?: string }, assistantText = "普通回复") => {
    fake.setTimeline(agentId, [
      { turnId, item: { type: "user_message", text: "继续" } },
      { turnId, item: { type: "assistant_message", text: assistantText } },
    ]);
    return engine.onTurnAfter({ agent: { id: agentId, provider }, turnId, outcome });
  };
  const turnBefore = (agentId: string, provider: string, turnId: string, userText = "继续") => {
    fake.setTimeline(agentId, [{ turnId, item: { type: "user_message", text: userText } }]);
    return engine.onTurnBefore({ agent: { id: agentId, provider }, turnId });
  };
  return { ...fake, engine, clock, logs, tx, openRequest, turnAfter, turnBefore };
}

const flush = async (rounds = 24) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve)); };
const runtimeOf = (f: ReturnType<typeof setup>, agentId: string) => {
  const snap = f.agents.get(agentId)!;
  const live = {
    status: snap.status, nextTurnPending: snap.nextTurnPending, waitingOn: snap.waitingOn, localWaitingOn: snap.localWaitingOn,
    backgroundWork: snap.backgroundWork ?? null, pendingPermissions: snap.pendingPermissions,
  };
  return decide({ doc: f.goal(agentId), live }, f.clock.now());
};

test("reconcile open.before：首检仍初始化不发送；拿到 idle 实时事实后按上一次 completed 正常续跑", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity", status: "running" });
  await f.engine.control({ agentId: "a", action: "set", text: "接力目标" });
  await f.turnAfter("a", "antigravity", "t1", { kind: "completed" });
  f.sends.length = 0; // 忽略正常完成那次，只观察重开判定
  assert.equal(f.goal("a")!.lastTurn?.outcome, "completed");
  f.agents.get("a")!.status = "initializing";
  await f.engine.startObservation();
  f.engine.onOpenBefore(f.openRequest("a", "antigravity"));
  f.clock.advance(1500);
  await flush();
  assert.equal(f.sends.length, 0, "初始化时不发送");
  f.agents.get("a")!.status = "idle";
  f.emitUpdate("a");
  f.clock.advance(200);
  await flush();
  assert.equal(f.sends.length, 1, "状态事件带来可用实时事实后按正常续跑");
  assert.ok(f.sends[0]!.text.includes("接力目标"));
});

test("reconcile 启动扫描：只有持久化事实为上一回合 completed 才续上；结果无法确认不猜不续跑", async () => {
  const ok = setup();
  ok.seed("a", { status: "idle" });
  await ok.engine.control({ agentId: "a", action: "set", text: "重启后目标" });
  const doc = ok.goal("a")!;
  doc.lastTurn = { turnId: "t1", outcome: "completed", at: BASE };
  ok.agents.get("a")!.metadata[GOAL_METADATA_KEY] = doc;
  const tx2 = new MetadataTransactionManager(ok.api.agents);
  const engine2 = new GoalEngine({ tx: tx2, paseo: ok.api, clock: ok.clock, nonce: () => `r${Math.random()}`, log: () => {} });
  await engine2.startupScan();
  await flush();
  assert.equal(ok.sends.length, 1, "上一回合 completed 事实在位：启动扫描正常续跑");
  assert.equal(ok.goal("a")!.continuationIntent?.sentAt !== undefined, true);
  await engine2.dispose();
  await tx2.dispose();

  const unknown = setup();
  unknown.seed("a", { status: "idle" });
  await unknown.engine.control({ agentId: "a", action: "set", text: "无法确认目标" });
  // 原始旧文档 loop.running（没有 completed 事实）或崩溃前无 lastTurn → 入口迁移后无法确认，不自动接力。
  const legacy = {
    ...newGoalDoc("a", "无法确认目标", BASE),
    loop: { state: "running", reason: null, since: BASE, attempts: 0, lastTurnId: "t1" },
  };
  unknown.agents.get("a")!.metadata[GOAL_METADATA_KEY] = legacy;
  const tx3 = new MetadataTransactionManager(unknown.api.agents);
  const engine3 = new GoalEngine({ tx: tx3, paseo: unknown.api, clock: unknown.clock, nonce: () => `u${Math.random()}`, log: () => {} });
  await engine3.startupScan();
  await flush();
  assert.equal(unknown.sends.length, 0, "无法确认上一回合正常结束：不续跑");
  assert.equal(runtimeOf(unknown, "a").state, "unknown");
  await engine3.dispose();
  await tx3.dispose();
});

test("reconcile 回合失败：停在受阻 turn_failed，零续跑、零重试、零次数消耗；时间再长也不恢复", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "失败目标" });
  await f.turnAfter("a", "claude", "t1", { kind: "failed", error: { message: "boom" } });
  await flush();
  assert.equal(f.goal("a")!.obstruction?.reason, "turn_failed");
  assert.equal(f.sends.length, 0);
  assert.equal(f.goal("a")!.continuationCount, 0, "失败不消耗次数");
  assert.equal(f.clock.pending(), 0, "没有重试/确认定时器");
  for (const delay of [30_000, 120_000, 300_000, 600_000]) {
    f.clock.advance(delay);
    await flush();
    assert.equal(f.sends.length, 0, "任何时间推移都不重试/不续跑");
  }
  assert.equal(f.goal("a")!.obstruction?.reason, "turn_failed");
  assert.equal(f.goal("a")!.continuationCount, 0);
  assert.deepEqual(runtimeOf(f, "a"), { ...runtimeOf(f, "a"), state: "blocked", reason: "turn_failed", action: "none", text: "受阻 · 回合失败" });
});

test("reconcile 手动 Stop：user_stopped 不自动恢复；用户点「继续」清零并恢复一次", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "停止目标" });
  await f.turnAfter("a", "claude", "t1", { kind: "canceled", reason: "interrupted" });
  await flush();
  assert.equal(f.goal("a")!.obstruction?.reason, "user_stopped");
  assert.equal(f.sends.length, 0);
  f.emitUpdate("a");
  f.clock.advance(200);
  f.clock.advance(600_000);
  await flush();
  assert.equal(f.sends.length, 0, "用户停止后绝不自动恢复");
  assert.equal(runtimeOf(f, "a").state, "stopped");
  assert.equal(runtimeOf(f, "a").reason, "user_stopped");
  const resumed = await f.engine.control({ agentId: "a", action: "resume" });
  await flush();
  assert.equal(resumed.goal!.paused, undefined);
  assert.equal(resumed.goal!.obstruction, undefined);
  assert.equal(f.sends.length, 1, "用户点继续后发送一次续跑");
  assert.equal(f.goal("a")!.continuationCount, 1);
});

test("reconcile 续跑上限：第 31 个自动回合起停在 max_continuations（已停）；resume 清零计数后恢复", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "上限目标" });
  await f.turnAfter("a", "claude", "t0", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1);
  assert.equal(f.goal("a")!.continuationCount, 1);
  let turnId = "t0";
  // 每个自动回合都有工具调用（有进展），只验证次数上限。
  for (let round = 2; round <= 30; round += 1) {
    turnId = `acp:${f.sends[f.sends.length - 1]!.messageId}`;
    f.setTimeline("a", [
      { turnId, item: { type: "user_message", text: "自动续跑", messageId: f.sends[f.sends.length - 1]!.messageId } },
      { turnId, item: { type: "tool_call", callId: `c${round}` } },
      { turnId, item: { type: "assistant_message", text: "继续执行" } },
    ]);
    await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId, outcome: { kind: "completed" } });
    await flush();
    assert.equal(f.sends.length, round, `第 ${round} 次续跑`);
    assert.equal(f.goal("a")!.continuationCount, round);
  }
  turnId = `acp:${f.sends[f.sends.length - 1]!.messageId}`;
  f.setTimeline("a", [
    { turnId, item: { type: "user_message", text: "自动续跑", messageId: f.sends[f.sends.length - 1]!.messageId } },
    { turnId, item: { type: "tool_call", callId: "c31" } },
    { turnId, item: { type: "assistant_message", text: "继续执行" } },
  ]);
  await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId, outcome: { kind: "completed" } });
  await flush();
  assert.equal(f.sends.length, 30, "次数用尽不再发送第 31 条");
  assert.equal(f.goal("a")!.obstruction?.reason, "max_continuations");
  assert.equal(runtimeOf(f, "a").state, "stopped");
  const resumed = await f.engine.control({ agentId: "a", action: "resume" });
  await flush();
  assert.equal(resumed.goal!.continuationCount, 1, "resume 清零后立即续跑一次（0→1）");
  assert.equal(f.sends.length, 31, "清零后恢复续跑");
});

test("reconcile 单轨：antigravity 回合结束由引擎统一接管，无原生宽限等待", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity", model: "gemini-3" });
  f.setTimeline("a", [{ turnId: "t1", item: { type: "user_message", text: "/goal 原生目标" } }]);
  await f.engine.onTurnBefore({ agent: { id: "a", provider: "antigravity" }, turnId: "t1" });
  assert.equal(f.goal("a")!.nativeGoalProvider, null, "单轨不再写原生段标记");
  await f.turnAfter("a", "antigravity", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1, "无宽限等待，引擎立即续跑");
  assert.ok(f.sends[0]!.text.includes("原生目标"));
});

test("reconcile 旧文档兼容：native_loop_lost 阻碍在真实用户回合正常结束后清除并接管", async () => {
  const f = setup();
  const legacy = {
    ...newGoalDoc("a", "历史目标", BASE),
    nativeGoalProvider: "antigravity",
    loop: { state: "stalled", reason: "native_loop_lost", since: BASE, attempts: 1, lastTurnId: null },
  };
  f.seed("a", { provider: "antigravity", metadata: { [GOAL_METADATA_KEY]: legacy } });
  const parsed = parseGoalDoc(f.agents.get("a")!.metadata, "a")!;
  assert.equal(parsed.nativeGoalProvider, "antigravity", "旧字段无损解析");
  assert.deepEqual(parsed.obstruction, { reason: "native_loop_lost", since: BASE });
  assert.equal("loop" in parsed, false, "旧 loop 已在唯一读取入口迁移");
  await f.turnAfter("a", "antigravity", "t2", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1, "真实用户回合正常结束清除受阻后接管");
  assert.ok(f.sends[0]!.text.includes("历史目标"));
  assert.equal(f.goal("a")!.nativeGoalProvider, null, "新写入统一 null");
  assert.equal("loop" in f.goal("a")!, false);
});

test("reconcile sendGoal 失败：转受阻 send_failed，零次数消耗、零重试；清除故障也不自动重发", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "发送失败目标" });
  f.sendFailures.set("a", new Error("宿主暂时不可用"));
  await f.turnAfter("a", "claude", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.goal("a")!.obstruction?.reason, "send_failed");
  assert.equal(f.sends.length, 0);
  assert.equal(f.goal("a")!.continuationCount, 0, "发送失败不消耗次数");
  f.sendFailures.delete("a");
  f.clock.advance(600_000);
  await flush();
  assert.equal(f.sends.length, 0, "不按时间重试");
  assert.equal(runtimeOf(f, "a").state, "blocked");
  assert.equal(runtimeOf(f, "a").reason, "send_failed");
  // 用户点「继续」才恢复。
  await f.engine.control({ agentId: "a", action: "resume" });
  await flush();
  assert.equal(f.sends.length, 1, "用户继续后发送成功一次");
});

test("reconcile 确认窗口内无回合开始：转受阻 relay_missed，只显示不重发", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "接力目标" });
  await f.turnAfter("a", "claude", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1);
  assert.equal(f.goal("a")!.continuationIntent?.sentAt !== undefined, true);
  assert.equal(runtimeOf(f, "a").state, "resuming");
  assert.equal(runtimeOf(f, "a").action, "none", "已发出意图窗口内不重复发送");
  f.clock.advance(30_000);
  await flush();
  assert.equal(f.goal("a")!.obstruction?.reason, "relay_missed");
  assert.equal(runtimeOf(f, "a").state, "blocked");
  assert.equal(runtimeOf(f, "a").reason, "relay_missed");
  f.clock.advance(600_000);
  await flush();
  assert.equal(f.sends.length, 1, "确认失败不自动重发");
});

test("reconcile 会话 error/closed（147-S 契约更新为150）：实时状态绝不落盘成阻碍，error 无资格现场显示受阻，closed 同 idle", async () => {
  for (const [status, state, reason] of [["error", "blocked", "agent_error"], ["closed", "unknown", null]] as const) {
    const f = setup();
    f.seed("a", { status });
    await f.engine.control({ agentId: "a", action: "set", text: "错误目标" });
    await f.engine.startupScan();
    await flush();
    assert.equal(f.goal("a")!.obstruction, undefined, `${status} 只是运行状态，不得写 obstruction`);
    assert.deepEqual(runtimeOf(f, "a"), { ...runtimeOf(f, "a"), state, reason, action: "none" });
    assert.equal(f.sends.length, 0);
    f.clock.advance(600_000);
    await flush();
    assert.equal(f.sends.length, 0, "不自动重试/不开新回合");
  }
});

test("reconcile 并发：多触发源同时到达只续跑一次", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "并发目标" });
  await f.engine.startObservation();
  await Promise.all([
    f.turnAfter("a", "claude", "t1", { kind: "completed" }),
    (async () => { f.emitUpdate("a"); })(),
    (async () => { f.emitUpdate("a"); })(),
    f.engine.startupScan(),
  ]);
  f.clock.advance(200);
  await flush();
  assert.equal(f.sends.length, 1, "并发触发只续跑一次");
  assert.equal(f.goal("a")!.continuationCount, 1);
});

test("reconcile 真实用户回合正常结束：清除受阻与计数，重新满足三条件后续跑", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "恢复目标" });
  (f.goal("a") as GoalDoc).continuationCount = 5;
  await f.turnAfter("a", "claude", "t1", { kind: "failed", error: { message: "provider exploded" } });
  await flush();
  assert.equal(f.goal("a")!.obstruction?.reason, "turn_failed");
  assert.equal(f.sends.length, 0);
  // 用户发真实消息：回合开始（running）时目标仍显示未运行·原因，不因对话变绿。
  f.agents.get("a")!.status = "running";
  await f.turnBefore("a", "claude", "u1", "继续处理这个问题");
  assert.equal(f.goal("a")!.continuationCount, 0, "有真实用户消息即清零连续自动续跑次数");
  assert.equal(f.goal("a")!.obstruction?.reason, "turn_failed", "回合开始不覆盖停止原因");
  assert.equal(runtimeOf(f, "a").state, "conversing");
  assert.equal(runtimeOf(f, "a").text, "未运行 · 回合失败");
  assert.equal(f.sends.length, 0, "运行中不续跑");
  // 该真实用户回合正常结束 → 清除受阻，重新判定续跑。
  f.agents.get("a")!.status = "idle";
  f.setTimeline("a", [
    { turnId: "u1", item: { type: "user_message", text: "继续处理这个问题" } },
    { turnId: "u1", item: { type: "assistant_message", text: "已处理" } },
  ]);
  await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "u1", outcome: { kind: "completed" } });
  await flush();
  assert.equal(f.goal("a")!.obstruction, undefined);
  assert.equal(f.sends.length, 1, "错误后用户回合正常结束恢复续跑一次");
  assert.ok(f.sends[0]!.text.startsWith("【目标模式续跑 1/30】"));
});
