import { test } from "node:test";
import assert from "node:assert/strict";
import { createGoalLiveStore } from "../../client/goal/live-runtime.ts";

/**
 * 派单 58 §3.1 客户端降级口径：createGoalLiveStore 经官方 agents.list({subscribe}) 观察
 * 补齐 useAgent 投影缺失的 waitingOn/localWaitingOn/nextTurnPending；观察不可用静默降级。
 */

function fakePaseo(entries: any[], opts: { throwOnList?: boolean } = {}) {
  const observers: any[] = [];
  return {
    observers,
    agents: {
      async list() {
        if (opts.throwOnList) throw new Error("宿主不支持");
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

test("live store：从 agent_update upsert 补齐 waitingOn/localWaitingOn/nextTurnPending", async () => {
  const paseo = fakePaseo([{ agent: { id: "a", waitingOn: 2, localWaitingOn: 1, nextTurnPending: true } }]);
  const store = createGoalLiveStore(paseo);
  await store.start();
  assert.deepEqual(store.get("a"), { waitingOn: 2, localWaitingOn: 1, nextTurnPending: true });
  // 状态变化更新。
  paseo.observers[0].update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "a", waitingOn: 0, localWaitingOn: 0, nextTurnPending: false } } });
  assert.deepEqual(store.get("a"), { waitingOn: 0, localWaitingOn: 0, nextTurnPending: false });
  // remove 清除。
  paseo.observers[0].update({ type: "agent_update", payload: { kind: "remove", agentId: "a" } });
  assert.equal(store.get("a"), null);
  store.stop();
});

test("live store：重连 snapshot 重新播种；stop 后清空", async () => {
  const paseo = fakePaseo([{ agent: { id: "a", waitingOn: 3 } }]);
  const store = createGoalLiveStore(paseo);
  await store.start();
  assert.equal(store.get("a")!.waitingOn, 3);
  paseo.observers[0].snapshot({ entries: [{ agent: { id: "a", waitingOn: 5 } }] });
  assert.equal(store.get("a")!.waitingOn, 5);
  store.stop();
  assert.equal(store.get("a"), null);
});

test("live store 降级：paseo 缺省或 list 失败时 get 返回 null，绝不编造字段", async () => {
  const none = createGoalLiveStore(null);
  await none.start();
  assert.equal(none.get("a"), null);
  const broken = createGoalLiveStore(fakePaseo([], { throwOnList: true }));
  await broken.start();
  assert.equal(broken.get("a"), null);
});

// ---- 返工 1 §2：标准外部 store（subscribe + 稳定引用 getSnapshot） ----
test("返工1 §2：值变化通知订阅者；值未变化不通知且 getSnapshot 引用稳定", async () => {
  const paseo = fakePaseo([{ agent: { id: "a", waitingOn: 2, localWaitingOn: 0, nextTurnPending: false } }]);
  const store = createGoalLiveStore(paseo);
  let notifications = 0;
  const unsub = store.subscribe(() => { notifications++; });
  await store.start();
  assert.equal(notifications, 1, "首次播种通知");
  const snap1 = store.getSnapshot("a");
  // 相同值再次 upsert：不通知、引用不变。
  paseo.observers[0].update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "a", waitingOn: 2, localWaitingOn: 0, nextTurnPending: false } } });
  assert.equal(notifications, 1, "值未变化不通知");
  assert.equal(store.getSnapshot("a"), snap1, "引用稳定");
  // 值变化：通知、引用更新。
  paseo.observers[0].update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "a", waitingOn: 0, localWaitingOn: 0, nextTurnPending: false } } });
  assert.equal(notifications, 2, "值变化通知");
  assert.notEqual(store.getSnapshot("a"), snap1);
  assert.equal(store.getSnapshot("a")!.waitingOn, 0);
  // 其他 agentId 变化也通知（全局监听），但本 agentId 引用不变（React 按快照 bail-out）。
  paseo.observers[0].update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "b", waitingOn: 1 } } });
  assert.equal(notifications, 3);
  assert.equal(store.getSnapshot("a"), store.getSnapshot("a"));
  unsub();
  paseo.observers[0].update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "a", waitingOn: 9 } } });
  assert.equal(notifications, 3, "退订后不再通知");
  store.stop();
});

test("返工1 §2：remove 通知；getSnapshot 缺省恒 null（稳定）", async () => {
  const paseo = fakePaseo([{ agent: { id: "a", waitingOn: 1 } }]);
  const store = createGoalLiveStore(paseo);
  let notifications = 0;
  store.subscribe(() => { notifications++; });
  await store.start();
  assert.equal(store.getSnapshot("missing"), null);
  paseo.observers[0].update({ type: "agent_update", payload: { kind: "remove", agentId: "a" } });
  assert.equal(notifications, 2);
  assert.equal(store.getSnapshot("a"), null);
  store.stop();
});
