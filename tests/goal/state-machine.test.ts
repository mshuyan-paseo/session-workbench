import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi, type GoalAgentSnapshot } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, type GoalDoc } from "../../shared/goal/contracts.ts";
import { METADATA_KEY as REQUIREMENTS_METADATA_KEY } from "../../shared/contracts.ts";
import { decide, GOAL_NO_PROGRESS_LIMIT } from "../../shared/goal/runtime.ts";
import { resolveGoalCadence, type GoalCadenceOverrides } from "../../shared/goal/cadence.ts";
import { withPages } from "./helpers/timeline-pages.ts";

/**
 * 派单 143-B（目标模式状态机 §四–§八）：引擎只存事实、只有 decide 的 resuming/continue 能发送一次续跑。
 * 覆盖：错误分类受阻零重试零耗次、用户回合/明确继续恢复、自主更新不清零、连续无进展、幂等/重启、随机事件序列约束。
 */

const BASE = Date.parse("2026-01-02T00:00:00Z");

function createClock() {
  let current = BASE;
  let nextId = 1;
  const timers = new Map<number, { callback: () => void; at: number }>();
  return {
    now: () => current,
    setTimer: (callback: () => void, ms: number) => { const id = nextId++; timers.set(id, { callback, at: current + Math.max(0, ms) }); return id; },
    clearTimer: (id: number) => timers.delete(id),
    advance: (ms: number) => {
      const target = current + ms;
      for (;;) {
        let earliest: { id: number; callback: () => void; at: number } | null = null;
        for (const [id, timer] of timers) if (timer.at <= target && (earliest === null || timer.at < earliest.at)) earliest = { id, ...timer };
        if (!earliest) break;
        current = earliest.at; timers.delete(earliest.id); earliest.callback();
      }
      current = target;
    },
    pending: () => timers.size,
  };
}

interface FakeAgent extends GoalAgentSnapshot { id: string; metadata: Record<string, unknown>; }

type Entry = { turnId: string | null; item: { type: string; text?: string; callId?: string; messageId?: string; clientMessageId?: string } };

function setup(fixtureOptions: { cadence?: GoalCadenceOverrides; random?: () => number; listUsage?: () => Promise<unknown>; beforeSendResolve?: (sent: { messageId: string }) => Promise<void> } = {}) {
  const agents = new Map<string, FakeAgent>();
  const timelines = new Map<string, Entry[]>();
  const localChildren: Array<{ agent: { status: string } }> = [];
  const sends: Array<{ agentId: string; text: string; messageId: string }> = [];
  const sendFailures = new Set<string>();
  const observers: Array<{ update(m: any): void }> = [];
  const cadenceConfig = resolveGoalCadence(fixtureOptions.cadence);
  const api: GoalPaseoApi = {
    agents: {
      ref(agentId: string) {
        return {
          async refresh() { const r = agents.get(agentId); return r ? { agent: { ...r, metadata: { ...r.metadata } } } : null; },
          async send(text: string, options?: { messageId?: string }) {
            if (sendFailures.has(agentId)) throw new Error("send unavailable");
            sends.push({ agentId, text, messageId: options?.messageId ?? "" });
            if (fixtureOptions.beforeSendResolve) await fixtureOptions.beforeSendResolve({ messageId: options?.messageId ?? "" });
          },
          async setMetadata(patch: Record<string, unknown>) { const r = agents.get(agentId)!; for (const [k, v] of Object.entries(patch)) { if (v === null) delete r.metadata[k]; else r.metadata[k] = v; } },
          timeline: withPages({ async refetch() { return { entries: timelines.get(agentId) ?? [] }; } }),
        };
      },
      async list(options: any) {
        if (options?.filter?.labels) return { entries: localChildren, pageInfo: { hasMore: false } };
        const entries = [...agents.values()].map(a => ({ agent: { ...a, metadata: { ...a.metadata } } }));
        return { entries, pageInfo: { hasMore: false }, subscription: { ready: Promise.resolve(), subscribe(o: any) { observers.push(o); return () => {}; }, release: async () => {} } };
      },
    },
    ...(fixtureOptions.listUsage ? { providers: { listUsage: fixtureOptions.listUsage } } : {}),
  };
  const clock = createClock();
  const make = (sharedTx: MetadataTransactionManager, suffix: string) => new GoalEngine({
    tx: sharedTx, paseo: api, clock, nonce: () => `${suffix}${sends.length}${clock.now()}`, log: () => {},
    continuationDelayMs: 1500, resumeWindowMs: 30_000, reconcileDebounceMs: 200,
    cadence: fixtureOptions.cadence, random: fixtureOptions.random ?? (() => 0),
  });
  let tx = new MetadataTransactionManager(api.agents);
  let engine = make(tx, "a");
  const state = { tx, engine };
  agents.set("a", { id: "a", provider: "claude", model: "m1", status: "idle", metadata: {}, labels: {}, backgroundWork: { count: 0 }, waitingOn: 0, localWaitingOn: 0, pendingPermissions: [] });
  const f = {
    api, agents, timelines, localChildren, sends, sendFailures, clock, state, observers,
    get engine() { return state.engine; },
    get tx() { return state.tx; },
    goal(): GoalDoc { return parseGoalDoc(agents.get("a")!.metadata, "a")!; },
    agent(): FakeAgent { return agents.get("a")!; },
    decision() {
      const a = agents.get("a")!;
      return decide({ doc: parseGoalDoc(a.metadata, "a"), live: { status: a.status, nextTurnPending: a.nextTurnPending, waitingOn: a.waitingOn, localWaitingOn: a.localWaitingOn, backgroundWork: a.backgroundWork ?? null, pendingPermissions: a.pendingPermissions } }, clock.now(), 30_000, cadenceConfig);
    },
    setTimeline(entries: Entry[]) { timelines.set("a", entries); },
    async restart() {
      await state.engine.dispose();
      state.tx = new MetadataTransactionManager(api.agents);
      state.engine = make(state.tx, "r");
      await state.engine.startupScan();
    },
    async emit() {
      const a = agents.get("a")!;
      state.engine.onAgentUpdate({ kind: "upsert", agent: { ...a, metadata: { ...a.metadata } } });
      clock.advance(200);
      await flush();
    },
    cleanup: async () => { await state.engine.dispose(); await state.tx.dispose(); },
  };
  return f;
}
type F = ReturnType<typeof setup>;
const flush = async (rounds = 30) => { for (let i = 0; i < rounds; i++) await new Promise(r => setImmediate(r)); };

async function userTurn(f: F, turnId: string, outcome: { kind: string; error?: { message: string; code?: string }; reason?: string } = { kind: "completed" }, text = "真实用户消息", toolCall = false) {
  f.setTimeline([
    { turnId, item: { type: "user_message", text } },
    ...(toolCall ? [{ turnId, item: { type: "tool_call", callId: `user-call-${turnId}` } }] : []),
    { turnId, item: { type: "assistant_message", text: "用户回合结束" } },
  ]);
  f.agent().status = "running";
  await f.engine.onTurnBefore({ agent: { id: "a", provider: "claude" }, turnId });
  await flush(10);
  f.agent().status = "idle";
  await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId, outcome });
  await flush();
}
async function autoTurn(f: F, turnId: string, outcome: { kind: string; error?: { message: string; code?: string }; reason?: string } = { kind: "completed" }, opts: { toolCall?: boolean; beforeOnly?: boolean; reqChange?: boolean } = {}) {
  const messageId = `session-workbench:goal-continue:a:${turnId}`;
  const entries: Entry[] = [
    { turnId, item: { type: "user_message", text: "自动续跑", messageId, clientMessageId: messageId } },
    ...(opts.toolCall ? [{ turnId, item: { type: "tool_call", callId: `call-${turnId}` } }] : []),
    { turnId, item: { type: "assistant_message", text: "自动回合结束" } },
  ];
  f.setTimeline(entries);
  f.agent().status = "running";
  await f.engine.onTurnBefore({ agent: { id: "a", provider: "claude" }, turnId });
  await flush(10);
  if (opts.beforeOnly) return;
  if (opts.reqChange) {
    f.agent().metadata[REQUIREMENTS_METADATA_KEY] = { version: 1, items: [{ id: "R1", status: "done" }] };
  }
  f.agent().status = "idle";
  await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId, outcome });
  await flush();
}
test("R55（R57改）停下后普通对话：显示未运行·真实原因，不因对话变绿；真实用户回合正常结束才清零恢复续跑", async () => {
  const f = setup();
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "继续目标" });
    const doc = f.goal();
    doc.continuationCount = 30;
    doc.obstruction = { reason: "too_frequent", since: BASE };
    doc.lastTurn = { turnId: "t30", outcome: "completed", at: BASE };
    f.agent().metadata[GOAL_METADATA_KEY] = doc;
    // 普通对话开始：实时 running，但目标已停 → 未运行 · 续跑次数已用尽，绝不绿。
    f.agent().status = "running";
    f.setTimeline([{ turnId: "u1", item: { type: "user_message", text: "顺便聊点别的" } }]);
    await f.engine.onTurnBefore({ agent: { id: "a", provider: "claude" }, turnId: "u1" });
    assert.equal(f.goal().continuationCount, 0, "有真实用户消息即清零连续自动续跑次数");
    assert.equal(f.goal().obstruction?.reason, "too_frequent", "回合开始不解除非手动停止原因");
    assert.equal(f.decision().state, "conversing");
    assert.equal(f.decision().text, "未运行 · 续跑过于频繁");
    assert.notEqual(f.decision().state, "running");
    assert.equal(f.sends.length, 0);
    // 该真实用户回合正常结束：清除受阻/无进展/次数上限，重新续跑一次。
    f.agent().status = "idle";
    f.setTimeline([{ turnId: "u1", item: { type: "user_message", text: "顺便聊点别的" } }, { turnId: "u1", item: { type: "assistant_message", text: "好的" } }]);
    await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "u1", outcome: { kind: "completed" } });
    await flush();
    assert.equal(f.goal().obstruction, undefined);
    assert.equal(f.sends.length, 1);
    assert.ok(f.sends[0]!.text.startsWith("【目标模式续跑 1】"));
    assert.equal(f.goal().continuationCount, 1);
  } finally { await f.cleanup(); }
});

test("派单145-A1/A2 手动停止由下一条真实用户消息解除：回合开始即清 user_stopped，该轮正常结束后续跑一条并核对目标全文", async () => {
  const f = setup();
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "手动停止后继续的目标全文" });
    await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "canceled", reason: "interrupted" } });
    await flush();
    assert.equal(f.goal().obstruction?.reason, "user_stopped");
    assert.equal(f.decision().state, "stopped");
    assert.equal(f.decision().text, "已停 · 上一回合被中止");
    assert.equal(f.sends.length, 0, "手动停止后零续跑");
    assert.equal(f.goal().continuationCount, 0, "手动停止不消耗次数");
    // 真实用户发消息：turn.before 开始时立即解除 user_stopped（design 四点五.8）。
    f.agent().status = "running";
    f.setTimeline([{ turnId: "u1", item: { type: "user_message", text: "换个方向，继续把剩余部分做完" } }]);
    await f.engine.onTurnBefore({ agent: { id: "a", provider: "claude" }, turnId: "u1" });
    assert.equal(f.goal().obstruction, undefined, "真实用户消息开始新一轮即清除 user_stopped");
    assert.equal(f.decision().state, "running", "纠偏中的真实用户回合显示运行中");
    assert.equal(f.decision().text, "运行中");
    assert.equal(f.sends.length, 0, "回合进行中零发送");
    // 该轮正常结束：目标继续，空闲后恰好续跑一条，携带最新目标全文。
    f.agent().status = "idle";
    f.setTimeline([{ turnId: "u1", item: { type: "user_message", text: "换个方向，继续把剩余部分做完" } }, { turnId: "u1", item: { type: "assistant_message", text: "收到，已按新方向收尾" } }]);
    await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "u1", outcome: { kind: "completed" } });
    await flush();
    assert.equal(f.goal().obstruction, undefined);
    assert.equal(f.goal().continuationCount, 1, "该轮正常结束后按正常流程续跑一次");
    assert.equal(f.sends.length, 1);
    assert.ok(f.sends[0]!.messageId.startsWith("session-workbench:goal-continue:"), "走普通续跑而不是停在已停");
    assert.ok(f.sends[0]!.text.includes("<session-goal>\n手动停止后继续的目标全文\n</session-goal>"), "续跑消息携带目标全文");
  } finally { await f.cleanup(); }
});

test("派单145-A3/A4 手动停止后用户消息的回合失败转受阻零续跑、再次被中止重新记为已停", async () => {
  for (const c of [
    { name: "普通失败", outcome: { kind: "failed", error: { message: "provider returned 500" } }, state: "waiting_retry", reason: "turn_failed", suffix: " 重试" },
    { name: "网络失败", outcome: { kind: "failed", error: { message: "request timed out", code: "ETIMEDOUT" } }, state: "waiting_retry", reason: "network_timeout", suffix: " 重试" },
    { name: "额度失败", outcome: { kind: "failed", error: { message: "insufficient quota", code: "insufficient_quota" } }, state: "waiting_retry", reason: "quota_wait", suffix: " 自动继续" },
    { name: "再次中止", outcome: { kind: "canceled", reason: "interrupted" }, state: "stopped", reason: "user_stopped", suffix: "" },
  ]) {
    const f = setup();
    try {
      await f.engine.control({ agentId: "a", action: "set", text: `手动停止后-${c.name}` });
      await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "canceled", reason: "interrupted" } });
      await flush();
      assert.equal(f.goal().obstruction?.reason, "user_stopped");
      await userTurn(f, "u1", c.outcome);
      assert.equal(f.goal().continuationCount, 0, `${c.name}: 清零后失败不消耗续跑次数`);
      assert.equal(f.decision().state, c.state, c.name);
      assert.equal(f.decision().reason, c.reason, c.name);
      if (c.state === "waiting_retry") assert.ok(f.decision().text.endsWith(c.suffix!) && f.decision().text.includes(" · "), c.name);
      else assert.equal(f.decision().text, "已停 · 上一回合被中止", c.name);
      assert.equal(f.sends.length, 0, `${c.name}: 零续跑零重试`);
      if (c.state === "waiting_retry") {
        assert.equal(f.clock.pending(), 1, `${c.name}: R57 仅排一个重试计划`);
        assert.equal(f.goal().retryPlan?.reason, c.reason);
        const plan = f.goal().retryPlan!;
        f.clock.advance(plan.at - f.clock.now() - 1); await flush(10);
        assert.equal(f.sends.length, 0, `${c.name}: 未到计划点不重发`);
      } else {
        assert.equal(f.clock.pending(), 0, `${c.name}: 手动中止不挂重试/确认定时器`);
        f.clock.advance(3_600_000);
        await flush(10);
        assert.equal(f.sends.length, 0, `${c.name}: 手动中止时间流逝也不自动恢复`);
      }
    } finally { await f.cleanup(); }
  }
});

test("派单145-A7 真实宿主时序回归：turn.before 时实时快照尚未变 running，不据旧 lastTurn=canceled 重新落盘 user_stopped；完成后照常续跑", async () => {
  const f = setup();
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "宿主体钩子时序目标全文" });
    await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "canceled", reason: "interrupted" } });
    await flush();
    assert.equal(f.goal().obstruction?.reason, "user_stopped");
    // 真实宿主 0.22.2 实测：turn.before 钩子可能先于实时状态切到 running 到达（此处快照仍 idle）。
    f.agent().status = "idle";
    f.setTimeline([{ turnId: "u1", item: { type: "user_message", text: "继续做吧" } }]);
    await f.engine.onTurnBefore({ agent: { id: "a", provider: "claude" }, turnId: "u1" });
    await flush();
    assert.equal(f.goal().obstruction, undefined, "turn.before 清除 user_stopped 后，reconcile 不得从旧 canceled 事实重新推导");
    assert.equal(f.goal().lastTurn, undefined, "新一轮开始后旧回合结果不再作为最近结果保留");
    assert.notEqual(f.decision().state, "stopped");
    assert.equal(f.sends.length, 0, "旧回合结果不得触发续跑/重试");
    f.agent().status = "running";
    await flush(5);
    assert.equal(f.decision().state, "running");
    f.agent().status = "idle";
    f.setTimeline([{ turnId: "u1", item: { type: "user_message", text: "继续做吧" } }, { turnId: "u1", item: { type: "assistant_message", text: "完成本轮" } }]);
    await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "u1", outcome: { kind: "completed" } });
    await flush();
    assert.equal(f.goal().obstruction, undefined);
    assert.equal(f.goal().continuationCount, 1);
    assert.equal(f.sends.length, 1);
    assert.ok(f.sends[0]!.text.includes("<session-goal>\n宿主体钩子时序目标全文\n</session-goal>"));
  } finally { await f.cleanup(); }
});

test("派单145-A5/A6 手动暂停不被真实用户消息解除；自主续跑/子会话通知/无入站消息等非真实用户回合不清除 user_stopped", async () => {
  const p = setup();
  try {
    await p.engine.control({ agentId: "a", action: "set", text: "暂停保护目标" });
    await p.engine.control({ agentId: "a", action: "pause" });
    await userTurn(p, "u1");
    assert.equal(p.goal().paused, true, "真实用户消息不解除手动暂停");
    assert.equal(p.goal().obstruction, undefined);
    assert.equal(p.decision().state, "paused");
    assert.equal(p.decision().text, "已暂停");
    assert.equal(p.sends.length, 0, "暂停期间普通对话零续跑");
  } finally { await p.cleanup(); }
  const kinds: Array<{ name: string; entries: Entry[] }> = [
    { name: "本插件续跑消息", entries: [{ turnId: "x1", item: { type: "user_message", text: "自动续跑", messageId: "session-workbench:goal-continue:a:r1-c1:x:n", clientMessageId: "session-workbench:goal-continue:a:r1-c1:x:n" } }] },
    { name: "子会话通知", entries: [{ turnId: "x1", item: { type: "tool_call", callId: "paseo-system:subagent:done" } }] },
    { name: "其他会话消息", entries: [{ turnId: "x1", item: { type: "tool_call", callId: "paseo-agent-message:child:1" } }] },
    { name: "定时任务", entries: [{ turnId: "x1", item: { type: "tool_call", callId: "paseo-system:schedule:fire" } }] },
    { name: "无入站消息", entries: [] },
  ];
  for (const c of kinds) {
    const f = setup();
    try {
      await f.engine.control({ agentId: "a", action: "set", text: `非用户回合-${c.name}` });
      await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "canceled", reason: "interrupted" } });
      await flush();
      assert.equal(f.goal().obstruction?.reason, "user_stopped", c.name);
      f.agent().status = "running";
      f.setTimeline(c.entries.map(e => ({ ...e, turnId: "x1" })));
      await f.engine.onTurnBefore({ agent: { id: "a", provider: "claude" }, turnId: "x1" });
      assert.equal(f.goal().obstruction?.reason, "user_stopped", `${c.name}: 回合开始不清除`);
      f.agent().status = "idle";
      f.setTimeline([...c.entries.map(e => ({ ...e, turnId: "x1" })), { turnId: "x1", item: { type: "assistant_message", text: "结束" } }]);
      await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "x1", outcome: { kind: "completed" } });
      await flush();
      assert.equal(f.goal().obstruction?.reason, "user_stopped", `${c.name}: 回合正常结束也不解除手动停止`);
      assert.equal(f.decision().state, "stopped", c.name);
      assert.equal(f.sends.length, 0, `${c.name}: 零续跑`);
      assert.equal(f.goal().continuationCount, 0, `${c.name}: 不消耗次数`);
    } finally { await f.cleanup(); }
  }
});

test("R55/R143-B 用户明确要求继续：真实用户回合中 session_goal_update 清除停止原因与计数、恢复循环；工具返回值说明已恢复", async () => {
  const f = setup();
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "旧目标" });
    const doc = f.goal();
    doc.continuationCount = 30; doc.obstruction = { reason: "no_progress", since: BASE }; doc.paused = true;
    f.agent().metadata[GOAL_METADATA_KEY] = doc;
    f.setTimeline([{ turnId: "u1", item: { type: "user_message", text: "请继续目标，把剩余工作做完" } }]);
    f.agent().status = "running";
    await f.engine.onTurnBefore({ agent: { id: "a", provider: "claude" }, turnId: "u1" });
    const opened = f.engine.onOpenBefore({
      agentId: "a", provider: "claude", cwd: "/w", workspaceId: "ws", reason: "resume", purpose: "interactive", title: null,
      background: false, labels: {}, metadata: { ...f.agent().metadata },
      capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
      appendSystemPrompt: [], tools: [], env: {}, mcpServers: {},
    } as any)!;
    const updateTool = opened.tools.find((t: any) => t.name === "session_goal_update")!;
    const context = { agent: { id: "a" }, paseo: f.api, notifications: {}, signal: new AbortController().signal } as any;
    // session_goal_update 在真实用户回合中执行：清暂停/阻碍/计数，重新判定。
    const result = await updateTool.execute({ text: "继续完成剩余工作", changeNote: "用户明确要求继续" }, context) as any;
    assert.equal(result.structuredContent.ok, true);
    assert.equal(result.structuredContent.restored, true, "工具返回值说明已恢复");
    assert.ok(result.structuredContent.message.includes("恢复"));
    assert.equal(f.goal().paused, undefined);
    assert.equal(f.goal().obstruction, undefined);
    assert.equal(f.goal().continuationCount, 0);
    assert.equal(f.goal().noProgressCount, 0);
    assert.equal(f.goal().resumeRequestedAt !== undefined, true);
    assert.equal(f.decision().state, "running", "还在真实用户回合中：实时 running 且无停止原因 → 运行中");
    // 回合正常结束后重新续跑，计数从 0→1。
    f.agent().status = "idle";
    f.setTimeline([{ turnId: "u1", item: { type: "user_message", text: "请继续目标，把剩余工作做完" } }, { turnId: "u1", item: { type: "assistant_message", text: "收到继续" } }]);
    await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "u1", outcome: { kind: "completed" } });
    await flush();
    assert.equal(f.sends.length, 1);
    assert.equal(f.goal().continuationCount, 1);
    assert.ok(f.sends[0]!.text.includes("继续完成剩余工作"));
  } finally { await f.cleanup(); }
});

test("R55 自主续跑触发的 session_goal_update 不清零、不恢复停止原因；工具返回值说明未恢复", async () => {
  const f = setup();
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "旧目标" });
    const doc = f.goal();
    doc.continuationCount = 30; doc.noProgressCount = 2;
    doc.obstruction = { reason: "no_progress", since: BASE };
    doc.lastTurn = { turnId: "t30", outcome: "completed", at: BASE };
    f.agent().metadata[GOAL_METADATA_KEY] = doc;
    f.setTimeline([{ turnId: "auto-1", item: { type: "user_message", text: "自动续跑", messageId: "session-workbench:goal-continue:a:r1-c30:x:n1", clientMessageId: "session-workbench:goal-continue:a:r1-c30:x:n1" } }]);
    const opened = f.engine.onOpenBefore({
      agentId: "a", provider: "claude", cwd: "/w", workspaceId: "ws", reason: "resume", purpose: "interactive", title: null,
      background: false, labels: {}, metadata: { ...f.agent().metadata },
      capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
      appendSystemPrompt: [], tools: [], env: {}, mcpServers: {},
    } as any)!;
    const updateTool = opened.tools.find((t: any) => t.name === "session_goal_update")!;
    const result = await updateTool.execute({ text: "整理后的目标", changeNote: "自主整理" }, { agent: { id: "a" }, paseo: f.api, notifications: {}, signal: new AbortController().signal } as any) as any;
    assert.equal(result.structuredContent.ok, true);
    assert.equal(result.structuredContent.restored, false);
    assert.ok(result.structuredContent.message.includes("未恢复"));
    assert.ok(!result.structuredContent.message.includes("已按你的明确要求恢复"));
    assert.equal(f.goal().continuationCount, 30, "自主续跑触发的更新绝不清零续跑次数");
    assert.equal(f.goal().noProgressCount, 2);
    assert.equal(f.goal().obstruction?.reason, "no_progress");
    assert.equal(f.goal().text, "整理后的目标");
    assert.equal(f.goal().resumeRequestedAt, undefined);
    assert.equal(f.sends.length, 0);
  } finally { await f.cleanup(); }
});

test("派单143-B 错误分类（R57改）：网络/Provider报错/进程退出/额度均落事实并等待重试；error 无资格仅现场只读受阻；不可恢复直接停（发送失败由R57第三轮持久待发协议另行测试）", async () => {
  const cases: Array<{ name: string; run: (f: F) => Promise<void>; reason: string; suffix?: string; persisted?: boolean }> = [
    { name: "网络超时", reason: "network_timeout", suffix: " 重试", run: async f => { await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "failed", error: { message: "request timed out", code: "ETIMEDOUT" } } }); await flush(); } },
    { name: "Provider 报错", reason: "turn_failed", suffix: " 重试", run: async f => { await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "failed", error: { message: "provider returned 500 internal error" } } }); await flush(); } },
    { name: "进程退出", reason: "process_exit", suffix: " 重试", run: async f => { await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "failed", error: { message: "ACP agent exited unexpectedly (code 1)" } } }); await flush(); } },
    { name: "额度耗尽", reason: "quota_wait", suffix: " 自动继续", run: async f => { await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "failed", error: { message: "insufficient quota for model", code: "insufficient_quota" } } }); await flush(); } },
    { name: "会话报错", reason: "agent_error", persisted: false, run: async f => { f.agent().status = "error"; await f.restart(); await flush(); } },
    { name: "不可恢复", reason: "unrecoverable", run: async f => { await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "failed", error: { message: "Invalid API key · Please run /login", code: "invalid_api_key" } } }); await flush(); } },
  ];
  for (const c of cases) {
    const f = setup();
    try {
      await f.engine.control({ agentId: "a", action: "set", text: `错误-${c.name}` });
      await c.run(f);
      const d = f.decision();
      assert.equal(d.action, "none", c.name);
      assert.equal(f.goal().continuationCount, 0, `${c.name}: 零次数消耗`);
      assert.equal(f.sends.length, 0, `${c.name}: 零续跑`);
      if (c.persisted === false) {
        assert.equal(d.state, "blocked", c.name);
        assert.equal(d.reason, "agent_error");
        assert.equal(d.text, "受阻 · 会话报错");
        assert.equal(f.goal().obstruction, undefined, "error 实时镜像只现算不落盘");
        assert.equal(f.clock.pending(), 0);
        f.clock.advance(3_600_000); await flush(10);
        assert.equal(f.sends.length, 0);
        assert.equal(f.goal().obstruction, undefined, "重启/时间推移仍不生成持久阻碍");
      } else if (c.suffix === undefined) {
        assert.equal(d.state, "stopped", c.name);
        assert.equal(d.reason, "unrecoverable");
        assert.equal(d.text, "已停 · 不可恢复错误");
        assert.equal(f.goal().obstruction?.reason, "unrecoverable");
        assert.equal(f.clock.pending(), 0, "不可恢复不排重试");
        f.clock.advance(3_600_000); await flush(10);
        assert.equal(f.sends.length, 0, "不可恢复零自动发送");
      } else {
        assert.equal(d.state, "waiting_retry", c.name);
        assert.equal(d.reason, c.reason, c.name);
        assert.ok(d.text.endsWith(c.suffix!) && d.text.includes(" · "), `${c.name}: ${d.text}`);
        assert.equal(f.goal().obstruction?.reason, c.reason, `${c.name}: 阻碍事实`);
        const plan = f.goal().retryPlan!;
        assert.equal(plan.reason, c.reason);
        assert.equal(f.sends.length, 0, "未到计划点零发送");
        f.clock.advance(plan.at - f.clock.now() - 1); await flush(10);
        assert.equal(f.sends.length, 0, `${c.name}: 未到点绝不重试`);
      }
    } finally { await f.cleanup(); }
  }
});

test("派单143-B 错误后用户发消息并正常结束：清零计数、清除阻碍并恢复续跑", async () => {
  for (const outcome of [
    { kind: "failed", error: { message: "network timeout", code: "ETIMEDOUT" } },
    { kind: "failed", error: { message: "insufficient quota", code: "insufficient_quota" } },
  ]) {
    const f = setup();
    try {
      await f.engine.control({ agentId: "a", action: "set", text: "错误恢复目标" });
      await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome });
      await flush();
      assert.equal(f.sends.length, 0);
      await userTurn(f, "u1");
      assert.equal(f.goal().obstruction, undefined);
      assert.equal(f.goal().continuationCount, 1);
      assert.equal(f.sends.length, 1);
      assert.ok(f.sends[0]!.text.startsWith("【目标模式续跑 1】"));
    } finally { await f.cleanup(); }
  }
});

test("派单143-B 防空转：连续 3 次自动续跑回合无工具调用/需求变化/子会话变化 → 已停·没有新进展；有工具调用即重置计数", async () => {
  const f = setup();
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "防空转目标" });
    await userTurn(f, "u0");
    assert.equal(f.sends.length, 1);
    assert.equal(f.goal().continuationCount, 1);
    // 自动回合1：无工具调用 → 计数1，仍继续。
    await autoTurn(f, "auto-1");
    assert.equal(f.goal().noProgressCount, 1);
    assert.equal(f.sends.length, 2);
    // 自动回合2：有工具调用 → 进展重置为0。
    await autoTurn(f, "auto-2", { kind: "completed" }, { toolCall: true });
    assert.equal(f.goal().noProgressCount, 0);
    assert.equal(f.sends.length, 3);
    // 连续三次无进展：第3次后停下，不再发送。
    await autoTurn(f, "auto-3");
    assert.equal(f.goal().noProgressCount, 1);
    assert.equal(f.sends.length, 4);
    await autoTurn(f, "auto-4");
    assert.equal(f.goal().noProgressCount, 2);
    assert.equal(f.sends.length, 5);
    await autoTurn(f, "auto-5");
    assert.equal(f.goal().noProgressCount, GOAL_NO_PROGRESS_LIMIT);
    assert.equal(f.goal().obstruction?.reason, "no_progress");
    assert.equal(f.sends.length, 5, "连续3次无进展后不再续跑");
    assert.equal(f.decision().state, "stopped");
    assert.equal(f.decision().text, "已停 · 没有新进展");
    assert.equal(f.goal().continuationCount, 5, "停止不额外消耗次数");
    // 用户点继续清除无进展阻碍与计数。
    await f.engine.control({ agentId: "a", action: "resume" });
    await flush();
    assert.equal(f.goal().obstruction, undefined);
    assert.equal(f.goal().noProgressCount, 0);
    assert.equal(f.sends.length, 6);
  } finally { await f.cleanup(); }
});

test("派单143-B 防空转：自动续跑回合有需求状态变化也算有进展（不累计无进展）", async () => {
  const f = setup();
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "需求进展目标" });
    await userTurn(f, "u0");
    assert.equal(f.sends.length, 1);
    await autoTurn(f, "auto-1", { kind: "completed" }, { reqChange: true });
    assert.equal(f.goal().noProgressCount, 0);
    assert.equal(f.goal().obstruction, undefined);
    assert.equal(f.sends.length, 2);
  } finally { await f.cleanup(); }
});

test("派单143-B/R57-04 幂等与重启：每个正常结束回合最多续跑一次；已发出途中重启不重发；未落定 sentAt 重启进入核对中且不换编号", async () => {
  const f = setup();
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "幂等目标" });
    await userTurn(f, "u0");
    assert.equal(f.sends.length, 1);
    const key = f.goal().continuationIntent?.key;
    assert.equal(key, "u0");
    // 重复 turn.after 同一回合（乱序/重复事件）不重发、不清除意图。
    await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "u0", outcome: { kind: "completed" } });
    await flush();
    assert.equal(f.sends.length, 1);
    assert.equal(f.goal().continuationIntent?.key, "u0");
    // 续跑途中重启：startupScan 看到待确认意图，不重发。
    await f.restart();
    await flush();
    assert.equal(f.sends.length, 1, "重启后不重发已发出的续跑");
    assert.equal(f.decision().state, "resuming");
  // R57 第三轮 B：确认窗口超时且无权威回合结果 → 状态未知、点继续；不冒充 relay_missed 自动重试也不重发。
    f.clock.advance(30_000 + 100);
    await flush();
    assert.equal(f.sends.length, 1);
  assert.equal(f.goal().obstruction, undefined);
  assert.equal(f.decision().state, "unknown");
  assert.equal(f.decision().cause, "turn_unknown");
  assert.equal(f.goal().retryPlan, undefined);
    await f.cleanup();
  } catch (e) { await f.cleanup(); throw e; }
// 旧版 d472 遗留意图没有待发正文：R57 第三轮不重拼、不发送，按旧 send_failed 受阻提示人工继续（新版完整待发记录见 reconcile 测试）。
  const g = setup();
  try {
    await g.engine.control({ agentId: "a", action: "set", text: "崩溃窗口目标" });
    const doc = g.goal();
    doc.lastTurn = { turnId: "u0", outcome: "completed", at: BASE };
    doc.continuationIntent = { key: "u0", turnId: "u0", at: BASE };
    doc.continuedTurnIds = ["u0"];
    g.agent().metadata[GOAL_METADATA_KEY] = doc;
    await g.restart();
    await flush();
  assert.equal(g.sends.length, 0, "旧版无正文意图：不重拼、不重发");
  assert.equal(g.goal().obstruction?.reason, "send_failed");
  assert.equal(g.decision().state, "waiting_retry");
  assert.equal(g.goal().retryPlan?.reason, "send_failed");
  assert.equal(g.goal().continuationIntent, undefined, "旧版无正文意图由既有失败处理消费；新版待发记录永不丢失正文");
  } finally { await g.cleanup(); }
});

test("派单143-B §七 随机事件序列（固定种子）：约束始终成立——失败绝不发送、每回合至多一次、发送必计数、受阻后无用户操作不恢复", async () => {
  let seed = 0x143b2026;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };
  const pick = <T,>(arr: T[]): T => arr[Math.floor(rand() * arr.length)]!;
  for (let run = 0; run < 6; run += 1) {
    const f = setup();
    try {
      await f.engine.control({ agentId: "a", action: "set", text: `随机目标 ${run}` });
      await userTurn(f, "u0");
      const sentKeys = new Map<string, number>();
      sentKeys.set("u0", 1);
      let turnSeq = 0;
      for (let step = 0; step < 60; step += 1) {
        const before = f.sends.length;
        const beforeDoc = f.goal();
        const dBefore = f.decision();
        const roll = rand();
        let userAction = false;
        let resumeAction = false;
        if (roll < 0.28) {
          turnSeq += 1;
          await autoTurn(f, `auto-${run}-${turnSeq}`, { kind: "completed" }, { toolCall: rand() < 0.5 });
          const newSends = f.sends.length - before;
          assert.ok(newSends <= 1, "每个正常结束回合最多续跑一次");
          if (newSends === 1) assert.ok(f.sends[f.sends.length - 1]!.messageId.includes("goal-continue"));
        } else if (roll < 0.42) {
          const failures = [
            { kind: "failed", error: { message: "timeout", code: "ETIMEDOUT" } },
            { kind: "failed", error: { message: "provider 500" } },
            { kind: "failed", error: { message: "insufficient quota", code: "insufficient_quota" } },
            { kind: "failed", error: { message: "ACP agent exited unexpectedly" } },
            { kind: "canceled", reason: "interrupted" },
          ];
          turnSeq += 1;
          // 失败/中止可能来自用户回合或自动回合；无论哪种都绝不新增续跑。
          const user = rand() < 0.5;
          userAction = user;
          if (user) await userTurn(f, `fail-${run}-${turnSeq}`, pick(failures));
          else await autoTurn(f, `autofail-${run}-${turnSeq}`, pick(failures));
          assert.equal(f.sends.length, before, "错误/中止绝不发送续跑");
          const after = f.goal();
          // R89：paused 是更高优先级的显式停止意图，暂停下取消只记诊断 lastTurn，不再额外叠写 user_stopped。
          assert.equal(after.paused === true || after.obstruction !== undefined, true, "失败/中止必须留下阻碍或已停/暂停原因");
        } else if (roll < 0.52) {
          // 用户点继续：只有真正恢复时才可能发送。
          userAction = true;
          resumeAction = true;
          await f.engine.control({ agentId: "a", action: "resume" });
          await flush();
          assert.ok(f.sends.length - before <= 1, "用户继续最多触发一次续跑");
        } else if (roll < 0.62) {
          // 等待子会话出现再消失：等待期间零发送。
          f.agent().waitingOn = 1; f.agent().status = "idle";
          await f.emit();
          assert.equal(f.sends.length, before, "等待子会话期间零发送");
          assert.equal(["waiting", "paused", "blocked", "stopped"].includes(f.decision().state), true, "等待计数存在时只能是等待子任务（或暂停优先/受阻等已有停止）");
          f.agent().waitingOn = 0;
          await f.emit();
          assert.ok(f.sends.length - before <= 1);
        } else if (roll < 0.72) {
          // 重复/乱序事件：重复上一次 outcome 不得多发。
          const last = f.goal().lastTurn;
          if (last && last.turnId) {
            await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: last.turnId, outcome: last.outcome === "failed" ? { kind: "failed", error: { message: last.message } } : last.outcome === "canceled" ? { kind: "canceled", reason: last.cancelReason } : { kind: "completed" } });
            await flush();
            assert.equal(f.sends.length, before, "重复/乱序事件不重复续跑");
          }
        } else if (roll < 0.8) {
          // 暂停/重启/继续观察：暂停时绝不发送。
          await f.engine.control({ agentId: "a", action: "pause" });
          assert.equal(f.decision().state, "paused");
          await f.restart();
          await flush();
          assert.equal(f.sends.length, before, "暂停期间重启不发送");
        } else if (roll < 0.9) {
          // 时间流逝：没有新事件就不应凭空多发（仅可能由确认窗口转受阻，绝不重试）。
          f.clock.advance(pick([1_000, 31_000, 600_000]));
          await flush(10);
          assert.ok(f.sends.length - before <= 1);
        } else {
          // 实时 running 且目标已停 → 普通受阻呈对话中不绿；R89 user_stopped 锁存如实呈已停（会话运行中，目标保持停止）。
          f.agent().status = "running";
          const d = f.decision();
          if (d.state === "paused") {
            assert.equal(d.reason, "user_paused", "手动暂停优先于实时 running");
          } else if (d.state === "running") {
            assert.equal(d.reason, null);
            assert.equal(f.decision().action, "none");
          } else if (d.state === "stopped" && d.reason === "user_stopped") {
            assert.equal(d.text, "已停 · 上一回合被中止（会话运行中，目标保持停止）");
            assert.equal(d.action, "none");
          } else {
            assert.equal(d.state, "conversing");
            assert.ok(d.reason !== null);
            assert.ok(d.text.startsWith("未运行 · "));
          }
          f.agent().status = "idle";
        }
        // 全局不变量：发送只在续跑判定下发生；每次发送后次数递增且不超过上限；受阻/已停/暂停时发送数为零变化。
        const afterDoc = f.goal();
        const sentNow = f.sends.length - before;
        if (dBefore.state === "blocked" || dBefore.state === "stopped" || dBefore.state === "paused") {
          if (!userAction) assert.equal(sentNow, 0, `状态 ${dBefore.state} 下无用户操作绝无新增发送`);
          if (dBefore.state === "paused" && !resumeAction) assert.equal(sentNow, 0, "手动暂停不因普通消息/等待/时间等事件发送，只有显式继续才解除");
        }
        if (sentNow > 0) {
          if (userAction) {
            assert.equal(afterDoc.continuationCount, 1, "用户回合正常结束/点继续会清零后至多续跑一次（0→1）");
          } else {
            assert.equal(afterDoc.continuationCount, beforeDoc.continuationCount + sentNow, "自动续跑发送必计数且每次+1");
          }
        } else {
          assert.ok(afterDoc.continuationCount <= Math.max(beforeDoc.continuationCount, 0) || afterDoc.continuationCount === 0, "未发送不增加次数（用户消息可清零）");
        }
        assert.ok(afterDoc.active === true || afterDoc.status === "completed" || afterDoc.status === "cancelled");
      }
    } finally { await f.cleanup(); }
  }
});

// ---- 派单151 / R57：新续跑节奏（假时钟 + 测试专用缩短参数；生产默认值见 r57-cadence.test.ts） ----
const TEST_CADENCE: GoalCadenceOverrides = {
  transientBackoffMs: [1_000, 2_000, 3_000, 4_000, 5_000],
  transientSteadyMs: 6_000,
  transientWindowMs: 60_000,
  quotaUnknownIntervalMs: 5_000,
  quotaUnknownWindowMs: 60_000,
  quotaResetBaseDelayMs: 1_000,
  quotaResetMaxDelayMs: 2_000,
  jitterMaxMs: 0,
  frequencyWindowMs: 300_000,
  frequencyLimit: 100,
};
async function failAuto(f: F, turnId: string, error: { message: string; code?: string }) {
  await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId, outcome: { kind: "failed", error } });
  await flush();
}

test("R57-E1 临时失败按 1/2/5/10/30 分钟(注入缩短)自动重试，之后每30分钟；满24小时停；每计划恰好发送一次", async () => {
  const f = setup({ cadence: TEST_CADENCE, random: () => 0 });
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "R57 慢速断网自动重试" });
    let failures = 0;
    const runFail = async () => { failures += 1; await failAuto(f, `f${failures}`, { message: "socket hang up", code: "ECONNRESET" }); };
    await runFail();
    const expected = [1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 6_000, 6_000, 6_000];
    let idx = 0;
    let sentBefore = 0;
    for (; idx < 30; idx++) {
      const g = f.goal();
      if (!g.retryPlan) break;
      const plan = g.retryPlan;
      assert.equal(plan.failures, idx + 1);
      assert.equal(plan.reason, "network_timeout");
      const expectedDelay = idx < 5 ? expected[idx]! : 6_000;
      assert.equal(plan.at - f.clock.now(), expectedDelay, `第${idx + 1}次失败后的等待`);
      assert.equal(plan.firstFailureAt, BASE, "首次失败时间保持");
      const decision = f.decision();
      assert.equal(decision.state, "waiting_retry");
      assert.equal(decision.action, "none");
      assert.equal(decision.recheckAt, plan.at);
      assert.ok(decision.text.startsWith("网络超时 · ") && decision.text.endsWith(" 重试"));
      f.clock.advance(expectedDelay - 1); await flush();
      assert.equal(f.sends.length, sentBefore, "未到点零发送");
      f.clock.advance(1); await flush();
      assert.equal(f.sends.length, sentBefore + 1, "到点恰好发送一次普通续跑");
      assert.equal(f.goal().retryPlan, undefined, "发送授权即消费唯一计划");
      assert.ok(f.goal().continuationIntent?.key.startsWith(`plan:${plan.id}:`), "幂等键含本计划标识");
      assert.equal(f.goal().failureStreak?.count, idx + 1);
      assert.equal(f.goal().continuationCount, idx + 1, "不限总次数，仅已续跑次数递增");
      assert.ok(f.sends.at(-1)!.text.startsWith("【目标模式续跑 "));
      assert.ok(!f.sends.at(-1)!.text.includes("/30"));
      sentBefore += 1;
      if (idx >= 5) assert.equal(expectedDelay, 6_000, "第6次起每30分钟");
      await runFail();
    }
    const stopped = f.goal();
    assert.equal(stopped.retryPlan, undefined);
    assert.equal(stopped.obstruction?.reason, "retry_exhausted");
    assert.equal(f.decision().state, "stopped");
    assert.equal(failures, idx + 1);
    assert.ok(f.clock.now() - BASE >= 60_000, "从首次失败起满24小时(注入缩短)才停");
    const finalSends = f.sends.length;
    f.clock.advance(600_000); await flush();
    assert.equal(f.sends.length, finalSends, "彻底停下后不再自动发送");
  } finally { await f.cleanup(); }
});

test("R57-E2 成功清零失败串：计划到期续跑后自动回合 completed 即清失败串/计划并立即续跑下一轮；R57第三轮发送失败保留同记录待发、2秒后重发成功", async () => {
  const f = setup({ cadence: TEST_CADENCE, random: () => 0 });
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "R57 恢复后清零失败串" });
    await failAuto(f, "f1", { message: "fetch failed" });
    assert.equal(f.goal().failureStreak?.count, 1);
    const plan = f.goal().retryPlan!;
    f.clock.advance(plan.at - f.clock.now()); await flush();
    assert.equal(f.sends.length, 1);
    assert.equal(f.goal().continuationCount, 1);
    await autoTurn(f, "a1", { kind: "completed" }, { toolCall: true });
    assert.equal(f.goal().failureStreak, undefined, "任一回合正常结束清零失败串");
    assert.equal(f.goal().retryPlan, undefined);
    assert.equal(f.goal().obstruction, undefined);
    assert.equal(f.sends.length, 2, "成功自动回合后立即正常续跑下一轮");
    assert.equal(f.goal().continuationCount, 2);
  // R57 第三轮 A：发送连接失败不再造 send_failed 重试计划，保留授权时落盘的完整待发记录；2秒后退避重发同一份。
    const beforeSendFail = f.sends.length;
    f.sendFailures.add("a");
    await autoTurn(f, "a2", { kind: "completed" }, { toolCall: true });
    const g = f.goal();
    assert.equal(f.sends.length, beforeSendFail, "send failed not appended");
  assert.equal(g.obstruction, undefined);
  assert.equal(g.retryPlan, undefined);
  assert.equal(g.continuationIntent?.attempts, 1);
  assert.equal(g.continuationIntent?.sentAt, undefined);
  assert.ok(g.continuationIntent?.text && g.continuationIntent.action === "goal-continue");
  const originalText = g.continuationIntent.text;
  assert.equal(g.continuationCount, 2, "发送失败不消耗次数");
  f.sendFailures.delete("a");
  f.clock.advance(2000); await flush();
  assert.equal(f.sends.length, beforeSendFail + 1, "发送恢复后2秒用同记录重发成功");
  assert.equal(f.sends[f.sends.length - 1]!.text, originalText, "重发正文与授权落盘原文逐字一致");
  assert.equal(f.goal().continuationCount, 3);
  assert.equal(f.goal().continuationIntent?.text, undefined, "受理后清掉待发正文");
  } finally { await f.cleanup(); }
});

test("R57-E3 限额文字重置时间到点续跑；用量窗口第二来源；无重置时间每30分钟满8天停", async () => {
  const f = setup({ cadence: TEST_CADENCE, random: () => 0 });
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "R57 额度重置后续跑" });
    const resetMsg = "You've hit your 5-hour limit · resets 3pm (America/Los_Angeles)";
    const resetAt = Date.parse("2026-01-02T23:00:00Z"); // BASE=2026-01-02T00:00Z = 洛杉矶 PST 1月1日16:00；3pm 已过>10min → 次日1月2日15:00 PST = 23:00Z
    await failAuto(f, "q1", { message: resetMsg, code: "rate_limit" });
    const plan = f.goal().retryPlan!;
    assert.equal(plan.reason, "quota_wait");
    assert.equal(plan.mode, "quota_reset");
    assert.equal(plan.at, resetAt + 1_000, "重置时间后60～120秒(注入基础1000ms/错峰0)");
    assert.equal(f.goal().obstruction?.reason, "quota_wait");
    assert.equal(f.decision().state, "waiting_retry");
    assert.ok(f.decision().text.startsWith("额度已用完 · ") && f.decision().text.endsWith(" 自动继续"));
    f.clock.advance(plan.at - f.clock.now() - 1); await flush();
    assert.equal(f.sends.length, 0);
    f.clock.advance(1); await flush();
    assert.equal(f.sends.length, 1, "重置到点续跑恰好一次");
    assert.equal(f.goal().obstruction, undefined, "额度计划发送清阻碍");
  } finally { await f.cleanup(); }
  const usageReset = BASE + 2 * 60 * 60_000;
  const u = setup({ cadence: TEST_CADENCE, random: () => 0, listUsage: async () => ({ providers: [
    { providerId: "claude", status: "available", windows: [{ usedPct: 100, remainingPct: 0, resetsAt: new Date(usageReset).toISOString() }, { usedPct: 100, remainingPct: 0, resetsAt: new Date(usageReset + 5000).toISOString() }, { usedPct: 10, remainingPct: 90, resetsAt: new Date(usageReset + 9999).toISOString() }] },
    { providerId: "other", status: "available", windows: [{ usedPct: 100, remainingPct: 0, resetsAt: new Date(usageReset + 999999).toISOString() }] },
  ] }) });
  try {
    await u.engine.control({ agentId: "a", action: "set", text: "R57 用量窗口重置" });
    await failAuto(u, "q2", { message: "insufficient quota", code: "rate_limit" });
    const p = u.goal().retryPlan!;
    assert.equal(p.mode, "quota_reset");
    assert.equal(p.at, usageReset + 5000 + 1000, "多个用尽窗口取最晚 resetsAt 后 + 基础延迟");
  } finally { await u.cleanup(); }
  const noReset = setup({ cadence: TEST_CADENCE, random: () => 0 });
  try {
    await noReset.engine.control({ agentId: "a", action: "set", text: "R57 限额无重置" });
    await failAuto(noReset, "q3", { message: "insufficient quota", code: "rate_limit" });
    let count = 0;
    while (noReset.goal().retryPlan && count < 20) {
      const p = noReset.goal().retryPlan!;
      assert.equal(p.mode, "quota_unknown");
      assert.equal(p.at - noReset.clock.now(), 5_000, "无重置每30分钟(注入5000ms)");
      noReset.clock.advance(5_000); await flush();
      count += 1;
      if (!noReset.goal().retryPlan && noReset.goal().obstruction?.reason === "retry_exhausted") break;
      await failAuto(noReset, `q3-${count}`, { message: "insufficient quota" });
    }
    assert.equal(noReset.goal().obstruction?.reason, "retry_exhausted");
    assert.equal(noReset.goal().retryPlan, undefined);
    assert.ok(noReset.clock.now() - BASE >= 60_000);
    assert.equal(noReset.decision().state, "stopped");
  } finally { await noReset.cleanup(); }
});

test("R57-E4 重启前后计划不丢不重；休眠跨过计划点按当前时钟执行一次；计划期间用户消息/暂停/归档/子会话各自作废或不发", async () => {
  const f = setup({ cadence: TEST_CADENCE, random: () => 0 });
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "R57 重启与休眠" });
    await failAuto(f, "f1", { message: "network is unreachable" });
    const plan = f.goal().retryPlan!;
    await f.restart();
    assert.equal(f.goal().retryPlan?.id, plan.id, "重启后计划不丢");
    assert.equal(f.goal().retryPlan?.at, plan.at);
    assert.equal(f.goal().failureStreak?.count, 1);
    assert.ok(f.clock.pending() > 0, "重启后重建唤醒定时器");
    assert.equal(f.sends.length, 0);
    f.clock.advance(plan.at - f.clock.now() + 777); await flush();
    assert.equal(f.sends.length, 1, "休眠跨过计划点只执行一次");
    await f.restart();
    assert.equal(f.sends.length, 1, "已发出待确认意图重启不重发");
    f.clock.advance(10_000); await flush();
    assert.equal(f.sends.length, 1);
  } finally { await f.cleanup(); }
  for (const action of ["pause", "archive", "user", "child"] as const) {
    const g = setup({ cadence: TEST_CADENCE, random: () => 0 });
    try {
      await g.engine.control({ agentId: "a", action: "set", text: `R57 作废-${action}` });
      await failAuto(g, "f1", { message: "socket hang up" });
      const plan = g.goal().retryPlan!;
      if (action === "pause") {
        await g.engine.control({ agentId: "a", action: "pause" });
        assert.equal(g.goal().retryPlan, undefined);
        assert.equal(g.goal().paused, true);
        g.clock.advance(120_000); await flush();
        assert.equal(g.sends.length, 0, "暂停作废计划零发送");
      } else if (action === "archive") {
        await g.engine.archive("a");
        assert.equal(g.goal().retryPlan, undefined);
        g.clock.advance(120_000); await flush();
        assert.equal(g.sends.length, 0, "归档作废计划零发送");
      } else if (action === "user") {
        await userTurn(g, "u1", { kind: "completed" }, "真实用户继续");
        assert.equal(g.goal().retryPlan, undefined);
        assert.equal(g.goal().failureStreak, undefined);
        assert.equal(g.goal().recentContinuations?.length, 1, "用户消息清频率记录后立即正常续跑一条");
        assert.equal(g.sends.length, 1);
        assert.ok(!g.sends[0]!.messageId.includes(":plan:"), "不是旧计划发送");
        g.clock.advance(120_000); await flush();
        assert.equal(g.sends.length, 1, "旧计划已作废不重发");
      } else {
        g.agent().localWaitingOn = 1;
        await g.emit();
        g.clock.advance(plan.at - g.clock.now() + 1000); await flush();
        assert.equal(g.sends.length, 0, "等待中的本机子会话优先，计划期间零发送");
        assert.equal(g.decision().state, "waiting");
        g.agent().localWaitingOn = 0;
        await g.emit();
        g.clock.advance(1000); await flush();
        assert.equal(g.sends.length, 1, "子会话结束且计划已到点后恢复一次");
      }
    } finally { await g.cleanup(); }
  }
});

test("R57-E5 任意5分钟内已发5次停下为续跑过于频繁；点继续清零频率并立即恢复；次数只显示不设上限", async () => {
  const f = setup({ cadence: { ...TEST_CADENCE, frequencyLimit: 5 }, random: () => 0 });
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "R57 频繁停下" });
    await userTurn(f, "u1", { kind: "completed" }, "初始用户回合", true);
    assert.equal(f.sends.length, 1);
    for (let i = 1; i <= 4; i++) {
      await autoTurn(f, `a${i}`, { kind: "completed" }, { toolCall: true });
      assert.equal(f.sends.length, i + 1, `第${i}次自动续跑后发送累计`);
    }
    assert.equal(f.goal().continuationCount, 5);
    await autoTurn(f, "a5", { kind: "completed" }, { toolCall: true });
    assert.equal(f.sends.length, 5, "5分钟内已发5次，第6条立即停下不发送");
    assert.equal(f.goal().obstruction?.reason, "too_frequent");
    assert.equal(f.decision().state, "stopped");
    assert.ok(f.decision().text.includes("续跑过于频繁"));
    assert.equal(f.goal().continuationCount, 5, "不限总次数，仅保留已续跑5次");
    await autoTurn(f, "a6", { kind: "completed" }, { toolCall: true });
    assert.equal(f.sends.length, 5, "停下后不自动再发");
    await f.engine.control({ agentId: "a", action: "resume" });
    await flush();
    assert.equal(f.sends.length, 6, "点继续立即发送一条");
    assert.equal(f.goal().obstruction, undefined);
    assert.equal(f.goal().continuationCount, 1, "用户显式恢复清零计数后仅本次已续跑1次");
    assert.equal(f.goal().recentContinuations?.length, 1, "旧频率记录已清零，仅本次");
  } finally { await f.cleanup(); }
});

// ---- 派单151追加（154终审）：自动续跑刚受理、回合尚未开始时，真实用户抢先发消息按消息身份归属 ----
test("R57-R1 抢先消息竞态：已受理自动续跑尚未开始，真实用户 UUID 抢先到达→清零已续跑计数与频率、作废自动意图并立即回到真实用户回合", async () => {
  const f = setup({ cadence: TEST_CADENCE, random: () => 0 });
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "R57 抢先真实用户消息" });
    await userTurn(f, "u1", { kind: "completed" }, "初始真实用户要求", true);
    const sentId = f.sends[0]!.messageId;
    assert.equal(f.sends.length, 1);
    assert.equal(f.goal().continuationCount, 1);
    assert.equal(f.goal().awaitingAutoTurn, true, "自动续跑已受理等待回合开始");
    assert.ok(sentId.startsWith("session-workbench:goal-continue:"));
    const realId = "9a2c1a7e-3f51-4f0e-9c77-6c151race0001";
    // 自动续跑回合还没开始：宿主已投影真实用户的新消息（UUID 与已发送续跑编号不同），这轮属于真实用户。
    f.setTimeline([{ turnId: "u-race", item: { type: "user_message", text: "等一等，先按我的新要求做", messageId: realId, clientMessageId: realId } }]);
    f.agent().status = "running";
    await f.engine.onTurnBefore({ agent: { id: "a", provider: "claude" }, turnId: "u-race" });
    await flush(10);
    const raced = f.goal();
    assert.equal(raced.continuationCount, 0, "真实用户新消息开始即清零已续跑计数");
    assert.equal(raced.recentContinuations, undefined, "频率记录一并清零");
    assert.equal(raced.failureStreak, undefined);
    assert.equal(raced.retryPlan, undefined);
    assert.equal(raced.continuationIntent, undefined, "作废刚受理自动续跑的待确认意图");
    assert.equal(raced.awaitingAutoTurn, undefined, "不再把这一轮当等待中的自动续跑");
    assert.equal(raced.autoTurn, undefined, "不得登记为自动回合进展基线");
    assert.equal(f.goal().obstruction, undefined);
    assert.equal(f.sends.length, 1, "回合开始只记事实，不额外发送");
    // 该真实用户回合正常结束（有工具进展）：按真实用户续跑一次，计数1、频率仅本次新发送。
    f.agent().status = "idle";
    f.setTimeline([
      { turnId: "u-race", item: { type: "user_message", text: "等一等，先按我的新要求做", messageId: realId, clientMessageId: realId } },
      { turnId: "u-race", item: { type: "tool_call", callId: "real-user-call" } },
      { turnId: "u-race", item: { type: "assistant_message", text: "已按新要求处理" } },
    ]);
    await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "u-race", outcome: { kind: "completed" } });
    await flush();
    const after = f.goal();
    assert.equal(after.continuationCount, 1, "真实用户轮后只重新计本次正常续跑1次");
    assert.equal(after.recentContinuations?.length, 1, "旧自动续跑频率记录被清零，仅新发送计入");
    assert.equal(f.sends.length, 2);
    assert.notEqual(f.sends[1]!.messageId, sentId, "真实用户后续的正常续跑是新的唯一编号");
    assert.equal(after.continuationIntent?.messageId, f.sends[1]!.messageId, "持久意图记录与实际发送 messageId 精确一致");
    assert.equal(after.awaitingAutoTurn, true);
    assert.equal(after.obstruction, undefined, "绝无误记停止/上限");
  } finally { await f.cleanup(); }
});

test("R57-R2 抢先消息竞态：等待重试已发出、真实用户抢先发来却再次失败→旧自动状态不吞并，失败串/计划按真实新失败从1重计", async () => {
  const f = setup({ cadence: TEST_CADENCE, random: () => 0 });
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "R57 抢先消息后真实失败" });
    await failAuto(f, "f1", { message: "socket hang up", code: "ECONNRESET" });
    const firstPlan = f.goal().retryPlan!;
    assert.equal(f.goal().failureStreak?.count, 1);
    f.clock.advance(firstPlan.at - f.clock.now()); await flush();
    assert.equal(f.sends.length, 1, "到点已发自动重试待回合开始");
    assert.equal(f.goal().continuationCount, 1);
    assert.equal(f.goal().awaitingAutoTurn, true);
    assert.equal(f.goal().failureStreak?.count, 1);
    const realId = "9a2c1a7e-3f51-4f0e-9c77-6c151race0002";
    const racedAt = f.clock.now();
    f.setTimeline([{ turnId: "u-race-fail", item: { type: "user_message", text: "真实用户抢先补充，但这一轮超时", messageId: realId, clientMessageId: realId } }]);
    f.agent().status = "running";
    await f.engine.onTurnBefore({ agent: { id: "a", provider: "claude" }, turnId: "u-race-fail" });
    await flush(10);
    assert.equal(f.goal().continuationCount, 0, "真实用户回合开始先清零自动续跑计数");
    assert.equal(f.goal().recentContinuations, undefined);
    assert.equal(f.goal().failureStreak, undefined, "旧自动失败串不得并入真实用户回合");
    assert.equal(f.goal().continuationIntent, undefined);
    assert.equal(f.goal().awaitingAutoTurn, undefined);
    assert.equal(f.sends.length, 1);
    f.agent().status = "idle";
    f.setTimeline([
      { turnId: "u-race-fail", item: { type: "user_message", text: "真实用户抢先补充，但这一轮超时", messageId: realId, clientMessageId: realId } },
      { turnId: "u-race-fail", item: { type: "assistant_message", text: "请求超时" } },
    ]);
    await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "u-race-fail", outcome: { kind: "failed", error: { message: "request timed out", code: "ETIMEDOUT" } } });
    await flush();
    const g = f.goal();
    assert.equal(g.continuationCount, 0, "失败真实用户回合没有新续跑，也不保留旧自动计数");
    assert.equal(g.recentContinuations, undefined, "旧自动频率记录不残留");
    assert.equal(g.failureStreak?.count, 1, "新真实用户回合的失败串从1起算，不叠加旧自动失败为2");
    assert.equal(g.failureStreak?.firstFailureAt, racedAt);
    assert.equal(g.retryPlan?.reason, "network_timeout");
    assert.equal(g.retryPlan?.failures, 1);
    assert.equal(g.retryPlan?.firstFailureAt, racedAt);
    assert.notEqual(g.retryPlan?.id, firstPlan.id);
    assert.equal(g.obstruction?.reason, "network_timeout");
    assert.equal(f.sends.length, 1, "失败回合本身不发送");
    assert.equal(f.decision().state, "waiting_retry");
    assert.equal(f.decision().reason, "network_timeout");
  } finally { await f.cleanup(); }
});

test("R57-R3 宿主先到 turn.before 后 send 才受理：本插件自身续跑的待受理意图不被提前清掉，post-commit 仍原子计数1并保留 autoTurn 基线", async () => {
  let releaseSend!: () => void;
  const sendGate = new Promise<void>(resolve => { releaseSend = resolve; });
  let markEntered!: () => void;
  const sendEntered = new Promise<void>(resolve => { markEntered = resolve; });
  let intercepted = 0;
  const f = setup({
    cadence: TEST_CADENCE, random: () => 0,
    beforeSendResolve: async () => { intercepted += 1; if (intercepted === 1) { markEntered(); await sendGate; } },
  });
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "R57 宿主先钩子后 send 受理" });
    const realId = "9a2c1a7e-3f51-4f0e-9c77-6c151race0003";
    f.setTimeline([
      { turnId: "u0", item: { type: "user_message", text: "真实用户初始要求", messageId: realId, clientMessageId: realId } },
      { turnId: "u0", item: { type: "assistant_message", text: "已完成" } },
    ]);
    f.agent().status = "idle";
    const initialTurn = f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "u0", outcome: { kind: "completed" } });
    await Promise.race([sendEntered, new Promise((_, reject) => setTimeout(() => reject(new Error("send not entered")), 500))]);
    await flush(10);
    assert.equal(f.sends.length, 1);
    const sent = f.sends[0]!;
    const pending = f.goal();
    assert.equal(pending.continuationCount, 0, "send Promise 尚未返回：受理后计数未提交");
    assert.equal(pending.continuationIntent?.messageId, sent.messageId);
    assert.equal(pending.continuationIntent?.sentAt, undefined);
    // 真实宿主 0.22.3 复测形态：send Promise 尚未返回，插件自身续跑的 turn.before 已先到（入站 messageId=实际发送编号）。
    f.setTimeline([{ turnId: "auto-early", item: { type: "user_message", text: "自动续跑", messageId: sent.messageId, clientMessageId: sent.messageId } }]);
    f.agent().status = "running";
    await f.engine.onTurnBefore({ agent: { id: "a", provider: "claude" }, turnId: "auto-early" });
    await flush(10);
    const during = f.goal();
    assert.equal(during.continuationCount, 0);
    assert.equal(during.continuationIntent?.messageId, sent.messageId, "ours 回合先到也不得清掉尚待 post-commit 的授权意图");
    assert.equal(during.continuationIntent?.sentAt, undefined);
    assert.equal(during.autoTurn?.turnId, "auto-early", "自动回合进展基线已记录");
    assert.equal(during.obstruction, undefined);
    releaseSend();
    await initialTurn;
    await flush(60);
    const accepted = f.goal();
    assert.equal(accepted.continuationCount, 1, "send 受理后 post-commit 仍能找到原意图并恰好递增一次");
    assert.equal(accepted.continuationIntent?.messageId, sent.messageId);
    assert.equal(typeof accepted.continuationIntent?.sentAt, "number");
    assert.equal(accepted.autoTurn?.turnId, "auto-early", "post-commit 不得擦除已到达回合的 autoTurn 基线");
    assert.notEqual(accepted.awaitingAutoTurn, true, "回合已开始，不再停留等待开始状态");
    assert.ok(!accepted.obstruction && !accepted.retryPlan);
    // 该自动回合正常结束（有工具进展）：失败串清零，正常继续下一条，计数2；无任何重复消费。
    f.agent().status = "idle";
    f.setTimeline([
      { turnId: "auto-early", item: { type: "user_message", text: "自动续跑", messageId: sent.messageId, clientMessageId: sent.messageId } },
      { turnId: "auto-early", item: { type: "tool_call", callId: "auto-early-tool" } },
      { turnId: "auto-early", item: { type: "assistant_message", text: "继续完成" } },
    ]);
    await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "auto-early", outcome: { kind: "completed" } });
    await flush();
    assert.equal(f.goal().continuationCount, 2);
    assert.equal(f.sends.length, 2);
    assert.equal(f.goal().failureStreak, undefined);
    assert.equal(f.goal().obstruction, undefined);
  } finally { releaseSend(); await f.cleanup(); }
});
