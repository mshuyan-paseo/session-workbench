import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { WAITING_USER_CONFIRM_TOOL, waitingUserConfirmInputSchema } from "../../shared/waiting-user.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import type { WaitingUserService } from "./service.ts";

/**
 * R50 轻量纯文字确认工具：立即返回不阻塞执行器。
 * - action:"wait" 登记一句简短摘要与可选过期小时数（若已有原生待确认请求则自动跳过防重）；
 * - action:"clear" 默认仅撤销纯文字确认，撤销指定多选卡片须显式传 cardId（不提供 scope:"all"）。
 */
export function createWaitingUserTools(
  ensureService: (paseo: any) => Promise<WaitingUserService>,
): AgentToolDefinition[] {
  const tool = defineAgentTool({
    name: WAITING_USER_CONFIRM_TOOL,
    title: "登记或撤销等待用户文字确认",
    description:
      "当无法继续推进、仅需用户用文字确认或补充说明时调用 action:\"wait\"（summary 为一句话摘要，ttlHours 1-168 默认 72）；若已有执行器原生提问工具（如 AskUserQuestion）并已使用，请勿重复调用。调用立即返回，随后用一句话告知用户并结束本轮。不再需要确认时调用 action:\"clear\"（默认仅撤销文字确认；撤销卡片需传 cardId）。",
    input: waitingUserConfirmInputSchema,
    async execute(input, context) {
      try {
        const parsed = waitingUserConfirmInputSchema.safeParse(input);
        if (!parsed.success) {
          const payload = { ok: false, error: sanitizeText(parsed.error.message) };
          return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
        }
        const service = await ensureService(context.paseo);
        if (parsed.data.action === "wait") {
          const res = await service.markTextConfirmation(context.agent.id, parsed.data.summary, parsed.data.ttlHours);
          const payload = res.skipped
            ? { ok: true, skipped: res.skipped, text: "当前会话已有原生待确认请求，无需重复登记。" }
            : { ok: true, state: "waiting_user", itemId: res.itemId, expiresAt: res.expiresAt, text: "已登记等待用户确认。请用一句话告知用户需要确认的内容并结束本轮。" };
          return { text: JSON.stringify(payload), structuredContent: payload };
        }
        const cleared = await service.clearByTool(context.agent.id, { cardId: parsed.data.cardId });
        const payload = {
          ok: true,
          removedCount: cleared.removedCount,
          remainingCount: cleared.remainingCount,
          text: cleared.removedCount > 0 ? "已撤销对应等待确认状态。" : "当前没有匹配的等待确认项。",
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
