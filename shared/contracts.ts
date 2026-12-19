import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * 需求清单共享契约（零 Node/RN 副作用）。
 *
 * 与「执行计划」(plan-checklist) 完全独立：这里持久化的是用户在聊天中陆续提出与补充的
 * 需求本身，而不是项目内 Markdown 计划文件的执行步骤。需求数据全部经交互式根会话的
 * Agent 工具写入；界面除「清理已结束需求」(clear_closed) 与未完成条目的手动关单
 * (set_status: done/cancelled) 外纯只读。
 *
 * v0.3.1+（dev）：持久化迁至官方 agent.metadata（顶层键 METADATA_KEY）。会话文档
 * schema 由服务端与客户端共用：服务端经 PaseoAgentHandle.setMetadata 写入，客户端经
 * 官方 useAgent 从代理快照原生响应式读取，不再使用插件私有订阅。
 */

/** 官方 agent.metadata 中本模块独占的顶层键。数据随代理存亡，卸载插件不丢数据。 */
export const METADATA_KEY = "session-workbench-requirements";

/**
 * 旧 requirement-checklist 插件的顶层键（无损双键兼容）：
 * 读路径优先新键，新键不存在时无缝回退旧键；首次写入只写新键，旧键原样保留以便安全回滚。
 */
export const LEGACY_METADATA_KEY = "requirement-checklist";

/** waiting：阶段性交付后停下来等待用户确认/拍板/补充信息或外部条件恢复（v0.3.0 新增，向后兼容既有会话 JSON）。 */
export const requirementStatusSchema = z.enum(["pending", "in_progress", "waiting", "done", "cancelled"]);
export type RequirementStatus = z.output<typeof requirementStatusSchema>;

/** 一条用户需求。`id` 由服务端按 R1, R2... 单调签发，永不复用；`revision` 每次合并覆写 +1。 */
export const requirementItemSchema = z.object({
  id: z.string().min(1).max(32),
  title: z.string().min(1).max(160),
  detail: z.string().max(4000),
  status: requirementStatusSchema,
  revision: z.number().int().positive(),
  latestNote: z.string().max(300).optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type RequirementItem = z.output<typeof requirementItemSchema>;

/** 统计口径：activeTotal = pending + inProgress + waiting + done；total = activeTotal + cancelled。 */
export const requirementSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  activeTotal: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  inProgress: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
});
export type RequirementSummary = z.output<typeof requirementSummarySchema>;

/**
 * 一个会话的需求视图。`visible` = items.length > 0 && !archived；
 * `sessionState` 在 activeTotal > 0 且没有 pending/in_progress/waiting 时为 "completed"，否则 "active"。
 */
export const requirementViewSchema = z.object({
  visible: z.boolean(),
  sessionState: z.enum(["active", "completed"]),
  items: z.array(requirementItemSchema),
  summary: requirementSummarySchema,
  updatedAt: z.number().int().nonnegative().nullable(),
});
export type RequirementView = z.output<typeof requirementViewSchema>;

/**
 * 单会话持久化文档（原样保留 v0.3.1 文件账本的数据形状，迁入 agent.metadata[METADATA_KEY]）。
 * nextSeq 单调签发编号（R1/R2/...）永不复用；archivedAt 为插件自己的归档可见性标记
 * （宿主代理快照的 archivedAt 不暴露给插件客户端快照，故保留在文档内）。
 */
export const requirementSessionSchema = z.object({
  version: z.literal(1),
  agentId: z.string().min(1).max(256),
  nextSeq: z.number().int().positive(),
  archivedAt: z.number().int().nonnegative().nullable(),
  updatedAt: z.number().int().nonnegative(),
  items: z.array(requirementItemSchema),
});
export type RequirementSessionDoc = z.output<typeof requirementSessionSchema>;

/** 新会话文档：编号从 R1 开始单调签发，永不复用。 */
export function newRequirementSessionDoc(agentId: string): RequirementSessionDoc {
  return { version: 1, agentId, nextSeq: 1, archivedAt: null, updatedAt: 0, items: [] };
}

/**
 * 控制 RPC：get 读取当前视图；refresh 重新权威读取 agent.metadata 并返回最新视图；
 * clear_closed 清理已完成（done）与已取消（cancelled）条目；未完成条目与编号序列保留；
 * 清理到 0 时自动返回隐藏视图并收起胶囊；
 * set_status 由用户在面板内对未完成条目手动关单（仅 done/cancelled），串行事务写入
 * agent.metadata，宿主原生广播全端，客户端 useAgent 响应式更新。
 */
export const requirementControlInputSchema = z.discriminatedUnion("action", [
  z.object({ agentId: z.string().min(1).max(256), action: z.enum(["get", "refresh", "clear_closed"]) }).strict(),
  z.object({ agentId: z.string().min(1).max(256), action: z.literal("set_status"), itemId: z.string().trim().min(1).max(32), status: z.enum(["done", "cancelled"]) }).strict(),
]);
export type RequirementControlInput = z.output<typeof requirementControlInputSchema>;

export const requirementRpc = defineRpc({
  name: "requirement-checklist.control",
  input: requirementControlInputSchema,
  output: requirementViewSchema,
});
