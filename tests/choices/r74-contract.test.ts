import { test } from "node:test";
import assert from "node:assert/strict";
import * as choices from "../../shared/choices.ts";
import { fixture, validInput } from "./helpers.ts";

/**
 * R74（派单 200）确认卡片「言简意赅 + 按需展开」两层自包含契约红基线：
 * 共享 schema/常量/存储/视图透传、旧文档无损兼容、inputKey 向后兼容、提示词与工具描述分层约束。
 * 使用命名空间读取新增导出，确保在旧 v0.5.1 上逐条断言失败而不是整文件导入崩溃。
 */
const c = choices as any;

const DETAIL_2000 = "背".repeat(2000);
const DETAIL_2001 = "背".repeat(2001);
const ITEM_DETAIL_600 = "详".repeat(600);
const ITEM_DETAIL_601 = "详".repeat(601);

test("R74 契约: 导出 MAX_CARD_DETAIL_LENGTH=2000 与 MAX_ITEM_DETAIL_LENGTH=600", () => {
  assert.equal(c.MAX_CARD_DETAIL_LENGTH, 2000, "shared/choices.ts 必须导出 MAX_CARD_DETAIL_LENGTH = 2000");
  assert.equal(c.MAX_ITEM_DETAIL_LENGTH, 600, "shared/choices.ts 必须导出 MAX_ITEM_DETAIL_LENGTH = 600");
});

test("R74 契约: 卡片 detail 可选、trim、支持多行分段；≤2000 通过、2001 拒收；空串按未提供处理", () => {
  const without = c.choiceCardInputSchema.safeParse(validInput());
  assert.equal(without.success, true);
  assert.equal(without.data.detail, undefined, "旧调用方不传 detail 时保持缺省");
  assert.equal("detail" in without.data && without.data.detail !== undefined, false);

  const multiline = c.choiceCardInputSchema.safeParse(validInput({ detail: "  第一段背景\n\n第二段依据  " }));
  assert.equal(multiline.success, true, `多行 detail 应通过：${JSON.stringify(multiline.error?.issues)}`);
  assert.equal(multiline.data.detail, "第一段背景\n\n第二段依据", "detail 必须 trim 且保留换行分段");

  const atLimit = c.choiceCardInputSchema.safeParse(validInput({ detail: DETAIL_2000 }));
  assert.equal(atLimit.success, true, "detail 恰为 2000 字必须通过");
  assert.equal(atLimit.data.detail.length, 2000);
  const overLimit = c.choiceCardInputSchema.safeParse(validInput({ detail: DETAIL_2001 }));
  assert.equal(overLimit.success, false, "detail 超过 2000 字必须被 schema 拒收");

  for (const empty of ["", "   ", "\n\n  \t "]) {
    const parsed = c.choiceCardInputSchema.safeParse(validInput({ detail: empty }));
    assert.equal(parsed.success, true, `空/纯空白 detail 不应报错：${JSON.stringify(empty)}`);
    assert.equal(parsed.data.detail === undefined || parsed.data.detail === "", true, "空串/纯空白 detail 按未提供处理或裁剪为空");
  }
});

test("R74 契约: 选项 schema 新增可选 recommended/detail（trim、多行分段、≤600 通过、601 拒收）", () => {
  const legacy = c.choiceCardInputSchema.safeParse(validInput());
  assert.equal(legacy.success, true);
  assert.equal(legacy.data.items[0].recommended, undefined, "旧选项无 recommended 字段保持缺省");
  assert.equal(legacy.data.items[0].detail, undefined, "旧选项无 detail 字段保持缺省");

  const rich = c.choiceCardInputSchema.safeParse(validInput({
    items: [
      { id: "opt-a", label: "推荐方案", description: "一句话结论", recommended: true, detail: "  理由一\n\n理由二  ", defaultChecked: true },
      { id: "opt-b", label: "备选方案", recommended: false, detail: ITEM_DETAIL_600 },
      { id: "opt-c", label: "普通方案" },
    ],
  }));
  assert.equal(rich.success, true, `recommended/detail 新字段应通过：${JSON.stringify(rich.error?.issues)}`);
  assert.equal(rich.data.items[0].recommended, true);
  assert.equal(rich.data.items[0].detail, "理由一\n\n理由二", "选项 detail 必须 trim 且保留换行分段");
  assert.equal(rich.data.items[1].recommended, false);
  assert.equal(rich.data.items[1].detail.length, 600, "选项 detail 恰为 600 字必须通过");
  assert.equal(rich.data.items[2].recommended, undefined);
  assert.equal(rich.data.items[2].detail, undefined);

  const tooLong = c.choiceCardInputSchema.safeParse(validInput({
    items: [{ id: "opt-a", label: "超限", detail: ITEM_DETAIL_601 }],
  }));
  assert.equal(tooLong.success, false, "选项 detail 超过 600 字必须被 schema 拒收");
  const badRecommended = c.choiceCardInputSchema.safeParse(validInput({
    items: [{ id: "opt-a", label: "类型错误", recommended: "yes" }],
  }));
  assert.equal(badRecommended.success, false, "recommended 只接受 boolean");
  const emptyItemDetail = c.choiceCardInputSchema.safeParse(validInput({
    items: [{ id: "opt-a", label: "空详情", detail: "   " }],
  }));
  assert.equal(emptyItemDetail.success, true, "空/纯空白选项 detail 不应报错");
  assert.equal(emptyItemDetail.data.items[0].detail === undefined || emptyItemDetail.data.items[0].detail === "", true);
});

test("R74 契约: 旧文档（已提交/未提交）无新字段无损解析；带 detail/recommended 的新文档完整保留", () => {
  const now = 1_000;
  const legacyCard = {
    cardId: "c-1", inputKey: "k1", title: "旧多选卡",
    groups: [], items: [{ id: "opt-a", label: "A" }, { id: "opt-b", label: "B", description: "旧说明" }],
    actions: [{ id: "send", label: "发送", submitsSelections: true }],
    createdAt: 100, expiresAt: 2_000, submission: null,
  };
  const submittedLegacy = {
    ...legacyCard,
    cardId: "c-2", inputKey: "k2", title: "旧已提交卡", mode: "multi",
    submission: { action: "send", selectedIds: ["opt-a"], messageId: "m1", submittedAt: 500, sendFailed: false },
  };
  const legacyDoc = {
    version: 1, agentId: "a1", nextSeq: 3, archivedAt: null, updatedAt: now,
    cards: { "c-1": legacyCard, "c-2": submittedLegacy },
  };
  const parsedLegacy = c.choicesDocSchema.safeParse(legacyDoc);
  assert.equal(parsedLegacy.success, true, `旧已提交/未提交文档必须无损解析：${JSON.stringify(parsedLegacy.error?.issues)}`);
  const viewLegacy = c.deriveChoiceCardView(parsedLegacy.data.cards["c-1"], 500, false);
  assert.equal(viewLegacy.detail, undefined, "旧卡视图无 detail 字段");
  assert.equal(viewLegacy.items[0].recommended, undefined);
  assert.equal(viewLegacy.items[0].detail, undefined);
  assert.deepEqual(viewLegacy.items, legacyCard.items, "旧选项对象保持原样");
  assert.equal(c.deriveChoiceCardView(parsedLegacy.data.cards["c-2"], 500, false).state, "submitted");

  const newCard = {
    cardId: "c-3", inputKey: "k3", title: "新卡", hint: "简短导语",
    detail: "背景第一段\n\n背景第二段",
    mode: "single", allowNote: false, groups: [],
    items: [
      { id: "opt-a", label: "推荐方案", description: "一句话结论", recommended: true, detail: "推荐理由\n\n第二段" },
      { id: "opt-b", label: "备选方案", recommended: false },
    ],
    actions: [{ id: "send", label: "发送", submitsSelections: true }],
    createdAt: 100, expiresAt: 2_000, submission: null, resolved: null,
  };
  const newDoc = { version: 1, agentId: "a1", nextSeq: 4, archivedAt: null, updatedAt: now, cards: { "c-3": newCard } };
  const parsedNew = c.choicesDocSchema.safeParse(newDoc);
  assert.equal(parsedNew.success, true, `带新字段的文档必须解析通过：${JSON.stringify(parsedNew.error?.issues)}`);
  const stored = parsedNew.data.cards["c-3"];
  assert.equal(stored.detail, "背景第一段\n\n背景第二段");
  assert.equal(stored.items[0].recommended, true);
  assert.equal(stored.items[0].detail, "推荐理由\n\n第二段");
  assert.equal(stored.items[1].recommended, false);
  const viewNew = c.deriveChoiceCardView(stored, 500, false);
  assert.equal(viewNew.detail, "背景第一段\n\n背景第二段", "deriveChoiceCardView 必须透传卡片 detail");
  assert.equal(viewNew.items[0].recommended, true, "视图必须保留选项 recommended");
  assert.equal(viewNew.items[0].detail, "推荐理由\n\n第二段", "视图必须保留选项 detail");
  assert.equal(c.summarizePendingChoices(newDoc, 500).count, 1, "带新字段的待确认文档仍正常计数");
});

test("R74 契约: choiceInputKey 旧 multi 指纹向后兼容，新字段不参与指纹", () => {
  const legacyInput = { ...validInput(), mode: "multi" };
  const parsedLegacy = c.choiceCardInputSchema.parse(legacyInput);
  const expectedOld = [parsedLegacy.title, ...parsedLegacy.items.map((i: any) => i.id), ...parsedLegacy.actions.map((a: any) => a.id)].join("\u0001");
  assert.equal(c.choiceInputKey(parsedLegacy), expectedOld, "旧 multi 无新字段时必须保持 v0.4.1 原指纹格式");

  const rich = c.choiceCardInputSchema.parse(validInput({
    detail: "背景说明",
    items: [
      { id: "opt-a", label: "条目 A", recommended: true, detail: "A 详情" },
      { id: "opt-b", label: "条目 B", defaultChecked: true, detail: "B 详情" },
    ],
  }));
  assert.equal(c.choiceInputKey(rich), expectedOld, "新增 detail/recommended 不改变指纹，历史时间线与旧卡匹配不破坏");

  const singleExpected = `single\u0001${expectedOld}`;
  const single = c.choiceCardInputSchema.parse(validInput({ mode: "single", detail: "背景" }));
  assert.equal(c.choiceInputKey(single), singleExpected, "single 指纹格式不变");
});

test("R74 提示词: buildChoicePrompt 明确自包含分层填写、精简摘要、折叠 detail 上限与 recommended 置顶", () => {
  const prompt = c.buildChoicePrompt([choices.CHOICES_TOOL, "resolve_user_choices"]) ?? "";
  assert.ok(prompt.includes(choices.CHOICES_TOOL));
  for (const token of ["自包含", "分层", "言简意赅", "detail", "2000", "600", "recommended", "置顶"]) {
    assert.ok(prompt.includes(token), `确认卡片提示词必须包含 R74 约束「${token}」: ${prompt}`);
  }
  assert.match(prompt, /title/, "需点名 title 精简");
  assert.match(prompt, /hint/, "需点名 hint 精简");
  assert.match(prompt, /label/, "需点名 item.label 精简");
  assert.match(prompt, /description/, "需点名 item.description 精简");
  assert.match(prompt, /背景|前因后果|利弊/, "需说明背景/利弊放入 detail");
  assert.match(prompt, /默认折叠|折叠/, "需说明 detail 默认折叠");
  assert.match(prompt, /不翻|不看|无需.*聊天|聊天记录/, "需强调用户无需翻聊天记录即可理解拍板");
  assert.ok(prompt.split("\n").length <= 6, `提示词保持 ≤6 行，实际 ${prompt.split("\n").length}`);
  // R50 既有提示词契约不回归。
  for (const token of ["多选", "单选", "文字", "继续执行", "子会话", "AskUserQuestion", "<session-workbench-choices submitted>"]) {
    assert.ok(prompt.includes(token), `R50 既有提示词约束「${token}」不得丢失`);
  }
});

test("R74 工具/服务: request_user_choices 描述分层约束；服务完整透传持久化新字段并返回视图", async () => {
  const f = await fixture();
  try {
    const description = String((f.tool as any).description ?? "");
    for (const token of ["自包含", "分层", "言简意赅", "detail", "2000", "600", "recommended", "置顶"]) {
      assert.ok(description.includes(token), `request_user_choices 工具描述必须包含 R74 约束「${token}」: ${description.slice(0, 200)}…`);
    }
    const injectedPrompt = (f.opened.appendSystemPrompt ?? []).join("\n");
    assert.ok(injectedPrompt.includes("自包含") && injectedPrompt.includes("2000") && injectedPrompt.includes("recommended"), "根会话注入的系统提示词同步包含 R74 分层约束");

    const input: Record<string, any> = validInput({
      title: "R74 服务透传：选择发布方案",
      hint: "今晚灰度还是明早全量？",
      detail: "背景第一段：支付回调改造已在预发演练。\n\n背景第二段：灰度范围小、可快速回滚。",
      items: [
        { id: "opt-a", label: "今晚灰度 5%", description: "风险可控，最快验证", recommended: true, detail: "推荐理由一：影响面小。\n\n推荐理由二：明早全量前可观察一整轮监控。", defaultChecked: true },
        { id: "opt-b", label: "明早全量发布", description: "更稳妥但晚一天", detail: "备选利弊：白天人力充足，但新功能晚一天上线。" },
      ],
      actions: [
        { id: "send_selected", label: "确认方案", kind: "primary", submitsSelections: true },
        { id: "skip_today", label: "暂不决定", kind: "secondary", submitsSelections: false },
      ],
    });
    const res = await f.callTool("a1", input);
    assert.equal(res.ok, true, `创建应成功：${JSON.stringify(res)}`);
    const stored: any = f.paseo.readDoc("a1")!.cards[res.cardId];
    assert.equal(stored.detail, input.detail, "StoredChoiceCard 必须持久化卡片 detail");
    assert.equal(stored.items[0].recommended, true, "必须持久化选项 recommended:true");
    assert.equal(stored.items[0].detail, "推荐理由一：影响面小。\n\n推荐理由二：明早全量前可观察一整轮监控。", "必须持久化选项 detail");
    assert.equal(stored.items[1].recommended, undefined, "未提供的 recommended 不凭空写入");
    assert.equal(stored.items[1].detail, "备选利弊：白天人力充足，但新功能晚一天上线。");

    const got = await f.callControl({ agentId: "a1", action: "get" });
    const view = got.cards.find((card: any) => card.cardId === res.cardId);
    assert.ok(view, "control get 必须返回新卡视图");
    assert.equal(view.detail, input.detail, "ChoiceCardView 必须透传卡片 detail");
    assert.equal(view.items[0].recommended, true);
    assert.equal(view.items[0].detail, "推荐理由一：影响面小。\n\n推荐理由二：明早全量前可观察一整轮监控。");
    assert.deepEqual(view.items.map((i: any) => i.label), ["今晚灰度 5%", "明早全量发布"]);

    // 空串/纯空白 detail 按未提供处理：不落空字段；纯文字问答快捷推荐同样透传 recommended/detail。
    const textInput = {
      title: "R74 纯文字问答透传", mode: "text",
      detail: "   ",
      items: [
        { id: "q1", label: "先发日报，再修缺陷", description: "保持日报节奏", recommended: true, detail: "推荐理由：日报时效性强，缺陷可随后集中修复。" },
        { id: "q2", label: "先修缺陷，日报明早补", detail: "备选理由：缺陷优先，日报顺延。" },
      ],
    };
    const textRes = await f.callTool("a1", textInput);
    assert.equal(textRes.ok, true, JSON.stringify(textRes));
    const textStored: any = f.paseo.readDoc("a1")!.cards[textRes.cardId];
    assert.equal([undefined, ""].includes(textStored.detail), true, "空/纯空白 detail 不落盘有效内容");
    const textView = (await f.callControl({ agentId: "a1", action: "get" })).cards.find((card: any) => card.cardId === textRes.cardId) as any;
    assert.equal(textView.detail === undefined || textView.detail === "", true);
    assert.equal(textView.items[0].recommended, true);
    assert.equal(textView.items[0].detail, "推荐理由：日报时效性强，缺陷可随后集中修复。");
    assert.equal(textView.items[1].recommended, undefined);
    assert.equal(textView.items[1].detail, "备选理由：缺陷优先，日报顺延。");
  } finally {
    await f.dispose();
  }
});
