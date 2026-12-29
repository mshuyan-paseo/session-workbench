import { test } from "node:test";
import assert from "node:assert/strict";
import contribute from "../../index.server.ts";
import { goalWakeRpc } from "../../shared/goal/contracts.ts";
import { createRetryScheduler, GOAL_WAKE_BACKOFF_MS, GOAL_WAKE_STEADY_MS } from "../../server/goal/wake-bootstrap.ts";

/** 派单147-S B-1 自举调度/生命周期；真实进程级联动见 fix-146/report-147-s.md。 */
const flush = async (rounds = 16) => { for (let i = 0; i < rounds; i++) await new Promise(r => setImmediate(r)); };
function fakeClock() {
  let now = 0; let next = 1; const timers = new Map<number, { cb: () => void; at: number }>();
  return { now: () => now, setTimer: (cb: () => void, ms: number) => { const id = next++; timers.set(id, { cb, at: now + ms }); return id; }, clearTimer: (id: number) => { timers.delete(id); }, advance(ms: number) { const target = now + ms; for (;;) { let e: [number, { cb: () => void; at: number }] | null = null; for (const entry of timers) if (entry[1].at <= target && (!e || entry[1].at < e[1].at)) e = entry; if (!e) break; now = e[1].at; timers.delete(e[0]); e[1].cb(); } now = target; }, pending: () => timers.size };
}
function fakeServer() {
  const hooks = new Map<string, (...args: any[]) => any>();
  const handlers = new Map<string, (...args: any[]) => any>();
  return { hooks, handlers, server: { addHook(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); return () => hooks.delete(name); }, handle(contract: { name: string }, fn: (...args: any[]) => any) { handlers.set(contract.name, fn); return () => handlers.delete(contract.name); }, registerSettings(definition: any) { return { read: async () => ({ status: "ready", revision: "test", values: definition.schema.parse({}) }), subscribe: () => () => {} }; } } };
}
function fakePaseo() {
  const calls = { list: 0, goalList: 0, send: 0, setMetadata: 0 };
  const subscription = { release: async () => {}, subscribe: () => () => {} };
  const paseo = { agents: Object.assign({
    async list(options: any) {
      calls.list += 1;
      // R110：choices 启动恢复也会用 agents.list 分页枚举待发记录（includeBackground:true 且无 subscribe）；
      // 此处单独统计目标引擎的 startObservation（带 subscribe）/startupScan（无 includeBackground）调用次数。
      if (options?.subscribe || options?.filter?.includeBackground !== true) calls.goalList += 1;
      return { entries: [], pageInfo: { hasMore: false }, subscription };
    },
  }, { ref() { return { refresh: async () => null, send: async () => { calls.send += 1; }, setMetadata: async () => { calls.setMetadata += 1; }, timeline: { refetch: async () => ({ entries: [] }) } }; }, }), requirements: {} };
  return { paseo, calls };
}

test("147-S/B1-S1 有界退避：0.5/1/2/5/10 秒后每30秒；仅首次与每第10次记脱敏日志；成功停", async () => {
  const clock = fakeClock(); const gaps: number[] = []; const logs: string[] = []; let failsLeft = 12; let attempts = 0;
  const s = createRetryScheduler({ label: "自举唤醒", delaysMs: GOAL_WAKE_BACKOFF_MS, steadyMs: GOAL_WAKE_STEADY_MS, attempt: async () => { attempts += 1; if (failsLeft-- > 0) throw new Error("connect failed path C:\\Users\\Private\\secret.txt"); return true; }, isCancelled: () => false, log: line => logs.push(line), setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  s.start(); await flush();
  for (let i = 0; i < 12; i++) {
    assert.ok(clock.pending() >= 1, `失败#${i + 1} 已排下一次退避`);
    const before = clock.now();
    while (attempts === i + 1) clock.advance(10);
    gaps.push(clock.now() - before);
    await flush();
  }
  // 记录从每个失败到下一次失败的等待间隔（第一次尝试立即发起）。
  assert.deepEqual(gaps.slice(0, 5), [500, 1_000, 2_000, 5_000, 10_000]);
  assert.ok(gaps.slice(5, 11).every(g => g === 30_000), `第6~12次失败后退避应每30秒：${gaps.join(",")}`);
  assert.equal(attempts, 13, "第13次成功");
  assert.equal(logs.length, 2, "仅第1次与第10次失败记日志");
  for (const line of logs) assert.ok(!line.includes("Private") && !line.includes("secret.txt"), "日志经共享脱敏不泄露路径");
  assert.equal(clock.pending(), 0, "成功后不再排定时器");
  await s.stop();
});

test("147-S/B1-S2 stop/dispose 取消退避定时器并等待在途 attempt；之后零新尝试零定时器", async () => {
  const clock = fakeClock(); let release!: (ok: boolean) => void; let attempts = 0;
  const s = createRetryScheduler({ label: "自举", attempt: () => { attempts += 1; return new Promise<boolean>(resolve => { release = resolve; }); }, isCancelled: () => false, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  s.start(); await flush(); assert.equal(attempts, 1); let stopped = false; const stopping = s.stop().then(() => { stopped = true; }); await flush(); assert.equal(stopped, false, "stop 等待在途连接 settle"); release(false); await stopping; await flush(); assert.equal(clock.pending(), 0); assert.equal(attempts, 1, "停止后不再重试");
  const clock2 = fakeClock(); let count2 = 0; const s2 = createRetryScheduler({ label: "自举", attempt: async () => { count2 += 1; return false; }, isCancelled: () => false, setTimer: clock2.setTimer, clearTimer: clock2.clearTimer });
  s2.start(); await flush(); assert.equal(count2, 1); assert.equal(clock2.pending(), 1, "失败后退避定时器在位"); await s2.stop(); assert.equal(clock2.pending(), 0, "dispose 清掉退避定时器"); clock2.advance(120_000); await flush(); assert.equal(count2, 1);
});

test("147-S/B1-S3 自举只调用内部 goal.wake：首次失败退避恢复；成功 bind 一次、扫描一次、不读写会话/不发消息", async () => {
  const clock = fakeClock(); const f = fakeServer(); const { paseo, calls } = fakePaseo(); let wakeCalls = 0; let bound = false; const logs: string[] = [];
  const wake = async () => { wakeCalls += 1; if (wakeCalls === 1) throw new Error("daemon restarting"); const h = f.handlers.get("session-workbench.goal.wake"); assert.equal(typeof h, "function", "goal.wake RPC 已注册"); bound = await h!({}, { paseo }); return bound; };
  const cleanup = contribute(f.server as any, { wake, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: l => logs.push(l) });
  assert.equal(f.handlers.has("session-workbench.goal.wake"), true); assert.equal(goalWakeRpc.input.safeParse({}).success, true); assert.equal(goalWakeRpc.input.safeParse({ text: "x" }).success, false);
  // R193 契约更新依据：新增 mobile.keyboard.beacon 信标 RPC（13→14）；仍不暴露客户端发送入口。
  // R208：新增 session-workbench.chat.message.image.read（14→15）；仍不暴露客户端发送入口。
  assert.equal(f.handlers.size, 15, "R208 新增附图条读取后共 15 个；不暴露客户端发送入口");
  await flush(); assert.equal(wakeCalls, 1, "贡献后异步首次自举"); assert.ok(logs.length === 1 && logs[0]!.includes("将退避重试"), "首次失败记一次脱敏日志");
  clock.advance(500); await flush(); assert.equal(wakeCalls, 2, "0.5秒后恢复重试"); assert.equal(bound, true);
  await flush(); assert.equal(calls.goalList, 2, "startObservation + startupScan 各列一次，无重复绑定/扫描"); assert.equal(calls.send, 0, "唤醒路径不发消息"); assert.equal(calls.setMetadata, 0, "唤醒路径不读写元数据");
  assert.equal(f.handlers.get("session-workbench.goal.wake")!({}, { paseo }), true); await flush(); assert.equal(calls.goalList, 2, "再次 wake 已绑定不重复扫描");
  await cleanup(); assert.equal(clock.pending(), 0, "dispose 后零退避定时器"); assert.equal(f.hooks.size, 0); assert.equal(clock.pending(), 0);
});

test("147-S/B1-S4 hook 先到：立即绑定一次、取消在途自举并中止信号；后续 wake 不再重复扫描", async () => {
  const clock = fakeClock(); const f = fakeServer(); const { paseo, calls } = fakePaseo(); let wakeCalls = 0; let aborted = false; let rejectWake!: (e: Error) => void;
  const wake = (signal: AbortSignal) => { wakeCalls += 1; return new Promise<boolean>((_, reject) => { rejectWake = reject; signal.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); }, { once: true }); }); };
  const cleanup = contribute(f.server as any, { wake, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: () => {} });
  await flush(); assert.equal(wakeCalls, 1);
  const turnBefore = f.hooks.get("agent.turn.before")!; await turnBefore({ agent: { id: "a", provider: "claude" }, turnId: null }, { paseo });
  assert.equal(aborted, true, "hook bind 立即 abort 自举连接"); rejectWake(new Error("aborted")); await flush();
  assert.equal(calls.goalList, 2, "hook 绑定启动观察+扫描各一次"); assert.equal(wakeCalls, 1, "取消后在途自举失败不再排重试"); assert.equal(clock.pending(), 0, "已绑定后自举定时器为零");
  assert.equal(f.handlers.get("session-workbench.goal.wake")!({}, { paseo }), true); await flush(); assert.equal(calls.goalList, 2, "wake 返回已绑定，不二次 bind/scan"); assert.equal(calls.send, 0); assert.equal(calls.setMetadata, 0);
  await cleanup(); assert.equal(clock.pending(), 0);
});

test("147-S/B1-S5 自举在途时 dispose：同步取消定时器、abort 连接、在途 settle 后零句柄零尝试", async () => {
  const clock = fakeClock(); const f = fakeServer(); let aborted = false; let rejectWake!: (e: Error) => void; let wakeCalls = 0;
  const wake = (signal: AbortSignal) => { wakeCalls += 1; return new Promise<boolean>((_, reject) => { rejectWake = reject; signal.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); }, { once: true }); }); };
  const cleanup = contribute(f.server as any, { wake, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: () => {} }); await flush(); assert.equal(wakeCalls, 1);
  const stopping = cleanup(); assert.equal(aborted, true, "dispose abort 在途连接"); rejectWake(new Error("aborted")); await stopping; await flush(); assert.equal(clock.pending(), 0); assert.equal(wakeCalls, 1, "dispose 后不再重试");
});
