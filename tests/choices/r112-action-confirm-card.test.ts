import { test } from "node:test";
import assert from "node:assert/strict";
import * as choices from "../../shared/choices.ts";
import { defaultChoiceDraft } from "../../client/choices/draft-store.ts";
import { fixture } from "./helpers.ts";
import contribute from "../../index.server.ts";
import { R57FakeHost, settle } from "../goal/helpers/r57-round4-fake-host.ts";

const NOW = 1_900_000_000_000;

const ACTION_CONFIRM_INPUT = {
  title: "请切换代理节点后确认",
  hint: "完成后点确认，主控将继续复验",
  mode: "single",
  allowNote: true,
  items: [{ id: "done", label: "我已完成，请继续", recommended: true, defaultChecked: true }],
  actions: [
    { id: "confirm", label: "确认并继续", kind: "primary" },
    { id: "defer", label: "暂不处理", kind: "secondary" },
  ],
};

function storedCard(cardId: string, patch: Record<string, unknown> = {}) {
  return {
    cardId,
    inputKey: `key-${cardId}`,
    title: `卡片 ${cardId}`,
    mode: "single",
    allowNote: false,
    groups: [],
    items: [{ id: "done", label: "我已完成，请继续", defaultChecked: true }],
    actions: [{ id: "confirm", label: "确认并继续", kind: "primary", submitsSelections: true }],
    createdAt: NOW - 1_000,
    expiresAt: NOW + 60_000,
    submission: null,
    resolved: null,
    ...patch,
  };
}

function choicesDoc(cards: Record<string, unknown>, patch: Record<string, unknown> = {}) {
  return {
    version: 1,
    agentId: "a1",
    nextSeq: Object.keys(cards).length + 1,
    archivedAt: null,
    updatedAt: NOW,
    cards,
    ...patch,
  };
}

test("R112 listActiveChoiceCardIds: 只认 deriveChoiceCardView.state==='awaiting'，排除已提交/发送失败/已撤回/已过期/已归档/损坏/缺键", () => {
  const listActive = (choices as any).listActiveChoiceCardIds as
    | ((metadata: Readonly<Record<string, unknown>> | null | undefined, now: number, expectedAgentId: string) => string[])
    | undefined;
  assert.equal(typeof listActive, "function", "shared/choices.ts 必须导出唯一权威 listActiveChoiceCardIds(metadata, now, expectedAgentId)");
  assert.deepEqual(listActive!(undefined, NOW, "a1"), []);
  assert.deepEqual(listActive!(null, NOW, "a1"), []);
  assert.deepEqual(listActive!({ "other-plugin": { cards: {} } }, NOW, "a1"), []);
  assert.deepEqual(listActive!({ [choices.CHOICES_METADATA_KEY]: { version: 1, broken: true } }, NOW, "a1"), []);

  const doc = choicesDoc({
    "c-2": storedCard("c-2", { createdAt: NOW - 500 }),
    "c-1": storedCard("c-1", { createdAt: NOW - 900 }),
    "c-3": storedCard("c-3", {
      submission: { action: "confirm", selectedIds: ["done"], messageId: "m3", submittedAt: NOW - 10, sendFailed: false },
    }),
    "c-4": storedCard("c-4", { resolved: { at: NOW - 10, reason: "withdrawn" } }),
    "c-5": storedCard("c-5", { expiresAt: NOW }),
    "c-6": storedCard("c-6", {
      submission: { action: "confirm", selectedIds: ["done"], messageId: "m6", submittedAt: NOW - 10, sendFailed: true },
    }),
  });
  const metadata = { [choices.CHOICES_METADATA_KEY]: doc };
  const active = listActive!(metadata, NOW, "a1");
  assert.deepEqual(active, ["c-1", "c-2"]);
  // 与既有待确认汇总同口径：状态机里的 canonical awaiting 才计入。
  const summary = choices.summarizePendingChoices(doc, NOW);
  assert.equal(summary.count, 2);
  assert.deepEqual(summary.cardIds, active);
  assert.equal(choices.deriveChoiceCardView(doc.cards["c-1"] as any, NOW, false).state, "awaiting");
  assert.equal(choices.deriveChoiceCardView(doc.cards["c-5"] as any, NOW, false).state, "expired");
  assert.equal(choices.deriveChoiceCardView(doc.cards["c-6"] as any, NOW, false).state, "send_failed");
  // 归档文档全部不算活跃。
  assert.deepEqual(listActive!({ [choices.CHOICES_METADATA_KEY]: choicesDoc(doc.cards, { archivedAt: NOW }) }, NOW, "a1"), []);
  // R117 S-01：归属错配/缺失默认拒绝，即使同一个 awaiting 文档也不计入。
  assert.deepEqual(listActive!(metadata, NOW, "agent-other"), []);
  assert.deepEqual(listActive!(metadata, NOW, undefined as any), []);
});

test("R112 行动确认卡: single 已支持 1 项 + defaultChecked:true + confirm/defer，默认草稿已勾选，点一次主按钮即提交并唤醒主控", async () => {
  const f = await fixture();
  try {
    const parsed = choices.choiceCardInputSchema.parse(ACTION_CONFIRM_INPUT);
    assert.equal(parsed.mode, "single");
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.items[0]!.defaultChecked, true);
    assert.equal(parsed.items[0]!.recommended, true);
    assert.equal(parsed.allowNote, true);
    assert.deepEqual(parsed.actions.map(a => [a.id, a.label, a.kind, a.submitsSelections]), [
      ["confirm", "确认并继续", "primary", true],
      ["defer", "暂不处理", "secondary", false],
    ]);
    assert.equal(choices.choiceInputKey(parsed).startsWith("single\u0001"), true);

    // 真实工具创建 → metadata + 顶部胶囊计数 1。
    const created = await f.callTool("a1", ACTION_CONFIRM_INPUT);
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.mode, "single");
    assert.equal(created.state, "awaiting_user");
    const cardId = created.cardId as string;
    const doc = f.paseo.readDoc("a1")!;
    const stored = doc.cards[cardId]!;
    assert.equal(stored.mode, "single");
    assert.equal(stored.items.length, 1);
    assert.equal(choices.summarizePendingChoices(doc, Date.now()).count, 1, "行动确认卡与既有卡同一存储，待确认计数自动点亮");

    // 客户端默认草稿：single + 单个 defaultChecked:true 已预选该项，用户无需先点选项或凑假选项。
    const draft = defaultChoiceDraft(stored.mode, stored.items, "r112");
    assert.deepEqual(draft.selectedIds, ["done"]);
    const view = (await f.callControl({ agentId: "a1", action: "get" })).cards.find((card: any) => card.cardId === cardId);
    assert.equal(view.state, "awaiting");
    assert.equal(view.items.length, 1);
    assert.equal(view.actions.find((a: any) => a.id === "confirm").submitsSelections, true);
    assert.equal(view.actions.find((a: any) => a.id === "defer").submitsSelections, false);

    // 单击主按钮：默认勾选随提交送达 → 落盘 submitted + queue 回传唤醒主控。
    const submitted = await f.callControl({
      agentId: "a1", action: "submit", cardId, actionId: "confirm", selectedIds: draft.selectedIds, note: "节点已切换",
    });
    assert.equal(submitted.card.state, "submitted");
    assert.equal(submitted.card.submission.action, "confirm");
    assert.deepEqual(submitted.card.submission.selectedIds, ["done"]);
    assert.equal(f.paseo.readDoc("a1")!.cards[cardId]!.submission!.sendFailed, false);
    assert.equal(submitted.card.submission.note, "节点已切换");
    assert.equal(f.paseo.calls.send.length, 1);
    assert.equal(f.paseo.calls.send[0]!.activeTurnBehavior, "queue");
    const payload = JSON.parse(f.paseo.calls.send[0]!.text.split("\n")[1]!);
    assert.deepEqual({ cardId: payload.cardId, action: payload.action, selectedIds: payload.selectedIds, note: payload.note }, {
      cardId, action: "confirm", selectedIds: ["done"], note: "节点已切换",
    });
    assert.equal(choices.summarizePendingChoices(f.paseo.readDoc("a1"), Date.now()).count, 0, "提交后立即移出待确认");

    // 次动作 defer：不提交选择、允许零勾选，保留「暂不处理」语义。
    const second = await f.callTool("a1", { ...ACTION_CONFIRM_INPUT, title: "稍后再处理" });
    const deferred = await f.callControl({ agentId: "a1", action: "submit", cardId: second.cardId, actionId: "defer", selectedIds: [] });
    assert.equal(deferred.card.state, "submitted");
    assert.equal(deferred.card.submission.action, "defer");
    assert.deepEqual(deferred.card.submission.selectedIds, []);
  } finally {
    await f.dispose();
  }
});

test("R112 活跃计数: 1 项行动确认卡被 listActiveChoiceCardIds 计入；提交/撤回/过期后立即移出", async () => {
  const listActive = (choices as any).listActiveChoiceCardIds as
    | ((metadata: Readonly<Record<string, unknown>> | null | undefined, now: number, expectedAgentId: string) => string[])
    | undefined;
  assert.equal(typeof listActive, "function");
  const f = await fixture();
  try {
    const created = await f.callTool("a1", ACTION_CONFIRM_INPUT);
    const cardId = created.cardId as string;
    const metadataNow = () => f.paseo.agents.get("a1")!.metadata;
    assert.deepEqual(listActive!(metadataNow(), Date.now(), "a1"), [cardId]);
    assert.equal(choices.summarizePendingChoices(metadataNow()[choices.CHOICES_METADATA_KEY], Date.now()).count, 1);

    const submitted = await f.callControl({
      agentId: "a1", action: "submit", cardId, actionId: "confirm", selectedIds: ["done"],
    });
    assert.equal(submitted.card.state, "submitted");
    assert.deepEqual(listActive!(metadataNow(), Date.now(), "a1"), []);

    const second = await f.callTool("a1", { ...ACTION_CONFIRM_INPUT, title: "第二张行动确认" });
    const secondId = second.cardId as string;
    assert.deepEqual(listActive!(metadataNow(), Date.now(), "a1"), [secondId]);
    // 撤回走公开 resolve_user_choices 工具入口。
    const resolveTool = f.opened.tools.find((tool: any) => tool.name === choices.RESOLVE_CHOICES_TOOL) as any;
    assert.ok(resolveTool, "根会话应附着 resolve_user_choices");
    const withdrawn = await resolveTool.execute(
      { cardId: secondId, reason: "withdrawn" },
      { agent: { id: "a1" }, paseo: f.paseo.api, notifications: {}, signal: new AbortController().signal },
    );
    assert.equal(withdrawn.structuredContent.ok, true, JSON.stringify(withdrawn.structuredContent));
    assert.equal(withdrawn.structuredContent.state, "resolved");
    assert.deepEqual(listActive!(metadataNow(), Date.now(), "a1"), []);

    const third = await f.callTool("a1", { ...ACTION_CONFIRM_INPUT, title: "第三张行动确认" });
    const thirdId = third.cardId as string;
    assert.deepEqual(listActive!(metadataNow(), Date.now(), "a1"), [thirdId]);
    const doc = f.paseo.readDoc("a1")!;
    doc.cards[thirdId]!.expiresAt = Date.now() - 1;
    f.paseo.seedDoc("a1", doc);
    assert.deepEqual(listActive!(metadataNow(), Date.now(), "a1"), []);
    assert.equal(choices.summarizePendingChoices(metadataNow()[choices.CHOICES_METADATA_KEY], Date.now()).count, 0);
  } finally {
    await f.dispose();
  }
});

test("R112 提示词: buildChoicePrompt 硬规则——需用户执行操作/线下配合/拍板/选择/补信息必须发卡严禁只聊天，标 waiting 前先发卡，并给出极简行动确认卡契约", () => {
  const prompt = choices.buildChoicePrompt([choices.CHOICES_TOOL, choices.RESOLVE_CHOICES_TOOL]);
  assert.ok(prompt);
  assert.equal(prompt!.split("\n").length, 6, "保持 ≤6 行");
  assert.ok(prompt!.length <= 1062, `不应大幅膨胀提示词（R167 话题路由指引后受控上限 1062，当前 ${prompt!.length} 字）`);
  for (const token of [
    "执行操作", "线下配合", "切换代理节点", "登录账号", "本机配置", "真机核验", "拍板", "选择", "补充信息",
    "必须调用", "request_user_choices", "严禁只聊天", "标 waiting 前必须先发卡",
    "行动确认", "single", "1 项", "done", "我已完成，请继续", "confirm", "确认并继续", "defer", "暂不处理",
    "defaultChecked", "recommended", "allowNote", "点一次", "不要凑假选项",
  ]) {
    assert.ok(prompt!.includes(token), `确认卡片提示词缺少「${token}」：${prompt}`);
  }
});

test("R112 工具描述: request_user_choices.description 同步硬规则、标 waiting 前先发卡与极简行动确认卡契约", async () => {
  const f = await fixture();
  try {
    const description = String((f.tool as any).description ?? "");
    for (const token of [
      "执行操作", "线下配合", "切换代理节点", "登录账号", "本机配置", "真机核验", "必须调用", "request_user_choices",
      "严禁只聊天", "标 waiting 前必须先发卡", "行动确认", "single", "1 项", "done", "我已完成，请继续",
      "confirm", "确认并继续", "defer", "暂不处理", "defaultChecked", "allowNote", "点一次", "不要凑假选项",
    ]) {
      assert.ok(description.includes(token), `request_user_choices 工具描述缺少「${token}」`);
    }
  } finally {
    await f.dispose();
  }
});

// ---------------------------------------------------------------------------
// R186 r2：从已删除的 R125 守卫测试中迁回确认卡自身的 R145 有效断言（真实统一入口 + 真实工具 execute）
// ---------------------------------------------------------------------------

const R145_MAIN = "r145-main-root";
const R145_BASE = Date.parse("2026-02-07T00:00:00.000Z");

async function r145UnifiedHarness() {
  const host = new R57FakeHost({ start: R145_BASE, autoDispatchQueue: false });
  host.addAgent(R145_MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: {} });
  const hooks = new Map<string, (...args: any[]) => any>();
  const server = {
    paseo: host.api,
    addHook(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); return () => { hooks.delete(name); }; },
    handle(_contract: { name: string }, _fn: (...args: any[]) => any) {},
    registerSettings(definition: any) {
      return {
        async read() { const values = definition.schema.parse({}); return { status: "ready", revision: JSON.stringify(values), values }; },
        subscribe() { return () => {}; },
      };
    },
  };
  const cleanup = contribute(server as any, { log: () => {}, clock: host.clock }) as () => Promise<void>;
  const context = { paseo: host.api };
  const describe = () => {
    const a = host.agents.get(R145_MAIN)! as any;
    return {
      id: R145_MAIN, workspaceId: null, parentAgentId: a.labels?.["paseo.parent-agent-id"] ?? null,
      provider: a.provider, cwd: "/w", title: null, background: a.background === true, metadata: structuredClone(a.metadata), labels: structuredClone(a.labels ?? {}),
    };
  };
  const toolContext = { agent: { id: R145_MAIN }, paseo: host.api, notifications: {}, signal: new AbortController().signal };
  const openTools = async (): Promise<any[]> => {
    const opened = await hooks.get("agent.open.before")!({
      request: {
        agentId: R145_MAIN, provider: "claude", cwd: "/w", workspaceId: null, reason: "resume", purpose: "interactive", title: null,
        background: false, labels: {}, metadata: structuredClone(host.metadata(R145_MAIN)), appendSystemPrompt: [], tools: [],
        capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] }, env: {}, mcpServers: {},
      },
    }, context);
    return (opened?.tools ?? []) as any[];
  };
  const beginTurn = async (turnId: string): Promise<void> => {
    const agent = host.agents.get(R145_MAIN)!;
    agent.status = "running";
    agent.attentionReason = null;
    host.pushEntries(R145_MAIN, [{
      turnId, seqStart: 1, timestamp: new Date(R145_BASE).toISOString(),
      item: { type: "user_message", text: "请发卡确认是否继续", messageId: `user-${turnId}`, clientMessageId: `user-${turnId}`, source: "user" },
    }]);
    await hooks.get("agent.turn.before")!({ agent: describe(), turnId }, context);
  };
  const finishTurn = async (turnId: string, assistantText: string): Promise<void> => {
    const agent = host.agents.get(R145_MAIN)!;
    host.pushEntries(R145_MAIN, [{
      turnId, seqStart: 10, timestamp: new Date(R145_BASE + 100).toISOString(),
      item: { type: "assistant_message", text: assistantText, messageId: `assistant-${turnId}` },
    }]);
    agent.status = "idle";
    agent.attentionReason = "finished";
    await hooks.get("agent.turn.after")!({ agent: describe(), turnId, outcome: { kind: "completed" } }, context);
    await settle(120);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    await settle(80);
  };
  return { host, openTools, beginTurn, finishTurn, toolContext, cleanup };
}

test("R186-r2-R145-01 确认卡 R145 暂存与晋升：真实 request_user_choices 成功仅暂存，turn.after 凭 completed tool_call 原子晋升为活跃卡、写 choices 并同步 QA 橙待选", async () => {
  const h = await r145UnifiedHarness();
  try {
    const tools = await h.openTools();
    const requestTool = tools.find(t => t.name === choices.CHOICES_TOOL);
    assert.ok(requestTool, "真实统一入口应向顶层交互式会话提供 request_user_choices");
    await h.beginTurn("t-r145-promote");
    const cardInput = {
      title: "请确认是否继续", mode: "single", allowNote: true,
      items: [{ id: "done", label: "我已完成，请继续", recommended: true, defaultChecked: true }],
      actions: [{ id: "confirm", label: "确认并继续", kind: "primary" }, { id: "defer", label: "暂不处理", kind: "secondary" }],
    };
    const result = await requestTool.execute(cardInput, h.toolContext);
    assert.equal(result.isError ?? false, false, "真实发卡工具暂存成功");
    const payload = result.structuredContent ?? {};
    assert.equal(payload.ok, true);
    assert.equal(payload.state, "staged", "R145：execute 成功只返回 staged，不直接落正式卡");
    assert.ok(payload.cardId, "返回预留确定性 cardId");
    const stagedMeta = h.host.metadata(R145_MAIN);
    assert.equal(choices.listActiveChoiceCardIds(stagedMeta, h.host.clock.now(), R145_MAIN).length, 0, "R145 暂存期不进入 choices 活跃待确认集合");
    assert.equal((stagedMeta[choices.CHOICES_METADATA_KEY] as any)?.cards?.[payload.cardId], undefined, "R145 暂存不写 choices.cards");
    const stagedDoc: any = stagedMeta["session-workbench-qa-staged"];
    assert.ok(stagedDoc?.drafts?.some((draft: any) => draft.cardId === payload.cardId && draft.turnId === "t-r145-promote"), "草稿落在 qa-staged 并绑定当前回合");
    h.host.pushEntries(R145_MAIN, [{
      turnId: "t-r145-promote", seqStart: 2, timestamp: new Date(R145_BASE + 50).toISOString(),
      item: { type: "tool_call", callId: "call-r145-promote", name: "mcp__paseo__request_user_choices", status: "completed", error: null, detail: { type: "unknown", input: cardInput, output: null } },
    }]);
    await h.finishTurn("t-r145-promote", "已发卡，请查看卡片后点确认。");
    const committedMeta = h.host.metadata(R145_MAIN);
    const committed = choices.listActiveChoiceCardIds(committedMeta, h.host.clock.now(), R145_MAIN);
    assert.deepEqual(committed, [payload.cardId], "R145 turn.after 完稿后卡片正式晋升为活跃待确认卡并沿用预留 cardId");
    assert.ok((committedMeta[choices.CHOICES_METADATA_KEY] as any)?.cards?.[payload.cardId], "晋升后正式写入 choices.cards");
    assert.equal((committedMeta["session-workbench-qa"] as any)?.review?.pendingCount, 1, "问答 v3 权威索引同步为橙待选");
    const stagedAfter: any = committedMeta["session-workbench-qa-staged"];
    assert.equal((stagedAfter?.drafts ?? []).some((draft: any) => draft.cardId === payload.cardId), false, "晋升成功后对应草稿移出 qa-staged");
  } finally {
    await h.cleanup();
  }
});

test("R186-r2-R145-02 确认卡 R145 公开撤回暂存草稿：真实 resolve_user_choices 命中 qa-staged 后仅移除草稿、不写 choices.cards、不点亮活跃卡", async () => {
  const h = await r145UnifiedHarness();
  try {
    const tools = await h.openTools();
    const requestTool = tools.find(t => t.name === choices.CHOICES_TOOL);
    const resolveTool = tools.find(t => t.name === choices.RESOLVE_CHOICES_TOOL);
    assert.ok(requestTool && resolveTool, "真实统一入口同时附着 request_user_choices 与 resolve_user_choices");
    await h.beginTurn("t-r145-withdraw");
    const result = await requestTool.execute({
      title: "请确认是否继续", mode: "single", allowNote: true,
      items: [{ id: "done", label: "我已完成，请继续", defaultChecked: true }],
      actions: [{ id: "confirm", label: "确认并继续", kind: "primary" }],
    }, h.toolContext);
    assert.equal(result.isError ?? false, false);
    const cardId = result.structuredContent?.cardId;
    assert.ok(cardId, "真实发卡返回 cardId");
    const beforeResolve = h.host.metadata(R145_MAIN);
    assert.ok((beforeResolve["session-workbench-qa-staged"] as any)?.drafts?.some((draft: any) => draft.cardId === cardId), "撤回前草稿在 staged");
    const resolved = await resolveTool.execute({ cardId, reason: "withdrawn" }, h.toolContext);
    assert.equal(resolved.isError ?? false, false, "公开撤回工具成功命中暂存草稿（不走正式卡路径报错）");
    const payload = resolved.structuredContent ?? {};
    assert.equal(payload.ok, true);
    assert.equal(payload.state, "resolved");
    assert.equal(payload.resolved?.reason, "withdrawn");
    assert.match(String(payload.text ?? ""), /暂存草稿/, "回执明确说明撤回的是本轮暂存草稿");
    const afterResolve = h.host.metadata(R145_MAIN);
    const stagedDoc: any = afterResolve["session-workbench-qa-staged"];
    assert.equal(stagedDoc?.drafts?.length, 0, "R145：resolve_user_choices 命中暂存草稿后从 staged 移除");
    assert.equal((afterResolve[choices.CHOICES_METADATA_KEY] as any)?.cards?.[cardId], undefined, "R145：撤回暂存草稿不写 choices.cards");
    assert.equal(choices.listActiveChoiceCardIds(afterResolve, h.host.clock.now(), R145_MAIN).length, 0, "撤回后当前无任何活跃待确认卡");
  } finally {
    await h.cleanup();
  }
});
