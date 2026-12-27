import type { StoredChoiceCard } from "../../shared/choices.ts";
import type { Anchor, Scope } from "../../shared/model.ts";
import { qaEntrySeqOf, type QaCuratedEntry } from "../../shared/qa-stream.ts";
import type { QaTopic } from "../../shared/qa-contract.ts";
import type { QaHostImage, QaImageItem } from "../../shared/qa-images.ts";
import type { AnnotationSession } from "../annotations/sessions.ts";
import type { QaFocusCardDraftState } from "../choices/choice-card.tsx";
import { choiceDraftKey, clearChoiceDraft } from "../choices/draft-store.ts";
import { cleanupSentAnnotationSnapshots, type SkippedAnnotationCleanup } from "./annotation-cleanup.ts";
import type { OptimisticReadMarker } from "./qa-focus-guards.ts";

/**
 * R191 二审重构（F-REV-R191-R2-03 / 不变量 I-5）：
 * 客户端唯一送达后清理函数，覆盖所有收敛到 sent/queued 的路径：
 *  1. sendBatch 直接拿到 sent/queued；
 *  2. reconcilePendingImage("check") 收到 delivery:"sent"；
 *  3. 元数据订阅感知活跃带图提交因迟到成功/后台对账变为 sent。
 * 统一按冻结快照 CAS 清理图片、正文、批注草稿（cleanupSentAnnotationSnapshots）、卡片草稿与乐观态，
 * 绝不遗漏批注导致下次重复发送，也绝不误删超时后用户新追加/编辑的内容。
 */

export interface FrozenSubmissionSnapshot {
  submissionId: string;
  signature: string;
  submittedAt: number;
  outgoingImages: QaImageItem[];
  hostImages: QaHostImage[];
  hasImages: boolean;
  rawText: string;
  payloadText?: string;
  cardsPayload: Array<{ cardId: string; actionId: string; selectedIds: string[]; note?: string }>;
  legacyPayloads: Array<{ cardId: string; actionId: string; selectedIds: string[]; note?: string }>;
  /** v0.8.12 规则 A：随本次提交由服务端原子收口的未触碰/未填卡片（绝无 submission/selectedIds）。 */
  supersedeCardIds: string[];
  /** 其中属于旧版未接管 legacy 卡、需要显式 resolve(answered_in_chat) 的 ID。 */
  legacySupersedeCardIds?: string[];
  withAnnotations: boolean;
  sentDraftSnapshots: Array<{ id: string; revision: number; question: string }>;
  recovery?: { followText?: string; annotations?: Array<{ question: string; anchor: Anchor }> };
  consumeUnreadUpToSeq?: number;
}

export interface ConfirmedSubmissionCleanupParams {
  frozen: FrozenSubmissionSnapshot;
  hostId: string;
  agentId: string;
  qaImages: { remove: (id: string) => void };
  annotationSession: AnnotationSession | null;
  annotationScope: Scope | null;
  followTextRef: { current: string };
  followText: string;
  setFollowText: (value: string | ((prev: string) => string)) => void;
  pendingNow: readonly StoredChoiceCard[];
  cardDrafts: Readonly<Record<string, QaFocusCardDraftState | undefined>>;
  buildCardPayload: (card: StoredChoiceCard, draft: QaFocusCardDraftState) => { cardId: string; actionId: string; selectedIds: string[]; note?: string } | null;
  visibleEntries: readonly QaCuratedEntry[];
  pendingCardsFor: (topic: QaTopic) => StoredChoiceCard[];
  setOptimisticCards: (updater: (prev: Record<string, any>) => Record<string, any>) => void;
  setOptimisticRead: (updater: (prev: Record<string, OptimisticReadMarker>) => Record<string, OptimisticReadMarker>) => void;
  onCleanupSkips?: (skipped: SkippedAnnotationCleanup[]) => void;
}

export async function applyConfirmedSubmissionCleanup(params: ConfirmedSubmissionCleanupParams): Promise<void> {
  const {
    frozen, hostId, agentId, qaImages, annotationSession, annotationScope,
    followTextRef, followText, setFollowText, pendingNow, cardDrafts, buildCardPayload,
    visibleEntries, pendingCardsFor, setOptimisticCards, setOptimisticRead, onCleanupSkips,
  } = params;

  // 1) 图片：仅按冻结快照逐张 remove(id)，保留发送中/超时后追加的新图片
  if (frozen.hasImages) {
    for (const sentImage of frozen.outgoingImages) qaImages.remove(sentImage.id);
  }

  // 2) 批注：按 R170/R178 CAS 纪律逐条移除冻结快照，绝不 clear 整作用域
  if (frozen.withAnnotations && annotationSession && annotationScope) {
    const cleanup = await cleanupSentAnnotationSnapshots(annotationSession, frozen.sentDraftSnapshots);
    onCleanupSkips?.(cleanup.skipped);
  }

  // 3) 底栏正文：仅当当前正文仍等于冻结原文才清空，不抹掉用户后编辑的新内容
  if (followTextRef.current === frozen.rawText) {
    followTextRef.current = "";
    setFollowText("");
  } else if (followText === frozen.rawText) {
    setFollowText(prev => (prev === frozen.rawText ? "" : prev));
  }

  // 4) 卡片草稿：仅当当前草稿载荷仍等于冻结载荷才清理
  const attemptCards = frozen.cardsPayload;
  for (const card of attemptCards) {
    const currentCard = pendingNow.find(item => item.cardId === card.cardId);
    const currentDraft = currentCard ? cardDrafts[card.cardId] : undefined;
    const builtNow = currentCard && currentDraft ? buildCardPayload(currentCard, currentDraft) : null;
    if (!builtNow || JSON.stringify(builtNow) === JSON.stringify(card)) {
      clearChoiceDraft(choiceDraftKey(hostId, agentId, card.cardId));
    }
  }
  // v0.8.12 规则 A：未触碰卡已由服务端收口为终态，本地草稿直接清理（不与任何伪造选中项混淆）。
  for (const cardId of frozen.supersedeCardIds) clearChoiceDraft(choiceDraftKey(hostId, agentId, cardId));

  // 5) 乐观已提交与乐观已读投影
  const submittedIds = new Set(attemptCards.map(card => card.cardId));
  const supersededIds = new Set(frozen.supersedeCardIds);
  if (attemptCards.length > 0 || supersededIds.size > 0) {
    setOptimisticCards(prev => {
      const next = { ...prev };
      for (const card of attemptCards) {
        next[card.cardId] = {
          action: card.actionId,
          selectedIds: [...card.selectedIds],
          ...(card.note !== undefined ? { note: card.note } : {}),
          submittedAt: frozen.submittedAt,
        };
      }
      for (const cardId of supersededIds) {
        next[cardId] = { action: "", selectedIds: [], superseded: true, submittedAt: frozen.submittedAt };
      }
      return next;
    });
  }
  setOptimisticRead(prev => {
    const next = { ...prev };
    let changed = false;
    for (const entry of visibleEntries) {
      const pendingIds = pendingCardsFor(entry.topic).map(card => card.cardId);
      const fullyByCards = pendingIds.length > 0 && pendingIds.every(id => submittedIds.has(id) || supersededIds.has(id));
      const pureConsumed = pendingIds.length === 0
        && frozen.consumeUnreadUpToSeq !== undefined
        && qaEntrySeqOf(entry.topic) <= frozen.consumeUnreadUpToSeq;
      if (fullyByCards || pureConsumed) {
        next[entry.topicId] = {
          kind: "v3",
          confirmedRevision: entry.topic.revision + 1,
          turnCount: entry.topic.turnCount,
          lastAssistantTurnId: entry.topic.lastAssistantTurnId ?? null,
        };
        changed = true;
      }
    }
    return changed ? next : prev;
  });
}
