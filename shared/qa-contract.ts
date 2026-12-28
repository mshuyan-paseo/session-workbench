import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { MAX_AWAITING_CARDS_PER_TOPIC, MAX_CHOICE_CARDS_PER_TURN, MAX_NOTE_LENGTH, choiceCardPayloadSchema, choiceInputKey } from "./choices.ts";
import {
  QA_IMAGE_MAX_COUNT, QA_IMAGE_MAX_JSON_BYTES, QA_IMAGE_MAX_TOTAL_JSON_BYTES, QA_IMAGE_MIME_TYPES,
  QA_IMAGE_SUBMISSION_ID_REGEX,
  isCanonicalQaImageBase64, qaImageJsonBytes, sniffQaImageMimeFromBase64,
} from "./qa-images.ts";

/**
 * R145 问答面板 v3 共享权威契约（零 Node/RN 副作用，服务端/客户端/跨仓向量共用）。
 *
 * 三个 metadata 键的分工：
 *  - session-workbench-qa        新增 v1 权威轻索引（零原文；整份硬上限 64 KiB UTF-8）；
 *  - session-workbench-qa-staged 新增 v1 回合内暂存草稿（仅结构化卡片，不点亮任何状态；64 KiB）；
 *  - session-workbench-choices   R50 旧 v1 原样保留，仅 turn.after 原子提交时晋升正式卡。
 * 旧 session-workbench-qa-answers 冻结为只读 legacy，永不作为新状态真相或降级写入目标。
 */

export const QA_TOPICS_METADATA_KEY = "session-workbench-qa";
export const QA_STAGED_METADATA_KEY = "session-workbench-qa-staged";
/**
 * R184 amendment: ALL private extensions (curated read cursor, per-topic entrySeq, round watermark,
 * per-card private round mapping and the durable FIFO outbox) live under this single private key.
 * `session-workbench-qa` itself stays the frozen cross-plugin public 8-key/13-key contract.
 */
export const QA_STATE_METADATA_KEY = "session-workbench-qa-state";
/** Legacy interim outbox key written only before the state isolation amendment; read/migrated then removed. */
export const QA_OUTBOX_METADATA_KEY = "session-workbench-qa-outbox";
export const QA_SCHEMA_VERSION = 1 as const;
export const QA_OUTBOX_SCHEMA_VERSION = 1 as const;
export const QA_STATE_SCHEMA_VERSION = 1 as const;
export const QA_CONTROL_RPC_NAME = "session-workbench.qa.control";
export const QA_IMAGE_READ_RPC_NAME = "session-workbench.qa.image.read";
export const QA_FOCUS_SCREEN_ID = "session-workbench-qa-focus";
export const QA_FOLLOWUP_MESSAGE_PREFIX = "session-workbench:qa:follow:";
/** R167：仅保留导出以兼容旧调用方/类型；主聊无显式锚点已停用时间窗盲合并，此常量不再参与话题归属。 */
export const QA_CONTINUATION_WINDOW_MS = 15 * 60_000;
/** R162：主聊真实提问的极简语义标记工具（只传短标题/归并目标，绝不抄写回答正文）。 */
export const QA_MARK_TOOL = "mark_qa_topic";
export const QA_MARK_TOOL_TITLE_MAX_CODE_POINTS = 80;
/** R184 bounded background delivery retry cadence (max 3 automatic retries after the initial attempt). */
export const QA_QUEUE_RETRY_DELAYS_MS = [1000, 3000, 8000] as const;
export const QA_OUTBOX_MAX_JOBS = 64;
export const QA_OUTBOX_MAX_QUEUED_JOBS = 32;
/**
 * R203: terminal `sent` jobs are kept only as a bounded lightweight summary (idempotency/replay guard).
 * queued/failed jobs are never evicted by this bound.
 */
export const QA_OUTBOX_SENT_HISTORY_LIMIT = 12;

export const QA_LIMITS = {
  maxTopics: 40,
  maxActiveTopics: 30,
  maxProcessedTopics: 10,
  maxTitleCodePoints: 48,
  maxTurnIdLength: 128,
  maxMetaTurnRefsPerTopic: 8,
  maxReviewItems: 40,
  maxAwaitingCardsPerTopic: MAX_AWAITING_CARDS_PER_TOPIC,
  maxCardBindingsPerTopic: 64,
  maxStagedDrafts: MAX_CHOICE_CARDS_PER_TURN,
  maxStagedMarks: 8,
  maxMetadataBytes: 64 * 1024,
  maxStagingBytes: 64 * 1024,
  maxOutboxBytes: 1024 * 1024,
  maxStateBytes: 1024 * 1024 + 64 * 1024,
  maxTopicSeq: 999_999_999,
} as const;

/**
 * F-05：一次规则 A 批次可携带的卡片 ID 上限 = 界面合法可持有的最大待确认卡数（全部活跃主题 × 每主题 awaiting 上限）。
 * 输入 cards/supersedeCardIds、outbox job/effect 与带图账本全部引用这一个常量，禁止再散落数字上限。
 */
export const QA_MAX_CARDS_PER_BATCH = QA_LIMITS.maxActiveTopics * QA_LIMITS.maxAwaitingCardsPerTopic;

const safeNonNegInt = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const safePosInt = z.number().int().positive().max(QA_LIMITS.maxTopicSeq);
export const qaTopicIdSchema = z.string().regex(/^qa-[1-9]\d{0,8}$/);
export const qaStageIdSchema = z.string().regex(/^qs-[1-9]\d{0,8}$/);
export const qaCardIdSchema = z.string().regex(/^c-[1-9]\d{0,8}$/);
export const qaTurnIdSchema = z.string().min(1).max(QA_LIMITS.maxTurnIdLength)
  .refine(s => s.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(s), "turnId 非法");
export const qaCallIdSchema = z.string().min(1).max(256)
  .refine(s => !/[\u0000-\u001f\u007f]/.test(s), "callId 非法");
export const qaAgentIdSchema = z.string()
  .min(1)
  .max(256)
  .refine(value => value === value.trim(), "agentId 不能含首尾空白")
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, "agentId 仅允许字母/数字开头，且只含字母、数字、._:-");

/** 标题：不可变、单行、纯文本；长度按 Unicode code points（emoji 计 1）。 */
export const qaTitleSchema = z.string().min(1)
  .refine(s => Array.from(s).length <= QA_LIMITS.maxTitleCodePoints, "标题超过 48 个字符")
  .refine(s => s.trim() === s && !/[\r\n\t\u0000-\u001f\u007f]/.test(s), "标题必须单行无控制符");

/**
 * R162：mark_qa_topic 入参仅允许 title/topicId 两个轻量字段，strict 拒绝任何回答正文/未知字段。
 * title 入参按“字”上限 80 code points 校验，落盘主题仍沿用既有 qaTitleSchema（≤48 code points）统一裁剪。
 */
const qaMarkTitleInputSchema = z.string().superRefine((raw, ctx) => {
  const collapsed = raw.replace(/[\s\u0000-\u001f\u007f]+/gu, " ").trim();
  const points = Array.from(collapsed);
  if (points.length === 0) {
    ctx.addIssue({ code: "custom", message: "title 不能为空" });
  } else if (points.length > QA_MARK_TOOL_TITLE_MAX_CODE_POINTS) {
    ctx.addIssue({ code: "custom", message: `title 最多 ${QA_MARK_TOOL_TITLE_MAX_CODE_POINTS} 个字符` });
  }
}).transform(raw => normalizeQaTitle(raw, QA_LIMITS.maxTitleCodePoints));

export const qaMarkTopicInputSchema = z.object({
  title: qaMarkTitleInputSchema.optional(),
  topicId: qaTopicIdSchema.optional(),
}).strict();
export type QaMarkTopicInput = z.output<typeof qaMarkTopicInputSchema>;

/** 标记配对指纹：与字段书写顺序无关，服务端暂存与 timeline completed tool_call 共用同一归一结果。 */
export function qaMarkInputKey(input: Pick<QaMarkTopicInput, "title" | "topicId">): string {
  return JSON.stringify([input.title ?? null, input.topicId ?? null]);
}

export const qaCardBindingSchema = z.object({
  cardId: qaCardIdSchema,
  callId: qaCallIdSchema,
  turnId: qaTurnIdSchema,
  attachedAt: safeNonNegInt,
}).strict();

export const qaAwaitingSchema = z.object({
  cardIds: z.array(qaCardIdSchema).min(1).max(QA_LIMITS.maxAwaitingCardsPerTopic),
  expiresAt: safeNonNegInt,
}).strict();

export const qaTopicSchema = z.object({
  topicId: qaTopicIdSchema,
  seq: safePosInt,
  title: qaTitleSchema,
  createdAt: safeNonNegInt,
  updatedAt: safeNonNegInt,
  settledAt: safeNonNegInt.nullable(),
  revision: safePosInt,
  unreadAssistant: z.boolean(),
  awaiting: qaAwaitingSchema.nullable(),
  turnCount: safePosInt,
  turnIds: z.array(qaTurnIdSchema).max(QA_LIMITS.maxMetaTurnRefsPerTopic),
  lastAssistantTurnId: qaTurnIdSchema.nullable(),
  cardBindings: z.array(qaCardBindingSchema).max(QA_LIMITS.maxCardBindingsPerTopic),
}).strict().superRefine((t, ctx) => {
  if (!t.topicId.endsWith(`-${t.seq}`)) ctx.addIssue({ code: "custom", path: ["seq"], message: "seq 与 topicId 不一致" });
  if (new Set(t.awaiting?.cardIds ?? []).size !== (t.awaiting?.cardIds.length ?? 0)) {
    ctx.addIssue({ code: "custom", path: ["awaiting", "cardIds"], message: "待选卡号重复" });
  }
  if (t.awaiting && t.awaiting.expiresAt < t.updatedAt) {
    ctx.addIssue({ code: "custom", path: ["awaiting", "expiresAt"], message: "待选到期时间早于更新时间" });
  }
  if (new Set(t.turnIds).size !== t.turnIds.length) {
    ctx.addIssue({ code: "custom", path: ["turnIds"], message: "turnIds 重复" });
  }
  if (t.unreadAssistant && t.lastAssistantTurnId === null) {
    ctx.addIssue({ code: "custom", path: ["lastAssistantTurnId"], message: "有未读 AI 原文必须有最后助手回合指针" });
  }
  if (new Set(t.cardBindings.map(b => b.cardId)).size !== t.cardBindings.length) {
    ctx.addIssue({ code: "custom", path: ["cardBindings"], message: "cardBindings cardId 重复" });
  }
  if (new Set(t.cardBindings.map(b => b.callId)).size !== t.cardBindings.length) {
    ctx.addIssue({ code: "custom", path: ["cardBindings"], message: "cardBindings callId 重复" });
  }
});
export const qaReviewItemSchema = z.object({
  topicId: qaTopicIdSchema,
  unreadAssistant: z.boolean(),
  awaitingExpiresAt: safeNonNegInt.nullable(),
}).strict().superRefine((v, ctx) => {
  if (!v.unreadAssistant && v.awaitingExpiresAt === null) {
    ctx.addIssue({ code: "custom", message: "非可处理主题不得进入 review.items" });
  }
});
export type QaReviewItem = z.output<typeof qaReviewItemSchema>;

export const qaReviewSchema = z.object({
  alertRevision: safeNonNegInt,
  pendingCount: safeNonNegInt.max(QA_LIMITS.maxReviewItems),
  unreadCount: safeNonNegInt.max(QA_LIMITS.maxReviewItems),
  actionableCount: safeNonNegInt.max(QA_LIMITS.maxReviewItems),
  earliestExpiresAt: safeNonNegInt.nullable(),
  items: z.array(qaReviewItemSchema).max(QA_LIMITS.maxReviewItems),
}).strict().superRefine((r, ctx) => {
  const ids = new Set<string>();
  for (const it of r.items) {
    if (ids.has(it.topicId)) ctx.addIssue({ code: "custom", path: ["items"], message: "review.items topicId 重复" });
    ids.add(it.topicId);
  }
  if (r.actionableCount !== r.pendingCount + r.unreadCount) {
    ctx.addIssue({ code: "custom", path: ["actionableCount"], message: "actionableCount 必须等于 pendingCount + unreadCount" });
  }
  if (r.actionableCount !== r.items.length) {
    ctx.addIssue({ code: "custom", path: ["items"], message: "items 长度必须等于 actionableCount" });
  }
  if (r.pendingCount === 0 && r.earliestExpiresAt !== null) {
    ctx.addIssue({ code: "custom", path: ["earliestExpiresAt"], message: "无待决策时最早到期必须为 null" });
  }
});
export type QaReview = z.output<typeof qaReviewSchema>;

/** 跨仓只读投影（R146/R147 与 R145 共用同一判定）。 */
export interface EffectiveReview {
  actionable: boolean;
  pendingCount: number;
  unreadCount: number;
  actionableCount: number;
  earliestExpiresAt: number | null;
  alertRevision: number;
}

function sortedTopics(doc: QaDoc): QaTopic[] {
  return Object.values(doc.topics).sort((a, b) => a.seq - b.seq);
}

/** 纯函数：按 now 从 topics 派生规范化 review（不含 alertRevision 自增逻辑，沿用传入代际）。 */
export function deriveReview(doc: Pick<QaDoc, "topics">, now: number, alertRevision: number): QaReview {
  let pendingCount = 0;
  let unreadCount = 0;
  let earliestExpiresAt: number | null = null;
  const items: QaReviewItem[] = [];
  for (const topic of sortedTopics(doc as QaDoc)) {
    const pending = topic.awaiting !== null && topic.awaiting.expiresAt > now;
    if (pending) {
      pendingCount += 1;
      const expiresAt = topic.awaiting!.expiresAt;
      if (earliestExpiresAt === null || expiresAt < earliestExpiresAt) earliestExpiresAt = expiresAt;
      items.push({ topicId: topic.topicId, unreadAssistant: topic.unreadAssistant, awaitingExpiresAt: expiresAt });
    } else if (topic.unreadAssistant) {
      unreadCount += 1;
      items.push({ topicId: topic.topicId, unreadAssistant: true, awaitingExpiresAt: null });
    }
  }
  return {
    alertRevision,
    pendingCount,
    unreadCount,
    actionableCount: pendingCount + unreadCount,
    earliestExpiresAt,
    items,
  };
}

/** 按 now 对已知合法文档求有效判定（供 R145/R146/R147 对拍）。 */
export function effectiveReviewOfDoc(doc: Pick<QaDoc, "topics" | "review">, now: number): EffectiveReview {
  let pendingCount = 0;
  let unreadCount = 0;
  let earliestExpiresAt: number | null = null;
  for (const topic of Object.values(doc.topics)) {
    const pending = topic.awaiting !== null && topic.awaiting.expiresAt > now;
    if (pending) {
      pendingCount += 1;
      if (earliestExpiresAt === null || topic.awaiting!.expiresAt < earliestExpiresAt) earliestExpiresAt = topic.awaiting!.expiresAt;
    } else if (topic.unreadAssistant) {
      unreadCount += 1;
    }
  }
  return {
    actionable: pendingCount + unreadCount > 0,
    pendingCount,
    unreadCount,
    actionableCount: pendingCount + unreadCount,
    earliestExpiresAt,
    alertRevision: doc.review.alertRevision,
  };
}

export const qaDocSchema = z.object({
  version: z.literal(1),
  agentId: qaAgentIdSchema,
  revision: safeNonNegInt,
  nextSeq: z.number().int().nonnegative().max(QA_LIMITS.maxTopicSeq),
  archivedAt: safeNonNegInt.nullable(),
  updatedAt: safeNonNegInt,
  review: qaReviewSchema,
  topics: z.record(qaTopicIdSchema, qaTopicSchema),
}).strict().superRefine((doc, ctx) => {
  const keys = Object.keys(doc.topics);
  if (keys.length > QA_LIMITS.maxTopics) ctx.addIssue({ code: "custom", path: ["topics"], message: "问答主题超上限" });
  let active = 0;
  let processed = 0;
  for (const key of keys) {
    const t = doc.topics[key]!;
    if (t.topicId !== key) ctx.addIssue({ code: "custom", path: ["topics", key], message: "键与 topicId 不一致" });
    if (t.seq > doc.nextSeq) ctx.addIssue({ code: "custom", path: ["topics", key, "seq"], message: "seq 超过 nextSeq" });
    if (t.updatedAt > doc.updatedAt) ctx.addIssue({ code: "custom", path: ["topics", key, "updatedAt"], message: "主题更新时间超过文档更新时间" });
    const pending = t.awaiting !== null && t.awaiting.expiresAt > doc.updatedAt;
    if (pending || t.unreadAssistant) {
      if (t.settledAt !== null) ctx.addIssue({ code: "custom", path: ["topics", key, "settledAt"], message: "仍可行动主题 settledAt 必须为 null" });
    } else if (t.settledAt === null) {
      ctx.addIssue({ code: "custom", path: ["topics", key, "settledAt"], message: "已处理主题必须有 settledAt" });
    }
    if (t.awaiting !== null && t.awaiting.expiresAt <= doc.updatedAt) {
      ctx.addIssue({ code: "custom", path: ["topics", key, "awaiting"], message: "review 未清理已到期 awaiting" });
    }
    if (t.settledAt === null) active += 1; else processed += 1;
  }
  if (active > QA_LIMITS.maxActiveTopics) ctx.addIssue({ code: "custom", path: ["topics"], message: "活跃问答主题超上限" });
  if (processed > QA_LIMITS.maxProcessedTopics) ctx.addIssue({ code: "custom", path: ["topics"], message: "已处理问答主题超上限" });
  const expected = deriveReview(doc, doc.updatedAt, doc.review.alertRevision);
  const r = doc.review;
  if (r.pendingCount !== expected.pendingCount || r.unreadCount !== expected.unreadCount
    || r.actionableCount !== expected.actionableCount || r.earliestExpiresAt !== expected.earliestExpiresAt) {
    ctx.addIssue({ code: "custom", path: ["review"], message: "review 计数必须与 topics 在 updatedAt 当刻派生一致" });
  } else if (r.items.length !== expected.items.length || r.items.some((it, i) => {
    const e = expected.items[i]!;
    return it.topicId !== e.topicId || it.unreadAssistant !== e.unreadAssistant || it.awaitingExpiresAt !== e.awaitingExpiresAt;
  })) {
    ctx.addIssue({ code: "custom", path: ["review", "items"], message: "review.items 必须与 topics 派生完全一致" });
  }
});
/** Frozen public wire types (strictly 8 doc keys / 13 topic keys / 4 binding keys). */
export type QaPublicDoc = z.output<typeof qaDocSchema>;
export type QaPublicTopic = z.output<typeof qaTopicSchema>;
export type QaPublicCardBinding = z.output<typeof qaCardBindingSchema>;
/**
 * In-process working view hydrated by the plugin from public doc + private state. The four annotated
 * properties are NEVER persisted inside `session-workbench-qa`; serializers strip them to private state.
 */
export type QaTopic = Omit<QaPublicTopic, "cardBindings"> & {
  /** R174 curated admission ordinal (private; legacy fallback is seq). */
  entrySeq?: number;
  /** R184 highest explicitly consumed round ordinal (private; missing == 0). */
  consumedUpToRoundSeq?: number;
  cardBindings: Array<QaPublicCardBinding & { roundSeq?: number }>;
};
export type QaDoc = Omit<QaPublicDoc, "topics"> & {
  /** R174 CRDT max-register curated read cursor (private; missing == 0). */
  readUpToSeq?: number;
  topics: Record<string, QaTopic>;
};

export function newQaDoc(agentId: string): QaDoc {
  return {
    version: 1, agentId, revision: 0, nextSeq: 0, archivedAt: null, updatedAt: 0,
    review: { alertRevision: 0, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: {},
  };
}

/* --------------------------- R184 durable outbox contract --------------------------- */

/** Exact pre-consumption snapshot for one affected topic; lets a terminal failure atomically restore it. */
export const qaOutboxTopicEffectSchema = z.object({
  topicId: qaTopicIdSchema,
  previousWatermark: safeNonNegInt,
  appliedWatermark: safeNonNegInt,
  previousUnreadAssistant: z.boolean(),
  previousSettledAt: safeNonNegInt.nullable(),
  previousAwaitingCardIds: z.array(qaCardIdSchema).max(QA_LIMITS.maxAwaitingCardsPerTopic),
  submittedCardIds: z.array(qaCardIdSchema).max(QA_MAX_CARDS_PER_BATCH),
  /**
   * v0.8.12 规则 A：本任务在同事务中收口为 superseded（未触碰/未填且未被用户提交）的卡片 ID；
   * 仅记录本次真正 resolved 的卡片；提交回执或宿主终态失败时可精确回翻这些卡片为待确认，迟到成功时可重新原子收口。
   */
  supersededCardIds: z.array(qaCardIdSchema).max(QA_MAX_CARDS_PER_BATCH).optional(),
  /** R184 r2 M3: topic.turnCount at the moment this job consumed it; newer rounds protect failure rollback. */
  turnCountAfter: safePosInt.optional(),
}).strict().superRefine((e, ctx) => {
  if (e.appliedWatermark < e.previousWatermark) {
    ctx.addIssue({ code: "custom", path: ["appliedWatermark"], message: "消费水位快照不可倒退" });
  }
});
export type QaOutboxTopicEffect = z.output<typeof qaOutboxTopicEffectSchema>;

/**
 * R184 UI retry snapshot: raw unformatted composer text + annotation drafts that were CAS-cleaned at first-phase
 * acceptance. Never used for delivery (queuedPayloadText is the sole wire payload); only lets a terminal failed job
 * rehydrate the exact editable inputs on any device that opens the panel after the failure.
 */
export const qaOutboxRecoveryAnnotationSchema = z.object({
  question: z.string().min(1).max(32_000),
  anchor: z.object({
    messageId: z.string().min(1).max(512),
    // QA focus annotations (native selection and DOM fallback) legitimately carry an empty rowId.
    rowId: z.string().max(512),
    start: safeNonNegInt,
    end: safeNonNegInt,
    quote: z.string().max(64_000),
    prefix: z.string().max(64_000),
    suffix: z.string().max(64_000),
  }).strict(),
}).strict();
export const qaOutboxRecoverySchema = z.object({
  followText: z.string().max(32_000).optional(),
  annotations: z.array(qaOutboxRecoveryAnnotationSchema).max(50).optional(),
}).strict();
export type QaOutboxRecovery = z.output<typeof qaOutboxRecoverySchema>;

export const qaOutboxJobSchema = z.object({
  jobId: z.string().regex(/^qj-[1-9]\d{0,8}$/),
  order: safePosInt,
  kind: z.enum(["cards", "text"]),
  messageId: z.string().min(1).max(300),
  /**
   * Exact formatted merged payload; automatic retries always resend these same bytes with the same messageId.
   * R203: required while queued/failed, stripped immediately once the job settles as `sent`.
   */
  queuedPayloadText: z.string().min(1).max(262_144).optional(),
  createdAt: safeNonNegInt,
  submittedAt: safeNonNegInt,
  status: z.enum(["queued", "sent", "failed"]),
  /** Number of automatic retries already consumed (0 on first attempt). */
  attempts: safeNonNegInt.max(100),
  nextAttemptAt: safeNonNegInt.optional(),
  cardIds: z.array(qaCardIdSchema).max(QA_MAX_CARDS_PER_BATCH),
  /** v0.8.12 规则 A：随本任务原子收口的未触碰卡片 ID（可为纯文字/纯图片任务；cardIds 仍只表示真正提交的卡）。 */
  supersededCardIds: z.array(qaCardIdSchema).max(QA_MAX_CARDS_PER_BATCH).optional(),
  consumeUnreadUpToSeq: safeNonNegInt.optional(),
  /** Exact cumulative-read cursor before/after first-phase consumption; terminal failure restores it when unchanged. */
  previousReadUpToSeq: safeNonNegInt.optional(),
  appliedReadUpToSeq: safeNonNegInt.optional(),
  followTopicId: qaTopicIdSchema.optional(),
  payloadHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /**
   * R203: compact SHA-256 of the raw recovery intent (followText + annotations). Queued/failed keep the full
   * recovery snapshot; a sent summary keeps only this hash so rapid same-intent replay protection survives slimming.
   */
  recoveryIntentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /**
   * R184 r2 M1: post-admission QA progress fingerprint for pure-text replay deduplication. Captured for every text job
   * (even when topicEffects=[]), so any newer assistant round or document/topic progress invalidates queued/sent replay.
   */
  replayProgressFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** Required while queued/failed for exact failure rollback; stripped once settled as `sent`. */
  topicEffects: z.array(qaOutboxTopicEffectSchema).max(QA_LIMITS.maxTopics).optional(),
  recovery: qaOutboxRecoverySchema.optional(),
  failureReason: z.string().max(500).optional(),
  sentAt: safeNonNegInt.optional(),
  failedAt: safeNonNegInt.optional(),
}).strict().superRefine((job, ctx) => {
  if (job.kind === "cards" && job.cardIds.length === 0) {
    ctx.addIssue({ code: "custom", path: ["cardIds"], message: "卡片入队任务必须携带 cardIds" });
  }
  if (job.kind === "text" && job.cardIds.length > 0) {
    ctx.addIssue({ code: "custom", path: ["cardIds"], message: "纯文字入队任务不得携带 cardIds" });
  }
  if (job.status !== "sent") {
    if (job.queuedPayloadText === undefined) {
      ctx.addIssue({ code: "custom", path: ["queuedPayloadText"], message: "未送达任务必须持久化精确待发载荷" });
    }
    if (job.topicEffects === undefined) {
      ctx.addIssue({ code: "custom", path: ["topicEffects"], message: "未送达任务必须持久化主题效果快照" });
    }
  }
  if (job.status === "sent" && job.sentAt === undefined) {
    ctx.addIssue({ code: "custom", path: ["sentAt"], message: "已送达任务必须带 sentAt" });
  }
  if (job.status === "failed" && (job.failedAt === undefined || job.failureReason === undefined)) {
    ctx.addIssue({ code: "custom", path: ["failedAt"], message: "失败任务必须带 failedAt/failureReason" });
  }
});
export type QaOutboxJob = z.output<typeof qaOutboxJobSchema>;

export const qaOutboxDocSchema = z.object({
  version: z.literal(QA_OUTBOX_SCHEMA_VERSION),
  agentId: qaAgentIdSchema,
  nextSeq: z.number().int().nonnegative().max(QA_LIMITS.maxTopicSeq),
  updatedAt: safeNonNegInt,
  jobs: z.array(qaOutboxJobSchema).max(QA_LIMITS.maxTopics + QA_OUTBOX_MAX_JOBS),
}).strict().superRefine((doc, ctx) => {
  const ids = new Set<string>();
  const orders = new Set<number>();
  for (let i = 0; i < doc.jobs.length; i += 1) {
    const job = doc.jobs[i]!;
    if (ids.has(job.jobId)) ctx.addIssue({ code: "custom", path: ["jobs", i, "jobId"], message: "jobId 重复" });
    ids.add(job.jobId);
    if (orders.has(job.order)) ctx.addIssue({ code: "custom", path: ["jobs", i, "order"], message: "任务顺序号重复" });
    orders.add(job.order);
    if (job.order > doc.nextSeq) ctx.addIssue({ code: "custom", path: ["jobs", i, "order"], message: "任务顺序号超过 nextSeq" });
  }
});
export type QaOutboxDoc = z.output<typeof qaOutboxDocSchema>;

export function newQaOutboxDoc(agentId: string): QaOutboxDoc {
  return { version: QA_OUTBOX_SCHEMA_VERSION, agentId, nextSeq: 0, updatedAt: 0, jobs: [] };
}

/**
 * R203 terminal sent summary. Drops every large recovery/delivery-only field while keeping the lightweight
 * idempotency, replay-fingerprint and client-supersession witnesses. Legacy fat sent jobs are accepted by the
 * reader and normalize through this function on the next write.
 */
export function slimQaOutboxSentJob(job: QaOutboxJob): QaOutboxJob {
  if (job.status !== "sent") return job;
  // Typed construction only: every persistence boundary validates the full document once after projection.
  return {
    jobId: job.jobId,
    order: job.order,
    kind: job.kind,
    messageId: job.messageId,
    createdAt: job.createdAt,
    submittedAt: job.submittedAt,
    status: "sent",
    attempts: job.attempts,
    cardIds: [...job.cardIds],
    ...(job.supersededCardIds !== undefined && job.supersededCardIds.length > 0 ? { supersededCardIds: [...job.supersededCardIds] } : {}),
    ...(job.followTopicId !== undefined ? { followTopicId: job.followTopicId } : {}),
    ...(job.payloadHash !== undefined ? { payloadHash: job.payloadHash } : {}),
    ...(job.recoveryIntentHash !== undefined ? { recoveryIntentHash: job.recoveryIntentHash } : {}),
    ...(job.replayProgressFingerprint !== undefined ? { replayProgressFingerprint: job.replayProgressFingerprint } : {}),
    sentAt: job.sentAt!,
  };
}

/**
 * R203 canonical outbox projection used by every persistence write: slim every `sent` job and retain only the
 * most recent bounded sent summaries. queued/failed jobs are preserved verbatim and never evicted here.
 */
export function canonicalizeQaOutboxDoc(doc: QaOutboxDoc): QaOutboxDoc {
  const sent = doc.jobs.filter(job => job.status === "sent");
  let keepSentIds: Set<string> | null = null;
  if (sent.length > QA_OUTBOX_SENT_HISTORY_LIMIT) {
    const ranked = sent.slice().sort((a, b) => {
      const sentDiff = (b.sentAt ?? 0) - (a.sentAt ?? 0);
      return sentDiff !== 0 ? sentDiff : b.order - a.order;
    });
    keepSentIds = new Set(ranked.slice(0, QA_OUTBOX_SENT_HISTORY_LIMIT).map(job => job.jobId));
  }
  const jobs = doc.jobs
    .filter(job => job.status !== "sent" || keepSentIds === null || keepSentIds.has(job.jobId))
    .map(job => job.status === "sent" ? slimQaOutboxSentJob(job) : job);
  return { ...doc, jobs };
}

/* ------------------- R184 amendment: private plugin-only state contract ------------------- */

/**
 * Per-topic private state. `entrySeq` is the curated admission ordinal; `consumedUpToRoundSeq` is the
 * explicit round boundary; `cardRounds` maps cardId -> private round ordinal for partial-submit caps.
 * None of these keys is ever written to the frozen `session-workbench-qa` public document.
 */
export const qaTopicPrivateStateSchema = z.object({
  entrySeq: safePosInt,
  consumedUpToRoundSeq: safeNonNegInt.optional(),
  cardRounds: z.record(qaCardIdSchema, safePosInt).optional(),
}).strict();
export type QaTopicPrivateState = z.output<typeof qaTopicPrivateStateSchema>;

export const qaStateDocSchema = z.object({
  version: z.literal(QA_STATE_SCHEMA_VERSION),
  agentId: qaAgentIdSchema,
  updatedAt: safeNonNegInt,
  readUpToSeq: safeNonNegInt,
  topics: z.record(qaTopicIdSchema, qaTopicPrivateStateSchema),
  outbox: qaOutboxDocSchema.nullable(),
}).strict().superRefine((state, ctx) => {
  const keys = Object.keys(state.topics);
  if (keys.length > QA_LIMITS.maxTopics) ctx.addIssue({ code: "custom", path: ["topics"], message: "私有主题状态超上限" });
  if (state.outbox !== null && state.outbox.agentId !== state.agentId) {
    ctx.addIssue({ code: "custom", path: ["outbox", "agentId"], message: "outbox 归属与私有状态不一致" });
  }
});
export type QaStateDoc = z.output<typeof qaStateDocSchema>;

export function newQaStateDoc(agentId: string): QaStateDoc {
  return { version: QA_STATE_SCHEMA_VERSION, agentId, updatedAt: 0, readUpToSeq: 0, topics: {}, outbox: null };
}

/** Strip every private extension and validate the exact frozen public document (8/13/6/3 keys). */
export function serializeQaPublicDoc(doc: QaDoc | QaPublicDoc): QaPublicDoc {
  const topics: Record<string, QaPublicTopic> = {};
  for (const topic of Object.values(doc.topics) as QaTopic[]) {
    topics[topic.topicId] = qaTopicSchema.parse({
      topicId: topic.topicId,
      seq: topic.seq,
      title: topic.title,
      createdAt: topic.createdAt,
      updatedAt: topic.updatedAt,
      settledAt: topic.settledAt,
      revision: topic.revision,
      unreadAssistant: topic.unreadAssistant,
      awaiting: topic.awaiting === null ? null : { cardIds: [...topic.awaiting.cardIds], expiresAt: topic.awaiting.expiresAt },
      turnCount: topic.turnCount,
      turnIds: [...topic.turnIds],
      lastAssistantTurnId: topic.lastAssistantTurnId,
      cardBindings: topic.cardBindings.map(binding => ({
        cardId: binding.cardId,
        callId: binding.callId,
        turnId: binding.turnId,
        attachedAt: binding.attachedAt,
      })),
    });
  }
  const publicDoc = qaDocSchema.parse({
    version: doc.version,
    agentId: doc.agentId,
    revision: doc.revision,
    nextSeq: doc.nextSeq,
    archivedAt: doc.archivedAt,
    updatedAt: doc.updatedAt,
    review: {
      alertRevision: doc.review.alertRevision,
      pendingCount: doc.review.pendingCount,
      unreadCount: doc.review.unreadCount,
      actionableCount: doc.review.actionableCount,
      earliestExpiresAt: doc.review.earliestExpiresAt,
      items: doc.review.items.map(item => ({ topicId: item.topicId, unreadAssistant: item.unreadAssistant, awaitingExpiresAt: item.awaitingExpiresAt })),
    },
    topics,
  });
  assertQaDocSize(publicDoc);
  return publicDoc;
}

/** Project working doc + outbox into the single private state key. */
export function projectQaStateDoc(agentId: string, doc: QaDoc, outbox: QaOutboxDoc | null, updatedAt: number): QaStateDoc {
  const topics: Record<string, QaTopicPrivateState> = {};
  for (const topic of Object.values(doc.topics)) {
    const entrySeq = typeof topic.entrySeq === "number" ? topic.entrySeq : topic.seq;
    const watermark = topic.consumedUpToRoundSeq ?? 0;
    const cardRounds: Record<string, number> = {};
    for (const binding of topic.cardBindings) {
      if (typeof binding.roundSeq === "number") cardRounds[binding.cardId] = binding.roundSeq;
    }
    topics[topic.topicId] = {
      entrySeq,
      ...(watermark > 0 ? { consumedUpToRoundSeq: watermark } : {}),
      ...(Object.keys(cardRounds).length > 0 ? { cardRounds } : {}),
    };
  }
  return qaStateDocSchema.parse({
    version: QA_STATE_SCHEMA_VERSION,
    agentId,
    updatedAt: Math.max(0, Math.trunc(updatedAt)),
    readUpToSeq: Math.max(0, Math.trunc(doc.readUpToSeq ?? 0)),
    topics,
    outbox: outbox === null ? null : canonicalizeQaOutboxDoc(outbox),
  });
}

/** Rehydrate the in-process working view from a clean public document + private state. */
export function hydrateQaWorkingDoc(publicDoc: QaPublicDoc | QaDoc, state: QaStateDoc): QaDoc {
  const topics: Record<string, QaTopic> = {};
  for (const topic of Object.values(publicDoc.topics)) {
    const privateTopic = state.topics[topic.topicId];
    const entrySeq = privateTopic?.entrySeq ?? topic.seq;
    const consumed = privateTopic?.consumedUpToRoundSeq ?? 0;
    if (consumed > topic.turnCount) throw new Error("私有轮次水位超过主题总轮数");
    const cardRounds = privateTopic?.cardRounds ?? {};
    const bindings = topic.cardBindings.map(binding => {
      const roundSeq = cardRounds[binding.cardId];
      if (roundSeq !== undefined && roundSeq > topic.turnCount) throw new Error("私有卡片轮次超过主题总轮数");
      return roundSeq === undefined ? { ...binding } : { ...binding, roundSeq };
    });
    topics[topic.topicId] = {
      ...topic,
      awaiting: topic.awaiting === null ? null : { cardIds: [...topic.awaiting.cardIds], expiresAt: topic.awaiting.expiresAt },
      turnIds: [...topic.turnIds],
      entrySeq,
      ...(consumed > 0 ? { consumedUpToRoundSeq: consumed } : {}),
      cardBindings: bindings,
    };
  }
  const readUpToSeq = state.readUpToSeq ?? 0;
  return {
    ...publicDoc,
    readUpToSeq,
    topics: topics as Record<string, QaTopic>,
  } as QaDoc;
}

/** Validate a working doc (including private projections) and rehydrate its working fields. */
export function validateWorkingQaDoc(doc: QaDoc): QaDoc {
  const publicDoc = serializeQaPublicDoc(doc);
  const state = projectQaStateDoc(doc.agentId, doc, null, doc.updatedAt);
  // projectQaStateDoc with null outbox is only for validation here; state projection for persistence passes real outbox.
  return hydrateQaWorkingDoc(publicDoc, { ...state, readUpToSeq: Math.max(0, Math.trunc(doc.readUpToSeq ?? 0)) });
}

export interface QaStoredProjection {
  /** Clean hydrated working document; persistence must serialize it back through serializeQaPublicDoc. */
  qa: QaDoc;
  state: QaStateDoc;
  /** True when legacy private fields, a missing state doc, stale state keys or legacy outbox need a healing write. */
  dirty: boolean;
  legacyOutboxKey: boolean;
}

/**
 * R184 migration/self-heal reader. Accepts frozen v0.8.6 public docs with dirty extras
 * (`readUpToSeq`, `topic.entrySeq`), interim extras (`consumedUpToRoundSeq`, `cardBindings[].roundSeq`)
 * and the interim outbox key, extracts them into private state, strips them from the public object and
 * strictly validates both resulting contracts. Any unknown key, corrupt value or foreign owner => null.
 */
export function parseQaStoredProjection(
  rawPublic: unknown,
  rawState: unknown,
  expectedAgentId: string,
  rawLegacyOutbox?: unknown,
): QaStoredProjection | null {
  if (typeof expectedAgentId !== "string" || expectedAgentId.length === 0) return null;
  if (rawPublic === undefined || rawPublic === null) return null;
  const normalized = normalizeQaRawJson(rawPublic, QA_LIMITS.maxMetadataBytes);
  if (!normalized.ok) return null;
  let dirty = false;
  let legacyRead = 0;
  const legacyTopics: Record<string, QaTopicPrivateState> = {};
  try {
    if (typeof normalized.value !== "object" || normalized.value === null || Array.isArray(normalized.value)) return null;
    const rawDoc = normalized.value as Record<string, unknown>;
    if (Object.hasOwn(rawDoc, "readUpToSeq")) {
      const parsed = safeNonNegInt.safeParse(rawDoc.readUpToSeq);
      if (!parsed.success) return null;
      legacyRead = parsed.data;
      delete rawDoc.readUpToSeq;
      dirty = true;
    }
    const rawTopics = rawDoc.topics;
    if (typeof rawTopics !== "object" || rawTopics === null || Array.isArray(rawTopics)) return null;
    for (const key of Object.keys(rawTopics as Record<string, unknown>)) {
      const rawTopic = (rawTopics as Record<string, unknown>)[key];
      if (typeof rawTopic !== "object" || rawTopic === null || Array.isArray(rawTopic)) continue;
      const topic = rawTopic as Record<string, unknown>;
      let entrySeq: number | undefined;
      if (Object.hasOwn(topic, "entrySeq")) {
        const parsed = safePosInt.safeParse(topic.entrySeq);
        if (!parsed.success) return null;
        entrySeq = parsed.data;
        delete topic.entrySeq;
        dirty = true;
      }
      let consumed: number | undefined;
      if (Object.hasOwn(topic, "consumedUpToRoundSeq")) {
        const parsed = safeNonNegInt.safeParse(topic.consumedUpToRoundSeq);
        if (!parsed.success) return null;
        consumed = parsed.data;
        delete topic.consumedUpToRoundSeq;
        dirty = true;
      }
      const cardRounds: Record<string, number> = {};
      if (Array.isArray(topic.cardBindings)) {
        for (const rawBinding of topic.cardBindings) {
          if (typeof rawBinding !== "object" || rawBinding === null || Array.isArray(rawBinding)) continue;
          const binding = rawBinding as Record<string, unknown>;
          if (!Object.hasOwn(binding, "roundSeq")) continue;
          const roundSeq = safePosInt.safeParse(binding.roundSeq);
          const cardId = qaCardIdSchema.safeParse(binding.cardId);
          if (!roundSeq.success || !cardId.success) return null;
          cardRounds[cardId.data] = roundSeq.data;
          delete binding.roundSeq;
          dirty = true;
        }
      }
      legacyTopics[key] = {
        entrySeq: entrySeq ?? (typeof topic.seq === "number" ? topic.seq : 1),
        ...(consumed !== undefined && consumed > 0 ? { consumedUpToRoundSeq: consumed } : {}),
        ...(Object.keys(cardRounds).length > 0 ? { cardRounds } : {}),
      };
    }
  } catch { return null; }
  let publicDoc: QaPublicDoc;
  try {
    // The pre-strip clone may have breached 64 KiB only while carrying legacy extras; validate cleaned bytes again.
    const cleaned = normalizeQaRawJson(normalized.value, QA_LIMITS.maxMetadataBytes);
    if (!cleaned.ok) return null;
    const parsed = qaDocSchema.safeParse(cleaned.value, { jitless: true });
    if (!parsed.success) return null;
    publicDoc = parsed.data;
  } catch { return null; }
  if (publicDoc.agentId !== expectedAgentId) return null;
  let parsedState: QaStateDoc | null = null;
  if (rawState !== undefined && rawState !== null) {
    const normalizedState = normalizeQaRawJson(rawState, QA_LIMITS.maxStateBytes);
    if (!normalizedState.ok) return null;
    try {
      const parsed = qaStateDocSchema.safeParse(normalizedState.value, { jitless: true });
      if (!parsed.success || parsed.data.agentId !== expectedAgentId) return null;
      parsedState = parsed.data;
    } catch { return null; }
  }
  let parsedLegacyOutbox: QaOutboxDoc | null = null;
  const hasLegacyOutboxKey = rawLegacyOutbox !== undefined && rawLegacyOutbox !== null;
  if (hasLegacyOutboxKey) {
    parsedLegacyOutbox = parseQaOutboxDocStrict(rawLegacyOutbox, expectedAgentId);
    if (!parsedLegacyOutbox) return null;
    dirty = true;
  }
  let outbox: QaOutboxDoc | null = null;
  let stateTopics: Record<string, QaTopicPrivateState>;
  if (parsedState) {
    stateTopics = {};
    for (const topic of Object.values(publicDoc.topics)) {
      let priv = parsedState.topics[topic.topicId];
      if (!priv) { priv = legacyTopics[topic.topicId] ?? { entrySeq: topic.seq }; dirty = true; }
      if ((priv.consumedUpToRoundSeq ?? 0) > topic.turnCount) return null;
      const validCards = new Set(topic.cardBindings.map(binding => binding.cardId));
      for (const [cardId, round] of Object.entries(priv.cardRounds ?? {})) {
        if (!validCards.has(cardId) || round > topic.turnCount) return null;
      }
      stateTopics[topic.topicId] = {
        entrySeq: priv.entrySeq,
        ...(priv.consumedUpToRoundSeq ? { consumedUpToRoundSeq: priv.consumedUpToRoundSeq } : {}),
        ...(priv.cardRounds && Object.keys(priv.cardRounds).length > 0 ? { cardRounds: { ...priv.cardRounds } } : {}),
      };
    }
    if (Object.keys(parsedState.topics).some(id => !Object.hasOwn(publicDoc.topics, id))) dirty = true;
    outbox = parsedState.outbox ?? parsedLegacyOutbox ?? null;
  } else {
    dirty = true;
    stateTopics = {};
    for (const topic of Object.values(publicDoc.topics)) {
      const legacy = legacyTopics[topic.topicId] ?? { entrySeq: topic.seq };
      if ((legacy.consumedUpToRoundSeq ?? 0) > topic.turnCount) return null;
      const validCards = new Set(topic.cardBindings.map(binding => binding.cardId));
      for (const [cardId, round] of Object.entries(legacy.cardRounds ?? {})) {
        if (!validCards.has(cardId) || round > topic.turnCount) return null;
      }
      stateTopics[topic.topicId] = legacy;
    }
    outbox = parsedLegacyOutbox;
  }
  const builtState = qaStateDocSchema.safeParse({
    version: QA_STATE_SCHEMA_VERSION,
    agentId: expectedAgentId,
    updatedAt: Math.max(0, parsedState?.updatedAt ?? 0, publicDoc.updatedAt),
    readUpToSeq: parsedState ? parsedState.readUpToSeq : legacyRead,
    topics: stateTopics,
    outbox,
  }, { jitless: true });
  if (!builtState.success) return null;
  let working: QaDoc;
  try { working = hydrateQaWorkingDoc(publicDoc, builtState.data); } catch { return null; }
  // Any existing state whose canonical projection differs (stale keys/revisions) is healed on next write.
  if (parsedState && JSON.stringify(builtState.data) !== JSON.stringify(projectQaStateDoc(expectedAgentId, working, outbox, builtState.data.updatedAt))) dirty = true;
  return { qa: working, state: builtState.data, dirty, legacyOutboxKey: hasLegacyOutboxKey };
}

/** Strict zero-side-effect outbox parse (own plain data, bounded bytes, jitless Zod, ownership checked). */
export function parseQaOutboxDocStrict(raw: unknown, expectedAgentId?: string): QaOutboxDoc | null {
  if (raw === undefined || raw === null) return null;
  const normalized = normalizeQaRawJson(raw, QA_LIMITS.maxOutboxBytes);
  if (!normalized.ok) return null;
  let parsed: ReturnType<typeof qaOutboxDocSchema.safeParse>;
  try { parsed = qaOutboxDocSchema.safeParse(normalized.value, { jitless: true }); } catch { return null; }
  if (!parsed.success) return null;
  if (expectedAgentId !== undefined && parsed.data.agentId !== expectedAgentId) return null;
  return parsed.data;
}

export const qaStagedDraftSchema = z.object({
  stageId: qaStageIdSchema,
  cardId: qaCardIdSchema,
  turnId: qaTurnIdSchema.nullable(),
  inputKey: z.string().min(1).max(8000),
  topicIdHint: qaTopicIdSchema.optional(),
  shortTitle: qaTitleSchema.optional(),
  createdAt: safeNonNegInt,
  input: choiceCardPayloadSchema,
}).strict().superRefine((d, ctx) => {
  if (d.inputKey !== choiceInputKey(d.input)) {
    ctx.addIssue({ code: "custom", path: ["inputKey"], message: "inputKey 不一致" });
  }
});
export type QaStagedDraft = z.output<typeof qaStagedDraftSchema>;

/** R162：回合内暂存的轻量入栏标记；只含短标题/归并目标，零正文。 */
export const qaStagedMarkSchema = z.object({
  markId: z.string().regex(/^qm-[1-9]\d{0,8}$/),
  turnId: qaTurnIdSchema.nullable(),
  inputKey: z.string().min(1).max(512),
  title: qaTitleSchema.optional(),
  topicIdHint: qaTopicIdSchema.optional(),
  createdAt: safeNonNegInt,
}).strict().superRefine((mark, ctx) => {
  if (mark.inputKey !== qaMarkInputKey({ title: mark.title, topicId: mark.topicIdHint })) {
    ctx.addIssue({ code: "custom", path: ["inputKey"], message: "标记 inputKey 不一致" });
  }
});
export type QaStagedMark = z.output<typeof qaStagedMarkSchema>;

export const qaStagedDocSchema = z.object({
  version: z.literal(1),
  agentId: qaAgentIdSchema,
  nextStageSeq: z.number().int().nonnegative().max(QA_LIMITS.maxTopicSeq),
  updatedAt: safeNonNegInt,
  drafts: z.array(qaStagedDraftSchema).max(QA_LIMITS.maxStagedDrafts),
  // 旧暂存文档缺省 marks 时按空数组滚动兼容；新写入始终显式携带。
  marks: z.array(qaStagedMarkSchema).max(QA_LIMITS.maxStagedMarks).default([]),
}).strict().superRefine((d, ctx) => {
  if (new Set(d.drafts.map(x => x.stageId)).size !== d.drafts.length) ctx.addIssue({ code: "custom", path: ["drafts"], message: "stageId 重复" });
  if (new Set(d.drafts.map(x => x.cardId)).size !== d.drafts.length) ctx.addIssue({ code: "custom", path: ["drafts"], message: "cardId 重复" });
  if (new Set(d.marks.map(x => x.markId)).size !== d.marks.length) ctx.addIssue({ code: "custom", path: ["marks"], message: "markId 重复" });
  for (const draft of d.drafts) {
    if (draft.createdAt > d.updatedAt) ctx.addIssue({ code: "custom", path: ["updatedAt"], message: "updatedAt 早于草稿创建时间" });
  }
  for (const mark of d.marks) {
    if (mark.createdAt > d.updatedAt) ctx.addIssue({ code: "custom", path: ["updatedAt"], message: "updatedAt 早于标记创建时间" });
  }
});
export type QaStagedDoc = z.output<typeof qaStagedDocSchema>;

export function newStagedDoc(agentId: string): QaStagedDoc {
  return { version: 1, agentId, nextStageSeq: 0, updatedAt: 0, drafts: [], marks: [] };
}

/**
 * R162：主聊问答入栏标记规范（仅在 mark_qa_topic 实际附着时注入，精简到 3 行）。
 * 只有“用户明确提问、希望从 AI 获取解答/原理/信息/方案对比”才标记；传道信息/加需求/下指令/回执/反馈不调用。
 */
export function buildQaMarkPrompt(toolNames: readonly string[]): string | undefined {
  if (!toolNames.includes(QA_MARK_TOOL)) return undefined;
  return [
    "【问答入栏标记规范】",
    `1. 仅当用户在主聊天区明确提问求知识/原理/排查结论/方案利弊对比，且需要专门阅读或回看你的实质解答、且本轮未发确认卡时，才可顺手调用 \`${QA_MARK_TOOL}({ title })\` 标记入「问答」面板；title 只填精炼问题短标题（≤80字）。`,
    "2. 严禁在以下场景调用：用户只是传达信息、追加需求、下指令、确认回执或普通反馈；或用户虽用「能不能 / 可不可以 / 帮我看看能不能…」等礼貌请求句式，但你已经直接接受并开始执行，回复只是「通知一声已安排/已开始做」，用户无需阅读该回复来做决策或进一步回答。已发确认卡或专注页追问由程序自动入栏，无需重复标记；不要抄写回答正文，正常回复照常输出。",
  ].join("\n");
}

type PlainFail = { ok: false };
type PlainOk = { ok: true; value: unknown };

/**
 * R145-r2 D3：零副作用严格普通数据克隆。
 * 只读取自有属性描述符（描述符本身不触发 getter）；任何访问器、Symbol 键、自定义/类原型、
 * 继承可枚举键、不可序列化值、循环引用、稀疏/带额外属性的数组一律 fail-closed，绝不调用 getter/toJSON。
 */
function cloneStrictPlainData(value: unknown, stack: Set<object>, depth: number): PlainOk | PlainFail {
  if (depth > 64) return { ok: false };
  if (value === null) return { ok: true, value: null };
  const type = typeof value;
  if (type === "string" || type === "boolean") return { ok: true, value };
  if (type === "number") return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  if (type !== "object") return { ok: false };
  const obj = value as object;
  if (stack.has(obj)) return { ok: false };
  let proto: object | null;
  let keys: PropertyKey[];
  try {
    proto = Object.getPrototypeOf(obj);
    keys = Reflect.ownKeys(obj);
  } catch { return { ok: false }; }
  stack.add(obj);
  try {
    if (Array.isArray(obj)) {
      if (proto !== Array.prototype) return { ok: false };
      const lengthDesc = Object.getOwnPropertyDescriptor(obj, "length");
      if (!lengthDesc || typeof lengthDesc.value !== "number" || !Number.isInteger(lengthDesc.value) || lengthDesc.value < 0 || lengthDesc.value > 1_000_000) return { ok: false };
      const length = lengthDesc.value;
      if (keys.length !== length + 1) return { ok: false };
      const out: unknown[] = [];
      for (let i = 0; i < length; i += 1) {
        const key = String(i);
        const desc = Object.getOwnPropertyDescriptor(obj, key);
        if (!desc || desc.get !== undefined || desc.set !== undefined || !desc.enumerable || !("value" in desc)) return { ok: false };
        const child = cloneStrictPlainData(desc.value, stack, depth + 1);
        if (!child.ok) return { ok: false };
        out.push(child.value);
      }
      for (const key of keys) {
        if (key === "length") continue;
        if (typeof key !== "string" || !/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= length) return { ok: false };
      }
      return { ok: true, value: out };
    }
    if (proto !== Object.prototype && proto !== null) return { ok: false };
    // 继承可枚举键（含被污染到 Object.prototype 或自定义原型上的键）一律拒绝
    if (proto !== null) {
      try {
        if (Object.keys(proto).length > 0) return { ok: false };
        if (Object.getOwnPropertySymbols(proto).some(sym => Object.getOwnPropertyDescriptor(proto, sym)?.enumerable)) return { ok: false };
      } catch { return { ok: false }; }
    }
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      if (typeof key !== "string") return { ok: false };
      let desc: PropertyDescriptor | undefined;
      try { desc = Object.getOwnPropertyDescriptor(obj, key); } catch { return { ok: false }; }
      if (!desc || desc.get !== undefined || desc.set !== undefined || !desc.enumerable || !("value" in desc)) return { ok: false };
      const child = cloneStrictPlainData(desc.value, stack, depth + 1);
      if (!child.ok) return { ok: false };
      Object.defineProperty(out, key, { value: child.value, enumerable: true, writable: true, configurable: true });
    }
    return { ok: true, value: out };
  } catch {
    return { ok: false };
  } finally {
    stack.delete(obj);
  }
}

/** 纯数据归一化（零 getter 副作用；严格普通对象/数组 + 整档 UTF-8 字节守卫）。 */
export function normalizeQaRawJson(raw: unknown, maxBytes: number = QA_LIMITS.maxMetadataBytes): { ok: true; value: unknown } | { ok: false } {
  let cloned: PlainOk | PlainFail;
  try { cloned = cloneStrictPlainData(raw, new Set<object>(), 0); } catch { return { ok: false }; }
  if (!cloned.ok) return { ok: false };
  // R145-r3 D3/S1：只沿已克隆的自有可枚举数据描述符按 RFC 8259 精确累加 UTF-8 字节，
  // 绝不触碰 Object/Array/String/Number/Boolean.prototype.toJSON，也不调用原生 JSON.stringify。
  try {
    if (!Number.isFinite(maxBytes) || maxBytes < 0) return { ok: false };
    const measured = measureQaJsonUtf8Bytes(cloned.value, maxBytes);
    if (measured > maxBytes) return { ok: false };
  } catch { return { ok: false }; }
  return { ok: true, value: cloned.value };
}

function rawObjectTopicKeysAreValid(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return true;
  let topics: unknown;
  try { topics = (raw as Record<string, unknown>).topics; } catch { return false; }
  if (topics === undefined || topics === null || typeof topics !== "object") return true;
  if (Array.isArray(topics)) return false;
  try {
    for (const key of Reflect.ownKeys(topics)) {
      if (typeof key !== "string" || !qaTopicIdSchema.safeParse(key).success) return false;
      const entry = (topics as Record<string, unknown>)[key];
      if (entry && typeof entry === "object" && (entry as Record<string, unknown>).topicId !== key) return false;
    }
  } catch { return false; }
  return true;
}

/** 严格完整 QA 文档解析：先纯 JSON 归一 + 原始自有键扫描 + Zod + 归属核验；任何异常返回 null。 */
export function parseQaDocStrict(raw: unknown, expectedAgentId?: string): QaDoc | null {
  if (raw === undefined || raw === null) return null;
  const normalized = normalizeQaRawJson(raw);
  if (!normalized.ok) return null;
  if (!rawObjectTopicKeysAreValid(normalized.value)) return null;
  let parsed: ReturnType<typeof qaDocSchema.safeParse>;
  // jitless：Zod v4 的 JIT fastpass 生成器内部会调用原生 JSON.stringify（util.esc），读入口完全禁用该路径。
  try { parsed = qaDocSchema.safeParse(normalized.value, { jitless: true }); } catch { return null; }
  if (!parsed.success) return null;
  if (expectedAgentId !== undefined && (expectedAgentId.length === 0 || parsed.data.agentId !== expectedAgentId)) return null;
  return parsed.data;
}

export function parseQaStagedDocStrict(raw: unknown, expectedAgentId?: string): QaStagedDoc | null {
  if (raw === undefined || raw === null) return null;
  const normalized = normalizeQaRawJson(raw, QA_LIMITS.maxStagingBytes);
  if (!normalized.ok) return null;
  let parsed: ReturnType<typeof qaStagedDocSchema.safeParse>;
  try { parsed = qaStagedDocSchema.safeParse(normalized.value, { jitless: true }); } catch { return null; }
  if (!parsed.success) return null;
  if (expectedAgentId !== undefined && (expectedAgentId.length === 0 || parsed.data.agentId !== expectedAgentId)) return null;
  return parsed.data;
}

/**
 * 跨仓唯一判定函数：严格只读 review；任何损坏/错属/归档/Proxy/抛错一律 null（fail-closed）。
 * 上层区分「键不存在/合法无事项」用 null 语义结合原始键存在性自行处理，绝不回落 legacy。
 */
export function projectQaReview(raw: unknown, expectedAgentId: string, now: number): EffectiveReview | null {
  if (raw === undefined || raw === null) return null;
  if (typeof expectedAgentId !== "string" || expectedAgentId.length === 0) return null;
  if (typeof now !== "number" || !Number.isFinite(now)) return null;
  const normalized = normalizeQaRawJson(raw, QA_LIMITS.maxMetadataBytes);
  if (!normalized.ok) return null;
  const value = normalized.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  // envelope + review 严格校验（完整 topics 由 R145 writer 保证；此处不因 topics 体量影响消费者）
  const envelope = qaReviewEnvelopeSchema.safeParse(record, { jitless: true });
  if (!envelope.success) return null;
  if (!reviewTopicsEnvelopeIsWellFormed(record.topics)) return null;
  const doc = envelope.data as unknown as QaDoc;
  if (doc.version !== 1 || doc.agentId !== expectedAgentId || doc.archivedAt !== null) return null;
  if (doc.review.items.some(it => !(it.unreadAssistant || it.awaitingExpiresAt !== null))) return null;
  return effectiveReviewOfDoc(doc, now);
}

const REVIEW_TOPIC_KEYS = Object.keys(qaTopicSchema.shape);
const REVIEW_TOPIC_REQUIRED_KEYS = REVIEW_TOPIC_KEYS;
const REVIEW_AWAITING_KEYS = ["cardIds", "expiresAt"];
const REVIEW_BINDING_KEYS = ["cardId", "callId", "turnId", "attachedAt"];
const REVIEW_BINDING_REQUIRED_KEYS = ["cardId", "callId", "turnId", "attachedAt"];
const REVIEW_TOPIC_KEY_SET = new Set(REVIEW_TOPIC_KEYS);
const REVIEW_AWAITING_KEY_SET = new Set(REVIEW_AWAITING_KEYS);
const REVIEW_BINDING_KEY_SET = new Set(REVIEW_BINDING_KEYS);

function isPlainRecordShape(value: unknown, allowedKeys: Set<string>, requiredKeys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value as Record<string, unknown>);
  for (const key of keys) if (!allowedKeys.has(key)) return false;
  for (const key of requiredKeys) if (!keys.includes(key)) return false;
  return true;
}

/**
 * R145-r2 D3：轻量 envelope 也必须验证 topics 是严格普通对象映射、每个主题对象只含契约已知键且结构键齐全，
 * 避免 topics:null/"abc"/[] 或嵌套未知键被静默当成「无待办」。仍不对标题长度/数量做完整重校验，
 * 以保持 R146/R147 轻量读取不被超长正文拖累，并保留既有 canonical 向量语义。
 */
function reviewTopicsEnvelopeIsWellFormed(topics: unknown): boolean {
  if (!topics || typeof topics !== "object" || Array.isArray(topics)) return false;
  const record = topics as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!qaTopicIdSchema.safeParse(key).success) return false;
    const topic = record[key];
    if (!isPlainRecordShape(topic, REVIEW_TOPIC_KEY_SET, REVIEW_TOPIC_REQUIRED_KEYS)) return false;
    if (topic.topicId !== key) return false;
    if (topic.awaiting !== null) {
      if (!isPlainRecordShape(topic.awaiting, REVIEW_AWAITING_KEY_SET, REVIEW_AWAITING_KEYS)) return false;
      if (!Array.isArray(topic.awaiting.cardIds)) return false;
    }
    if (!Array.isArray(topic.cardBindings)) return false;
    for (const binding of topic.cardBindings) {
      if (!isPlainRecordShape(binding, REVIEW_BINDING_KEY_SET, REVIEW_BINDING_REQUIRED_KEYS)) return false;
    }
  }
  return true;
}

const qaReviewEnvelopeSchema = z.object({
  version: z.literal(1),
  agentId: qaAgentIdSchema,
  revision: safeNonNegInt,
  nextSeq: z.number().int().nonnegative().max(QA_LIMITS.maxTopicSeq),
  archivedAt: safeNonNegInt.nullable(),
  updatedAt: safeNonNegInt,
  review: qaReviewSchema,
  topics: z.unknown(),
}).strict();

/**
 * R145-r3 D3/S1：RFC 8259 严格 JSON UTF-8 字节累加器（无原生 JSON.stringify、无原型方法取用、超限立即早停）。
 * 仅接受纯 JSON 数据（null/boolean/finite number/string/数组/普通对象）；任何访问器/函数/Symbol/非有限数/循环保守返回 Infinity。
 * 字符串转义与 ECMAScript JSON.stringify 一致：`\" \\ \b \f \n \r \t` 两字节、其余 U+0000..001F 为 `\u00xx` 六字节、
 * 孤立代理项转义为 `\udxxx` 六字节、合法 UTF-8 按 1/2/3/4 字节累加；数组/对象分隔符各一字节，空容器两字节。
 */
function measureQaJsonUtf8Bytes(root: unknown, limit: number): number {
  const INF = Number.POSITIVE_INFINITY;
  let total = 0;
  const add = (n: number): boolean => { total += n; return total <= limit; };
  const addChar = (n: number): boolean => { total += n; return total <= limit; };
  const encodeString = (s: string): boolean => {
    if (!add(2)) return false; // opening + closing quotes accounted together
    for (let i = 0; i < s.length; i += 1) {
      const code = s.charCodeAt(i);
      let n: number;
      if (code === 0x22 || code === 0x5c) n = 2;
      else if (code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) n = 2;
      else if (code < 0x20) n = 6; // \u00xx
      else if (code < 0x80) n = 1;
      else if (code < 0x800) n = 2;
      else if (code >= 0xd800 && code <= 0xdbff) {
        const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) { n = 4; i += 1; }
        else n = 6; // lone high surrogate -> \udxxx
      } else if (code >= 0xdc00 && code <= 0xdfff) n = 6; // lone low surrogate -> \udxxx
      else n = 3;
      if (!addChar(n)) return false;
    }
    return true;
  };
  const stack = new Set<object>();
  const walk = (value: unknown, depth: number): boolean => {
    if (depth > 128) return false;
    if (value === null) { return add(4); }
    const type = typeof value;
    if (type === "string") return encodeString(value as string);
    if (type === "boolean") return add(value ? 4 : 5);
    if (type === "number") {
      if (!Number.isFinite(value as number)) return false;
      const rendered = String(value);
      for (let i = 0; i < rendered.length; i += 1) if (!addChar(1)) return false;
      return true;
    }
    if (type !== "object") return false;
    const obj = value as object;
    if (stack.has(obj)) return false;
    stack.add(obj);
    try {
      let keys: PropertyKey[];
      try { keys = Reflect.ownKeys(obj); } catch { return false; }
      if (Array.isArray(obj)) {
        const lengthDesc = Object.getOwnPropertyDescriptor(obj, "length");
        if (!lengthDesc || typeof lengthDesc.value !== "number" || !Number.isInteger(lengthDesc.value) || lengthDesc.value < 0) return false;
        const length = lengthDesc.value;
        if (!add(1)) return false; // '['
        for (let i = 0; i < length; i += 1) {
          if (i > 0 && !addChar(1)) return false; // ','
          let desc: PropertyDescriptor | undefined;
          try { desc = Object.getOwnPropertyDescriptor(obj, String(i)); } catch { return false; }
          if (!desc) return false; // holes are not pure JSON data (cloned arrays never have holes)
          if (desc.get !== undefined || desc.set !== undefined || !("value" in desc)) return false;
          if (!walk(desc.value, depth + 1)) return false;
        }
        return add(1); // ']'
      }
      if (!add(1)) return false; // '{'
      let first = true;
      for (const key of keys) {
        if (typeof key !== "string") continue; // JSON ignores own Symbol keys
        const desc = Object.getOwnPropertyDescriptor(obj, key);
        if (!desc || desc.get !== undefined || desc.set !== undefined || !("value" in desc)) return false;
        if (!desc.enumerable) continue;
        const child = desc.value;
        if (child === undefined || typeof child === "function" || typeof child === "symbol") continue;
        if (!first && !addChar(1)) return false; // ','
        first = false;
        if (!encodeString(key)) return false;
        if (!addChar(1)) return false; // ':'
        if (!walk(child, depth + 1)) return false;
      }
      return add(1); // '}'
    } finally {
      stack.delete(obj);
    }
  };
  return walk(root, 0) ? total : INF;
}

export function qaDocBytes(doc: unknown): number {
  try { return measureQaJsonUtf8Bytes(doc, Number.MAX_SAFE_INTEGER); } catch { return Number.POSITIVE_INFINITY; }
}

export function assertQaDocSize(doc: unknown): void {
  if (qaDocBytes(doc) > QA_LIMITS.maxMetadataBytes) {
    throw new Error("问答文档超过 64 KiB 上限，已拒绝写入");
  }
}

export function assertStagedDocSize(doc: unknown): void {
  if (qaDocBytes(doc) > QA_LIMITS.maxStagingBytes) {
    throw new Error("问答暂存文档超过 64 KiB 上限，已拒绝写入");
  }
}

/** 纯函数标题归一：折叠所有空白（含换行）为单空格、去首尾；按 code points 截断到 max，超出以 … 计入。 */
export function normalizeQaTitle(raw: unknown, maxCodePoints: number = QA_LIMITS.maxTitleCodePoints): string {
  if (typeof raw !== "string") return "";
  const collapsed = raw.replace(/[\s\u0000-\u001f\u007f]+/gu, " ").trim();
  const points = Array.from(collapsed);
  if (points.length <= maxCodePoints) return collapsed;
  if (maxCodePoints <= 1) return "…".slice(0, Math.max(0, maxCodePoints));
  return points.slice(0, maxCodePoints - 1).join("") + "…";
}

/** 从首条真实用户文本派生标题：取首个非空行、去 markdown 图片与链接目标/标记、折叠空白、≤48 code points。 */
export function deriveQaTitle(text: string): string {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
  const first = lines[0] ?? "";
  const collapseLinks = (input: string, imageReplacement: string): string => input
    .replace(/!\[[^\]]*\]\([^)]*\)/g, imageReplacement)
    .replace(/\[([^\]]+)\]\(([^)]*)\)/g, (_whole, label: string, dest: string) => {
      // 指向本机栅格图片的链接只是图片引用，不作为标题文字；普通链接保留 label。
      const rawDest = dest.trim().replace(/^<|>$/g, "");
      if (/^(?:file:\/\/\/|[A-Za-z]:[\\/]|\/)/i.test(rawDest) && /\.(?:png|jpe?g|gif|webp)(?:[?#].*)?$/i.test(rawDest)) return imageReplacement;
      return label;
    });
  let cleaned = collapseLinks(first, "")
    .replace(/^#{1,6}\s+/, "")
    .replace(/^\s*(?:>\s*|[-*+]\s+|\d+[.)]\s+)/, "");
  cleaned = normalizeQaTitle(cleaned);
  if (!cleaned) {
    // 首行仅图片/链接无文字时回退整段清洗后的首段
    cleaned = normalizeQaTitle(collapseLinks(text, " "));
  }
  return cleaned;
}

export function qaFollowupMessageId(topicId: string, uuid: string): string {
  return `${QA_FOLLOWUP_MESSAGE_PREFIX}${topicId}:${uuid}`;
}

export function parseQaFollowupMessageId(messageId: unknown): string | null {
  if (typeof messageId !== "string") return null;
  const m = /^session-workbench:qa:follow:(qa-[1-9]\d{0,8}):[A-Za-z0-9_-]{1,96}$/.exec(messageId);
  return m ? m[1]! : null;
}

/* ------------------------------ RPC contracts ------------------------------ */

const cursorSchema = z.string().regex(/^\d{1,9}$/);
/** R174 r2: one filled pending card inside an atomic submit_batch. */
export const qaSubmitBatchCardSchema = z.object({
  cardId: qaCardIdSchema,
  actionId: z.string().min(1).max(32),
  selectedIds: z.array(z.string().min(1).max(32)).max(50),
  note: z.string().max(MAX_NOTE_LENGTH).optional(),
}).strict();
export type QaSubmitBatchCard = z.output<typeof qaSubmitBatchCardSchema>;

/**
 * R185 phase 2: inline image payload accepted by submit_batch. Pure canonical base64 only (no data: URL,
 * whitespace or URL-safe alphabet) and the exact host raster whitelist. Images are transient RPC input:
 * they are forwarded to the host `send(..., { images })` and NEVER persisted to agent.metadata/outbox.
 */
export const qaSubmitBatchImageSchema = z.object({
  data: z.string().min(1).max(QA_IMAGE_MAX_JSON_BYTES).refine(isCanonicalQaImageBase64, "图片 data 必须为纯规范 base64（无 data URL 前缀/空白）"),
  mimeType: z.enum(QA_IMAGE_MIME_TYPES),
}).strict().superRefine((image, ctx) => {
  if (qaImageJsonBytes(image.data, image.mimeType) > QA_IMAGE_MAX_JSON_BYTES) {
    ctx.addIssue({ code: "custom", path: ["data"], message: "单张图片 base64 JSON 超过 2.5 MiB 上限" });
  }
  // R185 r2：服务端零依赖魔数嗅探，声明类型必须与真实栅格字节一致；SVG/HTML/PDF/伪装扩展名一律拒绝。
  const sniffed = sniffQaImageMimeFromBase64(image.data);
  if (sniffed === null) {
    ctx.addIssue({ code: "custom", path: ["data"], message: "图片内容不是受支持的 PNG/JPEG/WebP/GIF 栅格数据" });
  } else if (sniffed !== image.mimeType) {
    ctx.addIssue({ code: "custom", path: ["mimeType"], message: "图片声明类型与真实内容不一致" });
  }
});
export type QaSubmitBatchImage = z.output<typeof qaSubmitBatchImageSchema>;

/** R174 r2 → F-05: 0..QA_MAX_CARDS_PER_BATCH filled cards + optional annotations/composer text + optional pure-Q&A read cursor. */
export const qaSubmitBatchInputSchema = z.object({
  agentId: qaAgentIdSchema,
  action: z.literal("submit_batch"),
  cards: z.array(qaSubmitBatchCardSchema).max(QA_MAX_CARDS_PER_BATCH),
  text: z.string().max(32000).optional(),
  consumeUnreadUpToSeq: safeNonNegInt.optional(),
  /** R184 optional client retry snapshot; never alters the wire payload (text remains the exact queuedPayloadText source). */
  recovery: qaOutboxRecoverySchema.optional(),
  /** R185 optional inline images; omitted/[] keeps the R184 queued path byte-for-byte unchanged. */
  images: z.array(qaSubmitBatchImageSchema).max(QA_IMAGE_MAX_COUNT).optional(),
  /**
   * v0.8.12 规则 A：用户从未触碰/未填写的待处理卡片 ID，随本次追问文字/批注/图片在同一原子事务里收口为终态，
   * 绝不伪造用户点击（不产生 <session-workbench-choices submitted> 选择记录）。旧客户端缺省保持原行为。
   */
  supersedeCardIds: z.array(qaCardIdSchema).max(QA_MAX_CARDS_PER_BATCH).optional(),
  /**
   * R185 r2：客户端为“本次用户发送意图”生成的稳定提交标识。同一次提交的所有重试必须复用同一标识；
   * 成功后再次发送相同内容或确定性失败后改内容才换新标识。旧调用方缺省时服务端按兼容规则分配。
   */
  submissionId: z.string().regex(QA_IMAGE_SUBMISSION_ID_REGEX).optional(),
}).strict().superRefine((value, ctx) => {
  const seen = new Set<string>();
  for (let i = 0; i < value.cards.length; i += 1) {
    const id = value.cards[i]!.cardId;
    if (seen.has(id)) ctx.addIssue({ code: "custom", path: ["cards", i, "cardId"], message: `cardId 重复：${id}` });
    seen.add(id);
  }
  const hasText = typeof value.text === "string" && value.text.trim().length > 0;
  const images = value.images ?? [];
  const supersede = value.supersedeCardIds ?? [];
  const supersedeSeen = new Set<string>();
  for (let i = 0; i < supersede.length; i += 1) {
    const id = supersede[i]!;
    if (supersedeSeen.has(id)) ctx.addIssue({ code: "custom", path: ["supersedeCardIds", i], message: `supersedeCardIds 重复：${id}` });
    supersedeSeen.add(id);
    if (seen.has(id)) ctx.addIssue({ code: "custom", path: ["supersedeCardIds", i], message: `supersedeCardIds 不可与 cards 重复：${id}` });
  }
  if (value.submissionId !== undefined && images.length === 0) {
    ctx.addIssue({ code: "custom", path: ["submissionId"], message: "submissionId 仅用于带图片的提交，无图提交继续沿用 R184 持久 outbox" });
  }
  let totalImageBytes = 0;
  for (let i = 0; i < images.length; i += 1) {
    totalImageBytes += qaImageJsonBytes(images[i]!.data, images[i]!.mimeType);
    if (totalImageBytes > QA_IMAGE_MAX_TOTAL_JSON_BYTES) {
      ctx.addIssue({ code: "custom", path: ["images", i], message: "图片总大小超过 12 MB 上限，请先移除部分图片" });
      break;
    }
  }
  if (value.cards.length === 0 && !hasText && images.length === 0 && supersede.length === 0) {
    ctx.addIssue({ code: "custom", path: ["cards"], message: "submit_batch 至少需要一张已填卡片、非空补充正文或图片" });
  }
});
export const qaControlInputSchema = z.discriminatedUnion("action", [
  z.object({ agentId: qaAgentIdSchema, action: z.literal("get_topic"), topicId: qaTopicIdSchema, cursor: cursorSchema.optional() }).strict(),
  z.object({ agentId: qaAgentIdSchema, action: z.literal("refresh_topic"), topicId: qaTopicIdSchema }).strict(),
  z.object({ agentId: qaAgentIdSchema, action: z.literal("mark_read"), topicId: qaTopicIdSchema, expectedRevision: safePosInt }).strict(),
  z.object({
    agentId: qaAgentIdSchema, action: z.literal("submit_choice"), topicId: qaTopicIdSchema, cardId: qaCardIdSchema,
    actionId: z.string().min(1).max(32), selectedIds: z.array(z.string().min(1).max(32)).max(50),
    note: z.string().max(4000).optional(), expectedRevision: safePosInt.optional(), clientRequestId: z.string().min(1).max(128).optional(),
  }).strict(),
  z.object({
    agentId: qaAgentIdSchema, action: z.literal("follow_up"), topicId: qaTopicIdSchema,
    text: z.string().min(1).max(8000).refine(s => s.trim().length > 0, "追问内容不能为空"),
    clientRequestId: z.string().min(1).max(128).optional(),
    /** R169-r2: keep an active awaiting choice card pending while the follow-up is delivered. Omitted/false preserves the historical answered_in_chat behavior. */
    preservePending: z.boolean().optional(),
  }).strict(),
  qaSubmitBatchInputSchema,
  /** R191 F-04：对持久化 pending 带图提交执行宿主对账查询（check）或受控放弃（abandon），打破冷重启后永久 SEND_UNKNOWN 死锁。 */
  z.object({
    agentId: qaAgentIdSchema,
    action: z.literal("reconcile_pending_image"),
    submissionId: z.string().regex(QA_IMAGE_SUBMISSION_ID_REGEX),
    mode: z.enum(["check", "abandon"]),
  }).strict(),
]);
export type QaControlInput = z.output<typeof qaControlInputSchema>;

export const qaErrorCodeSchema = z.enum([
  "INVALID_INPUT", "INVALID_ARGUMENT", "NOT_FOUND", "ARCHIVED", "STALE_REVISION", "PENDING_CHOICE",
  "CAPACITY", "SEND_FAILED", "SEND_UNKNOWN", "IDEMPOTENCY_CONFLICT", "UNAVAILABLE", "CONTEXT_UNAVAILABLE", "LEGACY", "INTERNAL", "CORRUPT", "BUSY",
]);
export type QaErrorCode = z.output<typeof qaErrorCodeSchema>;

export const qaTopicMetaSchema = z.object({
  topicId: qaTopicIdSchema,
  title: qaTitleSchema,
  revision: safePosInt,
  unreadAssistant: z.boolean(),
  awaiting: qaAwaitingSchema.nullable(),
  createdAt: safeNonNegInt,
  updatedAt: safeNonNegInt,
  settledAt: safeNonNegInt.nullable(),
}).strict();
export type QaTopicMeta = z.output<typeof qaTopicMetaSchema>;

export const qaRenderedBlockSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), role: z.enum(["user", "assistant"]), text: z.string() }).strict(),
  z.object({
    kind: z.literal("user_action"), role: z.literal("user"), cardId: z.string().optional(),
    action: z.string(), actionLabel: z.string(), selectedIds: z.array(z.string()).max(50),
    selectedLabels: z.array(z.string()).max(50), note: z.string().max(4000).optional(), textMode: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal("image"), role: z.enum(["user", "assistant"]), imgRef: z.string().min(1).max(128),
    alt: z.string().max(300), fileName: z.string().max(255).optional(), mimeType: z.string().max(64).optional(),
    size: safeNonNegInt.optional(),
  }).strict(),
]);
export type QaRenderedBlock = z.output<typeof qaRenderedBlockSchema>;

export const qaRenderedRoundSchema = z.object({
  turnId: z.string().min(1).max(256),
  producedAt: safeNonNegInt.optional(),
  /** R184: explicit monotonic per-topic round ordinal; frontend drops rounds at/below the consumed watermark. */
  roundSeq: safePosInt.optional(),
  blocks: z.array(qaRenderedBlockSchema).max(2000),
}).strict();
export type QaRenderedRound = z.output<typeof qaRenderedRoundSchema>;

export const qaControlFailureSchema = z.object({
  ok: z.literal(false), code: qaErrorCodeSchema, error: z.string().max(500),
  currentMeta: qaTopicMetaSchema.optional(),
}).strict();

export const qaGetTopicSuccessSchema = z.object({
  ok: z.literal(true), action: z.literal("get_topic"), topicMeta: qaTopicMetaSchema,
  rounds: z.array(qaRenderedRoundSchema), nextCursor: cursorSchema.nullable(),
  source: z.enum(["archive", "timeline", "mixed"]), contextComplete: z.boolean(),
}).strict();

export const qaRefreshTopicSuccessSchema = z.object({
  ok: z.literal(true), action: z.literal("refresh_topic"), refreshed: safeNonNegInt, contextComplete: z.boolean(),
}).strict();

export const qaReceiptSuccessSchema = z.object({
  ok: z.literal(true), action: z.enum(["mark_read", "submit_choice", "follow_up", "submit_batch", "reconcile_pending_image"]),
  topicRevision: safePosInt, remainingActionable: safeNonNegInt, nextTopicId: qaTopicIdSchema.nullable().optional(),
  /** R185 r2: "unknown" = 已持久记录、结果待确认（非失败）；客户端保留冻结内容并按同一 submissionId 查询/重试。 */
  delivery: z.enum(["pending", "queued", "sent", "failed", "unknown"]).optional(), messageId: z.string().min(1).max(300).optional(),
  submissionId: z.string().regex(QA_IMAGE_SUBMISSION_ID_REGEX).optional(),
  /**
   * F-02/F-03：submit_batch / reconcile_pending_image 回执只携带服务端本次真正从待确认收口为终态的卡片 ID
   * （resolvedSupersededCardIds / resolvedSupersededCardIds）。客户端只能用此权威集合清理与判定自动回主。
   */
  resolvedSupersededCardIds: z.array(qaCardIdSchema).max(QA_MAX_CARDS_PER_BATCH).optional(),
}).strict();

export const qaControlOutputSchema = z.union([
  qaGetTopicSuccessSchema, qaRefreshTopicSuccessSchema, qaReceiptSuccessSchema, qaControlFailureSchema,
]);
export type QaControlOutput = z.output<typeof qaControlOutputSchema>;

export const qaControlRpc = defineRpc({
  name: QA_CONTROL_RPC_NAME,
  input: qaControlInputSchema,
  output: qaControlOutputSchema,
});

export const QA_IMAGE_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export const qaImageMimeSchema = z.enum(QA_IMAGE_MIMES);
export type QaImageMime = z.output<typeof qaImageMimeSchema>;
export const QA_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
export const QA_IMAGE_ERROR_CODES = ["NOT_FOUND", "NOT_ALLOWED", "TOO_LARGE", "UNSUPPORTED"] as const;
export const qaImageErrorCodeSchema = z.enum(QA_IMAGE_ERROR_CODES);
export type QaImageErrorCode = z.output<typeof qaImageErrorCodeSchema>;

export const qaImageReadInputSchema = z.object({
  agentId: qaAgentIdSchema,
  topicId: qaTopicIdSchema,
  turnId: z.string().min(1).max(256),
  block: z.number().int().nonnegative().max(5000),
  occurrence: z.number().int().nonnegative().max(64).optional(),
  variant: z.enum(["full", "thumb"]).optional(),
}).strict();
export type QaImageReadInput = z.output<typeof qaImageReadInputSchema>;

export const qaImageReadOutputSchema = z.union([
  z.object({
    ok: z.literal(true), mime: qaImageMimeSchema, byteLength: safePosInt.max(QA_IMAGE_MAX_BYTES), base64: z.string().min(1).max(7_000_000),
  }).strict(),
  z.object({ ok: z.literal(false), code: qaImageErrorCodeSchema }).strict(),
]);
export type QaImageReadOutput = z.output<typeof qaImageReadOutputSchema>;

export const qaImageReadRpc = defineRpc({
  name: QA_IMAGE_READ_RPC_NAME,
  input: qaImageReadInputSchema,
  output: qaImageReadOutputSchema,
});
