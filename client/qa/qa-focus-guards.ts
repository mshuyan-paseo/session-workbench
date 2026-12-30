import { deriveChoiceCardView, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices.ts";
import type { QaAnswerItem } from "../../shared/qa-answers.ts";
import type { QaDoc, QaTopic } from "../../shared/qa-contract.ts";

/**
 * 问答专注页纯守卫内核（遵循 P-ARCH-04，从 qa-curated-focus.tsx 抽离独立可测逻辑）：
 *  - R192 必修 1：内容高度/卡片位置变化时的滚动跟随判别（用户手动拖拽/滚轮期间绝不抢滚动）；
 *  - R195 seq56：带版本水位的乐观已读标记（收到同话题新助手回合立即复位未读、恢复 ✓已读 可点）；
 *  - R195 seq57：复用 v0.8.5 qa-focus-flow 的 docRevision 只进不退主防线 + 单卡终态锁次防线，
 *    防止乱序旧快照重放让已完成/已撤回卡片复活或再次提交；
 *  - R195 seq70：统一底栏「发送」按钮禁用时的无障碍原因文案。
 */

export interface ContentGrowthScrollGuardInput {
  readonly hasFocusedInput: boolean;
  readonly keyboardHeight: number;
  readonly userDragging: boolean;
  readonly userBrowsing: boolean;
}

/** R192 必修 1：只有输入框仍聚焦、键盘弹起且用户未在手动浏览/拖拽时，才因上方内容变化重新滚回可见。 */
export function shouldFollowContentGrowth(input: ContentGrowthScrollGuardInput): boolean {
  return input.hasFocusedInput
    && Number.isFinite(input.keyboardHeight)
    && input.keyboardHeight > 0
    && !input.userDragging
    && !input.userBrowsing;
}

export interface OptimisticTopicReadMarker {
  readonly kind: "v3";
  /** 标已读/消费提交落盘后的权威 revision 水位（严于此水位的 unread=true 即视为新助手回合）。 */
  readonly confirmedRevision: number;
  readonly turnCount: number;
  readonly lastAssistantTurnId: string | null;
}

export interface OptimisticLegacyAnswerReadMarker {
  readonly kind: "legacy_answer";
  readonly updatedAt: number;
}

export type OptimisticReadMarker = OptimisticTopicReadMarker | OptimisticLegacyAnswerReadMarker;

/**
 * R195 seq56：判断某话题的乐观已读标记对当前权威 topic 是否仍然有效。
 *  - 广播延迟窗口或旧快照回放（revision <= confirmedRevision 且 turnCount/lastAssistantTurnId 未前进）→ 仍有效；
 *  - 页面未关时收到同话题新助手回合（unreadAssistant=true 且 revision/turnCount/lastAssistantTurnId 任一前进）
 *    → 立即失效返回 false，无需退出重开。
 */
export function isTopicOptimisticallyRead(topic: QaTopic, marker: OptimisticReadMarker | undefined): boolean {
  if (!marker || marker.kind !== "v3") return false;
  if (!topic.unreadAssistant) return true;
  if (topic.revision > marker.confirmedRevision) return false;
  if (topic.turnCount > marker.turnCount) return false;
  if (topic.lastAssistantTurnId !== null && topic.lastAssistantTurnId !== marker.lastAssistantTurnId) return false;
  return true;
}

/** 旧版 qa-answers 乐观已读判定：同 answerId 收到更新的未读版本时立即失效复位。 */
export function isLegacyAnswerOptimisticallyRead(
  answer: QaAnswerItem | undefined,
  marker: OptimisticReadMarker | undefined,
): boolean {
  if (!marker || marker.kind !== "legacy_answer") return false;
  if (!answer || answer.read) return true;
  return !(answer.updatedAt > marker.updatedAt);
}

/** 判断某张卡是否处于 R184 后台队列已受理态（delivery:"queued"，用户视作已提交）。 */
export function isQueuedChoiceCard(card: StoredChoiceCard): boolean {
  if (!card.submission || card.submission.sendFailed === true) return false;
  return card.submission.delivery === "queued";
}

/** 判断某张卡是否处于带图直发待确认在途态（delivery:"pending"，必须留在 awaiting 供专注页恢复）。 */
export function isPendingDeliveryChoiceCard(card: StoredChoiceCard): boolean {
  if (!card.submission || card.submission.sendFailed === true) return false;
  return card.submission.delivery === "pending";
}

/** 判断某张卡是否处于服务端已持久受理的在途提交态（pending/queued，并非不可逆终态，允许后续 sent/failed 覆盖）。 */
export function isInFlightChoiceCard(card: StoredChoiceCard): boolean {
  return isPendingDeliveryChoiceCard(card) || isQueuedChoiceCard(card);
}

/** 判断某张卡是否为权威发送失败态（允许用户同屏重试，绝不可被之前的在途 pending/queued 覆盖吞掉）。 */
export function isFailedChoiceCard(card: StoredChoiceCard): boolean {
  if (!card.submission) return false;
  return card.submission.sendFailed === true || card.submission.delivery === "failed";
}

/**
 * F-04：规则 A 在后台任务首阶段受理时写入的 superseded / legacy answered_in_chat 是可与后台任务一同回翻的
 * 暂定终态：宿主终态失败时服务端会把 resolved 置回 null 并恢复 awaiting/unread，choicesDoc.updatedAt 严格前进。
 * 它不是 withdrawn 那种用户不可逆终态；单调快照允许“更新的权威回翻帧”覆盖它，同时仍拒绝更旧快照重放。
 */
export function isRuleAProvisionalResolved(card: StoredChoiceCard): boolean {
  if (card.submission !== null && card.submission !== undefined) return false;
  const reason = card.resolved?.reason;
  return reason === "superseded" || reason === "answered_in_chat";
}

/**
 * 判断某张卡是否已进入本窗口真正不可逆的权威终态：
 *  - resolved != null（已撤回/已取代/已在聊天回答）
 *  - submission 已确认送达（delivery === "sent" 或旧数据缺省 delivery 且 sendFailed !== true）
 *  - 已过期 / 会话已归档
 * F-03：pending / queued 在途态绝不是终态，必须允许后续服务端权威 sent 或 failed 覆盖。
 */
export function isTerminalChoiceCard(card: StoredChoiceCard, now: number): boolean {
  if (card.resolved !== null && card.resolved !== undefined) return true;
  if (card.submission !== null && card.submission !== undefined) {
    if (card.submission.sendFailed !== true) {
      const delivery = card.submission.delivery;
      if (delivery === "sent" || delivery === undefined) return true;
    }
  }
  const state = deriveChoiceCardView(card, now, false).state;
  return state === "resolved" || state === "expired" || state === "archived";
}

/** S-REV-R191-R2-02：同一次提交（同 messageId）的单调进度秩：awaiting(0) < pending/queued(1) < failed(2) < terminal(3)。 */
export function choiceCardDeliveryRank(card: StoredChoiceCard, now: number): number {
  if (isTerminalChoiceCard(card, now)) return 3;
  if (isFailedChoiceCard(card)) return 2;
  if (isInFlightChoiceCard(card)) return 1;
  return 0;
}

export interface MonotonicCardProgress {
  readonly messageId: string | null;
  readonly rank: number;
  readonly updatedAt: number;
  readonly card: StoredChoiceCard;
}

export interface MonotonicQaSnapshotState {
  agentId: string;
  highestDocRevision: number;
  highestChoicesUpdatedAt: number;
  lastQa: QaDoc | null;
  lastChoices: ChoicesDoc | null;
  terminalCards: Map<string, StoredChoiceCard>;
  /** F-03 + F-REV-R191-R2-02：记录在途 pending/queued 卡，仅拦截倒退回裸 awaiting 的旧快照；绝不把 pending 卡从 awaiting 剔除。 */
  inFlightCards: Map<string, StoredChoiceCard>;
  /** S-REV-R191-R2-02：单卡按 (messageId, deliveryRank, choicesDoc.updatedAt) 单调推进，挡住同 qaDoc.revision 乱序旧 pending 帧。 */
  cardProgress: Map<string, MonotonicCardProgress>;
}

export function createMonotonicQaSnapshotState(agentId: string): MonotonicQaSnapshotState {
  return {
    agentId,
    highestDocRevision: 0,
    highestChoicesUpdatedAt: 0,
    lastQa: null,
    lastChoices: null,
    terminalCards: new Map(),
    inFlightCards: new Map(),
    cardProgress: new Map(),
  };
}

/**
 * R195 seq57 + 终审 F-03 + 二审 F-REV-R191-R2-02 / S-REV-R191-R2-02：
 *  1) 主防线：若入站 qaDoc.revision < highestDocRevision，整帧判定为旧快照乱序重放，保留高水位快照；
 *  2) choicesDoc.updatedAt 水位（S-REV-R191-R2-02）：当 qaDoc.revision 未递增且 incomingChoices.updatedAt < highestChoicesUpdatedAt 时，
 *     判定 choicesDoc 为乱序旧帧，保留高水位 choicesDoc（挡住同 revision 下旧 pending 覆盖 failed）；
 *  3) 单卡单调进度（cardProgress）：同 messageId 绝不降秩（failed(2) 不得回退 pending(1)）；全新 messageId 且 updatedAt 不倒退时允许新一轮重试；
 *  4) 不可逆终态锁（terminalCards）：一旦观测到 sent/resolved/expired/archived，绝不回退；
 *  5) awaiting 裁剪（F-REV-R191-R2-02）：仅从 topic.awaiting.cardIds 剔除终态卡与 R184 queued 卡；
 *     带图直发 delivery:"pending" 卡必须保留在 topic.awaiting 中，确保专注页重开后卡片与恢复栏始终可见且不误露「✓ 已读」。
 */
export function applyMonotonicQaSnapshot(
  state: MonotonicQaSnapshotState,
  agentId: string,
  incomingQa: QaDoc | null,
  incomingChoices: ChoicesDoc | null,
  now: number,
): { qaDoc: QaDoc | null; choicesDoc: ChoicesDoc | null } {
  if (state.agentId !== agentId) {
    state.agentId = agentId;
    state.highestDocRevision = 0;
    state.highestChoicesUpdatedAt = 0;
    state.lastQa = null;
    state.lastChoices = null;
    state.terminalCards.clear();
    state.inFlightCards.clear();
    state.cardProgress.clear();
  }

  let qaDoc = incomingQa;
  let choicesDoc = incomingChoices;
  let qaRevisionAdvanced = false;

  if (incomingQa !== null) {
    const rev = Number.isInteger(incomingQa.revision) && incomingQa.revision > 0 ? incomingQa.revision : 0;
    if (state.highestDocRevision > 0 && rev > 0 && rev < state.highestDocRevision) {
      // 主防线：整帧丢弃更旧 docRevision 的乱序快照
      qaDoc = state.lastQa;
      choicesDoc = state.lastChoices;
    } else {
      if (rev > state.highestDocRevision) {
        state.highestDocRevision = rev;
        qaRevisionAdvanced = true;
      }
      state.lastQa = incomingQa;
    }
  }

  // choicesDoc.updatedAt 单调水位（独立于 qaDoc.revision，挡住同 revision 乱序旧 choices 帧）
  if (choicesDoc !== null) {
    const choicesUpdatedAt = typeof choicesDoc.updatedAt === "number" && Number.isFinite(choicesDoc.updatedAt) ? choicesDoc.updatedAt : 0;
    if (!qaRevisionAdvanced && state.highestChoicesUpdatedAt > 0 && choicesUpdatedAt > 0 && choicesUpdatedAt < state.highestChoicesUpdatedAt && state.lastChoices !== null) {
      choicesDoc = state.lastChoices;
    } else {
      if (choicesUpdatedAt > state.highestChoicesUpdatedAt) state.highestChoicesUpdatedAt = choicesUpdatedAt;
    }
  } else if (state.lastQa === null) {
    state.lastChoices = null;
  }

  // 逐卡单调秩融合 + 终态锁 / 在途锁更新
  if (choicesDoc) {
    const frameUpdatedAt = typeof choicesDoc.updatedAt === "number" && Number.isFinite(choicesDoc.updatedAt) ? choicesDoc.updatedAt : 0;
    let patchedCards: Record<string, StoredChoiceCard> | null = null;
    for (const [cardId, incomingCard] of Object.entries(choicesDoc.cards)) {
      const incomingRank = choiceCardDeliveryRank(incomingCard, now);
      const incomingMsgId = incomingCard.submission?.messageId ?? null;
      const prev = state.cardProgress.get(cardId);
      let effectiveCard = incomingCard;
      const frameAdvanced = qaRevisionAdvanced
        || (frameUpdatedAt > 0 && prev !== undefined && prev.updatedAt > 0 && frameUpdatedAt > prev.updatedAt);
      if (prev) {
        if (prev.rank === 3 && incomingRank < 3) {
          // F-04：仅规则 A 暂定终态且收到严格更新的权威回翻帧（resolved/submission 均已清回裸 awaiting）时放行；
          // withdrawn 等不可逆终态、旧 updatedAt 快照重放一律仍锁回 prev。
          const authoritativeRollback = isRuleAProvisionalResolved(prev.card)
            && frameUpdatedAt > prev.updatedAt
            && incomingCard.resolved == null
            && incomingCard.submission == null;
          if (!authoritativeRollback) effectiveCard = prev.card;
        } else if (incomingRank === 0 && prev.rank >= 1) {
          // 已在途/已失败/已终态绝不倒退回裸 awaiting
          effectiveCard = prev.card;
        } else if (prev.messageId !== null && incomingMsgId === prev.messageId && incomingRank < prev.rank && !frameAdvanced) {
          // F-REV-R191-R3-03：仅在帧未严格前进时挡住同 messageId 乱序旧帧降秩；
          // qaDoc.revision 或 choicesDoc.updatedAt 严格前进时，放行合法的同 messageId 原样一键重试（failed→queued/pending）。
          effectiveCard = prev.card;
        } else if (incomingMsgId !== prev.messageId && frameUpdatedAt > 0 && prev.updatedAt > 0 && frameUpdatedAt < prev.updatedAt) {
          // 较旧时间戳的其他 messageId 不得覆盖更新的记录
          effectiveCard = prev.card;
        }
      }
      if (effectiveCard !== incomingCard) {
        if (!patchedCards) patchedCards = { ...choicesDoc.cards };
        patchedCards[cardId] = effectiveCard;
      }
      const effectiveRank = choiceCardDeliveryRank(effectiveCard, now);
      const effectiveMsgId = effectiveCard.submission?.messageId ?? null;
      const nextUpdatedAt = Math.max(frameUpdatedAt, prev?.updatedAt ?? 0);
      state.cardProgress.set(cardId, {
        messageId: effectiveMsgId,
        rank: effectiveRank,
        updatedAt: effectiveCard === incomingCard ? frameUpdatedAt : nextUpdatedAt,
        card: effectiveCard,
      });

      if (effectiveRank === 3 && !isRuleAProvisionalResolved(effectiveCard)) {
        state.terminalCards.set(cardId, effectiveCard);
        state.inFlightCards.delete(cardId);
      } else if (effectiveRank === 3) {
        // 规则 A 暂定终态不进入不可逆 terminalCards；后续权威回翻必须能恢复原始 awaiting 卡。
        state.terminalCards.delete(cardId);
        state.inFlightCards.delete(cardId);
      } else if (effectiveRank === 2) {
        if (!state.terminalCards.has(cardId)) state.inFlightCards.delete(cardId);
      } else if (effectiveRank === 1) {
        if (!state.terminalCards.has(cardId)) state.inFlightCards.set(cardId, effectiveCard);
      }
    }
    if (patchedCards) {
      choicesDoc = { ...choicesDoc, cards: patchedCards };
    }
  }

  // 次防线 A：对已锁定的权威终态卡，绝不允许更旧快照把它缺失或退回 awaiting/send_failed/in-flight
  if (choicesDoc && state.terminalCards.size > 0) {
    let patchedCards: Record<string, StoredChoiceCard> | null = null;
    for (const [cardId, locked] of state.terminalCards) {
      const current = choicesDoc.cards[cardId];
      if (!current || !isTerminalChoiceCard(current, now)) {
        if (!patchedCards) patchedCards = { ...choicesDoc.cards };
        patchedCards[cardId] = locked;
      }
    }
    if (patchedCards) {
      choicesDoc = { ...choicesDoc, cards: patchedCards };
    }
  }

  // 次防线 B：对在途 pending/queued 卡，仅拦截缺失或倒退回裸 awaiting 的旧快照；权威 sent/failed 已在上方放行并清锁。
  if (choicesDoc && state.inFlightCards.size > 0) {
    let patchedCards: Record<string, StoredChoiceCard> | null = null;
    for (const [cardId, inFlight] of state.inFlightCards) {
      const current = choicesDoc.cards[cardId];
      const regressedToAwaiting = !current
        || (current.submission === null && (current.resolved === null || current.resolved === undefined) && !isTerminalChoiceCard(current, now));
      if (regressedToAwaiting) {
        if (!patchedCards) patchedCards = { ...choicesDoc.cards };
        patchedCards[cardId] = inFlight;
      }
    }
    if (patchedCards) {
      choicesDoc = { ...choicesDoc, cards: patchedCards };
    }
  }

  if (choicesDoc !== null) {
    state.lastChoices = choicesDoc;
  }

  // F-REV-R191-R2-02：仅从 topic.awaiting 剔除不可逆终态卡与 R184 queued 卡；
  // 带图直发 delivery:"pending" 卡必须留在 awaiting，确保冷重开专注页后卡片与恢复栏始终可见。
  const blockedFromAwaiting = new Set<string>(state.terminalCards.keys());
  for (const [cardId, card] of state.inFlightCards) {
    if (isQueuedChoiceCard(card)) blockedFromAwaiting.add(cardId);
  }
  if (qaDoc && blockedFromAwaiting.size > 0) {
    let patchedTopics: Record<string, QaTopic> | null = null;
    for (const [topicId, topic] of Object.entries(qaDoc.topics)) {
      const awaiting = topic.awaiting;
      if (!awaiting || awaiting.cardIds.length === 0) continue;
      const remaining = awaiting.cardIds.filter(id => !blockedFromAwaiting.has(id));
      if (remaining.length !== awaiting.cardIds.length) {
        if (!patchedTopics) patchedTopics = { ...qaDoc.topics };
        patchedTopics[topicId] = {
          ...topic,
          awaiting: remaining.length > 0 ? { ...awaiting, cardIds: remaining } : null,
        };
      }
    }
    if (patchedTopics) {
      qaDoc = { ...qaDoc, topics: patchedTopics };
    }
  }

  return { qaDoc, choicesDoc };
}

export interface QaBatchSubmitPlan<T> {
  /** 随本次 send 真正提交选中项/动作的卡（进入 submit_batch.cards 或 legacy submit）。 */
  readonly submitCards: T[];
  /**
   * v0.8.12 规则 A：本屏待处理但未被用户显式触碰提交的卡，随本次 send 在同一原子事务里收口为终态
   * （superseded / legacy answered_in_chat）；绝不伪造 selectedIds，也绝不把它们留在面板导致不回主/胶囊不消失。
   */
  readonly supersedeCardIds: string[];
}

/**
 * v0.8.12 规则 A（替代 v0.8.11 F-02 留卡不回主口径）纯选择计划：
 *  1) 底栏为空（无文字/批注/图片）：按 v0.8.10 原样快捷提交全部 filled===true 的卡（含默认勾选卡与已触碰卡）；
 *  2) 底栏有追问载荷：仅提交用户显式触碰且已填的卡；其余普通待处理卡（未触碰默认卡、未填必填卡、触碰后清空卡）
 *     进入 supersedeCardIds 候选，由服务端同事务按实际预条件收口。
 * F-03：任何已有未送达 submission 的卡（尤其 send_failed）是用户此前明确提交的失败回答，服务端绝不会将其
 * supersede；客户端也不得把它列入候选或假装已收口。已填且触碰时仍进入 submitCards 重试，清空后仅留卡待处理。
 */
export function planQaBatchSubmit<T extends { cardId: string; submission?: { delivery?: string; sendFailed?: boolean } | null }>(
  pendingCards: readonly T[],
  cardDrafts: Readonly<Record<string, { filled?: boolean; touched?: boolean } | undefined>>,
  hasComposerPayload: boolean,
): QaBatchSubmitPlan<T> {
  const filled = pendingCards.filter(card => cardDrafts[card.cardId]?.filled === true);
  const touchedFilled = filled.filter(card => cardDrafts[card.cardId]?.touched === true);
  const submitCards = !hasComposerPayload ? filled : touchedFilled;
  const submitted = new Set(submitCards.map(card => card.cardId));
  const supersedeCardIds = pendingCards
    .filter(card => !submitted.has(card.cardId) && (card.submission === null || card.submission === undefined))
    .map(card => card.cardId);
  return { submitCards, supersedeCardIds };
}

/** 返回本次 send 将真正提交选中项的卡（见 planQaBatchSubmit）。 */
export function selectCardsForBatchSubmit<T extends { cardId: string; submission?: { delivery?: string; sendFailed?: boolean } | null }>(
  pendingCards: readonly T[],
  cardDrafts: Readonly<Record<string, { filled?: boolean; touched?: boolean } | undefined>>,
  hasComposerPayload: boolean,
): T[] {
  return planQaBatchSubmit(pendingCards, cardDrafts, hasComposerPayload).submitCards;
}

/** 返回本次 send 将由服务端原子收口为终态（superseded / legacy answered_in_chat）的未提交卡 ID。 */
export function selectSupersedeCardIdsForBatchSubmit<T extends { cardId: string; submission?: { delivery?: string; sendFailed?: boolean } | null }>(
  pendingCards: readonly T[],
  cardDrafts: Readonly<Record<string, { filled?: boolean; touched?: boolean } | undefined>>,
  hasComposerPayload: boolean,
): string[] {
  return planQaBatchSubmit(pendingCards, cardDrafts, hasComposerPayload).supersedeCardIds;
}

export interface QaSendDisabledReasonInput {
  readonly sendDisabled: boolean;
  readonly busy: "send" | "read" | null;
  /** R242：需读取 allowNote 以决定禁用提示是否应告知可改填补充说明（缺省按允许备注口径，与客户端 allowNote !== false 一致）。 */
  readonly pendingCards: readonly (Pick<StoredChoiceCard, "mode"> & { readonly allowNote?: boolean })[];
  readonly filledPendingCount: number;
  readonly hasText: boolean;
  readonly hasImages: boolean;
  readonly hasAnnotations: boolean;
}

/**
 * R195 seq70 + R242：底栏「发送」处于禁用态时的无障碍原因（供 accessibilityHint 与 Web aria-description 共用）。
 * R242：submit 类草稿在 allowNote !== false 且补充说明非空时已由 ChoiceCardSurface 记为 filled=true（零勾选也放行），
 * 因此这里 filledPendingCount>0 时不会给出禁用原因；仅在双空等仍禁用场景输出提示，并对允许备注的卡明确提示「或填写补充说明」。
 */
export function deriveQaSendDisabledReason(input: QaSendDisabledReasonInput): string | undefined {
  if (!input.sendDisabled || input.busy !== null) return undefined;
  if (input.pendingCards.length > 0 && input.filledPendingCount === 0 && !input.hasText && !input.hasImages && !input.hasAnnotations) {
    const modes = new Set(input.pendingCards.map(card => card.mode ?? "multi"));
    const noteAllowed = input.pendingCards.some(card => card.allowNote !== false);
    if (modes.size === 1 && modes.has("single")) return noteAllowed ? "请选择一个选项或填写补充说明后再提交" : "请选择一个选项后再提交";
    if (modes.size === 1 && modes.has("text")) return "请输入回答或选择推荐答案后再提交";
    return noteAllowed ? "请至少勾选一项或填写补充说明后再提交" : "请至少勾选一项后再提交";
  }
  return "请输入追问内容或添加图片后再发送";
}

export interface QaAutoLeaveInput {
  readonly hasFailure: boolean;
  readonly remainingPendingCount: number;
  readonly remainingUnreadCount: number;
  readonly hasUnsentImages: boolean;
  readonly hasUnsentText: boolean;
  readonly hasUnsentAnnotations: boolean;
}

/**
 * 统一清零自动回主判定（sendBatch 与 markVisibleRead 共用）：
 * 无任何失败、本页剩余待确认卡与未读项全部归零、且底栏不存在未发送的图片/文字/批注草稿时自动关闭专注页返回主聊天。
 */
export function shouldAutoLeaveAfterQaAction(input: QaAutoLeaveInput): boolean {
  return !input.hasFailure
    && input.remainingPendingCount === 0
    && input.remainingUnreadCount === 0
    && !input.hasUnsentImages
    && !input.hasUnsentText
    && !input.hasUnsentAnnotations;
}
