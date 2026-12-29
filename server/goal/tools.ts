import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  GOAL_COMPLETE_VERIFY_RULE,
  GOAL_MARKDOWN_FORMAT_RULE,
  GOAL_ORIGINAL_ANCHOR_RULE,
  GOAL_UPDATE_SCOPE_RULE,
  SESSION_GOAL_CANCEL_TOOL,
  SESSION_GOAL_COMPLETE_TOOL,
  SESSION_GOAL_START_TOOL,
  SESSION_GOAL_UPDATE_TOOL,
} from "../../shared/goal/prompt.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import type { GoalEngine } from "./engine.ts";

/**
 * 目标模式更新/完成/取消工具（派单 73-A）：交互式根会话在 agent.open.before 始终附带
 * （真实宿主仅触发一次 open.before，中途激活的目标也要能更新/关闭）；
 * 无生效目标时由引擎确定性拒绝（fail-closed 零写入）。
 * execute 失败返回结构化错误（脱敏），绝不抛出未捕获异常。
 */
export function createGoalTools(engine: GoalEngine): AgentToolDefinition[] {
  const result = (payload: Record<string, unknown>, isError = false) => ({
    text: JSON.stringify(payload),
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  });
  const updateTool = defineAgentTool({
    name: SESSION_GOAL_UPDATE_TOOL,
    title: "更新会话目标（重新整理）",
    description: "用户提出新要求或补充、或你在执行中发现关键补充时调用，仅更新「当前阶段计划」，无法改写原始目标锚点（原始目标锚点是用户设定的只读长期方向，AI 不可改写）。text 为整理后的当前阶段计划完整正文（不是追加碎片，也不是新的原始目标）；changeNote 一句话说明本次变更。不得借更新删掉用户明确提出的要求或降低验收标准，确需取舍时先问用户。更新不会向会话发送变更消息。" + GOAL_ORIGINAL_ANCHOR_RULE + GOAL_UPDATE_SCOPE_RULE + GOAL_COMPLETE_VERIFY_RULE + GOAL_MARKDOWN_FORMAT_RULE,
    input: z.object({
      text: z.string().trim().min(1).max(8000),
      changeNote: z.string().trim().min(1).max(500),
    }).strict(),
    async execute(input, context) {
      try {
        const verdict = await engine.updateVerified(context.agent.id, input.text, input.changeNote, {
          parentAgentId: context.agent.parentAgentId,
          background: context.agent.background,
        });
        if (!verdict.ok) {
          const payload = { ok: false, reason: verdict.reason };
          return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
        }
        const restored = verdict.restored === true;
        const userRequested = verdict.userRequested === true;
        // 派单 143-B（R55）：明确告知是否恢复了循环并清零续跑次数；自主续跑触发的更新不恢复不清零。
        const message = restored
          ? "已更新当前阶段计划，原始目标锚点保持锁定不变；已按你的明确要求恢复目标循环并清零续跑次数"
          : userRequested
            ? "已更新当前阶段计划，原始目标锚点保持锁定不变；已按你的明确要求清零续跑计数并重新判定目标循环"
            : "已更新当前阶段计划，原始目标锚点保持锁定不变（本次不是用户在真实消息中要求继续，未恢复停止原因、未清零计数）";
        const payload = { ok: true, revision: verdict.goal.revision, restored, message };
        return { text: JSON.stringify(payload), structuredContent: payload };
      } catch (error) {
        const payload = { ok: false, error: sanitizeText(error) };
        return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
      }
    },
  });
  const completeTool = defineAgentTool({
    name: SESSION_GOAL_COMPLETE_TOOL,
    title: "标记会话目标完成",
    description: "会话目标全部完成并经实测验证后调用，关闭目标模式并隐藏目标胶囊。调用前必须先逐条核对不可变原始目标是否全部达成，不能只看当前阶段计划完成就关闭；原始目标锚点是只读长期依据，仍有原始目标缺口时严禁关闭。" + GOAL_COMPLETE_VERIFY_RULE + "仅目标生效时有效；无生效目标时确定性拒绝。派单 77（R24）：会话仍有未关闭需求时默认拒绝关闭（返回待处理精简列表）——请先逐条关闭需求；确需带未闭需求关闭时传 allowOpenRequirements: true 并附非空 openRequirementsReason 说明理由（返回留痕摘要）。",
    input: z.object({
      allowOpenRequirements: z.boolean().optional().describe("显式允许带未关闭需求关闭目标；必须同时附非空 openRequirementsReason"),
      openRequirementsReason: z.string().max(500).optional().describe("带未关闭需求关闭目标的一句话理由（留痕审计用）"),
    }).strict(),
    async execute(input, context) {
      try {
        const verdict = await engine.closeVerified(context.agent.id, "completed", {
          parentAgentId: context.agent.parentAgentId,
          background: context.agent.background,
        }, {
          allowOpenRequirements: input.allowOpenRequirements,
          openRequirementsReason: input.openRequirementsReason,
        });
        if (!verdict.ok) return result({ ok: false, reason: verdict.reason }, true);
        const payload: Record<string, unknown> = { ok: true, status: verdict.goal.status };
        if (verdict.openRequirementsOverride) {
          payload.message = `目标已关闭。留痕：仍有 ${verdict.openRequirementsOverride.openIds.length} 条未关闭需求（${verdict.openRequirementsOverride.openIds.join(", ")}），放行理由：${verdict.openRequirementsOverride.reason}`;
        }
        return result(payload);
      } catch (error) {
        return result({ ok: false, error: sanitizeText(error) }, true);
      }
    },
  });
  const cancelTool = defineAgentTool({
    name: SESSION_GOAL_CANCEL_TOOL,
    title: "取消会话目标",
    description: "用户取消或删除会话目标后调用，立即退出目标模式并停止续跑循环。仅目标生效时有效；无生效目标时确定性拒绝。",
    input: z.object({}).strict(),
    async execute(_input, context) {
      try {
        const verdict = await engine.closeVerified(context.agent.id, "cancelled", {
          parentAgentId: context.agent.parentAgentId,
          background: context.agent.background,
        });
        if (!verdict.ok) return result({ ok: false, reason: verdict.reason }, true);
        return result({ ok: true, status: verdict.goal.status });
      } catch (error) {
        return result({ ok: false, error: sanitizeText(error) }, true);
      }
    },
  });
  return [updateTool, completeTool, cancelTool];
}

/**
 * 目标模式启动工具（派单 63 返工 1 REQ-18）：交互式根会话始终注入。
 * 意图由 AI 判断；确定性边界全部在引擎 startVerified 内用程序完成
 * （根会话 / 无生效目标 / 本回合由真实用户消息触发），
 * 任何一项不过返回直白中文拒绝原因且不写入任何数据；execute 绝不抛出未捕获异常。
 */
export function createGoalStartTool(engine: GoalEngine): AgentToolDefinition {
  return defineAgentTool({
    name: SESSION_GOAL_START_TOOL,
    title: "启动会话目标模式",
    description: "当你理解用户希望你以目标模式持续执行时调用。text 为你充分理解用户目标后整理的完整目标正文（建议含目标、成功标准、关键约束，1–8000 字），不是用户原话摘抄；启动时 text 会同时锁存为只读原始目标锚点与初始当前阶段计划，之后 AI 只能更新当前阶段计划，无法改写原始目标锚点；rationale 一句话说明你为什么判断用户要以目标模式运行（必填，≤500 字，审计用）。插件程序核实：只允许交互式根会话、已有生效目标时拒绝（改用 session_goal_update）、本回合必须由真实用户消息触发（自主续跑/子会话通知/定时任务触发的回合拒绝）。" + GOAL_ORIGINAL_ANCHOR_RULE + GOAL_UPDATE_SCOPE_RULE + GOAL_COMPLETE_VERIFY_RULE + GOAL_MARKDOWN_FORMAT_RULE,
    input: z.object({
      text: z.string().trim().min(1).max(8000),
      rationale: z.string().trim().min(1).max(500),
    }).strict(),
    async execute(input, context) {
      try {
        const verdict = await engine.startVerified(context.agent.id, input.text, input.rationale, {
          parentAgentId: context.agent.parentAgentId,
          background: context.agent.background,
        });
        if (!verdict.ok) {
          const payload = { ok: false, reason: verdict.reason };
          return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
        }
        const payload = {
          ok: true,
          origin: "ai",
          revision: verdict.goal.revision,
          message: "目标已启动，text 已同时锁存为只读原始目标锚点与初始当前阶段计划。后续如需调整请调用 session_goal_update 仅更新当前阶段计划（无法改写原始目标锚点）；调用 session_goal_complete 前必须先逐条核对不可变原始目标是否全部达成，不能只看阶段计划完成就关闭；原始目标全部完成并经实测验证后调用 session_goal_complete 或输出 <!-- GOAL_COMPLETE --> 退出目标模式。",
        };
        return { text: JSON.stringify(payload), structuredContent: payload };
      } catch (error) {
        const payload = { ok: false, error: sanitizeText(error) };
        return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
      }
    },
  });
}
