import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { CHOICES_TOOL, choiceCardInputSchema } from "../../shared/choices.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import type { ChoiceService } from "./service.ts";

/**
 * 多选卡片工具（通道 A）：立即返回不阻塞执行器。execute 内只做 schema 校验 + 落盘，
 * 毫秒级完成，远低于 DSH MCP 60s / 宿主 tool.call 10min 超时。失败返回结构化脱敏错误。
 */
export function createChoiceTools(ensureService: (paseo: any) => Promise<ChoiceService>): AgentToolDefinition[] {
  const tool = defineAgentTool({
    name: CHOICES_TOOL,
    title: "向用户展示多选卡片",
    description:
      "需要用户从 ≥2 个离散条目中挑选或确认时调用，弹出可勾选卡片（替代长段文字）。items 为可选条目（id/label/默认勾选），actions 为动作按钮（至少一个 submitsSelections:true）。调用立即返回，卡片展示给用户后请用一句话告知用户去卡片上选择并结束本轮；用户提交后以 <session-workbench-choices submitted> 消息送达。工具不可用或失败时退回简短编号列表。",
    input: choiceCardInputSchema,
    async execute(input, context) {
      try {
        const parsed = choiceCardInputSchema.safeParse(input);
        if (!parsed.success) {
          const payload = { ok: false, error: sanitizeText(parsed.error.message) };
          return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
        }
        const service = await ensureService(context.paseo);
        const { cardId } = await service.createCard(context.agent.id, parsed.data);
        const payload = {
          ok: true,
          cardId,
          state: "awaiting_user",
          text: "多选卡片已展示给用户。请用一句话告知用户等待其在卡片上选择，然后结束本轮；用户提交后将以 <session-workbench-choices submitted> 消息送达。",
        };
        return { text: JSON.stringify(payload), structuredContent: payload };
      } catch (error) {
        const payload = { ok: false, error: sanitizeText(error) };
        return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
      }
    },
  });
  return [tool];
}
