/**
 * 派单 215-B（EMAIL-01 / Z2-211-01/02/06）：session-workbench 只经 213-M 共享脱敏母版
 * 处理邮箱与长串，不再保留 207-A 的本地残余邮箱正则兜底。
 *  - 普通邮箱整封遮蔽；229-1 U1 固定闭集下 ASCII 句点/连字符/星号与紧贴右侧中文随跨度吞并；
 *  - 229-1 U2 起资源/倍率名 `icon@2x.webp` 改遮，仅精确 P2 包坐标 `left-pad@1.3.0-rc` 保留；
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

test("215-B SW (229-1 U1): shared master masks sentence-final/Markdown/ASCII-suffix spans with closed delimiters", () => {
  const cases: Array<[string, string]> = [
    ["alice@example.com.", "[邮箱已隐藏]"],
    ["**alice@example.com.**", "[邮箱已隐藏]"],
    ["SMTP rejected alice@example.com.", "SMTP rejected [邮箱已隐藏]"],
    ["mail alice@example.com-", "mail [邮箱已隐藏]"],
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
  assert.equal(sanitizeText("alice@example.com."), "[邮箱已隐藏]", "ASCII period is swallowed with the span");
  assert.equal(sanitizeText("**alice@example.com.**"), "[邮箱已隐藏]", "ASCII stars are not delimiters");
  assert.equal(sanitizeText("SMTP rejected alice@example.com."), "SMTP rejected [邮箱已隐藏]");
  assert.equal(formatDisplayError(new Error("SMTP rejected alice@example.com.")), "操作失败：SMTP rejected [邮箱已隐藏]");
});

test("215-B SW (229-1 U2): @2x asset names are masked; exact P2 package left-pad@1.3.0-rc stays readable", () => {
  for (const [input, expected] of [
    ["Cannot decode icon@2x.webp", "Cannot decode [邮箱已隐藏]"],
    ["Cannot resolve package left-pad@1.3.0-rc from registry", "Cannot resolve package left-pad@1.3.0-rc from registry"],
    ["see icon@2x.webp and left-pad@1.3.0-rc", "see [邮箱已隐藏] and left-pad@1.3.0-rc"],
  ]) {
    assert.equal(sanitizeText(input), expected, `sanitizeText exact output for ${input}`);
    assert.equal(sanitizeError(new Error(input)), expected, `sanitizeError exact output for ${input}`);
    const shown = formatDisplayError(new Error(input));
    assert.equal(shown, `操作失败：${expected}`, `formatDisplayError exact localized output for ${input}`);
    if (expected.includes("[邮箱已隐藏]")) {
      assert.ok(!expected.includes("icon") && !shown.includes("icon@2x"), `U2 masks asset multiplier ${input}`);
    } else {
      assert.ok(!shown.includes("[邮箱已隐藏]") && !shown.includes("[REDACTED]"), `exact P2 coordinate remains readable ${input}`);
    }
  }
});

test("215-B SW: 0–220 char prefix scan keeps the 200-char cap and never leaks alice@example.com. fragments", () => {
  for (let length = 0; length <= 220; length += 1) {
    const message = `${prefixOf(length)}SMTP rejected alice@example.com.`;
    const out = sanitizeText(message);
    assert.ok(out.length <= SANITIZE_MAX_LENGTH, `prefix=${length}: length ${out.length} exceeds ${SANITIZE_MAX_LENGTH}`);
    assertNoEmailFragment(out, `sanitizeText prefix=${length}`);
    // 229-1: the shared maxLength never cuts a rendered placeholder in half; when the boundary
    // lands inside it the output backs off to a safe token boundary and is shorter than 200 but
    // still ends with the counted truncation marker. Only genuinely untruncated output must
    // contain the complete reason + placeholder.
    if (!out.endsWith("…")) {
      assert.ok(out.includes("SMTP rejected [邮箱已隐藏]"), `prefix=${length}: fully visible address/placeholder expected: ${out}`);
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
    ["SMTP rejected alice@example.com-please", "SMTP rejected [邮箱已隐藏]", "操作失败：SMTP rejected [邮箱已隐藏]"],
    ["alice@example.中国", "[邮箱已隐藏]", "操作失败：[邮箱已隐藏]"],
    ["alice&bob@example.com", "[邮箱已隐藏]", "操作失败：[邮箱已隐藏]"],
    ['"alice ops"@example.com', "[邮箱已隐藏]", "操作失败：[邮箱已隐藏]"],
    ["联系 alice@例子.公司失败", "联系 [邮箱已隐藏]", "联系 [邮箱已隐藏]"],
  ];
  for (const [input, expected, display] of cases) {
    assert.equal(redactPrivateText(input, { redactEmails: true }), expected, `shared master exact output for ${input}`);
    assert.equal(sanitizeText(input), expected, `sanitizeText exact output for ${input}`);
    assert.equal(sanitizeError(new Error(input)), expected, `sanitizeError exact output for ${input}`);
    assert.equal(formatDisplayError(new Error(input)), display, `formatDisplayError exact output for ${input}`);
    assert.equal(sanitizeText(expected), expected, `sanitizeText idempotent for ${input}`);
    assert.equal(formatDisplayError(new Error(display)), display, `formatDisplayError idempotent for ${input}`);
  }
  // 229-1 U1 category C4: leading Chinese reason stays; glued CJK suffix is swallowed.
  const cjkTail = sanitizeText("联系 alice@例子.公司失败");
  assert.equal(cjkTail, "联系 [邮箱已隐藏]", "glued CJK suffix belongs to the masked span");
  assert.ok(cjkTail.startsWith("联系 "), "leading Chinese reason remains readable");
  assert.ok(!cjkTail.includes("失败"), "old glued tail cannot survive");
});

test("218-B SW (229-1 U2): asset multipliers are masked; exact P2 left-pad@1.3.0-rc stays readable through production funnels", () => {
  for (const [input, expected] of [
    ["icon@2x.webp", "[邮箱已隐藏]"],
    ["Cannot decode icon@2x.webp", "Cannot decode [邮箱已隐藏]"],
    ["left-pad@1.3.0-rc", "left-pad@1.3.0-rc"],
    ["Cannot resolve package left-pad@1.3.0-rc from registry", "Cannot resolve package left-pad@1.3.0-rc from registry"],
  ]) {
    assert.equal(redactPrivateText(input, { redactEmails: true }), expected, `shared master exact output for ${input}`);
    assert.equal(sanitizeText(input), expected, `sanitizeText exact output for ${input}`);
    assert.equal(sanitizeError(new Error(input)), expected, `sanitizeError exact output for ${input}`);
    const shown = formatDisplayError(new Error(input));
    assert.equal(shown, `操作失败：${expected}`, `formatDisplayError exact output for ${input}`);
    if (expected.includes("[邮箱已隐藏]")) {
      assert.ok(!expected.includes(input) && !shown.includes("icon@2x"), `U2 masks asset multiplier ${input}`);
    } else {
      assert.ok(!shown.includes("[邮箱已隐藏]"), `exact P2 coordinate stays unmasked ${input}`);
    }
  }
});

// 派单 220-B 阶段二（220-M 定稿母版）：引号内含 @ 的本地部、RFC 域字面量、新增已委派中文 TLD
// 后的正文尾词保留、真实 .mov TLD 与 @2x 资源乘数的区分；经定稿共享母版与 SW 三个生产出口精确断言。
const EMAIL_CASES_220M = [
  ['"alice@example.com"@example.org', '[邮箱已隐藏]', '操作失败：[邮箱已隐藏]'],
  ['user@[192.168.1.1]', '[邮箱已隐藏]', '操作失败：[邮箱已隐藏]'],
  ['alice@example.网站优化', '[邮箱已隐藏]', '操作失败：[邮箱已隐藏]'],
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
  // 229-1 U1 category C4: old CJK TLD tail exception is gone; glued 优化 is swallowed.
  assert.equal(sanitizeText("alice@example.网站优化"), "[邮箱已隐藏]");
  assert.ok(!sanitizeText("alice@example.网站优化").includes("优化"));
});

test("220-M SW (229-1 U2): clip@2x.mov resource multiplier is masked and idempotent through SW production funnels", () => {
  const asset = "clip@2x.mov";
  const masked = "[邮箱已隐藏]";
  const display = "操作失败：[邮箱已隐藏]";
  assert.equal(redactPrivateText(asset, { redactEmails: true }), masked, "229-1 U2 masks clip@2x.mov through shared master");
  assert.equal(sanitizeText(asset), masked, "229-1 U2 sanitizeText masks clip@2x.mov");
  assert.equal(sanitizeError(new Error(asset)), masked, "229-1 U2 sanitizeError masks clip@2x.mov");
  assert.equal(formatDisplayError(new Error(asset)), display, "229-1 U2 formatDisplayError masks clip@2x.mov with Chinese prefix");
  assert.equal(redactPrivateText(masked, { redactEmails: true }), masked, "shared master idempotent on masked clip");
  assert.equal(sanitizeText(masked), masked, "sanitizeText idempotent on masked clip");
  assert.equal(sanitizeError(new Error(masked)), masked, "sanitizeError idempotent on masked clip");
  assert.equal(formatDisplayError(new Error(display)), display, "formatDisplayError idempotent on masked clip display");
  assert.equal(sanitizeText(display), display, "sanitizeText idempotent on already localized masked clip display");
  assert.ok(!display.includes("clip") && !display.includes("@2x") && !display.includes("mov"), "clip asset fragments removed");
});

// 派单 224-M（共享母版邮箱脱敏默认遮蔽 + 三类整域名例外）：混写变音符 IDN、版本前缀真实 TLD、
// 预发布词表外的真实 TLD、com1 类数字尾标签一律整封遮蔽；完整版本、资源扩展名、数字密度资源名
// 与非邮箱令牌保持原样。经共享母版与 SW 三个生产出口精确断言并幂等。
const EMAIL_CASES_224M: Array<[string, string, string]> = [
  ["alice@example.vermögensberater", "[邮箱已隐藏]", "操作失败：[邮箱已隐藏]"],
  ["alice@example.vermögensberatung.", "[邮箱已隐藏]", "操作失败：[邮箱已隐藏]"],
  ["alice@v1.2.3-rc.example.com", "[邮箱已隐藏]", "操作失败：[邮箱已隐藏]"],
  ["SMTP rejected alice@v2.0.0-beta.example.com.", "SMTP rejected [邮箱已隐藏]", "操作失败：SMTP rejected [邮箱已隐藏]"],
  ["pkg@1.2.3-rc.dev", "[邮箱已隐藏]", "操作失败：[邮箱已隐藏]"],
  ["pkg@1.2.3-rc.next", "[邮箱已隐藏]", "操作失败：[邮箱已隐藏]"],
  ["alice@v1.2.3-rc.example.zip", "[邮箱已隐藏]", "操作失败：[邮箱已隐藏]"],
  ["alice@example.com1", "[邮箱已隐藏]", "操作失败：[邮箱已隐藏]"],
  ["SMTP rejected alice@example.com1.", "SMTP rejected [邮箱已隐藏]", "操作失败：SMTP rejected [邮箱已隐藏]"],
  ["contact alice@example.co1m now", "contact [邮箱已隐藏] now", "操作失败：contact [邮箱已隐藏] now"],
  ["contact alice@example.com2024年", "contact [邮箱已隐藏]", "操作失败：contact [邮箱已隐藏]"],
  ["alice@example.com1-please", "[邮箱已隐藏]", "操作失败：[邮箱已隐藏]"],
];

test("224-M SW: mixed IDN, version-prefixed real TLD and digit-suffix labels are masked whole and idempotently through production funnels", () => {
  for (const [input, expected, display] of EMAIL_CASES_224M) {
    assert.equal(redactPrivateText(input, { redactEmails: true }), expected, `224-M shared master exact output for ${input}`);
    assert.equal(sanitizeText(input), expected, `224-M sanitizeText exact output for ${input}`);
    assert.equal(sanitizeError(new Error(input)), expected, `224-M sanitizeError exact output for ${input}`);
    assert.equal(formatDisplayError(new Error(input)), display, `224-M formatDisplayError exact output for ${input}`);
    assert.ok(!expected.includes(input), `224-M no raw address survives for ${input}: ${expected}`);
    assert.equal(redactPrivateText(expected, { redactEmails: true }), expected, `224-M shared master idempotent for ${input}`);
    assert.equal(sanitizeText(expected), expected, `224-M sanitizeText idempotent for ${input}`);
    assert.equal(sanitizeError(new Error(expected)), expected, `224-M sanitizeError idempotent for ${input}`);
    assert.equal(formatDisplayError(new Error(display)), display, `224-M formatDisplayError idempotent for ${input}`);
    assert.equal(sanitizeText(display), display, `224-M sanitizeText keeps display output idempotent for ${input}`);
  }
});

test("224-M SW (229-1 U2): asset/non-P2 forms are masked; exact P2 versions/coordinates stay readable through production funnels", () => {
  for (const input of [
    "report@example.docx",
    "photo@1.5x.png",
    "clip@2x.mov",
    "data@2x.map",
    "icon@example.woff2",
    "actions/checkout@v4.1.1",
    "alice@example.c",
    "alice@example.com1.2",
  ]) {
    const masked = "[邮箱已隐藏]";
    assert.equal(redactPrivateText(input, { redactEmails: true }), masked, `229-1 U2 shared master masks ${input}`);
    assert.equal(sanitizeText(input), masked, `229-1 U2 sanitizeText masks ${input}`);
    assert.equal(sanitizeError(new Error(input)), masked, `229-1 U2 sanitizeError masks ${input}`);
    const shown = formatDisplayError(new Error(input));
    assert.equal(shown, "操作失败：[邮箱已隐藏]", `229-1 U2 formatDisplayError masks ${input}`);
    assert.ok(!shown.includes(input) && !shown.includes(input.split("@")[0]), `229-1 U2 no local prefix leak for ${input}`);
    assert.equal(redactPrivateText(masked, { redactEmails: true }), masked, `229-1 U2 master idempotent on masked ${input}`);
    assert.equal(sanitizeText(masked), masked, `229-1 U2 sanitizeText idempotent on masked ${input}`);
    assert.equal(formatDisplayError(new Error(shown)), shown, `229-1 U2 formatDisplayError idempotent on masked ${input}`);
  }
  for (const input of [
    "pkg@2.0.0-beta.1",
    "pkg@1.3.0-rc",
    "pkg@1.2.3",
    "left-pad@1.3.0-rc",
  ]) {
    assert.equal(redactPrivateText(input, { redactEmails: true }), input, `224-M shared master keeps ${input}`);
    assert.equal(sanitizeText(input), input, `224-M sanitizeText keeps ${input}`);
    assert.equal(sanitizeError(new Error(input)), input, `224-M sanitizeError keeps ${input}`);
    const shown = formatDisplayError(new Error(input));
    assert.ok(shown.includes(input), `224-M formatDisplayError keeps ${input}: ${shown}`);
    assert.ok(!shown.includes("[邮箱已隐藏]"), `224-M formatDisplayError does not mask ${input}: ${shown}`);
    assert.equal(redactPrivateText(input, { redactEmails: true }), input, `224-M shared master idempotent on ${input}`);
    assert.equal(sanitizeText(input), input, `224-M sanitizeText idempotent on ${input}`);
    assert.equal(formatDisplayError(new Error(shown)), shown, `224-M formatDisplayError idempotent on ${input}`);
  }
});
