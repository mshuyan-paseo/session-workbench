import { z } from "zod";
import { QA_LIMITS, QA_MAX_CARDS_PER_BATCH } from "../../shared/qa-contract.ts";
import { QA_IMAGE_SUBMISSION_ID_REGEX } from "../../shared/qa-images.ts";

/**
 * R185 r2 durable image-submission ledger.
 *
 * Stores ONLY identifiers, bounded hashes and terminal states (never image bytes, raw prompts or notes).
 * It lives in its own private metadata key so the frozen public QA contract, `session-workbench-qa-state`
 * and the R184 outbox remain byte-for-byte untouched. The ledger is the cross-restart authority for:
 *  - binding one client-generated submissionId to one frozen content hash (conflicts never allocate a new key);
 *  - keeping one deterministic host messageId for every retry of that submission;
 *  - remembering host-confirmed success so a cold restart never reuses an already delivered key for a new send.
 */
export const QA_IMAGE_SUBMISSIONS_METADATA_KEY = "session-workbench-qa-image-submissions";
export const QA_IMAGE_SUBMISSIONS_VERSION = 1 as const;
export const QA_IMAGE_SUBMISSIONS_MAX_RECORDS = 128;
/**
 * R191 F-04 + I-8 活性看门狗：
 *  - 非 in-flight 的 pending 带图提交经宿主对账确认未送达后的有界自动结算时限（默认 5 分钟）；
 *  - 底层宿主 Promise 永不结算时的最大在飞看门狗上界（T_max = 5 分钟，大于真实客户端 150s 超时的 2 倍）。
 */
export const QA_IMAGE_PENDING_RECONCILE_TTL_MS = 5 * 60_000;
export const QA_IMAGE_TRANSPORT_WATCHDOG_MS = QA_IMAGE_PENDING_RECONCILE_TTL_MS;

export const qaImageSubmissionRecordSchema = z.object({
  submissionId: z.string().regex(QA_IMAGE_SUBMISSION_ID_REGEX),
  messageId: z.string().min(1).max(300),
  /** SHA-256 of the frozen logical content (exact wire text + ordered image digest / normalized cards). */
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  kind: z.enum(["image", "cards"]),
  status: z.enum(["pending", "sent", "failed"]),
  createdAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  updatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  submittedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  /** Present only for a card-bearing submission; ids are opaque card identifiers, never image data. */
  cardIds: z.array(z.string().min(1).max(64)).max(QA_MAX_CARDS_PER_BATCH).optional(),
  /**
   * F-02：请求侧（reservation）携带的待收口候选仅以 requested 名称审计保存，绝不冒充已收口事实。
   * 纯图/图文提交均可携带；仅存 ID，绝不存图片字节/正文。
   */
  requestedSupersedeCardIds: z.array(z.string().min(1).max(64)).max(QA_MAX_CARDS_PER_BATCH).optional(),
  /** F-02：仅在 sent 落盘成功时写入，且只包含 resolveSupersededChoiceCards 实际返回的 resolvedIds。 */
  resolvedSupersededCardIds: z.array(z.string().min(1).max(64)).max(QA_MAX_CARDS_PER_BATCH).optional(),
  /** 兼容本分支早期草稿账本的待收口请求别名；生产代码不再写入，读取时并入 requested。 */
  supersedeCardIds: z.array(z.string().min(1).max(64)).max(QA_MAX_CARDS_PER_BATCH).optional(),
  /** S-REV-R191-R2-01：可选纯整数未读消费游标，用于冷重启对账收敛 sent 时同步消费原附带纯问答未读。 */
  consumeUnreadUpToSeq: z.number().int().nonnegative().max(QA_LIMITS.maxTopicSeq).optional(),
  /** Sanitized short failure category only (never payload/image bytes). */
  failureReason: z.string().min(1).max(120).optional(),
  /** I-8 / I-3：超过看门狗被标记孤儿并放弃后，宿主极端迟到送达时诚实收敛 sent 并置此布尔提示用户。 */
  lateSettledAfterAbandon: z.boolean().optional(),
}).strict();
export type QaImageSubmissionRecord = z.output<typeof qaImageSubmissionRecordSchema>;

export const qaImageSubmissionsDocSchema = z.object({
  version: z.literal(QA_IMAGE_SUBMISSIONS_VERSION),
  agentId: z.string().min(1).max(128),
  updatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  submissions: z.array(qaImageSubmissionRecordSchema).max(QA_IMAGE_SUBMISSIONS_MAX_RECORDS),
}).strict().superRefine((doc, ctx) => {
  const ids = new Set<string>();
  for (let index = 0; index < doc.submissions.length; index += 1) {
    const record = doc.submissions[index]!;
    if (ids.has(record.submissionId)) {
      ctx.addIssue({ code: "custom", path: ["submissions", index, "submissionId"], message: "submissionId 重复" });
    }
    ids.add(record.submissionId);
  }
});
export type QaImageSubmissionsDoc = z.output<typeof qaImageSubmissionsDocSchema>;

export function emptyQaImageSubmissions(agentId: string, updatedAt = 0): QaImageSubmissionsDoc {
  return { version: QA_IMAGE_SUBMISSIONS_VERSION, agentId, updatedAt: Math.max(0, Math.trunc(updatedAt)), submissions: [] };
}

/** Missing => empty ledger. Present-but-corrupt/wrong-owner => throw (caller fails closed; never allocates a new key). */
export function readQaImageSubmissions(metadata: Readonly<Record<string, unknown>> | null | undefined, agentId: string): QaImageSubmissionsDoc {
  const raw = metadata?.[QA_IMAGE_SUBMISSIONS_METADATA_KEY];
  if (raw === undefined || raw === null) return emptyQaImageSubmissions(agentId);
  const parsed = qaImageSubmissionsDocSchema.safeParse(raw);
  if (!parsed.success || parsed.data.agentId !== agentId) throw new Error("带图提交账本损坏或归属不一致");
  return parsed.data;
}

export function findQaImageSubmission(doc: QaImageSubmissionsDoc, submissionId: string): QaImageSubmissionRecord | undefined {
  return doc.submissions.find(record => record.submissionId === submissionId);
}

/**
 * Upsert one record with bounded retention: terminal records are evicted oldest-first; pending records are
 * never dropped. Returns a fresh document (never mutates the parsed input).
 */
export function putQaImageSubmission(doc: QaImageSubmissionsDoc, record: QaImageSubmissionRecord, updatedAt: number): QaImageSubmissionsDoc {
  const next = doc.submissions.filter(item => item.submissionId !== record.submissionId);
  next.push(record);
  while (next.length > QA_IMAGE_SUBMISSIONS_MAX_RECORDS) {
    const evictIndex = next.findIndex(item => item.status !== "pending");
    if (evictIndex < 0) break;
    next.splice(evictIndex, 1);
  }
  if (next.length > QA_IMAGE_SUBMISSIONS_MAX_RECORDS) throw new Error("待确认的带图提交过多，请先确认较早的提交");
  return qaImageSubmissionsDocSchema.parse({
    version: QA_IMAGE_SUBMISSIONS_VERSION,
    agentId: doc.agentId,
    updatedAt: Math.max(0, Math.trunc(updatedAt)),
    submissions: next,
  });
}
