import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import { SESSION_GOAL_CANCEL_TOOL, SESSION_GOAL_COMPLETE_TOOL } from "../../shared/goal/prompt.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import type { GoalEngine } from "./engine.ts";

/**
 * 目标模式完成/取消工具：仅在 agent.open.before 按 capabilities 实际附带。
 * execute 失败返回结构化错误（脱敏），绝不抛出未捕获异常。
 */
export function createGoalTools(engine: GoalEngine): AgentToolDefinition[] {
  const result = (payload: Record<string, unknown>, isError = false) => ({
    text: JSON.stringify(payload),
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  });
  const completeTool = defineAgentTool({
    name: SESSION_GOAL_COMPLETE_TOOL,
    title: "标记会话目标完成",
    description: "会话目标全部完成并经实测验证后调用，关闭目标模式并隐藏目标胶囊。仅在确认目标达成时调用。",
    input: z.object({}).strict(),
    async execute(_input, context) {
      try {
        const { goal } = await engine.control({ agentId: context.agent.id, action: "complete" });
        return result({ ok: true, status: goal?.status ?? "completed" });
      } catch (error) {
        return result({ ok: false, error: sanitizeText(error) }, true);
      }
    },
  });
  const cancelTool = defineAgentTool({
    name: SESSION_GOAL_CANCEL_TOOL,
    title: "取消会话目标",
    description: "用户取消或删除会话目标后调用，立即退出目标模式并停止续跑循环。",
    input: z.object({}).strict(),
    async execute(_input, context) {
      try {
        const { goal } = await engine.control({ agentId: context.agent.id, action: "cancel" });
        return result({ ok: true, status: goal?.status ?? "cancelled" });
      } catch (error) {
        return result({ ok: false, error: sanitizeText(error) }, true);
      }
    },
  });
  return [completeTool, cancelTool];
}