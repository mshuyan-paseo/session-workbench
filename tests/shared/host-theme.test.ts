import { test, after } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore -- .mjs 测试资产无类型声明（真实浏览器 E2E 共用模块）
import { launchHeadlessChromium } from "../launch-chromium.mjs";
// @ts-ignore -- .mjs 测试资产无类型声明
import { scanReadability, hexToRgb, darkTheme } from "../host-theme.mjs";

/**
 * 派单 137-B SW-R46-07（audit-136-z2 可选优化，先红后绿·真实排版引擎）：
 * effectiveBg 旧实现首个半透明层直接 over(bg,白) 即返回（硬编码白底假定），半透明背景叠非白祖先
 * 会误算背景色、对比度可假通过/假违规。新实现沿祖先链完整迭代 alpha 合成直至不透明层或文档根主题底色。
 * 本套件在真实无头 Chromium 构造半透明叠深色底 DOM，旧代码稳定红（误报违规），新代码绿。
 */

const browser = await launchHeadlessChromium();
const page = await browser.newPage();
after(async () => { await browser.close(); });

const mutedRgb = hexToRgb(darkTheme.colors.foregroundMuted);
const scan = (html: string) => page.setContent(html).then(() =>
  page.evaluate(scanReadability, { mutedRgb, roots: ["[data-probe]"] }));

test("SW-R46-07: 浅文字+半透明深色层+深色不透明祖先 → 完整合成深色底，零误报", async () => {
  const r = await scan(`<div data-probe style="background:#181B1A">
    <div style="background:rgba(24,27,26,0.5)"><span style="color:#fafafa">浅文字叠半透明深色</span></div>
  </div>`);
  assert.ok(r.scanned > 0, "应扫描到文字节点");
  assert.deepEqual(r.violations, [], "半透明叠深色底应合成深色、对比度达标，旧白底假定误报违规");
});

test("SW-R46-07: 多层半透明迭代合成至不透明深色祖先，零误报", async () => {
  const r = await scan(`<div data-probe style="background:#181B1A">
    <div style="background:rgba(255,255,255,0.2)"><div style="background:rgba(24,27,26,0.5)"><span style="color:#fafafa">多层半透明</span></div></div>
  </div>`);
  assert.ok(r.scanned > 0);
  assert.deepEqual(r.violations, [], "多层半透明须逐层合成至不透明祖先，不得首层即按白底返回");
});

test("SW-R46-07: 真实不可读（浅文字+不透明浅底）仍被 flagged（不削弱扫描）", async () => {
  const r = await scan(`<div data-probe style="background:#ffffff">
    <span style="color:#ffffff">白上白</span>
  </div>`);
  assert.ok(r.scanned > 0);
  assert.equal(r.violations.length, 1, "真实低对比度必须仍被检出");
});

test("SW-R46-07: 无不透明祖先时回退文档根主题底色（深色根）", async () => {
  const r = await scan(`<style>html{background:#181B1A}</style><div data-probe>
    <div style="background:rgba(24,27,26,0.5)"><span style="color:#fafafa">根深色底</span></div>
  </div>`);
  assert.ok(r.scanned > 0);
  assert.deepEqual(r.violations, [], "半透明层应合成至文档根深色主题底色而非白底");
});
