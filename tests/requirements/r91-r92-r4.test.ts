import { describe, expect, it } from "vitest";
import * as requirementWake from "../../shared/requirement-wake";

/**
 * 派单 240-B-r4（v1 旧指纹迁移同类收口）：
 * 统一 v1 匹配辅助同时用于 remindedFingerprint / abandonedFingerprint / pending.fingerprint。
 * 旧基线 7508ec3 上只覆盖 reminded；abandoned-only 会被复活提醒、pending 不命中 already_pending。
 * 引擎真实 startupScan 旧字节回归在 tests/goal/requirement-wake-engine.test.ts 的 r4 用例。
 */

const OLD_V1_FINGERPRINT = "980148b9fb7e728e";
const CHILD_ID = "22222222-2222-4222-8222-222222222222";

function item(id: string, over: Record<string, unknown> = {}): any {
  return { id, title: `需求 ${id}`, status: "pending", effectiveBlockedBy: [], revision: 1, ...over };
}

function facts(over: Record<string, unknown> = {}): any {
  return {
    goal: { visible: true, paused: false, stopped: false, lastTurnOutcome: "completed" },
    main: { settled: true },
    turn: { endedNormally: true, handledRequirementIds: [], turnId: "T1" },
    user: { justMessaged: false },
    requirements: [item("R83", { title: "需求守卫", status: "in_progress", revision: 2 })],
    children: [{ hostId: "self", agentId: CHILD_ID, status: "idle", labels: { requirement: "R83" } }],
    observation: { directoryOk: true, localComplete: true, remotes: [] },
    previous: { remindedFingerprint: null },
    quietGuard: { since: 0, now: 300_000, idleThresholdMs: 300_000 },
    ...over,
  };
}

describe("r4 v1 旧指纹统一匹配：abandonedFingerprint 与 pending.fingerprint 同类收口", () => {
  it("统一匹配辅助函数导出：仅当持久旧值非空、当前 v2/v1 均存在、旧值===当前空着项 v1 且不同于 v2 时命中", () => {
    const matches = (requirementWake as any).matchesLegacyWakeFingerprintV1;
    expect(typeof matches).toBe("function");
    const current = requirementWake.judgeRequirementWake(facts());
    expect(current.action).toBe("remind");
    const v2 = current.fingerprint!;
    expect(v2).not.toBe(OLD_V1_FINGERPRINT);
    expect(matches(OLD_V1_FINGERPRINT, v2, OLD_V1_FINGERPRINT)).toBe(true);
    expect(matches(v2, v2, OLD_V1_FINGERPRINT)).toBe(false);
    expect(matches("ffffffffffffffff", v2, OLD_V1_FINGERPRINT)).toBe(false);
    expect(matches(null, v2, OLD_V1_FINGERPRINT)).toBe(false);
    expect(matches(OLD_V1_FINGERPRINT, null, null)).toBe(false);
  });

  it("旧文档仅 abandonedFingerprint=真实旧字节：命中当前空着项 v1 → silent abandoned_same_facts、输出 v2 迁移指示、不复活提醒", () => {
    const current = requirementWake.judgeRequirementWake(facts());
    const v2 = current.fingerprint!;
    const abandonedAt = 1769216000000;
    const result = requirementWake.judgeRequirementWake(facts({
      previous: { remindedFingerprint: null, abandonedFingerprint: OLD_V1_FINGERPRINT, abandonedAt },
    }));
    expect(result.action).toBe("silent");
    expect(result.reason).toBe("abandoned_same_facts");
    expect(result.fingerprint).toBe(v2);
    expect((result as any).legacyFingerprintMatched).toBe(true);
    expect((result as any).legacyAbandonedFingerprintMatched).toBe(true);
    expect(result.nextRememberedFingerprint).toBeNull();
    expect(result.nextRemindedCount).toBe(0);
  });

  it("旧文档仅 pending.fingerprint=真实旧字节：命中当前空着项 v1 → silent already_pending、输出 v2 迁移指示、不另建新提醒", () => {
    const current = requirementWake.judgeRequirementWake(facts());
    const v2 = current.fingerprint!;
    const result = requirementWake.judgeRequirementWake(facts({
      previous: { remindedFingerprint: null, pendingFingerprint: OLD_V1_FINGERPRINT },
    }));
    expect(result.action).toBe("silent");
    expect(result.reason).toBe("already_pending");
    expect(result.fingerprint).toBe(v2);
    expect((result as any).legacyFingerprintMatched).toBe(true);
    expect((result as any).legacyPendingFingerprintMatched).toBe(true);
    expect(result.nextRememberedFingerprint).toBeNull();
    expect(result.nextRemindedCount).toBe(0);
  });

  it("混合旧字段各自独立命中：reminded 旧字节 + pending 旧字节 → 仍先按 already_pending 静默，标记两种迁移；reminded 计数/旧回合规则保持不变", () => {
    const current = requirementWake.judgeRequirementWake(facts());
    const v2 = current.fingerprint!;
    const both = requirementWake.judgeRequirementWake(facts({
      previous: { remindedFingerprint: OLD_V1_FINGERPRINT, remindedCount: 2, remindedTurnId: "T0", pendingFingerprint: OLD_V1_FINGERPRINT },
    }));
    expect(both.action).toBe("silent");
    expect(both.reason).toBe("already_pending");
    expect(both.fingerprint).toBe(v2);
    expect((both as any).legacyRemindedFingerprintMatched).toBe(true);
    expect((both as any).legacyPendingFingerprintMatched).toBe(true);
    expect(both.nextRememberedFingerprint).toBe(OLD_V1_FINGERPRINT);
    expect(both.nextRemindedCount).toBe(2);
  });
});
