import { test } from "node:test";
import assert from "node:assert/strict";
import { readTurn } from "../../server/timeline-reader.ts";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc } from "../../shared/goal/contracts.ts";
import { R57FakeHost } from "./helpers/r57-round4-fake-host.ts";
import { createBoundedTimeline } from "../shared/r221-faithful-host.ts";

const BASE = Date.parse("2026-03-01T00:00:00.000Z");
const MAIN = "a";

function smallTurn(turnId: string, baseSeq: number, userText = `用户 ${turnId}`) {
  return [
    { turnId, seqStart: baseSeq, item: { type: "user_message", text: userText, messageId: `u-${turnId}` } },
    { turnId, seqStart: baseSeq + 1, item: { type: "reasoning", text: `推理 ${turnId}` } },
    { turnId, seqStart: baseSeq + 2, item: { type: "assistant_message", text: `回答 ${turnId}` } },
  ];
}

test("R221 R1 MF-05 0.23.0 pages()：两个各3行的小回合读最新回合首页一次即数学证明完整边界（yieldedPages===1 且零 refetch）", async () => {
  const entries = [...smallTurn("t-old", 1), ...smallTurn("t-new", 4)];
  const bounded = createBoundedTimeline(entries, { pages: true });
  const result = await readTurn(bounded.timeline, { turnId: "t-new" });
  assert.equal(result.complete, true);
  assert.equal(result.truncated, false);
  assert.equal(result.found, true);
  assert.equal(result.targetTurnId, "t-new");
  assert.equal(result.pages, 1);
  assert.deepEqual(result.entries.map((e: any) => e.turnId), ["t-new", "t-new", "t-new"], "returns only the complete target turn");
  assert.deepEqual(result.rawEntries.map((e: any) => e.turnId), ["t-old", "t-old", "t-old", "t-new", "t-new", "t-new"], "first page also carried the older-turn boundary rows");
  assert.equal(bounded.stats.yieldedPages, 1, "small multi-turn chat reads exactly one page");
  assert.equal(bounded.stats.pagesCalls, 1);
  assert.equal(bounded.stats.refetchCalls.length, 0, "pages() host never falls back to refetch");
});

test("R221 R1 MF-05 0.22.4 回退：两个各3行的小回合读最新回合仅一次 refetch（limit:200 / wholeTurns:true），不退化为两页", async () => {
  const entries = [...smallTurn("t-old", 1), ...smallTurn("t-new", 4)];
  const bounded = createBoundedTimeline(entries, { pages: false });
  const result = await readTurn(bounded.timeline, { turnId: "t-new" });
  assert.equal(result.complete, true);
  assert.equal(result.found, true);
  assert.equal(result.pages, 1);
  assert.deepEqual(result.entries.map((e: any) => e.turnId), ["t-new", "t-new", "t-new"]);
  assert.deepEqual(result.rawEntries.map((e: any) => e.turnId), ["t-old", "t-old", "t-old", "t-new", "t-new", "t-new"]);
  assert.equal(bounded.stats.refetchCalls.length, 1, "legacy refetch fallback makes exactly one RPC for an ordinary multi-turn chat");
  assert.deepEqual(bounded.stats.refetchCalls[0], { direction: "tail", limit: 200, wholeTurns: true });
});

test("R221 R1 MF-05 超大单回合 >200 行：首页塞满仍未见更早 turnId 时继续 before 翻页并完整返回全部行", async () => {
  const entries: any[] = [];
  for (let i = 0; i < 260; i += 1) {
    entries.push({ turnId: "t-huge", seqStart: i + 1, item: { type: "reasoning", text: `片段 ${i}` } });
  }
  const bounded = createBoundedTimeline(entries, { pages: true });
  const result = await readTurn(bounded.timeline, { turnId: "t-huge" });
  assert.equal(result.complete, true);
  assert.equal(result.truncated, false);
  assert.equal(result.found, true);
  assert.equal(result.entries.length, 260, "all rows of the oversized target turn are returned");
  assert.equal(result.rawEntries.length, 260);
  assert.equal(result.pages, 2, "only an oversized latest turn needs a second page");
  assert.equal(bounded.stats.yieldedPages, 2);
  assert.equal(bounded.stats.pagesCalls, 1, "still one pages() stream, two bounded pages");
});

test("R221 R1 SG-03 GoalEngine：离线回查/回合前/回合后失败节流键在完整成功读取路径 recovered 清除状态并各输出一条恢复摘要", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  const goalDoc = { ...newGoalDoc(MAIN, "持续升级", BASE - 10_000), paused: true };
  host.addAgent(MAIN, { status: "idle", provider: "dsh-managed", model: "m", metadata: { [GOAL_METADATA_KEY]: goalDoc } });
  host.addAgent("offline-a", { status: "idle", provider: "dsh-managed", model: "m", metadata: {} });
  const logs: string[] = [];
  let failTimeline = true;
  const originalRef = host.api.agents.ref.bind(host.api.agents);
  host.api.agents.ref = ((id: string) => {
    const real = originalRef(id);
    return {
      ...real,
      timeline: {
        ...real.timeline,
        refetch: async (options: any) => {
          if (failTimeline) throw new Error(`${String(options?.direction ?? "tail")} timeline unavailable`);
          return real.timeline.refetch(options);
        },
      },
    };
  }) as typeof host.api.agents.ref;
  const tx = new MetadataTransactionManager(host.api.agents);
  const engine = new GoalEngine({
    tx,
    paseo: host.api,
    clock: host.clock,
    log: line => logs.push(line),
    continuationDelayMs: 1500,
    reconcileDebounceMs: 200,
    random: () => 0,
  });
  try {
    const agent = { id: MAIN, provider: "dsh-managed", metadata: { [GOAL_METADATA_KEY]: goalDoc }, labels: {}, background: false, status: "running" } as any;
    // 1) turn.before fail -> recover on complete read.
    await engine.onTurnBefore({ agent, turnId: "t-r1-before" });
    assert.equal(logs.filter(line => line.includes("回合前时间线读取不完整")).length, 1, `turn-before failure first immediate: ${logs.join(" | ")}`);
    failTimeline = false;
    await engine.onTurnBefore({ agent, turnId: "t-r1-before" });
    const beforeRecovered = logs.filter(line => line.includes("回合前时间线读取已恢复") && line.includes("已恢复"));
    assert.equal(beforeRecovered.length, 1, `turn-before recovery summary: ${logs.join(" | ")}`);
    assert.ok(beforeRecovered[0]!.includes("累计失败 1 次"));

    // 2) turn.after fail -> recover on complete read.
    failTimeline = true;
    await engine.onTurnAfter({ agent: { ...agent, status: "idle" }, turnId: "t-r1-after", outcome: { kind: "canceled" } });
    assert.equal(logs.filter(line => line.includes("回合后处理暂缓")).length, 1, `turn-after failure first immediate: ${logs.join(" | ")}`);
    failTimeline = false;
    await engine.onTurnAfter({ agent: { ...agent, status: "idle" }, turnId: "t-r1-after", outcome: { kind: "canceled" } });
    const afterRecovered = logs.filter(line => line.includes("回合后时间线读取已恢复") && line.includes("已恢复"));
    assert.equal(afterRecovered.length, 1, `turn-after recovery summary: ${logs.join(" | ")}`);
    assert.ok(afterRecovered[0]!.includes("累计失败 1 次"));

    // 3) offline lookup fail -> recover on complete read (empty complete history is still a successful read).
    failTimeline = true;
    await engine.recoverOfflineGoal("offline-a");
    assert.equal(logs.filter(line => line.includes("离线目标回查失败")).length, 1, `offline failure first immediate: ${logs.join(" | ")}`);
    failTimeline = false;
    await engine.recoverOfflineGoal("offline-a");
    const offlineRecovered = logs.filter(line => line.includes("离线目标回查已恢复") && line.includes("已恢复"));
    assert.equal(offlineRecovered.length, 1, `offline recovery summary: ${logs.join(" | ")}`);
    assert.ok(offlineRecovered[0]!.includes("累计失败 1 次"));
  } finally {
    await engine.dispose();
    await tx.dispose();
  }
});
