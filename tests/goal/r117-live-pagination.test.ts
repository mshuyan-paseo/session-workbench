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
const CREATED_ASC_SORT = [{ key: "created_at", direction: "asc" }];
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

/** R235-r4 F-R3-01：忠实模拟 Paseo 0.23.1 的 cursorSort 绑定（首屏省略 sort 即宿主默认 updated_at DESC）。 */
function cursorSortKey(sort: unknown): string {
  const spec = Array.isArray(sort) && sort.length > 0 ? sort : [{ key: "updated_at", direction: "desc" }];
  return spec.map((item: any) => `${String(item?.key)}:${String(item?.direction)}`).join(",");
}

function encodeWireCursor(token: string, cursorSort: string): string {
  return Buffer.from(JSON.stringify({ token, cursorSort }), "utf8").toString("base64url");
}

function decodeWireCursor(raw: unknown): { token: string; cursorSort: string } | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (parsed && typeof parsed === "object" && typeof parsed.token === "string" && typeof parsed.cursorSort === "string") {
      return parsed as { token: string; cursorSort: string };
    }
  } catch { /* raw legacy/test token is not an encoded wire cursor */ }
  return null;
}

function bindCursorSort(pageInfo: any, cursorSort: string): any {
  if (!pageInfo || typeof pageInfo !== "object" || Array.isArray(pageInfo)) return pageInfo;
  const token = pageInfo.nextCursor;
  if (typeof token !== "string" || token.length === 0) return pageInfo;
  if (decodeWireCursor(token)) return pageInfo;
  return { ...pageInfo, nextCursor: encodeWireCursor(token, cursorSort) };
}

function createPagedPaseo(handler: (options: any, callNo: number) => any | Promise<any>) {
  const calls: any[] = [];
  const observers: any[] = [];
  const cursorErrors: string[] = [];
  let releases = 0;
  let unsubscribes = 0;
  const paseo = {
    calls,
    observers,
    cursorErrors,
    get releases() { return releases; },
    get unsubscribes() { return unsubscribes; },
    agents: {
      async list(options: any) {
        calls.push(structuredClone(options));
        let handlerOptions = options;
        if (!options?.subscribe) {
          const decoded = decodeWireCursor(options?.page?.cursor);
          if (decoded) {
            // 真实 0.23.1 pagination/cursor.js::decodeCursor：nextCursor 绑定签发时的 cursorSort，
            // 下一页请求 sort 必须完全一致，否则在调用 handler/宿主查询前即抛 CursorError。
            if (cursorSortKey(options.sort) !== decoded.cursorSort) {
              const message = "fetch_agents cursor does not match current sort";
              cursorErrors.push(message);
              const error = new Error(message);
              error.name = "CursorError";
              throw error;
            }
            handlerOptions = { ...options, page: { ...options.page, cursor: decoded.token } };
          }
        }
        const cursorSort = cursorSortKey(handlerOptions.sort);
        const res = await handler(handlerOptions, calls.length);
        const wireRes = { ...res, pageInfo: bindCursorSort(res?.pageInfo, cursorSort) };
        if (options?.subscribe) {
          const rawSnapshot = {
            requestId: "r117-req",
            subscriptionId: "r117-sub",
            entries: wireRes.entries,
            pageInfo: res?.pageInfo,
          };
          const wireSnapshot = { ...rawSnapshot, pageInfo: wireRes.pageInfo };
          const subscription = {
            subscriptionId: "r117-sub",
            ready: Promise.resolve(wireSnapshot),
            subscribe(observer: any) {
              const wrapped = {
                snapshot(snapshot: any) {
                  const encoded = snapshot && typeof snapshot === "object" && "pageInfo" in snapshot
                    ? { ...snapshot, pageInfo: bindCursorSort(snapshot.pageInfo, cursorSort) }
                    : snapshot;
                  observer.snapshot?.(encoded);
                },
                update(update: any) { observer.update?.(update); },
                error(error: any) { observer.error?.(error); },
              };
              observers.push(wrapped);
              // 与真实 OwnedSubscription.subscribe 一致：同步投递初始 snapshot（仅首屏）。
              wrapped.snapshot(rawSnapshot);
              return () => { unsubscribes += 1; };
            },
            async release() { releases += 1; },
          };
          return { ...wireSnapshot, subscription };
        }
        return wireRes;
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
    assert.deepEqual(paseo.cursorErrors, [], "首屏与补页 sort 必须一致，否则真实 0.23.1 抛 CursorError: fetch_agents cursor does not match current sort");
    assert.equal(paseo.calls.length, 2, "初始必须发出第一页（subscribe）+ 第二页（cursor）两次请求");
    assert.ok(paseo.calls[0].subscribe, "第一页带 subscribe 建立实时订阅");
    assert.equal(paseo.calls[0].page.limit, 200);
    assert.deepEqual(paseo.calls[0].sort, CREATED_ASC_SORT, "首屏订阅同样显式使用不可变 created_at ASC 排序");
    assert.equal(decodeWireCursor(paseo.calls[1].page.cursor)?.token, "cursor-2", "第二页必须沿 pageInfo.nextCursor 请求");
    assert.equal(decodeWireCursor(paseo.calls[1].page.cursor)?.cursorSort, "created_at:asc", "游标由首屏 created_at ASC 签发");
    assert.equal(paseo.calls[1].subscribe, undefined, "后续页是只读补齐，不重复建立订阅");
    assert.deepEqual(paseo.calls[1].sort, CREATED_ASC_SORT, "非订阅补页显式使用不可变 created_at ASC 排序");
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
    assert.deepEqual(paseo.cursorErrors, [], "初始首屏订阅与补页 sort 必须一致（真实 cursorSort 绑定校验）");
    assert.deepEqual(paseo.calls[0].sort, CREATED_ASC_SORT, "重连场景首屏订阅同样显式使用 created_at ASC 排序");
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
    assert.deepEqual(paseo.cursorErrors, [], "重连 snapshot 的 cursorSort 与非订阅补页 sort 必须一致");
    assert.equal(paseo.calls.length, 3, "重连 snapshot 有更多页时必须重新取完后续页");
    assert.equal(decodeWireCursor(paseo.calls[2].page.cursor)?.token, "cursor-2");
    assert.equal(decodeWireCursor(paseo.calls[2].page.cursor)?.cursorSort, "created_at:asc");
    assert.deepEqual(paseo.calls[2].sort, CREATED_ASC_SORT, "重连后的非订阅补页同样显式使用不可变 created_at ASC 排序");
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
    assert.deepEqual(paseo.cursorErrors, [], "O-R2-01 首屏与补页 sort 不一致会触发真实 0.23.1 CursorError: fetch_agents cursor does not match current sort");
    assert.equal(paseo.calls.length, 2, "首屏订阅 + 一次非订阅补页");
    assert.ok(paseo.calls[0].subscribe, "首屏保持 OwnedSubscriptions 订阅");
    assert.deepEqual(paseo.calls[0].sort, expectedSort, "r4 起首屏订阅同样显式携带 created_at ASC sort");
    assert.equal(paseo.calls[1].subscribe, undefined, "补页绝不重复订阅");
    assert.deepEqual(paseo.calls[1].filter, { includeArchived: false });
    assert.equal(paseo.calls[1].page.limit, 200);
    assert.equal(decodeWireCursor(paseo.calls[1].page.cursor)?.token, "cursor-2");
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
    assert.deepEqual(paseo.cursorErrors, [], "重连补页不得出现 cursorSort 不匹配");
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

test("R235-r4 F-R3-01 201 行会话：首屏订阅与初始/重连补页统一 created_at ASC，真实 cursorSort 绑定校验下第 2 页目标初始与重连均正常加载", { timeout: 5000 }, async () => {
  const page1 = Array.from({ length: 200 }, (_, index) => entry(`p1-${String(index).padStart(3, "0")}`, { waitingOn: 0 }));
  let page2Rows = [entry("target-page2", { waitingOn: 3, nextTurnPending: true })];
  const paseo = createPagedPaseo((options) => {
    if (options?.subscribe) {
      return { entries: page1, pageInfo: { hasMore: true, nextCursor: "cursor-page-2" } };
    }
    if (options?.page?.cursor === "cursor-page-2") {
      return { entries: page2Rows.map(row => structuredClone(row)), pageInfo: { hasMore: false, nextCursor: null } };
    }
    throw new Error(`unexpected page request cursor=${String(options?.page?.cursor)}`);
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
    assert.deepEqual(paseo.cursorErrors, [], "201 行首屏与初始补页 sort 必须一致，否则真实 0.23.1 抛 CursorError: fetch_agents cursor does not match current sort");
    assert.equal(paseo.calls.length, 2, "200 行首屏 + 第 2 页目标：必须发出首屏订阅与一次非订阅补页");
    assert.ok(paseo.calls[0].subscribe, "首屏使用 OwnedSubscriptions 订阅");
    assert.deepEqual(paseo.calls[0].sort, CREATED_ASC_SORT, "201 行首屏订阅显式 sort=created_at ASC");
    assert.deepEqual(paseo.calls[1].sort, CREATED_ASC_SORT, "201 行初始补页显式 sort=created_at ASC");
    assert.equal(paseo.calls[1].subscribe, undefined, "初始补页绝不重复订阅");
    assert.equal(decodeWireCursor(paseo.calls[1].page.cursor)?.token, "cursor-page-2");
    assert.equal(decodeWireCursor(paseo.calls[1].page.cursor)?.cursorSort, "created_at:asc", "nextCursor 内 cursorSort 由首屏 created_at ASC 签发");
    assert.equal(store.isAvailable(), true, "完整翻完 201 行后才可用");
    assert.equal(store.getSnapshot("p1-000")?.waitingOn, 0, "首屏第 1 行存在");
    assert.equal(store.getSnapshot("p1-199")?.waitingOn, 0, "首屏第 200 行存在");
    assert.equal(store.getSnapshot("target-page2")?.waitingOn, 3, "初始加载成功读取第 2 页目标真实运行态");
    assert.equal(store.getSnapshot("target-page2")?.nextTurnPending, true);

    // OwnedSubscriptions.restore 重投首屏 snapshot（仍 200 行 + hasMore 同一 cursorSort），目标已更新。
    page2Rows = [entry("target-page2", { waitingOn: 8, nextTurnPending: false })];
    paseo.observers[0].snapshot({
      entries: page1,
      pageInfo: { hasMore: true, nextCursor: "cursor-page-2" },
    });
    await flush();
    assert.deepEqual(paseo.cursorErrors, [], "201 行重连补页不得出现 CursorError");
    assert.equal(paseo.calls.length, 3, "重连只新增一次非订阅补页，不建立第二个订阅");
    assert.equal(paseo.calls[2].subscribe, undefined, "重连补页不重复订阅");
    assert.deepEqual(paseo.calls[2].sort, CREATED_ASC_SORT, "201 行重连补页显式 sort=created_at ASC");
    assert.equal(decodeWireCursor(paseo.calls[2].page.cursor)?.token, "cursor-page-2");
    assert.equal(decodeWireCursor(paseo.calls[2].page.cursor)?.cursorSort, "created_at:asc");
    assert.equal(store.isAvailable(), true, "重连完整翻完 201 行后恢复可用");
    assert.equal(store.getSnapshot("target-page2")?.waitingOn, 8, "重连后第 2 页目标加载为新值");
    assert.equal(store.getSnapshot("target-page2")?.nextTurnPending, false);
    assert.equal(scheduler.timers.length, 0, "完整成功后不得排重试");
  } finally {
    store.stop();
  }
});
