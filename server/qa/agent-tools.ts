import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { QA_ANSWERS_TOOL, qaAnswerInputSchema } from "../../shared/qa-answers.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import { guardQaPublishSession } from "./guards.ts";
import type { QaAnswerService } from "./service.ts";

const TOOL_DESCRIPTION = [
  "面对用户明确提问、请教原理/取舍/方案对比，或通过聊天批注发问时，除正常回复外，仅当回答可能被后续输出刷走时调用 publish_qa_answer：处于目标模式（含运行中或等待重试）、有在跑子会话/原生子代理/后台任务、有开放需求，或答完还要继续执行/输出后续消息时，把「精炼问题 + 言简意赅、突出重点的极简 Markdown 回答」发布到「问答面板」；用户标已读后该回答会从面板移除。",
  "纯问答答完即停在底部时不要调用 publish_qa_answer（避免徒增一次点「标已读」的负担）；每回合按真实上下文自检，中途新开目标模式、派出子会话或原生子代理、继续执行时按上条同步发卡。",
  "回答只用小标题/短列表/少量加粗，避免宽表格与大段原始日志；可选 summary 一句话结论、detail 折叠依据。",
  "新问答不传 answerId（生成 qa-N），补充完善传既有 answerId 原位更新并重标未读；不存在 answerId 明确报错。",
  "严禁把常规派单汇报、子会话回调、执行确认等非问答内容塞入面板；严禁子会话调用（仅交互式顶层根会话可用）。回答卡严禁代替待确认卡（request_user_choices）或用于绑定 waiting 需求。",
].join("");

export function createQaTools(ensureService: (paseo: any) => Promise<QaAnswerService>): AgentToolDefinition[] {
  const publishTool = defineAgentTool({
    name: QA_ANSWERS_TOOL,
    title: "发布 AI 回答到问答面板",
    description: TOOL_DESCRIPTION,
    input: qaAnswerInputSchema,
    async execute(input, context) {
      try {
        const guard = await guardQaPublishSession(context.paseo, context.agent.id);
        if (!guard.ok) {
          const payload = { ok: false, error: guard.error };
          return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
        }
        const parsed = qaAnswerInputSchema.safeParse(input);
        if (!parsed.success) {
          const payload = { ok: false, error: sanitizeText(parsed.error.message) };
          return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
        }
        const service = await ensureService(context.paseo);
        const result = await service.publish(context.agent.id, parsed.data);
        const payload = {
          ok: true,
          answerId: result.answerId,
          created: result.created,
          unreadCount: result.unreadCount,
          totalCount: result.totalCount,
        };
        return { text: JSON.stringify(payload), structuredContent: payload };
      } catch (error) {
        const payload = { ok: false, error: sanitizeText(error) };
        return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
      }
    },
  });
  return [publishTool];
}

export { createQaTools as createQaAnswerTools };
