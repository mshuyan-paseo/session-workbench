import { act } from "react-test-renderer";
import { createElement as h, Fragment } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import contribute from "../../index.client";
import { GoalPanel } from "../../client/goal/goal-panel";
import { goalPillSlot, type GoalPillSlot } from "../../client/goal/goal-view";
import { CHOICES_METADATA_KEY } from "../../shared/choices";
import { GOAL_METADATA_KEY, goalControlRpc, newGoalDoc } from "../../shared/goal/contracts";
import type { GoalDecisionState } from "../../shared/goal/runtime";

/**
 * 派单 223（R81）：顶栏胶囊按“是否要用户操作、是否常看”重排。
 *
 * 用户最终指定顺序：运行中的会话（宿主固定最前）→ 待确认 → 批注 → 需求 → 目标。
 * - 平时（目标自己会继续/无需用户处置）：待确认 → 批注 → 需求 → 目标（末位 session-goal）。
 * - 目标不会自己继续（blocked/stopped/conversing/paused/waiting_user）：待确认 → 批注 → 目标（session-goal-attention）→ 需求；
 * - 其余状态 running/waiting/resuming/verifying/waiting_retry/unknown 与 runtime 为空：仍在末位；
 * - 同一工厂注册两个目标位置，每个状态恰好一枚 ComposerPill；无目标/隐藏态两槽都不渲染。
 * - 纯函数 goalPillSlot 用 Record<GoalDecisionState, GoalPillSlot> 穷举全部状态（新增状态由 typecheck 强制补齐）。
 */
const theme = {
  colors: {
    surface0: "#000", surface1: "#111", surface2: "#222", foreground: "#fff", foregroundMuted: "#aaa",
    accent: "#0af", accentForeground: "#000", border: "#444", statusSuccess: "#0c0", statusWarning: "#fc0", statusDanger: "#f00",
  },
  fontSize: { base: 14, sm: 12 },
} as any;
const wide = { compact: false, platform: "web" } as any;

const GOAL_ATTENTION_ID = "session-goal-attention";
const GOAL_ID = "session-goal";
const EXPECTED_PILL_ORDER = ["choices-pending", "annotations", GOAL_ATTENTION_ID, "requirement-checklist", GOAL_ID];

beforeEach(() => {
  resetHarness();
  harness.rpcImpls[goalControlRpc.name] = async () => ({ goal: null });
});

const NOW = Date.now();

function goalDoc(patch: Record<string, unknown> = {}) {
  return { ...newGoalDoc("agent-a", "R81 顶栏胶囊按是否要用户操作、是否常看重排", NOW - 10_000), continuationCount: 2, ...patch };
}

function pendingCard(cardId: string) {
  return {
    cardId, inputKey: `key-${cardId}`, title: "R81 待确认卡片", mode: "multi", allowNote: false,
    groups: [], items: [{ id: "opt-a", label: "选项 A" }],
    actions: [{ id: "send", label: "发送", kind: "primary", submitsSelections: true }],
    createdAt: NOW, expiresAt: NOW + 600_000, submission: null, resolved: null,
  };
}

function choicesDoc(cards: Record<string, unknown>) {
  return { version: 1, agentId: "agent-a", nextSeq: Object.keys(cards).length + 1, archivedAt: null, updatedAt: NOW, cards };
}

/** 渲染统一入口注册的全部胶囊定义；同时记录解除回调。 */
function registerPills() {
  const defs: any[] = [];
  const released: string[] = [];
  const subscribeHandle = Object.assign(() => {}, { ready: Promise.resolve() });
  const client = {
    addComposerPillItem: (def: any) => { defs.push(def); return () => { released.push(def.id); }; },
    addAttachmentSource: () => () => {},
    addScreen: () => () => {},
    addCommandCenterItem: () => () => {},
    addAction: () => () => {},
    addKeybinding: () => () => {},
    addSlashCommand: () => () => {},
    addTimelineRenderer: () => () => {},
    addTimelineTransformer: () => () => {},
    rpc: async () => ({}),
    subscribe: () => subscribeHandle,
    composers: () => [],
  } as any;
  const cleanup = contribute(client);
  return { defs, released, cleanup };
}

const pillProps = (patch: Record<string, unknown> = {}) => ({
  agentId: "agent-a", workspaceId: "ws", theme, layout: wide,
  openPopover: () => {}, openScreen: () => {}, host: { id: "h", label: "H" }, ...patch,
});

function setAgentState(doc: Record<string, unknown> | null, status: string, choices?: Record<string, unknown>) {
  const metadata: Record<string, unknown> = { ...(doc ? { [GOAL_METADATA_KEY]: doc } : {}) };
  if (choices !== undefined) metadata[CHOICES_METADATA_KEY] = choices;
  harness.clientState.agents = [{ id: "agent-a", workspaceId: "ws", title: "t", status, backgroundWork: { count: 0 }, metadata }] as any;
}

function hostPills(renderer: any): any[] {
  return renderer.root.findAll((n: any) => n.type === "ComposerPill");
}

async function renderBoth(attention: any, rest: any) {
  const renderer = await renderStructure(h(Fragment, null, h(attention, { ...pillProps(), key: "attention" }), h(rest, { ...pillProps(), key: "rest" })));
  await act(async () => { await Promise.resolve(); });
  return renderer;
}

test("R81 纯函数: goalPillSlot 穷举全部 GoalDecisionState——停下五态在批注后需求前，其余可见态与 runtime 为空在末位", () => {
  expect(typeof goalPillSlot).toBe("function");
  const expected: Record<GoalDecisionState, GoalPillSlot> = {
    hidden: "none",
    paused: "attention",
    blocked: "attention",
    stopped: "attention",
    conversing: "attention",
    waiting_user: "attention",
    running: "rest",
    waiting: "rest",
    resuming: "rest",
    verifying: "rest",
    waiting_retry: "rest",
    unknown: "rest",
  };
  const allStates: GoalDecisionState[] = Object.keys(expected) as GoalDecisionState[];
  // 与 shared/goal/runtime.ts 的 GoalDecisionState 全集一一对应（新增状态必须同步更新位置映射与用例）。
  expect(allStates.sort()).toEqual([
    "blocked", "conversing", "hidden", "paused", "resuming", "running", "stopped", "unknown", "verifying", "waiting", "waiting_retry", "waiting_user",
  ]);
  expect(allStates).toHaveLength(12);
  for (const state of allStates) {
    expect(goalPillSlot({ state } as any), `state=${state}`).toBe(expected[state]);
  }
  expect(goalPillSlot(null)).toBe("rest");
  expect(goalPillSlot(undefined)).toBe("rest");
  expect(allStates.filter(state => goalPillSlot({ state } as any) === "attention").sort()).toEqual(["blocked", "conversing", "paused", "stopped", "waiting_user"]);
});

test("R81 注册与解除: 待确认 → 批注 → 目标（停下位）→ 需求 → 目标（末位），同一工厂两槽且 cleanup 全部解除", async () => {
  const { defs, released, cleanup } = registerPills();
  expect(defs.map(def => def.id)).toEqual(EXPECTED_PILL_ORDER);
  expect(defs.every(def => typeof def.Component === "function")).toBe(true);
  expect(defs.find(def => def.id === GOAL_ATTENTION_ID)!.title).toBe("会话目标");
  expect(defs.find(def => def.id === GOAL_ID)!.title).toBe("会话目标");
  // 同一工厂两次调用得到两个独立注册的组件（不同槽身份），不是两个手写实现。
  const attentionDef = defs.find(def => def.id === GOAL_ATTENTION_ID)!;
  const restDef = defs.find(def => def.id === GOAL_ID)!;
  expect(attentionDef.Component).not.toBe(restDef.Component);
  await cleanup();
  expect(released).toEqual(EXPECTED_PILL_ORDER);
});

test("R81 目标状态矩阵: 每个 GoalDecisionState 恰好一个目标胶囊且落在正确槽位（停下五态前位、其余末位；hidden/无目标两槽皆空）", async () => {
  const { defs } = registerPills();
  const Attention = defs.find(def => def.id === GOAL_ATTENTION_ID)!.Component;
  const Rest = defs.find(def => def.id === GOAL_ID)!.Component;
  expect(Attention).toBeTruthy();
  expect(Rest).toBeTruthy();

  // 无目标 / 无快照：两个目标位置都不显示。
  harness.clientState.agents = [] as any;
  let emptyBoth = await renderBoth(Attention, Rest);
  expect(hostPills(emptyBoth)).toHaveLength(0);
  await unmountStructure(emptyBoth);
  setAgentState(null, "running");
  emptyBoth = await renderBoth(Attention, Rest);
  expect(hostPills(emptyBoth)).toHaveLength(0);
  await unmountStructure(emptyBoth);
  // 隐藏态：已归档 / 已完成 / 已删除文档同样两槽皆空。
  for (const hiddenDoc of [goalDoc({ archivedAt: NOW }), goalDoc({ active: false, status: "completed" }), goalDoc({ active: false, status: "deleted" })]) {
    setAgentState(hiddenDoc, "running");
    emptyBoth = await renderBoth(Attention, Rest);
    expect(hostPills(emptyBoth), `hidden doc status=${hiddenDoc.status} active=${hiddenDoc.active}`).toHaveLength(0);
    await unmountStructure(emptyBoth);
  }

  const cases: Array<{ state: GoalDecisionState; slot: GoalPillSlot; status: string; doc: Record<string, unknown> | null; choices?: Record<string, unknown>; title: string; label?: string }> = [
    { state: "paused", slot: "attention", status: "running", doc: goalDoc({ paused: true }), title: "会话目标 · 已暂停", label: "已暂停" },
    { state: "blocked", slot: "attention", status: "idle", doc: goalDoc({ obstruction: { reason: "turn_failed", since: NOW - 1000 } }), title: "会话目标 · 受阻", label: "受阻" },
    { state: "stopped", slot: "attention", status: "idle", doc: goalDoc({ obstruction: { reason: "user_stopped", since: NOW - 1000 } }), title: "会话目标 · 已停", label: "已停" },
    { state: "conversing", slot: "attention", status: "running", doc: goalDoc({ obstruction: { reason: "network_timeout", since: NOW - 1000 } }), title: "会话目标 · 未运行", label: "未运行" },
    { state: "waiting_user", slot: "attention", status: "idle", doc: goalDoc(), choices: choicesDoc({ "r81-c1": pendingCard("r81-c1") }), title: "会话目标 · 等待你确认", label: "等待你确认" },
    { state: "running", slot: "rest", status: "running", doc: goalDoc(), title: "会话目标 · 运行中", label: "运行中" },
    { state: "waiting", slot: "rest", status: "idle", doc: goalDoc({ waitingLocal: true }), title: "会话目标 · 等待子会话", label: "等待子会话" },
    { state: "resuming", slot: "rest", status: "idle", doc: goalDoc({ resumeRequestedAt: NOW - 1000 }), title: "会话目标 · 续跑中", label: "续跑中" },
    { state: "verifying", slot: "rest", status: "idle", doc: goalDoc({ continuationIntent: { key: "r81-verify", turnId: "t-verify", at: NOW + 60_000, messageId: "session-workbench:goal-continue:r81:verify", text: "待发原文", action: "goal-continue" } }), title: "会话目标 · 核对中", label: "核对中" },
    { state: "waiting_retry", slot: "rest", status: "idle", doc: goalDoc({ retryPlan: { id: "r81-retry", at: NOW + 600_000, reason: "network_timeout", failures: 1, firstFailureAt: NOW - 1000, mode: "transient" } }), title: "会话目标 · 等待重试" },
    { state: "unknown", slot: "rest", status: "idle", doc: goalDoc({ lastTurn: { turnId: "t-unknown", outcome: "unknown", at: NOW - 1000 } }), title: "会话目标 · 状态未知", label: "状态未知" },
  ];

  for (const row of cases) {
    setAgentState(row.doc, row.status, row.choices);
    const expectAttention = row.slot === "attention";

    // 前位组件单独渲染：仅 attention 状态出现，且恰为一枚宿主 ComposerPill，文案/图标/打开面板能力保持原样。
    const onlyAttention = await renderStructure(h(Attention, pillProps()));
    await act(async () => { await Promise.resolve(); });
    const attentionPills = hostPills(onlyAttention);
    expect(attentionPills, `${row.state}: 前位渲染数量`).toHaveLength(expectAttention ? 1 : 0);
    if (expectAttention) {
      const pill = attentionPills[0];
      expect(pill.props.icon).toBe("Target");
      expect(pill.props.title).toBe(row.title);
      if (row.label !== undefined) expect(pill.props.label).toBe(row.label);
      else expect(pill.props.label).toMatch(/^\d{2}:\d{2} 续跑$/);
      expect(typeof pill.props.onPress).toBe("function");
    }
    await unmountStructure(onlyAttention);

    // 后位组件单独渲染：仅 rest 状态出现，且恰为一枚；runtime 为空按末位处理已由纯函数断言。
    const onlyRest = await renderStructure(h(Rest, pillProps()));
    await act(async () => { await Promise.resolve(); });
    const restPills = hostPills(onlyRest);
    expect(restPills, `${row.state}: 后位渲染数量`).toHaveLength(expectAttention ? 0 : 1);
    if (!expectAttention) {
      const pill = restPills[0];
      expect(pill.props.icon).toBe("Target");
      expect(pill.props.title).toBe(row.title);
      if (row.label !== undefined) expect(pill.props.label).toBe(row.label);
      else expect(pill.props.label).toMatch(/^\d{2}:\d{2} 续跑$/);
      expect(typeof pill.props.onPress).toBe("function");
    }
    await unmountStructure(onlyRest);

    // 宿主同时挂载两槽（真实注册形状）：任一时刻合计恰好一枚，绝无双胶囊。
    const both = await renderBoth(Attention, Rest);
    const all = hostPills(both);
    expect(all, `${row.state}: 两槽合计恰好一枚`).toHaveLength(1);
    expect(all[0].props.title).toBe(row.title);
    await unmountStructure(both);
  }
});

// ---------------------------------------------------------------------------
// R82（派单 226）：目标胶囊切槽位后桌面端旧槽位弹层自动关闭；手机底部抽屉保持打开实时刷新。
// 宿主 0.22.4 模块 3680：popover/popoverOpen 由每个注册项独立帧持有，胶囊组件返回 null 只让按钮消失、
// 不会关闭弹层；公开 API 只有 openPopover 与弹层 props.close，没有公开重锚定能力。
// ---------------------------------------------------------------------------
const goalPanelProps = (patch: Record<string, unknown> = {}) => ({
  agentId: "agent-a", workspaceId: "ws", theme, layout: wide,
  close: () => {}, openScreen: () => {}, host: { id: "h", label: "H" }, store: null, ...patch,
});
const refreshPanel = async (renderer: any, element: any) => {
  await act(async () => { renderer.update(element); });
};
const panelTexts = (renderer: any): string => textsOf(renderer.toJSON()).join(" ");
const pressPanelButton = async (renderer: any, label: string) => {
  const node = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === label)[0];
  expect(node, `missing pressable: ${label}`).toBeTruthy();
  await act(async () => { await node.props.onPress(); });
};
// textsOf 在 goal.structure 中定义；此处保持本文件自包含。
function textsOf(node: any, out: string[] = []): string[] {
  if (node == null) return out;
  if (typeof node === "string") { out.push(node); return out; }
  if (Array.isArray(node)) { for (const child of node) textsOf(child, out); return out; }
  for (const child of node.children ?? []) textsOf(child, out);
  return out;
}

test("R82 槽位归属: 目标胶囊两个注册槽位分别把自身 slot 作为 ownerSlot 交给 GoalPanel", async () => {
  const { defs } = registerPills();
  for (const row of [
    { id: GOAL_ID, slot: "rest", doc: goalDoc(), status: "running" },
    { id: GOAL_ATTENTION_ID, slot: "attention", doc: goalDoc({ paused: true }), status: "running" },
  ]) {
    setAgentState(row.doc, row.status);
    const Component = defs.find(def => def.id === row.id)!.Component;
    let Content: any = null;
    const renderer = await renderStructure(h(Component, pillProps({ openPopover: (fn: any) => { Content = fn; } })));
    const pill = hostPills(renderer)[0];
    expect(pill, `${row.id}: 对应状态应渲染唯一胶囊`).toBeTruthy();
    await act(async () => { pill.props.onPress(); });
    expect(typeof Content, `${row.id}: onPress 应调用宿主 openPopover`).toBe("function");
    const element = Content({ ...pillProps(), close: () => {} });
    expect(element.type, `${row.id}: 打开的必须是真实 GoalPanel`).toBe(GoalPanel);
    expect(element.props.store, `${row.id}: GoalPanel 仍接收实时 store`).toBeTruthy();
    expect(element.props.ownerSlot, `${row.id}: 槽位组件必须把自身注册槽位 ${row.slot} 交给面板作为 ownerSlot`).toBe(row.slot);
    await unmountStructure(renderer);
  }
});

test("R82 桌面末端→停下位: 运行中面板打开后目标暂停切槽，旧末位弹层自动关闭（close 恰一次）", async () => {
  setAgentState(goalDoc(), "running");
  const close = vi.fn();
  const element = () => h(GoalPanel, goalPanelProps({ layout: wide, ownerSlot: "rest", close }) as any);
  const renderer = await renderStructure(element());
  expect(panelTexts(renderer)).toContain("执行：运行中");
  expect(close, "打开后尚未切槽，不得误关").not.toHaveBeenCalled();
  // 宿主广播暂停后的目标文档：runtime 派生为 paused → 唯一胶囊移到停下位 attention。
  setAgentState(goalDoc({ paused: true }), "running");
  await refreshPanel(renderer, element());
  expect(panelTexts(renderer)).toContain("执行：已暂停");
  expect(close, "桌面端旧末位弹层必须自动关闭一次").toHaveBeenCalledTimes(1);
  // 同一状态再渲染（例如 store 通知）不得重复关闭。
  await refreshPanel(renderer, element());
  expect(close).toHaveBeenCalledTimes(1);
  await unmountStructure(renderer);
});

test("R82 桌面停下位→末端: 从第三位已暂停胶囊打开面板后目标恢复运行，旧停下位弹层自动关闭（close 恰一次）", async () => {
  setAgentState(goalDoc({ paused: true }), "running");
  const close = vi.fn();
  const element = () => h(GoalPanel, goalPanelProps({ layout: wide, ownerSlot: "attention", close }) as any);
  const renderer = await renderStructure(element());
  expect(panelTexts(renderer)).toContain("执行：已暂停");
  expect(close, "打开后仍在停下位，不得误关").not.toHaveBeenCalled();
  setAgentState(goalDoc(), "running");
  await refreshPanel(renderer, element());
  expect(panelTexts(renderer)).toContain("执行：运行中");
  expect(close, "桌面端第三位旧弹层必须自动关闭一次").toHaveBeenCalledTimes(1);
  await refreshPanel(renderer, element());
  expect(close).toHaveBeenCalledTimes(1);
  await unmountStructure(renderer);
});

test("R82 桌面外部隐藏: 目标被清除/归档导致 goal 不可见（activeSlot=none）时旧弹层自动关闭", async () => {
  setAgentState(goalDoc(), "running");
  const close = vi.fn();
  const element = () => h(GoalPanel, goalPanelProps({ layout: wide, ownerSlot: "rest", close }) as any);
  const renderer = await renderStructure(element());
  expect(close).not.toHaveBeenCalled();
  setAgentState(goalDoc({ archivedAt: NOW }), "running");
  await refreshPanel(renderer, element());
  expect(close, "goal 隐藏后 activeSlot=none 与旧 ownerSlot 不同，桌面端应自动关闭").toHaveBeenCalledTimes(1);
  await unmountStructure(renderer);
});

test("R82 手机/窄屏保持打开: 同一底部抽屉内运行中→已暂停→运行中实时刷新状态文案与主控按钮，绝不自动关闭", async () => {
  setAgentState(goalDoc(), "running");
  const close = vi.fn();
  const element = () => h(GoalPanel, goalPanelProps({ layout: { compact: true, platform: "ios" }, ownerSlot: "rest", close }) as any);
  const renderer = await renderStructure(element());
  expect(panelTexts(renderer)).toContain("执行：运行中");
  expect(panelTexts(renderer)).toContain("暂停");
  setAgentState(goalDoc({ paused: true }), "running");
  await refreshPanel(renderer, element());
  expect(panelTexts(renderer)).toContain("执行：已暂停");
  expect(panelTexts(renderer)).toContain("继续");
  expect(close, "compact 底部抽屉点暂停后保持打开，绝不调用 close").not.toHaveBeenCalled();
  setAgentState(goalDoc(), "running");
  await refreshPanel(renderer, element());
  expect(panelTexts(renderer)).toContain("执行：运行中");
  expect(panelTexts(renderer)).toContain("暂停");
  expect(close, "compact 底部抽屉点继续后保持打开，绝不调用 close").not.toHaveBeenCalled();
  await unmountStructure(renderer);
});

test("R82 报错保护（R2-G5-04）: 桌面清除成功但退出发送失败、目标已隐藏且面板报错时不被自动误关，用户点关闭按钮才关闭", async () => {
  setAgentState(goalDoc(), "running");
  const close = vi.fn();
  harness.rpcImpls[goalControlRpc.name] = async (input: any) => {
    if (input?.action === "delete") {
      // 宿主广播先于 RPC 失败返回：目标已删除（goal 不可见），退出指令发送失败。
      setAgentState(null, "running");
      throw new Error("目标已删除，但退出指令发送失败：宿主暂时不可用");
    }
    return { goal: null };
  };
  const renderer = await renderStructure(h(GoalPanel, goalPanelProps({ layout: wide, ownerSlot: "rest", close }) as any));
  await pressPanelButton(renderer, "清除会话目标");
  await pressPanelButton(renderer, "确认清除会话目标");
  const texts = panelTexts(renderer);
  expect(texts).toContain("目标已删除，但退出指令发送失败");
  expect(texts).not.toContain("正在读取会话目标");
  expect(close, "报错态必须保留弹层展示错误与关闭按钮，不得被桌面自动关闭").not.toHaveBeenCalled();
  const closeButton = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "关闭目标面板")[0];
  expect(closeButton, "报错态保留关闭按钮").toBeTruthy();
  await pressPanelButton(renderer, "关闭目标面板");
  expect(close, "只有用户主动点关闭按钮才关闭").toHaveBeenCalledTimes(1);
  await unmountStructure(renderer);
});
