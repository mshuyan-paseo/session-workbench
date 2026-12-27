/**
 * V14 P1-09 窄端口：service/coordinator 唯一能看到的租约能力。
 * authority / LeaseAgent / fencingToken 全部封闭在闭包内部；对外只有非秘密 LeaseView/outcome/诊断。
 * 不暴露任何 P0/管理方法，不暴露 includeCapabilities/listLeases/record。
 */
import type { LeaseBindingPolicy } from "./lease-binding.ts";
import { cleanLeaseText, mapLeaseError, RequirementLeaseToolError } from "./lease-errors.ts";

export interface HostOwner { hostId: string; serverId: string; sessionId: string; branch: string; }
export type LeaseEnforcementState = "ENFORCED" | "DISABLED_BY_POLICY" | "UNENROLLED";

export interface LeaseView {
  domainId: string;
  state: "ACQUIRED" | "RENEWED" | "EXPIRED_TAKEOVER";
  generation: number;
  ownerSessionId: string;
  expiresAt: number | null;
  reused: boolean;
}

export type LeaseReleaseOutcome =
  | { status: "RELEASED"; domainId: string; alreadyReleased: boolean }
  | { status: "ALREADY_LOST"; domainId: string; reason: string | null }
  | { status: "PENDING"; domainId: string; code: string };

export interface LeaseRuntimeStatus {
  enforcement: LeaseEnforcementState;
  /** 仅当配置有效、该域 enforce=true、已登记且运行时构造成功时包含；关闭/未入列一律 false。 */
  protectedDomains: readonly string[];
  enforcedDomains: readonly string[];
  reason?: string;
}

export interface RequirementLeaseCoordinatorPort {
  status(): LeaseRuntimeStatus;
  ensureHeld(domainId: string, agentId: string): Promise<LeaseView>;
  relinquish(domainId: string, agentId: string, reason: string): Promise<LeaseReleaseOutcome>;
  releaseAllForSession(agentId: string, reason: string): Promise<LeaseReleaseOutcome[]>;
  diagnostics(): Readonly<Record<string, unknown>>;
  whenReady?(): Promise<void>;
  dispose(): Promise<void>;
}

export type HostOwnerResolver = (agentId: string) => Promise<HostOwner>;

export interface LeasePortDeps {
  authority: unknown;
  agent: any;
  policy: LeaseBindingPolicy;
  enforcement: LeaseEnforcementState;
  reason?: string;
  resolveOwner: HostOwnerResolver;
  clock: () => number;
  ready?: () => Promise<void>;
}

function requireAgent(agent: any): any {
  if (!agent) throw new RequirementLeaseToolError("LEASE_CONFIG_INVALID", false, "LEASE_CONFIG_INVALID：租约运行时未启用或配置无效，本次未写入。");
  return agent;
}

function toView(record: any, reused: boolean, expiresAt?: unknown): LeaseView {
  const exp = typeof expiresAt === "number" ? expiresAt : typeof record?.expiresAt === "number" ? record.expiresAt : null;
  return {
    domainId: String(record.domainId),
    state: record.state,
    generation: record.generation,
    ownerSessionId: String(record.owner?.sessionId ?? ""),
    expiresAt: exp,
    reused,
  };
}

function gateFailure(agent: any, domainId: string): RequirementLeaseToolError {
  const gate = agent.getGateState(domainId);
  const reason = gate?.reason === "LEASE_PAUSED_FOR_P0" ? "LEASE_PAUSED_FOR_P0" : "LEASE_STALE";
  const detailReason = typeof gate?.details?.reason === "string" && /^[A-Z0-9_]+$/.test(gate.details.reason) ? gate.details.reason : "STATE_INACTIVE";
  if (reason === "LEASE_PAUSED_FOR_P0") {
    return new RequirementLeaseToolError("LEASE_PAUSED_FOR_P0", false, `LEASE_PAUSED_FOR_P0：域 ${domainId} 正被 P0 热修暂停，原持有者保留预约但禁止写入，须待控制面完成恢复。`, { domainId });
  }
  return mapLeaseError({ code: "FENCING_TOKEN_STALE", details: { reason: detailReason } }, domainId);
}

export function createRequirementLeasePort(deps: LeasePortDeps): RequirementLeaseCoordinatorPort {
  const { agent, policy, enforcement, clock } = deps;
  const enforced = [...policy.enforcedDomains];
  const status = (): LeaseRuntimeStatus => ({
    enforcement,
    protectedDomains: enforcement === "ENFORCED" ? Object.freeze([...policy.enforcedDomains]) : Object.freeze([]),
    enforcedDomains: enforcement === "ENFORCED" ? Object.freeze([...policy.enforcedDomains]) : Object.freeze([]),
    ...(deps.reason ? { reason: cleanLeaseText(deps.reason, 80) } : {}),
  });

  async function ensureHeld(domainId: string, agentId: string): Promise<LeaseView> {
    if (enforcement !== "ENFORCED" || !policy.enforcedDomains.has(domainId)) {
      throw new RequirementLeaseToolError("LEASE_DOMAIN_INVALID", false, "LEASE_DOMAIN_INVALID：该域未在本机受信任配置中强制启用。", { domainId });
    }
    const runtime = requireAgent(agent);
    const owner = await deps.resolveOwner(agentId);
    const tracked = runtime.getTrackedLease(domainId);
    if (tracked && tracked.owner?.sessionId === agentId && tracked.owner?.hostId === owner.hostId && tracked.owner?.serverId === owner.serverId) {
      if (!runtime.isWriteOpen(domainId)) throw gateFailure(runtime, domainId);
      const stillOpen = await runtime.revalidateWriteGate(domainId);
      if (!stillOpen) throw gateFailure(runtime, domainId);
      if (tracked.owner?.branch !== owner.branch) {
        // Branch drift is not silently adopted under an old owner record; require explicit re-acquire.
        throw new RequirementLeaseToolError("LEASE_STALE", false, "LEASE_STALE：当前分支与租约登记不一致，请重新确认负责关系。", { domainId, reason: "OWNER_MISMATCH" });
      }
      return toView(tracked, true);
    }
    try {
      const result = await runtime.acquire({ domainId, sessionId: agentId, owner, nowMs: clock() });
      return toView(result.record, Boolean(result.reused), result.expiresAt);
    } catch (error) {
      throw mapLeaseError(error, domainId);
    }
  }

  async function relinquish(domainId: string, agentId: string, reason: string): Promise<LeaseReleaseOutcome> {
    const runtime = requireAgent(agent);
    const tracked = runtime.getTrackedLease(domainId);
    if (tracked && tracked.owner?.sessionId !== agentId) {
      return { status: "ALREADY_LOST", domainId, reason: "OWNER_MISMATCH" };
    }
    let raw: any;
    try {
      raw = await runtime.relinquishDomain(domainId, { reason: cleanLeaseText(reason, 120) || "REQUIREMENT_CLOSED", nowMs: clock() });
    } catch (error) {
      const mapped = mapLeaseError(error, domainId);
      if (mapped.code === "LEASE_AUTHORITY_UNAVAILABLE") return { status: "PENDING", domainId, code: mapped.code };
      throw mapped;
    }
    if (raw.status === "RELEASED") return { status: "RELEASED", domainId, alreadyReleased: Boolean(raw.alreadyReleased) };
    if (raw.status === "PENDING") return { status: "PENDING", domainId, code: String(raw.code ?? "UNKNOWN") };
    return { status: "ALREADY_LOST", domainId, reason: typeof raw.code === "string" ? raw.code : null };
  }

  async function releaseAllForSession(agentId: string, reason: string): Promise<LeaseReleaseOutcome[]> {
    if (!agent) return [];
    const domains: string[] = [];
    for (const [domainId, entry] of agent.leases as Map<string, any>) {
      if (!entry || entry.inactive || entry.lost) continue;
      if (entry.record?.owner?.sessionId === agentId && entry.record?.purpose === "NORMAL") domains.push(domainId);
    }
    const outcomes: LeaseReleaseOutcome[] = [];
    for (const domainId of domains.sort()) outcomes.push(await relinquish(domainId, agentId, reason));
    return outcomes;
  }

  return Object.freeze({
    status,
    ensureHeld,
    relinquish,
    releaseAllForSession,
    diagnostics(): Readonly<Record<string, unknown>> {
      const tracked: Array<{ domainId: string; sessionId: string; generation: number; open: boolean }> = [];
      if (agent) {
        for (const [domainId, entry] of agent.leases as Map<string, any>) {
          if (!entry || entry.inactive || entry.lost) continue;
          tracked.push({ domainId, sessionId: String(entry.record?.owner?.sessionId ?? ""), generation: Number(entry.record?.generation ?? 0), open: Boolean(agent.isWriteOpen(domainId)) });
        }
      }
      return {
        ...status(),
        tracked,
        pendingReleases: agent ? agent.getPendingReleases().length : 0,
        credentialMode: "DAEMON_ACCOUNT_DEFAULT",
      };
    },
    whenReady: deps.ready ?? (async () => {}),
    async dispose(): Promise<void> {
      try { agent?.close(); } catch { /* non-fatal */ }
    },
  });
}
