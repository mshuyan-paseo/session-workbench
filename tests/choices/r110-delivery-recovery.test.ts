/**
 * R110（派单 240-R）红基线：确认卡片提交持久化发件状态机。
 *
 * 统一根治验收：
 *  1. 阶段一只持久化 delivery:"pending"（sendFailed:false），绝不把待发伪造成已送达；
 *     并发提交合并等待同一在途发送，阶段二成功才短事务推进 delivery:"sent"；
 *  2. 失败落 delivery:"failed"/sendFailed:true，重试复用确定性 messageId 与原提交；
 *  3. 启动扫描 / 按需核对 pending：时间线已送达补记 sent；确认未送达用同 messageId 幂等重投；
 *     时间线查询失败不伪装 sent，转可重试 failed 并脱敏限长节流告警；
 *  4. dispose 取消在途发送定时器并优雅收敛，安全保留 pending 供下次启动恢复；
 *  5. 旧持久化文档缺省 delivery 时按 sendFailed 兼容解释。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createFakePaseo, createHarness } from "./helpers.ts";
import { CHOICES_METADATA_KEY, choiceSubmitMessageId, type ChoicesDoc } from "../../shared/choices.ts";
import { ChoiceStore } from "../../server/choices/store.ts";
import { ChoiceService } from "../../server/choices/service.ts";
import { createChoiceHandlers } from "../../server/choices/index.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function seededDoc(agentId: string, submission: Record<string, unknown> | null = null): ChoicesDoc {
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
        inputKey: "r110-key",
        title: "R110 发件状态机",
        mode: "multi",
        allowNote: false,
        groups: [],
        items: [{ id: "opt-a", label: "A" }, { id: "opt-b", label: "B" }],
        actions: [{ id: "send_selected", label: "确认", kind: "primary", submitsSelections: true }],
        createdAt: now - 1_000,
        expiresAt: now + 3_600_000,
        submission: submission === null ? null : {
          action: "send_selected",
          selectedIds: ["opt-a"],
          note: "保留原说明",
          messageId,
          submittedAt: now - 500,
          ...submission,
        },
        resolved: null,
      },
    },
  } as ChoicesDoc;
}

function pendingSubmission(): Record<string, unknown> {
  return { delivery: "pending", sendFailed: false };
}

test("R110 阶段一：落盘仅 pending 且视图非完成态；在途并发提交等待同一发送不伪造 submitted", { timeout: 5000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1"));
  const store = new ChoiceStore(paseo.api.agents, new MetadataTransactionManager(paseo.api.agents));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let sendCalls = 0;
  const service = new ChoiceService(store, {
    send: async () => { sendCalls += 1; markStarted(); await gate; },
    sendTimeoutMs: 3000,
  });
  try {
    const first = service.submit("a1", "c-1", "send_selected", ["opt-a"], "第一版说明");
    await started;
    const mid = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((mid as any).delivery, "pending", "阶段一必须只落盘 delivery:pending");
    assert.equal(mid.sendFailed, false, "pending 不是失败态，sendFailed 仍为 false");
    assert.equal(mid.messageId, choiceSubmitMessageId("a1", "c-1"));
    assert.equal(mid.note, "第一版说明");

    // 视图不得把 pending 标成已送达完成态。
    const { deriveChoiceCardView } = await import("../../shared/choices.ts");
    const midView = deriveChoiceCardView(paseo.readDoc("a1")!.cards["c-1"], Date.now(), false);
    assert.notEqual(midView.state, "submitted", "pending 绝不能派生为 submitted");
    assert.equal(midView.state, "sending", "pending 应有独立的发送中视图态");

    let secondSettled = false;
    const second = service.submit("a1", "c-1", "send_selected", ["opt-b"], "覆盖尝试").then(view => {
      secondSettled = true;
      return view;
    });
    await delay(25);
    assert.equal(secondSettled, false, "在途并发提交必须合并等待既有发送，不得提前伪造 submitted");
    assert.equal(sendCalls, 1, "同卡在途只允许一次发送");

    release();
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.state, "submitted");
    assert.equal(r2.state, "submitted");
    assert.deepEqual(r1.submission?.selectedIds, ["opt-a"]);
    assert.deepEqual(r2.submission?.selectedIds, ["opt-a"], "首写获胜，并发提交不得覆盖原选择");
    assert.equal(r2.submission?.note, "第一版说明");
    assert.equal(sendCalls, 1);
    const sent = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((sent as any).delivery, "sent", "阶段二发送成功后才推进 delivery:sent");
    assert.equal(sent.sendFailed, false);
  } finally {
    release();
    await service.dispose();
  }
});

test("R110 阶段二失败：delivery:failed + sendFailed:true 保持可重试；重试同 messageId/原内容并推进 sent", { timeout: 5000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1"));
  const store = new ChoiceStore(paseo.api.agents, new MetadataTransactionManager(paseo.api.agents));
  const sentIds: string[] = [];
  let mode: "fail" | "ok" = "fail";
  const service = new ChoiceService(store, {
    send: async (_agentId, _text, options) => {
      sentIds.push(options.messageId);
      if (mode === "fail") throw new Error("network down token=should-not-leak");
    },
    sendTimeoutMs: 1000,
  });
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const failed = await service.submit("a1", "c-1", "send_selected", ["opt-a"], "原始说明");
    assert.equal(failed.state, "send_failed");
    const persistedFailed = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((persistedFailed as any).delivery, "failed");
    assert.equal(persistedFailed.sendFailed, true);
    assert.equal(failed.submission?.note, "原始说明");

    mode = "ok";
    // R174 r4: unchanged triple reuses old messageId + old submittedAt; edited retry (new id/new payload) is
    // covered by r174-r4-boundary-regressions.test.ts.
    const retried = await service.submit("a1", "c-1", "send_selected", ["opt-a"], "原始说明");
    assert.equal(retried.state, "submitted");
    assert.deepEqual(retried.submission?.selectedIds, ["opt-a"]);
    assert.equal(retried.submission?.note, "原始说明");
    assert.equal(sentIds.length, 2);
    assert.equal(sentIds[0], choiceSubmitMessageId("a1", "c-1"));
    assert.equal(sentIds[1], sentIds[0], "失败重试必须复用同一确定性 messageId");
    const persistedSent = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((persistedSent as any).delivery, "sent");
    assert.equal(persistedSent.sendFailed, false);
  } finally {
    console.warn = originalWarn;
    await service.dispose();
  }
});

test("R110 启动扫描：重启后 pending 经时间线同一 messageId 证实已送达 → 补记 sent 零重投", { timeout: 5000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1", pendingSubmission()));
  const expectedId = choiceSubmitMessageId("a1", "c-1");
  paseo.pushTimelineUserMessage("a1", expectedId, "<session-workbench-choices submitted>");
  const harness = createHarness(paseo.api);
  const handlers = createChoiceHandlers({ paseo: paseo.api } as any) as any;
  try {
    assert.equal(typeof handlers.recoverPending, "function", "服务端应暴露启动恢复入口");
    await handlers.recoverPending(paseo.api);
    assert.equal(paseo.calls.send.length, 0, "时间线已证实送达时绝不重复发送");
    assert.ok(paseo.calls.timelineRefetch.length >= 1, "恢复必须核对宿主时间线");
    const persisted = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((persisted as any).delivery, "sent", "确认已送达后补记 sent");
    assert.equal(persisted.sendFailed, false);
    const out = await handlers.control({ agentId: "a1", action: "get" }, harness.context);
    assert.equal(out.cards[0].state, "submitted");
  } finally {
    await handlers.dispose();
  }
});

test("R110 启动扫描：重启后 pending 经时间线确认未送达 → 用同一确定性 messageId 幂等重投并记 sent", { timeout: 5000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1", pendingSubmission()));
  const expectedId = choiceSubmitMessageId("a1", "c-1");
  const harness = createHarness(paseo.api);
  const handlers = createChoiceHandlers({ paseo: paseo.api } as any) as any;
  try {
    await handlers.recoverPending(paseo.api);
    assert.equal(paseo.calls.send.length, 1, "确认未送达的 pending 应由启动扫描自动重投一次");
    assert.equal(paseo.calls.send[0].messageId, expectedId, "重投必须使用原确定性 messageId");
    assert.equal(paseo.calls.send[0].activeTurnBehavior, "queue");
    assert.ok(paseo.calls.send[0].text.includes("opt-a"));
    assert.ok(paseo.calls.send[0].text.includes("保留原说明"), "重投必须复用原提交内容与 note");
    const persisted = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((persisted as any).delivery, "sent");
    assert.equal(persisted.sendFailed, false);
    // 再扫一次幂等：已是 sent，不再发送也不再核对。
    const refetchBefore = paseo.calls.timelineRefetch.length;
    await handlers.recoverPending(paseo.api);
    assert.equal(paseo.calls.send.length, 1);
    assert.equal(paseo.calls.timelineRefetch.length, refetchBefore);
    const out = await handlers.control({ agentId: "a1", action: "get" }, harness.context);
    assert.equal(out.cards[0].state, "submitted");
  } finally {
    await handlers.dispose();
  }
});

test("R110/R221 R1 MF-03 按需核对：时间线 unavailable 保留可重试 pending 不伪失败，告警脱敏限长节流；核对确认 absent 后同号重发成功", { timeout: 5000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1", pendingSubmission()));
  const expectedId = choiceSubmitMessageId("a1", "c-1");
  // 模拟长错误 + 凭据 + 邮箱，确认日志不外泄且不限长刷屏。
  paseo.setTimelineFailure(new Error(`timeline unavailable token=supersecret1234567890 alice@example.com ${"failure-detail-".repeat(80)}`));
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  const harness = createHarness(paseo.api);
  const handlers = createChoiceHandlers({ paseo: paseo.api } as any) as any;
  try {
    const out = await handlers.control({ agentId: "a1", action: "get" }, harness.context);
    assert.equal(out.cards[0].state, "sending", "时间线 unavailable 只能保留可重试 pending/发送中，绝不伪报失败或完成");
    assert.equal(paseo.calls.send.length, 0, "状态不明时不可盲目重投");
    const persisted = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((persisted as any).delivery, "pending");
    assert.equal(persisted.sendFailed, false);
    const recoveryWarnings = warnings.filter(line => line.includes("多选卡片") && line.includes("核对"));
    assert.equal(recoveryWarnings.length, 1, "同一卡复核失败 warning 应记录且节流");
    assert.ok(recoveryWarnings[0]!.includes("[REDACTED]") || recoveryWarnings[0]!.includes("已隐藏"), "warning 必须脱敏");
    assert.ok(!recoveryWarnings[0]!.includes("supersecret1234567890"), "warning 不得含原始凭据");
    assert.ok(!recoveryWarnings[0]!.includes("alice@example.com"), "warning 不得含明文邮箱");
    assert.ok(recoveryWarnings[0]!.length <= 280, `warning 必须限长，实际 ${recoveryWarnings[0]!.length}`);
    // 仍为 pending 时再次按需访问会再核对但同原因告警节流，不重复刷日志、不盲重投。
    await handlers.control({ agentId: "a1", action: "get" }, harness.context);
    assert.equal(warnings.filter(line => line.includes("多选卡片") && line.includes("核对")).length, 1);

    // 核对通道恢复且明确确认 absent 后，用户重试才同 messageId、原选择与 note 不变重发成功。
    paseo.setTimelineFailure(null);
    const retried = await handlers.control({
      agentId: "a1", action: "submit", cardId: "c-1", actionId: "send_selected", selectedIds: ["opt-a"], note: "保留原说明",
    }, harness.context);
    assert.equal(retried.card.state, "submitted");
    assert.deepEqual(retried.card.submission.selectedIds, ["opt-a"]);
    assert.equal(retried.card.submission.note, "保留原说明");
    assert.equal(paseo.calls.send.length, 1);
    assert.equal(paseo.calls.send[0].messageId, expectedId);
    const sent = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((sent as any).delivery, "sent");
    assert.equal(sent.sendFailed, false);
  } finally {
    console.warn = originalWarn;
    await handlers.dispose();
  }
});

test("R110 dispose：挂起发送时取消在途定时器并优雅收敛，安全保留 pending，重启核对已送达补记 sent", { timeout: 5000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1"));
  const store = new ChoiceStore(paseo.api.agents, new MetadataTransactionManager(paseo.api.agents));
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  // 永不 resolve / reject 的真实在途发送；dispose 必须立即中止等待且不留定时器。
  const service = new ChoiceService(store, {
    send: async () => { markStarted(); return new Promise<void>(() => {}); },
    sendTimeoutMs: 60,
  });
  let submitOutcome: { ok: true; view: any } | { ok: false; error: unknown } | undefined;
  try {
    const submitted = service.submit("a1", "c-1", "send_selected", ["opt-a"], "崩溃前选择").then(view => {
      submitOutcome = { ok: true, view };
      return view;
    }, error => {
      submitOutcome = { ok: false, error };
      throw error;
    });
    // 只挂 catch 观察，绝不让旧实现的拒绝变成未处理拒绝。
    void submitted.catch(() => {});
    await started;
    const beforeDispose = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((beforeDispose as any).delivery, "pending");

    const t0 = Date.now();
    await service.dispose();
    await delay(15);
    assert.ok(submitOutcome, "dispose 必须立即收敛在途 submit，不得等发送超时或永久挂起");
    assert.ok(Date.now() - t0 < 45, "在途发送超时定时器应被取消并立即结束等待");
    assert.equal(submitOutcome!.ok, true, "dispose 收尾不得产生未处理的 submit 拒绝");
    if (submitOutcome!.ok) assert.equal(submitOutcome!.view.state, "sending", "中止的在途提交只能报告发送中，不得伪造已送达/失败");

    // 超过原发送超时时间后：持久化仍必须是安全的 pending，绝不能变成伪 sent 或失败回写。
    await delay(80);
    const persistedAfterDispose = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((persistedAfterDispose as any).delivery, "pending", "dispose 后持久化必须保持 pending 供下次启动恢复");
    assert.equal(persistedAfterDispose.sendFailed, false);
    assert.equal(persistedAfterDispose.note, "崩溃前选择");

    // 下次启动：新实例扫描时间线（宿主其实已受理），补记 sent 且不重投。
    const restarted = createFakePaseo();
    restarted.seedDoc("a1", structuredClone(paseo.readDoc("a1")!));
    const expectedId = choiceSubmitMessageId("a1", "c-1");
    restarted.pushTimelineUserMessage("a1", expectedId);
    const handlers = createChoiceHandlers({ paseo: restarted.api } as any) as any;
    try {
      await handlers.recoverPending(restarted.api);
      assert.equal(restarted.calls.send.length, 0);
      const recovered = restarted.readDoc("a1")!.cards["c-1"].submission!;
      assert.equal((recovered as any).delivery, "sent");
      assert.equal(recovered.sendFailed, false);
    } finally {
      await handlers.dispose();
    }
  } finally {
    await service.dispose();
  }
});

test("R110 旧数据兼容：缺省 delivery 的旧文档按 sendFailed 解释；sent 幂等短路、failed 可同号重试", { timeout: 5000 }, async () => {
  // 旧 sent（无 delivery，sendFailed:false）：保持 submitted，重复提交零发送。
  const legacySent = createFakePaseo();
  legacySent.seedDoc("a1", seededDoc("a1", { sendFailed: false }));
  const sentStore = new ChoiceStore(legacySent.api.agents, new MetadataTransactionManager(legacySent.api.agents));
  const sentService = new ChoiceService(sentStore, { send: async () => { throw new Error("不应发送"); }, sendTimeoutMs: 500 });
  try {
    const out = await sentService.submit("a1", "c-1", "send_selected", ["opt-b"]);
    assert.equal(out.state, "submitted");
    assert.deepEqual(out.submission?.selectedIds, ["opt-a"]);
    assert.equal(legacySent.calls.send.length, 0, "旧数据已送达仍必须幂等短路");
  } finally {
    await sentService.dispose();
  }

  // 旧 failed（无 delivery，sendFailed:true）：保持 send_failed，并可同号重试成功。
  const legacyFailed = createFakePaseo();
  legacyFailed.seedDoc("a1", seededDoc("a1", { sendFailed: true }));
  const failedStore = new ChoiceStore(legacyFailed.api.agents, new MetadataTransactionManager(legacyFailed.api.agents));
  const resentIds: string[] = [];
  const failedService = new ChoiceService(failedStore, {
    send: async (_agentId, _text, options) => { resentIds.push(options.messageId); },
    sendTimeoutMs: 500,
  });
  try {
    const before = await failedService.getCards("a1");
    assert.equal(before[0]!.state, "send_failed");
    const out = await failedService.submit("a1", "c-1", "send_selected", ["opt-a"], "保留原说明");
    assert.equal(out.state, "submitted");
    assert.equal(resentIds.length, 1);
    assert.equal(resentIds[0], choiceSubmitMessageId("a1", "c-1"));
    const persisted = legacyFailed.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((persisted as any).delivery, "sent");
    assert.equal(persisted.sendFailed, false);
  } finally {
    await failedService.dispose();
  }
});

test("R110-r2/R221 R1 MF-03 时间线核对：同 id 但无有效 turnId 的 rejected user_message wire 投影 → unknown 保留 pending，不补记 sent/不伪失败", { timeout: 5000 }, async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    for (const variant of [
      { name: "无 turnId 字段（rejected wire 投影）", options: { turnId: null } },
      { name: "空串 turnId", options: { turnId: "" } },
      { name: "纯空白 turnId", options: { turnId: "   " } },
      { name: "非字符串 turnId", options: { turnId: 123 } },
    ]) {
      const paseo = createFakePaseo();
      paseo.seedDoc("a1", seededDoc("a1", pendingSubmission()));
      const expectedId = choiceSubmitMessageId("a1", "c-1");
      paseo.pushTimelineUserMessage("a1", expectedId, "<session-workbench-choices submitted>", variant.options as any);
      const harness = createHarness(paseo.api);
      const handlers = createChoiceHandlers({ paseo: paseo.api } as any) as any;
      try {
        await handlers.recoverPending(paseo.api);
        const persisted = paseo.readDoc("a1")!.cards["c-1"].submission!;
        assert.equal((persisted as any).delivery, "pending", `${variant.name}: 缺少 accepted turnId 属 unknown，必须保留可重试 pending 且绝不能补记 sent`);
        assert.equal(persisted.sendFailed, false, `${variant.name}: unknown 不得伪失败 sendFailed:true`);
        assert.equal(paseo.calls.send.length, 0, `${variant.name}: unknown 不得自动重投`);
        const out = await handlers.control({ agentId: "a1", action: "get" }, harness.context);
        assert.equal(out.cards[0].state, "sending", `${variant.name}: 视图保留待核对的 pending/发送中而非 send_failed`);
      } finally {
        await handlers.dispose();
      }
    }
  } finally {
    console.warn = originalWarn;
  }
});

test("R110-r2/R221 R1 MF-03 时间线核对：显式 rejected:true 或 outcome:rejected 即使带 turnId 也绝不判 delivered，保留 pending", { timeout: 5000 }, async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    for (const variant of [
      { name: "item.rejected:true + 有效 turnId", options: { turnId: "turn-rejected-1", item: { rejected: true } } },
      { name: "entry.rejected:true + 有效 turnId", options: { turnId: "turn-rejected-2", entry: { rejected: true } } },
      { name: "entry.outcome:rejected + 有效 turnId", options: { turnId: "turn-rejected-3", entry: { outcome: "rejected" } } },
      { name: "item.outcome:rejected + 无 turnId", options: { turnId: null, item: { outcome: "rejected" } } },
    ]) {
      const paseo = createFakePaseo();
      paseo.seedDoc("a1", seededDoc("a1", pendingSubmission()));
      const expectedId = choiceSubmitMessageId("a1", "c-1");
      paseo.pushTimelineUserMessage("a1", expectedId, "<session-workbench-choices submitted>", variant.options as any);
      const harness = createHarness(paseo.api);
      const handlers = createChoiceHandlers({ paseo: paseo.api } as any) as any;
      try {
        await handlers.recoverPending(paseo.api);
        const persisted = paseo.readDoc("a1")!.cards["c-1"].submission!;
        assert.equal((persisted as any).delivery, "pending", `${variant.name}: 显式 rejected 属 unknown，绝不能补记 sent 也不得 markFailed`);
        assert.equal(persisted.sendFailed, false);
        assert.equal(paseo.calls.send.length, 0, `${variant.name}: rejected 记录应转可重试而非自动重投`);
        const out = await handlers.control({ agentId: "a1", action: "get" }, harness.context);
        assert.equal(out.cards[0].state, "sending");
      } finally {
        await handlers.dispose();
      }
    }
  } finally {
    console.warn = originalWarn;
  }
});

test("R110-r2/R221 R1 MF-03 时间线核对：响应缺 entries 或 entries 非数组 → unknown 保留 pending，不判 absent/不重投/不补记 sent/不伪失败", { timeout: 5000 }, async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    for (const variant of [
      { name: "缺 entries", response: { hasOlder: false, error: null, direction: "tail" } },
      { name: "entries 为对象", response: { entries: {}, hasOlder: false, error: null } },
      { name: "entries 为 null", response: { entries: null, hasOlder: false, error: null } },
      { name: "entries 为字符串", response: { entries: "not-array", hasOlder: false, error: null } },
    ]) {
      const paseo = createFakePaseo();
      paseo.seedDoc("a1", seededDoc("a1", pendingSubmission()));
      paseo.setTimelineResponse(variant.response);
      const handlers = createChoiceHandlers({ paseo: paseo.api } as any) as any;
      try {
        await handlers.recoverPending(paseo.api);
        const persisted = paseo.readDoc("a1")!.cards["c-1"].submission!;
        assert.equal((persisted as any).delivery, "pending", `${variant.name}: 畸形响应必须保留可重试 pending，不得制造假失败`);
        assert.equal(persisted.sendFailed, false);
        assert.equal(paseo.calls.send.length, 0, `${variant.name}: 畸形响应绝不能被当 absent 触发重投`);
      } finally {
        await handlers.dispose();
      }
    }
  } finally {
    console.warn = originalWarn;
  }
});

test("R110-r2 时间线核对：带有效非空 turnId 的 accepted user_message 正常补记 sent 且零重投", { timeout: 5000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1", pendingSubmission()));
  const expectedId = choiceSubmitMessageId("a1", "c-1");
  paseo.pushTimelineUserMessage("a1", expectedId, "<session-workbench-choices submitted>", { turnId: "turn-accepted-r2" });
  const handlers = createChoiceHandlers({ paseo: paseo.api } as any) as any;
  try {
    await handlers.recoverPending(paseo.api);
    assert.equal(paseo.calls.send.length, 0, "accepted 正证据应补记且不重投");
    const persisted = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((persisted as any).delivery, "sent");
    assert.equal(persisted.sendFailed, false);
  } finally {
    await handlers.dispose();
  }
});
