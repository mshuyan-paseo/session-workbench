import { test } from "node:test";
import assert from "node:assert/strict";
import { createRetryScheduler, RETRY_BACKOFF_MS, RETRY_STEADY_MS } from "../../server/retry-scheduler.ts";

/** R225：自举唤醒退役后保留的通用有界退避调度器（目标观察/启动扫描仍使用）。 */
const flush = async (rounds = 16) => { for (let i = 0; i < rounds; i++) await new Promise(r => setImmediate(r)); };
function fakeClock() {
  let now = 0; let next = 1; const timers = new Map<number, { cb: () => void; at: number }>();
  return { now: () => now, setTimer: (cb: () => void, ms: number) => { const id = next++; timers.set(id, { cb, at: now + ms }); return id; }, clearTimer: (id: number) => { timers.delete(id); }, advance(ms: number) { const target = now + ms; for (;;) { let e: [number, { cb: () => void; at: number }] | null = null; for (const entry of timers) if (entry[1].at <= target && (!e || entry[1].at < e[1].at)) e = entry; if (!e) break; now = e[1].at; timers.delete(e[0]); e[1].cb(); } now = target; }, pending: () => timers.size };
}

test("R225 有界退避：0.5/1/2/5/10 秒后每30秒；仅首次与每第10次记脱敏日志；成功停", async () => {
  const clock = fakeClock(); const gaps: number[] = []; const logs: string[] = []; let failsLeft = 12; let attempts = 0;
  const s = createRetryScheduler({ label: "启动扫描", delaysMs: RETRY_BACKOFF_MS, steadyMs: RETRY_STEADY_MS, attempt: async () => { attempts += 1; if (failsLeft-- > 0) throw new Error("connect failed path C:\\Users\\Private\\secret.txt"); return true; }, isCancelled: () => false, log: line => logs.push(line), setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  s.start(); await flush();
  for (let i = 0; i < 12; i++) {
    assert.ok(clock.pending() >= 1, `失败#${i + 1} 已排下一次退避`);
    const before = clock.now();
    while (attempts === i + 1) clock.advance(10);
    gaps.push(clock.now() - before);
    await flush();
  }
  assert.deepEqual(gaps.slice(0, 5), [500, 1_000, 2_000, 5_000, 10_000]);
  assert.ok(gaps.slice(5, 11).every(g => g === 30_000), `第6~12次失败后退避应每30秒：${gaps.join(",")}`);
  assert.equal(attempts, 13, "第13次成功");
  assert.equal(logs.length, 2, "仅第1次与第10次失败记日志");
  for (const line of logs) assert.ok(!line.includes("Private") && !line.includes("secret.txt"), "日志经共享脱敏不泄露路径");
  assert.equal(clock.pending(), 0, "成功后不再排定时器");
  await s.stop();
});

test("R225 有界退避 stop/dispose：取消退避定时器并等待在途 attempt；之后零新尝试零定时器", async () => {
  const clock = fakeClock(); let release!: (ok: boolean) => void; let attempts = 0;
  const s = createRetryScheduler({ label: "启动扫描", attempt: () => { attempts += 1; return new Promise<boolean>(resolve => { release = resolve; }); }, isCancelled: () => false, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  s.start(); await flush(); assert.equal(attempts, 1); let stopped = false; const stopping = s.stop().then(() => { stopped = true; }); await flush(); assert.equal(stopped, false, "stop 等待在途 attempt settle"); release(false); await stopping; await flush(); assert.equal(clock.pending(), 0); assert.equal(attempts, 1, "停止后不再重试");
  const clock2 = fakeClock(); let count2 = 0; const s2 = createRetryScheduler({ label: "启动扫描", attempt: async () => { count2 += 1; return false; }, isCancelled: () => false, setTimer: clock2.setTimer, clearTimer: clock2.clearTimer });
  s2.start(); await flush(); assert.equal(count2, 1); assert.equal(clock2.pending(), 1, "失败后退避定时器在位"); await s2.stop(); assert.equal(clock2.pending(), 0, "stop 清掉退避定时器"); clock2.advance(120_000); await flush(); assert.equal(count2, 1);
});
