import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQaHarness, validCardInput, userEntry, toolEntry, markToolEntry, assistantEntry } from "./helpers.ts";
import { QA_STAGED_METADATA_KEY, QA_TOPICS_METADATA_KEY, parseQaStagedDocStrict } from "../../shared/qa-contract.ts";
import { QaArchive } from "../../server/qa/archive.ts";

const T0 = 2_997_000_000_000;
const FRESH_DELAY_MS = 10_000;
const STAGING_TTL_MS = 3_600_000;
const LEGACY_TURN = "t-failed-legacy";

type Kind = "draft" | "mark";
type TerminalFormat = "object" | "legacy-string";

async function recoverSameInputMatrix(kind: Kind, format: TerminalFormat): Promise<void> {
  const archiveRoot = mkdtempSync(join(tmpdir(), `sw-r221-r4-${kind}-${format}-`));
  let now = T0;
  const h = await createQaHarness({
    archiveRoot,
    now: () => now,
    stagingTtlMs: STAGING_TTL_MS,
    recoverySweepMs: 0,
    retryDelaysMs: [3_600_000],
  });
  try {
    const oldInput = kind === "draft" ? validCardInput({ title: "同输入旧孤儿" }) : { title: "同输入旧标记" };
    // Old null-attributed orphan at T0.
    await h.turnBefore("a1", null);
    assert.equal((await (kind === "draft" ? h.requestChoices("a1", oldInput) : h.requestMark("a1", oldInput))).ok, true);
    let staged = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!;
    const oldItem: any = kind === "draft" ? staged.drafts[0]! : staged.marks[0]!;
    const oldId: string = kind === "draft" ? oldItem.cardId : oldItem.markId;
    assert.equal(oldItem.turnId, null);
    assert.equal(oldItem.createdAt, T0);

    // Fresh SAME inputKey null draft/mark at T0+10s while old orphan is still staged.
    now += FRESH_DELAY_MS;
    assert.equal((await (kind === "draft" ? h.requestChoices("a1", oldInput) : h.requestMark("a1", oldInput))).ok, true);
    staged = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!;
    const items: any[] = kind === "draft" ? staged.drafts : staged.marks;
    const oldNow: any = items.find(item => (kind === "draft" ? item.cardId : item.markId) === oldId)!;
    const freshItem: any = items.find(item => (kind === "draft" ? item.cardId : item.markId) !== oldId)!;
    const freshId: string = kind === "draft" ? freshItem.cardId : freshItem.markId;
    assert.equal(freshItem.turnId, null);
    assert.equal(freshItem.createdAt, T0 + FRESH_DELAY_MS);
    assert.equal(freshItem.inputKey, oldNow.inputKey, "old orphan and fresh item must share exact inputKey");

    // Seed terminal memory in either frozen object snapshot or legacy plain-string format.
    const archive = new QaArchive(archiveRoot);
    const terminalTurns = format === "object"
      ? { [LEGACY_TURN]: { outcome: "failed", draftIds: kind === "draft" ? [oldId] : [], markIds: kind === "mark" ? [oldId] : [] } }
      : { [LEGACY_TURN]: "failed" };
    await archive.saveJournal("a1", {
      version: 1,
      agentId: "a1",
      baselineEstablished: true,
      activeTurnId: null,
      pendingTurns: [],
      terminalTurns,
      updatedAt: T0,
    } as any);
    const oldCall = kind === "draft"
      ? toolEntry(LEGACY_TURN, 2, oldInput, { callId: "call-r4-same-input", status: "completed", error: null })
      : markToolEntry(LEGACY_TURN, 2, oldInput, { callId: "call-r4-same-input", status: "completed", error: null });
    h.paseo.setTimeline("a1", [
      userEntry(LEGACY_TURN, 1, "旧失败回合原文"),
      oldCall,
      assistantEntry(LEGACY_TURN, 3, "旧失败回合正文"),
    ]);

    // Pass 1: unique terminal finalization may remove only the old orphan c-1/qm-1.
    await h.qa.recoverAll();
    let meta = h.paseo.metadataOf("a1");
    let after = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    if (kind === "draft") {
      assert.deepEqual(after?.drafts.map(d => d.cardId), [freshId], "pass1 must keep fresh same-input draft c-2");
      assert.equal(after?.drafts[0]?.createdAt, T0 + FRESH_DELAY_MS);
      assert.equal(after?.drafts[0]?.turnId, null);
    } else {
      assert.deepEqual(after?.marks.map(m => m.markId), [freshId], "pass1 must keep fresh same-input mark qm-2");
      assert.equal(after?.marks[0]?.createdAt, T0 + FRESH_DELAY_MS);
      assert.equal(after?.marks[0]?.turnId, null);
    }
    assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, "ignored legacy turn creates zero topics");
    let accounted = await archive.isTurnAccounted("a1", LEGACY_TURN);
    assert.equal(accounted.ignored, true, "pass1 finalizes ignored once");
    assert.equal(accounted.committed, false);
    let journal = await archive.loadJournal("a1");
    assert.equal(journal?.terminalTurns?.[LEGACY_TURN], undefined, "pass1 clears terminalTurns record");
    assert.equal(Object.keys(journal?.terminalTurns ?? {}).length, 0);

    // Pass 2: settled old turn must have exited candidate pool; fresh same-input c-2/qm-2 survives.
    await h.qa.recoverAll();
    meta = h.paseo.metadataOf("a1");
    after = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    if (kind === "draft") {
      assert.deepEqual(after?.drafts.map(d => d.cardId), [freshId], "pass2 must NOT re-pair fresh same-input draft c-2 to already-ignored old turn");
      assert.equal(after?.drafts[0]?.turnId, null);
    } else {
      assert.deepEqual(after?.marks.map(m => m.markId), [freshId], "pass2 must NOT re-pair fresh same-input mark qm-2 to already-ignored old turn");
      assert.equal(after?.marks[0]?.turnId, null);
    }
    assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, "second recovery still fabricates no topics");
    accounted = await archive.isTurnAccounted("a1", LEGACY_TURN);
    assert.equal(accounted.ignored, true, "ignored accounting stable across pass2");
    assert.equal(accounted.committed, false);
    journal = await archive.loadJournal("a1");
    assert.equal(Object.keys(journal?.terminalTurns ?? {}).length, 0, "terminalTurns stays empty after pass2");
  } finally {
    await h.dispose().catch(() => {});
    rmSync(archiveRoot, { recursive: true, force: true });
  }
}

test("R221 R4-M01 冻结对象快照 × 相同inputKey draft：连续两轮 recoverAll 仅清旧 c-1，新鲜同输入 c-2 在两轮后仍完好", async () => {
  await recoverSameInputMatrix("draft", "object");
});

test("R221 R4-M01 冻结对象快照 × 相同inputKey mark：连续两轮 recoverAll 仅清旧 qm-1，新鲜同输入 qm-2 在两轮后仍完好", async () => {
  await recoverSameInputMatrix("mark", "object");
});

test("R221 R4-M01 旧字符串终态 × 相同inputKey draft：连续两轮 recoverAll 首轮仅清旧 c-1 并清terminalTurns，次轮新鲜同输入 c-2 仍完好", async () => {
  await recoverSameInputMatrix("draft", "legacy-string");
});

test("R221 R4-M01 旧字符串终态 × 相同inputKey mark：连续两轮 recoverAll 首轮仅清旧 qm-1 并清terminalTurns，次轮新鲜同输入 qm-2 仍完好", async () => {
  await recoverSameInputMatrix("mark", "legacy-string");
});

test("R221 R4-M01 已ignored且无terminal旧回合退出候选池：超TTL旧null孤儿由cleanupExpired清理，未超TTL同输入新鲜c-2保留", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r221-r4-expired-ignored-"));
  let now = T0;
  const h = await createQaHarness({
    archiveRoot,
    now: () => now,
    stagingTtlMs: STAGING_TTL_MS,
    recoverySweepMs: 0,
    retryDelaysMs: [3_600_000],
  });
  try {
    const sharedInput = validCardInput({ title: "已结案旧回合下同输入孤儿" });
    await h.turnBefore("a1", null);
    assert.equal((await h.requestChoices("a1", sharedInput)).ok, true);
    now += FRESH_DELAY_MS;
    assert.equal((await h.requestChoices("a1", sharedInput)).ok, true);
    const staged = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!;
    const oldDraft = staged.drafts.find(d => d.createdAt === T0)!;
    const freshDraft = staged.drafts.find(d => d.createdAt === T0 + FRESH_DELAY_MS)!;
    assert.equal(oldDraft.turnId, null);
    assert.equal(freshDraft.turnId, null);
    assert.equal(oldDraft.inputKey, freshDraft.inputKey);

    const archive = new QaArchive(archiveRoot);
    await archive.markIgnored("a1", LEGACY_TURN);
    // No terminalTurns record: already settled ignored turn. Advance so old orphan expires but fresh c-2 stays under TTL.
    now = T0 + STAGING_TTL_MS + 5_000;
    assert.ok(now - oldDraft.createdAt >= STAGING_TTL_MS);
    assert.ok(now - freshDraft.createdAt < STAGING_TTL_MS);
    h.paseo.setTimeline("a1", [
      userEntry(LEGACY_TURN, 1, "已结案旧回合原文"),
      toolEntry(LEGACY_TURN, 2, sharedInput, { callId: "call-r4-expired", status: "completed", error: null }),
      assistantEntry(LEGACY_TURN, 3, "已结案旧回合正文"),
    ]);

    await h.qa.recoverAll();
    const meta = h.paseo.metadataOf("a1");
    const after = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.deepEqual(after?.drafts.map(d => d.cardId), [freshDraft.cardId], "only expired old orphan cleaned via cleanupExpired; under-TTL fresh same-input c-2 preserved");
    assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, "ignored old turn fabricates zero topics");
    const accounted = await archive.isTurnAccounted("a1", LEGACY_TURN);
    assert.equal(accounted.ignored, true);
    assert.equal(accounted.committed, false);
    const journal = await archive.loadJournal("a1");
    assert.equal(Object.keys(journal?.terminalTurns ?? {}).length, 0, "no terminalTurns record for settled ignored turn");
  } finally {
    await h.dispose().catch(() => {});
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});
