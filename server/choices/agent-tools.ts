import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import {
  CHOICES_TOOL, RESOLVE_CHOICES_TOOL, CHOICE_TOPIC_ROUTING_GUIDANCE, choiceCardInputSchema, choiceResolveInputSchema,
  isChildSessionSignals, type ChoiceCardInput, type ChoiceResolveInput,
} from "../../shared/choices.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import type { ChoiceService } from "./service.ts";

/** R145：生产统一入口注入 QA v3 暂存/草稿撤回委托；独立旧嵌入方不注入时保持旧直写卡语义。 */
export interface ChoiceStageDelegateResult {
  ok: boolean;
  cardId?: string;
  stageId?: string;
  state?: string;
  topicIdHint?: string;
  error?: string;
}
export interface ChoiceStagedResolveResult {
  matched: boolean;
  alreadyResolved?: boolean;
  state?: string;
  resolved?: unknown;
}
export interface ChoiceToolDelegates {
  stageChoice?: (paseo: any, agentId: string, input: ChoiceCardInput) => Promise<ChoiceStageDelegateResult>;
  resolveStaged?: (paseo: any, agentId: string, input: ChoiceResolveInput) => Promise<ChoiceStagedResolveResult>;
}

/** 实时核验用会话快照结构（兼容 ref().refresh() 的 {agent} 包装与直接返回代理对象的结构化替身）。 */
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
 * R50 第二层硬拦截：工具执行前实时读取宿主会话身份。Paseo 0.22.4 的 PaseoApi.agents 只有
 * list/ref/create/subscribe（没有 get），ref(agentId).refresh() 是唯一权威新鲜快照入口。
 * 无法核验/读取失败一律拒绝，命中任一子会话信号即直接返回 isError，零写盘、零元数据、零发送。
 */
export interface MainSessionGuardOptions {
  /** 缺省沿用既有确认卡片文案；R162 mark_qa_topic 传入问答标记操作名，保持同一实时核验逻辑。 */
  operation?: string;
  childError?: string;
}

export async function guardMainSession(
  paseo: any,
  agentId: string,
  options: MainSessionGuardOptions = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  const operation = options.operation ?? "确认卡片操作";
  try {
    const agents = paseo?.agents;
    const ref = typeof agents?.ref === "function" ? agents.ref(agentId) : null;
    if (typeof ref?.refresh !== "function") {
      return { ok: false, error: `宿主未提供会话实时核验接口，已拒绝${operation}` };
    }
    const raw: unknown = await ref.refresh();
    const agent = unwrapAgent(raw);
    if (!agent) return { ok: false, error: `会话 ${agentId} 不存在或无法实时核验身份，已拒绝${operation}` };
    if (isChildSessionSignals({ labels: agent.labels, parentAgentId: agent.parentAgentId, parentAgent: agent.parentAgent })) {
      return {
        ok: false,
        error: options.childError ?? "子会话不能向用户发起或处理确认卡片；请将需要用户确认、撤回或已解决的事项回报给父会话/主控，由主控直接代答或在主会话中发起/撤回卡片。",
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `会话身份实时核验失败，已拒绝${operation}：${sanitizeText(error)}` };
  }
}

const MODE_LABEL: Record<string, string> = { multi: "多选卡片", single: "互斥单选卡片", text: "文字问答卡片" };

/**
 * R50 确认卡片工具：立即返回不阻塞执行器；execute 内先做实时子会话核验，再 schema 校验 + 落盘，
 * 毫秒级完成。失败返回结构化脱敏错误。同时提供 resolve_user_choices 按卡撤回/标已解决。
 */
export function createChoiceTools(ensureService: (paseo: any) => Promise<ChoiceService>, delegates: ChoiceToolDelegates = {}): AgentToolDefinition[] {
  const tool = defineAgentTool({
    name: CHOICES_TOOL,
    title: "向用户展示确认卡片（多选/单选/纯文字问答/行动确认）",
    description:
      "需要用户执行操作、线下配合（如切换代理节点、登录账号、修改本机配置、真机核验）、拍板、选择或补充信息时，必须调用 request_user_choices 弹出确认卡片，严禁只聊天文字提醒；标 waiting 前必须先发卡；纯外部自动等待无需用户操作保持 in_progress 并在 remaining 写明进度、勿标 waiting。mode 默认 multi 多选，single 互斥单选（允许仅 1 项，最多一个 defaultChecked:true），text 纯文字问答（items 可省略或 0–8 个快捷推荐答案，actions 省略默认「提交回答」）。行动确认用 single 仅 1 项：[{id:\"done\",label:\"我已完成，请继续\",recommended:true,defaultChecked:true}] + 主动作 confirm「确认并继续」(primary)，allowNote:true；已默认勾选，用户点一次确认即提交并唤醒主控，不要凑假选项，不要额外传 defer 次动作（v3 专注页底栏已自带本地「暂不处理」：仅退回主会话并保留待处理状态）；仅当确实需要向主控回传明确业务否定/跳过结果（如「今天不发」「取消」）时，才传对应业务 secondary 动作。三模式均支持 allowNote/notePlaceholder（text 默认强制输入框，noteRequired 默认 true）。内容精简：前因后果、背景与复杂利弊直接写在正常聊天回复正文里（问答专注页会自动完整展示在卡片上方），request_user_choices 只填精炼的 title/hint/item.label/item.description 简短说明；推荐方案 recommended:true 并置顶。调用立即返回，发卡后可继续执行不依赖用户的其他任务或派生子会话，无需干等；提交后以 <session-workbench-choices submitted> 消息（含非空 note）送达。" + CHOICE_TOPIC_ROUTING_GUIDANCE + "子会话禁用本工具。",
    input: choiceCardInputSchema,
    async execute(input, context) {
      try {
        const guard = await guardMainSession(context.paseo, context.agent.id);
        if (!guard.ok) {
          const payload = { ok: false, error: guard.error };
          return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
        }
        const parsed = choiceCardInputSchema.safeParse(input);
        if (!parsed.success) {
          const payload = { ok: false, error: sanitizeText(parsed.error.message) };
          return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
        }
        const service = await ensureService(context.paseo);
        if (delegates.stageChoice) {
          const staged = await delegates.stageChoice(context.paseo, context.agent.id, parsed.data);
          if (!staged.ok) {
            const payload = { ok: false, error: staged.error ?? "确认卡片暂存失败" };
            return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
          }
          const mode = parsed.data.mode;
          const modeLabel = MODE_LABEL[mode] ?? "确认卡片";
          const payload = {
            ok: true,
            cardId: staged.cardId,
            stageId: staged.stageId,
            mode,
            state: "staged",
            ...(staged.topicIdHint !== undefined ? { topicIdHint: staged.topicIdHint } : {}),
            text: `${modeLabel}已暂存：将在本轮正文结束后自动进入「问答」并附在原文下方；请用一句话告知用户稍候查看，随后可继续执行不依赖用户的其他任务或派生子会话。用户提交后将以 <session-workbench-choices submitted> 消息送达。`,
          };
          return { text: JSON.stringify(payload), structuredContent: payload };
        }
        const { cardId } = await service.createCard(context.agent.id, parsed.data);
        const mode = parsed.data.mode;
        const modeLabel = MODE_LABEL[mode] ?? "确认卡片";
        const payload = {
          ok: true,
          cardId,
          mode,
          state: "awaiting_user",
          text: `${modeLabel}已展示给用户。请用一句话告知用户去卡片处理；随后可继续执行不依赖用户的其他任务或派生子会话，无需干等。用户提交后将以 <session-workbench-choices submitted> 消息送达。`,
        };
        return { text: JSON.stringify(payload), structuredContent: payload };
      } catch (error) {
        const payload = { ok: false, error: sanitizeText(error) };
        return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
      }
    },
  });

  const resolveTool = defineAgentTool({
    name: RESOLVE_CHOICES_TOOL,
    title: "撤回或标记确认卡片已解决",
    description:
      "按 cardId 精准撤回/标记本会话的一张确认卡片（不影响其他待确认卡）：reason 可为 answered_in_chat（用户已在聊天直接答复）、withdrawn（默认，主动撤回）或 superseded（被新卡片取代），可附 note。已提交卡不可撤回；已撤回幂等；过期卡自动退场。子会话禁用本工具，应回报父会话/主控处理。",
    input: choiceResolveInputSchema,
    async execute(input, context) {
      try {
        const guard = await guardMainSession(context.paseo, context.agent.id);
        if (!guard.ok) {
          const payload = { ok: false, error: guard.error };
          return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
        }
        const parsed = choiceResolveInputSchema.safeParse(input);
        if (!parsed.success) {
          const payload = { ok: false, error: sanitizeText(parsed.error.message) };
          return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
        }
        const service = await ensureService(context.paseo);
        if (delegates.resolveStaged) {
          const stagedResult = await delegates.resolveStaged(context.paseo, context.agent.id, parsed.data);
          if (stagedResult.matched) {
            const payload = {
              ok: true,
              cardId: parsed.data.cardId,
              state: stagedResult.state ?? "resolved",
              resolved: stagedResult.resolved,
              ...(stagedResult.alreadyResolved ? { alreadyResolved: true } : {}),
              text: stagedResult.alreadyResolved ? "该暂存卡片此前已撤回（幂等）" : "已撤回本轮暂存草稿（未写入正式卡片）。",
            };
            return { text: JSON.stringify(payload), structuredContent: payload };
          }
        }
        const result = await service.resolve(context.agent.id, parsed.data);
        const payload = {
          ok: true,
          cardId: parsed.data.cardId,
          state: result.card.state,
          resolved: result.card.resolved,
          ...(result.alreadyResolved ? { alreadyResolved: true } : {}),
          text: result.alreadyResolved ? "卡片此前已撤回/标已解决（幂等，无重复写入）" : "已撤回该确认卡片并立即移出待确认计数。",
        };
        return { text: JSON.stringify(payload), structuredContent: payload };
      } catch (error) {
        const payload = { ok: false, error: sanitizeText(error) };
        return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
      }
    },
  });

  return [tool, resolveTool];
}
