#!/usr/bin/env node
/**
 * R185 第一阶段真实浏览器 E2E：独立测试宿主页 + 真实 Edge（CA_BROWSER_CHANNEL=msedge）。
 *  - 桌面 1280x900 与 390px 窄屏、浅色/深色：选图、粘贴、拖拽、纯文字不拦截、移除、超限、损坏、去重、横向滚动、对比度；
 *  - 手机原生路径（Platform.OS=ios，390x844）：生产 QaImageBar 渲染真实 iframe（HtmlFrame 替身），
 *    帧内脚本真实执行 label/input[type=file][multiple] + canvas 限边压缩 + window.parent.postMessage 逐张回传；
 *    验证 44px 热区/34px 图标、压缩结果、取消/损坏/超限/不支持提示、移除、去重、伪造来源/结构拒绝与对比度。
 * 运行：$env:CA_BROWSER_CHANNEL='msedge'; $env:R185_EVIDENCE_DIR='...'; node tests/r185-qa-image-attach-browser.mjs
 * 证据只写 R185_EVIDENCE_DIR（默认系统临时目录），不污染仓库；日志/提示绝不输出 base64 原文。
 */
import { build } from "esbuild";
import { createServer } from "node:http";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { launchHeadlessChromium } from "./launch-chromium.mjs";
import { lightTheme, darkTheme, hexToRgb } from "./host-theme.mjs";
import { sanitizeError } from "../shared/sanitize.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SHIM = join(REPO_ROOT, "tests", "r185-qa-image-attach-web-shim.jsx");
const ENTRY = join(REPO_ROOT, "tests", "r185-qa-image-attach-browser-host.jsx");

const bundle = await build({
  entryPoints: [ENTRY],
  absWorkingDir: REPO_ROOT,
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  target: ["chrome120"],
  jsx: "automatic",
  sourcemap: "inline",
  alias: { "react-native": SHIM, "@getpaseo/plugin/client/ui": SHIM },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "silent",
});
const bundleText = bundle.outputFiles[0].text;
const html = [
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<title>R185 QA image attach standalone host</title><link rel="icon" href="data:,">',
  "<style>html,body{margin:0;padding:0;min-height:100vh}textarea,button{font:inherit}*{box-sizing:border-box}</style>",
  '</head><body><div id="root"></div><script>',
  bundleText.replaceAll("</script", "<\\/script"),
  "</script></body></html>",
].join("");

const server = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(html);
});
await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
const url = `http://127.0.0.1:${server.address().port}/`;

const evidenceRoot = process.env.R185_EVIDENCE_DIR?.trim() || join(tmpdir(), "session-workbench-r185-evidence");
const shotsDir = join(evidenceRoot, "screenshots");
await mkdir(shotsDir, { recursive: true });
const fixtureDir = join(tmpdir(), `r185-qa-image-fixtures-${process.pid}`);
await mkdir(fixtureDir, { recursive: true });

const checks = [];
const failures = [];
let passCount = 0;
async function check(name, fn) {
  try {
    const detail = await fn();
    passCount += 1;
    checks.push({ name, ok: true, detail: detail ?? null });
    console.log(`PASS ${passCount}: ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (error) {
    const raw = error instanceof Error ? error.stack ?? error.message : String(error);
    const message = sanitizeError(raw);
    failures.push({ name, message });
    checks.push({ name, ok: false, message });
    console.error(`FAIL: ${name}\n  ${message}`);
  }
}

const browser = await launchHeadlessChromium();
const channel = process.env.CA_BROWSER_CHANNEL?.trim() || "(default/fallback)";
const browserVersion = browser.version();
console.log(`# R185 browser evidence: channel=${channel} version=${browserVersion}`);
console.log(`# standalone host: ${url}`);

async function generateFixtures() {
  const gen = await browser.newPage();
  await gen.setContent("<!doctype html><html><body></body></html>");
  async function paint(name, type, width, height, quality, source) {
    const res = await gen.evaluate(async ({ type, width, height, quality, source }) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      // eslint-disable-next-line no-new-func
      new Function("ctx", "w", "h", source)(ctx, width, height);
      const blob = await new Promise((resolveBlob) => canvas.toBlob(resolveBlob, type, quality));
      if (!blob) throw new Error(`toBlob failed for ${type}`);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 0x8000));
      }
      return { base64: btoa(binary), size: bytes.length, type: blob.type };
    }, { type, width, height, quality, source });
    if (type === "image/webp" && res.type !== "image/webp") throw new Error("Edge runtime did not encode WebP");
    const buffer = Buffer.from(res.base64, "base64");
    await writeFile(join(fixtureDir, name), buffer);
    fixtures[name] = { size: buffer.length, mime: res.type || type, buffer };
  }
  const gradient = (from, to, accent) => [
    `const g=ctx.createLinearGradient(0,0,w,h);g.addColorStop(0,'${from}');g.addColorStop(1,'${to}');`,
    "ctx.fillStyle=g;ctx.fillRect(0,0,w,h);",
    "ctx.fillStyle='rgba(255,255,255,0.82)';ctx.beginPath();ctx.arc(w*0.72,h*0.3,Math.min(w,h)*0.16,0,Math.PI*2);ctx.fill();",
    `ctx.fillStyle='${accent}';ctx.beginPath();ctx.moveTo(0,h);ctx.lineTo(w*0.38,h*0.44);ctx.lineTo(w*0.68,h);ctx.closePath();ctx.fill();`,
    "ctx.fillStyle='rgba(255,255,255,0.35)';ctx.fillRect(w*0.08,h*0.12,w*0.28,h*0.09);",
  ].join("");
  await paint("pick.png", "image/png", 160, 120, undefined, gradient("#ff6b6b", "#ffb347", "rgba(80,20,20,.45)"));
  await paint("paste.png", "image/png", 150, 110, undefined, gradient("#8e54e9", "#4776e6", "rgba(30,10,70,.45)"));
  await paint("drop.jpg", "image/jpeg", 180, 120, 0.9, gradient("#00c6ff", "#0072ff", "rgba(0,30,80,.5)"));
  await paint("extra1.webp", "image/webp", 160, 120, 0.9, gradient("#11998e", "#38ef7d", "rgba(0,50,20,.4)"));
  await paint("extra2.png", "image/png", 140, 100, undefined, gradient("#f7971e", "#ffd200", "rgba(80,50,0,.35)"));
  await paint("extra3.jpg", "image/jpeg", 160, 120, 0.9, gradient("#00b4db", "#0083b0", "rgba(0,40,60,.45)"));
await paint("extra4.webp", "image/webp", 150, 110, 0.9, gradient("#ee9ca7", "#ffdde1", "rgba(90,20,40,.3)"));
await paint("extra5.png", "image/png", 155, 115, undefined, gradient("#43cea2", "#185a9d", "rgba(10,50,70,.35)"));
  await paint("mobile2.png", "image/png", 200, 140, undefined, gradient("#f6d365", "#fda085", "rgba(100,50,0,.35)"));
  await paint("mobile3.webp", "image/webp", 180, 120, 0.9, gradient("#a18cd1", "#fbc2eb", "rgba(60,20,90,.4)"));
  fixtures["tiny.gif"] = { size: 0, mime: "image/gif", buffer: Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64") };
  await writeFile(join(fixtureDir, "tiny.gif"), fixtures["tiny.gif"].buffer);
  fixtures["tiny.gif"].size = fixtures["tiny.gif"].buffer.length;

  // 真实高噪声大图：原始文件超过桌面 2.5 MiB base64 预算，只能靠帧内 canvas 限边/降质压到预算内。
  const noiseSource = [
    "const g=ctx.createLinearGradient(0,0,w,h);g.addColorStop(0,'#314a7a');g.addColorStop(1,'#b86b4b');ctx.fillStyle=g;ctx.fillRect(0,0,w,h);",
    "const img=ctx.createImageData(w,h);let seed=0x12345678;const total=w*h;",
    "for(let p=0;p<total;p+=1){seed=(Math.imul(seed,1664525)+1013904223)>>>0;const r=seed>>>24;seed=(Math.imul(seed,1664525)+1013904223)>>>0;const gg=seed>>>24;seed=(Math.imul(seed,1664525)+1013904223)>>>0;const b=seed>>>24;const x=p%w,y=(p/w)|0;const i=p*4;img.data[i]=(r*0.62+x/w*85+25)&255;img.data[i+1]=(gg*0.52+y/h*95+22)&255;img.data[i+2]=(b*0.6+70)&255;img.data[i+3]=255;}",
    "ctx.putImageData(img,0,0);",
  ].join("");
  for (const [width, height, quality] of [[2400, 1800, 0.97], [2800, 2100, 0.98], [3000, 2250, 0.99]]) {
    await paint("large-photo.jpg", "image/jpeg", width, height, quality, noiseSource);
    if (fixtures["large-photo.jpg"].size > 2.1 * 1024 * 1024) break;
  }
  assert.ok(fixtures["large-photo.jpg"].size > 2.1 * 1024 * 1024, "生成的 large-photo.jpg 必须大于桌面 2.5 MiB base64 等效原始上限");
  assert.equal(fixtures["large-photo.jpg"].mime, "image/jpeg");
  assert.ok(fixtures["large-photo.jpg"].buffer[0] === 0xff && fixtures["large-photo.jpg"].buffer[1] === 0xd8, "大图必须是真实 JPEG");

  const broken = Buffer.from("this is definitely not a PNG raster image", "utf8");
  await writeFile(join(fixtureDir, "broken.png"), broken);
  fixtures["broken.png"] = { size: broken.length, mime: "image/png", buffer: broken };

  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "utf8");
  await writeFile(join(fixtureDir, "unsupported.svg"), svg);
  fixtures["unsupported.svg"] = { size: svg.length, mime: "image/svg+xml", buffer: svg };

  const oversize = Buffer.alloc(33 * 1024 * 1024, 0x41);
  await writeFile(join(fixtureDir, "oversize.jpg"), oversize);
  fixtures["oversize.jpg"] = { size: oversize.length, mime: "image/jpeg", buffer: oversize };
  await gen.close();
}

const fixtures = {};
await generateFixtures();
console.log(`# fixtures: ${Object.entries(fixtures).map(([name, info]) => `${name}=${info.size}B/${info.mime}`).join(", ")}`);
const fixturePath = (name) => join(fixtureDir, name);

const themes = { light: lightTheme, dark: darkTheme };
const expectedRgb = (hex) => {
  const [r, g, b] = hexToRgb(hex);
  return `rgb(${r}, ${g}, ${b})`;
};

async function openPage(options) {
  const { viewport, mode, platform = "web", compact = false, isMobile = false, hasTouch = false } = options;
  const context = await browser.newContext({
    viewport,
    ...(isMobile ? { isMobile: true, hasTouch: true } : {}),
    ...(hasTouch && !isMobile ? { hasTouch: true } : {}),
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.stack ?? error.message}`));
  page.on("console", (msg) => { if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`); });
  await page.goto(`${url}?mode=${mode}&platform=${platform}${compact ? "&compact=1" : ""}`);
  await page.waitForSelector('[data-testid="host-page"]');
  await page.waitForFunction(() => Boolean(window.__QA_FIXTURE__?.controller));
  return { context, page, errors };
}

const snap = (page) => page.evaluate(() => window.__QA_FIXTURE__.snapshot());
const waitItems = (page, count, timeout) => page.waitForFunction((expected) => window.__QA_FIXTURE__?.controller?.items?.length === expected, count, timeout ? { timeout } : undefined);
const waitNotice = (page, text) => page.waitForFunction((expected) => window.__QA_FIXTURE__?.controller?.notice?.text === expected, text);
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

async function chooseFiles(page, names) {
  const paths = names.map(fixturePath);
  const chooserPromise = page.waitForEvent("filechooser");
  await page.locator('[data-testid="qa-image-add-button"]').click();
  const chooser = await chooserPromise;
  await chooser.setFiles(paths);
}

async function pasteFile(page, name) {
  const info = fixtures[name];
  return page.evaluate(async ({ name: fileName, mime, base64 }) => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    const file = new File([bytes], fileName, { type: mime });
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    const target = document.querySelector('[data-testid="host-composer-input"]');
    target.focus();
    let event;
    try {
      event = new ClipboardEvent("paste", { clipboardData: dataTransfer, bubbles: true, cancelable: true });
    } catch { event = null; }
    if (!event || !event.clipboardData) {
      event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: dataTransfer });
    }
    const dispatchResult = target.dispatchEvent(event);
    return { defaultPrevented: event.defaultPrevented, dispatchResult, files: dataTransfer.files.length };
  }, { name, mime: info.mime, base64: info.buffer.toString("base64") });
}

async function pastePlainText(page, text) {
  return page.evaluate((value) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData("text/plain", value);
    const target = document.querySelector('[data-testid="host-composer-input"]');
    target.focus();
    const event = new ClipboardEvent("paste", { clipboardData: dataTransfer, bubbles: true, cancelable: true });
    const dispatchResult = target.dispatchEvent(event);
    return { defaultPrevented: event.defaultPrevented, dispatchResult, files: dataTransfer.files.length };
  }, text);
}

async function dropFile(page, name) {
  const info = fixtures[name];
  return page.evaluate(({ fileName, mime, base64 }) => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    const file = new File([bytes], fileName, { type: mime });
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    const target = document.querySelector('[data-testid="host-composer-input"]');
    const over = new DragEvent("dragover", { dataTransfer, bubbles: true, cancelable: true });
    target.dispatchEvent(over);
    const drop = new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true });
    target.dispatchEvent(drop);
    return { types: Array.from(dataTransfer.types), dragOverPrevented: over.defaultPrevented, dropPrevented: drop.defaultPrevented };
  }, { fileName: name, mime: info.mime, base64: info.buffer.toString("base64") });
}

async function dropPlainText(page, text) {
  return page.evaluate((value) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData("text/plain", value);
    const target = document.querySelector('[data-testid="host-composer-input"]');
    const over = new DragEvent("dragover", { dataTransfer, bubbles: true, cancelable: true });
    target.dispatchEvent(over);
    const drop = new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true });
    target.dispatchEvent(drop);
    return { dragOverPrevented: over.defaultPrevented, dropPrevented: drop.defaultPrevented };
  }, text);
}

async function barContrast(page) {
  return page.evaluate(() => {
    function parseColor(value) {
      if (!value) return null;
      const match = String(value).match(/rgba?\(([^)]+)\)/i);
      if (!match) return null;
      const parts = match[1].split(/[,\s/]+/).filter(Boolean).map(Number);
      if (parts.length < 3 || parts.slice(0, 3).some((part) => !Number.isFinite(part))) return null;
      const alpha = parts.length > 3 ? parts[3] : 1;
      if (alpha === 0) return null;
      return [parts[0], parts[1], parts[2]];
    }
    function luminance(rgb) {
      const f = (value) => { const v = value / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
    }
    function ratio(a, b) { const l1 = luminance(a); const l2 = luminance(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); }
    function effectiveBg(el) {
      let node = el;
      while (node && node.nodeType === 1) {
        const bg = parseColor(getComputedStyle(node).backgroundColor);
        if (bg) return bg;
        node = node.parentElement;
      }
      return [255, 255, 255];
    }
    const bar = document.querySelector('[data-testid="qa-image-attach-bar"]');
    if (!bar) return { missing: true, texts: [], icon: null };
    const walker = document.createTreeWalker(bar, NodeFilter.SHOW_TEXT);
    const texts = [];
    let node;
    while ((node = walker.nextNode())) {
      const text = node.textContent.trim();
      if (!text) continue;
      const el = node.parentElement;
      const cs = getComputedStyle(el);
      const fg = parseColor(cs.color);
      const bg = effectiveBg(el);
      if (!fg) continue;
      texts.push({
        text, fg: cs.color, bg: `rgb(${bg.join(", ")})`, fontSize: cs.fontSize, fontWeight: cs.fontWeight,
        ratio: Math.round(ratio(fg, bg) * 100) / 100,
      });
    }
    const icon = bar.querySelector('svg[data-icon="ImagePlus"]');
    let iconInfo = null;
    if (icon) {
      const cs = getComputedStyle(icon);
      const fg = parseColor(cs.stroke) || parseColor(icon.getAttribute("stroke"));
      const bg = effectiveBg(icon.parentElement);
      if (fg) iconInfo = { stroke: cs.stroke || icon.getAttribute("stroke"), bg: `rgb(${bg.join(", ")})`, ratio: Math.round(ratio(fg, bg) * 100) / 100 };
    }
    const button = bar.querySelector('[data-testid="qa-image-add-button"]');
    return {
      missing: false,
      texts,
      icon: iconInfo,
      addButtonBg: button ? getComputedStyle(button).backgroundColor : null,
      pageBg: getComputedStyle(document.querySelector('[data-testid="host-page"]')).backgroundColor,
      metaText: document.querySelector('[data-testid="host-meta"]')?.textContent ?? "",
    };
  });
}

function assertContrast(info, theme, mode, contextLabel) {
  assert.equal(info.missing, false, `${contextLabel}: bar missing`);
  // v0.8.12 Plan A：Web 选图入口改为纯图标按钮（无「添加图片」文字）；空条允许零文本，但必须有可读图标或提示文字。
  assert.ok(info.texts.length > 0 || info.icon, `${contextLabel}: neither text nor icon found in bar`);
  for (const text of info.texts) {
    assert.ok(text.ratio >= 4.5, `${contextLabel} ${mode} 文本 ${JSON.stringify(text.text)} 对比度 ${text.ratio} < 4.5 (${text.fg} on ${text.bg})`);
  }
  if (info.icon) assert.ok(info.icon.ratio >= 4.5, `${contextLabel} ${mode} 图标对比度 ${info.icon.ratio} < 4.5 (${info.icon.stroke} on ${info.icon.bg})`);
  assert.equal(info.pageBg, expectedRgb(theme.colors.surface0), `${contextLabel} ${mode} 页面底色应来自主题 surface0`);
  // v0.8.12 Plan A：选图按钮不再是 accent 深色大方块，而是与输入框同底色的 surface0 轻量图标。
  if (info.addButtonBg) assert.equal(info.addButtonBg, expectedRgb(theme.colors.surface0), `${contextLabel} ${mode} 添加按钮底色应来自主题 surface0（非 accent）`);
  if (info.addButtonBg) assert.notEqual(info.addButtonBg, expectedRgb(theme.colors.accent));
  return info;
}

async function horizontalInfo(page) {
  return page.evaluate(() => {
    const scroll = document.querySelector('[data-testid="qa-image-thumb-scroll"]');
    if (!scroll) return null;
    const thumbs = Array.from(scroll.querySelectorAll('[data-testid^="qa-image-thumb-"]')).filter((el) => el !== scroll);
    const tops = thumbs.map((el) => Math.round(el.getBoundingClientRect().top * 100) / 100);
    const before = scroll.scrollLeft;
    scroll.scrollLeft = 72;
    const after = scroll.scrollLeft;
    const scrollHeight = scroll.scrollHeight;
    const clientHeight = scroll.clientHeight;
    scroll.scrollLeft = 0;
    return {
      clientWidth: scroll.clientWidth, scrollWidth: scroll.scrollWidth, scrollHeight, clientHeight,
      count: thumbs.length, tops, scrollLeftBefore: before, scrollLeftAfter: after,
      orientation: scroll.getAttribute("data-orientation"),
    };
  });
}

function assertHorizontal(info, expectedCount, label) {
  assert.ok(info, `${label}: 缩略图 ScrollView 不存在`);
  assert.equal(info.count, expectedCount, `${label}: 缩略图数量`);
  assert.equal(info.orientation, "horizontal", `${label}: 必须为横向 ScrollView`);
  assert.ok(info.tops.every((top) => Math.abs(top - info.tops[0]) <= 1), `${label}: 缩略图不在同一行 tops=${JSON.stringify(info.tops)}`);
  // v0.8.12 紧凑 48px 缩略图：内容超出容器时必须真实横向滚动；桌面宽容器 9 张恰好全部放下时允许不溢出（无需无意义滚动）。
  if (info.scrollWidth > info.clientWidth + 1) {
    assert.ok(info.scrollLeftAfter > 0, `${label}: 应能实际横向滚动 scrollLeft=${info.scrollLeftAfter}`);
    return `count=${info.count} scrollWidth=${info.scrollWidth}>clientWidth=${info.clientWidth} scrollLeft=${info.scrollLeftAfter} singleRow=true`;
  }
  assert.ok(info.count >= 1 && info.scrollWidth <= info.clientWidth + 1, `${label}: 内容可完整放下 scrollWidth=${info.scrollWidth} clientWidth=${info.clientWidth}`);
  assert.equal(info.scrollLeftAfter, 0, `${label}: 无横向溢出时 scrollLeft 保持 0`);
  return `count=${info.count} scrollWidth=${info.scrollWidth}<=clientWidth=${info.clientWidth} fitsWithoutScroll singleRow=true`;
}

async function expectItemShape(snapshot, label) {
  for (const item of snapshot.items) {
    assert.equal(item.canonicalBase64, true, `${label}: ${item.fileName} 必须是纯规范 base64`);
    assert.equal(item.hasDataUrlPrefix, false, `${label}: ${item.fileName} 不得带 data URL 前缀`);
    assert.ok(item.jsonBytes <= 2621440, `${label}: ${item.fileName} 单张 JSON ${item.jsonBytes} 超过 2.5 MiB`);
    assert.ok(item.jsonBytes > 0 && item.dataLength > 0);
  }
  for (const host of snapshot.hostImages) {
    assert.deepEqual(host.keys, ["data", "mimeType"], `${label}: toHostImages 只能暴露 data/mimeType`);
    assert.equal(host.hasDataUrlPrefix, false, `${label}: 宿主载荷不得是 data URL`);
    assert.ok(host.dataLength > 0);
  }
}

async function runWebScenario(options) {
  const { tag, viewport, mode, compact, isMobile, hasTouch } = options;
  const theme = themes[mode];
  const { context, page, errors } = await openPage({ viewport, mode, platform: "web", compact, isMobile, hasTouch });
  try {
    await check(`${tag}: 初始状态与主题令牌（无图片、无提示、无硬编码底色）`, async () => {
      const s = await snap(page);
      assert.equal(s.platform, "web");
      assert.equal(s.mode, mode);
      assert.equal(s.itemCount, 0);
      assert.equal(s.notice, null);
      const info = await barContrast(page);
      assertContrast(info, theme, mode, tag);
      assert.equal(info.metaText.includes("非生产界面"), true);
      assert.equal(await page.locator('[data-testid="qa-image-add-button"]').getAttribute("aria-label"), "添加图片");
      return `items=0 background=${info.pageBg} accent=${info.addButtonBg}`;
    });

    await check(`${tag}: 选图（真实文件选择器）→ 缩略图 + 宿主 images 载荷`, async () => {
      await chooseFiles(page, ["pick.png"]);
      await waitItems(page, 1);
      const s = await snap(page);
      assert.equal(s.items[0].fileName, "pick.png");
      assert.equal(s.items[0].mimeType, "image/png");
      assert.deepEqual(s.items[0].prefix, Buffer.from(fixtures["pick.png"].buffer).toString("base64").slice(0, 12));
      assert.equal(s.hostImages.length, 1);
      await expectItemShape(s, tag);
      assert.equal(await page.locator('[data-testid^="qa-image-remove-"]').count(), 1);
      assert.equal(await page.locator('img[alt^="已选图片："]').count(), 1);
      assert.equal(await page.locator('img[alt="已选图片：pick.png"]').count(), 1);
      assert.equal(await page.locator('[data-testid^="qa-image-remove-"]').first().getAttribute("aria-label"), "移除图片：pick.png");
      return `items=1 mime=image/png dataLength=${s.items[0].dataLength} hostKeys=${s.hostImages[0].keys.join("+")}`;
    });

    await check(`${tag}: 纯文字粘贴不拦截（defaultPrevented=false，不产生图片/提示）`, async () => {
      const result = await pastePlainText(page, "纯文字粘贴不得拦截");
      assert.equal(result.defaultPrevented, false);
      assert.equal(result.dispatchResult, true);
      assert.equal(result.files, 0);
      await sleep(80);
      const s = await snap(page);
      assert.equal(s.itemCount, 1);
      assert.equal(s.notice, null);
      await page.locator('[data-testid="host-composer-input"]').fill("普通输入仍然可用");
      assert.equal((await snap(page)).textareaValue, "普通输入仍然可用");
      return "text/plain defaultPrevented=false files=0";
    });

    await check(`${tag}: Ctrl+V 图片粘贴 → 接管事件并新增缩略图`, async () => {
      const result = await pasteFile(page, "paste.png");
      assert.equal(result.defaultPrevented, true);
      assert.equal(result.files, 1);
      await waitItems(page, 2);
      const s = await snap(page);
      assert.equal(s.items[1].fileName, "paste.png");
      assert.equal(s.items[1].mimeType, "image/png");
      return `items=2 pasted=paste.png defaultPrevented=true`;
    });

    await check(`${tag}: 纯文字拖拽不拦截；拖拽图片 → 接管并新增缩略图`, async () => {
      const plain = await dropPlainText(page, "拖拽纯文字");
      assert.equal(plain.dragOverPrevented, false);
      assert.equal(plain.dropPrevented, false);
      await sleep(60);
      assert.equal((await snap(page)).itemCount, 2);
      const result = await dropFile(page, "drop.jpg");
      assert.equal(result.dragOverPrevented, true);
      assert.equal(result.dropPrevented, true);
      await waitItems(page, 3);
      const s = await snap(page);
      assert.equal(s.items[2].fileName, "drop.jpg");
      assert.equal(s.items[2].mimeType, "image/jpeg");
      return `items=3 dropped=drop.jpg dragover.preventDefault=true drop.preventDefault=true`;
    });

    await check(`${tag}: 批量选图（PNG/JPEG/WebP）去重入库、缩略图单行横向滚动`, async () => {
      await chooseFiles(page, ["extra1.webp", "extra2.png", "extra3.jpg", "extra4.webp", "mobile2.png", "mobile3.webp"]);
      await waitItems(page, 9);
      const s = await snap(page);
      assert.deepEqual(s.items.map((item) => item.mimeType), ["image/png", "image/png", "image/jpeg", "image/webp", "image/png", "image/jpeg", "image/webp", "image/png", "image/webp"]);
      await expectItemShape(s, tag);
      const horizontal = await horizontalInfo(page);
      assertHorizontal(horizontal, 9, tag);
      const info = assertContrast(await barContrast(page), theme, mode, tag);
      return `items=9 mime=PNG/JPEG/WebP ${assertHorizontal(horizontal, 9, tag)} minContrast=${Math.min(...info.texts.map((t) => t.ratio))}`;
    });

    await check(`${tag}: 逐张移除（真实点击移除按钮）→ 条目/缩略图/无障碍标签同步`, async () => {
      const before = await snap(page);
      const removed = before.items[0];
      await page.locator(`[data-testid="qa-image-remove-${removed.id}"]`).click();
      await waitItems(page, 8);
      const after = await snap(page);
      assert.equal(after.items.some((item) => item.id === removed.id), false);
      assert.equal(after.items[0].fileName, "paste.png");
      assert.equal(await page.locator(`[data-testid="qa-image-thumb-${removed.id}"]`).count(), 0);
      assert.equal(await page.locator('img[alt="已选图片：pick.png"]').count(), 0);
      return `removed=pick.png remaining=8 firstNow=${after.items[0].fileName}`;
    });

    await check(`${tag}: 重复选图去重 → info 提示（foregroundMuted），仍可继续移除`, async () => {
      await chooseFiles(page, ["drop.jpg"]);
      await waitNotice(page, "已跳过重复图片");
      const s = await snap(page);
      assert.equal(s.itemCount, 8);
      assert.deepEqual(s.notice, { text: "已跳过重复图片", tone: "info" });
      const info = assertContrast(await barContrast(page), theme, mode, tag);
      const notice = info.texts.find((text) => text.text === "已跳过重复图片");
      assert.ok(notice, "info 提示应可见");
      assert.equal(notice.fg, expectedRgb(theme.colors.foregroundMuted));
      assert.equal(notice.ratio >= 4.5, true);
      return `notice=${notice.text} tone=info ratio=${notice.ratio}`;
    });

    await check(`${tag}: 损坏图片（损坏 PNG）→ 简短中文提示，已有图片保留`, async () => {
      await chooseFiles(page, ["broken.png"]);
      await waitNotice(page, "图片无法识别，请换一张");
      const s = await snap(page);
      assert.equal(s.itemCount, 8);
      assert.deepEqual(s.notice, { text: "图片无法识别，请换一张", tone: "error" });
      const info = assertContrast(await barContrast(page), theme, mode, tag);
      const notice = info.texts.find((text) => text.text === "图片无法识别，请换一张");
      assert.ok(notice);
      assert.equal(notice.fg, expectedRgb(theme.colors.statusDanger));
      assert.equal(notice.ratio >= 4.5, true);
      assert.equal(await page.locator('[data-testid="qa-image-notice"]').getAttribute("role"), "alert");
      return `notice=${notice.text} tone=error ratio=${notice.ratio} items=8`;
    });

    await check(`${tag}: 不支持类型（SVG）→ 白名单提示，不进入列表`, async () => {
      await chooseFiles(page, ["unsupported.svg"]);
      await waitNotice(page, "仅支持 PNG、JPEG、WebP、GIF 图片");
      const s = await snap(page);
      assert.equal(s.itemCount, 8);
      assert.equal(s.notice.tone, "error");
      return `notice=${s.notice.text} items=8`;
    });

    await check(`${tag}: 超限（33 MiB 原始文件 > 2.5 MiB base64 JSON 预算）→ 简短中文提示，已有图片保留`, async () => {
      await chooseFiles(page, ["oversize.jpg"]);
      await waitNotice(page, "图片过大，单张不能超过 2.5 MB");
      const s = await snap(page);
      assert.equal(s.itemCount, 8);
      assert.deepEqual(s.notice, { text: "图片过大，单张不能超过 2.5 MB", tone: "error" });
      const info = assertContrast(await barContrast(page), theme, mode, tag);
      const notice = info.texts.find((text) => text.text === "图片过大，单张不能超过 2.5 MB");
      assert.ok(notice);
      assert.equal(notice.ratio >= 4.5, true);
      await page.screenshot({ path: join(shotsDir, `${tag}-error.png`), fullPage: true });
      return `notice=${notice.text} tone=error ratio=${notice.ratio} items=8`;
    });

    await check(`${tag}: 失败后可继续使用（再选有效图清除提示）+ 最终浅/深色截图`, async () => {
      await chooseFiles(page, ["tiny.gif"]);
      await waitItems(page, 9);
      await page.waitForFunction(() => window.__QA_FIXTURE__.controller.notice === null);
      const s = await snap(page);
      assert.equal(s.items.at(-1).fileName, "tiny.gif");
      assert.equal(s.items.at(-1).mimeType, "image/gif");
      await expectItemShape(s, tag);
      const horizontal = await horizontalInfo(page);
      assertHorizontal(horizontal, 9, tag);
      const info = assertContrast(await barContrast(page), theme, mode, tag);
      await page.screenshot({ path: join(shotsDir, `${tag}.png`), fullPage: true });
      return `items=9 last=tiny.gif minContrast=${Math.min(...info.texts.map((t) => t.ratio))} screenshot=${tag}.png`;
    });

    await check(`${tag}: S-04 满 10 张紧凑 48px 缩略图在窄容器强制溢出并真实横向滚动；逐张移除至最后一张后缩略图条彻底卸载/scrollLeft 归零`, async () => {
      // 48px 紧凑条后 9 张在部分宽容器可完整放下是合理行为；此用例真实选满产品上限第 10 张，专门覆盖“溢出才可滚”的路径。
      await chooseFiles(page, ["extra5.png"]);
      await waitItems(page, 10);
      const full = await page.evaluate(() => {
        const scroll = document.querySelector('[data-testid="qa-image-thumb-scroll"]');
        if (!scroll) return null;
        const thumbs = Array.from(scroll.querySelectorAll('[data-testid^="qa-image-thumb-"]')).filter((el) => el !== scroll);
        const rects = thumbs.map((el) => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top * 100) / 100, width: r.width, height: r.height }; });
        const before = scroll.scrollLeft;
        scroll.scrollLeft = 37;
        const afterAssign = scroll.scrollLeft;
        scroll.scrollLeft = 0;
        return { count: thumbs.length, clientWidth: scroll.clientWidth, scrollWidth: scroll.scrollWidth, clientHeight: scroll.clientHeight, rects, before, afterAssign, mayScrollX: getComputedStyle(scroll).overflowX };
      });
      assert.ok(full, "满 10 张时缩略图 ScrollView 存在");
      assert.equal(full.count, 10, "产品上限 10 张全部进入缩略图条");
      assert.ok(full.scrollWidth > full.clientWidth + 1, `10×48px 必须真实横向溢出 scrollWidth=${full.scrollWidth} clientWidth=${full.clientWidth}`);
      assert.ok(full.rects.every((r) => Math.abs(r.top - full.rects[0].top) <= 1), "10 张全部同一单行");
      assert.ok(full.rects.every((r) => Math.abs(r.width - 48) <= 1 && Math.abs(r.height - 48) <= 1), "紧凑缩略图精确 48×48");
      assert.equal(full.before, 0, "初始 scrollLeft=0");
      assert.ok(full.afterAssign > 0, `满 10 张时可真实横向滚动 scrollLeft=${full.afterAssign}`);
      // 真实用户手势：真实 Edge 鼠标横向滚轮（CDP wheel deltaX）驱动滚动位置前进，而不是只验证可编程 scrollLeft。
      const stripLoc = page.locator('[data-testid="qa-image-thumb-scroll"]');
      await stripLoc.hover();
      await page.mouse.wheel(90, 0);
      await sleep(180);
      const wheelScrolled = await stripLoc.evaluate((el) => el.scrollLeft);
      assert.ok(wheelScrolled > 0, `真实鼠标横向滚轮后 scrollLeft 必须 >0，got ${wheelScrolled}`);
      assert.equal(full.clientHeight, 48, "缩略图条高 48px");
      assert.notEqual(full.mayScrollX, "visible", "overflowX 必须可滚动");
      await page.screenshot({ path: join(shotsDir, `${tag}-s04-10-thumbs.png`), fullPage: true });
      // 从最后一张开始逐张移除，直到全部清空；最后一张移除后整个缩略图区域卸载为零占位，不留空条/占位高度。
      for (let remaining = 9; remaining >= 0; remaining -= 1) {
        await page.locator('[data-testid^="qa-image-remove-"]').last().click();
        await waitItems(page, remaining);
        if (remaining > 0) {
          const partial = await horizontalInfo(page);
          assert.equal(partial.count, remaining, `剩 ${remaining} 张时仍单行`);
          if (partial.scrollWidth <= partial.clientWidth + 1) assert.equal(partial.scrollLeftBefore, 0, "不再溢出时浏览器自动把 scrollLeft 归零");
        }
      }
      const cleared = await page.evaluate(() => ({
        scroll: document.querySelector('[data-testid="qa-image-thumb-scroll"]'),
        thumbs: document.querySelectorAll('[data-testid^="qa-image-thumb-"]').length,
        removes: document.querySelectorAll('[data-testid^="qa-image-remove-"]').length,
        addButton: Boolean(document.querySelector('[data-testid="qa-image-add-button"]')),
      }));
      assert.equal(cleared.scroll, null, "移除最后一张后横向 ScrollView 完全卸载");
      assert.equal(cleared.thumbs, 0, "移除最后一张后无任何缩略图节点");
      assert.equal(cleared.removes, 0, "无残留移除按钮/占位热区");
      assert.equal(cleared.addButton, true, "独立桌面 QaImageBar 仍保留自身选图入口（专注页 showPicker=false 的零占位由 G2 覆盖）");
      await page.screenshot({ path: join(shotsDir, `${tag}-s04-cleared.png`), fullPage: true });
      return `10 thumbs 48x48 overflow ${full.scrollWidth}>${full.clientWidth} wheelScrolled=${wheelScrolled}; cleared=true`;
    });
  } finally {
    await check(`${tag}: 桌面/Web 场景无 pageerror/console.error`, async () => {
      assert.deepEqual(errors, []);
    });
    await context.close();
  }
}

function frameInput(page) {
  return page.frameLocator('iframe[data-testid="qa-image-picker-frame"]').locator('input[type="file"]');
}

async function waitFrameEnabled(page) {
  const input = frameInput(page);
  const start = Date.now();
  while (Date.now() - start < 20000) {
    if (await input.isEnabled()) return;
    await sleep(40);
  }
  throw new Error("手机帧 input 一直处于 disabled/处理中");
}

async function runMobileScenario(mode) {
  const tag = `mobile-390-${mode}`;
  const theme = themes[mode];
  const { context, page, errors } = await openPage({ viewport: { width: 390, height: 844 }, mode, platform: "ios", isMobile: true, hasTouch: true });
  try {
    await check(`${tag}: 手机原生分支只渲染 HtmlFrame（无桌面按钮），v0.8.12 为 24x24 浅灰细线图标在 40x40 label/input 热区内（surface0 底非 accent 黑块）`, async () => {
      const s = await snap(page);
      assert.equal(s.platform, "ios");
      assert.equal(s.mode, mode);
      assert.equal(await page.locator('[data-testid="qa-image-add-button"]').count(), 0);
      const frameEl = page.locator('iframe[data-testid="qa-image-picker-frame"]');
      assert.equal(await frameEl.count(), 1);
      const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
      assert.ok(frame, "iframe frame 不存在");
      assert.match(frame.url(), /^about:srcdoc/i);
      const metrics = await frame.evaluate(() => {
        const label = document.getElementById("qa-pick");
        const svg = label?.querySelector("svg");
        const input = document.getElementById("qa-file");
        const lr = label.getBoundingClientRect();
        const sr = svg.getBoundingClientRect();
        return {
          labelW: lr.width, labelH: lr.height, svgW: sr.width, svgH: sr.height,
          inputType: input.type, inputMultiple: input.multiple, inputAccept: input.accept,
          inputAria: input.getAttribute("aria-label"), labelAria: label.getAttribute("aria-label"),
          labelBg: getComputedStyle(label).backgroundColor, labelColor: getComputedStyle(label).color, svgColor: getComputedStyle(svg).color,
          scriptFlag: typeof window.ReactNativeWebView === "undefined" && typeof window.parent.postMessage === "function",
          platformAttr: document.documentElement.dataset.paseoPlatform ?? null,
        };
      });
      assert.equal(Math.round(metrics.labelW), 40);
      assert.equal(Math.round(metrics.labelH), 40);
      assert.equal(Math.round(metrics.svgW), 24);
      assert.equal(Math.round(metrics.svgH), 24);
      assert.equal(metrics.inputType, "file");
      assert.equal(metrics.inputMultiple, true);
      assert.equal(metrics.inputAccept, "image/png,image/jpeg,image/webp,image/gif");
      assert.equal(metrics.inputAria, "添加图片");
      assert.equal(metrics.labelAria, "添加图片");
      assert.equal(metrics.labelBg, expectedRgb(theme.colors.surface0), "v0.8.12 手机帧底板必须与输入框同色 surface0，不再是 accent 深色块");
      assert.equal(metrics.labelBg === expectedRgb(theme.colors.accent), false);
      assert.equal(metrics.labelColor, expectedRgb(theme.colors.foregroundMuted), "未选图浅灰细线前景应为 foregroundMuted");
      assert.equal(metrics.svgColor, expectedRgb(theme.colors.foregroundMuted));
      const info = await barContrast(page);
      assert.equal(info.missing, false);
      assert.equal(info.texts.length, 0, "手机初始空条只有帧内图标，没有桌面按钮文字");
      assert.equal(info.pageBg, expectedRgb(theme.colors.surface0), `${tag} ${mode} 页面底色应来自主题 surface0`);
      assert.equal(await frameInput(page).isEnabled(), true);
      return `iframe=${frame.url()} label=${metrics.labelW}x${metrics.labelH} svg=${metrics.svgW}x${metrics.svgH} input=file multiple accept=4种 background=${info.pageBg}`;
    });

    await check(`${tag}: 帧内真实执行 canvas 限边压缩并逐张回传（大照片 + PNG + WebP）`, async () => {
      const paths = ["large-photo.jpg", "mobile2.png", "mobile3.webp"].map(fixturePath);
      await frameInput(page).setInputFiles(paths);
      await waitItems(page, 3, 45000);
      await waitFrameEnabled(page);
      const s = await snap(page);
      assert.deepEqual(s.items.map((item) => item.fileName), ["large-photo.jpg", "mobile2.png", "mobile3.webp"]);
      assert.equal(s.notice, null);
      await expectItemShape(s, tag);
      const large = s.items[0];
      assert.equal(large.mimeType, "image/jpeg");
      assert.ok(large.jsonBytes <= s.limits.maxJsonBytes, `压缩后 JSON ${large.jsonBytes} 应 <= ${s.limits.maxJsonBytes}`);
      assert.ok(fixtures["large-photo.jpg"].size > 2.1 * 1024 * 1024, "原始大图应大于桌面预算");
      const decoded = await page.evaluate(async () => {
        const item = window.__QA_FIXTURE__.controller.items[0];
        const img = new Image();
        const dims = await new Promise((resolveDims, rejectDims) => {
          img.onload = () => resolveDims({ width: img.naturalWidth, height: img.naturalHeight });
          img.onerror = () => rejectDims(new Error("compressed output not decodable"));
          img.src = `data:${item.mimeType};base64,${item.data}`;
        });
        const host = window.__QA_FIXTURE__.hostImages();
        return { dims, hostFirstKeys: Object.keys(host[0]).sort(), hostFirstDataSameLength: host[0].data.length === item.data.length, hostFirstMime: host[0].mimeType };
      });
      assert.ok(Math.max(decoded.dims.width, decoded.dims.height) <= 1600, `压缩后最长边 ${Math.max(decoded.dims.width, decoded.dims.height)} 应 <= 1600`);
      assert.ok(decoded.dims.width > 0 && decoded.dims.height > 0);
      assert.deepEqual(decoded.hostFirstKeys, ["data", "mimeType"]);
      assert.equal(decoded.hostFirstDataSameLength, true);
      assert.equal(decoded.hostFirstMime, "image/jpeg");
      return `items=3 sourceLarge=${fixtures["large-photo.jpg"].size}B compressed=${large.dataLength}B base64JSON=${large.jsonBytes}B <= ${s.limits.maxJsonBytes} decoded=${decoded.dims.width}x${decoded.dims.height} mime=${large.mimeType}`;
    });

    await check(`${tag}: 继续帧内选小图（PNG/JPEG/WebP）→ 390px 单行横向滚动 + 深浅色令牌对比度`, async () => {
      const paths = ["pick.png", "paste.png", "drop.jpg", "extra1.webp"].map(fixturePath);
      await frameInput(page).setInputFiles(paths);
      await waitItems(page, 7, 30000);
      await waitFrameEnabled(page);
      const s = await snap(page);
      assert.equal(s.notice, null);
      await expectItemShape(s, tag);
      const horizontal = await horizontalInfo(page);
      const summary = assertHorizontal(horizontal, 7, tag);
      const info = assertContrast(await barContrast(page), theme, mode, tag);
      await page.screenshot({ path: join(shotsDir, `${tag}.png`), fullPage: true });
      return `items=7 mimes=${s.items.map((item) => item.mimeType.replace("image/", "")).join("/")} ${summary} minContrast=${Math.min(...info.texts.map((t) => t.ratio))} screenshot=${tag}.png`;
    });

    await check(`${tag}: 手机端点击移除按钮（原生缩略图条）`, async () => {
      const before = await snap(page);
      const removed = before.items[1];
      await page.locator(`[data-testid="qa-image-remove-${removed.id}"]`).click();
      await waitItems(page, 6);
      const after = await snap(page);
      assert.equal(after.items.some((item) => item.id === removed.id), false);
      assert.equal(await page.locator(`[data-testid="qa-image-thumb-${removed.id}"]`).count(), 0);
      return `removed=${removed.fileName} remaining=${after.items.length}`;
    });

    await check(`${tag}: 重复图片（再次选同一 PNG，帧内重编码结果一致）→ info 提示`, async () => {
      await frameInput(page).setInputFiles([fixturePath("pick.png")]);
      await waitNotice(page, "已跳过重复图片");
      await waitFrameEnabled(page);
      const s = await snap(page);
      assert.equal(s.items.length, 6);
      const info = assertContrast(await barContrast(page), theme, mode, tag);
      const notice = info.texts.find((text) => text.text === "已跳过重复图片");
      assert.ok(notice);
      assert.equal(notice.fg, expectedRgb(theme.colors.foregroundMuted));
      return `notice=${notice.text} tone=info ratio=${notice.ratio} items=6`;
    });

    await check(`${tag}: 帧内解码失败（损坏 PNG）→ 回传 decode_failed → 中文提示且已有图片保留`, async () => {
      await frameInput(page).setInputFiles([fixturePath("broken.png")]);
      await waitNotice(page, "图片无法识别，请换一张");
      await waitFrameEnabled(page);
      const s = await snap(page);
      assert.equal(s.items.length, 6);
      assert.deepEqual(s.notice, { text: "图片无法识别，请换一张", tone: "error" });
      const info = assertContrast(await barContrast(page), theme, mode, tag);
      const notice = info.texts.find((text) => text.text === "图片无法识别，请换一张");
      assert.ok(notice);
      assert.equal(notice.fg, expectedRgb(theme.colors.statusDanger));
      assert.equal(notice.ratio >= 4.5, true);
      return `notice=${notice.text} tone=error ratio=${notice.ratio} items=6`;
    });

    await check(`${tag}: 帧内不支持类型（SVG）→ 中文白名单提示`, async () => {
      await frameInput(page).setInputFiles([fixturePath("unsupported.svg")]);
      await waitNotice(page, "仅支持 PNG、JPEG、WebP、GIF 图片");
      await waitFrameEnabled(page);
      const s = await snap(page);
      assert.equal(s.items.length, 6);
      assert.equal(s.notice.tone, "error");
      return `notice=${s.notice.text} items=6`;
    });

    await check(`${tag}: 超限（33 MiB 原始文件 > 32 MiB 帧内预检）→ 中文提示，未解码/未入库`, async () => {
      await frameInput(page).setInputFiles([fixturePath("oversize.jpg")]);
      await waitNotice(page, "图片过大，无法添加");
      await waitFrameEnabled(page);
      const s = await snap(page);
      assert.equal(s.items.length, 6);
      assert.deepEqual(s.notice, { text: "图片过大，无法添加", tone: "error" });
      const info = assertContrast(await barContrast(page), theme, mode, tag);
      const notice = info.texts.find((text) => text.text === "图片过大，无法添加");
      assert.ok(notice);
      assert.equal(notice.ratio >= 4.5, true);
      await page.screenshot({ path: join(shotsDir, `${tag}-notice.png`), fullPage: true });
      return `notice=${notice.text} tone=error ratio=${notice.ratio} items=6`;
    });

    await check(`${tag}: 取消选择 → 帧内 cancel 事件回传 → 静默无「已取消选择图片」提示、已有图片与先前真实错误提示保持原样`, async () => {
      const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
      assert.ok(frame);
      // 真实 Chromium 原生 input[type=file] 的 cancel 事件；旧 WebView/iOS 是否派发列入真机待验。
      const before = await snap(page);
      await frameInput(page).evaluate((el) => { el.dispatchEvent(new Event("cancel", { bubbles: true })); });
      await sleep(180);
      const s = await snap(page);
      // v0.8.12：取消选图绝不产生「已取消选择图片」废话提示；此前的真实超限错误保持原样。
      assert.notEqual(s.notice?.text, "已取消选择图片");
      assert.deepEqual(s.notice, before.notice);
      assert.equal(s.items.length, 6);
      assert.equal(s.messages.cancel !== undefined, true);
      const bodyText = await page.evaluate(() => document.body.innerText ?? "");
      assert.equal(bodyText.includes("已取消选择图片"), false);
      const info = assertContrast(await barContrast(page), theme, mode, tag);
      assert.equal(info.texts.some((text) => text.text.includes("已取消")), false);
      return `silent cancel: notice kept=${JSON.stringify(s.notice)} items=${s.items.length}`;
    });

    await check(`${tag}: 来源/结构/大小校验：错误 token 忽略、非本帧来源忽略、畸形结构中文报错且不入库`, async () => {
      const before = await snap(page);
      const token = before.frameToken;
      const sample = await page.evaluate(() => window.__QA_FIXTURE__.controller.items.find((item) => item.fileName === "pick.png").data);
      assert.ok(token.length >= 16 && sample.length > 0);
      const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
      assert.ok(frame);
      // 1) 本帧发出但 token 不对：生产解析器 ignore。
      await frame.evaluate(({ wrongToken, data }) => {
        window.parent.postMessage({ v: 1, token: wrongToken, type: "image", name: "wrong-token.png", mimeType: "image/png", data }, "*");
      }, { wrongToken: `${token}-forged`, data: sample });
      await sleep(180);
      let s = await snap(page);
      assert.equal(s.items.length, before.items.length);
      assert.deepEqual(s.notice, before.notice);
      // 2) 父窗口伪造（非 iframe.contentWindow 来源）：HtmlFrame 替身按 source 丢弃。
      await page.evaluate(({ realToken, data }) => {
        window.postMessage({ v: 1, token: realToken, type: "image", name: "wrong-source.png", mimeType: "image/png", data }, "*");
      }, { realToken: token, data: sample });
      await sleep(180);
      s = await snap(page);
      assert.equal(s.items.length, before.items.length);
      assert.deepEqual(s.notice, before.notice);
      // 3) 本帧 + 正确 token 但结构非法（data URL 前缀）：解析器拒绝并中文提示。
      await frame.evaluate(({ realToken, data }) => {
        window.parent.postMessage({ v: 1, token: realToken, type: "image", name: "bad-shape.png", mimeType: "image/png", data: `data:image/png;base64,${data}` }, "*");
      }, { realToken: token, data: sample });
      await waitNotice(page, "图片选择返回异常，请重试");
      s = await snap(page);
      assert.equal(s.items.length, before.items.length);
      assert.deepEqual(s.notice, { text: "图片选择返回异常，请重试", tone: "error" });
      return `wrongToken=ignored wrongSource=ignored malformed=invalidNotice items=${s.items.length}`;
    });
  } finally {
    await check(`${tag}: 手机场景无 pageerror/console.error`, async () => {
      assert.deepEqual(errors, []);
    });
    await context.close();
  }
}

try {
  console.log("# mode=web desktop 1280x900 light");
  await runWebScenario({ tag: "desktop-1280-light", viewport: { width: 1280, height: 900 }, mode: "light", compact: false, isMobile: false, hasTouch: false });
  console.log("# mode=web desktop 1280x900 dark");
  await runWebScenario({ tag: "desktop-1280-dark", viewport: { width: 1280, height: 900 }, mode: "dark", compact: false, isMobile: false, hasTouch: false });
  console.log("# mode=web narrow 390x844 light");
  await runWebScenario({ tag: "web-390-light", viewport: { width: 390, height: 844 }, mode: "light", compact: true, isMobile: true, hasTouch: true });
  console.log("# mode=web narrow 390x844 dark");
  await runWebScenario({ tag: "web-390-dark", viewport: { width: 390, height: 844 }, mode: "dark", compact: true, isMobile: true, hasTouch: true });
  console.log("# mode=mobile (Platform.OS=ios) 390x844 light");
  await runMobileScenario("light");
  console.log("# mode=mobile (Platform.OS=ios) 390x844 dark");
  await runMobileScenario("dark");
} finally {
  await browser.close();
  await new Promise((resolveClose) => server.close(resolveClose));
  try { await rm(fixtureDir, { recursive: true, force: true }); } catch { /* best effort */ }
  await writeFile(join(evidenceRoot, "summary.json"), JSON.stringify({
    stage: "R185 phase 1",
    channel,
    browserVersion,
    generatedAt: new Date().toISOString(),
    pass: passCount,
    fail: failures.length,
    checks,
  }, null, 2) + "\n");
}
console.log(`\n# R185 browser summary: PASS=${passCount} FAIL=${failures.length}`);
if (failures.length > 0) {
  for (const failure of failures) console.error(`  - ${failure.name}`);
  process.exitCode = 1;
}
