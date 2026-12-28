import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { ChoiceCardSurface } from "../../client/choices/choice-card";
import { registerChoiceTimeline } from "../../client/choices/timeline";
import { CHOICES_METADATA_KEY, choiceInputKey } from "../../shared/choices";
import { QA_FOCUS_SCREEN_ID } from "../../shared/qa-contract";

/**
 * R183 结构回归：主聊天区时间线 ChoiceCard 收轻为苹果风紧凑摘要卡 + 一键直达问答面板；
 * 真实 registerChoiceTimeline 工厂闭包透传 openScreen；真实 ChoiceCard 读取 metadata 权威状态；
 * 问答专注页内完整 ChoiceCardSurface 表单零回归（正向控制）。
 */
const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    border: "rgba(26, 26, 30, 0.063)", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { base: 14, sm: 12 },
} as any;
const wide = { compact: false, platform: "web" } as any;
const compact = { compact: true, platform: "ios" } as any;
const host = { id: "host-x", label: "Host X" } as any;
const NOW = Date.now();
const CALL_ID = "call-r183";

function makeInput(over: Record<string, any> = {}) {
  return {
    title: "请确认今晚发布窗口",
    hint: "长提示只属于问答面板，不应出现在主聊天区摘要",
    mode: "multi",
    allowNote: true,
    notePlaceholder: "补充你的理由",
    groups: [],
    items: [
      { id: "opt-a", label: "今晚 22:00 灰度", description: "长说明留在问答面板完整表单里" },
      { id: "opt-b", label: "明早 10:00 全量" },
      { id: "opt-c", label: "延后到下周一" },
      { id: "opt-d", label: "只在白天发布" },
    ],
    actions: [
      { id: "confirm", label: "确认并提交", kind: "primary", submitsSelections: true },
      { id: "skip_today", label: "今天不发", kind: "secondary", submitsSelections: false },
    ],
    ...over,
  } as any;
}

function docFor(input: any, cardOver: Record<string, any> = {}, docOver: Record<string, any> = {}) {
  const mode = input.mode ?? "multi";
  const card = {
    cardId: "c-1",
    inputKey: choiceInputKey(input),
    title: input.title,
    ...(input.hint !== undefined ? { hint: input.hint } : {}),
    mode,
    allowNote: input.allowNote ?? false,
    ...(input.notePlaceholder !== undefined ? { notePlaceholder: input.notePlaceholder } : {}),
    groups: input.groups ?? [],
    items: input.items ?? [],
    actions: input.actions ?? [],
    createdAt: NOW - 1000,
    expiresAt: NOW + 600_000,
    submission: null,
    resolved: null,
    ...cardOver,
  };
  return {
    version: 1,
    agentId: "a1",
    nextSeq: 2,
    archivedAt: null,
    updatedAt: NOW,
    cards: { [card.cardId]: card },
    ...docOver,
  };
}

function setAgent(doc: any) {
  harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata: { [CHOICES_METADATA_KEY]: doc } }] as any;
}

function captureTimeline(openScreen?: any) {
  const defs: any[] = [];
  const client: any = {
    addTimelineRenderer(def: any) { defs.push(def); return () => {}; },
    addTimelineTransformer() { return () => {}; },
  };
  if (openScreen !== undefined) client.openScreen = openScreen;
  const cleanup = registerChoiceTimeline(client);
  expect(defs.length).toBe(1);
  return { Component: defs[0].Component, cleanup };
}

async function renderTimeline(Component: any, input: any, layout = wide) {
  const data = { inputKey: choiceInputKey(input), input, callId: CALL_ID };
  return renderStructure(h(Component, {
    agentId: "a1",
    item: { type: "plugin", kind: "session-workbench-choices", version: 1, data },
    timestamp: new Date(NOW),
    host,
    theme,
    layout,
  } as any));
}

function byTestID(r: any, testID: string) {
  return r.root.findAll((n: any) => n.props?.testID === testID);
}
function flatStyle(node: any): Record<string, any> {
  const style = typeof node.props.style === "function" ? node.props.style({ pressed: false }) : node.props.style;
  return Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : (style ?? {});
}
function texts(r: any): string[] {
  return r.root.findAll((n: any) => n.type === "Text").map((n: any) => [].concat(n.props.children ?? []).join("")).filter(Boolean);
}
function pressableByLabel(r: any, label: string) {
  return r.root.findAll((n: any) => n.type === "Pressable" && n.props?.accessibilityLabel === label && typeof n.props?.onPress === "function")[0];
}
async function press(node: any) {
  await act(async () => { await node.props.onPress(); });
}
function expectNoLegacyTimelineChrome(r: any) {
  expect(r.root.findAll((n: any) => n.type === "ScrollView").length, "主聊天区不得再有内部 ScrollView 限高滚动").toBe(0);
  expect(r.root.findAll((n: any) => n.type === "TextInput").length, "主聊天区不得再有补充说明/回答 TextInput").toBe(0);
  expect(r.root.findAll((n: any) => n.props?.accessibilityRole === "checkbox" || n.props?.accessibilityRole === "radio").length, "主聊天区不再渲染选项清单").toBe(0);
  expect(r.root.findAll((n: any) => typeof n.props?.testID === "string" && n.props.testID.startsWith("choice-scroll-")).length).toBe(0);
  expect(r.root.findAll((n: any) => typeof n.props?.testID === "string" && n.props.testID.startsWith("choice-box-")).length).toBe(0);
  const joined = texts(r).join("\n");
  for (const retired of ["已选 ", "全选", "清空", "发送所选", "确认并提交", "今天不发", "补充说明（可选）", "下方还有内容", "展开全部"]) {
    expect(joined, `主聊天区不得再出现旧整卡文案: ${retired}`).not.toContain(retired);
  }
  expect(r.root.findAll((n: any) => n.type === "Pressable" && (n.props?.accessibilityLabel === "重试" || n.props?.accessibilityLabel === "发送所选")).length, "主聊天区不得再有旧式提交/重试方框按钮").toBe(0);
}

beforeEach(() => {
  resetHarness();
});

test("R183 结构 待处理多选: 真实 registerChoiceTimeline 闭包透传 openScreen；紧凑摘要卡 surface1/14px/11×13、无嵌套滚动/无输入框/无泥灰方框，点药丸一步打开问答专注页", async () => {
  const input = makeInput();
  setAgent(docFor(input));
  const openScreen = vi.fn();
  const { Component, cleanup } = captureTimeline(openScreen);
  const r = await renderTimeline(Component, input, wide);
  cleanup();
  const root = byTestID(r, `choice-card-${CALL_ID}`)[0];
  expect(root, "保留既有时间线根 testID").toBeTruthy();
  const rootStyle = flatStyle(root);
  expect(rootStyle.backgroundColor).toBe(theme.colors.surface1);
  expect(rootStyle.borderWidth).toBe(1);
  expect(rootStyle.borderColor).toBe(theme.colors.border);
  expect(rootStyle.borderRadius).toBe(14);
  expect(rootStyle.paddingVertical).toBe(11);
  expect(rootStyle.paddingHorizontal).toBe(13);
  expect(rootStyle.flexDirection).toBe("row");
  expect(rootStyle.alignItems).toBe("center");

  const joined = texts(r).join("\n");
  expect(joined).toContain("请确认今晚发布窗口");
  expect(joined).toContain("待确认 · 多选 4 项");
  expect(joined).toContain("去问答处理 →");
  expect(joined).not.toContain("长提示只属于问答面板");
  expect(joined).not.toContain("今晚 22:00 灰度");
  expectNoLegacyTimelineChrome(r);

  const title = byTestID(r, `choice-timeline-title-${CALL_ID}`)[0];
  expect(title.props.numberOfLines).toBe(2);
  expect(flatStyle(title).fontWeight).toBe("600");
  expect(flatStyle(title).color).toBe(theme.colors.foreground);
  const subtitle = byTestID(r, `choice-timeline-subtitle-${CALL_ID}`)[0];
  expect(joined).toContain("待确认 · 多选 4 项");
  expect(flatStyle(subtitle).color).toBe(theme.colors.foregroundMuted);

  const pill = pressableByLabel(r, "去问答处理 →");
  expect(pill, "右侧唯一圆润药丸").toBeTruthy();
  const pillStyle = flatStyle(pill);
  expect(pillStyle.borderRadius).toBe(999);
  expect(pillStyle.backgroundColor).toBe(theme.colors.accent);
  expect(pillStyle.minHeight).toBe(30);
  expect(pillStyle.opacity).toBe(1);
  expect(pill.props.disabled).toBeFalsy();
  expect(pill.props.accessibilityState?.disabled).not.toBe(true);
  const pillText = pill.findAll((n: any) => n.type === "Text")[0];
  expect(flatStyle(pillText).color).toBe(theme.colors.accentForeground);
  expect(r.root.findAll((n: any) => n.type === "Pressable").length, "主聊天区待处理仅一个药丸").toBe(1);

  await press(pill);
  expect(openScreen).toHaveBeenCalledTimes(1);
  expect(openScreen).toHaveBeenCalledWith({ screenId: QA_FOCUS_SCREEN_ID, params: { agentId: "a1" } });
});

test("R183 结构 单选/文字问答副信息: 单选显示「待确认 · 单选 3 项」，文字问答显示「待回答 · 文字问答」，均无输入框/选项/内部滚动", async () => {
  const singleInput = makeInput({
    title: "请拍板发布方案",
    mode: "single",
    items: [
      { id: "plan-a", label: "方案 A：今晚灰度" },
      { id: "plan-b", label: "方案 B：明早全量" },
      { id: "plan-c", label: "方案 C：延后" },
    ],
    actions: [{ id: "confirm_plan", label: "确认方案", kind: "primary", submitsSelections: true }],
  });
  setAgent(docFor(singleInput));
  const openScreen = vi.fn();
  const first = captureTimeline(openScreen);
  const r1 = await renderTimeline(first.Component, singleInput, compact);
  first.cleanup();
  expect(texts(r1).join("\n")).toContain("待确认 · 单选 3 项");
  expectNoLegacyTimelineChrome(r1);
  expect(flatStyle(pressableByLabel(r1, "去问答处理 →")).minHeight).toBe(36);
  await press(pressableByLabel(r1, "去问答处理 →"));
  expect(openScreen).toHaveBeenCalledWith({ screenId: QA_FOCUS_SCREEN_ID, params: { agentId: "a1" } });

  const textInput = makeInput({
    title: "今天优先推进什么？",
    mode: "text",
    allowNote: true,
    items: [{ id: "q1", label: "先发日报" }],
    actions: [{ id: "submit", label: "提交回答", kind: "primary", submitsSelections: true }],
  });
  setAgent(docFor(textInput));
  const openScreen2 = vi.fn();
  const second = captureTimeline(openScreen2);
  const r2 = await renderTimeline(second.Component, textInput, wide);
  second.cleanup();
  expect(texts(r2).join("\n")).toContain("待回答 · 文字问答");
  expectNoLegacyTimelineChrome(r2);
  const pill = pressableByLabel(r2, "去问答处理 →");
  expect(pill).toBeTruthy();
  expect(flatStyle(pill).minHeight).toBe(30);
  await press(pill);
  expect(openScreen2).toHaveBeenCalledWith({ screenId: QA_FOCUS_SCREEN_ID, params: { agentId: "a1" } });
});

test("R183 结构 发送失败: 醒目浅红副信息「发送失败 · 点右侧重试」+「去重试 →」药丸仍直达问答专注页重试，不再有旧式摘要/重试按钮", async () => {
  const input = makeInput();
  setAgent(docFor(input, {
    submission: {
      action: "confirm", selectedIds: ["opt-a", "opt-b"], note: "失败前已勾选两项",
      messageId: "m-r183", submittedAt: NOW - 500, sendFailed: true, delivery: "failed",
    },
  }));
  const openScreen = vi.fn();
  const { Component, cleanup } = captureTimeline(openScreen);
  const r = await renderTimeline(Component, input, wide);
  cleanup();
  const joined = texts(r).join("\n");
  expect(joined).toContain("请确认今晚发布窗口");
  expect(joined).toContain("发送失败 · 点右侧重试");
  expect(joined).toContain("去重试 →");
  expect(joined).not.toContain("今晚 22:00 灰度");
  expect(joined).not.toContain("失败前已勾选两项");
  expectNoLegacyTimelineChrome(r);
  const subtitle = byTestID(r, `choice-timeline-subtitle-${CALL_ID}`)[0];
  expect(flatStyle(subtitle).color).toBe(theme.colors.statusDanger);
  expect(flatStyle(subtitle).fontWeight).toBe("600");
  const pill = pressableByLabel(r, "去重试 →");
  expect(pill).toBeTruthy();
  expect(flatStyle(pill).backgroundColor).toBe(theme.colors.accent);
  expect(flatStyle(pill).borderRadius).toBe(999);
  expect(flatStyle(pill).opacity).toBe(1);
  expect(pressableByLabel(r, "重试")).toBeUndefined();
  await press(pill);
  expect(openScreen).toHaveBeenCalledTimes(1);
  expect(openScreen).toHaveBeenCalledWith({ screenId: QA_FOCUS_SCREEN_ID, params: { agentId: "a1" } });
});

test("R183/R204 结构 终态回执: submitted/resolved/expired/archived 默认仍收为单行浅灰回执条（surface1 轻框，桌面 36px / 手机 40px），仅唯一展开/收起开关，零详情零滚动零输入", async () => {
  const input = makeInput();
  const submitted = {
    action: "confirm", selectedIds: ["opt-a", "opt-b"], note: "长备注不应出现在回执",
    messageId: "m-r183", submittedAt: NOW - 200, sendFailed: false, delivery: "sent",
  };
  const cases: Array<{ state: string; cardOver?: any; docOver?: any; expected: string }> = [
    { state: "submitted", cardOver: { submission: submitted }, expected: "✓ 已提交：今晚 22:00 灰度、明早 10:00 全量" },
    { state: "resolved", cardOver: { resolved: { at: NOW - 100, reason: "withdrawn" } }, expected: "已撤回" },
    { state: "expired", cardOver: { expiresAt: NOW - 1000 }, expected: "已过期" },
    { state: "archived", docOver: { archivedAt: NOW - 100 }, expected: "会话已归档" },
  ];
  for (const item of cases) {
    setAgent(docFor(input, item.cardOver ?? {}, item.docOver ?? {}));
    const openScreen = vi.fn();
    const { Component, cleanup } = captureTimeline(openScreen);
    for (const layout of [wide, compact]) {
      const r = await renderTimeline(Component, input, layout);
      const root = byTestID(r, `choice-card-${CALL_ID}`)[0];
      const style = flatStyle(root);
      expect(style.backgroundColor, `${item.state} 浅灰 surface1 底色`).toBe(theme.colors.surface1);
      expect(style.borderWidth, `${item.state} 1px 轻框`).toBe(1);
      expect(style.borderColor).toBe(theme.colors.border);
      expect(style.borderRadius).toBe(14);
      expect(style.minHeight, `${item.state} 高度约束`).toBe(layout === compact ? 40 : 36);
      // R204：padding 落在可点击的整行 Pressable 上（触控高度 ≥36/40），根节点继续承担浅灰外观与最小高度。
      const toggles = r.root.findAll((n: any) => n.props?.testID === `choice-timeline-receipt-toggle-${CALL_ID}`);
      expect(toggles, `${item.state} 唯一 toggle`).toHaveLength(1);
      const toggle = toggles[0];
      const toggleStyle = flatStyle(toggle);
      expect(toggle.props.accessibilityRole).toBe("button");
      expect(toggle.props.accessibilityState).toEqual({ expanded: false });
      expect(toggleStyle.minHeight).toBe(layout === compact ? 40 : 36);
      expect(toggleStyle.paddingVertical).toBe(8);
      expect(toggleStyle.paddingHorizontal).toBe(13);
      expect(toggleStyle.flexDirection).toBe("row");
      expect(toggleStyle.alignItems).toBe("center");
      const joined = texts(r).join("\n");
      expect(joined).toBe(item.expected);
      expect(joined).not.toContain("长备注不应出现在回执");
      expect(joined).not.toContain("确认并提交");
      const receipt = byTestID(r, `choice-timeline-receipt-${CALL_ID}`)[0];
      expect(receipt.props.numberOfLines, "回执必须单行").toBe(1);
      expect(flatStyle(receipt).color).toBe(theme.colors.foregroundMuted);
      expect(r.root.findAll((n: any) => n.type === "Pressable").length, "终态仅唯一展开/收起开关，零旧式动作按钮").toBe(1);
      expect(r.root.findAll((n: any) => n.props?.testID === `choice-timeline-receipt-detail-${CALL_ID}`).length, "默认折叠零详情").toBe(0);
      expect(r.root.findAll((n: any) => n.type === "ScrollView").length).toBe(0);
      expect(r.root.findAll((n: any) => n.type === "TextInput").length).toBe(0);
      expectNoLegacyTimelineChrome(r);
    }
    cleanup();
    expect(openScreen).not.toHaveBeenCalled();
  }
});

test("R183 结构 发送中在途: 仍为紧凑摘要并显示「发送中…」，绝不显示已提交/发送失败/旧式提交或重试按钮", async () => {
  const input = makeInput();
  setAgent(docFor(input, {
    submission: {
      action: "confirm", selectedIds: ["opt-a"], note: "在途备注",
      messageId: "m-r183", submittedAt: NOW - 300, sendFailed: false, delivery: "pending",
    },
  }));
  const openScreen = vi.fn();
  const { Component, cleanup } = captureTimeline(openScreen);
  const r = await renderTimeline(Component, input, wide);
  cleanup();
  const joined = texts(r).join("\n");
  expect(joined).toContain("请确认今晚发布窗口");
  expect(joined).toContain("发送中…");
  expect(joined).not.toContain("✓ 已提交");
  expect(joined).not.toContain("发送失败");
  expect(joined).not.toContain("发送所选 · 1 项");
  expect(joined).not.toContain("在途备注");
  expectNoLegacyTimelineChrome(r);
  const sendingSubtitle = byTestID(r, `choice-timeline-subtitle-${CALL_ID}`)[0];
  expect(flatStyle(sendingSubtitle).color, "发送中副信息不得使用 accent 前景色，改用中性 foregroundMuted 令牌").toBe(theme.colors.foregroundMuted);
  expect(pressableByLabel(r, "重试")).toBeUndefined();
  expect(pressableByLabel(r, "发送所选")).toBeUndefined();
  await press(pressableByLabel(r, "去问答处理 →"));
  expect(openScreen).toHaveBeenCalledWith({ screenId: QA_FOCUS_SCREEN_ID, params: { agentId: "a1" } });
});

test("R183 结构 极端老宿主兜底: 无 openScreen 或 openScreen 抛错时点击药丸安全不崩、样式不灰不禁用", async () => {
  const input = makeInput();
  setAgent(docFor(input));
  for (const openScreen of [undefined, () => { throw new Error("legacy host cannot route"); }]) {
    const { Component, cleanup } = captureTimeline(openScreen);
    const r = await renderTimeline(Component, input, compact);
    cleanup();
    const pill = pressableByLabel(r, "去问答处理 →");
    expect(pill).toBeTruthy();
    expect(flatStyle(pill).opacity).toBe(1);
    expect(flatStyle(pill).backgroundColor).toBe(theme.colors.accent);
    await expect(press(pill)).resolves.toBeUndefined();
    expect(texts(r).join("\n")).toContain("待确认 · 多选 4 项");
  }
});

test("R183 守卫 问答专注页完整 ChoiceCardSurface（focusMode=true）零回归：仍渲染完整选项清单、备注输入框与全部交互", async () => {
  const input = makeInput();
  const stored = docFor(input).cards["c-1"];
  const view = {
    ...stored,
    cardId: "c-1",
    state: "awaiting",
    submission: null,
    resolved: null,
  };
  const r = await renderStructure(h(ChoiceCardSurface, {
    agentId: "a1", hostId: "h", view, interactive: true, testID: "r183-focus-guard", theme, layout: wide,
    hideActionBar: true, plainChrome: true,
  } as any));
  expect(r.root.findAll((n: any) => n.type === "ScrollView").length).toBeGreaterThan(0);
  expect(r.root.findAll((n: any) => n.props?.accessibilityRole === "checkbox").length).toBe(4);
  const noteInput = r.root.findAll((n: any) => n.type === "TextInput" && n.props?.accessibilityLabel === "补充说明")[0];
  expect(noteInput, "专注页仍保留完整备注输入框").toBeTruthy();
  expect(noteInput.props.editable).toBe(true);
  expect(texts(r).join("\n")).toContain("长说明留在问答面板完整表单里");
  expect(texts(r).join("\n")).toContain("补充说明（可选）");
});
