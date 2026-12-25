import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { isChildSessionSignals } from "../../shared/choices.ts";
import { QA_ANSWERS_TOOL, qaAnswerInputSchema } from "../../shared/qa-answers.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import type { QaAnswerService } from "./service.ts";

interface LiveAgentSnapshot {
  id?: string;
  parentAgentId?: unknown;
  parentAgent?: unknown;
  labels?: Readonly<Record<string, unknown>> | null;
  background?: boolean;
}

function unwrapAgent(value: unknown): LiveAgentSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string") {
    const inner = record.agent;
    if (inner && typeof inner === "object") return inner as LiveAgentSnapshot;
  }
  return record as LiveAgentSnapshot;
}

/**
 * R122 第二层硬拦截：与 request_user_choices 同一实时身份核验。
 * 仅交互式顶层根会话可发布问答回答；任何子会话信号/无法核验/读取失败一律 isError，零写盘。
 */
async function guardQaMainSession(paseo: any, agentId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const agents = paseo?.agents;
    const ref = typeof agents?.ref === "function" ? agents.ref(agentId) : null;
    if (typeof ref?.refresh !== "function") {
      return { ok: false, error: "宿主未提供会话实时核验接口，已拒绝发布问答回答" };
    }
    const raw: unknown = await ref.refresh();
    const agent = unwrapAgent(raw);
    if (!agent) return { ok: false, error: `会话 ${agentId} 不存在或无法实时核验身份，已拒绝发布问答回答` };
    if (isChildSessionSignals({ labels: agent.labels, parentAgentId: agent.parentAgentId, parentAgent: agent.parentAgent })) {
      return {
        ok: false,
        error: "子会话不能发布问答回答到主控的问答面板；请将需要沉淀的问答回报给父会话/主控，由主控在交互式顶层根会话中调用 publish_qa_answer。",
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `会话身份实时核验失败，已拒绝发布问答回答：${sanitizeText(error)}` };
  }
}

const TOOL_DESCRIPTION = [
  "当用户明确提问、请教原理/取舍/方案对比，或通过聊天批注发问时，除正常回复外调用 publish_qa_answer，把「精炼问题 + 言简意赅、突出重点的极简 Markdown 回答」沉淀到「问答面板」供随时回看。",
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
        const guard = await guardQaMainSession(context.paseo, context.agent.id);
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
