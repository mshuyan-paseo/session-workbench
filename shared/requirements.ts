import type { RequirementBriefItem, RequirementItem, RequirementSummary, RequirementView } from "./contracts.ts";

/**
 * 需求清单的纯统计与视图构造（零 Node/RN 副作用，服务端与客户端共用）。
 * 口径与 shared/contracts.ts 的 schema 注释一致：
 *   activeTotal = pending + inProgress + waiting + done；total = activeTotal + cancelled。
 */

export function summarizeRequirements(items: readonly RequirementItem[]): RequirementSummary {
  let pending = 0, inProgress = 0, waiting = 0, done = 0, cancelled = 0;
  for (const item of items) {
    if (item.status === "pending") pending += 1;
    else if (item.status === "in_progress") inProgress += 1;
    else if (item.status === "waiting") waiting += 1;
    else if (item.status === "done") done += 1;
    else cancelled += 1;
  }
  const activeTotal = pending + inProgress + waiting + done;
  return { total: activeTotal + cancelled, activeTotal, pending, inProgress, waiting, done, cancelled };
}

/** 全部有效需求都完成（且至少有一条）才算 completed；全取消或空清单仍是 active。 */
export function requirementSessionState(summary: RequirementSummary): "active" | "completed" {
  return summary.activeTotal > 0 && summary.pending === 0 && summary.inProgress === 0 && summary.waiting === 0 ? "completed" : "active";
}

/** 未完成（pending / in_progress / waiting）的需求编号，按清单顺序。 */
export function openRequirementIds(items: readonly RequirementItem[]): string[] {
  return items.filter(item => item.status === "pending" || item.status === "in_progress" || item.status === "waiting").map(item => item.id);
}

/** 可清理的已结束需求条数（done + cancelled）；视图不可见时为 0。 */
export function clearableRequirementCount(view: RequirementView | null | undefined): number {
  if (!view?.visible) return 0;
  return view.summary.done + view.summary.cancelled;
}

/**
 * 只读分组排序：未完成置顶、已结束沉底。
 *   open 组：in_progress → waiting → pending；closed 组：done 先于 cancelled；
 *   同状态内部严格保持原数组/编号顺序（稳定分组），不修改入参。
 */
export function partitionRequirements(items: readonly RequirementItem[]): { open: RequirementItem[]; closed: RequirementItem[] } {
  const open: RequirementItem[] = [], closed: RequirementItem[] = [];
  for (const item of items) {
    if (item.status === "in_progress" || item.status === "waiting" || item.status === "pending") open.push(item);
    else closed.push(item);
  }
  const byStatusOrder = (order: readonly RequirementItem["status"][]) =>
    (list: RequirementItem[]) => order.flatMap(status => list.filter(item => item.status === status));
  return {
    open: byStatusOrder(["in_progress", "waiting", "pending"])(open),
    closed: byStatusOrder(["done", "cancelled"])(closed),
  };
}

export const EMPTY_SUMMARY: RequirementSummary = Object.freeze({
  total: 0, activeTotal: 0, pending: 0, inProgress: 0, waiting: 0, done: 0, cancelled: 0,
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
// 派单 77（R24）：精简条目、确定性 nudges 与未闭需求索引（纯函数，服务端/客户端共用）
// ---------------------------------------------------------------------------

/** 条目是否未关闭（pending / in_progress / waiting）。 */
function isOpenRequirement(item: RequirementItem): boolean {
  return item.status === "pending" || item.status === "in_progress" || item.status === "waiting";
}

/**
 * 完整条目 → 精简条目：只保留约定字段，绝不携带 detail/createdAt。
 * 可选字段（doneWhen/latestNote/staleTurns）仅有值才出现，旧条目输出形状与旧契约一致。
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
  if (item.staleTurns !== undefined) brief.staleTurns = item.staleTurns;
  return brief;
}

/**
 * 确定性提醒（零 AI 判断）：
 * ① 陈旧在办——非本批 touchedIds、in_progress 且 staleTurns>=3：核查 doneWhen 是否已达成，
 *    可立刻关单或改标 waiting；
 * ② 雪球膨胀——未关闭且 detail>=800 字或 revision>=6：可独立验收的新子需求拆出单开新条；
 * ③ 缺完成判据——in_progress 且 doneWhen 缺失/纯空白：补一句话 doneWhen。
 * 按清单顺序逐条输出，结果确定；不修改入参。
 */
export function computeRequirementNudges(
  items: readonly RequirementItem[],
  options: { touchedIds?: ReadonlySet<string> } = {},
): string[] {
  const nudges: string[] = [];
  for (const item of items) {
    const staleTurns = item.staleTurns ?? 0;
    if (item.status === "in_progress" && staleTurns >= 3 && !options.touchedIds?.has(item.id)) {
      nudges.push(`需求 ${item.id}「${item.title}」已停滞 ${staleTurns} 轮未更新：请核查其完成判据（doneWhen）是否已实测达成——达成则立即标 done 关单；需等待用户确认或外部条件时改标 waiting 并在 changeNote 写清待确认事项。`);
    }
    if (isOpenRequirement(item) && (item.detail.length >= 800 || item.revision >= 6)) {
      nudges.push(`需求 ${item.id}「${item.title}」持续膨胀（正文 ${item.detail.length} 字、修订 ${item.revision} 次）：请把可独立验收的新子需求拆出单开新条并写清 doneWhen，不要持续叠进旧条。`);
    }
    if (item.status === "in_progress" && !item.doneWhen?.trim()) {
      nudges.push(`需求 ${item.id}「${item.title}」正在办理但缺少完成判据：请补充一句话 doneWhen（实测达成什么即标 done）。`);
    }
  }
  return nudges;
}

/** 折叠换行/连续空白为单个空格，保证索引每条单行。 */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 截断超长文本（标题/备注/判据），避免索引本身膨胀。 */
function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * 未关闭需求精简索引（agent.open.before 注入与目标续跑共用）：
 * 仅取未关闭条目，为空返回 undefined；默认上限 12 条，每条单行输出
 * id/status/revision/停滞轮数（>=1 才标）/截断标题/精简 latestNote 与 doneWhen；
 * 超出上限附一行其余 N 条指引。整体包裹 <session-requirements-open>。
 *
 * 边界约定（派单 77 §3.3.1）：allowToolHints:false 用于本次打开没有可用
 * requirement_list 工具的场景——溢出提示改为纯只读陈述，绝不引导调用被禁工具。
 * 索引内容为用户需求数据（与目标 doc.text 同一透传纪律）；构造器自身文案零裸斜杠 goal。
 */
export function formatOpenRequirementsIndex(
  items: readonly RequirementItem[],
  options: { maxItems?: number; allowToolHints?: boolean } = {},
): string | undefined {
  const open = items.filter(isOpenRequirement);
  if (open.length === 0) return undefined;
  const maxItems = options.maxItems ?? 12;
  const lines = open.slice(0, maxItems).map(item => {
    const parts = [item.id, `[${item.status}]`, `rev${item.revision}`];
    if ((item.staleTurns ?? 0) >= 1) parts.push(`停滞 ${item.staleTurns} 轮`);
    parts.push(truncate(oneLine(item.title), 60));
    if (item.latestNote?.trim()) parts.push(`备注：${truncate(oneLine(item.latestNote), 80)}`);
    if (item.doneWhen?.trim()) parts.push(`完成标准：${truncate(oneLine(item.doneWhen), 120)}`);
    return `- ${parts.join(" | ")}`;
  });
  if (open.length > maxItems) {
    lines.push(options.allowToolHints === false
      ? `其余 ${open.length - maxItems} 条未在本索引展示`
      : `其余 ${open.length - maxItems} 条请调用 \`requirement_list\` 查看`);
  }
  return `<session-requirements-open>\n当前未关闭需求（共 ${open.length} 条）：\n${lines.join("\n")}\n</session-requirements-open>`;
}
