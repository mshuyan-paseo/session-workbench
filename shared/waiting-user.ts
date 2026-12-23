import { z } from "zod";
import { CHOICES_TOOL, matchChoiceToolCall } from "./choices.ts";

/**
 * R50「等待用户确认」唯一共享契约、读侧纯函数与入站时间线解析（零 Node/RN 副作用）。
 *
 * 派单 158（第一段，不碰 shared/goal/**）：
 * - 唯一持久化位置：agent.metadata["session-workbench-waiting-user"]；
 * - 两大写入来源：未提交的多选卡片（card:<cardId>）+ 轻量纯文字确认工具 request_user_confirmation（prompt:<seq>）；
 * - 过期完全由读侧纯函数按时间判定，本段不落盘目标停机事实；
 * - 入站解析对照 Paseo 0.22.3 源码（envelope.js:293-366 / agent-manager.js:201-205 / sqlite-backend.js:144）：
 *   读取回合内全部入站消息，排除子会话通知、跨会话消息、定时任务、变更请求更新、续跑与卡片提交消息，
 *   仅清除确定早于真实用户消息的等待项（item.createdAt < 用户消息时间；同刻以时间线先后为准；判不出保留）。
 */

/** 官方 agent.metadata 中本模块独占的顶层键。 */
export const WAITING_USER_METADATA_KEY = "session-workbench-waiting-user";
/** 轻量纯文字确认工具名（符合宿主 ^[a-z][a-z0-9_]*$ ≤64）。 */
export const WAITING_USER_CONFIRM_TOOL = "request_user_confirmation";
/** 默认过期时间（小时），与多选卡片一致（1–168 可调）。 */
export const WAITING_USER_DEFAULT_TTL_HOURS = 72;
/** 单会话最多保留的等待项数。 */
export const WAITING_USER_MAX_ITEMS = 20;
/** 本插件所有合成发送消息（目标续跑/通知、卡片提交）的统一 messageId 前缀。 */
export const SESSION_WORKBENCH_MESSAGE_PREFIX = "session-workbench:";

const INBOUND_NON_USER_CALL_PREFIXES = [
  "paseo-agent-message:",
  "paseo-system:",
  "paseo-change-request:",
] as const;

const DELIVERED_PROMPT_TOOL_NAMES = new Set([
  "heartbeat",
  "agent_message",
  "agent_finished",
  "agent_errored",
  "agent_needs_permission",
  "agent_closed",
  "change_request_update",
]);

export const waitingUserItemSchema = z.object({
  id: z.string().min(1).max(96),
  kind: z.enum(["choice_card", "text_confirm"]),
  cardId: z.string().min(1).max(64).optional(),
  /** 仅用于同毫秒同刻时间线先后匹配（卡片取 choiceInputKey）。 */
  inputKey: z.string().min(1).max(8000).optional(),
  summary: z.string().trim().min(1).max(120),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
}).strict();
export type WaitingUserItem = z.output<typeof waitingUserItemSchema>;

export const waitingUserDocSchema = z.object({
  version: z.literal(1),
  agentId: z.string().min(1).max(256),
  nextSeq: z.number().int().positive(),
  updatedAt: z.number().int().nonnegative(),
  archivedAt: z.number().int().nonnegative().nullable(),
  items: z.array(waitingUserItemSchema).max(WAITING_USER_MAX_ITEMS),
}).strict();
export type WaitingUserDoc = z.output<typeof waitingUserDocSchema>;

export function newWaitingUserDoc(agentId: string): WaitingUserDoc {
  return { version: 1, agentId, nextSeq: 1, updatedAt: 0, archivedAt: null, items: [] };
}

/**
 * 轻量纯文字确认工具入参（派单 158 修订 #4）：
 * - action:"wait" 登记文字确认摘要（1–120 字）与可选 ttlHours（1–168，默认 72）；
 * - action:"clear" 默认仅撤销 text_confirm；撤销卡片必须显式传 cardId；不提供 scope:"all"。
 */
export const waitingUserConfirmInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("wait"),
    summary: z.string().trim().min(1).max(120),
    ttlHours: z.number().int().min(1).max(168).optional(),
  }).strict(),
  z.object({
    action: z.literal("clear"),
    cardId: z.string().trim().min(1).max(64).optional(),
    reason: z.string().trim().max(200).optional(),
  }).strict(),
]);
export type WaitingUserConfirmInput = z.output<typeof waitingUserConfirmInputSchema>;

/** 防御性解析：损坏、版本未知或 agentId 归属不符一律返回 null，绝不抛错。 */
export function parseWaitingUserDoc(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  agentId: string,
): WaitingUserDoc | null {
  if (!metadata || typeof metadata !== "object") return null;
  const raw = metadata[WAITING_USER_METADATA_KEY];
  if (raw === undefined || raw === null) return null;
  const parsed = waitingUserDocSchema.safeParse(raw);
  if (!parsed.success || parsed.data.agentId !== agentId) return null;
  return parsed.data;
}

export interface ActiveWaitingUserView {
  count: number;
  summary: string;
  since: number;
  nextExpiryAt: number;
  allExpireAt: number;
  items: WaitingUserItem[];
}

/** 读侧纯函数：按当前时间派生有效等待视图（归档或全部过期返回 null）。 */
export function deriveActiveWaitingUser(
  doc: WaitingUserDoc | null | undefined,
  now: number,
): ActiveWaitingUserView | null {
  if (!doc || doc.archivedAt !== null) return null;
  const active = doc.items.filter(item => item.expiresAt > now);
  if (active.length === 0) return null;
  let newest = active[0]!;
  let since = active[0]!.createdAt;
  let nextExpiryAt = active[0]!.expiresAt;
  let allExpireAt = active[0]!.expiresAt;
  for (const item of active) {
    if (item.createdAt >= newest.createdAt) newest = item;
    if (item.createdAt < since) since = item.createdAt;
    if (item.expiresAt < nextExpiryAt) nextExpiryAt = item.expiresAt;
    if (item.expiresAt > allExpireAt) allExpireAt = item.expiresAt;
  }
  return {
    count: active.length,
    summary: newest.summary,
    since,
    nextExpiryAt,
    allExpireAt,
    items: active,
  };
}

export interface ExpiredWaitingUserView {
  expiredAt: number;
  count: number;
}

/**
 * 读侧纯函数：判断等待文档是否处于“存在未处理项且全部已自然过期”态（供第二段 decide 消费）。
 * 已归档、无项、或仍有活跃未过期项时均返回 null。
 */
export function deriveExpiredWaitingUser(
  doc: WaitingUserDoc | null | undefined,
  now: number,
): ExpiredWaitingUserView | null {
  if (!doc || doc.archivedAt !== null || doc.items.length === 0) return null;
  if (doc.items.some(item => item.expiresAt > now)) return null;
  const expiredAt = doc.items.reduce((max, item) => Math.max(max, item.expiresAt), 0);
  return { expiredAt, count: doc.items.length };
}

/** 兼容 Paseo 0.22.3 TimelineEntry 的最小结构视图。 */
export interface WaitingTimelineEntry {
  turnId?: string | null;
  seqStart?: number;
  seq?: number;
  timestamp?: string | null;
  item?: {
    type?: string;
    text?: unknown;
    messageId?: unknown;
    clientMessageId?: unknown;
    callId?: unknown;
    name?: unknown;
    mcp?: { server?: unknown; tool?: unknown };
    detail?: { input?: unknown };
  } | null;
}

export interface TurnInboundMessage {
  kind: "user" | "plugin" | "non-user";
  messageId: string | null;
  clientMessageId: string | null;
  /** 宿主时间线 ISO 毫秒时间戳（sqlite-backend.js:144 new Date().toISOString()），解析失败为 null。 */
  timestampMs: number | null;
  /** 时间线单调序号（seqStart ?? seq），缺失为 null。 */
  seq: number | null;
  /** 在当前时间线条目列表中的索引（保持时间线先后顺序）。 */
  index: number;
}

function parseEntryTimestampMs(timestamp: unknown): number | null {
  if (typeof timestamp !== "string" || !timestamp.trim()) return null;
  const ms = Date.parse(timestamp);
  return Number.isFinite(ms) ? ms : null;
}

function entrySeqOf(entry: WaitingTimelineEntry): number | null {
  if (typeof entry.seqStart === "number" && Number.isFinite(entry.seqStart)) return entry.seqStart;
  if (typeof entry.seq === "number" && Number.isFinite(entry.seq)) return entry.seq;
  return null;
}

/**
 * 扫描时间线切片中的全部入站消息（按时间线顺序，不只看最后一条）。
 * 对照 Paseo 0.22.3 源码（envelope.js:293-366 / agent-manager.js:201-205）：
 * - user_message 且无本插件前缀 → user（真实用户消息）
 * - user_message 且 messageId/clientMessageId 带 session-workbench: 前缀 → plugin（目标续跑/通知/卡片提交）
 * - tool_call 且 callId 以 paseo-agent-message:/paseo-system:/paseo-change-request: 开头（或命中宿主投递工具名）→ non-user
 */
export function extractTurnInboundMessages(entries: readonly WaitingTimelineEntry[]): TurnInboundMessage[] {
  const out: TurnInboundMessage[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const item = entry?.item;
    if (!item || typeof item !== "object") continue;
    if (item.type === "user_message") {
      const messageId = typeof item.messageId === "string" ? item.messageId : null;
      const clientMessageId = typeof item.clientMessageId === "string" ? item.clientMessageId : null;
      const isPlugin = Boolean(
        messageId?.startsWith(SESSION_WORKBENCH_MESSAGE_PREFIX)
        || clientMessageId?.startsWith(SESSION_WORKBENCH_MESSAGE_PREFIX),
      );
      out.push({
        kind: isPlugin ? "plugin" : "user",
        messageId,
        clientMessageId,
        timestampMs: parseEntryTimestampMs(entry.timestamp),
        seq: entrySeqOf(entry),
        index,
      });
      continue;
    }
    if (item.type === "tool_call") {
      const callId = typeof item.callId === "string" ? item.callId : "";
      const name = typeof item.name === "string" ? item.name : "";
      if (
        INBOUND_NON_USER_CALL_PREFIXES.some(prefix => callId.startsWith(prefix))
        || DELIVERED_PROMPT_TOOL_NAMES.has(name)
      ) {
        out.push({
          kind: "non-user",
          messageId: null,
          clientMessageId: null,
          timestampMs: parseEntryTimestampMs(entry.timestamp),
          seq: entrySeqOf(entry),
          index,
        });
      }
    }
  }
  return out;
}

/** 匹配时间线中的 request_user_confirmation 工具调用（Antigravity + DSH 双形态）。 */
export function matchConfirmToolCall(item: unknown): WaitingUserConfirmInput | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const record = item as Record<string, unknown>;
  if (record.type !== "tool_call") return undefined;
  const mcp = record.mcp as { server?: unknown; tool?: unknown } | undefined;
  let hit = mcp?.server === "paseo" && mcp?.tool === WAITING_USER_CONFIRM_TOOL;
  if (!hit && typeof record.name === "string") {
    hit = [
      `mcp__paseo__${WAITING_USER_CONFIRM_TOOL}`,
      `mcp_paseo_${WAITING_USER_CONFIRM_TOOL}`,
      `paseo.${WAITING_USER_CONFIRM_TOOL}`,
    ].includes(record.name);
  }
  if (!hit) return undefined;
  const detail = record.detail as { input?: unknown } | undefined;
  const parsed = waitingUserConfirmInputSchema.safeParse(detail?.input);
  return parsed.success ? parsed.data : undefined;
}

interface TimelinePos {
  seq: number | null;
  index: number;
}

function isStrictlyBefore(a: TimelinePos, b: TimelinePos): boolean {
  if (a.seq !== null && b.seq !== null) return a.seq < b.seq;
  return a.index < b.index;
}

function findWaitingToolPositions(item: WaitingUserItem, entries: readonly WaitingTimelineEntry[]): TimelinePos[] {
  const positions: TimelinePos[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry?.item) continue;
    if (item.kind === "choice_card") {
      const matched = matchChoiceToolCall(entry.item);
      if (!matched) continue;
      const hit = item.inputKey ? matched.inputKey === item.inputKey : matched.input.title === item.summary;
      if (hit) positions.push({ seq: entrySeqOf(entry), index });
    } else {
      const matched = matchConfirmToolCall(entry.item);
      if (matched && matched.action === "wait" && matched.summary === item.summary) {
        positions.push({ seq: entrySeqOf(entry), index });
      }
    }
  }
  return positions;
}

/**
 * 判定给定时间线条目中的真实用户消息应当清除哪些等待项（派单 158 修订 #2）：
 * - 仅真实用户消息参与判定（非用户入站与插件消息一律忽略）；
 * - 只要存在任意一条真实用户消息 u 满足：
 *     1) u.timestampMs !== null && item.createdAt < u.timestampMs → 确定早于用户消息，清除；
 *     2) 同刻（u.timestampMs === item.createdAt）或 u.timestampMs === null → 以时间线先后为准，
 *        仅当在当前时间线切片中能定位到该等待项的工具调用且严格先于 u 时清除；
 * - 晚于用户消息或判不出先后时保守保留等待，绝不误清同回合新建卡片/确认。
 */
export function resolveClearedWaitingIds(
  items: readonly WaitingUserItem[],
  entries: readonly WaitingTimelineEntry[],
): Set<string> {
  const cleared = new Set<string>();
  if (items.length === 0 || entries.length === 0) return cleared;
  const realUsers = extractTurnInboundMessages(entries).filter(m => m.kind === "user");
  if (realUsers.length === 0) return cleared;

  for (const item of items) {
    let toolPositions: TimelinePos[] | null = null;
    for (const userMsg of realUsers) {
      if (userMsg.timestampMs !== null) {
        if (item.createdAt < userMsg.timestampMs) {
          cleared.add(item.id);
          break;
        }
        if (item.createdAt > userMsg.timestampMs) {
          continue;
        }
      }
      // 同毫秒同刻或缺失 timestamp：以时间线先后为准；判不出先后则保守保留。
      toolPositions ??= findWaitingToolPositions(item, entries);
      if (toolPositions.some(pos => isStrictlyBefore(pos, { seq: userMsg.seq, index: userMsg.index }))) {
        cleared.add(item.id);
        break;
      }
    }
  }
  return cleared;
}

/**
 * 合并后的统一用户确认提示词（≤4 行，仅工具实际附着时注入一次，不与卡片提示重复）。
 * 按实际附着的工具按需提及工具名，含 Claude 原生提问防重约束。
 */
export function buildUserConfirmationPrompt(toolNames: readonly string[]): string | undefined {
  const hasChoices = toolNames.includes(CHOICES_TOOL);
  const hasConfirm = toolNames.includes(WAITING_USER_CONFIRM_TOOL);
  if (!hasChoices && !hasConfirm) return undefined;
  const line1Parts: string[] = [];
  if (hasChoices) line1Parts.push(`需要用户从 ≥2 个离散条目中挑选时优先调 \`${CHOICES_TOOL}\` 弹出勾选卡片`);
  if (hasConfirm) line1Parts.push(`仅需用户文字确认/补充才能继续时调 \`${WAITING_USER_CONFIRM_TOOL}\`(action:"wait")`);
  const line2 = hasConfirm
    ? `2. 调用后用一句话告知用户并结束本轮，等待提交或回复；不再需要确认时调 \`${WAITING_USER_CONFIRM_TOOL}\`(action:"clear") 撤销。`
    : "2. 调用后只用一句话告知用户去卡片上选择并结束本轮；用户提交后会以 <session-workbench-choices submitted> 消息送达。";
  return [
    "【用户确认工具规范】",
    `1. ${line1Parts.join("；")}；若已有执行器原生提问工具（如 AskUserQuestion）并已使用，不要重复调用本工具。`,
    line2,
    "3. 工具不可用或调用失败时，退回简短的编号列表让用户选择。",
  ].join("\n");
}
