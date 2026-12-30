import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';

/**
 * R255 real-Edge compact lightbox harness (320x720 & 390x844):
 * production ChatImageStrip -> ChatGalleryLightbox -> QaImageLightbox, compact=true.
 * Verifies tap-to-swipe prev/next fallback buttons exist in the bottom controls,
 * every button is >=44x44 and stays inside the viewport, there is zero horizontal
 * overflow at 320px/390px, boundary buttons are disabled, and real clicks switch images.
 */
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
const evidenceDir = process.env.R255_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-r255-edge');
await mkdir(evidenceDir, { recursive: true });
const browser = await launchHeadlessChromium();
let count = 0; const failures = [];
async function check(name, fn) { try { await fn(); console.log(`PASS ${++count}: ${name}`); } catch (e) { failures.push(name); console.error(`FAIL: ${name}: ${String(e?.message || e).slice(0, 1600)}`); } }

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
const TEXT = '第一轮、第二轮与第三轮共五张图：\n![第三轮·当前图一](C:/稿/m2a.png)\n![第三轮·当前图二](C:/稿/m2b.png)';

const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const errors = [];
page.on('pageerror', e => errors.push(String(e)));
page.on('console', m => { if (m.type() === 'error' && !/React does not recognize|Unknown event handler|In HTML, %s|cannot contain a nested|validateDOMNesting|Received `false` for a non-boolean attribute/.test(m.text())) errors.push(m.text()); });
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
    if (name === LIST_NAME) return { ok: true, items: window.__R251_ITEMS, truncated: false };
    if (name === OLD_NAME) {
      const base = input.messageId === 'm2' && input.index === 0 ? window.__R251_IMAGES[1] : window.__R251_IMAGES[0];
      return ok(base);
    }
    if (name === READ_NAME) {
      if (input.kind === 'user') return ok(window.__R251_IMAGES[2]);
      if (input.locator === 'm1' && input.index === 0) return ok(window.__R251_IMAGES[0]);
      if (input.locator === 'm1' && input.index === 1) return ok(window.__R251_IMAGES[1]);
      if (input.locator === 'm2' && input.index === 0) return ok(window.__R251_IMAGES[1]);
      return ok(window.__R251_IMAGES[0]);
    }
    return { ok: false, code: 'NOT_FOUND' };
  };
}, { theme, images, items, TEXT });

const mount = async ({ width, height, compact = true }) => {
  await page.setViewportSize({ width, height });
  await page.evaluate(() => window.r251Reset());
  await page.evaluate(() => window.__r251ResetImageCache?.());
  await page.evaluate(({ theme, items, TEXT, compact }) => {
    document.body.innerHTML = '<div id="r251-root"></div>';
    const el = document.getElementById('r251-root');
    el.style.cssText = `width:${window.innerWidth}px;padding:24px 16px;box-sizing:border-box;background:#f5f6f8;`;
    window.__r251Mount({ agentId: 'a1', messageId: 'm2', hostId: 'h1', theme, text: TEXT, compact, layout: { compact, platform: 'web' } });
  }, { theme, items, TEXT, compact });
  await page.waitForSelector('[data-testid="chat-image-strip-item-0"] img');
  await page.locator('[data-testid="chat-image-strip-item-0"]').click();
  await page.waitForSelector('[data-testid="qa-image-lightbox"]');
};
const waitCounter = async text => { await page.waitForFunction(t => document.querySelector('[data-testid="qa-image-lightbox-counter-text"]')?.textContent === t, text, { timeout: 4000 }); };
const waitCaption = async text => { await page.waitForFunction(t => document.querySelector('[data-testid="qa-image-lightbox-caption"]')?.textContent === t, text, { timeout: 4000 }); };
const waitNoLoading = async () => { await page.waitForFunction(() => !document.querySelector('[data-testid="qa-image-lightbox-loading"]'), null, { timeout: 4000 }); };

const runCompactCheck = async (width, height) => {
    await mount({ width, height, compact: true });
    await waitCounter('4 / 5');
    await waitCaption('m2a.png');
    await waitNoLoading();
    const geom = await page.evaluate(() => {
      const rectOf = el => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height, left: b.left, right: b.right, top: b.top, bottom: b.bottom }; };
      const rect = sel => rectOf(document.querySelector(sel));
      const buttons = [...document.querySelectorAll('[data-testid="qa-image-lightbox-controls"] [role="button"]')].map(e => {
        const id = e.getAttribute('data-testid');
        return { id, ...rectOf(e), opacity: getComputedStyle(e).opacity, ariaDisabled: e.getAttribute('aria-disabled') };
      });
      return {
        doc: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
        body: [document.body.clientWidth, document.body.scrollWidth],
        innerWidth: window.innerWidth, innerHeight: window.innerHeight,
        controls: rect('[data-testid="qa-image-lightbox-controls"]'),
        counter: rect('[data-testid="qa-image-lightbox-counter"]'),
        close: rect('[data-testid="qa-image-lightbox-close"]'),
        buttons,
        prevDisabled: document.querySelector('[data-testid="qa-image-lightbox-prev"]')?.getAttribute('aria-disabled'),
        nextDisabled: document.querySelector('[data-testid="qa-image-lightbox-next"]')?.getAttribute('aria-disabled'),
        bottomClose: !!document.querySelector('[data-testid="qa-image-lightbox-bottom-close"]'),
        zoom: document.querySelector('[data-testid="qa-image-lightbox-zoom-percent"]')?.textContent,
      };
    });
    assert.deepEqual(geom.doc, [width, width], `320/390 视口不得出现横向滚动溢出: ${JSON.stringify(geom.doc)}`);
    assert.equal(geom.body[1] <= width, true, `body scrollWidth 不得超过视口: ${JSON.stringify(geom.body)}`);
    assert.equal(geom.bottomClose, false, 'Web 紧凑仍不出现原生底部关闭');
    assert.equal(geom.zoom, '100%');
    const ids = geom.buttons.map(b => b.id);
    for (const id of ['qa-image-lightbox-prev', 'qa-image-lightbox-next', 'qa-image-lightbox-zoom-out', 'qa-image-lightbox-zoom-reset', 'qa-image-lightbox-zoom-in']) {
      assert.ok(ids.includes(id), `紧凑底栏必须包含 ${id}，实际 ${JSON.stringify(ids)}`);
    }
    assert.equal(ids.length, 5, `Web 紧凑多图底栏应为 prev/next + 既有 3 缩放键，实际 ${JSON.stringify(ids)}`);
    for (const b of geom.buttons) {
      assert.ok(b.w >= 44 && b.h >= 44, `${b.id} 热区必须 ≥44x44: ${JSON.stringify(b)}`);
      assert.ok(b.left >= -0.5 && b.right <= width + 0.5, `${b.id} 必须完全落在 ${width}px 视口内: ${JSON.stringify(b)}`);
      assert.ok(b.top >= 0 && b.bottom <= height + 0.5, `${b.id} 必须完全落在 ${height}px 视口高度内: ${JSON.stringify(b)}`);
    }
    for (let i = 0; i < geom.buttons.length; i += 1) {
      for (let j = i + 1; j < geom.buttons.length; j += 1) {
        const a = geom.buttons[i], b = geom.buttons[j];
        const overlapW = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const overlapH = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        assert.equal(overlapW > 0.5 && overlapH > 0.5, false, `${a.id} 与 ${b.id} 不得重叠: ${JSON.stringify([a, b])}`);
      }
    }
    assert.ok(geom.close && geom.close.w >= 44 && geom.close.h >= 44 && geom.close.right <= width, '关闭按钮保持 ≥44 且在视口内');
    assert.equal(geom.prevDisabled, null, '4/5 时上一张可用');
    assert.equal(geom.nextDisabled, null, '4/5 时下一张可用');
    await page.screenshot({ path: join(evidenceDir, `r255-compact-${width}-initial.png`) });

    // 真实点击下一张 → 5/5（末张 next 禁用灰显、prev 可用）。
    const next = page.locator('[data-testid="qa-image-lightbox-next"]');
    const prev = page.locator('[data-testid="qa-image-lightbox-prev"]');
    await next.click();
    await waitCounter('5 / 5');
    await waitCaption('m2b.png');
    await waitNoLoading();
    assert.equal(await next.getAttribute('aria-disabled'), 'true', '末张 next 必须 aria-disabled');
    assert.equal(await prev.getAttribute('aria-disabled'), null, '末张 prev 可用');
    const nextOpacity = await next.evaluate(el => getComputedStyle(el).opacity);
    assert.ok(Number(nextOpacity) < 1, `末张 next 应灰显 opacity<1，实际 ${nextOpacity}`);
    // 末张点击禁用 next 不越界。
    await next.click({ force: true });
    await page.waitForTimeout(120);
    assert.equal(await page.locator('[data-testid="qa-image-lightbox-counter-text"]').innerText(), '5 / 5');

    // 连续真实点击 prev：5/5 → 4/5 → 3/5（我的图片）→ 2/5 → 1/5（首张 prev 禁用）。
    await prev.click();
    await waitCounter('4 / 5');
    await waitCaption('m2a.png');
    await prev.click();
    await waitCounter('3 / 5');
    await waitCaption('mine.png');
    await waitNoLoading();
    await prev.click();
    await waitCounter('2 / 5');
    await waitCaption('dashboard.png');
    await prev.click();
    await waitCounter('1 / 5');
    await waitCaption('login.png');
    await waitNoLoading();
    assert.equal(await prev.getAttribute('aria-disabled'), 'true', '首张 prev 必须 aria-disabled');
    assert.equal(await next.getAttribute('aria-disabled'), null, '首张 next 可用');
    const prevOpacity = await prev.evaluate(el => getComputedStyle(el).opacity);
    assert.ok(Number(prevOpacity) < 1, `首张 prev 应灰显 opacity<1，实际 ${prevOpacity}`);
    await prev.click({ force: true });
    await page.waitForTimeout(120);
    assert.equal(await page.locator('[data-testid="qa-image-lightbox-counter-text"]').innerText(), '1 / 5');
    // 首张点击 next 再切回 2/5，确认首尾后仍可双向点击切图。
    await next.click();
    await waitCounter('2 / 5');
    await waitCaption('dashboard.png');
    await page.screenshot({ path: join(evidenceDir, `r255-compact-${width}-after-switch.png`) });
    // 几何仍无溢出（切图重渲染后）。
    const after = await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]);
    assert.deepEqual(after, [width, width]);
};

await check('R255-EDGE-COMPACT-320 真实 Edge 320x720 紧凑多图：零横向溢出、底栏 prev/next 与缩放按钮全部 ≥44x44 且在视口内不重叠、首尾禁用、真实点击完整切图', async () => {
  await runCompactCheck(320, 720);
});
await check('R255-EDGE-COMPACT-390 真实 Edge 390x844 紧凑多图：零横向溢出、底栏 prev/next 与缩放按钮全部 ≥44x44 且在视口内不重叠、首尾禁用、真实点击完整切图', async () => {
  await runCompactCheck(390, 844);
});

await check('R255-EDGE-TRACK-DESKTOP 真实 Edge 桌面 1280x800 Web 三槽连滑轨道：overflow hidden 视口展示相邻图槽、拖动 1:1 跟手、松手 220ms 平滑动画后提交切图、按钮平滑切换、零横向溢出', async () => {
  await mount({ width: 1280, height: 800, compact: false });
  await waitCounter('4 / 5');
  await waitCaption('m2a.png');
  await waitNoLoading();
  const initial = await page.evaluate(() => {
    const track = document.querySelector('[data-testid="qa-image-lightbox-track"]');
    const stage = document.querySelector('[data-testid="qa-image-lightbox-stage"]');
    const slot = k => document.querySelector(`[data-testid="qa-image-lightbox-slot-${k}"]`);
    const m41 = el => new DOMMatrix(getComputedStyle(el).transform).m41;
    const box = el => { if (!el) return null; const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, width: b.width }; };
    return {
      hasTrack: !!track, hasStage: !!stage,
      flexDirection: track ? getComputedStyle(track).flexDirection : '',
      stageOverflow: stage ? getComputedStyle(stage).overflow : '',
      restX: track ? m41(track) : NaN,
      slotIds: ['prev', 'current', 'next'].map(k => !!slot(k)),
      slotWidths: ['prev', 'current', 'next'].map(k => slot(k)?.getBoundingClientRect().width ?? 0),
      stageBox: box(stage),
      currentBox: box(slot('current')),
      doc: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
      bodyScrollWidth: document.body.scrollWidth,
      innerWidth: window.innerWidth,
    };
  });
  assert.equal(initial.hasTrack, true, 'Web 多图必须渲染三槽轨道 qa-image-lightbox-track');
  assert.equal(initial.hasStage, true);
  assert.equal(initial.flexDirection, 'row', '轨道必须横向并排 prev/current/next');
  assert.equal(initial.stageOverflow, 'hidden', '视口必须 overflow hidden 裁剪相邻槽');
  assert.deepEqual(initial.slotIds, [true, true, true], 'Web 始终渲染 prev/current/next 三槽');
  const pageWidth = initial.slotWidths[1];
  assert.ok(pageWidth > 0, `页宽必须 >0: ${JSON.stringify(initial.slotWidths)}`);
  for (const w of initial.slotWidths) assert.ok(Math.abs(w - pageWidth) <= 1, `三槽必须等宽对齐: ${JSON.stringify(initial.slotWidths)}`);
  assert.ok(initial.stageBox && initial.currentBox, '舞台与当前槽几何必须可测');
  assert.ok(Math.abs(initial.currentBox.left - initial.stageBox.left) <= 1.5, `当前槽必须精确对齐舞台左缘（防 CSS 收缩/双重居中）: ${JSON.stringify({ stage: initial.stageBox, current: initial.currentBox })}`);
  assert.ok(Math.abs(initial.currentBox.width - initial.stageBox.width) <= 1.5, `当前槽宽必须等于舞台宽: ${JSON.stringify({ stage: initial.stageBox, current: initial.currentBox })}`);
  assert.deepEqual(initial.doc, [1280, 1280], '桌面 Web 不得出现页面横向溢出');
  assert.equal(initial.bodyScrollWidth <= 1280, true, `body scrollWidth 不得超视口: ${initial.bodyScrollWidth}`);
  assert.ok(Math.abs(initial.restX + pageWidth) <= 1.5, `静止时必须精确停在中心页 translateX≈-${pageWidth}: ${initial.restX}`);

  // 真实鼠标拖动：先不松手，验证轨道 1:1 跟手把当前图滑出、相邻下一图从右侧连着进入。
  const stageBox = await page.locator('[data-testid="qa-image-lightbox-stage"]').boundingBox();
  assert.ok(stageBox && stageBox.width > 500 && stageBox.height > 300, `舞台几何异常: ${JSON.stringify(stageBox)}`);
  const startX = stageBox.x + stageBox.width * 0.56;
  const startY = stageBox.y + stageBox.height * 0.42;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (let i = 1; i <= 10; i += 1) await page.mouse.move(startX - i * 10, startY + (i % 2), { steps: 2 });
  await page.waitForTimeout(80);
  const duringX = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="qa-image-lightbox-track"]');
    return new DOMMatrix(getComputedStyle(el).transform).m41;
  });
  assert.ok(Math.abs((duringX - initial.restX) + 100) <= 3, `拖动 100px 必须 1:1 跟手，实际偏移 ${duringX - initial.restX}`);
  const duringCounter = await page.locator('[data-testid="qa-image-lightbox-counter-text"]').innerText();
  assert.equal(duringCounter, '4 / 5', '手指未松开前不得提前提交切图');

  // 松手前开始 16ms 采样轨道 transform，验证 220ms cubic-bezier 平滑滑过整页（出现多个中间帧）后才落定 onNavigate。
  await page.evaluate(() => {
    window.__r255Samples = [];
    window.__r255Timer = setInterval(() => {
      const el = document.querySelector('[data-testid="qa-image-lightbox-track"]');
      if (el) window.__r255Samples.push(new DOMMatrix(getComputedStyle(el).transform).m41);
    }, 16);
  });
  await page.mouse.up();
  await waitCounter('5 / 5');
  await waitCaption('m2b.png');
  await waitNoLoading();
  await page.waitForTimeout(260);
  const afterSwipe = await page.evaluate(() => {
    clearInterval(window.__r255Timer);
    const el = document.querySelector('[data-testid="qa-image-lightbox-track"]');
    return {
      samples: window.__r255Samples || [],
      finalX: new DOMMatrix(getComputedStyle(el).transform).m41,
      doc: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
      nextDisabled: document.querySelector('[data-testid="qa-image-lightbox-next"]')?.getAttribute('aria-disabled'),
      slotIds: ['prev', 'current', 'next'].map(k => !!document.querySelector(`[data-testid="qa-image-lightbox-slot-${k}"]`)),
    };
  });
  const swipeUnique = [...new Set(afterSwipe.samples.map(v => Math.round(v)))];
  assert.ok(afterSwipe.samples.length >= 4, `应采样到多帧动画: ${afterSwipe.samples.length}`);
  assert.ok(swipeUnique.length >= 3, `连滑必须出现多个中间帧而非瞬切: ${JSON.stringify(swipeUnique)}`);
  assert.ok(afterSwipe.samples.some(v => v < initial.restX - pageWidth * 0.35), `必须观察到向下一页平滑滑出超过 35% 页宽的中间帧: ${JSON.stringify(afterSwipe.samples.map(v => Math.round(v)))}`);
  assert.ok(Math.abs(afterSwipe.finalX - initial.restX) <= 1.5, `切到新当前页后轨道必须无闪烁复位到新中心页: ${afterSwipe.finalX} vs ${initial.restX}`);
  assert.deepEqual(afterSwipe.doc, [1280, 1280], '滑动动画后仍零页面横向溢出');
  assert.equal(afterSwipe.nextDisabled, 'true', '滑到末张 5/5 后 next 禁用');
  assert.deepEqual(afterSwipe.slotIds, [true, true, true]);

  // 点击 prev 按钮同样走 220ms 平滑动画，动画完成前计数不提前变化。
  await page.evaluate(() => {
    window.__r255BtnSamples = [];
    window.__r255BtnTimer = setInterval(() => {
      const el = document.querySelector('[data-testid="qa-image-lightbox-track"]');
      if (el) window.__r255BtnSamples.push(new DOMMatrix(getComputedStyle(el).transform).m41);
    }, 16);
  });
  await page.locator('[data-testid="qa-image-lightbox-prev"]').click();
  const immediateCounter = await page.locator('[data-testid="qa-image-lightbox-counter-text"]').innerText();
  assert.equal(immediateCounter, '5 / 5', '按钮平滑翻页动画完成前不得提前提交切图');
  await waitCounter('4 / 5');
  await waitCaption('m2a.png');
  await page.waitForTimeout(260);
  const afterButton = await page.evaluate(() => {
    clearInterval(window.__r255BtnTimer);
    return {
      samples: window.__r255BtnSamples || [],
      finalX: new DOMMatrix(getComputedStyle(document.querySelector('[data-testid="qa-image-lightbox-track"]')).transform).m41,
      doc: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
    };
  });
  const btnUnique = [...new Set(afterButton.samples.map(v => Math.round(v)))];
  assert.ok(afterButton.samples.length >= 4 && btnUnique.length >= 3, `按钮切图也应平滑过渡多帧: ${JSON.stringify(btnUnique)}`);
  assert.ok(Math.abs(afterButton.finalX - initial.restX) <= 1.5, `按钮切图落定后复位中心页: ${afterButton.finalX}`);
  assert.deepEqual(afterButton.doc, [1280, 1280], '按钮切图后仍零页面横向溢出');
  await page.screenshot({ path: join(evidenceDir, 'r255-r2-desktop-track.png') });
});

await check('R255-EDGE-NO-ERRORS 真实 Edge 全流程零页面错误', async () => {
  assert.deepEqual(errors, [], `page errors/console errors: ${JSON.stringify(errors)}`);
});

console.log(JSON.stringify({ edge: true, checks: count, failures: failures.length, evidenceDir, errors }, null, 2));
await browser.close(); server.close();
if (failures.length) process.exit(1);
