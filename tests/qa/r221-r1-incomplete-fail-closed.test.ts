import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQaHarness, validCardInput, rawEntry, toolEntry, markToolEntry } from "./helpers.ts";
import { QA_STAGED_METADATA_KEY, QA_TOPICS_METADATA_KEY, parseQaStagedDocStrict } from "../../shared/qa-contract.ts";
import { QaArchive } from "../../server/qa/archive.ts";

const NOW = 2_990_000_000_000;

function overrideTimeline(h: Awaited<ReturnType<typeof createQaHarness>>, agentId: string, timeline: Record<string, unknown>): void {
  const originalRef = h.paseo.api.agents.ref.bind(h.paseo.api.agents);
  h.paseo.api.agents.ref = ((id: string) => {
    const real = originalRef(id);
    if (id !== agentId) return real;
    return { ...real, timeline: { ...real.timeline, ...timeline } };
  }) as typeof h.paseo.api.agents.ref;
}

function seedExpiredNullDraft(archiveRoot: string) {
  return createQaHarness({
    archiveRoot,
    now: () => NOW,
    stagingTtlMs: 50,
    recoverySweepMs: 0,
    retryDelaysMs: [3_600_000],
  });
}

test("R221 R1 MF-01 recoverNullDrafts：timeline 抛错/malformed/error/cursor_stuck 任何不可用或不完整都 fail-closed 保留过期 null 草稿，绝不 cleanupExpired", async () => {
  const cases: Array<{ name: string; timeline: Record<string, unknown> }> = [
    { name: "throw", timeline: { refetch: async () => { throw new Error("timeline transport unavailable"); } } },
    { name: "malformed", timeline: { refetch: async () => ({ entries: "not-an-array", hasOlder: false, error: null }) } },
    { name: "error_cursor_stuck", timeline: { refetch: async () => ({ error: "cursor_stuck" }) } },
    { name: "cursor_stuck_loop", timeline: { refetch: async () => ({ entries: [rawEntry("t-stuck", 1, { type: "reasoning", text: "r" })], hasOlder: true, startCursor: { epoch: "e", seq: 1 }, error: null }) } },
  ];
  for (const entry of cases) {
    const archiveRoot = mkdtempSync(join(tmpdir(), `sw-r221-r1-mf01-${entry.name}-`));
    const first = await seedExpiredNullDraft(archiveRoot);
    let expired: Awaited<ReturnType<typeof createQaHarness>> | undefined;
    try {
      first.paseo.ensure("a1");
      const input = validCardInput({ title: `过期 null 草稿 ${entry.name}` });
      assert.equal((await first.requestChoices("a1", input)).ok, true);
      const before = parseQaStagedDocStrict(first.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1");
      assert.equal(before?.drafts.length, 1, `${entry.name}: precondition null draft`);
      assert.equal(before?.drafts[0]!.turnId, null);
      overrideTimeline(first, "a1", entry.timeline);
      // Virtual clock beyond TTL: old code converted these failures to null and ran destructive cleanupExpired.
      expired = await createQaHarness({
        archiveRoot,
        paseo: first.paseo,
        now: () => NOW + 500,
        stagingTtlMs: 50,
        recoverySweepMs: 0,
        retryDelaysMs: [3_600_000],
      });
      await expired.qa.recoverAll();
      const after = parseQaStagedDocStrict(first.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1");
      assert.equal(after?.drafts.length, 1, `${entry.name}: incomplete/unavailable scan must preserve the expired null draft (no TTL cleanup)`);
      assert.equal(after?.drafts[0]!.cardId, "c-1", `${entry.name}: exact staged draft kept for later repair`);
      assert.equal(first.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined, `${entry.name}: never fabricate or commit from unknown evidence`);
    } finally {
      await expired?.dispose().catch(() => {});
      await first.dispose().catch(() => {});
      rmSync(archiveRoot, { recursive: true, force: true });
    }
  }
});

test("R221 R1 MF-02 attemptFinalize：failed/canceled 遇 cursor_stuck 等非预算不完整读取一律保留暂存卡与标记，绝不 discardDraftsForTurn 或 markIgnored", async () => {
  for (const outcomeKind of ["failed", "canceled"] as const) {
    const archiveRoot = mkdtempSync(join(tmpdir(), `sw-r221-r1-mf02-${outcomeKind}-`));
    const h = await createQaHarness({
      archiveRoot,
      now: () => NOW,
      recoverySweepMs: 0,
      retryDelaysMs: [3_600_000],
    });
    try {
      const turnId = `t-r1-mf02-${outcomeKind}`;
      const cardInput = validCardInput({ title: "终态不可丢卡" });
      const markInput = { title: "终态不可丢标记" };
      h.startTurn("a1", turnId);
      await h.turnBefore("a1", turnId);
      assert.equal((await h.requestChoices("a1", cardInput)).ok, true);
      assert.equal((await h.requestMark("a1", markInput)).ok, true);
      const before = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1");
      assert.equal(before?.drafts.length, 1);
      assert.equal(before?.marks.length, 1);
      h.endTurn("a1");
      const onePage = [
        rawEntry(turnId, 1, { type: "user_message", text: "用户原始问题" }),
        toolEntry(turnId, 2, cardInput, { callId: "call-mf02-card", status: "completed", error: null }),
        markToolEntry(turnId, 3, markInput, { callId: "call-mf02-mark" }),
      ];
      // A malformed cursor loop: first page looks usable, the next page never advances -> cursor_stuck,
      // which is NOT in the old budget-only whitelist and therefore previously fell into terminal cleanup.
      overrideTimeline(h, "a1", {
        refetch: async () => ({ entries: onePage, hasOlder: true, startCursor: { epoch: "e-stuck", seq: 1 }, error: null }),
      });
      await h.turnAfter("a1", turnId, { kind: outcomeKind });
      const meta = h.paseo.metadataOf("a1");
      const after = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
      assert.equal(after?.drafts.length, 1, `${outcomeKind}: cursor_stuck must preserve staged draft for later authoritative read`);
      assert.equal(after?.marks.length, 1, `${outcomeKind}: cursor_stuck must preserve staged mark`);
      assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, `${outcomeKind}: no QA topic from incomplete evidence`);
      const accounted = await new QaArchive(archiveRoot).isTurnAccounted("a1", turnId);
      assert.equal(accounted.ignored, false, `${outcomeKind}: incomplete evidence must never archive.markIgnored`);
      assert.equal(accounted.committed, false, `${outcomeKind}: incomplete evidence must never mark committed`);
    } finally {
      await h.dispose().catch(() => {});
      rmSync(archiveRoot, { recursive: true, force: true });
    }
  }
});
