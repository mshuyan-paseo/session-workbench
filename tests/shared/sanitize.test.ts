import { test } from "node:test";
import assert from "node:assert/strict";
import { SANITIZE_MAX_LENGTH, sanitizeError, sanitizeText } from "../../shared/sanitize.ts";

test("Bearer 令牌脱敏", () => {
  const out = sanitizeText("Authorization: Bearer abc123DEF456._~-+/=xyz");
  assert.ok(!out.includes("abc123DEF456"));
  assert.ok(out.includes("Bearer [REDACTED]"));
});

test("URL 内嵌凭据脱敏", () => {
  const out = sanitizeText("fetch https://user:supersecretpass@example.com/path failed");
  assert.ok(!out.includes("supersecretpass"));
  assert.ok(!out.includes("user:"));
  assert.ok(out.includes("://[REDACTED]@example.com"));
});

test("敏感键值对脱敏（api_key/token/secret/password，= 与 : 两种写法）", () => {
  for (const raw of [
    "api_key=sk-abcdefghijklmnop",
    "token: abcdefghijklmnop",
    "secret=abcdefgh",
    "password=hunter2hunter2",
    'API_KEY="quoted-secret-value"',
    "access_token=abcdefghijklmnopqrst",
  ]) {
    const out = sanitizeText(raw);
    assert.ok(out.includes("[REDACTED]"), raw);
    assert.ok(!/abcdefghijklmnop|hunter2|quoted-secret/.test(out), raw);
  }
});

test("≥32 位长秘密串脱敏，短串保留", () => {
  const secret = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6";
  const out = sanitizeText(`失败：${secret} 无效`);
  assert.ok(!out.includes(secret));
  assert.ok(sanitizeText("short-id-123").includes("short-id-123"));
});

test("先脱敏再限长 200 字符", () => {
  const long = "x".repeat(500);
  const out = sanitizeText(long);
  assert.ok(out.length <= SANITIZE_MAX_LENGTH);
  const withSecret = `${"y".repeat(300)} token=abcdefghijklmnop`;
  const out2 = sanitizeText(withSecret);
  assert.ok(out2.length <= SANITIZE_MAX_LENGTH);
  assert.ok(!out2.includes("abcdefghijklmnop"));
});

test("换行与控制字符折叠为单行", () => {
  const out = sanitizeText("第一行\n第二行\r\n\t第三行");
  assert.ok(!out.includes("\n"));
  assert.ok(!out.includes("\r"));
  assert.ok(!out.includes("\t"));
});

test("Error 对象取 message；空值安全", () => {
  assert.equal(sanitizeError(new Error("token=abcdefghijklmnop")), "token=[REDACTED]");
  assert.equal(sanitizeText(null), "null");
  assert.equal(sanitizeText(undefined), "undefined");
});

test("SW-R46-04: JSON 引号键短秘密脱敏（保留 JSON 形态，与母版 S9 同口径）", () => {
  for (const [raw, secret] of [
    ['{"token":"abc123short"}', "abc123short"],
    ['{"password":"shortpw"}', "shortpw"],
    ['{"api_key":"sk-short123"}', "sk-short123"],
    ["{'password':'shortpw'}", "shortpw"],
    ['{"refresh_token":"rt-short"}', "rt-short"],
    ['{"access_token":"at short"}', "at short"],
    ['error: {"client_secret":"cs-short"}', "cs-short"],
  ] as Array<[string, string]>) {
    const out = sanitizeText(raw);
    assert.ok(!out.includes(secret), `秘密泄漏: ${raw} -> ${out}`);
    assert.ok(out.includes("[REDACTED]"), raw);
  }
  assert.equal(sanitizeText('{"token":"abc123short"}'), '{"token":"[REDACTED]"}');
  // 裸 key=value 形态保持旧输出。
  assert.equal(sanitizeText("token=abc123short"), "token=[REDACTED]");
});

test("脱敏不破坏正常中文错误信息", () => {
  const out = sanitizeText("会话 agent-a 的需求 metadata 损坏或归属不符，已保留原数据");
  assert.equal(out, "会话 agent-a 的需求 metadata 损坏或归属不符，已保留原数据");
});