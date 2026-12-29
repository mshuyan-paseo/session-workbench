import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * 会话目标胶囊共享契约（零 Node/RN 副作用）。
 *
 * 持久化于官方 agent.metadata["session-workbench-goal"]：数据随代理存亡，
 * 宿主原生广播全端，客户端经官方 useAgent 原生响应式读取，零私有订阅。
 * 目标模式跨 Provider / 切模型持续有效：服务端引擎在回合结束与 Provider
 * 切换时按规则接力续跑，胶囊最新目标全文是唯一权威目标。
 */

export const GOAL_METADATA_KEY = "session-workbench-goal";

export const goalStatusSchema = z.enum(["active", "completed", "cancelled", "deleted"]);
export type GoalStatus = z.output<typeof goalStatusSchema>;

/**
 * 旧版执行记录形状（仅用于读取迁移旧文档，不再属于 GoalDoc，也不再被新引擎写入）。
 * 线上 ≤v0.2.1 把执行结论持久化在 goal.loop；派单154-B 起在唯一解析入口换算为新字段。
 */
export const goalLoopStateSchema = z.enum(["running", "waiting", "resuming", "stalled"]);
export type GoalLoopState = z.output<typeof goalLoopStateSchema>;

export const goalStopReasonSchema = z.enum([
  "user_stopped",
  /** 派单 74：用户手动暂停（loop.state 仍为 stalled，4 态不变；与灵动岛 reporter 的 stalled 判定天然兼容）。 */
  "user_paused",
  "turn_failed",
  /** 派单 143-B（目标模式状态机）：上一回合因网络超时失败（受阻，等用户）。 */
  "network_timeout",
  /** 派单 143-B：Provider/会话进程退出导致回合失败（受阻，等用户）。 */
  "process_exit",
  /** R57：仅保留给旧文档迁移结果（154-B 唯一入口）的只读旧结论；新引擎不写、不设总次数上限。 */
  "max_continuations",
  /** 派单 143-B：连续 3 次自动续跑回合无任何进展（已停，等用户）。 */
  "no_progress",
  "send_failed",
  /** R57 第三轮：待发消息满 10 分钟仍无法确认是否送达；停止自动重发，等用户「继续」生成新编号。 */
  "delivery_unknown",
  "agent_error",
  /** 派单 109-B（F4）：全账号额度耗尽等待恢复（loop.state 仍为 stalled，4 态不变；不在 RETRYABLE_REASONS，
   *  不消耗重试次数，账号恢复切号落定后由 switch-settled 按需自动续跑；与 reporter 的 stalled 判定天然兼容）。 */
  "quota_wait",
  "relay_missed",
  "native_loop_lost",
  /** R57：登录/密钥/权限/模型不存在/上下文超限等不可恢复错误，立即停、零自动重发。 */
  "unrecoverable",
  /** R57：任意 5 分钟内已发 5 次，主动停下等用户继续或真实用户消息。 */
  "too_frequent",
  /** R57：临时失败自首次起满 24 小时或限额未知满 8 天，有界重试期限到。 */
  "retry_exhausted",
  "unknown",
]);
export type GoalStopReason = z.output<typeof goalStopReasonSchema>;

/**
 * 目标来源（派单 63 返工 1 REQ-18）：user = 用户经面板 / Command Center / 原生或离线 /goal 设置；
 * ai = AI 理解用户意图后经确定性边界核实自启（真实用户消息触发的回合、根会话、无生效目标）。
 * 可选字段——旧文档没有 origin 也按 user 处理，不升 schema version。
 */
export const goalOriginSchema = z.enum(["user", "ai"]);
export type GoalOrigin = z.output<typeof goalOriginSchema>;

/** 修订历史保留条数上限（派单 63 返工 1 §B：保留最近 20 条）。 */
export const GOAL_HISTORY_LIMIT = 20;

/** 修订历史条目：每次更新覆写后的完整正文 + 变更说明 + 来源 + 时间。R214：用户显式修订原始目标时可选记录新锚点全文。 */
export const goalHistoryEntrySchema = z.object({
  text: z.string().min(1).max(8000),
  changeNote: z.string().max(500),
  source: goalOriginSchema,
  at: z.number().int().nonnegative(),
  /** R214：仅当用户本人显式修订原始目标锚点时写入，旧历史条目无此字段仍无损读取。 */
  originalGoal: z.string().min(1).max(8000).optional(),
});
export type GoalHistoryEntry = z.output<typeof goalHistoryEntrySchema>;

/** 本插件所有 send 的 messageId 命名空间前缀（仅用于构造/命名；归属判定必须走 isGoalManagedMessageId）。 */
export const GOAL_MESSAGE_PREFIX = "session-workbench:";

/** 目标引擎托管、会改变续跑/无进展计数的自动回合消息 action（与 server/goal/delivery.ts 校验同源）。 */
export const GOAL_MANAGED_MESSAGE_ACTIONS = ["goal-continue", "goal-relay"] as const;

/**
 * 派单 207-A S-01 唯一身份识别：只有目标引擎托管的续跑/接力消息属于「自动续跑回合」。
 * 同命名空间下的确认卡片回传（session-workbench:choices:*）是用户主动交互，绝不是 ours；
 * 其余插件通知（goal-set/goal-update/goal-pause/goal-exit 等）也不计入自动续跑。
 */
export function isGoalManagedMessageId(messageId: string | null | undefined): boolean {
  if (typeof messageId !== "string") return false;
  return GOAL_MANAGED_MESSAGE_ACTIONS.some(action => messageId.startsWith(`${GOAL_MESSAGE_PREFIX}${action}:`));
}

/**
 * 派单 143-B：远端等待事实记录（可选，旧文档无此字段；不升 schema version）。
 * - hosts：观察 waitingOn>0 且不全来自本机时，当时在线的远端主机快照（serverId 定位 + label 展示 +
 *   connectedAt 本次连接指纹，用于识别“刚刚重连”）。
 * - offline：复核时确认离线或状态无法确认的主机展示名；unconfirmed=true 表示主机目录读取失败；
 *   childrenUnknown=true 表示主机在线但子会话探针失败。仅用于如实显示“等待子任务（某主机离线）”，
 *   不设等待上限、到期也不续跑。
 */
export const goalRemoteWaitHostSchema = z.object({
  serverId: z.string().min(1),
  label: z.string().nullable(),
  connectedAt: z.string().nullable(),
});
export type GoalRemoteWaitHost = z.output<typeof goalRemoteWaitHostSchema>;

export const goalRemoteWaitSchema = z.object({
  hosts: z.array(goalRemoteWaitHostSchema).max(128),
  offline: z.array(z.string().min(1).max(200)).max(128).optional(),
  unconfirmed: z.boolean().optional(),
  childrenUnknown: z.boolean().optional(),
  /** 刚重连的主机订阅恢复稳定期截止（绝对毫秒时间戳）；到期后仍须探针确认子会话无运行。 */
  stableUntil: z.number().int().nonnegative().optional(),
  since: z.number().int().nonnegative().optional(),
});
export type GoalRemoteWait = z.output<typeof goalRemoteWaitSchema>;

/**
 * 派单 143-B：目标模式只存事实与计数，状态一律由 shared/goal/runtime.ts 的 decide(facts, now) 现算。
 * 以下字段全部可选（旧文档无损读取，不升 version 1）。
 */
export const goalLastTurnSchema = z.object({
  turnId: z.string().nullable(),
  outcome: z.enum(["completed", "failed", "canceled", "unknown"]),
  /** failed.error.message 经脱敏限长的原文摘要（仅展示真实原因）。 */
  message: z.string().max(500).optional(),
  /** failed.error.code（宿主/Provider 提供的结构化错误码，可选）。 */
  code: z.string().max(160).optional(),
  /** canceled.reason（宿主提供的中止原因，可选）。 */
  cancelReason: z.string().max(200).optional(),
  /** 派单 143-B / R56：该回合的 canceled/failed 由确定的切换事件造成（账号切号守卫忙、Provider/模型切换），不算停止/故障。 */
  interruptedBySwitch: z.boolean().optional(),
  /**
   * R89：该 canceled 是宿主用新回合替代旧回合（pendingTurnClaim="replacement"）造成的受控插队——
   * 事件时 nextTurnPending=true，或同回合实时 running/nextTurnPending、或后继新回合已出现。
   * 仅作回合事实/审计：不派生 user_stopped，不参与可续跑结果判定，不跨回合粘滞。
   */
  interruptedByReplacement: z.boolean().optional(),
  /** R57 第三轮：由启动/重连补判从公开宿主事实恢复（与迟到 turn.after 按 turnId 幂等）。 */
  recovered: z.boolean().optional(),
  at: z.number().int().nonnegative(),
});
export type GoalLastTurn = z.output<typeof goalLastTurnSchema>;

export const goalObstructionSchema = z.object({
  /** 受阻/已停/暂停原因码；解除只能由用户操作或用户回合正常结束（按状态机第五节）。 */
  reason: goalStopReasonSchema,
  since: z.number().int().nonnegative(),
  /** 展示用脱敏摘要（具体错误文本，可选）。 */
  detail: z.string().max(300).optional(),
});
export type GoalObstruction = z.output<typeof goalObstructionSchema>;

/**
 * 已发出的续跑意图（发送前写入，幂等键 = 触发续跑的那一回合 turnId）。
 * sentAt 缺省表示已写入但发送结果尚未落定；sentAt 存在表示已受理，等回合开始或确认窗口。
 */
export const goalContinuationIntentSchema = z.object({
  key: z.string().min(1).max(300),
  turnId: z.string().nullable(),
  at: z.number().int().nonnegative(),
  sentAt: z.number().int().nonnegative().optional(),
  /** R57：本次授权实际发送给宿主的唯一 messageId；turn.before 按消息身份区分真实用户抢发与自动续跑，不靠 awaiting 猜测。 */
  messageId: z.string().min(1).max(400).optional(),
  /** R57 第三轮：待发记录。授权时一次生成并落盘的完整正文、动作、尝试次数与最近尝试时刻；受理确认后清空正文。 */
  text: z.string().max(400_000).optional(),
  action: z.enum(["goal-relay", "goal-continue"]).optional(),
  attempts: z.number().int().nonnegative().optional(),
  lastAttemptAt: z.number().int().nonnegative().optional(),
  /** 宿主已有同编号记录但指纹冲突：禁止再调用 send，只能查时间线确认。 */
  lookupOnly: z.boolean().optional(),
});
export type GoalContinuationIntent = z.output<typeof goalContinuationIntentSchema>;

export const goalFailureStreakSchema = z.object({
  count: z.number().int().nonnegative(),
  firstFailureAt: z.number().int().nonnegative(),
  kind: z.enum(["transient", "quota"]),
});
export type GoalFailureStreak = z.output<typeof goalFailureStreakSchema>;

/** 每个会话唯一的下次续跑计划（持久化；任何新回合开始/切号/暂停/停止/目标结束即作废）。 */
export const goalRetryPlanSchema = z.object({
  id: z.string().min(1).max(240),
  at: z.number().int().nonnegative(),
  reason: goalStopReasonSchema,
  failures: z.number().int().positive(),
  firstFailureAt: z.number().int().nonnegative(),
  mode: z.enum(["transient", "quota_reset", "quota_unknown"]),
});
export type GoalRetryPlan = z.output<typeof goalRetryPlanSchema>;

export const goalLoopSchema = z.object({
  state: goalLoopStateSchema,
  reason: goalStopReasonSchema.nullable(),
  since: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative(),
  lastTurnId: z.string().nullable(),
});
export type GoalLoop = z.output<typeof goalLoopSchema>;

/**
 * 派单 231-乙（R88 需求守卫）：目标文档内持久化的守卫去重/待发事实（全部可选，旧文档无损）。
 * - remindedFingerprint：已确认送达（或已随普通续跑受理）的空着事实指纹；
 * - pending：已落盘但尚未确认送达的提醒（普通续跑捎带或等待期专用 goal-requirement-wake），
 *   重启后按 messageId 核对/续传，绝不换号重发；确认受理时转写 remindedFingerprint。
 */
export const goalRequirementWakePendingSchema = z.object({
  fingerprint: z.string().min(1).max(64),
  messageId: z.string().min(1).max(400),
  text: z.string().min(1).max(40_000),
  at: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative().optional(),
  lastAttemptAt: z.number().int().nonnegative().optional(),
  /** 专用 goal-requirement-wake 的有界确认截止时刻（毫秒时间戳）；到期未确认即释放为 abandoned 事实。 */
  deadline: z.number().int().nonnegative().optional(),
  /** R92.3：产生本次提醒时所对应的主控已完成回合 turnId；确认送达时转写 remindedTurnId（旧文档缺省兼容）。 */
  turnId: z.string().max(300).nullable().optional(),
});
export type GoalRequirementWakePending = z.output<typeof goalRequirementWakePendingSchema>;
export const goalRequirementWakeSchema = z.object({
  remindedFingerprint: z.string().min(1).max(64).optional(),
  remindedAt: z.number().int().nonnegative().optional(),
  /** 有界重试耗尽/过期后落盘的放弃指纹：同事实不再自动重建提醒，可诊断且不阻塞正常续跑。 */
  abandonedFingerprint: z.string().min(1).max(64).optional(),
  abandonedAt: z.number().int().nonnegative().optional(),
  /** R92.3：同一组空着事实累计已确认送达的提醒次数（1..3）；旧文档缺省按已提醒 1 次兼容，重启不清零。 */
  remindedCount: z.number().int().positive().max(3).optional(),
  /** R92.3：最近一次确认送达的提醒对应哪个主控回合之后；同回合重复评估不重复发送，新回合正常结束可再次提醒。 */
  remindedTurnId: z.string().max(300).nullable().optional(),
  pending: goalRequirementWakePendingSchema.optional(),
});
export type GoalRequirementWake = z.output<typeof goalRequirementWakeSchema>;

const rawGoalDocSchema = z.object({
  version: z.literal(1),
  agentId: z.string().min(1).max(256),
  active: z.boolean(),
  status: goalStatusSchema,
  text: z.string().min(1).max(8000),
  revision: z.number().int().positive(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  archivedAt: z.number().int().nonnegative().nullable(),
  lastActiveProvider: z.string().nullable(),
  lastActiveModel: z.string().nullable(),
  /** 已废弃（派单 67 单轨）：仅为兼容旧历史文档保留解析，新写入统一 null；插件是唯一权威目标引擎。 */
  nativeGoalProvider: z.string().nullable(),
  continuationCount: z.number().int().nonnegative(),
  lastContinuedTurnId: z.string().nullable(),
  /** R57：旧文档只读保留字段（迁移入口不归 R57 改）；新写入不含，运行时不据此限制次数。 */
  maxContinuations: z.number().int().positive().optional(),
  /** 派单 143-B：用户手动暂停事实（解除只能由 resume 或用户明确要求继续的目标更新）。 */
  paused: z.boolean().optional(),
  /** 派单 143-B：宿主 agent.turn.after 报告的上一回合结果事实。 */
  lastTurn: goalLastTurnSchema.optional(),
  /** R57 第四轮 C/T2：设定或编辑目标时的宿主最新轮次基线；仅基线之后开始的新回合可补判。 */
  baselineTurnId: z.string().nullable().optional(),
  baselineAt: z.number().int().nonnegative().optional(),
  /** 派单 143-B：未解除的阻碍/停止原因及发生时间。 */
  obstruction: goalObstructionSchema.optional(),
  /** 派单 143-B：连续无进展的自动续跑回合数（达到 3 转已停·没有新进展）。 */
  noProgressCount: z.number().int().nonnegative().optional(),
  /** 派单 143-B：发送前写入的续跑意图（幂等）。 */
  continuationIntent: goalContinuationIntentSchema.optional(),
  /** 派单 143-B：用户显式要求继续（点「继续」或真实用户回合中 AI 调 session_goal_update）；放宽上一回合结果限制一次。 */
  resumeRequestedAt: z.number().int().nonnegative().optional(),
  /** 派单 143-B / R56：一次确定发生的切换（切号落定/Provider 变化/模型变化）授予的接力资格；每次切换最多一条接力。 */
  switchRelay: z.object({ id: z.string().min(1).max(160), at: z.number().int().nonnegative() }).optional(),
  /**
   * 派单 145（设计四点五.9）：已见过/已处理的最近一次账号切号持久编号（守卫文件 lastSwitch.id 基线）。
   * 编号变化且守卫空闲时记一次真实切号；首次见到（目标尚无此字段）按 lastSwitch.at 与最近回合结果/受阻时间判定：
   * 不早于最近事实是安装新版后的真实新切号，早于或两者皆无才是历史编号只记基线（派单146-S S-1）。
   */
  lastSwitchId: z.string().min(1).max(256).optional(),
  /** 派单 143-B：已触发过续跑的最近 turnId 键（有界，重启后仍防重）。 */
  continuedTurnIds: z.array(z.string().min(1).max(300)).max(64).optional(),
  /** 派单 143-B（R52）：远端等待事实记录。 */
  remoteWait: goalRemoteWaitSchema.optional(),
  /** 派单 143-B：引擎在本机 agents.list 观察到仍有运行中子会话的事实（等待期间为 true，结束清除）。 */
  waitingLocal: z.boolean().optional(),
  /** 派单 143-B：正等待下一次自动续跑回合开始（用于连续无进展计数）。 */
  awaitingAutoTurn: z.boolean().optional(),
  /** 派单 143-B：自动续跑回合的进展基线（turnId + 需求/子会话摘要）。 */
  autoTurn: z.object({
    turnId: z.string().nullable(),
    requirementDigest: z.string().max(128).optional(),
    childDigest: z.string().max(200).optional(),
  }).optional(),
  /** 目标来源（可选，旧文档按 user 处理）。 */
  origin: goalOriginSchema.optional(),
  /**
   * R214：只读原始目标锚点（用户最初设定/用户本人手动修订的长期方向）。
   * 全部可选——历史旧文档无这些字段仍无损读取，不升 schema version；
   * 新建目标时由引擎写入，AI 的 session_goal_update 永远不能改写或清空。
   */
  originalGoal: z.string().min(1).max(8000).optional(),
  originalGoalSetAt: z.number().int().nonnegative().optional(),
  originalGoalSource: goalOriginSchema.optional(),
  /** AI 自启时的一句话判断依据（必填限长，审计用；仅 origin ai 携带）。 */
  rationale: z.string().min(1).max(500).optional(),
  /** 触发自启回合的真实用户消息稳定标识（宿主 messageId/clientMessageId；仅 origin ai 携带）。 */
  triggerMessageId: z.string().max(256).optional(),
  /** 修订历史（可选，保留最近 GOAL_HISTORY_LIMIT 条；旧文档无此字段）。 */
  history: z.array(goalHistoryEntrySchema).max(GOAL_HISTORY_LIMIT).optional(),
  /** R57：唯一持久重试计划与失败串（成功/不可恢复/终态清零）。 */
  retryPlan: goalRetryPlanSchema.optional(),
  failureStreak: goalFailureStreakSchema.optional(),
  /** R57：最近实际自动续跑发送时间（授权时记录，最多 5 条，用于 5 分钟 5 次保护）。 */
  recentContinuations: z.array(z.number().int().nonnegative()).max(5).optional(),
  /** 派单 231-乙（R88）：需求守卫去重/待发状态（程序维护，可选，旧文档无损）。 */
  requirementWake: goalRequirementWakeSchema.optional(),
});
const GOAL_STOP_REASONS = new Set<string>(goalStopReasonSchema.options);
/** 旧版没有的新事实字段：任一已存在即视为新格式文档，旧 loop 只丢弃不参与换算。 */
const NEW_GOAL_FACT_FIELDS = [
  "paused", "lastTurn", "obstruction", "noProgressCount", "continuationIntent", "resumeRequestedAt",
  "switchRelay", "lastSwitchId", "continuedTurnIds", "remoteWait", "waitingLocal", "awaitingAutoTurn", "autoTurn",
  "retryPlan", "failureStreak", "recentContinuations",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function legacyLoopSince(loop: Record<string, unknown>, value: Record<string, unknown>): number {
  return isNonNegInt(loop.since) ? loop.since : isNonNegInt(value.updatedAt) ? value.updatedAt : 0;
}

/**
 * 唯一读取入口迁移（派单154-B；服务端 parseGoalDoc 与客户端 goalViewFromMetadata 共用）：
 * - 旧版 loop 全部换算成新事实并删除 loop；不修改调用方传入的原始对象，迁移结果再次解析幂等。
 * - 已含任一新版事实字段的文档以新字段为准，只丢掉残留 loop。
 * - stalled：user_paused→paused:true；agent_closed/agent_error 是旧实时镜像，丢弃结论保持未知；
 *   其余有效原因→obstruction{reason,since}，不认识的旧原因安全归为 unknown（不让整份文档失效）。
 * - waiting/resuming→lastTurn completed；resuming 另写 legacy-resuming 确认意图；
 *   R57-07：旧 max_continuations 总次数上限视为不存在，不再迁成阻碍；running/resuming 是否续跑只按真实 lastTurn 结果判定。
 * - 旧顶层 obstruction.agent_closed/agent_error 同样丢弃并继续按旧 loop/其余新字段处理。
 */
export function normalizeLegacyGoalDoc(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const value = raw as Record<string, unknown>;
  const changedTopObstruction = Object.prototype.hasOwnProperty.call(value, "obstruction");
  let copy: Record<string, unknown> | null = null;
  const writable = (): Record<string, unknown> => (copy ??= { ...value });
  // R92.3-r2（修复引入 8）：v0.5.9 旧文档只有 remindedFingerprint/remindedAt、没有 remindedTurnId/remindedCount。
  // 读取迁移时把缺失的送达回合保守绑定为旧文档当时已记录的 lastTurn?.turnId，旧计数缺省固化为 1，
  // 使升级重启的启动扫描不会把「旧提醒所在回合」误当成新回合而重发第 2 次；后续真实新回合 turnId 变化才可再提醒。
  const rawWake = value.requirementWake;
  if (isPlainObject(rawWake) && typeof rawWake.remindedFingerprint === "string" && rawWake.remindedTurnId === undefined) {
    const rawLastTurn = isPlainObject(value.lastTurn) ? value.lastTurn : null;
    const legacyTurnId = rawLastTurn && typeof rawLastTurn.turnId === "string" ? rawLastTurn.turnId : null;
    copy = {
      ...value,
      requirementWake: {
        ...rawWake,
        remindedTurnId: legacyTurnId,
        ...(rawWake.remindedCount === undefined ? { remindedCount: 1 } : {}),
      },
    };
  }
  // 1) 旧顶层实时镜像：先丢弃/归一，确保它们不被误当成“已有新事实”。
  if (changedTopObstruction && isPlainObject(value.obstruction)) {
    const obstruction = value.obstruction;
    const reason = obstruction.reason;
    if (reason === "agent_closed" || reason === "agent_error" || reason === "max_continuations") {
      delete writable().obstruction;
    } else if (typeof reason !== "string" || !GOAL_STOP_REASONS.has(reason)) {
      writable().obstruction = { ...obstruction, reason: "unknown", since: isNonNegInt(obstruction.since) ? obstruction.since : legacyLoopSince({}, value) };
    }
  }
  const current = copy ?? value;
  // R57 第四轮 T5：带编号但无正文/动作的旧 d472 待发记录在解析入口统一迁为 delivery_unknown，不留悬空意图。
  const rawIntent = current.continuationIntent;
  if (isPlainObject(rawIntent) && rawIntent.sentAt === undefined
    && typeof rawIntent.messageId === "string" && rawIntent.messageId.length > 0
    && (typeof rawIntent.text !== "string" || rawIntent.text.length === 0 || typeof rawIntent.action !== "string")) {
    const out = writable();
    delete out.continuationIntent;
    if (!out.obstruction) out.obstruction = { reason: "delivery_unknown", since: isNonNegInt(rawIntent.at) ? rawIntent.at : legacyLoopSince({}, value) };
  }
  const normalized = copy ?? value;
  const loop = value.loop;
  const hasLoop = Object.prototype.hasOwnProperty.call(value, "loop");
  const applyBaselineFallback = (doc: Record<string, unknown>): void => {
    if (doc.baselineAt === undefined && isPlainObject(doc.lastTurn) && isNonNegInt(doc.lastTurn.at)) {
      const out = writable();
      out.baselineTurnId = typeof doc.lastTurn.turnId === "string" ? doc.lastTurn.turnId : null;
      out.baselineAt = doc.lastTurn.at;
    }
  };
  // 2) 已有新版事实：以新字段为准，只移除残留 loop。
  if (NEW_GOAL_FACT_FIELDS.some(field => Object.prototype.hasOwnProperty.call(normalized, field) && normalized[field] !== undefined)) {
    if (hasLoop) delete writable().loop;
    applyBaselineFallback(copy ?? value);
    return copy ?? raw;
  }
  // 无 loop 可迁移时仅返回清理/补基线后的副本（或原对象）。
  if (!hasLoop) {
    applyBaselineFallback(copy ?? value);
    return copy ?? raw;
  }
  const out = writable();
  delete out.loop;
  if (!isPlainObject(loop)) {
    applyBaselineFallback(out);
    return copy ?? raw;
  }
  const state = loop.state;
  const since = legacyLoopSince(loop, value);
  const lastTurnId = typeof loop.lastTurnId === "string" ? loop.lastTurnId : null;
  if (state === "stalled") {
    const reason = loop.reason;
    if (reason === "user_paused") {
      out.paused = true;
    } else if (reason === "agent_closed" || reason === "agent_error" || reason === null || reason === undefined || reason === "") {
      // 旧版把宿主实时 closed/error 当停止原因，或旧文档无原因：不可靠，丢弃结论保持未知。
    } else if (reason === "max_continuations") {
      // R57-07：旧上限终态视为不存在；没有真实 lastTurn 就保持未知，绝不凭旧上限自动续跑。
    } else if (typeof reason === "string" && GOAL_STOP_REASONS.has(reason)) {
      out.obstruction = { reason, since };
    } else {
      // 未知/未来新增原因：安全归为 unknown，目标仍可见可恢复。
      out.obstruction = { reason: "unknown", since };
    }
    return copy!;
  }
  // R57-07：旧 maxContinuations/count>=max 不再换算成停止或阻碍。
  if (state === "waiting" || state === "resuming") {
    out.lastTurn = { turnId: lastTurnId, outcome: "completed", at: since };
  }
  if (state === "resuming") {
    out.continuationIntent = { key: "legacy-resuming", turnId: lastTurnId, at: since, sentAt: since };
  }
  applyBaselineFallback(out);
  return copy!;
}
export const goalDocSchema = z.preprocess(normalizeLegacyGoalDoc, rawGoalDocSchema);
export type GoalDoc = z.output<typeof goalDocSchema>;

/** 新建目标文档：revision 从 1 开始，续跑计数清零。 */
export function newGoalDoc(agentId: string, text: string, now: number): GoalDoc {
  return {
    version: 1,
    agentId,
    active: true,
    status: "active",
    text,
    revision: 1,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    lastActiveProvider: null,
    lastActiveModel: null,
    nativeGoalProvider: null,
    continuationCount: 0,
    lastContinuedTurnId: null,
    origin: "user",
  };
}

/**
 * 控制 RPC：get 权威新鲜读；set 创建/整体替换目标（面板与 Command Center 用，
 * 适用于无原生 /goal 的所有 Provider）；update 编辑目标（revision+1，默认发送
 * 权威变更通知）；delete 彻底退出目标模式（运行中同步发退出指令）；
 * complete/cancel 关闭目标（complete 运行中同步发结束通知，派单 74）；
 * pause 手动暂停（派单 74：写 stalled/user_paused，取消待发续跑，运行中发暂停通知）。
 */
export const goalControlInputSchema = z.discriminatedUnion("action", [
  z.object({ agentId: z.string().min(1).max(256), action: z.literal("get") }).strict(),
  z.object({ agentId: z.string().min(1).max(256), action: z.literal("set"), text: z.string().trim().min(1).max(8000), notify: z.boolean().optional() }).strict(),
  z.object({
    agentId: z.string().min(1).max(256),
    action: z.literal("update"),
    text: z.string().trim().min(1).max(8000),
    notify: z.boolean().optional(),
    changeNote: z.string().max(500).optional(),
    /** R214：仅用户本人经控制 RPC / 面板手动修订原始目标锚点时可传；未传时已有锚点保持不变。 */
    originalGoal: z.string().trim().min(1).max(8000).optional(),
  }).strict(),
  z.object({ agentId: z.string().min(1).max(256), action: z.literal("delete") }).strict(),
  z.object({ agentId: z.string().min(1).max(256), action: z.literal("complete") }).strict(),
  z.object({ agentId: z.string().min(1).max(256), action: z.literal("cancel") }).strict(),
  /** 手动恢复（派单 58 §3.3）：清除停止原因与重试计数（max_continuations 时清零 continuationCount），立即强制检查。 */
  z.object({ agentId: z.string().min(1).max(256), action: z.literal("resume") }).strict(),
  /** 手动暂停（派单 74）：仅生效目标可暂停；写 stalled/user_paused 并取消全部待发续跑，只有显式 resume 解除。 */
  z.object({ agentId: z.string().min(1).max(256), action: z.literal("pause") }).strict(),
]);
export type GoalControlInput = z.output<typeof goalControlInputSchema>;

export const goalControlOutputSchema = z.object({ goal: goalDocSchema.nullable() });
export type GoalControlOutput = z.output<typeof goalControlOutputSchema>;

export const goalControlRpc = defineRpc({
  name: "session-workbench.goal.control",
  input: goalControlInputSchema,
  output: goalControlOutputSchema,
});

/**
 * 派单147-S B-1：仅内部自举唤醒 RPC（无输入，返回是否已绑定）。不对外暴露客户端入口。
 * 处理器只绑定 context.paseo；不读写目标、不发消息、不订阅。
 */
export const goalWakeRpc = defineRpc({
  name: "session-workbench.goal.wake",
  input: z.object({}).strict(),
  output: z.boolean(),
});

/** 目标完成/取消标记（AI 回复中输出即被引擎识别）。 */
export const GOAL_COMPLETE_MARKER = /<!--\s*GOAL_COMPLETE\s*-->/;
export const GOAL_CANCELLED_MARKER = /<!--\s*GOAL_CANCELLED\s*-->/;

/** 胶囊是否可见：active 且未归档。删除/完成/取消后立即隐藏。 */
export function goalVisible(doc: GoalDoc | null | undefined): doc is GoalDoc {
  return !!doc && doc.active === true && doc.archivedAt === null;
}
