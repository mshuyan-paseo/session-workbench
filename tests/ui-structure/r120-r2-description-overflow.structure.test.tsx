import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { resetHarness } from "../../scripts/ui-structure/harness-state";
import { ChoiceCardSurface } from "../../client/choices/choice-card";
import { clearChoiceDraftsForAgent } from "../../client/choices/draft-store";

/**
 * R120 r2（240-F2）UI 结构红基线：
 *  - F1：展开后的 description 与 itemDetailBlock 的 detail 文本必须带长词断行/零横溢样式（Web overflowWrap:anywhere、
 *    wordBreak:break-word、minWidth:0、flexShrink:1），覆盖无空格长英文/URL/路径/中文+URL；
 *  - F2：非 DOM 静态兜底按 grapheme 校准后 family/flag 不误报、emoji×18 漏判修复；onLayout 宽度更新收敛；
 *    React Native 非 Web 端 onTextLayout 检测到多行时升级为需要展开。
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

beforeEach(() => {
  resetHarness();
  clearChoiceDraftsForAgent("h", "agent-a");
});

function mkView(over: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    cardId: "r120-r2", title: "R120 r2 长词断行与真实宽度", hint: "长英文/URL/路径展开后必须换行不横溢", mode: "multi", allowNote: true, groups: [],
    items: [],
    actions: [{ id: "confirm", label: "确认方案", kind: "primary", submitsSelections: true }],
    state: "awaiting", submission: null, resolved: null, createdAt: now - 1000, expiresAt: now + 600_000,
    ...over,
  } as any;
}

function renderCard(view: any, layout: any = wide) {
  return renderStructure(h(ChoiceCardSurface, {
    agentId: "agent-a", hostId: "h", view, interactive: view.state === "awaiting", testID: `card-${view.cardId}`, theme, layout,
  }));
}

function pressables(renderer: any): any[] {
  return renderer.root.findAll((n: any) => n.type === "Pressable");
}
function withTestId(renderer: any, testID: string): any[] {
  return pressables(renderer).filter((n: any) => n.props.testID === testID);
}
function textsByContent(renderer: any, content: string): any[] {
  return renderer.root.findAll((n: any) => n.type === "Text" && n.props.children === content);
}
function resolvedStyle(node: any): any {
  return typeof node.props.style === "function" ? node.props.style({ pressed: false }) : node.props.style;
}

const A64 = "A".repeat(64);
const B64 = "B".repeat(64);
const LONG_URL = "https://example.com/" + "very-long-path-segment/".repeat(8) + "resource?query=" + "x".repeat(40);
const LONG_PATH = "C:\\Users\\Administrator\\AppData\\Local\\SessionWorkbench\\resources\\very-long-directory-name\\another-long-folder\\file-without-breaks.txt";
const MIXED = "请打开下面这个链接核对发布记录与回滚步骤：https://example.com/release/2026/12/25/very-long-path-without-any-spaces?token=abcdefghijklmnopqrstuvwxyz0123456789";
const LONG_DETAIL = "https://example.com/" + "detail-segment-without-spaces/".repeat(12) + "C:\\Users\\Administrator\\AppData\\Local\\very-long-detail-file-name.txt";

test("R120 r2 结构 F1: multi 无 detail 的 A×64/长URL/长Windows路径/中文+URL混排展开后 description 显式长词断行样式；收起移除；详情块 detail 同样常带断行样式", async () => {
  const view = mkView({
    cardId: "r120-r2-wrap",
    items: [
      { id: "ascii", label: "长英文无空格", description: A64, defaultChecked: true },
      { id: "url", label: "长链接", description: LONG_URL },
      { id: "path", label: "长Windows路径", description: LONG_PATH },
      { id: "mixed", label: "中文混排长链接", description: MIXED },
      { id: "detail", label: "带详情长词", description: B64, detail: LONG_DETAIL },
    ],
  });
  const renderer = await renderCard(view);
  try {
    for (const [id, text] of [["ascii", A64], ["url", LONG_URL], ["path", LONG_PATH], ["mixed", MIXED]] as const) {
      const desc = textsByContent(renderer, text);
      expect(desc, `${id}: 应存在说明 Text`).toHaveLength(1);
      expect(desc[0].props.numberOfLines).toBe(1);
      expect(resolvedStyle(desc[0]).overflowWrap, `${id}: 折叠态无需断行样式`).toBeUndefined();
      const toggle = withTestId(renderer, `choice-description-toggle-${id}`);
      expect(toggle, `${id}: 长词说明应有独立展开按钮`).toHaveLength(1);
      await act(async () => { toggle[0].props.onPress(); });
      const expandedDesc = textsByContent(renderer, text)[0];
      expect(expandedDesc.props.numberOfLines).toBeUndefined();
      const style = resolvedStyle(expandedDesc);
      expect(style.overflowWrap, `${id}: 展开后必须 overflowWrap:anywhere`).toBe("anywhere");
      expect(style.wordBreak, `${id}: 展开后必须 wordBreak:break-word`).toBe("break-word");
      expect(style.minWidth, `${id}: 文本容器 minWidth:0`).toBe(0);
      expect(style.flexShrink, `${id}: 文本容器 flexShrink:1`).toBe(1);
      // 收起同步移除断行样式并恢复单行。
      await act(async () => { withTestId(renderer, `choice-description-toggle-${id}`)[0].props.onPress(); });
      const collapsed = textsByContent(renderer, text)[0];
      expect(collapsed.props.numberOfLines).toBe(1);
      expect(resolvedStyle(collapsed).overflowWrap).toBeUndefined();
    }

    // 同时有 detail：原详情开关展开后 description 也解除单行并带断行样式；itemDetailBlock 的 detail 文本常带断行样式。
    expect(withTestId(renderer, "choice-detail-toggle-detail")).toHaveLength(1);
    expect(withTestId(renderer, "choice-description-toggle-detail")).toHaveLength(0);
    const detailTextsBefore = textsByContent(renderer, LONG_DETAIL);
    expect(detailTextsBefore).toHaveLength(0);
    await act(async () => { withTestId(renderer, "choice-detail-toggle-detail")[0].props.onPress(); });
    const detailNode = textsByContent(renderer, LONG_DETAIL);
    expect(detailNode).toHaveLength(1);
    const detailStyle = resolvedStyle(detailNode[0]);
    expect(detailStyle.overflowWrap, "itemDetailBlock detail 必须 overflowWrap:anywhere").toBe("anywhere");
    expect(detailStyle.wordBreak, "itemDetailBlock detail 必须 wordBreak:break-word").toBe("break-word");
    expect(detailStyle.minWidth).toBe(0);
    expect(detailStyle.flexShrink).toBe(1);
    const expandedAfterDetail = renderer.root.findAll((n: any) => n.type === "Text" && n.props.children === B64 && n.props.numberOfLines === undefined && resolvedStyle(n).overflowWrap === "anywhere");
    expect(expandedAfterDetail.length, "带 detail 展开后同步解除该选项 B×64 说明单行并应用长词断行").toBe(1);
    expect(pressables(renderer).filter((n: any) => n.props.accessibilityLabel === "确认方案").length).toBe(1);
    expect(textsByContent(renderer, A64).length).toBe(1);
    expect(textsByContent(renderer, B64).length).toBe(1);
  } finally {
    await unmountStructure(renderer);
  }
});

test("R120 r2 结构 F1/F2: text 快捷推荐展开长 URL/小写无空格同样应用长词断行样式且不覆盖草稿", async () => {
  const view = mkView({
    cardId: "r120-r2-wrap-quick", mode: "text", allowNote: false,
    items: [{ id: "q-url", label: "带长链接的推荐", description: LONG_URL }, { id: "q-ascii", label: "长小写串", description: "a".repeat(96) }],
    actions: [{ id: "submit", label: "提交回答", kind: "primary", submitsSelections: true }],
  });
  const renderer = await renderCard(view);
  try {
    const input = renderer.root.findAll((n: any) => n.type === "TextInput" && n.props.accessibilityLabel === "回答内容")[0];
    await act(async () => { input.props.onChangeText("自定义草稿保持不变"); });
    for (const [id, text] of [["q-url", LONG_URL], ["q-ascii", "a".repeat(96)]] as const) {
      const toggle = withTestId(renderer, `choice-description-toggle-${id}`);
      expect(toggle, `${id}: 快捷推荐长词应有独立展开按钮`).toHaveLength(1);
      await act(async () => { toggle[0].props.onPress(); });
      const desc = textsByContent(renderer, text)[0];
      expect(desc.props.numberOfLines).toBeUndefined();
      const style = resolvedStyle(desc);
      expect(style.overflowWrap).toBe("anywhere");
      expect(style.wordBreak).toBe("break-word");
      expect(style.minWidth).toBe(0);
      expect(style.flexShrink).toBe(1);
      const currentInput = renderer.root.findAll((n: any) => n.type === "TextInput" && n.props.accessibilityLabel === "回答内容")[0];
      expect(currentInput.props.value).toBe("自定义草稿保持不变");
    }
  } finally {
    await unmountStructure(renderer);
  }
});

test("R120 r2 结构 F2: 静态兜底按字素簇校准——family×10/国旗×12 不再误报按钮；😀×18 在360/320窄宽及😀×16在320真实截断出现按钮；实测宽282下😀×16按钮消失不振荡", async () => {
  const view = mkView({
    cardId: "r120-r2-grapheme", items: [
      { id: "family", label: "家庭序列", description: "👨‍👩‍👧‍👦".repeat(10) },
      { id: "flag", label: "国旗序列", description: "🇨🇳".repeat(12) },
      { id: "emoji18", label: "18个笑脸", description: "😀".repeat(18) },
      { id: "emoji16", label: "16个笑脸", description: "😀".repeat(16) },
    ],
  });
  const renderer = await renderCard(view, compact);
  try {
    expect(withTestId(renderer, "choice-description-toggle-family"), "ZWJ 家庭序列×10实测约151px，静态/移动均不得误报").toHaveLength(0);
    expect(withTestId(renderer, "choice-description-toggle-flag"), "国旗×12实测约151px，不得按24个码点误报").toHaveLength(0);
    expect(withTestId(renderer, "choice-description-toggle-emoji18"), "😀×18估算约298px，移动兜底240px必须先给出展开入口").toHaveLength(1);
    // 360 窄屏真实可用约282px：18个仍截断保持按钮；16个约265px放得下，按钮消失。
    await act(async () => { textsByContent(renderer, "😀".repeat(18))[0].props.onLayout({ nativeEvent: { layout: { width: 282 } } }); });
    await act(async () => { textsByContent(renderer, "😀".repeat(16))[0].props.onLayout({ nativeEvent: { layout: { width: 282 } } }); });
    expect(withTestId(renderer, "choice-description-toggle-emoji18"), "282px下😀×18真实截断按钮必须持续显示，不因按钮占位反馈消失").toHaveLength(1);
    expect(withTestId(renderer, "choice-description-toggle-emoji16"), "282px下😀×16可完整单行，按钮应消失").toHaveLength(0);
    // 320 窄屏可用约242px：16/18 都截断，必须显示按钮。
    await act(async () => { textsByContent(renderer, "😀".repeat(16))[0].props.onLayout({ nativeEvent: { layout: { width: 242 } } }); });
    await act(async () => { textsByContent(renderer, "😀".repeat(18))[0].props.onLayout({ nativeEvent: { layout: { width: 242 } } }); });
    expect(withTestId(renderer, "choice-description-toggle-emoji16"), "242px下😀×16必须显示展开按钮").toHaveLength(1);
    expect(withTestId(renderer, "choice-description-toggle-emoji18"), "242px下😀×18必须显示展开按钮").toHaveLength(1);
    expect(withTestId(renderer, "choice-description-toggle-family")).toHaveLength(0);
    expect(withTestId(renderer, "choice-description-toggle-flag")).toHaveLength(0);
  } finally {
    await unmountStructure(renderer);
  }
});

test("R120 r2 结构 F2: React Native onTextLayout 多行布局信号升级为需要展开（非 Web 无 DOM 测量），单行信号不误报；仍可点击展开解除 numberOfLines", async () => {
  const view = mkView({
    cardId: "r120-r2-native-layout", items: [
      { id: "n-multiline", label: "原生多行", description: "短到兜底估算不会展开的说明" },
      { id: "n-single", label: "原生单行", description: "原生单行短说明" },
    ],
  });
  const renderer = await renderCard(view);
  try {
    expect(withTestId(renderer, "choice-description-toggle-n-multiline")).toHaveLength(0);
    expect(typeof textsByContent(renderer, "短到兜底估算不会展开的说明")[0].props.onTextLayout, "description 必须接入 RN onTextLayout").toBe("function");
    await act(async () => {
      textsByContent(renderer, "短到兜底估算不会展开的说明")[0].props.onTextLayout({
        nativeEvent: { lines: [{ text: "短到兜底估算" }, { text: "不会展开的说明" }] },
      });
    });
    expect(withTestId(renderer, "choice-description-toggle-n-multiline"), "RN 实测两行折叠时必须提供展开入口").toHaveLength(1);
    expect(withTestId(renderer, "choice-description-toggle-n-single")).toHaveLength(0);
    await act(async () => { withTestId(renderer, "choice-description-toggle-n-multiline")[0].props.onPress(); });
    expect(textsByContent(renderer, "短到兜底估算不会展开的说明")[0].props.numberOfLines).toBeUndefined();
    expect(withTestId(renderer, "choice-description-toggle-n-multiline")[0].props.accessibilityState).toEqual({ expanded: true });
    // 单行信号不触发任何多余按钮。
    await act(async () => {
      textsByContent(renderer, "原生单行短说明")[0].props.onTextLayout({ nativeEvent: { lines: [{ text: "原生单行短说明" }] } });
    });
    expect(withTestId(renderer, "choice-description-toggle-n-single")).toHaveLength(0);
  } finally {
    await unmountStructure(renderer);
  }
});
