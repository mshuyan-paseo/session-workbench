import test from "node:test";
import assert from "node:assert/strict";
import { probeChoiceTimelineDelivery } from "../../server/choices/delivery-probe.ts";
import { ChoiceService } from "../../server/choices/service.ts";
import { ChoiceStore } from "../../server/choices/store.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { lookupContinuationOutcome } from "../../server/goal/delivery.ts";
import { choiceSubmitMessageId, type ChoicesDoc } from "../../shared/choices.ts";
import { createFakePaseo } from "./helpers.ts";
import { createBoundedTimeline } from "../shared/r221-faithful-host.ts";

const BIG = "x".repeat(300 * 1024);

function largeRows(userMessageId: string, count = 25) {
  const entries: any[] = [{
    turnId: "t-long", seqStart: 1,
    item: { type: "user_message", text: "确定消息回执", messageId: userMessageId, clientMessageId: userMessageId },
  }];
  for (let i = 0; i < count; i += 1) {
    entries.push({
      turnId: "t-long", seqStart: 2 + i,
      item: { type: "tool_call", callId: `call-big-${i}`, status: "completed", error: null, detail: { type: "unknown", input: {}, output: `${BIG}${i}` } },
    });
  }
  return entries;
}

function seededPendingDoc(agentId: string): ChoicesDoc {
  const now = Date.now();
  const cardId = "c-1";
  const messageId = choiceSubmitMessageId(agentId, cardId);
  return {
    version: 1,
    agentId,
    nextSeq: 2,
    archivedAt: null,
    updatedAt: now,
    cards: {
      [cardId]: {
        cardId,
        inputKey: "r221-key",
        title: "R221 送达核对",
        mode: "multi",
        allowNote: false,
        groups: [],
        items: [{ id: "opt-a", label: "A" }, { id: "opt-b", label: "B" }],
        actions: [{ id: "send_selected", label: "确认", kind: "primary", submitsSelections: true }],
        createdAt: now - 1000,
        expiresAt: now + 3_600_000,
        submission: {
          action: "send_selected",
          selectedIds: ["opt-a"],
          note: "保留原说明",
          messageId,
          submittedAt: now - 500,
          delivery: "pending",
          sendFailed: false,
        },
        resolved: null,
      },
    },
  } as ChoicesDoc;
}

test("R221 D-C5 确认卡送达核对：大字节历史跨页累计预算可找到旧 accepted 回执，不因 20 页旧上限误判 page_limit", async () => {
  const bounded = createBoundedTimeline(largeRows("m-target"), { pages: true });
  const api: any = {
    agents: {
      ref() { return { timeline: bounded.timeline, queue: { async list() { return { items: [] }; } } }; },
    },
  };
  const result = await probeChoiceTimelineDelivery(api, "a1", "m-target");
  assert.equal(result.status, "delivered", JSON.stringify(result));
  assert.ok(bounded.stats.pagesCalls >= 1, "probe prefers 0.23 pages() iterator");
});

test("R221 D-C5 目标续跑/提醒送达核对：大字节历史跨页找到已入回合消息，不再 unknown 导致假失败/重复尝试", async () => {
  const bounded = createBoundedTimeline(largeRows("m-goal"), { pages: true });
  const api: any = {
    agents: {
      ref() { return { timeline: bounded.timeline, queue: { async list() { return { items: [] }; } } }; },
    },
  };
  const outcome = await lookupContinuationOutcome(api, "a1", "m-goal");
  assert.equal(outcome, "delivered");
  assert.ok(bounded.stats.pagesCalls >= 1, "goal delivery lookup prefers pages()");
});

test("R221 D-C5 多选卡片恢复遇 page_limit/截断 unknown：不得 markFailed 制造假失败，保留 pending 待核对并标明原因", async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededPendingDoc("a1"));
  const tx = new MetadataTransactionManager(paseo.api.agents as any);
  const store = new ChoiceStore(paseo.api.agents as any, tx);
  let sendCalls = 0;
  const service = new ChoiceService(store, {
    send: async () => { sendCalls += 1; },
    sendTimeoutMs: 1000,
    probeDelivery: async () => ({ status: "unknown", reason: "page_limit", error: new Error("时间线历史超过核对页/字节上限") }),
  } as any);
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  try {
    await service.recoverAgent("a1");
    const persisted = paseo.readDoc("a1")!.cards["c-1"]!.submission!;
    assert.equal((persisted as any).delivery, "pending", "unknown page_limit must keep pending for a later authoritative check");
    assert.equal(persisted.sendFailed, false, "must not be rolled into a user-visible failed state");
    assert.equal(sendCalls, 0, "must not blindly resend while status is unknown");
    assert.equal(warnings.some(line => line.includes("page_limit")), true, `reason should be identified in bounded logs: ${warnings.join(" | ")}`);
  } finally {
    console.warn = originalWarn;
    await service.dispose();
    await tx.dispose();
  }
});

test("R221 D-C5 多选卡片发送不确定且核对 page_limit：保留待核对 pending，绝不伪失败", async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededPendingDoc("a1"));
  const tx = new MetadataTransactionManager(paseo.api.agents as any);
  const store = new ChoiceStore(paseo.api.agents as any, tx);
  // Prepare a fresh submittable card (no submission) to exercise deliverAndFinalize uncertainty.
  const doc = structuredClone(paseo.readDoc("a1")!);
  doc.cards["c-1"]!.submission = null;
  paseo.seedDoc("a1", doc);
  const service = new ChoiceService(store, {
    send: async () => { throw new Error("agent_request_outcome_unknown"); },
    sendTimeoutMs: 1000,
    probeDelivery: async () => ({ status: "unknown", reason: "page_limit", error: new Error("核对预算截断") }),
  } as any);
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const out = await service.submit("a1", "c-1", "send_selected", ["opt-a"], "说明");
    assert.notEqual(out.state, "send_failed", "budget unknown after uncertain send is not a deterministic failure");
    const persisted = paseo.readDoc("a1")!.cards["c-1"]!.submission!;
    assert.equal((persisted as any).delivery, "pending");
    assert.equal(persisted.sendFailed, false);
  } finally {
    console.warn = originalWarn;
    await service.dispose();
    await tx.dispose();
  }
});
