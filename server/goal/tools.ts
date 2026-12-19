import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import { SESSION_GOAL_CANCEL_TOOL, SESSION_GOAL_COMPLETE_TOOL, SESSION_GOAL_START_TOOL } from "../../shared/goal/prompt.ts";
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

/**
 * 目标模式启动工具（派单 63 REQ-18）：交互式根会话始终注入。
 * 确定性核实全部在引擎 startVerified 内用程序完成（原话逐字 / 意图词 / 根会话），
 * 任何一项不过返回直白中文拒绝原因且不写入任何数据；execute 绝不抛出未捕获异常。
 */
export function createGoalStartTool(engine: GoalEngine): AgentToolDefinition {
  return defineAgentTool({
    name: SESSION_GOAL_START_TOOL,
    title: "启动会话目标模式（经核实）",
    description: "仅当用户在最新消息里明确要求以目标模式运行时调用。text 为目标全文（1–8000 字）；userQuote 必须是用户最新消息中表达该要求的原话片段（4–500 字，含「目标模式」、/goal 或 goal mode 之一）。插件程序核实原话逐字匹配、意图词与交互式根会话身份，任何不符都会拒绝且不写入。目标已存在时整体替换旧目标。",
    input: z.object({
      text: z.string().trim().min(1).max(8000),
      userQuote: z.string().trim().min(4).max(500),
    }).strict(),
    async execute(input, context) {
      try {
        const verdict = await engine.startVerified(context.agent.id, input.text, input.userQuote, {
          parentAgentId: context.agent.parentAgentId,
          background: context.agent.background,
        });
        if (!verdict.ok) {
          const payload = { ok: false, reason: verdict.reason };
          return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
        }
        const payload = {
          ok: true,
          origin: "ai-verified",
          revision: verdict.goal.revision,
          replaced: verdict.replaced,
          message: verdict.replaced ? "已替换旧目标" : "目标已启动",
        };
        return { text: JSON.stringify(payload), structuredContent: payload };
      } catch (error) {
        const payload = { ok: false, error: sanitizeText(error) };
        return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
      }
    },
  });
}
