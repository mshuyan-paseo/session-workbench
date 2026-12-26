import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine } from "../../server/goal/engine.ts";
import { createAskWithoutCardGuard } from "../../server/ask-without-card-guard.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { R57FakeHost, settle } from "./helpers/r57-round4-fake-host.ts";

/**
 * R134 / SW-H2：R125 提问未发卡守卫复用引擎在 turn.after 已取得的权威事实。
 * - 生产路径：GoalEngine 已 refresh 的权威快照 + 已 refetch 的整回合 entries + assistant 文本直接交给 evaluate，守卫零重复 refresh/refetch；
 * - 回退路径：调用方未提供或不完整时仍按旧链路自取一次，行为/脱敏/超时不变。
 */

const BASE = Date.parse("2026-02-02T00:00:00.000Z");
const MAIN = "main-root";
const ASK_TEXT = "需要你帮忙确认的两件事：设备管理的显示名称和默认视图。方便时请找蒋澈问一下，其余我继续处理。";

function ready(enabled = true) {
  return { status: "ready" as const, revision: "r1", values: { askWithoutCardGuard: enabled } };
}

function goalFor(): GoalDoc {
  return {
    ...newGoalDoc(MAIN, "持续推进 R134 H2 守卫复用目标", BASE - 5000),
    lastActiveProvider: "claude",
    lastActiveModel: "m1",
    baselineTurnId: "seed-turn",
    baselineAt: BASE - 4000,
  };
}

test("R134-H2-01 守卫 evaluate 接收引擎已取得的完整只读事实：0 次重复 refresh/refetch，仍读设置并返回同一候选", async () => {
  const calls = { settings: 0, refresh: 0, refetch: 0 };
  const settings = { async read() { calls.settings += 1; return ready(true); } };
  const snapshot = {
    agent: {
      id: "main", status: "idle", provider: "claude", background: false, labels: {}, parentAgentId: null,
      nextTurnPending: false, metadata: {},
    },
  };
  const entries = [
    { turnId: "t-h2", timestamp: new Date(BASE - 1000).toISOString(), item: { type: "user_message", text: "继续推进", messageId: "u1" } },
    { turnId: "t-h2", timestamp: new Date(BASE).toISOString(), item: { type: "assistant_message", text: ASK_TEXT, messageId: "a1" } },
  ];
  const context = {
    paseo: {
      agents: {
        ref() {
          return {
            async refresh() { calls.refresh += 1; return structuredClone(snapshot); },
            timeline: { async refetch() { calls.refetch += 1; return { entries: structuredClone(entries) }; } },
          };
        },
      },
    },
    signal: new AbortController().signal,
  };
  const event = { agent: { id: "main", provider: "claude", background: false, parentAgentId: null, labels: {}, metadata: {} }, turnId: "t-h2", outcome: { kind: "completed" } } as any;
  const logs: string[] = [];
  const guard = createAskWithoutCardGuard({ settings, log: line => logs.push(line), now: () => BASE + 1000, timeoutMs: 1000 });
  try {
    guard.onTurnBefore({ agent: { id: "main" }, turnId: "t-h2" });
    // 引擎已取得的只读上下文：权威 metadata/快照、整回合 entries、assistant 文本、turnId。
    const facts = { snapshot: snapshot.agent, entries, assistantText: ASK_TEXT, turnId: "t-h2" } as any;
    const offer = await guard.evaluate(event, context as any, facts);
    assert.ok(offer, "完整事实下命中仍返回自检候选");
    assert.equal(offer!.turnId, "t-h2");
    assert.equal(offer!.dedupeKey, "turn:t-h2");
    assert.ok(offer!.text.includes("request_user_choices"));
    assert.deepEqual(calls, { settings: 1, refresh: 0, refetch: 0 }, "复用引擎事实后守卫不得再 refresh/timeline.refetch，只保留一次设置读");
    assert.deepEqual(logs, []);
  } finally {
    await guard.dispose();
  }
});

test("R134-H2-02 事实不完整时回退自取：缺 snapshot / 非数组 entries 均回到 1 refresh + 1 refetch 的旧链路并返回同样候选", async () => {
  for (const [label, facts] of [
    ["不传 facts", undefined],
    ["仅 assistantText", { assistantText: ASK_TEXT, turnId: "t-h2" }],
    ["缺 snapshot", { entries: [], assistantText: ASK_TEXT, turnId: "t-h2" }],
    ["snapshot 缺 status", { snapshot: { id: "main", metadata: {} }, entries: [], assistantText: ASK_TEXT, turnId: "t-h2" }],
    ["entries 非数组", { snapshot: { id: "main", status: "idle", metadata: {} }, entries: "oops", assistantText: ASK_TEXT, turnId: "t-h2" }],
  ] as Array<[string, any]>) {
    const calls = { settings: 0, refresh: 0, refetch: 0 };
    const settings = { async read() { calls.settings += 1; return ready(true); } };
    const snapshot = { agent: { id: "main", status: "idle", provider: "claude", background: false, labels: {}, parentAgentId: null, nextTurnPending: false, metadata: {} } };
    const entries = [
      { turnId: "t-h2", timestamp: new Date(BASE - 1000).toISOString(), item: { type: "user_message", text: "继续推进", messageId: "u1" } },
      { turnId: "t-h2", timestamp: new Date(BASE).toISOString(), item: { type: "assistant_message", text: ASK_TEXT, messageId: "a1" } },
    ];
    const context = {
      paseo: {
        agents: {
          ref() {
            return {
              async refresh() { calls.refresh += 1; return structuredClone(snapshot); },
              timeline: { async refetch() { calls.refetch += 1; return { entries: structuredClone(entries) }; } },
            };
          },
        },
      },
      signal: new AbortController().signal,
    };
    const event = { agent: { id: "main", provider: "claude", background: false, parentAgentId: null, labels: {}, metadata: {} }, turnId: "t-h2", outcome: { kind: "completed" } } as any;
    const guard = createAskWithoutCardGuard({ settings, now: () => BASE + 1000, timeoutMs: 1000 });
    try {
      guard.onTurnBefore({ agent: { id: "main" }, turnId: "t-h2" });
      const offer = await guard.evaluate(event, context as any, facts);
      assert.ok(offer, `${label}: 回退自取后仍命中`);
      assert.equal(offer!.dedupeKey, "turn:t-h2");
      assert.deepEqual(calls, { settings: 1, refresh: 1, refetch: 1 }, `${label}: 事实不完整时回退旧链路各读取一次`);
    } finally {
      await guard.dispose();
    }
  }
});

test("R134-H2-03 引擎生产路径接线：turn.after 把权威 snapshot + 整回合 entries + assistantText 传给 askGuard，守卫调用期间 0 次 refresh/refetch，提醒仍进入统一合并通道", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  const metadata: Record<string, any> = { [GOAL_METADATA_KEY]: goalFor() };
  host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata });
  const logs: string[] = [];
  const realGuard = createAskWithoutCardGuard({ now: () => host.clock.now(), log: line => logs.push(line) });
  const seenFacts: any[] = [];
  const during = { refresh: 0, refetch: 0 };
  const wrappedGuard = {
    onTurnBefore(event: any) { realGuard.onTurnBefore(event); },
    async evaluate(event: any, context: any, facts?: any) {
      seenFacts.push(facts);
      const before = host.calls.length;
      const result = await realGuard.evaluate(event, context, facts);
      for (const call of host.calls.slice(before)) {
        if (call.method === "refresh") during.refresh += 1;
        if (call.method === "timeline.refetch") during.refetch += 1;
      }
      return result;
    },
    hasObservedPending(agentId: string) { return realGuard.hasObservedPending(agentId); },
    async dispose() { await realGuard.dispose(); },
  };
  const tx = new MetadataTransactionManager(host.api.agents);
  const engine = new GoalEngine({
    tx, paseo: host.api, clock: host.clock, nonce: () => "h2", log: line => logs.push(line),
    continuationDelayMs: 1500,
    askGuard: wrappedGuard,
    getOpenRequirements: async () => [],
    getAllRequirements: async () => [],
  });
  try {
    host.setTimeline(MAIN, [
      { turnId: "t-engine", seqStart: 1, timestamp: new Date(BASE - 500).toISOString(), item: { type: "user_message", text: "继续推进", messageId: "u-engine", clientMessageId: "u-engine", source: "user" } },
      { turnId: "t-engine", seqStart: 2, timestamp: new Date(BASE).toISOString(), item: { type: "assistant_message", text: ASK_TEXT, messageId: "a-engine" } },
    ]);
    const agent = host.agents.get(MAIN)!;
    agent.status = "running";
    realGuard.onTurnBefore({ agent: { id: MAIN }, turnId: "t-engine" });
    await engine.onTurnBefore({ agent: { id: MAIN, provider: "claude" }, turnId: "t-engine" });
    agent.status = "idle";
    agent.attentionReason = "finished";
    await engine.onTurnAfter({ agent: { id: MAIN, provider: "claude" }, turnId: "t-engine", outcome: { kind: "completed" } });
    await settle(80);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    await settle(80);

    assert.equal(seenFacts.length, 1, "completed 回合守卫评估一次");
    const facts = seenFacts[0];
    assert.ok(facts && typeof facts === "object", "引擎必须把已取得事实作为只读上下文传入 evaluate");
    assert.equal(facts.turnId, "t-engine");
    assert.equal(facts.snapshot?.id, MAIN, "传入引擎已 refresh 的权威快照");
    assert.equal(facts.snapshot?.metadata?.[GOAL_METADATA_KEY]?.agentId, MAIN, "权威 metadata 来自同一引擎快照");
    assert.ok(Array.isArray(facts.entries) && facts.entries.some((entry: any) => entry?.item?.type === "assistant_message" && entry.item.text === ASK_TEXT), "传入引擎已取得的整回合 entries");
    assert.equal(facts.assistantText, ASK_TEXT, "传入 assistant 文本");
    assert.deepEqual(during, { refresh: 0, refetch: 0 }, "守卫评估期间零重复 refresh/timeline.refetch（旧实现各 1 次）");
    // 提醒仍由 GoalEngine 单一协调：目标续跑载体携带自检段，只发一条。
    const sends = host.sendCalls.filter(call => call.agentId === MAIN);
    assert.equal(sends.length, 1, "自检段并入唯一目标续跑载体");
    assert.ok(sends[0]!.text.includes("提问未发卡") || sends[0]!.text.includes("request_user_choices"), "正文仍含自检提醒段");
    assert.deepEqual(logs, []);
  } finally {
    await engine.dispose();
    await wrappedGuard.dispose();
  }
});
