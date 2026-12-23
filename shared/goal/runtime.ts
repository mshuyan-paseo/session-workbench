import { goalVisible, type GoalDoc, type GoalLastTurn, type GoalObstruction, type GoalStopReason } from "./contracts.ts";

/**
 * 派单 143-B（目标模式状态机，主控定稿 2026-12-23）：唯一状态判定。
 *
 * 只存事实，不存状态：目标文档保存意图、上一回合宿主结果、阻碍原因、计数与续跑意图；
 * 状态一律由引擎、胶囊、面板共用这一个纯函数 `decide(facts, now)` 现算（灵动岛按报告契约接入）。
 * 判定顺序严格按设计第三节 1-11，取第一个命中项。
 */

export interface GoalLiveSnapshot {
  /** 宿主原生状态枚举：initializing | idle | running | error | closed。 */
  status: string;
  nextTurnPending?: boolean;
  /** undefined 表示「未知」（观察降级/快照未到达），绝不等同于 0。 */
  waitingOn?: number;
  localWaitingOn?: number;
  backgroundWork?: { count: number } | null;
  /** 未处理的权限请求/问询卡片（宿主完整快照 pendingPermissions；可为数量或数组）。 */
  pendingPermissions?: number | readonly unknown[];
}

export interface GoalFacts {
  doc: GoalDoc | null | undefined;
  live: GoalLiveSnapshot | null | undefined;
}

export type GoalDecisionState =
  | "hidden"
  | "paused"
  | "unknown"
  | "waiting_user"
  | "running"
  | "conversing"
  | "waiting"
  | "blocked"
  | "stopped"
  | "resuming";

export interface GoalDecision {
  state: GoalDecisionState;
  /** 停下/受阻/已停/对话中的原因码；其余为 null。 */
  reason: GoalStopReason | null;
  /** 等待子任务时的补充说明（如某主机离线），其余为 null。 */
  note: string | null;
  /** 需要客户端定时重评估的时刻（已发出续跑意图等待生效的确认窗口），否则 null。 */
  recheckAt: number | null;
  /** 只有 resuming 且 action === "continue" 时引擎才允许发送一次续跑。 */
  action: "none" | "continue";
  /** unknown 的细分：拿不到实时快照 / 实时快照尚不可用 / 上一回合结果无法确认。 */
  cause: "live_missing" | "live_not_ready" | "turn_unknown" | null;
  /** 与文案口径一致的展示文本（胶囊/面板/报告共用）。 */
  text: string;
}

/** 兼容既有调用点的类型别名（与 GoalDecision 完全同一结构）。 */
export type GoalRuntime = GoalDecision;

/** 接力/续跑发出后的确认窗口（默认 30 秒，可配置、可注入时钟）。 */
export const DEFAULT_RESUME_WINDOW_MS = 30_000;

/** 连续无进展自动续跑回合上限（设计第六节）。 */
export const GOAL_NO_PROGRESS_LIMIT = 3;

const BLOCKED_REASONS = new Set<GoalStopReason>([
  "turn_failed", "network_timeout", "process_exit", "quota_wait", "send_failed", "agent_error", "relay_missed", "native_loop_lost", "unknown",
]);
const STOPPED_REASONS = new Set<GoalStopReason>(["user_stopped", "max_continuations", "no_progress"]);

/** 简短原因文案（胶囊“受阻/已停 · 原因”、面板执行行共用）。 */
export const GOAL_STOP_REASON_LABEL: Record<GoalStopReason, string> = {
  user_stopped: "上一回合被中止",
  user_paused: "已手动暂停",
  turn_failed: "回合失败",
  network_timeout: "网络超时",
  process_exit: "进程退出",
  max_continuations: "续跑次数已用尽",
  no_progress: "没有新进展",
  send_failed: "续跑发送失败",
  agent_error: "会话报错",
  quota_wait: "额度已用完",
  relay_missed: "续跑未生效",
  native_loop_lost: "原生目标循环丢失",
  unknown: "原因未知",
};

/** 停下时告诉用户怎么恢复（面板提示位）。 */
export const GOAL_STOP_REASON_HINT: Record<GoalStopReason, string> = {
  user_stopped: "直接发消息即可恢复：该轮正常结束后目标继续推进；也可以点「继续」立即恢复。",
  user_paused: "点「继续」后恢复自动续跑；普通对话不会解除暂停。",
  turn_failed: "查看会话报错并处理后再点「继续」；不会自动重试。",
  network_timeout: "检查网络后再点「继续」；不会自动重试。",
  process_exit: "会话进程已退出；重新打开会话后再点「继续」。",
  max_continuations: "点「继续」会清零续跑次数并重新开始；也可直接发消息继续目标。",
  no_progress: "点「继续」或发消息补充目标后再继续；连续 3 次无进展会自动停下。",
  send_failed: "续跑消息没有发出去；确认会话可用后点「继续」。",
  agent_error: "查看会话错误状态并处理后再点「继续」。",
  quota_wait: "额度用完后不会自动重试；补充额度或更换账号后点「继续」或发消息。",
  relay_missed: "续跑消息已发出但回合没有开始；请检查会话后点「继续」。",
  native_loop_lost: "点「继续」重新交由引擎接管。",
  unknown: "点「继续」重新判定。",
};

export const GOAL_DECISION_LABEL: Record<GoalDecisionState, string> = {
  hidden: "",
  paused: "已暂停",
  unknown: "状态未知",
  waiting_user: "等待你确认",
  running: "运行中",
  conversing: "未运行",
  waiting: "等待子任务",
  blocked: "受阻",
  stopped: "已停",
  resuming: "即将继续",
};

/** 旧导出名保留给既有 UI 代码/文档引用：状态基础文案与 decide 输出一一对应。 */
export const GOAL_RUNTIME_LABEL = GOAL_DECISION_LABEL;

function pendingPermissionsCount(live: GoalLiveSnapshot): number {
  const value = live.pendingPermissions;
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : 0;
  if (Array.isArray(value)) return value.length;
  return 0;
}

/** 旧文档 loop.state 只读兼容：换算为暂停/阻碍事实，不再作为结论信任。 */
function obstructionOf(doc: GoalDoc): GoalObstruction | null {
  // 派单150：旧版落盘的实时状态镜像不作为事实；agent_error 由 lastTurn 重判，agent_closed 视为不存在。
  if (doc.obstruction) {
    const legacyReason = (doc.obstruction.reason as string);
    if (legacyReason !== "agent_closed" && legacyReason !== "agent_error") return doc.obstruction;
  }
  const loop = doc.loop;
  if (loop?.state === "stalled" && loop.reason && loop.reason !== "user_paused") {
    return { reason: loop.reason, since: loop.since };
  }
  // 旧版 bug 现场：续跑次数已用尽但 loop 仍是 running 且无新的上一回合事实 → 换算为已停·达到上限。
  if (!doc.lastTurn && loop && (loop.state === "running" || loop.state === "resuming") && doc.continuationCount >= doc.maxContinuations) {
    return { reason: "max_continuations", since: loop.since };
  }
  return null;
}

function pausedOf(doc: GoalDoc): boolean {
  if (doc.paused === true) return true;
  return doc.loop?.state === "stalled" && doc.loop.reason === "user_paused";
}

/** 旧文档 loop.state 只读兼容：waiting/resuming 代表上一回合正常结束（由引擎旧版写入的结论换算为事实）。 */
function lastTurnOf(doc: GoalDoc): GoalLastTurn | undefined {
  if (doc.lastTurn) return doc.lastTurn.interruptedBySwitch === true ? undefined : doc.lastTurn;
  const loop = doc.loop;
  if (loop && (loop.state === "waiting" || loop.state === "resuming")) {
    return { turnId: loop.lastTurnId ?? null, outcome: "completed", at: loop.since };
  }
  return undefined;
}

function remoteNoteOf(doc: GoalDoc): string | null {
  const rw = doc.remoteWait;
  if (!rw) return null;
  const offline = (rw.offline ?? []).filter(name => name.trim().length > 0);
  if (offline.length > 0) return `（${offline.join("、")} 离线）`;
  if (rw.unconfirmed) return "（主机状态未知，可能离线）";
  if (rw.childrenUnknown) return "（子会话状态未知）";
  return null;
}

function hasWaitingWork(doc: GoalDoc, live: GoalLiveSnapshot): boolean {
  const waitingOn = live.waitingOn ?? 0;
  const localWaitingOn = live.localWaitingOn ?? 0;
  if (waitingOn > 0 || localWaitingOn > 0) return true;
  if ((live.backgroundWork?.count ?? 0) > 0) return true;
  if (doc.waitingLocal === true) return true;
  return !!doc.remoteWait && (doc.remoteWait.hosts.length > 0 || doc.remoteWait.unconfirmed === true || doc.remoteWait.childrenUnknown === true);
}

function turnKey(turn: GoalLastTurn): string {
  return turn.turnId ?? "__null__";
}

/**
 * 目标模式唯一状态判定（纯函数）。按设计第三节顺序取第一个命中状态。
 */
export function decide(facts: GoalFacts, now: number, windowMs: number = DEFAULT_RESUME_WINDOW_MS): GoalDecision {
  const { doc, live } = facts;
  const base = (patch: Partial<GoalDecision> & Pick<GoalDecision, "state">): GoalDecision => ({
    reason: null,
    note: null,
    recheckAt: null,
    action: "none",
    cause: null,
    text: GOAL_DECISION_LABEL[patch.state],
    ...patch,
  });

  // 1 隐藏
  if (!goalVisible(doc)) return base({ state: "hidden" });
  // 2 已暂停
  if (pausedOf(doc)) return base({ state: "paused", reason: "user_paused" });
  // 3 未知（拿不到实时快照 / 快照尚不可用）
  if (!live) return base({ state: "unknown", cause: "live_missing" });
  if (live.status === "initializing") return base({ state: "unknown", cause: "live_not_ready" });
  // 4 等待你（未处理的权限请求或显式确认）
  if (pendingPermissionsCount(live) > 0) return base({ state: "waiting_user" });

  const obstruction = obstructionOf(doc);
  const liveRunning = live.status === "running" || live.nextTurnPending === true;

  // 5 运行中 / 6 对话中
  if (liveRunning) {
    if (!obstruction) return base({ state: "running" });
    const reason = obstruction.reason;
    return base({ state: "conversing", reason, text: `${GOAL_DECISION_LABEL.conversing} · ${GOAL_STOP_REASON_LABEL[reason]}` });
  }

  // 派单150（四点六）：closed 只是未载入内存，与 idle 用同一套判定；error 是旧回合结果镜像，不单独作停止原因。
  const settled = live.status === "idle" || live.status === "closed";
  const resumeRequested = doc.resumeRequestedAt !== undefined;
  const errorQualified = live.status === "error" && (doc.switchRelay !== undefined || resumeRequested);
  // 7 等待子任务（实时 idle/closed 且有子会话/后台工作，或已记录的远端等待；重启后不清除已记录 remoteWait）
  if (settled && hasWaitingWork(doc, live)) {
    const note = remoteNoteOf(doc);
    return base({ state: "waiting", note, text: `${GOAL_DECISION_LABEL.waiting}${note ?? ""}` });
  }

  // 8 受阻 / 9 已停：只据落盘事实（旧 agent_error 已在上游按 lastTurn 重判）。
  // error 无切换资格且未点继续时，仅现场推导受阻文案，绝不落盘成 obstacle。
  if (!obstruction && live.status === "error" && !errorQualified) {
    const turn = lastTurnOf(doc);
    const derived: GoalStopReason = turn?.outcome === "failed" ? "turn_failed" : "agent_error";
    return base({ state: "blocked", reason: derived, text: `${GOAL_DECISION_LABEL.blocked} · ${GOAL_STOP_REASON_LABEL[derived]}` });
  }
  const effective: { reason: GoalStopReason; since: number } | null = obstruction;
  if (effective) {
    if (STOPPED_REASONS.has(effective.reason)) {
      return base({ state: "stopped", reason: effective.reason, text: `${GOAL_DECISION_LABEL.stopped} · ${GOAL_STOP_REASON_LABEL[effective.reason]}` });
    }
    if (BLOCKED_REASONS.has(effective.reason)) {
      return base({ state: "blocked", reason: effective.reason, text: `${GOAL_DECISION_LABEL.blocked} · ${GOAL_STOP_REASON_LABEL[effective.reason]}` });
    }
  }
  if (!settled && !errorQualified) {
    return base({ state: "unknown", cause: "live_not_ready" });
  }
  // R56：确定发生的切换（切号守卫落定 / Provider 或模型变化）授予本次切换的接力资格：
  // 只要以上都不命中（实时空闲、无阻碍、非暂停/已停），上一回合是否 canceled/failed、切换前是否已续跑过同一 turnId 都不再阻挡。
  if (doc.switchRelay !== undefined) return base({ state: "resuming", action: "continue" });

  // 10 续跑 / 11 未知：上一回合结果以宿主 agent.turn.after 为准，不靠 idle 推断。
  // 已发出续跑意图（含发送结果待落定/确认窗口）：只等回合开始，不重复发送。
  const intent = doc.continuationIntent
    ?? (!doc.lastTurn && doc.loop?.state === "resuming"
      ? { key: "legacy-resuming", turnId: doc.loop.lastTurnId, at: doc.loop.since, sentAt: doc.loop.since }
      : undefined);
  if (intent) {
    if (intent.sentAt === undefined) {
      return base({ state: "blocked", reason: "send_failed", text: `${GOAL_DECISION_LABEL.blocked} · ${GOAL_STOP_REASON_LABEL.send_failed}` });
    }
    if (now - intent.sentAt >= windowMs) {
      return base({ state: "blocked", reason: "relay_missed", text: `${GOAL_DECISION_LABEL.blocked} · ${GOAL_STOP_REASON_LABEL.relay_missed}` });
    }
    return base({ state: "resuming", recheckAt: intent.sentAt + windowMs });
  }
  // 用户显式要求继续（点「继续」/真实用户回合中 AI 调 session_goal_update）：清除停止原因后放宽一次上一回合结果限制。
  if (resumeRequested) return base({ state: "resuming", action: "continue" });

  const lastTurn = lastTurnOf(doc);
  if (!lastTurn || lastTurn.outcome === "unknown") return base({ state: "unknown", cause: "turn_unknown" });
  if (lastTurn.outcome === "failed") {
    return base({ state: "blocked", reason: "turn_failed", text: `${GOAL_DECISION_LABEL.blocked} · ${GOAL_STOP_REASON_LABEL.turn_failed}` });
  }
  if (lastTurn.outcome === "canceled") {
    return base({ state: "stopped", reason: "user_stopped", text: `${GOAL_DECISION_LABEL.stopped} · ${GOAL_STOP_REASON_LABEL.user_stopped}` });
  }

  // 上一回合 completed；次数上限由引擎在回合完成时落盘为 obstruction（旧文档已在 obstructionOf 换算）。
  const key = turnKey(lastTurn);
  const continued = new Set<string>(doc.continuedTurnIds ?? []);
  if (doc.lastContinuedTurnId) continued.add(doc.lastContinuedTurnId);
  if (continued.has(key)) {
    // 该回合已经触发过续跑（幂等键在位）且没有待确认意图：不重发，也不冒充即将继续。
    return base({ state: "unknown", cause: "turn_unknown" });
  }
  return base({ state: "resuming", action: "continue" });
}

/** 面板展示的恢复提示（停下状态才有）。 */
export function goalDecisionHint(decision: GoalDecision | null | undefined): string | null {
  if (!decision || !decision.reason) return null;
  if (decision.state !== "blocked" && decision.state !== "stopped" && decision.state !== "conversing" && decision.state !== "paused") return null;
  return GOAL_STOP_REASON_HINT[decision.reason] ?? null;
}
