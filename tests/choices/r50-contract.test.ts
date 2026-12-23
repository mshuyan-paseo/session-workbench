import { test } from "node:test";
import assert from "node:assert/strict";
import * as choices from "../../shared/choices.ts";
import { validInput } from "./helpers.ts";

/**
 * R50（派单 184）统一确认卡片共享契约红基线：
 * 三模式入参、补充说明、权威 pending 汇总、resolved/TTL 状态、子会话信号与提示词。
 * 使用命名空间读取新增导出，确保在旧 v0.4.1 上逐条断言失败而不是整文件导入崩溃。
 */
const c = choices as any;

function legacyDoc(over: Record<string, unknown> = {}) {
  const now = 1_000;
  return {
    version: 1,
    agentId: "a1",
    nextSeq: 5,
    archivedAt: null,
    updatedAt: now,
    cards: {
      "c-1": {
        cardId: "c-1", inputKey: "k1", title: "旧多选卡",
        groups: [], items: [{ id: "opt-a", label: "A" }],
        actions: [{ id: "send", label: "发送", submitsSelections: true }],
        createdAt: 100, expiresAt: 2_000, submission: null,
      },
      ...(over.cards as Record<string, unknown> | undefined),
    },
    ...over,
  };
}

test("R50 汇总: summarizePendingChoices 已导出且非法/空输入零计数", () => {
  assert.equal(typeof c.summarizePendingChoices, "function", "shared/choices.ts 必须导出权威纯函数 summarizePendingChoices");
  const summarize = c.summarizePendingChoices as (raw: unknown, now: number) => { count: number; cardIds: string[]; earliestExpiresAt: number | null };
  assert.deepEqual(summarize(undefined, 100), { count: 0, cardIds: [], earliestExpiresAt: null });
  assert.deepEqual(summarize(null, 100), { count: 0, cardIds: [], earliestExpiresAt: null });
  assert.deepEqual(summarize({ version: 1, agentId: "a1" }, 100), { count: 0, cardIds: [], earliestExpiresAt: null });
  assert.deepEqual(summarize("broken", 100), { count: 0, cardIds: [], earliestExpiresAt: null });
});

test("R50 汇总: 唯一口径 archivedAt===null + submission===null + resolved==null + expiresAt>now", () => {
  const summarize = c.summarizePendingChoices as (raw: unknown, now: number) => { count: number; cardIds: string[]; earliestExpiresAt: number | null };
  const doc = legacyDoc();
  const cards = doc.cards as Record<string, any>;
  cards["c-2"] = {
    ...cards["c-1"], cardId: "c-2", inputKey: "k2", title: "已提交", mode: "single",
    createdAt: 200, expiresAt: 3_000,
    submission: { action: "send", selectedIds: ["opt-a"], messageId: "m2", submittedAt: 500, sendFailed: false },
    resolved: null,
  };
  cards["c-3"] = {
    ...cards["c-1"], cardId: "c-3", inputKey: "k3", title: "发送失败也算已提交", mode: "text",
    createdAt: 300, expiresAt: 4_000,
    submission: { action: "submit", selectedIds: [], messageId: "m3", submittedAt: 600, sendFailed: true, note: "文字" },
    resolved: null,
  };
  cards["c-4"] = {
    ...cards["c-1"], cardId: "c-4", inputKey: "k4", title: "已撤回", createdAt: 400, expiresAt: 1_500,
    resolved: { at: 700, reason: "withdrawn" },
  };
  cards["c-5"] = {
    ...cards["c-1"], cardId: "c-5", inputKey: "k5", title: "待确认更早到期", createdAt: 500, expiresAt: 1_200,
    resolved: null, mode: "single",
  };
  // c-1(expires 2000) 与 c-5(expires 1200) 仍未提交未撤回未过期；c-2/c-3 submission 非空；c-4 resolved 非空。
  const at900 = summarize(doc, 900);
  assert.equal(at900.count, 2);
  assert.deepEqual([...at900.cardIds].sort(), ["c-1", "c-5"]);
  assert.equal(at900.earliestExpiresAt, 1_200);
  // expiresAt > now 为唯一边界：等于 now 即过期退场。
  assert.deepEqual(summarize(doc, 1_200).cardIds, ["c-1"]);
  assert.equal(summarize(doc, 1_200).earliestExpiresAt, 2_000);
  assert.equal(summarize(doc, 2_000).count, 0);
  assert.equal(summarize(doc, 2_000).earliestExpiresAt, null);
  // 归档会话零待确认。
  assert.equal(summarize({ ...doc, archivedAt: 1_100 }, 900).count, 0);
  assert.deepEqual(summarize({ ...doc, archivedAt: 1_100 }, 900), { count: 0, cardIds: [], earliestExpiresAt: null });
  // 旧 v0.4.1 文档（无 mode/resolved）无损解析，默认为 multi 且可计入。
  const legacyOnly = summarize({ ...legacyDoc(), cards: { "c-1": doc.cards["c-1"] } }, 900);
  assert.deepEqual(legacyOnly, { count: 1, cardIds: ["c-1"], earliestExpiresAt: 2_000 });
});

test("R50 schema: mode 默认 multi 向后兼容；single 多个 defaultChecked 明确拒绝", () => {
  const legacy = choices.choiceCardInputSchema.parse(validInput());
  assert.equal((legacy as any).mode, "multi", "未传 mode 的旧调用方默认 multi");
  assert.equal(legacy.items.length, 2);
  assert.equal(legacy.actions.length, 2);

  const single = c.choiceCardInputSchema.safeParse(validInput({
    mode: "single",
    items: [
      { id: "opt-a", label: "方案 A", defaultChecked: true },
      { id: "opt-b", label: "方案 B" },
    ],
  }));
  assert.equal(single.success, true, `合法互斥单选应通过: ${JSON.stringify(single.error?.issues)}`);
  assert.equal(single.data.mode, "single");

  const bad = c.choiceCardInputSchema.safeParse(validInput({
    mode: "single",
    items: [
      { id: "opt-a", label: "方案 A", defaultChecked: true },
      { id: "opt-b", label: "方案 B", defaultChecked: true },
    ],
  }));
  assert.equal(bad.success, false, "single 模式多个 defaultChecked:true 必须被 schema 拒绝");
  const messages = (bad.error?.issues ?? []).map((i: any) => String(i.message)).join("；");
  assert.match(messages, /single|单选/);
  assert.match(messages, /defaultChecked/);
});

test("R50 schema: text 模式 items/actions 可省略，默认主按钮提交回答；快捷推荐 0–8 条", () => {
  const minimal = c.choiceCardInputSchema.safeParse({ title: "今天想先推进哪一项？", mode: "text" });
  assert.equal(minimal.success, true, `text 最小入参应通过: ${JSON.stringify(minimal.error?.issues)}`);
  assert.equal(minimal.data.mode, "text");
  assert.deepEqual(minimal.data.items, []);
  assert.equal(minimal.data.actions.length, 1);
  assert.equal(minimal.data.actions[0].id, "submit");
  assert.equal(minimal.data.actions[0].label, "提交回答");
  assert.equal(minimal.data.actions[0].kind, "primary");
  assert.equal(minimal.data.actions[0].submitsSelections, true);

  const quick8 = Array.from({ length: 8 }, (_, i) => ({ id: `q${i + 1}`, label: `推荐回答 ${i + 1}` }));
  const eight = c.choiceCardInputSchema.safeParse({ title: "文字问答", mode: "text", items: quick8, actions: [] });
  assert.equal(eight.success, true, "text 允许 0 条（空数组）或最多 8 条快捷推荐，省略/空 actions 走默认");
  assert.equal(eight.data.items.length, 8);
  assert.equal(eight.data.actions[0].id, "submit");
  const nine = c.choiceCardInputSchema.safeParse({ title: "文字问答", mode: "text", items: [...quick8, { id: "q9", label: "第九条" }] });
  assert.equal(nine.success, false, "text 快捷推荐超过 8 条必须拒绝");

  assert.equal(c.choiceCardInputSchema.safeParse({ title: "缺条目", actions: [{ id: "ok", label: "好", submitsSelections: true }] }).success, false, "multi 仍必须有 items");
  assert.equal(c.choiceCardInputSchema.safeParse({ title: "缺动作", items: [{ id: "a", label: "A" }] }).success, false, "multi 仍必须有 actions");
});

test("R50 schema: allowNote/notePlaceholder/noteRequired 三模式可配置", () => {
  const parsed = c.choiceCardInputSchema.safeParse(validInput({
    mode: "single",
    allowNote: true,
    notePlaceholder: "请说明你的理由",
    noteRequired: false,
  }));
  assert.equal(parsed.success, true);
  assert.equal(parsed.data.allowNote, true);
  assert.equal(parsed.data.notePlaceholder, "请说明你的理由");
  assert.equal(parsed.data.noteRequired, false);
  assert.equal(c.choiceCardInputSchema.safeParse(validInput({ notePlaceholder: "x".repeat(400) })).success, false, "notePlaceholder 应有合理长度上限");
});

test("R50 view: resolved/mode/note 派生与 expiresAt>now 边界", () => {
  const base = {
    cardId: "c-1", inputKey: "k", title: "T", groups: [],
    items: [{ id: "opt-a", label: "A" }],
    actions: [{ id: "send", label: "发送", submitsSelections: true }],
    createdAt: 100, expiresAt: 1_000, submission: null,
  };
  const legacyView = c.deriveChoiceCardView({ ...base }, 500, false);
  assert.equal(legacyView.mode, "multi", "旧卡片无 mode 字段时视图默认 multi");
  assert.equal(legacyView.allowNote, false);
  assert.equal(legacyView.resolved, null);

  const withdrawn = c.deriveChoiceCardView({
    ...base, mode: "single",
    resolved: { at: 800, reason: "answered_in_chat", note: "已经聊过" },
  }, 999, false);
  assert.equal(withdrawn.state, "resolved");
  assert.equal(withdrawn.resolved.reason, "answered_in_chat");
  assert.equal(withdrawn.resolved.note, "已经聊过");

  // 已提交优先于 resolved/expired；send_failed 仍显示 send_failed 但视图携带 note。
  const failed = c.deriveChoiceCardView({
    ...base, mode: "multi",
    submission: { action: "send", selectedIds: ["opt-a"], note: "补充说明", messageId: "m", submittedAt: 600, sendFailed: true },
  }, 2_000, false);
  assert.equal(failed.state, "send_failed");
  assert.equal(failed.submission.note, "补充说明");

  // 统一以 expiresAt > now 为仍在等待/可提交：now === expiresAt 已过期。
  assert.equal(c.deriveChoiceCardView({ ...base }, 999, false).state, "awaiting");
  assert.equal(c.deriveChoiceCardView({ ...base }, 1_000, false).state, "expired");
});

test("R50 message: 非空 note 一并携带，空 note 向后兼容旧消费方", () => {
  const card = {
    cardId: "c-1", inputKey: "k", title: "T", mode: "multi", allowNote: true,
    groups: [], items: [{ id: "opt-a", label: "A" }],
    actions: [{ id: "send", label: "发送", submitsSelections: true }],
    createdAt: 100, expiresAt: 9_999, submission: null, resolved: null,
  };
  const withNote = c.buildChoiceSubmitMessage(card, {
    action: "send", selectedIds: ["opt-a"], note: "请优先处理", messageId: "m1", submittedAt: 1_234, sendFailed: false,
  });
  const json = JSON.parse(withNote.split("\n")[1]);
  assert.equal(json.note, "请优先处理");
  assert.deepEqual(json.selectedIds, ["opt-a"]);
  assert.ok(withNote.includes("<session-workbench-choices submitted>"));

  const withoutNote = c.buildChoiceSubmitMessage(card, {
    action: "send", selectedIds: ["opt-a"], messageId: "m2", submittedAt: 1_234, sendFailed: false,
  });
  const json2 = JSON.parse(withoutNote.split("\n")[1]);
  assert.equal("note" in json2, false, "空/未提供 note 时不得输出 null 或空字段");
});

test("R50 prompt: 说明三模式统一卡片、发卡后可继续执行、resolve 撤回与原生 AskUserQuestion 约定", () => {
  const RESOLVE = c.RESOLVE_CHOICES_TOOL;
  assert.equal(RESOLVE, "resolve_user_choices");
  const prompt = c.buildChoicePrompt([choices.CHOICES_TOOL, RESOLVE]) ?? "";
  assert.ok(prompt.includes(choices.CHOICES_TOOL));
  assert.ok(prompt.includes(RESOLVE));
  for (const token of ["多选", "单选", "文字"]) assert.ok(prompt.includes(token), `提示词应说明${token}问答: ${prompt}`);
  assert.match(prompt, /继续执行|不必等待|无需干等/);
  assert.match(prompt, /子会话/);
  assert.ok(prompt.includes("AskUserQuestion"));
  assert.ok(prompt.includes("<session-workbench-choices submitted>"));
  assert.ok(prompt.split("\n").length <= 6, `提示词保持简洁 ≤6 行，实际 ${prompt.split("\n").length}`);
  assert.equal(c.buildChoicePrompt([choices.CHOICES_TOOL])?.includes(RESOLVE), false, "未附着 resolve 工具时不宣传该工具");
});

test("R50 filter: 子会话全部信号（parentAgentId/parentAgent/parent-server-id/dsh worker）均不注入", () => {
  const root = { background: false, purpose: "interactive", labels: { "paseo.schedule-id": "sch-1" } };
  assert.equal(c.shouldInjectChoiceTools(root), true);
  const childCases = [
    { ...root, labels: { "paseo.parent-agent-id": "p1" } },
    { ...root, labels: { "paseo.parent-agent-id": "" } },
    { ...root, labels: { "paseo.parent-server-id": "srv-cage" } },
    { ...root, labels: { "dsh-orchestrator.role": "worker" } },
    { ...root, parentAgentId: "p1" },
    { ...root, parentAgent: { id: "p1" } },
    { ...root, parentAgent: "p1" },
  ];
  for (const request of childCases) {
    assert.equal(c.shouldInjectChoiceTools(request), false, `子会话信号必须拒绝注入: ${JSON.stringify(request)}`);
  }
  assert.equal(c.shouldInjectChoiceTools({ ...root, labels: { "dsh-orchestrator.role": "orchestrator" } }), true, "非 worker 角色不误判");
});
