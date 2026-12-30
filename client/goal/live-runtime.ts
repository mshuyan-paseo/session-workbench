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
/** R117 R-01：agents.list 单页上限与完整分页翻页页数上限（与服务端恢复扫描同口径）。 */
export const GOAL_LIVE_LIST_PAGE_LIMIT = 200;
export const GOAL_LIVE_LIST_MAX_PAGES = 50;
/** R235-r4 F-R3-01：首屏订阅、非订阅补页与重连补页共用同一不可变排序，确保 nextCursor 的 cursorSort 严格匹配。 */
export const GOAL_LIVE_LIST_SORT: Array<{ key: "created_at"; direction: "asc" }> = [{ key: "created_at", direction: "asc" }];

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
   * R117 R-01：观察是否完整可用——真实宿主注入、已建立订阅且**完整分页快照全部页加载成功**才为 true。
   * 初始/重连分页未完成或失败重建窗口为 false（goal-view 仍按 hasObservationSource 识别真实来源并退回未知）。
   */
  isAvailable(): boolean;
  /**
   * R117 R-01：是否存在真实宿主观察来源（paseo 注入）。用于区分旧宿主无 paseo 的纯降级模式与
   * 「真实来源存在但快照尚未完整/正在重建」的未知窗口（后者 extraReady 必须为 false 而不是 undefined 当 0）。
   */
  hasObservationSource(): boolean;
}

/** store 缺省时的空外部 store（订阅无操作、快照恒 null、无观察来源），保证 hook 顺序稳定。 */
export const EMPTY_GOAL_LIVE_STORE: GoalLiveStore = {
  get: () => null,
  getSnapshot: () => null,
  subscribe: () => () => {},
  start: async () => {},
  stop: () => {},
  isAvailable: () => false,
  hasObservationSource: () => false,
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
  /** R117 R-01：重连分页快照序号；异步补齐完成时仅当前序号生效。 */
  snapshotSeq: number;
  hydrating: boolean;
  pendingUpdates: any[];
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
  /** R117 R-01：仅完整快照所有页加载成功才置 true；任何失败/重建/stop 立即清 false。 */
  let snapshotComplete = false;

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
    const pendingChoices = summarizePendingChoices(metadata?.[CHOICES_METADATA_KEY], Date.now(), agent.id ?? "");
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
  const replaceFromSnapshot = (entries: readonly unknown[], beforeNotify?: () => void): boolean => {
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
    if (!changed) return false;
    fields.clear();
    for (const [agentId, value] of next) fields.set(agentId, value);
    // R117 复审 Y-01：允许完成路径在最终通知前先置 snapshotComplete=true/failures=0，
    // 让同步订阅者在回调内读 isAvailable() 即得到真实恢复后的可用性。
    beforeNotify?.();
    notify();
    return true;
  };

  const clearFieldsAndNotify = () => {
    if (fields.size === 0) return;
    fields.clear();
    notify();
  };

  const readPageInfo = (pageInfo: unknown, label: string): { hasMore: boolean; nextCursor?: string } => {
    if (pageInfo === null || typeof pageInfo !== "object" || Array.isArray(pageInfo)) {
      throw new Error(`${label}缺少合法 pageInfo`);
    }
    const info = pageInfo as { hasMore?: unknown; nextCursor?: unknown };
    // R117 复审 S-01：hasMore 必须严格为布尔值；缺失/undefined/null/字符串/数字一律 fail-closed 拒收，
    // 仅完全未携带 pageInfo 的 R111 精简重连快照由 handleSnapshot 单独兼容为完整单页。
    if (typeof info.hasMore !== "boolean") throw new Error(`${label} pageInfo.hasMore 必须为布尔值`);
    if (info.hasMore === false) return { hasMore: false };
    const cursor = info.nextCursor;
    if (typeof cursor !== "string" || cursor.trim().length === 0) {
      throw new Error(`${label} hasMore=true 但 nextCursor 为空/非法`);
    }
    return { hasMore: true, nextCursor: cursor };
  };

  /**
   * R117 R-01：从首屏 entries + pageInfo 起沿 nextCursor 翻完所有页（仅读不订阅）。
   * 非数组 entries、缺失/非法 pageInfo、非法/空游标、回环游标、超过页数上限、后续页请求失败一律抛错 fail-closed。
   */
  const collectAllPages = async (firstEntries: unknown, firstPageInfo: unknown, label: string): Promise<unknown[]> => {
    if (!Array.isArray(firstEntries)) throw new Error(`${label}缺少 entries 数组`);
    const entries: unknown[] = [...firstEntries];
    let pageInfo = readPageInfo(firstPageInfo, label);
    const seenCursors = new Set<string>();
    let loadedPages = 1;
    while (pageInfo.hasMore) {
      if (stopped || !paseo) throw new Error("观察已停止");
      const cursor = pageInfo.nextCursor!;
      if (seenCursors.has(cursor)) throw new Error(`${label}分页游标回环，拒绝不完整快照`);
      seenCursors.add(cursor);
      if (loadedPages >= GOAL_LIVE_LIST_MAX_PAGES) {
        throw new Error(`${label}分页超过上限 ${GOAL_LIVE_LIST_MAX_PAGES} 页，拒绝不完整快照`);
      }
      const next: any = await paseo.agents.list({
        filter: { includeArchived: false },
        sort: GOAL_LIVE_LIST_SORT,
        page: { limit: GOAL_LIVE_LIST_PAGE_LIMIT, cursor },
      });
      if (!next || !Array.isArray(next.entries)) throw new Error(`${label}后续页缺少 entries 数组`);
      entries.push(...next.entries);
      loadedPages += 1;
      pageInfo = readPageInfo(next.pageInfo, `${label}后续页`);
    }
    return entries;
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
    conn.hydrating = false;
    conn.pendingUpdates = [];
    currentConn = null;
    snapshotComplete = false;
    const unsubscribe = conn.unsubscribe;
    conn.unsubscribe = null;
    try { unsubscribe?.(); } catch { /* local observer removal best effort */ }
    void releaseSubscription(conn.subscription);
    clearFieldsAndNotify();
    scheduleRetry(kind, error);
  };

  const hydrateConnectionSnapshot = async (
    conn: LiveConnection,
    firstEntries: readonly unknown[],
    firstPageInfo: unknown,
    seq: number,
  ): Promise<void> => {
    let fullEntries: unknown[];
    try {
      fullEntries = await collectAllPages(firstEntries, firstPageInfo, "agents.list 重连快照");
    } catch (error) {
      if (!isActive(conn) || conn.snapshotSeq !== seq) return;
      conn.hydrating = false;
      conn.pendingUpdates = [];
      breakConnection(conn, "订阅失败", error);
      return;
    }
    if (!isActive(conn) || conn.snapshotSeq !== seq) return;
    const pendingUpdates = conn.pendingUpdates;
    conn.hydrating = false;
    conn.pendingUpdates = [];
    // R117 复审 Y-01：完成时先置 snapshotComplete=true/failures=0，再触发最终通知；
    // 即便完整快照为空或与重连前同值，也必须通知订阅者感知可用性从 invalid 恢复为 valid。
    let completed = false;
    const markComplete = () => {
      snapshotComplete = true;
      failures = 0;
      completed = true;
    };
    replaceFromSnapshot(fullEntries, markComplete);
    if (!completed) {
      // replaceFromSnapshot 仅在字段变化时回调 beforeNotify；空结果/同值恢复同样要完成并通知。
      markComplete();
      notify();
    }
    for (const message of pendingUpdates) {
      if (message?.type === "agent_update") apply(message.payload);
    }
  };

  /** R117 R-01：重连 snapshot 也代表全量视图（可能仍只含首屏 + hasMore）；必须补齐所有页后一次原子替换。 */
  const handleSnapshot = (conn: LiveConnection, snap: any) => {
    // R117 复审 S-01：畸形重连全量快照严禁静默忽略并保留旧可用缓存；走统一断连清理/释放/退避重连。
    if (!Array.isArray(snap?.entries)) {
      breakConnection(conn, "订阅失败", new Error("agents.list 重连快照缺少 entries 数组"));
      return;
    }
    const seq = ++conn.snapshotSeq;
    let pageInfo: { hasMore: boolean; nextCursor?: string };
    try {
      // 兼容 R111 既有精简快照（无 pageInfo 视为完整单页）；显式携带 pageInfo 时严格校验。
      pageInfo = snap.pageInfo === undefined
        ? { hasMore: false }
        : readPageInfo(snap.pageInfo, "agents.list 重连快照");
    } catch (error) {
      breakConnection(conn, "订阅失败", error);
      return;
    }
    if (pageInfo.hasMore) {
      conn.hydrating = true;
      conn.pendingUpdates = [];
      snapshotComplete = false;
      // R117 复审 Y-01：进入异步补页窗口即视为对外快照失效；清空旧缓存并立刻通知，
      // 让已挂载订阅者同步从可用翻转为 unknown，而不是保留旧引用且零通知。
      fields.clear();
      notify();
      void hydrateConnectionSnapshot(conn, snap.entries, snap.pageInfo, seq);
      return;
    }
    conn.hydrating = false;
    conn.pendingUpdates = [];
    const wasComplete = snapshotComplete;
    let completed = false;
    const markComplete = () => {
      snapshotComplete = true;
      failures = 0;
      completed = true;
    };
    replaceFromSnapshot(snap.entries, markComplete);
    if (!completed) {
      markComplete();
      // 已完整可用的同值直接 snapshot 保持 R111「不通知、引用稳定」；只有此前失效（如补页中被
      // 完整单页 snapshot 抢先恢复）才必须补一次可用性恢复通知。
      if (!wasComplete) notify();
    }
  };

  const connectOnce = async (): Promise<void> => {
    if (stopped || !paseo) return;
    let result: any;
    try {
      result = await paseo.agents.list({ filter: { includeArchived: false }, sort: GOAL_LIVE_LIST_SORT, page: { limit: GOAL_LIVE_LIST_PAGE_LIMIT }, subscribe: {} });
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
      if (!stopped) {
        snapshotComplete = false;
        scheduleRetry("订阅失败", new Error("宿主未返回 agents.list 订阅句柄"));
      }
      return;
    }
    let initialEntries: unknown[];
    try {
      // R117 R-01：首屏只是第 1 页；必须沿 nextCursor 翻完所有页，任何非法/空游标/回环/超限/失败都 fail-closed。
      initialEntries = await collectAllPages(result.entries, result.pageInfo, "agents.list 初始响应");
    } catch (error) {
      await releaseSubscription(subscription);
      if (!stopped) {
        snapshotComplete = false;
        clearFieldsAndNotify();
        scheduleRetry("订阅失败", error);
      }
      return;
    }
    if (stopped) {
      await releaseSubscription(subscription);
      return;
    }
    const conn: LiveConnection = { subscription, unsubscribe: null, closed: false, snapshotSeq: 0, hydrating: false, pendingUpdates: [] };
    currentConn = conn;
    let unsubscribe: (() => void) | null = null;
    let subscribing = true;
    try {
      // 完整全页快照原子落位；随后的 subscribe 同步投递首屏 snapshot 必须忽略（真实 OwnedSubscription 行为）。
      replaceFromSnapshot(initialEntries);
      snapshotComplete = true;
      unsubscribe = subscription.subscribe({
        snapshot: (snap: any) => {
          if (!isActive(conn)) return;
          if (subscribing) return;
          handleSnapshot(conn, snap);
        },
        update: (message: any) => {
          if (!isActive(conn)) return;
          if (conn.hydrating) {
            if (conn.pendingUpdates.length < 1024) conn.pendingUpdates.push(message);
            return;
          }
          if (message?.type === "agent_update") apply(message.payload);
        },
        error: (error: unknown) => { breakConnection(conn, "订阅失败", error); },
      } as any);
      subscribing = false;
      if (typeof unsubscribe === "function") conn.unsubscribe = unsubscribe;
    } catch (error) {
      subscribing = false;
      conn.closed = true;
      conn.hydrating = false;
      conn.pendingUpdates = [];
      if (currentConn === conn) currentConn = null;
      snapshotComplete = false;
      try { unsubscribe?.(); } catch { /* best effort */ }
      await releaseSubscription(subscription);
      if (!stopped) {
        clearFieldsAndNotify();
        scheduleRetry("订阅失败", error);
      }
      return;
    }
    if (conn.closed) {
      subscribing = false;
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
      snapshotComplete = false;
      if (retryTimer !== null) {
        try { clearTimer(retryTimer); } catch { /* best effort */ }
        retryTimer = null;
      }
      const conn = currentConn;
      currentConn = null;
      if (conn) {
        conn.closed = true;
        conn.hydrating = false;
        conn.pendingUpdates = [];
        const unsubscribe = conn.unsubscribe;
        conn.unsubscribe = null;
        try { unsubscribe?.(); } catch { /* best effort */ }
        void releaseSubscription(conn.subscription);
      }
      fields.clear();
      listeners.clear();
      warned.clear();
    },
    isAvailable() {
      return paseo !== null && paseo !== undefined && snapshotComplete && currentConn !== null && !currentConn.closed;
    },
    hasObservationSource() { return paseo !== null && paseo !== undefined; },
  };
}
