/**
 * G2 runtime structure scenarios — 会话目标胶囊与 GoalPanel（canonical-v3 harness）。
 *
 * react-test-renderer 渲染真实组件树；宿主 SDK / react-native 由 scripts/ui-structure
 * 忠实替身经 vitest alias 提供。覆盖派单 52 §1：胶囊显隐（active 且未归档）、
 * 单行截断摘要、面板全文/状态/Provider/模型/续跑次数、原地编辑（默认开启通知开关、
 * operating 互斥、失败脱敏报错）、清除二次确认（运行中退出指令由服务端单测锁定）、
 * compact/wide 几何与按钮绝不嵌套按钮的结构卫生。
 */
import { act } from "react-test-renderer";
import { createElement as h } from "react";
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
import { goalPillLabel, goalViewFromMetadata } from "../../client/goal/goal-view";
import { GOAL_METADATA_KEY, goalControlRpc, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts";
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
    // L-5（派单 100-C）：底线 >=0.22.0 宿主必然提供 addSlashCommand，替身忠实补齐。
    addSlashCommand: () => () => {},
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

test("GoalPill 胶囊：无快照/无目标/非 active/已归档一律隐藏；active 显示单行截断摘要", async () => {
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
  expect(pill.title).toBe("会话目标");
  // REQ-17：胶囊文案含实时执行状态（harness 快照 status=running → 运行中）。
  expect(pill.label).toBe(goalPillLabel(goalDoc(), { state: "running", reason: null, recheckAt: null }));
  expect(pill.label.startsWith("目标 · ")).toBe(true);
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
  // 派单 86：编辑态不再渲染「编辑会话目标」内部标题（宿主弹层已有「会话目标」标题）。
  expect(textsOf(tree).join(" ")).not.toContain("编辑会话目标");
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
  // 派单 79 批注 1：保存失败保留用户编辑草稿不丢（输入框值仍为失败前的草稿）。
  expect(renderer.root.findAll((n: any) => (n.type as string) === "TextInput")[0]!.props.value).toBe("会失败的目标");
  await unmountStructure(renderer);
});

test("派单79批注：编辑态空白/纯空白输入禁用「保存目标」，有效输入恢复可用", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  await pressByLabel(renderer, "编辑会话目标");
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

test("派单79批注：编辑改字后点「取消」不保存——原目标完整保留，无 update RPC", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  await pressByLabel(renderer, "编辑会话目标");
  const input = renderer.root.findAll((n: any) => (n.type as string) === "TextInput")[0]!;
  await act(async () => { input.props.onChangeText("不应保存的草稿"); });
  await pressByLabel(renderer, "取消编辑会话目标");
  const texts = textsOf(renderer.toJSON()).join(" ");
  expect(texts).toContain("完成统一会话工作台的全部实测验证");
  expect(texts).not.toContain("不应保存的草稿");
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
  // 面板不崩：暂停按钮未切换，三正交按钮仍在。
  expect(renderer.root.findAll((n: any) => n.type === "Pressable" && n.props?.accessibilityLabel === "暂停目标模式").length).toBe(1);
  expect(renderer.root.findAll((n: any) => n.type === "Pressable" && n.props?.accessibilityLabel === "编辑会话目标").length).toBe(1);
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
  expect(textsOf(renderer.toJSON()).join(" ")).toContain("已续跑 2/30");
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
  expect(texts).toContain("已续跑 2/30"); // 回到查看态
  await unmountStructure(renderer);
});

// ---------------------------------------------------------------------------
// 结构卫生与设置屏
// ---------------------------------------------------------------------------

test("GoalPanel 结构卫生：查看/编辑/确认清除 × wide/compact 全状态按钮绝不嵌套按钮", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  for (const layout of [wide, compact]) {
    const view = await renderStructure(h(GoalPanel, panelProps({ layout })));
    assertCleanStructure(view.toJSON());
    assertNoNestedButtons(view.toJSON());
    await pressByLabel(view, "编辑会话目标");
    assertNoNestedButtons(view.toJSON());
    await pressByLabel(view, "取消编辑会话目标");
    await pressByLabel(view, "清除会话目标");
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

test("GoalPill 胶囊文案随实时执行状态变化：运行中/未运行（REQ-17）", async () => {
  const Component = pillComponent("session-goal");
  // running → 运行中。
  setGoalSnapshot("agent-a", goalDoc());
  expect((await pillNode(Component, pillProps())).label).toContain("运行中");
  // idle + 无 loop → 未运行（红色）。
  harness.clientState.agents[0] = { ...harness.clientState.agents[0], status: "idle" };
  expect((await pillNode(Component, pillProps())).label).toContain("未运行");
  // idle + loop.resuming 窗口内 → 接力中。
  setGoalSnapshot("agent-a", goalDoc({ loop: { state: "resuming", reason: null, since: Date.now(), attempts: 0, lastTurnId: null } }));
  harness.clientState.agents[0] = { ...harness.clientState.agents[0], status: "idle" };
  expect((await pillNode(Component, pillProps())).label).toContain("接力中");
});

test("GoalPanel 红色未运行：展示直白原因 + 恢复目标模式按钮，点击经 RPC resume（REQ-17 §3.3）", async () => {
  setGoalSnapshot("agent-a", goalDoc({ loop: { state: "stalled", reason: "user_stopped", since: 1, attempts: 0, lastTurnId: null } }));
  harness.clientState.agents[0] = { ...harness.clientState.agents[0], status: "idle" };
  harness.rpcImpls[goalControlRpc.name] = async (input: any) => {
    if (input?.action === "resume") return { goal: goalDoc({ loop: { state: "resuming", reason: null, since: Date.now(), attempts: 0, lastTurnId: null } }) };
    return { goal: null };
  };
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  const texts = textsOf(renderer.toJSON()).join(" ");
  expect(texts).toContain("执行：未运行");
  expect(texts).toContain(GOAL_STOP_REASON_LABEL.user_stopped);
  // 返工 1 §4：面板不再写死「你手动停止了会话」（切号场景下那句话是假的）。
  expect(texts).not.toContain("你手动停止了会话");
  assertNoNestedButtons(renderer.toJSON());
  // 派单 74 契约同步：红色 stalled 的主控按钮统一为「继续」（accessibilityLabel 继续目标模式）。
  await pressByLabel(renderer, "继续目标模式");
  expect(harness.rpcCalls.some(c => c.name === goalControlRpc.name && c.input?.action === "resume" && c.input?.agentId === "agent-a")).toBe(true);
  await unmountStructure(renderer);
});

test("GoalPanel 恢复失败：脱敏错误展示不吞异常（REQ-17 §3.3）", async () => {
  setGoalSnapshot("agent-a", goalDoc({ loop: { state: "stalled", reason: "turn_failed", since: 1, attempts: 3, lastTurnId: null } }));
  harness.clientState.agents[0] = { ...harness.clientState.agents[0], status: "idle" };
  harness.rpcImpls[goalControlRpc.name] = async () => { throw new Error("恢复失败 token=abcdefghijklmnop"); };
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  await pressByLabel(renderer, "继续目标模式");
  const texts = textsOf(renderer.toJSON()).join(" ");
  expect(texts).toContain("[REDACTED]");
  expect(texts).not.toContain("abcdefghijklmnop");
  await unmountStructure(renderer);
});

test("切会话不残留：胶囊与面板严格绑定当前 agentId（REQ-17 §3.4 结构测试）", async () => {
  const Component = pillComponent("session-goal");
  setGoalSnapshot("agent-a", goalDoc({ text: "会话甲的目标全文" }));
  setGoalSnapshot("agent-b", goalDoc({ agentId: "agent-b", text: "会话乙的目标全文" }));
  // 胶囊：两个会话各自文案，互不串。
  const pillA = await pillNode(Component, pillProps({ agentId: "agent-a" }));
  const pillB = await pillNode(Component, pillProps({ agentId: "agent-b" }));
  expect(pillA.label).toContain("会话甲的目标全文");
  expect(pillB.label).toContain("会话乙的目标全文");
  expect(pillB.label).not.toContain("会话甲");
  // 面板：先渲染甲（进入编辑态），再渲染乙必须回到乙的查看态，不残留甲的文本/编辑态。
  const panelA = await renderStructure(h(GoalPanel, panelProps({ agentId: "agent-a" })));
  await pressByLabel(panelA, "编辑会话目标");
  // 派单 86：编辑态以 TextInput 存在判定（「编辑会话目标」内部标题已移除）。
  expect(panelA.root.findAll((n: any) => (n.type as string) === "TextInput").length).toBe(1);
  await unmountStructure(panelA);
  const panelB = await renderStructure(h(GoalPanel, panelProps({ agentId: "agent-b" })));
  const textsB = textsOf(panelB.toJSON()).join(" ");
  expect(textsB).toContain("会话乙的目标全文");
  expect(textsB).not.toContain("会话甲的目标全文");
  expect(panelB.root.findAll((n: any) => (n.type as string) === "TextInput").length).toBe(0); // 非编辑态
  await unmountStructure(panelB);
});

// ---------------------------------------------------------------------------
// 返工 1 §1/§2：时间窗口自动重评估 / 外部 store 响应式
// ---------------------------------------------------------------------------

test("返工1 §1：接力窗口到期自动重渲染（可注入时钟/定时器），不再停留在「接力中」", async () => {
  vi.useFakeTimers();
  try {
    const Component = pillComponent("session-goal");
    const since = Date.now();
    setGoalSnapshot("agent-a", goalDoc({ loop: { state: "resuming", reason: null, since, attempts: 0, lastTurnId: null } }));
    harness.clientState.agents[0] = { ...harness.clientState.agents[0], status: "idle" };
    const renderer = await renderStructure(h(Component, pillProps()));
    const label = () => renderer.root.findAll((n: any) => n.type === "ComposerPill")[0].props.label;
    expect(label()).toContain("接力中");
    // 窗口到期前：快照/metadata 不变，仍接力中。
    await act(async () => { vi.advanceTimersByTime(29_000); });
    expect(label()).toContain("接力中");
    // 到期时刻：无任何快照/metadata 变化，recheckAt 定时器触发重渲染 → 未运行。
    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(label()).toContain("未运行");
    expect(label()).not.toContain("接力中");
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
  // 等待字段未知 + 无 loop → 未运行（红）。
  expect(textsOf(renderer.toJSON()).join(" ")).toContain("执行：未运行");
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

test("GoalPill 胶囊：origin ai 清楚标出 AI 根据你的消息启动，执行状态仍在（REQ-18）", async () => {
  const Component = pillComponent("session-goal");
  setGoalSnapshot("agent-a", goalDoc({ origin: "ai", rationale: "用户要求持续执行" }));
  const pill = await pillNode(Component, pillProps());
  expect(pill.label).toContain("AI 根据你的消息启动");
  expect(pill.label).toContain("运行中");
  expect(pill.label.startsWith("目标 · ")).toBe(true);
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
// 派单 79：操作栏置顶永不裁切 + 三正交按钮（编辑/暂停·继续/清除）+ 编辑白屏根治
// Codex 源码依据：Paseo 0.22.1 app.asar 中 Codex 目标命令只有 set/pause/resume/clear
// 四个正交操作，没有单独的「完成」命令；「完成」与「清除」（原「删除」）功能重复，面板移除「完成」。
// 服务端 goalControlRpc complete 动作与 AI session_goal_complete 工具保留（协议兼容）。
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

test("派单79：2000 字超长目标操作栏置顶——三正交按钮严格位于 ScrollView 之前（派单83：有 goal 根与正文 flex:1/minHeight:0，!goal 根 flexShrink:1 无 flex:1）", async () => {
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
    // 三个正交按钮在组件树中严格位于 ScrollView 之前（长目标绝不可能把按钮顶出视野）。
    for (const label of ["编辑会话目标", "暂停目标模式", "清除会话目标"]) {
      const idx = flat.findIndex((n) => n.props?.accessibilityLabel === label);
      expect(idx, `缺少按钮：${label}`).toBeGreaterThanOrEqual(0);
      expect(idx, `${label} 必须位于 ScrollView 之前`).toBeLessThan(scrollIndex);
    }
    // 冗余「完成」按钮已移除（Codex 四正交操作依据，见本节头注）。
    expect(flat.some((n) => n.props?.accessibilityLabel === "标记目标已完成")).toBe(false);
    // 官方 Icon：编辑 Pencil / 暂停 Pause / 清除 Trash2；CheckCircle2 不再出现。
    const icons = flat.filter((n) => n.type === "Icon").map((n) => n.props.name);
    for (const name of ["Pencil", "Pause", "Trash2"]) expect(icons).toContain(name);
    expect(icons).not.toContain("CheckCircle2");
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
      const next = goalDoc({ loop: { state: "stalled", reason: "user_paused", since: Date.now(), attempts: 0, lastTurnId: null } });
      setGoalSnapshot("agent-a", next);
      return { goal: next };
    }
    if (input?.action === "resume") {
      const next = goalDoc({ loop: { state: "resuming", reason: null, since: Date.now(), attempts: 0, lastTurnId: null } });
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
  setGoalSnapshot("agent-a", goalDoc({ loop: { state: "stalled", reason: "user_stopped", since: 1, attempts: 0, lastTurnId: null } }));
  harness.clientState.agents[0] = { ...harness.clientState.agents[0], status: "idle" };
  const stalled = await renderStructure(h(GoalPanel, panelProps()));
  // 只数宿主 Pressable 节点（复合组件 ActionButton 也携带同名 prop，避免重复计数）。
  expect(stalled.root.findAll((n: any) => n.type === "Pressable" && n.props?.accessibilityLabel === "继续目标模式").length).toBe(1);
  expect(stalled.root.findAll((n: any) => n.type === "Pressable" && n.props?.accessibilityLabel === "暂停目标模式").length).toBe(0);
  await unmountStructure(stalled);
});

test("派单79：面板仅 3 个正交按钮（编辑/暂停·继续/清除），无「完成」；RPC complete 动作保留（Codex 源码依据）", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  const flat = flattenTree(renderer.toJSON());
  // 查看态操作栏恰好 3 个按钮：编辑 / 暂停（running）/ 清除；「完成」与「清除」功能重复已移除「完成」。
  const buttons = flat.filter((n) => n.type === "Pressable" && n.props?.accessibilityRole === "button");
  expect(buttons.map((n) => n.props.accessibilityLabel)).toEqual(["编辑会话目标", "暂停目标模式", "清除会话目标"]);
  expect(flat.some((n) => n.props?.accessibilityLabel === "标记目标已完成")).toBe(false);
  await unmountStructure(renderer);
  // 协议向后兼容：服务端 goalControlRpc 的 complete 动作仍被共享 schema 接受，
  // AI session_goal_complete 工具与既有 RPC 调用方不受面板精简影响（引擎行为由 tests/goal 单测锁定）。
  expect(goalControlInputSchema.safeParse({ agentId: "agent-a", action: "complete" }).success).toBe(true);
});

test("派单86：编辑态三段骨架原地切换——保存/取消/保存后通知严格位于 ScrollView 之前、底部元信息位于 ScrollView 之后、TextInput 在 ScrollView 内（原生 scrollEnabled=false 无硬 maxHeight / web flex:1 minHeight 160），无内部标题", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  const insideScroll = (n: any) => { let p = n.parent; while (p) { if (p.type === "ScrollView") return true; p = p.parent; } return false; };
  // ---- 桌面 web 分支 ----
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  await pressByLabel(renderer, "编辑会话目标");
  const tree = renderer.toJSON() as JsonNode;
  assertNoNestedButtons(tree);
  const flat = flattenTree(tree);
  // 无「编辑会话目标」内部标题；状态/进度行仍在。
  expect(textsOf(tree).join(" ")).not.toContain("编辑会话目标");
  expect(textsOf(tree).join(" ")).toContain("已续跑 2/30");
  // 唯一 ScrollView，flex:1/minHeight:0，keyboardShouldPersistTaps=handled，testID=goal-panel-scroll。
  expect(renderer.root.findAll((n: any) => n.type === "ScrollView").length).toBe(1);
  const scrollIndex = flat.findIndex((n) => n.type === "ScrollView");
  expect(scrollIndex).toBeGreaterThan(0);
  const scroll = flat[scrollIndex];
  expect(scroll.props.style.flex).toBe(1);
  expect(scroll.props.style.minHeight).toBe(0);
  expect(scroll.props.keyboardShouldPersistTaps).toBe("handled");
  expect(scroll.props.testID).toBe("goal-panel-scroll");
  // web 编辑态 contentContainerStyle flexGrow:1（填满 440px 中间区）。
  expect(scroll.props.contentContainerStyle.flexGrow).toBe(1);
  // 顶部固定区 testID=goal-panel-header，严格位于 ScrollView 之前。
  const headerIndex = flat.findIndex((n) => n.props?.testID === "goal-panel-header");
  expect(headerIndex).toBeGreaterThanOrEqual(0);
  expect(headerIndex).toBeLessThan(scrollIndex);
  // 保存/取消/保存后通知严格位于 ScrollView 之前（同一排按钮槽原地切换）。
  for (const label of ["保存会话目标", "取消编辑会话目标", "保存后立即通知会话按新目标执行"]) {
    const idx = flat.findIndex((n) => n.props?.accessibilityLabel === label);
    expect(idx, `缺少按钮：${label}`).toBeGreaterThanOrEqual(0);
    expect(idx, `${label} 必须位于 ScrollView 之前`).toBeLessThan(scrollIndex);
    expect(insideScroll(renderer.root.findAll((n: any) => n.props?.accessibilityLabel === label)[0]!)).toBe(false);
  }
  // 通知开关 switch 角色，默认开启。
  const toggle = flat.find((n) => n.props?.accessibilityRole === "switch");
  expect(toggle?.props.accessibilityState.checked).toBe(true);
  // 底部元信息行 testID=goal-panel-meta，严格位于 ScrollView 之后。
  const metaIndex = flat.findIndex((n) => n.props?.testID === "goal-panel-meta");
  expect(metaIndex).toBeGreaterThan(scrollIndex);
  // TextInput 在 ScrollView 内；web 分支 flex:1/minHeight:160，无硬 maxHeight、无 scrollEnabled=false。
  const input = renderer.root.findAll((n: any) => (n.type as string) === "TextInput")[0]!;
  expect(insideScroll(input)).toBe(true);
  expect(input.props.style.flex).toBe(1);
  expect(input.props.style.minHeight).toBe(160);
  expect(input.props.style.maxHeight).toBeUndefined();
  expect(input.props.scrollEnabled).toBeUndefined();
  // 取消返回查看态：TextInput 卸载，ScrollView 仍挂载（零卸载/零重挂载）。
  await pressByLabel(renderer, "取消编辑会话目标");
  expect(renderer.root.findAll((n: any) => (n.type as string) === "TextInput").length).toBe(0);
  expect(renderer.root.findAll((n: any) => n.type === "ScrollView").length).toBe(1);
  await unmountStructure(renderer);
  // ---- 移动原生分支（Platform.OS !== web）----
  const prevOS = Platform.OS;
  (Platform as any).OS = "ios";
  try {
    const compactRenderer = await renderStructure(h(GoalPanel, panelProps({ layout: compact })));
    await pressByLabel(compactRenderer, "编辑会话目标");
    const compactInput = compactRenderer.root.findAll((n: any) => (n.type as string) === "TextInput")[0]!;
    // 原生端 scrollEnabled={false}、minHeight 120、无硬 maxHeight、无 flex:1（按内容自然撑高，滚动交由外层 ScrollView）。
    expect(compactInput.props.scrollEnabled).toBe(false);
    expect(compactInput.props.style.minHeight).toBe(120);
    expect(compactInput.props.style.maxHeight).toBeUndefined();
    expect(compactInput.props.style.flex).toBeUndefined();
    expect(insideScroll(compactInput)).toBe(true);
    expect(compactRenderer.root.findAll((n: any) => n.type === "ScrollView").length).toBe(1);
    // 铁律：原生端 contentContainerStyle 绝不设 flexGrow:1（防短目标误拉满 80% 屏高）。
    const compactScroll = compactRenderer.root.findAll((n: any) => n.type === "ScrollView")[0]!;
    expect(compactScroll.props.contentContainerStyle?.flexGrow).toBeUndefined();
    expect(textsOf(compactRenderer.toJSON()).join(" ")).not.toContain("编辑会话目标");
    await unmountStructure(compactRenderer);
  } finally {
    (Platform as any).OS = prevOS;
  }
});

test("派单74：goalPillLabel paused 态含已暂停（即使实时 running）", async () => {
  const pausedLoop = { state: "stalled" as const, reason: "user_paused" as const, since: Date.now(), attempts: 0, lastTurnId: null };
  const runtime = { state: "paused" as const, reason: "user_paused" as const, recheckAt: null };
  expect(goalPillLabel(goalDoc({ loop: pausedLoop }), runtime)).toContain("已暂停");
  expect(goalPillLabel(goalDoc({ loop: pausedLoop }), runtime).startsWith("目标 · ")).toBe(true);
  // AI 来源 + 暂停。
  const aiLabel = goalPillLabel(goalDoc({ origin: "ai", loop: pausedLoop }), runtime);
  expect(aiLabel).toContain("AI 根据你的消息启动");
  expect(aiLabel).toContain("已暂停");
  // 真实渲染：实时 running + user_paused → 胶囊已暂停（deriveGoalRuntime 最先判断）。
  const Component = pillComponent("session-goal");
  setGoalSnapshot("agent-a", goalDoc({ loop: pausedLoop })); // harness 快照 status=running
  const pill = await pillNode(Component, pillProps());
  expect(pill.label).toContain("已暂停");
});

// ---------------------------------------------------------------------------
// 派单 100-C SW-1：全屏目标编辑屏防丢草稿（audit-98-g2 SW-1 根治）
// GoalEditScreen 仅按 agentId 键控（移除 revision remount 键）；远程 revision 更新时
// 未修改草稿静默同步、已修改草稿保留并温和提示、本地保存成功后刷新基线并清空提示。
// 面板原地编辑（GoalPanel）布局与三态共用骨架零回归。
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

test("派单100-C SW-1: 面板原地编辑零回归——远程 revision+1 草稿保留，三态骨架与按钮槽原位不动", async () => {
  setGoalSnapshot("agent-a", goalDoc());
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  await pressByLabel(renderer, "编辑会话目标");
  const input = renderer.root.findAll((n: any) => (n.type as string) === "TextInput")[0]!;
  await act(async () => { input.props.onChangeText("面板未保存草稿"); });
  await act(async () => {
    setGoalSnapshot("agent-a", goalDoc({ text: "远程新正文", revision: 3 }));
    renderer.update(h(GoalPanel, panelProps()));
  });
  expect(renderer.root.findAll((n: any) => (n.type as string) === "TextInput")[0]!.props.value).toBe("面板未保存草稿");
  const flat = flattenTree(renderer.toJSON());
  for (const testID of ["goal-panel-header", "goal-panel-scroll", "goal-panel-meta"]) {
    expect(flat.some((n) => n.props?.testID === testID), `骨架缺 ${testID}`).toBe(true);
  }
  for (const label of ["保存会话目标", "取消编辑会话目标", "保存后立即通知会话按新目标执行"]) {
    expect(flat.some((n) => n.props?.accessibilityLabel === label), `按钮槽缺 ${label}`).toBe(true);
  }
  assertNoNestedButtons(renderer.toJSON());
  await unmountStructure(renderer);
});
