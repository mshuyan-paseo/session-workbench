import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { resetHarness } from "../../scripts/ui-structure/harness-state";
import { ChoiceCardSurface } from "../../client/choices/choice-card";
import { clearChoiceDraftsForAgent } from "../../client/choices/draft-store";

/**
 * R120 红基线：待确认卡片选项说明小字（description）全文可展开。
 * 真实 ChoiceCardSurface + 真实 hooks + 真实 draft-store 点击流：
 *  - row(single/multi) 与 text 快捷推荐两入口统一：长说明（无 detail）右侧独立「展开 ▸/收起 ▾」，绝不嵌套进选项/填入 Pressable；
 *  - 默认单行；展开解除 numberOfLines 单行限制全文换行，收起恢复；点击不改变勾选/单选、不覆盖 note/text 草稿；
 *  - 短说明（“仅 6 个字”）无多余按钮；含换行短说明必可展开；实测宽度变化可驱动判定；
 *  - 同时有 detail：保留 choice-detail-toggle/id 与 choice-item-detail 契约，展开详情同步解除 description 单行；
 *  - 紧凑触控热区≥40、焦点高亮、accessibility expanded；切卡/重挂状态隔离；既有 R74 折叠摘要不破坏。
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

const LONG = "这是一段用于验证选项说明展开能力的长文字，包含足够多的中文字符以便在桌面弹窗与手机底抽屉的单行小字里稳定溢出，展开后必须完整换行展示且不能被裁切或重叠。";
const SHORT = "仅 6 个字";
const NEWLINE = "第一行短说明\n第二行短说明";
const DETAIL = "详情第一段：展开后可见的完整补充说明。\n\n详情第二段：保留换行分段且与展开后的说明小字一起展示。";

beforeEach(() => {
  resetHarness();
  clearChoiceDraftsForAgent("h", "agent-a");
});

function mkView(over: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    cardId: "r120-multi", title: "R120 选项说明展开", hint: "长说明小字可点右侧独立按钮展开全文",
    mode: "multi", allowNote: true, groups: [],
    items: [
      { id: "m-long", label: "长说明无详情选项", description: LONG, defaultChecked: true },
      { id: "m-short", label: "短说明无详情选项", description: SHORT },
      { id: "m-newline", label: "含换行短说明选项", description: NEWLINE },
      { id: "m-detail", label: "同时带详情选项", description: `${LONG}（同时带详情）`, detail: DETAIL },
    ],
    actions: [
      { id: "confirm", label: "确认方案", kind: "primary", submitsSelections: true },
      { id: "hold", label: "暂不决定", kind: "secondary", submitsSelections: false },
    ],
    state: "awaiting", submission: null, resolved: null, createdAt: now - 1000, expiresAt: now + 600_000,
    ...over,
  } as any;
}

function mkText(over: Record<string, unknown> = {}) {
  return mkView({
    cardId: "r120-text", title: "今天优先推进什么？", hint: "可直接点推荐条目填入，也可自己输入", mode: "text",
    items: [
      { id: "q-long", label: "先发日报再修缺陷", description: LONG, recommended: true },
      { id: "q-short", label: "先修缺陷日报明早补", description: SHORT },
      { id: "q-newline", label: "先同步排期再推进", description: NEWLINE },
      { id: "q-detail", label: "先补回归再上线", description: `${LONG}（推荐带详情）`, detail: DETAIL },
    ],
    actions: [{ id: "submit", label: "提交回答", kind: "primary", submitsSelections: true }],
    ...over,
  });
}

function renderCard(view: any, layout: any = wide) {
  return renderStructure(h(ChoiceCardSurface, {
    agentId: "agent-a", hostId: "h", view, interactive: view.state === "awaiting", testID: `card-${view.cardId}`, theme, layout,
  }));
}

function allTextStrings(node: any, out: string[] = []): string[] {
  if (node == null) return out;
  if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const c of node) allTextStrings(c, out); return out; }
  for (const c of node.children ?? []) allTextStrings(c, out);
  return out;
}

function pressables(renderer: any): any[] {
  return renderer.root.findAll((n: any) => n.type === "Pressable");
}

function pressableByLabel(renderer: any, role: string, label: string): any {
  const hit = pressables(renderer).filter((n: any) => n.props.accessibilityRole === role && n.props.accessibilityLabel === label);
  expect(hit.length, `应存在唯一 ${role}「${label}」`).toBe(1);
  return hit[0];
}

function withTestId(renderer: any, testID: string): any[] {
  return pressables(renderer).filter((n: any) => n.props.testID === testID);
}

function nodesByTestId(renderer: any, type: string, testID: string): any[] {
  return renderer.root.findAll((n: any) => n.type === type && n.props.testID === testID);
}

function descriptionOf(renderer: any, id: string): any {
  const hits = nodesByTestId(renderer, "Text", `choice-description-${id}`);
  expect(hits.length, `选项 ${id} 应渲染唯一 description Text（testID=choice-description-${id}）`).toBe(1);
  return hits[0];
}

function inputOf(renderer: any, label: string): any {
  const hits = renderer.root.findAll((n: any) => n.type === "TextInput" && n.props.accessibilityLabel === label);
  expect(hits.length, `应存在唯一输入框「${label}」`).toBe(1);
  return hits[0];
}

function resolvedStyle(node: any): any {
  return typeof node.props.style === "function" ? node.props.style({ pressed: false }) : node.props.style;
}

function assertNoNestedPressable(renderer: any) {
  for (const p of pressables(renderer)) {
    let parent = p.parent;
    while (parent) {
      expect(parent.type, `Pressable「${p.props.accessibilityLabel ?? p.props.testID ?? "?"}」不得嵌套在另一个 Pressable 内`).not.toBe("Pressable");
      parent = parent.parent;
    }
  }
}

test("R120 结构: multi 长说明/换行说明独立「展开 ▸/收起 ▾」为选项 Pressable 同级兄弟；短说明无按钮；展开全文解除单行且勾选与 note 草稿不变", async () => {
  const renderer = await renderCard(mkView());
  try {
    const descLong = descriptionOf(renderer, "m-long");
    expect(descLong.props.children).toBe(LONG);
    expect(descLong.props.numberOfLines).toBe(1);
    const shortDesc = descriptionOf(renderer, "m-short");
    expect(shortDesc.props.children).toBe(SHORT);
    expect(shortDesc.props.numberOfLines).toBe(1);
    const newlineDesc = descriptionOf(renderer, "m-newline");
    expect(newlineDesc.props.numberOfLines).toBe(1);

    const selectLong = pressableByLabel(renderer, "checkbox", "长说明无详情选项");
    expect(selectLong.props.accessibilityState).toEqual({ checked: true });
    const toggleLong = withTestId(renderer, "choice-description-toggle-m-long");
    expect(toggleLong, "超过单行视觉宽度的长说明必须提供独立展开入口").toHaveLength(1);
    expect(toggleLong[0].parent, "说明展开按钮必须与选项 Pressable 同级（不得嵌入）").toBe(selectLong.parent);
    expect(toggleLong[0].props.accessibilityRole).toBe("button");
    expect(toggleLong[0].props.accessibilityLabel).toBe("展开 ▸");
    expect(toggleLong[0].props.accessibilityState).toEqual({ expanded: false });
    expect(allTextStrings(renderer.toJSON())).toContain("展开 ▸");

    // 短说明（仅 6 个字）绝不出现任何展开/详情按钮；含换行短说明必可展开。
    expect(withTestId(renderer, "choice-description-toggle-m-short"), "短说明不得出现多余展开按钮").toHaveLength(0);
    expect(withTestId(renderer, "choice-detail-toggle-m-short")).toHaveLength(0);
    expect(withTestId(renderer, "choice-description-toggle-m-newline")).toHaveLength(1);
    expect(withTestId(renderer, "choice-description-toggle-m-detail"), "同时有 detail 时保持原详情开关，不再重复渲染说明开关").toHaveLength(0);
    expect(withTestId(renderer, "choice-detail-toggle-m-detail")).toHaveLength(1);
    assertNoNestedPressable(renderer);

    const note = inputOf(renderer, "补充说明");
    await act(async () => { note.props.onChangeText("已填写的补充说明草稿"); });
    expect(inputOf(renderer, "补充说明").props.value).toBe("已填写的补充说明草稿");

    // 展开长说明：解除单行，全文仍在同一 Text；选项勾选/note 草稿完全不变。
    await act(async () => { withTestId(renderer, "choice-description-toggle-m-long")[0].props.onPress(); });
    expect(withTestId(renderer, "choice-description-toggle-m-long")[0].props.accessibilityState).toEqual({ expanded: true });
    expect(withTestId(renderer, "choice-description-toggle-m-long")[0].props.accessibilityLabel).toBe("收起 ▾");
    expect(allTextStrings(withTestId(renderer, "choice-description-toggle-m-long")[0])).toContain("收起 ▾");
    expect(descriptionOf(renderer, "m-long").props.numberOfLines).toBeUndefined();
    expect(descriptionOf(renderer, "m-long").props.children).toBe(LONG);
    expect(pressableByLabel(renderer, "checkbox", "长说明无详情选项").props.accessibilityState).toEqual({ checked: true });
    expect(pressableByLabel(renderer, "checkbox", "短说明无详情选项").props.accessibilityState).toEqual({ checked: false });
    expect(inputOf(renderer, "补充说明").props.value).toBe("已填写的补充说明草稿");
    assertNoNestedPressable(renderer);

    // 再点收起：恢复单行与标签，勾选/草稿仍不变。
    await act(async () => { withTestId(renderer, "choice-description-toggle-m-long")[0].props.onPress(); });
    expect(withTestId(renderer, "choice-description-toggle-m-long")[0].props.accessibilityState).toEqual({ expanded: false });
    expect(withTestId(renderer, "choice-description-toggle-m-long")[0].props.accessibilityLabel).toBe("展开 ▸");
    expect(descriptionOf(renderer, "m-long").props.numberOfLines).toBe(1);
    expect(pressableByLabel(renderer, "checkbox", "长说明无详情选项").props.accessibilityState).toEqual({ checked: true });
    expect(inputOf(renderer, "补充说明").props.value).toBe("已填写的补充说明草稿");

    // 含换行短说明：展开解除单行，保留换行全文；短说明始终不受影响。
    await act(async () => { withTestId(renderer, "choice-description-toggle-m-newline")[0].props.onPress(); });
    expect(descriptionOf(renderer, "m-newline").props.numberOfLines).toBeUndefined();
    expect(descriptionOf(renderer, "m-newline").props.children).toBe(NEWLINE);
    expect(descriptionOf(renderer, "m-short").props.numberOfLines).toBe(1);
    expect(withTestId(renderer, "choice-description-toggle-m-short")).toHaveLength(0);
    expect(pressableByLabel(renderer, "checkbox", "长说明无详情选项").props.accessibilityState).toEqual({ checked: true });
  } finally {
    await unmountStructure(renderer);
  }
});

test("R120 结构: single 互斥单选下独立展开/收起长说明只切换展开态，绝不误改 selected/checked；之后点选择区仍正常转选", async () => {
  const view = mkView({
    cardId: "r120-single", mode: "single", allowNote: false,
    items: [
      { id: "s-long", label: "长说明单选方案", description: LONG },
      { id: "s-short", label: "已选短说明方案", description: SHORT, defaultChecked: true },
    ],
    actions: [{ id: "confirm", label: "确认方案", kind: "primary", submitsSelections: true }],
  });
  const renderer = await renderCard(view);
  try {
    const selection = () => pressables(renderer)
      .filter((n: any) => n.props.accessibilityRole === "radio")
      .map((n: any) => ({ label: n.props.accessibilityLabel, checked: n.props.accessibilityState?.checked, selected: n.props.accessibilityState?.selected }));
    expect(selection()).toEqual([
      { label: "长说明单选方案", checked: false, selected: false },
      { label: "已选短说明方案", checked: true, selected: true },
    ]);
    const toggleLong = withTestId(renderer, "choice-description-toggle-s-long");
    expect(toggleLong).toHaveLength(1);
    expect(toggleLong[0].parent).toBe(pressableByLabel(renderer, "radio", "长说明单选方案").parent);
    expect(descriptionOf(renderer, "s-long").props.numberOfLines).toBe(1);
    expect(withTestId(renderer, "choice-description-toggle-s-short")).toHaveLength(0);

    await act(async () => { toggleLong[0].props.onPress(); });
    expect(withTestId(renderer, "choice-description-toggle-s-long")[0].props.accessibilityState).toEqual({ expanded: true });
    expect(descriptionOf(renderer, "s-long").props.numberOfLines).toBeUndefined();
    expect(selection()).toEqual([
      { label: "长说明单选方案", checked: false, selected: false },
      { label: "已选短说明方案", checked: true, selected: true },
    ]);
    assertNoNestedPressable(renderer);

    await act(async () => { withTestId(renderer, "choice-description-toggle-s-long")[0].props.onPress(); });
    expect(descriptionOf(renderer, "s-long").props.numberOfLines).toBe(1);
    expect(selection()).toEqual([
      { label: "长说明单选方案", checked: false, selected: false },
      { label: "已选短说明方案", checked: true, selected: true },
    ]);

    // 展开后再点选项主体：单选才真正切换，已展开说明保持展开。
    await act(async () => { withTestId(renderer, "choice-description-toggle-s-long")[0].props.onPress(); });
    await act(async () => { pressableByLabel(renderer, "radio", "长说明单选方案").props.onPress(); });
    expect(descriptionOf(renderer, "s-long").props.numberOfLines).toBeUndefined();
    expect(withTestId(renderer, "choice-description-toggle-s-long")[0].props.accessibilityState).toEqual({ expanded: true });
    expect(selection()).toEqual([
      { label: "长说明单选方案", checked: true, selected: true },
      { label: "已选短说明方案", checked: false, selected: false },
    ]);
  } finally {
    await unmountStructure(renderer);
  }
});

test("R120 结构: text 快捷推荐长说明独立展开/收起只切展开态，不填入/不覆盖输入草稿；短说明无按钮、换行可展开、点主体仍填 label", async () => {
  const renderer = await renderCard(mkText());
  try {
    const input = inputOf(renderer, "回答内容");
    expect(input.props.value).toBe("");
    const bodyLong = () => withTestId(renderer, "choice-quick-q-long")[0];
    expect(bodyLong().props.accessibilityRole).toBe("button");
    expect(bodyLong().props.accessibilityLabel).toBe("先发日报再修缺陷");
    const toggleLong = withTestId(renderer, "choice-description-toggle-q-long");
    expect(toggleLong, "text 快捷推荐长说明必须提供独立展开入口").toHaveLength(1);
    expect(toggleLong[0].parent).toBe(bodyLong().parent);
    expect(toggleLong[0].props.accessibilityState).toEqual({ expanded: false });
    expect(descriptionOf(renderer, "q-long").props.numberOfLines).toBe(1);
    expect(descriptionOf(renderer, "q-short").props.numberOfLines).toBe(1);
    expect(withTestId(renderer, "choice-description-toggle-q-short"), "快捷推荐短说明不得出现多余按钮").toHaveLength(0);
    expect(withTestId(renderer, "choice-detail-toggle-q-short")).toHaveLength(0);
    expect(withTestId(renderer, "choice-description-toggle-q-newline")).toHaveLength(1);
    expect(withTestId(renderer, "choice-description-toggle-q-detail")).toHaveLength(0);
    expect(withTestId(renderer, "choice-detail-toggle-q-detail")).toHaveLength(1);
    assertNoNestedPressable(renderer);

    await act(async () => { inputOf(renderer, "回答内容").props.onChangeText("我的自定义回答草稿，不能被展开按钮覆盖"); });
    const draft = "我的自定义回答草稿，不能被展开按钮覆盖";
    expect(inputOf(renderer, "回答内容").props.value).toBe(draft);

    await act(async () => { withTestId(renderer, "choice-description-toggle-q-long")[0].props.onPress(); });
    expect(withTestId(renderer, "choice-description-toggle-q-long")[0].props.accessibilityState).toEqual({ expanded: true });
    expect(withTestId(renderer, "choice-description-toggle-q-long")[0].props.accessibilityLabel).toBe("收起 ▾");
    expect(descriptionOf(renderer, "q-long").props.numberOfLines).toBeUndefined();
    expect(inputOf(renderer, "回答内容").props.value).toBe(draft);

    await act(async () => { withTestId(renderer, "choice-description-toggle-q-long")[0].props.onPress(); });
    expect(withTestId(renderer, "choice-description-toggle-q-long")[0].props.accessibilityState).toEqual({ expanded: false });
    expect(descriptionOf(renderer, "q-long").props.numberOfLines).toBe(1);
    expect(inputOf(renderer, "回答内容").props.value).toBe(draft);
    assertNoNestedPressable(renderer);

    // 点快捷推荐主体才填 label，可继续微调；之后点独立说明展开不覆盖。
    await act(async () => { bodyLong().props.onPress(); });
    expect(inputOf(renderer, "回答内容").props.value).toBe("先发日报再修缺陷");
    await act(async () => { inputOf(renderer, "回答内容").props.onChangeText("先发日报再修缺陷；补充自定义尾注"); });
    await act(async () => { withTestId(renderer, "choice-description-toggle-q-long")[0].props.onPress(); });
    expect(descriptionOf(renderer, "q-long").props.numberOfLines).toBeUndefined();
    expect(inputOf(renderer, "回答内容").props.value).toBe("先发日报再修缺陷；补充自定义尾注");
    await act(async () => { withTestId(renderer, "choice-description-toggle-q-newline")[0].props.onPress(); });
    expect(descriptionOf(renderer, "q-newline").props.numberOfLines).toBeUndefined();
    expect(descriptionOf(renderer, "q-newline").props.children).toBe(NEWLINE);
    expect(inputOf(renderer, "回答内容").props.value).toBe("先发日报再修缺陷；补充自定义尾注");
  } finally {
    await unmountStructure(renderer);
  }
});

test("R120 结构: 同时有 detail 时保持原「详情 ▸/收起 ▾」契约；展开同步解除 description 单行并与 itemDetailBlock 一起展示，收起一并恢复（single/multi/text 三模式）", async () => {
  for (const mode of ["multi", "single", "text"] as const) {
    const view = mkView({
      cardId: `r120-detail-${mode}`, mode, allowNote: mode !== "single",
      items: [{ id: "d1", label: "带正文详情的选项", description: LONG, detail: DETAIL, defaultChecked: mode !== "text", recommended: true }],
      actions: [{ id: "confirm", label: "确认方案", kind: "primary", submitsSelections: true }],
    });
    const renderer = await renderCard(view);
    try {
      const desc = () => descriptionOf(renderer, "d1");
      expect(desc().props.numberOfLines).toBe(1);
      expect(withTestId(renderer, "choice-detail-toggle-d1")).toHaveLength(1);
      expect(withTestId(renderer, "choice-description-toggle-d1"), `${mode}: 有 detail 不新增重复说明按钮`).toHaveLength(0);
      expect(nodesByTestId(renderer, "View", "choice-item-detail-d1")).toHaveLength(0);
      const stateBefore = mode === "text"
        ? inputOf(renderer, "回答内容").props.value
        : pressableByLabel(renderer, mode === "single" ? "radio" : "checkbox", "带正文详情的选项").props.accessibilityState;
      if (mode === "multi") expect(stateBefore, "multi: 首屏默认选中状态").toEqual({ checked: true });
      if (mode === "single") expect(stateBefore, "single: 首屏默认选中状态").toEqual({ selected: true, checked: true });
      if (mode === "text") await act(async () => { inputOf(renderer, "回答内容").props.onChangeText("文字草稿保持"); });

      await act(async () => { withTestId(renderer, "choice-detail-toggle-d1")[0].props.onPress(); });
      expect(withTestId(renderer, "choice-detail-toggle-d1")[0].props.accessibilityState).toEqual({ expanded: true });
      expect(withTestId(renderer, "choice-detail-toggle-d1")[0].props.accessibilityLabel).toBe("收起 ▾");
      expect(desc().props.numberOfLines, `${mode}: 展开详情必须同步解除 description 单行限制`).toBeUndefined();
      expect(desc().props.children).toBe(LONG);
      const block = nodesByTestId(renderer, "View", "choice-item-detail-d1");
      expect(block).toHaveLength(1);
      expect(allTextStrings(renderer.toJSON())).toContain(DETAIL);
      const stateAfterOpen = mode === "text"
        ? inputOf(renderer, "回答内容").props.value
        : pressableByLabel(renderer, mode === "single" ? "radio" : "checkbox", "带正文详情的选项").props.accessibilityState;
      expect(stateAfterOpen).toEqual(mode === "text" ? "文字草稿保持" : stateBefore);
      assertNoNestedPressable(renderer);

      await act(async () => { withTestId(renderer, "choice-detail-toggle-d1")[0].props.onPress(); });
      expect(withTestId(renderer, "choice-detail-toggle-d1")[0].props.accessibilityState).toEqual({ expanded: false });
      expect(withTestId(renderer, "choice-detail-toggle-d1")[0].props.accessibilityLabel).toBe("详情 ▸");
      expect(desc().props.numberOfLines, `${mode}: 收起详情恢复单行副文案`).toBe(1);
      expect(nodesByTestId(renderer, "View", "choice-item-detail-d1")).toHaveLength(0);
      const stateAfterClose = mode === "text"
        ? inputOf(renderer, "回答内容").props.value
        : pressableByLabel(renderer, mode === "single" ? "radio" : "checkbox", "带正文详情的选项").props.accessibilityState;
      expect(stateAfterClose).toEqual(mode === "text" ? "文字草稿保持" : stateBefore);
    } finally {
      await unmountStructure(renderer);
    }
  }
});

test("R120 结构: 真实宽度测量驱动截断判定——桌面兜底不展开的边界说明变窄后出现按钮，变宽后消失；移动兜底先提供入口、实测宽裕后收起按钮", async () => {
  const borderline = "说明文字".repeat(6); // 24 个中文字符 = 288px：≤桌面兜底296、>移动兜底240
  const view = mkView({
    cardId: "r120-measure", items: [{ id: "w1", label: "宽度边界说明选项", description: borderline }],
    actions: [{ id: "confirm", label: "确认方案", kind: "primary", submitsSelections: true }],
  });

  const desktop = await renderCard(view, wide);
  try {
    expect(descriptionOf(desktop, "w1").props.children).toBe(borderline);
    expect(withTestId(desktop, "choice-description-toggle-w1"), "桌面无 DOM 兜底 296px 可容下288px，不显示多余按钮").toHaveLength(0);
    expect(typeof descriptionOf(desktop, "w1").props.onLayout, "description 必须监听真实排版宽度").toBe("function");
    await act(async () => { descriptionOf(desktop, "w1").props.onLayout({ nativeEvent: { layout: { width: 220 } } }); });
    expect(withTestId(desktop, "choice-description-toggle-w1"), "实测宽度 220px 不足一行时必须出现展开按钮").toHaveLength(1);
    expect(withTestId(desktop, "choice-description-toggle-w1")[0].props.accessibilityState).toEqual({ expanded: false });
    await act(async () => { descriptionOf(desktop, "w1").props.onLayout({ nativeEvent: { layout: { width: 420 } } }); });
    expect(withTestId(desktop, "choice-description-toggle-w1"), "实测宽裕 420px 容下整行时按钮应消失").toHaveLength(0);
    expect(descriptionOf(desktop, "w1").props.numberOfLines).toBe(1);
  } finally {
    await unmountStructure(desktop);
  }

  const mobile = await renderCard(view, compact);
  try {
    expect(withTestId(mobile, "choice-description-toggle-w1"), "移动紧凑兜底 240px 下288px 必须先提供展开入口").toHaveLength(1);
    await act(async () => { descriptionOf(mobile, "w1").props.onLayout({ nativeEvent: { layout: { width: 320 } } }); });
    expect(withTestId(mobile, "choice-description-toggle-w1"), "实测 320px 足以容下整行时按钮消失").toHaveLength(0);
    expect(descriptionOf(mobile, "w1").props.numberOfLines).toBe(1);
  } finally {
    await unmountStructure(mobile);
  }
});

test("R120 结构: 切卡/重挂展开态隔离——同一实例换 cardId 重置说明/详情/背景展开；不同卡片同名选项不串扰；重新挂载恢复折叠", async () => {
  const cardA = mkView({
    cardId: "r120-card-a", title: "卡片 A：说明展开隔离", detail: "卡片 A 背景正文",
    items: [
      { id: "shared", label: "共享编号长说明", description: LONG },
      { id: "shared-detail", label: "共享编号带详情", description: LONG, detail: DETAIL },
    ],
  });
  const cardB = mkView({
    cardId: "r120-card-b", title: "卡片 B：另一张卡", detail: "卡片 B 背景正文",
    items: [
      { id: "shared", label: "共享编号长说明", description: LONG },
      { id: "shared-detail", label: "共享编号带详情", description: LONG, detail: DETAIL },
    ],
  });
  const renderer = await renderCard(cardA);
  const updateTo = async (view: any) => {
    await act(async () => {
      renderer.update(h(ChoiceCardSurface, {
        agentId: "agent-a", hostId: "h", view, interactive: true, testID: `card-${view.cardId}`, theme, layout: wide,
      } as any));
    });
  };
  try {
    await act(async () => { withTestId(renderer, "choice-background-toggle")[0].props.onPress(); });
    await act(async () => { withTestId(renderer, "choice-description-toggle-shared")[0].props.onPress(); });
    await act(async () => { withTestId(renderer, "choice-detail-toggle-shared-detail")[0].props.onPress(); });
    expect(withTestId(renderer, "choice-description-toggle-shared")[0].props.accessibilityState).toEqual({ expanded: true });
    expect(descriptionOf(renderer, "shared").props.numberOfLines).toBeUndefined();
    expect(withTestId(renderer, "choice-detail-toggle-shared-detail")[0].props.accessibilityState).toEqual({ expanded: true });
    expect(nodesByTestId(renderer, "View", "choice-item-detail-shared-detail")).toHaveLength(1);
    expect(nodesByTestId(renderer, "View", "choice-background-detail")).toHaveLength(1);

    // 同一实例切到另一张卡（即便选项 id 相同）：全新卡片所有展开态折叠。
    await updateTo(cardB);
    expect(renderer.root.findAll((n: any) => n.props.testID === "card-r120-card-b").length).toBeGreaterThanOrEqual(1);
    expect(withTestId(renderer, "choice-description-toggle-shared")[0].props.accessibilityState).toEqual({ expanded: false });
    expect(descriptionOf(renderer, "shared").props.numberOfLines).toBe(1);
    expect(withTestId(renderer, "choice-detail-toggle-shared-detail")[0].props.accessibilityState).toEqual({ expanded: false });
    expect(nodesByTestId(renderer, "View", "choice-item-detail-shared-detail")).toHaveLength(0);
    expect(withTestId(renderer, "choice-background-toggle")[0].props.accessibilityState).toEqual({ expanded: false });
    expect(nodesByTestId(renderer, "View", "choice-background-detail")).toHaveLength(0);

    // 在 B 上只展开 shared 说明；切回 A 后必须重新折叠，不能把 A/B 的 shared 互相串扰。
    await act(async () => { withTestId(renderer, "choice-description-toggle-shared")[0].props.onPress(); });
    expect(descriptionOf(renderer, "shared").props.numberOfLines).toBeUndefined();
    await updateTo(cardA);
    expect(renderer.root.findAll((n: any) => n.props.testID === "card-r120-card-a").length).toBeGreaterThanOrEqual(1);
    expect(withTestId(renderer, "choice-description-toggle-shared")[0].props.accessibilityState).toEqual({ expanded: false });
    expect(descriptionOf(renderer, "shared").props.numberOfLines).toBe(1);
  } finally {
    await unmountStructure(renderer);
  }

  // 关闭后重开等价于卸载重挂：同一张卡重新挂载必须恢复默认折叠。
  const reopened = await renderCard(cardA);
  try {
    expect(withTestId(reopened, "choice-description-toggle-shared")[0].props.accessibilityState).toEqual({ expanded: false });
    expect(descriptionOf(reopened, "shared").props.numberOfLines).toBe(1);
    expect(nodesByTestId(reopened, "View", "choice-item-detail-shared-detail")).toHaveLength(0);
    expect(nodesByTestId(reopened, "View", "choice-background-detail")).toHaveLength(0);
  } finally {
    await unmountStructure(reopened);
  }
});

test("R120 结构: 移动紧凑布局说明展开/收起按钮 role=button、expanded 状态、触控热区≥40、键盘焦点边框高亮，且与选项 Pressable 不嵌套", async () => {
  const view = mkView({
    cardId: "r120-compact", items: [
      { id: "c-long", label: "紧凑布局长说明", description: LONG },
      { id: "c-short", label: "紧凑布局短说明", description: SHORT },
    ],
  });
  const renderer = await renderCard(view, compact);
  try {
    let toggle = withTestId(renderer, "choice-description-toggle-c-long")[0];
    expect(toggle.props.accessibilityRole).toBe("button");
    expect(toggle.props.accessibilityLabel).toBe("展开 ▸");
    expect(toggle.props.accessibilityState).toEqual({ expanded: false });
    let style = resolvedStyle(toggle);
    expect(style.minHeight).toBeGreaterThanOrEqual(40);
    expect(style.minWidth).toBeGreaterThanOrEqual(40);
    expect(style.borderColor).toBe("transparent");
    expect(toggle.parent).toBe(pressableByLabel(renderer, "checkbox", "紧凑布局长说明").parent);
    expect(withTestId(renderer, "choice-description-toggle-c-short")).toHaveLength(0);
    assertNoNestedPressable(renderer);

    await act(async () => { toggle.props.onFocus(); });
    toggle = withTestId(renderer, "choice-description-toggle-c-long")[0];
    style = resolvedStyle(toggle);
    expect(style.borderColor, "键盘焦点必须显示主题 accent 高亮边框").toBe(theme.colors.accent);
    expect(descriptionOf(renderer, "c-long").props.numberOfLines).toBe(1);

    await act(async () => { toggle.props.onPress(); });
    toggle = withTestId(renderer, "choice-description-toggle-c-long")[0];
    expect(toggle.props.accessibilityState).toEqual({ expanded: true });
    expect(toggle.props.accessibilityLabel).toBe("收起 ▾");
    expect(resolvedStyle(toggle).minHeight).toBeGreaterThanOrEqual(40);
    expect(descriptionOf(renderer, "c-long").props.numberOfLines).toBeUndefined();
    expect(pressableByLabel(renderer, "checkbox", "紧凑布局长说明").props.accessibilityState).toEqual({ checked: false });

    await act(async () => { toggle.props.onBlur(); });
    toggle = withTestId(renderer, "choice-description-toggle-c-long")[0];
    expect(resolvedStyle(toggle).borderColor).toBe("transparent");
    expect(toggle.props.accessibilityState).toEqual({ expanded: true });
    assertNoNestedPressable(renderer);
  } finally {
    await unmountStructure(renderer);
  }
});
