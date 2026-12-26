import type { PluginHookContext, PluginHookPayload } from "@getpaseo/plugin/server";
import {
  askGuardKnownKeys,
  judgeAskWithoutCard,
  listCardIdsCreatedBetween,
  readAskGuardState,
  type AskGuardFacts,
} from "../shared/ask-without-card.ts";
import { isChildSessionSignals, listActiveChoiceCardIds } from "../shared/choices.ts";
import { sanitizeText } from "../shared/sanitize.ts";
import { isAskWithoutCardGuardEnabled, type SessionWorkbenchSettingsState } from "../shared/settings.ts";

/**
 * R125 r2 提问未发卡守卫：高精度粗筛评估器（只读宿主、不落盘、不发送）。
 *
 * - 每个顶层交互式 completed 回合最多一次设置读、一次新鲜 refresh、一次公开整回合 refetch；
 * - 评估全程有短超时（默认 5s，可注入）与 dispose 取消：超时/取消立刻放弃本回合并返回 null，绝不挂住 GoalEngine 生命周期 lane；
 * - 全局并发上限（默认 4）：超限立即跳过本回合并记脱敏日志，不排队制造头阻塞；
 * - 无 per-agent 串行 lane：同一 agent 的后续评估不被前一个挂起 promise 头阻塞（单回合正确性由 GoalEngine 生命周期 lane 保证）；
 * - 是否发提醒、与目标续跑/R112 合并、pending 持久化/重试全部由 GoalEngine 在 reconcile 中单一协调，本文件零写盘零发送。
 */

export interface AskGuardSettingsReader {
  read(): Promise<SessionWorkbenchSettingsState>;
}

export interface AskGuardOffer {
  turnId: string;
  dedupeKey: string;
  /** 自检提醒正文（唯一来源 buildAskWithoutCardReminder）。 */
  text: string;
  matchedRuleIds: string[];
  /** 回合时间窗（含端点），GoalEngine 在 claim 事务内可据此复核本回合卡片事实。 */
  windowLow: number;
  windowHigh: number;
}

export interface AskGuardEvaluator {
  onTurnBefore(event: { agent: { id: string }; turnId: string | null }): void;
  evaluate(event: PluginHookPayload<"agent.turn.after">, context: PluginHookContext, facts?: AskGuardTurnFacts): Promise<AskGuardOffer | null>;
  /** 最近一次读取到的持久 pending 状态（供 GoalEngine 决定是否需要走恢复/重试 refresh，避免每个纯进度回合多一次 refresh）。 */
  hasObservedPending?(agentId: string): boolean;
  dispose(): Promise<void>;
}

export interface AskWithoutCardGuardOptions {
  settings?: AskGuardSettingsReader;
  log?: (line: string) => void;
  now?: () => number;
  /** 单回合评估短超时（默认 5000ms；测试可注入 30ms）。 */
  timeoutMs?: number;
  /** 全局并发评估上限（默认 4；超限跳过本回合）。 */
  maxConcurrent?: number;
  /**
   * R134 r2 / Y3：每个在途槽位的硬租期上限（默认 30s，远大于评估短超时，可注入测试）。
   * 底层 Promise 永不 settle 时到期强制回收槽位并记脱敏诊断日志，防 4 槽永久死锁。
   */
  slotLeaseTimeoutMs?: number;
}

export interface AskGuardAgentSnapshot {
  id?: string;
  status?: string;
  nextTurnPending?: boolean;
  archived?: unknown;
  archivedAt?: unknown;
  background?: unknown;
  parentAgentId?: unknown;
  parentAgent?: unknown;
  labels?: Readonly<Record<string, unknown>> | null;
  metadata?: Readonly<Record<string, unknown>> | null;
}

export interface AskGuardTimelineEntry {
  turnId?: string | null;
  timestamp?: string;
  seqStart?: number;
  item?: {
    type?: string;
    text?: unknown;
    messageId?: unknown;
    clientMessageId?: unknown;
  } | null;
}

/**
 * R134 SW-H2：调用方（GoalEngine）在 turn.after 已经取得的只读事实。
 * 完整提供时 evaluate 直接复用（零重复 refresh / timeline.refetch）；缺失或畸形时自动回退自取。
 */
export interface AskGuardTurnFacts {
  /** 引擎已 refresh 的权威会话快照（至少含 status 与 metadata，可含 labels/parentAgentId/archived 等）。 */
  snapshot: AskGuardAgentSnapshot & { status?: string };
  /** 引擎已 refetch 的整回合（或尾页）时间线条目；与 R125 守卫自取的 raw entries 同形。 */
  entries?: readonly AskGuardTimelineEntry[];
  /** 引擎已提取的 assistant 文本；entries 已含 assistant_message 时同样可用作缺省兜底。 */
  assistantText?: string;
  turnId?: string | null;
}

export type CompleteAskGuardSnapshot = AskGuardAgentSnapshot & {
  id: string;
  status: string;
  metadata: Readonly<Record<string, unknown>>;
  labels: Readonly<Record<string, unknown>>;
};

function isExplicitPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/**
 * R134 r4 / Z2：完整 facts 与 GoalEngine 快路径权威快照校验的唯一同源合同。
 * 必须是纯对象且含：非空有效同 agentId 的 id、非空 string status、显式自有 metadata 与 labels，
 * 且 metadata/labels 均为非数组普通对象（null/数组/原始值/缺省/继承属性全部 fail-closed）。
 */
export function isCompleteAskGuardSnapshot(snapshot: unknown, agentId: string): snapshot is CompleteAskGuardSnapshot {
  if (!isExplicitPlainRecord(snapshot)) return false;
  if (typeof agentId !== "string" || agentId.length === 0) return false;
  if (typeof snapshot.id !== "string" || snapshot.id.length === 0 || snapshot.id !== agentId) return false;
  if (typeof snapshot.status !== "string" || snapshot.status.length === 0) return false;
  if (!Object.prototype.hasOwnProperty.call(snapshot, "metadata") || !isExplicitPlainRecord(snapshot.metadata)) return false;
  if (!Object.prototype.hasOwnProperty.call(snapshot, "labels") || !isExplicitPlainRecord(snapshot.labels)) return false;
  return true;
}

type RaceResult<T> =
  | { kind: "value"; value: T }
  | { kind: "error"; error: unknown }
  | { kind: "timeout" }
  | { kind: "aborted" };

export const DEFAULT_ASK_GUARD_TIMEOUT_MS = 5_000;
export const DEFAULT_ASK_GUARD_MAX_CONCURRENT = 4;
export const DEFAULT_ASK_GUARD_SLOT_LEASE_MS = 30_000;

function isArchivedSnapshot(snapshot: AskGuardAgentSnapshot | null | undefined): boolean {
  if (!snapshot) return false;
  return snapshot.archived === true || (snapshot.archivedAt !== undefined && snapshot.archivedAt !== null);
}

function isChildOrBackground(signals: { background?: unknown; labels?: Readonly<Record<string, unknown>> | null; parentAgentId?: unknown; parentAgent?: unknown }): boolean {
  if (signals.background === true) return true;
  return isChildSessionSignals({ labels: signals.labels, parentAgentId: signals.parentAgentId, parentAgent: signals.parentAgent });
}

export class AskWithoutCardGuard implements AskGuardEvaluator {
  private readonly settings: AskGuardSettingsReader | undefined;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly maxConcurrent: number;
  private readonly slotLeaseTimeoutMs: number;
  private disposed = false;
  private active = 0;
  /** 每个已占槽位一个唯一释放令牌；租期驱逐/dispose/迟到 settle 共用 released 标志，幂等只减一次。 */
  private readonly activeSlots = new Set<{ release: () => void }>();
  /** 每个在途评估的取消回调（不持有底层网络 promise，取消只让 race 立刻结束并忽略迟到结果）。 */
  private readonly pending = new Map<symbol, (result: RaceResult<never>) => void>();
  /** 每会话只保留最近一次 turn.before 的起始时钟（纯内存；缺失时回退条目 timestamp）。 */
  private readonly baselines = new Map<string, { turnId: string | null; startedAt: number }>();
  private readonly observedPending = new Set<string>();

  constructor(options: AskWithoutCardGuardOptions = {}) {
    this.settings = options.settings;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => Date.now());
    const rawTimeout = options.timeoutMs;
    this.timeoutMs = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.max(1, Math.floor(rawTimeout)) : DEFAULT_ASK_GUARD_TIMEOUT_MS;
    const rawConcurrent = options.maxConcurrent;
    this.maxConcurrent = typeof rawConcurrent === "number" && Number.isFinite(rawConcurrent) && rawConcurrent > 0 ? Math.max(1, Math.floor(rawConcurrent)) : DEFAULT_ASK_GUARD_MAX_CONCURRENT;
    const rawLease = options.slotLeaseTimeoutMs;
    this.slotLeaseTimeoutMs = typeof rawLease === "number" && Number.isFinite(rawLease) && rawLease > 0 ? Math.max(1, Math.floor(rawLease)) : DEFAULT_ASK_GUARD_SLOT_LEASE_MS;
  }

  /** 当前已占用全局并发槽位数（诊断/测试）。 */
  get activeCount(): number {
    return this.active;
  }

  get disposedState(): boolean {
    return this.disposed;
  }

  hasObservedPending(agentId: string): boolean {
    return this.observedPending.has(agentId);
  }

  private fail(scope: string, error: unknown): void {
    try {
      this.log(`[session-workbench] 提问未发卡守卫${scope}失败（非致命）：${sanitizeText(error)}`);
    } catch {
      /* 日志失败不影响守卫主流程 */
    }
  }

  private note(line: string): void {
    try { this.log(`[session-workbench] 提问未发卡守卫${line}`); } catch { /* 日志失败不影响守卫主流程 */ }
  }

  /** agent.turn.before：尽早记录本回合起始时钟（不读网络、不写盘、不阻塞其他钩子）。 */
  onTurnBefore(event: { agent: { id: string }; turnId: string | null }): void {
    if (this.disposed) return;
    const agentId = typeof event?.agent?.id === "string" ? event.agent.id : "";
    if (!agentId) return;
    this.baselines.set(agentId, { turnId: event.turnId ?? null, startedAt: this.now() });
  }

  /** 带短超时的取消竞速：超时/取消/dispose 都立即结算，迟到结果被忽略。 */
  private race<T>(work: Promise<T>, timeoutMs: number): Promise<RaceResult<T>> {
    return new Promise<RaceResult<T>>(resolve => {
      let settled = false;
      const token = Symbol("ask-guard-eval");
      const finish = (result: RaceResult<T>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pending.delete(token);
        resolve(result);
      };
      this.pending.set(token, finish as (result: RaceResult<never>) => void);
      const timer = setTimeout(() => finish({ kind: "timeout" }), timeoutMs);
      work.then(
        value => finish({ kind: "value", value }),
        error => finish({ kind: "error", error }),
      );
    });
  }

  /** 只读评估：满足全部高精度条件时返回候选供 GoalEngine 统一协调；任何失败/超时/关闭都返回 null。 */
  async evaluate(event: PluginHookPayload<"agent.turn.after">, context: PluginHookContext, facts?: AskGuardTurnFacts): Promise<AskGuardOffer | null> {
    if (this.disposed) return null;
    if (this.active >= this.maxConcurrent) {
      this.note(`并发已达上限（${this.maxConcurrent}），本回合跳过检查（非致命）`);
      return null;
    }
    this.active += 1;
    // R134 SW-S1 + r2/Y3：调用方由下面的 race 短超时快速返回；槽位属于“真实在途的 collect()”，
    // 正常只在其最终落定（resolve/reject）时归还，迟到拒绝由同一回收链吸收。
    // 同时每个槽位有唯一释放令牌与有界硬租期（默认 30s，可注入）：底层永不 settle 时到期强制回收并记诊断；
    // dispose() 立即回收全部在途槽位。无论租期/dispose/迟到落定何者先发生，released 保证只减一次、绝不负计数。
    const work = this.collect(event, context, facts);
    let released = false;
    let leaseTimer: ReturnType<typeof setTimeout> | null = null;
    const slotToken = { release: () => {} };
    const release = (): void => {
      if (released) return;
      released = true;
      if (leaseTimer !== null) {
        clearTimeout(leaseTimer);
        leaseTimer = null;
      }
      this.activeSlots.delete(slotToken);
      this.active = Math.max(0, this.active - 1);
    };
    slotToken.release = release;
    this.activeSlots.add(slotToken);
    leaseTimer = setTimeout(() => {
      if (released) return;
      this.note(`在途槽位硬租期到期（${this.slotLeaseTimeoutMs}ms），强制回收（非致命）`);
      release();
    }, this.slotLeaseTimeoutMs);
    (leaseTimer as unknown as { unref?: () => void }).unref?.();
    void work.then(() => release(), () => release());
    try {
      const result = await this.race(work, this.timeoutMs);
      if (result.kind === "value") return result.value;
      if (result.kind === "timeout") {
        this.note(`评估超时（${this.timeoutMs}ms），本回合放弃检查（非致命）`);
        return null;
      }
      if (result.kind === "aborted") return null;
      this.fail("评估", result.error);
      return null;
    } finally {
      // 注意：这里有意不归还槽位——超时/取消只结束等待外壳，底层 collect() 仍在途时继续占槽；
      // 归还只由 work 最终落定 / 硬租期驱逐 / dispose 经唯一令牌 release 完成。
      void released;
    }
  }

  private async collect(event: PluginHookPayload<"agent.turn.after">, context: PluginHookContext, providedFacts?: AskGuardTurnFacts): Promise<AskGuardOffer | null> {
    if (this.disposed) return null;
    const agentId = typeof event?.agent?.id === "string" ? event.agent.id : "";
    if (!agentId) return null;
    if (event.outcome?.kind !== "completed") return null;
    if (isChildOrBackground(event.agent)) return null;
    const rawTurnId = typeof event.turnId === "string" ? event.turnId : "";
    if (rawTurnId.trim().length === 0) return null;

    if (this.settings) {
      try {
        const state = await this.settings.read();
        if (this.disposed) return null;
        if (!isAskWithoutCardGuardEnabled(state)) return null;
      } catch (error) {
        this.fail("设置读取", error);
        // 默认开启：设置读取异常不静默吞掉守卫。
      }
    }
    if (this.disposed) return null;

    // R134 SW-H2：优先复用引擎已取得的只读事实；仅当未提供/不完整时才走原来的自取链路。
    const supplied = this.isCompleteFacts(providedFacts, agentId) ? providedFacts! : null;
    let ref: any;
    let snapshot: AskGuardAgentSnapshot | null | undefined;
    if (supplied) {
      snapshot = supplied.snapshot;
    } else {
      const paseo = context?.paseo as any;
      try {
        ref = paseo?.agents?.ref?.(agentId);
        if (!ref || typeof ref.refresh !== "function") return null;
      } catch (error) {
        this.fail("宿主句柄获取", error);
        return null;
      }
      try {
        snapshot = ((await ref.refresh()) as { agent?: AskGuardAgentSnapshot | null } | null)?.agent;
      } catch (error) {
        this.fail("会话快照读取", error);
        return null;
      }
    }
    if (this.disposed || !snapshot) return null;
    if (isArchivedSnapshot(snapshot)) return null;
    if (isChildOrBackground(snapshot)) return null;
    if (!(snapshot.status === "idle" || snapshot.status === "closed")) return null;
    if (snapshot.nextTurnPending === true) return null;

    let rawEntries: readonly AskGuardTimelineEntry[];
    if (supplied) {
      rawEntries = Array.isArray(supplied.entries) ? supplied.entries : [];
    } else {
      if (!ref.timeline || typeof ref.timeline.refetch !== "function") return null;
      let page: { entries?: readonly AskGuardTimelineEntry[] | null } | null | undefined;
      try {
        page = await ref.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
      } catch (error) {
        this.fail("回合时间线读取", error);
        return null;
      }
      if (this.disposed) return null;
      if (!page || !Array.isArray(page.entries)) return null;
      rawEntries = page.entries;
    }
    if (this.disposed) return null;
    const entries = rawEntries.filter(entry => entry && entry.turnId === rawTurnId);
    if (entries.length === 0) return null;

    let lastAssistant: NonNullable<AskGuardTimelineEntry["item"]> | null = null;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const item = entries[index]?.item;
      if (item?.type === "assistant_message" && typeof item.text === "string") {
        lastAssistant = item;
        break;
      }
    }
    if (!lastAssistant && supplied && typeof supplied.assistantText === "string" && supplied.assistantText.length > 0) {
      lastAssistant = { type: "assistant_message", text: supplied.assistantText };
    }
    if (!lastAssistant) return null;

    const inboundMessageIds: Array<string | null | undefined> = [];
    const inboundTexts: Array<string | null | undefined> = [];
    for (const entry of entries) {
      const item = entry.item;
      if (item?.type !== "user_message") continue;
      if (typeof item.messageId === "string") inboundMessageIds.push(item.messageId);
      if (typeof item.clientMessageId === "string") inboundMessageIds.push(item.clientMessageId);
      if (typeof item.text === "string") inboundTexts.push(item.text);
    }

    const baseline = this.baselines.get(agentId);
    let startAt: number | null = baseline && baseline.turnId === rawTurnId ? baseline.startedAt : null;
    for (const entry of entries) {
      if (typeof entry.timestamp !== "string") continue;
      const parsed = Date.parse(entry.timestamp);
      if (!Number.isFinite(parsed)) continue;
      startAt = startAt === null ? parsed : Math.min(startAt, parsed);
    }
    if (startAt === null || !Number.isFinite(startAt)) return null;
    const endAt = this.now();
    if (!Number.isFinite(endAt)) return null;
    const windowLow = Math.min(startAt, endAt);
    const windowHigh = Math.max(startAt, endAt);

    const metadata = snapshot.metadata ?? {};
    const state = readAskGuardState(metadata);
    // 已有在途待确认提醒：由 GoalEngine 的 pending/重试通道负责，不新建并行候选（同轮至多一条提醒）。
    if (state.pending) {
      this.observedPending.add(agentId);
      return null;
    }
    this.observedPending.delete(agentId);
    const activeCardIds = listActiveChoiceCardIds(metadata, endAt, agentId);
    const createdCardIds = listCardIdsCreatedBetween(metadata, agentId, windowLow, windowHigh);
    const facts: AskGuardFacts = {
      enabled: true,
      topLevelInteractive: true,
      outcomeKind: "completed",
      turnId: rawTurnId,
      lastAssistantText: lastAssistant.text as string,
      newCardCreatedThisTurn: createdCardIds.length > 0,
      activeCardIds,
      remindedKeys: askGuardKnownKeys(state),
      inboundMessageIds,
      inboundTexts,
    };
    const decision = judgeAskWithoutCard(facts);
    if (decision.action !== "remind") return null;
    return {
      turnId: rawTurnId,
      dedupeKey: decision.dedupeKey,
      text: decision.text,
      matchedRuleIds: decision.matchedRuleIds,
      windowLow,
      windowHigh,
    };
  }

  /** 插件停止/重载：立即取消所有在途等待（不等待底层挂起 promise），之后新评估直接返回 null。 */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const cancel of [...this.pending.values()]) cancel({ kind: "aborted" });
    this.pending.clear();
    // R134 r2 / Y3：dispose 立即清理全部在途槽位与硬租期计时器；迟到 settle 仍由同一 released 令牌幂等忽略。
    for (const slot of [...this.activeSlots]) slot.release();
    this.activeSlots.clear();
    this.baselines.clear();
    this.observedPending.clear();
  }

  /** R134 SW-H2：判断调用方提供的事实是否足以直接复用；任一关键字段缺失/畸形均回退自取。 */
  private isCompleteFacts(facts: AskGuardTurnFacts | undefined, agentId: string): facts is AskGuardTurnFacts {
    if (!facts || typeof facts !== "object") return false;
    // R134 r2 / Y1 + r4 / Z2：与快路径权威快照共用同一严格合同；labels/metadata 的 null/数组/原始值/缺省一律不完整。
    if (!isCompleteAskGuardSnapshot(facts.snapshot, agentId)) return false;
    // 完整可用时间线/本回合条目事实必须是“非空 entries”；空数组、缺 entries、仅 assistantText 都不算完整，必须回退自取。
    if (!Array.isArray(facts.entries) || facts.entries.length === 0) return false;
    return true;
  }
}

export function createAskWithoutCardGuard(options: AskWithoutCardGuardOptions = {}): AskWithoutCardGuard {
  return new AskWithoutCardGuard(options);
}
