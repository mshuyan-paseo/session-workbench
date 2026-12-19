/**
 * G2 runtime structure scenarios — 会话目标胶囊与 GoalPanel（canonical-v3 harness）。
 *
 * react-test-renderer 渲染真实组件树；宿主 SDK / react-native 由 scripts/ui-structure
 * 忠实替身经 vitest alias 提供。覆盖派单 52 §1：胶囊显隐（active 且未归档）、
 * 单行截断摘要、面板全文/状态/Provider/模型/续跑次数、原地编辑（默认开启通知开关、
 * operating 互斥、失败脱敏报错）、删除二次确认（运行中退出指令由服务端单测锁定）、
 * compact/wide 几何与按钮绝不嵌套按钮的结构卫生。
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
import { GoalEditScreen, GoalPanel } from "../../client/goal/goal-panel";
import { goalPillLabel, goalViewFromMetadata } from "../../client/goal/goal-view";
import { GOAL_METADATA_KEY, goalControlRpc, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts";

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
  let Component: any;
  const subscribeHandle = Object.assign(() => {}, { ready: Promise.resolve() });
  const client = {
    addComposerPillItem: (def: any) => { if (def.id === id) Component = def.Component; return () => {}; },
    addAttachmentSource: () => () => {},
    addScreen: () => () => {},
    addCommandCenterItem: () => () => {},
    addAction: () => () => {},
    addKeybinding: () => () => {},
    rpc: async () => ({}),
    subscribe: () => subscribeHandle,
    composers: () => [],
  } as any;
  contribute(client);
  return Component;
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
  const snapshot = { id: agentId, ref: { id: agentId }, hostId: "h", metadata };
  const index = harness.clientState.agents.findIndex((agent: any) => agent.id === agentId);
  if (index >= 0) harness.clientState.agents[index] = snapshot;
  else harness.clientState.agents.push(snapshot);
};

const pressByLabel = async (renderer: any, label: string) => {
  const node = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === label)[0];
  expect(node, `missing pressable: ${label}`).toBeTruthy();
  await act(async () => { node.props.onPress(); });
};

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

test("GoalPill 胶囊：无快照/无目标/非 active/已归档一律隐藏；active 显示单行截断摘要", async () => {
  const Component = pillComponent("session-goal");
  expect(Component(pillProps())).toBeNull(); // 无快照
  setGoalSnapshot("agent-a", null);
  expect(Component(pillProps())).toBeNull(); // 无目标键
  setGoalSnapshot("agent-a", goalDoc({ active: false, status: "completed" }));
  expect(Component(pillProps())).toBeNull();
  setGoalSnapshot("agent-a", goalDoc({ archivedAt: 9 }));
  expect(Component(pillProps())).toBeNull();
  setGoalSnapshot("agent-a", goalDoc({ active: false, status: "deleted" }));
  expect(Component(pillProps())).toBeNull();

  setGoalSnapshot("agent-a", goalDoc());
  const pill = Component(pillProps());
  expect(pill.props.icon).toBe("Target");
  expect(pill.props.title).toBe("会话目标");
  expect(pill.props.label).toBe(goalPillLabel(goalDoc()));
  expect(pill.props.label.startsWith("目标 · ")).toBe(true);
  // 长目标单行截断（前缀 5 + 摘要 24 + 省略号 1）。
  const long = goalDoc({ text: "这是一个非常长的目标文本".repeat(10) });
  expect(goalPillLabel(long).length).toBeLessThanOrEqual(30);
  expect(goalPillLabel(long).endsWith("…")).toBe(true);
  // 多行目标折叠为单行。
  expect(goalPillLabel(goalDoc({ text: "第一行\n第二行" }))).toBe("目标 · 第一行 第二行");
});

test("GoalPill 胶囊：onPress 打开的弹层渲染真实 GoalPanel", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  const Component = pillComponent("session-goal");
  let PopoverContent: any;
  const pill = Component(pillProps({ openPopover: (Content: any) => { PopoverContent = Content; } }));
  pill.props.onPress();
  expect(PopoverContent).toBeTruthy();
  const renderer = await renderStructure(h(PopoverContent, panelProps()));
  expect(textsOf(renderer.toJSON()).join(" ")).toContain("完成统一会话工作台的全部实测验证");
  await unmountStructure(renderer);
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
  expect(texts).toContain("已续跑 2/30");
  await unmountStructure(renderer);
});

test("GoalPanel：wide 380 宽 / compact 全宽，读取中占位不闪烁", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  const wideRenderer = await renderStructure(h(GoalPanel, panelProps()));
  expect((wideRenderer.toJSON() as JsonNode).props.style.width).toBe(380);
  await unmountStructure(wideRenderer);
  const compactRenderer = await renderStructure(h(GoalPanel, panelProps({ layout: compact })));
  expect((compactRenderer.toJSON() as JsonNode).props.style.width).toBe("100%");
  await unmountStructure(compactRenderer);
  // 快照未到达：读取中占位。
  harness.clientState.agents = [];
  const loading = await renderStructure(h(GoalPanel, panelProps()));
  expect(textsOf(loading.toJSON()).join(" ")).toContain("正在读取会话目标");
  await unmountStructure(loading);
});

// ---------------------------------------------------------------------------
// GoalPanel 编辑态
// ---------------------------------------------------------------------------

test("GoalPanel 编辑：原地多行输入 + 通知开关默认开启；保存经 RPC update 携带 notify", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  harness.rpcImpls[goalControlRpc.name] = async (input: any) => {
    if (input?.action === "update") {
      const next = goalDoc({ text: input.text, revision: 3 });
      setGoalSnapshot("agent-a", next);
      return { goal: next };
    }
    return { goal: null };
  };
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  await pressByLabel(renderer, "编辑会话目标");
  const tree = renderer.toJSON();
  assertNoNestedButtons(tree);
  const input = renderer.root.findAll((n: any) => (n.type as string) === "TextInput")[0]!;
  expect(input.props.multiline).toBe(true);
  expect(input.props.value).toBe("完成统一会话工作台的全部实测验证");
  const toggle = renderer.root.findAll((n: any) => n.props?.accessibilityRole === "switch")[0]!;
  expect(toggle.props.accessibilityState.checked).toBe(true); // 默认开启
  // 修改文本并保存。
  await act(async () => { input.props.onChangeText("新的权威目标"); });
  await pressByLabel(renderer, "保存会话目标");
  const call = harness.rpcCalls.find((c) => c.name === goalControlRpc.name && c.input?.action === "update");
  expect(call?.input).toMatchObject({ agentId: "agent-a", text: "新的权威目标", notify: true });
  // 保存成功回到查看态，展示新目标。
  expect(textsOf(renderer.toJSON()).join(" ")).toContain("新的权威目标");
  await unmountStructure(renderer);
});

test("GoalPanel 编辑：关闭通知开关后保存 notify:false；保存失败展示脱敏错误不关闭", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  harness.rpcImpls[goalControlRpc.name] = async (input: any) => {
    if (input?.action === "update" && input.notify === false) return { goal: goalDoc({ text: input.text }) };
    throw new Error("通知发送失败 token=abcdefghijklmnop");
  };
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  await pressByLabel(renderer, "编辑会话目标");
  const toggle = renderer.root.findAll((n: any) => n.props?.accessibilityRole === "switch")[0]!;
  await act(async () => { toggle.props.onPress(); });
  expect(toggle.props.accessibilityState.checked).toBe(false);
  const input = renderer.root.findAll((n: any) => (n.type as string) === "TextInput")[0]!;
  await act(async () => { input.props.onChangeText("关闭通知的目标"); });
  await pressByLabel(renderer, "保存会话目标");
  const call = harness.rpcCalls.find((c) => c.input?.action === "update");
  expect(call?.input.notify).toBe(false);
  // 保存成功回到查看态；重新进入编辑（通知开关默认开启），保存 → 失败：脱敏错误展示，仍在编辑态。
  await pressByLabel(renderer, "编辑会话目标");
  const inputAgain = renderer.root.findAll((n: any) => (n.type as string) === "TextInput")[0]!;
  await act(async () => { inputAgain.props.onChangeText("会失败的目标"); });
  await pressByLabel(renderer, "保存会话目标");
  const texts = textsOf(renderer.toJSON()).join(" ");
  expect(texts).toContain("[REDACTED]");
  expect(texts).not.toContain("abcdefghijklmnop");
  expect(renderer.root.findAll((n: any) => (n.type as string) === "TextInput").length).toBe(1);
  await unmountStructure(renderer);
});

// ---------------------------------------------------------------------------
// GoalPanel 删除态
// ---------------------------------------------------------------------------

test("GoalPanel 删除：二次确认防误触；确认经 RPC delete 并关闭面板；取消回到查看态", async () => {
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
  await pressByLabel(renderer, "删除会话目标");
  // 第一步只进入确认态，绝不直接删除。
  expect(harness.rpcCalls.filter((c) => c.input?.action === "delete")).toHaveLength(0);
  const texts = textsOf(renderer.toJSON()).join(" ");
  expect(texts).toContain("确认删除");
  expect(texts).toContain("彻底退出目标模式");
  assertNoNestedButtons(renderer.toJSON());
  // 取消回到查看态。
  await pressByLabel(renderer, "取消删除");
  expect(textsOf(renderer.toJSON()).join(" ")).toContain("已续跑 2/30");
  // 再次删除并确认。
  await pressByLabel(renderer, "删除会话目标");
  await pressByLabel(renderer, "确认删除会话目标");
  expect(harness.rpcCalls.some((c) => c.input?.action === "delete")).toBe(true);
  expect(closed).toBe(1);
  await unmountStructure(renderer);
});

test("GoalPanel 删除失败：脱敏错误展示并回到查看态，不关闭面板", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  harness.rpcImpls[goalControlRpc.name] = async () => { throw new Error("宿主暂时不可写 password=hunter2hunter2"); };
  let closed = 0;
  const renderer = await renderStructure(h(GoalPanel, panelProps({ close: () => { closed += 1; } })));
  await pressByLabel(renderer, "删除会话目标");
  await pressByLabel(renderer, "确认删除会话目标");
  const texts = textsOf(renderer.toJSON()).join(" ");
  expect(texts).toContain("[REDACTED]");
  expect(texts).not.toContain("hunter2hunter2");
  expect(closed).toBe(0);
  expect(texts).toContain("已续跑 2/30"); // 回到查看态
  await unmountStructure(renderer);
});

// ---------------------------------------------------------------------------
// 结构卫生与设置屏
// ---------------------------------------------------------------------------

test("GoalPanel 结构卫生：查看/编辑/确认删除 × wide/compact 全状态按钮绝不嵌套按钮", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  for (const layout of [wide, compact]) {
    const view = await renderStructure(h(GoalPanel, panelProps({ layout })));
    assertCleanStructure(view.toJSON());
    assertNoNestedButtons(view.toJSON());
    await pressByLabel(view, "编辑会话目标");
    assertNoNestedButtons(view.toJSON());
    await pressByLabel(view, "返回目标详情");
    await pressByLabel(view, "删除会话目标");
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