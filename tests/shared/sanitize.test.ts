import { test } from "node:test";
import assert from "node:assert/strict";
import { SANITIZE_MAX_LENGTH, sanitizeError, sanitizeText } from "../../shared/sanitize.ts";

test("Bearer 令牌脱敏", () => {
  const secret = "abc123DEF456._~-+/=xyz";
  // 派单145 共享契约：Authorization 键值整段遮罩（包括其后的 Bearer 方案），不保留令牌任何片段。
  const header = sanitizeText(`Authorization: Bearer ${secret}`);
  assert.ok(!header.includes(secret) && !header.includes("abc123DEF456"), header);
  assert.ok(header.includes("[REDACTED]"), header);
  // 裸 Bearer 方案仍保留方案名并以 [REDACTED] 替换令牌。
  const bearer = sanitizeText(`Bearer ${secret}`);
  assert.ok(!bearer.includes(secret) && !bearer.includes("abc123DEF456"), bearer);
  assert.ok(bearer.includes("Bearer [REDACTED]"), bearer);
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

test("派单145-C2/C5: sanitizeText 与 sanitizeError 遮罩带空格路径、撇号路径、邮箱、带前缀变量名与全角凭据，保留原因且不改占位形态", () => {
  const raw = "写入失败 C:\\Program Files (x86)\\Secret App\\conf.yaml 与 C:\\Users\\O'Brien\\My Docs\\note.txt；PGPASSWORD=syntheticPGPassw0rd123；用户token：syntheticFullWidth456；mail sentinel.person@example.invalid；token=\"syntheticToken789\"";
  for (const out of [sanitizeText(raw), sanitizeError(new Error(raw))]) {
    for (const f of ["Program Files", "(x86)", "Secret App", "conf.yaml", "O'Brien", "Brien", "My Docs", "note.txt", "syntheticPGPassw0rd123", "syntheticFullWidth456", "sentinel.person@example.invalid", "syntheticToken789"]) {
      assert.ok(!out.includes(f), `不得残留 ${f}: ${out}`);
    }
    assert.ok(out.includes("写入失败"), `保留失败原因: ${out}`);
    assert.ok(out.includes("[REDACTED]"), `保留凭据占位符: ${out}`);
    assert.ok(out.length <= SANITIZE_MAX_LENGTH);
    assert.equal(sanitizeText(out), out, "幂等");
  }
  // 旧正则被共享模块取代后，带前缀变量名与紧邻中文/全角分隔符仍被遮罩；普通词不误伤。
  const prefixed = sanitizeText("PGPASSWORD=syntheticPGPassw0rd123 monkey=1 keyboard=us sort_key=name tokens=1200");
  assert.ok(!prefixed.includes("syntheticPGPassw0rd123"), prefixed);
  assert.ok(prefixed.includes("monkey=1") && prefixed.includes("keyboard=us") && prefixed.includes("sort_key=name") && prefixed.includes("tokens=1200"), prefixed);
});
