import type { GoalDoc, GoalRemoteWait, GoalRemoteWaitHost } from "../../shared/goal/contracts.ts";
import type { RequirementWakeChildFact, RequirementWakeObservation, RequirementWakeRemoteFact } from "../../shared/requirement-wake.ts";
import type { GoalHostClient, GoalHostRow, GoalPaseoApi } from "./engine.ts";

/** 远端等待复核基础间隔（兼容常量导出）。 */
export const GOAL_REMOTE_WAIT_POLL_MS = 2_000;
/** 远端主机重连后的订阅恢复稳定期。 */
export const GOAL_REMOTE_RECONNECT_STABLE_MS = 5_000;
/** 远端/宿主只读查询超时。 */
export const GOAL_REMOTE_QUERY_TIMEOUT_MS = 3_000;

/** 需求守卫详细子会话探查结果：本机 + 各启用远端主机的直接子会话与覆盖度（不轮询、只按需查询）。 */
export interface RequirementChildrenProbe {
  children: RequirementWakeChildFact[];
  observation: RequirementWakeObservation;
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

export async function recordAuthoritativeRemoteHosts(api: GoalPaseoApi, goal: GoalDoc): Promise<GoalRemoteWait | undefined> {
  const hostsApi = api.hosts;
  const prev = goal.remoteWait;
  if (!hostsApi?.list) return undefined;
  let directory: { self?: { serverId?: string }; hosts: ReadonlyArray<GoalHostRow> };
  try {
    directory = await withIoTimeout(hostsApi.list(), GOAL_REMOTE_QUERY_TIMEOUT_MS);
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
): Promise<{ rw: GoalRemoteWait; resolved: boolean }> {
  const hostsApi = api.hosts;
  if (!hostsApi?.list) return { rw: { ...rw, unconfirmed: true, offline: undefined, childrenUnknown: undefined }, resolved: false };
  let directory: { self?: { serverId?: string }; hosts: ReadonlyArray<GoalHostRow> };
  try {
    if (!cache.directory) {
      const pending = withIoTimeout(Promise.resolve(hostsApi.list()), GOAL_REMOTE_QUERY_TIMEOUT_MS);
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
      pending = probeRemoteHostChildren(hostsApi.client, rec.serverId, agentId);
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
): Promise<{ failed: boolean; running: boolean }> {
  const probed = await probeRemoteHostChildrenDetailed(getClient, serverId, agentId);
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
): Promise<{ failed: boolean; children: ProbedRemoteChild[] }> {
  let client: GoalHostClient | undefined;
  // S-06：getClient（真实 SDK hosts.client）必须单独持有原始 promise。超时/异常放弃时若 routed API
  // 之后才迟到建成，立刻 dispose 释放 route scope，绝不让句柄悬空累积到插件停止。
  const pendingClient = Promise.resolve().then(() => getClient(serverId));
  try {
    client = await withIoTimeout(pendingClient, GOAL_REMOTE_QUERY_TIMEOUT_MS);
    let cursor: string | undefined;
    const seen = new Set<string>();
    const children: ProbedRemoteChild[] = [];
    for (let pageNo = 0; pageNo < 1000; pageNo += 1) {
      const result: any = await withIoTimeout(client.agents.list({
        filter: { labels: { "paseo.parent-agent-id": agentId }, includeBackground: true },
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      }), GOAL_REMOTE_QUERY_TIMEOUT_MS);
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
async function probeLocalRequirementChildren(api: GoalPaseoApi, parentId: string): Promise<{ ok: boolean; children: RequirementWakeChildFact[] }> {
  try {
    const children: RequirementWakeChildFact[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let pageNo = 0; pageNo < 1000; pageNo += 1) {
      const result: any = await withIoTimeout(Promise.resolve(api.agents.list({
        filter: { labels: { "paseo.parent-agent-id": parentId }, includeBackground: true },
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      })), GOAL_REMOTE_QUERY_TIMEOUT_MS);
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

/**
 * R88 需求守卫事实探查（仅由现有 GoalEngine 唤醒/回合钩子按需调用，不新增轮询）：
 * - 本机完整翻页；远端目录逐个启用非本机主机检查 online+connectedAt 再路由翻页；
 * - 任一启用主机离线/失败、本机失败或目录失败 → 覆盖不完整（纯函数据此把空着需求记未知）；
 * - 无 hosts API 的精简测试替身按「仅本机覆盖」处理，保持既有单测兼容。
 */
export async function probeRequirementChildren(api: GoalPaseoApi, parentId: string): Promise<RequirementChildrenProbe> {
  const [local, directory] = await Promise.all([
    probeLocalRequirementChildren(api, parentId),
    (async (): Promise<{ ok: boolean; selfId?: string; hosts: ReadonlyArray<GoalHostRow> }> => {
      const hostsApi = api.hosts;
      if (!hostsApi?.list) return { ok: true, hosts: [] };
      try {
        const result = await withIoTimeout(Promise.resolve(hostsApi.list()), GOAL_REMOTE_QUERY_TIMEOUT_MS);
        if (!result || !Array.isArray(result.hosts)) return { ok: false, hosts: [] };
        return { ok: true, selfId: result.self?.serverId, hosts: result.hosts };
      } catch {
        return { ok: false, hosts: [] };
      }
    })(),
  ]);
  const children: RequirementWakeChildFact[] = [...local.children];
  const remotes: RequirementWakeRemoteFact[] = [];
  const validHostRow = (row: unknown): row is GoalHostRow =>
    !!row && typeof row === "object" && !Array.isArray(row)
    && typeof (row as { serverId?: unknown }).serverId === "string"
    && ((row as { serverId: string }).serverId.trim().length > 0);
  const directoryOk = directory.ok && directory.hosts.every(validHostRow);
  if (directoryOk) {
    for (const row of directory.hosts) {
      const serverId = row.serverId;
      if (typeof serverId !== "string" || serverId.trim().length === 0) continue;
      if (serverId === directory.selfId) continue;
      if (row.enabled === false || row.status === "disabled") continue;
      const label = row.label ?? null;
      if (row.status !== "online" || !row.connectedAt) {
        remotes.push({ serverId, label, status: "offline" });
        continue;
      }
      if (!api.hosts?.client) {
        remotes.push({ serverId, label, status: "failed" });
        continue;
      }
      const probed = await probeRemoteHostChildrenDetailed(api.hosts.client.bind(api.hosts), serverId, parentId);
      if (probed.failed) {
        remotes.push({ serverId, label, status: "failed" });
        continue;
      }
      remotes.push({ serverId, label, status: "complete" });
      for (const child of probed.children) {
        if (!child.agentId) continue;
        children.push({ hostId: serverId, agentId: child.agentId, status: child.status, labels: child.labels, title: child.title ?? null });
      }
    }
  }
  return {
    children,
    observation: {
      directoryOk,
      localComplete: local.ok,
      ...(local.ok ? {} : { localError: "local children probe failed" }),
      remotes,
    },
  };
}
