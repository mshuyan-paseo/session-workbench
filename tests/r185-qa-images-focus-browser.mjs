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
import { createQaHarness, validCardInput, userEntry, assistantEntry, toolEntry, markToolEntry } from "./qa/helpers.ts";
import { QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, deriveReview, qaControlRpc, qaImageReadRpc } from "../shared/qa-contract.ts";
import { CHOICES_METADATA_KEY, choicesRpc } from "../shared/choices.ts";
import { QA_IMAGE_MAX_COUNT, QA_IMAGE_MAX_JSON_BYTES, QA_IMAGE_MAX_TOTAL_JSON_BYTES } from "../shared/qa-images.ts";
import { deriveUnifiedQaInbox } from "../client/qa/qa-model.ts";

const OUTBOX_KEY = "session-workbench-qa-outbox";
const NOW = Date.now();
const activePillCount = (h) => {
  const meta = h.paseo.metadataOf("a1");
  return deriveUnifiedQaInbox(meta, "a1", meta[QA_TOPICS_METADATA_KEY], Date.now()).active.length;
};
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
  return { status: "ready", values, revision: "r185-bridge", saving: false, saveError: null, save: async () => true, reset: async () => true, reload: async () => {} };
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
  await seedFn(harness);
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

/* ------------------------------ scenarios ------------------------------ */
await check("R185-E2E-1 纯发图：底部「发送」仅凭图片可用 → 真实文件选择器选 PNG → 宿主收到默认文本 + 真实 images → 成功后清理图片并回主会话", async () => {
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, title: "纯发图验证" })], []), async (page, h) => {
    assert.equal(await sendDisabled(page), true, "empty composer send disabled initially");
    await chooseFiles(page, ["pure.png"]);
    await waitRemoveCount(page, 1);
    assert.equal(await page.locator('[data-testid^="qa-image-remove-"]').first().getAttribute("aria-label"), "移除图片：pure.png");
    assert.equal(await page.locator('img[alt="已选图片：pure.png"]').count(), 1, "thumbnail preview rendered");
    assert.equal(await sendDisabled(page), false, "send becomes available with images only");
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 5000, "host received pure-image send");
    const sent = hostCalls(h)[0];
    assert.ok(typeof sent.text === "string" && sent.text.trim().length > 0, "pure image send carries a clear default text, never empty");
    assert.equal(sent.text.includes(fixtures["pure.png"].base64), false, "default text never embeds base64");
    assert.deepEqual(sent.images, [{ data: fixtures["pure.png"].base64, mimeType: "image/png" }], "host received exact real images [{data,mimeType}]");
    assert.equal(sent.activeTurnBehavior, "queue");
    // R185 r2: successful send with no remaining unsent content really navigates back (focus screen unmounted).
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 5000 });
    const state = h.paseo.metadataOf("a1");
    assert.equal(state[QA_TOPICS_METADATA_KEY].topics["qa-1"].unreadAssistant, false, "explicitly consumed after host confirmation");
    assert.equal(state[QA_STATE_METADATA_KEY]?.outbox?.jobs?.length ?? 0, 0, "no image job persisted in outbox");
    assertMetaClean(h, [fixtures["pure.png"].base64], "E2E pure image");
  }, { screenshot: "r185-e2e-pure-image-success.png" });
});

await check("R185-E2E-2 文字 + Ctrl+V 粘贴截图：同一明文与真实图片随唯一发送到达宿主，成功后清理输入与图片", async () => {
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, title: "粘贴截图验证" })], []), async (page, h) => {
    const pasted = await pasteFile(page, "paste.png");
    assert.equal(pasted.defaultPrevented, true, "image paste is intercepted");
    await waitRemoveCount(page, 1);
    const input = page.locator('[data-testid="qa-followup-input"]');
    await input.fill("请结合这张截图排查报错");
    assert.equal(await sendDisabled(page), false);
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 5000, "host received text+image send");
    const sent = hostCalls(h)[0];
    assert.equal(sent.text, "请结合这张截图排查报错");
    assert.deepEqual(sent.images, [{ data: fixtures["paste.png"].base64, mimeType: "image/png" }]);
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 5000 });
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY].topics["qa-1"].unreadAssistant, false);
    assertMetaClean(h, [fixtures["paste.png"].base64], "E2E text+image");
  }, { screenshot: "r185-e2e-paste-text-image.png" });
});

await check("R185-E2E-3 拖拽图片 + 单张移除：专注页底栏缩略图可移除，拖入的图片随统一发送到达宿主", async () => {
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, title: "拖拽与移除验证" })], []), async (page, h) => {
    await chooseFiles(page, ["remove-me.png", "paste.png"]);
    await waitRemoveCount(page, 2);
    // DOM click on the first thumbnail's real production remove button; only that one is removed.
    // (choices-host's horizontal ScrollView shim lays its inner container out as a column, which makes the
    // second thumbnail visually overlap the first remove hit-area in this host only; standalone r185 browser
    // evidence already covers a real Playwright pointer click on the same Remove button with faithful layout.)
    await page.locator('[data-testid^="qa-image-remove-"]').first().evaluate((el) => el.click());
    await waitRemoveCount(page, 1);
    assert.equal(await page.locator('[data-testid^="qa-image-remove-"]').first().getAttribute("aria-label"), "移除图片：paste.png");
    const dropped = await dropFile(page, "drop.png");
    assert.equal(dropped.dropPrevented, true, "file drop is intercepted");
    await waitRemoveCount(page, 2);
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 5000, "host received drop+image send");
    const sent = hostCalls(h)[0];
    assert.ok(typeof sent.text === "string" && sent.text.trim().length > 0);
    assert.deepEqual(sent.images, [
      { data: fixtures["paste.png"].base64, mimeType: "image/png" },
      { data: fixtures["drop.png"].base64, mimeType: "image/png" },
    ]);
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 5000 });
    assertMetaClean(h, [fixtures["remove-me.png"].base64, fixtures["paste.png"].base64, fixtures["drop.png"].base64], "E2E drop+remove");
  }, { screenshot: "r185-e2e-drop-remove.png" });
});

await check("R185-E2E-4 待确认卡片 + 图片：卡片草稿与图片随统一「发送」合并成一条宿主消息，确认成功后才提交卡片与消费轮次", async () => {
  await withScenario((h) => seed(h, [topic(1, {
    unreadAssistant: true, title: "卡片配图确认", awaiting: { cardIds: ["c-1"], expiresAt: NOW + TTL },
    cardBindings: [{ cardId: "c-1", callId: "call-c-1", turnId: "t-1", attachedAt: NOW, roundSeq: 1 }],
  })], [card("c-1", { title: "选择发布方案" })]), async (page, h) => {
    await page.waitForSelector('[data-testid="qa-focus-card-c-1"]');
    assert.equal(await sendDisabled(page), true, "unfilled card alone cannot send");
    await page.locator('[role="checkbox"][aria-label="确认发布"]').click();
    await page.waitForSelector('[data-testid="qa-focus-card-filled-c-1"]');
    assert.equal(await sendDisabled(page), false, "filled card enables send");
    await chooseFiles(page, ["card.png"]);
    await waitRemoveCount(page, 1);
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 5000, "host received card+image send");
    const sent = hostCalls(h)[0];
    assert.ok(sent.text.includes("session-workbench-choices"), "merged card receipt marker present");
    assert.ok(sent.text.includes("c-1"), "card id present in merged message");
    assert.ok(sent.text.includes("确认发布") || sent.text.includes("\"a\""), "selected item/action embedded in merged message");
    assert.deepEqual(sent.images, [{ data: fixtures["card.png"].base64, mimeType: "image/png" }], "images ride the same host message as the card");
    assert.equal(sent.activeTurnBehavior, "queue");
    const meta = h.paseo.metadataOf("a1");
    assert.equal(meta[CHOICES_METADATA_KEY].cards["c-1"].submission.delivery, "sent");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].awaiting, null, "awaiting cleared only after host success");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].unreadAssistant, false);
    assert.equal(meta[QA_STATE_METADATA_KEY]?.outbox?.jobs?.length ?? 0, 0);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.actionableCount, 0);
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 5000 });
    assertMetaClean(h, [fixtures["card.png"].base64], "E2E card+image");
  }, { screenshot: "r185-e2e-card-image-success.png" });
});

await check("R185-E2E-5 发送失败：错误清晰可见、图片/文字一张不删、卡片/未读未消费；原样一键重试复用同幂等键并成功", async () => {
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, title: "失败保留图文" })], []), async (page, h) => {
    await chooseFiles(page, ["fail.png"]);
    await waitRemoveCount(page, 1);
    await page.locator('[data-testid="qa-followup-input"]').fill("失败也要完整保留");
    h.paseo.failNextSend("测试宿主确定性拒绝");
    await page.locator('[data-testid="qa-followup-send"]').click();
    await page.waitForSelector('[data-testid="qa-focus-error"]', { timeout: 5000 });
    const errorText = await page.locator('[data-testid="qa-focus-error"]').innerText();
    assert.ok(errorText.trim().length > 0, "clear failure message shown");
    assert.equal(errorText.includes(fixtures["fail.png"].base64), false, "error text never leaks base64");
    await waitRemoveCount(page, 1);
    assert.equal(await page.locator('[data-testid^="qa-image-remove-"]').first().getAttribute("aria-label"), "移除图片：fail.png");
    assert.equal(await page.locator('[data-testid="qa-followup-input"]').inputValue(), "失败也要完整保留", "text preserved too");
    assert.equal(await sendDisabled(page), false, "send re-enabled for one-click retry");
    assert.equal(hostCalls(h).length, 1);
    assert.deepEqual(hostCalls(h)[0].images, [{ data: fixtures["fail.png"].base64, mimeType: "image/png" }]);
    let meta = h.paseo.metadataOf("a1");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].unreadAssistant, true, "unread untouched after failure");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].consumedUpToRoundSeq ?? 0, 0);
    assert.equal(meta[QA_STATE_METADATA_KEY]?.outbox?.jobs?.length ?? 0, 0);
    assertMetaClean(h, [fixtures["fail.png"].base64], "E2E failure keeps metadata clean");
    await page.screenshot({ path: join(evidenceDir, "r185-e2e-failure-retained.png") }).catch(() => {});

    // One-click retry without touching text/images.
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 2, 5000, "host received retry");
    const first = hostCalls(h)[0];
    const second = hostCalls(h)[1];
    assert.equal(second.messageId, first.messageId, "manual retry reuses the same idempotency key");
    assert.equal(second.text, first.text, "same key sends byte-identical payload");
    assert.deepEqual(second.images, first.images, "retry carries the exact same retained image bytes");
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 5000 });
    meta = h.paseo.metadataOf("a1");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].unreadAssistant, false);
    assert.equal(meta[QA_STATE_METADATA_KEY]?.outbox?.jobs?.length ?? 0, 0);
    assertMetaClean(h, [fixtures["fail.png"].base64], "E2E retry success");
  }, { screenshot: "r185-e2e-retry-success.png" });
});

await check("R185-E2E-6 发送中追加新图：只按快照 CAS 清理本次已发的图，绝不误删在途新增图片", async () => {
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, title: "发送中追加图片" })], []), async (page, h) => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let firstCall = true;
    h.paseo.setSendImpl(async () => {
      if (firstCall) { firstCall = false; await gate; }
    });
    await chooseFiles(page, ["first.png"]);
    await waitRemoveCount(page, 1);
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 5000, "first image send entered host transport and is held");
    assert.equal(await sendDisabled(page), true, "busy during in-flight host send");
    assert.deepEqual(hostCalls(h)[0].images, [{ data: fixtures["first.png"].base64, mimeType: "image/png" }], "in-flight snapshot contains only first image");
    // User appends a new screenshot while the first send is still waiting for host confirmation.
    const pasted = await pasteFile(page, "second.png");
    assert.equal(pasted.defaultPrevented, true);
    await waitRemoveCount(page, 2);
    release();
    await waitRemoveCount(page, 1, 6000);
    assert.equal(await page.locator('[data-testid="qa-focus-e2e-host"]').count(), 1, "focus screen stays mounted while an unsent appended image remains");
    assert.equal(await page.evaluate(() => window.__focusHost.unmounted), false, "must NOT navigate back/unmount and lose the appended image");
    const remainingLabel = await page.locator('[data-testid^="qa-image-remove-"]').first().getAttribute("aria-label");
    assert.equal(remainingLabel, "移除图片：second.png", "only the sent snapshot was removed; newly added image survives");
    assert.equal(hostCalls(h).length, 1, "first send did not carry the later image");
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY].topics["qa-1"].unreadAssistant, false, "first send confirmed and consumed");
    assert.equal(await sendDisabled(page), false, "the surviving new image can be sent right away");
    assertMetaClean(h, [fixtures["first.png"].base64, fixtures["second.png"].base64], "E2E snapshot CAS cleanup");
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 2, 5000, "second send with the appended image");
    assert.deepEqual(hostCalls(h)[1].images, [{ data: fixtures["second.png"].base64, mimeType: "image/png" }], "second send carries only the surviving new image");
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 6000 });
    assertMetaClean(h, [fixtures["first.png"].base64, fixtures["second.png"].base64], "E2E second image send");
  }, { screenshot: "r185-e2e-snapshot-cas.png" });
});

await check("R185-E2E-7 批注 + 图片：真实批注草稿与图片随统一「发送」进入同一宿主消息，成功后逐条 CAS 清理批注与图片快照", async () => {
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, title: "批注配图" })], []), async (page, h) => {
    const scope = { serverId: "s1", agentId: "a1", workspaceId: "w1" };
    await page.evaluate(async (seedScope) => {
      const runtime = window.__r185E2E.annotations;
      const session = runtime.registry.get(seedScope);
      await session.load().catch(() => {});
      await session.add({ messageId: "qa-focus:t-qa-1:0", rowId: "", start: 0, end: 4, quote: "报错原文", prefix: "", suffix: "" }, "请解释这个报错");
    }, scope);
    await page.waitForSelector('[data-testid="qa-focus-annotation-bar"]');
    assert.equal(await page.locator('[data-testid="qa-focus-annotation-count"]').innerText(), "批注 · 1");
    await chooseFiles(page, ["card.png"]);
    await waitRemoveCount(page, 1);
    assert.equal(await sendDisabled(page), false, "annotation draft + image enables unified send");
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 5000, "host received annotation+image send");
    const sent = hostCalls(h)[0];
    assert.ok(sent.text.includes("<chat-annotations"), "formatted annotation block travels with the image send");
    assert.ok(sent.text.includes("请解释这个报错"), "annotation question preserved");
    assert.equal(sent.text.includes("请查看我发送的图片"), false, "default pure-image text never injected when annotation text exists");
    assert.deepEqual(sent.images, [{ data: fixtures["card.png"].base64, mimeType: "image/png" }]);
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 5000 });
    const remainingDrafts = await page.evaluate((checkScope) => window.__r185E2E.annotationDrafts(checkScope), scope);
    assert.deepEqual(remainingDrafts, [], "sent annotation draft CAS-cleaned after host confirmation");
    const meta = h.paseo.metadataOf("a1");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].unreadAssistant, false);
    assert.equal(meta[QA_STATE_METADATA_KEY]?.outbox?.jobs?.length ?? 0, 0);
    assertMetaClean(h, [fixtures["card.png"].base64], "E2E annotation+image");
  }, { screenshot: "r185-e2e-annotation-image-success.png" });
});

/* ---------------------- R185 r2 / R191 / R192 combined panel scenarios (real Edge) ---------------------- */
const COMBO_QUERY = "?mode=light&compact=1&platform=web";
const COMBO_VIEW = { width: 390, height: 844 };
const COMBO_CONTEXT = { isMobile: true, hasTouch: true };
const COMBO_KEYBOARD = 300;

async function comboLayout(page) {
  return page.evaluate(() => {
    const box = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
    };
    const rect = selector => box(document.querySelector(selector));
    const rects = selector => Array.from(document.querySelectorAll(selector)).map(el => ({ label: el.getAttribute("aria-label") ?? el.getAttribute("data-testid") ?? "", ...box(el) }));
    const root = document.querySelector('[data-testid="qa-focus-screen"]');
    const scroll = document.querySelector('[data-testid="qa-focus-scroll"]');
    const content = scroll?.querySelector('[data-scroll-content="true"]');
    const input = document.querySelector('[data-testid="qa-followup-input"]');
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      vvHeight: window.visualViewport?.height ?? null,
      rootPaddingBottom: root ? getComputedStyle(root).paddingBottom : null,
      root: rect('[data-testid="qa-focus-screen"]'),
      scroll: rect('[data-testid="qa-focus-scroll"]'),
      toolbar: rect('[data-testid="qa-focus-toolbar"]'),
      imageBar: rect('[data-testid="qa-image-attach-bar"]'),
      addButton: rect('[data-testid="qa-image-add-button"]'),
      thumbScroll: rect('[data-testid="qa-image-thumb-scroll"]'),
      thumbs: rects('[data-testid^="qa-image-thumb-"]:not([data-testid="qa-image-thumb-scroll"])'),
      removes: rects('[data-testid^="qa-image-remove-"]'),
      followup: rect('[data-testid="qa-followup-input"]'),
      followupSend: rect('[data-testid="qa-followup-send"]'),
      followupValue: input && "value" in input ? input.value : null,
      scrollTop: scroll ? scroll.scrollTop : null,
      contentPaddingBottom: content ? getComputedStyle(content).paddingBottom : null,
      unmounted: Boolean(document.querySelector('[data-testid="qa-focus-e2e-unmounted"]')),
      pendingNotice: document.querySelector('[data-testid="qa-pending-notice"]')?.textContent ?? null,
    };
  });
}

async function comboSetKeyboard(page, height) {
  await page.evaluate(value => { window.fixture.setSimulatedKeyboardHeight(value); }, height);
  await page.waitForFunction(expected => {
    const root = document.querySelector('[data-testid="qa-focus-screen"]');
    const vv = window.visualViewport?.height;
    return Boolean(root) && Math.round(vv ?? -1) === window.innerHeight - expected
      && getComputedStyle(root).paddingBottom === `${expected}px`;
  }, height, { timeout: 6000 });
}

function assertComboToolbarAboveKeyboard(m, keyboardHeight, label) {
  const keyboardTop = m.innerHeight - keyboardHeight;
  assert.equal(m.innerWidth, 390, `${label}: mobile 390 viewport`);
  assert.equal(m.rootPaddingBottom, `${keyboardHeight}px`, `${label}: real visualViewport inset applied to root`);
  assert.ok(m.toolbar && m.toolbar.bottom <= keyboardTop + 1, `${label}: toolbar fully above keyboard ${JSON.stringify(m.toolbar)} top=${keyboardTop}`);
  assert.ok(m.toolbar.left >= -1 && m.toolbar.right <= m.innerWidth + 1, `${label}: toolbar within horizontal viewport`);
  assert.ok(m.imageBar && m.imageBar.top >= m.toolbar.top - 1 && m.imageBar.bottom <= m.toolbar.bottom + 1, `${label}: image bar lies wholly inside toolbar`);
  assert.ok(m.imageBar.bottom <= keyboardTop + 1, `${label}: image bar not clipped by keyboard`);
  // v0.8.12 Plan A：选图入口从独立深色按钮行内嵌到主输入行同一个圆角边框盒左侧；缩略图条在其正上方。
  assert.ok(m.addButton && m.addButton.top >= m.toolbar.top - 1 && m.addButton.bottom <= m.toolbar.bottom + 1 && m.addButton.bottom <= keyboardTop + 1, `${label}: add image control fully visible inside toolbar above keyboard`);
  assert.ok(m.addButton.height >= 40 - 0.5 && m.addButton.width >= 40 - 0.5, `${label}: add control hit area >=40`);
  // 多行输入增高时按钮按 flex-end 贴底随行；空/单行输入时中心同样对齐（新套件 V0812-EDGE-G1 精确断言 centerY<=4）。
  assert.ok(m.followup && m.addButton.bottom >= m.followup.bottom - 2 && m.addButton.top <= m.followup.bottom, `${label}: add control sits inside the same composer row box as follow-up`);
  assert.ok(m.scroll && m.scroll.bottom <= m.toolbar.top + 1, `${label}: scroll viewport shrinks above toolbar (no overlap)`);
  assert.ok(m.followup && m.followup.top >= m.toolbar.top - 1 && m.followup.bottom <= m.toolbar.bottom + 1 && m.followup.bottom <= keyboardTop + 1, `${label}: follow-up input fully visible above keyboard`);
  assert.ok(m.followupSend && m.followupSend.bottom <= keyboardTop + 1 && m.followupSend.right <= m.innerWidth + 1, `${label}: send button fully visible above keyboard`);
}

await check("R185-r2-E2E-8 键盘弹起时底栏带 1 张和多张图片仍完整可见：图片栏/添加按钮/缩略图/追问/发送全部位于键盘上方，收起后回底且图片不丢", async () => {
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, title: "键盘与多图底栏" })], []), async (page) => {
    await chooseFiles(page, ["pure.png"]);
    await waitRemoveCount(page, 1);
    await comboSetKeyboard(page, COMBO_KEYBOARD);
    let m = await comboLayout(page);
    const keyboardTop = COMBO_VIEW.height - COMBO_KEYBOARD;
    assertComboToolbarAboveKeyboard(m, COMBO_KEYBOARD, "one image + keyboard");
    assert.equal(m.thumbs.length, 1, "single thumbnail visible");
    assert.equal(m.removes.length, 1, "single remove hit area present");
    for (const rect of [...m.thumbs, ...m.removes]) {
      assert.ok(rect.top >= m.imageBar.top - 1 && rect.bottom <= m.imageBar.bottom + 1, `single image thumb/remove inside visible image bar: ${JSON.stringify(rect)}`);
      assert.ok(rect.bottom <= keyboardTop + 1, "single image not hidden behind keyboard");
    }
    await page.screenshot({ path: join(evidenceDir, "r185-r2-keyboard-one-image.png") });

    // Append more screenshots while the keyboard stays up: the whole bar must grow upward inside the toolbar
    // (not slide under the keyboard), and every thumbnail/remove hit-area stays visible at 390px.
    await chooseFiles(page, ["paste.png", "drop.png"]);
    await waitRemoveCount(page, 3);
    m = await comboLayout(page);
    assertComboToolbarAboveKeyboard(m, COMBO_KEYBOARD, "three images + keyboard");
    assert.equal(m.thumbs.length, 3, "all three thumbnails rendered in the bar");
    assert.equal(m.removes.length, 3, "all three remove hit areas rendered");
    for (const rect of [...m.thumbs, ...m.removes]) {
      assert.ok(rect.top >= m.imageBar.top - 1 && rect.bottom <= m.imageBar.bottom + 1, `multi image thumbnail fully inside bar: ${JSON.stringify(rect)}`);
      assert.ok(rect.left >= -1 && rect.right <= m.innerWidth + 1, `multi image thumbnail within 390px width: ${JSON.stringify(rect)}`);
      assert.ok(rect.bottom <= keyboardTop + 1, "multi image thumbnail fully above keyboard");
    }
    assert.equal(await sendDisabled(page), false, "image bar send still enabled with keyboard up");
    await page.waitForFunction(() => {
      const sc = document.querySelector('[data-testid="qa-image-thumb-scroll"]');
      const content = sc?.querySelector('[data-scroll-content="true"]');
      return Boolean(sc) && Boolean(content) && content.getBoundingClientRect().height <= sc.getBoundingClientRect().height + 1;
    }, null, { timeout: 3000 });
    await page.screenshot({ path: join(evidenceDir, "r185-r2-keyboard-multi-image.png") });

    await page.evaluate(() => { window.fixture.setSimulatedKeyboardHeight(0); });
    await page.waitForFunction(() => {
      const root = document.querySelector('[data-testid="qa-focus-screen"]');
      return Boolean(root) && getComputedStyle(root).paddingBottom === "0px";
    }, null, { timeout: 5000 });
    m = await comboLayout(page);
    assert.equal(m.thumbs.length, 3, "all images preserved after keyboard hides");
    assert.ok(m.toolbar.bottom <= COMBO_VIEW.height + 1 && m.toolbar.bottom >= COMBO_VIEW.height - 2, `toolbar returns to viewport bottom: ${JSON.stringify(m.toolbar)}`);
    assert.ok(m.imageBar.bottom <= m.innerHeight + 1, "image bar remains fully visible after keyboard hides");
    assert.equal(await page.locator('[data-testid="qa-focus-e2e-unmounted"]').count(), 0, "keyboard show/hide never unmounts the page");
  }, { viewport: COMBO_VIEW, context: COMBO_CONTEXT, query: COMBO_QUERY });
});

await check("R185-r2-E2E-9 带图片 + 中间卡片备注 + 批注 + 正文一次发送：唯一宿主消息同时携带正文/卡片回执/备注/批注/真实 images，成功后全部清理", async () => {
  await withScenario((h) => seed(h, [
    topic(1, {
      title: "中间卡片：灰度发布确认", unreadAssistant: true,
      awaiting: { cardIds: ["c-1"], expiresAt: NOW + TTL },
      cardBindings: [{ cardId: "c-1", callId: "call-r185-r2-combo", turnId: "t-qa-1", attachedAt: NOW, roundSeq: 1 }],
    }),
    topic(2, { title: "中间卡片之后的后续讨论", unreadAssistant: true }),
  ], [card("c-1", { title: "灰度发布确认" })]), async (page, h) => {
    const scope = { serverId: "s1", agentId: "a1", workspaceId: "w1" };
    const noteText = "中间卡片备注：先灰度观察十分钟再全量";
    const annotationText = "批注：确认回滚开关已经就绪";
    const bodyText = "请结合截图、卡片备注和批注一起处理";
    await page.waitForSelector('[data-testid="qa-focus-card-c-1"]');
    await page.locator('[data-testid="qa-focus-card-c-1"] [role="checkbox"][aria-label="确认发布"]').click();
    await page.waitForSelector('[data-testid="qa-focus-card-filled-c-1"]');
    const noteInput = page.locator('[data-testid="qa-focus-card-c-1"] textarea[aria-label="补充说明"]');
    await noteInput.fill(noteText);
    await page.evaluate(async ({ seedScope, question }) => {
      const runtime = window.__r185E2E.annotations;
      const session = runtime.registry.get(seedScope);
      await session.load().catch(() => {});
      await session.add({ messageId: "qa-focus:t-qa-1:0", rowId: "", start: 0, end: 4, quote: "报错原文", prefix: "", suffix: "" }, question);
    }, { seedScope: scope, question: annotationText });
    await page.waitForSelector('[data-testid="qa-focus-annotation-bar"]');
    await page.locator('[data-testid="qa-followup-input"]').fill(bodyText);
    await chooseFiles(page, ["card.png"]);
    await waitRemoveCount(page, 1);
    assert.equal(await sendDisabled(page), false, "all four kinds of content enable the single unified send");
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 6000, "one combined host send");
    const sent = hostCalls(h)[0];
    assert.ok(sent.text.includes("session-workbench-choices"), "merged card receipt marker present in same host message");
    assert.ok(sent.text.includes("c-1"), "middle card id embedded");
    assert.ok(sent.text.includes(noteText), "card note text travels in the same host message");
    assert.ok(sent.text.includes("<chat-annotations"), "annotation block formatted in the same message");
    assert.ok(sent.text.includes(annotationText), "annotation question present");
    assert.ok(sent.text.includes(bodyText), "follow-up body present");
    assert.deepEqual(sent.images, [{ data: fixtures["card.png"].base64, mimeType: "image/png" }], "exact real image rides the same send");
    assert.equal(sent.activeTurnBehavior, "queue");
    assert.equal(hostCalls(h).length, 1, "never split into multiple host messages");
    const meta = h.paseo.metadataOf("a1");
    assert.equal(meta[CHOICES_METADATA_KEY].cards["c-1"].submission.delivery, "sent");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].awaiting, null);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].unreadAssistant, false);
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 6000 });
    const remainingDrafts = await page.evaluate((checkScope) => window.__r185E2E.annotationDrafts(checkScope), scope);
    assert.deepEqual(remainingDrafts, [], "annotation snapshot CAS-cleaned after the combined send");
    assertMetaClean(h, [fixtures["card.png"].base64], "combined note+annotation+image send");
  }, { viewport: COMBO_VIEW, context: COMBO_CONTEXT, query: COMBO_QUERY, screenshot: "r185-r2-combo-card-note-annotation-image.png" });
});

await check("R185-r2-E2E-10 键盘弹起时发送失败：错误清晰、文字/图片/卡片备注全部保留、键盘 padding/底栏位置正常；原样重试同 messageId 成功", async () => {
  await withScenario((h) => seed(h, [topic(1, {
    title: "失败保留图文和卡片备注", unreadAssistant: true,
    awaiting: { cardIds: ["c-1"], expiresAt: NOW + TTL },
    cardBindings: [{ cardId: "c-1", callId: "call-r185-r2-fail", turnId: "t-qa-1", attachedAt: NOW, roundSeq: 1 }],
  })], [card("c-1", { title: "失败也保留备注" })]), async (page, h) => {
    const textValue = "失败时这段文字、图片和备注都必须保留";
    const noteValue = "失败也要保留的中间卡片备注";
    await page.waitForSelector('[data-testid="qa-focus-card-c-1"]');
    await page.locator('[data-testid="qa-focus-card-c-1"] [role="checkbox"][aria-label="确认发布"]').click();
    await page.waitForSelector('[data-testid="qa-focus-card-filled-c-1"]');
    const noteInput = page.locator('[data-testid="qa-focus-card-c-1"] textarea[aria-label="补充说明"]');
    await noteInput.fill(noteValue);
    await page.locator('[data-testid="qa-followup-input"]').fill(textValue);
    await chooseFiles(page, ["fail.png"]);
    await waitRemoveCount(page, 1);
    await comboSetKeyboard(page, COMBO_KEYBOARD);
    h.paseo.failNextSend("测试宿主确定性拒绝：键盘弹起发送失败");
    await page.locator('[data-testid="qa-followup-send"]').click();
    await page.waitForSelector('[data-testid="qa-focus-error"]', { timeout: 6000 });
    const errorText = await page.locator('[data-testid="qa-focus-error"]').innerText();
    assert.ok(errorText.trim().length > 0, "clear error shown");
    assert.equal(errorText.includes(fixtures["fail.png"].base64), false, "error never leaks base64");
    assert.equal(await page.locator('[data-testid="qa-pending-notice"]').count(), 0, "deterministic host rejection is failure, not pending");
    assert.equal(hostCalls(h).length, 1);
    assert.deepEqual(hostCalls(h)[0].images, [{ data: fixtures["fail.png"].base64, mimeType: "image/png" }]);
    assert.ok(hostCalls(h)[0].text.includes(textValue), "host send carried the text");
    assert.ok(hostCalls(h)[0].text.includes(noteValue), "host send carried the middle card note");
    const m = await comboLayout(page);
    assertComboToolbarAboveKeyboard(m, COMBO_KEYBOARD, "after deterministic failure with keyboard up");
    assert.equal(m.followupValue, textValue, "follow-up text still present after failure");
    assert.equal(await page.locator('[data-testid^="qa-image-remove-"]').count(), 1, "image still present after failure");
    assert.equal(await page.locator('[data-testid^="qa-image-remove-"]').first().getAttribute("aria-label"), "移除图片：fail.png");
    assert.equal(await noteInput.inputValue(), noteValue, "middle card note still present after failure");
    assert.equal(await page.locator('[data-testid="qa-focus-card-c-1"] [role="checkbox"][aria-label="确认发布"]').getAttribute("aria-checked"), "true", "card selection retained");
    assert.equal(m.pendingNotice, null, "no pending banner for a definite failure");
    let meta = h.paseo.metadataOf("a1");
    assert.equal(meta[CHOICES_METADATA_KEY].cards["c-1"].submission.delivery, "failed");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].unreadAssistant, true, "unread untouched on failure");
    assert.equal(meta[QA_STATE_METADATA_KEY]?.outbox?.jobs?.length ?? 0, 0);
    assertMetaClean(h, [fixtures["fail.png"].base64], "keyboard failure keeps metadata clean");
    await page.screenshot({ path: join(evidenceDir, "r185-r2-keyboard-failure-retained.png") });

    // One-click retry with exactly the same frozen content/key, still with keyboard up.
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 2, 6000, "retry reached host");
    const first = hostCalls(h)[0];
    const second = hostCalls(h)[1];
    assert.equal(second.messageId, first.messageId, "retry reuses the same host idempotency key");
    assert.equal(second.text, first.text, "retry sends byte-identical text");
    assert.deepEqual(second.images, first.images, "retry sends identical image bytes");
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 6000 });
    meta = h.paseo.metadataOf("a1");
    assert.equal(meta[CHOICES_METADATA_KEY].cards["c-1"].submission.delivery, "sent");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].awaiting, null);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].unreadAssistant, false);
    assertMetaClean(h, [fixtures["fail.png"].base64], "keyboard retry success");
  }, { viewport: COMBO_VIEW, context: COMBO_CONTEXT, query: COMBO_QUERY });
});

await check("R185-r2-E2E-11 R191 暂存卡被真实服务端撤回：底栏已选图片与正文不丢、专注页不卸载，随后仍可原样发送", async () => {
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, title: "暂存卡撤回不丢已选图" })], []), async (page, h) => {
    const textValue = "暂存卡撤回时这段文字和已选图片都要保留";
    await chooseFiles(page, ["pure.png"]);
    await waitRemoveCount(page, 1);
    await page.locator('[data-testid="qa-followup-input"]').fill(textValue);
    h.startTurn("a1", "t-r185-r2-withdraw");
    const staged = await h.requestChoices("a1", validCardInput({ title: "本轮暂存后被撤回的卡" }));
    assert.equal(staged.ok, true, JSON.stringify(staged));
    assert.equal(staged.state, "staged");
    assert.equal(staged.cardId, "c-1");
    let meta = h.paseo.metadataOf("a1");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].awaiting, null, "staged card is not public awaiting yet");
    const resolved = await h.resolveChoices("a1", { cardId: staged.cardId, reason: "withdrawn" });
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    assert.equal(resolved.state, "resolved");
    assert.equal(resolved.resolved?.reason, "withdrawn");
    // Let the real metadata poll deliver the withdrawal to the mounted Edge page.
    await page.waitForTimeout(350);
    meta = h.paseo.metadataOf("a1");
    assert.equal(meta[CHOICES_METADATA_KEY]?.cards?.["c-1"], undefined, "withdrawn staged card never becomes a formal choices card");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].awaiting, null, "public QA still has no awaiting card");
    assert.equal(await page.locator('[data-testid="qa-focus-e2e-unmounted"]').count(), 0, "focus screen stays mounted after withdrawal");
    assert.equal(await page.locator('[data-testid="qa-focus-e2e-host"]').count(), 1);
    assert.equal(await sendDisabled(page), false, "retained text+image still sendable");
    assert.equal(await page.locator('[data-testid="qa-followup-input"]').inputValue(), textValue, "follow-up text preserved across withdrawal");
    assert.equal(await page.locator('[data-testid^="qa-image-remove-"]').count(), 1, "selected image preserved across withdrawal");
    assert.equal(await page.locator('[data-testid^="qa-image-remove-"]').first().getAttribute("aria-label"), "移除图片：pure.png");
    assert.equal(await page.locator('img[alt="已选图片：pure.png"]').count(), 1, "thumbnail still visibly rendered");
    assert.equal(await page.locator('[data-testid="qa-pending-notice"]').count(), 0, "withdrawal is not confused with a pending send");
    await page.screenshot({ path: join(evidenceDir, "r185-r2-withdraw-keeps-images.png") });
    // The retained image is not just visually present — it still travels intact with the original text.
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 6000, "retained image send after withdrawal");
    assert.equal(hostCalls(h)[0].text, textValue);
    assert.deepEqual(hostCalls(h)[0].images, [{ data: fixtures["pure.png"].base64, mimeType: "image/png" }], "selected image intact in unified send after withdrawal");
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 6000 });
    assert.equal(hostCalls(h).length, 1);
    assertMetaClean(h, [fixtures["pure.png"].base64], "withdraw then send retained images");
  }, { viewport: COMBO_VIEW, context: COMBO_CONTEXT, query: COMBO_QUERY });
});

await check("R185-r2-E2E-12 纯图超时结果待确认而非失败：原图/正文保留；超时后编辑并追加的图不会被当作新消息发出；迟到成功后按同一标识查询收敛，再点发送才用新标识发送新内容", async () => {
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, title: "纯图超时待确认" })], []), async (page, h) => {
    let releaseFirst = null;
    let firstCall = true;
    h.paseo.setSendImpl(async () => {
      if (firstCall) {
        firstCall = false;
        await new Promise(resolve => { releaseFirst = resolve; });
      }
    });
    const originalText = "第一版原文：请查看这张图";
    const editedText = "改后的新内容：稍后单独发送";
    await chooseFiles(page, ["first.png"]);
    await waitRemoveCount(page, 1);
    await page.locator('[data-testid="qa-followup-input"]').fill(originalText);
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 5000, "original pure image send entered host and is held past wait budget");
    await page.waitForSelector('[data-testid="qa-pending-notice"]', { timeout: 5000 });
    const notice = await page.locator('[data-testid="qa-pending-notice"]').innerText();
    assert.ok(notice.includes("结果待确认"), `honest pending wording: ${notice}`);
    assert.equal(await page.locator('[data-testid="qa-focus-error"]').count(), 0, "timeout must not be rendered as SEND_FAILED");
    assert.equal(await page.locator('[data-testid="qa-focus-e2e-unmounted"]').count(), 0, "stays mounted while awaiting confirmation");
    assert.equal(await page.locator('[data-testid="qa-followup-input"]').inputValue(), originalText, "original text retained during pending");
    assert.equal(await page.locator('[data-testid^="qa-image-remove-"]').count(), 1, "original image retained during pending");
    const first = hostCalls(h)[0];
    assert.equal(first.text, originalText);
    assert.deepEqual(first.images, [{ data: fixtures["first.png"].base64, mimeType: "image/png" }]);
    assert.equal(await sendDisabled(page), false, "same submission can be queried/retried from the send button");
    await page.screenshot({ path: join(evidenceDir, "r185-r2-pending-notice.png") });

    // User edits the body and appends a new screenshot while the old submission is still unconfirmed.
    await page.locator('[data-testid="qa-followup-input"]').fill(editedText);
    const pasted = await pasteFile(page, "second.png");
    assert.equal(pasted.defaultPrevented, true);
    await waitRemoveCount(page, 2);
    assert.equal(await page.locator('[data-testid="qa-followup-input"]').inputValue(), editedText);
    await page.locator('[data-testid="qa-followup-send"]').click();
    await page.waitForTimeout(250);
    assert.equal(hostCalls(h).length, 1, "clicking while pending must not send edited content/new identifier or duplicate original");
    assert.ok((await page.locator('[data-testid="qa-pending-notice"]').innerText()).includes("结果待确认"));
    assert.equal(await page.locator('[data-testid="qa-followup-input"]').inputValue(), editedText, "edited text untouched by pending retry");
    assert.equal(await page.locator('[data-testid^="qa-image-remove-"]').count(), 2, "edited/appended images untouched by pending retry");
    assert.equal(await page.locator('[data-testid="qa-focus-e2e-unmounted"]').count(), 0);

    // The original in-flight host call finally accepts: durable ledger becomes sent, no duplicate host call.
    // F-REV-R191-R3-04: metadata subscription automatically converges the confirmed original (CAS-cleaning only
    // first.png while preserving editedText and second.png, without unmounting and with zero extra host calls).
    assert.ok(releaseFirst, "host first call hook installed");
    releaseFirst();
    await waitFor(() => {
      const meta = h.paseo.metadataOf("a1");
      const ledger = meta["session-workbench-qa-image-submissions"];
      return ledger?.submissions?.[0]?.status === "sent" && meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].unreadAssistant === false;
    }, 5000, "late original host acceptance persisted sent");
    await page.waitForFunction(() => !document.querySelector('[data-testid="qa-pending-notice"]'), null, { timeout: 5000 });
    assert.equal(hostCalls(h).length, 1, "late acceptance converged automatically with zero duplicate host call");
    await waitRemoveCount(page, 1);
    const remainingLabel = await page.locator('[data-testid^="qa-image-remove-"]').first().getAttribute("aria-label");
    assert.equal(remainingLabel, "移除图片：second.png", "only original frozen image CAS-cleaned; appended image survives");
    assert.equal(await page.locator('[data-testid="qa-followup-input"]').inputValue(), editedText, "edited text not wiped by original confirmation");
    assert.equal(await page.locator('[data-testid="qa-focus-e2e-unmounted"]').count(), 0, "unsent edited text + appended image forbid auto-leave/unmount");
    assert.equal(await page.locator('[data-testid="qa-focus-e2e-host"]').count(), 1);
    assert.equal(await sendDisabled(page), false, "edited/new image can now be sent as their own new submission");

    // Only now is a new click a deliberate new intent: fresh submissionId -> fresh host messageId, new content reaches host.
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 2, 5000, "edited content + appended image reached host as second deliberate message");
    const second = hostCalls(h)[1];
    assert.notEqual(second.messageId, first.messageId, "new content after confirmed original gets a fresh host key");
    assert.equal(second.text, editedText);
    assert.deepEqual(second.images, [{ data: fixtures["second.png"].base64, mimeType: "image/png" }], "second message carries only current edited content");
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 6000 });
    assert.equal(hostCalls(h).length, 2);
    assertMetaClean(h, [fixtures["first.png"].base64, fixtures["second.png"].base64], "pending then edited new submission");
  }, { viewport: COMBO_VIEW, context: COMBO_CONTEXT, query: COMBO_QUERY, harnessOptions: { imageSendTimeoutMs: 180 } });
});

await check("R191-R185-R192-COMBO-E2E-13 四项组合（同步+灯箱放大+键盘避让+底栏传图）：同回合暂存→完稿提交→点原文图放大至125%关闭→弹起键盘聚焦卡片备注并选图→统一发送一次送达且契约纯净", async () => {
  await withScenario((h) => {
    const agent = h.paseo.ensure("a1");
    agent.cwd = fixtureDir;
    // 先放一条既有未读话题保证专注页打开即挂载，随后真实服务端同回合走 staged → committed
    seed(h, [topic(1, { unreadAssistant: true, title: "四项组合前置事项" })], []);
  }, async (page, h) => {
    const imgFile = fixturePath("pure.png");
    const cardInput = validCardInput({
      title: "四项组合确认卡",
      allowNote: true,
      items: [
        { id: "opt-a", label: "按方案 A 发布" },
        { id: "opt-b", label: "暂缓发布" },
      ],
      actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
    });

    // 1) R191 同步：同回合先 stage，公开 QA awaiting 此时不得提前出现该卡
    h.startTurn("a1", "t-combo-4");
    const staged = await h.requestChoices("a1", cardInput);
    assert.equal(staged.ok, true);
    assert.equal(staged.state, "staged");
    const stagedMeta = h.paseo.metadataOf("a1");
    const stagedAwaiting = Object.values(stagedMeta[QA_TOPICS_METADATA_KEY]?.topics ?? {}).flatMap(t => t.awaiting?.cardIds ?? []);
    assert.equal(stagedAwaiting.includes(staged.cardId), false, "staged 期公开 QA 不得提前包含待提交卡");

    // 完稿提交：含一张真实本地 PNG 图片与正式卡片
    h.paseo.setTimeline("a1", [
      userEntry("t-combo-4", 1, "请看现场截图并确认发布"),
      assistantEntry("t-combo-4", 2, `这是现场架构图：\n\n![现场截图](${imgFile})\n\n请确认是否继续。`),
      toolEntry("t-combo-4", 3, cardInput, { callId: "call-combo-4" }),
    ]);
    await h.turnAfter("a1", "t-combo-4", { kind: "completed" });

    // 等新卡片和原文图片同步到达真实 Edge 页面
    await page.waitForSelector(`[data-testid="qa-focus-card-${staged.cardId}"]`, { timeout: 6000 });
    const thumb = page.locator('[data-testid^="qa-image-t-combo-4-"]').first();
    await thumb.waitFor({ state: "visible", timeout: 6000 });

    // 2) R191 灯箱放大：点击原文缩略图打开灯箱 → 点击 + 放大至 125% → 点击 × 关闭
    await thumb.click();
    await page.locator('[data-testid="qa-image-lightbox"]').waitFor({ state: "visible", timeout: 4000 });
    await page.locator('[data-testid="qa-image-lightbox-zoom-in"]').click();
    await page.waitForFunction(() => {
      const pct = document.querySelector('[data-testid="qa-image-lightbox-zoom-percent"]');
      return Boolean(pct) && pct.textContent?.trim() === "125%";
    }, null, { timeout: 3000 });
    await page.locator('[data-testid="qa-image-preview-close"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="qa-image-lightbox"]'), null, { timeout: 3000 });

    // 3) R192 键盘避让 + 4) R185 传图：在手机 390×844 下弹起键盘、勾选卡片填备注并附图片
    await page.locator(`[data-testid="qa-focus-card-${staged.cardId}"] [role="checkbox"][aria-label="按方案 A 发布"]`).click();
    await chooseFiles(page, ["card.png"]);
    await waitRemoveCount(page, 1);
    const noteInput = page.locator(`[data-testid="qa-focus-card-${staged.cardId}"] textarea[aria-label="补充说明"]`);
    await noteInput.focus();
    await noteInput.fill("四项组合备注：已看大图并附补充截图");
    await comboSetKeyboard(page, COMBO_KEYBOARD);
    await page.waitForFunction((cardId) => {
      const input = document.querySelector(`[data-testid="qa-focus-card-${cardId}"] textarea[aria-label="补充说明"]`);
      const tb = document.querySelector('[data-testid="qa-focus-toolbar"]');
      if (!input || !tb) return false;
      const ir = input.getBoundingClientRect();
      const tr = tb.getBoundingClientRect();
      return ir.bottom <= tr.top + 2;
    }, staged.cardId, { timeout: 3000 });
    const m = await comboLayout(page);
    assertComboToolbarAboveKeyboard(m, COMBO_KEYBOARD, "four-way combo keyboard + image bar");
    const noteRect = await noteInput.boundingBox();
    assert.ok(noteRect && noteRect.y + noteRect.height <= m.toolbar.top + 2, `聚焦卡片备注位于底栏与键盘上方: ${JSON.stringify(noteRect)} toolbar.top=${m.toolbar.top}`);

    // 统一发送一次送达：同时携带卡片选择、备注、底栏图片
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 6000, "four-way combo unified send");
    const sent = hostCalls(h)[0];
    assert.ok(sent.text.includes("session-workbench-choices"), "合并消息含卡片回执");
    assert.ok(sent.text.includes("四项组合备注：已看大图并附补充截图"), "合并消息含卡片备注");
    assert.deepEqual(sent.images, [{ data: fixtures["card.png"].base64, mimeType: "image/png" }], "合并消息携带真实图片");
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 6000 });
    assertMetaClean(h, [fixtures["card.png"].base64], "four-way combo send");
  }, { viewport: COMBO_VIEW, context: COMBO_CONTEXT, query: COMBO_QUERY, harnessOptions: { trustedImageHome: fixtureDir } });
});

await check("R156-REQ67-E2E-14 显式 defer 本地暂缓占位不渲染提交次动作；真实业务 secondary（skip_today）本地切换草稿并随唯一底栏发送提交", async () => {
  await withScenario((h) => seed(h, [
    topic(1, {
      title: "R156 本地 defer 与业务次动作验证", unreadAssistant: true,
      awaiting: { cardIds: ["c-156"], expiresAt: NOW + TTL },
      cardBindings: [{ cardId: "c-156", callId: "call-r156", turnId: "t-qa-1", attachedAt: NOW, roundSeq: 1 }],
    }),
  ], [card("c-156", {
    title: "确认今日是否发布",
    actions: [
      { id: "confirm", label: "确认发布", kind: "primary", submitsSelections: true },
      { id: "defer", label: "暂不处理", kind: "secondary", submitsSelections: false },
      { id: "skip_today", label: "今天不发", kind: "secondary", submitsSelections: false },
    ],
  })]), async (page, h) => {
    await page.waitForSelector('[data-testid="qa-focus-card-c-156"]');
    // defer 占位绝不能渲染成可提交次动作按钮
    assert.equal(await page.locator('[data-testid="qa-focus-secondary-c-156-defer"]').count(), 0, "local defer placeholder must not render as a secondary action");
    // 真实业务 secondary（今天不发）必须可见，点击只切本地草稿，不直接发 RPC
    const skipBtn = page.locator('[data-testid="qa-focus-secondary-c-156-skip_today"]');
    await skipBtn.waitFor({ state: "visible" });
    await skipBtn.click();
    await page.waitForSelector('[data-testid="qa-focus-card-filled-c-156"]');
    assert.equal(hostCalls(h).length, 0, "toggling business secondary stays local draft with zero host send");
    // 统一底栏发送才提交 skip_today 动作
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 6000, "business secondary sent via unified bottom send");
    const meta = h.paseo.metadataOf("a1");
    assert.equal(meta[CHOICES_METADATA_KEY].cards["c-156"].submission.action, "skip_today");
    assert.deepEqual(meta[CHOICES_METADATA_KEY].cards["c-156"].submission.selectedIds, []);
  });
});

await check("R195-REQ92-E2E-15 默认多选取消至 0 项底栏发送带 aria-description 且卡片真实高度稳定不跳动；已读话题收到新回合实时复位未读", async () => {
  // Part 1: 默认多选取消到 0 项 -> 卡片高度差 ≤1px 且发送按钮带 aria-description
  await withScenario((h) => seed(h, [
    topic(1, {
      title: "R195 seq70 高度与无障碍原因", unreadAssistant: true,
      awaiting: { cardIds: ["c-195"], expiresAt: NOW + TTL },
      cardBindings: [{ cardId: "c-195", callId: "call-r195", turnId: "t-qa-1", attachedAt: NOW, roundSeq: 1 }],
    }),
  ], [card("c-195", {
    title: "默认多选防抖验证",
    allowNote: false,
    items: [
      { id: "a", label: "确认发布", defaultChecked: true },
      { id: "b", label: "暂不发布" },
    ],
    actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
  })]), async (page) => {
    await page.waitForSelector('[data-testid="qa-focus-card-c-195"]');
    await page.waitForSelector('[data-testid="qa-focus-card-filled-c-195"]');
    const heightChecked = await page.locator('[data-testid="qa-focus-card-c-195"]').evaluate(el => Math.round(el.getBoundingClientRect().height));
    await page.locator('[data-testid="qa-focus-card-c-195"] [role="checkbox"][aria-label="确认发布"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="qa-focus-card-filled-c-195"]'), null, { timeout: 3000 });
    const heightUnchecked = await page.locator('[data-testid="qa-focus-card-c-195"]').evaluate(el => Math.round(el.getBoundingClientRect().height));
    assert.ok(Math.abs(heightChecked - heightUnchecked) <= 1, `取消勾选到 0 项卡片真实高度必须稳定不跳动: checked=${heightChecked} unchecked=${heightUnchecked}`);
    const sendBtn = page.locator('[data-testid="qa-followup-send"]');
    // R-S1：取消勾选与发送按钮禁用态更新由不同状态切片驱动，存在毫秒级异步收敛窗口；等待 aria-disabled 精确收敛为 "true"
    // （最长 3s），超时后仍由下方原精确断言失败，绝不放宽期望值或删除该检查。
    await page.waitForFunction(() => document.querySelector('[data-testid="qa-followup-send"]')?.getAttribute("aria-disabled") === "true", null, { timeout: 3000 }).catch(() => {});
    assert.equal(await sendBtn.getAttribute("aria-disabled"), "true", "0 勾选时发送按钮必须收敛到精确 aria-disabled=\"true\"");
    assert.equal(await sendDisabled(page), true, "0 勾选时发送按钮禁用");
    const desc = await sendBtn.getAttribute("aria-description");
    assert.equal(desc, "请至少勾选一项后再提交", `禁用发送按钮必须带 aria-description: got=${desc}`);
  });

  // Part 2：R195 seq56 真实 Edge 回归——页面未关时同话题新回合绝不被旧「已读」乐观态盖住。
  // 有待处理卡时隐藏「✓ 已读」是暂缓口径保持现状；本用例只有纯未读问答，用户输入一段暂不发送的草稿
  // （未发文字按既有 shouldAutoLeave 规则保留面板），再点 ✓已读。随后同话题收到新助手回合，用户必须看到
  // 「已读」状态立即消失且「✓ 已读」重新可见可点，而不是仍显示旧已读/按钮禁用。
  await withScenario((h) => seed(h, [
    topic(1, { title: "R195 seq56 持续话题", unreadAssistant: true, revision: 2, turnCount: 1, lastAssistantTurnId: "t-qa-1" }),
  ], []), async (page, h) => {
    const input = page.locator('[data-testid="qa-followup-input"]');
    await input.waitFor({ state: "visible" });
    await input.fill("暂不发送的草稿，仅用于保持面板开启");
    const readBtn = page.locator('[data-testid="qa-mark-read"]');
    await readBtn.waitFor({ state: "visible" });
    assert.equal(await readBtn.getAttribute("aria-disabled"), null, "初始纯未读时 ✓已读可点");
    await readBtn.click();
    await page.waitForSelector('[data-testid="qa-entry-status-qa-1"]', { timeout: 5000 });
    assert.equal(await page.locator('[data-testid="qa-focus-e2e-unmounted"]').count(), 0, "有未发送草稿时标已读后页面保持打开");
    assert.equal(await input.inputValue(), "暂不发送的草稿，仅用于保持面板开启", "标已读不清除未发送草稿");
    let meta = h.paseo.metadataOf("a1");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].unreadAssistant, false, "标已读已落盘消费");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.unreadCount, 0);
    const statusBefore = await page.locator('[data-testid="qa-entry-status-qa-1"]').innerText();
    assert.ok(statusBefore.includes("已读"), `旧已读态可见: ${statusBefore}`);

    // 模拟同话题收到新助手回合（revision/turnCount/lastAssistantTurnId 前进且 unreadAssistant=true）。
    const doc = meta[QA_TOPICS_METADATA_KEY];
    const nextNow = Math.max(Date.now(), doc.updatedAt + 50);
    doc.topics["qa-1"] = {
      ...doc.topics["qa-1"],
      revision: doc.topics["qa-1"].revision + 1,
      turnCount: doc.topics["qa-1"].turnCount + 1,
      turnIds: [...doc.topics["qa-1"].turnIds, "t-qa-1-next"],
      lastAssistantTurnId: "t-qa-1-next",
      unreadAssistant: true,
      settledAt: null,
      updatedAt: nextNow,
    };
    doc.revision += 1;
    doc.updatedAt = nextNow;
    doc.review = deriveReview(doc, nextNow, doc.review.alertRevision + 1);
    h.paseo.notify?.("a1");
    await page.waitForFunction(() => {
      const status = document.querySelector('[data-testid="qa-entry-status-qa-1"]');
      const btn = document.querySelector('[data-testid="qa-mark-read"]');
      return !status && Boolean(btn) && btn.getAttribute("aria-disabled") !== "true" && !btn.disabled;
    }, null, { timeout: 8000 });
    assert.equal(await page.locator('[data-testid="qa-focus-e2e-unmounted"]').count(), 0, "新回合到达后仍留在当前面板供用户查看");
    assert.equal(await input.inputValue(), "暂不发送的草稿，仅用于保持面板开启", "新回合复位未读不影响未发送草稿");
    assert.equal(await page.locator('[data-testid="qa-entry-status-qa-1"]').count(), 0, "旧乐观已读标记已清除，不再显示已读");
    assert.equal(await readBtn.getAttribute("aria-disabled"), null, "✓已读 重新可点");
    const statusAfter = await page.locator('[data-testid="qa-focus-card-c-196"]').count();
    assert.equal(statusAfter, 0, "本用例无待确认卡，纯未读复位不依赖旧混合待处理交互");
  });
});

await check("v0.8.12 规则 A R191-F02-E2E-16 独立场景矩阵：未触碰默认卡时仅发图片/批注/文字 → 图文/批注/文字真实送达、绝不伪造 selectedIds、卡片原子 superseded、actionable=0 立刻回主；显式触碰后卡片随文字真实提交；空底栏仍一键确认默认勾选", async () => {
  const seedOne = (h) => seed(h, [
    topic(1, {
      title: "F02 真实服务端追问与默认卡分离",
      unreadAssistant: true,
      awaiting: { cardIds: ["c-31"], expiresAt: NOW + TTL },
      cardBindings: [{ cardId: "c-31", callId: "call-f02-31", turnId: "t-qa-1", attachedAt: NOW, roundSeq: 1 }],
    }),
  ], [card("c-31", {
    title: "默认勾选确认卡",
    mode: "single",
    allowNote: true,
    items: [
      { id: "recommended-a", label: "推荐项 A", defaultChecked: true },
      { id: "alt-b", label: "备选项 B" },
    ],
    actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
  })]);
  const assertUntouchedClosed = (h, label) => {
    const meta = h.paseo.metadataOf("a1");
    const cardAfter = meta[CHOICES_METADATA_KEY].cards["c-31"];
    assert.equal(cardAfter.submission, null, `${label}: 未触碰默认卡绝不能被伪造 submission/selectedIds`);
    assert.equal(cardAfter.resolved?.reason, "superseded", `${label}: 卡片原子收口 superseded`);
    assert.deepEqual(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].awaiting, null, `${label}: awaiting 清零`);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].unreadAssistant, false);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.actionableCount, 0);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.pendingCount, 0);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.unreadCount, 0);
    assert.equal(activePillCount(h), 0, `${label}: 胶囊派生计数归零`);
  };

  // 1) 不碰卡片，只发底栏图片 -> 宿主收到纯图默认正文 + 真实图片，绝无选择块；卡片 resolved superseded，立刻回主。
  await withScenario(seedOne, async (page, h) => {
    await page.waitForSelector('[data-testid="qa-focus-card-c-31"]');
    await chooseFiles(page, ["card.png"]);
    await waitRemoveCount(page, 1);
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 5000, "image-only send delivered");
    assert.equal(hostCalls(h)[0].text.includes("<session-workbench-choices"), false, "只发图片绝不带走未触碰默认卡");
    assert.deepEqual(hostCalls(h)[0].images, [{ data: fixtures["card.png"].base64, mimeType: "image/png" }]);
    assertUntouchedClosed(h, "image-only");
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 5000 });
  });

  // 2) 不碰卡片，只发批注 -> 宿主收到批注，绝无选择块；卡片 resolved superseded，立刻回主。
  await withScenario(seedOne, async (page, h) => {
    await page.waitForSelector('[data-testid="qa-focus-card-c-31"]');
    const scope = { serverId: "s1", agentId: "a1", workspaceId: "w1" };
    await page.evaluate(async (seedScope) => {
      const runtime = window.__r185E2E.annotations;
      const session = runtime.registry.get(seedScope);
      await session.load().catch(() => {});
      await session.add({ messageId: "qa-focus:t-qa-1:0", rowId: "", start: 0, end: 4, quote: "核对说明", prefix: "", suffix: "" }, "先核对这段说明");
    }, scope);
    await page.waitForSelector('[data-testid="qa-focus-annotation-count"]', { timeout: 3000 });
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 5000, "annotation-only send delivered");
    assert.equal(hostCalls(h)[0].text.includes("<chat-annotations"), true);
    assert.equal(hostCalls(h)[0].text.includes("<session-workbench-choices"), false, "只发批注绝不带走未触碰默认卡");
    assertUntouchedClosed(h, "annotation-only");
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 5000 });
  });

  // 3) 不碰卡片，只发底栏追问文字 -> 宿主收到纯文字，绝无选择块；卡片 resolved superseded，立刻回主。
  await withScenario(seedOne, async (page, h) => {
    await page.waitForSelector('[data-testid="qa-focus-card-c-31"]');
    await page.locator('[data-testid="qa-followup-input"]').fill("再补充一个问题");
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 5000, "text-only followup delivered");
    assert.equal(hostCalls(h)[0].text, "再补充一个问题");
    assert.equal(hostCalls(h)[0].text.includes("<session-workbench-choices"), false);
    assertUntouchedClosed(h, "text-only");
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 5000 });
  });

  // 4) 用户显式触碰卡片（切换选项到备选项 B）+ 底栏文字一起发送 -> 卡片随同真实提交 alt-b；不再 superseded。
  await withScenario(seedOne, async (page, h) => {
    await page.waitForSelector('[data-testid="qa-focus-card-c-31"]');
    await page.locator('[data-testid="qa-focus-card-c-31"] [role="radio"][aria-label="备选项 B"]').click();
    await page.locator('[data-testid="qa-followup-input"]').fill("现在确认选 B");
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 5000, "touched card + text delivered");
    assert.equal(hostCalls(h)[0].text.includes("<session-workbench-choices submitted>"), true, "显式触碰卡片后随底栏文字一起提交");
    assert.equal(hostCalls(h)[0].text.includes("\"selectedIds\":[\"alt-b\"]"), true);
    assert.equal(hostCalls(h)[0].text.includes("现在确认选 B"), true);
    const meta = h.paseo.metadataOf("a1");
    const cardAfter = meta[CHOICES_METADATA_KEY].cards["c-31"];
    assert.equal(cardAfter.resolved ?? null, null, "显式提交的卡不应被 superseded");
    assert.equal(cardAfter.submission?.delivery, "sent");
    assert.deepEqual(cardAfter.submission?.selectedIds, ["alt-b"]);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].awaiting, null);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.actionableCount, 0);
    assert.equal(activePillCount(h), 0);
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 5000 });
  });

  // 5) 底栏为空直接点发送 -> v0.8.10 快捷一键确认默认勾选卡（真实提交推荐项 A，非 superseded）。
  await withScenario(seedOne, async (page, h) => {
    await page.waitForSelector('[data-testid="qa-focus-card-filled-c-31"]');
    assert.equal(await sendDisabled(page), false);
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 5000, "empty-bar quick confirm delivered");
    assert.equal(hostCalls(h)[0].text.includes("<session-workbench-choices submitted>"), true);
    assert.equal(hostCalls(h)[0].text.includes("\"selectedIds\":[\"recommended-a\"]"), true);
    const meta = h.paseo.metadataOf("a1");
    const cardAfter = meta[CHOICES_METADATA_KEY].cards["c-31"];
    assert.equal(cardAfter.resolved ?? null, null, "默认卡被正常提交，不标 superseded");
    assert.equal(cardAfter.submission?.delivery, "sent");
    assert.deepEqual(cardAfter.submission?.selectedIds, ["recommended-a"]);
    assert.equal(meta[QA_TOPICS_METADATA_KEY].review.actionableCount, 0);
    assert.equal(activePillCount(h), 0);
    await page.waitForSelector('[data-testid="qa-focus-e2e-unmounted"]', { timeout: 5000 });
  });
});

await check("F-REV-R191-R2-02-E2E-17 冷重开专注页 pending 卡始终可见且带恢复按钮、绝不误露「✓ 已读」", async () => {
  await withScenario((h) => {
    const pendingCard = card("c-17", {
      title: "冷重开仍须可见的待确认卡",
      items: [{ id: "a", label: "确认发布", defaultChecked: true }, { id: "b", label: "暂缓" }],
    });
    pendingCard.submission = {
      action: "confirm",
      selectedIds: ["a"],
      messageId: "session-workbench:choices:batch:e2e17-pending",
      submittedAt: NOW,
      delivery: "pending",
      sendFailed: false,
    };
    seed(h, [
      topic(1, {
        title: "纯卡超时冷重开话题",
        unreadAssistant: false,
        awaiting: { cardIds: ["c-17"], expiresAt: NOW + TTL },
        cardBindings: [{ cardId: "c-17", callId: "call-e2e17", turnId: "t-qa-1", attachedAt: NOW, roundSeq: 1 }],
      }),
    ], [pendingCard]);
    h.paseo.ensure("a1").metadata["session-workbench-qa-image-submissions"] = {
      version: 1,
      agentId: "a1",
      updatedAt: NOW + 10,
      submissions: [{
        submissionId: "qis_e2e17_cold_reopen_pending",
        messageId: "session-workbench:choices:batch:e2e17-pending",
        contentHash: "d".repeat(64),
        kind: "cards",
        status: "pending",
        createdAt: NOW,
        updatedAt: NOW + 10,
        submittedAt: NOW,
        cardIds: ["c-17"],
      }],
    };
  }, async (page) => {
    await page.waitForSelector('[data-testid="qa-focus-choices-c-17"]', { timeout: 5000 });
    assert.equal(await page.locator('[data-testid="qa-focus-empty"]').count(), 0, "冷重开 pending 卡不得进入空态");
    assert.equal(await page.locator('[data-testid="qa-pending-check"]').count(), 1, "冷重开必须可见「查询状态」按钮");
    assert.equal(await page.locator('[data-testid="qa-pending-abandon"]').count(), 1, "冷重开必须可见「放弃待确认」按钮");
    assert.equal(await page.locator('[data-testid="qa-mark-read"]').count(), 0, "pending 卡期间绝不露出「✓ 已读」");
  });
});

await check("F-REV-R191-R2-03-E2E-18 批注+图+正文断线未定→宿主实际收到→点「查询状态」收敛清批注，下次发追问绝不重复发出旧批注", async () => {
  await withScenario((h) => seed(h, [
    topic(1, { unreadAssistant: true, title: "查询状态清理批注" }),
    topic(2, {
      unreadAssistant: true, title: "保留停留的待确认卡",
      awaiting: { cardIds: ["c-18"], expiresAt: NOW + TTL },
      cardBindings: [{ cardId: "c-18", callId: "call-e2e18", turnId: "t-qa-2", attachedAt: NOW, roundSeq: 1 }],
    }),
  ], [card("c-18", { title: "停留对照卡" })]), async (page, h) => {
    let firstMessageId = "";
    let sendCount = 0;
    h.paseo.setSendImpl(async (_agentId, _text, opts) => {
      sendCount += 1;
      if (sendCount === 1) {
        firstMessageId = opts.messageId;
        // 模拟瞬时断线（uncertain）：传输已结束（UNKNOWN_SETTLED），账本保持 pending，需点「查询状态」对账宿主时间线收敛
        throw new Error("socket hang up: outcome_unknown");
      }
    });

    // 1) 添 1 条批注 + 选 1 张图 + 填追问文字，点发送并在断线后进入 unknown
    const scope = { serverId: "s1", agentId: "a1", workspaceId: "w1" };
    await page.evaluate(async (seedScope) => {
      const runtime = window.__r185E2E.annotations;
      const session = runtime.registry.get(seedScope);
      await session.load().catch(() => {});
      await session.add({ messageId: "qa-focus:t-qa-1:0", rowId: "", start: 0, end: 4, quote: "旧批注原文", prefix: "", suffix: "" }, "一次性批注：绝不可重复发送");
    }, scope);
    await page.waitForSelector('[data-testid="qa-focus-annotation-count"]', { timeout: 3000 });
    await chooseFiles(page, ["card.png"]);
    await waitRemoveCount(page, 1);
    await page.locator('[data-testid="qa-followup-input"]').fill("第一条带图带批注追问");
    await page.locator('[data-testid="qa-followup-send"]').click();
    await page.waitForSelector('[data-testid="qa-pending-check"]', { timeout: 6000 });
    assert.equal(hostCalls(h).length, 1);
    assert.ok(firstMessageId.length > 0);

    // 2) 宿主时间线实际已收到该消息（账本仍 pending）-> 点击「查询状态」真实触发 reconcilePendingImage("check") 收敛 sent
    h.paseo.setTimeline("a1", [userEntry("t-qa-1", 10, "第一条带图带批注追问", { messageId: firstMessageId })]);
    await page.locator('[data-testid="qa-pending-check"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="qa-pending-notice"]'), null, { timeout: 5000 });

    // 3) 断言图片、正文、批注草稿已全部清干净
    assert.equal(await page.locator('[data-testid="qa-focus-annotation-bar"]').count(), 0, "查询状态确认 sent 后批注条必须清空");
    const draftsAfterCheck = await page.evaluate((checkScope) => window.__r185E2E.annotationDrafts(checkScope), scope);
    assert.deepEqual(draftsAfterCheck, [], "查询状态确认 sent 后 annotationSession 批注草稿必须 CAS 清空");
    assert.equal(await page.locator('[data-testid="qa-followup-input"]').inputValue(), "");
    await waitRemoveCount(page, 0);

    // 4) 再发一条新追问 -> 宿主第 2 条消息绝不能再携带旧 <chat-annotations>
    await page.locator('[data-testid="qa-followup-input"]').fill("第二条全新纯文字追问");
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 2, 5000, "second plain followup delivered");
    assert.equal(hostCalls(h)[1].text, "第二条全新纯文字追问");
    assert.equal(hostCalls(h)[1].text.includes("<chat-annotations"), false, "第二次发送绝不可重复带出旧批注");
    assert.equal(hostCalls(h)[1].text.includes("一次性批注"), false);
  }, { harnessOptions: { imageSendTimeoutMs: 450 } });
});

await check("F-REV-R191-R3-01-E2E-19 冷重开后直接发新图遇 SEND_UNKNOWN，恢复按钮仍精准指向旧账本 ID，点「放弃待确认」解锁后续新发送", async () => {
  await withScenario((h) => {
    seed(h, [topic(1, { unreadAssistant: true, title: "冷重开后直接发新图不劫持恢复按钮" })], []);
    h.paseo.ensure("a1").metadata["session-workbench-qa-image-submissions"] = {
      version: 1,
      agentId: "a1",
      updatedAt: NOW + 10,
      submissions: [{
        submissionId: "qis_e2e19_old_pending_id",
        messageId: "session-workbench:choices:batch:e2e19-old-pending",
        contentHash: "e".repeat(64),
        kind: "image",
        status: "pending",
        createdAt: NOW,
        updatedAt: NOW + 10,
        submittedAt: NOW,
      }],
    };
  }, async (page, h) => {
    await page.waitForSelector('[data-testid="qa-pending-abandon"]', { timeout: 5000 });
    // 用户不先点放弃，直接选新图点「发送」→ 服务端按单飞拒绝 SEND_UNKNOWN（不落盘新 ID）
    await chooseFiles(page, ["second.png"]);
    await waitRemoveCount(page, 1);
    await page.locator('[data-testid="qa-followup-input"]').fill("冷重开后的新图追问");
    await page.locator('[data-testid="qa-followup-send"]').click();
    await page.waitForTimeout(300);
    assert.equal(hostCalls(h).length, 0, "旧 pending 未决前新图绝不发往宿主");

    // 紧接着点「放弃待确认」：必须精准放弃旧账本 ID（绝不因被未落盘新 ID 劫持而报 NOT_FOUND！）
    await page.locator('[data-testid="qa-pending-abandon"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="qa-pending-notice"]'), null, { timeout: 5000 });
    assert.equal(await page.locator('[data-testid="qa-focus-error"]').count(), 0, "放弃旧账本 ID 不得出现 NOT_FOUND 报错");
    const ledgerAfterAbandon = h.paseo.metadataOf("a1")["session-workbench-qa-image-submissions"];
    assert.equal(ledgerAfterAbandon?.submissions?.find((r) => r.submissionId === "qis_e2e19_old_pending_id")?.status, "failed");

    // 随后点击「发送」：原新草稿完好保留，顺利发出到宿主
    assert.equal(await page.locator('[data-testid="qa-followup-input"]').inputValue(), "冷重开后的新图追问");
    await waitRemoveCount(page, 1);
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 1, 5000, "new image sent after abandoning old pending");
    assert.equal(hostCalls(h)[0].text, "冷重开后的新图追问");
    assert.deepEqual(hostCalls(h)[0].images, [{ data: fixtures["second.png"].base64, mimeType: "image/png" }]);
  });
});

await check("F-REV-R191-R3-04-E2E-20 迟到拒绝后改选方案 B 发送绝不静默提交旧方案 A；迟到 sent 经元数据订阅自动清理批注与原图", async () => {
  // 子场景 A：带图卡片超时 → 宿主迟到确定性拒绝 → 用户改选安全方案 B 点发送 → 宿主收到 opt-b 而非 opt-a
  await withScenario((h) => seed(h, [
    topic(1, {
      title: "迟到拒绝后改选 B 不发旧 A", unreadAssistant: true,
      awaiting: { cardIds: ["c-20"], expiresAt: NOW + TTL },
      cardBindings: [{ cardId: "c-20", callId: "call-e2e20", turnId: "t-qa-1", attachedAt: NOW, roundSeq: 1 }],
    }),
  ], [card("c-20", {
    title: "危险/安全方案选择",
    items: [{ id: "opt-a", label: "危险方案 A" }, { id: "opt-b", label: "安全方案 B" }],
    actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
  })]), async (page, h) => {
    let rejectFirstSend;
    let sendCount = 0;
    h.paseo.setSendImpl(async () => {
      sendCount += 1;
      if (sendCount === 1) {
        await new Promise((_resolve, reject) => { rejectFirstSend = reject; });
      }
    });

    await page.waitForSelector('[data-testid="qa-focus-card-c-20"]', { timeout: 5000 });
    await page.locator('[data-testid="qa-focus-card-c-20"] [role="checkbox"][aria-label="危险方案 A"]').click();
    await chooseFiles(page, ["card.png"]);
    await waitRemoveCount(page, 1);
    await page.locator('[data-testid="qa-followup-send"]').click();
    await page.waitForSelector('[data-testid="qa-pending-notice"]', { timeout: 5000 });
    assert.equal(hostCalls(h).length, 1);
    assert.ok(hostCalls(h)[0].text.includes("opt-a") || hostCalls(h)[0].text.includes("危险方案 A"));

    // 宿主迟到确定性拒绝 -> 账本变 failed(host_rejected) 且卡片变 send_failed -> 客户端订阅自动解除 unknown 锁定
    rejectFirstSend(new Error("deterministic upstream rejection"));
    await waitFor(() => {
      const meta = h.paseo.metadataOf("a1");
      const ledger = meta["session-workbench-qa-image-submissions"];
      return ledger?.submissions?.[0]?.status === "failed" && meta[CHOICES_METADATA_KEY]?.cards?.["c-20"]?.submission?.delivery === "failed";
    }, 5000, "late reject persisted failed");
    await page.waitForFunction(() => !document.querySelector('[data-testid="qa-pending-notice"]'), null, { timeout: 5000 });

    // 用户取消危险方案 A、改选安全方案 B 后点「发送」
    await page.locator('[data-testid="qa-focus-card-c-20"] [role="checkbox"][aria-label="危险方案 A"]').click();
    await page.locator('[data-testid="qa-focus-card-c-20"] [role="checkbox"][aria-label="安全方案 B"]').click();
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 2, 5000, "edited choice B sent");
    assert.ok(hostCalls(h)[1].text.includes("opt-b") || hostCalls(h)[1].text.includes("安全方案 B"), `改选后必须提交安全方案 B，实际=${hostCalls(h)[1].text}`);
    assert.equal(hostCalls(h)[1].text.includes("opt-a"), false, "绝不可静默发送已改掉的旧危险方案 A");
    assert.deepEqual(h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY]?.cards?.["c-20"]?.submission?.selectedIds, ["opt-b"]);
  }, { harnessOptions: { choiceSendTimeoutMs: 300, imageSendTimeoutMs: 300 } });

  // 子场景 B：批注 + 图 + 正文超时 → 宿主迟到 sent → 用户不点任何按钮，元数据订阅自动清净原图与批注草稿
  await withScenario((h) => seed(h, [
    topic(1, { unreadAssistant: true, title: "迟到 sent 自动清批注" }),
    topic(2, {
      unreadAssistant: true, title: "停留对照卡",
      awaiting: { cardIds: ["c-21"], expiresAt: NOW + TTL },
      cardBindings: [{ cardId: "c-21", callId: "call-e2e21", turnId: "t-qa-2", attachedAt: NOW, roundSeq: 1 }],
    }),
  ], [card("c-21", { title: "停留对照卡" })]), async (page, h) => {
    let releaseFirstSend;
    let sendCount = 0;
    h.paseo.setSendImpl(async () => {
      sendCount += 1;
      if (sendCount === 1) {
        await new Promise((resolve) => { releaseFirstSend = resolve; });
      }
    });
    const scope = { serverId: "s1", agentId: "a1", workspaceId: "w1" };
    await page.evaluate(async (seedScope) => {
      const runtime = window.__r185E2E.annotations;
      const session = runtime.registry.get(seedScope);
      await session.load().catch(() => {});
      await session.add({ messageId: "qa-focus:t-qa-1:0", rowId: "", start: 0, end: 4, quote: "自动清理批注原文", prefix: "", suffix: "" }, "迟到成功应自动清掉的批注");
    }, scope);
    await page.waitForSelector('[data-testid="qa-focus-annotation-count"]', { timeout: 3000 });
    await chooseFiles(page, ["first.png"]);
    await waitRemoveCount(page, 1);
    await page.locator('[data-testid="qa-followup-input"]').fill("迟到成功自动清理正文");
    await page.locator('[data-testid="qa-followup-send"]').click();
    await page.waitForSelector('[data-testid="qa-pending-notice"]', { timeout: 5000 });
    assert.equal(hostCalls(h).length, 1);

    // 宿主迟到 resolve -> 用户不点任何按钮 -> 订阅自动清除 pendingNotice、原图、正文与批注快照
    releaseFirstSend();
    await page.waitForFunction(() => !document.querySelector('[data-testid="qa-pending-notice"]'), null, { timeout: 5000 });
    await page.waitForFunction(() => !document.querySelector('[data-testid="qa-focus-annotation-bar"]'), null, { timeout: 5000 });
    await waitRemoveCount(page, 0);
    assert.equal(await page.locator('[data-testid="qa-followup-input"]').inputValue(), "");
    const remainingDrafts = await page.evaluate((checkScope) => window.__r185E2E.annotationDrafts(checkScope), scope);
    assert.deepEqual(remainingDrafts, [], "迟到 sent 必须经元数据订阅自动 CAS 清空批注草稿");
  }, { harnessOptions: { imageSendTimeoutMs: 300 } });
});

/* ------------ R191 v0.8.13: native iOS keyboard channel in real Edge mobile viewport ------------- */
const NATIVE_KB_QUERY = "?mode=light&compact=1&platform=ios&nativeKeyboard=1";

// R193/REQ-96（用户拍板方案A完整实现）：原生 iOS 键盘避让改由宿主 SDK Modal 底部抽屉负责，
// 插件根不再应用 paddingBottom。本用例迁移为新原生契约回归：原生键盘事件到达时根 padding 恒 0、
// 底栏为抽屉入口（非内联 textarea）、不用 KeyboardAvoidingView、visualViewport 不被原生通道触碰。
// 抽屉随键盘抬高的几何由 tests/r193-kb-redesign-browser.mjs（忠实 Gorhom 替身）覆盖。
await check("V0813-EDGE-NATIVE-KB-1 iOS原生键盘改由宿主抽屉负责：根 paddingBottom 恒0、底栏为抽屉入口、不用KAV、visualViewport 不被原生通道触碰（R193 迁移）", async () => {
  await withScenario((h) => seed(h, [topic(1, { unreadAssistant: true, title: "iOS 原生键盘底栏" })], []), async (page) => {
    const before = await comboLayout(page);
    assert.equal(before.vvHeight, COMBO_VIEW.height, "native keyboard fixture starts with an unshrunk real visualViewport");
    assert.equal(before.rootPaddingBottom, "0px", "no keyboard => no bottom inset");
    assert.equal(await page.locator('[data-testid="qa-focus-keyboard-avoider"]').count(), 0, "production plugin must not rely on KeyboardAvoidingView");
    const entryTag = await page.evaluate(() => document.querySelector('[data-testid="qa-followup-input"]')?.tagName);
    assert.notEqual(entryTag, "TEXTAREA", "native bottom bar is a sheet entry, not an inline textarea");

    await page.evaluate((height) => window.fixture.setNativeKeyboardHeight(height), COMBO_KEYBOARD);
    await new Promise(resolve => setTimeout(resolve, 300));
    const shown = await comboLayout(page);
    assert.equal(shown.vvHeight, COMBO_VIEW.height, "native keyboard does not mutate visualViewport");
    assert.equal(shown.rootPaddingBottom, "0px", "R193: native root no longer applies paddingBottom (host sheet owns keyboard)");
    assert.equal(await page.evaluate(() => window.fixture.simulatedKeyboardHeight()), 0, "mobile-web visualViewport simulation stays zero during native event test");

    await page.evaluate(() => window.fixture.emitNativeKeyboard("keyboardWillChangeFrame", 380));
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal((await comboLayout(page)).rootPaddingBottom, "0px", "frame growth still leaves native root padding 0");
    await page.evaluate(() => window.fixture.emitNativeKeyboard("keyboardWillHide", 0));
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal((await comboLayout(page)).rootPaddingBottom, "0px", "hide leaves native root padding 0");
  }, { viewport: COMBO_VIEW, context: COMBO_CONTEXT, query: NATIVE_KB_QUERY });
});

/* ------------------------------ R257 unified QA image strip E2E ------------------------------ */
// 320 / 390 / 1280 real Edge: pure-link numbered list stays one continuous Markdown body (no broken
// numbering, no file:/// or raw link syntax), links collect into one horizontal `qa-round-image-strip`
// row (mobile compact 72×56 / desktop 88×64), clicking a tile opens the shared full-screen
// QaGalleryLightbox precisely positioned with swipe/next/prev/filmstrip jumping, zero horizontal overflow.
async function withR257StripScenario(options, run) {
  await withScenario(async (h) => {
      h.paseo.ensure("a1").waitingOn = 1;
      h.paseo.ensure("a1").cwd = fixtureDir;
      const turnId = "t-r257";
      const markInput = { title: "R257 截图列表验收" };
      h.startTurn("a1", turnId);
      const marked = await h.requestMark("a1", markInput);
      assert.equal(marked.ok, true, `R257 mark_qa_topic 暂存失败: ${JSON.stringify(marked)}`);
      h.endTurn("a1");
      const url = (name) => "file:///" + fixturePath(name).replace(/\\/g, "/");
      const text = [
        "截图如下：",
        "",
        `1. 登录页 [登录页终稿](<${url("pure.png")}>)`,
        `2. 首页 [首页设计](<${url("paste.png")}>)`,
        `3. 列表 [列表草稿](<${url("drop.png")}>)`,
        `4. 详情 [详情页终稿](<${url("first.png")}>)`,
        "",
        "以上为全部截图。",
      ].join("\n");
      h.paseo.setTimeline("a1", [
        userEntry(turnId, 1, "请汇总这四张截图"),
        markToolEntry(turnId, 2, markInput, { callId: "call-mark-r257" }),
        assistantEntry(turnId, 3, text),
      ]);
      await h.turnAfter("a1", turnId);
    }, async (page, h, errors) => {
      await page.waitForSelector('[data-testid="qa-round-image-strip"]');
      await page.waitForFunction(() => {
        const imgs = [...document.querySelectorAll('[data-testid="qa-round-image-strip"] img')];
        return imgs.length === 4 && imgs.every((img) => img.complete && img.naturalWidth > 0);
      }, null, { timeout: 8000 });
      const expected = options.compact ? { w: 72, h: 56 } : { w: 88, h: 64 };
      const snap = await page.evaluate(({ expected }) => {
        const rect = (el) => { const b = el.getBoundingClientRect(); return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height }; };
        const cs = (el) => getComputedStyle(el);
        const root = document.documentElement;
        const screen = document.querySelector('[data-testid="qa-focus-screen"]');
        const markdowns = [...document.querySelectorAll('[data-testid="qa-focus-screen"] [data-markdown="true"]')];
        const listItems = [...document.querySelectorAll('[data-testid="qa-focus-screen"] [data-md-block="list-item"]')];
        const strips = [...document.querySelectorAll('[data-testid="qa-round-image-strip"]')];
        const strip = strips[0];
        const tileEls = strip ? [...strip.querySelectorAll('[data-testid^="qa-image-t-r257-"]')].filter((el) => el.getAttribute('role') === 'button') : [];
        const tiles = tileEls.map((el) => {
          const s = cs(el);
          return { id: el.getAttribute('data-testid'), ...rect(el), borderRadius: s.borderRadius, borderWidth: s.borderTopWidth, overflow: s.overflow, bg: s.backgroundColor, label: el.getAttribute('aria-label') };
        });
        const imgs = tileEls.map((el) => { const img = el.querySelector('img'); return img ? { complete: img.complete, naturalWidth: img.naturalWidth, fit: cs(img).objectFit } : null; });
        return {
          viewport: [window.innerWidth, window.innerHeight],
          doc: { scrollWidth: root.scrollWidth, clientWidth: root.clientWidth, bodyScrollWidth: document.body.scrollWidth },
          screen: { scrollWidth: screen.scrollWidth, clientWidth: screen.clientWidth },
          markdownCount: markdowns.length,
          listItemTexts: listItems.map((li) => li.textContent.replace(/\s+/g, ' ').trim()),
          listMarkdownContainers: new Set(listItems.map((li) => li.closest('[data-markdown="true"]'))).size,
          screenText: screen.innerText,
          stripCount: strips.length,
          strip: strip ? { ...rect(strip), overflowX: cs(strip).overflowX, display: cs(strip).display, flexDirection: cs(strip).flexDirection, scrollWidth: strip.scrollWidth, clientWidth: strip.clientWidth } : null,
          tiles,
          imgs,
          expected,
        };
      }, { expected });
      assert.equal(snap.doc.scrollWidth <= snap.doc.clientWidth, true, `页面零横向溢出: ${JSON.stringify(snap.doc)}`);
      assert.equal(snap.doc.bodyScrollWidth <= snap.viewport[0], true, `body 零横向溢出: ${snap.doc.bodyScrollWidth} <= ${snap.viewport[0]}`);
      assert.equal(snap.screen.scrollWidth <= snap.screen.clientWidth, true, `专注页根零横向溢出: ${JSON.stringify(snap.screen)}`);
      // 纯链接编号列表完整连贯：四个列表项同属一个 Markdown 正文容器，文字保留且无路径/原始链接语法。
      assert.equal(snap.listItemTexts.length, 4, `必须渲染 1/2/3/4 四个完整列表项: ${JSON.stringify(snap.listItemTexts)}`);
      assert.equal(snap.listMarkdownContainers, 1, "四个列表项必须位于同一个 Markdown 正文块内，绝不被链接拆成多个 Markdown 宿");
      assert.deepEqual(snap.listItemTexts, [
        "1.登录页 登录页终稿",
        "2.首页 首页设计",
        "3.列表 列表草稿",
        "4.详情 详情页终稿",
      ]);
      for (const forbidden of ["file:///", "pure.png", "paste.png", "drop.png", "first.png", "](", "![", "r185-e2e-fixtures"]) {
        assert.equal(snap.screenText.includes(forbidden), false, `专注页可见正文不得包含路径/原始链接/文件名: ${forbidden}`);
      }
      assert.ok(snap.screenText.includes("以上为全部截图。"));
      // 下方一横排可滚缩略图条：桌面 88×64 / 移动紧凑 72×56。
      assert.equal(snap.stripCount, 1, "纯链接列表回合必须聚成一横排 qa-round-image-strip");
      assert.equal(snap.strip.flexDirection, "row", "strip 必须横向排布");
      assert.equal(["auto", "scroll"].includes(snap.strip.overflowX), true, `strip 必须可横向滚动 overflow-x=${snap.strip.overflowX}`);
      assert.equal(snap.tiles.length, 4, `应有四张可点缩略图瓦片: ${JSON.stringify(snap.tiles.map((t) => t.id))}`);
      assert.deepEqual(snap.tiles.map((t) => t.id), [
        "qa-image-t-r257-2", "qa-image-t-r257-3", "qa-image-t-r257-4", "qa-image-t-r257-5",
      ]);
      for (const tile of snap.tiles) {
        assert.equal(Math.round(tile.width), snap.expected.w, `${tile.id} 宽度必须为 ${snap.expected.w}`);
        assert.equal(Math.round(tile.height), snap.expected.h, `${tile.id} 高度必须为 ${snap.expected.h}`);
        assert.equal(tile.borderRadius, "10px");
        assert.equal(tile.borderWidth, "1px");
        assert.equal(tile.overflow, "hidden");
        assert.match(tile.label, /^查看大图：/);
      }
      for (let i = 1; i < snap.tiles.length; i += 1) {
        const prev = snap.tiles[i - 1];
        const cur = snap.tiles[i];
        assert.ok(Math.abs(cur.top - prev.top) <= 1, `所有缩略图必须同一横排 top 对齐: ${prev.top} vs ${cur.top}`);
        const gap = cur.left - prev.right;
        assert.ok(Math.abs(gap - 8) <= 1, `相邻缩略图间距必须为 8px，实际 ${gap}`);
      }
      for (let i = 0; i < snap.imgs.length; i += 1) {
        assert.ok(snap.imgs[i] && snap.imgs[i].complete && snap.imgs[i].naturalWidth > 0, `第 ${i + 1} 张缩略图必须真实加载成功: ${JSON.stringify(snap.imgs[i])}`);
        assert.equal(snap.imgs[i].fit, "cover");
      }
      // 点击第 2 张缩略图 → 全屏 QaGalleryLightbox 精确定位 2/4，支持连滑/胶片条直跳。
      await page.locator('[data-testid="qa-round-image-strip"] [data-testid="qa-image-t-r257-3"]').click();
      await page.waitForSelector('[data-testid="qa-image-lightbox"]');
      const waitCounter = async (text) => { await page.waitForFunction((t) => document.querySelector('[data-testid="qa-image-lightbox-counter-text"]')?.textContent === t, text, { timeout: 4000 }); };
      const surfaceAlt = async () => page.evaluate(() => document.querySelector('[data-testid="qa-image-lightbox-surface"] img')?.getAttribute('alt'));
      await waitCounter("2 / 4");
      assert.equal(await surfaceAlt(), "首页设计");
      assert.equal(await page.locator('[data-testid^="qa-image-lightbox-filmstrip-item-"]').count(), 4, "底部胶片条必须覆盖同回合全部四张图");
      await page.locator('[data-testid="qa-image-lightbox-next"]').click();
      await waitCounter("3 / 4");
      assert.equal(await surfaceAlt(), "列表草稿");
      await page.locator('[data-testid="qa-image-lightbox-prev"]').click();
      await waitCounter("2 / 4");
      assert.equal(await surfaceAlt(), "首页设计");
      await page.locator('[data-testid="qa-image-lightbox-filmstrip-item-3"]').click();
      await waitCounter("4 / 4");
      assert.equal(await surfaceAlt(), "详情页终稿");
      await page.locator('[data-testid="qa-image-preview-close"]').click();
      await page.waitForFunction(() => !document.querySelector('[data-testid="qa-image-lightbox"]'), null, { timeout: 3000 });
      assert.deepEqual(errors, [], "R257 Edge 全流程零页面错误/console.error");
  }, {
    viewport: options.viewport,
    context: options.context ?? {},
    query: options.query,
    harnessOptions: { trustedImageHome: fixtureDir },
    screenshot: options.screenshot,
  });
}

await check("R257-EDGE-MOBILE-320 真实 Edge 320x720：纯链接编号列表正文连贯不断裂 + 横排 qa-round-image-strip 72×56 缩略图 + 点击开全屏灯箱精确定位连滑 + 零横向溢出", () => withR257StripScenario({
  viewport: { width: 320, height: 720 }, context: { isMobile: true, hasTouch: true }, compact: true,
  query: "?mode=light&compact=1&platform=web", screenshot: "r257-qa-strip-320.png",
}));
await check("R257-EDGE-MOBILE-390 真实 Edge 390x844：纯链接编号列表正文连贯不断裂 + 横排 qa-round-image-strip 72×56 缩略图 + 点击开全屏灯箱精确定位连滑 + 零横向溢出", () => withR257StripScenario({
  viewport: { width: 390, height: 844 }, context: { isMobile: true, hasTouch: true }, compact: true,
  query: "?mode=light&compact=1&platform=web", screenshot: "r257-qa-strip-390.png",
}));
await check("R257-EDGE-DESKTOP-1280 真实 Edge 1280x800：纯链接编号列表正文连贯不断裂 + 横排 qa-round-image-strip 88×64 缩略图 + 点击开全屏灯箱精确定位连滑 + 零横向溢出", () => withR257StripScenario({
  viewport: { width: 1280, height: 800 }, compact: false,
  query: "?mode=light", screenshot: "r257-qa-strip-1280.png",
}));

/* ------------------------------ evidence + teardown ------------------------------ */
const summary = {
  generatedAt: new Date().toISOString(), channel: process.env.CA_BROWSER_CHANNEL?.trim() || null, browserVersion: browser.version(),
  node: process.version, limits: { maxCount: QA_IMAGE_MAX_COUNT, maxSingleJsonBytes: QA_IMAGE_MAX_JSON_BYTES, maxTotalJsonBytes: QA_IMAGE_MAX_TOTAL_JSON_BYTES },
  pass: count, fail: failures.length, results, failures,
};
await writeFile(join(evidenceDir, "r185-e2e-summary.json"), JSON.stringify(summary, null, 2), "utf8");
console.log(`# R185 phase2 E2E summary: pass=${count} fail=${failures.length} evidence=${evidenceDir}`);
await browser.close().catch(() => {});
await new Promise((resolve) => server.close(resolve));
await rm(fixtureDir, { recursive: true, force: true }).catch(() => {});
if (failures.length > 0) process.exit(1);
