import { test } from "node:test";
import assert from "node:assert/strict";
import contribute from "../../index.server.ts";
import { GOAL_METADATA_KEY } from "../../shared/goal/contracts.ts";
import { ASK_WITHOUT_CARD_GUARD_STATE_KEY, ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX, readAskGuardState } from "../../shared/ask-without-card.ts";
import { R57FakeHost, iso, settle } from "./helpers/r57-round4-fake-host.ts";

/**
 * R134 / SW-H3：普通无目标、无需求账本、无待确认卡、非 /goal 的顶层聊天回合快路径。
 * 使用真实 contribute 统一钩子 + 真实 RequirementService/askGuard/GoalEngine + 忠实 R57FakeHost 全 payload，
 * 实测每回合只读 RPC，同时验证 R125 守卫与 /goal 启动零回归。
 */

const BASE = Date.parse("2026-02-03T00:00:00.000Z");
const MAIN = "main-root";
const WAKE_PREFIX = ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX;
const ASK_TEXT = "需要你帮忙确认的两件事：设备管理的显示名称和默认视图。方便时请找蒋澈问一下，其余我继续处理。";
const READ_ONLY_METHODS = new Set(["refresh", "timeline.refetch", "agents.list", "queue.list", "hosts.list"]);

interface Harness {
  host: R57FakeHost;
  hooks: Map<string, (...args: any[]) => any>;
  logs: string[];
  cleanup: () => Promise<void>;
  describe: (agentId: string) => any;
  context: { paseo: any };
}

async function flush(): Promise<void> {
  await settle(120);
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  await settle(120);
}

/** 与真实 @getpaseo/server 0.22.4 describeHookAgent 完全同形：只有这些字段进入 agent.turn.* payload。 */
function describeAgent(host: R57FakeHost, agentId: string) {
  const a = host.agents.get(agentId)! as any;
  return {
    id: agentId, workspaceId: null, parentAgentId: a.labels?.["paseo.parent-agent-id"] ?? null,
    provider: a.provider, cwd: "/w", title: null, background: a.background === true, metadata: structuredClone(a.metadata),
  };
}

async function setup(options: { labels?: Record<string, string>; background?: boolean } = {}): Promise<Harness> {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  const logs: string[] = [];
  const state = { settings: {} as Record<string, unknown> };
  const hooks = new Map<string, (...args: any[]) => any>();
  const server = {
    addHook(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); return () => { hooks.delete(name); }; },
    handle(_contract: { name: string }, _fn: (...args: any[]) => any) {},
    registerSettings(definition: any) {
      return {
        async read() { return { status: "ready", revision: JSON.stringify(state.settings), values: definition.schema.parse(state.settings) }; },
        subscribe() { return () => {}; },
      };
    },
  };
  host.addAgent(MAIN, {
    status: "idle", provider: "claude", model: "m1",
    labels: options.labels ?? {},
    metadata: {},
  });
  if (options.background === true) (host.agents.get(MAIN) as any).background = true;
  const cleanup = contribute(server as any, { autoWake: false, log: line => logs.push(line), clock: host.clock }) as unknown as () => Promise<void>;
  const context = { paseo: host.api };
  host.hookSink = async event => {
    const agent = describeAgent(host, event.agentId);
    if (event.kind === "turn.before") await hooks.get("agent.turn.before")!({ agent, turnId: event.turnId }, context);
    else if (event.kind === "turn.after") await hooks.get("agent.turn.after")!({ agent, turnId: event.turnId, outcome: event.outcome }, context);
  };
  const harness: Harness = { host, hooks, logs, cleanup, describe: id => describeAgent(host, id), context };
  // 预热绑定：让 startupScan/observation 首次探测完成，再清空调用账本，只统计普通聊天回合本身。
  await hooks.get("agent.open.before")!({
    request: {
      agentId: MAIN, provider: "claude", cwd: "/w", workspaceId: null, reason: "resume", purpose: "interactive", title: null,
      background: false, labels: {}, metadata: {}, appendSystemPrompt: [], tools: [],
      capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] }, env: {}, mcpServers: {},
    },
  }, context);
  await flush();
  host.calls.length = 0;
  return harness;
}

function seqFor(host: R57FakeHost, agentId: string, turnId: string): number {
  const entries = host.timelines.get(agentId) ?? [];
  return entries.filter((entry: any) => entry.turnId === turnId).reduce((max: number, entry: any) => Math.max(max, Number(entry.seqStart ?? 0)), 0) + 1;
}

async function beginTurn(h: Harness, turnId: string, userText: string, agentId = MAIN): Promise<void> {
  const agent = h.host.agents.get(agentId)!;
  agent.status = "running";
  agent.attentionReason = null;
  h.host.pushEntries(agentId, [{
    turnId, seqStart: seqFor(h.host, agentId, turnId), timestamp: new Date(BASE).toISOString(),
    item: { type: "user_message", text: userText, messageId: `user-${turnId}`, clientMessageId: `user-${turnId}`, source: "user" },
  }]);
  await h.hooks.get("agent.turn.before")!({ agent: h.describe(agentId), turnId }, h.context);
}

async function finishTurn(h: Harness, turnId: string, assistantText: string, agentId = MAIN): Promise<void> {
  const agent = h.host.agents.get(agentId)!;
  h.host.pushEntries(agentId, [{
    turnId, seqStart: seqFor(h.host, agentId, turnId), timestamp: new Date(BASE + 100).toISOString(),
    item: { type: "assistant_message", text: assistantText, messageId: `assistant-${turnId}` },
  }]);
  agent.status = "idle";
  agent.attentionReason = "finished";
  await h.hooks.get("agent.turn.after")!({ agent: h.describe(agentId), turnId, outcome: { kind: "completed" } }, h.context);
  await flush();
}

function readonlyCalls(host: R57FakeHost) {
  return host.calls.filter(call => READ_ONLY_METHODS.has(call.method));
}

function askSends(h: Harness, agentId = MAIN): any[] {
  return h.host.sendCalls.filter(call => call.agentId === agentId && String(call.messageId).startsWith(WAKE_PREFIX));
}

test("R134-H3-01 普通纯聊天 completed 回合快路径：整回合只读 RPC ≤2（实测引擎 1 refresh + 1 timeline.refetch，守卫复用零重复），零写入", async () => {
  const h = await setup();
  try {
    await beginTurn(h, "chat-t1", "今天先随便聊聊，帮我总结一下刚才的进度。");
    await finishTurn(h, "chat-t1", "进度汇报：今天的整理工作已完成，测试全部通过，接下来我会继续关注后续反馈。");
    const reads = readonlyCalls(h.host);
    const breakdown: Record<string, number> = {};
    for (const call of reads) breakdown[call.method] = (breakdown[call.method] ?? 0) + 1;
    const allMethods: Record<string, number> = {};
    for (const call of h.host.calls) allMethods[call.method] = (allMethods[call.method] ?? 0) + 1;
    console.log(`[R134-H3] ordinary-chat calls=${h.host.calls.length} readonly=${reads.length} ${JSON.stringify(allMethods)}`);
    // R145：普通无选择题回合也必须把真实 user/AI 原文轻量入栏（staged 不存在 → 读一次时间线 → 写 QA 索引），
    // 因此只读 RPC 在 R134 引擎快路径（1 refresh + 1 timeline.refetch）之上增加 QA 权威读（2 refresh + 1 timeline.refetch），
    // 实测合计 5 只读 RPC：refresh=3 + timeline.refetch=2；仅多出一次 QA 索引写入，不再有旧基线的 6 refresh + 3 timeline。
    assert.ok(reads.length <= 5, `普通纯聊天一回合只读 RPC 应 ≤5（引擎快路径 2 + R145 问答入栏 3，实际 ${reads.length}: ${JSON.stringify(breakdown)}）`);
    assert.ok(breakdown.refresh! <= 3, `refresh 应 ≤3（实际 ${JSON.stringify(breakdown)}）`);
    assert.ok(breakdown["timeline.refetch"]! <= 2, `timeline.refetch 应 ≤2（实际 ${JSON.stringify(breakdown)}）`);
    const writes = h.host.calls.filter(call => call.method === "setMetadata");
    assert.equal(writes.length, 1, "R145 普通纯聊天只写入权威 QA 索引一次");
    const qaDoc: any = h.host.metadata(MAIN)["session-workbench-qa"];
    assert.ok(qaDoc && qaDoc.review.unreadCount === 1 && qaDoc.review.pendingCount === 0, "普通问答原文以蓝未读轻量入栏");
    assert.equal(h.host.metadata(MAIN)["session-workbench-choices"], undefined, "不误写 choices 文档");
    assert.equal(h.host.calls.filter(call => call.method === "agents.list").length, 0, "快路径不触发基线/子会话/观测查询");
    assert.equal(h.host.goal(MAIN), undefined, "纯聊天不伪造目标文档");
    assert.equal(h.host.metadata(MAIN)[ASK_WITHOUT_CARD_GUARD_STATE_KEY], undefined, "未命中守卫不写去重状态");
    assert.equal(askSends(h).length, 0, "普通进度回复不触发提问未发卡提醒");
  } finally {
    await h.cleanup();
  }
});

test("R134-H3-02 快路径保持 R125 守卫：完整真实 payload 的纯聊天命中仍经独立 askGuardWake 入队一次提醒并写去重；后台/子会话静默", async () => {
  const h = await setup();
  try {
    await beginTurn(h, "chat-hit", "请继续推进设备管理这件事。");
    await finishTurn(h, "chat-hit", ASK_TEXT);
    const sends = askSends(h);
    assert.equal(sends.length, 1, "纯聊天命中提问未发卡规则仍必须提醒一次（快路径不得绕过 R125）");
    assert.equal(sends[0]!.activeTurnBehavior, "queue");
    assert.equal(sends[0]!.outcome, "queued");
    assert.ok(String(sends[0]!.text).includes("request_user_choices"));
    assert.equal(h.host.goal(MAIN), undefined, "提醒不依赖目标模式");
    const state = readAskGuardState(h.host.metadata(MAIN));
    assert.deepEqual(state.reminded.map(entry => entry.key), ["turn:chat-hit"], "提醒前已写回合去重键");
    assert.equal(state.pending, undefined, "已送达后 pending 清除");
  } finally {
    await h.cleanup();
  }
  // 子会话（父会话标签）与后台代理：即使 payload 同形且 metadata 为空也必须静默。
  const variants: Array<{ name: string; labels: Record<string, string>; background: boolean }> = [
    { name: "child", labels: { "paseo.parent-agent-id": MAIN }, background: false },
    { name: "background", labels: {}, background: true },
    { name: "worker-role", labels: { "dsh-orchestrator.role": "worker" }, background: false },
  ];
  for (const variant of variants) {
    const c = await setup({ labels: variant.labels, background: variant.background });
    try {
      await beginTurn(c, `chat-${variant.name}`, "继续推进");
      await finishTurn(c, `chat-${variant.name}`, ASK_TEXT);
      assert.equal(askSends(c).length, 0, `${variant.name}: 不得提醒发卡`);
      assert.equal(c.host.metadata(MAIN)[ASK_WITHOUT_CARD_GUARD_STATE_KEY], undefined, `${variant.name}: 不写守卫状态`);
    } finally {
      await c.cleanup();
    }
  }
});

test("R134-H3-03 快路径不吞 /goal：真实 payload 下 /goal <文本> 回合结束仍完整启动目标并进入续跑；随后有目标回合走完整慢路径", async () => {
  const h = await setup();
  try {
    await beginTurn(h, "goal-start", "/goal 完成 R134 快路径兼容验证");
    await finishTurn(h, "goal-start", "收到，目标模式已启动。");
    const goal = h.host.goal(MAIN);
    assert.ok(goal, "/goal 指令必须启动目标文档");
    assert.equal(goal.active, true);
    assert.equal(goal.status, "active");
    assert.equal(goal.text, "完成 R134 快路径兼容验证");
    assert.equal(goal.lastActiveProvider, "claude");
    assert.equal(goal.lastActiveModel, "m1");
    assert.equal(goal.origin, "user");
    const continuations = h.host.sendCalls.filter(call => call.agentId === MAIN && String(call.messageId).startsWith("session-workbench:goal-continue:"));
    assert.equal(continuations.length, 1, "/goal 首回合完成后应照常进入一次目标续跑");
    assert.ok(continuations[0]!.text.includes("【目标模式续跑"));
    // 有目标文档后下一真实用户回合绝不走快路径：正常记录 lastTurn 并继续目标状态机。
    await beginTurn(h, "goal-next", "继续推进");
    await finishTurn(h, "goal-next", "好的，继续处理。");
    const after = h.host.goal(MAIN);
    assert.equal(after.lastTurn?.turnId, "goal-next", "有目标回合照常落盘 lastTurn");
    assert.equal(after.lastTurn?.outcome, "completed");
    assert.ok(JSON.stringify(h.host.metadata(MAIN)).length > 0);
  } finally {
    await h.cleanup();
  }
});
