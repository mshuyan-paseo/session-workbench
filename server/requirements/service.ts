import type {
  RequirementBlockedBy,
  RequirementBriefItem,
  RequirementControlInput,
  RequirementItem,
  RequirementLiveCoverage,
  RequirementLiveFacts,
  RequirementLiveRunningAssignee,
  RequirementSize,
  RequirementStatus,
  RequirementSummary,
  RequirementView,
  RequirementWakeExempt,
} from "../../shared/contracts.ts";
import {
  inspectRequirementWindowWaitReason,
  newRequirementSessionDoc,
  REQUIREMENT_ASSIGNEE_LIMIT,
  REQUIREMENT_ASSIGNEE_PATTERN,
  type RequirementSessionDoc,
} from "../../shared/contracts.ts";
import {
  evaluateRequirementDeferReason,
  isActiveChildStatus,
  isObservationComplete,
  parseDeferReason,
  type RequirementWakeChildFact,
  type RequirementWakeObservation,
} from "../../shared/requirement-wake.ts";
import { latestActiveChoiceCardRef, listActiveChoiceCardIds } from "../../shared/choices.ts";
import { QA_STAGED_METADATA_KEY, parseQaStagedDocStrict, type QaStagedDraft } from "../../shared/qa-contract.ts";
import {
  AUTO_UNBLOCK_NOTE_PREFIX,
  AUTO_UNBLOCK_PARTIAL_NOTE_PREFIX,
  computeRequirementNudges,
  HIDDEN_VIEW,
  isAdvanceableRequirement,
  isClosedRequirement,
  isMergedRequirement,
  isMultiRepoAreaValue,
  isOpenRequirement,
  nextRequirement,
  openRequirementIds,
  requirementBatchKey,
  requirementSizeOf,
  requirementSizeRank,
  requirementViewOf,
  sortRequirements,
  summarizeRequirements,
  toRequirementBriefItem,
  type RequirementNext,
} from "../../shared/requirements.ts";
import { RequirementStore } from "./store.ts";
import { SANITIZE_MAX_LENGTH } from "../../shared/sanitize.ts";
import { probeRequirementChildren, withAbortableIoTimeout } from "../goal/remote-probe.ts";
import type { GoalPaseoApi } from "../goal/engine.ts";

/** 单会话有效/历史总条数上限（含已取消）；编号永不复用，取消不删除。 */
export const MAX_ITEMS_PER_SESSION = 200;

const VALID_SIZES: ReadonlySet<string> = new Set(["small", "medium", "large"]);
const VALID_STATUSES: ReadonlySet<string> = new Set(["pending", "in_progress", "waiting", "done", "cancelled"]);
const VALID_WAKE_EXEMPT: ReadonlySet<string> = new Set(["umbrella", "window_wait"]);
const REMINDER_IDS_LIMIT = 8;
/** 派单169 追加一：area/batch 短文本上限。 */
export const MAX_AREA_LENGTH = 80;
export const MAX_BATCH_LENGTH = 80;
const SAME_AREA_LIMIT = 5;
/** R174：实时副行一次性探针的整体上限；超时降级为无已证实运行事实，绝不阻塞面板。 */
export const REQUIREMENT_LIVE_PROBE_TIMEOUT_MS = 5_000;
/** 本机子会话在实时副行里的展示名（远端使用 hosts 目录 label）。 */
export const REQUIREMENT_LIVE_LOCAL_HOST_LABEL = "本机";

export interface UpsertEntry {
  id?: string;
  title?: string;
  detail?: string;
  status?: RequirementStatus;
  changeNote?: string;
  /**
   * 完成判据（派单 77 R24）：一句话写明实测达成什么即标 done。
   * 清空语义（与单测约定一致）：传 "" 或纯空白 → 删除该字段；未传（undefined）→ 保留原值；
   * 非空 → trim 后覆写。
   */
  doneWhen?: string;
  /** 派单 169（R66）：剩余工作量 small/medium/large（未传保留；新增可省略，排序按 medium）。 */
  size?: RequirementSize;
  /** 派单 169（R66）：还差什么（一句话 ≤120 字）；传空串/纯空白清除，未传保留。 */
  remaining?: string;
  /** 派单 169（R66）：在等的需求及代码依据；[] 清空，未传保留（被等需求关闭时程序自动移除对应项）。 */
  blockedBy?: RequirementBlockedBy[];
  /** 派单 169（R66）：只在用户明确要求优先时置 true，必须带 userPriorityReason；false 取消优先并清除理由。 */
  userPriority?: boolean;
  /** 派单 169（R66）：用户要求优先的原话要点（≤300 字）。 */
  userPriorityReason?: string;
  /** 派单 169 追加一：所属插件/模块（短文本 ≤80，比较忽略大小写与首尾空格）；空串/纯空白清除。 */
  area?: string;
  /** 派单 169 追加一：批次名（短文本 ≤80，同批表示同一次发版）；空串/纯空白清除。绝不参与剩余工作量排序。 */
  batch?: string;
  /**
   * 派单 169 追加一：把本条并入目标编号（被并入项原文/判据/历史由程序保留，存储层 status 写 cancelled）。
   * 仅清空操作（""/纯空白/null）用于拆回：恢复并入前原状态并保留原内容；其余读写见服务校验。
   */
  mergedInto?: string | null;
  /**
   * 派单 240-B（R91）：把运行中的子会话登记到本条需求（完整 UUID 数组，去重后上限 10）。
   * 整体覆写：未传保留原值，[] 或去重后为空清空字段；登记到未关闭需求的会话在守卫判定中忽略其旧标签。
   */
  assignees?: string[];
  /**
   * R112：waiting 可选精准绑定的活跃待确认卡片编号。新设 waiting 或已在 waiting 时改绑均须是当前活跃卡；
   * 未传时保留既有绑定（若原本不在 waiting 则为未绑定）；离开 waiting 时程序自动清除。
   */
  waitingCardId?: string;
  /**
   * R152：显式免催派豁免。传 "umbrella"|"window_wait" 设置；传 null 清除；
   * 未传保留原值（新增缺省未豁免）。旧存储数据缺省视为未豁免。
   */
  wakeExempt?: RequirementWakeExempt | null;
  /**
   * R189：wakeExempt=window_wait 时的可选短原因。R233 起去首尾空白后最多 12 个用户可见字符、禁止换行；
   * 超长/换行整批拒绝零落盘。仅在最终 wakeExempt 为 window_wait 且原因非空时有效；
   * 传空串/纯空白/null 清除原因；清除或改写豁免时自动连带清除原因；未传保留原值。
   */
  windowWaitReason?: string | null;
}

/**
 * 同 area 提示条目（派单169 追加一；R204 补齐状态与归属）：编号、标题、状态、大小、还差什么、batch（无则 null）；
 * assignees 与精简条目契约一致——仅登记非空时输出脱敏副本，未登记不输出该键；最多 5 条。
 */
export interface RequirementAreaPeer {
  id: string;
  title: string;
  status: RequirementStatus;
  assignees?: string[];
  size: RequirementSize;
  remaining: string;
  batch: string | null;
}

/** r2-1：工具在写事务前按需探查到的后代事实；顺序硬约束与需求守卫共用同一份 observation 语义。 */
export interface UpsertGuardObservation {
  children: readonly RequirementWakeChildFact[];
  observation: RequirementWakeObservation;
}

export interface RequirementListResult {
  ok: true;
  summary: RequirementSummary;
  /** 未关闭编号，按新执行顺序（sortRequirements 唯一实现）。 */
  openIds: string[];
  /** 下一个该关闭：排序第一的已开始项；没有则第一可推进项；没有可推进项为 null。 */
  next: RequirementNext | null;
  /** 默认精简（RequirementBriefItem[]，不含 detail）；includeDetail:true 时为完整条目。 */
  items: Array<RequirementBriefItem | RequirementItem>;
  /** 确定性提醒（最多 3 条）：顺序提醒、分批提醒、依赖已解除可以开工、doneWhen 缺失；无提醒为空数组。 */
  nudges: string[];
}

/** R134 SW-H1：同一份 metadata 快照同时派生的 open/all 需求读面（一次读取，两个口径）。 */
export interface RequirementItemsSnapshot {
  openItems: RequirementItem[];
  allItems: RequirementItem[];
  metadata: Readonly<Record<string, unknown>> | null;
}

export interface RequirementUpsertResult extends RequirementListResult {
  createdIds: string[];
  /** 本次事务实际被写入的既有条目：显式更新 + 因被等需求关闭而自动解除依赖的等待者。 */
  updatedIds: string[];
  /**
   * 派单169 追加一：仅当本批新增需求或首次填写 area 且存在同 area（忽略大小写/首尾空格）未完成需求时返回，
   * 最多 5 条；没有同类时整个字段不出现，也不产生额外 nudges。
   */
  sameArea?: RequirementAreaPeer[];
}

export type ListStatusFilter = "all" | "open" | RequirementStatus;

type ClosedStatus = "done" | "cancelled";

interface RemovedDependency {
  id: string;
  status: ClosedStatus;
}

const CLOSED_STATUS_LABEL: Record<ClosedStatus, string> = { done: "已完成", cancelled: "已取消" };

function statusLabel(status: RequirementStatus): string {
  if (status === "done") return "已完成";
  if (status === "cancelled") return "已取消";
  if (status === "waiting") return "待确认";
  if (status === "in_progress") return "进行中";
  return "待办";
}

function validationFailure(doc: RequirementSessionDoc, errors: readonly string[]): Error {
  const validIds = doc.items.map(item => item.id);
  return new Error(`需求批量校验失败，整批未写入：${errors.join("；")}。当前有效编号：${validIds.length ? validIds.join(", ") : "（无）"}`);
}

/** 深拷贝一条需求（保留未知字段；blockedBy 逐项复制，避免校验/自动解除时改到入参或旧文档）。 */
function cloneItem(item: RequirementItem): RequirementItem {
  const copy: RequirementItem = { ...item };
  if (item.blockedBy !== undefined) copy.blockedBy = item.blockedBy.map(entry => ({ ...entry }));
  if (item.assignees !== undefined) copy.assignees = [...item.assignees];
  return copy;
}

/** 显式传入的 blockedBy：trim、去重（同 id 只保留首项）。证据必填/长度已由校验阶段拒绝。 */
function normalizeBlockedByInput(entries: readonly RequirementBlockedBy[]): RequirementBlockedBy[] {
  const seen = new Set<string>();
  const normalized: RequirementBlockedBy[] = [];
  for (const entry of entries) {
    const id = entry.id.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    normalized.push({ id, evidence: entry.evidence.trim() });
  }
  return normalized;
}

/** R91：显式 assignees 规范化——trim、完整 UUID 校验后转小写，按首次出现顺序去重（校验阶段已拒绝非法项与超限）。 */
function normalizeAssigneesInput(entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of entries) {
    const id = raw.trim().toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    normalized.push(id);
  }
  return normalized;
}

/** area/batch 规范化存储：trim；空串返回 undefined（清除字段）。比较 area 时再忽略大小写。 */
function normalizedShortText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** area 比较键：忽略大小写和首尾空格（存储已 trim，这里仍防御旧数据）。 */
export function requirementAreaKey(value: string | undefined | null): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/* ----------------------- R204 防覆盖：单仓 area 校验紧凑错误 ----------------------- */

const AREA_SINGLE_REPO_HEAD = "area 校验失败，整批未写入：";
const AREA_SINGLE_REPO_GUIDANCE = "1 条需求只归属单个代码仓/可写边界，严禁跨仓拼写 area，请按仓库拆为独立单仓需求以防双会话写覆盖。";
const REQUIREMENT_ERROR_TEXT_LIMIT_R204 = 200;

/** 前端/模型均可见的紧凑拒单：不回显原始 area 值，动态标签折叠后保证 ≤200。 */
function multiRepoAreaFailure(label: string, existingId?: string): Error {
  const who = existingId !== undefined ? existingId : label;
  let message = `${AREA_SINGLE_REPO_HEAD}${who}：${AREA_SINGLE_REPO_GUIDANCE}`;
  if (message.length > REQUIREMENT_ERROR_TEXT_LIMIT_R204) message = `${AREA_SINGLE_REPO_HEAD}${AREA_SINGLE_REPO_GUIDANCE}`;
  if (message.length > REQUIREMENT_ERROR_TEXT_LIMIT_R204) message = message.slice(0, REQUIREMENT_ERROR_TEXT_LIMIT_R204);
  return new Error(message);
}

const MERGE_CROSS_AREA_HEAD = "合并校验失败，整批未写入：";
const MERGE_CROSS_AREA_GUIDANCE = "分属不同仓库/模块，严禁跨仓合并以防双会话写覆盖；请各自保留或并入同 area 需求。";

function crossAreaMergeFailure(sourceId: string, targetId: string): Error {
  let message = `${MERGE_CROSS_AREA_HEAD}${sourceId} 与 ${targetId} ${MERGE_CROSS_AREA_GUIDANCE}`;
  if (message.length > REQUIREMENT_ERROR_TEXT_LIMIT_R204) message = `${MERGE_CROSS_AREA_HEAD}两项${MERGE_CROSS_AREA_GUIDANCE}`;
  if (message.length > REQUIREMENT_ERROR_TEXT_LIMIT_R204) message = message.slice(0, REQUIREMENT_ERROR_TEXT_LIMIT_R204);
  return new Error(message);
}

/** 被并入项除 id/mergedInto 外一律不可在 upsert 中携带的字段（保留原文与历史）。 */
const MERGED_LOCKED_FIELDS = [
  "title", "detail", "status", "changeNote", "doneWhen", "size", "remaining", "blockedBy",
  "userPriority", "userPriorityReason", "area", "batch", "assignees", "waitingCardId", "wakeExempt",
  "windowWaitReason",
] as const;

function hasOtherFieldsBesidesMerge(entry: UpsertEntry, allowUnmergeOverrides = false): boolean {
  return MERGED_LOCKED_FIELDS.some(field =>
    entry[field] !== undefined && !(allowUnmergeOverrides && (field === "status" || field === "waitingCardId")));
}

/** 依赖改指/移除的 latestNote 历史记录（派单169 追加一）。 */
function buildMergeRedirectNote(input: {
  redirected: ReadonlyArray<{ from: string; to: string }>;
  removedSelf: readonly string[];
}): string {
  const parts: string[] = [];
  if (input.redirected.length > 0) {
    const detail = [...new Set(input.redirected.map(entry => `${entry.from}已并入${entry.to}，等待改指${entry.to}`))].join("；");
    parts.push(`依赖改指：${detail}。`);
  }
  if (input.removedSelf.length > 0) {
    parts.push(`依赖移除：等待的${[...new Set(input.removedSelf)].join("、")}已并入自身，对应 blockedBy 自动移除。`);
  }
  return limitedNote(parts.join(""));
}

function compactIds(ids: readonly string[]): string {
  if (ids.length <= REMINDER_IDS_LIMIT) return ids.join("、");
  return `${ids.slice(0, REMINDER_IDS_LIMIT).join("、")} 等 ${ids.length} 项`;
}

function limitedNote(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * 自动解除依赖时写入 latestNote（需求账本历史）的一条记录。
 * 全部解除且等待者仍可推进（pending/in_progress）时以 AUTO_UNBLOCK_NOTE_PREFIX 开头并写明“现在可以开工”，
 * 供 requirement_list 持续提醒；部分解除用 PARTIAL 前缀并列出仍等待的编号。
 */
function buildAutoUnblockNote(input: {
  waiterStatus: RequirementStatus;
  removed: readonly RemovedDependency[];
  remainingIds: readonly string[];
}): string {
  const removedText = input.removed.length <= REMINDER_IDS_LIMIT
    ? input.removed.map(entry => `${entry.id}（${CLOSED_STATUS_LABEL[entry.status]}）`).join("、")
    : `${input.removed.slice(0, REMINDER_IDS_LIMIT).map(entry => `${entry.id}（${CLOSED_STATUS_LABEL[entry.status]}）`).join("、")} 等 ${input.removed.length} 项`;
  const fully = input.remainingIds.length === 0;
  if (!fully) {
    return limitedNote(`${AUTO_UNBLOCK_PARTIAL_NOTE_PREFIX}${removedText}已关闭，已自动移除对应 blockedBy，仍等待 ${compactIds(input.remainingIds)}。`);
  }
  const canStart = input.waiterStatus === "pending" || input.waiterStatus === "in_progress";
  return limitedNote(`${AUTO_UNBLOCK_NOTE_PREFIX}${removedText}已关闭，已自动移除 blockedBy。${canStart ? "现在可以开工。" : ""}`);
}

/**
 * 同一批次既显式写了 changeNote 又触发自动解除/改指：自动注记在前，保留「本次说明：…」（总长 ≤300）。
 * r2-2：显式说明本身含可解析的「暂不开工：」原因（直接开头或已是此前拼装的结果）时，原因/UUID 是顺序硬约束的
 * 有效凭据，必须优先完整保全：先尝试完整自动前缀+「 本次说明：<原因>」，放不下则压缩/丢弃自动前缀，绝不裁掉原因尾部。
 */
function combineAutoNote(autoNote: string, explicitNote: string | undefined): string {
  if (explicitNote === undefined || explicitNote.trim() === "") return limitedNote(autoNote);
  const separator = " 本次说明：";
  if (parseDeferReason(explicitNote) !== null) {
    const explicit = explicitNote.trim();
    const markerTail = `本次说明：${explicit}`;
    if (markerTail.length <= 300) {
      const withSeparator = ` ${markerTail}`;
      const budget = 300 - withSeparator.length;
      if (budget <= 0) return markerTail;
      if (autoNote.length <= budget) return `${autoNote}${withSeparator}`;
      if (budget === 1) return markerTail;
      return `${autoNote.slice(0, budget - 2)}…${withSeparator}`;
    }
    // 已是接近上限的拼装说明：保持原说明（其内仍含可解析的「本次说明：暂不开工：…」），不再叠加新自动前缀。
    return limitedNote(explicit);
  }
  const room = 300 - autoNote.length - separator.length;
  if (room <= 0) return limitedNote(autoNote);
  if (explicitNote.length <= room) return `${autoNote}${separator}${explicitNote}`;
  if (room <= 1) return limitedNote(autoNote);
  return `${autoNote}${separator}${explicitNote.slice(0, room - 1)}…`;
}

/**
 * 会话级需求服务：官方 agent.metadata 串行事务。
 *
 * v0.3.1+（dev）：持久化迁至代理 metadata 后，客户端经官方 useAgent 原生响应式读取，
 * 写入成功由宿主原生广播全端 —— 服务端不再维护订阅表/推送队列/冷启动桥接/归档恢复同步层。
 * 需求数据经 requirement_upsert 工具写入；界面与 RPC 除「清理已结束需求」(clear_closed)
 * 与未完成条目的手动关单 (set_status: done/cancelled) 外一律只读。
 *
 * 事务纪律不变：单写者串行队列 + 每次写入前新鲜读（setMetadata 无 CAS，严防并发覆写）；
 * 整批校验一次写入，任一条非法整批拒绝；损坏 fail-closed 明确报错。
 * 数据随代理存亡：代理被删除时其需求数据一并消失（修复旧文件账本永不清理已删除会话的泄漏），
 * 不再有 30 天保留期定时器。
 *
 * 派单 169（R66）：新增剩余工作量/依赖/用户指定优先字段与校验；被等需求 done/cancelled 后
 * 自动从等待者移除对应 blockedBy 并在 latestNote 记一条历史，不擅自改等待者 status；
 * upsert 只回本次实际改动条目 + summary/openIds/next/必要提醒（≤3）。
 */

// ---------------------------------------------------------------------------
// 派单 240-B（R92.1 / R92.2）：requirement_upsert 硬约束（整批拒绝、零落盘）
// ---------------------------------------------------------------------------

interface OrderRuleViolation {
  targetId: string;
  targetTitle: string;
  /** 本次调用后仍更小、可推进、pending 且没有有效「暂不开工：原因」的编号（按现有排序）。 */
  smaller: RequirementItem[];
  /** 是否含已确认失效的原因（引用会话已结束/完整覆盖下缺失）：用于拒单说明。 */
  expiredReason?: boolean;
}

type BatchConflictType = "mixed_size" | "cross_area";

interface BatchRuleViolation {
  batchName: string;
  types: BatchConflictType[];
  members: RequirementItem[];
}

/**
 * R112 层1 / r2 F1：waiting 卡片硬约束违规。
 * - no_active：本次新设 waiting，但同快照当前会话没有任何活跃待确认卡；
 * - invalid_binding：显式/继承绑定不在同快照活跃集合（未发出/已提交/已撤回/已过期/发送失败/归档）；
 * - misplaced：非 waiting 条目携带 waitingCardId。
 * 注意：invalid_binding 故意不携带任何卡片原始值，错误正文绝不拼接原始或预截断 waitingCardId
 * （预截断会破坏 secret/ JSON / URL 凭据识别并回显秘密片段；短凭据脱敏膨胀还会挤掉尾段指引）。
 */
type WaitingCardViolationKind = "no_active" | "invalid_binding" | "misplaced";
interface WaitingCardViolation { id: string; kind: WaitingCardViolationKind; }

const WAITING_CARD_ERROR_HEAD = "待确认卡片校验失败（请用 request_user_choices 发卡），整批未写入：";
const WAITING_CARD_ERROR_TAIL = "①先发待确认卡再标 waiting；②纯外部自动等待保持 in_progress 并在 remaining 写明进度，不要标 waiting。";
const WAITING_CARD_ERROR_INVALID_HINT = "绑定失效可补发卡后显式传 waitingCardId 或改 in_progress/pending。";
const WAITING_CARD_ERROR_MAX_ITEMS = 5;

function waitingCardViolationLabel(kind: WaitingCardViolationKind): string {
  if (kind === "no_active") return "无活跃待确认卡片";
  if (kind === "invalid_binding") return "绑定卡已失效";
  return "非 waiting 不能传 waitingCardId";
}

/**
 * R112 r2：错误只输出受影响需求编号 + 固定违规标签；长列表折叠为前 k 项 + 等N项。
 * 固定前缀/尾段逐字锁死，动态 k 保证整条消息（含真实 sanitizeText 后）≤200 且无省略号截断。
 */
function waitingCardFailure(violations: readonly WaitingCardViolation[]): Error {
  const hasInvalidBinding = violations.some(violation => violation.kind === "invalid_binding");
  let includeInvalidHint = hasInvalidBinding;
  let limit = Math.min(violations.length, WAITING_CARD_ERROR_MAX_ITEMS);
  for (;;) {
    const shown = violations.slice(0, limit).map(violation => `${violation.id} ${waitingCardViolationLabel(violation.kind)}`).join("、");
    const body = limit < violations.length ? `${shown}等${violations.length - limit}项` : shown;
    const hint = includeInvalidHint ? WAITING_CARD_ERROR_INVALID_HINT : "";
    const message = `${WAITING_CARD_ERROR_HEAD}${body}。${hint}${WAITING_CARD_ERROR_TAIL}`;
    if (message.length <= SANITIZE_MAX_LENGTH) return new Error(message);
    if (limit > 1) { limit -= 1; continue; }
    if (includeInvalidHint) { includeInvalidHint = false; continue; }
    return new Error(`${WAITING_CARD_ERROR_HEAD}共${violations.length}项。${WAITING_CARD_ERROR_TAIL}`);
  }
}

/** 与 computeRequirementNudges 的分批口径一致：同一非空 batch 的未关闭需求，size 极差 ≥2 或含 ≥2 个非空 area。 */
function batchConflictOf(group: readonly RequirementItem[]): { mixedSize: boolean; crossArea: boolean } {
  if (group.length < 2) return { mixedSize: false, crossArea: false };
  const ranks = group.map(requirementSizeRank);
  const mixedSize = Math.max(...ranks) - Math.min(...ranks) >= 2;
  const areaKeys = new Set<string>();
  for (const entry of group) {
    const areaKey = requirementAreaKey(entry.area);
    if (areaKey) areaKeys.add(areaKey);
  }
  return { mixedSize, crossArea: areaKeys.size >= 2 };
}

/** R245-r2 F3：按唯一 requirementBatchKey 归组；保留首次出现的原始 batchName 供展示，大小写/首尾空白变体同属一批。 */
function openBatchGroups(items: readonly RequirementItem[]): Map<string, { batchName: string; items: RequirementItem[] }> {
  const groups = new Map<string, { batchName: string; items: RequirementItem[] }>();
  for (const item of items) {
    if (!isOpenRequirement(item)) continue;
    const batchName = typeof item.batch === "string" ? item.batch.trim() : "";
    const batchKey = requirementBatchKey(item.batch);
    if (!batchKey) continue;
    const group = groups.get(batchKey);
    if (group) group.items.push(item);
    else groups.set(batchKey, { batchName, items: [item] });
  }
  return groups;
}

/**
 * R92.1：本次调用从其他状态改为 in_progress 的目标，按本次调用后的结果检查更小、可推进的 pending 需求；
 * 目标 userPriority:true 放行；更小 pending 已有有效「暂不开工：原因」放行。大小与可推进判断复用 shared/requirements.ts。
 */
function collectOrderRuleViolations(
  items: readonly RequirementItem[],
  finalById: ReadonlyMap<string, RequirementItem>,
  newlyMarkedInProgressIds: ReadonlySet<string>,
  deferReasonProbe?: { children: readonly RequirementWakeChildFact[]; observation: RequirementWakeObservation },
): OrderRuleViolation[] {
  // r2-1：与需求守卫共用 evaluateRequirementDeferReason 唯一权威。无实时探查上下文时按覆盖不完整+零子会话处理：
  // 无 UUID 引用的原因仍 valid；带 UUID 引用但未被观测为结束按 unresolved（不误判失效）。
  const children = deferReasonProbe?.children ?? [];
  const coverageComplete = isObservationComplete(deferReasonProbe?.observation);
  const violations: OrderRuleViolation[] = [];
  for (const targetId of newlyMarkedInProgressIds) {
    const target = finalById.get(targetId);
    if (!target || target.status !== "in_progress" || isMergedRequirement(target)) continue;
    if (target.userPriority === true) continue;
    const smaller = items.filter(candidate =>
      candidate.id !== target.id
      && candidate.status === "pending"
      && isAdvanceableRequirement(candidate, finalById)
      && requirementSizeRank(candidate) < requirementSizeRank(target));
    let expiredReason = false;
    const unresolved = smaller.filter(candidate => {
      const evaluation = evaluateRequirementDeferReason(candidate.latestNote, children, coverageComplete);
      if (evaluation.state === "valid" || evaluation.state === "unresolved") return false;
      if (evaluation.state === "expired") expiredReason = true;
      return true;
    });
    if (unresolved.length === 0) continue;
    violations.push({ targetId: target.id, targetTitle: target.title, smaller: sortRequirements(unresolved), ...(expiredReason ? { expiredReason: true } : {}) });
  }
  return violations.sort((a, b) => (a.targetId < b.targetId ? -1 : a.targetId > b.targetId ? 1 : 0));
}

/**
 * r3-3（TOCTOU 根治）：在写事务内、基于最终条目实时判断是否需要后代会话观察。
 * 只要存在本次新开工的非优先目标、且最终有更小可推进 pending 带含 UUID 引用的暂不开工原因，就必须用新鲜 observation；
 * 绝不因锁外预检时该条目尚不存在而缺少 observation 后按 unresolved 放行。
 */
function orderRuleNeedsLiveProbe(
  items: readonly RequirementItem[],
  finalById: ReadonlyMap<string, RequirementItem>,
  newlyMarkedInProgressIds: ReadonlySet<string>,
): boolean {
  for (const targetId of newlyMarkedInProgressIds) {
    const target = finalById.get(targetId);
    if (!target || target.status !== "in_progress" || isMergedRequirement(target) || target.userPriority === true) continue;
    for (const candidate of items) {
      if (candidate.id === target.id || candidate.status !== "pending" || !isAdvanceableRequirement(candidate, finalById)) continue;
      if (requirementSizeRank(candidate) >= requirementSizeRank(target)) continue;
      const parsed = parseDeferReason(candidate.latestNote);
      if (parsed !== null && parsed.sessionIds.length > 0) return true;
    }
  }
  return false;
}

/**
 * r2-3/4（R92.2 返工）：在整批最终结果上对每个未关闭批次分别比较 before/after 的 mixedSize 与 crossArea 两个维度。
 * - 任一维度调用前没有、调用后新出现 → 记对应违规，整批拒绝（不看是否显式写 batch/area、不看反事实）；
 * - 因此 size 变大/改小、重开 done/cancelled、拆回 mergedInto、显式改批/改 area 等任何途径新形成的混批都被拦截；
 * - 调用前已存在的维度只豁免该维度自身（保留既有分批提醒），绝不豁免另一新维度；两维均既有才都豁免。
 */
function collectBatchRuleViolations(
  originalItems: readonly RequirementItem[],
  finalItems: readonly RequirementItem[],
): BatchRuleViolation[] {
  const beforeGroups = openBatchGroups(originalItems);
  const finalGroups = openBatchGroups(finalItems);
  const violations: BatchRuleViolation[] = [];
  for (const [batchKey, { batchName, items: group }] of finalGroups) {
    const after = batchConflictOf(group);
    if (!after.mixedSize && !after.crossArea) continue;
    const before = batchConflictOf(beforeGroups.get(batchKey)?.items ?? []);
    const types: BatchConflictType[] = [];
    if (after.mixedSize && !before.mixedSize) types.push("mixed_size");
    if (after.crossArea && !before.crossArea) types.push("cross_area");
    if (types.length === 0) continue;
    violations.push({ batchName, types, members: sortRequirements(group) });
  }
  return violations.sort((a, b) => (a.batchName < b.batchName ? -1 : a.batchName > b.batchName ? 1 : 0));
}

function foldErrorIdsFormatted(ids: readonly string[], keep: number, threshold: number, formatId: (id: string) => string): string {
  const unique = [...new Set(ids)];
  return unique.length <= threshold
    ? unique.map(formatId).join("、")
    : `${unique.slice(0, keep).map(formatId).join("、")}等${unique.length}项`;
}

function foldErrorIds(ids: readonly string[], keep: number, threshold: number): string {
  return foldErrorIdsFormatted(ids, keep, threshold, id => id);
}

/**
 * R117 S-02：32 字符合法长编号在 200 字预算内的稳定短显示（保留可区分首段与尾段；未超长原样返回）。
 * 仅用于已预留完整改法①②③后的动态折叠兜底，不改变正常短编号（R1..）输出。
 */
function shortErrorId(id: string, maxLen: number): string {
  if (id.length <= maxLen) return id;
  if (maxLen <= 5) return `${id.slice(0, Math.max(1, maxLen - 1))}…`;
  const head = Math.max(1, maxLen - 5);
  return `${id.slice(0, head)}…${id.slice(-4)}`;
}

/**
 * r2-5 硬约束拒单专用紧凑格式化：工具出口还会经 sanitizeText 限长 200，原始错误必须自带预算、绝不依赖截断保尾巴。
 * - 固定前缀「整批未写入：」，不拼需求标题；涉事目标/小项/成员编号超过少量时折叠为前几个+等N项；
 * - 长批次名安全截断；顺序违规含已失效原因时写明引用会话已结束；
 * - 单规则/双规则都保留完整三种可执行改法；双规则按长度分级折叠，确保极限输入原始长度仍 ≤200。
 */
/** r3-1：所有硬约束拒单文本共用同一整段预算（与 sanitizeText 的 200 字一致），绝不靠截断保尾巴。 */
const REQUIREMENT_ERROR_TEXT_LIMIT = 200;
const REQUIREMENT_BATCH_FIX_TAIL = "。改法：①把冲突项移出batch（batch:\"\"）或改批次；②统一该批size与area不混批；③违规改动撤回后分次提交。";
const REQUIREMENT_BATCH_REASON_COMPACT = (violation: BatchRuleViolation): string => [
  violation.types.includes("mixed_size") ? "small+large" : "",
  violation.types.includes("cross_area") ? "跨 area" : "",
].filter(Boolean).join("+");
/** R117 S-02：超长编号兜底使用的固定尾部——先预留完整三改法，正文只做受控折叠/短显示。 */
const REQUIREMENT_ORDER_FIX_TAIL_COMPACT = "改法：①同批将小项改in_progress；②changeNote写「暂不开工：原因」；③目标设userPriority:true+userPriorityReason。";
const REQUIREMENT_DUAL_FIX_TAIL_COMPACT = "。改法：①小项同批开工/写暂不开工原因或目标设userPriority:true；②移出batch（batch:\"\"）或统一size/area；③撤回后分次提交。";
const REQUIREMENT_EXPIRED_SHORT_TEXT = "（会话已结束）";
const REQUIREMENT_ERROR_ID_BUDGETS = [32, 30, 28, 26, 24, 22, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6] as const;

/**
 * 违规批摘要（纯分批与双规则共用）：最多展示前 k 批，每批只保留截短批名 + 冲突维度 + 首批成员编号（超过少量折叠等N项），
 * 被折叠的剩余违规批追加 `等N批`（N 为总违规批数）；绝不丢光首个批名/成员标识。
 */
function compactBatchViolationsSummary(
  violations: readonly BatchRuleViolation[],
  options: { count: number; nameMax: number; memberKeep: number; memberFold: number; withReason?: boolean; formatId?: (id: string) => string },
): string {
  const shown = violations.slice(0, Math.min(options.count, violations.length)).map(violation => {
    const reason = options.withReason === false ? "" : `${REQUIREMENT_BATCH_REASON_COMPACT(violation)}混批`;
    const memberText = foldErrorIdsFormatted(violation.members.map(item => item.id), options.memberKeep, options.memberFold, options.formatId ?? (id => id));
    // 至少保留 3 个字面字符再截断，避免共享前缀（如「批…」）时首批关键标识被压成无区分度省略号。
    return `「${truncateForError(violation.batchName, Math.max(4, options.nameMax))}」${reason}（${memberText}）`;
  }).join("；");
  return options.count < violations.length ? `${shown}等${violations.length}批` : shown;
}

/** r2-5/r3-1 硬约束拒单专用紧凑格式化：整段 ≤200；尾部三种改法完整度优先于一切细节。 */
function hardRuleFailure(orderViolations: readonly OrderRuleViolation[], batchViolations: readonly BatchRuleViolation[]): Error {
  const prefix = "整批未写入：";
  const smallerIds = [...new Set(orderViolations.flatMap(violation => violation.smaller.map(item => item.id)))];
  const targetIds = orderViolations.map(violation => violation.targetId);
  const expired = orderViolations.some(violation => violation.expiredReason === true);
  const expiredText = expired ? "（引用会话已结束）" : "";
  if (batchViolations.length === 0 && orderViolations.length > 0) {
    for (const level of [{ keep: 2, fold: 2 }, { keep: 1, fold: 2 }, { keep: 1, fold: 1 }]) {
      const targets = foldErrorIds(targetIds, level.keep, level.fold);
      const smaller = foldErrorIds(smallerIds, level.keep, level.fold);
      const candidate = `${prefix}开工顺序：${targets}改in_progress，但更小可推进pending ${smaller}无有效暂不开工原因${expiredText}。`
        + `改法：①同批把${smaller}一并改为 in_progress；②同批在${smaller}的changeNote写「暂不开工：原因」；`
        + `③${targets}确属用户要求优先时设userPriority:true+userPriorityReason。`;
      if (candidate.length <= REQUIREMENT_ERROR_TEXT_LIMIT) return new Error(candidate);
    }
    // R117 S-02：先为固定三改法预留不可裁剪空间，再按剩余预算动态折叠/短显示超长编号（含多条目标/小项与过期原因）。
    const orderTails = [REQUIREMENT_ORDER_FIX_TAIL_COMPACT];
    const expiredVariants = expired ? [expiredText, REQUIREMENT_EXPIRED_SHORT_TEXT] : [""];
    // 先积极折叠数量（保留首个目标/小项并标明等N项），再逐步缩短仍超长的单个编号，尽量多保留可辨识前缀。
    for (const level of [{ keep: 1, fold: 1 }, { keep: 1, fold: 2 }, { keep: 2, fold: 2 }]) {
      for (const maxIdLen of REQUIREMENT_ERROR_ID_BUDGETS) {
        const formatId = (id: string) => shortErrorId(id, maxIdLen);
        const targets = foldErrorIdsFormatted(targetIds, level.keep, level.fold, formatId);
        const smaller = foldErrorIdsFormatted(smallerIds, level.keep, level.fold, formatId);
        for (const expiredVariant of expiredVariants) {
          const bodies = [
            `开工顺序：${targets}改in_progress，更小可推进pending ${smaller}无有效暂不开工原因${expiredVariant}。`,
            `开工顺序：${targets}改in_progress，更小pending ${smaller}无暂不开工原因${expiredVariant}。`,
          ];
          for (const body of bodies) {
            for (const tail of orderTails) {
              const candidate = `${prefix}${body}${tail}`;
              if (candidate.length <= REQUIREMENT_ERROR_TEXT_LIMIT) return new Error(candidate);
            }
          }
        }
      }
    }
    // 理论上预算降到 6 字符/编号前必已命中；仍保留同型最小兜底保证任何合法输入都不超 200。
    const smallestTarget = shortErrorId(targetIds[0] ?? "?", 6);
    const smallestPending = shortErrorId(smallerIds[0] ?? "?", 6);
    return new Error(`${prefix}开工顺序：${smallestTarget}改in_progress，更小pending ${smallestPending}无暂不开工${expired ? REQUIREMENT_EXPIRED_SHORT_TEXT : ""}${REQUIREMENT_ORDER_FIX_TAIL_COMPACT}`);
  }
  if (orderViolations.length === 0) {
    // 单批详细版保留编号/大小/area 诊断（既有旧批提醒门禁）；超预算即进入共用分批摘要预算器。
    if (batchViolations.length === 1) {
      const violation = batchViolations[0]!;
      const reason = [
        violation.types.includes("mixed_size") ? "大小悬殊（small+large）" : "",
        violation.types.includes("cross_area") ? "跨 area" : "",
      ].filter(Boolean).join("+");
      const shown = violation.members.length <= 3 ? violation.members : violation.members.slice(0, 2);
      const tail = violation.members.length > shown.length ? `等${violation.members.length}项` : "";
      const members = shown.map(item => {
        const size = requirementSizeOf(item);
        const area = typeof item.area === "string" && item.area.trim() ? ` ${truncateForError(item.area.trim(), 12)}` : "";
        return `${item.id}(${size}${area})`;
      }).join("、") + tail;
      const detailed = `${prefix}分批：本次改动使批次「${truncateForError(violation.batchName, 11)}」新形成${reason}混批（${members}）${REQUIREMENT_BATCH_FIX_TAIL}`;
      if (detailed.length <= REQUIREMENT_ERROR_TEXT_LIMIT) return new Error(detailed);
    }
    const levels = [
      { nameMax: 8, memberKeep: 2, memberFold: 2, withReason: true },
      { nameMax: 6, memberKeep: 2, memberFold: 2, withReason: true },
      { nameMax: 4, memberKeep: 1, memberFold: 1, withReason: true },
      { nameMax: 2, memberKeep: 1, memberFold: 1, withReason: true },
      { nameMax: 2, memberKeep: 1, memberFold: 1, withReason: false },
    ];
    for (const level of levels) {
      // 优先展示尽可能多的前 k 批；剩余违规批折叠成等N批，尾部三改法固定不截断。
      for (let k = batchViolations.length; k >= 1; k -= 1) {
        const summary = compactBatchViolationsSummary(batchViolations, { count: k, ...level });
        const candidate = `${prefix}分批：${summary}${REQUIREMENT_BATCH_FIX_TAIL}`;
        if (candidate.length <= REQUIREMENT_ERROR_TEXT_LIMIT) return new Error(candidate);
      }
    }
    // 仅当编号超长到连首批首成员+完整改法都超预算时到达；R117 S-02：预留固定三改法后按预算短显示首成员编号，
    // 仍保留首批截短批名、可定位首成员与完整三改法（原始长度恒 ≤200）。
    const first = batchViolations[0]!;
    for (const maxIdLen of REQUIREMENT_ERROR_ID_BUDGETS) {
      const memberId = shortErrorId(first.members[0]?.id ?? "?", maxIdLen);
      const candidate = `${prefix}分批：「${truncateForError(first.batchName, 4)}」${REQUIREMENT_BATCH_REASON_COMPACT(first)}混批（${memberId}）等${batchViolations.length}批${REQUIREMENT_BATCH_FIX_TAIL}`;
      if (candidate.length <= REQUIREMENT_ERROR_TEXT_LIMIT) return new Error(candidate);
    }
    return new Error(`${prefix}分批：「${truncateForError(first.batchName, 4)}」混批（${shortErrorId(first.members[0]?.id ?? "?", 6)}）等${batchViolations.length}批${REQUIREMENT_BATCH_FIX_TAIL}`);
  }
  // 两条硬约束同时命中：与纯分批共用违规批摘要/预算；锁死三种完整改法，超预算先折叠目标/小项数量与批数 k、截短批名。
  const foldLevels = [{ keep: 2, fold: 2 }, { keep: 1, fold: 2 }, { keep: 1, fold: 1 }];
  const styles: Array<"normal" | "ultra" | "tight"> = ["normal", "ultra", "tight"];
  const compactFoldLevels = [{ keep: 1, fold: 1 }, { keep: 1, fold: 2 }, { keep: 2, fold: 2 }];
  for (const fold of foldLevels) {
    const targets = foldErrorIds(targetIds, fold.keep, fold.fold);
    const smaller = foldErrorIds(smallerIds, fold.keep, fold.fold);
    for (const style of styles) {
      const orderText = style === "normal"
        ? `开工顺序：${targets}改in_progress，更小可推进pending ${smaller}无暂不开工原因${expiredText}；分批：`
        : `开工顺序：${targets}改in_progress，更小pending ${smaller}无暂不开工${expiredText}；分批：`;
      const fixTail = style === "normal"
        ? `。改法：①${smaller}同批一并开工或写暂不开工原因，或${targets}设userPriority:true；②冲突项移出batch（batch:""）或统一size/area；③违规改动撤回后分次提交。`
        : style === "ultra"
          ? `。改法：①${smaller}同批开工或写暂不开工原因，或${targets}设userPriority:true；②冲突项移出batch（batch:""）或统一size/area；③违规改动撤回后分次提交。`
          : `。改法：①${smaller}同批开工/写暂不开工原因或${targets}设userPriority:true；②冲突项移出batch（batch:""）或统一size/area；③违规改动撤回后分次提交。`;
      for (const nameMax of [8, 6, 4, 2]) {
        for (let k = batchViolations.length; k >= 1; k -= 1) {
          const mixed = compactBatchViolationsSummary(batchViolations, {
            count: k, nameMax, memberKeep: fold.keep, memberFold: fold.fold, withReason: true,
          });
          const candidate = `${prefix}${orderText}${mixed}${fixTail}`;
          if (candidate.length <= REQUIREMENT_ERROR_TEXT_LIMIT) return new Error(candidate);
        }
      }
    }
  }
  // R117 S-02 极端超长编号兜底：先锁死固定尾部完整三改法（不再把长编号反复拼进改法），
  // 再按剩余预算动态折叠目标/小项/批次数量并短显示仍超长的编号，确保 raw 恒 ≤200 且核心定位可辨识。
  const expiredVariants = expired ? [expiredText, REQUIREMENT_EXPIRED_SHORT_TEXT] : [""];
  for (const fold of compactFoldLevels) {
    for (const maxIdLen of REQUIREMENT_ERROR_ID_BUDGETS) {
      const formatId = (id: string) => shortErrorId(id, maxIdLen);
      const targets = foldErrorIdsFormatted(targetIds, fold.keep, fold.fold, formatId);
      const smaller = foldErrorIdsFormatted(smallerIds, fold.keep, fold.fold, formatId);
      for (const expiredVariant of expiredVariants) {
        for (const style of ["normal", "tight"] as const) {
          const orderText = style === "normal"
            ? `开工顺序：${targets}改in_progress，更小可推进pending ${smaller}无暂不开工原因${expiredVariant}；分批：`
            : `开工顺序：${targets}改in_progress，更小pending ${smaller}无暂不开工${expiredVariant}；分批：`;
          for (const nameMax of [8, 6, 4]) {
            for (let k = batchViolations.length; k >= 1; k -= 1) {
              const mixed = compactBatchViolationsSummary(batchViolations, {
                count: k, nameMax, memberKeep: fold.keep, memberFold: fold.fold, withReason: true, formatId,
              });
              const candidate = `${prefix}${orderText}${mixed}${REQUIREMENT_DUAL_FIX_TAIL_COMPACT}`;
              if (candidate.length <= REQUIREMENT_ERROR_TEXT_LIMIT) return new Error(candidate);
            }
          }
        }
      }
    }
  }
  // 预算降到 6 字符/编号前必已命中；仍保留最小同型兜底确保任何合法输入都不超 200。
  const firstBatch = batchViolations[0]!;
  return new Error(`${prefix}开工顺序：${shortErrorId(targetIds[0] ?? "?", 6)}改in_progress，更小pending ${shortErrorId(smallerIds[0] ?? "?", 6)}无暂不开工；分批：「${truncateForError(firstBatch.batchName, 4)}」${REQUIREMENT_BATCH_REASON_COMPACT(firstBatch)}混批（${shortErrorId(firstBatch.members[0]?.id ?? "?", 6)}）等${batchViolations.length}批${REQUIREMENT_DUAL_FIX_TAIL_COMPACT}`);
}

function truncateForError(text: string, max: number): string {
  const compact = String(text ?? "").replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

export class RequirementService {
  private disposed = false;
  private started = false;
  private migrate?: () => Promise<void>;
  private store: RequirementStore;

  constructor(store: RequirementStore, options: { migrate?: () => Promise<void> } = {}) {
    this.store = store;
    this.migrate = options.migrate;
  }

  /** 启动：执行一次性旧账本迁移（幂等；已迁移时零开销跳过）。 */
  async start(): Promise<void> {
    if (this.started || this.disposed) return;
    this.started = true;
    await this.migrate?.();
  }

  private view(agentId: string): Promise<RequirementView> {
    return this.store.readSession(agentId).then(doc => requirementViewOf(doc));
  }

  /** 控制：get 返回当前视图；refresh 重新权威读取 metadata；clear_closed 清理已结束条目；set_status 手动关单。 */
  control(input: RequirementControlInput): Promise<RequirementView> {
    if (input.action === "set_status") return this.setStatus(input.agentId, input.itemId, input.status);
    if (input.action === "clear_closed") return this.clearClosed(input.agentId);
    // get 与 refresh 同为权威新鲜读；写入后的全端同步由宿主原生广播完成，无需服务端推送。
    return this.view(input.agentId);
  }

  /**
   * R174：需求面板实时副行事实（只读一次性，不落盘、不订阅、不建立轮询）。
   * - 与 control 共用一次权威 refresh 快照：同一份 metadata 解析需求文档与有效待确认卡；
   * - controllerRunning 来自主控代理快照 status/nextTurnPending（未知为 null）；
   * - 仅对「仍开放且登记了 assignees」的需求探查真实运行态：优先复用目标引擎的有界跨主机探针
   *   （本机 + 在线远端，按 agentId 真实 running/initializing 事实过滤，绝不把已登记等同运行中）；
   * - 远端离线/失败/整体超时均降级：返回已观测到的本机/在线事实并标记 coverage，不抛错、不挂起面板；
   * - 没有任何开放需求需要判定 assignee 运行态时零探针（只读一次 metadata 快照）。
   */
  async live(
    agentId: string,
    paseo: GoalPaseoApi,
  ): Promise<RequirementLiveFacts> {
    const observedAt = Date.now();
    const refreshed = await paseo.agents.ref(agentId).refresh();
    const agent = refreshed?.agent ?? null;
    if (!agent) {
      return {
        observedAt,
        controllerRunning: null,
        activeChoiceCardIds: [],
        runningAssignees: {},
        coverage: { complete: true, timedOut: false, unobservedHosts: [] },
      };
    }
    const metadata = agent.metadata ?? null;
    const snapshot = this.store.parseSessionSnapshot(agentId, metadata);
    const items = snapshot.doc?.archivedAt === null ? snapshot.doc.items : [];
    const activeChoiceCardIds = listActiveChoiceCardIds(metadata, observedAt, agentId);
    const rawStatus = (agent as { status?: unknown }).status;
    const nextTurnPending = (agent as { nextTurnPending?: unknown }).nextTurnPending === true;
    const controllerRunning = nextTurnPending || rawStatus === "running" || rawStatus === "initializing"
      ? true
      : typeof rawStatus === "string" && rawStatus.trim().length > 0 ? false : null;
    const active = items.filter(isOpenRequirement);
    const activeWithAssignees = active
      .map(item => ({ item, assignees: new Set((item.assignees ?? []).map(id => id.trim().toLowerCase()).filter(Boolean)) }))
      .filter(entry => entry.assignees.size > 0);
    const runningAssignees: Record<string, RequirementLiveRunningAssignee[]> = {};
    if (activeWithAssignees.length === 0) {
      return {
        observedAt,
        controllerRunning,
        activeChoiceCardIds,
        runningAssignees,
        coverage: { complete: true, timedOut: false, unobservedHosts: [] },
      };
    }
    let timedOut = false;
    let probe: Awaited<ReturnType<typeof probeRequirementChildren>>;
    try {
      probe = await withAbortableIoTimeout(
        REQUIREMENT_LIVE_PROBE_TIMEOUT_MS,
        "requirement live probe timeout",
        signal => probeRequirementChildren(paseo, agentId, { signal }),
      );
    } catch {
      timedOut = true;
      probe = { children: [], observation: { directoryOk: false, localComplete: false, remotes: [] } };
    }
    const observation = probe.observation;
    const seen = new Map<string, Set<string>>();
    for (const { item } of activeWithAssignees) {
      runningAssignees[item.id] = [];
      seen.set(item.id, new Set());
    }
    for (const child of probe.children) {
      if (!isActiveChildStatus(child.status)) continue;
      const childAgentId = child.agentId.trim().toLowerCase();
      const childHostId = child.hostId.trim();
      if (!childAgentId || !childHostId) continue;
      const local = childHostId === "self";
      const trimmedLabel = typeof child.hostLabel === "string" ? child.hostLabel.trim() : "";
      const hostLabel = local ? (trimmedLabel || REQUIREMENT_LIVE_LOCAL_HOST_LABEL) : (trimmedLabel || null);
      for (const { item, assignees } of activeWithAssignees) {
        if (!assignees.has(childAgentId)) continue;
        const key = `${childHostId}\u0000${childAgentId}`;
        const itemSeen = seen.get(item.id)!;
        if (itemSeen.has(key)) continue;
        itemSeen.add(key);
        runningAssignees[item.id]!.push({ agentId: childAgentId, hostId: childHostId, hostLabel });
      }
    }
    for (const facts of Object.values(runningAssignees)) {
      facts.sort((a, b) => a.hostId.localeCompare(b.hostId) || a.agentId.localeCompare(b.agentId));
    }
    const unobservedHosts: RequirementLiveCoverage["unobservedHosts"] = [];
    if (!observation.directoryOk) unobservedHosts.push({ hostId: "hosts", hostLabel: "主机目录", status: "unknown" });
    if (!observation.localComplete) unobservedHosts.push({ hostId: "self", hostLabel: REQUIREMENT_LIVE_LOCAL_HOST_LABEL, status: timedOut ? "unknown" : "failed" });
    for (const remote of observation.remotes ?? []) {
      if (remote.status === "complete") continue;
      unobservedHosts.push({ hostId: remote.serverId, hostLabel: remote.label ?? null, status: remote.status === "offline" ? "offline" : "failed" });
    }
    const complete = !timedOut && isObservationComplete(observation);
    return {
      observedAt,
      controllerRunning,
      activeChoiceCardIds,
      runningAssignees,
      coverage: { complete, timedOut, unobservedHosts },
    };
  }

  /**
   * 清理已完成（done）与已取消（cancelled）条目：完整保留全部未完成条目，
   * nextSeq 绝不重置（编号永不复用）。清理到 0 条时视图自动隐藏，客户端 useAgent
   * 经宿主广播同步收起 PC/移动端胶囊。空会话、已归档或无可清理条目时幂等安全，不做冗余写入。
   * 派单 169（R66）：若仍有未完成条目在等待被清理的已关闭条目（旧脏数据），同步自动移除并记历史。
   * R174：已并入子项仅在其主条目仍开放时随主条目保留；主条目已关闭并被本次清理移除时，
   * 挂在它名下的已并入记录同一事务一并清除；主条目已不存在/不可解析的孤儿并入记录同样清除。
   */
  clearClosed(agentId: string): Promise<RequirementView> {
    return this.store.transaction(agentId, async () => {
      const doc = await this.store.readSessionLocked(agentId);
      if (!doc || doc.archivedAt !== null || doc.items.length === 0) return HIDDEN_VIEW;
      const byId = new Map(doc.items.map(item => [item.id, item]));
      const keepsMergedAttachment = (item: RequirementItem): boolean => {
        const targetId = typeof item.mergedInto === "string" ? item.mergedInto.trim() : "";
        const target = byId.get(targetId);
        return target !== undefined && isOpenRequirement(target);
      };
      // 开放条目全部保留；已并入项只在其主条目仍开放时保留（主条目关闭/缺失即失去可查来源）。
      const remaining = doc.items.filter(item =>
        isOpenRequirement(item) || (isMergedRequirement(item) && keepsMergedAttachment(item)));
      if (remaining.length === doc.items.length) return requirementViewOf(doc);
      const removedClosed = new Map(doc.items.filter(item => isClosedRequirement(item) && !isMergedRequirement(item)).map(item => [item.id, item]));
      const now = Date.now();
      const items = remaining.map(item => {
        if (isMergedRequirement(item)) return { ...item }; // 保留被并入项原样（含原文/历史/依赖字段），不改写其历史
        if (!item.blockedBy?.length) return { ...item };
        const removed: RemovedDependency[] = [];
        const kept: RequirementBlockedBy[] = [];
        for (const entry of item.blockedBy) {
          const target = removedClosed.get(entry.id);
          if (target && (target.status === "done" || target.status === "cancelled")) {
            removed.push({ id: target.id, status: target.status });
          } else {
            kept.push({ ...entry });
          }
        }
        if (removed.length === 0) return { ...item };
        const updated: RequirementItem = { ...item };
        if (kept.length > 0) updated.blockedBy = kept;
        else delete updated.blockedBy;
        updated.latestNote = buildAutoUnblockNote({ waiterStatus: item.status, removed, remainingIds: kept.map(entry => entry.id) });
        updated.revision = item.revision + 1;
        updated.updatedAt = now;
        return updated;
      });
      const next: RequirementSessionDoc = { ...doc, items, updatedAt: now };
      await this.store.writeSessionLocked(agentId, next);
      return requirementViewOf(next);
    });
  }

  /**
   * 面板手动关单（set_status）：在串行事务内新鲜读 metadata，仅允许把条目置为 done/cancelled。
   * 无文档或已归档、找不到 itemId 时抛明确中文错误；已是目标状态则幂等返回当前视图，
   * 不做冗余写入；否则置状态、写固定 latestNote、revision +1、更新条目与文档 updatedAt。
   * 派单 169（R66）：关闭后自动从其他需求的 blockedBy 移除对它的等待，等待者 revision +1、
   * latestNote 记一条自动解除历史，绝不擅自改等待者状态。
   */
  setStatus(agentId: string, itemId: string, status: "done" | "cancelled"): Promise<RequirementView> {
    return this.store.transaction(agentId, async () => {
      const doc = await this.store.readSessionLocked(agentId);
      if (!doc || doc.archivedAt !== null) {
        throw new Error(`会话 ${agentId} 的需求清单不存在或已归档，无法修改需求状态`);
      }
      const target = doc.items.find(item => item.id === itemId);
      if (!target) {
        const validIds = doc.items.map(item => item.id);
        throw new Error(`需求编号 ${itemId} 不存在，无法修改状态。当前有效编号：${validIds.length ? validIds.join(", ") : "（无）"}`);
      }
      if (isMergedRequirement(target)) {
        throw new Error(`需求 ${itemId} 已并入 ${target.mergedInto}，不可直接修改；如需改动请先拆回（清空 mergedInto 恢复原状态）`);
      }
      if (target.status === status) return requirementViewOf(doc);
      const now = Date.now();
      const items = doc.items.map(item => {
        if (item.id === itemId) {
          const updated: RequirementItem = {
            ...item,
            status,
            latestNote: status === "done" ? "用户手动标记完成" : "用户手动取消",
            revision: item.revision + 1,
            updatedAt: now,
          };
          // R112：手动关单离开 waiting，一并清除卡片绑定，避免旧绑定残留。
          delete updated.waitingCardId;
          return updated;
        }
        // 已并入项保留原文/历史/依赖原样，不因其他需求关闭而改写其历史。
        if (isMergedRequirement(item)) return { ...item };
        if (!item.blockedBy?.length) return { ...item };
        const removed = item.blockedBy.filter(entry => entry.id === itemId).map(() => ({ id: itemId, status }));
        if (removed.length === 0) return { ...item };
        const kept = item.blockedBy.filter(entry => entry.id !== itemId).map(entry => ({ ...entry }));
        const updated: RequirementItem = { ...item };
        if (kept.length > 0) updated.blockedBy = kept;
        else delete updated.blockedBy;
        updated.latestNote = buildAutoUnblockNote({ waiterStatus: item.status, removed, remainingIds: kept.map(entry => entry.id) });
        updated.revision = item.revision + 1;
        updated.updatedAt = now;
        return updated;
      });
      const next: RequirementSessionDoc = { ...doc, items, updatedAt: now };
      await this.store.writeSessionLocked(agentId, next);
      return requirementViewOf(next);
    });
  }

  /**
   * requirement_list 的服务端实现：summary/openIds/next/nudges 始终基于全量清单，
   * items 按状态/编号筛选后仍按新执行顺序输出（派单 169 R66）。
   * 默认精简回显（不含 detail）；includeDetail:true 返回原文；ids 精确筛选指定编号。
   */
  async list(
    agentId: string,
    status: ListStatusFilter = "all",
    options: { includeDetail?: boolean; ids?: readonly string[] } = {},
  ): Promise<RequirementListResult> {
    const doc = await this.store.readSession(agentId);
    const items = doc?.items ?? [];
    const ordered = sortRequirements(items);
    let filtered = status === "all" ? ordered
      : status === "open" ? ordered.filter(isOpenRequirement)
      : ordered.filter(item => item.status === status);
    if (options.ids !== undefined) {
      const wanted = new Set(options.ids);
      filtered = filtered.filter(item => wanted.has(item.id));
    }
    return {
      ok: true,
      summary: summarizeRequirements(items),
      openIds: openRequirementIds(items),
      next: nextRequirement(items),
      items: options.includeDetail === true ? filtered.map(item => ({ ...item })) : filtered.map(toRequirementBriefItem),
      nudges: computeRequirementNudges(items),
    };
  }

  /**
   * requirement_upsert 的事务实现：先整批校验、再一次写入 metadata。
   * 任一条非法则整批拒绝，不产生半残状态；未知 id 明确报错并列出有效编号，绝不静默当新增。
   *
   * 派单 169（R66）：
   *   - 新字段校验（evidence 必填、引用不存在/已关闭/自身拒绝、循环等待拒绝）全部按整批应用后的结果判断；
   *   - 被等需求在本批变为 done/cancelled 时，未显式重写 blockedBy 的等待者自动移除对应引用并记历史；
   *   - 只返回本次实际改动条目（创建/显式更新/自动解除的等待者）、summary、openIds、next 与必要提醒。
   */
  upsert(
    agentId: string,
    entries: readonly UpsertEntry[],
    options: {
      /** 高级调用方可传入刚取得的观察；生产工具路径改由下方回调在写事务锁内按需获取，避免锁外 TOCTOU。 */
      guardObservation?: UpsertGuardObservation;
      probeGuardObservation?: () => Promise<UpsertGuardObservation>;
    } = {},
  ): Promise<RequirementUpsertResult> {
    return this.store.transaction(agentId, async () => {
      // R112：需求文档与 choices 活跃卡来自同一次 tx.refresh() 的同一份 metadata 快照：
      // 零额外 RPC、无 TOCTOU；硬约束与写入在共享串行事务内原子一致。
      const snapshot = await this.store.readSessionSnapshotLocked(agentId);
      const doc = snapshot.doc ?? newRequirementSessionDoc(agentId);
      const now = Date.now();
      // R117 S-01：传入当前 agentId 校验 ChoicesDoc.agentId 归属；错属 choices 文档按无活跃卡 fail-closed。
      const activeChoiceCardIds = new Set(listActiveChoiceCardIds(snapshot.metadata, now, agentId));
      const latestActiveCardRef = latestActiveChoiceCardRef(snapshot.metadata, now, agentId);
      // R204 块三：仅 upsert 写盘校验层只读解析同快照未撤回的本轮 staged 草稿；listActiveChoiceCardIds/守卫保持
      // 只认正式 awaiting 卡不变。损坏/错属 qa-staged 一律安全降级为空集合，绝不拖垮正常 upsert。
      const currentTurnRaw = snapshot.agent?.activeTurn?.turnId;
      const currentTurnId = typeof currentTurnRaw === "string" && currentTurnRaw.trim().length > 0 ? currentTurnRaw : undefined;
      let bindableStagedDrafts: readonly QaStagedDraft[] = [];
      try {
        const stagedDoc = parseQaStagedDocStrict(snapshot.metadata?.[QA_STAGED_METADATA_KEY], agentId);
        if (stagedDoc) {
          bindableStagedDrafts = stagedDoc.drafts.filter(draft =>
            draft.turnId === null || currentTurnId === undefined || draft.turnId === currentTurnId);
        }
      } catch {
        bindableStagedDrafts = [];
      }
      const bindableStagedCardIds = new Set(bindableStagedDrafts.map(draft => draft.cardId));
      let latestStagedDraft: QaStagedDraft | undefined;
      for (const draft of bindableStagedDrafts) {
        // 同 createdAt 取 drafts 写入顺序靠后的新草稿。
        if (latestStagedDraft === undefined || draft.createdAt >= latestStagedDraft.createdAt) latestStagedDraft = draft;
      }
      // 自动绑定：正式最新活跃卡 vs 本轮最新 staged，按 createdAt 取最新；同 createdAt 优先刚 staged 的新卡。
      const latestBindableCardId = latestStagedDraft === undefined
        ? latestActiveCardRef?.cardId
        : latestActiveCardRef === undefined || latestStagedDraft.createdAt >= latestActiveCardRef.createdAt
          ? latestStagedDraft.cardId
          : latestActiveCardRef.cardId;
      const byId = new Map(doc.items.map(item => [item.id, item]));
      const errors: string[] = [];
      const seen = new Set<string>();
      let creates = 0;
      let plannedSeq = doc.nextSeq;
      const assignedIds = new Map<number, string>();

      entries.forEach((entry, index) => {
        const label = `第 ${index + 1} 条`;
        if (entry.id !== undefined) {
          if (!byId.has(entry.id)) errors.push(`${label}：需求编号 ${entry.id} 不存在`);
          else if (seen.has(entry.id)) errors.push(`${label}：编号 ${entry.id} 在同一批次中重复`);
          seen.add(entry.id);
          if (entry.title !== undefined && !entry.title.trim()) errors.push(`${label}：title 不能为空`);
        } else {
          creates += 1;
          assignedIds.set(index, `R${plannedSeq++}`);
          if (!entry.title || !entry.title.trim()) errors.push(`${label}：新增需求必须提供非空 title`);
        }
        if (entry.doneWhen !== undefined && (typeof entry.doneWhen !== "string" || entry.doneWhen.length > 300)) {
          errors.push(`${label}：doneWhen 不能超过 300 字`);
        }
        if (entry.size !== undefined && !VALID_SIZES.has(entry.size)) {
          errors.push(`${label}：size 只能是 small、medium 或 large`);
        }
        if (entry.remaining !== undefined) {
          if (typeof entry.remaining !== "string") errors.push(`${label}：remaining 必须是一句话文本`);
          else if (entry.remaining.trim().length > 120) errors.push(`${label}：remaining 不能超过 120 字`);
        }
        if (entry.waitingCardId !== undefined) {
          if (typeof entry.waitingCardId !== "string") errors.push(`${label}：waitingCardId 必须是确认卡片编号文本`);
          else {
            const waitingCardId = entry.waitingCardId.trim();
            if (waitingCardId.length === 0 || waitingCardId.length > 64) errors.push(`${label}：waitingCardId 必须是 1–64 字的确认卡片编号`);
          }
        }
        if (entry.blockedBy !== undefined) {
          if (!Array.isArray(entry.blockedBy)) {
            errors.push(`${label}：blockedBy 必须是 [{id,evidence}] 数组`);
          } else {
            const localSeen = new Set<string>();
            entry.blockedBy.forEach((raw, depIndex) => {
              const dlabel = `blockedBy 第 ${depIndex + 1} 项`;
              const dep = raw as Partial<RequirementBlockedBy> | null | undefined;
              const depId = typeof dep?.id === "string" ? dep.id.trim() : "";
              const evidence = typeof dep?.evidence === "string" ? dep.evidence.trim() : "";
              if (!depId) errors.push(`${label}：${dlabel}缺少需求编号 id`);
              else if (depId.length > 32) errors.push(`${label}：${dlabel}的编号不能超过 32 字`);
              if (!evidence) {
                errors.push(`${label}：blockedBy 引用 ${depId || "（无编号）"} 缺少依据 evidence（必填：写具体代码位置、接口或“改同一处代码：<文件>”）`);
              } else if (evidence.length > 200) {
                errors.push(`${label}：blockedBy 引用 ${depId || "（无编号）"} 的 evidence 不能超过 200 字`);
              }
              if (depId) {
                if (localSeen.has(depId)) errors.push(`${label}：blockedBy 重复引用 ${depId}`);
                localSeen.add(depId);
              }
            });
          }
        }
        if (entry.userPriority !== undefined && typeof entry.userPriority !== "boolean") {
          errors.push(`${label}：userPriority 必须是布尔值`);
        }
        if (entry.userPriorityReason !== undefined) {
          if (typeof entry.userPriorityReason !== "string") errors.push(`${label}：userPriorityReason 必须是文本`);
          else if (entry.userPriorityReason.trim().length > 300) errors.push(`${label}：userPriorityReason 不能超过 300 字`);
        }
        const existing = entry.id !== undefined ? byId.get(entry.id) : undefined;
        const finalPriority = entry.userPriority !== undefined ? entry.userPriority : existing?.userPriority === true;
        if (finalPriority === true) {
          const effectiveReason = entry.userPriorityReason !== undefined
            ? (typeof entry.userPriorityReason === "string" ? entry.userPriorityReason.trim() : "")
            : (existing?.userPriorityReason ?? "").trim();
          if (!effectiveReason) errors.push(`${label}：设置 userPriority:true 必须同时提供 userPriorityReason（用户明确要求优先的原话要点）`);
        } else if (entry.userPriorityReason !== undefined) {
          errors.push(`${label}：userPriorityReason 只能与 userPriority:true 一起使用（未要求优先时请勿填写）`);
        }
        // R189：windowWaitReason 只在最终 wakeExempt=window_wait 时有效；超长/换行整批拒绝零落盘，绝不截断。
        if (entry.windowWaitReason !== undefined && entry.windowWaitReason !== null) {
          if (typeof entry.windowWaitReason !== "string") {
            errors.push(`${label}：windowWaitReason 必须是短原因文本或 null`);
          } else {
            const inspectedReason = inspectRequirementWindowWaitReason(entry.windowWaitReason);
            if (inspectedReason.kind === "error") {
              errors.push(`${label}：${inspectedReason.message}`);
            } else if (inspectedReason.kind === "set") {
              const finalWakeExempt = entry.wakeExempt !== undefined ? entry.wakeExempt : existing?.wakeExempt;
              if (finalWakeExempt !== "window_wait") {
                errors.push(`${label}：windowWaitReason 仅在 wakeExempt 为 "window_wait"（等合适时机）时有效；未设置 window_wait 不能填写原因`);
              }
            }
          }
        }
        // 派单 240-B（R91）：assignees 必须是完整 UUID 的会话 agentId 数组，去重后上限 10。
        if (entry.assignees !== undefined) {
          if (!Array.isArray(entry.assignees)) {
            errors.push(`${label}：assignees 必须是会话 agentId（完整 UUID）数组`);
          } else {
            const uniqueAssignees = new Set<string>();
            entry.assignees.forEach((raw, assigneeIndex) => {
              const text = typeof raw === "string" ? raw.trim() : "";
              if (!text || !REQUIREMENT_ASSIGNEE_PATTERN.test(text)) {
                errors.push(`${label}：assignees 第 ${assigneeIndex + 1} 项必须是完整 UUID 的会话 agentId（形如 xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx）`);
              } else {
                uniqueAssignees.add(text.toLowerCase());
              }
            });
            if (uniqueAssignees.size > REQUIREMENT_ASSIGNEE_LIMIT) {
              errors.push(`${label}：assignees 去重后最多 ${REQUIREMENT_ASSIGNEE_LIMIT} 个会话 agentId（当前 ${uniqueAssignees.size} 个）`);
            }
          }
        }
        // 派单169 追加一：area/batch 短文本与 mergedInto 基本校验（合并目标/成环/目标 detail 在整批结果上校验）。
        if (entry.area !== undefined) {
          if (typeof entry.area !== "string") errors.push(`${label}：area 必须是短文本`);
          else if (entry.area.trim().length > MAX_AREA_LENGTH) errors.push(`${label}：area 不能超过 ${MAX_AREA_LENGTH} 字`);
          // R204：仅对新增或本次显式传入非空 area 的条目拦截跨仓拼串；清空 "" 放行；存量旧含 + area 只更新其他字段不经过此处。
          else if (entry.area.trim().length > 0 && isMultiRepoAreaValue(entry.area)) throw multiRepoAreaFailure(label, entry.id);
        }
        if (entry.batch !== undefined) {
          if (typeof entry.batch !== "string") errors.push(`${label}：batch 必须是短文本`);
          else if (entry.batch.trim().length > MAX_BATCH_LENGTH) errors.push(`${label}：batch 不能超过 ${MAX_BATCH_LENGTH} 字`);
        }
        if (entry.mergedInto !== undefined && entry.mergedInto !== null) {
          if (typeof entry.mergedInto !== "string") errors.push(`${label}：mergedInto 必须是目标需求编号文本`);
          else if (entry.mergedInto.trim().length > 32) errors.push(`${label}：mergedInto 不能超过 32 字`);
        }
        if (entry.wakeExempt !== undefined && entry.wakeExempt !== null) {
          if (typeof entry.wakeExempt !== "string" || !VALID_WAKE_EXEMPT.has(entry.wakeExempt)) {
            errors.push(`${label}：wakeExempt 只能是 "umbrella"、"window_wait" 或 null（清除豁免）`);
          }
        }
        const mergeClear = entry.mergedInto === null || (typeof entry.mergedInto === "string" && entry.mergedInto.trim() === "");
        const mergeSet = typeof entry.mergedInto === "string" && entry.mergedInto.trim().length > 0;
        if (entry.id === undefined) {
          if (mergeSet) errors.push(`${label}：新增需求不能直接设置 mergedInto，请先创建再合并`);
        } else if (existing) {
          if (isMergedRequirement(existing)) {
            if (!mergeClear) {
              errors.push(`${label}：需求 ${existing.id} 已并入 ${existing.mergedInto}，不可再直接修改内容或重复并入；如需改动请先拆回（清空 mergedInto）`);
            } else if (hasOtherFieldsBesidesMerge(entry, true)) {
              errors.push(`${label}：需求 ${existing.id} 拆回时只能清空 mergedInto（可按需同时传 status 或 waitingCardId），不能同时改写原内容`);
            }
          } else if (mergeSet && hasOtherFieldsBesidesMerge(entry)) {
            errors.push(`${label}：合并 ${existing.id} → ${entry.mergedInto!.trim()} 时不能同时改写被并入项的其他字段（须保留原文与历史）`);
          }
        }
      });
      if (doc.items.length + creates > MAX_ITEMS_PER_SESSION) {
        errors.push(`单会话需求总条数不能超过 ${MAX_ITEMS_PER_SESSION}（含已取消历史），当前已有 ${doc.items.length} 条、本批新增 ${creates} 条`);
      }
      if (errors.length) throw validationFailure(doc, errors);

      const items = doc.items.map(cloneItem);
      const finalById = new Map(items.map(item => [item.id, item]));
      let nextSeq = doc.nextSeq;
      const createdIds: string[] = [], updatedIds: string[] = [];
      const explicitUpdatedIds = new Set<string>();
      const explicitChangeNoteIds = new Set<string>();
      const explicitBlockedIds = new Set<string>();
      const markedInProgressIds = new Set<string>();
      // R92 硬约束：本次从其他状态改为 in_progress 的编号（分批约束在整批最终结果上按 before/after 两维比较，无需显式标记）。
      const newlyMarkedInProgressIds = new Set<string>();
      // R112 硬约束：本次从非 waiting 新设为 waiting（含新增即 waiting）的条目，写盘前统一核验活跃卡片。
      const newlyWaitingEntries: Array<{ id: string; label: string; entry: UpsertEntry; restoreCardId?: string }> = [];
      const batchEntryByFinalId = new Map<string, UpsertEntry>();
      const requestedMerges = new Map<string, { target: string; label: string }>();
      const areaTriggerIds = new Set<string>();
      // 派单210 R79：记录本次 upsert 实际涉及的批次（含变更前与变更后），仅在这些批次上触发分批提醒。
      const touchedBatchNames = new Set<string>();

      entries.forEach((entry, index) => {
        // doneWhen 清空语义：""/纯空白 → 删除字段；非空 → trim 覆写；未传 → 不动。
        const doneWhen = entry.doneWhen === undefined ? undefined : entry.doneWhen.trim();
        const finalId = entry.id ?? assignedIds.get(index)!;
        batchEntryByFinalId.set(finalId, entry);
        if (entry.id === undefined) {
          const id = assignedIds.get(index) ?? `R${nextSeq}`;
          nextSeq = Math.max(nextSeq, Number(/^R(\d+)$/.exec(id)?.[1] ?? 0) + 1);
          const remaining = entry.remaining === undefined ? undefined : entry.remaining.trim();
          const blocked = entry.blockedBy === undefined ? [] : normalizeBlockedByInput(entry.blockedBy);
          const area = normalizedShortText(entry.area);
          const batch = normalizedShortText(entry.batch);
          const assignees = entry.assignees === undefined ? [] : normalizeAssigneesInput(entry.assignees);
          const status: RequirementStatus = entry.status ?? "pending";
          const waitingCardId = status === "waiting" && entry.waitingCardId !== undefined ? entry.waitingCardId.trim() : undefined;
          const createdWakeExempt = entry.wakeExempt === "umbrella" || entry.wakeExempt === "window_wait" ? entry.wakeExempt : undefined;
          const createdReason = typeof entry.windowWaitReason === "string" ? inspectRequirementWindowWaitReason(entry.windowWaitReason) : undefined;
          const windowWaitReason = createdWakeExempt === "window_wait" && createdReason?.kind === "set" ? createdReason.value : undefined;
          const created: RequirementItem = {
            id,
            title: entry.title!.trim(),
            detail: entry.detail ?? "",
            status,
            revision: 1,
            ...(entry.changeNote !== undefined ? { latestNote: entry.changeNote } : {}),
            ...(doneWhen ? { doneWhen } : {}),
            ...(entry.size !== undefined ? { size: entry.size } : {}),
            ...(remaining ? { remaining } : {}),
            ...(blocked.length ? { blockedBy: blocked } : {}),
            ...(entry.userPriority !== undefined ? { userPriority: entry.userPriority } : {}),
            ...(entry.userPriority === true && entry.userPriorityReason !== undefined ? { userPriorityReason: entry.userPriorityReason.trim() } : {}),
            ...(area ? { area } : {}),
            ...(batch ? { batch } : {}),
            ...(assignees.length ? { assignees } : {}),
            ...(waitingCardId ? { waitingCardId } : {}),
            ...(createdWakeExempt ? { wakeExempt: createdWakeExempt } : {}),
            ...(windowWaitReason ? { windowWaitReason } : {}),
            createdAt: now,
            updatedAt: now,
          };
          items.push(created);
          finalById.set(id, created);
          createdIds.push(id);
          if (batch) touchedBatchNames.add(requirementBatchKey(batch));
          if (entry.changeNote !== undefined) explicitChangeNoteIds.add(id);
          if (entry.blockedBy !== undefined) explicitBlockedIds.add(id);
          if (entry.status === "in_progress") markedInProgressIds.add(id);
          if (entry.status === "in_progress") newlyMarkedInProgressIds.add(id);
          if (area) areaTriggerIds.add(id);
          if (status === "waiting") newlyWaitingEntries.push({ id, label: `第 ${index + 1} 条`, entry });
        } else {
          const original = byId.get(entry.id)!;
          const target = finalById.get(entry.id)!;
          const existingBatch = typeof target.batch === "string" ? target.batch.trim() : "";
          if (existingBatch) touchedBatchNames.add(requirementBatchKey(existingBatch));
          // 派单169 追加一：已被并入项唯一允许的操作是清空 mergedInto 拆回；R112 r2 起可按需同时传 status / waitingCardId。
          // 拆回恢复 waiting 时绝不提前绕过层1闸门：统一登记 newlyWaitingEntries，由同快照活跃卡校验/自动绑定/精确恢复。
          if (isMergedRequirement(original)) {
            const saved = original.mergedFromStatus;
            const restored: RequirementStatus = saved !== undefined && VALID_STATUSES.has(saved) ? saved : "pending";
            const savedWaitingCardId = typeof original.mergedFromWaitingCardId === "string" && original.mergedFromWaitingCardId.trim().length > 0
              ? original.mergedFromWaitingCardId.trim()
              : undefined;
            const finalStatus = entry.status ?? restored;
            target.status = finalStatus;
            delete target.mergedInto;
            delete target.mergedFromStatus;
            delete target.mergedFromWaitingCardId;
            delete target.waitingCardId;
            if (finalStatus === "waiting") {
              if (entry.waitingCardId !== undefined) {
                target.waitingCardId = entry.waitingCardId.trim();
                newlyWaitingEntries.push({ id: target.id, label: `第 ${index + 1} 条`, entry });
              } else if (savedWaitingCardId !== undefined) {
                newlyWaitingEntries.push({ id: target.id, label: `第 ${index + 1} 条`, entry, restoreCardId: savedWaitingCardId });
              } else {
                newlyWaitingEntries.push({ id: target.id, label: `第 ${index + 1} 条`, entry });
              }
            }
            // R112 r3 / N1 + R117 S-01：拆回可按需显式传 status，绝不能借提前 return 绕过 R92.1 开工顺序硬约束。
            // 最终恢复/设为 in_progress 的拆回（含原本就是 in_progress 后并入、期间新增更小可推进 pending 再拆回）
            // 一律视为本次新开工，统一进入下方 collectOrderRuleViolations 校验；原因/同批开工/userPriority 优先仍放行。
            if (finalStatus === "in_progress") {
              markedInProgressIds.add(target.id);
              newlyMarkedInProgressIds.add(target.id);
            }
            target.revision += 1;
            target.updatedAt = now;
            updatedIds.push(target.id);
            explicitUpdatedIds.add(target.id);
            return;
          }
          // 合并：被并入项只改存储层状态/并入指针与内部恢复位；原文 detail、doneWhen、历史 latestNote 原样保留。
          const mergeTarget = typeof entry.mergedInto === "string" && entry.mergedInto.trim() !== "" ? entry.mergedInto.trim() : undefined;
          if (mergeTarget !== undefined) {
            const mergedWaitingCardId = target.status === "waiting"
              && typeof target.waitingCardId === "string" && target.waitingCardId.trim().length > 0
              ? target.waitingCardId.trim()
              : undefined;
            target.mergedFromStatus = target.status;
            if (mergedWaitingCardId !== undefined) target.mergedFromWaitingCardId = mergedWaitingCardId;
            else delete target.mergedFromWaitingCardId;
            target.status = "cancelled";
            target.mergedInto = mergeTarget;
            delete target.waitingCardId;
            target.revision += 1;
            target.updatedAt = now;
            updatedIds.push(target.id);
            explicitUpdatedIds.add(target.id);
            requestedMerges.set(target.id, { target: mergeTarget, label: `第 ${index + 1} 条` });
            return;
          }
          if (entry.title !== undefined) target.title = entry.title.trim();
          // detail 直接合并覆写为最新唯一要求，清除过时假设（不是追加）。
          if (entry.detail !== undefined) target.detail = entry.detail;
          if (entry.status !== undefined) target.status = entry.status;
          // R112 r2：waiting 卡片绑定生命周期——新设/改绑可显式传 waitingCardId；未显式传时原 waiting 保留旧绑定，
          // 从非 waiting 新进入则清除旧值，由下方同快照闸门自动绑定最新活跃卡；离开 waiting（含关闭/合并）清绑定。
          const wasWaiting = original.status === "waiting";
          const willWait = entry.status !== undefined ? entry.status === "waiting" : wasWaiting;
          if (willWait) {
            if (entry.waitingCardId !== undefined) target.waitingCardId = entry.waitingCardId.trim();
            else if (!wasWaiting) delete target.waitingCardId;
            if (!wasWaiting) newlyWaitingEntries.push({ id: target.id, label: `第 ${index + 1} 条`, entry });
          } else {
            delete target.waitingCardId;
          }
          if (entry.changeNote !== undefined) target.latestNote = entry.changeNote;
          if (entry.doneWhen !== undefined) {
            if (doneWhen) target.doneWhen = doneWhen;
            else delete target.doneWhen;
          }
          if (entry.size !== undefined) target.size = entry.size;
          if (entry.remaining !== undefined) {
            const remaining = entry.remaining.trim();
            if (remaining) target.remaining = remaining;
            else delete target.remaining;
          }
          if (entry.blockedBy !== undefined) {
            explicitBlockedIds.add(target.id);
            const blocked = normalizeBlockedByInput(entry.blockedBy);
            if (blocked.length > 0) target.blockedBy = blocked;
            else delete target.blockedBy;
          }
          if (entry.userPriority !== undefined) {
            target.userPriority = entry.userPriority;
            if (entry.userPriority === false) {
              delete target.userPriorityReason;
            } else {
              const reason = entry.userPriorityReason !== undefined ? entry.userPriorityReason.trim() : (target.userPriorityReason ?? "").trim();
              target.userPriorityReason = reason;
            }
          } else if (entry.userPriorityReason !== undefined) {
            target.userPriorityReason = entry.userPriorityReason.trim();
          }
          if (entry.area !== undefined) {
            const area = normalizedShortText(entry.area);
            if (area) target.area = area;
            else delete target.area;
            // R204：新增带 area、首次填写、或改换到新 area（归一化不同）均触发返回新仓 sameArea；重复相同 area 不刷屏。
            if (area && requirementAreaKey(original.area) !== requirementAreaKey(area)) areaTriggerIds.add(target.id);
          }
          if (entry.batch !== undefined) {
            const batch = normalizedShortText(entry.batch);
            if (batch) target.batch = batch;
            else delete target.batch;
            if (batch) touchedBatchNames.add(requirementBatchKey(batch));
          }
          if (entry.assignees !== undefined) {
            const assignees = normalizeAssigneesInput(entry.assignees);
            if (assignees.length > 0) target.assignees = assignees;
            else delete target.assignees;
          }
          if (entry.wakeExempt !== undefined) {
            if (entry.wakeExempt === null) delete target.wakeExempt;
            else target.wakeExempt = entry.wakeExempt;
          }
          // R189：原因生命周期跟随最终豁免：仅 window_wait 可保留；清豁免/改 umbrella 自动连带清除；
          // 空串/纯空白/null 清除；未传且仍为 window_wait 时保留原值；从非 window_wait 重新设为 window_wait
          // 且未填原因时清掉历史脏值，绝不复活。
          const finalWakeExempt = entry.wakeExempt !== undefined ? (entry.wakeExempt ?? undefined) : original.wakeExempt;
          const reasonInspection = typeof entry.windowWaitReason === "string" ? inspectRequirementWindowWaitReason(entry.windowWaitReason) : undefined;
          if (finalWakeExempt !== "window_wait") {
            delete target.windowWaitReason;
          } else if (entry.windowWaitReason !== undefined) {
            // 显式传了原因：合法短文本覆写；空串/纯空白/null 清除。
            if (reasonInspection?.kind === "set") target.windowWaitReason = reasonInspection.value;
            else delete target.windowWaitReason;
          } else if (original.wakeExempt !== "window_wait") {
            delete target.windowWaitReason;
          }
          // 派单 77（R24）：被触碰的条目停滞轮数归零——仅当原值非 0/未定义时清零，
          // 避免给旧条目冗余添加 staleTurns:0 字段（新增条目天然不带该字段）。
          if (target.staleTurns) target.staleTurns = 0;
          target.revision += 1;
          target.updatedAt = now;
          updatedIds.push(target.id);
          explicitUpdatedIds.add(target.id);
          if (entry.changeNote !== undefined) explicitChangeNoteIds.add(target.id);
          if (entry.status === "in_progress") markedInProgressIds.add(target.id);
          if (entry.status === "in_progress" && original.status !== "in_progress") newlyMarkedInProgressIds.add(target.id);
        }
      });

      // R112 层1 / r2 F2+F3：本次新设/新增/拆回 waiting 必须过同快照活跃卡闸门；
      // 显式 waitingCardId 须在活跃集合；未显式传时——拆回旧绑定仍活跃则精确恢复，否则自动绑定最新活跃卡；
      // 旧 waiting 条目仅改其它字段不自动补绑、不被误拒。此时尚未 writeSessionLocked，任一违规整批拒绝零落盘。
      const waitingCardViolations: WaitingCardViolation[] = [];
      entries.forEach((entry, index) => {
        if (entry.waitingCardId === undefined) return;
        const ownerId = entry.id ?? assignedIds.get(index)!;
        const owner = finalById.get(ownerId);
        if (!owner || isMergedRequirement(owner) || owner.status !== "waiting") {
          waitingCardViolations.push({ id: ownerId, kind: "misplaced" });
          return;
        }
        const requested = entry.waitingCardId.trim();
        // R204 块三：显式绑定允许正式活跃 awaiting 卡或当前回合可绑定 staged 草稿。
        if (!activeChoiceCardIds.has(requested) && !bindableStagedCardIds.has(requested)) {
          waitingCardViolations.push({ id: ownerId, kind: "invalid_binding" });
        }
      });
      for (const pending of newlyWaitingEntries) {
        if (pending.entry.waitingCardId !== undefined) continue; // 显式绑定已在上面按活跃集合精确核验
        const owner = finalById.get(pending.id);
        if (pending.restoreCardId !== undefined) {
          // 合并前绑定的旧卡：仍活跃才恢复原精确绑定；已过期/撤回/提交则拒绝，不拿别的卡顶替掩盖。
          if (activeChoiceCardIds.has(pending.restoreCardId)) owner!.waitingCardId = pending.restoreCardId;
          else waitingCardViolations.push({ id: pending.id, kind: "invalid_binding" });
          continue;
        }
        if (latestBindableCardId === undefined) {
          waitingCardViolations.push({ id: pending.id, kind: "no_active" });
          continue;
        }
        // F3/R204：省略 waitingCardId 时落盘正式活跃卡与本轮 staged 中按 (createdAt, 顺序) 最新的可绑定卡。
        owner!.waitingCardId = latestBindableCardId;
      }
      if (waitingCardViolations.length > 0) throw waitingCardFailure(waitingCardViolations);

      // 派单169 追加一：合并关系整批校验（成环、自并、目标不存在/已关闭/已并入、目标 detail 未同批更新）。
      const mergeErrors: string[] = [];
      if (requestedMerges.size > 0) {
        const mergeGraph = new Map<string, string>();
        for (const item of items) {
          if (isMergedRequirement(item)) mergeGraph.set(item.id, item.mergedInto!.trim());
        }
        const mcolor = new Map<string, 0 | 1 | 2>();
        const mpath: string[] = [];
        let mergeCycle: string[] | undefined;
        const visitMerge = (id: string): void => {
          if (mergeCycle) return;
          const state = mcolor.get(id) ?? 0;
          if (state === 1) {
            mergeCycle = [...mpath.slice(mpath.indexOf(id)), id];
            return;
          }
          if (state === 2) return;
          mcolor.set(id, 1);
          mpath.push(id);
          const next = mergeGraph.get(id);
          if (next !== undefined && mergeGraph.has(next)) visitMerge(next);
          mpath.pop();
          mcolor.set(id, 2);
        };
        for (const id of mergeGraph.keys()) {
          if ((mcolor.get(id) ?? 0) === 0) visitMerge(id);
          if (mergeCycle) break;
        }
        if (mergeCycle) mergeErrors.push(`并入关系成环：${(mergeCycle as string[]).join(" → ")}`);
        for (const [sourceId, request] of requestedMerges) {
          if (request.target === sourceId) {
            mergeErrors.push(`${request.label}：需求 ${sourceId} 不能并入自身`);
            continue;
          }
          const targetFinal = finalById.get(request.target);
          if (!targetFinal) {
            mergeErrors.push(`${request.label}：并入目标 ${request.target} 不存在`);
            continue;
          }
          if (isMergedRequirement(targetFinal)) {
            mergeErrors.push(`${request.label}：并入目标 ${request.target} 自身已被并入 ${targetFinal.mergedInto}，不得作为目标`);
            continue;
          }
          if (isClosedRequirement(targetFinal)) {
            mergeErrors.push(`${request.label}：并入目标 ${request.target} 已关闭（${statusLabel(targetFinal.status)}），不能并入已关闭项`);
            continue;
          }
          // R204 后门封堵：被并入项与目标项均填非空 area 且归一化后不同 → 整批拒绝零落盘，严禁跨仓合并覆盖。
          const sourceFinal = finalById.get(sourceId);
          const sourceAreaKey = requirementAreaKey(sourceFinal?.area);
          const targetAreaKey = requirementAreaKey(targetFinal.area);
          if (sourceFinal && sourceAreaKey !== "" && targetAreaKey !== "" && sourceAreaKey !== targetAreaKey) {
            throw crossAreaMergeFailure(sourceId, request.target);
          }
          const targetEntry = batchEntryByFinalId.get(request.target);
          const detailUpdated = targetEntry !== undefined && typeof targetEntry.detail === "string" && targetEntry.detail.trim().length > 0;
          if (!detailUpdated) {
            mergeErrors.push(`${request.label}：并入 ${sourceId} → ${request.target} 必须由 AI 在同一批用目标 ${request.target} 的 detail 写成合并后的完整要求（未更新目标 detail，整批拒绝）`);
          }
        }
      }
      if (mergeErrors.length) throw validationFailure(doc, mergeErrors);

      // 派单169 追加一：其他开放需求的 blockedBy 指向被并入项时自动改指目标（保留 evidence）；
      // 改指后若指向自身则移除并在 latestNote 记一条历史；重复目标引用去重。已并入/已关闭项的原记录不动。
      const redirectChangedIds = new Set<string>();
      const mergedTargets = new Map<string, string>();
      for (const item of items) {
        if (isMergedRequirement(item)) mergedTargets.set(item.id, item.mergedInto!.trim());
      }
      if (mergedTargets.size > 0) {
        for (const item of items) {
          // 其他需求（含已结束但未并入的历史条目）指向被并入项的引用一律改指；已并入项自身历史原样保留。
          if (isMergedRequirement(item) || !item.blockedBy?.length) continue;
          const nextDeps: RequirementBlockedBy[] = [];
          const seenDeps = new Set<string>();
          const redirected: Array<{ from: string; to: string }> = [];
          const removedSelf: string[] = [];
          let changed = false;
          for (const dep of item.blockedBy) {
            let depId = dep.id;
            let wasRedirected = false;
            let hop = mergedTargets.get(depId);
            let guard = 0;
            while (hop !== undefined && guard++ <= items.length) {
              wasRedirected = true;
              changed = true;
              redirected.push({ from: dep.id, to: hop });
              depId = hop;
              hop = mergedTargets.get(depId);
            }
            if (wasRedirected && depId === item.id) {
              removedSelf.push(dep.id);
              continue;
            }
            if (seenDeps.has(depId)) {
              changed = true;
              continue;
            }
            seenDeps.add(depId);
            nextDeps.push(depId === dep.id ? { ...dep } : { ...dep, id: depId });
          }
          if (!changed) continue;
          if (nextDeps.length > 0) item.blockedBy = nextDeps;
          else delete item.blockedBy;
          const redirectNote = buildMergeRedirectNote({ redirected, removedSelf });
          const explicitNote = explicitChangeNoteIds.has(item.id) ? item.latestNote : undefined;
          item.latestNote = combineAutoNote(redirectNote, explicitNote);
          if (!explicitUpdatedIds.has(item.id) && !createdIds.includes(item.id)) {
            item.revision += 1;
            item.updatedAt = now;
          }
          redirectChangedIds.add(item.id);
        }
      }

      // 显式 blockedBy 的引用合法性按整批应用后的结果判断（含同批重开/关闭/新增的编号）。
      const referenceErrors: string[] = [];
      entries.forEach((entry, index) => {
        if (entry.blockedBy === undefined) return;
        const label = `第 ${index + 1} 条`;
        const ownerId = entry.id ?? assignedIds.get(index)!;
        const owner = finalById.get(ownerId)!;
        for (const dep of owner.blockedBy ?? []) {
          if (dep.id === ownerId) {
            referenceErrors.push(`${label}：blockedBy 不能引用自身 ${ownerId}`);
            continue;
          }
          const target = finalById.get(dep.id);
          if (!target) {
            referenceErrors.push(`${label}：blockedBy 引用的需求 ${dep.id} 不存在`);
            continue;
          }
          if (isClosedRequirement(target)) {
            referenceErrors.push(`${label}：blockedBy 引用的需求 ${dep.id} 已关闭（${statusLabel(target.status)}），不能等待它`);
          }
        }
      });
      if (referenceErrors.length) throw validationFailure(doc, referenceErrors);

      // 被等需求关闭 → 自动解除等待者仍携带的对应 blockedBy，并在 latestNote 记一条历史。
      const autoChangedIds = new Set<string>();
      const releasedBy = new Map<string, readonly string[]>();
      for (const item of items) {
        // 已并入项保留原文/历史原样，不参与关闭触发的自动解除改写。
        if (isMergedRequirement(item)) continue;
        if (explicitBlockedIds.has(item.id)) continue;
        if (!item.blockedBy?.length) continue;
        const removed: RemovedDependency[] = [];
        const kept: RequirementBlockedBy[] = [];
        for (const entry of item.blockedBy) {
          const target = finalById.get(entry.id);
          if (target && (target.status === "done" || target.status === "cancelled")) {
            removed.push({ id: target.id, status: target.status });
          } else {
            kept.push({ ...entry });
          }
        }
        if (removed.length === 0) continue;
        if (kept.length > 0) item.blockedBy = kept;
        else delete item.blockedBy;
        const autoNote = buildAutoUnblockNote({ waiterStatus: item.status, removed, remainingIds: kept.map(entry => entry.id) });
        const priorSideNote = (explicitChangeNoteIds.has(item.id) || redirectChangedIds.has(item.id)) ? item.latestNote : undefined;
        item.latestNote = combineAutoNote(autoNote, priorSideNote);
        if (!explicitUpdatedIds.has(item.id) && !redirectChangedIds.has(item.id)) {
          item.revision += 1;
          item.updatedAt = now;
        }
        autoChangedIds.add(item.id);
        if (kept.length === 0) releasedBy.set(item.id, removed.map(entry => entry.id));
      }

      // 循环等待检测：整批最终状态里仍开放的需求及其生效 blockedBy 构成有向图，任一环即整批拒绝。
      const color = new Map<string, 0 | 1 | 2>();
      const stack: string[] = [];
      let cycle: string[] | undefined;
      const visit = (id: string): void => {
        if (cycle) return;
        const current = finalById.get(id);
        if (!current || !isOpenRequirement(current)) return;
        const state = color.get(id) ?? 0;
        if (state === 1) {
          cycle = [...stack.slice(stack.indexOf(id)), id];
          return;
        }
        if (state === 2) return;
        color.set(id, 1);
        stack.push(id);
        for (const dep of current.blockedBy ?? []) {
          const target = finalById.get(dep.id);
          if (target && isOpenRequirement(target)) visit(dep.id);
          if (cycle) break;
        }
        stack.pop();
        color.set(id, 2);
      };
      for (const entry of items) {
        if (!isOpenRequirement(entry)) continue;
        visit(entry.id);
        if (cycle) break;
      }
      if (cycle) throw validationFailure(doc, [`检测到循环等待：${(cycle as string[]).join(" → ")}`]);

      // 派单 240-B（R92）：开工顺序与分批硬约束在此统一判定；任一违反即整批拒绝，此时尚未写盘（零落盘）。
      // 两条约束都在整批最终结果上评估（含同批开工/写明原因/userPriority、同批 batch/area 调整与自动解除）。
      // r3-3：仍持有该 per-agent 串行写事务时，基于最终结果按需获取新鲜后代观察；检查→探查→校验落盘同一串行流。
      let guardObservation = options.guardObservation;
      if (orderRuleNeedsLiveProbe(items, finalById, newlyMarkedInProgressIds)) {
        if (!guardObservation) {
          if (!options.probeGuardObservation) throw new Error("开工顺序校验需要实时后代会话观察，但调用方未提供探查回调");
          guardObservation = await options.probeGuardObservation();
          if (!guardObservation) throw new Error("后代会话探查未返回观察结果，拒绝误按未知放行");
        }
      }
      const orderViolations = collectOrderRuleViolations(items, finalById, newlyMarkedInProgressIds, guardObservation);
      const batchViolations = collectBatchRuleViolations(doc.items, items);
      if (orderViolations.length > 0 || batchViolations.length > 0) throw hardRuleFailure(orderViolations, batchViolations);

      // 派单210 R79：仅把本次真正新产生/改小/解阻/置回 pending 的可推进 pending 候选交给顺序提醒。
      // 未触碰的既有较小 pending 不入集合，避免只给在办大需求补进展时重复轰炸；requirement_list 仍全量评估。
      const candidateChangedIds = new Set<string>();
      for (const item of items) {
        if (item.status !== "pending" || !isAdvanceableRequirement(item, finalById)) continue;
        const before = byId.get(item.id);
        const newlyProduced = before === undefined
          || before.status !== "pending"
          || !isAdvanceableRequirement(before, byId)
          || requirementSizeRank(item) < requirementSizeRank(before);
        if (newlyProduced) candidateChangedIds.add(item.id);
      }
      // 自动解除依赖/合并改指实际写入的等待者也属于本次涉及条目：其所在批次一并纳入分批评估。
      for (const id of [...redirectChangedIds, ...autoChangedIds]) {
        const changedItem = finalById.get(id);
        const batch = typeof changedItem?.batch === "string" ? changedItem.batch.trim() : "";
        if (batch) touchedBatchNames.add(requirementBatchKey(batch));
      }

      // 派单169 追加一：仅对“新增需求”或“首次填写 area”的触发器，返回同 area（忽略大小写/首尾空格）的
      // 其他未完成需求（最多 5 条，按剩余工作量排序）；没有同类则字段不出现，不额外产生提醒。
      let sameArea: RequirementAreaPeer[] | undefined;
      if (areaTriggerIds.size > 0) {
        const areaKeys = new Set<string>();
        for (const id of areaTriggerIds) {
          const key = requirementAreaKey(finalById.get(id)?.area);
          if (key) areaKeys.add(key);
        }
        const peers = items.filter(item =>
          !areaTriggerIds.has(item.id)
          && isOpenRequirement(item)
          && areaKeys.has(requirementAreaKey(item.area)));
        if (peers.length > 0) {
          sameArea = sortRequirements(peers).slice(0, SAME_AREA_LIMIT).map(item => ({
            id: item.id,
            title: item.title,
            status: item.status,
            ...(item.assignees && item.assignees.length > 0 ? { assignees: [...item.assignees] } : {}),
            size: requirementSizeOf(item),
            remaining: item.remaining ?? "",
            batch: item.batch ?? null,
          }));
        }
      }

      // 显式清零归档标记：已归档会话被唤醒直接写入需求时，立即恢复可见状态。
      const next: RequirementSessionDoc = { ...doc, items, nextSeq, updatedAt: now, archivedAt: null };
      await this.store.writeSessionLocked(agentId, next);
      const view = requirementViewOf(next);
      const responseUpdatedIds = [...updatedIds];
      for (const id of [...redirectChangedIds, ...autoChangedIds]) {
        if (!responseUpdatedIds.includes(id) && !createdIds.includes(id)) responseUpdatedIds.push(id);
      }
      const changedIds = new Set<string>([...createdIds, ...responseUpdatedIds]);
      return {
        ok: true,
        createdIds,
        updatedIds: responseUpdatedIds,
        summary: view.summary,
        openIds: openRequirementIds(items),
        next: nextRequirement(items),
        // 派单 169（R66）：只回本次实际改动的条目（精简、按新排序），不再回吐全部未完成条目。
        items: sortRequirements(items).filter(item => changedIds.has(item.id)).map(toRequirementBriefItem),
        // 必要提醒：顺序（本批标 in_progress 或本次产生更小可推进 pending）、分批（本次涉及的冲突 batch）、
        // 依赖已解除可以开工、doneWhen 缺失；最多 3 条，顺序/分批交替优先。
        nudges: computeRequirementNudges(items, { markedInProgressIds, releasedBy, candidateChangedIds, touchedBatchNames }),
        ...(sameArea ? { sameArea } : {}),
      };
    });
  }

  /**
   * agent.turn.after 静默累计停滞轮数（派单 77 R24）：事务内新鲜读，
   * 文档存在且未归档、且有 in_progress 条目时把这些条目的 staleTurns +1（封顶 999）。
   * 不修改 revision、不修改条目与文档的 updatedAt；无 in_progress 或全部已达上限时零写入。
   * 派单 169（R66）：按轮数的停滞提醒已取消，staleTurns 仅作为旧数据兼容读取字段继续静默维护。
   * 绝不向任何会话发消息；错误由调用方按非致命脱敏警告处理。
   */
  bumpStaleTurns(agentId: string): Promise<void> {
    return this.store.transaction(agentId, async () => {
      const doc = await this.store.readSessionLocked(agentId);
      if (!doc || doc.archivedAt !== null) return;
      let changed = false;
      const items = doc.items.map(item => {
        if (item.status !== "in_progress") return { ...item };
        const next = Math.min((item.staleTurns ?? 0) + 1, 999);
        if (next === (item.staleTurns ?? 0)) return { ...item };
        changed = true;
        return { ...item, staleTurns: next };
      });
      if (!changed) return;
      await this.store.writeSessionLocked(agentId, { ...doc, items });
    });
  }

  /**
   * 目标模式联动只读面（派单 77 R24）：当前会话未关闭需求完整条目。
   * 无文档或已归档返回空数组；读取异常向上抛出由接线方安全降级。
   */
  async openItems(agentId: string): Promise<RequirementItem[]> {
    return (await this.itemsSnapshot(agentId)).openItems;
  }

  /** r2-6：需求全集（含 done/cancelled/已并入；归档会话按空处理）——仅供守卫识别曾登记过的子会话，防旧标签回退。 */
  async allItems(agentId: string): Promise<RequirementItem[]> {
    return (await this.itemsSnapshot(agentId)).allItems;
  }

  /**
   * R134 SW-H1：合并读取 open/all 需求与 metadata 快照。
   * - 提供 caller 已有的 metadata（GoalEngine 的权威 refresh 快照）→ 纯解析零 RPC；
   * - 未提供 → 在共享串行事务内仅 refresh 一次，同一快照同时派生 openItems/allItems 与原 metadata。
   * 无文档或归档文档与 openItems/allItems 既有口径一致返回空集合；损坏/归属不符照旧抛出。
   */
  async itemsSnapshot(agentId: string, metadata?: Readonly<Record<string, unknown>> | null): Promise<RequirementItemsSnapshot> {
    const snapshot = metadata === undefined
      ? await this.store.transaction(agentId, () => this.store.readSessionSnapshotLocked(agentId))
      : this.store.parseSessionSnapshot(agentId, metadata);
    const doc = snapshot.doc;
    const items = doc && doc.archivedAt === null ? doc.items : [];
    return {
      openItems: items.filter(isOpenRequirement),
      allItems: items,
      metadata: snapshot.metadata,
    };
  }

  /** agent.turn.before：会话有需求且曾被归档时，清除归档标记（宿主广播后客户端恢复展示）。 */
  resume(agentId: string): Promise<void> {
    return this.store.transaction(agentId, async () => {
      const doc = await this.store.readSessionLocked(agentId);
      if (!doc || doc.archivedAt === null) return;
      const next: RequirementSessionDoc = { ...doc, archivedAt: null };
      await this.store.writeSessionLocked(agentId, next);
    });
  }

  /**
   * agent.archive.after：在串行事务内新鲜读，未归档则写入归档标记（客户端 useAgent
   * 经宿主广播收到 archivedAt 文档后自动收起胶囊）。无文档或已归档时不做冗余写入。
   * 错误由调用方按非致命警告记录，绝不影响会话归档本身。
   */
  async archive(agentId: string): Promise<void> {
    await this.store.transaction(agentId, async () => {
      const doc = await this.store.readSessionLocked(agentId);
      if (doc && doc.archivedAt === null) {
        await this.store.writeSessionLocked(agentId, { ...doc, archivedAt: Date.now() });
      }
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.store.dispose();
  }
}
