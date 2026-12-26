import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as wake from "../../shared/requirement-wake";
import type { RequirementWakeFacts, RequirementWakeItemFact } from "../../shared/requirement-wake";

/**
 * R117 复审（240-F4-r117）S02 红基线：纯语义失联指纹必须升级协议版本为 v4；v0.6.3 旧版含 revision 的
 * 落盘 v3 失联指纹经 reminded/pending/abandoned 三字段 legacy 匹配平滑识别为同一事实组，
 * 避免已达提醒上限的失联需求升级后额外重置计数再提醒一次。仅空着/未归属继续字节级保持 v2。
 */

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const sha16 = (text: string) => sha256(text).slice(0, 16);

/** v0.6.3 真实旧 v3 公式（协议标记 v:3，失联 token 含写盘 revision）：只用于测试独立复算旧向量。 */
function oldV3Hash(emptyItems: unknown[] = [], waiting: Array<{ id: string; revision?: number }> = [{ id: "R2", revision: 3 }], unassigned: unknown[] = []): string {
  const tokens = [...waiting]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(item => `waiting_without_card:${item.id}:${Number.isFinite(item.revision) ? item.revision : 0}`);
  return sha16(JSON.stringify({ v: 3, items: emptyItems, unassigned, waitingWithoutCard: tokens }));
}

/** R117 新协议 v4：协议标记 v:4，失联 token 为纯语义 id+binding（不含 revision）。 */
function v4Hash(waiting: Array<{ id: string; waitingCardId?: string }>, emptyItems: unknown[] = [], unassigned: unknown[] = []): string {
  const tokens = [...waiting]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(item => {
      const bound = typeof item.waitingCardId === "string" ? item.waitingCardId.trim() : "";
      return `waiting_without_card:${item.id}:${bound.length > 0 ? `bound:${sha16(bound)}` : "unbound"}`;
    });
  return sha16(JSON.stringify({ v: 4, items: emptyItems, unassigned, waitingWithoutCard: tokens }));
}

function item(id: string, patch: Partial<RequirementWakeItemFact> = {}): RequirementWakeItemFact {
  return { id, title: `需求 ${id}`, status: "pending", effectiveBlockedBy: [], revision: 1, ...patch };
}

function facts(patch: Partial<RequirementWakeFacts> = {}): RequirementWakeFacts {
  return {
    goal: { visible: true, paused: false, stopped: false, lastTurnOutcome: "completed" },
    main: { settled: true },
    turn: { endedNormally: true, handledRequirementIds: [], turnId: "T4" },
    user: { justMessaged: false },
    requirements: [item("R2", { title: "等用户切换代理节点", status: "waiting", revision: 3, waitingCardId: "c-old" })],
    activeChoiceCardIds: [],
    children: [],
    observation: { directoryOk: true, localComplete: true, remotes: [] },
    previous: { remindedFingerprint: null },
    quietGuard: { since: 0, now: 300_000, idleThresholdMs: 300_000 },
    ...patch,
  };
}

const OLD_V3 = "d7f9cb0691d3dd6a";
const OLD_75_SEMANTIC_V3 = "260f29432b2b8d1c";
const NEW_V4 = "bf017c23cea3afc4";

describe("R117 S02：v4 语义失联指纹与 v0.6.3 旧 v3 三字段平滑迁移", () => {
  it("R117 S02 协议版本：失联指纹升为 v4（真实旧向量 d7f9cb0691d3dd6a → bf017c23cea3afc4），仅空着/未归属仍字节级保持 v2", () => {
    expect(oldV3Hash()).toBe(OLD_V3);
    expect(oldV3Hash([], [{ id: "R2", revision: 3 }])).toBe("d7f9cb0691d3dd6a");
    expect(OLD_V3).not.toBe(NEW_V4);
    const waitingFact = item("R2", { status: "waiting", revision: 3, waitingCardId: "c-old" });
    const current = wake.fingerprintRequirementWakeFacts([], [waitingFact]);
    expect(current).toBe(NEW_V4);
    expect(current).toBe(v4Hash([{ id: "R2", waitingCardId: "c-old" }]));
    expect(current).not.toBe(OLD_V3);
    expect(current).not.toBe(OLD_75_SEMANTIC_V3);
    // 新版无 revision：rev 99 或改标题/remaining/备注仍为同一 v4 指纹。
    expect(wake.fingerprintRequirementWakeFacts([], [{ ...waitingFact, revision: 99, title: "改标题", remaining: "新进度", latestNote: "普通更新" } as any])).toBe(NEW_V4);
    // 仅空着事实：继续沿用旧 v2 指纹（与既有 fingerprintEmptyFacts 完全一致），不升 v4。
    const empty = item("R82", { status: "pending", revision: 2, size: "small" });
    expect(wake.fingerprintRequirementWakeFacts([{ id: empty.id, status: empty.status, size: empty.size, effectiveBlockedBy: [], assignees: [] }])).toBe(wake.fingerprintEmptyFacts([{ id: empty.id, status: empty.status, size: empty.size, effectiveBlockedBy: [], assignees: [] }]));
    expect(wake.fingerprintRequirementWakeFacts([{ id: empty.id, status: empty.status, size: empty.size, effectiveBlockedBy: [], assignees: [] }])).not.toBe(sha16(JSON.stringify({ v: 4, items: [], unassigned: [], waitingWithoutCard: [] })));
    // 旧版独立复算辅助（若导出应精确命中真实 v0.6.3 字节）。
    expect((wake as any).fingerprintRequirementWakeFactsLegacyV3?.([], [], [{ id: "R2", revision: 3 }])).toBe(OLD_V3);
    expect((wake as any).matchesLegacyWakeFingerprintV3?.(OLD_V3, NEW_V4, OLD_V3)).toBe(true);
    expect((wake as any).matchesLegacyWakeFingerprintV3?.(NEW_V4, NEW_V4, OLD_V3)).toBe(false);
  });

  it("R117 S02 旧 v3 reminded 已达上限 count=3：下一新回合静默去重不重置，nextRememberedFingerprint 指向 v4，保留 count=3", () => {
    const d = wake.judgeRequirementWake(facts({
      turn: { endedNormally: true, handledRequirementIds: [], turnId: "T4" },
      previous: { remindedFingerprint: OLD_V3, remindedCount: 3, remindedTurnId: "T3" },
    }));
    expect(d.fingerprint).toBe(NEW_V4);
    expect(d.action).toBe("silent");
    expect(d.reason).toBe("dedup_same_facts");
    expect(d.text).toBeUndefined();
    expect(d.nextRemindedCount).toBe(3);
    expect(d.nextRememberedFingerprint).toBe(NEW_V4);
    expect(d.legacyFingerprintMatched).toBe(true);
    expect(d.legacyRemindedFingerprintMatched).toBe(true);
    expect(d.legacyPendingFingerprintMatched).toBeUndefined();
    expect(d.legacyAbandonedFingerprintMatched).toBeUndefined();
  });

  it("R117 S02 旧 v3 reminded count=2：同一提醒预算继续推进，新回合只累计到 3（非从 1 重计），nextRememberedFingerprint 指向 v4", () => {
    const d = wake.judgeRequirementWake(facts({
      turn: { endedNormally: true, handledRequirementIds: [], turnId: "T4" },
      previous: { remindedFingerprint: OLD_V3, remindedCount: 2, remindedTurnId: "T3" },
    }));
    expect(d.fingerprint).toBe(NEW_V4);
    expect(d.action).toBe("remind");
    expect(d.reason).toBe("waiting_without_card");
    expect(d.nextRemindedCount).toBe(3);
    expect(d.nextRememberedFingerprint).toBe(NEW_V4);
    expect(d.legacyFingerprintMatched).toBe(true);
    expect(d.legacyRemindedFingerprintMatched).toBe(true);
    // 真实新回合前已知 2 次 → 本次正文为第 3 次预算，不可能重走 1 次。
    expect(d.text).toContain("R2");
  });

  it("R117 S02 旧 v3 reminded 同一回合（无新 turnId 证据）：保守静默去重并保留原计数，不额外唤醒", () => {
    const d = wake.judgeRequirementWake(facts({
      turn: { endedNormally: true, handledRequirementIds: [], turnId: "T3" },
      previous: { remindedFingerprint: OLD_V3, remindedCount: 2, remindedTurnId: "T3" },
    }));
    expect(d.action).toBe("silent");
    expect(d.reason).toBe("dedup_same_facts");
    expect(d.nextRemindedCount).toBe(2);
    expect(d.nextRememberedFingerprint).toBe(NEW_V4);
    expect(d.legacyRemindedFingerprintMatched).toBe(true);
  });

  it("R117 S02 旧 v3 pending：命中 already_pending 静默原地迁移，nextRememberedFingerprint 保持 null（尚未送达不伪造计数）", () => {
    const d = wake.judgeRequirementWake(facts({
      previous: { remindedFingerprint: null, pendingFingerprint: OLD_V3 },
    }));
    expect(d.fingerprint).toBe(NEW_V4);
    expect(d.action).toBe("silent");
    expect(d.reason).toBe("already_pending");
    expect(d.text).toBeUndefined();
    expect(d.nextRememberedFingerprint).toBeNull();
    expect(d.nextRemindedCount).toBe(0);
    expect(d.legacyFingerprintMatched).toBe(true);
    expect(d.legacyPendingFingerprintMatched).toBe(true);
    expect(d.legacyRemindedFingerprintMatched).toBeUndefined();
  });

  it("R117 S02 旧 v3 abandoned：命中 abandoned_same_facts 静默不复活，保留旧已提醒事实与预算", () => {
    const d = wake.judgeRequirementWake(facts({
      previous: { remindedFingerprint: null, abandonedFingerprint: OLD_V3 },
    }));
    expect(d.fingerprint).toBe(NEW_V4);
    expect(d.action).toBe("silent");
    expect(d.reason).toBe("abandoned_same_facts");
    expect(d.text).toBeUndefined();
    expect(d.nextRememberedFingerprint).toBeNull();
    expect(d.nextRemindedCount).toBe(0);
    expect(d.legacyFingerprintMatched).toBe(true);
    expect(d.legacyAbandonedFingerprintMatched).toBe(true);
  });

  it("R117 S02 旧 v3 三字段并存可同时精确命中各自迁移标记；真实换绑/事实变化不冒领旧指纹；纯空着 v1/v2 旧机制不受影响", () => {
    const all = wake.judgeRequirementWake(facts({
      previous: { remindedFingerprint: OLD_V3, remindedCount: 3, remindedTurnId: "T3", pendingFingerprint: OLD_V3, abandonedFingerprint: OLD_V3 },
      turn: { endedNormally: true, handledRequirementIds: [], turnId: "T4" },
    }));
    expect(all.action).toBe("silent");
    expect(all.reason).toBe("already_pending");
    expect(all.legacyRemindedFingerprintMatched).toBe(true);
    expect(all.legacyPendingFingerprintMatched).toBe(true);
    expect(all.legacyAbandonedFingerprintMatched).toBe(true);
    // already_pending 的既定契约是保持 previousReminded 不变（不加新计数/不伪送达）；引擎依据三字段 legacy 标记
    // 在落盘时把 reminded/pending/abandoned 全部原地迁移到 v4（见引擎升级回归），此处旧值不代表会重新提醒。
    expect(all.nextRememberedFingerprint).toBe(OLD_V3);
    expect(all.nextRemindedCount).toBe(3);

    // 真正换绑另一张失效卡 → 新语义事实组，legacy 旧 v3 不匹配，从 1 重新计。
    const rebound = wake.judgeRequirementWake(facts({
      requirements: [item("R2", { status: "waiting", revision: 4, waitingCardId: "c-new" })],
      previous: { remindedFingerprint: OLD_V3, remindedCount: 3, remindedTurnId: "T3" },
    }));
    expect(rebound.action).toBe("remind");
    expect(rebound.fingerprint).toBe(v4Hash([{ id: "R2", waitingCardId: "c-new" }]));
    expect(rebound.fingerprint).not.toBe(OLD_V3);
    expect(rebound.legacyFingerprintMatched).toBeUndefined();
    expect(rebound.nextRemindedCount).toBe(1);

    // 旧 v3 仅适用于含失联条目；纯空着当前仍为 v2，旧 v1→v2 迁移路径保留。
    const emptyCurrent = wake.judgeRequirementWake(facts({ requirements: [item("R82", { status: "pending", revision: 2 })] }));
    const v1 = wake.fingerprintEmptyFactsV1([item("R82", { status: "pending", revision: 2 })])!;
    expect(emptyCurrent.fingerprint).toBe(wake.fingerprintEmptyFacts([{ id: "R82", status: "pending", size: undefined, effectiveBlockedBy: [], assignees: [] }]));
    const legacyV1 = wake.judgeRequirementWake(facts({
      requirements: [item("R82", { status: "pending", revision: 2 })],
      previous: { remindedFingerprint: v1, remindedCount: 3, remindedTurnId: "T3" },
    }));
    expect(legacyV1.action).toBe("silent");
    expect(legacyV1.reason).toBe("dedup_same_facts");
    expect(legacyV1.nextRememberedFingerprint).toBe(emptyCurrent.fingerprint);
    expect(legacyV1.legacyRemindedFingerprintMatched).toBe(true);
  });
});
