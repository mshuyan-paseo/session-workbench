import { test } from "node:test";
import assert from "node:assert/strict";
import { createGoalLiveStore } from "../../client/goal/live-runtime.ts";
import { CHOICES_METADATA_KEY } from "../../shared/choices.ts";

/**
 * 派单 196（R196）缺陷 1 红基线：GoalLiveStore 必须观察全量快照 agent.metadata[CHOICES_METADATA_KEY]，
 * 经唯一权威 summarizePendingChoices(metadata?.[CHOICES_METADATA_KEY], now) 派生出
 * pendingChoicesCount / pendingChoicesEarliestExpiresAt，供前端目标胶囊与服务端 decide() 同口径。
 */
function fakePaseo(entries: any[]) {
  const observers: any[] = [];
  return {
    observers,
    agents: {
      async list() {
        return {
          entries,
          pageInfo: { hasMore: false },
          subscription: {
            ready: Promise.resolve({ entries }),
            subscribe(observer: any) { observers.push(observer); return () => {}; },
            release: async () => {},
          },
        };
      },
    },
  } as any;
}

function pendingCard(patch: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    cardId: "r196-c1",
    inputKey: "r196-key",
    title: "R196 待确认卡片",
    mode: "multi",
    allowNote: false,
    groups: [],
    items: [{ id: "opt-a", label: "选项 A" }, { id: "opt-b", label: "选项 B" }],
    actions: [{ id: "send", label: "发送", kind: "primary", submitsSelections: true }],
    createdAt: now,
    expiresAt: now + 600_000,
    submission: null,
    resolved: null,
    ...patch,
  };
}

function choicesDoc(cards: Record<string, unknown>, patch: Record<string, unknown> = {}) {
  return {
    version: 1,
    agentId: "a",
    nextSeq: Object.keys(cards).length + 1,
    archivedAt: null,
    updatedAt: Date.now(),
    cards,
    ...patch,
  };
}

test("R196 live store: 从全量快照 metadata 观察待确认卡片数量与最早到期，并随 agent_update 更新", async () => {
  const expiry = Date.now() + 600_000;
  const doc = choicesDoc({ "r196-c1": pendingCard({ expiresAt: expiry }) });
  const paseo = fakePaseo([{ agent: { id: "a", waitingOn: 0, localWaitingOn: 0, nextTurnPending: false, metadata: { [CHOICES_METADATA_KEY]: doc } } }]);
  const store = createGoalLiveStore(paseo);
  let notifications = 0;
  store.subscribe(() => { notifications += 1; });
  try {
    await store.start();
    const first = store.get("a") as any;
    assert.ok(first, "store 应已播种 agent 快照");
    assert.equal(first.pendingChoicesCount, 1, "待确认卡片数量必须由权威 summarizePendingChoices 派生");
    assert.equal(first.pendingChoicesEarliestExpiresAt, expiry, "最早到期 earliestExpiresAt 必须透传");
    assert.ok(first.metadata && first.metadata[CHOICES_METADATA_KEY], "store 快照应保留全量 metadata 供后续重算/过期判断");
    assert.equal(notifications, 1);

    // 部分 upsert 不带 metadata：不得丢失已观察的待确认状态。
    paseo.observers[0].update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "a", waitingOn: 2 } } });
    const partial = store.get("a") as any;
    assert.equal(partial.waitingOn, 2);
    assert.equal(partial.pendingChoicesCount, 1, "缺少 metadata 的更新应保留既有有效待确认元数据");
    assert.equal(partial.pendingChoicesEarliestExpiresAt, expiry);

    // 提交/撤回/归档等导致待确认清零的元数据更新：立即重算并通知。
    const before = notifications;
    const submittedDoc = choicesDoc({
      "r196-c1": pendingCard({
        expiresAt: expiry,
        submission: { action: "send", selectedIds: ["opt-a"], messageId: "m-r196", submittedAt: Date.now(), sendFailed: false },
      }),
    }, { updatedAt: Date.now() + 1 });
    paseo.observers[0].update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "a", waitingOn: 0, localWaitingOn: 0, nextTurnPending: false, metadata: { [CHOICES_METADATA_KEY]: submittedDoc } } } });
    const cleared = store.get("a") as any;
    assert.equal(cleared.pendingChoicesCount, 0, "已提交卡片不再计入待确认");
    assert.equal(cleared.pendingChoicesEarliestExpiresAt, null);
    assert.ok(notifications > before, "待确认状态变化必须通知订阅者");
  } finally {
    store.stop();
  }
});

test("R196 live store: 已过期/已归档/损坏 metadata fail-closed 零待确认，且同值更新不重复通知", async () => {
  const now = Date.now();
  const expiredDoc = choicesDoc({ "r196-c1": pendingCard({ expiresAt: now - 1 }) }, { updatedAt: now });
  const paseo = fakePaseo([{ agent: { id: "a", waitingOn: 0, metadata: { [CHOICES_METADATA_KEY]: expiredDoc } } }]);
  const store = createGoalLiveStore(paseo);
  try {
    await store.start();
    const fields = store.get("a") as any;
    assert.equal(fields.pendingChoicesCount, 0, "expiresAt <= now 过期卡片不计待确认");
    assert.equal(fields.pendingChoicesEarliestExpiresAt, null);
    const snap = store.getSnapshot("a");
    let notifications = 0;
    store.subscribe(() => { notifications += 1; });
    // 同值 upsert（新对象但 choices 内容一致）保持稳定引用不通知。
    paseo.observers[0].update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "a", waitingOn: 0, metadata: { [CHOICES_METADATA_KEY]: { ...expiredDoc } } } } });
    assert.equal(notifications, 0, "待确认派生值未变化不应通知");
    assert.equal(store.getSnapshot("a"), snap, "同值更新保持引用稳定");
    // 损坏值 fail-closed。
    paseo.observers[0].update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "a", waitingOn: 0, metadata: { [CHOICES_METADATA_KEY]: { broken: true } } } } });
    assert.equal((store.get("a") as any).pendingChoicesCount, 0);
    assert.equal((store.get("a") as any).pendingChoicesEarliestExpiresAt, null);
  } finally {
    store.stop();
  }
});
