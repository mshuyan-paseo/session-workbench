import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import { CHOICES_METADATA_KEY, summarizePendingChoices } from "../../shared/choices.ts";
import { sanitizeText } from "../../shared/sanitize.ts";

/**
 * 目标胶囊实时执行字段观察（派单 58 §3.1 客户端降级口径；派单 240-R / R111 自动重试与断连重建）。
 *
 * useAgent 投影只含 status/backgroundWork（contracts.d.ts:81-110），拿不到
 * waitingOn/localWaitingOn/nextTurnPending/pendingPermissions。本 store 复用官方
 * usePaseo().agents.list({subscribe}) 的 OwnedSubscription 补齐实时字段，喂给与服务端同一个
 * deriveGoalRuntime。绿色/蓝色仍只由实时快照证明，铁律不破。
 *
 * 真实 Paseo 0.22.4 契约（@getpaseo/client SubscriptionObserver 仅 snapshot/update/binary?/error?，
 * 没有 close/onClose 回调，store 不注册任何虚构方法）：
 *  - `paseo.agents.list({subscribe:{}})` 返回 `{...snapshot, subscription}`；subscription 有
 *    `subscribe(observer)`（立即投递当前 snapshot；之后 update(message)；请求失败 error(error)）、
 *    `release()`；
 *  - 传输断开/重连由 SDK OwnedSubscriptions.restore() 复用同一订阅句柄并经 observer.snapshot 重新投递
 *    最新全量快照；store 对后续 snapshot 必须完整原子替换 fields（清除新快照中已缺席的旧会话），
 *    值未变化时保持引用稳定且不通知；
 *  - `list` 拒绝/`ready` 拒绝 → 首次启动失败：不锁死 started，清残余句柄后按有界指数退避
 *    （1s→2s→4s…封顶30s）自动重试；再次 start() 取消防退避定时器立即唤醒，并发 start 复用同一在途尝试；
 *  - 已建立订阅收到 error(error) → 取消本地 observer、释放旧句柄、清空失效字段并通知 React
 *    立即退回未知态，再走同一有界退避重建；
 *  - stop() 取消退避定时器、使在途启动失效（返回后立即 release 且不写入）、释放当前句柄，卸载后绝不重试；
 *  - 失败日志统一脱敏限长（sanitizeText ≤200）并按签名节流去重，有界表不刷爆日志。
 *
 * 返回 null 表示该会话 extra 尚未拿到/已失效/观察不可用；goal-view 在观察可用时据此保持未知态，
 * 绝不把未知字段当成确定的 0/false。
 */

export const GOAL_LIVE_RETRY_BASE_MS = 1_000;
export const GOAL_LIVE_RETRY_MAX_DELAY_MS = 30_000;
const GOAL_LIVE_WARN_MAX_KEYS = 32;

export interface GoalLiveRetryOptions {
  /** 首次失败后的退避基数（毫秒），默认 1000；每次再失败翻倍。 */
  baseDelayMs?: number;
  /** 单次退避上限（毫秒），默认 30000。 */
  maxDelayMs?: number;
  /** 测试注入定时器；缺省 setTimeout（Node 下 unref，不阻止进程退出）。 */
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** 测试注入告警出口；缺省 console.warn。传入内容已脱敏限长。 */
  warn?: (line: string) => void;
}

export interface GoalLiveFields {
  waitingOn?: number;
  localWaitingOn?: number;
  nextTurnPending?: boolean;
  /** 派单 143-B：未处理的权限请求/显式确认数量（宿主完整快照 pendingPermissions）。 */
  pendingPermissions?: number;
  /** 派单 196：全量快照携带的 agent.metadata（供与 useAgent 投影合并重算待确认卡片状态）。 */
  metadata?: Readonly<Record<string, unknown>> | null;
  /** 派单 196：经唯一权威 summarizePendingChoices(metadata?.[CHOICES_METADATA_KEY], now) 派生的待确认数量。 */
  pendingChoicesCount?: number;
  /** 派单 196：最早到期待确认卡 expiresAt；无则 null。 */
  pendingChoicesEarliestExpiresAt?: number | null;
}

export interface GoalLiveStore {
  /** 兼容旧读法（等价 getSnapshot）。 */
  get(agentId: string): GoalLiveFields | null;
  getSnapshot(agentId: string): GoalLiveFields | null;
  subscribe(listener: () => void): () => void;
  start(): Promise<void>;
  stop(): void;
  /**
   * R111：此 store 是否具备实时观察来源（真实宿主 paseo 注入成功）。false 表示旧宿主/测试无 paseo 的
   * 纯降级模式；true 时 getSnapshot(id)===null 代表该会话 extra 尚未到达或订阅正在重建，goal-view 必须按未知处理。
   */
  isAvailable(): boolean;
}

/** store 缺省时的空外部 store（订阅无操作、快照恒 null、无观察来源），保证 hook 顺序稳定。 */
export const EMPTY_GOAL_LIVE_STORE: GoalLiveStore = {
  get: () => null,
  getSnapshot: () => null,
  subscribe: () => () => {},
  start: async () => {},
  stop: () => {},
  isAvailable: () => false,
};

interface AgentUpdatePayload {
  kind: "upsert" | "remove";
  agent?: {
    id?: string;
    waitingOn?: number;
    localWaitingOn?: number;
    nextTurnPending?: boolean;
    pendingPermissions?: unknown;
    metadata?: unknown;
  };
  agentId?: string;
}

interface LiveConnection {
  subscription: any;
  unsubscribe: (() => void) | null;
  closed: boolean;
}

function metadataRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : null;
}

/** 仅比较本模块关心的待确认元数据内容，内容一致的新对象更新不触发无谓通知。 */
function choicesSignature(metadata: Readonly<Record<string, unknown>> | null | undefined): string {
  try {
    const raw = metadata?.[CHOICES_METADATA_KEY];
    return raw === undefined ? "" : (JSON.stringify(raw) ?? "");
  } catch {
    return "";
  }
}

function sameFields(a: GoalLiveFields | null, b: GoalLiveFields | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.waitingOn === b.waitingOn && a.localWaitingOn === b.localWaitingOn && a.nextTurnPending === b.nextTurnPending && a.pendingPermissions === b.pendingPermissions
    && (a.metadata != null) === (b.metadata != null)
    && choicesSignature(a.metadata) === choicesSignature(b.metadata);
}

function positiveDelay(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : fallback;
}

export function createGoalLiveStore(paseo: PluginPaseoApi | null | undefined, options: GoalLiveRetryOptions = {}): GoalLiveStore {
  const fields = new Map<string, GoalLiveFields>();
  const listeners = new Set<() => void>();
  const warned = new Set<string>();
  let currentConn: LiveConnection | null = null;
  let connecting: Promise<void> | null = null;
  let retryTimer: unknown = null;
  let stopped = false;
  let failures = 0;

  const baseDelayMs = positiveDelay(options.baseDelayMs, GOAL_LIVE_RETRY_BASE_MS);
  const maxDelayMs = Math.max(baseDelayMs, positiveDelay(options.maxDelayMs, GOAL_LIVE_RETRY_MAX_DELAY_MS));
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms);
    (timer as { unref?: () => void }).unref?.();
    return timer;
  });
  const clearTimer = options.clearTimer ?? ((handle: unknown) => { clearTimeout(handle as ReturnType<typeof setTimeout>); });
  const warn = options.warn ?? ((line: string) => { console.warn(line); });

  const notify = () => { for (const listener of [...listeners]) listener(); };

  /** 脱敏限长 + 同签名节流去重（签名表有界 FIFO），绝不把原始凭据/路径/邮箱写入日志。 */
  const warnFailure = (kind: string, error: unknown) => {
    const detail = sanitizeText(error);
    const key = `${kind}:${detail}`;
    if (warned.has(key)) return;
    warned.add(key);
    while (warned.size > GOAL_LIVE_WARN_MAX_KEYS) {
      const oldest = warned.values().next().value as string | undefined;
      if (oldest === undefined) break;
      warned.delete(oldest);
    }
    const line = `[session-workbench] 目标实时${kind}（将自动退避重试）：${detail}`;
    try { warn(line); } catch { /* 日志出口失败绝不影响观察重试 */ }
  };

  /** 从一条全量/增量 agent 快照构建本模块关心的字段；部分 upsert 缺 metadata 时沿用 prev 的有效值。 */
  const buildFields = (agent: NonNullable<AgentUpdatePayload["agent"]>, prev: GoalLiveFields | null): GoalLiveFields => {
    const incomingMetadata = metadataRecord(agent.metadata);
    // 优先最新有效数据：部分 upsert 未携带 metadata 时保留既有有效元数据，不丢失待确认状态。
    const metadata = incomingMetadata ?? prev?.metadata ?? null;
    const pendingChoices = summarizePendingChoices(metadata?.[CHOICES_METADATA_KEY], Date.now());
    const next: GoalLiveFields = {
      waitingOn: agent.waitingOn,
      localWaitingOn: agent.localWaitingOn,
      nextTurnPending: agent.nextTurnPending,
      ...(metadata !== null
        ? {
            metadata,
            pendingChoicesCount: pendingChoices.count,
            pendingChoicesEarliestExpiresAt: pendingChoices.earliestExpiresAt,
          }
        : {}),
    };
    if (Array.isArray(agent.pendingPermissions)) next.pendingPermissions = agent.pendingPermissions.length;
    else if (typeof agent.pendingPermissions === "number") next.pendingPermissions = agent.pendingPermissions;
    return next;
  };

  const apply = (payload: AgentUpdatePayload) => {
    if (!payload || typeof payload !== "object") return;
    if (payload.kind === "remove") {
      if (payload.agentId && fields.delete(payload.agentId)) notify();
      return;
    }
    const agent = payload.agent;
    if (!agent?.id) return;
    const prev = fields.get(agent.id) ?? null;
    const next = buildFields(agent, prev);
    if (sameFields(prev, next)) return; // 值未变化：保持同一引用，不通知。
    fields.set(agent.id, next);
    notify();
  };

  /**
   * R111-r2：全量 snapshot 完整原子替换 fields。
   * OwnedSubscriptions.restore() 静默重连复用同一 observer 并重投最新全量 snapshot——新快照中已缺席的
   * 旧会话必须删除，仍在且字段未变化者保持原引用，所有增删改完成后只 notify 一次（React 原子看到新世界）。
   */
  const replaceFromSnapshot = (entries: readonly unknown[]) => {
    const next = new Map<string, GoalLiveFields>();
    for (const rawEntry of entries) {
      const agent = (rawEntry as { agent?: NonNullable<AgentUpdatePayload["agent"]> } | null)?.agent;
      if (!agent?.id) continue;
      const prev = fields.get(agent.id) ?? null;
      const built = buildFields(agent, prev);
      next.set(agent.id, prev && sameFields(prev, built) ? prev : built);
    }
    let changed = next.size !== fields.size;
    if (!changed) {
      for (const [agentId, value] of next) {
        if (fields.get(agentId) !== value) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return;
    fields.clear();
    for (const [agentId, value] of next) fields.set(agentId, value);
    notify();
  };

  const clearFieldsAndNotify = () => {
    if (fields.size === 0) return;
    fields.clear();
    notify();
  };

  const releaseSubscription = (subscription: any): Promise<void> => {
    if (!subscription || typeof subscription.release !== "function") return Promise.resolve();
    let pending: Promise<unknown>;
    try { pending = Promise.resolve(subscription.release()); } catch (error) {
      warnFailure("订阅释放失败", error);
      return Promise.resolve();
    }
    return pending.then(() => undefined, error => { warnFailure("订阅释放失败", error); });
  };

  const scheduleRetry = (kind: string, error: unknown) => {
    if (stopped) return;
    warnFailure(kind, error);
    const exponent = Math.min(failures, 30);
    const delay = Math.min(maxDelayMs, baseDelayMs * (2 ** exponent));
    failures += 1;
    if (retryTimer !== null) {
      try { clearTimer(retryTimer); } catch { /* stale timer cleanup best effort */ }
      retryTimer = null;
    }
    let handle: unknown;
    handle = setTimer(() => {
      // 仅当前仍登记的那次退避到期才允许重建；已 clearTimer/被 start() 唤醒/被 stop() 取消的旧回调即使被误触也失效。
      if (retryTimer !== handle) return;
      retryTimer = null;
      if (stopped) return;
      void beginConnect();
    }, delay);
    retryTimer = handle;
  };

  const isActive = (conn: LiveConnection): boolean => !stopped && currentConn === conn && !conn.closed;

  /** 已建立订阅遇真实 observer.error 或订阅建立异常：释放旧句柄、标记需重建、清空旧字段通知未知态，再退避重建。 */
  const breakConnection = (conn: LiveConnection, kind: string, error: unknown) => {
    if (conn.closed || stopped || currentConn !== conn) return;
    conn.closed = true;
    currentConn = null;
    const unsubscribe = conn.unsubscribe;
    conn.unsubscribe = null;
    try { unsubscribe?.(); } catch { /* local observer removal best effort */ }
    void releaseSubscription(conn.subscription);
    clearFieldsAndNotify();
    scheduleRetry(kind, error);
  };

  const connectOnce = async (): Promise<void> => {
    if (stopped || !paseo) return;
    let result: any;
    try {
      result = await paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200 }, subscribe: {} });
    } catch (error) {
      if (!stopped) scheduleRetry("订阅失败", error);
      return;
    }
    if (stopped) {
      // SW-06：await 期间已 stop 则立刻释放订阅句柄，防止泄漏且绝不写入已清空状态。
      await releaseSubscription(result?.subscription);
      return;
    }
    const subscription = result?.subscription;
    if (!subscription || typeof subscription.subscribe !== "function") {
      await releaseSubscription(subscription);
      scheduleRetry("订阅失败", new Error("宿主未返回 agents.list 订阅句柄"));
      return;
    }
    const conn: LiveConnection = { subscription, unsubscribe: null, closed: false };
    currentConn = conn;
    let unsubscribe: (() => void) | null = null;
    try {
      replaceFromSnapshot(Array.isArray(result.entries) ? result.entries : []);
      unsubscribe = subscription.subscribe({
        snapshot: (snap: any) => {
          if (!isActive(conn)) return;
          if (!Array.isArray(snap?.entries)) return;
          replaceFromSnapshot(snap.entries);
        },
        update: (message: any) => {
          if (!isActive(conn)) return;
          if (message?.type === "agent_update") apply(message.payload);
        },
        error: (error: unknown) => { breakConnection(conn, "订阅失败", error); },
      } as any);
      if (typeof unsubscribe === "function") conn.unsubscribe = unsubscribe;
    } catch (error) {
      conn.closed = true;
      if (currentConn === conn) currentConn = null;
      try { unsubscribe?.(); } catch { /* best effort */ }
      await releaseSubscription(subscription);
      if (!stopped) {
        clearFieldsAndNotify();
        scheduleRetry("订阅失败", error);
      }
      return;
    }
    if (conn.closed) {
      // observer 在 subscribe 同步投递期间即报错：确保返回的本地退订函数也被清理，状态由 breakConnection 负责。
      try { unsubscribe?.(); } catch { /* best effort */ }
      conn.unsubscribe = null;
      return;
    }
    failures = 0;
  };

  const beginConnect = (): Promise<void> => {
    if (stopped || !paseo) return Promise.resolve();
    if (connecting) return connecting;
    const attempt = (async () => { await connectOnce(); })();
    connecting = attempt;
    void attempt.finally(() => { if (connecting === attempt) connecting = null; }).catch(() => {});
    return attempt;
  };

  return {
    get(agentId) { return fields.get(agentId) ?? null; },
    getSnapshot(agentId) { return fields.get(agentId) ?? null; },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    start() {
      if (stopped || !paseo) return Promise.resolve();
      if (currentConn) return Promise.resolve();
      if (connecting) return connecting;
      // 重新挂载/再次 start：立即唤醒，取消尚在等待的退避定时器；旧回调即使被误触也因 stopped/timer 校验失效。
      if (retryTimer !== null) {
        try { clearTimer(retryTimer); } catch { /* stale timer cleanup best effort */ }
        retryTimer = null;
      }
      return beginConnect();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (retryTimer !== null) {
        try { clearTimer(retryTimer); } catch { /* best effort */ }
        retryTimer = null;
      }
      const conn = currentConn;
      currentConn = null;
      if (conn) {
        conn.closed = true;
        const unsubscribe = conn.unsubscribe;
        conn.unsubscribe = null;
        try { unsubscribe?.(); } catch { /* best effort */ }
        void releaseSubscription(conn.subscription);
      }
      fields.clear();
      listeners.clear();
      warned.clear();
    },
    isAvailable() { return paseo !== null && paseo !== undefined; },
  };
}
