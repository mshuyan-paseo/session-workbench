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

/** 默认续跑上限：达到后自动停止续跑（目标仍 active，等待用户处置）。 */
export const DEFAULT_MAX_CONTINUATIONS = 30;

export const goalStatusSchema = z.enum(["active", "completed", "cancelled", "deleted"]);
export type GoalStatus = z.output<typeof goalStatusSchema>;

/**
 * 执行记录（派单 58 §3.1）：意图层（active/status/text）之外的「执行是否在进行」层。
 * 可选字段——旧文档没有 loop 也必须能解析，不升 schema version，不破坏 REQ-14 并发写保护。
 * 持久化记录只用来解释停下的原因；绿色/蓝色只能由实时快照证明（deriveGoalRuntime 铁律）。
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
  "max_continuations",
  /** 派单 143-B：连续 3 次自动续跑回合无任何进展（已停，等用户）。 */
  "no_progress",
  "send_failed",
  "agent_error",
  /** 派单 109-B（F4）：全账号额度耗尽等待恢复（loop.state 仍为 stalled，4 态不变；不在 RETRYABLE_REASONS，
   *  不消耗重试次数，账号恢复切号落定后由 switch-settled 按需自动续跑；与 reporter 的 stalled 判定天然兼容）。 */
  "quota_wait",
  "relay_missed",
  "native_loop_lost",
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

/** 修订历史条目：每次更新覆写后的完整正文 + 变更说明 + 来源 + 时间。 */
export const goalHistoryEntrySchema = z.object({
  text: z.string().min(1).max(8000),
  changeNote: z.string().max(500),
  source: goalOriginSchema,
  at: z.number().int().nonnegative(),
});
export type GoalHistoryEntry = z.output<typeof goalHistoryEntrySchema>;

/** 本插件所有 send 的 messageId 前缀（触发来源判定据此识别插件自己的续跑/接力/通知消息）。 */
export const GOAL_MESSAGE_PREFIX = "session-workbench:";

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
});
export type GoalContinuationIntent = z.output<typeof goalContinuationIntentSchema>;

export const goalLoopSchema = z.object({
  state: goalLoopStateSchema,
  reason: goalStopReasonSchema.nullable(),
  since: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative(),
  lastTurnId: z.string().nullable(),
});
export type GoalLoop = z.output<typeof goalLoopSchema>;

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
  maxContinuations: z.number().int().positive(),
  /** 执行记录（可选，旧文档无此字段）。 */
  loop: goalLoopSchema.optional(),
  /** 派单 143-B：用户手动暂停事实（解除只能由 resume 或用户明确要求继续的目标更新）。 */
  paused: z.boolean().optional(),
  /** 派单 143-B：宿主 agent.turn.after 报告的上一回合结果事实。 */
  lastTurn: goalLastTurnSchema.optional(),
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
  /** AI 自启时的一句话判断依据（必填限长，审计用；仅 origin ai 携带）。 */
  rationale: z.string().min(1).max(500).optional(),
  /** 触发自启回合的真实用户消息稳定标识（宿主 messageId/clientMessageId；仅 origin ai 携带）。 */
  triggerMessageId: z.string().max(256).optional(),
  /** 修订历史（可选，保留最近 GOAL_HISTORY_LIMIT 条；旧文档无此字段）。 */
  history: z.array(goalHistoryEntrySchema).max(GOAL_HISTORY_LIMIT).optional(),
});
/** 旧文档只读兼容（派单150）：agent_closed/落盘 agent_error 均是旧版把宿主实时状态误当停止原因，解析时丢弃，由 lastTurn 重新判定。 */
function normalizeLegacyGoalDoc(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const value = raw as Record<string, unknown>;
  const obstruction = value.obstruction;
  if (!obstruction || typeof obstruction !== "object" || Array.isArray(obstruction)) return raw;
  const reason = (obstruction as Record<string, unknown>).reason;
  if (reason !== "agent_closed" && reason !== "agent_error") return raw;
  const copy = { ...value };
  delete copy.obstruction;
  return copy;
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
    maxContinuations: DEFAULT_MAX_CONTINUATIONS,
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
  z.object({ agentId: z.string().min(1).max(256), action: z.literal("update"), text: z.string().trim().min(1).max(8000), notify: z.boolean().optional(), changeNote: z.string().max(500).optional() }).strict(),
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
