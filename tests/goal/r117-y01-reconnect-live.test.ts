/**
 * R117 复审（240-F4-r117）红基线：重连多页补全期间可用性翻转必须通知；畸形分页/重连输入严格 fail-closed。
 *
 * R117-Y01：v0.6.3 审后 R-01 多页重连把 snapshotComplete 置 false 却保留旧缓存且不通知，
 * 同值补页完成也不通知，已挂载订阅者可在 hydration 中退回 unknown 后永久卡住。
 * R117-S01：pageInfo.hasMore===undefined 不得被当作完整末页；重连 snapshot.entries 非数组必须
 * breakConnection 清缓存/释放订阅/退避重连，绝不静默 return 留旧可用态。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createGoalLiveStore } from "../../client/goal/live-runtime.ts";

const flush = async (rounds = 12): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await new Promise<void>(resolve => setImmediate(resolve));
};

function entry(id: string, fields: Record<string, unknown> = {}) {
  return { agent: { id, waitingOn: 0, localWaitingOn: 0, nextTurnPending: false, ...fields } };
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

function createPagedPaseo(handler: (options: any, callNo: number) => any | Promise<any>, meta: { deviceId?: string } = {}) {
  const calls: any[] = [];
  const observers: any[] = [];
  let releases = 0;
  let unsubscribes = 0;
  const paseo = {
    calls, observers,
    get releases() { return releases; },
    get unsubscribes() { return unsubscribes; },
    agents: {
      async list(options: any) {
        calls.push(structuredClone(options));
        const res = await handler(options, calls.length);
        if (options?.subscribe) {
          const snapshot = {
            requestId: "r117-y01-req",
            subscriptionId: "r117-y01-sub",
            entries: res.entries,
            pageInfo: res.pageInfo,
            ...(meta.deviceId !== undefined ? { deviceId: meta.deviceId } : {}),
          };
          const subscription = {
            subscriptionId: "r117-y01-sub",
            ready: Promise.resolve(snapshot),
            subscribe(observer: any) {
              observers.push(observer);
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

test("R117 Y-01 多页重连失联通知→同值补页恢复通知：getSnapshot 可观测失效/重建，isAvailable 翻转同步可读", { timeout: 5000 }, async () => {
  // 初始连接本身也分两页：完整快照含 p1(waitingOn=1) 与 p2(waitingOn=2)。
  let reconnectPage2: ((value: any) => void) | null = null;
  let cursorCalls = 0;
  const paseo = createPagedPaseo((options) => {
    if (options?.subscribe) {
      return { entries: [entry("p1", { waitingOn: 1 })], pageInfo: { hasMore: true, nextCursor: "cursor-2" } };
    }
    if (options?.page?.cursor === "cursor-2") {
      cursorCalls += 1;
      const page2 = { entries: [entry("p2", { waitingOn: 2 })], pageInfo: { hasMore: false, nextCursor: null } };
      if (cursorCalls === 1) return page2; // 初始补齐立即返回
      // 重连补齐第 2 页：延后返回，精确控制 hydration 窗口。
      return new Promise(resolve => { reconnectPage2 = resolve; });
    }
    throw new Error(`unexpected page request ${JSON.stringify(options)}`);
  });
  const scheduler = manualScheduler();
  const store = createGoalLiveStore(paseo, {
    baseDelayMs: 20, maxDelayMs: 80, setTimer: scheduler.setTimer, clearTimer: scheduler.clearTimer, warn: () => {},
  } as any);
  try {
    await store.start();
    assert.equal(store.isAvailable(), true, "初始多页补齐后可用");
    const beforeP1 = store.getSnapshot("p1");
    const beforeP2 = store.getSnapshot("p2");
    assert.equal(beforeP1?.waitingOn, 1);
    assert.equal(beforeP2?.waitingOn, 2);
    const notifications: Array<{ available: boolean; p1: unknown; p2: unknown }> = [];
    store.subscribe(() => notifications.push({ available: store.isAvailable(), p1: store.getSnapshot("p1"), p2: store.getSnapshot("p2") }));

    // 真实 OwnedSubscriptions.restore()：复用 observer 重投首屏 + hasMore=true（第 2 页 pending）。
    paseo.observers[0].snapshot({ entries: [entry("p1", { waitingOn: 1 })], pageInfo: { hasMore: true, nextCursor: "cursor-2" } });
    assert.equal(store.isAvailable(), false, "多页重连进入补页窗口即不可用");
    assert.equal(store.getSnapshot("p1"), null, "失效必须清空对外快照（旧缓存不可见）");
    assert.equal(store.getSnapshot("p2"), null, "失效清除所有旧会话快照");
    assert.equal(notifications.length, 1, "true→false 失效必须立刻同步通知一次订阅者");
    assert.equal(notifications[0]!.available, false, "通知回调内同步读到不可用");
    assert.equal(notifications[0]!.p1, null);
    await flush(4);
    assert.equal(typeof reconnectPage2, "function", "重连后已发起第 2 页请求并等待其返回");
    assert.equal(notifications.length, 1, "等待补页期间不应有伪完成通知");

    // 第 2 页返回与重连前相同的真实值：可用性恢复也必须通知，且引用/值可观测地重建。
    reconnectPage2!({ entries: [entry("p2", { waitingOn: 2 })], pageInfo: { hasMore: false, nextCursor: null } });
    await flush();
    assert.equal(store.isAvailable(), true, "全部补页完成后恢复可用");
    assert.equal(notifications.length, 2, "false→true 恢复必须再通知订阅者（同值重连也不得静默）");
    assert.equal(notifications[1]!.available, true, "最终通知回调内已先置 snapshotComplete=true，isAvailable 同步可读 true");
    const afterP1 = store.getSnapshot("p1");
    const afterP2 = store.getSnapshot("p2");
    assert.equal(afterP1?.waitingOn, 1);
    assert.equal(afterP2?.waitingOn, 2);
    assert.notEqual(afterP1, beforeP1, "重连后对外引用已重建（失效清空后重装），React 可感知变化");
    assert.notEqual(afterP2, beforeP2);
    assert.equal(notifications[1]!.p1, afterP1);
    assert.equal(notifications[1]!.p2, afterP2);
    assert.equal(scheduler.timers.length, 0, "正常同值恢复不排重试");
  } finally {
    store.stop();
  }
});

test("R117 Y-01 补页空结果/最终状态通知：即使补页完成清空全部字段也必须完成可用性恢复通知", { timeout: 5000 }, async () => {
  // 初始为空快照也算可用；重连带 hasMore 后进入失效窗口，补页仍为空时恢复可用必须有最终通知。
  let releasePage2: ((value: any) => void) | null = null;
  let cursorCalls = 0;
  const paseo = createPagedPaseo((options) => {
    if (options?.subscribe) return { entries: [], pageInfo: { hasMore: false } };
    if (options?.page?.cursor === "cursor-empty") {
      cursorCalls += 1;
      return new Promise(resolve => { releasePage2 = resolve; });
    }
    throw new Error(`unexpected page ${JSON.stringify(options)}`);
  });
  const scheduler = manualScheduler();
  const store = createGoalLiveStore(paseo, {
    baseDelayMs: 20, maxDelayMs: 80, setTimer: scheduler.setTimer, clearTimer: scheduler.clearTimer, warn: () => {},
  } as any);
  try {
    await store.start();
    assert.equal(store.isAvailable(), true);
    const seen: boolean[] = [];
    store.subscribe(() => seen.push(store.isAvailable()));
    paseo.observers[0].snapshot({ entries: [], pageInfo: { hasMore: true, nextCursor: "cursor-empty" } });
    assert.deepEqual(seen, [false], "空缓存下可用性 true→false 翻转仍必须通知");
    await flush(4);
    releasePage2!({ entries: [], pageInfo: { hasMore: false, nextCursor: null } });
    await flush();
    assert.equal(cursorCalls, 1);
    assert.equal(store.isAvailable(), true);
    assert.deepEqual(seen, [false, true], "补页空结果完成也必须发出最终可用性恢复通知");
  } finally {
    store.stop();
  }
});

test("R117 S-01 初始页 pageInfo 缺失 hasMore / hasMore 非布尔一律 fail-closed：不可用、不暴露快照、释放并退避", { timeout: 8000 }, async () => {
  const firstPage = [entry("p1", { waitingOn: 1 }), entry("p2", { waitingOn: 2 })];
  const malformed: Array<{ name: string; pageInfo: unknown }> = [
    { name: "pageInfo:{} 缺失 hasMore", pageInfo: {} },
    { name: "hasMore:undefined 显式", pageInfo: { hasMore: undefined, nextCursor: null } },
    { name: "hasMore:null", pageInfo: { hasMore: null } },
    { name: "hasMore:'false' 字符串", pageInfo: { hasMore: "false" } },
    { name: "hasMore:0 数字", pageInfo: { hasMore: 0 } },
  ];
  for (const variant of malformed) {
    const paseo = createPagedPaseo(() => ({ entries: firstPage, pageInfo: variant.pageInfo }));
    const scheduler = manualScheduler();
    const warnings: string[] = [];
    const store = createGoalLiveStore(paseo, {
      baseDelayMs: 20, maxDelayMs: 80, setTimer: scheduler.setTimer, clearTimer: scheduler.clearTimer, warn: (line: string) => warnings.push(String(line)),
    } as any);
    try {
      await store.start();
      await flush(4);
      assert.equal(store.isAvailable(), false, `${variant.name}: 非法 pageInfo 必须 fail-closed 不可用`);
      assert.equal(store.getSnapshot("p1"), null, `${variant.name}: 不完整/非法快照不得对外暴露首屏缓存`);
      assert.equal(store.getSnapshot("p2"), null, `${variant.name}: 第 2 页目标不得被宣称缺失`);
      assert.ok(paseo.releases >= 1, `${variant.name}: 必须释放订阅句柄`);
      assert.ok(scheduler.timers.length >= 1, `${variant.name}: 必须安排退避重试`);
      assert.equal(scheduler.timers[0]!.ms, 20);
      assert.ok(warnings.some(line => line.includes("hasMore")), `${variant.name}: 告警应指明 hasMore 非法且已脱敏`);
    } finally {
      store.stop();
    }
  }
});

test("R117 S-01 后续页 pageInfo 缺失 hasMore 同样拒收：不把未声明的末页当完整快照", { timeout: 5000 }, async () => {
  const paseo = createPagedPaseo((options) => {
    if (options?.subscribe) return { entries: [entry("p1", { waitingOn: 1 })], pageInfo: { hasMore: true, nextCursor: "c2" } };
    if (options?.page?.cursor === "c2") return { entries: [entry("p2", { waitingOn: 2 })], pageInfo: {} };
    throw new Error(`unexpected page ${JSON.stringify(options)}`);
  });
  const scheduler = manualScheduler();
  const store = createGoalLiveStore(paseo, {
    baseDelayMs: 20, maxDelayMs: 80, setTimer: scheduler.setTimer, clearTimer: scheduler.clearTimer, warn: () => {},
  } as any);
  try {
    await store.start();
    await flush(4);
    assert.equal(store.isAvailable(), false, "后续页缺 hasMore 不得被当作完整末页");
    assert.equal(store.getSnapshot("p1"), null);
    assert.equal(store.getSnapshot("p2"), null);
    assert.ok(paseo.releases >= 1);
    assert.ok(scheduler.timers.length >= 1);
  } finally {
    store.stop();
  }
});

test("R117 S-01 重连 snapshot.entries 非数组/缺失：走 breakConnection 清旧缓存、释放退避重试，不保留可用假象", { timeout: 8000 }, async () => {
  for (const badEntries of ["not-array", { 0: entry("p1") }, null, undefined]) {
    const paseo = createPagedPaseo((options) => {
      if (options?.subscribe) return { entries: [entry("p1", { waitingOn: 1 }), entry("p2", { waitingOn: 2 })], pageInfo: { hasMore: false } };
      throw new Error("retry page request should not happen before timer");
    });
    const scheduler = manualScheduler();
    const warnings: string[] = [];
    const store = createGoalLiveStore(paseo, {
      baseDelayMs: 20, maxDelayMs: 80, setTimer: scheduler.setTimer, clearTimer: scheduler.clearTimer, warn: (line: string) => warnings.push(String(line)),
    } as any);
    try {
      await store.start();
      assert.equal(store.isAvailable(), true);
      assert.equal(store.getSnapshot("p1")?.waitingOn, 1);
      let notified = 0;
      const seenAvailable: boolean[] = [];
      store.subscribe(() => { notified += 1; seenAvailable.push(store.isAvailable()); });
      // 畸形重连全量快照：与 pageInfo 无关，entries 非数组必须立即断连清理。
      paseo.observers[0].snapshot({ entries: badEntries, pageInfo: { hasMore: false } });
      await flush(4);
      assert.equal(store.isAvailable(), false, `entries=${String(badEntries)}: 畸形重连快照后必须不可用`);
      assert.equal(store.getSnapshot("p1"), null, `entries=${String(badEntries)}: 旧 p1 缓存必须清除，不得静默保留`);
      assert.equal(store.getSnapshot("p2"), null, `entries=${String(badEntries)}: 旧 p2 缓存必须清除`);
      assert.ok(notified >= 1, `entries=${String(badEntries)}: 失效必须通知订阅者`);
      assert.deepEqual(seenAvailable, seenAvailable.map(() => false), `entries=${String(badEntries)}: 通知回调只应看到不可用`);
      assert.ok(paseo.releases >= 1, `entries=${String(badEntries)}: 必须释放旧订阅`);
      assert.ok(paseo.unsubscribes >= 1, `entries=${String(badEntries)}: 必须退订旧 observer`);
      assert.equal(scheduler.timers.length, 1, `entries=${String(badEntries)}: 必须安排一次退避重连`);
      assert.equal(scheduler.timers[0]!.ms, 20);
      assert.ok(warnings.some(line => line.includes("entries")), `entries=${String(badEntries)}: 告警应说明 entries 数组非法`);
    } finally {
      store.stop();
    }
  }
});

test("R117 S-01 重连 snapshot 携带 pageInfo:{}（缺 hasMore）同样断连清理，不按完整单页误删/误替旧缓存", { timeout: 5000 }, async () => {
  const paseo = createPagedPaseo((options) => {
    if (options?.subscribe) return { entries: [entry("p1", { waitingOn: 1 }), entry("old2", { waitingOn: 2 })], pageInfo: { hasMore: false } };
    throw new Error("should not page before retry");
  });
  const scheduler = manualScheduler();
  const warnings: string[] = [];
  const store = createGoalLiveStore(paseo, {
    baseDelayMs: 20, maxDelayMs: 80, setTimer: scheduler.setTimer, clearTimer: scheduler.clearTimer, warn: (line: string) => warnings.push(String(line)),
  } as any);
  try {
    await store.start();
    assert.equal(store.isAvailable(), true);
    let notified = 0;
    store.subscribe(() => { notified += 1; });
    // R111 精简快照只在 pageInfo 完全 undefined 时才豁免；显式 pageInfo:{} 缺 hasMore 必须拒收。
    paseo.observers[0].snapshot({ entries: [entry("p1", { waitingOn: 1 })], pageInfo: {} });
    await flush(4);
    assert.equal(store.isAvailable(), false, "显式 pageInfo:{} 缺 hasMore 重连不可用");
    assert.equal(store.getSnapshot("p1"), null, "旧缓存全部失效（不能误当完整单页后仍宣称可用）");
    assert.equal(store.getSnapshot("old2"), null);
    assert.ok(notified >= 1);
    assert.ok(paseo.releases >= 1);
    assert.ok(scheduler.timers.length >= 1);
    assert.ok(warnings.some(line => line.includes("hasMore")));
  } finally {
    store.stop();
  }
});

test("R117 S-01 正控：重连 snapshot 完全省略 pageInfo（R111 精简兼容）或显式 hasMore:false 仍按完整单页原子替换", { timeout: 5000 }, async () => {
  for (const pageInfo of [undefined, { hasMore: false }]) {
    const paseo = createPagedPaseo((options) => {
      if (options?.subscribe) return { entries: [entry("p1", { waitingOn: 1 }), entry("p2", { waitingOn: 2 })], pageInfo: { hasMore: false } };
      throw new Error("complete snapshot should not request more pages");
    });
    const scheduler = manualScheduler();
    const store = createGoalLiveStore(paseo, {
      baseDelayMs: 20, maxDelayMs: 80, setTimer: scheduler.setTimer, clearTimer: scheduler.clearTimer, warn: () => {},
    } as any);
    try {
      await store.start();
      assert.equal(store.isAvailable(), true);
      const legacyCompact = pageInfo === undefined ? { entries: [entry("p1", { waitingOn: 9 })] } : { entries: [entry("p1", { waitingOn: 9 })], pageInfo };
      paseo.observers[0].snapshot(legacyCompact);
      await flush(4);
      assert.equal(store.isAvailable(), true, `pageInfo=${String(pageInfo)}: 完整快照保持可用`);
      assert.equal(store.getSnapshot("p1")?.waitingOn, 9, "完整单页快照值已替换");
      assert.equal(store.getSnapshot("p2"), null, "缺席会话被清除");
      assert.equal(scheduler.timers.length, 0, "合法完整重连不排重试");
      assert.equal(paseo.releases, 0, "合法完整重连不释放订阅");
    } finally {
      store.stop();
    }
  }
});
