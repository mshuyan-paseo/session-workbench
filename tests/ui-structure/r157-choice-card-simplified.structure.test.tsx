import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { renderStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { ChoiceCardSurface } from "../../client/choices/choice-card";
import { clearChoiceDraftsForAgent } from "../../client/choices/draft-store";
import { choicesRpc } from "../../shared/choices";

/**
 * R157 结构回归：对齐 Paseo 默认问答卡片的简洁层次。
 * 真实生产 ChoiceCardSurface：彻底没有背景「查看背景与依据」、选项「详情 ▸」、说明单行截断/「展开 ▸」与已提交历史详情回看；
 * 旧 detail 仍可解析传入但绝不渲染；选项/快捷推荐 description 自然多行完整显示并保留 wordBreak/overflowWrap 零横溢保护。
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
const NOW = Date.now();
const CARD_DETAIL = "LEGACY_CARD_DETAIL_MUST_NOT_RENDER_R157\n第二行旧背景依据";
const ITEM_DETAIL = "LEGACY_ITEM_DETAIL_MUST_NOT_RENDER_R157\n第二行旧选项详情";
const LONG_DESC = "先观察错误率与延迟 15 分钟，再决定是否扩大灰度；发布前请核对监控、告警与回滚脚本均已就绪，长标识符 release_rollback_checkpoint_for_mobile_narrow_viewport_r157_should_wrap_without_overflow。";

beforeEach(() => {
  resetHarness();
  clearChoiceDraftsForAgent("h", "agent-a");
});

function baseView(mode: "multi" | "single" | "text", over: Record<string, unknown> = {}) {
  return {
    cardId: `r157-${mode}`,
    title: "请选择发布窗口",
    hint: "确认前请核对上方对话原文",
    mode,
    allowNote: true,
    groups: [],
    detail: CARD_DETAIL,
    items: [
      { id: "opt-a", label: "今晚 22:00 小流量灰度", description: LONG_DESC, detail: ITEM_DETAIL },
      { id: "opt-b", label: "明天 10:00 直接全量", defaultChecked: true, recommended: true, description: "默认推荐窗口，值班同学全程在场；发布前请核对灰度、监控与回滚窗口。", detail: ITEM_DETAIL },
    ],
    actions: [{ id: "confirm", label: "确认并提交", kind: "primary", submitsSelections: true }],
    state: "awaiting",
    submission: null,
    resolved: null,
    createdAt: NOW,
    expiresAt: NOW + 600_000,
    ...over,
  } as any;
}

function texts(renderer: any): string[] {
  return renderer.root.findAll((n: any) => n.type === "Text").map((n: any) => [].concat(n.props.children ?? []).join("")).filter(Boolean);
}
function flatStyle(node: any): Record<string, any> {
  const style = typeof node.props.style === "function" ? node.props.style({ pressed: false }) : node.props.style;
  return Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : (style ?? {});
}
function expectNoRetiredDetailUi(renderer: any) {
  const all = renderer.root.findAll((n: any) => Boolean(n.props));
  const labels = all.map((n: any) => n.props?.accessibilityLabel).filter((v: any) => typeof v === "string");
  for (const banned of ["▸ 查看背景与依据", "▾ 收起背景", "详情 ▸", "收起 ▾", "展开 ▸", "选项详情回看"]) {
    expect(labels, `不得再有旧详情/展开按钮: ${banned}`).not.toContain(banned);
  }
  const testIds = all.map((n: any) => n.props?.testID).filter((v: any) => typeof v === "string");
  expect(testIds.some((id: string) => id.startsWith("choice-detail-toggle-") || id.startsWith("choice-description-toggle-"))).toBe(false);
  expect(testIds).not.toContain("choice-background-detail");
  expect(testIds).not.toContain("choice-history-option-review");
  const joined = texts(renderer).join("\n");
  for (const banned of ["查看背景与依据", "收起背景", "详情 ▸", "展开 ▸", "收起 ▾", "选项详情回看", "LEGACY_CARD_DETAIL_MUST_NOT_RENDER_R157", "LEGACY_ITEM_DETAIL_MUST_NOT_RENDER_R157"]) {
    expect(joined, `不得渲染旧详情/展开文案或旧 detail 正文: ${banned}`).not.toContain(banned);
  }
}

for (const mode of ["multi", "single"] as const) {
  test(`R157 结构 ${mode}: 选项行只保留简洁标签+推荐标+自然多行说明；旧卡片/选项 detail 传入了也绝不渲染任何背景/详情/展开按钮或单行截断`, async () => {
    const view = baseView(mode);
    const r = await renderStructure(h(ChoiceCardSurface, { agentId: "agent-a", hostId: "h", view, interactive: true, testID: `r157-${mode}-card`, theme, layout: wide }));
    expectNoRetiredDetailUi(r);
    const joined = texts(r).join("\n");
    expect(joined).toContain("请选择发布窗口");
    expect(joined).toContain("确认前请核对上方对话原文");
    expect(joined).toContain("推荐");
    expect(joined).toContain(LONG_DESC);
    expect(joined).toContain("默认推荐窗口，值班同学全程在场；发布前请核对灰度、监控与回滚窗口。");
    const desc = r.root.findAll((n: any) => n.props?.testID === "choice-description-opt-a" && n.type === "Text")[0];
    expect(desc).toBeTruthy();
    expect(desc.props.numberOfLines, "说明不再 numberOfLines=1 截断").toBeUndefined();
    expect([].concat(desc.props.children).join("")).toBe(LONG_DESC);
    const style = flatStyle(desc);
    expect(style.overflowWrap === "anywhere" || style.wordBreak === "break-word").toBe(true);
    expect(style.minWidth).toBe(0);
    // 简洁层次：仍保留清晰的标题、说明、单/多选行、备注输入框与底部操作按钮。
    expect(joined).toContain("补充说明（可选）");
    expect(r.root.findAll((n: any) => n.type === "Pressable" && n.props.accessibilityLabel === "确认并提交").length).toBe(1);
    expect(r.root.findAll((n: any) => n.type === "Pressable" && n.props.accessibilityRole === (mode === "single" ? "radio" : "checkbox")).length).toBe(2);
  });
}

test("R157 结构 text: 快捷推荐只保留标签+推荐标+自然多行简短说明，不再有详情/展开按钮；点击主体仍填入回答", async () => {
  const view = baseView("text", {
    notePlaceholder: "输入你的回答…",
    items: [
      { id: "quick-a", label: "保持灰度", recommended: true, description: LONG_DESC, detail: ITEM_DETAIL },
      { id: "quick-b", label: "直接全量", description: "明天上午由值班同学执行全量并观察监控。", detail: ITEM_DETAIL },
    ],
    actions: [{ id: "submit", label: "提交回答", kind: "primary", submitsSelections: true }],
  });
  const r = await renderStructure(h(ChoiceCardSurface, { agentId: "agent-a", hostId: "h", view, interactive: true, testID: "r157-text-card", theme, layout: wide }));
  expectNoRetiredDetailUi(r);
  const joined = texts(r).join("\n");
  expect(joined).toContain("快捷推荐（点一下填入文字框）");
  expect(joined).toContain(LONG_DESC);
  expect(joined).toContain("明天上午由值班同学执行全量并观察监控。");
  const desc = r.root.findAll((n: any) => n.props?.testID === "choice-description-quick-a" && n.type === "Text")[0];
  expect(desc).toBeTruthy();
  expect(desc.props.numberOfLines).toBeUndefined();
  expect(flatStyle(desc).overflowWrap === "anywhere" || flatStyle(desc).wordBreak === "break-word").toBe(true);
  const quick = r.root.findAll((n: any) => n.props?.testID === "choice-quick-quick-a" && typeof n.props?.onPress === "function")[0];
  await act(async () => { quick.props.onPress(); await new Promise<void>(resolve => setImmediate(resolve)); });
  const input = r.root.findAll((n: any) => n.type === "TextInput" && n.props?.accessibilityLabel === "回答内容")[0];
  expect(input.props.value).toBe("保持灰度");
});

test("R157 结构 已提交历史卡: 只保留提交摘要/所选标签/备注/状态，不再有「选项详情回看」或任何详情按钮，旧 detail 不渲染", async () => {
  const view = baseView("multi", {
    state: "submitted",
    submission: { action: "confirm", selectedIds: ["opt-a", "opt-b"], note: "按推荐窗口执行", submittedAt: NOW, messageId: "m-r157", sendFailed: false },
  });
  const r = await renderStructure(h(ChoiceCardSurface, { agentId: "agent-a", hostId: "h", view, interactive: false, testID: "r157-history-card", theme, layout: wide }));
  expectNoRetiredDetailUi(r);
  const joined = texts(r).join("\n");
  expect(joined).toContain("确认并提交 · 2 项");
  expect(joined).toContain("今晚 22:00 小流量灰度");
  expect(joined).toContain("补充说明：按推荐窗口执行");
  expect(joined).toContain("已提交");
  // 旧的「展开全部」摘要折叠与 R74 选项详情无关，保持原行为（此处仅 2 项不出现）。
    expect(r.root.findAll((n: any) => n.type === "Pressable" && n.props.accessibilityLabel === "重试").length).toBe(0);
});

test("R157 结构 已撤回/已过期历史卡: 状态说明仍简洁可读，旧 detail 与详情回看不复活", async () => {
  for (const state of ["resolved", "expired"] as const) {
    const view = baseView("multi", {
      state, resolved: state === "resolved" ? { reason: "withdrawn", at: NOW, note: "用户已决定暂缓" } : null,
    });
    const r = await renderStructure(h(ChoiceCardSurface, { agentId: "agent-a", hostId: "h", view, interactive: false, testID: `r157-${state}-card`, theme, layout: wide }));
    expectNoRetiredDetailUi(r);
    const joined = texts(r).join("\n");
    expect(joined).toContain(state === "resolved" ? "已撤回" : "卡片已过期");
    expect(joined).not.toContain("LEGACY_CARD_DETAIL_MUST_NOT_RENDER_R157");
    expect(joined).not.toContain("LEGACY_ITEM_DETAIL_MUST_NOT_RENDER_R157");
  }
  // 不应发起任何 RPC（纯静态历史展示）
  expect(harness.rpcCalls.filter(c => c.name === choicesRpc.name).length).toBe(0);
});
