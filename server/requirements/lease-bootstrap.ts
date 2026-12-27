/**
 * V14 P1-09 受信任启动引导：本机受保护配置 -> createProtectedPolicy -> GitCasAuthority -> LeaseAgent，
 * 每个插件进程恰好一次；随后立即收口为窄端口。authority/token 不离开本模块闭包。
 * 配置缺失/非法（D-5）=> 全部域不强制、如实报告未受保护，不触碰权威/不 spawn git。
 */
// @ts-expect-error P1-08 vendored runtime is plain zero-dependency ESM synced from approved template.
import { GitCasAuthority } from "../v14-lease/git-cas-authority.mjs";
// @ts-expect-error P1-08 vendored runtime is plain zero-dependency ESM synced from approved template.
import { LeaseAgent } from "../v14-lease/agent.mjs";
// @ts-expect-error P1-08 vendored runtime is plain zero-dependency ESM synced from approved template.
import { createProtectedPolicy } from "../v14-lease/protected-policy.mjs";
import { execFile } from "node:child_process";
import { METADATA_KEY, requirementSessionSchema } from "../../shared/contracts.ts";
import { isMergedRequirement, isOpenRequirement } from "../../shared/requirements.ts";
import { loadLeaseHostConfig, parseLeaseHostConfig, type LeaseHostConfig } from "./lease-config.ts";
import type { HostOwner, HostOwnerResolver, RequirementLeaseCoordinatorPort } from "./lease-port.ts";
import type { LeaseBindingPolicy, LeaseDomainOption } from "./lease-binding.ts";
import { createRequirementLeasePort } from "./lease-port.ts";
import { cleanLeaseText } from "./lease-errors.ts";

export interface LeaseHostAdapter {
  resolveOwner?: HostOwnerResolver;
  aliveAgentIds?: (paseo: any) => Promise<string[]>;
}

export interface RequirementLeaseRuntimeOptions {
  configPath?: string;
  /** 测试注入的原始配置对象（等同该路径上的 JSON 内容）；生产不传。 */
  configRaw?: unknown;
  clock?: () => number;
  renewIntervalMs?: number;
  autoStart?: boolean;
  host?: LeaseHostAdapter;
}

export interface RequirementLeaseBundle {
  port: RequirementLeaseCoordinatorPort;
  policy: LeaseBindingPolicy;
}

const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function emptyPolicy(repo: string): LeaseBindingPolicy {
  return { repo, registeredDomains: new Set(), enforcedDomains: new Set(), enrolledAreaKeys: new Set(), domainOptions: [] };
}

async function git(args: string[], cwd?: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    execFile("git", args, { cwd, windowsHide: true, timeout: 8_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout).trim());
    });
  });
}

async function defaultServerId(paseo: any): Promise<string> {
  const directory = await paseo?.hosts?.list?.();
  const serverId = directory?.self?.serverId;
  if (typeof serverId !== "string" || !serverId.trim() || CONTROL_RE.test(serverId)) throw new Error("serverId unavailable");
  return serverId.trim();
}

async function defaultOwnerResolver(paseo: any, hostId: string, agentId: string): Promise<HostOwner> {
  const serverId = await defaultServerId(paseo);
  const refreshed = await paseo?.agents?.ref?.(agentId)?.refresh?.();
  const agent = refreshed?.agent;
  if (!agent) throw new Error("session unknown");
  const cwd = [agent.cwd, agent.workspace?.cwd, agent.config?.cwd].find((value: unknown): value is string => typeof value === "string" && value.trim().length > 0);
  if (!cwd) throw new Error("cwd unavailable");
  const branch = (await git(["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"])).trim();
  if (!branch || branch === "HEAD" || CONTROL_RE.test(branch) || branch.length > 200) throw new Error("branch unresolved");
  return { hostId, serverId, sessionId: agentId, branch };
}

async function defaultAliveAgentIds(paseo: any): Promise<string[]> {
  const alive: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const result = await paseo.agents.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    for (const entry of result?.entries ?? []) {
      const agent = entry?.agent;
      if (!agent || typeof agent.id !== "string") continue;
      if (agent.archivedAt !== undefined && agent.archivedAt !== null) continue;
      alive.push(agent.id);
    }
    if (!result?.pageInfo?.hasMore || !result?.pageInfo?.nextCursor) break;
    cursor = result.pageInfo.nextCursor;
  }
  return alive;
}

function hasOpenBinding(agent: any, domainId: string): boolean {
  try {
    const parsed = requirementSessionSchema.safeParse(agent?.metadata?.[METADATA_KEY]);
    if (!parsed.success || parsed.data.archivedAt !== null) return false;
    return parsed.data.items.some(item => item.domain === domainId && !isMergedRequirement(item) && isOpenRequirement(item));
  } catch {
    return false;
  }
}

export function createRequirementLeaseRuntime(paseo: any, options: RequirementLeaseRuntimeOptions = {}): RequirementLeaseBundle {
  const rawLoad = options.configRaw !== undefined
    ? parseLeaseHostConfig(options.configRaw, options.configPath ?? "<injected>")
    : loadLeaseHostConfig(options.configPath !== undefined ? { path: options.configPath } : {});
  const unprotected = (reason: string, repo = "session-workbench"): RequirementLeaseBundle => {
    const policy = emptyPolicy(repo);
    const clock = options.clock ?? (() => Date.now());
    const port = createRequirementLeasePort({
      authority: null, agent: null, policy, enforcement: "UNENROLLED", reason, clock,
      resolveOwner: async () => { throw new Error("unconfigured"); },
    });
    return { port, policy };
  };
  if (rawLoad.kind !== "loaded" || !rawLoad.config) return unprotected(rawLoad.reason);
  const config: LeaseHostConfig = rawLoad.config;
  let policy: any;
  try {
    policy = createProtectedPolicy({
      p0PublicKeys: [...config.p0PublicKeys],
      ...(Object.keys(config.repoBindings).length > 0 ? { repoBindings: config.repoBindings } : {}),
    });
  } catch {
    return unprotected("HOST_POLICY_INVALID", config.repo);
  }
  const registry = policy?.domainRegistry;
  if (!registry || registry.repo !== config.repo) return unprotected("HOST_POLICY_REPO_MISMATCH", config.repo);
  const domains = registry.domains as Record<string, { id: string; aliases?: string[]; title?: string; description?: string }>;
  const registeredDomains = new Set(Object.keys(domains));
  const enforcedDomains = new Set(Object.keys(domains).filter(id => config.enrollment[id] === true));
  if (enforcedDomains.size === 0) {
    const clock = options.clock ?? (() => Date.now());
    const bindingPolicy: LeaseBindingPolicy = { repo: config.repo, registeredDomains, enforcedDomains, enrolledAreaKeys: new Set(), domainOptions: [] };
    const port = createRequirementLeasePort({
      authority: null, agent: null, policy: bindingPolicy, enforcement: "DISABLED_BY_POLICY", reason: "NO_DOMAIN_ENFORCED", clock,
      resolveOwner: async () => { throw new Error("disabled"); },
    });
    return { port, policy: bindingPolicy };
  }
  const enrolledAreaKeys = new Set<string>([config.repo.trim().toLowerCase()]);
  const domainOptions: LeaseDomainOption[] = [];
  for (const id of [...enforcedDomains].sort()) {
    const entry = domains[id]!;
    enrolledAreaKeys.add(id.toLowerCase());
    for (const alias of entry.aliases ?? []) enrolledAreaKeys.add(alias.trim().toLowerCase());
    const description = cleanLeaseText(entry.title ?? entry.description ?? entry.aliases?.[0] ?? id, 80) || id;
    domainOptions.push({ domain: id, description });
  }
  const bindingPolicy: LeaseBindingPolicy = { repo: config.repo, registeredDomains, enforcedDomains, enrolledAreaKeys, domainOptions };

  const clock = options.clock ?? (() => Date.now());
  let stateReason = "OK";
  let recoveryError: string | null = null;
  let agent: any;
  try {
    const authority = new GitCasAuthority({
      repo: config.repo,
      remoteUrl: config.remoteUrl,
      trustPolicy: policy,
      ...(config.ttlMs !== undefined || config.clockSkewMs !== undefined ? { policy: { ...(config.ttlMs !== undefined ? { ttlMs: config.ttlMs } : {}), ...(config.clockSkewMs !== undefined ? { clockSkewMs: config.clockSkewMs } : {}) } } : {}),
    });
    agent = new LeaseAgent({
      authority,
      hostId: config.hostId,
      // Real daemon serverId is resolved lazily from paseo.hosts.list() before every owner resolution.
      // LeaseAgent only needs a non-empty placeholder here; every acquire passes the resolved full owner.
      serverId: "pending-host-identity",
      ...(options.renewIntervalMs !== undefined || config.renewIntervalMs !== undefined ? { renewIntervalMs: options.renewIntervalMs ?? config.renewIntervalMs } : {}),
      clock,
      autoStart: options.autoStart !== false,
      onEvent: (event: string, payload: any) => {
        // 只保留枚举型事件/域/码；payload 永不整体序列化（防未来字段带入 capability）。
        void payload;
        void event;
      },
    });
  } catch {
    return unprotected("RUNTIME_CONSTRUCT_FAILED", config.repo);
  }

  const resolveOwner: HostOwnerResolver = options.host?.resolveOwner
    ?? ((agentId: string) => defaultOwnerResolver(paseo, config.hostId, agentId));
  const port = createRequirementLeasePort({
    authority: null, agent, policy: bindingPolicy, enforcement: "ENFORCED", clock,
    reason: stateReason,
    resolveOwner: async (agentId: string) => {
      const resolved = await resolveOwner(agentId);
      if (!resolved || resolved.hostId !== config.hostId || !resolved.serverId || resolved.sessionId !== agentId) {
        throw new Error("owner identity mismatch");
      }
      agent.serverId = resolved.serverId;
      return resolved;
    },
  });
  const rawReady = async (): Promise<void> => {
    try {
      const alive = options.host?.aliveAgentIds ? await options.host.aliveAgentIds(paseo) : await defaultAliveAgentIds(paseo);
      const result = await agent.recoverFromAuthority(alive, { nowMs: clock() });
      // 孤儿对账：恢复出的本机活跃租约在对应会话账本中必须仍有一条该域开放绑定条目；否则释放。
      for (const record of result.restored ?? []) {
        const refreshed = await paseo?.agents?.ref?.(record.owner.sessionId)?.refresh?.();
        const aliveAgent = refreshed?.agent;
        if (!aliveAgent || !hasOpenBinding(aliveAgent, record.domainId)) {
          await agent.relinquishDomain(record.domainId, { reason: "RECOVERY_ORPHAN_RELEASE", nowMs: clock() });
        }
      }
    } catch (error) {
      recoveryError = cleanLeaseText((error as { code?: string } | undefined)?.code ?? "RECOVERY_FAILED", 80);
    }
  };
  let readyPromise: Promise<void> | null = null;
  // Wrap frozen port: whenReady is supplied through closure deps below instead of mutation.
  void readyPromise;
  const finalPort = Object.freeze({
    ...port,
    whenReady: () => {
      if (!readyPromise) readyPromise = rawReady();
      return readyPromise;
    },
    diagnostics: (): Readonly<Record<string, unknown>> => ({ ...port.diagnostics(), recoveryError }),
  });
  void stateReason;
  return { port: finalPort, policy: bindingPolicy };
}
