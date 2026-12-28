/**
 * V14 P1-09 事务协调器：只排「本地校验通过后取租约 -> 唯一一次本地落盘 -> 补偿/释放」，
 * 复用窄端口与纯规划器，不实现第二套租约状态机，不持有 token。
 */
import type { RequirementItem } from "../../shared/contracts.ts";
import {
  openEnforcedDomains, planReleaseAfterClose, planUpsertLease, type LeaseBindingPolicy, type LeasePlan, type UpsertLeasePlanningInput,
} from "./lease-binding.ts";
import {
  isRequirementLeaseToolError, RequirementLeaseToolError, type LeaseOwnerView,
} from "./lease-errors.ts";
import { mapLeaseError } from "./lease-errors.ts";
import type { LeaseReleaseOutcome, LeaseRuntimeStatus, RequirementLeaseCoordinatorPort } from "./lease-port.ts";
import type { UpsertEntry } from "./service.ts";

export interface LeaseActionView {
  domainId: string;
  action: "HELD" | "REUSED" | "RELEASED" | "PENDING_RELEASE" | "ALREADY_LOST";
  generation?: number;
  expiresAt?: number | null;
}

export interface LeaseWarningView { domainId: string; status: "PENDING_RELEASE" | "ALREADY_LOST"; }

export interface LeaseExecutionResult {
  leaseActions: LeaseActionView[];
  leaseWarnings: LeaseWarningView[];
}

export class RequirementLeaseCoordinator {
  private readonly port: RequirementLeaseCoordinatorPort;
  readonly policy: LeaseBindingPolicy;

  // Explicit fields (not a TS parameter property) so node --experimental-strip-types can load this
  // module from existing metadata-tx/unified-server unit tests that import the service graph.
  constructor(port: RequirementLeaseCoordinatorPort, policy: LeaseBindingPolicy) {
    this.port = port;
    this.policy = policy;
  }

  status(): LeaseRuntimeStatus {
    return this.port.status();
  }

  protectedDomains(): readonly string[] {
    return this.port.status().protectedDomains;
  }

  planUpsert(input: UpsertLeasePlanningInput): LeasePlan {
    return planUpsertLease(this.policy, input);
  }

  planReleaseAfterClose(agentId: string, beforeItems: readonly RequirementItem[], afterItems: readonly RequirementItem[], status?: "done" | "cancelled"): LeasePlan {
    return planReleaseAfterClose(this.policy, { agentId, beforeItems, afterItems, ...(status ? { source: "PANEL" as const, status } : {}) });
  }

  archiveDomains(items: readonly RequirementItem[]): string[] {
    return openEnforcedDomains(this.policy, items);
  }

  private async compensate(agentId: string, domains: readonly string[], reason: string): Promise<"RELEASED" | "PENDING" | "NOT_NEEDED"> {
    if (domains.length === 0) return "NOT_NEEDED";
    let pending = false;
    for (const domainId of [...domains].reverse()) {
      try {
        const outcome = await this.port.relinquish(domainId, agentId, reason);
        if (outcome.status === "PENDING") pending = true;
      } catch {
        pending = true;
      }
    }
    return pending ? "PENDING" : "RELEASED";
  }

  private toLeaseActionView(outcome: LeaseReleaseOutcome): LeaseActionView {
    if (outcome.status === "RELEASED") return { domainId: outcome.domainId, action: "RELEASED" };
    if (outcome.status === "PENDING") return { domainId: outcome.domainId, action: "PENDING_RELEASE" };
    // M8：ALREADY_LOST 不冒充 RELEASED。
    return { domainId: outcome.domainId, action: "ALREADY_LOST" };
  }

  /**
   * acquire 中未持有的域先全部取得（已有本会话租约经写前复核复用），再执行唯一本地写入；
   * 写入失败补偿本次新取域；写入成功后释放 releaseAfter。任何失败都绝不谎报成功。
   */
  async runWithLease(agentId: string, plan: LeasePlan, write: () => Promise<void>): Promise<LeaseExecutionResult> {
    const actions: LeaseActionView[] = [];
    const warnings: LeaseWarningView[] = [];
    const newly: string[] = [];
    if (plan.acquire.length > 0 || plan.releaseAfter.length > 0) {
      try {
        await this.port.whenReady?.();
      } catch (error) {
        if (plan.acquire.length > 0) throw mapLeaseError(error, plan.acquire[0]);
      }
    }
    for (const domainId of plan.acquire) {
      try {
        const view = await this.port.ensureHeld(domainId, agentId);
        if (!view.reused) newly.push(domainId);
        actions.push({ domainId, action: view.reused ? "REUSED" : "HELD", generation: view.generation, expiresAt: view.expiresAt });
      } catch (error) {
        const mapped = mapLeaseError(error, domainId);
        const compensation = await this.compensate(agentId, newly, "LEASE_BATCH_COMPENSATION");
        if (compensation !== "NOT_NEEDED") {
          throw new RequirementLeaseToolError(mapped.code, mapped.retryable, mapped.publicMessage, { ...mapped.fields, domainId: mapped.fields.domainId ?? domainId, compensation });
        }
        throw mapped;
      }
    }
    try {
      await write();
    } catch (error) {
      // No lease was newly acquired in this call (old-behavior path or write reusing an already-held lease):
      // preserve the original, already-sanitized storage error contract exactly.
      if (newly.length === 0) throw error;
      const compensation = await this.compensate(agentId, newly, "LOCAL_LEDGER_WRITE_FAILED");
      void error;
      throw new RequirementLeaseToolError(
        "LEASE_WRITE_FAILED", true,
        `LEASE_WRITE_FAILED：租约已取得但本地需求账本写入失败，已补偿释放本次新取得租约（${compensation}）；本次未写入需求，可修复后重试。`,
        { domainId: newly[0], compensation },
      );
    }
    for (const domainId of plan.releaseAfter) {
      try {
        const outcome = await this.port.relinquish(domainId, agentId, plan.releaseReasons?.[domainId] ?? "REQUIREMENT_CLOSED");
        const view = this.toLeaseActionView(outcome);
        actions.push(view);
        if (outcome.status === "PENDING") warnings.push({ domainId, status: "PENDING_RELEASE" });
        else if (outcome.status === "ALREADY_LOST") warnings.push({ domainId, status: "ALREADY_LOST" });
      } catch {
        warnings.push({ domainId, status: "PENDING_RELEASE" });
        actions.push({ domainId, action: "PENDING_RELEASE" });
      }
    }
    return { leaseActions: actions, leaseWarnings: warnings };
  }

  /** 归档：先完成本地归档标记写入，再释放该会话全部域；释放失败只入待释放队列，不破坏归档。 */
  async archiveSession(agentId: string, write: () => Promise<void>, knownDomains: readonly string[] = []): Promise<LeaseExecutionResult> {
    await write();
    const actions: LeaseActionView[] = [];
    const warnings: LeaseWarningView[] = [];
    try {
      await this.port.whenReady?.();
      const outcomes = await this.port.releaseAllForSession(agentId, "SESSION_ARCHIVED", knownDomains);
      for (const outcome of outcomes) {
        actions.push(this.toLeaseActionView(outcome));
        if (outcome.status === "PENDING") warnings.push({ domainId: outcome.domainId, status: "PENDING_RELEASE" });
        else if (outcome.status === "ALREADY_LOST") warnings.push({ domainId: outcome.domainId, status: "ALREADY_LOST" });
      }
    } catch {
      // 归档已经成功；释放异常由端口 pending/TTL 兜底，这里只返回非秘密告警。
    }
    return { leaseActions: actions, leaseWarnings: warnings };
  }
}

/** 给 requirement_list/诊断的只读非秘密投影；未受保护时如实说明。 */
export function describeLeaseEnforcement(status: LeaseRuntimeStatus): { state: "protected" | "degraded" | "invalid" | "unprotected"; reason: string; protectedDomains: readonly string[]; failureCount?: number } {
  if (status.enforcement === "ENFORCED" && status.protectedDomains.length > 0) {
    return { state: "protected", reason: "ENFORCED", protectedDomains: [...status.protectedDomains] };
  }
  if (status.enforcement === "DEGRADED") {
    // M7：只暴露脱敏错误码与失败计数，不冒充 protected/ENFORCED。
    return { state: "degraded", reason: status.reason ?? "DEGRADED", protectedDomains: [], failureCount: status.failureCount ?? 1 };
  }
  if (status.enforcement === "HOST_POLICY_INVALID") {
    return { state: "invalid", reason: "HOST_POLICY_INVALID", protectedDomains: [] };
  }
  return { state: "unprotected", reason: status.reason ?? status.enforcement, protectedDomains: [] };
}

export function ownerViewForError(owner: { hostId?: string; serverId?: string; sessionId?: string; branch?: string }): LeaseOwnerView {
  return { ...owner };
}

export { isRequirementLeaseToolError };
