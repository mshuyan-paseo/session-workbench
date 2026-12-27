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

/**
 * 剩余工作量大小（派单 169 R66 新增，可选，向后兼容旧条目）：表示「还差多少」，可随进展改小或改大。
 * 未填写按 medium 排序与展示。
 */
export const requirementSizeSchema = z.enum(["small", "medium", "large"]);
export type RequirementSize = z.output<typeof requirementSizeSchema>;

/**
 * R152：空着需求催派显式豁免（确定性字段，绝不猜中文标题）。
 * - umbrella：总括父需求（由子项/阶段推进，本身不该被当成空着需求催开工）；
 * - window_wait：等合适时机（外部条件恢复，如窗口发布；非 waiting 卡片语义，纯外部等待由需求自带进度说明）。
 * 旧存储数据缺省视为未豁免；传 null 清除豁免。
 */
export const requirementWakeExemptSchema = z.enum(["umbrella", "window_wait"]);
export type RequirementWakeExempt = z.output<typeof requirementWakeExemptSchema>;

/**
 * R189：window_wait（等合适时机）的可选短原因。
 * 去首尾空白后按用户可见字符（字素簇）计数，中英文、表情、组合字符均按用户感知的 1 个字符计；
 * 上限 8 个字符，禁止换行。超长整批拒绝、绝不静默截断；只在 wakeExempt=window_wait 时有效。
 */
export const REQUIREMENT_WINDOW_WAIT_REASON_MAX_CHARS = 8;
/** 禁止的换行类字符：LF/CR、NEL、Unicode 行/段分隔符、垂直制表与换页。 */
const REQUIREMENT_WINDOW_WAIT_REASON_LINE_BREAK_RE = /[\r\n\u0085\u2028\u2029\v\f]/;

/** 按用户可见字符（字素簇）计数；优先 Intl.Segmenter，运行环境缺失时退化为 Unicode 码点计数。 */
export function countRequirementWindowWaitReasonChars(text: string): number {
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    try {
      const segmenter = new Intl.Segmenter("zh-CN", { granularity: "grapheme" });
      let count = 0;
      for (const _segment of segmenter.segment(text)) count += 1;
      return count;
    } catch {
      // 退化到码点计数。
    }
  }
  return Array.from(text).length;
}

export type RequirementWindowWaitReasonInspection =
  | { kind: "clear" }
  | { kind: "set"; value: string; length: number }
  | { kind: "error"; reason: "line_break" | "too_long"; length?: number; message: string };

/**
 * 校验并归一化一条 windowWaitReason 输入：
 * - 原始文本含任何换行类字符 → 立即报错（即使删掉换行后只剩空白也算换行）；
 * - trim 后为空 → clear（空串/纯空白清除原因）；
 * - trim 后按可见字符计数 > 8 → 报错，消息写清上限与实际长度，绝不截断；
 * - 否则返回 trim 后的可落盘短原因。
 */
export function inspectRequirementWindowWaitReason(raw: string): RequirementWindowWaitReasonInspection {
  if (REQUIREMENT_WINDOW_WAIT_REASON_LINE_BREAK_RE.test(raw)) {
    return {
      kind: "error",
      reason: "line_break",
      message: "windowWaitReason 禁止换行，原因须为单行短文本",
    };
  }
  const value = raw.trim();
  if (value.length === 0) return { kind: "clear" };
  const length = countRequirementWindowWaitReasonChars(value);
  if (length > REQUIREMENT_WINDOW_WAIT_REASON_MAX_CHARS) {
    return {
      kind: "error",
      reason: "too_long",
      length,
      message: `windowWaitReason 上限 ${REQUIREMENT_WINDOW_WAIT_REASON_MAX_CHARS} 个字符（去首尾空白后实际 ${length} 个字符），绝不截断`,
    };
  }
  return { kind: "set", value, length };
}

/** 持久化条目上的短原因：必须是非空、单行、trim 后 1–8 个用户可见字符的规范文本。 */
export const requirementWindowWaitReasonSchema = z.string().superRefine((value, ctx) => {
  const inspected = inspectRequirementWindowWaitReason(value);
  if (inspected.kind === "error") {
    ctx.addIssue({ code: "custom", message: inspected.message });
  } else if (inspected.kind === "clear") {
    ctx.addIssue({ code: "custom", message: "windowWaitReason 不能为空；无原因时不应存储该字段" });
  }
});

/**
 * 阻塞依赖（派单 169 R66 新增）：在等的需求编号与依据。evidence 必填（程序校验非空且 ≤200 字），
 * 须写具体代码位置、接口或“改同一处代码：<文件>”。.passthrough() 保留未来版本写入的未知字段。
 */
export const requirementBlockedBySchema = z.object({
  id: z.string().min(1).max(32),
  evidence: z.string().min(1).max(200),
}).passthrough();
export type RequirementBlockedBy = z.output<typeof requirementBlockedBySchema>;

/**
 * 派单 240-B（R91）归属登记：把运行中的子会话登记到未关闭需求（需求守卫以登记为准并忽略其旧标签）。
 * 只接受完整会话 UUID（大小写不敏感，存储层规范化小写）；去重后每条需求最多 10 个。
 */
export const REQUIREMENT_ASSIGNEE_LIMIT = 10;
export const REQUIREMENT_ASSIGNEE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const requirementAssigneeSchema = z.string().trim().regex(REQUIREMENT_ASSIGNEE_PATTERN, "必须是完整 UUID 的会话 agentId");

/** 一条用户需求。`id` 由服务端按 R1, R2... 单调签发，永不复用；`revision` 每次合并覆写 +1。 */
export const requirementItemSchema = z.object({
  id: z.string().min(1).max(32),
  title: z.string().min(1).max(160),
  detail: z.string().max(4000),
  status: requirementStatusSchema,
  revision: z.number().int().positive(),
  latestNote: z.string().max(300).optional(),
  /**
   * 完成判据（派单 77 R24 新增，可选）：一句话写明实测达成什么即标 done。
   * 旧 metadata 无此字段时 100% 无损兼容；upsert 传空串/纯空白视为清空删除。
   */
  doneWhen: z.string().max(300).optional(),
  /**
   * 停滞轮数（派单 77 R24 新增，可选）：仅服务端 agent.turn.after 维护的只读计数——
   * 条目处于 in_progress 时每回合 +1（封顶 999），被 upsert 触碰即归零。
   * 工具入参禁止传入（requirement_upsert 输入 schema .strict() 拒收）。
   */
  staleTurns: z.number().int().nonnegative().max(999).optional(),
  /**
   * 以下为派单 169（R66）新增可选字段：旧数据没有这些字段时照常读取，不强制迁移。
   * size 表示剩余工作量 small/medium/large；remaining 是还差什么（一句话 ≤120 字）；
   * blockedBy 是在等的需求及代码依据；userPriority 只在用户明确要求优先时置 true 并须带 userPriorityReason。
   */
  size: requirementSizeSchema.optional(),
  remaining: z.string().max(120).optional(),
  blockedBy: z.array(requirementBlockedBySchema).optional(),
  userPriority: z.boolean().optional(),
  userPriorityReason: z.string().max(300).optional(),
  /**
   * 派单 169 追加一（合并与编批，2026-12-23）可选字段：
   * area 所属插件/模块、batch 同一次发版的批次名（均短文本 ≤80，比较 area 时忽略大小写与首尾空格）；
   * mergedInto 已并入的目标需求编号——被并入项存储层 status 写 cancelled 并带 mergedInto（旧版插件可读），
   * 对外一律显示“已并入 Rx”，summary.merged 单列，不计完成也不计取消。
   */
  area: z.string().max(80).optional(),
  batch: z.string().max(80).optional(),
  mergedInto: z.string().min(1).max(32).optional(),
  /** R91：登记到本需求的子会话 agentId（完整 UUID、去重、≤10）；旧数据没有该字段照常读取。 */
  assignees: z.array(requirementAssigneeSchema).max(REQUIREMENT_ASSIGNEE_LIMIT).optional(),
  /**
   * R112：waiting 需求可选精准绑定的活跃待确认卡片编号（如 c-1，≤64）。
   * 旧数据无此字段照常读取（守卫退化为“当前会话至少有一张活跃待确认卡”）；离开 waiting 时程序自动清除。
   */
  waitingCardId: z.string().min(1).max(64).optional(),
  /**
   * 存储层内部恢复位：记录被并入前的原状态，仅供拆回（清空 mergedInto）时恢复原状态。
   * 不作为工具入参、精简回显或面板展示；旧版插件剥离未知字段时不影响原文与历史。
   */
  mergedFromStatus: requirementStatusSchema.optional(),
  /**
   * R112 r2 / F2 存储层内部恢复位：并入前为 waiting 且已有精确卡片绑定时保存原 waitingCardId，
   * 供拆回时在同快照仍活跃的前提下精确恢复；不作为工具入参、精简回显或面板展示。
   */
  mergedFromWaitingCardId: z.string().min(1).max(64).optional(),
  /** R152：显式免催派豁免；缺省（旧数据）视为未豁免。 */
  wakeExempt: requirementWakeExemptSchema.optional(),
  /**
   * R189：wakeExempt=window_wait 时的可选短原因（trim 后 1–8 个用户可见字符、禁止换行，如 任务收尾、等你下班）。
   * 旧数据缺省：副行只显示「等合适时机」，绝不从 latestNote/remaining 等长文本猜原因。
   */
  windowWaitReason: requirementWindowWaitReasonSchema.optional(),
  /**
   * V14 P1-09 可选业务域（显式声明，绝不从 area 猜测）：仅入列域启用租约绑定；旧条目缺省保持旧行为。
   * 已绑定条目不可改/清 domain；域语法同 P1-08 domainId（不含内置 __merge__）。
   */
  domain: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9-]*$/).optional(),
  /** 非权威观测投影：记录最近一次成功绑定的代际与时间；绝不存 fencingToken，绝不用于门禁判定。 */
  leaseBinding: z.object({
    domainId: z.string().min(1).max(64),
    generation: z.number().int().positive(),
    boundAt: z.number().int().nonnegative(),
  }).optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
}).passthrough();
export type RequirementItem = z.output<typeof requirementItemSchema>;

/**
 * 精简条目（派单 77 R24）：工具回显与未闭索引专用，严格不含 detail（也不含 createdAt），
 * 根治长会话里全量 detail 回吐导致输出被截断落盘、AI 看不到其他未关闭条目的问题。
 * 需要全文时经 requirement_list 的 includeDetail:true 或 ids 精确拉取。
 */
export const requirementBriefItemSchema = z.object({
  id: z.string().min(1).max(32),
  title: z.string().min(1).max(160),
  status: requirementStatusSchema,
  revision: z.number().int().positive(),
  doneWhen: z.string().max(300).optional(),
  latestNote: z.string().max(300).optional(),
  /** 派单 169（R66）：精简回显携带排序/依赖/优先所需新字段；staleTurns 仅兼容读取，不再展示。 */
  size: requirementSizeSchema.optional(),
  remaining: z.string().max(120).optional(),
  blockedBy: z.array(requirementBlockedBySchema).optional(),
  userPriority: z.boolean().optional(),
  userPriorityReason: z.string().max(300).optional(),
  area: z.string().max(80).optional(),
  batch: z.string().max(80).optional(),
  mergedInto: z.string().min(1).max(32).optional(),
  assignees: z.array(requirementAssigneeSchema).max(REQUIREMENT_ASSIGNEE_LIMIT).optional(),
  /** R112：waiting 条目可选绑定卡编号，随精简回显返回；非 waiting/未绑定不输出。 */
  waitingCardId: z.string().min(1).max(64).optional(),
  /** R152：显式免催派豁免随精简回显自然透出；未豁免（旧数据）不输出该键。 */
  wakeExempt: requirementWakeExemptSchema.optional(),
  /** R189：window_wait 的可选短原因随精简回显自然透出；无原因（旧数据）不输出该键，绝不携带长文本。 */
  windowWaitReason: requirementWindowWaitReasonSchema.optional(),
  /** V14 P1-09：受管域绑定随精简回显透出（仅存在时）；租约内部字段不投影。 */
  domain: z.string().min(1).max(64).optional(),
  updatedAt: z.number().int().nonnegative(),
});
export type RequirementBriefItem = z.output<typeof requirementBriefItemSchema>;

/** 统计口径：activeTotal = pending + inProgress + waiting + done；total = activeTotal + cancelled + merged。 */
export const requirementSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  activeTotal: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  inProgress: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
  /** 已并入项单独计数：存储层 status=cancelled+mergedInto，但对外不计完成也不计取消。 */
  merged: z.number().int().nonnegative(),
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
}).passthrough();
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

/**
 * R174：需求面板实时副行事实（只读、零写入；挂载读取，面板打开期间视图 updatedAt/revision 变化时重读，
 * 不订阅也不轮询）。
 *
 * 与 requirementRpc 分开是因为它的输出不是需求视图，而是「此刻真实观测到的运行态」：
 * - controllerRunning：主控代理当前是否真的在跑（running/initializing 或有待执行下一轮）；
 *   宿主快照缺失/状态不可判定时为 null，客户端按未知降级；
 * - activeChoiceCardIds：同一份 metadata 快照里仍处于 awaiting 的有效待确认卡编号；
 * - runningAssignees：仅包含当前未关闭且未并入的需求条目，按需求编号列出「真实处于
 *   running/initializing 的已登记 assignees」，带其所在主机 id 与展示名；
 * - coverage：观测覆盖度。远端离线/失败/超时不会让整个 RPC 失败，只在 unobservedHosts
 *   记录缺口并把 complete 置 false；客户端仍可使用已证实的运行中事实，但对已登记 assignees
 *   且未观测到运行的进行中需求，覆盖不完整/超时/读取失败时诚实显示「已派单 · 状态未取到」。
 */
export const requirementLiveInputSchema = z.object({
  agentId: z.string().min(1).max(256),
}).strict();
export type RequirementLiveInput = z.output<typeof requirementLiveInputSchema>;

export const requirementLiveRunningAssigneeSchema = z.object({
  agentId: z.string().min(1).max(256),
  hostId: z.string().min(1).max(256),
  hostLabel: z.string().max(256).nullable(),
}).strict();
export type RequirementLiveRunningAssignee = z.output<typeof requirementLiveRunningAssigneeSchema>;

export const requirementLiveUnobservedHostSchema = z.object({
  hostId: z.string().min(1).max(256),
  hostLabel: z.string().max(256).nullable(),
  status: z.enum(["offline", "failed", "unknown"]),
}).strict();
export type RequirementLiveUnobservedHost = z.output<typeof requirementLiveUnobservedHostSchema>;

export const requirementLiveCoverageSchema = z.object({
  complete: z.boolean(),
  timedOut: z.boolean(),
  unobservedHosts: z.array(requirementLiveUnobservedHostSchema),
}).strict();
export type RequirementLiveCoverage = z.output<typeof requirementLiveCoverageSchema>;

export const requirementLiveFactsSchema = z.object({
  observedAt: z.number().int().nonnegative(),
  controllerRunning: z.boolean().nullable(),
  activeChoiceCardIds: z.array(z.string().min(1).max(64)),
  runningAssignees: z.record(z.string(), z.array(requirementLiveRunningAssigneeSchema)),
  coverage: requirementLiveCoverageSchema,
}).strict();
export type RequirementLiveFacts = z.output<typeof requirementLiveFactsSchema>;

export const requirementLiveRpc = defineRpc({
  name: "requirement-checklist.live",
  input: requirementLiveInputSchema,
  output: requirementLiveFactsSchema,
});
