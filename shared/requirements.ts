import type { RequirementBlockedBy, RequirementBriefItem, RequirementItem, RequirementSize, RequirementSummary, RequirementView } from "./contracts.ts";

/**
 * 需求清单的纯统计、排序、提醒与视图构造（零 Node/RN 副作用，服务端与客户端共用）。
 * 口径与 shared/contracts.ts 的 schema 注释一致：
 *   activeTotal = pending + inProgress + waiting + done；total = activeTotal + cancelled + merged。
 */

export function summarizeRequirements(items: readonly RequirementItem[]): RequirementSummary {
  let pending = 0, inProgress = 0, waiting = 0, done = 0, cancelled = 0, merged = 0;
  for (const item of items) {
    // 派单169 追加一：已并入项单独计 merged，不计完成也不计取消（存储层 status=cancelled+mergedInto）。
    if (isMergedRequirement(item)) { merged += 1; continue; }
    if (item.status === "pending") pending += 1;
    else if (item.status === "in_progress") inProgress += 1;
    else if (item.status === "waiting") waiting += 1;
    else if (item.status === "done") done += 1;
    else cancelled += 1;
  }
  const activeTotal = pending + inProgress + waiting + done;
  return { total: activeTotal + cancelled + merged, activeTotal, pending, inProgress, waiting, done, cancelled, merged };
}

/** 全部有效需求都完成（且至少有一条）才算 completed；全取消或空清单仍是 active。 */
export function requirementSessionState(summary: RequirementSummary): "active" | "completed" {
  return summary.activeTotal > 0 && summary.pending === 0 && summary.inProgress === 0 && summary.waiting === 0 ? "completed" : "active";
}

/** 是否已被并入其他需求（存储层 status 写 cancelled 并带非空 mergedInto）。 */
export function isMergedRequirement(item: Pick<RequirementItem, "mergedInto">): boolean {
  return typeof item.mergedInto === "string" && item.mergedInto.trim().length > 0;
}

/** 条目是否未关闭（pending / in_progress / waiting，且未被并入）。 */
export function isOpenRequirement(item: RequirementItem): boolean {
  if (isMergedRequirement(item)) return false;
  return item.status === "pending" || item.status === "in_progress" || item.status === "waiting";
}

/** 条目是否已关闭（done / cancelled，或已被并入而收在已关闭区）。 */
export function isClosedRequirement(item: RequirementItem): boolean {
  return isMergedRequirement(item) || item.status === "done" || item.status === "cancelled";
}

// ---------------------------------------------------------------------------
// 派单 169（R66）：剩余工作量排序 —— 唯一纯函数实现
// ---------------------------------------------------------------------------

/** 剩余工作量顺序：small < medium < large；未填写（旧数据）按 medium。 */
const SIZE_RANK: Record<RequirementSize, number> = { small: 0, medium: 1, large: 2 };

export function requirementSizeOf(item: Pick<RequirementItem, "size">): RequirementSize {
  return item.size ?? "medium";
}

export function requirementSizeRank(item: Pick<RequirementItem, "size">): number {
  return SIZE_RANK[requirementSizeOf(item)];
}

/**
 * 生效中的阻塞依赖：仅指向仍存在且未关闭需求的 blockedBy 条目。
 * 指向已关闭/不存在编号的旧脏数据不参与阻塞判定（显式写入时程序会直接拒绝）。
 */
export function effectiveBlockedBy(item: RequirementItem, byId: ReadonlyMap<string, RequirementItem>): RequirementBlockedBy[] {
  return (item.blockedBy ?? []).filter(entry => {
    const target = byId.get(entry.id);
    return target !== undefined && isOpenRequirement(target);
  });
}

/** 可推进：未关闭、非等用户（waiting），且没有生效中的阻塞依赖。 */
export function isAdvanceableRequirement(item: RequirementItem, byId: ReadonlyMap<string, RequirementItem>): boolean {
  return !isMergedRequirement(item) && (item.status === "pending" || item.status === "in_progress") && effectiveBlockedBy(item, byId).length === 0;
}

function compareRequirementIds(a: string, b: string): number {
  const ma = /^R(\d+)$/.exec(a);
  const mb = /^R(\d+)$/.exec(b);
  if (ma && mb) {
    const diff = Number(ma[1]) - Number(mb[1]);
    if (diff !== 0) return diff;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 需求执行顺序（派单 169 R66，提示词注入 / 工具返回 / 面板共用此唯一实现，不修改入参）：
 *   1. 可推进的最前；被阻塞的与等用户（waiting）的在后；已结束（done→cancelled）沉底。
 *   2. 可推进组按：用户指定优先（userPriority）→ 剩余工作量小到大（未填按 medium）
 *      → 已开始（in_progress）先于未开始（pending）→ 编号数值升序。
 *   3. 被阻塞/等用户组沿用同一组确定性键排序，便于解除后自然前移；已结束组保持既有 done→cancelled 稳定顺序。
 */
export function sortRequirements(items: readonly RequirementItem[]): RequirementItem[] {
  const byId = new Map(items.map(item => [item.id, item]));
  const open: Array<{ item: RequirementItem; index: number }> = [];
  const closed: Array<{ item: RequirementItem; index: number }> = [];
  items.forEach((item, index) => {
    if (isOpenRequirement(item)) open.push({ item, index });
    else closed.push({ item, index });
  });
  const startedRank = (item: RequirementItem) => item.status === "in_progress" ? 0 : 1;
  const priorityRank = (item: RequirementItem) => item.userPriority === true ? 0 : 1;
  open.sort((a, b) =>
    (Number(!isAdvanceableRequirement(a.item, byId)) - Number(!isAdvanceableRequirement(b.item, byId)))
    || (priorityRank(a.item) - priorityRank(b.item))
    || (requirementSizeRank(a.item) - requirementSizeRank(b.item))
    || (startedRank(a.item) - startedRank(b.item))
    || compareRequirementIds(a.item.id, b.item.id)
    || (a.index - b.index));
  // closed 区顺序：done → cancelled（真正取消）→ merged（已并入沉底，仍可查来源）；batch/area 不参与比较。
  const closedRank = (item: RequirementItem) => item.status === "done" ? 0 : (isMergedRequirement(item) ? 2 : 1);
  closed.sort((a, b) => (closedRank(a.item) - closedRank(b.item)) || (a.index - b.index));
  return [...open, ...closed].map(entry => entry.item);
}

/** 未完成（pending / in_progress / waiting）的需求编号，按新执行顺序（派单 169 R66）。 */
export function openRequirementIds(items: readonly RequirementItem[]): string[] {
  return sortRequirements(items).filter(isOpenRequirement).map(item => item.id);
}

/** “下一个该关闭”的返回形状（派单 169 R66）。 */
export interface RequirementNext {
  id: string;
  title: string;
  remaining: string;
}

/**
 * 下一个该关闭（派单 169 R66）：取新排序中第一项已开始（in_progress）的未关闭需求；
 * 没有已开始项则取排序第一的可推进项；都没有返回 null。旧条目没有 remaining 时回退空串。
 */
export function nextRequirement(items: readonly RequirementItem[]): RequirementNext | null {
  const byId = new Map(items.map(item => [item.id, item]));
  const ordered = sortRequirements(items).filter(isOpenRequirement);
  const pick = (item: RequirementItem): RequirementNext => ({ id: item.id, title: item.title, remaining: item.remaining ?? "" });
  const started = ordered.find(item => item.status === "in_progress");
  if (started) return pick(started);
  const advanceable = ordered.find(item => isAdvanceableRequirement(item, byId));
  return advanceable ? pick(advanceable) : null;
}

/** 可清理的已结束需求条数（done + cancelled）；视图不可见时为 0。 */
export function clearableRequirementCount(view: RequirementView | null | undefined): number {
  if (!view?.visible) return 0;
  return view.summary.done + view.summary.cancelled;
}

/**
 * 只读分组：未完成置顶、已结束沉底，组内顺序完全取自 sortRequirements（唯一实现）。
 */
export function partitionRequirements(items: readonly RequirementItem[]): { open: RequirementItem[]; closed: RequirementItem[] } {
  const open: RequirementItem[] = [], closed: RequirementItem[] = [];
  for (const item of sortRequirements(items)) {
    if (isOpenRequirement(item)) open.push(item);
    else closed.push(item);
  }
  return { open, closed };
}

export const EMPTY_SUMMARY: RequirementSummary = Object.freeze({
  total: 0, activeTotal: 0, pending: 0, inProgress: 0, waiting: 0, done: 0, cancelled: 0, merged: 0,
});

/** 无需求、已归档或会话不存在时展示的统一隐藏视图：胶囊完全收起。 */
export const HIDDEN_VIEW: RequirementView = Object.freeze({
  visible: false,
  sessionState: "active",
  items: [],
  summary: EMPTY_SUMMARY,
  updatedAt: null,
});

/** 由会话持久化文档构造视图；归档或空清单一律返回 HIDDEN_VIEW（不泄露归档内容）。 */
export function requirementViewOf(doc: { items: readonly RequirementItem[]; archivedAt: number | null; updatedAt: number } | null | undefined): RequirementView {
  if (!doc || doc.archivedAt !== null || doc.items.length === 0) return HIDDEN_VIEW;
  const summary = summarizeRequirements(doc.items);
  return {
    visible: true,
    sessionState: requirementSessionState(summary),
    items: [...doc.items],
    summary,
    updatedAt: doc.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// 精简条目、确定性提醒与未闭需求索引（派单 77 R24；派单 169 R66 精简与重排）
// ---------------------------------------------------------------------------

/**
 * 完整条目 → 精简条目：只保留约定字段，绝不携带 detail/createdAt/未知字段。
 * 可选字段仅有值才出现；staleTurns 仅兼容读取，不再回显（已取消按轮数停滞提醒）。
 */
export function toRequirementBriefItem(item: RequirementItem): RequirementBriefItem {
  const brief: RequirementBriefItem = {
    id: item.id,
    title: item.title,
    status: item.status,
    revision: item.revision,
    updatedAt: item.updatedAt,
  };
  if (item.doneWhen !== undefined) brief.doneWhen = item.doneWhen;
  if (item.latestNote !== undefined) brief.latestNote = item.latestNote;
  if (item.size !== undefined) brief.size = item.size;
  if (item.remaining !== undefined) brief.remaining = item.remaining;
  if (item.blockedBy !== undefined && item.blockedBy.length > 0) {
    brief.blockedBy = item.blockedBy.map(entry => ({ id: entry.id, evidence: entry.evidence }));
  }
  if (item.userPriority !== undefined) brief.userPriority = item.userPriority;
  if (item.userPriorityReason !== undefined) brief.userPriorityReason = item.userPriorityReason;
  if (item.area !== undefined) brief.area = item.area;
  if (item.batch !== undefined) brief.batch = item.batch;
  if (item.mergedInto !== undefined) brief.mergedInto = item.mergedInto;
  return brief;
}

/** 自动解除依赖时写入 latestNote（需求账本历史）的固定前缀；list 据此识别“依赖已解除可以开工”。 */
export const AUTO_UNBLOCK_NOTE_PREFIX = "依赖已解除：";
export const AUTO_UNBLOCK_PARTIAL_NOTE_PREFIX = "依赖部分解除：";

export interface RequirementNudgeOptions {
  /**
   * 本次 upsert 明确把哪些需求标为 in_progress（顺序提醒只针对这些触发动作）。
   * 省略时（requirement_list）按当前清单评估所有 in_progress 项的顺序问题。
   */
  markedInProgressIds?: ReadonlySet<string>;
  /** 本次 upsert 自动解除依赖后已完全无阻塞的等待者 → 被关闭的依赖编号；用于“依赖已解除可以开工”提醒。 */
  releasedBy?: ReadonlyMap<string, readonly string[]>;
  /** 最多返回条数，默认 3（派单 169 R66）。 */
  limit?: number;
}

/**
 * 确定性提醒（零 AI 判断；派单 169 R66 起只保留可执行的三类，最多 3 条）：
 *   ① 顺序不合理：把较大的需求标为 in_progress 时，若有可推进、更小、尚未开始（pending）的需求，
 *      列出这些编号，要求立即并行开始它们或把原因写进 changeNote；不设同时进行数量上限。
 *   ② 依赖已解除可以开工：等待者被等需求关闭自动解除后恢复可推进，提醒立即开始处理。
 *   ③ 缺完成判据：in_progress 且 doneWhen 缺失/纯空白。
 * 已取消按轮数的“停滞”提醒与按正文/修订次数的“膨胀”提醒；staleTurns 仅兼容读取。
 * 按排序后的清单顺序输出，结果确定；不修改入参。
 */
export function computeRequirementNudges(
  items: readonly RequirementItem[],
  options: RequirementNudgeOptions = {},
): string[] {
  const byId = new Map(items.map(item => [item.id, item]));
  const open = sortRequirements(items).filter(isOpenRequirement);
  const limit = Math.max(0, options.limit ?? 3);
  const orderNudges: string[] = [];
  const releaseNudges: string[] = [];
  const doneWhenNudges: string[] = [];
  for (const target of open) {
    if (target.status !== "in_progress") continue;
    if (options.markedInProgressIds !== undefined && !options.markedInProgressIds.has(target.id)) continue;
    const smaller = open.filter(candidate =>
      candidate.status === "pending"
      && isAdvanceableRequirement(candidate, byId)
      && requirementSizeRank(candidate) < requirementSizeRank(target));
    if (smaller.length === 0) continue;
    orderNudges.push(`顺序提醒：需求 ${target.id}「${target.title}」标为 in_progress，但仍有更小、可推进且尚未开始的需求：${smaller.map(entry => entry.id).join("、")}。请立即并行开始它们；若确要先做大需求，请在 changeNote 写明原因。`);
  }
  for (const entry of open) {
    const fromBatch = options.releasedBy?.has(entry.id) === true;
    const marker = typeof entry.latestNote === "string" && entry.latestNote.startsWith(AUTO_UNBLOCK_NOTE_PREFIX);
    if (!fromBatch && !marker) continue;
    if (entry.status !== "pending" && entry.status !== "in_progress") continue;
    if (!isAdvanceableRequirement(entry, byId)) continue;
    const removedIds = options.releasedBy?.get(entry.id) ?? [];
    const detail = removedIds.length ? `等待的 ${removedIds.join("、")} 已关闭，` : "等待的依赖已关闭，";
    releaseNudges.push(`依赖已解除：需求 ${entry.id}「${entry.title}」${detail}blockedBy 已自动移除，现在可以开工：请立即开始处理（如实标 in_progress）或说明原因。`);
  }
  for (const entry of open) {
    if (entry.status !== "in_progress" || entry.doneWhen?.trim()) continue;
    doneWhenNudges.push(`需求 ${entry.id}「${entry.title}」正在办理但缺少完成判据：请补充一句话 doneWhen（实测达成什么即标 done）。`);
  }
  return [...orderNudges, ...releaseNudges, ...doneWhenNudges].slice(0, limit);
}

/** 折叠换行/连续空白为单个空格，保证索引每条单行。 */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 截断超长文本（标题等），避免索引本身膨胀。 */
function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * 未关闭需求精简索引（agent.open.before 注入与目标续跑共用；派单 169 R66 重排精简）：
 * 仅取未关闭条目，按唯一排序函数 sortRequirements 输出，为空返回 undefined；
 * 默认上限 12 条，每项严格单行：编号 | 标题 | 剩余工作量大小（未填按 medium）| 还差什么（remaining，旧数据未填写）
 * | 等谁（生效中的 blockedBy 编号；status=waiting 且无依赖时为“用户”；否则“无”）。
 * 不再输出冗长 doneWhen、latestNote、依据 evidence 与停滞轮数。整体包裹 <session-requirements-open>。
 *
 * 边界约定（派单 77 §3.3.1）：allowToolHints:false 用于本次打开没有可用
 * requirement_list 工具的场景——溢出提示改为纯只读陈述，绝不引导调用被禁工具。
 * 索引内容为用户需求数据（与目标 doc.text 同一透传纪律）；构造器自身文案零裸斜杠 goal。
 */
export function formatOpenRequirementsIndex(
  items: readonly RequirementItem[],
  options: { maxItems?: number; allowToolHints?: boolean } = {},
): string | undefined {
  const byId = new Map(items.map(item => [item.id, item]));
  const open = sortRequirements(items).filter(isOpenRequirement);
  if (open.length === 0) return undefined;
  const maxItems = options.maxItems ?? 12;
  const lines = open.slice(0, maxItems).map(item => {
    const blockers = effectiveBlockedBy(item, byId).map(entry => entry.id);
    const waiting = blockers.length > 0 ? blockers.join("、") : item.status === "waiting" ? "用户" : "无";
    const remaining = item.remaining?.trim() ? truncate(oneLine(item.remaining), 120) : "未填写";
    const parts = [
      item.id,
      truncate(oneLine(item.title), 60),
      requirementSizeOf(item),
      `还差：${remaining}`,
      `等：${waiting}`,
    ];
    return `- ${parts.join(" | ")}`;
  });
  if (open.length > maxItems) {
    lines.push(options.allowToolHints === false
      ? `其余 ${open.length - maxItems} 条未在本索引展示`
      : `其余 ${open.length - maxItems} 条请调用 \`requirement_list\` 查看`);
  }
  return `<session-requirements-open>\n当前未关闭需求（共 ${open.length} 条，按剩余工作量顺序）：\n${lines.join("\n")}\n</session-requirements-open>`;
}
