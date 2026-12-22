import { useEffect, useReducer, useSyncExternalStore } from "react";
import { useAgent } from "@getpaseo/plugin/client";
import { GOAL_METADATA_KEY, goalDocSchema, goalVisible, type GoalDoc } from "../../shared/goal/contracts";
import { decide, type GoalDecision, type GoalLiveSnapshot, type GoalRuntime } from "../../shared/goal/runtime";
import { EMPTY_GOAL_LIVE_STORE, type GoalLiveStore } from "./live-runtime";

/**
 * 目标视图的官方原生响应式读取：useAgent 选择器只取代理 metadata，
 * 宿主写入广播/重连水合即自动重渲染，零私有订阅生命周期。
 * 快照未到达（useAgent 返回 null）→ null（胶囊暂隐藏）；
 * 键缺失/损坏/归属不符 → null（fail-closed 隐藏，不泄露伪造状态）。
 */

/** 纯函数：从代理 metadata 派生目标文档（可单测）。 */
export function goalViewFromMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  agentId: string,
): GoalDoc | null {
  const raw = metadata?.[GOAL_METADATA_KEY];
  if (raw === undefined || raw === null) return null;
  const parsed = goalDocSchema.safeParse(raw);
  if (!parsed.success || parsed.data.agentId !== agentId || !goalVisible(parsed.data)) return null;
  return parsed.data;
}

export function useGoalView(agentId: string): GoalDoc | null {
  const metadata = useAgent(agentId, agent => agent.metadata);
  if (metadata === null) return null;
  return goalViewFromMetadata(metadata, agentId);
}

/**
 * 执行状态派生（派单 58 §3.1）：与服务端共用 deriveGoalRuntime。
 * 实时快照取 useAgent 全量投影（status/backgroundWork，宿主每次 agent_update 重渲染）；
 * waitingOn/localWaitingOn/nextTurnPending 由官方观察 store 补齐（useAgent 投影不含，
 * 见 live-runtime.ts 与 report-58 §一降级口径）。store 缺省时降级为仅 useAgent 字段。
 * 严格绑定当前 agentId：切会话不残留上一会话状态。
 */
export function useGoalRuntime(agentId: string, store?: GoalLiveStore | null): GoalRuntime | null {
  const goal = useGoalView(agentId);
  const snapshot = useAgent(agentId, agent => agent);
  // 返工 1 §2：经 useSyncExternalStore 响应式读取实时补充字段（store 更新即重渲染，
  // 同一 agentId 值未变化时引用稳定，React 自动 bail-out）。store 缺省用空 store 保证 hook 顺序。
  const activeStore = store ?? EMPTY_GOAL_LIVE_STORE;
  const extra = useSyncExternalStore(activeStore.subscribe, () => activeStore.getSnapshot(agentId));
  const [, forceRender] = useReducer((count: number) => count + 1, 0);
  const live: GoalLiveSnapshot | null = goal && snapshot ? {
    status: snapshot.status,
    backgroundWork: snapshot.backgroundWork ?? null,
    nextTurnPending: extra?.nextTurnPending,
    waitingOn: extra?.waitingOn,
    localWaitingOn: extra?.localWaitingOn,
    pendingPermissions: extra?.pendingPermissions,
  } : null;
  const runtime = decide({ doc: goal, live }, Date.now());
  // 返工 1 §1：按 recheckAt 设定时器，到点强制重渲染（接力窗口到期不再停留在「接力中」）；
  // 依赖变化或卸载时清理定时器。
  const recheckAt = runtime?.recheckAt ?? null;
  useEffect(() => {
    if (recheckAt === null) return;
    const timer = setTimeout(forceRender, Math.max(0, recheckAt - Date.now()));
    return () => clearTimeout(timer);
  }, [recheckAt]);
  return runtime;
}

/** 胶囊文案：单行截断摘要 + 执行状态（派单 58 §3.3；派单 74 含 paused「已暂停」，经 GOAL_RUNTIME_LABEL 统一承载）；
 * AI 自启目标清楚标出来源（派单 63 返工 1 §A）。无 runtime 时退化为旧文案。 */
export function goalPillLabel(doc: GoalDoc, runtime?: GoalRuntime | null): string {
  const line = doc.text.replace(/\s+/g, " ").trim();
  const summary = line.length > 24 ? `${line.slice(0, 24)}…` : line;
  const origin = (doc.origin ?? "user") === "ai" ? "AI 根据你的消息启动 · " : "";
  if (!runtime) return `目标 · ${origin}${summary}`;
  return `目标 · ${origin}${runtime.text} · ${summary}`;
}
