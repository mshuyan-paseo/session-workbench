import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { resetHarness } from "../../scripts/ui-structure/harness-state";
import { ChoiceCardSurface } from "../../client/choices/choice-card";
import { clearChoiceDraftsForAgent } from "../../client/choices/draft-store";

/**
 * R120 r3 W1 红基线：展示时把 CRLF / 独立 CR 归一化为 LF（仅渲染文本，不改 view.items 原始 description/detail）。
 * 覆盖 multi row description、itemDetailBlock detail、text 快捷推荐 description；旧 a9172eba 直接渲染原始 \r → 红。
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

beforeEach(() => {
  resetHarness();
  clearChoiceDraftsForAgent("h", "agent-a");
});

function mkView(over: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    cardId: "r120-r3-newline", title: "R120 r3 换行归一化", hint: "独立 CR/CRLF 仅展示归一化", mode: "multi", allowNote: false, groups: [],
    items: [],
    actions: [{ id: "confirm", label: "确认方案", kind: "primary", submitsSelections: true }],
    state: "awaiting", submission: null, resolved: null, createdAt: now - 1000, expiresAt: now + 600_000,
    ...over,
  } as any;
}
function renderCard(view: any) {
  return renderStructure(h(ChoiceCardSurface, {
    agentId: "agent-a", hostId: "h", view, interactive: view.state === "awaiting", testID: `card-${view.cardId}`, theme, layout: wide,
  }));
}
function pressables(renderer: any): any[] {
  return renderer.root.findAll((n: any) => n.type === "Pressable");
}
function withTestId(renderer: any, testID: string): any[] {
  return pressables(renderer).filter((n: any) => n.props.testID === testID);
}
function textNodes(renderer: any): any[] {
  return renderer.root.findAll((n: any) => n.type === "Text");
}

test("R120 r3 结构 W1: multi row description、itemDetailBlock detail、text 快捷推荐 description 的 \\r 与 \\r\\n 仅展示归一化为 \\n，原文 schema/payload 不被改写且展开解除单行", async () => {
  const RAW_ROW = "第一行\r第二行\r\n第三行\n第四行";
  const NORM_ROW = "第一行\n第二行\n第三行\n第四行";
  const RAW_DETAIL_DESC = "带详情说明甲\r带详情说明乙";
  const NORM_DETAIL_DESC = "带详情说明甲\n带详情说明乙";
  const RAW_DETAIL = "详情甲\r详情乙\r\n详情丙\n详情丁";
  const NORM_DETAIL = "详情甲\n详情乙\n详情丙\n详情丁";
  const view = mkView({
    items: [
      { id: "cr-row", label: "独立CR说明", description: RAW_ROW },
      { id: "cr-detail", label: "独立CR带详情", description: RAW_DETAIL_DESC, detail: RAW_DETAIL },
    ],
  });
  const renderer = await renderCard(view);
  try {
    // multi row：渲染文本为规范化 LF，原始 view.items 保持不变。
    expect(textNodes(renderer).filter((n: any) => n.props.children === NORM_ROW), "row description 展示必须把独立 CR/CRLF 归一化为 LF").toHaveLength(1);
    expect(textNodes(renderer).filter((n: any) => typeof n.props.children === "string" && /[\r]/.test(n.props.children)), "row description 展示 DOM/渲染树中不得再含 CR").toHaveLength(0);
    expect(view.items[0].description).toBe(RAW_ROW);
    expect(view.items[1].description).toBe(RAW_DETAIL_DESC);
    expect(view.items[1].detail).toBe(RAW_DETAIL);
    const rowDesc = textNodes(renderer).find((n: any) => n.props.children === NORM_ROW);
    expect(rowDesc.props.numberOfLines).toBe(1);
    const rowToggle = withTestId(renderer, "choice-description-toggle-cr-row");
    expect(rowToggle, "含独立 CR 的说明即使很短也必须提供展开入口").toHaveLength(1);
    await act(async () => { rowToggle[0].props.onPress(); });
    const expandedRow = textNodes(renderer).find((n: any) => n.props.children === NORM_ROW);
    expect(expandedRow.props.numberOfLines).toBeUndefined();
    expect(expandedRow.props.style.overflowWrap).toBe("anywhere");

    // itemDetailBlock：展开后 description 与 detail 均为规范化 LF。
    expect(textNodes(renderer).filter((n: any) => n.props.children === NORM_DETAIL_DESC)).toHaveLength(1);
    expect(withTestId(renderer, "choice-detail-toggle-cr-detail")).toHaveLength(1);
    expect(withTestId(renderer, "choice-description-toggle-cr-detail")).toHaveLength(0);
    await act(async () => { withTestId(renderer, "choice-detail-toggle-cr-detail")[0].props.onPress(); });
    const detailNode = textNodes(renderer).filter((n: any) => n.props.children === NORM_DETAIL);
    expect(detailNode, "itemDetailBlock detail 展示必须把独立 CR/CRLF 归一化为 LF").toHaveLength(1);
    expect(detailNode[0].props.style.overflowWrap).toBe("anywhere");
    expect(textNodes(renderer).filter((n: any) => typeof n.props.children === "string" && /[\r]/.test(n.props.children)), "详情展开后渲染树中不得再含 CR").toHaveLength(0);
    expect(view.items[0].description).toBe(RAW_ROW);
    expect(view.items[1].detail).toBe(RAW_DETAIL);
  } finally {
    await unmountStructure(renderer);
  }

  // text 快捷推荐同样归一化，展开不覆盖输入草稿。
  const RAW_QUICK = "快捷推荐第一行\r第二行\r\n第三行";
  const NORM_QUICK = "快捷推荐第一行\n第二行\n第三行";
  const textView = mkView({
    cardId: "r120-r3-newline-quick", mode: "text",
    items: [{ id: "q-cr", label: "快捷CR", description: RAW_QUICK }],
    actions: [{ id: "submit", label: "提交回答", kind: "primary", submitsSelections: true }],
  });
  const renderer2 = await renderCard(textView);
  try {
    expect(textNodes(renderer2).filter((n: any) => n.props.children === NORM_QUICK), "快捷推荐 description 展示必须归一化为 LF").toHaveLength(1);
    expect(textNodes(renderer2).filter((n: any) => typeof n.props.children === "string" && /[\r]/.test(n.props.children))).toHaveLength(0);
    expect(textView.items[0].description).toBe(RAW_QUICK);
    const input = renderer2.root.findAll((n: any) => n.type === "TextInput" && n.props.accessibilityLabel === "回答内容")[0];
    await act(async () => { input.props.onChangeText("快捷草稿保持"); });
    await act(async () => { withTestId(renderer2, "choice-description-toggle-q-cr")[0].props.onPress(); });
    expect(textNodes(renderer2).find((n: any) => n.props.children === NORM_QUICK).props.numberOfLines).toBeUndefined();
    const currentInput = renderer2.root.findAll((n: any) => n.type === "TextInput" && n.props.accessibilityLabel === "回答内容")[0];
    expect(currentInput.props.value).toBe("快捷草稿保持");
  } finally {
    await unmountStructure(renderer2);
  }
});
