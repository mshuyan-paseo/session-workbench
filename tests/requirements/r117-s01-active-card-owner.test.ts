import { afterEach, describe, expect, it } from "vitest";
import {
  CHOICES_METADATA_KEY,
  choicesDocSchema,
  latestActiveChoiceCardId,
  listActiveChoiceCardIds,
  summarizePendingChoices,
  type ChoicesDoc,
} from "../../shared/choices";
import { cleanupFixtureRoots, fixture } from "./helpers";

/**
 * R117 增量（240-F4-v063 S-01）红基线：共享活跃卡解析必须核验 ChoicesDoc.agentId 归属（与
 * server/choices/store.ts、client/choices/choices-view.ts 对齐）；错属文档按无活跃卡 fail-closed，
 * 需求 upsert 硬闸门、守卫失联判定、最新卡自动绑定、待确认摘要与目标引擎均不得采信。
 */

type Fixture = Awaited<ReturnType<typeof fixture>>;

afterEach(async () => {
  await cleanupFixtureRoots();
});

function activeDoc(agentId: string, cardId = "c-1"): ChoicesDoc {
  const now = Date.now();
  return choicesDocSchema.parse({
    version: 1,
    agentId,
    nextSeq: 2,
    archivedAt: null,
    updatedAt: now,
    cards: {
      [cardId]: {
        cardId,
        inputKey: `owner-${cardId}`,
        title: "归属校验待确认卡",
        mode: "single",
        allowNote: false,
        groups: [],
        items: [{ id: "done", label: "我已完成" }],
        actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
        createdAt: now,
        expiresAt: now + 3_600_000,
        submission: null,
        resolved: null,
      },
    },
  });
}

describe("R117 S-01：共享活跃卡解析与需求硬闸门校验 ChoicesDoc.agentId 归属", () => {
  it("R117 S-01 共享解析：错属文档 list/latest/summarize 全部按无活跃卡 fail-closed；归属匹配才计入", () => {
    const now = Date.now();
    const wrongDoc = activeDoc("agent-other", "c-foreign");
    const metadata = { [CHOICES_METADATA_KEY]: wrongDoc };
    // 错属：即使卡片状态机为 awaiting 也一律不可见。
    expect(listActiveChoiceCardIds(metadata, now, "agent-a")).toEqual([]);
    expect(latestActiveChoiceCardId(metadata, now, "agent-a")).toBeUndefined();
    expect(summarizePendingChoices(wrongDoc, now, "agent-a")).toEqual({ count: 0, cardIds: [], earliestExpiresAt: null });
    // 归属匹配：正常解析。
    expect(listActiveChoiceCardIds(metadata, now, "agent-other")).toEqual(["c-foreign"]);
    expect(latestActiveChoiceCardId(metadata, now, "agent-other")).toBe("c-foreign");
    expect(summarizePendingChoices(wrongDoc, now, "agent-other")).toMatchObject({ count: 1, cardIds: ["c-foreign"] });
    // 缺失/损坏/归档仍 fail-closed；错属优先级等同无卡（即使还带 expired 卡也不泄露）。
    expect(listActiveChoiceCardIds(null, now, "agent-a")).toEqual([]);
    expect(listActiveChoiceCardIds(metadata, now, "")).toEqual([]);
    // R117 S-01：list/latest 的归属参数缺失时默认拒绝（旧裸调用不再放行未知归属文档）。
    expect(listActiveChoiceCardIds(metadata, now, undefined as any)).toEqual([]);
    expect(latestActiveChoiceCardId(metadata, now, undefined as any)).toBeUndefined();
    expect(listActiveChoiceCardIds(metadata, now, "  ")).toEqual([]);
    const ownDoc = activeDoc("agent-a", "c-own");
    expect(listActiveChoiceCardIds({ [CHOICES_METADATA_KEY]: ownDoc }, now, "agent-a")).toEqual(["c-own"]);
    expect(latestActiveChoiceCardId({ [CHOICES_METADATA_KEY]: ownDoc }, now, "agent-a")).toBe("c-own");
    expect(summarizePendingChoices(ownDoc, now, "agent-a")).toMatchObject({ count: 1, cardIds: ["c-own"] });
  });

  it("R117 S-01 需求硬闸门：当前会话 metadata 中错属 choices 文档不能放行 waiting，也不能被显式/自动绑定；零落盘", async () => {
    const f = await fixture("r117-s01-service-");
    try {
      const record = f.paseo.ensureRecord("agent-a");
      record.metadata[CHOICES_METADATA_KEY] = activeDoc("agent-other", "c-foreign");
      // 未绑定 waiting：错属卡不算活跃卡 → 整批拒绝零落盘。
      const unbound = await f.callUpsert("agent-a", [{ title: "等用户确认但卡属于别人", status: "waiting" }]);
      expect(unbound.isError, `错属文档不得满足 waiting 硬约束：${JSON.stringify(unbound)}`).toBe(true);
      const err1 = String(unbound.structuredContent?.error ?? "");
      expect(err1).toContain("待确认卡片校验失败");
      expect(err1).toContain("整批未写入");
      expect(f.paseo.readDoc("agent-a")).toBeNull();

      // 显式 waitingCardId 指向错属文档里的活跃卡 → 绑定无效，同样拒绝零落盘。
      const explicit = await f.callUpsert("agent-a", [{ title: "显式绑定错属卡", status: "waiting", waitingCardId: "c-foreign" }]);
      expect(explicit.isError, `错属活跃卡不得被显式绑定：${JSON.stringify(explicit)}`).toBe(true);
      // R112 r2 F1：拒单不回显原始 waitingCardId，只输出受影响需求编号与固定违规标签。
      expect(String(explicit.structuredContent?.error ?? "")).toContain("绑定卡已失效");
      expect(f.paseo.readDoc("agent-a")).toBeNull();

      // 换成本会话归属的活跃卡：未绑定自动绑定最新卡、显式绑定均成功，证明拒绝只来自归属校验。
      record.metadata[CHOICES_METADATA_KEY] = activeDoc("agent-a", "c-own");
      const ok = await f.callUpsert("agent-a", [{ title: "本会话归属卡正常放行", status: "waiting" }]);
      expect(ok.isError, JSON.stringify(ok)).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[0]).toMatchObject({ id: "R1", status: "waiting", waitingCardId: "c-own" });
    } finally {
      await f.dispose();
    }
  });

  it("R117 S-01 需求硬闸门：同会话存在 own 卡但显式绑定到他人卡号仍拒绝（归属与绑定双重要求）", async () => {
    const f = await fixture("r117-s01-service-mixed-");
    try {
      const record = f.paseo.ensureRecord("agent-a");
      // 只有本会话自己的活跃卡 c-own；显式传一个看似存在但不在本会话活跃集合的 c-foreign 必须拒绝。
      record.metadata[CHOICES_METADATA_KEY] = activeDoc("agent-a", "c-own");
      const res = await f.callUpsert("agent-a", [{ title: "绑错卡", status: "waiting", waitingCardId: "c-foreign" }]);
      expect(res.isError).toBe(true);
      expect(String(res.structuredContent?.error ?? "")).toContain("绑定卡已失效");
      expect(f.paseo.readDoc("agent-a")).toBeNull();
      // 自动绑定只能选本会话自己的卡。
      const ok = await f.callUpsert("agent-a", [{ title: "绑定自己的卡", status: "waiting" }]);
      expect(ok.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[0]).toMatchObject({ status: "waiting", waitingCardId: "c-own" });
      // 错属文档替代当前元数据后 latest 为空：后续新 waiting 不可再被自动绑定。
      record.metadata[CHOICES_METADATA_KEY] = activeDoc("agent-other", "c-foreign2");
      const afterSwap = await f.callUpsert("agent-a", [{ title: "换错属后新增", status: "waiting" }]);
      expect(afterSwap.isError).toBe(true);
    } finally {
      await f.dispose();
    }
  });
});
