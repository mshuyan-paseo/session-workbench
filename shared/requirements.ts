import type { RequirementItem, RequirementSummary, RequirementView } from "./contracts.ts";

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
