import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import {
  QA_MARK_TOOL, qaMarkTopicInputSchema, type QaMarkTopicInput,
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

const TOOL_DESCRIPTION = [
  "仅当用户在主聊天区明确提问求知识/原理/排查结论/方案利弊对比，且需要专门阅读或回看你的实质解答、且本轮未发确认卡时，并且处于运行中的目标模式、或有正在运行/等待的子会话或后台任务（回答可能被后续消息刷走）时，才可调用 mark_qa_topic 标记该问答进入「问答」面板。",
  "纯问答答完即停在聊天底部时严禁调用 mark_qa_topic（避免无意义的标已读负担）；仅在处于运行中的目标模式或有在跑/等待子会话或后台任务、回答可能被后续消息刷走时才标记。",
  "严禁在以下场景调用：用户只是传达信息、追加需求、下指令、确认回执或普通反馈；或用户虽用「能不能 / 可不可以 / 帮我看看能不能…」等礼貌请求句式，但你已直接接受并开始执行，回复只是「通知一声已安排/已开始做」，用户无需阅读该回复来做决策或进一步回答。",
  "可选 title 只填精炼问题短标题（≤80字），可选 topicId 归并到既有 qa-N 话题；绝不抄写回答正文或摘要，正常回复照常输出，完整原文由程序从时间线提取归档。",
  "已调用 request_user_choices 或来自专注页追问的回合由程序自动入栏，无需再标记。子会话禁用本工具。",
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
