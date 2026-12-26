import { createHash, randomUUID } from "node:crypto";
import type { AgentToolDefinition, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  GOAL_METADATA_KEY,
  GOAL_HISTORY_LIMIT,
  GOAL_MESSAGE_PREFIX,
  isGoalManagedMessageId,
  goalDocSchema,
  goalVisible,
  newGoalDoc,
  type GoalContinuationIntent,
  type GoalControlInput,
  type GoalControlOutput,
  type GoalDoc,
  type GoalFailureStreak,
  type GoalHistoryEntry,
  type GoalLastTurn,
  type GoalObstruction,
  type GoalOrigin,
  type GoalRemoteWait,
  type GoalRemoteWaitHost,
  type GoalRetryPlan,
  type GoalStopReason,
  type GoalRequirementWakePending,
  type GoalRequirementWake,
} from "../../shared/goal/contracts.ts";
import {
  appendRecentContinuation,
  buildFailurePlan,
  classifyGoalFailure,
  exhaustedQuotaResetFromUsage,
  isTooFrequent,
  parseQuotaResetAt,
  resolveGoalCadence,
  type GoalCadenceConfig,
  type GoalCadenceOverrides,
  type GoalFailureClassification,
} from "../../shared/goal/cadence.ts";
import { LEGACY_METADATA_KEY as REQUIREMENTS_LEGACY_METADATA_KEY, METADATA_KEY as REQUIREMENTS_METADATA_KEY, type RequirementItem } from "../../shared/contracts.ts";
import { detectGoalMarker, latestInboundMessage, parseGoalCommand, type GoalCommand } from "../../shared/goal/parse.ts";
import { effectiveBlockedBy, formatOpenRequirementsIndex, isOpenRequirement } from "../../shared/requirements.ts";
import {
  buildRequirementWakeProjection,
  isObservationComplete,
  judgeRequirementWake,
  isRequirementWakeMessageId,
  parseRequirementWakeProjection,
  readSafeOwnDataProperty,
  readRequirementWakeLease,
  resolveRequirementWakeLeasePayload,
  REQUIREMENT_WAKE_ACTION,
  REQUIREMENT_WAKE_LEASE_EXPIRY_MARGIN_MS,
  REQUIREMENT_WAKE_LEASE_METADATA_KEY,
  REQUIREMENT_WAKE_MAX_REMINDERS,
  REQUIREMENT_WAKE_MESSAGE_PREFIX,
  REQUIREMENT_WAKE_PROJECTION_METADATA_KEY,
  REQUIREMENT_WAKE_PROJECTION_REFRESH_MARGIN_MS,
  REQUIREMENT_WAKE_PROJECTION_TTL_MS,
  type RequirementWakeDecision,
  type RequirementWakeFacts,
  type RequirementWakeLease,
  type RequirementWakeProjection,
} from "../../shared/requirement-wake.ts";
import {
  ASK_WITHOUT_CARD_GUARD_STATE_KEY,
  ASK_WITHOUT_CARD_REMINDER_TEXT,
  ASK_WITHOUT_CARD_WAKE_ACTION,
  ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX,
  abandonAskGuardPending,
  askGuardKnownKeys,
  claimAskGuardPending,
  isAskWithoutCardWakeMessageId,
  listCardIdsCreatedBetween,
  markAskGuardDelivered,
  readAskGuardState,
  recordAskGuardAttempt,
  type AskGuardPending,
  type AskGuardState,
} from "../../shared/ask-without-card.ts";
import { isCompleteAskGuardSnapshot, type AskGuardEvaluator, type AskGuardOffer, type AskGuardTurnFacts } from "../ask-without-card-guard.ts";
import {
  buildGoalContinuationMessage,
  buildGoalExitMessage,
  buildGoalModePrompt,
  buildGoalRelayMessage,
  buildGoalStartHint,
  buildGoalStartMessage,
  buildGoalUpdateMessage,
  buildGoalPauseMessage,
  buildGoalCompleteNoticeMessage,
} from "../../shared/goal/prompt.ts";
import {
  decide,
  hasWaitingWork,
  nextWakeAt,
  GOAL_CLOSED_STABLE_MS,
  GOAL_LOCAL_RELEASE_STABLE_MS,
  GOAL_NO_PROGRESS_LIMIT,
  GOAL_RETRY_TIMER_CHUNK_MS,
  GOAL_WAIT_POLL_BACKOFF_MS,
  GOAL_REQUIREMENT_WAKE_BACKOFF_MS,
  GOAL_REQUIREMENT_WAKE_MAX_ATTEMPTS,
  GOAL_REQUIREMENT_WAKE_CONFIRM_WINDOW_MS,
  type GoalDecision,
  type GoalLiveSnapshot,
} from "../../shared/goal/runtime.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import { CHOICES_METADATA_KEY, isChildSessionSignals, listActiveChoiceCardIds, summarizePendingChoices } from "../../shared/choices.ts";
import type { MetadataTransactionManager } from "../metadata-tx.ts";
import type { SwitchGuard, SwitchGuardStatus } from "./switch-guard.ts";
import { createGoalStartTool, createGoalTools } from "./tools.ts";
import {
  GOAL_REMOTE_QUERY_TIMEOUT_MS,
  GOAL_REMOTE_RECONNECT_STABLE_MS,
  GOAL_REMOTE_WAIT_POLL_MS,
  createRemoteProbeCache,
  evaluateRemoteWait,
  hasLocalChildren,
  probeRequirementChildren,
  recordAuthoritativeRemoteHosts,
  withIoTimeout,
  type RemoteProbeCache,
} from "./remote-probe.ts";
import {
  hostReadyForDelivery,
  hostTurnBaseline,
  lookupContinuationOutcome,
  parseContinuationIdentity,
  rollbackWithdrawnDoc,
  settleDispatchedOwnership,
  type PreAuthSnapshot,
} from "./delivery.ts";

export {
  GOAL_CLOSED_STABLE_MS,
  GOAL_LOCAL_RELEASE_STABLE_MS,
  GOAL_RETRY_TIMER_CHUNK_MS,
  GOAL_WAIT_POLL_BACKOFF_MS,
  GOAL_REMOTE_WAIT_POLL_MS,
  GOAL_REMOTE_RECONNECT_STABLE_MS,
  GOAL_REMOTE_QUERY_TIMEOUT_MS,
};

/**
 * 跨 Provider 会话目标引擎（单一定时器状态机）：
 * - 持久文档只存事实，状态与下一次唤醒时间分别由 shared/goal/runtime.ts 的 decide / nextWakeAt 现算；
 * - 每会话只有一条内存记录 AgentRuntime 与唯一唤醒定时器，由 reschedule(agentId) 统一重建；
 * - 所有写入/外部操作在同步入口递增世代号与进行中计数，唯一发送出口在最后同步比较后以 queue 投递并可撤回。
 */

export interface GoalAgentSnapshot {
  id?: string;
  provider: string;
  model: string | null;
  status: string;
  metadata?: Readonly<Record<string, unknown>> | null;
  labels?: Readonly<Record<string, string>> | null;
  background?: boolean | null;
  backgroundWork?: { count: number } | null;
  nextTurnPending?: boolean;
  waitingOn?: number;
  localWaitingOn?: number;
  pendingPermissions?: readonly unknown[];
  attentionReason?: string | null;
  requiresAttention?: boolean;
  lastError?: string | { message?: string; code?: string } | null;
  error?: { message?: string; code?: string } | string | null;
}

/** R134 r3 / D4：快路径时间线元素必须是纯数据普通对象且含完整有效 item，任何畸形/残缺一律 fail-closed 交回完整主路径。 */
function isPlainTimelineRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function isCompleteFastTimelineEntry(entry: unknown): entry is GoalTimelineEntry {
  if (!isPlainTimelineRecord(entry)) return false;
  if (typeof entry.turnId !== "string" || entry.turnId.trim().length === 0) return false;
  if (!isPlainTimelineRecord(entry.item)) return false;
  const item = entry.item;
  if (typeof item.type !== "string") return false;
  // 快路径只接受普通纯聊天必经的完整消息条目；其他/未知事件类型保守回落完整主路径。
  if (item.type !== "user_message" && item.type !== "assistant_message") return false;
  if (typeof item.text !== "string") return false;
  const hasMessageId = typeof item.messageId === "string" && item.messageId.trim().length > 0;
  const hasClientMessageId = typeof item.clientMessageId === "string" && item.clientMessageId.trim().length > 0;
  return hasMessageId || hasClientMessageId;
}
/**
 * R134 r3 / D5 + r4 / Z2：completed 快路径权威 refresh 快照与 AskGuard isCompleteFacts 同源（共享 isCompleteAskGuardSnapshot），
 * 严格校验 id/status/显式 metadata/显式 labels（metadata/labels 必须非数组普通对象），并额外要求终态为 idle/closed。
 */
function isValidFastCompletedSnapshot(snapshot: unknown, agentId: string): snapshot is GoalAgentSnapshot {
  if (!isCompleteAskGuardSnapshot(snapshot, agentId)) return false;
  return snapshot.status === "idle" || snapshot.status === "closed";
}

export interface GoalTimelineEntry {
  turnId?: string | null;
  seqStart?: number;
  item?: { type?: string; text?: unknown; messageId?: unknown; clientMessageId?: unknown; callId?: unknown; outcome?: unknown; status?: unknown; state?: unknown; error?: unknown } | null;
}

export interface GoalListSubscription {
  ready: Promise<unknown>;
  subscribe(observer: { snapshot(snapshot: any): void; update(message: any): void; error?(error: unknown): void }): () => void;
  release(): Promise<void>;
}

export interface GoalAgentListItem extends Omit<GoalAgentSnapshot, "provider" | "model"> {
  provider?: string;
  model?: string | null;
}

export interface GoalHostRow {
  serverId: string | null;
  label?: string | null;
  status: string;
  connectedAt?: string | null;
  enabled?: boolean;
}

export interface GoalHostClient {
  agents: {
    list(options: {
      filter?: { labels?: Record<string, string>; includeBackground?: boolean };
      page?: { limit: number; cursor?: string };
    }): Promise<{ entries: ReadonlyArray<{ agent: { id?: string; status?: string; labels?: Readonly<Record<string, string>> | null } }>; pageInfo?: { hasMore?: boolean; nextCursor?: string | null } }>;
  };
  dispose?: () => Promise<void> | void;
}

export interface GoalHostsApi {
  list(): Promise<{ self?: { serverId?: string; label?: string | null }; hosts: ReadonlyArray<GoalHostRow> }>;
  client?(serverId: string): Promise<GoalHostClient>;
}

export interface GoalProviderUsageApi {
  listUsage?(): Promise<unknown>;
}

export interface GoalPaseoApi {
  agents: {
    ref(agentId: string): {
      refresh(): Promise<{ agent: GoalAgentSnapshot | null } | null>;
      send(text: string, options?: { messageId?: string; activeTurnBehavior?: string }): Promise<void>;
      setMetadata(patch: Record<string, unknown>): Promise<void>;
      queue?: {
        list?(): Promise<{ items?: ReadonlyArray<{ id?: unknown; messageId?: unknown; clientMessageId?: unknown }> } | null>;
        withdraw?(messageId: string): Promise<{ withdrawn?: boolean; reason?: string } | null>;
      };
      timeline: {
        refetch(options: { direction: "tail" | "before"; limit: number; wholeTurns: true; cursor?: { epoch: string; seq: number } }): Promise<{
          entries?: readonly GoalTimelineEntry[] | null;
          hasOlder?: boolean;
          startCursor?: { epoch: string; seq: number } | null;
        } | null>;
        /** R89：宿主公开 live stream（含 turn_canceled.nextTurnPending）；旧替身可缺省，归因自动回退。 */
        subscribe?(handler: (event: unknown) => void): ((() => void) & { ready?: Promise<unknown> });
      };
    };
    list(options: {
      filter?: { labels?: Record<string, string>; includeBackground?: boolean; includeArchived?: boolean };
      page?: { limit: number; cursor?: string };
      subscribe?: Record<string, never>;
    }): Promise<{
      entries: ReadonlyArray<{ agent: GoalAgentListItem }>;
      pageInfo: { hasMore: boolean; nextCursor?: string | null };
      subscription?: GoalListSubscription;
    }>;
  };
  hosts?: GoalHostsApi;
  providers?: GoalProviderUsageApi;
}

export interface GoalClock {
  now(): number;
  setTimer(callback: () => void, ms: number): number;
  clearTimer(handle: number): void;
}

const realClock: GoalClock = {
  now: () => Date.now(),
  setTimer: (callback, ms) => setTimeout(callback, ms) as unknown as number,
  clearTimer: handle => clearTimeout(handle),
};

/** R134 SW-H1：同一份 metadata 快照派生的 open/all 需求读面（生产由 RequirementService.itemsSnapshot 提供）。 */
export interface GoalRequirementSnapshot {
  openItems: readonly RequirementItem[];
  allItems: readonly RequirementItem[];
  metadata?: Readonly<Record<string, unknown>> | null;
}

/** R134 SW-H3：宿主 agent.turn.* payload（PluginHookAgent 形状；metadata 由真实宿主提供）。 */
export interface GoalTurnHookAgent {
  id: string;
  provider: string;
  metadata?: Readonly<Record<string, unknown>> | null;
  background?: unknown;
  parentAgentId?: unknown;
  parentAgent?: unknown;
  labels?: Readonly<Record<string, unknown>> | null;
  status?: string;
  nextTurnPending?: boolean;
  archived?: unknown;
  archivedAt?: unknown;
}

export interface GoalEngineOptions {
  tx: MetadataTransactionManager;
  paseo?: GoalPaseoApi;
  clock?: GoalClock;
  nonce?: () => string;
  log?: (message: string) => void;
  continuationDelayMs?: number;
  resumeWindowMs?: number;
  retryBackoffMs?: number[];
  maxRetries?: number;
  reconcileDebounceMs?: number;
  offlineLookbackUsers?: number;
  /** R134 SW-H1：合并读取 open/all 需求与 metadata 快照；传入引擎已取得的 metadata 时零额外 RPC。 */
  getRequirementSnapshot?: (agentId: string, metadata?: Readonly<Record<string, unknown>> | null) => Promise<GoalRequirementSnapshot>;
  getOpenRequirements?: (agentId: string) => Promise<readonly RequirementItem[]>;
  /** r2-6：需求全集（含已关闭/已并入），守卫用其 assignees 锁定曾登记过的子会话、严禁回退旧标签。 */
  getAllRequirements?: (agentId: string) => Promise<readonly RequirementItem[]>;
  switchGuard?: SwitchGuard;
  cadence?: GoalCadenceOverrides;
  random?: () => number;
  /** R117 S-03：目标观察订阅失效后的有界重建退避（测试可注入更短档位）。 */
  observationRetryDelaysMs?: readonly number[];
  observationRetrySteadyMs?: number;
  /** R125 r2：提问未发卡高精度粗筛评估器；GoalEngine 单一协调本回合全部提醒与 pending 重试。 */
  askGuard?: AskGuardEvaluator;
}

export type GoalWriteVerdict =
  | { ok: true; goal: GoalDoc; openRequirementsOverride?: { openIds: string[]; reason: string }; restored?: boolean; userRequested?: boolean }
  | { ok: false; reason: string };

/** 触发类型只保留 wake（定时器及所有普通唤醒）与 hook（实时回合钩子不回查历史补判）。 */
export type GoalReconcileTrigger = { kind: "wake" } | { kind: "hook" };

export interface AgentRuntime {
  gen: number;
  ops: number;
  timer: number | null;
  sending: { promise: Promise<unknown>; messageId: string } | null;
  running: boolean;
  rerun: boolean;
  localClearSince: number | null;
  closedSince: number | null;
  remoteProbe: { level: number; lastAt: number } | null;
  openSince: number | null;
  deferUntil: number | null;
  errorStreak: number;
  lastDoc: GoalDoc | null;
  lastLive: GoalLiveSnapshot | null;
  lastGuardBusy: boolean;
  preAuth: PreAuthSnapshot | null;
  evictAfterSend: boolean;
  /** R88 需求守卫：回合开始前的开放需求修订基线（仅内存；reliable=false 表示读取失败，本轮守卫降级未知）。 */
  requirementBaseline: { reliable: boolean; revisions: Map<string, number> } | null;
  /** R88：主控正常完成一轮的 handled 事实，绑定该 turnId 覆盖整个回合内的多次 reconcile，仅新回合 onTurnBefore/evict 才重置。 */
  guardOpportunity: { turnId: string | null; handledIds: string[]; reliable: boolean } | null;
  /** R126：有效租约抑制空着提醒时的 leaseUntil（唯一调度器据此在 leaseUntil+余量唤醒复查）；否则 null。 */
  requirementWakeLeaseUntil: number | null;
  /** R126：投影接近 validUntil 的续写时刻（仅在空闲且仍有可推进原始事实时排程）；否则 null。 */
  requirementProjectionRefreshAt: number | null;
  /** R126：sendGoal 最后一道租约闸门拦截专用提醒时登记 messageId，投递记账据此不把让位误记为失败/放弃。 */
  leaseBlockedGuardMessageId: string | null;
  /** R89：公开 agent_stream 影子事实，turnId → turn_canceled.nextTurnPending；仅内存、有界，缺失走快照/后继回退。 */
  cancelMarkers: Map<string, boolean>;
  timelineUnsub: ((() => void) & { ready?: Promise<unknown> }) | null;
  /** R89：按收到顺序当前打开的回合；用于后继/旧事件判定，不持久化。 */
  openTurnId: string | null;
  /** R89：已处理终局的 turnId（有界），重复/迟到同一终局幂等忽略。 */
  finishedTurnIds: Set<string>;
  /** R89-R2：本进程观察到的单调回合序号（有界），用于拒绝已打开/已提交新回合之后才首次到达的旧终局。 */
  turnSeqCounter: number;
  seenTurnSeq: Map<string, number>;
  latestOpenedTurnSeq: number;
  latestCommittedTurnSeq: number;
  /** R125：本回合 ask 自检候选（评估通过但尚未被任何载体消费）；由 reconcile 合并或 post 独立发送。 */
  askOffer: AskGuardOffer | null;
  /** R125：独立 ask pending 退避定时器（与目标唯一调度定时器分离，仅在有 ask pending 重试时存在）。 */
  askRetryTimer: number | null;
  /** R125：是否存在已知持久 ask pending（避免纯进度回合在 reconcile 后再做无意义的恢复 refresh）。 */
  askPendingTracked: boolean;
  /** R134 SW-H3：本回合是否已在 turn.before 确认走普通纯聊天快路径；只对同一 turnId 的 turn.after 生效。 */
  ordinaryChatPending: boolean;
  ordinaryChatTurnId: string | null;
}

const STOPPED_REASONS = new Set<GoalStopReason>(["user_stopped", "no_progress", "unrecoverable", "too_frequent", "retry_exhausted"]);
const RETRYABLE_REASONS = new Set<GoalStopReason>(["turn_failed", "network_timeout", "process_exit", "send_failed", "relay_missed", "unknown", "quota_wait", "native_loop_lost"]);
const BLOCKED_REASONS = new Set<GoalStopReason>([
  "turn_failed", "network_timeout", "process_exit", "quota_wait", "send_failed", "delivery_unknown", "agent_error", "relay_missed", "native_loop_lost", "unknown",
]);
const OFFLINE_PAGE_LIMIT = 100;
const OFFLINE_MAX_PAGES = 10;
/** R117 S-03：服务端目标观察订阅失效后的受控退避档位（首档 500ms 起，之后稳定 30s）。 */
export const GOAL_OBSERVATION_RETRY_DELAYS_MS = [500, 1_000, 2_000, 5_000, 10_000] as const;
export const GOAL_OBSERVATION_RETRY_STEADY_MS = 30_000;

export function parseGoalDoc(metadata: Readonly<Record<string, unknown>> | null | undefined, agentId: string): GoalDoc | null {
  const raw = metadata?.[GOAL_METADATA_KEY];
  if (raw === undefined || raw === null) return null;
  const parsed = goalDocSchema.safeParse(raw);
  if (!parsed.success || parsed.data.agentId !== agentId) return null;
  return parsed.data;
}

export function lastUserMessageText(entries: readonly GoalTimelineEntry[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const item = entries[index]?.item;
    if (item?.type === "user_message" && typeof item.text === "string") return item.text;
  }
  return null;
}

function truncated(value: string | undefined | null, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = sanitizeText(value).trim();
  if (!clean) return undefined;
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function classifyTurnFailure(message: string | undefined | null, code: string | undefined | null, guardStatus: SwitchGuardStatus = "idle"): GoalStopReason {
  return classifyGoalFailure(message, code, guardStatus).reason;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function turnKeyOf(turn: GoalLastTurn | undefined): string {
  return turn?.turnId ?? "__null__";
}

function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => stripUndefinedDeep(item)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = stripUndefinedDeep(v);
    }
    return out as T;
  }
  return value;
}

export interface ExecutionCleanupOptions {
  resetProgress?: boolean;
  clearSuspension?: boolean;
  clearWaiting?: boolean;
  preserveRecentContinuations?: boolean;
  /** R88：暂停/停止/关闭/归档/真实用户回合/目标改写时清空守卫去重与待发状态。 */
  clearRequirementWake?: boolean;
}

export function clearExecutionFacts(doc: GoalDoc, options: ExecutionCleanupOptions = {}): GoalDoc {
  const next: GoalDoc = {
    ...doc,
    retryPlan: undefined,
    failureStreak: undefined,
    recentContinuations: options.preserveRecentContinuations ? doc.recentContinuations : undefined,
    continuationIntent: undefined,
    awaitingAutoTurn: undefined,
    autoTurn: undefined,
    resumeRequestedAt: undefined,
    ...(options.resetProgress ? { continuationCount: 0, noProgressCount: 0, lastContinuedTurnId: null, continuedTurnIds: undefined } : {}),
    ...(options.clearSuspension ? { paused: undefined, obstruction: undefined } : {}),
    ...(options.clearWaiting ? { remoteWait: undefined, waitingLocal: undefined } : {}),
    ...(options.clearRequirementWake ? { requirementWake: undefined } : {}),
  };
  return stripUndefinedDeep(next);
}

/** R126 r2：一次守卫评估产出的投影事实草稿（即使 decision=null 的读失败也必须给出 fail-closed 草稿覆盖旧投影）。 */
interface RequirementWakeProjectionDraft {
  hasDispatchableWork: boolean | null;
  emptyIds: string[];
  emptyWakeEligible: boolean;
  fingerprint: string | null;
}

interface RequirementWakeEvaluation {
  decision: RequirementWakeDecision | null;
  projection: RequirementWakeProjectionDraft;
}

/** R134 SW-H1：投影发布计划（纯计算，供无写快速判定与事务内复核共用同一口径）。 */
type RequirementWakeProjectionPlan =
  | { kind: "keep" | "write"; admitted: true; projection: RequirementWakeProjection; refreshAt: number; shouldScheduleRefresh: boolean }
  | { kind: "clear" | "noop"; admitted: false; refreshAt: null; shouldScheduleRefresh: false };

/** R126 r2：专用 pending 经结构化租约 resolver 后的实际出站载荷。 */
interface RequirementWakeDedicatedPayload {
  pending: GoalRequirementWakePending;
  text: string;
  /** true=确含空着段；false=结构化确认不含空着段；undefined=未迁移的旧格式/未知（最终闸门遇有效租约 fail-closed）。 */
  carriesEmptySegment: boolean | undefined;
  /** R126 r6：本次真实出站正文是否确已包含绑定该载体的 R125 merged ask 自检段（决定送达时能否记 ask reminded）。 */
  includesMergedAsk: boolean;
}

/** R126 r3：旧格式专用 pending 在有效租约下的实时重判迁移结果。 */
type RequirementWakeLegacyResolution =
  | { kind: "not_legacy" }
  | { kind: "deferred" }
  | { kind: "cleared" }
  | { kind: "migrated"; payload: RequirementWakeDedicatedPayload };

const REQUIREMENT_WAKE_FAIL_CLOSED_PROJECTION: RequirementWakeProjectionDraft = {
  hasDispatchableWork: null,
  emptyIds: [],
  emptyWakeEligible: false,
  fingerprint: null,
};

export class GoalEngine {
  private options: GoalEngineOptions;
  private paseo: GoalPaseoApi | undefined;
  private clock: GoalClock;
  private nonce: () => string;
  private log: (message: string) => void;
  private delayMs: number;
  private windowMs: number;
  private debounceMs: number;
  private offlineLookbackUsers: number;
  private disposed = false;
  /** 每会话唯一内存记录：世代号、进行中操作数、唯一定时器句柄、在途发送、观察事实起点。 */
  private runtimes = new Map<string, AgentRuntime>();
  private fingerprint = new Map<string, string>();
  private observationUnsub: (() => void) | null = null;
  private observation: GoalListSubscription | null = null;
  private observationRetryTimer: number | null = null;
  private observationRetryAttempts = 0;
  private observationConnecting: Promise<boolean> | null = null;
  private observationLastRebuildError: unknown = null;
  private observationRetryDelays: readonly number[];
  private observationRetrySteadyMs: number;
  private background = new Set<Promise<unknown>>();
  private remoteCaptures = new Map<string, Set<Promise<void>>>();
  private probeCache: RemoteProbeCache = createRemoteProbeCache();
  private switchGuard: SwitchGuard | undefined;
  private askGuard: AskGuardEvaluator | undefined;
  private cadence: GoalCadenceConfig;
  private random: () => number;
  private childParents = new Map<string, string>();
  private childStatuses = new Map<string, string>();
  private guardTargets = new Set<string>();
  private guardUnobserve: (() => void) | null = null;
  /** R126：本插件引擎实例身份（投影 instanceId；重启/重载即换新，供 CHO 识别不同发布者）。 */
  private readonly requirementWakeInstanceId = randomUUID();
  /** R126：同一引擎实例内每个会话投影 seq 单调递增（即使运行态被淘汰重来也不回卷）。 */
  private requirementProjectionSeq = new Map<string, number>();
  /** R89：per-agent 生命周期短临界区串行 lane；post（withdraw/reconcile）在 lane 外执行。 */
  private lifecycleLanes = new Map<string, Promise<void>>();

  private static readonly CANCEL_MARKER_LIMIT = 64;
  private static readonly FINISHED_TURN_LIMIT = 64;
  private static readonly SEEN_TURN_SEQ_LIMIT = 128;

  constructor(options: GoalEngineOptions) {
    this.options = options;
    this.paseo = options.paseo;
    this.clock = options.clock ?? realClock;
    this.nonce = options.nonce ?? (() => randomUUID().slice(0, 8));
    this.log = options.log ?? (() => {});
    this.delayMs = options.continuationDelayMs ?? 1500;
    this.windowMs = options.resumeWindowMs ?? 30_000;
    this.debounceMs = options.reconcileDebounceMs ?? 200;
    this.offlineLookbackUsers = options.offlineLookbackUsers ?? 50;
    this.switchGuard = options.switchGuard;
    this.askGuard = options.askGuard;
    this.cadence = resolveGoalCadence(options.cadence);
    this.random = options.random ?? Math.random;
    const configuredDelays = options.observationRetryDelaysMs?.filter(value => typeof value === "number" && Number.isFinite(value) && value >= 0);
    this.observationRetryDelays = configuredDelays && configuredDelays.length > 0 ? [...configuredDelays] : GOAL_OBSERVATION_RETRY_DELAYS_MS;
    const configuredSteady = options.observationRetrySteadyMs;
    this.observationRetrySteadyMs = typeof configuredSteady === "number" && Number.isFinite(configuredSteady) && configuredSteady >= 0
      ? configuredSteady : GOAL_OBSERVATION_RETRY_STEADY_MS;
  }

  bind(paseo: GoalPaseoApi): void {
    if (!this.paseo) this.paseo = paseo;
  }

  private api(): GoalPaseoApi {
    if (!this.paseo) throw new Error("目标引擎尚未绑定宿主上下文");
    return this.paseo;
  }

  private track(work: Promise<unknown>): void {
    const settled = work.catch(() => {});
    this.background.add(settled);
    void settled.then(() => { this.background.delete(settled); });
  }

  private fail(scope: string, error: unknown): void {
    this.log(`[session-workbench] 目标引擎${scope}失败（非致命）：${sanitizeText(error)}`);
  }

  // ---- 单一 AgentRuntime 生命周期与唯一调度入口 ----

  private runtimeOf(agentId: string): AgentRuntime {
    let rt = this.runtimes.get(agentId);
    if (!rt) {
      rt = {
        gen: 0, ops: 0, timer: null, sending: null, running: false, rerun: false,
        localClearSince: null, closedSince: null, remoteProbe: null, openSince: null,
        deferUntil: null, errorStreak: 0, lastDoc: null, lastLive: null, lastGuardBusy: false,
        preAuth: null, evictAfterSend: false, requirementBaseline: null, guardOpportunity: null,
        requirementWakeLeaseUntil: null, requirementProjectionRefreshAt: null, leaseBlockedGuardMessageId: null,
        cancelMarkers: new Map(), timelineUnsub: null, openTurnId: null, finishedTurnIds: new Set(),
        turnSeqCounter: 0, seenTurnSeq: new Map(), latestOpenedTurnSeq: 0, latestCommittedTurnSeq: 0,
        askOffer: null, askRetryTimer: null, askPendingTracked: false,
        ordinaryChatPending: false, ordinaryChatTurnId: null,
      };
      this.runtimes.set(agentId, rt);
    }
    return rt;
  }

  private clearRuntimeTimer(rt: AgentRuntime): void {
    if (rt.timer !== null) {
      this.clock.clearTimer(rt.timer);
      rt.timer = null;
    }
  }

  private clearAskRetryTimer(rt: AgentRuntime): void {
    if (rt.askRetryTimer !== null) {
      this.clock.clearTimer(rt.askRetryTimer);
      rt.askRetryTimer = null;
    }
  }

  private resetRuntimeFacts(rt: AgentRuntime): void {
    rt.localClearSince = null;
    rt.closedSince = null;
    rt.remoteProbe = null;
    rt.openSince = null;
    rt.deferUntil = null;
    rt.errorStreak = 0;
    rt.requirementWakeLeaseUntil = null;
    rt.requirementProjectionRefreshAt = null;
    rt.leaseBlockedGuardMessageId = null;
  }

  // ---- R89：公开 live 影子标记 + 生命周期短临界区 ----

  private releaseTurnObservation(rt: AgentRuntime): void {
    const stop = rt.timelineUnsub;
    rt.timelineUnsub = null;
    if (!stop) return;
    try { stop(); } catch { /* 订阅释放失败不影响目标主流程 */ }
  }

  /**
   * R89：惰性、幂等订阅公开 handle.timeline.subscribe，只缓存 turn_canceled.nextTurnPending。
   * 订阅不可用/同步抛错/ready 拒绝都降级为无标记回退，绝不阻塞或改变目标状态本身。
   */
  private ensureTurnObservation(agentId: string): void {
    if (this.disposed) return;
    const rt = this.runtimeOf(agentId);
    if (rt.timelineUnsub) return;
    try {
      const timeline = this.paseo?.agents?.ref(agentId)?.timeline;
      if (!timeline || typeof timeline.subscribe !== "function") return;
      const stop = timeline.subscribe(message => this.observeTurnMarker(agentId, message, stop));
      if (typeof stop !== "function") return;
      rt.timelineUnsub = stop;
      const ready = stop.ready;
      if (ready && typeof ready.catch === "function") {
        void ready.catch(error => {
          if (rt.timelineUnsub === stop) rt.timelineUnsub = null;
          this.fail("回合取消标记订阅", error);
        });
      }
    } catch (error) {
      this.fail("回合取消标记订阅", error);
    }
  }

  /**
   * R89-R2 N-01：@getpaseo/client 0.22.4 `handle.timeline.subscribe(handler)` 交付的是协议 payload
   * `{ agentId, event }`（外层没有 `type:"agent_stream"`）；兼容读取外层直传对象，但必须先核对 agentId。
   * error/replacement/rewind/restored 同样是 `{ agentId, event:{type,...} }`。
   */
  private observeTurnMarker(agentId: string, message: unknown, stop?: (() => void) & { ready?: Promise<unknown> }): void {
    if (this.disposed || !message || typeof message !== "object") return;
    const raw = message as { agentId?: unknown; event?: unknown; type?: unknown; turnId?: unknown; nextTurnPending?: unknown };
    if (raw.agentId !== undefined && raw.agentId !== agentId) return;
    const event = raw.event && typeof raw.event === "object" ? raw.event : raw;
    const e = event as { type?: unknown; error?: unknown; turnId?: unknown; nextTurnPending?: unknown };
    if (e.type === "error") {
      // S-N01：SDK 在交付 error 后已自动 release 旧订阅；清掉失效句柄，下一次合法边界才能重新订阅。
      const existing = this.runtimes.get(agentId);
      if (existing && stop && existing.timelineUnsub === stop) existing.timelineUnsub = null;
      return;
    }
    if (e.type !== "turn_canceled" || typeof e.turnId !== "string" || e.turnId.length === 0) return;
    const rt = this.runtimeOf(agentId);
    rt.cancelMarkers.set(e.turnId, e.nextTurnPending === true);
    while (rt.cancelMarkers.size > GoalEngine.CANCEL_MARKER_LIMIT) {
      const oldest = rt.cancelMarkers.keys().next().value;
      if (typeof oldest !== "string") break;
      rt.cancelMarkers.delete(oldest);
    }
  }

  /** R89-R2 N-02：分配本进程单调回合序号；before 同时推进 latestOpened，终局首次出现只登记不冒充已提交。 */
  private allocateTurnSeq(rt: AgentRuntime, turnId: string, opened: boolean): number {
    rt.turnSeqCounter += 1;
    const seq = rt.turnSeqCounter;
    rt.seenTurnSeq.set(turnId, seq);
    while (rt.seenTurnSeq.size > GoalEngine.SEEN_TURN_SEQ_LIMIT) {
      let oldestId: string | null = null;
      let oldestSeq = Number.POSITIVE_INFINITY;
      for (const [id, n] of rt.seenTurnSeq) {
        if (n < oldestSeq) { oldestId = id; oldestSeq = n; }
      }
      if (oldestId === null) break;
      rt.seenTurnSeq.delete(oldestId);
    }
    if (opened) rt.latestOpenedTurnSeq = Math.max(rt.latestOpenedTurnSeq, seq);
    return seq;
  }

  /** 只有明确陈旧的旧终局可提前占 finished；异常/硬闸早退/当前打开回合的失败都绝不调用。 */
  private dropStaleTerminal(rt: AgentRuntime, turnId: string): void {
    this.rememberFinishedTurn(rt, turnId);
    rt.cancelMarkers.delete(turnId);
  }

  /** timeline 有序整轮：持久 lastTurn 的回合严格晚于本次迟到 event 的回合才允许在事务内拒收。 */
  private persistedTurnIsNewer(entries: readonly GoalTimelineEntry[], eventTurnId: string, persistedTurnId: string): boolean {
    if (eventTurnId === persistedTurnId) return false;
    let eventIndex = -1;
    let persistedIndex = -1;
    for (let index = 0; index < entries.length; index += 1) {
      const id = entries[index]?.turnId;
      if (eventIndex < 0 && id === eventTurnId) eventIndex = index;
      if (persistedIndex < 0 && id === persistedTurnId) persistedIndex = index;
    }
    return eventIndex >= 0 && persistedIndex >= 0 && persistedIndex > eventIndex;
  }

  /** timeline 有序整轮里最后一个非空 turnId。 */
  private latestTurnIdOf(entries: readonly GoalTimelineEntry[]): string | null {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const id = entries[index]?.turnId;
      if (typeof id === "string" && id.length > 0) return id;
    }
    return null;
  }

  /**
   * R89-R3（R2-F1）：仅对冷启动歧义的未见 turnId 使用更宽只读尾页。它只能证明“更旧”，绝不把缺席当成更新：
   * 1) 宽页中明确看见 event 整轮位于 anchor 之前 → 陈旧；
   * 2) event 为 canceled、宽页最新仍是 anchor 且完全不见 event → 远古取消；
   *    但本引擎自身正在投递续跑（preAuth/sending 在途）时不得套用 2)——宿主可能尚未把被停止的新回合写入 timeline，
   *    此时 manual-stop 是来作废在途旧授权的合法新事件（R57-T1 交错矩阵护栏），必须放行。
   * 其余（宽页明确 event 晚于 anchor、anchor 非最新、非 canceled 缺席、宽页读取失败）一律不判陈旧。
   */
  private widerTailProvesStale(
    entries: readonly GoalTimelineEntry[] | null,
    eventTurnId: string,
    anchorTurnId: string,
    outcomeKind: string | undefined,
    allowAbsentCanceled: boolean,
  ): boolean {
    if (entries === null || anchorTurnId === eventTurnId) return false;
    if (this.persistedTurnIsNewer(entries, eventTurnId, anchorTurnId)) return true;
    if (!allowAbsentCanceled || outcomeKind !== "canceled") return false;
    return this.latestTurnIdOf(entries) === anchorTurnId && !entries.some(entry => entry.turnId === eventTurnId);
  }

  private rememberFinishedTurn(rt: AgentRuntime, turnId: string): void {
    rt.finishedTurnIds.add(turnId);
    while (rt.finishedTurnIds.size > GoalEngine.FINISHED_TURN_LIMIT) {
      const oldest = rt.finishedTurnIds.values().next().value;
      if (typeof oldest !== "string") break;
      rt.finishedTurnIds.delete(oldest);
    }
  }

  /**
   * R89：只串行化事实计算与事务写入，不串行化 post（withdraw / reconcile），
   * 因而保持 R57-R1 真实用户抢占与既有单飞 reconcile 的并发语义。
   */
  private async enqueueLifecycle(agentId: string, work: () => Promise<(() => Promise<void> | void) | void>): Promise<void> {
    const previous = this.lifecycleLanes.get(agentId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(work);
    const tail = run.then(() => undefined, () => undefined);
    this.lifecycleLanes.set(agentId, tail);
    try {
      const post = await run;
      if (typeof post === "function") await post();
    } finally {
      if (this.lifecycleLanes.get(agentId) === tail) this.lifecycleLanes.delete(agentId);
    }
  }

  private maybeFinishEvict(agentId: string, rt: AgentRuntime): boolean {
    if (rt.evictAfterSend && rt.sending === null && rt.ops === 0 && !rt.running) {
      this.clearRuntimeTimer(rt);
      this.clearAskRetryTimer(rt);
      this.runtimes.delete(agentId);
      return true;
    }
    return false;
  }

  /** 归档、清除、完成时删除整个 AgentRuntime；若有在途发送/操作则保留 gen 至结束再删。 */
  private evictRuntime(agentId: string): void {
    const rt = this.runtimes.get(agentId);
    if (!rt) return;
    this.releaseTurnObservation(rt);
    rt.cancelMarkers.clear();
    rt.openTurnId = null;
    rt.finishedTurnIds.clear();
    rt.turnSeqCounter = 0;
    rt.seenTurnSeq.clear();
    rt.latestOpenedTurnSeq = 0;
    rt.latestCommittedTurnSeq = 0;
    this.clearRuntimeTimer(rt);
    this.clearAskRetryTimer(rt);
    rt.askOffer = null;
    rt.askPendingTracked = false;
    rt.ordinaryChatPending = false;
    rt.ordinaryChatTurnId = null;
    this.resetRuntimeFacts(rt);
    rt.rerun = false;
    rt.lastDoc = null;
    rt.lastLive = null;
    rt.lastGuardBusy = false;
    rt.preAuth = null;
    rt.requirementBaseline = null;
    rt.guardOpportunity = null;
    if (rt.sending !== null || rt.ops > 0 || rt.running) {
      rt.evictAfterSend = true;
    } else {
      this.runtimes.delete(agentId);
    }
  }

  private beginOperation(agentId: string): AgentRuntime {
    const rt = this.runtimeOf(agentId);
    rt.gen += 1;
    rt.ops += 1;
    return rt;
  }

  private endOperation(agentId: string): void {
    const rt = this.runtimes.get(agentId);
    if (!rt) return;
    rt.gen += 1;
    rt.ops = Math.max(0, rt.ops - 1);
    this.maybeFinishEvict(agentId, rt);
  }

  /** 控制/归档遇到在途发送时有界等待其返回，避免写入与受理回执互相覆盖。 */
  private async waitInFlightSend(agentId: string): Promise<void> {
    const pending = this.runtimes.get(agentId)?.sending?.promise;
    if (!pending) return;
    await withIoTimeout(pending.catch(() => undefined), 2_000, "send wait timeout").catch(() => undefined);
  }

  /**
   * 唯一调度入口：清旧句柄 → 纯函数 nextWakeAt 算下次唤醒 → 设唯一句柄（超长间隔分段）。
   * 全引擎仅此处为会话安排时钟，回调只执行 reconcile(agentId, { kind: "wake" })。
   */
  private reschedule(agentId: string, afterReconcile = false, hadError = false): void {
    const rt = this.runtimes.get(agentId);
    if (!rt) return;
    this.clearRuntimeTimer(rt);
    if (this.disposed || rt.evictAfterSend) return;
    const now = this.clock.now();
    const wakeAt = nextWakeAt(rt.lastDoc, rt.lastLive, {
      localClearSince: rt.localClearSince,
      closedSince: rt.closedSince,
      remoteProbe: rt.remoteProbe,
      openSince: rt.openSince,
      openDelayMs: this.delayMs,
      deferUntil: rt.deferUntil,
      guardBusy: rt.lastGuardBusy,
      requirementWakeLeaseUntil: rt.requirementWakeLeaseUntil,
      requirementProjectionRefreshAt: rt.requirementProjectionRefreshAt,
      windowMs: this.windowMs,
      cadence: this.cadence,
    }, now);
    if (wakeAt === null) {
      if (afterReconcile && !hadError) rt.errorStreak = 0;
      return;
    }
    let remaining = Math.max(0, wakeAt - now);
    if (afterReconcile && !hadError) {
      if (remaining === 0) {
        // 刚完成一次 reconcile 仍计算为立即到期（如发送闸门因外部并发放弃）：退避重查，严禁 0ms 空转。
        remaining = GOAL_WAIT_POLL_BACKOFF_MS[Math.min(rt.errorStreak, GOAL_WAIT_POLL_BACKOFF_MS.length - 1)]!;
        rt.errorStreak += 1;
      } else {
        rt.errorStreak = 0;
      }
    }
    const delay = Math.min(remaining, GOAL_RETRY_TIMER_CHUNK_MS);
    let handle = 0;
    handle = this.clock.setTimer(() => {
      const current = this.runtimes.get(agentId);
      if (!current || current.timer !== handle) return;
      current.timer = null;
      if (this.disposed) return;
      this.track(this.reconcile(agentId, { kind: "wake" }));
    }, delay);
    rt.timer = handle;
  }

  private scrubExecution(agentId: string, doc: GoalDoc, options: ExecutionCleanupOptions = {}): GoalDoc {
    const rt = this.runtimes.get(agentId);
    if (rt) {
      this.clearRuntimeTimer(rt);
      this.resetRuntimeFacts(rt);
    }
    return clearExecutionFacts(doc, options);
  }

  private syncDoc(agentId: string, doc: GoalDoc | null): void {
    const rt = this.runtimes.get(agentId);
    if (rt) rt.lastDoc = doc;
  }

  // ---- 外部切号守卫 ----

  private guardStatusOf(provider: string, agentId: string): SwitchGuardStatus {
    return this.switchGuard?.status?.(provider, agentId)
      ?? (this.switchGuard?.isBusy(provider, agentId) ? "switching" : "idle");
  }

  private static supportsGuard(provider: string | null | undefined): boolean {
    return provider === "antigravity" || Boolean(provider?.startsWith("antigravity/"));
  }

  private syncGuardTarget(agentId: string, provider: string | null | undefined, goal: GoalDoc | null): void {
    const tracked = goalVisible(goal) && GoalEngine.supportsGuard(provider);
    const changed = tracked ? !this.guardTargets.has(agentId) : this.guardTargets.has(agentId);
    if (tracked) this.guardTargets.add(agentId); else this.guardTargets.delete(agentId);
    if (changed) this.syncGuardObservation();
  }

  private syncGuardObservation(): void {
    if (this.disposed) return;
    const shouldObserve = this.guardTargets.size > 0 && typeof this.switchGuard?.observe === "function";
    if (shouldObserve && this.guardUnobserve === null) {
      this.guardUnobserve = this.switchGuard!.observe(() => {
        if (this.disposed) return;
        for (const id of [...this.guardTargets]) this.track(this.reconcile(id, { kind: "wake" }));
      });
    } else if (!shouldObserve && this.guardUnobserve !== null) {
      const stop = this.guardUnobserve;
      this.guardUnobserve = null;
      stop();
    }
  }

  private guardLastSwitchOf(provider: string, agentId: string): { id: string; at: number } | null {
    return this.switchGuard?.lastSwitch?.(provider, agentId) ?? null;
  }

  async readGoal(agentId: string): Promise<GoalDoc | null> {
    const snapshot = await this.api().agents.ref(agentId).refresh();
    return parseGoalDoc(snapshot?.agent?.metadata, agentId);
  }

  // ---- 唯一发送出口 + 世代/操作闸门 + 排队撤回 ----

  private async sendGoal(
    agentId: string,
    text: string,
    action: string,
    ref: string,
    explicitMessageId?: string,
    wakePayload?: { carriesEmptySegment?: boolean },
  ): Promise<boolean> {
    const rt = this.runtimeOf(agentId);
    const gen = rt.gen;
    const managed = action === "goal-continue" || action === "goal-relay";
    // R125：提问未发卡守卫复用同一 sendGoal 唯一出口（queue + messageId 归属核对），
    // 但与 R112 的 goal-requirement-wake 区分身份，绝不清理/改写目标的 requirementWake 状态。
    const requirementGuardWake = action === REQUIREMENT_WAKE_ACTION;
    const askGuardWake = action === ASK_WITHOUT_CARD_WAKE_ACTION;
    const guardWake = requirementGuardWake || askGuardWake;
    const latest = await this.api().agents.ref(agentId).refresh();
    const latestSnap = latest?.agent;
    if (!latestSnap || this.isArchivedSnapshot(latestSnap)) return false;
    const latestGoal = parseGoalDoc(latestSnap.metadata, agentId);
    if (latestGoal && latestGoal.archivedAt !== null) return false;
    const messageId = explicitMessageId ?? `${GOAL_MESSAGE_PREFIX}${action}:${agentId}:${ref}:${this.nonce()}`;
    // R126 r3/r5：发送前最后一道租约闸门仍只认结构化标记、绝不扫正文；但有效租约下采取 fail-closed：
    // carriesEmptySegment===false 才放行（确认不含空着段的结构化载荷：纯 waiting-only、clean baseText 普通续跑等）；
    // true（确含空着段，等待上层让位/切换）或 undefined（未迁移旧格式/未知元数据）一律拒发，并触发上层实时重判迁移。
    // R125 的 ask-without-card 守卫是独立身份（askGuardWake）：复用 sendGoal 出口但绝不接 CHO requirement-wake 租约让位，保持上游 R125 逻辑原样。
    if ((requirementGuardWake || managed) && wakePayload?.carriesEmptySegment !== false) {
    const lease = readRequirementWakeLease(latestSnap.metadata, agentId, this.clock.now());
    if (lease.active) {
          const curRt = this.runtimes.get(agentId);
          if (curRt) {
            curRt.requirementWakeLeaseUntil = lease.lease.leaseUntil;
            if (requirementGuardWake) curRt.leaseBlockedGuardMessageId = messageId;
          }
    // managed 续跑在下一轮 deliverPending 会按结构化 baseText/waitingOnlyText 选择载荷后照常发送；
    // 这里直接拒发整条只会发生在租约恰在两次快照之间出现的极窄竞态，普通续跑不会静默丢失。
    return false;
    }
    }
    if (managed) {
      const current = latestGoal?.continuationIntent;
      if (!latestGoal || !goalVisible(latestGoal) || latestGoal.paused === true || !current || current.sentAt !== undefined
        || current.messageId !== messageId || current.text !== text || current.action !== action) return false;
      const live = this.liveOf(latestSnap, agentId);
      if (!(live.status === "idle" || live.status === "closed" || live.status === "error")) return false;
      if (live.nextTurnPending === true || (live.waitingOn ?? 0) > 0 || (live.localWaitingOn ?? 0) > 0 || (live.backgroundWork?.count ?? 0) > 0) return false;
    }
    const refHandle = this.api().agents.ref(agentId);
    // 最终同步闸门：比较 gen 与 ops 后立即同步调用 send，中间没有任何 await。
    const cur = this.runtimes.get(agentId);
    if (!cur || cur.gen !== gen || (managed && cur.ops !== 0)) return false;
    const owned = managed || guardWake;
    const dispatched = refHandle.send(text, { messageId, activeTurnBehavior: owned ? "queue" : "steer" });
    const fullWork = (async (): Promise<"accepted" | "withdrawn" | "lookup_only"> => {
      await dispatched;
      if (!owned) return "accepted";
      return await settleDispatchedOwnership(refHandle, messageId, () => {
        const nowRt = this.runtimes.get(agentId);
        return !nowRt || nowRt.gen !== gen || nowRt.ops > 0;
      });
    })();
    const tracked = fullWork.catch(() => undefined);
    cur.sending = { promise: tracked, messageId };
    let settlement: "accepted" | "withdrawn" | "lookup_only";
    try {
      settlement = await fullWork;
    } finally {
      if (cur.sending?.promise === tracked) cur.sending = null;
      this.maybeFinishEvict(agentId, cur);
    }
    if (guardWake) {
      if (settlement === "accepted") return true;
      if (requirementGuardWake && settlement === "withdrawn") {
        // 排队提醒在投递前被竞争回合/操作挤掉：清掉同编号 pending，绝不改写已提醒指纹。
        await this.clearRequirementWakePending(agentId, messageId);
      }
      return false;
    }
    if (!managed) return true;
    if (settlement === "withdrawn") {
      const snapshot = cur.preAuth?.messageId === messageId ? cur.preAuth : undefined;
      cur.preAuth = null;
      await this.patchGoal(agentId, (fresh, at) => {
        const rolled = rollbackWithdrawnDoc(fresh, messageId, at, snapshot);
        return rolled ? stripUndefinedDeep(rolled) : null;
      });
      // R125 r2：续跑载体在投递前被撤回（从未送达），随载体合并的 ask pending 一并放弃，绝不重启换号。
      await this.abandonAskCarrier(agentId, messageId);
      return false;
    }
    if (settlement === "lookup_only") {
      await this.patchGoal(agentId, (fresh, at) => {
        const current = fresh.continuationIntent;
        if (!current || current.messageId !== messageId || current.sentAt !== undefined) return null;
        return stripUndefinedDeep({ ...fresh, updatedAt: at, continuationIntent: { ...current, lookupOnly: true } });
      });
      return false;
    }
    return true;
  }

  private async patchGoal(agentId: string, mutate: (fresh: GoalDoc, now: number) => GoalDoc | null): Promise<GoalDoc | null> {
    let updated: GoalDoc | null = null;
    await this.options.tx.run(agentId, async tx => {
      const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!fresh) return;
      const next = mutate(fresh, this.clock.now());
      if (!next) return;
      if (sameJson(stripUndefinedDeep(fresh), next)) { updated = fresh; return; }
      await tx.write({ [GOAL_METADATA_KEY]: next });
      updated = next;
    });
    if (updated) this.syncDoc(agentId, updated);
    return updated;
  }

  /**
   * 用户停止/暂停/关闭/归档或真实用户抢先使执行事实作废时，撤回本插件仍挂在宿主队列的消息。
   * 0.22.3 宿主 Stop 只把队列挂起保留（delivery.js hold），后续任一提示受理会放行旧正文；
   * 这里在作废边界主动 withdraw，保证停止后不再有旧正文被宿主新受理。只读查询+撤回，best-effort，
   * 不新增定时器、不改变计数；already_dispatching/not_found 视为已离开队列，交由回合事实处理。
   * S1：前缀收窄为仅目标引擎托管的 goal-continue/goal-relay，绝不误撤同前缀的其他模块消息
   *（如 v0.3.2 多选卡片提交 session-workbench:choices:*）。
   */
  private async withdrawQueuedPluginMessages(agentId: string): Promise<void> {
    if (this.disposed) return;
    const queue = this.api().agents.ref(agentId).queue;
    if (!queue || typeof queue.list !== "function" || typeof queue.withdraw !== "function") return;
    // 唯一身份函数：撤目标引擎托管的 goal-continue/goal-relay 与 R88 专用守卫提醒 goal-requirement-wake；
    // 绝不误撤 choices 回传或其他插件通知。
    const isManaged = (v: unknown): v is string => typeof v === "string" && (isGoalManagedMessageId(v) || isRequirementWakeMessageId(v) || isAskWithoutCardWakeMessageId(v));
    try {
      const state = await withIoTimeout(Promise.resolve(queue.list()), GOAL_REMOTE_QUERY_TIMEOUT_MS);
      const items = (state?.items ?? []) as ReadonlyArray<{ id?: unknown; messageId?: unknown; clientMessageId?: unknown }>;
      for (const item of items) {
        const id = [item?.id, item?.messageId, item?.clientMessageId].find(isManaged);
        if (!id) continue;
        await withIoTimeout(Promise.resolve(queue.withdraw(id)), GOAL_REMOTE_QUERY_TIMEOUT_MS).catch(() => undefined);
      }
    } catch {
      // 查询/撤回失败不抛：结果未知时不改动计数，后续由回合事实与核对协议兜底。
    }
  }

  // ---- 控制 RPC ----

  async control(input: GoalControlInput): Promise<GoalControlOutput> {
    if (this.disposed) throw new Error("会话工作台插件已停止");
    if (input.action === "get") return { goal: await this.readGoal(input.agentId) };
    const agentId = input.agentId;
    if (input.action === "resume") {
      let doc!: GoalDoc;
      this.beginOperation(agentId);
      try {
        await this.waitInFlightSend(agentId);
        doc = await this.options.tx.run(agentId, async tx => {
          const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
          if (!goalVisible(existing)) throw new Error(`会话 ${agentId} 没有生效目标，无法恢复（已删除/已完成/已取消的目标不能复活）`);
          const now = this.clock.now();
          const next: GoalDoc = {
            ...this.scrubExecution(agentId, existing, { resetProgress: true, clearSuspension: true, clearWaiting: true, clearRequirementWake: true }),
            active: true, status: "active", archivedAt: null, updatedAt: now, resumeRequestedAt: now,
          };
          await tx.write({ [GOAL_METADATA_KEY]: next });
          return next;
        });
        this.syncDoc(agentId, doc);
        this.ensureTurnObservation(agentId);
      } finally {
        this.endOperation(agentId);
      }
      await this.reconcile(agentId, { kind: "wake" });
      return { goal: (await this.readGoal(agentId)) ?? doc };
    }
    this.beginOperation(agentId);
    try {
      await this.waitInFlightSend(agentId);
      return await this.controlMutate(input);
    } finally {
      this.endOperation(agentId);
    }
  }

  private async sendNoticeOrThrow(agentId: string, message: string, action: string, rev: number, failPrefix: string): Promise<void> {
    try {
      await this.sendGoal(agentId, message, action, String(rev));
    } catch (error) {
      throw new Error(`${failPrefix}：${sanitizeText(error)}`);
    }
  }

  private async controlMutate(input: Exclude<GoalControlInput, { action: "get" | "resume" }>): Promise<GoalControlOutput> {
    const agentId = input.agentId;
    if (input.action === "set") {
      const { doc, replaced } = await this.setGoalTransaction(agentId, input.text, "user");
      if (!doc) throw new Error("目标写入失败");
      if (input.notify === true) {
        await this.sendNoticeOrThrow(agentId, replaced ? buildGoalUpdateMessage(doc) : buildGoalStartMessage(doc), replaced ? "goal-update" : "goal-set", doc.revision, "目标已保存，但通知发送失败");
      }
      return { goal: doc };
    }
    if (input.action === "update") {
      const baseline = await hostTurnBaseline(this.api(), agentId);
      const doc = await this.options.tx.run(agentId, async tx => {
        const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
        if (!existing) throw new Error(`会话 ${agentId} 没有会话目标，无法编辑`);
        if (!goalVisible(existing)) throw new Error(`会话 ${agentId} 没有生效的会话目标，无法编辑（已删除/已完成/已取消或已归档的目标不能复活）`);
        const now = this.clock.now();
        const entry: GoalHistoryEntry = { text: input.text, changeNote: input.changeNote?.trim() || "用户手动编辑目标", source: "user", at: now };
        const next: GoalDoc = stripUndefinedDeep({
          ...this.scrubExecution(agentId, existing, { clearRequirementWake: true }),
          text: input.text, revision: existing.revision + 1, active: true, status: "active", archivedAt: null, updatedAt: now,
          baselineTurnId: baseline.ok ? baseline.turnId : undefined,
          baselineAt: baseline.ok ? now : undefined,
          history: [...(existing.history ?? []), entry].slice(-GOAL_HISTORY_LIMIT),
        });
        await tx.write({ [GOAL_METADATA_KEY]: next });
        return next;
      });
      this.syncDoc(agentId, doc);
      this.ensureTurnObservation(agentId);
      this.reschedule(agentId);
      // S1：编辑作废旧意图后主动撤回仍挂起的本插件续跑消息，避免宿主后续放行旧正文。
      await this.withdrawQueuedPluginMessages(agentId);
      if (input.notify !== false) {
        await this.sendNoticeOrThrow(agentId, buildGoalUpdateMessage(doc), "goal-update", doc.revision, "目标已保存，但变更通知发送失败");
      }
      return { goal: doc };
    }
    if (input.action === "pause") return { goal: await this.pauseGoal(agentId) };
    const status = input.action === "delete" ? "deleted" : input.action === "complete" ? "completed" : "cancelled";
    const doc = await this.closeGoal(agentId, status);
    if ((input.action === "delete" || input.action === "complete") && doc) {
      const snapshot = await this.api().agents.ref(agentId).refresh();
      if (snapshot?.agent?.status === "running") {
        const isDelete = input.action === "delete";
        await this.sendNoticeOrThrow(
          agentId,
          isDelete ? buildGoalExitMessage() : buildGoalCompleteNoticeMessage(),
          isDelete ? "goal-exit" : "goal-complete-exit",
          doc.revision,
          isDelete ? "目标已删除，但退出指令发送失败" : "目标已标记完成，但结束通知发送失败",
        );
      }
    }
    return { goal: doc };
  }

  private async pauseGoal(agentId: string): Promise<GoalDoc> {
    const doc = await this.options.tx.run(agentId, async tx => {
      const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!goalVisible(existing)) throw new Error(`会话 ${agentId} 没有生效目标，无法暂停（已删除/已完成/已取消的目标不能暂停）`);
      const next: GoalDoc = {
        ...this.scrubExecution(agentId, existing, { preserveRecentContinuations: true, clearWaiting: true, clearRequirementWake: true }),
        updatedAt: this.clock.now(),
        paused: true,
      };
      await tx.write({ [GOAL_METADATA_KEY]: next });
      return next;
    });
    this.syncDoc(agentId, doc);
    this.reschedule(agentId);
    await this.withdrawQueuedPluginMessages(agentId);
    try { await this.clearRequirementWakeProjection(agentId); } catch (error) { this.fail("需求唤醒投影清理", error); }
    const snapshot = await this.api().agents.ref(agentId).refresh();
    if (snapshot?.agent?.status === "running") {
      await this.sendNoticeOrThrow(agentId, buildGoalPauseMessage(), "goal-pause", doc.revision, "目标已暂停，但暂停通知发送失败");
    }
    return doc;
  }

  private async closeGoal(agentId: string, status: "completed" | "cancelled" | "deleted"): Promise<GoalDoc | null> {
    let terminalSnapshot: { metadata?: Readonly<Record<string, unknown>> | null; archived?: unknown; archivedAt?: unknown } | null = null;
    const closed = await this.options.tx.run(agentId, async tx => {
      const snapshot = await tx.refresh();
      terminalSnapshot = snapshot?.agent ?? null;
      const existing = parseGoalDoc(terminalSnapshot?.metadata, agentId);
      if (!existing) return null;
      if (!existing.active && existing.status === status) return existing;
      const next: GoalDoc = {
        ...this.scrubExecution(agentId, existing, { resetProgress: true, clearSuspension: true, clearWaiting: true, clearRequirementWake: true }),
        active: false, status, updatedAt: this.clock.now(),
      };
      await tx.write({ [GOAL_METADATA_KEY]: next });
      return next;
    });
    // R126 r7：delete/complete/cancel 终态清理同源收敛：scrub 已移除 requirementWake.pending 时仍须按旧载体/ask state 放弃 merged ask，防孤儿占住后续新目标。
    if (terminalSnapshot) {
      try { await this.cleanupInactiveRequirementWakeCarriers(agentId, terminalSnapshot, { forceTerminal: true }); } catch (error) { this.fail("目标终态需求唤醒残留清理", error); }
    }
    this.evictRuntime(agentId);
    await this.withdrawQueuedPluginMessages(agentId);
    try { await this.clearRequirementWakeProjection(agentId); } catch (error) { this.fail("需求唤醒投影清理", error); }
    if (closed && !goalVisible(closed)) this.syncGuardTarget(agentId, null, null);
    return closed;
  }

  // ---- /goal 命令与目标创建事务 ----

  private buildActiveGoalDoc(
    agentId: string,
    existing: GoalDoc | null,
    text: string,
    now: number,
    extra: Partial<GoalDoc>,
  ): GoalDoc {
    // R109：只有仍活跃可见（active && archivedAt === null）的旧目标才算“整体替换”；
    // completed/deleted/cancelled（或已归档）的旧文档只是历史记录，此时写入的是全新目标，
    // 不能沿用旧目标的执行事实与创建时间。
    const activeExisting = goalVisible(existing) ? existing : null;
    const base = activeExisting ?? newGoalDoc(agentId, text, now);
    return stripUndefinedDeep({
      ...this.scrubExecution(agentId, base, { resetProgress: true, clearSuspension: true, clearWaiting: true, clearRequirementWake: true }),
      text, active: true, status: "active", archivedAt: null,
      // revision 契约（R109 核查）：REQ-18/REQ-20、start.test「start 允许：目标已完成/已删除（非生效）时可新建，revision 递增」
      // 与既有 set 通知 messageId 断言均要求修订号单调递增；通知 messageId 形状为
      // session-workbench:<goal-set|goal-update>:<agentId>:<revision>:<nonce>，生产 nonce 每次取 randomUUID 片段（同 revision 也不会同 id），
      // 但关闭后重设仍沿用 existing.revision + 1、绝不回退到 1：保持同一会话的修订号永不回卷，避免与旧目标的历史消息标识混淆。
      revision: existing ? existing.revision + 1 : 1,
      // createdAt 契约（R109）：仅活跃旧目标被整体替换时沿用原 createdAt；旧目标已关闭后新建的全新目标取本次 now。
      createdAt: activeExisting ? activeExisting.createdAt : now,
      updatedAt: now,
      nativeGoalProvider: null, lastTurn: undefined, origin: "user", rationale: undefined, triggerMessageId: undefined, history: undefined,
      ...extra,
    });
  }

  private async applyCommand(agentId: string, command: GoalCommand, provider: string, model: string | null): Promise<void> {
    if (command.kind === "clear") { await this.closeGoal(agentId, "cancelled"); return; }
    if (command.kind === "pause") { await this.control({ agentId, action: "pause" }); return; }
    if (command.kind === "resume") { await this.control({ agentId, action: "resume" }); return; }
    this.runtimeOf(agentId).evictAfterSend = false;
    await this.options.tx.run(agentId, async tx => {
      const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      const now = this.clock.now();
      if (goalVisible(existing) && existing.text === command.text) {
        if (existing.lastActiveProvider !== provider || existing.lastActiveModel !== model) {
          const patched = { ...existing, lastActiveProvider: provider, lastActiveModel: model, updatedAt: now };
          await tx.write({ [GOAL_METADATA_KEY]: patched });
          this.syncDoc(agentId, patched);
        }
        return;
      }
      const next = this.buildActiveGoalDoc(agentId, existing, command.text, now, { lastActiveProvider: provider, lastActiveModel: model });
      await tx.write({ [GOAL_METADATA_KEY]: next });
      this.syncDoc(agentId, next);
    });
    this.reschedule(agentId);
  }

  private async setGoalTransaction(
    agentId: string,
    text: string,
    origin: GoalOrigin,
    extras: { rationale?: string; triggerMessageId?: string; rejectIfActive?: boolean } = {},
  ): Promise<{ doc: GoalDoc | null; replaced: boolean }> {
    let replaced = false;
    let rejected = false;
    const baseline = await hostTurnBaseline(this.api(), agentId);
    this.runtimeOf(agentId).evictAfterSend = false;
    const doc = await this.options.tx.run(agentId, async tx => {
      const snapshot = await tx.refresh();
      const existing = parseGoalDoc(snapshot?.agent?.metadata, agentId);
      if (extras.rejectIfActive && goalVisible(existing)) { rejected = true; return null; }
      // R109：replaced 只表示“替换仍活跃可见的旧目标”（goalVisible：active 且未归档）；
      // 已 completed/deleted/cancelled 的旧文档不算替换，set(notify:true) 必须走 goal-set 启动通知与启动文案。
      replaced = goalVisible(existing);
      const now = this.clock.now();
      const next = this.buildActiveGoalDoc(agentId, existing, text, now, {
        origin,
        baselineTurnId: baseline.ok ? baseline.turnId : undefined,
        baselineAt: baseline.ok ? now : undefined,
        rationale: origin === "ai" ? extras.rationale : undefined,
        triggerMessageId: origin === "ai" ? extras.triggerMessageId : undefined,
        lastActiveProvider: snapshot?.agent?.provider ?? existing?.lastActiveProvider ?? null,
        lastActiveModel: snapshot?.agent?.model ?? null,
      });
      await tx.write({ [GOAL_METADATA_KEY]: next });
      return next;
    });
    if (rejected || !doc) return { doc: null, replaced };
    this.syncDoc(agentId, doc);
    this.ensureTurnObservation(agentId);
    this.reschedule(agentId);
    return { doc, replaced };
  }

  // ---- AI 工具写入口 ----

  private async rootRejection(agentId: string, caller: { parentAgentId?: string | null; background?: boolean }): Promise<string | null> {
    if (caller.background === true) return "后台会话不能操作目标模式，只有交互式根会话可以调用";
    if (typeof caller.parentAgentId === "string" && caller.parentAgentId.length > 0) return "子会话不能操作目标模式，只有交互式根会话可以调用";
    let snap: GoalAgentSnapshot | null | undefined;
    try { snap = (await this.api().agents.ref(agentId).refresh())?.agent; } catch { return "无法读取会话快照，核实失败，未写入任何数据"; }
    if (!snap) return "无法读取会话快照，核实失败，未写入任何数据";
    const parentLabel = snap.labels?.["paseo.parent-agent-id"];
    if ((typeof parentLabel === "string" && parentLabel.trim().length > 0) || snap.background === true) {
      return "子会话或后台会话不能操作目标模式，只有交互式根会话可以调用";
    }
    return null;
  }

  async startVerified(agentId: string, text: string, rationale: string, caller: { parentAgentId?: string | null; background?: boolean }): Promise<GoalWriteVerdict> {
    if (this.disposed) return { ok: false, reason: "会话工作台插件已停止，无法启动目标模式" };
    const rootReason = await this.rootRejection(agentId, caller);
    if (rootReason) return { ok: false, reason: rootReason };
    if (goalVisible(await this.readGoal(agentId))) return { ok: false, reason: "本会话已有生效目标，不能重复启动；如需调整目标请改用 session_goal_update" };
    let entries: readonly GoalTimelineEntry[];
    try {
      entries = (await this.api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true }))?.entries ?? [];
    } catch {
      return { ok: false, reason: "无法读取会话时间线，无法核实触发来源，未启动目标模式" };
    }
    const inbound = latestInboundMessage(entries);
    if (!inbound) return { ok: false, reason: "本回合没有找到入站消息，无法核实触发来源，未启动目标模式" };
    if (inbound.kind === "plugin") return { ok: false, reason: "本回合由插件自身的续跑/接力消息触发，不能自行启动目标模式" };
    if (inbound.kind === "plugin-control") return { ok: false, reason: "本回合由插件自身发出的通知消息触发，不能自行启动目标模式" };
    if (inbound.kind === "non-user") return { ok: false, reason: "本回合由其他会话的消息/通知或定时任务触发，不能自行启动目标模式" };
    const triggerMessageId = inbound.messageId ?? inbound.clientMessageId ?? undefined;
    const { doc } = await this.setGoalTransaction(agentId, text, "ai", { rationale, triggerMessageId, rejectIfActive: true });
    if (!doc) return { ok: false, reason: "本会话已有生效目标，不能重复启动；如需调整目标请改用 session_goal_update" };
    return { ok: true, goal: doc };
  }

  private async isRealUserTurn(agentId: string): Promise<boolean> {
    try {
      const entries = (await this.api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true }))?.entries ?? [];
      const kind = latestInboundMessage(entries)?.kind;
      // 用户主动答卡与真实用户消息同级：均属于用户交互回合（S-01）。
      return kind === "user" || kind === "user-card";
    } catch { return false; }
  }

  async updateVerified(agentId: string, text: string, changeNote: string, caller: { parentAgentId?: string | null; background?: boolean }): Promise<GoalWriteVerdict> {
    if (this.disposed) return { ok: false, reason: "会话工作台插件已停止，无法更新目标" };
    const rootReason = await this.rootRejection(agentId, caller);
    if (rootReason) return { ok: false, reason: rootReason };
    this.beginOperation(agentId);
    try {
      const userRequested = await this.isRealUserTurn(agentId);
      let updated: GoalDoc | null = null;
      let restored = false;
      await this.options.tx.run(agentId, async tx => {
        const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
        if (!goalVisible(fresh)) return;
        const now = this.clock.now();
        const entry: GoalHistoryEntry = { text, changeNote, source: "ai", at: now };
        const hadStop = fresh.paused === true || fresh.obstruction !== undefined || fresh.continuationCount > 0 || (fresh.noProgressCount ?? 0) > 0;
        const cleaned = this.scrubExecution(agentId, fresh, userRequested ? { resetProgress: true, clearSuspension: true, clearRequirementWake: true } : {});
        const next: GoalDoc = {
          ...cleaned, text, revision: fresh.revision + 1, updatedAt: now,
          history: [...(fresh.history ?? []), entry].slice(-GOAL_HISTORY_LIMIT),
          ...(userRequested ? { resumeRequestedAt: now } : {}),
        };
        await tx.write({ [GOAL_METADATA_KEY]: next });
        updated = next;
        restored = userRequested && hadStop;
      });
      if (!updated) return { ok: false, reason: "本会话没有生效目标，无法更新；请先用 session_goal_start 启动" };
      this.syncDoc(agentId, updated);
      this.ensureTurnObservation(agentId);
      this.reschedule(agentId);
      return { ok: true, goal: updated, restored, userRequested };
    } finally {
      this.endOperation(agentId);
    }
  }

  async closeVerified(
    agentId: string,
    status: "completed" | "cancelled",
    caller: { parentAgentId?: string | null; background?: boolean },
    override: { allowOpenRequirements?: boolean; openRequirementsReason?: string } = {},
  ): Promise<GoalWriteVerdict> {
    if (this.disposed) return { ok: false, reason: "会话工作台插件已停止，无法关闭目标" };
    const rootReason = await this.rootRejection(agentId, caller);
    if (rootReason) return { ok: false, reason: rootReason };
    let openRequirementsOverride: { openIds: string[]; reason: string } | undefined;
    if (status === "completed" && (this.options.getOpenRequirements || this.options.getRequirementSnapshot)) {
      let openItems: readonly RequirementItem[] = [];
      try { openItems = await this.readOpenRequirements(agentId); } catch (error) { this.fail("未闭需求读取", error); }
      if (openItems.length > 0) {
        if (override.allowOpenRequirements !== true) {
          const list = openItems.map(item =>
            `- ${item.id} [${item.status}] ${item.title}${item.doneWhen?.trim() ? `（完成标准：${item.doneWhen.trim()}）` : ""}`).join("\n");
          return {
            ok: false,
            reason: `本会话仍有 ${openItems.length} 条未关闭需求，默认不能标记目标完成。请先逐条处置：doneWhen 已实测达成的标 done，需等待确认的改标 waiting，用户撤销的标 cancelled；确需带未闭需求关闭目标时，传 allowOpenRequirements: true 并在 openRequirementsReason 写清理由。\n未关闭需求：\n${list}`,
          };
        }
        const reason = override.openRequirementsReason?.trim();
        if (!reason) {
          return { ok: false, reason: "已传 allowOpenRequirements: true 但缺少 openRequirementsReason（或为纯空白）：请用一句话说明为何带未关闭需求关闭目标（如剩余需求转入下一目标、用户确认搁置），再重试。" };
        }
        openRequirementsOverride = { openIds: openItems.map(item => item.id), reason };
      }
    }
    this.beginOperation(agentId);
    try {
      let closed: GoalDoc | null = null;
      await this.options.tx.run(agentId, async tx => {
        const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
        if (!goalVisible(fresh)) return;
        closed = {
          ...this.scrubExecution(agentId, fresh, { resetProgress: true, clearSuspension: true, clearWaiting: true, clearRequirementWake: true }),
          active: false, status, updatedAt: this.clock.now(),
        };
        await tx.write({ [GOAL_METADATA_KEY]: closed });
      });
      if (!closed) return { ok: false, reason: "本会话当前没有生效目标，无需关闭" };
      this.evictRuntime(agentId);
      try { await this.clearRequirementWakeProjection(agentId); } catch (error) { this.fail("需求唤醒投影清理", error); }
      this.syncGuardTarget(agentId, null, null);
      return { ok: true, goal: closed, ...(openRequirementsOverride ? { openRequirementsOverride } : {}) };
    } finally {
      this.endOperation(agentId);
    }
  }

  // ---- 离线 /goal 回查 ----

  async recoverOfflineGoal(agentId: string): Promise<boolean> {
    if (this.disposed) return false;
    try {
      const snap = (await this.api().agents.ref(agentId).refresh())?.agent;
      if (!snap || snap.metadata?.[GOAL_METADATA_KEY] != null) return false;
      const entries = await this.offlineEntries(agentId);
      let users = 0; let cut = 0;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i]?.item?.type === "user_message" && ++users >= this.offlineLookbackUsers) { cut = i; break; }
      }
      const window = entries.slice(cut);
      let command: GoalCommand | null = null; let commandIndex = -1;
      for (let i = window.length - 1; i >= 0; i -= 1) {
        const item = window[i]?.item;
        if (item?.type === "user_message" && typeof item.text === "string") {
          const parsed = parseGoalCommand(item.text);
          if (parsed) { command = parsed; commandIndex = i; break; }
        }
      }
      if (!command || command.kind !== "set") return false;
      const afterText = window.slice(commandIndex + 1)
        .filter(e => e.item?.type === "assistant_message" && typeof e.item.text === "string")
        .map(e => e.item!.text as string).join("\n");
      if (detectGoalMarker(afterText) !== null) return false;
      let created: GoalDoc | null = null;
      await this.options.tx.run(agentId, async tx => {
        if ((await tx.refresh())?.agent?.metadata?.[GOAL_METADATA_KEY] != null) return;
        const next: GoalDoc = { ...newGoalDoc(agentId, command!.text, this.clock.now()), origin: "user", lastActiveProvider: snap.provider, lastActiveModel: snap.model ?? null };
        await tx.write({ [GOAL_METADATA_KEY]: next });
        created = next;
      });
      if (!created) return false;
      const rt = this.runtimeOf(agentId);
      rt.evictAfterSend = false;
      rt.lastDoc = created;
      this.reschedule(agentId);
      return true;
    } catch (error) {
      this.fail("离线目标回查", error);
      return false;
    }
  }

  private async offlineEntries(agentId: string): Promise<readonly GoalTimelineEntry[]> {
    const collected: GoalTimelineEntry[] = [];
    const seen = new Set<number>();
    let cursor: { epoch: string; seq: number } | undefined;
    let users = 0;
    for (let page = 0; page < OFFLINE_MAX_PAGES; page += 1) {
      const result = await this.api().agents.ref(agentId).timeline.refetch({
        direction: cursor ? "before" : "tail", limit: OFFLINE_PAGE_LIMIT, wholeTurns: true, ...(cursor ? { cursor } : {}),
      });
      const fresh: GoalTimelineEntry[] = [];
      for (const entry of result?.entries ?? []) {
        if (typeof entry.seqStart === "number") { if (seen.has(entry.seqStart)) continue; seen.add(entry.seqStart); }
        fresh.push(entry);
      }
      collected.unshift(...fresh);
      users += fresh.filter(e => e.item?.type === "user_message").length;
      if (users >= this.offlineLookbackUsers || !result?.hasOlder || !result.startCursor) break;
      cursor = result.startCursor;
    }
    return collected;
  }

  private async turnEntries(agentId: string, turnId: string | null): Promise<readonly GoalTimelineEntry[]> {
    const entries = (await this.api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true }))?.entries ?? [];
    return turnId === null ? entries : entries.filter(entry => entry.turnId === turnId);
  }

  /** R89：一次公开尾读同时给出本回合条目与最新整轮 turnId，供“后继已出现”的乱序/迟到回退。 */
  private async turnObservation(agentId: string, turnId: string | null): Promise<{ entries: readonly GoalTimelineEntry[]; rawEntries: readonly GoalTimelineEntry[]; latestTurnId: string | null }> {
    const raw = (await this.api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true }))?.entries ?? [];
    let latestTurnId: string | null = null;
    for (let index = raw.length - 1; index >= 0; index -= 1) {
      const id = raw[index]?.turnId;
      if (typeof id === "string" && id.length > 0) { latestTurnId = id; break; }
    }
    return { entries: turnId === null ? raw : raw.filter(entry => entry?.turnId === turnId), rawEntries: raw, latestTurnId };
  }

  private requirementDigest(metadata: Readonly<Record<string, unknown>> | null | undefined): string {
    const raw = metadata?.[REQUIREMENTS_METADATA_KEY];
    if (raw === undefined || raw === null) return "";
    try { return createHash("sha256").update(JSON.stringify(raw)).digest("hex").slice(0, 16); } catch { return ""; }
  }

  private childDigest(snapshot: { waitingOn?: number; localWaitingOn?: number; backgroundWork?: { count: number } | null; pendingPermissions?: readonly unknown[] } | null | undefined): string {
    return [
      snapshot?.waitingOn ?? "", snapshot?.localWaitingOn ?? "", snapshot?.backgroundWork?.count ?? "",
      Array.isArray(snapshot?.pendingPermissions) ? snapshot!.pendingPermissions.length : (typeof snapshot?.pendingPermissions === "number" ? snapshot!.pendingPermissions : ""),
    ].join("|");
  }

  // ---- 生命周期钩子 ----

  /**
   * R50：ChoiceService 在创建/提交/撤回卡片落盘后主动通知。立即以宿主新鲜快照重评估目标状态并刷新唯一
   * 定时器（待确认 → waiting_user/recheckAt=最早到期；清零后恢复原状态流转）；与在途 reconcile 串行合并。
   */
  async onChoicesChanged(agentId: string): Promise<void> {
    if (this.disposed || !agentId) return;
    await this.reconcile(agentId, { kind: "hook" });
  }

  // ---- R134 SW-H3：普通无目标/无需求账本/无待确认卡/非 /goal 的顶层聊天快路径 ----

  private eventMetadataOf(agent: GoalTurnHookAgent | null | undefined): Readonly<Record<string, unknown>> | undefined {
    const metadata = (agent as { metadata?: unknown } | null | undefined)?.metadata;
    return metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? metadata as Readonly<Record<string, unknown>>
      : undefined;
  }

  /**
   * 仅当宿主 payload 明确携带 metadata 快照（真实 PluginHookAgent 恒有；旧单测省略时保持原完整链路），
   * 且可确定性确认：顶层、非后台/子会话、无目标文档、无需求账本（新旧键皆无）、无待确认卡、无 ask pending、无残留投影。
   * /goal 指令由调用方在 turn.before / turn.after 读取时间线后排除。
   */
  private ordinaryChatEligible(agent: GoalTurnHookAgent | null | undefined): boolean {
    try {
      if (!agent || typeof agent !== "object") return false;
      const metadata = this.eventMetadataOf(agent);
      if (!metadata) return false;
      if (agent.background === true) return false;
      if (isChildSessionSignals({ labels: agent.labels, parentAgentId: agent.parentAgentId, parentAgent: agent.parentAgent })) return false;
      if (metadata[GOAL_METADATA_KEY] !== undefined && metadata[GOAL_METADATA_KEY] !== null) return false;
      const legacyKey = REQUIREMENTS_LEGACY_METADATA_KEY as string;
      if (metadata[REQUIREMENTS_METADATA_KEY] !== undefined && metadata[REQUIREMENTS_METADATA_KEY] !== null) return false;
      if (metadata[legacyKey] !== undefined && metadata[legacyKey] !== null) return false;
      if (summarizePendingChoices(metadata[CHOICES_METADATA_KEY], this.clock.now(), agent.id).count > 0) return false;
      if (readAskGuardState(metadata).pending) return false;
      const residualProjection = metadata[REQUIREMENT_WAKE_PROJECTION_METADATA_KEY];
      if (residualProjection !== undefined && residualProjection !== null) return false;
      return true;
    } catch {
      return false;
    }
  }

  private markFastTurnFinished(rt0: AgentRuntime, turnId: string | null): void {
    if (turnId === null) return;
    this.rememberFinishedTurn(rt0, turnId);
    rt0.cancelMarkers.delete(turnId);
    const seq = rt0.seenTurnSeq.get(turnId) ?? this.allocateTurnSeq(rt0, turnId, false);
    rt0.latestCommittedTurnSeq = Math.max(rt0.latestCommittedTurnSeq, seq);
    rt0.openTurnId = null;
  }

  /**
   * R134 SW-H3 + H2：普通纯聊天 completed 回合只做最小必需读取：
   * - 1 次权威 timeline.refetch（取整回合 entries / 排除 /goal 指令 / 提取 assistant 文本）；
   * - 若启用 R125 守卫：1 次权威 refresh 得完整快照（含 status/labels），连同 entries/assistantText 交给 evaluate 复用（H2）。
   * 无目标/需求事务、无基线 refresh、无 reconcile、无 projection 读取/写入。
   * 返回 {handled:false} 表示读取后发现 /goal 指令或会话已不满足快路径条件 → 回落完整原链路（不丢任何行为）。
   */
  private async processOrdinaryChatAfter(
    event: { agent: GoalTurnHookAgent; turnId: string | null; outcome: { kind: string; error?: { message?: string; code?: string }; reason?: string }; recovered?: boolean },
    rt0: AgentRuntime,
  ): Promise<{ handled: false } | { handled: true; post?: () => Promise<void> | void }> {
    const agentId = event.agent.id;
    const outcomeKind = event.outcome?.kind ?? "unknown";
    // R134 r2 / Y2：仅严格 outcome.kind==="completed" 才可能走快路径；failed/canceled/其它非 completed
    // 一律 fail-closed 交回完整主路径（绝不提前标回合完成、吞掉回合进行中并发写入/恢复的目标）。
    if (outcomeKind !== "completed") return { handled: false };
    let rawEntries: readonly GoalTimelineEntry[];
    try {
      const page = await this.api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
      // Y2：读取抛错、返回畸形/空条目、或没有覆盖本回合条目 → 事实不确定，必须回落完整主路径。
      if (!page || !Array.isArray(page.entries) || page.entries.length === 0) return { handled: false };
      // r3/D4：逐元素严格校验非 null 普通对象 + 完整有效 item；[null]/残缺对象等绝不进入 filter/assistantText 造成异常或误判完整。
      if (!page.entries.every(entry => isCompleteFastTimelineEntry(entry))) return { handled: false };
      rawEntries = page.entries;
    } catch (error) {
      this.fail("普通聊天回合观察", error);
      return { handled: false };
    }
    if (this.disposed) return { handled: false };
    const entries = event.turnId === null ? rawEntries : rawEntries.filter(entry => entry.turnId === event.turnId);
    if (entries.length === 0) return { handled: false };
    // r4/Z1：集合级完整度——当前完成回合至少含 1 条可用的 assistant_message（非空文本）才可复用快路径；
    // 仅合法 user_message 的残缺集合无法支撑 R125 检测，必须 fail-closed 回落完整主路径重新拉取。
    const hasUsableAssistantMessage = entries.some(entry =>
      entry.item?.type === "assistant_message" && typeof entry.item.text === "string" && entry.item.text.trim().length > 0);
    if (!hasUsableAssistantMessage) return { handled: false };
    const text = lastUserMessageText(entries);
    const command = text === null ? null : parseGoalCommand(text);
    if (command) return { handled: false }; // /goal 指令交给完整原链路处理（applyCommand/启动/幂等/续跑）
    const assistantText = entries
      .filter(entry => entry.item?.type === "assistant_message" && typeof entry.item.text === "string")
      .map(entry => entry.item!.text as string).join("\n");
    let askOffer: AskGuardOffer | null = null;
    // Y2：无论是否启用 askGuard，快路径都必须以权威 refresh 复核（不能用陈旧 after payload 代替）。
    // 读取抛错或返回 null/undefined 都是状态不确定 → 不标完成、不写候选，回落完整主路径重读处理并发目标。
    let snapshot: GoalAgentSnapshot | null | undefined;
    try {
      snapshot = ((await this.api().agents.ref(agentId).refresh()) as { agent?: GoalAgentSnapshot | null } | null)?.agent;
    } catch (error) {
      this.fail("普通聊天回合后处理", error);
      return { handled: false };
    }
    if (!snapshot || this.disposed) return { handled: false };
    // r3/D5：仅 truthy 不够；缺有效非空同 agent id 或 status 非预期终态（idle/closed）一律 fail-closed 回落完整主路径。
    if (!isValidFastCompletedSnapshot(snapshot, agentId)) return { handled: false };
    // 权威快照复核：回合进行中若新建了待确认卡/ask pending/目标/需求，或该会话实为子会话/后台 → 回落完整链路。
    const stillOrdinary = this.ordinaryChatEligible({
      id: agentId,
      provider: snapshot.provider ?? event.agent.provider,
      metadata: snapshot.metadata,
      labels: snapshot.labels,
      background: (snapshot as { background?: unknown }).background ?? event.agent.background,
      parentAgentId: (snapshot as { parentAgentId?: unknown }).parentAgentId ?? event.agent.parentAgentId,
      parentAgent: (snapshot as { parentAgent?: unknown }).parentAgent ?? event.agent.parentAgent,
      status: snapshot.status,
      nextTurnPending: snapshot.nextTurnPending,
    });
    if (!stillOrdinary) return { handled: false };
    if (this.askGuard && event.turnId !== null) {
      try {
        const facts: AskGuardTurnFacts = { snapshot: snapshot as AskGuardTurnFacts["snapshot"], entries: rawEntries, assistantText, turnId: event.turnId };
        askOffer = await this.askGuard.evaluate(event as any, { paseo: this.api() as any, signal: new AbortController().signal }, facts);
      } catch (error) {
        this.fail("提问未发卡守卫评估", error);
        return { handled: false };
      }
    }
    if (this.disposed) return { handled: false };
    const rtNow = this.runtimes.get(agentId) ?? rt0;
    rtNow.askOffer = askOffer;
    if (this.askGuard?.hasObservedPending?.(agentId) === true) rtNow.askPendingTracked = true;
    this.markFastTurnFinished(rt0, event.turnId);
    const post = this.askGuard ? async (): Promise<void> => {
      if (!this.disposed) await this.settleAskAfterTurn(agentId);
    } : undefined;
    return { handled: true, ...(post ? { post } : {}) };
  }

  async onTurnBefore(event: { agent: GoalTurnHookAgent; turnId: string | null }): Promise<void> {
    if (this.disposed) return;
    await this.enqueueLifecycle(event.agent.id, () => this.processTurnBefore(event));
  }

  private async processTurnBefore(event: { agent: GoalTurnHookAgent; turnId: string | null }): Promise<(() => Promise<void> | void) | void> {
    if (this.disposed) return;
    const agentId = event.agent.id;
    const rtBefore = this.runtimeOf(agentId);
    rtBefore.openTurnId = event.turnId;
    rtBefore.ordinaryChatPending = false;
    rtBefore.ordinaryChatTurnId = null;
    if (event.turnId !== null) this.allocateTurnSeq(rtBefore, event.turnId, true);
    let shouldReconcile = false;
    let deferredControl: "resume" | "pause" | "cancel" | null = null;
    this.beginOperation(agentId);
    try {
      const rt = this.runtimes.get(agentId);
      if (rt) rt.guardOpportunity = null;
      const eventMetadata = this.eventMetadataOf(event.agent);
      if (this.ordinaryChatEligible(event.agent)) {
        // 宿主 payload 的 metadata 快照已确定性确认：顶层、无目标/需求账本/待确认卡/ask pending/残留投影。
        // 跳过需求基线读取、回合前事务与 hook 后 reconcile（零 RPC）；/goal 指令统一在 turn.after 的
        // 最小时间线读取中识别并回落完整链路启动，绝不吞指令。
        const rtNow = this.runtimes.get(agentId);
        if (rtNow) {
          rtNow.ordinaryChatPending = true;
          rtNow.ordinaryChatTurnId = event.turnId;
          rtNow.requirementBaseline = null;
          rtNow.guardOpportunity = null;
          rtNow.askOffer = null;
          return;
        }
      }
      await this.captureRequirementBaseline(agentId, eventMetadata);
      await this.settleRemoteCaptures(agentId);
      const entries = await this.turnEntries(agentId, event.turnId);
      const text = lastUserMessageText(entries);
      const command = text === null ? null : parseGoalCommand(text);
      if (command) {
        if (command.kind === "resume" || command.kind === "pause" || command.kind === "clear") {
          deferredControl = command.kind === "clear" ? "cancel" : command.kind;
        } else {
          const snapshot = await this.api().agents.ref(agentId).refresh();
          await this.applyCommand(agentId, command, event.agent.provider, snapshot?.agent?.model ?? null);
          this.ensureTurnObservation(agentId);
        }
      }
      if (!deferredControl) {
        const inbound = latestInboundMessage(entries);
        // S-03：等待期专用守卫提醒是插件一次性事实通知，不是用户/普通续跑回合；消费它时不得清掉等待子会话事实。
    // R112/R125 r2：一次性守卫事实通知（R112 专用提醒 + 独立 ask 自检）都是非托管插件控制消息，
    // 入站回合必须保留 waitingLocal；此前只认 R112 前缀，ask 前缀被归为普通 plugin-control 误清等待事实。
    const oneTimeGuardFactInbound = inbound?.kind === "plugin-control"
      && (isRequirementWakeMessageId(inbound.messageId) || isAskWithoutCardWakeMessageId(inbound.messageId));
        let realUserScrub = false;
        await this.options.tx.run(agentId, async tx => {
          if (this.disposed) return;
          const snap = (await tx.refresh())?.agent;
          if (this.disposed) return;
          const fresh = parseGoalDoc(snap?.metadata, agentId);
          if (!fresh || !goalVisible(fresh)) return;
          this.ensureTurnObservation(agentId);
          const now = this.clock.now();
          const intent = fresh.continuationIntent;
          const sentMessageId = intent?.messageId ?? null;
          const inboundMessageId = inbound?.kind === "user" || inbound?.kind === "user-card"
            ? (inbound.messageId ?? inbound.clientMessageId ?? null)
            : inbound?.kind === "plugin" || inbound?.kind === "plugin-control" ? inbound.messageId : null;
          const matchesSent = sentMessageId !== null && inboundMessageId !== null && inboundMessageId === sentMessageId;
          // S-01：唯一身份函数只认 goal-continue/goal-relay；choices 回传（user-card）是用户主动交互。
          const ours = matchesSent || (inbound?.kind === "plugin" && isGoalManagedMessageId(inbound.messageId));
          const awaiting = fresh.awaitingAutoTurn === true && !fresh.autoTurn;
          const realUser = (inbound?.kind === "user" || inbound?.kind === "user-card") && !ours;
          const autoTurn = ours || (!realUser && awaiting && (inbound?.kind === "non-user" || inbound === null));
        const cleaned = realUser ? this.scrubExecution(agentId, fresh, { resetProgress: true, clearRequirementWake: true }) : fresh;
          if (realUser) realUserScrub = true;
          const next: GoalDoc = stripUndefinedDeep({
            ...cleaned,
            updatedAt: now,
    waitingLocal: oneTimeGuardFactInbound ? fresh.waitingLocal : undefined,
            switchRelay: undefined,
            resumeRequestedAt: undefined,
            retryPlan: undefined,
            lastTurn: undefined,
            awaitingAutoTurn: realUser ? undefined : (autoTurn ? false : fresh.awaitingAutoTurn),
            continuationIntent: (realUser || awaiting || (ours && intent?.sentAt !== undefined)) ? undefined : fresh.continuationIntent,
            ...(autoTurn ? { autoTurn: { turnId: event.turnId, requirementDigest: this.requirementDigest(snap?.metadata), childDigest: this.childDigest(snap as any) } } : {}),
            ...(realUser && (fresh.obstruction?.reason === "user_stopped" || fresh.obstruction?.reason === "no_progress") ? { obstruction: undefined } : {}),
          });
          const rt = this.runtimes.get(agentId);
          if (rt) { rt.localClearSince = null; rt.closedSince = null; rt.openSince = null; }
          if (this.disposed) return;
          await tx.write({ [GOAL_METADATA_KEY]: next });
          if (this.disposed) return;
          this.syncDoc(agentId, next);
        });
        if (realUserScrub) await this.withdrawQueuedPluginMessages(agentId);
        shouldReconcile = true;
      }
    } catch (error) {
      this.fail("回合前处理", error);
    } finally {
      this.endOperation(agentId);
    }
    return async () => {
      if (this.disposed) return;
      if (deferredControl) {
        try { await this.control({ agentId, action: deferredControl }); } catch (error) { this.fail("回合前命令执行", error); }
        return;
      }
      if (shouldReconcile && !this.disposed) await this.reconcile(agentId, { kind: "hook" });
    };
  }

  async onTurnAfter(event: { agent: GoalTurnHookAgent; turnId: string | null; outcome: { kind: string; error?: { message?: string; code?: string }; reason?: string }; recovered?: boolean }): Promise<void> {
    if (this.disposed) return;
    await this.enqueueLifecycle(event.agent.id, () => this.processTurnAfter(event));
  }

  private async processTurnAfter(event: { agent: GoalTurnHookAgent; turnId: string | null; outcome: { kind: string; error?: { message?: string; code?: string }; reason?: string }; recovered?: boolean }): Promise<(() => Promise<void> | void) | void> {
    if (this.disposed) return;
    const agentId = event.agent.id;
    const rt0 = this.runtimeOf(agentId);
    // R89-R2 N-02/N-03：只有已明确陈旧或已成功提交/同终态幂等的 turnId 才在 finishedTurnIds 中。
    // 同一 turnId 已收口则永不重复触碰事实；旧回合首次迟到必须早于一切事务写入被拒收。
    if (event.turnId !== null && rt0.finishedTurnIds.has(event.turnId)) return;
    // R89-R3（R2-F2）：入口只丢弃“内存明确见过且严格更旧”的回合；未见过的 turnId 既可能是双丢 hook 的新回合，
    // 也可能是冷启动后迟到的旧回合，必须继续读 timeline 由权威最新整轮/更宽尾页证明，绝不在此盲目丢弃或占序号。
    const seenSeqAtEntry = event.turnId !== null ? rt0.seenTurnSeq.get(event.turnId) : undefined;
    if (event.turnId !== null && seenSeqAtEntry !== undefined) {
      const openConflictOlder = rt0.openTurnId !== null && rt0.openTurnId !== event.turnId && seenSeqAtEntry < rt0.latestOpenedTurnSeq;
      const strictlyOlder = seenSeqAtEntry < Math.max(rt0.latestOpenedTurnSeq, rt0.latestCommittedTurnSeq);
      if (openConflictOlder || strictlyOlder) {
        this.dropStaleTerminal(rt0, event.turnId);
        return;
      }
    }
    // R134 SW-H3：仅对 turn.before 已确认且权威 payload 仍满足普通纯聊天条件的同一 turnId 走快路径；
    // 若回合中新建卡片/目标/需求或读到 /goal 指令，processOrdinaryChatAfter 返回 handled:false 并回落完整业务。
    const fastArmed = rt0.ordinaryChatPending && rt0.ordinaryChatTurnId === event.turnId && this.ordinaryChatEligible(event.agent);
    if (rt0.ordinaryChatPending) {
      rt0.ordinaryChatPending = false;
      rt0.ordinaryChatTurnId = null;
    }
    if (fastArmed) {
      const fast = await this.processOrdinaryChatAfter(event, rt0);
      if (fast.handled) return fast.post;
    }
    const wasOpenTurn = event.turnId !== null && rt0.openTurnId === event.turnId;
    let committed = false;
    let idempotentTerminal = false;
    let staleTerminal = false;
    let stoppedByUser = false;
    let handledForTurn: string[] = [];
    let handledReliable = true;
    let outcomeKind = "unknown";
    // R134 SW-H2：保存引擎在 turn.after 已取得的权威快照/整回合 entries/assistant 文本，供 R125 守卫评估复用。
    let authoritativeSnap: GoalAgentSnapshot | undefined;
    let guardObservedEntries: readonly GoalTimelineEntry[] | null = null;
    let guardAssistantText: string | null = null;
    this.beginOperation(agentId);
    try {
      await this.settleRemoteCaptures(agentId);
      const observed = await this.turnObservation(agentId, event.turnId);
      guardObservedEntries = observed.rawEntries;
      // R89-R3：seenSeq 已知且未在入口淘汰的回合由内存序证明不旧（含 C 已 before 但 tail 暂未追上的在线新回合），
      // 直接免于冷启动歧义核查；未见过的回合若 observed.latest===event，则宿主权威证实它就是最新整轮（双丢 hook 的新 B）。
      const observedIsLatest = event.turnId !== null && observed.latestTurnId === event.turnId;
      const coldAmbiguous = event.turnId !== null && seenSeqAtEntry === undefined && !observedIsLatest;
      let widerEntries: readonly GoalTimelineEntry[] | null | undefined;
      const loadWiderEntries = async (): Promise<readonly GoalTimelineEntry[] | null> => {
        if (widerEntries !== undefined) return widerEntries;
        try {
          const page = await this.api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 10, wholeTurns: true });
          widerEntries = page?.entries ?? [];
        } catch (error) {
          this.fail("旧回合宽尾页顺序核查", error);
          widerEntries = null;
        }
        return widerEntries;
      };
      // 事务前唯一锚点：旧 openTurnId 仍是宿主最新整轮，而未见过的 event 声称自己刚终局。
      // 仅此罕见歧义分支按需读取一次更宽尾页；正常热态/最新即 event 零额外请求。
      if (coldAmbiguous && event.turnId !== null) {
        const openAnchor = rt0.openTurnId;
        if (openAnchor !== null && openAnchor !== event.turnId && observed.latestTurnId === openAnchor) {
          const wider = await loadWiderEntries();
          if (this.disposed) return;
          if (this.widerTailProvesStale(wider, event.turnId, openAnchor, event.outcome?.kind, rt0.sending === null && rt0.preAuth === null)) {
            this.dropStaleTerminal(rt0, event.turnId);
            return;
          }
        }
      }
      const entries = observed.entries;
      const text = lastUserMessageText(entries);
      const command = text === null ? null : parseGoalCommand(text);
      if (command) {
        const snapshot = await this.api().agents.ref(agentId).refresh();
        await this.applyCommand(agentId, command, event.agent.provider, snapshot?.agent?.model ?? null);
      }
      const assistantText = entries
        .filter(e => e.item?.type === "assistant_message" && typeof e.item.text === "string")
        .map(e => e.item!.text as string).join("\n");
      guardAssistantText = assistantText;
      const marker = detectGoalMarker(assistantText);
      if (marker === "complete") { await this.closeGoal(agentId, "completed"); return; }
      if (marker === "cancelled") { await this.closeGoal(agentId, "cancelled"); return; }

      const now = this.clock.now();
      const inbound = latestInboundMessage(entries);
      const guardStatus = this.guardStatusOf(event.agent.provider, agentId);
      outcomeKind = event.outcome?.kind ?? "unknown";
      if (outcomeKind === "completed") {
        const computed = await this.computeHandledRequirementIds(agentId, this.eventMetadataOf(event.agent));
        handledForTurn = computed.handledIds;
        handledReliable = computed.reliable;
      }
      let failureClass: GoalFailureClassification | undefined;
      let resetAt: number | null = null;
      if (guardStatus !== "switching" && outcomeKind === "failed") {
        failureClass = classifyGoalFailure(event.outcome?.error?.message, event.outcome?.error?.code, guardStatus);
        if (failureClass.kind === "quota") resetAt = await this.resolveQuotaResetAt(event.outcome?.error?.message, event.agent.provider, now);
      } else if (guardStatus !== "switching" && outcomeKind !== "completed" && outcomeKind !== "canceled") {
        failureClass = { kind: "transient", reason: "unknown" };
      }
      await this.options.tx.run(agentId, async tx => {
        if (this.disposed) return;
        const snap = (await tx.refresh())?.agent;
        if (this.disposed) return;
        if (snap) authoritativeSnap = snap as unknown as GoalAgentSnapshot;
        const fresh = parseGoalDoc(snap?.metadata, agentId);
        if (!fresh || !goalVisible(fresh)) return;
        // R89-R3（R2-F1）：冷启动未见过的 turnId 在事务内用新鲜持久 lastTurn 做锚点，先看已取回的整轮 raw；
        // 若真实 limit:1 尾页只有 anchor（更早的 event 不在页内），仅在此歧义分支按需读一次 limit:10 宽尾页再证明。
        if (event.turnId !== null && fresh.lastTurn?.turnId && fresh.lastTurn.turnId !== event.turnId) {
          const anchor = fresh.lastTurn.turnId;
          if (this.persistedTurnIsNewer(observed.rawEntries, event.turnId, anchor)) {
            staleTerminal = true;
            return;
          }
          if (coldAmbiguous && observed.latestTurnId === anchor) {
            const wider = await loadWiderEntries();
            if (this.disposed) return;
            if (this.widerTailProvesStale(wider, event.turnId, anchor, event.outcome?.kind, rt0.sending === null && rt0.preAuth === null)) {
              staleTerminal = true;
              return;
            }
          }
        }
        const mapped = outcomeKind === "completed" || outcomeKind === "failed" || outcomeKind === "canceled" ? outcomeKind : "unknown";
        if (event.turnId !== null && fresh.lastTurn && fresh.lastTurn.turnId === event.turnId && fresh.lastTurn.outcome === mapped) {
          // N-03：实时权威的同 turnId 同映射终态幂等命中视为已收口（可清 open/占 finished）；
          // recovered 是补判而非权威落盘，即使命中同终态也绝不占位，后续实时钩子仍可按原语义处理。
          if (event.recovered !== true) idempotentTerminal = true;
          return;
        }
        // R57-F1 硬不变量：recovered 补判在事务内拿到最新持久文档后，凡已存在 paused/阻碍（尤其
        // user_stopped）或同 turnId 已有 canceled/failed 终态，一律绝不覆盖 lastTurn、绝不增 noProgressCount、
        // 绝不清除阻碍。实时权威 turn.after（非 recovered）不受此限，仍可正常落盘。
        if (event.recovered === true) {
          if (fresh.paused === true || fresh.obstruction !== undefined) return;
          if (event.turnId !== null && fresh.lastTurn?.turnId === event.turnId
            && (fresh.lastTurn.outcome === "canceled" || fresh.lastTurn.outcome === "failed")) return;
        }
        // S-01：唯一身份函数只认 goal-continue/goal-relay；choices 回传按用户主动交互回合处理。
        const ours = inbound?.kind === "plugin" && isGoalManagedMessageId(inbound.messageId);
        const externalPlugin = inbound?.kind === "plugin-control" || (inbound?.kind === "plugin" && !ours);
        const realUser = inbound?.kind === "user" || inbound?.kind === "user-card";
        const autoRecorded = fresh.autoTurn !== undefined && (fresh.autoTurn.turnId === null || event.turnId === null || fresh.autoTurn.turnId === event.turnId);
        const auto = autoRecorded || (fresh.autoTurn === undefined && fresh.awaitingAutoTurn === true) || ours;
        const interruptedBySwitch = guardStatus === "switching" && (outcomeKind === "failed" || outcomeKind === "canceled");
        const lastTurn: GoalLastTurn = {
          turnId: event.turnId, outcome: mapped, at: now,
          ...(mapped === "failed" && truncated(event.outcome?.error?.message, 500) ? { message: truncated(event.outcome?.error?.message, 500)! } : {}),
          ...(mapped === "failed" && truncated(event.outcome?.error?.code ?? undefined, 160) ? { code: truncated(event.outcome?.error?.code ?? undefined, 160)! } : {}),
          ...(mapped === "canceled" && truncated(event.outcome?.reason, 200) ? { cancelReason: truncated(event.outcome?.reason, 200)! } : {}),
          ...(interruptedBySwitch ? { interruptedBySwitch: true } : {}),
          ...(event.recovered ? { recovered: true } : {}),
        };

        let next: GoalDoc = {
          ...fresh, updatedAt: now, nativeGoalProvider: null, switchRelay: undefined, lastTurn,
          retryPlan: undefined,
          ...(outcomeKind === "completed" ? { failureStreak: undefined } : {}),
          continuationIntent: undefined, awaitingAutoTurn: undefined, autoTurn: undefined, resumeRequestedAt: undefined,
        };
        if (outcomeKind === "completed") {
          const toolCalls = entries.some(e => e.item?.type === "tool_call");
          if (auto) {
            let progress = toolCalls;
            const baseline = fresh.autoTurn;
            if (!progress && baseline) {
              const reqChanged = baseline.requirementDigest !== undefined && baseline.requirementDigest !== this.requirementDigest(snap?.metadata);
              const childChanged = baseline.childDigest !== undefined && baseline.childDigest !== this.childDigest(snap as any);
              progress = reqChanged || childChanged;
            }
            const noProgress = progress ? 0 : (fresh.noProgressCount ?? 0) + 1;
            next.noProgressCount = noProgress;
            if (!fresh.paused && fresh.obstruction?.reason !== "user_paused") {
              if (noProgress >= GOAL_NO_PROGRESS_LIMIT) next.obstruction = { reason: "no_progress", since: now };
              else if (fresh.obstruction) next.obstruction = fresh.obstruction;
            }
          } else if (realUser) {
            next.continuationCount = 0;
            next.noProgressCount = 0;
            if (!fresh.paused && fresh.obstruction) next.obstruction = undefined;
          } else if (externalPlugin) {
            if (fresh.obstruction && BLOCKED_REASONS.has(fresh.obstruction.reason)) next.obstruction = undefined;
          }
        } else if (outcomeKind === "failed") {
          if (!interruptedBySwitch && failureClass) {
            const fields = this.failureFields(fresh, now, failureClass, resetAt, event.outcome?.error?.message);
            next.obstruction = fields.obstruction; next.retryPlan = fields.retryPlan; next.failureStreak = fields.failureStreak;
          }
        } else if (outcomeKind === "canceled") {
          // R89：canceled 先归因再写状态。只有终止性取消（真 Stop/cancel_agent）才形成 user_stopped 锁存；
          // 替换型插队（CHO promote / 用户 interrupt）只是旧回合被新回合替代，是可审计事实，绝非用户停止。
          const hasMarker = event.turnId !== null && rt0.cancelMarkers.has(event.turnId);
          const markerPending = hasMarker && event.turnId !== null ? rt0.cancelMarkers.get(event.turnId) === true : false;
          // §5.2 优先级：switch > 影子标记 true/false > 无标记时 fresh running/pending > 后继新 turnId > 保守 terminal。
          const successorObserved = wasOpenTurn && event.turnId !== null && observed.latestTurnId !== null && observed.latestTurnId !== event.turnId;
          // fresh 运行态必须与本次取消的回合相关（本引擎见过它的 before，或 timeline 最新整轮就是它）；
          // 否则可能只是宿主里另一个未被本引擎观察的回合（测试替身/事件丢失），不能拿它替旧 canceled 洗白或判停。
          const sameTurnObserved = wasOpenTurn || event.turnId === null || observed.latestTurnId === event.turnId;
          const liveReplacement = sameTurnObserved && (snap?.status === "running" || (snap as GoalAgentSnapshot | undefined)?.nextTurnPending === true);
          const fallbackReplacement = liveReplacement || successorObserved;
          const replaced = !interruptedBySwitch && (hasMarker ? markerPending : fallbackReplacement);
          if (interruptedBySwitch) {
            // R56：切号归因保持原样；不写 replacement，不写 user_stopped，不撤队列。
          } else if (replaced) {
            next.lastTurn = { ...lastTurn, interruptedByReplacement: true };
            // 只作废过期的续跑尝试与运行时观察；保留 continuationCount/noProgressCount/continuedTurnIds/
            // recentContinuations/failureStreak/requirementWake。不 withdraw，不清要求守卫去重。
            this.clearRuntimeTimer(rt0);
            this.resetRuntimeFacts(rt0);
          } else if (guardStatus === "idle" && fresh.paused === true) {
            // R89：手动暂停优先；取消仅记诊断 lastTurn，不额外写 user_stopped、不撤队列、不动守卫状态。
          } else {
            // F-04：终止性取消（非切号、非 paused）按用户作废处理；remindedFingerprint/待发守卫一并清净。
            next = this.scrubExecution(agentId, next, { clearRequirementWake: true });
            if (guardStatus === "idle") { next.obstruction = { reason: "user_stopped", since: now }; stoppedByUser = true; }
          }
        } else if (failureClass) {
          const fields = this.failureFields(fresh, now, failureClass, null);
          next.obstruction = fields.obstruction; next.retryPlan = fields.retryPlan; next.failureStreak = fields.failureStreak;
        }
        const clean = stripUndefinedDeep(next);
        // S-N02：dispose 置位后、真正写 metadata 前最后收口；此后到达的放行只允许结束 lane，不得落盘。
        if (this.disposed) return;
        await tx.write({ [GOAL_METADATA_KEY]: clean });
        this.syncDoc(agentId, clean);
        const rt = this.runtimes.get(agentId);
        if (rt) { rt.openSince = null; rt.closedSince = null; }
        committed = true;
      });
    } catch (error) {
      this.fail("回合后处理", error);
    } finally {
      this.endOperation(agentId);
    }
    // R89-R2 N-03：只有真正落盘或命中原终态幂等才收口 memory；任何观察异常、事务异常、recovered/!fresh 早退
    // 都不得提前写 finishedTurnIds 或清 openTurnId，否则同 turnId 重投/实时权威会被永久吞掉。
    if (event.turnId !== null && staleTerminal) {
      this.dropStaleTerminal(rt0, event.turnId);
    } else if (event.turnId !== null && (committed || idempotentTerminal)) {
      this.rememberFinishedTurn(rt0, event.turnId);
      rt0.cancelMarkers.delete(event.turnId);
      if (committed) {
        // R89-R3：未见过的合法新回合（如双丢 hook 的 B，或冷启动首个 NEW.after）只在真正提交成功后才登记序号；
        // 若旧回合 after 丢失遗留 openTurnId，也在此次成功提交时一并清空。
        const seq = rt0.seenTurnSeq.get(event.turnId) ?? this.allocateTurnSeq(rt0, event.turnId, false);
        rt0.latestCommittedTurnSeq = Math.max(rt0.latestCommittedTurnSeq, seq);
        rt0.openTurnId = null;
      } else if (rt0.openTurnId === event.turnId) {
        rt0.openTurnId = null;
      }
    }
    if (committed && outcomeKind === "completed") {
      const rt = this.runtimes.get(agentId);
      if (rt) rt.guardOpportunity = { turnId: event.turnId, handledIds: handledForTurn, reliable: handledReliable };
    }
    const currentRt = this.runtimes.get(agentId);
    if (currentRt) currentRt.requirementBaseline = null;
    // R125 r2：在 reconcile/目标续跑排队之前做一次高精度粗筛（只读，短超时/取消在评估器内）。
    // 评估结果挂在 runtime.askOffer，由随后的 reconcile 统一决定并入普通续跑/R112 还是独立发送。
    let askOffer: AskGuardOffer | null = null;
    if (!this.disposed && this.askGuard && outcomeKind === "completed" && event.turnId !== null && !staleTerminal) {
      try {
        // R134 SW-H2：把引擎本轮已 refresh 的权威快照 + 已 refetch 的整回合 entries + assistant 文本直接交给守卫复用。
        const facts: AskGuardTurnFacts | undefined = authoritativeSnap && guardObservedEntries !== null
          ? {
            snapshot: authoritativeSnap as AskGuardTurnFacts["snapshot"],
            entries: guardObservedEntries,
            ...(guardAssistantText !== null ? { assistantText: guardAssistantText } : {}),
            turnId: event.turnId,
          }
          : undefined;
        askOffer = await this.askGuard.evaluate(event as any, { paseo: this.api() as any, signal: new AbortController().signal }, facts);
      } catch (error) {
        this.fail("提问未发卡守卫评估", error);
      }
    }
    // R134：before hook 的 post reconcile 可能与本回合并发并淘汰无目标 runtime；若守卫仍需协调，
    // 重建轻量 runtime 以保存本回合候选/已观察 pending，避免 settleAskAfterTurn 静默丢失 pending 收敛。
    const rtForAsk = this.runtimes.get(agentId) ?? (this.askGuard ? this.runtimeOf(agentId) : undefined);
    if (rtForAsk) {
      rtForAsk.askOffer = askOffer;
      if (this.askGuard?.hasObservedPending?.(agentId) === true) rtForAsk.askPendingTracked = true;
    }
    return async () => {
      if (this.disposed) return;
      // lane 已释放：真实用户新回合的 before 可立即抢先影响这里的撤回/发送；不把网络探测放进事实临界区。
      if (stoppedByUser && !this.disposed) await this.withdrawQueuedPluginMessages(agentId);
      if (committed && !this.disposed) await this.reconcile(agentId, { kind: "hook" });
      // R125 r2：reconcile 未把候选并入任何续跑/R112 时，在此走独立 ask 自检 outbox（含 pending 重试/核对）。
      if (!this.disposed && this.askGuard) await this.settleAskAfterTurn(agentId);
    };
  }

  onOpenBefore(request: PluginSessionOpenRequest): PluginSessionOpenRequest | undefined {
    if (this.disposed) return undefined;
    if (request.background || request.purpose !== "interactive") return undefined;
    const parentLabel = request.labels?.["paseo.parent-agent-id"];
    if (typeof parentLabel === "string" && parentLabel.trim().length > 0) return undefined;
    const goal = parseGoalDoc(request.metadata, request.agentId);
    const visible = goalVisible(goal);

    if (visible) {
      const providerChanged = goal.lastActiveProvider !== null && request.provider !== goal.lastActiveProvider;
      const reopenedSession = request.reason === "resume" || request.reason === "create";
      if (providerChanged || reopenedSession) {
        const guardStatus = this.guardStatusOf(request.provider, request.agentId);
        const terminal = goal.obstruction !== undefined && STOPPED_REASONS.has(goal.obstruction.reason);
        const rt = this.runtimeOf(request.agentId);
        rt.evictAfterSend = false;
        rt.lastDoc = goal;
        if (guardStatus !== "idle") {
          if (goal.paused !== true && !terminal) {
            rt.openSince = null;
            rt.lastGuardBusy = true;
            this.reschedule(request.agentId);
            if (guardStatus === "quota_wait") this.track(this.reconcile(request.agentId, { kind: "wake" }));
          }
        } else if (goal.paused !== true && !terminal) {
          rt.lastGuardBusy = false;
          rt.openSince = this.clock.now();
          this.reschedule(request.agentId);
        }
      }
    } else if ((request.reason === "resume" || request.reason === "create") && request.metadata?.[GOAL_METADATA_KEY] == null) {
      const agentId = request.agentId;
      this.track((async () => {
        const created = await this.recoverOfflineGoal(agentId);
        if (!created || this.disposed) return;
        const rt = this.runtimeOf(agentId);
        rt.openSince = this.clock.now();
        this.reschedule(agentId);
      })().catch(error => this.fail("离线目标回查", error)));
    }

    const capabilities = request.capabilities;
    const disabled = new Set(capabilities?.disabledTools ?? []);
    const tools: AgentToolDefinition[] = [];
    if (capabilities?.tools !== false) {
      for (const tool of [createGoalStartTool(this), ...createGoalTools(this)]) {
        if (!disabled.has(tool.name)) tools.push(tool);
      }
    }
    const prompts: string[] = [];
    if (capabilities?.appendSystemPrompt !== false) {
      prompts.push(buildGoalStartHint());
      if (visible) prompts.push(buildGoalModePrompt(goal, tools.map(tool => tool.name)));
    }
    if (!tools.length && !prompts.length) return undefined;
    return {
      ...request,
      tools: [...request.tools, ...tools],
      ...(prompts.length ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...prompts] } : {}),
    };
  }

  async archive(agentId: string): Promise<void> {
    if (this.disposed) return;
    this.beginOperation(agentId);
    try {
      await this.waitInFlightSend(agentId);
      let terminalSnapshot: { metadata?: Readonly<Record<string, unknown>> | null; archived?: unknown; archivedAt?: unknown } | null = null;
      await this.options.tx.run(agentId, async tx => {
        const snapshot = await tx.refresh();
        terminalSnapshot = snapshot?.agent ?? null;
        const existing = parseGoalDoc(terminalSnapshot?.metadata, agentId);
        if (existing && existing.archivedAt === null) {
          await tx.write({ [GOAL_METADATA_KEY]: this.scrubExecution(agentId, { ...existing, archivedAt: this.clock.now() }, { clearWaiting: true, clearRequirementWake: true }) });
        }
      });
      // R126 r7：archive 终态清理同源收敛：不因 scrub 清掉 goal.pending 而遗留 merged ask 孤儿；已归档残留也在本次显式清理。
      if (terminalSnapshot) {
        try { await this.cleanupInactiveRequirementWakeCarriers(agentId, terminalSnapshot, { forceTerminal: true }); } catch (error) { this.fail("归档需求唤醒残留清理", error); }
      }
      this.evictRuntime(agentId);
      this.syncGuardTarget(agentId, null, null);
      await this.withdrawQueuedPluginMessages(agentId);
      try { await this.clearRequirementWakeProjection(agentId); } catch (error) { this.fail("需求唤醒投影清理", error); }
    } finally {
      this.endOperation(agentId);
    }
  }

  // ---- 启动扫描与状态观察 ----

  async startupScan(): Promise<boolean> {
    if (this.disposed) return true;
    try {
      let cursor: string | undefined;
      for (let page = 0; page < 50; page++) {
        // R126 r7：重启扫描必须能看见归档快照，才能清理其残留 requirementWake.pending 与 merged ask 孤儿；归档会话仅做终态清理后跳过。
        const result = await this.api().agents.list({ filter: { includeArchived: true }, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
        for (const { agent } of result.entries) {
          const id = agent.id;
          if (!id) continue;
          const goal = parseGoalDoc(agent.metadata, id);
          if (this.isArchivedSnapshot(agent)) {
            try { await this.cleanupInactiveRequirementWakeCarriers(id, agent); } catch (error) { this.fail("归档目标需求唤醒残留清理", error); }
            this.evictRuntime(id);
            this.syncGuardTarget(id, null, null);
            continue;
          }
          this.syncGuardTarget(id, agent.provider, goal);
          if (goalVisible(goal)) {
            this.fingerprint.set(id, this.fingerprintOf(agent, goal));
            this.ensureTurnObservation(id);
            await this.reconcile(id, { kind: "wake" });
            this.recoverAskPendingFromMetadata(id, agent.metadata, agent as GoalAgentSnapshot);
            continue;
          }
          // R126 r7：不可见目标（deleted/completed/cancelled、goal.archivedAt 非空）不进入 reconcile，恢复前先清残留 pending 并 abandon merged ask。
          try { await this.cleanupInactiveRequirementWakeCarriers(id, agent); } catch (error) { this.fail("非可见目标需求唤醒残留清理", error); }
          const parent = agent.labels?.["paseo.parent-agent-id"];
          if (typeof parent === "string" && parent.trim().length > 0) continue;
          this.recoverAskPendingFromMetadata(id, agent.metadata, agent as GoalAgentSnapshot);
          if (agent.metadata?.[GOAL_METADATA_KEY] != null) continue;
          if (await this.recoverOfflineGoal(id)) await this.reconcile(id, { kind: "wake" });
        }
        if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) break;
        cursor = result.pageInfo.nextCursor;
      }
      return true;
    } catch (error) {
      this.fail("启动扫描", error);
      return false;
    }
  }

  private clearObservationRetry(): void {
    if (this.observationRetryTimer === null) return;
    try { this.clock.clearTimer(this.observationRetryTimer); } catch { /* stale timer cleanup best effort */ }
    this.observationRetryTimer = null;
  }

  /** R117 S-03：观察订阅失效后的受控退避重建（首档起按配置档位，之后稳定值；dispose 取消）。 */
  private scheduleObservationRetry(error: unknown): void {
    if (this.disposed) return;
    this.observationRetryAttempts += 1;
    const attempt = this.observationRetryAttempts;
    const delay = attempt <= this.observationRetryDelays.length
      ? this.observationRetryDelays[attempt - 1]!
      : this.observationRetrySteadyMs;
    if (attempt === 1 || attempt % 10 === 0) this.fail("状态观察重建", error);
    this.clearObservationRetry();
    let handle = 0;
    handle = this.clock.setTimer(() => {
      if (this.observationRetryTimer !== handle) return;
      this.observationRetryTimer = null;
      if (this.disposed || this.observation) return;
      this.track(this.rebuildObservation());
    }, Math.max(0, delay));
    this.observationRetryTimer = handle;
  }

  /** 退避重建尝试：列表查询/无订阅等 startObservation 返回 false 的失败也必须继续排下一档退避，不能静默停摆。 */
  private async rebuildObservation(): Promise<void> {
    if (this.disposed || this.observation) return;
    let ok = false;
    try {
      ok = await this.startObservation();
    } catch (error) {
      this.observationLastRebuildError = error;
    }
    if (this.disposed || this.observation) return;
    if (!ok && this.observationRetryTimer === null) {
      this.scheduleObservationRetry(this.observationLastRebuildError ?? new Error("目标状态观察重建未成功"));
    }
  }

  private async establishObservation(): Promise<boolean> {
    let result: Awaited<ReturnType<GoalPaseoApi["agents"]["list"]>>;
    try {
      result = await this.api().agents.list({ filter: { includeArchived: false, includeBackground: true }, page: { limit: 200 }, subscribe: {} });
    } catch (error) {
      this.observationLastRebuildError = error;
      this.fail("状态观察建立", error);
      return false;
    }
    const subscription = result?.subscription;
    if (!subscription) {
      this.observationLastRebuildError = new Error("宿主未返回目标状态观察订阅句柄");
      return false;
    }
    if (this.disposed) {
      void Promise.resolve().then(() => subscription.release()).catch(() => {});
      return true;
    }
    this.observation = subscription;
    let cleaned = false;
    /** 仅当前订阅身份可清理：释放失效句柄、取消本地 observer，并触发受控退避重建。 */
    const failCurrent = (error: unknown) => {
      if (cleaned || this.disposed) return;
      cleaned = true;
      if (this.observation !== subscription) return;
      this.observation = null;
      const unsub = this.observationUnsub;
      this.observationUnsub = null;
      try { unsub?.(); } catch { /* local observer removal best effort */ }
      void Promise.resolve().then(() => subscription.release()).catch(releaseError => this.fail("状态观察释放", releaseError));
      this.scheduleObservationRetry(error);
    };
    const seed = (entries: ReadonlyArray<{ agent: GoalAgentListItem }>) => {
      for (const { agent } of entries) {
        if (!agent.id) continue;
        const parentId = typeof agent.labels?.["paseo.parent-agent-id"] === "string" ? agent.labels["paseo.parent-agent-id"]! : undefined;
        if (parentId) { this.childParents.set(agent.id, parentId); this.childStatuses.set(agent.id, String(agent.status ?? "")); }
        const goal = parseGoalDoc(agent.metadata, agent.id);
        this.syncGuardTarget(agent.id, agent.provider, goal);
        if (goalVisible(goal)) this.fingerprint.set(agent.id, this.fingerprintOf(agent, goal));
      }
    };
    let unsubscribe: (() => void) | null = null;
    try {
      seed(result.entries ?? []);
      unsubscribe = subscription.subscribe({
        snapshot: (snap: any) => {
          if (this.disposed || this.observation !== subscription) return;
          try {
            if (snap?.entries) seed(snap.entries);
          } catch (error) {
            failCurrent(error);
          }
        },
        update: (message: any) => {
          if (this.disposed || this.observation !== subscription) return;
          if (message?.type === "agent_update") this.onAgentUpdate(message.payload);
        },
        error: (error: unknown) => { failCurrent(error); },
      });
    } catch (error) {
      try { unsubscribe?.(); } catch { /* best effort */ }
      failCurrent(error);
      return false;
    }
    if (this.disposed || this.observation !== subscription) {
      // dispose 竞态或 subscribe 同步投递期间 error/snapshot seed 已触发清理：不保留任何本地 observer/句柄。
      try { unsubscribe?.(); } catch { /* best effort */ }
      if (this.observation === subscription) {
        this.observation = null;
        void Promise.resolve().then(() => subscription.release()).catch(() => {});
      }
      return this.disposed;
    }
    this.observationUnsub = typeof unsubscribe === "function" ? unsubscribe : null;
    return true;
  }

  async startObservation(): Promise<boolean> {
    if (this.disposed || this.observation) return true;
    if (this.observationConnecting) return this.observationConnecting;
    this.clearObservationRetry();
    const work = this.establishObservation();
    this.observationConnecting = work;
    try {
      const ok = await work;
      if (ok && this.observation && !this.disposed) this.observationRetryAttempts = 0;
      return ok;
    } finally {
      if (this.observationConnecting === work) this.observationConnecting = null;
    }
  }

  private async applySwitchFact(
    agentId: string,
    kind: "guard" | "provider" | "model" | "provider-model",
    snap: GoalAgentSnapshot,
    accountSwitchId?: string,
  ): Promise<GoalDoc | undefined> {
    this.beginOperation(agentId);
    try {
      let updated: GoalDoc | undefined;
      await this.options.tx.run(agentId, async tx => {
        const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
        if (!fresh || !goalVisible(fresh)) return;
        const now = this.clock.now();
        const stopped = fresh.obstruction !== undefined && STOPPED_REASONS.has(fresh.obstruction.reason);
        const paused = fresh.paused === true;
        const next: GoalDoc = {
          ...fresh, updatedAt: now, lastActiveProvider: snap.provider, lastActiveModel: snap.model ?? null,
          ...(accountSwitchId !== undefined ? { lastSwitchId: accountSwitchId } : {}),
          switchRelay: undefined, retryPlan: undefined, continuationIntent: undefined, awaitingAutoTurn: undefined, autoTurn: undefined,
        };
        if (!stopped && !paused) {
          if (fresh.obstruction === undefined || !STOPPED_REASONS.has(fresh.obstruction.reason)) next.obstruction = undefined;
          if (fresh.lastTurn && (fresh.lastTurn.outcome === "failed" || fresh.lastTurn.outcome === "canceled")) {
            next.lastTurn = { ...fresh.lastTurn, interruptedBySwitch: true };
          }
          next.switchRelay = { id: `${kind}:${now}:${this.nonce()}`, at: now };
        }
        const clean = stripUndefinedDeep(next);
        await tx.write({ [GOAL_METADATA_KEY]: clean });
        updated = clean;
      });
      if (updated) this.syncDoc(agentId, updated);
      // S1：切号/切 Provider/切模型作废旧续跑意图后主动撤回仍挂起的本插件续跑消息。
      await this.withdrawQueuedPluginMessages(agentId);
      return updated;
    } finally {
      this.endOperation(agentId);
    }
  }

  private fingerprintOf(agent: GoalAgentListItem, goal: GoalDoc): string {
    const pendingChoices = summarizePendingChoices(agent.metadata?.[CHOICES_METADATA_KEY], this.clock.now(), agent.id ?? "");
    return JSON.stringify([
      agent.status, agent.provider ?? "", agent.model ?? "", goal.lastActiveProvider ?? "", goal.lastActiveModel ?? "",
      goal.revision, goal.continuationCount,
      goal.retryPlan?.id ?? "", goal.retryPlan?.at ?? "", goal.retryPlan?.failures ?? "", goal.retryPlan?.reason ?? "",
      goal.failureStreak?.count ?? "", goal.failureStreak?.firstFailureAt ?? "",
      goal.recentContinuations?.join(",") ?? "",
      goal.lastTurn?.outcome ?? "", goal.lastTurn?.turnId ?? "", goal.lastTurn?.at ?? "", goal.lastTurn?.interruptedBySwitch === true,
      goal.lastTurn?.interruptedByReplacement === true,
      goal.switchRelay?.id ?? "", goal.switchRelay?.at ?? "", goal.lastSwitchId ?? "",
      goal.paused === true, goal.obstruction?.reason ?? "", goal.obstruction?.since ?? "",
      goal.noProgressCount ?? 0, goal.continuationIntent?.key ?? "", goal.continuationIntent?.sentAt ?? "",
      goal.resumeRequestedAt ?? "", goal.awaitingAutoTurn === true, goal.autoTurn?.turnId ?? "",
      goal.remoteWait?.hosts?.map(h => `${h.serverId}:${h.connectedAt}`).join(",") ?? "",
      goal.remoteWait?.offline?.join(",") ?? "", goal.remoteWait?.unconfirmed === true, goal.remoteWait?.childrenUnknown === true,
      goal.waitingLocal === true,
      goal.requirementWake?.remindedFingerprint ?? "", goal.requirementWake?.remindedAt ?? "",
      goal.requirementWake?.remindedCount ?? "", goal.requirementWake?.remindedTurnId ?? "",
      goal.requirementWake?.pending?.fingerprint ?? "", goal.requirementWake?.pending?.messageId ?? "",
      goal.requirementWake?.pending?.attempts ?? "", goal.requirementWake?.pending?.lastAttemptAt ?? "",
      goal.requirementWake?.pending?.turnId ?? "",
      agent.waitingOn ?? "", agent.localWaitingOn ?? "", agent.backgroundWork?.count ?? "", agent.nextTurnPending ?? false,
      Array.isArray(agent.pendingPermissions) ? agent.pendingPermissions.length : "",
      pendingChoices.count, pendingChoices.earliestExpiresAt ?? "",
    ].join("|"));
  }

  private observeRunningRemoteWait(agent: GoalAgentListItem, goal: GoalDoc): void {
    const agentId = agent.id;
    if (!agentId || this.disposed || goal.paused === true || !goalVisible(goal)) return;
    if ((agent.waitingOn ?? 0) <= (agent.localWaitingOn ?? 0)) return;
    if (!(agent.status === "running" || agent.status === "initializing" || agent.nextTurnPending === true)) return;
    const work = this.recordRemoteHosts(agentId, goal).then(() => undefined, error => this.fail("运行中远端等待记录", error));
    let set = this.remoteCaptures.get(agentId);
    if (!set) { set = new Set(); this.remoteCaptures.set(agentId, set); }
    set.add(work);
    this.track(work);
    void work.then(() => {
      const current = this.remoteCaptures.get(agentId);
      current?.delete(work);
      if (current && current.size === 0) this.remoteCaptures.delete(agentId);
    });
  }

  private async settleRemoteCaptures(agentId: string): Promise<void> {
    for (;;) {
      const set = this.remoteCaptures.get(agentId);
      if (!set || set.size === 0) return;
      await Promise.allSettled([...set]);
    }
  }

  private wakeParentOnChildChange(parentId: string): void {
    const prt = this.runtimes.get(parentId);
    if (prt) prt.remoteProbe = null;
    this.track(this.reconcile(parentId, { kind: "wake" }));
  }

  onAgentUpdate(payload: any): void {
    if (this.disposed || !payload) return;
    if (payload.kind === "remove") {
      const childId = payload.agentId;
      const parent = typeof childId === "string" ? this.childParents.get(childId) : undefined;
      if (typeof childId === "string") {
        this.fingerprint.delete(childId); this.childParents.delete(childId); this.childStatuses.delete(childId);
        this.evictRuntime(childId);
      }
      this.syncGuardTarget(payload.agentId, null, null);
      if (parent) this.wakeParentOnChildChange(parent);
      return;
    }
    if (payload.kind !== "upsert" || !payload.agent) return;
    const agent = payload.agent as GoalAgentListItem;
    const id = agent.id;
    if (!id) return;
    const parentId = typeof agent.labels?.["paseo.parent-agent-id"] === "string" ? agent.labels["paseo.parent-agent-id"]! : undefined;
    if (parentId) {
      const prevStatus = this.childStatuses.get(id);
      const status = String(agent.status ?? "");
      this.childParents.set(id, parentId);
      this.childStatuses.set(id, status);
      if (status !== "running" && status !== "initializing" && prevStatus !== status) this.wakeParentOnChildChange(parentId);
    } else if (this.childParents.has(id)) {
      const oldParent = this.childParents.get(id)!;
      this.childParents.delete(id); this.childStatuses.delete(id);
      this.wakeParentOnChildChange(oldParent);
    }
    const goal = parseGoalDoc(agent.metadata, id);
    this.syncGuardTarget(id, agent.provider, goal);
    if (!goalVisible(goal)) {
      this.fingerprint.delete(id);
      this.evictRuntime(id);
      return;
    }
    if (agent.status === "running") {
      const existing = this.runtimes.get(id);
      if (existing) { existing.localClearSince = null; existing.closedSince = null; }
    }
    this.observeRunningRemoteWait(agent, goal);
    const fp = this.fingerprintOf(agent, goal);
    if (this.fingerprint.get(id) === fp) return;
    this.fingerprint.set(id, fp);
    const rt = this.runtimeOf(id);
    rt.evictAfterSend = false;
    rt.lastDoc = goal;
    rt.lastLive = this.liveOf(agent, id);
    rt.remoteProbe = null;
    rt.deferUntil = this.clock.now() + this.debounceMs;
    if (rt.running) rt.rerun = true;
    else this.reschedule(id);
  }

  // ---- 唯一串行 reconcile 与统一调度 ----

  private async reconcile(agentId: string, trigger: GoalReconcileTrigger = { kind: "wake" }): Promise<void> {
    if (this.disposed) return;
    const rt = this.runtimeOf(agentId);
    if (rt.running) { rt.rerun = true; return; }
    rt.running = true;
    let hadError = false;
    try {
      const now = this.clock.now();
      if (rt.deferUntil !== null && now >= rt.deferUntil) rt.deferUntil = null;
      await this.reconcileNow(agentId, rt, trigger);
    } catch (error) {
      hadError = true;
      this.fail("reconcile", error);
      const delay = GOAL_WAIT_POLL_BACKOFF_MS[Math.min(rt.errorStreak, GOAL_WAIT_POLL_BACKOFF_MS.length - 1)]!;
      rt.errorStreak += 1;
      rt.deferUntil = this.clock.now() + delay;
    } finally {
      rt.running = false;
      const needRerun = rt.rerun && !this.disposed && !rt.evictAfterSend;
      rt.rerun = false;
      if (!this.maybeFinishEvict(agentId, rt)) {
        if (needRerun && !hadError) this.track(this.reconcile(agentId, { kind: "wake" }));
        else this.reschedule(agentId, true, hadError);
      }
    }
  }

  private isArchivedSnapshot(snapshot: any): boolean {
    if (!snapshot) return false;
    return snapshot.archived === true || (snapshot.archivedAt !== undefined && snapshot.archivedAt !== null);
  }

  private liveOf(
    snapshot: Pick<GoalAgentSnapshot, "status" | "nextTurnPending" | "waitingOn" | "localWaitingOn" | "backgroundWork" | "pendingPermissions" | "metadata">,
    expectedAgentId?: string,
  ): GoalLiveSnapshot {
    const pendingChoices = summarizePendingChoices(snapshot.metadata?.[CHOICES_METADATA_KEY], this.clock.now(), expectedAgentId);
    return {
      status: snapshot.status,
      nextTurnPending: snapshot.nextTurnPending,
      waitingOn: snapshot.waitingOn,
      localWaitingOn: snapshot.localWaitingOn,
      backgroundWork: snapshot.backgroundWork ?? null,
      pendingPermissions: snapshot.pendingPermissions,
      pendingChoicesCount: pendingChoices.count,
      pendingChoicesEarliestExpiresAt: pendingChoices.earliestExpiresAt,
    };
  }

  private async writeObstruction(agentId: string, obstruction: GoalObstruction, expected?: GoalDoc): Promise<GoalDoc | null> {
    return await this.patchGoal(agentId, (fresh, now) => {
      if (fresh.paused === true || fresh.obstruction) return null;
      if (expected) {
        if (!sameJson(fresh.lastTurn ?? null, expected.lastTurn ?? null)) return null;
        if ((fresh.switchRelay?.id ?? null) !== (expected.switchRelay?.id ?? null)) return null;
        if ((fresh.resumeRequestedAt ?? null) !== (expected.resumeRequestedAt ?? null)) return null;
      }
      return stripUndefinedDeep({
        ...fresh, updatedAt: now, obstruction,
        continuationIntent: undefined, awaitingAutoTurn: undefined, autoTurn: undefined,
        resumeRequestedAt: undefined, remoteWait: undefined, waitingLocal: undefined,
      } as GoalDoc);
    });
  }

  private failureFields(
    fresh: GoalDoc,
    now: number,
    classification: GoalFailureClassification,
    resetAt: number | null,
    detail?: string,
    keepCount = false,
  ): Pick<GoalDoc, "obstruction" | "retryPlan" | "failureStreak"> {
    const planId = `${classification.kind}:${classification.reason}:${now}:${this.nonce()}`;
    const previous: GoalFailureStreak | undefined = keepCount && fresh.failureStreak && fresh.failureStreak.count > 0
      ? { ...fresh.failureStreak, count: fresh.failureStreak.count - 1 }
      : fresh.failureStreak;
    const built = buildFailurePlan({ now, classification, resetAt, previous, planId, random: this.random, config: this.cadence });
    const safeDetail = truncated(detail, 300);
    const obstruction: GoalObstruction = built.stoppedObstruction
      ? { ...built.stoppedObstruction, ...(safeDetail ? { detail: safeDetail } : {}) }
      : { reason: classification.reason, since: now, ...(safeDetail ? { detail: safeDetail } : {}) };
    return stripUndefinedDeep({ obstruction, retryPlan: built.plan, failureStreak: built.streak });
  }

  private async resolveQuotaResetAt(message: string | undefined | null, provider: string, now: number): Promise<number | null> {
    const fromText = parseQuotaResetAt(message, now);
    if (fromText !== null) return fromText;
    const listUsage = this.paseo?.providers?.listUsage;
    if (typeof listUsage !== "function") return null;
    try {
      const payload = await withIoTimeout(Promise.resolve().then(() => listUsage.call(this.paseo!.providers)), 5_000, "usage query timeout");
      return exhaustedQuotaResetFromUsage(payload, provider, now);
    } catch (error) {
      this.fail("用量窗口读取", error);
      return null;
    }
  }

  private async recordRemoteHosts(agentId: string, goal: GoalDoc): Promise<GoalDoc> {
    if (this.disposed) return goal;
    const rw = await recordAuthoritativeRemoteHosts(this.api(), goal);
    if (rw === undefined || this.disposed) return goal;
    return (await this.patchGoal(agentId, (fresh, at) => (
      this.disposed || !goalVisible(fresh) || fresh.paused === true || (sameJson(fresh.remoteWait, rw) && fresh.waitingLocal === undefined)
        ? null : stripUndefinedDeep({ ...fresh, updatedAt: at, remoteWait: rw, waitingLocal: undefined })
    ))) ?? goal;
  }

  // ---- R88 需求守卫：事实基线、只读探查、普通续跑捎带与等待期专用提醒 ----

  /** R134 SW-H1：只读开放需求（优先合并快照；有已知 metadata 时零额外 RPC）。 */
  private async readOpenRequirements(agentId: string, metadata?: Readonly<Record<string, unknown>> | null): Promise<readonly RequirementItem[]> {
    if (this.options.getRequirementSnapshot) {
      const snapshot = await this.options.getRequirementSnapshot(agentId, metadata);
      if (Array.isArray(snapshot.openItems)) return snapshot.openItems;
      return (snapshot.allItems ?? []).filter(isOpenRequirement);
    }
    if (this.options.getOpenRequirements) return await this.options.getOpenRequirements(agentId);
    return [];
  }

  private async captureRequirementBaseline(agentId: string, metadata?: Readonly<Record<string, unknown>> | null): Promise<void> {
    const rt = this.runtimes.get(agentId);
    if (!rt) return;
    if (!this.options.getOpenRequirements && !this.options.getRequirementSnapshot) { rt.requirementBaseline = null; return; }
    try {
      const items = await this.readOpenRequirements(agentId, metadata);
      rt.requirementBaseline = { reliable: true, revisions: new Map(items.map(item => [item.id, item.revision])) };
    } catch (error) {
      // S-01：读取失败 ≠ 确定没有开放需求。保留不可靠基线，本轮 handled 判定降级未知不误报。
      rt.requirementBaseline = { reliable: false, revisions: new Map() };
      this.fail("需求守卫回合基线读取", error);
    }
  }

  private async computeHandledRequirementIds(agentId: string, metadata?: Readonly<Record<string, unknown>> | null): Promise<{ reliable: boolean; handledIds: string[] }> {
    const rt = this.runtimes.get(agentId);
    const baseline = rt?.requirementBaseline ?? null;
    if (!baseline || !baseline.reliable || (!this.options.getOpenRequirements && !this.options.getRequirementSnapshot)) return { reliable: false, handledIds: [] };
    try {
      const items = await this.readOpenRequirements(agentId, metadata);
      return {
        reliable: true,
        handledIds: items.filter(item => !baseline.revisions.has(item.id) || baseline.revisions.get(item.id) !== item.revision).map(item => item.id),
      };
    } catch (error) {
      this.fail("需求守卫本轮处理核对", error);
      return { reliable: false, handledIds: [] };
    }
  }

  /** 主控时间线尾部是否已有「尚未处理」的真实用户消息（与刚结束回合的 turnId 不同）。S-02：查询失败/边界未知按已发现处理（让位不发）。 */
  private async hasUnprocessedUserMessage(agentId: string, lastTurnId: string | null | undefined): Promise<boolean> {
    if (!lastTurnId) return true;
    try {
      const page = await withIoTimeout(Promise.resolve(this.api().agents.ref(agentId).timeline.refetch({
        direction: "tail", limit: 20, wholeTurns: true,
      })), GOAL_REMOTE_QUERY_TIMEOUT_MS);
      const entries = Array.isArray(page?.entries) ? page!.entries : [];
      const choicesPrefix = `${GOAL_MESSAGE_PREFIX}choices:`;
      // 只认出现在刚结束回合（lastTurnId）之后、尚未处理的新真实用户消息；
      // 已处理过的更早用户消息（例如自动续跑回合之前的原始指令）不是用户抢发。
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (typeof entry.turnId === "string" && entry.turnId === lastTurnId) break;
        const item = entry?.item;
        if (item?.type !== "user_message") continue;
        const messageId = typeof item.messageId === "string" ? item.messageId : typeof item.clientMessageId === "string" ? item.clientMessageId : null;
        // 本插件托管的续跑/通知不是用户消息；choices 回传是用户主动交互，按用户消息对待。
        if (messageId && messageId.startsWith(GOAL_MESSAGE_PREFIX) && !messageId.startsWith(choicesPrefix)) continue;
        return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  private async evaluateRequirementGuard(
    agentId: string,
    rt: AgentRuntime,
    goal: GoalDoc,
    snap: GoalAgentSnapshot,
    opportunity: { turnId: string | null; handledIds: string[]; reliable: boolean } | null,
  ): Promise<RequirementWakeEvaluation | null> {
    if (this.disposed) return null;
    if (!goalVisible(goal)) return null;
    if (!this.options.getRequirementSnapshot && !this.options.getAllRequirements && !this.options.getOpenRequirements) return null;
    const now = this.clock.now();
    const goalPaused = goal.paused === true;
    const goalStopped = Boolean(goal.obstruction && STOPPED_REASONS.has(goal.obstruction.reason));
    // R126 r2：租约在任何需求读取之前只读当前 reconcile 快照 metadata（安全自有数据属性 + 严格归一化，绝不抛错）。
    const leaseRead = readRequirementWakeLease(snap.metadata, agentId, now);
    const activeLease: RequirementWakeLease | null = leaseRead.active ? leaseRead.lease : null;
    const previousLeaseDeferred = rt.requirementWakeLeaseUntil !== null;
    const goalServingLease = goalVisible(goal) && goal.status === "active" && !goalPaused && !goalStopped;
    // R126 r2 必修-3：需求读取失败/核对不可靠 → decision=null 但显式返回 fail-closed 投影草稿覆盖旧 true；
    // 同时按必修-4：有效租约 + 之前已有被暂缓状态 + 目标仍活跃生效才保留/更新租约到期唤醒，租约失效/过期或目标非活跃即清空。
    const failClosedEvaluation = (): RequirementWakeEvaluation => {
      rt.requirementWakeLeaseUntil = activeLease !== null && goalServingLease && previousLeaseDeferred ? activeLease.leaseUntil : null;
      return { decision: null, projection: { ...REQUIREMENT_WAKE_FAIL_CLOSED_PROJECTION } };
    };
    // R134 SW-H1：open/all 从同一份快照/权威全集一次取得，消除重复 refresh。
    let allItems: readonly RequirementItem[];
    try {
      if (this.options.getRequirementSnapshot) {
        const snapshot = await this.options.getRequirementSnapshot(agentId, snap.metadata ?? null);
        allItems = Array.isArray(snapshot.allItems) ? snapshot.allItems : (snapshot.openItems ?? []);
      } else if (this.options.getAllRequirements) {
        // getAllRequirements 已含全部状态，open 直接由其派生，不再额外调用 getOpenRequirements。
        allItems = await this.options.getAllRequirements(agentId);
      } else {
        allItems = (await this.options.getOpenRequirements!(agentId)) ?? [];
      }
    } catch (error) {
      this.fail("需求守卫清单读取", error);
      return failClosedEvaluation();
    }
    const openItems = allItems.filter(isOpenRequirement);
    // S-01：本轮基线或回合后核对任一读取失败 → 主控本轮处理事实未知，降级不判定（宁可不发也不误报）。
    if (openItems.length > 0 && opportunity && opportunity.turnId === (goal.lastTurn?.turnId ?? null) && opportunity.reliable !== true) return failClosedEvaluation();
    const byId = new Map(allItems.map(item => [item.id, item]));
    // r2-6：把需求全集（含 done/cancelled/已并入）的 assignees 交给守卫；verdict 仍只把未关闭项视作可空着。
    const activeChoiceCardIds = listActiveChoiceCardIds(snap.metadata, this.clock.now(), agentId);
    // R134 SW-H1：仅当存在“可能空着/在办”的可推进需求，或待确认失联需求（其正文/指纹含未归属子会话）时，
    // 子会话事实才可能影响判定/提醒；否则直接跳过本机+远端主机 BFS 探测（零 hosts.list/client/agents.list）。
    const needsChildrenProbe = openItems.some(item => {
      const waitingCardId = item.status === "waiting" && typeof item.waitingCardId === "string" && item.waitingCardId.trim().length > 0
        ? item.waitingCardId.trim()
        : undefined;
      if (item.status === "waiting") {
        const hasActiveCard = waitingCardId !== undefined ? activeChoiceCardIds.includes(waitingCardId) : activeChoiceCardIds.length > 0;
        return !hasActiveCard;
      }
      if (item.status !== "pending" && item.status !== "in_progress") return false;
      return effectiveBlockedBy(item, byId).length === 0;
    });
    const requirements = allItems.map(item => ({
      id: item.id,
      title: item.title,
      status: item.status,
      mergedInto: item.mergedInto,
      effectiveBlockedBy: effectiveBlockedBy(item, byId).map(entry => entry.id),
      latestNote: item.latestNote,
      revision: item.revision,
      size: item.size,
      assignees: item.assignees,
      waitingCardId: item.waitingCardId,
    }));
    const probe = await probeRequirementChildren(this.api(), agentId, { skip: !needsChildrenProbe });
    if (this.disposed) return null;
    const turnCompleted = goal.lastTurn?.outcome === "completed";
    // R126：原 early-return 闸门不改语义，只作为 judge facts（inactive/turn_not_normal/main_not_settled）传入；
    // 这样即使暂停/运行中/用户回合/去重，judge 仍能给出原始 hasDispatchableWork 与 emptyWakeEligible 并发布投影。
    const settledGate = (snap.status === "idle" || snap.status === "closed") && snap.nextTurnPending !== true
      && goal.continuationIntent === undefined && rt.sending === null;
    const wakeGateEligible = !goalPaused && !goalStopped && turnCompleted && settledGate;
    const justMessaged = wakeGateEligible ? await this.hasUnprocessedUserMessage(agentId, goal.lastTurn?.turnId) : false;
    if (this.disposed) return null;
    const state = goal.requirementWake;
    const handledIds = opportunity && opportunity.turnId === (goal.lastTurn?.turnId ?? null) ? opportunity.handledIds : [];
    const facts: RequirementWakeFacts = {
      goal: { visible: true, paused: goalPaused, stopped: goalStopped, lastTurnOutcome: goal.lastTurn?.outcome ?? null },
      main: { settled: settledGate },
      turn: { endedNormally: turnCompleted, handledRequirementIds: handledIds, turnId: goal.lastTurn?.turnId ?? null },
      user: { justMessaged },
      requirements,
      // R112/R117 S-01：与 snap 同一份 refresh 快照解析活跃待确认卡并校验 ChoicesDoc.agentId 归属，零额外 RPC；状态机唯一权威口径。
      activeChoiceCardIds,
      children: probe.children,
      observation: probe.observation,
      suppressEmptyRequirements: activeLease !== null,
      previous: {
        remindedFingerprint: state?.remindedFingerprint ?? null,
        pendingFingerprint: state?.pending && isRequirementWakeMessageId(state.pending.messageId) ? state.pending.fingerprint : null,
        abandonedFingerprint: state?.abandonedFingerprint ?? null,
        remindedCount: state?.remindedCount ?? (state?.remindedFingerprint !== undefined ? 1 : undefined),
        remindedTurnId: state?.remindedFingerprint !== undefined && state.remindedTurnId === undefined
          ? (goal.lastTurn?.turnId ?? null)
          : state?.remindedTurnId,
      },
    };
    const decision = judgeRequirementWake(facts);
    // R126 r2：active lease + 活跃目标 + 仍需要被抑制的空着（或先前已进入租约暂缓且本轮观测未知）→ 保留/更新到期唤醒；
    // 即使本轮因 main_not_settled/turn_not_normal/去重等暂不发提醒也不得清掉 leaseUntil。仅租约失效/过期、确认无空着或目标非活跃才清空。
    const observationComplete = isObservationComplete(probe.observation);
    const projection: RequirementWakeProjectionDraft = observationComplete
      ? { hasDispatchableWork: decision.hasDispatchableWork, emptyIds: [...decision.emptyIds], emptyWakeEligible: decision.emptyWakeEligible, fingerprint: decision.fingerprint }
      : { ...REQUIREMENT_WAKE_FAIL_CLOSED_PROJECTION };
    if (activeLease !== null && goalServingLease
      && (projection.hasDispatchableWork === true || (projection.hasDispatchableWork === null && previousLeaseDeferred))) {
      rt.requirementWakeLeaseUntil = activeLease.leaseUntil;
    } else {
      rt.requirementWakeLeaseUntil = null;
    }
    // O-02：所有开放需求已关闭/清空且无待发时，旧已提醒/放弃指纹属状态残留，一并清净（保持旧 early-return 的清理时机与条件）。
    if (openItems.length === 0 && wakeGateEligible && !goal.requirementWake?.pending) {
      try { await this.clearRequirementWakeRemembered(agentId); } catch (error) { this.fail("需求守卫旧指纹清理", error); }
    }
    return { decision, projection };
  }

  // ---- R126：投影发布与租约让位（独立成组，便于后续与 R125 engine 改动变基） ----

  /**
   * R126：发布纯投影到自己的 metadata 顶层键（只补丁 REQUIREMENT_WAKE_PROJECTION_METADATA_KEY，不写目标文档 updatedAt）。
   * 去重：语义内容相同且未接近 validUntil（且有效期仍覆盖当前租约复查窗口）时零写入；内容变化或接近 validUntil 才写并 seq+1。
   * 在 reconcile 处理完提醒动作后调用：若本次 remind 已真实落为 pending/reminded/abandoned，则 emptyWakeEligible 回写 false
   *（忽略租约现在也不会立刻再发）；被租约让位时状态未消耗，emptyWakeEligible 保持 true 供 CHO 调度。
   */
  /**
   * R134 SW-H1：投影计划纯计算。
   * - 语义比对只比较持久化投影的语义字段（schema/hasDispatchableWork/emptyIds/emptyWakeEligible/fingerprint/capabilities），
   *   忽略 instanceId/publishedAt/seq 等瞬态元字段；跨重载语义未变且原投影未过期（且覆盖租约复查窗口）→ keep（零写）。
   * - 语义确有变化或接近/已过期 → write：seq 基于持久化已有 seq 与本地水位的较大值单调 +1（绝不因新实例归 1 倒退）。
   */
  private planRequirementWakeProjection(
    agentId: string,
    metadata: Readonly<Record<string, unknown>> | null | undefined,
    status: string,
    nextTurnPending: boolean,
    evaluation: RequirementWakeEvaluation,
    now: number,
  ): RequirementWakeProjectionPlan {
    const rt = this.runtimes.get(agentId);
    const freshGoal = parseGoalDoc(metadata, agentId);
    // R126 r2 必修-2：唯一发布准入——仅活跃生效目标（active/active status/未 paused/未归档）可发布。
    // 非活跃（含 paused/completed/cancelled/deleted/closed/archived）绝不写回；检测到残留自有键则清理。
    if (!this.requirementWakeProjectionAdmitted(freshGoal)) {
      let hasResidual = false;
      try {
        hasResidual = metadata !== null && metadata !== undefined && typeof metadata === "object"
          && Object.getOwnPropertyDescriptor(metadata, REQUIREMENT_WAKE_PROJECTION_METADATA_KEY) !== undefined;
      } catch {
        hasResidual = false;
      }
      return { kind: hasResidual ? "clear" : "noop", admitted: false, refreshAt: null, shouldScheduleRefresh: false };
    }
    const existingRaw = readSafeOwnDataProperty(metadata, REQUIREMENT_WAKE_PROJECTION_METADATA_KEY);
    const postGoal = rt?.lastDoc ?? freshGoal;
    const decision = evaluation.decision;
    const draft = evaluation.projection;
    let eligible = draft.emptyWakeEligible;
    if (eligible && decision?.action === "remind" && decision.fingerprint) {
      const wake = postGoal?.requirementWake;
      const consumed = wake?.pending?.fingerprint === decision.fingerprint
        || (wake?.remindedFingerprint === decision.fingerprint && wake?.remindedTurnId === (postGoal?.lastTurn?.turnId ?? null))
        || wake?.abandonedFingerprint === decision.fingerprint;
      if (consumed) eligible = false;
    }
    const candidate = buildRequirementWakeProjection({
      instanceId: this.requirementWakeInstanceId,
      seq: 1,
      now,
      hasDispatchableWork: draft.hasDispatchableWork,
      emptyIds: draft.emptyIds,
      emptyWakeEligible: eligible,
      fingerprint: draft.fingerprint,
    });
    const existing = parseRequirementWakeProjection(existingRaw);
    // 语义字段逐项比较；刻意不比较 instanceId/publishedAt/seq/validUntil（瞬态元字段）。
    const sameSemantic = existing !== null
      && existing.schema === candidate.schema
      && existing.hasDispatchableWork === candidate.hasDispatchableWork
      && existing.emptyWakeEligible === candidate.emptyWakeEligible
      && existing.fingerprint === candidate.fingerprint
      && existing.emptyIds.length === candidate.emptyIds.length
      && existing.emptyIds.every((id, index) => id === candidate.emptyIds[index])
      && existing.capabilities.length === candidate.capabilities.length
      && existing.capabilities.every((cap, index) => cap === candidate.capabilities[index]);
    // 自己/前任发布的旧值若出现异常未来时间/超过 TTL 的 validUntil，同样视为需要重写，不被坏值钉死。
    const existingTimeSane = existing !== null
      && existing.publishedAt <= now + 5_000
      && existing.validUntil <= existing.publishedAt + REQUIREMENT_WAKE_PROJECTION_TTL_MS;
    const nearExpiry = existing === null || !existingTimeSane || now >= existing.validUntil - REQUIREMENT_WAKE_PROJECTION_REFRESH_MARGIN_MS;
    const leaseUntil = rt?.requirementWakeLeaseUntil ?? null;
    // 有效租约被让位时，投影有效期至少要覆盖到下一次“新租约到期+余量”复查，避免 CHO 在续租窗口读到过期投影而误判 SW 不在线。
    const needsLeaseCoverage = existing !== null && leaseUntil !== null
      && existing.validUntil < leaseUntil + REQUIREMENT_WAKE_LEASE_EXPIRY_MARGIN_MS + REQUIREMENT_WAKE_PROJECTION_REFRESH_MARGIN_MS;
    if (existing !== null && sameSemantic && existingTimeSane && !nearExpiry && !needsLeaseCoverage) {
      // R134 r2 / D3：keep 旧投影（含跨重载保留的前任实例投影）也必须把其 seq 记入本地单调高水位；
      // 之后暂停/关闭清理投影键绝不重置该水位，恢复再发布严格 >= highWater + 1，绝不从 7 倒退回 1。
      this.requirementProjectionSeq.set(agentId, Math.max(this.requirementProjectionSeq.get(agentId) ?? 0, existing.seq));
      return {
        kind: "keep", admitted: true, projection: existing,
        refreshAt: existing.validUntil - REQUIREMENT_WAKE_PROJECTION_REFRESH_MARGIN_MS,
        shouldScheduleRefresh: draft.hasDispatchableWork === true && (status === "idle" || status === "closed") && nextTurnPending !== true,
      };
    }
    // 跨重载/跨实例沿用持久化 seq 单调递增；本地水位兜底同实例被清理后重发的连续性。
    const seq = Math.max(existing !== null ? existing.seq : 0, this.requirementProjectionSeq.get(agentId) ?? 0) + 1;
    const projection = buildRequirementWakeProjection({
      instanceId: this.requirementWakeInstanceId,
      seq,
      now,
      hasDispatchableWork: draft.hasDispatchableWork,
      emptyIds: draft.emptyIds,
      emptyWakeEligible: eligible,
      fingerprint: draft.fingerprint,
    });
    return {
      kind: "write", admitted: true, projection,
      refreshAt: projection.validUntil - REQUIREMENT_WAKE_PROJECTION_REFRESH_MARGIN_MS,
      shouldScheduleRefresh: draft.hasDispatchableWork === true && (status === "idle" || status === "closed") && nextTurnPending !== true,
    };
  }

  /**
   * R126：发布纯投影到自己的 metadata 顶层键（只补丁 REQUIREMENT_WAKE_PROJECTION_METADATA_KEY，不写目标文档 updatedAt）。
   * R134 SW-H1：可在 reconcile 已取得权威快照时零事务预判 keep/noop → 零 tx.refresh / 零 setMetadata；
   * 仅当语义变化/过期/需清理残留时才进入串行事务，事务内再以新鲜快照复核并写入。
   */
  private async publishRequirementWakeProjection(
    agentId: string,
    evaluation: RequirementWakeEvaluation | null,
    knownMetadata?: Readonly<Record<string, unknown>> | null,
    knownStatus?: string,
    knownNextTurnPending?: boolean,
  ): Promise<void> {
    if (this.disposed) return;
    const rt = this.runtimes.get(agentId);
    if (!evaluation) {
      if (rt) rt.requirementProjectionRefreshAt = null;
      return;
    }
    const applyPlan = (plan: RequirementWakeProjectionPlan | null): void => {
      if (!rt) return;
      if (!plan) { rt.requirementProjectionRefreshAt = null; return; }
      if (!plan.admitted) {
        rt.requirementProjectionRefreshAt = null;
        rt.requirementWakeLeaseUntil = null;
        return;
      }
      rt.requirementProjectionRefreshAt = plan.shouldScheduleRefresh && plan.refreshAt !== null ? plan.refreshAt : null;
    };
    if (knownMetadata !== undefined && knownStatus !== undefined) {
      const planned = this.planRequirementWakeProjection(agentId, knownMetadata, knownStatus, knownNextTurnPending === true, evaluation, this.clock.now());
      if (planned.kind === "keep" || planned.kind === "noop") {
        applyPlan(planned);
        return;
      }
    }
    let plan: RequirementWakeProjectionPlan | null = null;
    await this.options.tx.run(agentId, async tx => {
      if (this.disposed) return;
      const snap = (await tx.refresh())?.agent;
      if (!snap) return;
      const freshPlan = this.planRequirementWakeProjection(agentId, snap.metadata, snap.status ?? "", (snap as { nextTurnPending?: boolean }).nextTurnPending === true, evaluation, this.clock.now());
      plan = freshPlan;
      if (freshPlan.kind === "write") {
        await tx.write({ [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: freshPlan.projection });
        this.requirementProjectionSeq.set(agentId, freshPlan.projection.seq);
      } else if (freshPlan.kind === "clear") {
        await tx.write({ [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: null });
      }
    });
    applyPlan(plan);
  }

  /** R126 r2：唯一发布准入判定（活跃生效目标才允许发布投影）。 */
  private requirementWakeProjectionAdmitted(goal: GoalDoc | null | undefined): goal is GoalDoc {
    return goal !== null && goal !== undefined && goalVisible(goal) && goal.status === "active" && goal.paused !== true;
  }

  /** R126：目标关闭/暂停/归档时移除本插件投影，避免 CHO 读到旧的可推进工作；只删自己的顶层键，不动其他插件键。 */
  private async clearRequirementWakeProjection(agentId: string): Promise<void> {
    const rt = this.runtimes.get(agentId);
    if (rt) {
      rt.requirementProjectionRefreshAt = null;
      rt.requirementWakeLeaseUntil = null;
    }
    await this.options.tx.run(agentId, async tx => {
      if (this.disposed) return;
      const snap = (await tx.refresh())?.agent;
      if (!snap?.metadata) return;
      let hasOwn = false;
      try { hasOwn = Object.getOwnPropertyDescriptor(snap.metadata, REQUIREMENT_WAKE_PROJECTION_METADATA_KEY) !== undefined; } catch { hasOwn = false; }
      if (!hasOwn) return;
      await tx.write({ [REQUIREMENT_WAKE_PROJECTION_METADATA_KEY]: null });
    });
  }

  /**
   * R126 r2：专用 pending 发送前按结构化段元数据 + 当前租约选择出站载荷（只用刚 refresh 的快照，绝不猜正文）。
   * - 无有效租约/纯 waiting-only（hasEmptySegment===false）/旧版无结构化字段 pending → 原文照常发送，
   *   纯 waiting 永不登记 leaseUntil、永不延迟；
   * - 有效租约且结构化 hasEmptySegment===true：纯空着 → 清 pending（不记失败/abandoned/reminded）；混合 → 直接发送
   *   独立渲染的 waitingOnlyText（保留原 pending 结构化记录与原 messageId/合并指纹/计数）。
   */
  /**
   * R126 r3：有效租约下遇到缺 r2 结构化字段（hasEmptySegment===undefined）的旧格式专用 pending：
   * 不用旧正文猜任何段，基于当前最新实时事实完整重跑 evaluateRequirementGuard（内部 judge 带 suppressEmptyRequirements:true）。
   * - 重判仍有 waiting_without_card：用结构化渲染器独立生成的 waitingOnlyText 原位迁移 pending（同 messageId/指纹/退避字段）并返回立即发送；
   * - 重判无 waiting 段（纯空着被抑制/已无空着）：清 pending，不落 abandoned、不计数；仍需暂缓则保留租约到期重查；
   * - 重判失败（decision===null）或观测不完整未知：保守暂缓保留原 pending，绝不把旧空着/混合全文泄露出站。
   * 当前有效租约失效/过期时返回 not_legacy，由既有旧 pending 正常投递/过期逻辑处理。
   */
  /** R126 r6：读取当前仍绑定该载体 messageId 的未送达 R125 merged ask pending（唯一权威来自 ask guard state，不猜正文）。 */
  private pendingMergedAskForCarrier(
    metadata: Readonly<Record<string, unknown>> | null | undefined,
    messageId: string,
  ): AskGuardPending | null {
    const pending = readAskGuardState(metadata).pending;
    return pending && pending.mode === "merged" && pending.messageId === messageId ? pending : null;
  }

  /**
   * R126 r6：唯一 merged ask 恢复/校验入口（deliverPending、applyRequirementLeaseToDedicatedPending、legacy resolver 共用）。
   * 仅当 ask state 确有 mode="merged" 且绑定本载体 messageId 的 pending 时，把结构化自检段无重复地拼到将要发送的正文；
   * includesAsk 仅表示真实出站正文已包含该 ask 段，供 markRequirementWakeDelivered 决定是否可记 ask reminded。
   */
  private restoreMergedAskText(
    metadata: Readonly<Record<string, unknown>> | null | undefined,
    messageId: string,
    text: string,
  ): { text: string; includesAsk: boolean; ask: AskGuardPending | null } {
    const ask = this.pendingMergedAskForCarrier(metadata, messageId);
    if (!ask) return { text, includesAsk: false, ask: null };
    if (text.includes(ask.text)) return { text, includesAsk: true, ask };
    return { text: `${text}\n\n${ask.text}`, includesAsk: true, ask };
  }

  private async resolveLegacyDedicatedPendingUnderLease(
    agentId: string,
    rt: AgentRuntime,
    pending: GoalRequirementWakePending,
  ): Promise<RequirementWakeLegacyResolution> {
    if (pending.hasEmptySegment !== undefined) return { kind: "not_legacy" };
    if (this.disposed) return { kind: "deferred" };
    let snap: GoalAgentSnapshot | null | undefined;
    try { snap = (await this.api().agents.ref(agentId).refresh())?.agent; } catch { return { kind: "deferred" }; }
    if (!snap) return { kind: "deferred" };
    // R126 r4：先过目标活跃/停止门控（无论是否过期/超限、无论是否有租约）：非活跃目标绝不发送/计数，只清 pending。
    const goal = parseGoalDoc(snap.metadata, agentId);
    const stopped = Boolean(goal?.obstruction && STOPPED_REASONS.has(goal.obstruction.reason));
    if (this.isArchivedSnapshot(snap) || !goal || !goalVisible(goal) || goal.paused === true || stopped) {
      await this.clearRequirementWakePending(agentId, pending.messageId);
      rt.requirementWakeLeaseUntil = null;
      return { kind: "cleared" };
    }
    const current = goal.requirementWake?.pending;
    if (!current || current.messageId !== pending.messageId) return { kind: "deferred" };
    if (current.hasEmptySegment !== undefined) return { kind: "not_legacy" };
    const leaseRead = readRequirementWakeLease(snap.metadata, agentId, this.clock.now());
    if (!leaseRead.active) return { kind: "not_legacy" };
    const activeLease = leaseRead.lease;
    // 重判期间先保留有效租约；随后 evaluate 会按真实事实写回，未 settled/让位等分支再显式保留。
    rt.requirementWakeLeaseUntil = activeLease.leaseUntil;
    const hostSettled = (snap.status === "idle" || snap.status === "closed") && snap.nextTurnPending !== true;
    // R126 r4：主控已 idle/closed 才检查新用户消息；与既有新 pending 的 yield_user 语义一致——撤回排队旧提醒并清 pending，绝不发送/计数。
    if (hostSettled) {
      let unprocessedUser = true;
      try { unprocessedUser = await this.hasUnprocessedUserMessage(agentId, goal.lastTurn?.turnId); } catch { unprocessedUser = true; }
      if (unprocessedUser) {
        try { await this.withdrawQueuedPluginMessages(agentId); } catch (error) { this.fail("旧格式 pending 让位用户消息", error); }
        await this.clearRequirementWakePending(agentId, pending.messageId);
        return { kind: "cleared" };
      }
    }
    let evaluation: RequirementWakeEvaluation | null = null;
    try {
      evaluation = await this.evaluateRequirementGuard(agentId, rt, goal, snap, rt.guardOpportunity);
    } catch (error) {
      this.fail("旧格式 pending 重判迁移", error);
    }
    const decision = evaluation?.decision ?? null;
    const waitingOnly = decision && decision.waitingWithoutCardIds.length > 0
      && typeof decision.waitingOnlyText === "string" && decision.waitingOnlyText.length > 0
      ? decision.waitingOnlyText
      : undefined;
    const restoredWaiting = waitingOnly !== undefined
      ? this.restoreMergedAskText(snap.metadata, pending.messageId, waitingOnly)
      : null;
    const outcomeUnknown = !decision || decision.hasDispatchableWork === null
      || (decision.action === "silent" && decision.reason === "observation_incomplete");
    if (!hostSettled) {
      // R126 r4 主控未 settled 门控（running/initializing/nextTurnPending 等）：绝不抢发/计数；未知与任何 waiting 事实保留 pending+leaseUntil。
      if (outcomeUnknown || waitingOnly !== undefined) {
        rt.requirementWakeLeaseUntil = activeLease.leaseUntil;
        return { kind: "deferred" };
      }
      // 已知无 waiting 段（实时纯空着被抑制或已无空着）：即使主控未 settled/超限/过期，也安全清旧 pending，不落 abandoned/不计数不发送 R112；
      // R126 r6：若绑定未送达 merged ask，仅因租约让位时降级为独立 ask pending 保留，待 settled 后发送（绝不 abandonAskCarrier 丢失）。
      await this.yieldRequirementWakePendingUnderLease(agentId, pending.messageId, snap, rt);
      if (decision!.hasDispatchableWork === true) rt.requirementWakeLeaseUntil = activeLease.leaseUntil;
      return { kind: "cleared" };
    }
    if (!decision) {
      rt.requirementWakeLeaseUntil = activeLease.leaseUntil;
      return { kind: "deferred" };
    }
    if (decision.action === "inactive") {
      if (decision.reason === "goal_inactive") {
        rt.requirementWakeLeaseUntil = null;
        await this.clearRequirementWakePending(agentId, pending.messageId);
        return { kind: "cleared" };
      }
      // main_not_settled / turn_not_normal：不发送，保留原 pending 与有效租约待后续正常回合/事件再评估。
      rt.requirementWakeLeaseUntil = activeLease.leaseUntil;
      return { kind: "deferred" };
    }
    if (decision.action === "yield_user") {
      try { await this.withdrawQueuedPluginMessages(agentId); } catch (error) { this.fail("旧格式 pending 让位用户消息", error); }
      await this.clearRequirementWakePending(agentId, pending.messageId);
      return { kind: "cleared" };
    }
    if (decision.action === "silent" && decision.reason === "observation_incomplete") {
      rt.requirementWakeLeaseUntil = activeLease.leaseUntil;
      return { kind: "deferred" };
    }
    if (waitingOnly !== undefined) {
      let updated: GoalRequirementWakePending | null = null;
      await this.patchGoal(agentId, (fresh, at) => {
        const wake = fresh.requirementWake;
        const cur = wake?.pending;
        if (!wake || !cur || cur.messageId !== pending.messageId || cur.hasEmptySegment !== undefined) return null;
        updated = {
          ...cur,
          text: restoredWaiting!.text,
          hasEmptySegment: false,
          hasWaitingSegment: true,
          waitingOnlyText: waitingOnly,
        };
        return stripUndefinedDeep({ ...fresh, updatedAt: at, requirementWake: { ...wake, pending: updated } });
      });
      const effective = updated ?? (this.runtimes.get(agentId)?.lastDoc?.requirementWake?.pending?.messageId === pending.messageId
        && this.runtimes.get(agentId)?.lastDoc?.requirementWake?.pending?.hasEmptySegment === false
        ? this.runtimes.get(agentId)!.lastDoc!.requirementWake!.pending!
        : null);
      if (!effective) return { kind: "deferred" };
      return { kind: "migrated", payload: { pending: effective, text: restoredWaiting!.text, carriesEmptySegment: false, includesMergedAsk: restoredWaiting!.includesAsk } };
    }
    // 重判无 waiting 段，但实时空着事实仍未知：保守暂缓，既不盲发旧全文也不错误清 pending。
    if (decision.hasDispatchableWork === null) {
      rt.requirementWakeLeaseUntil = activeLease.leaseUntil;
      return { kind: "deferred" };
    }
    // R126 r6：纯空着/无 waiting 让位仅因有效租约；若绑定未送达 merged ask，降级为独立 askGuardWake，不能 abandon 丢失。
    await this.yieldRequirementWakePendingUnderLease(agentId, pending.messageId, snap, rt);
    if (decision.hasDispatchableWork === true) rt.requirementWakeLeaseUntil = activeLease.leaseUntil;
    return { kind: "cleared" };
  }

  private async applyRequirementLeaseToDedicatedPending(
    agentId: string,
    rt: AgentRuntime,
    pending: GoalRequirementWakePending,
  ): Promise<RequirementWakeDedicatedPayload | null> {
    const fallbackCarries: boolean | undefined = pending.hasEmptySegment === true ? true : pending.hasEmptySegment === false ? false : undefined;
    const fallback: RequirementWakeDedicatedPayload = {
      pending, text: pending.text, carriesEmptySegment: fallbackCarries,
      includesMergedAsk: pending.text.includes(ASK_WITHOUT_CARD_REMINDER_TEXT),
    };
    if (this.disposed) return fallback;
    let snap: GoalAgentSnapshot | null | undefined;
    try { snap = (await this.api().agents.ref(agentId).refresh())?.agent; } catch { return fallback; }
    if (!snap) return fallback;
    const leaseRead = readRequirementWakeLease(snap.metadata, agentId, this.clock.now());
    const freshGoal = parseGoalDoc(snap.metadata, agentId);
    const current = freshGoal?.requirementWake?.pending;
    if (!current || current.messageId !== pending.messageId) return null;
    if (!leaseRead.active) {
      const carries: boolean | undefined = current.hasEmptySegment === true ? true : current.hasEmptySegment === false ? false : undefined;
      const restored = this.restoreMergedAskText(snap.metadata, current.messageId, current.text);
      return { pending: current, text: restored.text, carriesEmptySegment: carries, includesMergedAsk: restored.includesAsk };
    }
    // 旧格式（undefined）必须先经 resolveLegacyDedicatedPendingUnderLease 重判迁移；若并发/异常到达此处则暂缓不盲发。
    if (current.hasEmptySegment === undefined) return null;
    // 结构化纯 waiting-only（hasEmptySegment===false）：永不剥段/登记租约/延迟，哪怕标题含任何字面量。
    if (current.hasEmptySegment !== true) {
      const restored = this.restoreMergedAskText(snap.metadata, current.messageId, current.text);
      return { pending: current, text: restored.text, carriesEmptySegment: false, includesMergedAsk: restored.includesAsk };
    }
    const selection = resolveRequirementWakeLeasePayload(current, true);
    if (selection.action === "suppress") {
      rt.requirementWakeLeaseUntil = leaseRead.lease.leaseUntil;
      // R126 r6：结构化纯空着专用 pending 仅因有效租约让位：空着段不出站，但绑定的未送达 merged ask 必须降级独立发送/保留，绝不 abandon 丢失。
      await this.yieldRequirementWakePendingUnderLease(agentId, pending.messageId, snap, rt);
      return null;
    }
    if (selection.suppressedEmpty) {
      rt.requirementWakeLeaseUntil = leaseRead.lease.leaseUntil;
      const restored = this.restoreMergedAskText(snap.metadata, current.messageId, selection.text);
      return { pending: current, text: restored.text, carriesEmptySegment: false, includesMergedAsk: restored.includesAsk };
    }
    const restored = this.restoreMergedAskText(snap.metadata, current.messageId, selection.text);
    return { pending: current, text: restored.text, carriesEmptySegment: current.hasEmptySegment === true, includesMergedAsk: restored.includesAsk };
  }

  /**
   * R92.3：确认送达后的唯一持久状态。同一指纹累计 +1（封顶 3），新指纹从 1 开始；记录本次提醒对应的主控回合。
   * 旧文档没有 remindedCount 时按已提醒 1 次兼容。
   */
  private requirementWakeDeliveredState(wake: GoalRequirementWake | undefined, fingerprint: string, turnId: string | null, at: number): GoalRequirementWake {
    const sameFingerprint = wake?.remindedFingerprint === fingerprint;
    const rawCount = wake?.remindedCount;
    const previousCount = sameFingerprint
      ? (typeof rawCount === "number" && Number.isFinite(rawCount) ? Math.min(REQUIREMENT_WAKE_MAX_REMINDERS, Math.max(1, Math.trunc(rawCount))) : 1)
      : 0;
    return {
      remindedFingerprint: fingerprint,
      remindedAt: at,
      remindedCount: Math.min(REQUIREMENT_WAKE_MAX_REMINDERS, previousCount + 1),
      remindedTurnId: turnId,
    };
  }

  private async markRequirementWakeDelivered(
    agentId: string,
    messageId: string,
    options: { askDelivered?: boolean } = {},
  ): Promise<boolean> {
    let marked = false;
    await this.patchGoal(agentId, (fresh, at) => {
      const pending = fresh.requirementWake?.pending;
      if (!pending || pending.messageId !== messageId) return null;
      marked = true;
      const turnId = pending.turnId !== undefined ? pending.turnId : (fresh.lastTurn?.turnId ?? null);
      return stripUndefinedDeep({ ...fresh, updatedAt: at, requirementWake: this.requirementWakeDeliveredState(fresh.requirementWake, pending.fingerprint, turnId, at) });
    });
    // R125 r2 + R126 r6：仅当实际出站正文确已包含绑定该载体的 merged ask 段（或外部只读核对确认该载体已真实送达）才收敛 ask pending → reminded；
    // 守卫空着段被租约让位、只发 waiting-only/独立 ask 时绝不假记 ask 已送达。
    if (marked && options.askDelivered !== false) await this.completeAskCarrier(agentId, messageId);
    return marked;
  }

  /** R126 r6：仅移除 requirementWake.pending，不触碰 ask state（交由调用方按失效 vs 租约让位选择 abandon 或降级交棒）。 */
  private async removeRequirementWakePendingOnly(agentId: string, messageId: string): Promise<boolean> {
    let cleared = false;
    await this.patchGoal(agentId, (fresh, at) => {
      const wake = fresh.requirementWake;
      if (!wake?.pending || wake.pending.messageId !== messageId) return null;
      cleared = true;
      const { pending: _pending, ...rest } = wake;
      return stripUndefinedDeep({ ...fresh, updatedAt: at, requirementWake: Object.keys(rest).length > 0 ? rest : undefined });
    });
    return cleared;
  }

  private async clearRequirementWakePending(agentId: string, messageId: string): Promise<void> {
    const cleared = await this.removeRequirementWakePendingOnly(agentId, messageId);
    if (cleared) await this.abandonAskCarrier(agentId, messageId);
  }

  /**
   * R126 r7：目标已不可见（active:false/status deleted|completed|cancelled 或 goal.archivedAt 非空）或快照已归档
   * （archived/archivedAt 非空）时，残留的 requirementWake.pending 与绑定的未送达 merged ask 已无有效载体：
   * 统一立即清 requirementWake.pending 并 abandonAskCarrier 记入 abandoned；不分租约、结构化/旧格式，不发送、不记 reminded、不增 R112 计数。
   * 同时处理 requirementWake.pending 已被其他终态清理移除、但 ask state 仍 mode="merged" 的孤儿；forceTerminal 供 closeGoal/archive 写入终态后使用。
   * 对仍可见且未归档的活跃目标返回 false，绝不触碰 r6 租约让位/正常投递路径。
   */
  private async cleanupInactiveRequirementWakeCarriers(
    agentId: string,
    snapshot: (Pick<GoalAgentSnapshot, "metadata"> & { archived?: unknown; archivedAt?: unknown }) | null | undefined,
    options: { forceTerminal?: boolean } = {},
  ): Promise<boolean> {
    if (this.disposed || !snapshot) return false;
    const goal = parseGoalDoc(snapshot.metadata, agentId);
    if (options.forceTerminal !== true && !this.isArchivedSnapshot(snapshot) && goalVisible(goal)) return false;
    let changed = false;
    const residual = goal?.requirementWake?.pending;
    if (residual) {
      const cleared = await this.removeRequirementWakePendingOnly(agentId, residual.messageId);
      if (cleared) changed = true;
      // 即使 pending 已被其他路径清掉，也按原载体 messageId 收敛仍绑定的 merged ask。
      if (await this.abandonAskCarrier(agentId, residual.messageId)) changed = true;
    }
    const merged = readAskGuardState(snapshot.metadata).pending;
    if (merged?.mode === "merged" && await this.abandonAskCarrier(agentId, merged.messageId)) changed = true;
    return changed;
  }

  /**
   * R126 r6：仅因有效 CHO 租约让位空着段时，把绑定该载体（mode="merged" 同 messageId）但尚未送达的 ask 安全交棒/降级为独立
   * askGuardWake pending：保留 dedupeKey/ask 正文，换独立身份 messageId、重置独立重试窗口；settled 时立即投递；running/未 settled 只落 pending。
   * 独立 ask 走 R125 既有重试/恢复/送达记账，不受 requirement-wake 租约拦截，绝不假记 R112 reminded，也不会在租约到期后重复发 ask。
   */
  private async handoffMergedAskCarrier(agentId: string, carrierMessageId: string, options: { deliver: boolean }): Promise<AskGuardPending | null> {
    if (this.disposed) return null;
    let converted: AskGuardPending | null = null;
    const written = await this.patchAskGuardState(agentId, (state, at) => {
      const cur = state.pending;
      if (!cur || cur.mode !== "merged" || cur.messageId !== carrierMessageId) return null;
      const digest = createHash("sha256").update(cur.dedupeKey).digest("hex").slice(0, 16);
      const record: AskGuardPending = {
        dedupeKey: cur.dedupeKey,
        messageId: `${ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX}${agentId}:${digest}:${this.nonce()}`,
        text: cur.text,
        at,
        attempts: 0,
        deadline: at + GOAL_REQUIREMENT_WAKE_CONFIRM_WINDOW_MS,
        mode: "standalone",
      };
      converted = record;
      return claimAskGuardPending(state, record);
    });
    const record = converted as AskGuardPending | null;
    if (!written || !record) return null;
    const rt = this.runtimes.get(agentId);
    if (rt) rt.askPendingTracked = true;
    if (options.deliver && rt) {
      try {
        await this.attemptStandaloneAskDelivery(agentId, rt, record, false);
      } catch (error) {
        this.fail("合并 ask 降级独立提醒发送", error);
      }
    }
    return record;
  }

  /**
   * R126 r6：有效租约让位/安全清理纯空着或旧格式载体时的统一 ask 保护入口。
   * - 目标暂停/停止/不可见/归档，或 settled 但已有更新未处理真实用户消息 → 提醒本身失效：正常清 pending + abandonAskCarrier（r4 门控不变）；
   * - 仅租约让位且目标活跃：清 requirement pending 但绝不 abandon ask；仍绑定的未送达 merged ask 降级独立 pending，
   *   仅 settled 且无未处理用户消息时立即发送，否则保留待 settled（running/nextTurnPending/未知态绝不抢发）。
   */
  private async yieldRequirementWakePendingUnderLease(
    agentId: string,
    messageId: string,
    snapshot: GoalAgentSnapshot | null | undefined,
    rt: AgentRuntime,
  ): Promise<void> {
    let snap = snapshot;
    if (!snap) {
      try { snap = (await this.api().agents.ref(agentId).refresh())?.agent; } catch { snap = null; }
    }
    let invalidated = false;
    let deliverAsk = false;
    if (snap) {
      const goal = parseGoalDoc(snap.metadata, agentId);
      const stopped = Boolean(goal?.obstruction && STOPPED_REASONS.has(goal.obstruction.reason));
      if (this.isArchivedSnapshot(snap) || !goal || !goalVisible(goal) || goal.paused === true || stopped) {
        invalidated = true;
      } else {
        const settled = (snap.status === "idle" || snap.status === "closed") && snap.nextTurnPending !== true;
        if (settled) {
          let unprocessedUser = true;
          try { unprocessedUser = await this.hasUnprocessedUserMessage(agentId, goal.lastTurn?.turnId); } catch { unprocessedUser = true; }
          if (unprocessedUser) invalidated = true;
          else deliverAsk = true;
        }
      }
    }
    const removed = await this.removeRequirementWakePendingOnly(agentId, messageId);
    if (!removed) return;
    if (invalidated) {
      await this.abandonAskCarrier(agentId, messageId);
      return;
    }
    await this.handoffMergedAskCarrier(agentId, messageId, { deliver: deliverAsk });
  }

  /** 覆盖完整且已确认不存在空着需求（如主控派了带标签子会话但未改需求修订号）：清掉旧已提醒指纹，会话结束后可重新提醒。 */
  private async clearRequirementWakeRemembered(agentId: string): Promise<void> {
    await this.patchGoal(agentId, (fresh, at) => {
      const wake = fresh.requirementWake;
      if (!wake || (wake.remindedFingerprint === undefined && wake.abandonedFingerprint === undefined)) return null;
      const {
        remindedFingerprint: _fingerprint, remindedAt: _at, remindedCount: _count, remindedTurnId: _turnId,
        abandonedFingerprint: _abandoned, abandonedAt: _abandonedAt, ...rest
      } = wake;
      return stripUndefinedDeep({ ...fresh, updatedAt: at, requirementWake: Object.keys(rest).length > 0 ? rest : undefined });
    });
  }

  /**
   * r3-2/r4 + R117 S02：旧文档指纹静默原位迁移为当前语义指纹（纯空着 v0.5.9 v1→v2；含失联 v0.6.3 旧 v3→v4）。
   * 只在判定确认命中同一组事实时调用：
   * - remindedFingerprint：保留原 remindedAt/原计数/送达回合（旧文档读取归一已绑定 lastTurn.turnId）；
   * - abandonedFingerprint：仅替换指纹，保留 abandonedAt 与其它字段，不伪造 reminded/pending；
   * - pending.fingerprint：仅原地替换指纹，保留原 messageId/正文/at/attempts/deadline/turnId 等，不另建消息；
   * 零额外提醒；各字段由细粒度 legacyMatches 独立决定，未命中的字段绝不改写。
   */
  private async migrateRequirementWakeFingerprint(
    agentId: string,
    fingerprint: string,
    preservedCount: number,
    legacyMatches: { reminded?: boolean; pending?: boolean; abandoned?: boolean },
  ): Promise<void> {
    await this.patchGoal(agentId, (fresh, at) => {
      const wake = fresh.requirementWake;
      if (!wake) return null;
      const nextWake: GoalRequirementWake = { ...wake };
      let changed = false;
      if (legacyMatches.reminded === true && typeof wake.remindedFingerprint === "string" && wake.remindedFingerprint !== fingerprint) {
        const count = Number.isFinite(preservedCount) ? Math.min(REQUIREMENT_WAKE_MAX_REMINDERS, Math.max(1, Math.trunc(preservedCount))) : 1;
        nextWake.remindedFingerprint = fingerprint;
        nextWake.remindedAt = wake.remindedAt ?? at;
        nextWake.remindedCount = count;
        nextWake.remindedTurnId = wake.remindedTurnId !== undefined ? wake.remindedTurnId : (fresh.lastTurn?.turnId ?? null);
        changed = true;
      }
      if (legacyMatches.abandoned === true && typeof wake.abandonedFingerprint === "string" && wake.abandonedFingerprint !== fingerprint) {
        nextWake.abandonedFingerprint = fingerprint;
        changed = true;
      }
      if (legacyMatches.pending === true && wake.pending && typeof wake.pending.fingerprint === "string" && wake.pending.fingerprint !== fingerprint) {
        nextWake.pending = { ...wake.pending, fingerprint };
        changed = true;
      }
      if (!changed) return null;
      return stripUndefinedDeep({ ...fresh, updatedAt: at, requirementWake: nextWake });
    });
  }

  /** 专用 pending 的确认截止时刻：新 pending 持久化 deadline；旧文档无该字段时按 at+10 分钟窗口兜底。 */
  private requirementWakeDeadlineOf(pending: GoalRequirementWakePending): number {
    const windowDeadline = pending.at + GOAL_REQUIREMENT_WAKE_CONFIRM_WINDOW_MS;
    return pending.deadline === undefined ? windowDeadline : Math.min(pending.deadline, windowDeadline);
  }

  /**
   * F-01：专用 pending 一次失败/未知后的有界记账。
   * 未达上限且未过截止 → 仅递增 attempts/lastAttemptAt 留待退避重试；
   * 达到最大尝试次数或到达截止 → 原子释放 pending 并落盘 abandonedFingerprint（不冒充已提醒，同事实不再自动重建）。
   */
  private async recordRequirementWakeFailure(agentId: string, messageId: string): Promise<void> {
    let abandoned = false;
    await this.patchGoal(agentId, (fresh, at) => {
      const wake = fresh.requirementWake;
      const pending = wake?.pending;
      if (!wake || !pending || pending.messageId !== messageId) return null;
      const attempts = (pending.attempts ?? 0) + 1;
      const deadline = this.requirementWakeDeadlineOf(pending);
      if (attempts >= GOAL_REQUIREMENT_WAKE_MAX_ATTEMPTS || at >= deadline) {
        abandoned = true;
        const { pending: _pending, ...rest } = wake;
        return stripUndefinedDeep({
          ...fresh, updatedAt: at,
          requirementWake: { ...rest, abandonedFingerprint: pending.fingerprint, abandonedAt: at },
        });
      }
      return stripUndefinedDeep({
        ...fresh, updatedAt: at,
        requirementWake: { ...wake, pending: { ...pending, attempts, lastAttemptAt: at } },
      });
    });
    if (abandoned) await this.abandonAskCarrier(agentId, messageId);
  }

  /** 专用 pending 已到截止或旧文档 attempts 已超限：不再查询/发送，直接释放为 abandoned。 */
  private async abandonRequirementWakePending(agentId: string, pending: GoalRequirementWakePending): Promise<void> {
    let abandoned = false;
    await this.patchGoal(agentId, (fresh, at) => {
      const wake = fresh.requirementWake;
      const current = wake?.pending;
      if (!wake || !current || current.messageId !== pending.messageId) return null;
      abandoned = true;
      const { pending: _pending, ...rest } = wake;
      return stripUndefinedDeep({
        ...fresh, updatedAt: at,
        requirementWake: { ...rest, abandonedFingerprint: pending.fingerprint, abandonedAt: at },
      });
    });
    if (abandoned) await this.abandonAskCarrier(agentId, pending.messageId);
  }

  /** 专用提醒唯一投递：pending 已落盘；先按 messageId 核对（重启/不确定路径），absent 才用原编号重发。 */
  private async attemptRequirementWakeDelivery(agentId: string, rt: AgentRuntime, pending: GoalRequirementWakePending, lookupFirst: boolean, due = true): Promise<boolean> {
    if (this.disposed) return false;
    // R126 r3：旧格式 pending 的第一步不是到期放弃/盲发，而是按当前有效租约实时重判迁移（发生在过期/退避判定之前）。
    let effectivePending = pending;
    let outboundText = pending.text;
    let outboundCarriesEmpty: boolean | undefined = pending.hasEmptySegment === true ? true : pending.hasEmptySegment === false ? false : undefined;
    let outboundIncludesAsk = false;
    let migratedUnderLease = false;
    if (pending.hasEmptySegment === undefined) {
      try {
        const legacy = await this.resolveLegacyDedicatedPendingUnderLease(agentId, rt, pending);
        if (legacy.kind === "deferred" || legacy.kind === "cleared") return false;
        if (legacy.kind === "migrated") {
          effectivePending = legacy.payload.pending;
          outboundText = legacy.payload.text;
          outboundCarriesEmpty = legacy.payload.carriesEmptySegment;
          outboundIncludesAsk = legacy.payload.includesMergedAsk;
          migratedUnderLease = true;
        }
      } catch (error) {
        this.fail("需求守卫旧格式 pending 迁移", error);
        return false;
      }
    }
    const now = this.clock.now();
    if (!migratedUnderLease && ((pending.attempts ?? 0) >= GOAL_REQUIREMENT_WAKE_MAX_ATTEMPTS || now >= this.requirementWakeDeadlineOf(pending))) {
      await this.abandonRequirementWakePending(agentId, pending);
      return false;
    }
    if (lookupFirst) {
      const outcome = await lookupContinuationOutcome(this.api(), agentId, pending.messageId);
      if (outcome === "delivered") return await this.markRequirementWakeDelivered(agentId, pending.messageId);
      // 尚未到退避重试时刻：只做只读提前确认（已送达可立即落盘释放），不消耗尝试次数也不提前重发。
      if (!due) return false;
      if (outcome === "unknown") {
        await this.recordRequirementWakeFailure(agentId, pending.messageId);
        return false;
      }
    }
    // R126 r2/r3：真正发送前按结构化段元数据 + 当前快照租约选择载荷（绝不猜正文）。
    // 旧格式若未命中有效租约迁移（not_legacy），此处只能带 carriesEmptySegment=undefined 交给 sendGoal 最终闸门再复查租约。
    try {
      const adjusted = await this.applyRequirementLeaseToDedicatedPending(agentId, rt, effectivePending);
      if (!adjusted) return false;
      effectivePending = adjusted.pending;
      outboundText = adjusted.text;
      outboundCarriesEmpty = adjusted.carriesEmptySegment;
      outboundIncludesAsk = adjusted.includesMergedAsk;
    } catch (error) {
      this.fail("需求守卫租约复查", error);
      return false;
    }
    try {
      const accepted = await this.sendGoal(
        agentId, outboundText, REQUIREMENT_WAKE_ACTION, `rw-${effectivePending.fingerprint}`, effectivePending.messageId,
        { carriesEmptySegment: outboundCarriesEmpty },
      );
      if (accepted) {
        await this.markRequirementWakeDelivered(agentId, effectivePending.messageId, { askDelivered: outboundIncludesAsk });
        return true;
      }
      // R126 r2：sendGoal 最后一道结构化租约闸门在 refresh 与 send 之间发现有效租约并拦下仍携带空着段的提醒：
      // 不清 pending、不记失败/放弃（让位不是投递失败）；下一轮 reconcile 会在租约下按结构化载荷释放/切换 pending。
      if (rt.leaseBlockedGuardMessageId === effectivePending.messageId) {
        rt.leaseBlockedGuardMessageId = null;
        return false;
      }
      const stillPending = this.runtimes.get(agentId)?.lastDoc?.requirementWake?.pending?.messageId === pending.messageId;
      if (stillPending) await this.recordRequirementWakeFailure(agentId, pending.messageId);
      return false;
    } catch (error) {
      const normalized = String((error as { message?: unknown })?.message ?? error).toLowerCase();
      if (/key_conflict|agent_request_key_conflict|outcome_unknown|agent_request_outcome_unknown/.test(normalized)) {
        const outcome = await lookupContinuationOutcome(this.api(), agentId, pending.messageId);
        if (outcome === "delivered") return await this.markRequirementWakeDelivered(agentId, pending.messageId);
      }
      this.fail("需求守卫提醒发送", error);
      const stillPending = this.runtimes.get(agentId)?.lastDoc?.requirementWake?.pending?.messageId === pending.messageId;
      if (stillPending) await this.recordRequirementWakeFailure(agentId, pending.messageId);
      return false;
    }
  }

  /** 等待子会话期间不破坏普通续跑闸门：仅把一条事实性一次性提醒以写前 pending 落盘后投递，不动续跑字段。 */
  private async createDedicatedRequirementWake(agentId: string, rt: AgentRuntime, goal: GoalDoc, decision: RequirementWakeDecision): Promise<boolean> {
    if (this.disposed || decision.action !== "remind" || !decision.text || !decision.fingerprint) return false;
    const askOffer = rt.askOffer;
    let prepared: GoalRequirementWakePending | null = null;
    await this.options.tx.run(agentId, async tx => {
      const snap = (await tx.refresh())?.agent;
      const fresh = parseGoalDoc(snap?.metadata, agentId);
      if (!fresh || !goalVisible(fresh) || fresh.paused === true) return;
      if (fresh.obstruction && STOPPED_REASONS.has(fresh.obstruction.reason)) return;
      if (fresh.requirementWake?.pending) return;
      if (fresh.requirementWake?.abandonedFingerprint === decision.fingerprint) return;
      // R92.3：同一指纹再次提醒时，若持久计数已达到本次判定应写入的次数（并发/重复投递），或已达上限，则不再新建 pending。
      if (fresh.requirementWake?.remindedFingerprint === decision.fingerprint) {
        const rawCount = fresh.requirementWake.remindedCount;
        const persistedCount = typeof rawCount === "number" && Number.isFinite(rawCount) ? Math.min(REQUIREMENT_WAKE_MAX_REMINDERS, Math.max(1, Math.trunc(rawCount))) : 1;
        if (persistedCount >= REQUIREMENT_WAKE_MAX_REMINDERS || persistedCount >= decision.nextRemindedCount) return;
      }
      if (!snap || !(snap.status === "idle" || snap.status === "closed") || (snap as { nextTurnPending?: boolean }).nextTurnPending === true) return;
      const at = this.clock.now();
      const messageId = `${REQUIREMENT_WAKE_MESSAGE_PREFIX}${agentId}:${decision.fingerprint}:${this.nonce()}`;
      // R125 r2 修复引入-1：R112 专用提醒与 ask 自检同一回合只发一条——自检段并入 R112 正文，
      // ask pending 以同一载体 messageId 落盘；R112 确认送达/撤回/放弃时同步收敛 ask 状态。
      const askState = askOffer ? readAskGuardState(snap.metadata) : null;
      const includeAsk = !!(askOffer && askState && this.askOfferClaimable(askState, askOffer) && this.askOfferCardsClear(snap.metadata, agentId, askOffer, at));
      const combinedText = includeAsk ? `${decision.text!}\n\n${askOffer!.text}` : decision.text!;
      const pending: GoalRequirementWakePending = {
        fingerprint: decision.fingerprint!, messageId, text: combinedText, at, attempts: 0,
        deadline: at + GOAL_REQUIREMENT_WAKE_CONFIRM_WINDOW_MS,
        turnId: fresh.lastTurn?.turnId ?? null,
        hasEmptySegment: decision.textHasEmptySegment === true,
        hasWaitingSegment: decision.textHasWaitingSegment === true,
        ...(decision.textHasWaitingSegment === true && decision.waitingOnlyText !== undefined ? { waitingOnlyText: decision.waitingOnlyText } : {}),
      };
      const next: GoalDoc = stripUndefinedDeep({
        ...fresh, updatedAt: at,
        requirementWake: { ...(fresh.requirementWake ?? {}), pending },
      });
      const askNext: AskGuardState | null = includeAsk && askState && askOffer
        ? claimAskGuardPending(askState, {
          dedupeKey: askOffer.dedupeKey, messageId, text: askOffer.text, at, attempts: 0,
          deadline: at + GOAL_REQUIREMENT_WAKE_CONFIRM_WINDOW_MS, mode: "merged",
        })
        : null;
      await tx.write({ [GOAL_METADATA_KEY]: next, ...(askNext ? { [ASK_WITHOUT_CARD_GUARD_STATE_KEY]: askNext } : {}) });
      this.syncDoc(agentId, next);
      if (askNext) { rt.askOffer = null; rt.askPendingTracked = true; }
      prepared = pending;
    });
    if (!prepared) return false;
    return await this.attemptRequirementWakeDelivery(agentId, rt, prepared, false);
  }

  /**
   * 重启/恢复：目标文档遗留专用 pending 时按原 messageId 核对/续传；仅主控空闲可用时投递，
   * 用户刚发消息则让位撤回并清 pending；主控运行中保留待后续通知，绝不重复换号。
   */
  private async resumeDedicatedRequirementWake(agentId: string, rt: AgentRuntime, goal: GoalDoc, currentSnap?: GoalAgentSnapshot): Promise<boolean> {
    const pending = goal.requirementWake?.pending;
    if (!pending || !isRequirementWakeMessageId(pending.messageId)) return false;
    const now = this.clock.now();
    const deadline = this.requirementWakeDeadlineOf(pending);
    const expired = (pending.attempts ?? 0) >= GOAL_REQUIREMENT_WAKE_MAX_ATTEMPTS || now >= deadline;
    if (expired && pending.hasEmptySegment !== undefined) {
      // R126：纯空着 pending 在有效租约下属于让位而非投递失败——即使已到重试上限/截止，也只清 pending 不落 abandoned，
      // 否则租约过期后会因同指纹 abandoned 永久静默（故障方向必须恢复提醒）。
      const leaseHere = currentSnap ? readRequirementWakeLease(currentSnap.metadata, agentId, now) : null;
      if (leaseHere?.active && resolveRequirementWakeLeasePayload(pending, true).action === "suppress") {
        rt.requirementWakeLeaseUntil = leaseHere.lease.leaseUntil;
        // R126 r6：过期/超限纯空着结构化 pending 因有效租约让位时沿用统一 ask 保护：失效则 abandon，仅租约让位则独立交棒。
        await this.yieldRequirementWakePendingUnderLease(agentId, pending.messageId, currentSnap, rt);
        return false;
      }
      await this.abandonRequirementWakePending(agentId, pending);
      return false;
    }
    // R126 r4：旧格式 pending 即使已过期/超限也不得在此旁路 paused/stopped/不可见、未 settled、未处理用户消息门控；
    // 与正常路径共用下面的统一 gate 后再进入 attempt（helper 内按有效租约重判迁移/安全清理）。未到退避时刻仍允许只读提前确认。
    let due = true;
    if (!expired && (pending.attempts ?? 0) > 0) {
      const base = Math.min(pending.lastAttemptAt ?? pending.at, now);
      const delay = GOAL_REQUIREMENT_WAKE_BACKOFF_MS[Math.min((pending.attempts ?? 1) - 1, GOAL_REQUIREMENT_WAKE_BACKOFF_MS.length - 1)]!;
      due = now >= Math.min(base + delay, deadline);
    }
    let snap: GoalAgentSnapshot | null | undefined;
    try { snap = (await this.api().agents.ref(agentId).refresh())?.agent; } catch {
      await this.recordRequirementWakeFailure(agentId, pending.messageId);
      return false;
    }
    if (!snap || this.isArchivedSnapshot(snap)) return false;
    const fresh = parseGoalDoc(snap.metadata, agentId);
    if (!fresh || !goalVisible(fresh) || fresh.paused === true || (fresh.obstruction && STOPPED_REASONS.has(fresh.obstruction.reason))) {
      await this.clearRequirementWakePending(agentId, pending.messageId);
      return false;
    }
    if (fresh.requirementWake?.pending?.messageId !== pending.messageId) return false;
    if (!(snap.status === "idle" || snap.status === "closed") || snap.nextTurnPending === true) {
      // R126 r4 主控未 settled：结构化旧 pending 保持既有直接等待；旧格式在有效租约下交 helper 分类——waiting 保留 pending+leaseUntil，
      // 实时确认无 waiting 的纯空着可安全清理且仍保留 leaseUntil 到期重查。
      const leaseHere = readRequirementWakeLease(snap.metadata, agentId, now);
      if (leaseHere.active) {
        rt.requirementWakeLeaseUntil = leaseHere.lease.leaseUntil;
        if (pending.hasEmptySegment === undefined) {
          return await this.attemptRequirementWakeDelivery(agentId, rt, pending, true, true);
        }
      }
      return false;
    }
    if (await this.hasUnprocessedUserMessage(agentId, fresh.lastTurn?.turnId)) {
      await this.withdrawQueuedPluginMessages(agentId);
      await this.clearRequirementWakePending(agentId, pending.messageId);
      return false;
    }
    return await this.attemptRequirementWakeDelivery(agentId, rt, pending, true, due);
  }

  // ---- R125 r2：提问未发卡守卫 outbox（GoalEngine 单一协调 + pending/已送达 + 幂等重试） ----

  private askOfferClaimable(state: AskGuardState, offer: AskGuardOffer): boolean {
    return !state.pending && !askGuardKnownKeys(state).includes(offer.dedupeKey);
  }

  private askOfferCardsClear(
    metadata: Readonly<Record<string, unknown>> | null | undefined,
    agentId: string,
    offer: AskGuardOffer,
    now: number,
  ): boolean {
    if (listActiveChoiceCardIds(metadata, now, agentId).length > 0) return false;
    return listCardIdsCreatedBetween(metadata, agentId, offer.windowLow, offer.windowHigh).length === 0;
  }

  /** 仅修改本守卫独占 metadata 键的事务；失败只记非致命日志并返回 null，绝不拖垮目标/需求钩子。 */
  private async patchAskGuardState(agentId: string, mutate: (state: AskGuardState, at: number) => AskGuardState | null): Promise<AskGuardState | null> {
    let written: AskGuardState | null = null;
    try {
      await this.options.tx.run(agentId, async tx => {
        if (this.disposed) return;
        const snap = (await tx.refresh())?.agent;
        if (!snap || this.disposed) return;
        const at = this.clock.now();
        const current = readAskGuardState(snap.metadata);
        const next = mutate(current, at);
        if (!next || this.disposed) return;
        await tx.write({ [ASK_WITHOUT_CARD_GUARD_STATE_KEY]: next });
        written = next;
      });
    } catch (error) {
      this.fail("提问未发卡守卫状态写入", error);
      return null;
    }
    return written;
  }

  /**
   * 独立 ask 自检：在一个共享 metadata 事务内新鲜复核卡片事实与去重键，先落盘 pending（含最终幂等 messageId）
   * 再返回待投递记录。写键后若已 dispose 则只保留 pending 不发，由重启恢复核对/续传，绝不丢失也不重复轰炸。
   */
  private async claimStandaloneAskOffer(agentId: string, rt: AgentRuntime): Promise<AskGuardPending | null> {
    const offer = rt.askOffer;
    if (!offer || this.disposed) return null;
    let pending: AskGuardPending | null = null;
    try {
      await this.options.tx.run(agentId, async tx => {
        if (this.disposed) return;
        const snap = (await tx.refresh())?.agent;
        if (!snap || this.disposed) return;
        const at = this.clock.now();
        const state = readAskGuardState(snap.metadata);
        if (!this.askOfferClaimable(state, offer)) return;
        if (!this.askOfferCardsClear(snap.metadata, agentId, offer, at)) return;
        const digest = createHash("sha256").update(offer.dedupeKey).digest("hex").slice(0, 16);
        const messageId = `${ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX}${agentId}:${digest}:${this.nonce()}`;
        const record: AskGuardPending = {
          dedupeKey: offer.dedupeKey,
          messageId,
          text: offer.text,
          at,
          attempts: 0,
          deadline: at + GOAL_REQUIREMENT_WAKE_CONFIRM_WINDOW_MS,
          mode: "standalone",
        };
        const next = claimAskGuardPending(state, record);
        if (this.disposed) return;
        await tx.write({ [ASK_WITHOUT_CARD_GUARD_STATE_KEY]: next });
        pending = record;
      });
    } catch (error) {
      this.fail("独立提醒占位落盘", error);
      return null;
    }
    if (pending) {
      rt.askOffer = null;
      rt.askPendingTracked = true;
    }
    return pending;
  }

  private clearAskRetryTimerFor(agentId: string): void {
    const rt = this.runtimes.get(agentId);
    if (rt) this.clearAskRetryTimer(rt);
  }

  /** 按载体 messageId 标记 ask 已送达（pending → reminded）；载体确认受理/时间线核对已送达都走这里。 */
  private async markAskDeliveredByMessageId(agentId: string, messageId: string): Promise<boolean> {
    const next = await this.patchAskGuardState(agentId, (state, at) => {
      const pending = state.pending;
      if (!pending || pending.messageId !== messageId) return null;
      return markAskGuardDelivered(state, pending.dedupeKey, at);
    });
    if (!next) return false;
    this.clearAskRetryTimerFor(agentId);
    const rt = this.runtimes.get(agentId);
    if (rt) rt.askPendingTracked = false;
    return true;
  }

  /** 载体/独立提醒确定未送达且不再重试（撤回、放弃、载体消失）：清 pending 入 abandoned，同键永不重建。 */
  private async abandonAskCarrier(agentId: string, messageId: string): Promise<boolean> {
    const next = await this.patchAskGuardState(agentId, (state, at) => {
      const pending = state.pending;
      if (!pending || pending.messageId !== messageId) return null;
      return abandonAskGuardPending(state, messageId, at);
    });
    if (!next) return false;
    this.clearAskRetryTimerFor(agentId);
    const rt = this.runtimes.get(agentId);
    if (rt) rt.askPendingTracked = false;
    return true;
  }

  /** 其他协调器确认某 messageId 已受理/已送达时回调（R112 专用提醒、普通目标续跑）。 */
  private async completeAskCarrier(agentId: string, messageId: string): Promise<void> {
    try {
      await this.markAskDeliveredByMessageId(agentId, messageId);
    } catch (error) {
      this.fail("提问未发卡守卫送达记账", error);
    }
  }

  private async recordAskFailureAndSchedule(agentId: string, rt: AgentRuntime, messageId: string): Promise<void> {
    let keptPending: AskGuardPending | undefined;
    try {
      await this.options.tx.run(agentId, async tx => {
        if (this.disposed) return;
        const snap = (await tx.refresh())?.agent;
        if (!snap || this.disposed) return;
        const state = readAskGuardState(snap.metadata);
        if (!state.pending || state.pending.messageId !== messageId) return;
        const at = this.clock.now();
        const next = recordAskGuardAttempt(state, messageId, at);
        if (this.disposed) return;
        await tx.write({ [ASK_WITHOUT_CARD_GUARD_STATE_KEY]: next });
        if (next.pending?.messageId === messageId) keptPending = next.pending;
      });
    } catch (error) {
      this.fail("独立提醒失败记账", error);
      return;
    }
    if (!keptPending) {
      this.clearAskRetryTimer(rt);
      return;
    }
    const now = this.clock.now();
    const pending = keptPending;
    const base = Math.min(pending.lastAttemptAt ?? pending.at, now);
    const delay = GOAL_REQUIREMENT_WAKE_BACKOFF_MS[Math.min((pending.attempts ?? 1) - 1, GOAL_REQUIREMENT_WAKE_BACKOFF_MS.length - 1)]!;
    const deadline = pending.deadline ?? pending.at + GOAL_REQUIREMENT_WAKE_CONFIRM_WINDOW_MS;
    const wait = Math.max(0, Math.min(base + delay, deadline) - now);
    this.clearAskRetryTimer(rt);
    if (this.disposed) return;
    rt.askRetryTimer = this.clock.setTimer(() => {
      rt.askRetryTimer = null;
      if (this.disposed) return;
      this.track(this.retryStandaloneAsk(agentId, messageId));
    }, wait);
  }

  private async retryStandaloneAsk(agentId: string, messageId: string): Promise<void> {
    if (this.disposed) return;
    const rt = this.runtimes.get(agentId);
    if (!rt) return;
    let snap: GoalAgentSnapshot | null | undefined;
    try {
      snap = (await this.api().agents.ref(agentId).refresh())?.agent;
    } catch (error) {
      this.fail("独立提醒重试快照读取", error);
      await this.recordAskFailureAndSchedule(agentId, rt, messageId);
      return;
    }
    if (this.disposed || !snap || this.isArchivedSnapshot(snap)) return;
    // 主控不在空闲终态（运行中/有新回合排队）时让位；pending 保留，下一回合结束后的 settle 继续核对/重试。
    if (!(snap.status === "idle" || snap.status === "closed") || snap.nextTurnPending === true) return;
    const state = readAskGuardState(snap.metadata);
    const pending = state.pending;
    if (!pending || pending.messageId !== messageId || pending.mode !== "standalone") return;
    await this.attemptStandaloneAskDelivery(agentId, rt, pending, true, true);
  }

  private async resumeStandaloneAskPending(agentId: string, rt: AgentRuntime, pending: AskGuardPending, lookupFirst: boolean): Promise<boolean> {
    if (this.disposed) return false;
    const now = this.clock.now();
    const deadline = pending.deadline ?? pending.at + GOAL_REQUIREMENT_WAKE_CONFIRM_WINDOW_MS;
    if ((pending.attempts ?? 0) >= GOAL_REQUIREMENT_WAKE_MAX_ATTEMPTS || now >= deadline) {
      await this.abandonAskCarrier(agentId, pending.messageId);
      return false;
    }
    let due = true;
    if ((pending.attempts ?? 0) > 0) {
      const base = Math.min(pending.lastAttemptAt ?? pending.at, now);
      const delay = GOAL_REQUIREMENT_WAKE_BACKOFF_MS[Math.min((pending.attempts ?? 1) - 1, GOAL_REQUIREMENT_WAKE_BACKOFF_MS.length - 1)]!;
      due = now >= Math.min(base + delay, deadline);
    }
    let snap: GoalAgentSnapshot | null | undefined;
    try {
      snap = (await this.api().agents.ref(agentId).refresh())?.agent;
    } catch (error) {
      this.fail("独立提醒核对快照读取", error);
      if (due) await this.recordAskFailureAndSchedule(agentId, rt, pending.messageId);
      return false;
    }
    if (this.disposed || !snap || this.isArchivedSnapshot(snap)) return false;
    if (!(snap.status === "idle" || snap.status === "closed") || snap.nextTurnPending === true) return false;
    const state = readAskGuardState(snap.metadata);
    const current = state.pending;
    if (!current || current.messageId !== pending.messageId || current.mode !== "standalone") return false;
    return await this.attemptStandaloneAskDelivery(agentId, rt, current, lookupFirst, due);
  }

  /** 独立 ask 自检唯一投递：pending 已落盘；失败/未知保留 pending，按同幂等 messageId 核对后重试，有界放弃。 */
  private async attemptStandaloneAskDelivery(agentId: string, rt: AgentRuntime, pending: AskGuardPending, lookupFirst: boolean, due = true): Promise<boolean> {
    if (this.disposed) return false;
    const now = this.clock.now();
    const deadline = pending.deadline ?? pending.at + GOAL_REQUIREMENT_WAKE_CONFIRM_WINDOW_MS;
    if ((pending.attempts ?? 0) >= GOAL_REQUIREMENT_WAKE_MAX_ATTEMPTS || now >= deadline) {
      await this.abandonAskCarrier(agentId, pending.messageId);
      return false;
    }
    if (lookupFirst) {
      const outcome = await lookupContinuationOutcome(this.api(), agentId, pending.messageId);
      if (outcome === "delivered") {
        const marked = await this.markAskDeliveredByMessageId(agentId, pending.messageId);
        return marked;
      }
      if (!due) return false;
      if (outcome === "unknown") {
        await this.recordAskFailureAndSchedule(agentId, rt, pending.messageId);
        return false;
      }
    }
    if (this.disposed) return false;
    try {
      const accepted = await this.sendGoal(agentId, pending.text, ASK_WITHOUT_CARD_WAKE_ACTION, `ask-${createHash("sha256").update(pending.dedupeKey).digest("hex").slice(0, 8)}`, pending.messageId);
      if (accepted) {
        await this.markAskDeliveredByMessageId(agentId, pending.messageId);
        return true;
      }
      // false：sendGoal 未确认受理（闸门/撤回/队列查询不确定）；绝不冒充已送达，保留 pending 等待核对/重试。
      await this.recordAskFailureAndSchedule(agentId, rt, pending.messageId);
      return false;
    } catch (error) {
      const normalized = String((error as { message?: unknown })?.message ?? error).toLowerCase();
      if (/key_conflict|agent_request_key_conflict|outcome_unknown|agent_request_outcome_unknown/.test(normalized)) {
        const outcome = await lookupContinuationOutcome(this.api(), agentId, pending.messageId);
        if (outcome === "delivered") {
          await this.markAskDeliveredByMessageId(agentId, pending.messageId);
          return true;
        }
      }
      this.fail("提问未发卡独立提醒发送", error);
      await this.recordAskFailureAndSchedule(agentId, rt, pending.messageId);
      return false;
    }
  }

  /** 合并载体（普通目标续跑/R112）的 ask pending 收敛：载体已受理则记送达；载体消失且确认未送达才放弃；目标不可见/归档则统一清残留并放弃。 */
  private async settleMergedAskPending(agentId: string, snap: GoalAgentSnapshot, pending: AskGuardPending, refreshAuthoritative = false): Promise<void> {
    if (this.disposed) return;
    let currentSnap = snap;
    if (refreshAuthoritative) {
      try {
        const refreshed = (await this.api().agents.ref(agentId).refresh())?.agent;
        if (refreshed) currentSnap = refreshed;
      } catch { /* 刷新失败时沿用启动扫描快照（仍含归档/终态事实，清理可继续） */ }
      const current = readAskGuardState(currentSnap.metadata).pending;
      if (!current || current.mode !== "merged" || current.messageId !== pending.messageId) return;
      pending = current;
    }
    const goal = parseGoalDoc(currentSnap.metadata, agentId);
    // R126 r7：不可见/归档目标绝不能把同 messageId 的 requirementWake.pending 当成“仍有合法载体”而提前 return；统一清残留并放弃孤儿。
    if (this.isArchivedSnapshot(currentSnap) || !goalVisible(goal)) {
      try { await this.cleanupInactiveRequirementWakeCarriers(agentId, currentSnap); } catch (error) { this.fail("非可见目标需求唤醒残留清理", error); }
      await this.abandonAskCarrier(agentId, pending.messageId);
      return;
    }
    if (goal?.continuationIntent?.messageId === pending.messageId) {
      if (goal.continuationIntent.sentAt !== undefined) await this.markAskDeliveredByMessageId(agentId, pending.messageId);
      return;
    }
    if (goal?.requirementWake?.pending?.messageId === pending.messageId) return;
    const outcome = await lookupContinuationOutcome(this.api(), agentId, pending.messageId);
    if (outcome === "delivered") await this.markAskDeliveredByMessageId(agentId, pending.messageId);
    else if (outcome === "absent") await this.abandonAskCarrier(agentId, pending.messageId);
  }

  /**
   * 回合后收尾（在 reconcile 之后调用）：若 reconcile 已把候选并入普通续跑/R112，则 offer 已消费；
   * 否则把未消费 offer 作为独立 ask 自检落 pending 并投递。已有 pending 时只做核对/重试或载体收敛。
   */
  private async settleAskAfterTurn(agentId: string): Promise<void> {
    if (this.disposed || !this.askGuard) return;
    const rt = this.runtimes.get(agentId) ?? this.runtimeOf(agentId);
    if (!rt) return;
    // 常规纯进度回合：既无本回合候选也无已知 pending → 零额外 refresh（评估器已完成每回合唯一一次读取）。
    if (!rt.askOffer && !rt.askPendingTracked) return;
    let snap: GoalAgentSnapshot | null | undefined;
    try {
      snap = (await this.api().agents.ref(agentId).refresh())?.agent;
    } catch (error) {
      this.fail("提问未发卡守卫回合后快照读取", error);
      return;
    }
    if (this.disposed || !snap || this.isArchivedSnapshot(snap)) return;
    const state = readAskGuardState(snap.metadata);
    if (state.pending) {
      rt.askPendingTracked = true;
      if (state.pending.mode === "merged") {
        await this.settleMergedAskPending(agentId, snap, state.pending);
        return;
      }
      await this.resumeStandaloneAskPending(agentId, rt, state.pending, true);
      return;
    }
    rt.askPendingTracked = false;
    if (!rt.askOffer) return;
    const pending = await this.claimStandaloneAskOffer(agentId, rt);
    if (!pending || this.disposed) return;
    await this.attemptStandaloneAskDelivery(agentId, rt, pending, false);
  }

  /** 启动扫描/重载恢复：发现持久 standalone pending 时立即走同一核对/重试通道（有界、同一 messageId）；merged 先刷新权威事实再由统一入口清理/收敛。 */
  private recoverAskPendingFromMetadata(
    agentId: string,
    metadata: Readonly<Record<string, unknown>> | null | undefined,
    snapshot?: GoalAgentSnapshot,
  ): void {
    if (this.disposed || !this.askGuard) return;
    const pending = readAskGuardState(metadata).pending;
    if (!pending) return;
    this.runtimeOf(agentId).askPendingTracked = true;
    if (pending.mode === "merged") {
      this.track(this.settleMergedAskPending(agentId, snapshot ?? ({ metadata } as GoalAgentSnapshot), pending, snapshot !== undefined));
      return;
    }
    this.track(this.retryStandaloneAsk(agentId, pending.messageId));
  }

  private async applyFailurePlan(
    agentId: string,
    goal: GoalDoc,
    provider: string,
    now: number,
    failure: GoalFailureClassification,
    detail: string | undefined,
    accept: (fresh: GoalDoc) => boolean,
    extra: Partial<GoalDoc> = {},
    keepCount = false,
  ): Promise<GoalDoc> {
    const resetAt = failure.kind === "quota" ? await this.resolveQuotaResetAt(detail, provider, now) : null;
    const updated = await this.patchGoal(agentId, (fresh, at) => {
      if (!accept(fresh)) return null;
      return stripUndefinedDeep({ ...fresh, updatedAt: at, ...this.failureFields(fresh, at, failure, resetAt, detail, keepCount), ...extra });
    });
    return updated ?? goal;
  }

  private async reconcileNow(agentId: string, rt: AgentRuntime, trigger: GoalReconcileTrigger): Promise<void> {
    const startedAt = this.clock.now();
    if (rt.deferUntil !== null && rt.deferUntil <= startedAt) rt.deferUntil = null;
    const snapshot = await this.api().agents.ref(agentId).refresh();
    const snap = snapshot?.agent;
    if (!snap) {
      this.syncGuardTarget(agentId, null, null);
      this.evictRuntime(agentId);
      return;
    }
    if (this.isArchivedSnapshot(snap)) {
      // R126 r7：归档快照即使 goal 文档仍可见也立即清残留 requirementWake.pending 并 abandon merged ask，绝不留下孤儿。
      try { await this.cleanupInactiveRequirementWakeCarriers(agentId, snap); } catch (error) { this.fail("归档目标需求唤醒残留清理", error); }
      try { await this.clearRequirementWakeProjection(agentId); } catch (error) { this.fail("需求唤醒投影清理", error); }
      this.evictRuntime(agentId);
      this.syncGuardTarget(agentId, null, null);
      return;
    }
    let goal = parseGoalDoc(snap.metadata, agentId);
    if (!goalVisible(goal)) {
      // R126 r7：不可见目标的残留专用 pending/merged ask 与归档同源立即清理；不被后续投影清理早退遗留。
      try { await this.cleanupInactiveRequirementWakeCarriers(agentId, snap); } catch (error) { this.fail("非可见目标需求唤醒残留清理", error); }
      // R126 r2 必修-2：非活跃目标残留投影键必须在 reconcile 清理，绝不因早退留到 validUntil。
      try { await this.clearRequirementWakeProjection(agentId); } catch (error) { this.fail("需求唤醒投影清理", error); }
      this.syncGuardTarget(agentId, snap.provider, null);
      this.evictRuntime(agentId);
      return;
    }
    this.syncGuardTarget(agentId, snap.provider, goal);
    let live = this.liveOf(snap, agentId);
    rt.lastDoc = goal;
    rt.lastLive = live;
    let now = this.clock.now();

    // R88 F-01：目标文档遗留等待期专用守卫提醒（已落盘 pending）先做有界原编号核对/续传/让位/释放，
    // 但绝不独占或短路整条 reconcile 链：无论确认送达、放弃释放、退避中还是主控 running，都继续正常状态机与唤醒排期。
    if (isRequirementWakeMessageId(goal.requirementWake?.pending?.messageId)) {
      try {
        await this.resumeDedicatedRequirementWake(agentId, rt, goal, snap);
      } catch (error) {
        this.fail("需求守卫待发核对", error);
      }
      goal = this.runtimes.get(agentId)?.lastDoc ?? goal;
      now = this.clock.now();
    }

    // T6：持久化待发/确认时间戳若落在未来（系统时钟回拨），收敛到当前时刻并落盘，避免每次唤醒继续后推。
    const rawIntent = goal.continuationIntent;
    if (rawIntent && (rawIntent.at > now || (rawIntent.lastAttemptAt !== undefined && rawIntent.lastAttemptAt > now) || (rawIntent.sentAt !== undefined && rawIntent.sentAt > now))) {
      goal = (await this.patchGoal(agentId, (fresh, at) => {
        const cur = fresh.continuationIntent;
        if (!cur || (cur.at <= at && (cur.lastAttemptAt === undefined || cur.lastAttemptAt <= at) && (cur.sentAt === undefined || cur.sentAt <= at))) return null;
        return stripUndefinedDeep({
          ...fresh, updatedAt: at,
          continuationIntent: {
            ...cur, at: Math.min(cur.at, at),
            ...(cur.lastAttemptAt !== undefined ? { lastAttemptAt: Math.min(cur.lastAttemptAt, at) } : {}),
            ...(cur.sentAt !== undefined ? { sentAt: Math.min(cur.sentAt, at) } : {}),
          },
        });
      })) ?? goal;
      now = this.clock.now();
    }

    // 补判不在场期间结束的回合（实时 turn.before/after 钩子本身已权威落盘，不重复回查）。
    if (trigger.kind === "wake") {
      goal = await this.reconcileMissedTurn(agentId, goal, snap);
      rt.lastDoc = goal;
    }
    const rawGoal = snap.metadata?.[GOAL_METADATA_KEY];
    if (rawGoal && typeof rawGoal === "object" && Object.prototype.hasOwnProperty.call(rawGoal, "loop")) {
      goal = (await this.patchGoal(agentId, (fresh, at) => stripUndefinedDeep({ ...fresh, updatedAt: at }))) ?? goal;
    }

    const provider = snap.provider;
    const guardStatus = this.guardStatusOf(provider, agentId);
    rt.lastGuardBusy = guardStatus !== "idle";
    if (guardStatus !== "idle") {
      const terminal = goal.obstruction !== undefined && STOPPED_REASONS.has(goal.obstruction.reason);
      if (guardStatus === "quota_wait" && goal.paused !== true && !terminal
        && (goal.retryPlan === undefined || goal.retryPlan.mode === "transient" || goal.obstruction?.reason !== "quota_wait")) {
        goal = await this.applyFailurePlan(
          agentId, goal, provider, now, { kind: "quota", reason: "quota_wait" }, goal.lastTurn?.message,
          fresh => fresh.paused !== true && !(fresh.obstruction && STOPPED_REASONS.has(fresh.obstruction.reason))
            && (fresh.retryPlan === undefined || fresh.retryPlan.mode === "transient" || fresh.obstruction?.reason !== "quota_wait"),
          {}, true,
        );
      }
      this.resetRuntimeFacts(rt);
      return;
    }

    // 1.5) 真实切换事实：账号切号持久编号 / Provider / 模型变化。
    const providerChanged = goal.lastActiveProvider !== null && provider !== goal.lastActiveProvider;
    const modelChanged = typeof goal.lastActiveModel === "string" && goal.lastActiveModel.length > 0 && (snap.model ?? null) !== goal.lastActiveModel;
    const accountLastSwitch = this.guardLastSwitchOf(provider, agentId);
    const accountFirstSight = accountLastSwitch !== null && goal.lastSwitchId === undefined;
    const accountChanged = accountLastSwitch !== null && goal.lastSwitchId !== undefined && goal.lastSwitchId !== accountLastSwitch.id;
    const lastFactAt = Math.max(goal.lastTurn?.at ?? Number.NEGATIVE_INFINITY, goal.obstruction?.since ?? Number.NEGATIVE_INFINITY);
    const firstSightIsNewSwitch = accountFirstSight && Number.isFinite(lastFactAt) && accountLastSwitch.at >= lastFactAt;
    const accountBaselineOnly = accountFirstSight && !firstSightIsNewSwitch;
    let switchApplied = false;
    if (accountBaselineOnly && !providerChanged && !modelChanged) {
      const baselineId = accountLastSwitch.id;
      goal = (await this.patchGoal(agentId, fresh => fresh.lastSwitchId === baselineId ? null : stripUndefinedDeep({ ...fresh, lastSwitchId: baselineId }))) ?? goal;
    } else if (accountChanged || firstSightIsNewSwitch || accountBaselineOnly || providerChanged || modelChanged) {
      const kind = accountChanged || firstSightIsNewSwitch ? "guard" : providerChanged && modelChanged ? "provider-model" : providerChanged ? "provider" : "model";
      goal = (await this.applySwitchFact(agentId, kind, snap, accountLastSwitch?.id)) ?? goal;
      switchApplied = true;
      rt.closedSince = null;
      rt.localClearSince = null;
    }
    if (!switchApplied && goal.lastTurn?.interruptedBySwitch === true && goal.switchRelay === undefined && goal.continuationIntent === undefined) {
      goal = (await this.patchGoal(agentId, (fresh, at) => {
        if (!fresh.lastTurn?.interruptedBySwitch || fresh.switchRelay !== undefined || fresh.continuationIntent !== undefined) return null;
        const { interruptedBySwitch: _, ...lastTurn } = fresh.lastTurn;
        return stripUndefinedDeep({ ...fresh, updatedAt: at, lastTurn });
      })) ?? goal;
    }

    // 2) 回落事实：切号未确认时将暂缓的失败/中止落盘；可重试旧阻碍无计划且无待发意图时补排计划。
    if (goal.paused !== true && !goal.obstruction && goal.resumeRequestedAt === undefined
      && goal.lastTurn?.interruptedBySwitch !== true && goal.lastTurn?.interruptedByReplacement !== true) {
      const liveRunning = snap.status === "running" || snap.nextTurnPending === true;
      if (goal.lastTurn?.outcome === "failed") {
        const expected = goal.lastTurn;
        goal = await this.applyFailurePlan(
          agentId, goal, provider, now, classifyGoalFailure(expected.message, expected.code, "idle"), expected.message,
          fresh => fresh.paused !== true && !fresh.obstruction && !fresh.retryPlan && fresh.resumeRequestedAt === undefined
            && fresh.lastTurn?.outcome === "failed" && fresh.lastTurn.turnId === expected.turnId && fresh.lastTurn.at === expected.at,
        );
      } else if (goal.lastTurn?.outcome === "canceled" && !liveRunning) {
        const updated = await this.writeObstruction(agentId, { reason: "user_stopped", since: goal.lastTurn.at }, goal);
        if (updated) goal = updated;
      }
    }
    if ((snap.status === "running" || snap.status === "initializing") && goal.paused !== true && (snap.waitingOn ?? 0) > (snap.localWaitingOn ?? 0)) {
      goal = await this.recordRemoteHosts(agentId, goal);
    }
    if (goal.paused !== true && goal.retryPlan === undefined && goal.continuationIntent === undefined
      && goal.obstruction && RETRYABLE_REASONS.has(goal.obstruction.reason) && goal.resumeRequestedAt === undefined) {
      const expectedReason = goal.obstruction.reason;
      const failure: GoalFailureClassification = expectedReason === "quota_wait" ? { kind: "quota", reason: "quota_wait" } : { kind: "transient", reason: expectedReason };
      goal = await this.applyFailurePlan(
        agentId, goal, provider, now, failure, goal.lastTurn?.message,
        fresh => fresh.paused !== true && !fresh.retryPlan && !fresh.continuationIntent && fresh.resumeRequestedAt === undefined && fresh.obstruction?.reason === expectedReason,
      );
    }

    // 3) 等待事实复核（本机子会话与远端主机等待；只记录事实起点 localClearSince / remoteProbe）。
    const settledHost = snap.status === "idle" || snap.status === "closed";
    const errorWithWaitingDoc = snap.status === "error" && (goal.remoteWait !== undefined || goal.waitingLocal === true);
    if ((settledHost || errorWithWaitingDoc) && goal.paused !== true) {
      const waitingOn = snap.waitingOn ?? 0;
      const localWaitingOn = snap.localWaitingOn ?? 0;
      const backgroundActive = (snap.backgroundWork?.count ?? 0) > 0;
      if (waitingOn > 0) {
        rt.localClearSince = null; rt.closedSince = null; rt.remoteProbe = null;
        if (waitingOn > localWaitingOn) goal = await this.recordRemoteHosts(agentId, goal);
        else if (goal.remoteWait !== undefined || goal.waitingLocal === true) {
          goal = (await this.patchGoal(agentId, (fresh, at) => (
            fresh.remoteWait === undefined && fresh.waitingLocal !== true ? null : stripUndefinedDeep({ ...fresh, updatedAt: at, remoteWait: undefined, waitingLocal: undefined })
          ))) ?? goal;
        }
      } else if (!backgroundActive) {
        const localPre = await hasLocalChildren(this.api(), agentId);
        if (goal.remoteWait && (goal.remoteWait.hosts.length > 0 || goal.remoteWait.unconfirmed === true)) {
          const evaluated = await evaluateRemoteWait(this.api(), this.probeCache, agentId, goal.remoteWait, now);
          const observedChange = !sameJson(goal.remoteWait, evaluated.rw);
          if (!evaluated.resolved) {
            if (observedChange) {
              goal = (await this.patchGoal(agentId, (fresh, at) => sameJson(fresh.remoteWait, evaluated.rw) ? null : stripUndefinedDeep({ ...fresh, updatedAt: at, remoteWait: evaluated.rw }))) ?? goal;
            }
            rt.localClearSince = null; rt.closedSince = null;
            const nextLevel = (observedChange || evaluated.rw.stableUntil !== undefined || rt.remoteProbe === null) ? 0 : Math.min(rt.remoteProbe.level + 1, GOAL_WAIT_POLL_BACKOFF_MS.length - 1);
            rt.remoteProbe = { level: nextLevel, lastAt: now };
            // R126 r2 建议-2：早退未经过发布，清掉旧投影续写时刻，避免 nextWakeAt 夹到 now 后无效退避重跑。
            rt.requirementProjectionRefreshAt = null;
            return;
          }
          goal = (await this.patchGoal(agentId, (fresh, at) => (
            fresh.remoteWait === undefined ? null : stripUndefinedDeep({ ...fresh, updatedAt: at, remoteWait: undefined, ...(localPre ? { waitingLocal: true } : { waitingLocal: undefined }) })
          ))) ?? goal;
          rt.remoteProbe = null;
          if (!localPre) rt.localClearSince = null;
        } else if (localPre) {
          rt.localClearSince = null; rt.closedSince = null;
          if (goal.waitingLocal !== true) {
            goal = (await this.patchGoal(agentId, (fresh, at) => fresh.waitingLocal === true ? null : stripUndefinedDeep({ ...fresh, updatedAt: at, waitingLocal: true }))) ?? goal;
          }
          rt.remoteProbe = { level: rt.remoteProbe === null ? 0 : Math.min(rt.remoteProbe.level + 1, GOAL_WAIT_POLL_BACKOFF_MS.length - 1), lastAt: now };
        } else if (goal.waitingLocal === true) {
          rt.remoteProbe = null;
          if (rt.localClearSince === null) { rt.localClearSince = now; rt.requirementProjectionRefreshAt = null; return; }
          if (now - Math.min(rt.localClearSince, now) < GOAL_LOCAL_RELEASE_STABLE_MS) { rt.requirementProjectionRefreshAt = null; return; }
          rt.localClearSince = null;
          goal = (await this.patchGoal(agentId, (fresh, at) => fresh.waitingLocal === true ? stripUndefinedDeep({ ...fresh, updatedAt: at, waitingLocal: undefined }) : null)) ?? goal;
        } else {
          rt.localClearSince = null; rt.remoteProbe = null;
        }
      }
    }

    live = this.liveOf(snap, agentId);
    rt.lastLive = live;
    const waitingNow = hasWaitingWork(goal, live);
    let guardDecision: RequirementWakeDecision | null = null;
    let guardEvaluation: RequirementWakeEvaluation | null = null;
    try {
      guardEvaluation = await this.evaluateRequirementGuard(agentId, rt, goal, snap, rt.guardOpportunity);
      guardDecision = guardEvaluation?.decision ?? null;
    } catch (error) {
      this.fail("需求守卫判定", error);
      // R126 r2 必修-3：即使判定过程出现未预期异常（如恶意 metadata），活跃目标也必须 fail-closed 发布 null 覆盖旧 true。
      guardEvaluation = { decision: null, projection: { ...REQUIREMENT_WAKE_FAIL_CLOSED_PROJECTION } };
      rt.requirementProjectionRefreshAt = null;
    }
    // r3-2/r4 + R117 S02：命中真实旧指纹（空着 v0.5.9 v1→v2 或 v0.6.3 含失联旧 v3→v4）→ 同一组事实，按细粒度命中分别静默原位迁移 reminded / pending / abandoned；
    // 若本轮判定为可提醒（真实新回合），迁移保留的是提醒前计数（nextRemindedCount - 1），投递确认时再 +1。
    const legacyReminded = guardDecision?.legacyRemindedFingerprintMatched === true;
    const legacyPending = guardDecision?.legacyPendingFingerprintMatched === true;
    const legacyAbandoned = guardDecision?.legacyAbandonedFingerprintMatched === true;
    if (guardDecision?.fingerprint && (legacyReminded || legacyPending || legacyAbandoned)
      && (guardDecision.action === "remind"
        || (guardDecision.action === "silent" && (guardDecision.reason === "dedup_same_facts" || guardDecision.reason === "already_pending" || guardDecision.reason === "abandoned_same_facts")))) {
      const wake = goal.requirementWake;
      const needsMigration = (legacyReminded && wake?.remindedFingerprint !== guardDecision.fingerprint)
        || (legacyPending && wake?.pending?.fingerprint !== guardDecision.fingerprint)
        || (legacyAbandoned && wake?.abandonedFingerprint !== guardDecision.fingerprint);
      if (needsMigration) {
        const preservedCount = guardDecision.action === "remind" ? Math.max(1, guardDecision.nextRemindedCount - 1) : guardDecision.nextRemindedCount;
        try {
          await this.migrateRequirementWakeFingerprint(agentId, guardDecision.fingerprint, preservedCount, {
            reminded: legacyReminded,
            pending: legacyPending,
            abandoned: legacyAbandoned,
          });
          goal = this.runtimes.get(agentId)?.lastDoc ?? goal;
        } catch (error) {
          this.fail("需求守卫旧指纹迁移", error);
        }
      }
    }
    if (guardDecision?.action === "silent" && guardDecision.reason === "no_empty" && guardDecision.nextRememberedFingerprint === null
      && (goal.requirementWake?.remindedFingerprint !== undefined || goal.requirementWake?.abandonedFingerprint !== undefined)) {
      try {
        await this.clearRequirementWakeRemembered(agentId);
        goal = this.runtimes.get(agentId)?.lastDoc ?? goal;
      } catch (error) {
        this.fail("需求守卫旧指纹清理", error);
      }
    }
    try {
    if (waitingNow) {
      rt.closedSince = null;
      if (snap.status === "running" || snap.status === "initializing" || snap.nextTurnPending === true) {
        rt.remoteProbe = null;
        rt.localClearSince = null;
      }
      // 等待其他子会话时普通续跑仍被本分支阻止；仅对确有空着需求发一条一次性事实提醒，不改续跑/等待事实。
      if (guardDecision?.action === "remind") {
        try { await this.createDedicatedRequirementWake(agentId, rt, goal, guardDecision); } catch (error) { this.fail("需求守卫专用提醒", error); }
      }
      return;
    }
    rt.localClearSince = null;
    rt.remoteProbe = null;

    // 待发记录未受理（有编号）且非本进程在途 → 唯一待发协议处理。
    if (goal.continuationIntent?.sentAt === undefined && goal.continuationIntent?.messageId
      && rt.sending?.messageId !== goal.continuationIntent.messageId) {
      await this.deliverPending(agentId, goal.continuationIntent.messageId);
      return;
    }

    let decision: GoalDecision = decide({ doc: goal, live }, now, this.windowMs, this.cadence);
    // 4) 事实派生受阻/过频落盘（已移除无生产者的 relay_missed 死分支）。
    if (!goal.obstruction && decision.state === "blocked" && (decision.reason === "send_failed" || decision.reason === "turn_failed")) {
      const reason = decision.reason;
      goal = await this.applyFailurePlan(
        agentId, goal, provider, now, { kind: "transient", reason }, reason === "turn_failed" ? goal.lastTurn?.message : undefined,
        fresh => fresh.paused !== true && !fresh.obstruction && !fresh.retryPlan,
        { continuationIntent: undefined, awaitingAutoTurn: undefined, autoTurn: undefined, resumeRequestedAt: undefined, switchRelay: undefined },
      );
      decision = decide({ doc: goal, live }, now, this.windowMs, this.cadence);
    }
    if (!goal.obstruction && decision.state === "stopped" && decision.reason === "too_frequent") {
      goal = (await this.patchGoal(agentId, (fresh, at) => fresh.paused === true || fresh.obstruction ? null : stripUndefinedDeep({ ...fresh, updatedAt: at, obstruction: { reason: "too_frequent", since: at }, retryPlan: undefined, failureStreak: undefined }))) ?? goal;
      decision = decide({ doc: goal, live }, now, this.windowMs, this.cadence);
    }
    if (goal.switchRelay !== undefined && ["blocked", "stopped", "conversing", "paused", "hidden"].includes(decision.state)) {
      goal = (await this.patchGoal(agentId, (fresh, at) => fresh.switchRelay ? stripUndefinedDeep({ ...fresh, updatedAt: at, switchRelay: undefined }) : null)) ?? goal;
    }

    if (decision.state !== "resuming" || decision.action !== "continue") {
      rt.closedSince = null;
      // R112：目标可能因其他活跃待确认卡/权限停在 waiting_user，普通续跑不会发出；
      // 但本会话仍有待确认失联需求（例如绑定卡已撤回而别卡仍亮）时不能丢失守卫提醒，改走一次性专用提醒。
      if (guardDecision?.action === "remind" && decision.state === "waiting_user") {
        try { await this.createDedicatedRequirementWake(agentId, rt, goal, guardDecision); } catch (error) { this.fail("需求守卫专用提醒", error); }
      }
      return;
    }

    // closed 稳定等待：只记起点 closedSince，满 10 秒才续跑，期间新事件不顺延。
    if (snap.status === "closed") {
      if (rt.closedSince === null) { rt.closedSince = now; return; }
      if (now - Math.min(rt.closedSince, now) < GOAL_CLOSED_STABLE_MS) return;
      rt.closedSince = null;
    } else {
      rt.closedSince = null;
    }

    // open.before 短延迟窗：未满延迟不提前发送；满窗消费并走 relay。
    let isOpenRelay = false;
    if (rt.openSince !== null) {
      if (now - Math.min(rt.openSince, now) < this.delayMs) return;
      isOpenRelay = true;
      rt.openSince = null;
    }
    await this.sendContinuation(agentId, goal, isOpenRelay, guardDecision);
    } finally {
      // R126 r2：提醒动作处理完后按唯一准入发布/续写/fail-closed 覆盖/清理投影；失败清掉过期刷新时刻并只记脱敏日志。
      try {
        // R134 SW-H1：传入本次 reconcile 已取得的权威快照 metadata/status，语义未变时零事务零写。
        await this.publishRequirementWakeProjection(agentId, guardEvaluation, snap.metadata ?? null, snap.status, snap.nextTurnPending === true);
      } catch (error) {
        const rtNow = this.runtimes.get(agentId);
        if (rtNow) rtNow.requirementProjectionRefreshAt = null;
        this.fail("需求唤醒投影发布", error);
      }
    }
  }

  // ---- 授权、唯一待发协议与统一受理确认 ----

  private async sendContinuation(agentId: string, goal: GoalDoc, isOpenRelay: boolean, guardDecision?: RequirementWakeDecision | null): Promise<void> {
    const isSwitchGrant = goal.switchRelay !== undefined;
    const isRelay = isSwitchGrant || isOpenRelay;
    let openRequirements: string | undefined;
    if (!isRelay && (this.options.getOpenRequirements || this.options.getRequirementSnapshot)) {
      try { openRequirements = formatOpenRequirementsIndex(await this.readOpenRequirements(agentId)); } catch (error) { this.fail("未闭需求索引读取", error); }
    }
    const lastTurn = goal.lastTurn;
    const turnId = lastTurn?.turnId ?? null;
    const now = this.clock.now();
    const isPlanGrant = !isRelay && goal.retryPlan !== undefined && goal.retryPlan.at <= now && goal.resumeRequestedAt === undefined;
    const key = isSwitchGrant && goal.switchRelay
      ? `switch:${goal.switchRelay.id}:${turnKeyOf(lastTurn)}`
      : isPlanGrant && goal.retryPlan
        ? `plan:${goal.retryPlan.id}:${turnKeyOf(lastTurn)}`
        : turnKeyOf(lastTurn);
    const baseText = isRelay ? buildGoalRelayMessage(goal) : buildGoalContinuationMessage(goal, goal.continuationCount + 1, openRequirements);
    // R88：普通续跑本就要发时，守卫提醒只作为同一正文附加段，不另发消息；等待期专用分支见 createDedicatedRequirementWake。
    let guardFingerprint = !isRelay && guardDecision?.action === "remind" && guardDecision.text && guardDecision.fingerprint ? guardDecision.fingerprint : undefined;
    let guardText = guardFingerprint ? guardDecision!.text! : undefined;
    // R126 r2：附加段组成来自 decision 的结构化字段，绝不扫描正文猜词。
    const guardHasEmpty = guardFingerprint !== undefined && guardDecision?.textHasEmptySegment === true;
    const guardHasWaiting = guardFingerprint !== undefined && guardDecision?.textHasWaitingSegment === true;
    const guardWaitingOnly = guardHasWaiting && typeof guardDecision?.waitingOnlyText === "string" && guardDecision.waitingOnlyText.length > 0
      ? guardDecision.waitingOnlyText
      : undefined;
    // R125 r2：GoalEngine 单一协调——若本回合 ask 粗筛命中，则作为附加段并入这条唯一续跑消息，不另发独立消息。
    const rtForOffer = this.runtimes.get(agentId);
    const askOffer = rtForOffer?.askOffer ?? null;
    const action: "goal-relay" | "goal-continue" = isRelay ? "goal-relay" : "goal-continue";
    const continuationRef = `r${goal.revision}-c${goal.continuationCount + 1}`;
    const ref = isRelay
      ? String(goal.revision)
      : turnId ? `${continuationRef}-${createHash("sha256").update(turnId).digest("hex").slice(0, 8)}` : continuationRef;

    const freshSnap = (await this.api().agents.ref(agentId).refresh())?.agent;
    if (!freshSnap || this.isArchivedSnapshot(freshSnap)) return;
    const freshDoc = parseGoalDoc(freshSnap.metadata, agentId);
    if (!goalVisible(freshDoc)) return;
    const freshLive = this.liveOf(freshSnap, agentId);
    if (hasWaitingWork(freshDoc, freshLive)) return;
    const pre = decide({ doc: freshDoc, live: freshLive }, this.clock.now(), this.windowMs, this.cadence);
    if (pre.state !== "resuming" || pre.action !== "continue") return;
    // R126 r2：普通续跑本体完全不接租约；仅当结构化附加段 hasEmptySegment===true 且有效租约时直接切换载荷：
    // 纯空着只发结构化 baseText 不附 pending；混合发 baseText + 独立 waitingOnlyText 并保留原结构化 pending（用于计数/重试）。
    let attachGuardPending = guardFingerprint !== undefined && guardText !== undefined;
    let dispatchText = attachGuardPending ? `${baseText}\n\n${guardText}` : baseText;
    if (guardFingerprint && guardText && guardHasEmpty) {
      const leaseNow = readRequirementWakeLease(freshSnap.metadata, agentId, this.clock.now());
      if (leaseNow.active) {
        const selection = resolveRequirementWakeLeasePayload({
          text: guardText,
          baseText,
          hasEmptySegment: true,
          hasWaitingSegment: guardHasWaiting,
          ...(guardWaitingOnly !== undefined ? { waitingOnlyText: guardWaitingOnly } : {}),
        }, true);
        if (selection.action === "send") {
          dispatchText = selection.text;
          attachGuardPending = !selection.detachPending;
        }
        if (selection.action === "send" && selection.suppressedEmpty) {
        const rtNow = this.runtimes.get(agentId);
        if (rtNow) rtNow.requirementWakeLeaseUntil = leaseNow.lease.leaseUntil;
        }
      }
    }
    // R125 r2：守卫租约切换后的最终唯一续跑正文再附加 ask 自检段；两者共用本次 continuationIntent/messageId。
    if (askOffer) dispatchText = `${dispatchText}\n\n${askOffer.text}`;

    let authorized = false;
    let outboundMessageId: string | undefined;
    let preAuth: PreAuthSnapshot | null = null;
    await this.options.tx.run(agentId, async tx => {
      const txSnap = (await tx.refresh())?.agent;
      const fresh = parseGoalDoc(txSnap?.metadata, agentId);
      if (!fresh || !goalVisible(fresh) || hasWaitingWork(fresh, freshLive)) return;
      const resumeOverride = fresh.resumeRequestedAt !== undefined;
      const switchOverride = fresh.switchRelay !== undefined;
      const planOverride = !switchOverride && !resumeOverride && fresh.retryPlan !== undefined && fresh.retryPlan.at <= now;
      if (fresh.paused === true || (fresh.obstruction !== undefined && !planOverride)) return;
    if (!(await hostReadyForDelivery(this.api(), agentId, fresh, s => this.liveOf(s, agentId), s => this.isArchivedSnapshot(s))).ok) return;
      const authKey = switchOverride && fresh.switchRelay
        ? `switch:${fresh.switchRelay.id}:${turnKeyOf(fresh.lastTurn)}`
        : planOverride && fresh.retryPlan
          ? `plan:${fresh.retryPlan.id}:${turnKeyOf(fresh.lastTurn)}`
          : key;
      if (!resumeOverride && !switchOverride) {
        if (fresh.continuationIntent !== undefined) return;
        if ((fresh.continuedTurnIds ?? []).includes(authKey) || (!planOverride && fresh.lastContinuedTurnId !== null && fresh.lastContinuedTurnId === turnId && turnId !== null)) return;
        if (isTooFrequent(fresh, now, this.cadence)) return;
      }
      const messageId = `${GOAL_MESSAGE_PREFIX}${action}:${agentId}:${ref}:${this.nonce()}`;
      // R125 r2：ask 自检随普通续跑/R112 附加段同一载体 messageId 落 pending；载体确认受理后统一记送达。
      let askNext: AskGuardState | null = null;
      if (askOffer) {
        const askState = readAskGuardState(txSnap?.metadata);
        if (!this.askOfferClaimable(askState, askOffer) || !this.askOfferCardsClear(txSnap?.metadata, agentId, askOffer, this.clock.now())) return;
        askNext = claimAskGuardPending(askState, {
          dedupeKey: askOffer.dedupeKey, messageId, text: askOffer.text, at: this.clock.now(), attempts: 0,
          deadline: this.clock.now() + GOAL_REQUIREMENT_WAKE_CONFIRM_WINDOW_MS, mode: "merged",
        });
      }
      const intent: GoalContinuationIntent = { key: authKey, turnId, at: now, messageId, text: dispatchText, action, attempts: 0, lastAttemptAt: now };
      const hadAuthKey = (fresh.continuedTurnIds ?? []).includes(authKey);
      const continued = [...(fresh.continuedTurnIds ?? [])];
      if (!hadAuthKey) continued.push(authKey);
      preAuth = {
        messageId,
        lastContinuedTurnId: fresh.lastContinuedTurnId,
        hadAuthKey,
        retryPlan: planOverride ? fresh.retryPlan : undefined,
        obstruction: planOverride ? fresh.obstruction : undefined,
      };
      const next: GoalDoc = stripUndefinedDeep({
        ...fresh,
        updatedAt: this.clock.now(),
        lastContinuedTurnId: turnId,
        continuedTurnIds: continued.slice(-64),
        continuationIntent: intent,
        obstruction: planOverride ? undefined : fresh.obstruction,
        retryPlan: undefined,
        recentContinuations: appendRecentContinuation(fresh.recentContinuations, now),
        resumeRequestedAt: undefined,
        autoTurn: undefined,
        awaitingAutoTurn: undefined,
        switchRelay: undefined,
        ...(attachGuardPending && guardFingerprint && guardText && messageId
          ? {
            requirementWake: {
              ...(fresh.requirementWake ?? {}),
              pending: {
                fingerprint: guardFingerprint, messageId, text: guardText, at: now, attempts: 0, turnId,
                hasEmptySegment: guardHasEmpty,
                hasWaitingSegment: guardHasWaiting,
                baseText,
                ...(guardHasWaiting && guardWaitingOnly !== undefined ? { waitingOnlyText: guardWaitingOnly } : {}),
              },
            },
          }
          : {}),
      });
      await tx.write({ [GOAL_METADATA_KEY]: next, ...(askNext ? { [ASK_WITHOUT_CARD_GUARD_STATE_KEY]: askNext } : {}) });
      this.syncDoc(agentId, next);
      if (askNext && rtForOffer) { rtForOffer.askOffer = null; rtForOffer.askPendingTracked = true; }
      outboundMessageId = messageId;
      authorized = true;
    });
    if (!authorized || !outboundMessageId) return;
    const rt = this.runtimes.get(agentId);
    if (rt) rt.preAuth = preAuth;
    await this.deliverPending(agentId, outboundMessageId);
  }

  private async commitAcceptedContinuation(agentId: string, messageId: string, sentAt: number, freshSnap: GoalAgentSnapshot): Promise<boolean> {
    let committed = false;
    await this.options.tx.run(agentId, async tx => {
      const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!fresh || !goalVisible(fresh) || fresh.paused === true || fresh.obstruction !== undefined) return;
      if (fresh.continuationIntent?.messageId !== messageId || fresh.continuationIntent.sentAt !== undefined) return;
      const committedIntent: GoalContinuationIntent = { key: fresh.continuationIntent.key, turnId: fresh.continuationIntent.turnId, at: fresh.continuationIntent.at, messageId, sentAt };
      const wake = fresh.requirementWake;
      const attached = wake?.pending?.messageId === messageId
        ? this.requirementWakeDeliveredState(
          wake,
          wake.pending.fingerprint,
          wake.pending.turnId !== undefined ? wake.pending.turnId : (fresh.lastTurn?.turnId ?? null),
          this.clock.now(),
        )
        : wake;
      const next: GoalDoc = stripUndefinedDeep({
        ...fresh,
        updatedAt: this.clock.now(),
        continuationCount: fresh.continuationCount + 1,
        continuationIntent: committedIntent,
        requirementWake: attached,
        awaitingAutoTurn: fresh.autoTurn !== undefined ? fresh.awaitingAutoTurn : true,
        autoTurn: fresh.autoTurn,
        nativeGoalProvider: null,
        lastActiveProvider: freshSnap.provider,
        lastActiveModel: freshSnap.model,
      });
      await tx.write({ [GOAL_METADATA_KEY]: next });
      this.syncDoc(agentId, next);
      committed = true;
    });
    return committed;
  }

  /** 唯一确认后处理：刷新快照并原子提交受理（清待发正文、计一次、后续由 reschedule 排确认窗）。 */
  private async confirmAccepted(agentId: string, identity: string): Promise<boolean> {
    const freshSnap = (await this.api().agents.ref(agentId).refresh())?.agent;
    if (!freshSnap) return false;
    const committed = await this.commitAcceptedContinuation(agentId, identity, this.clock.now(), freshSnap);
    if (committed) {
      // R125 r2：自检段随普通目标续跑（含已附 R112 段）被宿主受理并提交后，ask pending → reminded。
      await this.completeAskCarrier(agentId, identity);
      const rt = this.runtimes.get(agentId);
      if (rt) { rt.preAuth = null; rt.lastLive = this.liveOf(freshSnap, agentId); }
    }
    return committed;
  }

  private async confirmFromTimeline(agentId: string, identity: string): Promise<void> {
    if (await lookupContinuationOutcome(this.api(), agentId, identity) === "delivered") {
      await this.confirmAccepted(agentId, identity);
    }
  }

  private async bumpIntentAttempt(agentId: string, identity: string, requireLookupOnly = false): Promise<GoalDoc | null> {
    return await this.patchGoal(agentId, (fresh, at) => {
      const cur = fresh.continuationIntent;
      if (!cur || cur.sentAt !== undefined || cur.messageId !== identity) return null;
      if (requireLookupOnly && cur.lookupOnly !== true) return null;
      return stripUndefinedDeep({ ...fresh, updatedAt: at, continuationIntent: { ...cur, attempts: (cur.attempts ?? 0) + 1, lastAttemptAt: at } });
    });
  }

  private async deliverPending(agentId: string, expectedMessageId?: string): Promise<void> {
    const snap = (await this.api().agents.ref(agentId).refresh())?.agent;
    if (!snap || this.isArchivedSnapshot(snap)) return;
    let goal = parseGoalDoc(snap.metadata, agentId);
    if (!goal || !goalVisible(goal)) return;
    const intent = goal.continuationIntent;
    if (!intent || intent.sentAt !== undefined || !intent.messageId) return;
    const identity = intent.messageId;
    if (expectedMessageId !== undefined && identity !== expectedMessageId) return;
    if (this.runtimes.get(agentId)?.sending) return;
    const decision = decide({ doc: goal, live: this.liveOf(snap, agentId) }, this.clock.now(), this.windowMs, this.cadence);
    if (decision.state === "blocked" && decision.reason === "delivery_unknown") {
      if (!goal.obstruction) {
        await this.patchGoal(agentId, (fresh, at) => fresh.paused === true || fresh.obstruction ? null : stripUndefinedDeep({ ...fresh, updatedAt: at, obstruction: { reason: "delivery_unknown", since: at } }));
      }
      return;
    }
    if (decision.state !== "verifying" || decision.action !== "continue") return;
    const parsed = parseContinuationIdentity(identity, agentId);
    if (!parsed || typeof intent.text !== "string" || intent.text.length === 0 || intent.action === undefined || intent.lookupOnly === true) {
      if (intent.lookupOnly === true) await this.bumpIntentAttempt(agentId, identity, true);
      await this.confirmFromTimeline(agentId, identity);
      return;
    }

    const attemptBox: { doc?: GoalDoc; carriesEmptySegment: boolean | undefined } = { carriesEmptySegment: false };
    await this.options.tx.run(agentId, async tx => {
      const rawAgent = (await tx.refresh())?.agent;
      const fresh = parseGoalDoc(rawAgent?.metadata, agentId);
      const current = fresh?.continuationIntent;
      if (!fresh || !current || current.sentAt !== undefined || current.messageId !== identity || typeof current.text !== "string") return;
      if (!(await hostReadyForDelivery(this.api(), agentId, fresh, s => this.liveOf(s, agentId), s => this.isArchivedSnapshot(s))).ok) return;
      const at = this.clock.now();
      // R126 r2/r3：普通续跑待发记录若附带结构化守卫段（baseText 存在），按当前快照租约 + 结构化 resolver 选择载荷：
      // 纯空着附加在有效租约下只发 baseText 并移除 pending（不冒领计数）；混合发 baseText + 独立 waitingOnlyText；
      // waiting-only 永不猜词、永不误剥。普通续跑本体永远有可发送的结构化 baseText。
      let nextText = current.text;
      let nextWake = fresh.requirementWake;
      let wakeChanged = false;
      const attached = fresh.requirementWake?.pending?.messageId === identity ? fresh.requirementWake.pending : undefined;
      if (attached && typeof attached.baseText === "string" && attached.baseText.length > 0) {
        const leaseNow = readRequirementWakeLease(rawAgent?.metadata, agentId, at);
        const selection = resolveRequirementWakeLeasePayload(attached, leaseNow.active);
        if (selection.action === "send") {
          // R125 r5/r6：与专用 pending 同源使用唯一 restoreMergedAskText，从 ask guard state 恢复同载体 merged ask，禁止只发重算后的守卫/续跑段。
          nextText = this.restoreMergedAskText(rawAgent?.metadata, identity, selection.text).text;
          attemptBox.carriesEmptySegment = selection.suppressedEmpty ? false : attached.hasEmptySegment === true;
          if (leaseNow.active && attached.hasEmptySegment === true && selection.suppressedEmpty) {
            const rtNow = this.runtimes.get(agentId);
            if (rtNow) rtNow.requirementWakeLeaseUntil = leaseNow.lease.leaseUntil;
          }
          if (selection.detachPending) {
            wakeChanged = true;
            const { pending: _pending, ...rest } = fresh.requirementWake ?? {};
            nextWake = Object.keys(rest).length > 0 ? rest as GoalRequirementWake : undefined;
          }
        }
      } else if (attached && attached.hasEmptySegment === undefined) {
        // R126 r3：旧格式普通续跑附加 pending（缺 hasEmptySegment/baseText）。绝不从旧 continuationIntent.text 拆段。
        const leaseNow = readRequirementWakeLease(rawAgent?.metadata, agentId, at);
        if (leaseNow.active) {
          // 有效租约：基于当前最新 goal 文档重新构造干净的结构化续跑载荷（纯 baseText，有 waiting 才拼独立 waitingOnlyText）。
          let openRequirements: string | undefined;
          if (current.action === "goal-continue" && (this.options.getOpenRequirements || this.options.getRequirementSnapshot)) {
            try { openRequirements = formatOpenRequirementsIndex(await this.readOpenRequirements(agentId)); } catch (error) { this.fail("未闭需求索引读取", error); }
          }
          const baseText = current.action === "goal-relay" ? buildGoalRelayMessage(fresh) : buildGoalContinuationMessage(fresh, fresh.continuationCount + 1, openRequirements);
          let evaluation: RequirementWakeEvaluation | null = null;
          const rtForLegacy = this.runtimes.get(agentId);
          if (rawAgent && rtForLegacy) {
            try {
              evaluation = await this.evaluateRequirementGuard(agentId, rtForLegacy, fresh, rawAgent as GoalAgentSnapshot, rtForLegacy.guardOpportunity);
            } catch (error) {
              this.fail("旧格式续跑 pending 重判迁移", error);
            }
          }
          const decision = evaluation?.decision ?? null;
          const waitingOnly = decision && decision.waitingWithoutCardIds.length > 0
            && typeof decision.waitingOnlyText === "string" && decision.waitingOnlyText.length > 0
            ? decision.waitingOnlyText
            : undefined;
          if (waitingOnly !== undefined) {
            nextText = `${baseText}\n\n${waitingOnly}`;
            nextWake = {
              ...(fresh.requirementWake ?? {}),
              pending: {
                ...attached,
                text: waitingOnly,
                hasEmptySegment: false,
                hasWaitingSegment: true,
                waitingOnlyText: waitingOnly,
                baseText,
              },
            };
          } else {
            // 重判无 waiting 段（纯空着被抑制/已无空着；重判失败时也只保留安全的普通续跑本体）：移除旧 pending，绝不冒领计数。
            nextText = baseText;
            const { pending: _pending, ...rest } = fresh.requirementWake ?? {};
            nextWake = Object.keys(rest).length > 0 ? rest as GoalRequirementWake : undefined;
          }
          nextText = this.restoreMergedAskText(rawAgent?.metadata, identity, nextText).text;
          wakeChanged = true;
          attemptBox.carriesEmptySegment = false;
        } else {
          // 租约尚无效：保留既有旧 pending 原样发送旧正文的语义，但显式标记为未知（undefined）；若发送瞬间租约出现，最终闸门 fail-closed 拒绝并触发下一轮迁移。
          attemptBox.carriesEmptySegment = undefined;
        }
      } else if (attached && attached.hasEmptySegment === true) {
        // 理论上不存在（结构化附加必带 baseText）：保守按租约是否有效决定是否仍携带空着段，绝不猜正文。
        const leaseNow = readRequirementWakeLease(rawAgent?.metadata, agentId, at);
        attemptBox.carriesEmptySegment = !leaseNow.active;
      }
      const next: GoalDoc = stripUndefinedDeep({
        ...fresh,
        updatedAt: at,
        continuationIntent: { ...current, text: nextText, attempts: (current.attempts ?? 0) + 1, lastAttemptAt: at },
        ...(wakeChanged ? { requirementWake: nextWake } : {}),
      });
      await tx.write({ [GOAL_METADATA_KEY]: next });
      this.syncDoc(agentId, next);
      attemptBox.doc = next;
    });
    const attempted = attemptBox.doc;
    if (!attempted?.continuationIntent?.text || !attempted.continuationIntent.action) {
      await this.bumpIntentAttempt(agentId, identity);
      return;
    }
    const record = attempted.continuationIntent;
    let accepted = false;
    try {
      accepted = await this.sendGoal(
        agentId, record.text as string, record.action as "goal-relay" | "goal-continue", parsed.ref, identity,
        { carriesEmptySegment: attemptBox.carriesEmptySegment },
      );
    } catch (error) {
      const normalized = String((error as { message?: unknown })?.message ?? error).toLowerCase();
      if (/key_conflict|agent_request_key_conflict/.test(normalized)) {
        await this.patchGoal(agentId, (fresh, at) => {
          const cur = fresh.continuationIntent;
          if (!cur || cur.messageId !== identity || cur.sentAt !== undefined) return null;
          return stripUndefinedDeep({ ...fresh, updatedAt: at, continuationIntent: { ...cur, lookupOnly: true } });
        });
        await this.confirmFromTimeline(agentId, identity);
        return;
      }
      if (/outcome_unknown|agent_request_outcome_unknown/.test(normalized)) {
        await this.confirmFromTimeline(agentId, identity);
        return;
      }
      this.fail("续跑发送", error);
      return;
    }
    if (accepted) await this.confirmAccepted(agentId, identity);
  }

  // ---- 补判离线回合（仅认基线后且宿主明确整轮 attentionReason/status） ----

  private async reconcileMissedTurn(agentId: string, goal: GoalDoc, snap: GoalAgentSnapshot): Promise<GoalDoc> {
    if (goal.paused === true || goal.obstruction !== undefined) return goal;
    if (goal.baselineAt === undefined) {
      const initial = await hostTurnBaseline(this.api(), agentId);
      if (!initial.ok) return goal;
      const baselineTurnId = goal.lastTurn ? goal.lastTurn.turnId : initial.turnId;
      const migrated = await this.patchGoal(agentId, (fresh, at) => stripUndefinedDeep({ ...fresh, updatedAt: at, baselineTurnId, baselineAt: at }));
      return migrated ?? goal;
    }
    if (!(snap.status === "idle" || snap.status === "closed" || snap.status === "error")
      || snap.nextTurnPending === true || snap.waitingOn || snap.localWaitingOn || (snap.backgroundWork?.count ?? 0) > 0) return goal;
    if (goal.continuationIntent && goal.continuationIntent.sentAt === undefined) return goal;
    const attention = typeof snap.attentionReason === "string" ? snap.attentionReason.toLowerCase() : "";
    const errored = attention === "error" || snap.status === "error";
    // 派单173 方案 A（用户拍板）：彻底废除“离线窗口盲猜 attentionReason:finished 补判自动续跑”。
    // 宿主 0.22.3 取消不回滚已流出的半截 assistant_message、也不删 completed tool_call，且 running→idle
    // 一律写 finished（review-r57-final.md 10.2 真实 daemon 铁证）；公开接口无法区分离线窗口内“正常完成”
    // 与“手动取消”。故离线 finished 一律保守停未知，绝不合成 completed/recovered、绝不自动续跑、不自增
    // noProgressCount。确定性重启恢复只走已落盘事实：在线已落盘 lastTurn.completed 由 decide 恰好续一次，
    // 在线已落盘 retryPlan 按原 id/at/firstFailureAt 到点续跑（均不依赖本补判）。
    if (!errored) return goal;
    const latest = await hostTurnBaseline(this.api(), agentId);
    if (!latest.ok || latest.turnId === null) return goal;
    if (latest.turnId === goal.baselineTurnId || latest.turnId === goal.lastTurn?.turnId) return goal;
    const rawError: any = (snap as any).lastError ?? (snap as any).error;
    const errorMessage = typeof rawError === "string" ? rawError : typeof rawError?.message === "string" ? rawError.message : "宿主报告回合错误";
    const errorCode = typeof rawError?.code === "string" ? rawError.code : undefined;
    // R89：内部 recovered 直接走无 lane 的实现并执行其 post（此时 lane 已释放），避免自等待/死锁。
    const recoveredPost = await this.processTurnAfter({
      agent: { id: agentId, provider: snap.provider ?? "unknown" },
      turnId: latest.turnId,
      outcome: { kind: "failed", error: { message: errorMessage, ...(errorCode ? { code: errorCode } : {}) } },
      recovered: true,
    });
    if (typeof recoveredPost === "function") await recoveredPost();
    return (await this.readGoal(agentId)) ?? goal;
  }

  /**
   * R125：提问未发卡守卫的一次性提醒。完全复用唯一 sendGoal 通道（activeTurnBehavior:"queue"，
   * 同一 messageId 回执/队列归属核对），不读写目标文档、不改 R112 的 pending/reminded 指纹；
   * 返回是否已确认受理（queued/direct accepted）。去重由守卫自己在调用前持久化。
   */
  async sendAskWithoutCardReminder(agentId: string, text: string, messageId: string): Promise<boolean> {
    if (this.disposed) return false;
    return await this.sendGoal(agentId, text, ASK_WITHOUT_CARD_WAKE_ACTION, messageId, messageId);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    // R125 r2：先取消在途高精度粗筛（短超时/取消竞速立即结算），避免 dispose 等待挂起评估。
    try { await this.askGuard?.dispose(); } catch { /* 守卫取消失败不影响其他模块清理 */ }
    // S-N02：先快照已进入的 lifecycle lane；置位 disposed 后它们会在 tx.write 前/写后 post 入口自行收口。
    const lifecycleLanes = [...this.lifecycleLanes.values()];
    if (this.guardUnobserve !== null) { const stop = this.guardUnobserve; this.guardUnobserve = null; stop(); }
    this.guardTargets.clear();
    const inFlight: Promise<unknown>[] = [];
    for (const rt of this.runtimes.values()) {
      this.releaseTurnObservation(rt);
      rt.cancelMarkers.clear();
      this.clearRuntimeTimer(rt);
      this.clearAskRetryTimer(rt);
      rt.askOffer = null;
      if (rt.sending) inFlight.push(rt.sending.promise);
    }
    this.switchGuard?.dispose();
    this.clearObservationRetry();
    const observationUnsub = this.observationUnsub;
    this.observationUnsub = null;
    try { observationUnsub?.(); } catch { /* local observer removal best effort */ }
    const observation = this.observation;
    this.observation = null;
    if (observation) await Promise.resolve().then(() => observation.release()).catch(() => {});
    // 必须等已进入的事实临界区全部 settle；lane 内部已在写盘前检查 disposed，等待期间不会再有新写入。
    await Promise.all([...this.background, ...inFlight, ...lifecycleLanes]);
    this.lifecycleLanes.clear();
    this.runtimes.clear();
  }
}
