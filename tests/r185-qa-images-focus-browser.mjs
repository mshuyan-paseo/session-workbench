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
import { createQaHarness } from "./qa/helpers.ts";
import { QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, deriveReview } from "../shared/qa-contract.ts";
import { CHOICES_METADATA_KEY } from "../shared/choices.ts";
import { qaControlRpc } from "../shared/qa-contract.ts";
import { choicesRpc } from "../shared/choices.ts";
import { QA_IMAGE_MAX_COUNT, QA_IMAGE_MAX_JSON_BYTES, QA_IMAGE_MAX_TOTAL_JSON_BYTES } from "../shared/qa-images.ts";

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
window.__focusHost = { calls: [], rpcLog: [] };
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
  harness = await createQaHarness({ queueSendTimeoutMs: 5000, queueRetryDelaysMs: [10, 20] });
  rpcLog.length = 0;
  seedFn(harness);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...(options.context ?? {}) });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.stack ?? error.message}`));
  page.on("console", (msg) => { if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`); });
  try {
    await page.goto(`${baseUrl}/?mode=light`, { waitUntil: "domcontentloaded" });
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
    await waitRemoveCount(page, 0);
    await page.waitForFunction(() => (window.__focusHost?.calls ?? []).some((c) => c.kind === "openAgent"), null, { timeout: 5000 });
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
    await waitRemoveCount(page, 0);
    await page.waitForFunction(() => document.querySelector('[data-testid="qa-followup-input"]').value === "", null, { timeout: 5000 });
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
    await waitRemoveCount(page, 0);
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
    await waitRemoveCount(page, 0);
    await page.waitForFunction(() => (window.__focusHost?.calls ?? []).some((c) => c.kind === "openAgent"), null, { timeout: 5000 });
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
    await waitRemoveCount(page, 0);
    await page.waitForFunction(() => document.querySelector('[data-testid="qa-followup-input"]').value === "", null, { timeout: 5000 });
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
    const remainingLabel = await page.locator('[data-testid^="qa-image-remove-"]').first().getAttribute("aria-label");
    assert.equal(remainingLabel, "移除图片：second.png", "only the sent snapshot was removed; newly added image survives");
    assert.equal(hostCalls(h).length, 1, "first send did not carry the later image");
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY].topics["qa-1"].unreadAssistant, false, "first send confirmed and consumed");
    assert.equal(await sendDisabled(page), false, "the surviving new image can be sent right away");
    assertMetaClean(h, [fixtures["first.png"].base64, fixtures["second.png"].base64], "E2E snapshot CAS cleanup");
    await page.locator('[data-testid="qa-followup-send"]').click();
    await waitFor(() => hostCalls(h).length === 2, 5000, "second send with the appended image");
    assert.deepEqual(hostCalls(h)[1].images, [{ data: fixtures["second.png"].base64, mimeType: "image/png" }], "second send carries only the surviving new image");
    await waitRemoveCount(page, 0);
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
    await waitRemoveCount(page, 0);
    await page.waitForFunction(() => !document.querySelector('[data-testid="qa-focus-annotation-bar"]'), null, { timeout: 5000 });
    const remainingDrafts = await page.evaluate((checkScope) => window.__r185E2E.annotationDrafts(checkScope), scope);
    assert.deepEqual(remainingDrafts, [], "sent annotation draft CAS-cleaned after host confirmation");
    const meta = h.paseo.metadataOf("a1");
    assert.equal(meta[QA_TOPICS_METADATA_KEY].topics["qa-1"].unreadAssistant, false);
    assert.equal(meta[QA_STATE_METADATA_KEY]?.outbox?.jobs?.length ?? 0, 0);
    assertMetaClean(h, [fixtures["card.png"].base64], "E2E annotation+image");
  }, { screenshot: "r185-e2e-annotation-image-success.png" });
});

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
