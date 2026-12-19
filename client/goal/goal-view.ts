import { useAgent } from "@getpaseo/plugin/client";
import { GOAL_METADATA_KEY, goalDocSchema, type GoalDoc } from "../../shared/goal/contracts";
import { deriveGoalRuntime, GOAL_RUNTIME_LABEL, type GoalLiveSnapshot, type GoalRuntime } from "../../shared/goal/runtime";
import type { GoalLiveStore } from "./live-runtime";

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
  if (!parsed.success || parsed.data.agentId !== agentId) return null;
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
  if (!goal || !snapshot) return null;
  const extra = store?.get(agentId) ?? null;
  const live: GoalLiveSnapshot = {
    status: snapshot.status,
    backgroundWork: snapshot.backgroundWork ?? null,
    nextTurnPending: extra?.nextTurnPending,
    waitingOn: extra?.waitingOn,
    localWaitingOn: extra?.localWaitingOn,
  };
  return deriveGoalRuntime(goal, live, Date.now());
}

/** 胶囊文案：单行截断摘要 + 执行状态（派单 58 §3.3）。无 runtime 时退化为旧文案。 */
export function goalPillLabel(doc: GoalDoc, runtime?: GoalRuntime | null): string {
  const line = doc.text.replace(/\s+/g, " ").trim();
  const summary = line.length > 24 ? `${line.slice(0, 24)}…` : line;
  if (!runtime) return `目标 · ${summary}`;
  return `目标 · ${GOAL_RUNTIME_LABEL[runtime.state]} · ${summary}`;
}
