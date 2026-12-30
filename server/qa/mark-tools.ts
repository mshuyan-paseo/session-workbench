import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import {
  QA_MARK_CORE_RULES, QA_MARK_TOOL, qaMarkTopicInputSchema, type QaMarkTopicInput,
} from "../../shared/qa-contract.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import { guardMainSession } from "../choices/agent-tools.ts";

export interface QaMarkStageResult {
  ok: boolean;
  state?: string;
  title?: string;
  topicIdHint?: string;
  error?: string;
}

export type QaMarkStageDelegate = (paseo: unknown, agentId: string, input: QaMarkTopicInput) => Promise<QaMarkStageResult>;

/**
 * R246：与 buildQaMarkPrompt 共同逐字消费唯一权威源 QA_MARK_CORE_RULES，消除两处手抄漂移；
 * 本数组只保留工具描述特有的调用形态、title/topicId 说明与子会话禁用提示。
 */
const TOOL_DESCRIPTION = [
  `${QA_MARK_CORE_RULES.purpose}时，才可调用 mark_qa_topic 标记该问答进入「问答」面板。`,
  QA_MARK_CORE_RULES.banPure,
  `${QA_MARK_CORE_RULES.bannedScenes}${QA_MARK_CORE_RULES.mixedTurn}`,
  "可选 title 只填精炼问题短标题（≤80字），可选 topicId 归并到既有 qa-N 话题；完整原文由程序从时间线提取归档。",
  `${QA_MARK_CORE_RULES.autoIntake}${QA_MARK_CORE_RULES.noCopy}子会话禁用本工具。`,
].join("");

/**
 * R162：极简语义标记工具（零正文抄写）。
 * 仅交互式顶层根会话附着；执行前用与 request_user_choices 相同的实时 guardMainSession 硬拦截子会话，
 * 校验失败返回 isError 且零写盘。成功仅委托 QA v3 写入 qa-staged 标记，不点亮任何胶囊。
 */
export function createQaMarkTools(stageMark: QaMarkStageDelegate): AgentToolDefinition[] {
  const tool = defineAgentTool({
    name: QA_MARK_TOOL,
    title: "标记主聊真实问答进入问答面板",
    description: TOOL_DESCRIPTION,
    input: qaMarkTopicInputSchema,
    async execute(input, context) {
      try {
        const guard = await guardMainSession(context.paseo, context.agent.id, {
          operation: "问答标记操作",
          childError: "子会话不能调用 mark_qa_topic 标记问答入栏；请将真实用户提问、原文与需要沉淀的内容回报给父会话/主控处理。",
        });
        if (!guard.ok) {
          const payload = { ok: false, error: guard.error };
          return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
        }
        const parsed = qaMarkTopicInputSchema.safeParse(input);
        if (!parsed.success) {
          const payload = { ok: false, error: sanitizeText(parsed.error.message) };
          return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
        }
        const staged = await stageMark(context.paseo, context.agent.id, parsed.data);
        if (!staged.ok) {
          const payload = { ok: false, error: staged.error ?? "问答标记暂存失败" };
          return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
        }
        const payload = {
          ok: true,
          state: "staged",
          ...(staged.title !== undefined ? { title: staged.title } : {}),
          ...(staged.topicIdHint !== undefined ? { topicIdHint: staged.topicIdHint } : {}),
          text: "已标记：本轮正文结束后程序会自动从时间线提取完整原文收录进「问答」面板；请正常回复，无需抄写回答正文，用户提交确认卡时系统会自动送达。",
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
