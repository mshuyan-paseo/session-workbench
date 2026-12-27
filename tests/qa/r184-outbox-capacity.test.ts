import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness, sleep } from "./helpers.ts";
import {
  QA_TOPICS_METADATA_KEY, QA_LIMITS, deriveReview,
} from "../../shared/qa-contract.ts";

const QA_STATE_METADATA_KEY = "session-workbench-qa-state";

test("R184-r 私有状态/outbox 写前字节上限：合法大文本+恢复快照连续入队到容量边界必须同步 CAPACITY 零写入拒绝，已受理任务仍可读并按 FIFO 全部 sent", async () => {
  let now = 2_550_000_000_000;
  const gateControl: { release?: () => void } = {};
  const h = await createQaHarness({ now: () => now, queueSendTimeoutMs: 120_000, queueRetryDelaysMs: [3_600_000] });
  try {
    const T = now + 100;
    // One pure unread topic: each accepted batch consumes it and appends a legitimate large text job + raw recovery.
    const dirty: any = {
      version: 1, agentId: "a1", revision: 1, nextSeq: 1, archivedAt: null, updatedAt: T, readUpToSeq: 0,
      topics: {
        "qa-1": {
          topicId: "qa-1", seq: 1, entrySeq: 1, title: "容量上限回归", createdAt: T - 10, updatedAt: T - 2,
          settledAt: null, revision: 1, unreadAssistant: true, awaiting: null, turnCount: 1, turnIds: ["t-cap"],
          lastAssistantTurnId: "t-cap", cardBindings: [],
        },
      },
      review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    };
    dirty.review = deriveReview(dirty, T, 1);
    h.paseo.ensure("a1").metadata[QA_TOPICS_METADATA_KEY] = dirty;
    const gate = new Promise<void>(resolve => { gateControl.release = resolve; });
    let sendCalls = 0;
    const sentPayloads: string[] = [];
    h.paseo.setSendImpl(async (_agentId: string, text: string) => {
      sendCalls += 1;
      sentPayloads.push(text);
      await gate;
    });

    const accepted: Array<{ messageId: string; text: string }> = [];
    let rejected: any = null;
    for (let i = 0; i < 12; i += 1) {
      now += 1;
      const text = `合法大文本容量回归-${i}-` + "中".repeat(30_000);
      const result = await h.callControl({
        agentId: "a1", action: "submit_batch", cards: [], text, consumeUnreadUpToSeq: 1, recovery: { followText: text },
      });
      if (result.ok) {
        accepted.push({ messageId: result.messageId, text });
        continue;
      }
      rejected = result;
      break;
    }
    assert.ok(accepted.length >= 1, `at least one legitimate large job must be accepted before the byte boundary (accepted=${accepted.length})`);
    assert.ok(rejected, "the unbounded acceptance loop must hit the write-side byte capacity guard");
    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    assert.equal(rejected.code, "CAPACITY", `over-limit batch must be synchronously rejected as CAPACITY, got ${JSON.stringify(rejected)}`);

    const raw = h.paseo.ensure("a1").metadata;
    const persistedState = raw[QA_STATE_METADATA_KEY] as any;
    assert.ok(persistedState, "accepted jobs persisted a readable private state document");
    assert.equal(persistedState.agentId, "a1");
    assert.equal(persistedState.outbox.jobs.length, accepted.length, "rejected batch performed zero write (no phantom job)");
    assert.ok(persistedState.outbox.jobs.every((job: any) => job.status === "queued"), "FIFO head is held pending; all accepted jobs wait queued");
    assert.deepEqual(persistedState.outbox.jobs.map((job: any) => job.messageId), accepted.map(job => job.messageId), "accepted IDs persisted verbatim in FIFO order");
    assert.deepEqual(persistedState.outbox.jobs.map((job: any) => job.queuedPayloadText), accepted.map(job => job.text), "exact wire bytes for every accepted job");
    assert.deepEqual(persistedState.outbox.jobs.map((job: any) => job.recovery.followText), accepted.map(job => job.text), "recovery snapshots preserved within readable bounds");
    const persistedOutboxBytes = Buffer.byteLength(JSON.stringify(persistedState.outbox), "utf8");
    const persistedStateBytes = Buffer.byteLength(JSON.stringify(persistedState), "utf8");
    assert.ok(persistedOutboxBytes <= QA_LIMITS.maxOutboxBytes, `persisted outbox ${persistedOutboxBytes} must stay within strict reader limit ${QA_LIMITS.maxOutboxBytes}`);
    assert.ok(persistedStateBytes <= QA_LIMITS.maxStateBytes, `persisted state ${persistedStateBytes} must stay within strict reader limit ${QA_LIMITS.maxStateBytes}`);
    const admissionReserve = accepted.length * 512 + 1024;
    assert.ok(persistedOutboxBytes + admissionReserve <= QA_LIMITS.maxOutboxBytes, "admitted outbox keeps reserved terminal/retry metadata headroom");
    assert.ok(persistedStateBytes + admissionReserve <= QA_LIMITS.maxStateBytes, "admitted state keeps reserved terminal/retry metadata headroom");

    // Foreground reads still work immediately after rejection: the metadata was never made unreadable.
    const readableWhileQueued = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(readableWhileQueued.ok, true, `get_topic must stay readable after capacity rejection: ${JSON.stringify(readableWhileQueued)}`);

    // Release the held first delivery: every previously accepted job drains in FIFO order under the same byte limits.
    gateControl.release?.();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const state = h.paseo.ensure("a1").metadata[QA_STATE_METADATA_KEY] as any;
      if (state?.outbox?.jobs?.length === accepted.length && state.outbox.jobs.every((job: any) => job.status === "sent")) break;
      await sleep(10);
    }
    assert.equal(sendCalls, accepted.length, "all and only accepted jobs invoked host send exactly once");
    assert.deepEqual(sentPayloads, accepted.map(job => job.text), "host saw the original payload bytes in strict FIFO order");
    const drainedState = h.paseo.ensure("a1").metadata[QA_STATE_METADATA_KEY] as any;
    assert.equal(drainedState.outbox.jobs.length, accepted.length, "bounded history retains every accepted job");
    assert.ok(drainedState.outbox.jobs.every((job: any) => job.status === "sent"));
    const drainedOutboxBytes = Buffer.byteLength(JSON.stringify(drainedState.outbox), "utf8");
    const drainedStateBytes = Buffer.byteLength(JSON.stringify(drainedState), "utf8");
    assert.ok(drainedOutboxBytes <= QA_LIMITS.maxOutboxBytes, `terminal sent metadata ${drainedOutboxBytes} stays readable <= ${QA_LIMITS.maxOutboxBytes}`);
    assert.ok(drainedStateBytes <= QA_LIMITS.maxStateBytes, `terminal state ${drainedStateBytes} stays readable <= ${QA_LIMITS.maxStateBytes}`);
    const readableAfterDrain = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(readableAfterDrain.ok, true, `get_topic remains readable after terminal writes: ${JSON.stringify(readableAfterDrain)}`);
  } finally {
    gateControl.release?.();
    await h.dispose();
  }
});
