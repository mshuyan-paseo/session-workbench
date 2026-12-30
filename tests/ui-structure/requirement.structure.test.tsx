/**
 * G2 runtime structure scenarios — canonical-v3（与 rws/asc 同一 harness）。
 *
 * 用 react-test-renderer 渲染真实组件树（真实 React 语义：render-phase 重置、
 * effect 时序、状态更新与重渲染），宿主 SDK / react-native 由 scripts/ui-structure
 * 的忠实替身经 vitest alias 提供；不 vi.mock 这些模块。覆盖派单要求：
 *   胶囊显示/隐藏（0 条隐藏、>0 展示进度、全完成/全取消/待确认口径）；
 *   panel 全部状态（空、仅未完成、混合带清理行与分隔线、仅已完成、读取中、
 *   compact 窄屏 vs wide 宽屏、点击「清理已完成」交互与状态更新、报错展示）；
 *   waiting 状态图标/排序/胶囊、点击展开 latestNote（仅一条、再点收起）、
 *   未完成项手动关单（set_status 真实 RPC + 宿主广播消费）与已结束项无按钮；
 *   跨会话切换（useAgent 按 agentId 键控，绝不串会话）。
 * v0.3.1+（dev）：视图改经官方 useAgent 从代理快照 metadata 原生响应式派生——
 *   场景通过注入/更新 harness.clientState.agents 快照并重渲染驱动（模拟宿主广播），
 *   不再使用插件私有订阅推送；守护进程重启后宿主重新水合快照即恢复（根治胶囊消失）。
 * 视觉红线：折叠态严格保持 v0.2.2 已验收的几何/字号/图标令牌；v0.3.0 新增
 * waiting（Clock/statusWarning 不弱化）与展开态备注/关单按钮，门禁同步收紧不放水。
 */
import { act, create } from "react-test-renderer";
import { Profiler, createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";

import {
  assertCleanStructure,
  renderStructure,
  unmountStructure,
  type JsonNode,
} from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import contribute from "../../index.client";
import { RequirementPanel } from "../../client/requirements/requirement-panel";
import { METADATA_KEY, requirementLiveRpc, requirementRpc, type RequirementItem, type RequirementLiveFacts, type RequirementView } from "../../shared/contracts";
import { HIDDEN_VIEW, isRequirementPillVisible, requirementSessionState, summarizeRequirements } from "../../shared/requirements";

const theme = {
  colors: {
    surface0: "#000", surface1: "#111", surface2: "#222", foreground: "#fff", foregroundMuted: "#aaa",
    accent: "#0af", accentForeground: "#000", border: "#444", statusSuccess: "#0c0", statusWarning: "#fc0", statusDanger: "#f00",
  },
  fontSize: { base: 14, sm: 12 },
} as any;
const wide = { compact: false, platform: "web" } as any;
const compact = { compact: true, platform: "ios" } as any;

const item = (patch: Partial<RequirementItem> = {}): RequirementItem => ({
  id: "R1", title: "需求", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1, ...patch,
});
const viewOf = (items: RequirementItem[], updatedAt = 1): RequirementView => {
  const summary = summarizeRequirements(items);
  return requirementRpc.output.parse({
    visible: items.length > 0,
    sessionState: requirementSessionState(summary),
    items, summary, updatedAt,
  });
};

const mixedItems = [
  item(),
  item({ id: "R2", title: "进行中", status: "in_progress" }),
  item({ id: "R3", title: "已完成", status: "done" }),
  item({ id: "R4", title: "已取消", status: "cancelled" }),
];

beforeEach(() => {
  resetHarness();
  // 面板写动作默认回显隐藏视图；具体场景按需覆写。
  harness.rpcImpls[requirementRpc.name] = async () => HIDDEN_VIEW;
});

function textsOf(node: JsonNode | Array<JsonNode | string> | string | null, out: string[] = []): string[] {
  if (node == null) return out;
  if (typeof node === "string") { out.push(node); return out; }
  if (Array.isArray(node)) { for (const child of node) textsOf(child, out); return out; }
  for (const child of node.children ?? []) textsOf(child, out);
  return out;
}

function pillComponent(id = "requirement-checklist"): any {
  let Component: any;
  const subscribeHandle = Object.assign(() => {}, { ready: Promise.resolve() });
  const client = {
    addComposerPillItem: (def: any) => { if (def.id === id) Component = def.Component; return () => {}; },
    addAttachmentSource: () => () => {},
    addScreen: () => () => {},
    addCommandCenterItem: () => () => {},
    addAction: () => () => {},
    addKeybinding: () => () => {},
    // L-5（派单 100-C）：底线 >=0.22.0 宿主必然提供 addSlashCommand，替身忠实补齐。
    addSlashCommand: () => () => {},
    addTimelineRenderer: () => () => {},
    addTimelineTransformer: () => () => {},
    rpc: async () => ({}),
    subscribe: () => subscribeHandle,
    composers: () => [],
  } as any;
  contribute(client);
  return Component;
}

const pillProps = (patch: any = {}) => ({
  agentId: "agent-a", workspaceId: "ws", theme, layout: wide,
  openPopover: () => {}, host: { id: "h", label: "H" }, ...patch,
});
const panelProps = (patch: any = {}) => ({
  agentId: "agent-a", workspaceId: "ws", theme, layout: wide,
  close: () => {}, openScreen: () => {}, host: { id: "h", label: "H" }, seed: null, ...patch,
});

/** 由视图构造 metadata 会话文档（形状与服务端写入完全一致）。 */
const docOf = (view: RequirementView, agentId: string) => ({
  version: 1, agentId, nextSeq: view.items.length + 1,
  archivedAt: view.visible ? null : 1, updatedAt: view.updatedAt ?? 0, items: view.items,
});

/** 注入/更新代理快照（模拟宿主客户端状态缓存与写入广播）。 */
const setAgentSnapshot = (agentId: string, metadata: Record<string, unknown>) => {
  const snapshot = { id: agentId, ref: { id: agentId }, hostId: "h", metadata };
  const index = harness.clientState.agents.findIndex((agent: any) => agent.id === agentId);
  if (index >= 0) harness.clientState.agents[index] = snapshot;
  else harness.clientState.agents.push(snapshot);
};
const setAgentView = (agentId: string, view: RequirementView) =>
  setAgentSnapshot(agentId, { [METADATA_KEY]: docOf(view, agentId) });

/** 快照变化后重渲染（真实 useAgent 经宿主订阅自动重渲染；替身经 update 驱动）。 */
const refresh = async (renderer: any, element: any) => {
  await act(async () => { renderer.update(element); });
};

/** 结构卫生守卫：渲染树中任何 accessibilityRole="button" 节点绝不嵌套在另一个 button 内
 * （RN Web 点击冒泡 / 读屏 accessible 吞按钮的根治断言）。 */
function nestedButtonViolations(node: any, insideButton: boolean, out: string[] = []): string[] {
  if (node == null || typeof node === "string") return out;
  if (Array.isArray(node)) { for (const child of node) nestedButtonViolations(child, insideButton, out); return out; }
  const isButton = node.props?.accessibilityRole === "button";
  if (isButton && insideButton) out.push(String(node.props?.accessibilityLabel ?? node.type));
  for (const child of node.children ?? []) nestedButtonViolations(child, insideButton || isButton, out);
  return out;
}
const assertNoNestedButtons = (tree: any) => {
  expect(nestedButtonViolations(tree, false)).toEqual([]);
};

/** 在 JSON 树中定位承载行几何的框架 View：其直接子节点含该编号的标题行 Pressable。 */
function findRowFrame(tree: any, id: string): any {
  const walk = (node: any): any => {
    if (node == null || typeof node === "string") return null;
    if (Array.isArray(node)) { for (const child of node) { const found = walk(child); if (found) return found; } return null; }
    if (node.type === "View" && (node.children ?? []).some((child: any) =>
      typeof child !== "string" && child.type === "Pressable" && String(child.props?.accessibilityLabel ?? "").startsWith(`${id} `))) {
      return node;
    }
    for (const child of node.children ?? []) { const found = walk(child); if (found) return found; }
    return null;
  };
  return walk(tree);
}

/** 在 JSON 树中按谓词深度优先查找第一个宿主节点。 */
function jsonFind(node: any, pred: (n: any) => boolean): any {
  if (node == null || typeof node === "string") return null;
  if (Array.isArray(node)) { for (const child of node) { const found = jsonFind(child, pred); if (found) return found; } return null; }
  if (pred(node)) return node;
  for (const child of node.children ?? []) { const found = jsonFind(child, pred); if (found) return found; }
  return null;
}

/** 行内标题行 Pressable（唯一带 `<id> ` 无障碍标签的可按压标题行）。 */
function rowPressNode(tree: any, id: string): any {
  const frame = findRowFrame(tree, id);
  return (frame?.children ?? []).find((child: any) =>
    typeof child !== "string" && child.type === "Pressable" && String(child.props?.accessibilityLabel ?? "").startsWith(`${id} `));
}

/** 标题列：Pressable 内 flex:1 + minWidth:0 的列 View。R71 起折叠行它必须只有 1 个子节点即标题 Text。 */
function titleColumnNode(tree: any, id: string): any {
  const press = rowPressNode(tree, id);
  expect(press).toBeTruthy();
  return jsonFind(press, (node) => node.type === "View" && node.props?.style?.flex === 1 && node.props?.style?.minWidth === 0);
}

/**
 * R174 扁平行合法形态：第一行仍是唯一标题 Text；已关闭行只有这一行；
 * 活跃行允许且仅允许第二行非可按压的实时副行（小图标 + 单行副文案），绝无大小/还差/批次等元信息容器。
 */
function expectTitleOnlyRow(tree: any, id: string, title: string) {
  const frame = findRowFrame(tree, id);
  expect(frame).toBeTruthy();
  const column = titleColumnNode(tree, id);
  expect(column).toBeTruthy();
  expect(column.children.length === 1 || column.children.length === 2).toBe(true);
  expect(column.children[0].type).toBe("Text");
  // R243：标题 <Text> 行首内联轻量编号（同一标题节点内的嵌套 Text 片段「Rxx 」+ 正文），编号不单独占一行。
  const inlineId = `${id} `;
  expect(textsOf(column.children[0])).toEqual([inlineId, title]);
  const inlineIdNode = jsonFind(column.children[0], (node) => node.type === "Text" && node.props?.testID === `requirement-title-id-${id}`);
  expect(inlineIdNode, "R243 行首编号必须内联在标题 <Text> 内").toBeTruthy();
  expect(inlineIdNode.props.style.color).toBe(theme.colors.foregroundMuted);
  expect(inlineIdNode.props.style.fontVariant).toEqual(["tabular-nums"]);
  const expected = [inlineId, title];
  if (column.children.length === 2) {
    const subline = column.children[1];
    expect(subline.type).toBe("View");
    expect(subline.props.accessibilityRole).toBeUndefined();
    const subTexts = textsOf(subline);
    expect(subTexts).toHaveLength(1);
    expect(subTexts[0]).not.toBe("");
    expect(jsonFind(subline, (node) => node.type === "Icon")).toBeTruthy();
    expected.push(subTexts[0]);
  }
  expect(textsOf(frame)).toEqual(expected);
  expect(findMetaViews(frame)).toHaveLength(0);
}

// ---------------------------------------------------------------------------
// 胶囊显示/隐藏
// ---------------------------------------------------------------------------

test("R233 胶囊：无快照/0 条/仅 1 条有效需求（各状态、全取消、仅已并入）隐藏；>=2 展示进度且全完成口径保持", async () => {
  const Pill = pillComponent();
  const renderer = await renderStructure(h(Pill, pillProps()));
  expect(renderer.toJSON()).toBeNull(); // 快照未到达：完全隐藏
  assertCleanStructure(renderer.toJSON());

  setAgentView("agent-a", viewOf([]));
  await refresh(renderer, h(Pill, pillProps()));
  expect(renderer.toJSON()).toBeNull(); // 0 条隐藏

  for (const status of ["pending", "in_progress", "waiting", "done", "cancelled"] as const) {
    setAgentView("agent-a", viewOf([item({ status })]));
    await refresh(renderer, h(Pill, pillProps()));
    expect(renderer.toJSON(), `仅 1 条 ${status} 有效需求隐藏`).toBeNull();
  }
  setAgentView("agent-a", viewOf([item({ status: "done" }), item({ id: "R2", status: "done" })]));
  await refresh(renderer, h(Pill, pillProps()));
  expect((renderer.toJSON() as JsonNode).props.label).toBe("需求 · 已完成 2/2");

  setAgentView("agent-a", viewOf([item({ status: "cancelled" })]));
  await refresh(renderer, h(Pill, pillProps()));
  expect(renderer.toJSON()).toBeNull();
  setAgentView("agent-a", viewOf([item({ status: "cancelled" }), item({ id: "R2", status: "cancelled" })]));
  await refresh(renderer, h(Pill, pillProps()));
  expect(renderer.toJSON()).toBeNull();
  setAgentView("agent-a", viewOf([item({ status: "cancelled", mergedInto: "R9" })]));
  await refresh(renderer, h(Pill, pillProps()));
  expect(renderer.toJSON()).toBeNull();

  setAgentView("agent-a", viewOf([item(), item({ id: "R2", status: "done" })]));
  await refresh(renderer, h(Pill, pillProps()));
  let tree = renderer.toJSON() as JsonNode;
  assertCleanStructure(tree);
  expect(tree.type).toBe("ComposerPill");
  expect(tree.props).toMatchObject({ icon: "ClipboardList", title: "需求清单", label: "需求 · 1/2" });

  setAgentView("agent-a", viewOf([item({ status: "done" }), item({ id: "R2", status: "done" }), item({ id: "R3", status: "cancelled" })]));
  await refresh(renderer, h(Pill, pillProps()));
  tree = renderer.toJSON() as JsonNode;
  expect(tree.props.label).toBe("需求 · 已完成 2/2");

  // 归档文档：收起。
  setAgentSnapshot("agent-a", { [METADATA_KEY]: { ...docOf(viewOf([item()]), "agent-a"), archivedAt: 9 } });
  await refresh(renderer, h(Pill, pillProps()));
  expect(renderer.toJSON()).toBeNull();
  await unmountStructure(renderer);
});

test("胶囊：onPress 打开的弹层渲染真实 RequirementPanel 且携带当前视图种子", async () => {
  const Pill = pillComponent();
  let popover: any = null;
  const renderer = await renderStructure(h(Pill, pillProps({ openPopover: (fn: any) => { popover = fn; } })));
  const view = viewOf(mixedItems);
  setAgentView("agent-a", view);
  await refresh(renderer, h(Pill, pillProps({ openPopover: (fn: any) => { popover = fn; } })));
  const pill = renderer.root.findByType("ComposerPill" as any);
  await act(async () => { pill.props.onPress(); });
  expect(typeof popover).toBe("function");
  const element = popover({ ...pillProps(), close: () => {} });
  expect(element.type).toBe(RequirementPanel);
  expect(element.props.seed).toEqual(view);
  await unmountStructure(renderer);
});

// ---------------------------------------------------------------------------
// panel 全部状态
// ---------------------------------------------------------------------------

test("panel：读取中与空清单文案；无清理行", async () => {
  // 快照未到达且无种子：读取中。
  const loading = await renderStructure(h(RequirementPanel, panelProps()));
  assertCleanStructure(loading.toJSON());
  expect(textsOf(loading.toJSON())).toContain("正在读取需求…");
  await unmountStructure(loading);

  // 快照到达但无需求：暂无需求。
  setAgentView("agent-a", viewOf([]));
  const empty = await renderStructure(h(RequirementPanel, panelProps()));
  assertCleanStructure(empty.toJSON());
  expect(textsOf(empty.toJSON())).toContain("暂无需求");
  expect(empty.root.findAll((n) => (n.type as string) === "Pressable")).toHaveLength(0);
  await unmountStructure(empty);
});

test("panel：仅未完成——无清理行、无分隔线、行序进行中先于待办；每行一个手风琴按钮", async () => {
  const view = viewOf([item(), item({ id: "R2", status: "in_progress" })]);
  setAgentView("agent-a", view);
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  const tree = renderer.toJSON() as JsonNode;
  assertCleanStructure(tree);
  const pressables = renderer.root.findAll((n) => (n.type as string) === "Pressable");
  expect(pressables).toHaveLength(2); // 每行一个手风琴按钮，无清理行
  expect(pressables.every((n) => n.props.accessibilityRole === "button")).toBe(true);
  const rows = renderer.root.findAll((n) => n.props?.accessibilityRole === "button");
  expect(rows.map((r) => String(r.props.accessibilityLabel).split(" ")[0])).toEqual(["R2", "R1"]);
  const dividers = renderer.root.findAll((n) => (n.type as string) === "View" && n.props.style?.height === 1);
  expect(dividers).toHaveLength(0);
  await unmountStructure(renderer);
});

test("panel：混合——清理行 + 行下分隔线 + 分组分隔线；折叠态行只有手风琴按钮", async () => {
  const view = viewOf(mixedItems);
  setAgentView("agent-a", view);
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  assertCleanStructure(renderer.toJSON());
  const pressables = renderer.root.findAll((n) => (n.type as string) === "Pressable");
  expect(pressables).toHaveLength(5); // 4 行 + 1 清理行
  expect(pressables.filter((n) => n.props.accessibilityLabel === "清理已完成和已取消的需求")).toHaveLength(1);
  expect(textsOf(renderer.toJSON())).toContain("清理已完成和已取消");
  const dividers = renderer.root.findAll((n) => (n.type as string) === "View" && n.props.style?.height === 1 && n.props.style?.marginVertical === 4);
  expect(dividers).toHaveLength(2); // 清理行下 1 条 + open/closed 分组间 1 条
  const rows = renderer.root.findAll((n) => n.props?.accessibilityRole === "button" && /^R\d /.test(String(n.props.accessibilityLabel)));
  expect(rows.map((r) => String(r.props.accessibilityLabel).split(" ")[0])).toEqual(["R2", "R1", "R3", "R4"]);
  expect(renderer.root.findAll((n) => (n.type as string) === "TextInput")).toHaveLength(0);
  // 折叠态不展示任何备注与关单按钮。
  expect(textsOf(renderer.toJSON())).not.toContain("标记完成");
  expect(textsOf(renderer.toJSON())).not.toContain("取消需求");
  expect(textsOf(renderer.toJSON())).not.toContain("暂无进展备注");
  // R174：视图仍由官方 useAgent 供给；挂载只触发一次轻量只读 live RPC（无 refresh/get、无轮询）。
  expect(harness.rpcCalls).toEqual([{ name: requirementLiveRpc.name, input: { agentId: "agent-a" } }]);
  await unmountStructure(renderer);
});

test("panel：仅已完成——清理行 + 1 条分隔线，无分组分隔线", async () => {
  const view = viewOf([item({ status: "done" }), item({ id: "R2", status: "done" })]);
  setAgentView("agent-a", view);
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  assertCleanStructure(renderer.toJSON());
  expect(textsOf(renderer.toJSON())).toContain("清理已完成");
  const dividers = renderer.root.findAll((n) => (n.type as string) === "View" && n.props.style?.height === 1);
  expect(dividers).toHaveLength(1);
  await unmountStructure(renderer);
});

test("panel：compact 窄屏 vs wide 宽屏的已验收几何令牌", async () => {
  const view = viewOf(mixedItems);
  setAgentView("agent-a", view);
  const desktop = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  const desktopRoot = desktop.root.findByProps({ testID: "requirement-checklist-panel" });
  expect(desktopRoot.props.style.width).toBe(380);
  expect(desktopRoot.props.style.paddingTop).toBe(4);
  // 行几何承载在普通 View 框架上；标题行 Pressable 不再携带行几何。
  const desktopFrame = findRowFrame(desktop.toJSON(), "R2");
  expect(desktopFrame.type).toBe("View");
  expect(desktopFrame.props.style.minHeight).toBe(32);
  expect(desktopFrame.props.style.paddingVertical).toBe(4);
  await unmountStructure(desktop);

  const mobile = await renderStructure(h(RequirementPanel, panelProps({ seed: view, layout: compact })));
  const mobileRoot = mobile.root.findByProps({ testID: "requirement-checklist-panel" });
  expect(mobileRoot.props.style.width).toBe("100%");
  expect(mobileRoot.props.style.paddingTop).toBe(0);
  const mobileFrame = findRowFrame(mobile.toJSON(), "R2");
  expect(mobileFrame.type).toBe("View");
  expect(mobileFrame.props.style.minHeight).toBe(44);
  expect(mobileFrame.props.style.paddingVertical).toBe(8);
  await unmountStructure(mobile);
});

test("派单83：需求面板双态滚动契约——根与 ScrollView 均 flex:1/minHeight:0 无 maxHeight，固定顶部清理行/分隔线 flexShrink:0", async () => {
  const view = viewOf(mixedItems);
  setAgentView("agent-a", view);
  for (const layout of [wide, compact]) {
    const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view, layout })));
    const root = renderer.root.findByProps({ testID: "requirement-checklist-panel" });
    // 该面板始终挂载纵向 ScrollView → 根容器 flex:1/minHeight:0（Paseo v0.22.1 官方画布弹层契约）。
    expect(root.props.style.flex).toBe(1);
    expect(root.props.style.minHeight).toBe(0);
    expect(root.props.style.maxHeight).toBeUndefined();
    const scroll = renderer.root.findAll((n: any) => n.type === "ScrollView")[0]!;
    expect(scroll.props.style.flex).toBe(1);
    expect(scroll.props.style.minHeight).toBe(0);
    expect(scroll.props.style.maxHeight).toBeUndefined();
    expect(scroll.props.contentContainerStyle).toEqual({ paddingBottom: 4 });
    // 固定顶部清理操作行与分隔线 flexShrink:0，受限高度下绝不被挤压。
    const clearBar = renderer.root.findByProps({ accessibilityLabel: "清理已完成和已取消的需求" });
    expect(clearBar.props.style({ pressed: false }).flexShrink).toBe(0);
    const dividers = renderer.root.findAll((n: any) => n.type === "View" && n.props?.style?.height === 1 && n.props?.style?.marginVertical === 4);
    expect(dividers.some((d: any) => d.props.style.flexShrink === 0)).toBe(true);
    await unmountStructure(renderer);
  }
});

// ---------------------------------------------------------------------------
// 清理交互与状态更新
// ---------------------------------------------------------------------------

test("panel：点击清理——清理中禁用防重入；仍有 >=2 条有效需求原地展示；清理到 0 关闭面板", async () => {
  const view = viewOf([item(), item({ id: "R3" }), item({ id: "R2", status: "done" })]);
  setAgentView("agent-a", view);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const remaining = viewOf([item(), item({ id: "R3" })]);
  harness.rpcImpls[requirementRpc.name] = async (input: any) => {
    if (input?.action !== "clear_closed") return HIDDEN_VIEW;
    await gate;
    // 真实宿主：写入 metadata 后广播，客户端快照随之更新。
    setAgentView("agent-a", remaining);
    return remaining;
  };
  let closed = 0;
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view, close: () => { closed += 1; } })));
  const button = () => renderer.root.findAll((n) => (n.type as string) === "Pressable")[0]!;
  await act(async () => { button().props.onPress(); });
  expect(textsOf(renderer.toJSON())).toContain("清理中…");
  expect(button().props.disabled).toBe(true);
  const callsBefore = harness.rpcCalls.length;
  await act(async () => { button().props.onPress(); }); // 防重入
  expect(harness.rpcCalls.length).toBe(callsBefore);
  await act(async () => { release(); await gate; });
  await refresh(renderer, h(RequirementPanel, panelProps({ seed: view, close: () => { closed += 1; } })));
  expect(textsOf(renderer.toJSON())).not.toContain("清理中…");
  expect(closed).toBe(0); // 仍有 >=2 条有效需求：不关闭
  expect(harness.rpcCalls.some((c) => c.input?.action === "clear_closed")).toBe(true);
  await unmountStructure(renderer);

  // 清理到 0：返回隐藏视图 → close()。
  setAgentView("agent-a", viewOf([item({ status: "done" }), item({ id: "R2", status: "done" })]));
  harness.rpcImpls[requirementRpc.name] = async (input: any) => {
    if (input?.action === "clear_closed") setAgentSnapshot("agent-a", {});
    return HIDDEN_VIEW;
  };
  let closedAll = 0;
  const all = await renderStructure(h(RequirementPanel, panelProps({
    seed: viewOf([item({ status: "done" }), item({ id: "R2", status: "done" })]), close: () => { closedAll += 1; },
  })));
  await act(async () => { all.root.findAll((n) => (n.type as string) === "Pressable")[0]!.props.onPress(); });
  expect(closedAll).toBe(1);
  await unmountStructure(all);
});

test("panel：清理失败——脱敏错误展示、不关闭面板、可重试", async () => {
  const view = viewOf([item({ status: "done" }), item({ id: "R2", status: "done" })]);
  setAgentView("agent-a", view);
  let fail = true;
  harness.rpcImpls[requirementRpc.name] = async (input: any) => {
    if (input?.action !== "clear_closed") return HIDDEN_VIEW;
    if (fail) throw new Error("需求清单索引无法读取");
    setAgentSnapshot("agent-a", {});
    return HIDDEN_VIEW;
  };
  let closed = 0;
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view, close: () => { closed += 1; } })));
  await act(async () => { renderer.root.findAll((n) => (n.type as string) === "Pressable")[0]!.props.onPress(); });
  const texts = textsOf(renderer.toJSON());
  expect(texts).toContain("清理失败，点按重试");
  expect(texts).toContain("需求清单索引无法读取");
  const alert = renderer.root.findAll((n) => n.props?.accessibilityRole === "alert");
  expect(alert).toHaveLength(1);
  expect(closed).toBe(0);
  fail = false;
  await act(async () => { renderer.root.findAll((n) => (n.type as string) === "Pressable")[0]!.props.onPress(); });
  expect(closed).toBe(1); // 重试清理到 0 → 关闭
  await unmountStructure(renderer);
});

test("panel：宿主广播更新 metadata——列表实时响应（useAgent 原生消费，无需插件订阅）", async () => {
  const view = viewOf([item()]);
  setAgentView("agent-a", view);
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  expect(textsOf(renderer.toJSON())).toContain("需求");
  const updated = viewOf([item(), item({ id: "R2", title: "追加需求", status: "done" })]);
  setAgentView("agent-a", updated);
  await refresh(renderer, h(RequirementPanel, panelProps({ seed: view })));
  expect(textsOf(renderer.toJSON())).toContain("追加需求");
  expect(textsOf(renderer.toJSON())).toContain("清理已完成");
  await unmountStructure(renderer);
});

// ---------------------------------------------------------------------------
// 跨会话切换（useAgent 按 agentId 键控）
// ---------------------------------------------------------------------------

test("跨会话：胶囊切换 agentId 立即按新会话快照渲染，绝不残留上一会话视图", async () => {
  const Pill = pillComponent();
  setAgentView("agent-a", viewOf([item({ title: "会话A需求" }), item({ id: "R2", title: "会话A第二项", status: "in_progress" })]));
  const renderer = await renderStructure(h(Pill, pillProps()));
  expect((renderer.toJSON() as JsonNode).props.label).toBe("需求 · 0/2");
  // 新会话无快照：立即隐藏（不残留 A 的视图）。
  await act(async () => { renderer.update(h(Pill, pillProps({ agentId: "agent-b" }))); });
  expect(renderer.toJSON()).toBeNull();
  // 新会话快照到达：展示 B 自己的需求。
  setAgentView("agent-b", viewOf([item({ title: "会话B需求" }), item({ id: "R2", title: "会话B第二项", status: "done" })]));
  await refresh(renderer, h(Pill, pillProps({ agentId: "agent-b" })));
  expect((renderer.toJSON() as JsonNode).props.label).toBe("需求 · 1/2");
  // 切回 A：按 A 的快照渲染（各会话状态独立，原生键控）。
  await refresh(renderer, h(Pill, pillProps({ agentId: "agent-a" })));
  expect((renderer.toJSON() as JsonNode).props.label).toBe("需求 · 0/2");
  await unmountStructure(renderer);
});

test("跨会话：面板切换 agentId 按新会话快照渲染；无快照无种子显示读取中", async () => {
  const viewA = viewOf([item({ title: "会话A需求" }), item({ id: "R2", title: "会话A第二项" })]);
  setAgentView("agent-a", viewA);
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: viewA })));
  expect(textsOf(renderer.toJSON())).toContain("会话A需求");
  const viewB = viewOf([item({ id: "R9", title: "会话B需求" }), item({ id: "R10", title: "会话B第二项" })]);
  setAgentView("agent-b", viewB);
  await act(async () => { renderer.update(h(RequirementPanel, panelProps({ agentId: "agent-b", seed: viewB }))); });
  const texts = textsOf(renderer.toJSON());
  expect(texts).toContain("会话B需求");
  expect(texts).not.toContain("会话A需求");
  // 未知会话且无种子：读取中占位。
  await act(async () => { renderer.update(h(RequirementPanel, panelProps({ agentId: "agent-c", seed: null }))); });
  expect(textsOf(renderer.toJSON())).toContain("正在读取需求…");
  expect(textsOf(renderer.toJSON())).not.toContain("会话B需求");
  await unmountStructure(renderer);
});

test("快照未到达：面板用种子占位不闪烁；胶囊隐藏等待宿主水合（重启恢复路径）", async () => {
  const view = viewOf([item({ title: "种子需求" }), item({ id: "R2", title: "种子需求二" })]);
  // 无快照 + 有种子：面板直接展示种子（读取中不闪烁）。
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  expect(textsOf(renderer.toJSON())).toContain("种子需求");
  // 宿主水合快照（模拟守护进程重启后重新加载）：权威视图接管。
  setAgentView("agent-a", viewOf([item({ title: "水合后需求" }), item({ id: "R2", title: "水合后需求二" })]));
  await refresh(renderer, h(RequirementPanel, panelProps({ seed: view })));
  expect(textsOf(renderer.toJSON())).toContain("水合后需求");
  expect(textsOf(renderer.toJSON())).not.toContain("种子需求");
  await unmountStructure(renderer);

  // 胶囊无快照时隐藏，水合后恢复——绝不因重启永久消失。
  const Pill = pillComponent();
  const pillRenderer = await renderStructure(h(Pill, pillProps({ agentId: "agent-restart" })));
  expect(pillRenderer.toJSON()).toBeNull();
  setAgentView("agent-restart", viewOf([item({ title: "重启后需求" }), item({ id: "R2", title: "重启后需求二" })]));
  await refresh(pillRenderer, h(Pill, pillProps({ agentId: "agent-restart" })));
  expect((pillRenderer.toJSON() as JsonNode).props.label).toBe("需求 · 0/2");
  await unmountStructure(pillRenderer);
});

// ---------------------------------------------------------------------------
// v0.3.0：waiting 待确认（胶囊口径 / 图标 / 排序）
// ---------------------------------------------------------------------------

test("胶囊：没有进行中、只剩待确认显示「需求 · 待确认 X/Y」；有进行中保持普通口径", async () => {
  const Pill = pillComponent();
  const renderer = await renderStructure(h(Pill, pillProps()));
  setAgentView("agent-a", viewOf([item({ status: "waiting" }), item({ id: "R2", status: "done" })]));
  await refresh(renderer, h(Pill, pillProps()));
  expect((renderer.toJSON() as JsonNode).props.label).toBe("需求 · 待确认 1/2");
  setAgentView("agent-a", viewOf([item({ status: "in_progress" }), item({ id: "R2", status: "waiting" })]));
  await refresh(renderer, h(Pill, pillProps()));
  expect((renderer.toJSON() as JsonNode).props.label).toBe("需求 · 0/2");
  // 待确认未落定不算 completed。
  setAgentView("agent-a", viewOf([item({ status: "done" }), item({ id: "R2", status: "waiting" })]));
  await refresh(renderer, h(Pill, pillProps()));
  expect((renderer.toJSON() as JsonNode).props.label).toBe("需求 · 待确认 1/2");
  await unmountStructure(renderer);
});

test("panel：waiting 行 Clock/statusWarning 不弱化、标题 foreground；排序 可推进已开始→可推进待办→等用户→已结束", async () => {
  const view = viewOf([
    item({ id: "R1", title: "待办" }),
    item({ id: "R2", title: "进行中", status: "in_progress" }),
    item({ id: "R3", title: "待确认", status: "waiting", latestNote: "等用户拍板" }),
    item({ id: "R4", title: "已完成", status: "done" }),
  ]);
  setAgentView("agent-a", view);
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  assertCleanStructure(renderer.toJSON());
  const rows = renderer.root.findAll((n) => n.props?.accessibilityRole === "button" && /^R\d /.test(String(n.props.accessibilityLabel)));
  // 派单169 R66：同为默认 medium，可推进的 R2(in_progress)、R1(pending) 在前，等用户 R3 在后，已结束 R4 沉底。
  expect(rows.map((r) => String(r.props.accessibilityLabel).split(" ")[0])).toEqual(["R2", "R1", "R3", "R4"]);
  const clock = renderer.root.findAll((n) => (n.type as string) === "Icon" && n.props.name === "Clock");
  expect(clock).toHaveLength(1);
  expect(clock[0]!.props.color).toBe(theme.colors.statusWarning);
  expect(clock[0]!.props.size).toBe(16);
  // 图标盒不弱化：在 JSON 树中定位直接包裹 Clock 的 View 盒。
  const findClockBox = (node: any): any => {
    if (node == null || typeof node === "string") return null;
    if (Array.isArray(node)) { for (const child of node) { const found = findClockBox(child); if (found) return found; } return null; }
    if ((node.children ?? []).some((child: any) => typeof child !== "string" && child.type === "Icon" && child.props.name === "Clock")) return node;
    for (const child of node.children ?? []) { const found = findClockBox(child); if (found) return found; }
    return null;
  };
  const clockBox = findClockBox(renderer.toJSON());
  expect(clockBox.type).toBe("View");
  expect(clockBox.props.style.opacity).toBeUndefined();
  const title = renderer.root.findAll((n) => (n.type as string) === "Text" && textsOf(n as any).join("") === "R3 待确认");
  expect(title).toHaveLength(1);
  expect(title[0]!.props.style.color).toBe(theme.colors.foreground);
  expect(title[0]!.props.style.textDecorationLine).toBe("none");
  expect(view.summary).toMatchObject({ activeTotal: 4, waiting: 1 });
  await unmountStructure(renderer);
});

// ---------------------------------------------------------------------------
// v0.3.0：手风琴展开与手动关单
// ---------------------------------------------------------------------------

const rowById = (renderer: any, id: string) =>
  renderer.root.findAll((n: any) => (n.type as string) === "Pressable" && String(n.props.accessibilityLabel ?? "").startsWith(`${id} `))[0]!;
const btnByLabel = (renderer: any, label: string) =>
  renderer.root.findAll((n: any) => (n.type as string) === "Pressable" && n.props.accessibilityLabel === label)[0]!;

test("panel：点击行原地展开 latestNote；仅展开一条；再点收起；无备注显示「暂无进展备注」", async () => {
  const view = viewOf([
    item({ id: "R1", title: "甲", latestNote: "甲的进展" }),
    item({ id: "R2", title: "乙", status: "in_progress" }),
  ]);
  setAgentView("agent-a", view);
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  expect(textsOf(renderer.toJSON())).not.toContain("甲的进展");
  await act(async () => { rowById(renderer, "R1").props.onPress(); });
  expect(textsOf(renderer.toJSON())).toContain("甲的进展");
  expect(rowById(renderer, "R1").props.accessibilityState).toEqual({ expanded: true });
  assertNoNestedButtons(renderer.toJSON());
  // 展开另一条：前一条自动收起（手风琴，面板不膨胀）。
  await act(async () => { rowById(renderer, "R2").props.onPress(); });
  expect(textsOf(renderer.toJSON())).toContain("暂无进展备注");
  expect(textsOf(renderer.toJSON())).not.toContain("甲的进展");
  expect(rowById(renderer, "R1").props.accessibilityState).toEqual({ expanded: false });
  // 再点同一条收起。
  await act(async () => { rowById(renderer, "R2").props.onPress(); });
  expect(textsOf(renderer.toJSON())).not.toContain("暂无进展备注");
  await unmountStructure(renderer);
});

test("panel：未完成项手动关单——set_status 真实 RPC + 宿主广播消费，成功即自动收起，条目转 done", async () => {
  const view = viewOf([
    item({ id: "R1", title: "甲", status: "waiting", latestNote: "等用户拍板" }),
    item({ id: "R2", title: "乙", status: "done" }),
  ]);
  setAgentView("agent-a", view);
  const updated = viewOf([
    item({ id: "R1", title: "甲", status: "done", latestNote: "用户手动标记完成", revision: 2 }),
    item({ id: "R2", title: "乙", status: "done" }),
  ]);
  harness.rpcImpls[requirementRpc.name] = async (input: any) => {
    if (input?.action === "set_status") {
      // 真实宿主：串行事务写 metadata 后广播，客户端快照随之更新。
      setAgentView("agent-a", updated);
      return updated;
    }
    return HIDDEN_VIEW;
  };
  let closed = 0;
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view, close: () => { closed += 1; } })));
  await act(async () => { rowById(renderer, "R1").props.onPress(); });
  expect(btnByLabel(renderer, "标记完成 R1")).toBeTruthy();
  expect(btnByLabel(renderer, "取消需求 R1")).toBeTruthy();
  await act(async () => { btnByLabel(renderer, "标记完成 R1").props.onPress(); });
  expect(harness.rpcCalls.some((c) => c.input?.action === "set_status" && c.input.itemId === "R1" && c.input.status === "done")).toBe(true);
  // 展开卫生：关单成功立即收起该条——备注与按钮消失，expanded=false。
  expect(textsOf(renderer.toJSON())).not.toContain("等用户拍板");
  expect(textsOf(renderer.toJSON())).not.toContain("标记完成");
  expect(textsOf(renderer.toJSON())).not.toContain("取消需求");
  expect(rowById(renderer, "R1").props.accessibilityState).toEqual({ expanded: false });
  // 宿主广播后重渲染：面板原地更新不关闭，条目状态与清理行同步。
  await refresh(renderer, h(RequirementPanel, panelProps({ seed: view, close: () => { closed += 1; } })));
  const texts = textsOf(renderer.toJSON());
  expect(texts).not.toContain("用户手动标记完成"); // 已收起，不展示备注
  expect(texts).toContain("清理已完成");
  expect(String(rowById(renderer, "R1").props.accessibilityLabel)).toContain("已完成");
  expect(closed).toBe(0);
  await unmountStructure(renderer);
});

test("panel：取消需求按钮发送 set_status cancelled；已结束项展开只有备注、无任何关单按钮", async () => {
  const view = viewOf([
    item({ id: "R1", title: "甲" }),
    item({ id: "R2", title: "乙", status: "done", latestNote: "验收通过" }),
  ]);
  setAgentView("agent-a", view);
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  await act(async () => { rowById(renderer, "R1").props.onPress(); });
  await act(async () => { btnByLabel(renderer, "取消需求 R1").props.onPress(); });
  expect(harness.rpcCalls.some((c) => c.input?.action === "set_status" && c.input.itemId === "R1" && c.input.status === "cancelled")).toBe(true);
  // 已结束项展开：备注可见，按钮不存在（2 行 + 1 清理行）。
  await act(async () => { rowById(renderer, "R2").props.onPress(); });
  expect(textsOf(renderer.toJSON())).toContain("验收通过");
  expect(textsOf(renderer.toJSON())).not.toContain("标记完成");
  expect(textsOf(renderer.toJSON())).not.toContain("取消需求");
  expect(renderer.root.findAll((n) => (n.type as string) === "Pressable")).toHaveLength(3);
  await unmountStructure(renderer);
});

test("panel：手动关单失败展示脱敏错误（alert）不关闭；关单进行中统一 busy 锁防重入", async () => {
  const view = viewOf([
    item({ id: "R1", title: "甲", latestNote: "进展" }),
    item({ id: "R2", title: "乙", status: "done" }),
  ]);
  setAgentView("agent-a", view);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let fail = false;
  harness.rpcImpls[requirementRpc.name] = async (input: any) => {
    if (input?.action === "set_status") {
      await gate;
      if (fail) throw new Error("需求清单索引无法读取");
      return view;
    }
    return HIDDEN_VIEW;
  };
  let closed = 0;
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view, close: () => { closed += 1; } })));
  await act(async () => { rowById(renderer, "R1").props.onPress(); });
  await act(async () => { btnByLabel(renderer, "标记完成 R1").props.onPress(); });
  // busy：关单按钮与清理行统一禁用；防重入不产生新 RPC。
  expect(btnByLabel(renderer, "标记完成 R1").props.disabled).toBe(true);
  expect(btnByLabel(renderer, "取消需求 R1").props.disabled).toBe(true);
  expect(btnByLabel(renderer, "清理已完成和已取消的需求").props.disabled).toBe(true);
  assertNoNestedButtons(renderer.toJSON());
  const callsBefore = harness.rpcCalls.length;
  await act(async () => {
    btnByLabel(renderer, "清理已完成和已取消的需求").props.onPress();
    btnByLabel(renderer, "取消需求 R1").props.onPress();
  });
  expect(harness.rpcCalls.length).toBe(callsBefore);
  fail = true;
  await act(async () => { release(); await gate; });
  expect(closed).toBe(0);
  expect(textsOf(renderer.toJSON())).toContain("需求清单索引无法读取");
  expect(renderer.root.findAll((n) => n.props?.accessibilityRole === "alert")).toHaveLength(1);
  expect(btnByLabel(renderer, "标记完成 R1").props.disabled).toBe(false);
  // 失败不收起：展开态保留便于重试。
  expect(rowById(renderer, "R1").props.accessibilityState).toEqual({ expanded: true });
  await unmountStructure(renderer);
});

test("panel：compact 展开关单按钮触控高度 ≥ 36；宽屏克制 28", async () => {
  const view = viewOf([item({ id: "R1", title: "甲", latestNote: "进展" }), item({ id: "R2", title: "乙" })]);
  setAgentView("agent-a", view);
  for (const [layout, min] of [[compact, 36], [wide, 28]] as const) {
    const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view, layout })));
    await act(async () => { rowById(renderer, "R1").props.onPress(); });
    const btn = btnByLabel(renderer, "标记完成 R1");
    const style = typeof btn.props.style === "function" ? btn.props.style({ pressed: false }) : btn.props.style;
    expect(style.minHeight).toBeGreaterThanOrEqual(min);
    assertNoNestedButtons(renderer.toJSON());
    await unmountStructure(renderer);
  }
});

// ---------------------------------------------------------------------------
// v0.3.0 返工：结构卫生（button 零嵌套 / 关单不冒泡 / 成功自动收起）
// ---------------------------------------------------------------------------

test("结构卫生：折叠/未完成展开/已结束展开 × wide/compact 全状态下 button 绝不嵌套 button", async () => {
  const view = viewOf([
    item({ id: "R1", title: "甲", latestNote: "进展" }),
    item({ id: "R2", title: "乙", status: "waiting", latestNote: "等确认" }),
    item({ id: "R3", title: "丙", status: "done", latestNote: "验收" }),
  ]);
  setAgentView("agent-a", view);
  for (const layout of [wide, compact]) {
    const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view, layout })));
    assertCleanStructure(renderer.toJSON());
    assertNoNestedButtons(renderer.toJSON()); // 折叠态
    await act(async () => { rowById(renderer, "R1").props.onPress(); });
    assertNoNestedButtons(renderer.toJSON()); // 未完成展开态（含两个关单按钮）
    expect(textsOf(renderer.toJSON())).toContain("标记完成");
    await act(async () => { rowById(renderer, "R3").props.onPress(); });
    assertNoNestedButtons(renderer.toJSON()); // 已结束展开态（仅备注）
    await unmountStructure(renderer);
  }
});

test("panel：点击「标记完成/取消需求」绝不冒泡触发 onToggle——展开态保持，失败后仍可重试", async () => {
  const view = viewOf([item({ id: "R1", title: "甲", latestNote: "进展" }), item({ id: "R2", title: "乙" })]);
  setAgentView("agent-a", view);
  harness.rpcImpls[requirementRpc.name] = async (input: any) => {
    if (input?.action === "set_status") throw new Error("模拟关单失败");
    return HIDDEN_VIEW;
  };
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  await act(async () => { rowById(renderer, "R1").props.onPress(); });
  expect(rowById(renderer, "R1").props.accessibilityState).toEqual({ expanded: true });
  // 若点击冒泡触发外层 onToggle，行会立即收起；两个按钮各按一次都必须保持展开。
  await act(async () => { btnByLabel(renderer, "标记完成 R1").props.onPress(); });
  expect(rowById(renderer, "R1").props.accessibilityState).toEqual({ expanded: true });
  expect(textsOf(renderer.toJSON())).toContain("进展");
  await act(async () => { btnByLabel(renderer, "取消需求 R1").props.onPress(); });
  expect(rowById(renderer, "R1").props.accessibilityState).toEqual({ expanded: true });
  expect(textsOf(renderer.toJSON())).toContain("进展");
  expect(harness.rpcCalls.filter((c) => c.input?.action === "set_status")).toHaveLength(2);
  // 失败展示错误且不收起。
  expect(textsOf(renderer.toJSON())).toContain("模拟关单失败");
  expect(rowById(renderer, "R1").props.accessibilityState).toEqual({ expanded: true });
  await unmountStructure(renderer);
});

test("panel：关单进行中（busy）点击关单按钮同样不触发收起；成功后自动收起且清理行解锁", async () => {
  const view = viewOf([item({ id: "R1", title: "甲", latestNote: "进展" }), item({ id: "R2", title: "乙", status: "done" })]);
  setAgentView("agent-a", view);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  harness.rpcImpls[requirementRpc.name] = async (input: any) => {
    if (input?.action === "set_status") { await gate; return view; }
    return HIDDEN_VIEW;
  };
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  await act(async () => { rowById(renderer, "R1").props.onPress(); });
  await act(async () => { btnByLabel(renderer, "标记完成 R1").props.onPress(); });
  // busy 期间展开态保持（不冒泡收起），按钮禁用。
  expect(rowById(renderer, "R1").props.accessibilityState).toEqual({ expanded: true });
  expect(btnByLabel(renderer, "标记完成 R1").props.disabled).toBe(true);
  await act(async () => { release(); await gate; });
  await act(async () => { await Promise.resolve(); });
  // 成功：自动收起，清理行解锁。
  expect(rowById(renderer, "R1").props.accessibilityState).toEqual({ expanded: false });
  expect(textsOf(renderer.toJSON())).not.toContain("进展");
  expect(btnByLabel(renderer, "清理已完成和已取消的需求").props.disabled).toBe(false);
  await unmountStructure(renderer);
});

test("panel：写失败错误经统一脱敏——无明文秘密、保留可读提示（R2-G5-03）", async () => {
  const view = viewOf([item({ id: "R1", title: "甲" }), item({ id: "R2", title: "乙" })]);
  setAgentView("agent-a", view);
  harness.rpcImpls[requirementRpc.name] = async (input: any) => {
    if (input?.action === "set_status") throw new Error("关单失败 Bearer secret-xyz token=abc123 password=p4ss");
    if (input?.action === "clear_closed") throw new Error("清理失败 Bearer secret-xyz token=abc123 password=p4ss");
    return HIDDEN_VIEW;
  };
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  await act(async () => { rowById(renderer, "R1").props.onPress(); });
  await act(async () => { btnByLabel(renderer, "标记完成 R1").props.onPress(); await Promise.resolve(); });
  const texts = textsOf(renderer.toJSON()).join(" ");
  expect(texts).toContain("[REDACTED]");
  expect(texts).toContain("关单失败");
  expect(texts).not.toContain("secret-xyz");
  expect(texts).not.toContain("abc123");
  expect(texts).not.toContain("p4ss");
  expect(renderer.root.findAll((n) => n.props?.accessibilityRole === "alert")).toHaveLength(1);
  await unmountStructure(renderer);
});

// ---------------------------------------------------------------------------
// 派单 77（R24）：展开态克制展示 doneWhen 完成标准；折叠态视觉 100% 不变
// ---------------------------------------------------------------------------

test("panel：展开态有 doneWhen 在 latestNote 上方渲染「完成标准：」行；无 doneWhen 不渲染", async () => {
  const view = viewOf([
    item({ id: "R1", title: "甲", status: "in_progress", latestNote: "甲的进展", doneWhen: "实测导出成功即关单" }),
    item({ id: "R2", title: "乙", latestNote: "乙的进展" }),
    item({ id: "R3", title: "丙", status: "waiting", doneWhen: "   " }),
  ]);
  setAgentView("agent-a", view);
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  // 折叠态：完成标准不可见（零额外噪声）。
  expect(textsOf(renderer.toJSON()).join(" ")).not.toContain("完成标准");
  await act(async () => { rowById(renderer, "R1").props.onPress(); });
  const texts = textsOf(renderer.toJSON());
  expect(texts).toContain("完成标准：实测导出成功即关单");
  expect(texts).toContain("甲的进展");
  // 完成标准行位于 latestNote 上方，同一展开块左缩进（statusIcon 16 + gap 8 = 24），克制次要字色。
  const frame = findRowFrame(renderer.toJSON(), "R1");
  const expandedBlock = frame.children.find((child: any) =>
    typeof child !== "string" && child.type === "View" && child.props.style?.marginLeft === 24);
  expect(expandedBlock).toBeTruthy();
  const firstLine = expandedBlock.children[0];
  expect(firstLine.type).toBe("Text");
  expect(firstLine.children.join("")).toBe("完成标准：实测导出成功即关单");
  expect(firstLine.props.style.color).toBe(theme.colors.foregroundMuted);
  expect(firstLine.props.style.fontSize).toBe(theme.fontSize.sm);
  expect(expandedBlock.children[1].children.join("")).toBe("甲的进展");
  assertNoNestedButtons(renderer.toJSON());
  // 旧条目无 doneWhen：不渲染完成标准行，展开块首行仍是备注。
  await act(async () => { rowById(renderer, "R2").props.onPress(); });
  expect(textsOf(renderer.toJSON())).not.toContain("完成标准：实测导出成功即关单");
  const frame2 = findRowFrame(renderer.toJSON(), "R2");
  const block2 = frame2.children.find((child: any) =>
    typeof child !== "string" && child.type === "View" && child.props.style?.marginLeft === 24);
  expect(block2.children[0].children.join("")).toBe("乙的进展");
  // 纯空白 doneWhen 视同缺失。
  await act(async () => { rowById(renderer, "R3").props.onPress(); });
  expect(textsOf(renderer.toJSON()).join(" ")).not.toContain("完成标准");
  await unmountStructure(renderer);
});

test("panel：折叠态视觉 100% 保持原样——doneWhen 不改变折叠态任何节点（wide/compact）", async () => {
  const base = [
    item({ id: "R1", title: "甲", status: "in_progress", latestNote: "进展" }),
    item({ id: "R2", title: "乙", status: "done" }),
  ];
  const withDoneWhen = base.map(entry => ({ ...entry, doneWhen: "实测通过即关单" }));
  for (const layout of [wide, compact]) {
    setAgentView("agent-a", viewOf(base));
    const a = await renderStructure(h(RequirementPanel, panelProps({ seed: viewOf(base), layout })));
    const treeA = a.toJSON();
    await unmountStructure(a);
    setAgentView("agent-a", viewOf(withDoneWhen));
    const b = await renderStructure(h(RequirementPanel, panelProps({ seed: viewOf(withDoneWhen), layout })));
    // 序列化结构逐字节比较（onPress 等函数引用每次渲染必然不同，序列化后不参与比较；
    // 全部节点类型/props/样式/文本/顺序任何变化都会使串不同）。
    expect(JSON.stringify(b.toJSON())).toBe(JSON.stringify(treeA));
    await unmountStructure(b);
  }
});

// ---------------------------------------------------------------------------
// 派单 169（R66）：剩余工作量排序、大小/还差展示、等待 Rx 与展开依据、旧数据兼容
// ---------------------------------------------------------------------------

test("panel（派单169 R66；派单171 R69 修订；派单176 R71 精简）：按剩余工作量排序不变，折叠与展开均不显示大小徽标/还差/等待标签，展开仍可见阻塞依据、完成标准、备注与关单按钮", async () => {
  const view = viewOf([
    item({ id: "R1", title: "续跑重构", size: "large", status: "pending", remaining: "重写状态机", blockedBy: [{ id: "R3", evidence: "接口 POST /agents/turn" }] }),
    item({ id: "R2", title: "多选卡片发版", size: "small", status: "in_progress", remaining: "只差发版与实测", doneWhen: "v0.3.2 实测通过" }),
    item({ id: "R3", title: "侧边栏状态", size: "medium", status: "in_progress", remaining: "补回归测试", doneWhen: "侧边栏实测一致" }),
    item({ id: "R4", title: "旧数据条目" }),
    item({ id: "R5", title: "灵动岛状态", size: "medium", status: "waiting", remaining: "等用户确认" }),
    item({ id: "R6", title: "需求排序", size: "small", status: "pending", remaining: "等侧边栏接口", blockedBy: [{ id: "R3", evidence: "改同一处代码：shared/requirements.ts" }] }),
  ]);
  const titleOf = (id: string) => view.items.find((entry) => entry.id === id)!.title;
  for (const layout of [wide, compact]) {
    resetHarness();
    harness.rpcImpls[requirementRpc.name] = async () => HIDDEN_VIEW;
    setAgentView("agent-a", view);
    const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view, layout })));
    const tree = renderer.toJSON();
    assertCleanStructure(tree);
    assertNoNestedButtons(tree);
    // 排序：可推进 R2(小,进行中) → R3(中,进行中) → R4(中,待办,旧数据默认) → 被阻塞 R6(小) / 等用户 R5(中) → R1(大,被阻塞)。
    // R71 只精简展示，排序仍完全取自 shared/requirements.ts 的 sortRequirements。
    const rows = renderer.root.findAll((n) => n.props?.accessibilityRole === "button" && /^R\d /.test(String(n.props.accessibilityLabel)));
    expect(rows.map((r) => String(r.props.accessibilityLabel).split(" ")[0])).toEqual(["R2", "R3", "R4", "R6", "R5", "R1"]);
    // 折叠态：每一行只剩 [状态图标 + 标题]，标题列恰好 1 个子节点即标题 <Text>；显式 size（小/中/大）与非空 remaining 一个字都不画。
    for (const id of ["R2", "R3", "R4", "R6", "R5", "R1"]) expectTitleOnlyRow(tree, id, titleOf(id));
    const collapsed = textsOf(tree);
    const joined = collapsed.join(" | ");
    expect(findMetaViews(tree)).toHaveLength(0);
    expect(collapsed.filter((text) => text === "小" || text === "中" || text === "大")).toEqual([]);
    for (const noise of ["还差", "未填写", "等待 R3", "重写状态机", "只差发版与实测", "补回归测试", "等用户确认", "等侧边栏接口", "接口 POST /agents/turn", "改同一处代码：shared/requirements.ts", "完成标准", "依据："]) {
      expect(joined).not.toContain(noise);
    }
    // 展开被阻塞项 R1：逐条可见依据，且备注/关单按钮齐全；展开态同样不出现大小徽标与「还差：…」。
    await act(async () => { rowById(renderer, "R1").props.onPress(); });
    const expandedR1Tree = renderer.toJSON();
    const expandedR1 = textsOf(findRowFrame(expandedR1Tree, "R1"));
    expect(expandedR1).toEqual(["R1 ", "续跑重构", "等 R3 · 侧边栏状态", "等待 R3「侧边栏状态」：接口 POST /agents/turn", "暂无进展备注", "标记完成", "取消需求"]);
    expect(titleColumnNode(expandedR1Tree, "R1").children).toHaveLength(2);
    expect(textsOf(expandedR1Tree).join(" | ")).not.toContain("改同一处代码：shared/requirements.ts"); // 仅展开项显示自己的依据
    expect(expandedR1).not.toContain("大");
    expect(expandedR1.some((text) => text.startsWith("还差：") || text.includes("重写状态机"))).toBe(false);
    expect(expandedR1).not.toContain("等待 R3"); // 不再画纯「等待 Rx」标签
    expectTitleOnlyRow(expandedR1Tree, "R6", titleOf("R6"));
    // 展开另一条被阻塞项 R6：只显示自己的依据。
    await act(async () => { rowById(renderer, "R6").props.onPress(); });
    const expandedR6Tree = renderer.toJSON();
    const expandedR6 = textsOf(findRowFrame(expandedR6Tree, "R6"));
    expect(expandedR6).toEqual(["R6 ", "需求排序", "等 R3 · 侧边栏状态", "等待 R3「侧边栏状态」：改同一处代码：shared/requirements.ts", "暂无进展备注", "标记完成", "取消需求"]);
    expect(textsOf(expandedR6Tree).join(" | ")).not.toContain("接口 POST /agents/turn");
    expect(expandedR6).not.toContain("小");
    expect(expandedR6.some((text) => text.startsWith("还差：") || text.includes("等侧边栏接口"))).toBe(false);
    // 未阻塞项展开不出现任何依据行；doneWhen 仍在面板展开可见（提示词索引已不输出），大小/还差仍不显示。
    await act(async () => { rowById(renderer, "R2").props.onPress(); });
    const expandedR2Tree = renderer.toJSON();
    const expandedR2 = textsOf(findRowFrame(expandedR2Tree, "R2"));
    expect(expandedR2).toEqual(["R2 ", "多选卡片发版", "已开工 · 暂未派单", "完成标准：v0.3.2 实测通过", "暂无进展备注", "标记完成", "取消需求"]);
    expect(expandedR2).not.toContain("依据：");
    expect(expandedR2).not.toContain("小");
    expect(expandedR2.some((text) => text.startsWith("还差：") || text.includes("只差发版与实测"))).toBe(false);
    expect(textsOf(expandedR2Tree).filter((text) => text === "小" || text === "中" || text === "大")).toEqual([]);
    assertNoNestedButtons(expandedR2Tree);
    await unmountStructure(renderer);
  }
});

// ---------------------------------------------------------------------------
// 派单169 追加一（合并与编批）+ R174：扁平列表隐藏已并入子项，主条目展开显示「已合并：…」；同批不改变排序
// ---------------------------------------------------------------------------

test("panel（R174 扁平列表）：已并入子项不再作为独立行/分隔线计数，只在主条目展开显示「已合并：…」；其余行仍精简显示批次仅展开可见、无大小/还差", async () => {
  const view = viewOf([
    item({ id: "R1", title: "多选卡片：多选与提交", status: "in_progress", size: "small", remaining: "只差发版与实测", doneWhen: "v0.3.3 实测通过", latestNote: "正在收尾", area: "session-workbench", batch: "v0.3.3" }),
    item({ id: "R2", title: "卡片样式：与宿主主题一致", status: "cancelled", mergedInto: "R1", size: "small", remaining: "样式回归", detail: "被并入原文B：浅深主题、滚动条、选择态全部保留", doneWhen: "浅深主题可读性达标", latestNote: "被并入历史SH", area: "session-workbench", batch: "v0.3.3" }),
    item({ id: "R3", title: "需求清单合并编批", status: "pending", size: "medium", remaining: "接入合并校验与面板标签", area: "session-workbench", batch: "v0.3.3" }),
    item({ id: "R4", title: "旧数据条目" }),
    item({ id: "R5", title: "已独立完成", status: "done", size: "large", doneWhen: "独立验收通过" }),
    item({ id: "R6", title: "等用户确认验收", status: "waiting", size: "medium", remaining: "等用户确认" }),
  ]);
  const titleOf = (id: string) => view.items.find((entry) => entry.id === id)!.title;
  for (const layout of [wide, compact]) {
    resetHarness();
    harness.rpcImpls[requirementRpc.name] = async () => HIDDEN_VIEW;
    setAgentView("agent-a", view);
    const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view, layout })));
    const tree = renderer.toJSON();
    assertCleanStructure(tree);
    assertNoNestedButtons(tree);
    // 排序：可推进 R1(小,进行中) → R3(中) → R4(旧数据按默认 medium 排序) → 等用户 R6 → 已结束 done R5。
    // R174：已并入 R2 不再绘制成行（也就不出现在底部已关闭区）；同批 batch 不改变排序。
    const rows = renderer.root.findAll((n) => n.props?.accessibilityRole === "button" && /^R\d /.test(String(n.props.accessibilityLabel)));
    expect(rows.map((r) => String(r.props.accessibilityLabel).split(" ")[0])).toEqual(["R1", "R3", "R4", "R6", "R5"]);
    const labels = rows.map((r) => String(r.props.accessibilityLabel));
    expect(labels.some((label) => label.startsWith("R2 "))).toBe(false);
    expect(findRowFrame(tree, "R2")).toBeNull();
    expect(labels).toContain("R1 多选卡片：多选与提交，进行中");
    // R174 折叠态：可见行仍只有标题 +（活跃行）实时副行；批次/原要求/已并入历史/大小/还差全部不进列表。
    for (const id of ["R1", "R3", "R4", "R6", "R5"]) expectTitleOnlyRow(tree, id, titleOf(id));
    const collapsed = textsOf(tree);
    const joined = collapsed.join(" | ");
    expect(findMetaViews(tree)).toHaveLength(0);
    expect(collapsed.filter((text) => text === "小" || text === "中" || text === "大")).toEqual([]);
    for (const noise of ["批次：", "已并入 R1", "已合并：", "还差", "只差发版与实测", "接入合并校验与面板标签", "样式回归", "被并入原文B", "浅深主题可读性达标", "被并入历史SH", "原要求：", "完成标准"]) {
      expect(joined).not.toContain(noise);
    }
    // R6 标题本身含「等用户确认验收」：用文本前缀锁定纯「还差：等用户确认」/「等待 Rx」等旧元信息不会混进列表。
    expect(collapsed.some((text) => text.startsWith("还差：") || text.startsWith("等待 R"))).toBe(false);
    // R174：已并入子项 R2 无法再在扁平列表定位或展开；其原要求/历史不再作为独立行绘制，只汇总进主条目。
    expect(renderer.root.findAll((n) => String(n.props?.accessibilityLabel ?? "").startsWith("R2 "))).toHaveLength(0);
    // 展开主条目 R1：第一行标题、第二行实时副行；展开块首行「已合并：R2」汇总名下子项，随后才是批次/完成标准/备注/关单按钮。
    await act(async () => { rowById(renderer, "R1").props.onPress(); });
    const targetTree = renderer.toJSON();
    const targetFrame = findRowFrame(targetTree, "R1");
    const targetExpanded = textsOf(targetFrame);
    expect(targetExpanded).toEqual([
      "R1 ",
      "多选卡片：多选与提交",
      "已开工 · 暂未派单",
      "已合并：R2",
      "批次：v0.3.3",
      "完成标准：v0.3.3 实测通过",
      "正在收尾",
      "标记完成",
      "取消需求",
    ]);
    expect(findMetaViews(targetFrame).map((meta) => textsOf(meta))).toEqual([["批次：v0.3.3"]]);
    // 「已合并：…」只是展开块里的普通文本，不是按钮；不提供任何确认卡片按钮。
    const mergedLine = jsonFind(targetFrame, (node) => node.type === "Text" && textsOf(node).join("") === "已合并：R2");
    expect(mergedLine).toBeTruthy();
    expect(mergedLine.props.accessibilityRole).toBeUndefined();
    expect(titleColumnNode(targetTree, "R1").children).toHaveLength(2);
    const targetButtons = renderer.root.findAll((n) => n.props?.accessibilityRole === "button" && /^(?:标记完成|取消需求) R1$/.test(String(n.props.accessibilityLabel)));
    expect(targetButtons.map((b) => b.props.accessibilityLabel)).toEqual(["标记完成 R1", "取消需求 R1"]);
    expect(targetExpanded).not.toContain("原要求：");
    expect(targetExpanded).not.toContain("小");
    expect(targetExpanded.some((text) => text.startsWith("还差：") || text.includes("只差发版与实测"))).toBe(false);
    expect(findRowFrame(targetTree, "R2")).toBeNull();
    expectTitleOnlyRow(targetTree, "R3", titleOf("R3"));
    expectTitleOnlyRow(targetTree, "R6", titleOf("R6"));
    assertNoNestedButtons(targetTree);
    await unmountStructure(renderer);
  }
});

// ---------------------------------------------------------------------------
// 派单 171（R69）：面板元信息克制展示——无意义占位不渲染、空元信息整行不占位、已关闭不显示剩余量
// ---------------------------------------------------------------------------

/** 元信息行 View：标题列内唯一 flexDirection: row + flexWrap: wrap 的容器；空元信息时整行不渲染。 */
function findMetaViews(node: any, out: any[] = []): any[] {
  if (node == null || typeof node === "string") return out;
  if (Array.isArray(node)) { for (const child of node) findMetaViews(child, out); return out; }
  if (node.type === "View" && node.props?.style?.flexDirection === "row" && node.props?.style?.flexWrap === "wrap") out.push(node);
  for (const child of node.children ?? []) findMetaViews(child, out);
  return out;
}

test("panel（派单176 R71 精简；原派单171 R69 修订）：显式大小与非空还差一律不渲染——旧数据/显式项折叠只剩标题且标题列仅标题 Text，展开仍见备注/关单按钮但无徽标/还差", async () => {
  const view = viewOf([
    item({ id: "R1", title: "旧数据待办" }),
    item({ id: "R2", title: "显式小且还差", status: "in_progress", size: "small", remaining: "只差回归与实测" }),
    item({ id: "R3", title: "只填还差不补徽标", remaining: "补一轮实测" }),
    item({ id: "R4", title: "显式中等且还差", size: "medium", remaining: "补回归测试" }),
    item({ id: "R5", title: "显式大且剩余纯空白", status: "waiting", size: "large", remaining: "   " }),
    item({ id: "R6", title: "仅被阻塞的旧数据", blockedBy: [{ id: "R1", evidence: "接口 onTurnAfter 的等待事实" }] }),
    item({ id: "R7", title: "旧数据待确认", status: "waiting" }),
  ]);
  const titleOf = (id: string) => view.items.find((entry) => entry.id === id)!.title;
  for (const layout of [wide, compact]) {
    resetHarness();
    harness.rpcImpls[requirementRpc.name] = async () => HIDDEN_VIEW;
    setAgentView("agent-a", view);
    const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view, layout })));
    const tree = renderer.toJSON();
    assertCleanStructure(tree);
    assertNoNestedButtons(tree);
    // R71 折叠态：7 条全部只剩 [状态图标 + 标题]；显式 small/medium/large 与非空 remaining 一个字都不画，旧数据也没有占位噪声。
    for (const id of ["R1", "R2", "R3", "R4", "R5", "R6", "R7"]) expectTitleOnlyRow(tree, id, titleOf(id));
    expect(findMetaViews(tree)).toHaveLength(0);
    const all = textsOf(tree);
    // 行序仍是共享排序：R2(小,进行中) → R1/R3/R4(中,待办) → R6(被阻塞,旧数据默认中) → R7(旧数据待确认) → R5(大,待确认)。
    // R174：活跃条目多一行静态降级副行（无 live 事实时：进行中=已开工·暂未派单；阻塞=等 R1；待确认=等你确认；待办=待排期）。
    expect(all).toEqual([
      "R2 ", "显式小且还差", "已开工 · 暂未派单", "R1 ", "旧数据待办", "待排期", "R3 ", "只填还差不补徽标", "待排期",
      "R4 ", "显式中等且还差", "待排期", "R6 ", "仅被阻塞的旧数据", "等 R1 · 旧数据待办", "R7 ", "旧数据待确认", "等你确认", "R5 ", "显式大且剩余纯空白", "等你确认",
    ]);
    expect(all.filter((text) => text === "小" || text === "中" || text === "大")).toEqual([]);
    expect(all.some((text) => text.startsWith("还差：") || text.includes("未填写"))).toBe(false);
    expect(all.some((text) => text.includes("等待 ") || text.includes("依据：") || text.startsWith("批次：") || text.startsWith("已并入 "))).toBe(false);
    // 逐条点击展开：备注与关单按钮照常按需出现；展开态同样不出现任何大小徽标、还差或纯等待标签。
    const cases = [
      { id: "R2", expected: ["R2 ", "显式小且还差", "已开工 · 暂未派单", "暂无进展备注", "标记完成", "取消需求"], hidden: ["小"] },
      { id: "R3", expected: ["R3 ", "只填还差不补徽标", "待排期", "暂无进展备注", "标记完成", "取消需求"], hidden: ["中"] },
      { id: "R4", expected: ["R4 ", "显式中等且还差", "待排期", "暂无进展备注", "标记完成", "取消需求"], hidden: ["中"] },
      { id: "R5", expected: ["R5 ", "显式大且剩余纯空白", "等你确认", "暂无进展备注", "标记完成", "取消需求"], hidden: ["大"] },
      { id: "R6", expected: ["R6 ", "仅被阻塞的旧数据", "等 R1 · 旧数据待办", "等待 R1「旧数据待办」：接口 onTurnAfter 的等待事实", "暂无进展备注", "标记完成", "取消需求"], hidden: ["中", "等待 R1"] },
      { id: "R1", expected: ["R1 ", "旧数据待办", "待排期", "暂无进展备注", "标记完成", "取消需求"], hidden: ["中"] },
    ];
    for (const { id, expected, hidden } of cases) {
      await act(async () => { rowById(renderer, id).props.onPress(); });
      const expandedTree = renderer.toJSON();
      const rowTexts = textsOf(findRowFrame(expandedTree, id));
      expect(rowTexts).toEqual(expected);
      expect(titleColumnNode(expandedTree, id).children).toHaveLength(2);
      for (const word of hidden) expect(rowTexts).not.toContain(word);
      expect(rowTexts.some((text) => text.startsWith("还差：") || text.includes("未填写") || text.includes("只差回归与实测") || text.includes("补一轮实测") || text.includes("补回归测试"))).toBe(false);
      const expandedAll = textsOf(expandedTree);
      expect(expandedAll.filter((text) => text === "小" || text === "中" || text === "大")).toEqual([]);
      expect(expandedAll.some((text) => text.startsWith("还差：") || text.includes("未填写"))).toBe(false);
      // 同时其他行仍保持折叠、只有标题。
      expectTitleOnlyRow(expandedTree, "R7", titleOf("R7"));
      assertNoNestedButtons(expandedTree);
    }
    await unmountStructure(renderer);
  }
});

test("panel（R174 扁平列表）：已关闭行只剩标题，已并入子项不再成行；开放主条目展开汇总「已合并：R3」，已关闭行批次只在展开详情显示、无大小/还差/关单按钮", async () => {
  const view = viewOf([
    item({ id: "R1", title: "仍开放的目标", status: "in_progress", size: "small", remaining: "只差收尾" }),
    item({ id: "R2", title: "已完成保留批次", status: "done", size: "large", remaining: "完成后旧剩余", doneWhen: "验收通过", area: "session-workbench", batch: "v0.3.4" }),
    item({
      id: "R3", title: "已并入来源", status: "cancelled", mergedInto: "R1", size: "small", remaining: "并入后的剩余描述",
      detail: "被并入原文正文", doneWhen: "主题可读性达标", latestNote: "并入历史备注", area: "session-workbench", batch: "v0.3.4",
    }),
    item({ id: "R4", title: "已完成显式残留", status: "done", size: "medium", remaining: "完成后旧剩余二" }),
    item({ id: "R5", title: "已取消显式残留", status: "cancelled", size: "small", remaining: "取消前旧剩余" }),
    item({ id: "R6", title: "已取消保留批次", status: "cancelled", size: "large", remaining: "取消后旧剩余", batch: "v0.3.4" }),
  ]);
  const titleOf = (id: string) => view.items.find((entry) => entry.id === id)!.title;
  for (const layout of [wide, compact]) {
    resetHarness();
    harness.rpcImpls[requirementRpc.name] = async () => HIDDEN_VIEW;
    setAgentView("agent-a", view);
    const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view, layout })));
    const tree = renderer.toJSON();
    assertCleanStructure(tree);
    assertNoNestedButtons(tree);
    // R174 折叠态：已关闭行只剩 [状态图标 + 标题]；唯一活跃行 R1 为标题 + 静态实时副行；R3 已并入不再成行；无任何标签/徽标/还差。
    for (const id of ["R1", "R2", "R4", "R5", "R6"]) expectTitleOnlyRow(tree, id, titleOf(id));
    expect(findRowFrame(tree, "R3")).toBeNull();
    expect(textsOf(findRowFrame(tree, "R2"))).toEqual(["R2 ", "已完成保留批次"]);
    expect(textsOf(findRowFrame(tree, "R6"))).toEqual(["R6 ", "已取消保留批次"]);
    expect(findMetaViews(tree)).toHaveLength(0);
    const all = textsOf(tree);
    expect(all.filter((text) => text === "小" || text === "中" || text === "大")).toEqual([]);
    expect(all.some((text) => text.startsWith("还差：") || text.includes("未填写") || text.includes("旧剩余") || text.includes("并入后的剩余描述"))).toBe(false);
    expect(all.some((text) => text.startsWith("批次：") || text.startsWith("已并入 ") || text.startsWith("已合并：") || text.includes("等待 "))).toBe(false);
    // 无障碍标签保留可见行的编号、标题与状态文案；已并入 R3 不再出现在无障碍按钮列表。
    const labels = renderer.root.findAll((n) => n.props?.accessibilityRole === "button" && /^R\d /.test(String(n.props.accessibilityLabel))).map((r) => String(r.props.accessibilityLabel));
    expect(labels.some((label) => label.startsWith("R3 "))).toBe(false);
    expect(labels).toContain("R2 已完成保留批次，已完成");
    expect(labels).toContain("R6 已取消保留批次，已取消");
    expect(labels).toContain("R1 仍开放的目标，进行中");
    // R3 已并入子项不再有独立行可展开：其原要求/历史/批次不会在未展开主条目时泄露。
    expect(textsOf(tree).some((text) => text.includes("被并入原文正文") || text.includes("并入历史备注") || text.includes("R3"))).toBe(false);
    // 展开 done + 批次 R2：批次只在展开详情出现，仍隐藏 large 与 remaining，无按钮。
    await act(async () => { rowById(renderer, "R2").props.onPress(); });
    const doneTree = renderer.toJSON();
    const doneRow = textsOf(findRowFrame(doneTree, "R2"));
    expect(doneRow).toEqual(["R2 ", "已完成保留批次", "批次：v0.3.4", "完成标准：验收通过", "暂无进展备注"]);
    expect(findMetaViews(findRowFrame(doneTree, "R2")).map((meta) => textsOf(meta))).toEqual([["批次：v0.3.4"]]);
    expect(doneRow).not.toContain("大");
    expect(doneRow.some((text) => text.startsWith("还差：") || text.includes("完成后旧剩余"))).toBe(false);
    expect(doneRow).not.toContain("标记完成");
    expect(doneRow).not.toContain("取消需求");
    // 展开 cancelled + 批次 R6：批次可见、仍隐藏 large/remaining、无按钮。
    await act(async () => { rowById(renderer, "R6").props.onPress(); });
    const cancelledTree = renderer.toJSON();
    const cancelledRow = textsOf(findRowFrame(cancelledTree, "R6"));
    expect(cancelledRow).toEqual(["R6 ", "已取消保留批次", "批次：v0.3.4", "暂无进展备注"]);
    expect(cancelledRow).not.toContain("大");
    expect(cancelledRow.some((text) => text.startsWith("还差：") || text.includes("取消后旧剩余"))).toBe(false);
    expect(cancelledRow).not.toContain("标记完成");
    expect(cancelledRow).not.toContain("取消需求");
    // 展开无任何历史标签的 done 显式残留 R4：不渲染任何标签容器，仍无徽标/还差/按钮。
    await act(async () => { rowById(renderer, "R4").props.onPress(); });
    const plainClosedTree = renderer.toJSON();
    const plainClosedRow = textsOf(findRowFrame(plainClosedTree, "R4"));
    expect(plainClosedRow).toEqual(["R4 ", "已完成显式残留", "暂无进展备注"]);
    expect(findMetaViews(plainClosedTree)).toHaveLength(0);
    expect(plainClosedRow.some((text) => text.startsWith("还差：") || text.includes("完成后旧剩余二"))).toBe(false);
    // 展开仍开放的显式 small 项 R1：展开块显示名下已合并子项 R3；备注与关单按钮保留，仍无小/还差。
    await act(async () => { rowById(renderer, "R1").props.onPress(); });
    const openTree = renderer.toJSON();
    const openRow = textsOf(findRowFrame(openTree, "R1"));
    expect(openRow).toEqual(["R1 ", "仍开放的目标", "已开工 · 暂未派单", "已合并：R3", "暂无进展备注", "标记完成", "取消需求"]);
    expect(findMetaViews(openTree)).toHaveLength(0);
    expect(titleColumnNode(openTree, "R1").children).toHaveLength(2);
    // 展开主条目只多出普通文本汇总行；按钮仍只有原有行内关单按钮，没有任何确认卡片按钮。
    const openButtons = renderer.root.findAll((n) => n.props?.accessibilityRole === "button").map((b) => String(b.props?.accessibilityLabel));
    expect(openButtons.filter((label) => label.startsWith("R1 "))).toHaveLength(1);
    expect(openButtons.some((label) => /确认|卡片/.test(label))).toBe(false);
    expect(openRow).not.toContain("小");
    expect(openRow.some((text) => text.startsWith("还差：") || text.includes("只差收尾"))).toBe(false);
    assertNoNestedButtons(openTree);
    await unmountStructure(renderer);
  }
});

// ---------------------------------------------------------------------------
// R82（派单 226）同类胶囊横扫：宿主帧持有弹层，需求胶囊返回 null 不会关闭面板。
// 桌面端（!compact）锚定弹层在胶囊隐藏时必须由面板自动 close；手机底部抽屉保持打开实时刷新。
// ---------------------------------------------------------------------------
test("R82 同类 需求面板: 需求胶囊因外部状态隐藏后——桌面旧锚点弹层自动关闭，手机底部抽屉保持打开并实时刷新为空态", async () => {
  const visible = viewOf([item({ title: "R82 需求弹层锚点", status: "in_progress" }), item({ id: "R2", status: "done" })]);
  // 桌面：打开时胶囊可见，外部广播移除需求文档 → 胶囊隐藏（requirementPill 返回 null）→ 旧槽位弹层面板必须自动关闭一次。
  setAgentView("agent-a", visible);
  let wideClosed = 0;
  const wideEl = () => h(RequirementPanel, panelProps({ layout: wide, seed: visible, close: () => { wideClosed += 1; } }));
  const wideRenderer = await renderStructure(wideEl());
  expect(textsOf(wideRenderer.toJSON())).toContain("R82 需求弹层锚点");
  expect(wideClosed, "胶囊仍可见时不得误关").toBe(0);
  setAgentSnapshot("agent-a", {}); // 宿主广播：需求文档被移除/清空，胶囊隐藏
  await refresh(wideRenderer, wideEl());
  expect(textsOf(wideRenderer.toJSON())).toContain("暂无需求");
  expect(wideClosed, "桌面端需求胶囊隐藏后旧锚点弹层必须自动关闭一次").toBe(1);
  await refresh(wideRenderer, wideEl());
  expect(wideClosed, "同一状态重复渲染不得重复关闭").toBe(1);
  await unmountStructure(wideRenderer);

  // 手机/窄屏：同一底部抽屉保持打开，内容实时刷新为空态，不调用 close。
  setAgentView("agent-a", visible);
  let compactClosed = 0;
  const compactEl = () => h(RequirementPanel, panelProps({ layout: compact, seed: visible, close: () => { compactClosed += 1; } }));
  const compactRenderer = await renderStructure(compactEl());
  expect(textsOf(compactRenderer.toJSON())).toContain("R82 需求弹层锚点");
  setAgentSnapshot("agent-a", {});
  await refresh(compactRenderer, compactEl());
  expect(textsOf(compactRenderer.toJSON())).toContain("暂无需求");
  expect(compactClosed, "compact 底部抽屉胶囊隐藏后保持打开、绝不自动 close").toBe(0);
  await unmountStructure(compactRenderer);
});

test("R82 同类 需求面板报错保护（R2-G5-03）: 清理已使胶囊隐藏但 RPC 报错时，桌面旧锚点弹层保留脱敏错误不被自动误关", async () => {
  const retained = item({ id: "R1", status: "pending", title: "保留待办" });
  const visible = viewOf([retained, item({ id: "R2", status: "done", title: "已完成待清理" })]);
  setAgentView("agent-a", visible);
  harness.rpcImpls[requirementRpc.name] = async (input: any) => {
    if (input?.action !== "clear_closed") return HIDDEN_VIEW;
    // 宿主广播先到：清理已落盘使视图只剩 1 条有效需求（R233 胶囊隐藏）；RPC 回执随后失败。
    setAgentView("agent-a", viewOf([retained]));
    throw new Error("需求清单索引无法读取");
  };
  let closed = 0;
  const element = h(RequirementPanel, panelProps({ layout: wide, seed: visible, close: () => { closed += 1; } }));
  const renderer = await renderStructure(element);
  await act(async () => { renderer.root.findAll((n) => (n.type as string) === "Pressable")[0]!.props.onPress(); });
  const texts = textsOf(renderer.toJSON());
  expect(texts).toContain("需求清单索引无法读取");
  expect(texts).toContain("保留待办");
  expect(texts).not.toContain("已完成待清理");
  expect(closed, "有错误待展示时桌面端不得自动关闭旧弹层").toBe(0);
  expect(renderer.root.findAll((n) => n.props?.accessibilityRole === "alert")).toHaveLength(1);
  await unmountStructure(renderer);
});

// ---------------------------------------------------------------------------
// R233（用户经 c-154 于 2026-12-30 拍板）：仅 activeTotal >= 2 显示需求胶囊；
// 面板 R82 自动关闭与 live 读取前提共用 isRequirementPillVisible。
// ---------------------------------------------------------------------------
test("R233 需求面板：仅 1 条有效需求胶囊隐藏——桌面自动关闭一次且不发 live；compact 保持打开但同样不发 live", async () => {
  const single = viewOf([item({ id: "R1", title: "唯一有效需求", status: "pending" })]);
  // 桌面：挂载即非可见胶囊态 → 自动 requestClose 恰好一次，live 零调用。
  setAgentView("agent-a", single);
  harness.rpcImpls[requirementLiveRpc.name] = async () => liveFactsOf();
  let wideClosed = 0;
  const wideEl = () => h(RequirementPanel, panelProps({ layout: wide, seed: single, close: () => { wideClosed += 1; } }));
  const wideRenderer = await renderStructure(wideEl());
  await flushPanel();
  expect(wideClosed, "仅 1 条有效需求桌面弹层必须自动关闭一次").toBe(1);
  expect(harness.rpcCalls.filter(call => call.name === requirementLiveRpc.name), "胶囊隐藏不发 live").toHaveLength(0);
  await refresh(wideRenderer, wideEl());
  await flushPanel();
  expect(wideClosed, "同一隐藏状态重复渲染不得重复关闭").toBe(1);
  await unmountStructure(wideRenderer);

  // compact 底部抽屉无锚点错位：保持打开、零 live；显式清理后的关闭另由下方清理用例覆盖。
  resetHarness();
  harness.rpcImpls[requirementRpc.name] = async () => HIDDEN_VIEW;
  harness.rpcImpls[requirementLiveRpc.name] = async () => liveFactsOf();
  setAgentView("agent-a", single);
  let compactClosed = 0;
  const compactRenderer = await renderStructure(h(RequirementPanel, panelProps({ layout: compact, seed: single, close: () => { compactClosed += 1; } })));
  await flushPanel();
  expect(textsOf(compactRenderer.toJSON())).toContain("唯一有效需求");
  expect(compactClosed, "compact 抽屉隐藏胶囊后保持打开").toBe(0);
  expect(harness.rpcCalls.filter(call => call.name === requirementLiveRpc.name), "compact 胶囊隐藏同样不发 live").toHaveLength(0);
  await unmountStructure(compactRenderer);
});

test("R233 需求面板：2 条有效需求打开只读一次 live；清理已结束项至仅剩 1 条有效需求——胶囊隐藏且面板立即自动关闭、不再发 live", async () => {
  const remaining = viewOf([item({ id: "R1", title: "保留的唯一待办", status: "pending" })]);
  for (const layout of [wide, compact]) {
    resetHarness();
    const view = viewOf([
      item({ id: "R1", title: "保留的唯一待办", status: "pending" }),
      item({ id: "R2", title: "已完成待清理", status: "done" }),
      item({ id: "R3", title: "已取消待清理", status: "cancelled" }),
    ]);
    setAgentView("agent-a", view);
    harness.rpcImpls[requirementLiveRpc.name] = async () => liveFactsOf();
    harness.rpcImpls[requirementRpc.name] = async (input: any) => {
      if (input?.action !== "clear_closed") return HIDDEN_VIEW;
      setAgentView("agent-a", remaining);
      return remaining;
    };
    let closed = 0;
    const element = () => h(RequirementPanel, panelProps({ layout, seed: view, close: () => { closed += 1; } }));
    const renderer = await renderStructure(element());
    await flushPanel();
    expect(view.summary.activeTotal, "清理前 2 条有效需求胶囊可见").toBe(2);
    expect(isRequirementPillVisible(view)).toBe(true);
    expect(harness.rpcCalls.filter(call => call.name === requirementLiveRpc.name), "打开时只读一次 live").toHaveLength(1);
    expect(closed).toBe(0);
    const clear = renderer.root.findAll((n: any) => n.type === "Pressable" && n.props.accessibilityLabel === "清理已完成和已取消的需求");
    expect(clear).toHaveLength(1);
    await act(async () => { clear[0]!.props.onPress(); await Promise.resolve(); await Promise.resolve(); });
    await flushPanel();
    expect(remaining.summary.activeTotal, "清理后仅剩 1 条有效需求胶囊隐藏").toBe(1);
    expect(isRequirementPillVisible(remaining)).toBe(false);
    expect(closed, "清理到仅剩 1 条有效需求后立即自动 requestClose 且幂等").toBe(1);
    expect(harness.rpcCalls.filter(call => call.name === requirementLiveRpc.name), "胶囊隐藏后不再发 live").toHaveLength(1);
    expect(harness.rpcCalls.filter(call => call.input?.action === "clear_closed"), "只发 1 次显式清理 RPC").toHaveLength(1);
    await refresh(renderer, element());
    await flushPanel();
    expect(closed, "重复渲染不再重复关闭").toBe(1);
    expect(harness.rpcCalls.filter(call => call.name === requirementLiveRpc.name), "关闭后仍零额外 live").toHaveLength(1);
    await unmountStructure(renderer);
  }
});

// ---------------------------------------------------------------------------
// R174：零轮询一次性 live RPC；静态降级 → 实时副行（六层互斥）；无确认按钮
// ---------------------------------------------------------------------------

const liveUuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function sublineTextOf(renderer: any, id: string): string {
  const node = renderer.root.findByProps({ testID: `requirement-live-subline-${id}` });
  const texts = node.findAll((n: any) => n.type === "Text").map((n: any) => String(n.props.children));
  expect(texts).toHaveLength(1);
  return texts[0];
}

test("R174 live RPC：挂载恰好一次、无控制 RPC/轮询；首次读取未返回时已登记 assignees 不闪现暂未派单，返回后实时副行按严格优先级更新，视图变化才重读一次；等待确认仅文本无卡片按钮", async () => {
  const view = viewOf([
    item({ id: "R141", title: "被等项", status: "pending" }),
    item({ id: "R1", title: "被阻塞项", status: "pending", blockedBy: [{ id: "R141", evidence: "同接口" }] }),
    item({ id: "R2", title: "远端在办项", status: "in_progress", assignees: [liveUuid] }),
    item({ id: "R3", title: "等拍板项", status: "waiting", wakeExempt: "umbrella" }),
    item({ id: "R4", title: "总括父项", status: "pending", wakeExempt: "umbrella" }),
    item({ id: "R5", title: "等窗口项", status: "in_progress", wakeExempt: "window_wait" }),
    item({ id: "R6", title: "主控自推进项", status: "in_progress" }),
    item({ id: "R7", title: "暂缓项", status: "pending", latestNote: "暂不开工：等接口冻结" }),
    item({ id: "R8", title: "绑卡待确认项", status: "pending", waitingCardId: "c-1" }),
    item({ id: "R9", title: "已完成项", status: "done" }),
  ]);
  setAgentView("agent-a", view);
  let release!: (value: RequirementLiveFacts) => void;
  const gate = new Promise<RequirementLiveFacts>((resolve) => { release = resolve; });
  let received: any = null;
  harness.rpcImpls[requirementLiveRpc.name] = async (input: any) => { received = input; return gate; };
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  // 恰好一次轻量只读调用；视图仍完全由 useAgent 快照供给，不触发 control get/refresh/set_status/写入。
  expect(received).toEqual({ agentId: "agent-a" });
  expect(harness.rpcCalls).toEqual([{ name: requirementLiveRpc.name, input: { agentId: "agent-a" } }]);
  // 首次读取未返回：R2 已登记 assignee 且未观测到运行 → 诚实显示状态未取到（绝不闪现暂未派单）；
  // R6 未登记 assignees 保持原样静态降级；绑卡有效性未知不抢先显示待确认。
  expect(sublineTextOf(renderer, "R2")).toBe("已派单 · 状态未取到");
  expect(sublineTextOf(renderer, "R6")).toBe("已开工 · 暂未派单");
  expect(sublineTextOf(renderer, "R8")).toBe("待排期");
  expect(sublineTextOf(renderer, "R1")).toBe("等 R141 · 被等项");
  expect(sublineTextOf(renderer, "R3")).toBe("等你确认");
  expect(sublineTextOf(renderer, "R4")).toBe("总括追踪");
  expect(sublineTextOf(renderer, "R5")).toBe("等合适时机");
  expect(sublineTextOf(renderer, "R7")).toBe("暂缓 · 等接口冻结");
  // 已关闭行没有第二行。
  expect(renderer.root.findAll((n) => n.props?.testID === "requirement-live-subline-R9")).toHaveLength(0);
  const facts: RequirementLiveFacts = {
    observedAt: 1234,
    controllerRunning: true,
    activeChoiceCardIds: ["c-1"],
    runningAssignees: { R2: [{ agentId: liveUuid, hostId: "srv_home", hostLabel: "家-pc" }] },
    coverage: { complete: true, timedOut: false, unobservedHosts: [] },
  };
  await act(async () => { release(facts); await gate; await Promise.resolve(); await Promise.resolve(); });
  expect(sublineTextOf(renderer, "R2")).toBe("执行中 · 家-pc");
  expect(sublineTextOf(renderer, "R6")).toBe("主控推进中");
  expect(sublineTextOf(renderer, "R8")).toBe("等你确认");
  // 优先级不被 live 事实破坏：阻塞仍压过一切，waiting/豁免/暂缓保持原层。
  expect(sublineTextOf(renderer, "R1")).toBe("等 R141 · 被等项");
  expect(sublineTextOf(renderer, "R3")).toBe("等你确认");
  expect(sublineTextOf(renderer, "R4")).toBe("总括追踪");
  expect(sublineTextOf(renderer, "R5")).toBe("等合适时机");
  expect(sublineTextOf(renderer, "R7")).toBe("暂缓 · 等接口冻结");
  // 副行图标与色调：Clock 灰 / CircleDot 蓝 / HelpCircle 橙 / Umbrella、Hourglass 灰 / PauseCircle 中性灰蓝 / Circle 灰。
  const subIcon = (id: string) => renderer.root.findByProps({ testID: `requirement-live-subline-${id}` }).findAll((n: any) => n.type === "Icon");
  expect(subIcon("R1").map((n: any) => [n.props.name, n.props.color])).toEqual([["Clock", theme.colors.foregroundMuted]]);
  expect(subIcon("R2").map((n: any) => [n.props.name, n.props.color])).toEqual([["CircleDot", theme.colors.accent]]);
  expect(subIcon("R8").map((n: any) => [n.props.name, n.props.color])).toEqual([["HelpCircle", theme.colors.statusWarning]]);
  expect(subIcon("R4").map((n: any) => [n.props.name, n.props.color])).toEqual([["Umbrella", theme.colors.foregroundMuted]]);
  expect(subIcon("R5").map((n: any) => [n.props.name, n.props.color])).toEqual([["Hourglass", theme.colors.foregroundMuted]]);
  expect(subIcon("R6").map((n: any) => n.props.name)).toEqual(["PauseCircle"]);
  expect(subIcon("R7").map((n: any) => [n.props.name, n.props.color])).toEqual([["Circle", theme.colors.foregroundMuted]]);
  // 等待确认只是状态副行：不新增任何可按压确认卡片按钮；展开仍只显示原有备注与关单按钮。
  const waitingSubline = renderer.root.findByProps({ testID: "requirement-live-subline-R8" });
  expect(waitingSubline.props.accessibilityRole).toBeUndefined();
  expect(waitingSubline.findAll((n: any) => n.props?.accessibilityRole === "button")).toHaveLength(0);
  // 除行手风琴与既有清理行外没有任何新按钮（尤其没有「确认卡片」按钮；行标题含“待确认”字样不计）。
  const nonRowButtons = renderer.root.findAll((n: any) => n.props?.accessibilityRole === "button")
    .map((b: any) => String(b.props?.accessibilityLabel ?? ""))
    .filter((label) => !/^R\d+ /.test(label));
  expect(nonRowButtons).toEqual(["清理已完成和已取消的需求"]);
  // 需求视图发生变化（新增条目 → updatedAt 变更）才重新读取一次 live；无定时器轮询。
  const updated = viewOf([...view.items, item({ id: "R10", title: "外部追加", status: "pending" })], 2);
  expect(updated.updatedAt).not.toBe(view.updatedAt);
  setAgentView("agent-a", updated);
  await refresh(renderer, h(RequirementPanel, panelProps({ seed: updated })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  expect(textsOf(renderer.toJSON())).toContain("外部追加");
  expect(harness.rpcCalls).toHaveLength(2);
  expect(harness.rpcCalls[0]).toEqual({ name: requirementLiveRpc.name, input: { agentId: "agent-a" } });
  expect(harness.rpcCalls[1]).toEqual({ name: requirementLiveRpc.name, input: { agentId: "agent-a" } });
  expect(sublineTextOf(renderer, "R2")).toBe("执行中 · 家-pc");
  await unmountStructure(renderer);
});

test("R174 live RPC：失败或非法响应静默诚实降级（已登记 assignees 显示状态未取到，未登记保持原样），不弹错误、不重试、不关闭面板", async () => {
  const view = viewOf([
    item({ id: "R1", title: "降级仍可见", status: "in_progress" }),
    item({ id: "R2", title: "已登记被派单", status: "in_progress", assignees: [liveUuid] }),
  ]);
  setAgentView("agent-a", view);
  let calls = 0;
  harness.rpcImpls[requirementLiveRpc.name] = async () => { calls += 1; throw new Error("live unavailable"); };
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  expect(calls).toBe(1);
  expect(textsOf(renderer.toJSON())).toContain("降级仍可见");
  expect(sublineTextOf(renderer, "R1")).toBe("已开工 · 暂未派单");
  expect(sublineTextOf(renderer, "R2")).toBe("已派单 · 状态未取到");
  expect(renderer.root.findAll((n) => n.props?.accessibilityRole === "alert")).toHaveLength(0);
  await refresh(renderer, h(RequirementPanel, panelProps({ seed: view })));
  expect(calls).toBe(1);
  await unmountStructure(renderer);

  // 非法响应（例如旧宿主/缺字段）同样忽略，不污染界面。
  resetHarness();
  harness.rpcImpls[requirementLiveRpc.name] = async () => ({ controllerRunning: "yes", runningAssignees: [] });
  setAgentView("agent-a", view);
  const invalid = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  expect(textsOf(invalid.toJSON())).toContain("降级仍可见");
  expect(sublineTextOf(invalid, "R1")).toBe("已开工 · 暂未派单");
  expect(sublineTextOf(invalid, "R2")).toBe("已派单 · 状态未取到");
  await unmountStructure(invalid);
});

test("R174 live 诚实降级：coverage.complete=false 或超时 → 已登记 assignees 显示「已派单 · 状态未取到」；仅覆盖完整且确无运行会话才显示「已开工 · 暂未派单」；未登记保持原样", async () => {
  const view = viewOf([
    item({ id: "R1", title: "已登记执行项", status: "in_progress", assignees: [liveUuid] }),
    item({ id: "R2", title: "未登记进行项", status: "in_progress" }),
  ]);
  const liveFacts = (patch: Partial<RequirementLiveFacts>): RequirementLiveFacts => ({
    observedAt: 1234,
    controllerRunning: false,
    activeChoiceCardIds: [],
    runningAssignees: {},
    coverage: { complete: true, timedOut: false, unobservedHosts: [] },
    ...patch,
  });

  // 远端离线：coverage.complete=false，即使本机已回事实且 runningAssignees.R1=[]，也不得断言没有派单。
  setAgentView("agent-a", view);
  harness.rpcImpls[requirementLiveRpc.name] = async () => liveFacts({
    runningAssignees: { R1: [] },
    coverage: { complete: false, timedOut: false, unobservedHosts: [{ hostId: "srv_remote", hostLabel: "离线B", status: "offline" }] },
  });
  const partial = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  expect(sublineTextOf(partial, "R1")).toBe("已派单 · 状态未取到");
  expect(sublineTextOf(partial, "R2")).toBe("已开工 · 暂未派单");
  await unmountStructure(partial);

  // 探针整体超时：仍显示状态未取到；未登记 assignees 的进行中项保持原样。
  resetHarness();
  setAgentView("agent-a", view);
  harness.rpcImpls[requirementLiveRpc.name] = async () => liveFacts({
    runningAssignees: { R1: [] },
    coverage: { complete: false, timedOut: true, unobservedHosts: [{ hostId: "self", hostLabel: "本机", status: "unknown" }] },
  });
  const timedOut = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  expect(sublineTextOf(timedOut, "R1")).toBe("已派单 · 状态未取到");
  expect(sublineTextOf(timedOut, "R2")).toBe("已开工 · 暂未派单");
  await unmountStructure(timedOut);

  // 覆盖完整且探针确无运行中的 assignee：才允许「已开工 · 暂未派单」。
  resetHarness();
  setAgentView("agent-a", view);
  harness.rpcImpls[requirementLiveRpc.name] = async () => liveFacts({
    runningAssignees: { R1: [] },
    coverage: { complete: true, timedOut: false, unobservedHosts: [] },
  });
  const complete = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  expect(sublineTextOf(complete, "R1")).toBe("已开工 · 暂未派单");
  expect(sublineTextOf(complete, "R2")).toBe("已开工 · 暂未派单");
  await unmountStructure(complete);
});

function deferredLive(): { promise: Promise<RequirementLiveFacts>; resolve: (facts: RequirementLiveFacts) => void; reject: (error: unknown) => void } {
  let resolve!: (facts: RequirementLiveFacts) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<RequirementLiveFacts>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const liveFactsOf = (patch: Partial<RequirementLiveFacts> = {}): RequirementLiveFacts => ({
  observedAt: 1234,
  controllerRunning: false,
  activeChoiceCardIds: [],
  runningAssignees: {},
  coverage: { complete: true, timedOut: false, unobservedHosts: [] },
  ...patch,
});

async function flushPanel(): Promise<void> {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
}

/** R187 r2：记录每一次 React commit 的副行文案，用于验证刷新期间不闪烁。 */
function renderedLiveTexts(renderer: any, ids: readonly string[]): string[] {
  return ids.map((id) => {
    const nodes = renderer.root.findAll((n: any) => n.props?.testID === `requirement-live-subline-${id}`);
    if (nodes.length === 0) return "∅";
    const texts = nodes[0].findAll((n: any) => n.type === "Text").map((n: any) => String(n.props.children));
    expect(texts).toHaveLength(1);
    return texts[0];
  });
}

async function mountLiveTrace(element: any, ids: readonly string[]): Promise<{ renderer: any; renders: string[][]; update: (next: any) => Promise<void> }> {
  let renderer: any;
  const renders: string[][] = [];
  const onRender = () => { if (renderer) renders.push(renderedLiveTexts(renderer, ids)); };
  const wrap = (child: any) => h(Profiler as any, { id: "r187-live-render-trace", onRender }, child);
  await act(async () => { renderer = create(wrap(element)); });
  await act(async () => { await Promise.resolve(); });
  const initial = renderedLiveTexts(renderer, ids);
  if (renders.length === 0) renders.unshift(initial);
  const update = async (next: any) => { await act(async () => { renderer.update(wrap(next)); }); };
  return { renderer, renders, update };
}

async function settleLive(request: ReturnType<typeof deferredLive>, facts: RequirementLiveFacts): Promise<void> {
  await act(async () => {
    request.resolve(facts);
    await request.promise;
    await Promise.resolve();
  });
  await flushPanel();
}

test("R174 live 刷新：视图 updatedAt 或条目 revision/updatedAt 变动各重读一次 live；同快照重渲染/在途不重复；旧事实肯定结论保留、否定结论不沿用；无定时轮询", async () => {
  const R1 = item({ id: "R1", title: "登记执行项", status: "in_progress", assignees: [liveUuid], revision: 1, updatedAt: 10 });
  // R233：保留第 2 条有效需求，使 activeTotal >= 2、胶囊可见并触发 live 读取。
  const R2 = item({ id: "R2", title: "同会话第二有效项", status: "pending", revision: 1, updatedAt: 10 });
  const view1 = viewOf([R1, R2], 100);
  const pending: Array<ReturnType<typeof deferredLive>> = [];
  harness.rpcImpls[requirementLiveRpc.name] = () => {
    const request = deferredLive();
    pending.push(request);
    return request.promise;
  };
  setAgentView("agent-a", view1);
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view1 })));
  expect(pending).toHaveLength(1);
  expect(harness.rpcCalls).toEqual([{ name: requirementLiveRpc.name, input: { agentId: "agent-a" } }]);
  // 首次读取在途：已登记 assignees 显示状态未取到。
  expect(sublineTextOf(renderer, "R1")).toBe("已派单 · 状态未取到");

  // 同一快照重渲染（新元素/新 seed 引用但视图指纹相同）不重复发 live。
  await refresh(renderer, h(RequirementPanel, panelProps({ seed: viewOf([R1, R2], 100) })));
  await flushPanel();
  expect(pending).toHaveLength(1);

  // 完整覆盖且无运行会话 → 已开工暂未派单。
  await act(async () => {
    pending[0]!.resolve(liveFactsOf({ runningAssignees: { R1: [] } }));
    await pending[0]!.promise;
    await Promise.resolve();
  });
  await flushPanel();
  expect(sublineTextOf(renderer, "R1")).toBe("已开工 · 暂未派单");

  // 仅顶层 updatedAt 变动（revision/updatedAt 口径）：重读一次；新结果返回前不得沿用旧「暂未派单」。
  const view2 = viewOf([R1, R2], 101);
  setAgentView("agent-a", view2);
  await refresh(renderer, h(RequirementPanel, panelProps({ seed: view2 })));
  await flushPanel();
  expect(pending).toHaveLength(2);
  expect(harness.rpcCalls).toHaveLength(2);
  expect(sublineTextOf(renderer, "R1")).toBe("已派单 · 状态未取到");
  await act(async () => {
    pending[1]!.resolve(liveFactsOf({
      controllerRunning: false,
      runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_home", hostLabel: "家-pc" }] },
    }));
    await pending[1]!.promise;
    await Promise.resolve();
  });
  await flushPanel();
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · 家-pc");

  // 顶层 updatedAt 不变，仅条目 revision/updatedAt 变动：同样重读一次；旧成功事实是运行中 → 刷新期间继续显示执行中。
  const revised = { ...R1, revision: 2, updatedAt: 12 };
  const view3 = viewOf([revised, R2], 101);
  setAgentView("agent-a", view3);
  await refresh(renderer, h(RequirementPanel, panelProps({ seed: view3 })));
  await flushPanel();
  expect(pending).toHaveLength(3);
  expect(harness.rpcCalls).toHaveLength(3);
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · 家-pc");
  await act(async () => {
    pending[2]!.resolve(liveFactsOf({ runningAssignees: { R1: [] } }));
    await pending[2]!.promise;
    await Promise.resolve();
  });
  await flushPanel();
  expect(sublineTextOf(renderer, "R1")).toBe("已开工 · 暂未派单");

  // 无定时轮询：等待一段真实时间后仍恰为 3 次（挂载 1 + 两次视图变动各 1）。
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  expect(pending).toHaveLength(3);
  expect(harness.rpcCalls).toHaveLength(3);
  await unmountStructure(renderer);
});

test("R174 live 刷新乱序丢弃：视图连续变化允许新请求并行，先到的旧响应与迟到的旧响应都不得覆盖最新事实", async () => {
  const R1 = item({ id: "R1", title: "登记执行项", status: "in_progress", assignees: [liveUuid], revision: 1, updatedAt: 10 });
  const R2 = item({ id: "R2", title: "同会话第二有效项", status: "pending", revision: 1, updatedAt: 10 });
  const view1 = viewOf([R1, R2], 200);
  const pending: Array<ReturnType<typeof deferredLive>> = [];
  harness.rpcImpls[requirementLiveRpc.name] = () => {
    const request = deferredLive();
    pending.push(request);
    return request.promise;
  };
  setAgentView("agent-a", view1);
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view1 })));
  expect(pending).toHaveLength(1);

  const view2 = viewOf([{ ...R1, revision: 2, updatedAt: 12 }, R2], 201);
  setAgentView("agent-a", view2);
  await refresh(renderer, h(RequirementPanel, panelProps({ seed: view2 })));
  await flushPanel();
  expect(pending).toHaveLength(2);
  expect(sublineTextOf(renderer, "R1")).toBe("已派单 · 状态未取到");

  // 旧请求（第 1 次）先返回：已被更新的视图作废，绝不能把旧主机的执行态画回来。
  await act(async () => {
    pending[0]!.resolve(liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_old", hostLabel: "旧主机" }] } }));
    await pending[0]!.promise;
    await Promise.resolve();
  });
  await flushPanel();
  expect(sublineTextOf(renderer, "R1")).toBe("已派单 · 状态未取到");

  // 最新请求（第 2 次）返回新主机事实 → 生效。
  await act(async () => {
    pending[1]!.resolve(liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_new", hostLabel: "新主机" }] } }));
    await pending[1]!.promise;
    await Promise.resolve();
  });
  await flushPanel();
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · 新主机");
  await unmountStructure(renderer);
});

test("R174 live 刷新在途去重：同一 agent+视图指纹已有在途请求时切走再切回复用原请求不重复发；跨会话不串事实、迟到响应丢弃", async () => {
  const R1 = item({ id: "R1", title: "登记执行项", status: "in_progress", assignees: [liveUuid], revision: 1, updatedAt: 10 });
  const R2 = item({ id: "R2", title: "同会话第二有效项", status: "pending", revision: 1, updatedAt: 10 });
  const viewA = viewOf([R1, R2], 300);
  const viewB = viewOf([R1, R2], 400);
  const pending: Array<ReturnType<typeof deferredLive>> = [];
  harness.rpcImpls[requirementLiveRpc.name] = () => {
    const request = deferredLive();
    pending.push(request);
    return request.promise;
  };
  setAgentView("agent-a", viewA);
  setAgentView("agent-b", viewB);
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ agentId: "agent-a", seed: viewA })));
  expect(pending).toHaveLength(1);
  expect(sublineTextOf(renderer, "R1")).toBe("已派单 · 状态未取到");

  // 切到 agent-b：发新请求；旧会话事实绝不串入。
  await refresh(renderer, h(RequirementPanel, panelProps({ agentId: "agent-b", seed: viewB })));
  await flushPanel();
  expect(pending).toHaveLength(2);
  expect(harness.rpcCalls).toEqual([
    { name: requirementLiveRpc.name, input: { agentId: "agent-a" } },
    { name: requirementLiveRpc.name, input: { agentId: "agent-b" } },
  ]);
  expect(sublineTextOf(renderer, "R1")).toBe("已派单 · 状态未取到");

  // 切回 agent-a 且视图指纹未变：原请求仍在途 → 去重复用，不再发第三次。
  await refresh(renderer, h(RequirementPanel, panelProps({ agentId: "agent-a", seed: viewA })));
  await flushPanel();
  expect(pending).toHaveLength(2);
  expect(harness.rpcCalls).toHaveLength(2);

  // 原始 agent-a 请求返回：当前仍是最新消费者，展示事实。
  await act(async () => {
    pending[0]!.resolve(liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_home", hostLabel: "回切主机" }] } }));
    await pending[0]!.promise;
    await Promise.resolve();
  });
  await flushPanel();
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · 回切主机");

  // agent-b 的迟到响应（已被切走）丢弃：不得把当前 agent-a 改成 B 主机或未知。
  await act(async () => {
    pending[1]!.resolve(liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_b", hostLabel: "B主机" }] } }));
    await pending[1]!.promise;
    await Promise.resolve();
  });
  await flushPanel();
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · 回切主机");
  await unmountStructure(renderer);
});

test("R187 r2 可见不闪烁：同一会话视图变化重读期间保留旧成功事实的肯定结论——执行中不闪回状态未取到、主控推进中不闪回暂未派单（记录每一次渲染文案序列）", async () => {
  const R2 = item({ id: "R2", title: "远端在办项", status: "in_progress", assignees: [liveUuid], revision: 1, updatedAt: 10 });
  const R6 = item({ id: "R6", title: "主控自推进项", status: "in_progress", revision: 1, updatedAt: 10 });
  const view1 = viewOf([R2, R6], 500);
  const pending: Array<ReturnType<typeof deferredLive>> = [];
  harness.rpcImpls[requirementLiveRpc.name] = () => {
    const request = deferredLive();
    pending.push(request);
    return request.promise;
  };
  setAgentView("agent-a", view1);
  const { renderer, renders, update } = await mountLiveTrace(h(RequirementPanel, panelProps({ seed: view1 })), ["R2", "R6"]);
  expect(pending).toHaveLength(1);
  expect(renderedLiveTexts(renderer, ["R2", "R6"])).toEqual(["已派单 · 状态未取到", "已开工 · 暂未派单"]);

  await settleLive(pending[0]!, liveFactsOf({
    controllerRunning: true,
    runningAssignees: { R2: [{ agentId: liveUuid, hostId: "srv_home", hostLabel: "家-pc" }] },
  }));
  expect(renderedLiveTexts(renderer, ["R2", "R6"])).toEqual(["执行中 · 家-pc", "主控推进中"]);

  // 视图变化 → 延迟返回的第二次 live 仍在途：两条旧成功肯定结论都必须保留，不能先掉到状态未取到/暂未派单。
  const view2 = viewOf([{ ...R2, revision: 2, updatedAt: 12 }, { ...R6, revision: 2, updatedAt: 12 }], 501);
  setAgentView("agent-a", view2);
  await update(h(RequirementPanel, panelProps({ seed: view2 })));
  await flushPanel();
  expect(pending).toHaveLength(2);
  expect(renderedLiveTexts(renderer, ["R2", "R6"])).toEqual(["执行中 · 家-pc", "主控推进中"]);
  expect(renders[renders.length - 1]).toEqual(["执行中 · 家-pc", "主控推进中"]);

  await settleLive(pending[1]!, liveFactsOf({
    controllerRunning: true,
    runningAssignees: { R2: [{ agentId: liveUuid, hostId: "srv_company", hostLabel: "公司-pc" }] },
  }));
  expect(renderedLiveTexts(renderer, ["R2", "R6"])).toEqual(["执行中 · 公司-pc", "主控推进中"]);

  // 逐次 React commit 文案序列（每行相邻同值去重）：R2 只允许 未知 → 执行中·家-pc → 执行中·公司-pc；R6 只允许 暂未派单 → 主控推进中。
  const stream = (column: number) => renders.map(row => row[column]!).filter((text, index, all) => index === 0 || text !== all[index - 1]);
  expect(stream(0)).toEqual(["已派单 · 状态未取到", "执行中 · 家-pc", "执行中 · 公司-pc"]);
  expect(stream(1)).toEqual(["已开工 · 暂未派单", "主控推进中"]);
  // 原始全量 commit 记录：自首次观测到执行中/主控推进中之后，每一次渲染都保持肯定文案，绝不闪回否定/未知。
  const firstPositive = renders.findIndex(row => row[0] === "执行中 · 家-pc");
  expect(firstPositive).toBeGreaterThanOrEqual(0);
  const afterPositive = renders.slice(firstPositive);
  expect(afterPositive.length).toBeGreaterThanOrEqual(3); // 首次成功、刷新在途、新结果落定均真实 re-render
  expect(afterPositive.every(row => row[0].startsWith("执行中 · "))).toBe(true);
  expect(afterPositive.every(row => row[1] === "主控推进中")).toBe(true);
  await unmountStructure(renderer);
});

test("R187 r2 旧事实不得用于否定：刷新期间新登记执行会话但旧事实没有它 → 已派单 · 状态未取到，新事实落定才执行中", async () => {
  const base = item({ id: "R1", title: "新登记执行项", status: "in_progress", revision: 1, updatedAt: 10 });
  const companion = item({ id: "R2", title: "同会话第二有效项", status: "pending", revision: 1, updatedAt: 10 });
  const view1 = viewOf([base, companion], 510);
  const pending: Array<ReturnType<typeof deferredLive>> = [];
  harness.rpcImpls[requirementLiveRpc.name] = () => {
    const request = deferredLive();
    pending.push(request);
    return request.promise;
  };
  setAgentView("agent-a", view1);
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view1 })));
  expect(pending).toHaveLength(1);
  expect(sublineTextOf(renderer, "R1")).toBe("已开工 · 暂未派单"); // 未登记项挂载原样
  await settleLive(pending[0]!, liveFactsOf({ controllerRunning: false, runningAssignees: {} }));
  expect(sublineTextOf(renderer, "R1")).toBe("已开工 · 暂未派单"); // 完整覆盖且无运行

  // 新登记执行会话：旧事实来自无 assignees 的视图，旧事实里没有这个新会话。
  const view2 = viewOf([{ ...base, assignees: [liveUuid], revision: 2, updatedAt: 12 }, companion], 511);
  setAgentView("agent-a", view2);
  await refresh(renderer, h(RequirementPanel, panelProps({ seed: view2 })));
  await flushPanel();
  expect(pending).toHaveLength(2);
  expect(sublineTextOf(renderer, "R1")).toBe("已派单 · 状态未取到");
  assertCleanStructure(renderer.toJSON());
  await settleLive(pending[1]!, liveFactsOf({
    controllerRunning: false,
    runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_new", hostLabel: "新登记主机" }] },
  }));
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · 新登记主机");
  await unmountStructure(renderer);
});

test("R187 r2 重读失败/超时/非法响应：丢弃旧成功事实并诚实降级，后续刷新不得复活旧事实；无错误弹层", async () => {
  const R1 = item({ id: "R1", title: "登记执行项", status: "in_progress", assignees: [liveUuid], revision: 1, updatedAt: 10 });
  const companion = item({ id: "R2", title: "同会话第二有效项", status: "pending", revision: 1, updatedAt: 10 });
  const oldRunning = liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_home", hostLabel: "家-pc" }] } });
  for (const mode of ["失败", "超时", "非法"] as const) {
    resetHarness();
    const pending: Array<ReturnType<typeof deferredLive>> = [];
    harness.rpcImpls[requirementLiveRpc.name] = () => {
      const request = deferredLive();
      pending.push(request);
      return request.promise;
    };
    const view1 = viewOf([R1, companion], 600);
    setAgentView("agent-a", view1);
    const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view1 })));
    expect(pending, mode).toHaveLength(1);
    await settleLive(pending[0]!, oldRunning);
    expect(sublineTextOf(renderer, "R1")).toBe("执行中 · 家-pc");

    const view2 = viewOf([{ ...R1, revision: 2, updatedAt: 12 }, companion], 601);
    setAgentView("agent-a", view2);
    await refresh(renderer, h(RequirementPanel, panelProps({ seed: view2 })));
    await flushPanel();
    expect(pending, mode).toHaveLength(2);
    expect(sublineTextOf(renderer, "R1"), `${mode}: 刷新在途仍保留旧肯定事实`).toBe("执行中 · 家-pc");
    if (mode === "失败") {
      await act(async () => {
        pending[1]!.reject(new Error("live unavailable token=secret"));
        try { await pending[1]!.promise; } catch { /* expected rejection */ }
        await Promise.resolve();
      });
      await flushPanel();
    } else if (mode === "超时") {
      await settleLive(pending[1]!, liveFactsOf({
        controllerRunning: false,
        runningAssignees: { R1: [] },
        coverage: { complete: false, timedOut: true, unobservedHosts: [{ hostId: "self", hostLabel: "本机", status: "unknown" }] },
      }));
    } else {
      await settleLive(pending[1]!, { controllerRunning: "yes", runningAssignees: [] } as any);
    }
    expect(sublineTextOf(renderer, "R1"), mode).toBe("已派单 · 状态未取到");
    expect(renderer.root.findAll((n: any) => n.props?.accessibilityRole === "alert"), `${mode}: 不弹错`).toHaveLength(0);

    // 旧事实已丢弃：后续刷新在途不得复活旧执行中，也不能在无新事实时断言暂未派单。
    const view3 = viewOf([{ ...R1, revision: 3, updatedAt: 14 }, companion], 602);
    setAgentView("agent-a", view3);
    await refresh(renderer, h(RequirementPanel, panelProps({ seed: view3 })));
    await flushPanel();
    expect(pending, mode).toHaveLength(3);
    expect(sublineTextOf(renderer, "R1"), `${mode}: 旧事实不复活`).toBe("已派单 · 状态未取到");
    await settleLive(pending[2]!, liveFactsOf({
      runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_recovered", hostLabel: "恢复主机" }] },
    }));
    expect(sublineTextOf(renderer, "R1")).toBe("执行中 · 恢复主机");
    await unmountStructure(renderer);
  }
});

test("R187 r2 切换会话立即清空旧成功事实：绝不串用上一会话主机，切回原会话也须重新读取", async () => {
  const R1 = item({ id: "R1", title: "登记执行项", status: "in_progress", assignees: [liveUuid], revision: 1, updatedAt: 10 });
  const companion = item({ id: "R2", title: "同会话第二有效项", status: "pending", revision: 1, updatedAt: 10 });
  const viewA = viewOf([R1, companion], 700);
  const viewB = viewOf([R1, companion], 701);
  const pending: Array<ReturnType<typeof deferredLive>> = [];
  harness.rpcImpls[requirementLiveRpc.name] = () => {
    const request = deferredLive();
    pending.push(request);
    return request.promise;
  };
  setAgentView("agent-a", viewA);
  setAgentView("agent-b", viewB);
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ agentId: "agent-a", seed: viewA })));
  expect(pending).toHaveLength(1);
  await settleLive(pending[0]!, liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_a", hostLabel: "A主机" }] } }));
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · A主机");

  // 切到 agent-b：立即清空，不沿用 A主机。
  await refresh(renderer, h(RequirementPanel, panelProps({ agentId: "agent-b", seed: viewB })));
  await flushPanel();
  expect(pending).toHaveLength(2);
  expect(sublineTextOf(renderer, "R1")).toBe("已派单 · 状态未取到");
  await settleLive(pending[1]!, liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_b", hostLabel: "B主机" }] } }));
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · B主机");

  // 切回 agent-a：旧成功事实已在离开时清空，不得直接复活 A主机；必须重新发 live。
  await refresh(renderer, h(RequirementPanel, panelProps({ agentId: "agent-a", seed: viewA })));
  await flushPanel();
  expect(pending).toHaveLength(3);
  expect(harness.rpcCalls).toEqual([
    { name: requirementLiveRpc.name, input: { agentId: "agent-a" } },
    { name: requirementLiveRpc.name, input: { agentId: "agent-b" } },
    { name: requirementLiveRpc.name, input: { agentId: "agent-a" } },
  ]);
  expect(sublineTextOf(renderer, "R1")).toBe("已派单 · 状态未取到");
  await settleLive(pending[2]!, liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_a2", hostLabel: "A回切主机" }] } }));
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · A回切主机");
  await unmountStructure(renderer);
});

test("R187 r2 切换会话逐次 commit：切到新会话的第一帧起绝不出现上一会话旧状态（同步守卫变异可杀）", async () => {
  const R1 = item({ id: "R1", title: "登记执行项", status: "in_progress", assignees: [liveUuid], revision: 1, updatedAt: 10 });
  const companion = item({ id: "R2", title: "同会话第二有效项", status: "pending", revision: 1, updatedAt: 10 });
  const viewA = viewOf([R1, companion], 700);
  const viewB = viewOf([R1, companion], 701);
  const pending: Array<ReturnType<typeof deferredLive>> = [];
  harness.rpcImpls[requirementLiveRpc.name] = () => {
    const request = deferredLive();
    pending.push(request);
    return request.promise;
  };
  setAgentView("agent-a", viewA);
  setAgentView("agent-b", viewB);
  const { renderer, renders, update } = await mountLiveTrace(h(RequirementPanel, panelProps({ agentId: "agent-a", seed: viewA })), ["R1"]);
  expect(pending).toHaveLength(1);
  await settleLive(pending[0]!, liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_a", hostLabel: "A主机" }] } }));
  expect(renderedLiveTexts(renderer, ["R1"])).toEqual(["执行中 · A主机"]);
  expect(pending).toHaveLength(1);

  // 只观察切换后的每一次 React commit：同步渲染守卫必须在第一帧就滤掉上一会话的 liveRead，不能等 effect 清空。
  renders.length = 0;
  await update(h(RequirementPanel, panelProps({ agentId: "agent-b", seed: viewB })));
  await flushPanel();
  expect(pending).toHaveLength(2);
  expect(renders.length).toBeGreaterThanOrEqual(1);
  expect(renders[0]).toEqual(["已派单 · 状态未取到"]);
  for (const frame of renders) {
    expect(frame).toEqual(["已派单 · 状态未取到"]);
    expect(frame[0]).not.toContain("A主机");
    expect(frame[0]).not.toContain("执行中");
  }
  expect(renderedLiveTexts(renderer, ["R1"])).toEqual(["已派单 · 状态未取到"]);

  // B 的真实结果落定后才显示 B主机；A 的旧事实不会在任何一帧串入。
  await settleLive(pending[1]!, liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_b", hostLabel: "B主机" }] } }));
  expect(renderedLiveTexts(renderer, ["R1"])).toEqual(["执行中 · B主机"]);
  expect(renders.at(-1)).toEqual(["执行中 · B主机"]);
  expect(renders.slice(0, -1).every(frame => frame[0] === "已派单 · 状态未取到")).toBe(true);
  await unmountStructure(renderer);
});

test("R187 r2 连续多次视图变化 + 乱序：保留的始终是最近一次成功事实；过期先返/迟到旧响应与旧成功均不覆盖最新结果", async () => {
  const base = item({ id: "R1", title: "登记执行项", status: "in_progress", assignees: [liveUuid], revision: 1, updatedAt: 10 });
  const companion = item({ id: "R2", title: "同会话第二有效项", status: "pending", revision: 1, updatedAt: 10 });
  const pending: Array<ReturnType<typeof deferredLive>> = [];
  harness.rpcImpls[requirementLiveRpc.name] = () => {
    const request = deferredLive();
    pending.push(request);
    return request.promise;
  };
  const view1 = viewOf([base, companion], 800);
  setAgentView("agent-a", view1);
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view1 })));
  expect(pending).toHaveLength(1);
  await settleLive(pending[0]!, liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_1", hostLabel: "主机一" }] } }));
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · 主机一");

  const view2 = viewOf([{ ...base, revision: 2, updatedAt: 12 }, companion], 801);
  setAgentView("agent-a", view2);
  await refresh(renderer, h(RequirementPanel, panelProps({ seed: view2 })));
  await flushPanel();
  expect(pending).toHaveLength(2);
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · 主机一");

  // P2 尚未返回时再次变化到 view3 → 新请求 P3；仍只保留最近一次成功（主机一）。
  const view3 = viewOf([{ ...base, revision: 3, updatedAt: 14 }, companion], 802);
  setAgentView("agent-a", view3);
  await refresh(renderer, h(RequirementPanel, panelProps({ seed: view3 })));
  await flushPanel();
  expect(pending).toHaveLength(3);
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · 主机一");

  // 过期 P2 先返回主机二：忽略，不得覆盖旧成功主机一。
  await settleLive(pending[1]!, liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_2", hostLabel: "主机二" }] } }));
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · 主机一");

  // P3 仍未返回时变化到 view4 → P4；最近一次成功仍是主机一（P2 过期不算成功）。
  const view4 = viewOf([{ ...base, revision: 4, updatedAt: 16 }, companion], 803);
  setAgentView("agent-a", view4);
  await refresh(renderer, h(RequirementPanel, panelProps({ seed: view4 })));
  await flushPanel();
  expect(pending).toHaveLength(4);
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · 主机一");

  // 最新 P4 返回主机四 → 一次性替换为最新成功事实。
  await settleLive(pending[3]!, liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_4", hostLabel: "主机四" }] } }));
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · 主机四");

  // 迟到 P3 返回主机三：忽略，不得把主机四回退成主机三。
  await settleLive(pending[2]!, liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_3", hostLabel: "主机三" }] } }));
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · 主机四");

  // 之后的新一轮刷新在途保留最近一次成功（主机四），直到新结果落定。
  const view5 = viewOf([{ ...base, revision: 5, updatedAt: 18 }, companion], 804);
  setAgentView("agent-a", view5);
  await refresh(renderer, h(RequirementPanel, panelProps({ seed: view5 })));
  await flushPanel();
  expect(pending).toHaveLength(5);
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · 主机四");
  await settleLive(pending[4]!, liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_5", hostLabel: "主机五" }] } }));
  expect(sublineTextOf(renderer, "R1")).toBe("执行中 · 主机五");
  expect(harness.rpcCalls.filter(call => call.name === requirementLiveRpc.name)).toHaveLength(5);
  await unmountStructure(renderer);
});

test("R187 r2 视图为空或隐藏时不发 live 请求；首次读取占位/空清单/隐藏视图零调用，恢复可见后才读取一次", async () => {
  const R1 = item({ id: "R1", title: "恢复可见执行项", status: "in_progress", assignees: [liveUuid], revision: 1, updatedAt: 10 });
  const companion = item({ id: "R2", title: "同会话第二有效项", status: "pending", revision: 1, updatedAt: 10 });
  // 1) 快照未到达且无 seed：正在读取需求占位，不请求 live。
  harness.rpcImpls[requirementLiveRpc.name] = async () => liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_home", hostLabel: "家-pc" }] } });
  const loading = await renderStructure(h(RequirementPanel, panelProps({ seed: null })));
  await flushPanel();
  expect(textsOf(loading.toJSON())).toContain("正在读取需求…");
  expect(harness.rpcCalls).toEqual([]);
  await unmountStructure(loading);

  // 2) 可见但空清单（HIDDEN_VIEW/visible:false）：暂无需求，不请求 live。
  resetHarness();
  harness.rpcImpls[requirementLiveRpc.name] = async () => liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_home", hostLabel: "家-pc" }] } });
  setAgentView("agent-a", HIDDEN_VIEW);
  const empty = await renderStructure(h(RequirementPanel, panelProps({ seed: HIDDEN_VIEW })));
  await flushPanel();
  expect(textsOf(empty.toJSON())).toContain("暂无需求");
  expect(harness.rpcCalls).toEqual([]);
  await unmountStructure(empty);

  // 3) 明确隐藏视图（visible:false 但带条目/非空内容，防御直接用 HIDDEN_VIEW 以外形状）：同样不请求。
  resetHarness();
  harness.rpcImpls[requirementLiveRpc.name] = async () => liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_home", hostLabel: "家-pc" }] } });
  const hiddenView = { ...viewOf([R1, companion], 900), visible: false };
  setAgentView("agent-a", hiddenView);
  const hidden = await renderStructure(h(RequirementPanel, panelProps({ seed: hiddenView })));
  await flushPanel();
  expect(harness.rpcCalls).toEqual([]);
  await unmountStructure(hidden);

  // 4) 从隐藏恢复为可见：才首次发一次 live，并展示运行中。
  resetHarness();
  harness.rpcImpls[requirementLiveRpc.name] = async () => liveFactsOf({ runningAssignees: { R1: [{ agentId: liveUuid, hostId: "srv_home", hostLabel: "家-pc" }] } });
  setAgentView("agent-a", HIDDEN_VIEW);
  const revived = await renderStructure(h(RequirementPanel, panelProps({ seed: HIDDEN_VIEW })));
  await flushPanel();
  expect(harness.rpcCalls).toEqual([]);
  const visible = viewOf([R1, companion], 901);
  setAgentView("agent-a", visible);
  await refresh(revived, h(RequirementPanel, panelProps({ seed: visible })));
  await flushPanel();
  expect(harness.rpcCalls).toEqual([{ name: requirementLiveRpc.name, input: { agentId: "agent-a" } }]);
  expect(sublineTextOf(revived, "R1")).toBe("执行中 · 家-pc");
  await unmountStructure(revived);
});

test("R174 扁平列表面板：多个已并入子项只汇总到主条目展开行「已合并：R172、R173」；底部可见已关闭数 == 清理按钮数字 == done + 非 merged cancelled", async () => {
  const view = viewOf([
    item({ id: "R171", title: "主任务", status: "pending" }),
    item({ id: "R173", title: "旧子项乙", status: "cancelled", mergedInto: "R171", detail: "乙原文不外露" }),
    item({ id: "R172", title: "旧子项甲", status: "cancelled", mergedInto: "R171", detail: "甲原文不外露" }),
    item({ id: "R174", title: "独立已完成", status: "done" }),
    item({ id: "R175", title: "独立已取消", status: "cancelled" }),
  ]);
  setAgentView("agent-a", view);
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  const tree = renderer.toJSON();
  assertCleanStructure(tree);
  assertNoNestedButtons(tree);
  // 只绘制主任务与独立关闭项；关闭区没有 merged 子项行。
  const rowLabels = renderer.root.findAll((n: any) => n.props?.accessibilityRole === "button" && /^R\d+ /.test(String(n.props?.accessibilityLabel ?? ""))).map((r: any) => String(r.props.accessibilityLabel));
  expect(rowLabels.map((label) => label.split(" ")[0])).toEqual(["R171", "R174", "R175"]);
  expect(findRowFrame(tree, "R172")).toBeNull();
  expect(findRowFrame(tree, "R173")).toBeNull();
  expect(textsOf(tree).some((text) => text.includes("旧子项") || text.includes("原文不外露"))).toBe(false);
  // 清理按钮数字与底部可见关闭行数一致：done R174 + 非 merged cancelled R175 = 2；merged 两条不计数。
  const closedRows = renderer.root.findAll((n: any) => n.props?.accessibilityRole === "button" && /^R\d+ /.test(String(n.props?.accessibilityLabel ?? "")) && /已完成|已取消/.test(String(n.props?.accessibilityLabel)));
  expect(closedRows).toHaveLength(2);
  expect(view.summary).toMatchObject({ done: 1, cancelled: 1, merged: 2 });
  const clearBar = renderer.root.findByProps({ accessibilityLabel: "清理已完成和已取消的需求" });
  const clearTexts = clearBar.findAll((n: any) => n.type === "Text").map((n: any) => String(n.props.children));
  expect(clearTexts).toEqual(["清理已完成和已取消", "2"]);
  // 折叠态不显示汇总行（只在展开主行后出现）。
  expect(textsOf(tree).some((text) => text.startsWith("已合并："))).toBe(false);
  await act(async () => { rowById(renderer, "R171").props.onPress(); });
  const expandedTree = renderer.toJSON();
  const mainFrame = findRowFrame(expandedTree, "R171");
  const mainTexts = textsOf(mainFrame);
  expect(mainTexts).toContain("已合并：R172、R173");
  expect(mainTexts.filter((text) => text.startsWith("已合并："))).toHaveLength(1);
  // 汇总行位于展开块内、普通文本、非按钮；展开主行仍只有原有两个关单按钮，无确认卡片按钮、无子项原文。
  const mergedLine = jsonFind(mainFrame, (node) => node.type === "Text" && textsOf(node).join("") === "已合并：R172、R173");
  expect(mergedLine.props.accessibilityRole).toBeUndefined();
  expect(mainTexts.some((text) => text.includes("乙原文不外露") || text.includes("甲原文不外露") || text.startsWith("原要求："))).toBe(false);
  const buttonsInsideMain = renderer.root.findAll((n: any) => n.props?.accessibilityRole === "button").map((b: any) => String(b.props?.accessibilityLabel ?? "")).filter((label) => /R171$/.test(label));
  expect(buttonsInsideMain).toEqual(["标记完成 R171", "取消需求 R171"]);
  expect(buttonsInsideMain.some((label) => /确认|卡片/.test(label))).toBe(false);
  // 展开独立项（无挂靠子项）不会凭空出现「已合并」行。
  await act(async () => { rowById(renderer, "R174").props.onPress(); });
  expect(textsOf(findRowFrame(renderer.toJSON(), "R174")).some((text) => text.startsWith("已合并："))).toBe(false);
  assertNoNestedButtons(renderer.toJSON());
  await unmountStructure(renderer);
});

// R174 binding trace: superseded legacy title kept for REQUIREMENTS audit linkage:
//   panel（派单169 追加一；派单176 R71 精简）：折叠列表只列标题不显示批次/已并入，展开详情可见原要求、批次/已并入历史标签、完成标准与历史备注，同批不改变剩余工作量排序
//   panel（派单176 R71 精简；原派单171 R69 修订）：已关闭/已并入折叠只剩标题，批次/已并入历史标签只在展开详情按需显示，仍无大小/还差且已结束无关单按钮
