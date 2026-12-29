import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, goalVisible, type GoalDoc } from "../../shared/goal/contracts.ts";
import { withPages } from "./helpers/timeline-pages.ts";

/**
 * 派单 73-A 根治回归（先红后绿）：
 * 缺陷 A：真实 Paseo 仅在进程打开时触发一次 agent.open.before；中途激活目标
 * （/goal、面板、Command Center 或 session_goal_start）后，同会话生命周期内必须能
 * 用同一批工具实例更新/关闭目标——交互式根会话无目标时也始终注入全部 4 个目标工具，
 * 无生效目标时 update/complete/cancel 确定性拒绝（fail-closed 零写入，绝不覆盖历史文档）；
 * 四条结构化消息自包含退出契约（session_goal_complete / session_goal_update /
 * <!-- GOAL_COMPLETE --> / session_goal_cancel / <!-- GOAL_CANCELLED -->），零裸 /goal。
 * 缺陷 B：真实 ACP/DSH 把上一条消息的 messageId 包装为下一轮 turnId（acp:<messageId>），
 * 续跑 messageId 的 ref 改为定长短格式 r{revision}-c{序号}-{turnId sha256 前 8 位}，
 * 5 轮回环断言 messageId ≤120、lastContinuedTurnId ≤128、绝不二次嵌套、turnId 防重仍有效。
 * 假宿主契约与 engine.test.ts 同源（refresh 权威新鲜读、send messageId 判重、可注入时钟）。
 */

const BASE = Date.parse("2026-01-01T00:00:00Z");
const BARE_GOAL = /\/goal\b/i;
const ALL_GOAL_TOOLS = ["session_goal_cancel", "session_goal_complete", "session_goal_start", "session_goal_update"];
const UUID = "1438a8aa-bf6f-4a76-a731-3d5d2ba858e1";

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
  labels?: Record<string, string>;
  background?: boolean;
  backgroundWork?: { count: number };
  nextTurnPending?: boolean;
  waitingOn?: number;
  localWaitingOn?: number;
}

type FakeItem = { type: string; text?: string; messageId?: string; clientMessageId?: string; callId?: string; name?: string };
type FakeEntry = { turnId: string | null; item: FakeItem };

function createFakePaseo() {
  const agents = new Map<string, FakeAgent>();
  const timelines = new Map<string, FakeEntry[]>();
  const children: Array<{ agent: { status: string } }> = [];
  const sends: Array<{ agentId: string; text: string; messageId: string; activeTurnBehavior: string }> = [];
  // Paseo 0.22.0 send dedup contract: persistent receipt Map<messageId, text>.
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
      async list() { return { entries: children, pageInfo: { hasMore: false } }; },
    },
  };
  return {
    api, agents, timelines, children, sends, receipts,
    seed(agentId: string, patch: Partial<FakeAgent> = {}) {
      agents.set(agentId, { provider: "claude", model: "m1", status: "idle", metadata: {}, ...patch });
    },
    goal(agentId: string): GoalDoc | null { return parseGoalDoc(agents.get(agentId)?.metadata, agentId); },
    setTimeline(agentId: string, entries: FakeEntry[]) { timelines.set(agentId, entries); },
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
  const openRequest = (agentId: string, provider: string, overrides: Record<string, unknown> = {}) => ({
    agentId, provider, cwd: "/w", workspaceId: "ws", reason: "resume", purpose: "interactive", title: null,
    background: false, labels: {}, metadata: { ...(fake.agents.get(agentId)?.metadata ?? {}) },
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
    appendSystemPrompt: [] as string[], tools: [] as any[], env: {}, mcpServers: {},
    ...overrides,
  }) as any;
  const context = (agentId: string, patch: Record<string, unknown> = {}) => ({
    agent: { id: agentId, parentAgentId: null, background: false, ...patch },
    paseo: fake.api, notifications: {}, signal: new AbortController().signal,
  }) as any;
  const turnAfter = (agentId: string, provider: string, turnId: string, outcome: { kind: string }, assistantText = "普通回复") => {
    fake.setTimeline(agentId, [
      { turnId, item: { type: "user_message", text: "继续" } },
      { turnId, item: { type: "assistant_message", text: assistantText } },
    ]);
    return engine.onTurnAfter({ agent: { id: agentId, provider }, turnId, outcome });
  };
  return { ...fake, engine, clock, logs, tx, openRequest, context, turnAfter };
}

const flush = async (rounds = 12) => {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
};

/** 真实用户消息形状（样本 logs-self-400.json：客户端 UUID，messageId=clientMessageId）。 */
const realUserTurn = (text = "帮我把这个任务一直做到全部验证通过为止"): FakeEntry[] => [
  { turnId: "t1", item: { type: "user_message", text, messageId: UUID, clientMessageId: UUID } },
];

const toolNamed = (injected: any, name: string) => {
  const tool = injected.tools.find((t: any) => t.name === name);
  assert.ok(tool, `必须注入 ${name}`);
  return tool!;
};

// ---- 缺陷 A：中途激活目标的可更新/可关闭契约 ----

test("中途激活契约：无目标根会话单次 open.before 拿到全部 4 个目标工具（派单 73-A）", async () => {
  const f = setup();
  f.seed("a");
  // 真实宿主仅在进程打开时触发一次 open.before：此时尚无目标。
  const injected = f.engine.onOpenBefore(f.openRequest("a", "claude"))!;
  assert.ok(injected, "无目标的交互式根会话也要注入");
  assert.deepEqual(injected.tools.map((t: any) => t.name).sort(), ALL_GOAL_TOOLS);
  const prompt = injected.appendSystemPrompt!.join("\n");
  assert.ok(prompt.includes("session_goal_start"));
  assert.ok(prompt.includes("session_goal_update"), "无目标提示也要告知启动后的管理工具");
  assert.ok(prompt.includes("session_goal_complete"));
  assert.ok(prompt.includes("session_goal_cancel"));
  assert.ok(prompt.includes("<!-- GOAL_COMPLETE -->"));
  assert.ok(!prompt.includes("最高权威"), "无目标时不注入完整目标权威规则");
  assert.ok(!BARE_GOAL.test(prompt), "零裸 /goal");
  // 子会话/后台/非交互仍 0 注入。
  assert.equal(f.engine.onOpenBefore(f.openRequest("a", "claude", { labels: { "paseo.parent-agent-id": "root" } })), undefined);
  assert.equal(f.engine.onOpenBefore(f.openRequest("a", "claude", { background: true })), undefined);
  assert.equal(f.engine.onOpenBefore(f.openRequest("a", "claude", { purpose: "history" })), undefined);
});

test("无生效目标：update/complete/cancel 确定性拒绝零写入；历史文档绝不覆盖（派单 73-A）", async () => {
  const f = setup();
  f.seed("a");
  const injected = f.engine.onOpenBefore(f.openRequest("a", "claude"))!;
  const update = toolNamed(injected, "session_goal_update");
  const complete = toolNamed(injected, "session_goal_complete");
  const cancel = toolNamed(injected, "session_goal_cancel");
  const rejectedUpdate = await update.execute({ text: "篡改", changeNote: "无目标" }, f.context("a")) as any;
  assert.equal(rejectedUpdate.isError, true);
  assert.equal(rejectedUpdate.structuredContent.ok, false);
  assert.ok(String(rejectedUpdate.structuredContent.reason).includes("没有生效目标"));
  for (const tool of [complete, cancel]) {
    const rejected = await tool.execute({}, f.context("a")) as any;
    assert.equal(rejected.isError, true);
    assert.equal(rejected.structuredContent.ok, false);
    assert.equal(rejected.structuredContent.reason, "本会话当前没有生效目标，无需关闭");
  }
  assert.equal(f.goal("a"), null, "绝不写入");
  assert.equal(f.agents.get("a")!.metadata[GOAL_METADATA_KEY], undefined, "零写入");
  assert.equal(f.sends.length, 0);

  // 已有历史（completed）文档：同样拒绝，且文档逐字段不被覆盖。
  const f2 = setup();
  f2.seed("b");
  await f2.engine.control({ agentId: "b", action: "set", text: "历史目标" });
  await f2.engine.control({ agentId: "b", action: "complete" });
  const before = JSON.stringify(f2.agents.get("b")!.metadata[GOAL_METADATA_KEY]);
  const injected2 = f2.engine.onOpenBefore(f2.openRequest("b", "claude"))!;
  assert.deepEqual(injected2.tools.map((t: any) => t.name).sort(), ALL_GOAL_TOOLS, "历史文档不生效也注入全部 4 工具");
  const rejected2Update = await toolNamed(injected2, "session_goal_update").execute({ text: "篡改", changeNote: "历史" }, f2.context("b")) as any;
  assert.equal(rejected2Update.isError, true);
  for (const name of ["session_goal_complete", "session_goal_cancel"]) {
    const rejected = await toolNamed(injected2, name).execute({}, f2.context("b")) as any;
    assert.equal(rejected.isError, true);
    assert.equal(rejected.structuredContent.reason, "本会话当前没有生效目标，无需关闭");
  }
  assert.equal(JSON.stringify(f2.agents.get("b")!.metadata[GOAL_METADATA_KEY]), before, "历史文档绝不覆盖");
});

test("closeVerified 边界：子会话/后台会话调用 complete/cancel 拒绝零写入（派单 73-A）", async () => {
  const f = setup();
  f.seed("root");
  await f.engine.control({ agentId: "root", action: "set", text: "根目标" });
  f.seed("child", { labels: { "paseo.parent-agent-id": "root" } });
  f.seed("bg", { background: true });
  const injected = f.engine.onOpenBefore(f.openRequest("root", "claude"))!;
  const complete = toolNamed(injected, "session_goal_complete");
  const cancel = toolNamed(injected, "session_goal_cancel");
  const byParent = await complete.execute({}, f.context("child", { parentAgentId: "root" })) as any;
  assert.equal(byParent.isError, true);
  const byLabel = await cancel.execute({}, f.context("child")) as any;
  assert.equal(byLabel.isError, true);
  const byBackground = await complete.execute({}, f.context("bg", { background: true })) as any;
  assert.equal(byBackground.isError, true);
  assert.equal(f.goal("root")!.text, "根目标", "根目标不受影响");
  assert.equal(f.goal("root")!.active, true);
  assert.equal(f.goal("child"), null);
  assert.equal(f.goal("bg"), null);
});

test("忠实单次 open.before 生命周期：中途 start → 续跑自包含 → 同一工具实例 update/complete → 后续 0 续跑（派单 73-A）", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", realUserTurn());
  // 全会话生命周期只调用这一次 open.before（真实宿主契约）。
  const injected = f.engine.onOpenBefore(f.openRequest("a", "claude"))!;
  const startTool = toolNamed(injected, "session_goal_start");
  const updateTool = toolNamed(injected, "session_goal_update");
  const completeTool = toolNamed(injected, "session_goal_complete");
  const started = await startTool.execute({ text: "中途目标全文", rationale: "用户要求持续做到全部验证通过" }, f.context("a")) as any;
  assert.equal(started.isError, undefined);
  assert.equal(started.structuredContent.ok, true);
  const startMessage = String(started.structuredContent.message);
  assert.ok(startMessage.includes("session_goal_update"), "start 成功返回必须告知更新工具");
  assert.ok(startMessage.includes("session_goal_complete"), "start 成功返回必须告知完成工具");
  assert.ok(startMessage.includes("<!-- GOAL_COMPLETE -->"), "start 成功返回必须告知完成标记");
  // 回合结束 → reconcile 续跑消息自包含退出契约。
  f.setTimeline("a", [...realUserTurn(), { turnId: "t1", item: { type: "assistant_message", text: "好的，开始执行" } }]);
  await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "completed" } });
  await flush();
  assert.equal(f.sends.length, 1, "reconcile 照常续跑");
  const continuation = f.sends[0]!.text;
  assert.ok(continuation.includes("中途目标全文"));
  assert.ok(continuation.includes("session_goal_complete"), "续跑消息必须自包含完成工具指引");
  assert.ok(continuation.includes("session_goal_update"), "续跑消息必须自包含更新工具指引");
  assert.ok(continuation.includes("<!-- GOAL_COMPLETE -->"), "续跑消息必须自包含完成标记");
  assert.ok(!BARE_GOAL.test(continuation), "零裸 /goal");
  // 不再重新调用 open.before：直接在同一工具实例上更新并关闭。
  const updated = await updateTool.execute({ text: "中途目标全文；补充：完成后导出 PDF", changeNote: "用户新增导出要求" }, f.context("a")) as any;
  assert.equal(updated.isError, undefined);
  assert.equal(updated.structuredContent.ok, true);
  assert.equal(f.goal("a")!.revision, 2);
  assert.equal(f.goal("a")!.text, "中途目标全文；补充：完成后导出 PDF");
  const completed = await completeTool.execute({}, f.context("a")) as any;
  assert.equal(completed.isError, undefined);
  assert.equal(completed.structuredContent.ok, true);
  assert.equal(f.goal("a")!.status, "completed");
  assert.equal("loop" in f.goal("a")!, false, "关闭后新文档无旧 loop 结论");
  assert.equal(f.goal("a")!.continuationIntent, undefined, "关闭必须清空续跑意图");
  assert.equal(f.goal("a")!.paused, undefined, "关闭必须清空暂停事实");
  assert.equal(goalVisible(f.goal("a")), false);
  assert.equal(f.clock.pending(), 0, "关闭必须取消全部定时器");
  f.clock.advance(600_000);
  await flush();
  assert.equal(f.sends.length, 1, "关闭后 0 续跑");
  await f.turnAfter("a", "claude", "t2", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1, "关闭后新回合也不续跑");
});

test("capabilities.tools=false：凭续跑消息的 <!-- GOAL_COMPLETE --> 标记关闭目标（派单 73-A）", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "标记目标" });
  const noTools = f.engine.onOpenBefore(f.openRequest("a", "claude", { capabilities: { tools: false, disabledTools: [], appendSystemPrompt: true, mcpServers: false } }))!;
  assert.equal(noTools.tools.length, 0, "tools=false 不附工具");
  assert.ok(noTools.appendSystemPrompt!.join("\n").includes("<!-- GOAL_COMPLETE -->"), "规则仍含标记回退");
  await f.turnAfter("a", "claude", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1);
  assert.ok(f.sends[0]!.text.includes("<!-- GOAL_COMPLETE -->"), "续跑消息必须自包含完成标记指引");
  assert.ok(f.sends[0]!.text.includes("session_goal_complete"), "续跑消息必须自包含完成工具指引");
  // AI 按消息指引输出标记 → 无工具也能关闭。
  await f.turnAfter("a", "claude", "t2", { kind: "completed" }, "全部工作完成 <!-- GOAL_COMPLETE -->");
  await flush();
  assert.equal(f.goal("a")!.status, "completed");
  assert.equal(goalVisible(f.goal("a")), false);
  f.clock.advance(600_000);
  await flush();
  assert.equal(f.sends.length, 1, "标记关闭后不再续跑");
});

// ---- 缺陷 B：真实 ACP 回环定长续跑 messageId ----

test("真实 ACP 回环：5 轮续跑 messageId 定长 ≤120、无二次嵌套、lastContinuedTurnId ≤128、防重仍有效（派单 73-A）", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "回环目标" });
  // 第 1 轮：真实用户回合结束触发首次续跑。
  f.setTimeline("a", [
    ...realUserTurn("把这个任务持续做到完成"),
    { turnId: "t1", item: { type: "assistant_message", text: "好的" } },
  ]);
  await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "completed" } });
  await flush();
  assert.equal(f.sends.length, 1);
  let turnId = "t1";
  for (let round = 1; round <= 5; round += 1) {
    const send = f.sends[round - 1]!;
    assert.ok(send.messageId.length <= 120, `第 ${round} 轮 messageId 必须 ≤120，实际 ${send.messageId.length}`);
    assert.equal(send.messageId.split("session-workbench:goal-continue").length, 2, "前缀只出现一次，绝不二次嵌套");
    assert.ok(!send.messageId.includes("acp:"), "绝不拼接 ACP 包装后的 turnId");
    const turnHash8 = createHash("sha256").update(turnId).digest("hex").slice(0, 8);
    assert.equal(send.messageId, `session-workbench:goal-continue:a:r1-c${round}-${turnHash8}:n${round}`);
    const goal = f.goal("a")!;
    assert.equal(goal.continuationCount, round);
    assert.equal(goal.lastContinuedTurnId, turnId, "防重记录仍保存原始 turnId");
    assert.ok((goal.lastContinuedTurnId ?? "").length <= 128, `第 ${round} 轮 lastContinuedTurnId 必须 ≤128`);
    if (round === 5) break;
    // 真实 Paseo ACP/DSH：上一条消息的 messageId 包装为 acp:<messageId> 作为下一轮 turnId。
    turnId = `acp:${send.messageId}`;
    f.setTimeline("a", [
      { turnId, item: { type: "user_message", text: send.text, messageId: send.messageId, clientMessageId: send.messageId } },
      // 派单 143-B：自动续跑回合有真实工具调用才算有进展（连续 3 次无进展会转已停·没有新进展）。
      { turnId, item: { type: "tool_call", callId: `call-${round}` } },
      { turnId, item: { type: "assistant_message", text: "继续执行" } },
    ]);
    await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId, outcome: { kind: "completed" } });
    await flush();
    assert.equal(f.sends.length, round + 1);
  }
  // 同一 turnId 重复触发仍被防重拦截。
  await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId, outcome: { kind: "completed" } });
  await flush();
  assert.equal(f.sends.length, 5, "同一 turnId 绝不续跑两次");
  assert.equal(f.goal("a")!.continuationCount, 5);
});
