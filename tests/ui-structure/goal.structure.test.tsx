/**
 * G2 runtime structure scenarios — 会话目标胶囊与 GoalPanel（canonical-v3 harness）。
 *
 * react-test-renderer 渲染真实组件树；宿主 SDK / react-native 由 scripts/ui-structure
 * 忠实替身经 vitest alias 提供。覆盖派单 52 §1：胶囊显隐（active 且未归档）、
 * 单行截断摘要、面板全文/状态/Provider/模型/续跑次数、清除二次确认（运行中退出指令由服务端单测锁定）、
 * compact/wide 几何与按钮绝不嵌套按钮的结构卫生。
 * 派单 106-A（R36）：GoalPanel 查看态改官方 <Markdown> 渲染 goal.text，彻底移除面板
 * 「编辑」按钮与原地编辑态（mode 仅 view/confirm-delete）；Command Center GoalEditScreen /
 * GoalEditor / useGoalEditorState（含 SW-1 baseText 防丢草稿）完整保留零回归。
 */
import { act } from "react-test-renderer";
import { createElement as h, Fragment } from "react";
import { Platform } from "react-native";
import { beforeEach, expect, test, vi } from "vitest";

import {
  assertCleanStructure,
  renderStructure,
  unmountStructure,
  type JsonNode,
} from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import contribute from "../../index.client";
import { GoalEditScreen, GoalPanel } from "../../client/goal/goal-panel";
import { createGoalLiveStore } from "../../client/goal/live-runtime";
import {
  formatGoalFullDateTime,
  formatGoalPillWhen,
  goalPillAccessibilityLabel,
  goalPillLabel,
  goalPillRefreshAt,
  goalRuntimeDetailText,
  goalViewFromMetadata,
  nextLocalMidnightAfter,
} from "../../client/goal/goal-view";
import { GOAL_METADATA_KEY, goalControlRpc, goalDocSchema, newGoalDoc, type GoalDoc, type GoalLoop } from "../../shared/goal/contracts";
import { goalControlInputSchema } from "../../shared/goal/contracts";
import { GOAL_STOP_REASON_LABEL } from "../../shared/goal/runtime";

const theme = {
  colors: {
    surface0: "#000", surface1: "#111", surface2: "#222", foreground: "#fff", foregroundMuted: "#aaa",
    accent: "#0af", accentForeground: "#000", border: "#444", statusSuccess: "#0c0", statusWarning: "#fc0", statusDanger: "#f00",
  },
  fontSize: { base: 14, sm: 12 },
} as any;
const wide = { compact: false, platform: "web" } as any;
const compact = { compact: true, platform: "ios" } as any;

const goalDoc = (patch: Partial<GoalDoc> = {}): GoalDoc => ({
  ...newGoalDoc("agent-a", "完成统一会话工作台的全部实测验证", 1),
  revision: 2,
  continuationCount: 2,
  lastActiveProvider: "claude",
  lastActiveModel: "qwen4-max",
  ...patch,
});
/** 旧线上 loop 形状经唯一入口 goalDocSchema 迁移后的新文档（UI 只消费迁移结果） */
const legacyGoalDoc = (legacyLoop: GoalLoop, patch: Partial<GoalDoc> = {}): GoalDoc => goalDocSchema.parse({ ...goalDoc(patch), loop: legacyLoop });

beforeEach(() => {
  resetHarness();
  harness.rpcImpls[goalControlRpc.name] = async () => ({ goal: null });
});

function textsOf(node: JsonNode | Array<JsonNode | string> | string | null, out: string[] = []): string[] {
  if (node == null) return out;
  if (typeof node === "string") { out.push(node); return out; }
  if (Array.isArray(node)) { for (const child of node) textsOf(child, out); return out; }
  for (const child of node.children ?? []) textsOf(child, out);
  return out;
}

function pillComponent(id: string): any {
  const components: Record<string, any> = {};
  const subscribeHandle = Object.assign(() => {}, { ready: Promise.resolve() });
  const client = {
    addComposerPillItem: (def: any) => { components[def.id] = def.Component; return () => {}; },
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
  // 派单 223（R81）：目标胶囊改由同一工厂注册到停下位（session-goal-attention）与末位（session-goal），
  // 任一状态恰好一个位置渲染。旧用例以逻辑胶囊「会话目标」取组件：两槽一起挂载即真实宿主形状。
  if (id === "session-goal") {
    const slots = ["session-goal-attention", "session-goal"].map(key => components[key]).filter(Boolean);
    return function GoalPillAnySlot(props: any) {
      return h(Fragment, null, ...slots.map((Component, index) => h(Component, { ...props, key: index })));
    };
  }
  return components[id];
}

const pillProps = (patch: any = {}) => ({
  agentId: "agent-a", workspaceId: "ws", theme, layout: wide,
  openPopover: () => {}, openScreen: () => {}, host: { id: "h", label: "H" }, ...patch,
});
const panelProps = (patch: any = {}) => ({
  agentId: "agent-a", workspaceId: "ws", theme, layout: wide,
  close: () => {}, openScreen: () => {}, host: { id: "h", label: "H" }, ...patch,
});

const setGoalSnapshot = (agentId: string, doc: GoalDoc | null) => {
  const metadata = doc ? { [GOAL_METADATA_KEY]: doc } : {};
  const snapshot = { id: agentId, ref: { id: agentId }, hostId: "h", metadata, status: "running", backgroundWork: { count: 0 } };
  const index = harness.clientState.agents.findIndex((agent: any) => agent.id === agentId);
  if (index >= 0) harness.clientState.agents[index] = snapshot;
  else harness.clientState.agents.push(snapshot);
};

const pressByLabel = async (renderer: any, label: string) => {
  const node = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === label)[0];
  expect(node, `missing pressable: ${label}`).toBeTruthy();
  await act(async () => { node.props.onPress(); });
};

/** 渲染胶囊并返回 ComposerPill 节点 props（隐藏时 null）。useGoalRuntime 含真实 hook，必须经渲染读取。 */
async function pillNode(Component: any, props: any): Promise<any> {
  const renderer = await renderStructure(h(Component, props));
  const node = renderer.root.findAll((n: any) => n.type === "ComposerPill")[0];
  const result = node ? node.props : null;
  await unmountStructure(renderer);
  return result;
}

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

// ---------------------------------------------------------------------------
// 胶囊显隐与文案
// ---------------------------------------------------------------------------

test("GoalPill 胶囊：无快照/无目标/非 active/已归档一律隐藏；active 只显示完整短状态，摘要/全文在无障碍标签", async () => {
  const Component = pillComponent("session-goal");
  expect(await pillNode(Component, pillProps())).toBeNull(); // 无快照
  setGoalSnapshot("agent-a", null);
  expect(await pillNode(Component, pillProps())).toBeNull(); // 无目标键
  setGoalSnapshot("agent-a", goalDoc({ active: false, status: "completed" }));
  expect(await pillNode(Component, pillProps())).toBeNull();
  setGoalSnapshot("agent-a", goalDoc({ archivedAt: 9 }));
  expect(await pillNode(Component, pillProps())).toBeNull();
  setGoalSnapshot("agent-a", goalDoc({ active: false, status: "deleted" }));
  expect(await pillNode(Component, pillProps())).toBeNull();

  setGoalSnapshot("agent-a", goalDoc());
  const pill = await pillNode(Component, pillProps());
  expect(pill.icon).toBe("Target");
  // R78（派单 207-A）：可见胶囊只显示短状态；ComposerPill.title 收敛为极简短标题
  // （宿主会把 title 渲染为悬停 tooltip，绝不能再放整篇目标/Markdown 原文）。
  const runningRuntime = { state: "running" as const, reason: null, note: null, recheckAt: null, action: "none" as const, cause: null, text: "运行中" };
  expect(pill.label).toBe(goalPillLabel(goalDoc(), runningRuntime));
  expect(pill.label).toBe("运行中");
  expect(pill.title).toBe("会话目标 · 运行中");
  expect(pill.title.length).toBeLessThanOrEqual(24);
  expect(pill.title).not.toContain("完成统一会话工作台的全部实测验证");
  // 长目标不再进入可见胶囊，不可能挤掉状态词。
  const long = goalDoc({ text: "这是一个非常长的目标文本".repeat(10) });
  expect(goalPillLabel(long)).toBe("目标");
  expect(goalPillLabel(long).length).toBeLessThanOrEqual(4);
  expect(goalPillLabel(long).endsWith("…")).toBe(false);
  // 多行/无 runtime 也不把目标内容塞进可见胶囊。
  expect(goalPillLabel(goalDoc({ text: "第一行\n第二行" }))).toBe("目标");
});

test("GoalPill 胶囊：onPress 打开的弹层渲染真实 GoalPanel", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  const Component = pillComponent("session-goal");
  let PopoverContent: any;
  const renderer = await renderStructure(h(Component, pillProps({ openPopover: (Content: any) => { PopoverContent = Content; } })));
  const pill = renderer.root.findAll((n: any) => n.type === "ComposerPill")[0];
  pill.props.onPress();
  await unmountStructure(renderer);
  expect(PopoverContent).toBeTruthy();
  const panel = await renderStructure(h(PopoverContent, panelProps()));
  expect(textsOf(panel.toJSON()).join(" ")).toContain("完成统一会话工作台的全部实测验证");
  await unmountStructure(panel);
});

test("goalViewFromMetadata：损坏/归属不符 fail-closed 隐藏；跨会话键控不串数据", () => {
  expect(goalViewFromMetadata(null, "agent-a")).toBeNull();
  expect(goalViewFromMetadata({}, "agent-a")).toBeNull();
  expect(goalViewFromMetadata({ [GOAL_METADATA_KEY]: { broken: true } }, "agent-a")).toBeNull();
  expect(goalViewFromMetadata({ [GOAL_METADATA_KEY]: goalDoc({ agentId: "agent-other" }) }, "agent-a")).toBeNull();
  expect(goalViewFromMetadata({ [GOAL_METADATA_KEY]: goalDoc() }, "agent-a")!.text).toBe("完成统一会话工作台的全部实测验证");
});

// ---------------------------------------------------------------------------
// GoalPanel 查看态
// ---------------------------------------------------------------------------

test("GoalPanel 查看态：全文/状态/Provider/模型/续跑次数；结构干净无嵌套按钮", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  const tree = renderer.toJSON();
  assertCleanStructure(tree);
  assertNoNestedButtons(tree);
  const texts = textsOf(tree).join(" ");
  expect(texts).toContain("完成统一会话工作台的全部实测验证");
  expect(texts).toContain("状态：进行中");
  expect(texts).toContain("Provider：claude");
  expect(texts).toContain("模型：qwen4-max");
  expect(texts).toContain("已续跑 2 次");
  await unmountStructure(renderer);
});

test("GoalPanel：桌面 R78 卡片宽 432（420–440，maxWidth 72vw）/ compact 全宽，读取中占位不闪烁", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  const wideRenderer = await renderStructure(h(GoalPanel, panelProps()));
  const wideStyle = (wideRenderer.toJSON() as JsonNode).props.style;
  expect(wideStyle.width).toBe(432);
  expect(wideStyle.maxWidth).toBe("72vw");
  await unmountStructure(wideRenderer);
  const compactRenderer = await renderStructure(h(GoalPanel, panelProps({ layout: compact })));
  const compactStyle = (compactRenderer.toJSON() as JsonNode).props.style;
  expect(compactStyle.width).toBe("100%");
  expect(compactStyle.maxWidth).toBe("100%");
  await unmountStructure(compactRenderer);
  // 快照未到达：读取中占位。
  harness.clientState.agents = [];
  const loading = await renderStructure(h(GoalPanel, panelProps()));
  expect(textsOf(loading.toJSON()).join(" ")).toContain("正在读取会话目标");
  await unmountStructure(loading);
});

// ---------------------------------------------------------------------------
// GoalPanel 官方 Markdown 渲染（派单 106-A：面板编辑彻底移除，只读查看）
// ---------------------------------------------------------------------------

test("派单106-A + R214：GoalPanel 查看态经官方 Markdown 渲染 goal.text，保留编辑入口但查看态零输入框/零保存按钮/零开关", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  const tree = renderer.toJSON();
  assertCleanStructure(tree);
  assertNoNestedButtons(tree);
  const flat = flattenTree(tree);
  // 官方 Markdown 节点位于 ScrollView 之内，children 为逐字 goal.text（排版由宿主渲染）。
  const scrollIndex = flat.findIndex((n) => n.type === "ScrollView");
  expect(scrollIndex).toBeGreaterThan(0);
  const md = flat.find((n) => n.type === "Markdown");
  expect(md, "GoalPanel 必须经官方 Markdown 渲染 goal.text").toBeTruthy();
  expect(textsOf(md!).join("")).toBe("完成统一会话工作台的全部实测验证");
  expect(flat.indexOf(md!)).toBeGreaterThan(scrollIndex);
  // 查看态不是编辑态：无 TextInput、无保存按钮、无开关；R214 重新提供「编辑」入口（点击后才进入双字段编辑）。
  expect(renderer.root.findAll((n: any) => (n.type as string) === "TextInput").length).toBe(0);
  expect(flat.some((n) => n.props?.accessibilityLabel === "编辑会话目标")).toBe(true);
  expect(flat.some((n) => n.props?.accessibilityLabel === "保存会话目标")).toBe(false);
  expect(flat.some((n) => n.props?.accessibilityRole === "switch")).toBe(false);
  // 顶部查看态：暂停/继续 + 编辑 + 清除（harness 快照 running → 暂停）；仍无冗余「完成」。
  const buttons = flat.filter((n) => n.type === "Pressable" && n.props?.accessibilityRole === "button");
  expect(buttons.map((n) => n.props.accessibilityLabel)).toEqual(["暂停目标模式", "编辑会话目标", "清除会话目标"]);
  expect(flat.some((n) => n.props?.accessibilityLabel === "标记目标已完成")).toBe(false);
  await unmountStructure(renderer);
});

test("派单106-A：含 ###/- /** 的 Markdown 目标原样传入官方 Markdown（块级排版由宿主渲染）", async () => {
  const markdownText = "### 核心目标\n- 完成导出功能实测\n- **修复登录**问题复现\n\n关键约束：不丢用户草稿";
  setGoalSnapshot("agent-a", goalDoc({ text: markdownText }));
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  const flat = flattenTree(renderer.toJSON());
  const md = flat.find((n) => n.type === "Markdown");
  expect(md, "Markdown 目标必须经官方 Markdown 渲染").toBeTruthy();
  expect(textsOf(md!).join("")).toBe(markdownText);
  // 面板自身不做字符串拼接/截断：正文逐字透传。
  expect(textsOf(renderer.toJSON()).join(" ")).toContain("关键约束：不丢用户草稿");
  await unmountStructure(renderer);
});

test("派单106-A：全屏编辑屏关闭通知开关后保存 notify:false；保存失败展示脱敏错误且草稿不丢", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  harness.rpcImpls[goalControlRpc.name] = async (input: any) => {
    if (input?.action === "update" && input.notify === false) return { goal: goalDoc({ text: input.text }) };
    throw new Error("通知发送失败 token=abcdefghijklmnop");
  };
  const renderer = await renderStructure(h(GoalEditScreen, editScreenProps()));
  const toggle = renderer.root.findAll((n: any) => n.props?.accessibilityRole === "switch")[0]!;
  await act(async () => { toggle.props.onPress(); });
  expect(toggle.props.accessibilityState.checked).toBe(false);
  const input = renderer.root.findAll((n: any) => (n.type as string) === "TextInput")[0]!;
  await act(async () => { input.props.onChangeText("关闭通知的目标"); });
  await pressByLabel(renderer, "保存会话目标");
  const call = harness.rpcCalls.find((c) => c.input?.action === "update");
  expect(call?.input.notify).toBe(false);
  // 重新开启通知后保存 → 失败：脱敏错误展示，输入框保留用户草稿不丢。
  await act(async () => { toggle.props.onPress(); });
  await act(async () => { input.props.onChangeText("会失败的目标"); });
  await pressByLabel(renderer, "保存会话目标");
  const texts = textsOf(renderer.toJSON()).join(" ");
  expect(texts).toContain("[REDACTED]");
  expect(texts).not.toContain("abcdefghijklmnop");
  expect(renderer.root.findAll((n: any) => (n.type as string) === "TextInput").length).toBe(1);
  expect(renderer.root.findAll((n: any) => (n.type as string) === "TextInput")[0]!.props.value).toBe("会失败的目标");
  await unmountStructure(renderer);
});

test("派单106-A批注：全屏编辑屏空白/纯空白输入禁用「保存目标」，有效输入恢复可用", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  const renderer = await renderStructure(h(GoalEditScreen, editScreenProps()));
  const input = renderer.root.findAll((n: any) => (n.type as string) === "TextInput")[0]!;
  const saveDisabled = () => renderer.root.findAll((n: any) => n.type === "Pressable" && n.props?.accessibilityLabel === "保存会话目标")[0].props.disabled;
  await act(async () => { input.props.onChangeText(""); });
  expect(saveDisabled()).toBe(true);
  await act(async () => { input.props.onChangeText("   \n  "); });
  expect(saveDisabled()).toBe(true);
  await act(async () => { input.props.onChangeText("有效目标"); });
  expect(saveDisabled()).toBe(false);
  await unmountStructure(renderer);
});

test("派单106-A + R214：面板查看/确认清除双态只读——两种非编辑态零 TextInput/零保存按钮/零通知开关；查看态提供编辑入口、确认清除态仅确认/取消，取消清除零 update RPC", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  const assertNoEditControls = () => {
    expect(renderer.root.findAll((n: any) => (n.type as string) === "TextInput").length).toBe(0);
    const flat = flattenTree(renderer.toJSON());
    expect(flat.some((n) => n.props?.accessibilityLabel === "保存会话目标")).toBe(false);
    expect(flat.some((n) => n.props?.accessibilityLabel === "取消编辑会话目标")).toBe(false);
    expect(flat.some((n) => n.props?.accessibilityRole === "switch")).toBe(false);
    expect(flat.some((n) => n.type === "Markdown")).toBe(true);
    return flat;
  };
  let flat = assertNoEditControls(); // 查看态
  expect(flat.some((n) => n.props?.accessibilityLabel === "编辑会话目标")).toBe(true);
  await pressByLabel(renderer, "清除会话目标");
  flat = assertNoEditControls(); // 确认清除态
  expect(flat.some((n) => n.props?.accessibilityLabel === "编辑会话目标")).toBe(false);
  expect(flat.some((n) => n.props?.accessibilityLabel === "确认清除会话目标")).toBe(true);
  await pressByLabel(renderer, "取消清除");
  flat = assertNoEditControls(); // 回到查看态
  expect(flat.some((n) => n.props?.accessibilityLabel === "编辑会话目标")).toBe(true);
  expect(textsOf(renderer.toJSON()).join(" ")).toContain("完成统一会话工作台的全部实测验证");
  expect(harness.rpcCalls.some((c) => c.input?.action === "update")).toBe(false);
  await unmountStructure(renderer);
});

test("派单79批注：暂停 RPC 失败脱敏报错不崩，面板保持可用", async () => {
  setGoalSnapshot("agent-a", goalDoc()); // harness 快照 status=running → 显示暂停
  harness.rpcImpls[goalControlRpc.name] = async () => { throw new Error("暂停失败 token=abcdefghijklmnop"); };
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  await pressByLabel(renderer, "暂停目标模式");
  const texts = textsOf(renderer.toJSON()).join(" ");
  expect(texts).toContain("[REDACTED]");
  expect(texts).not.toContain("abcdefghijklmnop");
  // 面板不崩：暂停按钮未切换，暂停/清除两正交按钮仍在（派单 106-A：编辑已移除）。
  expect(renderer.root.findAll((n: any) => n.type === "Pressable" && n.props?.accessibilityLabel === "暂停目标模式").length).toBe(1);
  expect(renderer.root.findAll((n: any) => n.type === "Pressable" && n.props?.accessibilityLabel === "清除会话目标").length).toBe(1);
  await unmountStructure(renderer);
});

// ---------------------------------------------------------------------------
// GoalPanel 清除态（批注 2：按钮统一改名「清除」对齐 Codex；RPC action delete 与 status deleted 不变）
// ---------------------------------------------------------------------------

test("GoalPanel 清除：二次确认防误触；确认经 RPC delete 并关闭面板；取消回到查看态", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  let closed = 0;
  harness.rpcImpls[goalControlRpc.name] = async (input: any) => {
    if (input?.action === "delete") {
      setGoalSnapshot("agent-a", goalDoc({ active: false, status: "deleted" }));
      return { goal: goalDoc({ active: false, status: "deleted" }) };
    }
    return { goal: null };
  };
  const renderer = await renderStructure(h(GoalPanel, panelProps({ close: () => { closed += 1; } })));
  await pressByLabel(renderer, "清除会话目标");
  // 第一步只进入确认态，绝不直接清除。
  expect(harness.rpcCalls.filter((c) => c.input?.action === "delete")).toHaveLength(0);
  const texts = textsOf(renderer.toJSON()).join(" ");
  expect(texts).toContain("确认清除");
  expect(texts).toContain("彻底退出目标模式");
  assertNoNestedButtons(renderer.toJSON());
  // 取消回到查看态。
  await pressByLabel(renderer, "取消清除");
  expect(textsOf(renderer.toJSON()).join(" ")).toContain("已续跑 2 次");
  // 再次清除并确认。
  await pressByLabel(renderer, "清除会话目标");
  await pressByLabel(renderer, "确认清除会话目标");
  expect(harness.rpcCalls.some((c) => c.input?.action === "delete")).toBe(true);
  expect(closed).toBe(1);
  await unmountStructure(renderer);
});

test("GoalPanel 清除失败：脱敏错误展示并回到查看态，不关闭面板", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  harness.rpcImpls[goalControlRpc.name] = async () => { throw new Error("宿主暂时不可写 password=hunter2hunter2"); };
  let closed = 0;
  const renderer = await renderStructure(h(GoalPanel, panelProps({ close: () => { closed += 1; } })));
  await pressByLabel(renderer, "清除会话目标");
  await pressByLabel(renderer, "确认清除会话目标");
  const texts = textsOf(renderer.toJSON()).join(" ");
  expect(texts).toContain("[REDACTED]");
  expect(texts).not.toContain("hunter2hunter2");
  expect(closed).toBe(0);
  expect(texts).toContain("已续跑 2 次"); // 回到查看态
  await unmountStructure(renderer);
});

// ---------------------------------------------------------------------------
// 结构卫生与设置屏
// ---------------------------------------------------------------------------

test("GoalPanel 结构卫生：查看/确认清除 × wide/compact 全状态按钮绝不嵌套按钮", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  for (const layout of [wide, compact]) {
    const view = await renderStructure(h(GoalPanel, panelProps({ layout })));
    assertCleanStructure(view.toJSON());
    assertNoNestedButtons(view.toJSON());
    await pressByLabel(view, "清除会话目标");
    assertNoNestedButtons(view.toJSON());
    await pressByLabel(view, "取消清除");
    assertNoNestedButtons(view.toJSON());
    await unmountStructure(view);
  }
});

test("GoalEditScreen：无目标时创建（RPC set 透传默认 notify:true）；保存成功按通知与否准确表述", async () => {
  setGoalSnapshot("agent-a", null);
  harness.rpcImpls[goalControlRpc.name] = async (input: any) => {
    if (input?.action === "set") {
      const doc = goalDoc({ text: input.text, revision: 1 });
      setGoalSnapshot("agent-a", doc);
      return { goal: doc };
    }
    return { goal: null };
  };
  const renderer = await renderStructure(h(GoalEditScreen, { theme, layout: wide, params: { agentId: "agent-a" }, openScreen: () => {}, host: { id: "h", label: "H" } } as any));
  expect(textsOf(renderer.toJSON()).join(" ")).toContain("设置会话目标");
  const input = renderer.root.findAll((n: any) => (n.type as string) === "TextInput")[0]!;
  await act(async () => { input.props.onChangeText("经 Command Center 设置的目标"); });
  await pressByLabel(renderer, "保存会话目标");
  const call = harness.rpcCalls.find((c) => c.input?.action === "set");
  expect(call?.input.text).toBe("经 Command Center 设置的目标");
  expect(call?.input.notify).toBe(true); // 界面默认勾选的通知开关必须透传
  expect(textsOf(renderer.toJSON()).join(" ")).toContain("目标已保存，已通知会话按新目标执行");
  assertNoNestedButtons(renderer.toJSON());
  await unmountStructure(renderer);

  // 关闭通知开关：set 携带 notify:false，文案如实说明未通知。
  setGoalSnapshot("agent-a", null);
  const quiet = await renderStructure(h(GoalEditScreen, { theme, layout: wide, params: { agentId: "agent-a" }, openScreen: () => {}, host: { id: "h", label: "H" } } as any));
  const toggle = quiet.root.findAll((n: any) => n.props?.accessibilityRole === "switch")[0]!;
  await act(async () => { toggle.props.onPress(); });
  const quietInput = quiet.root.findAll((n: any) => (n.type as string) === "TextInput")[0]!;
  await act(async () => { quietInput.props.onChangeText("静默创建的目标"); });
  await pressByLabel(quiet, "保存会话目标");
  const quietCall = harness.rpcCalls.filter((c) => c.input?.action === "set").at(-1);
  expect(quietCall?.input.notify).toBe(false);
  expect(textsOf(quiet.toJSON()).join(" ")).toContain("目标已保存（未发送会话通知）");
  await unmountStructure(quiet);

  const missing = await renderStructure(h(GoalEditScreen, { theme, layout: wide, params: {}, openScreen: () => {}, host: { id: "h", label: "H" } } as any));
  expect(textsOf(missing.toJSON()).join(" ")).toContain("缺少会话参数");
  await unmountStructure(missing);
});

// ---------------------------------------------------------------------------
// REQ-17：执行状态如实显示 / 切会话不残留 / 手动恢复
// ---------------------------------------------------------------------------

test("GoalPill 胶囊文案随实时执行状态变化（派单 143-B）：运行中 / 未运行·原因（对话中不误绿）/ 受阻 / 状态未知", async () => {
  const Component = pillComponent("session-goal");
  // running → 运行中。
  setGoalSnapshot("agent-a", goalDoc());
  expect((await pillNode(Component, pillProps())).label).toContain("运行中");
  // 实时 running 但目标已受阻（上一回合失败）→ 短状态「未运行」，原因只进面板/无障碍，绝不因对话变绿。
  setGoalSnapshot("agent-a", goalDoc({ obstruction: { reason: "turn_failed", since: 1 } }));
  expect((await pillNode(Component, pillProps())).label).toBe("未运行");
  expect((await pillNode(Component, pillProps())).label).not.toContain("运行中");
  // 实时 idle 且已受阻 → 短状态「受阻」，原因只在面板/无障碍。
  harness.clientState.agents[0] = { ...harness.clientState.agents[0], status: "idle" };
  expect((await pillNode(Component, pillProps())).label).toBe("受阻");
  // idle 且上一回合结果无法确认（无 lastTurn 事实）→ 状态未知，不沿用旧结论、不冒充未运行原因。
  setGoalSnapshot("agent-a", goalDoc());
  harness.clientState.agents[0] = { ...harness.clientState.agents[0], status: "idle" };
  expect((await pillNode(Component, pillProps())).label).toBe("状态未知");
  // 旧文档 loop.resuming 只读换算为已发出续跑意图：胶囊用主控定稿状态词「续跑中」，完整运行时说明仍在无障碍标签。
  setGoalSnapshot("agent-a", legacyGoalDoc({ state: "resuming", reason: null, since: Date.now(), attempts: 0, lastTurnId: null }));
  harness.clientState.agents[0] = { ...harness.clientState.agents[0], status: "idle" };
  expect((await pillNode(Component, pillProps())).label).toContain("续跑中");
});

test("GoalPanel 已停/受阻：展示真实原因与恢复提示 + 继续按钮，点击经 RPC resume（REQ-17 / 派单 143-B）", async () => {
  setGoalSnapshot("agent-a", goalDoc({ obstruction: { reason: "user_stopped", since: 1 } }));
  harness.clientState.agents[0] = { ...harness.clientState.agents[0], status: "idle" };
  harness.rpcImpls[goalControlRpc.name] = async (input: any) => {
    if (input?.action === "resume") return { goal: legacyGoalDoc({ state: "resuming", reason: null, since: Date.now(), attempts: 0, lastTurnId: null }) };
    return { goal: null };
  };
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  const texts = textsOf(renderer.toJSON()).join(" ");
  expect(texts).toContain("执行：已停 · 上一回合被中止");
  expect(texts).toContain(GOAL_STOP_REASON_LABEL.user_stopped);
  expect(texts).toContain("点「继续」");
  // 返工 1 §4：面板不再写死「你手动停止了会话」（切号场景下那句话是假的）。
  expect(texts).not.toContain("你手动停止了会话");
  assertNoNestedButtons(renderer.toJSON());
  // 派单 74 契约同步：红色 stalled 的主控按钮统一为「继续」（accessibilityLabel 继续目标模式）。
  await pressByLabel(renderer, "继续目标模式");
  expect(harness.rpcCalls.some(c => c.name === goalControlRpc.name && c.input?.action === "resume" && c.input?.agentId === "agent-a")).toBe(true);
  await unmountStructure(renderer);
});

test("GoalPanel 恢复失败：脱敏错误展示不吞异常（REQ-17 §3.3）", async () => {
  setGoalSnapshot("agent-a", goalDoc({ obstruction: { reason: "turn_failed", since: 1 } }));
  harness.clientState.agents[0] = { ...harness.clientState.agents[0], status: "idle" };
  harness.rpcImpls[goalControlRpc.name] = async () => { throw new Error("恢复失败 token=abcdefghijklmnop"); };
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  await pressByLabel(renderer, "继续目标模式");
  const texts = textsOf(renderer.toJSON()).join(" ");
  expect(texts).toContain("[REDACTED]");
  expect(texts).not.toContain("abcdefghijklmnop");
  await unmountStructure(renderer);
});

test("R89 已停锁存遇外部通知短时运行：胶囊仍「已停」不谎称运行中/未运行，面板如实写会话运行中而目标保持停止", async () => {
  setGoalSnapshot("agent-a", goalDoc({ obstruction: { reason: "user_stopped", since: 1 } }));
  harness.clientState.agents[0] = { ...harness.clientState.agents[0], status: "running", nextTurnPending: true } as any;
  const Component = pillComponent("session-goal");
  const pill = await pillNode(Component, pillProps());
  expect(pill.label).toBe("已停");
  expect(pill.label).not.toContain("运行中");
  expect(pill.label).not.toContain("未运行");
  // 面板：不再显示自相矛盾的“执行：未运行 · 上一回合被中止”，而明确目标仍停。
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  let texts = textsOf(renderer.toJSON()).join(" ");
  expect(texts).toContain("执行：已停 · 上一回合被中止（会话运行中，目标保持停止）");
  expect(texts).not.toContain("执行：未运行");
  expect(texts).toContain("直接发消息即可恢复");
  assertNoNestedButtons(renderer.toJSON());
  await unmountStructure(renderer);
  // 外部通知回合结束回到 idle：仍保持已停，文案回到原短句，不出现虚假绿色。
  harness.clientState.agents[0] = { ...harness.clientState.agents[0], status: "idle", nextTurnPending: undefined } as any;
  expect((await pillNode(Component, pillProps())).label).toBe("已停");
  const rendererIdle = await renderStructure(h(GoalPanel, panelProps()));
  const textsIdle = textsOf(rendererIdle.toJSON()).join(" ");
  expect(textsIdle).toContain("执行：已停 · 上一回合被中止");
  expect(textsIdle).not.toContain("（会话运行中，目标保持停止）");
  await pressByLabel(rendererIdle, "继续目标模式");
  expect(harness.rpcCalls.some(c => c.name === goalControlRpc.name && c.input?.action === "resume" && c.input?.agentId === "agent-a")).toBe(true);
  await unmountStructure(rendererIdle);
});

test("切会话不残留：胶囊与面板严格绑定当前 agentId（REQ-17 §3.4 结构测试）", async () => {
  const Component = pillComponent("session-goal");
  setGoalSnapshot("agent-a", goalDoc({ text: "会话甲的目标全文" }));
  setGoalSnapshot("agent-b", goalDoc({ agentId: "agent-b", text: "会话乙的目标全文" }));
  // 胶囊：两个会话各自仅短状态，不带彼此目标全文；R78 起 title 也只保留会话目标极简短标题，互不串。
  const pillA = await pillNode(Component, pillProps({ agentId: "agent-a" }));
  const pillB = await pillNode(Component, pillProps({ agentId: "agent-b" }));
  expect(pillA.label).toBe("运行中");
  expect(pillB.label).toBe("运行中");
  expect(pillA.title).toBe("会话目标 · 运行中");
  expect(pillB.title).toBe("会话目标 · 运行中");
  expect(pillA.title).not.toContain("会话甲的目标全文");
  expect(pillB.title).not.toContain("会话乙的目标全文");
  expect(pillA.title).not.toContain("会话乙");
  expect(pillB.title).not.toContain("会话甲");
  expect(pillB.label).not.toContain("会话甲");
  // 面板：先渲染甲（进入确认清除态），再渲染乙必须回到乙的查看态，不残留甲的文本/确认态。
  const panelA = await renderStructure(h(GoalPanel, panelProps({ agentId: "agent-a" })));
  await pressByLabel(panelA, "清除会话目标");
  // 派单 106-A：面板任何状态零原地编辑输入框。
  expect(panelA.root.findAll((n: any) => (n.type as string) === "TextInput").length).toBe(0);
  expect(flattenTree(panelA.toJSON()).some((n) => n.props?.accessibilityLabel === "确认清除会话目标")).toBe(true);
  await unmountStructure(panelA);
  const panelB = await renderStructure(h(GoalPanel, panelProps({ agentId: "agent-b" })));
  const textsB = textsOf(panelB.toJSON()).join(" ");
  expect(textsB).toContain("会话乙的目标全文");
  expect(textsB).not.toContain("会话甲的目标全文");
  expect(panelB.root.findAll((n: any) => (n.type as string) === "TextInput").length).toBe(0);
  expect(flattenTree(panelB.toJSON()).some((n) => n.props?.accessibilityLabel === "确认清除会话目标")).toBe(false); // 非确认态
  await unmountStructure(panelB);
});

// ---------------------------------------------------------------------------
// 返工 1 §1/§2：时间窗口自动重评估 / 外部 store 响应式
// ---------------------------------------------------------------------------

test("返工1 §1（143-B/R57第三轮）：旧 loop.resuming 续跑确认窗口到期自动重渲染，从紧凑「续跑中」转为状态未知·点继续（不再冒充 relay_missed 自动重试）", async () => {
  vi.useFakeTimers();
  try {
    const Component = pillComponent("session-goal");
    const since = Date.now();
    setGoalSnapshot("agent-a", legacyGoalDoc({ state: "resuming", reason: null, since, attempts: 0, lastTurnId: null }));
    harness.clientState.agents[0] = { ...harness.clientState.agents[0], status: "idle" };
    const renderer = await renderStructure(h(Component, pillProps()));
    const label = () => renderer.root.findAll((n: any) => n.type === "ComposerPill")[0].props.label;
    expect(label()).toContain("续跑中");
    // 窗口到期前：快照/metadata 不变，仍即将继续。
    await act(async () => { vi.advanceTimersByTime(29_000); });
    expect(label()).toContain("续跑中");
    // 到期时刻：无任何快照/metadata 变化，recheckAt 定时器触发重渲染 → 状态未知、点继续（不重发）。
    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(label()).toBe("状态未知");
    expect(renderer.root.findAll((n: any) => n.type === "ComposerPill")[0].props.title).toBe("会话目标 · 状态未知");
    expect(label()).not.toContain("续跑中");
    await unmountStructure(renderer);
  } finally {
    vi.useRealTimers();
  }
});

test("返工1 §2：store 更新经 useSyncExternalStore 触发重渲染（等待字段补齐即变蓝，不靠 useAgent 碰巧）", async () => {
  const observers: any[] = [];
  const paseo = {
    agents: {
      async list() {
        return {
          entries: [], pageInfo: { hasMore: false },
          subscription: { ready: Promise.resolve({ entries: [] }), subscribe(ob: any) { observers.push(ob); return () => {}; }, release: async () => {} },
        };
      },
    },
  } as any;
  const store = createGoalLiveStore(paseo);
  await store.start();
  setGoalSnapshot("agent-a", goalDoc()); // 无 loop
  harness.clientState.agents[0] = { ...harness.clientState.agents[0], status: "idle", backgroundWork: { count: 0 } };
  const renderer = await renderStructure(h(GoalPanel, panelProps({ store })));
  // 无任何上一回合结果事实 + 空闲 → 状态未知（不沿用记忆旧状态）。
  expect(textsOf(renderer.toJSON()).join(" ")).toContain("执行：状态未知");
  // store 收到 waitingOn=2（快照/metadata 完全不变）→ useSyncExternalStore 通知重渲染 → 等待子任务（蓝）。
  await act(async () => {
    observers[0].update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "agent-a", waitingOn: 2, localWaitingOn: 0, nextTurnPending: false } } });
  });
  expect(textsOf(renderer.toJSON()).join(" ")).toContain("执行：等待子任务");
  await unmountStructure(renderer);
  store.stop();
});

// ---------------------------------------------------------------------------
// REQ-18/REQ-20（派单 91 反向锁定，2026-12-20 用户明确精简）：来源与修订历史仅服务端
// metadata 留痕供审计，目标面板滚动区仅展示 goal.text；胶囊「AI 根据你的消息启动」提示保留
//（下方 GoalPill 胶囊测试原样不动）。
// ---------------------------------------------------------------------------

test("GoalPanel 来源精简（派单91）：origin ai + rationale + history 齐全时滚动区仅展示 goal.text，整个面板绝不渲染来源/理由（REQ-18）", async () => {
  setGoalSnapshot("agent-a", goalDoc({
    origin: "ai",
    rationale: "用户要求持续做到全部验证通过",
    history: [
      { text: "历史目标一", changeNote: "用户新增导出 PDF 要求", source: "user", at: 1 },
      { text: "历史目标二", changeNote: "AI 补充实测验证步骤", source: "ai", at: 2 },
    ],
  }));
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  const tree = renderer.toJSON();
  assertCleanStructure(tree);
  assertNoNestedButtons(tree);
  // 滚动区仅承载目标正文（2026-12-20 用户明确精简，派单 91）。
  const scroll = flattenTree(tree).find((n) => n.type === "ScrollView")!;
  expect(textsOf(scroll).join(" ")).toBe("完成统一会话工作台的全部实测验证");
  // 反向锁定：整个 GoalPanel 绝不包含来源提示、rationale 原文、修订历史、changeNote 或任何历史 entry.text。
  const texts = textsOf(tree).join(" ");
  expect(texts).toContain("完成统一会话工作台的全部实测验证");
  expect(texts).not.toContain("AI 根据你的消息启动");
  expect(texts).not.toContain("用户要求持续做到全部验证通过");
  expect(texts).not.toContain("修订历史");
  expect(texts).not.toContain("用户新增导出 PDF 要求");
  expect(texts).not.toContain("AI 补充实测验证步骤");
  expect(texts).not.toContain("历史目标一");
  expect(texts).not.toContain("历史目标二");
  await unmountStructure(renderer);

  // origin user 与旧文档（无 origin 字段）同样仅展示正文：来源行对所有文档一律不渲染。
  setGoalSnapshot("agent-a", goalDoc({ origin: "user" }));
  const userView = await renderStructure(h(GoalPanel, panelProps()));
  const userTexts = textsOf(userView.toJSON()).join(" ");
  expect(userTexts).toContain("完成统一会话工作台的全部实测验证");
  expect(userTexts).not.toContain("AI 根据你的消息启动");
  await unmountStructure(userView);
  const legacy = goalDoc();
  delete (legacy as any).origin;
  setGoalSnapshot("agent-a", legacy);
  const legacyRenderer = await renderStructure(h(GoalPanel, panelProps()));
  const legacyTexts = textsOf(legacyRenderer.toJSON()).join(" ");
  expect(legacyTexts).toContain("完成统一会话工作台的全部实测验证");
  expect(legacyTexts).not.toContain("AI 根据你的消息启动");
  await unmountStructure(legacyRenderer);
});

test("GoalPill 胶囊（R57/R78）：可见文案状态词优先，title 仅保留极简短标题；AI 来源只留服务端留痕，未经 title 泄露（REQ-18）", async () => {
  const Component = pillComponent("session-goal");
  setGoalSnapshot("agent-a", goalDoc({ origin: "ai", rationale: "用户要求持续执行" }));
  const pill = await pillNode(Component, pillProps());
  expect(pill.label).toBe("运行中");
  expect(pill.title).toBe("会话目标 · 运行中");
  expect(pill.title).not.toContain("AI 根据你的消息启动");
  expect(pill.title).not.toContain("完成统一会话工作台的全部实测验证");
});

test("GoalPanel 修订历史精简（派单91）：多条 history 时面板绝不渲染修订历史/changeNote/历史正文，滚动区仅目标全文（REQ-20）", async () => {
  setGoalSnapshot("agent-a", goalDoc({
    origin: "ai",
    rationale: "用户要求持续执行",
    history: [
      { text: "目标 v1", changeNote: "用户新增导出 PDF 要求", source: "user", at: 1 },
      { text: "目标 v2", changeNote: "AI 补充实测验证步骤", source: "ai", at: 2 },
    ],
  }));
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  const tree = renderer.toJSON();
  assertCleanStructure(tree);
  assertNoNestedButtons(tree);
  // 滚动区仅承载目标正文；修订历史仅服务端 metadata 留痕（最近 20 条供审计），面板零渲染。
  const scroll = flattenTree(tree).find((n) => n.type === "ScrollView")!;
  expect(textsOf(scroll).join(" ")).toBe("完成统一会话工作台的全部实测验证");
  const texts = textsOf(tree).join(" ");
  expect(texts).toContain("完成统一会话工作台的全部实测验证");
  expect(texts).not.toContain("修订历史");
  expect(texts).not.toContain("目标 v1");
  expect(texts).not.toContain("目标 v2");
  expect(texts).not.toContain("用户新增导出 PDF 要求");
  expect(texts).not.toContain("AI 补充实测验证步骤");
  expect(texts).not.toContain("AI 根据你的消息启动");
  expect(texts).not.toContain("用户要求持续执行");
  await unmountStructure(renderer);
});

test("GoalPanel 清除成功但退出发送失败：goal 为空且有错误时展示脱敏提示与关闭按钮，不出现读取占位（R2-G5-04）", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  harness.rpcImpls[goalControlRpc.name] = async (input: any) => {
    if (input?.action === "delete") {
      // 宿主广播先于 RPC 返回：目标已删除（胶囊/面板 goal 置空），退出指令发送失败。
      setGoalSnapshot("agent-a", null);
      throw new Error("目标已删除，但退出指令发送失败：宿主暂时不可用 token=abcdefghijklmnop");
    }
    return { goal: null };
  };
  let closed = 0;
  const renderer = await renderStructure(h(GoalPanel, panelProps({ close: () => { closed += 1; } })));
  await pressByLabel(renderer, "清除会话目标");
  await pressByLabel(renderer, "确认清除会话目标");
  const texts = textsOf(renderer.toJSON()).join(" ");
  expect(texts).toContain("目标已删除，但退出指令发送失败");
  expect(texts).toContain("[REDACTED]");
  expect(texts).not.toContain("abcdefghijklmnop");
  expect(texts).not.toContain("正在读取会话目标");
  assertNoNestedButtons(renderer.toJSON());
  await pressByLabel(renderer, "关闭目标面板");
  expect(closed).toBe(1);
  await unmountStructure(renderer);
});

// ---------------------------------------------------------------------------
// 派单 79：操作栏置顶永不裁切 + 正交按钮精简；派单 106-A：面板编辑彻底移除，
// 顶部仅暂停·继续/清除，正文经官方 Markdown 渲染。
// Codex 源码依据：Paseo 0.22.1 app.asar 中 Codex 目标命令只有 set/pause/resume/clear
// 四个正交操作，没有单独的「完成」命令；「完成」与「清除」（原「删除」）功能重复，面板移除「完成」。
// 服务端 goalControlRpc complete/update 动作与 AI session_goal_complete/session_goal_update 工具保留（协议兼容）。
// ---------------------------------------------------------------------------

/** 文档序扁平化：断言操作按钮在组件树中严格位于 ScrollView 之前。 */
function flattenTree(node: any, out: any[] = []): any[] {
  if (node == null || typeof node === "string") return out;
  if (Array.isArray(node)) { for (const child of node) flattenTree(child, out); return out; }
  out.push(node);
  for (const child of node.children ?? []) flattenTree(child, out);
  return out;
}

const LONG_GOAL_TEXT = "超长目标".repeat(500); // 2000 字

test("派单79 + R214：2000 字超长目标操作栏置顶——暂停/编辑/清除三正交按钮严格位于 ScrollView 之前（派单83：有 goal 根与正文 flex:1/minHeight:0，!goal 根 flexShrink:1 无 flex:1；派单106-A：Markdown 渲染）", async () => {
  setGoalSnapshot("agent-a", goalDoc({ text: LONG_GOAL_TEXT }));
  for (const layout of [wide, compact]) {
    const renderer = await renderStructure(h(GoalPanel, panelProps({ layout })));
    const tree = renderer.toJSON() as JsonNode;
    assertCleanStructure(tree);
    assertNoNestedButtons(tree);
    // 外层容器（派单 83 双态契约）：有 goal（挂载纵向 ScrollView）→ flex:1 + minHeight:0，
    // 对齐 Paseo v0.22.1 官方原始画布弹层契约（popover.tsx:64-67），由宿主明确高度约束绝不塌陷；
    // 无硬编码 maxHeight（宿主 440px / 80% 屏高统一约束）。
    expect(tree.props.style.flex).toBe(1);
    expect(tree.props.style.minHeight).toBe(0);
    expect(tree.props.style.maxHeight).toBeUndefined();
    const flat = flattenTree(tree);
    const scrollIndex = flat.findIndex((n) => n.type === "ScrollView");
    expect(scrollIndex).toBeGreaterThan(0);
    const scroll = flat[scrollIndex];
    // 中间正文区（派单 83）：flex:1 + minHeight:0，弹性滚动器（getScrollStyleSizing flexible=true），
    // 长目标在列表区内滚动而非锁入 intrinsic 无界测高导致 iOS 弹性回弹。
    expect(scroll.props.style.flex).toBe(1);
    expect(scroll.props.style.minHeight).toBe(0);
    expect(scroll.props.style.maxHeight).toBeUndefined();
    // 暂停/编辑/清除三正交按钮在组件树中严格位于 ScrollView 之前（长目标绝不可能把按钮顶出视野）。
    for (const label of ["暂停目标模式", "编辑会话目标", "清除会话目标"]) {
      const idx = flat.findIndex((n) => n.props?.accessibilityLabel === label);
      expect(idx, `缺少按钮：${label}`).toBeGreaterThanOrEqual(0);
      expect(idx, `${label} 必须位于 ScrollView 之前`).toBeLessThan(scrollIndex);
    }
    // 冗余「完成」仍移除（派单 79）；R214 重新开放「编辑」入口（把原始目标锚点/阶段计划编辑带回面板）。
    expect(flat.some((n) => n.props?.accessibilityLabel === "标记目标已完成")).toBe(false);
    expect(flat.some((n) => n.props?.accessibilityLabel === "编辑会话目标")).toBe(true);
    // 官方 Icon：暂停 Pause / 编辑 Pencil / 清除 Trash2；冗余完成 CheckCircle2 不再出现。
    const icons = flat.filter((n) => n.type === "Icon").map((n) => n.props.name);
    for (const name of ["Pause", "Pencil", "Trash2"]) expect(icons).toContain(name);
    expect(icons).not.toContain("CheckCircle2");
    // 派单 106-A：超长目标全文经官方 Markdown 逐字承载于 ScrollView 内。
    const mdNode = flat.find((n) => n.type === "Markdown");
    expect(mdNode, "超长目标必须经官方 Markdown 渲染").toBeTruthy();
    expect(textsOf(mdNode!).join("")).toBe(LONG_GOAL_TEXT);
    // 超长目标全文仍在中间 ScrollView 内。
    expect(textsOf(scroll).join(" ")).toContain(LONG_GOAL_TEXT);
    // 清除二次确认也在顶部操作区（ScrollView 之前），永不被裁切。
    await pressByLabel(renderer, "清除会话目标");
    const confirmFlat = flattenTree(renderer.toJSON());
    const confirmScroll = confirmFlat.findIndex((n) => n.type === "ScrollView");
    expect(confirmScroll).toBeGreaterThan(0);
    for (const label of ["确认清除会话目标", "取消清除"]) {
      const idx = confirmFlat.findIndex((n) => n.props?.accessibilityLabel === label);
      expect(idx, `缺少确认按钮：${label}`).toBeGreaterThanOrEqual(0);
      expect(idx, `${label} 必须位于 ScrollView 之前`).toBeLessThan(confirmScroll);
    }
    assertNoNestedButtons(renderer.toJSON());
    await unmountStructure(renderer);
  }
});

test("派单83：!goal 加载态/错误态根容器 flexShrink:1/minHeight:0 且无 flex:1（静态自动测高绝不 Yoga 塌陷）", async () => {
  // 加载态：无 goal、无 ScrollView → 静态自动测高，根容器绝不 flex:1（flexBasis:0 塌陷 0px）。
  setGoalSnapshot("agent-a", null);
  for (const layout of [wide, compact]) {
    const renderer = await renderStructure(h(GoalPanel, panelProps({ layout })));
    const tree = renderer.toJSON() as JsonNode;
    expect(tree.props.style.flexShrink).toBe(1);
    expect(tree.props.style.minHeight).toBe(0);
    expect(tree.props.style.flex).toBeUndefined();
    expect(tree.props.style.maxHeight).toBeUndefined();
    expect(flattenTree(tree).some((n) => n.type === "ScrollView")).toBe(false);
    expect(textsOf(tree).join(" ")).toContain("正在读取会话目标");
    await unmountStructure(renderer);
  }
  // 错误态（R2-G5-04）：goal 已空但退出发送失败 → 同样无 ScrollView、根容器无 flex:1。
  setGoalSnapshot("agent-a", goalDoc());
  const r2 = await renderStructure(h(GoalPanel, panelProps()));
  harness.rpcImpls[goalControlRpc.name] = async () => { setGoalSnapshot("agent-a", null); throw new Error("目标已删除，但退出指令发送失败：宿主暂时不可用"); };
  await pressByLabel(r2, "清除会话目标");
  await pressByLabel(r2, "确认清除会话目标");
  const errTree = r2.toJSON() as JsonNode;
  expect(errTree.props.style.flexShrink).toBe(1);
  expect(errTree.props.style.minHeight).toBe(0);
  expect(errTree.props.style.flex).toBeUndefined();
  expect(flattenTree(errTree).some((n) => n.type === "ScrollView")).toBe(false);
  await unmountStructure(r2);
});

test("派单74：running 显示暂停并调用 pause；paused/stalled 显示继续并调用 resume", async () => {
  setGoalSnapshot("agent-a", goalDoc()); // harness 快照 status=running
  harness.rpcImpls[goalControlRpc.name] = async (input: any) => {
    if (input?.action === "pause") {
      const next = legacyGoalDoc({ state: "stalled", reason: "user_paused", since: Date.now(), attempts: 0, lastTurnId: null });
      setGoalSnapshot("agent-a", next);
      return { goal: next };
    }
    if (input?.action === "resume") {
      const next = legacyGoalDoc({ state: "resuming", reason: null, since: Date.now(), attempts: 0, lastTurnId: null });
      setGoalSnapshot("agent-a", next);
      return { goal: next };
    }
    return { goal: null };
  };
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  const pauseButton = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "暂停目标模式")[0];
  expect(pauseButton).toBeTruthy();
  const pauseJson = flattenTree(renderer.toJSON()).find((n) => n.props?.accessibilityLabel === "暂停目标模式");
  expect(textsOf(pauseJson).join(" ")).toContain("暂停");
  await pressByLabel(renderer, "暂停目标模式");
  expect(harness.rpcCalls.some((c) => c.name === goalControlRpc.name && c.input?.action === "pause" && c.input?.agentId === "agent-a")).toBe(true);
  // 暂停后即使实时仍 running（回合收尾中）→ 立即显示「继续」与「执行：已暂停」。
  const resumeButton = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "继续目标模式")[0];
  expect(resumeButton).toBeTruthy();
  const resumeJson = flattenTree(renderer.toJSON()).find((n) => n.props?.accessibilityLabel === "继续目标模式");
  expect(textsOf(resumeJson).join(" ")).toContain("继续");
  expect(textsOf(renderer.toJSON()).join(" ")).toContain("执行：已暂停");
  expect(renderer.root.findAll((n: any) => n.type === "Pressable" && n.props?.accessibilityLabel === "暂停目标模式").length).toBe(0);
  await pressByLabel(renderer, "继续目标模式");
  expect(harness.rpcCalls.some((c) => c.input?.action === "resume" && c.input?.agentId === "agent-a")).toBe(true);
  await unmountStructure(renderer);

  // stalled（user_stopped，idle）→ 同样显示「继续」而非「暂停」。
  setGoalSnapshot("agent-a", legacyGoalDoc({ state: "stalled", reason: "user_stopped", since: 1, attempts: 0, lastTurnId: null }));
  harness.clientState.agents[0] = { ...harness.clientState.agents[0], status: "idle" };
  const stalled = await renderStructure(h(GoalPanel, panelProps()));
  // 只数宿主 Pressable 节点（复合组件 ActionButton 也携带同名 prop，避免重复计数）。
  expect(stalled.root.findAll((n: any) => n.type === "Pressable" && n.props?.accessibilityLabel === "继续目标模式").length).toBe(1);
  expect(stalled.root.findAll((n: any) => n.type === "Pressable" && n.props?.accessibilityLabel === "暂停目标模式").length).toBe(0);
  await unmountStructure(stalled);
});

test("R214：查看态 3 个正交按钮（暂停·继续/编辑/清除），保留派单 79 零「完成」；RPC complete/update（含 originalGoal）动作向后兼容", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  const flat = flattenTree(renderer.toJSON());
  // 查看态操作栏恰好 3 个按钮：暂停（running）/ 编辑（R214 双层编辑入口）/ 清除；派单 79 冗余「完成」仍移除。
  const buttons = flat.filter((n) => n.type === "Pressable" && n.props?.accessibilityRole === "button");
  expect(buttons.map((n) => n.props.accessibilityLabel)).toEqual(["暂停目标模式", "编辑会话目标", "清除会话目标"]);
  expect(flat.some((n) => n.props?.accessibilityLabel === "标记目标已完成")).toBe(false);
  expect(flat.some((n) => n.props?.accessibilityLabel === "编辑会话目标")).toBe(true);
  await unmountStructure(renderer);
  // 协议向后兼容：服务端 goalControlRpc 的 complete/update 动作仍被共享 schema 接受，
  // AI session_goal_complete/session_goal_update 工具与 Command Center 编辑屏不受面板精简影响。
  expect(goalControlInputSchema.safeParse({ agentId: "agent-a", action: "complete" }).success).toBe(true);
  expect(goalControlInputSchema.safeParse({ agentId: "agent-a", action: "update", text: "经对话调整后的目标", notify: true }).success).toBe(true);
  expect(goalControlInputSchema.safeParse({ agentId: "agent-a", action: "update", text: "阶段计划", originalGoal: "用户手动修订的原始目标锚点" }).success).toBe(true);
});

test("派单106-A：查看/确认清除双态三段骨架——Markdown 在 ScrollView 内、header 前置/meta 后置、contentContainerStyle 仅 paddingBottom:4（双端绝不 flexGrow:1）", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  const insideScroll = (n: any) => { let p = n.parent; while (p) { if (p.type === "ScrollView") return true; p = p.parent; } return false; };
  const assertSkeleton = (renderer: any) => {
    const tree = renderer.toJSON() as JsonNode;
    assertNoNestedButtons(tree);
    const flat = flattenTree(tree);
    // 唯一 ScrollView，flex:1/minHeight:0，keyboardShouldPersistTaps=handled，testID=goal-panel-scroll。
    expect(renderer.root.findAll((n: any) => n.type === "ScrollView").length).toBe(1);
    const scrollIndex = flat.findIndex((n) => n.type === "ScrollView");
    expect(scrollIndex).toBeGreaterThan(0);
    const scroll = flat[scrollIndex];
    expect(scroll.props.style.flex).toBe(1);
    expect(scroll.props.style.minHeight).toBe(0);
    expect(scroll.props.keyboardShouldPersistTaps).toBe("handled");
    expect(scroll.props.testID).toBe("goal-panel-scroll");
    // 铁律：contentContainerStyle 仅 paddingBottom:4，绝不设 flexGrow:1（防短目标误拉满宿主有界高度）。
    expect(scroll.props.contentContainerStyle).toEqual({ paddingBottom: 4 });
    // 顶部固定区 testID=goal-panel-header 严格位于 ScrollView 之前；底部元信息 goal-panel-meta 严格位于其后。
    const headerIndex = flat.findIndex((n) => n.props?.testID === "goal-panel-header");
    expect(headerIndex).toBeGreaterThanOrEqual(0);
    expect(headerIndex).toBeLessThan(scrollIndex);
    const metaIndex = flat.findIndex((n) => n.props?.testID === "goal-panel-meta");
    expect(metaIndex).toBeGreaterThan(scrollIndex);
    // Markdown 在 ScrollView 内，children 为逐字 goal.text；零 TextInput、零通知开关。
    const md = renderer.root.findAll((n: any) => n.type === "Markdown")[0]!;
    expect(md, "骨架必须含官方 Markdown 正文").toBeTruthy();
    expect(insideScroll(md)).toBe(true);
    expect(md.props.children).toBe("完成统一会话工作台的全部实测验证");
    expect(renderer.root.findAll((n: any) => (n.type as string) === "TextInput").length).toBe(0);
    expect(flat.some((n) => n.props?.accessibilityRole === "switch")).toBe(false);
    expect(textsOf(tree).join(" ")).toContain("已续跑 2 次");
  };
  // ---- 桌面 web 分支 ----
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  assertSkeleton(renderer);
  // 确认清除态：骨架原位不动，确认/取消置顶，Markdown 仍挂载。
  await pressByLabel(renderer, "清除会话目标");
  assertSkeleton(renderer);
  const confirmFlat = flattenTree(renderer.toJSON());
  const confirmScroll = confirmFlat.findIndex((n) => n.type === "ScrollView");
  for (const label of ["确认清除会话目标", "取消清除"]) {
    const idx = confirmFlat.findIndex((n) => n.props?.accessibilityLabel === label);
    expect(idx, `缺少确认按钮：${label}`).toBeGreaterThanOrEqual(0);
    expect(idx, `${label} 必须位于 ScrollView 之前`).toBeLessThan(confirmScroll);
  }
  await pressByLabel(renderer, "取消清除");
  assertSkeleton(renderer);
  await unmountStructure(renderer);
  // ---- 移动原生分支（Platform.OS !== web）----
  const prevOS = Platform.OS;
  (Platform as any).OS = "ios";
  try {
    const compactRenderer = await renderStructure(h(GoalPanel, panelProps({ layout: compact })));
    assertSkeleton(compactRenderer);
    await pressByLabel(compactRenderer, "清除会话目标");
    assertSkeleton(compactRenderer);
    await unmountStructure(compactRenderer);
  } finally {
    (Platform as any).OS = prevOS;
  }
});

test("派单74/R57：goalPillLabel paused 态以「已暂停」开头（即使实时 running），AI 来源保留在无障碍标签", async () => {
  const pausedLoop: GoalLoop = { state: "stalled", reason: "user_paused", since: Date.now(), attempts: 0, lastTurnId: null };
  const runtime = { state: "paused" as const, reason: "user_paused" as const, recheckAt: null, note: null, action: "none" as const, cause: null, text: "已暂停" };
  expect(goalPillLabel(legacyGoalDoc(pausedLoop), runtime)).toContain("已暂停");
  expect(goalPillLabel(legacyGoalDoc(pausedLoop), runtime)).toBe("已暂停");
  // AI 来源 + 暂停：可见状态词不被长来源前缀挤掉，来源在 title/无障碍标签。
  const aiLabel = goalPillLabel(legacyGoalDoc(pausedLoop, { origin: "ai" }), runtime);
  expect(aiLabel).toBe("已暂停");
  const aiAccessible = goalPillAccessibilityLabel(legacyGoalDoc(pausedLoop, { origin: "ai" }), runtime);
  expect(aiAccessible).toContain("AI 根据你的消息启动");
  expect(aiAccessible).toContain("已暂停");
  // 真实渲染：实时 running + user_paused → 胶囊已暂停（deriveGoalRuntime 最先判断）。
  const Component = pillComponent("session-goal");
  setGoalSnapshot("agent-a", legacyGoalDoc(pausedLoop)); // harness 快照 status=running
  const pill = await pillNode(Component, pillProps());
  expect(pill.label).toContain("已暂停");
});

// ---------------------------------------------------------------------------
// 派单 100-C SW-1：全屏目标编辑屏防丢草稿（audit-98-g2 SW-1 根治）
// GoalEditScreen 仅按 agentId 键控（移除 revision remount 键）；远程 revision 更新时
// 未修改草稿静默同步、已修改草稿保留并温和提示、本地保存成功后刷新基线并清空提示。
// 派单 106-A：面板编辑已移除（GoalPanel 只读），全屏编辑屏草稿保护零回归。
// ---------------------------------------------------------------------------

const editScreenProps = (patch: any = {}) => ({
  theme, layout: wide, params: { agentId: "agent-a" }, openScreen: () => {}, host: { id: "h", label: "H" }, ...patch,
});

test("派单100-C SW-1: 全屏编辑屏远程 revision+1——未保存草稿保留且温和提示；保存后提示清空；未修改草稿静默同步", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  harness.rpcImpls[goalControlRpc.name] = async (input: any) => {
    if (input?.action === "update") {
      const next = goalDoc({ text: input.text, revision: 4 });
      setGoalSnapshot("agent-a", next);
      return { goal: next };
    }
    return { goal: null };
  };
  const renderer = await renderStructure(h(GoalEditScreen, editScreenProps()));
  const input = () => renderer.root.findAll((n: any) => (n.type as string) === "TextInput")[0]!;
  expect(input().props.value).toBe("完成统一会话工作台的全部实测验证");
  // 用户输入未保存草稿。
  await act(async () => { input().props.onChangeText("用户正在编辑的草稿"); });
  // 模拟远程 revision+1（AI session_goal_update 或另一端编辑）：宿主广播触发重渲染。
  await act(async () => {
    setGoalSnapshot("agent-a", goalDoc({ text: "远程更新后的最新正文", revision: 3 }));
    renderer.update(h(GoalEditScreen, editScreenProps()));
  });
  // 草稿保留不丢弃 + 温和中文提示。
  expect(input().props.value).toBe("用户正在编辑的草稿");
  expect(textsOf(renderer.toJSON()).join(" ")).toContain("目标已被更新，已保留你的当前草稿，保存将覆盖最新正文");
  // 保存：update 携带用户草稿；成功后提示清空、草稿成为新基线。
  await pressByLabel(renderer, "保存会话目标");
  const call = harness.rpcCalls.find((c) => c.input?.action === "update");
  expect(call?.input.text).toBe("用户正在编辑的草稿");
  expect(textsOf(renderer.toJSON()).join(" ")).not.toContain("目标已被更新");
  expect(input().props.value).toBe("用户正在编辑的草稿");
  // 未修改草稿（draft === baseText）远程更新静默同步最新正文，无提示。
  await act(async () => {
    setGoalSnapshot("agent-a", goalDoc({ text: "第二次远程静默更新", revision: 5 }));
    renderer.update(h(GoalEditScreen, editScreenProps()));
  });
  expect(input().props.value).toBe("第二次远程静默更新");
  expect(textsOf(renderer.toJSON()).join(" ")).not.toContain("目标已被更新");
  await unmountStructure(renderer);
});

test("派单100-C SW-1: 全屏编辑屏仅按 agentId 键控——切会话重挂载初始化，草稿绝不跨会话残留", async () => {
  setGoalSnapshot("agent-a", goalDoc({ text: "会话甲的目标全文" }));
  setGoalSnapshot("agent-b", goalDoc({ agentId: "agent-b", text: "会话乙的目标全文" }));
  const renderer = await renderStructure(h(GoalEditScreen, editScreenProps()));
  const input = () => renderer.root.findAll((n: any) => (n.type as string) === "TextInput")[0]!;
  await act(async () => { input().props.onChangeText("甲会话未保存草稿"); });
  await act(async () => { renderer.update(h(GoalEditScreen, editScreenProps({ params: { agentId: "agent-b" } }))); });
  expect(input().props.value).toBe("会话乙的目标全文");
  expect(textsOf(renderer.toJSON()).join(" ")).not.toContain("甲会话未保存草稿");
  await unmountStructure(renderer);
});

test("派单106-A SW-1: 面板只读零回归——远程 revision+1 经宿主广播即时刷新 Markdown 正文，三段骨架原位不动（全屏编辑屏草稿保护由 SW-1 用例锁定）", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  expect(renderer.root.findAll((n: any) => n.type === "Markdown")[0]!.props.children).toBe("完成统一会话工作台的全部实测验证");
  // 远程 revision+1（AI session_goal_update 或 Command Center 编辑保存）：宿主广播触发重渲染。
  await act(async () => {
    setGoalSnapshot("agent-a", goalDoc({ text: "### 远程新正文\n- 修订即时可见", revision: 3 }));
    renderer.update(h(GoalPanel, panelProps()));
  });
  expect(renderer.root.findAll((n: any) => n.type === "Markdown")[0]!.props.children).toBe("### 远程新正文\n- 修订即时可见");
  expect(renderer.root.findAll((n: any) => (n.type as string) === "TextInput").length).toBe(0);
  const flat = flattenTree(renderer.toJSON());
  for (const testID of ["goal-panel-header", "goal-panel-scroll", "goal-panel-meta"]) {
    expect(flat.some((n) => n.props?.testID === testID), `骨架缺 ${testID}`).toBe(true);
  }
  for (const label of ["暂停目标模式", "清除会话目标"]) {
    expect(flat.some((n) => n.props?.accessibilityLabel === label), `按钮槽缺 ${label}`).toBe(true);
  }
  assertNoNestedButtons(renderer.toJSON());
  await unmountStructure(renderer);
});

// ---------------------------------------------------------------------------
// 派单 120-B（SW-03 / SW-06）先红后绿回归
// ---------------------------------------------------------------------------

test("SW-03: 已关闭文档（active:false, status:deleted, continuationCount:30）下 goalViewFromMetadata 返回 null，GoalEditScreen 走 set，GoalPanel 渲染 R2-G5-04 错误关闭态", async () => {
  const closedDoc = goalDoc({
    active: false,
    status: "deleted",
    continuationCount: 30,
    origin: "ai",
    history: [{ text: "旧正文", changeNote: "旧说明", source: "ai", at: 1 }],
  });
  expect(goalViewFromMetadata({ [GOAL_METADATA_KEY]: closedDoc }, "agent-a")).toBeNull();

  // GoalEditScreen：已关闭文档不得显示「编辑会话目标」或走 update 复活旧计数。
  setGoalSnapshot("agent-a", closedDoc);
  harness.rpcImpls[goalControlRpc.name] = async (input: any) => {
    if (input?.action === "set") {
      const next = goalDoc({ text: input.text, revision: closedDoc.revision + 1, continuationCount: 0, origin: "user", history: undefined });
      setGoalSnapshot("agent-a", next);
      return { goal: next };
    }
    throw new Error(`unexpected action ${input?.action}`);
  };
  const edit = await renderStructure(h(GoalEditScreen, editScreenProps()));
  expect(textsOf(edit.toJSON()).join(" ")).toContain("设置会话目标");
  expect(textsOf(edit.toJSON()).join(" ")).not.toContain("编辑会话目标");
  const input = edit.root.findAll((n: any) => (n.type as string) === "TextInput")[0]!;
  expect(input.props.value).toBe("");
  await act(async () => { input.props.onChangeText("全新目标"); });
  await pressByLabel(edit, "保存会话目标");
  expect(harness.rpcCalls.some((c) => c.input?.action === "set" && c.input?.text === "全新目标")).toBe(true);
  expect(harness.rpcCalls.some((c) => c.input?.action === "update")).toBe(false);
  await unmountStructure(edit);

  // GoalPanel：真实 closeGoal 写入 active:false/status:"deleted"（不删键）+ 退出通知失败 → 渲染 R2-G5-04。
  setGoalSnapshot("agent-a", goalDoc());
  let closed = 0;
  harness.rpcImpls[goalControlRpc.name] = async (input: any) => {
    if (input?.action === "delete") {
      setGoalSnapshot("agent-a", goalDoc({ active: false, status: "deleted" }));
      throw new Error("目标已删除，但退出指令发送失败：宿主暂时不可用 token=abcdefghijklmnop");
    }
    return { goal: null };
  };
  const panel = await renderStructure(h(GoalPanel, panelProps({ close: () => { closed += 1; } })));
  await pressByLabel(panel, "清除会话目标");
  await pressByLabel(panel, "确认清除会话目标");
  const tree = panel.toJSON() as JsonNode;
  const texts = textsOf(tree).join(" ");
  expect(texts).toContain("目标已删除，但退出指令发送失败");
  expect(texts).toContain("[REDACTED]");
  expect(texts).not.toContain("abcdefghijklmnop");
  expect(texts).not.toContain("状态：已删除");
  expect(tree.props.style.flexShrink).toBe(1);
  expect(tree.props.style.flex).toBeUndefined();
  expect(flattenTree(tree).some((n) => n.type === "ScrollView")).toBe(false);
  await pressByLabel(panel, "关闭目标面板");
  expect(closed).toBe(1);
  await unmountStructure(panel);
});

test("SW-06: createGoalLiveStore.start 与 stop 竞态在 agents.list 返回后立即 release 订阅且不挂载", async () => {
  let resolveList!: (value: any) => void;
  let released = 0;
  let subscribed = 0;
  const paseo = {
    agents: {
      list() {
        return new Promise((resolve) => { resolveList = resolve; });
      },
    },
  } as any;
  const store = createGoalLiveStore(paseo);
  const starting = store.start();
  store.stop();
  resolveList({
    entries: [{ agent: { id: "agent-a", waitingOn: 3, localWaitingOn: 0, nextTurnPending: false } }],
    pageInfo: { hasMore: false },
    subscription: {
      ready: Promise.resolve(),
      subscribe() { subscribed += 1; return () => {}; },
      async release() { released += 1; },
    },
  });
  await starting;
  expect(subscribed).toBe(0);
  expect(released).toBe(1);
  expect(store.getSnapshot("agent-a")).toBeNull();
});

// ---------------------------------------------------------------------------
// R57 追加（主控定稿胶囊文案）：160px 紧凑标签、用户本地日期、跨零点刷新、完整信息落面板/无障碍。
// ---------------------------------------------------------------------------
const pillRuntime = (patch: Record<string, unknown> = {}): any => ({
  state: "running", reason: null, note: null, recheckAt: null, action: "none", cause: null, text: "运行中", ...patch,
});
const LOCAL_GOAL = "跨零点复核胶囊关键时间与状态摘要可读性";

test("R57 胶囊文案：等待重试今天/明天/更远本地日期与临时/限额定稿；时间动作最前，不带目标前缀与摘要", () => {
  const now = new Date(2026, 11, 23, 13, 45, 0, 0).getTime();
  const today = new Date(2026, 11, 23, 13, 56, 0, 0).getTime();
  const tomorrow = new Date(2026, 11, 24, 9, 5, 0, 0).getTime();
  const far = new Date(2026, 11, 27, 9, 5, 0, 0).getTime();
  expect(nextLocalMidnightAfter(now)).toBe(new Date(2026, 11, 24, 0, 0, 0, 0).getTime());
  expect(formatGoalPillWhen(today, now)).toBe("13:56");
  expect(formatGoalPillWhen(tomorrow, now)).toBe("明天 09:05");
  expect(formatGoalPillWhen(far, now)).toBe("12-27 09:05");
  // 用户本地时区跨月/跨年也按本地日历日期，不按 UTC 日切。
  expect(formatGoalPillWhen(new Date(2027, 0, 2, 9, 5).getTime(), new Date(2026, 11, 31, 23, 50).getTime())).toBe("01-02 09:05");
  expect(formatGoalPillWhen(new Date(2027, 0, 1, 0, 5).getTime(), new Date(2026, 11, 31, 23, 50).getTime())).toBe("明天 00:05");
  const doc = goalDoc({ text: LOCAL_GOAL, origin: "ai" });
  const transient = pillRuntime({ state: "waiting_retry", reason: "network_timeout", recheckAt: today, text: "网络超时 · 13:56 重试" });
  expect(goalPillLabel(doc, transient, now)).toBe("13:56 续跑");
  const quotaToday = pillRuntime({ state: "waiting_retry", reason: "quota_wait", recheckAt: new Date(2026, 11, 23, 15, 20).getTime(), text: "额度已用完 · 15:20 自动继续" });
  expect(goalPillLabel(doc, quotaToday, now)).toBe("15:20 续跑");
  const quotaTomorrow = { ...quotaToday, recheckAt: tomorrow };
  expect(goalPillLabel(doc, quotaTomorrow, now)).toBe("明天 09:05 续跑");
  const quotaFar = { ...quotaToday, recheckAt: far };
  expect(goalPillLabel(doc, quotaFar, now)).toBe("12-27 09:05 续跑");
  for (const label of [goalPillLabel(doc, transient, now), goalPillLabel(doc, quotaToday, now), goalPillLabel(doc, quotaTomorrow, now), goalPillLabel(doc, quotaFar, now)]) {
    expect(label.startsWith("目标")).toBe(false);
    expect(label).not.toContain("重试");
    expect(label).not.toContain("限额");
    expect(label).not.toContain(LOCAL_GOAL.slice(0, 5));
    expect(label).not.toContain("AI 根据你的消息启动");
  }
});

test("R57追加 胶囊文案：其他短状态独占胶囊、不带摘要/原因；完整原因/绝对时间/全文只进面板与无障碍标签", () => {
  const now = new Date(2026, 11, 23, 13, 45).getTime();
  const target = new Date(2026, 11, 24, 9, 5).getTime();
  const doc = goalDoc({ text: LOCAL_GOAL, origin: "ai" });
  const cases: Array<[any, string, string]> = [
    [pillRuntime({ state: "running", text: "运行中" }), "运行中", "目标，AI 根据你的消息启动 · 运行中 · " + LOCAL_GOAL],
    [pillRuntime({ state: "waiting", text: "等待子任务（cage 离线）" }), "等待子会话", `目标，AI 根据你的消息启动 · 等待子任务（cage 离线） · ${LOCAL_GOAL}`],
    [pillRuntime({ state: "paused", reason: "user_paused", text: "已暂停" }), "已暂停", `目标，AI 根据你的消息启动 · 已暂停 · ${LOCAL_GOAL}`],
    [pillRuntime({ state: "stopped", reason: "unrecoverable", text: "已停 · 不可恢复错误" }), "已停", `目标，AI 根据你的消息启动 · 已停 · 不可恢复错误 · ${LOCAL_GOAL}`],
    [pillRuntime({ state: "waiting_user", text: "等待你确认" }), "等待你确认", `目标，AI 根据你的消息启动 · 等待你确认 · ${LOCAL_GOAL}`],
    [pillRuntime({ state: "resuming", reason: "quota_wait", text: "即将继续" }), "续跑中", `目标，AI 根据你的消息启动 · 即将继续 · 额度已用完 · ${LOCAL_GOAL}`],
  ];
  for (const [runtime, status, accessible] of cases) {
    const label = goalPillLabel(doc, runtime, now);
    expect(label).toBe(status);
    expect(label).not.toContain("·");
    expect(label).not.toContain("…");
    expect(goalPillAccessibilityLabel(doc, runtime, now)).toBe(accessible);
  }
  const waitingRetry = pillRuntime({ state: "waiting_retry", reason: "network_timeout", recheckAt: target, text: "网络超时 · 09:05 重试" });
  expect(goalRuntimeDetailText(waitingRetry, now)).toBe("网络超时 · 2026-12-24 09:05 重试");
  expect(goalPillAccessibilityLabel(doc, waitingRetry, now)).toBe(`目标，AI 根据你的消息启动 · 网络超时 · 2026-12-24 09:05 重试 · ${LOCAL_GOAL}`);
  const quota = { ...waitingRetry, reason: "quota_wait" };
  expect(goalRuntimeDetailText(quota, now)).toBe("额度已用完 · 2026-12-24 09:05 自动继续");
  expect(formatGoalFullDateTime(target)).toBe("2026-12-24 09:05");
  // 面板/无障碍不因紧凑文案丢原因：旧 runtime.text 中的完整原因保持不变。
  for (const [runtime, , accessible] of cases) {
    expect(goalRuntimeDetailText(runtime, now)).not.toContain("…");
    expect(accessible).toContain(runtime.text.includes(" · ") ? runtime.text.split(" · ").at(-1) : runtime.text);
  }
});

test("R57 刷新时刻：等待重试最早在下一个本地零点或计划点重评估；非等待状态保持原 recheckAt", () => {
  const late = new Date(2026, 11, 23, 23, 59, 30).getTime();
  const midnight = new Date(2026, 11, 24, 0, 0, 0, 0).getTime();
  const tomorrow = new Date(2026, 11, 24, 9, 5).getTime();
  const tomorrowRuntime = pillRuntime({ state: "waiting_retry", reason: "quota_wait", recheckAt: tomorrow });
  expect(goalPillRefreshAt(tomorrowRuntime, late)).toBe(midnight);
  const today = new Date(2026, 11, 23, 23, 59, 50).getTime();
  const todayRuntime = { ...tomorrowRuntime, recheckAt: today };
  expect(goalPillRefreshAt(todayRuntime, late)).toBe(today);
  const resuming = pillRuntime({ state: "resuming", recheckAt: tomorrow });
  expect(goalPillRefreshAt(resuming, late)).toBe(tomorrow);
});

test("R57 跨零点自动更新：真实 GoalPill hook 的定时器在本地零点后把「明天 09:05」切为当天「09:05」，不依赖 metadata/快照变化", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 23, 23, 59, 30, 0));
  let renderer: any;
  try {
    const Component = pillComponent("session-goal");
    const target = new Date(2026, 11, 24, 9, 5, 0, 0).getTime();
    const failedAt = new Date(2026, 11, 23, 23, 50, 0, 0).getTime();
    setGoalSnapshot("agent-a", goalDoc({
      text: LOCAL_GOAL,
      obstruction: { reason: "quota_wait", since: failedAt },
      lastTurn: { turnId: "r57-midnight", outcome: "failed", message: "insufficient quota", code: "insufficient_quota", at: failedAt },
      retryPlan: { id: "r57-midnight-plan", at: target, reason: "quota_wait", failures: 1, firstFailureAt: failedAt, mode: "quota_reset" },
      failureStreak: { count: 1, firstFailureAt: failedAt, kind: "quota" },
    }));
    harness.clientState.agents[0] = { ...harness.clientState.agents[0], status: "idle" };
    renderer = await renderStructure(h(Component, pillProps()));
    const pill = () => renderer.root.findAll((n: any) => n.type === "ComposerPill")[0].props;
    expect(pill().label).toBe("明天 09:05 续跑");
    expect(pill().title).toBe("会话目标 · 等待重试");
    // 零点前 1ms 仍是明天。
    await act(async () => { vi.advanceTimersByTime(29_999); });
    expect(pill().label).toBe("明天 09:05 续跑");
    // 跨过本地零点：仅 hook 定时强制重渲染，无新广播/无 metadata 写入；同一绝对计划显示切为当天 09:05。
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(pill().label).toBe("09:05 续跑");
    expect(pill().title).toBe("会话目标 · 等待重试");
    await unmountStructure(renderer); renderer = null;
  } finally {
    if (renderer) await unmountStructure(renderer);
    vi.useRealTimers();
  }
});

// 追加（2026-12-23 16:05）：胶囊只放短状态，状态词不得被摘要/原因挤出160px。
test("派单156追加 胶囊短状态：所有运行时状态只显示短词/时间+续跑，无前缀/摘要/原因/次数；无障碍保留目标，完整状态+全文", () => {
  const now = new Date(2026, 11, 23, 13, 45).getTime();
  const doc = goalDoc({ text: LOCAL_GOAL, origin: "ai" });
  const cases: Array<[any, string]> = [
    [pillRuntime({ state: "running", text: "运行中" }), "运行中"],
    [pillRuntime({ state: "waiting", text: "等待子任务（cage 离线）" }), "等待子会话"],
    [pillRuntime({ state: "waiting_user", text: "等待你确认" }), "等待你确认"],
    [pillRuntime({ state: "paused", reason: "user_paused", text: "已暂停" }), "已暂停"],
    [pillRuntime({ state: "stopped", reason: "unrecoverable", text: "已停 · 不可恢复错误" }), "已停"],
    [pillRuntime({ state: "resuming", reason: "quota_wait", text: "即将继续" }), "续跑中"],
    [pillRuntime({ state: "verifying", text: "核对中" }), "核对中"],
    [pillRuntime({ state: "blocked", reason: "delivery_unknown", text: "未确认是否已发送" }), "受阻"],
    [pillRuntime({ state: "conversing", reason: "turn_failed", text: "未运行 · 回合失败" }), "未运行"],
    [pillRuntime({ state: "unknown", cause: "turn_unknown", text: "状态未知，点继续" }), "状态未知"],
  ];
  for (const [runtime, expected] of cases) {
    const label = goalPillLabel(doc, runtime, now);
    expect(label, runtime.state).toBe(expected);
    expect(label).not.toContain("目标");
    expect(label).not.toContain("·");
    expect(label).not.toContain("…");
    expect(label).not.toContain("完成统一");
    expect(label.length).toBeLessThanOrEqual(10);
    const aria = goalPillAccessibilityLabel(doc, runtime, now);
    expect(aria.startsWith("目标，")).toBe(true);
    expect(aria).toContain(LOCAL_GOAL);
    expect(aria).toContain(goalRuntimeDetailText(runtime, now));
  }
  const today = new Date(2026, 11, 23, 16, 30).getTime();
  const tomorrow = new Date(2026, 11, 24, 9, 0).getTime();
  const far = new Date(2026, 11, 27, 9, 5).getTime();
  const transient = pillRuntime({ state: "waiting_retry", reason: "network_timeout", recheckAt: today, text: "网络超时 · 16:30 重试" });
  const quota = { ...transient, reason: "quota_wait" as const, text: "额度已用完 · 16:30 自动继续" };
  expect(goalPillLabel(doc, transient, now)).toBe("16:30 续跑");
  expect(goalPillLabel(doc, { ...transient, recheckAt: tomorrow }, now)).toBe("明天 09:00 续跑");
  expect(goalPillLabel(doc, { ...quota, recheckAt: far }, now)).toBe("12-27 09:05 续跑");
  expect(goalPillLabel(doc, quota, now)).toBe("16:30 续跑");
  for (const r of [transient, { ...transient, recheckAt: tomorrow }, { ...quota, recheckAt: far }, quota]) {
    const label = goalPillLabel(doc, r, now);
    expect(label).not.toMatch(/重试|限额|网络|额度|原因|次数|\/30|目标|·|…/);
    const aria = goalPillAccessibilityLabel(doc, r, now);
    expect(aria.startsWith("目标，")).toBe(true);
    expect(aria).toContain(r.reason === "quota_wait" ? "额度已用完" : "网络超时");
    expect(aria).toContain(LOCAL_GOAL);
  }
  expect(goalPillLabel(doc, null, now)).toBe("目标");
  expect(goalPillAccessibilityLabel(doc, null, now)).toBe(`目标，AI 根据你的消息启动 · ${LOCAL_GOAL}`);
});

// ---------------------------------------------------------------------------
// R78（派单 207-A）：PC 目标胶囊悬停收敛 + 桌面目标面板对齐移动端卡片风格
// ---------------------------------------------------------------------------

test("R78 胶囊 title 收敛：ComposerPill.title 只输出「会话目标 · 短状态」极简短标题，整篇目标/Markdown 原文绝不进入 title 触发宿主悬停大框", async () => {
  const view: any = await import("../../client/goal/goal-view.ts");
  expect(typeof view.goalPillTitle).toBe("function");
  const now = Date.now();
  const longMarkdown = `### 超长目标正文\n\n- ${"这是一段非常长的目标正文与 Markdown 原文，绝不应出现在悬停提示里。".repeat(30)}\n\n**加粗结论**`;
  const Component = pillComponent("session-goal");
  setGoalSnapshot("agent-a", goalDoc({ text: longMarkdown, origin: "ai", rationale: "用户要求持续执行" }));
  const pill = await pillNode(Component, pillProps());
  expect(pill.label).toBe("运行中");
  expect(pill.title).toBe("会话目标 · 运行中");
  expect(pill.title).toBe(view.goalPillTitle({ state: "running", reason: null, note: null, recheckAt: null, action: "none", cause: null, text: "运行中" }));
  expect(pill.title.length).toBeLessThanOrEqual(24);
  expect(pill.title).not.toContain("###");
  expect(pill.title).not.toContain("超长目标正文");
  expect(pill.title).not.toContain("加粗结论");
  expect(pill.title).not.toContain("AI 根据你的消息启动");
  // 所有运行时状态的 title 都只是会话目标 + 完整短状态词，永不夹带摘要/原因/日期/全文。
  const states: Array<[any, string]> = [
    [{ state: "running", reason: null, note: null, recheckAt: null, action: "none", cause: null, text: "运行中" }, "会话目标 · 运行中"],
    [{ state: "waiting_user", reason: null, note: null, recheckAt: null, action: "none", cause: null, text: "等待你确认" }, "会话目标 · 等待你确认"],
    [{ state: "waiting", reason: null, note: null, recheckAt: null, action: "none", cause: null, text: "等待子任务（cage 离线）" }, "会话目标 · 等待子会话"],
    [{ state: "paused", reason: "user_paused", note: null, recheckAt: null, action: "none", cause: null, text: "已暂停" }, "会话目标 · 已暂停"],
    [{ state: "stopped", reason: "unrecoverable", note: null, recheckAt: null, action: "none", cause: null, text: "已停 · 不可恢复错误" }, "会话目标 · 已停"],
    [{ state: "resuming", reason: "quota_wait", note: null, recheckAt: null, action: "continue", cause: null, text: "即将继续" }, "会话目标 · 续跑中"],
    [{ state: "waiting_retry", reason: "network_timeout", note: null, recheckAt: now + 60_000, action: "none", cause: null, text: "网络超时 · 09:05 重试" }, "会话目标 · 等待重试"],
    [{ state: "blocked", reason: "delivery_unknown", note: null, recheckAt: null, action: "none", cause: null, text: "受阻 · 未确认是否已发送" }, "会话目标 · 受阻"],
  ];
  for (const [runtime, expected] of states) {
    const title = view.goalPillTitle(runtime);
    expect(title).toBe(expected);
    expect(title.length).toBeLessThanOrEqual("会话目标 · 等待你确认".length);
    expect(title).not.toMatch(/###|\n|超长|加粗|额度|网络|重试时间/);
  }
  expect(view.goalPillTitle(null)).toBe("会话目标");
  // 旧的完整摘要纯函数仍可独立使用（仅作无障碍/面板辅助），但绝不再喂给 ComposerPill.title。
  const summary = goalPillAccessibilityLabel(goalDoc({ text: longMarkdown, origin: "ai" }), { state: "running", reason: null, note: null, recheckAt: null, action: "none", cause: null, text: "运行中" });
  expect(summary).toContain("超长目标正文");
  expect(pill.title).not.toBe(summary);
});

test("R78 桌面 GoalPanel 对齐移动端卡片：宽 432（420–440，maxWidth 72vw）、字号≥13、按钮高 36/竖向留白 8 与移动端一致；三段骨架与双态测高契约零回归", async () => {
  setGoalSnapshot("agent-a", goalDoc({
    text: "### 目标\n\n- 桌面目标面板与移动端一致\n- **清爽卡片**层次\n\n长正文继续。".repeat(10),
    origin: "ai", rationale: "用户要求",
  }));
  const styleOf = (node: any) => typeof node.props.style === "function" ? node.props.style({ pressed: false }) : node.props.style;
  for (const layout of [wide, compact]) {
    const renderer = await renderStructure(h(GoalPanel, panelProps({ layout })));
    const tree = flattenTree(renderer.toJSON());
    const root = tree[0];
    const rootStyle = styleOf(root);
    if (layout === wide) {
      expect(rootStyle.width).toBe(432);
      expect(rootStyle.maxWidth).toBe("72vw");
      expect(rootStyle.flex).toBe(1);
      expect(rootStyle.minHeight).toBe(0);
    } else {
      expect(rootStyle.width).toBe("100%");
      expect(rootStyle.maxWidth).toBe("100%");
    }
    // 与移动端一致的清爽留白/层次：水平 12、底部 8、gap 8。
    expect(rootStyle.paddingHorizontal).toBe(12);
    expect(rootStyle.paddingBottom).toBe(8);
    expect(rootStyle.gap).toBe(8);
    // 顶部操作按钮：与移动端同款 36 高 / 竖向 8 / sm13（桌面主题 sm12 时也抬到 13，保持移动端字号）。
    const buttons = tree.filter((n: any) => n.type === "Pressable" && ["暂停目标模式", "清除会话目标"].includes(n.props?.accessibilityLabel));
    expect(buttons.length).toBe(2);
    for (const button of buttons) {
      const s = styleOf(button);
      expect(s.minHeight).toBe(36);
      expect(s.paddingVertical).toBe(8);
      expect(s.paddingHorizontal).toBe(10);
      expect(s.borderRadius).toBe(6);
      expect(s.borderWidth).toBe(1);
      const labelText = (button.children ?? []).find((child: any) => child?.type === "Text");
      expect(labelText?.props?.style?.fontSize).toBe(13);
    }
    // 状态/续跑行与底部元信息行字号 13，层次清晰。
    const meta = tree.find((n: any) => n.props?.testID === "goal-panel-meta" || (typeof n.type === "string" && n.type === "Text" && String(n.props?.testID ?? "") === "goal-panel-meta"));
    expect(meta, "goal-panel-meta must exist").toBeTruthy();
    expect(meta.props.style.fontSize).toBe(13);
    expect(meta.props.style.flexShrink).toBe(0);
    const header = tree.find((n: any) => n.props?.testID === "goal-panel-header");
    expect(header).toBeTruthy();
    expect(header.props.style.flexShrink).toBe(0);
    const statusTexts = flattenTree(header).filter((n: any) => n.type === "Text" && typeof (n.children?.[0]) === "string");
    expect(statusTexts.some((n: any) => String(n.children[0]).startsWith("执行：") && n.props.style.fontSize === 13)).toBe(true);
    const countText = statusTexts.find((n: any) => String(n.children?.[0]).startsWith("已续跑 "));
    expect(countText?.props?.style?.fontSize).toBe(13);

    // 三段骨架：header（含 1px 分隔线）→ 唯一 ScrollView（flex:1/minHeight:0，contentContainerStyle 仅 paddingBottom:4 无 flexGrow）→ meta。
    const scrollIndex = tree.findIndex((n: any) => n.props?.testID === "goal-panel-scroll" || n.type === "ScrollView");
    const scroll = tree.find((n: any) => n.props?.testID === "goal-panel-scroll") ?? tree.find((n: any) => n.type === "ScrollView");
    expect(scroll, "goal scroll must exist").toBeTruthy();
    const scrollStyle = styleOf(scroll);
    expect(scrollStyle.flex).toBe(1);
    expect(scrollStyle.minHeight).toBe(0);
    expect(scrollStyle.flexGrow).toBeUndefined();
    expect(scroll.props.contentContainerStyle).toEqual({ paddingBottom: 4 });
    const markdown = tree.find((n: any) => n.type === "Markdown");
    expect(markdown, "official Markdown body must render inside scroll").toBeTruthy();
    const headerIndex = tree.findIndex((n: any) => n.props?.testID === "goal-panel-header");
    const metaIndex = tree.findIndex((n: any) => n.props?.testID === "goal-panel-meta");
    expect(headerIndex).toBeGreaterThanOrEqual(0);
    expect(scrollIndex).toBeGreaterThan(headerIndex);
    expect(metaIndex).toBeGreaterThan(scrollIndex);
    const divider = flattenTree(header).find((n: any) => n.props?.style?.height === 1 && n.props?.style?.backgroundColor === theme.colors.border);
    expect(divider, "header must end with 1px border divider").toBeTruthy();
    await unmountStructure(renderer);
  }

  // !goal 加载态：即使桌面改宽也绝不 flex:1 塌陷（保持静态测高 flexShrink:1）。
  harness.clientState.agents = [];
  for (const layout of [wide, compact]) {
    const loading = await renderStructure(h(GoalPanel, panelProps({ layout })));
    const loadingStyle = styleOf(flattenTree(loading.toJSON())[0]);
    expect(loadingStyle.flex).toBeUndefined();
    expect(loadingStyle.flexShrink).toBe(1);
    expect(loadingStyle.minHeight).toBe(0);
    if (layout === wide) {
      expect(loadingStyle.width).toBe(432);
      expect(loadingStyle.maxWidth).toBe("72vw");
    }
    await unmountStructure(loading);
  }
});
