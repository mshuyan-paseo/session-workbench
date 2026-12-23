import { createHash, randomUUID } from "node:crypto";
import type { AgentToolDefinition, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  GOAL_METADATA_KEY,
  GOAL_HISTORY_LIMIT,
  GOAL_MESSAGE_PREFIX,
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
} from "../../shared/goal/contracts.ts";
import {
  appendRecentContinuation,
  buildFailurePlan,
  classifyGoalFailure,
  DEFAULT_GOAL_CADENCE,
  exhaustedQuotaResetFromUsage,
  isTooFrequent,
  parseQuotaResetAt,
  resolveGoalCadence,
  type GoalCadenceConfig,
  type GoalCadenceOverrides,
  type GoalFailureClassification,
} from "../../shared/goal/cadence.ts";
import { METADATA_KEY as REQUIREMENTS_METADATA_KEY } from "../../shared/contracts.ts";
import { detectGoalMarker, latestInboundMessage, parseGoalCommand, type GoalCommand } from "../../shared/goal/parse.ts";
import type { RequirementItem } from "../../shared/contracts.ts";
import { formatOpenRequirementsIndex } from "../../shared/requirements.ts";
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
import { decide, hasWaitingWork, goalDeliveryNextAt, GOAL_DELIVERY_CONFIRM_WINDOW_MS, GOAL_NO_PROGRESS_LIMIT, type GoalDecision, type GoalLiveSnapshot } from "../../shared/goal/runtime.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import type { MetadataTransactionManager } from "../metadata-tx.ts";
import type { SwitchGuard, SwitchGuardStatus } from "./switch-guard.ts";
import { createGoalStartTool, createGoalTools } from "./tools.ts";

/**
 * 跨 Provider 会话目标引擎（派单 143-B：目标模式状态机，主控定稿 2026-12-23）。
 *
 * 只存事实，不存状态：文档保存意图（active/status/paused）、宿主 turn.after 的上一回合结果、
 * 阻碍原因、计数、续跑意图（幂等键）。所有状态由 shared/goal/runtime.ts 的纯函数 decide 现算，
 * 引擎只在 decide 返回 state=resuming && action=continue 时发送一次续跑。
 * 任何失败都停在受阻等用户：不重试、不探测、不按账号切换或其他会话恢复、不自动接力。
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
  /** R57 第三轮：0.22.3 公开快照的完成/错误关注原因（读取本身可能清空，故补判须同时看时间线）。 */
  attentionReason?: string | null;
  requiresAttention?: boolean;
  lastError?: string | { message?: string; code?: string } | null;
  error?: { message?: string; code?: string } | string | null;
}

export interface GoalTimelineEntry {
  turnId?: string | null;
  seqStart?: number;
  item?: { type?: string; text?: unknown; messageId?: unknown; clientMessageId?: unknown; callId?: unknown; outcome?: unknown; status?: unknown; state?: unknown; error?: unknown } | null;
}

export interface GoalListSubscription {
  ready: Promise<unknown>;
  subscribe(observer: { snapshot(snapshot: any): void; update(message: any): void }): () => void;
  release(): Promise<void>;
}

export interface GoalAgentListItem {
  status: string;
  id?: string;
  provider?: string;
  model?: string | null;
  metadata?: Readonly<Record<string, unknown>> | null;
  labels?: Readonly<Record<string, string>> | null;
  backgroundWork?: { count: number } | null;
  nextTurnPending?: boolean;
  waitingOn?: number;
  localWaitingOn?: number;
  pendingPermissions?: readonly unknown[];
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
    }): Promise<{ entries: ReadonlyArray<{ agent: { id?: string; status?: string; labels?: Readonly<Record<string, string>> | null } }>; pageInfo?: { hasMore?: boolean } }>;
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
      /** R57-04：若该宿主 SDK 暴露只读队列，可核验已受理但尚未进入时间线的同一 messageId。 */
      queue?: { list?(): Promise<{ items?: ReadonlyArray<{ id?: unknown; messageId?: unknown; clientMessageId?: unknown }> } | null> };
      timeline: {
        refetch(options: { direction: "tail" | "before"; limit: number; wholeTurns: true; cursor?: { epoch: string; seq: number } }): Promise<{
          entries?: readonly GoalTimelineEntry[] | null;
          hasOlder?: boolean;
          startCursor?: { epoch: string; seq: number } | null;
        } | null>;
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
  /** 官方 0.22.2 providers.listUsage()；只读，用于限额重置时间第二来源。 */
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

export interface GoalEngineOptions {
  tx: MetadataTransactionManager;
  paseo?: GoalPaseoApi;
  clock?: GoalClock;
  nonce?: () => string;
  log?: (message: string) => void;
  /** 打开/切换 Provider 后的短延迟（默认 1500ms）；只影响判定时机，不改变状态。 */
  continuationDelayMs?: number;
  /** 续跑消息发出后等待回合开始的确认窗口（默认 30s）；超时转受阻 relay_missed，不重发。 */
  resumeWindowMs?: number;
  /** 已退役（派单 143-B 不再自动重试）；保留字段仅为兼容既有构造参数。 */
  retryBackoffMs?: number[];
  maxRetries?: number;
  reconcileDebounceMs?: number;
  offlineLookbackUsers?: number;
  getOpenRequirements?: (agentId: string) => Promise<readonly RequirementItem[]>;
  switchGuard?: SwitchGuard;
  /** 派单151 R57：测试可缩短节奏；生产缺省 DEFAULT_GOAL_CADENCE。 */
  cadence?: GoalCadenceOverrides;
  /** 派单151 R57：0～60 秒错峰随机数，默认 Math.random；测试注入固定值。 */
  random?: () => number;
}

export type GoalWriteVerdict =
  | {
      ok: true;
      goal: GoalDoc;
      openRequirementsOverride?: { openIds: string[]; reason: string };
      /** 派单 143-B：真实用户回合中调用 session_goal_update 时是否恢复了目标循环并清零计数。 */
      restored?: boolean;
      /** 派单 143-B：本次更新是否发生在真实用户回合（是则已清零计数并重新判定）。 */
      userRequested?: boolean;
    }
  | { ok: false; reason: string };

/** 远端等待复核间隔（有界轮询，仅存在远端等待事实时运行；不设等待上限，到期也绝不续跑）。 */
export const GOAL_REMOTE_WAIT_POLL_MS = 2_000;
/** 远端主机刚重连后的订阅恢复稳定时间：稳定期内不判定续跑也不把未确认当完成。 */
export const GOAL_REMOTE_RECONNECT_STABLE_MS = 5_000;
/** 远端主机/子会话查询超时：超时按“无法确认”继续等待。 */
export const GOAL_REMOTE_QUERY_TIMEOUT_MS = 3_000;

const OFFLINE_PAGE_LIMIT = 100;
const OFFLINE_MAX_PAGES = 10;

export type GoalReconcileTrigger =
  | { kind: "turn.after"; turnId: string | null; outcome: { kind: string }; provider: string }
  | { kind: "turn.before"; turnId: string | null }
  | { kind: "open.before"; provider: string }
  | { kind: "startup" }
  | { kind: "agent-update" }
  | { kind: "retry" }
  | { kind: "confirm"; since: number }
  | { kind: "resume" }
  | { kind: "switch-settled" }
  | { kind: "switch-status" }
  | { kind: "remote-wait" }
  | { kind: "closed-stable" }
  | { kind: "retry-watch"; finalChunk?: boolean; planId?: string; planAt?: number }
  | { kind: "verify-outcome" }
  | { kind: "child-change" }
  | { kind: "local-release" };

const STOPPED_REASONS = new Set<GoalStopReason>(["user_stopped", "no_progress", "unrecoverable", "too_frequent", "retry_exhausted"]);
const RETRYABLE_REASONS = new Set<GoalStopReason>(["turn_failed", "network_timeout", "process_exit", "send_failed", "relay_missed", "unknown", "quota_wait", "native_loop_lost"]);
const BLOCKED_REASONS = new Set<GoalStopReason>([
  "turn_failed", "network_timeout", "process_exit", "quota_wait", "send_failed", "delivery_unknown", "agent_error", "relay_missed", "native_loop_lost", "unknown",
]);
/** 派单150（四点六.3）：closed 会话续跑前的唯一稳定期常量。 */
export const GOAL_CLOSED_STABLE_MS = 10_000;
/** R57：单个重试定时器分段上限；长计划/系统休眠后按当前时钟重新读取事实。 */
export const GOAL_RETRY_TIMER_CHUNK_MS = 60 * 60_000;
/** R57 第三轮 D：所有等待目标共用的兜底轮询退避（秒级）；状态通知/子会话事件会复位。 */
export const GOAL_WAIT_POLL_BACKOFF_MS = [2_000, 5_000, 10_000, 30_000] as const;
/** 无订阅本机子会话刚空闲时，先让宿主通知队列/回合启动一小段稳定窗，再恢复续跑。 */
export const GOAL_LOCAL_RELEASE_STABLE_MS = 500;

interface GoalWaitPollCache {
  directory?: Promise<{ self?: { serverId?: string }; hosts: ReadonlyArray<GoalHostRow> }>;
  remote?: Map<string, Promise<{ failed: boolean; hasMore: boolean; runningParents: Set<string> }>>;
}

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

/** 失败回合分类（确定性规则，只依据宿主 outcome 的 error.message / code 与守卫额度态）。 */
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
      if (v === undefined) continue;
      out[k] = stripUndefinedDeep(v);
    }
    return out as T;
  }
  return value;
}

export interface ExecutionCleanupOptions {
  /** 新目标/手动恢复/关闭：连续计数、无进展计数、已续跑回合幂等历史一起归零。 */
  resetProgress?: boolean;
  /** 清除暂停/阻碍/显式恢复请求（新目标、关闭、手动恢复由调用方决定是否恢复）。 */
  clearSuspension?: boolean;
  /** 清除远端/本机等待事实（新目标、暂停、关闭、归档）。 */
  clearWaiting?: boolean;
  /** 仅暂停搁置时保留近5次频率记录；其余清理入口一律清零 recentContinuations。 */
  preserveRecentContinuations?: boolean;
}

/**
 * R57 统一清理旧执行事实的唯一纯函数：所有会作废旧计划/旧失败/旧自动回合的入口都调用它。
 * 必清：retryPlan、failureStreak、recentContinuations、continuationIntent、awaitingAutoTurn、autoTurn、resumeRequestedAt。
 * 其它生命周期字段只由各入口显式 options 决定，避免入口各写一份漏项。
 */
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
  };
  return stripUndefinedDeep(next);
}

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
  private timers = new Map<string, Set<number>>();
  /** closed 续跑稳定期已排的句柄；同一会话只保留一个，不因后续事件顺延。 */
  private closedWait = new Map<string, number>();
  /** R57：已排的下次重试唤醒（按 plan.id 去重；到点重新判定，长计划分段重建）。 */
  private retryWake = new Map<string, { id: string; at: number; handle: number }>();
  private inFlight = new Set<string>();
  private pendingTrigger = new Map<string, GoalReconcileTrigger>();
  /** 已发出续跑意图、等待回合开始的会话（确认窗口定时器归集；不含结论）。 */
  private confirmPending = new Set<string>();
  private fingerprint = new Map<string, string>();
  private observationUnsub: (() => void) | null = null;
  private observation: GoalListSubscription | null = null;
  private background = new Set<Promise<unknown>>();
  /** R52：运行中观测到远端等待后立即落盘的异步快照写入；回合钩子开始前先收敛，防丢失中间态。 */
  private remoteCaptures = new Map<string, Set<Promise<void>>>();
  private switchGuard: SwitchGuard | undefined;
  private cadence: GoalCadenceConfig;
private random: () => number;
/** R57-04：本进程内已授权但 send Promise 尚未落定的 messageId；重启后为空才进入持久核对。 */
  private pendingSends = new Map<string, string>();
  /** R57 第四轮 A/T1：每会话单调世代号；控制/外部回合/切换同步递增，发送最终同步比较后才允许调用宿主。 */
  private generations = new Map<string, number>();
  private generationOf(agentId: string): number { return this.generations.get(agentId) ?? 0; }
  private bumpGeneration(agentId: string): number { const next = this.generationOf(agentId) + 1; this.generations.set(agentId, next); return next; }
  /** R57第四轮续派 A1：操作从同步入口开始即占位并递增世代，finally 退出再递增；发送最终闸门同时要求无在途操作。 */
  private activeOperations = new Map<string, number>();
  private inFlightSends = new Map<string, Promise<unknown>>();
  private beginOperation(agentId: string): void { this.bumpGeneration(agentId); this.activeOperations.set(agentId, (this.activeOperations.get(agentId) ?? 0) + 1); }
  private endOperation(agentId: string): void { this.bumpGeneration(agentId); const n = (this.activeOperations.get(agentId) ?? 1) - 1; if (n <= 0) this.activeOperations.delete(agentId); else this.activeOperations.set(agentId, n); }
  /** R57 第三轮 D：全引擎共用一个等待兜底定时器；记录每目标下次到期与退避档位。 */
  private waitPollDue = new Map<string, number>();
  private waitPollLevel = new Map<string, number>();
  private waitPollTimer: number | null = null;
  /** 本机子会话状态事件 → 父目标立即核对；记住已见子会话的父标签以覆盖 remove 事件。 */
  private childParents = new Map<string, string>();
  private childStatuses = new Map<string, string>();
  /** 无订阅本机子会话刚结束的短稳定窗（确认宿主没有已排队/刚启动的回合后再恢复）。 */
  private localReleaseWait = new Map<string, number>();
  private localReleaseReady = new Set<string>();
  /** 派单147-S B-2：本引擎当前可见的 antigravity 目标（全局守卫观察只在非空时存在一份）。 */
  private guardTargets = new Set<string>();
  private guardUnobserve: (() => void) | null = null;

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
    this.cadence = resolveGoalCadence(options.cadence);
    this.random = options.random ?? Math.random;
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

  private addTimer(agentId: string, callback: () => void, ms: number): void {
    if (this.disposed) return;
    const handle = this.clock.setTimer(() => {
      this.timers.get(agentId)?.delete(handle);
      callback();
    }, ms);
    let set = this.timers.get(agentId);
    if (!set) { set = new Set(); this.timers.set(agentId, set); }
    set.add(handle);
  }

  private cancelTimers(agentId: string): void {
    const set = this.timers.get(agentId);
    if (set) { for (const handle of set) this.clock.clearTimer(handle); set.clear(); }
    this.closedWait.delete(agentId);
    this.retryWake.delete(agentId);
    // R57 第四轮 T4：取消句柄同时清稳定窗账本，绝不允许“句柄已清、账本仍武装”。
    this.localReleaseWait.delete(agentId);
    this.localReleaseReady.delete(agentId);
  }

  /** R57-03：唯一清理入口（同时取消本会话全部定时器/确认窗）。所有作废旧执行事实的调用点共用。 */
  private scrubExecution(agentId: string, doc: GoalDoc, options: ExecutionCleanupOptions = {}): GoalDoc {
    this.cancelTimers(agentId);
    this.confirmPending.delete(agentId);
    this.resetWaitPollState(agentId);
    this.clearLocalRelease(agentId);
    return clearExecutionFacts(doc, options);
  }

  /** 只占用一个全引擎计时器；每目标独立退避，统一调度下一次最早到期轮次。 */
  private scheduleWaitPoll(agentId: string, now: number): void {
    if (this.disposed) return;
    const level = Math.min(this.waitPollLevel.get(agentId) ?? 0, GOAL_WAIT_POLL_BACKOFF_MS.length - 1);
    this.waitPollDue.set(agentId, now + GOAL_WAIT_POLL_BACKOFF_MS[level]!);
    this.rearmWaitPoller(now);
  }

  private resetWaitPollState(agentId: string): void {
    this.waitPollDue.delete(agentId);
    this.waitPollLevel.delete(agentId);
    this.rearmWaitPoller(this.clock.now());
  }

  private rearmWaitPoller(now: number): void {
    if (this.waitPollTimer !== null) { this.clock.clearTimer(this.waitPollTimer); this.waitPollTimer = null; }
    if (this.disposed || this.waitPollDue.size === 0) return;
    let next = Number.POSITIVE_INFINITY;
    for (const due of this.waitPollDue.values()) if (due < next) next = due;
    this.waitPollTimer = this.clock.setTimer(() => {
      this.waitPollTimer = null;
      if (this.disposed) return;
      const at = this.clock.now();
      const dueIds: string[] = [];
      for (const [id, due] of [...this.waitPollDue]) {
        if (due > at) continue;
        this.waitPollDue.delete(id);
        this.waitPollLevel.set(id, Math.min((this.waitPollLevel.get(id) ?? 0) + 1, GOAL_WAIT_POLL_BACKOFF_MS.length - 1));
        dueIds.push(id);
      }
      if (dueIds.length === 0) return;
      const poll: GoalWaitPollCache = { remote: new Map() };
      const work = (async () => { for (const id of dueIds) await this.reconcile(id, { kind: "remote-wait" }, poll); })();
      this.track(work);
    }, Math.max(0, next - now));
  }

  private armLocalRelease(agentId: string): void {
    if (this.disposed || this.localReleaseWait.has(agentId)) return;
    let handle = 0;
    handle = this.clock.setTimer(() => {
      if (this.localReleaseWait.get(agentId) !== handle) return;
      this.localReleaseWait.delete(agentId);
      this.timers.get(agentId)?.delete(handle);
      this.localReleaseReady.add(agentId);
      this.track(this.reconcile(agentId, { kind: "local-release" }));
    }, GOAL_LOCAL_RELEASE_STABLE_MS);
    this.localReleaseWait.set(agentId, handle);
    let set = this.timers.get(agentId);
    if (!set) { set = new Set(); this.timers.set(agentId, set); }
    set.add(handle);
  }

  private clearLocalRelease(agentId: string): void {
    const handle = this.localReleaseWait.get(agentId);
    if (handle !== undefined) { this.clock.clearTimer(handle); this.timers.get(agentId)?.delete(handle); }
    this.localReleaseWait.delete(agentId);
    this.localReleaseReady.delete(agentId);
  }

  private clearRetryWake(agentId: string): void {
    const armed = this.retryWake.get(agentId);
    if (!armed) return;
    this.retryWake.delete(agentId);
    this.clock.clearTimer(armed.handle);
    this.timers.get(agentId)?.delete(armed.handle);
  }

  /** R57：只为当前持久 plan 排一个唤醒；到点重新读取走 decide，不为同一计划重发。 */
  private scheduleRetryWake(agentId: string, plan: GoalRetryPlan, now: number): void {
    if (this.disposed) return;
    const existing = this.retryWake.get(agentId);
    if (existing && existing.id === plan.id && existing.at === plan.at) return;
    if (existing) this.clearRetryWake(agentId);
    const remaining = Math.max(0, plan.at - now);
    const delay = Math.min(remaining, GOAL_RETRY_TIMER_CHUNK_MS);
    let handle = 0;
    handle = this.clock.setTimer(() => {
      const current = this.retryWake.get(agentId);
      if (!current || current.handle !== handle) return;
      this.retryWake.delete(agentId);
      this.timers.get(agentId)?.delete(handle);
      this.track(this.reconcile(agentId, { kind: "retry-watch", finalChunk: remaining <= GOAL_RETRY_TIMER_CHUNK_MS, planId: plan.id, planAt: plan.at }));
    }, delay);
    this.retryWake.set(agentId, { id: plan.id, at: plan.at, handle });
    let set = this.timers.get(agentId);
    if (!set) { set = new Set(); this.timers.set(agentId, set); }
    set.add(handle);
  }

  private clearClosedWait(agentId: string): void {
    const handle = this.closedWait.get(agentId);
    if (handle === undefined) return;
    this.closedWait.delete(agentId);
    this.clock.clearTimer(handle);
    this.timers.get(agentId)?.delete(handle);
  }

  private armClosedWait(agentId: string): void {
    if (this.disposed || this.closedWait.has(agentId)) return;
    let handle = 0;
    handle = this.clock.setTimer(() => {
      this.closedWait.delete(agentId);
      this.timers.get(agentId)?.delete(handle);
      this.track(this.reconcile(agentId, { kind: "closed-stable" }));
    }, GOAL_CLOSED_STABLE_MS);
    this.closedWait.set(agentId, handle);
    let set = this.timers.get(agentId);
    if (!set) { set = new Set(); this.timers.set(agentId, set); }
    set.add(handle);
  }

  private guardStatusOf(provider: string, agentId: string): SwitchGuardStatus {
    return this.switchGuard?.status?.(provider, agentId)
      ?? (this.switchGuard?.isBusy(provider, agentId) ? "switching" : "idle");
  }

  /** 守卫忙时只做“此刻不发消息”的暂缓；观察由绑定后的唯一全局守卫观察负责（派单147-S B-2），不再按会话注册。 */
  private deferForSwitch(agentId: string, provider: string): void {
    void provider;
    this.cancelTimers(agentId);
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

  /** 全局仅一份：有 antigravity 可见目标才常驻；最后一个目标消失/关闭即释放轮询与目录句柄。 */
  private syncGuardObservation(): void {
    if (this.disposed) return;
    const shouldObserve = this.guardTargets.size > 0 && typeof this.switchGuard?.observe === "function";
    if (shouldObserve && this.guardUnobserve === null) {
      this.guardUnobserve = this.switchGuard!.observe((event) => {
        if (this.disposed) return;
        const trigger: GoalReconcileTrigger = event.kind === "status" ? { kind: "switch-status" } : { kind: "switch-settled" };
        for (const id of [...this.guardTargets]) this.track(this.reconcile(id, trigger));
      });
    } else if (!shouldObserve && this.guardUnobserve !== null) {
      const stop = this.guardUnobserve;
      this.guardUnobserve = null;
      stop();
    }
  }

  /** 派单145：读取账号插件持久切号编号；旧写入器/非 antigravity/无守卫一律 null。 */
  private guardLastSwitchOf(provider: string, agentId: string): { id: string; at: number } | null {
    return this.switchGuard?.lastSwitch?.(provider, agentId) ?? null;
  }

  async readGoal(agentId: string): Promise<GoalDoc | null> {
    const snapshot = await this.api().agents.ref(agentId).refresh();
    return parseGoalDoc(snapshot?.agent?.metadata, agentId);
  }

  private async sendGoal(agentId: string, text: string, action: string, ref: string, explicitMessageId?: string): Promise<boolean> {
    const gen = this.generationOf(agentId);
    const managed = action === "goal-continue" || action === "goal-relay";
    const latest = await this.api().agents.ref(agentId).refresh();
    const latestSnap = latest?.agent;
    if (!latestSnap || this.isArchivedSnapshot(latestSnap)) return false;
    const latestGoal = parseGoalDoc(latestSnap.metadata, agentId);
    if (latestGoal && latestGoal.archivedAt !== null) return false;
    const messageId = explicitMessageId ?? `${GOAL_MESSAGE_PREFIX}${action}:${agentId}:${ref}:${this.nonce()}`;
    if (managed) {
      const current = latestGoal?.continuationIntent;
      if (!latestGoal || !goalVisible(latestGoal) || latestGoal.paused === true || !current || current.sentAt !== undefined
        || current.messageId !== messageId || current.text !== text || current.action !== action) return false;
      const live = this.liveOf(latestSnap);
      if (!(live.status === "idle" || live.status === "closed" || live.status === "error")) return false;
      if (live.nextTurnPending === true || (live.waitingOn ?? 0) > 0 || (live.localWaitingOn ?? 0) > 0 || (live.backgroundWork?.count ?? 0) > 0) return false;
    }
    const refHandle = this.api().agents.ref(agentId);
    // 最终同步闸门：比较 gen 与立即调用 send 之间没有 await；此前所有 refresh 已完成。
    if (this.generationOf(agentId) !== gen || (managed && (this.activeOperations.get(agentId) ?? 0) !== 0)) return false;
    const dispatched = refHandle.send(text, { messageId, activeTurnBehavior: managed ? "queue" : "steer" });
    const tracked: Promise<unknown> = dispatched.then(() => undefined, () => undefined);
    this.inFlightSends.set(agentId, tracked);
    try {
      await dispatched;
      await this.settleDispatchedOwnership(agentId, refHandle, messageId, gen, managed);
    } finally {
      if (this.inFlightSends.get(agentId) === tracked) this.inFlightSends.delete(agentId);
    }
    // 撤回/未知结果由 settleDispatchedOwnership 返回后重新查时间线或重新决定，不在此处直接计受理。
    if (this.retractedDeliveries.delete(messageId)) return false;
    if (this.queueLookupOnly.delete(messageId)) {
      await this.patchGoal(agentId, (fresh, at) => {
        const current = fresh.continuationIntent;
        if (!current || current.messageId !== messageId || current.sentAt !== undefined) return null;
        return stripUndefinedDeep({ ...fresh, updatedAt: at, continuationIntent: { ...current, lookupOnly: true } });
      });
      return false;
    }
    return true;
  }

  private retractedDeliveries = new Set<string>();

  private async settleDispatchedOwnership(agentId: string, refHandle: any, messageId: string, gen: number, managed: boolean): Promise<void> {
    // 公开 SDK 0.22.3：PaseoAgentHandle.queue.withdraw(messageId) 可按编号撤回；只有“本引擎消息已在队列且期间世代变了/宿主仍跑别人的回合”才撤。
    try {
      const queue: any = refHandle.queue;
      if (managed && queue && typeof queue.list === "function" && typeof queue.withdraw === "function") {
        const state = await this.withTimeout(Promise.resolve(queue.list()), GOAL_REMOTE_QUERY_TIMEOUT_MS);
        const mine = Array.isArray(state?.items) && state.items.some((item: any) => item?.messageId === messageId);
        let otherTurnRunning = false;
        if (mine) {
          try {
            const refreshed = await this.withTimeout(Promise.resolve(refHandle.refresh()), GOAL_REMOTE_QUERY_TIMEOUT_MS);
            const snap = refreshed?.agent;
            const autoId = snap?.metadata?.[GOAL_METADATA_KEY]?.autoTurn?.turnId;
            const activeTurnId = snap?.activeTurn?.turnId ?? snap?.activeTurn?.id;
            otherTurnRunning = snap?.status === "running" && typeof activeTurnId === "string" && typeof autoId === "string" && activeTurnId !== autoId;
          } catch { otherTurnRunning = false; }
        }
        if (mine && (this.generationOf(agentId) !== gen || otherTurnRunning)) {
          const withdrawn = await this.withTimeout(Promise.resolve(queue.withdraw(messageId)), GOAL_REMOTE_QUERY_TIMEOUT_MS);
          if (withdrawn?.withdrawn === true) { this.retractedDeliveries.add(messageId); return; }
        }
      }
    } catch {
      // 续派缺陷4：撤回查询异常不得当已受理；标记仅核对，deliverPending 将按未知结果只查时间线，绝不自动重发。
      this.queueLookupOnly.add(messageId);
    }
  }

  private queueLookupOnly = new Set<string>();

  /** 读-改-写目标文档事实（保留并发写入的其他字段；旧 loop 已在解析入口迁移，新写入只含新字段）。 */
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
    return updated;
  }

  // ---- 控制 RPC ----

  async control(input: GoalControlInput): Promise<GoalControlOutput> {
    if (this.disposed) throw new Error("会话工作台插件已停止");
    if (input.action === "get") return { goal: await this.readGoal(input.agentId) };
    this.beginOperation(input.agentId);
    try {
      // 控制在途发送：有界等待旧 send 先返回，再按其真实受理/撤回结果落盘，避免控制写入与回执互相覆盖。
      const pending = this.inFlightSends.get(input.agentId);
      if (pending) await Promise.race([pending.catch(() => undefined), new Promise<void>(resolve => { const timer = setTimeout(resolve, 2_000); (timer as any).unref?.(); })]);
      return await this.controlInner(input);
    } finally { this.endOperation(input.agentId); }
  }

  private async controlInner(input: GoalControlInput): Promise<GoalControlOutput> {
    if (this.disposed) throw new Error("会话工作台插件已停止");
    const agentId = input.agentId;
    if (input.action === "get") return { goal: await this.readGoal(agentId) };

    if (input.action === "set") {
      const { doc, replaced } = await this.setGoalTransaction(agentId, input.text, "user");
      if (!doc) throw new Error("目标写入失败");
      if (input.notify === true) {
        try {
          const message = replaced ? buildGoalUpdateMessage(doc) : buildGoalStartMessage(doc);
          await this.sendGoal(agentId, message, replaced ? "goal-update" : "goal-set", String(doc.revision));
        } catch (error) {
          throw new Error(`目标已保存，但通知发送失败：${sanitizeText(error)}`);
        }
      }
      return { goal: doc };
    }

    if (input.action === "update") {
      const baseline = await this.hostTurnBaseline(agentId);
      const doc = await this.options.tx.run(agentId, async tx => {
        const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
        if (!existing) throw new Error(`会话 ${agentId} 没有会话目标，无法编辑`);
        if (!goalVisible(existing)) throw new Error(`会话 ${agentId} 没有生效的会话目标，无法编辑（已删除/已完成/已取消或已归档的目标不能复活）`);
        const now = this.clock.now();
        const entry: GoalHistoryEntry = { text: input.text, changeNote: input.changeNote?.trim() || "用户手动编辑目标", source: "user", at: now };
        const next: GoalDoc = {
          ...this.scrubExecution(agentId, existing),
          text: input.text,
          revision: existing.revision + 1,
          active: true,
          status: "active",
          archivedAt: null,
          updatedAt: now,
          baselineTurnId: baseline.ok ? baseline.turnId : undefined,
          baselineAt: baseline.ok ? now : undefined,
          history: [...(existing.history ?? []), entry].slice(-GOAL_HISTORY_LIMIT),
        };
        await tx.write({ [GOAL_METADATA_KEY]: next });
        return next;
      });
      if (input.notify !== false) {
        try {
          await this.sendGoal(agentId, buildGoalUpdateMessage(doc), "goal-update", String(doc.revision));
        } catch (error) {
          throw new Error(`目标已保存，但变更通知发送失败：${sanitizeText(error)}`);
        }
      }
      return { goal: doc };
    }

    if (input.action === "resume") {
      // 用户点「继续」：清除全部停止原因与计数，重新判定（不是重试；是否发送仍由 decide 决定）。
      const doc = await this.options.tx.run(agentId, async tx => {
        const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
        if (!goalVisible(existing)) throw new Error(`会话 ${agentId} 没有生效目标，无法恢复（已删除/已完成/已取消的目标不能复活）`);
        const now = this.clock.now();
        const scrubbed = this.scrubExecution(agentId, existing, { resetProgress: true, clearSuspension: true, clearWaiting: true });
        const next: GoalDoc = {
          ...scrubbed,
          active: true,
          status: "active",
          archivedAt: null,
          updatedAt: now,
          resumeRequestedAt: now,
        };
        await tx.write({ [GOAL_METADATA_KEY]: next });
        return next;
      });
      this.cancelTimers(agentId);
      this.confirmPending.delete(agentId);
      this.activeOperations.delete(agentId);
      await this.reconcile(agentId, { kind: "resume" });
      return { goal: (await this.readGoal(agentId)) ?? doc };
    }

    if (input.action === "pause") {
      const doc = await this.pauseGoal(agentId);
      return { goal: doc };
    }

    const status = input.action === "delete" ? "deleted" : input.action === "complete" ? "completed" : "cancelled";
    const doc = await this.closeGoal(agentId, status);
    if ((input.action === "delete" || input.action === "complete") && doc) {
      const snapshot = await this.api().agents.ref(agentId).refresh();
      if (snapshot?.agent?.status === "running") {
        const isDelete = input.action === "delete";
        try {
          await this.sendGoal(
            agentId,
            isDelete ? buildGoalExitMessage() : buildGoalCompleteNoticeMessage(),
            isDelete ? "goal-exit" : "goal-complete-exit",
            String(doc.revision),
          );
        } catch (error) {
          throw new Error(isDelete
            ? `目标已删除，但退出指令发送失败：${sanitizeText(error)}`
            : `目标已标记完成，但结束通知发送失败：${sanitizeText(error)}`);
        }
      }
    }
    return { goal: doc };
  }

  /** 手动暂停：只写意图事实 paused=true，立即取消待发/轮询定时器；通知语义不变。 */
  private async pauseGoal(agentId: string): Promise<GoalDoc> {
    this.cancelTimers(agentId);
    this.confirmPending.delete(agentId);
    const doc = await this.options.tx.run(agentId, async tx => {
      const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!goalVisible(existing)) throw new Error(`会话 ${agentId} 没有生效目标，无法暂停（已删除/已完成/已取消的目标不能暂停）`);
      const now = this.clock.now();
      const next: GoalDoc = {
        ...this.scrubExecution(agentId, existing, { preserveRecentContinuations: true, clearWaiting: true }),
        updatedAt: now,
        paused: true,
      };
      await tx.write({ [GOAL_METADATA_KEY]: next });
      return next;
    });
    const snapshot = await this.api().agents.ref(agentId).refresh();
    if (snapshot?.agent?.status === "running") {
      try {
        await this.sendGoal(agentId, buildGoalPauseMessage(), "goal-pause", String(doc.revision));
      } catch (error) {
        throw new Error(`目标已暂停，但暂停通知发送失败：${sanitizeText(error)}`);
      }
    }
    return doc;
  }

  private async closeGoal(agentId: string, status: "completed" | "cancelled" | "deleted"): Promise<GoalDoc | null> {
    this.cancelTimers(agentId);
    this.confirmPending.delete(agentId);
    const closed = await this.options.tx.run(agentId, async tx => {
      const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!existing) return null;
      if (!existing.active && existing.status === status) return existing;
      const next: GoalDoc = {
        ...this.scrubExecution(agentId, existing, { resetProgress: true, clearSuspension: true, clearWaiting: true }),
        active: false,
        status,
        updatedAt: this.clock.now(),
      };
      await tx.write({ [GOAL_METADATA_KEY]: next });
      return next;
    });
    if (closed && !goalVisible(closed)) this.syncGuardTarget(agentId, null, null);
    return closed;
  }

  // ---- /goal 命令应用 ----

  private async applyCommand(agentId: string, command: GoalCommand, provider: string, model: string | null): Promise<void> {
    if (command.kind === "clear") { await this.closeGoal(agentId, "cancelled"); return; }
    if (command.kind === "pause") { await this.control({ agentId, action: "pause" }); return; }
    if (command.kind === "resume") { await this.control({ agentId, action: "resume" }); return; }
    await this.options.tx.run(agentId, async tx => {
      const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      const now = this.clock.now();
      if (existing && existing.active && existing.archivedAt === null && existing.text === command.text) {
        if (existing.lastActiveProvider !== provider || existing.lastActiveModel !== model) {
          await tx.write({ [GOAL_METADATA_KEY]: { ...existing, lastActiveProvider: provider, lastActiveModel: model, updatedAt: now } });
        }
        return;
      }
      const base = existing ?? newGoalDoc(agentId, command.text, now);
      const next: GoalDoc = {
        ...this.scrubExecution(agentId, base, { resetProgress: true, clearSuspension: true, clearWaiting: true }),
        text: command.text,
        active: true,
        status: "active",
        archivedAt: null,
        revision: existing ? existing.revision + 1 : 1,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        continuationCount: 0,
        lastContinuedTurnId: null,
        lastActiveProvider: provider,
        lastActiveModel: model,
        nativeGoalProvider: null,
        paused: undefined,
        lastTurn: undefined,
        obstruction: undefined,
        noProgressCount: 0,
        retryPlan: undefined,
        failureStreak: undefined,
        recentContinuations: undefined,
        continuationIntent: undefined,
        continuedTurnIds: undefined,
        resumeRequestedAt: undefined,
        awaitingAutoTurn: undefined,
        autoTurn: undefined,
        remoteWait: undefined,
        waitingLocal: undefined,
        origin: "user",
        rationale: undefined,
        triggerMessageId: undefined,
        history: undefined,
      };
      await tx.write({ [GOAL_METADATA_KEY]: next });
    });
    this.cancelTimers(agentId);
  }

  // ---- AI 自启与更新目标 ----

  private async setGoalTransaction(
    agentId: string,
    text: string,
    origin: GoalOrigin,
    extras: { rationale?: string; triggerMessageId?: string; rejectIfActive?: boolean } = {},
  ): Promise<{ doc: GoalDoc | null; replaced: boolean }> {
    let replaced = false;
    let rejected = false;
    const baseline = await this.hostTurnBaseline(agentId);
    const doc = await this.options.tx.run(agentId, async tx => {
      const snapshot = await tx.refresh();
      const existing = parseGoalDoc(snapshot?.agent?.metadata, agentId);
      if (extras.rejectIfActive && goalVisible(existing)) { rejected = true; return null; }
      replaced = existing !== null;
      const now = this.clock.now();
      const base = existing ?? newGoalDoc(agentId, text, now);
      const next: GoalDoc = {
        ...this.scrubExecution(agentId, base, { resetProgress: true, clearSuspension: true, clearWaiting: true }),
        text,
        active: true,
        status: "active",
        archivedAt: null,
        revision: existing ? existing.revision + 1 : 1,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        continuationCount: 0,
        lastContinuedTurnId: null,
        nativeGoalProvider: null,
        paused: undefined,
        lastTurn: undefined,
        baselineTurnId: baseline.ok ? baseline.turnId : undefined,
        baselineAt: baseline.ok ? now : undefined,
        obstruction: undefined,
        noProgressCount: 0,
        continuationIntent: undefined,
        continuedTurnIds: undefined,
        resumeRequestedAt: undefined,
        awaitingAutoTurn: undefined,
        autoTurn: undefined,
        remoteWait: undefined,
        waitingLocal: undefined,
        origin,
        rationale: origin === "ai" ? extras.rationale : undefined,
        triggerMessageId: origin === "ai" ? extras.triggerMessageId : undefined,
        history: undefined,
        lastActiveProvider: snapshot?.agent?.provider ?? existing?.lastActiveProvider ?? null,
        lastActiveModel: snapshot?.agent?.model ?? null,
      };
      await tx.write({ [GOAL_METADATA_KEY]: next });
      return next;
    });
    if (rejected || !doc) return { doc: null, replaced };
    this.cancelTimers(agentId);
    return { doc, replaced };
  }

  private async rootRejection(agentId: string, caller: { parentAgentId?: string | null; background?: boolean }): Promise<string | null> {
    if (caller.background === true) return "后台会话不能操作目标模式，只有交互式根会话可以调用";
    if (typeof caller.parentAgentId === "string" && caller.parentAgentId.length > 0) {
      return "子会话不能操作目标模式，只有交互式根会话可以调用";
    }
    let snap: GoalAgentSnapshot | null | undefined;
    try {
      snap = (await this.api().agents.ref(agentId).refresh())?.agent;
    } catch {
      return "无法读取会话快照，核实失败，未写入任何数据";
    }
    if (!snap) return "无法读取会话快照，核实失败，未写入任何数据";
    const parentLabel = snap.labels?.["paseo.parent-agent-id"];
    if ((typeof parentLabel === "string" && parentLabel.trim().length > 0) || snap.background === true) {
      return "子会话或后台会话不能操作目标模式，只有交互式根会话可以调用";
    }
    return null;
  }

  async startVerified(
    agentId: string,
    text: string,
    rationale: string,
    caller: { parentAgentId?: string | null; background?: boolean },
  ): Promise<GoalWriteVerdict> {
    if (this.disposed) return { ok: false, reason: "会话工作台插件已停止，无法启动目标模式" };
    const rootReason = await this.rootRejection(agentId, caller);
    if (rootReason) return { ok: false, reason: rootReason };
    const existing = await this.readGoal(agentId);
    if (goalVisible(existing)) {
      return { ok: false, reason: "本会话已有生效目标，不能重复启动；如需调整目标请改用 session_goal_update" };
    }
    let entries: readonly GoalTimelineEntry[];
    try {
      entries = (await this.api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true }))?.entries ?? [];
    } catch {
      return { ok: false, reason: "无法读取会话时间线，无法核实触发来源，未启动目标模式" };
    }
    const inbound = latestInboundMessage(entries);
    if (!inbound) return { ok: false, reason: "本回合没有找到入站消息，无法核实触发来源，未启动目标模式" };
    if (inbound.kind === "plugin") {
      return { ok: false, reason: "本回合由插件自身的续跑/接力消息触发，不能自行启动目标模式" };
    }
    if (inbound.kind === "non-user") {
      return { ok: false, reason: "本回合由其他会话的消息/通知或定时任务触发，不能自行启动目标模式" };
    }
    const triggerMessageId = inbound.messageId ?? inbound.clientMessageId ?? undefined;
    const { doc } = await this.setGoalTransaction(agentId, text, "ai", { rationale, triggerMessageId, rejectIfActive: true });
    if (!doc) return { ok: false, reason: "本会话已有生效目标，不能重复启动；如需调整目标请改用 session_goal_update" };
    return { ok: true, goal: doc };
  }

  /** 当前尾部时间线的入站消息是否为真实用户消息（自主续跑/子会话通知/定时任务都不是）。 */
  private async isRealUserTurn(agentId: string): Promise<boolean> {
    try {
      const entries = (await this.api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true }))?.entries ?? [];
      return latestInboundMessage(entries)?.kind === "user";
    } catch {
      return false;
    }
  }

  /**
   * session_goal_update（派单 143-B §五.1）：真实用户回合中 AI 明确要求继续时，清除停止原因与计数并请求重新判定；
   * 自主续跑/子会话通知/定时任务触发的更新只改目标正文，不清零、不恢复。返回值 restored 说明是否已恢复。
   */
  async updateVerified(
    agentId: string,
    text: string,
    changeNote: string,
    caller: { parentAgentId?: string | null; background?: boolean },
  ): Promise<GoalWriteVerdict> {
    if (this.disposed) return { ok: false, reason: "会话工作台插件已停止，无法更新目标" };
    const rootReason = await this.rootRejection(agentId, caller);
    if (rootReason) return { ok: false, reason: rootReason };
    const userRequested = await this.isRealUserTurn(agentId);
    let updated: GoalDoc | null = null;
    let restored = false;
    await this.options.tx.run(agentId, async tx => {
      const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!goalVisible(fresh)) return;
      const now = this.clock.now();
      const entry: GoalHistoryEntry = { text, changeNote, source: "ai", at: now };
      const hadStop = fresh.paused === true || fresh.obstruction !== undefined
        || fresh.continuationCount > 0 || (fresh.noProgressCount ?? 0) > 0;
      const cleaned = this.scrubExecution(agentId, fresh, userRequested ? { resetProgress: true, clearSuspension: true } : {});
      const next: GoalDoc = {
        ...cleaned,
        text,
        revision: fresh.revision + 1,
        updatedAt: now,
        history: [...(fresh.history ?? []), entry].slice(-GOAL_HISTORY_LIMIT),
        ...(userRequested ? {
          resumeRequestedAt: now,
        } : {}),
      };
      await tx.write({ [GOAL_METADATA_KEY]: next });
      updated = next;
      restored = userRequested && hadStop;
    });
    if (!updated) return { ok: false, reason: "本会话没有生效目标，无法更新；请先用 session_goal_start 启动" };
    if (userRequested) {
      this.confirmPending.delete(agentId);
      this.cancelTimers(agentId);
      }
    return { ok: true, goal: updated, restored, userRequested };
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
    if (status === "completed" && this.options.getOpenRequirements) {
      let openItems: readonly RequirementItem[] = [];
      try {
        openItems = await this.options.getOpenRequirements(agentId);
      } catch (error) {
        this.fail("未闭需求读取", error);
      }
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
    let closed: GoalDoc | null = null;
    await this.options.tx.run(agentId, async tx => {
      const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!goalVisible(fresh)) return;
      closed = {
        ...this.scrubExecution(agentId, fresh, { resetProgress: true, clearSuspension: true, clearWaiting: true }),
        active: false,
        status,
        updatedAt: this.clock.now(),
      };
      await tx.write({ [GOAL_METADATA_KEY]: closed });
    });
    if (!closed) return { ok: false, reason: "本会话当前没有生效目标，无需关闭" };
    this.cancelTimers(agentId);
    this.confirmPending.delete(agentId);
    this.syncGuardTarget(agentId, null, null);
    return { ok: true, goal: closed, ...(openRequirementsOverride ? { openRequirementsOverride } : {}) };
  }

  // ---- 离线 /goal 回查补建（保留派单 63 语义） ----

  async recoverOfflineGoal(agentId: string): Promise<boolean> {
    if (this.disposed) return false;
    try {
      const snap = (await this.api().agents.ref(agentId).refresh())?.agent;
      if (!snap) return false;
      if (snap.metadata?.[GOAL_METADATA_KEY] != null) return false;
      const entries = await this.offlineEntries(agentId);
      let users = 0;
      let cut = 0;
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        if (entries[index]?.item?.type === "user_message") {
          users += 1;
          if (users >= this.offlineLookbackUsers) { cut = index; break; }
        }
      }
      const window = entries.slice(cut);
      let command: GoalCommand | null = null;
      let commandIndex = -1;
      for (let index = window.length - 1; index >= 0; index -= 1) {
        const item = window[index]?.item;
        if (item?.type === "user_message" && typeof item.text === "string") {
          const parsed = parseGoalCommand(item.text);
          if (parsed) { command = parsed; commandIndex = index; break; }
        }
      }
      if (!command || command.kind !== "set") return false;
      const afterText = window.slice(commandIndex + 1)
        .filter(entry => entry.item?.type === "assistant_message" && typeof entry.item.text === "string")
        .map(entry => entry.item!.text as string)
        .join("\n");
      if (detectGoalMarker(afterText) !== null) return false;
      const provider = snap.provider;
      const model = snap.model ?? null;
      const text = command.text;
      let created = false;
      await this.options.tx.run(agentId, async tx => {
        const fresh = (await tx.refresh())?.agent?.metadata;
        if (fresh?.[GOAL_METADATA_KEY] != null) return;
        const now = this.clock.now();
        const next: GoalDoc = { ...newGoalDoc(agentId, text, now), origin: "user", lastActiveProvider: provider, lastActiveModel: model };
        await tx.write({ [GOAL_METADATA_KEY]: next });
        created = true;
      });
      if (!created) return false;
      this.cancelTimers(agentId);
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
        direction: cursor ? "before" : "tail",
        limit: OFFLINE_PAGE_LIMIT,
        wholeTurns: true,
        ...(cursor ? { cursor } : {}),
      });
      const entries = result?.entries ?? [];
      const fresh: GoalTimelineEntry[] = [];
      for (const entry of entries) {
        if (typeof entry.seqStart === "number") {
          if (seen.has(entry.seqStart)) continue;
          seen.add(entry.seqStart);
        }
        fresh.push(entry);
      }
      collected.unshift(...fresh);
      users += fresh.filter(entry => entry.item?.type === "user_message").length;
      if (users >= this.offlineLookbackUsers) break;
      if (!result?.hasOlder || !result.startCursor) break;
      cursor = result.startCursor;
    }
    return collected;
  }

  private async turnEntries(agentId: string, turnId: string | null): Promise<readonly GoalTimelineEntry[]> {
    const page = await this.api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const entries = page?.entries ?? [];
    return turnId === null ? entries : entries.filter(entry => entry.turnId === turnId);
  }

  // ---- 事实来源：需求/子会话进度摘要 ----

  private requirementDigest(metadata: Readonly<Record<string, unknown>> | null | undefined): string {
    const raw = metadata?.[REQUIREMENTS_METADATA_KEY];
    if (raw === undefined || raw === null) return "";
    try {
      return createHash("sha256").update(JSON.stringify(raw)).digest("hex").slice(0, 16);
    } catch {
      return "";
    }
  }

  private childDigest(snapshot: { waitingOn?: number; localWaitingOn?: number; backgroundWork?: { count: number } | null; pendingPermissions?: readonly unknown[] } | null | undefined): string {
    return [
      snapshot?.waitingOn ?? "",
      snapshot?.localWaitingOn ?? "",
      snapshot?.backgroundWork?.count ?? "",
      Array.isArray(snapshot?.pendingPermissions) ? snapshot!.pendingPermissions.length : (typeof snapshot?.pendingPermissions === "number" ? snapshot!.pendingPermissions : ""),
    ].join("|");
  }

  // ---- 生命周期钩子：只记录事实并触发重新判定 ----

  async onTurnBefore(event: { agent: { id: string; provider: string }; turnId: string | null }): Promise<void> {
    if (this.disposed) return;
    this.beginOperation(event.agent.id);
    try { await this.onTurnBeforeInner(event); } finally { this.endOperation(event.agent.id); }
  }

  private async onTurnBeforeInner(event: { agent: { id: string; provider: string }; turnId: string | null }): Promise<void> {
    if (this.disposed) return;
    try {
      const agentId = event.agent.id;
      await this.settleRemoteCaptures(agentId);
      const entries = await this.turnEntries(agentId, event.turnId);
      const text = lastUserMessageText(entries);
      const command = text === null ? null : parseGoalCommand(text);
      if (command) {
        const snapshot = await this.api().agents.ref(agentId).refresh();
        await this.applyCommand(agentId, command, event.agent.provider, snapshot?.agent?.model ?? null);
      }
      const inbound = latestInboundMessage(entries);
      let autoOwnedByMessageIdentity = false;
      await this.options.tx.run(agentId, async tx => {
        const snap = (await tx.refresh())?.agent;
        const fresh = parseGoalDoc(snap?.metadata, agentId);
        if (!fresh || !goalVisible(fresh)) return;
        const now = this.clock.now();
        // R57 追加：按入站消息身份判定归属。自动续跑受理后 awaitingAutoTurn 先置位、回合尚未开始时，真实用户仍可能抢先发消息；
        // 真实用户入站 messageId 不是本插件已发送的续跑编号，必须优先按 realUser 清计数/频率并取消自动意图，不能因 awaiting 被吞成自动回合。
        const intent = fresh.continuationIntent;
        const sentMessageId = intent?.messageId ?? null;
        const inboundMessageId = inbound?.kind === "user" ? (inbound.messageId ?? inbound.clientMessageId ?? null) : inbound?.kind === "plugin" ? inbound.messageId : null;
        const matchesSentContinuation = sentMessageId !== null && inboundMessageId !== null && inboundMessageId === sentMessageId;
        const pluginPrefixed = inbound?.kind === "plugin" && (inbound.messageId ?? "").startsWith(GOAL_MESSAGE_PREFIX);
        const ours = matchesSentContinuation || pluginPrefixed;
        if (ours) autoOwnedByMessageIdentity = true;
        const awaiting = fresh.awaitingAutoTurn === true && !fresh.autoTurn;
        // 真实用户消息不再被 awaiting 标志覆盖； awaiting 仅作为宿主未投影出可识别身份时，对非用户入站/空入站的保守补判。
        const realUser = inbound?.kind === "user" && !ours;
        const autoTurn = ours || (!realUser && awaiting && (inbound?.kind === "plugin" || inbound?.kind === "non-user" || inbound === null));
        // 真实用户抢先：与 set/update/stop/close 共用同一个 scrubExecution（清核心执行事实+计数/频率+取消定时器）。
        const cleaned = realUser
          ? this.scrubExecution(agentId, fresh, { resetProgress: true })
          : fresh;
        const next: GoalDoc = {
          ...cleaned,
          updatedAt: now,
          // 宿主已开启新一轮（含子会话完成通知唤醒的父回合）：本机等待已自然结束，撤销兜底稳定窗，绝不抢发续跑。
          waitingLocal: undefined,
          switchRelay: undefined,
          resumeRequestedAt: undefined,
          // R57：任何新回合开始即作废唯一计划；自动续跑保留连续失败串与频率记录直到本轮正常结束。
          retryPlan: undefined,
          // 派单150（四点六.6）：任何回合一开始，旧 lastTurn 即不再是“最近回合结果”；若本轮未收到结束结果（如宿主被杀），
          // 上一回合必须为未知，绝不沿用更早一轮 completed 在重启后续跑（真实用户/自动续跑/插件回合一致）。
          lastTurn: undefined,
          awaitingAutoTurn: realUser ? undefined : (autoTurn ? false : fresh.awaitingAutoTurn),
          // R57 复测：真实宿主可能在 send 的 Promise 尚未返回（post-commit 还没写 sentAt/递增计数）时就先触发本插件自身续跑的 turn.before；
          // 此时保留这份待受理意图供 post-commit 完成原子计数，不能因 ours 提前清掉。已受理(sentAt 存在)的意图仍在此消费，真实用户则一律作废。
          continuationIntent: (realUser || awaiting || (ours && intent?.sentAt !== undefined)) ? undefined : fresh.continuationIntent,
          ...(autoTurn ? {
            autoTurn: {
              turnId: event.turnId,
              requirementDigest: this.requirementDigest(snap?.metadata),
              childDigest: this.childDigest(snap as any),
            },
          } : {}),
          // 派单145（设计四点五.8）：真实用户发消息开始新一轮即解除手动停止；手动暂停不在此解除。
          ...(realUser && fresh.obstruction?.reason === "user_stopped" ? { obstruction: undefined } : {}),
        };
        this.clearLocalRelease(agentId);
        await tx.write({ [GOAL_METADATA_KEY]: stripUndefinedDeep(next) });
      });
      if (inbound?.kind === "user" && !autoOwnedByMessageIdentity) { this.confirmPending.delete(agentId); }
        this.activeOperations.delete(agentId);
        await this.reconcile(agentId, { kind: "turn.before", turnId: event.turnId });
    } catch (error) {
      this.fail("回合前处理", error);
    }
  }

  private classifyFromLastTurn(turn: GoalLastTurn, provider: string, agentId: string): GoalStopReason {
    if (turn.outcome === "canceled") return "user_stopped";
    if (turn.outcome === "failed") return classifyTurnFailure(turn.message, turn.code, this.guardStatusOf(provider, agentId));
    return "unknown";
  }

  async onTurnAfter(event: { agent: { id: string; provider: string }; turnId: string | null; outcome: { kind: string; error?: { message?: string; code?: string }; reason?: string }; recovered?: boolean }): Promise<void> {
    if (this.disposed) return;
    this.beginOperation(event.agent.id);
    try { await this.onTurnAfterInner(event); } finally { this.endOperation(event.agent.id); }
  }

  private async onTurnAfterInner(event: { agent: { id: string; provider: string }; turnId: string | null; outcome: { kind: string; error?: { message?: string; code?: string }; reason?: string }; recovered?: boolean }): Promise<void> {
    if (this.disposed) return;
    try {
      const agentId = event.agent.id;
      await this.settleRemoteCaptures(agentId);
      const entries = await this.turnEntries(agentId, event.turnId);
      const text = lastUserMessageText(entries);
      const command = text === null ? null : parseGoalCommand(text);
      if (command) {
        const snapshot = await this.api().agents.ref(agentId).refresh();
        await this.applyCommand(agentId, command, event.agent.provider, snapshot?.agent?.model ?? null);
      }
      const assistantText = entries
        .filter(entry => entry.item?.type === "assistant_message" && typeof entry.item.text === "string")
        .map(entry => entry.item!.text as string)
        .join("\n");
      const marker = detectGoalMarker(assistantText);
      if (marker === "complete") { await this.closeGoal(agentId, "completed"); return; }
      if (marker === "cancelled") { await this.closeGoal(agentId, "cancelled"); return; }

      const now = this.clock.now();
      const inbound = latestInboundMessage(entries);
      const guardStatus = this.guardStatusOf(event.agent.provider, agentId);
      const outcomeKind = event.outcome?.kind ?? "unknown";
      // R57：失败分类/重置时间在进入事务前取好（只读、可能查询官方用量窗口）；切号中断的失败由真实切换事实接管，不排重试。
      let failureClass: GoalFailureClassification | undefined;
      let resetAt: number | null = null;
      if (guardStatus !== "switching" && outcomeKind === "failed") {
        failureClass = classifyGoalFailure(event.outcome?.error?.message, event.outcome?.error?.code, guardStatus);
        if (failureClass.kind === "quota") resetAt = await this.resolveQuotaResetAt(event.outcome?.error?.message, event.outcome?.error?.code, event.agent.provider, now);
      } else if (guardStatus !== "switching" && outcomeKind !== "completed" && outcomeKind !== "canceled") {
        failureClass = { kind: "transient", reason: "unknown" };
      }
      let committed = false;
      await this.options.tx.run(agentId, async tx => {
        const snap = (await tx.refresh())?.agent;
        const fresh = parseGoalDoc(snap?.metadata, agentId);
        if (!fresh || !goalVisible(fresh)) return;
        const mappedOutcome = outcomeKind === "completed" || outcomeKind === "failed" || outcomeKind === "canceled" ? outcomeKind : "unknown";
        // 重复/乱序的同一 turn.after（同一 turnId 同一结果）幂等忽略，不清除等待中的续跑意图/计数。
        if (event.turnId !== null && fresh.lastTurn && fresh.lastTurn.turnId === event.turnId && fresh.lastTurn.outcome === mappedOutcome) return;
        const ours = inbound?.kind === "plugin" && (inbound.messageId ?? "").startsWith(GOAL_MESSAGE_PREFIX);
        const externalPlugin = inbound?.kind === "plugin" && !ours;
        const realUser = inbound?.kind === "user";
        const autoRecorded = fresh.autoTurn !== undefined && (fresh.autoTurn.turnId === null || event.turnId === null || fresh.autoTurn.turnId === event.turnId);
        const auto = autoRecorded || ((fresh.autoTurn === undefined) && fresh.awaitingAutoTurn === true) || ours;
        const effectiveAuto = auto;
        const interruptedBySwitch = guardStatus === "switching" && (outcomeKind === "failed" || outcomeKind === "canceled");
        let lastTurn: GoalLastTurn;
        if (outcomeKind === "completed") lastTurn = { turnId: event.turnId, outcome: "completed", at: now };
        else if (outcomeKind === "failed") {
          lastTurn = {
            turnId: event.turnId,
            outcome: "failed",
            at: now,
            ...(truncated(event.outcome?.error?.message, 500) ? { message: truncated(event.outcome?.error?.message, 500)! } : {}),
            ...(truncated(event.outcome?.error?.code ?? undefined, 160) ? { code: truncated(event.outcome?.error?.code ?? undefined, 160)! } : {}),
          };
        } else if (outcomeKind === "canceled") {
          lastTurn = {
            turnId: event.turnId,
            outcome: "canceled",
            at: now,
            ...(truncated(event.outcome?.reason, 200) ? { cancelReason: truncated(event.outcome?.reason, 200)! } : {}),
          };
        } else lastTurn = { turnId: event.turnId, outcome: "unknown", at: now };
        if (interruptedBySwitch) lastTurn.interruptedBySwitch = true;
        if (event.recovered) lastTurn.recovered = true;

        let next: GoalDoc = {
          ...fresh,
          updatedAt: now,
          nativeGoalProvider: null,
          switchRelay: undefined,
          lastTurn,
          retryPlan: undefined,
          ...(outcomeKind === "completed" ? { failureStreak: undefined } : {}),
          continuationIntent: undefined,
          awaitingAutoTurn: undefined,
          autoTurn: undefined,
          resumeRequestedAt: undefined,
        };

        if (outcomeKind === "completed") {
          const toolCalls = entries.some(entry => entry.item?.type === "tool_call");
          if (effectiveAuto || (fresh.autoTurn !== undefined && autoRecorded)) {
            let progress = toolCalls;
            const baseline = fresh.autoTurn;
            if (!progress && baseline) {
              const reqChanged = baseline.requirementDigest !== undefined && baseline.requirementDigest !== this.requirementDigest(snap?.metadata);
              const childChanged = baseline.childDigest !== undefined && baseline.childDigest !== this.childDigest(snap as any);
              progress = reqChanged || childChanged;
            }
            const noProgress = progress ? 0 : (fresh.noProgressCount ?? 0) + 1;
            next.noProgressCount = noProgress;
            if (!fresh.paused && !(fresh.obstruction && fresh.obstruction.reason === "user_paused")) {
              if (noProgress >= GOAL_NO_PROGRESS_LIMIT) {
                next.obstruction = { reason: "no_progress", since: now };
              }
              // 自主续跑回合不解除任何已有停止原因（只有用户操作/真实用户回合正常结束/外部插件续上并正常结束才解除）。
              else if (fresh.obstruction) next.obstruction = fresh.obstruction;
            }
          } else if (realUser) {
            next.continuationCount = 0;
            next.noProgressCount = 0;
            // 真实用户回合正常结束：清除受阻/无进展/次数上限（手动停止已在回合开始解除；手动暂停不解除）。
            if (!fresh.paused && fresh.obstruction) next.obstruction = undefined;
          } else if (externalPlugin) {
            // 外部插件/账号插件自行续上的回合并正常结束：只清故障类受阻，不清零计数，绝不解除手动暂停或手动停止。
            if (fresh.obstruction && BLOCKED_REASONS.has(fresh.obstruction.reason)) next.obstruction = undefined;
          }
        } else if (outcomeKind === "failed") {
          if (interruptedBySwitch) {
            // 切号进行中先不写阻碍/计划；守卫落定后若确认真实切号走接力，否则还原真实上一回合失败再按 R57 排重试。
            next.retryPlan = undefined;
          } else if (failureClass) {
            const fields = this.failureFields(fresh, now, failureClass, resetAt, event.outcome?.error?.message);
            next.obstruction = fields.obstruction;
            next.retryPlan = fields.retryPlan;
            next.failureStreak = fields.failureStreak;
          }
        } else if (outcomeKind === "canceled") {
          if (!interruptedBySwitch) next = this.scrubExecution(agentId, next);
          if (guardStatus === "idle") next.obstruction = { reason: "user_stopped", since: now };
        } else if (failureClass) {
          const fields = this.failureFields(fresh, now, failureClass, null);
          next.obstruction = fields.obstruction;
          next.retryPlan = fields.retryPlan;
          next.failureStreak = fields.failureStreak;
        }
        await tx.write({ [GOAL_METADATA_KEY]: stripUndefinedDeep(next) });
        committed = true;
      });
      if (!committed) return;
      this.cancelTimers(agentId);
      this.confirmPending.delete(agentId);
      this.activeOperations.delete(agentId);
      await this.reconcile(agentId, { kind: "turn.after", turnId: event.turnId, outcome: { kind: outcomeKind }, provider: event.agent.provider });
    } catch (error) {
      this.fail("回合后处理", error);
    }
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
        // R56：切换（Provider 与 lastActiveProvider 不同）或新会话打开都由 reconcile 对比持久事实后统一判定；
        // 不在这里提前改写 lastActiveProvider，否则会抹掉“与切换前不同”的确定事实。
        const terminal = goal.obstruction !== undefined && STOPPED_REASONS.has(goal.obstruction.reason);
        if (guardStatus !== "idle") {
          if (goal.paused !== true && !terminal) {
            this.deferForSwitch(request.agentId, request.provider);
            if (guardStatus === "quota_wait") this.track(this.reconcile(request.agentId, { kind: "switch-status" }));
          }
        } else if (goal.paused !== true && !terminal) {
          this.cancelTimers(request.agentId);
          this.addTimer(request.agentId, () => {
            this.track(this.reconcile(request.agentId, { kind: "open.before", provider: request.provider }));
          }, this.delayMs);
        }
      }
    } else if ((request.reason === "resume" || request.reason === "create") && request.metadata?.[GOAL_METADATA_KEY] == null) {
      const agentId = request.agentId;
      const provider = request.provider;
      this.track((async () => {
        const created = await this.recoverOfflineGoal(agentId);
        if (!created || this.disposed) return;
        this.cancelTimers(agentId);
        this.addTimer(agentId, () => {
          this.track(this.reconcile(agentId, { kind: "open.before", provider }));
        }, this.delayMs);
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
    await this.options.tx.run(agentId, async tx => {
      const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (existing && existing.archivedAt === null) {
        await tx.write({ [GOAL_METADATA_KEY]: this.scrubExecution(agentId, { ...existing, archivedAt: this.clock.now() }, { clearWaiting: true }) });
      }
    });
    this.cancelTimers(agentId);
    this.confirmPending.delete(agentId);
    this.syncGuardTarget(agentId, null, null);
  }

  // ---- 启动扫描与宿主状态事件观察 ----

  async startupScan(): Promise<boolean> {
    if (this.disposed) return true;
    try {
      let cursor: string | undefined;
      for (let page = 0; page < 50; page++) {
        const result = await this.api().agents.list({ filter: { includeArchived: false }, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
        for (const { agent } of result.entries) {
          const id = agent.id;
          if (!id) continue;
          const goal = parseGoalDoc(agent.metadata, id);
          this.syncGuardTarget(id, agent.provider, goal);
          if (goalVisible(goal)) {
            this.fingerprint.set(id, this.fingerprintOf(agent, goal));
            await this.reconcile(id, { kind: "startup" });
            continue;
          }
          const parent = agent.labels?.["paseo.parent-agent-id"];
          if (typeof parent === "string" && parent.trim().length > 0) continue;
          if (agent.metadata?.[GOAL_METADATA_KEY] != null) continue;
          if (await this.recoverOfflineGoal(id)) {
            await this.reconcile(id, { kind: "startup" });
          }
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

  async startObservation(): Promise<boolean> {
    if (this.disposed || this.observation) return true;
    try {
      // R57追加D真机：带 parent-agent-id 的本机子会话可能是 background:true；观察订阅必须包含后台代理才能收到其完成/报错/关闭/移除事件。
      const result = await this.api().agents.list({ filter: { includeArchived: false, includeBackground: true }, page: { limit: 200 }, subscribe: {} });
      const subscription = result.subscription;
      if (!subscription) return false;
      if (this.disposed) {
        void subscription.release().catch(() => {});
        return true;
      }
      this.observation = subscription;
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
      seed(result.entries);
      this.observationUnsub = subscription.subscribe({
        snapshot: (snap: any) => { if (snap?.entries) seed(snap.entries); },
          update: (message: any) => {
            if (message?.type !== "agent_update") return;
            this.onAgentUpdate(message.payload);
          },
        });
      return true;
    } catch (error) {
      this.fail("状态观察建立", error);
      return false;
    }
  }

  /**
   * R56：记下一次确定的切换事实（账号切号守卫落定 / Provider 与 lastActiveProvider 不同 / 模型与 lastActiveModel 不同）。
   * 只清故障类受阻并授予“本次切换最多接力一次”的资格；暂停、用户手动停止、次数上限、连续无进展一律不解除，计数不清零。
   */
  private async applySwitchFact(
    agentId: string,
    kind: "guard" | "provider" | "model" | "provider-model",
    snap: GoalAgentSnapshot,
    accountSwitchId?: string,
  ): Promise<GoalDoc | undefined> {
    this.beginOperation(agentId);
    try { return await this.applySwitchFactInner(agentId, kind, snap, accountSwitchId); }
    finally { this.endOperation(agentId); }
  }

  private async applySwitchFactInner(
    agentId: string,
    kind: "guard" | "provider" | "model" | "provider-model",
    snap: GoalAgentSnapshot,
    accountSwitchId?: string,
  ): Promise<GoalDoc | undefined> {
    let updated: GoalDoc | undefined;
    await this.options.tx.run(agentId, async tx => {
      const freshSnap = await tx.refresh();
      const fresh = parseGoalDoc(freshSnap?.agent?.metadata, agentId);
      if (!fresh || !goalVisible(fresh)) return;
      const now = this.clock.now();
      const stopped = fresh.obstruction !== undefined && STOPPED_REASONS.has(fresh.obstruction.reason);
      const paused = fresh.paused === true;
      const next: GoalDoc = {
        ...fresh,
        updatedAt: now,
        lastActiveProvider: snap.provider,
        lastActiveModel: snap.model ?? null,
        ...(accountSwitchId !== undefined ? { lastSwitchId: accountSwitchId } : {}),
        switchRelay: undefined,
        retryPlan: undefined,
        continuationIntent: undefined,
        awaitingAutoTurn: undefined,
        autoTurn: undefined,
      };
      if (!stopped && !paused) {
        const fault = fresh.obstruction === undefined || !STOPPED_REASONS.has(fresh.obstruction.reason);
        if (fault) next.obstruction = undefined;
        if (fresh.lastTurn && (fresh.lastTurn.outcome === "failed" || fresh.lastTurn.outcome === "canceled")) {
          next.lastTurn = { ...fresh.lastTurn, interruptedBySwitch: true };
        }
        next.switchRelay = { id: `${kind}:${now}:${this.nonce()}`, at: now };
      } else if (paused) {
        next.switchRelay = undefined;
      }
      await tx.write({ [GOAL_METADATA_KEY]: stripUndefinedDeep(next) });
      updated = next;
    });
    return updated;
  }

  private fingerprintOf(agent: GoalAgentListItem, goal: GoalDoc): string {
    return JSON.stringify([
      agent.status, agent.provider ?? "", agent.model ?? "", goal.lastActiveProvider ?? "", goal.lastActiveModel ?? "",
      goal.revision, goal.continuationCount,
      goal.retryPlan?.id ?? "", goal.retryPlan?.at ?? "", goal.retryPlan?.failures ?? "", goal.retryPlan?.reason ?? "",
      goal.failureStreak?.count ?? "", goal.failureStreak?.firstFailureAt ?? "",
      goal.recentContinuations?.join(",") ?? "",
      goal.lastTurn?.outcome ?? "", goal.lastTurn?.turnId ?? "", goal.lastTurn?.at ?? "", goal.lastTurn?.interruptedBySwitch === true,
      goal.switchRelay?.id ?? "", goal.switchRelay?.at ?? "",
      goal.lastSwitchId ?? "",
      goal.paused === true, goal.obstruction?.reason ?? "", goal.obstruction?.since ?? "",
      goal.noProgressCount ?? 0, goal.continuationIntent?.key ?? "", goal.continuationIntent?.sentAt ?? "",
      goal.resumeRequestedAt ?? "", goal.awaitingAutoTurn === true, goal.autoTurn?.turnId ?? "",
      goal.remoteWait?.hosts?.map(h => `${h.serverId}:${h.connectedAt}`).join(",") ?? "",
      goal.remoteWait?.offline?.join(",") ?? "", goal.remoteWait?.unconfirmed === true, goal.remoteWait?.childrenUnknown === true,
      goal.waitingLocal === true,
      agent.waitingOn ?? "", agent.localWaitingOn ?? "", agent.backgroundWork?.count ?? "", agent.nextTurnPending ?? false,
      Array.isArray(agent.pendingPermissions) ? agent.pendingPermissions.length : "",
    ].join("|"));
  }

  /**
   * R52 补洞：回合处于 running 时收到 waitingOn>localWaitingOn 的原始快照，说明本回合已派出远端任务。
   * 必须在 onAgentUpdate 入口立即记录，不能等 200ms 去抖后的 reconcile（期间 waitingOn 可能已归零）。
   * 只读主机目录并持久化事实，不排任何轮询；运行中重复/相同内容由 patchGoal 的 sameJson 去重不重复写。
   */
  private observeRunningRemoteWait(agent: GoalAgentListItem, goal: GoalDoc): void {
    const agentId = agent.id;
    if (!agentId || this.disposed || goal.paused === true || !goalVisible(goal)) return;
    const waitingOn = agent.waitingOn ?? 0;
    const localWaitingOn = agent.localWaitingOn ?? 0;
    if (waitingOn <= localWaitingOn) return;
    const running = agent.status === "running" || agent.status === "initializing" || agent.nextTurnPending === true;
    if (!running) return;
    const work = this.captureRunningRemoteWait(agentId, goal).catch(error => this.fail("运行中远端等待记录", error));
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

  /** 等待同一会话已启动的运行中快照落盘（含落盘过程中新到达的），不新增查询或定时器。 */
  private async settleRemoteCaptures(agentId: string): Promise<void> {
    for (;;) {
      const set = this.remoteCaptures.get(agentId);
      if (!set || set.size === 0) return;
      await Promise.allSettled([...set]);
    }
  }

  /**
   * 记录“本次回合运行中确实出现过远端等待”的权威事实。主机目录暂时不可用、没有在线候选或探针无法确认时
   * 由 recordAuthoritativeRemoteHosts / evaluateRemoteWait 落为 unconfirmed/offline，绝不把空 hosts 当已确认完成。
   */
  private async captureRunningRemoteWait(agentId: string, goal: GoalDoc): Promise<void> {
    if (this.disposed) return;
    const rw = await this.recordAuthoritativeRemoteHosts(agentId, goal);
    if (rw === undefined || this.disposed) return;
    await this.patchGoal(agentId, (fresh, at) => {
      if (this.disposed || !goalVisible(fresh) || fresh.paused === true) return null;
      if (sameJson(fresh.remoteWait, rw) && fresh.waitingLocal === undefined) return null;
      return stripUndefinedDeep({ ...fresh, updatedAt: at, remoteWait: rw, waitingLocal: undefined });
    });
  }

  onAgentUpdate(payload: any): void {
    if (this.disposed || !payload) return;
    if (payload.kind === "remove") {
      const childId = payload.agentId;
      const parent = typeof childId === "string" ? this.childParents.get(childId) : undefined;
      if (typeof childId === "string") { this.fingerprint.delete(childId); this.childParents.delete(childId); this.childStatuses.delete(childId); }
      this.syncGuardTarget(payload.agentId, null, null);
      if (parent) { this.resetWaitPollState(parent); this.track(this.reconcile(parent, { kind: "child-change" })); }
      return;
    }
    if (payload.kind !== "upsert" || !payload.agent) return;
    const agent = payload.agent as GoalAgentListItem;
    const id = agent.id;
    if (!id) return;
    // R57 追加D：真实本机子会话有 parent-agent-id 标签。其完成/报错/关闭/归档（或移除）时立即核对父目标，不依赖父会话订阅通知。
    const parentId = typeof agent.labels?.["paseo.parent-agent-id"] === "string" ? agent.labels["paseo.parent-agent-id"]! : undefined;
    if (parentId) {
      const prevStatus = this.childStatuses.get(id);
      const status = String(agent.status ?? "");
      this.childParents.set(id, parentId);
      this.childStatuses.set(id, status);
      if (status !== "running" && status !== "initializing" && prevStatus !== status) {
        this.resetWaitPollState(parentId);
        this.track(this.reconcile(parentId, { kind: "child-change" }));
      }
    } else if (this.childParents.has(id)) {
      // 子会话标签被清掉时仍按已知父子关系收尾，避免旧等待永久悬挂。
      const oldParent = this.childParents.get(id)!;
      this.childParents.delete(id); this.childStatuses.delete(id);
      this.resetWaitPollState(oldParent);
      this.track(this.reconcile(oldParent, { kind: "child-change" }));
    }
    const goal = parseGoalDoc(agent.metadata, id);
    this.syncGuardTarget(id, agent.provider, goal);
    if (!goalVisible(goal)) { this.fingerprint.delete(id); return; }
    if (agent.status === "running") this.clearLocalRelease(id);
    // 先于指纹去重/去抖计时器：每个原始快照都在入口立即确认是否处于“运行中且远端等待为正”。
    this.observeRunningRemoteWait(agent, goal);
    const fp = this.fingerprintOf(agent, goal);
    if (this.fingerprint.get(id) === fp) return;
    this.fingerprint.set(id, fp);
    // 状态通知可用时事件驱动并立即复位该目标轮询退避；兜底沿用共享调度器。
    this.resetWaitPollState(id);
    this.addTimer(id, () => { this.track(this.reconcile(id, { kind: "agent-update" })); }, this.debounceMs);
  }

  // ---- 统一重新判定 ----

  private async reconcile(agentId: string, trigger: GoalReconcileTrigger, poll?: GoalWaitPollCache): Promise<void> {
    if (this.disposed) return;
    if (this.inFlight.has(agentId)) { this.pendingTrigger.set(agentId, trigger); return; }
    this.inFlight.add(agentId);
    try {
      await this.reconcileNow(agentId, trigger, poll);
    } catch (error) {
      this.fail("reconcile", error);
    } finally {
      this.inFlight.delete(agentId);
      const pending = this.pendingTrigger.get(agentId);
      if (pending) { this.pendingTrigger.delete(agentId); this.track(this.reconcile(agentId, pending)); }
    }
  }

  private isArchivedSnapshot(snapshot: any): boolean {
    if (!snapshot) return false;
    return snapshot.archived === true || (snapshot.archivedAt !== undefined && snapshot.archivedAt !== null);
  }

  private liveOf(snapshot: GoalAgentSnapshot): GoalLiveSnapshot {
    return {
      status: snapshot.status,
      nextTurnPending: snapshot.nextTurnPending,
      waitingOn: snapshot.waitingOn,
      localWaitingOn: snapshot.localWaitingOn,
      backgroundWork: snapshot.backgroundWork ?? null,
      pendingPermissions: snapshot.pendingPermissions,
    };
  }

  /**
   * 派单150：由快照事实派生的阻碍，只在事务内 fresh 事实仍与判定时一致才写。
   * 期间落了更新的 lastTurn、消费/更换了切换接力/继续资格，或已有更具体阻碍，一律不覆盖。
   */
  private async writeObstruction(agentId: string, obstruction: GoalObstruction, expected?: GoalDoc): Promise<GoalDoc | null> {
    return await this.patchGoal(agentId, (fresh, now) => {
      if (fresh.paused === true) return null;
      if (fresh.obstruction) return null;
      if (expected) {
        if (!sameJson(fresh.lastTurn ?? null, expected.lastTurn ?? null)) return null;
        if ((fresh.switchRelay?.id ?? null) !== (expected.switchRelay?.id ?? null)) return null;
        if ((fresh.resumeRequestedAt ?? null) !== (expected.resumeRequestedAt ?? null)) return null;
      }
      return stripUndefinedDeep({
        ...fresh,
        updatedAt: now,
        obstruction,
        continuationIntent: undefined,
        awaitingAutoTurn: undefined,
        autoTurn: undefined,
        resumeRequestedAt: undefined,
        remoteWait: undefined,
        waitingLocal: undefined,
      } as GoalDoc);
    });
  }

  /** R57：失败后按唯一规则源生成计划或终态阻碍（随目标文档持久化）。 */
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

  /** 限额重置时间来源：①失败文字时区换算；②官方 providers.listUsage 已用尽窗口最晚 resetsAt。都没有返回 null（不猜）。 */
  private async resolveQuotaResetAt(message: string | undefined | null, code: string | undefined | null, provider: string, now: number): Promise<number | null> {
    const fromText = parseQuotaResetAt(message, now);
    if (fromText !== null) return fromText;
    const listUsage = this.paseo?.providers?.listUsage;
    if (typeof listUsage !== "function") return null;
    try {
      const payload = await this.withTimeout(Promise.resolve().then(() => listUsage.call(this.paseo!.providers)), 5_000);
      return exhaustedQuotaResetFromUsage(payload, provider, now);
    } catch (error) {
      this.fail("用量窗口读取", error);
      return null;
    }
  }

  private async reconcileNow(agentId: string, trigger: GoalReconcileTrigger, poll?: GoalWaitPollCache): Promise<void> {
    const snapshot = await this.api().agents.ref(agentId).refresh();
    const snap = snapshot?.agent;
    let goal = parseGoalDoc(snap?.metadata, agentId);
    if (!snap) { this.syncGuardTarget(agentId, null, null); return; }
    if (this.isArchivedSnapshot(snap)) {
      // 派单150：已归档会话绝不发送（宿主发送会取消归档），也不落任何新阻碍/续跑意图。
      this.cancelTimers(agentId);
      this.confirmPending.delete(agentId);
      this.syncGuardTarget(agentId, null, null);
      return;
    }
    if (!goalVisible(goal)) { this.syncGuardTarget(agentId, snap.provider, null); return; }
    this.syncGuardTarget(agentId, snap.provider, goal);
    let now = this.clock.now();
    // R57-08：已按其原始剩余时长武装的最终重试唤醒若先于回拨后的墙钟到达，以单调定时器已到点为据
    // 把同一 plan 的墙钟 at 收敛到当前，避免墙钟回拨把已到期计划再推迟数小时/数天；仍是同一 id 只消费一次。
    if (trigger.kind === "retry-watch" && trigger.finalChunk === true && trigger.planId !== undefined && goal.retryPlan?.id === trigger.planId && goal.retryPlan.at > now) {
      const clamped = await this.patchGoal(agentId, (fresh, at) => {
        if (!fresh.retryPlan || fresh.retryPlan.id !== trigger.planId || fresh.retryPlan.at <= at) return null;
        return stripUndefinedDeep({ ...fresh, updatedAt: at, retryPlan: { ...fresh.retryPlan, at } });
      });
      if (clamped) goal = clamped;
      now = this.clock.now();
    }
    // R57 第三轮 B：插件停用/重载/升级/宿主强杀后，启动、观察重连与后续 reconcile 都以 turnId 对账最新回合并补走同一条 turn.after 处理。
    if (trigger.kind === "startup" || trigger.kind === "agent-update" || trigger.kind === "open.before" || trigger.kind === "closed-stable" || trigger.kind === "switch-settled") {
      goal = await this.reconcileMissedTurn(agentId, goal, snap);
    }
    const rawGoal = snap.metadata?.[GOAL_METADATA_KEY];
    if (goal && rawGoal && typeof rawGoal === "object" && Object.prototype.hasOwnProperty.call(rawGoal, "loop")) {
      // 旧 loop 只在唯一读取入口迁移；首次实际核对时顺手把同一规范化结果落盘，避免旧 loop 长期残留。
      const canonical = await this.patchGoal(agentId, (fresh, at) => stripUndefinedDeep({ ...fresh, updatedAt: at }));
      if (canonical) goal = canonical;
    }
    let live = this.liveOf(snap);
    const provider = snap.provider;

    // 1) 切号守卫（账号插件外部事实）：忙闲只决定“此刻不发消息”；quota_wait 如实记受阻 quota_wait，switching 暂缓。
    const guardStatus = this.guardStatusOf(provider, agentId);
    if (guardStatus !== "idle") {
      const terminal = goal.obstruction !== undefined && STOPPED_REASONS.has(goal.obstruction.reason);
      if (guardStatus === "switching") {
        this.deferForSwitch(agentId, provider);
        return;
      }
      if (guardStatus === "quota_wait") {
        // 手动暂停/终态不被额度受阻覆写。R57：守卫转为 quota_wait 时，已有普通失败阻碍按限额重新分类（保留失败串次数/首次时间），
        // 并排入限额重置计划；已在等待限额时不重复换计划。落定后本分支结束，由全局观察触发到点/接力判定。
        const needsQuotaPlan = goal.retryPlan === undefined || goal.retryPlan.mode === "transient" || goal.obstruction?.reason !== "quota_wait";
        if (goal.paused !== true && !terminal && needsQuotaPlan) {
          const source = goal.lastTurn;
          const resetAt = await this.resolveQuotaResetAt(source?.message, source?.code, provider, now);
          const updated = await this.patchGoal(agentId, (fresh, at) => {
            if (fresh.paused === true) return null;
            const freshTerminal = fresh.obstruction !== undefined && STOPPED_REASONS.has(fresh.obstruction.reason);
            if (freshTerminal) return null;
            const stillNeeded = fresh.retryPlan === undefined || fresh.retryPlan.mode === "transient" || fresh.obstruction?.reason !== "quota_wait";
            if (!stillNeeded) return null;
            const fields = this.failureFields(fresh, at, { kind: "quota", reason: "quota_wait" }, resetAt, source?.message, true);
            return stripUndefinedDeep({ ...fresh, updatedAt: at, obstruction: fields.obstruction, retryPlan: fields.retryPlan, failureStreak: fields.failureStreak });
          });
          if (updated) goal = updated;
        }
        // 保持/建立守卫观察：之后是否真实切号只看空闲时读到的持久编号，quota_wait 直接恢复 idle 不改编号就不算切换。
        this.deferForSwitch(agentId, provider);
        return;
      }
      this.deferForSwitch(agentId, provider);
      return;
    }
    if (trigger.kind === "switch-status") return;

    // 1.5) 派单145：真实切换事实。账号切号只认账号插件持久编号 lastSwitch 与目标文档 lastSwitchId 的差异；
    //      编号变化且守卫空闲算一次切换（重启后同样补判）。派单146-S S-1：首次见到编号不再一律当基线——
    //      lastSwitch.at 不早于最近回合结果/受阻时间（lastTurn.at 与 obstruction.since 较晚者）说明是文档建立后的
    //      真实新切号，须按切号处理；早于它或两者皆无才是升级前/重建前的历史编号，只记基线。
    //      会话 Provider/模型与上次活跃基线不同仍各算一次切换。守卫忙闲不再作为切号成功依据。
    const providerChanged = goal.lastActiveProvider !== null && provider !== goal.lastActiveProvider;
    const modelChanged = typeof goal.lastActiveModel === "string" && goal.lastActiveModel.length > 0 && (snap.model ?? null) !== goal.lastActiveModel;
    const accountLastSwitch = this.guardLastSwitchOf(provider, agentId);
    const accountFirstSight = accountLastSwitch !== null && goal.lastSwitchId === undefined;
    const accountChanged = accountLastSwitch !== null && goal.lastSwitchId !== undefined && goal.lastSwitchId !== accountLastSwitch.id;
    const lastFactAt = Math.max(goal.lastTurn?.at ?? Number.NEGATIVE_INFINITY, goal.obstruction?.since ?? Number.NEGATIVE_INFINITY);
    const firstSightIsNewSwitch = accountFirstSight
      && Number.isFinite(lastFactAt)
      && accountLastSwitch.at >= lastFactAt;
    const accountBaselineOnly = accountFirstSight && !firstSightIsNewSwitch;
    let switchApplied = false;
    if (accountBaselineOnly && !providerChanged && !modelChanged) {
      // 首次见到的编号早于最近回合/受阻，或尚无任何回合/受阻事实：升级前/守卫重建前的历史编号，只记基线。
      const baselineId = accountLastSwitch.id;
      const updated = await this.patchGoal(agentId, (fresh) => (
        fresh.lastSwitchId === baselineId ? null : stripUndefinedDeep({ ...fresh, lastSwitchId: baselineId })
      ));
      if (updated) goal = updated;
    } else if (accountChanged || firstSightIsNewSwitch || accountBaselineOnly || providerChanged || modelChanged) {
      const kind = accountChanged || firstSightIsNewSwitch ? "guard" : providerChanged && modelChanged ? "provider-model" : providerChanged ? "provider" : "model";
      const updated = await this.applySwitchFact(agentId, kind, snap, accountLastSwitch?.id);
      if (updated) goal = updated;
      switchApplied = true;
      this.cancelTimers(agentId);
    }
    // 未能由持久编号/Provider/模型基线确认的“切换中断”不授予接力：还原为真实上一回合结果，按受阻/已停等用户。
    // （典型：旧版账号插件没有 lastSwitch，仅观察到 switching→idle；或首次见到的历史编号早于最近回合/受阻。）
    if (!switchApplied && goal.lastTurn?.interruptedBySwitch === true && goal.switchRelay === undefined && goal.continuationIntent === undefined) {
      const updated = await this.patchGoal(agentId, (fresh, at) => {
        if (!fresh.lastTurn?.interruptedBySwitch || fresh.switchRelay !== undefined || fresh.continuationIntent !== undefined) return null;
        const lastTurn: GoalLastTurn = { ...fresh.lastTurn };
        delete lastTurn.interruptedBySwitch;
        return stripUndefinedDeep({ ...fresh, updatedAt: at, lastTurn });
      });
      if (updated) goal = updated;
    }

    // 2) 回落事实：守卫已放行时把切号期间暂缓的失败/中止落盘为阻碍。error/closed 只是宿主实时状态，绝不落盘为阻碍。
    if (goal.paused !== true && !goal.obstruction && goal.resumeRequestedAt === undefined && goal.lastTurn?.interruptedBySwitch !== true) {
      const liveRunning = snap.status === "running" || snap.nextTurnPending === true;
      if (goal.lastTurn?.outcome === "failed") {
        // R57：升级前/崩溃前未落计划的失败事实补排节奏（正常路径 onTurnAfter 已事务内落盘计划）。
        const failure = classifyGoalFailure(goal.lastTurn.message, goal.lastTurn.code, "idle");
        const resetAt = failure.kind === "quota" ? await this.resolveQuotaResetAt(goal.lastTurn.message, goal.lastTurn.code, provider, now) : null;
        const expectedTurn = goal.lastTurn;
        const updated = await this.patchGoal(agentId, (fresh, at) => {
          if (fresh.paused === true || fresh.obstruction || fresh.retryPlan || fresh.resumeRequestedAt !== undefined) return null;
          if (fresh.lastTurn?.outcome !== "failed" || fresh.lastTurn.turnId !== expectedTurn.turnId || fresh.lastTurn.at !== expectedTurn.at) return null;
          const fields = this.failureFields(fresh, at, failure, resetAt, fresh.lastTurn.message);
          return stripUndefinedDeep({ ...fresh, updatedAt: at, obstruction: fields.obstruction, retryPlan: fields.retryPlan, failureStreak: fields.failureStreak });
        });
        if (updated) goal = updated;
      } else if (goal.lastTurn?.outcome === "canceled" && !liveRunning && snap.status !== "running" && !snap.nextTurnPending) {
        const updated = await this.writeObstruction(agentId, { reason: "user_stopped", since: goal.lastTurn.at }, goal);
        if (updated) goal = updated;
      }
    }

    // 2.5) R52：运行中的权威快照已显示 waitingOn>localWaitingOn（本回合正在等远端任务）：立即记录候选主机事实，
    // 不等到 idle；只读目录落盘、不排轮询。否则回合内断线使 waitingOn 归零后，结束回合会误以为无等待而续跑。
    if ((snap.status === "running" || snap.status === "initializing") && goal.paused !== true) {
      const waitingOn = snap.waitingOn ?? 0;
      const localWaitingOn = snap.localWaitingOn ?? 0;
      if (waitingOn > localWaitingOn) {
        const rw = await this.recordAuthoritativeRemoteHosts(agentId, goal);
        if (rw !== undefined) {
          const updated = await this.patchGoal(agentId, (fresh, at) => {
            if (!goalVisible(fresh) || fresh.paused === true) return null;
            if (sameJson(fresh.remoteWait, rw) && fresh.waitingLocal === undefined) return null;
            return stripUndefinedDeep({ ...fresh, updatedAt: at, remoteWait: rw, waitingLocal: undefined });
          });
          if (updated) goal = updated;
        }
      }
    }

    // 2b) R57 升级兼容/切号打断还原：旧文档仍停在可重试阻碍而没有计划（或切号未确认真实发生还原了上一回合失败）时，按当前规则补排计划。
    if (goal.paused !== true && goal.retryPlan === undefined && goal.obstruction && RETRYABLE_REASONS.has(goal.obstruction.reason) && goal.resumeRequestedAt === undefined) {
      const expectedReason = goal.obstruction.reason;
      const failure: GoalFailureClassification = expectedReason === "quota_wait" ? { kind: "quota", reason: "quota_wait" } : { kind: "transient", reason: expectedReason };
      const resetAt = failure.kind === "quota" ? await this.resolveQuotaResetAt(goal.lastTurn?.message, goal.lastTurn?.code, provider, now) : null;
      const updated = await this.patchGoal(agentId, (fresh, at) => {
        if (fresh.paused === true || fresh.retryPlan || fresh.resumeRequestedAt !== undefined) return null;
        if (fresh.obstruction?.reason !== expectedReason) return null;
        const fields = this.failureFields(fresh, at, failure, resetAt, fresh.lastTurn?.message);
        return stripUndefinedDeep({ ...fresh, updatedAt: at, obstruction: fields.obstruction, retryPlan: fields.retryPlan, failureStreak: fields.failureStreak });
      });
      if (updated) goal = updated;
    }

    // 3) 等待事实：本机子会话/后台工作/跨主机远端等待（断线、重连稳定期、子会话复核），绝不设上限、到期不续跑。
    // R57-05/06：等待复核不依赖宿主是否报 idle/closed；error 镜像只要文档已有等待事实，也走同一套探针/本机子会话复核。
    const settledHost = snap.status === "idle" || snap.status === "closed";
    const errorWithWaitingDoc = snap.status === "error" && (goal.remoteWait !== undefined || goal.waitingLocal === true);
    if ((settledHost || errorWithWaitingDoc) && goal.paused !== true) {
      const waitingOn = snap.waitingOn ?? 0;
      const localWaitingOn = snap.localWaitingOn ?? 0;
      const backgroundActive = (snap.backgroundWork?.count ?? 0) > 0;
      if (waitingOn > 0) {
        this.cancelTimers(agentId);
        if (waitingOn > localWaitingOn) {
          const rw = await this.recordAuthoritativeRemoteHosts(agentId, goal);
          if (rw !== undefined) {
            const updated = await this.patchGoal(agentId, (fresh, at) => {
              if (sameJson(fresh.remoteWait, rw) && fresh.waitingLocal === undefined) return null;
              return stripUndefinedDeep({ ...fresh, updatedAt: at, remoteWait: rw, waitingLocal: undefined });
            });
            if (updated) goal = updated;
          }
        } else if (goal.remoteWait !== undefined || goal.waitingLocal === true) {
          const updated = await this.patchGoal(agentId, (fresh, at) => {
            if (fresh.remoteWait === undefined && fresh.waitingLocal !== true) return null;
            return stripUndefinedDeep({ ...fresh, updatedAt: at, remoteWait: undefined, waitingLocal: undefined });
          });
          if (updated) goal = updated;
        }
      } else if (!backgroundActive) {
        const localPre = await this.hasLocalChildren(agentId);
        if (goal.remoteWait && goal.remoteWait.hosts.length > 0) {
          const evaluated = await this.evaluateRemoteWait(agentId, goal.remoteWait, now, poll);
          if (!evaluated.resolved) {
            const observedChange = !sameJson(goal.remoteWait, evaluated.rw);
            const updated = await this.patchGoal(agentId, (fresh, at) => {
              if (sameJson(fresh.remoteWait, evaluated.rw)) return null;
              return stripUndefinedDeep({ ...fresh, updatedAt: at, remoteWait: evaluated.rw });
            });
            if (updated) goal = updated;
            this.cancelTimers(agentId);
            if (observedChange || evaluated.rw.stableUntil !== undefined) this.waitPollLevel.delete(agentId);
            this.scheduleWaitPoll(agentId, now);
            return;
          }
          // 所有记录主机在线、重连稳定期已过且探针确认无运行中子会话 → 清除远端等待事实后继续判定。
          const updated = await this.patchGoal(agentId, (fresh, at) => {
            if (fresh.remoteWait === undefined) return null;
            return stripUndefinedDeep({ ...fresh, updatedAt: at, remoteWait: undefined, ...(localPre ? { waitingLocal: true } : { waitingLocal: undefined }) });
          });
          if (updated) goal = updated;
        } else if (goal.remoteWait && goal.remoteWait.unconfirmed === true) {
          // 观测等待时主机目录不可用或无法定位主机：与已记录候选同一公开接口核验路径（稳定期+探针），无法核实绝不续跑。
          const evaluated = await this.evaluateRemoteWait(agentId, goal.remoteWait, now, poll);
          const observedChange = !sameJson(goal.remoteWait, evaluated.rw);
          const updated = await this.patchGoal(agentId, (fresh, at) => {
            if (sameJson(fresh.remoteWait, evaluated.rw)) return null;
            return stripUndefinedDeep({ ...fresh, updatedAt: at, remoteWait: evaluated.rw });
          });
          if (updated) goal = updated;
          this.cancelTimers(agentId);
          if (observedChange) this.waitPollLevel.delete(agentId);
          this.scheduleWaitPoll(agentId, now);
          return;
        } else {
          if (localPre) {
            this.clearLocalRelease(agentId);
            if (goal.waitingLocal !== true) {
              const updated = await this.patchGoal(agentId, (fresh, at) => fresh.waitingLocal === true ? null : stripUndefinedDeep({ ...fresh, updatedAt: at, waitingLocal: true }));
              if (updated) goal = updated;
            }
          } else if (goal.waitingLocal === true) {
            // 无订阅子会话刚结束：不立即抢发，留很短稳定窗确认宿主没有排队/刚启动的回合；有订阅的宿主通知会先开启父回合使本等待自然消失。
            if (trigger.kind !== "local-release" || !this.localReleaseReady.has(agentId)) {
              this.armLocalRelease(agentId);
              this.scheduleWaitPoll(agentId, now);
              return;
            }
            this.localReleaseReady.delete(agentId);
            const updated = await this.patchGoal(agentId, (fresh, at) => fresh.waitingLocal === true ? stripUndefinedDeep({ ...fresh, updatedAt: at, waitingLocal: undefined }) : null);
            if (updated) goal = updated;
          }
        }
      }
    }

    live = this.liveOf(snap);
    // R57-05/06：decide 是唯一判定；只要还有等待事实，绝不进入重试/发送路径，并保持有界轮询复核。
    // running 时只搁置不探针、不发送；idle/closed/error 的未解除等待继续由同一计时器复核，解除后同一 reconcile 再走 decide。
    const waitingNow = hasWaitingWork(goal, live);
    if (waitingNow && (goal.retryPlan !== undefined || snap.status !== "running")) {
      this.cancelTimers(agentId);
      this.clearClosedWait(agentId);
      if (snap.status !== "running" && snap.status !== "initializing") this.scheduleWaitPoll(agentId, now);
      return;
    }
    if (!waitingNow) this.resetWaitPollState(agentId);
    // R57 第三轮：存在持久待发记录且不是本进程在途 → 仅由待发协议决定重发/确认/到期人工。
    if (goal.continuationIntent !== undefined && goal.continuationIntent.sentAt === undefined && this.pendingSends.get(agentId) !== goal.continuationIntent.messageId) {
      await this.reconcilePendingDelivery(agentId, goal, snap, now);
      return;
    }
    let decision: GoalDecision = decide({ doc: goal, live }, now, this.windowMs, this.cadence);

    // 4) R57：由事实派生的发送失败/续跑未生效(turn_failed 遗留)按临时错误排计划；旧计划的频率停下写实阻碍。
    if (!goal.obstruction && decision.state === "blocked" && (decision.reason === "relay_missed" || decision.reason === "send_failed" || decision.reason === "turn_failed")) {
      const reason = decision.reason;
      const detail = reason === "turn_failed" ? goal.lastTurn?.message : undefined;
      const updated = await this.patchGoal(agentId, (fresh, at) => {
        if (fresh.paused === true || fresh.obstruction || fresh.retryPlan) return null;
        const fields = this.failureFields(fresh, at, { kind: "transient", reason }, null, detail);
        return stripUndefinedDeep({
          ...fresh, updatedAt: at, ...fields,
          continuationIntent: undefined, awaitingAutoTurn: undefined, autoTurn: undefined,
          resumeRequestedAt: undefined, switchRelay: undefined,
        });
      });
      if (updated) goal = updated;
      decision = decide({ doc: goal, live }, now, this.windowMs, this.cadence);
    }
    if (!goal.obstruction && decision.state === "stopped" && decision.reason === "too_frequent") {
      const updated = await this.patchGoal(agentId, (fresh, at) => {
        if (fresh.paused === true || fresh.obstruction) return null;
        return stripUndefinedDeep({ ...fresh, updatedAt: at, obstruction: { reason: "too_frequent", since: at }, retryPlan: undefined, failureStreak: undefined });
      });
      if (updated) goal = updated;
      decision = decide({ doc: goal, live }, now, this.windowMs, this.cadence);
    }
    if (decision.reason === "relay_missed") this.confirmPending.delete(agentId);
    // 切换接力资格只在本次切换内有效：已被暂停/已停/受阻（含切换后新回合失败）即消费掉，不留给下一次普通事件重发。
    if (goal.switchRelay !== undefined && ["blocked", "stopped", "conversing", "paused", "hidden"].includes(decision.state)) {
      const updated = await this.patchGoal(agentId, (fresh, at) => {
        if (!fresh.switchRelay) return null;
        return stripUndefinedDeep({ ...fresh, updatedAt: at, switchRelay: undefined });
      });
      if (updated) goal = updated;
    }

    // 5) 已发出的续跑意图等待回合开始：确保确认窗口定时器在位（重启后也能收尾，不重发）。
    if (decision.state === "resuming" && decision.action === "none" && decision.recheckAt !== null) {
      if (!this.confirmPending.has(agentId)) {
        this.confirmPending.add(agentId);
        this.addTimer(agentId, () => { this.track(this.reconcile(agentId, { kind: "confirm", since: now })); }, Math.max(0, decision.recheckAt - now));
      }
      return;
    }

    if (decision.state === "waiting_retry") {
      if (goal.retryPlan) this.scheduleRetryWake(agentId, goal.retryPlan, now);
      this.clearClosedWait(agentId);
      return;
    }
    if (decision.state !== "resuming" || decision.action !== "continue") { this.clearClosedWait(agentId); this.clearRetryWake(agentId); return; }
    this.clearRetryWake(agentId);
    if (snap.status === "closed" && trigger.kind !== "closed-stable") {
      // 派单150（四点六.3）：closed 与 idle 同判定，但续跑前必须稳定10秒；期间新事件不顺延、不发送；到点重新读取再判定。
      this.armClosedWait(agentId);
      return;
    }
    await this.sendContinuation(agentId, goal, snap, trigger);
  }

  private async withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
    let handle: number | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<T>((_, reject) => {
          handle = this.clock.setTimer(() => reject(new Error("remote query timeout")), ms);
        }),
      ]);
    } finally {
      if (handle !== undefined) this.clock.clearTimer(handle);
    }
  }

  private async hasLocalChildren(agentId: string): Promise<boolean> {
    try {
      const result = await this.api().agents.list({
        filter: { labels: { "paseo.parent-agent-id": agentId }, includeBackground: true },
        page: { limit: 200 },
      });
      if (result.pageInfo.hasMore) return true;
      return result.entries.some(({ agent }) => agent.status === "running" || agent.status === "initializing");
    } catch {
      return true; // 读不全/读失败：不确定就不动。
    }
  }

  /**
   * 将主机目录快照收敛为等待候选：已有候选原样保留并刷新在线连接指纹；无任何候选但已有权威的
   * “远端等待为正”观测时，至少把目录中未禁用的其他主机列为离线/不可核实候选，绝不伪造成空的已确认记录。
   */
  private remoteWaitCandidates(directory: { self?: { serverId?: string }; hosts: ReadonlyArray<GoalHostRow> }, prev?: GoalRemoteWait): GoalRemoteWaitHost[] {
    const selfId = directory.self?.serverId;
    const byId = new Map<string, GoalRemoteWaitHost>((prev?.hosts ?? []).map(h => [h.serverId, { ...h }]));
    for (const row of directory.hosts ?? []) {
      if (!row?.serverId || row.serverId === selfId) continue;
      if (row.status !== "online" || !row.connectedAt) continue;
      byId.set(row.serverId, { serverId: row.serverId, label: row.label ?? byId.get(row.serverId)?.label ?? null, connectedAt: row.connectedAt });
    }
    if (byId.size === 0) {
      for (const row of directory.hosts ?? []) {
        if (!row?.serverId || row.serverId === selfId || row.enabled === false || row.status === "disabled") continue;
        byId.set(row.serverId, { serverId: row.serverId, label: row.label ?? null, connectedAt: null });
      }
    }
    return [...byId.values()];
  }

  private async recordAuthoritativeRemoteHosts(agentId: string, goal: GoalDoc): Promise<GoalRemoteWait | undefined> {
    const hostsApi = this.api().hosts;
    const prev = goal.remoteWait;
    // 旧宿主/替身未提供 hosts 接口：不做跨主机持久等待（真实 Paseo 0.22.2+ 始终提供）。
    if (!hostsApi?.list) return undefined;
    let directory: { self?: { serverId?: string }; hosts: ReadonlyArray<GoalHostRow> };
    try {
      directory = await this.withTimeout(hostsApi.list(), GOAL_REMOTE_QUERY_TIMEOUT_MS);
    } catch {
      return { ...(prev ?? { hosts: [] }), unconfirmed: true, offline: undefined, childrenUnknown: undefined };
    }
    const rw: GoalRemoteWait = { hosts: this.remoteWaitCandidates(directory, prev) };
    if (prev?.since !== undefined) rw.since = prev.since;
    // 已权威观测到 waitingOn>localWaitingOn，但目录给不出任何可定位主机：按状态未知继续等待，不能当已确认无等待。
    if (rw.hosts.length === 0) rw.unconfirmed = true;
    return rw;
  }

  private async evaluateRemoteWait(agentId: string, rw: GoalRemoteWait, now: number, pollCache?: GoalWaitPollCache): Promise<{ rw: GoalRemoteWait; resolved: boolean }> {
    const hostsApi = this.api().hosts;
    if (!hostsApi?.list) return { rw: { ...rw, unconfirmed: true, offline: undefined, childrenUnknown: undefined }, resolved: false };
    const cache: GoalWaitPollCache = pollCache ?? { remote: new Map() };
    let directory: { self?: { serverId?: string }; hosts: ReadonlyArray<GoalHostRow> };
    try {
      // 同一轮所有等待目标共享一次主机目录 RPC。
      cache.directory ??= Promise.resolve(hostsApi.list());
      directory = await this.withTimeout(cache.directory, GOAL_REMOTE_QUERY_TIMEOUT_MS);
    } catch {
      return { rw: { ...rw, unconfirmed: true, offline: undefined, childrenUnknown: undefined }, resolved: false };
    }
    const byId = new Map((directory.hosts ?? []).map(row => [row.serverId, row]));
    let hosts = rw.hosts.map(h => ({ ...h }));
    if (hosts.length === 0) {
      // 观测时目录失败/无在线候选的 unconfirmed 记录：目录恢复后据实落为具名候选并照常稳定期+探针，不直接放行。
      hosts = this.remoteWaitCandidates(directory, undefined);
      if (hosts.length === 0) return { rw: { hosts: [], unconfirmed: true, offline: undefined, childrenUnknown: undefined, ...(rw.since !== undefined ? { since: rw.since } : {}) }, resolved: false };
    }
    const next: GoalRemoteWait = { hosts };
    if (rw.since !== undefined) next.since = rw.since;
    let stableUntil = rw.stableUntil;
    const offline: string[] = [];
    for (const rec of next.hosts) {
      const row = byId.get(rec.serverId);
      if (!row || row.status !== "online" || !row.connectedAt) {
        offline.push(rec.label?.trim() || rec.serverId);
        continue;
      }
      if (rec.connectedAt !== row.connectedAt) {
        // 记录了新的上线时刻（重连）：重新计算订阅恢复稳定期。
        rec.connectedAt = row.connectedAt;
        rec.label = row.label ?? rec.label;
        const at = Date.parse(row.connectedAt);
        stableUntil = (Number.isFinite(at) ? at : now) + GOAL_REMOTE_RECONNECT_STABLE_MS;
      }
      if (row.label !== undefined && row.label !== null) rec.label = row.label;
    }
    if (offline.length > 0) {
      return { rw: { ...next, offline, unconfirmed: undefined, childrenUnknown: undefined }, resolved: false };
    }
    if (stableUntil !== undefined && now < stableUntil) {
      return { rw: { ...next, stableUntil }, resolved: false };
    }
    // 稳定期已过（或同连接）：同一轮同一主机只建一次客户端、只列一次子会话，再按 parent-agent-id 分发给各父目标。
    let anyRunning = false;
    let probeFailed = false;
    cache.remote ??= new Map();
    for (const rec of next.hosts) {
      if (!hostsApi.client) { probeFailed = true; break; }
      // R57 第四轮 D/T3：过滤条件必须交给服务端，同父同主机请求可合并；每父独立翻完所有页，未知绝不当成运行。
      const probeKey = `${rec.serverId}\u0000${agentId}`;
      let probe = cache.remote.get(probeKey);
      if (!probe) {
        probe = (async () => {
          let client: GoalHostClient | undefined;
          try {
            client = await this.withTimeout(hostsApi.client!(rec.serverId), GOAL_REMOTE_QUERY_TIMEOUT_MS);
            let cursor: string | undefined;
            const seen = new Set<string>();
            let running = false;
            for (let pageNo = 0; pageNo < 1000; pageNo += 1) {
              const result: any = await this.withTimeout(client.agents.list({
                filter: { labels: { "paseo.parent-agent-id": agentId }, includeBackground: true },
                page: { limit: 200, ...(cursor ? { cursor } : {}) },
              }), GOAL_REMOTE_QUERY_TIMEOUT_MS);
              if (!result || !Array.isArray(result.entries)) return { failed: true, hasMore: false, runningParents: new Set<string>() };
              for (const { agent } of result.entries) {
                const parentId = agent.labels?.["paseo.parent-agent-id"];
                if (typeof parentId === "string" && parentId !== agentId) continue;
                if (agent.status === "running" || agent.status === "initializing") running = true;
              }
              const more = result.pageInfo?.hasMore === true;
              if (!more) return { failed: false, hasMore: false, runningParents: running ? new Set([agentId]) : new Set<string>() };
              const nextCursor: unknown = result.pageInfo?.nextCursor ?? result.pageInfo?.cursor;
              if (typeof nextCursor !== "string" || nextCursor.length === 0 || nextCursor === cursor || seen.has(nextCursor)) {
                return { failed: true, hasMore: true, runningParents: new Set<string>() };
              }
              seen.add(nextCursor);
              cursor = nextCursor;
            }
            return { failed: true, hasMore: true, runningParents: new Set<string>() };
          } catch {
            return { failed: true, hasMore: false, runningParents: new Set<string>() };
          } finally {
            if (client?.dispose) { try { await client.dispose(); } catch { /* 释放失败不影响判定 */ } }
          }
        })();
        cache.remote.set(probeKey, probe);
      }
      const probed = await probe;
      if (probed.failed) probeFailed = true;
      if (probed.hasMore || probed.runningParents.has(agentId)) anyRunning = true;
    }
    if (probeFailed) return { rw: { ...next, childrenUnknown: true }, resolved: false };
    if (anyRunning) return { rw: next, resolved: false };
    return { rw: next, resolved: true };
  }

  private async sendContinuation(agentId: string, goal: GoalDoc, snap: GoalAgentSnapshot, trigger: GoalReconcileTrigger): Promise<void> {
    const isSwitchGrant = goal.switchRelay !== undefined;
    const isRelay = isSwitchGrant || trigger.kind === "open.before";
    let openRequirements: string | undefined;
    if (!isRelay && this.options.getOpenRequirements) {
      try {
        openRequirements = formatOpenRequirementsIndex(await this.options.getOpenRequirements(agentId));
      } catch (error) {
        this.fail("未闭需求索引读取", error);
      }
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
    const text = isRelay ? buildGoalRelayMessage(goal) : buildGoalContinuationMessage(goal, goal.continuationCount + 1, openRequirements);
    const action = isRelay ? "goal-relay" : "goal-continue";
    const continuationRef = `r${goal.revision}-c${goal.continuationCount + 1}`;
    const ref = isRelay
      ? String(goal.revision)
      : turnId
        ? `${continuationRef}-${createHash("sha256").update(turnId).digest("hex").slice(0, 8)}`
        : continuationRef;

    // 发送前重新取一次实时事实再判定（约束 7.3）；结果有变就放弃发送。
    const freshSnapshot = await this.api().agents.ref(agentId).refresh();
    const freshSnap = freshSnapshot?.agent;
    if (!freshSnap || this.isArchivedSnapshot(freshSnap)) return;
    const freshDoc = parseGoalDoc(freshSnap.metadata, agentId);
    if (!goalVisible(freshDoc)) return;
    const freshLive = this.liveOf(freshSnap);
    // R57 × R52 二次闸门：即使重试唤醒/手动触发恰好与远端等待捕获并发，等待事实仍在时绝不进入授权或发送。
    if (hasWaitingWork(freshDoc, freshLive)) return;
    const pre = decide({ doc: freshDoc, live: freshLive }, this.clock.now(), this.windowMs, this.cadence);
    if (pre.state !== "resuming" || pre.action !== "continue") return;

    // 约束 7.2：发送前先写入以 turnId 为准的幂等键与续跑意图（同一事务）。
    let authorized = false;
    let outboundMessageId: string | undefined;
    await this.options.tx.run(agentId, async tx => {
      const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!fresh || !goalVisible(fresh)) return;
      if (hasWaitingWork(fresh, freshLive)) return;
      const resumeOverride = fresh.resumeRequestedAt !== undefined;
      const switchOverride = fresh.switchRelay !== undefined;
      const planOverride = !switchOverride && !resumeOverride && fresh.retryPlan !== undefined && fresh.retryPlan.at <= now;
      if (fresh.paused === true || (fresh.obstruction !== undefined && !planOverride)) return;
      // 裁决2：授权写入前于同一事务窗口重读实时宿主；稳定窗后宿主才开始的父回合/排队回合会让本次授权放弃。
      if (!(await this.hostReadyForDelivery(agentId, fresh)).ok) return;
      const authKey = switchOverride && fresh.switchRelay
        ? `switch:${fresh.switchRelay.id}:${turnKeyOf(fresh.lastTurn)}`
        : planOverride && fresh.retryPlan
          ? `plan:${fresh.retryPlan.id}:${turnKeyOf(fresh.lastTurn)}`
          : key;
      if (!resumeOverride && !switchOverride) {
        if (fresh.continuationIntent !== undefined) return;
        if ((fresh.continuedTurnIds ?? []).includes(authKey) || (!planOverride && fresh.lastContinuedTurnId !== null && fresh.lastContinuedTurnId === turnId && turnId !== null)) return;
        // R57 频率保护在事务内再核一次（避免并发触发绕过 5分钟5次）；切号接力由独立“每次切换至多一次”约束。
        if (isTooFrequent(fresh, now, this.cadence)) return;
      }
      // R57 追加：授权那一刻就固定并持久本次续跑的唯一 messageId（发送时原样复用），turn.before 以它对照入站消息身份。
      // R57 第三轮：编号、完整正文、动作、授权时间、尝试次数在同一授权事务落盘；之后只重发这份记录，正文不重拼。
      const intent: GoalContinuationIntent = { key: authKey, turnId, at: now, messageId: `${GOAL_MESSAGE_PREFIX}${action}:${agentId}:${ref}:${this.nonce()}`, text, action, attempts: 0, lastAttemptAt: now };
      outboundMessageId = intent.messageId;
      const continued = [...(fresh.continuedTurnIds ?? [])];
      if (!continued.includes(authKey)) continued.push(authKey);
      const next: GoalDoc = {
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
      };
      await tx.write({ [GOAL_METADATA_KEY]: stripUndefinedDeep(next) });
      authorized = true;
    });
    if (!authorized || !outboundMessageId) return;
    await this.deliverPending(agentId, outboundMessageId);
  }

  /** R57-04：同一 messageId 的受理确认/恢复确认共用；意图身份永远按 messageId 对齐。 */
  private async commitAcceptedContinuation(agentId: string, messageId: string, sentAt: number, freshSnap: GoalAgentSnapshot): Promise<boolean> {
    let committed = false;
    await this.options.tx.run(agentId, async tx => {
      const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!fresh || !goalVisible(fresh)) return;
      if (fresh.paused === true || fresh.obstruction !== undefined) return;
      if (fresh.continuationIntent?.messageId !== messageId || fresh.continuationIntent.sentAt !== undefined) return;
      // 已受理：保留编号/授权事实用于 turn.before 身份与确认窗；清掉待发正文/动作/尝试计数，后续不再重发。
      const committedIntent: GoalContinuationIntent = { key: fresh.continuationIntent.key, turnId: fresh.continuationIntent.turnId, at: fresh.continuationIntent.at, messageId, sentAt };
      const next: GoalDoc = {
        ...fresh,
        updatedAt: this.clock.now(),
        continuationCount: fresh.continuationCount + 1,
        continuationIntent: committedIntent,
        awaitingAutoTurn: fresh.autoTurn !== undefined ? fresh.awaitingAutoTurn : true,
        autoTurn: fresh.autoTurn,
        nativeGoalProvider: null,
        lastActiveProvider: freshSnap.provider,
        lastActiveModel: freshSnap.model,
      };
      await tx.write({ [GOAL_METADATA_KEY]: stripUndefinedDeep(next) });
      committed = true;
    });
    return committed;
  }

  /**
   * R57 第三轮发送协议唯一入口。待发记录里的正文/动作/编号在授权事务生成并落盘，本方法永不重新拼正文：
   * 成功→原子受理确认并清正文、计数+1；outcome_unknown→只查时间线，确认则受理，否则退避后同记录重试；
   * key_conflict→宿主已有该编号，只查时间线确认，绝不重发；连接失败/超时→保持待发，退避后同记录重发。
   */
  private async deliverPending(agentId: string, expectedMessageId?: string): Promise<void> {
    const snap = (await this.api().agents.ref(agentId).refresh())?.agent;
    if (!snap || this.isArchivedSnapshot(snap)) return;
    let goal = parseGoalDoc(snap.metadata, agentId);
    if (!goal || !goalVisible(goal)) return;
    const intent = goal.continuationIntent;
    if (!intent || intent.sentAt !== undefined || !intent.messageId) return;
    const identity = intent.messageId;
    if (expectedMessageId !== undefined && identity !== expectedMessageId) return;
    if (this.pendingSends.has(agentId)) return;
    const now = this.clock.now();
    const live = this.liveOf(snap);
    const decision = decide({ doc: goal, live }, now, this.windowMs, this.cadence);
    if (decision.state === "blocked" && decision.reason === "delivery_unknown") {
      this.cancelTimers(agentId); this.confirmPending.delete(agentId);
      if (!goal.obstruction) await this.patchGoal(agentId, (fresh, at) => fresh.paused === true || fresh.obstruction ? null : stripUndefinedDeep({ ...fresh, updatedAt: at, obstruction: { reason: "delivery_unknown", since: at } }));
      return;
    }
    if (decision.state !== "verifying") return;
    const parsed = this.parseContinuationIdentity(identity, agentId);
    // 旧版 d472 待发只有编号没有正文：不能安全重拼；只允许查时间线确认或到期转人工，不再调用 send。
    if (!parsed || typeof intent.text !== "string" || intent.text.length === 0 || intent.action === undefined || intent.lookupOnly === true) {
      if (intent.lookupOnly === true) {
        const checked = await this.patchGoal(agentId, (fresh, at) => {
          const current = fresh.continuationIntent;
          if (!current || current.sentAt !== undefined || current.messageId !== identity || current.lookupOnly !== true) return null;
          return stripUndefinedDeep({ ...fresh, updatedAt: at, continuationIntent: { ...current, attempts: (current.attempts ?? 0) + 1, lastAttemptAt: at } });
        });
        if (checked) goal = checked;
      }
      const outcome = await this.lookupContinuationOutcome(agentId, identity);
      if (outcome === "delivered") {
        const freshSnap = (await this.api().agents.ref(agentId).refresh())?.agent;
        if (freshSnap && await this.commitAcceptedContinuation(agentId, identity, this.clock.now(), freshSnap)) {
          this.confirmPending.add(agentId); this.cancelTimers(agentId);
          this.addTimer(agentId, () => { this.track(this.reconcile(agentId, { kind: "confirm", since: this.clock.now() })); }, this.windowMs);
          return;
        }
      }
      await this.schedulePendingWake(agentId, (await this.readGoal(agentId)) ?? goal, this.clock.now());
      return;
    }
    if (decision.action !== "continue") { await this.schedulePendingWake(agentId, goal, this.clock.now()); return; }
    // 裁决2：每次首发/重发确认前在同一事务窗口重读宿主实时事实与最新 turnId；有变化就放弃这次投递，待发原文保留。
    const attemptBox: { doc?: GoalDoc } = {};
    await this.options.tx.run(agentId, async tx => {
      const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      const current = fresh?.continuationIntent;
      if (!fresh || !current || current.sentAt !== undefined || current.messageId !== identity || typeof current.text !== "string") return;
      if (!(await this.hostReadyForDelivery(agentId, fresh)).ok) return;
      const at = this.clock.now();
      const next: GoalDoc = stripUndefinedDeep({ ...fresh, updatedAt: at, continuationIntent: { ...current, attempts: (current.attempts ?? 0) + 1, lastAttemptAt: at } });
      await tx.write({ [GOAL_METADATA_KEY]: next });
      attemptBox.doc = next;
    });
    const attempted = attemptBox.doc;
    if (!attempted?.continuationIntent?.text || !attempted.continuationIntent.action) {
      // 宿主此刻 running/刚排队或最新 turnId 已变化：本次授权放弃，但绝不丢待发记录；按退避稍后重新 decide。
      const deferred = await this.patchGoal(agentId, (fresh, at) => {
        const current = fresh.continuationIntent;
        if (!current || current.sentAt !== undefined || current.messageId !== identity) return null;
        return stripUndefinedDeep({ ...fresh, updatedAt: at, continuationIntent: { ...current, attempts: (current.attempts ?? 0) + 1, lastAttemptAt: at } });
      });
      const settled = deferred ?? (await this.readGoal(agentId)) ?? goal;
      if (settled.continuationIntent?.sentAt === undefined) await this.schedulePendingWake(agentId, settled, this.clock.now());
      return;
    }
    const record = attempted.continuationIntent;
    const outboundText = record.text as string;
    const outboundAction = record.action as "goal-relay" | "goal-continue";
    this.pendingSends.set(agentId, identity);
    let accepted = false;
    try {
      accepted = await this.sendGoal(agentId, outboundText, outboundAction, parsed.ref, identity);
    } catch (error) {
      this.pendingSends.delete(agentId);
      const detail = String((error as { message?: unknown })?.message ?? error);
      const normalized = detail.toLowerCase();
      if (/key_conflict|agent_request_key_conflict/.test(normalized)) {
        // 指纹/记录冲突：宿主已有该编号回执，严禁再次 send；标记只查时间线。
        const marked = await this.patchGoal(agentId, (fresh, at) => {
          const current = fresh.continuationIntent;
          if (!current || current.messageId !== identity || current.sentAt !== undefined) return null;
          return stripUndefinedDeep({ ...fresh, updatedAt: at, continuationIntent: { ...current, lookupOnly: true } });
        });
        await this.confirmFromTimelineOrWait(agentId, identity, marked ?? (await this.readGoal(agentId)) ?? attempted);
        return;
      }
      if (/outcome_unknown|agent_request_outcome_unknown/.test(normalized)) {
        await this.confirmFromTimelineOrWait(agentId, identity, (await this.readGoal(agentId)) ?? attempted);
        return;
      }
      this.fail("续跑发送", error);
      await this.schedulePendingWake(agentId, (await this.readGoal(agentId)) ?? attempted, this.clock.now());
      return;
    }
    if (this.pendingSends.get(agentId) === identity) this.pendingSends.delete(agentId);
    if (!accepted) { await this.schedulePendingWake(agentId, (await this.readGoal(agentId)) ?? attempted, this.clock.now()); return; }
    const freshSnap = (await this.api().agents.ref(agentId).refresh())?.agent;
    if (!freshSnap) return;
    const committed = await this.commitAcceptedContinuation(agentId, identity, this.clock.now(), freshSnap);
    if (!committed) return;
    this.confirmPending.add(agentId);
    this.cancelTimers(agentId);
    this.addTimer(agentId, () => { this.track(this.reconcile(agentId, { kind: "confirm", since: this.clock.now() })); }, this.windowMs);
  }

  private async confirmFromTimelineOrWait(agentId: string, identity: string, goal: GoalDoc): Promise<void> {
    if (await this.lookupContinuationOutcome(agentId, identity) === "delivered") {
      const freshSnap = (await this.api().agents.ref(agentId).refresh())?.agent;
      if (freshSnap && await this.commitAcceptedContinuation(agentId, identity, this.clock.now(), freshSnap)) {
        this.confirmPending.add(agentId); this.cancelTimers(agentId);
        this.addTimer(agentId, () => { this.track(this.reconcile(agentId, { kind: "confirm", since: this.clock.now() })); }, this.windowMs);
        return;
      }
    }
    await this.schedulePendingWake(agentId, (await this.readGoal(agentId)) ?? goal, this.clock.now());
  }

  private async schedulePendingWake(agentId: string, goal: GoalDoc, now: number): Promise<void> {
    const intent = goal.continuationIntent;
    if (!goalVisible(goal) || !intent || intent.sentAt !== undefined) return;
    this.cancelTimers(agentId); this.confirmPending.delete(agentId);
    const deadline = Math.min(intent.at, now) + GOAL_DELIVERY_CONFIRM_WINDOW_MS;
    if (now >= deadline) return;
    const target = Math.min(deadline, Math.max(now + 1, goalDeliveryNextAt(intent, now)));
    this.addTimer(agentId, () => { this.track(this.reconcile(agentId, { kind: "verify-outcome" })); }, Math.max(1, target - now));
  }

  /**
   * R57 第三轮 B：补判插件不在场时结束的回合。只采信 0.22.3 公开 fetchAgent 快照关注原因与官方时间线末尾回合：
   * 最新 turnId 与文档 lastTurn.turnId 相同即已处理（迟到 turn.after 再由同一 turnId 幂等挡重）；
   * 只有明确完成/失败/取消事实才调用正常 onTurnAfter（recovered 标记），其余保持未知由 UI 显示状态未知、点继续，不猜不续跑。
   */
  private async reconcileMissedTurn(agentId: string, goal: GoalDoc, snap: GoalAgentSnapshot): Promise<GoalDoc> {
    // R57 第四轮 C/T2：只补判“目标基线之后开始、宿主明确给出整轮关注原因”的回合；过程工具失败/取消/部分文本一律不推定整轮结论。
    if (goal.paused === true || goal.obstruction !== undefined) return goal;
    if (goal.baselineAt === undefined) {
      // 续派缺陷3：升级前目标无基线；已有 lastTurn 则以它为基线，连 lastTurn 都没有则登记当前最新回合且本轮不补判历史。
      const initial = await this.hostTurnBaseline(agentId);
      if (!initial.ok) return goal;
      const baselineTurnId = goal.lastTurn ? goal.lastTurn.turnId : initial.turnId;
      const migrated = await this.patchGoal(agentId, (fresh, at) => stripUndefinedDeep({ ...fresh, updatedAt: at, baselineTurnId, baselineAt: at }));
      return migrated ?? goal;
    }
    if (!(snap.status === "idle" || snap.status === "closed" || snap.status === "error") || snap.nextTurnPending === true || snap.waitingOn || snap.localWaitingOn || (snap.backgroundWork?.count ?? 0) > 0) return goal;
    const pending = goal.continuationIntent;
    if (pending && pending.sentAt === undefined) return goal;
    const attention = typeof snap.attentionReason === "string" ? snap.attentionReason.toLowerCase() : "";
    const finished = attention === "finished" && snap.status !== "error";
    const errored = attention === "error" || snap.status === "error";
    if (!finished && !errored) return goal;
    const latest = await this.hostTurnBaseline(agentId);
    if (!latest.ok || latest.turnId === null) return goal;
    if (latest.turnId === goal.baselineTurnId || latest.turnId === goal.lastTurn?.turnId) return goal;
    if (finished) {
      await this.onTurnAfter({ agent: { id: agentId, provider: snap.provider ?? "unknown" }, turnId: latest.turnId, outcome: { kind: "completed" }, recovered: true });
      return (await this.readGoal(agentId)) ?? goal;
    }
    const rawError: any = (snap as any).lastError ?? (snap as any).error;
    const errorMessage = typeof rawError === "string" ? rawError : typeof rawError?.message === "string" ? rawError.message : "宿主报告回合错误";
    const errorCode = typeof rawError?.code === "string" ? rawError.code : undefined;
    await this.onTurnAfter({ agent: { id: agentId, provider: snap.provider ?? "unknown" }, turnId: latest.turnId, outcome: { kind: "failed", error: { message: errorMessage, ...(errorCode ? { code: errorCode } : {}) } }, recovered: true });
    return (await this.readGoal(agentId)) ?? goal;
  }
  private async reconcilePendingDelivery(agentId: string, goal: GoalDoc, snap: GoalAgentSnapshot, now: number): Promise<void> {
    const live = this.liveOf(snap);
    const decision = decide({ doc: goal, live }, now, this.windowMs, this.cadence);
    if (decision.state === "blocked" && decision.reason === "delivery_unknown") {
      this.cancelTimers(agentId); this.confirmPending.delete(agentId);
      if (!goal.obstruction) await this.patchGoal(agentId, (fresh, at) => fresh.paused === true || fresh.obstruction ? null : stripUndefinedDeep({ ...fresh, updatedAt: at, obstruction: { reason: "delivery_unknown", since: at } }));
      return;
    }
    if (decision.state !== "verifying") return;
    if (decision.action === "continue") await this.deliverPending(agentId, goal.continuationIntent?.messageId);
    else await this.schedulePendingWake(agentId, goal, now);
  }

  private parseContinuationIdentity(messageId: string, agentId: string): { action: "goal-relay" | "goal-continue"; ref: string } | null {
    if (!messageId.startsWith(GOAL_MESSAGE_PREFIX)) return null;
    const parts = messageId.slice(GOAL_MESSAGE_PREFIX.length).split(":");
    if (parts.length < 4) return null;
    const action = parts.shift();
    const nonce = parts.pop();
    const ref = parts.pop();
    if (!nonce || !ref || parts.join(":") !== agentId) return null;
    if (action !== "goal-relay" && action !== "goal-continue") return null;
    return { action, ref };
  }
  /** 权威只读查询：分页时间线 + 可选只读队列；任何异常/截断/空响应都是 unknown，绝不当作 absent 重发。 */
  private async lookupContinuationOutcome(agentId: string, messageId: string): Promise<"delivered" | "absent" | "unknown"> {
    const ref = this.api().agents.ref(agentId);
    const matches = (entry: { id?: unknown; messageId?: unknown; clientMessageId?: unknown } | null | undefined): boolean =>
      entry?.messageId === messageId || entry?.clientMessageId === messageId || entry?.id === messageId;
    let cursor: { epoch: string; seq: number } | undefined;
    try {
      for (let pageNo = 0; pageNo < 20; pageNo += 1) {
        const page = await this.withTimeout(Promise.resolve(ref.timeline.refetch({
          direction: cursor ? "before" : "tail",
          limit: 200,
          wholeTurns: true,
          ...(cursor ? { cursor } : {}),
        })), GOAL_REMOTE_QUERY_TIMEOUT_MS);
        if (!page || !Array.isArray(page.entries)) return "unknown";
        if (page.entries.some(entry => matches(entry.item))) return "delivered";
        if (page.hasOlder === true && !page.startCursor) return "unknown";
        if (!page.hasOlder) break;
        if (!page.startCursor) return "unknown";
        cursor = page.startCursor;
        if (pageNo === 19) return "unknown";
      }
    } catch {
      return "unknown";
    }
    try {
      const queue = ref.queue;
      if (queue && typeof queue.list === "function") {
        const result = await this.withTimeout(Promise.resolve(queue.list()), GOAL_REMOTE_QUERY_TIMEOUT_MS);
        if (result === null || result === undefined) return "unknown";
        if ((result.items ?? []).some(item => matches(item))) return "delivered";
      }
    } catch {
      return "unknown";
    }
    return "absent";
  }

  /**
   * R57 第三轮裁决2：稳定窗只减少竞争，发送前在同一事务里再次读取宿主事实：
   * 有进行中/排队回合、等待计数/后台工作非零，或最新 turnId 已不同于文档上一回合 → 放弃本次发送。
   */
  private async hostReadyForDelivery(agentId: string, goal: GoalDoc): Promise<{ ok: boolean; snap?: GoalAgentSnapshot }> {
    let snap: GoalAgentSnapshot | null | undefined;
    try { snap = (await this.api().agents.ref(agentId).refresh())?.agent; } catch { return { ok: false }; }
    if (!snap || this.isArchivedSnapshot(snap)) return { ok: false };
    if (snap.status !== "idle" && snap.status !== "closed" && snap.status !== "error") return { ok: false };
    if (snap.nextTurnPending === true) return { ok: false };
    const live = this.liveOf(snap);
    if ((live.waitingOn ?? 0) > 0 || (live.localWaitingOn ?? 0) > 0 || (live.backgroundWork?.count ?? 0) > 0 || hasWaitingWork(goal, live)) return { ok: false };
    let latestTurnId: string | null = null;
    try {
      const page = await this.withTimeout(Promise.resolve(this.api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 2, wholeTurns: true })), GOAL_REMOTE_QUERY_TIMEOUT_MS);
      if (page?.hasOlder === true && !page.startCursor) return { ok: false };
      for (const entry of [...(page?.entries ?? [])].reverse()) {
        if (typeof entry.turnId === "string" && entry.turnId.length > 0 && entry.item?.type === "user_message") { latestTurnId = entry.turnId; break; }
      }
    } catch { return { ok: false }; }
    if (latestTurnId !== null && goal.lastTurn?.turnId && latestTurnId !== goal.lastTurn.turnId) return { ok: false };
    return { ok: true, snap };
  }

  /** R57 第四轮 C/T2：读取宿主最新 user_message 轮次，作为目标创建/编辑的补判基线；失败不冒充空基线。 */
  private async hostTurnBaseline(agentId: string): Promise<{ ok: boolean; turnId: string | null }> {
    try {
      const page: any = await this.withTimeout(Promise.resolve(this.api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 30, wholeTurns: true })), GOAL_REMOTE_QUERY_TIMEOUT_MS);
      if (page?.hasOlder === true && !page.startCursor) return { ok: false, turnId: null };
      for (const entry of [...(page?.entries ?? [])].reverse()) {
        if (typeof entry.turnId === "string" && entry.turnId.length > 0) return { ok: true, turnId: entry.turnId };
      }
      return { ok: true, turnId: null };
    } catch { return { ok: false, turnId: null }; }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.guardUnobserve !== null) { const stop = this.guardUnobserve; this.guardUnobserve = null; stop(); }
    this.guardTargets.clear();
    for (const set of this.timers.values()) for (const handle of set) this.clock.clearTimer(handle);
    this.timers.clear();
    this.closedWait.clear();
    this.retryWake.clear();
    if (this.waitPollTimer !== null) { this.clock.clearTimer(this.waitPollTimer); this.waitPollTimer = null; }
    this.waitPollDue.clear(); this.waitPollLevel.clear();
    for (const handle of this.localReleaseWait.values()) this.clock.clearTimer(handle);
    this.localReleaseWait.clear(); this.localReleaseReady.clear();
    this.confirmPending.clear();
    this.pendingSends.clear();
    this.switchGuard?.dispose();
    this.observationUnsub?.();
    this.observationUnsub = null;
    if (this.observation) { await this.observation.release().catch(() => {}); this.observation = null; }
    await Promise.all([...this.background]);
  }
}
