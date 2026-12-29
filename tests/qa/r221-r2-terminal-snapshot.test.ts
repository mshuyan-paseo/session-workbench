import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQaHarness, validCardInput, rawEntry, toolEntry, markToolEntry, assistantEntry } from "./helpers.ts";
import { QA_STAGED_METADATA_KEY, QA_TOPICS_METADATA_KEY, parseQaStagedDocStrict } from "../../shared/qa-contract.ts";
import { QaArchive } from "../../server/qa/archive.ts";

const NOW = 2_995_000_000_000;

test("R221 R2-M02 冻结终态快照：旧 t-failed 延迟收口只清 c-1/m-1，不连坐恢复时刻新建的新鲜 turnId:null c-2/m-2", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r221-r2-m02-"));
  const h = await createQaHarness({
    archiveRoot,
    now: () => NOW,
    stagingTtlMs: 3_600_000,
    recoverySweepMs: 0,
    retryDelaysMs: [3_600_000],
  });
  try {
    const failedTurnId = "t-failed";
    const oldCardInput = validCardInput({ title: "旧失败回合暂存卡" });
    const oldMarkInput = { title: "旧失败回合暂存标记" };
    h.startTurn("a1", failedTurnId);
    await h.turnBefore("a1", failedTurnId);
    assert.equal((await h.requestChoices("a1", oldCardInput)).ok, true);
    assert.equal((await h.requestMark("a1", oldMarkInput)).ok, true);
    const seeded = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!;
    const oldDraftId = seeded.drafts[0]!.cardId;
    const oldMarkId = seeded.marks[0]!.markId;
    assert.equal(seeded.drafts[0]!.turnId, failedTurnId);
    assert.equal(seeded.marks[0]!.turnId, failedTurnId);
    h.endTurn("a1");
    const originalRef = h.paseo.api.agents.ref.bind(h.paseo.api.agents);
    const failedEntries = [
      rawEntry(failedTurnId, 1, { type: "user_message", text: "失败回合用户原文" }),
      toolEntry(failedTurnId, 2, oldCardInput, { callId: "call-r2-old-card", status: "completed", error: null }),
      markToolEntry(failedTurnId, 3, oldMarkInput, { callId: "call-r2-old-mark" }),
      assistantEntry(failedTurnId, 4, "失败前部分正文"),
    ];
    // Failure observed while timeline cursor is stuck: remember terminal outcome + frozen snapshot.
    h.paseo.api.agents.ref = ((id: string) => {
      const real = originalRef(id);
      if (id !== "a1") return real;
      return {
        ...real,
        timeline: {
          ...real.timeline,
          refetch: async () => ({ entries: failedEntries, hasOlder: true, startCursor: { epoch: "r2-stuck", seq: 1 }, error: null }),
        },
      };
    }) as typeof h.paseo.api.agents.ref;
    await h.turnAfter("a1", failedTurnId, { kind: "failed" });
    let staged = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!;
    assert.deepEqual(staged.drafts.map(d => [d.cardId, d.turnId]), [[oldDraftId, failedTurnId]], "failed incomplete read keeps old draft");
    assert.deepEqual(staged.marks.map(m => [m.markId, m.turnId]), [[oldMarkId, failedTurnId]], "failed incomplete read keeps old mark");

    // Brand-new null drafts/marks created AFTER the failed terminal snapshot (age=0, active turn idle).
    await h.turnBefore("a1", null);
    assert.equal((await h.requestChoices("a1", validCardInput({ title: "新鲜无回合卡" }))).ok, true);
    assert.equal((await h.requestMark("a1", { title: "新鲜无回合标记" })).ok, true);
    staged = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!;
    const freshDraft = staged.drafts.find(d => d.cardId !== oldDraftId);
    const freshMark = staged.marks.find(m => m.markId !== oldMarkId);
    assert.ok(freshDraft && freshDraft.turnId === null, `fresh null draft expected: ${JSON.stringify(staged.drafts)}`);
    assert.ok(freshMark && freshMark.turnId === null, `fresh null mark expected: ${JSON.stringify(staged.marks)}`);
    assert.equal(freshDraft.cardId, "c-2");

    // Open a new turn t2 while fresh null items exist, then timeline becomes readable and recovery runs.
    h.startTurn("a1", "t2");
    await h.turnBefore("a1", "t2");
    h.paseo.api.agents.ref = originalRef as typeof h.paseo.api.agents.ref;
    h.paseo.setTimeline("a1", failedEntries);
    await h.qa.recoverAll();

    const meta = h.paseo.metadataOf("a1");
    const after = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.deepEqual(after?.drafts.map(d => d.cardId), ["c-2"], "only the old c-1 is cleaned; fresh null c-2 survives delayed terminal recovery");
    assert.equal(after?.drafts[0]?.turnId, null);
    assert.deepEqual(after?.marks.map(m => m.markId), [freshMark.markId], "only the old m-1 is cleaned; fresh null m-2 survives delayed terminal recovery");
    assert.equal(after?.marks[0]?.turnId, null);
    const archive = new QaArchive(archiveRoot);
    const accounted = await archive.isTurnAccounted("a1", failedTurnId);
    assert.equal(accounted.ignored, true, "old failed turn finalized ignored after complete read");
    assert.equal(accounted.committed, false, "never promoted as completed");
    assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, "no QA topic fabricated for failed/fresh null items");
    const journal = await archive.loadJournal("a1");
    assert.equal(journal?.terminalTurns?.[failedTurnId], undefined, "terminal snapshot cleared after finalize");
  } finally {
    await h.dispose().catch(() => {});
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test("R221 R2-S01 孤立 terminalTurns：仅 turn.after(failed) 无 turn.before/无 staged，恢复可读后 recoverAll 也遍历收口 ignored 并清空 terminalTurns", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r221-r2-s01-"));
  const h = await createQaHarness({
    archiveRoot,
    now: () => NOW,
    recoverySweepMs: 0,
    retryDelaysMs: [3_600_000],
  });
  try {
    const turnId = "t-failed-orphan";
    h.startTurn("a1", turnId);
    h.endTurn("a1");
    const originalRef = h.paseo.api.agents.ref.bind(h.paseo.api.agents);
    h.paseo.api.agents.ref = ((id: string) => {
      const real = originalRef(id);
      if (id !== "a1") return real;
      return {
        ...real,
        timeline: {
          ...real.timeline,
          refetch: async () => { throw new Error("orphan terminal timeline unreadable"); },
        },
      };
    }) as typeof h.paseo.api.agents.ref;
    await h.turnAfter("a1", turnId, { kind: "failed" });
    const archive = new QaArchive(archiveRoot);
    const beforeJournal = await archive.loadJournal("a1");
    assert.ok(beforeJournal, "journal written for remembered terminal even with no pendingTurns/staged");
    assert.equal(beforeJournal?.pendingTurns.includes(turnId) ?? false, false, "precondition: no turn.before hence not pendingTurns");
    assert.ok(Object.hasOwn(beforeJournal?.terminalTurns ?? {}, turnId), "precondition: isolated terminalTurns record exists");
    assert.equal(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], undefined, "precondition: no staged docs");

    h.paseo.api.agents.ref = originalRef as typeof h.paseo.api.agents.ref;
    h.paseo.setTimeline("a1", []);
    await h.qa.recoverAll();
    const accounted = await archive.isTurnAccounted("a1", turnId);
    assert.equal(accounted.ignored, true, "orphan terminalTurns must be finalized ignored when timeline is readable again");
    assert.equal(accounted.committed, false);
    const afterJournal = await archive.loadJournal("a1");
    assert.equal(afterJournal?.terminalTurns?.[turnId], undefined, "orphan terminal record removed");
    assert.equal(Object.keys(afterJournal?.terminalTurns ?? {}).length, 0, "terminalTurns empty after recovery");
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined, "no QA topic fabricated for orphan failed turn");
  } finally {
    await h.dispose().catch(() => {});
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});
