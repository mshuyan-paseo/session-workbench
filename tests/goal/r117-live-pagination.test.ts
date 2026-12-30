/**
 * R117（240-F4 终审 R-01）红基线：客户端目标实时观察完整分页。
 *
 * 真实 Paseo 0.22.4 agents.list 单页上限 200 条并返回 pageInfo.hasMore/nextCursor；
 * 目标会话位于第 2 页及以后时，旧实现只取首屏 200 条却宣称 isAvailable()=true，
 * 导致该目标 extra=null → live_missing → unknown 并错误显示「继续目标模式」。
 *
 * 验收：初始必须沿 nextCursor 翻完所有页后才标记观察可用；非法/空/回环游标、超页数上限、
 * 后续页失败一律 fail-closed 并走同一退避重试；重连 snapshot 同样完整分页后原子替换 fields。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createGoalLiveStore } from "../../client/goal/live-runtime.ts";

const MAX_PAGES = 50;
const flush = async (rounds = 12): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await new Promise<void>(resolve => setImmediate(resolve));
};

function entry(id: string, fields: Record<string, unknown> = {}) {
  return {
    agent: {
      id,
      waitingOn: 0,
      localWaitingOn: 0,
      nextTurnPending: false,
      ...fields,
    },
  };
}

function manualScheduler() {
  const timers: Array<{ callback: () => void; ms: number; cancelled: boolean }> = [];
  return {
    timers,
    setTimer(callback: () => void, ms: number) {
      const handle = { callback, ms, cancelled: false };
      timers.push(handle);
      return handle;
    },
    clearTimer(handle: any) {
      if (handle && typeof handle === "object") handle.cancelled = true;
    },
  };
}

function createPagedPaseo(handler: (options: any, callNo: number) => any | Promise<any>) {
  const calls: any[] = [];
  const observers: any[] = [];
  let releases = 0;
  let unsubscribes = 0;
  const paseo = {
    calls,
    observers,
    get releases() { return releases; },
    get unsubscribes() { return unsubscribes; },
    agents: {
      async list(options: any) {
        calls.push(structuredClone(options));
        const res = await handler(options, calls.length);
        if (options?.subscribe) {
          const snapshot = {
            requestId: "r117-req",
            subscriptionId: "r117-sub",
            entries: res.entries,
            pageInfo: res.pageInfo,
          };
          const subscription = {
            subscriptionId: "r117-sub",
            ready: Promise.resolve(snapshot),
            subscribe(observer: any) {
              observers.push(observer);
              // 与真实 OwnedSubscription.subscribe 一致：同步投递初始 snapshot（仅首屏）。
              observer.snapshot?.(snapshot);
              return () => { unsubscribes += 1; };
            },
            async release() { releases += 1; },
          };
          return { ...snapshot, subscription };
        }
        return res;
      },
    },
  } as any;
  return paseo;
}

test("R117 R-01 初始拉取沿 pageInfo.nextCursor 翻完所有页：第 2 页目标首次即得到真实运行态", { timeout: 5000 }, async () => {
  const page1 = Array.from({ length: 200 }, (_, index) => entry(`p1-${String(index).padStart(3, "0")}`, { waitingOn: 0 }));
  const page2 = [
    entry("target-on-page2", { waitingOn: 3, localWaitingOn: 1, nextTurnPending: true, pendingPermissions: [1, 2] }),
    entry("page2-sibling", { waitingOn: 0 }),
  ];
  const paseo = createPagedPaseo((options) => {
    if (options?.subscribe) {
      return { entries: page1, pageInfo: { hasMore: true, nextCursor: "cursor-2" } };
    }
    if (options?.page?.cursor === "cursor-2") {
      return { entries: page2, pageInfo: { hasMore: false, nextCursor: null } };
    }
    throw new Error(`unexpected page request ${JSON.stringify(options)}`);
  });
  const scheduler = manualScheduler();
  const store = createGoalLiveStore(paseo, {
    baseDelayMs: 20,
    maxDelayMs: 80,
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
    warn: () => {},
  } as any);
  try {
    await store.start();
    assert.equal(paseo.calls.length, 2, "初始必须发出第一页（subscribe）+ 第二页（cursor）两次请求");
    assert.ok(paseo.calls[0].subscribe, "第一页带 subscribe 建立实时订阅");
    assert.equal(paseo.calls[0].page.limit, 200);
    assert.equal(paseo.calls[1].page.cursor, "cursor-2", "第二页必须沿 pageInfo.nextCursor 请求");
    assert.equal(paseo.calls[1].subscribe, undefined, "后续页是只读补齐，不重复建立订阅");
    assert.deepEqual(paseo.calls[1].sort, [{ key: "created_at", direction: "asc" }], "非订阅补页显式使用不可变 created_at ASC 排序");
    assert.equal(store.isAvailable(), true, "全部页加载成功后才标记观察可用");
    const target = store.getSnapshot("target-on-page2") as any;
    assert.ok(target, "第 2 页目标必须进入完整快照，而不是 null → live_missing → unknown");
    assert.equal(target.waitingOn, 3);
    assert.equal(target.localWaitingOn, 1);
    assert.equal(target.nextTurnPending, true);
    assert.equal(target.pendingPermissions, 2);
    assert.ok(store.getSnapshot("p1-000"), "首屏页条目同样存在");
    assert.ok(store.getSnapshot("page2-sibling"), "第 2 页其他条目也在完整快照内");
    assert.equal(scheduler.timers.length, 0, "完整成功后不排重试");
  } finally {
    store.stop();
  }
});

test("R117 R-01 第 2 页后续 agent_update 实时生效；重连 snapshot 重新翻完各页后原子替换", { timeout: 5000 }, async () => {
  const page1 = Array.from({ length: 200 }, (_, index) => entry(`p1-${String(index).padStart(3, "0")}`, { waitingOn: 0 }));
  let page2Rows = [
    entry("target-on-page2", { waitingOn: 1 }),
    entry("page2-old", { waitingOn: 2 }),
  ];
  const paseo = createPagedPaseo((options) => {
    if (options?.subscribe) {
      return { entries: page1, pageInfo: { hasMore: true, nextCursor: "cursor-2" } };
    }
    if (options?.page?.cursor === "cursor-2") {
      return { entries: page2Rows.map(row => structuredClone(row)), pageInfo: { hasMore: false, nextCursor: null } };
    }
    throw new Error(`unexpected page request ${JSON.stringify(options)}`);
  });
  const scheduler = manualScheduler();
  const store = createGoalLiveStore(paseo, {
    baseDelayMs: 20,
    maxDelayMs: 80,
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
    warn: () => {},
  } as any);
  try {
    await store.start();
    assert.equal(store.getSnapshot("target-on-page2")?.waitingOn, 1);
    assert.equal(paseo.calls.length, 2);
    // 第 2 页目标收到 agent_update：实时字段照常更新。
    paseo.observers[0].update({
      type: "agent_update",
      payload: { kind: "upsert", agent: { id: "target-on-page2", waitingOn: 6, localWaitingOn: 2, nextTurnPending: false } },
    });
    assert.equal(store.getSnapshot("target-on-page2")?.waitingOn, 6);
    assert.equal(store.getSnapshot("target-on-page2")?.localWaitingOn, 2);

    let notifications = 0;
    const availabilitySeen: boolean[] = [];
    store.subscribe(() => { notifications += 1; availabilitySeen.push(store.isAvailable()); });
    // 真实 OwnedSubscriptions.restore()：复用同一 observer 重投最新 snapshot（仍只带首屏 200 条 + hasMore）。
    page2Rows = [
      entry("target-on-page2", { waitingOn: 9, localWaitingOn: 0, nextTurnPending: true }),
      entry("page2-new", { waitingOn: 4 }),
    ];
    paseo.observers[0].snapshot({
      entries: [entry("p1-000", { waitingOn: 7 })],
      pageInfo: { hasMore: true, nextCursor: "cursor-2" },
    });
    await flush();
    assert.equal(paseo.calls.length, 3, "重连 snapshot 有更多页时必须重新取完后续页");
    assert.equal(paseo.calls[2].page.cursor, "cursor-2");
    assert.deepEqual(paseo.calls[2].sort, [{ key: "created_at", direction: "asc" }], "重连后的非订阅补页同样显式使用不可变 created_at ASC 排序");
    assert.equal(store.isAvailable(), true, "完整分页加载完成后才恢复可用");
    assert.equal(store.getSnapshot("target-on-page2")?.waitingOn, 9, "第 2 页目标更新为新快照值");
    assert.equal(store.getSnapshot("target-on-page2")?.nextTurnPending, true);
    assert.equal(store.getSnapshot("page2-new")?.waitingOn, 4, "第 2 页新增会话进入快照");
    assert.equal(store.getSnapshot("page2-old"), null, "新完整快照中已缺席的第 2 页旧会话必须清除");
    assert.equal(store.getSnapshot("p1-001"), null, "新完整快照中缺席的首屏旧会话同样清除");
    assert.equal(store.getSnapshot("p1-000")?.waitingOn, 7, "首屏仍在的会话原子更新");
    // R117 复审 Y-01：多页重连先通知一次可用性 true→false（清空旧缓存、禁止暴露半成品），
    // 补页全部完成后先置可用再通知一次最终原子替换；两次均为可用性翻转所需，完整字段只在第二次后对外可见。
    assert.equal(notifications, 2, "多页重连必须通知失效与最终原子完成各一次");
    assert.deepEqual(availabilitySeen, [false, true], "通知回调内可用性严格按 invalid→valid 翻转");
    assert.equal(scheduler.timers.length, 0, "重连分页成功不排重建定时器");
  } finally {
    store.stop();
  }
});

test("R117 R-01 非法/空/缺失游标、回环、下一页失败一律 fail-closed：不可用、释放句柄、退避重试", { timeout: 8000 }, async () => {
  const firstPage = [entry("p1", { waitingOn: 1 })];
  const cases: Array<{ name: string; handler: (options: any, callNo: number) => any }> = [
    { name: "hasMore=true 但 nextCursor=null", handler: () => ({ entries: firstPage, pageInfo: { hasMore: true, nextCursor: null } }) },
    { name: "hasMore=true 但 nextCursor 为空串", handler: () => ({ entries: firstPage, pageInfo: { hasMore: true, nextCursor: "" } }) },
    { name: "hasMore=true 但 nextCursor 纯空白", handler: () => ({ entries: firstPage, pageInfo: { hasMore: true, nextCursor: "   " } }) },
    { name: "hasMore=true 但 nextCursor 非字符串", handler: () => ({ entries: firstPage, pageInfo: { hasMore: true, nextCursor: 123 } }) },
    { name: "初始响应缺少 pageInfo", handler: () => ({ entries: firstPage }) },
    {
      name: "下一页 entries 非数组",
      handler: (options: any) => options?.subscribe
        ? { entries: firstPage, pageInfo: { hasMore: true, nextCursor: "c2" } }
        : { entries: "not-array", pageInfo: { hasMore: false } },
    },
    {
      name: "下一页查询抛错",
      handler: (options: any) => {
        if (options?.subscribe) return { entries: firstPage, pageInfo: { hasMore: true, nextCursor: "c2" } };
        throw new Error("page-2 transport down token=page-secret-123456");
      },
    },
    {
      name: "分页游标回环",
      handler: (options: any) => ({ entries: firstPage, pageInfo: { hasMore: true, nextCursor: "c-same" } }),
    },
  ];
  for (const variant of cases) {
    const paseo = createPagedPaseo(variant.handler);
    const scheduler = manualScheduler();
    const store = createGoalLiveStore(paseo, {
      baseDelayMs: 20,
      maxDelayMs: 80,
      setTimer: scheduler.setTimer,
      clearTimer: scheduler.clearTimer,
      warn: () => {},
    } as any);
    try {
      await store.start();
      await flush(4);
      assert.equal(store.isAvailable(), false, `${variant.name}: 分页不完整必须不可用（fail-closed）`);
      assert.equal(store.getSnapshot("p1"), null, `${variant.name}: 不完整快照不得对外暴露`);
      assert.ok(paseo.releases >= 1, `${variant.name}: 必须释放已取得的订阅句柄`);
      assert.ok(scheduler.timers.length >= 1, `${variant.name}: 必须安排受控退避重试`);
      assert.equal(scheduler.timers[0]!.ms, 20);
      // 旧定时器误触/stop 后不得再重试。
      store.stop();
      const callsBefore = paseo.calls.length;
      scheduler.timers[0]!.callback();
      await flush(4);
      assert.equal(paseo.calls.length, callsBefore, `${variant.name}: stop 后旧退避回调不得再发请求`);
    } finally {
      store.stop();
    }
  }
});

test("R117 R-01 页数上限 fail-closed：无限 hasMore/游标不循环，达到合理上限即不可用并退避", { timeout: 8000 }, async () => {
  const paseo = createPagedPaseo((options: any) => {
    if (options?.subscribe) return { entries: [entry("p1")], pageInfo: { hasMore: true, nextCursor: "cursor-1" } };
    const cursor = String(options?.page?.cursor ?? "");
    const n = Number(cursor.replace("cursor-", ""));
    return { entries: [entry(`page-${n + 1}`)], pageInfo: { hasMore: true, nextCursor: `cursor-${n + 1}` } };
  });
  const scheduler = manualScheduler();
  const store = createGoalLiveStore(paseo, {
    baseDelayMs: 20,
    maxDelayMs: 80,
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
    warn: () => {},
  } as any);
  try {
    await store.start();
    await flush(4);
    assert.equal(paseo.calls.length, MAX_PAGES, `必须在 ${MAX_PAGES} 页上限处停止，实际 ${paseo.calls.length}`);
    assert.equal(store.isAvailable(), false);
    assert.equal(store.getSnapshot("page-2"), null);
    assert.ok(paseo.releases >= 1, "超页数上限必须释放订阅句柄");
    assert.ok(scheduler.timers.length >= 1, "超页数上限走退避重试");
  } finally {
    store.stop();
  }
});

test("R117 R-01 分页失败后仅完整恢复才可用：退避重试成功拿到第 2 页目标", { timeout: 5000 }, async () => {
  let attempt = 0;
  const page1 = [entry("p1", { waitingOn: 0 })];
  const paseo = createPagedPaseo((options: any) => {
    if (options?.subscribe) {
      attempt += 1;
      if (attempt === 1) return { entries: page1, pageInfo: { hasMore: true, nextCursor: "" } };
      return { entries: page1, pageInfo: { hasMore: true, nextCursor: "cursor-2" } };
    }
    if (options?.page?.cursor === "cursor-2") return { entries: [entry("target-recovered", { waitingOn: 5 })], pageInfo: { hasMore: false } };
    throw new Error(`unexpected ${JSON.stringify(options)}`);
  });
  const scheduler = manualScheduler();
  const store = createGoalLiveStore(paseo, {
    baseDelayMs: 20,
    maxDelayMs: 80,
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
    warn: () => {},
  } as any);
  try {
    await store.start();
    assert.equal(store.isAvailable(), false);
    assert.equal(scheduler.timers.length, 1);
    scheduler.timers[0]!.callback();
    await flush();
    assert.equal(store.isAvailable(), true, "下一次完整分页成功后才可用");
    assert.equal(store.getSnapshot("target-recovered")?.waitingOn, 5);
    assert.equal(scheduler.timers.length, 1, "成功不再排新定时器");
  } finally {
    store.stop();
  }
});

test("R117 R-01 分页在途 stop：释放订阅、绝不写入部分页、卸载后零重试", { timeout: 5000 }, async () => {
  let releasePage2!: (value: any) => void;
  let callNo = 0;
  const paseo = createPagedPaseo((options: any) => {
    callNo += 1;
    if (callNo === 1) return { entries: [entry("p1")], pageInfo: { hasMore: true, nextCursor: "cursor-2" } };
    return new Promise(resolve => { releasePage2 = resolve; });
  });
  const scheduler = manualScheduler();
  const store = createGoalLiveStore(paseo, {
    baseDelayMs: 20,
    maxDelayMs: 80,
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
    warn: () => {},
  } as any);
  const starting = store.start();
  await flush(4);
  assert.equal(callNo, 2, "应在等待第二页");
  assert.equal(store.isAvailable(), false, "第二页未返回前不可用");
  store.stop();
  releasePage2({ entries: [entry("target-page2", { waitingOn: 8 })], pageInfo: { hasMore: false } });
  await starting;
  await flush(4);
  assert.equal(store.getSnapshot("target-page2"), null, "stop 后绝不写入分页结果");
  assert.equal(store.getSnapshot("p1"), null);
  assert.ok(paseo.releases >= 1, "在途分页被 stop 后必须释放订阅句柄");
  assert.equal(scheduler.timers.length, 0, "stop 后不得排重试");
});

test("R235-r3 O-R2-01 非订阅补页显式携带不可变 created_at ASC sort，且不破坏 OwnedSubscriptions 订阅/实时更新/重连语义", { timeout: 5000 }, async () => {
  const expectedSort = [{ key: "created_at", direction: "asc" }];
  const page1 = [entry("p1-000", { waitingOn: 0 })];
  let page2Rows = [entry("target-page2", { waitingOn: 2 })];
  const paseo = createPagedPaseo((options) => {
    if (options?.subscribe) {
      return { entries: page1, pageInfo: { hasMore: true, nextCursor: "cursor-2" } };
    }
    if (options?.page?.cursor === "cursor-2") {
      return { entries: page2Rows.map(row => structuredClone(row)), pageInfo: { hasMore: false, nextCursor: null } };
    }
    throw new Error(`unexpected page request ${JSON.stringify(options)}`);
  });
  const scheduler = manualScheduler();
  const store = createGoalLiveStore(paseo, {
    baseDelayMs: 20,
    maxDelayMs: 80,
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
    warn: () => {},
  } as any);
  try {
    await store.start();
    assert.equal(paseo.calls.length, 2, "首屏订阅 + 一次非订阅补页");
    assert.ok(paseo.calls[0].subscribe, "首屏保持 OwnedSubscriptions 订阅");
    assert.equal(paseo.calls[1].subscribe, undefined, "补页绝不重复订阅");
    assert.deepEqual(paseo.calls[1].filter, { includeArchived: false });
    assert.equal(paseo.calls[1].page.limit, 200);
    assert.equal(paseo.calls[1].page.cursor, "cursor-2");
    assert.deepEqual(paseo.calls[1].sort, expectedSort, "补页实参必须显式携带不可变 created_at ASC sort");
    assert.equal(store.isAvailable(), true);
    assert.equal(store.getSnapshot("target-page2")?.waitingOn, 2);

    // 既有订阅实时更新仍生效。
    paseo.observers[0].update({
      type: "agent_update",
      payload: { kind: "upsert", agent: { id: "target-page2", waitingOn: 5, localWaitingOn: 1, nextTurnPending: true } },
    });
    assert.equal(store.getSnapshot("target-page2")?.waitingOn, 5);

    // 重连 snapshot 仍只重取非订阅后续页，复用同一订阅且重新带 sort。
    page2Rows = [entry("target-page2", { waitingOn: 7 }), entry("target-reconnect-new", { waitingOn: 3 })];
    paseo.observers[0].snapshot({
      entries: [entry("p1-000", { waitingOn: 0 })],
      pageInfo: { hasMore: true, nextCursor: "cursor-2" },
    });
    await flush();
    assert.equal(paseo.calls.length, 3, "重连只新增一次非订阅补页");
    assert.equal(paseo.calls[2].subscribe, undefined, "重连补页仍不建立第二个订阅");
    assert.deepEqual(paseo.calls[2].sort, expectedSort, "重连补页同样显式携带 sort");
    assert.equal(store.isAvailable(), true);
    assert.equal(store.getSnapshot("target-page2")?.waitingOn, 7);
    assert.equal(store.getSnapshot("target-reconnect-new")?.waitingOn, 3);
    assert.equal(scheduler.timers.length, 0, "完整补页后不排重试");
  } finally {
    store.stop();
  }
});
