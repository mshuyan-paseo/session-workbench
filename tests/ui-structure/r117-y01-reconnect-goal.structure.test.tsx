import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { GoalPanel } from "../../client/goal/goal-panel";
import { createGoalLiveStore } from "../../client/goal/live-runtime";
import { GOAL_METADATA_KEY, goalControlRpc, newGoalDoc } from "../../shared/goal/contracts";

/**
 * R117 复审 Y-01 红基线：真实挂载 GoalPanel（useGoalRuntime + useSyncExternalStore + 真实 createGoalLiveStore）。
 * 多页重连 hydration 中强制重渲染会退回 unknown；第 2 页同值返回后必须因可用性恢复通知重新渲染回真实等待态，
 * 不得因同值快照无字段变化而永久卡在「执行：状态未知」。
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
    ...newGoalDoc("agent-a", "R117 Y-01 多页重连同值恢复不得卡 unknown", now - 10_000),
    lastTurn: { turnId: "r117-y01-turn", outcome: "completed", at: now - 1_000 },
  };
}

function entry(id: string, fields: Record<string, unknown> = {}) {
  return { agent: { id, waitingOn: 0, localWaitingOn: 0, nextTurnPending: false, ...fields } };
}

function textsOf(node: any, out: string[] = []): string[] {
  if (node == null) return out;
  if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const child of node) textsOf(child, out); return out; }
  for (const child of node.children ?? []) textsOf(child, out);
  return out;
}

test("R117 Y-01 已挂载目标实时视图：多页重连中途强制重渲染显示 unknown，第 2 页同值返回后恢复真实等待态", async () => {
  harness.clientState.agents = [{
    id: "agent-a", workspaceId: "ws", title: "t", status: "idle",
    backgroundWork: { count: 0 },
    metadata: { [GOAL_METADATA_KEY]: completedGoal() },
  }] as any;
  const observers: any[] = [];
  let cursorCalls = 0;
  let releaseReconnectPage2: ((value: any) => void) | null = null;
  let releases = 0;
  const page1 = [entry("agent-a", { waitingOn: 2, pendingPermissions: [] }), entry("sibling-p1", { waitingOn: 0 })];
  const page2 = [entry("sibling-p2", { waitingOn: 3 })];
  const paseo = {
    agents: {
      async list(options: any) {
        if (options?.subscribe) {
          const snapshot = { requestId: "r117-y01-ui", subscriptionId: "r117-y01-ui-sub", entries: page1, pageInfo: { hasMore: true, nextCursor: "cursor-2" } };
          const subscription = {
            subscriptionId: "r117-y01-ui-sub",
            ready: Promise.resolve(snapshot),
            subscribe(observer: any) {
              observers.push(observer);
              observer.snapshot?.(snapshot);
              return () => {};
            },
            async release() { releases += 1; },
          };
          return { ...snapshot, subscription };
        }
        if (options?.page?.cursor === "cursor-2") {
          cursorCalls += 1;
          if (cursorCalls === 1) return { entries: page2, pageInfo: { hasMore: false, nextCursor: null } };
          return new Promise(resolve => { releaseReconnectPage2 = resolve as (value: any) => void; });
        }
        throw new Error(`unexpected page ${JSON.stringify(options)}`);
      },
    },
  } as any;
  const store = createGoalLiveStore(paseo, { baseDelayMs: 60_000, maxDelayMs: 60_000, warn: () => {} } as any);
  await store.start();
  const panelProps = () => ({ agentId: "agent-a", workspaceId: "ws", theme, layout: wide, close: () => {}, store } as any);
  const renderer = await renderStructure(h(GoalPanel, panelProps()));
  try {
    expect(store.isAvailable()).toBe(true);
    let text = textsOf(renderer.toJSON()).join(" ");
    expect(text).toContain("执行：等待子任务");
    expect(text).not.toContain("执行：状态未知");

    // 多页重连首屏到达：进入 hydration，旧对外快照失效并通知；组件应迅速回到状态未知。
    await act(async () => {
      observers[0].snapshot({ entries: [entry("agent-a", { waitingOn: 2, pendingPermissions: [] })], pageInfo: { hasMore: true, nextCursor: "cursor-2" } });
      await new Promise<void>(resolve => setImmediate(resolve));
    });
    expect(store.isAvailable()).toBe(false);
    expect(store.getSnapshot("agent-a")).toBeNull();
    // 模拟 hydration 中任意宿主/父级更新导致的中途重渲染（真实挂载组件再次 render）。
    await act(async () => {
      renderer.update(h(GoalPanel, panelProps()));
      await new Promise<void>(resolve => setImmediate(resolve));
    });
    text = textsOf(renderer.toJSON()).join(" ");
    expect(text).toContain("执行：状态未知");
    expect(text).not.toContain("执行：等待子任务");

    // 第 2 页返回，完整字段与重连前逐值相同；可用性 false→true 必须驱动已挂载视图恢复。
    expect(typeof releaseReconnectPage2).toBe("function");
    await act(async () => {
      releaseReconnectPage2!({ entries: page2.map(row => structuredClone(row)), pageInfo: { hasMore: false, nextCursor: null } });
      for (let i = 0; i < 8; i += 1) await new Promise<void>(resolve => setImmediate(resolve));
    });
    expect(store.isAvailable()).toBe(true);
    expect(store.getSnapshot("agent-a")?.waitingOn).toBe(2);
    expect(releases).toBe(0);
    text = textsOf(renderer.toJSON()).join(" ");
    expect(text).toContain("执行：等待子任务");
    expect(text).not.toContain("执行：状态未知");
    expect(text).not.toContain("即将继续");
  } finally {
    await unmountStructure(renderer);
    store.stop();
  }
});
