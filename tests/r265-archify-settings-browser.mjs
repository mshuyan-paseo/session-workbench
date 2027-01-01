import { build } from "esbuild";
import { createServer } from "node:http";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { launchHeadlessChromium } from "./launch-chromium.mjs";
import { sanitizeError } from "../shared/sanitize.ts";

/**
 * R265 真实无头 Edge 验收（真实生产 client/settings/diagnostics-settings.tsx +
 * 真实 shared/settings.ts zod schema；仅宿主 RN/UI/useSettings 以最小忠实替身在浏览器内承载）：
 *  - 官方 SettingsSelect 在真实 DOM 中默认 proactive、三项选项文案/值精确、Archify 节位于诊断上方、
 *    全局唯一 role=switch 仍是键盘诊断信标且默认关闭；
 *  - 真实点击切换信标、真实 selectOption 切换 Archify 模式：保存值始终同时携带两字段与 revision，
 *    切信标保留非默认 archifyProactiveMode:"off"；
 *  - 未 ready 时两个真实控件 disabled 且零保存；桌面/移动视口无横溢。
 */
const root = process.cwd();

const RN_MOCK = [
  'import React from "react";',
  'export function View({ children, style, ...rest }) { return React.createElement("div", { ...rest, style }, children); }',
  'export function Text({ children, style, ...rest }) { return React.createElement("span", { ...rest, style }, children); }',
].join("\n");

const CLIENT_MOCK = [
  'import { useCallback, useState } from "react";',
  'export function useSettings(def) {',
  '  const ready = window.__r265Ready !== false;',
  '  const [state, setState] = useState(() => ({ values: def.schema.parse(window.__r265Initial || {}), revision: "rev-r265-browser" }));',
  '  const save = useCallback(async (values, revision) => {',
  '    const snapshot = JSON.parse(JSON.stringify(values));',
  '    window.__r265Saved.push({ values: snapshot, revision });',
  '    setState({ values: snapshot, revision });',
  '    return true;',
  '  }, []);',
  '  if (!ready) return { status: "loading", revision: "", saving: false, saveError: null, save, reset: async () => true, reload: async () => {} };',
  '  return { status: "ready", values: state.values, revision: state.revision, saving: false, saveError: null, save, reset: async () => true, reload: async () => {} };',
  '}',
].join("\n");

const UI_MOCK = [
  'import React from "react";',
  'export function SettingsSection({ title, info, children, testID }) {',
  '  return React.createElement("section", { "data-testid": testID, "data-settings-section": "true" },',
  '    React.createElement("strong", null, title),',
  '    info ? React.createElement("div", { "data-settings-info": "true" }, info) : null,',
  '    children);',
  '}',
  'export function SettingsSwitch({ label, hint, value, onValueChange, disabled, testID }) {',
  '  return React.createElement("button", { type: "button", role: "switch", "aria-checked": value === true, "aria-label": label, "data-testid": testID, disabled: disabled === true, onClick: () => { if (!disabled) onValueChange?.(!value); } },',
  '    React.createElement("span", null, label), hint ? React.createElement("span", null, hint) : null);',
  '}',
  'export function SettingsSelect({ label, hint, value, options, onValueChange, disabled, testID }) {',
  '  return React.createElement("label", { "data-settings-select": "true" },',
  '    React.createElement("span", null, label),',
  '    hint ? React.createElement("span", null, hint) : null,',
  '    React.createElement("select", { "data-testid": testID, "aria-label": label, value, disabled: disabled === true, onChange: event => onValueChange?.(event.target.value) },',
  '      (options ?? []).map(option => React.createElement("option", { key: option.value, value: option.value }, option.label))));',
  '}',
].join("\n");

const ENTRY = [
  'import React from "react";',
  'import { createRoot } from "react-dom/client";',
  'import { DiagnosticsSettingsScreen } from "./client/settings/diagnostics-settings.tsx";',
  'const theme = { colors: { surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff", border: "rgba(26, 26, 30, 0.063)", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b" }, fontSize: { base: 14, sm: 12, lg: 16 } };',
  'const layout = { compact: false, platform: "web" };',
  'const host = { id: "host-r265-browser", label: "Host R265" };',
  'window.__r265Saved = [];',
  'let root = null;',
  'window.__r265Mount = (options = {}) => {',
  '  window.__r265Initial = options.initial || {};',
  '  window.__r265Ready = options.ready !== false;',
  '  if (root) root.unmount();',
  '  const container = document.getElementById("root");',
  '  container.innerHTML = "";',
  '  root = createRoot(container);',
  '  root.render(React.createElement(DiagnosticsSettingsScreen, { theme, layout, host }));',
  '};',
  'window.__r265Mount();',
].join("\n");

const bundle = await build({
  stdin: { contents: ENTRY, resolveDir: root, loader: "jsx", sourcefile: "r265-settings-entry.jsx" },
  bundle: true,
  write: false,
  format: "iife",
  sourcemap: "inline",
  absWorkingDir: root,
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{
    name: "r265-settings-host",
    setup(builder) {
      builder.onResolve({ filter: /^(@getpaseo\/plugin\/client\/ui|@getpaseo\/plugin\/client|react-native)$/ }, args => ({ path: args.path, namespace: "r265-host" }));
      builder.onLoad({ filter: /.*/, namespace: "r265-host" }, args => ({
        contents: args.path === "react-native" ? RN_MOCK : args.path === "@getpaseo/plugin/client" ? CLIENT_MOCK : UI_MOCK,
        loader: "js",
        resolveDir: root,
      }));
    },
  }],
});

const html = `<!doctype html><meta charset="utf-8"><title>R265 Archify settings</title><style>body{font:14px system-ui;background:#f5f5f6;color:#252529;margin:0}#root{max-width:780px;margin:24px auto}label[data-settings-select]{display:flex;flex-direction:column;gap:6px}select{font:inherit;padding:6px 8px;max-width:100%}button[role=switch]{display:flex;flex-direction:column;gap:4px;text-align:left;font:inherit;padding:8px;margin:4px 0}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll("</script", "<\\/script")}</script>`;
const server = createServer((_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(html);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const browser = await launchHeadlessChromium();
let page;
try {
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.stack ?? error.message));
  page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const evidenceDir = process.env.CA_EVIDENCE_DIR?.trim() || join(tmpdir(), "r265-archify-settings-browser-evidence");
  await mkdir(evidenceDir, { recursive: true });
  const archifySection = page.locator('[data-testid="sw-archify-section"]');
  const select = page.locator('[data-testid="sw-archify-mode-select"]');
  const switches = page.locator('[role="switch"]');
  const beacon = page.locator('[data-testid="sw-beacon-switch"]');
  let count = 0;
  const check = async (name, fn) => { await fn(); console.log(`PASS ${++count}: ${name}`); };

  await page.goto(url);
  await archifySection.waitFor({ state: "visible" });

  await check("R265-EDGE-SETTINGS-DEFAULT 真实 Edge：官方 SettingsSelect 真实 DOM 默认 proactive、三项选项文案/值精确、Archify 节位于诊断上方且全局唯一开关为默认关闭的诊断信标", async () => {
    const sections = await page.locator('[data-settings-section="true"]').evaluateAll(nodes => nodes.map(node => node.querySelector("strong")?.textContent ?? ""));
    assert.deepEqual(sections, ["Archify 主动配图", "诊断"]);
    const boxes = await page.evaluate(() => {
      const a = document.querySelector('[data-testid="sw-archify-section"]')?.getBoundingClientRect();
      const d = [...document.querySelectorAll('[data-settings-section="true"]')].find(node => node.querySelector("strong")?.textContent === "诊断")?.getBoundingClientRect();
      return { a: a ? { top: a.top, bottom: a.bottom } : null, d: d ? { top: d.top, bottom: d.bottom } : null };
    });
    assert.ok(boxes.a && boxes.d && boxes.a.top < boxes.d.top && boxes.a.bottom <= boxes.d.top + 1, "Archify 节必须在真实布局中位于诊断上方且不重叠");
    assert.equal(await select.evaluate(el => el.tagName), "SELECT", "使用真实可交互 select 控件");
    assert.equal(await select.inputValue(), "proactive");
    assert.equal(await select.isDisabled(), false);
    const options = await select.evaluate(el => [...el.options].map(opt => ({ label: opt.textContent, value: opt.value })));
    assert.deepEqual(options, [
      { label: "主动配图（推荐）", value: "proactive" },
      { label: "仅按需生成", value: "on-demand" },
      { label: "关闭注入", value: "off" },
    ]);
    assert.equal(await switches.count(), 1, "全局唯一 role=switch");
    assert.equal(await beacon.getAttribute("aria-checked"), "false", "键盘诊断信标默认关闭");
    assert.equal(await beacon.isDisabled(), false);
    assert.equal(await page.getByText("调用模式", { exact: true }).count(), 1);
    assert.equal(await page.getByText("键盘诊断信标", { exact: true }).count(), 1);
    await page.screenshot({ path: join(evidenceDir, "r265-settings-desktop.png") });
  });

  await check("R265-EDGE-SETTINGS-SAVE 真实 Edge：点击信标与切换下拉均保存完整两字段与 revision；切信标保留非默认 archifyProactiveMode=off", async () => {
    await page.evaluate(() => { window.__r265Saved = []; });
    await beacon.click();
    await page.waitForFunction(() => window.__r265Saved.length === 1);
    let saved = await page.evaluate(() => window.__r265Saved);
    assert.equal(saved[0].revision, "rev-r265-browser");
    assert.deepEqual(saved[0].values, { keyboardBeacon: true, archifyProactiveMode: "proactive" });
    assert.equal(await beacon.getAttribute("aria-checked"), "true");

    await select.selectOption("off");
    await page.waitForFunction(() => window.__r265Saved.length === 2);
    saved = await page.evaluate(() => window.__r265Saved);
    assert.equal(saved[1].revision, "rev-r265-browser");
    assert.deepEqual(saved[1].values, { keyboardBeacon: true, archifyProactiveMode: "off" });
    assert.equal(await select.inputValue(), "off");

    await beacon.click();
    await page.waitForFunction(() => window.__r265Saved.length === 3);
    saved = await page.evaluate(() => window.__r265Saved);
    assert.equal(saved[2].revision, "rev-r265-browser");
    assert.deepEqual(saved[2].values, { keyboardBeacon: false, archifyProactiveMode: "off" }, "切换 keyboardBeacon 必须保留非默认 archifyProactiveMode=off");
    assert.equal(await beacon.getAttribute("aria-checked"), "false");
    assert.equal(await select.inputValue(), "off");
  });

  await check("R265-EDGE-SETTINGS-MOBILE-NOT-READY 真实 Edge 390×844：未 ready 两控件真实 disabled 且零保存；布局可读零横溢", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => { window.__r265Saved = []; window.__r265Mount({ ready: false, initial: {} }); });
    await page.waitForFunction(() => document.querySelector('[data-testid="sw-archify-mode-select"]')?.disabled === true);
    assert.equal(await select.isDisabled(), true);
    assert.equal(await beacon.isDisabled(), true);
    assert.equal(await select.inputValue(), "proactive");
    assert.equal(await beacon.getAttribute("aria-checked"), "false");
    const overflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    assert.ok(overflow.sw <= overflow.iw + 1, `390 宽不得横向溢出：scrollWidth=${overflow.sw} innerWidth=${overflow.iw}`);
    assert.equal(await page.evaluate(() => window.__r265Saved.length), 0, "未 ready 时控件禁用不触发保存");
    await page.screenshot({ path: join(evidenceDir, "r265-settings-mobile-not-ready.png") });
  });

  assert.deepEqual(errors, [], `真实 Edge 页零 pageerror/console.error: ${sanitizeError(errors)}`);
  console.log(`R265_SETTINGS_EDGE_OK ${count} checks; evidence written to ${evidenceDir}`);
} finally {
  if (page) await page.close();
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
