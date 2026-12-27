/**
 * V14 P1-09 / D-8：R8-C 自动恢复只交「接口 + 触发条件 + 纯决策函数」，不落地控制程序、不持有私钥。
 * 实际签发与控制面调用归 P1-10/P1-13：控制端程序用固定受保护策略验签的权威执行 abandonPausedOwner。
 * 本模块零 I/O、零 crypto、零 node 内置依赖，可被控制面复用为纯策略。
 */
export interface LeaseRecoverySnapshot {
  repo: string;
  domainId: string;
  state: "PAUSED_FOR_P0" | "P0_COMPLETED" | string;
  generation: number;
  pausedOwner: { hostId: string; serverId: string; sessionId: string; branch: string } | null;
  /** P0_COMPLETED 时为 40 位小写 hotfix SHA；PAUSED_FOR_P0 时权威记录没有或为 null。 */
  hotfixMainSha: string | null;
  completedAt?: number | null;
  p0ExpiresAt?: number | null;
}

export interface AutoRecoveryPolicy {
  enabled: boolean;
  /** T1: P0 已完成但原持有者超过该宽限期未恢复。 */
  resumeGraceMs: number;
  /** T2: P0 票据已过期且热修者未完成，超过该宽限期自动释放预约。 */
  pauseGraceMs: number;
  /** 审计授权标识；真正授权来自控制端私钥签名。 */
  authorizedBy?: string;
  dryRun?: boolean;
}

export interface AutoRecoveryReleaseTicket {
  schema: "v14.p0-release-ticket/1";
  action: "ABANDON_PAUSED_OWNER";
  ticketId: string;
  repo: string;
  domainId: string;
  pausedOwner: { hostId: string; serverId: string; sessionId: string; branch: string };
  targetState: "P0_COMPLETED" | "PAUSED_FOR_P0";
  hotfixMainSha: string | null;
  reason: string;
  authorizedBy: string;
  expiresAt: number;
}

export interface AutoRecoveryDecision {
  domainId: string;
  trigger: "P0_COMPLETED_TIMEOUT" | "P0_TICKET_EXPIRED";
  ticket: AutoRecoveryReleaseTicket;
  audit: { authorizedBy: string; ticketId: string; reason: string; decidedAt: number; graceMs: number; dryRun: boolean };
}

const SHA40 = /^[0-9a-f]{40}$/;
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function validOwner(owner: LeaseRecoverySnapshot["pausedOwner"]): owner is NonNullable<LeaseRecoverySnapshot["pausedOwner"]> {
  return Boolean(owner) && ["hostId", "serverId", "sessionId", "branch"].every(key => {
    const value = (owner as unknown as Record<string, unknown>)[key];
    return typeof value === "string" && value.trim().length > 0 && !CONTROL_RE.test(value);
  });
}

/**
 * 纯决策：只在票据有效期/完成宽限之后自动产生待签票据载荷；永不撤销仍有效的 P0 票据，
 * 永不伪造恢复证据、永不删 ref。输入非法或策略关闭一律返回 null（fail-closed 不自动动作）。
 */
export function decideAutoRecovery(snapshot: LeaseRecoverySnapshot | null | undefined, nowMs: number, policy: AutoRecoveryPolicy): AutoRecoveryDecision | null {
  if (!policy.enabled || policy.dryRun === true) return null;
  if (!snapshot || typeof snapshot !== "object") return null;
  if (!Number.isFinite(nowMs) || nowMs <= 0) return null;
  if (typeof snapshot.repo !== "string" || !snapshot.repo.trim() || typeof snapshot.domainId !== "string" || !ID_RE.test(snapshot.domainId)) return null;
  if (!Number.isSafeInteger(snapshot.generation) || snapshot.generation < 1) return null;
  if (!validOwner(snapshot.pausedOwner)) return null;
  const grace = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  const authorizedBy = policy.authorizedBy?.trim() || "control:auto-recovery";
  const owner = { ...snapshot.pausedOwner };

  if (snapshot.state === "P0_COMPLETED") {
    if (!grace(policy.resumeGraceMs) || !grace(snapshot.completedAt)) return null;
    if (typeof snapshot.hotfixMainSha !== "string" || !SHA40.test(snapshot.hotfixMainSha)) return null;
    if (!(nowMs > snapshot.completedAt + policy.resumeGraceMs)) return null;
    const trigger = "P0_COMPLETED_TIMEOUT" as const;
    const reason = `AUTO_RECOVERY_P0_COMPLETED_TIMEOUT: paused owner did not resume within ${policy.resumeGraceMs}ms after P0 completed`;
    const ticketId = `AUTO-REL-${snapshot.domainId}-g${snapshot.generation}-${trigger}`;
    return {
      domainId: snapshot.domainId, trigger,
      ticket: {
        schema: "v14.p0-release-ticket/1", action: "ABANDON_PAUSED_OWNER", ticketId, repo: snapshot.repo, domainId: snapshot.domainId,
        pausedOwner: owner, targetState: "P0_COMPLETED", hotfixMainSha: snapshot.hotfixMainSha, reason, authorizedBy, expiresAt: nowMs + Math.max(60_000, policy.resumeGraceMs),
      },
      audit: { authorizedBy, ticketId, reason, decidedAt: nowMs, graceMs: policy.resumeGraceMs, dryRun: false },
    };
  }
  if (snapshot.state === "PAUSED_FOR_P0") {
    if (!grace(policy.pauseGraceMs) || !grace(snapshot.p0ExpiresAt)) return null;
    // 暂停态释放票据必须绑定 hotfixMainSha:null；若记录已带候选 SHA 说明不是纯暂停态，拒绝代签。
    if (snapshot.hotfixMainSha !== null && snapshot.hotfixMainSha !== undefined) return null;
    if (!(nowMs > snapshot.p0ExpiresAt + policy.pauseGraceMs)) return null;
    const trigger = "P0_TICKET_EXPIRED" as const;
    const reason = `AUTO_RECOVERY_P0_TICKET_EXPIRED: hotfix did not complete within the P0 ticket and ${policy.pauseGraceMs}ms grace`;
    const ticketId = `AUTO-REL-${snapshot.domainId}-g${snapshot.generation}-${trigger}`;
    return {
      domainId: snapshot.domainId, trigger,
      ticket: {
        schema: "v14.p0-release-ticket/1", action: "ABANDON_PAUSED_OWNER", ticketId, repo: snapshot.repo, domainId: snapshot.domainId,
        pausedOwner: owner, targetState: "PAUSED_FOR_P0", hotfixMainSha: null, reason, authorizedBy, expiresAt: nowMs + Math.max(60_000, policy.pauseGraceMs),
      },
      audit: { authorizedBy, ticketId, reason, decidedAt: nowMs, graceMs: policy.pauseGraceMs, dryRun: false },
    };
  }
  return null;
}
