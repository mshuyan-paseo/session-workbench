import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * 多选卡片（R48 / 派单 135）共享契约与纯函数（零 Node/RN 副作用，服务端/客户端共用）。
 *
 * 通道 A（design-135a.md）：插件 agent tool `request_user_choices` 立即返回 → 时间线
 * transformer/renderer 自绘勾选卡片 → 用户提交经插件 RPC → 服务端 agents.ref().send()
 * 回传结构化消息（确定性 messageId、steer）→ 状态存 agent.metadata（首写获胜）。
 *
 * 跨执行器匹配：Antigravity 时间线 tool_call 带 mcp:{server:"paseo",tool}；DSH 仅
 * name="mcp__paseo__<tool>"（dsh-acp 只发 title 不发 name，宿主 name=title）。匹配器
 * 双形态兼容，并以 choiceInputKey 指纹（服务端/客户端同算）定位 metadata 中的权威卡片，
 * 不依赖 tool_call 的 output（DSH 不回传 rawOutput）。
 */

/** 官方 agent.metadata 中本模块独占的顶层键。 */
export const CHOICES_METADATA_KEY = "session-workbench-choices";
/** 工具名（符合宿主 ^[a-z][a-z0-9_]*$ ≤64）。 */
export const CHOICES_TOOL = "request_user_choices";
/** 控制 RPC 名。 */
export const CHOICES_RPC_NAME = "session-workbench.choices.control";
/** 每会话保留最近卡片数（未提交卡不淘汰）。 */
export const MAX_CARDS = 20;
/** 默认 TTL（小时），ttlHours 1–168 可调。 */
export const DEFAULT_TTL_HOURS = 72;
/** 条目较多时提供「全选/全不选」的阈值。 */
export const SELECT_ALL_THRESHOLD = 5;

const idSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
const actionIdSchema = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);

export const choiceGroupSchema = z.object({
  id: idSchema,
  label: z.string().trim().min(1).max(80),
}).strict();
export type ChoiceGroup = z.output<typeof choiceGroupSchema>;

export const choiceItemSchema = z.object({
  id: idSchema,
  label: z.string().trim().min(1).max(160),
  description: z.string().trim().max(300).optional(),
  groupId: idSchema.optional(),
  defaultChecked: z.boolean().optional(),
}).strict();
export type ChoiceItem = z.output<typeof choiceItemSchema>;

export const choiceActionSchema = z.object({
  id: actionIdSchema,
  label: z.string().trim().min(1).max(40),
  kind: z.enum(["primary", "secondary", "danger"]).optional(),
  submitsSelections: z.boolean().optional(),
}).strict();
export type ChoiceAction = z.output<typeof choiceActionSchema>;

/** 工具入参 schema（整批校验，超限/非法整批拒绝）。 */
export const choiceCardInputSchema = z.object({
  title: z.string().trim().min(1).max(120),
  hint: z.string().trim().max(300).optional(),
  groups: z.array(choiceGroupSchema).max(8).optional(),
  items: z.array(choiceItemSchema).min(1).max(50),
  actions: z.array(choiceActionSchema).min(1).max(4),
  ttlHours: z.number().int().min(1).max(168).optional(),
}).strict().superRefine((value, ctx) => {
  const itemIds = new Set<string>();
  for (const item of value.items) {
    if (itemIds.has(item.id)) ctx.addIssue({ code: "custom", message: `条目 id 重复：${item.id}` });
    itemIds.add(item.id);
  }
  const actionIds = new Set<string>();
  for (const action of value.actions) {
    if (actionIds.has(action.id)) ctx.addIssue({ code: "custom", message: `动作 id 重复：${action.id}` });
    actionIds.add(action.id);
  }
  const groupIds = new Set((value.groups ?? []).map(g => g.id));
  for (const item of value.items) {
    if (item.groupId !== undefined && !groupIds.has(item.groupId)) {
      ctx.addIssue({ code: "custom", message: `条目 ${item.id} 的 groupId 不存在：${item.groupId}` });
    }
  }
  if (!value.actions.some(a => a.submitsSelections === true)) {
    ctx.addIssue({ code: "custom", message: "至少需要一个 submitsSelections:true 的动作" });
  }
});
export type ChoiceCardInput = z.output<typeof choiceCardInputSchema>;

/**
 * 卡片指纹：服务端落盘与客户端匹配同算（确定性、与字段顺序无关）。
 * 取标题 + 条目 id 序列 + 动作 id 序列；同指纹多卡时客户端取最新 createdAt。
 */
export function choiceInputKey(input: ChoiceCardInput): string {
  return [input.title, ...input.items.map(i => i.id), ...input.actions.map(a => a.id)].join("\u0001");
}

export const choiceSubmissionSchema = z.object({
  action: z.string().min(1).max(32),
  selectedIds: z.array(z.string().min(1).max(32)).max(50),
  messageId: z.string().min(1).max(256),
  submittedAt: z.number().int().nonnegative(),
  sendFailed: z.boolean(),
}).strict();
export type ChoiceSubmission = z.output<typeof choiceSubmissionSchema>;

export const storedChoiceCardSchema = z.object({
  cardId: z.string().min(1).max(64),
  inputKey: z.string().min(1).max(8000),
  title: z.string().min(1).max(120),
  hint: z.string().max(300).optional(),
  groups: z.array(choiceGroupSchema).max(8),
  items: z.array(choiceItemSchema).min(1).max(50),
  actions: z.array(choiceActionSchema).min(1).max(4),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  submission: choiceSubmissionSchema.nullable(),
}).strict();
export type StoredChoiceCard = z.output<typeof storedChoiceCardSchema>;

export const choicesDocSchema = z.object({
  version: z.literal(1),
  agentId: z.string().min(1).max(256),
  nextSeq: z.number().int().positive(),
  archivedAt: z.number().int().nonnegative().nullable(),
  updatedAt: z.number().int().nonnegative(),
  cards: z.record(z.string(), storedChoiceCardSchema),
}).strict();
export type ChoicesDoc = z.output<typeof choicesDocSchema>;

export function newChoicesDoc(agentId: string): ChoicesDoc {
  return { version: 1, agentId, nextSeq: 1, archivedAt: null, updatedAt: 0, cards: {} };
}

/** 卡片视图状态机。 */
export const choiceCardStateSchema = z.enum(["awaiting", "submitted", "expired", "archived", "send_failed"]);
export type ChoiceCardState = z.output<typeof choiceCardStateSchema>;

export const choiceCardViewSchema = z.object({
  cardId: z.string(),
  title: z.string(),
  hint: z.string().optional(),
  groups: z.array(choiceGroupSchema),
  items: z.array(choiceItemSchema),
  actions: z.array(choiceActionSchema),
  state: choiceCardStateSchema,
  submission: z.object({
    action: z.string(),
    selectedIds: z.array(z.string()),
    submittedAt: z.number(),
  }).nullable(),
  createdAt: z.number(),
  expiresAt: z.number(),
}).strict();
export type ChoiceCardView = z.output<typeof choiceCardViewSchema>;

/** 纯函数：从存储卡片派生视图状态（归档优先；已提交保持；过期仅对未提交生效）。 */
export function deriveChoiceCardView(card: StoredChoiceCard, now: number, archived: boolean): ChoiceCardView {
  let state: ChoiceCardState;
  if (archived) state = "archived";
  else if (card.submission) state = card.submission.sendFailed ? "send_failed" : "submitted";
  else if (now > card.expiresAt) state = "expired";
  else state = "awaiting";
  return {
    cardId: card.cardId,
    title: card.title,
    ...(card.hint !== undefined ? { hint: card.hint } : {}),
    groups: card.groups,
    items: card.items,
    actions: card.actions,
    state,
    submission: card.submission
      ? { action: card.submission.action, selectedIds: card.submission.selectedIds, submittedAt: card.submission.submittedAt }
      : null,
    createdAt: card.createdAt,
    expiresAt: card.expiresAt,
  };
}

/** 回传消息（design §3.3）：固定围栏 + 单行 JSON + 指引。 */
export function buildChoiceSubmitMessage(card: StoredChoiceCard, submission: ChoiceSubmission): string {
  const payload = {
    cardId: card.cardId,
    action: submission.action,
    selectedIds: submission.selectedIds,
    submittedAt: new Date(submission.submittedAt).toISOString(),
    messageId: submission.messageId,
  };
  return [
    "<session-workbench-choices submitted>",
    JSON.stringify(payload),
    "</session-workbench-choices>",
    "用户已在多选卡片上作出选择（action 为所点动作，selectedIds 为所选条目 id，二者独立）。请按该选择继续；selectedIds 为空且 action 非提交类动作时，按 action 语义处理。",
  ].join("\n");
}

/** 确定性 messageId（双端同卡同 id，宿主 clientMessageId 去重兜底）。 */
export function choiceSubmitMessageId(agentId: string, cardId: string): string {
  return `session-workbench:choices:${agentId}:${cardId}`;
}

/**
 * 主动使用提示词（派单 135-B §2.1）：仅工具实际附着时注入，≤6 行，沿用现有提示词风格。
 * 用户原话「在会话让我确认的时候」就用卡片——通用要求，不只日报。
 */
export function buildChoicePrompt(toolNames: readonly string[]): string | undefined {
  if (!toolNames.includes(CHOICES_TOOL)) return undefined;
  return [
    "【多选卡片工具规范】",
    `1. 需要用户从 ≥2 个离散条目中挑选或确认时，优先调用 \`${CHOICES_TOOL}\` 弹出勾选卡片，不要输出长段文字让用户逐条回复。`,
    `2. 调用后只用一句话告知用户去卡片上选择，然后结束本轮；用户提交后会以 <session-workbench-choices submitted> 消息送达。`,
    "3. 工具不可用或调用失败时，退回简短的编号列表让用户选择。",
  ].join("\n");
}

/** 开放范围：与 requirement/goal 同过滤——交互根会话（非 background、非 history、无父标签）。 */
export function shouldInjectChoiceTools(request: { background: boolean; purpose: string; labels?: Readonly<Record<string, unknown>> | null }): boolean {
  if (request.background || request.purpose !== "interactive") return false;
  const parentLabel = request.labels?.["paseo.parent-agent-id"];
  return !(typeof parentLabel === "string" && parentLabel.trim().length > 0);
}

/** 匹配器双形态：命中本工具且 detail.input 可被本插件 schema 解析才返回。 */
export function matchChoiceToolCall(item: unknown): { input: ChoiceCardInput; inputKey: string } | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const record = item as Record<string, unknown>;
  if (record.type !== "tool_call") return undefined;
  const mcp = record.mcp as { server?: unknown; tool?: unknown } | undefined;
  let hit = mcp?.server === "paseo" && mcp?.tool === CHOICES_TOOL;
  if (!hit && typeof record.name === "string") {
    const name = record.name;
    hit = [`mcp__paseo__${CHOICES_TOOL}`, `mcp_paseo_${CHOICES_TOOL}`, `paseo.${CHOICES_TOOL}`].includes(name);
  }
  if (!hit) return undefined;
  const detail = record.detail as { input?: unknown } | undefined;
  const parsed = choiceCardInputSchema.safeParse(detail?.input);
  if (!parsed.success) return undefined;
  return { input: parsed.data, inputKey: choiceInputKey(parsed.data) };
}

/** 控制 RPC：get/refresh 读全部卡片视图；submit 提交（首写获胜、幂等、可重试）。 */
export const choiceControlInputSchema = z.discriminatedUnion("action", [
  z.object({ agentId: z.string().min(1).max(256), action: z.enum(["get", "refresh"]) }).strict(),
  z.object({
    agentId: z.string().min(1).max(256),
    action: z.literal("submit"),
    cardId: z.string().min(1).max(64),
    actionId: z.string().min(1).max(32),
    selectedIds: z.array(z.string().min(1).max(32)).max(50),
  }).strict(),
]);
export type ChoiceControlInput = z.output<typeof choiceControlInputSchema>;

export const choiceControlOutputSchema = z.object({
  card: choiceCardViewSchema.optional(),
  cards: z.array(choiceCardViewSchema).optional(),
}).strict();
export type ChoiceControlOutput = z.output<typeof choiceControlOutputSchema>;

export const choicesRpc = defineRpc({
  name: CHOICES_RPC_NAME,
  input: choiceControlInputSchema,
  output: choiceControlOutputSchema,
});
