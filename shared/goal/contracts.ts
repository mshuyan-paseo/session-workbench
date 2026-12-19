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
  /** 原生 /goal 循环所属 Provider（目前仅 antigravity）；切离即清空，插件不再与其 Stop hook 抢跑。 */
  nativeGoalProvider: z.string().nullable(),
  continuationCount: z.number().int().nonnegative(),
  lastContinuedTurnId: z.string().nullable(),
  maxContinuations: z.number().int().positive(),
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
  };
}

/**
 * 控制 RPC：get 权威新鲜读；set 创建/整体替换目标（面板与 Command Center 用，
 * 适用于无原生 /goal 的所有 Provider）；update 编辑目标（revision+1，默认发送
 * 权威变更通知）；delete 彻底退出目标模式（运行中同步发退出指令）；
 * complete/cancel 关闭目标。
 */
export const goalControlInputSchema = z.discriminatedUnion("action", [
  z.object({ agentId: z.string().min(1).max(256), action: z.literal("get") }).strict(),
  z.object({ agentId: z.string().min(1).max(256), action: z.literal("set"), text: z.string().trim().min(1).max(8000), notify: z.boolean().optional() }).strict(),
  z.object({ agentId: z.string().min(1).max(256), action: z.literal("update"), text: z.string().trim().min(1).max(8000), notify: z.boolean().optional() }).strict(),
  z.object({ agentId: z.string().min(1).max(256), action: z.literal("delete") }).strict(),
  z.object({ agentId: z.string().min(1).max(256), action: z.literal("complete") }).strict(),
  z.object({ agentId: z.string().min(1).max(256), action: z.literal("cancel") }).strict(),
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