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

/** 判断某张卡是否处于服务端已持久受理的在途提交态（pending/queued，并非不可逆终态，允许后续 sent/failed 覆盖）。 */
export function isInFlightChoiceCard(card: StoredChoiceCard): boolean {
  if (!card.submission || card.submission.sendFailed === true) return false;
  return card.submission.delivery === "pending" || card.submission.delivery === "queued";
}

/** 判断某张卡是否为权威发送失败态（允许用户同屏重试，绝不可被之前的在途 pending/queued 覆盖吞掉）。 */
export function isFailedChoiceCard(card: StoredChoiceCard): boolean {
  if (!card.submission) return false;
  return card.submission.sendFailed === true || card.submission.delivery === "failed";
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

export interface MonotonicQaSnapshotState {
  agentId: string;
  highestDocRevision: number;
  lastQa: QaDoc | null;
  lastChoices: ChoicesDoc | null;
  terminalCards: Map<string, StoredChoiceCard>;
  /** F-03：记录在途 pending/queued 卡，仅拦截倒退回裸 awaiting 的旧快照，绝不阻断权威 sent/failed。 */
  inFlightCards: Map<string, StoredChoiceCard>;
}

export function createMonotonicQaSnapshotState(agentId: string): MonotonicQaSnapshotState {
  return {
    agentId,
    highestDocRevision: 0,
    lastQa: null,
    lastChoices: null,
    terminalCards: new Map(),
    inFlightCards: new Map(),
  };
}

/**
 * R195 seq57 + 终审 F-03：复用 v0.8.5 qa-focus-flow 的 docRevision 只进不退保护 + 分层卡片单调锁。
 *  1) 主防线：若入站 qaDoc.revision < highestDocRevision，整帧判定为旧快照乱序重放，保留高水位快照；
 *  2) 不可逆终态锁（terminalCards）：一旦观测到 sent/resolved/expired/archived，绝不回退；
 *  3) 在途单调锁（inFlightCards）：观测到 pending/queued 时，仅拦截倒退回裸 awaiting 的旧快照；
 *     一旦服务端权威 sent 或 failed 到达，立即放行并解除在途锁，绝不吞掉真实失败回翻。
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
    state.lastQa = null;
    state.lastChoices = null;
    state.terminalCards.clear();
    state.inFlightCards.clear();
  }

  let qaDoc = incomingQa;
  let choicesDoc = incomingChoices;

  if (incomingQa !== null) {
    const rev = Number.isInteger(incomingQa.revision) && incomingQa.revision > 0 ? incomingQa.revision : 0;
    if (state.highestDocRevision > 0 && rev > 0 && rev < state.highestDocRevision) {
      // 主防线：整帧丢弃更旧 docRevision 的乱序快照
      qaDoc = state.lastQa;
      choicesDoc = state.lastChoices;
    } else {
      if (rev > state.highestDocRevision) state.highestDocRevision = rev;
      state.lastQa = incomingQa;
      state.lastChoices = incomingChoices;
    }
  } else if (state.lastQa === null) {
    state.lastChoices = incomingChoices;
  }

  if (choicesDoc) {
    for (const [cardId, card] of Object.entries(choicesDoc.cards)) {
      if (isTerminalChoiceCard(card, now)) {
        state.terminalCards.set(cardId, card);
        state.inFlightCards.delete(cardId);
      } else if (isFailedChoiceCard(card)) {
        // 权威失败回翻：若卡尚未进入不可逆终态，解除在途锁并如实放行失败态供用户重试
        if (!state.terminalCards.has(cardId)) {
          state.inFlightCards.delete(cardId);
        }
      } else if (isInFlightChoiceCard(card)) {
        if (!state.terminalCards.has(cardId)) {
          state.inFlightCards.set(cardId, card);
        }
      }
    }
  }

  // 次防线 A：对已锁定的权威终态卡，绝不允许更旧快照把它退回 awaiting/send_failed/in-flight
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

  // 次防线 B：对在途 pending/queued 卡，仅拦截倒退回裸 awaiting（无 submission 且无 resolved）的旧快照；
  // 权威 sent/failed 已在上方放行并清锁。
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

  const blockedFromAwaiting = new Set<string>([...state.terminalCards.keys(), ...state.inFlightCards.keys()]);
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

/**
 * R191 F-02：区分“用户显式纳入本次提交的卡”与“仅因 defaultChecked 非空的未触碰默认卡”。
 *  - 若底栏无任何追问文字/批注/图片，且没有任何卡被显式触碰 → 保留一键确认，提交全部已填充默认卡；
 *  - 只要用户输入了追问文字/批注/图片，或显式触碰过某些卡 → 仅提交被用户显式触碰且已填充的卡，
 *    绝不把未触碰的默认勾选卡随追问一起悄悄提交。
 */
export function selectCardsForBatchSubmit<T extends { cardId: string }>(
  pendingCards: readonly T[],
  cardDrafts: Readonly<Record<string, { filled?: boolean; touched?: boolean } | undefined>>,
  hasComposerPayload: boolean,
): T[] {
  const filled = pendingCards.filter(card => cardDrafts[card.cardId]?.filled === true);
  const touchedFilled = filled.filter(card => cardDrafts[card.cardId]?.touched === true);
  if (!hasComposerPayload && touchedFilled.length === 0) {
    return filled;
  }
  return touchedFilled;
}

export interface QaSendDisabledReasonInput {
  readonly sendDisabled: boolean;
  readonly busy: "send" | "read" | null;
  readonly pendingCards: readonly Pick<StoredChoiceCard, "mode">[];
  readonly filledPendingCount: number;
  readonly hasText: boolean;
  readonly hasImages: boolean;
  readonly hasAnnotations: boolean;
}

/** R195 seq70：底栏「发送」处于禁用态时的无障碍原因（供 accessibilityHint 与 Web aria-description 共用）。 */
export function deriveQaSendDisabledReason(input: QaSendDisabledReasonInput): string | undefined {
  if (!input.sendDisabled || input.busy !== null) return undefined;
  if (input.pendingCards.length > 0 && input.filledPendingCount === 0 && !input.hasText && !input.hasImages && !input.hasAnnotations) {
    const modes = new Set(input.pendingCards.map(card => card.mode ?? "multi"));
    if (modes.size === 1 && modes.has("single")) return "请选择一个选项后再提交";
    if (modes.size === 1 && modes.has("text")) return "请输入回答或选择推荐答案后再提交";
    return "请至少勾选一项后再提交";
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
