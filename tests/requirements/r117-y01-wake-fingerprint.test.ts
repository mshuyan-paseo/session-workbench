import { afterEach, describe, expect, it } from "vitest";
import {
  buildRequirementWakeFingerprint,
  judgeRequirementWake,
  type RequirementWakeFacts,
  type RequirementWakeItemFact,
} from "../../shared/requirement-wake";
import { CHOICES_METADATA_KEY, listActiveChoiceCardIds } from "../../shared/choices";
import { cleanupFixtureRoots, fixture, seedActiveChoiceCard } from "./helpers";

/**
 * R117 增量（240-F4-v063 Y-01）红基线：waiting_without_card 的 v3 指纹必须是纯语义事实，
 * 不得包含写盘版本号 revision。普通更新 remaining/changeNote/标题导致 revision+1 时，
 * 同一失联事实必须保持同一指纹与提醒预算（count=2 → 下一新回合 count=3 → 再下一回合静默）。
 */

type Fixture = Awaited<ReturnType<typeof fixture>>;

afterEach(async () => {
  await cleanupFixtureRoots();
});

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

function factOf(itemLike: any): RequirementWakeItemFact {
  return {
    id: itemLike.id,
    title: itemLike.title,
    status: itemLike.status,
    mergedInto: itemLike.mergedInto,
    effectiveBlockedBy: [],
    latestNote: itemLike.latestNote,
    revision: itemLike.revision,
    size: itemLike.size,
    remaining: itemLike.remaining,
    assignees: itemLike.assignees,
    waitingCardId: itemLike.waitingCardId,
  };
}

describe("R117 Y-01：waiting_without_card v3 指纹纯语义事实（不含 revision）", () => {
  it("R117 Y-01 指纹纯语义：revision/标题/remaining/普通备注变化不改失联指纹；未绑定/绑定卡摘要/换绑才区分事实组", () => {
    const base = item("R82", { status: "waiting", waitingCardId: "c-1", revision: 1, title: "等用户切换节点", remaining: "旧进度", latestNote: "旧备注" });
    const rewritten = { ...base, revision: 9, title: "全新标题", remaining: "普通进度更新", latestNote: "只改了说明" };
    const d1 = judgeRequirementWake(facts({ requirements: [base] }));
    const d2 = judgeRequirementWake(facts({ requirements: [rewritten] }));
    expect(d1.action).toBe("remind");
    expect(d1.reason).toBe("waiting_without_card");
    expect(d2.fingerprint).toBe(d1.fingerprint);
    expect(d2.nextRememberedFingerprint).toBe(d1.nextRememberedFingerprint);

    const directA = buildRequirementWakeFingerprint([], [], [{ id: "R82", waitingCardId: "c-1", revision: 1 } as any]);
    const directB = buildRequirementWakeFingerprint([], [], [{ id: "R82", waitingCardId: "c-1", revision: 42 } as any]);
    expect(directA).toBe(d2.fingerprint);
    expect(directB).toBe(directA);
    expect(directA).not.toBeNull();

    // waitingCardId 规范 trim 后作为稳定摘要：首尾空白不改变事实组。
    const padded = buildRequirementWakeFingerprint([], [], [{ id: "R82", waitingCardId: "  c-1  ", revision: 3 } as any]);
    expect(padded).toBe(directA);

    // 未绑定失联、绑定 c-1 失联、换绑 c-2 失联是不同语义事实组。
    const unbound = judgeRequirementWake(facts({ requirements: [item("R82", { status: "waiting", revision: 1 })] })).fingerprint;
    const boundC2 = judgeRequirementWake(facts({ requirements: [item("R82", { status: "waiting", waitingCardId: "c-2", revision: 1 })] })).fingerprint;
    expect(typeof unbound).toBe("string");
    expect(typeof boundC2).toBe("string");
    expect(new Set([directA, unbound, boundC2]).size).toBe(3);
    // 同一绑定卡跨 revision 仍稳定。
    expect(judgeRequirementWake(facts({ requirements: [item("R82", { status: "waiting", waitingCardId: "c-2", revision: 77 })] })).fingerprint).toBe(boundC2);
    // token 不把 revision 拼入；摘要不直接暴露原文卡号以外的可变数据。
    expect(String(directA)).not.toContain("revision");
  });

  it("R117 Y-01 纯判定：count=2 后仅 revision/remaining 变化仍是同一事实组，下一新回合推进 count=3，再下一回合静默", () => {
    const base = item("R82", { title: "等用户补卡", status: "waiting", waitingCardId: "c-1", revision: 2, remaining: "旧" });
    const d1 = judgeRequirementWake(facts({ requirements: [base], turn: { endedNormally: true, handledRequirementIds: [], turnId: "T1" } }));
    const fp = d1.fingerprint!;
    expect(d1.nextRemindedCount).toBe(1);
    const d2 = judgeRequirementWake(facts({
      requirements: [base],
      turn: { endedNormally: true, handledRequirementIds: [], turnId: "T2" },
      previous: { remindedFingerprint: fp, remindedCount: 1, remindedTurnId: "T1" },
    }));
    expect(d2.action).toBe("remind");
    expect(d2.fingerprint).toBe(fp);
    expect(d2.nextRemindedCount).toBe(2);

    // 普通更新（revision 2→3、remaining/标题/备注改变）后，下一新回合应推进到 3 而非清零重计。
    const updated = { ...base, revision: 3, remaining: "still waiting, please switch node", title: "更新后的标题", latestNote: "普通进展" };
    const d3 = judgeRequirementWake(facts({
      requirements: [updated],
      turn: { endedNormally: true, handledRequirementIds: [], turnId: "T3" },
      previous: { remindedFingerprint: fp, remindedCount: 2, remindedTurnId: "T2" },
    }));
    expect(d3.action).toBe("remind");
    expect(d3.reason).toBe("waiting_without_card");
    expect(d3.fingerprint).toBe(fp);
    expect(d3.nextRemindedCount).toBe(3);
    expect(d3.nextRememberedFingerprint).toBe(fp);

    const d4 = judgeRequirementWake(facts({
      requirements: [updated],
      turn: { endedNormally: true, handledRequirementIds: [], turnId: "T4" },
      previous: { remindedFingerprint: fp, remindedCount: 3, remindedTurnId: "T3" },
    }));
    expect(d4.action).toBe("silent");
    expect(d4.reason).toBe("dedup_same_facts");
    expect(d4.text).toBeUndefined();
    expect(d4.nextRemindedCount).toBe(3);
    expect(d4.nextRememberedFingerprint).toBe(fp);
  });

  it("R117 Y-01 真实 RequirementService：撤回绑定卡后 count=2，普通 upsert 改 remaining 使 revision+1 仍保持指纹，推进到 count=3 后再次更新仍静默", async () => {
    const f = await fixture("r117-y01-real-");
    try {
      seedActiveChoiceCard(f.paseo, "agent-a", "c-1");
      const created = await f.callUpsert("agent-a", [{ title: "等用户切换代理节点", status: "waiting", remaining: "待切换节点" }]);
      expect(created.isError, JSON.stringify(created)).toBeUndefined();
      let stored = f.paseo.readDoc("agent-a")!.items[0]!;
      expect(stored).toMatchObject({ id: "R1", status: "waiting", waitingCardId: "c-1", revision: 1 });
      // 用户撤回/提交绑定卡（此处模拟撤回）→ 失联。
      const metadata = f.paseo.ensureRecord("agent-a").metadata as Record<string, unknown>;
      const choices: any = metadata[CHOICES_METADATA_KEY];
      choices.cards["c-1"].resolved = { at: Date.now(), reason: "withdrawn" };
      const active = () => listActiveChoiceCardIds(metadata, Date.now(), "agent-a");
      expect(active()).toEqual([]);

      const evalTurn = (itemLike: any, turnId: string, previous: RequirementWakeFacts["previous"]) => judgeRequirementWake(facts({
        requirements: [factOf(itemLike)],
        activeChoiceCardIds: active(),
        turn: { endedNormally: true, handledRequirementIds: [], turnId },
        previous,
      }));
      const d1 = evalTurn(stored, "T1", { remindedFingerprint: null });
      expect(d1.action).toBe("remind");
      expect(d1.reason).toBe("waiting_without_card");
      expect(d1.nextRemindedCount).toBe(1);
      const fp = d1.fingerprint!;
      const d2 = evalTurn(stored, "T2", { remindedFingerprint: fp, remindedCount: 1, remindedTurnId: "T1" });
      expect(d2.action).toBe("remind");
      expect(d2.fingerprint).toBe(fp);
      expect(d2.nextRemindedCount).toBe(2);

      // 普通更新 remaining：服务端真实 revision 1→2，但仍是同一 waiting+c-1 失联事实。
      const updated = await f.callUpsert("agent-a", [{ id: "R1", remaining: "still waiting, please switch node" }]);
      expect(updated.isError, JSON.stringify(updated)).toBeUndefined();
      stored = f.paseo.readDoc("agent-a")!.items[0]!;
      expect(stored).toMatchObject({ status: "waiting", waitingCardId: "c-1", revision: 2, remaining: "still waiting, please switch node" });

      const d3 = evalTurn(stored, "T3", { remindedFingerprint: fp, remindedCount: 2, remindedTurnId: "T2" });
      expect(d3.action).toBe("remind");
      expect(d3.reason).toBe("waiting_without_card");
      expect(d3.fingerprint).toBe(fp);
      expect(d3.nextRemindedCount).toBe(3);

      const d4 = evalTurn(stored, "T4", { remindedFingerprint: fp, remindedCount: 3, remindedTurnId: "T3" });
      expect(d4.action).toBe("silent");
      expect(d4.reason).toBe("dedup_same_facts");
      expect(d4.nextRemindedCount).toBe(3);
      expect(d4.text).toBeUndefined();

      // 再普通更新（revision 2→3）仍不得复活预算：第 3 次后静默。
      const updatedAgain = await f.callUpsert("agent-a", [{ id: "R1", remaining: "又更新了一次进度" }]);
      expect(updatedAgain.isError, JSON.stringify(updatedAgain)).toBeUndefined();
      stored = f.paseo.readDoc("agent-a")!.items[0]!;
      expect(stored.revision).toBe(3);
      const d5 = evalTurn(stored, "T5", { remindedFingerprint: fp, remindedCount: 3, remindedTurnId: "T4" });
      expect(d5.action).toBe("silent");
      expect(d5.reason).toBe("dedup_same_facts");
      expect(d5.fingerprint).toBe(fp);
      expect(d5.nextRemindedCount).toBe(3);
    } finally {
      await f.dispose();
    }
  });
});
