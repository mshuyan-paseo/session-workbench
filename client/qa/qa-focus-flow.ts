/**
 * R161 问答专注页状态机（纯函数、零 React/RN/DOM 依赖）。
 *
 * 唯一职责：决定专注页当前展示哪一条，以及何时原地顺切/返回主会话。
 *  - activeIds 必须来自与「问答」列表完全相同的 deriveUnifiedQaInbox().active 顺序（含未接管 legacy 活跃条目）。
 *  - 只有「曾经处于活跃态（seenActive）」的当前条目离开活跃队列时才顺切；主动点开的已处理历史回看永远不误跳。
 *  - 顺切目标：在动作前的权威顺序里优先取当前条目之后的第一条仍活跃条目，队尾回绕队首；刚完成条目与已处理/归档项天然不在活跃集合中。
 *  - 动作回执与 metadata 推送任意先后到达均幂等：迟到回执（当前已不是它）被忽略，迟到/陈旧快照只按当前是否仍活跃决定停留或继续。
 */

export type QaFocusFlowEffect = "none" | "advance" | "leave";

export interface QaFocusFlowState {
  readonly currentId: string;
  /** 当前条目自打开/切换以来是否曾处于活跃队列。历史回看为 false。 */
  readonly seenActive: boolean;
  /** 最近一次已知的活跃权威顺序（含当前条目），用于顺延与回绕。 */
  readonly order: readonly string[];
  /** 已决定返回主会话或手动离开：此后一切事件幂等忽略，防止迟到的推送/回执再次跳转或二次离开。 */
  readonly terminated: boolean;
  /** R2 F-01：本地已完成墓碑映射（topicId → 完成时的 topic.revision），防止陈旧快照将已完成旧话题回绕复活。 */
  readonly completedTopics: ReadonlyMap<string, number>;
}

export interface QaFocusFlowStep {
  readonly state: QaFocusFlowState;
  readonly effect: QaFocusFlowEffect;
  readonly nextId: string | null;
  /** 仅在 effect==="leave" 时有意义：离开后仍剩余的活跃条目数（0 表示全零；历史回看仅供轻提示计数）。 */
  readonly remainingActive: number;
}

export interface QaFocusActionSuccessInput {
  readonly topicId: string;
  readonly activeIds: readonly string[];
  /** 服务端回执确认当前条目仍在活跃队列（例如同话题多卡只提交了部分，nextTopicId === 当前 topicId）。 */
  readonly stillActive?: boolean;
  /** R2 F-01：本次完成时话题的权威 revision（用于写入本地已完成墓碑）。 */
  readonly completedRevision?: number;
  /** R2 F-01：当前快照中各话题的 revision 映射（用于判定墓碑是否被新回合 revision > completedRevision 覆盖）。 */
  readonly revisions?: ReadonlyMap<string, number>;
}

function step(
  state: QaFocusFlowState,
  effect: QaFocusFlowEffect = "none",
  nextId: string | null = null,
  remainingActive = 0,
): QaFocusFlowStep {
  return { state, effect, nextId, remainingActive };
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function pruneAndFilterActive(
  activeIds: readonly string[],
  completedTopics: ReadonlyMap<string, number>,
  revisions?: ReadonlyMap<string, number>,
): { visibleActive: string[]; completedTopics: ReadonlyMap<string, number>; completedChanged: boolean } {
  if (completedTopics.size === 0) {
    return { visibleActive: [...activeIds], completedTopics, completedChanged: false };
  }
  let nextCompleted: Map<string, number> | null = null;
  if (revisions && revisions.size > 0) {
    for (const [id, completedRev] of completedTopics) {
      const snapshotRev = revisions.get(id);
      if (typeof snapshotRev === "number" && Number.isFinite(snapshotRev) && snapshotRev > completedRev) {
        if (!nextCompleted) nextCompleted = new Map(completedTopics);
        nextCompleted.delete(id);
      }
    }
  }
  const effectiveCompleted = nextCompleted ?? completedTopics;
  const visibleActive: string[] = [];
  for (const id of activeIds) {
    if (effectiveCompleted.has(id)) continue;
    visibleActive.push(id);
  }
  return { visibleActive, completedTopics: effectiveCompleted, completedChanged: nextCompleted !== null };
}

/** R161 回执语义：仅当成功回执的 nextTopicId 恰为当前 topicId 时，服务端确认当前话题仍然活跃（多卡部分提交）。 */
export function receiptKeepsCurrentActive(receipt: unknown, currentTopicId: string): boolean {
  if (!receipt || typeof receipt !== "object") return false;
  const r = receipt as { ok?: unknown; nextTopicId?: unknown };
  return r.ok === true && typeof r.nextTopicId === "string" && r.nextTopicId === currentTopicId;
}

/**
 * 在权威活跃顺序中挑选「当前条目之后的第一条仍活跃条目」，队尾回绕队首，始终跳过刚完成条目。
 * activeIds 可能来自仍在途的陈旧/新鲜快照；priorOrder 为动作前已知顺序（含当前条目）。
 */
export function pickNextActiveId(activeIds: readonly string[], completedId: string, priorOrder: readonly string[] = []): string | null {
  const remaining: string[] = [];
  const remainingSet = new Set<string>();
  for (const id of activeIds) {
    if (id === completedId || remainingSet.has(id)) continue;
    remainingSet.add(id);
    remaining.push(id);
  }
  if (remaining.length === 0) return null;
  if (priorOrder.length > 0) {
    const start = priorOrder.indexOf(completedId);
    if (start >= 0) {
      for (let offset = 1; offset < priorOrder.length; offset += 1) {
        const candidate = priorOrder[(start + offset) % priorOrder.length]!;
        if (candidate !== completedId && remainingSet.has(candidate)) return candidate;
      }
    }
  }
  return remaining[0]!;
}

/** 打开专注页时创建：活跃条目 seenActive=true；已处理历史回看 seenActive=false；初始无已完成墓碑。 */
export function createQaFocusFlow(initialId: string, activeIds: readonly string[]): QaFocusFlowState {
  const order = [...activeIds];
  return { currentId: initialId, seenActive: order.includes(initialId), order, terminated: false, completedTopics: new Map() };
}

function advanceOrLeave(
  state: QaFocusFlowState,
  visibleActive: readonly string[],
  completedId: string,
  priorOrder: readonly string[],
  completedTopics: ReadonlyMap<string, number>,
): QaFocusFlowStep {
  const next = pickNextActiveId(visibleActive, completedId, priorOrder);
  if (next === null) {
    return step({ ...state, terminated: true, completedTopics: new Map() }, "leave", null, 0);
  }
  const remainingOrder = visibleActive.filter(id => id !== completedId);
  return step(
    { ...state, currentId: next, seenActive: remainingOrder.includes(next), order: remainingOrder, terminated: false, completedTopics },
    "advance",
    next,
    remainingOrder.length,
  );
}

/** 权威快照（metadata 推送/本地派生）变化：当前仍活跃则停留；曾活跃的当前离队则自动顺切或返回；历史回看不误跳。 */
export function viewChanged(
  state: QaFocusFlowState,
  activeIds: readonly string[],
  revisions?: ReadonlyMap<string, number>,
): QaFocusFlowStep {
  if (state.terminated) return step(state);
  const { visibleActive, completedTopics, completedChanged } = pruneAndFilterActive(activeIds, state.completedTopics, revisions);
  if (visibleActive.includes(state.currentId)) {
    if (state.seenActive && !completedChanged && sameOrder(state.order, visibleActive)) return step(state);
    return step({ ...state, seenActive: true, order: visibleActive, completedTopics });
  }
  if (!state.seenActive) {
    if (!completedChanged && sameOrder(state.order, visibleActive)) return step(state);
    return step({ ...state, order: visibleActive, completedTopics });
  }
  return advanceOrLeave(state, visibleActive, state.currentId, state.order, completedTopics);
}

/** 动作成功回执到达：处理部分提交停留、离队写入墓碑并顺切、全零或历史回看清空墓碑返回；迟到回执幂等忽略。 */
export function actionSucceeded(state: QaFocusFlowState, input: QaFocusActionSuccessInput): QaFocusFlowStep {
  const { topicId, activeIds, stillActive = false, completedRevision, revisions } = input;
  if (state.terminated || state.currentId !== topicId) return step(state);
  const { visibleActive, completedTopics } = pruneAndFilterActive(activeIds, state.completedTopics, revisions);
  if (stillActive) {
    const hasCurrent = visibleActive.includes(topicId);
    return step({ ...state, seenActive: true, order: hasCurrent ? visibleActive : state.order, completedTopics });
  }
  if (!state.seenActive) {
    const remaining = visibleActive.filter(id => id !== topicId).length;
    return step({ ...state, terminated: true, completedTopics: new Map() }, "leave", null, remaining);
  }
  const recordedRev = typeof completedRevision === "number" && Number.isFinite(completedRevision)
    ? completedRevision
    : (revisions?.get(topicId) ?? 0);
  const nextCompleted = new Map(completedTopics);
  const prevRev = nextCompleted.get(topicId);
  nextCompleted.set(topicId, prevRev === undefined ? recordedRev : Math.max(prevRev, recordedRev));
  return advanceOrLeave(state, visibleActive, topicId, state.order, nextCompleted);
}

/** 暂不处理 / Esc / 宿主关闭：立即终止流转、清空本次专注会话墓碑并返回主会话，绝不顺切，也不改变活跃队列。 */
export function manualLeave(state: QaFocusFlowState): QaFocusFlowStep {
  if (state.terminated) return step(state);
  return step({ ...state, terminated: true, completedTopics: new Map() }, "leave", null, 0);
}
