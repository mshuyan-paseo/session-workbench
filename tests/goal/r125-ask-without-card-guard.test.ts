import { test } from "node:test";
import assert from "node:assert/strict";
import contribute from "../../index.server.ts";
import { CHOICES_METADATA_KEY, listActiveChoiceCardIds } from "../../shared/choices.ts";
import {
  ASK_WITHOUT_CARD_GUARD_STATE_KEY,
  ASK_WITHOUT_CARD_WAKE_ACTION,
  ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX,
} from "../../shared/ask-without-card.ts";
import { R57FakeHost, settle } from "./helpers/r57-round4-fake-host.ts";

/**
 * R125：提问未发卡守卫（顶层交互式会话回合结束 → 最后一条助手消息命中请求用户规则，
 * 且本回合未新建卡片、当前也无活跃卡片 → 复用需求守卫唤醒通道注入一次提醒）。
 * 旧基线 1d9ef3f 无本守卫与设置，整文件红。
 */

const MAIN = "main-root";
const WAKE_PREFIX = "session-workbench:ask-without-card-wake:";
const GUIDANCE = "如果你刚才向用户提出了需要其处理、确认或线下配合的事项，请改用问答卡发出；若没有，忽略本提醒即可。";
const ASK_TEXT = "需要你帮忙确认的两件事：设备管理的显示名称和默认视图。方便时请找蒋澈问一下，其余我继续处理。";

function makeCard(cardId: string, overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    cardId,
    inputKey: `key-${cardId}`,
    title: "请确认是否继续",
    mode: "single",
    allowNote: true,
    groups: [],
    items: [{ id: "done", label: "我已完成，请继续", recommended: true, defaultChecked: true }],
    actions: [
      { id: "confirm", label: "确认并继续", kind: "primary", submitsSelections: true },
      { id: "defer", label: "暂不处理", kind: "secondary", submitsSelections: false },
    ],
    createdAt: now - 60_000,
    expiresAt: now + 3_600_000,
    submission: null,
    resolved: null,
    ...overrides,
  };
}

function seedChoices(host: R57FakeHost, agentId: string, cards: Record<string, unknown>) {
  const maxSeq = Object.keys(cards).reduce((max, id) => Math.max(max, Number(/^c-(\d+)$/.exec(id)?.[1] ?? 0)), 0);
  host.metadata(agentId)[CHOICES_METADATA_KEY] = {
    version: 1, agentId, nextSeq: maxSeq + 1, archivedAt: null, updatedAt: Date.now(), cards,
  };
}

async function flush(): Promise<void> {
  await settle(120);
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  await settle(120);
}

interface HarnessOptions {
  settings?: Record<string, unknown>;
}

interface Harness {
  host: R57FakeHost;
  hooks: Map<string, (...args: any[]) => any>;
  state: { settings: Record<string, unknown>; definition: any };
  cleanup: () => Promise<void>;
  context: { paseo: any };
  describe: (agentId: string) => any;
  restart: () => Promise<void>;
  openTools: (agentId?: string) => Promise<any[]>;
}

function attachServer(host: R57FakeHost, state: { settings: Record<string, unknown>; definition: any }): { hooks: Map<string, (...args: any[]) => any>; cleanup: () => Promise<void> } {
  const hooks = new Map<string, (...args: any[]) => any>();
  const server = {
    addHook(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); return () => { hooks.delete(name); }; },
    handle(_contract: { name: string }, _fn: (...args: any[]) => any) { /* RPC 不在本文件验收面 */ },
    registerSettings(definition: any) {
      state.definition = definition;
      return {
        async read() {
          const values = definition.schema.parse(state.settings);
          return { status: "ready", revision: JSON.stringify(values), values };
        },
        subscribe() { return () => {}; },
      };
    },
  };
  const cleanup = contribute(server as any, { autoWake: false, log: () => {} });
  return { hooks, cleanup: cleanup as () => Promise<void> };
}

async function setup(options: HarnessOptions & { host?: R57FakeHost } = {}): Promise<Harness> {
  const host = options.host ?? new R57FakeHost({ start: Date.now() });
  const state = { settings: { ...(options.settings ?? {}) }, definition: null as any };
  let attached = attachServer(host, state);
  const context = { paseo: host.api };
  const describe = (agentId: string) => {
    const a = host.agents.get(agentId)! as any;
    return {
      id: agentId, workspaceId: null, parentAgentId: a.labels?.["paseo.parent-agent-id"] ?? null,
      provider: a.provider, cwd: "/w", title: null, background: a.background === true, metadata: structuredClone(a.metadata),
    };
  };
  host.hookSink = async event => {
    const agent = describe(event.agentId);
    if (event.kind === "turn.before") await attached.hooks.get("agent.turn.before")!({ agent, turnId: event.turnId }, context);
    else await attached.hooks.get("agent.turn.after")!({ agent, turnId: event.turnId, outcome: event.outcome }, context);
  };
  const harness: Harness = {
    host, get hooks() { return attached.hooks; }, state, context, describe,
    cleanup: () => attached.cleanup(),
    async restart() {
      await attached.cleanup();
      attached = attachServer(host, state);
    },
    async openTools(agentId = MAIN) {
      const request = {
        agentId, provider: "claude", cwd: "/w", workspaceId: null, reason: "resume", purpose: "interactive", title: null,
        background: false, labels: {}, metadata: structuredClone(host.metadata(agentId)), appendSystemPrompt: [], tools: [],
        capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] }, env: {}, mcpServers: {},
      };
      const opened = await attached.hooks.get("agent.open.before")!({ request }, context);
      return (opened?.tools ?? []) as any[];
    },
  };
  return harness;
}

function seqFor(host: R57FakeHost, agentId: string, turnId: string): number {
  const entries = host.timelines.get(agentId) ?? [];
  return entries.filter((entry: any) => entry.turnId === turnId).reduce((max: number, entry: any) => Math.max(max, Number(entry.seqStart ?? 0)), 0) + 1;
}

async function beginTurn(h: Harness, turnId: string | null, options: { agentId?: string; userText?: string; userMessageId?: string } = {}): Promise<void> {
  const agentId = options.agentId ?? MAIN;
  const agent = h.host.agents.get(agentId)!;
  agent.status = "running";
  agent.attentionReason = null;
  if (turnId !== null) {
    const userMessageId = options.userMessageId ?? `user-${turnId}`;
    h.host.pushEntries(agentId, [{
      turnId, seqStart: seqFor(h.host, agentId, turnId), timestamp: new Date().toISOString(),
      item: { type: "user_message", text: options.userText ?? "继续推进", messageId: userMessageId, clientMessageId: userMessageId, source: "user" },
    }]);
  }
  await h.hooks.get("agent.turn.before")!({ agent: h.describe(agentId), turnId }, h.context);
}

async function finishTurn(h: Harness, turnId: string | null, assistantText: string, options: { agentId?: string; outcome?: any; assistantMessageId?: string } = {}): Promise<void> {
  const agentId = options.agentId ?? MAIN;
  const agent = h.host.agents.get(agentId)!;
  const outcome = options.outcome ?? { kind: "completed" };
  if (turnId !== null) {
    h.host.pushEntries(agentId, [{
      turnId, seqStart: seqFor(h.host, agentId, turnId), timestamp: new Date().toISOString(),
      item: { type: "assistant_message", text: assistantText, messageId: options.assistantMessageId ?? `assistant-${turnId}` },
    }]);
  }
  agent.status = outcome.kind === "failed" ? "error" : "idle";
  agent.attentionReason = outcome.kind === "completed" ? "finished" : outcome.kind === "failed" ? "error" : null;
  await h.hooks.get("agent.turn.after")!({ agent: h.describe(agentId), turnId, outcome }, h.context);
  await flush();
}

function askSends(h: Harness, agentId = MAIN): any[] {
  return h.host.sendCalls.filter(call =>
    call.agentId === agentId
    && (String(call.messageId).startsWith(WAKE_PREFIX) || String(call.text).includes("提问未发卡")),
  );
}

function guardState(h: Harness, agentId = MAIN): any {
  return h.host.metadata(agentId)[ASK_WITHOUT_CARD_GUARD_STATE_KEY];
}

test("R125 命中：顶层交互式主控回合结束且文字请求用户配合、无新卡无活跃卡 → 经守卫通道入队一次提醒（不依赖目标模式）", async () => {
  const h = await setup({ host: new R57FakeHost({ start: Date.now() }) });
  h.host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: {} as any });
  try {
    assert.equal(h.state.definition.id, "session-workbench", "设置经真实宿主 registerSettings 注册");
    assert.equal(h.state.definition.schema.parse({}).askWithoutCardGuard, true, "开关默认开启");
    await beginTurn(h, "t-hit", { userText: "设备管理继续推进" });
    await finishTurn(h, "t-hit", ASK_TEXT);

    const sends = askSends(h);
    assert.equal(sends.length, 1, "命中规则的回合必须注入一次提醒");
    const first = sends[0]!;
    assert.equal(first.activeTurnBehavior, "queue", "复用需求守卫的 queue 唤醒通道");
    assert.equal(first.outcome, "queued");
    assert.ok(String(first.messageId).startsWith(WAKE_PREFIX), "messageId 使用守卫专用命名空间");
    assert.ok(first.messageId.includes(ASK_WITHOUT_CARD_WAKE_ACTION));
    assert.ok(first.text.includes("问答卡") && first.text.includes("request_user_choices"));
    assert.ok(first.text.includes(GUIDANCE), "提醒明确要求改用问答卡，确实无需处理可忽略");
    assert.equal(h.host.pendingQueueFor(MAIN).some(item => item.messageId === first.messageId), true, "提醒进入宿主原生队列");
    assert.equal(h.host.goal(MAIN), undefined, "不依赖目标模式，不为提醒伪造目标文档");
    const state = guardState(h);
    assert.equal(state.version, 1);
    assert.deepEqual(state.reminded.map((entry: any) => entry.key), ["turn:t-hit"], "提醒前已落盘回合去重键");
    assert.equal(typeof state.reminded[0].at, "number");
  } finally {
    await h.cleanup();
  }
});

test("R125 不命中：纯进度汇报、失败/取消回合均不触发，不写去重状态", async () => {
  const h = await setup();
  h.host.addAgent(MAIN, { status: "idle", labels: {}, metadata: {} as any });
  try {
    await beginTurn(h, "t-progress");
    await finishTurn(h, "t-progress", "进度汇报：已完成设备管理 A 模块，测试全绿，正在继续 B 模块。");
    assert.equal(askSends(h).length, 0, "纯进度汇报不得触发");
    assert.equal(guardState(h), undefined);

    await beginTurn(h, "t-canceled");
    await finishTurn(h, "t-canceled", ASK_TEXT, { outcome: { kind: "canceled", reason: "Canceled by provider" } });
    assert.equal(askSends(h).length, 0, "取消回合不得触发");

    await beginTurn(h, "t-failed");
    await finishTurn(h, "t-failed", ASK_TEXT, { outcome: { kind: "failed", error: { message: "boom" } } });
    assert.equal(askSends(h).length, 0, "失败回合不得触发");
    assert.equal(guardState(h), undefined);

    await beginTurn(h, null);
    await finishTurn(h, null, ASK_TEXT);
    assert.equal(askSends(h).length, 0, "turnId 缺失无法按回合读取/去重时宁可不发");
    assert.equal(guardState(h), undefined);
  } finally {
    await h.cleanup();
  }
});

test("R125 已发卡：本回合经真实 request_user_choices 新建且仍活跃的卡片 → 不提醒", async () => {
  const h = await setup();
  h.host.addAgent(MAIN, { status: "idle", labels: {}, metadata: {} as any });
  try {
    const tools = await h.openTools();
    const tool = tools.find(t => t.name === "request_user_choices");
    assert.ok(tool, "真实统一入口应向顶层交互式会话提供 request_user_choices");
    await beginTurn(h, "t-card-active");
    const cardInput = {
      title: "请确认是否继续", mode: "single", allowNote: true,
      items: [{ id: "done", label: "我已完成，请继续", recommended: true, defaultChecked: true }],
      actions: [{ id: "confirm", label: "确认并继续", kind: "primary" }, { id: "defer", label: "暂不处理", kind: "secondary" }],
    };
    const result = await tool.execute(cardInput, { agent: { id: MAIN }, paseo: h.host.api, notifications: {}, signal: new AbortController().signal });
    assert.equal(result.isError ?? false, false, "真实发卡成功");
    // R145：execute 成功只暂存（不写 choices.cards、不点亮任何胶囊）；真实宿主 completed tool_call 行在时间线为成功证据。
    assert.equal(listActiveChoiceCardIds(h.host.metadata(MAIN), Date.now(), MAIN).length, 0, "R145 暂存期不进入 choices 活跃卡集合");
    assert.equal((h.host.metadata(MAIN)["session-workbench-choices"] as any).cards?.[result.structuredContent.cardId], undefined, "暂存不改 choices.cards");
    h.host.pushEntries(MAIN, [{
      turnId: "t-card-active", seqStart: seqFor(h.host, MAIN, "t-card-active"), timestamp: new Date().toISOString(),
      item: { type: "tool_call", callId: "call-card-active", name: "mcp__paseo__request_user_choices", status: "completed", error: null, detail: { type: "unknown", input: cardInput, output: null } },
    }]);
    await finishTurn(h, "t-card-active", "已发卡，需要你确认：请查看卡片后点确认。");
    const committed = listActiveChoiceCardIds(h.host.metadata(MAIN), Date.now(), MAIN);
    assert.equal(committed.length, 1, "R145 turn.after 完稿后卡片正式晋升为活跃待确认卡");
    assert.equal(committed[0], result.structuredContent.cardId, "晋升沿用预留确定性 cardId");
    assert.equal((h.host.metadata(MAIN)["session-workbench-qa"] as any).review.pendingCount, 1, "问答 v3 权威索引同步为橙待选");
    assert.equal(askSends(h).length, 0, "本回合已发卡且当前有活跃卡，不得提醒改发卡");
    assert.equal(guardState(h), undefined);
  } finally {
    await h.cleanup();
  }
});

test("R125 已发卡：本回合新建卡片后又撤回（当前无活跃卡）仍不提醒；上一回合遗留的活跃卡也不提醒", async () => {
  const h = await setup();
  h.host.addAgent(MAIN, { status: "idle", labels: {}, metadata: {} as any });
  try {
    const tools = await h.openTools();
    const requestTool = tools.find(t => t.name === "request_user_choices");
    const resolveTool = tools.find(t => t.name === "resolve_user_choices");
    assert.ok(requestTool && resolveTool);
    await beginTurn(h, "t-card-withdrawn");
    const result = await requestTool.execute({
      title: "请确认是否继续", mode: "single", allowNote: true,
      items: [{ id: "done", label: "我已完成，请继续", defaultChecked: true }],
      actions: [{ id: "confirm", label: "确认并继续", kind: "primary" }],
    }, { agent: { id: MAIN }, paseo: h.host.api, notifications: {}, signal: new AbortController().signal });
    const cardId = result.structuredContent?.cardId;
    assert.ok(cardId, "真实发卡返回 cardId");
    const resolved = await resolveTool.execute({ cardId, reason: "withdrawn" }, { agent: { id: MAIN }, paseo: h.host.api, notifications: {}, signal: new AbortController().signal });
    assert.equal(resolved.isError ?? false, false);
    assert.equal(listActiveChoiceCardIds(h.host.metadata(MAIN), Date.now(), MAIN).length, 0, "撤回暂存草稿后当前无活跃卡");
    const stagedDoc: any = h.host.metadata(MAIN)["session-workbench-qa-staged"];
    assert.equal(stagedDoc?.drafts?.length, 0, "R145：resolve_user_choices 命中暂存草稿后从 staged 移除，不写 choices");
    await finishTurn(h, "t-card-withdrawn", ASK_TEXT);
    // R145 语义：先完稿再入栏——回合内被撤回的草稿从未对用户可见，本回合实际没有发出任何卡，
    // 因此 R125 提问未发卡守卫照常提醒一次（旧「已发卡后又撤回」只在卡已正式提交后再撤回时成立）。
    assert.equal(askSends(h).length, 1, "R145：仅暂存且已撤回的草稿从未展示给用户，不算已发卡，应提醒一次");
    assert.ok(guardState(h), "守卫已写入待投递状态");
    const sendsAfterFirst = askSends(h).length;

    seedChoices(h.host, MAIN, { "c-old": makeCard("c-old") });
    assert.equal(listActiveChoiceCardIds(h.host.metadata(MAIN), Date.now(), MAIN).length, 1);
    await beginTurn(h, "t-old-active");
    await finishTurn(h, "t-old-active", ASK_TEXT);
    assert.equal(askSends(h).length, sendsAfterFirst, "上一回合遗留的活跃卡仍能承接用户处理，不得再新增提醒");
  } finally {
    await h.cleanup();
  }
});

test("R125 子会话与后台会话不触发：父会话标签、worker 角色、后台代理全部静默", async () => {
  const h = await setup();
  h.host.addAgent("child-parent-label", { status: "idle", labels: { "paseo.parent-agent-id": MAIN }, metadata: {} as any });
  h.host.addAgent("child-worker-role", { status: "idle", labels: { "dsh-orchestrator.role": "worker" }, metadata: {} as any });
  h.host.addAgent("background-helper", { status: "idle", labels: {}, metadata: {} as any });
  (h.host.agents.get("background-helper") as any).background = true;
  try {
    for (const agentId of ["child-parent-label", "child-worker-role", "background-helper"]) {
      await beginTurn(h, `t-${agentId}`, { agentId });
      await finishTurn(h, `t-${agentId}`, ASK_TEXT, { agentId });
      assert.equal(askSends(h, agentId).length, 0, `${agentId} 不得被提醒发卡`);
      assert.equal(guardState(h, agentId), undefined, `${agentId} 不得写入守卫状态`);
    }
    assert.equal(h.host.sendCalls.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("R125 去重不循环：同回合重复 after 与重载后续投均不再发；提醒自触发的回合静默；新的用户回合命中才再提醒一次", async () => {
  const h = await setup();
  h.host.addAgent(MAIN, { status: "idle", labels: {}, metadata: {} as any });
  try {
    await beginTurn(h, "t-loop-1", { userMessageId: "user-1", userText: "继续推进" });
    await finishTurn(h, "t-loop-1", ASK_TEXT);
    let sends = askSends(h);
    assert.equal(sends.length, 1);
    const firstMessageId = sends[0]!.messageId;

    // 1) 同一回合 after 重复投递：按回合 id 去重。
    await h.hooks.get("agent.turn.after")!({ agent: h.describe(MAIN), turnId: "t-loop-1", outcome: { kind: "completed" } }, h.context);
    await flush();
    assert.equal(askSends(h).length, 1, "同一回合重复 after 不得重复提醒");

    // 2) 插件重载（去重状态只在 agent.metadata，不在进程内存）：再次续投同一 after 仍静默。
    await h.restart();
    await h.hooks.get("agent.turn.after")!({ agent: h.describe(MAIN), turnId: "t-loop-1", outcome: { kind: "completed" } }, h.context);
    await flush();
    assert.equal(askSends(h).length, 1, "重载后同一回合仍不得重复提醒（持久去重）");

    // 3) 宿主投递提醒 → 产生由提醒触发的新回合；即使助手又写出命中规则的文字，也不得再次提醒形成循环。
    assert.equal(await h.host.dispatchQueued(MAIN, firstMessageId), true, "提醒被宿主受理进入新回合");
    await flush();
    const deliveredTurn = h.host.timelines.get(MAIN)!.map((entry: any) => entry.turnId).filter((id: string) => id.startsWith("host-turn-")).pop();
    assert.ok(deliveredTurn, "提醒消息已进入宿主时间线");
    const startedFromReminder = await h.host.finishTurn(MAIN, { kind: "completed" }, { assistantText: "还是需要你确认两件事：请确认是否继续？由你来决定。" });
    assert.equal(startedFromReminder, deliveredTurn);
    await flush();
    assert.equal(askSends(h).length, 1, "守卫提醒自触发的回合必须静默，不能循环唤醒");

    // 4) 之后真实用户发起的新回合再次命中（无卡）→ 允许再提醒一次；不同回合互不吞掉。
    assert.equal(h.host.agents.get(MAIN)!.status, "idle");
    await beginTurn(h, "t-loop-new-user", { userMessageId: "user-2", userText: "请继续下一项工作" });
    await finishTurn(h, "t-loop-new-user", "新的问题：你更想先部署哪一台机器？\n\n其余我先准备脚本。");
    sends = askSends(h);
    assert.equal(sends.length, 2, "新的用户回合命中应再提醒一次");
    assert.notEqual(sends[1]!.messageId, firstMessageId, "每次提醒使用独立 messageId");
    assert.deepEqual(guardState(h).reminded.map((entry: any) => entry.key), ["turn:t-loop-1", "turn:t-loop-new-user"]);
  } finally {
    await h.cleanup();
  }
});

test("R125 设置开关：关闭后命中回合不提醒也不写去重状态；重新开启后新的命中回合恢复提醒", async () => {
  const h = await setup({ settings: { askWithoutCardGuard: false } });
  h.host.addAgent(MAIN, { status: "idle", labels: {}, metadata: {} as any });
  try {
    await beginTurn(h, "t-off");
    await finishTurn(h, "t-off", ASK_TEXT);
    assert.equal(askSends(h).length, 0, "开关关闭时不得提醒");
    assert.equal(guardState(h), undefined, "开关关闭时不得写去重状态（重新开启后不受污染）");

    h.state.settings.askWithoutCardGuard = true;
    await beginTurn(h, "t-back-on");
    await finishTurn(h, "t-back-on", ASK_TEXT);
    assert.equal(askSends(h).length, 1, "重新开启后新的命中回合恢复提醒");
    assert.deepEqual(guardState(h).reminded.map((entry: any) => entry.key), ["turn:t-back-on"]);
  } finally {
    await h.cleanup();
  }
});

test("R125 异常安全：时间线读取失败不抛出、不发送、不写状态；其他钩子仍完成本回合", async () => {
  const h = await setup();
  h.host.addAgent(MAIN, { status: "idle", labels: {}, metadata: {} as any });
  const originalRef = h.host.api.agents.ref.bind(h.host.api.agents);
  try {
    await beginTurn(h, "t-timeline-fail");
    const realRef = originalRef(MAIN);
    const realRefetch = realRef.timeline.refetch.bind(realRef.timeline);
    let calls = 0;
    realRef.timeline.refetch = async (options: any) => {
      calls += 1;
      // 本补丁在 turn.before 之后安装：R134 SW-H3 + r2/Y2：快路径的权威时间线读取失败必须 fail-closed 交回完整主路径，
      // 由完整主路径再做自己的权威时间线读取（这里持续失败）；无论尝试几次都不得抛出、发送或写去重状态。
      if (calls >= 1) throw new Error("timeline temporarily unavailable");
      return await realRefetch(options);
    };
    h.host.api.agents.ref = (agentId: string) => agentId === MAIN ? realRef : originalRef(agentId);
    await finishTurn(h, "t-timeline-fail", ASK_TEXT);
    assert.ok(calls >= 2, `快路径时间线读取失败必须 fail-closed 回落完整主路径重读（r2/Y2），实际只读 ${calls} 次`);
    assert.equal(askSends(h).length, 0, "时间线失败时宁可不发");
    assert.equal(guardState(h), undefined, "读取失败不得写入去重状态");
  } finally {
    h.host.api.agents.ref = originalRef;
    await h.cleanup();
  }
});
