import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { PendingChoicesPill, PendingChoicesPanel } from "../../client/choices/pending-choices";
import { CHOICES_METADATA_KEY } from "../../shared/choices";

/**
 * R80（派单 221）：待确认胶囊直接复用宿主 ComposerPill（与需求、目标胶囊一致），不再自绘 Pressable/Text。
 * 橙色只保留在传给宿主 icon 的 MessageSquareText 组件：尺寸用宿主传入的 size，颜色固定取 theme.colors.statusWarning；
 * 组件引用按颜色 useMemo 保持稳定，普通重渲染/计数变化不重新挂载图标；0 张仍返回 null；点击仍打开原待确认面板。
 */
const lightTheme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "rgba(26, 26, 30, 0.063)",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { sm: 12, base: 14 },
} as any;
const darkTheme = {
  colors: { ...lightTheme.colors, surface0: "#181B1A", surface1: "#1E2120", foreground: "#fafafa", foregroundMuted: "#A1A5A4", statusWarning: "#c09664" },
  fontSize: { ...lightTheme.fontSize },
} as any;
const wide = { compact: false, platform: "web" } as any;
const compact = { compact: true, platform: "ios" } as any;

beforeEach(() => { resetHarness(); });

function pendingCard(cardId: string, patch: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    cardId, inputKey: `key-${cardId}`, title: `待确认 ${cardId}`, mode: "multi", allowNote: false,
    groups: [], items: [{ id: "opt-a", label: "选项 A" }],
    actions: [{ id: "send", label: "发送", kind: "primary", submitsSelections: true }],
    createdAt: now, expiresAt: now + 600_000, submission: null, resolved: null, ...patch,
  };
}

function choicesDoc(cards: Record<string, unknown>) {
  return { version: 1, agentId: "agent-a", nextSeq: Object.keys(cards).length + 1, archivedAt: null, updatedAt: Date.now(), cards };
}

function setChoices(cards: Record<string, unknown>) {
  harness.clientState.agents = [{
    id: "agent-a", workspaceId: "ws", title: "t", status: "idle", backgroundWork: { count: 0 },
    metadata: { [CHOICES_METADATA_KEY]: choicesDoc(cards) },
  }] as any;
}

const pillProps = (patch: Record<string, unknown> = {}) => ({
  agentId: "agent-a", workspaceId: "ws", theme: lightTheme, layout: wide,
  openPopover: vi.fn(), openScreen: vi.fn(), host: { id: "h", label: "H" }, ...patch,
});

const hostPills = (renderer: any): any[] => renderer.root.findAll((n: any) => n.type === "ComposerPill");

async function renderIcon(icon: any, props: { size: number; color: string }) {
  const renderer = await renderStructure(h(icon, props));
  const tree = renderer.toJSON() as any;
  await unmountStructure(renderer);
  return tree;
}

test("R80 结构: 待确认胶囊渲染宿主 ComposerPill（label 待确认 · N），不自绘 Pressable/Text，也不向宿主传尺寸样式", async () => {
  setChoices({ "r80-c1": pendingCard("r80-c1"), "r80-c2": pendingCard("r80-c2") });
  for (const [theme, layout, tag] of [[lightTheme, wide, "light/wide"], [darkTheme, compact, "dark/compact"]] as const) {
    const props = pillProps({ theme, layout });
    const renderer = await renderStructure(h(PendingChoicesPill, props));
    const pills = hostPills(renderer);
    expect(pills, `${tag}: 恰好渲染一个宿主 ComposerPill`).toHaveLength(1);
    const pill = pills[0];
    expect(pill.props.label).toBe("问答 · 2待答");
    expect(typeof pill.props.icon).toBe("function");
    expect(typeof pill.props.onPress).toBe("function");
    // 与需求/目标胶囊写法一致：只传 icon/label/onPress，title 交由宿主默认取 label；不传 style、不自绘外壳。
    expect(pill.props.title).toBeUndefined();
    expect(pill.props.style).toBeUndefined();
    expect(renderer.root.findAll((n: any) => n.type === "Pressable" || n.type === "Text" || n.type === "View")).toHaveLength(0);
    await unmountStructure(renderer);
  }
});

test("R80 结构: 图标组件把宿主传入的 size 原样交给 MessageSquareText，颜色只取主题 statusWarning（忽略宿主默认前景色）", async () => {
  setChoices({ "r80-c1": pendingCard("r80-c1") });
  for (const theme of [lightTheme, darkTheme]) {
    const renderer = await renderStructure(h(PendingChoicesPill, pillProps({ theme })));
    const icon = hostPills(renderer)[0].props.icon;
    // 宿主 ComposerPill 对组件图标传 {size:14,color:foregroundMuted}；组件必须保留尺寸、改用 statusWarning。
    const iconTree = await renderIcon(icon, { size: 14, color: theme.colors.foregroundMuted });
    expect(iconTree.type).toBe("Icon");
    expect(iconTree.props).toMatchObject({ name: "MessageSquareText", size: 14, color: theme.colors.statusWarning });
    // 尺寸来自宿主入参而非写死：宿主若给其它 size，同样原样透传。
    const resized = await renderIcon(icon, { size: 18, color: theme.colors.foregroundMuted });
    expect(resized.props).toMatchObject({ name: "MessageSquareText", size: 18, color: theme.colors.statusWarning });
    await unmountStructure(renderer);
  }
});

test("R80 结构: 图标组件引用按 statusWarning 颜色 useMemo 稳定——普通重渲染与计数变化不换引用，颜色变化才更新", async () => {
  setChoices({ "r80-c1": pendingCard("r80-c1"), "r80-c2": pendingCard("r80-c2") });
  const props = pillProps();
  const renderer = await renderStructure(h(PendingChoicesPill, props));
  const firstIcon = hostPills(renderer)[0].props.icon;
  expect(hostPills(renderer)[0].props.label).toBe("问答 · 2待答");
  // 同一胶囊实例重渲染（例如宿主广播无关字段）：仍取到同一个组件引用。
  await act(async () => {
    renderer.update(h(PendingChoicesPill, pillProps()));
  });
  expect(hostPills(renderer)[0].props.icon).toBe(firstIcon);
  // 计数变化（提交一张）：label 立即减 1，图标组件引用保持不变，不会重新挂载。
  setChoices({ "r80-c2": pendingCard("r80-c2") });
  await act(async () => {
    renderer.update(h(PendingChoicesPill, pillProps()));
  });
  expect(hostPills(renderer)[0].props.label).toBe("问答 · 1待答");
  expect(hostPills(renderer)[0].props.icon).toBe(firstIcon);
  // 主题切换导致 statusWarning 变色：按颜色依赖生成新组件（颜色来自新主题）。
  const darkProps = pillProps({ theme: darkTheme });
  await act(async () => {
    renderer.update(h(PendingChoicesPill, darkProps));
  });
  const darkIcon = hostPills(renderer)[0].props.icon;
  expect(darkIcon).not.toBe(firstIcon);
  expect((await renderIcon(darkIcon, { size: 14, color: darkTheme.colors.foregroundMuted })).props).toMatchObject({ color: darkTheme.colors.statusWarning });
  await unmountStructure(renderer);
});

test("R80 结构: 0 张待确认仍彻底隐藏（不渲染 ComposerPill），点击宿主胶囊仍打开原 PendingChoicesPanel", async () => {
  harness.clientState.agents = [{ id: "agent-a", workspaceId: "ws", title: "t", status: "idle", backgroundWork: { count: 0 }, metadata: {} }] as any;
  const hidden = await renderStructure(h(PendingChoicesPill, pillProps()));
  expect(hidden.toJSON()).toBeNull();
  await unmountStructure(hidden);
  setChoices({ "r80-c1": pendingCard("r80-c1") });
  const props = pillProps();
  const renderer = await renderStructure(h(PendingChoicesPill, props));
  const pill = hostPills(renderer)[0];
  await act(async () => { await pill.props.onPress(); });
  expect(props.openPopover).toHaveBeenCalledTimes(1);
  const Content = props.openPopover.mock.calls[0][0];
  expect(typeof Content).toBe("function");
  const panel = Content({ ...props, close: vi.fn() });
  expect(panel.type).toBe(PendingChoicesPanel);
  expect(panel.props.agentId).toBe("agent-a");
  await unmountStructure(renderer);
});
