/**
 * R117（240-F4 终审 M-01 + O-01）红基线：确认卡片发送恢复与未知回执收敛。
 *
 * 真实 Paseo 0.22.4 宿主回执语义（与本仓 R57 假宿主记录一致）：
 *  - 同 messageId+同指纹回执 pending → send 抛 agent_request_outcome_unknown；completed → deduplicated；
 *    异指纹 → agent_request_key_conflict；重复/待定回执都属于「结果未定」而非确定失败；
 *  - 消息被 queue 接收后由 queue.list 可见；时间线只在真正进入回合后出现 accepted user_message（带非空 turnId）。
 *
 * 验收：
 *  1. pending 恢复、send_failed 重试前、外发抛未知结果时统一走严格时间线+队列核对；
 *  2. accepted/queued → promoteSent，不重复投递、不假报失败；rejected/无 turnId → 绝不 delivered；
 *  3. 本地超时后的迟到成功自动幂等收敛；长期 pending 不伪 sent；
 *  4. 阶段一落盘 pending 后立即同步通知 onChoicesChanged，且同一次提交不重复通知。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createChoiceHandlers } from "../../server/choices/index.ts";
import { ChoiceService } from "../../server/choices/service.ts";
import { ChoiceStore } from "../../server/choices/store.ts";
import { probeChoiceTimelineDelivery } from "../../server/choices/delivery-probe.ts";
import { choiceSubmitMessageId, type ChoicesDoc } from "../../shared/choices.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { createFakePaseo } from "./helpers.ts";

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
        inputKey: "r117-key",
        title: "R117 发件状态机",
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

function failedSubmission(): Record<string, unknown> {
  return { delivery: "failed", sendFailed: true };
}

function pendingSubmission(): Record<string, unknown> {
  return { delivery: "pending", sendFailed: false };
}

function makeService(paseo: ReturnType<typeof createFakePaseo>, options: Record<string, unknown> = {}) {
  const store = new ChoiceStore(paseo.api.agents, new MetadataTransactionManager(paseo.api.agents));
  let sendCalls = 0;
  const service = new ChoiceService(store, {
    send: async () => { sendCalls += 1; },
    sendTimeoutMs: 1000,
    probeDelivery: (agentId: string, messageId: string) => probeChoiceTimelineDelivery(paseo.api, agentId, messageId),
    ...options,
  } as any);
  return { service, get sendCalls() { return sendCalls; } };
}

test("R117 M-01 failed 重试前先核对：时间线已 accepted → 补记 sent 零重发", { timeout: 5000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1", failedSubmission()));
  const expectedId = choiceSubmitMessageId("a1", "c-1");
  paseo.pushTimelineUserMessage("a1", expectedId, "<session-workbench-choices submitted>", { turnId: "turn-already-accepted" });
  let sendCalls = 0;
  const { service } = makeService(paseo, { send: async () => { sendCalls += 1; } });
  try {
    const out = await service.submit("a1", "c-1", "send_selected", ["opt-a"], "保留原说明");
    assert.equal(out.state, "submitted", "重试前核对到 accepted 必须补记 sent，绝不再次外发");
    assert.equal(sendCalls, 0, "已受理消息 zero resend");
    assert.ok(paseo.calls.timelineRefetch.length >= 1, "重试前必须核对宿主时间线");
    const persisted = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((persisted as any).delivery, "sent");
    assert.equal(persisted.sendFailed, false);
  } finally {
    await service.dispose();
  }
});

test("R117 M-01 failed 重试前先核对：消息仍在宿主 queue → 收敛 sent 零重发", { timeout: 5000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1", failedSubmission()));
  const expectedId = choiceSubmitMessageId("a1", "c-1");
  paseo.pushQueueItem("a1", { messageId: expectedId, text: "原回传仍在宿主队列", state: "queued" });
  let sendCalls = 0;
  const { service } = makeService(paseo, { send: async () => { sendCalls += 1; } });
  try {
    const out = await service.submit("a1", "c-1", "send_selected", ["opt-a"], "保留原说明");
    assert.equal(out.state, "submitted", "queue 仍持有原回执说明宿主已接收，补记 sent 不假报失败");
    assert.equal(sendCalls, 0, "queue 命中绝不能再次外发");
    assert.ok(paseo.calls.queueList.length >= 1, "必须核对宿主待发送队列 queue.list");
    const persisted = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((persisted as any).delivery, "sent");
  } finally {
    await service.dispose();
  }
});

test("R117 M-01 外发抛 outcome_unknown 但时间线已 accepted → promote sent 不假报失败", { timeout: 5000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1"));
  const expectedId = choiceSubmitMessageId("a1", "c-1");
  let sendCalls = 0;
  const { service } = makeService(paseo, {
    send: async (agentId: string, text: string, opts: { messageId: string }) => {
      sendCalls += 1;
      paseo.pushTimelineUserMessage(agentId, opts.messageId, text.split("\n")[0] ?? text, { turnId: "turn-accepted-after-unknown" });
      throw new Error("agent_request_outcome_unknown");
    },
  });
  try {
    const out = await service.submit("a1", "c-1", "send_selected", ["opt-a"]);
    assert.equal(out.state, "submitted", "宿主已受理的 outcome_unknown 必须核对时间线后补记 sent");
    assert.equal(sendCalls, 1, "只发生原一次外发，不盲目重发");
    const persisted = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((persisted as any).delivery, "sent");
    assert.equal(persisted.sendFailed, false);
    assert.equal((persisted as any).messageId, expectedId);
  } finally {
    await service.dispose();
  }
});

test("R117 M-01 外发抛 outcome_unknown 但宿主 queue 持有消息 → promote sent 不重投", { timeout: 5000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1"));
  let sendCalls = 0;
  const { service } = makeService(paseo, {
    send: async (agentId: string, _text: string, opts: { messageId: string }) => {
      sendCalls += 1;
      paseo.pushQueueItem(agentId, { messageId: opts.messageId, state: "dispatching" });
      throw new Error("agent_request_outcome_unknown");
    },
  });
  try {
    const out = await service.submit("a1", "c-1", "send_selected", ["opt-a"]);
    assert.equal(out.state, "submitted", "宿主 queue 已持有消息，不得误判 absent 重发或 markFailed");
    assert.equal(sendCalls, 1);
    const persisted = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((persisted as any).delivery, "sent");
  } finally {
    await service.dispose();
  }
});

test("R117 M-01 重复/待定回执统一识别：outcome_unknown/key_conflict/duplicate/already-pending 均先核对 queue 或时间线收敛 sent", { timeout: 8000 }, async () => {
  for (const message of [
    "agent_request_outcome_unknown",
    "agent_request_key_conflict",
    "duplicate request: identical receipt still pending",
    "message already pending in host receipt table",
  ]) {
    const paseo = createFakePaseo();
    paseo.seedDoc("a1", seededDoc("a1"));
    let sendCalls = 0;
    const { service } = makeService(paseo, {
      send: async (agentId: string, _text: string, opts: { messageId: string }) => {
        sendCalls += 1;
        paseo.pushQueueItem(agentId, { messageId: opts.messageId, state: "queued" });
        throw new Error(message);
      },
    });
    try {
      const out = await service.submit("a1", "c-1", "send_selected", ["opt-a"]);
      assert.equal(out.state, "submitted", `${message}: 待定/重复回执核对到 queue 持有必须收敛 sent`);
      assert.equal(sendCalls, 1, `${message}: 只发生原一次外发`);
      assert.equal((paseo.readDoc("a1")!.cards["c-1"].submission as any).delivery, "sent");
    } finally {
      await service.dispose();
    }
  }
});

test("R117 M-01/R221 R1 MF-03 外发抛 key_conflict 且时间线只有 rejected/无 turnId → 绝不判 delivered/send_failed，保留可重试 pending", { timeout: 5000 }, async () => {
  for (const variant of [
    { name: "无 turnId wire 投影", options: { turnId: null } as any },
    { name: "显式 rejected", options: { turnId: "turn-rejected-x", entry: { outcome: "rejected" } } as any },
  ]) {
    const originalWarn = console.warn;
    console.warn = () => {};
    const paseo = createFakePaseo();
    paseo.seedDoc("a1", seededDoc("a1"));
    let sendCalls = 0;
    const { service } = makeService(paseo, {
      send: async (agentId: string, text: string, opts: { messageId: string }) => {
        sendCalls += 1;
        paseo.pushTimelineUserMessage(agentId, opts.messageId, text.split("\n")[0] ?? text, variant.options);
        throw new Error("agent_request_key_conflict");
      },
    });
    try {
      const out = await service.submit("a1", "c-1", "send_selected", ["opt-a"]);
      assert.equal(out.state, "sending", `${variant.name}: rejected/无回合记录属 unknown，保留 pending 发送中，绝不补记 sent 或伪失败`);
      assert.equal(sendCalls, 1, `${variant.name}: 核对不明不得在同一次提交中自动重发`);
      const persisted = paseo.readDoc("a1")!.cards["c-1"].submission!;
      assert.equal((persisted as any).delivery, "pending");
      assert.equal(persisted.sendFailed, false);
    } finally {
      await service.dispose();
      console.warn = originalWarn;
    }
  }
});

test("R117 M-01 外发抛 outcome_unknown 且时间线/队列均无记录 → 保留 failed 绝不伪造 sent", { timeout: 5000 }, async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1"));
  let sendCalls = 0;
  const { service } = makeService(paseo, {
    send: async () => { sendCalls += 1; throw new Error("agent_request_outcome_unknown"); },
  });
  try {
    const out = await service.submit("a1", "c-1", "send_selected", ["opt-a"]);
    assert.equal(out.state, "send_failed");
    assert.equal(sendCalls, 1);
    assert.equal((paseo.readDoc("a1")!.cards["c-1"].submission as any).delivery, "failed");
    assert.equal(paseo.readDoc("a1")!.cards["c-1"].submission!.sendFailed, true);
  } finally {
    await service.dispose();
    console.warn = originalWarn;
  }
});

test("R117 M-01 真正 absent 后 failed 重试同号外发成功推进 sent", { timeout: 5000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1", failedSubmission()));
  const expectedId = choiceSubmitMessageId("a1", "c-1");
  let sendCalls = 0;
  const { service } = makeService(paseo, {
    send: async (agentId: string, text: string, opts: { messageId: string }) => {
      sendCalls += 1;
      assert.equal(opts.messageId, expectedId, "重发必须复用确定性 messageId");
      paseo.pushTimelineUserMessage(agentId, opts.messageId, text.split("\n")[0] ?? text, { turnId: "turn-resent-ok" });
    },
  });
  try {
    const out = await service.submit("a1", "c-1", "send_selected", ["opt-a"], "保留原说明");
    assert.equal(out.state, "submitted");
    assert.equal(sendCalls, 1, "时间线与队列均确认 absent 才允许同号重投一次");
    assert.equal((paseo.readDoc("a1")!.cards["c-1"].submission as any).delivery, "sent");
  } finally {
    await service.dispose();
  }
});

test("R117 M-01 本地超时后的迟到成功自动幂等收敛为 sent，零额外发送", { timeout: 5000 }, async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1"));
  let sendCalls = 0;
  const { service } = makeService(paseo, {
    sendTimeoutMs: 25,
    send: async (agentId: string, text: string, opts: { messageId: string }) => {
      sendCalls += 1;
      await delay(65);
      paseo.pushTimelineUserMessage(agentId, opts.messageId, text.split("\n")[0] ?? text, { turnId: "turn-late-accepted" });
    },
  });
  try {
    const first = await service.submit("a1", "c-1", "send_selected", ["opt-a"]);
    assert.equal(first.state, "send_failed", "25ms 本地超时先落可重试 failed，不伪 sent");
    await delay(80);
    const cards = await service.getCards("a1");
    assert.equal(cards[0]!.state, "submitted", "底层迟到成功必须幂等补记 sent，getCards 不得永久停在假失败");
    assert.equal(sendCalls, 1, "迟到成功收敛不产生额外发送");
    const persisted = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((persisted as any).delivery, "sent");
    assert.equal(persisted.sendFailed, false);
  } finally {
    await service.dispose();
    console.warn = originalWarn;
  }
});

test("R117 M-01 原回执 pending→outcome_unknown→原请求后来 accepted：重试不第三次发送且最终自动收敛 sent", { timeout: 5000 }, async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1"));
  let sendCalls = 0;
  let resolveOriginal!: () => void;
  const { service } = makeService(paseo, {
    sendTimeoutMs: 25,
    send: async (agentId: string, text: string, opts: { messageId: string }) => {
      sendCalls += 1;
      if (sendCalls === 1) {
        return new Promise<void>(resolve => {
          resolveOriginal = () => {
            paseo.pushTimelineUserMessage(agentId, opts.messageId, text.split("\n")[0] ?? text, { turnId: "turn-original-accepted" });
            resolve();
          };
        });
      }
      throw new Error("agent_request_outcome_unknown");
    },
  });
  try {
    const first = await service.submit("a1", "c-1", "send_selected", ["opt-a"]);
    assert.equal(first.state, "send_failed");
    assert.equal(sendCalls, 1);
    const retried = await service.submit("a1", "c-1", "send_selected", ["opt-a"]);
    assert.equal(retried.state, "send_failed", "原回执仍 pending 且宿主回执未知时不得伪 sent");
    assert.equal(sendCalls, 2, "重试复用同 messageId；主机 pending 回执抛出 outcome_unknown 不触发新号");
    resolveOriginal();
    await delay(20);
    const cards = await service.getCards("a1");
    assert.equal(cards[0]!.state, "submitted", "原请求被受理后必须自动收敛，不再需要第三次手动重试");
    assert.equal(sendCalls, 2, "全程仅两次外发调用（原始+一次重试），没有第三次发送");
    const persisted = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((persisted as any).delivery, "sent");
  } finally {
    await service.dispose();
    console.warn = originalWarn;
  }
});

test("R117 M-01 原回执长期 pending：不伪 sent、保持可重试 failed，dispose 安全不泄漏", { timeout: 5000 }, async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1"));
  let sendCalls = 0;
  const { service } = makeService(paseo, {
    sendTimeoutMs: 25,
    send: async () => {
      sendCalls += 1;
      if (sendCalls === 1) return new Promise<void>(() => {});
      throw new Error("agent_request_outcome_unknown");
    },
  });
  try {
    const first = await service.submit("a1", "c-1", "send_selected", ["opt-a"]);
    assert.equal(first.state, "send_failed");
    const retried = await service.submit("a1", "c-1", "send_selected", ["opt-a"]);
    assert.equal(retried.state, "send_failed");
    await delay(30);
    const cards = await service.getCards("a1");
    assert.equal(cards[0]!.state, "send_failed", "宿主从未给出 accepted/queue 正证据时绝不能伪 sent");
    assert.equal(sendCalls, 2);
    const persisted = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((persisted as any).delivery, "failed");
    assert.equal(persisted.sendFailed, true);
  } finally {
    await service.dispose();
    console.warn = originalWarn;
  }
});

test("R117 M-01 dispose/重启交叉：pending 落盘后宿主 queue 持有原消息，重启核对 queued 补记 sent 零重投", { timeout: 5000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1", pendingSubmission()));
  const expectedId = choiceSubmitMessageId("a1", "c-1");
  paseo.pushQueueItem("a1", { messageId: expectedId, text: "重启前仍在队列", state: "queued" });
  const handlers = createChoiceHandlers({ paseo: paseo.api } as any) as any;
  try {
    await handlers.recoverPending(paseo.api);
    assert.equal(paseo.calls.send.length, 0, "重启核对发现 queue 持有原消息时绝不重投");
    assert.ok(paseo.calls.queueList.length >= 1);
    const persisted = paseo.readDoc("a1")!.cards["c-1"].submission!;
    assert.equal((persisted as any).delivery, "sent");
    assert.equal(persisted.sendFailed, false);
    const out = await handlers.control({ agentId: "a1", action: "get" }, { paseo: paseo.api });
    assert.equal(out.cards[0].state, "submitted");
  } finally {
    await handlers.dispose();
  }
});

test("R117 M-01 probe queue：时间线 absent 时区分 queued/absent/unknown，队列查询失败或畸形绝不误判 absent", { timeout: 5000 }, async () => {
  // 1) 时间线空、队列命中（messageId / clientMessageId / id 任一命中）→ queued。
  for (const field of ["messageId", "clientMessageId", "id"] as const) {
    const paseo = createFakePaseo();
    paseo.pushQueueItem("a1", { [field]: "m-queued", state: "queued" });
    const probe = await probeChoiceTimelineDelivery(paseo.api, "a1", "m-queued");
    assert.equal(probe.status, "queued", `${field}: 队列命中必须返回 queued 而不是 absent`);
  }
  // 2) 时间线空、队列无命中 → absent。
  {
    const paseo = createFakePaseo();
    paseo.pushQueueItem("a1", { messageId: "someone-else", state: "queued" });
    const probe = await probeChoiceTimelineDelivery(paseo.api, "a1", "m-absent");
    assert.equal(probe.status, "absent");
  }
  // 3) 队列查询抛错 → unknown，不误判 absent。
  {
    const paseo = createFakePaseo();
    paseo.setQueueFailure(new Error("queue.list transport down token=queue-secret-123456"));
    const probe = await probeChoiceTimelineDelivery(paseo.api, "a1", "m-err");
    assert.equal(probe.status, "unknown");
  }
  // 4) 时间线已 accepted 时即使队列查询失败仍 delivered。
  {
    const paseo = createFakePaseo();
    paseo.pushTimelineUserMessage("a1", "m-ok", "<submitted>", { turnId: "turn-ok" });
    paseo.setQueueFailure(new Error("queue unavailable"));
    const probe = await probeChoiceTimelineDelivery(paseo.api, "a1", "m-ok");
    assert.equal(probe.status, "delivered");
  }
  // 5) 时间线显式 rejected 即使队列同号也绝不 delivered/queued（严格拒绝证据优先）。
  {
    const paseo = createFakePaseo();
    paseo.pushQueueItem("a1", { messageId: "m-rej", state: "queued" });
    paseo.pushTimelineUserMessage("a1", "m-rej", "<submitted>", { turnId: "turn-rej", entry: { outcome: "rejected" } });
    const probe = await probeChoiceTimelineDelivery(paseo.api, "a1", "m-rej");
    assert.equal(probe.status, "unknown", "rejected 记录绝不因队列同号被当作已送达");
  }
});

test("R117 O-01 阶段一落盘 pending 后立即同步通知 onChoicesChanged；发送完成不再重复通知", { timeout: 5000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1"));
  const notifications: string[] = [];
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let releaseSend!: () => void;
  const { service } = makeService(paseo, {
    sendTimeoutMs: 3000,
    onChoicesChanged: (id: string) => notifications.push(id),
    send: async () => {
      markStarted();
      await new Promise<void>(resolve => { releaseSend = resolve; });
    },
  });
  try {
    const submitted = service.submit("a1", "c-1", "send_selected", ["opt-a"]);
    await started;
    assert.equal(notifications.filter(id => id === "a1").length, 1, "外发仍挂起时阶段一落盘 pending 必须已同步通知目标重评估");
    assert.equal((paseo.readDoc("a1")!.cards["c-1"].submission as any).delivery, "pending", "此时持久化仍为 pending");
    releaseSend();
    const view = await submitted;
    assert.equal(view.state, "submitted");
    assert.equal(notifications.filter(id => id === "a1").length, 1, "同一提交 promoteSent 后不得重复通知");
  } finally {
    await service.dispose();
  }
});

test("R117 O-01 failed→pending 重试阶段一立即通知，挂起发送期间目标已可重评估；最终仍只通知一次", { timeout: 5000 }, async () => {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", seededDoc("a1", failedSubmission()));
  const notifications: string[] = [];
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let releaseSend!: () => void;
  const { service } = makeService(paseo, {
    sendTimeoutMs: 3000,
    onChoicesChanged: (id: string) => notifications.push(id),
    send: async () => {
      markStarted();
      await new Promise<void>(resolve => { releaseSend = resolve; });
    },
  });
  try {
    const submitted = service.submit("a1", "c-1", "send_selected", ["opt-a"]);
    await started;
    assert.equal(notifications.filter(id => id === "a1").length, 1, "failed 重试恢复 pending 的阶段一即通知");
    assert.equal((paseo.readDoc("a1")!.cards["c-1"].submission as any).delivery, "pending");
    releaseSend();
    const view = await submitted;
    assert.equal(view.state, "submitted");
    assert.equal(notifications.filter(id => id === "a1").length, 1, "完成阶段不重复刷通知");
  } finally {
    await service.dispose();
  }
});
