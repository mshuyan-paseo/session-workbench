/**
 * R185 phase 2 REAL Edge + REAL Node plugin service stack end-to-end:
 *  - mounts production `QaCuratedFocusScreen` (incl. real `useQaImages` / `QaImageBar` / `toHostImages`)
 *    in Edge; `@getpaseo/plugin/client` is bridged over same-origin HTTP to
 *    real `createQaV3Handlers` + real `createChoiceHandlers` + real `MetadataTransactionManager`
 *    (only the Paseo host transport is the protocol-faithful harness double that records what it receives);
 *  - covers: button file chooser pure-image send; Ctrl+V paste + text; drag/drop + single remove;
 *    pending card + image; failed send keeps every image and retries with the same host idempotency key;
 *    images appended while a send is in flight are never removed by the snapshot CAS cleanup;
 *  - asserts the host really received `images: [{ data, mimeType }]` with canonical base64, the frozen
 *    8/13/6/3/2/4 public QA whitelist holds, and no image base64 ever lands in agent.metadata.
 *
 * Run: $env:CA_BROWSER_CHANNEL='msedge'; $env:R185_E2E_EVIDENCE_DIR='...'; node tests/r185-qa-images-focus-browser.mjs
 */
import { build } from "esbuild";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import assert from "node:assert/strict";
import { launchHeadlessChromium } from "./launch-chromium.mjs";
import { sanitizeError } from "../shared/sanitize.ts";
import { createQaHarness, validCardInput, userEntry, assistantEntry, toolEntry } from "./qa/helpers.ts";
import { QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, deriveReview, qaControlRpc, qaImageReadRpc } from "../shared/qa-contract.ts";
import { CHOICES_METADATA_KEY, choicesRpc } from "../shared/choices.ts";
import { QA_IMAGE_MAX_COUNT, QA_IMAGE_MAX_JSON_BYTES, QA_IMAGE_MAX_TOTAL_JSON_BYTES } from "../shared/qa-images.ts";
import { deriveUnifiedQaInbox } from "../client/qa/qa-model.ts";

const OUTBOX_KEY = "session-workbench-qa-outbox";
const NOW = Date.now();
const TTL = 30 * 60 * 1000;

/* ------------------------------ tiny real PNG encoder ------------------------------ */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}
function makePng(width, height, seed) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x += 1) {
      const i = y * stride + 1 + x * 4;
      raw[i] = (x * 7 + seed * 37) & 0xff;
      raw[i + 1] = (y * 9 + seed * 17) & 0xff;
      raw[i + 2] = ((x + y) * 5 + seed * 51) & 0xff;
      raw[i + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const fixtureDir = await mkdtemp(join(tmpdir(), "r185-e2e-fixtures-"));
const fixtures = {};
for (const [name, w, h, seed] of [
  ["pure.png", 48, 36, 1], ["paste.png", 40, 30, 2], ["drop.png", 44, 32, 3], ["remove-me.png", 36, 28, 4],
  ["card.png", 52, 38, 5], ["fail.png", 42, 30, 6], ["first.png", 46, 34, 7], ["second.png", 38, 26, 8],
]) {
  const buffer = makePng(w, h, seed);
  await writeFile(join(fixtureDir, name), buffer);
  fixtures[name] = { buffer, base64: buffer.toString("base64"), mime: "image/png" };
}
const fixturePath = (name) => join(fixtureDir, name);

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
  const values = definition && definition.schema ? definition.schema.parse({}) : {};
  return { status: "ready", values, revision: "r191-bridge", saving: false, saveError: null, save: async () => true, reset: async () => true, reload: async () => {} };
}
window.__focusHost = { calls: [], rpcLog: [], unmounted: false };
`;

const bundle = await build({
  entryPoints: ["tests/r185-qa-images-focus-host.jsx"],
  bundle: true, write: false, format: "iife", sourcemap: "inline",
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{
    name: "r185-focus-host",
    setup(builder) {
      builder.onResolve({ filter: /^@getpaseo\/plugin\/client$/ }, () => ({ path: "plugin-client", namespace: "r185-focus-host" }));
      builder.onResolve({ filter: /^(react-native|@getpaseo\/plugin|@getpaseo\/plugin\/client\/ui)$/ }, () => ({ path: "host-ui", namespace: "r185-focus-host" }));
      builder.onLoad({ filter: /.*/, namespace: "r185-focus-host" }, async (args) => {
        if (args.path === "plugin-client") return { contents: clientBridge, loader: "js", resolveDir: process.cwd() };
        // choices-host.jsx also exports the inert HtmlFrame required by production QaImageBar imports.
        return { contents: await readFile("tests/choices-host.jsx", "utf8"), loader: "jsx", resolveDir: process.cwd() };
      });
    },
  }],
});
const clientJs = bundle.outputFiles[0].text.replaceAll("</script", "<\\/script");
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden}*{box-sizing:border-box}</style></head><body><div id="root"></div><script src="/app.js"></script></body></html>`;

/* ------------------------------ real Node service stack ------------------------------ */
let harness = null;
/** Test-only response gate: lets a real Edge client still be awaiting its RPC when the user appends new unsent content. */
let rpcResponseGate = null;
const rpcLog = [];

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
    if (req.method === "POST" && url.pathname === "/rpc") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const { name, input } = JSON.parse(raw || "{}");
      rpcLog.push({ name, action: input?.action ?? null });
      if (!harness) throw new Error("harness not ready");
      let result;
      if (name === qaControlRpc.name) result = await harness.callControl(input);
      else if (name === qaImageReadRpc.name) result = await harness.callImage(input);
      else if (name === choicesRpc.name) result = await harness.choices.control(input, { paseo: harness.paseo.api });
      else result = { ok: false, code: "UNAVAILABLE", error: "unsupported RPC in R185 focus host: " + String(name) };
      if (rpcResponseGate) await rpcResponseGate;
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
const evidenceDir = process.env.R185_E2E_EVIDENCE_DIR?.trim() || join(tmpdir(), "session-workbench-r185-e2e-evidence");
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
    cardId: id, inputKey: `r185-e2e-${id}`, title: over.title ?? `卡片 ${id}`, hint: "请确认", mode: "multi", allowNote: true,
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

const TOP_KEYS = ["agentId", "archivedAt", "nextSeq", "review", "revision", "topics", "updatedAt", "version"];
const TOPIC_KEYS = [
  "awaiting", "cardBindings", "createdAt", "lastAssistantTurnId", "revision", "seq", "settledAt", "title",
  "topicId", "turnCount", "turnIds", "unreadAssistant", "updatedAt",
];
const REVIEW_KEYS = ["actionableCount", "alertRevision", "earliestExpiresAt", "items", "pendingCount", "unreadCount"];
const REVIEW_ITEM_KEYS = ["awaitingExpiresAt", "topicId", "unreadAssistant"];
const AWAITING_KEYS = ["cardIds", "expiresAt"];
const BINDING_KEYS = ["attachedAt", "callId", "cardId", "turnId"];

function assertMetaClean(h, imageDatas, label) {
  const meta = h.paseo.metadataOf("a1");
  const pub = meta[QA_TOPICS_METADATA_KEY];
  assert.ok(pub && typeof pub === "object", `${label}: public QA doc exists`);
  assert.deepEqual(Object.keys(pub).sort(), [...TOP_KEYS].sort(), `${label}: public top-level keys strictly 8`);
  for (const [topicId, t] of Object.entries(pub.topics)) {
    assert.deepEqual(Object.keys(t).sort(), [...TOPIC_KEYS].sort(), `${label}: topic ${topicId} keys strictly 13`);
    if (t.awaiting !== null) assert.deepEqual(Object.keys(t.awaiting).sort(), [...AWAITING_KEYS].sort(), `${label}: awaiting keys strictly 2`);
    for (const b of t.cardBindings ?? []) assert.deepEqual(Object.keys(b).sort(), [...BINDING_KEYS].sort(), `${label}: binding keys strictly 4`);
  }
  assert.deepEqual(Object.keys(pub.review).sort(), [...REVIEW_KEYS].sort(), `${label}: review keys strictly 6`);
  for (const item of pub.review.items) assert.deepEqual(Object.keys(item).sort(), [...REVIEW_ITEM_KEYS].sort(), `${label}: review item keys strictly 3`);
  const serialized = JSON.stringify(meta);
  for (const data of imageDatas) {
    assert.equal(serialized.includes(data), false, `${label}: metadata must not contain image base64`);
    assert.equal(serialized.includes(data.slice(0, 48)), false, `${label}: metadata must not contain base64 fragments`);
  }
  assert.equal(serialized.includes("\"images\""), false, `${label}: metadata must not gain an images field`);
  assert.ok(Buffer.byteLength(serialized, "utf8") < 128 * 1024, `${label}: metadata stays compact without images`);
  const stateJson = JSON.stringify(meta[QA_STATE_METADATA_KEY] ?? null);
  for (const data of imageDatas) assert.equal(stateJson.includes(data.slice(0, 24)), false, `${label}: private state must not carry image bytes`);
}

/* ------------------------------ browser helpers ------------------------------ */
const browser = await launchHeadlessChromium();
console.log(`# R185 phase2 real Edge+Node evidence: channel=${process.env.CA_BROWSER_CHANNEL?.trim() || "(default)"} version=${browser.version()} node=${process.version}`);
let count = 0;
const failures = [];
const results = [];
async function check(name, fn) {
  if (process.env.R185_E2E_ONLY && !name.includes(process.env.R185_E2E_ONLY)) return;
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
    console.error(`FAIL: ${name}\n  ${process.env.R185_RAW_ERROR ? raw.slice(0, 7000) : message}`);
  }
}

async function withScenario(seedFn, fn, options = {}) {
  harness = await createQaHarness({ queueSendTimeoutMs: 5000, queueRetryDelaysMs: [10, 20], ...(options.harnessOptions ?? {}) });
  rpcLog.length = 0;
  seedFn(harness);
  const context = await browser.newContext({ viewport: options.viewport ?? { width: 1280, height: 900 }, ...(options.context ?? {}) });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.stack ?? error.message}`));
  page.on("console", (msg) => { if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`); });
  try {
    await page.goto(`${baseUrl}/${options.query ?? "?mode=light"}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="qa-focus-e2e-host"]');
    await page.waitForSelector('[data-testid="qa-followup-send"]', { state: "attached" });
    await fn(page, harness, errors);
    if (options.expectNoPageErrors !== false) assert.deepEqual(errors, [], "no uncaught page errors / console.errors");
    if (options.screenshot) {
      try { await page.screenshot({ path: join(evidenceDir, options.screenshot), fullPage: false }); } catch { /* evidence best effort */ }
    }
  } catch (error) {
    let body = "";
    try { body = (await page.locator("body").innerText()).slice(0, 800); } catch { /* ignore */ }
    let htmlSnippet = "";
    try { htmlSnippet = await page.evaluate(() => (document.querySelector('[data-testid="qa-focus-toolbar"]')?.outerHTML ?? document.body.innerHTML).slice(-1800)); } catch { /* ignore */ }
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nPAGE ERRORS:\n${errors.join("\n")}\nBODY:\n${body}\nHTML:\n${htmlSnippet}\nSTATE:\n${JSON.stringify(stateOf("a1"))?.slice(0, 600)}`);
  } finally {
    rpcResponseGate = null;
    await context.close().catch(() => {});
    await harness.dispose().catch(() => {});
    harness = null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = predicate();
    if (last) return last;
    await sleep(15);
  }
  throw new Error(`waitFor timeout (${timeoutMs}ms): ${label}`);
}
const removeCount = (page) => page.locator('[data-testid^="qa-image-remove-"]').count();
const waitRemoveCount = (page, expected, timeout = 8000) => page.waitForFunction((n) => document.querySelectorAll('[data-testid^="qa-image-remove-"]').length === n, expected, { timeout });
const sendDisabled = async (page) => (await page.locator('[data-testid="qa-followup-send"]').getAttribute("aria-disabled")) === "true";

async function chooseFiles(page, names) {
  const paths = names.map(fixturePath);
  const chooserPromise = page.waitForEvent("filechooser").catch((error) => ({ __error: error }));
  await page.locator('[data-testid="qa-image-add-button"]').click();
  const chooser = await chooserPromise;
  if (!chooser || chooser.__error) throw chooser.__error ?? new Error("filechooser did not open");
  await chooser.setFiles(paths);
}
async function pasteFile(page, name) {
  const info = fixtures[name];
  return page.evaluate(async ({ fileName, mime, base64 }) => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const file = new File([bytes], fileName, { type: mime });
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    const target = document.querySelector('[data-testid="qa-followup-input"]');
    target.focus();
    let event;
    try { event = new ClipboardEvent("paste", { clipboardData: dataTransfer, bubbles: true, cancelable: true }); } catch { event = null; }
    if (!event || !event.clipboardData) {
      event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: dataTransfer });
    }
    const dispatchResult = target.dispatchEvent(event);
    return { defaultPrevented: event.defaultPrevented, dispatchResult };
  }, { fileName: name, mime: info.mime, base64: info.base64 });
}
async function dropFile(page, name) {
  const info = fixtures[name];
  return page.evaluate(({ fileName, mime, base64 }) => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const file = new File([bytes], fileName, { type: mime });
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    const target = document.querySelector('[data-testid="qa-followup-input"]');
    const over = new DragEvent("dragover", { dataTransfer, bubbles: true, cancelable: true });
    target.dispatchEvent(over);
    const drop = new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true });
    target.dispatchEvent(drop);
    return { dragOverPrevented: over.defaultPrevented, dropPrevented: drop.defaultPrevented };
  }, { fileName: name, mime: info.mime, base64: info.base64 });
}
const hostCalls = (h) => h.paseo.calls.send;
const navigationCalls = (page) => page.evaluate(() => (window.__focusHost?.calls ?? []).filter((c) => c.kind === "openAgent"));

/* ============================ R191 → v0.8.12 real Edge checks ============================ */
const MOBILE_VIEW = { width: 390, height: 844 };
const mobileOpts = (screenshot) => ({ viewport: MOBILE_VIEW, query: "?mode=light&compact=1", ...(screenshot ? { screenshot } : {}) });
const activePillCount = (h) => {
  const meta = h.paseo.metadataOf("a1");
  return deriveUnifiedQaInbox(meta, "a1", meta[QA_TOPICS_METADATA_KEY], Date.now()).active.length;
};
async function boxMetrics(page) {
  return page.evaluate(() => {
    const rect = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height,
        cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2,
        bg: cs.backgroundColor, borderWidth: parseFloat(cs.borderTopWidth) || 0, borderColor: cs.borderTopColor,
        borderRadius: parseFloat(cs.borderTopLeftRadius) || 0, flexDirection: cs.flexDirection, alignItems: cs.alignItems,
        scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, innerText: (el.innerText ?? el.value ?? el.textContent ?? "").trim(),
      };
    };
    return {
      innerWidth: window.innerWidth, innerHeight: window.innerHeight,
      docScrollWidth: document.documentElement.scrollWidth,
      row: rect('[data-testid="qa-focus-followup-row"]'),
      markRead: rect('[data-testid="qa-mark-read"]'),
      composer: rect('[data-testid="qa-followup-composer-box"]'),
      picker: rect('[data-testid="qa-image-add-button"]'),
      input: rect('[data-testid="qa-followup-input"]'),
      send: rect('[data-testid="qa-followup-send"]'),
      toolbar: rect('[data-testid="qa-focus-toolbar"]'),
      bar: rect('[data-testid="qa-image-attach-bar"]'),
      strip: rect('[data-testid="qa-image-thumb-scroll"]'),
      thumbs: Array.from(document.querySelectorAll('[data-testid^="qa-image-thumb-"]')).filter(el => !el.getAttribute("data-testid").includes("scroll")).map(el => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; }),
      notices: Array.from(document.querySelectorAll('[data-testid="qa-image-notice"]')).map(el => el.textContent),
      bodyText: document.body.innerText,
    };
  });
}
const rgbOf = (hex) => {
  const value = String(hex).trim();
  const m = /^#([0-9a-f]{6})$/i.exec(value);
  if (!m) return value;
  const n = parseInt(m[1], 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};
const sleepEdge = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await check("V0812-EDGE-G1 390px 纯问答未读底栏方案A几何：✓已读64 + 同边框盒(选图40浅色surface0 + 输入无边框，S-01 聚焦无默认黑框 outlineStyle=none/width=0) + 发送 单行零折行零右溢；0图无缩略图区", async () => {
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, title: "纯问答未读 390 几何" })], []), async (page) => {
    await page.waitForSelector('[data-testid="qa-mark-read"]');
    const m = await boxMetrics(page);
    assert.ok(m.row && m.markRead && m.composer && m.picker && m.input && m.send, "all plan-A controls exist");
    const theme = (await import("./host-theme.mjs")).lightTheme;
    // 1) picker & input strictly same horizontal line and same border box
    assert.ok(Math.abs(m.picker.cy - m.input.cy) <= 4, `picker centerY=${m.picker.cy} input centerY=${m.input.cy} must be same row`);
    assert.ok(m.picker.left >= m.composer.left && m.picker.right <= m.composer.right + 0.5, "picker inside composer box");
    assert.ok(m.input.left >= m.picker.right - 1 && m.input.right <= m.composer.right, "input right of picker inside same box");
    assert.ok(m.composer.left <= m.input.left && m.input.right <= m.composer.right, "input inside composer box");
    // 2) light surface0 icon, not accent block
    assert.equal(m.composer.bg, rgbOf(theme.colors.surface0), "composer background = surface0");
    assert.equal(m.picker.bg, rgbOf(theme.colors.surface0), "picker background = surface0");
    assert.notEqual(m.picker.bg, rgbOf(theme.colors.accent), "picker must not be dark accent block");
    assert.equal(m.picker.bg === rgbOf(theme.colors.accent), false);
    assert.ok(m.picker.width >= 40 && m.picker.width <= 44 && m.picker.height >= 40 && m.picker.height <= 44, `picker hit area 40x40-ish got ${m.picker.width}x${m.picker.height}`);
    assert.ok(m.picker.width >= 40 && m.picker.height >= 40, "hit area >= 40x40");
    // 3) single outer border on composer box; input loses own border
    assert.equal(m.composer.borderWidth, 1, "composer borderWidth 1");
    assert.equal(m.composer.borderRadius, 12, "composer borderRadius 12");
    assert.equal(m.composer.flexDirection, "row");
    // Chromium 新版本 computed style 会把 flex-end 规范化为 flow-end（二者等价）；源代码字面量由 ui-structure 断言。
    assert.ok(["flex-end", "flow-end", "end"].includes(m.composer.alignItems), `composer alignItems=${m.composer.alignItems}`);
    assert.equal(m.input.borderWidth, 0, "input own border removed");
    // S-01：真实聚焦后不得出现浏览器默认黑色方形 outline；输入仍由同一圆角 composer 边框盒承载。
    await page.locator('[data-testid="qa-followup-input"]').focus();
    const focusedOutline = await page.locator('[data-testid="qa-followup-input"]').evaluate((el) => {
      const cs = getComputedStyle(el);
      return { active: document.activeElement === el, outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, outlineColor: cs.outlineColor, borderTopWidth: cs.borderTopWidth };
    });
    assert.equal(focusedOutline.active, true, "真实聚焦到追问输入框");
    assert.equal(focusedOutline.outlineStyle, "none", `S-01 聚焦后 outlineStyle 应为 none（不能是 auto 黑框）: ${JSON.stringify(focusedOutline)}`);
    assert.equal(parseFloat(focusedOutline.outlineWidth), 0, `S-01 聚焦后 outlineWidth 应为 0: ${JSON.stringify(focusedOutline)}`);
    assert.equal(focusedOutline.borderTopWidth, "0px", "聚焦态不恢复输入自身边框");
    // 4) pure unread layout [已读][composer][发送], compact mark-read, single row no wrap/no right overflow
    assert.ok(m.markRead.width >= 60 && m.markRead.width <= 72, `mark-read compact ~64px got ${m.markRead.width}`);
    assert.equal(m.markRead.innerText.replace(/\s+/g, " "), "✓ 已读");
    assert.ok(m.markRead.right <= m.composer.left + 1, "已读 left of composer");
    assert.ok(m.composer.right <= m.send.left + 1, "composer left of send");
    for (const [name, b] of Object.entries({ markRead: m.markRead, composer: m.composer, picker: m.picker, input: m.input, send: m.send })) {
      assert.ok(b.top >= m.row.top - 1 && b.bottom <= m.row.bottom + 1, `${name} stays within one row top/bottom`);
      assert.ok(b.scrollWidth <= b.clientWidth + 1, `${name} horizontal content not overflowing/wrapping`);
    }
    assert.ok(m.row.height <= 48, `row height ${m.row.height} single line`);
    assert.ok(m.send.right <= m.innerWidth - 12, `send right=${m.send.right} inside 390 viewport with padding`);
    assert.ok(m.docScrollWidth <= m.innerWidth, `no document horizontal overflow ${m.docScrollWidth} <= ${m.innerWidth}`);
    // mark-read label itself is a single line
    const markTextRects = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="qa-mark-read"]');
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let n; const rects = [];
      while ((n = walker.nextNode())) { if (!n.textContent.trim()) continue; const range = document.createRange(); range.selectNodeContents(n); rects.push(...Array.from(range.getClientRects()).map(r => ({ top: r.top, bottom: r.bottom }))); }
      return rects;
    });
    assert.equal(markTextRects.length, 1, `mark-read text must be single line rect=${JSON.stringify(markTextRects)}`);
    // 5) zero images => no thumbnail strip / no placeholder View at all
    assert.equal(m.strip, null, "zero images: no thumbnail strip");
    assert.equal(m.bar, null, "zero images: no thumbnail bar placeholder");
    assert.equal(m.thumbs.length, 0);
    assert.equal(m.bodyText.includes("已取消选择图片"), false);
    // 6) cancel selection is silent (real file chooser cancel/empty selection)
    const chooserPromise = page.waitForEvent("filechooser");
    await page.locator('[data-testid="qa-image-add-button"]').click();
    const chooser = await chooserPromise;
    await chooser.setFiles([]).catch(() => {});
    await sleepEdge(180);
    const afterCancel = await boxMetrics(page);
    assert.equal(afterCancel.strip, null, "cancel keeps zero images/no strip");
    assert.equal(afterCancel.notices.length, 0, `cancel must be silent, notices=${JSON.stringify(afterCancel.notices)}`);
    assert.equal(afterCancel.bodyText.includes("已取消选择图片"), false, "cancel text must not appear anywhere");
    assert.equal(afterCancel.bodyText.includes("已取消"), false);
  }, mobileOpts("v0812-edge-g1-pure-unread-390.png"));
});

await check("V0812-EDGE-G2 390px 选 1 张图后主输入行正上方展开 48px 缩略图条（带 × 可移除），移除后回到零占位", async () => {
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, title: "有图才展开缩略图条" })], []), async (page) => {
    const before = await boxMetrics(page);
    assert.equal(before.strip, null);
    await chooseFiles(page, ["first.png"]);
    await waitRemoveCount(page, 1);
    const withImg = await boxMetrics(page);
    assert.ok(withImg.strip, "thumbnail strip appears with >=1 image");
    assert.ok(Math.abs(withImg.strip.height - 48) <= 1, `strip height ~48px got ${withImg.strip.height}`);
    assert.ok(withImg.strip.bottom <= withImg.row.top + 1, `strip sits above main input row strip.bottom=${withImg.strip.bottom} row.top=${withImg.row.top}`);
    assert.equal(withImg.thumbs.length, 1);
    assert.ok(Math.abs(withImg.thumbs[0].width - 48) <= 1 && Math.abs(withImg.thumbs[0].height - 48) <= 1, `thumb compact 48 got ${withImg.thumbs[0].width}x${withImg.thumbs[0].height}`);
    assert.ok(withImg.toolbar.height >= before.toolbar.height + 42, `toolbar grows upward by strip height, before=${before.toolbar.height} after=${withImg.toolbar.height}`);
    assert.ok(Math.abs(withImg.picker.cy - withImg.input.cy) <= 4, "picker/input remain same row with images selected");
    const remove = page.locator('[data-testid^="qa-image-remove-"]').first();
    assert.equal(await remove.getAttribute("aria-label"), "移除图片：first.png");
    await remove.evaluate((el) => el.click());
    await waitRemoveCount(page, 0);
    const removed = await boxMetrics(page);
    assert.equal(removed.strip, null, "removing last image unmounts strip completely");
    assert.equal(removed.bar, null, "no zero-height placeholder view remains");
    assert.equal(removed.bodyText.includes("已取消选择图片"), false);
  }, mobileOpts("v0812-edge-g2-thumb-strip-48.png"));
});

await check("V0812-EDGE-G3 有待处理卡片时隐藏 ✓已读：主行为 [同边框盒 picker+输入] [发送]，390px 零右溢", async () => {
  const c1 = { ...card("c-1", { title: "等待确认卡片", mode: "single" }), items: [{ id: "opt-a", label: "方案 A" }, { id: "opt-b", label: "默认推荐方案 B", defaultChecked: true }], actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }] };
  await withScenario((h) => seed(h, [
    topic(1, { unreadAssistant: true, title: "陪跑纯未读" }),
    topic(2, { unreadAssistant: true, title: "待处理卡", awaiting: { cardIds: ["c-1"], expiresAt: NOW + TTL }, cardBindings: [{ cardId: "c-1", callId: "call-g3", turnId: "t-2", attachedAt: NOW, roundSeq: 1 }] }),
  ], [c1]), async (page) => {
    await page.waitForSelector('[data-testid="qa-focus-card-c-1"]');
    assert.equal(await page.locator('[data-testid="qa-mark-read"]').count(), 0, "pending card hides ✓已读 even with another pure unread");
    const m = await boxMetrics(page);
    assert.ok(m.picker && m.input && m.send);
    assert.ok(m.composer.right <= m.send.left + 1);
    assert.ok(m.send.right <= m.innerWidth - 12);
    assert.ok(m.docScrollWidth <= m.innerWidth);
    assert.ok(m.row.height <= 48);
  }, mobileOpts("v0812-edge-g3-pending-hides-markread.png"));
});

await check("V0812-EDGE-RA1 场景1：默认勾选卡+空底栏点发送 → 正常提交默认选中 → actionableCount=0 → 立刻回主", async () => {
  const c1 = { ...card("c-1", { title: "默认确认卡", mode: "single" }), items: [{ id: "opt-a", label: "方案 A" }, { id: "opt-b", label: "默认推荐方案 B", defaultChecked: true }], actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }] };
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, awaiting: { cardIds: ["c-1"], expiresAt: NOW + TTL }, cardBindings: [{ cardId: "c-1", callId: "call-ra1", turnId: "t-1", attachedAt: NOW, roundSeq: 1 }] })], [c1]), async (page, h) => {
    await page.waitForSelector('[data-testid="qa-focus-card-filled-c-1"]');
    assert.equal(await sendDisabled(page), false, "default checked card enables one-click quick confirm");
    assert.equal(await page.locator('[data-testid="qa-followup-input"]').inputValue(), "");
    assert.equal(await page.locator('[data-testid="qa-mark-read"]').count(), 0);
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 5000, "host received quick confirm");
    const sent = hostCalls(h)[0];
    assert.ok(sent.text.includes("<session-workbench-choices submitted>"), "quick confirm is a real submitted choice block");
    assert.ok(sent.text.includes('"cardId":"c-1"'));
    assert.ok(sent.text.includes('"selectedIds":["opt-b"]'), "default checked option submitted normally");
    await waitFor(() => h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY].cards["c-1"].submission?.delivery === "sent", 5000, "card sent");
    const meta = h.paseo.metadataOf("a1");
    assert.deepEqual(meta[CHOICES_METADATA_KEY].cards["c-1"].submission.selectedIds, ["opt-b"]);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].awaiting, null);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].unreadAssistant, false);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.actionableCount, 0, "actionableCount zero");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.pendingCount, 0);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.unreadCount, 0);
    assert.equal(activePillCount(h), 0, "问答胶囊派生计数归零立即消失");
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 5000 });
  }, mobileOpts("v0812-edge-ra1-default-quick-confirm.png"));
});

await check("V0812-EDGE-RA2 场景2：触碰卡A + 底栏文字+图片 → A与图文一包提交；未触碰卡B原子superseded → actionableCount=0立刻回主", async () => {
  const cA = card("c-101", { title: "已触碰卡 A", mode: "multi", items: [{ id: "opt-a", label: "选项 A" }, { id: "opt-b", label: "选项 B" }], actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }] });
  const cB = { ...card("c-102", { title: "未触碰默认卡 B", mode: "single" }), items: [{ id: "opt-a", label: "方案 A" }, { id: "opt-b", label: "默认推荐方案 B", defaultChecked: true }], actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }] };
  await withScenario((h) => seed(h, [
    topic(1, { unreadAssistant: true, title: "同屏纯未读" }),
    topic(2, { unreadAssistant: true, title: "两卡同话题", awaiting: { cardIds: ["c-101", "c-102"], expiresAt: NOW + TTL }, cardBindings: [
      { cardId: "c-101", callId: "call-ra2a", turnId: "t-2", attachedAt: NOW, roundSeq: 1 },
      { cardId: "c-102", callId: "call-ra2b", turnId: "t-2", attachedAt: NOW, roundSeq: 1 },
    ] }),
  ], [cA, cB]), async (page, h) => {
    await page.waitForSelector('[data-testid="qa-focus-card-c-101"]');
    await page.locator('[data-testid="qa-focus-card-c-101"] [role="checkbox"][aria-label="选项 A"]').click();
    await page.waitForSelector('[data-testid="qa-focus-card-filled-c-101"]');
    await page.locator('[data-testid="qa-followup-input"]').fill("顺手补充：这个报错只在横屏出现");
    await chooseFiles(page, ["card.png"]);
    await waitRemoveCount(page, 1);
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 5000, "host received touched card + text + image");
    const sent = hostCalls(h)[0];
    assert.equal((sent.text.match(/<session-workbench-choices submitted>/g) ?? []).length, 1, "only touched c-101 choice block delivered");
    assert.ok(sent.text.includes('"cardId":"c-101"'));
    assert.ok(sent.text.includes('"selectedIds":["opt-a"]'));
    assert.equal(sent.text.includes('"cardId":"c-102"'), false, "untouched c-102 never fabricated");
    assert.ok(sent.text.includes("顺手补充：这个报错只在横屏出现"), "follow-up text in same host message");
    assert.deepEqual(sent.images, [{ data: fixtures["card.png"].base64, mimeType: "image/png" }], "image in same host message");
    await waitFor(() => h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY].cards["c-101"].submission?.delivery === "sent", 5000, "c-101 sent");
    const meta = h.paseo.metadataOf("a1");
    assert.deepEqual(meta[CHOICES_METADATA_KEY].cards["c-101"].submission.selectedIds, ["opt-a"]);
    assert.equal(meta[CHOICES_METADATA_KEY].cards["c-102"].submission, null, "c-102 has no submission");
    assert.equal(meta[CHOICES_METADATA_KEY].cards["c-102"].resolved?.reason, "superseded", "c-102 atomically superseded");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-2"].awaiting, null);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-2"].unreadAssistant, false);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].unreadAssistant, false);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.actionableCount, 0);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.pendingCount, 0);
    assert.equal(activePillCount(h), 0);
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 5000 });
  }, mobileOpts("v0812-edge-ra2-touched-plus-image.png"));
});

await check("V0812-EDGE-RA3 场景3：从未触碰默认卡 + 底栏文字+图片点发送 → 图文真实送达、零伪造 selectedIds/选择块、卡片原子superseded、actionableCount=0、立刻回主重开为空", async () => {
  const cDefault = { ...card("c-1", { title: "未触碰默认卡（勿伪造已修复）", mode: "single" }), items: [{ id: "opt-a", label: "仍有问题" }, { id: "opt-b", label: "已修复 verified", defaultChecked: true }], actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }] };
  const cRequired = card("c-2", { title: "必填文字卡（未填）", mode: "text", allowNote: true, noteRequired: true, items: [], actions: [{ id: "submit", label: "提交回答", kind: "primary", submitsSelections: true }] });
  const complaint = "这个 bug 根本没好，我只是发张截图说明，别当成已修复！";
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, title: "吐槽 bug 不该被默认选项代表", awaiting: { cardIds: ["c-1", "c-2"], expiresAt: NOW + TTL }, cardBindings: [
    { cardId: "c-1", callId: "call-ra3a", turnId: "t-1", attachedAt: NOW, roundSeq: 1 },
    { cardId: "c-2", callId: "call-ra3b", turnId: "t-1", attachedAt: NOW, roundSeq: 1 },
  ] })], [cDefault, cRequired]), async (page, h) => {
    await page.waitForSelector('[data-testid="qa-focus-card-c-1"]');
    await page.locator('[data-testid="qa-followup-input"]').fill(complaint);
    // confirm neither card is touched: after follow-up payload appears the untouched default card must not be advertised as 'will submit'.
    assert.equal(await page.locator('[data-testid="qa-focus-card-filled-c-1"]').count(), 0, "with follow-up payload the untouched default card is not advertised as 'will submit'");
    assert.ok((await page.locator('[data-testid="qa-focus-card-c-1"]').innerText()).includes("此卡将关闭"), "untouched card truthfully says it will be closed, not submitted");
    await chooseFiles(page, ["paste.png"]);
    await waitRemoveCount(page, 1);
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 5000, "host received complaint + screenshot");
    const sent = hostCalls(h)[0];
    assert.equal(sent.text, complaint, "host receives EXACT user follow-up text only");
    assert.equal(sent.text.includes("<session-workbench-choices"), false, "no fake submitted choice block");
    assert.equal(sent.text.includes("verified"), false);
    assert.equal(sent.text.includes("opt-b"), false);
    assert.deepEqual(sent.images, [{ data: fixtures["paste.png"].base64, mimeType: "image/png" }]);
    const meta = h.paseo.metadataOf("a1");
    for (const id of ["c-1", "c-2"]) {
      const c = meta[CHOICES_METADATA_KEY].cards[id];
      assert.equal(c.submission, null, `${id}: never fabricated submission/selectedIds`);
      assert.equal(c.resolved?.reason, "superseded", `${id}: atomically closed superseded`);
    }
    const t = meta[QA_TOPICS_METADATA_KEY].topics["qa-1"];
    assert.equal(t.awaiting, null);
    assert.equal(t.unreadAssistant, false);
    assert.ok(t.settledAt !== null);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.actionableCount, 0);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.pendingCount, 0);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.unreadCount, 0);
    assert.equal(activePillCount(h), 0, "胶囊立即消失");
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 5000 });
    assert.equal(await navigationCalls(page).then(c => c.some(x => x.arg?.agentId === "a1")), true, "returned to main chat");
    // metadata is clean, no image bytes persisted
    assert.equal(JSON.stringify(meta).includes(fixtures["paste.png"].base64), false);
  }, mobileOpts("v0812-edge-ra3-untouched-text-image.png"));
});

await check("V0812-EDGE-RA3T 场景3纯文字：从未触碰默认卡 + 仅文字点发送 → 文字真实送达、卡片原子superseded、零伪造选择、立刻回主", async () => {
  const cDefault = { ...card("c-1", { title: "未触碰默认卡", mode: "single" }), items: [{ id: "opt-a", label: "仍有问题" }, { id: "opt-b", label: "已修复 verified", defaultChecked: true }], actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }] };
  const text = "纯文字吐槽：并没有修好，不要提交默认选项";
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, awaiting: { cardIds: ["c-1"], expiresAt: NOW + TTL }, cardBindings: [{ cardId: "c-1", callId: "call-ra3t", turnId: "t-1", attachedAt: NOW, roundSeq: 1 }] })], [cDefault]), async (page, h) => {
    await page.waitForSelector('[data-testid="qa-focus-card-c-1"]');
    await page.locator('[data-testid="qa-followup-input"]').fill(text);
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 5000, "host received pure text follow-up");
    const sent = hostCalls(h)[0];
    assert.equal(sent.text, text);
    assert.equal(sent.text.includes("<session-workbench-choices"), false);
    const meta = h.paseo.metadataOf("a1");
    assert.equal(meta[CHOICES_METADATA_KEY].cards["c-1"].submission, null);
    assert.equal(meta[CHOICES_METADATA_KEY].cards["c-1"].resolved?.reason, "superseded");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.actionableCount, 0);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.pendingCount, 0);
    assert.equal(activePillCount(h), 0);
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 5000 });
  }, mobileOpts("v0812-edge-ra3t-untouched-text-only.png"));
});

await check("V0812-EDGE-RA4 场景4：带图提交超时结果待确认 → 仍留在问答页保留查询状态/放弃待确认恢复状态机，不自动回主、绝不伪造卡片已处理", async () => {
  const cDefault = { ...card("c-1", { title: "超时中的默认卡", mode: "single" }), items: [{ id: "opt-a", label: "仍有问题" }, { id: "opt-b", label: "已修复 verified", defaultChecked: true }], actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }] };
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, awaiting: { cardIds: ["c-1"], expiresAt: NOW + TTL }, cardBindings: [{ cardId: "c-1", callId: "call-ra4", turnId: "t-1", attachedAt: NOW, roundSeq: 1 }] })], [cDefault]), async (page, h) => {
    let release;
    h.paseo.setSendImpl(() => new Promise((resolve) => { release = resolve; }));
    await page.waitForSelector('[data-testid="qa-focus-card-c-1"]');
    await page.locator('[data-testid="qa-followup-input"]').fill("带图但宿主迟迟不回执");
    await chooseFiles(page, ["first.png"]);
    await waitRemoveCount(page, 1);
    await page.locator('[data-testid="qa-followup-send"]').click();
    await page.waitForSelector('[data-testid="qa-pending-notice"]', { timeout: 5000 });
    assert.equal(await page.locator('[data-testid="qa-focus-e2e-unmounted"]').count(), 0, "must NOT auto-leave while result unknown");
    assert.equal(await page.locator('[data-testid="qa-pending-check"]').count(), 1, "query status action retained");
    assert.equal(await page.locator('[data-testid="qa-pending-abandon"]').count(), 1, "abandon pending action retained");
    assert.ok((await page.locator('[data-testid="qa-pending-notice"]').innerText()).includes("结果待确认"));
    await waitRemoveCount(page, 1);
    assert.equal(await page.locator('[data-testid="qa-followup-input"]').inputValue(), "带图但宿主迟迟不回执", "text retained");
    assert.equal(hostCalls(h).length, 1, "exactly one in-flight send");
    const meta = h.paseo.metadataOf("a1");
    assert.equal(meta[CHOICES_METADATA_KEY].cards["c-1"].submission, null);
    assert.equal(meta[CHOICES_METADATA_KEY].cards["c-1"].resolved ?? null, null, "unknown result never closes card as superseded yet");
    assert.deepEqual(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].awaiting?.cardIds, ["c-1"]);
    // 查询状态 / 放弃待确认 恢复入口均保留（真实网络/传输看门狗结算由 R191 状态机套件覆盖）。
    if (release) release();
  }, { ...mobileOpts("v0812-edge-ra4-unknown-state-machine.png"), harnessOptions: { imageSendTimeoutMs: 250 } });
});

await check("V0812-EDGE-RA5 F-04 乐观 superseded 必须随后台失败回翻：发送中追加未发新图保持面板开启，首阶段受理后卡曾被乐观/权威标记终态，后台确定性失败后恢复为可见可操作的原始待确认卡且不误回主", async () => {
  const c1 = { ...card("c-1", { title: "后台失败后必须回来的默认卡", mode: "single" }), items: [{ id: "opt-a", label: "仍有问题" }, { id: "opt-b", label: "已修复 verified", defaultChecked: true }], actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }] };
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, awaiting: { cardIds: ["c-1"], expiresAt: NOW + TTL }, cardBindings: [{ cardId: "c-1", callId: "call-ra5", turnId: "t-1", attachedAt: NOW, roundSeq: 1 }] })], [c1]), async (page, h) => {
    let rejectBackground;
    h.paseo.setSendImpl(() => new Promise((_, reject) => { rejectBackground = () => reject(new Error("后台投递确定性拒绝，保留全部")); }));
    await page.waitForSelector('[data-testid="qa-focus-card-filled-c-1"]');
    await page.locator('[data-testid="qa-followup-input"]').fill("先发这句追问，默认卡不应被当成已提交");
    let releaseRpc;
    rpcResponseGate = new Promise((resolve) => { releaseRpc = resolve; });
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => Boolean(rejectBackground), 5000, "background text send started and is held");
    // 用户在上一条仍等待回执时新增第二张待发图（首次纯文字冻结快照不含图，后加图必须保留并阻止卸载）。
    const pasted = await pasteFile(page, "second.png");
    assert.equal(pasted.defaultPrevented, true, "追加新图被真实粘贴输入接管");
    await waitRemoveCount(page, 1);
    releaseRpc();
    rpcResponseGate = null;
    await waitFor(() => h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY].cards["c-1"].resolved?.reason === "superseded", 5000, "first-phase accepted atomically superseded c-1");
    await page.waitForFunction(() => Boolean(window.__focusHost) && window.__focusHost.unmounted === false, null, { timeout: 3000 });
    assert.equal(await page.locator('[data-testid="qa-focus-e2e-unmounted"]').count(), 0, "仍有新追加未发图片，受理成功也不得卸载面板");
    await waitRemoveCount(page, 1);
    assert.equal(await page.locator('[data-testid^="qa-image-remove-"]').first().getAttribute("aria-label"), "移除图片：second.png", "冻结的旧文字已清，新追加未发图完整保留");
    // 此时乐观 superseded 已写入（或由首阶段权威 resolved 呈现）；后台任务随后确定性失败回翻。
    rejectBackground();
    await waitFor(() => {
      const meta = h.paseo.metadataOf("a1");
      return meta[CHOICES_METADATA_KEY].cards["c-1"].resolved == null
        && meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].awaiting?.cardIds?.includes("c-1")
        && meta[QA_TOPICS_METADATA_KEY].review.actionableCount === 1;
    }, 5000, "server rolled back c-1 to authoritative awaiting");
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="qa-focus-card-c-1"]');
      return Boolean(el) && (el.innerText ?? "").includes("已修复 verified") && !(el.innerText ?? "").includes("已被新卡片取代");
    }, null, { timeout: 8000 });
    const visibleText = await page.locator('[data-testid="qa-focus-card-c-1"]').innerText();
    assert.ok(visibleText.includes("已修复 verified"), `原始默认选项必须重新可见: ${visibleText}`);
    assert.equal(await page.locator('[data-testid="qa-focus-e2e-unmounted"]').count(), 0, "后台失败回翻后面板仍打开，用户可看到并操作恢复的卡");
    assert.equal(await page.locator('[data-testid="qa-focus-card-c-1"] [role="radio"]').count(), 2, "恢复后的原始卡选项重新可交互（尚有未发新图，未触碰默认卡诚实显示为若再发将关闭而非将提交）");
    assert.ok((await page.locator('[data-testid="qa-focus-card-c-1"]').innerText()).includes("此卡将关闭"), "恢复后的未触碰卡在存在未发新图时诚实提示将关闭，而不是已被取代");
    const meta = h.paseo.metadataOf("a1");
    assert.equal(meta[CHOICES_METADATA_KEY].cards["c-1"].submission, null, "服务端回翻为纯粹 awaiting，不伪造失败提交");
    assert.equal(meta[CHOICES_METADATA_KEY].cards["c-1"].resolved, null, "服务端 resolved 已清空");
    assert.deepEqual(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].awaiting.cardIds, ["c-1"]);
    assert.equal(activePillCount(h), 1, "权威派生 actionable=1");
    assert.equal(hostCalls(h).length, 1, "只尝试过后台一次宿主发送");
  });
});

await check("V0812-EDGE-RA6 F-03 客户端不得把 send_failed 卡当 superseded：失败卡清空选择后只发追问 → 文字真实送达、失败卡仍可见带发送失败态、面板不假回主、服务端 actionable=1", async () => {
  const c1 = card("c-1", { title: "显式提交失败的回答卡", mode: "multi", items: [{ id: "a", label: "确认发布" }, { id: "b", label: "暂不发布" }], actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }] });
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, awaiting: { cardIds: ["c-1"], expiresAt: NOW + TTL }, cardBindings: [{ cardId: "c-1", callId: "call-ra6", turnId: "t-1", attachedAt: NOW, roundSeq: 1 }] })], [c1]), async (page, h) => {
    h.paseo.failNextSend("首次显式提交被宿主确定性拒绝");
    const explicit = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }] });
    assert.equal(explicit.ok, true, JSON.stringify(explicit));
    await waitFor(() => h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY].cards["c-1"].submission?.delivery === "failed"
      && h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY].cards["c-1"].submission?.sendFailed === true, 5000, "explicit answer became send_failed");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="qa-focus-card-c-1"]');
    await page.waitForSelector('[data-testid="qa-focus-card-filled-c-1"]', { timeout: 5000 });
    assert.ok((await page.locator('[data-testid="qa-focus-card-c-1"]').innerText()).includes("发送失败"), "失败卡明确显示发送失败");
    // 用户放弃原选择（取消勾选已回灌的 a）→ 卡未填但 touched=true；随后仅发底栏追问，不重试该卡。
    await page.locator('[data-testid="qa-focus-card-c-1"] [role="checkbox"][aria-label="确认发布"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="qa-focus-card-filled-c-1"]'), null, { timeout: 3000 });
    const followup = "先问一个澄清问题，刚才失败的卡我稍后再处理";
    await page.locator('[data-testid="qa-followup-input"]').fill(followup);
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 2, 5000, "host received the follow-up text");
    assert.equal(hostCalls(h)[1].text, followup, "只发送真实追问文字，不伪造选择块/不重试失败卡");
    await sleep(450);
    assert.equal(await page.locator('[data-testid="qa-focus-e2e-unmounted"]').count(), 0, "失败卡仍未处理，绝不能假回主把胶囊留下");
    assert.equal(await page.evaluate(() => window.__focusHost.unmounted), false, "真实宿主导航未触发");
    const failedCard = page.locator('[data-testid="qa-focus-card-c-1"]');
    await failedCard.waitFor({ state: "visible", timeout: 5000 });
    assert.ok((await failedCard.innerText()).includes("发送失败"), "失败卡保持可见，未被乐观 superseded 遮住");
    const meta = h.paseo.metadataOf("a1");
    const cardAfter = meta[CHOICES_METADATA_KEY].cards["c-1"];
    assert.equal(cardAfter.submission?.delivery, "failed", "服务端权威失败提交不被覆盖");
    assert.equal(cardAfter.submission?.sendFailed, true);
    assert.deepEqual(cardAfter.submission?.selectedIds, ["a"], "原显式回答保留可重试");
    assert.equal(cardAfter.resolved ?? null, null, "服务端未将其标 superseded");
    assert.deepEqual(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].awaiting?.cardIds, ["c-1"], "主题 awaiting 保留失败卡");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.pendingCount, 1);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.actionableCount, 1);
    assert.equal(activePillCount(h), 1, "客户端与服务端派生计数一致，胶囊不会假清零");
  });
});

/* ------------------------------ evidence + teardown ------------------------------ */
const summary = {
  generatedAt: new Date().toISOString(), channel: process.env.CA_BROWSER_CHANNEL?.trim() || null, browserVersion: browser.version(),
  node: process.version, pass: count, fail: failures.length, results, failures,
};
await writeFile(join(evidenceDir, "r191-v0812-summary.json"), JSON.stringify(summary, null, 2), "utf8");
console.log(`# R191 v0812 Edge E2E summary: pass=${count} fail=${failures.length} evidence=${evidenceDir}`);
await browser.close().catch(() => {});
await new Promise((resolve) => server.close(resolve));
await rm(fixtureDir, { recursive: true, force: true }).catch(() => {});
if (failures.length > 0) process.exit(1);
