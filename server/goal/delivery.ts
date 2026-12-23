import { GOAL_MESSAGE_PREFIX, type GoalDoc, type GoalObstruction, type GoalRetryPlan } from "../../shared/goal/contracts.ts";
import { hasWaitingWork, type GoalLiveSnapshot } from "../../shared/goal/runtime.ts";
import type { GoalAgentSnapshot, GoalPaseoApi } from "./engine.ts";
import { GOAL_REMOTE_QUERY_TIMEOUT_MS, withIoTimeout } from "./remote-probe.ts";

export interface PreAuthSnapshot {
  messageId: string;
  lastContinuedTurnId: string | null;
  hadAuthKey: boolean;
  retryPlan?: GoalRetryPlan;
  obstruction?: GoalObstruction;
}

export type OwnershipSettlement = "accepted" | "withdrawn" | "lookup_only";

export function parseContinuationIdentity(messageId: string, agentId: string): { action: "goal-relay" | "goal-continue"; ref: string } | null {
  if (!messageId.startsWith(GOAL_MESSAGE_PREFIX)) return null;
  const parts = messageId.slice(GOAL_MESSAGE_PREFIX.length).split(":");
  if (parts.length < 4) return null;
  const action = parts.shift();
  const nonce = parts.pop();
  const ref = parts.pop();
  if (!nonce || !ref || parts.join(":") !== agentId) return null;
  if (action !== "goal-relay" && action !== "goal-continue") return null;
  return { action, ref };
}

function matchesMessageId(entry: { id?: unknown; messageId?: unknown; clientMessageId?: unknown } | null | undefined, messageId: string): boolean {
  return entry?.id === messageId || entry?.messageId === messageId || entry?.clientMessageId === messageId;
}

/** 权威只读查询：分页时间线 + 可选只读队列；任何异常/截断/空响应均返回 unknown，绝不当 absent 重发。 */
export async function lookupContinuationOutcome(api: GoalPaseoApi, agentId: string, messageId: string): Promise<"delivered" | "absent" | "unknown"> {
  const ref = api.agents.ref(agentId);
  let cursor: { epoch: string; seq: number } | undefined;
  try {
    for (let pageNo = 0; pageNo < 20; pageNo += 1) {
      const page = await withIoTimeout(Promise.resolve(ref.timeline.refetch({
        direction: cursor ? "before" : "tail",
        limit: 200,
        wholeTurns: true,
        ...(cursor ? { cursor } : {}),
      })), GOAL_REMOTE_QUERY_TIMEOUT_MS);
      if (!page || !Array.isArray(page.entries)) return "unknown";
      if (page.entries.some(entry => matchesMessageId(entry.item, messageId))) return "delivered";
      if (page.hasOlder === true && !page.startCursor) return "unknown";
      if (!page.hasOlder) break;
      if (!page.startCursor) return "unknown";
      cursor = page.startCursor;
      if (pageNo === 19) return "unknown";
    }
  } catch {
    return "unknown";
  }
  try {
    const queue = ref.queue;
    if (queue && typeof queue.list === "function") {
      const result = await withIoTimeout(Promise.resolve(queue.list()), GOAL_REMOTE_QUERY_TIMEOUT_MS);
      if (result === null || result === undefined) return "unknown";
      if ((result.items ?? []).some(item => matchesMessageId(item, messageId))) return "delivered";
    }
  } catch {
    return "unknown";
  }
  return "absent";
}

/** 读取宿主最新任意带 turnId 的条目（不限 user_message，覆盖子会话通知/定时任务/跨会话消息）。 */
export async function hostTurnBaseline(api: GoalPaseoApi, agentId: string, limit = 30): Promise<{ ok: boolean; turnId: string | null }> {
  try {
    const page = await withIoTimeout(
      Promise.resolve(api.agents.ref(agentId).timeline.refetch({ direction: "tail", limit, wholeTurns: true })),
      GOAL_REMOTE_QUERY_TIMEOUT_MS,
    );
    if (page?.hasOlder === true && !page.startCursor) return { ok: false, turnId: null };
    for (const entry of [...(page?.entries ?? [])].reverse()) {
      if (typeof entry.turnId === "string" && entry.turnId.length > 0) return { ok: true, turnId: entry.turnId };
    }
    return { ok: true, turnId: null };
  } catch {
    return { ok: false, turnId: null };
  }
}

/**
 * R57-F1：整轮“权威成功终局证据”判定（补判离线回合专用）。
 * 宿主 0.22.3 的 attentionReason:"finished" 只衡量 running→idle 的未读完成提醒
 *（agent-manager.js checkAndSetAttention），取消回合同样写 finished；公开时间线也没有
 * turn_completed/turn_canceled 终局条目（它们是流事件）。因此补判绝不能仅凭 finished 判 completed。
 * 这里以“该回合最后一个 assistant_message/tool_call 终局项”作为可公开核验的成功证据：
 *   - 末尾是非空 assistant_message（模型最终回答）→ 成功终局；
 *   - 末尾是 status:"completed" 的 tool_call（如子会话通知回合）→ 成功终局；
 *   - 末尾是 canceled/running/failed 的 tool_call，或没有任何终局项（被中止/无输出）→ 非成功，保守未知。
 * 工具过程中的 failed/canceled 若其后仍有最终 assistant_message，则不影响整轮成功判定。
 */
export function hasCompletedTurnTerminal(entries: ReadonlyArray<{ item?: { type?: string; text?: unknown; status?: unknown } | null }>): boolean {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i]?.item;
    if (!item) continue;
    if (item.type === "assistant_message") return typeof item.text === "string" && item.text.trim().length > 0;
    if (item.type === "tool_call") return item.status === "completed";
  }
  return false;
}

/** 裁决 2：授权/重发前在事务内重读宿主状态与最新 turnId（不限条目类型）；变化即放弃本次发送。 */
export async function hostReadyForDelivery(
  api: GoalPaseoApi,
  agentId: string,
  goal: GoalDoc,
  liveOf: (snap: GoalAgentSnapshot) => GoalLiveSnapshot,
  isArchived: (snap: unknown) => boolean,
): Promise<{ ok: boolean; snap?: GoalAgentSnapshot }> {
  let snap: GoalAgentSnapshot | null | undefined;
  try { snap = (await api.agents.ref(agentId).refresh())?.agent; } catch { return { ok: false }; }
  if (!snap || isArchived(snap)) return { ok: false };
  if (snap.status !== "idle" && snap.status !== "closed" && snap.status !== "error") return { ok: false };
  if (snap.nextTurnPending === true) return { ok: false };
  const live = liveOf(snap);
  if ((live.waitingOn ?? 0) > 0 || (live.localWaitingOn ?? 0) > 0 || (live.backgroundWork?.count ?? 0) > 0 || hasWaitingWork(goal, live)) return { ok: false };
  const latest = await hostTurnBaseline(api, agentId, 2);
  if (!latest.ok) return { ok: false };
  if (latest.turnId !== null && goal.lastTurn?.turnId && latest.turnId !== goal.lastTurn.turnId) return { ok: false };
  return { ok: true, snap };
}

/**
 * 排队归属确认（0.22.3 queue.list / queue.withdraw）：
 * - 消息仍在队列中，且期间世代/在途操作已变或宿主正在运行别的回合 → 立即撤回；
 * - 撤回成功返回 withdrawn；already_dispatching/not_found 返回 accepted；
 * - 查询/刷新/撤回抛错或超时返回 lookup_only，绝不静默当已受理计数。
 */
export async function settleDispatchedOwnership(
  refHandle: any,
  messageId: string,
  hasCompeted: () => boolean,
): Promise<OwnershipSettlement> {
  const queue: any = refHandle?.queue;
  if (!queue || typeof queue.list !== "function" || typeof queue.withdraw !== "function") return "accepted";
  try {
    const state = await withIoTimeout(Promise.resolve(queue.list()), GOAL_REMOTE_QUERY_TIMEOUT_MS);
    if (state === null || state === undefined) return "lookup_only";
    const mine = Array.isArray(state.items) && state.items.some((item: any) => matchesMessageId(item, messageId));
    if (!mine) return "accepted";
    let otherTurnRunning = false;
    const refreshed = await withIoTimeout(Promise.resolve(refHandle.refresh()), GOAL_REMOTE_QUERY_TIMEOUT_MS);
    const snap = refreshed?.agent;
    if (snap && (snap.status === "running" || snap.status === "initializing")) {
      otherTurnRunning = true;
    }
    if (hasCompeted() || otherTurnRunning) {
      const withdrawn = await withIoTimeout(Promise.resolve(queue.withdraw(messageId)), GOAL_REMOTE_QUERY_TIMEOUT_MS);
      if (withdrawn?.withdrawn === true) return "withdrawn";
    }
    return "accepted";
  } catch {
    return "lookup_only";
  }
}

/**
 * 撤回成功后完整回到未发送状态：清意图与自动标记、撤销本次追加的频率时间戳与已续回合标记、恢复上一已续回合号。
 * 若期间已有其他操作（如暂停/清除/真实用户回合）清除了该意图，返回 null 不覆盖新事实。
 */
export function rollbackWithdrawnDoc(fresh: GoalDoc, identity: string, now: number, snapshot?: PreAuthSnapshot): GoalDoc | null {
  const intent = fresh.continuationIntent;
  if (!intent || intent.messageId !== identity || intent.sentAt !== undefined) return null;
  let recent: number[] | undefined = fresh.recentContinuations ? [...fresh.recentContinuations] : undefined;
  if (recent) {
    const idx = recent.lastIndexOf(intent.at);
    if (idx >= 0) recent.splice(idx, 1);
    if (recent.length === 0) recent = undefined;
  }
  let continued: string[] | undefined = fresh.continuedTurnIds ? [...fresh.continuedTurnIds] : undefined;
  if (continued && !(snapshot?.hadAuthKey)) {
    const idx = continued.lastIndexOf(intent.key);
    if (idx >= 0) continued.splice(idx, 1);
    if (continued.length === 0) continued = undefined;
  }
  const lastContinuedTurnId = snapshot
    ? (fresh.lastContinuedTurnId === intent.turnId ? snapshot.lastContinuedTurnId : fresh.lastContinuedTurnId)
    : (fresh.lastContinuedTurnId === intent.turnId ? null : fresh.lastContinuedTurnId);
  return {
    ...fresh,
    updatedAt: now,
    continuationIntent: undefined,
    awaitingAutoTurn: undefined,
    autoTurn: undefined,
    recentContinuations: recent,
    continuedTurnIds: continued,
    lastContinuedTurnId,
    ...(snapshot?.retryPlan && fresh.retryPlan === undefined && fresh.obstruction === undefined ? { retryPlan: snapshot.retryPlan, obstruction: snapshot.obstruction } : {}),
  };
}
