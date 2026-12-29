import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createQaHarness,
  validCardInput,
  userEntry,
  assistantEntry,
  toolEntry,
  rawEntry,
} from "./helpers.ts";
import {
  QA_STAGED_METADATA_KEY,
  QA_TOPICS_METADATA_KEY,
  parseQaDocStrict,
  parseQaStagedDocStrict,
} from "../../shared/qa-contract.ts";
import { QaArchive } from "../../server/qa/archive.ts";
import { createBoundedTimeline } from "../shared/r221-faithful-host.ts";

const NOW = 2_950_000_000_000;
const settle = async (rounds = 30): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setTimeout(resolve, 0));
};

function reasoning(turnId: string, seq: number, index: number, padding = "") {
  return rawEntry(turnId, seq, { type: "reasoning", text: `推理 ${index}${padding ? ` ${padding}` : ""}` });
}

function installBoundedForHarness(h: Awaited<ReturnType<typeof createQaHarness>>, agentId: string, options: { pages?: boolean; maxRows?: number; maxBytes?: number } = {}) {
  const originalRef = h.paseo.api.agents.ref.bind(h.paseo.api.agents);
  const bounded = createBoundedTimeline(() => h.paseo.timelineEntries.get(agentId) ?? [], options);
  h.paseo.api.agents.ref = ((id: string) => {
    const real = originalRef(id);
    if (id !== agentId) return real;
    return {
      ...real,
      timeline: {
        ...real.timeline,
        refetch: bounded.refetch,
        ...(bounded.pages ? { pages: bounded.pages } : {}),
      },
    };
  }) as typeof h.paseo.api.agents.ref;
  return bounded;
}

test("R221 D-C4 大回合暂存卡：早期 completed request_user_choices 跨页配对成功并完整归档，绝不当孤儿丢弃/ignored", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r221-qa-big-card-"));
  const logs: string[] = [];
  const h = await createQaHarness({ archiveRoot, now: () => NOW, log: line => logs.push(line) });
  try {
    const turnId = "t-big-card";
    const input = validCardInput({ title: "大回合里的关键卡片" });
    h.startTurn("a1", turnId);
    const staged = await h.requestChoices("a1", input);
    assert.equal(staged.ok, true, JSON.stringify(staged));
    h.endTurn("a1", "idle");
    installBoundedForHarness(h, "a1", { pages: true });
    const entries: any[] = [];
    let seq = 1;
    entries.push(userEntry(turnId, seq++, "大回合用户原始提问：请确认发布方案。"));
    entries.push(toolEntry(turnId, seq++, input, { callId: "call-big-card-early", status: "completed", error: null }));
    for (let i = 0; i < 260; i += 1) {
      // Places a >512 KiB row early, forcing 0.23 bounded pages to split even this single turn.
      entries.push(reasoning(turnId, seq++, i, i === 0 ? "x".repeat(600 * 1024) : ""));
    }
    entries.push(assistantEntry(turnId, seq++, "最终完整回答：方案已按原始问题入档。"));
    h.paseo.setTimeline("a1", entries);

    await h.turnAfter("a1", turnId, { kind: "completed" });
    const meta = h.paseo.metadataOf("a1");
    const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, `early completed choice call in a big turn must be paired, logs=${logs.join(" | ")}`);
    assert.equal(qa!.topics["qa-1"]!.awaiting?.cardIds.includes("c-1"), true, "staged card is promoted to QA awaiting");
    const choices = meta["session-workbench-choices"] as any;
    assert.ok(choices.cards["c-1"], "card must exist in ChoicesDoc");
    const stagedAfter = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(stagedAfter?.drafts.length ?? 0, 0, "promoted draft removed only after complete success");
    const archive = new QaArchive(archiveRoot);
    const accounted = await archive.isTurnAccounted("a1", turnId);
    assert.equal(accounted.ignored, false, "big turn with a completed successful card must never be marked ignored");
    assert.equal(accounted.committed, true);
    const archived = await archive.loadTopic("a1", "qa-1");
    const archivedJson = JSON.stringify(archived);
    assert.ok(archivedJson.includes("大回合用户原始提问：请确认发布方案。"), "archive keeps the original user question from the first page");
    assert.ok(archivedJson.includes("最终完整回答：方案已按原始问题入档。"), "archive keeps the final assistant answer");
  } finally {
    await h.dispose();
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test("R221 D-C4 refresh_topic：读取预算截断返回 contextComplete:false 且绝不覆盖既有完整归档原文", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r221-qa-refresh-"));
  const h = await createQaHarness({ archiveRoot, now: () => NOW });
  try {
    installBoundedForHarness(h, "a1", { pages: true });
    const turnId = "t-archived-full";
    const input = validCardInput({ title: "已归档的完整卡" });
    h.startTurn("a1", turnId);
    assert.equal((await h.requestChoices("a1", input)).ok, true);
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry(turnId, 1, "归档前原始用户问题（必须保留）"),
      toolEntry(turnId, 2, input, { callId: "call-arch", status: "completed", error: null }),
      assistantEntry(turnId, 3, "归档时完整助手回答"),
    ]);
    await h.turnAfter("a1", turnId, { kind: "completed" });
    const archive = new QaArchive(archiveRoot);
    const before = JSON.stringify(await archive.loadTopic("a1", "qa-1"));
    assert.ok(before.includes("归档前原始用户问题（必须保留）"), "precondition: complete archive round exists");

    // Same turn becomes larger than the explicit protection budget (2000 rows): no complete read is possible.
    const oversized: any[] = [
      userEntry(turnId, 1, "归档前原始用户问题（必须保留）"),
      toolEntry(turnId, 2, input, { callId: "call-arch", status: "completed", error: null }),
    ];
    for (let i = 0; i < 2050; i += 1) oversized.push(reasoning(turnId, 3 + i, i));
    oversized.push(assistantEntry(turnId, 3 + 2050, "归档时完整助手回答"));
    h.paseo.setTimeline("a1", oversized);

    const refreshed = await h.callControl({ agentId: "a1", action: "refresh_topic", topicId: "qa-1" });
    assert.equal(refreshed.ok, true, JSON.stringify(refreshed));
    assert.equal(refreshed.contextComplete, false, "truncated/incomplete refresh must report contextComplete:false");
    const after = JSON.stringify(await archive.loadTopic("a1", "qa-1"));
    assert.ok(after.includes("归档前原始用户问题（必须保留）"), "existing full archived user original must not be overwritten by truncated slice");
    assert.ok(after.includes("归档时完整助手回答"), "existing full archived assistant text remains intact");
  } finally {
    await h.dispose();
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test("R221 D-C4 recoverNullDrafts：时间线扫描 truncated 时绝不执行 TTL 破坏性清理，过期无回合草稿保留", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r221-qa-null-ttl-"));
  const h = await createQaHarness({ archiveRoot, now: () => NOW, stagingTtlMs: 50 });
  try {
    h.paseo.ensure("a1");
    const input = validCardInput({ title: "无回合归属草稿" });
    assert.equal((await h.requestChoices("a1", input)).ok, true);
    let meta = h.paseo.metadataOf("a1");
    let staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged?.drafts.length, 1);
    assert.equal(staged?.drafts[0]!.turnId, null);
    installBoundedForHarness(h, "a1", { pages: true });
    const entries: any[] = [toolEntry("t-unknown-null", 1, input, { callId: "call-null-early", status: "completed", error: null })];
    for (let i = 0; i < 2050; i += 1) entries.push(reasoning("t-unknown-null", 2 + i, i));
    h.paseo.setTimeline("a1", entries);
    // Advance virtual clock beyond the staging TTL: destructive cleanup is only allowed after a complete scan.
    const expiredHarness = await createQaHarness({ archiveRoot, paseo: h.paseo, now: () => NOW + 500, stagingTtlMs: 50 });
    await expiredHarness.qa.recoverAll();
    meta = h.paseo.metadataOf("a1");
    staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged?.drafts.length, 1, "truncated scan must keep the TTL-expired null draft for later repair");
    assert.equal(staged?.drafts[0]!.cardId, "c-1");
    await expiredHarness.dispose();
  } finally {
    await h.dispose();
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test("R221 D-C4 recoverNullDrafts：完整有界扫描跨页找到早期 completed 工具调用并恢复 null 暂存为问答主题", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r221-qa-null-recover-"));
  const h = await createQaHarness({ archiveRoot, now: () => NOW });
  try {
    h.paseo.ensure("a1");
    const input = validCardInput({ title: "跨页找回的无回合草稿" });
    assert.equal((await h.requestChoices("a1", input)).ok, true);
    installBoundedForHarness(h, "a1", { pages: true });
    const turnId = "t-null-old-turn";
    const entries: any[] = [userEntry(turnId, 1, "原始问题"), toolEntry(turnId, 2, input, { callId: "call-null-old", status: "completed", error: null })];
    for (let i = 0; i < 300; i += 1) entries.push(reasoning(turnId, 3 + i, i));
    entries.push(assistantEntry(turnId, 303, "原始完整回答"));
    h.paseo.setTimeline("a1", entries);
    await h.qa.recoverAll();
    const meta = h.paseo.metadataOf("a1");
    const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "a complete bounded scan must pair null draft with the early completed call across pages");
    assert.equal(qa!.topics["qa-1"]!.cardBindings[0]!.turnId, turnId);
    assert.equal(parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")?.drafts.length ?? 0, 0);
    const archived = JSON.stringify(await new QaArchive(archiveRoot).loadTopic("a1", "qa-1"));
    assert.ok(archived.includes("原始问题") && archived.includes("原始完整回答"));
  } finally {
    await h.dispose();
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test("R221 D-C8 QA 恢复扫描：状态键节流、枚举失败指数退避 15s→30s→60s→120s cap，成功恢复重置 15s", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r221-qa-backoff-"));
  const timers = new Map<number, { cb: () => void; ms: number }>();
  let nextTimer = 1;
  const delays: number[] = [];
  const logs: string[] = [];
  const h = await createQaHarness({
    archiveRoot,
    now: () => NOW,
    recoverySweepMs: 15_000,
    log: line => logs.push(line),
    setTimer: (cb, ms) => { const id = nextTimer++; timers.set(id, { cb, ms }); delays.push(ms); return id; },
    clearTimer: handle => { timers.delete(handle as number); },
  });
  try {
    let fail = true;
    let listCalls = 0;
    const realList = h.paseo.api.agents.list.bind(h.paseo.api.agents);
    h.paseo.api.agents.list = (async () => {
      listCalls += 1;
      if (fail) throw new Error("enumerate failed at C:\\Users\\alice\\secret.txt");
      return realList();
    }) as typeof h.paseo.api.agents.list;
    const fireNext = async (): Promise<void> => {
      const first = [...timers.entries()][0];
      assert.ok(first, "expected a scheduled recovery timer");
      timers.delete(first[0]);
      first[1].cb();
      await settle(50);
    };
    await h.qa.recoverAll();
    assert.equal(listCalls, 1);
    assert.deepEqual(delays, [15_000]);
    assert.equal(logs.filter(line => line.includes("枚举会话失败")).length, 1, `first failure logs immediately: ${logs.join(" | ")}`);
    assert.ok(logs.find(line => line.includes("枚举会话失败"))!.includes("累计失败 1 次"));
    assert.ok(!logs.some(line => line.includes("secret.txt") || line.includes("C:\\Users")), "logs sanitized");
    // Consecutive timer ticks keep failing: delays double up to the 120s cap and logs stay throttled.
    for (const expected of [30_000, 60_000, 120_000, 120_000]) {
      await fireNext();
      assert.equal(delays[delays.length - 1], expected, `delays=${delays.join(",")}`);
      assert.equal(logs.filter(line => line.includes("枚举会话失败")).length, 1, "same failure inside throttle window keeps one log");
    }
    assert.equal(timers.size, 1);
    fail = false;
    await fireNext();
    assert.equal(delays[delays.length - 1], 15_000, "successful recovery resets the next sweep to the base 15s");
    assert.equal(logs.filter(line => line.includes("枚举会话失败")).length, 1);
    assert.equal(logs.filter(line => line.includes("已恢复")).length, 1, `one recovery summary expected: ${logs.join(" | ")}`);
    assert.ok(logs.find(line => line.includes("已恢复"))!.includes("累计失败 5 次"));
    await h.dispose();
  } finally {
    await h.dispose().catch(() => {});
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test("R221 D-C8 refreshAgent：持续失败只首条立即与每第 10 次/60s 汇总，恢复成功清除状态并输出一条摘要", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r221-qa-refresh-throttle-"));
  const logs: string[] = [];
  const h = await createQaHarness({ archiveRoot, now: () => NOW, log: line => logs.push(line) });
  try {
    h.paseo.ensure("a1");
    let fail = true;
    const realRef = h.paseo.api.agents.ref.bind(h.paseo.api.agents);
    h.paseo.api.agents.ref = ((id: string) => {
      const real = realRef(id);
      return {
        ...real,
        async refresh() {
          if (fail) throw new Error("refresh failed C:\\private\\secret.txt");
          return real.refresh();
        },
      };
    }) as typeof h.paseo.api.agents.ref;
    for (let i = 0; i < 3; i += 1) await h.qa.recoverAgent("a1");
    const refreshFailures = () => logs.filter(line => line.includes("刷新会话快照失败"));
    assert.equal(refreshFailures().length, 1, `three refresh failures emit one immediate log: ${logs.join(" | ")}`);
    assert.ok(refreshFailures()[0]!.includes("累计失败 1 次"));
    assert.ok(!refreshFailures()[0]!.includes("secret.txt") && !refreshFailures()[0]!.includes("C:\\private"));
    fail = false;
    await h.qa.recoverAgent("a1");
    assert.equal(refreshFailures().length, 1);
    const recovered = logs.filter(line => line.includes("刷新会话快照") && line.includes("已恢复"));
    assert.equal(recovered.length, 1, `one recovery summary expected: ${logs.join(" | ")}`);
    assert.ok(recovered[0]!.includes("累计失败 3 次"));
    await h.dispose();
  } finally {
    await h.dispose().catch(() => {});
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});
