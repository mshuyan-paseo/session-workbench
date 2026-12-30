import { goalVisible, type GoalContinuationIntent, type GoalDoc, type GoalLastTurn, type GoalObstruction, type GoalStopReason } from "./contracts.ts";
import { DEFAULT_GOAL_CADENCE, formatLocalRetryTime, isTooFrequent, type GoalCadenceConfig } from "./cadence.ts";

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
  backgroundWork?: { count?: number; runningCount?: number; heartbeatCount?: number } | null;
  /** 未处理的权限请求/问询卡片（宿主完整快照 pendingPermissions；可为数量或数组）。 */
  pendingPermissions?: number | readonly unknown[];
  /** R50：本会话未提交未撤回未过期（expiresAt > now）的确认卡片数量（权威 summarizePendingChoices 派生）。 */
  pendingChoicesCount?: number;
  /** R50：最早到期待确认卡的 expiresAt；无待确认卡或缺失时为 null。 */
  pendingChoicesEarliestExpiresAt?: number | null;
}

/**
 * R235-r2 D-C2：Paseo 0.23.1 canonical counted background work 口径。
 * runningCount 优先（显式 0 表示只有 heartbeat-only 计划任务，绝不再回退裸 count）；
 * 仅旧宿主缺 runningCount 时才回退 count。
 */
export function countedBackgroundWork(
  backgroundWork: { count?: number; runningCount?: number; heartbeatCount?: number } | null | undefined,
): number {
  return backgroundWork?.runningCount ?? backgroundWork?.count ?? 0;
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
  | "waiting_retry"
  | "resuming"
  | "verifying";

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
/** R57-04：已授权但结果未知（无 sentAt）时核对时间线/队列的轮询间隔；查询失败一直核对不重发。 */
export const GOAL_SEND_VERIFY_POLL_MS = 2_000;
/** 持久重试计划超过到期时刻如此久仍未被引擎消费：只能视为调度事实已丢失，不能冒充仍在等待或可自动续跑。 */
export const GOAL_RETRY_PLAN_STALE_GRACE_MS = 60 * 60_000;
/** R57 第三轮待发重发节奏：2、5、10、30 秒，之后每 30 秒；满 10 分钟仍无结论停 delivery_unknown。 */
export const GOAL_DELIVERY_BACKOFF_MS = [2_000, 5_000, 10_000, 30_000] as const;
export const GOAL_DELIVERY_CONFIRM_WINDOW_MS = 10 * 60_000;
/** 派单150（四点六.3）：closed 会话续跑前的唯一稳定期常量。 */
export const GOAL_CLOSED_STABLE_MS = 10_000;
/** 无订阅本机子会话清空后的短稳定窗。 */
export const GOAL_LOCAL_RELEASE_STABLE_MS = 500;
/** 单个唤醒定时器的最长分段上限（防 32 位超时上限及休眠时钟跳变）。 */
export const GOAL_RETRY_TIMER_CHUNK_MS = 60 * 60_000;
/** 等待复核与异常退避共享档位（秒级）。 */
export const GOAL_WAIT_POLL_BACKOFF_MS = [2_000, 5_000, 10_000, 30_000] as const;
/** R88 需求守卫：等待期专用提醒待发（pending）未确认时的重试/核对退避（仅复用本会话唯一定时器，不新建轮询）。 */
export const GOAL_REQUIREMENT_WAKE_BACKOFF_MS = [2_000, 5_000, 10_000, 30_000] as const;
/** R88 专用提醒有界重试上限（含首次失败后的重试计数；达到即释放为 abandoned，不永久轮询）。 */
export const GOAL_REQUIREMENT_WAKE_MAX_ATTEMPTS = 6;
/** R88 专用提醒确认/重试截止窗（与普通续跑 10 分钟确认窗同口径）。 */
export const GOAL_REQUIREMENT_WAKE_CONFIRM_WINDOW_MS = GOAL_DELIVERY_CONFIRM_WINDOW_MS;
const REQUIREMENT_WAKE_MESSAGE_PREFIX = "session-workbench:goal-requirement-wake:";

/** 专用守卫提醒的 pending 下一次核对/重试时刻（封顶截止时间）；普通续跑捎带的 pending 由 R57 确认窗自行调度。 */
export function requirementWakePendingNextAt(doc: GoalDoc | null | undefined, now: number): number | null {
  const pending = doc?.requirementWake?.pending;
  if (!doc || doc.paused === true || !pending || !pending.messageId.startsWith(REQUIREMENT_WAKE_MESSAGE_PREFIX)) return null;
  const base = Math.min(pending.lastAttemptAt ?? pending.at, now);
  const attempts = Math.max(0, pending.attempts ?? 0);
  const windowDeadline = pending.at + GOAL_REQUIREMENT_WAKE_CONFIRM_WINDOW_MS;
  const deadline = pending.deadline === undefined ? windowDeadline : Math.min(pending.deadline, windowDeadline);
  if (attempts === 0 || attempts >= GOAL_REQUIREMENT_WAKE_MAX_ATTEMPTS) return Math.min(base, deadline);
  const delay = GOAL_REQUIREMENT_WAKE_BACKOFF_MS[Math.min(attempts - 1, GOAL_REQUIREMENT_WAKE_BACKOFF_MS.length - 1)]!;
  return Math.min(base + delay, deadline);
}

export interface GoalWakeFacts {
  /** 本机子会话观察到清空的起点时刻；仍运行或无本机等待时置空。 */
  localClearSince?: number | null;
  /** closed 会话进入可续跑状态后的稳定期起点；非 closed 或不可续跑时置空。 */
  closedSince?: number | null;
  /** 远端/活跃等待探测最近一次记录与退避档位；无需轮询时置空。 */
  remoteProbe?: { level: number; lastAt: number } | null;
  /** open.before 重开/切换短延迟起点；消费或取消后置空。 */
  openSince?: number | null;
  openDelayMs?: number;
  /** 短时延迟核对（去抖/异常退避）；到期后置空。 */
  deferUntil?: number | null;
  /** 外部切号守卫忙（switching/quota_wait）时由守卫观察唤醒，不另排本会话定时器。 */
  guardBusy?: boolean;
  /**
   * R152：0 在跑且存在可推进未豁免需求的静置防遗忘到点时刻（引擎唯一调度器承担，不新增常驻轮询）；
   * 未开始静置、已到期消费或不合格时为 null。
   */
  requirementQuietWakeAt?: number | null;
  windowMs?: number;
  cadence?: GoalCadenceConfig;
}

export function goalDeliveryNextAt(intent: GoalContinuationIntent, now?: number): number {
  // R57 第四轮 E/T6：墙钟回拨产生的未来戳以当前时刻收敛，不能把退避/确认窗整体向后推。
  const cap = now === undefined ? Number.POSITIVE_INFINITY : now;
  const base = Math.min(intent.lastAttemptAt ?? intent.at, cap);
  if ((intent.attempts ?? 0) === 0) return base;
  const attempts = Math.max(1, intent.attempts ?? 1);
  const delay = GOAL_DELIVERY_BACKOFF_MS[Math.min(attempts - 1, GOAL_DELIVERY_BACKOFF_MS.length - 1)]!;
  return base + delay;
}

/** 连续无进展自动续跑回合上限（设计第六节）。 */
export const GOAL_NO_PROGRESS_LIMIT = 3;

const BLOCKED_REASONS = new Set<GoalStopReason>([
  "turn_failed", "network_timeout", "process_exit", "quota_wait", "send_failed", "delivery_unknown", "agent_error", "relay_missed", "native_loop_lost", "unknown",
]);
// R57-07：用户规则不限总次数，max_continuations 视为不存在（旧文档由唯一迁移清理），不再是停止原因。
const STOPPED_REASONS = new Set<GoalStopReason>(["user_stopped", "no_progress", "unrecoverable", "too_frequent", "retry_exhausted"]);

/** 简短原因文案（胶囊“受阻/已停 · 原因”、面板执行行共用）。 */
export const GOAL_STOP_REASON_LABEL: Record<GoalStopReason, string> = {
  user_stopped: "上一回合被中止",
  user_paused: "已手动暂停",
  turn_failed: "回合失败",
  network_timeout: "网络超时",
  process_exit: "进程退出",
  max_continuations: "续跑次数已用尽",
  unrecoverable: "不可恢复错误",
  too_frequent: "续跑过于频繁",
  retry_exhausted: "重试期限已到",
  no_progress: "没有新进展",
  send_failed: "续跑发送失败",
  delivery_unknown: "未确认是否已发送",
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
  turn_failed: "临时失败会按节奏自动重试；也可排查后点「继续」立即重试。",
  network_timeout: "临时网络错误会按节奏自动重试；也可检查网络后点「继续」立即重试。",
  process_exit: "会话进程退出属临时错误，会按节奏自动重试；也可重新打开会话后点「继续」立即重试。",
  max_continuations: "点「继续」会清零续跑次数并重新开始；也可直接发消息继续目标。",
  unrecoverable: "请检查登录、密钥、权限、模型名称或上下文长度，处理后点「继续」或直接发消息；不会自动重试。",
  too_frequent: "5 分钟内已自动续跑 5 次，已停下避免空转；点「继续」或发消息可清零频率并立即恢复。",
  retry_exhausted: "自动重试已达期限；检查故障后点「继续」或直接发消息恢复。",
  no_progress: "点「继续」或发消息补充目标后再继续；连续 3 次无进展会自动停下。",
  send_failed: "续跑消息没有发出去，会按临时错误节奏重试；也可确认会话可用后点「继续」立即重试。",
  delivery_unknown: "消息可能已送达但无法确认，已停止自动重发。可查看会话记录；确认需要再次推进时点「继续」或发消息，将以新编号重新发送。",
  agent_error: "查看会话错误状态并处理后再点「继续」。",
  quota_wait: "额度用完后会按重置时间或节奏自动重试；补充额度/更换账号后点「继续」或发消息可立即恢复。",
  relay_missed: "续跑消息已发出但回合没有开始，会按临时错误节奏重试；也可检查会话后点「继续」。",
  native_loop_lost: "点「继续」重新交由引擎接管。",
  unknown: "无法分类的失败按临时错误节奏重试；也可点「继续」立即重新判定。",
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
  waiting_retry: "等待重试",
  resuming: "即将继续",
  verifying: "核对中",
};

/** 旧导出名保留给既有 UI 代码/文档引用：状态基础文案与 decide 输出一一对应。 */
export const GOAL_RUNTIME_LABEL = GOAL_DECISION_LABEL;

function pendingPermissionsCount(live: GoalLiveSnapshot): number {
  const value = live.pendingPermissions;
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : 0;
  if (Array.isArray(value)) return value.length;
  return 0;
}

/** 阻碍事实只读已迁移的新字段；旧 loop 的换算已统一收敛到 contracts.ts normalizeLegacyGoalDoc。 */
function obstructionOf(doc: GoalDoc): GoalObstruction | null {
  return doc.obstruction ?? null;
}

function pausedOf(doc: GoalDoc): boolean {
  return doc.paused === true;
}

/** 上一回合事实：只认新字段；切号/替换型打断的回合既不是可续跑 completed，也不是用户停止。 */
function lastTurnOf(doc: GoalDoc): GoalLastTurn | undefined {
  if (!doc.lastTurn) return undefined;
  return doc.lastTurn.interruptedBySwitch === true || doc.lastTurn.interruptedByReplacement === true ? undefined : doc.lastTurn;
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

/** R57：重试节奏与远端/本机等待共享的等待事实判定（引擎发送闸门与 decide 使用同一口径）。 */
export function hasWaitingWork(doc: GoalDoc, live: GoalLiveSnapshot): boolean {
  const waitingOn = live.waitingOn ?? 0;
  const localWaitingOn = live.localWaitingOn ?? 0;
  if (waitingOn > 0 || localWaitingOn > 0) return true;
  if (countedBackgroundWork(live.backgroundWork) > 0) return true;
  if (doc.waitingLocal === true) return true;
  return !!doc.remoteWait && (doc.remoteWait.hosts.length > 0 || doc.remoteWait.unconfirmed === true || doc.remoteWait.childrenUnknown === true);
}

function turnKey(turn: GoalLastTurn): string {
  return turn.turnId ?? "__null__";
}

/**
 * 目标模式唯一状态判定（纯函数）。按设计第三节顺序取第一个命中状态。
 */
export function decide(facts: GoalFacts, now: number, windowMs: number = DEFAULT_RESUME_WINDOW_MS, cadence: GoalCadenceConfig = DEFAULT_GOAL_CADENCE): GoalDecision {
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
  const choicesEarliest = typeof live.pendingChoicesEarliestExpiresAt === "number" && Number.isFinite(live.pendingChoicesEarliestExpiresAt)
    ? live.pendingChoicesEarliestExpiresAt : null;
  const hasPendingChoices = (live.pendingChoicesCount ?? 0) > 0;
  if (pendingPermissionsCount(live) > 0) return base({ state: "waiting_user", ...(hasPendingChoices && choicesEarliest !== null ? { recheckAt: choicesEarliest } : {}) });

  const obstruction = obstructionOf(doc);
  const liveRunning = live.status === "running" || live.nextTurnPending === true;

  // 5 运行中 / 6 对话中
  if (liveRunning) {
    if (!obstruction) return base({ state: "running" });
    const reason = obstruction.reason;
    // R89：user_stopped 是持久“目标已停”锁存。用户真 Stop 后被外部通知短时唤起时，宿主实时在跑但目标仍停；
    // 必须如实报已停，绝不谎称会话“未运行”，也不因跑的是外部回合就把它当目标在运行/恢复。其他 conversing 规则不变。
    if (reason === "user_stopped") {
      return base({
        state: "stopped",
        reason,
        text: `${GOAL_DECISION_LABEL.stopped} · ${GOAL_STOP_REASON_LABEL[reason]}（会话运行中，目标保持停止）`,
      });
    }
    return base({ state: "conversing", reason, text: `${GOAL_DECISION_LABEL.conversing} · ${GOAL_STOP_REASON_LABEL[reason]}` });
  }

  // 7 等待子任务/远端等待：只要有等待事实，不论宿主状态是 idle/closed/error（running 已在上面处理不发送），
  // 都优先返回等待态；计划即使到点也不能越过未确认的等待，由引擎复核解除后下一次 decide 再判续跑。
  if (hasWaitingWork(doc, live)) {
    const note = remoteNoteOf(doc);
    return base({ state: "waiting", note, text: `${GOAL_DECISION_LABEL.waiting}${note ?? ""}` });
  }

  // 7.5 R50 等待用户确认卡片：仅当会话非 running 且无在跑子会话/其他等待工作（所有不依赖用户的活已干完）时
  // 停下自动续跑，recheckAt 指向最早到期卡片 earliestExpiresAt（到期自动退场后恢复流转）。
  if (hasPendingChoices) {
    return base({ state: "waiting_user", recheckAt: choicesEarliest });
  }

  // 派单150（四点六）：closed 只是未载入内存，与 idle 用同一套判定；error 是旧回合结果镜像，不单独作停止原因。
  const settled = live.status === "idle" || live.status === "closed";
  const resumeRequested = doc.resumeRequestedAt !== undefined;
  const effective: { reason: GoalStopReason; since: number } | null = obstruction;
  // R57：只有当前没有待确认续跑意图时才把持久计划当作等待重试；到期时仍须走本函数其余判定。
  const plan = doc.continuationIntent ? undefined : doc.retryPlan;
  if (plan && now - plan.at > GOAL_RETRY_PLAN_STALE_GRACE_MS) {
    // R57 第三轮 E：与灵动岛共用同一超期边界；冻结/失联的孤儿计划到期一小时后转状态未知、点继续，不自动续跑。
    return base({ state: "unknown", cause: "turn_unknown", text: `${GOAL_DECISION_LABEL.unknown}，点继续` });
  }
  const planDue = plan !== undefined && plan.at <= now;
  const errorQualified = live.status === "error" && (doc.switchRelay !== undefined || resumeRequested || planDue);

  // 9 已停：只据落盘终态事实（手动停止/旧迁移上限/无进展/不可恢复/过频/重试期限）。
  if (effective && STOPPED_REASONS.has(effective.reason)) {
    return base({ state: "stopped", reason: effective.reason, text: `${GOAL_DECISION_LABEL.stopped} · ${GOAL_STOP_REASON_LABEL[effective.reason]}` });
  }
  // R57 第三轮：待发记录（同事务已落编号+正文）由唯一 deliver 路径按退避重发；满 10 分钟仍无结论转 delivery_unknown。
  const pendingIntent = doc.continuationIntent;
  if (pendingIntent !== undefined && pendingIntent.sentAt === undefined && pendingIntent.messageId) {
    // R57 第四轮 E/T5：d472 已编号但缺正文/动作的崩溃记录不能冒充可重发；两端统一迁为 delivery_unknown。
    if (!pendingIntent.text || !pendingIntent.action) return base({ state: "blocked", reason: "delivery_unknown", text: GOAL_STOP_REASON_LABEL.delivery_unknown });
    const startedAt = Math.min(pendingIntent.at, now);
    if (now - startedAt >= GOAL_DELIVERY_CONFIRM_WINDOW_MS) {
      return base({ state: "blocked", reason: "delivery_unknown", text: GOAL_STOP_REASON_LABEL.delivery_unknown });
    }
    const nextAt = goalDeliveryNextAt(pendingIntent, now);
    return base({ state: "verifying", recheckAt: nextAt, action: now >= nextAt ? "continue" : "none" });
  }
  // R57 等待重试 / 计划到期续跑：每个会话唯一计划；未到点显示原因+本地时间，到点且实时可用时只给一次 continue 判定。
  if (plan) {
    const nowAt = formatLocalRetryTime(plan.at);
    const suffix = plan.reason === "quota_wait" ? "自动继续" : "重试";
    if (now < plan.at) return base({ state: "waiting_retry", reason: plan.reason, recheckAt: plan.at, text: `${GOAL_STOP_REASON_LABEL[plan.reason]} · ${nowAt} ${suffix}` });
    if (settled || live.status === "error") {
      if (isTooFrequent(doc, now, cadence)) return base({ state: "stopped", reason: "too_frequent", text: `${GOAL_DECISION_LABEL.stopped} · ${GOAL_STOP_REASON_LABEL.too_frequent}` });
      return base({ state: "resuming", action: "continue", reason: plan.reason });
    }
    return base({ state: "unknown", cause: "live_not_ready" });
  }
  // 8 受阻：error 无切换/继续/到期计划资格且未点继续时，仅现场推导受阻文案，绝不落盘成 obstacle。
  if (!obstruction && live.status === "error" && !errorQualified) {
    const turn = lastTurnOf(doc);
    const derived: GoalStopReason = turn?.outcome === "failed" ? "turn_failed" : "agent_error";
    return base({ state: "blocked", reason: derived, text: `${GOAL_DECISION_LABEL.blocked} · ${GOAL_STOP_REASON_LABEL[derived]}` });
  }
  if (effective) {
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
  const intent = doc.continuationIntent;
  if (intent) {
    if (intent.sentAt === undefined) {
      return base({ state: "blocked", reason: "send_failed", text: `${GOAL_DECISION_LABEL.blocked} · ${GOAL_STOP_REASON_LABEL.send_failed}` });
    }
    const sentAt = Math.min(intent.sentAt, now);
    if (now - sentAt >= windowMs) {
      // R57 第三轮 B：已发出但插件不在场期间回合结束且公开事实无法权威判定 → 状态未知、点继续；
      // 不再冒充 relay_missed 临时失败自动重试，也不静默停住。
      return base({ state: "unknown", cause: "turn_unknown", text: `${GOAL_DECISION_LABEL.unknown}，点继续` });
    }
    return base({ state: "resuming", recheckAt: sentAt + windowMs });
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
  if (isTooFrequent(doc, now, cadence)) return base({ state: "stopped", reason: "too_frequent", text: `${GOAL_DECISION_LABEL.stopped} · ${GOAL_STOP_REASON_LABEL.too_frequent}` });
  return base({ state: "resuming", action: "continue" });
}

/**
 * 单一定时器唯一纯函数：综合持久事实与观察起点，返回本会话下一次需要唤醒的最早时刻；
 * 无需唤醒返回 null。过去时间按 now 处理，未来的“上次/起点时间”按 now 收敛。
 */
export function nextWakeAt(
  doc: GoalDoc | null | undefined,
  live: GoalLiveSnapshot | null | undefined,
  facts: GoalWakeFacts | null | undefined,
  now: number,
): number | null {
  if (!Number.isFinite(now)) return null;
  const f = facts ?? {};
  const clamp = (at: number): number => Math.min(at, now);
  const finite = (v: number | null | undefined): v is number => v !== null && v !== undefined && Number.isFinite(v);
  let earliest: number | null = null;
  const consider = (at: number | null | undefined): void => {
    if (!finite(at)) return;
    const bounded = Math.max(now, at);
    if (earliest === null || bounded < earliest) earliest = bounded;
  };

  if (doc != null && !goalVisible(doc)) return null;
  if (f.guardBusy === true) return null;
  consider(f.deferUntil);
  if (!doc || doc.paused === true) return earliest;
  // R152：静置防遗忘兜底到点复查只复用这一条唯一调度器。
  if (finite(f.requirementQuietWakeAt)) consider(f.requirementQuietWakeAt);
  if (finite(f.openSince)) consider(clamp(f.openSince) + Math.max(0, f.openDelayMs ?? 1500));
  if (!live) return earliest;

  const windowMs = f.windowMs ?? DEFAULT_RESUME_WINDOW_MS;
  const decision = decide({ doc, live }, now, windowMs, f.cadence ?? DEFAULT_GOAL_CADENCE);

  // R88 需求守卫：仅当主控空闲/关闭且无新一轮待处理、专用 pending 确实可投递核对时才排重试/截止唤醒；
  // 主控 running/initializing/error 或快照未知时不空转轮询，等待既有 turn.after / 观察事件再推进。
  if (goalVisible(doc) && (live.status === "idle" || live.status === "closed") && live.nextTurnPending !== true) {
    const pendingAt = requirementWakePendingNextAt(doc, now);
    if (pendingAt !== null) consider(pendingAt);
  }

  // 0) R50 待确认卡片最早到期退场：waiting_user 的 recheckAt（earliestExpiresAt）到点唤醒重评估。
  if (decision.state === "waiting_user" && decision.recheckAt !== null) consider(decision.recheckAt);

  // 1) 重试计划到点（等待子任务/已停/待发意图期间不挂计划唤醒）
  if (doc.retryPlan && !doc.continuationIntent && (
    decision.state === "waiting_retry"
    || (decision.state === "resuming" && decision.action === "continue" && !(live.status === "closed" && f.closedSince != null))
  )) {
    consider(doc.retryPlan.at);
  }
  // 2) 未受理待发记录：仅 verifying 态按退避或 10 分钟截止唤醒（运行中/等待中不空转）
  const intent = doc.continuationIntent;
  if (decision.state === "verifying" && intent && intent.sentAt === undefined && intent.messageId && intent.text && intent.action) {
    const deadline = clamp(intent.at) + GOAL_DELIVERY_CONFIRM_WINDOW_MS;
    if (now < deadline) { consider(deadline); consider(goalDeliveryNextAt(intent, now)); }
  }
  // 3) 已受理待确认：确认窗口结束
  if (intent?.sentAt !== undefined && decision.state === "resuming" && decision.action === "none") {
    const confirmEnd = clamp(intent.sentAt) + windowMs;
    if (now < confirmEnd) consider(confirmEnd);
  }
  // 4) 本机子会话清空稳定窗
  if (doc.waitingLocal === true && finite(f.localClearSince)) consider(clamp(f.localClearSince) + GOAL_LOCAL_RELEASE_STABLE_MS);
  // 5) closed 会话稳定等待
  if (live.status === "closed" && decision.state === "resuming" && decision.action === "continue" && finite(f.closedSince)) {
    consider(clamp(f.closedSince) + GOAL_CLOSED_STABLE_MS);
  }
  // 6) 远端/等待探测下次时间（含重连稳定期截止）
  if (hasWaitingWork(doc, live) && live.status !== "running" && live.status !== "initializing" && live.nextTurnPending !== true) {
    if (f.remoteProbe && finite(f.remoteProbe.lastAt)) {
      const level = Math.max(0, Math.min(Math.floor(f.remoteProbe.level), GOAL_WAIT_POLL_BACKOFF_MS.length - 1));
      consider(clamp(f.remoteProbe.lastAt) + GOAL_WAIT_POLL_BACKOFF_MS[level]!);
    }
    if (finite(doc.remoteWait?.stableUntil) && doc.remoteWait!.stableUntil! > now) consider(doc.remoteWait!.stableUntil);
  }
  return earliest;
}

/** 面板展示的恢复提示（停下状态才有）。 */
export function goalDecisionHint(decision: GoalDecision | null | undefined): string | null {
  if (!decision || !decision.reason) return null;
  if (decision.state !== "blocked" && decision.state !== "stopped" && decision.state !== "conversing" && decision.state !== "paused") return null;
  return GOAL_STOP_REASON_HINT[decision.reason] ?? null;
}
