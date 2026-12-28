import { describe, expect, it } from "vitest";
import { fixture, seedActiveChoiceCard, type FakePaseo } from "./helpers";
import {
  CHOICES_METADATA_KEY,
  choiceCardPayloadSchema,
  choiceInputKey,
  choicesDocSchema,
  listActiveChoiceCardIds,
} from "../../shared/choices";
import { QA_STAGED_METADATA_KEY, qaStagedDocSchema } from "../../shared/qa-contract";
import { judgeRequirementWake } from "../../shared/requirement-wake";

/**
 * R204 (new block 3): staged cards are bindable inside the same live turn only.
 *  - requirement_upsert is the ONLY new cut point; guard/readLiveFacts/listActiveChoiceCardIds keep
 *    recognizing formal awaiting cards only.
 *  - staged drafts are filtered to draft.turnId === null || currentTurnId undefined || equal current.
 *  - explicit binding allows formal active OR eligible current-turn staged drafts.
 *  - omitted binding picks latest by (createdAt, order), ties prefer newly staged.
 *  - unmerge restoreCardId remains formal-active-only.
 *  - corrupt/wrong-owner qa-staged safely degrades to empty without breaking normal upsert.
 */

const cardInput = (title: string) => ({
  title,
  hint: "请选择",
  mode: "single",
  allowNote: true,
  items: [{ id: "yes", label: "确认", description: "确认执行" }, { id: "no", label: "暂不" }],
  actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
});

interface StagedSpec {
  cardId: string;
  turnId: string | null;
  createdAt: number;
  title?: string;
}

function seedStaged(f: { paseo: FakePaseo }, agentId: string, specs: readonly StagedSpec[], updatedAt?: number): void {
  const drafts = specs.map((spec, index) => {
    const input = choiceCardPayloadSchema.parse(cardInput(spec.title ?? `暂存卡 ${spec.cardId}`));
    return {
      stageId: `qs-${index + 1}`,
      cardId: spec.cardId,
      turnId: spec.turnId,
      inputKey: choiceInputKey(input),
      createdAt: spec.createdAt,
      input,
    };
  });
  const maxCreated = drafts.reduce((max, draft) => Math.max(max, draft.createdAt), 0);
  const doc = qaStagedDocSchema.parse({
    version: 1,
    agentId,
    nextStageSeq: drafts.length,
    updatedAt: updatedAt ?? Math.max(maxCreated, 1),
    drafts,
    marks: [],
  });
  f.paseo.ensureRecord(agentId).metadata[QA_STAGED_METADATA_KEY] = doc;
}

function seedFormal(f: { paseo: FakePaseo }, agentId: string, cards: ReadonlyArray<{ cardId: string; createdAt: number }>, now = Date.now()): void {
  const doc = choicesDocSchema.parse({
    version: 1,
    agentId,
    nextSeq: cards.length + 1,
    archivedAt: null,
    updatedAt: now,
    cards: Object.fromEntries(cards.map(({ cardId, createdAt }) => [cardId, {
      cardId,
      inputKey: `seed-${cardId}`,
      title: `正式卡 ${cardId}`,
      mode: "single",
      allowNote: false,
      groups: [],
      items: [{ id: "done", label: "已完成" }],
      actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
      createdAt,
      expiresAt: now + 3_600_000,
      submission: null,
      resolved: null,
    }])),
  });
  f.paseo.ensureRecord(agentId).metadata[CHOICES_METADATA_KEY] = doc;
}

function clearCards(f: { paseo: FakePaseo }, agentId: string): void {
  const meta = f.paseo.ensureRecord(agentId).metadata;
  delete meta[CHOICES_METADATA_KEY];
  delete meta[QA_STAGED_METADATA_KEY];
}

function requireStored(f: { paseo: FakePaseo }, agentId: string) {
  return f.paseo.readDoc(agentId);
}

describe("R204 block3 当轮 staged 卡片显式/自动绑定", () => {
  it("显式 waitingCardId 命中本轮 staged 草稿放行并真实落盘；正式 choices 仍零改动", async () => {
    const f = await fixture("r204-staged-explicit-");
    try {
      const now = Date.now();
      f.paseo.setActiveTurn("agent-a", "turn-current");
      seedStaged(f, "agent-a", [{ cardId: "c-101", turnId: "turn-current", createdAt: now }], now + 10);
      const beforeMeta = structuredClone(f.paseo.ensureRecord("agent-a").metadata);

      const res = await f.callUpsert("agent-a", [
        { title: "当轮等待确认", status: "waiting", waitingCardId: "c-101", changeNote: "当轮发卡后立即登记" },
      ]);
      expect(res.isError, JSON.stringify(res.structuredContent)).toBeUndefined();
      expect(res.structuredContent.items[0]).toMatchObject({ id: "R1", status: "waiting", waitingCardId: "c-101" });
      expect(requireStored(f, "agent-a")!.items[0]).toMatchObject({ status: "waiting", waitingCardId: "c-101" });
      const meta = f.paseo.ensureRecord("agent-a").metadata;
      expect(meta[CHOICES_METADATA_KEY]).toBeUndefined();
      expect(meta[QA_STAGED_METADATA_KEY]).toEqual(beforeMeta[QA_STAGED_METADATA_KEY]);
    } finally {
      await f.dispose();
    }
  });

  it("省略 waitingCardId 自动绑定本轮最新：正式卡与本轮 staged 按 createdAt 比较，同 createdAt 优先 staged；同 createdAt staged 取靠后草稿", async () => {
    const f = await fixture("r204-staged-auto-");
    try {
      const now = Date.now();
      // 1) staged newer than formal -> staged
      f.paseo.setActiveTurn("auto-staged-newer", "turn-current");
      seedFormal(f, "auto-staged-newer", [{ cardId: "c-1", createdAt: now - 1000 }], now);
      seedStaged(f, "auto-staged-newer", [{ cardId: "c-102", turnId: "turn-current", createdAt: now - 200 }]);
      const r1 = await f.callUpsert("auto-staged-newer", [{ title: "自动绑定1", status: "waiting" }]);
      expect(r1.isError).toBeUndefined();
      expect(r1.structuredContent.items[0].waitingCardId).toBe("c-102");

      // 2) formal newer than staged -> formal
      f.paseo.setActiveTurn("auto-formal-newer", "turn-current");
      seedFormal(f, "auto-formal-newer", [{ cardId: "c-2", createdAt: now - 100 }], now);
      seedStaged(f, "auto-formal-newer", [{ cardId: "c-103", turnId: "turn-current", createdAt: now - 900 }]);
      const r2 = await f.callUpsert("auto-formal-newer", [{ title: "自动绑定2", status: "waiting" }]);
      expect(r2.isError).toBeUndefined();
      expect(r2.structuredContent.items[0].waitingCardId).toBe("c-2");

      // 3) tie createdAt -> newly staged wins over formal
      f.paseo.setActiveTurn("auto-tie", "turn-current");
      seedFormal(f, "auto-tie", [{ cardId: "c-3", createdAt: now - 500 }], now);
      seedStaged(f, "auto-tie", [{ cardId: "c-104", turnId: "turn-current", createdAt: now - 500 }]);
      const r3 = await f.callUpsert("auto-tie", [{ title: "自动绑定3", status: "waiting" }]);
      expect(r3.isError).toBeUndefined();
      expect(r3.structuredContent.items[0].waitingCardId).toBe("c-104");

      // 4) multiple eligible staged: latest createdAt; same createdAt later array order wins.
      f.paseo.setActiveTurn("auto-multi", "turn-current");
      seedFormal(f, "auto-multi", [{ cardId: "c-4", createdAt: now - 3000 }], now);
      seedStaged(f, "auto-multi", [
        { cardId: "c-11", turnId: "turn-current", createdAt: now - 800 },
        { cardId: "c-12", turnId: "turn-current", createdAt: now - 400 },
        { cardId: "c-13", turnId: "turn-current", createdAt: now - 400 },
      ]);
      const r4 = await f.callUpsert("auto-multi", [{ title: "自动绑定4", status: "waiting" }]);
      expect(r4.isError).toBeUndefined();
      expect(r4.structuredContent.items[0].waitingCardId).toBe("c-13");

      // 5) existing active formal only still works unchanged.
      f.paseo.setActiveTurn("auto-formal-only", "turn-current");
      seedActiveChoiceCard(f.paseo, "auto-formal-only", "c-201");
      const r5 = await f.callUpsert("auto-formal-only", [{ title: "自动绑定5", status: "waiting" }]);
      expect(r5.isError).toBeUndefined();
      expect(r5.structuredContent.items[0].waitingCardId).toBe("c-201");
    } finally {
      await f.dispose();
    }
  });

  it("turnId === null 的 staged 草稿可绑定；currentTurnId 缺失（activeTurn 为 null）时按规范接受 staged；绑定后语义仍等待确认", async () => {
    const f = await fixture("r204-staged-null-turn-");
    try {
      const now = Date.now();
      f.paseo.setActiveTurn("agent-a", "turn-current");
      seedStaged(f, "agent-a", [{ cardId: "c-202", turnId: null, createdAt: now }]);
      const r1 = await f.callUpsert("agent-a", [{ title: "null turn", status: "waiting", waitingCardId: "c-202" }]);
      expect(r1.isError).toBeUndefined();
      expect(requireStored(f, "agent-a")!.items[0]!.waitingCardId).toBe("c-202");

      f.paseo.setActiveTurn("agent-b", null);
      seedStaged(f, "agent-b", [{ cardId: "c-203", turnId: "some-older-turn", createdAt: now }]);
      const r2 = await f.callUpsert("agent-b", [{ title: "no current turn", status: "waiting" }]);
      expect(r2.isError).toBeUndefined();
      expect(requireStored(f, "agent-b")!.items[0]!.waitingCardId).toBe("c-203");
    } finally {
      await f.dispose();
    }
  });
});

describe("R204 block3 跨回合陈旧草稿拒绝 + 守卫保持只认正式 awaiting", () => {
  it("上一轮/其他回合的陈旧 staged 草稿不可显式绑定也不参与自动绑定；只有陈旧草稿时整批拒绝零落盘", async () => {
    const f = await fixture("r204-staged-stale-");
    try {
      const now = Date.now();
      f.paseo.setActiveTurn("agent-a", "turn-current");
      seedStaged(f, "agent-a", [
        { cardId: "c-204", turnId: "turn-previous", createdAt: now - 100 },
        { cardId: "c-205", turnId: "turn-other", createdAt: now - 50 },
      ]);
      const explicit = await f.callUpsert("agent-a", [{ title: "绑定陈旧", status: "waiting", waitingCardId: "c-204" }]);
      expect(explicit.isError).toBe(true);
      expect(String(explicit.structuredContent.error).length).toBeLessThanOrEqual(200);
      expect(requireStored(f, "agent-a")).toBeNull();

      const auto = await f.callUpsert("agent-a", [{ title: "自动绑定陈旧", status: "waiting" }]);
      expect(auto.isError).toBe(true);
      expect(requireStored(f, "agent-a")).toBeNull();

      // 有正式活跃卡时自动绑定跳过更“新”的陈旧 staged，只绑正式卡。
      seedFormal(f, "agent-a", [{ cardId: "c-4", createdAt: now - 5000 }], now);
      const fallback = await f.callUpsert("agent-a", [{ title: "跳过陈旧", status: "waiting" }]);
      expect(fallback.isError).toBeUndefined();
      expect(fallback.structuredContent.items[0].waitingCardId).toBe("c-4");
    } finally {
      await f.dispose();
    }
  });

  it("同轮撤回后 QA staged drafts 移除：requirement 绑定失效，listActiveChoiceCardIds 只认正式卡，守卫仍报 waiting_without_card", async () => {
    const f = await fixture("r204-staged-withdraw-guard-");
    try {
      const now = Date.now();
      f.paseo.setActiveTurn("agent-a", "turn-current");
      seedStaged(f, "agent-a", [{ cardId: "c-206", turnId: "turn-current", createdAt: now }], now + 10);
      const bound = await f.callUpsert("agent-a", [{ title: "等用户确认", status: "waiting", waitingCardId: "c-206" }]);
      expect(bound.isError).toBeUndefined();
      const itemAfter = requireStored(f, "agent-a")!.items[0]!;
      expect(itemAfter.waitingCardId).toBe("c-206");

      // 同轮撤回：真实 QA resolve 只删除 staged 草稿，不写正式 choices（这里模拟撤回后的合法空 staged 文档）。
      seedStaged(f, "agent-a", [], now + 20);
      const meta = f.paseo.ensureRecord("agent-a").metadata;
      expect(listActiveChoiceCardIds(meta, Date.now(), "agent-a")).toEqual([]);
      // 另一个仍 staged 的未转正草稿同样绝不点亮守卫/活跃集合。
      seedStaged(f, "agent-b", [{ cardId: "c-207", turnId: "turn-current", createdAt: now }], now + 10);
      f.paseo.setActiveTurn("agent-b", "turn-current");
      expect(listActiveChoiceCardIds(f.paseo.ensureRecord("agent-b").metadata, Date.now(), "agent-b")).toEqual([]);

      const decision = judgeRequirementWake({
        goal: { visible: true, paused: false, stopped: false, lastTurnOutcome: "completed" },
        main: { settled: true },
        turn: { endedNormally: true, handledRequirementIds: [], turnId: "turn-current" },
        user: { justMessaged: false },
        requirements: [{
          id: itemAfter.id, title: itemAfter.title, status: "waiting", effectiveBlockedBy: [], revision: itemAfter.revision,
          waitingCardId: itemAfter.waitingCardId,
        }],
        activeChoiceCardIds: listActiveChoiceCardIds(meta, Date.now(), "agent-a"),
        children: [],
        observation: { directoryOk: true, localComplete: true, remotes: [] },
        previous: { remindedFingerprint: null },
        quietGuard: { since: 0, now: 300_000, idleThresholdMs: 300_000 },
      });
      expect(decision.action).toBe("remind");
      expect(decision.reason).toBe("waiting_without_card");
      expect(decision.verdicts.find(entry => entry.id === itemAfter.id)?.state).toBe("waiting_without_card");
      expect(decision.text).toContain("waiting_without_card");
      expect(decision.text).toContain("c-206");

      // 撤回后再次 upsert 绑定该卡：整批拒绝，原 binding 与需求文档不变。
      const before = structuredClone(requireStored(f, "agent-a")!);
      const rebind = await f.callUpsert("agent-a", [{ id: "R1", waitingCardId: "c-206", changeNote: "试图重绑撤回卡" }]);
      expect(rebind.isError).toBe(true);
      expect(requireStored(f, "agent-a")).toEqual(before);
      f.paseo.setActiveTurn("agent-c", "turn-current");
      const createAfterWithdraw = await f.callUpsert("agent-c", [{ title: "撤回后新等待", status: "waiting" }]);
      expect(createAfterWithdraw.isError).toBe(true);
      expect(requireStored(f, "agent-c")).toBeNull();
    } finally {
      await f.dispose();
    }
  });

  it("拆回已并入项恢复旧绑定仍严格只认正式 activeChoiceCardIds：同 id staged 草稿不能冒充，正式卡恢复则精确绑定", async () => {
    const f = await fixture("r204-staged-restore-");
    try {
      const now = Date.now();
      const formalId = "c-208";
      seedActiveChoiceCard(f.paseo, "agent-a", formalId);
      const created = await f.callUpsert("agent-a", [
        { title: "主目标", detail: "主目标原文", remaining: "主任务" },
        { title: "曾被合并的等待项", detail: "来源原文", status: "waiting", waitingCardId: formalId, changeNote: "绑定正式旧卡" },
      ]);
      expect(created.isError).toBeUndefined();
      const merged = await f.callUpsert("agent-a", [
        { id: "R2", mergedInto: "R1" },
        { id: "R1", detail: "合并后完整要求" },
      ]);
      expect(merged.isError).toBeUndefined();
      expect(requireStored(f, "agent-a")!.items[1]).toMatchObject({
        status: "cancelled", mergedInto: "R1", mergedFromStatus: "waiting", mergedFromWaitingCardId: formalId,
      });

      // 正式卡消失，改为同 id 的本轮 staged 草稿：拆回不能把 staged 当活跃正式卡。
      delete f.paseo.ensureRecord("agent-a").metadata[CHOICES_METADATA_KEY];
      f.paseo.setActiveTurn("agent-a", "turn-current");
      seedStaged(f, "agent-a", [{ cardId: formalId, turnId: "turn-current", createdAt: now }]);
      const before = structuredClone(requireStored(f, "agent-a")!);
      const blocked = await f.callUpsert("agent-a", [{ id: "R2", mergedInto: "" }]);
      expect(blocked.isError).toBe(true);
      expect(String(blocked.structuredContent.error).length).toBeLessThanOrEqual(200);
      expect(requireStored(f, "agent-a")).toEqual(before);

      // 正式活跃旧卡回来才允许精确恢复旧绑定（即使 staged 里仍有其他卡/同 id 草稿）。
      seedFormal(f, "agent-a", [{ cardId: formalId, createdAt: now - 5000 }, { cardId: "c-212", createdAt: now - 100 }], now);
      const restored = await f.callUpsert("agent-a", [{ id: "R2", mergedInto: "" }]);
      expect(restored.isError, JSON.stringify(restored.structuredContent)).toBeUndefined();
      expect(requireStored(f, "agent-a")!.items[1]).toMatchObject({ status: "waiting", waitingCardId: formalId });
      expect("mergedFromWaitingCardId" in requireStored(f, "agent-a")!.items[1]!).toBe(false);
    } finally {
      await f.dispose();
    }
  });
});

describe("R204 block3 qa-staged 损坏/错属安全降级，不拖垮正常 upsert", () => {
  it("损坏 staged：普通新增/更新照常落盘；需要卡片的 waiting 仍按无活跃卡拒绝；原损坏 staged 原样保留", async () => {
    const f = await fixture("r204-staged-corrupt-");
    try {
      const rawCorrupt = { version: 1, agentId: "agent-a", nextStageSeq: "oops", drafts: [{ cardId: "c-bad" }], updatedAt: 1 };
      f.paseo.setActiveTurn("agent-a", "turn-current");
      f.paseo.ensureRecord("agent-a").metadata[QA_STAGED_METADATA_KEY] = rawCorrupt;
      const created = await f.callUpsert("agent-a", [{ title: "损坏存在时正常建条", remaining: "继续" }]);
      expect(created.isError).toBeUndefined();
      expect(requireStored(f, "agent-a")!.items[0]).toMatchObject({ id: "R1", title: "损坏存在时正常建条", status: "pending" });
      expect(f.paseo.ensureRecord("agent-a").metadata[QA_STAGED_METADATA_KEY]).toEqual(rawCorrupt);

      const updated = await f.callUpsert("agent-a", [{ id: "R1", remaining: "损坏存在时正常更新" }]);
      expect(updated.isError).toBeUndefined();
      expect(requireStored(f, "agent-a")!.items[0]!.remaining).toBe("损坏存在时正常更新");

      for (const waiting of [
        [{ title: "显式损坏卡", status: "waiting", waitingCardId: "c-bad" }],
        [{ title: "自动损坏卡", status: "waiting" }],
      ]) {
        const before = structuredClone(requireStored(f, "agent-a")!);
        const rejected = await f.callUpsert("agent-a", waiting);
        expect(rejected.isError).toBe(true);
        expect(requireStored(f, "agent-a")).toEqual(before);
      }
      // 清空损坏 doc 后正常等待仍需要真实卡。
      seedStaged(f, "agent-a", [], Date.now());
      const noCard = await f.callUpsert("agent-a", [{ title: "无卡", status: "waiting" }]);
      expect(noCard.isError).toBe(true);
    } finally {
      await f.dispose();
    }
  });

  it("归属不符/结构错误 staged 一律降级为空；正式活跃卡与合法空 staged 行为不受影响", async () => {
    const f = await fixture("r204-staged-owner-");
    try {
      const now = Date.now();
      f.paseo.setActiveTurn("agent-a", "turn-current");
      // 错属 agent 的合法 staged 文档不可绑定
      seedStaged(f, "agent-b", [{ cardId: "c-209", turnId: null, createdAt: now }], now + 10);
      f.paseo.ensureRecord("agent-a").metadata[QA_STAGED_METADATA_KEY] = f.paseo.ensureRecord("agent-b").metadata[QA_STAGED_METADATA_KEY];
      const wrongOwner = await f.callUpsert("agent-a", [{ title: "错属卡", status: "waiting", waitingCardId: "c-209" }]);
      expect(wrongOwner.isError).toBe(true);
      expect(requireStored(f, "agent-a")).toBeNull();

      // 结构错误（draft 缺字段/inputKey 不一致）也降级为空
      f.paseo.ensureRecord("agent-a").metadata[QA_STAGED_METADATA_KEY] = {
        version: 1, agentId: "agent-a", nextStageSeq: 1, updatedAt: now, marks: [],
        drafts: [{ stageId: "qs-1", cardId: "c-210", turnId: null, inputKey: "wrong", createdAt: now, input: cardInput("坏") }],
      };
      const badInput = await f.callUpsert("agent-a", [{ title: "坏草稿", status: "waiting", waitingCardId: "c-210" }]);
      expect(badInput.isError).toBe(true);
      expect(requireStored(f, "agent-a")).toBeNull();

      // 错属 staged 不妨碍正式活跃卡正常绑定。
      seedActiveChoiceCard(f.paseo, "agent-a", "c-211");
      const ok = await f.callUpsert("agent-a", [{ title: "正式卡兜底", status: "waiting" }]);
      expect(ok.isError).toBeUndefined();
      expect(requireStored(f, "agent-a")!.items[0]!.waitingCardId).toBe("c-211");
    } finally {
      await f.dispose();
    }
  });
});
