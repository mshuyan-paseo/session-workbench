import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext, PluginHookPayload, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  CHOICES_METADATA_KEY, DEFAULT_TTL_HOURS, MAX_CARDS, choiceBatchSubmitMessageId, choiceDeliveryOf, choiceInputKey, choicesDocSchema,
  deriveChoiceCardView, isChildSessionSignals, newChoicesDoc, toChoiceCardPayload, choiceCardInputSchema,
  shouldInjectChoiceTools, type ChoiceCardInput, type ChoiceCardView, type ChoiceResolveInput, type ChoiceSubmission, type ChoicesDoc, type StoredChoiceCard,
} from "../../shared/choices.ts";
import {
  QA_LIMITS, QA_TOPICS_METADATA_KEY, QA_STAGED_METADATA_KEY, QA_STATE_METADATA_KEY,
  QA_OUTBOX_METADATA_KEY, QA_QUEUE_RETRY_DELAYS_MS, QA_OUTBOX_MAX_JOBS, QA_OUTBOX_MAX_QUEUED_JOBS,
  assertQaDocSize, assertStagedDocSize, deriveQaTitle, deriveReview, effectiveReviewOfDoc, newQaDoc, newStagedDoc,
  newQaOutboxDoc, normalizeQaTitle, parseQaDocStrict, parseQaFollowupMessageId, parseQaOutboxDocStrict, parseQaStagedDocStrict, qaCardIdSchema, qaControlInputSchema,
  qaDocSchema, qaFollowupMessageId, qaImageReadInputSchema, qaMarkInputKey, qaMarkTopicInputSchema, qaStagedDocSchema,
  qaOutboxDocSchema, qaOutboxJobSchema, qaOutboxRecoverySchema, qaSubmitBatchInputSchema, qaTitleSchema, qaTopicIdSchema, qaTurnIdSchema, buildQaMarkPrompt,
  newQaStateDoc, parseQaStoredProjection, projectQaStateDoc, serializeQaPublicDoc, validateWorkingQaDoc,
  type EffectiveReview, type QaControlInput, type QaControlOutput, type QaDoc, type QaImageReadInput, type QaImageReadOutput,
  type QaMarkTopicInput, type QaOutboxDoc, type QaOutboxJob, type QaOutboxRecovery, type QaOutboxTopicEffect, type QaStagedDoc, type QaStagedMark, type QaRenderedRound, type QaTopic, type QaTopicMeta, type QaErrorCode, type QaStateDoc,
} from "../../shared/qa-contract.ts";
import { qaImageReadRpc, qaControlRpc } from "../../shared/qa-contract.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import type { MetadataTransactionManager } from "../metadata-tx.ts";
import { resolvePaseoHome } from "../paseo-home.ts";
import { isTransientNetworkSendError, isUncertainHostSendError } from "../host-delivery.ts";
import { probeChoiceTimelineDelivery } from "../choices/delivery-probe.ts";
import { guardQaControlTarget } from "./guards.ts";
import { QaArchive, isCommittedArchiveRound, sha256Hex, type ArchivedRound, type ArchivedTopic } from "./archive.ts";
import { extractTurnContext, pairDraftsWithCalls, pairMarksWithCalls, type CompletedQaMarkCall, type ExtractedTurn } from "./extract.ts";
import { decodeLocalImageDestination, readSafeRasterImage, trustedQaImageRoots } from "./images.ts";
import { renderArchivedTopic } from "./render.ts";
import type { ChoiceBatchCardInput, ChoiceBatchOutcome, ChoiceBatchStageHooks, ChoiceQueuedBatchOutcome, ChoiceSubmitStageHooks } from "../choices/service.ts";
import { advanceQaConsumedWatermarkForExplicitCards, nextQaReadUpToSeqPrefix, projectQaCuratedStream, qaEntrySeqOf, qaReadUpToSeq } from "../../shared/qa-stream.ts";
import { createQaMarkTools, type QaMarkStageResult } from "./mark-tools.ts";
import { createQaOutboxWorker } from "./outbox.ts";
import { QA_IMAGE_DEFAULT_TEXT, QA_IMAGE_SEND_TIMEOUT_MS, type QaHostImage } from "../../shared/qa-images.ts";
import {
  QA_IMAGE_PENDING_RECONCILE_TTL_MS,
  QA_IMAGE_SUBMISSIONS_METADATA_KEY,
  findQaImageSubmission,
  putQaImageSubmission,
  readQaImageSubmissions,
  type QaImageSubmissionRecord,
  type QaImageSubmissionsDoc,
} from "./image-submissions.ts";

type PaseoApi = PluginHandlerContext["paseo"];

export interface QaSubmitChoiceFn {
  (agentId: string, cardId: string, actionId: string, selectedIds: readonly string[], note: string | undefined, hooks: ChoiceSubmitStageHooks): Promise<ChoiceCardView>;
}

export interface QaSubmitBatchFn {
  (agentId: string, cards: readonly ChoiceBatchCardInput[], text: string | undefined, hooks: ChoiceBatchStageHooks): Promise<ChoiceQueuedBatchOutcome>;
}

/** R185 phase 2: direct synchronous transport for image-bearing card batches (persist pending → host send with images → promote/rollback). */
export interface QaSubmitBatchDirectFn {
  (agentId: string, cards: readonly ChoiceBatchCardInput[], text: string | undefined, hooks: ChoiceBatchStageHooks): Promise<ChoiceBatchOutcome>;
}

export interface QaV3Options {
  tx: MetadataTransactionManager;
  now?: () => number;
  archiveRoot?: string;
  retryDelaysMs?: number[];
  stagingTtlMs?: number;
  /**
   * R167：保留字段仅为向后兼容（index.server.ts / 旧测试仍可透传，不破坏类型签名）。
   * 已停用：主聊天区无显式锚点的新消息不再按时间窗与旧话题盲合并，该值不参与任何话题归属判定。
   */
  continuationWindowMs?: number;
  recoverySweepMs?: number;
  maxRetryWindowMs?: number;
  pageBudgetBytes?: number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (line: string) => void;
  onCommitted?: (agentId: string) => void;
  submitChoiceCard?: QaSubmitChoiceFn;
  /** R174 r2: atomic multi-card submit_batch through ChoiceService (single merged host message). */
  submitBatchCards?: QaSubmitBatchFn;
  /** R185 phase 2: image-bearing card batches use the direct transport (never enqueue images into metadata/outbox). */
  submitBatchCardsDirect?: QaSubmitBatchDirectFn;
  /** R184 background FIFO delivery tuning (tests inject short delays/timeouts; production uses 1s/3s/8s + 30s). */
  queueRetryDelaysMs?: number[];
  queueSendTimeoutMs?: number;
  /** R185 r2: 纯图/图文统一等待预算（仅测试注入更短虚拟时长；生产固定 QA_IMAGE_SEND_TIMEOUT_MS=30s）。 */
  imageSendTimeoutMs?: number;
  /** R191 F-04: 非 in-flight pending 带图提交经对账确认未送达后的自动超时结算时限（默认 5 分钟）。 */
  imagePendingTtlMs?: number;
  queuePersistRetryMs?: number;
  /** R184 tests may inject a temporary home directory for trusted image-root resolution; production defaults to os.homedir(). */
  trustedImageHome?: string;
  random?: () => number;
}

interface LiveAgent {
  id?: unknown;
  cwd?: unknown;
  status?: unknown;
  activeTurn?: { turnId?: unknown } | null;
  metadata?: unknown;
  labels?: unknown;
  parentAgentId?: unknown;
  parentAgent?: unknown;
  background?: unknown;
  archivedAt?: unknown;
}

class QaCodeError extends Error {
  code: QaErrorCode;
  currentMeta?: QaTopicMeta;
  constructor(code: QaErrorCode, message: string, currentMeta?: QaTopicMeta) {
    super(message);
    this.code = code;
    this.currentMeta = currentMeta;
  }
}

interface Docs {
  choices: ChoicesDoc | null;
  qa: QaDoc | null;
  staged: QaStagedDoc | null;
  outbox: QaOutboxDoc | null;
  state: QaStateDoc;
  dirty: boolean;
  legacyOutboxKey: boolean;
}

type TimelineRead =
  | { status: "found"; entries: unknown[] }
  | { status: "not_found" }
  | { status: "unknown"; reason: string };

interface RetryState {
  attempt: number;
  startedAt: number;
  outcome: string;
}

interface CommitOutcome {
  status: "done" | "not_ready" | "discarded" | "ignored" | "capacity" | "unknown" | "corrupt";
  turnId?: string;
  qa?: QaDoc;
}

interface Compensation {
  previousAwaiting: QaTopic["awaiting"];
  previousUnread: boolean;
  previousSettledAt: number | null;
  previousWatermark?: number;
  appliedWatermark?: number;
  resolvedAt: number;
  resolvedCardIds: string[];
  topicRevision: number;
  hadAwaiting: boolean;
  /** R169-r2: transaction kept awaiting/cards pending; failure compensation must keep them pending too. */
  preservedAwaiting?: boolean;
}

const MAX_TIMER_MS = 2_147_483_000;

function metaOf(topic: QaTopic): QaTopicMeta {
  return {
    topicId: topic.topicId, title: topic.title, revision: topic.revision, unreadAssistant: topic.unreadAssistant,
    awaiting: topic.awaiting ? { cardIds: [...topic.awaiting.cardIds], expiresAt: topic.awaiting.expiresAt } : null,
    createdAt: topic.createdAt, updatedAt: topic.updatedAt, settledAt: topic.settledAt,
  };
}

function outcomeKindOf(outcome: unknown): "completed" | "failed" | "canceled" {
  const raw = typeof outcome === "string" ? outcome : (outcome && typeof outcome === "object" ? (outcome as { kind?: unknown }).kind : undefined);
  if (raw === "failed") return "failed";
  if (raw === "canceled" || raw === "cancelled" || raw === "aborted") return "canceled";
  return "completed";
}

interface QaMarkHint {
  markId?: string;
  title?: string;
  topicIdHint?: string;
}

/** R162 条件 2：只认专注页追问命名空间；纯卡片提交回执 session-workbench:choices: 明确排除。 */
function isQaFocusFollowupTurn(turn: ExtractedTurn): boolean {
  // R162-r2 S2：严格复用 qa-focus 真实签发格式 `session-workbench:qa:follow:qa-N:<1..96 合法字符>`，拒绝任意畸形/空后缀前缀。
  return turn.user.some(part => [part.messageId, part.clientMessageId].some(id => parseQaFollowupMessageId(id) !== null));
}

function markHintsOf(marks: readonly Pick<QaStagedMark, "title" | "topicIdHint">[]): QaMarkHint[] {
  return marks.map(mark => ({
    ...(mark.title !== undefined ? { title: mark.title } : {}),
    ...(mark.topicIdHint !== undefined ? { topicIdHint: mark.topicIdHint } : {}),
  }));
}

function hintsFromCompletedMarks(calls: readonly CompletedQaMarkCall[]): QaMarkHint[] {
  return calls.map(call => ({
    ...(call.input.title !== undefined ? { title: call.input.title } : {}),
    ...(call.input.topicId !== undefined ? { topicIdHint: call.input.topicId } : {}),
  }));
}

function nextSeqOf(topicId: string): number {
  return Number(topicId.slice(3));
}

/** 把秒级/不规则随机 uuid 规范成 messageId 安全后缀。 */
function safeUuidSuffix(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 96);
  return cleaned.length > 0 ? cleaned : randomUUID();
}

export function createQaV3Handlers(options: QaV3Options) {
  const tx = options.tx;
  const clock = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.warn(`[session-workbench] ${sanitizeText(line)}`));
  // 生产：<paseo-home>/plugin-data/session-workbench/qa；测试运行器内若未显式注入归档根则用一次性临时目录，避免跨用例污染。
  const ephemeralArchive = options.archiveRoot === undefined && (process.env.NODE_TEST_CONTEXT !== undefined || process.env.VITEST !== undefined);
  const archiveRoot = options.archiveRoot ?? (ephemeralArchive
    ? mkdtempSync(join(tmpdir(), "sw-qa-v3-ephemeral-"))
    : join(resolvePaseoHome(), "plugin-data", "session-workbench", "qa"));
  const archive = new QaArchive(archiveRoot);
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => {
    const handle = setTimeout(callback, ms) as unknown as { unref?: () => void };
    handle.unref?.();
    return handle;
  });
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const retryDelays = options.retryDelaysMs && options.retryDelaysMs.length > 0 ? options.retryDelaysMs : [150, 400, 1000, 2500, 5000];
  const stagingTtlMs = options.stagingTtlMs ?? 10 * 60_000;
  const maxRetryWindowMs = options.maxRetryWindowMs ?? 10 * 60_000;
  const pageBudgetBytes = options.pageBudgetBytes ?? 512 * 1024;
  const trustedImageHome = options.trustedImageHome ?? homedir();

  let paseoRef: PaseoApi | null = null;
  let disposed = false;
  const turnBeforeMemory = new Map<string, string | null>();
  const retryTimers = new Map<string, unknown>();
  const retryStates = new Map<string, RetryState>();
  const expiryTimers = new Map<string, unknown>();
  const jobs = new Map<string, Promise<void>>();
  // R145-r2 D5：同 agent+topic+clientRequestId 的并发追问复用同一在途 Promise，杜绝双发。
  const followUpInflight = new Map<string, Promise<QaControlOutput>>();
  let recoveryTimer: unknown = null;
  let recoveryInFlight: Promise<void> | null = null;

  const now = (): number => {
    const raw = clock();
    return Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : Math.max(0, Math.trunc(Date.now()));
  };

  const warn = (message: string, error?: unknown): void => {
    try { log(error === undefined ? message : `${message}：${sanitizeText(error)}`); } catch { /* ignore */ }
  };

  /** 解析当前活跃回合：优先快照 activeTurn，其次 turn.before 记忆；无效/缺失为 null。 */
  const resolveLiveTurnId = (snap: { agent: LiveAgent } | null, agentId: string): string | null => {
    const activeTurnId = snap?.agent.activeTurn && typeof snap.agent.activeTurn === "object" ? snap.agent.activeTurn.turnId : undefined;
    if (typeof activeTurnId === "string" && qaTurnIdSchema.safeParse(activeTurnId).success) return activeTurnId;
    const memory = turnBeforeMemory.get(agentId);
    if (typeof memory === "string" && qaTurnIdSchema.safeParse(memory).success) return memory;
    return null;
  };

  const refreshAgent = async (agentId: string): Promise<{ agent: LiveAgent; metadata: Record<string, unknown> } | null> => {
    const paseo = paseoRef;
    if (!paseo) return null;
    try {
      const raw: unknown = await paseo.agents.ref(agentId).refresh();
      if (!raw || typeof raw !== "object") return null;
      const record = raw as Record<string, unknown>;
      const agentRaw = Object.hasOwn(record, "agent") ? record.agent : record;
      if (!agentRaw || typeof agentRaw !== "object" || Array.isArray(agentRaw)) return null;
      const agent = agentRaw as LiveAgent;
      const metaRaw = agent.metadata;
      const metadata = metaRaw && typeof metaRaw === "object" && !Array.isArray(metaRaw) ? metaRaw as Record<string, unknown> : {};
      return { agent, metadata };
    } catch (error) {
      warn("问答服务刷新会话快照失败（非致命）", error);
      return null;
    }
  };

  const readDocs = (metadata: Record<string, unknown>, agentId: string): Docs => {
    const rawChoices = metadata[CHOICES_METADATA_KEY];
    let choices: ChoicesDoc | null = null;
      if (rawChoices !== undefined && rawChoices !== null) {
      const parsed = choicesDocSchema.safeParse(rawChoices);
      if (!parsed.success || parsed.data.agentId !== agentId) {
        throw new QaCodeError("CORRUPT", "多选卡片 metadata 损坏或归属不符，已保留原数据");
      }
      choices = parsed.data;
    }
    const rawQa = metadata[QA_TOPICS_METADATA_KEY];
    const rawState = metadata[QA_STATE_METADATA_KEY];
    const rawLegacyOutbox = metadata[QA_OUTBOX_METADATA_KEY];
    let qa: QaDoc | null = null;
    let state: QaStateDoc = newQaStateDoc(agentId);
    let dirty = false;
    let legacyOutboxKey = false;
    if (rawQa !== undefined && rawQa !== null) {
      const projection = parseQaStoredProjection(rawQa, rawState, agentId, rawLegacyOutbox);
      if (!projection) throw new QaCodeError("CORRUPT", "问答 metadata 损坏或归属不符，已保留原数据");
      qa = projection.qa;
      state = projection.state;
      dirty = projection.dirty;
      legacyOutboxKey = projection.legacyOutboxKey;
    } else if (rawState !== undefined && rawState !== null) {
      throw new QaCodeError("CORRUPT", "问答私有状态缺少对应公开文档，已保留原数据");
    }
    const rawStaged = metadata[QA_STAGED_METADATA_KEY];
    let staged: QaStagedDoc | null = null;
    if (rawStaged !== undefined && rawStaged !== null) {
      staged = parseQaStagedDocStrict(rawStaged, agentId);
      if (!staged) throw new QaCodeError("CORRUPT", "问答暂存 metadata 损坏或归属不符，已保留原数据");
    }
    return { choices, qa, staged, outbox: state.outbox, state, dirty, legacyOutboxKey };
  };

  /**
   * R184 amendment persistence boundary. The frozen public key receives ONLY the strict 8/13/6/3-key
   * document; every private extension and the outbox go to `session-workbench-qa-state`.
   */
  const qaPersistencePatch = (
    agentId: string,
    doc: QaDoc,
    outbox: QaOutboxDoc | null,
    legacyOutboxKey = false,
    admissionReserveBytes = 0,
  ): Record<string, unknown> => {
    const publicDoc = serializeQaPublicDoc(doc);
    const state = projectQaStateDoc(agentId, doc, outbox, Math.max(doc.updatedAt, outbox?.updatedAt ?? 0));
    // Never persist a state/outbox larger than the strict reader accepts. Without this write-side mirror a perfectly
    // schema-valid large payload could brick both foreground reads and the background FIFO until manual repair.
    const stateBytes = Buffer.byteLength(JSON.stringify(state), "utf8");
    const outboxBytes = outbox === null ? 0 : Buffer.byteLength(JSON.stringify(outbox), "utf8");
    if (stateBytes > QA_LIMITS.maxStateBytes || outboxBytes > QA_LIMITS.maxOutboxBytes) {
      throw new QaCodeError("CAPACITY", "问答待发队列或私有状态已达安全上限，请先等待待发任务完成后再试");
    }
    // A newly admitted queued job still needs room for its future terminal/retry metadata (sentAt, nextAttemptAt,
    // failedAt/failureReason, attempts) written by the background worker. Reserve that headroom at admission time so
    // every later lifecycle write also stays readable.
    if (admissionReserveBytes > 0
      && (stateBytes + admissionReserveBytes > QA_LIMITS.maxStateBytes || outboxBytes + admissionReserveBytes > QA_LIMITS.maxOutboxBytes)) {
      throw new QaCodeError("CAPACITY", "待发队列容量不足，请先等待已排队任务完成后再试");
    }
    return {
      [QA_TOPICS_METADATA_KEY]: publicDoc,
      [QA_STATE_METADATA_KEY]: state,
      ...(legacyOutboxKey ? { [QA_OUTBOX_METADATA_KEY]: null } : {}),
    };
  };

  /** Headroom reserved only when admitting a new job; terminal/retry writes use the hard byte guards above. */
  const qaOutboxAdmissionReserve = (outbox: QaOutboxDoc): number =>
    1024 + outbox.jobs.filter(job => job.status === "queued").length * 512;

  /**
   * Read + self-heal one agent in a transaction: v0.8.6 dirty public docs (`readUpToSeq`/`entrySeq`),
   * missing private state, stale private keys or the interim outbox key are rewritten clean atomically.
   * Returns the authoritative hydrated outbox (null when absent/corrupt).
   */
  const healQaPersisted = async (agentId: string): Promise<QaOutboxDoc | null> => {
    try {
      return await tx.run(agentId, async t => {
        const fresh = await refreshAgent(agentId);
        if (!fresh) return null;
        const docs = readDocs(fresh.metadata, agentId);
        if (!docs.qa) return docs.outbox;
        if (docs.dirty || docs.legacyOutboxKey) {
          await t.write(qaPersistencePatch(agentId, docs.qa, docs.outbox, docs.legacyOutboxKey));
        }
        return docs.outbox;
      });
    } catch {
      return null;
    }
  };

  const sessionIsRoot = (agent: LiveAgent): boolean => {
    if (agent.background === true) return false;
    if (agent.archivedAt !== null && agent.archivedAt !== undefined && agent.archivedAt !== false && agent.archivedAt !== "") return false;
    return !isChildSessionSignals({ labels: agent.labels as Record<string, unknown> | null | undefined, parentAgentId: agent.parentAgentId, parentAgent: agent.parentAgent });
  };

  const pickNextActionable = (doc: QaDoc, at: number): string | null => {
    const items: Array<{ topic: QaTopic; pending: boolean; actionable: boolean }> = [];
    for (const topic of Object.values(doc.topics)) {
      const pending = topic.awaiting !== null && topic.awaiting.expiresAt > at;
      const actionable = pending || topic.unreadAssistant;
      if (actionable) items.push({ topic, pending, actionable });
    }
    items.sort((a, b) => Number(b.pending) - Number(a.pending) || b.topic.updatedAt - a.topic.updatedAt || b.topic.seq - a.topic.seq);
    return items[0]?.topic.topicId ?? null;
  };

  /** 规范化到期状态：清理 awaiting，settledAt/revision/updatedAt/review 同步；alertRevision 不变。 */
  const normalizeForNow = (doc: QaDoc, at: number): { doc: QaDoc; changed: boolean } => {
    let changed = false;
    const topics: Record<string, QaTopic> = {};
    let maxTopicUpdated = doc.updatedAt;
    for (const [key, original] of Object.entries(doc.topics)) {
      let topic: QaTopic = { ...original, awaiting: original.awaiting ? { cardIds: [...original.awaiting.cardIds], expiresAt: original.awaiting.expiresAt } : null, turnIds: [...original.turnIds], cardBindings: [...original.cardBindings] };
      let topicChanged = false;
      if (topic.awaiting && topic.awaiting.expiresAt <= at) { topic.awaiting = null; topicChanged = true; }
      const pending = topic.awaiting !== null && topic.awaiting.expiresAt > at;
      const actionable = pending || topic.unreadAssistant;
      if (actionable) {
        if (topic.settledAt !== null) { topic.settledAt = null; topicChanged = true; }
      } else if (topic.settledAt === null) {
        topic.settledAt = at; topicChanged = true;
      }
      if (topicChanged) {
        topic.revision = original.revision + 1;
        topic.updatedAt = Math.max(original.updatedAt, at);
        changed = true;
      }
      maxTopicUpdated = Math.max(maxTopicUpdated, topic.updatedAt);
      topics[key] = topic;
    }
    if (!changed) return { doc, changed: false };
    let next: QaDoc = {
      ...doc, topics, revision: doc.revision + 1,
      updatedAt: Math.max(at, doc.updatedAt + 1, maxTopicUpdated),
      review: doc.review,
    };
    next = evictProcessed(next, at);
    next.review = deriveReview(next, next.updatedAt, doc.review.alertRevision);
    assertQaDocSize(next);
    return { doc: validateWorkingQaDoc(next), changed: true };
  };

  const evictProcessed = (doc: QaDoc, at: number): QaDoc => {
    const topics = { ...doc.topics };
    let processed = Object.values(topics).filter(t => t.settledAt !== null);
    if (processed.length <= QA_LIMITS.maxProcessedTopics) return { ...doc, topics };
    processed = processed.sort((a, b) => (a.settledAt ?? 0) - (b.settledAt ?? 0) || a.seq - b.seq);
    for (const victim of processed.slice(0, processed.length - QA_LIMITS.maxProcessedTopics)) delete topics[victim.topicId];
    return { ...doc, topics };
  };

  /** 超过 64KiB 的固定瘦身顺序：已处理只留最近 10 → turnIds 热尾 8 → 移出最旧已处理主题调用绑定 → 仍超拒绝。 */
  const enforceQaSize = (doc: QaDoc): QaDoc => {
    let current = evictProcessed(doc, doc.updatedAt);
    current.review = deriveReview(current, current.updatedAt, current.review.alertRevision);
    if (assertBytesOk(current)) return validateWorkingQaDoc(current);
    // 热尾已由构造保证 ≤8；继续移除最旧已处理主题的 cardBindings
    const processed = Object.values(current.topics).filter(t => t.settledAt !== null).sort((a, b) => (a.settledAt ?? 0) - (b.settledAt ?? 0) || a.seq - b.seq);
    for (const topic of processed) {
      if (topic.cardBindings.length === 0) continue;
      const topics = { ...current.topics, [topic.topicId]: { ...topic, cardBindings: [] } };
      current = { ...current, topics };
      current.review = deriveReview(current, current.updatedAt, current.review.alertRevision);
      if (assertBytesOk(current)) return validateWorkingQaDoc(current);
    }
    assertQaDocSize(current);
    return validateWorkingQaDoc(current);
  };

  const assertBytesOk = (doc: QaDoc): boolean => {
    try { assertQaDocSize(doc); return true; } catch { return false; }
  };

  const scheduleExpiry = (agentId: string, doc: QaDoc | null | undefined): void => {
    const existing = expiryTimers.get(agentId);
    if (existing !== undefined) { try { clearTimer(existing); } catch { /* ignore */ } expiryTimers.delete(agentId); }
    if (!doc || disposed) return;
    const earliest = doc.review.earliestExpiresAt;
    if (earliest === null) return;
    const delay = earliest - now();
    const handle = setTimer(() => {
      expiryTimers.delete(agentId);
      void runExpiry(agentId).catch(error => warn("问答到期重算失败（非致命）", error));
    }, Math.min(Math.max(delay + 10, 10), MAX_TIMER_MS));
    expiryTimers.set(agentId, handle);
  };

  const runExpiry = async (agentId: string): Promise<void> => {
    if (disposed) return;
    const result = await tx.run(agentId, async t => {
      const snap = await refreshAgent(agentId);
      if (!snap) return undefined;
      const docs = readDocs(snap.metadata, agentId);
      const { qa } = docs;
      if (!qa || qa.archivedAt !== null) return qa;
      const at = now();
      const normalized = normalizeForNow(qa, at);
      if (!normalized.changed) {
        if (docs.dirty || docs.legacyOutboxKey) await t.write(qaPersistencePatch(agentId, qa, docs.outbox, docs.legacyOutboxKey));
        return qa;
      }
      await t.write(qaPersistencePatch(agentId, normalized.doc, docs.outbox, docs.legacyOutboxKey));
      return normalized.doc;
    });
    if (!disposed) scheduleExpiry(agentId, result);
  };

  /* --------------------------- archive / journal helpers --------------------------- */

  const readJournal = async (agentId: string) => {
    try { return await archive.loadJournal(agentId); } catch { return null; }
  };

  const saveJournal = async (agentId: string, activeTurnId: string | null, optionsJournal: { addPendingTurn?: string | null } = {}): Promise<void> => {
    if (disposed) return;
    try {
      const existing = await archive.loadJournal(agentId);
      const pending = new Set(existing?.pendingTurns ?? []);
      if (optionsJournal.addPendingTurn) pending.add(optionsJournal.addPendingTurn);
      const journal = {
        version: 1 as const, agentId, baselineEstablished: true,
        activeTurnId,
        pendingTurns: [...pending].slice(-32),
        updatedAt: now(),
      };
      await archive.saveJournal(agentId, journal);
    } catch (error) { warn("问答回合 journal 写入失败（非致命）", error); }
  };

  const clearPendingTurnJournal = async (agentId: string, turnId: string): Promise<void> => {
    try {
      const existing = await archive.loadJournal(agentId);
      if (!existing) return;
      if (!existing.pendingTurns.includes(turnId)) return;
      existing.pendingTurns = existing.pendingTurns.filter(id => id !== turnId);
      if (existing.activeTurnId === turnId) existing.activeTurnId = null;
      existing.updatedAt = now();
      await archive.saveJournal(agentId, existing);
    } catch { /* non fatal */ }
  };

  const readTurnEntries = async (agentId: string, turnId: string): Promise<TimelineRead> => {
    const paseo = paseoRef;
    if (!paseo) return { status: "unknown", reason: "unbound" };
    let timeline: any;
    try { timeline = paseo.agents.ref(agentId).timeline; } catch { timeline = undefined; }
    if (!timeline || typeof timeline.refetch !== "function") return { status: "unknown", reason: "unavailable" };
    const parsePage = (response: any): { ok: true; payload: any; entries: unknown[] } | { ok: false; reason: string } => {
      if (!response || typeof response !== "object") return { ok: false, reason: "malformed" };
      const payload = response.payload && typeof response.payload === "object" ? response.payload : response;
      if (payload.error !== undefined && payload.error !== null) return { ok: false, reason: "error" };
      if (!Array.isArray(payload.entries)) return { ok: false, reason: "malformed" };
      return { ok: true, payload, entries: payload.entries };
    };
    const matching = (entries: unknown[]): unknown[] => entries.filter(e => e && typeof e === "object" && !Array.isArray(e) && (e as any).turnId === turnId);
    try {
      const tailRaw = await timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
      const tail = parsePage(tailRaw);
      if (!tail.ok) return { status: "unknown", reason: tail.reason };
      const tailMatches = matching(tail.entries);
      if (tailMatches.length > 0) return { status: "found", entries: tailMatches };
      // 目标不在 tail：可能是延迟落盘或新回合抢先 → 用 startCursor 向更早方向有界翻页
      let cursor = tail.payload.startCursor;
      let pages = 0;
      const seen = new Set<string>();
      while (pages < 20) {
        if (!cursor || typeof cursor !== "object") return { status: "not_found" };
        if (tail.payload.hasOlder !== true) return { status: "not_found" };
        const key = `${String((cursor as any).epoch)}:${String((cursor as any).seq)}`;
        if (seen.has(key)) return { status: "unknown", reason: "cursor_stuck" };
        seen.add(key);
        pages += 1;
        let response: any;
        try { response = await timeline.refetch({ direction: "before", cursor, limit: 1, wholeTurns: true }); } catch { return { status: "unknown", reason: "throw" }; }
        const page = parsePage(response);
        if (!page.ok) return { status: "unknown", reason: page.reason };
        const found = matching(page.entries);
        if (found.length > 0) return { status: "found", entries: found };
        if (page.payload.hasOlder !== true) return { status: "not_found" };
        const next = page.payload.startCursor;
        if (!next || typeof next !== "object") return { status: "unknown", reason: "cursor_missing" };
        const nextKey = `${String((next as any).epoch)}:${String((next as any).seq)}`;
        if (nextKey === key) return { status: "unknown", reason: "cursor_stuck" };
        cursor = next;
      }
      return { status: "unknown", reason: "page_limit" };
    } catch {
      return { status: "unknown", reason: "throw" };
    }
  };

  const listRecentEntries = async (agentId: string, limit = 200): Promise<unknown[] | null> => {
    const paseo = paseoRef;
    if (!paseo) return null;
    let timeline: any;
    try { timeline = paseo.agents.ref(agentId).timeline; } catch { return null; }
    if (!timeline || typeof timeline.refetch !== "function") return null;
    try {
      const response: any = await timeline.refetch({ direction: "tail", limit });
      const payload = response?.payload && typeof response.payload === "object" ? response.payload : response;
      if (!payload || (payload.error !== undefined && payload.error !== null) || !Array.isArray(payload.entries)) return null;
      return payload.entries;
    } catch { return null; }
  };

  /* ------------------------------- stage / resolve ------------------------------- */

  const stageChoice = async (agentId: string, input: ChoiceCardInput): Promise<{ ok: boolean; cardId?: string; stageId?: string; state?: string; topicIdHint?: string; error?: string }> => {
    if (disposed) return { ok: false, error: "问答面板插件已停止" };
    try {
      const parsed = choiceCardInputSchema.safeParse(input);
      if (!parsed.success) return { ok: false, error: sanitizeText(parsed.error.issues.map(i => `${i.path.join(".") || "input"}: ${i.message}`).join("；")) };
      const data = parsed.data;
      const result = await tx.run(agentId, async t => {
        const snap = await refreshAgent(agentId);
        if (!snap || snap.agent.id !== agentId) throw new QaCodeError("NOT_FOUND", `会话 ${agentId} 不存在或快照无效`);
        if (!sessionIsRoot(snap.agent)) throw new QaCodeError("UNAVAILABLE", "仅交互式顶层根会话可使用确认卡片");
        const { choices: existingChoices, qa: existingQa, staged: existingStaged } = readDocs(snap.metadata, agentId);
        const choices = existingChoices ?? newChoicesDoc(agentId);
        const staged = existingStaged ?? newStagedDoc(agentId);
        const qa = existingQa ?? newQaDoc(agentId);
        if (choices.archivedAt !== null) throw new QaCodeError("ARCHIVED", `会话 ${agentId} 已归档，不能发卡`);
        if (data.topicId !== undefined) {
          if (qa.archivedAt !== null || !Object.hasOwn(qa.topics, data.topicId)) {
            throw new QaCodeError("INVALID_ARGUMENT", `topicId ${data.topicId} 不存在于当前会话的未归档问答主题`);
          }
        }
        if (staged.drafts.length >= QA_LIMITS.maxStagedDrafts) {
          throw new QaCodeError("CAPACITY", "本轮暂存草稿已达上限（最多 8 份），请等待本轮结束或减少卡片");
        }
        let turnId: string | null = null;
        const activeTurnId = snap.agent.activeTurn && typeof snap.agent.activeTurn === "object" ? snap.agent.activeTurn.turnId : undefined;
        if (typeof activeTurnId === "string" && qaTurnIdSchema.safeParse(activeTurnId).success) turnId = activeTurnId;
        else {
          const memory = turnBeforeMemory.get(agentId);
          if (typeof memory === "string" && qaTurnIdSchema.safeParse(memory).success) turnId = memory;
        }
        const at = now();
        const nextStageSeq = staged.nextStageSeq + 1;
        const stageId = `qs-${nextStageSeq}`;
        const cardId = `c-${choices.nextSeq}`;
        const clean = toChoiceCardPayload(data);
        const draft = {
          stageId, cardId, turnId, inputKey: choiceInputKey(clean), createdAt: at, input: clean,
          ...(data.topicId !== undefined ? { topicIdHint: data.topicId } : {}),
          ...(data.shortTitle !== undefined ? { shortTitle: data.shortTitle } : {}),
        };
        const nextStaged: QaStagedDoc = { ...staged, nextStageSeq, updatedAt: Math.max(at, staged.updatedAt), drafts: [...staged.drafts, draft] };
        assertStagedDocSize(nextStaged);
        qaStagedDocSchema.parse(nextStaged);
        const nextChoices: ChoicesDoc = { ...choices, nextSeq: choices.nextSeq + 1, updatedAt: Math.max(at, choices.updatedAt) };
        choicesDocSchema.parse(nextChoices);
        await t.write({ [QA_STAGED_METADATA_KEY]: nextStaged, [CHOICES_METADATA_KEY]: nextChoices });
        return { cardId, stageId, ...(data.topicId !== undefined ? { topicIdHint: data.topicId } : {}) };
      });
      return { ok: true, ...result, state: "staged" };
    } catch (error) {
      return { ok: false, error: sanitizeText(error) };
    }
  };

  /**
   * R162：暂存 mark_qa_topic 语义标记（仅 title/topicId 轻提示，零正文）。
   * 不写 QA 权威文档、不写 choices、不点亮胶囊；仅写 qa-staged（与卡片草稿共享 nextStageSeq 单调水位）。
   */
  const stageMark = async (agentId: string, input: QaMarkTopicInput): Promise<QaMarkStageResult> => {
    if (disposed) return { ok: false, error: "问答面板插件已停止" };
    try {
      const parsed = qaMarkTopicInputSchema.safeParse(input);
      if (!parsed.success) {
        return { ok: false, error: sanitizeText(parsed.error.issues.map(i => `${i.path.join(".") || "input"}: ${i.message}`).join("；")) };
      }
      const data = parsed.data;
      // R162-r3：在 8 枚上限校验之前先跨回合收割严格更早的无正文暂存旧回合（与 onTurnBefore 统一复用同一 helper）；
      // 收割在事务外经 jobs 串行执行，避免在 tx.run 内重入事务队列。
      const preSnap = await refreshAgent(agentId);
      await reapSupersededBodylessTurns(agentId, resolveLiveTurnId(preSnap, agentId), preSnap);
      const result = await tx.run(agentId, async t => {
        const snap = await refreshAgent(agentId);
        if (!snap || snap.agent.id !== agentId) throw new QaCodeError("NOT_FOUND", `会话 ${agentId} 不存在或快照无效`);
        if (!sessionIsRoot(snap.agent)) throw new QaCodeError("UNAVAILABLE", "仅交互式顶层根会话可标记问答入栏");
        const { qa: existingQa, staged: existingStaged } = readDocs(snap.metadata, agentId);
        if (existingQa && existingQa.archivedAt !== null) throw new QaCodeError("ARCHIVED", `会话 ${agentId} 已归档，不能标记问答`);
        if (data.topicId !== undefined) {
          if (!existingQa || existingQa.archivedAt !== null || !Object.hasOwn(existingQa.topics, data.topicId)) {
            throw new QaCodeError("INVALID_ARGUMENT", `topicId ${data.topicId} 不存在于当前会话的未归档问答主题`);
          }
        }
        const staged = existingStaged ?? newStagedDoc(agentId);
        if (staged.marks.length >= QA_LIMITS.maxStagedMarks) {
          throw new QaCodeError("CAPACITY", "本轮暂存标记已达上限（最多 8 份），请等待本轮结束");
        }
        let turnId: string | null = null;
        const activeTurnId = snap.agent.activeTurn && typeof snap.agent.activeTurn === "object" ? snap.agent.activeTurn.turnId : undefined;
        if (typeof activeTurnId === "string" && qaTurnIdSchema.safeParse(activeTurnId).success) turnId = activeTurnId;
        else {
          const memory = turnBeforeMemory.get(agentId);
          if (typeof memory === "string" && qaTurnIdSchema.safeParse(memory).success) turnId = memory;
        }
        const at = now();
        const nextStageSeq = staged.nextStageSeq + 1;
        const markId = `qm-${nextStageSeq}`;
        const inputKey = qaMarkInputKey(data);
        const mark: QaStagedMark = {
          markId, turnId, inputKey, createdAt: at,
          ...(data.title !== undefined ? { title: data.title } : {}),
          ...(data.topicId !== undefined ? { topicIdHint: data.topicId } : {}),
        };
        const nextStaged: QaStagedDoc = {
          ...staged, nextStageSeq, updatedAt: Math.max(at, staged.updatedAt),
          drafts: staged.drafts, marks: [...staged.marks, mark],
        };
        assertStagedDocSize(nextStaged);
        qaStagedDocSchema.parse(nextStaged);
        await t.write({ [QA_STAGED_METADATA_KEY]: nextStaged });
        return {
          ...(data.title !== undefined ? { title: data.title } : {}),
          ...(data.topicId !== undefined ? { topicIdHint: data.topicId } : {}),
        };
      });
      return { ok: true, state: "staged", ...result };
    } catch (error) {
      return { ok: false, error: sanitizeText(error) };
    }
  };

  const resolveStaged = async (_paseo: unknown, agentId: string, input: ChoiceResolveInput): Promise<{ matched: boolean; alreadyResolved?: boolean; state?: string; resolved?: unknown }> => {
    if (disposed) return { matched: false };
    try {
      return await tx.run(agentId, async t => {
        const snap = await refreshAgent(agentId);
        if (!snap) return { matched: false };
        const { staged } = readDocs(snap.metadata, agentId);
        if (!staged) return { matched: false };
        const draft = staged.drafts.find(d => d.cardId === input.cardId);
        if (!draft) return { matched: false };
        const at = now();
        const resolved = { at, reason: input.reason ?? "withdrawn", ...(input.note ? { note: input.note } : {}) };
        const nextStaged: QaStagedDoc = { ...staged, updatedAt: Math.max(at, staged.updatedAt), drafts: staged.drafts.filter(d => d.cardId !== input.cardId) };
        qaStagedDocSchema.parse(nextStaged);
        await t.write({ [QA_STAGED_METADATA_KEY]: nextStaged });
        return { matched: true, state: "resolved", resolved };
      });
    } catch (error) {
      warn("撤回暂存草稿失败（非致命）", error);
      return { matched: false };
    }
  };

  /* ------------------------------- reconcile choices ------------------------------- */

  const reconcileChoices = async (agentId: string): Promise<void> => {
    if (disposed) return;
    try {
      const result = await tx.run(agentId, async t => {
        const snap = await refreshAgent(agentId);
        if (!snap) return null;
        let docs: Docs;
        try { docs = readDocs(snap.metadata, agentId); } catch { return null; }
        const { qa, choices } = docs;
        if (!qa || qa.archivedAt !== null) return null;
        const at = now();
        const normalized = normalizeForNow(qa, at);
        const work = normalized.doc;
        const cards = choices?.cards ?? {};
        let changed = normalized.changed;
        const topics: Record<string, QaTopic> = {};
        for (const [key, topic] of Object.entries(work.topics)) {
          let next: QaTopic = { ...topic, awaiting: topic.awaiting ? { cardIds: [...topic.awaiting.cardIds], expiresAt: topic.awaiting.expiresAt } : null };
          const candidates = new Set<string>([...(next.awaiting?.cardIds ?? []), ...next.cardBindings.map(b => b.cardId)]);
          const desired: string[] = [];
          let maxExpires = 0;
          for (const cardId of candidates) {
            const card = cards[cardId];
            if (!card) continue;
            const state = deriveChoiceCardView(card, at, false).state;
            if (state !== "awaiting" && state !== "send_failed") continue;
            if (!(card.expiresAt > at)) continue;
            desired.push(cardId);
            if (card.expiresAt > maxExpires) maxExpires = card.expiresAt;
          }
          const currentIds = next.awaiting?.cardIds ?? [];
          const same = desired.length === currentIds.length && desired.every((id, i) => id === currentIds[i]);
          if (!same) {
            if (desired.length > 0) {
              next.awaiting = { cardIds: desired, expiresAt: Math.max(maxExpires, at + 1) };
              next.settledAt = null;
              // R184 r2 M2: a direct choices.submit advanced the watermark in its stage-one transaction; if that send
              // later fails and reconcile re-attaches the failed card(s), cap the watermark below every restored pending
              // card's known round so its retry context stays visible. Unknown legacy rounds fail closed (no retreat).
              let pendingCap = next.turnCount;
              let allPendingRoundsKnown = true;
              for (const id of desired) {
                const binding = next.cardBindings.find(candidate => candidate.cardId === id);
                if (typeof binding?.roundSeq !== "number") { allPendingRoundsKnown = false; break; }
                pendingCap = Math.min(pendingCap, Math.max(0, binding.roundSeq - 1));
              }
              const currentConsumed = next.consumedUpToRoundSeq ?? 0;
              if (allPendingRoundsKnown && pendingCap < currentConsumed) {
                if (pendingCap > 0) next.consumedUpToRoundSeq = pendingCap;
                else delete next.consumedUpToRoundSeq;
              }
            } else {
              next.awaiting = null;
              const submittedByUser = currentIds.some(id => {
                const c = cards[id];
                if (!c) return false;
                const state = deriveChoiceCardView(c, at, false).state;
                return state === "submitted" || state === "sending";
              });
              if (submittedByUser) {
                next.unreadAssistant = false;
                next.settledAt = at;
              } else {
                next.settledAt = next.unreadAssistant ? null : (next.settledAt ?? at);
              }
            }
            // 若 reconciler 因发送失败回加等待（desired>0）保持未读状态不变；清空时若无未读则 settled。
            if (desired.length > 0 && next.settledAt === null && !next.unreadAssistant) {
              // pending 本身就是可行动：settledAt=null 正确
            }
            changed = true;
            const updated = Math.max(at, work.updatedAt + 1, next.updatedAt + 1);
            next.revision = topic.revision + 1;
            next.updatedAt = updated;
            next = { ...next };
          }
          topics[key] = next;
        }
        if (!changed) return null;
        let nextDoc: QaDoc = { ...work, topics, revision: work.revision + 1 };
        const maxTopicUpdated = Math.max(nextDoc.updatedAt, ...Object.values(topics).map(t => t.updatedAt));
        nextDoc.updatedAt = Math.max(at, work.updatedAt + 1, maxTopicUpdated);
        // 所有被改主题 updatedAt 不得晚于 doc.updatedAt（上面已取 max）
        nextDoc = evictProcessed(nextDoc, at);
        nextDoc.review = deriveReview(nextDoc, nextDoc.updatedAt, work.review.alertRevision);
        assertQaDocSize(nextDoc);
        const validated = validateWorkingQaDoc(nextDoc);
        await t.write(qaPersistencePatch(agentId, validated, docs.outbox, docs.legacyOutboxKey));
        return validated;
      });
      if (result && !disposed) scheduleExpiry(agentId, result);
    } catch (error) {
      warn("问答与确认卡片对账失败（非致命）", error);
    }
  };

  /* ------------------------------- turn.after finalize ------------------------------- */

  const resolveTopicForCommit = (
    work: QaDoc,
    turn: ExtractedTurn,
    promotedDrafts: QaStagedDoc["drafts"],
    marks: readonly QaMarkHint[],
    agentId: string,
  ): { topicId: string; isNew: boolean; title: string } => {
    // 1) 确定性路由：专注页追问 messageId / 旧选择回传 messageId
    for (const part of turn.user) {
      for (const msgId of [part.messageId, part.clientMessageId]) {
        if (typeof msgId !== "string") continue;
        const followTopic = parseQaFollowupMessageId(msgId);
        if (followTopic && Object.hasOwn(work.topics, followTopic)) return { topicId: followTopic, isNew: false, title: work.topics[followTopic]!.title };
        const choicePrefix = `session-workbench:choices:${agentId}:`;
        if (msgId.startsWith(choicePrefix)) {
          const cardId = msgId.slice(choicePrefix.length);
          for (const topic of Object.values(work.topics)) {
            if (topic.awaiting?.cardIds.includes(cardId) || topic.cardBindings.some(b => b.cardId === cardId)) {
              return { topicId: topic.topicId, isNew: false, title: topic.title };
            }
          }
        }
      }
    }
    // 2) AI 轻提示：topicId 精确绑定；否则 shortTitle 唯一匹配
    const hintTopic = promotedDrafts.find(d => d.topicIdHint !== undefined)?.topicIdHint;
    if (hintTopic && Object.hasOwn(work.topics, hintTopic)) {
      return { topicId: hintTopic, isNew: false, title: work.topics[hintTopic]!.title };
    }
    const shortTitle = promotedDrafts.find(d => d.shortTitle !== undefined)?.shortTitle;
    if (shortTitle !== undefined) {
      const lowered = shortTitle.toLowerCase();
      const matches = Object.values(work.topics).filter(t => t.title.toLowerCase() === lowered || normalizeQaTitle(t.title).toLowerCase() === lowered);
      if (matches.length === 1) return { topicId: matches[0]!.topicId, isNew: false, title: matches[0]!.title };
    }
    // R162：mark_qa_topic 的 topicId 精确归并 / title 唯一匹配既有标题（否则按指定短标题新建）。
    const markTopicId = marks.find(m => m.topicIdHint !== undefined)?.topicIdHint;
    if (markTopicId && Object.hasOwn(work.topics, markTopicId)) {
      return { topicId: markTopicId, isNew: false, title: work.topics[markTopicId]!.title };
    }
    const markTitle = marks.find(m => m.title !== undefined)?.title;
    if (markTitle !== undefined) {
      const lowered = markTitle.toLowerCase();
      const matches = Object.values(work.topics).filter(t => t.title.toLowerCase() === lowered || normalizeQaTitle(t.title).toLowerCase() === lowered);
      if (matches.length === 1) return { topicId: matches[0]!.topicId, isNew: false, title: matches[0]!.title };
    }
    // 3) R167：彻底移除旧“程序确定性兜底”（主聊无显式锚点按最近 pending / 15 分钟已处理窗口 / 唯一 bindable 自动合并）。
    //    主聊天区的新消息（确认卡、mark_qa_topic、普通主聊真实提问）只有命中上面对应提示的确定性路由才归并既有话题：
    //      · R162 条件 1/2：卡片 topicId 精确绑定 / shortTitle 唯一匹配；专注页追问 messageId；卡片提交回执 messageId；
    //      · R162 条件 3：mark_qa_topic 的 topicId 精确绑定 / title 唯一匹配既有标题（title 未命中则作为新话题短标题）。
    //    未命中则一律按新话题独立开条，绝不因 10/15 分钟内有旧话题或仍有旧待确认而把不同话题粘在一起；
    //    mark_qa_topic 空提示 {} 同样独立开条，绝不按时间窗/唯一可行动主题盲合并。
    //    QaV3Options.continuationWindowMs 仅为向后兼容保留，已停用，不再读取。
    // 新建主题：标题优先级 choice shortTitle → mark title → 首条真实用户文本 → 首张已提交卡标题
    let title = shortTitle ?? markTitle;
    if (title === undefined) {
      const firstRealText = turn.user.find(part => typeof part.text === "string" && part.text.trim().length > 0)?.text;
      if (firstRealText) {
        const derived = deriveQaTitle(firstRealText);
        if (derived.length > 0) title = derived;
      }
    }
    if (title === undefined) {
      for (const draft of promotedDrafts) {
        const derived = deriveQaTitle(draft.input.title);
        if (derived.length > 0) { title = derived; break; }
      }
    }
    if (title === undefined || title.length === 0) title = "问答";
    let normalizedTitle = normalizeQaTitle(title);
    if (normalizedTitle.length === 0) normalizedTitle = "问答";
    if (!qaTitleSchema.safeParse(normalizedTitle).success) normalizedTitle = normalizeQaTitle(normalizedTitle) || "问答";
    return { topicId: "", isNew: true, title: normalizedTitle };
  };

  const discardDraftsForTurn = async (
    agentId: string,
    turnId: string | null,
    cardIds: string[],
    nullCandidates: boolean,
    markIds: string[] = [],
  ): Promise<void> => {
    try {
      await tx.run(agentId, async t => {
        const snap = await refreshAgent(agentId);
        if (!snap) return;
        const { staged } = readDocs(snap.metadata, agentId);
        if (!staged || (staged.drafts.length === 0 && staged.marks.length === 0)) return;
        const remaining = staged.drafts.filter(d => {
          if (cardIds.includes(d.cardId)) return false;
          if (turnId !== null && d.turnId === turnId) return false;
          if (nullCandidates && d.turnId === null && cardIds.includes(d.cardId)) return false;
          return true;
        });
        const remainingMarks = staged.marks.filter(mark => {
          if (markIds.includes(mark.markId)) return false;
          if (turnId !== null && mark.turnId === turnId) return false;
          return true;
        });
        if (remaining.length === staged.drafts.length && remainingMarks.length === staged.marks.length) return;
        const next: QaStagedDoc = {
          ...staged, updatedAt: Math.max(now(), staged.updatedAt), drafts: remaining, marks: remainingMarks,
        };
        qaStagedDocSchema.parse(next);
        await t.write({ [QA_STAGED_METADATA_KEY]: next });
      });
    } catch (error) { warn("清理孤儿暂存草稿失败（非致命）", error); }
  };

  const attemptFinalize = async (
    agentId: string,
    turnId: string,
    outcomeKind: "completed" | "failed" | "canceled",
    opts: { recovery?: boolean; entriesOverride?: unknown[]; finalAttempt?: boolean } = {},
  ): Promise<CommitOutcome> => {
    if (disposed) return { status: "not_ready" };
    const snapshot = await refreshAgent(agentId);
    if (!snapshot) return { status: "unknown" };
    let docs: Docs;
    try { docs = readDocs(snapshot.metadata, agentId); } catch (error) { warn("问答提交前读取 metadata 损坏（保持原状）", error); return { status: "corrupt" }; }
    const { qa: existingQa, staged: existingStaged } = docs;
    // 幂等：QA 热尾/归档索引已有该 turnId
    if (existingQa && Object.values(existingQa.topics).some(t => t.turnIds.includes(turnId))) {
      await discardDraftsForTurn(agentId, turnId, [], false);
      await clearPendingTurnJournal(agentId, turnId);
      return { status: "done", turnId, qa: existingQa };
    }
    let accounted: { committed: boolean; ignored: boolean };
    try { accounted = await archive.isTurnAccounted(agentId, turnId); } catch { accounted = { committed: false, ignored: false }; }
    if (accounted.committed || accounted.ignored) {
      // 仅当该 turn 有残留在热尾之外的关联草稿时才清理
      if (existingStaged?.drafts.some(d => d.turnId === turnId) || existingStaged?.marks.some(m => m.turnId === turnId)) {
        await discardDraftsForTurn(agentId, turnId, [], false);
      }
      await clearPendingTurnJournal(agentId, turnId);
      return { status: accounted.committed ? "done" : "ignored", turnId };
    }
    const draftsForTurn = existingStaged?.drafts ?? [];
    const marksForTurn = existingStaged?.marks ?? [];

    let entries: unknown[];
    if (opts.entriesOverride) entries = opts.entriesOverride;
    else {
      const read = await readTurnEntries(agentId, turnId);
      if (read.status !== "found") {
        if (outcomeKind !== "completed") {
          // R162-r2 M1：failed/canceled/aborted 已落定且 timeline 暂时不可读/未找到时，无法确认任何成功卡证据；
          // 必须立即终态收口本回合/null 的 staged marks 与未配对 drafts、标 ignored 并清 pending journal，
          // 绝不提前 return 留给后续 recoverAll 把残留 completed 工具行误当完成回合补亮假条目。
          const draftIds = draftsForTurn.filter(d => d.turnId === turnId || d.turnId === null).map(d => d.cardId);
          const markIds = marksForTurn.filter(m => m.turnId === turnId || m.turnId === null).map(m => m.markId);
          if (draftIds.length > 0 || markIds.length > 0) {
            await discardDraftsForTurn(agentId, turnId, draftIds, false, markIds);
          }
          try { await archive.markIgnored(agentId, turnId); } catch { /* non fatal */ }
          await clearPendingTurnJournal(agentId, turnId);
          return { status: "ignored", turnId };
        }
        return { status: read.status === "not_found" ? "not_ready" : "unknown" };
      }
      entries = read.entries;
    }
    const turn = extractTurnContext(entries, turnId);
    const assistantTextPresent = turn.assistant.some(a => a.text.trim().length > 0);
    const pairingPool = draftsForTurn.filter(d => d.turnId === turnId || d.turnId === null);
    const pairs = pairDraftsWithCalls(pairingPool, turn.completedChoiceCalls);
    const promotedDrafts = pairs.map(p => p.draft);
    // R162×R174 r3 regression #1: signed focus follow-up turns (follow_up or submit_batch with
    // supplementary/annotation text carrying session-workbench:qa:follow:<topicId>:...) are auto-admitted
    // again exactly like v0.8.5; ordinary main-chat chatter still requires card/mark_qa_topic.
    const focusFollowup = isQaFocusFollowupTurn(turn);

    /**
     * R162：staged 标记与 timeline completed mark_qa_topic 按 inputKey 精确配对。
     * 掉钩子/重启恢复时若 staged 已缺失，可由 journal 待恢复回合 + timeline completed 调用重建轻提示；
     * 常规 turn.after 不启用该兜底，未成功配对不算语义标记。
     */
    const resolveMarkPairing = (stagedMarks: readonly QaStagedMark[]): { hints: QaMarkHint[]; pairedMarkIds: string[] } => {
      const pool = stagedMarks.filter(m => m.turnId === turnId || m.turnId === null);
      const livePairs = pairMarksWithCalls(pool, turn.completedQaMarks);
      if (livePairs.length > 0) {
        return { hints: markHintsOf(livePairs.map(p => p.mark)), pairedMarkIds: livePairs.map(p => p.mark.markId) };
      }
      if (opts.recovery && turn.completedQaMarks.length > 0) {
        return { hints: hintsFromCompletedMarks(turn.completedQaMarks), pairedMarkIds: [] };
      }
      return { hints: [], pairedMarkIds: [] };
    };
    const preMarkPairing = resolveMarkPairing(marksForTurn);
    const completedMarkHints = outcomeKind === "completed" ? preMarkPairing.hints : [];
    const hasStagedToClean = pairingPool.length > 0 || marksForTurn.some(m => m.turnId === turnId || m.turnId === null);

    if (outcomeKind !== "completed" && promotedDrafts.length === 0) {
      if (hasStagedToClean) await discardDraftsForTurn(agentId, turnId, [], false, preMarkPairing.pairedMarkIds);
      try { await archive.markIgnored(agentId, turnId); } catch { /* non fatal */ }
      await clearPendingTurnJournal(agentId, turnId);
      return { status: "discarded", turnId };
    }
    // R162-r3 REG-1A/1B/2/3：completed 无助手正文且无新卡晋升 = bodylessCompleted。
    // 非终次尝试（正常首读与中途退避）绝不删除 staged.marks/drafts、绝不写 archive.markIgnored，统一返回 not_ready
    // 进入既有有界退避，等待 timeline 延迟落盘；即使首读仅 user、仅 running mark、failed mark #1 或卡片草稿仍在配对，
    // 都不得在证据未齐时提前连坐清理或吞单。
    const bodylessCompleted = outcomeKind === "completed" && !assistantTextPresent && promotedDrafts.length === 0;
    if (bodylessCompleted && opts.finalAttempt !== true) {
      return { status: "not_ready", turnId };
    }
    if (bodylessCompleted && opts.finalAttempt === true) {
      // R162-r3 终次回收：本次调用已重读 timeline 确认仍无正文/无新卡晋升；仅清理本 turnId 的孤儿 staged marks 与
      // 孤儿 turnId drafts，绝不动其他回合或已晋升卡片；写永久 ignored 并清 pending journal，保证 M2 零容量泄漏。
      if (hasStagedToClean) await discardDraftsForTurn(agentId, turnId, [], false, []);
      try { await archive.markIgnored(agentId, turnId); } catch { /* non fatal */ }
      await clearPendingTurnJournal(agentId, turnId);
      return { status: "ignored", turnId };
    }
    // R174 单一权威准入：仅成功待确认卡（条件1）或配对成功的显式 mark_qa_topic（条件2）入栏。
    // 其余主聊（传达信息/追加需求/指令/确认回执/普通反馈/纯内部噪音）一律 ignored：零 QA metadata 写/零归档/零未读。
    const admitted = promotedDrafts.length > 0 || focusFollowup || completedMarkHints.length > 0;
    if (!admitted) {
      if (hasStagedToClean) await discardDraftsForTurn(agentId, turnId, [], false, preMarkPairing.pairedMarkIds);
      try { await archive.markIgnored(agentId, turnId); } catch { /* non fatal */ }
      await clearPendingTurnJournal(agentId, turnId);
      return { status: "ignored", turnId };
    }
    if (!assistantTextPresent && promotedDrafts.length === 0) {
      // completed 无正文已在 bodylessCompleted 分支分流（非终次 not_ready / 终次回收）；
      // 此处仅保留防御性收口：无真实正文的配对标记绝不铸成假条目。
      await discardDraftsForTurn(agentId, turnId, [], false, preMarkPairing.pairedMarkIds);
      try { await archive.markIgnored(agentId, turnId); } catch { /* non fatal */ }
      await clearPendingTurnJournal(agentId, turnId);
      return { status: "discarded", turnId };
    }

    // rounds 原文用于归档（仅真实 user/assistant；内部噪音 user 已被过滤）；权威提交时间在事务内取得。
    const archivedContent = { turnId, user: turn.user, assistant: turn.assistant, hasRealUser: turn.hasRealUser };

    const committed = await tx.run(agentId, async t => {
      const fresh = await refreshAgent(agentId);
      if (!fresh) throw new QaCodeError("UNAVAILABLE", "会话快照不可用");
      const freshDocs = readDocs(fresh.metadata, agentId);
      const prevQa = freshDocs.qa ?? newQaDoc(agentId);
      if (prevQa.archivedAt !== null) throw new QaCodeError("ARCHIVED", "会话问答已归档");
      if (Object.values(prevQa.topics).some(t2 => t2.turnIds.includes(turnId))) {
        if (freshDocs.dirty || freshDocs.legacyOutboxKey) await t.write(qaPersistencePatch(agentId, prevQa, freshDocs.outbox, freshDocs.legacyOutboxKey));
        return { already: true as const, qa: prevQa };
      }
      const prevStaged = freshDocs.staged ?? newStagedDoc(agentId);
      const prevChoices = freshDocs.choices;
      const at = now();
      const normalized = normalizeForNow(prevQa, at);
      const work: QaDoc = normalized.doc;
      const existingTopicList = Object.values(work.topics);
      const activeCount = existingTopicList.filter(t2 => t2.settledAt === null).length;
      // 重新配对：以最新 staged 为准（可能并发被撤回）
      const liveDrafts = prevStaged.drafts.filter(d => d.turnId === turnId || d.turnId === null);
      const livePairs = pairDraftsWithCalls(liveDrafts, turn.completedChoiceCalls);
      const livePromoted = livePairs.map(p => p.draft);
      const liveMarkPairing = resolveMarkPairing(prevStaged.marks);
      const liveMarkHints = outcomeKind === "completed" ? liveMarkPairing.hints : [];
      const finalAdmitted = livePromoted.length > 0 || focusFollowup || liveMarkHints.length > 0;
      if (!finalAdmitted) return { ignored: true as const };
      const resolvedRoute = resolveTopicForCommit(work, turn, livePromoted, liveMarkHints, agentId);
      const isNew = resolvedRoute.isNew;
      if (isNew && activeCount >= QA_LIMITS.maxActiveTopics) {
        throw new QaCodeError("CAPACITY", "活跃问答主题已达上限（30 条），拒绝新开主题；请先处理已有事项");
      }
      const newTopicSeq = work.nextSeq + 1;
      const topicId = isNew ? `qa-${newTopicSeq}` : resolvedRoute.topicId;
      const oldTopic = isNew ? undefined : work.topics[topicId]!;
      if (!isNew) {
        const revivedActive = oldTopic!.settledAt !== null;
        if (revivedActive && activeCount >= QA_LIMITS.maxActiveTopics) {
          throw new QaCodeError("CAPACITY", "活跃问答主题已达上限（30 条），无法重开已处理主题");
        }
      }
      // choices 更新
      let nextChoices: ChoicesDoc = prevChoices
        ? { ...prevChoices, cards: { ...prevChoices.cards }, updatedAt: Math.max(at, prevChoices.updatedAt) }
        : { ...newChoicesDoc(agentId), updatedAt: at };
      let choicesChanged = false;
      const resolvedOld: string[] = [];
      const oldAwaiting = oldTopic?.awaiting?.cardIds ?? [];
      for (const oldCardId of oldAwaiting) {
        const card = nextChoices.cards[oldCardId];
        if (card && !card.submission && card.resolved == null) {
          nextChoices.cards[oldCardId] = { ...card, resolved: { at, reason: "answered_in_chat" } };
          resolvedOld.push(oldCardId);
          choicesChanged = true;
        }
      }
      const promotedCards: StoredChoiceCard[] = [];
      const newBindings: Array<{ cardId: string; callId: string; turnId: string; attachedAt: number; roundSeq: number }> = [];
      const nextRoundSeq = (oldTopic?.turnCount ?? 0) + 1;
      for (const pair of livePairs) {
        const draft = pair.draft;
        if (!qaCardIdSchema.safeParse(draft.cardId).success) continue;
        if (Object.hasOwn(nextChoices.cards, draft.cardId)) continue;
        const input = draft.input;
        const mode = input.mode ?? "multi";
        const ttlHours = input.ttlHours ?? DEFAULT_TTL_HOURS;
        const card: StoredChoiceCard = {
          cardId: draft.cardId,
          inputKey: choiceInputKey(input),
          title: input.title,
          ...(input.hint !== undefined ? { hint: input.hint } : {}),
          ...(input.detail !== undefined && input.detail.length > 0 ? { detail: input.detail } : {}),
          mode,
          allowNote: input.allowNote === true || mode === "text",
          ...(input.notePlaceholder !== undefined ? { notePlaceholder: input.notePlaceholder } : {}),
          ...(input.noteRequired !== undefined ? { noteRequired: input.noteRequired } : {}),
          groups: input.groups ?? [],
          items: input.items,
          actions: input.actions,
          createdAt: at,
          expiresAt: at + ttlHours * 3600_000,
          submission: null,
          resolved: null,
        };
        nextChoices.cards[draft.cardId] = card;
        promotedCards.push(card);
        newBindings.push({ cardId: draft.cardId, callId: pair.callId, turnId, attachedAt: at, roundSeq: nextRoundSeq });
        choicesChanged = true;
      }
      if (promotedCards.length > 0) {
        // choices 容量淘汰：活跃待确认/pending 永不淘汰；本次新卡最后写入保留
        let entriesCards = Object.entries(nextChoices.cards);
        while (entriesCards.length > MAX_CARDS) {
          const evictable = entriesCards
            .filter(([, c]) => (c.submission !== null && choiceDeliveryOf(c.submission) !== "pending" && choiceDeliveryOf(c.submission) !== "queued") || c.resolved != null || (c.submission === null && !(c.expiresAt > at)))
            .filter(([id]) => !promotedCards.some(pc => pc.cardId === id) || !(nextChoices.cards[id]!.expiresAt > at))
            .sort(([, a], [, b]) => a.createdAt - b.createdAt || (a.cardId < b.cardId ? -1 : a.cardId > b.cardId ? 1 : 0))[0];
          if (!evictable) break;
          delete nextChoices.cards[evictable[0]];
          entriesCards = Object.entries(nextChoices.cards);
        }
      }
      // staged 清理：删除已提交配对草稿、同 turn 孤儿草稿；null 草稿仅移除被配对者
      const promotedIds = new Set(promotedCards.map(c => c.cardId));
      const nextDrafts = prevStaged.drafts.filter(d => {
        if (promotedIds.has(d.cardId)) return false;
        if (d.turnId === turnId) return false;
        return true;
      });
      const pairedMarkIds = new Set(liveMarkPairing.pairedMarkIds);
      const nextMarks = prevStaged.marks.filter(mark => {
        if (pairedMarkIds.has(mark.markId)) return false;
        if (mark.turnId === turnId) return false;
        return true;
      });
      const nextStaged: QaStagedDoc = {
        ...prevStaged, updatedAt: Math.max(at, prevStaged.updatedAt), drafts: nextDrafts, marks: nextMarks,
      };
      const stagedChanged = nextDrafts.length !== prevStaged.drafts.length || nextMarks.length !== prevStaged.marks.length;
      qaStagedDocSchema.parse(nextStaged);
      // const new release bytes check: staged size
      assertStagedDocSize(nextStaged);
      // QA topic 更新
      const topicUpdatedAt = Math.max(at, (oldTopic?.updatedAt ?? 0) + 1, prevQa.updatedAt + 1);
      const docUpdatedAt = Math.max(at, prevQa.updatedAt + 1, topicUpdatedAt);
      const bindings = [...(oldTopic?.cardBindings ?? []).map(b => ({ ...b })), ...newBindings]
        .filter((b, idx, arr) => arr.findIndex(x => x.cardId === b.cardId || x.callId === b.callId) === idx)
        .slice(-QA_LIMITS.maxCardBindingsPerTopic);
      const awaitingCards = promotedCards.slice(0, QA_LIMITS.maxAwaitingCardsPerTopic);
      const awaiting = awaitingCards.length > 0
        ? { cardIds: awaitingCards.map(c => c.cardId), expiresAt: awaitingCards.reduce((m, c) => Math.max(m, c.expiresAt), 0) }
        : null;
      const unreadAssistant = assistantTextPresent ? true : (oldTopic?.unreadAssistant ?? false);
      const lastAssistantTurnId = assistantTextPresent ? turnId : (oldTopic?.lastAssistantTurnId ?? null);
      const turnIds = [...(oldTopic?.turnIds ?? []), turnId].filter((id, idx, arr) => arr.indexOf(id) === idx).slice(-QA_LIMITS.maxMetaTurnRefsPerTopic);
      const topEntrySeq = Object.values(work.topics).reduce((max, t2) => Math.max(max, typeof t2.entrySeq === "number" ? t2.entrySeq : t2.seq), typeof work.readUpToSeq === "number" ? work.readUpToSeq : 0);
      const entrySeq = isNew ? topEntrySeq + 1 : (typeof oldTopic!.entrySeq === "number" ? oldTopic!.entrySeq : oldTopic!.seq);
      const newTopic: QaTopic = {
        topicId, seq: isNew ? newTopicSeq : oldTopic!.seq, title: isNew ? resolvedRoute.title : oldTopic!.title,
        entrySeq,
        createdAt: isNew ? at : oldTopic!.createdAt, updatedAt: topicUpdatedAt,
        settledAt: null, revision: (oldTopic?.revision ?? 0) + 1,
        unreadAssistant, awaiting: awaiting ? { cardIds: awaiting.cardIds, expiresAt: Math.max(awaiting.expiresAt, topicUpdatedAt) } : null,
        turnCount: nextRoundSeq, turnIds, lastAssistantTurnId, cardBindings: bindings,
        ...(typeof oldTopic?.consumedUpToRoundSeq === "number" ? { consumedUpToRoundSeq: oldTopic.consumedUpToRoundSeq } : {}),
      };
      const topics = { ...work.topics, [topicId]: newTopic };
      const alertRevision = work.review.alertRevision + 1;
      let nextQa: QaDoc = {
        version: 1, agentId, revision: prevQa.revision + 1, nextSeq: isNew ? newTopicSeq : prevQa.nextSeq,
        archivedAt: null, updatedAt: docUpdatedAt, topics, review: work.review, readUpToSeq: typeof work.readUpToSeq === "number" ? work.readUpToSeq : 0,
      };
      nextQa = enforceQaSize({ ...nextQa, review: deriveReview(nextQa, docUpdatedAt, alertRevision) });
      void existingTopicList;
      // R145-r2 D1：归档只是可回源缓存，必须在 metadata 原子提交成功后写穿；此处绝不先落盘 archive。
      const patch: Record<string, unknown> = qaPersistencePatch(agentId, nextQa, freshDocs.outbox, freshDocs.legacyOutboxKey);
      if (choicesChanged) {
        const validatedChoices = choicesDocSchema.parse(nextChoices);
        patch[CHOICES_METADATA_KEY] = validatedChoices;
      }
      if (stagedChanged && (freshDocs.staged !== null || nextStaged.drafts.length > 0 || nextStaged.marks.length > 0)) {
        patch[QA_STAGED_METADATA_KEY] = nextStaged;
      }
      await t.write(patch);
      return { already: false as const, qa: nextQa, choicesChanged: choicesChanged || resolvedOld.length > 0, promoted: promotedCards.length, commitAt: at };
    });

    if ("ignored" in committed) {
      await discardDraftsForTurn(agentId, turnId, [], false, preMarkPairing.pairedMarkIds);
      try { await archive.markIgnored(agentId, turnId); } catch { /* non fatal */ }
      await clearPendingTurnJournal(agentId, turnId);
      return { status: "ignored", turnId };
    }
    if (committed.already) {
      const alreadyTopic = Object.values(committed.qa.topics).find(t => t.turnIds.includes(turnId) || t.lastAssistantTurnId === turnId);
      if (alreadyTopic) {
        try {
          const alreadyRound: ArchivedRound = { ...archivedContent, producedAt: committed.qa.updatedAt, roundSeq: alreadyTopic.turnCount };
          await archive.appendRound(agentId, alreadyTopic.topicId, alreadyRound, committed.qa.updatedAt, {
            committed: true, topicCreatedAt: alreadyTopic.createdAt,
          });
        } catch (error) { warn("问答原文幂等补写归档失败（将回源 timeline）", error); }
      }
      await clearPendingTurnJournal(agentId, turnId);
      return { status: "done", turnId, qa: committed.qa };
    }
    const committedTopic = Object.values(committed.qa.topics).find(t => t.turnIds.includes(turnId));
    const committedTopicId = committedTopic?.topicId ?? "qa-1";
    // R145-r4：setMetadata 成功是唯一权威真相；事务内权威时间 producedAt + 显式 committed/topicCreatedAt 标记写穿全量归档。
    if (committedTopic) {
      try {
        const committedRound: ArchivedRound = { ...archivedContent, producedAt: committed.commitAt, roundSeq: committedTopic.turnCount };
        await archive.appendRound(agentId, committedTopic.topicId, committedRound, committed.qa.updatedAt, {
          committed: true, topicCreatedAt: committedTopic.createdAt,
        });
      } catch (error) { warn("问答原文归档写入失败（将回源 timeline）", error); }
    }
    try { await archive.markCommitted(agentId, turnId, committedTopicId); } catch { /* non fatal */ }
    await clearPendingTurnJournal(agentId, turnId);
    scheduleExpiry(agentId, committed.qa);
    if (committed.choicesChanged && !disposed) {
      try { options.onCommitted?.(agentId); } catch { /* non fatal */ }
    }
    return { status: "done", turnId, qa: committed.qa };
  };

  /* ------------------------------- scheduling / hooks ------------------------------- */

  const clearRetry = (key: string): void => {
    const timer = retryTimers.get(key);
    if (timer !== undefined) { try { clearTimer(timer); } catch { /* ignore */ } retryTimers.delete(key); }
    retryTimers.delete(key);
    retryStates.delete(key);
  };

  /**
   * R162-r3 REG-3：turn.after(turnId=null) 非完成终态（failed/canceled/cancelled/aborted）专用清理事务。
   * 仅移除 staged.marks 中 turnId===null 的条目与 staged.drafts 中 turnId===null 的未配对草稿并清除 null 重试定时器；
   * 绝不创建/更新 QA 主题、绝不写 committed/ignored 归档、绝不递增 unreadCount 或 alertRevision。
   */
  const clearNullStagedForTerminal = async (agentId: string): Promise<void> => {
    clearRetry(`${agentId}\u0000null`);
    if (disposed) return;
    try {
      await tx.run(agentId, async t => {
        const snap = await refreshAgent(agentId);
        if (!snap) return;
        const { staged } = readDocs(snap.metadata, agentId);
        if (!staged) return;
        const drafts = staged.drafts.filter(d => d.turnId !== null);
        const marks = staged.marks.filter(m => m.turnId !== null);
        if (drafts.length === staged.drafts.length && marks.length === staged.marks.length) return;
        const next: QaStagedDoc = { ...staged, updatedAt: Math.max(now(), staged.updatedAt), drafts, marks };
        qaStagedDocSchema.parse(next);
        await t.write({ [QA_STAGED_METADATA_KEY]: next });
      });
    } catch (error) { warn("清理 null 终态暂存条目失败（非致命）", error); }
  };

  const scheduleRetry = (agentId: string, turnId: string | null, outcomeKind: string, recovery: boolean): void => {
    if (disposed) return;
    const key = `${agentId}\u0000${turnId ?? "null"}`;
    if (retryTimers.has(key)) return;
    const state = retryStates.get(key) ?? { attempt: 0, startedAt: Date.now(), outcome: outcomeKind };
    // R162-r3：有界退避达到 maxRetryWindowMs 或 retryDelays 窗口耗尽时，不再静默丢弃状态任由 staged 滞留；
    // 触发一次 finalAttempt 终次回收（重读 timeline：已补齐正文/卡片则正常提交；确认仍无正文则清理孤儿并 markIgnored）。
    const elapsed = Date.now() - state.startedAt;
    if (elapsed >= maxRetryWindowMs || state.attempt >= retryDelays.length) {
      retryStates.delete(key);
      if (turnId === null) {
        void recoverNullDrafts(agentId).catch(() => {});
      } else {
        void runTurnJob(agentId, turnId, outcomeKind, recovery, { finalAttempt: true }).catch(() => {});
      }
      return;
    }
    const delay = retryDelays[state.attempt]!;
    // 下一次退避会越过 maxRetryWindowMs 时，把定时器截断到窗口截止点并直接以终次回收收口，保证有界。
    const remainingWindow = Math.max(0, maxRetryWindowMs - elapsed);
    const windowDeadline = delay > remainingWindow;
    const waitMs = windowDeadline ? remainingWindow : delay;
    state.attempt += 1;
    retryStates.set(key, state);
    const handle = setTimer(() => {
      retryTimers.delete(key);
      if (disposed) return;
      if (turnId === null) { void recoverNullDrafts(agentId).catch(() => {}); return; }
      if (windowDeadline) {
        void runTurnJob(agentId, turnId, outcomeKind, recovery, { finalAttempt: true }).catch(() => {});
        return;
      }
      void runTurnJob(agentId, turnId, outcomeKind, recovery).catch(() => {});
    }, waitMs);
    retryTimers.set(key, handle);
  };

  const runTurnJob = async (
    agentId: string,
    turnId: string,
    outcomeKind: string,
    recovery: boolean,
    opts: { finalAttempt?: boolean } = {},
  ): Promise<void> => {
    if (disposed) return;
    const key = `${agentId}\u0000${turnId}`;
    const existing = jobs.get(key);
    if (existing) {
      // 与同 turnId 在跑 job 串行：普通调用沿用合并等待；终次回收必须等前一轮落定后再执行自己的确定性回收。
      await existing;
      if (opts.finalAttempt !== true || disposed) return;
    }
    const finalAttempt = opts.finalAttempt === true;
    const job = (async () => {
      try {
        const outcome = outcomeKindOf(outcomeKind);
        const result = await attemptFinalize(agentId, turnId, outcome, { recovery, ...(finalAttempt ? { finalAttempt: true } : {}) });
        if (result.status === "done" || result.status === "discarded" || result.status === "ignored" || result.status === "corrupt") {
          clearRetry(key);
        } else if (result.status === "capacity") {
          // 容量错误：不静默丢弃待处理草稿，留待用户处理后恢复；不刷屏重试
          clearRetry(key);
          warn("问答主题达到容量上限，暂存草稿保留未提交");
          // 保留 staged 但清掉 retry 定时器，由恢复扫描/后续手动处理
        } else if (finalAttempt) {
          // 终次回收仍未确认（如时间线/快照暂不可读）：停止无限退避但保留现场，交由恢复扫描与 TTL 最终收口。
          clearRetry(key);
          warn("问答回合终次回收未确认（保留现场待恢复扫描）");
        } else {
          // not_ready / unknown
          const prior = retryStates.get(key);
          const stillDraft = (await stagedHasDraft(agentId, turnId).catch(() => true));
          if (!stillDraft) { clearRetry(key); return; }
          if (typeof prior === "object" && prior.outcome !== outcomeKind) prior.outcome = outcomeKind;
          scheduleRetry(agentId, turnId, outcomeKind, recovery);
        }
      } catch (error) {
        if (error instanceof QaCodeError && error.code === "CORRUPT") {
          warn("问答提交因 metadata 损坏中止（保留原状）", error);
          return;
        }
        if (error instanceof QaCodeError && error.code === "CAPACITY") {
          clearRetry(key);
          warn("问答主题达到容量上限，暂存草稿保留未提交");
          return;
        }
        if (finalAttempt) {
          clearRetry(key);
          warn("问答回合终次回收失败（保留现场待恢复扫描）", error);
          return;
        }
        warn("问答回合完稿提交失败（将退避重试）", error);
        scheduleRetry(agentId, turnId, outcomeKind, recovery);
      }
    })();
    jobs.set(key, job);
    try { await job; } finally { if (jobs.get(key) === job) jobs.delete(key); }
  };

  const stagedHasDraft = async (agentId: string, turnId: string): Promise<boolean> => {
    const snap = await refreshAgent(agentId);
    if (!snap) return false;
    let docs: Docs;
    try { docs = readDocs(snap.metadata, agentId); } catch { return false; }
    return (docs.staged?.drafts ?? []).some(d => d.turnId === turnId || d.turnId === null)
      || (docs.staged?.marks ?? []).some(m => m.turnId === turnId || m.turnId === null);
  };

  /**
   * R162-r3 跨回合主动收割：扫描 staged.marks 中属于严格更早非空回合的旧暂存项
   * （oldTurnId !== null && oldTurnId !== currentTurnId && oldTurnId !== activeTurnId），
   * 逐个经既有 jobs 串行通道以 finalAttempt:true 收口：旧回合正文已落盘则正常补提交不丢单；仍无正文/失败则立即清零并 markIgnored。
   * 当前回合自身、activeTurn 运行中回合与 null 回合绝不误伤；与同 turnId 在跑 job 串行不冲突。
   */
  const reapSupersededBodylessTurns = async (
    agentId: string,
    currentTurnId: string | null,
    prefetched?: { agent: LiveAgent; metadata: Record<string, unknown> } | null,
  ): Promise<void> => {
    if (disposed) return;
    const snap = prefetched !== undefined ? prefetched : await refreshAgent(agentId);
    if (!snap) return;
    let docs: Docs;
    try { docs = readDocs(snap.metadata, agentId); } catch { return; }
    const stagedMarks = docs.staged?.marks ?? [];
    if (stagedMarks.length === 0) return;
    const activeRaw = snap.agent.activeTurn && typeof snap.agent.activeTurn === "object" ? snap.agent.activeTurn.turnId : undefined;
    const activeTurnId = typeof activeRaw === "string" && activeRaw.length > 0 ? activeRaw : null;
    const oldTurnIds: string[] = [];
    for (const mark of stagedMarks) {
      const oldTurnId = mark.turnId;
      if (oldTurnId === null) continue;
      if (oldTurnId === currentTurnId) continue;
      if (oldTurnId === activeTurnId) continue;
      if (!oldTurnIds.includes(oldTurnId)) oldTurnIds.push(oldTurnId);
    }
    for (const oldTurnId of oldTurnIds) {
      if (disposed) return;
      try {
        await runTurnJob(agentId, oldTurnId, "completed", true, { finalAttempt: true });
      } catch (error) {
        warn("问答旧回合主动收割失败（非致命）", error);
      }
    }
  };

  /* ------------------------------- recovery ------------------------------- */

  const recoverNullDrafts = async (agentId: string): Promise<void> => {
    if (disposed) return;
    const snap = await refreshAgent(agentId);
    if (!snap) return;
    let docs: Docs;
    try { docs = readDocs(snap.metadata, agentId); } catch { return; }
    const nullDrafts = (docs.staged?.drafts ?? []).filter(d => d.turnId === null);
    const nullMarks = (docs.staged?.marks ?? []).filter(m => m.turnId === null);
    if (nullDrafts.length === 0 && nullMarks.length === 0) return;
    const at = now();
    const expiredDrafts = nullDrafts.filter(d => at - d.createdAt >= stagingTtlMs);
    const expiredMarks = nullMarks.filter(m => at - m.createdAt >= stagingTtlMs);
    const cleanupExpired = async (): Promise<void> => {
      if (expiredDrafts.length === 0 && expiredMarks.length === 0) return;
      await discardDraftsForTurn(agentId, null, expiredDrafts.map(d => d.cardId), true, expiredMarks.map(m => m.markId));
      warn("已清理过期的无回合归属暂存草稿");
    };
    const activeTurn = snap.agent.activeTurn && typeof snap.agent.activeTurn === "object" ? snap.agent.activeTurn.turnId : undefined;
    if (typeof activeTurn === "string" && activeTurn.length > 0) {
      // 新回合仍在跑：null 草稿可能属于它，保持等待；到 TTL 仍无归属才清理
      await cleanupExpired();
      return;
    }
    const entries = await listRecentEntries(agentId);
    if (!entries) {
      await cleanupExpired();
      return;
    }
    const byTurn = new Map<string, unknown[]>();
    for (const e of entries) {
      if (!e || typeof e !== "object" || Array.isArray(e)) continue;
      const tid = (e as any).turnId;
      if (typeof tid !== "string" || tid.length === 0) continue;
      const arr = byTurn.get(tid) ?? [];
      arr.push(e);
      byTurn.set(tid, arr);
    }
    const candidates = new Map<string, unknown[]>();
    for (const [tid, list] of byTurn) {
      const turn = extractTurnContext(list, tid);
      const draftPairs = pairDraftsWithCalls(nullDrafts, turn.completedChoiceCalls);
      const markPairs = pairMarksWithCalls(nullMarks, turn.completedQaMarks);
      if (draftPairs.length > 0 || markPairs.length > 0) candidates.set(tid, list);
    }
    if (candidates.size === 1) {
      const [tid, list] = [...candidates.entries()][0]!;
      const outcome = await attemptFinalize(agentId, tid, "completed", { recovery: true, entriesOverride: list });
      if (outcome.status === "done" || outcome.status === "discarded" || outcome.status === "ignored") return;
      await cleanupExpired();
      return;
    }
    if (candidates.size > 1) {
      // 歧义不猜；只按 TTL 清理过期孤儿
      await cleanupExpired();
      return;
    }
    await cleanupExpired();
  };

  const recoverAgent = async (agentId: string): Promise<void> => {
    if (disposed) return;
    const snap = await refreshAgent(agentId);
    if (!snap) return;
    let docs: Docs;
    try { docs = readDocs(snap.metadata, agentId); } catch (error) { warn("问答恢复扫描发现损坏 metadata（保持原状）", error); return; }
    if (docs.outbox?.jobs.some(job => job.status === "queued")) outboxWorker.wake(agentId);
    const drafts = docs.staged?.drafts ?? [];
    const marks = docs.staged?.marks ?? [];
    const activeTurn = snap.agent.activeTurn && typeof snap.agent.activeTurn === "object" ? snap.agent.activeTurn.turnId : undefined;
    const at = now();
    const byTurn = new Map<string, { drafts: typeof drafts; marks: typeof marks }>();
    const nullDrafts: typeof drafts = [];
    const nullMarks: typeof marks = [];
    for (const d of drafts) {
      if (d.turnId === null) { nullDrafts.push(d); continue; }
      const group = byTurn.get(d.turnId) ?? { drafts: [], marks: [] };
      group.drafts.push(d);
      byTurn.set(d.turnId, group);
    }
    for (const mark of marks) {
      if (mark.turnId === null) { nullMarks.push(mark); continue; }
      const group = byTurn.get(mark.turnId) ?? { drafts: [], marks: [] };
      group.marks.push(mark);
      byTurn.set(mark.turnId, group);
    }
    for (const [turnId, group] of byTurn) {
      const turnDrafts = group.drafts;
      const turnMarks = group.marks;
      if (disposed) return;
      // 仍在运行中的同一回合：等待（不抢跑，也不盲删成功卡）
      if (typeof activeTurn === "string" && activeTurn === turnId) continue;
      // 已有 hot tail/归档已提交：幂等清理残留
      const hotCommitted = docs.qa && Object.values(docs.qa.topics).some(t2 => t2.turnIds.includes(turnId));
      let accounted = { committed: false, ignored: false };
      try { accounted = await archive.isTurnAccounted(agentId, turnId); } catch { /* ignore */ }
      if (hotCommitted || accounted.committed || accounted.ignored) {
        await discardDraftsForTurn(agentId, turnId, [], false);
        await clearPendingTurnJournal(agentId, turnId);
        continue;
      }
      // activeTurn 已消失/变新回合/进程重启后 idle：回读 timeline 核对成功 completed 行
      const read = await readTurnEntries(agentId, turnId);
      const expired = [...turnDrafts, ...turnMarks].every(item => at - item.createdAt >= stagingTtlMs);
      if (read.status !== "found") {
        if (expired) {
          await discardDraftsForTurn(agentId, turnId, [], false);
          try { await archive.markIgnored(agentId, turnId); } catch { /* ignore */ }
          await clearPendingTurnJournal(agentId, turnId);
          warn("已清理无法归属/时间线缺失的过期暂存草稿");
        }
        continue;
      }
      const turn = extractTurnContext(read.entries, turnId);
      const draftPairs = pairDraftsWithCalls(turnDrafts, turn.completedChoiceCalls);
      const markPairs = pairMarksWithCalls(turnMarks, turn.completedQaMarks);
      const hasTimelineMarkCall = turn.completedQaMarks.length > 0;
      if (draftPairs.length === 0 && markPairs.length === 0 && !hasTimelineMarkCall) {
        // 调用行 failed/canceled/running 或无任何成功行 → 丢弃占号不亮卡（不盲目晋升）
        await discardDraftsForTurn(agentId, turnId, [], false);
        try { await archive.markIgnored(agentId, turnId); } catch { /* ignore */ }
        await clearPendingTurnJournal(agentId, turnId);
        continue;
      }
      // R162-r3：已超时/已结算的无正文 pending turn 以 finalAttempt:true 终次回收（本次重读的 entries 为准：
      // 正文/卡片已补齐则正常提交；确认仍无正文则清理本 turnId 孤儿 staged marks/drafts、markIgnored 并清 pending journal）。
      const outcome = await attemptFinalize(agentId, turnId, "completed", { recovery: true, entriesOverride: read.entries, finalAttempt: expired });
      if ((outcome.status === "not_ready" || outcome.status === "unknown") && expired) {
        await discardDraftsForTurn(agentId, turnId, [], false);
        try { await archive.markIgnored(agentId, turnId); } catch { /* ignore */ }
        await clearPendingTurnJournal(agentId, turnId);
        warn("已清理超时未完成的暂存草稿");
      }
    }
    if ((nullDrafts.length > 0 || nullMarks.length > 0) && !disposed) await recoverNullDrafts(agentId);
  };

  const listAgents = async (): Promise<Array<{ id: string; metadata: Record<string, unknown> | null }>> => {
    const paseo = paseoRef;
    const agents = paseo?.agents as any;
    if (!agents || typeof agents.list !== "function") return [];
    const out: Array<{ id: string; metadata: Record<string, unknown> | null }> = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 50; page += 1) {
      const listed: any = await agents.list({ filter: { includeArchived: false, includeBackground: true }, page: { limit: 200, ...(cursor !== undefined ? { cursor } : {}) } });
      for (const entry of listed?.entries ?? []) {
        const agent = entry?.agent ?? entry;
        if (typeof agent?.id !== "string" || agent.id.length === 0) continue;
        out.push({ id: agent.id, metadata: agent.metadata && typeof agent.metadata === "object" ? agent.metadata : null });
      }
      if (listed?.pageInfo?.hasMore !== true) break;
      const next = typeof listed.pageInfo.nextCursor === "string" && listed.pageInfo.nextCursor.length > 0 ? listed.pageInfo.nextCursor : null;
      if (next === null || seen.has(next)) break;
      seen.add(next);
      cursor = next;
    }
    return out;
  };

  const recoverAll = async (): Promise<void> => {
    if (disposed) return;
    if (recoveryInFlight) return recoveryInFlight;
    const run = (async () => {
      try {
        const agents = await listAgents();
        const queuedOutboxAgents: string[] = [];
        for (const agent of agents) {
          if (disposed) break;
          try {
            const outbox = await healQaPersisted(agent.id);
            if (outbox?.jobs.some(job => job.status === "queued")) queuedOutboxAgents.push(agent.id);
          } catch { /* corrupt metadata is left untouched; explicit control reads remain fail-closed */ }
          const meta = agent.metadata ?? {};
          const hasStaged = Object.hasOwn(meta, QA_STAGED_METADATA_KEY) && meta[QA_STAGED_METADATA_KEY] !== null && meta[QA_STAGED_METADATA_KEY] !== undefined;
          const hasPendingImages = hasPendingImageSubmissionMetadata(meta, agent.id);
          let hasJournal = false;
          try { hasJournal = (await archive.loadJournal(agent.id)) !== null; } catch { /* ignore */ }
          if (hasPendingImages) {
            await reconcilePendingImageSubmissions(agent.id).catch(error => warn("带图待确认提交恢复对账失败（非致命）", error));
          }
          if (!hasStaged && !hasJournal) continue;
          if (hasStaged) await recoverAgent(agent.id).catch(error => warn("问答恢复扫描失败（非致命）", error));
          if (disposed) break;
          if (hasJournal) await recoverJournalTurns(agent.id).catch(error => warn("问答 journal 恢复失败（非致命）", error));
        }
        if (!disposed && queuedOutboxAgents.length > 0) outboxWorker.recover(queuedOutboxAgents);
      } catch (error) {
        warn("问答恢复扫描枚举会话失败（非致命）", error);
      }
      if (!disposed && recoveryTimer === null && (options.recoverySweepMs ?? 15000) > 0) {
        const sweep = options.recoverySweepMs ?? 15000;
        recoveryTimer = setTimer(() => {
          recoveryTimer = null;
          if (!disposed) void recoverAll().catch(() => {});
        }, Math.min(Math.max(sweep, 1000), MAX_TIMER_MS));
      }
    })();
    recoveryInFlight = run;
    try { await run; } finally { if (recoveryInFlight === run) recoveryInFlight = null; }
  };

  const recoverJournalTurns = async (agentId: string): Promise<void> => {
    const journal = await readJournal(agentId);
    if (!journal || journal.pendingTurns.length === 0) return;
    const snap = await refreshAgent(agentId);
    if (!snap) return;
    const activeTurn = snap.agent.activeTurn && typeof snap.agent.activeTurn === "object" ? snap.agent.activeTurn.turnId : undefined;
    for (const turnId of [...journal.pendingTurns]) {
      if (disposed) return;
      if (activeTurn === turnId) continue;
      const existing = jobs.get(`${agentId}\u0000${turnId}`);
      if (existing) continue;
      // R162-r3：pending turn 已超时（真实时钟或注入时钟越过 maxRetryWindowMs）→ 直接经 finalAttempt:true 终次回收：
      // 正文/卡片已补齐则正常提交；确认仍无正文则清理孤儿 staged marks/drafts、markIgnored 并清 pending journal。
      const journalAge = Math.max(Date.now() - journal.updatedAt, now() - journal.updatedAt);
      const timedOut = Number.isFinite(journalAge) && journalAge > maxRetryWindowMs;
      // 普通回合（可能无卡）：按 timeline 现有正文提交；失败/未知留待有界重试
      let result = await attemptFinalize(agentId, turnId, "completed", { recovery: true, ...(timedOut ? { finalAttempt: true } : {}) });
      if (result.status === "not_ready" || result.status === "unknown") {
        // 超时仍无正文 → 终次回收清孤儿暂存并清 pending，不产生空胶囊、不留容量泄漏
        try {
          const j = await archive.loadJournal(agentId);
          if (j && j.pendingTurns.includes(turnId)) {
            const ageNow = Math.max(Date.now() - j.updatedAt, now() - j.updatedAt);
            if (timedOut || (Number.isFinite(ageNow) && ageNow > maxRetryWindowMs)) {
              if (!timedOut) {
                result = await attemptFinalize(agentId, turnId, "completed", { recovery: true, finalAttempt: true });
              }
              if (result.status === "not_ready" || result.status === "unknown") {
                // 终次重读仍不可用（快照/时间线暂时不可读）：超时后确定性清理本回合孤儿暂存并落定，防 8 枚容量泄漏。
                await discardDraftsForTurn(agentId, turnId, [], false);
                try { await archive.markIgnored(agentId, turnId); } catch { /* non fatal */ }
                await clearPendingTurnJournal(agentId, turnId);
                warn("已终次回收超时且时间线不可读的 pending 回合孤儿暂存");
              }
              const latest = await archive.loadJournal(agentId);
              if (latest && latest.pendingTurns.includes(turnId)) {
                latest.pendingTurns = latest.pendingTurns.filter(id => id !== turnId);
                if (latest.activeTurnId === turnId) latest.activeTurnId = null;
                latest.updatedAt = now();
                await archive.saveJournal(agentId, latest);
              }
            }
          }
        } catch { /* ignore */ }
      }
    }
  };

  /* ------------------------------- hooks ------------------------------- */

  const onTurnBefore = async (event: PluginHookPayload<"agent.turn.before">): Promise<void> => {
    if (disposed) return;
    const agentId = event?.agent?.id;
    if (typeof agentId !== "string" || agentId.length === 0) return;
    if (event.agent.background === true || isChildSessionSignals(event.agent as any)) return;
    const turnId = typeof event.turnId === "string" && qaTurnIdSchema.safeParse(event.turnId).success ? event.turnId : null;
    turnBeforeMemory.set(agentId, turnId);
    // 新回合开始：旧回合的 pending retry 定时器不再无意义等待；保留 staged 供恢复扫描核对
    for (const [key, timer] of [...retryTimers.entries()]) {
      if (!key.startsWith(`${agentId}\u0000`)) continue;
      const oldTurn = key.slice(agentId.length + 1);
      if (oldTurn === "null" || oldTurn === turnId) continue;
      try { clearTimer(timer); } catch { /* ignore */ }
      retryTimers.delete(key);
      retryStates.delete(key);
    }
    // R162-r3：新回合开始即主动收割严格更早的无正文暂存旧回合：旧回合正文已落盘则正常补提交不丢单，
    // 仍无正文/失败则立即清零并 markIgnored，杜绝连续无正文失败回合占满 8 枚导致下一回合 CAPACITY。
    // 普通纯聊天回合零暂存标记时直接跳过，不增加额外只读 RPC（守住 R134 快路径只读预算）。
    const hookMetaRaw = (event.agent as { metadata?: unknown }).metadata;
    let mayHaveSupersededMarks = true;
    if (hookMetaRaw && typeof hookMetaRaw === "object" && !Array.isArray(hookMetaRaw)) {
      const stagedRaw = (hookMetaRaw as Record<string, unknown>)[QA_STAGED_METADATA_KEY];
      if (stagedRaw === undefined || stagedRaw === null) mayHaveSupersededMarks = false;
      else if (typeof stagedRaw === "object" && !Array.isArray(stagedRaw) && Array.isArray((stagedRaw as { marks?: unknown }).marks)) {
        mayHaveSupersededMarks = ((stagedRaw as { marks: unknown[] }).marks.length > 0);
      }
    }
    if (mayHaveSupersededMarks) await reapSupersededBodylessTurns(agentId, turnId);
    await saveJournal(agentId, turnId, { addPendingTurn: turnId });
  };

  const onTurnAfter = async (event: PluginHookPayload<"agent.turn.after">): Promise<void> => {
    if (disposed) return;
    const agentId = event?.agent?.id;
    if (typeof agentId !== "string" || agentId.length === 0) return;
    if (event.agent.background === true || isChildSessionSignals(event.agent as any)) return;
    const outcomeKind = outcomeKindOf(event.outcome);
    const turnId = typeof event.turnId === "string" && qaTurnIdSchema.safeParse(event.turnId).success ? event.turnId : null;
    if (turnId === null) {
      if (outcomeKind !== "completed") {
        // R162-r3 REG-3 / E1-NULL-NON-COMPLETED：failed/canceled/cancelled/aborted 的 null 终态严禁调用 recoverNullDrafts，
        // 只做 null 暂存清理事务：零 QA 主题、零 committed 归档、零 unread/alertRevision 递增。
        await clearNullStagedForTerminal(agentId);
        return;
      }
      const snap = await refreshAgent(agentId);
      if (!snap) return;
      let docs: Docs;
      try { docs = readDocs(snap.metadata, agentId); } catch { return; }
      // R162-r2 S1：turnId=null 时与 null drafts 对齐检查 null marks，只有 null marks 也必须进入 recoverNullDrafts。
      // R162-r3：仅 completed 且确实存在 null drafts/marks 才进入恢复；recoverNullDrafts 只配对 completed 工具行，孤儿 null 不会假提交。
      const hasNull = (docs.staged?.drafts ?? []).some(d => d.turnId === null)
        || (docs.staged?.marks ?? []).some(m => m.turnId === null);
      if (!hasNull) return;
      await recoverNullDrafts(agentId);
      return;
    }
    // 钩子内只做一次即时尝试（快速完成/快速失败后由后台定时器退避）
    await runTurnJob(agentId, turnId, outcomeKind, false);
  };

  const archiveAfter = async (event: PluginHookPayload<"agent.archive.after">): Promise<void> => {
    if (disposed) return;
    const agentId = event?.agent?.id;
    if (typeof agentId !== "string" || agentId.length === 0) return;
    try {
      clearRetryForAgent(agentId);
      scheduleExpiry(agentId, undefined);
      turnBeforeMemory.delete(agentId);
      await tx.run(agentId, async t => {
        const snap = await refreshAgent(agentId);
        if (!snap) return;
        let docs: Docs;
        try { docs = readDocs(snap.metadata, agentId); } catch (error) { warn("问答归档时 metadata 损坏（保持原状）", error); return; }
        const patch: Record<string, unknown> = {};
        const at = now();
        if (docs.qa && docs.qa.archivedAt === null) {
          // R145-r2 D2：归档前统一按归档后新 updatedAt 归一化（清理其间到期的 awaiting、重算 review/settled/revision）。
          const targetUpdatedAt = Math.max(at, docs.qa.updatedAt + 1);
          const normalized = normalizeForNow(docs.qa, targetUpdatedAt);
          const base = normalized.doc;
          const nextQa: QaDoc = { ...base, archivedAt: at, revision: base.revision + 1, updatedAt: Math.max(targetUpdatedAt, base.updatedAt) };
          nextQa.review = deriveReview(nextQa, nextQa.updatedAt, base.review.alertRevision);
          Object.assign(patch, qaPersistencePatch(agentId, validateWorkingQaDoc(nextQa), docs.outbox, docs.legacyOutboxKey));
        }
        if (docs.staged && (docs.staged.drafts.length > 0 || docs.staged.marks.length > 0)) {
          const nextStaged: QaStagedDoc = {
            ...docs.staged, updatedAt: Math.max(at, docs.staged.updatedAt), drafts: [], marks: [],
          };
          patch[QA_STAGED_METADATA_KEY] = qaStagedDocSchema.parse(nextStaged);
        }
        if (Object.keys(patch).length > 0) await t.write(patch);
      });
    } catch (error) { warn("问答归档处置失败（非致命）", error); }
  };

  const clearRetryForAgent = (agentId: string): void => {
    for (const [key, timer] of [...retryTimers.entries()]) {
      if (!key.startsWith(`${agentId}\u0000`)) continue;
      try { clearTimer(timer); } catch { /* ignore */ }
      retryTimers.delete(key);
      retryStates.delete(key);
    }
  };

  /* ------------------------------- RPC: control ------------------------------- */

  /**
   * R145-r3 D1/D7：解析权威可见归档轮次——已成功提交的全量历史完整保留，绝不按 metadata 热尾 topic.turnIds 裁剪。
   * topic.turnIds 只用于回源/补齐尚未落盘的最近回合；get_topic/refresh/imageRead 共用同一路径，保证历史与图片始终可读。
   */
  const resolveEffectiveTopic = async (
    agentId: string,
    topic: QaTopic,
    opts: { writeThrough?: boolean } = {},
  ): Promise<{ effectiveTopic: ArchivedTopic | null; allowedCount: number; initialAllowedCount: number; backfilled: number; unavailable: number }> => {
    const writeThrough = opts.writeThrough !== false;
    const tailTurnIds = [...topic.turnIds];
    const ordinalFromTail = (turnId: string): number | undefined => {
      // turnIds is the chronological hot tail (last <=8 admitted rounds); recover its 1-based round ordinal.
      let idx = -1;
      for (let i = tailTurnIds.length - 1; i >= 0; i -= 1) if (tailTurnIds[i] === turnId) { idx = i; break; }
      if (idx < 0) return undefined;
      return Math.min(topic.turnCount, Math.max(1, topic.turnCount - (tailTurnIds.length - 1 - idx)));
    };
    let archivedTopic: ArchivedTopic | null = null;
    try { archivedTopic = await archive.loadTopic(agentId, topic.topicId); } catch { archivedTopic = null; }
    const archivedRawRounds = archivedTopic?.rounds ?? [];
    // R145-r4：严格白名单——仅认可显式 committed===true 且绑定当前主题代数 topicCreatedAt===topic.createdAt 的归档轮次；
    // 旧 r1 无标记幽灵残片（无论 producedAt 多晚）与同号旧主题代际遗留 100% 隔离，绝不使用时间戳比较。
    const archivedRounds = archivedRawRounds.filter(r => isCommittedArchiveRound(r, topic.createdAt));
    const initialAllowedCount = archivedRounds.length;
    const effectiveRounds: ArchivedRound[] = archivedRounds.map((r, index) => {
      const explicit = typeof r.roundSeq === "number" && Number.isInteger(r.roundSeq) && r.roundSeq >= 1
        ? Math.min(topic.turnCount, r.roundSeq) : undefined;
      const ordinal = explicit ?? ordinalFromTail(r.turnId) ?? Math.min(topic.turnCount, index + 1);
      return { ...r, roundSeq: Math.max(1, ordinal) };
    });
    const seen = new Set(effectiveRounds.map(r => r.turnId));
    let backfilled = 0;
    let unavailable = 0;
    for (let tailIndex = 0; tailIndex < tailTurnIds.length; tailIndex += 1) {
      const turnId = tailTurnIds[tailIndex]!;
      if (seen.has(turnId)) continue;
      const read = await readTurnEntries(agentId, turnId);
      if (read.status !== "found") { unavailable += 1; continue; }
      const turn = extractTurnContext(read.entries, turnId);
      const roundSeq = Math.min(topic.turnCount, Math.max(1, topic.turnCount - (tailTurnIds.length - 1 - tailIndex)));
      const round: ArchivedRound = { turnId, producedAt: topic.updatedAt, roundSeq, user: turn.user, assistant: turn.assistant, hasRealUser: turn.hasRealUser };
      const idx = effectiveRounds.findIndex(r => r.turnId === turnId);
      if (idx >= 0) effectiveRounds[idx] = round; else effectiveRounds.push(round);
      seen.add(turnId);
      backfilled += 1;
      if (writeThrough) {
        try { await archive.appendRound(agentId, topic.topicId, round, topic.updatedAt, { committed: true, topicCreatedAt: topic.createdAt }); } catch (error) { warn("问答原文回源归档失败（非致命）", error); }
      }
    }
    if (writeThrough && archivedTopic && archivedRawRounds.some(r => !isCommittedArchiveRound(r, topic.createdAt)) && effectiveRounds.length > 0) {
      // 读时顺带净化存储中的旧代际/无标记残片（保留全部当前代际已提交轮次）。
      try { await archive.appendRound(agentId, topic.topicId, { ...effectiveRounds[0]! }, topic.updatedAt, { committed: true, topicCreatedAt: topic.createdAt }); } catch (error) { warn("问答归档旧代际残片隔离失败（非致命）", error); }
    }
    if (effectiveRounds.length === 0) return { effectiveTopic: null, allowedCount: tailTurnIds.length, initialAllowedCount, backfilled, unavailable };
    const orderedTurnIds = [...new Set(effectiveRounds.map(r => r.turnId))];
    const effectiveTopic: ArchivedTopic = {
      version: 1, agentId, topicId: topic.topicId, allTurnIds: orderedTurnIds, rounds: effectiveRounds, updatedAt: topic.updatedAt,
    };
    return { effectiveTopic, allowedCount: orderedTurnIds.length, initialAllowedCount, backfilled, unavailable };
  };

  const getTopic = async (agentId: string, topicId: string, cursorRaw: string | undefined, context: PluginHandlerContext): Promise<QaControlOutput> => {
    const snap = await refreshAgent(agentId);
    if (!snap) return { ok: false, code: "NOT_FOUND", error: "会话不存在或无法核验" };
    let docs: Docs;
    try { docs = readDocs(snap.metadata, agentId); } catch { return { ok: false, code: "UNAVAILABLE", error: "问答数据暂不可用" }; }
    if (docs.dirty || docs.legacyOutboxKey) await healQaPersisted(agentId);
    const qa = docs.qa;
    if (!qa || !Object.hasOwn(qa.topics, topicId)) return { ok: false, code: "NOT_FOUND", error: "问答事项不存在" };
    const topic = qa.topics[topicId]!;
    const resolved = await resolveEffectiveTopic(agentId, topic, { writeThrough: true });
    const { effectiveTopic, backfilled, unavailable, initialAllowedCount } = resolved;
    if (!effectiveTopic) {
      return {
        ok: true, action: "get_topic", topicMeta: metaOf(topic), rounds: [], nextCursor: null,
        source: "timeline", contextComplete: false,
      };
    }
    const cards = docs.choices?.cards;
    // R184 round-level consumption boundary: strictly hide rounds at/below the persisted watermark.
    const consumedUpTo = typeof topic.consumedUpToRoundSeq === "number" ? topic.consumedUpToRoundSeq : 0;
    const visibleRounds = effectiveTopic.rounds.filter(round => (round.roundSeq ?? 0) > consumedUpTo);
    if (visibleRounds.length === 0) {
      const source = backfilled > 0 ? (initialAllowedCount > 0 ? "mixed" as const : "timeline" as const) : "archive" as const;
      return {
        ok: true, action: "get_topic", topicMeta: metaOf(topic), rounds: [], nextCursor: null,
        source, contextComplete: unavailable === 0,
      };
    }
    const visibleTopic: ArchivedTopic = {
      ...effectiveTopic,
      allTurnIds: visibleRounds.map(round => round.turnId),
      rounds: visibleRounds,
    };
    const rendered = renderArchivedTopic(visibleTopic, cards);
    const start = cursorRaw !== undefined ? Number(cursorRaw) : 0;
    if (!Number.isInteger(start) || start < 0 || start > rendered.rounds.length) {
      return { ok: false, code: "INVALID_ARGUMENT", error: "分页游标无效" };
    }
    const page: QaRenderedRound[] = [];
    let bytes = 0;
    let index = start;
    while (index < rendered.rounds.length) {
      const round = rendered.rounds[index]!;
      const size = JSON.stringify(round).length;
      if (page.length > 0 && bytes + size > pageBudgetBytes) break;
      page.push(round);
      bytes += size;
      index += 1;
    }
    const nextCursor = index < rendered.rounds.length ? String(index) : null;
    const contextComplete = unavailable === 0 && rendered.rounds.length >= visibleRounds.length;
    const source = backfilled > 0 ? (initialAllowedCount > 0 ? "mixed" as const : "timeline" as const) : "archive" as const;
    void context;
    return { ok: true, action: "get_topic", topicMeta: metaOf(topic), rounds: page, nextCursor, source, contextComplete };
  };

  const refreshTopic = async (agentId: string, topicId: string): Promise<QaControlOutput> => {
    const snap = await refreshAgent(agentId);
    if (!snap) return { ok: false, code: "NOT_FOUND", error: "会话不存在" };
    let docs: Docs;
    try { docs = readDocs(snap.metadata, agentId); } catch { return { ok: false, code: "UNAVAILABLE", error: "问答数据暂不可用" }; }
    if (docs.dirty || docs.legacyOutboxKey) await healQaPersisted(agentId);
    const topic = docs.qa?.topics[topicId];
    if (!topic) return { ok: false, code: "NOT_FOUND", error: "问答事项不存在" };
    let archivedTopic: ArchivedTopic | null = null;
    try { archivedTopic = await archive.loadTopic(agentId, topicId); } catch { /* ignore */ }
    // R145-r4：刷新仅处理当前主题代际已提交归档轮次 + 元数据热尾；旧代际/无标记残片被严格白名单隔离。
    const validArchivedRounds = (archivedTopic?.rounds ?? []).filter(r => isCommittedArchiveRound(r, topic.createdAt));
    const ids = new Set<string>([
      ...validArchivedRounds.map(r => r.turnId),
      ...topic.turnIds,
    ]);
    let refreshed = 0;
    let missing = 0;
    for (const turnId of ids) {
      const read = await readTurnEntries(agentId, turnId);
      if (read.status !== "found") { missing += 1; continue; }
      const turn = extractTurnContext(read.entries, turnId);
      const existingRound = validArchivedRounds.find(r => r.turnId === turnId);
      const tailIndex = [...topic.turnIds].lastIndexOf(turnId);
      const roundSeq = typeof existingRound?.roundSeq === "number"
        ? Math.min(topic.turnCount, Math.max(1, existingRound.roundSeq))
        : tailIndex >= 0
          ? Math.min(topic.turnCount, Math.max(1, topic.turnCount - (topic.turnIds.length - 1 - tailIndex)))
          : Math.min(topic.turnCount, Math.max(1, validArchivedRounds.findIndex(r => r.turnId === turnId) + 1));
      try {
        await archive.appendRound(agentId, topicId, { turnId, producedAt: topic.updatedAt, roundSeq, user: turn.user, assistant: turn.assistant, hasRealUser: turn.hasRealUser }, topic.updatedAt, { committed: true, topicCreatedAt: topic.createdAt });
        refreshed += 1;
      } catch { missing += 1; }
    }
    return { ok: true, action: "refresh_topic", refreshed, contextComplete: missing === 0 };
  };

  const markRead = async (agentId: string, topicId: string, expectedRevision: number): Promise<QaControlOutput> => {
    const result = await tx.run(agentId, async t => {
      const snap = await refreshAgent(agentId);
      if (!snap) throw new QaCodeError("NOT_FOUND", "会话不存在");
      const docs = readDocs(snap.metadata, agentId);
      const { qa: stored } = docs;
      if (!stored || !Object.hasOwn(stored.topics, topicId)) throw new QaCodeError("NOT_FOUND", "问答事项不存在");
      if (stored.archivedAt !== null) throw new QaCodeError("ARCHIVED", "会话问答已归档");
      const storedTopic = stored.topics[topicId]!;
      if (expectedRevision !== storedTopic.revision) {
        return { kind: "stale" as const, currentMeta: metaOf(storedTopic) };
      }
      const at = now();
      const normalized = normalizeForNow(stored, at);
      const work = normalized.doc;
      let target = work.topics[topicId]!;
      if (target.awaiting !== null && target.awaiting.expiresAt > at) {
        throw new QaCodeError("PENDING_CHOICE", "该事项仍待选择，请先提交选择或暂不处理", metaOf(target));
      }
      if (!target.unreadAssistant) {
        if (normalized.changed || docs.dirty || docs.legacyOutboxKey) {
          await t.write(qaPersistencePatch(agentId, work, docs.outbox, docs.legacyOutboxKey));
          return { kind: "ok" as const, doc: work, topicRevision: target.revision };
        }
        return { kind: "ok" as const, doc: work, topicRevision: target.revision };
      }
      const consumedUpToRoundSeq = Math.max(target.consumedUpToRoundSeq ?? 0, target.turnCount);
      target = {
        ...target, unreadAssistant: false, settledAt: at, revision: target.revision + 1,
        ...(consumedUpToRoundSeq > 0 ? { consumedUpToRoundSeq } : {}),
      };
      const updated = Math.max(at, work.updatedAt + 1, target.updatedAt + 1);
      target.updatedAt = updated;
      const topics = { ...work.topics, [topicId]: target };
      // R174 r3 audit #9: per-entry unread is authoritative for consumption; the scalar cursor only advances
      // through the contiguous already-read prefix (TCP cumulative ACK) and never skips an earlier unread entry.
      let next: QaDoc = { ...work, topics, revision: work.revision + 1, updatedAt: Math.max(updated, work.updatedAt + 1) };
      next.readUpToSeq = nextQaReadUpToSeqPrefix(next);
      next.review = deriveReview(next, next.updatedAt, work.review.alertRevision);
      next = evictProcessed(next, at);
      next.review = deriveReview(next, next.updatedAt, work.review.alertRevision);
      assertQaDocSize(next);
      const validated = validateWorkingQaDoc(next);
      await t.write(qaPersistencePatch(agentId, validated, docs.outbox, docs.legacyOutboxKey));
      return { kind: "ok" as const, doc: validated, topicRevision: validated.topics[topicId]!.revision };
    });
    if (result.kind === "stale") return { ok: false, code: "STALE_REVISION", error: "事项已被更新，请刷新后重试", currentMeta: result.currentMeta };
    scheduleExpiry(agentId, result.doc);
    const at = now();
    const effective = effectiveReviewOfDoc(result.doc, at);
    const nextTopicId = pickNextActionable(result.doc, at);
    return {
      ok: true, action: "mark_read", topicRevision: result.topicRevision, remainingActionable: effective.actionableCount,
      ...(nextTopicId !== null ? { nextTopicId } : {}),
    };
  };

  /**
   * R184 r2 M2: the single atomic QA stage-one augmentation for every explicit single-card submission — both the QA
   * control `submit_choice` and direct timeline ChoiceCard / legacy `choices.submit`. It clears/retains awaiting from
   * the actual recorded ChoicesDoc and advances the private round watermark via the one shared pure helper
   * `advanceQaConsumedWatermarkForExplicitCards` (same-round pending siblings cap; unknown legacy bindings fail closed).
   * Returns the frozen-public + private-state persistence patch for ChoiceService to write atomically with ChoicesDoc.
   */
  const augmentSingleChoiceSubmitStageOne = async (
    agentId: string,
    recordedDoc: ChoicesDoc,
    _card: StoredChoiceCard,
    _submission: ChoiceSubmission,
    at: number,
    opts: { topicId?: string; expectedRevision?: number; strictQaBound?: boolean } = {},
  ): Promise<{ patch: Record<string, unknown>; topicRevision: number; topicId: string } | undefined> => {
    const fresh = await refreshAgent(agentId);
    if (!fresh) {
      if (opts.strictQaBound) throw new QaCodeError("NOT_FOUND", "会话不存在");
      return undefined;
    }
    const freshDocs = readDocs(fresh.metadata, agentId);
    const qa = freshDocs.qa;
    if (!qa) {
      if (opts.strictQaBound) throw new QaCodeError("NOT_FOUND", "问答事项不存在");
      return undefined;
    }
    if (qa.archivedAt !== null) {
      if (opts.strictQaBound) throw new QaCodeError("ARCHIVED", "会话问答已归档");
      return undefined;
    }
    let topicId = opts.topicId;
    if (topicId === undefined) {
      const boundTopic = Object.values(qa.topics).find(topic => topic.awaiting?.cardIds.includes(_card.cardId)
        || topic.cardBindings.some(binding => binding.cardId === _card.cardId));
      if (!boundTopic) return undefined;
      topicId = boundTopic.topicId;
    }
    const storedTopic = qa.topics[topicId];
    if (!storedTopic) {
      if (opts.strictQaBound) throw new QaCodeError("NOT_FOUND", "问答事项不存在");
      return undefined;
    }
    if (opts.expectedRevision !== undefined && opts.expectedRevision !== storedTopic.revision) {
      throw new QaCodeError("STALE_REVISION", "事项已被更新，请刷新后重试", metaOf(storedTopic));
    }
    const normalized = normalizeForNow(qa, at);
    const work = normalized.doc;
    let topic = work.topics[topicId]!;
    const bound = (topic.awaiting?.cardIds.includes(_card.cardId) ?? false)
      || topic.cardBindings.some(binding => binding.cardId === _card.cardId);
    if (!bound) {
      if (opts.strictQaBound) throw new QaCodeError("NOT_FOUND", "待选卡片不属于该事项");
      return undefined;
    }
    const remaining = (topic.awaiting?.cardIds ?? []).filter(id => id !== _card.cardId).filter(id => {
      const candidate = recordedDoc.cards[id];
      if (!candidate) return false;
      const state = deriveChoiceCardView(candidate, at, recordedDoc.archivedAt !== null).state;
      return (state === "awaiting" || state === "send_failed") && candidate.expiresAt > at;
    });
    let expiresAt = 0;
    for (const id of remaining) {
      const candidate = recordedDoc.cards[id];
      if (candidate && candidate.expiresAt > expiresAt) expiresAt = candidate.expiresAt;
    }
    const updated = Math.max(at, work.updatedAt + 1, topic.updatedAt + 1);
    const watermark = advanceQaConsumedWatermarkForExplicitCards(topic, [_card.cardId], remaining);
    topic = {
      ...topic,
      awaiting: remaining.length > 0 ? { cardIds: remaining, expiresAt: Math.max(expiresAt, updated + 1) } : null,
      unreadAssistant: false,
      settledAt: remaining.length > 0 ? null : at,
      revision: topic.revision + 1,
      updatedAt: updated,
      ...(watermark > 0 ? { consumedUpToRoundSeq: watermark } : {}),
    };
    const topics = { ...work.topics, [topicId]: topic };
    let next: QaDoc = { ...work, topics, revision: work.revision + 1, updatedAt: Math.max(updated, work.updatedAt + 1) };
    next.readUpToSeq = nextQaReadUpToSeqPrefix(next);
    next.review = deriveReview(next, next.updatedAt, work.review.alertRevision);
    next = evictProcessed(next, at);
    next.review = deriveReview(next, next.updatedAt, work.review.alertRevision);
    assertQaDocSize(next);
    const validated = validateWorkingQaDoc(next);
    return {
      patch: qaPersistencePatch(agentId, validated, freshDocs.outbox, freshDocs.legacyOutboxKey),
      topicRevision: validated.topics[topicId]!.revision,
      topicId,
    };
  };

  const submitChoice = async (agentId: string, input: Extract<QaControlInput, { action: "submit_choice" }>): Promise<QaControlOutput> => {
    const submitFn = options.submitChoiceCard;
    if (!submitFn) return { ok: false, code: "UNAVAILABLE", error: "确认卡片服务尚未就绪" };
    // 预检（早失败友好错误；真正 CAS 在阶段一原子钩子内再次校验）
    const pre = await refreshAgent(agentId);
    if (!pre) return { ok: false, code: "NOT_FOUND", error: "会话不存在" };
    let preDocs: Docs;
    try { preDocs = readDocs(pre.metadata, agentId); } catch { return { ok: false, code: "UNAVAILABLE", error: "问答数据暂不可用" }; }
    const preTopic = preDocs.qa?.topics[input.topicId];
    if (!preDocs.qa || !preTopic) return { ok: false, code: "NOT_FOUND", error: "问答事项不存在" };
    if (preDocs.qa.archivedAt !== null) return { ok: false, code: "ARCHIVED", error: "会话问答已归档" };
    if (input.expectedRevision !== undefined && input.expectedRevision !== preTopic.revision) {
      return { ok: false, code: "STALE_REVISION", error: "事项已被更新，请刷新后重试", currentMeta: metaOf(preTopic) };
    }
    if (!(preTopic.awaiting?.cardIds.includes(input.cardId) ?? false)) {
      // 可能刚发送失败被 reconcile 回加前到达：尝试一次 reconcile 后重读
      await reconcileChoices(agentId);
      const again = await refreshAgent(agentId);
      let againDocs: Docs | null = null;
      try { againDocs = again ? readDocs(again.metadata, agentId) : null; } catch { againDocs = null; }
      const againTopic = againDocs?.qa?.topics[input.topicId];
      if (!againTopic || !(againTopic.awaiting?.cardIds.includes(input.cardId) ?? false)) {
        // 已提交过的同卡重复提交：交由 ChoiceService 首写获胜幂等返回已送达视图，不重复发送
        const existingCard = againDocs?.choices?.cards[input.cardId];
        const boundToTopic = (againTopic ?? preTopic).cardBindings.some(b => b.cardId === input.cardId);
        if (!(existingCard && existingCard.submission !== null && boundToTopic)) {
          return { ok: false, code: "NOT_FOUND", error: "待选卡片不存在或不属于该事项" };
        }
      }
    }
    const expectedRevision = input.expectedRevision;
    let committedTopicRevision: number | undefined;
    let resolveStage!: (value: ChoiceCardView) => void;
    const stageSignal = new Promise<ChoiceCardView>(resolve => { resolveStage = resolve; });
    let stageSignalled = false;
    const hooks: ChoiceSubmitStageHooks = {
      augmentStageOne: async (recordedDoc, card, submission, _choiceNow) => {
        const at = now();
        const augmented = await augmentSingleChoiceSubmitStageOne(agentId, recordedDoc, card, submission, at, {
          topicId: input.topicId, ...(expectedRevision !== undefined ? { expectedRevision } : {}), strictQaBound: true,
        });
        if (!augmented) throw new QaCodeError("NOT_FOUND", "问答事项不存在");
        committedTopicRevision = augmented.topicRevision;
        return augmented.patch;
      },
      onStageOne: (pendingView) => {
        if (!stageSignalled) { stageSignalled = true; resolveStage(pendingView); }
      },
    };
    let submitPromise: Promise<ChoiceCardView>;
    try {
      submitPromise = submitFn(agentId, input.cardId, input.actionId, input.selectedIds, input.note, hooks);
    } catch (error) {
      return mapSubmitError(error, agentId, input.topicId);
    }
    void submitPromise.catch(() => {});
    const winner = await Promise.race([
      submitPromise.then(view => ({ kind: "done" as const, view }), error => ({ kind: "error" as const, error })),
      stageSignal.then(view => ({ kind: "accepted" as const, view })),
    ]);
    if (winner.kind === "error") {
      return mapSubmitError(winner.error, agentId, input.topicId);
    }
    const fresh = await refreshAgent(agentId);
    let doc: QaDoc | null = null;
    if (fresh) { try { doc = readDocs(fresh.metadata, agentId).qa; } catch { doc = null; } }
    const at = now();
    const topicRevision = committedTopicRevision ?? doc?.topics[input.topicId]?.revision ?? preTopic.revision + 1;
    if (doc) scheduleExpiry(agentId, doc);
    const effective = doc ? effectiveReviewOfDoc(doc, at) : { actionableCount: 0 } as EffectiveReview;
    const nextTopicId = doc ? pickNextActionable(doc, at) : null;
    return {
      ok: true, action: "submit_choice", topicRevision, remainingActionable: effective.actionableCount,
      ...(nextTopicId !== null ? { nextTopicId } : {}), delivery: "pending",
    };
  };

  const mapSubmitError = (error: unknown, agentId: string, topicId: string): QaControlOutput => {
    if (error instanceof QaCodeError) {
      return { ok: false, code: error.code, error: sanitizeText(error.message), ...(error.currentMeta ? { currentMeta: error.currentMeta } : {}) };
    }
    const rec = error && typeof error === "object" ? error as Record<string, unknown> : null;
    const code = rec?.code;
    if (code === "STALE_REVISION" || String((error as Error)?.message ?? "").includes("STALE_REVISION")) {
      return { ok: false, code: "STALE_REVISION", error: "事项已被更新，请刷新后重试" };
    }
    void agentId; void topicId;
    return { ok: false, code: "INVALID_ARGUMENT", error: sanitizeText(error) };
  };

  /**
   * R174 r2 + R184: apply one atomic batch to QA state and return exact topic snapshots for the durable outbox.
   *  - submitted card ids are removed ONLY from topics whose effective awaiting contains them; sibling pending cards,
   *    including cards in the same topic, stay pending; a topic settles only when no pending card remains;
   *  - each explicitly consumed topic advances its monotonic round watermark to the completed latest round, never
   *    past an unsubmitted awaiting sibling's round;
   *  - consumeUnreadUpToSeq is only an upper bound: every visible pure-Q&A entry (awaiting === null) up to it
   *    flips its OWN unreadAssistant bit to false and advances its round watermark; it NEVER clears a pending topic;
   *  - readUpToSeq is recomputed by TCP cumulative ACK over the contiguous already-read pure prefix.
   */
  const applyBatchQaState = (
    stored: QaDoc,
    submittedIds: ReadonlySet<string>,
    choicesDoc: ChoicesDoc | null,
    cursor: number | undefined,
    at: number,
  ): { doc: QaDoc; changed: boolean; topicRevision: number; effects: QaOutboxTopicEffect[] } => {
    const normalized = normalizeForNow(stored, at);
    const work = normalized.doc;
    const submittedTopicIds = new Set<string>();
    if (submittedIds.size > 0) {
      for (const topic of Object.values(work.topics)) {
        if (topic.awaiting && topic.awaiting.cardIds.some(id => submittedIds.has(id))) submittedTopicIds.add(topic.topicId);
      }
    }
    const topics: Record<string, QaTopic> = { ...work.topics };
    const effects: QaOutboxTopicEffect[] = [];
    let anyTopicChanged = false;
    let maxUpdated = work.updatedAt;
    for (const [topicId, original] of Object.entries(work.topics)) {
      let topic = original;
      const previousWatermark = original.consumedUpToRoundSeq ?? 0;
      const previousUnreadAssistant = original.unreadAssistant === true;
      const previousSettledAt = original.settledAt;
      const previousAwaitingCardIds = [...(original.awaiting?.cardIds ?? [])];
      let submittedHere: string[] = [];
      let appliedWatermark = previousWatermark;
      let topicChanged = false;
      if (submittedTopicIds.has(topicId)) {
        submittedHere = (original.awaiting?.cardIds ?? []).filter(id => submittedIds.has(id));
        const remaining = (original.awaiting?.cardIds ?? []).filter(id => !submittedIds.has(id)).filter(id => {
          const card = choicesDoc?.cards[id];
          if (!card) return false;
          const state = deriveChoiceCardView(card, at, choicesDoc?.archivedAt !== null).state;
          return (state === "awaiting" || state === "send_failed") && card.expiresAt > at;
        });
        let expiresAt = 0;
        for (const id of remaining) {
          const card = choicesDoc?.cards[id];
          if (card && card.expiresAt > expiresAt) expiresAt = card.expiresAt;
        }
        const updated = Math.max(at, work.updatedAt + 1, original.updatedAt + 1);
        appliedWatermark = advanceQaConsumedWatermarkForExplicitCards(original, submittedHere, remaining);
        topic = {
          ...original,
          awaiting: remaining.length > 0 ? { cardIds: remaining, expiresAt: Math.max(expiresAt, updated + 1) } : null,
          unreadAssistant: false,
          settledAt: remaining.length > 0 ? null : at,
          revision: original.revision + 1,
          updatedAt: updated,
          ...(appliedWatermark > 0 ? { consumedUpToRoundSeq: appliedWatermark } : {}),
        };
        topicChanged = true;
      } else if (cursor !== undefined && qaEntrySeqOf(original) <= cursor && original.awaiting === null && original.unreadAssistant) {
        const updated = Math.max(at, work.updatedAt + 1, original.updatedAt + 1);
        appliedWatermark = Math.max(previousWatermark, original.turnCount);
        topic = {
          ...original, unreadAssistant: false, settledAt: original.settledAt ?? at, revision: original.revision + 1, updatedAt: updated,
          ...(appliedWatermark > 0 ? { consumedUpToRoundSeq: appliedWatermark } : {}),
        };
        topicChanged = true;
      }
      if (topicChanged) {
        topics[topicId] = topic;
        anyTopicChanged = true;
        maxUpdated = Math.max(maxUpdated, topic.updatedAt);
        effects.push({
          topicId, previousWatermark, appliedWatermark, previousUnreadAssistant, previousSettledAt,
          previousAwaitingCardIds, submittedCardIds: submittedHere, turnCountAfter: topic.turnCount,
        });
      }
    }
    const previousCursor = qaReadUpToSeq(work);
    const nextCursor = nextQaReadUpToSeqPrefix({ topics, readUpToSeq: previousCursor });
    const cursorChanged = nextCursor !== previousCursor;
    if (!anyTopicChanged && !cursorChanged) {
      return { doc: normalized.changed ? work : stored, changed: normalized.changed, topicRevision: Math.max(1, ...Object.values(work.topics).map(t => t.revision)), effects };
    }
    const updatedAt = Math.max(maxUpdated, work.updatedAt + 1);
    let next: QaDoc = {
      ...work,
      topics,
      readUpToSeq: nextCursor,
      revision: work.revision + 1,
      updatedAt,
      review: work.review,
    };
    next.review = deriveReview(next, next.updatedAt, work.review.alertRevision);
    next = evictProcessed(next, at);
    next.review = deriveReview(next, next.updatedAt, work.review.alertRevision);
    assertQaDocSize(next);
    const validated = validateWorkingQaDoc(next);
    return { doc: validated, changed: true, topicRevision: Math.max(1, ...Object.values(validated.topics).map(t => t.revision)), effects };
  };

  /**
   * R174 r3 regression #1: choose the deterministic follow-up routing topic for a submit_batch that carries
   * bottom/supplement text (including annotations). Prefer an unread pure entry; otherwise a topic fully
   * completed by this batch; if none exists use a fresh non-existing qa-N so a new topic is opened without
   * touching any still-pending sibling cards.
   */
  const resolveFocusFollowTopicId = async (agentId: string, submittedCardIds: readonly string[], at: number): Promise<string | undefined> => {
    try {
      const snap = await refreshAgent(agentId);
      if (!snap) return undefined;
      const { qa } = readDocs(snap.metadata, agentId);
      if (!qa || qa.archivedAt !== null) return undefined;
      const work = normalizeForNow(qa, at).doc;
      const submitted = new Set(submittedCardIds);
      const entries = projectQaCuratedStream(work);
      for (const entry of entries) {
        if (!entry.topic.unreadAssistant) continue;
        if (entry.topic.awaiting === null || entry.topic.awaiting.cardIds.every(id => submitted.has(id))) return entry.topic.topicId;
      }
      if (submitted.size > 0) {
        for (const entry of entries) {
          if (entry.topic.awaiting !== null && entry.topic.awaiting.cardIds.length > 0 && entry.topic.awaiting.cardIds.every(id => submitted.has(id))) {
            return entry.topic.topicId;
          }
        }
      }
      const nextSeq = Math.min(999_999_999, Math.max(0, work.nextSeq) + 1);
      return `qa-${Math.max(1, nextSeq)}`;
    } catch {
      return undefined;
    }
  };

  const batchSingleFlight = new Map<string, { key: string; promise: Promise<QaControlOutput> }>();
  const batchFlightKey = (input: Extract<QaControlInput, { action: "submit_batch" }>): string => JSON.stringify({
    cards: input.cards.map(card => ({ cardId: card.cardId, actionId: card.actionId, selectedIds: [...card.selectedIds], note: card.note ?? null })),
    text: input.text ?? null,
    consumeUnreadUpToSeq: input.consumeUnreadUpToSeq ?? null,
    // R185: two different image sets (or image vs no-image) are different payloads, never merged as one click.
    imagesDigest: input.images && input.images.length > 0
      ? sha256Hex(JSON.stringify(input.images.map(image => ({ mimeType: image.mimeType, data: image.data }))))
      : null,
  });

  /* --------------------------- R184 durable outbox + background FIFO --------------------------- */

  const appendOutboxJob = (
    existing: QaOutboxDoc | null,
    agentId: string,
    draft: {
      kind: "cards" | "text";
      messageId: string;
      queuedPayloadText: string;
      createdAt: number;
      submittedAt: number;
      cardIds: string[];
      consumeUnreadUpToSeq?: number;
      previousReadUpToSeq?: number;
      appliedReadUpToSeq?: number;
      followTopicId?: string;
      payloadHash?: string;
      replayProgressFingerprint?: string;
      topicEffects: QaOutboxTopicEffect[];
      recovery?: QaOutboxRecovery;
    },
  ): { doc: QaOutboxDoc; job: QaOutboxJob } => {
    if (!existing) existing = newQaOutboxDoc(agentId);
    if (existing.agentId !== agentId) throw new QaCodeError("CORRUPT", "问答待发队列归属不符");
    const jobs = existing.jobs.map(job => ({ ...job }));
    // Bounded terminal history: drop oldest non-queued jobs first; never drop a still-queued delivery.
    while (jobs.length >= QA_OUTBOX_MAX_JOBS) {
      let oldestIndex = -1;
      let oldestOrder = Number.POSITIVE_INFINITY;
      for (let i = 0; i < jobs.length; i += 1) {
        if (jobs[i]!.status === "queued") continue;
        if (jobs[i]!.order < oldestOrder) { oldestOrder = jobs[i]!.order; oldestIndex = i; }
      }
      if (oldestIndex < 0) break;
      jobs.splice(oldestIndex, 1);
    }
    if (jobs.filter(job => job.status === "queued").length >= QA_OUTBOX_MAX_QUEUED_JOBS) {
      throw new QaCodeError("BUSY", "待发队列已满，请稍候再试");
    }
    const seq = existing.nextSeq + 1;
    if (seq > QA_LIMITS.maxTopicSeq) throw new QaCodeError("CAPACITY", "待发队列序号已达上限");
    const job = qaOutboxJobSchema.parse({
      jobId: `qj-${seq}`, order: seq, kind: draft.kind, messageId: draft.messageId,
      queuedPayloadText: draft.queuedPayloadText, createdAt: draft.createdAt, submittedAt: draft.submittedAt,
      status: "queued", attempts: 0, cardIds: [...draft.cardIds],
      ...(draft.consumeUnreadUpToSeq !== undefined ? { consumeUnreadUpToSeq: draft.consumeUnreadUpToSeq } : {}),
      ...(draft.previousReadUpToSeq !== undefined ? { previousReadUpToSeq: draft.previousReadUpToSeq } : {}),
      ...(draft.appliedReadUpToSeq !== undefined ? { appliedReadUpToSeq: draft.appliedReadUpToSeq } : {}),
      ...(draft.followTopicId !== undefined ? { followTopicId: draft.followTopicId } : {}),
      ...(draft.payloadHash !== undefined ? { payloadHash: draft.payloadHash } : {}),
      ...(draft.replayProgressFingerprint !== undefined ? { replayProgressFingerprint: draft.replayProgressFingerprint } : {}),
      ...(draft.recovery !== undefined ? { recovery: qaOutboxRecoverySchema.parse(draft.recovery) } : {}),
      topicEffects: draft.topicEffects.map(effect => ({
        ...effect,
        previousAwaitingCardIds: [...effect.previousAwaitingCardIds],
        submittedCardIds: [...effect.submittedCardIds],
      })),
    });
    const doc = qaOutboxDocSchema.parse({
      version: 1, agentId, nextSeq: seq,
      updatedAt: Math.max(draft.createdAt, existing.updatedAt, job.createdAt),
      jobs: [...jobs, job],
    });
    return { doc, job };
  };

  const readPersistedOutbox = async (agentId: string): Promise<QaOutboxDoc | null> => {
    return await healQaPersisted(agentId);
  };

  /**
   * Pure-text idempotency window (wall clock, process memory): a simultaneous double click while the job is still
   * queued is always merged; after it is sent only a rapid replay whose consumed topics still equal this job's
   * applied state is merged. A genuinely new unread round (or a later deliberate identical follow-up) becomes a
   * fresh attempt instead of being swallowed forever by a deterministic messageId/hash match.
   */
  const recentSentTextReplays = new Map<string, number>();
  const RECENT_SENT_TEXT_REPLAY_MS = 2000;
  /**
   * R184 r2 M1: lightweight full-progress fingerprint captured AFTER first-phase admission. topicEffects is not a
   * sufficient progress witness (a pure-text send can record zero effects), so both queued and sent replay merging
   * require this fingerprint to still equal the current document. Any newer assistant round, unread/settled/revision
   * movement or awaiting change in any topic makes identical text a new intent.
   */
  const pureTextProgressFingerprint = (doc: QaDoc): string => sha256Hex(JSON.stringify({
    archivedAt: doc.archivedAt,
    readUpToSeq: qaReadUpToSeq(doc),
    topics: Object.values(doc.topics)
      .slice()
      .sort((a, b) => a.topicId.localeCompare(b.topicId))
      .map(topic => ({
        topicId: topic.topicId,
        turnCount: topic.turnCount,
        lastAssistantTurnId: topic.lastAssistantTurnId,
        unreadAssistant: topic.unreadAssistant,
        awaiting: topic.awaiting === null ? null : { cardIds: [...topic.awaiting.cardIds].sort(), expiresAt: topic.awaiting.expiresAt },
        consumedUpToRoundSeq: topic.consumedUpToRoundSeq ?? 0,
      })),
  }));
  const recentTextReplayKey = (agentId: string, job: Pick<QaOutboxJob, "messageId" | "payloadHash">): string =>
    `${agentId}\u0000${job.messageId}\u0000${job.payloadHash ?? ""}`;
  const rememberRecentTextReplay = (agentId: string, job: QaOutboxJob): void => {
    if (job.kind !== "text") return;
    const key = recentTextReplayKey(agentId, job);
    recentSentTextReplays.delete(key);
    recentSentTextReplays.set(key, Date.now());
    while (recentSentTextReplays.size > 256) {
      const oldest = recentSentTextReplays.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      recentSentTextReplays.delete(oldest);
    }
  };
  const wasRecentlySentTextReplay = (agentId: string, job: QaOutboxJob): boolean => {
    const at = recentSentTextReplays.get(recentTextReplayKey(agentId, job));
    return at !== undefined && Date.now() - at >= 0 && Date.now() - at <= RECENT_SENT_TEXT_REPLAY_MS;
  };
  const pureTextConsumptionStillMatches = (job: QaOutboxJob, doc: QaDoc): boolean => {
    if (job.kind !== "text" || typeof job.replayProgressFingerprint !== "string") return false;
    if (pureTextProgressFingerprint(doc) !== job.replayProgressFingerprint) return false;
    for (const effect of job.topicEffects) {
      const topic = doc.topics[effect.topicId];
      if (!topic) return false;
      if (topic.turnCount !== effect.appliedWatermark) return false;
      if ((topic.consumedUpToRoundSeq ?? 0) !== effect.appliedWatermark) return false;
      if (topic.unreadAssistant) return false;
      if (topic.awaiting !== null) return false;
    }
    return true;
  };
  const recoveryIntentKey = (recovery: QaOutboxRecovery | undefined): string | undefined => {
    if (!recovery) return undefined;
    return JSON.stringify({
      followText: recovery.followText ?? "",
      annotations: (recovery.annotations ?? []).map(item => ({
        question: item.question,
        anchor: [item.anchor.messageId, item.anchor.rowId, item.anchor.start, item.anchor.end, item.anchor.quote, item.anchor.prefix, item.anchor.suffix],
      })),
    });
  };

  /** Persist delivery success: outbox queued->sent + matching card submissions queued->sent in one metadata write. */
  const markQueuedJobSent = async (agentId: string, job: QaOutboxJob): Promise<boolean> => {
    return await tx.run(agentId, async t => {
      const fresh = await refreshAgent(agentId);
      if (!fresh) return false;
      const docs = readDocs(fresh.metadata, agentId);
      if (!docs.outbox || !docs.qa) return false;
      const index = docs.outbox.jobs.findIndex(candidate => candidate.jobId === job.jobId);
      if (index < 0) return false;
      const current = docs.outbox.jobs[index]!;
      if (current.status === "sent") return true;
      if (current.status !== "queued" || current.messageId !== job.messageId || current.queuedPayloadText !== job.queuedPayloadText) return false;
      const at = now();
      const patch: Record<string, unknown> = {};
      let nextChoices: ChoicesDoc | null = docs.choices;
      if (docs.choices && current.cardIds.length > 0) {
        const cards = { ...docs.choices.cards };
        let choicesChanged = false;
        for (const cardId of current.cardIds) {
          const card = cards[cardId];
          const submission = card?.submission;
          if (!card || !submission || submission.messageId !== current.messageId) continue;
          if (choiceDeliveryOf(submission) !== "queued") continue;
          cards[cardId] = { ...card, submission: { ...submission, delivery: "sent", sendFailed: false } };
          choicesChanged = true;
        }
        if (choicesChanged) {
          nextChoices = choicesDocSchema.parse({ ...docs.choices, cards, updatedAt: Math.max(at, docs.choices.updatedAt) });
          patch[CHOICES_METADATA_KEY] = nextChoices;
        }
      }
      const { nextAttemptAt: _dropNextAttemptAt, ...rest } = current;
      const sentJob: QaOutboxJob = { ...rest, status: "sent", sentAt: at };
      const nextOutbox = qaOutboxDocSchema.parse({
        ...docs.outbox, updatedAt: Math.max(at, docs.outbox.updatedAt),
        jobs: docs.outbox.jobs.map((candidate, i) => i === index ? sentJob : candidate),
      });
      Object.assign(patch, qaPersistencePatch(agentId, docs.qa, nextOutbox, docs.legacyOutboxKey));
      await t.write(patch);
      if (current.kind === "text") rememberRecentTextReplay(agentId, sentJob);
      return true;
    });
  };

  const recordQueuedRetry = async (
    agentId: string, job: QaOutboxJob, nextAttempts: number, nextAttemptAt: number,
  ): Promise<boolean> => {
    return await tx.run(agentId, async t => {
      const fresh = await refreshAgent(agentId);
      if (!fresh) return false;
      const docs = readDocs(fresh.metadata, agentId);
      if (!docs.outbox || !docs.qa) return false;
      const index = docs.outbox.jobs.findIndex(candidate => candidate.jobId === job.jobId);
      if (index < 0) return false;
      const current = docs.outbox.jobs[index]!;
      if (current.status !== "queued" || current.messageId !== job.messageId || current.queuedPayloadText !== job.queuedPayloadText) return false;
      if (current.attempts !== job.attempts) return false;
      const nextOutbox = qaOutboxDocSchema.parse({
        ...docs.outbox, updatedAt: Math.max(now(), docs.outbox.updatedAt),
        jobs: docs.outbox.jobs.map((candidate, i) => i === index ? { ...current, attempts: nextAttempts, nextAttemptAt } : candidate),
      });
      await t.write(qaPersistencePatch(agentId, docs.qa, nextOutbox, docs.legacyOutboxKey));
      return true;
    });
  };

  /**
   * Terminal failure rollback: in ONE metadata transaction flip matching card submissions queued->send_failed,
   * restore every affected topic's awaiting/unread/watermark from the persisted pre-consumption snapshot, and
   * persist the failed outbox record. All user-entered options/notes/supplement remain intact for manual retry.
   */
  const markQueuedJobFailed = async (
    agentId: string, job: QaOutboxJob, reason: string, error: unknown,
  ): Promise<boolean> => {
    return await tx.run(agentId, async t => {
      const fresh = await refreshAgent(agentId);
      if (!fresh) return false;
      const docs = readDocs(fresh.metadata, agentId);
      if (!docs.outbox || !docs.qa) return false;
      const index = docs.outbox.jobs.findIndex(candidate => candidate.jobId === job.jobId);
      if (index < 0) return false;
      const current = docs.outbox.jobs[index]!;
      if (current.status === "sent" || current.status === "failed") return false;
      if (current.status !== "queued" || current.messageId !== job.messageId || current.queuedPayloadText !== job.queuedPayloadText) return false;
      const at = now();
      const patch: Record<string, unknown> = {};
      let persistedQa: QaDoc = docs.qa;
      let nextChoices: ChoicesDoc | null = docs.choices;
      if (docs.choices) {
        let choicesChanged = false;
        const cards = { ...docs.choices.cards };
        for (const cardId of current.cardIds) {
          const card = cards[cardId];
          const submission = card?.submission;
          if (!card || !submission || submission.messageId !== current.messageId) continue;
          if (choiceDeliveryOf(submission) !== "queued") continue;
          cards[cardId] = { ...card, submission: { ...submission, delivery: "failed", sendFailed: true } };
          choicesChanged = true;
        }
        if (choicesChanged) {
          nextChoices = choicesDocSchema.parse({ ...docs.choices, cards, updatedAt: Math.max(at, docs.choices.updatedAt) });
          patch[CHOICES_METADATA_KEY] = nextChoices;
        }
      }
      if (docs.qa && docs.qa.archivedAt === null) {
        const normalized = normalizeForNow(docs.qa, at).doc;
        const topics: Record<string, QaTopic> = { ...normalized.topics };
        let anyTopicChanged = false;
        // M3: if a failed pure-text job's topic has moved on (newer assistant round or further advanced watermark),
        // never rewind that progress. The cumulative read cursor is also protected from rolling back in that case.
        let pureProgressProtected = false;
        let maxUpdated = normalized.updatedAt;
        for (const effect of current.topicEffects) {
          const original = topics[effect.topicId];
          if (!original) continue;
          let next: QaTopic = { ...original };
          let changed = false;
          const currentWatermark = original.consumedUpToRoundSeq ?? 0;
          if (effect.submittedCardIds.length > 0) {
            // Re-attach the failed cards together with any sibling still pending, preserving original order.
            const restored: string[] = [];
            let maxExpires = 0;
            const consider = (id: string): void => {
              if (restored.includes(id)) return;
              const card = nextChoices?.cards[id];
              if (!card) return;
              const state = deriveChoiceCardView(card, at, false).state;
              if (state !== "awaiting" && state !== "send_failed") return;
              restored.push(id);
              if (card.expiresAt > maxExpires) maxExpires = card.expiresAt;
            };
            for (const id of effect.previousAwaitingCardIds) consider(id);
            for (const id of original.awaiting?.cardIds ?? []) consider(id);
            // Independent sibling jobs may fail in any order: canonical presentation order is the topic's binding order.
            const bindingOrder = new Map(original.cardBindings.map((binding, order) => [binding.cardId, order]));
            restored.sort((a, b) => (bindingOrder.get(a) ?? Number.MAX_SAFE_INTEGER) - (bindingOrder.get(b) ?? Number.MAX_SAFE_INTEGER));
            const awaitingIds = restored.slice(0, QA_LIMITS.maxAwaitingCardsPerTopic);
            if (awaitingIds.length > 0) {
              // Even if an independently queued sibling submission already advanced the watermark past this round,
              // a failed card restored to awaiting caps the boundary at (pending round - 1). Unknown legacy binding
              // round fails closed to this job's pre-consumption snapshot. Never leave a restored awaiting card behind
              // a watermark that would hide its round context on get_topic.
              let cappedWatermark = currentWatermark;
              let allBindingsKnown = true;
              for (const id of awaitingIds) {
                const binding = original.cardBindings.find(candidate => candidate.cardId === id);
                if (typeof binding?.roundSeq !== "number") { allBindingsKnown = false; break; }
                cappedWatermark = Math.min(cappedWatermark, Math.max(0, binding.roundSeq - 1));
              }
              if (!allBindingsKnown) cappedWatermark = Math.min(cappedWatermark, effect.previousWatermark);
              if (cappedWatermark !== currentWatermark || (cappedWatermark === 0 && next.consumedUpToRoundSeq !== undefined)) {
                if (cappedWatermark > 0) next.consumedUpToRoundSeq = cappedWatermark;
                else delete next.consumedUpToRoundSeq;
                changed = true;
              }
              const updated = Math.max(at, normalized.updatedAt + 1, original.updatedAt + 1);
              next.awaiting = { cardIds: awaitingIds, expiresAt: Math.max(maxExpires, updated + 1, at + 1) };
              next.unreadAssistant = next.unreadAssistant || effect.previousUnreadAssistant;
              next.settledAt = null;
              changed = true;
            } else if (currentWatermark === effect.appliedWatermark && effect.previousWatermark !== effect.appliedWatermark) {
              // Defensive fallback when no failed card could be reattached (e.g. superseded choices): compensate snapshot.
              if (effect.previousWatermark > 0) next.consumedUpToRoundSeq = effect.previousWatermark;
              else delete next.consumedUpToRoundSeq;
              changed = true;
            }
          } else {
            // Pure text / annotation consumption. Older jobs predate turnCountAfter; appliedWatermark is the consumed
            // turnCount for them, so this fallback remains conservative. Only roll the watermark back while the topic
            // still sits exactly at this job's post-consumption state; never move below newer legitimate progress.
            const turnBaseline = effect.turnCountAfter ?? effect.appliedWatermark;
            const newerRoundArrived = original.turnCount > turnBaseline;
            const watermarkProgressed = currentWatermark > effect.appliedWatermark;
            const newerProgress = newerRoundArrived || watermarkProgressed;
            if (newerProgress) pureProgressProtected = true;
            // Terminal failure must still surface a capsule/recovery affordance even when progress is preserved.
            if (!next.unreadAssistant) {
              next.unreadAssistant = true;
              next.settledAt = null;
              changed = true;
            }
            if (!newerProgress && currentWatermark === effect.appliedWatermark && effect.previousWatermark !== effect.appliedWatermark) {
              if (effect.previousWatermark > 0) next.consumedUpToRoundSeq = effect.previousWatermark;
              else delete next.consumedUpToRoundSeq;
              changed = true;
            }
          }
          if (changed) {
            const updated = Math.max(at, normalized.updatedAt + 1, original.updatedAt + 1);
            next.revision = original.revision + 1;
            next.updatedAt = updated;
            maxUpdated = Math.max(maxUpdated, updated);
            topics[effect.topicId] = next;
            anyTopicChanged = true;
          }
        }
        if (anyTopicChanged) {
          let nextQa: QaDoc = {
            ...normalized, topics, revision: normalized.revision + 1,
            updatedAt: Math.max(maxUpdated, normalized.updatedAt + 1, at),
          };
          if (current.previousReadUpToSeq !== undefined && current.appliedReadUpToSeq !== undefined
            && !pureProgressProtected && qaReadUpToSeq(normalized) === current.appliedReadUpToSeq) {
            nextQa.readUpToSeq = current.previousReadUpToSeq;
          }
          nextQa.review = deriveReview(nextQa, nextQa.updatedAt, normalized.review.alertRevision);
          assertQaDocSize(nextQa);
          const validated = validateWorkingQaDoc(nextQa);
          persistedQa = validated;
        }
      }
      const failureReason = sanitizeText(reason === "retry_exhausted" ? "自动重试耗尽，已回翻待重试" : "宿主确定性拒绝，已回翻待重试").slice(0, 500);
      const { nextAttemptAt: _dropNextAttemptAt, ...rest } = current;
      const failedJob: QaOutboxJob = { ...rest, status: "failed", failedAt: at, failureReason };
      const nextOutbox = qaOutboxDocSchema.parse({
        ...docs.outbox, updatedAt: Math.max(at, docs.outbox.updatedAt),
        jobs: docs.outbox.jobs.map((candidate, i) => i === index ? failedJob : candidate),
      });
      Object.assign(patch, qaPersistencePatch(agentId, persistedQa, nextOutbox, docs.legacyOutboxKey));
      await t.write(patch);
      warn("问答后台投递失败，已原子回翻为可重试状态", error);
      return true;
    });
  };

  /**
   * Late transport success after our bounded wait already timed out. If the job is still queued converge to sent;
   * if it was terminally rolled back, re-apply the original consumption and mark matching failed/queued retries
   * sent so the already-accepted host message is never sent a second time.
   */
  const reconcileLateQueuedSuccess = async (agentId: string, job: QaOutboxJob): Promise<void> => {
    if (disposed) return;
    try {
      if (await markQueuedJobSent(agentId, job)) return;
    } catch (error) { warn("队列迟到成功收敛为 sent 失败（将尝试失败态补偿）", error); }
    const converged = await tx.run(agentId, async t => {
      const fresh = await refreshAgent(agentId);
      if (!fresh) return;
      const docs = readDocs(fresh.metadata, agentId);
      if (!docs.outbox || !docs.qa) return;
      const index = docs.outbox.jobs.findIndex(candidate => candidate.jobId === job.jobId);
      if (index < 0) return;
      const current = docs.outbox.jobs[index]!;
      if (current.status === "sent") return;
      if (current.status !== "failed") return;
      if (current.messageId !== job.messageId || current.queuedPayloadText !== job.queuedPayloadText) return;
      const at = now();
      let nextChoices: ChoicesDoc | null = docs.choices;
      if (docs.choices && current.cardIds.length > 0) {
        const cards = { ...docs.choices.cards };
        let choicesChanged = false;
        for (const cardId of current.cardIds) {
          const card = cards[cardId];
          const submission = card?.submission;
          // A different messageId means the user already edited/re-attempted; the old attempt must not overwrite it.
          if (card && submission && submission.messageId !== current.messageId) return;
        }
        for (const cardId of current.cardIds) {
          const card = cards[cardId];
          const submission = card?.submission;
          if (!card || !submission || submission.messageId !== current.messageId) continue;
          if (choiceDeliveryOf(submission) === "sent") continue;
          cards[cardId] = { ...card, submission: { ...submission, delivery: "sent", sendFailed: false } };
          choicesChanged = true;
        }
        if (choicesChanged) {
          nextChoices = choicesDocSchema.parse({ ...docs.choices, cards, updatedAt: Math.max(at, docs.choices.updatedAt) });
        }
      }
      const patch: Record<string, unknown> = {};
      let reconciledQa: QaDoc = docs.qa;
      if (nextChoices && nextChoices !== docs.choices) patch[CHOICES_METADATA_KEY] = nextChoices;
      if (docs.qa && docs.qa.archivedAt === null) {
        if (current.kind === "text" && current.topicEffects.every(effect => effect.submittedCardIds.length === 0)) {
          // R184 r2 M3 late-success guard: converge the task to sent, but never let its stale cursor consume a newer
          // assistant round or overwrite further legitimate watermark progress that terminal-failure rollback protected.
          // Re-apply only topics still at this task's admission turn baseline and not advanced beyond its applied watermark.
          const normalizedResult = normalizeForNow(docs.qa, at);
          const normalized = normalizedResult.doc;
          const topics: Record<string, QaTopic> = { ...normalized.topics };
          let anyTopicChanged = false;
          let anyEligibleBaseline = false;
          let anyProtectedProgress = false;
          let maxUpdated = normalized.updatedAt;
          for (const effect of current.topicEffects) {
            const original = topics[effect.topicId];
            if (!original) continue;
            const turnBaseline = effect.turnCountAfter ?? effect.appliedWatermark;
            const currentWatermark = original.consumedUpToRoundSeq ?? 0;
            if (original.turnCount > turnBaseline || currentWatermark > effect.appliedWatermark) {
              anyProtectedProgress = true;
              continue;
            }
            if (original.turnCount !== turnBaseline) continue;
            anyEligibleBaseline = true;
            let next: QaTopic = { ...original };
            let changed = false;
            if (effect.appliedWatermark > 0 && currentWatermark !== effect.appliedWatermark) {
              next.consumedUpToRoundSeq = effect.appliedWatermark;
              changed = true;
            }
            if (next.unreadAssistant) {
              next.unreadAssistant = false;
              changed = true;
            }
            if (!changed) continue;
            const updated = Math.max(at, normalized.updatedAt + 1, original.updatedAt + 1);
            next = {
              ...next,
              settledAt: original.settledAt ?? at,
              revision: original.revision + 1,
              updatedAt: updated,
            };
            topics[effect.topicId] = next;
            anyTopicChanged = true;
            maxUpdated = Math.max(maxUpdated, updated);
          }
          if (anyTopicChanged || normalizedResult.changed) {
            let nextQa: QaDoc = anyTopicChanged ? {
              ...normalized, topics,
              revision: normalized.revision + 1,
              updatedAt: Math.max(maxUpdated, normalized.updatedAt + 1, at),
            } : normalized;
            // Restore the original task's cumulative cursor only when no affected topic moved on. Any protected newer
            // progress keeps the current cursor exactly as M3 left it; explicit later user actions own consumption.
            if (anyEligibleBaseline && !anyProtectedProgress && current.appliedReadUpToSeq !== undefined) {
              const desiredCursor = Math.max(qaReadUpToSeq(nextQa), current.appliedReadUpToSeq);
              if (desiredCursor !== qaReadUpToSeq(nextQa)) nextQa.readUpToSeq = desiredCursor;
            }
            nextQa.review = deriveReview(nextQa, nextQa.updatedAt, normalized.review.alertRevision);
            assertQaDocSize(nextQa);
            reconciledQa = validateWorkingQaDoc(nextQa);
          }
        } else {
          const applied = applyBatchQaState(
            docs.qa, new Set(current.cardIds), nextChoices, current.consumeUnreadUpToSeq, at,
          );
          if (applied.changed) reconciledQa = applied.doc;
        }
      }
      const sentAt = at;
      const reconciledJobs: QaOutboxJob[] = [];
      const nextJobs = docs.outbox.jobs.map(candidate => {
        // Every attempt on this exact host idempotency key + byte-identical payload converges, regardless of
        // whether an earlier/later same-key manual retry is still queued or already exhausted to failed locally.
        // A failed retry record must never keep prompting the user for a message the host has actually delivered.
        const sameAttempt = candidate.jobId === current.jobId
          || (candidate.messageId === current.messageId && candidate.queuedPayloadText === current.queuedPayloadText);
        if (!sameAttempt) return candidate;
        if (candidate.status === "sent") { reconciledJobs.push(candidate); return candidate; }
        const { nextAttemptAt: _dropNextAttemptAt, failedAt: _dropFailedAt, failureReason: _dropFailureReason, ...rest } = candidate;
        const sent: QaOutboxJob = { ...rest, status: "sent", sentAt };
        reconciledJobs.push(sent);
        return sent;
      });
      const reconciledOutbox = qaOutboxDocSchema.parse({
        ...docs.outbox, updatedAt: Math.max(at, docs.outbox.updatedAt), jobs: nextJobs,
      });
      Object.assign(patch, qaPersistencePatch(agentId, reconciledQa, reconciledOutbox, docs.legacyOutboxKey));
      await t.write(patch);
      return reconciledJobs;
    });
    for (const convergedJob of converged ?? []) {
      if (convergedJob.kind === "text") rememberRecentTextReplay(agentId, convergedJob);
    }
  };

  const outboxWorker = createQaOutboxWorker({
    readNextQueued: async (agentId) => {
      const doc = await readPersistedOutbox(agentId);
      if (!doc) return null;
      const queued = doc.jobs.filter(job => job.status === "queued").sort((a, b) => a.order - b.order);
      return queued[0] ?? null;
    },
    hasQueued: async (agentId) => {
      const doc = await readPersistedOutbox(agentId);
      return Boolean(doc?.jobs.some(job => job.status === "queued"));
    },
    send: async (agentId, job) => {
      const paseo = paseoRef;
      if (!paseo) throw new Error("宿主上下文尚未绑定，无法投递待发任务");
      await paseo.agents.ref(agentId).send(job.queuedPayloadText, { messageId: job.messageId, activeTurnBehavior: "queue" });
    },
    probe: async (agentId, job) => {
      const paseo = paseoRef;
      if (!paseo) return { status: "unknown", reason: "unavailable", error: new Error("宿主上下文尚未绑定") };
      return await probeChoiceTimelineDelivery(paseo, agentId, job.messageId);
    },
    markSent: markQueuedJobSent,
    markFailed: markQueuedJobFailed,
    recordRetry: recordQueuedRetry,
    onLateSuccess: reconcileLateQueuedSuccess,
    ...(options.queueRetryDelaysMs !== undefined ? { retryDelaysMs: options.queueRetryDelaysMs } : { retryDelaysMs: QA_QUEUE_RETRY_DELAYS_MS }),
    ...(options.queueSendTimeoutMs !== undefined ? { sendTimeoutMs: options.queueSendTimeoutMs } : {}),
    ...(options.queuePersistRetryMs !== undefined ? { persistRetryMs: options.queuePersistRetryMs } : {}),
    setTimer, clearTimer, log: warn,
  });

  /* ---------------------- R185 r2: durable submission identity + honest pending ---------------------- */
  /*
   * R185 终审必修 2/3/4 同一根因：旧实现把提交身份、超时失败与“已用过的键”放在进程内内存，且内层卡片
   * 直发还保留了比外层更短的 20s 假失败窗口。现在每次“用户点发送”由客户端生成稳定 submissionId；服务端
   * 在私有 metadata 账本（只存标识/哈希/终态，不存任何图片字节、不写 outbox/日志）中把 submissionId 与冻结
   * 内容哈希绑定，并派生唯一的宿主 messageId。同标识重试始终同 messageId；成功后相同内容再发必须是新标识，
   * 因而冷重启也得到新 messageId；超时/断线/未知一律返回 delivery:"unknown"（结果待确认），由同一标识查询或
   * 重试，底层迟到成功继续收敛为 sent，绝不先伪失败再发第二条。
   */
  type PureImageRuntime = {
    key: string;
    agentId: string;
    submissionId: string;
    messageId: string;
    text: string;
    images: QaHostImage[];
    cursor: number | undefined;
    status: "sending" | "unknown" | "sent" | "failed";
    inflight: boolean;
    commitPending?: { cursor: number | undefined };
    final?: QaControlOutput;
    timer?: unknown;
    waiters: Set<() => void>;
  };
  const pureImageLive = new Map<string, PureImageRuntime>();
  const cardImageInflight = new Set<string>();
  const imageSendTimeoutMs = typeof options.imageSendTimeoutMs === "number" && Number.isFinite(options.imageSendTimeoutMs) && options.imageSendTimeoutMs > 0
    ? Math.max(1, Math.floor(options.imageSendTimeoutMs)) : QA_IMAGE_SEND_TIMEOUT_MS;
  const imagePendingTtlMs = typeof options.imagePendingTtlMs === "number" && Number.isFinite(options.imagePendingTtlMs) && options.imagePendingTtlMs > 0
    ? Math.max(imageSendTimeoutMs, Math.floor(options.imagePendingTtlMs)) : Math.max(imageSendTimeoutMs, QA_IMAGE_PENDING_RECONCILE_TTL_MS);

  const isImageSubmissionLiveInflight = (agentId: string, submissionId: string): boolean => {
    const key = `${agentId}\u0000${submissionId}`;
    return pureImageLive.get(key)?.inflight === true || cardImageInflight.has(key);
  };
  const releasePureRuntimeMemory = (runtime: PureImageRuntime): void => {
    runtime.images = [];
    runtime.text = "";
  };
  const hasPendingImageSubmissionMetadata = (metadata: Record<string, unknown>, agentId: string): boolean => {
    try {
      const ledger = readQaImageSubmissions(metadata, agentId);
      return ledger.submissions.some(record => record.status === "pending");
    } catch {
      return false;
    }
  };
  const settlePendingImageRecord = async (
    agentId: string,
    record: QaImageSubmissionRecord,
    outcome: { status: "sent" } | { status: "failed"; failureReason: "reconcile_timeout" | "user_abandoned" },
  ): Promise<{ settled: boolean; doc: QaDoc | null }> => {
    let settledDoc: QaDoc | null = null;
    let settled = false;
    await tx.run(agentId, async t => {
      const fresh = await refreshAgent(agentId);
      if (!fresh) return;
      const docs = readDocs(fresh.metadata, agentId);
      let ledger: QaImageSubmissionsDoc;
      try { ledger = readQaImageSubmissions(fresh.metadata, agentId); } catch { return; }
      const existing = findQaImageSubmission(ledger, record.submissionId);
      if (!existing || existing.messageId !== record.messageId || existing.status !== "pending") {
        settledDoc = docs.qa;
        return;
      }
      const at = now();
      const nextRecord: QaImageSubmissionRecord = outcome.status === "sent"
        ? { ...existing, status: "sent", updatedAt: at }
        : { ...existing, status: "failed", updatedAt: at, failureReason: outcome.failureReason };
      if (outcome.status === "sent") delete nextRecord.failureReason;
      const patch: Record<string, unknown> = {
        [QA_IMAGE_SUBMISSIONS_METADATA_KEY]: putQaImageSubmission(ledger, nextRecord, at),
      };
      if (existing.kind === "cards" && existing.cardIds && existing.cardIds.length > 0 && docs.choices && docs.choices.archivedAt === null) {
        const nextCards = { ...docs.choices.cards };
        let choicesChanged = false;
        const settledCardIds = new Set<string>();
        for (const cardId of existing.cardIds) {
          const card = nextCards[cardId];
          if (!card || !card.submission || card.submission.messageId !== existing.messageId) continue;
          if (card.submission.delivery !== "pending") continue;
          if (outcome.status === "sent") {
            nextCards[cardId] = {
              ...card,
              submission: { ...card.submission, delivery: "sent", sendFailed: false },
            };
            settledCardIds.add(cardId);
            choicesChanged = true;
          } else {
            nextCards[cardId] = {
              ...card,
              submission: { ...card.submission, delivery: "failed", sendFailed: true },
            };
            choicesChanged = true;
          }
        }
        if (choicesChanged) {
          const nextChoices: ChoicesDoc = choicesDocSchema.parse({
            ...docs.choices,
            updatedAt: Math.max(at, docs.choices.updatedAt + 1),
            cards: nextCards,
          });
          patch[CHOICES_METADATA_KEY] = nextChoices;
          if (outcome.status === "sent" && docs.qa && docs.qa.archivedAt === null && settledCardIds.size > 0) {
            const applied = applyBatchQaState(docs.qa, settledCardIds, nextChoices, undefined, at);
            Object.assign(patch, qaPersistencePatch(agentId, applied.doc, docs.outbox, docs.legacyOutboxKey));
            settledDoc = applied.doc;
          }
        }
      }
      if (!settledDoc) settledDoc = docs.qa;
      await t.write(patch);
      settled = true;
    });
    if (settled) {
      const key = `${agentId}\u0000${record.submissionId}`;
      const live = pureImageLive.get(key);
      if (live && !live.inflight) {
        releasePureRuntimeMemory(live);
        clearPureRuntimeTimer(live);
        pureImageLive.delete(key);
      }
    }
    return { settled, doc: settledDoc };
  };

  /**
   * R191 F-04：对非 in-flight 的持久化 pending 带图提交执行宿主时间线/队列对账：
   *  - 宿主确认 delivered/queued → 事务收敛为 sent（零重复发送），同时收敛关联卡片/QA；
   *  - 宿主确认 absent 且超过有界时限（或用户显式 abandon）→ 事务结算为 failed（reconcile_timeout / user_abandoned），
   *    同步回翻关联 pending 卡，彻底解除冷重启后的永久 SEND_UNKNOWN 死锁；
   *  - 仍在真实 in-flight 中的记录受单飞保护，绝不提前放弃或并发双发。
   */
  const reconcilePendingImageSubmissions = async (
    agentId: string,
    opts?: { targetSubmissionId?: string; abandon?: boolean },
  ): Promise<{ changed: boolean; targetStatus?: "sent" | "failed" | "pending" | "missing" | "busy"; targetRecord?: QaImageSubmissionRecord; doc: QaDoc | null }> => {
    const paseo = paseoRef;
    const snap = await refreshAgent(agentId);
    if (!snap) return { changed: false, doc: null };
    let ledger: QaImageSubmissionsDoc;
    try { ledger = readQaImageSubmissions(snap.metadata, agentId); } catch { return { changed: false, doc: null }; }
    const candidates = opts?.targetSubmissionId !== undefined
      ? ledger.submissions.filter(item => item.submissionId === opts.targetSubmissionId)
      : ledger.submissions.filter(item => item.status === "pending");
    if (opts?.targetSubmissionId !== undefined && candidates.length === 0) {
      return { changed: false, targetStatus: "missing", doc: await readFreshQaDoc(agentId) };
    }
    let changed = false;
    let targetStatus: "sent" | "failed" | "pending" | "busy" | undefined;
    let targetRecord: QaImageSubmissionRecord | undefined;
    let latestDoc: QaDoc | null = null;
    for (const record of candidates) {
      if (disposed) break;
      if (record.status !== "pending") {
        if (opts?.targetSubmissionId === record.submissionId) {
          targetStatus = record.status;
          targetRecord = record;
        }
        continue;
      }
      if (isImageSubmissionLiveInflight(agentId, record.submissionId)) {
        if (opts?.targetSubmissionId === record.submissionId) {
          targetStatus = opts.abandon ? "busy" : "pending";
          targetRecord = record;
        }
        continue;
      }
      let probe: Awaited<ReturnType<typeof probeChoiceTimelineDelivery>> = { status: "unknown", error: undefined };
      if (paseo) {
        try { probe = await probeChoiceTimelineDelivery(paseo, agentId, record.messageId); } catch (error) { probe = { status: "unknown", error }; }
      }
      if (probe.status === "delivered" || probe.status === "queued") {
        const res = await settlePendingImageRecord(agentId, record, { status: "sent" });
        if (res.settled) changed = true;
        if (res.doc) latestDoc = res.doc;
        if (opts?.targetSubmissionId === record.submissionId) {
          targetStatus = "sent";
          targetRecord = { ...record, status: "sent" };
        }
        continue;
      }
      const expired = now() - record.updatedAt >= imagePendingTtlMs;
      const shouldFail = opts?.abandon === true || (probe.status === "absent" && expired);
      if (shouldFail) {
        const reason = opts?.abandon === true ? "user_abandoned" : "reconcile_timeout";
        const res = await settlePendingImageRecord(agentId, record, { status: "failed", failureReason: reason });
        if (res.settled) changed = true;
        if (res.doc) latestDoc = res.doc;
        if (opts?.targetSubmissionId === record.submissionId) {
          targetStatus = "failed";
          targetRecord = { ...record, status: "failed", failureReason: reason };
        }
        continue;
      }
      if (opts?.targetSubmissionId === record.submissionId) {
        targetStatus = "pending";
        targetRecord = record;
      }
    }
    return { changed, ...(targetStatus !== undefined ? { targetStatus } : {}), ...(targetRecord !== undefined ? { targetRecord } : {}), doc: latestDoc ?? await readFreshQaDoc(agentId) };
  };

  const clearPureRuntimeTimer = (runtime: PureImageRuntime): void => {
    if (runtime.timer === undefined) return;
    try { clearTimer(runtime.timer); } catch { /* ignore */ }
    runtime.timer = undefined;
  };
  const settlePureWaiters = (runtime: PureImageRuntime): void => {
    const waiters = [...runtime.waiters];
    runtime.waiters.clear();
    for (const resolve of waiters) { try { resolve(); } catch { /* ignore */ } }
  };
  const readFreshQaDoc = async (agentId: string): Promise<QaDoc | null> => {
    const fresh = await refreshAgent(agentId);
    if (!fresh) return null;
    try { return readDocs(fresh.metadata, agentId).qa; } catch { return null; }
  };
  const deriveImageSubmissionMessageId = (baseId: string, agentId: string, submissionId: string): string =>
    `${baseId}-s-${sha256Hex(`${agentId}\u0000${submissionId}`).slice(0, 24)}`;

  const imageBatchReceipt = (
    agentId: string,
    doc: QaDoc | null,
    messageId: string,
    topicRevisionHint?: number,
    delivery: "sent" | "queued" | "unknown" = "sent",
    submissionId?: string,
  ): QaControlOutput => {
    const at = now();
    if (doc) scheduleExpiry(agentId, doc);
    const effective = doc ? effectiveReviewOfDoc(doc, at) : ({ actionableCount: 0 } as EffectiveReview);
    const nextTopicId = doc ? pickNextActionable(doc, at) : null;
    const topicRevision = topicRevisionHint ?? Math.max(1, ...Object.values(doc?.topics ?? {}).map(topic => topic.revision));
    return {
      ok: true, action: "submit_batch", messageId, delivery,
      remainingActionable: effective.actionableCount, topicRevision,
      ...(nextTopicId !== null ? { nextTopicId } : {}),
      ...(submissionId !== undefined ? { submissionId } : {}),
    };
  };
  const unknownImageReceipt = async (agentId: string, messageId: string, submissionId: string): Promise<QaControlOutput> =>
    imageBatchReceipt(agentId, await readFreshQaDoc(agentId), messageId, undefined, "unknown", submissionId);

  /**
   * Persistent reservation/binding. The transaction is the single authority deciding: existing confirmed
   * success (idempotent receipt, zero host call), resume of same pending/failed identifier, or fresh key for a
   * new submission. Changed content under the same identifier is rejected, never silently sent under a new key.
   */
  type ReserveImageResult =
    | { ok: true; kind: "reserved"; record: QaImageSubmissionRecord; existingSent: boolean }
    | { ok: true; kind: "already_submitted"; delivery: "sent" | "queued"; messageId: string; submissionId?: string }
    | { ok: false; code: "IDEMPOTENCY_CONFLICT" | "SEND_UNKNOWN" | "NOT_FOUND" | "ARCHIVED" | "STALE_REVISION" | "INTERNAL"; error: string };
  const reserveImageSubmissionOnce = async (
    agentId: string,
    options: { explicitSubmissionId?: string; kind: "image" | "cards"; contentHash: string; cardIds?: readonly string[]; baseMessageId: string },
  ): Promise<ReserveImageResult | { ok: false; code: "NEEDS_RECONCILE" }> => {
    try {
      return await tx.run(agentId, async t => {
        const fresh = await refreshAgent(agentId);
        if (!fresh) return { ok: false, code: "NOT_FOUND", error: "会话不存在" };
        const docs = readDocs(fresh.metadata, agentId);
        if (!docs.qa) return { ok: false, code: "NOT_FOUND", error: "问答事项不存在" };
        if (docs.qa.archivedAt !== null) return { ok: false, code: "ARCHIVED", error: "会话问答已归档" };
        let ledger: QaImageSubmissionsDoc;
        try { ledger = readQaImageSubmissions(fresh.metadata, agentId); } catch (error) {
          return { ok: false, code: "INTERNAL", error: sanitizeText(error instanceof Error ? error.message : error) };
        }
        const at = now();
        const explicit = options.explicitSubmissionId;
        let existing: QaImageSubmissionRecord | undefined;
        if (explicit !== undefined) {
          existing = findQaImageSubmission(ledger, explicit);
          if (existing && (existing.contentHash !== options.contentHash || existing.kind !== options.kind)) {
            return { ok: false, code: "IDEMPOTENCY_CONFLICT", error: "同一提交标识已绑定不同的冻结内容，请勿修改待确认内容后重发" };
          }
          if (existing?.status === "sent") return { ok: true, kind: "reserved", record: existing, existingSent: true };
        } else {
          // Backward compatibility for callers that do not send submissionId: an unchanged pending/failed
          // submission resumes; after confirmed success the same content is a deliberate fresh intent.
          for (let index = ledger.submissions.length - 1; index >= 0; index -= 1) {
            const candidate = ledger.submissions[index]!;
            if (candidate.contentHash === options.contentHash && candidate.kind === options.kind) { existing = candidate; break; }
          }
          if (existing?.status === "sent") existing = undefined;
        }
        // R195 seq57：带卡片提交在预占账本前先核验最新落盘 choices 状态，与 R185 幂等键统一为同一权威防重：
        // 已完成(sent)/已入队(queued)直接幂等收敛零发送零脏账本；已撤回/已过期/部分提交/不存在直接拒绝零写账本。
        if (options.kind === "cards" && options.cardIds && options.cardIds.length > 0 && existing?.status !== "pending") {
          const choices = docs.choices;
          if (!choices) return { ok: false, code: "NOT_FOUND", error: `会话 ${agentId} 没有多选卡片` };
          if (choices.archivedAt !== null) return { ok: false, code: "ARCHIVED", error: "会话已归档，卡片不可提交" };
          let acceptedCount = 0;
          let anyQueued = false;
          for (const cardId of options.cardIds) {
            const card = choices.cards[cardId];
            if (!card) return { ok: false, code: "NOT_FOUND", error: `卡片 ${cardId} 不存在` };
            if (card.submission) {
              const delivery = choiceDeliveryOf(card.submission);
              if (delivery === "sent" || delivery === "queued") {
                acceptedCount += 1;
                if (delivery === "queued") anyQueued = true;
                continue;
              }
            }
            if (card.resolved != null) return { ok: false, code: "STALE_REVISION", error: `卡片 ${cardId} 已撤回，不可提交` };
            if (!(card.expiresAt > at)) return { ok: false, code: "STALE_REVISION", error: `卡片 ${cardId} 已过期，不可提交` };
          }
          if (acceptedCount > 0 && acceptedCount < options.cardIds.length) {
            return { ok: false, code: "STALE_REVISION", error: "批量中部分卡片已提交，无法合并重复发送" };
          }
          if (acceptedCount === options.cardIds.length) {
            const firstSub = choices.cards[options.cardIds[0]!]!.submission!;
            return {
              ok: true,
              kind: "already_submitted",
              delivery: anyQueued ? "queued" : "sent",
              messageId: firstSub.messageId,
              ...(explicit !== undefined ? { submissionId: explicit } : {}),
            };
          }
        }
        const pendingOther = ledger.submissions.find(record => record.status === "pending" && record.submissionId !== existing?.submissionId);
        if (pendingOther && existing?.status !== "pending") {
          if (!isImageSubmissionLiveInflight(agentId, pendingOther.submissionId)) {
            return { ok: false, code: "NEEDS_RECONCILE" };
          }
          return { ok: false, code: "SEND_UNKNOWN", error: "上一条带图消息结果待确认；请先按原内容重试或查询确认，不会以新标识重复发送" };
        }
        const submissionId = existing?.submissionId ?? explicit ?? `qis_auto_${randomUUID()}`;
        let record: QaImageSubmissionRecord;
        if (existing) {
          record = { ...existing, status: "pending", updatedAt: at };
          delete record.failureReason;
        } else {
          record = {
            submissionId,
            messageId: deriveImageSubmissionMessageId(options.baseMessageId, agentId, submissionId),
            contentHash: options.contentHash,
            kind: options.kind,
            status: "pending",
            createdAt: at,
            updatedAt: at,
            submittedAt: at,
            ...(options.kind === "cards" && options.cardIds && options.cardIds.length > 0 ? { cardIds: [...options.cardIds] } : {}),
          };
        }
        await t.write({ [QA_IMAGE_SUBMISSIONS_METADATA_KEY]: putQaImageSubmission(ledger, record, at) });
        return { ok: true, kind: "reserved", record, existingSent: false };
      });
    } catch (error) {
      return { ok: false, code: "INTERNAL", error: sanitizeText(error instanceof Error ? error.message : error) };
    }
  };

  const reserveImageSubmission = async (
    agentId: string,
    options: { explicitSubmissionId?: string; kind: "image" | "cards"; contentHash: string; cardIds?: readonly string[]; baseMessageId: string },
  ): Promise<ReserveImageResult> => {
    const first = await reserveImageSubmissionOnce(agentId, options);
    if (first.ok || first.code !== "NEEDS_RECONCILE") return first;
    // F-04：在事务锁外对非 in-flight 的历史 pending 执行宿主对账（已送达→sent；未送达且超有界时限→failed），
    // 解除冷重启/断线遗留的永久 SEND_UNKNOWN 阻塞；若仍在有界时限内且宿主未确认则继续按 SEND_UNKNOWN 保护。
    const reconciled = await reconcilePendingImageSubmissions(agentId);
    if (!reconciled.changed) {
      return { ok: false, code: "SEND_UNKNOWN", error: "上一条带图消息结果待确认；请先按原内容重试或查询确认，不会以新标识重复发送" };
    }
    const second = await reserveImageSubmissionOnce(agentId, options);
    if (!second.ok && second.code === "NEEDS_RECONCILE") {
      return { ok: false, code: "SEND_UNKNOWN", error: "上一条带图消息结果待确认；请先按原内容重试或查询确认，不会以新标识重复发送" };
    }
    return second;
  };

  const markImageSubmissionFailed = async (agentId: string, submissionId: string, messageId: string): Promise<void> => {
    try {
      await tx.run(agentId, async t => {
        const fresh = await refreshAgent(agentId);
        if (!fresh) return;
        const ledger = readQaImageSubmissions(fresh.metadata, agentId);
        const existing = findQaImageSubmission(ledger, submissionId);
        if (!existing || existing.messageId !== messageId || existing.status !== "pending") return;
        const at = now();
        const failed: QaImageSubmissionRecord = { ...existing, status: "failed", updatedAt: at, failureReason: "host_rejected" };
        await t.write({ [QA_IMAGE_SUBMISSIONS_METADATA_KEY]: putQaImageSubmission(ledger, failed, at) });
      });
    } catch (error) {
      warn(`带图提交失败状态落盘失败：${sanitizeText(error)}`);
    }
  };

  /**
   * Post-host-confirmation QA consumption for pure image/text sends. In the SAME transaction it also marks the
   * durable submission sent, so a later restart/retry returns an idempotent receipt and never reuses the key.
   */
  const commitImageQaConsumption = async (
    agentId: string,
    cursor: number | undefined,
    at: number,
    ledgerSent?: { submissionId: string; messageId: string },
  ): Promise<QaDoc> => {
    return await tx.run(agentId, async t => {
      const fresh = await refreshAgent(agentId);
      if (!fresh) throw new QaCodeError("NOT_FOUND", "会话不存在");
      const docs = readDocs(fresh.metadata, agentId);
      if (!docs.qa) throw new QaCodeError("NOT_FOUND", "问答事项不存在");
      if (docs.qa.archivedAt !== null) throw new QaCodeError("ARCHIVED", "会话问答已归档");
      const applied = applyBatchQaState(docs.qa, new Set<string>(), null, cursor, at);
      let patch: Record<string, unknown> | undefined = applied.changed
        ? qaPersistencePatch(agentId, applied.doc, docs.outbox, docs.legacyOutboxKey) : undefined;
      if (ledgerSent) {
        const ledger = readQaImageSubmissions(fresh.metadata, agentId);
        const existing = findQaImageSubmission(ledger, ledgerSent.submissionId);
        if (existing && existing.messageId === ledgerSent.messageId && existing.status !== "sent") {
          const sentRecord: QaImageSubmissionRecord = { ...existing, status: "sent", updatedAt: at };
          delete sentRecord.failureReason;
          patch = { ...(patch ?? {}), [QA_IMAGE_SUBMISSIONS_METADATA_KEY]: putQaImageSubmission(ledger, sentRecord, at) };
        } else if (!existing) {
          throw new QaCodeError("INTERNAL", "带图提交账本缺少当前提交记录");
        }
      }
      if (patch !== undefined) await t.write(patch);
      return applied.doc;
    });
  };

  const commitPureImageSuccess = async (runtime: PureImageRuntime): Promise<void> => {
    runtime.inflight = false;
    clearPureRuntimeTimer(runtime);
    releasePureRuntimeMemory(runtime);
    try {
      const at = now();
      const doc = await commitImageQaConsumption(runtime.agentId, runtime.cursor, at, { submissionId: runtime.submissionId, messageId: runtime.messageId });
      runtime.status = "sent";
      delete runtime.commitPending;
      runtime.final = imageBatchReceipt(runtime.agentId, doc, runtime.messageId, undefined, "sent", runtime.submissionId);
      settlePureWaiters(runtime);
      if (pureImageLive.get(runtime.key) === runtime) pureImageLive.delete(runtime.key);
    } catch (error) {
      runtime.status = "sent";
      runtime.commitPending = { cursor: runtime.cursor };
      runtime.final = await unknownImageReceipt(runtime.agentId, runtime.messageId, runtime.submissionId);
      settlePureWaiters(runtime);
      warn(`带图消息已送达宿主但问答状态落盘待确认：${sanitizeText(error)}`);
    }
  };

  const retryPureImageCommit = async (runtime: PureImageRuntime): Promise<QaControlOutput> => {
    if (runtime.commitPending === undefined) return runtime.final!;
    try {
      const doc = await commitImageQaConsumption(runtime.agentId, runtime.commitPending.cursor, now(), { submissionId: runtime.submissionId, messageId: runtime.messageId });
      runtime.status = "sent";
      delete runtime.commitPending;
      runtime.final = imageBatchReceipt(runtime.agentId, doc, runtime.messageId, undefined, "sent", runtime.submissionId);
      if (pureImageLive.get(runtime.key) === runtime) pureImageLive.delete(runtime.key);
    } catch {
      runtime.final = await unknownImageReceipt(runtime.agentId, runtime.messageId, runtime.submissionId);
    }
    return runtime.final!;
  };

  const handlePureImageReject = async (runtime: PureImageRuntime, error: unknown): Promise<void> => {
    runtime.inflight = false;
    clearPureRuntimeTimer(runtime);
    releasePureRuntimeMemory(runtime);
    const uncertain = isUncertainHostSendError(error) || isTransientNetworkSendError(error);
    if (uncertain) {
      // Disconnect / outcome_unknown is still “结果待确认”; keep the ledger pending so retry reuses the same
      // submissionId/messageId and the host idempotency contract prevents a second delivery.
      runtime.status = "unknown";
      delete runtime.commitPending;
      runtime.final = await unknownImageReceipt(runtime.agentId, runtime.messageId, runtime.submissionId);
      settlePureWaiters(runtime);
      return;
    }
    await markImageSubmissionFailed(runtime.agentId, runtime.submissionId, runtime.messageId);
    runtime.status = "failed";
    runtime.final = { ok: false, code: "SEND_FAILED", error: sanitizeText(error instanceof Error ? error.message : String(error)) };
    settlePureWaiters(runtime);
    if (pureImageLive.get(runtime.key) === runtime) pureImageLive.delete(runtime.key);
  };

  const startPureImageTransport = (runtime: PureImageRuntime): void => {
    runtime.inflight = true;
    runtime.status = "sending";
    delete runtime.commitPending;
    delete runtime.final;
    // S-02：把图片 base64 与正文移交给本次单次宿主传输，不在 runtime 对象上长期常驻（进入 unknown 后彻底释放）。
    const outgoingText = runtime.text;
    const outgoingImages = runtime.images;
    releasePureRuntimeMemory(runtime);
    const paseo = paseoRef;
    runtime.timer = setTimer(() => {
      if (!runtime.inflight || disposed) return;
      runtime.timer = undefined;
      runtime.status = "unknown";
      releasePureRuntimeMemory(runtime);
      void unknownImageReceipt(runtime.agentId, runtime.messageId, runtime.submissionId).then(receipt => {
        if (runtime.status === "unknown" && runtime.final === undefined) {
          runtime.final = receipt;
          settlePureWaiters(runtime);
        }
      });
    }, imageSendTimeoutMs);
    if (!paseo || disposed) {
      void handlePureImageReject(runtime, new Error("问答面板插件不可用"));
      return;
    }
    let sendPromise: Promise<void>;
    try {
      sendPromise = outboxWorker.runExclusive(runtime.agentId, async () => {
        await paseo.agents.ref(runtime.agentId).send(outgoingText, {
          messageId: runtime.messageId, activeTurnBehavior: "queue", images: outgoingImages,
        });
      });
    } catch (error) {
      void handlePureImageReject(runtime, error);
      return;
    }
    void sendPromise.then(
      () => commitPureImageSuccess(runtime),
      error => handlePureImageReject(runtime, error),
    );
  };

  const awaitPureImageRuntime = async (runtime: PureImageRuntime): Promise<QaControlOutput> => {
    if (runtime.status === "sent" && runtime.commitPending !== undefined) return await retryPureImageCommit(runtime);
    if (runtime.final !== undefined) return runtime.final;
    return await new Promise<QaControlOutput>(resolve => {
      const waiter = () => { if (runtime.final !== undefined) resolve(runtime.final); };
      runtime.waiters.add(waiter);
    });
  };

  const runPureImageSubmission = async (
    agentId: string,
    text: string,
    cursor: number | undefined,
    images: readonly QaHostImage[],
    record: QaImageSubmissionRecord,
  ): Promise<QaControlOutput> => {
    const key = `${agentId}\u0000${record.submissionId}`;
    const existing = pureImageLive.get(key);
    if (existing) {
      if (existing.messageId !== record.messageId) {
        return { ok: false, code: "IDEMPOTENCY_CONFLICT", error: "提交标识已绑定其他消息" };
      }
      if (existing.status === "sent" && existing.commitPending !== undefined) return await retryPureImageCommit(existing);
      if (existing.status === "unknown" && !existing.inflight) {
        // The previous transport finished uncertainly (or timed out then rejected). Retry the SAME identifier
        // with the SAME messageId and identical frozen bytes; a new host call is made only for this same key.
        existing.text = text;
        existing.images = images.map(image => ({ data: image.data, mimeType: image.mimeType }));
        existing.cursor = cursor;
        startPureImageTransport(existing);
        return await awaitPureImageRuntime(existing);
      }
      return await awaitPureImageRuntime(existing);
    }
    const runtime: PureImageRuntime = {
      key, agentId, submissionId: record.submissionId, messageId: record.messageId, text, cursor,
      images: images.map(image => ({ data: image.data, mimeType: image.mimeType })),
      status: "sending", inflight: false, waiters: new Set(),
    };
    pureImageLive.set(key, runtime);
    startPureImageTransport(runtime);
    return await awaitPureImageRuntime(runtime);
  };

  const submitBatchWithImages = async (
    agentId: string,
    input: Extract<QaControlInput, { action: "submit_batch" }>,
    images: readonly QaHostImage[],
  ): Promise<QaControlOutput> => {
    // Defense in depth: the RPC already parsed qaSubmitBatchInputSchema; internal/direct callers are re-checked.
    const checked = qaSubmitBatchInputSchema.safeParse(input);
    if (!checked.success || !input.images || input.images.length === 0) {
      return { ok: false, code: "INVALID_INPUT", error: "图片消息参数不合法" };
    }
    const paseo = paseoRef;
    if (!paseo || disposed) return { ok: false, code: "UNAVAILABLE", error: "问答面板插件不可用" };
    const outboundImages: QaHostImage[] = images.map(image => ({ data: image.data, mimeType: image.mimeType }));
    const imagesDigest = sha256Hex(JSON.stringify(outboundImages));
    const cursor = input.consumeUnreadUpToSeq;
    const rawInputText = typeof input.text === "string" && input.text.trim().length > 0 ? input.text : undefined;
    try {
      const kind: "image" | "cards" = input.cards.length === 0 ? "image" : "cards";
      const followTopicId = kind === "image"
        ? await resolveFocusFollowTopicId(agentId, [], now())
        : rawInputText !== undefined ? await resolveFocusFollowTopicId(agentId, input.cards.map(card => card.cardId), now()) : undefined;
      const normalizedCards = input.cards.map(card => ({
        cardId: card.cardId, actionId: card.actionId, selectedIds: [...card.selectedIds],
        ...(card.note !== undefined ? { note: card.note } : {}),
      }));
      const wireTextForHash = kind === "image" ? rawInputText ?? QA_IMAGE_DEFAULT_TEXT : rawInputText ?? null;
      const contentHash = sha256Hex(JSON.stringify({
        v: 1, kind, text: wireTextForHash, cards: kind === "cards" ? normalizedCards : [], imageDigest: imagesDigest,
      }));
      const baseId = choiceBatchSubmitMessageId(
        agentId, kind === "image" ? [] : normalizedCards,
        kind === "image" ? rawInputText ?? QA_IMAGE_DEFAULT_TEXT : rawInputText,
        followTopicId, { imagesDigest },
      );
      const reservation = await reserveImageSubmission(agentId, {
        ...(input.submissionId !== undefined ? { explicitSubmissionId: input.submissionId } : {}),
        kind, contentHash, baseMessageId: baseId,
        ...(kind === "cards" ? { cardIds: input.cards.map(card => card.cardId) } : {}),
      });
      if (!reservation.ok) return { ok: false, code: reservation.code, error: reservation.error };
      if (reservation.kind === "already_submitted") {
        return imageBatchReceipt(agentId, await readFreshQaDoc(agentId), reservation.messageId, undefined, reservation.delivery, reservation.submissionId);
      }
      const { record, existingSent } = reservation;
      if (existingSent) {
        return imageBatchReceipt(agentId, await readFreshQaDoc(agentId), record.messageId, undefined, "sent", record.submissionId);
      }
      if (kind === "image") {
        return await runPureImageSubmission(agentId, rawInputText ?? QA_IMAGE_DEFAULT_TEXT, cursor, outboundImages, record);
      }

      // Cards + images: direct ChoiceService transport in the same per-agent FIFO lane. The hook owns the durable
      // submission messageId, reserves the ledger before any host call, and defers timeout/disconnect as unknown.
      const directFn = options.submitBatchCardsDirect;
      if (!directFn) {
        await markImageSubmissionFailed(agentId, record.submissionId, record.messageId);
        return { ok: false, code: "UNAVAILABLE", error: "确认卡片批量提交服务尚未就绪" };
      }
      let capturedDoc: QaDoc | null = null;
      let capturedRevision = 1;
      const hooks: ChoiceBatchStageHooks = {
        ...(followTopicId !== undefined ? { followTopicId } : {}),
        images: outboundImages,
        imagesDigest,
        fixedMessageId: record.messageId,
        deferUncertainFailure: true,
        augmentSent: async (sentDoc: ChoicesDoc, sentCards: StoredChoiceCard[], _subs: ChoiceSubmission[], at: number) => {
          const fresh = await refreshAgent(agentId);
          if (!fresh) return undefined;
          const docs = readDocs(fresh.metadata, agentId);
          if (!docs.qa || docs.qa.archivedAt !== null) return undefined;
          const applied = applyBatchQaState(docs.qa, new Set(sentCards.map(card => card.cardId)), sentDoc, cursor, at);
          capturedDoc = applied.doc;
          capturedRevision = applied.topicRevision;
          const patch: Record<string, unknown> = qaPersistencePatch(agentId, applied.doc, docs.outbox, docs.legacyOutboxKey);
          try {
            const ledger = readQaImageSubmissions(fresh.metadata, agentId);
            const existing = findQaImageSubmission(ledger, record.submissionId);
            if (existing && existing.messageId === record.messageId && existing.status !== "sent") {
              const sentRecord: QaImageSubmissionRecord = { ...existing, status: "sent", updatedAt: at };
              delete sentRecord.failureReason;
              patch[QA_IMAGE_SUBMISSIONS_METADATA_KEY] = putQaImageSubmission(ledger, sentRecord, at);
            }
          } catch (error) {
            warn(`带图卡片终态账本更新失败：${sanitizeText(error)}`);
          }
          return patch;
        },
        augmentFailed: async (_failedDoc: ChoicesDoc, _failedCards: StoredChoiceCard[], _subs: ChoiceSubmission[], at: number) => {
          try {
            const fresh = await refreshAgent(agentId);
            if (!fresh) return undefined;
            const ledger = readQaImageSubmissions(fresh.metadata, agentId);
            const existing = findQaImageSubmission(ledger, record.submissionId);
            if (!existing || existing.messageId !== record.messageId || existing.status !== "pending") return undefined;
            const failedRecord: QaImageSubmissionRecord = { ...existing, status: "failed", updatedAt: at, failureReason: "host_rejected" };
            return { [QA_IMAGE_SUBMISSIONS_METADATA_KEY]: putQaImageSubmission(ledger, failedRecord, at) };
          } catch (error) {
            warn(`带图卡片失败终态账本更新失败：${sanitizeText(error)}`);
            return undefined;
          }
        },
      };
      let outcome: ChoiceBatchOutcome;
      const inflightKey = `${agentId}\u0000${record.submissionId}`;
      cardImageInflight.add(inflightKey);
      try {
        outcome = await outboxWorker.runExclusive(agentId, () => directFn(agentId, normalizedCards, rawInputText, hooks));
      } catch (error) {
        await markImageSubmissionFailed(agentId, record.submissionId, record.messageId);
        return { ok: false, code: "SEND_FAILED", error: sanitizeText(error instanceof Error ? error.message : error) };
      } finally {
        cardImageInflight.delete(inflightKey);
      }
      if (outcome?.ok === true && outcome.delivery === "sent") {
        let doc: QaDoc | null = capturedDoc;
        if (!doc) doc = await readFreshQaDoc(agentId);
        return imageBatchReceipt(agentId, doc, outcome.messageId, capturedDoc ? capturedRevision : undefined, "sent", record.submissionId);
      }
      if (outcome?.delivery === "unknown") {
        return await unknownImageReceipt(agentId, outcome.messageId ?? record.messageId, record.submissionId);
      }
      // Only a deterministic rejection reaches here; uncertain outcomes were mapped to "unknown" above.
      await markImageSubmissionFailed(agentId, record.submissionId, record.messageId);
      return { ok: false, code: "SEND_FAILED", error: sanitizeText(outcome?.error ?? "图片消息发送失败，请重试") };
    } catch (error) {
      if (error instanceof QaCodeError) return { ok: false, code: error.code, error: sanitizeText(error.message) };
      return { ok: false, code: "INTERNAL", error: sanitizeText(error) };
    }
  };

  const submitBatchInner = async (agentId: string, input: Extract<QaControlInput, { action: "submit_batch" }>): Promise<QaControlOutput> => {
    if (input.images && input.images.length > 0) return await submitBatchWithImages(agentId, input, input.images);
    const cursor = input.consumeUnreadUpToSeq;
    const inputText = typeof input.text === "string" && input.text.trim().length > 0 ? input.text : undefined;
    const followTopicId = inputText !== undefined ? await resolveFocusFollowTopicId(agentId, input.cards.map(c => c.cardId), now()) : undefined;
    if (input.cards.length === 0) {
      // R184: pure Q&A reply / annotations use the exact same durable first-phase acceptance + background FIFO.
      if (inputText === undefined) return { ok: false, code: "INVALID_INPUT", error: "批量提交至少需要一张已填卡片或非空补充正文" };
      if (!paseoRef || disposed) return { ok: false, code: "UNAVAILABLE", error: "问答面板插件不可用" };
      const baseMessageId = choiceBatchSubmitMessageId(agentId, [], inputText, followTopicId);
      const payloadHash = sha256Hex(inputText);
      const recoveryKey = recoveryIntentKey(input.recovery);
      try {
        const result = await tx.run(agentId, async t => {
          const snap = await refreshAgent(agentId);
          if (!snap) throw new QaCodeError("NOT_FOUND", "会话不存在");
          const docs = readDocs(snap.metadata, agentId);
          const stored = docs.qa;
          if (!stored) throw new QaCodeError("NOT_FOUND", "问答事项不存在");
          if (stored.archivedAt !== null) throw new QaCodeError("ARCHIVED", "会话问答已归档");
          const outbox = docs.outbox;
          // Identical payload replay: merge a still-queued duplicate / rapid double-click only while its consumed
          // topics are still in exactly that consumed state. A new unread round or later deliberate identical text
          // is a fresh intent and is never swallowed by a stale sent job.
          const existingActive = outbox?.jobs.find(job => {
            if (job.kind !== "text") return false;
            const sameWirePayload = job.payloadHash === payloadHash;
            const sameRecoveryIntent = recoveryKey !== undefined && recoveryIntentKey(job.recovery) === recoveryKey;
            if (!sameWirePayload && !sameRecoveryIntent) return false;
            if (!pureTextConsumptionStillMatches(job, stored)) return false;
            if (job.status === "queued") return true;
            return job.status === "sent" && wasRecentlySentTextReplay(agentId, job);
          });
          if (existingActive) {
            const atExisting = now();
            return {
              kind: "existing" as const, job: existingActive, doc: stored,
              revision: Math.max(1, ...Object.values(stored.topics).map(topic => topic.revision)),
              effective: effectiveReviewOfDoc(stored, atExisting), changed: false,
            };
          }
          // Manual identical retry after terminal failure REUSES the failed job's messageId + submittedAt + payload,
          // so a timed-out old transport that resolves late can never make the host deliver the same text twice
          // under two different idempotency keys. A genuinely new identical message (no failed job) after an older
          // sent job still gets a fresh collision-safe suffix.
          const existingIds = new Set((outbox?.jobs ?? []).map(job => job.messageId));
          const latestSameIntent = [...(outbox?.jobs ?? [])].reverse().find(job =>
            job.kind === "text" && (job.payloadHash === payloadHash || (recoveryKey !== undefined && recoveryIntentKey(job.recovery) === recoveryKey)));
          const retryFailed = latestSameIntent?.status === "failed" ? latestSameIntent : undefined;
          let messageId: string;
          let queuedPayloadText: string;
          let submittedAt: number;
          let effectiveFollowTopicId = followTopicId;
          if (retryFailed) {
            messageId = retryFailed.messageId;
            // Same idempotency key MUST carry the original persisted bytes. This matters for annotations: their
            // formatted text embeds a random batch id, so a rehydrated retry would otherwise change the payload under
            // the reused key and the host would reject it as agent_request_key_conflict. An edited raw input yields a
            // different recoveryKey above and therefore a fresh key/payload instead.
            queuedPayloadText = retryFailed.queuedPayloadText;
            submittedAt = retryFailed.submittedAt;
            effectiveFollowTopicId = retryFailed.followTopicId ?? followTopicId;
          } else {
            messageId = baseMessageId;
            let suffixSeq = (outbox?.nextSeq ?? 0) + 1;
            while (existingIds.has(messageId)) {
              messageId = `${baseMessageId}-r-${suffixSeq}`;
              suffixSeq += 1;
            }
            queuedPayloadText = inputText;
            submittedAt = now();
          }
          const wirePayloadHash = sha256Hex(queuedPayloadText);
          const at = now();
          const previousReadUpToSeq = qaReadUpToSeq(stored);
          const applied = applyBatchQaState(stored, new Set<string>(), null, cursor, at);
          const nextDoc = applied.changed ? applied.doc : stored;
          const appended = appendOutboxJob(outbox, agentId, {
            kind: "text", messageId, queuedPayloadText, createdAt: at, submittedAt,
            cardIds: [], ...(cursor !== undefined ? { consumeUnreadUpToSeq: cursor } : {}),
            previousReadUpToSeq, appliedReadUpToSeq: qaReadUpToSeq(applied.doc),
            ...(effectiveFollowTopicId !== undefined ? { followTopicId: effectiveFollowTopicId } : {}), payloadHash: wirePayloadHash, topicEffects: applied.effects,
            // M1: capture even when applied.effects is empty so queued/sent merges can detect later assistant progress.
            replayProgressFingerprint: pureTextProgressFingerprint(nextDoc),
            ...(input.recovery !== undefined ? { recovery: input.recovery } : {}),
          });
          const patch = qaPersistencePatch(agentId, nextDoc, appended.doc, docs.legacyOutboxKey, qaOutboxAdmissionReserve(appended.doc));
          await t.write(patch);
          return {
            kind: "new" as const, job: appended.job, doc: nextDoc,
            changed: applied.changed, revision: applied.topicRevision, effective: effectiveReviewOfDoc(applied.doc, at),
          };
        });
        if (result.kind === "new" && result.changed && !disposed) scheduleExpiry(agentId, result.doc);
        if (result.job.status === "queued") outboxWorker.wake(agentId);
        const at = now();
        const effective = result.effective;
        const nextTopicId = pickNextActionable(result.doc, at);
        return {
          ok: true, action: "submit_batch", messageId: result.job.messageId,
          delivery: result.job.status === "sent" ? "sent" : "queued",
          remainingActionable: effective.actionableCount, topicRevision: result.revision,
          ...(nextTopicId !== null ? { nextTopicId } : {}),
        };
      } catch (error) {
        if (error instanceof QaCodeError) return { ok: false, code: error.code, error: sanitizeText(error.message) };
        return { ok: false, code: "INTERNAL", error: sanitizeText(error) };
      }
    }
    const submitBatchFn = options.submitBatchCards;
    if (!submitBatchFn) return { ok: false, code: "UNAVAILABLE", error: "确认卡片批量提交服务尚未就绪" };
    if (disposed) return { ok: false, code: "UNAVAILABLE", error: "问答面板插件已停止" };
    let capturedDoc: QaDoc | null = null;
    let capturedRevision = 1;
    const hooks: ChoiceBatchStageHooks = {
      ...(followTopicId !== undefined ? { followTopicId } : {}),
      augmentStageOne: async (recordedDoc, recordedCards, submissions, _serviceAt) => {
        const at = now();
        const fresh = await refreshAgent(agentId);
        if (!fresh) throw new QaCodeError("NOT_FOUND", "会话不存在");
        const docs = readDocs(fresh.metadata, agentId);
        const { qa, outbox } = docs;
        if (!qa) throw new QaCodeError("NOT_FOUND", "问答事项不存在");
        if (qa.archivedAt !== null) throw new QaCodeError("ARCHIVED", "会话问答已归档");
        const work = normalizeForNow(qa, at).doc;
        for (const card of recordedCards) {
          if (!recordedDoc.cards[card.cardId]) throw new QaCodeError("NOT_FOUND", `待确认卡片 ${card.cardId} 不存在`);
          let bound = false;
          for (const topic of Object.values(work.topics)) {
            if (topic.awaiting !== null && topic.awaiting.expiresAt > at && topic.awaiting.cardIds.includes(card.cardId)) { bound = true; break; }
          }
          if (!bound) throw new QaCodeError("NOT_FOUND", `待确认卡片 ${card.cardId} 不存在或不属于待处理事项`);
        }
        const previousReadUpToSeq = qaReadUpToSeq(qa);
        const applied = applyBatchQaState(qa, new Set(recordedCards.map(card => card.cardId)), recordedDoc, cursor, at);
        const payloadText = submissions[0]?.queuedPayloadText;
        const messageId = submissions[0]?.messageId;
        if (!payloadText || !messageId || submissions.some(submission => submission.messageId !== messageId || !submission.queuedPayloadText)) {
          throw new QaCodeError("INTERNAL", "队列受理缺少精确 messageId/待发载荷");
        }
        // Attach compact watermark snapshots to the shared submission objects before the single metadata write.
        const snapshot = applied.effects.map(effect => ({
          topicId: effect.topicId, previous: effect.previousWatermark, applied: effect.appliedWatermark,
        }));
        for (const submission of submissions) {
          submission.queuedWatermarkSnapshot = snapshot.map(item => ({ ...item }));
        }
        const appended = appendOutboxJob(outbox, agentId, {
          kind: "cards", messageId, queuedPayloadText: payloadText,
          createdAt: at, submittedAt: submissions[0]!.submittedAt,
          cardIds: recordedCards.map(card => card.cardId),
          ...(cursor !== undefined ? { consumeUnreadUpToSeq: cursor } : {}),
          previousReadUpToSeq, appliedReadUpToSeq: qaReadUpToSeq(applied.doc),
          ...(followTopicId !== undefined ? { followTopicId } : {}),
          payloadHash: sha256Hex(payloadText), topicEffects: applied.effects,
          ...(input.recovery !== undefined ? { recovery: input.recovery } : {}),
        });
        capturedDoc = applied.doc;
        capturedRevision = applied.topicRevision;
        return qaPersistencePatch(agentId, applied.doc, appended.doc, docs.legacyOutboxKey, qaOutboxAdmissionReserve(appended.doc));
      },
    };
    let outcome: ChoiceQueuedBatchOutcome;
    try {
      outcome = await submitBatchFn(agentId, input.cards.map(card => ({
        cardId: card.cardId, actionId: card.actionId, selectedIds: card.selectedIds,
        ...(card.note !== undefined ? { note: card.note } : {}),
      })), inputText, hooks);
    } catch (error) {
      return mapSubmitError(error, agentId, "");
    }
    if (!outcome || outcome.ok !== true || (outcome.delivery !== "queued" && outcome.delivery !== "sent")) {
      return { ok: false, code: "SEND_FAILED", error: "批量提交未能持久受理，请重试" };
    }
    if (outcome.delivery === "queued") outboxWorker.wake(agentId);
    let doc: QaDoc | null = capturedDoc;
    if (!doc) {
      const fresh = await refreshAgent(agentId);
      if (fresh) { try { doc = readDocs(fresh.metadata, agentId).qa; } catch { doc = null; } }
    }
    const at = now();
    if (doc) scheduleExpiry(agentId, doc);
    const effective = doc ? effectiveReviewOfDoc(doc, at) : ({ actionableCount: 0 } as EffectiveReview);
    const nextTopicId = doc ? pickNextActionable(doc, at) : null;
    const topicRevision = capturedDoc ? capturedRevision : Math.max(1, ...Object.values(doc?.topics ?? {}).map(t => t.revision));
    return {
      ok: true, action: "submit_batch", messageId: outcome.messageId, delivery: outcome.delivery,
      remainingActionable: effective.actionableCount, topicRevision,
      ...(nextTopicId !== null ? { nextTopicId } : {}),
    };
  };

  /**
   * R174 r3 audit #8: unified per-agent single-flight at the submit_batch entry (before the cards.length===0
   * branch). Identical concurrent double-click shares one promise/sendPrompt; a different in-flight payload is
   * clearly rejected with BUSY instead of racing or double-sending.
   */
  const submitBatch = (agentId: string, input: Extract<QaControlInput, { action: "submit_batch" }>): Promise<QaControlOutput> => {
    const key = batchFlightKey(input);
    const active = batchSingleFlight.get(agentId);
    if (active) {
      if (active.key === key) return active.promise;
      return Promise.resolve({ ok: false, code: "BUSY", error: "上一批问答提交仍在处理中，请稍候再试" });
    }
    const promise = submitBatchInner(agentId, input).finally(() => {
      const current = batchSingleFlight.get(agentId);
      if (current && current.promise === promise) batchSingleFlight.delete(agentId);
    });
    batchSingleFlight.set(agentId, { key, promise });
    return promise;
  };

  const followUpSingle = async (agentId: string, input: Extract<QaControlInput, { action: "follow_up" }>): Promise<QaControlOutput> => {
    const rawText = input.text;
    if (typeof rawText !== "string" || rawText.trim().length === 0) return { ok: false, code: "INVALID_INPUT", error: "追问内容不能为空" };
    if (Array.from(rawText).length > 8000) return { ok: false, code: "INVALID_INPUT", error: "追问内容过长（最多 8000 字）" };
    const paseo = paseoRef;
    if (!paseo || disposed) return { ok: false, code: "UNAVAILABLE", error: "问答面板插件不可用" };
    // 幂等：同 clientRequestId 已成功受理则直接返回同一 messageId，不重复发送
    const requestTextHash = sha256Hex(rawText);
    let messageId = qaFollowupMessageId(input.topicId, safeUuidSuffix(input.clientRequestId ?? randomUUID()));
    if (input.clientRequestId) {
      try {
        const existing = await archive.findOutboundByClientRequestId(agentId, input.topicId, input.clientRequestId);
        if (existing) {
          // R145-r3 D5 双保险：同 clientRequestId 仅正文哈希完全一致才允许幂等回放；不同正文绝不返回旧成功回执。
          if (existing.textHash !== requestTextHash) {
            return { ok: false, code: "IDEMPOTENCY_CONFLICT", error: "同一请求号已用于不同追问正文，请重新提交新草稿" };
          }
          messageId = existing.messageId;
          if (existing.status === "sent") {
            const snap = await refreshAgent(agentId);
            let doc: QaDoc | null = null;
            if (snap) { try { doc = readDocs(snap.metadata, agentId).qa; } catch { doc = null; } }
            const at = now();
            const topic = doc?.topics[input.topicId];
            return {
              ok: true, action: "follow_up", messageId: existing.messageId, topicRevision: topic?.revision ?? (at > 0 ? 1 : 1),
              remainingActionable: doc ? effectiveReviewOfDoc(doc, at).actionableCount : 0,
              ...(doc && pickNextActionable(doc, at) ? { nextTopicId: pickNextActionable(doc, at)! } : {}),
            };
          }
          if (existing.status === "unknown" || existing.status === "pending") {
            return { ok: false, code: "SEND_UNKNOWN", error: "上一条追问送达状态尚未确认，不会重复发送" };
          }
          // failed：允许同 messageId 幂等重试
        }
      } catch { /* journal unavailable → proceed */ }
    }
    let compensation: Compensation | undefined;
    let followReceipt: { topicRevision: number; doc: QaDoc } | undefined;
    try {
      followReceipt = await tx.run(agentId, async t => {
        const snap = await refreshAgent(agentId);
        if (!snap) throw new QaCodeError("NOT_FOUND", "会话不存在");
        const docs = readDocs(snap.metadata, agentId);
        const stored = docs.qa;
        if (!stored || !Object.hasOwn(stored.topics, input.topicId)) throw new QaCodeError("NOT_FOUND", "问答事项不存在");
        if (stored.archivedAt !== null) throw new QaCodeError("ARCHIVED", "会话问答已归档");
        const at = now();
        const normalized = normalizeForNow(stored, at);
        const work = normalized.doc;
        const prevTopic = work.topics[input.topicId]!;
        const prevStoredTopic = stored.topics[input.topicId]!;
        // R169-r2 SWV085-R169-01: explicit opt-in for a regular follow-up sent while a choice card is
        // still awaiting. Keep the unresolved card and topic.awaiting intact so the user's draft can
        // still be submitted; omitted/false keeps the historical answered_in_chat contract.
        const preservePending = input.preservePending === true && prevTopic.awaiting !== null;
        let nextChoices: ChoicesDoc | null = docs.choices ? { ...docs.choices, cards: { ...docs.choices.cards }, updatedAt: Math.max(at, docs.choices.updatedAt) } : null;
        let choicesChanged = false;
        const resolvedCardIds: string[] = [];
        if (!preservePending && prevStoredTopic.awaiting) {
          for (const cardId of prevStoredTopic.awaiting.cardIds) {
            const c = nextChoices?.cards[cardId];
            if (c && !c.submission && c.resolved == null) {
              nextChoices!.cards[cardId] = { ...c, resolved: { at, reason: "answered_in_chat" } };
              resolvedCardIds.push(cardId);
              choicesChanged = true;
            }
          }
        }
        const updated = Math.max(at, work.updatedAt + 1, prevTopic.updatedAt + 1);
        const nextTopic: QaTopic = preservePending
          ? { ...prevTopic, awaiting: prevTopic.awaiting, revision: prevTopic.revision + 1, updatedAt: updated }
          : {
              ...prevTopic, awaiting: null, unreadAssistant: false, settledAt: at,
              revision: prevTopic.revision + 1, updatedAt: updated,
            };
        const topics = { ...work.topics, [input.topicId]: nextTopic };
        let nextQa: QaDoc = { ...work, topics, revision: work.revision + 1, updatedAt: Math.max(updated, work.updatedAt + 1) };
        nextQa.readUpToSeq = nextQaReadUpToSeqPrefix(nextQa);
        nextQa.review = deriveReview(nextQa, nextQa.updatedAt, work.review.alertRevision);
        nextQa = evictProcessed(nextQa, at);
        nextQa.review = deriveReview(nextQa, nextQa.updatedAt, work.review.alertRevision);
        assertQaDocSize(nextQa);
        const validated = validateWorkingQaDoc(nextQa);
        const patch: Record<string, unknown> = qaPersistencePatch(agentId, validated, docs.outbox, docs.legacyOutboxKey);
        if (choicesChanged && nextChoices) patch[CHOICES_METADATA_KEY] = choicesDocSchema.parse(nextChoices);
        await t.write(patch);
        compensation = {
          previousAwaiting: prevStoredTopic.awaiting ? { cardIds: [...prevStoredTopic.awaiting.cardIds], expiresAt: prevStoredTopic.awaiting.expiresAt } : null,
          previousUnread: prevStoredTopic.unreadAssistant,
          previousSettledAt: prevStoredTopic.settledAt,
          resolvedAt: at,
          resolvedCardIds,
          topicRevision: validated.topics[input.topicId]!.revision,
          hadAwaiting: prevStoredTopic.awaiting !== null,
          ...(preservePending ? { preservedAwaiting: true } : {}),
        };
        return { topicRevision: validated.topics[input.topicId]!.revision, doc: validated };
      });
    } catch (error) {
      if (error instanceof QaCodeError) return { ok: false, code: error.code, error: sanitizeText(error.message), ...(error.currentMeta ? { currentMeta: error.currentMeta } : {}) };
      return { ok: false, code: "INTERNAL", error: sanitizeText(error) };
    }
    try {
      await archive.recordOutbound(agentId, {
        messageId, topicId: input.topicId, ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
        textHash: sha256Hex(rawText), status: "pending", createdAt: now(),
      });
    } catch (error) { warn("追问路由 journal 写入失败（非致命）", error); }
    let sendError: unknown = undefined;
    try {
      await paseo.agents.ref(agentId).send(rawText, { messageId, activeTurnBehavior: "queue" });
    } catch (error) {
      sendError = error;
    }
    if (sendError !== undefined) {
      let treatAsDelivered = false;
      let unknown = false;
      if (isUncertainHostSendError(sendError)) {
        const probe = await probeChoiceTimelineDelivery(paseo, agentId, messageId).catch(() => ({ status: "unknown" as const, error: sendError }));
        if (probe.status === "delivered" || probe.status === "queued") treatAsDelivered = true;
        else if (probe.status === "unknown") unknown = true;
      }
      if (!treatAsDelivered) {
        if (unknown) {
          try { await archive.updateOutbound(agentId, messageId, { status: "unknown" }); } catch { /* ignore */ }
          return { ok: false, code: "SEND_UNKNOWN", error: "追问送达状态未确认，请稍后核对，不会重复发送" };
        }
        // 确定未受理：补偿恢复“已处理”前状态（尽量保留原 awaiting/unread）
        try {
          await compensateFollowUp(agentId, input.topicId, messageId, rawText, compensation!);
          await archive.updateOutbound(agentId, messageId, { status: "failed" });
        } catch (compError) {
          warn("追问失败补偿写回异常（非致命）", compError);
        }
        warn("追问发送失败（已补偿恢复待处理状态）", sendError);
        return { ok: false, code: "SEND_FAILED", error: sanitizeText(sendError) };
      }
    }
    try { await archive.updateOutbound(agentId, messageId, { status: "sent" }); } catch { /* ignore */ }
    const at = now();
    const effective = effectiveReviewOfDoc(followReceipt!.doc, at);
    const nextTopicId = pickNextActionable(followReceipt!.doc, at);
    if (!disposed) scheduleExpiry(agentId, followReceipt!.doc);
    return {
      ok: true, action: "follow_up", messageId, topicRevision: followReceipt!.topicRevision,
      remainingActionable: effective.actionableCount, ...(nextTopicId !== null ? { nextTopicId } : {}),
    };
  };

  const followUp = async (agentId: string, input: Extract<QaControlInput, { action: "follow_up" }>): Promise<QaControlOutput> => {
    if (!input.clientRequestId) return followUpSingle(agentId, input);
    const key = `${agentId}\u0000${input.topicId}\u0000${input.clientRequestId}`;
    const existing = followUpInflight.get(key);
    if (existing) return existing;
    const task = followUpSingle(agentId, input);
    followUpInflight.set(key, task);
    try { return await task; } finally { if (followUpInflight.get(key) === task) followUpInflight.delete(key); }
  };

  const compensateFollowUp = async (agentId: string, topicId: string, messageId: string, rawText: string, comp: Compensation): Promise<void> => {
    await tx.run(agentId, async t => {
      const snap = await refreshAgent(agentId);
      if (!snap) return;
      const docs = readDocs(snap.metadata, agentId);
      if (!docs.qa || !Object.hasOwn(docs.qa.topics, topicId) || docs.qa.archivedAt !== null) return;
      const at = now();
      // R145-r2 D2：补偿写回前同样先归一化已到期 awaiting，再做 schema/提交。
      const work = normalizeForNow(docs.qa, at).doc;
      const current = work.topics[topicId]!;
      // 若期间已有新回合提交/推进，则不再用旧快照覆盖新状态
      if (current.revision !== comp.topicRevision) return;
      let nextChoices: ChoicesDoc | null = docs.choices ? { ...docs.choices, cards: { ...docs.choices.cards }, updatedAt: Math.max(at, docs.choices.updatedAt) } : null;
      let choicesChanged = false;
      const restoredCards: string[] = [];
      if (comp.previousAwaiting) {
        for (const cardId of comp.previousAwaiting.cardIds) {
          const c = nextChoices?.cards[cardId];
          if (!c) continue;
          if (comp.preservedAwaiting) {
            // The original transaction never touched this card: it is already pending again exactly once.
            if (!c.submission && c.resolved == null) restoredCards.push(cardId);
            continue;
          }
          if (c.submission || c.resolved == null) continue;
          if (c.resolved.reason === "answered_in_chat" && c.resolved.at === comp.resolvedAt) {
            nextChoices!.cards[cardId] = { ...c, resolved: null };
            restoredCards.push(cardId);
            choicesChanged = true;
          } else {
            restoredCards.push(cardId);
          }
        }
      }
      const expiresAt = comp.previousAwaiting?.expiresAt ?? 0;
      const awaiting = comp.previousAwaiting && restoredCards.length > 0 && expiresAt > at
        ? { cardIds: restoredCards, expiresAt }
        : null;
      const unreadAssistant = comp.previousUnread;
      const settledAt = awaiting !== null || unreadAssistant ? null : (comp.previousSettledAt ?? at);
      const updated = Math.max(at, work.updatedAt + 1, current.updatedAt + 1);
      const nextTopic: QaTopic = { ...current, awaiting, unreadAssistant, settledAt, revision: current.revision + 1, updatedAt: updated };
      const topics = { ...work.topics, [topicId]: nextTopic };
      let nextQa: QaDoc = { ...work, topics, revision: work.revision + 1, updatedAt: Math.max(updated, work.updatedAt + 1) };
      nextQa.review = deriveReview(nextQa, nextQa.updatedAt, work.review.alertRevision);
      assertQaDocSize(nextQa);
      const validated = validateWorkingQaDoc(nextQa);
      const patch: Record<string, unknown> = qaPersistencePatch(agentId, validated, docs.outbox, docs.legacyOutboxKey);
      if (choicesChanged && nextChoices) patch[CHOICES_METADATA_KEY] = choicesDocSchema.parse(nextChoices);
      await t.write(patch);
      scheduleExpiry(agentId, validated);
      void messageId; void rawText;
    });
  };

  const reconcilePendingImageAction = async (
    agentId: string,
    input: Extract<QaControlInput, { action: "reconcile_pending_image" }>,
  ): Promise<QaControlOutput> => {
    const snap = await refreshAgent(agentId);
    if (!snap) return { ok: false, code: "NOT_FOUND", error: "会话不存在" };
    const docs = readDocs(snap.metadata, agentId);
    if (!docs.qa) return { ok: false, code: "NOT_FOUND", error: "问答事项不存在" };
    if (docs.qa.archivedAt !== null) return { ok: false, code: "ARCHIVED", error: "会话问答已归档" };
    const res = await reconcilePendingImageSubmissions(agentId, {
      targetSubmissionId: input.submissionId,
      abandon: input.mode === "abandon",
    });
    if (res.targetStatus === "missing") {
      return { ok: false, code: "NOT_FOUND", error: "未找到对应的待确认带图提交记录" };
    }
    if (res.targetStatus === "busy") {
      return { ok: false, code: "BUSY", error: "该条带图提交仍在发送中，请等待结果或超时后再操作" };
    }
    const doc = res.doc ?? docs.qa;
    const at = now();
    const effective = effectiveReviewOfDoc(doc, at);
    const nextTopicId = pickNextActionable(doc, at);
    const topicRevision = Math.max(1, ...Object.values(doc.topics).map(topic => topic.revision));
    const delivery = res.targetStatus === "sent" ? "sent" : res.targetStatus === "failed" ? "failed" : "unknown";
    return {
      ok: true,
      action: "reconcile_pending_image",
      delivery,
      submissionId: input.submissionId,
      ...(res.targetRecord?.messageId ? { messageId: res.targetRecord.messageId } : {}),
      topicRevision,
      remainingActionable: effective.actionableCount,
      ...(nextTopicId !== null ? { nextTopicId } : {}),
    };
  };

  const control = async (rawInput: QaControlInput, context: PluginHandlerContext): Promise<QaControlOutput> => {
    if (disposed) return { ok: false, code: "UNAVAILABLE", error: "问答面板插件已停止" };
    const parsed = qaControlInputSchema.safeParse(rawInput);
    if (!parsed.success) return { ok: false, code: "INVALID_INPUT", error: sanitizeText(parsed.error.issues.map(i => `${i.path.join(".") || "input"}: ${i.message}`).join("；")) };
    const input = parsed.data;
    if (input.action === "follow_up" && (input.text.trim().length === 0 || Array.from(input.text).length > 8000)) {
      return { ok: false, code: "INVALID_INPUT", error: "追问内容为空或超过 8000 字" };
    }
    const target = await guardQaControlTarget(context.paseo, input.agentId);
    if (!target.ok) {
      const code: QaErrorCode = /归档/.test(target.error) ? "ARCHIVED" : "NOT_FOUND";
      return { ok: false, code, error: target.error };
    }
    try {
      if (input.action === "get_topic") return await getTopic(input.agentId, input.topicId, input.cursor, context);
      if (input.action === "refresh_topic") return await refreshTopic(input.agentId, input.topicId);
      if (input.action === "mark_read") return await markRead(input.agentId, input.topicId, input.expectedRevision);
      if (input.action === "submit_choice") return await submitChoice(input.agentId, input);
      if (input.action === "submit_batch") return await submitBatch(input.agentId, input);
      if (input.action === "reconcile_pending_image") return await reconcilePendingImageAction(input.agentId, input);
      return await followUp(input.agentId, input);
    } catch (error) {
      if (error instanceof QaCodeError) {
        return { ok: false, code: error.code, error: sanitizeText(error.message), ...(error.currentMeta ? { currentMeta: error.currentMeta } : {}) };
      }
      return { ok: false, code: "INTERNAL", error: sanitizeText(error) };
    }
  };

  /* ------------------------------- RPC: image read ------------------------------- */

  const imageRead = async (rawInput: QaImageReadInput, context: PluginHandlerContext): Promise<QaImageReadOutput> => {
    if (disposed) return { ok: false, code: "NOT_FOUND" };
    const parsed = qaImageReadInputSchema.safeParse(rawInput);
    if (!parsed.success) return { ok: false, code: "NOT_FOUND" };
    const input = parsed.data;
    const target = await guardQaControlTarget(context.paseo, input.agentId);
    if (!target.ok) return { ok: false, code: "NOT_FOUND" };
    const snap = await refreshAgent(input.agentId);
    if (!snap) return { ok: false, code: "NOT_FOUND" };
    let docs: Docs;
    try { docs = readDocs(snap.metadata, input.agentId); } catch { return { ok: false, code: "NOT_FOUND" }; }
    if (docs.dirty || docs.legacyOutboxKey) await healQaPersisted(input.agentId);
    if (!docs.qa || !Object.hasOwn(docs.qa.topics, input.topicId)) return { ok: false, code: "NOT_FOUND" };
    const topicForRead = docs.qa.topics[input.topicId]!;
    // R145-r2 D7：与 get_topic 共用同一解析路径——归档存在旧轮次但新轮次写穿缺失时也回源时间线（只读），
    // 严格按 topic.turnIds 裁剪，绝不因旧归档文件存在而让已展示的新图 NOT_FOUND。
    const { effectiveTopic: archivedTopic } = await resolveEffectiveTopic(input.agentId, topicForRead, { writeThrough: false });
    if (!archivedTopic) return { ok: false, code: "NOT_FOUND" };
    const rendered = renderArchivedTopic(archivedTopic, docs.choices?.cards);
    const source = rendered.imageSources.find(s => s.turnId === input.turnId && s.blockIndex === input.block && s.turnId === input.turnId);
    if (!source) return { ok: false, code: "NOT_FOUND" };
    // 校验 block 确实是 image 块（防伪造位置指向文本）
    const round = rendered.rounds.find(r => r.turnId === input.turnId);
    const block = round?.blocks[input.block];
    if (!round || !block || block.kind !== "image") return { ok: false, code: "NOT_FOUND" };
    if (source.source.kind === "attachment") {
      return await readSafeRasterImage({ path: source.source.path, trustedAttachment: true });
    }
    const decoded = decodeLocalImageDestination(source.source.dest);
    if (!decoded.ok) return { ok: false, code: "NOT_ALLOWED" };
    const cwd = typeof snap.agent.cwd === "string" && snap.agent.cwd.length > 0 ? snap.agent.cwd : undefined;
    return await readSafeRasterImage({ path: decoded.path, roots: trustedQaImageRoots(cwd, trustedImageHome) });
  };

  /* ------------------------------- wiring / dispose ------------------------------- */

  /** R162：仅交互式顶层根会话附着 mark_qa_topic 与精简规范；与 request_user_choices 同口径，执行前另有实时硬拦截。 */
  const openBefore = async ({ request }: { request: PluginSessionOpenRequest }): Promise<Record<string, unknown> | undefined> => {
    if (disposed || !shouldInjectChoiceTools(request)) return;
    const disabled = new Set(request.capabilities?.disabledTools ?? []);
    const tools = request.capabilities?.tools === false
      ? []
      : createQaMarkTools((_paseo, agentId, input) => stageMark(agentId, input)).filter(tool => !disabled.has(tool.name));
    const prompt = request.capabilities?.appendSystemPrompt === false
      ? undefined
      : buildQaMarkPrompt(tools.map(tool => tool.name));
    if (!tools.length && !prompt) return;
    return {
      ...request,
      tools: [...request.tools, ...tools],
      ...(prompt ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), prompt] } : {}),
    };
  };

  const bind = async (paseo: PaseoApi): Promise<void> => {
    paseoRef = paseo;
    try { tx.bind(paseo.agents as any); } catch { /* 已绑定幂等 */ }
  };

  const startRecovery = (paseo: PaseoApi): void => {
    if (disposed) return;
    paseoRef = paseo;
    void recoverAll().catch(error => warn("问答启动恢复扫描失败（非致命）", error));
  };

  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    await outboxWorker.dispose();
    for (const timer of retryTimers.values()) { try { clearTimer(timer); } catch { /* ignore */ } }
    retryTimers.clear();
    retryStates.clear();
    for (const timer of expiryTimers.values()) { try { clearTimer(timer); } catch { /* ignore */ } }
    expiryTimers.clear();
    if (recoveryTimer !== null) { try { clearTimer(recoveryTimer); } catch { /* ignore */ } recoveryTimer = null; }
    const inflight = [...jobs.values()];
    await Promise.allSettled(inflight);
    jobs.clear();
    turnBeforeMemory.clear();
    for (const runtime of pureImageLive.values()) {
      clearPureRuntimeTimer(runtime);
      releasePureRuntimeMemory(runtime);
    }
    pureImageLive.clear();
    cardImageInflight.clear();
    if (ephemeralArchive) { try { rmSync(archiveRoot, { recursive: true, force: true }); } catch { /* best effort */ } }
  };

  const pureImageLiveBufferedBytes = (): number => {
    let total = 0;
    for (const runtime of pureImageLive.values()) {
      total += runtime.text.length;
      for (const image of runtime.images) total += image.data.length + image.mimeType.length;
    }
    return total;
  };

  return { bind, stageChoice, stageMark, openBefore, resolveStaged, reconcileChoices, augmentSingleChoiceSubmitStageOne, onTurnBefore, onTurnAfter, archiveAfter, control, imageRead, recoverAll, recoverAgent, startRecovery, dispose, _internal: { normalizeForNow, evictProcessed, readTurnEntries, pureImageLiveBufferedBytes, reconcilePendingImageSubmissions } };
}

export function createQaV3Server(server: PluginServerContext, options: QaV3Options) {
  const handlers = createQaV3Handlers(options);
  const unhooks = [
    server.addHook("agent.open.before", handlers.openBefore as any),
    server.addHook("agent.turn.before", handlers.onTurnBefore as any),
  ];
  const offAfter = server.addHook("agent.turn.after", handlers.onTurnAfter as any);
  const offArchive = server.addHook("agent.archive.after", handlers.archiveAfter as any);
  server.handle(qaControlRpc, async (input, context) => { await handlers.bind(context.paseo); return handlers.control(input as any, context); });
  server.handle(qaImageReadRpc, async (input, context) => { await handlers.bind(context.paseo); return handlers.imageRead(input as any, context); });
  return async () => {
    for (const unhook of unhooks) unhook();
    offAfter(); offArchive();
    await handlers.dispose();
  };
}
