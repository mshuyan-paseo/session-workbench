import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as choices from "../../shared/choices.ts";
import { createChoiceTools } from "../../server/choices/agent-tools.ts";
import { renderRequirementWakeReminder } from "../../shared/requirement-wake.ts";

const repo = join(import.meta.dirname, "..", "..");
const read = (rel: string) => readFileSync(join(repo, rel), "utf8");

test("R156 纯契约: isLocalDeferPlaceholder 仅把未显式 submitsSelections:true 的 defer secondary 当本地暂缓占位；真实业务 secondary 一律保留", () => {
  const isPlaceholder = (choices as any).isLocalDeferPlaceholder as ((action: any) => boolean) | undefined;
  const findSecondary = (choices as any).findExplicitSecondaryAction as ((actions: any[]) => any) | undefined;
  assert.equal(typeof isPlaceholder, "function", "shared/choices.ts 必须导出 isLocalDeferPlaceholder");
  assert.equal(typeof findSecondary, "function", "shared/choices.ts 必须导出 findExplicitSecondaryAction");

  for (const action of [
    { id: "defer", label: "暂不处理", kind: "secondary" },
    { id: "defer", label: "暂不处理", kind: "secondary", submitsSelections: false },
  ]) {
    assert.equal(isPlaceholder!(action), true, `未声明提交的 defer secondary 是本地占位: ${JSON.stringify(action)}`);
  }
  for (const action of [
    { id: "defer", label: "明确提交的延迟", kind: "secondary", submitsSelections: true },
    { id: "defer", label: "defer 但非 secondary", kind: "primary", submitsSelections: true },
    { id: "defer", label: "未标 kind", kind: undefined },
    { id: "skip_today", label: "今天不发", kind: "secondary", submitsSelections: false },
    { id: "cancel", label: "取消", kind: "secondary" },
    { id: "skip_today", label: "今天不发", kind: "primary", submitsSelections: true },
  ]) {
    assert.equal(isPlaceholder!(action), false, `真实业务/非占位动作绝不等同于本地暂缓: ${JSON.stringify(action)}`);
  }
  const actions = [
    { id: "confirm", label: "确认并继续", kind: "primary", submitsSelections: true },
    { id: "defer", label: "暂不处理", kind: "secondary", submitsSelections: false },
    { id: "skip_today", label: "今天不发", kind: "secondary", submitsSelections: false },
    { id: "cancel", label: "取消", kind: "secondary", submitsSelections: false },
  ];
  assert.deepEqual(findSecondary!(actions)?.id, "skip_today", "混合动作中跳过 defer 占位，首个真实业务 secondary 仍被识别");
  assert.equal(findSecondary!([actions[0], actions[1]]), undefined, "仅 confirm + defer 占位时没有显式业务次动作");
  assert.equal(findSecondary!([actions[1], { id: "defer", label: "显式提交延迟", kind: "secondary", submitsSelections: true }])?.submitsSelections, true, "显式 submitsSelections:true 的 defer 不被当占位");
  assert.equal(findSecondary!([{ id: "cancel", label: "取消", kind: "secondary" }])?.id, "cancel", "旧行动卡「取消」仍为真实业务次动作");
});

test("R156 schema 归一化: request_user_choices 显式携带 defer secondary（含省略 submitsSelections）仍合法，解析后保持本地占位语义；skip_today 保持真实提交语义", () => {
  const parsed = choices.choiceCardInputSchema.parse({
    title: "这份变更要不要暂缓处理？", mode: "single", allowNote: true,
    items: [{ id: "opt-a", label: "保持灰度", defaultChecked: true }],
    actions: [
      { id: "confirm", label: "确认并提交", kind: "primary" },
      { id: "defer", label: "暂不处理", kind: "secondary" },
    ],
  });
  const defer = parsed.actions.find(a => a.id === "defer")!;
  assert.equal(defer.kind, "secondary");
  assert.equal(defer.submitsSelections, false, "secondary 缺省归一化为不提交所选");
  assert.equal((choices as any).isLocalDeferPlaceholder(defer), true);
  assert.equal((choices as any).findExplicitSecondaryAction(parsed.actions), undefined);
  const business = choices.choiceCardInputSchema.parse({
    title: "今天要不要同步？", mode: "single",
    items: [{ id: "opt-a", label: "同步", defaultChecked: true }],
    actions: [
      { id: "confirm", label: "发送所选", kind: "primary", submitsSelections: true },
      { id: "skip_today", label: "今天不发", kind: "secondary", submitsSelections: false },
    ],
  });
  assert.equal((choices as any).isLocalDeferPlaceholder(business.actions[1]), false);
  assert.equal((choices as any).findExplicitSecondaryAction(business.actions)?.id, "skip_today", "PASS 11 / 旧 R50 行动卡「今天不发」仍是显式业务 secondary");
});

test("R157 向后兼容: choices schema 仍接受卡片级与选项级可选 detail 及推荐/描述；旧调用方无需改写，解析不丢失 detail", () => {
  const input = {
    title: "旧调用方仍可传 detail", hint: "历史卡片可无损解析",
    mode: "single", allowNote: true, detail: "  旧背景与依据正文\n第二段  ",
    items: [
      { id: "ok", label: "确认方案", recommended: true, defaultChecked: true, description: "简短说明", detail: "  旧选项详情  " },
      { id: "alt", label: "备选方案" },
    ],
    actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
  };
  const parsed = choices.choiceCardInputSchema.parse(input);
  assert.equal(parsed.detail, "旧背景与依据正文\n第二段");
  assert.equal(parsed.items[0]!.detail, "旧选项详情");
  assert.equal(parsed.items[0]!.recommended, true);
  assert.equal(parsed.items[0]!.description, "简短说明");
  assert.equal("detail" in parsed.items[1]!, false);
  assert.equal(choices.MAX_CARD_DETAIL_LENGTH, 2000);
  assert.equal(choices.MAX_ITEM_DETAIL_LENGTH, 600);
});

test("R156/R157 系统提示词统一: 不再教 AI 传 defer 次动作或把背景/利弊放折叠 detail；明确专注页本地暂不处理、背景直接写回复正文、卡片只填精炼标题/标签/简短说明", () => {
  const prompt = choices.buildChoicePrompt([choices.CHOICES_TOOL, choices.RESOLVE_CHOICES_TOOL])!;
  assert.ok(prompt && prompt.includes("【确认卡片工具规范】"));
  for (const stale of [/可选次动作\s*defer/i, /可选次\s*defer/i, /defer\s*「暂不处理」\s*\(secondary\)/, /背景\s*\/\s*利弊放默认折叠detail/, /默认折叠detail/]) {
    assert.ok(!stale.test(prompt), `系统提示词不得保留旧指引 ${stale}: ${prompt}`);
  }
  assert.match(prompt, /不要额外传defer次动作/);
  assert.match(prompt, /v3专注页底栏自带本地「暂不处理」/);
  assert.match(prompt, /仅退回主会话并保留待处理状态/);
  assert.match(prompt, /明确业务否定\/跳过结果/);
  assert.match(prompt, /业务secondary动作/);
  assert.match(prompt, /背景与利弊直接写在正常聊天回复正文里/);
  assert.match(prompt, /问答专注页会自动完整展示在卡片上方/);
  assert.match(prompt, /只填精炼的title\/hint\/item\.label\/item\.description简短说明/);
});

test("R156/R157 工具描述统一: request_user_choices 删除 defer/折叠 detail 旧要求，保留真实业务 secondary 并引导精炼内容", () => {
  const tools = createChoiceTools(async () => { throw new Error("not used"); });
  const desc = String(tools.find(t => t.name === choices.CHOICES_TOOL)?.description ?? "");
  assert.ok(desc.length > 100);
  for (const stale of [/可选次\s*defer/i, /defer\s*「暂不处理」\s*\(secondary\)/, /背景\/复杂利弊放默认折叠\s*detail/, /默认折叠\s*detail/]) {
    assert.ok(!stale.test(desc), `工具描述不得保留旧指引 ${stale}`);
  }
  assert.match(desc, /不要额外传 defer 次动作/);
  assert.match(desc, /v3 专注页底栏已自带本地「暂不处理」/);
  assert.match(desc, /仅退回主会话并保留待处理状态/);
  assert.match(desc, /明确业务否定\/跳过结果/);
  assert.match(desc, /业务 secondary 动作/);
  assert.match(desc, /背景与复杂利弊直接写在正常聊天回复正文里/);
  assert.match(desc, /自动完整展示在卡片上方/);
  assert.match(desc, /只填精炼的 title\/hint\/item\.label\/item\.description 简短说明/);
  assert.match(desc, /<session-workbench-choices submitted>/);
});

test("R156 需求守卫 waiting 提醒同步统一: 行动确认只推主动作 confirm 并明确不额外传 defer，保留真实业务 secondary 出口", () => {
  const text = renderRequirementWakeReminder({
    action: "remind", emptyWakeIds: [], unassignedRunningChildren: [],
    verdicts: [{ id: "R1", title: "等待用户真机核验", status: "waiting", state: "waiting_without_card", reasonExpired: false, activeChildIds: [], referencedSessionIds: [], expiredSessionIds: [] } as any],
  })!;
  assert.ok(text.includes("request_user_choices") && text.includes("主动作 confirm"));
  assert.ok(!text.includes("可选次动作 defer"));
  assert.ok(!/主动作 confirm \+ 可选次动作 defer/.test(text));
  assert.match(text, /不要额外传 defer 次动作/);
  assert.match(text, /v3 专注页底栏自带本地「暂不处理」/);
  assert.match(text, /仅真实业务否定\/跳过才传对应业务 secondary/);
  assert.match(text, /背景与利弊写在回复正文/);
});

test("R157 源码收口: choice-card 彻底移除 R74/R120 背景、选项详情、说明展开与测宽逻辑；description-overflow 模块已删除；说明自然多行保留断词保护", () => {
  const src = read("client/choices/choice-card.tsx");
  for (const forbidden of [
    "backgroundToggle", "backgroundBlock", "backgroundExpanded", "expandedItemDetails", "expandedItemDescriptions",
    "itemDetailBlock", "detailToggle", "descriptionToggle", "hasBackgroundDetail", "isItemDetailOpen", "isItemDescriptionOpen",
    "descriptionMeasurements", "descriptionWidths", "descriptionRefs", "descriptionToggleRefs", "markDescriptionWidth", "markDescriptionNativeLines",
    "descriptionNeedsToggleFor", "descriptionNeedsExpand", "description-overflow", "CanvasRenderingContext", "measureText", "ResizeObserver", "useLayoutEffect",
    "choice-background-detail", "choice-history-option-review", "选项详情回看", "查看背景与依据", "展开 ▸", "收起 ▾", "详情 ▸",
  ]) {
    assert.equal(src.includes(forbidden), false, `choice-card 不得再包含已退役旧详情/展开实现或文案: ${forbidden}`);
  }
  assert.equal(existsSync(join(repo, "client/choices/description-overflow.ts")), false, "R120 整套说明测宽模块应删除");
  assert.ok(src.includes("overflowWrap") && src.includes("wordBreak") && src.includes("LONG_TOKEN_TEXT_STYLE"), "自然多行说明仍保留长标识符断词/零横溢保护");
  assert.ok(src.includes("...LONG_TOKEN_TEXT_STYLE") || src.includes("... LONG_TOKEN_TEXT_STYLE"), "选项说明无条件应用自然换行与断词保护，不再按展开态切换");
  assert.equal(src.includes("numberOfLines={description"), false, "选项说明不再单行截断");
  const inbox = read("client/qa/qa-inbox.tsx");
  assert.ok(inbox.includes("if (activeCount === 0) return null;"), "R158 胶囊仅在 activeCount===0 即隐藏，不再看 processed.length");
  assert.equal(inbox.includes("activeCount === 0 && view.processed.length"), false, "R158 胶囊隐藏条件不再依赖历史已处理数量（面板内历史回看仍正常使用 processed）");
});
