import { test } from "node:test";
import assert from "node:assert/strict";
import { createAskWithoutCardGuard } from "../../server/ask-without-card-guard.ts";

/**
 * R125 r2 S-1：守卫评估器每次顶层 completed 回合只做一次设置读/refresh/整回合 refetch，
 * 并具备 5s 级可注入短超时、dispose 取消、全局并发上限、同 agent 不头阻塞与脱敏日志。
 * 旧基线 8101ee9 的 guard 无 evaluate → 本文件红。
 */

const BASE = 1_800_000_000_000;
const ASK_TEXT = "需要你帮忙确认这两件事，方便时请找蒋澈问一下。";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function ready(enabled = true) {
  return { status: "ready" as const, revision: "r1", values: { askWithoutCardGuard: enabled } };
}

function setup(overrides: {
  settings?: any;
  snapshot?: any;
  entries?: any[];
  onRefresh?: () => Promise<any> | any;
} = {}) {
  const calls = { settings: 0, refresh: 0, refetch: 0 };
  const settings = overrides.settings ?? {
    async read() { calls.settings += 1; return ready(); },
  };
  const snapshot = overrides.snapshot ?? {
    agent: { id: "main", status: "idle", provider: "claude", background: false, labels: {}, parentAgentId: null, nextTurnPending: false, metadata: {} },
  };
  const entries = overrides.entries ?? [{ turnId: "t1", item: { type: "assistant_message", text: ASK_TEXT, messageId: "a1" } }];
  const context = {
    paseo: {
      agents: {
        ref(agentId: string) {
          assert.equal(agentId, "main");
          return {
            async refresh() {
              calls.refresh += 1;
              if (overrides.onRefresh) return await overrides.onRefresh();
              return structuredClone(snapshot);
            },
            timeline: {
              async refetch(options: any) {
                calls.refetch += 1;
                assert.deepEqual(options, { direction: "tail", limit: 1, wholeTurns: true });
                return { entries: structuredClone(entries), hasOlder: false };
              },
            },
          };
        },
      },
    },
    signal: new AbortController().signal,
  };
  return { calls, context, settings };
}

function event(agentId = "main", text = ASK_TEXT) {
  return {
    agent: { id: agentId, provider: "claude", background: false, parentAgentId: null, labels: {}, metadata: {} },
    turnId: "t1",
    outcome: { kind: "completed" },
    text,
  } as any;
}

test("R125 r2 评估器：一次顶层 completed 回合仅 1 次设置读、1 次 refresh、1 次整回合 refetch，返回自检候选", async () => {
  const f = setup();
  const logs: string[] = [];
  const guard = createAskWithoutCardGuard({ settings: f.settings, log: line => logs.push(line), now: () => BASE, timeoutMs: 1000 });
  try {
    guard.onTurnBefore({ agent: { id: "main" }, turnId: "t1" });
    const offer = await guard.evaluate(event(), f.context as any);
    assert.ok(offer, "命中应返回候选供 GoalEngine 统一协调");
    assert.equal(offer!.dedupeKey, "turn:t1");
    assert.equal(offer!.turnId, "t1");
    assert.ok(offer!.matchedRuleIds.length > 0);
    assert.ok(offer!.text.includes("如果你刚才向用户提出了需要其处理、确认或线下配合的事项，请改用问答卡发出；若没有，忽略本提醒即可。"));
    assert.ok(offer!.text.includes("request_user_choices"));
    assert.deepEqual(f.calls, { settings: 1, refresh: 1, refetch: 1 });
    assert.deepEqual(logs, []);
  } finally {
    await guard.dispose();
  }
});

test("R125 r2 评估器：设置读挂起 → 短超时后本回合放弃并记脱敏日志，不 refresh/refetch", async () => {
  const never = deferred<any>();
  const f = setup({ settings: { read: () => never.promise } });
  const logs: string[] = [];
  const guard = createAskWithoutCardGuard({ settings: f.settings, log: line => logs.push(line), now: () => BASE, timeoutMs: 30 });
  try {
    const started = Date.now();
    const outcome = await Promise.race([
      guard.evaluate(event(), f.context as any),
      new Promise<"hung">(resolve => setTimeout(() => resolve("hung"), 1000)),
    ]);
    assert.equal(outcome, null, "超时必须放弃本回合返回 null，不得挂住");
    assert.ok(Date.now() - started < 800, "短超时应迅速生效");
    assert.equal(f.calls.refresh, 0);
    assert.equal(f.calls.refetch, 0);
    assert.equal(logs.length, 1);
    assert.ok(logs[0]!.includes("超时") && logs[0]!.includes("非致命"), "记录超时脱敏日志");
  } finally {
    await guard.dispose();
  }
});

test("R125 r2 评估器：dispose 取消在途评估（不等待底层挂起 promise），返回 null 且无泄漏", async () => {
  const never = deferred<any>();
  const f = setup({ settings: { read: () => never.promise } });
  const logs: string[] = [];
  const guard = createAskWithoutCardGuard({ settings: f.settings, log: line => logs.push(line), timeoutMs: 5000 });
  const pending = guard.evaluate(event(), f.context as any);
  await new Promise<void>(resolve => setImmediate(resolve));
  const started = Date.now();
  await guard.dispose();
  const outcome = await Promise.race([
    pending,
    new Promise<"hung">(resolve => setTimeout(() => resolve("hung"), 1000)),
  ]);
  assert.equal(outcome, null, "dispose 必须立刻取消等待，不能等满 5s");
  assert.ok(Date.now() - started < 800);
  // R134 SW-S1 + r2/Y3：超时/取消仍由硬租期防永久死锁，但 dispose() 必须立即清理全部在途槽位与租期计时器；
  // 底层迟到落定经唯一 released 令牌幂等忽略，绝不再减为负数。
  assert.equal(guard.activeCount, 0, "dispose() 立即清理全部在途槽位（r2/Y3 最终不变量）");
  never.resolve(ready(false));
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(guard.activeCount, 0, "dispose 清理后底层迟到 resolve 幂等，不产生负计数");
  // dispose 后新调用直接拒绝进入。
  assert.equal(await guard.evaluate(event(), f.context as any), null);
});

test("R125 r2 评估器：全局并发上限（超限立即跳过并记脱敏日志，不排队）", async () => {
  const gates: Array<ReturnType<typeof deferred<any>>> = [];
  const settings = {
    read() {
      const d = deferred<any>();
      gates.push(d);
      return d.promise;
    },
  };
  const f = setup({ settings });
  const logs: string[] = [];
  const guard = createAskWithoutCardGuard({ settings, log: line => logs.push(line), now: () => BASE, timeoutMs: 2000, maxConcurrent: 2 });
  try {
    const first = guard.evaluate(event("agent-a"), f.context as any);
    const second = guard.evaluate(event("agent-b"), f.context as any);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(guard.activeCount, 2, "两个在途占满全局并发");
    // 第三个评估超全局上限：立即跳过并记脱敏日志，不进入设置读取/不排队。
    const skipped = await Promise.race([
      guard.evaluate(event("agent-c"), f.context as any),
      new Promise<"hung">(resolve => setTimeout(() => resolve("hung"), 500)),
    ]);
    assert.equal(skipped, null);
    assert.ok(logs.some(line => line.includes("并发") && line.includes("跳过")), "超并发上限应记脱敏日志");
    assert.equal(gates.length, 2, "超限评估未进入底层读取");
    assert.equal(guard.activeCount, 2);
    gates[0]!.resolve(ready(false));
    gates[1]!.resolve(ready(false));
    await Promise.all([first, second]);
    assert.equal(guard.activeCount, 0);
  } finally {
    for (const gate of gates) gate.resolve(ready(false));
    await guard.dispose();
  }
});

test("R125 r2 评估器：同一 agent 的后续评估不被前一个挂起评估头阻塞（无 per-agent lane）", async () => {
  const hang = deferred<any>();
  let call = 0;
  const settings = {
    read() {
      call += 1;
      if (call === 1) return hang.promise;
      return Promise.resolve(ready(false));
    },
  };
  const f = setup({ settings });
  const logs: string[] = [];
  const guard = createAskWithoutCardGuard({ settings, log: line => logs.push(line), now: () => BASE, timeoutMs: 5000, maxConcurrent: 4 });
  try {
    const first = guard.evaluate(event("agent-a"), f.context as any);
    await new Promise<void>(resolve => setImmediate(resolve));
    const started = Date.now();
    const second = await Promise.race([
      guard.evaluate(event("agent-a"), f.context as any),
      new Promise<"hung">(resolve => setTimeout(() => resolve("hung"), 500)),
    ]);
    assert.notEqual(second, "hung", "同 agent 新评估不得排在挂起评估后面");
    assert.equal(second, null);
    assert.ok(Date.now() - started < 400, "后续评估立即完成");
    assert.equal(guard.activeCount, 1, "只有最初的挂起评估仍在途");
    hang.resolve(ready(false));
    await first;
    assert.equal(guard.activeCount, 0);
    assert.deepEqual(logs, []);
  } finally {
    hang.resolve(ready(false));
    await guard.dispose();
  }
});

test("R125 r2 评估器：refresh 异常只记脱敏非致命日志并静默返回 null，不泄漏敏感凭据/路径", async () => {
  const f = setup({ onRefresh: async () => { throw new Error("password=supersecret-token /home/alice/private/secret.txt"); } });
  const logs: string[] = [];
  const guard = createAskWithoutCardGuard({ settings: f.settings, log: line => logs.push(line), now: () => BASE, timeoutMs: 500 });
  try {
    guard.onTurnBefore({ agent: { id: "main" }, turnId: "t1" });
    const outcome = await guard.evaluate(event(), f.context as any);
    assert.equal(outcome, null);
    assert.equal(logs.length, 1);
    assert.ok(logs[0]!.includes("失败") && logs[0]!.includes("非致命"));
    assert.ok(!logs[0]!.includes("supersecret-token"));
    assert.ok(!logs[0]!.includes("/home/alice/private/secret.txt"));
  } finally {
    await guard.dispose();
  }
});
