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
