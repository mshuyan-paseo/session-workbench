import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQaHarness, validCardInput, userEntry, toolEntry, assistantEntry } from "./helpers.ts";
import { QA_STAGED_METADATA_KEY, QA_TOPICS_METADATA_KEY, parseQaStagedDocStrict } from "../../shared/qa-contract.ts";
import { QaArchive } from "../../server/qa/archive.ts";

const NOW = 2_996_000_000_000;

test("R221 R3-S01 旧字符串 terminalTurns 遗留：已配对归属 ignored 旧回合的旧 null 孤儿 c-1 被清理，新鲜无关 null c-2 完好保留，零主题且 ignored:true", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r221-r3-s01-"));
  let now = NOW;
  const h = await createQaHarness({
    archiveRoot,
    now: () => now,
    stagingTtlMs: 3_600_000,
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
    const meta = h.paseo.metadataOf("a1");
    const after = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.deepEqual(after?.drafts.map(d => d.cardId), ["c-2"], "old paired null orphan c-1 cleaned; fresh unrelated null c-2 preserved");
    assert.equal(after?.drafts[0]?.turnId, null);
    assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, "ignored legacy failed turn creates zero QA topics");
    const accounted = await archive.isTurnAccounted("a1", legacyTurnId);
    assert.equal(accounted.ignored, true, "legacy failed turn accounted ignored");
    assert.equal(accounted.committed, false);
    const journal = await archive.loadJournal("a1");
    assert.equal(journal?.terminalTurns?.[legacyTurnId], undefined, "legacy terminal record cleared after recovery");
  } finally {
    await h.dispose().catch(() => {});
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});
