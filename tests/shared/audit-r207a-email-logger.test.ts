/**
 * 派单 207-A 邮箱脱敏横扫 + SDK logger 契约：
 * - shared/sanitize.ts 的 sanitizeText / sanitizeError / formatDisplayError 全部遮蔽普通邮箱，
 *   包括紧跟句末句号/逗号/括号/引号的邮箱（派单 215-B 起由 213-M 共享母版统一承担，本仓无局部兜底）；
 * - 同步后的共享 createSanitizedSdkLogger 走脱敏/限长/稳定键限流漏斗，不裸打 Error/邮箱/路径；
 * - 自建 lean client 的 wake-bootstrap 直接注入共享 logger（默认 console sink）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { formatDisplayError, sanitizeError, sanitizeText } from "../../shared/sanitize.ts";
import { createSanitizedSdkLogger } from "../../server/local-daemon-connection.ts";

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

test("R207A SDK logger：共享 createSanitizedSdkLogger 输出单行脱敏限长文本（邮箱/路径/凭据/Error 不裸打），首条与每第10条限流", () => {
  const lines: string[] = [];
  const logger = createSanitizedSdkLogger({ sink: (line) => lines.push(line), maxLength: 300, homeDir: "C:\\Users\\alice" });
  for (let i = 0; i < 25; i += 1) {
    logger.error({ err: new Error("smtp connect failed"), to: "alice@example.com", file: "C:\\Users\\alice\\.paseo\\token.txt", token: "sk-abcdefghijklmnopqrstuvwxyz012345" }, `Send failed for bob.smith+tag@sub.example.co.uk`);
  }
  assert.equal(lines.length, 3, "同一稳定键首次 + 每第10条共 3 行（限流生效）");
  for (const line of lines) {
    assert.ok(line.startsWith("[sdk:error] "));
    assert.ok(!line.includes("\n"));
    assert.ok(line.length <= 300, `单行长度受限 <=300，实际 ${line.length}`);
    assertNoPlainEmail(line, "SDK logger");
    assert.ok(!line.includes("alice\\.paseo") && !line.includes("C:\\Users\\alice"), "主目录路径不裸打");
    assert.ok(!line.includes("sk-abcdefghijklmnopqrstuvwxyz012345"), "凭据不裸打");
    assert.ok(!line.includes("at "), "不输出 Error.stack 帧");
  }
  assert.ok(logger.stats().suppressed >= 20, "被限流的调用计入 stats");
  logger.reset();
  logger.error({ err: new Error("again") }, "Send failed for bob.smith+tag@sub.example.co.uk");
  assert.equal(lines.length, 4, "reset 后首条重新记录");
});

test("R207A 自建 lean client：wake-bootstrap 源码向 createLeanHostClient 注入共享脱敏 logger（静态 + 行为锁）", async () => {
  // 使用测试注入 createClient 驱动真实 createLocalGoalWake 的工厂路径：需要合法本机回环候选；
  // 采用临时 PASEO_HOME 写最小 paseo.pid/config 过于依赖宿主布局，因此静态锁定接线 + 共享 logger 行为已分别断言。
  const { readFileSync } = await import("node:fs");
  const source = readFileSync("server/goal/wake-bootstrap.ts", "utf8");
  assert.match(source, /createSanitizedSdkLogger\(/);
  assert.match(source, /logger:\s*logger\b|\blogger,\s*\n/);
  assert.doesNotMatch(source, /redactResidualEmails|RESIDUAL_EMAIL/, "215-B: local residual-email fallback must stay removed");
});
