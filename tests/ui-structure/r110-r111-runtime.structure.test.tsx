import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { GoalPanel } from "../../client/goal/goal-panel";
import { ChoiceCardSurface } from "../../client/choices/choice-card";
import { createGoalLiveStore } from "../../client/goal/live-runtime";
import { GOAL_METADATA_KEY, goalControlRpc, newGoalDoc } from "../../shared/goal/contracts";
import { deriveChoiceCardView } from "../../shared/choices";

/**
 * 派单 240-R 红基线（真实组件树 + 真实 hooks）：
 *  - R111：目标实时 store 未取得该会话 extra 快照 / 订阅出错重连窗口，waitingOn/localWaitingOn/
 *    nextTurnPending/pendingPermissions 全为未知，绝不能当作确定的 0/false 误判为「即将继续」并
 *    显示「暂停」按钮槽；必须如实显示状态未知并切到「继续」恢复按钮。
 *  - R110：持久化 pending 的确认卡片视图不是「已提交」完成态，应显示独立发送中态且不给重试。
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

function completedGoal() {
  const now = Date.now();
  return {
    ...newGoalDoc("agent-a", "R111 未知实时字段不得误判续跑", now - 10_000),
    lastTurn: { turnId: "r111-turn", outcome: "completed", at: now - 1_000 },
  };
}

function setAgentSnapshot(status = "idle") {
  harness.clientState.agents = [{
    id: "agent-a", workspaceId: "ws", title: "t", status,
    backgroundWork: { count: 0 },
    metadata: { [GOAL_METADATA_KEY]: completedGoal() },
  }] as any;
}

function textsOf(node: any, out: string[] = []): string[] {
  if (node == null) return out;
  if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const child of node) textsOf(child, out); return out; }
  for (const child of node.children ?? []) textsOf(child, out);
  return out;
}

function labelsOf(renderer: any): string[] {
  return renderer.root.findAll((n: any) => typeof n.props?.accessibilityLabel === "string").map((n: any) => n.props.accessibilityLabel);
}

test("R111 未拿到 extra 快照：未知 waitingOn/localWaitingOn/nextTurnPending/pendingPermissions 不得当成 0/false 误判续跑与暂停按钮", async () => {
  setAgentSnapshot("idle");
  let rejectList!: (error: Error) => void;
  const paseo = {
    agents: {
      list() { return new Promise((_, reject) => { rejectList = reject; }); },
    },
  } as any;
  const store = createGoalLiveStore(paseo, {
    baseDelayMs: 60_000,
    maxDelayMs: 60_000,
    warn: () => {},
  } as any);
  const starting = store.start();
  rejectList(new Error("host subscribe unavailable"));
  await starting;
  const renderer = await renderStructure(h(GoalPanel, {
    agentId: "agent-a", workspaceId: "ws", theme, layout: wide, close: () => {}, store,
  } as any));
  try {
    const text = textsOf(renderer.toJSON()).join(" ");
    expect(text).toContain("执行：状态未知");
    expect(text).not.toContain("即将继续");
    expect(text).not.toContain("续跑中");
    const labels = labelsOf(renderer);
    expect(labels).toContain("继续目标模式");
    expect(labels).not.toContain("暂停目标模式");
  } finally {
    await unmountStructure(renderer);
    store.stop();
  }
});

test("R111 已建立订阅出错/重连窗口：立即退回未知并显示继续按钮；退避重建成功后恢复真实等待态", async () => {
  setAgentSnapshot("idle");
  const observers: any[] = [];
  let calls = 0;
  const paseo = {
    agents: {
      async list() {
        calls += 1;
        const attempt = calls;
        const entries = attempt === 1
          ? [{ agent: { id: "agent-a", waitingOn: 0, localWaitingOn: 0, nextTurnPending: false, pendingPermissions: [] } }]
          : [{ agent: { id: "agent-a", waitingOn: 2, localWaitingOn: 0, nextTurnPending: false, pendingPermissions: [] } }];
        return {
          entries,
          pageInfo: { hasMore: false },
          subscription: {
            ready: Promise.resolve({ entries }),
            subscribe(observer: any) { observers.push(observer); observer.snapshot?.({ entries }); return () => {}; },
            release: async () => {},
          },
        };
      },
    },
  } as any;
  const timers: Array<{ callback: () => void; ms: number; cancelled: boolean }> = [];
  const store = createGoalLiveStore(paseo, {
    baseDelayMs: 20,
    maxDelayMs: 80,
    setTimer: (callback: () => void, ms: number) => { const t = { callback, ms, cancelled: false }; timers.push(t); return t; },
    clearTimer: (handle: any) => { if (handle) handle.cancelled = true; },
    warn: () => {},
  } as any);
  try {
    await store.start();
    const renderer = await renderStructure(h(GoalPanel, {
      agentId: "agent-a", workspaceId: "ws", theme, layout: wide, close: () => {}, store,
    } as any));
    try {
      expect(textsOf(renderer.toJSON()).join(" ")).toContain("执行：即将继续");
      expect(labelsOf(renderer)).toContain("暂停目标模式");
      expect(typeof observers[0]?.error).toBe("function");
      await act(async () => {
        observers[0].error(new Error("subscription dropped"));
        await new Promise<void>(resolve => setImmediate(resolve));
      });
      let text = textsOf(renderer.toJSON()).join(" ");
      expect(text).toContain("执行：状态未知");
      expect(text).not.toContain("即将继续");
      expect(labelsOf(renderer)).toContain("继续目标模式");
      expect(labelsOf(renderer)).not.toContain("暂停目标模式");
      expect(timers.length).toBe(1);
      expect(timers[0]!.ms).toBe(20);
      await act(async () => {
        timers[0]!.callback();
        await new Promise<void>(resolve => setImmediate(resolve));
      });
      expect(calls).toBe(2);
      text = textsOf(renderer.toJSON()).join(" ");
      expect(text).toContain("执行：等待子任务");
      expect(labelsOf(renderer)).toContain("暂停目标模式");
    } finally {
      await unmountStructure(renderer);
    }
  } finally {
    store.stop();
  }
});

test("R110 pending 确认卡片视图：显示独立发送中态，不伪装「已提交」完成态、不提供失败重试", async () => {
  const now = Date.now();
  const stored: any = {
    cardId: "r110-c1",
    inputKey: "r110-key",
    title: "R110 发送中卡片",
    mode: "multi",
    allowNote: false,
    groups: [],
    items: [{ id: "opt-a", label: "选项 A" }, { id: "opt-b", label: "选项 B" }],
    actions: [{ id: "send", label: "确认", kind: "primary", submitsSelections: true }],
    createdAt: now - 1_000,
    expiresAt: now + 60_000,
    submission: {
      action: "send", selectedIds: ["opt-a"], note: "保留说明", messageId: "session-workbench:choices:agent-a:r110-c1",
      submittedAt: now - 500, delivery: "pending", sendFailed: false,
    },
    resolved: null,
  };
  const view: any = deriveChoiceCardView(stored, now, false);
  expect(view.state).toBe("sending");
  const renderer = await renderStructure(h(ChoiceCardSurface, {
    agentId: "agent-a", hostId: "h", view, interactive: true, testID: "r110-pending-card", theme, layout: wide,
  } as any));
  try {
    const text = textsOf(renderer.toJSON()).join(" ");
    expect(text).toContain("发送中");
    expect(text).toContain("选项 A");
    expect(text).toContain("保留说明");
    expect(text).not.toContain("已提交");
    expect(text).not.toContain("发送失败");
    expect(labelsOf(renderer)).not.toContain("重试");
    expect(labelsOf(renderer)).not.toContain("确认");
  } finally {
    await unmountStructure(renderer);
  }
});
