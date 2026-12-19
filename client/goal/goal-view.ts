import { useAgent } from "@getpaseo/plugin/client";
import { GOAL_METADATA_KEY, goalDocSchema, type GoalDoc } from "../../shared/goal/contracts";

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

/** 胶囊文案：单行截断摘要，完整全文在面板内展示。 */
export function goalPillLabel(doc: GoalDoc): string {
  const line = doc.text.replace(/\s+/g, " ").trim();
  const summary = line.length > 24 ? `${line.slice(0, 24)}…` : line;
  return `目标 · ${summary}`;
}