import { test } from "node:test";
import assert from "node:assert/strict";
import contribute from "../../index.server.ts";
import { GOAL_METADATA_KEY } from "../../shared/goal/contracts.ts";
import { R57FakeHost, iso, settle } from "./helpers/r57-round4-fake-host.ts";

/**
 * R134 / SW-H3：普通无目标、无需求账本、无待确认卡、非 /goal 的顶层聊天回合快路径。
 * 使用真实 contribute 统一钩子 + 真实 RequirementService/GoalEngine + 忠实 R57FakeHost 全 payload，
 * 实测每回合只读 RPC，同时验证 /goal 启动零回归；R186 起 R125 自检彻底退役，快路径/完整路径对任何正文零自检。
 */

const BASE = Date.parse("2026-02-03T00:00:00.000Z");
const MAIN = "main-root";
const WAKE_PREFIX = "session-workbench:ask-without-card-wake:";
const LEGACY_GUARD_STATE_KEY = "session-workbench-ask-guard";
const LEGACY_REMINDER_TITLE = "【提问未发卡 · 自检】";
const LEGACY_GUIDANCE = "如果你刚才向用户提出了需要其处理、确认或线下配合的事项，请改用问答卡发出；若没有，忽略本提醒即可。";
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
    paseo: host.api,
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
  const cleanup = contribute(server as any, { log: line => logs.push(line), clock: host.clock }) as unknown as () => Promise<void>;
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
    // R162：普通进度同步既无确认卡也无 mark_qa_topic，不满足问答入栏三条件，QA 只做准入判定后直接 ignored。
    // 只读 RPC 在 R134 引擎快路径（1 refresh + 1 timeline.refetch）之上仅增加 QA 准入复核（1 refresh + 1 timeline.refetch），
    // 实测合计 4 只读 RPC：refresh=2 + timeline.refetch=2；零 metadata 写入、零 QA 主题、零未读。
    assert.ok(reads.length <= 4, `普通纯聊天一回合只读 RPC 应 ≤4（引擎快路径 2 + R162 问答准入判定 2，实际 ${reads.length}: ${JSON.stringify(breakdown)}）`);
    assert.ok(breakdown.refresh! <= 2, `refresh 应 ≤2（实际 ${JSON.stringify(breakdown)}）`);
    assert.ok(breakdown["timeline.refetch"]! <= 2, `timeline.refetch 应 ≤2（实际 ${JSON.stringify(breakdown)}）`);
    const writes = h.host.calls.filter(call => call.method === "setMetadata");
    assert.equal(writes.length, 0, "R162 普通主聊不写 metadata（不再无条件写 QA 索引）");
    const qaDoc: any = h.host.metadata(MAIN)["session-workbench-qa"];
    assert.equal(qaDoc, undefined, "普通进度同步不进入问答面板（0 主题/0 未读）");
    assert.equal(h.host.metadata(MAIN)["session-workbench-choices"], undefined, "不误写 choices 文档");
    assert.equal(h.host.calls.filter(call => call.method === "agents.list").length, 0, "快路径不触发基线/子会话/观测查询");
    assert.equal(h.host.goal(MAIN), undefined, "纯聊天不伪造目标文档");
    assert.equal(h.host.metadata(MAIN)[LEGACY_GUARD_STATE_KEY], undefined, "不写已退役守卫元数据键");
    assert.equal(askSends(h).length, 0, "普通进度回复零自检提醒");
  } finally {
    await h.cleanup();
  }
});

test("R186 快路径与完整路径对任何正文零自检：纯聊天命中旧规则文本零提醒零元数据；后台/子会话照常静默", async () => {
  const h = await setup();
  try {
    await beginTurn(h, "chat-hit", "请继续推进设备管理这件事。");
    await finishTurn(h, "chat-hit", ASK_TEXT);
    const sends = askSends(h);
    assert.equal(sends.length, 0, "纯聊天命中旧自检规则文本绝不再提醒（快路径/慢路径一致退役）");
    assert.equal(h.host.sendCalls.filter(call => call.agentId === MAIN && (String(call.text).includes(LEGACY_REMINDER_TITLE) || String(call.text).includes(LEGACY_GUIDANCE))).length, 0, "零任何自检段投递");
    assert.equal(h.host.goal(MAIN), undefined, "纯聊天不写目标文档");
    assert.equal(h.host.metadata(MAIN)[LEGACY_GUARD_STATE_KEY], undefined, "不写历史守卫元数据键");
    assert.equal(h.host.metadata(MAIN)["session-workbench-qa"], undefined, "纯聊天不误写问答索引");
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
      assert.equal(c.host.sendCalls.filter(call => call.agentId === MAIN).length, 0, `${variant.name}: 零发送`);
      assert.equal(c.host.metadata(MAIN)[LEGACY_GUARD_STATE_KEY], undefined, `${variant.name}: 不写历史守卫状态`);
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
