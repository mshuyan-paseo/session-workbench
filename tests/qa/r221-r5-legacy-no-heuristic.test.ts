import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQaHarness, validCardInput, userEntry, toolEntry, markToolEntry, assistantEntry } from "./helpers.ts";
import { QA_STAGED_METADATA_KEY, QA_TOPICS_METADATA_KEY, parseQaStagedDocStrict } from "../../shared/qa-contract.ts";
import { QaArchive } from "../../server/qa/archive.ts";

const T0 = 2_998_000_000_000;
const FRESH_DELAY_MS = 10_000;
const STAGING_TTL_MS = 3_600_000;
const LEGACY_TURN = "t-failed-legacy";

async function seedLegacyTerminal(archive: QaArchive): Promise<void> {
  await archive.saveJournal("a1", {
    version: 1,
    agentId: "a1",
    baselineEstablished: true,
    activeTurnId: null,
    pendingTurns: [],
    terminalTurns: { [LEGACY_TURN]: "failed" },
    updatedAt: T0,
  } as any);
}

function stagedOf(h: Awaited<ReturnType<typeof createQaHarness>>) {
  return parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1");
}

test("R221 R5-M01 旧字符串×无旧孤儿仅新鲜draft：不按旧completed call启发式配额补位删新鲜，连续多轮保留且过TTL后才正常过期", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r221-r5-fresh-draft-"));
  let now = T0;
  const h = await createQaHarness({ archiveRoot, now: () => now, stagingTtlMs: STAGING_TTL_MS, recoverySweepMs: 0, retryDelaysMs: [3_600_000] });
  try {
    const freshInput = validCardInput({ title: "只有新鲜同输入卡" });
    await h.turnBefore("a1", null);
    assert.equal((await h.requestChoices("a1", freshInput)).ok, true);
    const fresh = stagedOf(h)!.drafts[0]!;
    assert.equal(fresh.turnId, null);
    assert.equal(fresh.createdAt, T0);
    const archive = new QaArchive(archiveRoot);
    await seedLegacyTerminal(archive);
    // Old turn's completed call exists, but there is NO older null orphan at all.
    h.paseo.setTimeline("a1", [
      userEntry(LEGACY_TURN, 1, "旧回合原文"),
      toolEntry(LEGACY_TURN, 2, freshInput, { callId: "call-r5-fresh-draft", status: "completed", error: null }),
      assistantEntry(LEGACY_TURN, 3, "旧回合正文"),
    ]);

    await h.qa.recoverAll();
    assert.deepEqual(stagedOf(h)?.drafts.map(d => d.cardId), [fresh.cardId], "pass1 legacy string finalization must not delete the only fresh same-input draft");
    assert.equal(stagedOf(h)?.drafts[0]?.createdAt, T0);
    let accounted = await archive.isTurnAccounted("a1", LEGACY_TURN);
    assert.equal(accounted.ignored, true, "legacy string terminal finalized ignored");
    let journal = await archive.loadJournal("a1");
    assert.equal(Object.keys(journal?.terminalTurns ?? {}).length, 0, "terminalTurns cleared on first finalization");
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined, "no fabricated QA topic");

    await h.qa.recoverAll();
    await h.qa.recoverAll();
    assert.deepEqual(stagedOf(h)?.drafts.map(d => d.cardId), [fresh.cardId], "pass2/pass3 preserve fresh draft across repeated recovery");
    accounted = await archive.isTurnAccounted("a1", LEGACY_TURN);
    assert.equal(accounted.ignored, true);

    // Normal TTL still eventually cleans truly expired null drafts (no permanent leak).
    now = T0 + STAGING_TTL_MS;
    await h.qa.recoverAll();
    assert.equal(stagedOf(h)?.drafts.length ?? 0, 0, "normal cleanupExpired removes the fresh draft once it itself reaches stagingTtlMs");
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined);
  } finally {
    await h.dispose().catch(() => {});
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test("R221 R5-M01 旧字符串×无旧孤儿仅新鲜mark：不按旧completed调用配额补位删新鲜，连续多轮保留且过TTL后才正常过期", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r221-r5-fresh-mark-"));
  let now = T0;
  const h = await createQaHarness({ archiveRoot, now: () => now, stagingTtlMs: STAGING_TTL_MS, recoverySweepMs: 0, retryDelaysMs: [3_600_000] });
  try {
    const freshInput = { title: "只有新鲜同输入标记" };
    await h.turnBefore("a1", null);
    assert.equal((await h.requestMark("a1", freshInput)).ok, true);
    const fresh = stagedOf(h)!.marks[0]!;
    assert.equal(fresh.turnId, null);
    assert.equal(fresh.createdAt, T0);
    const archive = new QaArchive(archiveRoot);
    await seedLegacyTerminal(archive);
    h.paseo.setTimeline("a1", [
      userEntry(LEGACY_TURN, 1, "旧回合原文"),
      markToolEntry(LEGACY_TURN, 2, freshInput, { callId: "call-r5-fresh-mark", status: "completed", error: null }),
      assistantEntry(LEGACY_TURN, 3, "旧回合正文"),
    ]);

    await h.qa.recoverAll();
    assert.deepEqual(stagedOf(h)?.marks.map(m => m.markId), [fresh.markId], "pass1 legacy string finalization must not delete the only fresh same-input mark");
    assert.equal(stagedOf(h)?.marks[0]?.createdAt, T0);
    let accounted = await archive.isTurnAccounted("a1", LEGACY_TURN);
    assert.equal(accounted.ignored, true);
    let journal = await archive.loadJournal("a1");
    assert.equal(Object.keys(journal?.terminalTurns ?? {}).length, 0);
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined);

    await h.qa.recoverAll();
    await h.qa.recoverAll();
    assert.deepEqual(stagedOf(h)?.marks.map(m => m.markId), [fresh.markId], "pass2/pass3 preserve fresh mark across repeated recovery");
    accounted = await archive.isTurnAccounted("a1", LEGACY_TURN);
    assert.equal(accounted.ignored, true);

    now = T0 + STAGING_TTL_MS;
    await h.qa.recoverAll();
    assert.equal(stagedOf(h)?.marks.length ?? 0, 0, "normal cleanupExpired removes the fresh mark once it itself reaches stagingTtlMs");
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined);
  } finally {
    await h.dispose().catch(() => {});
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test("R221 R5-M01 旧字符串×旧2calls仅1旧孤儿+1新鲜同输入draft：首轮不删任何null，结案退池后推时钟由cleanupExpired只清超龄旧孤儿保留新鲜", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r221-r5-two-calls-"));
  let now = T0;
  const h = await createQaHarness({ archiveRoot, now: () => now, stagingTtlMs: STAGING_TTL_MS, recoverySweepMs: 0, retryDelaysMs: [3_600_000] });
  try {
    const sharedInput = validCardInput({ title: "旧两次调用同输入配额" });
    await h.turnBefore("a1", null);
    assert.equal((await h.requestChoices("a1", sharedInput)).ok, true);
    const oldDraft = stagedOf(h)!.drafts[0]!;
    now += FRESH_DELAY_MS;
    assert.equal((await h.requestChoices("a1", sharedInput)).ok, true);
    const freshDraft = stagedOf(h)!.drafts.find(d => d.cardId !== oldDraft.cardId)!;
    assert.equal(oldDraft.turnId, null);
    assert.equal(freshDraft.turnId, null);
    assert.equal(oldDraft.createdAt, T0);
    assert.equal(freshDraft.createdAt, T0 + FRESH_DELAY_MS);
    assert.equal(oldDraft.inputKey, freshDraft.inputKey);
    const archive = new QaArchive(archiveRoot);
    await seedLegacyTerminal(archive);
    // Two old completed calls for the same inputKey, but only one older null draft exists.
    h.paseo.setTimeline("a1", [
      userEntry(LEGACY_TURN, 1, "旧回合原文"),
      toolEntry(LEGACY_TURN, 2, sharedInput, { callId: "call-r5-quota-1", status: "completed", error: null }),
      toolEntry(LEGACY_TURN, 3, sharedInput, { callId: "call-r5-quota-2", status: "completed", error: null }),
      assistantEntry(LEGACY_TURN, 4, "旧回合正文"),
    ]);

    await h.qa.recoverAll();
    assert.deepEqual(stagedOf(h)?.drafts.map(d => d.cardId), [oldDraft.cardId, freshDraft.cardId], "pass1 must not delete fresh draft to fill the second old call quota");
    let accounted = await archive.isTurnAccounted("a1", LEGACY_TURN);
    assert.equal(accounted.ignored, true);
    let journal = await archive.loadJournal("a1");
    assert.equal(Object.keys(journal?.terminalTurns ?? {}).length, 0);

    await h.qa.recoverAll();
    await h.qa.recoverAll();
    assert.deepEqual(stagedOf(h)?.drafts.map(d => d.cardId), [oldDraft.cardId, freshDraft.cardId], "repeated passes while both under TTL keep both untouched");

    // Old orphan exceeds TTL; fresh item is still under TTL by 10s.
    now = T0 + STAGING_TTL_MS + 1;
    await h.qa.recoverAll();
    assert.deepEqual(stagedOf(h)?.drafts.map(d => d.cardId), [freshDraft.cardId], "TTL cleanup removes only the expired old orphan; fresh same-input draft stays");
    accounted = await archive.isTurnAccounted("a1", LEGACY_TURN);
    assert.equal(accounted.ignored, true);
    journal = await archive.loadJournal("a1");
    assert.equal(Object.keys(journal?.terminalTurns ?? {}).length, 0);
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined);
  } finally {
    await h.dispose().catch(() => {});
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test("R221 R5-M01 旧字符串×旧A+B calls仅旧B孤儿+新鲜A draft：不把新鲜A补位删掉，结案退池后TTL只清超龄旧B保留新鲜A", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r221-r5-mixed-keys-"));
  let now = T0;
  const h = await createQaHarness({ archiveRoot, now: () => now, stagingTtlMs: STAGING_TTL_MS, recoverySweepMs: 0, retryDelaysMs: [3_600_000] });
  try {
    const inputB = validCardInput({ title: "旧输入B标记" });
    const inputA = validCardInput({ title: "新鲜输入A标记" });
    await h.turnBefore("a1", null);
    assert.equal((await h.requestChoices("a1", inputB)).ok, true);
    const oldB = stagedOf(h)!.drafts[0]!;
    now += FRESH_DELAY_MS;
    assert.equal((await h.requestChoices("a1", inputA)).ok, true);
    const freshA = stagedOf(h)!.drafts.find(d => d.cardId !== oldB.cardId)!;
    assert.equal(oldB.turnId, null);
    assert.equal(freshA.turnId, null);
    assert.equal(oldB.createdAt, T0);
    assert.equal(freshA.createdAt, T0 + FRESH_DELAY_MS);
    assert.notEqual(oldB.inputKey, freshA.inputKey);
    const archive = new QaArchive(archiveRoot);
    await seedLegacyTerminal(archive);
    // Old turn had completed calls for both A and B; only B has an old orphan, A is fresh.
    h.paseo.setTimeline("a1", [
      userEntry(LEGACY_TURN, 1, "旧回合原文"),
      toolEntry(LEGACY_TURN, 2, inputA, { callId: "call-r5-key-a", status: "completed", error: null }),
      toolEntry(LEGACY_TURN, 3, inputB, { callId: "call-r5-key-b", status: "completed", error: null }),
      assistantEntry(LEGACY_TURN, 4, "旧回合正文"),
    ]);

    await h.qa.recoverAll();
    assert.deepEqual(stagedOf(h)?.drafts.map(d => d.cardId), [oldB.cardId, freshA.cardId], "pass1 must not delete fresh A to satisfy old A call quota; old B remains until TTL");
    let accounted = await archive.isTurnAccounted("a1", LEGACY_TURN);
    assert.equal(accounted.ignored, true);
    let journal = await archive.loadJournal("a1");
    assert.equal(Object.keys(journal?.terminalTurns ?? {}).length, 0);

    await h.qa.recoverAll();
    await h.qa.recoverAll();
    assert.deepEqual(stagedOf(h)?.drafts.map(d => d.cardId), [oldB.cardId, freshA.cardId], "repeated passes while both under TTL keep both untouched");

    now = T0 + STAGING_TTL_MS + 1;
    await h.qa.recoverAll();
    assert.deepEqual(stagedOf(h)?.drafts.map(d => d.cardId), [freshA.cardId], "TTL cleanup removes only old B; fresh A under TTL stays intact");
    accounted = await archive.isTurnAccounted("a1", LEGACY_TURN);
    assert.equal(accounted.ignored, true);
    journal = await archive.loadJournal("a1");
    assert.equal(Object.keys(journal?.terminalTurns ?? {}).length, 0);
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined);
  } finally {
    await h.dispose().catch(() => {});
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});
