import { act } from "react-test-renderer";
import { createElement as h, Fragment } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import contribute from "../../index.client";
import { GoalPanel } from "../../client/goal/goal-panel";
import { createGoalLiveStore } from "../../client/goal/live-runtime";
import { ChoiceCardSurface } from "../../client/choices/choice-card";
import { CHOICES_METADATA_KEY } from "../../shared/choices";
import { GOAL_METADATA_KEY, goalControlRpc, newGoalDoc } from "../../shared/goal/contracts";

/**
 * 派单 196（R196）前端投影/无障碍结构红基线（真实组件树 + 真实 hooks）：
 *  - 缺陷 1：活跃目标 + 未回答卡片 + idle 无子会话时，目标胶囊必须显示「等待你确认」而非「续跑中」；
 *    同时兼容 useAgent snapshot.metadata 与 GoalLiveStore 全量快照 metadata，优选最新有效文档；
 *    running / waitingOn>0 仍分别显示运行中 / 等待子会话；recheckAt 到期自动重算恢复。
 *  - 缺陷 2：single 单选 Pressable 同步 accessibilityState={{ selected: checked, checked }}；复选保持 checked。
 */
const theme = {
  colors: {
    surface0: "#000", surface1: "#111", surface2: "#222", foreground: "#fff", foregroundMuted: "#aaa",
    accent: "#0af", accentForeground: "#000", border: "#444", statusSuccess: "#0c0", statusWarning: "#fc0", statusDanger: "#f00",
  },
  fontSize: { base: 14, sm: 12 },
} as any;
const wide = { compact: false, platform: "web" } as any;

beforeEach(() => {
  resetHarness();
  harness.rpcImpls[goalControlRpc.name] = async () => ({ goal: null });
});

function goalDoc(patch: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    ...newGoalDoc("agent-a", "R196 目标模式前端投影", now - 10_000),
    lastTurn: { turnId: "r196-turn", outcome: "completed", at: now - 1_000 },
    ...patch,
  };
}

function pendingCard(patch: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    cardId: "r196-c1", inputKey: "r196-key", title: "R196 待确认", mode: "multi", allowNote: false,
    groups: [], items: [{ id: "opt-a", label: "选项 A" }],
    actions: [{ id: "send", label: "发送", kind: "primary", submitsSelections: true }],
    createdAt: now, expiresAt: now + 600_000, submission: null, resolved: null,
    ...patch,
  };
}

function choicesDoc(cards: Record<string, unknown>, patch: Record<string, unknown> = {}) {
  return {
    version: 1, agentId: "agent-a", nextSeq: Object.keys(cards).length + 1,
    archivedAt: null, updatedAt: Date.now(), cards, ...patch,
  };
}

function agentSnapshot(metadata: Record<string, unknown>, patch: Record<string, unknown> = {}) {
  return { id: "agent-a", workspaceId: "ws", title: "t", status: "idle", backgroundWork: { count: 0 }, metadata, ...patch };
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
    addSlashCommand: () => () => {},
    addTimelineRenderer: () => () => {},
    addTimelineTransformer: () => () => {},
    rpc: async () => ({}),
    subscribe: () => subscribeHandle,
    composers: () => [],
  } as any;
  contribute(client);
  // 派单 223（R81）：目标胶囊拆为停下位与末位两个注册；这里取逻辑胶囊「会话目标」的两槽整体，
  // 任一状态恰好一个渲染，既有等待你确认/续跑中投影断言仍作用于真实注册组件。
  if (id === "session-goal") {
    const slots = ["session-goal-attention", "session-goal"].map(key => components[key]).filter(Boolean);
    return function GoalPillAnySlot(props: Record<string, unknown>) {
      return h(Fragment, null, ...slots.map((Component, index) => h(Component, { ...props, key: index })));
    };
  }
  return components[id];
}

const pillProps = (patch: Record<string, unknown> = {}) => ({
  agentId: "agent-a", workspaceId: "ws", theme, layout: wide,
  openPopover: () => {}, openScreen: () => {}, host: { id: "h", label: "H" }, ...patch,
});

function pillNode(renderer: any): any {
  return renderer.root.findAll((n: any) => n.type === "ComposerPill")[0];
}

function textsOf(node: any, out: string[] = []): string[] {
  if (node == null) return out;
  if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const child of node) textsOf(child, out); return out; }
  for (const child of node.children ?? []) textsOf(child, out);
  return out;
}

function fakeListPaseo(entries: any[] = []) {
  const observers: any[] = [];
  const paseo = {
    agents: {
      async list() {
        return {
          entries, pageInfo: { hasMore: false },
          subscription: {
            ready: Promise.resolve({ entries }), subscribe(ob: any) { observers.push(ob); return () => {}; }, release: async () => {},
          },
        };
      },
    },
  } as any;
  return { paseo, observers };
}

test("R196 缺陷1: GoalPill 经 useAgent snapshot.metadata 读取待确认卡片——idle 无子会话显示「等待你确认」，绝非「续跑中」", async () => {
  const Component = pillComponent("session-goal");
  harness.clientState.agents = [agentSnapshot({
    [GOAL_METADATA_KEY]: goalDoc(),
    [CHOICES_METADATA_KEY]: choicesDoc({ "r196-c1": pendingCard() }),
  })];
  const renderer = await renderStructure(h(Component, pillProps()));
  const pill = pillNode(renderer);
  expect(pill.props.label).toBe("等待你确认");
  expect(pill.props.label).not.toContain("续跑中");
  expect(pill.props.title).toContain("等待你确认");
  expect(pill.props.title).not.toContain("即将继续");
  await unmountStructure(renderer);
});

test("R196 缺陷1: running / waitingOn>0 优先保持运行中 / 等待子任务；waitingOn 归零回到「等待你确认」", async () => {
  const goal = goalDoc();
  const choices = choicesDoc({ "r196-c1": pendingCard() });
  // running：即使有待确认卡仍显示运行中。
  harness.clientState.agents = [agentSnapshot({ [GOAL_METADATA_KEY]: goal, [CHOICES_METADATA_KEY]: choices }, { status: "running" })];
  const running = await renderStructure(h(GoalPanel, { agentId: "agent-a", theme, layout: wide, close: () => {}, store: null } as any));
  expect(textsOf(running.toJSON()).join(" ")).toContain("执行：运行中");
  await unmountStructure(running);

  // waitingOn>0：经 GoalLiveStore 补齐实时等待字段 → 等待子任务（不能误报等待你确认）。
  // R111：真实宿主观察已可用，必须已有该会话 extra 快照（waitingOn:0 为确定事实）才可派生等待你确认；
  // 尚未拿到快照/重连窗口一律按状态未知处理，不再把 undefined 伪装成 0。
  const { paseo, observers } = fakeListPaseo([{ agent: { id: "agent-a", waitingOn: 0, localWaitingOn: 0, nextTurnPending: false } }]);
  const store = createGoalLiveStore(paseo);
  await store.start();
  harness.clientState.agents = [agentSnapshot({ [GOAL_METADATA_KEY]: goal, [CHOICES_METADATA_KEY]: choices }, { status: "idle" })];
  const panel = await renderStructure(h(GoalPanel, { agentId: "agent-a", theme, layout: wide, close: () => {}, store } as any));
  const text = () => textsOf(panel.toJSON()).join(" ");
  expect(text()).toContain("执行：等待你确认");
  await act(async () => {
    observers[0].update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "agent-a", waitingOn: 1, localWaitingOn: 0, nextTurnPending: false } } });
  });
  expect(text()).toContain("执行：等待子任务");
  expect(text()).not.toContain("等待你确认");
  await act(async () => {
    observers[0].update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "agent-a", waitingOn: 0, localWaitingOn: 0, nextTurnPending: false } } });
  });
  expect(text()).toContain("执行：等待你确认");
  await unmountStructure(panel);
  store.stop();
});

test("R196 缺陷1: GoalLiveStore 全量快照 metadata 同样可驱动等待你确认（useAgent metadata 缺失）", async () => {
  const choices = choicesDoc({ "r196-c1": pendingCard() });
  const { paseo } = fakeListPaseo([{ agent: { id: "agent-a", waitingOn: 0, localWaitingOn: 0, nextTurnPending: false, metadata: { [CHOICES_METADATA_KEY]: choices } } }]);
  const store = createGoalLiveStore(paseo);
  await store.start();
  // useAgent 投影仅含目标键，不含 choices metadata；必须由 GoalLiveStore 全量 metadata 补齐。
  harness.clientState.agents = [agentSnapshot({ [GOAL_METADATA_KEY]: goalDoc() }, { status: "idle" })];
  const panel = await renderStructure(h(GoalPanel, { agentId: "agent-a", theme, layout: wide, close: () => {}, store } as any));
  const text = textsOf(panel.toJSON()).join(" ");
  expect(text).toContain("执行：等待你确认");
  expect(text).not.toContain("即将继续");
  await unmountStructure(panel);
  store.stop();
});

test("R196 缺陷1: 两端 metadata 冲突时优选 updatedAt 最新的有效文档；损坏的较新值不覆盖有效状态", async () => {
  const now = Date.now();
  const olderSubmitted = choicesDoc({
    "r196-c1": pendingCard({
      submission: { action: "send", selectedIds: ["opt-a"], messageId: "m-old", submittedAt: now - 100, sendFailed: false },
    }),
  }, { updatedAt: now - 1000 });
  const newerPending = choicesDoc({ "r196-c1": pendingCard() }, { updatedAt: now });
  const { paseo, observers } = fakeListPaseo([{ agent: { id: "agent-a", waitingOn: 0, metadata: { [CHOICES_METADATA_KEY]: newerPending } } }]);
  const store = createGoalLiveStore(paseo);
  await store.start();
  // snapshot 较旧（已提交），store 较新（待确认）→ 选较新待确认 → 等待你确认。
  harness.clientState.agents = [agentSnapshot({ [GOAL_METADATA_KEY]: goalDoc(), [CHOICES_METADATA_KEY]: olderSubmitted }, { status: "idle" })];
  const p1 = await renderStructure(h(GoalPanel, { agentId: "agent-a", theme, layout: wide, close: () => {}, store } as any));
  expect(textsOf(p1.toJSON()).join(" ")).toContain("执行：等待你确认");
  await unmountStructure(p1);

  // store 较新为损坏值（无效）→ 不得覆盖 snapshot 的有效待确认状态。
  await act(async () => {
    observers[0].update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "agent-a", waitingOn: 0, metadata: { [CHOICES_METADATA_KEY]: { broken: true } } } } });
  });
  const validPendingSnapshot = choicesDoc({ "r196-c1": pendingCard() }, { updatedAt: now - 500 });
  harness.clientState.agents = [agentSnapshot({ [GOAL_METADATA_KEY]: goalDoc(), [CHOICES_METADATA_KEY]: validPendingSnapshot }, { status: "idle" })];
  const p2 = await renderStructure(h(GoalPanel, { agentId: "agent-a", theme, layout: wide, close: () => {}, store } as any));
  expect(textsOf(p2.toJSON()).join(" ")).toContain("执行：等待你确认");
  await unmountStructure(p2);

  // snapshot 更新为最新已提交 → 立刻恢复原续跑流转（不再等待你确认）。
  const newestSubmitted = choicesDoc({
    "r196-c1": pendingCard({
      submission: { action: "send", selectedIds: ["opt-a"], messageId: "m-new", submittedAt: now + 10, sendFailed: false },
    }),
  }, { updatedAt: now + 5000 });
  harness.clientState.agents = [agentSnapshot({ [GOAL_METADATA_KEY]: goalDoc(), [CHOICES_METADATA_KEY]: newestSubmitted }, { status: "idle" })];
  const p3 = await renderStructure(h(GoalPanel, { agentId: "agent-a", theme, layout: wide, close: () => {}, store } as any));
  const t3 = textsOf(p3.toJSON()).join(" ");
  expect(t3).not.toContain("等待你确认");
  expect(t3).toContain("即将继续");
  await unmountStructure(p3);
  store.stop();
});

test("R196 缺陷1: 提交/撤回/归档后恢复续跑流转；recheckAt 最早到期时刻自动重算，不卡死「等待你确认」", async () => {
  vi.useFakeTimers();
  try {
    const Component = pillComponent("session-goal");
    const now = Date.now();
    const pendingGoal = goalDoc();
    // 提交恢复。
    const submitted = choicesDoc({
      "r196-c1": pendingCard({
        submission: { action: "send", selectedIds: ["opt-a"], messageId: "m-s", submittedAt: now, sendFailed: false },
      }),
    }, { updatedAt: now + 1 });
    harness.clientState.agents = [agentSnapshot({ [GOAL_METADATA_KEY]: pendingGoal, [CHOICES_METADATA_KEY]: submitted })];
    let r = await renderStructure(h(Component, pillProps()));
    expect(pillNode(r).props.label).toBe("续跑中");
    await unmountStructure(r);
    // 撤回恢复。
    const resolved = choicesDoc({
      "r196-c1": pendingCard({ resolved: { at: now, reason: "answered_in_chat" } }),
    }, { updatedAt: now + 2 });
    harness.clientState.agents = [agentSnapshot({ [GOAL_METADATA_KEY]: pendingGoal, [CHOICES_METADATA_KEY]: resolved })];
    r = await renderStructure(h(Component, pillProps()));
    expect(pillNode(r).props.label).toBe("续跑中");
    await unmountStructure(r);
    // 归档恢复。
    const archived = choicesDoc({ "r196-c1": pendingCard() }, { archivedAt: now + 3, updatedAt: now + 3 });
    harness.clientState.agents = [agentSnapshot({ [GOAL_METADATA_KEY]: pendingGoal, [CHOICES_METADATA_KEY]: archived })];
    r = await renderStructure(h(Component, pillProps()));
    expect(pillNode(r).props.label).toBe("续跑中");
    await unmountStructure(r);
    // 过期：recheckAt 到点自动重算（不修改任何 metadata）。
    const expiry = Date.now() + 1_000;
    harness.clientState.agents = [agentSnapshot({
      [GOAL_METADATA_KEY]: pendingGoal,
      [CHOICES_METADATA_KEY]: choicesDoc({ "r196-c1": pendingCard({ expiresAt: expiry }) }, { updatedAt: now + 4 }),
    })];
    const live = await renderStructure(h(Component, pillProps()));
    expect(pillNode(live).props.label).toBe("等待你确认");
    await act(async () => { vi.advanceTimersByTime(900); });
    expect(pillNode(live).props.label).toBe("等待你确认");
    await act(async () => { vi.advanceTimersByTime(150); });
    expect(pillNode(live).props.label).toBe("续跑中");
    expect(pillNode(live).props.title).not.toContain("等待你确认");
    await unmountStructure(live);
  } finally {
    vi.useRealTimers();
  }
});

test("R196 缺陷2: single 单选 Pressable 同步 accessibilityState.selected/checked；复选保持仅 checked", async () => {
  const mkView = (patch: Record<string, unknown> = {}) => ({
    cardId: "r196-single", title: "单选无障碍", mode: "single", allowNote: false,
    groups: [], items: [{ id: "a", label: "选项 A" }, { id: "b", label: "选项 B" }],
    actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
    state: "awaiting", submission: null, resolved: null, createdAt: 1, expiresAt: Date.now() + 600_000, ...patch,
  });
  const renderer = await renderStructure(h(ChoiceCardSurface, {
    agentId: "agent-a", hostId: "h", view: mkView() as any, interactive: true, testID: "r196-single-card", theme, layout: wide,
  }));
  const radios = () => renderer.root.findAll((n: any) => n.type === "Pressable" && n.props.accessibilityRole === "radio");
  expect(radios().length).toBe(2);
  expect(radios()[0].props.accessibilityState).toEqual({ selected: false, checked: false });
  expect(radios()[1].props.accessibilityState).toEqual({ selected: false, checked: false });
  await act(async () => { radios()[0].props.onPress(); });
  expect(radios()[0].props.accessibilityState).toEqual({ selected: true, checked: true });
  expect(radios()[1].props.accessibilityState).toEqual({ selected: false, checked: false });
  await act(async () => { radios()[1].props.onPress(); });
  expect(radios()[0].props.accessibilityState).toEqual({ selected: false, checked: false });
  expect(radios()[1].props.accessibilityState).toEqual({ selected: true, checked: true });
  await unmountStructure(renderer);

  const multi = await renderStructure(h(ChoiceCardSurface, {
    agentId: "agent-a", hostId: "h",
    view: mkView({
      cardId: "r196-multi", mode: "multi",
      items: [{ id: "a", label: "选项 A", defaultChecked: true }, { id: "b", label: "选项 B" }],
    }) as any,
    interactive: true, testID: "r196-multi-card", theme, layout: wide,
  }));
  const boxes = () => multi.root.findAll((n: any) => n.type === "Pressable" && n.props.accessibilityRole === "checkbox");
  expect(boxes().length).toBe(2);
  expect(boxes()[0].props.accessibilityState).toEqual({ checked: true });
  expect(Object.prototype.hasOwnProperty.call(boxes()[0].props.accessibilityState, "selected")).toBe(false);
  await unmountStructure(multi);
});
