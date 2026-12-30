/**
 * 派单 207-A 邮箱脱敏横扫 + SDK logger 契约：
 * - shared/sanitize.ts 的 sanitizeText / sanitizeError / formatDisplayError 全部遮蔽普通邮箱，
 *   包括紧跟句末句号/逗号/括号/引号的邮箱（派单 215-B 起由 213-M 共享母版统一承担，本仓无局部兜底）；
 * - R235-r2 S-C3：仅测试已退役 server/local-daemon-connection.ts 的 SDK logger 用例随文件删除一并移除；
 *   本文件保留在役邮箱脱敏能力回归（sanitizeText/sanitizeError/formatDisplayError）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { formatDisplayError, sanitizeError, sanitizeText } from "../../shared/sanitize.ts";

const EMAILS = [
  "alice@example.com",
  "bob.smith+tag@sub.example.co.uk",
  "ALICE.UPPER@EXAMPLE.ORG",
  "user_123%test@mail.example.cn",
];
const PLAINTEXT_MARKERS = ["alice@example.com", "bob.smith+tag@sub.example.co.uk", "ALICE.UPPER@EXAMPLE.ORG", "user_123%test@mail.example.cn"];

function assertNoPlainEmail(text: string, label: string): void {
  for (const email of PLAINTEXT_MARKERS) {
    assert.ok(!text.toLowerCase().includes(email.toLowerCase()), `${label}: 不得漏出明文邮箱 ${email} -> ${text}`);
  }
  assert.ok(!/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/.test(text), `${label}: 不得残留邮箱形态文本 -> ${text}`);
}

test("R207A 邮箱横扫：sanitizeText / sanitizeError / formatDisplayError 遮蔽普通邮箱及句末标点紧邻形态", () => {
  for (const email of EMAILS) {
    for (const template of [
      `contact ${email} for help`,
      `发信给 ${email}。`,
      `mail ${email}.`,
      `(${email}), next`,
      `"${email}"`,
      `smtp rejected <${email}>; retry`,
    ]) {
      const a = sanitizeText(template);
      assertNoPlainEmail(a, `sanitizeText(${template})`);
      assert.ok(a.includes("[邮箱已隐藏]") || a.includes("[REDACTED]"), `应出现脱敏占位: ${a}`);
      assert.equal(sanitizeText(a), a, "幂等");

      const b = sanitizeError(new Error(template));
      assertNoPlainEmail(b, `sanitizeError(${template})`);

      const c = formatDisplayError(new Error(template));
      assertNoPlainEmail(c, `formatDisplayError(${template})`);
      assert.equal(formatDisplayError(new Error(c)), c, "显示漏斗幂等");
    }
  }
  // 混合路径/凭据/邮箱时仍全部遮蔽（不因一种脱敏干扰另一种）。
  const mixed = sanitizeText("读取 /home/alice/private/secret.txt 失败：token=sk-abcdefghijklmnopqrstuvwxyz012345 mail alice@example.com.");
  assert.ok(!mixed.includes("/home/alice"), "路径仍被遮蔽");
  assert.ok(!mixed.includes("sk-abcdefghijklmnopqrstuvwxyz012345"), "凭据仍被遮蔽");
  assertNoPlainEmail(mixed, "混合敏感文本");
  // 共享母版本身幂等且不误伤无 @ 的普通文本/已脱敏占位。
  const plain = "普通中文说明，无邮箱。";
  assert.equal(sanitizeText(plain), plain);
  const masked = sanitizeText("mail alice@example.com.");
  assert.ok(!masked.includes("alice@example.com"));
  assert.equal(sanitizeText(masked), masked);
});
