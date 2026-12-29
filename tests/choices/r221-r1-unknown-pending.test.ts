import test from "node:test";
import assert from "node:assert/strict";
import { ChoiceService } from "../../server/choices/service.ts";
import { ChoiceStore } from "../../server/choices/store.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { choiceSubmitMessageId, type ChoicesDoc } from "../../shared/choices.ts";
import { createFakePaseo } from "./helpers.ts";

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
        inputKey: "r221-r1-key",
        title: "R221 R1 未知核对不伪失败",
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

test("R221 R1 MF-03 ChoiceService：delivery-probe 任意 unknown(malformed/queue_error/unavailable) 一律保留 pending 可重试，绝不 markFailed/send_failed", async () => {
  for (const reason of ["malformed", "queue_error", "unavailable"] as const) {
    // A) Pending recovery must keep the durable pending submission and never turn unknown into a failure.
    {
      const paseo = createFakePaseo();
      paseo.seedDoc("a1", seededPendingDoc("a1"));
      const tx = new MetadataTransactionManager(paseo.api.agents as any);
      const store = new ChoiceStore(paseo.api.agents as any, tx);
      let sendCalls = 0;
      const warnings: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
      const service = new ChoiceService(store, {
        send: async () => { sendCalls += 1; },
        sendTimeoutMs: 1000,
        probeDelivery: async () => ({ status: "unknown", reason, error: new Error(`核对未知 ${reason}`) }),
      } as any);
      try {
        await service.recoverAgent("a1");
        const persisted = paseo.readDoc("a1")!.cards["c-1"]!.submission!;
        assert.equal((persisted as any).delivery, "pending", `recover unknown(${reason}) must remain pending`);
        assert.equal(persisted.sendFailed, false, `recover unknown(${reason}) must not set sendFailed`);
        assert.equal(sendCalls, 0, `recover unknown(${reason}) must not blindly resend`);
        const views = await service.getCards("a1");
        assert.notEqual(views[0]!.state, "send_failed", `recover unknown(${reason}) view must not be send_failed`);
        assert.equal(warnings.some(line => line.includes("待核对") && line.includes(reason)), true, `reason ${reason} should be recorded: ${warnings.join(" | ")}`);
      } finally {
        console.warn = originalWarn;
        await service.dispose();
        await tx.dispose();
      }
    }
    // B) Uncertain send outcome followed by an unknown probe must also stay pending (no false failure).
    {
      const paseo = createFakePaseo();
      paseo.seedDoc("a1", seededPendingDoc("a1"));
      const doc = structuredClone(paseo.readDoc("a1")!);
      doc.cards["c-1"]!.submission = null;
      paseo.seedDoc("a1", doc);
      const tx = new MetadataTransactionManager(paseo.api.agents as any);
      const store = new ChoiceStore(paseo.api.agents as any, tx);
      let sendCalls = 0;
      const warnings: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
      const service = new ChoiceService(store, {
        send: async () => { sendCalls += 1; throw new Error("agent_request_outcome_unknown"); },
        sendTimeoutMs: 1000,
        probeDelivery: async () => ({ status: "unknown", reason, error: new Error(`核对未知 ${reason}`) }),
      } as any);
      try {
        const out = await service.submit("a1", "c-1", "send_selected", ["opt-a"], "说明");
        assert.notEqual(out.state, "send_failed", `uncertain send + unknown(${reason}) must not be send_failed`);
        const persisted = paseo.readDoc("a1")!.cards["c-1"]!.submission!;
        assert.equal((persisted as any).delivery, "pending", `uncertain send + unknown(${reason}) must remain pending`);
        assert.equal(persisted.sendFailed, false, `uncertain send + unknown(${reason}) must not set sendFailed`);
        assert.equal(sendCalls, 1, `unknown(${reason}) must not trigger a second blind send`);
        assert.equal(warnings.some(line => line.includes("待核对") && line.includes(reason)), true, `reason ${reason} should be recorded: ${warnings.join(" | ")}`);
      } finally {
        console.warn = originalWarn;
        await service.dispose();
        await tx.dispose();
      }
    }
  }
});
