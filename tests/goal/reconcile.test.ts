import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi, type GoalAgentSnapshot } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, goalVisible, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { decide } from "../../shared/goal/runtime.ts";
import { withPages } from "./helpers/timeline-pages.ts";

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
          timeline: withPages({ async refetch() { return { entries: timelines.get(agentId) ?? [] }; } }),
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

function setup(options: { cadence?: import("../../shared/goal/cadence.ts").GoalCadenceOverrides; random?: () => number } = {}) {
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
    cadence: options.cadence,
    random: options.random ?? (() => 0),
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

test("reconcile 回合失败（R57改）：落盘 turn_failed 并进入等待重试，零耗次；到计划点自动续跑一次", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "失败目标" });
  await f.turnAfter("a", "claude", "t1", { kind: "failed", error: { message: "boom" } });
  await flush();
  assert.equal(f.goal("a")!.obstruction?.reason, "turn_failed");
  assert.equal(f.sends.length, 0);
  assert.equal(f.goal("a")!.continuationCount, 0, "失败不消耗次数");
  const plan = f.goal("a")!.retryPlan!;
  assert.equal(plan.mode, "transient");
  assert.equal(plan.reason, "turn_failed");
  assert.equal(plan.failures, 1);
  assert.ok(plan.at - f.clock.now() >= 60_000 && plan.at - f.clock.now() <= 120_000, "首次临时失败1分钟后重试+0～60s错峰");
  assert.equal(f.clock.pending(), 1, "仅一个重试唤醒定时器");
  assert.equal(runtimeOf(f, "a").state, "waiting_retry");
  assert.equal(runtimeOf(f, "a").reason, "turn_failed");
  f.clock.advance(plan.at - f.clock.now() - 1); await flush();
  assert.equal(f.sends.length, 0, "未到计划点零发送");
  f.clock.advance(1); await flush();
  assert.equal(f.sends.length, 1, "R57 到点自动重试恰好一次");
  assert.equal(f.goal("a")!.continuationCount, 1);
  assert.equal(f.goal("a")!.obstruction, undefined);
  assert.equal(f.goal("a")!.retryPlan, undefined);
  assert.equal(runtimeOf(f, "a").state, "resuming");
  assert.equal(runtimeOf(f, "a").action, "none", "已发出续跑等回合开始，不重复");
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

test("reconcile 续跑上限（R57改）：无总次数上限，第31个自动回合仍继续并计数31；resume清零重新计数", async () => {
  const f = setup({ cadence: { frequencyLimit: 100 }, random: () => 0 });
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
  assert.equal(f.sends.length, 31, "R57 不限总次数：第31个自动回合正常发送下一条续跑");
  assert.equal(f.goal("a")!.obstruction, undefined);
  assert.equal(f.goal("a")!.continuationCount, 31);
  assert.equal(runtimeOf(f, "a").state, "resuming");
  const resumed = await f.engine.control({ agentId: "a", action: "resume" });
  await flush();
  assert.equal(resumed.goal!.continuationCount, 1, "resume 清零后立即续跑一次（0→1）");
  assert.equal(f.sends.length, 32, "清零后立即恢复再发送一条");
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

test("R57第三轮 reconcile sendGoal 连接失败：保留含完整正文的待发记录、零耗次；2秒后用同一份记录重发成功", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "发送失败目标" });
  f.sendFailures.set("a", new Error("宿主暂时不可用"));
  await f.turnAfter("a", "claude", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.goal("a")!.obstruction, undefined);
  assert.equal(f.sends.length, 0, "第一次投递失败，宿主未受理");
  assert.equal(f.goal("a")!.continuationCount, 0, "发送失败不消耗次数");
  assert.equal(f.goal("a")!.retryPlan, undefined);
  const pending = f.goal("a")!.continuationIntent!;
  assert.equal(pending.sentAt, undefined);
  assert.equal(pending.attempts, 1);
  assert.ok(pending.text && pending.action === "goal-continue");
  const originalBody = pending.text;
  f.sendFailures.delete("a");
  f.clock.advance(2000); await flush();
  assert.equal(f.sends.length, 1, "2秒后用同一待发记录重发成功一次");
  assert.equal(f.sends[0]!.text, originalBody, "重发正文与授权落盘原文逐字一致");
  assert.equal(f.goal("a")!.continuationCount, 1);
  assert.equal(f.goal("a")!.continuationIntent?.sentAt !== undefined, true);
  assert.equal(f.goal("a")!.continuationIntent?.text, undefined, "受理后清掉待发正文");
});

test("R57第三轮 确认窗口内无权威回合结果：不冒充 relay_missed 自动重试，转状态未知、点继续；原编号不重发", async () => {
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
  assert.equal(f.goal("a")!.retryPlan, undefined);
  assert.equal(runtimeOf(f, "a").state, "unknown");
  assert.equal(runtimeOf(f, "a").cause, "turn_unknown");
  assert.ok(runtimeOf(f, "a").text.includes("点继续"));
  f.clock.advance(65_000); await flush();
  assert.equal(f.sends.length, 1, "无权威结果不自动换号重发");
  assert.equal(f.goal("a")!.continuationCount, 1);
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
  assert.ok(f.sends[0]!.text.startsWith("【目标模式续跑 1】"));
});


test("R57第三轮 A 待发退避真实引擎：连接持续失败按2/5/10/30/30秒重发同一记录，从不改正文/编号/计数", async () => {
  const f = setup();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "连接持续失败退避目标" });
    f.sendFailures.set("a", new Error("connect ECONNREFUSED 127.0.0.1:65000"));
    await f.turnAfter("a", "claude", "t1", { kind: "completed" });
    await flush();
    let g = f.goal("a")!;
    const id = g.continuationIntent!.messageId!;
    const body = g.continuationIntent!.text!;
    assert.equal(g.continuationIntent!.attempts, 1);
    assert.equal(g.continuationCount, 0);
    for (const [index, delay] of [2000, 5000, 10000, 30000, 30000].entries()) {
      f.clock.advance(delay - 1); await flush(10);
      assert.equal(f.goal("a")!.continuationIntent!.attempts, index + 1, `退避${delay}ms未到不重发`);
      f.clock.advance(1); await flush();
      g = f.goal("a")!;
      assert.equal(g.continuationIntent!.attempts, index + 2, `到点第${index + 2}次尝试`);
      assert.equal(g.continuationIntent!.messageId, id, "始终同一 messageId");
      assert.equal(g.continuationIntent!.text, body, "始终同一份授权正文");
    }
    assert.equal(g.continuationCount, 0);
    assert.equal(g.retryPlan, undefined);
    assert.equal(g.obstruction, undefined);
    assert.equal(f.sends.length, 0, "宿主未受理零成功发送");
  } finally { await f.engine.dispose(); }
});

test("R57第三轮 A outcome_unknown：只查时间线；absent 时2秒后用同编号原正文重发，成功后计一次并清正文", async () => {
  const f = setup();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "未知结果同记录重发目标" });
    f.sendFailures.set("a", new Error("agent_request_outcome_unknown"));
    await f.turnAfter("a", "claude", "t1", { kind: "completed" });
    await flush();
    let g = f.goal("a")!;
    const id = g.continuationIntent!.messageId!;
    const body = g.continuationIntent!.text!;
    assert.equal(g.continuationIntent!.attempts, 1);
    assert.equal(g.continuationIntent!.sentAt, undefined);
    assert.equal(f.sends.length, 0, "outcome_unknown 不记成功");
    f.sendFailures.delete("a");
    f.clock.advance(1999); await flush(10);
    assert.equal(f.sends.length, 0, "2秒退避内不重发");
    f.clock.advance(10); await flush();
    g = f.goal("a")!;
    assert.equal(f.sends.length, 1, "2秒后同记录重发一次");
    assert.equal(f.sends[0]!.messageId, id);
    assert.equal(f.sends[0]!.text, body);
    assert.equal(g.continuationIntent!.sentAt !== undefined, true);
    assert.equal(g.continuationIntent!.text, undefined);
    assert.equal(g.continuationCount, 1);
  } finally { await f.engine.dispose(); }
});

test("R57第三轮 A key_conflict：标记lookupOnly后绝不再调用send；按2/5秒退避只查时间线，10分钟转delivery_unknown人工继续", async () => {
  const f = setup();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "宿主已有同编号异正文冲突目标" });
    const apiAny = f.api as any;
    const originalRef = apiAny.agents.ref.bind(apiAny.agents);
    let attempts = 0;
    apiAny.agents.ref = (agentId: string) => {
      const ref = originalRef(agentId);
      if (agentId === "a") {
        const originalSend = ref.send.bind(ref);
        ref.send = async (text: string, options: any) => {
          attempts += 1;
          if (attempts === 1) {
            f.receipts.set(options.messageId, "宿主已经持久化的另一份正文");
            throw new Error("agent_request_key_conflict");
          }
          return originalSend(text, options);
        };
      }
      return ref;
    };
    await f.turnAfter("a", "claude", "t1", { kind: "completed" });
    await flush();
    let g = f.goal("a")!;
    assert.equal(attempts, 1);
    assert.equal(g.continuationIntent!.lookupOnly, true);
    assert.equal(g.obstruction, undefined, "冲突未决不冒充失败");
    assert.equal(runtimeOf(f, "a").state, "verifying");
    f.clock.advance(1999); await flush(10);
    assert.equal(g.continuationIntent!.attempts, 1, "首次冲突后2秒内不查不重发");
    f.clock.advance(1); await flush();
    g = f.goal("a")!;
    assert.equal(g.continuationIntent!.attempts, 2, "第一次lookup按2秒退避");
    assert.equal(attempts, 1, "key_conflict后绝不再次调用send");
    f.clock.advance(4999); await flush(10);
    assert.equal(f.goal("a")!.continuationIntent!.attempts, 2);
    f.clock.advance(10); await flush();
    g = f.goal("a")!;
    assert.equal(g.continuationIntent!.attempts, 3, "继续核对按5秒退避");
    assert.equal(attempts, 1);
    assert.equal(f.sends.length, 0);
    // 满10分钟仍无法确认：停在受阻 delivery_unknown，零自动发送，等待人工继续。
    for (let i = 0; i < 80; i++) { f.clock.advance(10_000); await flush(4); }
    g = f.goal("a")!;
    assert.equal(attempts, 1, "全程只发生过最初一次send，从未重发冲突记录");
    assert.equal(f.sends.length, 0);
    assert.equal(g.obstruction?.reason, "delivery_unknown");
    assert.equal(runtimeOf(f, "a").state, "blocked");
    assert.equal(runtimeOf(f, "a").reason, "delivery_unknown");
    assert.equal(runtimeOf(f, "a").text, "未确认是否已发送");
    const p = f.clock.pending();
    f.clock.advance(3600_000); await flush(20);
    assert.equal(attempts, 1);
    assert.equal(f.sends.length, 0, "满10分钟后停止一切自动重试");
    assert.ok(p >= 0);
  } finally { await f.engine.dispose(); }
});

test("R57第四轮 A/T1 世代闸门：暂停/清除/编辑/真实用户新回合在最终发送前到达，旧授权消息零投递、计数零",async () => {
  for (const operation of ["pause", "delete", "edit", "user-turn"]) {
    const f = setup(); f.seed("a");
    try {
      await f.engine.control({ agentId: "a", action: "set", text: "旧目标全文不可越权投递" });
      const original = (f.engine as any).sendGoal.bind(f.engine);
      let injected = false;
      (f.engine as any).sendGoal = async (...args: any[]) => {
        if (!injected) {
          injected = true;
          if (operation === "pause") await f.engine.control({ agentId: "a", action: "pause" });
          else if (operation === "delete") await f.engine.control({ agentId: "a", action: "delete" });
          else if (operation === "edit") await f.engine.control({ agentId: "a", action: "update", text: "用户刚改成全新正文", changeNote: "新要求" } as any);
          else {
            f.setTimeline("a", [{ turnId: "u-new-user", item: { type: "user_message", text: "用户真实新要求" } }]);
            await f.engine.onTurnBefore({ agent: { id: "a", provider: "claude" }, turnId: "u-new-user" });
          }
        }
        return original(...args);
      };
      await f.turnAfter("a", "claude", "t1", { kind: "completed" });
      await flush(60);
      assert.equal(injected, true, `${operation}: 确实穿过发送最终阶段`);
      if (operation !== "edit") {
        assert.equal(f.sends.some(send => send.text.includes("旧目标全文不可越权投递")), false, `${operation}: 旧授权正文零投递`);
        assert.equal([...f.receipts.values()].some(text => text.includes("旧目标全文不可越权投递")), false, `${operation}: 宿主未收到任何旧 request key/旧正文`);
        assert.equal(f.sends.length, 0, `${operation}: 无新授权时零发送`);
        assert.equal(f.goal("a")?.continuationCount ?? 0, 0, `${operation}: 未发出不虚增计数`);
      } else {
        // R214：新建目标时旧正文已锁存为只读原始目标锚点；用户编辑仅改当前阶段计划 text 未传 originalGoal 时，
        // 锚点按契约保留，编辑后独立重新授权的新消息允许在 <session-goal-original readonly="true"> 中携带旧正文作锚点，
        // 但旧授权消息/旧 <session-goal> 阶段计划块绝不得投递，新消息必须携带用户新阶段计划且旧文本只允许出现在只读锚点块。
        const legacyStageBlock = "<session-goal>\n旧目标全文不可越权投递\n</session-goal>";
        const readonlyOriginalBlock = "<session-goal-original readonly=\"true\">\n旧目标全文不可越权投递\n</session-goal-original>";
        assert.equal(f.sends.some(send => send.text.includes(legacyStageBlock)), false, "edit: 旧授权阶段计划块零投递");
        assert.equal([...f.receipts.values()].some(text => text.includes(legacyStageBlock)), false, "edit: 宿主未收到任何旧授权阶段计划请求正文");
        assert.ok(f.sends.length >= 1, "edit: 编辑后的新事实独立重新授权至少一条新消息");
        for (const sent of f.sends) {
          assert.ok(sent.text.includes("用户刚改成全新正文"), "edit: 新授权消息必须包含用户新阶段计划");
          assert.ok(sent.text.includes(readonlyOriginalBlock), "edit: 旧正文只允许作为只读原始目标锚点保留在新授权消息中");
          assert.ok(!sent.text.includes(legacyStageBlock), "edit: 新授权消息不得混入旧阶段计划块");
        }
        for (const text of f.receipts.values()) {
          assert.ok(!text.includes(legacyStageBlock), "edit: 宿主回执中不得出现旧阶段计划块");
          if (text.includes("旧目标全文不可越权投递")) {
            assert.ok(text.includes(readonlyOriginalBlock) && text.includes("用户刚改成全新正文"), "edit: 旧正文只能随新阶段计划出现在只读锚点块中");
          }
        }
      }
    } finally { await f.engine.dispose(); }
  }
});
