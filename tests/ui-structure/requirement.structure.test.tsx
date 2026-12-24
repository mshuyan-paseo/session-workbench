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
import { act } from "react-test-renderer";
import { createElement as h } from "react";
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
import { METADATA_KEY, requirementRpc, type RequirementItem, type RequirementView } from "../../shared/contracts";
import { HIDDEN_VIEW, requirementSessionState, summarizeRequirements } from "../../shared/requirements";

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
const viewOf = (items: RequirementItem[]): RequirementView => {
  const summary = summarizeRequirements(items);
  return requirementRpc.output.parse({
    visible: items.length > 0,
    sessionState: requirementSessionState(summary),
    items, summary, updatedAt: 1,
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

/** R71 折叠行唯一合法形态：文本只有标题、标题列恰好 1 个子节点且类型为 Text、无任何包裹式元信息容器。 */
function expectTitleOnlyRow(tree: any, id: string, title: string) {
  const frame = findRowFrame(tree, id);
  expect(frame).toBeTruthy();
  expect(textsOf(frame)).toEqual([title]);
  const column = titleColumnNode(tree, id);
  expect(column).toBeTruthy();
  expect(column.children).toHaveLength(1);
  expect(column.children[0].type).toBe("Text");
  expect(textsOf(column.children[0])).toEqual([title]);
  expect(findMetaViews(frame)).toHaveLength(0);
}

// ---------------------------------------------------------------------------
// 胶囊显示/隐藏
// ---------------------------------------------------------------------------

test("胶囊：无快照/0 条隐藏；>0 展示进度；全完成与全取消各有口径", async () => {
  const Pill = pillComponent();
  const renderer = await renderStructure(h(Pill, pillProps()));
  expect(renderer.toJSON()).toBeNull(); // 快照未到达：完全隐藏
  assertCleanStructure(renderer.toJSON());

  setAgentView("agent-a", viewOf([]));
  await refresh(renderer, h(Pill, pillProps()));
  expect(renderer.toJSON()).toBeNull(); // 0 条隐藏

  setAgentView("agent-a", viewOf([item(), item({ id: "R2", status: "done" })]));
  await refresh(renderer, h(Pill, pillProps()));
  let tree = renderer.toJSON() as JsonNode;
  assertCleanStructure(tree);
  expect(tree.type).toBe("ComposerPill");
  expect(tree.props).toMatchObject({ icon: "ClipboardList", title: "需求清单", label: "需求 · 1/2" });

  setAgentView("agent-a", viewOf([item({ status: "done" }), item({ id: "R2", status: "done" })]));
  await refresh(renderer, h(Pill, pillProps()));
  tree = renderer.toJSON() as JsonNode;
  expect(tree.props.label).toBe("需求 · 已完成 2/2");

  setAgentView("agent-a", viewOf([item({ status: "cancelled" })]));
  await refresh(renderer, h(Pill, pillProps()));
  tree = renderer.toJSON() as JsonNode;
  expect(tree.props.label).toBe("需求 · 已取消");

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
  // 挂载零 RPC：视图由官方 useAgent 供给，不再挂载 refresh。
  expect(harness.rpcCalls).toHaveLength(0);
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

test("panel：点击清理——清理中禁用防重入；有剩余项原地展示；清理到 0 关闭面板", async () => {
  const view = viewOf([item(), item({ id: "R2", status: "done" })]);
  setAgentView("agent-a", view);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const remaining = viewOf([item()]);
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
  expect(closed).toBe(0); // 仍有未完成项：不关闭
  expect(harness.rpcCalls.some((c) => c.input?.action === "clear_closed")).toBe(true);
  await unmountStructure(renderer);

  // 清理到 0：返回隐藏视图 → close()。
  setAgentView("agent-a", viewOf([item({ status: "done" })]));
  harness.rpcImpls[requirementRpc.name] = async (input: any) => {
    if (input?.action === "clear_closed") setAgentSnapshot("agent-a", {});
    return HIDDEN_VIEW;
  };
  let closedAll = 0;
  const all = await renderStructure(h(RequirementPanel, panelProps({
    seed: viewOf([item({ status: "done" })]), close: () => { closedAll += 1; },
  })));
  await act(async () => { all.root.findAll((n) => (n.type as string) === "Pressable")[0]!.props.onPress(); });
  expect(closedAll).toBe(1);
  await unmountStructure(all);
});

test("panel：清理失败——脱敏错误展示、不关闭面板、可重试", async () => {
  const view = viewOf([item({ status: "done" })]);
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
  setAgentView("agent-a", viewOf([item({ title: "会话A需求" })]));
  const renderer = await renderStructure(h(Pill, pillProps()));
  expect((renderer.toJSON() as JsonNode).props.label).toBe("需求 · 0/1");
  // 新会话无快照：立即隐藏（不残留 A 的视图）。
  await act(async () => { renderer.update(h(Pill, pillProps({ agentId: "agent-b" }))); });
  expect(renderer.toJSON()).toBeNull();
  // 新会话快照到达：展示 B 自己的需求。
  setAgentView("agent-b", viewOf([item({ title: "会话B需求" }), item({ id: "R2", status: "done" })]));
  await refresh(renderer, h(Pill, pillProps({ agentId: "agent-b" })));
  expect((renderer.toJSON() as JsonNode).props.label).toBe("需求 · 1/2");
  // 切回 A：按 A 的快照渲染（各会话状态独立，原生键控）。
  await refresh(renderer, h(Pill, pillProps({ agentId: "agent-a" })));
  expect((renderer.toJSON() as JsonNode).props.label).toBe("需求 · 0/1");
  await unmountStructure(renderer);
});

test("跨会话：面板切换 agentId 按新会话快照渲染；无快照无种子显示读取中", async () => {
  const viewA = viewOf([item({ title: "会话A需求" })]);
  setAgentView("agent-a", viewA);
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: viewA })));
  expect(textsOf(renderer.toJSON())).toContain("会话A需求");
  const viewB = viewOf([item({ id: "R9", title: "会话B需求" })]);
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
  const view = viewOf([item({ title: "种子需求" })]);
  // 无快照 + 有种子：面板直接展示种子（读取中不闪烁）。
  const renderer = await renderStructure(h(RequirementPanel, panelProps({ seed: view })));
  expect(textsOf(renderer.toJSON())).toContain("种子需求");
  // 宿主水合快照（模拟守护进程重启后重新加载）：权威视图接管。
  setAgentView("agent-a", viewOf([item({ title: "水合后需求" })]));
  await refresh(renderer, h(RequirementPanel, panelProps({ seed: view })));
  expect(textsOf(renderer.toJSON())).toContain("水合后需求");
  expect(textsOf(renderer.toJSON())).not.toContain("种子需求");
  await unmountStructure(renderer);

  // 胶囊无快照时隐藏，水合后恢复——绝不因重启永久消失。
  const Pill = pillComponent();
  const pillRenderer = await renderStructure(h(Pill, pillProps({ agentId: "agent-restart" })));
  expect(pillRenderer.toJSON()).toBeNull();
  setAgentView("agent-restart", viewOf([item({ title: "重启后需求" })]));
  await refresh(pillRenderer, h(Pill, pillProps({ agentId: "agent-restart" })));
  expect((pillRenderer.toJSON() as JsonNode).props.label).toBe("需求 · 0/1");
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
  const title = renderer.root.findAll((n) => (n.type as string) === "Text" && n.props.children === "待确认");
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
  const view = viewOf([item({ id: "R1", title: "甲", latestNote: "进展" })]);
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
  const view = viewOf([item({ id: "R1", title: "甲", latestNote: "进展" })]);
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
  const view = viewOf([item({ id: "R1", title: "甲" })]);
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
    expect(expandedR1).toEqual(["续跑重构", "等待 R3 的依据：接口 POST /agents/turn", "暂无进展备注", "标记完成", "取消需求"]);
    expect(titleColumnNode(expandedR1Tree, "R1").children).toHaveLength(1);
    expect(textsOf(expandedR1Tree).join(" | ")).not.toContain("改同一处代码：shared/requirements.ts"); // 仅展开项显示自己的依据
    expect(expandedR1).not.toContain("大");
    expect(expandedR1.some((text) => text.startsWith("还差：") || text.includes("重写状态机"))).toBe(false);
    expect(expandedR1).not.toContain("等待 R3"); // 不再画纯「等待 Rx」标签
    expectTitleOnlyRow(expandedR1Tree, "R6", titleOf("R6"));
    // 展开另一条被阻塞项 R6：只显示自己的依据。
    await act(async () => { rowById(renderer, "R6").props.onPress(); });
    const expandedR6Tree = renderer.toJSON();
    const expandedR6 = textsOf(findRowFrame(expandedR6Tree, "R6"));
    expect(expandedR6).toEqual(["需求排序", "等待 R3 的依据：改同一处代码：shared/requirements.ts", "暂无进展备注", "标记完成", "取消需求"]);
    expect(textsOf(expandedR6Tree).join(" | ")).not.toContain("接口 POST /agents/turn");
    expect(expandedR6).not.toContain("小");
    expect(expandedR6.some((text) => text.startsWith("还差：") || text.includes("等侧边栏接口"))).toBe(false);
    // 未阻塞项展开不出现任何依据行；doneWhen 仍在面板展开可见（提示词索引已不输出），大小/还差仍不显示。
    await act(async () => { rowById(renderer, "R2").props.onPress(); });
    const expandedR2Tree = renderer.toJSON();
    const expandedR2 = textsOf(findRowFrame(expandedR2Tree, "R2"));
    expect(expandedR2).toEqual(["多选卡片发版", "完成标准：v0.3.2 实测通过", "暂无进展备注", "标记完成", "取消需求"]);
    expect(expandedR2).not.toContain("依据：");
    expect(expandedR2).not.toContain("小");
    expect(expandedR2.some((text) => text.startsWith("还差：") || text.includes("只差发版与实测"))).toBe(false);
    expect(textsOf(expandedR2Tree).filter((text) => text === "小" || text === "中" || text === "大")).toEqual([]);
    assertNoNestedButtons(expandedR2Tree);
    await unmountStructure(renderer);
  }
});

// ---------------------------------------------------------------------------
// 派单169 追加一（合并与编批）：批次标签、已并入 Rx 收在已关闭区、可展开看原要求；同批不改变排序
// ---------------------------------------------------------------------------

test("panel（派单169 追加一；派单176 R71 精简）：折叠列表只列标题不显示批次/已并入，展开详情可见原要求、批次/已并入历史标签、完成标准与历史备注，同批不改变剩余工作量排序", async () => {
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
    // 排序：可推进 R1(小,进行中) → R3(中) → R4(旧数据按默认 medium 排序) → 等用户 R6 → 已结束 done R5 → 已并入 R2 沉底；
    // 同批 batch 不把任何大项提前，也不把已并入项混进可推进区。
    const rows = renderer.root.findAll((n) => n.props?.accessibilityRole === "button" && /^R\d /.test(String(n.props.accessibilityLabel)));
    expect(rows.map((r) => String(r.props.accessibilityLabel).split(" ")[0])).toEqual(["R1", "R3", "R4", "R6", "R5", "R2"]);
    const labels = rows.map((r) => String(r.props.accessibilityLabel));
    expect(labels).toContain("R2 卡片样式：与宿主主题一致，已并入 R1");
    expect(labels).not.toContain("R2 卡片样式：与宿主主题一致，已取消");
    expect(labels).toContain("R1 多选卡片：多选与提交，进行中");
    // R71 折叠态：即使同批带 batch、已并入带 mergedInto、显式填了 size/remaining，列表每行也只列 [状态图标 + 标题]。
    for (const id of ["R1", "R3", "R4", "R6", "R5", "R2"]) expectTitleOnlyRow(tree, id, titleOf(id));
    const collapsed = textsOf(tree);
    const joined = collapsed.join(" | ");
    expect(findMetaViews(tree)).toHaveLength(0);
    expect(collapsed.filter((text) => text === "小" || text === "中" || text === "大")).toEqual([]);
    for (const noise of ["批次：", "已并入 R1", "还差", "只差发版与实测", "接入合并校验与面板标签", "样式回归", "被并入原文B", "浅深主题可读性达标", "被并入历史SH", "原要求：", "完成标准"]) {
      expect(joined).not.toContain(noise);
    }
    // R6 标题本身含「等用户确认验收」：用文本前缀锁定纯「还差：等用户确认」/「等待 Rx」等旧元信息不会混进列表。
    expect(collapsed.some((text) => text.startsWith("还差：") || text.startsWith("等待 R"))).toBe(false);
    // 展开已并入项 R2：原要求正文（保留原文）、批次/已并入历史标签、判据与历史备注全部移入展开详情；已结束不渲染关单按钮。
    await act(async () => { rowById(renderer, "R2").props.onPress(); });
    const mergedTree = renderer.toJSON();
    const mergedFrame = findRowFrame(mergedTree, "R2");
    const expandedR2 = textsOf(mergedFrame);
    expect(expandedR2).toEqual([
      "卡片样式：与宿主主题一致",
      "原要求：被并入原文B：浅深主题、滚动条、选择态全部保留",
      "批次：v0.3.3",
      "已并入 R1",
      "完成标准：浅深主题可读性达标",
      "被并入历史SH",
    ]);
    // 展开详情里的历史标签沿用克制的主题语义色（批次 accent / 已并入 statusWarning），并且只在展开后出现。
    expect(findMetaViews(mergedFrame).map((meta) => textsOf(meta))).toEqual([["批次：v0.3.3", "已并入 R1"]]);
    expect(expandedR2).not.toContain("小");
    expect(expandedR2.some((text) => text.startsWith("还差：") || text.includes("样式回归"))).toBe(false);
    expect(expandedR2).not.toContain("标记完成");
    expect(expandedR2).not.toContain("取消需求");
    expect(titleColumnNode(mergedTree, "R2").children).toHaveLength(1);
    assertNoNestedButtons(mergedTree);
    expect(textsOf(mergedTree).filter((text) => text === "小" || text === "中" || text === "大")).toEqual([]);
    // 展开普通目标项 R1：不出现「原要求：」；自己的批次标签移入详情，仍有完成标准/最新备注/关单按钮，仍无大小/还差。
    await act(async () => { rowById(renderer, "R1").props.onPress(); });
    const targetTree = renderer.toJSON();
    const targetFrame = findRowFrame(targetTree, "R1");
    const targetExpanded = textsOf(targetFrame);
    expect(targetExpanded).toEqual([
      "多选卡片：多选与提交",
      "批次：v0.3.3",
      "完成标准：v0.3.3 实测通过",
      "正在收尾",
      "标记完成",
      "取消需求",
    ]);
    expect(findMetaViews(targetFrame).map((meta) => textsOf(meta))).toEqual([["批次：v0.3.3"]]);
    const targetButtons = renderer.root.findAll((n) => n.props?.accessibilityRole === "button" && /^(?:标记完成|取消需求) R1$/.test(String(n.props.accessibilityLabel)));
    expect(targetButtons.map((b) => b.props.accessibilityLabel)).toEqual(["标记完成 R1", "取消需求 R1"]);
    expect(targetExpanded).not.toContain("原要求：");
    expect(targetExpanded).not.toContain("小");
    expect(targetExpanded.some((text) => text.startsWith("还差：") || text.includes("只差发版与实测"))).toBe(false);
    expectTitleOnlyRow(targetTree, "R2", titleOf("R2"));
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
    expect(all).toEqual(["显式小且还差", "旧数据待办", "只填还差不补徽标", "显式中等且还差", "仅被阻塞的旧数据", "旧数据待确认", "显式大且剩余纯空白"]);
    expect(all.filter((text) => text === "小" || text === "中" || text === "大")).toEqual([]);
    expect(all.some((text) => text.startsWith("还差：") || text.includes("未填写"))).toBe(false);
    expect(all.some((text) => text.includes("等待 ") || text.includes("依据：") || text.startsWith("批次：") || text.startsWith("已并入 "))).toBe(false);
    // 逐条点击展开：备注与关单按钮照常按需出现；展开态同样不出现任何大小徽标、还差或纯等待标签。
    const cases = [
      { id: "R2", expected: ["显式小且还差", "暂无进展备注", "标记完成", "取消需求"], hidden: ["小"] },
      { id: "R3", expected: ["只填还差不补徽标", "暂无进展备注", "标记完成", "取消需求"], hidden: ["中"] },
      { id: "R4", expected: ["显式中等且还差", "暂无进展备注", "标记完成", "取消需求"], hidden: ["中"] },
      { id: "R5", expected: ["显式大且剩余纯空白", "暂无进展备注", "标记完成", "取消需求"], hidden: ["大"] },
      { id: "R6", expected: ["仅被阻塞的旧数据", "等待 R1 的依据：接口 onTurnAfter 的等待事实", "暂无进展备注", "标记完成", "取消需求"], hidden: ["中", "等待 R1"] },
      { id: "R1", expected: ["旧数据待办", "暂无进展备注", "标记完成", "取消需求"], hidden: ["中"] },
    ];
    for (const { id, expected, hidden } of cases) {
      await act(async () => { rowById(renderer, id).props.onPress(); });
      const expandedTree = renderer.toJSON();
      const rowTexts = textsOf(findRowFrame(expandedTree, id));
      expect(rowTexts).toEqual(expected);
      expect(titleColumnNode(expandedTree, id).children).toHaveLength(1);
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

test("panel（派单176 R71 精简；原派单171 R69 修订）：已关闭/已并入折叠只剩标题，批次/已并入历史标签只在展开详情按需显示，仍无大小/还差且已结束无关单按钮", async () => {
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
    // R71 折叠态：开放显式项、done/cancelled 显式残留、带批次/已并入的行一律只剩 [状态图标 + 标题]，无任何标签/徽标/还差。
    for (const id of ["R1", "R2", "R3", "R4", "R5", "R6"]) expectTitleOnlyRow(tree, id, titleOf(id));
    expect(findMetaViews(tree)).toHaveLength(0);
    const all = textsOf(tree);
    expect(all.filter((text) => text === "小" || text === "中" || text === "大")).toEqual([]);
    expect(all.some((text) => text.startsWith("还差：") || text.includes("未填写") || text.includes("旧剩余") || text.includes("并入后的剩余描述"))).toBe(false);
    expect(all.some((text) => text.startsWith("批次：") || text.startsWith("已并入 ") || text.includes("等待 "))).toBe(false);
    // 无障碍标签保留编号、标题与状态文案（已并入项仍以「已并入 R1」为状态文案）。
    const labels = renderer.root.findAll((n) => n.props?.accessibilityRole === "button" && /^R\d /.test(String(n.props.accessibilityLabel))).map((r) => String(r.props.accessibilityLabel));
    expect(labels).toContain("R3 已并入来源，已并入 R1");
    expect(labels).not.toContain("R3 已并入来源，已取消");
    expect(labels).toContain("R2 已完成保留批次，已完成");
    expect(labels).toContain("R6 已取消保留批次，已取消");
    expect(labels).toContain("R1 仍开放的目标，进行中");
    // 展开已并入 R3：原要求、批次/已并入历史标签、完成标准、历史备注全部可见；无大小/还差/关单按钮。
    await act(async () => { rowById(renderer, "R3").props.onPress(); });
    const mergedTree = renderer.toJSON();
    const mergedFrame = findRowFrame(mergedTree, "R3");
    const mergedRow = textsOf(mergedFrame);
    expect(mergedRow).toEqual(["已并入来源", "原要求：被并入原文正文", "批次：v0.3.4", "已并入 R1", "完成标准：主题可读性达标", "并入历史备注"]);
    expect(findMetaViews(mergedFrame).map((meta) => textsOf(meta))).toEqual([["批次：v0.3.4", "已并入 R1"]]);
    expect(titleColumnNode(mergedTree, "R3").children).toHaveLength(1);
    expect(mergedRow).not.toContain("小");
    expect(mergedRow.some((text) => text.startsWith("还差：") || text.includes("并入后的剩余描述"))).toBe(false);
    expect(mergedRow).not.toContain("标记完成");
    expect(mergedRow).not.toContain("取消需求");
    expect(textsOf(mergedTree).filter((text) => text === "小" || text === "中" || text === "大")).toEqual([]);
    expectTitleOnlyRow(mergedTree, "R2", titleOf("R2"));
    assertNoNestedButtons(mergedTree);
    // 展开 done + 批次 R2：批次只在展开详情出现，仍隐藏 large 与 remaining，无按钮。
    await act(async () => { rowById(renderer, "R2").props.onPress(); });
    const doneTree = renderer.toJSON();
    const doneRow = textsOf(findRowFrame(doneTree, "R2"));
    expect(doneRow).toEqual(["已完成保留批次", "批次：v0.3.4", "完成标准：验收通过", "暂无进展备注"]);
    expect(findMetaViews(findRowFrame(doneTree, "R2")).map((meta) => textsOf(meta))).toEqual([["批次：v0.3.4"]]);
    expect(doneRow).not.toContain("大");
    expect(doneRow.some((text) => text.startsWith("还差：") || text.includes("完成后旧剩余"))).toBe(false);
    expect(doneRow).not.toContain("标记完成");
    expect(doneRow).not.toContain("取消需求");
    // 展开 cancelled + 批次 R6：批次可见、仍隐藏 large/remaining、无按钮。
    await act(async () => { rowById(renderer, "R6").props.onPress(); });
    const cancelledTree = renderer.toJSON();
    const cancelledRow = textsOf(findRowFrame(cancelledTree, "R6"));
    expect(cancelledRow).toEqual(["已取消保留批次", "批次：v0.3.4", "暂无进展备注"]);
    expect(cancelledRow).not.toContain("大");
    expect(cancelledRow.some((text) => text.startsWith("还差：") || text.includes("取消后旧剩余"))).toBe(false);
    expect(cancelledRow).not.toContain("标记完成");
    expect(cancelledRow).not.toContain("取消需求");
    // 展开无任何历史标签的 done 显式残留 R4：不渲染任何标签容器，仍无徽标/还差/按钮。
    await act(async () => { rowById(renderer, "R4").props.onPress(); });
    const plainClosedTree = renderer.toJSON();
    const plainClosedRow = textsOf(findRowFrame(plainClosedTree, "R4"));
    expect(plainClosedRow).toEqual(["已完成显式残留", "暂无进展备注"]);
    expect(findMetaViews(plainClosedTree)).toHaveLength(0);
    expect(plainClosedRow.some((text) => text.startsWith("还差：") || text.includes("完成后旧剩余二"))).toBe(false);
    // 展开仍开放的显式 small 项 R1：备注与关单按钮保留，仍无小/还差。
    await act(async () => { rowById(renderer, "R1").props.onPress(); });
    const openTree = renderer.toJSON();
    const openRow = textsOf(findRowFrame(openTree, "R1"));
    expect(openRow).toEqual(["仍开放的目标", "暂无进展备注", "标记完成", "取消需求"]);
    expect(findMetaViews(openTree)).toHaveLength(0);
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
  const visible = viewOf([item({ status: "done", title: "已完成待清理" })]);
  setAgentView("agent-a", visible);
  harness.rpcImpls[requirementRpc.name] = async (input: any) => {
    if (input?.action !== "clear_closed") return HIDDEN_VIEW;
    // 宿主广播先到：清理已落盘使视图隐藏；RPC 回执随后失败。
    setAgentSnapshot("agent-a", {});
    throw new Error("需求清单索引无法读取");
  };
  let closed = 0;
  const element = h(RequirementPanel, panelProps({ layout: wide, seed: visible, close: () => { closed += 1; } }));
  const renderer = await renderStructure(element);
  await act(async () => { renderer.root.findAll((n) => (n.type as string) === "Pressable")[0]!.props.onPress(); });
  const texts = textsOf(renderer.toJSON());
  expect(texts).toContain("需求清单索引无法读取");
  expect(texts).toContain("暂无需求");
  expect(closed, "有错误待展示时桌面端不得自动关闭旧弹层").toBe(0);
  expect(renderer.root.findAll((n) => n.props?.accessibilityRole === "alert")).toHaveLength(1);
  await unmountStructure(renderer);
});
