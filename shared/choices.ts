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
/** Agent 主动撤回/标已解决工具名（R50）。 */
export const RESOLVE_CHOICES_TOOL = "resolve_user_choices";
/** 控制 RPC 名。 */
export const CHOICES_RPC_NAME = "session-workbench.choices.control";
/** 每会话保留最近卡片数（未提交且未过期的活跃待确认卡不淘汰；已提交/已撤回/已过期未提交卡超限时可淘汰）。 */
export const MAX_CARDS = 20;
/** R145-r2 D9：单回合可暂存/同主题可待选的成功卡上限唯一权威（choices 暂存、QA awaiting、reconcile 共用）。 */
export const MAX_CHOICE_CARDS_PER_TURN = 8;
export const MAX_AWAITING_CARDS_PER_TOPIC = MAX_CHOICE_CARDS_PER_TURN;
/** 默认 TTL（小时），ttlHours 1–168 可调。 */
export const DEFAULT_TTL_HOURS = 72;
/** 条目较多时提供「全选/全不选」的阈值。 */
export const SELECT_ALL_THRESHOLD = 5;
/** 补充说明/纯文字回答最大长度。 */
export const MAX_NOTE_LENGTH = 4000;
/** 纯文字问答快捷推荐上限。 */
export const MAX_TEXT_QUICK_ITEMS = 8;
/** 兼容字段：卡片背景/依据 detail 最大长度（R74 旧字段；R157 起仍接受解析但前端不再渲染）。 */
export const MAX_CARD_DETAIL_LENGTH = 2000;
/** 兼容字段：选项/快捷推荐条目详情 detail 最大长度（R74 旧字段；R157 起仍接受解析但前端不再渲染）。 */
export const MAX_ITEM_DETAIL_LENGTH = 600;
/** 撤回/标记已解决原因。 */
export const CHOICE_RESOLVE_REASONS = ["answered_in_chat", "withdrawn", "superseded"] as const;
export const choiceResolveReasonSchema = z.enum(CHOICE_RESOLVE_REASONS);
export type ChoiceResolveReason = z.output<typeof choiceResolveReasonSchema>;
/** 单一卡片三模式。 */
export const CHOICE_MODES = ["multi", "single", "text"] as const;
export const choiceModeSchema = z.enum(CHOICE_MODES);
export type ChoiceMode = z.output<typeof choiceModeSchema>;

/**
 * 极简行动确认卡契约（R112，与 multi/single/text 同一存储、同一状态机、同一顶栏待确认计数；R156 更新）：
 * 需要用户执行操作/线下配合/恢复外部环境/真机核验时，用 single + 仅 1 个 defaultChecked:true 条目 +
 * 主动作 confirm（submitsSelections 默认 true）；不要额外传 defer 次动作，v3 专注页底栏自带本地「暂不处理」
 * （仅退回主会话、保留待处理状态，不提交）。仅真实业务否定/跳过结果才使用非 defer 的 secondary 动作，例如：
 *   { mode:"single", allowNote:true,
 *     items:[{ id:"done", label:"我已完成，请继续", recommended:true, defaultChecked:true }],
 *     actions:[{ id:"confirm", label:"确认并继续", kind:"primary" }] }
 * single 允许 1 项且至多 1 个 defaultChecked:true；客户端默认草稿已勾选该项，用户点一次主按钮即提交并唤醒主控，
 * 不需要 AI 凑假选项。choiceCardInputSchema 已原生支持，无需额外模式或存储字段。
 */

const idSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
const actionIdSchema = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
/** R74 可选长文 detail：trim、限长、保留换行分段；空串/纯空白由落盘与展示层按未提供处理。 */
const optionalDetailSchema = (max: number) => z.string().trim().max(max).optional();

export const choiceGroupSchema = z.object({
  id: idSchema,
  label: z.string().trim().min(1).max(80),
}).strict();
export type ChoiceGroup = z.output<typeof choiceGroupSchema>;

export const choiceItemSchema = z.object({
  id: idSchema,
  label: z.string().trim().min(1).max(160),
  description: z.string().trim().max(300).optional(),
  /** 推荐方案标记（UI 仅渲染柔和强调色「推荐」小标签）。 */
  recommended: z.boolean().optional(),
  /** 兼容保留：R74 旧选项详情（≤600 字）。R157 起前端不再渲染详情/展开，背景与利弊请直接写在正常聊天回复正文。 */
  detail: optionalDetailSchema(MAX_ITEM_DETAIL_LENGTH),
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

/**
 * 派单 207-A S-02 唯一权威动作提交语义（schema 归一化、服务端校验、客户端按钮禁用/载荷共用）：
 * - 显式 submitsSelections 布尔永远优先；
 * - 省略时：主要确认动作（primary / 未标 kind / danger）默认提交所选/所填内容；
 * - 省略时：次要动作（secondary，例如「暂不决定」）默认不提交，允许零勾选/空回答直接回传动作语义。
 * 旧持久化卡片缺该可选字段时同样按此函数解释，前后端与新旧文档口径一致。
 */
export function actionSubmitsSelections(action: { submitsSelections?: boolean; kind?: ChoiceAction["kind"] }): boolean {
  if (typeof action.submitsSelections === "boolean") return action.submitsSelections;
  return action.kind !== "secondary";
}

/**
 * R156：v3 专注页的本地暂缓占位判定。
 * `{ id:"defer", kind:"secondary" }` 在过去提示词中作为「暂不处理」占位传给工具；v3 专注页底栏已原生提供本地暂缓，
 * 因此未显式声明 submitsSelections:true 的同名占位绝不视为可提交的显式业务次动作。
 * 其他 id 的显式 secondary（如 skip_today「今天不发」）或明确 submitsSelections:true 的动作仍是真实业务动作，必须照常提交。
 */
export function isLocalDeferPlaceholder(action: { id: string; kind?: ChoiceAction["kind"]; submitsSelections?: boolean }): boolean {
  return action.id === "defer" && action.kind === "secondary" && action.submitsSelections !== true;
}

/** R156：找出真正需要提交给主控的显式 secondary 业务动作（跳过本地 defer 占位）。 */
export function findExplicitSecondaryAction<T extends { id: string; kind?: ChoiceAction["kind"]; submitsSelections?: boolean }>(actions: readonly T[]): T | undefined {
  return actions.find(action => action.kind === "secondary" && !isLocalDeferPlaceholder(action));
}

/** 纯文字问答省略 actions 时的默认主按钮。 */
export function defaultTextActions(): ChoiceAction[] {
  return [{ id: "submit", label: "提交回答", kind: "primary", submitsSelections: true }];
}

const CHOICE_SHORT_TITLE_MAX = 48;
function normalizeChoiceShortTitle(raw: string): string {
  const collapsed = raw.replace(/[\s\u0000-\u001f\u007f]+/gu, " ").trim();
  const points = Array.from(collapsed);
  if (points.length <= CHOICE_SHORT_TITLE_MAX) return collapsed;
  return points.slice(0, CHOICE_SHORT_TITLE_MAX - 1).join("") + "…";
}
const choiceHintTopicIdSchema = z.string().regex(/^qa-[1-9]\d{0,8}$/);
const choiceShortTitleSchema = z.string().transform(normalizeChoiceShortTitle).pipe(
  z.string().min(1).refine(s => s.trim() === s && !/[\r\n\t\u0000-\u001f\u007f]/.test(s), "shortTitle 必须单行无控制符"),
);

/** 工具入参基础字段（R145：可选 topicId/shortTitle 轻提示；未知字段仍拒绝）。 */
const rawChoiceCardFields = {
  title: z.string().trim().min(1).max(120),
  hint: z.string().trim().max(300).optional(),
  /** 兼容保留：R74 旧卡片背景/依据（≤2000 字）。R157 起前端不再渲染背景/折叠；请直接写在正常聊天回复正文（专注页完整展示在卡片上方）。 */
  detail: optionalDetailSchema(MAX_CARD_DETAIL_LENGTH),
  mode: choiceModeSchema.default("multi"),
  allowNote: z.boolean().optional(),
  notePlaceholder: z.string().trim().max(200).optional(),
  noteRequired: z.boolean().optional(),
  groups: z.array(choiceGroupSchema).max(8).optional(),
  items: z.array(choiceItemSchema).max(50).optional(),
  actions: z.array(choiceActionSchema).max(4).optional(),
  ttlHours: z.number().int().min(1).max(168).optional(),
} as const;
function validateChoiceCardValue(value: any, ctx: z.RefinementCtx) {
  const mode = value.mode;
  const items = value.items ?? [];
  const actions = value.actions ?? [];
  if (mode === "text") {
    if (items.length > MAX_TEXT_QUICK_ITEMS) {
      ctx.addIssue({ code: "custom", path: ["items"], message: `纯文字问答快捷推荐答案最多 ${MAX_TEXT_QUICK_ITEMS} 个` });
    }
  } else {
    if (items.length < 1) ctx.addIssue({ code: "custom", path: ["items"], message: "items 至少 1 项" });
    if (actions.length < 1) ctx.addIssue({ code: "custom", path: ["actions"], message: "至少需要一个动作按钮" });
    if (mode === "single" && items.filter((item: any) => item.defaultChecked === true).length > 1) {
      ctx.addIssue({ code: "custom", path: ["items"], message: "单选模式（mode: single）最多只能有一个 defaultChecked: true 的条目" });
    }
  }
  const itemIds = new Set<string>();
  for (const item of items) {
    if (itemIds.has(item.id)) ctx.addIssue({ code: "custom", message: `条目 id 重复：${item.id}` });
    itemIds.add(item.id);
  }
  const actionIds = new Set<string>();
  for (const action of actions) {
    if (actionIds.has(action.id)) ctx.addIssue({ code: "custom", message: `动作 id 重复：${action.id}` });
    actionIds.add(action.id);
  }
  const groupIds = new Set((value.groups ?? []).map((g: any) => g.id));
  for (const item of items) {
    if (item.groupId !== undefined && !groupIds.has(item.groupId)) {
      ctx.addIssue({ code: "custom", message: `条目 ${item.id} 的 groupId 不存在：${item.groupId}` });
    }
  }
  // text 省略或传空 actions 走默认主按钮；其余只要显式提供了 actions 就必须含提交类动作。
  if (actions.length > 0 && !actions.some(actionSubmitsSelections)) {
    ctx.addIssue({ code: "custom", message: "至少需要一个提交类动作（主要动作默认提交；次要动作需显式 submitsSelections:true）" });
  }
}
export interface ChoiceCardPayload {
  title: string;
  hint?: string;
  detail?: string;
  mode: ChoiceMode;
  allowNote?: boolean;
  notePlaceholder?: string;
  noteRequired?: boolean;
  groups?: ChoiceGroup[];
  items: ChoiceItem[];
  actions: ChoiceAction[];
  ttlHours?: number;
}
function normalizeChoiceCardValue(value: any): ChoiceCardPayload {
  const mode = value.mode;
  const rawActions = value.actions && value.actions.length > 0
    ? value.actions
    : (mode === "text" ? defaultTextActions() : []);
  // 归一为显式布尔（旧调用方省略字段时按唯一权威语义补齐），后续持久化/消费不再依赖 undefined 猜测。
  const actions: ChoiceAction[] = rawActions.map((action: any) => ({ ...action, submitsSelections: actionSubmitsSelections(action) }));
  return {
    ...value,
    mode,
    items: value.items ?? [],
    actions,
  } as ChoiceCardPayload;
}

/** 归一化后的干净卡片载荷（不含 hints）：暂存草稿/正式落盘共用。 */
export const choiceCardPayloadSchema = z.object(rawChoiceCardFields).strict().superRefine(validateChoiceCardValue).transform(value => normalizeChoiceCardValue(value));

/** 工具入参 schema（整批校验，超限/非法整批拒绝；旧调用方无 mode 默认 multi）。 */
export const choiceCardInputSchema = z.object({
  ...rawChoiceCardFields,
  topicId: choiceHintTopicIdSchema.optional(),
  shortTitle: choiceShortTitleSchema.optional(),
}).strict().superRefine(validateChoiceCardValue).transform(value => ({
  ...normalizeChoiceCardValue(value),
  ...(value.topicId !== undefined ? { topicId: value.topicId } : {}),
  ...(value.shortTitle !== undefined ? { shortTitle: value.shortTitle } : {}),
}));
export type ChoiceCardInput = z.output<typeof choiceCardInputSchema>;

/** 剥离 AI 轻提示，只保留纯卡片载荷（暂存 input 绝不写 hints）。 */
export function toChoiceCardPayload(input: ChoiceCardInput | ChoiceCardPayload): ChoiceCardPayload {
  const record = { ...(input as Record<string, unknown>) };
  delete record.topicId;
  delete record.shortTitle;
  return record as unknown as ChoiceCardPayload;
}

/**
 * 卡片指纹：服务端落盘与客户端匹配同算（确定性、与字段顺序无关）。
 * 取标题 + 条目 id 序列 + 动作 id 序列；同指纹多卡时客户端取最新 createdAt。
 * 旧 multi 卡片保持 v0.4.1 原指纹格式（零破坏旧文档匹配）；single/text 带模式前缀区分。
 */
export function choiceInputKey(input: Pick<ChoiceCardPayload, "title" | "items" | "actions"> & { mode?: ChoiceMode }): string {
  const base = [input.title, ...input.items.map(i => i.id), ...input.actions.map(a => a.id)].join("\u0001");
  const mode = input.mode ?? "multi";
  return mode === "multi" ? base : `${mode}\u0001${base}`;
}

/**
 * R110/R184: persisted delivery states. Legacy docs omit delivery (sendFailed fallback).
 * `pending` is the legacy synchronous in-flight state; `queued` is the R184 instant local acceptance state:
 * it already means submitted to the user, while one background per-agent FIFO owns the actual host send.
 */
export const CHOICE_DELIVERY_STATES = ["pending", "queued", "sent", "failed"] as const;
export const choiceDeliverySchema = z.enum(CHOICE_DELIVERY_STATES);
export type ChoiceDeliveryState = z.output<typeof choiceDeliverySchema>;

/** R184: compact consumption-watermark snapshot attached to every accepted queued card attempt. */
export const choiceQueuedWatermarkSnapshotSchema = z.object({
  topicId: z.string().regex(/^qa-[1-9]\d{0,8}$/),
  previous: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  applied: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
}).strict();
export type ChoiceQueuedWatermarkSnapshot = z.output<typeof choiceQueuedWatermarkSnapshotSchema>;

export const choiceSubmissionSchema = z.object({
  action: z.string().min(1).max(32),
  selectedIds: z.array(z.string().min(1).max(32)).max(50),
  note: z.string().min(1).max(MAX_NOTE_LENGTH).optional(),
  messageId: z.string().min(1).max(256),
  submittedAt: z.number().int().nonnegative(),
  sendFailed: z.boolean(),
  /** 旧持久化文档可缺省；新写入始终显式落 pending/sent/failed，且与 sendFailed 保持同步语义。 */
  delivery: choiceDeliverySchema.optional(),
  /** R184: exact formatted merged user payload durably retained before any host I/O (queued -> retry -> sent/failed). */
  queuedPayloadText: z.string().min(1).max(262_144).optional(),
  /** R184: consumption watermark snapshot applied atomically with this queued attempt. */
  queuedWatermarkSnapshot: z.array(choiceQueuedWatermarkSnapshotSchema).max(40).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.delivery === undefined) return;
  const expectedSendFailed = value.delivery === "failed";
  if (value.sendFailed !== expectedSendFailed) {
    ctx.addIssue({
      code: "custom",
      path: ["sendFailed"],
      message: `choice submission delivery=${value.delivery} 与 sendFailed=${String(value.sendFailed)} 不一致`,
    });
  }
  if (value.delivery === "queued") {
    if (typeof value.queuedPayloadText !== "string" || value.queuedPayloadText.length === 0) {
      ctx.addIssue({ code: "custom", path: ["queuedPayloadText"], message: "queued 提交必须持久化精确待发载荷 queuedPayloadText" });
    }
    if (!Array.isArray(value.queuedWatermarkSnapshot)) {
      ctx.addIssue({ code: "custom", path: ["queuedWatermarkSnapshot"], message: "queued 提交必须持久化消费水位快照" });
    }
  }
});
export type ChoiceSubmission = z.output<typeof choiceSubmissionSchema>;

/** R110 唯一权威有效发件状态：显式 delivery 优先；旧数据按 sendFailed 向后兼容解释。 */
export function choiceDeliveryOf(submission: Pick<ChoiceSubmission, "delivery" | "sendFailed">): ChoiceDeliveryState {
  if (submission.delivery !== undefined) return submission.delivery;
  return submission.sendFailed ? "failed" : "sent";
}

export const choiceResolvedSchema = z.object({
  at: z.number().int().nonnegative(),
  reason: choiceResolveReasonSchema,
  note: z.string().min(1).max(300).optional(),
}).strict();
export type ChoiceResolved = z.output<typeof choiceResolvedSchema>;

export const storedChoiceCardSchema = z.object({
  cardId: z.string().min(1).max(64),
  inputKey: z.string().min(1).max(8000),
  title: z.string().min(1).max(120),
  hint: z.string().max(300).optional(),
  detail: z.string().max(MAX_CARD_DETAIL_LENGTH).optional(),
  mode: choiceModeSchema.default("multi"),
  allowNote: z.boolean().default(false),
  notePlaceholder: z.string().max(200).optional(),
  noteRequired: z.boolean().optional(),
  groups: z.array(choiceGroupSchema).max(8),
  items: z.array(choiceItemSchema).max(50),
  actions: z.array(choiceActionSchema).min(1).max(4),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  submission: choiceSubmissionSchema.nullable(),
  resolved: choiceResolvedSchema.nullable().optional(),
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

export interface ResolveSupersededCardsOptions {
  /** 终态原因映射；默认 superseded。未绑定 v3 的旧版 legacy 卡由调用方映射为 answered_in_chat。 */
  reasonForCardId?: (cardId: string) => ChoiceResolveReason;
}

export interface ResolveSupersededCardsResult {
  doc: ChoicesDoc;
  changed: boolean;
  /** 本次真正从待确认变为终态的卡片 ID（幂等重放/已提交/已过期/已归档均不重复计入）。 */
  resolvedIds: string[];
}

/**
 * v0.8.12 规则 A：把用户“从未触碰”的待处理卡片原子收口为 resolved 终态（默认 superseded；legacy 旧卡可映射
 * answered_in_chat）。只处理当前仍无 submission 且尚未 resolved、尚未过期的卡；不写任何伪造的 selectedIds，
 * 不产生 <session-workbench-choices submitted> 记录。纯函数返回新文档，供 submit_batch 各路径同事务落盘。
 */
export function resolveSupersededChoiceCards(
  doc: ChoicesDoc,
  cardIds: Iterable<string>,
  at: number,
  options: ResolveSupersededCardsOptions = {},
): ResolveSupersededCardsResult {
  const wanted = new Set<string>();
  for (const id of cardIds) wanted.add(id);
  if (wanted.size === 0 || doc.archivedAt !== null) return { doc, changed: false, resolvedIds: [] };
  const cards: Record<string, StoredChoiceCard> = { ...doc.cards };
  const resolvedIds: string[] = [];
  const resolvedAt = Number.isFinite(at) && at > 0 ? Math.round(at) : Date.now();
  for (const cardId of wanted) {
    const card = cards[cardId];
    if (!card) continue;
    if (card.submission !== null && card.submission !== undefined) continue;
    if (card.resolved !== null && card.resolved !== undefined) continue;
    if (!(card.expiresAt > resolvedAt)) continue;
    const reason = options.reasonForCardId?.(cardId) ?? "superseded";
    cards[cardId] = { ...card, resolved: { at: resolvedAt, reason } };
    resolvedIds.push(cardId);
  }
  if (resolvedIds.length === 0) return { doc, changed: false, resolvedIds: [] };
  const next = choicesDocSchema.parse({
    ...doc, cards,
    updatedAt: Math.max(resolvedAt, doc.updatedAt + 1),
  });
  return { doc: next, changed: true, resolvedIds };
}

/** 卡片视图状态机。 */
export const choiceCardStateSchema = z.enum(["awaiting", "sending", "submitted", "expired", "archived", "send_failed", "resolved"]);
export type ChoiceCardState = z.output<typeof choiceCardStateSchema>;

export const choiceCardViewSchema = z.object({
  cardId: z.string(),
  title: z.string(),
  hint: z.string().optional(),
  detail: z.string().optional(),
  mode: choiceModeSchema,
  allowNote: z.boolean(),
  notePlaceholder: z.string().optional(),
  noteRequired: z.boolean().optional(),
  groups: z.array(choiceGroupSchema),
  items: z.array(choiceItemSchema),
  actions: z.array(choiceActionSchema),
  state: choiceCardStateSchema,
  submission: z.object({
    action: z.string(),
    selectedIds: z.array(z.string()),
    note: z.string().optional(),
    submittedAt: z.number(),
  }).nullable(),
  resolved: choiceResolvedSchema.nullable(),
  createdAt: z.number(),
  expiresAt: z.number(),
}).strict();
export type ChoiceCardView = z.output<typeof choiceCardViewSchema>;

/** 纯函数：从存储卡片派生视图状态（归档优先；待发=sending 绝不标已提交；失败=send_failed；已撤回；过期仅对未提交未撤回生效）。 */
export function deriveChoiceCardView(card: StoredChoiceCard, now: number, archived: boolean): ChoiceCardView {
  let state: ChoiceCardState;
  if (archived) state = "archived";
  else if (card.submission) {
    const delivery = choiceDeliveryOf(card.submission);
    // R184: queued is already submitted from the user's point of view; only the legacy synchronous pending shows sending.
    state = delivery === "failed" ? "send_failed" : delivery === "pending" ? "sending" : "submitted";
  }
  else if (card.resolved != null) state = "resolved";
  else if (!(card.expiresAt > now)) state = "expired";
  else state = "awaiting";
  return {
    cardId: card.cardId,
    title: card.title,
    ...(card.hint !== undefined ? { hint: card.hint } : {}),
    ...(card.detail !== undefined ? { detail: card.detail } : {}),
    mode: card.mode ?? "multi",
    allowNote: card.allowNote ?? false,
    ...(card.notePlaceholder !== undefined ? { notePlaceholder: card.notePlaceholder } : {}),
    ...(card.noteRequired !== undefined ? { noteRequired: card.noteRequired } : {}),
    groups: card.groups,
    items: card.items,
    actions: card.actions,
    state,
    submission: card.submission
      ? {
          action: card.submission.action,
          selectedIds: card.submission.selectedIds,
          ...(card.submission.note !== undefined && card.submission.note.length > 0 ? { note: card.submission.note } : {}),
          submittedAt: card.submission.submittedAt,
        }
      : null,
    resolved: card.resolved ?? null,
    createdAt: card.createdAt,
    expiresAt: card.expiresAt,
  };
}

/** 回传消息（design §3.3）：固定围栏 + 单行 JSON + 指引。 */
export function buildChoiceSubmitMessage(card: StoredChoiceCard, submission: ChoiceSubmission): string {
  const note = typeof submission.note === "string" ? submission.note.trim() : "";
  const payload = {
    cardId: card.cardId,
    action: submission.action,
    selectedIds: submission.selectedIds,
    ...(note.length > 0 ? { note } : {}),
    submittedAt: new Date(submission.submittedAt).toISOString(),
    messageId: submission.messageId,
  };
  return [
    "<session-workbench-choices submitted>",
    JSON.stringify(payload),
    "</session-workbench-choices>",
    "用户已在确认卡片上完成选择或回答（action 为所点动作，selectedIds 为所选条目 id，note 为补充说明或纯文字回答；字段相互独立）。请按该回复继续；selectedIds 为空且 action 非提交类动作时，按 action 语义处理。",
  ].join("\n");
}

/** 确定性 messageId（双端同卡同 id，宿主 clientMessageId 去重兜底）。 */
export function choiceSubmitMessageId(agentId: string, cardId: string): string {
  return `session-workbench:choices:${agentId}:${cardId}`;
}

function choiceBatchHash(input: string): string {
  let h1 = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h1 ^= input.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193) >>> 0;
  }
  let h2 = 0x9e3779b9;
  for (let i = input.length - 1; i >= 0; i -= 1) {
    h2 ^= input.charCodeAt(i);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export interface ChoiceBatchKeyEntry {
  cardId: string;
  actionId: string;
  selectedIds: readonly string[];
  note?: string;
}

/**
 * R174 r3 audit #5: the batch idempotency key is bound to the COMPLETE real payload.
 *  - cards keep their EXACT original order (never sorted away);
 *  - every card contributes cardId + action + selectedIds (order preserved) + actual note;
 *  - the full outgoing text (annotations + composer body verbatim) is part of the digest.
 * Only the historical single-card/no-text case keeps the legacy per-card messageId byte-for-byte.
 * followTopicId signs focus follow-up text with `session-workbench:qa:follow:<topicId>:batch-<digest>` so the
 * main-session reply turn is auto-admitted by the existing follow-up intake route (R174 r3 regression #1).
 */
export function choiceBatchSubmitMessageId(
  agentId: string,
  cards: readonly (string | ChoiceBatchKeyEntry)[],
  text?: string,
  followTopicId?: string,
  options?: { forcePayloadKey?: boolean; imagesDigest?: string },
): string {
  const hasText = typeof text === "string" && text.trim().length > 0;
  const imagesDigest = typeof options?.imagesDigest === "string" && options.imagesDigest.length > 0 ? options.imagesDigest : undefined;
  // R185: image-bearing sends always use the payload-keyed form salted with the image digest so the same
  // card/text with a different screenshot set never collides on one host idempotency key. No-image outputs
  // remain byte-identical to R174/R184 (digest omitted from the canonical JSON when absent).
  if (cards.length === 1 && !hasText && options?.forcePayloadKey !== true && imagesDigest === undefined) {
    const only = cards[0]!;
    return choiceSubmitMessageId(agentId, typeof only === "string" ? only : only.cardId);
  }
  const canonicalCards = cards.map(entry => {
    if (typeof entry === "string") return { cardId: entry, action: "", selectedIds: [] as string[], note: "" };
    return {
      cardId: entry.cardId,
      action: entry.actionId,
      selectedIds: [...entry.selectedIds],
      note: typeof entry.note === "string" ? entry.note : "",
    };
  });
  const canonical = JSON.stringify({
    v: 2,
    agentId,
    cards: canonicalCards,
    text: hasText ? text : null,
    ...(imagesDigest !== undefined ? { imagesDigest } : {}),
  });
  const digest = choiceBatchHash(canonical);
  if (hasText && typeof followTopicId === "string" && /^qa-[1-9]\d{0,8}$/.test(followTopicId)) {
    return `session-workbench:qa:follow:${followTopicId}:batch-${digest}`;
  }
  return `session-workbench:choices:batch:${digest}`;
}

function choiceSubmitBlockLines(card: Pick<StoredChoiceCard, "cardId">, submission: Pick<ChoiceSubmission, "action" | "selectedIds" | "note" | "submittedAt" | "messageId">): string[] {
  const note = typeof submission.note === "string" ? submission.note.trim() : "";
  const payload = {
    cardId: card.cardId,
    action: submission.action,
    selectedIds: submission.selectedIds,
    ...(note.length > 0 ? { note } : {}),
    submittedAt: new Date(submission.submittedAt).toISOString(),
    messageId: submission.messageId,
  };
  return [
    "<session-workbench-choices submitted>",
    JSON.stringify(payload),
    "</session-workbench-choices>",
  ];
}

/**
 * R174 r2: one merged user message for an atomic multi-card submit_batch.
 *  - single card + no supplementary text: byte-for-byte legacy buildChoiceSubmitMessage;
 *  - otherwise every card contributes one ordered fenced block, then the optional text (annotations + composer body) verbatim.
 */
export function buildChoiceBatchSubmitMessage(
  entries: ReadonlyArray<{ card: Pick<StoredChoiceCard, "cardId">; submission: Pick<ChoiceSubmission, "action" | "selectedIds" | "note" | "submittedAt" | "messageId"> }>,
  text?: string,
): string {
  const hasText = typeof text === "string" && text.trim().length > 0;
  if (entries.length === 1 && !hasText) return buildChoiceSubmitMessage(entries[0]!.card as StoredChoiceCard, entries[0]!.submission as ChoiceSubmission);
  const blocks = entries.map(({ card, submission }) => choiceSubmitBlockLines(card, submission).join("\n"));
  return blocks.join("\n") + (hasText ? `\n${text}` : "");
}

/**
 * R167 问答话题精确路由指引：系统提示词（buildChoicePrompt）与 request_user_choices 工具描述共用同一句，
 * 明确仅“明确延续既有问答话题”才传该话题 topicId 或相同 shortTitle；开启新讨论话题时传精炼 shortTitle，
 * 绝不把不同讨论混进同一条。
 */
export const CHOICE_TOPIC_ROUTING_GUIDANCE = "仅当明确延续既有问答话题时才传该话题 topicId（或相同 shortTitle）；开启新讨论话题时传精炼的 shortTitle（如「顶部资源条样式」「会话状态规划」），不要把不同话题混进同一条。";

/**
 * 主动使用提示词（派单 135-B §2.1 / R112）：仅工具实际附着时注入，≤6 行，沿用现有提示词风格。
 * 用户原话「在会话让我确认的时候」就用卡片——通用要求，不只日报。
 * R112 起把「需要用户执行操作/线下配合」与「标 waiting 前必须先发卡」升级为硬规则，并给出极简行动确认卡契约。
 * R167 起补全话题精确路由指引（仅延续既有话题才传 topicId/相同 shortTitle；新话题传精炼 shortTitle）。
 */
export function buildChoicePrompt(toolNames: readonly string[]): string | undefined {
  if (!toolNames.includes(CHOICES_TOOL)) return undefined;
  const hasResolve = toolNames.includes(RESOLVE_CHOICES_TOOL);
  return [
    "【确认卡片工具规范】",
    `1. 用户需执行操作、线下配合（切换代理节点、登录账号、修改本机配置、真机核验）、拍板、选择或补充信息，必须调用 \`${CHOICES_TOOL}\` 发卡，严禁只聊天（入「问答」胶囊）；标 waiting 前必须先发卡；纯外部自动等待无需用户操作保持in_progress并在remaining写明进度、勿标waiting。模式：multi多选/single单选/text文字问答；allowNote/notePlaceholder（text必填、noteRequired默认true）。行动确认用single仅1 项：item {id:"done",label:"我已完成，请继续",defaultChecked:true} + 主动作confirm「确认并继续」(primary)，allowNote:true；已默认勾选，点一次即提交唤醒主控，不要凑假选项，不要额外传defer次动作（v3专注页底栏自带本地「暂不处理」：仅退回主会话并保留待处理状态）；仅当确实需要向主控回传明确业务否定/跳过结果（如「今天不发」「取消」）时，才传对应业务secondary动作。前因后果、背景与利弊直接写在正常聊天回复正文里（问答专注页会自动完整展示在卡片上方）；request_user_choices只填精炼的title/hint/item.label/item.description简短说明，推荐方案recommended:true置顶。`,
    `2. 发卡先暂存，正文结束后自动入「问答」胶囊附原文下；可继续执行/派生子会话无需干等与催促，正文无需抄写或摘要。${CHOICE_TOPIC_ROUTING_GUIDANCE}`,
    hasResolve
      ? `3. 用户已在聊天中直接答复或标已解决、不再需要确认时，按 cardId 调用 \`${RESOLVE_CHOICES_TOOL}\`（answered_in_chat / withdrawn / superseded）撤回；过期卡片自动退场。`
      : "3. 用户已在聊天中直接答复或问题已解决时可直接继续；过期卡片自动退场。",
    "4. 用户提交后以 <session-workbench-choices submitted> 消息送达；工具不可用或调用失败时退回简短编号列表让用户选择。",
    "5. 子会话不得发卡或撤回卡片，须回报父会话/主控处理；若已使用 Claude 原生 AskUserQuestion，不要重复调用本卡片工具。",
  ].join("\n");
}

export interface ChoiceSessionSignals {
  background: boolean;
  purpose: string;
  labels?: Readonly<Record<string, unknown>> | null;
  parentAgentId?: unknown;
  parentAgent?: unknown;
}

/**
 * 子会话信号唯一判定（与 paseo-island-reporter/server/filter.ts 一致并覆盖 R50 全信号）：
 * parentAgentId / parentAgent、labels["paseo.parent-agent-id"]、labels["paseo.parent-server-id"]、
 * labels["dsh-orchestrator.role"] === "worker"。
 */
export function isChildSessionSignals(signals: { labels?: Readonly<Record<string, unknown>> | null; parentAgentId?: unknown; parentAgent?: unknown }): boolean {
  const parentAgentId = signals.parentAgentId;
  if (parentAgentId !== undefined && parentAgentId !== null) {
    if (typeof parentAgentId !== "string" || parentAgentId.trim().length > 0) return true;
  }
  const parentAgent = signals.parentAgent;
  if (parentAgent !== undefined && parentAgent !== null) {
    if (typeof parentAgent === "string") {
      if (parentAgent.trim().length > 0) return true;
    } else if (typeof parentAgent === "object" || Boolean(parentAgent)) {
      return true;
    }
  }
  const labels = signals.labels;
  if (labels && typeof labels === "object") {
    if (Object.prototype.hasOwnProperty.call(labels, "paseo.parent-agent-id")) return true;
    if (Object.prototype.hasOwnProperty.call(labels, "paseo.parent-server-id")) return true;
    if (labels["dsh-orchestrator.role"] === "worker") return true;
  }
  return false;
}

/** 开放范围：交互根会话（非 background、非 history、无任何子会话信号）。 */
export function shouldInjectChoiceTools(request: ChoiceSessionSignals): boolean {
  if (request.background || request.purpose !== "interactive") return false;
  return !isChildSessionSignals(request);
}

export interface PendingChoicesSummary {
  count: number;
  cardIds: string[];
  earliestExpiresAt: number | null;
}

const EMPTY_PENDING_SUMMARY: PendingChoicesSummary = Object.freeze({ count: 0, cardIds: [], earliestExpiresAt: null });

/**
 * 解析 CHOICES_METADATA_KEY 原始值；缺失/损坏/归档一律 null（fail-closed）。
 * R117 S-01：传入 expectedAgentId 时同时核验 ChoicesDoc.agentId 归属（与 server/choices/store.ts、
 * client/choices/choices-view.ts 对齐）；错属文档视同不存在，绝不采信其卡片。
 */
function activeChoiceDoc(rawMetadataValue: unknown, expectedAgentId?: string, requireOwner = false): ChoicesDoc | null {
  if (rawMetadataValue === undefined || rawMetadataValue === null) return null;
  const parsed = choicesDocSchema.safeParse(rawMetadataValue);
  if (!parsed.success || parsed.data.archivedAt !== null) return null;
  if (requireOwner) {
    if (typeof expectedAgentId !== "string" || expectedAgentId.length === 0 || parsed.data.agentId !== expectedAgentId) return null;
  } else if (expectedAgentId !== undefined && (expectedAgentId.length === 0 || parsed.data.agentId !== expectedAgentId)) {
    return null;
  }
  return parsed.data;
}

/** 活跃待确认卡唯一状态机谓词：canonical awaiting。 */
function isActiveChoiceCard(card: StoredChoiceCard, now: number): boolean {
  return deriveChoiceCardView(card, now, false).state === "awaiting";
}

/** 内部唯一权威：从 CHOICES_METADATA_KEY 的原始值解析活跃待确认卡（状态机派生，fail-closed）。 */
function activeChoiceCards(rawMetadataValue: unknown, now: number, expectedAgentId?: string, requireOwner = false): StoredChoiceCard[] {
  const doc = activeChoiceDoc(rawMetadataValue, expectedAgentId, requireOwner);
  if (!doc) return [];
  return Object.values(doc.cards)
    .filter(card => isActiveChoiceCard(card, now))
    .sort((a, b) => a.createdAt - b.createdAt || (a.cardId < b.cardId ? -1 : a.cardId > b.cardId ? 1 : 0));
}

/**
 * R112 唯一权威活跃待确认卡集合：输入为顶层 agent.metadata 快照（同一 CHOICES_METADATA_KEY），
 * 仅保留 doc.archivedAt === null 且 deriveChoiceCardView(card, now, false).state === "awaiting" 的卡片
 * （canonical 状态机值为 "awaiting"；工具即时回执里的 "awaiting_user" 是旧兼容口语）。
 * 已提交、发送失败待重试（send_failed）、已撤回/标已解决（resolved）、已过期（now >= expiresAt）、
 * 已归档、损坏或缺失一律不算；fail-closed 返回空数组。排序与 summarizePendingChoices 完全一致。
 * 需求 upsert 硬约束、需求守卫等待失联判定、顶部胶囊计数全部共用本函数，零额外 RPC。
 */
export function listActiveChoiceCardIds(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  now: number,
  expectedAgentId: string,
): string[] {
  // R117 S-01：归属必填且默认拒绝——缺失/空/错属 owner 一律 fail-closed 空数组，绝不返回裸文档卡片。
  return activeChoiceCards(metadata?.[CHOICES_METADATA_KEY], now, expectedAgentId, true).map(card => card.cardId);
}

/**
 * R112 r2 / F3：省略 waitingCardId 时自动绑定的最新活跃待确认卡。
 * 主键 createdAt 最大者（最新创建）；同一时间戳按 cards 写入顺序取末张。
 * 与 listActiveChoiceCardIds 共用同一活跃谓词；无活跃卡返回 undefined。
 */
function latestActiveChoiceCard(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  now: number,
  expectedAgentId: string,
): StoredChoiceCard | undefined {
  // R117 S-01：归属必填且默认拒绝——缺失/空/错属 owner 按无活跃卡返回 undefined。
  const doc = activeChoiceDoc(metadata?.[CHOICES_METADATA_KEY], expectedAgentId, true);
  if (!doc) return undefined;
  let latest: StoredChoiceCard | undefined;
  for (const card of Object.values(doc.cards)) {
    if (!isActiveChoiceCard(card, now)) continue;
    if (latest === undefined || card.createdAt >= latest.createdAt) latest = card;
  }
  return latest;
}

export function latestActiveChoiceCardId(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  now: number,
  expectedAgentId: string,
): string | undefined {
  return latestActiveChoiceCard(metadata, now, expectedAgentId)?.cardId;
}

/**
 * R204：requirement_upsert 当轮 staged 安全绑定时，与正式最新活跃卡按 createdAt 比较所需的最小投影。
 * 与 latestActiveChoiceCardId 共用同一最后一张正式卡选择逻辑，不改变旧函数签名/行为。
 */
export function latestActiveChoiceCardRef(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  now: number,
  expectedAgentId: string,
): { cardId: string; createdAt: number } | undefined {
  const latest = latestActiveChoiceCard(metadata, now, expectedAgentId);
  return latest ? { cardId: latest.cardId, createdAt: latest.createdAt } : undefined;
}

/**
 * R50 唯一权威待确认汇总（服务端目标防空转、客户端胶囊/弹层、跨仓灵动岛/侧边栏共用）：
 * 仅统计 doc.archivedAt === null 且 card.submission === null && card.resolved == null && card.expiresAt > now。
 * 损坏/归属异常/缺失值 fail-closed 返回零计数，绝不猜测字段。
 * R112 起活跃判定复用 listActiveChoiceCardIds 同一状态机口径，杜绝两套判定漂移。
 */
export function summarizePendingChoices(rawMetadataValue: unknown, now: number, expectedAgentId?: string): PendingChoicesSummary {
  const pending = activeChoiceCards(rawMetadataValue, now, expectedAgentId);
  if (pending.length === 0) return { ...EMPTY_PENDING_SUMMARY, cardIds: [] };
  let earliest = pending[0]!.expiresAt;
  for (const card of pending) if (card.expiresAt < earliest) earliest = card.expiresAt;
  return { count: pending.length, cardIds: pending.map(card => card.cardId), earliestExpiresAt: earliest };
}

/** 匹配器双形态：命中本工具且 detail.input 可被本插件 schema 解析才返回。 */
export function matchChoiceToolCall(item: unknown): { input: ChoiceCardInput; inputKey: string } | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const record = item as Record<string, unknown>;
  if (record.type !== "tool_call") return undefined;
  // R145：只有真正执行完成且无错误的工具调用才是可绑定/可渲染的成功证据；
  // running/failed/canceled 绝不配卡、绝不显示，杜绝抢跑卡与重复卡。
  if (record.status !== "completed") return undefined;
  if (record.error !== null && record.error !== undefined) return undefined;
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
    note: z.string().max(MAX_NOTE_LENGTH).optional(),
  }).strict(),
  /** v0.8.12：旧版未接管 legacy 卡随追问收口的客户端显式 resolve 入口（与 agent 工具同一 ChoiceService.resolve）。 */
  z.object({
    agentId: z.string().min(1).max(256),
    action: z.literal("resolve"),
    cardId: z.string().min(1).max(64),
    reason: choiceResolveReasonSchema.optional(),
    note: z.string().trim().max(300).optional(),
  }).strict(),
]);
export type ChoiceControlInput = z.output<typeof choiceControlInputSchema>;

/** Agent 撤回/标已解决工具入参。 */
export const choiceResolveInputSchema = z.object({
  cardId: z.string().min(1).max(64),
  reason: choiceResolveReasonSchema.optional(),
  note: z.string().trim().max(300).optional(),
}).strict();
export type ChoiceResolveInput = z.output<typeof choiceResolveInputSchema>;

export const choiceControlOutputSchema = z.object({
  card: choiceCardViewSchema.optional(),
  cards: z.array(choiceCardViewSchema).optional(),
}).strict();
export type ChoiceControlOutput = z.output<typeof choiceControlOutputSchema>;

export const choicesRpc = defineRpc({
  name: CHOICES_RPC_NAME,
  input: choiceControlInputSchema,
  output: choiceControlOutputSchema,
  permissions: ["daemon.manage"],
});
