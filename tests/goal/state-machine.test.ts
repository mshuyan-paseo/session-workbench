import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi, type GoalAgentSnapshot } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, type GoalDoc } from "../../shared/goal/contracts.ts";
import { METADATA_KEY as REQUIREMENTS_METADATA_KEY } from "../../shared/contracts.ts";
import { decide, GOAL_NO_PROGRESS_LIMIT } from "../../shared/goal/runtime.ts";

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

function setup() {
  const agents = new Map<string, FakeAgent>();
  const timelines = new Map<string, Entry[]>();
  const localChildren: Array<{ agent: { status: string } }> = [];
  const sends: Array<{ agentId: string; text: string; messageId: string }> = [];
  const sendFailures = new Set<string>();
  const observers: Array<{ update(m: any): void }> = [];
  const api: GoalPaseoApi = {
    agents: {
      ref(agentId: string) {
        return {
          async refresh() { const r = agents.get(agentId); return r ? { agent: { ...r, metadata: { ...r.metadata } } } : null; },
          async send(text: string, options?: { messageId?: string }) {
            if (sendFailures.has(agentId)) throw new Error("send unavailable");
            sends.push({ agentId, text, messageId: options?.messageId ?? "" });
          },
          async setMetadata(patch: Record<string, unknown>) { const r = agents.get(agentId)!; for (const [k, v] of Object.entries(patch)) { if (v === null) delete r.metadata[k]; else r.metadata[k] = v; } },
          timeline: { async refetch() { return { entries: timelines.get(agentId) ?? [] }; } },
        };
      },
      async list(options: any) {
        if (options?.filter?.labels) return { entries: localChildren, pageInfo: { hasMore: false } };
        const entries = [...agents.values()].map(a => ({ agent: { ...a, metadata: { ...a.metadata } } }));
        return { entries, pageInfo: { hasMore: false }, subscription: { ready: Promise.resolve(), subscribe(o: any) { observers.push(o); return () => {}; }, release: async () => {} } };
      },
    },
  };
  const clock = createClock();
  const make = (sharedTx: MetadataTransactionManager, suffix: string) => new GoalEngine({
    tx: sharedTx, paseo: api, clock, nonce: () => `${suffix}${sends.length}${clock.now()}`, log: () => {},
    continuationDelayMs: 1500, resumeWindowMs: 30_000, reconcileDebounceMs: 200,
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
      return decide({ doc: parseGoalDoc(a.metadata, "a"), live: { status: a.status, nextTurnPending: a.nextTurnPending, waitingOn: a.waitingOn, localWaitingOn: a.localWaitingOn, backgroundWork: a.backgroundWork ?? null, pendingPermissions: a.pendingPermissions } }, clock.now());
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
  await f.engine.onTurnBefore({ agent: { id: "a", provider: "claude" }, turnId });
  await flush(10);
  if (opts.beforeOnly) return;
  if (opts.reqChange) {
    f.agent().metadata[REQUIREMENTS_METADATA_KEY] = { version: 1, items: [{ id: "R1", status: "done" }] };
  }
  await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId, outcome });
  await flush();
}
test("R55 续跑用尽后普通对话：显示未运行·真实原因，不因对话变绿；真实用户回合正常结束才清零恢复续跑", async () => {
  const f = setup();
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "继续目标" });
    const doc = f.goal();
    doc.continuationCount = 30;
    doc.maxContinuations = 30;
    doc.obstruction = { reason: "max_continuations", since: BASE };
    doc.lastTurn = { turnId: "t30", outcome: "completed", at: BASE };
    f.agent().metadata[GOAL_METADATA_KEY] = doc;
    // 普通对话开始：实时 running，但目标已停 → 未运行 · 续跑次数已用尽，绝不绿。
    f.agent().status = "running";
    f.setTimeline([{ turnId: "u1", item: { type: "user_message", text: "顺便聊点别的" } }]);
    await f.engine.onTurnBefore({ agent: { id: "a", provider: "claude" }, turnId: "u1" });
    assert.equal(f.goal().continuationCount, 0, "有真实用户消息即清零连续自动续跑次数");
    assert.equal(f.goal().obstruction?.reason, "max_continuations", "回合开始不解除停止原因");
    assert.equal(f.decision().state, "conversing");
    assert.equal(f.decision().text, "未运行 · 续跑次数已用尽");
    assert.notEqual(f.decision().state, "running");
    assert.equal(f.sends.length, 0);
    // 该真实用户回合正常结束：清除受阻/无进展/次数上限，重新续跑一次。
    f.agent().status = "idle";
    f.setTimeline([{ turnId: "u1", item: { type: "user_message", text: "顺便聊点别的" } }, { turnId: "u1", item: { type: "assistant_message", text: "好的" } }]);
    await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "u1", outcome: { kind: "completed" } });
    await flush();
    assert.equal(f.goal().obstruction, undefined);
    assert.equal(f.sends.length, 1);
    assert.ok(f.sends[0]!.text.startsWith("【目标模式续跑 1/30】"));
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
    { name: "普通失败", outcome: { kind: "failed", error: { message: "provider returned 500" } }, state: "blocked", reason: "turn_failed", text: "受阻 · 回合失败" },
    { name: "网络失败", outcome: { kind: "failed", error: { message: "request timed out", code: "ETIMEDOUT" } }, state: "blocked", reason: "network_timeout", text: "受阻 · 网络超时" },
    { name: "额度失败", outcome: { kind: "failed", error: { message: "insufficient quota", code: "insufficient_quota" } }, state: "blocked", reason: "quota_wait", text: "受阻 · 额度已用完" },
    { name: "再次中止", outcome: { kind: "canceled", reason: "interrupted" }, state: "stopped", reason: "user_stopped", text: "已停 · 上一回合被中止" },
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
      assert.equal(f.decision().text, c.text, c.name);
      assert.equal(f.sends.length, 0, `${c.name}: 零续跑零重试`);
      assert.equal(f.clock.pending(), 0, `${c.name}: 不挂重试/确认定时器`);
      f.clock.advance(3_600_000);
      await flush(10);
      assert.equal(f.sends.length, 0, `${c.name}: 时间流逝也不自动恢复`);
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
    doc.continuationCount = 30; doc.obstruction = { reason: "max_continuations", since: BASE }; doc.paused = true;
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
    doc.obstruction = { reason: "max_continuations", since: BASE };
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
    assert.equal(f.goal().obstruction?.reason, "max_continuations");
    assert.equal(f.goal().text, "整理后的目标");
    assert.equal(f.goal().resumeRequestedAt, undefined);
    assert.equal(f.sends.length, 0);
  } finally { await f.cleanup(); }
});

test("派单143-B 错误分类（150改）：额度/网络超时/Provider报错/进程退出/发送失败各一例；error 仅现场只读受阻、closed 不再算错", async () => {
  const cases: Array<{ name: string; run: (f: F) => Promise<void>; reason: string; text: string; persisted?: boolean }> = [
    { name: "网络超时", reason: "network_timeout", text: "受阻 · 网络超时", run: async f => { await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "failed", error: { message: "request timed out", code: "ETIMEDOUT" } } }); await flush(); } },
    { name: "Provider 报错", reason: "turn_failed", text: "受阻 · 回合失败", run: async f => { await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "failed", error: { message: "provider returned 500 internal error" } } }); await flush(); } },
    { name: "进程退出", reason: "process_exit", text: "受阻 · 进程退出", run: async f => { await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "failed", error: { message: "ACP agent exited unexpectedly (code 1)" } } }); await flush(); } },
    { name: "额度耗尽", reason: "quota_wait", text: "受阻 · 额度已用完", run: async f => { await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "failed", error: { message: "insufficient quota for model", code: "insufficient_quota" } } }); await flush(); } },
    { name: "发送失败", reason: "send_failed", text: "受阻 · 续跑发送失败", run: async f => { f.sendFailures.add("a"); await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "completed" } }); await flush(); } },
    { name: "会话报错", reason: "agent_error", text: "受阻 · 会话报错", persisted: false, run: async f => { f.agent().status = "error"; await f.restart(); await flush(); } },
  ];
  for (const c of cases) {
    const f = setup();
    try {
      await f.engine.control({ agentId: "a", action: "set", text: `错误-${c.name}` });
      await c.run(f);
      const d = f.decision();
      assert.equal(d.state, "blocked", c.name);
      assert.equal(d.reason, c.reason, c.name);
      assert.equal(d.text, c.text, c.name);
      assert.equal(d.action, "none", c.name);
      assert.equal(f.goal().continuationCount, 0, `${c.name}: 零次数消耗`);
      assert.equal(f.sends.length, 0, `${c.name}: 零续跑`);
      assert.equal(f.clock.pending(), 0, `${c.name}: 无重试/确认定时器`);
      for (const wait of [1_000, 60_000, 3_600_000]) {
        f.clock.advance(wait);
        await flush(10);
        assert.equal(f.sends.length, 0, `${c.name}: 等 ${wait}ms 也不自动重试`);
        if (c.persisted !== false) assert.equal(f.goal().obstruction?.reason, c.reason, `${c.name}: 阻碍保持`);
        else assert.equal(f.goal().obstruction, undefined, `${c.name}: 实时镜像只现算不落盘，重启后仍不生成持久阻碍`);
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
      assert.ok(f.sends[0]!.text.startsWith("【目标模式续跑 1/30】"));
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

test("派单143-B 幂等与重启：每个正常结束回合最多续跑一次；续跑发送途中重启不重发；未发出结果的意图转受阻不重发", async () => {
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
    // 确认窗口超时只转受阻，不重发。
    f.clock.advance(30_000 + 100);
    await flush();
    assert.equal(f.sends.length, 1);
    assert.equal(f.goal().obstruction?.reason, "relay_missed");
    assert.equal(f.decision().state, "blocked");
    await f.cleanup();
  } catch (e) { await f.cleanup(); throw e; }
  // 发送前写入意图后崩溃（sentAt 未落定）：重启识别 send_failed，不重发。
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
    assert.equal(g.sends.length, 0, "发送结果未落定：不重发");
    assert.equal(g.goal().obstruction?.reason, "send_failed");
    assert.equal(g.decision().state, "blocked");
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
          assert.equal(after.obstruction?.reason === "user_stopped" || after.obstruction?.reason !== undefined, true, "失败/中止必须留下阻碍或已停原因");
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
          // 实时 running 且目标已停 → 对话中不绿；否则无停止原因才绿。
          f.agent().status = "running";
          const d = f.decision();
          if (d.state === "paused") {
            assert.equal(d.reason, "user_paused", "手动暂停优先于实时 running");
          } else if (d.state === "running") {
            assert.equal(d.reason, null);
            assert.equal(f.decision().action, "none");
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
