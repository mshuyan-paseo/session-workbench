import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { PendingChoicesPanel } from "../../client/choices/pending-choices";
import * as pendingChoicesModule from "../../client/choices/pending-choices";

/**
 * R122 独立审查 O-01 先红后绿 UI 结构负例：
 * 已有 answerId 被原位更新并重新标记未读（updatedAt 变更或已读→未读）时，
 * 即使用户此前折叠过旧版本，也自动展开新版内容；用户对本次新修订主动折叠后，
 * 同版重渲染/标已读不强行展开；再次由已读变未读则重新自动展开。
 */
const QA_KEY = "session-workbench-qa-answers";
const lightTheme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "rgba(26, 26, 30, 0.063)",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { sm: 12, base: 14 },
} as any;
const wide = { compact: false, platform: "web" } as any;
beforeEach(() => { resetHarness(); (pendingChoicesModule as any).resetQaReadTombstonesForTests?.(); });

function qaDoc(defs: Array<Record<string, any>>) {
  const items: Record<string, any> = {};
  for (const def of defs) {
    const answerId = def.answerId ?? "qa-1";
    const read = def.read === true;
    items[answerId] = {
      answerId,
      question: def.question ?? "问题",
      ...(def.summary !== undefined ? { summary: def.summary } : {}),
      answer: def.answer ?? "回答",
      read,
      readAt: read ? (def.readAt ?? def.updatedAt ?? 2000) : null,
      createdAt: def.createdAt ?? 1000,
      updatedAt: def.updatedAt ?? 2000,
    };
  }
  const order = Object.keys(items).sort((a, b) => items[b].updatedAt - items[a].updatedAt || Number(/(\d+)$/.exec(b)?.[1] ?? 0) - Number(/(\d+)$/.exec(a)?.[1] ?? 0));
  return { version: 1, agentId: "agent-a", seq: Object.keys(items).length, order, items };
}
function setAnswers(defs: Array<Record<string, any>>) {
  harness.clientState.agents = [{
    id: "agent-a", workspaceId: "ws", title: "t", status: "idle", backgroundWork: { count: 0 },
    metadata: { [QA_KEY]: qaDoc(defs) },
  }] as any;
}
const panelProps = () => ({
  agentId: "agent-a", workspaceId: "ws", theme: lightTheme, layout: wide,
  openPopover: vi.fn(), openScreen: vi.fn(), close: vi.fn(), host: { id: "h", label: "H" },
});
const nodesByTestId = (renderer: any, testID: string): any[] => renderer.root.findAll((n: any) => n.props?.testID === testID);
const hasTestId = (renderer: any, testID: string): boolean => nodesByTestId(renderer, testID).length > 0;
const markdownNodes = (renderer: any): any[] => renderer.root.findAll((n: any) => n.type === "Markdown");
function textOf(node: any): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return textOf(node.children ?? node.props?.children ?? []);
}
function textById(renderer: any, testID: string): string {
  const nodes = nodesByTestId(renderer, testID);
  const host = nodes.find((node: any) => typeof node.type === "string") ?? nodes[nodes.length - 1];
  return host ? textOf(host) : "";
}
function toggleNode(renderer: any) {
  return renderer.root.findAll((n: any) => n.props?.testID === "qa-answer-toggle-qa-1" && typeof n.props?.onPress === "function")[0];
}
async function pressToggle(renderer: any) {
  const node = toggleNode(renderer);
  expect(node, "找不到回答折叠/展开按钮").toBeTruthy();
  await act(async () => { await node.props.onPress(); });
}
async function refreshPanel(renderer: any) {
  await act(async () => {
    renderer.update(h(PendingChoicesPanel, panelProps()));
    await Promise.resolve();
  });
}

test("O-01 已有回答原位更新并重标未读（updatedAt 变更）：先折叠旧版 → 原位更新 → 自动展开新版内容与摘要/未读徽标；对本次新版主动折叠后同版重渲染保持折叠", async () => {
  setAnswers([{ question: "原位更新问题", summary: "旧版摘要", answer: "### 旧版回答\n\n- 旧版内容", read: false, createdAt: 1000, updatedAt: 2000 }]);
  const renderer = await renderStructure(h(PendingChoicesPanel, panelProps()));
  try {
    // 初始默认展开旧版。
    expect(toggleNode(renderer).props.accessibilityState).toMatchObject({ expanded: true });
    expect(markdownNodes(renderer)).toHaveLength(1);
    expect(markdownNodes(renderer)[0].props.children).toBe("### 旧版回答\n\n- 旧版内容");
    expect(textById(renderer, "qa-answer-summary-qa-1")).toBe("旧版摘要");

    // 用户对旧版本主动折叠。
    await pressToggle(renderer);
    expect(toggleNode(renderer).props.accessibilityState).toMatchObject({ expanded: false });
    expect(hasTestId(renderer, "qa-answer-body-qa-1")).toBe(false);
    expect(markdownNodes(renderer)).toHaveLength(0);

    // 同一 answerId 原位更新并重新标记未读（updatedAt 变更、内容/摘要更新）。
    setAnswers([{ question: "原位更新问题", summary: "新版摘要", answer: "### 新版回答\n\n- **新版内容**", read: false, createdAt: 1000, updatedAt: 3000 }]);
    await refreshPanel(renderer);
    expect(toggleNode(renderer).props.accessibilityState).toMatchObject({ expanded: true });
    expect(hasTestId(renderer, "qa-answer-body-qa-1")).toBe(true);
    const md = markdownNodes(renderer);
    expect(md).toHaveLength(1);
    expect(md[0].props.children).toBe("### 新版回答\n\n- **新版内容**");
    expect(textById(renderer, "qa-answer-summary-qa-1")).toBe("新版摘要");
    expect(hasTestId(renderer, "qa-answer-unread-badge-qa-1")).toBe(true);
    expect(hasTestId(renderer, "qa-answer-unread-dot-qa-1")).toBe(true);

    // 用户针对本次新修订主动折叠；同版重渲染（同 updatedAt/read）不得被强行重新展开。
    await pressToggle(renderer);
    expect(toggleNode(renderer).props.accessibilityState).toMatchObject({ expanded: false });
    expect(markdownNodes(renderer)).toHaveLength(0);
    setAnswers([{ question: "原位更新问题", summary: "新版摘要", answer: "### 新版回答\n\n- **新版内容**", read: false, createdAt: 1000, updatedAt: 3000 }]);
    await refreshPanel(renderer);
    expect(toggleNode(renderer).props.accessibilityState).toMatchObject({ expanded: false });
    expect(hasTestId(renderer, "qa-answer-body-qa-1")).toBe(false);
    expect(markdownNodes(renderer)).toHaveLength(0);
  } finally {
    await unmountStructure(renderer);
  }
});

test("O-01 已读→未读（updatedAt 不变）同样自动展开；用户对重新未读版本主动折叠后同版重渲染保持折叠", async () => {
  setAnswers([{ question: "重新未读问题", answer: "旧已读正文", read: true, readAt: 2500, createdAt: 1000, updatedAt: 2000 }]);
  const renderer = await renderStructure(h(PendingChoicesPanel, panelProps()));
  try {
    expect(toggleNode(renderer).props.accessibilityState).toMatchObject({ expanded: true });
    expect(markdownNodes(renderer)[0].props.children).toBe("旧已读正文");
    await pressToggle(renderer);
    expect(toggleNode(renderer).props.accessibilityState).toMatchObject({ expanded: false });
    expect(markdownNodes(renderer)).toHaveLength(0);

    // 其他端/服务标未读：updatedAt 不变，仅 read true→false。
    setAnswers([{ question: "重新未读问题", answer: "旧已读正文", summary: "重新未读摘要", read: false, createdAt: 1000, updatedAt: 2000 }]);
    await refreshPanel(renderer);
    expect(toggleNode(renderer).props.accessibilityState).toMatchObject({ expanded: true });
    expect(hasTestId(renderer, "qa-answer-body-qa-1")).toBe(true);
    expect(markdownNodes(renderer)).toHaveLength(1);
    expect(markdownNodes(renderer)[0].props.children).toBe("旧已读正文");
    expect(textById(renderer, "qa-answer-summary-qa-1")).toBe("重新未读摘要");
    expect(hasTestId(renderer, "qa-answer-unread-badge-qa-1")).toBe(true);

    await pressToggle(renderer);
    expect(toggleNode(renderer).props.accessibilityState).toMatchObject({ expanded: false });
    setAnswers([{ question: "重新未读问题", answer: "旧已读正文", summary: "重新未读摘要", read: false, createdAt: 1000, updatedAt: 2000 }]);
    await refreshPanel(renderer);
    expect(toggleNode(renderer).props.accessibilityState).toMatchObject({ expanded: false });
    expect(markdownNodes(renderer)).toHaveLength(0);
  } finally {
    await unmountStructure(renderer);
  }
});
