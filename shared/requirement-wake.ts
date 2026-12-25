/**
 * 派单 231-乙：需求守卫（空着没人做的需求 → 程序主动唤醒主控）的纯判定核心。
 *
 * 设计目标（与 design-231.md 乙节一一对应）：
 *  - 输入全部是已经观测/归一化的事实：需求条目、所有已探查主机的子会话快照、主机覆盖度、
 *    主控目标状态、本轮主控自己处理过的需求编号、上一轮持久化的提醒指纹。
 *  - 输出是确定性判定：每条需求的状态、空着需求集合、指纹、是否应提醒以及提醒正文。
 *  - 本文件零 I/O、零定时器、零随机数、零时钟依赖；同一输入永远得到同一输出。
 *  - 不直接读宿主，也不发送消息：探针、持久化、去重写入与投递由服务端适配层复用现有能力完成。
 *
 * 唯一权威复用边界：
 *  - 「未关闭 / 非 waiting / 有效 blockedBy」由适配层调用 shared/requirements.ts 的
 *    isOpenRequirement / effectiveBlockedBy 后，以归一化 facts 传入（本文件不复制排序/阻塞算法）。
 *  - requirement 标签解析规则由本文件唯一导出，适配层只负责把宿主 labels 原样传入。
 *  - 提醒投递复用 GoalEngine 的唯一发送出口与 R57 待发确认协议；本文件只产出正文与指纹。
 */

export const REQUIREMENT_LABEL_KEY = "requirement";
/** 主控回应「暂不开工」时写入 requirement_upsert.changeNote（落盘 latestNote）的固定前缀。 */
export const REQUIREMENT_WAKE_DEFER_PREFIX = "暂不开工：";
/** 提醒消息 messageId 命名空间：属于本插件通知（非 user / 非自动续跑 goal-continue/goal-relay / 非 choices）。 */
export const REQUIREMENT_WAKE_MESSAGE_PREFIX = "session-workbench:goal-requirement-wake:";
/** 等待子会话期间专用一次性提醒的 action 名（非目标续跑托管动作）。 */
export const REQUIREMENT_WAKE_ACTION = "goal-requirement-wake";
/** 唯一身份判定：只看受管前缀，不把 choices/续跑/接力误认成守卫提醒。 */
export function isRequirementWakeMessageId(messageId: unknown): messageId is string {
  return typeof messageId === "string" && messageId.startsWith(REQUIREMENT_WAKE_MESSAGE_PREFIX);
}
/** 运行中（有人在做）的子会话状态：与现有 server/goal/remote-probe.ts 的 running/initializing 口径一致。 */
export const ACTIVE_CHILD_STATUSES: ReadonlySet<string> = new Set(["running", "initializing"]);
/** R92.3：同一组空着事实累计最多提醒次数（送达后计数；第 4 次起静默到事实变化）。 */
export const REQUIREMENT_WAKE_MAX_REMINDERS = 3;

// ---------------------------------------------------------------------------
// R126：SW 可推进需求投影（供 CHO 跨主机调度读取）+ CHO 租约接管（只让位 empty_requirements）
// ---------------------------------------------------------------------------

/** SW 发布投影的 agent.metadata 顶层键（值整体替换本键，宿主按顶层键合并，不触碰其他插件键）。 */
export const REQUIREMENT_WAKE_PROJECTION_METADATA_KEY = "session-workbench-requirement-wake";
/** CHO 将来写入的租约 agent.metadata 顶层键（SW 只读当前快照，不新增 RPC）。 */
export const REQUIREMENT_WAKE_LEASE_METADATA_KEY = "cross-host-orchestrator-requirement-wake-lease";
/** 投影 schema（版本随协议演进只升不降；CHO 严格匹配才消费）。 */
export const REQUIREMENT_WAKE_PROJECTION_SCHEMA = "session-workbench-requirement-wake/v1";
/** 租约 schema（CHO R124 写侧必须逐字匹配）。 */
export const REQUIREMENT_WAKE_LEASE_SCHEMA = "cross-host-orchestrator-requirement-wake-lease/v1";
/** 双方互认的接管能力令牌：投影声明 SW 支持让位；租约必须包含才可抑制 SW 的空着提醒。 */
export const REQUIREMENT_WAKE_SUPPRESS_CAPABILITY = "suppress_empty_requirements";
/** SW 投影声明的能力集合（允许 CHO 在写入租约前确认对端支持接管）。 */
export const REQUIREMENT_WAKE_PROJECTION_CAPABILITIES: readonly string[] = Object.freeze([
  "requirement_wake_projection",
  REQUIREMENT_WAKE_SUPPRESS_CAPABILITY,
]);
/** 投影有效期（自 publishedAt 起）；仅用于 CHO 判断 SW 发布事实的新鲜度。 */
export const REQUIREMENT_WAKE_PROJECTION_TTL_MS = 15 * 60_000;
/** 距 validUntil 不足该余量即视为“接近 validUntil”，下一次既有评估时续写；不额外常驻轮询。 */
export const REQUIREMENT_WAKE_PROJECTION_REFRESH_MARGIN_MS = 60_000;
/** 租约 ttlMs 的集中上限：超过即视为损坏（fail-closed 回到 SW 现有空着提醒）。 */
export const REQUIREMENT_WAKE_LEASE_MAX_TTL_MS = 5 * 60_000;
/** 租约到期后的复查余量：唯一调度器在 leaseUntil + 该余量唤醒重读 metadata。 */
export const REQUIREMENT_WAKE_LEASE_EXPIRY_MARGIN_MS = 1_000;
/** 允许的时钟偏差上限：heartbeatAt 超过 now + 该值视为异常未来时间，按无接管处理。 */
export const REQUIREMENT_WAKE_LEASE_MAX_FUTURE_SKEW_MS = 5_000;

export type RequirementWakeStatus = "pending" | "in_progress" | "waiting" | "done" | "cancelled";

/** 一条需求的归一化事实（适配层由 RequirementItem + effectiveBlockedBy 构造）。 */
export interface RequirementWakeItemFact {
  id: string;
  title: string;
  status: RequirementWakeStatus;
  /** 已并入其他需求时非空（存储层 status=cancelled + mergedInto）。 */
  mergedInto?: string;
  /** 生效中的阻塞依赖编号（= effectiveBlockedBy(item, byId).map(e => e.id)）；无则为空数组。 */
  effectiveBlockedBy: readonly string[];
  /** requirement_upsert.changeNote 落盘的最近说明；暂不开工原因以 REQUIREMENT_WAKE_DEFER_PREFIX 开头。 */
  latestNote?: string;
  /** 条目修订号：仅数据版本号；r2-10 起不参与稳定语义指纹（重写同值不刷新提醒预算）。 */
  revision: number;
  /** 剩余工作量（未填按 medium）；仅作为稳定语义指纹的实质事实之一，不参与状态判定。 */
  size?: "small" | "medium" | "large";
  /** 还差什么（仅展示/诊断事实；不参与守卫判定与稳定语义指纹，重写同值不刷新预算）。 */
  remaining?: string;
  /**
   * R91 归属登记：登记到本需求的运行中子会话 agentId（完整 UUID，适配层取存储的 assignees）。
   * 运行中子会话只要被登记到任一未关闭需求，就以登记为准并忽略其旧标签；未登记才按标签算。
   */
  assignees?: readonly string[];
  /**
   * R112：waiting 可选精准绑定的待确认卡片编号。提供时该卡必须仍在 activeChoiceCardIds；
   * 缺省（旧数据/未绑定）时只要求当前会话至少有一张活跃待确认卡片。
   */
  waitingCardId?: string;
}

/** 一个被探到的子会话（本机或远端）；labels 为宿主原样返回的字符串字典。 */
export interface RequirementWakeChildFact {
  /** 本机用 "self"，远端用 hosts 目录的 serverId；用于列表展示与排序，不参与是否覆盖的推断。 */
  hostId: string;
  /** 主机展示名（远端 hosts 目录 label；本机可为空）；仅用于展示与稳定指纹。 */
  hostLabel?: string | null;
  agentId: string;
  /** 宿主原生状态：running / initializing / idle / closed / error 等。 */
  status: string;
  labels?: Readonly<Record<string, string>> | null;
  /** 可选展示标题（探针若带回则用于未归属提示；不参与判定）。 */
  title?: string | null;
}

export type RequirementWakeRemoteProbeStatus = "complete" | "offline" | "failed";

export interface RequirementWakeRemoteFact {
  serverId: string;
  label?: string | null;
  status: RequirementWakeRemoteProbeStatus;
}

/** 探查覆盖度：只有目录读取成功、本机完整、每个启用的远端主机都 online 且分页完整，才算完整。 */
export interface RequirementWakeObservation {
  directoryOk: boolean;
  localComplete: boolean;
  localError?: string;
  remotes: readonly RequirementWakeRemoteFact[];
  /** R91-r2：后代 BFS 触碰最大深度或最大后代数上限 → 覆盖不完整（不当作完整事实）。 */
  descendantLimitExceeded?: boolean;
}

export interface RequirementWakeGoalFact {
  /** goalVisible(doc)：active 且未归档。 */
  visible: boolean;
  paused?: boolean;
  /** 已落盘终态阻碍（user_stopped/no_progress/unrecoverable/too_frequent/retry_exhausted）或等价不可续跑事实。 */
  stopped?: boolean;
  lastTurnOutcome?: "completed" | "failed" | "canceled" | "unknown" | null;
}

export interface RequirementWakeFacts {
  goal: RequirementWakeGoalFact;
  /** 主控会话当前可被投递：宿主快照 status 为 idle/closed 且没有新一轮在跑（running/initializing/nextTurnPending 均 false）。 */
  main: { settled: boolean };
  turn: {
    /** 本次判定是否对应主控一轮「正常完成」（outcome kind === completed，非 failed/canceled/recovered 推断）。 */
    endedNormally: boolean;
    /** 主控自己在最近这一轮改过或新建的需求编号（适配层用回合前后 revision 基线求得）。 */
    handledRequirementIds: readonly string[];
    /** R92.3：本次「正常结束」对应的主控回合标识（goal.lastTurn.turnId）；用于区分同一回合重复评估与又正常结束的新一轮。 */
    turnId?: string | null;
  };
  /** 真实用户刚刚发来消息/有用户消息待处理：提醒必须让位，不得抢占或打断用户回合。 */
  user: { justMessaged: boolean };
  requirements: readonly RequirementWakeItemFact[];
  /**
   * R112：当前会话活跃待确认卡片编号（同一 agent.metadata 经 shared/choices.ts
   * listActiveChoiceCardIds(metadata, now) 唯一权威提取，零额外 RPC）。仅 deriveChoiceCardView
   * canonical state === "awaiting" 的卡计入；空数组表示顶部「待确认」胶囊已熄灭。
   * 兼容旧调用/未提供时按空数组（无活跃卡）处理。
   */
  activeChoiceCardIds?: readonly string[];
  children: readonly RequirementWakeChildFact[];
  observation: RequirementWakeObservation;
  /**
   * R126：CHO 有效租约接管时由适配层传 true——只让位 empty_requirements（空着段），
   * waiting_without_card 段、用户优先/去重/观测不完整等既有护栏全部不变。
   * 缺省 false：无租约行为与历史完全一致。
   */
  suppressEmptyRequirements?: boolean;
  previous: {
    /** 上次已确认送达的提醒所对应的空着事实指纹；重启后由目标持久文档恢复。 */
    remindedFingerprint: string | null;
    /** 已落盘但尚未确认送达的提醒指纹（重启恢复中）：与当前事实相同则不另起新提醒，由投递层续传。 */
    pendingFingerprint?: string | null;
    /** 有界重试耗尽/过期后放弃的同事实指纹：不再自动重建提醒，直至事实变化或正常离开空着态清空。 */
    abandonedFingerprint?: string | null;
    /** R92.3：上次确认送达的提醒所对应的已提醒次数（1..3）；旧文档缺省按已提醒 1 次兼容。 */
    remindedCount?: number | null;
    /** R92.3：上次确认送达的提醒发生在哪个主控回合之后（持久化；与当前 turnId 相同表示同一回合重复评估）。 */
    remindedTurnId?: string | null;
  };
}

export type RequirementWakeItemState =
  | "closed"
  | "waiting_user"
  | "waiting_without_card"
  | "blocked"
  | "busy"
  | "main_handled"
  | "deferred"
  | "unknown"
  | "empty";

export interface RequirementWakeVerdict {
  id: string;
  title: string;
  status: RequirementWakeStatus;
  state: RequirementWakeItemState;
  /** 是否因「引用的会话已结束」导致暂不开工原因失效（仅原因过期时为 true）。 */
  reasonExpired: boolean;
  /** 仍在运行且带该需求标签的子会话 agentId（busy 时非空）。 */
  activeChildIds: string[];
  /** 暂不开工原因引用的会话 agentId（按出现顺序去重）。 */
  referencedSessionIds: string[];
  /** 真正已失效的引用会话 ID：观测为非运行，或覆盖完整探查时已从快照消失（不含仍在运行的引用会话）。 */
  expiredSessionIds: string[];
  /** R112：waiting 条目显式绑定的待确认卡编号（未绑定/非 waiting 不出现）。 */
  waitingCardId?: string;
}

export interface RequirementWakeUnassignedChild {
  hostId: string;
  /** 主机展示名（远端 hosts 目录 label；本机为空/缺省）。 */
  hostLabel?: string | null;
  agentId: string;
  status: string;
  title: string | null;
}

export type RequirementWakeAction = "remind" | "silent" | "yield_user" | "inactive";

export type RequirementWakeReason =
  | "empty_requirements"
  | "waiting_without_card"
  | "empty_requirements_yielded_to_cho"
  | "dedup_same_facts"
  | "abandoned_same_facts"
  | "already_pending"
  | "no_empty"
  | "observation_incomplete"
  | "user_just_messaged"
  | "goal_inactive"
  | "turn_not_normal"
  | "main_not_settled";

export interface RequirementWakeDecision {
  action: RequirementWakeAction;
  reason: RequirementWakeReason;
  /** 按 R 编号数值顺序排列的全部需求判定（含非空着状态，供日志/测试/诊断）。 */
  verdicts: RequirementWakeVerdict[];
  /** 本次可确认空着的需求编号（已排序）。 */
  emptyIds: string[];
  /** R112：本次确认为待确认失联（waiting_without_card）的需求编号（已排序）。 */
  waitingWithoutCardIds: string[];
  /** 因探针覆盖不完整而记未知的需求编号（已排序）；既不是空着也不是有人在做。 */
  unknownIds: string[];
  /** 运行中但未带 requirement 标签的子会话（按 hostId、agentId 排序）；仅提示，不阻塞任何需求。 */
  unassignedRunningChildren: RequirementWakeUnassignedChild[];
  /** 仅有空着需求时非空的规范事实指纹（sha256 前 16 位）。 */
  fingerprint: string | null;
  /**
   * R126 原始需求事实（绝不从“是否会提醒”反推）：严格等于 coverageComplete && emptyIds.length > 0。
   * 观测不完整时为 null（未知），不得冒充 false。即使进入 inactive/yield_user/去重/待发/放弃/租约让位，
   * 该字段仍是本次完整判定得到的原始空着事实，供 CHO 在 SW 让位后继续看到工作。
   */
  hasDispatchableWork: boolean | null;
  /**
   * R126：忽略 CHO 抑制时，本次完整判定是否本会发空着提醒（即原判定 action==="remind" 且 emptyIds 非空）。
   * 供 CHO 尊重主控回合、真实用户消息、去重/放弃/待发门槛与暂停/停止状态。
   */
  emptyWakeEligible: boolean;
  /**
   * R126：本次判定确实因有效租约让位了空着段（纯空着 → silent/empty_requirements_yielded_to_cho；
   * 空着+waiting 同组 → remind/waiting_without_card 且正文仅 waiting 段）。适配层据此把 leaseUntil 纳入唯一调度器。
   */
  emptyRequirementsSuppressed?: boolean;
  /**
   * r3-2/r4 + R117 S02：持久化的旧字段（remindedFingerprint / pending.fingerprint / abandonedFingerprint）中至少一项
   * 命中当前同一组事实的旧指纹且不同于当前指纹（纯空着 v0.5.9 v1→v2，或 v0.6.3 含失联旧 v3→当前 v4）；
   * 引擎据此静默原位迁移对应字段为当前指纹。
   */
  legacyFingerprintMatched?: boolean;
  /** r4 + R117 S02：细粒度迁移指示——哪些旧字段各自命中了旧指纹（v1 或 v3；可同时多项）。 */
  legacyRemindedFingerprintMatched?: boolean;
  legacyPendingFingerprintMatched?: boolean;
  legacyAbandonedFingerprintMatched?: boolean;
  /** 供适配层持久化的下一次「已提醒指纹」：remind→新指纹；已知事实回到非空着→null；未知/让位/未生效→保持不变。 */
  nextRememberedFingerprint: string | null;
  /**
   * R92.3：本次判定后应持久化的已提醒次数：remind→送达后累计次数（同一事实组 1→2→3）；silent→保留的当前次数；
   * 已知事实离开空着态→0；未知/让位/未生效→保持不变。
   */
  nextRemindedCount: number;
  /** 仅 action==="remind" 时存在的提醒正文。 */
  text?: string;
  /**
   * R126 r2：`text` 的结构化段组成（由判定/渲染过程显式产生，绝不从自然语言正文做子串猜测）。
   * 仅 action==="remind" 的载荷可能有段；空着段与 waiting 段可同时为 true。
   */
  textHasEmptySegment: boolean;
  textHasWaitingSegment: boolean;
  /**
   * R126 r2：同一组事实独立渲染的 waiting-only 提醒正文（不依赖 `text`，禁止从拼好的正文反拆）。
   * 只要实时事实 waitingWithoutCardIds 非空即存在（即使 raw 判定因 already_pending/inactive 未产出正文，渲染器也独立同源生成）；
   * 即使需求标题含空着抬头/未归属字面量也逐字节保留。r3 旧格式 pending 重判迁移直接使用，绝不从旧正文反拆。
   */
  waitingOnlyText?: string;
}

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function oneLine(text: string): string {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function shortId(agentId: string): string {
  return agentId.length > 8 ? agentId.slice(0, 8) : agentId;
}

/** R2 在 R10 前；非 R编号 按字符串比较；保持与 shared/requirements.ts compareRequirementIds 一致。 */
function compareIds(a: string, b: string): number {
  const ma = /^R(\d+)$/.exec(a);
  const mb = /^R(\d+)$/.exec(b);
  if (ma && mb) {
    const diff = Number(ma[1]) - Number(mb[1]);
    if (diff !== 0) return diff;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 解析 create_agent labels 里的 requirement 值：ASCII 逗号分隔，去首尾空白、去空项、去重保序。
 * 例：{ requirement: " R83 , R84,R83," } → ["R83","R84"]。
 */
export function parseRequirementLabels(labels: Readonly<Record<string, string>> | null | undefined): string[] {
  const raw = labels?.[REQUIREMENT_LABEL_KEY];
  if (typeof raw !== "string") return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

export function isActiveChildStatus(status: unknown): boolean {
  return typeof status === "string" && ACTIVE_CHILD_STATUSES.has(status.toLowerCase());
}

export interface ParsedDeferReason {
  /** 去掉前缀后的原因正文。 */
  reason: string;
  /** 原因正文中出现的完整会话 UUID（小写、去重保序）。 */
  sessionIds: string[];
}

/**
 * 解析 latestNote 里的暂不开工原因（顺序硬约束与守卫共用的唯一权威解析）：
 * - 原因位于开头：`暂不开工：…` / `暂不开工: …`；
 * - 或位于系统自动注记分隔符之后：`… 本次说明：暂不开工：…`（支持多段自动注记串联，取最后一个有效原因段）；
 * - 前缀后正文为空返回 null；UUID 只从原因正文提取（小写去重保序），自动注记里的编号不算引用会话。
 */
export function parseDeferReason(latestNote: string | null | undefined): ParsedDeferReason | null {
  if (typeof latestNote !== "string") return null;
  const trimmed = latestNote.trim();
  const stripPrefix = (text: string): string | null => {
    if (text.startsWith(REQUIREMENT_WAKE_DEFER_PREFIX)) return text.slice(REQUIREMENT_WAKE_DEFER_PREFIX.length);
    if (text.startsWith("暂不开工:")) return text.slice("暂不开工:".length);
    return null;
  };
  let rest = stripPrefix(trimmed);
  if (rest === null) {
    const separator = "本次说明：";
    let from = 0;
    for (;;) {
      const index = trimmed.indexOf(separator, from);
      if (index < 0) break;
      const after = trimmed.slice(index + separator.length).trimStart();
      const candidate = stripPrefix(after);
      if (candidate !== null && candidate.trim().length > 0) rest = candidate;
      from = index + separator.length;
    }
  }
  if (rest === null) return null;
  const reason = rest.trim();
  if (!reason) return null;
  const sessionIds: string[] = [];
  const seen = new Set<string>();
  UUID_PATTERN.lastIndex = 0;
  for (const match of reason.matchAll(UUID_PATTERN)) {
    const id = match[0].toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    sessionIds.push(id);
  }
  return { reason, sessionIds };
}

export function isObservationComplete(observation: RequirementWakeObservation | null | undefined): boolean {
  if (!observation) return false;
  if (observation.descendantLimitExceeded === true) return false;
  if (observation.directoryOk !== true || observation.localComplete !== true) return false;
  return (observation.remotes ?? []).every(remote => remote.status === "complete");
}

/** 零依赖 UTF-8 编码（shared 模块会进入插件客户端/宿主共享 bundle，禁止导入 node:*）。 */
function utf8Bytes(text: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      } else {
        // 未配对高代理项：按 WHATWG UTF-8 / TextEncoder 替换为 U+FFFD，而非编码原始代理值。
        code = 0xfffd;
      }
    } else if (code >= 0xd800 && code <= 0xdfff) {
      // 孤立低代理项同样替换为 U+FFFD。
      code = 0xfffd;
    }
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  return out;
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;

/** 纯 JS SHA-256（零 node:* 依赖；仅用于确定性事实指纹，哈希细节由固定向量测试锁定）。 */
export function sha256Hex(text: string): string {
  const bytes = utf8Bytes(text);
  const bitLength = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const high = Math.floor(bitLength / 0x100000000);
  const low = bitLength >>> 0;
  bytes.push((high >>> 24) & 0xff, (high >>> 16) & 0xff, (high >>> 8) & 0xff, high & 0xff);
  bytes.push((low >>> 24) & 0xff, (low >>> 16) & 0xff, (low >>> 8) & 0xff, low & 0xff);
  const hash = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Uint32Array(64);
  const rotr = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits));
  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      w[i] = ((bytes[j]! << 24) | (bytes[j + 1]! << 16) | (bytes[j + 2]! << 8) | bytes[j + 3]!) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = hash as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    hash[0] = (hash[0]! + a) >>> 0; hash[1] = (hash[1]! + b) >>> 0; hash[2] = (hash[2]! + c) >>> 0; hash[3] = (hash[3]! + d) >>> 0;
    hash[4] = (hash[4]! + e) >>> 0; hash[5] = (hash[5]! + f) >>> 0; hash[6] = (hash[6]! + g) >>> 0; hash[7] = (hash[7]! + h) >>> 0;
  }
  return hash.map(value => (value >>> 0).toString(16).padStart(8, "0")).join("");
}

/**
 * R92.3-r2（建议 10）：稳定语义指纹输入。revision 字段即使传入也被忽略——每次显式 upsert 都会递增它，
 * 把 revision 纳入指纹会让「重写同值」刷新 3 次预算；只纳入影响守卫判断的实质事实。
 */
export interface RequirementWakeFingerprintFact {
  id: string;
  status: string;
  /** 兼容旧调用/类型：revision 不参与指纹。 */
  revision?: number;
  size?: string;
  effectiveBlockedBy?: readonly string[];
  assignees?: readonly string[];
  /** 空着条目当前原因状态：none / expired（valid/unresolved 条目本就不会进入空着集合）。 */
  reasonState?: string;
  expiredSessionIds?: readonly string[];
}

export interface RequirementWakeFingerprintUnassigned {
  hostId: string;
  agentId: string;
  /** 以下展示字段保留在类型中兼容调用方，但不参与提醒预算指纹（r3-4）。 */
  status: string;
  title?: string | null;
  hostLabel?: string | null;
}

function normalizedSizeForFingerprint(size: unknown): string {
  return size === "small" || size === "medium" || size === "large" ? size : "medium";
}

function normalizedIdSet(values: readonly string[] | undefined, lowerCase: boolean): string {
  const set = new Set<string>();
  for (const raw of values ?? []) {
    if (typeof raw !== "string") continue;
    const value = lowerCase ? raw.trim().toLowerCase() : raw.trim();
    if (value) set.add(value);
  }
  return [...set].sort().join(",");
}

function canonicalWakeFingerprintBase(
  empty: readonly RequirementWakeFingerprintFact[],
  unassigned: readonly RequirementWakeFingerprintUnassigned[],
): { items: unknown[]; unassignedCanonical: Array<[string, string]> } {
  const items = [...empty].sort((a, b) => compareIds(a.id, b.id)).map(item => [
    item.id,
    item.status,
    normalizedSizeForFingerprint(item.size),
    normalizedIdSet(item.effectiveBlockedBy, false),
    normalizedIdSet(item.assignees, true),
    typeof item.reasonState === "string" && item.reasonState.length > 0 ? item.reasonState : "none",
    normalizedIdSet(item.expiredSessionIds, true),
  ]);
  const unassignedByIdentity = new Map<string, [string, string]>();
  for (const child of unassigned) {
    const hostId = String(child.hostId ?? "").trim();
    const agentId = String(child.agentId ?? "").trim();
    if (!hostId || !agentId) continue;
    unassignedByIdentity.set(`${hostId}\u0000${agentId}`, [hostId, agentId]);
  }
  const unassignedCanonical = [...unassignedByIdentity.values()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return { items, unassignedCanonical };
}

function waitingWithoutCardTokensV4(
  waitingWithoutCard: readonly (Pick<RequirementWakeItemFact, "id"> & { waitingCardId?: unknown; revision?: number })[],
): string[] {
  return [...waitingWithoutCard]
    .sort((a, b) => compareIds(a.id, b.id))
    .map(item => {
      const boundCardId = typeof item.waitingCardId === "string" ? item.waitingCardId.trim() : "";
      const binding = boundCardId.length > 0 ? `bound:${sha256Hex(boundCardId).slice(0, 16)}` : "unbound";
      return `waiting_without_card:${item.id}:${binding}`;
    });
}

/**
 * 守卫事实唯一稳定语义指纹（不含 revision，严格 JSON 规范化防拼接歧义）：
 * - 空着需求集合：id、状态、剩余量 size（缺省 medium）、effectiveBlockedBy、assignees、原因状态及失效引用集合；
 * - 未归属运行中会话集合：仅稳定身份 hostId + agentId（r3-4：标题自动生成/远端改名/hostLabel/status 抖动不刷新预算）。
 * 无实质变化的重复 upsert（只改 revision/标题/普通进展备注等）指纹不变，不刷新提醒预算；
 * 实质事实变化产生新事实组，允许重新从第 1 次提醒。
 */
export function buildRequirementWakeFingerprint(
  empty: readonly RequirementWakeFingerprintFact[],
  unassigned: readonly RequirementWakeFingerprintUnassigned[] = [],
  waitingWithoutCard: readonly (Pick<RequirementWakeItemFact, "id"> & { waitingCardId?: unknown; revision?: number })[] = [],
): string | null {
  if (empty.length === 0 && waitingWithoutCard.length === 0) return null;
  const { items, unassignedCanonical } = canonicalWakeFingerprintBase(empty, unassigned);
  if (waitingWithoutCard.length === 0) {
    // 仅空着/未归属事实：字节级保持既有 v2 指纹，既有去重与 v1 迁移不受 R112 影响。
    return sha256Hex(JSON.stringify({ v: 2, items, unassigned: unassignedCanonical })).slice(0, 16);
  }
  // R112 + R117 Y-01 + R117 复审 S02：空着 + 待确认失联同组时使用扩展稳定指纹 v4（协议版本独立于旧 v3）。
  // 空着条目继续使用不含 revision 的 v2 语义事实；
  // 失联条目只编码纯语义事实：id + 绑定状态（unbound / bound:<waitingCardId 稳定摘要>），绝不含全量写盘版本号
  // revision。普通改标题/remaining/changeNote 或自动解除依赖导致 revision+1 均保持同一事实组与提醒预算；
  // 真正从失联未绑定变绑定、换绑另一张卡才视为语义变化开新组。摘要不进入展示正文。v4 与 v0.6.3 旧 v3
  // 的协议标记/公式均不同，旧落盘 v3 仅经下方 legacy 匹配识别迁移，绝不与新指纹混用。
  return sha256Hex(JSON.stringify({
    v: 4,
    items,
    unassigned: unassignedCanonical,
    waitingWithoutCard: waitingWithoutCardTokensV4(waitingWithoutCard),
  })).slice(0, 16);
}

/** 兼容入口：仅空着条目的稳定语义指纹（tests/适配层可直接使用）；revision 不参与。 */
export function fingerprintEmptyFacts(empty: readonly RequirementWakeFingerprintFact[]): string | null {
  return buildRequirementWakeFingerprint(empty, []);
}

/**
 * R112 + R117 S02：空着需求 + 待确认失联（waiting_without_card）合并稳定指纹入口（v4 协议）。
 * 仅空着时与 v2 fingerprintEmptyFacts 完全一致；失联条目使用纯语义 token
 * waiting_without_card:id:unbound 或 waiting_without_card:id:bound:<sha256(waitingCardId) 前16位>，不含 revision。
 */
export function fingerprintRequirementWakeFacts(
  empty: readonly RequirementWakeFingerprintFact[],
  waitingWithoutCard: readonly (Pick<RequirementWakeItemFact, "id"> & { waitingCardId?: unknown; revision?: number })[] = [],
): string | null {
  return buildRequirementWakeFingerprint(empty, [], waitingWithoutCard);
}

/**
 * r3-2：保留 v0.5.9 已落盘旧版 v1 指纹公式（空着项按编号数值序，`id:status:revision` 以 `|` 连接，sha256 前16位）。
 * 仅用于识别/迁移旧文档已送达指纹，不用于生成新提醒预算指纹。示例：R83/in_progress/rev2 → 980148b9fb7e728e。
 */
export function fingerprintEmptyFactsV1(empty: readonly Pick<RequirementWakeItemFact, "id" | "status" | "revision">[]): string | null {
  if (empty.length === 0) return null;
  const ordered = [...empty].sort((a, b) => compareIds(a.id, b.id));
  return sha256Hex(ordered.map(item => `${item.id}:${item.status}:${item.revision}`).join("|")).slice(0, 16);
}

/**
 * r4：v0.5.9 v1 旧指纹统一匹配辅助。持久旧值必须非空、当前 v2/v1 指纹均存在、旧值 !== 当前 v2 且 === 当前空着项 v1；
 * 同时用于 remindedFingerprint、pending.fingerprint、abandonedFingerprint，避免同构字段各自遗漏或规则漂移。
 */
export function matchesLegacyWakeFingerprintV1(
  stored: string | null | undefined,
  currentV2: string | null | undefined,
  currentV1: string | null | undefined,
): boolean {
  return typeof stored === "string" && stored.length > 0
    && typeof currentV2 === "string" && currentV2.length > 0
    && typeof currentV1 === "string" && currentV1.length > 0
    && stored !== currentV2
    && stored === currentV1;
}

/**
 * R117 复审 S02：保留 v0.6.3 曾真实落盘的旧版 v3 指纹公式（协议标记 v:3；失联 token 为
 * `waiting_without_card:<id>:<revision>`，revision 非有限数按 0）。仅用于识别/迁移 v0.6.3 的
 * remindedFingerprint/pending.fingerprint/abandonedFingerprint 到当前 v4，不用于生成新提醒预算指纹。
 * 仅含待确认失联条目时旧版才走 v3 分支；未提供失联（纯空着/未归属）返回 null，那段旧版仍为 v2。
 * 真实向量：失联 R2/rev3（无空着/未归属）→ d7f9cb0691d3dd6a；当前同事实 v4 → bf017c23cea3afc4。
 */
export function fingerprintRequirementWakeFactsLegacyV3(
  empty: readonly RequirementWakeFingerprintFact[],
  unassigned: readonly RequirementWakeFingerprintUnassigned[] = [],
  waitingWithoutCard: readonly (Pick<RequirementWakeItemFact, "id"> & { revision?: number })[] = [],
): string | null {
  if (waitingWithoutCard.length === 0) return null;
  const { items, unassignedCanonical } = canonicalWakeFingerprintBase(empty, unassigned);
  const waitingWithoutCardCanonical = [...waitingWithoutCard]
    .sort((a, b) => compareIds(a.id, b.id))
    .map(item => `waiting_without_card:${item.id}:${Number.isFinite(item.revision) ? item.revision : 0}`);
  return sha256Hex(JSON.stringify({
    v: 3,
    items,
    unassigned: unassignedCanonical,
    waitingWithoutCard: waitingWithoutCardCanonical,
  })).slice(0, 16);
}

/**
 * R117 复审 S02：v0.6.3 旧 v3 → 当前 v4 统一匹配辅助。与 v1 匹配同构：持久旧值必须非空且严格等于
 * 由当前事实复算出的旧 v3，并不同于当前 v4；同时用于 reminded/pending/abandoned 三字段。
 */
export function matchesLegacyWakeFingerprintV3(
  stored: string | null | undefined,
  currentV4: string | null | undefined,
  currentLegacyV3: string | null | undefined,
): boolean {
  return typeof stored === "string" && stored.length > 0
    && typeof currentV4 === "string" && currentV4.length > 0
    && typeof currentLegacyV3 === "string" && currentLegacyV3.length > 0
    && stored !== currentV4
    && stored === currentLegacyV3;
}

function normalizedAgentKey(agentId: string): string {
  return String(agentId ?? "").trim().toLowerCase();
}

/** 与 verdictFor 的 closed 判定同口径：已并入或 done/cancelled 都算已关闭。 */
function isClosedItemFact(item: RequirementWakeItemFact): boolean {
  return (typeof item.mergedInto === "string" && item.mergedInto.trim().length > 0)
    || item.status === "done" || item.status === "cancelled";
}

type ActiveChildCoverage = Map<RequirementWakeChildFact, ReadonlySet<string>>;

/**
 * R91 覆盖判定：运行中（running/initializing）的子会话——
 * 1) 只要在任意需求（含 done/cancelled 与 mergedInto 已并入历史）的 assignees 中出现过，就严禁回退读取旧标签；
 *    它只覆盖那些仍未关闭且登记了它的需求（登记多条未关闭即同时覆盖多条）；若其登记的需求均已关闭/并入，
 *    覆盖集为空 → 归入「未归属/待改派」点名提醒；
 * 2) 从未被任何需求登记过时，才按 requirement 标签算，且标签只对仍存在且未关闭的需求生效（写错/指向已关闭不覆盖）；
 * 3) 非运行中状态（idle/closed/error 等）不进入覆盖表，会话结束后不再算有人在做；登记本身保留在需求上。
 */
function computeActiveChildCoverage(requirements: readonly RequirementWakeItemFact[], children: readonly RequirementWakeChildFact[]): ActiveChildCoverage {
  const openItems = requirements.filter(item => !isClosedItemFact(item));
  const openIds = new Set(openItems.map(item => item.id));
  const assigneesByRequirement = new Map<string, Set<string>>();
  // 登记指纹覆盖全部需求（含已关闭/已并入）：出现过的 agentId 永久失去「回退读旧标签」资格。
  const everRegisteredAgents = new Set<string>();
  for (const item of requirements) {
    if (!Array.isArray(item.assignees) || item.assignees.length === 0) continue;
    const keys = new Set<string>();
    for (const raw of item.assignees) {
      if (typeof raw === "string" && raw.trim()) keys.add(normalizedAgentKey(raw));
    }
    for (const key of keys) everRegisteredAgents.add(key);
    if (keys.size > 0 && !isClosedItemFact(item)) assigneesByRequirement.set(item.id, keys);
  }
  const coverage: ActiveChildCoverage = new Map();
  for (const child of children) {
    if (!isActiveChildStatus(child.status)) continue;
    const childKey = normalizedAgentKey(child.agentId);
    const registered = childKey
      ? openItems.filter(item => assigneesByRequirement.get(item.id)?.has(childKey) === true).map(item => item.id)
      : [];
    if (childKey && everRegisteredAgents.has(childKey)) {
      // 登记过（即使登记所在需求都已关闭/并入）：绝不回退旧标签；仅覆盖仍未关闭且登记它的需求，可能为空。
      coverage.set(child, new Set(registered));
      continue;
    }
    coverage.set(child, new Set(parseRequirementLabels(child.labels).filter(token => openIds.has(token))));
  }
  return coverage;
}

function findActiveChildrenFor(requirementId: string, children: readonly RequirementWakeChildFact[], coverage: ActiveChildCoverage): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const child of children) {
    if (coverage.get(child)?.has(requirementId) !== true) continue;
    const key = child.agentId;
    if (seen.has(key)) continue;
    seen.add(key);
    ids.push(child.agentId);
  }
  return ids.sort();
}

function childStatusOf(agentId: string, children: readonly RequirementWakeChildFact[]): "active" | "inactive" | "missing" {
  const wanted = agentId.toLowerCase();
  let observed = false;
  for (const child of children) {
    if (String(child.agentId).toLowerCase() !== wanted) continue;
    observed = true;
    if (isActiveChildStatus(child.status)) return "active";
  }
  return observed ? "inactive" : "missing";
}

export interface RequirementDeferReasonEvaluation {
  state: "none" | "valid" | "expired" | "unresolved";
  parsed: ParsedDeferReason | null;
  expiredIds: string[];
}

/**
 * 暂不开工原因有效性唯一权威纯逻辑（守卫 verdict 与 requirement_upsert 顺序硬约束共用）：
 * - 无原因前缀/空原因 → none（不算有效原因）；
 * - 无会话 UUID 引用 → valid；
 * - 含 UUID 引用：全部确认 active(running/initializing) → valid；观测到任一非运行 → expired（expiredIds 为已观测结束者）；
 *   覆盖完整时缺失引用也判 expired；覆盖不完整且引用缺失、未观测到结束 → unresolved（未知：守卫记 unknown 不提醒；
 *   顺序硬约束保守不把未证实失效的原因判为过期，不误拒）。
 */
export function evaluateRequirementDeferReason(latestNote: string | null | undefined, children: readonly RequirementWakeChildFact[], coverageComplete: boolean): RequirementDeferReasonEvaluation {
  const parsed = parseDeferReason(latestNote);
  if (!parsed) return { state: "none", parsed: null, expiredIds: [] };
  if (parsed.sessionIds.length === 0) return { state: "valid", parsed, expiredIds: [] };
  const statuses = parsed.sessionIds.map(id => ({ id, status: childStatusOf(id, children) }));
  if (statuses.every(entry => entry.status === "active")) return { state: "valid", parsed, expiredIds: [] };
  // 真正失效的引用会话：已观测为非运行的；以及覆盖完整时可判定为已结束/不存在的缺失会话。
  const observedEnded = statuses.filter(entry => entry.status === "inactive").map(entry => entry.id);
  const missing = statuses.filter(entry => entry.status === "missing").map(entry => entry.id);
  const expiredIds = coverageComplete ? [...observedEnded, ...missing] : observedEnded;
  if (expiredIds.length > 0) return { state: "expired", parsed, expiredIds };
  // 覆盖不完整时：引用会话缺失且未观测到结束，无法判断原因是否失效，记未知。
  return { state: "unresolved", parsed, expiredIds: [] };
}

function verdictFor(
  item: RequirementWakeItemFact,
  facts: RequirementWakeFacts,
  handled: ReadonlySet<string>,
  coverageComplete: boolean,
  coverage: ActiveChildCoverage,
): RequirementWakeVerdict {
  const activeChildIds = findActiveChildrenFor(item.id, facts.children, coverage);
  let state: RequirementWakeItemState;
  let reasonExpired = false;
  let referenced: string[] = [];
  let expired: string[] = [];
  const waitingCardId = item.status === "waiting" && typeof item.waitingCardId === "string" && item.waitingCardId.trim().length > 0
    ? item.waitingCardId.trim()
    : undefined;
  const closed = typeof item.mergedInto === "string" && item.mergedInto.trim().length > 0
    || item.status === "done" || item.status === "cancelled";
  if (closed) {
    state = "closed";
  } else if (item.status === "waiting") {
    // R112：只有仍存在活跃待确认卡才算正常等待；绑定卡须在活跃集合，未绑定则要求至少一张活跃卡。
    const activeCardIds = facts.activeChoiceCardIds ?? [];
    const hasActiveCard = waitingCardId !== undefined ? activeCardIds.includes(waitingCardId) : activeCardIds.length > 0;
    state = hasActiveCard ? "waiting_user" : "waiting_without_card";
  } else if ((item.effectiveBlockedBy ?? []).length > 0) {
    state = "blocked";
  } else if (activeChildIds.length > 0) {
    state = "busy";
  } else if (handled.has(item.id)) {
    state = "main_handled";
  } else {
    const evaluation = evaluateRequirementDeferReason(item.latestNote, facts.children, coverageComplete);
    referenced = evaluation.parsed?.sessionIds ?? [];
    if (evaluation.state === "valid") {
      state = "deferred";
    } else if (evaluation.state === "expired") {
      reasonExpired = true;
      expired = evaluation.expiredIds;
      state = coverageComplete ? "empty" : "unknown";
    } else if (evaluation.state === "unresolved") {
      state = "unknown";
    } else {
      state = coverageComplete ? "empty" : "unknown";
    }
  }
  return {
    id: item.id, title: item.title, status: item.status, state, reasonExpired, activeChildIds,
    referencedSessionIds: referenced, expiredSessionIds: expired,
    ...(waitingCardId !== undefined ? { waitingCardId } : {}),
  };
}

function basisText(verdict: RequirementWakeVerdict): string {
  if (verdict.state === "empty") {
    const base = verdict.status === "in_progress"
      ? "in_progress，无运行中的在办子会话（assignees 未登记到本需求，也无 requirement 标签指向本需求），主控本轮未处理"
      : "pending，无运行中的在办子会话（assignees 未登记到本需求，也无 requirement 标签指向本需求），主控本轮未处理";
    if (verdict.reasonExpired) {
      const refs = verdict.expiredSessionIds.map(shortId).join("、");
      return `${base}；原「暂不开工」引用的会话 ${refs} 已结束，原因已失效`;
    }
    return base;
  }
  if (verdict.state === "waiting_without_card") {
    return verdict.waitingCardId !== undefined
      ? `待确认失联（waiting_without_card）：绑定的待确认卡片 ${truncate(oneLine(verdict.waitingCardId), 32)} 已不活跃（未发出/已提交/已撤回/已过期），顶部「待确认」胶囊已不含该卡`
      : "待确认失联（waiting_without_card）：当前会话没有任何活跃待确认卡片（未发卡/已提交/已撤回/已过期/发送失败或已归档），顶部「待确认」胶囊已熄灭，用户看不到确认入口";
  }
  return verdict.state;
}

/** R126：提醒正文分段标题（渲染与 pending/附加段租约复查剥离共用同一字面量）。 */
export const REQUIREMENT_WAKE_EMPTY_SEGMENT_HEADER = "【需求守卫 · 空着的需求请立即开工】";
export const REQUIREMENT_WAKE_WAITING_SEGMENT_HEADER = "【需求守卫 · 待确认失联（waiting_without_card）请立即处理】";
export const REQUIREMENT_WAKE_UNASSIGNED_SEGMENT_MARKER = "另有运行中但未归属的子会话";

/**
 * 渲染提醒正文（纯函数；仅 action==="remind" 时有内容）。
 * R126：emptyRequirementsSuppressed=true 时空着段整体省略（只保留 waiting_without_card 段与未归属提示），
 * 默认 false 时输出与历史逐字节一致。
 */
export function renderRequirementWakeReminder(
  decision: Pick<RequirementWakeDecision, "action" | "verdicts" | "unassignedRunningChildren"> & { emptyRequirementsSuppressed?: boolean },
): string | undefined {
  if (decision.action !== "remind") return undefined;
  const empties = decision.emptyRequirementsSuppressed === true
    ? []
    : decision.verdicts.filter(verdict => verdict.state === "empty").sort((a, b) => compareIds(a.id, b.id));
  const stranded = decision.verdicts.filter(verdict => verdict.state === "waiting_without_card").sort((a, b) => compareIds(a.id, b.id));
  if (empties.length === 0 && stranded.length === 0) return undefined;
  const lines: string[] = [];
  if (empties.length > 0) {
    lines.push(
      REQUIREMENT_WAKE_EMPTY_SEGMENT_HEADER,
      "会话目标仍生效，但下列需求目前空着（未关闭、非 waiting、无生效中的 blockedBy、没有运行中的在办子会话，主控本轮也未处理）。在办口径：运行中子会话只要在任意需求的 assignees 登记过（含已关闭/已并入）就绝不回退旧标签，只覆盖仍未关闭且登记它的需求；登记所在需求均已关闭/并入则按未归属点名；从未登记才看指向未关闭需求的 requirement 标签：",
    );
    for (const verdict of empties) {
      lines.push(`- ${verdict.id}「${truncate(oneLine(verdict.title), 60)}」：${basisText(verdict)}`);
    }
    lines.push("请立即开工：用 create_agent 派单并在 labels 写 requirement=<编号>（多个用逗号分隔）；已在运行的会话用 requirement_upsert 传该需求 id 与 assignees（完整 agentId 数组，登记后忽略其旧标签）；确实暂不开工，就在 requirement_upsert 的 changeNote 以「暂不开工：」写明原因——引用的会话要写完整 agentId，该会话结束即自动失效；有真实依赖用 blockedBy 写明依据，等用户则标 waiting。");
  }
  if (stranded.length > 0) {
    if (empties.length > 0) lines.push("");
    lines.push(
      REQUIREMENT_WAKE_WAITING_SEGMENT_HEADER,
      "会话目标仍生效，但下列需求标为 waiting（待确认）却已失去活跃待确认卡片：顶部「待确认 · N」胶囊不再提醒用户，用户不看长聊天记录就会漏掉。强制口径：凡需用户执行操作、线下配合、恢复外部环境、真机核验、拍板、选择或补充信息，一律调用卡片工具，严禁只聊天文字提醒；标 waiting 前必须先发卡。",
    );
    for (const verdict of stranded) {
      lines.push(`- ${verdict.id}「${truncate(oneLine(verdict.title), 60)}」：${basisText(verdict)}`);
    }
    const hasBound = stranded.some(verdict => verdict.waitingCardId !== undefined);
    lines.push(
      "请立即逐条处理：①若仍需用户处理、操作、线下配合或拍板，立即调用 request_user_choices 补发待确认卡片（严禁只聊天文字提醒；行动确认可用 single 仅 1 项 + recommended:true + defaultChecked:true + 主动作 confirm + 可选次动作 defer + allowNote:true）"
      + (hasBound ? "，并用 requirement_upsert 把对应需求的 waitingCardId 更新为新卡的 cardId" : "")
      + "；②若用户已处理完毕或不再需要等待，立即用 requirement_upsert 将需求改为 in_progress / done / cancelled，严禁继续挂着 waiting 空等。",
    );
  }
  if (decision.unassignedRunningChildren.length > 0) {
    const shown = decision.unassignedRunningChildren.slice(0, 12);
    lines.push(`${REQUIREMENT_WAKE_UNASSIGNED_SEGMENT_MARKER}（既没有用 assignees 登记到未关闭需求，标签也没有指向任何未关闭需求——含标签写错或指向已关闭需求）：`);
    for (const child of shown) {
      const title = typeof child.title === "string" && child.title.trim() ? oneLine(child.title) : "（无标题）";
      const hostLabel = typeof child.hostLabel === "string" ? child.hostLabel.trim() : "";
      const host = hostLabel && hostLabel !== child.hostId ? `${child.hostId}（${oneLine(hostLabel)}）` : child.hostId;
      lines.push(`- ${child.agentId}｜主机 ${host}｜标题「${title}」`);
    }
    if (decision.unassignedRunningChildren.length > shown.length) {
      lines.push(`- 其余 ${decision.unassignedRunningChildren.length - shown.length} 个未归属会话未逐条展开（共 ${decision.unassignedRunningChildren.length} 个）`);
    }
    const exampleChild = shown[0]!;
    const exampleRequirement = (empties[0] ?? stranded[0])!.id;
    lines.push(`若它们正在做某条需求，请用 requirement_upsert 传该需求 id 与 assignees 登记归属（assignees 写完整 agentId 数组）；例如 ${exampleChild.agentId} 在做 ${exampleRequirement}：{"items":[{"id":"${exampleRequirement}","assignees":["${exampleChild.agentId}"]}]}。不影响这些旧会话继续运行。`);
  }
  return lines.join("\n");
}

/**
 * 唯一判定入口：纯函数。判定顺序与状态表见 integration-design-231b.md。
 * 不修改入参（不排序/改写调用方数组）。
 */
export function judgeRequirementWake(facts: RequirementWakeFacts): RequirementWakeDecision {
  const handled = new Set(facts.turn.handledRequirementIds ?? []);
  const coverageComplete = isObservationComplete(facts.observation);
  const coverage = computeActiveChildCoverage(facts.requirements, facts.children);
  const verdicts = [...facts.requirements]
    .sort((a, b) => compareIds(a.id, b.id))
    .map(item => verdictFor(item, facts, handled, coverageComplete, coverage));
  const verdictById = new Map(verdicts.map(verdict => [verdict.id, verdict]));
  const emptyItems = [...facts.requirements].filter(item => verdictById.get(item.id)?.state === "empty");
  const strandedItems = [...facts.requirements].filter(item => verdictById.get(item.id)?.state === "waiting_without_card");
  const emptyIds = verdicts.filter(v => v.state === "empty").map(v => v.id);
  const waitingWithoutCardIds = verdicts.filter(v => v.state === "waiting_without_card").map(v => v.id);
  const unknownIds = verdicts.filter(v => v.state === "unknown").map(v => v.id);
  const unassignedRunningChildren: RequirementWakeUnassignedChild[] = [];
  const seenChildren = new Set<string>();
  for (const child of facts.children) {
    if (!isActiveChildStatus(child.status)) continue;
    // R91：有登记（登记到任一未关闭需求）或标签指向任一未关闭需求 → 已归属；其余（未登记、标签写错/指向已关闭）均算未归属。
    if ((coverage.get(child)?.size ?? 0) > 0) continue;
    const dedupeKey = `${child.hostId}\u0000${child.agentId}`;
    if (seenChildren.has(dedupeKey)) continue;
    seenChildren.add(dedupeKey);
    unassignedRunningChildren.push({ hostId: child.hostId, hostLabel: child.hostLabel ?? null, agentId: child.agentId, status: child.status, title: child.title ?? null });
  }
  unassignedRunningChildren.sort((a, b) => (a.hostId < b.hostId ? -1 : a.hostId > b.hostId ? 1 : 0) || (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0));
  // r2-10：稳定语义指纹（不含 revision）；空着条目的原因状态/失效引用与未归属会话集合都纳入同一事实组。
  const unassignedFingerprintFacts = unassignedRunningChildren.map(child => ({
    hostId: child.hostId,
    hostLabel: child.hostLabel ?? null,
    agentId: child.agentId,
    status: child.status,
    title: child.title ?? null,
  }));
  const fingerprint = buildRequirementWakeFingerprint(
    emptyItems.map(item => {
      const verdict = verdictById.get(item.id);
      const expired = verdict?.reasonExpired === true;
      return {
        id: item.id,
        status: item.status,
        size: item.size,
        effectiveBlockedBy: item.effectiveBlockedBy,
        assignees: item.assignees,
        reasonState: expired ? "expired" : "none",
        expiredSessionIds: expired ? verdict?.expiredSessionIds ?? [] : [],
      };
    }),
    unassignedFingerprintFacts,
    strandedItems,
  );
  const previousReminded = facts.previous?.remindedFingerprint ?? null;
  const pendingFingerprint = facts.previous?.pendingFingerprint ?? null;
  const abandonedFingerprint = facts.previous?.abandonedFingerprint ?? null;
  // R92.3：已送达提醒次数（同一指纹累计 1..3；旧文档缺省/异常计数按 1 次兼容），以及送达时所处的主控回合。
  const rawPreviousCount = Number(facts.previous?.remindedCount);
  const previousCount = previousReminded === null
    ? 0
    : Number.isFinite(rawPreviousCount) ? Math.min(REQUIREMENT_WAKE_MAX_REMINDERS, Math.max(1, Math.trunc(rawPreviousCount))) : 1;
  const currentTurnId = facts.turn?.turnId ?? null;
  const remindedTurnId = facts.previous?.remindedTurnId === undefined ? undefined : (facts.previous.remindedTurnId ?? null);
  // r3-2/r4：v0.5.9 落盘的是 v1 哈希（仅空着事实，升级迁移到当前 v2）；旧 v1 指纹只编码过空着需求，
  // 混有待确认失联时不得以空着子集冒领旧迁移命中，须作为新事实组提醒。
  const legacyEmptyV1 = strandedItems.length === 0 ? fingerprintEmptyFactsV1(emptyItems) : null;
  // R117 复审 S02：v0.6.3 四机可能已落盘含 revision 的旧 v3 失联指纹（协议 v:3）。按当前完整事实复算旧公式，
  // reminded / pending / abandoned 三字段分别匹配后与原机制共用迁移指示，由引擎静默原位迁移为当前 v4。
  // 纯空着/未归属不含失联条目，旧版从未写 v3（当时仍是 v2），legacyStrandedV3 为 null 不干扰旧 v1/v2 路径。
  const legacyStrandedV3 = strandedItems.length > 0
    ? fingerprintRequirementWakeFactsLegacyV3(emptyItems, unassignedFingerprintFacts, strandedItems)
    : null;
  const legacyRemindedMatchedV1 = matchesLegacyWakeFingerprintV1(previousReminded, fingerprint, legacyEmptyV1);
  const legacyPendingMatchedV1 = matchesLegacyWakeFingerprintV1(pendingFingerprint, fingerprint, legacyEmptyV1);
  const legacyAbandonedMatchedV1 = matchesLegacyWakeFingerprintV1(abandonedFingerprint, fingerprint, legacyEmptyV1);
  const legacyRemindedMatchedV3 = matchesLegacyWakeFingerprintV3(previousReminded, fingerprint, legacyStrandedV3);
  const legacyPendingMatchedV3 = matchesLegacyWakeFingerprintV3(pendingFingerprint, fingerprint, legacyStrandedV3);
  const legacyAbandonedMatchedV3 = matchesLegacyWakeFingerprintV3(abandonedFingerprint, fingerprint, legacyStrandedV3);
  const legacyRemindedMatched = legacyRemindedMatchedV1 || legacyRemindedMatchedV3;
  const legacyPendingMatched = legacyPendingMatchedV1 || legacyPendingMatchedV3;
  const legacyAbandonedMatched = legacyAbandonedMatchedV1 || legacyAbandonedMatchedV3;
  const legacyFingerprintMatched = legacyRemindedMatched || legacyPendingMatched || legacyAbandonedMatched;

  const base = {
    verdicts, emptyIds, waitingWithoutCardIds, unknownIds, unassignedRunningChildren, fingerprint,
    ...(legacyFingerprintMatched ? { legacyFingerprintMatched: true } : {}),
    ...(legacyRemindedMatched ? { legacyRemindedFingerprintMatched: true } : {}),
    ...(legacyPendingMatched ? { legacyPendingFingerprintMatched: true } : {}),
    ...(legacyAbandonedMatched ? { legacyAbandonedFingerprintMatched: true } : {}),
  };
  type RawRequirementWakeDecision = Omit<RequirementWakeDecision, "hasDispatchableWork" | "emptyWakeEligible" | "textHasEmptySegment" | "textHasWaitingSegment" | "waitingOnlyText">;
  const silent = (reason: RequirementWakeReason, nextRememberedFingerprint: string | null, nextRemindedCount = previousCount): RawRequirementWakeDecision => ({
    ...base, action: "silent", reason, nextRememberedFingerprint, nextRemindedCount,
  });
  const remind = (nextRemindedCount: number): RawRequirementWakeDecision => {
    const decision: RawRequirementWakeDecision = {
      ...base, action: "remind", reason: emptyIds.length > 0 ? "empty_requirements" : "waiting_without_card", nextRememberedFingerprint: fingerprint, nextRemindedCount,
    };
    decision.text = renderRequirementWakeReminder(decision);
    return decision;
  };

  const decideWithoutChoSuppression = (): RawRequirementWakeDecision => {
  // 1) 目标不生效 / 被暂停或手动停止 / 非正常完成 / 主控仍忙 → 一律不提醒。
  if (facts.goal?.visible !== true || facts.goal.paused === true || facts.goal.stopped === true) {
    return { ...base, action: "inactive", reason: "goal_inactive", nextRememberedFingerprint: previousReminded, nextRemindedCount: previousCount };
  }
  if (facts.turn?.endedNormally !== true || facts.goal.lastTurnOutcome !== "completed") {
    return { ...base, action: "inactive", reason: "turn_not_normal", nextRememberedFingerprint: previousReminded, nextRemindedCount: previousCount };
  }
  if (facts.main?.settled !== true) {
    return { ...base, action: "inactive", reason: "main_not_settled", nextRememberedFingerprint: previousReminded, nextRemindedCount: previousCount };
  }
  // 2) 用户刚发消息/有用户消息等待处理：让位，不写入提醒指纹（下次主控正常结束再判定）。
  if (facts.user?.justMessaged === true) {
    return { ...base, action: "yield_user", reason: "user_just_messaged", nextRememberedFingerprint: previousReminded, nextRemindedCount: previousCount };
  }
  // 3) 探查覆盖不完整：空着无法确认 → 未知；冻结上次已提醒指纹，避免主机恢复后对同一组事实重复提醒。
  if (!coverageComplete) {
    return silent("observation_incomplete", previousReminded);
  }
  // 4) 覆盖完整：已知既无空着需求也无待确认失联 → 事实已离开需提醒状态，清空已提醒指纹，下次再出现可重新提醒。
  if ((emptyIds.length === 0 && waitingWithoutCardIds.length === 0) || fingerprint === null) {
    return silent("no_empty", null, 0);
  }
  // 5) 已落盘待确认的同一事实：不另起新提醒，由投递层续传原编号。
  if (pendingFingerprint !== null && (pendingFingerprint === fingerprint || legacyPendingMatched)) {
    return silent("already_pending", previousReminded);
  }
  // 5.5) 同一组事实已因有界重试耗尽/过期被放弃（落盘可诊断事实）：不自动重建提醒，事实变化或离开空着态后才重置。
  if (abandonedFingerprint !== null && (abandonedFingerprint === fingerprint || legacyAbandonedMatched)) {
    return silent("abandoned_same_facts", previousReminded);
  }
  // 6) R92.3：同一组事实已提醒过（含重启后从持久文档恢复）。
  //    - 仅当明确存在新的主控回合 turnId 且与送达回合 remindedTurnId 不同才可再次提醒；
  //      同一回合重复评估、旧文档缺 remindedTurnId（未迁移时保守视为同回合）、当前 turnId 缺失 → 静默去重；
  //    - 累计已达 3 次 → 静默到事实变化/离开空着态；
  //    - 上次送达后主控又正常结束了新的一轮（turnId 变化）且仍未处理 → 再次提醒，累计 +1。
  if (previousReminded === fingerprint || legacyRemindedMatched) {
    const rememberedFingerprint = legacyRemindedMatched ? fingerprint : previousReminded;
    if (previousCount >= REQUIREMENT_WAKE_MAX_REMINDERS) return silent("dedup_same_facts", rememberedFingerprint);
    const explicitNewTurn = remindedTurnId !== undefined && currentTurnId !== null && remindedTurnId !== currentTurnId;
    if (!explicitNewTurn) return silent("dedup_same_facts", rememberedFingerprint);
    return remind(previousCount + 1);
  }
  // 7) 新的事实组：从第 1 次重新计数。
  return remind(1);
  };

  const rawDecision = decideWithoutChoSuppression();
  // R126：原始需求事实只看覆盖完整与空着集合，不看最终动作（让位/去重/用户/暂停/不完整都不改写原始事实）。
  const hasDispatchableWork = coverageComplete ? emptyIds.length > 0 : null;
  // R126：忽略 CHO 抑制时是否本会发空着提醒（原始判定为准，供 CHO 尊重回合/用户/去重门槛）。
  const emptyWakeEligible = rawDecision.action === "remind" && rawDecision.reason === "empty_requirements";
  // R126 r3：只要当前实时事实确有 waiting_without_card，就由渲染器独立生成 waiting-only 明文（与 raw action 无关），
  // 供旧格式 pending 在租约升级窗口重判（可能命中 already_pending 等 silent 分支）时原位迁移；仍绝不从旧正文猜词。
  const rawWaitingOnlyText = waitingWithoutCardIds.length > 0
    ? renderRequirementWakeReminder({ ...rawDecision, action: "remind", emptyRequirementsSuppressed: true })
    : undefined;
  // R126：有效租约只让位空着段；无租约或本来不归空着提醒负责时逐字节保持原决定。
  if (facts.suppressEmptyRequirements !== true || !emptyWakeEligible || rawDecision.action !== "remind") {
    const rawRemind = rawDecision.action === "remind";
    return {
      ...rawDecision,
      hasDispatchableWork,
      emptyWakeEligible,
      textHasEmptySegment: rawRemind && emptyIds.length > 0,
      textHasWaitingSegment: rawRemind && waitingWithoutCardIds.length > 0,
      ...(rawWaitingOnlyText !== undefined ? { waitingOnlyText: rawWaitingOnlyText } : {}),
    };
  }
  if (waitingWithoutCardIds.length > 0) {
    // 空着 + waiting_without_card 同组：沿用原合并指纹/去重/计数，正文只渲染 waiting 段（空着段让位）。
    const mixedDecision: RawRequirementWakeDecision = {
      ...rawDecision,
      reason: "waiting_without_card",
      emptyRequirementsSuppressed: true,
    };
    mixedDecision.text = renderRequirementWakeReminder(mixedDecision);
    return {
      ...mixedDecision,
      hasDispatchableWork,
      emptyWakeEligible,
      emptyRequirementsSuppressed: true,
      textHasEmptySegment: false,
      textHasWaitingSegment: true,
      ...(rawWaitingOnlyText !== undefined ? { waitingOnlyText: rawWaitingOnlyText } : {}),
    };
  }
  // 只有空着项：静默让位，不写 pending、不增加计数、不冒充送达；保持已持久化指纹/计数不变。
  return {
    ...base,
    action: "silent",
    reason: "empty_requirements_yielded_to_cho",
    nextRememberedFingerprint: previousReminded,
    nextRemindedCount: previousCount,
    hasDispatchableWork,
    emptyWakeEligible,
    emptyRequirementsSuppressed: true,
    textHasEmptySegment: false,
    textHasWaitingSegment: false,
  };
}

/** 适配层参考：从 requirement_upsert 的入参文本无法预知，只读取已有的 RequirementItem.latestNote。 */
export function hasDeferReasonMarker(latestNote: string | null | undefined): boolean {
  return parseDeferReason(latestNote) !== null;
}

// ---------------------------------------------------------------------------
// R126：投影构造/解析、租约严格校验、正文空着段剥离（全部纯函数、零时钟依赖）
// ---------------------------------------------------------------------------

/** SW 在 agent.metadata[REQUIREMENT_WAKE_PROJECTION_METADATA_KEY] 发布的投影。 */
export interface RequirementWakeProjection {
  schema: string;
  instanceId: string;
  seq: number;
  publishedAt: number;
  validUntil: number;
  capabilities: string[];
  hasDispatchableWork: boolean | null;
  emptyIds: string[];
  emptyWakeEligible: boolean;
  fingerprint: string | null;
}

export interface BuildRequirementWakeProjectionInput {
  instanceId: string;
  seq: number;
  now: number;
  hasDispatchableWork: boolean | null;
  emptyIds: readonly string[];
  emptyWakeEligible: boolean;
  fingerprint: string | null;
}

/** 纯函数：按集中 TTL 构造投影；hasDispatchableWork 原样来自判定（null 表示观测不完整，绝不降级为 false）。 */
export function buildRequirementWakeProjection(input: BuildRequirementWakeProjectionInput): RequirementWakeProjection {
  return {
    schema: REQUIREMENT_WAKE_PROJECTION_SCHEMA,
    instanceId: input.instanceId,
    seq: input.seq,
    publishedAt: input.now,
    validUntil: input.now + REQUIREMENT_WAKE_PROJECTION_TTL_MS,
    capabilities: [...REQUIREMENT_WAKE_PROJECTION_CAPABILITIES],
    hasDispatchableWork: input.hasDispatchableWork,
    emptyIds: [...input.emptyIds],
    emptyWakeEligible: input.emptyWakeEligible,
    fingerprint: input.fingerprint,
  };
}

class StrictJsonShapeRejection extends Error {}

function rejectStrictJson(): never {
  throw new StrictJsonShapeRejection("strict JSON shape rejected");
}

/**
 * R126 r2：唯一严格纯对象入口的图校验（在 JSON.stringify 之前执行）：
 * - 只允许 null/boolean/string/有限 number/纯数组/原型为 Object.prototype 或 null 的纯对象；
 * - 拒绝 Date/Map/Set/RegExp/类实例/自定义原型、任意自有 getter/accessor（含非枚举）、Symbol 键、
 *   非枚举自有属性、稀疏/带额外属性数组、函数/undefined/BigInt/非有限数；
 * - 所有反射/原型/描述符读取均在调用方 try/catch 内，抛错 Proxy 一律拒绝；
 * - 用 stack 检出循环引用（共享引用不算循环，允许 JSON 复制）。
 */
function assertStrictJsonGraph(value: unknown, stack: Set<object>): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) rejectStrictJson();
    return;
  }
  if (typeof value !== "object") rejectStrictJson(); // undefined / bigint / function / symbol
  const obj = value as object;
  if (stack.has(obj)) rejectStrictJson();
  const proto = Object.getPrototypeOf(obj);
  if (Array.isArray(obj)) {
    if (proto !== Array.prototype) rejectStrictJson();
    stack.add(obj);
    const keys = Reflect.ownKeys(obj);
    let length = -1;
    for (const key of keys) {
      if (typeof key !== "string") rejectStrictJson();
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (!desc || !("value" in desc)) rejectStrictJson();
      if (key === "length") {
        if (typeof desc.value !== "number" || !Number.isSafeInteger(desc.value) || desc.value < 0) rejectStrictJson();
        length = desc.value;
        continue;
      }
      if (!/^(0|[1-9]\d*)$/.test(key)) rejectStrictJson();
      const index = Number(key);
      if (!Number.isSafeInteger(index) || index < 0 || desc.enumerable !== true) rejectStrictJson();
      assertStrictJsonGraph(desc.value, stack);
    }
    if (length < 0) rejectStrictJson();
    for (let index = 0; index < length; index += 1) {
      const desc = Object.getOwnPropertyDescriptor(obj, String(index));
      if (!desc || !("value" in desc)) rejectStrictJson(); // 稀疏空洞/缺失索引
    }
    stack.delete(obj);
    return;
  }
  if (proto !== Object.prototype && proto !== null) rejectStrictJson();
  stack.add(obj);
  for (const key of Reflect.ownKeys(obj)) {
    if (typeof key !== "string") rejectStrictJson();
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc || !("value" in desc)) rejectStrictJson(); // 任意自有 getter/setter/accessor
    if (desc.enumerable !== true) rejectStrictJson(); // 非 JSON 语义隐藏属性
    assertStrictJsonGraph(desc.value, stack);
  }
  stack.delete(obj);
}

/**
 * R126 r2：唯一严格纯对象校验 + JSON 归一化入口（零 I/O、零时钟、绝不抛错）。
 * 先做原型/accessor/键/值图校验，再 JSON.stringify + JSON.parse 得到脱离恶意原型/getter/Proxy 的纯 JSON 对象。
 * 任一异常或非法形状返回 null。
 */
export function normalizeStrictPlainJsonObject(raw: unknown): Record<string, unknown> | null {
  try {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    assertStrictJsonGraph(raw, new Set<object>());
    const serialized = JSON.stringify(raw);
    if (typeof serialized !== "string") return null;
    const normalized: unknown = JSON.parse(serialized);
    if (typeof normalized !== "object" || normalized === null || Array.isArray(normalized)) return null;
    if (Object.getPrototypeOf(normalized) !== Object.prototype) return null;
    return normalized as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 严格白名单：归一化后的对象必须恰为 allowed 字段（不缺不 extra），杜绝自有 __proto__/隐藏字段夹带。 */
function hasExactlyAllowedKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  try {
    const keys = Reflect.ownKeys(record);
    if (keys.length !== allowed.length) return false;
    const allowedSet = new Set<string>(allowed);
    for (const key of keys) {
      if (typeof key !== "string" || !allowedSet.has(key)) return false;
    }
    return allowed.every(key => Object.prototype.hasOwnProperty.call(record, key));
  } catch {
    return false;
  }
}

/**
 * R126 r2：安全读取容器自有数据属性（Engine 读取 metadata 顶层键的唯一入口）。
 * getter/accessor 视为缺失；Proxy/任何异常吞掉返回 undefined；绝不因恶意 metadata 抛出。
 */
export function readSafeOwnDataProperty(container: unknown, key: string): unknown {
  try {
    if (container === null || typeof container !== "object") return undefined;
    // 容器本身也只接受纯对象（Object.prototype 或 null 原型）；Date/Map/类实例/数组等恶意 metadata 一律按缺失处理。
    const proto = Object.getPrototypeOf(container);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const desc = Object.getOwnPropertyDescriptor(container, key);
    if (!desc || !("value" in desc)) return undefined;
    return desc.value;
  } catch {
    return undefined;
  }
}

const PROJECTION_FIELDS = [
  "schema", "instanceId", "seq", "publishedAt", "validUntil", "capabilities",
  "hasDispatchableWork", "emptyIds", "emptyWakeEligible", "fingerprint",
] as const;
const LEASE_FIELDS = [
  "schema", "producer", "instanceId", "agentId", "capabilities",
  "heartbeatAt", "ttlMs", "leaseUntil", "seq",
] as const;

/** 严格解析本插件自己发布的投影（供去重比较；任何畸形/版本不符/非法形状返回 null，调用方重写）。 */
export function parseRequirementWakeProjection(raw: unknown): RequirementWakeProjection | null {
  const normalized = normalizeStrictPlainJsonObject(raw);
  if (!normalized || !hasExactlyAllowedKeys(normalized, PROJECTION_FIELDS)) return null;
  const value = normalized;
  if (value.schema !== REQUIREMENT_WAKE_PROJECTION_SCHEMA) return null;
  if (typeof value.instanceId !== "string" || value.instanceId.trim().length === 0) return null;
  if (typeof value.seq !== "number" || !Number.isSafeInteger(value.seq) || value.seq < 1) return null;
  if (typeof value.publishedAt !== "number" || !Number.isFinite(value.publishedAt) || value.publishedAt < 0) return null;
  if (typeof value.validUntil !== "number" || !Number.isFinite(value.validUntil) || value.validUntil <= value.publishedAt) return null;
  if (!Array.isArray(value.capabilities) || value.capabilities.length === 0 || !value.capabilities.every(item => typeof item === "string")) return null;
  if (!value.capabilities.includes(REQUIREMENT_WAKE_SUPPRESS_CAPABILITY)) return null;
  if (value.hasDispatchableWork !== null && typeof value.hasDispatchableWork !== "boolean") return null;
  if (!Array.isArray(value.emptyIds) || !value.emptyIds.every(item => typeof item === "string")) return null;
  if (typeof value.emptyWakeEligible !== "boolean") return null;
  if (value.fingerprint !== null && typeof value.fingerprint !== "string") return null;
  return {
    schema: value.schema as string,
    instanceId: value.instanceId,
    seq: value.seq,
    publishedAt: value.publishedAt,
    validUntil: value.validUntil,
    capabilities: [...value.capabilities] as string[],
    hasDispatchableWork: value.hasDispatchableWork as boolean | null,
    emptyIds: [...value.emptyIds] as string[],
    emptyWakeEligible: value.emptyWakeEligible,
    fingerprint: value.fingerprint as string | null,
  };
}

/** CHO 将来写入 agent.metadata[REQUIREMENT_WAKE_LEASE_METADATA_KEY] 的租约（仅 SW 侧读取契约）。 */
export interface RequirementWakeLease {
  schema: string;
  producer: string;
  instanceId: string;
  agentId: string;
  capabilities: string[];
  heartbeatAt: number;
  ttlMs: number;
  leaseUntil: number;
  seq: number;
}

export type RequirementWakeLeaseRejection =
  | "missing"
  | "malformed"
  | "invalid_now"
  | "schema"
  | "producer"
  | "instance_id"
  | "agent_id"
  | "capabilities"
  | "heartbeat_at"
  | "ttl_ms"
  | "lease_until"
  | "seq"
  | "future"
  | "expired";

export type RequirementWakeLeaseRead =
  | { active: true; lease: RequirementWakeLease }
  | { active: false; reason: RequirementWakeLeaseRejection; lease?: undefined };

function nonEmptyLeaseString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;
}

/**
 * 唯一租约读取/校验入口（纯函数，只用当前快照 metadata，绝不发 RPC）：
 * 缺失/损坏/版本不符/能力不含 suppress_empty_requirements/agentId 非本会话/时间非有限或异常未来/
 * ttlMs 超集中上限/leaseUntil 越界/已过期 → 一律 {active:false}（视为无接管，回退现有空着提醒）。
 * 只有全部严格通过且 now < leaseUntil 才 active:true。
 */
export function readRequirementWakeLease(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  expectedAgentId: string,
  now: number,
): RequirementWakeLeaseRead {
  if (typeof now !== "number" || !Number.isFinite(now)) return { active: false, reason: "invalid_now" };
  // R126 r2：只经安全自有数据属性描述符读取；恶意 getter/Proxy 绝不抛错，严格归一化后才做白名单校验。
  const raw = readSafeOwnDataProperty(metadata, REQUIREMENT_WAKE_LEASE_METADATA_KEY);
  if (raw === undefined || raw === null) return { active: false, reason: "missing" };
  const normalized = normalizeStrictPlainJsonObject(raw);
  if (!normalized || !hasExactlyAllowedKeys(normalized, LEASE_FIELDS)) return { active: false, reason: "malformed" };
  const value = normalized;
  if (value.schema !== REQUIREMENT_WAKE_LEASE_SCHEMA) return { active: false, reason: "schema" };
  if (!nonEmptyLeaseString(value.producer, 200)) return { active: false, reason: "producer" };
  if (!nonEmptyLeaseString(value.instanceId, 240)) return { active: false, reason: "instance_id" };
  if (!nonEmptyLeaseString(expectedAgentId, 256) || typeof value.agentId !== "string" || value.agentId !== expectedAgentId) {
    return { active: false, reason: "agent_id" };
  }
  if (!Array.isArray(value.capabilities) || value.capabilities.length > 64
    || !value.capabilities.every(item => typeof item === "string" && item.length <= 160)
    || !value.capabilities.includes(REQUIREMENT_WAKE_SUPPRESS_CAPABILITY)) {
    return { active: false, reason: "capabilities" };
  }
  if (typeof value.heartbeatAt !== "number" || !Number.isFinite(value.heartbeatAt) || value.heartbeatAt < 0) {
    return { active: false, reason: "heartbeat_at" };
  }
  if (typeof value.ttlMs !== "number" || !Number.isInteger(value.ttlMs) || value.ttlMs <= 0 || value.ttlMs > REQUIREMENT_WAKE_LEASE_MAX_TTL_MS) {
    return { active: false, reason: "ttl_ms" };
  }
  if (typeof value.leaseUntil !== "number" || !Number.isFinite(value.leaseUntil) || value.leaseUntil <= 0) {
    return { active: false, reason: "lease_until" };
  }
  if (typeof value.seq !== "number" || !Number.isSafeInteger(value.seq) || value.seq < 0) {
    return { active: false, reason: "seq" };
  }
  const heartbeatAt = value.heartbeatAt;
  const ttlMs = value.ttlMs;
  const leaseUntil = value.leaseUntil;
  if (leaseUntil <= heartbeatAt) return { active: false, reason: "lease_until" };
  // leaseUntil 只能落在 heartbeatAt 起算的 ttlMs 窗内（防伪造超长未来租约）。
  if (leaseUntil > heartbeatAt + ttlMs) return { active: false, reason: "lease_until" };
  // 心跳异常未来（超出集中允许偏差）→ 视为无效，恢复提醒而不是长期静默。
  if (heartbeatAt > now + REQUIREMENT_WAKE_LEASE_MAX_FUTURE_SKEW_MS) return { active: false, reason: "future" };
  // 到期（now >= leaseUntil）即失效，到期余量由唯一调度器在 leaseUntil + margin 唤醒复查。
  if (now >= leaseUntil) return { active: false, reason: "expired" };
  return {
    active: true,
    lease: {
      schema: value.schema as string,
      producer: value.producer,
      instanceId: value.instanceId,
      agentId: value.agentId,
      capabilities: [...(value.capabilities as string[])],
      heartbeatAt,
      ttlMs,
      leaseUntil,
      seq: value.seq,
    },
  };
}

/**
 * R126 r2：结构化待发送/持久化 pending 载荷（绝不从自然语言正文猜段）。
 * - hasEmptySegment===true 表示载荷含空着提醒段；hasWaitingSegment===true 表示含 R112 waiting 段；
 * - baseText 存在表示这是附着在普通续跑上的守卫提醒段（text 仅为守卫段原文，baseText 为续跑本体）；
 * - waitingOnlyText 为独立渲染的 waiting-only 文本（混合载荷在租约让位时直接切换使用）。
 * 旧版 pending 缺结构化字段（undefined）→ 视为不透明旧载荷，永不因租约被猜测剥离或延迟。
 */
export interface RequirementWakeLeasePayloadLike {
  text: string;
  hasEmptySegment?: boolean;
  hasWaitingSegment?: boolean;
  waitingOnlyText?: string;
  baseText?: string;
}

export type RequirementWakeLeasePayloadSelection =
  | { action: "send"; text: string; suppressedEmpty: boolean; detachPending: boolean }
  | { action: "suppress"; reason: "empty_only_dedicated" };

/**
 * R126 r2 唯一结构化载荷 resolver（纯函数、零正文子串匹配）：
 * - 只有 hasEmptySegment===true 的结构化载荷才可能受租约让位；waiting-only（即使标题含空着抬头/未归属字面量）与旧载荷永不剥、永不延迟；
 * - 专用纯空着 + 有效租约 → suppress（投递层清 pending，不落 abandoned、不记已提醒，并登记 leaseUntil 重查）；
 * - 专用混合 + 有效租约 → 直接发送独立 waitingOnlyText（沿用原 messageId/合并指纹/计数）；
 * - 普通续跑附加段 + 有效租约 → 纯空着只发结构化 baseText（detachPending=true）；混合发 baseText+"\n\n"+waitingOnlyText；普通续跑本体永不饿死。
 */
export function resolveRequirementWakeLeasePayload(
  payload: RequirementWakeLeasePayloadLike,
  leaseActive: boolean,
): RequirementWakeLeasePayloadSelection {
  const hasEmpty = payload.hasEmptySegment === true;
  const hasWaiting = payload.hasWaitingSegment === true;
  const waitingOnly = hasWaiting && typeof payload.waitingOnlyText === "string" && payload.waitingOnlyText.length > 0
    ? payload.waitingOnlyText
    : undefined;
  if (typeof payload.baseText === "string" && payload.baseText.length > 0) {
    if (leaseActive && hasEmpty) {
      return {
        action: "send",
        text: waitingOnly !== undefined ? `${payload.baseText}\n\n${waitingOnly}` : payload.baseText,
        suppressedEmpty: true,
        detachPending: waitingOnly === undefined,
      };
    }
    return { action: "send", text: `${payload.baseText}\n\n${payload.text}`, suppressedEmpty: false, detachPending: false };
  }
  if (leaseActive && hasEmpty) {
    if (waitingOnly !== undefined) {
      return { action: "send", text: waitingOnly, suppressedEmpty: true, detachPending: false };
    }
    return { action: "suppress", reason: "empty_only_dedicated" };
  }
  return { action: "send", text: payload.text, suppressedEmpty: false, detachPending: false };
}
