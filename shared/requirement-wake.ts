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
  /** 条目修订号：进入空着集合时的指纹组成之一，主控改写条目后视为事实变化。 */
  revision: number;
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
   */
  activeChoiceCardIds: readonly string[];
  children: readonly RequirementWakeChildFact[];
  observation: RequirementWakeObservation;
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
  agentId: string;
  status: string;
  title: string | null;
}

export type RequirementWakeAction = "remind" | "silent" | "yield_user" | "inactive";

export type RequirementWakeReason =
  | "empty_requirements"
  | "waiting_without_card"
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
  /** 供适配层持久化的下一次「已提醒指纹」：remind→新指纹；已知事实回到非空着→null；未知/让位/未生效→保持不变。 */
  nextRememberedFingerprint: string | null;
  /**
   * R92.3：本次判定后应持久化的已提醒次数：remind→送达后累计次数（同一事实组 1→2→3）；silent→保留的当前次数；
   * 已知事实离开空着态→0；未知/让位/未生效→保持不变。
   */
  nextRemindedCount: number;
  /** 仅 action==="remind" 时存在的提醒正文。 */
  text?: string;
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

/** 解析 latestNote 里的暂不开工原因；不带固定前缀或原因为空返回 null（不视为原因）。 */
export function parseDeferReason(latestNote: string | null | undefined): ParsedDeferReason | null {
  if (typeof latestNote !== "string") return null;
  const trimmed = latestNote.trim();
  let rest: string | null = null;
  if (trimmed.startsWith(REQUIREMENT_WAKE_DEFER_PREFIX)) rest = trimmed.slice(REQUIREMENT_WAKE_DEFER_PREFIX.length);
  else if (trimmed.startsWith("暂不开工:")) rest = trimmed.slice("暂不开工:".length);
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
 * R112 提醒事实指纹：空着需求沿用旧 token（id:status:revision），待确认失联条目用带固定前缀的
 * `waiting_without_card:id:revision` token；两类按需求编号数值顺序合并哈希。仅空着时与旧版
 * fingerprintEmptyFacts 字节级一致，升级不重置既有去重；任何一类成员/状态/修订变化即新指纹。
 */
export function fingerprintRequirementWakeFacts(
  empty: readonly Pick<RequirementWakeItemFact, "id" | "status" | "revision">[],
  waitingWithoutCard: readonly Pick<RequirementWakeItemFact, "id" | "revision">[] = [],
): string | null {
  if (empty.length === 0 && waitingWithoutCard.length === 0) return null;
  const tagged = [
    ...empty.map(item => ({ id: item.id, token: `${item.id}:${item.status}:${item.revision}` })),
    ...waitingWithoutCard.map(item => ({ id: item.id, token: `waiting_without_card:${item.id}:${item.revision}` })),
  ].sort((a, b) => compareIds(a.id, b.id) || (a.token < b.token ? -1 : a.token > b.token ? 1 : 0));
  return sha256Hex(tagged.map(entry => entry.token).join("|")).slice(0, 16);
}

/**
 * 空着事实指纹（旧导出保留）：只取空着需求（按编号数值顺序）的 id、状态与修订号。
 * - 会话结束 / 依赖解除 / 需求新增 → 空着集合成员或修订变化 → 指纹变化 → 允许再提醒；
 * - 主控未采取任何动作、同一组空着事实再次被评估 → 指纹相同 → 去重不再提醒；
 * - 未知/让位/未生效不写入新指纹（由 nextRememberedFingerprint 规则决定保持或清空）。
 */
export function fingerprintEmptyFacts(empty: readonly Pick<RequirementWakeItemFact, "id" | "status" | "revision">[]): string | null {
  return fingerprintRequirementWakeFacts(empty, []);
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
 * 1) 只要被登记到任一未关闭需求（assignees，大小写不敏感匹配完整 agentId），就以登记为准，只覆盖其登记的那些
 *    未关闭需求，并完全忽略它的旧 requirement 标签；登记到多条未关闭需求即同时覆盖多条；
 * 2) 没有被登记到任何未关闭需求（含只登记到已关闭需求、未登记）时，仍按 requirement 标签算，但标签只对
 *    仍存在且未关闭的需求生效（写错、指向已关闭/不存在需求的标签不覆盖任何需求）；
 * 3) 非运行中状态（idle/closed/error 等）不进入覆盖表，会话结束后不再算有人在做；登记本身保留在需求上。
 */
function computeActiveChildCoverage(requirements: readonly RequirementWakeItemFact[], children: readonly RequirementWakeChildFact[]): ActiveChildCoverage {
  const openItems = requirements.filter(item => !isClosedItemFact(item));
  const openIds = new Set(openItems.map(item => item.id));
  const assigneesByRequirement = new Map<string, Set<string>>();
  for (const item of openItems) {
    if (!Array.isArray(item.assignees) || item.assignees.length === 0) continue;
    const keys = new Set<string>();
    for (const raw of item.assignees) {
      if (typeof raw === "string" && raw.trim()) keys.add(normalizedAgentKey(raw));
    }
    if (keys.size > 0) assigneesByRequirement.set(item.id, keys);
  }
  const coverage: ActiveChildCoverage = new Map();
  for (const child of children) {
    if (!isActiveChildStatus(child.status)) continue;
    const childKey = normalizedAgentKey(child.agentId);
    const registered = childKey
      ? openItems.filter(item => assigneesByRequirement.get(item.id)?.has(childKey) === true).map(item => item.id)
      : [];
    if (registered.length > 0) {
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

interface ReasonEvaluation {
  state: "none" | "valid" | "expired" | "unresolved";
  parsed: ParsedDeferReason | null;
  expiredIds: string[];
}

function evaluateReason(latestNote: string | undefined, children: readonly RequirementWakeChildFact[], coverageComplete: boolean): ReasonEvaluation {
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
    const evaluation = evaluateReason(item.latestNote, facts.children, coverageComplete);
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

/** 渲染提醒正文（纯函数；仅 action==="remind" 时有内容）。 */
export function renderRequirementWakeReminder(decision: Pick<RequirementWakeDecision, "action" | "verdicts" | "unassignedRunningChildren">): string | undefined {
  if (decision.action !== "remind") return undefined;
  const empties = decision.verdicts.filter(verdict => verdict.state === "empty").sort((a, b) => compareIds(a.id, b.id));
  const stranded = decision.verdicts.filter(verdict => verdict.state === "waiting_without_card").sort((a, b) => compareIds(a.id, b.id));
  if (empties.length === 0 && stranded.length === 0) return undefined;
  const lines: string[] = [];
  if (empties.length > 0) {
    lines.push(
      "【需求守卫 · 空着的需求请立即开工】",
      "会话目标仍生效，但下列需求目前空着（未关闭、非 waiting、无生效中的 blockedBy、没有运行中的在办子会话，主控本轮也未处理）。在办口径：子会话被 assignees 登记到未关闭需求就以登记为准并忽略旧标签；未登记才看指向未关闭需求的 requirement 标签：",
    );
    for (const verdict of empties) {
      lines.push(`- ${verdict.id}「${truncate(oneLine(verdict.title), 60)}」：${basisText(verdict)}`);
    }
    lines.push("请立即开工：用 create_agent 派单并在 labels 写 requirement=<编号>（多个用逗号分隔）；已在运行的会话用 requirement_upsert 传该需求 id 与 assignees（完整 agentId 数组，登记后忽略其旧标签）；确实暂不开工，就在 requirement_upsert 的 changeNote 以「暂不开工：」写明原因——引用的会话要写完整 agentId，该会话结束即自动失效；有真实依赖用 blockedBy 写明依据，等用户则标 waiting。");
  }
  if (stranded.length > 0) {
    if (empties.length > 0) lines.push("");
    lines.push(
      "【需求守卫 · 待确认失联（waiting_without_card）请立即处理】",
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
    lines.push("另有运行中但未归属的子会话（既没有用 assignees 登记到未关闭需求，标签也没有指向任何未关闭需求——含标签写错或指向已关闭需求）：");
    for (const child of shown) {
      const title = typeof child.title === "string" && child.title.trim() ? oneLine(child.title) : "（无标题）";
      lines.push(`- ${child.agentId}｜主机 ${child.hostId}｜标题「${title}」`);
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
  const emptyItems = [...facts.requirements].filter(item => verdicts.find(v => v.id === item.id)?.state === "empty");
  const strandedItems = [...facts.requirements].filter(item => verdicts.find(v => v.id === item.id)?.state === "waiting_without_card");
  const fingerprint = fingerprintRequirementWakeFacts(emptyItems, strandedItems);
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
    unassignedRunningChildren.push({ hostId: child.hostId, agentId: child.agentId, status: child.status, title: child.title ?? null });
  }
  unassignedRunningChildren.sort((a, b) => (a.hostId < b.hostId ? -1 : a.hostId > b.hostId ? 1 : 0) || (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0));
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

  const base = { verdicts, emptyIds, waitingWithoutCardIds, unknownIds, unassignedRunningChildren, fingerprint };
  const silent = (reason: RequirementWakeReason, nextRememberedFingerprint: string | null, nextRemindedCount = previousCount): RequirementWakeDecision => ({
    ...base, action: "silent", reason, nextRememberedFingerprint, nextRemindedCount,
  });
  const remind = (nextRemindedCount: number): RequirementWakeDecision => {
    const decision: RequirementWakeDecision = {
      ...base, action: "remind", reason: emptyIds.length > 0 ? "empty_requirements" : "waiting_without_card", nextRememberedFingerprint: fingerprint, nextRemindedCount,
    };
    decision.text = renderRequirementWakeReminder(decision);
    return decision;
  };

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
  if (pendingFingerprint !== null && pendingFingerprint === fingerprint) {
    return silent("already_pending", previousReminded);
  }
  // 5.5) 同一组事实已因有界重试耗尽/过期被放弃（落盘可诊断事实）：不自动重建提醒，事实变化或离开空着态后才重置。
  if (abandonedFingerprint !== null && abandonedFingerprint === fingerprint) {
    return silent("abandoned_same_facts", previousReminded);
  }
  // 6) R92.3：同一组事实已提醒过（含重启后从持久文档恢复）。
  //    - 同一回合（或旧文档无轮次信息且当前无轮次）的重复评估 → 静默去重，绝不重复发送；
  //    - 累计已达 3 次 → 静默到事实变化/离开空着态；
  //    - 上次送达后主控又正常结束了新的一轮（turnId 变化）且仍未处理 → 再次提醒，累计 +1。
  if (previousReminded === fingerprint) {
    if (previousCount >= REQUIREMENT_WAKE_MAX_REMINDERS) return silent("dedup_same_facts", previousReminded);
    const sameTurn = remindedTurnId === undefined ? currentTurnId === null : remindedTurnId === currentTurnId;
    if (sameTurn) return silent("dedup_same_facts", previousReminded);
    return remind(previousCount + 1);
  }
  // 7) 新的事实组：从第 1 次重新计数。
  return remind(1);
}

/** 适配层参考：从 requirement_upsert 的入参文本无法预知，只读取已有的 RequirementItem.latestNote。 */
export function hasDeferReasonMarker(latestNote: string | null | undefined): boolean {
  return parseDeferReason(latestNote) !== null;
}
