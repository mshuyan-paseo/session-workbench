import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import {
  CHOICES_TOOL, RESOLVE_CHOICES_TOOL, choiceCardInputSchema, choiceResolveInputSchema,
  isChildSessionSignals,
} from "../../shared/choices.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import type { ChoiceService } from "./service.ts";

/** 实时核验用会话快照结构（兼容 agents.get 直返与 {agent} 包装/旧版 refresh）。 */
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
 * R50 第二层硬拦截：工具执行前实时读取宿主会话身份（优先 paseo.agents.get(agentId)；
 * 旧宿主 SDK 0.22.4 无 get 时回退同一权威快照 ref(agentId).refresh()）。无法核验/读取失败一律拒绝，
 * 命中任一子会话信号即直接返回 isError，零写盘、零元数据、零发送。
 */
async function guardMainSession(paseo: any, agentId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const agents = paseo?.agents;
    let raw: unknown;
    if (agents && typeof agents.get === "function") {
      raw = await agents.get(agentId);
    } else if (agents && typeof agents.ref === "function" && typeof agents.ref(agentId)?.refresh === "function") {
      raw = await agents.ref(agentId).refresh();
    } else {
      return { ok: false, error: "宿主未提供会话实时核验接口，已拒绝确认卡片操作" };
    }
    const agent = unwrapAgent(raw);
    if (!agent) return { ok: false, error: `会话 ${agentId} 不存在或无法实时核验身份，已拒绝确认卡片操作` };
    if (isChildSessionSignals({ labels: agent.labels, parentAgentId: agent.parentAgentId, parentAgent: agent.parentAgent })) {
      return {
        ok: false,
        error: "子会话不能向用户发起或处理确认卡片；请将需要用户确认、撤回或已解决的事项回报给父会话/主控，由主控直接代答或在主会话中发起/撤回卡片。",
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `会话身份实时核验失败，已拒绝确认卡片操作：${sanitizeText(error)}` };
  }
}

const MODE_LABEL: Record<string, string> = { multi: "多选卡片", single: "互斥单选卡片", text: "文字问答卡片" };

/**
 * R50 确认卡片工具：立即返回不阻塞执行器；execute 内先做实时子会话核验，再 schema 校验 + 落盘，
 * 毫秒级完成。失败返回结构化脱敏错误。同时提供 resolve_user_choices 按卡撤回/标已解决。
 */
export function createChoiceTools(ensureService: (paseo: any) => Promise<ChoiceService>): AgentToolDefinition[] {
  const tool = defineAgentTool({
    name: CHOICES_TOOL,
    title: "向用户展示确认卡片（多选/单选/纯文字问答）",
    description:
      "需要用户拍板、选择或回答时统一调用本工具弹出确认卡片：mode 默认 multi 多选（items/actions 兼容旧调用），single 为互斥单选（最多一个 defaultChecked:true），text 为纯文字问答（items 可省略或传 0–8 个快捷推荐答案，actions 省略默认主按钮「提交回答」）。三种模式均可用 allowNote/notePlaceholder 提供可选补充说明（text 默认强制输入框，noteRequired 默认 true）。卡片必须自包含且分层填写：title/hint/item.label/item.description 言简意赅、突出结论与核心取舍（默认一眼能选）；前因后果、背景前提与复杂利弊放进默认折叠的 detail（卡片 ≤2000 字、选项 ≤600 字），有推荐方案时设 recommended:true 并置顶，确保用户点开胶囊不翻聊天记录就能看懂并拍板。调用立即返回，发卡后可继续执行不依赖用户的其他任务或派生子会话，无需干等；用户提交后以 <session-workbench-choices submitted> 消息（含非空 note）送达。子会话禁用本工具。",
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
