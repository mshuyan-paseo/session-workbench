import { test } from "node:test";
import assert from "node:assert/strict";
import {
  KEYBOARD_BEACON_REPORT_KEYS,
  createBeaconRateLimiter,
  keyboardBeaconRpc,
  keyboardBeaconReportSchema,
} from "../../shared/keyboard-beacon.ts";
import { SW_CLIENT_BUILD } from "../../shared/build-info.ts";
import { createKeyboardBeaconHandler } from "../../server/keyboard-beacon.ts";

/**
 * R193 键盘诊断信标（REQ-95）：契约/限频/脱敏 Node 单测。
 * 信标只在宿主设置 keyboardBeacon=true 时由客户端上报；载荷只含结构化数值与固定枚举，
 * 绝不携带用户正文/批注/图片。服务端写插件日志前必须经 sanitizeText 且限频。
 */

const VALID_REPORT = {
  build: SW_CLIENT_BUILD,
  platform: "ios",
  kind: "keyboard" as const,
  name: "keyboardWillShow",
  height: 336,
  screenY: 516,
  at: 1_700_000_000_000,
};

test("R193-BEACON-1 契约：RPC 名 mobile.keyboard.beacon；合法报告通过；畸形/越界/未知键一律拒绝", () => {
  assert.equal(keyboardBeaconRpc.name, "mobile.keyboard.beacon");
  assert.equal(keyboardBeaconReportSchema.safeParse(VALID_REPORT).success, true);
  // 白名单键固定：不允许任何额外自由文本字段混入用户内容。
  assert.deepEqual([...KEYBOARD_BEACON_REPORT_KEYS].sort(), [
    "at", "build", "detail", "height", "kind", "name", "platform", "screenY", "value", "width", "y",
  ]);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...VALID_REPORT, kind: "exfiltrate" }).success, false);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...VALID_REPORT, height: Number.POSITIVE_INFINITY }).success, false);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...VALID_REPORT, height: Number.NaN }).success, false);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...VALID_REPORT, at: -1 }).success, false);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...VALID_REPORT, at: 1.5 }).success, false);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...VALID_REPORT, detail: "x".repeat(161) }).success, false);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...VALID_REPORT, build: "" }).success, false);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...VALID_REPORT, platform: "" }).success, false);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...VALID_REPORT, name: "x".repeat(49) }).success, false);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...VALID_REPORT, secretText: "用户正文" }).success, false, "未知键必须被拒绝，杜绝正文夹带");
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...VALID_REPORT, kind: "open", height: undefined, screenY: undefined, name: undefined }).success, true);
});

test("R193-BEACON-2 构建标识：客户端 bundle 内嵌 revision 标记，旧包（v0.8.12/v0.8.13）无此信标即可判别", () => {
  assert.match(SW_CLIENT_BUILD, /^\d+\.\d+\.\d+\+r191-kb\.\d+$/, "构建标识必须带版本与 r191-kb 原型修订号");
});

test("R193-BEACON-3 服务端：合法报告写插件日志（脱敏结构化行）并返回 ok:true；detail 中的路径/邮箱/凭据被遮罩", async () => {
  const lines: string[] = [];
  const handler = createKeyboardBeaconHandler({ log: line => lines.push(line), now: () => 1000 });
  const res = await handler({ ...VALID_REPORT, kind: "open", detail: "subs=6" });
  assert.deepEqual(res, { ok: true });
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes("[kb-beacon]"), `日志行需带信标前缀: ${lines[0]}`);
  assert.ok(lines[0].includes(SW_CLIENT_BUILD));
  assert.ok(lines[0].includes("ios"));
  assert.ok(lines[0].includes("keyboardWillShow") || lines[0].includes("open"));
  const leak = await handler({
    ...VALID_REPORT,
    kind: "subscription",
    detail: "C:\\Users\\alice\\secret.txt a@b.com password=hunter2",
  });
  assert.deepEqual(leak, { ok: true });
  const leakLine = lines[lines.length - 1];
  assert.ok(!leakLine.includes("C:\\Users\\alice"), `路径必须遮罩: ${leakLine}`);
  assert.ok(!leakLine.includes("a@b.com"), `邮箱必须遮罩: ${leakLine}`);
  assert.ok(!leakLine.includes("hunter2"), `凭据必须遮罩: ${leakLine}`);
});

test("R193-BEACON-4 限频：窗口内容量上限丢弃超额报告（仍 ok:true 不抛错），窗口过后恢复；纯函数可注入时钟", async () => {
  let current = 0;
  const limiter = createBeaconRateLimiter({ capacity: 3, windowMs: 1000, now: () => current });
  assert.equal(limiter.allow(), true);
  assert.equal(limiter.allow(), true);
  assert.equal(limiter.allow(), true);
  assert.equal(limiter.allow(), false, "第 4 条超额必须丢弃");
  assert.equal(limiter.allow(), false);
  current = 1000;
  assert.equal(limiter.allow(), true, "窗口滚动后恢复");
  const lines: string[] = [];
  const handler = createKeyboardBeaconHandler({ log: line => lines.push(line), now: () => current, capacity: 2, windowMs: 1000 });
  current = 2000;
  for (let i = 0; i < 5; i += 1) await handler(VALID_REPORT);
  assert.equal(lines.length, 2, "服务端同一窗口只写容量上限条日志");
  current = 3001;
  await handler(VALID_REPORT);
  assert.equal(lines.length, 3);
});