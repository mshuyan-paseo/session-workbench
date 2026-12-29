import type { GoalDoc, GoalRemoteWait, GoalRemoteWaitHost } from "../../shared/goal/contracts.ts";
import type { RequirementWakeChildFact, RequirementWakeObservation, RequirementWakeRemoteFact } from "../../shared/requirement-wake.ts";
import type { GoalHostClient, GoalHostRow, GoalPaseoApi } from "./engine.ts";

/** 远端等待复核基础间隔（兼容常量导出）。 */
export const GOAL_REMOTE_WAIT_POLL_MS = 2_000;
/** 远端主机重连后的订阅恢复稳定期。 */
export const GOAL_REMOTE_RECONNECT_STABLE_MS = 5_000;
/** 远端/宿主只读查询超时。 */
export const GOAL_REMOTE_QUERY_TIMEOUT_MS = 3_000;
/** r2-7：后代跨主机 BFS 安全上限——最大深度 8（直接子会话为第 1 层）、最多收集 200 个后代，超限标记覆盖不完整。 */
export const REQUIREMENT_PROBE_MAX_DEPTH = 8;
export const REQUIREMENT_PROBE_MAX_DESCENDANTS = 200;

/** 需求守卫详细子会话探查结果：本机 + 各启用远端主机的直接子会话与覆盖度（不轮询、只按需查询）。 */
export interface RequirementChildrenProbe {
  children: RequirementWakeChildFact[];
  observation: RequirementWakeObservation;
}

export interface RequirementChildrenProbeOptions {
  /**
   * R134 SW-H1：调用方已确认当前没有任何可推进（可能空着/在办）或待确认失联的需求时，
   * 子会话事实不影响判定 → 直接跳过本机与远端主机 BFS（零 hosts.list / hosts.client / agents.list），
   * 返回完整空观测（无子会话、目录/本机覆盖完整、无远端缺口）。
   */
  skip?: boolean;
  /** R221 R1 MF-04: abort signal propagated to in-flight host probes. */
  signal?: AbortSignal;
  /** R221 R2-M01: legacy caller-scoped path waits for in-flight work settlement after timeout. */
  awaitSettlementOnTimeout?: boolean;
}

interface ProbedRemoteChild {
  agentId: string;
  status: string;
  labels: Record<string, string>;
  /** R91：远端宿主若返回标题/名称则带回，用于未归属提醒列出主机与标题；缺失不影响覆盖判定。 */
  title?: string | null;
}

const VALID_CHILD_STATUSES: ReadonlySet<string> = new Set(["initializing", "idle", "running", "error", "closed"]);

/**
 * F-03：探针条目严格校验。任何畸形（缺 agent/id/status、未知 status、labels 非字符串字典）一律 fail-closed，
 * 绝不再静默跳过把「本应 childrenUnknown」退化为「没有运行中子会话」。
 */
function validateChildEntry(entry: unknown, parentId: string): { ok: true; child: ProbedRemoteChild | null } | { ok: false } {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { ok: false };
  const agent = (entry as { agent?: unknown }).agent;
  if (!agent || typeof agent !== "object" || Array.isArray(agent)) return { ok: false };
  const record = agent as { id?: unknown; status?: unknown; labels?: unknown };
  if (typeof record.id !== "string" || record.id.trim().length === 0) return { ok: false };
  if (typeof record.status !== "string" || !VALID_CHILD_STATUSES.has(record.status)) return { ok: false };
  if (record.labels !== undefined && record.labels !== null) {
    if (typeof record.labels !== "object" || Array.isArray(record.labels)) return { ok: false };
  }
  const labels: Record<string, string> = {};
  if (record.labels && typeof record.labels === "object") {
    for (const [key, value] of Object.entries(record.labels as Record<string, unknown>)) {
      if (typeof value !== "string") return { ok: false };
      labels[key] = value;
    }
  }
  const parent = labels["paseo.parent-agent-id"];
  if (typeof parent === "string" && parent !== parentId) return { ok: true, child: null };
  const rawAgent = agent as { title?: unknown; name?: unknown };
  const title = typeof rawAgent.title === "string" ? rawAgent.title : typeof rawAgent.name === "string" ? rawAgent.name : null;
  return { ok: true, child: { agentId: record.id, status: record.status, labels, title } };
}

export interface RemoteProbeCache {
  directory?: Promise<{ self?: { serverId?: string }; hosts: ReadonlyArray<GoalHostRow> }>;
  remote: Map<string, Promise<{ failed: boolean; running: boolean }>>;
}

export function createRemoteProbeCache(): RemoteProbeCache {
  return { remote: new Map() };
}

/** I/O 查询有界超时（用宿主原生计时器并 unref，不占用引擎时钟/不产出会话调度定时器）。 */
export async function withIoTimeout<T>(work: Promise<T>, ms: number, label = "remote query timeout"): Promise<T> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        handle = setTimeout(() => reject(new Error(label)), ms);
        (handle as { unref?: () => void }).unref?.();
      }),
    ]);
  } finally {
    if (handle !== undefined) clearTimeout(handle);
  }
}

/**
 * R221 R1 MF-04 / R2-M01: abort-aware I/O timeout.
 *
 * The AbortSignal is passed to the host API for timely cancellation where supported (0.23.0
 * long-lived service path and cooperative callers). However the real 0.22.4 SDK `fetchAgents`
 * does NOT consume `options.signal`: a request may reject asynchronously after abort or ignore it
 * and resolve much later. When such a request is made through an unconfirmed caller-scoped
 * `context.paseo`, waiting only a couple of microtasks would let the handler return while the
 * scoped proxy still tracks in-flight work; scope.dispose() would then reject it with
 * "Daemon client closed".
 *
 * Therefore `awaitSettlementOnTimeout` is used only for legacy caller-scoped calls: on timeout we
 * still abort and we STILL reject with the timeout error, but only after the in-flight `work`
 * actually settles (late results are never promoted to success). The default (false) preserves a
 * hard timeout for long-lived service handles and direct callers so a never-settling request can
 * never hang the caller.
 */
export async function withAbortableIoTimeout<T>(
  ms: number,
  label: string,
  start: (signal: AbortSignal) => Promise<T> | T,
  outerSignal?: AbortSignal,
  awaitSettlementOnTimeout = false,
): Promise<T> {
  const controller = new AbortController();
  let handle: ReturnType<typeof setTimeout> | undefined;
  let onOuterAbort: (() => void) | undefined;
  if (outerSignal) {
    if (outerSignal.aborted) controller.abort();
    else {
      onOuterAbort = () => { try { controller.abort(); } catch { /* already aborted */ } };
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    }
  }
  let work: Promise<T>;
  try {
    work = Promise.resolve().then(() => start(controller.signal));
  } catch (error) {
    outerSignal?.removeEventListener("abort", onOuterAbort ?? (() => {}));
    throw error;
  }
  // Observe late rejection after a hard-timeout win; the caller only sees the timeout error.
  void work.catch(() => {});
  try {
    if (awaitSettlementOnTimeout) {
      return await new Promise<T>((resolve, reject) => {
        let timedOut = false;
        let settled = false;
        const finish = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          fn();
        };
        handle = setTimeout(() => {
          if (settled) return;
          timedOut = true;
          try { controller.abort(); } catch { /* noop */ }
          // Caller-scoped legacy path: the request may reject 10ms after abort or ignore the
          // signal and naturally settle at 3023ms. Either way wait for real settlement, then
          // unconditionally throw the timeout error (a late success is NOT a successful probe).
          void work.then(
            () => finish(() => reject(new Error(label))),
            () => finish(() => reject(new Error(label))),
          );
        }, ms);
        (handle as { unref?: () => void }).unref?.();
        work.then(
          value => { if (!timedOut) finish(() => resolve(value)); },
          error => { if (!timedOut) finish(() => reject(error)); },
        );
      });
    }
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        handle = setTimeout(() => {
          const error = new Error(label);
          try { controller.abort(); } catch { /* noop */ }
          // Hard timeout for long-lived service handles: abort is requested, but we deliberately
          // do NOT await an unconfirmed scoped request here (the caller must use settlement mode).
          void Promise.resolve().then(() => Promise.resolve()).then(() => reject(error));
        }, ms);
        (handle as { unref?: () => void }).unref?.();
      }),
    ]);
  } finally {
    if (handle !== undefined) clearTimeout(handle);
    if (outerSignal && onOuterAbort) outerSignal.removeEventListener("abort", onOuterAbort);
  }
}

export async function hasLocalChildren(api: GoalPaseoApi, agentId: string): Promise<boolean> {
  try {
    const result = await api.agents.list({
      filter: { labels: { "paseo.parent-agent-id": agentId }, includeBackground: true },
      page: { limit: 200 },
    });
    if (result.pageInfo.hasMore) return true;
    return result.entries.some(({ agent }) => agent.status === "running" || agent.status === "initializing");
  } catch {
    return true;
  }
}

export function remoteWaitCandidates(
  directory: { self?: { serverId?: string }; hosts: ReadonlyArray<GoalHostRow> },
  prev?: GoalRemoteWait,
): GoalRemoteWaitHost[] {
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

export async function recordAuthoritativeRemoteHosts(
  api: GoalPaseoApi,
  goal: GoalDoc,
  options: { awaitSettlementOnTimeout?: boolean; signal?: AbortSignal } = {},
): Promise<GoalRemoteWait | undefined> {
  const hostsApi = api.hosts;
  const prev = goal.remoteWait;
  if (!hostsApi?.list) return undefined;
  let directory: { self?: { serverId?: string }; hosts: ReadonlyArray<GoalHostRow> };
  try {
    directory = await withAbortableIoTimeout(
      GOAL_REMOTE_QUERY_TIMEOUT_MS,
      "remote query timeout",
      signal => Promise.resolve(hostsApi.list({ signal })),
      options.signal,
      options.awaitSettlementOnTimeout === true,
    );
  } catch {
    return { ...(prev ?? { hosts: [] }), unconfirmed: true, offline: undefined, childrenUnknown: undefined };
  }
  const rw: GoalRemoteWait = { hosts: remoteWaitCandidates(directory, prev) };
  if (prev?.since !== undefined) rw.since = prev.since;
  if (rw.hosts.length === 0) rw.unconfirmed = true;
  return rw;
}

/**
 * 远端子会话探测（R57 第四轮 D/T3）：
 * - 大量目标并发探测时通过短时在途缓存合并同主机目录与同 (serverId, parent) 查询，不另设定时器；
 * - 始终按 paseo.parent-agent-id 过滤并翻完所有页；缺 cursor/游标循环/异常一律记 childrenUnknown，绝不当作无运行。
 */
export async function evaluateRemoteWait(
  api: GoalPaseoApi,
  cache: RemoteProbeCache,
  agentId: string,
  rw: GoalRemoteWait,
  now: number,
  options: { awaitSettlementOnTimeout?: boolean; signal?: AbortSignal } = {},
): Promise<{ rw: GoalRemoteWait; resolved: boolean }> {
  const hostsApi = api.hosts;
  if (!hostsApi?.list) return { rw: { ...rw, unconfirmed: true, offline: undefined, childrenUnknown: undefined }, resolved: false };
  let directory: { self?: { serverId?: string }; hosts: ReadonlyArray<GoalHostRow> };
  try {
    if (!cache.directory) {
      const pending = withAbortableIoTimeout(
        GOAL_REMOTE_QUERY_TIMEOUT_MS,
        "remote query timeout",
        signal => Promise.resolve(hostsApi.list({ signal })),
        options.signal,
        options.awaitSettlementOnTimeout === true,
      );
      cache.directory = pending;
      void pending.finally(() => { if (cache.directory === pending) cache.directory = undefined; }).catch(() => {});
    }
    directory = await cache.directory;
  } catch {
    return { rw: { ...rw, unconfirmed: true, offline: undefined, childrenUnknown: undefined }, resolved: false };
  }
  const byId = new Map((directory.hosts ?? []).map(row => [row.serverId, row]));
  let hosts = rw.hosts.map(h => ({ ...h }));
  if (hosts.length === 0) {
    hosts = remoteWaitCandidates(directory, undefined);
    if (hosts.length === 0) {
      return { rw: { hosts: [], unconfirmed: true, offline: undefined, childrenUnknown: undefined, ...(rw.since !== undefined ? { since: rw.since } : {}) }, resolved: false };
    }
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
      rec.connectedAt = row.connectedAt;
      rec.label = row.label ?? rec.label;
      const at = Date.parse(row.connectedAt);
      stableUntil = (Number.isFinite(at) ? at : now) + GOAL_REMOTE_RECONNECT_STABLE_MS;
    }
    if (row.label !== undefined && row.label !== null) rec.label = row.label;
  }
  if (offline.length > 0) return { rw: { ...next, offline, unconfirmed: undefined, childrenUnknown: undefined }, resolved: false };
  if (stableUntil !== undefined && now < stableUntil) return { rw: { ...next, stableUntil }, resolved: false };

  let anyRunning = false;
  let probeFailed = false;
  for (const rec of next.hosts) {
    if (!hostsApi.client) { probeFailed = true; break; }
    const key = `${rec.serverId}\u0000${agentId}`;
    let pending = cache.remote.get(key);
    if (!pending) {
      pending = probeRemoteHostChildren(
        hostsApi.client,
        rec.serverId,
        agentId,
        options.signal,
        options.awaitSettlementOnTimeout === true,
      );
      cache.remote.set(key, pending);
      void pending.finally(() => { if (cache.remote.get(key) === pending) cache.remote.delete(key); }).catch(() => {});
    }
    const probed = await pending;
    if (probed.failed) probeFailed = true;
    if (probed.running) anyRunning = true;
  }
  if (probeFailed) return { rw: { ...next, childrenUnknown: true }, resolved: false };
  if (anyRunning) return { rw: next, resolved: false };
  return { rw: next, resolved: true };
}

async function probeRemoteHostChildren(
  getClient: (serverId: string) => Promise<GoalHostClient>,
  serverId: string,
  agentId: string,
  outerSignal?: AbortSignal,
  awaitSettlementOnTimeout = false,
): Promise<{ failed: boolean; running: boolean }> {
  const probed = await probeRemoteHostChildrenDetailed(getClient, serverId, agentId, outerSignal, awaitSettlementOnTimeout);
  const running = probed.children.some(child => child.status === "running" || child.status === "initializing");
  return { failed: probed.failed, running };
}

/**
 * 详细版远端探测（供 R88 需求守卫读取真实标签/状态；既有 evaluateRemoteWait 仍只派生 running 布尔，行为不变）。
 * 超时/异常/游标缺失或循环一律 failed 且丢弃半截数据；S-06 迟到 routed API dispose 契约保持不变。
 */
async function probeRemoteHostChildrenDetailed(
  getClient: (serverId: string) => Promise<GoalHostClient>,
  serverId: string,
  agentId: string,
  outerSignal?: AbortSignal,
  awaitSettlementOnTimeout = false,
): Promise<{ failed: boolean; children: ProbedRemoteChild[] }> {
  let client: GoalHostClient | undefined;
  // S-06：getClient（真实 SDK hosts.client）必须单独持有原始 promise。超时/异常放弃时若 routed API
  // 之后才迟到建成，立刻 dispose 释放 route scope，绝不让句柄悬空累积到插件停止。
  const pendingClient = Promise.resolve().then(() => getClient(serverId));
  try {
    client = await withAbortableIoTimeout(
      GOAL_REMOTE_QUERY_TIMEOUT_MS,
      "remote query timeout",
      () => pendingClient,
      outerSignal,
      awaitSettlementOnTimeout,
    );
    const activeClient = client;
    let cursor: string | undefined;
    const seen = new Set<string>();
    const children: ProbedRemoteChild[] = [];
    for (let pageNo = 0; pageNo < 1000; pageNo += 1) {
      const result: any = await withAbortableIoTimeout(
        GOAL_REMOTE_QUERY_TIMEOUT_MS,
        "remote query timeout",
        signal => Promise.resolve(activeClient.agents.list({
          filter: { labels: { "paseo.parent-agent-id": agentId }, includeBackground: true },
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
          signal,
        })),
        outerSignal,
        awaitSettlementOnTimeout,
      );
      if (!result || !Array.isArray(result.entries)) return { failed: true, children: [] };
      for (const entry of result.entries) {
        const checked = validateChildEntry(entry, agentId);
        if (!checked.ok) return { failed: true, children: [] };
        if (checked.child) children.push(checked.child);
      }
      if (result.pageInfo?.hasMore !== true) return { failed: false, children };
      const nextCursor: unknown = result.pageInfo?.nextCursor ?? result.pageInfo?.cursor;
      if (typeof nextCursor !== "string" || nextCursor.length === 0 || nextCursor === cursor || seen.has(nextCursor)) {
        return { failed: true, children: [] };
      }
      seen.add(nextCursor);
      cursor = nextCursor;
    }
    return { failed: true, children: [] };
  } catch {
    return { failed: true, children: [] };
  } finally {
    if (client?.dispose) {
      try { await client.dispose(); } catch { /* best effort */ }
    } else {
      // 超时/放弃路径：client 尚未赋值。挂迟到释放；getClient 自身 reject 时由 catch 静默消费。
      void pendingClient.then(late => {
        if (!late?.dispose) return undefined;
        try { return Promise.resolve(late.dispose()); } catch { return undefined; }
      }).catch(() => undefined);
    }
  }
}

/** 本机直接子会话：翻完全部分页并保留真实 labels/status；任何失败/畸形/游标异常按覆盖不完整处理。 */
async function probeLocalRequirementChildren(
  api: GoalPaseoApi,
  parentId: string,
  outerSignal?: AbortSignal,
  awaitSettlementOnTimeout = false,
): Promise<{ ok: boolean; children: RequirementWakeChildFact[] }> {
  try {
    const children: RequirementWakeChildFact[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let pageNo = 0; pageNo < 1000; pageNo += 1) {
      const result: any = await withAbortableIoTimeout(
        GOAL_REMOTE_QUERY_TIMEOUT_MS,
        "remote query timeout",
        signal => Promise.resolve(api.agents.list({
          filter: { labels: { "paseo.parent-agent-id": parentId }, includeBackground: true },
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
          signal,
        })),
        outerSignal,
        awaitSettlementOnTimeout,
      );
      if (!result || !Array.isArray(result.entries)) return { ok: false, children: [] };
      for (const entry of result.entries) {
        const checked = validateChildEntry(entry, parentId);
        if (!checked.ok) return { ok: false, children: [] };
        if (!checked.child) continue;
        const agent = (entry as any).agent;
        children.push({
          hostId: "self",
          agentId: checked.child.agentId,
          status: checked.child.status,
          labels: checked.child.labels,
          title: typeof (agent as any).title === "string" ? (agent as any).title : typeof (agent as any).name === "string" ? (agent as any).name : null,
        });
      }
      if (result.pageInfo?.hasMore !== true) return { ok: true, children };
      const nextCursor: unknown = result.pageInfo?.nextCursor ?? result.pageInfo?.cursor;
      if (typeof nextCursor !== "string" || nextCursor.length === 0 || nextCursor === cursor || seen.has(nextCursor)) return { ok: false, children: [] };
      seen.add(nextCursor);
      cursor = nextCursor;
    }
    return { ok: false, children: [] };
  } catch {
    return { ok: false, children: [] };
  }
}

/** 单页循环：用已持有的 routed client 按 parent 标签翻完全部页；任何超时/异常/畸形/游标异常一律 failed 且丢弃本层半截数据。 */
async function listRemoteChildrenWithClient(
  client: GoalHostClient,
  parentId: string,
  outerSignal?: AbortSignal,
  awaitSettlementOnTimeout = false,
): Promise<{ failed: boolean; children: ProbedRemoteChild[] }> {
  try {
    let cursor: string | undefined;
    const seen = new Set<string>();
    const children: ProbedRemoteChild[] = [];
    for (let pageNo = 0; pageNo < 1000; pageNo += 1) {
      const result: any = await withAbortableIoTimeout(
        GOAL_REMOTE_QUERY_TIMEOUT_MS,
        "remote query timeout",
        signal => Promise.resolve().then(() => client.agents.list({
          filter: { labels: { "paseo.parent-agent-id": parentId }, includeBackground: true },
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
          signal,
        })),
        outerSignal,
        awaitSettlementOnTimeout,
      );
      if (!result || !Array.isArray(result.entries)) return { failed: true, children: [] };
      for (const entry of result.entries) {
        const checked = validateChildEntry(entry, parentId);
        if (!checked.ok) return { failed: true, children: [] };
        if (checked.child) children.push(checked.child);
      }
      if (result.pageInfo?.hasMore !== true) return { failed: false, children };
      const nextCursor: unknown = result.pageInfo?.nextCursor ?? result.pageInfo?.cursor;
      if (typeof nextCursor !== "string" || nextCursor.length === 0 || nextCursor === cursor || seen.has(nextCursor)) {
        return { failed: true, children: [] };
      }
      seen.add(nextCursor);
      cursor = nextCursor;
    }
    return { failed: true, children: [] };
  } catch {
    return { failed: true, children: [] };
  }
}

/** 取得一台远端的唯一 routed client（BFS 全程复用）；超时/异常后的迟到建成句柄沿用 S-06 立即 dispose 契约。 */
async function acquireRemoteProbeClient(
  getClient: (serverId: string) => Promise<GoalHostClient>,
  serverId: string,
  outerSignal?: AbortSignal,
  awaitSettlementOnTimeout = false,
): Promise<{ ok: true; client: GoalHostClient; dispose: () => Promise<void> } | { ok: false }> {
  const pendingClient = Promise.resolve().then(() => getClient(serverId));
  let client: GoalHostClient;
  try {
    client = await withAbortableIoTimeout(
      GOAL_REMOTE_QUERY_TIMEOUT_MS,
      "remote query timeout",
      () => pendingClient,
      outerSignal,
      awaitSettlementOnTimeout,
    );
  } catch {
    void pendingClient.then(late => {
      if (!late?.dispose) return undefined;
      try { return Promise.resolve(late.dispose()); } catch { return undefined; }
    }).catch(() => undefined);
    return { ok: false };
  }
  let disposed = false;
  return {
    ok: true,
    client,
    async dispose() {
      if (disposed) return;
      disposed = true;
      if (client?.dispose) {
        try { await client.dispose(); } catch { /* best effort */ }
      }
    },
  };
}

interface RemoteBfsSlot {
  serverId: string;
  label: string | null;
  status: "offline" | "failed" | "complete";
  route?: { ok: true; client: GoalHostClient; dispose: () => Promise<void> } | { ok: false };
}

/**
 * R88/r2-7 需求守卫事实探查（仅由目标引擎钩子或 requirement_upsert 顺序硬约束按需调用，不新增轮询）：
 * - 从 root 出发做有界跨主机 BFS：对每个节点在本机与全部在线远端按 `paseo.parent-agent-id` 分页查直接子会话，
 *   收集任意层级后代（孙会话/跨主机派生会话对守卫与顺序硬约束同样可见）；
 * - 深度上限 REQUIREMENT_PROBE_MAX_DEPTH、后代总数上限 REQUIREMENT_PROBE_MAX_DESCENDANTS，超限停止扩张并标记不完整；
 * - expanded/scheduled 防止 parent 标签成环；同一 agentId 跨主机同时出现时保留各自 hostId/hostLabel 事实但只展开一次；
 * - 每台在线远端全程只取一个 routed client 并在 finally 统一 dispose 恰一次；离线/失败/本机任一查询失败或目录畸形
 *   → 覆盖不完整（纯函数把空着记未知；顺序硬约束只用已观测到的 expired 证据）；无 hosts API 替身按仅本机覆盖。
 */
export async function probeRequirementChildren(
  api: GoalPaseoApi,
  parentId: string,
  options: RequirementChildrenProbeOptions = {},
): Promise<RequirementChildrenProbe> {
  if (options.skip === true) {
    return { children: [], observation: { directoryOk: true, localComplete: true, remotes: [] } };
  }
  const directory = await (async (): Promise<{ ok: boolean; selfId?: string; hosts: ReadonlyArray<GoalHostRow> }> => {
    const hostsApi = api.hosts;
    if (!hostsApi?.list) return { ok: true, hosts: [] };
    try {
      // R221 R3-M01: hosts.list is the first inner step of the same legacy caller-scoped chain.
      // Propagate both the outer abort signal and settlement mode; 0.23 raw service keeps hard timeout.
      const result = await withAbortableIoTimeout(
        GOAL_REMOTE_QUERY_TIMEOUT_MS,
        "remote query timeout",
        signal => Promise.resolve(hostsApi.list({ signal })),
        options.signal,
        options.awaitSettlementOnTimeout === true,
      );
      if (!result || !Array.isArray(result.hosts)) return { ok: false, hosts: [] };
      return { ok: true, selfId: result.self?.serverId, hosts: result.hosts };
    } catch {
      return { ok: false, hosts: [] };
    }
  })();
  const validHostRow = (row: unknown): row is GoalHostRow =>
    !!row && typeof row === "object" && !Array.isArray(row)
    && typeof (row as { serverId?: unknown }).serverId === "string"
    && ((row as { serverId: string }).serverId.trim().length > 0);
  const directoryOk = directory.ok && directory.hosts.every(validHostRow);
  const slots: RemoteBfsSlot[] = [];
  if (directoryOk) {
    for (const row of directory.hosts) {
      const serverId = row.serverId;
      if (typeof serverId !== "string" || serverId.trim().length === 0) continue;
      if (serverId === directory.selfId) continue;
      if (row.enabled === false || row.status === "disabled") continue;
      const label = row.label ?? null;
      if (row.status !== "online" || !row.connectedAt) {
        slots.push({ serverId, label, status: "offline" });
        continue;
      }
      if (!api.hosts?.client) {
        slots.push({ serverId, label, status: "failed" });
        continue;
      }
      slots.push({ serverId, label, status: "complete" });
    }
  }
  const onlineSlots = slots.filter(slot => slot.status === "complete");
  const getClient = api.hosts?.client?.bind(api.hosts);
  if (onlineSlots.length > 0 && getClient) {
    await Promise.all(onlineSlots.map(async slot => {
      slot.route = await acquireRemoteProbeClient(
        getClient,
        slot.serverId,
        options.signal,
        options.awaitSettlementOnTimeout === true,
      );
      if (!slot.route.ok) slot.status = "failed";
    }));
  }
  const children: RequirementWakeChildFact[] = [];
  let localOk = true;
  let limitExceeded = false;
  try {
    const queue: Array<{ agentId: string; depth: number }> = [{ agentId: parentId, depth: 0 }];
    const scheduled = new Set<string>([parentId]);
    const expanded = new Set<string>();
    const seenFacts = new Set<string>();
    const consider = (fact: RequirementWakeChildFact, depth: number, hostId: string, hostLabel: string | null): void => {
      if (limitExceeded) return;
      const agentId = fact.agentId;
      if (!agentId || expanded.has(agentId)) return; // 环/回边：祖先或已展开节点不再收集/扩张
      const factKey = `${hostId}\u0000${agentId}`;
      if (seenFacts.has(factKey)) return;
      if (depth + 1 > REQUIREMENT_PROBE_MAX_DEPTH || children.length >= REQUIREMENT_PROBE_MAX_DESCENDANTS) {
        limitExceeded = true;
        return;
      }
      seenFacts.add(factKey);
      children.push({ ...fact, hostId, hostLabel, title: fact.title ?? null });
      if (!scheduled.has(agentId)) {
        scheduled.add(agentId);
        queue.push({ agentId, depth: depth + 1 });
      }
    };
    while (queue.length > 0 && !limitExceeded) {
      const current = queue.shift()!;
      expanded.add(current.agentId);
      if (localOk) {
        const local = await probeLocalRequirementChildren(api, current.agentId, options.signal, options.awaitSettlementOnTimeout === true);
        if (!local.ok) {
          localOk = false;
        } else {
          for (const child of local.children) {
            consider(child, current.depth, "self", null);
            if (limitExceeded) break;
          }
        }
      }
      if (limitExceeded) break;
      for (const slot of slots) {
        if (slot.status !== "complete" || !slot.route?.ok) continue;
        const probed = await listRemoteChildrenWithClient(slot.route.client, current.agentId, options.signal, options.awaitSettlementOnTimeout === true);
        if (probed.failed) {
          slot.status = "failed";
          continue;
        }
        for (const child of probed.children) {
          consider({ hostId: slot.serverId, hostLabel: slot.label, agentId: child.agentId, status: child.status, labels: child.labels, title: child.title ?? null }, current.depth, slot.serverId, slot.label);
          if (limitExceeded) break;
        }
        if (limitExceeded) break;
      }
    }
  } finally {
    await Promise.all(slots.map(slot => slot.route?.ok ? slot.route.dispose() : undefined).filter(Boolean));
  }
  const remotes: RequirementWakeRemoteFact[] = slots.map(slot => ({
    serverId: slot.serverId,
    ...(slot.label !== null ? { label: slot.label } : {}),
    status: slot.status,
  }));
  return {
    children,
    observation: {
      directoryOk,
      localComplete: localOk && !limitExceeded,
      ...(localOk ? {} : { localError: "local children probe failed" }),
      ...(limitExceeded ? { descendantLimitExceeded: true } : {}),
      remotes,
    },
  };
}
