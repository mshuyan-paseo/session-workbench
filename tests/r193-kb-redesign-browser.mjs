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
import { createQaHarness, assistantEntry, userEntry } from "./qa/helpers.ts";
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
// R210: optional RPC hold lets the real page render the card first (short placeholder), then
// asynchronously deliver long original rounds and push the card down without changing its own box.
let r210RpcHold = null;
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
      if (r210RpcHold && r210RpcHold.match(name, input)) {
        r210RpcHold.held += 1;
        await r210RpcHold.promise;
      }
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

/* ------------------------------ R210: real react-native-web onLayout + live input geometry ------------------------------ */
const R210_LONG = Array.from({ length: 46 }, (_, i) =>
  `第 ${i + 1} 段异步加载的长原文：这是问答助手此前给出的详细分析与依据，包含足够多的文字用于把下方的确认卡片推到真实滚动内容的很下方。`).join("\n\n");
const R210_WEB_QUERY = "?mode=light&compact=1&platform=web&realOnLayout=1";
async function r210Measure(page, label) {
  return page.evaluate(label => {
    const s = document.querySelector('[data-testid="qa-focus-scroll"]');
    const t = [...s.querySelectorAll("textarea,input")].find(x => x.getAttribute("aria-label") === label);
    if (!t) return { missing: true, labels: [...s.querySelectorAll("textarea,input")].map(x => x.getAttribute("aria-label")) };
    const sr = s.getBoundingClientRect(); const tr = t.getBoundingClientRect();
    const c = document.querySelector('[data-testid="qa-focus-choices-c-1"]'); const cr = c.getBoundingClientRect();
    const content = s.firstElementChild;
    return {
      scrollTop: s.scrollTop, clientHeight: s.clientHeight, scrollHeight: s.scrollHeight, rectTop: sr.top, rectBottom: sr.bottom,
      targetTop: tr.top, targetBottom: tr.bottom, targetHeight: tr.height, targetCenterX: tr.left + tr.width / 2, targetCenterY: tr.top + tr.height / 2, targetValue: t.value, activeLabel: document.activeElement?.getAttribute?.("aria-label") ?? document.activeElement?.tagName,
      cardTop: cr.top, cardBottom: cr.bottom, cardHeight: cr.height, cardCssHeight: getComputedStyle(c).height, contentPaddingBottom: getComputedStyle(content).paddingBottom,
      cardReports: (window.__swR210LayoutReports ?? []).filter(x => x.testID === "qa-focus-choices-c-1"),
    };
  }, label);
}
async function r210ScrollToBottom(page) {
  await page.locator('[data-testid="qa-focus-scroll"]').evaluate(el => { el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight); el.dispatchEvent(new Event("scroll")); });
  await page.waitForTimeout(120);
}
async function r210InputScenario(mode, label, query = R210_WEB_QUERY) {
  const holdPromise = (() => { let release; const p = new Promise(r => { release = r; }); return { p, release: () => release() }; })();
  const hold = { held: 0, promise: holdPromise.p, match: (name, input) => name === qaControlRpc.name && input?.action === "get_topic" };
  r210RpcHold = hold;
  try {
    await withScenario(
      h => {
        const c = card("c-1", { mode, allowNote: mode === "multi", hint: mode === "multi" ? "请核对发布说明并填写补充说明" : "请填写回答内容" });
        if (mode === "text") c.items = [{ id: "a", label: "按计划继续发布" }];
        seed(h, [topic(1, { title: "R210 异步长原文", unreadAssistant: true, turnIds: ["t-r210"], lastAssistantTurnId: "t-r210", awaiting: { cardIds: ["c-1"], expiresAt: NOW + TTL } })], [c]);
        h.paseo.setTimeline("a1", [userEntry("t-r210", 1, "请先详细说明发布依据"), assistantEntry("t-r210", 2, R210_LONG)]);
      },
      async (page) => {
        await page.waitForSelector('[data-testid="qa-focus-choices-c-1"]', { state: "attached" });
        for (let i = 0; i < 250 && hold.held === 0; i += 1) await page.waitForTimeout(20);
        assert.ok(hold.held > 0, "真实 get_topic RPC 已发出并被异步闸门暂存");
        await page.waitForTimeout(120);
        const initial = await r210Measure(page, label);
        holdPromise.release(); r210RpcHold = null;
        await page.waitForSelector('[data-testid="qa-round-t-r210"]');
        await page.waitForTimeout(250);
        const afterRounds = await r210Measure(page, label);
        assert.ok(afterRounds.scrollTop + afterRounds.cardTop > 1200, `长原文异步到达后卡片真实内容坐标被推到 y>1200: scrollTop=${afterRounds.scrollTop} viewportCardTop=${afterRounds.cardTop} absolute=${afterRounds.scrollTop + afterRounds.cardTop}`);
        assert.equal(afterRounds.cardReports.length, initial.cardReports.length, "真实RNW onLayout只观察自身尺寸：上方原文增长未让卡片重报onLayout");
        assert.deepEqual(afterRounds.cardReports.at(-1), initial.cardReports.at(-1), "onLayout缓存的卡片y仍为长文加载前的旧值");
        await r210ScrollToBottom(page);
        const before = await r210Measure(page, label);
        assert.ok(before.scrollTop > 500, `用户已向下真实滚动: ${before.scrollTop}`);
        assert.ok(before.targetTop >= before.rectTop && before.targetBottom <= before.rectBottom, `聚焦前输入框在真实滚动视口内可见: ${JSON.stringify(before)}`);
        // Real pointer at the visible input coordinates (locator.click may auto-scroll-into-view
        // before dispatching, which would contaminate the before/after scrollTop measurement).
        await page.mouse.click(before.targetCenterX, before.targetCenterY);
        await page.waitForTimeout(350);
        const afterClick = await r210Measure(page, label);
        console.log(`# R210 ${label} afterClick=${JSON.stringify(afterClick)}`);
        await page.keyboard.insertText(mode === "multi" ? "真实点击后键入补充说明" : "真实点击后键入回答内容");
        await page.waitForTimeout(350);
        const after = await r210Measure(page, label);
        const jump = after.scrollTop - before.scrollTop;
        console.log(`# R210 ${label} before=${JSON.stringify(before)} after=${JSON.stringify(after)} jump=${jump}`);
        assert.ok(Math.abs(jump) <= 1 && after.scrollTop >= before.scrollTop - 1,
          `R210 ${label}：点击并键入后零向上跳动，scrollTop before=${before.scrollTop} after=${after.scrollTop} delta=${jump}；${JSON.stringify({ before, after })}`);
        assert.ok(after.targetValue.includes(mode === "multi" ? "真实点击后键入补充说明" : "真实点击后键入回答内容"), "真实点击后可键入且值进入草稿");
        assert.equal(after.activeLabel, label, "聚焦的是被点击的输入框本身");
      },
      { query },
    );
  } finally { holdPromise.release(); r210RpcHold = null; }
}
await check("R210-EDGE-WEB-NOTE 真实Edge真实RNW onLayout：长原文异步加载卡片未重报onLayout，用户下滚后点击补充说明零向上跳动且可键入", async () => {
  await r210InputScenario("multi", "补充说明");
});
await check("R210-EDGE-WEB-WRAPPER-FALLBACK 真实Edge极端兼容：纯包装句柄连getScrollableNode都没有时仅靠cardEl祖先反查滚动DOM仍零向上跳动", async () => {
  await r210InputScenario("multi", "补充说明", R210_WEB_QUERY + "&bareScrollHandle=1");
});
await check("R210-EDGE-WEB-ANSWER 真实Edge真实RNW onLayout：同一异步长文场景点击回答内容输入框零向上跳动且可键入", async () => {
  await r210InputScenario("text", "回答内容");
});
await check("R210-EDGE-WEB-PAST-TITLE 真实Edge：用户已滚过卡片标题、补充说明完整在安全视口内时点击仍零向上滚动", async () => {
  const holdPromise = (() => { let release; const p = new Promise(r => { release = r; }); return { p, release: () => release() }; })();
  const hold = { held: 0, promise: holdPromise.p, match: (name, input) => name === qaControlRpc.name && input?.action === "get_topic" };
  r210RpcHold = hold;
  try {
    await withScenario(
      h => {
        const c = card("c-1", { mode: "multi", allowNote: true, hint: "请逐项核对发布检查清单并在底部补充说明" });
        c.items = Array.from({ length: 18 }, (_, i) => ({ id: `check-${i + 1}`, label: `发布前逐项人工核对第 ${i + 1} 项：版本、回滚脚本、烟测结果、窗口时间、值班人、备份与监控` }));
        seed(h, [topic(1, { title: "R210 滚过卡片标题", unreadAssistant: true, turnIds: ["t-r210"], lastAssistantTurnId: "t-r210", awaiting: { cardIds: ["c-1"], expiresAt: NOW + TTL } })], [c]);
        h.paseo.setTimeline("a1", [userEntry("t-r210", 1, "请先详细说明发布依据"), assistantEntry("t-r210", 2, R210_LONG)]);
      },
      async page => {
        await page.waitForSelector('[data-testid="qa-focus-choices-c-1"]', { state: "attached" });
        for (let i = 0; i < 250 && hold.held === 0; i += 1) await page.waitForTimeout(20);
        holdPromise.release(); r210RpcHold = null;
        await page.waitForSelector('[data-testid="qa-round-t-r210"]'); await page.waitForTimeout(250);
        await r210ScrollToBottom(page);
        const before = await r210Measure(page, "补充说明");
        console.log(`# R210 past-title before=${JSON.stringify(before)}`);
        assert.ok(before.cardTop < before.rectTop - 0.5, `卡片顶部确实已滚出视口上方: cardTop=${before.cardTop} scrollRectTop=${before.rectTop}`);
        assert.ok(before.targetTop >= before.rectTop && before.targetBottom <= before.rectBottom, "补充说明完整位于视口内");
        await page.mouse.click(before.targetCenterX, before.targetCenterY);
        await page.keyboard.insertText("滚过标题后仍原地输入");
        await page.waitForTimeout(350);
        const after = await r210Measure(page, "补充说明");
        const jump = after.scrollTop - before.scrollTop;
        console.log(`# R210 past-title scrollTop before=${before.scrollTop} after=${after.scrollTop} delta=${jump} cardTop=${before.cardTop} note=[${before.targetTop},${before.targetBottom}] viewport=[${before.rectTop},${before.rectBottom}]`);
        assert.ok(Math.abs(jump) <= 1, `R210 已滚过卡片标题：只保护底部聚焦输入框，不回拉卡片顶部；before=${before.scrollTop} after=${after.scrollTop} delta=${jump} cardTop=${before.cardTop} note=[${before.targetTop},${before.targetBottom}] viewport=[${before.rectTop},${before.rectBottom}]`);
        assert.ok(after.targetValue.includes("滚过标题后仍原地输入"), "补充说明真实输入成功");
      },
      { query: R210_WEB_QUERY, viewport: { width: 390, height: 600 } },
    );
  } finally { holdPromise.release(); r210RpcHold = null; }
});
await check("R210-EDGE-WEB-KEYBOARD 移动390×844 visualViewport键盘遮挡/多行增高仍向下最小避让、保留底部余量并真实键入", async () => {
  await withScenario(
    h => {
      seed(h, [topic(1, { title: "R210 移动键盘避让", unreadAssistant: true, turnIds: ["t-r210"], lastAssistantTurnId: "t-r210", awaiting: { cardIds: ["c-1"], expiresAt: NOW + TTL } })], [card("c-1", { allowNote: true })]);
      h.paseo.setTimeline("a1", [userEntry("t-r210", 1, "请说明"), assistantEntry("t-r210", 2, Array.from({ length: 14 }, (_, i) => `移动端原文段落 ${i + 1}：用于验证键盘弹起后聚焦输入仍被正确避让。`).join("\n\n"))]);
    },
    async page => {
      await page.waitForSelector('[data-testid="qa-round-t-r210"]'); await page.waitForTimeout(200);
      await r210ScrollToBottom(page);
      const note = page.locator('[data-testid="qa-focus-scroll"] [aria-label="补充说明"]');
      const start = await r210Measure(page, "补充说明");
      await page.mouse.click(start.targetCenterX, start.targetCenterY); await page.keyboard.insertText("首行");
      await page.waitForTimeout(200);
      const beforeKb = await r210Measure(page, "补充说明");
      await page.evaluate(() => window.fixture.setSimulatedKeyboardHeight(336));
      await page.waitForTimeout(500);
      const withKb = await r210Measure(page, "补充说明");
      console.log(`# R210 keyboard beforeKbTop=${beforeKb.scrollTop} withKbTop=${withKb.scrollTop} clientHeight ${beforeKb.clientHeight}->${withKb.clientHeight} target=[${withKb.targetTop},${withKb.targetBottom}] rect=[${withKb.rectTop},${withKb.rectBottom}] padding=${withKb.contentPaddingBottom}`);
      assert.ok(withKb.clientHeight <= beforeKb.clientHeight - 200, `键盘弹起后真实滚动容器视口收缩: before=${beforeKb.clientHeight} after=${withKb.clientHeight}`);
      assert.ok(withKb.scrollTop > beforeKb.scrollTop + 20, `输入框被键盘遮挡时向下避让: before=${beforeKb.scrollTop} after=${withKb.scrollTop}`);
      assert.ok(withKb.targetTop >= withKb.rectTop - 0.5 && withKb.targetBottom <= withKb.rectBottom + 0.5, `键盘弹起后聚焦输入框真实位于可视区内: target=[${withKb.targetTop},${withKb.targetBottom}] rect=[${withKb.rectTop},${withKb.rectBottom}]`);
      assert.equal(withKb.contentPaddingBottom, "364px", "R192 底部余量仍为 基础28 + 键盘336");
      await page.keyboard.insertText("第二行\n第三行\n第四行继续真实多行键入");
      await page.waitForTimeout(450);
      const grown = await r210Measure(page, "补充说明");
      console.log(`# R210 keyboard-grown top=${withKb.scrollTop}->${grown.scrollTop} targetHeight ${withKb.targetHeight}->${grown.targetHeight} target=[${grown.targetTop},${grown.targetBottom}] rect=[${grown.rectTop},${grown.rectBottom}] padding=${grown.contentPaddingBottom}`);
      assert.ok(grown.targetHeight > withKb.targetHeight + 5, `多行键入后输入框真实增高: ${withKb.targetHeight} -> ${grown.targetHeight}`);
      assert.ok(grown.scrollTop > withKb.scrollTop + 1 || grown.targetBottom <= withKb.targetBottom + 1, `多行增高后继续跟随: top ${withKb.scrollTop}->${grown.scrollTop}, bottom ${withKb.targetBottom}->${grown.targetBottom}`);
      assert.ok(grown.targetBottom <= grown.rectBottom + 0.5 && grown.targetTop >= grown.rectTop - 0.5, `多行增高后底部未被键盘遮挡: target=[${grown.targetTop},${grown.targetBottom}] rect=[${grown.rectTop},${grown.rectBottom}]`);
      assert.ok(grown.targetValue.includes("第四行继续真实多行键入"), "键盘弹起和多行输入后真实键入值保留");
      assert.equal(grown.contentPaddingBottom, "364px", "多行增高后底部余量保持");
      await page.screenshot({ path: join(evidenceDir, "r210-web-keyboard.png") });
    },
    { query: "?mode=light&compact=1&platform=web&realOnLayout=1", context: { hasTouch: true } },
  );
});
await check("R210-EDGE-NATIVE-DRAWER iOS/Android独立备注抽屉打开/关闭不触发背景问答页滚动或键盘留白", async () => {
  const holdPromise = (() => { let release; const p = new Promise(r => { release = r; }); return { p, release: () => release() }; })();
  const hold = { held: 0, promise: holdPromise.p, match: (name, input) => name === qaControlRpc.name && input?.action === "get_topic" };
  r210RpcHold = hold;
  try {
    await withScenario(
      h => {
        seed(h, [topic(1, { title: "R210 原生抽屉背景", unreadAssistant: true, turnIds: ["t-r210"], lastAssistantTurnId: "t-r210", awaiting: { cardIds: ["c-1"], expiresAt: NOW + TTL } })], [card("c-1", { allowNote: true })]);
        h.paseo.setTimeline("a1", [userEntry("t-r210", 1, "请先详细说明"), assistantEntry("t-r210", 2, R210_LONG)]);
      },
      async (page, h) => {
        await page.waitForSelector('[data-testid="qa-focus-choices-c-1"]', { state: "attached" });
        for (let i = 0; i < 250 && hold.held === 0; i += 1) await page.waitForTimeout(20);
        holdPromise.release(); r210RpcHold = null;
        await page.waitForSelector('[data-testid="qa-round-t-r210"]'); await page.waitForTimeout(250);
        await r210ScrollToBottom(page);
        const bgTop = () => page.locator('[data-testid="qa-focus-scroll"]').evaluate(el => ({ top: el.scrollTop, paddingBottom: getComputedStyle(el.firstElementChild).paddingBottom }));
        const before = await bgTop();
        assert.ok(before.top > 500, `背景页已下滚: ${before.top}`);
        await page.locator('[aria-label="补充说明"][role="button"]').click();
        await page.waitForSelector('[data-testid="choice-note-sheet-input"], [data-testid="plugin-modal"]');
        await page.waitForTimeout(350);
        const opened = await bgTop();
        assert.equal(opened.top, before.top, `R210 原生抽屉打开不滚动背景页: before=${before.top} opened=${opened.top}`);
        assert.equal(opened.paddingBottom, before.paddingBottom, `R210 原生抽屉打开不为背景卡片增加键盘留白: ${before.paddingBottom} -> ${opened.paddingBottom}`);
        const done = page.locator('[data-testid="choice-sheet-done"]');
        if (await done.count()) await done.first().click();
        else await page.locator('[data-testid="plugin-modal"]').first().click({ position: { x: 5, y: 5 } });
        await page.waitForTimeout(300);
        const closed = await bgTop();
        console.log(`# R210 native-drawer scrollTop before=${before.top} opened=${opened.top} closed=${closed.top} paddingBottom=${before.paddingBottom}/${opened.paddingBottom}/${closed.paddingBottom}`);
        assert.equal(closed.top, before.top, `R210 原生抽屉关闭也不滚动背景页: before=${before.top} closed=${closed.top}`);
        assert.equal(closed.paddingBottom, before.paddingBottom, `R210 原生抽屉关闭不改背景底部留白: ${before.paddingBottom} -> ${closed.paddingBottom}`);
      },
      { query: "?mode=light&compact=1&platform=ios&nativeKeyboard=1&realOnLayout=1", context: MOBILE_CONTEXT },
    );
  } finally { holdPromise.release(); r210RpcHold = null; }
});

await check("R210-R3-TEXT-WRAPPER-FALLBACK 真实Edge极端兼容：bare包装句柄下text模式回答内容位于卡片内层ScrollView，仍靠外层cardEl反查原生DOM且零跳动可键入", async () => {
  await r210InputScenario("text", "回答内容", R210_WEB_QUERY + "&bareScrollHandle=1");
});
await check("R210-R3-MF-01 真实Edge原生DOM：未覆写scrollTo的div由生产scrollToY立即/动画滚动均生效（绝不传RN {x,y}给Element.scrollTo）", async () => {
  await withScenario(
    h => seed(h, [topic(1, { unreadAssistant: true, title: "R210 native DOM probe" })], []),
    async page => {
      const probe = await page.evaluate(async () => {
        const fn = window.__r210ScrollToY;
        const outer = document.createElement("div");
        outer.id = "r210-untouched-native-dom";
        outer.style.cssText = "position:fixed;left:-9999px;top:0;width:100px;height:100px;overflow-y:auto";
        const spacer = document.createElement("div"); spacer.style.height = "1000px"; outer.appendChild(spacer);
        document.body.appendChild(outer);
        const isNative = outer.scrollTo === Element.prototype.scrollTo;
        const ownScrollTo = Object.prototype.hasOwnProperty.call(outer, "scrollTo");
        try {
          outer.scrollTop = 300;
          fn(outer, outer, 200, false);
          const afterInstant = outer.scrollTop;
          outer.scrollTop = 300;
          fn(outer, outer, 180, true);
          const started = performance.now(); let afterSmooth = outer.scrollTop;
          while (performance.now() - started < 1500 && Math.abs(afterSmooth - 180) > 0.5) {
            await new Promise(resolve => requestAnimationFrame(resolve));
            afterSmooth = outer.scrollTop;
          }
          return { isNative, ownScrollTo, typeofFn: typeof fn, afterInstant, afterSmooth, elapsed: performance.now() - started };
        } finally { outer.remove(); }
      });
      console.log(`# R210 native-dom probe=${JSON.stringify(probe)}`);
      assert.equal(probe.typeofFn, "function", "真实Edge加载打包后的生产scrollToY");
      assert.equal(probe.isNative, true, "测试元素scrollTo严格等于未覆写的Element.prototype.scrollTo");
      assert.equal(probe.ownScrollTo, false, "测试div没有自定义/实例scrollTo");
      assert.equal(probe.afterInstant, 200, `animated=false立即滚到200: ${JSON.stringify(probe)}`);
      assert.ok(Math.abs(probe.afterSmooth - 180) <= 0.5, `animated=true原生smooth最终滚到180: ${JSON.stringify(probe)}`);
    },
    { query: "?mode=light&compact=1&platform=web&realOnLayout=1" },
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
