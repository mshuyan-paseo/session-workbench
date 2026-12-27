import { describe, expect, it } from "vitest";
import { decideAutoRecovery, type AutoRecoveryPolicy, type LeaseRecoverySnapshot } from "../../server/requirements/lease-auto-recovery";

const T0 = 1_800_000_000_000;
const OWNER = { hostId: "host-a", serverId: "srv-a", sessionId: "sess-a", branch: "feat/qa-panel" };
const policy: AutoRecoveryPolicy = { enabled: true, resumeGraceMs: 3_600_000, pauseGraceMs: 300_000 };
const completed: LeaseRecoverySnapshot = {
  repo: "session-workbench", domainId: "qa-panel", state: "P0_COMPLETED", generation: 3, pausedOwner: OWNER,
  hotfixMainSha: "a".repeat(40), completedAt: T0, p0ExpiresAt: T0 + 1000,
};
const paused: LeaseRecoverySnapshot = {
  repo: "session-workbench", domainId: "qa-panel", state: "PAUSED_FOR_P0", generation: 2, pausedOwner: OWNER,
  hotfixMainSha: null, p0ExpiresAt: T0 + 1000,
};

describe("V14 P1-09 D-8 R8-C 自动恢复纯决策（只接口/触发，不签票）", () => {
  it("T1 P0_COMPLETED 宽限边界：等号不动作，超过 1ms 自动产生绑定原预约的待签释放票", () => {
    expect(decideAutoRecovery(completed, T0 + policy.resumeGraceMs, policy)).toBeNull();
    const d = decideAutoRecovery(completed, T0 + policy.resumeGraceMs + 1, policy)!;
    expect(d.trigger).toBe("P0_COMPLETED_TIMEOUT");
    expect(d.ticket).toMatchObject({
      schema: "v14.p0-release-ticket/1", action: "ABANDON_PAUSED_OWNER", repo: "session-workbench", domainId: "qa-panel",
      pausedOwner: OWNER, targetState: "P0_COMPLETED", hotfixMainSha: "a".repeat(40), authorizedBy: "control:auto-recovery",
    });
    expect(d.ticket.ticketId).toContain("g3");
    expect((d.ticket as unknown as Record<string, unknown>).signature).toBeUndefined();
    expect(d.audit.decidedAt).toBe(T0 + policy.resumeGraceMs + 1);
    expect(d.ticket.expiresAt).toBeGreaterThan(d.audit.decidedAt);
  });
  it("T2 PAUSED_FOR_P0 票据过期宽限；有效期内或宽限等号绝不提前释放", () => {
    expect(decideAutoRecovery(paused, T0 + 1000, policy)).toBeNull();
    expect(decideAutoRecovery(paused, T0 + 1000 + policy.pauseGraceMs, policy)).toBeNull();
    const d = decideAutoRecovery(paused, T0 + 1000 + policy.pauseGraceMs + 1, policy)!;
    expect(d.trigger).toBe("P0_TICKET_EXPIRED");
    expect(d.ticket).toMatchObject({ targetState: "PAUSED_FOR_P0", hotfixMainSha: null, pausedOwner: OWNER, domainId: "qa-panel" });
    expect(d.ticket.ticketId).toContain("g2");
  });
  it("关闭/未启用/dryRun/缺绑定字段/fake SHA/暂停态自带 SHA 一律不自动动作", () => {
    const after = T0 + policy.resumeGraceMs + 1;
    expect(decideAutoRecovery(completed, after, { ...policy, enabled: false })).toBeNull();
    expect(decideAutoRecovery(completed, after, { ...policy, dryRun: true })).toBeNull();
    expect(decideAutoRecovery({ ...completed, pausedOwner: null }, after, policy)).toBeNull();
    expect(decideAutoRecovery({ ...completed, hotfixMainSha: "not-a-sha" }, after, policy)).toBeNull();
    expect(decideAutoRecovery({ ...completed, completedAt: null }, after, policy)).toBeNull();
    expect(decideAutoRecovery({ ...paused, hotfixMainSha: "b".repeat(40) }, T0 + 1000 + policy.pauseGraceMs + 1, policy)).toBeNull();
    expect(decideAutoRecovery({ ...completed, state: "ACQUIRED" }, after, policy)).toBeNull();
    expect(decideAutoRecovery({ ...completed, state: "RELEASED" }, after, policy)).toBeNull();
    expect(decideAutoRecovery({ ...completed, generation: 0 }, after, policy)).toBeNull();
    expect(decideAutoRecovery({ ...completed, domainId: "__merge__" }, after, policy)).toBeNull();
    expect(decideAutoRecovery(null, after, policy)).toBeNull();
    expect(decideAutoRecovery(completed, Number.NaN, policy)).toBeNull();
  });
  it("决定不含私钥/签名输出，标题/授权者可配置但不产生任何 I/O", () => {
    const d = decideAutoRecovery(completed, T0 + policy.resumeGraceMs + 1, { ...policy, authorizedBy: "control:p1-13" })!;
    expect(d.ticket.authorizedBy).toBe("control:p1-13");
    expect(JSON.stringify(d)).not.toMatch(/PRIVATE KEY|signature/);
  });
});
