import { GOAL_MESSAGE_PREFIX, isGoalManagedMessageId, type GoalDoc, type GoalObstruction, type GoalRetryPlan } from "../../shared/goal/contracts.ts";
import { countedBackgroundWork, hasWaitingWork, type GoalLiveSnapshot } from "../../shared/goal/runtime.ts";
import type { GoalAgentSnapshot, GoalPaseoApi } from "./engine.ts";
import { GOAL_REMOTE_QUERY_TIMEOUT_MS, withIoTimeout } from "./remote-probe.ts";
import { classifyHostTimelineEntries, lookupHostQueueMessage, type HostTimelineMatch } from "../host-delivery.ts";
import { latestTurnId, scanTimeline, type TimelineLike } from "../timeline-reader.ts";

/** R221 D-C5 explicit delivery-lookup budgets (old fixed 20 pages collapsed under 0.23 byte caps). */
export const GOAL_DELIVERY_MAX_PAGES = 200;
export const GOAL_DELIVERY_MAX_ENTRIES = 40_000;
export const GOAL_DELIVERY_MAX_BYTES = 64 * 1024 * 1024;

export interface PreAuthSnapshot {
  messageId: string;
  lastContinuedTurnId: string | null;
  hadAuthKey: boolean;
  retryPlan?: GoalRetryPlan;
  obstruction?: GoalObstruction;
}

export type OwnershipSettlement = "accepted" | "withdrawn" | "lookup_only";

export function parseContinuationIdentity(messageId: string, agentId: string): { action: "goal-relay" | "goal-continue"; ref: string } | null {
  if (!isGoalManagedMessageId(messageId)) return null;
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

/**
 * R117 M-02：权威只读查询统一复用 `server/host-delivery.ts` 的严格送达契约。
 * - 只有 item.type==="user_message"、同 id 命中、非 rejected 且 entry.turnId 非空才 delivered；
 * - 匹配到 rejected / 无有效 turnId / 畸形条目 / 畸形 entries / 查询异常/超限 → unknown；
 * - 队列项只证明宿主仍持有未完成消息：命中 → unknown（绝不当已入回合，不补记 sent/reminded），
 *   队列查询失败/返回空 → unknown；时间线与队列均确认无该 id 才 absent。
 */
export async function lookupContinuationOutcome(api: GoalPaseoApi, agentId: string, messageId: string): Promise<"delivered" | "absent" | "unknown"> {
  const ref = api.agents.ref(agentId);
  const state: { match: HostTimelineMatch | null } = { match: null };
  try {
    const scan = await scanTimeline<unknown>(ref.timeline as unknown as TimelineLike<unknown>, {
      limit: 200,
      wholeTurns: true,
      maxPages: GOAL_DELIVERY_MAX_PAGES,
      maxEntries: GOAL_DELIVERY_MAX_ENTRIES,
      maxBytes: GOAL_DELIVERY_MAX_BYTES,
      timeoutMs: GOAL_REMOTE_QUERY_TIMEOUT_MS,
      onPage(entries) {
        const found = classifyHostTimelineEntries(entries, messageId);
        if (found.status !== "not_found") {
          state.match = found;
          return "stop";
        }
        return undefined;
      },
    });
    const matched = state.match as HostTimelineMatch | null;
    if (matched !== null && matched.status === "accepted") return "delivered";
    if (matched !== null && (matched.status === "unaccepted" || matched.status === "malformed")) return "unknown";
    // Budget exhaustion/transport malformation is explicitly unknown, never "absent".
    if (!scan.complete) return "unknown";
  } catch {
    return "unknown";
  }
  try {
    const queue = ref.queue;
    if (queue && typeof queue.list === "function") {
      const result = await withIoTimeout(Promise.resolve(queue.list()), GOAL_REMOTE_QUERY_TIMEOUT_MS);
      const lookup = lookupHostQueueMessage(result, messageId);
      if (!lookup.ok) return "unknown";
      // 仍在宿主待发送队列：只能证明「未完成/尚未入回合」，绝不冒充 accepted。
      if (lookup.present) return "unknown";
    }
  } catch {
    return "unknown";
  }
  return "absent";
}

/** 读取宿主最新任意带 turnId 的条目（不限 user_message，覆盖子会话通知/定时任务/跨会话消息）。 */
export async function hostTurnBaseline(api: GoalPaseoApi, agentId: string, limit = 30): Promise<{ ok: boolean; turnId: string | null }> {
  try {
    void limit;
    const latest = await latestTurnId<unknown>(
      api.agents.ref(agentId).timeline as unknown as TimelineLike<unknown>,
      { timeoutMs: GOAL_REMOTE_QUERY_TIMEOUT_MS },
    );
    return { ok: latest.ok, turnId: latest.turnId };
  } catch {
    return { ok: false, turnId: null };
  }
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
  if ((live.waitingOn ?? 0) > 0 || (live.localWaitingOn ?? 0) > 0 || countedBackgroundWork(live.backgroundWork) > 0 || hasWaitingWork(goal, live)) return { ok: false };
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
  // R88：普通续跑正文捎带的需求守卫提醒随续跑意图一起撤回时，必须同时清掉它的待确认 pending（不写已提醒指纹）。
  let requirementWake = fresh.requirementWake;
  if (requirementWake?.pending?.messageId === identity) {
    const { pending: _pending, ...rest } = requirementWake;
    requirementWake = Object.keys(rest).length > 0 ? rest : undefined;
  }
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
    requirementWake,
    awaitingAutoTurn: undefined,
    autoTurn: undefined,
    recentContinuations: recent,
    continuedTurnIds: continued,
    lastContinuedTurnId,
    ...(snapshot?.retryPlan && fresh.retryPlan === undefined && fresh.obstruction === undefined ? { retryPlan: snapshot.retryPlan, obstruction: snapshot.obstruction } : {}),
  };
}
