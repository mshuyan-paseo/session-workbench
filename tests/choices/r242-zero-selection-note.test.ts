/**
 * R242：单选/多选卡片支持零勾选仅填非空补充说明直接提交。
 * 服务端唯一校验口径覆盖三处提交入口：单卡 submit、直接批量 submitBatch、生产排队批量 enqueueBatch。
 * 约束：allowNote=false 时硬传 note 不得绕过；双空必须拦截；single 互斥上限与非法 ID 拦截不变；text 语义不变。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createFakePaseo } from "./helpers.ts";
import { CHOICES_METADATA_KEY, choiceDeliveryOf, deriveChoiceCardView, type ChoiceAction, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices.ts";
import { ChoiceStore } from "../../server/choices/store.ts";
import { ChoiceService } from "../../server/choices/service.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { deriveTimelineChoiceSummary } from "../../client/choices/timeline-summary.ts";

const NOW = Date.now();

function makeCard(cardId: string, over: Partial<StoredChoiceCard> & { title?: string } = {}): StoredChoiceCard {
  const mode = over.mode ?? "multi";
  const actions: ChoiceAction[] = over.actions ?? [
    { id: "confirm", label: "确认并提交", kind: "primary", submitsSelections: true },
    { id: "later", label: "暂不决定", kind: "secondary", submitsSelections: false },
  ];
  return {
    cardId, inputKey: `r242-${cardId}`, title: over.title ?? `R242 卡片 ${cardId}`,
    mode, allowNote: over.allowNote ?? (mode === "text"),
    groups: [], items: over.items ?? [{ id: "opt-a", label: "选项 A" }, { id: "opt-b", label: "选项 B" }],
    actions, createdAt: NOW - 1000, expiresAt: NOW + 3_600_000, submission: null, resolved: null,
    ...over,
  } as StoredChoiceCard;
}

function seedDoc(cards: StoredChoiceCard[]): ChoicesDoc {
  return {
    version: 1, agentId: "a1", nextSeq: cards.length + 1, archivedAt: null, updatedAt: NOW,
    cards: Object.fromEntries(cards.map(card => [card.cardId, card])),
  };
}

interface SentMessage { agentId: string; text: string; messageId?: string; activeTurnBehavior?: string }

function serviceFor(cards: StoredChoiceCard[], sendImpl?: (agentId: string, text: string, options: { messageId: string; activeTurnBehavior: string; images?: unknown }) => Promise<void>) {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seedDoc(cards));
  const tx = new MetadataTransactionManager(paseo.api.agents);
  const sent: SentMessage[] = [];
  const store = new ChoiceStore(paseo.api.agents, tx);
  const service = new ChoiceService(store, {
    send: async (agentId, text, options) => {
      sent.push({ agentId, text, messageId: options.messageId, activeTurnBehavior: options.activeTurnBehavior });
      if (sendImpl) await sendImpl(agentId, text, options);
    },
  });
  return {
    paseo, tx, store, service, sent,
    async dispose() { await tx.dispose(); },
  };
}

function parsePayloads(text: string): any[] {
  const out: any[] = [];
  const re = /<session-workbench-choices submitted>\n([^\n]+)\n<\/session-workbench-choices>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) out.push(JSON.parse(match[1]!));
  return out;
}

test("R242 服务端单卡 submit：single 零勾选 + 非空 note 两阶段落盘发送、围栏载荷/回执闭环、幂等重试不重发", async () => {
  const note = "  我想按自己的方案先小范围试运行  ";
  const clean = note.trim();
  let releaseSend!: () => void;
  const gate = new Promise<void>(resolve => { releaseSend = resolve; });
  let sendStarted!: () => void;
  const started = new Promise<void>(resolve => { sendStarted = resolve; });
  let pendingSnapshot: any = null;
  const h = serviceFor([makeCard("c-1", { mode: "single", allowNote: true })], async () => {
    // 两阶段阶段一：send 尚未成功返回前，submission 已落盘 delivery:"pending" 且保留零勾选与 note。
    const pendingDoc = h.paseo.readDoc("a1")!;
    pendingSnapshot = structuredClone(pendingDoc.cards["c-1"]!.submission);
    sendStarted();
    await gate;
  });
  try {
    const pendingView = h.service.submit("a1", "c-1", "confirm", [], note);
    await started;
    assert.ok(pendingSnapshot, "阶段一必须先落盘 pending");
    assert.equal(pendingSnapshot.delivery, "pending");
    assert.equal(pendingSnapshot.sendFailed, false);
    assert.deepEqual(pendingSnapshot.selectedIds, []);
    assert.equal(pendingSnapshot.note, clean, "note 规范化 trim 后保留");
    assert.equal(pendingSnapshot.messageId, "session-workbench:choices:a1:c-1");
    assert.equal(h.sent.length, 1, "阶段一落盘后阶段二才发起唯一一次 send");
    releaseSend();
    const view = await pendingView;
    assert.equal(view.state, "submitted");
    assert.equal(view.submission?.action, "confirm");
    assert.deepEqual(view.submission?.selectedIds, []);
    assert.equal(view.submission?.note, clean);

    const stored = h.paseo.readDoc("a1")!.cards["c-1"]!;
    assert.equal(choiceDeliveryOf(stored.submission!), "sent");
    assert.equal(stored.submission!.sendFailed, false);
    assert.deepEqual(stored.submission!.selectedIds, []);
    assert.equal(stored.submission!.note, clean);

    assert.equal(h.sent.length, 1);
    const sent = h.sent[0]!;
    assert.equal(sent.activeTurnBehavior, "queue");
    assert.equal(sent.messageId, "session-workbench:choices:a1:c-1");
    assert.ok(sent.text.startsWith("<session-workbench-choices submitted>\n"));
    assert.ok(sent.text.includes("\n</session-workbench-choices>\n"));
    const payloads = parsePayloads(sent.text);
    assert.equal(payloads.length, 1);
    assert.deepEqual(
      { cardId: payloads[0].cardId, action: payloads[0].action, selectedIds: payloads[0].selectedIds, note: payloads[0].note, messageId: payloads[0].messageId },
      { cardId: "c-1", action: "confirm", selectedIds: [], note: clean, messageId: "session-workbench:choices:a1:c-1" },
    );

    // timeline-summary 回执：零勾选但非空 note 时展示补充说明原文，绝不误显示动作名或空白。
    const receipt = deriveTimelineChoiceSummary(deriveChoiceCardView(stored, Date.now(), false));
    assert.deepEqual(receipt, { kind: "receipt", text: `✓ 已提交：${clean}` });

    // 幂等重试：同卡已 sent 直接短路，不再外发第二条。
    const again = await h.service.submit("a1", "c-1", "confirm", [], note);
    assert.equal(again.state, "submitted");
    assert.deepEqual(again.submission?.selectedIds, []);
    assert.equal(again.submission?.note, clean);
    assert.equal(h.sent.length, 1, "已送达后的重复提交必须幂等零外发");
  } finally { await h.dispose(); }
});

test("R242 服务端单卡 submit：multi 零勾选 + note 放行；send_failed 后同载荷重试沿用原 messageId", async () => {
  const note = "都不合适，请按我的补充说明执行";
  let failOnce = true;
  const base = serviceFor([makeCard("c-1", { mode: "multi", allowNote: true })], async () => {
    if (failOnce) { failOnce = false; throw new Error("网络中断"); }
  });
  try {
    const failed = await base.service.submit("a1", "c-1", "confirm", [], note);
    assert.equal(failed.state, "send_failed");
    const failedSub = base.paseo.readDoc("a1")!.cards["c-1"]!.submission!;
    assert.equal(failedSub.sendFailed, true);
    assert.equal(failedSub.delivery, "failed");
    assert.deepEqual(failedSub.selectedIds, []);
    assert.equal(failedSub.note, note);
    assert.equal(base.sent.length, 1);
    const firstMessageId = base.sent[0]!.messageId;
    const firstText = base.sent[0]!.text;

    const retry = await base.service.submit("a1", "c-1", "confirm", [], `  ${note}  `);
    assert.equal(retry.state, "submitted");
    assert.deepEqual(retry.submission?.selectedIds, []);
    assert.equal(retry.submission?.note, note);
    assert.equal(base.sent.length, 2);
    assert.equal(base.sent[1]!.messageId, firstMessageId, "同载荷重试必须沿用原 messageId");
    assert.equal(base.sent[1]!.text, firstText, "同载荷重试必须逐字节相同");
    assert.equal(base.paseo.readDoc("a1")!.cards["c-1"]!.submission!.delivery, "sent");
  } finally { await base.dispose(); }
});

test("R242 服务端 submitBatch：single + multi 两卡均零勾选仅填 note，一次合并消息两围栏块、幂等重试零重复发送", async () => {
  const cards = [
    makeCard("c-1", { mode: "single", allowNote: true }),
    makeCard("c-2", { mode: "multi", allowNote: true }),
  ];
  const h = serviceFor(cards);
  try {
    const items = [
      { cardId: "c-1", actionId: "confirm", selectedIds: [] as string[], note: "  先按我的单选备注走  " },
      { cardId: "c-2", actionId: "confirm", selectedIds: [] as string[], note: "多选也只写补充说明" },
    ];
    const out = await h.service.submitBatch("a1", items);
    assert.equal(out.ok, true, out.error);
    assert.equal(out.delivery, "sent");
    assert.equal(out.views.length, 2);
    assert.ok(out.views.every(view => view.state === "submitted"));
    assert.deepEqual(out.views[0]!.submission?.selectedIds, []);
    assert.equal(out.views[0]!.submission?.note, "先按我的单选备注走");
    assert.deepEqual(out.views[1]!.submission?.selectedIds, []);
    assert.equal(out.views[1]!.submission?.note, "多选也只写补充说明");
    assert.equal(h.sent.length, 1, "两卡合并为唯一一条外发消息");
    assert.equal(h.sent[0]!.messageId, out.messageId);
    assert.equal(h.sent[0]!.text, out.text);
    const payloads = parsePayloads(out.text);
    assert.equal(payloads.length, 2);
    assert.deepEqual(
      payloads.map(p => ({ cardId: p.cardId, action: p.action, selectedIds: p.selectedIds, note: p.note, messageId: p.messageId })),
      [
        { cardId: "c-1", action: "confirm", selectedIds: [], note: "先按我的单选备注走", messageId: out.messageId },
        { cardId: "c-2", action: "confirm", selectedIds: [], note: "多选也只写补充说明", messageId: out.messageId },
      ],
    );
    const doc = h.paseo.readDoc("a1")!;
    for (const cardId of ["c-1", "c-2"]) {
      const sub = doc.cards[cardId]!.submission!;
      assert.equal(sub.delivery, "sent");
      assert.equal(sub.sendFailed, false);
      assert.deepEqual(sub.selectedIds, []);
      assert.equal(sub.action, "confirm");
    }
    assert.equal(doc.cards["c-1"]!.submission!.note, "先按我的单选备注走");
    assert.equal(doc.cards["c-2"]!.submission!.note, "多选也只写补充说明");

    // 整批已送达后的幂等重试：不再发送。
    const again = await h.service.submitBatch("a1", items);
    assert.equal(again.ok, true);
    assert.equal(again.idempotent, true);
    assert.equal(again.messageId, out.messageId);
    assert.equal(again.text, out.text);
    assert.equal(h.sent.length, 1, "幂等重试绝不重复外发");
  } finally { await h.dispose(); }
});

test("R242 服务端 submitBatch：零勾选 + note 首次发送失败后同载荷重试沿用原 messageId 并收敛 sent", async () => {
  let failOnce = true;
  const h = serviceFor([makeCard("c-1", { mode: "single", allowNote: true })], async () => {
    if (failOnce) { failOnce = false; throw new Error("临时断网"); }
  });
  try {
    const items = [{ cardId: "c-1", actionId: "confirm", selectedIds: [] as string[], note: "只填补充说明" }];
    const failed = await h.service.submitBatch("a1", items);
    assert.equal(failed.ok, false);
    assert.equal(failed.delivery, "failed");
    assert.equal(h.sent.length, 1);
    const failedSub = h.paseo.readDoc("a1")!.cards["c-1"]!.submission!;
    assert.equal(failedSub.delivery, "failed");
    assert.equal(failedSub.note, "只填补充说明");
    assert.deepEqual(failedSub.selectedIds, []);

    const retry = await h.service.submitBatch("a1", items);
    assert.equal(retry.ok, true);
    assert.equal(retry.delivery, "sent");
    assert.equal(h.sent.length, 2);
    assert.equal(h.sent[1]!.messageId, h.sent[0]!.messageId, "同载荷重试沿用原 messageId");
    assert.equal(h.sent[1]!.text, h.sent[0]!.text);
    const sub = h.paseo.readDoc("a1")!.cards["c-1"]!.submission!;
    assert.equal(sub.delivery, "sent");
    assert.deepEqual(sub.selectedIds, []);
    assert.equal(sub.note, "只填补充说明");
    assert.equal(parsePayloads(retry.text)[0]!.note, "只填补充说明");
  } finally { await h.dispose(); }
});

test("R242 服务端 enqueueBatch：single/multi 零勾选 + note 均原子 queued、持久化精确载荷并幂等重试零新增", async () => {
  const cards = [
    makeCard("c-1", { mode: "single", allowNote: true }),
    makeCard("c-2", { mode: "multi", allowNote: true }),
  ];
  const h = serviceFor(cards);
  try {
    const items = [
      { cardId: "c-1", actionId: "confirm", selectedIds: [] as string[], note: "  单选只写备注  " },
      { cardId: "c-2", actionId: "confirm", selectedIds: [] as string[], note: "多选也只写备注" },
    ];
    const out = await h.service.enqueueBatch("a1", items);
    assert.equal(out.ok, true);
    assert.equal(out.delivery, "queued");
    assert.equal(out.idempotent, undefined);
    assert.equal(out.views.length, 2);
    assert.ok(out.views.every(view => view.state === "submitted"), "queued 对用户已是已提交态");
    assert.equal(h.sent.length, 0, "enqueueBatch 只做本地原子入队，不直接外发");
    const payloads = parsePayloads(out.text);
    assert.equal(payloads.length, 2);
    assert.deepEqual(
      payloads.map(p => ({ cardId: p.cardId, action: p.action, selectedIds: p.selectedIds, note: p.note, messageId: p.messageId })),
      [
        { cardId: "c-1", action: "confirm", selectedIds: [], note: "单选只写备注", messageId: out.messageId },
        { cardId: "c-2", action: "confirm", selectedIds: [], note: "多选也只写备注", messageId: out.messageId },
      ],
    );
    const doc = h.paseo.readDoc("a1")!;
    for (const [cardId, expectedNote] of [["c-1", "单选只写备注"], ["c-2", "多选也只写备注"]] as const) {
      const sub = doc.cards[cardId]!.submission!;
      assert.equal(sub.delivery, "queued");
      assert.equal(sub.sendFailed, false);
      assert.equal(sub.action, "confirm");
      assert.deepEqual(sub.selectedIds, []);
      assert.equal(sub.note, expectedNote);
      assert.equal(sub.messageId, out.messageId);
      assert.equal(sub.queuedPayloadText, out.text, "queued 必须持久化精确待发载荷");
      assert.ok(Array.isArray(sub.queuedWatermarkSnapshot));
      assert.equal(deriveChoiceCardView(doc.cards[cardId]!, Date.now(), false).state, "submitted");
    }
    assert.equal(doc.cards["c-1"]!.submission!.note, "单选只写备注");
    assert.equal(doc.cards["c-2"]!.submission!.note, "多选也只写备注");

    const again = await h.service.enqueueBatch("a1", items);
    assert.equal(again.ok, true);
    assert.equal(again.idempotent, true);
    assert.equal(again.delivery, "queued");
    assert.equal(again.messageId, out.messageId);
    assert.equal(again.text, out.text);
    assert.equal(h.sent.length, 0);
  } finally { await h.dispose(); }
});

test("R242 服务端 enqueueBatch：单卡零勾选 + note 单独入队同样通过（single 与 multi 分别覆盖）", async () => {
  for (const mode of ["single", "multi"] as const) {
    const h = serviceFor([makeCard("c-1", { mode, allowNote: true })]);
    try {
      const out = await h.service.enqueueBatch("a1", [{ cardId: "c-1", actionId: "confirm", selectedIds: [], note: `仅补充说明-${mode}` }]);
      assert.equal(out.ok, true, `${mode}: ${JSON.stringify(out)}`);
      assert.equal(out.delivery, "queued");
      assert.equal(out.views[0]!.state, "submitted");
      assert.deepEqual(out.views[0]!.submission?.selectedIds, []);
      assert.equal(out.views[0]!.submission?.note, `仅补充说明-${mode}`);
      const payload = parsePayloads(out.text)[0]!;
      assert.deepEqual(payload.selectedIds, []);
      assert.equal(payload.note, `仅补充说明-${mode}`);
      const sub = h.paseo.readDoc("a1")!.cards["c-1"]!.submission!;
      assert.equal(sub.delivery, "queued");
      assert.equal(sub.queuedPayloadText, out.text);
    } finally { await h.dispose(); }
  }
});

test("R242 服务端防绕过与唯一校验：allowNote=false 硬传 note 零勾选三入口均拦截；双空按模式精准提示；single>1/非法ID/文本空回答语义不变", async () => {
  type Entry = "submit" | "submitBatch" | "enqueueBatch";
  const entries: Entry[] = ["submit", "submitBatch", "enqueueBatch"];
  for (const entry of entries) {
    const call = (h: ReturnType<typeof serviceFor>, mode: "single" | "multi" | "text", actionId: string, selectedIds: string[], note?: string): Promise<any> => {
      if (entry === "submit") return h.service.submit("a1", "c-1", actionId, selectedIds, note);
      const items = [{ cardId: "c-1", actionId, selectedIds, ...(note !== undefined ? { note } : {}) }];
      return entry === "submitBatch" ? h.service.submitBatch("a1", items) : h.service.enqueueBatch("a1", items);
    };
    const expectRejected = async (label: string, over: Partial<StoredChoiceCard>, actionId: string, selectedIds: string[], note: string | undefined, pattern: RegExp) => {
      const h = serviceFor([makeCard("c-1", over)]);
      try {
        await assert.rejects(() => Promise.resolve().then(() => call(h, over.mode ?? "multi", actionId, selectedIds, note)), pattern, label);
        assert.equal(h.sent.length, 0, `${entry}/${label}: 拦截必须零外发`);
        const card = h.paseo.readDoc("a1")!.cards["c-1"]!;
        assert.equal(card.submission, null, `${entry}/${label}: 拦截必须零落盘`);
      } finally { await h.dispose(); }
    };

    // 1) allowNote=false：调用方硬传非空 note + 零勾选不得绕过，保持原提示。
    for (const mode of ["single", "multi"] as const) {
      await expectRejected(`${mode} allowNote=false note绕过`, { mode, allowNote: false }, "confirm", [], "硬塞的补充说明", /动作 confirm 需要至少勾选一项后再提交/);
    }
    // 2) allowNote=true 双空（无 note / 纯空白 note）仍拦截，按模式给出精准新提示。
    for (const mode of ["single", "multi"] as const) {
      const expected = mode === "single" ? /请选择一个选项或填写补充说明后再提交/ : /请至少勾选一项或填写补充说明后再提交/;
      await expectRejected(`${mode} 双空`, { mode, allowNote: true }, "confirm", [], undefined, expected);
      await expectRejected(`${mode} 纯空白note`, { mode, allowNote: true }, "confirm", [], "   \n\t ", expected);
    }
    // 3) single 互斥上限不变：即使带非空 note 也不得选 >1 项。
    await expectRejected("single>1", { mode: "single", allowNote: true }, "confirm", ["opt-a", "opt-b"], "非空补充说明", /最多只能选择 1 项/);
    // 4) 非法 ID 拦截不变：零勾选+note 放行不能顺带放过未知条目 ID。
    await expectRejected("非法ID", { mode: "multi", allowNote: true }, "confirm", ["ghost"], "非空补充说明", /所选条目 ghost 不存在于卡片 c-1/);
    await expectRejected("未知动作", { mode: "multi", allowNote: true }, "nope", [], "非空补充说明", /动作 nope 不存在于卡片 c-1/);
    // 5) noteRequired 只约束 text；text 空回答仍拦截，非空回答语义保持。
    await expectRejected("text空回答", { mode: "text", allowNote: true, items: [], noteRequired: true }, "confirm", [], "   ", /文本回答不能为空/);

    const textOk = serviceFor([makeCard("c-1", { mode: "text", allowNote: true, items: [], noteRequired: true })]);
    try {
      const result: any = await call(textOk, "text", "confirm", [], " 文字回答仍走 note ");
      if (entry === "submit") {
        assert.equal(result.state, "submitted");
        assert.deepEqual(result.submission.selectedIds, []);
        assert.equal(result.submission.note, "文字回答仍走 note");
      } else if (entry === "submitBatch") {
        assert.equal(result.ok, true);
        assert.equal(result.views[0].submission.note, "文字回答仍走 note");
        assert.deepEqual(result.views[0].submission.selectedIds, []);
      } else {
        assert.equal(result.ok, true);
        assert.equal(result.delivery, "queued");
        assert.equal(result.views[0].submission.note, "文字回答仍走 note");
        assert.deepEqual(result.views[0].submission.selectedIds, []);
      }
    } finally { await textOk.dispose(); }

    // 6) 非提交类次要动作零勾选空 note 仍按原语义直接回传，不因本次放宽被误拦。
    const secondary = serviceFor([makeCard("c-1", { mode: "multi", allowNote: true })]);
    try {
      const result: any = await call(secondary, "multi", "later", [], undefined);
      if (entry === "submit") {
        assert.equal(result.state, "submitted");
        assert.equal(result.submission.action, "later");
        assert.deepEqual(result.submission.selectedIds, []);
      } else {
        assert.equal(result.ok, true);
        assert.equal(result.views[0].submission.action, "later");
        assert.deepEqual(result.views[0].submission.selectedIds, []);
      }
    } finally { await secondary.dispose(); }
  }
});
