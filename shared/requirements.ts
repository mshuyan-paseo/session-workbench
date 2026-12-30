import type {
  RequirementBlockedBy,
  RequirementBriefItem,
  RequirementItem,
  RequirementLiveFacts,
  RequirementLiveRunningAssignee,
  RequirementSize,
  RequirementSummary,
  RequirementView,
} from "./contracts.ts";
import { parseDeferReason } from "./requirement-wake.ts";
import { parseRequirementEmphasis, stripRequirementEmphasis } from "./requirement-emphasis.ts";

// R248：关键词强调解析唯一入口，供客户端卡片、服务端索引与测试统一从本模块引入。
export { parseRequirementEmphasis, stripRequirementEmphasis };

/**
 * 需求清单的纯统计、排序、提醒与视图构造（零 Node/RN 副作用，服务端与客户端共用）。
 * 口径与 shared/contracts.ts 的 schema 注释一致：
 *   activeTotal = pending + inProgress + waiting + done；total = activeTotal + cancelled + merged。
 */

/**
 * R204 单仓 area 硬校验（唯一权威纯函数，服务端入口校验复用）：
 * 多仓连接符 = 中英文逗号/顿号/分号、&/＆，或两侧均带有效非 + 非空字符的独立 +。
 * 保留单仓子模块路径 `/`（如 session-workbench/qa）与 C++ 尾缀/前缀 ++（加号相邻成 run 不视作连接符）。
 */
export function isMultiRepoAreaValue(area: string): boolean {
  if (typeof area !== "string") return false;
  if (/[,，、;；&＆]/.test(area)) return true;
  for (let i = 0; i < area.length; i += 1) {
    if (area[i] !== "+") continue;
    // ++ 是 C++/g++ 等名称的一部分，不当作跨仓连接符；
    if (i > 0 && area[i - 1] === "+") continue;
    if (i + 1 < area.length && area[i + 1] === "+") continue;
    let leftHasValid = false;
    for (let l = i - 1; l >= 0; l -= 1) {
      const ch = area[l]!;
      if (ch !== "+" && !/^\s$/.test(ch)) { leftHasValid = true; break; }
    }
    let rightHasValid = false;
    for (let r = i + 1; r < area.length; r += 1) {
      const ch = area[r]!;
      if (ch !== "+" && !/^\s$/.test(ch)) { rightHasValid = true; break; }
    }
    if (leftHasValid && rightHasValid) return true;
  }
  return false;
}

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

/** R152：显式免催派豁免（umbrella / window_wait）；旧数据缺省视为未豁免。 */
export function isWakeExemptRequirement(item: Pick<RequirementItem, "wakeExempt">): boolean {
  return item.wakeExempt === "umbrella" || item.wakeExempt === "window_wait";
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

/**
 * 可清理的已结束需求条数（done + cancelled，均为未并入条目）；
 * 与 partitionRequirements(...).closed.length、摘要 done + cancelled 恒等；视图不可见时为 0。
 */
export function clearableRequirementCount(view: RequirementView | null | undefined): number {
  if (!view?.visible) return 0;
  return view.summary.done + view.summary.cancelled;
}

/**
 * 只读分组：未完成置顶、已结束沉底，组内顺序完全取自 sortRequirements（唯一实现）。
 * R174：已并入项（isMergedRequirement）不再作为独立行出现在扁平列表，也不参与分隔线计数；
 * 它们只在主条目的展开详情里以「已合并：R172、R173」汇总展示。
 */
export function partitionRequirements(items: readonly RequirementItem[]): { open: RequirementItem[]; closed: RequirementItem[] } {
  const open: RequirementItem[] = [], closed: RequirementItem[] = [];
  for (const item of sortRequirements(items)) {
    if (isMergedRequirement(item)) continue;
    if (isOpenRequirement(item)) open.push(item);
    else closed.push(item);
  }
  return { open, closed };
}

/**
 * R174：某主条目名下仍登记为已并入的子项编号（mergedInto.trim() === mainId），按 R 编号数值升序。
 * 仅用于展开主行时的「已合并：…」汇总；扁平列表不再绘制这些子项。
 */
export function mergedRequirementIdsOf(items: readonly RequirementItem[], mainId: string): string[] {
  const ids = items.filter(item => isMergedRequirement(item) && item.mergedInto!.trim() === mainId).map(item => item.id);
  return ids.sort(compareRequirementIds);
}

// ---------------------------------------------------------------------------
// R174：折叠态实时副行（六层互斥优先级，唯一纯函数实现）
// ---------------------------------------------------------------------------

/** 副行图标名（与宿主 Lucide Icon 同名）。 */
export type RequirementLiveSublineIcon = "Clock" | "CircleDot" | "HelpCircle" | "Umbrella" | "Hourglass" | "PauseCircle" | "Circle";
/** 语义色调：muted=灰；accent=蓝；warning=橙；neutral=中性灰蓝。由组件映射到官方主题色。 */
export type RequirementLiveSublineTone = "muted" | "accent" | "warning" | "neutral";
export type RequirementLiveSublineKind =
  | "blocked"
  | "running"
  | "confirm"
  | "exempt_umbrella"
  | "exempt_window"
  | "controller_running"
  | "dispatch_unknown"
  | "awaiting_dispatch"
  | "deferred"
  | "queued";

/** deriveRequirementLiveSubline 的返回值；已关闭/已并入条目返回 null（不产生第二行）。 */
export interface RequirementLiveSubline {
  kind: RequirementLiveSublineKind;
  icon: RequirementLiveSublineIcon;
  tone: RequirementLiveSublineTone;
  /** 面向用户的短文案（严格单行，已折叠空白）。 */
  text: string;
}

/**
 * deriveRequirementLiveSubline 的稳定入参：
 * - item：当前条目；只有未关闭且未并入的条目才会产生副行。
 * - byId / items：用于解析生效中的 blockedBy（指向仍开放需求的依赖）。byId 优先；两者都缺省视为无依赖。
 * - live：requirementLiveRpc 返回的事实；缺省/null 表示首次读取尚未返回或读取失败/非法。
 *   此时不把未知当空闲：已登记 assignees 的 in_progress 诚实显示「已派单 · 状态未取到」，
 *   未登记 assignees 的 in_progress 保持原静态口径；其余层按既有静态降级处理。
 * - liveStale：true 表示 live 是同一会话上一次成功、而当前需求视图的重读仍在途的旧事实
 *   （R187 r2）。旧事实只允许肯定结论：仍登记在当前 assignees 中且上次在跑的 assignee 继续
 *   「执行中 · 主机名」，主控上次在跑继续「主控推进中」；不得据此新断言「暂未派单」或沿用旧卡事实。
 *   新结果落定后调用方必须传 false/缺省；失败/超时/非法时调用方应丢弃旧事实传 null。
 * - controllerRunning：显式覆盖主控运行状态（优先于 live.controllerRunning；null/undefined 时回退 live）。
 * - now：保留给调用方做确定性时钟注入；本函数不读系统时钟、不产生副作用。
 */
export interface RequirementLiveSublineInput {
  item: RequirementItem;
  byId?: ReadonlyMap<string, RequirementItem>;
  items?: readonly RequirementItem[];
  live?: RequirementLiveFacts | null;
  /** R187 r2：live 为同一会话上一次成功、当前视图重读仍在途的旧事实（只取肯定结论，不做否定）。 */
  liveStale?: boolean;
  controllerRunning?: boolean | null;
  now?: number;
}

/** 暂缓短因最大字符数（含省略号）。 */
export const REQUIREMENT_LIVE_DEFER_REASON_MAX_CHARS = 20;

function oneLineLive(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 把「暂不开工：」后的原因压成简短单行：UUID 取前 8 位，压缩空白并按预算截断。 */
export function compactRequirementDeferReason(reason: string): string {
  const compact = oneLineLive(reason.replace(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
    match => match.slice(0, 8),
  )).replace(/^[\s：:，,；;。.\-]+|[\s，,；;。.]+$/g, "");
  if (!compact) return "原因未注明";
  return compact.length > REQUIREMENT_LIVE_DEFER_REASON_MAX_CHARS
    ? `${compact.slice(0, REQUIREMENT_LIVE_DEFER_REASON_MAX_CHARS - 1)}…`
    : compact;
}

/**
 * 折叠态副行唯一派生函数（R174，六层互斥，严格按优先级取第一条）：
 *   1. 有生效中的开放 blockedBy → Clock 灰：一项 `等 R141 · 目标标题`；多项 `等 R141 等 N 项 · 目标标题`
 *      （R243：总数固定在标题之前，单行尾部省略绝不丢编号/总数。R174 的 effectiveBlockedBy 会先滤掉不在 byId
 *      或已关闭的目标，真实不存在的目标不参与阻塞、按常规层如 `待排期` 展示；仅当已判定开放的阻塞目标 title
 *      为空/纯空白/缺字段，或极端异步下标题解析瞬间 byId 查不到该目标时，回退 `等 R141` / `等 R141 等 N 项`，绝不输出孤立 `·`）；
 *   2. 当前条目任一已登记 assignee 被实时观测为 running/initializing →
 *      CircleDot 蓝：`执行中 · <hostLabel>`（单机有标签）/ `执行中 · N 机`（多主机）/ `执行中`（无标签）；
 *   3. status=waiting，或条目绑定的 waitingCardId 在有效待确认卡集合中 → HelpCircle 橙：`等你确认`；
 *   4. wakeExempt=umbrella → Umbrella 灰：`总括追踪`；window_wait → Hourglass 灰：`等合适时机`；
 *      有 windowWaitReason 短原因时显示 `等合适时机 · <原因>`（R189；R233 起原因最多 12 个可见字符，单行完整显示）；
 *   5. status=in_progress → PauseCircle 灰蓝：主控运行中 `主控推进中`，否则 `已开工 · 暂未派单`；
 *      其中已登记 assignees 但未观测到运行的需求，仅当 live 覆盖完整（complete=true、
 *      timedOut=false、无未观测主机，确无运行会话）时才可显示 `已开工 · 暂未派单`；
 *      首次读取在途、live 未取到、失败、超时或覆盖不完整一律 `已派单 · 状态未取到`；
 *      未登记 assignees 的进行中需求保持原样 `已开工 · 暂未派单`；
 *      R187 r2：liveStale=true 时旧事实不能用于否定结论，已登记 assignees 的进行中项绝不显示暂未派单
 *      （未被旧 running 事实覆盖即未知）；旧主控在跑仍保留主控推进中，旧运行事实仍须匹配当前 assignees。
 *   6. status=pending → Circle 灰：latestNote 含可解析「暂不开工：」原因 → `暂缓 · <简因>`，否则 `待排期`。
 * 已关闭（done/cancelled/已并入）返回 null。不修改入参、不读时钟、无 I/O。
 */
export function deriveRequirementLiveSubline(input: RequirementLiveSublineInput): RequirementLiveSubline | null {
  const { item, live } = input;
  if (!isOpenRequirement(item)) return null;
  const byId = input.byId ?? new Map((input.items ?? []).map(entry => [entry.id, entry]));
  // 1. 开放阻塞最高优先：即使有运行中 assignee / 豁免 / 进行中也先报等待。
  const blockers = effectiveBlockedBy(item, byId);
  if (blockers.length > 0) {
    const first = blockers[0]!;
    const count = blockers.length;
    const head = count === 1 ? `等 ${first.id}` : `等 ${first.id} 等 ${count} 项`;
    // R243（用户 c-156 拍板 both_id_and_title）：副行带被等目标标题；编号与（多项时的）总数固定在前缀，
    // 长标题只会被单行尾部省略，不会吞掉「等 Rxxx 等 N 项」。能走到此分支的目标已经 effectiveBlockedBy 判定开放存在；
    // 仅其 title 为空/纯空白/缺字段（或极端异步下此瞬间 byId 查不到）时优雅回退旧文案，不输出孤立 `·`。
    const rawTitle = byId.get(first.id)?.title;
    // R243 × R248：副行「等 Rxxx · 目标标题」取纯文本，目标标题内成对 **关键词** 标记必须去除，绝不把星号显示给用户。
    const targetTitle = typeof rawTitle === "string" ? stripRequirementEmphasis(rawTitle).trim() : "";
    const text = targetTitle.length > 0 ? `${head} · ${targetTitle}` : head;
    return { kind: "blocked", icon: "Clock", tone: "muted", text };
  }
  // 2. 实时运行中的已登记 assignee（只认当前 item.assignees，防止一次性 live 事实相对最新条目过期）。
  const assignees = new Set((item.assignees ?? []).map(id => id.trim().toLowerCase()).filter(Boolean));
  const reported = live?.runningAssignees?.[item.id] ?? [];
  const running = reported.filter((fact: RequirementLiveRunningAssignee) =>
    typeof fact?.agentId === "string" && typeof fact?.hostId === "string" && fact.hostId.trim().length > 0 && assignees.has(fact.agentId.trim().toLowerCase()));
  if (running.length > 0) {
    const hosts = new Map<string, { hostId: string; hostLabel: string | null }>();
    for (const fact of running) {
      const hostId = fact.hostId.trim();
      if (!hosts.has(hostId)) hosts.set(hostId, { hostId, hostLabel: typeof fact.hostLabel === "string" && fact.hostLabel.trim() ? fact.hostLabel.trim() : null });
    }
    let text = "执行中";
    if (hosts.size === 1) {
      const label = [...hosts.values()][0]!.hostLabel;
      if (label) text = `执行中 · ${label}`;
    } else if (hosts.size > 1) {
      text = `执行中 · ${hosts.size} 机`;
    }
    return { kind: "running", icon: "CircleDot", tone: "accent", text };
  }
  // 3. 等用户确认：waiting 本身，或仍有效绑定的待确认卡。
  // R187 r2：刷新中的旧事实只作肯定结论；旧卡事实不属于允许沿用的两类，不据此新弹出等你确认。
  const activeCardIds = new Set((input.liveStale ? [] : live?.activeChoiceCardIds ?? []).map(id => id.trim()).filter(Boolean));
  const boundCardId = typeof item.waitingCardId === "string" ? item.waitingCardId.trim() : "";
  if (item.status === "waiting" || (boundCardId.length > 0 && activeCardIds.has(boundCardId))) {
    return { kind: "confirm", icon: "HelpCircle", tone: "warning", text: "等你确认" };
  }
  // 4. 显式免催派豁免：总括父需求 / 等合适时机（R189：可选短原因仅来自独立字段，绝不猜长文本）。
  if (item.wakeExempt === "umbrella") return { kind: "exempt_umbrella", icon: "Umbrella", tone: "muted", text: "总括追踪" };
  if (item.wakeExempt === "window_wait") {
    const reason = typeof item.windowWaitReason === "string" ? item.windowWaitReason.trim() : "";
    return { kind: "exempt_window", icon: "Hourglass", tone: "muted", text: reason.length > 0 ? `等合适时机 · ${reason}` : "等合适时机" };
  }
  // 5. 已开工：主控在跑 = 主控推进中；否则尚未观测到派单。
  if (item.status === "in_progress") {
    const controllerRunning = typeof input.controllerRunning === "boolean"
      ? input.controllerRunning
      : live?.controllerRunning === true;
    if (controllerRunning) return { kind: "controller_running", icon: "PauseCircle", tone: "neutral", text: "主控推进中" };
    // 已登记 assignees 但未观测到运行：只有覆盖完整且确无运行会话才可断言暂未派单；
    // 未取到/超时/覆盖不完整时状态未知，诚实显示已派单但状态未取到。未登记 assignees 保持原样。
    if (assignees.size > 0) {
      const coverage = live?.coverage;
      // 旧事实（liveStale）只能肯定不能否定：即便上次完整覆盖且空闲，刷新期间也不得断言暂未派单。
      const observationComplete = input.liveStale !== true
        && coverage?.complete === true
        && coverage.timedOut === false
        && coverage.unobservedHosts.length === 0;
      if (!observationComplete) {
        return { kind: "dispatch_unknown", icon: "PauseCircle", tone: "neutral", text: "已派单 · 状态未取到" };
      }
    }
    return { kind: "awaiting_dispatch", icon: "PauseCircle", tone: "neutral", text: "已开工 · 暂未派单" };
  }
  // 6. 待排期：可解析的暂不开工原因压成短因；否则待排期。
  const parsed = parseDeferReason(item.latestNote);
  if (parsed) {
    return { kind: "deferred", icon: "Circle", tone: "muted", text: `暂缓 · ${compactRequirementDeferReason(parsed.reason)}` };
  }
  return { kind: "queued", icon: "Circle", tone: "muted", text: "待排期" };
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

/**
 * R233（用户经确认卡 c-154 于 2026-12-30 拍板）：需求胶囊是否可见的唯一真相源。
 * 只有视图可见、清单非空且有效需求 activeTotal >= 2 时才显示；
 * 0 条或仅 1 条有效需求（无论 pending/in_progress/waiting/done/cancelled，或仅剩已并入项）一律隐藏。
 * 客户端胶囊、RequirementPanel 的 R82 自动关闭与 live 读取前提共用本函数，不得各自另写口径。
 */
export function isRequirementPillVisible(view: RequirementView | null | undefined): view is RequirementView {
  if (!view?.visible || view.items.length === 0) return false;
  return view.summary.activeTotal >= 2;
}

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
  // R91：归属登记随精简回显返回（空数组视为未登记，不输出空字段）；完整副本避免调用方改动存储数组。
  if (item.assignees !== undefined && item.assignees.length > 0) brief.assignees = [...item.assignees];
  // R112：waiting 条目可选精准绑定卡编号随精简回显，便于主控核对与改绑；未绑定不输出。
  if (item.waitingCardId !== undefined) brief.waitingCardId = item.waitingCardId;
  // R152：显式免催派豁免随精简回显自然透出；未豁免（旧数据）不输出该键。
  if (item.wakeExempt !== undefined) brief.wakeExempt = item.wakeExempt;
  // R189：window_wait 的可选短原因随精简回显透出；仅在豁免仍为 window_wait 且值存在时输出，缺省不伪造该键。
  if (item.wakeExempt === "window_wait" && item.windowWaitReason !== undefined) brief.windowWaitReason = item.windowWaitReason;
  return brief;
}

/** 自动解除依赖时写入 latestNote（需求账本历史）的固定前缀；list 据此识别“依赖已解除可以开工”。 */
export const AUTO_UNBLOCK_NOTE_PREFIX = "依赖已解除：";
export const AUTO_UNBLOCK_PARTIAL_NOTE_PREFIX = "依赖部分解除：";

export interface RequirementNudgeOptions {
  /**
   * 本次 upsert 明确把哪些需求标为 in_progress（顺序提醒只针对这些触发动作）。
   * 与 candidateChangedIds 均省略时（requirement_list / 未闭索引）按当前清单评估所有 in_progress 项。
   * 若只传 candidateChangedIds，则按“已有 in_progress 目标 + 本次新候选”口径评估。
   */
  markedInProgressIds?: ReadonlySet<string>;
  /**
   * 本次 upsert 新增、改小、取消阻塞/解除依赖或把状态置回 pending，从而新产生（或进一步改小）的
   * 可推进 pending 候选编号。既有 in_progress 大需求未被本次重新标为 in_progress 时，仅当这些
   * 候选触发才弹出顺序提醒；只更新大需求进展、不产生更小可推进候选时不重复轰炸。
   * 与 markedInProgressIds 均省略时按全量清单评估；仅传它时不会把既有目标伪装成“本次标为 in_progress”。
   */
  candidateChangedIds?: ReadonlySet<string>;
  /**
   * 本次 upsert 实际涉及的非空 batch 名（含条目变更前与变更后的批次）；仅在这些批次上评估分批提醒，
   * 避免更新无关条目时重复轰炸。省略时（requirement_list / 未闭索引）按全量清单评估所有非空 batch。
   */
  touchedBatchNames?: ReadonlySet<string>;
  /** 本次 upsert 自动解除依赖后已完全无阻塞的等待者 → 被关闭的依赖编号；用于“依赖已解除可以开工”提醒。 */
  releasedBy?: ReadonlyMap<string, readonly string[]>;
  /** 最多返回条数，默认 3（派单 169 R66）。 */
  limit?: number;
}

/**
 * R245-r2 F3：batch 身份唯一归一化纯函数（去首尾空白 + 忽略大小写；未设/空/纯空白统一为空串）。
 * `batchNudges` 分批提醒、`overwriteNudges` 同仓并发提醒与 `server/requirements/service.ts`
 * 混批硬校验三处必须共同复用本函数，杜绝 "SW-0.9.4" / "sw-0.9.4" 大小写分裂。
 */
export function requirementBatchKey(batch: string | undefined): string {
  return typeof batch === "string" ? batch.trim().toLowerCase() : "";
}

/** R245-r2 F2：顺序提醒 pending ID 有界折叠（≤2 个原样点名；>2 个折叠为前两项 + 等 N 项）。 */
function formatNudgeIds(ids: readonly string[]): string {
  return ids.length <= 2 ? ids.join("、") : `${ids.slice(0, 2).join("、")} 等 ${ids.length} 项`;
}

/**
 * 确定性提醒（零 AI 判断；派单 169 R66 收敛为可执行提醒，派单 210 R79 增补顺序触达面与分批提醒，最多 3 条）：
 *   ① 顺序提醒：本次把较大需求标为 in_progress，或已有较大需求在 in_progress 而本次新增/改小/解阻/
 *      置回 pending 产生了更小、可推进且尚未开始的 pending 候选时，点名这些编号；仅跨仓保持原句要求
 *      立即并行开始它们；仅同仓与跨仓+同仓混杂分支自 R245-r2 起采用有界精炼模板（标题≤20、area≤20、
 *      ID≤2 个点名否则折叠为前两项+等 N 项），保证任意合法长标题/长 area/多 pending 在
 *      `formatOpenRequirementsIndex` 的 220 字硬上限（含「待处理提醒：」前缀）内绝不截断核心引导：
 *      同仓优先并同会话；终审/发版临界有空机即开独立worktree/新分支并行下一批（禁blockedBy干等）；
 *      无空机或有代码依赖再写暂不开工。混杂分支仍合写同一条不裂两条。
 *   ② 分批提醒：按 `requirementBatchKey(batch)` 归组（保留首次出现原始 batchName 展示），同一归一化
 *      非空 batch 下 ≥2 条未关闭需求，且 small/medium/large 排名极差 ≥2（small+large）或包含 ≥2 个
 *      不同非空 area（trim + 忽略大小写）时，点名批次与冲突条目，要求将更小或独立模块的需求清空/拆出
 *      该 batch，先完成先发版关闭，不要被大任务拖住；同一 area 且大小相近不误报，已完成/已取消/
 *      已并入项不参与，同一 batch 只出一条。
 *   ③ 依赖已解除可以开工：等待者被等需求关闭自动解除后恢复可推进，提醒立即开始处理。
 *   ④ 缺完成判据：in_progress 且 doneWhen 缺失/纯空白。
 *   ⑤ 同仓并发防覆盖：同一非空 area 下 ≥2 条 in_progress（assignees 非空）且 batchKey 相同
 *      （同批次拆分，或双方均未设 batch；batch 去首尾空白并忽略大小写）且存在 assignees 集合完全无
 *      交集的条目对时，每 area 最多一条精准提醒；R245 起明确分属不同 batch（如上一批在发版旧项与
 *      已标注新 batch 的下一批）的跨批并行不再误报「存在功能覆盖风险」；任一方未登记/共享子会话/
 *      非 in_progress 均不报。
 * 输出上限默认 3 条：顺序、分批、同仓并发防覆盖为高优先类别，按顺序→分批→防覆盖轮转；仅当它们
 * 耗尽后才补入依赖解除、缺完成判据，避免多条顺序提醒把其他关键告警挤掉。各提醒按 open 确定性顺序生成。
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
  // 本次变更直接产生的候选提醒优先于旧口径“本次标为 in_progress”的提醒；两组内部保持 open 顺序。
  const candidateOrderNudges: string[] = [];
  const markedOrderNudges: string[] = [];
  const areaKeyOf = (entry: Pick<RequirementItem, "area">): string => typeof entry.area === "string" ? entry.area.trim().toLowerCase() : "";
  /**
   * R245-r2 F2：同仓有界精炼引导句（仅同仓与混杂的同仓部分消费；跨仓分支不消费）。
   * 定长 71 字，配合标题/area≤20、ID 折叠后含「待处理提醒：」前缀最坏合法场景仍 ≤215 字 < 220，永不截断。
   */
  const sameRepoCompactGuide = "同仓优先并同会话；终审/发版临界有空机即开独立worktree/新分支并行下一批（禁blockedBy干等）；无空机或有代码依赖再写暂不开工。";
  const orderNudgeFor = (
    target: RequirementItem,
    title: string,
    candidates: readonly RequirementItem[],
    marked: boolean,
  ): string => {
    const targetAreaKey = areaKeyOf(target);
    const sameAreaCandidates: RequirementItem[] = [];
    const otherCandidates: RequirementItem[] = [];
    for (const candidate of candidates) {
      if (targetAreaKey !== "" && areaKeyOf(candidate) === targetAreaKey) sameAreaCandidates.push(candidate);
      else otherCandidates.push(candidate);
    }
    if (sameAreaCandidates.length === 0) {
      // 仅跨仓：保持既有原句一字不变（兼容全部旧测试；不折叠 ID、不截短标题到 20）。
      const otherIds = otherCandidates.map(entry => entry.id).join("、");
      return marked
        ? `顺序提醒：需求 ${target.id}「${title}」标为 in_progress，但仍有更小、可推进且尚未开始的需求：${otherIds}。请立即并行开始它们；若确要先做大需求，请在 changeNote 写明原因。`
        : `顺序提醒：需求 ${target.id}「${title}」已在 in_progress，但本次变更产生了更小、可推进且尚未开始的需求：${otherIds}。请立即并行开始它们，不要叠在大需求上等待或拖进大任务批次；若确要先做大需求，请在 changeNote 写明原因。`;
    }
    // 同仓 / 混杂：标题≤20、area≤20、ID 折叠为有界文本，确保 220 字硬上限永不裁掉核心新规。
    const compactTitle = truncate(oneLine(target.title), 20);
    const compactArea = truncate(oneLine(targetAreaKey), 20);
    const sameIdsText = formatNudgeIds(sameAreaCandidates.map(entry => entry.id));
    if (otherCandidates.length === 0) {
      // 仅同仓：优先追加合并进同一在办子会话；两分支同为有界紧凑模板。
      return marked
        ? `顺序提醒：${target.id}「${compactTitle}」标为in_progress，更小可推进pending ${sameIdsText} 同属area=${compactArea}；${sameRepoCompactGuide}`
        : `顺序提醒：${target.id}「${compactTitle}」已在in_progress，更小可推进pending ${sameIdsText} 同属area=${compactArea}；${sameRepoCompactGuide}`;
    }
    // 跨仓 + 同仓混杂：合写同一条并按跨仓/同仓分段点名，绝不拆成两条挤爆 3 条上限。
    const otherIdsText = formatNudgeIds(otherCandidates.map(entry => entry.id));
    return marked
      ? `顺序提醒：${target.id}「${compactTitle}」标为in_progress，更小可推进pending：跨仓 ${otherIdsText} 请立即并行开始；同仓 ${sameIdsText} 同属area=${compactArea}；${sameRepoCompactGuide}`
      : `顺序提醒：${target.id}「${compactTitle}」已在in_progress，更小可推进pending：跨仓 ${otherIdsText} 请立即并行开始；同仓 ${sameIdsText} 同属area=${compactArea}；${sameRepoCompactGuide}`;
  };
  const releaseNudges: string[] = [];
  const doneWhenNudges: string[] = [];
  const fullOrderView = options.markedInProgressIds === undefined && options.candidateChangedIds === undefined;
  for (const target of open) {
    if (target.status !== "in_progress") continue;
    const title = truncate(oneLine(target.title), 60);
    // R152：带 wakeExempt 的更小 pending（总括父需求/等合适时机）绝不触发顺序误催；
    // 普通未豁免小项仍按既有规则提醒（即使 in_progress 目标是豁免的总括父需求）。
    const smaller = () => open.filter(candidate =>
      candidate.status === "pending"
      && isAdvanceableRequirement(candidate, byId)
      && !isWakeExemptRequirement(candidate)
      && requirementSizeRank(candidate) < requirementSizeRank(target));
    if (fullOrderView || options.markedInProgressIds?.has(target.id) === true) {
      const pendingSmaller = smaller();
      if (pendingSmaller.length === 0) continue;
      markedOrderNudges.push(orderNudgeFor(target, title, pendingSmaller, true));
      continue;
    }
    if (options.candidateChangedIds === undefined) continue;
    const triggered = smaller().filter(candidate => options.candidateChangedIds!.has(candidate.id));
    if (triggered.length === 0) continue;
    candidateOrderNudges.push(orderNudgeFor(target, title, triggered, false));
  }
  // 分批提醒：只统计未关闭条目；R245-r2 F3 按 requirementBatchKey 归一化分组（保留首次出现原始 batchName 展示），area 去首尾空白并忽略大小写。
  const batchGroups = new Map<string, { batchName: string; items: RequirementItem[] }>();
  for (const entry of open) {
    const batchName = typeof entry.batch === "string" ? entry.batch.trim() : "";
    const batchKey = requirementBatchKey(entry.batch);
    if (!batchKey) continue;
    const group = batchGroups.get(batchKey);
    if (group) group.items.push(entry);
    else batchGroups.set(batchKey, { batchName, items: [entry] });
  }
  const touchedBatchNames = options.touchedBatchNames === undefined
    ? undefined
    : new Set([...options.touchedBatchNames].map(name => requirementBatchKey(name)).filter(Boolean));
  const batchNudges: string[] = [];
  for (const [batchKey, { batchName, items: group }] of batchGroups) {
    if (group.length < 2) continue;
    if (touchedBatchNames !== undefined && !touchedBatchNames.has(batchKey)) continue;
    const ranks = group.map(requirementSizeRank);
    const mixedSize = Math.max(...ranks) - Math.min(...ranks) >= 2;
    const areaKeys = new Set<string>();
    for (const entry of group) {
      const areaKey = typeof entry.area === "string" ? entry.area.trim().toLowerCase() : "";
      if (areaKey) areaKeys.add(areaKey);
    }
    const crossArea = areaKeys.size >= 2;
    if (!mixedSize && !crossArea) continue;
    const reason = mixedSize && crossArea
      ? "存在大小悬殊（small+large）且跨 area"
      : mixedSize ? "存在大小悬殊（small+large）" : "跨 area";
    const listed = group.slice(0, 8).map(entry => {
      const size = requirementSizeOf(entry);
      const area = typeof entry.area === "string" ? entry.area.trim() : "";
      return area ? `${entry.id}（${size}，area=${truncate(oneLine(area), 24)}）` : `${entry.id}（${size}）`;
    }).join("、");
    const more = group.length > 8 ? ` 等 ${group.length} 项` : "";
    batchNudges.push(`分批提醒：批次「${truncate(oneLine(batchName), 80)}」${reason}，不得混批；请将更小或独立模块的需求清空/拆出该 batch，先完成先发版关闭，不要被大任务拖住。冲突未关闭需求：${listed}${more}。`);
  }
  // 同仓并发防覆盖：只看 in_progress 且已登记非空 assignees 的条目；同一 area 最多一条精准告警。
  // R245：仅同一 batchKey（同批次拆分或双方均未设 batch）才计为并发覆盖冲突；明确跨批并行不误报。
  const overwriteNudges: string[] = [];
  {
    const groups = new Map<string, Array<{ item: RequirementItem; assignees: Set<string>; batchKey: string }>>();
    for (const entry of open) {
      if (entry.status !== "in_progress") continue;
      const areaKey = areaKeyOf(entry);
      if (!areaKey) continue;
      const assignees = new Set<string>();
      for (const raw of entry.assignees ?? []) {
        if (typeof raw !== "string") continue;
        const normalized = raw.trim().toLowerCase();
        if (normalized) assignees.add(normalized);
      }
      if (assignees.size === 0) continue;
      const batchKey = requirementBatchKey(entry.batch);
      const group = groups.get(areaKey);
      if (group) group.push({ item: entry, assignees, batchKey });
      else groups.set(areaKey, [{ item: entry, assignees, batchKey }]);
    }
    for (const [areaKey, group] of groups) {
      if (group.length < 2) continue;
      const conflictingIndexes = new Set<number>();
      for (let i = 0; i < group.length; i += 1) {
        for (let j = i + 1; j < group.length; j += 1) {
          // R245：明确分属不同 batch（含未分批旧项 vs 已标注新 batch 的下一批）属跨批并行，不算同批并发覆盖。
          if (group[i]!.batchKey !== group[j]!.batchKey) continue;
          const a = group[i]!.assignees;
          const b = group[j]!.assignees;
          let shared = false;
          for (const id of a) {
            if (b.has(id)) { shared = true; break; }
          }
          if (!shared) { conflictingIndexes.add(i); conflictingIndexes.add(j); }
        }
      }
      if (conflictingIndexes.size < 2) continue;
      const ids = group.filter((_, index) => conflictingIndexes.has(index)).map(entry => entry.item.id);
      overwriteNudges.push(`同仓并发提醒：area=${areaKey} 下多条 in_progress 需求分属不同子会话（${ids.join("、")}），存在功能覆盖风险；同仓小需求请优先合并同一子会话，确需并行请确认已用独立 worktree 与分支隔离。`);
    }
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
  // 高优先类别交替保留名额（顺序→分批→同仓并发防覆盖）；全部高优先耗尽后才轮到依赖解除、缺完成判据。
  const orderNudges = [...candidateOrderNudges, ...markedOrderNudges];
  const result: string[] = [];
  let orderIndex = 0;
  let batchIndex = 0;
  let overwriteIndex = 0;
  while (result.length < limit && (orderIndex < orderNudges.length || batchIndex < batchNudges.length || overwriteIndex < overwriteNudges.length)) {
    if (orderIndex < orderNudges.length) result.push(orderNudges[orderIndex++]!);
    if (result.length >= limit) break;
    if (batchIndex < batchNudges.length) result.push(batchNudges[batchIndex++]!);
    if (result.length >= limit) break;
    if (overwriteIndex < overwriteNudges.length) result.push(overwriteNudges[overwriteIndex++]!);
  }
  for (const nudge of [...releaseNudges, ...doneWhenNudges]) {
    if (result.length >= limit) break;
    result.push(nudge);
  }
  return result;
}

/** 折叠换行/连续空白为单个空格，保证索引每条单行。 */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 截断超长文本（标题等），避免索引本身膨胀。 */
function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 未闭索引中每条「待处理提醒：」行的硬上限（含前缀），防止长标题/大批次把每轮系统提示词撑爆。 */
export const OPEN_REQUIREMENTS_NUDGE_LINE_MAX_CHARS = 220;
const OPEN_REQUIREMENTS_NUDGE_PREFIX = "待处理提醒：";

/**
 * 未关闭需求精简索引（agent.open.before 注入与目标续跑共用；派单 169 R66 重排精简；派单 210 R79 透传提醒）：
 * 仅取未关闭条目，按唯一排序函数 sortRequirements 输出，为空返回 undefined；
 * 默认上限 12 条，每项严格单行：编号 | 标题 | 剩余工作量大小（未填按 medium）| 还差什么（remaining，旧数据未填写）
 * | 等谁（R233：静态按清晰优先级组合，不丢等待因素——生效中的 blockedBy 编号最先，其次 status=waiting 的“用户”，
 *   最后 wakeExempt=window_wait 的“窗口(<windowWaitReason>)”或“窗口”；都无时为“无”）。
 *   窗口等待状态只读条目自身字段静态回显，零扫描、零额外 RPC；umbrella 与普通条目绝不误显为窗口。
 * 不再输出冗长 doneWhen、latestNote、依据 evidence 与停滞轮数。整体包裹 <session-requirements-open>。
 * 末尾仅在 computeRequirementNudges(items) 非空时追加最多 3 条严格单行的「待处理提醒：」短行
 * （每条含前缀 ≤ OPEN_REQUIREMENTS_NUDGE_LINE_MAX_CHARS 字符）；无活跃提醒时零多余行，保持既有精简输出。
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
    const waitParts = [...blockers];
    if (item.status === "waiting") waitParts.push("用户");
    if (item.wakeExempt === "window_wait") {
      const reason = typeof item.windowWaitReason === "string" ? oneLine(item.windowWaitReason) : "";
      waitParts.push(reason.length > 0 ? `窗口(${reason})` : "窗口");
    }
    const waiting = waitParts.length > 0 ? waitParts.join("、") : "无";
    const remaining = item.remaining?.trim() ? truncate(oneLine(item.remaining), 120) : "未填写";
    const parts = [
      item.id,
      truncate(oneLine(stripRequirementEmphasis(item.title)), 60),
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
  for (const nudge of computeRequirementNudges(items)) {
    // truncate() 超长时保留 max 个字符再补一个省略号，因此正文预算需先留出 1 字符的省略号位。
    const contentBudget = OPEN_REQUIREMENTS_NUDGE_LINE_MAX_CHARS - OPEN_REQUIREMENTS_NUDGE_PREFIX.length;
    const content = truncate(oneLine(nudge), contentBudget - 1);
    lines.push(`${OPEN_REQUIREMENTS_NUDGE_PREFIX}${content}`);
  }
  return `<session-requirements-open>\n当前未关闭需求（共 ${open.length} 条，按剩余工作量顺序）：\n${lines.join("\n")}\n</session-requirements-open>`;
}
