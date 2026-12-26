import { test } from "node:test";
import assert from "node:assert/strict";
import * as choices from "../../shared/choices.ts";
import { defaultChoiceDraft } from "../../client/choices/draft-store.ts";
import { fixture } from "./helpers.ts";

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
