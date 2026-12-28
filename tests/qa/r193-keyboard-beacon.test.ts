import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  KEYBOARD_BEACON_REPORT_KEYS,
  KEYBOARD_BEACON_KINDS,
  createBeaconRateLimiter,
  keyboardBeaconRpc,
  keyboardBeaconReportSchema,
} from "../../shared/keyboard-beacon.ts";
import { SW_CLIENT_BUILD } from "../../shared/build-info.ts";
import { PLUGIN_VERSION } from "../../shared/version.ts";
import { createKeyboardBeaconHandler } from "../../server/keyboard-beacon.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * R193 键盘诊断信标（REQ-95）：契约/限频/脱敏 Node 单测。
 * 信标只在宿主设置 keyboardBeacon=true 时由客户端上报；载荷只含结构化数值与固定枚举，
 * 绝不携带用户正文/批注/图片。服务端写插件日志前必须经 sanitizeText 且限频。
 */

const VALID_REPORT = {
  build: SW_CLIENT_BUILD,
  platform: "ios" as const,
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

test("R193-BEACON-2 构建标识确定性溯源（返工#2 R2-MF-01/02）：PLUGIN_VERSION=package.json.version，SW_CLIENT_BUILD 含该版本且过严格 schema；共享 release.mjs 原生更新 version.ts，无 stamp/无时间戳", () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(PLUGIN_VERSION, pkg.version, "PLUGIN_VERSION 必须等于 package.json.version（单一权威源）");
  assert.ok(SW_CLIENT_BUILD.startsWith(`${PLUGIN_VERSION}+`), "SW_CLIENT_BUILD 必须以当前 PLUGIN_VERSION 开头");
  assert.equal(SW_CLIENT_BUILD, `${PLUGIN_VERSION}+r191-sheet`);
  assert.equal(keyboardBeaconReportSchema.safeParse({ build: SW_CLIENT_BUILD, platform: "ios", kind: "open", at: 1 }).success, true, "构建标识须过信标严格 schema");
  // 共享模板原生契约：release.mjs 与父提交/共享模板逐字节一致（不得单边改），且原生支持 shared/version.ts。
  const release = readFileSync(join(REPO_ROOT, "scripts", "release.mjs"), "utf8");
  assert.ok(release.includes("shared/version.ts") && release.includes("PLUGIN_VERSION"), "release.mjs 原生更新 shared/version.ts");
  assert.ok(!release.includes("stamp-build"), "release.mjs 不得含仓内 stamp 钩子");
  assert.ok(!existsSync(join(REPO_ROOT, "scripts", "stamp-build.mjs")), "stamp-build.mjs 已删除");
  assert.ok(!existsSync(join(REPO_ROOT, "shared", "build-revision.ts")), "build-revision.ts 已删除");
  assert.ok(!/stamp:build/.test(readFileSync(join(REPO_ROOT, "package.json"), "utf8")), "package.json 无 stamp:build");
});

test("R193-BEACON-5 日志恒为合法 JSON（S-01）：遍历全 kind + Web 高精度分辨率，落盘行可 JSON.parse 且 build/at/detail/source 不丢", async () => {
  const lines: string[] = [];
  const handler = createKeyboardBeaconHandler({ log: l => lines.push(l), now: () => 1000, capacity: 1000, windowMs: 60_000 });
  const webPrecision = 289.66668701171875;
  const samples: any[] = [
    { kind: "open", name: "qa-curated-focus", width: 390, height: 844, detail: "screen=1280x800" },
    { kind: "keyboard", name: "keyboardWillShow", height: 336, screenY: 508 },
    { kind: "keyboard", name: "keyboardDidChangeFrame", height: webPrecision, screenY: 844 - webPrecision },
    { kind: "layout", name: "qa-focus-screen", width: 390, height: 810, y: 0 },
    { kind: "window", name: "qa-curated-focus", width: 390, height: 844 },
    { kind: "subscription", name: "qa-curated-focus", value: 6, detail: "events=6" },
    { kind: "resolution", name: "qa-curated-focus", value: webPrecision, height: webPrecision, detail: "active=true,already=false,source=visualViewport" },
  ];
  for (const s of samples) {
    const res = await handler({ build: SW_CLIENT_BUILD, platform: "web", at: 1_700_000_000_000, ...s } as any);
    assert.deepEqual(res, { ok: true });
  }
  assert.equal(lines.length, samples.length);
  for (let i = 0; i < lines.length; i += 1) {
    const json = lines[i].replace(/^\[kb-beacon\] /, "");
    const parsed = JSON.parse(json); // 不得因整行截断而抛 Unterminated string
    assert.equal(parsed.build, SW_CLIENT_BUILD);
    assert.equal(parsed.at, 1_700_000_000_000);
    assert.equal(parsed.kind, samples[i].kind);
    if (samples[i].detail !== undefined) assert.equal(parsed.detail, samples[i].detail, "detail 不得被截断丢失");
    if (samples[i].value !== undefined) assert.equal(parsed.value, samples[i].value, "高精度数值不得丢失");
  }
  const resolution = JSON.parse(lines[lines.length - 1].replace(/^\[kb-beacon\] /, ""));
  assert.ok(String(resolution.detail).includes("source=visualViewport"), "source 尾部保留");
  for (const kind of KEYBOARD_BEACON_KINDS) assert.ok(samples.some(s => s.kind === kind), `覆盖 kind ${kind}`);
});

test("R193-BEACON-6 schema 收紧（S-01）：platform 枚举、name/detail 安全字符集、build 版本+SHA 正则；自由文本夹带一律拒绝", () => {
  const base = { build: SW_CLIENT_BUILD, platform: "ios", kind: "keyboard", at: 1 };
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...base, name: "keyboardWillShow" }).success, true);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...base, platform: "windows" }).success, false);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...base, platform: "ios; drop" }).success, false);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...base, name: "用户正文夹带" }).success, false);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...base, name: "a b" }).success, false);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...base, detail: "active=true,already=false,source=visualViewport" }).success, true);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...base, detail: "C:\\Users\\alice\\secret.txt" }).success, false);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...base, detail: "a@b.com" }).success, false);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...base, build: "0.8.13+r191-kb.1" }).success, true);
  assert.equal(keyboardBeaconReportSchema.safeParse({ ...base, build: "任意正文" }).success, false);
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
