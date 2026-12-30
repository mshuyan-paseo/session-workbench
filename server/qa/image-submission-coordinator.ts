import { createHash, randomUUID } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  CHOICES_METADATA_KEY,
  choiceBatchSubmitMessageId,
  choiceDeliveryOf,
  choicesDocSchema,
  resolveSupersededChoiceCards,
  type ChoicesDoc,
  type ChoiceResolveReason,
  type ChoiceSubmission,
  type StoredChoiceCard,
} from "../../shared/choices.ts";
import {
  effectiveReviewOfDoc,
  qaSubmitBatchInputSchema,
  type EffectiveReview,
  type QaControlInput,
  type QaControlOutput,
  type QaDoc,
  type QaOutboxDoc,
} from "../../shared/qa-contract.ts";
import { QA_IMAGE_DEFAULT_TEXT, QA_IMAGE_SEND_TIMEOUT_MS, type QaHostImage } from "../../shared/qa-images.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import { isTransientNetworkSendError, isUncertainHostSendError } from "../host-delivery.ts";
import type { MetadataTransactionManager } from "../metadata-tx.ts";
import { probeChoiceTimelineDelivery } from "../choices/delivery-probe.ts";
import { validateChoiceBatchSubmissionInputs, type ChoiceBatchCardInput, type ChoiceBatchOutcome, type ChoiceBatchStageHooks } from "../choices/service.ts";
import type { QaOutboxWorker } from "./outbox.ts";
import {
  QA_IMAGE_SUBMISSIONS_METADATA_KEY,
  QA_IMAGE_TRANSPORT_WATCHDOG_MS,
  findQaImageSubmission,
  putQaImageSubmission,
  readQaImageSubmissions,
  type QaImageSubmissionRecord,
  type QaImageSubmissionsDoc,
} from "./image-submissions.ts";
import { derivePendingSubmissionState, stepPendingSubmissionFsm, type ProbeOutcome } from "./pending-submission-fsm.ts";

type PaseoApi = PluginHandlerContext["paseo"];

export interface ImageSubmissionCoordinatorDocs {
  qa: QaDoc | null;
  choices: ChoicesDoc | null;
  outbox: QaOutboxDoc | null;
  legacyOutboxKey: boolean;
}

export interface ImageSubmissionCoordinatorDeps {
  tx: MetadataTransactionManager;
  outboxWorker: QaOutboxWorker;
  now: () => number;
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  warn: (line: string, error?: unknown) => void;
  getPaseo: () => PaseoApi | undefined;
  isDisposed: () => boolean;
  refreshAgent: (agentId: string) => Promise<{ metadata: Record<string, unknown> } | null>;
  readDocs: (metadata: Record<string, unknown>, agentId: string) => ImageSubmissionCoordinatorDocs;
  applyBatchQaState: (
    doc: QaDoc,
    submittedCardIds: ReadonlySet<string>,
    choicesDoc: ChoicesDoc | null,
    consumeUnreadUpToSeq: number | undefined,
    at: number,
    supersededCardIds?: ReadonlySet<string>,
  ) => { doc: QaDoc; changed: boolean; topicRevision: number };
  qaPersistencePatch: (
    agentId: string,
    doc: QaDoc,
    outbox: QaOutboxDoc | null,
    legacyOutboxKey: boolean,
  ) => Record<string, unknown>;
  scheduleExpiry: (agentId: string, doc: QaDoc) => void;
  pickNextActionable: (doc: QaDoc, at: number) => string | null;
  resolveFocusFollowTopicId: (agentId: string, cardIds: readonly string[], at: number) => Promise<string | undefined>;
  submitBatchCardsDirect?: (
    agentId: string,
    cards: readonly ChoiceBatchCardInput[],
    text: string | undefined,
    hooks: ChoiceBatchStageHooks,
  ) => Promise<ChoiceBatchOutcome>;
  /** 卡片直发唯一在途真相（由 ChoiceService 底层 attempt.finally 驱动，彻底替代旧 cardImageInflight）。 */
  isChoiceBatchInflight?: (agentId: string, messageId: string) => boolean;
  getChoiceBatchStartedAt?: (agentId: string, messageId: string) => number | undefined;
  isChoiceBatchConfirmedPersistPending?: (agentId: string, messageId: string) => boolean;
  markChoiceBatchOrphaned?: (agentId: string, messageId: string) => boolean;
  flushChoiceBatchConfirmed?: (agentId: string, messageId: string) => Promise<boolean>;
  imageSendTimeoutMs?: number;
  imagePendingTtlMs?: number;
}

type PureImageRuntime = {
  key: string;
  agentId: string;
  submissionId: string;
  messageId: string;
  text: string;
  images: QaHostImage[];
  cursor: number | undefined;
  startedAt: number;
  status: "sending" | "unknown" | "sent" | "failed";
  transportSettled: boolean;
  orphaned: boolean;
  commitPending?: { cursor: number | undefined };
  final?: QaControlOutput;
  timer?: unknown;
  releaseLane?: () => void;
  waiters: Set<() => void>;
};

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

const deriveImageSubmissionMessageId = (baseId: string, agentId: string, submissionId: string): string =>
  `${baseId}-s-${sha256Hex(`${agentId}\u0000${submissionId}`).slice(0, 24)}`;

export function hasPendingImageSubmissionMetadata(metadata: Record<string, unknown>, agentId: string): boolean {
  try {
    const ledger = readQaImageSubmissions(metadata, agentId);
    return ledger.submissions.some(record => record.status === "pending");
  } catch {
    return false;
  }
}

export function createImageSubmissionCoordinator(deps: ImageSubmissionCoordinatorDeps) {
  const pureTransports = new Map<string, PureImageRuntime>();
  const imageSendTimeoutMs = typeof deps.imageSendTimeoutMs === "number" && Number.isFinite(deps.imageSendTimeoutMs) && deps.imageSendTimeoutMs > 0
    ? Math.max(1, Math.floor(deps.imageSendTimeoutMs))
    : QA_IMAGE_SEND_TIMEOUT_MS;
  const watchdogMs = typeof deps.imagePendingTtlMs === "number" && Number.isFinite(deps.imagePendingTtlMs) && deps.imagePendingTtlMs > 0
    ? Math.max(imageSendTimeoutMs, Math.floor(deps.imagePendingTtlMs))
    : Math.max(imageSendTimeoutMs, QA_IMAGE_TRANSPORT_WATCHDOG_MS);

  const clearPureTimer = (runtime: PureImageRuntime): void => {
    if (runtime.timer === undefined) return;
    try { deps.clearTimer(runtime.timer); } catch { /* ignore */ }
    runtime.timer = undefined;
  };
  const releasePureMemory = (runtime: PureImageRuntime): void => {
    runtime.images = [];
    runtime.text = "";
  };
  const settlePureWaiters = (runtime: PureImageRuntime): void => {
    const waiters = [...runtime.waiters];
    runtime.waiters.clear();
    for (const resolve of waiters) { try { resolve(); } catch { /* ignore */ } }
  };

  const readFreshQaDoc = async (agentId: string): Promise<QaDoc | null> => {
    const fresh = await deps.refreshAgent(agentId);
    if (!fresh) return null;
    try { return deps.readDocs(fresh.metadata, agentId).qa; } catch { return null; }
  };

  /** v0.8.12 规则 A：绑定 v3 awaiting 的未触碰卡 → superseded；未接管的 legacy 旧卡 → answered_in_chat。 */
  const supersedeReasonForQa = (qa: QaDoc | null | undefined): ((cardId: string) => ChoiceResolveReason) => {
    const bound = new Set<string>();
    for (const topic of Object.values(qa?.topics ?? {})) {
      for (const id of topic.awaiting?.cardIds ?? []) bound.add(id);
    }
    return (cardId: string) => (bound.has(cardId) ? "superseded" : "answered_in_chat");
  };

  /** F-02：只读请求侧候选（兼容早期草稿账本的旧字段别名），绝不把请求集合当实际收口结果。 */
  const requestedSupersedeIdsOf = (record: Pick<QaImageSubmissionRecord, "requestedSupersedeCardIds" | "supersedeCardIds">): string[] =>
    [...new Set(record.requestedSupersedeCardIds ?? record.supersedeCardIds ?? [])];

  const imageBatchReceipt = (
    agentId: string,
    doc: QaDoc | null,
    messageId: string,
    topicRevisionHint?: number,
    delivery: "sent" | "queued" | "unknown" = "sent",
    submissionId?: string,
    resolvedSupersededCardIds?: readonly string[],
  ): QaControlOutput => {
    const at = deps.now();
    if (doc) deps.scheduleExpiry(agentId, doc);
    const effective = doc ? effectiveReviewOfDoc(doc, at) : ({ actionableCount: 0 } as EffectiveReview);
    const nextTopicId = doc ? deps.pickNextActionable(doc, at) : null;
    const topicRevision = topicRevisionHint ?? Math.max(1, ...Object.values(doc?.topics ?? {}).map(topic => topic.revision));
    return {
      ok: true,
      action: "submit_batch",
      messageId,
      delivery,
      remainingActionable: effective.actionableCount,
      topicRevision,
      ...(nextTopicId !== null ? { nextTopicId } : {}),
      ...(submissionId !== undefined ? { submissionId } : {}),
      ...(resolvedSupersededCardIds !== undefined ? { resolvedSupersededCardIds: [...resolvedSupersededCardIds] } : {}),
    };
  };

  const unknownImageReceipt = async (agentId: string, messageId: string, submissionId: string): Promise<QaControlOutput> =>
    imageBatchReceipt(agentId, await readFreshQaDoc(agentId), messageId, undefined, "unknown", submissionId);

  /** 唯一在途查询投影：纯图查 pureTransports，卡片+图直接查 ChoiceService 底层 transportSettled。 */
  const isSubmissionTransportInflight = (
    agentId: string,
    record: Pick<QaImageSubmissionRecord, "kind" | "submissionId" | "messageId">,
  ): boolean => {
    if (record.kind === "cards") {
      return deps.isChoiceBatchInflight?.(agentId, record.messageId) === true;
    }
    const runtime = pureTransports.get(`${agentId}\u0000${record.submissionId}`);
    return Boolean(runtime && !runtime.transportSettled && !runtime.orphaned);
  };

  const isSubmissionConfirmedPersistPending = (
    agentId: string,
    record: Pick<QaImageSubmissionRecord, "kind" | "submissionId" | "messageId">,
  ): boolean => {
    if (record.kind === "cards") {
      return deps.isChoiceBatchConfirmedPersistPending?.(agentId, record.messageId) === true;
    }
    const runtime = pureTransports.get(`${agentId}\u0000${record.submissionId}`);
    return Boolean(runtime && runtime.status === "sent" && runtime.commitPending !== undefined);
  };

  const markTransportOrphaned = (
    agentId: string,
    record: Pick<QaImageSubmissionRecord, "kind" | "submissionId" | "messageId">,
  ): void => {
    if (record.kind === "cards") {
      deps.markChoiceBatchOrphaned?.(agentId, record.messageId);
      return;
    }
    const runtime = pureTransports.get(`${agentId}\u0000${record.submissionId}`);
    if (runtime) {
      runtime.orphaned = true;
      releasePureMemory(runtime);
      clearPureTimer(runtime);
    }
  };

  /**
   * 服务端唯一送达落盘事务（I-5 + S-REV-R191-R2-01 + I-3）：
   * 正常纯图、迟到纯图、对账收敛、孤儿迟到送达全部走此同一事务，原子更新账本 + 仍匹配原 messageId 的卡 + 消费原附带未读游标。
   */
  const commitImageSubmissionSentInTx = async (
    agentId: string,
    record: Pick<QaImageSubmissionRecord, "submissionId" | "messageId" | "kind" | "cardIds" | "consumeUnreadUpToSeq">,
    opts: { cursorOverride?: number; fromOrphan?: boolean } = {},
  ): Promise<{ settled: boolean; doc: QaDoc | null; topicRevision: number; resolvedSupersededCardIds: string[] }> => {
    let settledDoc: QaDoc | null = null;
    let settled = false;
    let topicRevision = 1;
    let resolvedSupersedeIds: string[] = [];
    await deps.tx.run(agentId, async t => {
      const fresh = await deps.refreshAgent(agentId);
      if (!fresh) return;
      const docs = deps.readDocs(fresh.metadata, agentId);
      if (!docs.qa) return;
      if (docs.qa.archivedAt !== null) {
        settledDoc = docs.qa;
        return;
      }
      const ledger = readQaImageSubmissions(fresh.metadata, agentId);
      const existing = findQaImageSubmission(ledger, record.submissionId);
      if (!existing || existing.messageId !== record.messageId) {
        settledDoc = docs.qa;
        return;
      }
      if (existing.status === "sent") {
        settledDoc = docs.qa;
        settled = true;
        return;
      }
      // 非孤儿传输纵深防御：若账本已进入 user_abandoned，绝不静默覆写
      const wasAbandoned = existing.status === "failed"
        && (existing.failureReason === "user_abandoned" || existing.failureReason === "reconcile_timeout");
      if (wasAbandoned && opts.fromOrphan !== true) {
        deps.warn(`拒绝非孤儿路径把已放弃带图提交 ${record.submissionId} 覆写为 sent`);
        settledDoc = docs.qa;
        return;
      }
      const at = deps.now();
      const sentRecord: QaImageSubmissionRecord = {
        ...existing,
        status: "sent",
        updatedAt: at,
        ...(wasAbandoned && opts.fromOrphan === true ? { lateSettledAfterAbandon: true } : {}),
      };
      delete sentRecord.failureReason;
      delete sentRecord.supersedeCardIds;
      const requestedSupersedeIds = requestedSupersedeIdsOf(existing);
      if (requestedSupersedeIds.length > 0) {
        sentRecord.requestedSupersedeCardIds = requestedSupersedeIds;
        sentRecord.resolvedSupersededCardIds = [];
      }
      let nextChoices: ChoicesDoc | null = docs.choices;
      const settledCardIds = new Set<string>();
      if (existing.kind === "cards" && existing.cardIds && existing.cardIds.length > 0 && docs.choices && docs.choices.archivedAt === null) {
        const nextCards = { ...docs.choices.cards };
        let choicesChanged = false;
        for (const cardId of existing.cardIds) {
          const card = nextCards[cardId];
          // 只收敛仍匹配原 messageId 的卡片，绝不覆盖用户放弃后新发起的提交
          if (!card || !card.submission || card.submission.messageId !== existing.messageId) continue;
          if (choiceDeliveryOf(card.submission) === "sent") continue;
          nextCards[cardId] = {
            ...card,
            submission: { ...card.submission, delivery: "sent", sendFailed: false },
          };
          settledCardIds.add(cardId);
          choicesChanged = true;
        }
        if (choicesChanged) {
          nextChoices = choicesDocSchema.parse({
            ...docs.choices,
            updatedAt: Math.max(at, docs.choices.updatedAt + 1),
            cards: nextCards,
          });
        }
      }
      // v0.8.12 规则 A：未触碰卡片与带图提交的 sent 落盘在同一事务里收口为终态（绝不写伪造 submission/selectedIds）。
      if (requestedSupersedeIds.length > 0 && nextChoices && nextChoices.archivedAt === null) {
        const resolved = resolveSupersededChoiceCards(nextChoices, requestedSupersedeIds, at, {
          reasonForCardId: supersedeReasonForQa(docs.qa),
        });
        if (resolved.changed) nextChoices = resolved.doc;
        resolvedSupersedeIds = resolved.resolvedIds;
        sentRecord.resolvedSupersededCardIds = [...resolvedSupersedeIds];
      }
      const patch: Record<string, unknown> = {
        [QA_IMAGE_SUBMISSIONS_METADATA_KEY]: putQaImageSubmission(ledger, sentRecord, at),
      };
      if (nextChoices && nextChoices !== docs.choices) patch[CHOICES_METADATA_KEY] = nextChoices;
      const effectiveCursor = opts.cursorOverride ?? existing.consumeUnreadUpToSeq ?? record.consumeUnreadUpToSeq;
      const applied = deps.applyBatchQaState(docs.qa, settledCardIds, nextChoices, effectiveCursor, at, new Set(resolvedSupersedeIds));
      topicRevision = applied.topicRevision;
      settledDoc = applied.doc;
      if (applied.changed || settledCardIds.size > 0) {
        Object.assign(patch, deps.qaPersistencePatch(agentId, applied.doc, docs.outbox, docs.legacyOutboxKey));
      }
      await t.write(patch);
      settled = true;
    });
    if (settled) {
      const key = `${agentId}\u0000${record.submissionId}`;
      const live = pureTransports.get(key);
      if (live && (live.transportSettled || live.orphaned)) {
        releasePureMemory(live);
        clearPureTimer(live);
        pureTransports.delete(key);
      }
    }
    return { settled, doc: settledDoc, topicRevision, resolvedSupersededCardIds: resolvedSupersedeIds };
  };

  /** 服务端统一失败/放弃落盘事务：同步更新账本与仍匹配原 messageId 的 pending 卡为 send_failed。 */
  const settlePendingImageFailedInTx = async (
    agentId: string,
    record: Pick<QaImageSubmissionRecord, "submissionId" | "messageId" | "kind" | "cardIds">,
    failureReason: "host_rejected" | "reconcile_timeout" | "user_abandoned",
  ): Promise<{ settled: boolean; doc: QaDoc | null }> => {
    let settledDoc: QaDoc | null = null;
    let settled = false;
    await deps.tx.run(agentId, async t => {
      const fresh = await deps.refreshAgent(agentId);
      if (!fresh) return;
      const docs = deps.readDocs(fresh.metadata, agentId);
      let ledger: QaImageSubmissionsDoc;
      try { ledger = readQaImageSubmissions(fresh.metadata, agentId); } catch { return; }
      const existing = findQaImageSubmission(ledger, record.submissionId);
      if (!existing || existing.messageId !== record.messageId || existing.status !== "pending") {
        settledDoc = docs.qa;
        return;
      }
      const at = deps.now();
      const nextRecord: QaImageSubmissionRecord = {
        ...existing,
        status: "failed",
        updatedAt: at,
        failureReason,
      };
      const patch: Record<string, unknown> = {
        [QA_IMAGE_SUBMISSIONS_METADATA_KEY]: putQaImageSubmission(ledger, nextRecord, at),
      };
      if (existing.kind === "cards" && existing.cardIds && existing.cardIds.length > 0 && docs.choices && docs.choices.archivedAt === null) {
        const nextCards = { ...docs.choices.cards };
        let choicesChanged = false;
        for (const cardId of existing.cardIds) {
          const card = nextCards[cardId];
          if (!card || !card.submission || card.submission.messageId !== existing.messageId) continue;
          if (choiceDeliveryOf(card.submission) !== "pending") continue;
          nextCards[cardId] = {
            ...card,
            submission: { ...card.submission, delivery: "failed", sendFailed: true },
          };
          choicesChanged = true;
        }
        if (choicesChanged) {
          patch[CHOICES_METADATA_KEY] = choicesDocSchema.parse({
            ...docs.choices,
            updatedAt: Math.max(at, docs.choices.updatedAt + 1),
            cards: nextCards,
          });
        }
      }
      settledDoc = docs.qa;
      await t.write(patch);
      settled = true;
    });
    if (settled) {
      const key = `${agentId}\u0000${record.submissionId}`;
      const live = pureTransports.get(key);
      if (live && (live.transportSettled || live.orphaned)) {
        releasePureMemory(live);
        clearPureTimer(live);
        pureTransports.delete(key);
      }
    }
    return { settled, doc: settledDoc };
  };

  const probeHost = async (agentId: string, messageId: string): Promise<ProbeOutcome> => {
    const paseo = deps.getPaseo();
    if (!paseo) return "unknown";
    try {
      const result = await probeChoiceTimelineDelivery(paseo, agentId, messageId);
      return result.status;
    } catch {
      return "unknown";
    }
  };

  /**
   * 统一对账与受控放弃（驱动 FSM E9/E10/E11/E12 + 活性看门狗 I-8）。
   */
  const reconcilePendingImageSubmissions = async (
    agentId: string,
    opts?: { targetSubmissionId?: string; mode?: "sweep" | "check" | "abandon" },
  ): Promise<{
    changed: boolean;
    targetStatus?: "sent" | "failed" | "pending" | "missing" | "busy";
    targetRecord?: QaImageSubmissionRecord;
    doc: QaDoc | null;
  }> => {
    const mode = opts?.mode ?? "sweep";
    const snap = await deps.refreshAgent(agentId);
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
      if (deps.isDisposed()) break;
      const isTarget = opts?.targetSubmissionId === record.submissionId;
      const transportInflight = isSubmissionTransportInflight(agentId, record);
      const confirmedPersistPending = isSubmissionConfirmedPersistPending(agentId, record);
      const livePure = record.kind === "image" ? pureTransports.get(`${agentId}\u0000${record.submissionId}`) : undefined;
      const timedOut30s = record.kind === "image"
        ? Boolean(livePure && livePure.status === "unknown")
        : true;
      const currentState = derivePendingSubmissionState({
        ledgerStatus: record.status,
        failureReason: record.failureReason,
        transportInflight,
        timedOut30s,
        confirmedPersistPending,
      });
      const at = deps.now();
      const startedAt = record.kind === "image"
        ? (livePure?.startedAt ?? record.updatedAt)
        : (deps.getChoiceBatchStartedAt?.(agentId, record.messageId) ?? record.updatedAt);

      // CONFIRMED_PERSIST_PENDING：仅补落盘，绝不重发、绝不放弃
      if (currentState === "CONFIRMED_PERSIST_PENDING") {
        let flushed = false;
        if (record.kind === "cards") {
          flushed = (await deps.flushChoiceBatchConfirmed?.(agentId, record.messageId)) === true;
        } else if (livePure) {
          const res = await commitImageSubmissionSentInTx(agentId, record, { cursorOverride: livePure.commitPending?.cursor });
          flushed = res.settled;
          if (flushed) {
            livePure.status = "sent";
            delete livePure.commitPending;
            latestDoc = res.doc;
          }
        }
        if (flushed) {
          changed = true;
          if (isTarget) { targetStatus = "sent"; targetRecord = { ...record, status: "sent" }; }
        } else if (isTarget) {
          targetStatus = mode === "abandon" ? "busy" : "pending";
          targetRecord = record;
        }
        continue;
      }

      if (currentState === "SENT" || currentState === "FAILED_REJECTED" || currentState === "FAILED_ABANDONED") {
        if (isTarget) {
          targetStatus = currentState === "SENT" ? "sent" : "failed";
          targetRecord = record;
        }
        continue;
      }

      const watchdogExpired = at - startedAt >= watchdogMs;
      // 底层仍在飞且未超 T_max 看门狗：直接走纯 FSM 裁决（免无效 probeHost）
      if ((currentState === "SENDING" || currentState === "UNKNOWN_INFLIGHT") && !watchdogExpired) {
        if (isTarget) {
          targetStatus = mode === "abandon" || (mode === "check" && currentState === "SENDING") ? "busy" : "pending";
          targetRecord = record;
        }
        continue;
      }

      const probe = await probeHost(agentId, record.messageId);
      const fsmSnap = {
        state: currentState,
        submissionId: record.submissionId,
        kind: record.kind,
        contentHash: record.contentHash,
        startedAt,
        updatedAt: record.updatedAt,
        orphaned: false,
        lateSettledAfterAbandon: Boolean(record.lateSettledAfterAbandon),
        failureReason: (record.failureReason as any) ?? null,
      };
      const decision = stepPendingSubmissionFsm(
        fsmSnap,
        mode === "abandon"
          ? { type: "user_abandon", at, probe, watchdogMs }
          : mode === "check"
            ? { type: "user_check", at, probe, watchdogMs }
            : { type: "watchdog_or_ttl", at, probe, watchdogMs },
      );

      if (decision.next.orphaned) {
        markTransportOrphaned(agentId, record);
      }

      if (decision.effect === "persist_sent") {
        const res = await commitImageSubmissionSentInTx(agentId, record, { fromOrphan: decision.next.orphaned });
        if (res.settled) changed = true;
        if (res.doc) latestDoc = res.doc;
        if (isTarget) { targetStatus = "sent"; targetRecord = { ...record, status: "sent" }; }
      } else if (decision.effect === "persist_failed_abandoned" || decision.effect === "persist_failed_timeout") {
        const reason = decision.effect === "persist_failed_abandoned" ? "user_abandoned" : "reconcile_timeout";
        const res = await settlePendingImageFailedInTx(agentId, record, reason);
        if (res.settled) changed = true;
        if (res.doc) latestDoc = res.doc;
        if (isTarget) { targetStatus = "failed"; targetRecord = { ...record, status: "failed", failureReason: reason }; }
      } else if (isTarget) {
        targetStatus = decision.code === "BUSY" ? "busy" : "pending";
        targetRecord = record;
      }
    }

    return {
      changed,
      ...(targetStatus !== undefined ? { targetStatus } : {}),
      ...(targetRecord !== undefined ? { targetRecord } : {}),
      doc: latestDoc ?? await readFreshQaDoc(agentId),
    };
  };

  type ReserveImageResult =
    | { ok: true; kind: "reserved"; record: QaImageSubmissionRecord; existingSent: boolean; alreadyPending: boolean }
    | { ok: true; kind: "already_submitted"; delivery: "sent" | "queued"; messageId: string; submissionId?: string }
    | { ok: false; code: "IDEMPOTENCY_CONFLICT" | "SEND_UNKNOWN" | "NOT_FOUND" | "ARCHIVED" | "STALE_REVISION" | "INVALID_ARGUMENT" | "INTERNAL"; error: string };

  const reserveImageSubmissionOnce = async (
    agentId: string,
    options: {
      explicitSubmissionId?: string;
      kind: "image" | "cards";
      contentHash: string;
      cardIds?: readonly string[];
      supersedeCardIds?: readonly string[];
      consumeUnreadUpToSeq?: number;
      baseMessageId: string;
      /** R2 F-02：带图卡片预检输入；仅用于元数据账本预留前的纯确定性校验，不落盘。 */
      preflightCards?: readonly ChoiceBatchCardInput[];
    },
  ): Promise<ReserveImageResult | { ok: false; code: "NEEDS_RECONCILE" }> => {
    try {
      return await deps.tx.run(agentId, async t => {
        const fresh = await deps.refreshAgent(agentId);
        if (!fresh) return { ok: false, code: "NOT_FOUND", error: "会话不存在" };
        const docs = deps.readDocs(fresh.metadata, agentId);
        if (!docs.qa) return { ok: false, code: "NOT_FOUND", error: "问答事项不存在" };
        if (docs.qa.archivedAt !== null) return { ok: false, code: "ARCHIVED", error: "会话问答已归档" };
        let ledger: QaImageSubmissionsDoc;
        try { ledger = readQaImageSubmissions(fresh.metadata, agentId); } catch (error) {
          return { ok: false, code: "INTERNAL", error: sanitizeText(error instanceof Error ? error.message : error) };
        }
        const at = deps.now();
        const explicit = options.explicitSubmissionId;
        let existing: QaImageSubmissionRecord | undefined;
        if (explicit !== undefined) {
          existing = findQaImageSubmission(ledger, explicit);
          if (existing && (existing.contentHash !== options.contentHash || existing.kind !== options.kind)) {
            return { ok: false, code: "IDEMPOTENCY_CONFLICT", error: "同一提交标识已绑定不同的冻结内容，请勿修改待确认内容后重发" };
          }
          if (existing?.status === "sent") return { ok: true, kind: "reserved", record: existing, existingSent: true, alreadyPending: false };
          if (existing?.status === "failed" && (existing.failureReason === "user_abandoned" || existing.failureReason === "reconcile_timeout")) {
            return { ok: false, code: "IDEMPOTENCY_CONFLICT", error: "该提交标识已放弃，请使用新的提交重新发送" };
          }
        } else {
          for (let index = ledger.submissions.length - 1; index >= 0; index -= 1) {
            const candidate = ledger.submissions[index]!;
            if (candidate.contentHash === options.contentHash && candidate.kind === options.kind) { existing = candidate; break; }
          }
          if (existing?.status === "sent" || existing?.failureReason === "user_abandoned" || existing?.failureReason === "reconcile_timeout") {
            existing = undefined;
          }
        }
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
          const otherInflight = isSubmissionTransportInflight(agentId, pendingOther);
          const otherStartedAt = pendingOther.kind === "image"
            ? (pureTransports.get(`${agentId}\u0000${pendingOther.submissionId}`)?.startedAt ?? pendingOther.updatedAt)
            : (deps.getChoiceBatchStartedAt?.(agentId, pendingOther.messageId) ?? pendingOther.updatedAt);
          const otherWatchdogExpired = at - otherStartedAt >= watchdogMs;
          if (!otherInflight || otherWatchdogExpired) {
            return { ok: false, code: "NEEDS_RECONCILE" };
          }
          return { ok: false, code: "SEND_UNKNOWN", error: "上一条带图消息结果待确认；请先按原内容重试或查询确认，不会以新标识重复发送" };
        }
        // F-REV-R191-R3-02：existing 已处于 pending 态时严禁覆写 updatedAt 或落盘写入，
        // 严格对齐纯 FSM submit_same 的 effect:"none"，防止反复点击发送无限推迟 5 分钟看门狗。
        if (existing?.status === "pending") {
          return { ok: true, kind: "reserved", record: existing, existingSent: false, alreadyPending: true };
        }
        // R2 F-02：在预留 image-submissions 账本之前，先在同一新鲜事务快照上复用 ChoiceService 导出的
        // 单一纯校验助手对全部待提交卡片做确定性预检。任何确定性输入错误直接返回失败，零 metadata 写入、
        // 零账本、零外发；只有真正进入发送阶段后的网络/宿主不确定性故障才走账本跟踪。
        if (options.kind === "cards" && options.preflightCards && options.preflightCards.length > 0) {
          try {
            validateChoiceBatchSubmissionInputs(docs.choices?.cards, options.preflightCards, at);
          } catch (error) {
            return { ok: false, code: "INVALID_ARGUMENT", error: sanitizeText(error instanceof Error ? error.message : error) };
          }
        }
        const submissionId = existing?.submissionId ?? explicit ?? `qis_auto_${randomUUID()}`;
        const effectiveSupersede = options.supersedeCardIds !== undefined && options.supersedeCardIds.length > 0
          ? [...options.supersedeCardIds]
          : undefined;
        let record: QaImageSubmissionRecord;
        if (existing) {
          record = {
            ...existing,
            status: "pending",
            updatedAt: at,
            ...(options.consumeUnreadUpToSeq !== undefined ? { consumeUnreadUpToSeq: options.consumeUnreadUpToSeq } : {}),
          };
          delete record.failureReason;
          // F-02：新尝试只重写 requested 候选并清除旧 resolved 事实；绝不写入含糊的旧别名。
          delete record.supersedeCardIds;
          delete record.resolvedSupersededCardIds;
          if (effectiveSupersede !== undefined) record.requestedSupersedeCardIds = effectiveSupersede;
          else delete record.requestedSupersedeCardIds;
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
            ...(effectiveSupersede !== undefined ? { requestedSupersedeCardIds: effectiveSupersede } : {}),
            ...(options.consumeUnreadUpToSeq !== undefined ? { consumeUnreadUpToSeq: options.consumeUnreadUpToSeq } : {}),
          };
        }
        await t.write({ [QA_IMAGE_SUBMISSIONS_METADATA_KEY]: putQaImageSubmission(ledger, record, at) });
        return { ok: true, kind: "reserved", record, existingSent: false, alreadyPending: false };
      });
    } catch (error) {
      return { ok: false, code: "INTERNAL", error: sanitizeText(error instanceof Error ? error.message : error) };
    }
  };

  const reserveImageSubmission = async (
    agentId: string,
    options: {
      explicitSubmissionId?: string;
      kind: "image" | "cards";
      contentHash: string;
      cardIds?: readonly string[];
      supersedeCardIds?: readonly string[];
      consumeUnreadUpToSeq?: number;
      baseMessageId: string;
      preflightCards?: readonly ChoiceBatchCardInput[];
    },
  ): Promise<ReserveImageResult> => {
    const first = await reserveImageSubmissionOnce(agentId, options);
    if (first.ok || first.code !== "NEEDS_RECONCILE") return first;
    const reconciled = await reconcilePendingImageSubmissions(agentId, { mode: "sweep" });
    if (!reconciled.changed) {
      return { ok: false, code: "SEND_UNKNOWN", error: "上一条带图消息结果待确认；请先按原内容重试或查询确认，不会以新标识重复发送" };
    }
    const second = await reserveImageSubmissionOnce(agentId, options);
    if (!second.ok && second.code === "NEEDS_RECONCILE") {
      return { ok: false, code: "SEND_UNKNOWN", error: "上一条带图消息结果待确认；请先按原内容重试或查询确认，不会以新标识重复发送" };
    }
    return second;
  };

  const commitPureImageSuccess = async (runtime: PureImageRuntime): Promise<void> => {
    runtime.transportSettled = true;
    clearPureTimer(runtime);
    releasePureMemory(runtime);
    try {
      const res = await commitImageSubmissionSentInTx(
        runtime.agentId,
        {
          submissionId: runtime.submissionId,
          messageId: runtime.messageId,
          kind: "image",
          ...(runtime.cursor !== undefined ? { consumeUnreadUpToSeq: runtime.cursor } : {}),
        },
        { cursorOverride: runtime.cursor, fromOrphan: runtime.orphaned },
      );
      runtime.status = "sent";
      delete runtime.commitPending;
      runtime.final = imageBatchReceipt(runtime.agentId, res.doc, runtime.messageId, res.topicRevision, "sent", runtime.submissionId, res.resolvedSupersededCardIds);
      settlePureWaiters(runtime);
      if (pureTransports.get(runtime.key) === runtime) pureTransports.delete(runtime.key);
    } catch (error) {
      runtime.status = "sent";
      runtime.commitPending = { cursor: runtime.cursor };
      runtime.final = await unknownImageReceipt(runtime.agentId, runtime.messageId, runtime.submissionId);
      settlePureWaiters(runtime);
      deps.warn(`带图消息已送达宿主但问答状态落盘待确认：${sanitizeText(error)}`);
    }
  };

  const retryPureImageCommit = async (runtime: PureImageRuntime): Promise<QaControlOutput> => {
    if (runtime.commitPending === undefined) return runtime.final!;
    try {
      const res = await commitImageSubmissionSentInTx(
        runtime.agentId,
        {
          submissionId: runtime.submissionId,
          messageId: runtime.messageId,
          kind: "image",
          ...(runtime.commitPending.cursor !== undefined ? { consumeUnreadUpToSeq: runtime.commitPending.cursor } : {}),
        },
        { cursorOverride: runtime.commitPending.cursor, fromOrphan: runtime.orphaned },
      );
      runtime.status = "sent";
      delete runtime.commitPending;
      runtime.final = imageBatchReceipt(runtime.agentId, res.doc, runtime.messageId, res.topicRevision, "sent", runtime.submissionId, res.resolvedSupersededCardIds);
      if (pureTransports.get(runtime.key) === runtime) pureTransports.delete(runtime.key);
    } catch {
      runtime.final = await unknownImageReceipt(runtime.agentId, runtime.messageId, runtime.submissionId);
    }
    return runtime.final!;
  };

  const handlePureImageReject = async (runtime: PureImageRuntime, error: unknown): Promise<void> => {
    runtime.transportSettled = true;
    clearPureTimer(runtime);
    releasePureMemory(runtime);
    if (runtime.orphaned) {
      if (pureTransports.get(runtime.key) === runtime) pureTransports.delete(runtime.key);
      return;
    }
    const uncertain = isUncertainHostSendError(error) || isTransientNetworkSendError(error);
    if (uncertain) {
      const probed = await probeHost(runtime.agentId, runtime.messageId);
      if (probed === "delivered" || probed === "queued") {
        await commitPureImageSuccess(runtime);
        return;
      }
      runtime.status = "unknown";
      delete runtime.commitPending;
      runtime.final = await unknownImageReceipt(runtime.agentId, runtime.messageId, runtime.submissionId);
      settlePureWaiters(runtime);
      return;
    }
    await settlePendingImageFailedInTx(
      runtime.agentId,
      { submissionId: runtime.submissionId, messageId: runtime.messageId, kind: "image" },
      "host_rejected",
    );
    runtime.status = "failed";
    runtime.final = { ok: false, code: "SEND_FAILED", error: sanitizeText(error instanceof Error ? error.message : String(error)) };
    settlePureWaiters(runtime);
    if (pureTransports.get(runtime.key) === runtime) pureTransports.delete(runtime.key);
  };

  const startPureImageTransport = (runtime: PureImageRuntime): void => {
    runtime.transportSettled = false;
    runtime.orphaned = false;
    runtime.startedAt = deps.now();
    runtime.status = "sending";
    delete runtime.commitPending;
    delete runtime.final;
    // I-7 / S-02：立即把图片字节交给单次宿主发送局部变量，不在 runtime 对象上长期驻留。
    const outgoingText = runtime.text;
    const outgoingImages = runtime.images;
    releasePureMemory(runtime);
    const paseo = deps.getPaseo();
    let releaseLane: (() => void) | undefined;
    const laneRelease = new Promise<void>(resolve => { releaseLane = resolve; });
    runtime.releaseLane = () => { releaseLane?.(); };
    runtime.timer = deps.setTimer(() => {
      if (runtime.transportSettled || deps.isDisposed()) return;
      runtime.timer = undefined;
      runtime.status = "unknown";
      releasePureMemory(runtime);
      // I-8 活性保障：30s 超时后释放 outboxWorker 互斥队列锁（与 ChoiceService.submitBatch 一致），
      // 防止永不结算的宿主 send 永久堵死该会话后续所有发送；单飞继续由 runtime.transportSettled/orphaned 守住。
      runtime.releaseLane?.();
      void unknownImageReceipt(runtime.agentId, runtime.messageId, runtime.submissionId).then(receipt => {
        if (runtime.status === "unknown" && runtime.final === undefined) {
          runtime.final = receipt;
          settlePureWaiters(runtime);
        }
      });
    }, imageSendTimeoutMs);
    if (!paseo || deps.isDisposed()) {
      runtime.releaseLane?.();
      void handlePureImageReject(runtime, new Error("问答面板插件不可用"));
      return;
    }
    try {
      void deps.outboxWorker.runExclusive(runtime.agentId, async () => {
        if (deps.isDisposed()) {
          runtime.releaseLane?.();
          void handlePureImageReject(runtime, new Error("问答面板插件不可用"));
          return;
        }
        const attempt = Promise.resolve().then(() => paseo.agents.ref(runtime.agentId).send(outgoingText, {
          messageId: runtime.messageId,
          activeTurnBehavior: "queue",
          images: outgoingImages,
        }));
        void attempt.then(
          () => {
            runtime.releaseLane?.();
            return commitPureImageSuccess(runtime);
          },
          error => {
            runtime.releaseLane?.();
            return handlePureImageReject(runtime, error);
          },
        );
        await Promise.race([attempt.catch(() => {}), laneRelease]);
      }).catch(error => {
        runtime.releaseLane?.();
        void handlePureImageReject(runtime, error);
      });
    } catch (error) {
      runtime.releaseLane?.();
      void handlePureImageReject(runtime, error);
    }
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
    alreadyPending: boolean,
  ): Promise<QaControlOutput> => {
    const key = `${agentId}\u0000${record.submissionId}`;
    const existing = pureTransports.get(key);
    if (existing) {
      if (existing.messageId !== record.messageId) {
        return { ok: false, code: "IDEMPOTENCY_CONFLICT", error: "提交标识已绑定其他消息" };
      }
      if (existing.status === "sent" && existing.commitPending !== undefined) return await retryPureImageCommit(existing);
      if (existing.status === "unknown" && (existing.transportSettled || existing.orphaned)) {
        // 缺口 2：重发内容来自客户端重新提交的请求体（已通过 contentHash 校验）
        const probed = await probeHost(agentId, record.messageId);
        if (probed === "delivered" || probed === "queued") {
          const res = await commitImageSubmissionSentInTx(agentId, record, { cursorOverride: cursor });
          if (res.settled) {
            pureTransports.delete(key);
            return imageBatchReceipt(agentId, res.doc, record.messageId, res.topicRevision, "sent", record.submissionId, res.resolvedSupersededCardIds);
          }
        }
        existing.text = text;
        existing.images = images.map(image => ({ data: image.data, mimeType: image.mimeType }));
        existing.cursor = cursor;
        startPureImageTransport(existing);
        return await awaitPureImageRuntime(existing);
      }
      return await awaitPureImageRuntime(existing);
    }
    // F-REV-R191-R3-02：冷重启恢复后同 submissionId 再次重试（!pureTransports.has(key) && alreadyPending）：
    // 不再依赖 createdAt < updatedAt 写盘副作用，先对账宿主避免重复发送（I-3）。
    if (alreadyPending) {
      const probed = await probeHost(agentId, record.messageId);
      if (probed === "delivered" || probed === "queued") {
        const res = await commitImageSubmissionSentInTx(agentId, record, { cursorOverride: cursor });
        if (res.settled) {
          return imageBatchReceipt(agentId, res.doc, record.messageId, res.topicRevision, "sent", record.submissionId, res.resolvedSupersededCardIds);
        }
      }
    }
    const runtime: PureImageRuntime = {
      key,
      agentId,
      submissionId: record.submissionId,
      messageId: record.messageId,
      text,
      cursor,
      startedAt: deps.now(),
      images: images.map(image => ({ data: image.data, mimeType: image.mimeType })),
      status: "sending",
      transportSettled: false,
      orphaned: false,
      waiters: new Set(),
    };
    pureTransports.set(key, runtime);
    startPureImageTransport(runtime);
    return await awaitPureImageRuntime(runtime);
  };

  const submitBatchWithImages = async (
    agentId: string,
    input: Extract<QaControlInput, { action: "submit_batch" }>,
    images: readonly QaHostImage[],
  ): Promise<QaControlOutput> => {
    const checked = qaSubmitBatchInputSchema.safeParse(input);
    if (!checked.success || !input.images || input.images.length === 0) {
      return { ok: false, code: "INVALID_INPUT", error: "图片消息参数不合法" };
    }
    const paseo = deps.getPaseo();
    if (!paseo || deps.isDisposed()) return { ok: false, code: "UNAVAILABLE", error: "问答面板插件不可用" };
    const outboundImages: QaHostImage[] = images.map(image => ({ data: image.data, mimeType: image.mimeType }));
    const imagesDigest = sha256Hex(JSON.stringify(outboundImages));
    const cursor = input.consumeUnreadUpToSeq;
    const rawInputText = typeof input.text === "string" && input.text.trim().length > 0 ? input.text : undefined;
    try {
      const kind: "image" | "cards" = input.cards.length === 0 ? "image" : "cards";
      const supersedeCardIds = Array.from(new Set(input.supersedeCardIds ?? []));
      const completionIds = [...input.cards.map(card => card.cardId), ...supersedeCardIds];
      const followTopicId = kind === "image"
        ? await deps.resolveFocusFollowTopicId(agentId, completionIds, deps.now())
        : rawInputText !== undefined ? await deps.resolveFocusFollowTopicId(agentId, completionIds, deps.now()) : undefined;
      const normalizedCards = input.cards.map(card => ({
        cardId: card.cardId,
        actionId: card.actionId,
        selectedIds: [...card.selectedIds],
        ...(card.note !== undefined ? { note: card.note } : {}),
      }));
      const wireTextForHash = kind === "image" ? rawInputText ?? QA_IMAGE_DEFAULT_TEXT : rawInputText ?? null;
      const contentHash = sha256Hex(JSON.stringify({
        v: 1,
        kind,
        text: wireTextForHash,
        cards: kind === "cards" ? normalizedCards : [],
        imageDigest: imagesDigest,
        ...(supersedeCardIds.length > 0 ? { supersedeCardIds: [...supersedeCardIds].sort() } : {}),
      }));
      const baseId = choiceBatchSubmitMessageId(
        agentId,
        kind === "image" ? [] : normalizedCards,
        kind === "image" ? rawInputText ?? QA_IMAGE_DEFAULT_TEXT : rawInputText,
        followTopicId,
        { imagesDigest },
      );
      const reservation = await reserveImageSubmission(agentId, {
        ...(input.submissionId !== undefined ? { explicitSubmissionId: input.submissionId } : {}),
        kind,
        contentHash,
        baseMessageId: baseId,
        ...(kind === "cards" ? { cardIds: input.cards.map(card => card.cardId) } : {}),
        ...(kind === "cards" ? { preflightCards: normalizedCards } : {}),
        ...(supersedeCardIds.length > 0 ? { supersedeCardIds } : {}),
        ...(cursor !== undefined ? { consumeUnreadUpToSeq: cursor } : {}),
      });
      if (!reservation.ok) return { ok: false, code: reservation.code, error: reservation.error };
      if (reservation.kind === "already_submitted") {
        return imageBatchReceipt(agentId, await readFreshQaDoc(agentId), reservation.messageId, undefined, reservation.delivery, reservation.submissionId);
      }
      const { record, existingSent, alreadyPending } = reservation;
      if (existingSent) {
        return imageBatchReceipt(agentId, await readFreshQaDoc(agentId), record.messageId, undefined, "sent", record.submissionId, record.resolvedSupersededCardIds ?? []);
      }
      if (kind === "image") {
        return await runPureImageSubmission(agentId, rawInputText ?? QA_IMAGE_DEFAULT_TEXT, cursor, outboundImages, record, alreadyPending);
      }

      const directFn = deps.submitBatchCardsDirect;
      if (!directFn) {
        await settlePendingImageFailedInTx(agentId, record, "host_rejected");
        return { ok: false, code: "UNAVAILABLE", error: "确认卡片批量提交服务尚未就绪" };
      }
      let capturedDoc: QaDoc | null = null;
      let capturedRevision = 1;
      let capturedResolvedSupersededIds: string[] = [];
      const hooks: ChoiceBatchStageHooks = {
        ...(followTopicId !== undefined ? { followTopicId } : {}),
        images: outboundImages,
        imagesDigest,
        fixedMessageId: record.messageId,
        deferUncertainFailure: true,
        augmentSent: async (sentDoc: ChoicesDoc, sentCards: StoredChoiceCard[], _subs: ChoiceSubmission[], at: number, meta?: { fromOrphan?: boolean }) => {
          const fresh = await deps.refreshAgent(agentId);
          if (!fresh) return undefined;
          const docs = deps.readDocs(fresh.metadata, agentId);
          if (!docs.qa || docs.qa.archivedAt !== null) return undefined;
          const ledger = readQaImageSubmissions(fresh.metadata, agentId);
          const existing = findQaImageSubmission(ledger, record.submissionId);
          const wasAbandoned = existing?.status === "failed"
            && (existing.failureReason === "user_abandoned" || existing.failureReason === "reconcile_timeout");
          if (wasAbandoned && meta?.fromOrphan !== true) {
            deps.warn(`拒绝非孤儿路径把已放弃卡片提交 ${record.submissionId} 覆写为 sent`);
            return undefined;
          }
          // v0.8.12 规则 A + F-02：卡片+图片直发成功时，仅以 resolveSupersededChoiceCards 实际返回的 resolvedIds
          // 作为本次收口事实；请求候选里的 send_failed/已有 submission 卡被跳过，绝不吞掉其显式失败回答。
          const requestedSupersede = existing ? requestedSupersedeIdsOf(existing) : supersedeCardIds;
          let resolvedSupersedeIds: string[] = [];
          if (requestedSupersede.length > 0) {
            const resolved = resolveSupersededChoiceCards(sentDoc, requestedSupersede, at, {
              reasonForCardId: supersedeReasonForQa(docs.qa),
            });
            if (resolved.changed) {
              Object.assign(sentDoc, { cards: resolved.doc.cards, updatedAt: resolved.doc.updatedAt });
            }
            resolvedSupersedeIds = resolved.resolvedIds;
          }
          capturedResolvedSupersededIds = [...resolvedSupersedeIds];
          const applied = deps.applyBatchQaState(
            docs.qa, new Set(sentCards.map(card => card.cardId)), sentDoc,
            cursor ?? existing?.consumeUnreadUpToSeq, at, new Set(resolvedSupersedeIds),
          );
          capturedDoc = applied.doc;
          capturedRevision = applied.topicRevision;
          const patch: Record<string, unknown> = deps.qaPersistencePatch(agentId, applied.doc, docs.outbox, docs.legacyOutboxKey);
          if (existing && existing.messageId === record.messageId && existing.status !== "sent") {
            const sentRecord: QaImageSubmissionRecord = {
              ...existing,
              status: "sent",
              updatedAt: at,
              ...(wasAbandoned && meta?.fromOrphan === true ? { lateSettledAfterAbandon: true } : {}),
            };
            delete sentRecord.failureReason;
            delete sentRecord.supersedeCardIds;
            if (requestedSupersede.length > 0) {
              sentRecord.requestedSupersedeCardIds = [...requestedSupersede];
              sentRecord.resolvedSupersededCardIds = [...resolvedSupersedeIds];
            } else {
              delete sentRecord.requestedSupersedeCardIds;
              delete sentRecord.resolvedSupersededCardIds;
            }
            patch[QA_IMAGE_SUBMISSIONS_METADATA_KEY] = putQaImageSubmission(ledger, sentRecord, at);
          }
          return patch;
        },
        augmentFailed: async (_failedDoc: ChoicesDoc, _failedCards: StoredChoiceCard[], _subs: ChoiceSubmission[], at: number) => {
          try {
            const fresh = await deps.refreshAgent(agentId);
            if (!fresh) return undefined;
            const ledger = readQaImageSubmissions(fresh.metadata, agentId);
            const existing = findQaImageSubmission(ledger, record.submissionId);
            if (!existing || existing.messageId !== record.messageId || existing.status !== "pending") return undefined;
            const failedRecord: QaImageSubmissionRecord = { ...existing, status: "failed", updatedAt: at, failureReason: "host_rejected" };
            return { [QA_IMAGE_SUBMISSIONS_METADATA_KEY]: putQaImageSubmission(ledger, failedRecord, at) };
          } catch (error) {
            deps.warn(`带图卡片失败终态账本更新失败：${sanitizeText(error)}`);
            return undefined;
          }
        },
      };
      let outcome: ChoiceBatchOutcome;
      try {
        outcome = await deps.outboxWorker.runExclusive(agentId, () => directFn(agentId, normalizedCards, rawInputText, hooks));
      } catch (error) {
        await settlePendingImageFailedInTx(agentId, record, "host_rejected");
        return { ok: false, code: "SEND_FAILED", error: sanitizeText(error instanceof Error ? error.message : error) };
      }
      if (outcome?.ok === true && outcome.delivery === "sent") {
        let doc: QaDoc | null = capturedDoc;
        if (!doc) doc = await readFreshQaDoc(agentId);
        return imageBatchReceipt(agentId, doc, outcome.messageId, capturedDoc ? capturedRevision : undefined, "sent", record.submissionId, capturedResolvedSupersededIds);
      }
      if (outcome?.delivery === "unknown") {
        return await unknownImageReceipt(agentId, outcome.messageId ?? record.messageId, record.submissionId);
      }
      await settlePendingImageFailedInTx(agentId, record, "host_rejected");
      return { ok: false, code: "SEND_FAILED", error: sanitizeText(outcome?.error ?? "图片消息发送失败，请重试") };
    } catch (error) {
      return { ok: false, code: "INTERNAL", error: sanitizeText(error) };
    }
  };

  const reconcilePendingImageAction = async (
    agentId: string,
    input: Extract<QaControlInput, { action: "reconcile_pending_image" }>,
  ): Promise<QaControlOutput> => {
    const snap = await deps.refreshAgent(agentId);
    if (!snap) return { ok: false, code: "NOT_FOUND", error: "会话不存在" };
    const docs = deps.readDocs(snap.metadata, agentId);
    if (!docs.qa) return { ok: false, code: "NOT_FOUND", error: "问答事项不存在" };
    if (docs.qa.archivedAt !== null) return { ok: false, code: "ARCHIVED", error: "会话问答已归档" };
    const res = await reconcilePendingImageSubmissions(agentId, {
      targetSubmissionId: input.submissionId,
      mode: input.mode,
    });
    if (res.targetStatus === "missing") {
      return { ok: false, code: "NOT_FOUND", error: "未找到对应的待确认带图提交记录" };
    }
    if (res.targetStatus === "busy") {
      return { ok: false, code: "BUSY", error: "该条带图提交仍在发送中，请等待结果或超时后再操作" };
    }
    const doc = res.doc ?? docs.qa;
    const at = deps.now();
    const effective = effectiveReviewOfDoc(doc, at);
    const nextTopicId = deps.pickNextActionable(doc, at);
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
      ...(res.targetStatus === "sent"
        ? { resolvedSupersededCardIds: [...(res.targetRecord?.resolvedSupersededCardIds ?? [])] }
        : {}),
    };
  };

  const pureImageLiveBufferedBytes = (): number => {
    let total = 0;
    for (const runtime of pureTransports.values()) {
      total += runtime.text.length;
      for (const image of runtime.images) total += image.data.length + image.mimeType.length;
    }
    return total;
  };

  const dispose = (): void => {
    for (const runtime of pureTransports.values()) {
      clearPureTimer(runtime);
      runtime.releaseLane?.();
      releasePureMemory(runtime);
    }
    pureTransports.clear();
  };

  return {
    submitBatchWithImages,
    reconcilePendingImageSubmissions,
    reconcilePendingImageAction,
    isSubmissionTransportInflight,
    pureImageLiveBufferedBytes,
    dispose,
  };
}
