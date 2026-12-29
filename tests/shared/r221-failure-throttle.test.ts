import { test } from "node:test";
import assert from "node:assert/strict";
import { createFailureThrottle } from "../../server/failure-throttle.ts";

test("R221 D-C8 状态键节流器：首条立即、每第10次或60s一条附累计计数，恢复清除并恰输出一条摘要且全脱敏", () => {
  let at = 1_000;
  const lines: string[] = [];
  const throttle = createFailureThrottle({ log: line => lines.push(line), everyN: 10, everyMs: 60_000, now: () => at });
  // First failure emits immediately with cumulative count 1 and redaction.
  assert.equal(throttle.failure("qa:refresh", "刷新失败", new Error("token=supersecret1234567890 at C:\\Users\\alice\\secret.txt")), true);
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.includes("累计失败 1 次"));
  assert.ok(!lines[0]!.includes("supersecret1234567890") && !lines[0]!.includes("C:\\Users\\alice"));
  assert.ok(lines[0]!.includes("[EMAIL已隐藏]") === false);
  // Failures 2..9 stay silent within the 60s window.
  for (let i = 2; i <= 9; i += 1) {
    at += 100;
    assert.equal(throttle.failure("qa:refresh", "刷新失败", "same failure"), false, `failure ${i} must be throttled`);
  }
  assert.equal(lines.length, 1);
  // Exactly the 10th absolute failure emits again with cumulative count.
  at += 100;
  assert.equal(throttle.failure("qa:refresh", "刷新失败", "same failure"), true);
  assert.equal(lines.length, 2);
  assert.ok(lines[1]!.includes("累计失败 10 次"));
  // Another key is isolated and emits its own first immediately.
  assert.equal(throttle.failure("goal:observation", "观察失败", "isolated"), true);
  assert.equal(lines.length, 3);
  assert.ok(lines[2]!.includes("观察失败") && lines[2]!.includes("累计失败 1 次"));
  // Time window: count 11 is not every 10th but 60s elapsed since last emit -> emits cumulative 11.
  at += 60_000;
  assert.equal(throttle.failure("qa:refresh", "刷新失败", "same failure"), true);
  assert.equal(lines.length, 4);
  assert.ok(lines[3]!.includes("累计失败 11 次"));
  // Within the new window, count 12 is silent.
  at += 500;
  assert.equal(throttle.failure("qa:refresh", "刷新失败", "same failure"), false);
  assert.equal(lines.length, 4);
  assert.deepEqual(throttle.peek("qa:refresh")?.count, 12);
  // Recovery emits exactly one summary with the previous cumulative count and clears state.
  assert.equal(throttle.recovered("qa:refresh", "刷新恢复"), true);
  assert.equal(lines.length, 5);
  assert.ok(lines[4]!.includes("刷新恢复") && lines[4]!.includes("已恢复") && lines[4]!.includes("累计失败 12 次"));
  assert.equal(throttle.peek("qa:refresh"), undefined);
  assert.equal(throttle.recovered("qa:refresh", "刷新恢复"), false, "second recovery emits nothing");
  assert.equal(lines.length, 5);
  // Other key state remains untouched.
  assert.equal(throttle.peek("goal:observation")?.count, 1);
  throttle.dispose();
  assert.equal(throttle.failure("other", "after dispose"), false);
  assert.equal(lines.length, 5);
});
