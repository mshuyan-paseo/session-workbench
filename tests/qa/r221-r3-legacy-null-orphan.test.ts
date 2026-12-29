import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQaHarness, validCardInput, userEntry, toolEntry, assistantEntry } from "./helpers.ts";
import { QA_STAGED_METADATA_KEY, QA_TOPICS_METADATA_KEY, parseQaStagedDocStrict } from "../../shared/qa-contract.ts";
import { QaArchive } from "../../server/qa/archive.ts";

const NOW = 2_996_000_000_000;

test("R221 R3-S01/R5-M01 旧字符串 terminalTurns 遗留：无快照不做启发式即时删，c-1/c-2 多轮保留，结案退池后推过TTL由cleanupExpired仅清超龄旧c-1，新鲜c-2完好且ignored:true", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r221-r3-s01-"));
  const stagingTtlMs = 3_600_000;
  let now = NOW;
  const h = await createQaHarness({
    archiveRoot,
    now: () => now,
    stagingTtlMs,
    recoverySweepMs: 0,
    retryDelaysMs: [3_600_000],
  });
  try {
    const legacyTurnId = "t-failed-legacy";
    const oldInput = validCardInput({ title: "旧版失败遗留孤儿" });
    const freshInput = validCardInput({ title: "新鲜无关应保留" });
    // Old null-attributed orphan created first (old age after clock advances).
    await h.turnBefore("a1", null);
    assert.equal((await h.requestChoices("a1", oldInput)).ok, true);
    let staged = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!;
    const oldDraft = staged.drafts.find(d => d.input.title === "旧版失败遗留孤儿")!;
    assert.equal(oldDraft.turnId, null);
    assert.equal(oldDraft.cardId, "c-1");

    now += 10_000;
    assert.equal((await h.requestChoices("a1", freshInput)).ok, true);
    staged = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!;
    const freshDraft = staged.drafts.find(d => d.input.title === "新鲜无关应保留")!;
    assert.equal(freshDraft.turnId, null);
    assert.equal(freshDraft.cardId, "c-2");

    // Manually simulate pre-R2 journal: legacy string terminal outcome, no frozen snapshot.
    const archive = new QaArchive(archiveRoot);
    await archive.saveJournal("a1", {
      version: 1,
      agentId: "a1",
      baselineEstablished: true,
      activeTurnId: null,
      pendingTurns: [],
      terminalTurns: { [legacyTurnId]: "failed" },
      updatedAt: NOW,
    } as any);
    // Complete readable timeline proves old c-1 had been staged for the ignored legacy turn;
    // fresh c-2 has no call/ownership and must never be swept with it.
    h.paseo.setTimeline("a1", [
      userEntry(legacyTurnId, 1, "旧失败回合的用户原文"),
      toolEntry(legacyTurnId, 2, oldInput, { callId: "call-r3-legacy-c1", status: "completed", error: null }),
      assistantEntry(legacyTurnId, 3, "旧回合正文"),
    ]);

    await h.qa.recoverAll();
    let meta = h.paseo.metadataOf("a1");
    let after = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.deepEqual(after?.drafts.map(d => d.cardId), ["c-1", "c-2"], "legacy plain-string terminal has no frozen IDs: no heuristic immediate deletion of any null draft");
    assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, "ignored legacy failed turn creates zero QA topics");
    let accounted = await archive.isTurnAccounted("a1", legacyTurnId);
    assert.equal(accounted.ignored, true, "legacy failed turn accounted ignored");
    assert.equal(accounted.committed, false);
    let journal = await archive.loadJournal("a1");
    assert.equal(journal?.terminalTurns?.[legacyTurnId], undefined, "legacy terminal record cleared after recovery");
    assert.equal(Object.keys(journal?.terminalTurns ?? {}).length, 0);

    // Settled turn exited candidate pool: repeated recovery while both items are under TTL keeps both untouched.
    await h.qa.recoverAll();
    after = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1");
    assert.deepEqual(after?.drafts.map(d => d.cardId), ["c-1", "c-2"], "second pass keeps both under-TTL null drafts; no live inputKey pairing deletion");

    // Advance only past old c-1 TTL; fresh c-2 remains under TTL by 9s and must survive normal cleanupExpired.
    now = NOW + stagingTtlMs + 1_000;
    await h.qa.recoverAll();
    meta = h.paseo.metadataOf("a1");
    after = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.deepEqual(after?.drafts.map(d => d.cardId), ["c-2"], "expired old null orphan c-1 is collected by normal TTL cleanup; under-TTL fresh c-2 preserved");
    assert.equal(after?.drafts[0]?.turnId, null);
    assert.equal(after?.drafts[0]?.createdAt, NOW + 10_000);
    assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined);
    accounted = await archive.isTurnAccounted("a1", legacyTurnId);
    assert.equal(accounted.ignored, true);
    assert.equal(accounted.committed, false);
    journal = await archive.loadJournal("a1");
    assert.equal(Object.keys(journal?.terminalTurns ?? {}).length, 0, "terminalTurns remains empty after TTL cleanup");
  } finally {
    await h.dispose().catch(() => {});
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});
