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
  "max_continuations",
  "send_failed",
  "agent_error",
  "agent_closed",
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

export const goalLoopSchema = z.object({
  state: goalLoopStateSchema,
  reason: goalStopReasonSchema.nullable(),
  since: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative(),
  lastTurnId: z.string().nullable(),
});
export type GoalLoop = z.output<typeof goalLoopSchema>;

export const goalDocSchema = z.object({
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
  /** 目标来源（可选，旧文档按 user 处理）。 */
  origin: goalOriginSchema.optional(),
  /** AI 自启时的一句话判断依据（必填限长，审计用；仅 origin ai 携带）。 */
  rationale: z.string().min(1).max(500).optional(),
  /** 触发自启回合的真实用户消息稳定标识（宿主 messageId/clientMessageId；仅 origin ai 携带）。 */
  triggerMessageId: z.string().max(256).optional(),
  /** 修订历史（可选，保留最近 GOAL_HISTORY_LIMIT 条；旧文档无此字段）。 */
  history: z.array(goalHistoryEntrySchema).max(GOAL_HISTORY_LIMIT).optional(),
});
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

/** 目标完成/取消标记（AI 回复中输出即被引擎识别）。 */
export const GOAL_COMPLETE_MARKER = /<!--\s*GOAL_COMPLETE\s*-->/;
export const GOAL_CANCELLED_MARKER = /<!--\s*GOAL_CANCELLED\s*-->/;

/** 胶囊是否可见：active 且未归档。删除/完成/取消后立即隐藏。 */
export function goalVisible(doc: GoalDoc | null | undefined): doc is GoalDoc {
  return !!doc && doc.active === true && doc.archivedAt === null;
}
