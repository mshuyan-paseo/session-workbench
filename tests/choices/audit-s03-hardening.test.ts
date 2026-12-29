/**
 * 派单 207-A S-03 / S-04 / S-05 服务端对抗回归：
 * - S-03：ChoiceService.submit 两阶段——metadata 事务锁只落盘提交态后立即释放，慢 send 不阻塞同会话目标/需求写入；
 *         发送有界超时；失败以第二个短事务标记 sendFailed:true，保留已有 submission，幂等重试 messageId 不变。
 * - S-04：发送失败 warning 节流键 ${agentId}:${cardId}，跨会话不互吞且有界（<=256）。
 * - S-05：过期未提交卡纳入 MAX_CARDS 淘汰候选，活跃未过期待确认卡永不淘汰。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createFakePaseo } from "./helpers.ts";
import {
  choiceCardInputSchema, CHOICES_METADATA_KEY, MAX_CARDS, type ChoicesDoc, type StoredChoiceCard,
} from "../../shared/choices.ts";
import { ChoiceStore } from "../../server/choices/store.ts";
import { ChoiceService } from "../../server/choices/service.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";

const BASE = Date.parse("2026-01-23T00:00:00.000Z");
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function card(cardId: string, patch: Partial<StoredChoiceCard> = {}): StoredChoiceCard {
  return {
    cardId, inputKey: `k-${cardId}`, title: `卡片 ${cardId}`, mode: "multi", allowNote: false,
    groups: [], items: [{ id: "opt-a", label: "A" }, { id: "opt-b", label: "B" }],
    actions: [{ id: "ok", label: "确认", kind: "primary", submitsSelections: true }],
    createdAt: Date.now() - 1000, expiresAt: Date.now() + 3_600_000, submission: null, resolved: null, ...patch,
  };
}

function docOf(agentId: string, cards: StoredChoiceCard[]): ChoicesDoc {
  return {
    version: 1, agentId, nextSeq: cards.length + 1, archivedAt: null, updatedAt: BASE,
    cards: Object.fromEntries(cards.map(c => [c.cardId, c])),
  };
}

test("S-03 对抗：慢 send 挂起期间，同会话目标与需求 metadata 事务在 send 完成前即可落盘（锁外外发）", { timeout: 4000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", docOf("a1", [card("c-1")]));
  const tx = new MetadataTransactionManager(paseo.api.agents);
  const store = new ChoiceStore(paseo.api.agents, tx);
  let markSendStarted!: () => void;
  const sendStarted = new Promise<void>(resolve => { markSendStarted = resolve; });
  let releaseSend!: () => void;
  const sendGate = new Promise<void>(resolve => { releaseSend = resolve; });
  let sendCalls = 0;
  const service = new ChoiceService(store, {
    send: async () => { sendCalls += 1; markSendStarted(); await sendGate; },
    sendTimeoutMs: 3000,
  });
  let submitted: Promise<any> | undefined;
  try {
    submitted = service.submit("a1", "c-1", "ok", ["opt-a"]);
    await sendStarted;
    assert.equal(sendCalls, 1, "send 已开始且仍在途");

    // 阶段 1 已落盘提交态：挂起 send 期间 metadata 中已有 submission（非 pending）。
    const mid = paseo.readDoc("a1")!.cards["c-1"].submission;
    assert.ok(mid, "阶段 1 必须先落盘 submission");
    assert.equal(mid!.action, "ok");
    assert.equal(mid!.sendFailed, false);

    // 并发目标写入 + 需求写入（同一共享 tx，同 agent 串行）。旧实现持锁 await send → 两者均被阻塞。
    let goalWritten = false;
    let requirementWritten = false;
    const goalWrite = tx.run("a1", async t => {
      const snap = await t.refresh();
      assert.ok(snap?.agent, "refresh 可用");
      await t.write({ "session-workbench-goal": { marker: "goal-write-during-slow-send" } });
      goalWritten = true;
    });
    const requirementWrite = tx.run("a1", async t => {
      const snap = await t.refresh();
      assert.ok(snap?.agent, "refresh 可用");
      await t.write({ "session-workbench-requirements": { marker: "requirement-write-during-slow-send" } });
      requirementWritten = true;
    });
    const bothWrites = Promise.all([goalWrite, requirementWrite]);
    let writesFinishedBeforeSend = false;
    try {
      writesFinishedBeforeSend = await Promise.race([
        bothWrites.then(() => true),
        delay(600).then(() => false),
      ]);
    } finally {
      // 无论红绿都释放 send，避免旧代码挂死进程。
      releaseSend();
    }
    const out = await submitted;
    await bothWrites;
    assert.equal(writesFinishedBeforeSend, true, "慢 send 在途时同会话目标/需求写入必须已经落盘（事务锁已释放）");
    assert.equal(goalWritten && requirementWritten, true);
    assert.equal((paseo.agents.get("a1")!.metadata["session-workbench-goal"] as any)?.marker, "goal-write-during-slow-send");
    assert.equal((paseo.agents.get("a1")!.metadata["session-workbench-requirements"] as any)?.marker, "requirement-write-during-slow-send");
    assert.equal(out.state, "submitted");
    assert.equal(paseo.readDoc("a1")!.cards["c-1"].submission?.sendFailed, false);
  } finally {
    releaseSend();
    await submitted?.catch(() => {});
    await service.dispose();
  }
});

test("S-03 并发幂等：submit 在途/完成后并发重复提交只发送一次，首写获胜", { timeout: 4000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", docOf("a1", [card("c-1")]));
  const tx = new MetadataTransactionManager(paseo.api.agents);
  const store = new ChoiceStore(paseo.api.agents, tx);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  let firstStarted!: () => void;
  const started = new Promise<void>(resolve => { firstStarted = resolve; });
  const service = new ChoiceService(store, {
    send: async () => { calls += 1; firstStarted(); await gate; },
    sendTimeoutMs: 3000,
  });
  try {
    const first = service.submit("a1", "c-1", "ok", ["opt-a"]);
    await started;
    // R110：发送在途时第二个提交到达：阶段 1 已落盘 pending（非 sent），只能合并等待同一 attempt，
    // 绝不提前伪造 submitted，也不得触发第二条消息。
    let secondSettled = false;
    const secondPromise = service.submit("a1", "c-1", "ok", ["opt-b"]).then(view => {
      secondSettled = true;
      return view;
    });
    await delay(25);
    assert.equal(secondSettled, false, "在途并发提交必须等待既有发送结果，不得提前返回伪 submitted");
    const mid = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((mid as any).delivery, "pending", "在途持久化只能处于 pending");
    assert.equal(calls, 1, "在途重复提交不得触发第二条消息");
    release();
    const out = await first;
    const second = await secondPromise;
    assert.equal(out.state, "submitted");
    assert.equal(second.state, "submitted");
    assert.deepEqual(second.submission?.selectedIds, ["opt-a"], "首写获胜，第二次选择不覆盖");
    assert.equal(calls, 1);
    const third = await service.submit("a1", "c-1", "ok", ["opt-b"]);
    assert.equal(third.state, "submitted");
    assert.deepEqual(third.submission?.selectedIds, ["opt-a"]);
    assert.equal(calls, 1);
  } finally {
    release();
    await service.dispose();
  }
});

test("S-03 有界超时与失败回写：挂死 send 在超时内返回 send_failed 且保留 submission；重试同一 messageId 可恢复；迟到拒绝零未处理", { timeout: 5000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", docOf("a1", [card("c-1")]));
  const tx = new MetadataTransactionManager(paseo.api.agents);
  const store = new ChoiceStore(paseo.api.agents, tx);
  const sentIds: string[] = [];
  let mode: "hang" | "late-reject" | "ok" = "hang";
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  const service = new ChoiceService(store, {
    send: async (_agentId, _text, options) => {
      sentIds.push(options.messageId);
      if (mode === "hang") return new Promise<void>(() => {});
      if (mode === "late-reject") return new Promise<void>((_, reject) => { setTimeout(() => reject(new Error("late socket reset")), 80); });
    },
    sendTimeoutMs: 40,
    // R221 R1 MF-03: a hung send only becomes failed when the delivery probe confirms absent;
    // unknown/unavailable probe results stay pending instead of manufacturing send_failed.
    probeDelivery: async () => ({ status: "absent" }),
  });
  try {
    const startedAt = Date.now();
    const failed = await service.submit("a1", "c-1", "ok", ["opt-a"]);
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 1500, `挂死 send 必须在有界超时内返回，实际 ${elapsed}ms`);
    assert.equal(failed.state, "send_failed", "超时必须标记 sendFailed:true");
    assert.equal(failed.submission?.action, "ok");
    assert.deepEqual(failed.submission?.selectedIds, ["opt-a"], "失败保留已有 submission 不回退 pending");
    const persisted = paseo.readDoc("a1")!.cards["c-1"];
    assert.ok(persisted.submission, "已有 submission 必须保留");
    assert.equal(persisted.submission!.sendFailed, true);
    assert.equal(persisted.submission!.messageId, sentIds[0]);
    assert.equal(sentIds[0], "session-workbench:choices:a1:c-1", "messageId 确定性不变");

    // 迟到拒绝（超时后才 reject）：不得触发未处理拒绝；再次标记失败态保持幂等。
    mode = "late-reject";
    const late = await service.submit("a1", "c-1", "ok", ["opt-a"]);
    assert.equal(late.state, "send_failed");
    assert.equal(sentIds[1], sentIds[0], "重试复用同一 messageId");
    await delay(120); // 等迟到 reject 落定，若未捕获会触发 unhandledRejection 使测试失败。

    // 恢复后重试成功：同一 messageId、原提交内容（含原 note/首写 selectedIds）不变。
    mode = "ok";
    // R174 r4: same failed triple => same id + original submittedAt + byte-identical text; edited triples are
    // covered by tests/qa/r174-r4-boundary-regressions.test.ts (#4).
    const recovered = await service.submit("a1", "c-1", "ok", ["opt-a"]);
    assert.equal(recovered.state, "submitted");
    assert.deepEqual(recovered.submission?.selectedIds, ["opt-a"], "重试不覆盖首次已落盘的提交内容");
    assert.equal(sentIds.length, 3);
    assert.equal(sentIds[2], sentIds[0]);
    assert.equal(paseo.readDoc("a1")!.cards["c-1"].submission?.sendFailed, false);
    assert.ok(warnings.some(line => line.includes("多选卡片回传发送失败")), "失败 warning 仍可观测");
  } finally {
    console.warn = originalWarn;
    await service.dispose();
  }
});

test("S-04 warning 节流键含 agentId：两个会话同 cardId（c-1）各自首次发送失败都记录，且邮箱脱敏", async () => {
  const paseo = createFakePaseo();
  for (const agentId of ["a1", "a2"]) {
    paseo.seedDoc(agentId, docOf(agentId, [card("c-1")]));
  }
  const tx = new MetadataTransactionManager(paseo.api.agents);
  const store = new ChoiceStore(paseo.api.agents, tx);
  let fail = true;
  const service = new ChoiceService(store, {
    send: async () => { if (fail) throw new Error("smtp rejected alice@example.com token=abcdefghijklmnop"); },
    sendTimeoutMs: 1000,
  });
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  try {
    const w1 = await service.submit("a1", "c-1", "ok", ["opt-a"]);
    const w2 = await service.submit("a2", "c-1", "ok", ["opt-a"]);
    assert.equal(w1.state, "send_failed");
    assert.equal(w2.state, "send_failed");
    const failures = warnings.filter(line => line.includes("多选卡片回传发送失败"));
    assert.equal(failures.length, 2, `跨会话同 cardId 的首次失败必须各自记录，实际 ${failures.length}: ${JSON.stringify(failures)}`);
    assert.ok(failures.every(line => !line.includes("alice@example.com")), "失败 warning 不得含明文邮箱");
    assert.ok(failures.every(line => !line.includes("abcdefghijklmnop")), "失败 warning 不得含明文凭据");
    // 同一会话同一卡重复失败仍节流为一次。
    await service.submit("a1", "c-1", "ok", ["opt-a"]);
    assert.equal(warnings.filter(line => line.includes("多选卡片回传发送失败")).length, 2, "同会话同卡重复失败不重复刷日志");
  } finally {
    console.warn = originalWarn;
    await service.dispose();
  }
});

test("S-04 warning 节流表有界（<=256）：大量不同会话/卡片失败不会无界增长，最旧键淘汰后重新可见", async () => {
  const paseo = createFakePaseo();
  const tx = new MetadataTransactionManager(paseo.api.agents);
  const store = new ChoiceStore(paseo.api.agents, tx);
  const service = new ChoiceService(store, {
    send: async () => { throw new Error("send failed"); },
    sendTimeoutMs: 1000,
  });
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  try {
    const total = 300;
    for (let i = 0; i < total; i += 1) {
      const agentId = `agent-${i}`;
      paseo.seedDoc(agentId, docOf(agentId, [card("c-1")]));
      const out = await service.submit(agentId, "c-1", "ok", ["opt-a"]);
      assert.equal(out.state, "send_failed");
    }
    const table = (service as any).sendFailureWarned as Set<string> | Map<string, unknown>;
    assert.ok(table && typeof table.size === "number", "存在有界节流表");
    assert.ok(table.size <= 256, `节流键表必须有界 <=256，实际 ${table.size}`);
    assert.equal(table.size, 256, "300 个不同键后稳定在容量上限 256");
    assert.ok(warnings.filter(line => line.includes("多选卡片回传发送失败")).length >= total, "每个新键首次失败均应记录");
    // 最早键已被淘汰：再次失败会重新记录一次（证明插入顺序 FIFO/LRU 淘汰生效）。
    const before = warnings.length;
    const again = await service.submit("agent-0", "c-1", "ok", ["opt-a"]);
    assert.equal(again.state, "send_failed");
    assert.equal(warnings.length, before + 1, "被淘汰的最旧键重新失败时应恢复告警");
    // dispose 清理节流状态。
    await service.dispose();
    assert.equal(((service as any).sendFailureWarned as Set<string>).size, 0, "dispose 清空节流表");
  } finally {
    console.warn = originalWarn;
  }
});

test("S-05 MAX_CARDS 淘汰：过期未提交卡成为淘汰候选，活跃未过期待确认卡与刚创建卡永不淘汰", async () => {
  const paseo = createFakePaseo();
  const now = Date.now();
  const expired = Array.from({ length: 5 }, (_, i) => card(`old-${i + 1}`, {
    createdAt: now - 10_000 + i, expiresAt: now - 5_000 + i,
  }));
  const active = Array.from({ length: 17 }, (_, i) => card(`live-${i + 1}`, {
    createdAt: now - 1_000 + i, expiresAt: now + 3_600_000,
  }));
  paseo.seedDoc("a1", docOf("a1", [...expired, ...active])); // 22 张 > MAX_CARDS(20)
  const tx = new MetadataTransactionManager(paseo.api.agents);
  const store = new ChoiceStore(paseo.api.agents, tx);
  const service = new ChoiceService(store, { send: async () => {}, sendTimeoutMs: 1000 });
  try {
    const input = choiceCardInputSchema.parse({
      title: "新卡", items: [{ id: "opt-a", label: "A" }],
      actions: [{ id: "ok", label: "确认", kind: "primary", submitsSelections: true }],
    });
    const created = await service.createCard("a1", input);
    const doc = paseo.readDoc("a1")!;
    const ids = Object.keys(doc.cards);
    assert.ok(ids.length <= MAX_CARDS, `超限时应淘汰过期未提交卡至 <=${MAX_CARDS}，实际 ${ids.length}`);
    assert.equal(ids.length, 20);
    assert.ok(doc.cards[created.cardId], "刚创建卡保留");
    assert.equal(doc.cards["old-1"], undefined, "最旧过期未提交卡应被淘汰");
    assert.equal(doc.cards["old-2"], undefined);
    assert.equal(doc.cards["old-3"], undefined);
    for (const live of active) assert.ok(doc.cards[live.cardId], `活跃未过期待确认卡 ${live.cardId} 必须保留`);
    assert.equal(doc.cards["old-4"]?.submission, null, "仍保留的过期卡保持未提交事实，由视图派生 expired");
  } finally { await service.dispose(); }

  // 全部活跃未过期（已超过 MAX_CARDS）：没有任何可淘汰候选，绝不牺牲待确认卡。
  const paseo2 = createFakePaseo();
  const liveOnly = Array.from({ length: MAX_CARDS + 1 }, (_, i) => card(`wait-${i + 1}`, {
    createdAt: now - 1_000 + i, expiresAt: now + 3_600_000,
  }));
  paseo2.seedDoc("a2", docOf("a2", liveOnly));
  const tx2 = new MetadataTransactionManager(paseo2.api.agents);
  const service2 = new ChoiceService(new ChoiceStore(paseo2.api.agents, tx2), { send: async () => {}, sendTimeoutMs: 1000 });
  try {
    const input = choiceCardInputSchema.parse({
      title: "新卡2", items: [{ id: "opt-a", label: "A" }],
      actions: [{ id: "ok", label: "确认", kind: "primary", submitsSelections: true }],
    });
    const created = await service2.createCard("a2", input);
    const doc = paseo2.readDoc("a2")!;
    assert.equal(Object.keys(doc.cards).length, MAX_CARDS + 2, "无淘汰候选时不丢任何活跃未过期卡");
    for (const live of liveOnly) assert.ok(doc.cards[live.cardId], `活跃卡 ${live.cardId} 永不淘汰`);
    assert.ok(doc.cards[created.cardId]);
  } finally { await service2.dispose(); }
});
