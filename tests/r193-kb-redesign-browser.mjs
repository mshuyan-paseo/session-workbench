/**
 * R193 止损重设计 REAL Edge + REAL Node 插件服务栈 E2E（REQ-95/REQ-96）：
 *  - 生产 QaCuratedFocusScreen / QaFocusScreen 挂载于真实 Microsoft Edge 移动视口 390×844；
 *  - SDK Modal 由 tests/r193-sheet-ui.jsx 的忠实 Gorhom 底部抽屉替身渲染（底部锚定、
 *    keyboardBehavior=extend 随键盘抬高、聚焦登记滚入可视区、遮罩点击关闭）；
 *  - 方案A（仅原生 platform=ios/android，无开关）：底栏只作入口 → 点按开抽屉 → 键入 → 键盘抬高 →
 *    发送仍走唯一 submit_batch/follow_up 结构化通道 → 成功关抽屉并自动回主；浅/深色截图抽屉前后；
 *  - 信标（keyboardBeacon=1）：真实服务端处理器把结构化证据写日志；默认关闭零上报；
 *  - 桌面/移动 Web（platform=web）保持 v0.8.13 底栏直接键入行为零回归、无抽屉。
 *
 * Run: $env:CA_BROWSER_CHANNEL='msedge'; $env:R193_EVIDENCE_DIR='...'; node tests/r193-kb-redesign-browser.mjs
 */
import { build } from "esbuild";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { launchHeadlessChromium } from "./launch-chromium.mjs";
import { sanitizeError } from "../shared/sanitize.ts";
import { createQaHarness } from "./qa/helpers.ts";
import { QA_TOPICS_METADATA_KEY, deriveReview, qaControlRpc, qaImageReadRpc } from "../shared/qa-contract.ts";
import { CHOICES_METADATA_KEY, choicesRpc } from "../shared/choices.ts";
import { keyboardBeaconRpc } from "../shared/keyboard-beacon.ts";
import { createKeyboardBeaconHandler } from "../server/keyboard-beacon.ts";
import { SW_CLIENT_BUILD } from "../shared/build-info.ts";

const NOW = Date.now();
const TTL = 30 * 60 * 1000;

/* ------------------------------ production focus bundle ------------------------------ */
const clientBridge = `
import React, { useCallback, useSyncExternalStore } from "react";
const listeners = new Set();
let revision = 0;
let pollTimer = null;
const snapshots = new Map();
const serialized = new Map();
const tracked = new Set();
function emit() { revision += 1; for (const listener of Array.from(listeners)) { try { listener(); } catch {} } }
function applyState(id, state) {
  if (!id || !state) return;
  const text = JSON.stringify(state);
  if (serialized.get(id) === text) return;
  serialized.set(id, text);
  snapshots.set(id, state);
  emit();
}
async function fetchState(id) {
  try {
    const res = await fetch("/state?agentId=" + encodeURIComponent(id), { cache: "no-store" });
    if (!res.ok) return;
    applyState(id, await res.json());
  } catch {}
}
function ensurePolling() {
  if (pollTimer !== null) return;
  pollTimer = setInterval(() => { for (const id of Array.from(tracked)) void fetchState(id); }, 80);
}
function subscribe(listener) {
  listeners.add(listener);
  ensurePolling();
  for (const id of Array.from(tracked)) void fetchState(id);
  return () => { listeners.delete(listener); };
}
const FALLBACK = { id: "a1", workspaceId: "w1", title: "会话 a1", status: "idle", metadata: {}, archivedAt: null };
export function useAgent(id, selector) {
  useSyncExternalStore(subscribe, () => revision, () => revision);
  const key = typeof id === "string" ? id : (id && id.id) || "";
  if (key && !tracked.has(key)) { tracked.add(key); ensurePolling(); void fetchState(key); }
  const snapshot = snapshots.get(key) || { ...FALLBACK, id: key || "a1" };
  return selector(snapshot);
}
export function useRpc(contract) {
  const name = contract && contract.name;
  return useCallback(async (input) => {
    try {
      const res = await fetch("/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, input }) });
      const payload = await res.json();
      if (payload && payload.state) applyState(payload.state.id || "a1", payload.state);
      else if (input && typeof input.agentId === "string") await fetchState(input.agentId);
      return payload ? payload.result : { ok: false, error: "RPC bridge empty response" };
    } catch (error) {
      return { ok: false, code: "NETWORK", error: String(error && error.message || error) };
    }
  }, [name]);
}
export function useSettings(definition) {
  const params = new URLSearchParams(window.location.search);
  const values = {
    keyboardBeacon: params.get("keyboardBeacon") === "1",
  };
  return {
    status: "ready", values, revision: "r193-bridge", saving: false, saveError: null,
    save: async (next) => { window.__r193SettingsSaved = next; return true; },
    reset: async () => true,
    reload: async () => {},
  };
}
window.__focusHost = { calls: [], rpcLog: [], unmounted: false };
`;

const bundle = await build({
  entryPoints: ["tests/r193-kb-redesign-host.jsx"],
  bundle: true, write: false, format: "iife", sourcemap: "inline",
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{
    name: "r193-kb-redesign-host",
    setup(builder) {
      builder.onResolve({ filter: /^@getpaseo\/plugin\/client$/ }, () => ({ path: "plugin-client", namespace: "r193-host" }));
      builder.onResolve({ filter: /^@getpaseo\/plugin\/client\/ui$/ }, () => ({ path: "sheet-ui", namespace: "r193-host" }));
      builder.onResolve({ filter: /^(react-native|@getpaseo\/plugin)$/ }, () => ({ path: "host-ui", namespace: "r193-host" }));
      // sheet-ui 复用 choices-host：必须同样经 onLoad 以仓库根 resolveDir 加载（其内部 ./shared/... 导入按仓库根书写）。
      builder.onResolve({ filter: /choices-host\.jsx$/, namespace: "r193-host" }, () => ({ path: "host-ui", namespace: "r193-host" }));
      builder.onLoad({ filter: /.*/, namespace: "r193-host" }, async (args) => {
        if (args.path === "plugin-client") return { contents: clientBridge, loader: "js", resolveDir: process.cwd() };
        if (args.path === "sheet-ui") return { contents: await readFile("tests/r193-sheet-ui.jsx", "utf8"), loader: "jsx", resolveDir: process.cwd() };
        // choices-host 已导出 defineSettings/useSettings/Toggle（R193 补齐），直接复用。
        return { contents: await readFile("tests/choices-host.jsx", "utf8"), loader: "jsx", resolveDir: process.cwd() };
      });
    },
  }],
});
const clientJs = bundle.outputFiles[0].text.replaceAll("</script", "<\\/script");
// R193 返工#1 S-03：清除测试 <textarea> 默认亮白 focus outline（网页替身痕迹，非宿主 RN 样式），深色截图干净。
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden}*{box-sizing:border-box}textarea,textarea:focus{outline:none!important;box-shadow:none!important}</style></head><body><div id="root"></div><script src="/app.js"></script></body></html>`;

/* ------------------------------ real Node service stack ------------------------------ */
let harness = null;
const rpcLog = [];
const beaconLines = [];
const beaconHandler = createKeyboardBeaconHandler({ log: line => beaconLines.push(line), capacity: 500, windowMs: 60_000 });

function stateOf(agentId) {
  if (!harness) return null;
  const snap = harness.paseo.snapshotOf(agentId);
  if (!snap) return null;
  return { ...snap, workspaceId: "w1", title: "会话 " + agentId };
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html); return;
    }
    if (req.method === "GET" && url.pathname === "/app.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(clientJs); return;
    }
    if (req.method === "GET" && url.pathname === "/favicon.ico") {
      res.writeHead(204); res.end(); return;
    }
    if (req.method === "GET" && url.pathname === "/state") {
      const agentId = url.searchParams.get("agentId") || "a1";
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(stateOf(agentId))); return;
    }
    if (req.method === "GET" && url.pathname === "/beacon-log") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(beaconLines)); return;
    }
    if (req.method === "POST" && url.pathname === "/rpc") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const { name, input } = JSON.parse(raw || "{}");
      rpcLog.push({ name, input });
      if (!harness) throw new Error("harness not ready");
      let result;
      if (name === qaControlRpc.name) result = await harness.callControl(input);
      else if (name === qaImageReadRpc.name) result = await harness.callImage(input);
      else if (name === choicesRpc.name) result = await harness.choices.control(input, { paseo: harness.paseo.api });
      else if (name === keyboardBeaconRpc.name) result = await beaconHandler(input);
      else result = { ok: false, code: "UNAVAILABLE", error: "unsupported RPC in R193 host: " + String(name) };
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ result, state: stateOf(input?.agentId || "a1") })); return;
    }
    res.writeHead(404); res.end("not found");
  } catch (error) {
    try {
      res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ result: { ok: false, code: "INTERNAL", error: sanitizeError(String(error?.message ?? error)) }, state: null }));
    } catch { /* ignore */ }
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.R193_EVIDENCE_DIR?.trim() || join(tmpdir(), "session-workbench-r193-e2e-evidence");
await mkdir(evidenceDir, { recursive: true });

/* ------------------------------ seed helpers (real handlers) ------------------------------ */
function topic(seq, over = {}) {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title: over.title ?? `事项 ${seq}`, createdAt: NOW + seq, updatedAt: NOW + seq * 10,
    settledAt: null, revision: 1, unreadAssistant: false, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`],
    lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over,
  };
}
function card(id, over = {}) {
  return {
    cardId: id, inputKey: `r193-e2e-${id}`, title: over.title ?? `卡片 ${id}`, hint: "请确认", mode: "multi", allowNote: true,
    groups: [], items: [{ id: "a", label: "确认发布" }, { id: "b", label: "暂不发布" }],
    actions: [
      { id: "confirm", label: "确认", kind: "primary", submitsSelections: true },
      { id: "revise_only", label: "暂不定稿，按备注修改", kind: "secondary", submitsSelections: false },
    ],
    createdAt: NOW, expiresAt: NOW + TTL, submission: null, resolved: null, ...over,
  };
}
function seed(h, topics, cards) {
  const T = NOW + 1000;
  const doc = {
    version: 1, agentId: "a1", revision: 1, nextSeq: Math.max(0, ...topics.map(t => t.seq)), readUpToSeq: 0,
    archivedAt: null, updatedAt: T,
    review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: Object.fromEntries(topics.map(t => [t.topicId, t])),
  };
  doc.review = deriveReview(doc, T, 1);
  const choices = {
    version: 1, agentId: "a1", nextSeq: cards.length + 1, archivedAt: null, updatedAt: T,
    cards: Object.fromEntries(cards.map(c => [c.cardId, c])),
  };
  const meta = h.paseo.ensure("a1").metadata;
  meta[QA_TOPICS_METADATA_KEY] = doc;
  if (cards.length > 0) meta[CHOICES_METADATA_KEY] = choices;
  else delete meta[CHOICES_METADATA_KEY];
}
function seedLegacyOnly(h) {
  const legacy = card("c-9", { mode: "single", allowNote: false, items: [{ id: "fast", label: "快速发布", defaultChecked: true }, { id: "safe", label: "稳妥发布" }], actions: [{ id: "ok", label: "确认", kind: "primary", submitsSelections: true }] });
  const T = NOW + 1000;
  const meta = h.paseo.ensure("a1").metadata;
  delete meta[QA_TOPICS_METADATA_KEY];
  meta[CHOICES_METADATA_KEY] = { version: 1, agentId: "a1", nextSeq: 11, archivedAt: null, updatedAt: T, cards: { "c-9": legacy } };
}

/* ------------------------------ browser helpers ------------------------------ */
const browser = await launchHeadlessChromium();
console.log(`# R193 real Edge+Node evidence: channel=${process.env.CA_BROWSER_CHANNEL?.trim() || "(default)"} version=${browser.version()} node=${process.version}`);
let count = 0;
const failures = [];
const results = [];
async function check(name, fn) {
  if (process.env.R193_ONLY && !name.includes(process.env.R193_ONLY)) return;
  try {
    await fn();
    count += 1;
    results.push({ name, status: "PASS" });
    console.log(`PASS ${count}: ${name}`);
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const message = sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error));
    failures.push({ name, message: raw.slice(0, 4000) });
    results.push({ name, status: "FAIL" });
    console.error(`FAIL: ${name}\n  ${process.env.R193_RAW_ERROR ? raw.slice(0, 7000) : message}`);
  }
}

async function withScenario(seedFn, fn, options = {}) {
  harness = await createQaHarness({ queueSendTimeoutMs: 5000, queueRetryDelaysMs: [10, 20], ...(options.harnessOptions ?? {}) });
  rpcLog.length = 0;
  beaconLines.length = 0;
  seedFn(harness);
  const context = await browser.newContext({ viewport: options.viewport ?? { width: 390, height: 844 }, ...(options.context ?? {}) });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", err => errors.push(`pageerror: ${err.message}`));
  page.on("console", msg => { if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`); });
  try {
    await page.goto(baseUrl + "/" + (options.query ?? "?mode=light&compact=1"), { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="qa-focus-e2e-host"]');
    await page.waitForSelector('[data-testid="qa-followup-send"]', { state: "attached" });
    await fn(page, harness, errors);
    if (options.expectNoPageErrors !== false) assert.deepEqual(errors, [], "page errors");
  } catch (error) {
    let body = "";
    try { body = (await page.evaluate(() => document.body.innerText)).slice(0, 1200); } catch { /* ignore */ }
    const extra = errors.length > 0 ? `\nPAGE ERRORS:\n${errors.join("\n")}` : "";
    throw new Error(`${error instanceof Error ? error.message : String(error)}${extra}\nBODY:\n${body}`);
  } finally {
    await context.close();
    await harness.dispose();
    harness = null;
  }
}

const MOBILE_VIEW = { width: 390, height: 844 };
const MOBILE_CONTEXT = { isMobile: true, hasTouch: true };
const waitFor = async (predicate, timeoutMs, label) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error(`timeout waiting: ${label}`);
};
const hostCalls = h => h.paseo.calls.send;
const sheetBox = page => page.evaluate(() => {
  const sheet = document.querySelector('[data-testid="plugin-modal"][data-sheet="bottom"]');
  const input = document.querySelector('[data-testid="qa-followup-sheet-input"]');
  const vv = window.visualViewport;
  const rect = el => { if (!el) return null; const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
  return {
    innerHeight: window.innerHeight,
    vvHeight: vv ? vv.height : null,
    sheet: rect(sheet),
    input: rect(input),
    keyboardHeight: sheet ? Number(sheet.getAttribute("data-keyboard-height")) : null,
    focusRegistrations: window.__r193Sheet?.focusRegistrations ?? 0,
  };
});
// R193 方案A仅原生：抽屉键盘抬高由原生 RN Keyboard 事件驱动（忠实 Gorhom extend 替身）。
const setNativeKeyboard = async (page, height) => {
  await page.evaluate(h => window.fixture.setNativeKeyboardHeight(h), height);
  await page.waitForFunction(expected => {
    const sheet = document.querySelector('[data-testid="plugin-modal"][data-sheet="bottom"]');
    if (!sheet) return false;
    const bottom = sheet.getBoundingClientRect().bottom;
    return Math.abs(bottom - (window.innerHeight - expected)) <= 1;
  }, height, { timeout: 6000 });
};

/* ------------------------------ checks ------------------------------ */

await check("R193-EDGE-SHEET-LIGHT 方案A浅色：底栏只作入口，点按开 Gorhom 契约抽屉，键盘 extend 抬高，发送走唯一 submit_batch 并自动回主（抽屉前后截图）", async () => {
  await withScenario(
    h => seed(h, [topic(1, { unreadAssistant: true, title: "纯问答继续追问" })], []),
    async (page, h) => {
      const entryTag = await page.evaluate(() => document.querySelector('[data-testid="qa-followup-input"]')?.tagName);
      assert.notEqual(entryTag, "TEXTAREA", "方案A开启时底栏输入区不再是可直接键入的 textarea，而是入口");
      assert.equal(await page.locator('[data-testid="qa-focus-toolbar"] textarea').count(), 0, "底栏无内联输入框");
      await page.screenshot({ path: join(evidenceDir, "r193-sheet-light-before.png"), fullPage: false });
      await page.locator('[data-testid="qa-followup-input"]').click();
      await page.waitForSelector('[data-testid="plugin-modal"][data-sheet="bottom"]');
      assert.equal(await page.locator('[data-testid="qa-followup-sheet-input"]').count(), 1, "抽屉内 SDK TextInput");
      // v0.8.16：抽屉右下角为「完成」（仅确认不发送），底栏右下角仍为「发送」。
      assert.equal((await page.locator('[data-testid="qa-followup-sheet-done"]').textContent())?.trim(), "完成", "抽屉按钮文案完成");
      assert.equal((await page.locator('[data-testid="qa-followup-send"]').textContent())?.trim(), "发送", "底栏按钮文案发送");
      // S-03 + v0.8.15 反馈3：选图入口可见、在抽屉边界内、且与输入框同行位于其左侧（不单独占上方一行）；0 图无多余图片条。
      const pickerBox = await page.evaluate(() => {
        const p = document.querySelector('[data-testid="qa-image-picker-frame"]');
        const s = document.querySelector('[data-testid="plugin-modal"][data-sheet="bottom"]');
        const inp = document.querySelector('[data-testid="qa-followup-sheet-input"]');
        if (!p || !s || !inp) return null;
        const pr = p.getBoundingClientRect(); const sr = s.getBoundingClientRect(); const ir = inp.getBoundingClientRect();
        return {
          w: pr.width, h: pr.height,
          inside: pr.top >= sr.top - 1 && pr.bottom <= sr.bottom + 1 && pr.left >= sr.left - 1 && pr.right <= sr.right + 1,
          leftOfInput: pr.right <= ir.left + 2,
          sameRow: pr.top < ir.bottom && pr.bottom > ir.top,
          extraBar: !!s.querySelector('[data-testid="qa-image-attach-bar"]') || !!s.querySelector('[data-testid="qa-image-thumb-scroll"]'),
        };
      });
      assert.ok(pickerBox && pickerBox.w >= 40 && pickerBox.h >= 40 && pickerBox.inside, `抽屉内 40x40 选图入口可见: ${JSON.stringify(pickerBox)}`);
      assert.ok(pickerBox.leftOfInput && pickerBox.sameRow, `v0.8.15：加图按钮须与输入框同行且在其左侧: ${JSON.stringify(pickerBox)}`);
      assert.equal(pickerBox.extraBar, false, "v0.8.15：0 图时抽屉内不得有多余图片条占位");
      await page.screenshot({ path: join(evidenceDir, "r193-sheet-light-after.png"), fullPage: false });
      await page.locator('[data-testid="qa-followup-sheet-input"]').fill("抽屉里的追问正文");
      await page.locator('[data-testid="qa-followup-sheet-input"]').focus();
      await waitFor(async () => (await sheetBox(page)).focusRegistrations >= 1, 4000, "聚焦登记给抽屉");
      await setNativeKeyboard(page, 300);
      const m = await sheetBox(page);
      assert.equal(m.vvHeight, 844, "原生通道 visualViewport 不动");
      assert.equal(m.keyboardHeight, 300, "抽屉替身按 RN Keyboard 真实高度 extend");
      assert.ok(m.sheet && m.sheet.bottom <= 545, `抽屉底边必须抬到键盘上沿之上: ${JSON.stringify(m.sheet)}`);
      assert.ok(m.input && m.input.bottom <= m.sheet.bottom + 1 && m.input.top >= m.sheet.top - 1, "聚焦输入位于抽屉可视区内");
      await page.locator('[data-testid="qa-followup-sheet-done"]').click();
      await waitFor(async () => (await page.locator('[data-testid="plugin-modal"]').count()) === 0, 4000, "完成关抽屉");
      assert.equal(hostCalls(h).length, 0, "完成绝不发送");
      await page.locator('[data-testid="qa-followup-send"]').click();
      await waitFor(() => hostCalls(h).length === 1, 6000, "唯一 submit_batch 送达宿主");
      assert.ok(hostCalls(h)[0].text.includes("抽屉里的追问正文"), "正文经原结构化通道送达");
      await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]');
      assert.equal(await page.locator('[data-testid="plugin-modal"]').count(), 0, "成功发送后抽屉关闭");
    },
    { viewport: MOBILE_VIEW, context: MOBILE_CONTEXT, query: "?mode=light&compact=1&platform=ios&nativeKeyboard=1" },
  );
});

await check("R193-EDGE-SHEET-DARK 方案A深色：同一抽屉契约与发送链路（抽屉前后截图）", async () => {
  await withScenario(
    h => seed(h, [topic(1, { unreadAssistant: true, title: "深色纯问答" })], []),
    async (page, h) => {
      await page.screenshot({ path: join(evidenceDir, "r193-sheet-dark-before.png"), fullPage: false });
      await page.locator('[data-testid="qa-followup-input"]').click();
      await page.waitForSelector('[data-testid="plugin-modal"][data-sheet="bottom"]');
      await page.locator('[data-testid="qa-followup-sheet-input"]').fill("深色抽屉追问");
      // S-03：深色下测试 textarea 不得有默认亮白 focus outline（替身痕迹已清）。
      const outline = await page.evaluate(() => {
        const t = document.querySelector('[data-testid="qa-followup-sheet-input"]');
        t?.focus();
        const cs = getComputedStyle(t);
        return { outlineWidth: cs.outlineWidth, outlineStyle: cs.outlineStyle, boxShadow: cs.boxShadow };
      });
      assert.equal(outline.outlineStyle, "none", `深色 textarea 无默认 focus outline: ${JSON.stringify(outline)}`);
      await setNativeKeyboard(page, 300);
      await page.screenshot({ path: join(evidenceDir, "r193-sheet-dark-after.png"), fullPage: false });
      const m = await sheetBox(page);
      assert.ok(m.sheet && m.sheet.bottom <= 545, "深色下抽屉同样抬到键盘上沿");
      const bg = await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="plugin-modal"]')).backgroundColor);
      assert.equal(bg, "rgb(24, 27, 26)", "深色抽屉使用宿主深色 surface0");
      await page.locator('[data-testid="qa-followup-sheet-done"]').click();
      await waitFor(async () => (await page.locator('[data-testid="plugin-modal"]').count()) === 0, 4000, "深色完成关抽屉");
      assert.equal(hostCalls(h).length, 0, "深色完成绝不发送");
      await page.locator('[data-testid="qa-followup-send"]').click();
      await waitFor(() => hostCalls(h).length === 1, 6000, "深色发送送达");
      await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]');
    },
    { viewport: MOBILE_VIEW, context: MOBILE_CONTEXT, query: "?mode=dark&compact=1&platform=ios&nativeKeyboard=1" },
  );
});

await check("R193-EDGE-SHEET-NATIVE 方案A原生通道：Platform.OS=ios 时 RN Keyboard 事件抬高抽屉，visualViewport 不动，发送链路不变", async () => {
  await withScenario(
    h => seed(h, [topic(1, { unreadAssistant: true, title: "原生通道追问" })], []),
    async (page, h) => {
      await page.locator('[data-testid="qa-followup-input"]').click();
      await page.waitForSelector('[data-testid="plugin-modal"][data-sheet="bottom"]');
      await page.locator('[data-testid="qa-followup-sheet-input"]').fill("原生事件抽屉追问");
      await page.evaluate(() => window.fixture.setNativeKeyboardHeight(300));
      await page.waitForFunction(() => {
        const sheet = document.querySelector('[data-testid="plugin-modal"][data-sheet="bottom"]');
        return sheet && sheet.getBoundingClientRect().bottom <= 545;
      }, null, { timeout: 6000 });
      const m = await sheetBox(page);
      assert.equal(m.vvHeight, 844, "原生通道绝不触碰 visualViewport");
      assert.equal(m.keyboardHeight, 300, "抽屉替身按 RN Keyboard 真实高度 extend");
      await page.locator('[data-testid="qa-followup-sheet-done"]').click();
      await waitFor(async () => (await page.locator('[data-testid="plugin-modal"]').count()) === 0, 4000, "原生完成关抽屉");
      assert.equal(hostCalls(h).length, 0, "原生完成绝不发送");
      await page.locator('[data-testid="qa-followup-send"]').click();
      await waitFor(() => hostCalls(h).length === 1, 6000, "原生通道发送送达");
      await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]');
    },
    { viewport: MOBILE_VIEW, context: MOBILE_CONTEXT, query: "?mode=light&compact=1&platform=ios&nativeKeyboard=1" },
  );
});

await check("R193-EDGE-CARD-NOTE 方案A卡片回答：入口开抽屉编辑同一草稿，结构化提交 cardId/actionId/selectedIds/note 语义不变", async () => {
  const textCard = card("c-1", { mode: "text", items: [], allowNote: false, actions: [{ id: "send", label: "发送回答", kind: "primary", submitsSelections: false }] });
  await withScenario(
    h => seed(h, [topic(1, { title: "文字问答卡", awaiting: { cardIds: ["c-1"], expiresAt: NOW + TTL } })], [textCard]),
    async (page, h) => {
      await page.locator('[aria-label="回答内容"]').click();
      await page.waitForSelector('[data-testid="choice-text-sheet-input"]');
      await page.locator('[data-testid="choice-text-sheet-input"]').fill("结构化回答正文");
      await page.locator('[data-testid="choice-sheet-done"]').click();
      await page.waitForSelector('[data-testid="choice-text-sheet-input"]', { state: "detached" });
      await page.locator('[data-testid="qa-followup-send"]').click();
      await waitFor(() => rpcLog.some(r => r.name === qaControlRpc.name && r.input?.action === "submit_batch"), 6000, "submit_batch 发出");
      const batch = rpcLog.find(r => r.name === qaControlRpc.name && r.input?.action === "submit_batch").input;
      assert.equal(batch.cards.length, 1);
      assert.deepEqual(batch.cards[0], { cardId: "c-1", actionId: "send", selectedIds: [], note: "结构化回答正文" });
      await waitFor(() => hostCalls(h).length === 1, 6000, "卡片回答送达宿主");
    },
    { viewport: MOBILE_VIEW, context: MOBILE_CONTEXT, query: "?mode=light&compact=1&platform=ios&nativeKeyboard=1" },
  );
});

await check("R193-EDGE-WEB-UNCHANGED 桌面/移动 Web 保持 v0.8.13 内联输入与发送零回归，无抽屉（方案A仅原生）", async () => {
  await withScenario(
    h => seed(h, [topic(1, { unreadAssistant: true, title: "默认行为回归" })], []),
    async (page, h) => {
      const tag = await page.evaluate(() => document.querySelector('[data-testid="qa-followup-input"]')?.tagName);
      assert.equal(tag, "TEXTAREA", "Web 底栏仍是可直接键入的输入框（方案A仅原生）");
      await page.locator('[data-testid="qa-followup-input"]').fill("底栏直接输入");
      await page.locator('[data-testid="qa-followup-send"]').click();
      await waitFor(() => hostCalls(h).length === 1, 6000, "默认发送送达");
      assert.ok(hostCalls(h)[0].text.includes("底栏直接输入"));
      assert.equal(await page.locator('[data-testid="plugin-modal"]').count(), 0, "Web 无抽屉");
    },
    { viewport: MOBILE_VIEW, context: MOBILE_CONTEXT, query: "?mode=light&compact=1&platform=web" },
  );
});

await check("R193-EDGE-DRAFT-PERSIST 原生抽屉关闭再打开草稿不丢（追问）", async () => {
  await withScenario(
    h => seed(h, [topic(1, { unreadAssistant: true, title: "草稿保存" })], []),
    async (page) => {
      await page.locator('[data-testid="qa-followup-input"]').click();
      await page.waitForSelector('[data-testid="qa-followup-sheet-input"]');
      await page.locator('[data-testid="qa-followup-sheet-input"]').fill("暂存草稿追问");
      await page.locator('[data-testid="plugin-modal-backdrop"]').click();
      await page.waitForSelector('[data-testid="qa-followup-sheet-input"]', { state: "detached" });
      const preview = await page.evaluate(() => document.querySelector('[data-testid="qa-followup-input"]')?.textContent ?? "");
      assert.ok(preview.includes("暂存草稿追问"), "入口预览显示暂存草稿");
      await page.locator('[data-testid="qa-followup-input"]').click();
      await page.waitForSelector('[data-testid="qa-followup-sheet-input"]');
      const value = await page.locator('[data-testid="qa-followup-sheet-input"]').inputValue();
      assert.equal(value, "暂存草稿追问", "抽屉关闭再打开草稿不丢");
    },
    { viewport: MOBILE_VIEW, context: MOBILE_CONTEXT, query: "?mode=light&compact=1&platform=ios&nativeKeyboard=1" },
  );
});

await check("R193-EDGE-IME-BACKSPACE 逐键输入后逐字退格删到空：DOM 节点不变、保持聚焦、无 blur（curated+legacy，MF-02）", async () => {
  for (const legacy of [false, true]) {
    await withScenario(
      h => (legacy ? seedLegacyOnly(h) : seed(h, [topic(1, { unreadAssistant: true, title: "退格聚焦" })], [])),
      async (page) => {
        await page.locator('[data-testid="qa-followup-input"]').click();
        await page.waitForSelector('[data-testid="qa-followup-sheet-input"]');
        await page.evaluate(() => {
          const el = document.querySelector('[data-testid="qa-followup-sheet-input"]');
          window.__probeEl = el; window.__blurs = 0;
          el.addEventListener("blur", () => { window.__blurs += 1; });
          el.focus();
        });
        await page.keyboard.type("zhong", { delay: 20 });
        for (let i = 0; i < 5; i += 1) {
          await page.keyboard.press("Backspace");
          await new Promise(resolve => setTimeout(resolve, 40));
        }
        const probe = await page.evaluate(() => {
          const el = document.querySelector('[data-testid="qa-followup-sheet-input"]');
          return { sameNode: el === window.__probeEl, focused: document.activeElement === window.__probeEl, blurs: window.__blurs, value: el?.value };
        });
        assert.equal(probe.sameNode, true, `${legacy ? "legacy" : "curated"} 删到空 DOM 节点不变: ${JSON.stringify(probe)}`);
        assert.equal(probe.focused, true, `${legacy ? "legacy" : "curated"} 删到空保持聚焦: ${JSON.stringify(probe)}`);
        assert.equal(probe.blurs, 0, `${legacy ? "legacy" : "curated"} 删到空无 blur: ${JSON.stringify(probe)}`);
        assert.equal(probe.value, "", "删到空值为空");
      },
      { viewport: MOBILE_VIEW, context: MOBILE_CONTEXT, query: `?mode=light&compact=1&platform=ios&nativeKeyboard=1${legacy ? "&screen=legacy" : ""}`, expectNoPageErrors: false },
    );
  }
});

await check("R193-EDGE-AUTOFOCUS 抽屉弹出即聚焦无需二次点击（curated 追问 + 卡片备注；打字/删空不丢焦；v0.8.17）", async () => {
  await withScenario(
    h => seed(h, [topic(1, { unreadAssistant: true, title: "自动聚焦", awaiting: { cardIds: ["c-1"], expiresAt: NOW + TTL } })], [card("c-1", { allowNote: true })]),
    async (page) => {
      await page.locator('[data-testid="qa-followup-input"]').click();
      await page.waitForSelector('[data-testid="qa-followup-sheet-input"]');
      await waitFor(async () => page.evaluate(() => document.activeElement?.getAttribute("data-testid") === "qa-followup-sheet-input"), 4000, "追问抽屉弹出即聚焦（无需二次点击）");
      await page.keyboard.type("zhong", { delay: 15 });
      await page.keyboard.press("Backspace");
      await page.keyboard.press("Backspace");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "qa-followup-sheet-input", "打字/删空期间保持聚焦");
      await page.locator('[data-testid="qa-followup-sheet-done"]').click();
      await page.waitForSelector('[data-testid="qa-followup-sheet-input"]', { state: "detached" });
      await page.locator('[aria-label="补充说明"]').click();
      await page.waitForSelector('[data-testid="choice-note-sheet-input"]');
      await waitFor(async () => page.evaluate(() => document.activeElement?.getAttribute("data-testid") === "choice-note-sheet-input"), 4000, "备注抽屉弹出即聚焦（无需二次点击）");
    },
    { viewport: MOBILE_VIEW, context: MOBILE_CONTEXT, query: "?mode=light&compact=1&platform=ios&nativeKeyboard=1" },
  );
});

await check("R193-EDGE-AF-GUARD3 打开已聚焦后 120ms 窗口内用户主动 blur，兜底绝不重抢（curated+备注；MF-01）", async () => {
  for (const note of [false, true]) {
    await withScenario(
      h => seed(h, [topic(1, { unreadAssistant: true, title: "守卫3", awaiting: { cardIds: ["c-1"], expiresAt: NOW + TTL } })], [card("c-1", { allowNote: true })]),
      async (page) => {
        const entrySel = note ? '[aria-label="补充说明"]' : '[data-testid="qa-followup-input"]';
        const inputSel = note ? '[data-testid="choice-note-sheet-input"]' : '[data-testid="qa-followup-sheet-input"]';
        await page.locator(entrySel).click();
        await page.waitForSelector(inputSel);
        await waitFor(async () => page.evaluate(s => document.activeElement === document.querySelector(s), inputSel), 4000, "打开即聚焦");
        await page.evaluate(s => document.querySelector(s)?.blur(), inputSel);
        await new Promise(resolve => setTimeout(resolve, 220));
        assert.equal(await page.evaluate(s => document.activeElement === document.querySelector(s), inputSel), false, `${note ? "备注" : "追问"}用户 blur 后 120ms 兜底绝不重抢焦点`);
      },
      { viewport: MOBILE_VIEW, context: MOBILE_CONTEXT, query: "?mode=light&compact=1&platform=ios&nativeKeyboard=1" },
    );
  }
});

await check("R193-EDGE-SHEET-IMAGE 原生抽屉选图→缩略图→×移除→再选→带图提交 submit_batch.images（S-03）", async () => {
  await withScenario(
    h => seed(h, [topic(1, { unreadAssistant: true, title: "抽屉带图提交" })], []),
    async (page, h) => {
      await page.locator('[data-testid="qa-followup-input"]').click();
      await page.waitForSelector('[data-testid="plugin-modal"][data-sheet="bottom"]');
      const SHEET = '[data-testid="plugin-modal"]';
      const THUMB = `${SHEET} [data-testid^="qa-image-thumb-"]:not([data-testid="qa-image-thumb-scroll"])`;
      await page.locator(`${SHEET} [data-testid="qa-image-picker-frame"]`).click();
      await page.waitForSelector(THUMB);
      assert.equal(await page.locator(THUMB).count(), 1, "选图后抽屉内 1 缩略图");
      assert.equal(await page.locator(`${SHEET} [data-testid^="qa-image-preview-"]`).count(), 1, "真实 <img> 缩略图");
      await page.locator(`${SHEET} [data-testid^="qa-image-remove-"]`).click();
      await waitFor(async () => (await page.locator(THUMB).count()) === 0, 4000, "× 移除后缩略图归零");
      await page.locator(`${SHEET} [data-testid="qa-image-picker-frame"]`).click();
      await page.waitForSelector(THUMB);
      await page.locator('[data-testid="qa-followup-sheet-input"]').fill("带图追问");
      await page.locator('[data-testid="qa-followup-sheet-done"]').click();
      await waitFor(async () => (await page.locator('[data-testid="plugin-modal"]').count()) === 0, 4000, "带图完成关抽屉");
      assert.equal(hostCalls(h).length, 0, "带图完成绝不发送");
      assert.equal(await page.locator('[data-testid="qa-image-thumb-scroll"]').count(), 1, "完成后底栏保留已选缩略图条");
      await page.locator('[data-testid="qa-followup-send"]').click();
      await waitFor(() => rpcLog.some(r => r.name === qaControlRpc.name && r.input?.action === "submit_batch" && Array.isArray(r.input?.images) && r.input.images.length === 1), 6000, "带图 submit_batch");
      const batch = rpcLog.find(r => r.name === qaControlRpc.name && r.input?.action === "submit_batch").input;
      assert.equal(batch.images[0].mimeType, "image/png");
      assert.equal(typeof batch.images[0].data, "string");
      assert.ok(batch.images[0].data.length > 0, "base64 非空");
      await waitFor(() => hostCalls(h).length === 1, 6000, "宿主收到带图消息");
      assert.equal(hostCalls(h)[0].images.length, 1, "宿主 images 长度 1");
    },
    { viewport: MOBILE_VIEW, context: MOBILE_CONTEXT, query: "?mode=light&compact=1&platform=ios&nativeKeyboard=1" },
  );
});

await check("R193-EDGE-BEACON-ON 信标开启：open/键盘事件结构化证据经真实服务端处理器写日志（构建标识+平台+高度）", async () => {
  await withScenario(
    h => seed(h, [topic(1, { unreadAssistant: true, title: "信标验证" })], []),
    async (page) => {
      await waitFor(async () => {
        const lines = await (await fetch(baseUrl + "/beacon-log")).json();
        return lines.some(l => l.includes("[kb-beacon]") && l.includes('"kind":"open"'));
      }, 6000, "open 信标");
      await page.evaluate(() => window.fixture.setNativeKeyboardHeight(300));
      await waitFor(async () => {
        const lines = await (await fetch(baseUrl + "/beacon-log")).json();
        return lines.some(l => l.includes('"kind":"keyboard"') && l.includes("keyboardWillShow") && l.includes('"height":300'));
      }, 6000, "键盘事件信标");
      const lines = await (await fetch(baseUrl + "/beacon-log")).json();
      assert.ok(lines.every(l => l.includes(SW_CLIENT_BUILD)), "每条信标带客户端构建标识");
      assert.ok(lines.some(l => l.includes('"platform":"ios"')), "平台原值上报");
      assert.ok(lines.every(l => !l.includes("信标验证")), "信标绝不携带用户正文/标题");
    },
    { viewport: MOBILE_VIEW, context: MOBILE_CONTEXT, query: "?mode=light&compact=1&platform=ios&nativeKeyboard=1&keyboardBeacon=1" },
  );
});

await check("R193-EDGE-BEACON-OFF 信标默认关闭：键盘事件到达也零上报", async () => {
  await withScenario(
    h => seed(h, [topic(1, { unreadAssistant: true, title: "信标关闭" })], []),
    async (page) => {
      await page.evaluate(() => window.fixture.setNativeKeyboardHeight(300));
      await new Promise(resolve => setTimeout(resolve, 400));
      const lines = await (await fetch(baseUrl + "/beacon-log")).json();
      assert.deepEqual(lines, [], "默认关闭零信标");
    },
    { viewport: MOBILE_VIEW, context: MOBILE_CONTEXT, query: "?mode=light&compact=1&platform=ios&nativeKeyboard=1" },
  );
});

await check("R193-EDGE-LEGACY-SHEET 方案A legacy 卡片专注页：底栏成入口、抽屉编辑同一草稿；v0.8.13 语义保留（legacy-choice 路由追问本就不发 RPC，卡片提交仍走 choices 结构化通道）", async () => {
  await withScenario(
    h => seedLegacyOnly(h),
    async (page) => {
      const tag = await page.evaluate(() => document.querySelector('[data-testid="qa-followup-input"]')?.tagName);
      assert.notEqual(tag, "TEXTAREA", "legacy 底栏同样成为入口");
      await page.locator('[data-testid="qa-followup-input"]').click();
      await page.waitForSelector('[data-testid="qa-followup-sheet-input"]');
      await page.locator('[data-testid="qa-followup-sheet-input"]').fill("legacy 抽屉追问");
      await page.locator('[data-testid="qa-followup-sheet-done"]').click();
      await page.waitForSelector('[data-testid="qa-followup-sheet-input"]', { state: "detached" });
      await new Promise(resolve => setTimeout(resolve, 300));
      // v0.8.13 语义保留：legacy-choice 路由 topic=null，followUp 直接返回，底栏发送从不发 follow_up。
      assert.equal(rpcLog.some(r => r.name === qaControlRpc.name && r.input?.action === "follow_up"), false, "legacy-choice 路由追问语义不变");
      // 卡片结构化提交不受方案A影响。
      await page.locator('[data-testid="qa-focus-primary"]').click();
      await waitFor(() => rpcLog.some(r => r.name === choicesRpc.name && r.input?.action === "submit"), 6000, "choices 结构化提交发出");
      const submit = rpcLog.find(r => r.name === choicesRpc.name && r.input?.action === "submit").input;
      assert.deepEqual(submit.selectedIds, ["fast"]);
      assert.equal(submit.cardId, "c-9");
    },
    { viewport: MOBILE_VIEW, context: MOBILE_CONTEXT, query: "?mode=light&compact=1&platform=ios&nativeKeyboard=1&screen=legacy", expectNoPageErrors: false },
  );
});

/* ------------------------------ teardown ------------------------------ */
const summary = {
  generatedAt: new Date().toISOString(),
  channel: process.env.CA_BROWSER_CHANNEL?.trim() || "(default)",
  browserVersion: browser.version(),
  node: process.version,
  pass: count,
  fail: failures.length,
  results,
  failures,
};
const { writeFile } = await import("node:fs/promises");
await writeFile(join(evidenceDir, "r193-e2e-summary.json"), JSON.stringify(summary, null, 2));
console.log(`# R193 summary: pass=${count} fail=${failures.length} evidence=${evidenceDir}`);
await browser.close();
server.close();
if (failures.length > 0) process.exit(1);
