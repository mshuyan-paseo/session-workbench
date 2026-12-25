/**
 * R111（派单 240-R）红基线：目标实时执行字段订阅的有界退避自动重试与断连重建。
 *
 * 真实 Paseo 0.22.4 `agents.list({ subscribe })` 返回 OwnedSubscription：
 *  - `subscribe(observer)` 立即投递当前 snapshot，随后投递 update(message)；
 *  - 订阅请求失败时 SDK 调用 observer.error(error) 并 release 自己；
 *  - `ready` 拒绝 / `list` 拒绝即首次启动失败，调用方必须清理并自动重试，绝不能永久锁死；
 *  - 真实 SubscriptionObserver 只有 snapshot/update/binary?/error?（无 close/onClose）；传输层断开重连由
 *    SDK OwnedSubscriptions.restore() 复用同一句柄并经 observer.snapshot 重新投递最新全量快照；
 *    store 对后续 snapshot 必须完整原子替换 fields（清除新快照中已缺席的旧会话）。
 *  - 订阅请求失败时 SDK 调用 observer.error(error) 并 release 自己；observation error 由 store
 *    释放旧句柄并走同一有界退避重建。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createGoalLiveStore } from "../../client/goal/live-runtime.ts";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function entry(id: string, fields: Record<string, unknown> = {}) {
  return { agent: { id, waitingOn: 0, localWaitingOn: 0, nextTurnPending: false, ...fields } };
}

type Step =
  | { kind: "fail"; error: Error }
  | { kind: "ok"; entries: any[] };

function retryPaseo(steps: Step[]) {
  const calls: any[] = [];
  const observers: any[] = [];
  const releases: number[] = [];
  const unsubscribes: number[] = [];
  let listCalls = 0;
  const paseo = {
    calls,
    observers,
    releases,
    unsubscribes,
    get listCalls() { return listCalls; },
    agents: {
      async list(options: any) {
        calls.push(options);
        const step = steps[Math.min(listCalls, steps.length - 1)]!;
        const attempt = listCalls;
        listCalls += 1;
        if (step.kind === "fail") throw step.error;
        const entries = step.entries;
        const snapshot = { requestId: `r-${attempt}`, subscriptionId: `s-${attempt}`, entries, pageInfo: { hasMore: false } };
        const localObservers: any[] = [];
        const subscription = {
          subscriptionId: `s-${attempt}`,
          ready: Promise.resolve(snapshot),
          subscribe(observer: any) {
            localObservers.push(observer);
            observers.push(observer);
            // 忠实真实 OwnedSubscription.subscribe：立即投递当前 snapshot，返回本地退订函数。
            observer.snapshot?.(snapshot);
            return () => { unsubscribes[attempt] = (unsubscribes[attempt] ?? 0) + 1; };
          },
          async release() {
            releases[attempt] = (releases[attempt] ?? 0) + 1;
          },
        };
        return { ...snapshot, subscription };
      },
    },
  } as any;
  return paseo;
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

test("R111 首次 list({subscribe}) 失败后按有界指数退避自动重试，恢复后拿到快照（1x→2x→4x→上限）", async () => {
  const error = new Error("temporary transport failure");
  const paseo = retryPaseo([
    { kind: "fail", error },
    { kind: "fail", error },
    { kind: "fail", error },
    { kind: "fail", error },
    { kind: "ok", entries: [entry("a", { waitingOn: 7, localWaitingOn: 2, nextTurnPending: true })] },
  ]);
  const scheduler = manualScheduler();
  const warnings: string[] = [];
  const store = createGoalLiveStore(paseo, {
    baseDelayMs: 20,
    maxDelayMs: 80,
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
    warn: (line: string) => { warnings.push(line); },
  } as any);
  try {
    await store.start();
    assert.equal(paseo.listCalls, 1, "首次尝试失败后 start 应返回并安排重试，而不是锁死 started");
    assert.equal(store.get("a"), null, "失败期间绝不编造实时字段");
    assert.equal(scheduler.timers.length, 1, "首次失败必须安排一次有界退避重试");
    assert.equal(scheduler.timers[0]!.ms, 20);

    for (const [index, expectedDelay] of [[0, 40], [1, 80], [2, 80]] as const) {
      scheduler.timers[index]!.callback();
      await flush();
      assert.equal(paseo.listCalls, index + 2, `第 ${index + 2} 次 list 应自动触发`);
      assert.equal(scheduler.timers[index + 1]?.ms, expectedDelay, "退避应按 2 倍递增并封顶 maxDelayMs");
    }
    assert.equal(scheduler.timers.length, 4);
    assert.equal(paseo.listCalls, 4, "前四次均失败");
    assert.equal(store.get("a"), null);

    scheduler.timers[3]!.callback();
    await flush();
    assert.equal(paseo.listCalls, 5, "恢复后第五次尝试成功");
    const fields = store.get("a") as any;
    assert.ok(fields, "重试恢复后必须拿到实时快照");
    assert.equal(fields.waitingOn, 7);
    assert.equal(fields.localWaitingOn, 2);
    assert.equal(fields.nextTurnPending, true);
    assert.equal(scheduler.timers.length, 4, "成功后不再安排新的重试定时器");
    assert.ok(warnings.some(line => line.includes("失败") && line.includes("重试")), "失败应有可观测告警");
  } finally {
    store.stop();
  }
});

test("R111 待退避期间再次 start() 立即唤醒重试并取消旧定时器，防并发重入", async () => {
  const paseo = retryPaseo([
    { kind: "fail", error: new Error("host briefly unavailable") },
    { kind: "ok", entries: [entry("a", { waitingOn: 4 })] },
  ]);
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
    assert.equal(paseo.listCalls, 1);
    assert.equal(scheduler.timers.length, 1);
    const waitingTimer = scheduler.timers[0]!;
    // 组件重新挂载/再次 start：取消等待，立即唤醒重试。
    await Promise.all([store.start(), store.start()]);
    assert.equal(waitingTimer.cancelled, true, "立即唤醒应取消旧的退避定时器");
    assert.equal(paseo.listCalls, 2, "再次 start 应立即尝试且不并发重复请求");
    assert.equal(store.get("a")?.waitingOn, 4);
    // 旧回调即使被外部误触发，也不能再发起额外连接。
    waitingTimer.callback();
    await flush();
    assert.equal(paseo.listCalls, 2);
  } finally {
    store.stop();
  }
});

test("R111 已建立订阅触发 error：清空旧字段、释放句柄并按退避自动重建拿到新快照", async () => {
  const paseo = retryPaseo([
    { kind: "ok", entries: [entry("a", { waitingOn: 1 })] },
    { kind: "ok", entries: [entry("a", { waitingOn: 6 })] },
  ]);
  const scheduler = manualScheduler();
  const warnings: string[] = [];
  const store = createGoalLiveStore(paseo, {
    baseDelayMs: 20,
    maxDelayMs: 80,
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
    warn: (line: string) => { warnings.push(line); },
  } as any);
  try {
    await store.start();
    assert.equal(store.get("a")?.waitingOn, 1);
    let notifications = 0;
    store.subscribe(() => { notifications += 1; });
    const firstObserver = paseo.observers[0];
    assert.equal(typeof firstObserver.error, "function", "store 必须向真实 OwnedSubscription 注册 error 回调");
    firstObserver.error(new Error("subscription reset token=live-secret-123456"));
    await flush();
    assert.equal(store.get("a"), null, "订阅出错后旧快照失效，恢复前必须返回未知而非过期字段");
    assert.ok(paseo.releases[0]! >= 1, "出错后必须释放旧订阅句柄");
    assert.ok((paseo.unsubscribes[0] ?? 0) >= 1, "出错后必须移除旧 observer 退订函数");
    assert.ok(notifications >= 1, "清空失效字段必须通知 React 重渲染为未知态");
    assert.equal(scheduler.timers.length, 1, "出错后必须走同一有界退避重建");
    assert.equal(scheduler.timers[0]!.ms, 20);
    assert.ok(warnings.length >= 1 && !warnings.join(" ").includes("live-secret-123456"), "失败日志须脱敏");

    scheduler.timers[0]!.callback();
    await flush();
    assert.equal(paseo.listCalls, 2, "退避到期应自动重建订阅");
    assert.equal(store.get("a")?.waitingOn, 6, "恢复后拿到新快照");
    assert.ok(paseo.observers[1], "重建后应注册新订阅 observer");
    const timersBefore = scheduler.timers.length;
    // 旧订阅的迟到 error 不得拆掉新订阅。
    firstObserver.error(new Error("late error from old subscription"));
    await flush();
    assert.equal(store.get("a")?.waitingOn, 6, "旧订阅迟到 error 不得影响新订阅");
    assert.equal(scheduler.timers.length, timersBefore, "旧订阅迟到 error 不得再排重建定时器");
  } finally {
    store.stop();
  }
});

test("R111 真实 SubscriptionObserver 契约：仅注册 snapshot/update/error，不虚构 close/onClose 回调", async () => {
  const paseo = retryPaseo([
    { kind: "ok", entries: [entry("a", { waitingOn: 2 })] },
  ]);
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
    assert.equal(store.get("a")?.waitingOn, 2);
    const observer = paseo.observers[0];
    assert.equal(typeof observer.snapshot, "function", "真实 SubscriptionObserver 必须有 snapshot");
    assert.equal(typeof observer.update, "function", "真实 SubscriptionObserver 必须有 update");
    assert.equal(typeof observer.error, "function", "真实 SubscriptionObserver 必须有 error");
    assert.equal("close" in observer, false, "真实 SubscriptionObserver 无 close 回调，store 不得虚构");
    assert.equal("onClose" in observer, false, "真实 SubscriptionObserver 无 onClose 回调，store 不得虚构");
    assert.deepEqual(Object.keys(observer).sort(), ["error", "snapshot", "update"], "仅注册真实存在的观察者方法");
  } finally {
    store.stop();
  }
});

test("R111 真实 OwnedSubscriptions 静默重连：同一订阅再次 snapshot 完整原子替换 fields，清除缺席旧会话且同值不通知", async () => {
  const paseo = retryPaseo([
    { kind: "ok", entries: [entry("a", { waitingOn: 2 }), entry("b", { waitingOn: 3 })] },
  ]);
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
    assert.equal(store.get("a")?.waitingOn, 2);
    assert.equal(store.get("b")?.waitingOn, 3);
    let notifications = 0;
    const unsubscribe = store.subscribe(() => { notifications += 1; });
    const observer = paseo.observers[0];
    // 真实 OwnedSubscriptions.restore()：传输层断线重连复用同一 observer，重新投递最新全量 snapshot。
    observer.snapshot({ entries: [entry("b", { waitingOn: 5 }), entry("c", { waitingOn: 1 })] });
    await flush();
    assert.equal(store.get("a"), null, "新快照中已缺席的旧会话字段必须被清除，绝不残留");
    assert.equal(store.get("b")?.waitingOn, 5, "仍在快照中的会话更新为最新字段");
    assert.equal(store.get("c")?.waitingOn, 1, "新出现的会话写入");
    assert.equal(notifications, 1, "一次重连 snapshot 必须原子替换并只通知 React 一次");
    assert.equal(paseo.listCalls, 1, "同一订阅静默重连快照不新建连接");
    const snapB = store.getSnapshot("b");
    const snapC = store.getSnapshot("c");
    // 后续同值 snapshot 仍应保持引用稳定且不重复通知。
    observer.snapshot({ entries: [entry("b", { waitingOn: 5 }), entry("c", { waitingOn: 1 })] });
    await flush();
    assert.equal(notifications, 1, "同值 snapshot 重投不通知");
    assert.equal(store.getSnapshot("b"), snapB, "未变化会话引用稳定");
    assert.equal(store.getSnapshot("c"), snapC, "未变化会话引用稳定");
    // 空快照清除全部缺席会话。
    observer.snapshot({ entries: [] });
    await flush();
    assert.equal(store.get("a"), null);
    assert.equal(store.get("b"), null);
    assert.equal(store.get("c"), null);
    assert.equal(notifications, 2, "空快照原子清空剩余旧会话并通知一次");
    unsubscribe();
  } finally {
    store.stop();
  }
});

test("R111 stop() 完整清理退避定时器、取消在途启动并释放句柄，卸载后绝不继续重试", async () => {
  // A：首次失败已排退避定时器 → stop 清掉，回调误触也不再请求。
  const paseo = retryPaseo([{ kind: "fail", error: new Error("offline") }]);
  const scheduler = manualScheduler();
  const store = createGoalLiveStore(paseo, {
    baseDelayMs: 20,
    maxDelayMs: 80,
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
    warn: () => {},
  } as any);
  await store.start();
  assert.equal(scheduler.timers.length, 1);
  store.stop();
  assert.equal(scheduler.timers[0]!.cancelled, true, "stop 必须取消退避定时器");
  scheduler.timers[0]!.callback();
  await flush();
  assert.equal(paseo.listCalls, 1, "stop 后即使旧回调误触也不得继续重试");
  await store.start();
  assert.equal(paseo.listCalls, 1, "stop 后再次 start 不得复活观察");

  // B：已建立订阅出错并排了重建定时器 → stop 同样取消并释放旧句柄。
  const paseo2 = retryPaseo([{ kind: "ok", entries: [entry("a", { waitingOn: 3 })] }]);
  const scheduler2 = manualScheduler();
  const store2 = createGoalLiveStore(paseo2, {
    baseDelayMs: 20,
    maxDelayMs: 80,
    setTimer: scheduler2.setTimer,
    clearTimer: scheduler2.clearTimer,
    warn: () => {},
  } as any);
  await store2.start();
  paseo2.observers[0].error(new Error("socket down"));
  await flush();
  assert.equal(scheduler2.timers.length, 1);
  store2.stop();
  assert.equal(scheduler2.timers[0]!.cancelled, true);
  scheduler2.timers[0]!.callback();
  await flush();
  assert.equal(paseo2.listCalls, 1, "stop 后不得重建已出错订阅");
  assert.ok(paseo2.releases[0]! >= 1);
  assert.equal(store2.get("a"), null);
});

test("R111 失败日志脱敏限长并按错误签名节流去重，不刷爆日志", async () => {
  const secretError = new Error(`subscribe failed token=supersecret-live-token-123456 alice@example.com ${"x".repeat(600)}`);
  const paseo = retryPaseo([{ kind: "fail", error: secretError }]);
  const scheduler = manualScheduler();
  const warnings: string[] = [];
  const store = createGoalLiveStore(paseo, {
    baseDelayMs: 10,
    maxDelayMs: 40,
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
    warn: (line: string) => { warnings.push(line); },
  } as any);
  try {
    await store.start();
    for (let i = 0; i < 5 && i < scheduler.timers.length; i += 1) {
      scheduler.timers[i]!.callback();
      await flush();
    }
    assert.ok(paseo.listCalls >= 3, "应确实经历多次失败重试");
    assert.equal(warnings.length, 1, "同一失败签名应节流去重，最多记录一次");
    const line = warnings[0]!;
    assert.ok(!line.includes("supersecret-live-token-123456"), "日志不得泄露凭据");
    assert.ok(!line.includes("alice@example.com"), "日志不得泄露邮箱");
    assert.ok(line.length <= 240, `单条告警必须脱敏限长，实际 ${line.length}`);
  } finally {
    store.stop();
  }
});
