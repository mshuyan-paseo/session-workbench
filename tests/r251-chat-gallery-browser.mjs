import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';

/** R251 real-Edge harness: production ChatImageStrip -> ChatGalleryLightbox -> QaImageLightbox across multi-turn gallery items. */
const root = process.cwd();
const built = await build({
  entryPoints: ['tests/r251-chat-gallery-fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline', absWorkingDir: root,
  plugins: [{ name: 'r251-host', setup(b) {
    b.onResolve({ filter: /^(react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'r251' }));
    b.onLoad({ filter: /.*/, namespace: 'r251' }, async () => ({ contents: await readFile('tests/r251-chat-gallery-host.jsx', 'utf8'), loader: 'jsx', resolveDir: root }));
  } }],
});
const js = built.outputFiles[0].text;
const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:0}#r251-root{width:100%;box-sizing:border-box}[data-pe="box-none"]{pointer-events:none!important}[data-pe="box-none"]>*{pointer-events:auto!important}</style></head><body><div id="r251-root"></div><script src="/bundle.js"></script></body></html>';
const server = createServer((req, res) => {
  if (req.url === '/bundle.js') { res.setHeader('Content-Type', 'text/javascript; charset=utf-8'); res.end(js); return; }
  res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.R251_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-r251-edge');
await mkdir(evidenceDir, { recursive: true });
const browser = await launchHeadlessChromium();
let count = 0; const failures = [];
async function check(name, fn) { try { await fn(); console.log(`PASS ${++count}: ${name}`); } catch (e) { failures.push(name); console.error(`FAIL: ${name}: ${String(e?.message || e).slice(0, 1200)}`); } }

const images = [];
for (const f of ['login-draft.png', 'dashboard-draft.png', 'mobile-confirm-draft.png']) images.push((await readFile(resolve(root, 'tests/fixtures/r208', f))).toString('base64'));
const theme = { name: 'Apple Grouped Frost', appearance: 'light', colors: { surface0: '#f5f6f8', surface1: '#ffffff', surface2: '#f0f2f5', surface3: '#e1e5eb', surface4: '#cbd1dc', border: '#e4e7ec', foreground: '#171a1f', foregroundMuted: '#666d7a', accent: '#1f2937', accentForeground: '#ffffff', danger: '#b42318', success: '#177245', warning: '#9a6700' }, fontSize: { sm: 12, base: 14, lg: 16 } };
const items = [
  { kind: 'assistant', messageId: 'm1', index: 0, alt: '第一轮·登录页', fileName: 'login.png' },
  { kind: 'assistant', messageId: 'm1', index: 1, alt: '第一轮·工作台', fileName: 'dashboard.png' },
  { kind: 'user', messageId: 'u1', imageId: 'ui-1', index: 0, alt: '第二轮·我的图片', fileName: 'mine.png' },
  { kind: 'assistant', messageId: 'm2', index: 0, alt: '第三轮·当前图一', fileName: 'm2a.png' },
  { kind: 'assistant', messageId: 'm2', index: 1, alt: '第三轮·当前图二', fileName: 'm2b.png' },
];
const LIST = 'session-workbench.chat.session.images.list';
const READ = 'session-workbench.chat.session.image.read';
const OLD = 'session-workbench.chat.message.image.read';
const TEXT = '第一轮、第二轮与第三轮共五张图：\n[第三轮·当前图一](C:/稿/m2a.png)\n[第三轮·当前图二](C:/稿/m2b.png)';

const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', e => errors.push(String(e)));
page.on('console', m => { if (m.type() === 'error' && !/React does not recognize|Unknown event handler|In HTML, %s|cannot contain a nested|validateDOMNesting/.test(m.text())) errors.push(m.text()); });
await page.goto(url, { waitUntil: 'load' });
await page.evaluate(({ theme, images, items, TEXT }) => {
  window.__R251_THEME = theme; window.__R251_IMAGES = images; window.__R251_ITEMS = items; window.__R251_TEXT = TEXT;
  window.__R251_STATE = { holdList: false, userMode: 'ok' };
  window.r251Reset = () => { window.__R251_CALLS = []; window.__R251_STATE = { holdList: false, userMode: 'ok' }; window.__r251ReleaseList = null; };
  const ok = b64 => ({ ok: true, mime: 'image/png', byteLength: Math.floor(b64.length * 3 / 4), base64: b64 });
  const LIST_NAME = 'session-workbench.chat.session.images.list';
  const READ_NAME = 'session-workbench.chat.session.image.read';
  const OLD_NAME = 'session-workbench.chat.message.image.read';
  window.__r251Respond = async (name, input) => {
    if (name === LIST_NAME) {
      if (window.__R251_STATE.holdList) return await new Promise(resolve => { window.__r251ReleaseList = () => resolve({ ok: true, items: window.__R251_ITEMS, truncated: false }); });
      return { ok: true, items: window.__R251_ITEMS, truncated: false };
    }
    if (name === OLD_NAME) {
      const base = input.messageId === 'm2' && input.index === 0 ? window.__R251_IMAGES[1] : window.__R251_IMAGES[0];
      return ok(base);
    }
    if (name === READ_NAME) {
      if (input.kind === 'user') {
        if (window.__R251_STATE.userMode === 'loading') return await new Promise(() => {});
        if (window.__R251_STATE.userMode === 'error') return { ok: false, code: 'TOO_LARGE' };
        return ok(window.__R251_IMAGES[2]);
      }
      if (input.locator === 'm1' && input.index === 0) return ok(window.__R251_IMAGES[0]);
      if (input.locator === 'm1' && input.index === 1) return ok(window.__R251_IMAGES[1]);
      if (input.locator === 'm2' && input.index === 0) return ok(window.__R251_IMAGES[1]);
      return ok(window.__R251_IMAGES[0]);
    }
    return { ok: false, code: 'NOT_FOUND' };
  };
}, { theme, images, items, TEXT });

const mount = async ({ width = 1280, height = 800, messageId = 'm2', text = TEXT, compact } = {}) => {
  await page.setViewportSize({ width, height });
  await page.evaluate(() => window.r251Reset());
  await page.evaluate(() => window.__r251ResetImageCache?.());
  await page.evaluate(({ theme, messageId, text, compact }) => {
    document.body.innerHTML = '<div id="r251-root"></div>';
    const el = document.getElementById('r251-root');
    el.style.cssText = `width:${window.innerWidth}px;padding:24px 16px;box-sizing:border-box;background:#f5f6f8;`;
    window.__r251Mount({ agentId: 'a1', messageId, hostId: 'h1', theme, text, ...(compact === undefined ? {} : { compact }), layout: { compact: !!compact, platform: 'web' } });
  }, { theme, messageId, text, compact });
  await page.waitForSelector('[data-testid="chat-image-strip-item-0"] img');
};
const openTile = async index => {
  await page.locator(`[data-testid="chat-image-strip-item-${index}"]`).click();
  await page.waitForSelector('[data-testid="qa-image-lightbox"]');
};
const waitCounter = async text => { await page.waitForFunction(t => document.querySelector('[data-testid="qa-image-lightbox-counter-text"]')?.textContent === t, text, { timeout: 4000 }); };
const waitCaption = async text => { await page.waitForFunction(t => document.querySelector('[data-testid="qa-image-lightbox-caption"]')?.textContent === t, text, { timeout: 4000 }); };
const waitNoLoading = async () => { await page.waitForFunction(() => !document.querySelector('[data-testid="qa-image-lightbox-loading"]'), null, { timeout: 4000 }); };
const currentImage = async () => await page.evaluate(() => {
  const img = document.querySelector('[data-testid="qa-image-lightbox-surface"] img');
  return img ? { alt: img.getAttribute('alt'), src: img.src, complete: img.complete, naturalWidth: img.naturalWidth } : null;
});
const imageMatches = async expectedBase64 => await page.evaluate(async b64 => {
  const img = document.querySelector('[data-testid="qa-image-lightbox-surface"] img');
  if (!img || !img.src) return { ok: false, reason: 'no img' };
  try {
    const res = await fetch(img.src);
    const buf = new Uint8Array(await res.arrayBuffer());
    let binary = '';
    for (let i = 0; i < buf.length; i += 0x8000) binary += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return { ok: btoa(binary) === b64, len: buf.length, alt: img.getAttribute('alt') };
  } catch (e) { return { ok: false, reason: String(e) }; }
}, expectedBase64);
const readCalls = async () => await page.evaluate(() => (window.__R251_CALLS || []).filter(c => c.name === 'session-workbench.chat.session.image.read').map(c => c.input));
const allCalls = async name => await page.evaluate(n => (window.__R251_CALLS || []).filter(c => c.name === n).map(c => c.input), name);
const drag = async (fromX, fromY, toX, toY) => {
  await page.mouse.move(fromX, fromY);
  await page.mouse.down();
  await page.mouse.move(toX, toY, { steps: 10 });
  await page.mouse.up();
};

await check('R251-EDGE-CROSS-TURN-OPEN 跨多轮整场相册：点击零延迟开图→清单定位5/5→按钮/键盘逐张切到更早多轮图，仅按需预载不批量拉全', async () => {
  await mount();
  await page.evaluate(() => { window.__R251_STATE.holdList = true; });
  await openTile(1);
  // 清单尚未返回：立即显示零延迟打开的当前图，单图无计数胶囊。
  const before = await page.evaluate(() => ({
    caption: document.querySelector('[data-testid="qa-image-lightbox-caption"]')?.textContent,
    counter: !!document.querySelector('[data-testid="qa-image-lightbox-counter"]'),
  }));
  assert.equal(before.caption, '第三轮·当前图二', '清单返回前保持单图既有 alt 标题，零延迟显示当前图');
  assert.equal(before.counter, false);
  assert.equal((await currentImage()).alt, '第三轮·当前图二');
  assert.match((await currentImage()).src, /^blob:/);
  await page.evaluate(() => window.__r251ReleaseList());
  await waitCounter('5 / 5');
  assert.equal(await page.locator('[data-testid="qa-image-lightbox-source-hint"]').innerText(), 'AI 附图');
  assert.equal(await page.locator('[data-testid="qa-image-lightbox-next"]').getAttribute('aria-disabled'), 'true');
  assert.equal(await page.locator('[data-testid="qa-image-lightbox-prev"]').getAttribute('aria-disabled'), null);
  // R256 / REQ-124：±2 预载——末张（5/5）只预载 index2 用户图与 index3（m2 idx0 已由附图条缓存命中），仍绝不批量拉全。
  await page.waitForFunction(() => (window.__R251_CALLS || []).some(c => c.name === 'session-workbench.chat.session.image.read' && c.input.kind === 'user'));
  assert.deepEqual((await readCalls()).map(c => `${c.kind}:${c.locator}:${c.index}`), ['user:u1:0'], '±2 只预载相邻用户图，其余已由附图条缓存命中');
  // 上一张 → 索引3（当前消息第一张，同样已缓存）。
  await page.locator('[data-testid="qa-image-lightbox-prev"]').click();
  await waitCounter('4 / 5');
  await waitCaption('m2a.png');
  await waitNoLoading();
  assert.equal((await currentImage()).alt, '第三轮·当前图一');
  assert.equal((await imageMatches(images[1])).ok, true, '真实渲染图片字节应为 dashboard 夹具');
  await page.waitForFunction(() => (window.__R251_CALLS || []).some(c => c.name === 'session-workbench.chat.session.image.read' && c.input.locator === 'm1' && c.input.index === 1));
  let calls = await readCalls();
  assert.deepEqual(calls.map(c => `${c.kind}:${c.locator}:${c.index}`), ['user:u1:0', 'assistant:m1:1'], '±2 仅预载相邻用户图与下一张历史图 m1#1');
  // 再上一张 → 索引2 用户上传图（真正走新 RPC 读取）。
  await page.locator('[data-testid="qa-image-lightbox-prev"]').click();
  await waitCounter('3 / 5');
  await waitCaption('mine.png');
  await waitNoLoading();
  assert.equal((await currentImage()).alt, '第二轮·我的图片');
  assert.equal((await imageMatches(images[2])).ok, true, '用户上传图应由新 gallery read RPC 返回并经安全缓存显示');
  assert.equal(await page.locator('[data-testid="qa-image-lightbox-source-hint"]').innerText(), '我的图片');
  await page.waitForFunction(() => (window.__R251_CALLS || []).some(c => c.name === 'session-workbench.chat.session.image.read' && c.input.locator === 'm1' && c.input.index === 0));
  calls = await readCalls();
  assert.equal(calls.some(c => c.locator === 'm1' && c.index === 0), true, '±2 邻域在当前 index2 时允许预载最远的 index0');
  assert.equal(new Set(calls.map(c => `${c.kind}:${c.locator}:${c.index}`)).size <= 3, true, '仅 ±2 邻域，绝无批量全量请求');
  // 键盘 ArrowLeft 同事件全局+根去重，只切一张到索引1（第一轮工作台）；再切到索引0（第一轮登录页）。
  await page.locator('[data-testid="qa-image-lightbox"]').focus();
  await page.keyboard.press('ArrowLeft');
  await waitCounter('2 / 5');
  await waitCaption('dashboard.png');
  await waitNoLoading();
  assert.equal((await currentImage()).alt, '第一轮·工作台');
  assert.equal((await imageMatches(images[1])).ok, true);
  await page.keyboard.press('ArrowLeft');
  await waitCounter('1 / 5');
  await waitCaption('login.png');
  await waitNoLoading();
  assert.equal((await currentImage()).alt, '第一轮·登录页');
  assert.equal((await imageMatches(images[0])).ok, true);
  assert.equal(await page.locator('[data-testid="qa-image-lightbox-prev"]').getAttribute('aria-disabled'), 'true');
  // 键盘 ArrowRight 下一张，Esc 关闭；附图条仍在。
  await page.keyboard.press('ArrowRight');
  await waitCounter('2 / 5');
  await waitCaption('dashboard.png');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('[data-testid="qa-image-lightbox"]'));
  assert.equal(await page.locator('[data-testid="chat-image-strip"]').count(), 1);
  await page.screenshot({ path: join(evidenceDir, 'r251-desktop-after-gallery-close.png') });
});

await check('R251-EDGE-CLICK-KEYBOARD 点击前后按钮与方向键逐张切换、首尾禁用与同事件去重，桌面关闭/控件尺寸保持 R249 零回归', async () => {
  await mount();
  await openTile(0);
  await waitCounter('4 / 5');
  await waitCaption('m2a.png');
  const geometry = await page.evaluate(() => {
    const rect = sel => { const el = document.querySelector(sel); if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height, top: b.top, right: b.right }; };
    const ctrlButtons = [...document.querySelectorAll('[data-testid="qa-image-lightbox-controls"] [role="button"]')].map(e => ({ id: e.getAttribute('data-testid'), ...(() => { const b = e.getBoundingClientRect(); return { w: b.width, h: b.height }; })() }));
    return { close: rect('[data-testid="qa-image-lightbox-close"]'), counter: rect('[data-testid="qa-image-lightbox-counter"]'), prev: rect('[data-testid="qa-image-lightbox-prev"]'), next: rect('[data-testid="qa-image-lightbox-next"]'), ctrlButtons, bottomClose: !!document.querySelector('[data-testid="qa-image-lightbox-bottom-close"]') };
  });
  assert.deepEqual([geometry.close.w, geometry.close.h], [44, 44]);
  assert.equal(geometry.close.top, 18); // Web 常规 R249 零回归
  assert.equal(geometry.close.right, 1280 - 24);
  assert.equal(geometry.counter.top, 18, '计数胶囊与关闭按钮同水平线，位于安全区下方');
  assert.ok(geometry.prev.w >= 40 && geometry.prev.h >= 40 && geometry.next.w >= 40 && geometry.next.h >= 40);
  assert.deepEqual(geometry.ctrlButtons.map(b => b.id), ['qa-image-lightbox-zoom-out', 'qa-image-lightbox-zoom-reset', 'qa-image-lightbox-zoom-in']);
  assert.equal(geometry.bottomClose, false);
  // 点击 next/prev。
  await page.locator('[data-testid="qa-image-lightbox-next"]').click();
  await waitCounter('5 / 5');
  await waitCaption('m2b.png');
  assert.equal(await page.locator('[data-testid="qa-image-lightbox-next"]').getAttribute('aria-disabled'), 'true');
  await page.locator('[data-testid="qa-image-lightbox-prev"]').click();
  await waitCounter('4 / 5');
  await waitCaption('m2a.png');
  // 聚焦根后真实键盘事件同时命中 React onKeyDown 与全局 window keydown：WeakSet 去重后每次只切一张。
  await page.locator('[data-testid="qa-image-lightbox"]').focus();
  await page.keyboard.press('ArrowRight');
  await waitCounter('5 / 5');
  await page.keyboard.press('ArrowLeft');
  await waitCounter('4 / 5');
  await page.keyboard.press('ArrowLeft');
  await waitCounter('3 / 5');
  await waitCaption('mine.png');
  // 末张边界再按 ArrowRight 不越界：先回 5/5 再按一次仍 5/5。
  await page.keyboard.press('ArrowRight');
  await waitCounter('4 / 5');
  await page.keyboard.press('ArrowRight');
  await waitCounter('5 / 5');
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(160);
  assert.equal(await page.locator('[data-testid="qa-image-lightbox-counter-text"]').innerText(), '5 / 5');
  await page.locator('[data-testid="qa-image-lightbox"]').screenshot({ path: join(evidenceDir, 'r251-desktop-swipe-counter.png') }).catch(() => {});
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('[data-testid="qa-image-lightbox"]'));
});

await check('R251-EDGE-SWIPE-1X 桌面真实鼠标 1x 横滑切图：左滑下一张/右滑上一张，纵向拖拽不误切，缩放保持 100% 居中', async () => {
  await mount();
  await openTile(0);
  await waitCounter('4 / 5');
  await waitCaption('m2a.png');
  assert.equal(await page.locator('[data-testid="qa-image-lightbox-zoom-percent"]').innerText(), '100%');
  // 纵向拖拽为主：不切图。
  await drag(640, 300, 630, 470);
  await page.waitForTimeout(160);
  assert.equal(await page.locator('[data-testid="qa-image-lightbox-counter-text"]').innerText(), '4 / 5', '纵向拖拽不得切图');
  // 左滑 dx=-160 → 下一张（更新）5/5。
  await drag(760, 400, 600, 405);
  await waitCounter('5 / 5');
  await waitCaption('m2b.png');
  assert.equal((await currentImage()).alt, '第三轮·当前图二');
  assert.equal(await page.locator('[data-testid="qa-image-lightbox-zoom-percent"]').innerText(), '100%');
  const transformAfterSwipe = await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="qa-image-lightbox-surface"]')).transform);
  assert.ok(transformAfterSwipe === 'none' || transformAfterSwipe === 'matrix(1, 0, 0, 1, 0, 0)', `1x 横滑后不得残留平移/缩放: ${transformAfterSwipe}`);
  // 右滑 dx=+160 → 上一张 4/5。
  await drag(520, 400, 680, 396);
  await waitCounter('4 / 5');
  await waitCaption('m2a.png');
  // 换一张真实新加载图右滑：从 4/5 右滑到 3/5 用户图。
  await drag(520, 400, 690, 402);
  await waitCounter('3 / 5');
  await waitCaption('mine.png');
  await waitNoLoading();
  assert.equal((await currentImage()).alt, '第二轮·我的图片');
  assert.equal((await imageMatches(images[2])).ok, true);
  await page.screenshot({ path: join(evidenceDir, 'r251-desktop-user-slide.png') });
});

await check('R251-EDGE-ZOOM-PAN-NO-SWIPE 放大 150% 后真实横向拖拽只平移绝不切图，重置 100% 后横滑切图恢复', async () => {
  await mount();
  await openTile(0);
  await waitCounter('4 / 5');
  await waitCaption('m2a.png');
  await page.locator('[data-testid="qa-image-lightbox-zoom-in"]').click();
  await page.locator('[data-testid="qa-image-lightbox-zoom-in"]').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="qa-image-lightbox-zoom-percent"]')?.textContent === '150%');
  await drag(760, 400, 600, 404);
  await page.waitForTimeout(180);
  assert.equal(await page.locator('[data-testid="qa-image-lightbox-counter-text"]').innerText(), '4 / 5', '放大后横滑平移绝不得切图');
  assert.equal(await page.locator('[data-testid="qa-image-lightbox-zoom-percent"]').innerText(), '150%');
  const zoomed = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="qa-image-lightbox-surface"]');
    return { transform: el.style.transform, computed: getComputedStyle(el).transform, caption: document.querySelector('[data-testid="qa-image-lightbox-caption"]')?.textContent };
  });
  assert.equal(zoomed.caption, 'm2a.png');
  assert.match(zoomed.transform, /scale\(1\.5\)/);
  assert.match(zoomed.transform, /translateX\(-?[1-9]\d*(\.\d+)?px\)/, `放大拖拽应产生真实平移: ${zoomed.transform}`);
  await page.screenshot({ path: join(evidenceDir, 'r251-desktop-zoomed-pan.png') });
  // 重置回 100% 后横滑恢复切图。
  await page.locator('[data-testid="qa-image-lightbox-zoom-reset"]').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="qa-image-lightbox-zoom-percent"]')?.textContent === '100%');
  await drag(760, 400, 610, 402);
  await waitCounter('5 / 5');
  await waitCaption('m2b.png');
});

await check('R251-EDGE-ERROR-LOADING 历史图读取失败显示中文提示且仍可关闭/继续切图；读取中显示加载占位且可关闭', async () => {
  await mount();
  await page.evaluate(() => { window.__R251_STATE.userMode = 'error'; });
  await openTile(0);
  await waitCounter('4 / 5');
  await page.locator('[data-testid="qa-image-lightbox-prev"]').click();
  await waitCounter('3 / 5');
  await waitCaption('mine.png');
  await page.waitForSelector('[data-testid="qa-image-lightbox-error"]');
  const errText = await page.locator('[data-testid="qa-image-lightbox-error"]').innerText();
  assert.match(errText, /图片过大/);
  assert.equal(await page.locator('[data-testid="qa-image-preview-close"]').count(), 1);
  assert.equal(await page.locator('[data-testid="qa-image-lightbox-prev"]').getAttribute('aria-disabled'), null);
  // 失败态继续切到下一张成功图。
  await page.locator('[data-testid="qa-image-lightbox-next"]').click();
  await waitCounter('4 / 5');
  await waitCaption('m2a.png');
  await waitNoLoading();
  assert.equal(await page.locator('[data-testid="qa-image-lightbox-error"]').count(), 0);
  assert.equal((await currentImage()).alt, '第三轮·当前图一');
  // 切回加载中占位：中文加载提示、计数保持、关闭按钮仍可关闭。
  await page.evaluate(() => { window.__R251_STATE.userMode = 'loading'; });
  await page.locator('[data-testid="qa-image-lightbox-prev"]').click();
  await waitCounter('3 / 5');
  await page.waitForSelector('[data-testid="qa-image-lightbox-loading"]');
  assert.match(await page.locator('[data-testid="qa-image-lightbox-loading"]').innerText(), /加载中/);
  await page.locator('[data-testid="qa-image-preview-close"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="qa-image-lightbox"]'));
});

await check('R251-EDGE-MOBILE-R249 手机 390×844 真实 Edge：紧凑多图无侧边遮挡、计数胶囊与关闭同避安全区，真实滑动切图，R255 底栏 prev/next + Web 缩放三键零回归', async () => {
  await mount({ width: 390, height: 844, compact: true });
  await openTile(0);
  await waitCounter('4 / 5');
  await waitCaption('m2a.png');
  const geom = await page.evaluate(() => {
    const r = sel => { const e = document.querySelector(sel); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height, top: b.top, right: 390 - b.right }; };
    return {
      doc: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
      close: r('[data-testid="qa-image-lightbox-close"]'), counter: r('[data-testid="qa-image-lightbox-counter"]'),
      prev: !!document.querySelector('[data-testid="qa-image-lightbox-prev"]'), next: !!document.querySelector('[data-testid="qa-image-lightbox-next"]'),
      bottomClose: !!document.querySelector('[data-testid="qa-image-lightbox-bottom-close"]'),
      controls: [...document.querySelectorAll('[data-testid="qa-image-lightbox-controls"] [role="button"]')].map(e => ({ id: e.getAttribute('data-testid'), ...(() => { const b = e.getBoundingClientRect(); return { w: b.width, h: b.height }; })() })),
      zoom: document.querySelector('[data-testid="qa-image-lightbox-zoom-percent"]')?.textContent,
    };
  });
  assert.deepEqual(geom.doc, [390, 390]);
  assert.deepEqual([geom.close.w, geom.close.h], [44, 44]);
  assert.equal(geom.close.top, 12, 'Web 紧凑关闭保持 R249 既有 12px（安全区为 0）');
  assert.equal(geom.counter.top, 12, '紧凑计数胶囊同样与关闭同一安全区水平线');
  assert.equal(geom.close.right, 12);
  // R255：紧凑多图底栏新增可点 prev/next（宽屏侧边悬浮按钮不出现）；下方缩放三键保持。
  assert.equal(geom.prev, true);
  assert.equal(geom.next, true);
  assert.equal(geom.bottomClose, false, '底部拇指关闭仅原生紧凑出现，Web 不回归');
  assert.deepEqual(geom.controls.map(b => b.id), ['qa-image-lightbox-prev', 'qa-image-lightbox-next', 'qa-image-lightbox-zoom-out', 'qa-image-lightbox-zoom-reset', 'qa-image-lightbox-zoom-in']);
  for (const b of geom.controls) assert.ok(b.w >= 44 && b.h >= 44, JSON.stringify(b));
  assert.equal(geom.zoom, '100%');
  await page.screenshot({ path: join(evidenceDir, 'r251-mobile-390-gallery.png') });
  // 手机宽度真实滑动手势（鼠标/指针等价）左滑下一张。
  await drag(300, 420, 170, 424);
  await waitCounter('5 / 5');
  await waitCaption('m2b.png');
  assert.equal((await currentImage()).alt, '第三轮·当前图二');
  assert.equal(await page.locator('[data-testid="qa-image-lightbox-next"]').count(), 1);
  assert.equal(await page.locator('[data-testid="qa-image-lightbox-next"]').getAttribute('aria-disabled'), 'true');
  await page.screenshot({ path: join(evidenceDir, 'r251-mobile-390-gallery-next.png') });
  // 关闭按钮仍可点。
  await page.locator('[data-testid="qa-image-preview-close"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="qa-image-lightbox"]'));
});

console.log(JSON.stringify({ edge: true, checks: count, failures: failures.length, evidenceDir, errors }, null, 2));
await browser.close(); server.close();
if (failures.length) process.exit(1);
