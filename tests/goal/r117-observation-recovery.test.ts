/**
 * R117（240-F4 终审 S-03）红基线：服务端目标观察订阅 error 回调、失效句柄清理与受控退避重建。
 *
 * 真实 @getpaseo/client@0.22.4 OwnedSubscriptions：已建立订阅在 restore/请求失败时只通知 observer.error(error)
 * 并 release 路由；若引擎未注册 error、也未清空 this.observation，就会永久持有失效句柄且不再重建，
 * 之后子会话结束/切号等实时 agent_update 静默停止。与客户端 R111 对齐：仅当前订阅身份可影响状态。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";

const flush = async (rounds = 24): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};

function createClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { callback: () => void; at: number }>();
  return {
    now: () => now,
    setTimer(callback: () => void, ms: number) {
      const id = nextId++;
      timers.set(id, { callback, at: now + Math.max(0, ms) });
      return id;
    },
    clearTimer(id: number) { timers.delete(id); },
    pendingCount() { return timers.size; },
    pendingAt() { return [...timers.values()].map(timer => timer.at).sort((a, b) => a - b); },
    async advance(ms: number) {
      const target = now + ms;
      for (;;) {
        let earliest: { id: number; callback: () => void; at: number } | null = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (earliest === null || timer.at < earliest.at)) earliest = { id, ...timer };
        }
        if (!earliest) break;
        timers.delete(earliest.id);
        now = Math.max(now, earliest.at);
        earliest.callback();
        await flush(8);
      }
      now = target;
      await flush(8);
    },
  };
}

type ResultStep =
  | { kind: "ok"; entries: any[]; subscribeThrows?: boolean; syncSnapshot?: any }
  | { kind: "entriesGetterThrows"; error: Error }
  | { kind: "listThrows"; error: Error }
  | { kind: "noSubscription"; entries?: any[] };

function createObservationHost(steps: ResultStep[]) {
  const clock = createClock();
  const calls: any[] = [];
  const observers: any[] = [];
  const releases: number[] = [];
  const unsubscribes: number[] = [];
  const log: string[] = [];
  let attempt = 0;
  const api: any = {
    agents: {
      ref() { throw new Error("ref not used in observation test"); },
      async list(options: any) {
        calls.push(options);
        const index = attempt;
        const step = steps[Math.min(index, steps.length - 1)]!;
        attempt += 1;
        if (step.kind === "listThrows") throw step.error;
        if (step.kind === "noSubscription") return { entries: step.entries ?? [], pageInfo: { hasMore: false } };
        if (step.kind === "entriesGetterThrows") {
          const entries: any[] = [];
          Object.defineProperty(entries, "0", { get() { throw step.error; }, enumerable: true });
          entries.length = 1;
          const subscription = {
            ready: Promise.resolve({}),
            subscribe() { return () => {}; },
            async release() { releases[index] = (releases[index] ?? 0) + 1; },
          };
          return { entries, pageInfo: { hasMore: false }, subscription };
        }
        const entries = step.entries;
        const snapshot = { requestId: `r-${index}`, subscriptionId: `s-${index}`, entries, pageInfo: { hasMore: false } };
        const subscription = {
          subscriptionId: `s-${index}`,
          ready: Promise.resolve(snapshot),
          subscribe(observer: any) {
            if (step.subscribeThrows) throw new Error(`subscribe failed token=obs-secret-123456 ${"x".repeat(40)}`);
            observers.push(observer);
            if (step.syncSnapshot !== undefined) observer.snapshot?.(step.syncSnapshot);
            return () => { unsubscribes[index] = (unsubscribes[index] ?? 0) + 1; };
          },
          async release() { releases[index] = (releases[index] ?? 0) + 1; },
        };
        return { ...snapshot, subscription };
      },
    },
  };
  const tx = new MetadataTransactionManager(api.agents);
  let nonce = 0;
  const engine = new GoalEngine({
    tx,
    paseo: api,
    clock,
    nonce: () => `n${++nonce}`,
    log: (line: string) => { log.push(line); },
    observationRetryDelaysMs: [10, 20],
    observationRetrySteadyMs: 40,
  } as any);
  return { api, clock, calls, observers, releases, unsubscribes, log, engine };
}

const child = (id: string, parent: string, status = "running") => ({
  agent: { id, status, labels: { "paseo.parent-agent-id": parent } },
});

test("R117 S-03 首次成功→运行期订阅 error：清失效 observation、释放句柄、退避重建并重新 seed", { timeout: 5000 }, async () => {
  const host = createObservationHost([
    { kind: "ok", entries: [child("child-1", "parent-1")] },
    { kind: "ok", entries: [child("child-2", "parent-2", "idle")] },
  ]);
  try {
    assert.equal(await host.engine.startObservation(), true);
    assert.equal(host.calls.length, 1);
    assert.equal(host.observers.length, 1);
    const firstObserver = host.observers[0];
    assert.equal(typeof firstObserver.error, "function", "startObservation 必须向真实 OwnedSubscription 注册 error 回调");
    assert.equal((host.engine as any).childParents.get("child-1"), "parent-1");
    firstObserver.error(new Error("restore request failed token=obs-secret-123456 alice@example.com"));
    await flush();
    assert.equal((host.engine as any).observation, null, "error 后必须清理失效的 this.observation");
    assert.equal((host.engine as any).observationUnsub, null, "error 后必须清理本地 observer 退订句柄");
    assert.ok(host.releases[0]! >= 1, "error 后必须释放旧订阅句柄");
    assert.ok((host.unsubscribes[0] ?? 0) >= 1, "error 后必须取消旧 observer");
    assert.equal(host.clock.pendingCount(), 1, "受控退避重建定时器必须在位");
    assert.equal(host.clock.pendingAt()[0], 10, "首次重建使用第一档退避");
    const joined = host.log.join(" ");
    assert.ok(!joined.includes("obs-secret-123456") && !joined.includes("alice@example.com"), "失败日志必须脱敏");
    assert.ok(joined.includes("状态观察重建") || joined.includes("状态观察"), "失败应可观测");

    await host.clock.advance(10);
    assert.equal(host.calls.length, 2, "退避到期必须自动发起新订阅");
    assert.equal((host.engine as any).observation !== null, true, "新订阅建立后重新登记句柄");
    assert.equal(host.observers.length, 2, "新订阅注册了新 observer");
    assert.equal((host.engine as any).childParents.get("child-2"), "parent-2", "重建后重新 seed 快照事实");
    assert.equal(host.clock.pendingCount(), 0, "重建成功后不再有重建定时器");

    // 旧订阅迟到 error 绝不拆掉新订阅。
    firstObserver.error(new Error("late error from old subscription"));
    await flush();
    assert.notEqual((host.engine as any).observation, null, "旧订阅迟到 error 不得清理新订阅");
    assert.equal(host.clock.pendingCount(), 0, "旧订阅迟到 error 不得再排重建定时器");
    assert.equal(host.calls.length, 2);
  } finally {
    await host.engine.dispose();
  }
});

test("R117 S-03 subscribe/seed 抛错时清理失效句柄并退避重建", { timeout: 5000 }, async () => {
  // A：subscribe 抛错（含 seed 同步 snapshot 抛错路径）。
  for (const variant of [
    { name: "subscribe 抛错", first: { kind: "ok", entries: [child("c", "p")], subscribeThrows: true } as ResultStep },
    {
      name: "同步 snapshot seed 抛错",
      first: {
        kind: "ok",
        entries: [],
        syncSnapshot: { entries: [{ get agent(): any { throw new Error("seed snapshot boom token=seed-secret-123456"); } }] },
      } as ResultStep,
    },
    { name: "初始 entries seed 抛错", first: { kind: "entriesGetterThrows", error: new Error("seed entries boom") } as ResultStep },
  ]) {
    const host = createObservationHost([
      variant.first,
      { kind: "ok", entries: [child("child-rebuilt", "parent-rebuilt")] },
    ]);
    try {
      const ok = await host.engine.startObservation();
      await flush();
      assert.equal(ok, false, `${variant.name}: 本次建立失败返回 false`);
      assert.equal((host.engine as any).observation, null, `${variant.name}: 绝不保留失效 observation`);
      assert.equal((host.engine as any).observationUnsub, null, `${variant.name}: 不残留 observer 句柄`);
      assert.ok((host.releases[0] ?? 0) >= 1, `${variant.name}: 必须释放已取得的订阅句柄`);
      assert.equal(host.clock.pendingCount(), 1, `${variant.name}: 自动安排受控退避重建`);
      assert.equal(host.clock.pendingAt()[0], 10);
      await host.clock.advance(10);
      assert.equal(host.calls.length, 2, `${variant.name}: 退避后自动重建`);
      assert.notEqual((host.engine as any).observation, null, `${variant.name}: 重建成功重新登记`);
      assert.equal((host.engine as any).childParents.get("child-rebuilt"), "parent-rebuilt");
      assert.ok(!host.log.join(" ").includes("seed-secret-123456"), `${variant.name}: 日志脱敏`);
    } finally {
      await host.engine.dispose();
    }
  }
});

test("R117 S-03 运行期失败→重建成功后重置退避档位（与客户端 R111 一致），每次只保留一个重建定时器；dispose 取消重建", { timeout: 5000 }, async () => {
  const host = createObservationHost([
    { kind: "ok", entries: [child("c1", "p")] },
    { kind: "ok", entries: [child("c2", "p")] },
    { kind: "ok", entries: [child("c3", "p")] },
    { kind: "ok", entries: [child("c4", "p")] },
    { kind: "ok", entries: [child("c5", "p")] },
  ]);
  try {
    await host.engine.startObservation();
    for (const [index, expectedDelay] of [[0, 10], [1, 10], [2, 10], [3, 10]] as const) {
      host.observers[index].error(new Error(`drop #${index + 1}`));
      await flush();
      assert.equal((host.engine as any).observation, null);
      assert.equal(host.clock.pendingCount(), 1, `第 ${index + 1} 次失败只保留一个重建定时器`);
      assert.equal(host.clock.pendingAt()[0], host.clock.now() + expectedDelay, `第 ${index + 1} 次失败后按 ${expectedDelay}ms 退避`);
      await host.clock.advance(expectedDelay);
      assert.equal(host.calls.length, index + 2, "退避到期自动重建");
      assert.equal((host.engine as any).observation !== null, true);
    }
    // 运行期最后一次失败后直接 dispose：取消重建、释放句柄、不再发起新订阅。
    host.observers[4].error(new Error("final drop"));
    await flush();
    assert.equal(host.clock.pendingCount(), 1);
    const callsBeforeDispose = host.calls.length;
    await host.engine.dispose();
    assert.equal(host.clock.pendingCount(), 0, "dispose 必须清掉重建退避定时器");
    assert.equal((host.engine as any).observation, null);
    await host.clock.advance(600_000);
    await flush();
    assert.equal(host.calls.length, callsBeforeDispose, "dispose 后绝不重建");
  } finally {
    await host.engine.dispose();
  }
});

test("R117 S-03 重建连续失败（list 抛错）按 10→20→40→40 有界退避直到恢复，绝不静默停摆", { timeout: 5000 }, async () => {
  const host = createObservationHost([
    { kind: "ok", entries: [child("c1", "p")] },
    { kind: "listThrows", error: new Error("daemon restarting token=rebuild-secret-123456") },
    { kind: "listThrows", error: new Error("daemon still down") },
    { kind: "listThrows", error: new Error("daemon still down") },
    { kind: "ok", entries: [child("c-recovered", "p-recovered")] },
  ]);
  try {
    assert.equal(await host.engine.startObservation(), true);
    host.observers[0].error(new Error("subscription restore failed"));
    await flush();
    assert.equal(host.clock.pendingAt()[0], host.clock.now() + 10, "首次运行期失败后 10ms 重建");
    await host.clock.advance(10);
    assert.equal(host.calls.length, 2, "第一次重建 list 抛错");
    assert.equal((host.engine as any).observation, null, "list 抛错仍无失效句柄");
    assert.equal(host.clock.pendingCount(), 1, "重建 list 失败也必须继续排下一档退避");
    assert.equal(host.clock.pendingAt()[0], host.clock.now() + 20, "连续重建失败第二档 20ms");
    await host.clock.advance(20);
    assert.equal(host.calls.length, 3);
    assert.equal(host.clock.pendingAt()[0], host.clock.now() + 40, "第三档 40ms");
    await host.clock.advance(40);
    assert.equal(host.calls.length, 4);
    assert.equal(host.clock.pendingAt()[0], host.clock.now() + 40, "超过档位后稳定 40ms");
    await host.clock.advance(40);
    assert.equal(host.calls.length, 5, "第四次重建成功");
    assert.equal(host.clock.pendingCount(), 0, "恢复后不再排重建定时器");
    assert.notEqual((host.engine as any).observation, null);
    assert.equal((host.engine as any).childParents.get("c-recovered"), "p-recovered");
    assert.ok(!host.log.join(" ").includes("rebuild-secret-123456"), "重建失败日志脱敏");
  } finally {
    await host.engine.dispose();
  }
});

test("R117 S-03 dispose 与在途 startObservation 竞态：不重建、不泄漏 observer", { timeout: 5000 }, async () => {
  let resolveList!: (value: any) => void;
  let subscribed = 0;
  let released = 0;
  const api: any = {
    agents: {
      ref() { throw new Error("unused"); },
      list() { return new Promise(resolve => { resolveList = resolve; }); },
    },
  };
  const tx = new MetadataTransactionManager(api.agents);
  const engine = new GoalEngine({ tx, paseo: api, log: () => {} } as any);
  const starting = engine.startObservation();
  await engine.dispose();
  resolveList({
    entries: [],
    pageInfo: { hasMore: false },
    subscription: {
      ready: Promise.resolve(),
      subscribe() { subscribed += 1; return () => {}; },
      async release() { released += 1; },
    },
  });
  const ok = await starting;
  assert.equal(ok, true);
  assert.equal(subscribed, 0);
  assert.equal(released, 1);
  assert.equal((engine as any).observation, null);
  await tx.dispose();
});
