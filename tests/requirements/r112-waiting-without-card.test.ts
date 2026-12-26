import { describe, expect, it } from "vitest";
import {
  fingerprintEmptyFacts,
  judgeRequirementWake,
  type RequirementWakeFacts,
  type RequirementWakeItemFact,
} from "../../shared/requirement-wake";

/**
 * R112 层2纯判定：waiting_without_card（待确认失联）纳入需求守卫事实。
 * 红基线 ad3e515：waiting 一律视为 waiting_user，无卡/绑定卡失效均静默漏报。
 */

function item(id: string, patch: Partial<RequirementWakeItemFact> = {}): RequirementWakeItemFact {
  return {
    id,
    title: `需求 ${id}`,
    status: "pending",
    effectiveBlockedBy: [],
    revision: 1,
    ...patch,
  };
}

function facts(patch: Partial<RequirementWakeFacts> = {}): RequirementWakeFacts {
  return {
    goal: { visible: true, paused: false, stopped: false, lastTurnOutcome: "completed" },
    main: { settled: true },
    turn: { endedNormally: true, handledRequirementIds: [], turnId: "T1" },
    user: { justMessaged: false },
    requirements: [],
    activeChoiceCardIds: [],
    children: [],
    observation: { directoryOk: true, localComplete: true, remotes: [] },
    previous: { remindedFingerprint: null },
    quietGuard: { since: 0, now: 300_000, idleThresholdMs: 300_000 },
    ...patch,
  };
}

function verdict(decision: ReturnType<typeof judgeRequirementWake>, id: string) {
  const found = decision.verdicts.find(entry => entry.id === id);
  if (!found) throw new Error(`missing verdict ${id}`);
  return found;
}

describe("R112 层2纯判定：waiting_without_card 待确认失联", () => {
  it("未绑定 waitingCardId 且会话活跃卡为 0 → waiting_without_card 并提醒，点名编号/标题与两条处理指引", () => {
    const d = judgeRequirementWake(facts({
      requirements: [item("R82", { title: "切换代理节点", status: "waiting", revision: 2, latestNote: "只写了聊天提醒" })],
    }));
    expect(verdict(d, "R82").state).toBe("waiting_without_card");
    expect(verdict(d, "R82").status).toBe("waiting");
    expect(d.action).toBe("remind");
    expect(d.reason).toBe("waiting_without_card");
    expect(d.waitingWithoutCardIds).toEqual(["R82"]);
    expect(d.emptyIds).toEqual([]);
    expect(typeof d.fingerprint).toBe("string");
    expect(d.nextRememberedFingerprint).toBe(d.fingerprint);
    expect(d.nextRemindedCount).toBe(1);
    expect(d.text).toContain("待确认失联");
    expect(d.text).toContain("waiting_without_card");
    expect(d.text).toContain("R82");
    expect(d.text).toContain("切换代理节点");
    expect(d.text).toContain("request_user_choices");
    expect(d.text).toContain("in_progress");
    expect(d.text).toContain("done");
    expect(d.text).toContain("cancelled");
    expect(d.text).toContain("requirement_upsert");
    expect(d.text).not.toMatch(/\/goal\b/);
  });

  it("合法等待：未绑定时有任意活跃卡、或绑定卡仍在活跃集合 → waiting_user 静默；绑定卡失效即使别卡活跃也判失联", () => {
    const unbound = item("R82", { title: "需线下配合", status: "waiting", revision: 2 });
    const withAny = judgeRequirementWake(facts({ requirements: [unbound], activeChoiceCardIds: ["c-1"] }));
    expect(verdict(withAny, "R82").state).toBe("waiting_user");
    expect(withAny.action).toBe("silent");
    expect(withAny.reason).toBe("no_empty");
    expect(withAny.text).toBeUndefined();
    expect(withAny.nextRememberedFingerprint).toBeNull();
    expect(withAny.nextRemindedCount).toBe(0);

    const bound = item("R82", { title: "绑定卡", status: "waiting", revision: 3, waitingCardId: "c-1" } as Partial<RequirementWakeItemFact>);
    const boundActive = judgeRequirementWake(facts({ requirements: [bound], activeChoiceCardIds: ["c-1", "c-2"] }));
    expect(verdict(boundActive, "R82").state).toBe("waiting_user");
    expect(boundActive.action).toBe("silent");
    expect(boundActive.reason).toBe("no_empty");

    const boundStale = judgeRequirementWake(facts({ requirements: [bound], activeChoiceCardIds: ["c-2"] }));
    expect(verdict(boundStale, "R82").state).toBe("waiting_without_card");
    expect(boundStale.action).toBe("remind");
    expect(boundStale.reason).toBe("waiting_without_card");
    expect(boundStale.waitingWithoutCardIds).toEqual(["R82"]);
    expect(verdict(boundStale, "R82").waitingCardId).toBe("c-1");
    expect(boundStale.text).toContain("c-1");
    expect(boundStale.text).toContain("waitingCardId");
  });

  it("空着需求与待确认失联可同轮出现：两类都点名；旧空着指纹口径保持不变；输入顺序不影响指纹/正文", () => {
    const stranded = item("R82", { title: "等用户操作", status: "waiting", revision: 2 });
    const empty = item("R83", { title: "可开工空项", status: "pending", revision: 1 });
    const mixed = judgeRequirementWake(facts({ requirements: [empty, stranded], activeChoiceCardIds: [] }));
    expect(mixed.action).toBe("remind");
    expect(mixed.reason).toBe("empty_requirements");
    expect(mixed.waitingWithoutCardIds).toEqual(["R82"]);
    expect(mixed.emptyIds).toEqual(["R83"]);
    expect(verdict(mixed, "R82").state).toBe("waiting_without_card");
    expect(verdict(mixed, "R83").state).toBe("empty");
    expect(mixed.text).toContain("R82");
    expect(mixed.text).toContain("R83");
    expect(mixed.text).toContain("waiting_without_card");
    expect(mixed.text?.includes("空着的需求请立即开工")).toBe(true);

    const reversed = judgeRequirementWake(facts({ requirements: [stranded, empty], activeChoiceCardIds: [] }));
    expect(reversed.fingerprint).toBe(mixed.fingerprint);
    expect(reversed.text).toBe(mixed.text);

    // 仅空着时指纹与旧版本完全一致，升级不重置既有去重。
    const onlyEmpty = judgeRequirementWake(facts({ requirements: [empty], activeChoiceCardIds: ["c-1"] }));
    expect(onlyEmpty.fingerprint).toBe(fingerprintEmptyFacts([empty]));
    expect(onlyEmpty.reason).toBe("empty_requirements");
  });

  it("同回合不重发、跨回合累计最多 3 次、第 4 次起静默；用户插话让位且不记指纹；重新发卡回到合法等待立即静默并清零", () => {
    const base = facts({ requirements: [item("R82", { title: "等用户补卡", status: "waiting", revision: 2 })] });
    const d1 = judgeRequirementWake(base);
    expect(d1.action).toBe("remind");
    expect(d1.nextRemindedCount).toBe(1);
    const fp = d1.nextRememberedFingerprint;
    expect(typeof fp).toBe("string");

    // 同一回合重复评估：静默，不推进计数。
    const sameTurn = judgeRequirementWake({
      ...base,
      previous: { remindedFingerprint: fp, remindedCount: 1, remindedTurnId: "T1" },
    });
    expect(sameTurn.action).toBe("silent");
    expect(sameTurn.reason).toBe("dedup_same_facts");
    expect(sameTurn.text).toBeUndefined();
    expect(sameTurn.nextRemindedCount).toBe(1);

    // 下一回合仍失联 → 第 2 次；再下一回合 → 第 3 次；第 4 次起静默到事实变化。
    const t2 = { ...base, turn: { endedNormally: true, handledRequirementIds: [], turnId: "T2" } };
    const d2 = judgeRequirementWake({ ...t2, previous: { remindedFingerprint: fp, remindedCount: 1, remindedTurnId: "T1" } });
    expect(d2.action).toBe("remind");
    expect(d2.nextRemindedCount).toBe(2);
    const t3 = { ...base, turn: { endedNormally: true, handledRequirementIds: [], turnId: "T3" } };
    const d3 = judgeRequirementWake({ ...t3, previous: { remindedFingerprint: fp, remindedCount: 2, remindedTurnId: "T2" } });
    expect(d3.action).toBe("remind");
    expect(d3.nextRemindedCount).toBe(3);
    const t4 = { ...base, turn: { endedNormally: true, handledRequirementIds: [], turnId: "T4" } };
    const d4 = judgeRequirementWake({ ...t4, previous: { remindedFingerprint: fp, remindedCount: 3, remindedTurnId: "T3" } });
    expect(d4.action).toBe("silent");
    expect(d4.reason).toBe("dedup_same_facts");
    expect(d4.nextRemindedCount).toBe(3);
    expect(d4.text).toBeUndefined();

    // 用户刚发消息：让位，不提醒也不写/不推进计数。
    const yielding = judgeRequirementWake({
      ...base,
      user: { justMessaged: true },
      previous: { remindedFingerprint: fp, remindedCount: 2, remindedTurnId: "T2" },
    });
    expect(yielding.action).toBe("yield_user");
    expect(yielding.text).toBeUndefined();
    expect(yielding.nextRememberedFingerprint).toBe(fp);
    expect(yielding.nextRemindedCount).toBe(2);

    // 卡片重新发出：事实离开失联态 → 立即静默、清旧指纹/计数，下轮可重新计。
    const recovered = judgeRequirementWake({
      ...base,
      activeChoiceCardIds: ["c-9"],
      previous: { remindedFingerprint: fp, remindedCount: 2, remindedTurnId: "T2" },
    });
    expect(recovered.action).toBe("silent");
    expect(recovered.reason).toBe("no_empty");
    expect(recovered.text).toBeUndefined();
    expect(recovered.nextRememberedFingerprint).toBeNull();
    expect(recovered.nextRemindedCount).toBe(0);
    const againLost = judgeRequirementWake({ ...base, previous: { remindedFingerprint: recovered.nextRememberedFingerprint } });
    expect(againLost.action).toBe("remind");
    expect(againLost.nextRemindedCount).toBe(1);
  });

  it("严格沿用安全护栏：手动暂停/停止/目标关闭/上一回合非正常/主控未就绪均 inactive，零提醒零状态改写", () => {
    const reqs = [item("R82", { title: "等用户确认", status: "waiting", revision: 2 })];
    for (const goal of [
      { visible: false, paused: false, stopped: false, lastTurnOutcome: "completed" as const },
      { visible: true, paused: true, stopped: false, lastTurnOutcome: "completed" as const },
      { visible: true, paused: false, stopped: true, lastTurnOutcome: "completed" as const },
    ]) {
      const d = judgeRequirementWake(facts({ goal, requirements: reqs, previous: { remindedFingerprint: "prev-fp", remindedCount: 2, remindedTurnId: "T0" } }));
      expect(d.action).toBe("inactive");
      expect(d.reason).toBe("goal_inactive");
      expect(d.text).toBeUndefined();
      expect(d.nextRememberedFingerprint).toBe("prev-fp");
      expect(d.nextRemindedCount).toBe(2);
    }
    const failedTurn = judgeRequirementWake(facts({
      goal: { visible: true, paused: false, stopped: false, lastTurnOutcome: "failed" },
      turn: { endedNormally: false, handledRequirementIds: [], turnId: "T1" },
      requirements: reqs,
    }));
    expect(failedTurn.action).toBe("inactive");
    expect(failedTurn.reason).toBe("turn_not_normal");
    expect(failedTurn.text).toBeUndefined();
    const busyMain = judgeRequirementWake(facts({ main: { settled: false }, requirements: reqs }));
    expect(busyMain.action).toBe("inactive");
    expect(busyMain.reason).toBe("main_not_settled");
    expect(busyMain.text).toBeUndefined();
  });
});
