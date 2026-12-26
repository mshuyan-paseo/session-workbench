import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { QaFocusScreen } from "../../client/qa/qa-focus";
import { QA_CONTROL_RPC_NAME, deriveReview, type QaDoc, type QaTopic } from "../../shared/qa-contract";

/**
 * R166 真实生产组件 QaFocusScreen 结构回归：
 *  - 用户文本 (qa-user-message) 与卡片操作回执 (qa-user-action) 共用同一聊天气泡样式；
 *  - 浅/深主题专属底色 + 1px 边框 + 圆角 14/右下 4 + 内边距 12×10 + 右对齐收窄 88%（紧凑）/82%（桌面）；
 *  - 每个气泡均带 11px / 600 的低饱和「我」标签；
 *  - AI 回复保持全宽、透明无框、Markdown 渲染，与用户气泡形成清晰对比。
 */

const lightTheme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "rgba(26, 26, 30, 0.063)",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { base: 14, sm: 12, lg: 16 },
} as any;
const darkTheme = {
  colors: {
    surface0: "#181B1A", surface1: "#1E2120", surface2: "#272A29", border: "rgba(250, 250, 250, 0.035)",
    foreground: "#fafafa", foregroundMuted: "#A1A5A4", accent: "#20744A", accentForeground: "#ffffff",
    statusSuccess: "#6cb17b", statusWarning: "#c09664", statusDanger: "#d8847b",
  },
  fontSize: { base: 14, sm: 12, lg: 16 },
} as any;
const wide = { compact: false, platform: "web" } as any;
const compact = { compact: true, platform: "ios" } as any;
const host = { id: "host-r166", label: "Host R166" } as any;
const NOW = Date.now();

const bubblesByTestId = {
  light: { bg: "#EFF6FF", border: "#BFDBFE", label: "#456B9E" },
  dark: { bg: "#1E293B", border: "#3B5A82", label: "#93B6E8" },
} as const;

beforeEach(() => { resetHarness(); });

function topic(seq: number): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, title: "CPU 内存显示", createdAt: NOW - 1000, updatedAt: NOW + seq,
    settledAt: null, revision: 4, unreadAssistant: true, awaiting: null, turnCount: 3, turnIds: ["t-1", "t-2", "t-3"],
    lastAssistantTurnId: "t-3", cardBindings: [],
  };
}
function qaDoc(entries: QaTopic[]): QaDoc {
  const T = NOW + 10;
  const doc: QaDoc = {
    version: 1, agentId: "a1", revision: 3, nextSeq: entries.length, archivedAt: null, updatedAt: T,
    review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: Object.fromEntries(entries.map(t => [t.topicId, t])),
  };
  doc.review = deriveReview(doc, T, doc.review.alertRevision);
  return doc;
}
function flatStyle(node: any): Record<string, any> {
  const style = typeof node.props.style === "function" ? node.props.style({ pressed: false }) : node.props.style;
  return Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : (style ?? {});
}
function textOf(node: any): string {
  return node.findAll((child: any) => child.type === "Text").map((t: any) => [].concat(t.props.children).join("")).join("");
}

const ROUNDS = [
  { turnId: "t-1", blocks: [
    { kind: "text", role: "user", text: "CPU 内存显示为什么和任务管理器不一致？" },
    { kind: "text", role: "assistant", text: "### CPU 内存口径核对\n\n建议以 **会话进程实际占用** 为准。" },
  ] },
  { turnId: "t-2", blocks: [
    { kind: "user_action", role: "user", cardId: "c-1", action: "confirm", actionLabel: "确认口径", selectedIds: ["status"], selectedLabels: ["按会话进程实际占用"], note: "以后都按这个口径" },
    { kind: "text", role: "assistant", text: "已记录：统一按 **会话进程实际占用** 口径。" },
  ] },
  { turnId: "t-3", blocks: [
    { kind: "text", role: "user", text: "如果同时开着两个会话，这个口径会分开算吗？\n\n另外请把排查步骤按优先级列给我。" },
    { kind: "text", role: "assistant", text: "### 排查建议\n\n1. 先看 **RSS 合计**\n2. 再按会话明细定位" },
  ] },
];

async function renderFocus(theme: any, layout: any) {
  harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata: { "session-workbench-qa": qaDoc([topic(1)]) } }] as any;
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return { ok: true, action: "get_topic", topicMeta: topic(1), rounds: ROUNDS, nextCursor: null, source: "archive", contextComplete: true };
    }
    throw new Error(`unexpected action ${input.action}`);
  };
  const r = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", topicId: "qa-1", params: { agentId: "a1", topicId: "qa-1" }, theme, layout, host,
    navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  return r;
}

async function assertBubbleLayout(theme: any, layout: any, tag: "light" | "dark", compactMode: boolean) {
  const r = await renderFocus(theme, layout);
  const palette = bubblesByTestId[tag];
  const ratio = compactMode ? "88%" : "82%";
  const messages = r.root.findAll((n: any) => n.type === "View" && n.props?.testID === "qa-user-message");
  const actions = r.root.findAll((n: any) => n.type === "View" && n.props?.testID === "qa-user-action");
  expect(messages.length, "两段用户文本各自 qa-user-message 气泡").toBe(2);
  expect(actions.length, "卡片操作回执保留 qa-user-action 气泡").toBe(1);
  const bubbles = [...messages, ...actions];
  for (const bubble of bubbles) {
    const style = flatStyle(bubble);
    expect(style.backgroundColor).toBe(palette.bg);
    expect(style.backgroundColor).not.toBe(theme.colors.surface0);
    expect(style.backgroundColor).not.toBe(theme.colors.surface1);
    expect(style.borderWidth).toBe(1);
    expect(style.borderColor).toBe(palette.border);
    expect(style.borderRadius).toBe(14);
    expect(style.borderBottomRightRadius).toBe(4);
    expect(style.paddingHorizontal).toBe(12);
    expect(style.paddingVertical).toBe(10);
    expect(style.alignSelf).toBe("flex-end");
    expect(style.maxWidth).toBe(ratio);
    const labels = bubble.findAll((n: any) => n.type === "Text" && n.props?.testID === "qa-user-label");
    expect(labels.length, "每个用户气泡顶部有且仅有一个「我」标签").toBe(1);
    expect([].concat(labels[0]!.props.children).join("")).toBe("我");
    const labelStyle = flatStyle(labels[0]!);
    expect(labelStyle.fontSize).toBe(11);
    expect(labelStyle.fontWeight).toBe("600");
    expect(labelStyle.color).toBe(palette.label);
  }
  // 操作回执正文完整取主题前景色。
  const actionTexts = actions[0]!.findAll((n: any) => n.type === "Text" && n.props?.testID !== "qa-user-label");
  expect(actionTexts.map((n: any) => [].concat(n.props.children).join("")).join("\n")).toContain("你选择了：按会话进程实际占用");
  expect(textOf(actions[0]!)).toContain("补充：以后都按这个口径");
  for (const t of actionTexts) {
    expect(flatStyle(t).color).toBe(theme.colors.foreground);
    expect(flatStyle(t).fontSize).toBe(theme.fontSize.base);
  }
  // AI 回复保持全宽无框干净 Markdown。
  const markdownNodes = r.root.findAll((n: any) => n.type === "Markdown");
  expect(markdownNodes.length, "两段用户 Markdown 文本 + 三条 AI 回复").toBe(5);
  const aiWrappers = markdownNodes.map((n: any) => n.parent).filter((p: any) => p && p.type === "View" && p.props?.testID === undefined);
  expect(aiWrappers.length, "三条 AI 回复块保持全宽无框").toBe(3);
  for (const wrapper of aiWrappers) {
    const style = flatStyle(wrapper);
    expect(style.width).toBe("100%");
    expect(style.minWidth).toBe(0);
    expect(style.backgroundColor).toBeUndefined();
    expect(style.borderWidth).toBeUndefined();
    expect(style.borderColor).toBeUndefined();
    expect(style.maxWidth).toBeUndefined();
  }
  return r;
}

test("R166 UI 结构: 浅色紧凑专注页——qa-user-message×2 与 qa-user-action 统一浅蓝底/1px蓝边/88%/圆角14·右下4/12×10 内边距与 11px「我」标签；AI 全宽无框", async () => {
  await assertBubbleLayout(lightTheme, compact, "light", true);
});

test("R166 UI 结构: 深色桌面专注页——同一套气泡 helper 输出深灰蓝底/1px蓝灰边/82%/圆角14·右下4/12×10 内边距与高对比「我」标签；AI 全宽无框", async () => {
  await assertBubbleLayout(darkTheme, wide, "dark", false);
});
