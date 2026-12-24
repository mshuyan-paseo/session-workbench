/**
 * 派单 215-B（EMAIL-01 / Z2-211-01/02/06）：session-workbench 只经 213-M 共享脱敏母版
 * 处理邮箱与长串，不再保留 207-A 的本地残余邮箱正则兜底。
 *  - 句末句点/Markdown 包裹的普通邮箱整封遮蔽，句末标点保留；
 *  - 普通资源名 `icon@2x.webp` 与预发布版本 `left-pad@1.3.0-rc` 不被误遮；
 *  - 0–220 字前缀的 200 字截断边界上不残留完整地址或任何局部片段。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { SANITIZE_MAX_LENGTH, formatDisplayError, sanitizeError, sanitizeText } from "../../shared/sanitize.ts";
import { redactPrivateText } from "../../shared/private-text-redaction.ts";

const EMAIL_TOKENS = ["alice", "example.com", "example", "@example", "alice@"];

function assertNoEmailFragment(text: string, label: string): void {
  for (const token of EMAIL_TOKENS) {
    assert.ok(!text.toLowerCase().includes(token), `${label}: leaked "${token}" -> ${text}`);
  }
}

function prefixOf(length: number): string {
  return "delivery detail ".repeat(60).slice(0, length);
}

test("215-B SW: shared master masks sentence-final and Markdown-wrapped addresses while preserving punctuation", () => {
  const cases: Array<[string, string]> = [
    ["alice@example.com.", "[邮箱已隐藏]."],
    ["**alice@example.com.**", "**[邮箱已隐藏].**"],
    ["SMTP rejected alice@example.com.", "SMTP rejected [邮箱已隐藏]."],
    ["mail alice@example.com-", "mail [邮箱已隐藏]-"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(redactPrivateText(input, { redactEmails: true }), expected, `shared master exact output for ${input}`);
  }
});

test("215-B SW: sanitizeText/sanitizeError/formatDisplayError mask alice@example.com. forms through the sole shared master", () => {
  const cases = [
    "alice@example.com.",
    "**alice@example.com.**",
    "SMTP rejected alice@example.com.",
  ];
  for (const input of cases) {
    const text = sanitizeText(input);
    const err = sanitizeError(new Error(input));
    assert.equal(text, err, `sanitizeText and sanitizeError agree for ${input}`);
    assertNoEmailFragment(text, `sanitizeText(${input})`);
    assert.ok(text.includes("[邮箱已隐藏]"), `sanitizeText keeps placeholder: ${text}`);
    assert.equal(sanitizeText(text), text, `sanitizeText idempotent for ${input}`);
    const shown = formatDisplayError(new Error(input));
    assertNoEmailFragment(shown, `formatDisplayError(${input})`);
    assert.ok(shown.includes("[邮箱已隐藏]"), `formatDisplayError keeps placeholder: ${shown}`);
    assert.equal(formatDisplayError(new Error(shown)), shown, `formatDisplayError idempotent for ${input}`);
  }
  assert.equal(sanitizeText("alice@example.com."), "[邮箱已隐藏].", "trailing dot stays outside the mask");
  assert.equal(sanitizeText("**alice@example.com.**"), "**[邮箱已隐藏].**", "Markdown wrappers survive around the mask");
  assert.equal(sanitizeText("SMTP rejected alice@example.com."), "SMTP rejected [邮箱已隐藏].");
  assert.equal(formatDisplayError(new Error("SMTP rejected alice@example.com.")), "操作失败：SMTP rejected [邮箱已隐藏].");
});

test("215-B SW: non-email @2x asset names and prerelease package versions are not mis-masked", () => {
  for (const input of [
    "Cannot decode icon@2x.webp",
    "Cannot resolve package left-pad@1.3.0-rc from registry",
    "see icon@2x.webp and left-pad@1.3.0-rc",
  ]) {
    assert.equal(sanitizeText(input), input, `sanitizeText keeps ${input}`);
    assert.equal(sanitizeError(new Error(input)), input, `sanitizeError keeps ${input}`);
    const shown = formatDisplayError(new Error(input));
    assert.ok(shown.includes(input), `formatDisplayError keeps ${input}: ${shown}`);
    assert.ok(!shown.includes("[邮箱已隐藏]") && !shown.includes("[REDACTED]"), `formatDisplayError does not mis-mask ${input}: ${shown}`);
  }
});

test("215-B SW: 0–220 char prefix scan keeps the 200-char cap and never leaks alice@example.com. fragments", () => {
  for (let length = 0; length <= 220; length += 1) {
    const message = `${prefixOf(length)}SMTP rejected alice@example.com.`;
    const out = sanitizeText(message);
    assert.ok(out.length <= SANITIZE_MAX_LENGTH, `prefix=${length}: length ${out.length} exceeds ${SANITIZE_MAX_LENGTH}`);
    assertNoEmailFragment(out, `sanitizeText prefix=${length}`);
    if (out.length < SANITIZE_MAX_LENGTH) {
      assert.ok(out.includes("SMTP rejected [邮箱已隐藏]."), `prefix=${length}: fully visible address/placeholder expected: ${out}`);
    }
    const shown = formatDisplayError(new Error(message));
    assert.ok(shown.length <= SANITIZE_MAX_LENGTH, `prefix=${length}: display length ${shown.length} exceeds ${SANITIZE_MAX_LENGTH}`);
    assertNoEmailFragment(shown, `formatDisplayError prefix=${length}`);
  }
});

// 派单 218-B：217-M 母版根治连字符后缀 / IDN / atext 特殊字符 / 带引号 local-part
// 与 CJK TLD 尾词吞并；六仓同步后这里锁定 SW 三个生产出口的精确边界。
test("218-B SW: 217-M master masks hyphen-suffix, IDN, ampersand and quoted-local emails with exact boundaries", () => {
  const cases: Array<[string, string, string]> = [
    ["SMTP rejected alice@example.com-please", "SMTP rejected [邮箱已隐藏]-please", "操作失败：SMTP rejected [邮箱已隐藏]-please"],
    ["alice@example.中国", "[邮箱已隐藏]", "操作失败：[邮箱已隐藏]"],
    ["alice&bob@example.com", "[邮箱已隐藏]", "操作失败：[邮箱已隐藏]"],
    ['"alice ops"@example.com', "[邮箱已隐藏]", "操作失败：[邮箱已隐藏]"],
    ["联系 alice@例子.公司失败", "联系 [邮箱已隐藏]失败", "联系 [邮箱已隐藏]失败"],
  ];
  for (const [input, expected, display] of cases) {
    assert.equal(redactPrivateText(input, { redactEmails: true }), expected, `shared master exact output for ${input}`);
    assert.equal(sanitizeText(input), expected, `sanitizeText exact output for ${input}`);
    assert.equal(sanitizeError(new Error(input)), expected, `sanitizeError exact output for ${input}`);
    assert.equal(formatDisplayError(new Error(input)), display, `formatDisplayError exact output for ${input}`);
    assert.equal(sanitizeText(expected), expected, `sanitizeText idempotent for ${input}`);
    assert.equal(formatDisplayError(new Error(display)), display, `formatDisplayError idempotent for ${input}`);
  }
  const cjkTail = sanitizeText("联系 alice@例子.公司失败");
  assert.equal(cjkTail, "联系 [邮箱已隐藏]失败", "CJK TLD boundary keeps the trailing prose word 失败");
  assert.ok(cjkTail.endsWith("失败"), "the failure reason after the address is never swallowed");
});

test("218-B SW: icon@2x.webp and left-pad@1.3.0-rc stay readable through the production funnels", () => {
  for (const input of [
    "icon@2x.webp",
    "Cannot decode icon@2x.webp",
    "left-pad@1.3.0-rc",
    "Cannot resolve package left-pad@1.3.0-rc from registry",
  ]) {
    assert.equal(redactPrivateText(input, { redactEmails: true }), input, `shared master keeps ${input}`);
    assert.equal(sanitizeText(input), input, `sanitizeText keeps ${input}`);
    assert.equal(sanitizeError(new Error(input)), input, `sanitizeError keeps ${input}`);
    const shown = formatDisplayError(new Error(input));
    assert.ok(shown.includes(input), `formatDisplayError keeps ${input}: ${shown}`);
    assert.ok(!shown.includes("[邮箱已隐藏]"), `formatDisplayError does not mask ${input}: ${shown}`);
  }
});

// 派单 220-B 阶段二（220-M 定稿母版）：引号内含 @ 的本地部、RFC 域字面量、新增已委派中文 TLD
// 后的正文尾词保留、真实 .mov TLD 与 @2x 资源乘数的区分；经定稿共享母版与 SW 三个生产出口精确断言。
const EMAIL_CASES_220M = [
  ['"alice@example.com"@example.org', '[邮箱已隐藏]', '操作失败：[邮箱已隐藏]'],
  ['user@[192.168.1.1]', '[邮箱已隐藏]', '操作失败：[邮箱已隐藏]'],
  ['alice@example.网站优化', '[邮箱已隐藏]优化', '操作失败：[邮箱已隐藏]优化'],
  ['alice@example.mov', '[邮箱已隐藏]', '操作失败：[邮箱已隐藏]'],
];

test("220-M SW: quoted-at, domain-literal, new CJK TLD suffix and real .mov TLD are masked exactly and idempotently through production funnels", () => {
  for (const [input, expected, display] of EMAIL_CASES_220M) {
    assert.equal(redactPrivateText(input, { redactEmails: true }), expected, `220-M shared master exact output for ${input}`);
    assert.equal(sanitizeText(input), expected, `220-M sanitizeText exact output for ${input}`);
    assert.equal(sanitizeError(new Error(input)), expected, `220-M sanitizeError exact output for ${input}`);
    assert.equal(formatDisplayError(new Error(input)), display, `220-M formatDisplayError exact output for ${input}`);
    assert.equal(redactPrivateText(expected, { redactEmails: true }), expected, `220-M shared master idempotent for ${input}`);
    assert.equal(sanitizeText(expected), expected, `220-M sanitizeText idempotent for ${input}`);
    assert.equal(sanitizeError(new Error(expected)), expected, `220-M sanitizeError idempotent for ${input}`);
    assert.equal(formatDisplayError(new Error(display)), display, `220-M formatDisplayError idempotent for ${input}`);
    assert.equal(sanitizeText(display), display, `220-M sanitizeText keeps display output idempotent for ${input}`);
  }
  assert.equal(sanitizeText("alice@example.网站优化"), "[邮箱已隐藏]优化", "new delegated CJK TLD .网站 keeps the trailing prose word 优化");
  assert.ok(sanitizeText("alice@example.网站优化").endsWith("优化"), "the reason word after .网站 is never swallowed");
});

test("220-M SW: clip@2x.mov resource name stays verbatim and idempotent through SW production funnels", () => {
  const asset = "clip@2x.mov";
  const display = "操作失败：clip@2x.mov";
  assert.equal(redactPrivateText(asset, { redactEmails: true }), asset, "220-M shared master keeps clip@2x.mov");
  assert.equal(sanitizeText(asset), asset, "220-M sanitizeText keeps clip@2x.mov verbatim");
  assert.equal(sanitizeError(new Error(asset)), asset, "220-M sanitizeError keeps clip@2x.mov verbatim");
  assert.equal(formatDisplayError(new Error(asset)), display, "220-M formatDisplayError keeps clip@2x.mov verbatim apart from its Chinese prefix");
  assert.equal(redactPrivateText(asset, { redactEmails: true }), asset, "220-M shared master idempotent on clip@2x.mov");
  assert.equal(sanitizeText(asset), asset, "220-M sanitizeText idempotent on clip@2x.mov");
  assert.equal(sanitizeError(new Error(asset)), asset, "220-M sanitizeError idempotent on clip@2x.mov");
  assert.equal(formatDisplayError(new Error(display)), display, "220-M formatDisplayError idempotent on clip@2x.mov");
  assert.equal(sanitizeText(display), display, "220-M sanitizeText keeps the already localized clip@2x.mov display idempotent");
  assert.ok(!formatDisplayError(new Error(asset)).includes("[邮箱已隐藏]"), "220-M does not mis-mask clip@2x.mov as an email");
});
