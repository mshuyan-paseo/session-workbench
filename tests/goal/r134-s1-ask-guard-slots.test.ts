import { test } from "node:test";
import assert from "node:assert/strict";
import { createAskWithoutCardGuard } from "../../server/ask-without-card-guard.ts";

/**
 * R134 / SW-S1：提问未发卡守卫评估超时后，调用方仍快速返回，但底层不可取消的真实 collect()
 * 仍在途时必须继续占用全局并发槽位；只有底层 Promise 真正落定（resolve 或 reject）才释放。
 * 这样超时期间无论连续多少个慢回合，真实在途请求数严格不超过 maxConcurrent，迟到拒绝被吸收。
 */

const BASE = 1_800_000_000_000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function ready(enabled = true) {
  return { status: "ready" as const, revision: "r1", values: { askWithoutCardGuard: enabled } };
}

function turnEvent(agentId: string) {
  return {
    agent: { id: agentId, provider: "claude", background: false, parentAgentId: null, labels: {}, metadata: {} },
    turnId: `turn-${agentId}`,
    outcome: { kind: "completed" },
  } as any;
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test("R134-S1-01 超时快速返回但仍占槽：4 路底层挂起期间 activeCount=4，第 5 路被丢弃不进入底层，落定后逐路归零", async () => {
  const gates: Array<ReturnType<typeof deferred<any>>> = [];
  const settings = {
    read() {
      const gate = deferred<any>();
      gates.push(gate);
      return gate.promise;
    },
  };
  const logs: string[] = [];
  const guard = createAskWithoutCardGuard({ settings, log: line => logs.push(line), now: () => BASE, timeoutMs: 30, maxConcurrent: 4 });
  let fifthEntered = false;
  try {
    const started = Date.now();
    const firstFour = ["a1", "a2", "a3", "a4"].map(id => guard.evaluate(turnEvent(id), { paseo: {} } as any));
    await tick();
    assert.equal(gates.length, 4, "前 4 路进入底层设置读取");
    const outcomes = await Promise.race([
      Promise.all(firstFour),
      new Promise<"hung">(resolve => setTimeout(() => resolve("hung"), 800)),
    ]);
    assert.notEqual(outcomes, "hung", "超时保护必须让调用方快速返回，不能挂住生命周期 lane");
    assert.deepEqual(outcomes, [null, null, null, null], "超时回合放弃检查返回 null");
    assert.ok(Date.now() - started < 700, "短超时应迅速生效");
    assert.equal(guard.activeCount, 4, "调用方已超时返回，但 4 路真实 collect() 仍挂起，必须继续占满 4 个槽位（旧实现提前归零）");
    assert.ok(logs.some(line => line.includes("超时") && line.includes("非致命")), "超时记脱敏非致命日志");

    // 第 5 路：真实在途已达上限 4 → 必须立即丢弃，不排队、不进入底层 settings.read。
    const fifth = await Promise.race([
      guard.evaluate(turnEvent("a5"), { paseo: {} } as any),
      new Promise<"hung">(resolve => setTimeout(() => resolve("hung"), 300)),
    ]);
    assert.equal(fifth, null, "第 5 路立即跳过返回 null");
    assert.equal(gates.length, 4, "第 5 路不得进入底层读取（旧实现因提前释放而真实在途 5>4）");
    assert.ok(logs.some(line => line.includes("并发") && line.includes("跳过")), "超限跳过记脱敏日志");
    assert.equal(guard.activeCount, 4, "被丢弃的第 5 路不改变槽位占用");
    fifthEntered = gates.length > 4;
    assert.equal(fifthEntered, false);

    // 底层迟到落定：每落定一路只归还一个槽位。
    gates[0]!.resolve(ready(false));
    await tick();
    assert.equal(guard.activeCount, 3, "第 1 路底层真正落定后归还 1 槽");
    gates[1]!.resolve(ready(false));
    gates[2]!.resolve(ready(false));
    await tick();
    assert.equal(guard.activeCount, 1, "3 路落定后剩 1 路仍占槽");
    gates[3]!.resolve(ready(false));
    await tick();
    assert.equal(guard.activeCount, 0, "全部底层落定后归零");
  } finally {
    for (const gate of gates) gate.resolve(ready(false));
    await guard.dispose();
  }
});

test("R134-S1-02 迟到 reject 零 unhandledRejection：超时后底层刷新拒绝由槽位回收链吸收并最终归还", async () => {
  const pendingRefreshes: Array<ReturnType<typeof deferred<any>>> = [];
  const settings = { async read() { return ready(true); } };
  const context = {
    paseo: {
      agents: {
        ref() {
          return {
            async refresh() {
              const gate = deferred<any>();
              pendingRefreshes.push(gate);
              return await gate.promise;
            },
            timeline: { async refetch() { return { entries: [] }; } },
          };
        },
      },
    },
    signal: new AbortController().signal,
  };
  const logs: string[] = [];
  const guard = createAskWithoutCardGuard({ settings, log: line => logs.push(line), now: () => BASE, timeoutMs: 25, maxConcurrent: 4 });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const runs = ["r1", "r2", "r3", "r4"].map(id => guard.evaluate(turnEvent(id), context as any));
    // 等 4 路都越过 settings.read 到达真实 ref.refresh 挂起。
    for (let i = 0; i < 20 && pendingRefreshes.length < 4; i += 1) await tick();
    assert.equal(pendingRefreshes.length, 4, "4 路均进入底层 refresh");
    const outcomes = await Promise.race([
      Promise.all(runs),
      new Promise<"hung">(resolve => setTimeout(() => resolve("hung"), 800)),
    ]);
    assert.deepEqual(outcomes, [null, null, null, null], "超时返回 null");
    assert.equal(guard.activeCount, 4, "4 路底层 refresh 仍挂起时必须继续占槽");
    const rejected = pendingRefreshes[0]!;
    rejected.reject(new Error("late refresh failed Bearer super-secret-should-not-leak"));
    await tick();
    await tick();
    assert.equal(guard.activeCount, 3, "迟到 reject 落定后归还槽位");
    assert.ok(logs.some(line => line.includes("会话快照读取失败") && line.includes("非致命")));
    assert.ok(!logs.join("\n").includes("super-secret-should-not-leak"), "脱敏日志不回显凭据");
    pendingRefreshes[1]!.resolve(null);
    pendingRefreshes[2]!.reject(new Error("second late rejection"));
    pendingRefreshes[3]!.resolve({ agent: null });
    for (let i = 0; i < 12 && guard.activeCount > 0; i += 1) await tick();
    await new Promise<void>(resolve => setTimeout(resolve, 20));
    assert.equal(guard.activeCount, 0, "全部迟到 resolve/reject 落定后归零");
    assert.deepEqual(unhandled, [], "迟到 reject 必须被吸收，零 unhandledRejection");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    for (const gate of pendingRefreshes) {
      gate.resolve({ agent: null });
    }
    await guard.dispose();
  }
});
