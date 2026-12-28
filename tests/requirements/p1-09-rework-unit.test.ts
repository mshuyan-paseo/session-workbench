import { afterEach, describe, expect, it } from "vitest";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as leaseErrors from "../../server/requirements/lease-errors";
import { describeLeaseEnforcement, RequirementLeaseCoordinator } from "../../server/requirements/lease-coordinator";
import { normalizeEnrolledAreaKey, type LeaseBindingPolicy, type LeasePlan } from "../../server/requirements/lease-binding";

const here = dirname(fileURLToPath(import.meta.url));
const { mapLeaseError, OwnerUnresolvedError, RequirementLeaseToolError } = leaseErrors;
const repoRoot = join(here, "..", "..");
const vendorDir = join(repoRoot, "server", "v14-lease");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } } });

async function loadPolicyVariant(transform: (lf: string) => string): Promise<any> {
  const root = mkdtempSync(join(tmpdir(), "p1-09-rw-unit-"));
  roots.push(root);
  const copied = join(root, "v14-lease");
  cpSync(vendorDir, copied, { recursive: true });
  const jsonPath = join(copied, "protected", "domains.session-workbench.json");
  // Make the copied module source LF regardless of checkout so only the fixture JSON newline is under test.
  const policyPath = join(copied, "protected-policy.mjs");
  writeFileSync(policyPath, readFileSync(policyPath, "utf8").replace(/\r\n/g, "\n"), "utf8");
  const lf = readFileSync(jsonPath, "utf8").replace(/\r\n/g, "\n");
  writeFileSync(jsonPath, transform(lf), "utf8");
  return await import(pathToFileURL(policyPath).href);
}

describe("P1-09 返工#1 M4：受保护策略 CRLF 规范化/混合拒绝/.gitattributes/HOST_POLICY_INVALID", () => {
  it("M4-1 纯 CRLF 检出经可信规范化后策略仍有效；混合换行与篡改仍 PROTECTED_POLICY_INVALID", async () => {
    const crlf = await loadPolicyVariant(lf => lf.replace(/\n/g, "\r\n"));
    const policy = crlf.createProtectedPolicy();
    expect(policy.domainRegistry.domains["qa-panel"]).toBeTruthy();
    expect(Object.isFrozen(policy)).toBe(true);

    const mixed = await loadPolicyVariant(lf => lf.replace("\n", "\r\n"));
    let mixedCode = "NO_THROW";
    try { mixed.createProtectedPolicy(); } catch (error: any) { mixedCode = error?.code ?? "UNKNOWN"; }
    expect(mixedCode).toBe("PROTECTED_POLICY_INVALID");

    const tampered = await loadPolicyVariant(lf => lf.replace("qa-panel", "qa-hacked"));
    let tamperedCode = "NO_THROW";
    try { tampered.createProtectedPolicy(); } catch (error: any) { tamperedCode = error?.code ?? "UNKNOWN"; }
    expect(tamperedCode).toBe("PROTECTED_POLICY_INVALID");
  });

  it("M4-2 仓内 .gitattributes 覆盖 server/v14-lease/** 与 protected/*.json 为 LF", () => {
    const attrs = join(repoRoot, ".gitattributes");
    expect(existsSync(attrs)).toBe(true);
    const text = readFileSync(attrs, "utf8").replace(/\r\n/g, "\n");
    const lines = text.split("\n").map(line => line.trim()).filter(Boolean);
    expect(lines.some(line => /^server\/v14-lease\/\*\*/.test(line) && /text\s+eol=lf/.test(line))).toBe(true);
    expect(lines.some(line => /(?:^|\/|\*\*\/)protected\/\*\.json/.test(line) && /text\s+eol=lf/.test(line))).toBe(true);
  });

  it("M4-3 HOST_POLICY_INVALID 在只读视图明确区别于未配置/未受保护", () => {
    expect(describeLeaseEnforcement({ enforcement: "HOST_POLICY_INVALID", protectedDomains: [], enforcedDomains: [], reason: "HOST_POLICY_INVALID" })).toEqual({ state: "invalid", reason: "HOST_POLICY_INVALID", protectedDomains: [] });
    expect(describeLeaseEnforcement({ enforcement: "UNENROLLED", protectedDomains: [], enforcedDomains: [], reason: "CONFIG_MISSING" })).toEqual({ state: "unprotected", reason: "CONFIG_MISSING", protectedDomains: [] });
  });
});

describe("P1-09 返工#1 M5/M6/M7：错误投影封闭、OWNER_UNRESOLVED、DEGRADED 只读视图", () => {
  it("M5-1 toPayload 逐字段白名单重建：code/retryable 不可覆盖、未知键丢弃、guidance/message ≤300", () => {
    const long = "长".repeat(700);
    const hugeHolder = { hostId: "h".repeat(400), serverId: "s".repeat(400), sessionId: "a".repeat(400), branch: "b".repeat(500), domainId: "d".repeat(100), state: "ACQUIRED", purpose: "NORMAL", generation: 3, expiresAt: 1_800_000_000_000 };
    const err = new RequirementLeaseToolError("LEASE_HELD_BY_ACTIVE_WRITER", false, long, {
      code: "EVIL_OVERRIDE", retryable: true, fencingToken: "v14f.0000000000000001." + "a".repeat(32), extraLeak: "secret",
      guidance: long, holder: hugeHolder, expiresAt: 1_800_000_000_000,
    } as any);
    const payload = err.toPayload();
    expect(payload.leaseError.code).toBe("LEASE_HELD_BY_ACTIVE_WRITER");
    expect(payload.leaseError.retryable).toBe(false);
    expect(payload.error.length).toBeLessThanOrEqual(300);
    expect(payload.leaseError.guidance!.length).toBeLessThanOrEqual(300);
    expect(Object.keys(payload.leaseError).sort()).toEqual(["code", "expiresAt", "guidance", "holder", "retryable"]);
    expect(JSON.stringify(payload)).not.toContain("fencingToken");
    expect(JSON.stringify(payload)).not.toContain("extraLeak");
    expect(JSON.stringify(payload)).not.toContain("EVIL_OVERRIDE");
    const holder = payload.leaseError.holder!;
    expect(holder.hostId!.length).toBeLessThanOrEqual(128);
    expect(holder.serverId!.length).toBeLessThanOrEqual(128);
    expect(holder.sessionId!.length).toBeLessThanOrEqual(128);
    expect(holder.branch!.length).toBeLessThanOrEqual(200);
    expect(holder.domainId!.length).toBeLessThanOrEqual(64);
    expect((payload.leaseError as any).fencingToken).toBeUndefined();
    expect((payload.leaseError as any).extraLeak).toBeUndefined();
    // 运行时篡改实例属性不能改变规范输出。
    try { (err as any).code = "EVIL2"; } catch { /* getter-only in strict mode */ }
    try { (err as any).retryable = true; } catch { /* getter-only */ }
    expect(err.toPayload().leaseError.code).toBe("LEASE_HELD_BY_ACTIVE_WRITER");
    expect(err.toPayload().leaseError.retryable).toBe(false);
  });

  it("M5-2 未知/恶意上游 code 默认分支只输出固定占位，不回显上游 code/token", () => {
    const malformed = "EVIL_" + "v14f.0000000000000001." + "b".repeat(32) + "_C:\\secret\\path";
    const payload = mapLeaseError({ code: malformed, details: { message: "raw " + malformed, fencingToken: malformed, random: 1 } } as any, "qa-panel").toPayload();
    expect(payload.leaseError.code).toBe("LEASE_INTERNAL_ERROR");
    expect(payload.error).toContain("LEASE_INTERNAL_ERROR");
    expect(payload.error).not.toContain("EVIL_");
    expect(JSON.stringify(payload)).not.toContain("v14f.");
    expect(JSON.stringify(payload)).not.toContain("secret");
    expect(Object.keys(payload.leaseError).sort()).toEqual(["code", "domainId", "retryable"]);
    expect(payload.leaseError.retryable).toBe(true);
  });

  it("M6 宿主 serverId/session/cwd/分支解析失败映射 LEASE_OWNER_UNRESOLVED + reason 枚举 + 不可重试", () => {
    const cases: Array<[unknown, string]> = [
      [new OwnerUnresolvedError("HOST_IDENTITY_UNAVAILABLE"), "HOST_IDENTITY_UNAVAILABLE"],
      [new OwnerUnresolvedError("SESSION_UNKNOWN"), "SESSION_UNKNOWN"],
      [new OwnerUnresolvedError("BRANCH_UNRESOLVED"), "BRANCH_UNRESOLVED"],
    ];
    for (const [error, reason] of cases) {
      const payload = mapLeaseError(error, "qa-panel").toPayload();
      expect(payload.leaseError).toMatchObject({ code: "LEASE_OWNER_UNRESOLVED", retryable: false, domainId: "qa-panel", reason });
      expect(Object.keys(payload.leaseError).sort()).toEqual(["code", "domainId", "reason", "retryable"]);
      expect(payload.error).toContain("LEASE_OWNER_UNRESOLVED");
    }
    const direct = new OwnerUnresolvedError("NOT_A_REASON" as any);
    expect(direct.reason).toBe("SESSION_UNKNOWN");
  });

  it("M6-R2 仅 resolveOwner 的 catch 包装身份解析失败；普通无 code Error/TypeError 保持 LEASE_INTERNAL_ERROR(retryable:true)", () => {
    // 边界建议2：对外通用投影不能把所有普通 Error 都误标为不可重试的身份故障。
    for (const internal of [
      new Error("serverId unavailable"), new Error("session unknown"), new TypeError("cannot read properties of undefined"),
      new RangeError("internal bound"), new Error("unexpected internal failure"),
    ]) {
      const payload = mapLeaseError(internal, "qa-panel").toPayload();
      expect(payload.leaseError.code, internal.stack).toBe("LEASE_INTERNAL_ERROR");
      expect(payload.leaseError.retryable).toBe(true);
      expect(Object.keys(payload.leaseError).sort()).toEqual(["code", "domainId", "retryable"]);
      expect(payload.error).toContain("LEASE_INTERNAL_ERROR");
      expect(payload.error).not.toContain("serverId");
      expect(payload.error).not.toContain("TypeError");
    }
    // 只有身份解析 catch 专用包装才把其捕获的解析失败映射为 owner unresolved（显式 reason 优先，普通消息才分类）。
    const wrap = (leaseErrors as any).mapOwnerResolutionError as ((error: unknown, domainId?: string) => InstanceType<typeof RequirementLeaseToolError>) | undefined;
    expect(typeof wrap).toBe("function");
    const cases: Array<[unknown, string]> = [
      [new Error("serverId unavailable"), "HOST_IDENTITY_UNAVAILABLE"],
      [new Error("session unknown"), "SESSION_UNKNOWN"],
      [new Error("cwd unavailable"), "BRANCH_UNRESOLVED"],
      [new Error("branch unresolved"), "BRANCH_UNRESOLVED"],
      [new TypeError("agent.refresh unavailable"), "SESSION_UNKNOWN"],
      [new OwnerUnresolvedError("BRANCH_UNRESOLVED"), "BRANCH_UNRESOLVED"],
    ];
    for (const [error, reason] of cases) {
      const payload = wrap!(error, "qa-panel").toPayload();
      expect(payload.leaseError).toMatchObject({ code: "LEASE_OWNER_UNRESOLVED", retryable: false, domainId: "qa-panel", reason });
      expect(Object.keys(payload.leaseError).sort()).toEqual(["code", "domainId", "reason", "retryable"]);
    }
    // 已被下层规范化的显式租约错误经 owner catch 不降级/不改写。
    const explicit = new RequirementLeaseToolError("LEASE_AUTHORITY_UNAVAILABLE", true, "LEASE_AUTHORITY_UNAVAILABLE：fix", { domainId: "qa-panel" });
    expect(wrap!(explicit, "qa-panel")).toBe(explicit);
  });

  it("M1-9 规范化前后剥离 Default_Ignorable/Cf/Mn/Me/Cc 并 NFKC；不误伤中英文合法字符，仅用于比较", () => {
    const clean: Array<[string, string]> = [
      ["session-workbench", "session-workbench"],
      ["  SESSION-WorkBench  ", "session-workbench"],
      ["ｓｅｓｓｉｏｎ－ｗｏｒｋｂｅｎｃｈ", "session-workbench"],
      ["问答面板", "问答面板"], ["QA 面板", "qa 面板"], ["docs-only", "docs-only"], ["文档区", "文档区"],
      ["café", "café"], ["naïve", "naïve"], ["版本 v2.0", "版本 v2.0"],
    ];
    for (const [input, expected] of clean) expect(normalizeEnrolledAreaKey(input), JSON.stringify(input)).toBe(expected);
    for (const marker of ["\uFE0F", "\uFE00", "\u{E0100}", "\u034F", "\u180B", "\u180C", "\u180D", "\u3164", "\u115F", "\u1160", "\u{E0001}", "\u{E0041}", "\u202E", "\u2066", "\u2069", "\u061C", "\u200B", "\u2060", "\uFEFF", "\u00AD"]) {
      expect(normalizeEnrolledAreaKey(`session-workbench${marker}`), JSON.stringify(marker)).toBe("session-workbench");
      expect(normalizeEnrolledAreaKey(`问答面板${marker}`)).toBe("问答面板");
      expect(normalizeEnrolledAreaKey(`session-workbench\uFE0F${marker}\u034F`)).toBe("session-workbench");
    }
    // 存储原值不受规范化影响（纯函数只返回比较键）。
    const stored = "session-workbench\uFE0F";
    expect(normalizeEnrolledAreaKey(stored)).toBe("session-workbench");
    expect(stored).toBe("session-workbench\uFE0F");
  });

  it("M7 DEGRADED 只读视图只暴露脱敏错误码和计数，不冒充 protected/ENFORCED", () => {
    const view = describeLeaseEnforcement({ enforcement: "DEGRADED", reason: "AUTHORITY_UNREACHABLE", failureCount: 3, protectedDomains: [], enforcedDomains: ["qa-panel"] });
    expect(view).toEqual({ state: "degraded", reason: "AUTHORITY_UNREACHABLE", protectedDomains: [], failureCount: 3 });
    const healthy = describeLeaseEnforcement({ enforcement: "ENFORCED", reason: "OK", failureCount: 0, protectedDomains: ["qa-panel"], enforcedDomains: ["qa-panel"] });
    expect(healthy).toEqual({ state: "protected", reason: "ENFORCED", protectedDomains: ["qa-panel"] });
  });
});

function syntheticPolicy(): LeaseBindingPolicy {
  return {
    repo: "session-workbench", registeredDomains: new Set(["qa-panel", "docs", "other"]), enforcedDomains: new Set(["qa-panel", "docs", "other"]),
    enrolledAreaKeys: new Set(["session-workbench"]), domainOptions: [{ domain: "qa-panel", description: "问答面板" }],
  };
}

describe("P1-09 返工#1 M9：协调器多域部分获取补偿顺序与 PENDING", () => {
  it("M9-comp 多域部分获取：按获取顺序的逆序补偿已新取域、保留预占有域，不写本地", async () => {
    const calls: string[] = [];
    const port: any = {
      status: () => ({ enforcement: "ENFORCED", protectedDomains: ["qa-panel", "docs", "other"], enforcedDomains: ["qa-panel", "docs", "other"], failureCount: 0 }),
      whenReady: async () => {},
      ensureHeld: async (domainId: string) => {
        calls.push(`ensure:${domainId}`);
        if (domainId === "qa-panel") return { domainId, state: "ACQUIRED", generation: 1, ownerSessionId: "agent-a", expiresAt: 1, reused: true };
        if (domainId === "docs") return { domainId, state: "ACQUIRED", generation: 2, ownerSessionId: "agent-a", expiresAt: 1, reused: false };
        if (domainId === "other") return { domainId, state: "ACQUIRED", generation: 3, ownerSessionId: "agent-a", expiresAt: 1, reused: false };
        throw new Error("unexpected domain");
      },
      relinquish: async (domainId: string, _agentId: string, reason: string) => { calls.push(`relinquish:${domainId}:${reason}`); return { status: "RELEASED", domainId, alreadyReleased: false }; },
      releaseAllForSession: async () => [], diagnostics: () => ({}), dispose: async () => {},
    };
    const plan: LeasePlan = { agentId: "agent-a", acquire: ["docs", "other", "qa-panel"], releaseAfter: [] };
    // qa-panel 已持有但顺序放在后面只为验证：遇 qa-panel 模拟 LEASE_HELD_BY_ACTIVE_WRITER 时，docs/other 必须逆序补偿。
    port.ensureHeld = async (domainId: string) => {
      calls.push(`ensure:${domainId}`);
      if (domainId === "docs") return { domainId, state: "ACQUIRED", generation: 2, ownerSessionId: "agent-a", expiresAt: 1, reused: false };
      if (domainId === "other") return { domainId, state: "ACQUIRED", generation: 3, ownerSessionId: "agent-a", expiresAt: 1, reused: false };
      throw new RequirementLeaseToolError("LEASE_HELD_BY_ACTIVE_WRITER", false, "held", { domainId, holder: { sessionId: "agent-b" } });
    };
    let wrote = false;
    const coordinator = new RequirementLeaseCoordinator(port, syntheticPolicy());
    let caught: any;
    try {
      await coordinator.runWithLease("agent-a", { ...plan, acquire: ["docs", "other", "qa-panel"] }, async () => { wrote = true; });
    } catch (error) { caught = error; }
    expect(wrote).toBe(false);
    expect(caught?.toPayload().leaseError).toMatchObject({ code: "LEASE_HELD_BY_ACTIVE_WRITER", domainId: "qa-panel", compensation: "RELEASED" });
    expect(calls).toEqual([
      "ensure:docs", "ensure:other", "ensure:qa-panel",
      "relinquish:other:LEASE_BATCH_COMPENSATION", "relinquish:docs:LEASE_BATCH_COMPENSATION",
    ]);
  });

  it("M9-pending 补偿遇 PENDING：错误回报 PENDING、不写本地、补偿仍逆序尝试全部新取域", async () => {
    const calls: string[] = [];
    const port: any = {
      status: () => ({ enforcement: "ENFORCED", protectedDomains: ["docs", "other"], enforcedDomains: ["docs", "other"] }),
      whenReady: async () => {},
      ensureHeld: async (domainId: string) => {
        calls.push(`ensure:${domainId}`);
        if (domainId === "docs") return { domainId, state: "ACQUIRED", generation: 1, ownerSessionId: "agent-a", expiresAt: 1, reused: false };
        if (domainId === "other") return { domainId, state: "ACQUIRED", generation: 2, ownerSessionId: "agent-a", expiresAt: 1, reused: false };
        throw new RequirementLeaseToolError("LEASE_HELD_BY_ACTIVE_WRITER", false, "held", { domainId, holder: { sessionId: "agent-b" } });
      },
      relinquish: async (domainId: string, _agentId: string, reason: string) => {
        calls.push(`relinquish:${domainId}:${reason}`);
        return domainId === "docs" ? { status: "PENDING", domainId, code: "AUTHORITY_UNREACHABLE" } : { status: "RELEASED", domainId, alreadyReleased: false };
      },
      releaseAllForSession: async () => [], diagnostics: () => ({}), dispose: async () => {},
    };
    let wrote = false;
    const coordinator = new RequirementLeaseCoordinator(port, syntheticPolicy());
    let caught: any;
    try {
      await coordinator.runWithLease("agent-a", { agentId: "agent-a", acquire: ["docs", "other", "qa-panel"], releaseAfter: [] }, async () => { wrote = true; });
    } catch (error) { caught = error; }
    expect(wrote).toBe(false);
    expect(caught?.toPayload().leaseError).toMatchObject({ code: "LEASE_HELD_BY_ACTIVE_WRITER", compensation: "PENDING" });
    expect(calls.filter(call => call.startsWith("relinquish:"))).toEqual([
      "relinquish:other:LEASE_BATCH_COMPENSATION", "relinquish:docs:LEASE_BATCH_COMPENSATION",
    ]);
  });

  it("M8-回执 ALREADY_LOST 保留原语义并带 warning，绝不报成 RELEASED", async () => {
    const port: any = {
      status: () => ({ enforcement: "ENFORCED", protectedDomains: ["qa-panel"], enforcedDomains: ["qa-panel"] }),
      whenReady: async () => {}, ensureHeld: async () => { throw new Error("not called"); },
      relinquish: async (domainId: string) => ({ status: "ALREADY_LOST", domainId, reason: "NOT_TRACKED" }),
      releaseAllForSession: async () => [], diagnostics: () => ({}), dispose: async () => {},
    };
    let wrote = false;
    const coordinator = new RequirementLeaseCoordinator(port, syntheticPolicy());
    const result = await coordinator.runWithLease("agent-a", { agentId: "agent-a", acquire: [], releaseAfter: ["qa-panel"] }, async () => { wrote = true; });
    expect(wrote).toBe(true);
    expect(result.leaseActions).toEqual([{ domainId: "qa-panel", action: "ALREADY_LOST" }]);
    expect(result.leaseWarnings).toEqual([{ domainId: "qa-panel", status: "ALREADY_LOST" }]);
  });
});
