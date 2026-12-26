import { test } from "node:test";
import assert from "node:assert/strict";
import { createAskWithoutCardGuard } from "../../server/ask-without-card-guard.ts";

/**
 * R134 r2 审查修复回归：
 * - Y1：isCompleteFacts 收紧合同——缺 id/metadata/labels、entries 为空或仅 assistantText 必须 fail-closed 回退权威自取，既不漏报也不对 worker-role 误报；
 * - Y3：在途槽位有界硬租期（slotLeaseTimeoutMs）+ dispose 立即清理 + 唯一释放令牌幂等只减一次，不永久死锁也不负计数。
 */

const BASE = 1_800_000_000_000;
const ASK_TEXT = "需要你帮忙确认这两件事，方便时请找蒋澈问一下。";

function ready(enabled = true) {
  return { status: "ready" as const, revision: "r1", values: { askWithoutCardGuard: enabled } };
}
function tick() { return new Promise<void>(resolve => setImmediate(resolve)); }
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const normalSnapshot = () => ({
  agent: {
    id: "main", status: "idle", provider: "claude", background: false, labels: {}, parentAgentId: null,
    nextTurnPending: false, metadata: {},
  },
});
const workerSnapshot = () => ({
  agent: {
    id: "main", status: "idle", provider: "claude", background: false, labels: { "dsh-orchestrator.role": "worker" }, parentAgentId: null,
    nextTurnPending: false, metadata: {},
  },
});
const normalEntries = () => [
  { turnId: "t1", timestamp: new Date(BASE - 500).toISOString(), item: { type: "user_message", text: "继续推进", messageId: "u1" } },
  { turnId: "t1", timestamp: new Date(BASE).toISOString(), item: { type: "assistant_message", text: ASK_TEXT, messageId: "a1" } },
];
const event = () => ({
  agent: { id: "main", provider: "claude", background: false, parentAgentId: null, labels: {}, metadata: {} },
  turnId: "t1", outcome: { kind: "completed" },
} as any);

function contextFor(counters: { refresh: number; refetch: number }, snapshotFactory: () => any, entriesFactory: () => any[]) {
  return {
    paseo: {
      agents: {
        ref(agentId: string) {
          assert.equal(agentId, "main");
          return {
            async refresh() { counters.refresh += 1; return structuredClone(snapshotFactory()); },
            timeline: { async refetch(options: any) { counters.refetch += 1; assert.deepEqual(options, { direction: "tail", limit: 1, wholeTurns: true }); return { entries: structuredClone(entriesFactory()) }; } },
          };
        },
      },
    },
    signal: new AbortController().signal,
  };
}

async function runIncompleteFactsCase(factsFactory: (normal: ReturnType<typeof normalSnapshot>["agent"], entries: any[]) => any, opts: { worker?: boolean; expectOffer: boolean; expectRefetch: number }) {
  const counters = { settings: 0, refresh: 0, refetch: 0 };
  const settings = { async read() { counters.settings += 1; return ready(true); } };
  const snapshotFactory = opts.worker ? workerSnapshot : normalSnapshot;
  const guard = createAskWithoutCardGuard({ settings, now: () => BASE + 1000, timeoutMs: 1000 });
  try {
    guard.onTurnBefore({ agent: { id: "main" }, turnId: "t1" });
    const facts = factsFactory(structuredClone(snapshotFactory().agent), normalEntries());
    const offer = await guard.evaluate(event(), contextFor(counters, snapshotFactory, normalEntries) as any, facts);
    if (opts.expectOffer) {
      assert.ok(offer, "事实不完整必须回退权威自取后仍命中，不得漏报");
      assert.equal(offer!.dedupeKey, "turn:t1");
    } else {
      assert.equal(offer, null, "权威回退快照是 worker-role 时必须判子会话静默，不得误报");
    }
    assert.deepEqual(counters, { settings: 1, refresh: 1, refetch: opts.expectRefetch }, "关键字段缺失/空条目必须 fail-closed 回退权威自取");
  } finally {
    await guard.dispose();
  }
}

test("R134-r2-Y1-01 完整事实缺有效 id → 必须回退自取（旧实现误判完整而零读取）", async () => {
  await runIncompleteFactsCase((snapshot, entries) => {
    delete (snapshot as any).id;
    return { snapshot, entries, assistantText: ASK_TEXT, turnId: "t1" };
  }, { expectOffer: true, expectRefetch: 1 });
});

test("R134-r2-Y1-02 完整事实缺显式 metadata → 必须回退自取", async () => {
  await runIncompleteFactsCase((snapshot, entries) => {
    delete (snapshot as any).metadata;
    return { snapshot, entries, assistantText: ASK_TEXT, turnId: "t1" };
  }, { expectOffer: true, expectRefetch: 1 });
});

test("R134-r2-Y1-03 完整事实缺显式 labels（权威快照为 worker-role）→ 必须回退自取并静默，不得误报", async () => {
  await runIncompleteFactsCase((snapshot, entries) => {
    delete (snapshot as any).labels;
    return { snapshot, entries, assistantText: ASK_TEXT, turnId: "t1" };
  }, { worker: true, expectOffer: false, expectRefetch: 0 });
});

test("R134-r2-Y1-04 事实 entries 为空数组 [] → 必须 fail-closed 回退权威自取并命中，不得当作完整空集直接返回 null 漏报", async () => {
  await runIncompleteFactsCase((snapshot, _entries) => ({
    snapshot, entries: [], assistantText: ASK_TEXT, turnId: "t1",
  }), { expectOffer: true, expectRefetch: 1 });
});

test("R134-r2-Y1-05 仅传 assistantText、无 entries → 必须 fail-closed 回退权威自取并命中（旧实现接受为空条目集漏报）", async () => {
  await runIncompleteFactsCase((snapshot, _entries) => ({
    snapshot, assistantText: ASK_TEXT, turnId: "t1",
  }), { expectOffer: true, expectRefetch: 1 });
});

test("R134-r2-Y1-06 正向对照：完整权威 agent（有效 id + 显式 metadata + 显式 labels + status）与非空 entries 直接复用零自取", async () => {
  const counters = { settings: 0, refresh: 0, refetch: 0 };
  const settings = { async read() { counters.settings += 1; return ready(true); } };
  const guard = createAskWithoutCardGuard({ settings, now: () => BASE + 1000, timeoutMs: 1000 });
  try {
    guard.onTurnBefore({ agent: { id: "main" }, turnId: "t1" });
    const snapshot = structuredClone(normalSnapshot().agent);
    const facts = { snapshot, entries: normalEntries(), assistantText: ASK_TEXT, turnId: "t1" };
    const offer = await guard.evaluate(event(), contextFor(counters, normalSnapshot, normalEntries) as any, facts);
    assert.ok(offer, "完整事实仍正常命中");
    assert.deepEqual(counters, { settings: 1, refresh: 0, refetch: 0 });
  } finally { await guard.dispose(); }
});

test("R134-r4-Z2-FACTS-01 isCompleteFacts 同源收紧：metadata:null 不再算完整事实，必须回退权威自取并识别 worker-role 静默", async () => {
  await runIncompleteFactsCase((snapshot, entries) => ({
    snapshot: { ...snapshot, metadata: null }, entries, assistantText: ASK_TEXT, turnId: "t1",
  }), { worker: true, expectOffer: false, expectRefetch: 0 });
});

test("R134-r4-Z2-FACTS-02 isCompleteFacts 同源收紧：labels:null 不再算完整事实，必须回退权威自取并识别 worker-role 静默", async () => {
  await runIncompleteFactsCase((snapshot, entries) => ({
    snapshot: { ...snapshot, labels: null }, entries, assistantText: ASK_TEXT, turnId: "t1",
  }), { worker: true, expectOffer: false, expectRefetch: 0 });
});

test("R134-r2-Y3-01 槽位有界硬租期：底层 Promise 永不落定时默认 30s 上限可注入，短租期到期强制回收并打脱敏诊断日志，后续新评估恢复可用", async () => {
  const gates: Array<ReturnType<typeof deferred<any>>> = [];
  const settings = {
    read() {
      const gate = deferred<any>();
      gates.push(gate);
      return gate.promise;
    },
  };
  const logs: string[] = [];
  const guard = createAskWithoutCardGuard({ settings, log: line => logs.push(line), now: () => BASE, timeoutMs: 25, maxConcurrent: 4, slotLeaseTimeoutMs: 70 });
  try {
    const runs = ["h1", "h2", "h3", "h4"].map(id => guard.evaluate({ agent: { id, provider: "claude" }, turnId: id, outcome: { kind: "completed" } } as any, { paseo: {} } as any));
    const outcomes = await Promise.race([Promise.all(runs), new Promise<"hung">(resolve => setTimeout(() => resolve("hung"), 500))]);
    assert.deepEqual(outcomes, [null, null, null, null], "评估短超时仍快速返回");
    assert.equal(gates.length, 4);
    assert.equal(guard.activeCount, 4, "短超时后底层未落定仍先占满 4 槽（不立即释放）");
    const fifth = await guard.evaluate({ agent: { id: "h5", provider: "claude" }, turnId: "h5", outcome: { kind: "completed" } } as any, { paseo: {} } as any);
    assert.equal(fifth, null);
    assert.equal(gates.length, 4, "硬租期未到前第 5 路仍被并发上限丢弃");
    // 等硬租期驱逐：底层 4 个 Promise 永不 settle 也必须释放，不能永久死锁。
    await new Promise<void>(resolve => setTimeout(resolve, 130));
    assert.equal(guard.activeCount, 0, "槽位硬租期到期必须强制回收全部永不落定的在途槽位（旧实现永久死锁在 4）");
    assert.ok(logs.some(line => line.includes("硬租期") && line.includes("强制回收") && line.includes("非致命")), "硬租期驱逐必须打一条脱敏诊断日志");
    // 驱逐后新评估可重新获得槽位；正常落定后归零。
    const sixth = guard.evaluate({ agent: { id: "h6", provider: "claude" }, turnId: "h6", outcome: { kind: "completed" } } as any, { paseo: {} } as any);
    await tick();
    assert.equal(gates.length, 5, "租期回收后第 6 路重新进入底层");
    assert.equal(guard.activeCount, 1);
    gates[4]!.resolve(ready(false));
    assert.equal(await sixth, null);
    await tick();
    assert.equal(guard.activeCount, 0);
  } finally {
    for (const gate of gates) gate.resolve(ready(false));
    await guard.dispose();
  }
});

test("R134-r2-Y3-02 每槽唯一释放令牌幂等 + dispose 立即清理：租期驱逐/迟到 settle/dispose 任意顺序只减一次绝不负计数，迟到拒绝仍零 unhandledRejection", async () => {
  // A) 硬租期先驱逐，底层随后才迟到 resolve/reject：不再重复减计数。
  const gates: Array<ReturnType<typeof deferred<any>>> = [];
  const settings = { read() { const gate = deferred<any>(); gates.push(gate); return gate.promise; } };
  const logs: string[] = [];
  const guard = createAskWithoutCardGuard({ settings, log: line => logs.push(line), now: () => BASE, timeoutMs: 20, maxConcurrent: 4, slotLeaseTimeoutMs: 55 });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const run = guard.evaluate({ agent: { id: "a", provider: "claude" }, turnId: "a", outcome: { kind: "completed" } } as any, { paseo: {} } as any);
    await tick();
    assert.equal(guard.activeCount, 1);
    await new Promise<void>(resolve => setTimeout(resolve, 90));
    assert.equal(guard.activeCount, 0, "硬租期先回收唯一令牌");
    gates[0]!.reject(new Error("late secret token=should-not-appear"));
    await tick(); await tick();
    await Promise.resolve(await run);
    assert.equal(guard.activeCount, 0, "租期驱逐后的迟到 reject 不得把计数减成负数或二次释放");
    assert.deepEqual(unhandled, [], "迟到 reject 被吸收零 unhandledRejection");
    assert.ok(!logs.join("\n").includes("should-not-appear"), "诊断日志脱敏不回显迟到错误凭据");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await guard.dispose();
  }
  // B) dispose 立即清理全部占用槽位并取消租期计时器；迟到 resolve 幂等不再减。
  const gatesB: Array<ReturnType<typeof deferred<any>>> = [];
  const settingsB = { read() { const gate = deferred<any>(); gatesB.push(gate); return gate.promise; } };
  const guardB = createAskWithoutCardGuard({ settings: settingsB, log: () => {}, now: () => BASE, timeoutMs: 1000, maxConcurrent: 4, slotLeaseTimeoutMs: 5000 });
  try {
    const runs = ["b1", "b2", "b3", "b4"].map(id => guardB.evaluate({ agent: { id, provider: "claude" }, turnId: id, outcome: { kind: "completed" } } as any, { paseo: {} } as any));
    await tick();
    assert.equal(guardB.activeCount, 4);
    await guardB.dispose();
    assert.equal(guardB.activeCount, 0, "dispose() 必须立即清理全部在途槽位，不等底层永不落定的 Promise");
    assert.deepEqual(await Promise.race([Promise.all(runs), new Promise<string>(resolve => setTimeout(() => resolve("hung"), 200))]), [null, null, null, null], "dispose 快速释放等待外壳");
    for (const gate of gatesB) gate.resolve(ready(false));
    await tick(); await tick(); await tick();
    assert.equal(guardB.activeCount, 0, "dispose 清理后迟到 settle 幂等绝不减为负数");
    // dispose 后计时器已清，等待超过短租期也不会产生负计数/额外日志。
    await new Promise<void>(resolve => setTimeout(resolve, 40));
    assert.equal(guardB.activeCount, 0);
    assert.equal(await guardB.evaluate({ agent: { id: "after", provider: "claude" }, turnId: "after", outcome: { kind: "completed" } } as any, { paseo: {} } as any), null, "dispose 后新评估仍直接拒绝");
  } finally {
    for (const gate of gatesB) gate.resolve(ready(false));
    await guardB.dispose();
  }
});

test("R134-r3-Z1 released 幂等守卫变异击杀：超时驱逐释放后旧请求迟到 settle，同时另一活跃请求仍在途，active 必须保持 1 而非被二次减为 0；删掉 released 守卫本测试必红", async () => {
  const gates: Array<ReturnType<typeof deferred<any>>> = [];
  const settings = { read() { const gate = deferred<any>(); gates.push(gate); return gate.promise; } };
  const logs: string[] = [];
  const guard = createAskWithoutCardGuard({ settings, log: line => logs.push(line), now: () => BASE, timeoutMs: 20, maxConcurrent: 4, slotLeaseTimeoutMs: 100 });
  try {
    // 旧请求 A：底层设置读取挂起，短评估超时快速返回 null 后仍占槽。
    const oldRun = guard.evaluate({ agent: { id: "old", provider: "claude" }, turnId: "old", outcome: { kind: "completed" } } as any, { paseo: {} } as any);
    await new Promise<void>(resolve => setTimeout(resolve, 35));
    assert.equal(await oldRun, null, "旧请求短超时返回 null");
    assert.equal(gates.length, 1);
    assert.equal(guard.activeCount, 1, "短超时后底层挂起仍先占槽");
    // 等旧请求硬租期（100ms）到期：唯一令牌已驱逐释放，active 归零。
    await new Promise<void>(resolve => setTimeout(resolve, 90));
    assert.equal(guard.activeCount, 0, "旧请求硬租期到期驱逐释放");
    assert.ok(logs.some(line => line.includes("硬租期") && line.includes("强制回收")));
    // 新请求 B 进入并在途占用唯一槽位（active=1，底层 gate1 仍挂起）。
    const newRun = guard.evaluate({ agent: { id: "new", provider: "claude" }, turnId: "new", outcome: { kind: "completed" } } as any, { paseo: {} } as any);
    await tick();
    assert.equal(gates.length, 2, "新请求 B 进入底层");
    assert.equal(guard.activeCount, 1, "B 在途占 1 槽");
    // 旧请求 A 的底层读取现在迟到 resolve：其 work.then release 会再次执行。
    // 若删除 released 幂等守卫，这里会把 B 的活跃计数从 1 二次减为 0（下方断言必红）。
    gates[0]!.resolve(ready(false));
    await tick(); await tick(); await tick();
    assert.equal(guard.activeCount, 1, "旧请求 A 迟到 settle 必须被自身 released 令牌幂等忽略；另一活跃请求 B 在途时 active 仍为 1（删掉 released 守卫会错减为 0）");
    assert.equal(await oldRun, null);
    // B 正常落定后才归零，证明没有负计数/泄漏。
    gates[1]!.resolve(ready(false));
    assert.equal(await newRun, null);
    await tick(); await tick(); await tick();
    assert.equal(guard.activeCount, 0, "B 自己落定后正常归零");
  } finally {
    for (const gate of gates) gate.resolve(ready(false));
    await guard.dispose();
  }
});
