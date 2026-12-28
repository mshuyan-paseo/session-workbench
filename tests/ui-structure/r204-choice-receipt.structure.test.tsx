import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { renderStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { registerChoiceTimeline } from "../../client/choices/timeline";
import { CHOICES_METADATA_KEY, choiceInputKey, defaultTextActions } from "../../shared/choices";

/**
 * R204 block 1.2: answered timeline ChoiceCard receipt can expand/collapse read-only full details.
 *  - default stays a compact single-line receipt (surface1 light border, desktop 36 / mobile 40 min height);
 *  - toggle is a real Pressable with role=button + accessibilityState.expanded and ChevronDown/ChevronUp;
 *  - expanded details reuse view only: title/hint, all grouped items (selected marker, recommended badge,
 *    multi-line description with long-token wrapping), full note/answer text, final action/reason + time;
 *  - local useState only: zero metadata writes, zero RPC, historical docs render without migration.
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    border: "rgba(26, 26, 30, 0.063)", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { base: 14, sm: 12, lg: 16 },
} as any;
const wide = { compact: false, platform: "web" } as any;
const compact = { compact: true, platform: "ios" } as any;
const host = { id: "host-r204", label: "Host R204" } as any;
const NOW = Date.now();
const CALL_ID = "call-r204-receipt";
const LONG_TOKEN = "super_long_identifier_segment_without_any_break_opportunity_0123456789abcdefghijklmnopqrstuvwxyz";

function makeInput(over: Record<string, any> = {}) {
  return {
    title: "发布窗口终审确认",
    hint: "请确认后提交；长提示只应在展开详情的只读回看中出现",
    mode: "multi",
    allowNote: true,
    notePlaceholder: "补充发布理由",
    groups: [
      { id: "tonight", label: "今晚窗口" },
      { id: "tomorrow", label: "明日窗口" },
    ],
    items: [
      { id: "opt-a", label: "今晚 22:00 灰度", description: `第一行说明\n第二行超长标识 ${LONG_TOKEN}`, recommended: true, groupId: "tonight" },
      { id: "opt-b", label: "今晚 23:00 回滚", description: "保留回滚窗口", groupId: "tonight" },
      { id: "opt-c", label: "明早 10:00 全量", description: "次日全量发布说明", groupId: "tomorrow" },
      { id: "opt-d", label: "未分组补充项", description: "未分组项说明" },
    ],
    actions: [
      { id: "confirm", label: "确认发布", kind: "primary", submitsSelections: true },
      { id: "hold", label: "暂缓发布", kind: "secondary", submitsSelections: false },
    ],
    ...over,
  } as any;
}

function docFor(input: any, cardOver: Record<string, any> = {}, docOver: Record<string, any> = {}) {
  const card = {
    cardId: "c-r204",
    inputKey: choiceInputKey(input),
    title: input.title,
    ...(input.hint !== undefined ? { hint: input.hint } : {}),
    mode: input.mode ?? "multi",
    allowNote: input.allowNote ?? false,
    ...(input.notePlaceholder !== undefined ? { notePlaceholder: input.notePlaceholder } : {}),
    groups: input.groups ?? [],
    items: input.items ?? [],
    actions: input.actions ?? [],
    createdAt: NOW - 5000,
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
  harness.clientState.agents = [{
    id: "a1", workspaceId: "w1", title: "会话", status: "idle",
    metadata: { [CHOICES_METADATA_KEY]: doc },
  }] as any;
}

function captureTimeline() {
  const defs: any[] = [];
  const client: any = {
    addTimelineRenderer(def: any) { defs.push(def); return () => {}; },
    addTimelineTransformer() { return () => {}; },
  };
  const cleanup = registerChoiceTimeline(client);
  expect(defs.length).toBe(1);
  return { Component: defs[0].Component, cleanup };
}

async function renderTimeline(Component: any, input: any, layout = wide) {
  const data = { inputKey: choiceInputKey(input), input, callId: CALL_ID };
  return renderStructure(h(Component, {
    agentId: "a1",
    item: { type: "plugin", kind: "session-workbench-choices", version: 1, data },
    timestamp: new Date(NOW), host, theme, layout,
  } as any));
}

function byTestID(r: any, testID: string) {
  return r.root.findAll((n: any) => n.props?.testID === testID);
}
function one(r: any, testID: string) {
  const nodes = byTestID(r, testID);
  expect(nodes.length, `${testID} should exist`).toBeGreaterThanOrEqual(1);
  return nodes[0]!;
}
function flatStyle(node: any): Record<string, any> {
  const style = typeof node.props.style === "function" ? node.props.style({ pressed: false }) : node.props.style;
  return Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : (style ?? {});
}
function textOf(node: any): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node.children ?? []).map(textOf).join("");
}
function texts(r: any): string[] {
  return r.root.findAll((n: any) => n.type === "Text").map((n: any) => textOf(n)).filter(Boolean);
}
function iconsNamed(r: any, name: string) {
  return r.root.findAll((n: any) => n.type === "Icon" && n.props?.name === name);
}
async function press(node: any) {
  await act(async () => { await node.props.onPress(); });
}

beforeEach(() => resetHarness());

test("R204 结构 已答卡片：默认紧凑单行回执 + 可点击展开/收起完整只读详情（标题/提示/分组选项/选中/推荐/多行说明/备注原文/终态动作时间）", async () => {
  const input = makeInput();
  const note = `第一段补充理由\n第二段含标识 ${LONG_TOKEN}\n第三段保持原文`;
  const doc = docFor(input, {
    submission: { action: "confirm", selectedIds: ["opt-a", "opt-c"], note, messageId: "m-r204", submittedAt: NOW - 200, sendFailed: false, delivery: "sent" },
  });
  const snapshot = structuredClone(doc);
  setAgent(doc);
  const { Component, cleanup } = captureTimeline();
  const r = await renderTimeline(Component, input, wide);
  try {
    const root = one(r, `choice-card-${CALL_ID}`);
    const toggle = one(r, `choice-timeline-receipt-toggle-${CALL_ID}`);
    const receipt = one(r, `choice-timeline-receipt-${CALL_ID}`);
    expect(root.type).toBe("View");
    const rootStyle = flatStyle(root);
    expect(rootStyle.backgroundColor).toBe(theme.colors.surface1);
    expect(rootStyle.borderWidth).toBe(1);
    expect(rootStyle.borderColor).toBe(theme.colors.border);
    expect(rootStyle.borderRadius).toBe(14);
    expect(rootStyle.minHeight).toBe(36);
    expect(toggle.type).toBe("Pressable");
    expect(toggle.props.accessibilityRole).toBe("button");
    expect(toggle.props.accessibilityState).toEqual({ expanded: false });
    expect(toggle.props.accessibilityLabel).toContain("展开");
    const toggleStyle = flatStyle(toggle);
    expect(toggleStyle.minHeight).toBe(36);
    expect(toggleStyle.paddingVertical).toBe(8);
    expect(toggleStyle.paddingHorizontal).toBe(13);
    expect(toggleStyle.flexDirection).toBe("row");
    expect(toggleStyle.alignItems).toBe("center");
    expect(receipt.type).toBe("Text");
    expect(receipt.props.numberOfLines).toBe(1);
    expect(flatStyle(receipt).color).toBe(theme.colors.foregroundMuted);
    expect(texts(r)).toEqual(["✓ 已提交：今晚 22:00 灰度、明早 10:00 全量"]);
    expect(iconsNamed(r, "ChevronDown").length).toBe(1);
    expect(iconsNamed(r, "ChevronUp").length).toBe(0);
    expect(byTestID(r, `choice-timeline-receipt-detail-${CALL_ID}`).length).toBe(0);
    expect(r.root.findAll((n: any) => n.type === "ScrollView").length).toBe(0);
    expect(r.root.findAll((n: any) => n.type === "TextInput").length).toBe(0);

    await press(toggle);
    const expandedToggle = one(r, `choice-timeline-receipt-toggle-${CALL_ID}`);
    expect(expandedToggle.props.accessibilityState).toEqual({ expanded: true });
    expect(expandedToggle.props.accessibilityLabel).toContain("收起");
    expect(iconsNamed(r, "ChevronUp").length).toBe(1);
    expect(iconsNamed(r, "ChevronDown").length).toBe(0);
    const detail = one(r, `choice-timeline-receipt-detail-${CALL_ID}`);
    const joined = textOf(detail);
    for (const token of [
      "发布窗口终审确认", "请确认后提交；长提示只应在展开详情的只读回看中出现",
      "今晚窗口", "明日窗口",
      "今晚 22:00 灰度", "今晚 23:00 回滚", "明早 10:00 全量", "未分组补充项",
      "第一行说明\n第二行超长标识 " + LONG_TOKEN, "保留回滚窗口", "次日全量发布说明", "未分组项说明",
      "推荐", note,
    ]) {
      expect(joined, `展开详情缺 ${token}`).toContain(token);
    }
    const positions = ["今晚窗口", "今晚 22:00 灰度", "今晚 23:00 回滚", "明日窗口", "明早 10:00 全量", "未分组补充项"].map(token => joined.indexOf(token));
    expect(positions.every(index => index >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);

    expect(one(r, "choice-receipt-title-" + CALL_ID).props.children).toBe("发布窗口终审确认");
    expect(textOf(one(r, "choice-receipt-hint-" + CALL_ID))).toBe("请确认后提交；长提示只应在展开详情的只读回看中出现");
    expect(one(r, "choice-receipt-group-tonight").props.children).toBe("今晚窗口");
    expect(one(r, "choice-receipt-group-tomorrow").props.children).toBe("明日窗口");
    expect(one(r, "choice-receipt-selected-opt-a")).toBeTruthy();
    expect(one(r, "choice-receipt-selected-opt-c")).toBeTruthy();
    expect(byTestID(r, "choice-receipt-selected-opt-b").length).toBe(0);
    expect(byTestID(r, "choice-receipt-selected-opt-d").length).toBe(0);
    expect(one(r, "choice-receipt-selected-opt-a").props.accessibilityLabel).toContain("已选");
    const recommended = one(r, "choice-receipt-recommended-opt-a");
    expect(textOf(recommended)).toBe("推荐");
    expect(byTestID(r, "choice-receipt-recommended-opt-b").length).toBe(0);
    const descA = one(r, "choice-receipt-description-opt-a");
    expect(descA.props.numberOfLines).toBeUndefined();
    expect(textOf(descA)).toBe(`第一行说明\n第二行超长标识 ${LONG_TOKEN}`);
    const descStyle = flatStyle(descA);
    expect(descStyle.overflowWrap).toBe("anywhere");
    expect(descStyle.wordBreak).toBe("break-word");
    expect(descStyle.minWidth).toBe(0);
    const labelA = one(r, "choice-receipt-label-opt-a");
    expect(flatStyle(labelA).overflowWrap).toBe("anywhere");
    expect(flatStyle(labelA).fontWeight).toBe("600");
    const noteNode = one(r, "choice-receipt-note-" + CALL_ID);
    expect(textOf(noteNode)).toBe(note);
    expect(noteNode.props.numberOfLines).toBeUndefined();
    expect(flatStyle(noteNode).overflowWrap).toBe("anywhere");
    const footer = one(r, "choice-receipt-footer-" + CALL_ID);
    const footerText = textOf(footer);
    expect(footerText).toContain("已提交");
    expect(footerText).toContain("确认发布");
    expect(footerText).toContain("提交时间");
    expect(flatStyle(footer).overflowWrap).toBe("anywhere");
    // 只读详情：没有输入框/选项控件/新的按钮（唯一 Pressable 仍是整卡展开收起开关）。
    expect(r.root.findAll((n: any) => n.type === "TextInput").length).toBe(0);
    expect(r.root.findAll((n: any) => n.type === "ScrollView").length).toBe(0);
    const pressables = r.root.findAll((n: any) => n.type === "Pressable");
    expect(pressables).toHaveLength(1);
    expect(pressables[0].props.testID).toBe(`choice-timeline-receipt-toggle-${CALL_ID}`);
    expect(r.root.findAll((n: any) => n.props?.accessibilityRole === "checkbox" || n.props?.accessibilityRole === "radio").length).toBe(0);
    // 零 RPC、零 metadata 改写：交互只属于组件本地 useState。
    await press(expandedToggle);
    expect(byTestID(r, `choice-timeline-receipt-detail-${CALL_ID}`).length).toBe(0);
    expect(one(r, `choice-timeline-receipt-toggle-${CALL_ID}`).props.accessibilityState).toEqual({ expanded: false });
    expect(texts(r)).toEqual(["✓ 已提交：今晚 22:00 灰度、明早 10:00 全量"]);
    expect(iconsNamed(r, "ChevronDown").length).toBe(1);
    expect(harness.rpcCalls).toEqual([]);
    expect((doc as any).cards["c-r204"]).toEqual(snapshot.cards["c-r204"]);
    expect(doc).toEqual(snapshot);
  } finally {
    cleanup();
  }
});

test("R204 结构 已答卡片：手机紧凑触控高度 ≥40；无备注时仅展示选择；长 token/多行均不截断", async () => {
  const input = makeInput({ hint: undefined, groups: [], items: [
    { id: "only-a", label: "单一项" + LONG_TOKEN, description: "自然多行一\n自然多行二\n" + LONG_TOKEN, recommended: true },
    { id: "only-b", label: "第二项" },
  ] });
  setAgent(docFor(input, {
    submission: { action: "hold", selectedIds: [], messageId: "m-r204-mobile", submittedAt: NOW - 100, sendFailed: false, delivery: "sent" },
  }));
  const { Component, cleanup } = captureTimeline();
  const r = await renderTimeline(Component, input, compact);
  try {
    const root = one(r, `choice-card-${CALL_ID}`);
    expect(flatStyle(root).minHeight).toBe(40);
    const toggle = one(r, `choice-timeline-receipt-toggle-${CALL_ID}`);
    expect(flatStyle(toggle).minHeight).toBe(40);
    await press(toggle);
    const detail = one(r, `choice-timeline-receipt-detail-${CALL_ID}`);
    const joined = textOf(detail);
    expect(joined).toContain("单一项" + LONG_TOKEN);
    expect(joined).toContain("自然多行一\n自然多行二\n" + LONG_TOKEN);
    expect(joined).toContain("推荐");
    expect(byTestID(r, "choice-receipt-hint-" + CALL_ID).length).toBe(0);
    expect(byTestID(r, "choice-receipt-note-" + CALL_ID).length).toBe(0);
    expect(byTestID(r, "choice-receipt-selected-only-a").length).toBe(0);
    expect(textOf(one(r, "choice-receipt-footer-" + CALL_ID))).toContain("暂缓发布");
    expect(textOf(one(r, "choice-receipt-footer-" + CALL_ID))).toContain("暂缓发布".length ? "提交时间" : "");
  } finally {
    cleanup();
  }
});

test("R204 结构 已答卡片：纯文字回答完整原文回看（多行/长标识不截断）并保留推荐标签与提交动作", async () => {
  const answer = "第一行完整回答，保留标点：；与 emoji 🚀\n第二行包含超长标识 " + LONG_TOKEN + "\n第三行结束";
  const input = {
    title: "今天优先推进什么？",
    hint: "可直接点快捷推荐，也可以自己输入",
    mode: "text",
    allowNote: true,
    groups: [],
    items: [
      { id: "q1", label: "先发日报，再修缺陷", description: "推荐理由说明", recommended: true },
      { id: "q2", label: "先修缺陷，日报明早补", description: "另一个说明" },
    ],
    actions: defaultTextActions(),
  } as any;
  setAgent(docFor(input, {
    submission: { action: "submit", selectedIds: [], note: answer, messageId: "m-r204-text", submittedAt: NOW - 300, sendFailed: false, delivery: "sent" },
  }));
  const { Component, cleanup } = captureTimeline();
  const r = await renderTimeline(Component, input, wide);
  try {
    expect(texts(r).join("\n")).toContain("✓ 已提交：第一行完整回答");
    expect(one(r, `choice-timeline-receipt-${CALL_ID}`).props.numberOfLines).toBe(1);
    expect(textOf(one(r, `choice-timeline-receipt-${CALL_ID}`))).not.toContain("\n");
    await press(one(r, `choice-timeline-receipt-toggle-${CALL_ID}`));
    const detail = one(r, `choice-timeline-receipt-detail-${CALL_ID}`);
    expect(textOf(detail)).toContain(answer);
    expect(textOf(one(r, "choice-receipt-note-" + CALL_ID))).toBe(answer);
    expect(textOf(one(r, "choice-receipt-label-" + CALL_ID))).toContain("你的回答");
    expect(textOf(detail)).toContain("先发日报，再修缺陷");
    expect(textOf(detail)).toContain("推荐理由说明");
    expect(textOf(one(r, "choice-receipt-recommended-q1"))).toBe("推荐");
    expect(textOf(one(r, "choice-receipt-footer-" + CALL_ID))).toContain("提交回答");
  } finally {
    cleanup();
  }
});

test("R204 结构 已答卡片：resolved（撤回/取代/已回答）、expired、archived、已失效均可展开看原因与原有选项详情，历史文档零迁移", async () => {
  const input = makeInput();
  const cases: Array<{ label: string; cardOver?: any; docOver?: any; expected: string[] }> = [
    { label: "withdrawn", cardOver: { resolved: { at: NOW - 100, reason: "withdrawn" } }, expected: ["已撤回", "撤回"] },
    { label: "superseded", cardOver: { resolved: { at: NOW - 90, reason: "superseded" } }, expected: ["已被新卡片取代"] },
    { label: "answered_in_chat", cardOver: { resolved: { at: NOW - 80, reason: "answered_in_chat" } }, expected: ["已在聊天中回答"] },
    { label: "expired", cardOver: { expiresAt: NOW - 1000 }, expected: ["已过期"] },
    { label: "archived", docOver: { archivedAt: NOW - 100 }, expected: ["会话已归档"] },
  ];
  for (const item of cases) {
    const doc = docFor(input, item.cardOver ?? {}, item.docOver ?? {});
    setAgent(doc);
    const { Component, cleanup } = captureTimeline();
    try {
      const r = await renderTimeline(Component, input, wide);
      // 默认仍只显示一行回执。
      const collapsedTexts = texts(r);
      expect(collapsedTexts, item.label).toHaveLength(1);
      expect(collapsedTexts[0]).not.toContain("完整只读内容");
      expect(byTestID(r, `choice-timeline-receipt-detail-${CALL_ID}`).length).toBe(0);
      await press(one(r, `choice-timeline-receipt-toggle-${CALL_ID}`));
      const detail = one(r, `choice-timeline-receipt-detail-${CALL_ID}`);
      const joined = textOf(detail);
      for (const token of ["发布窗口终审确认", "请确认后提交；长提示只应在展开详情的只读回看中出现", "今晚 22:00 灰度", "今晚 23:00 回滚", "明早 10:00 全量", "未分组补充项", "保留回滚窗口", "次日全量发布说明", "未分组项说明", ...item.expected]) {
        expect(joined, `${item.label} 缺 ${token}`).toContain(token);
      }
      const footer = textOf(one(r, "choice-receipt-footer-" + CALL_ID));
      expect(footer).toContain(item.expected[0]);
      if (item.label !== "archived") expect(footer).toContain("时间");
      expect(r.root.findAll((n: any) => n.type === "Pressable")).toHaveLength(1);
      expect(r.root.findAll((n: any) => n.type === "TextInput")).toHaveLength(0);
      expect(r.root.findAll((n: any) => n.type === "ScrollView")).toHaveLength(0);
      // 再次点击可收起。
      await press(one(r, `choice-timeline-receipt-toggle-${CALL_ID}`));
      expect(byTestID(r, `choice-timeline-receipt-detail-${CALL_ID}`).length).toBe(0);
    } finally {
      cleanup();
    }
  }
});
