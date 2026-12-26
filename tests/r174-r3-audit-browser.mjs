import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { sanitizeError } from '../shared/sanitize.ts';

/**
 * R174 r3 audit real Edge/Chromium suite (real production client/* + faithful tests/choices-host.jsx DOM doubles):
 *  - #1 lightbox backdrop click reliably closes; toolbar buttons / image body click / zoomed drag / Esc / × do not misclose;
 *  - #2 card note textarea grows naturally through 8/12 lines using real DOM scrollHeight, caps ~12 lines at 22 lines
 *       with internal overflow scrolling and input scroll-to-bottom;
 *  - #3 floating overlay locator removes the old 36px flow shift: submitting the LAST pending card keeps the same
 *       ScrollView node, same bounding box (top/height), same scrollTop and same answered-card viewport top (<=2px);
 *  - B9 ghost unread: capsule counts an earlier unread entry even when an old scalar readUpToSeq is ahead, and the
 *       unified focus stream renders that entry (no invisible unread);
 *  - B回2 mixed v3 + legacy: a legacy uncovered pending choice card renders inside the curated stream and submits via
 *       the one bottom 发送; capsule count === visible actionable entries 1:1.
 */
const bundle = await build({
  entryPoints: ['tests/qa-v3-fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline',
  plugins: [{
    name: 'r174-r3-host',
    setup(builder) {
      builder.onResolve({ filter: /^(choices-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'r174-r3-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'r174-r3-test' }, async () => ({ contents: await readFile('tests/choices-host.jsx', 'utf8'), loader: 'jsx', resolveDir: process.cwd() }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:0;width:100%;max-width:100%;}body{font:16px system-ui;background:#f5f5f6;color:#252529;} *{box-sizing:border-box;} button{font:inherit;}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
const server = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.R174_R3_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-r174-r3-evidence');
await mkdir(evidenceDir, { recursive: true });

const browser = await launchHeadlessChromium();
let count = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS ${++count}: ${name}`);
  } catch (error) {
    const raw = String(error instanceof Error ? error.message : error);
    failures.push({ name, raw });
    console.error(`FAIL: ${name}\n  ${process.env.R174_R3_RAW_ERROR ? raw.slice(0, 8000) : sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error))}`);
  }
}

const VIEWPORTS = [
  { tag: 'desktop-light', viewport: { width: 1280, height: 900 }, mode: 'light', compact: false },
  { tag: 'mobile-dark', viewport: { width: 390, height: 844 }, mode: 'dark', compact: true, isMobile: true, hasTouch: true },
];

const T0 = Date.now();
function topicOf(seq, opts = {}) {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: opts.entrySeq ?? seq, title: opts.title ?? `事项 ${seq}`,
    createdAt: T0 - 20_000 + seq, updatedAt: opts.updatedAt ?? T0 - 1000 + seq,
    settledAt: opts.settledAt ?? null, revision: opts.revision ?? 1, unreadAssistant: opts.unreadAssistant ?? true,
    awaiting: opts.awaiting ?? null, turnCount: 1, turnIds: [`t-qa${seq}`], lastAssistantTurnId: `t-qa${seq}`, cardBindings: opts.cardBindings ?? [],
  };
}
function cardOf(cardId, title, extra = {}) {
  return {
    cardId, inputKey: `r174-r3-input-${cardId}`, title, hint: extra.hint ?? '请选择后提交即可继续。', mode: extra.mode ?? 'single',
    allowNote: extra.allowNote ?? false, groups: [], items: extra.items, actions: extra.actions ?? [{ id: 'confirm', label: '确认发送', kind: 'primary', submitsSelections: true }],
    createdAt: T0 - 3000, expiresAt: T0 + 30 * 60_000, submission: null, resolved: null,
  };
}
function roundsText(seq, title, paragraphs = 2, marker = `MARKER-QA${seq}`) {
  const paras = Array.from({ length: paragraphs }, (_, i) =>
    `${title} 第 ${i + 1} 段：用于撑开真实滚动高度并验证问答专注页的真实浏览器几何稳定性。`).join('\n\n');
  return {
    turnId: `t-qa${seq}`,
    blocks: [
      { kind: 'text', role: 'user', text: `请帮我确认：${title}` },
      { kind: 'text', role: 'assistant', text: `### ${title}\n\n${marker}\n\n${paras}` },
    ],
  };
}

async function openClient(view, pageErrors) {
  const context = await browser.newContext({
    viewport: view.viewport,
    ...(view.isMobile ? { isMobile: true, hasTouch: true } : {}),
  });
  const page = await context.newPage();
  page.on('pageerror', error => pageErrors.push(`${view.tag} pageerror: ${error.stack ?? error.message}`));
  page.on('console', msg => { if (msg.type() === 'error') pageErrors.push(`${view.tag} console.error: ${msg.text()}`); });
  page.setDefaultTimeout(10000);
  await page.goto(url);
  return { context, page };
}
const pill = page => page.locator('[data-testid="qa-v3-pills"] button');
const focus = page => page.locator('[data-testid="qa-v3-screen-host"][data-screen="session-workbench-qa-focus"]');
const main = page => page.locator('[data-testid="qa-v3-main"]');
const screen = page => page.locator('[data-testid="qa-focus-screen"]');
async function seed(page, view, spec) {
  await page.evaluate(({ view, spec }) => {
    const fixture = window.fixture;
    fixture.resetUiHost?.();
    fixture.resetQaV3?.();
    fixture.resetQaAnnotations?.();
    fixture.setTheme(view.mode);
    fixture.setLayout({ compact: view.compact, platform: view.compact ? 'ios' : 'web' });
    fixture.seedQaV3('a1', spec);
  }, { view: { mode: view.mode, compact: view.compact }, spec });
}
async function openFocus(page) {
  await pill(page).click();
  await focus(page).waitFor({ state: 'visible' });
  await screen(page).waitFor({ state: 'visible' });
}

/* ------------------------------- #1 Lightbox backdrop close ------------------------------- */
function lightboxScenario() {
  const title = '大图灯箱审计';
  const topics = [topicOf(2, { title, entrySeq: 2 })];
  const blocks = [
    { kind: 'text', role: 'user', text: '请看这张流程图。' },
    { kind: 'text', role: 'assistant', text: '流程图如下，可点击放大。' },
    { kind: 'image', role: 'assistant', alt: '审计流程图', fileName: 'audit-diagram.png' },
  ];
  return {
    readUpToSeq: 0, topics,
    choices: { version: 1, agentId: 'a1', nextSeq: 20, archivedAt: null, updatedAt: T0, cards: {} },
    rounds: { 'qa-2': [{ turnId: 't-img', blocks }] },
  };
}
for (const view of VIEWPORTS) {
  await check(`${view.tag} #1 Lightbox 点击背景遮罩关闭；图片本体/工具栏/放大拖拽不误关；Esc/× 仍可关闭`, async () => {
    const errors = [];
    const opened = await openClient(view, errors);
    try {
      const { page } = opened;
      await seed(page, view, lightboxScenario());
      await openFocus(page);
      const thumb = page.locator('[data-testid="qa-image-t-img-2"]');
      await thumb.waitFor({ state: 'visible' });
      const openLightbox = async () => {
        await thumb.click();
        await page.locator('[data-testid="qa-image-lightbox"]').waitFor({ state: 'visible' });
        await page.waitForTimeout(120);
      };
      await openLightbox();
      // Far outside the contained bitmap (bottom-left corner) is unambiguous backdrop.
      const vp = view.viewport;
      // The fixture bitmap is 3:2 and the desktop stage is also ~3:2, so the real contained bitmap nearly fills
      // the stage; the unambiguous backdrop is the outer padding margin (outside the surface's bitmap box) or
      // the mobile horizontal letterbox.
      const bgPoint = view.compact ? { x: 6, y: Math.round(vp.height * 0.58) } : { x: 8, y: Math.round(vp.height * 0.58) };
      await page.mouse.click(bgPoint.x, bgPoint.y);
      await page.waitForTimeout(180);
      assert.equal(await page.locator('[data-testid="qa-image-lightbox"]').count(), 0, `backdrop click at ${JSON.stringify(bgPoint)} must close the lightbox`);
      // Reopen: toolbar zoom must not close; image body click must not close; zoomed drag must not close.
      await openLightbox();
      await page.locator('[data-testid="qa-image-lightbox-zoom-in"]').click();
      await page.waitForTimeout(80);
      assert.equal(await page.locator('[data-testid="qa-image-lightbox"]').count(), 1, 'toolbar zoom-in must not close');
      assert.equal((await page.locator('[data-testid="qa-image-lightbox-zoom-percent"]').innerText()).trim(), '125%');
      const surface = page.locator('[data-testid="qa-image-lightbox-surface"]');
      const box = await surface.boundingBox();
      assert.ok(box && box.width > 20 && box.height > 20, `image surface has a real box: ${JSON.stringify(box)}`);
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForTimeout(120);
      assert.equal(await page.locator('[data-testid="qa-image-lightbox"]').count(), 1, 'clicking image body must not close');
      // Drag pan while zoomed: Pressable may claim or responder may pan, but neither may close.
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + 28, box.y + box.height / 2 + 14, { steps: 6 });
      await page.mouse.up();
      await page.waitForTimeout(140);
      assert.equal(await page.locator('[data-testid="qa-image-lightbox"]').count(), 1, 'dragging zoomed image must not close');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(120);
      assert.equal(await page.locator('[data-testid="qa-image-lightbox"]').count(), 0, 'Esc still closes');
      // Reopen: × close still works and returns to focus without scrolling to top.
      await openLightbox();
      await page.locator('[data-testid="qa-image-preview-close"]').click();
      await page.waitForTimeout(120);
      assert.equal(await page.locator('[data-testid="qa-image-lightbox"]').count(), 0, '× close still works');
      assert.ok((await screen(page).innerText()).includes('流程图如下，可点击放大。'));
      assert.deepEqual(errors, [], 'zero console/page errors');
    } finally { await opened.context.close().catch(() => {}); }
  });
}

/* ------------------------------- #2 Note textarea real DOM growth ------------------------------- */
function noteScenario() {
  const expiresAt = T0 + 30 * 60_000;
  const topics = [topicOf(3, { title: '备注多行输入审计', awaiting: { cardIds: ['c-30'], expiresAt }, cardBindings: [{ cardId: 'c-30', callId: 'call-note', turnId: 't-qa3', attachedAt: T0 }] })];
  const card = cardOf('c-30', '请填写详细说明', {
    mode: 'multi', allowNote: true, items: [{ id: 'a', label: '方案 A', defaultChecked: true }, { id: 'b', label: '方案 B' }],
  });
  return {
    readUpToSeq: 0, topics,
    choices: { version: 1, agentId: 'a1', nextSeq: 20, archivedAt: null, updatedAt: T0, cards: { 'c-30': card } },
    rounds: { 'qa-3': [roundsText(3, '备注多行输入审计', 1)] },
  };
}
const noteMetricsJS = () => {
  const el = document.querySelector('textarea[aria-label="补充说明"]');
  const cs = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  return {
    height: Math.round(r.height * 10) / 10, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, scrollTop: el.scrollTop,
    overflowY: cs.overflowY, lineHeight: parseFloat(cs.lineHeight), paddingTop: parseFloat(cs.paddingTop), paddingBottom: parseFloat(cs.paddingBottom),
    valueLines: el.value.split('\n').length,
  };
};
for (const view of VIEWPORTS) {
  await check(`${view.tag} #2 卡片备注真实 DOM scrollHeight：8/12 行自然撑高，22 行封顶约 12 行并内部滚动+输入滚底`, async () => {
    const errors = [];
    const opened = await openClient(view, errors);
    try {
      const { page } = opened;
      await seed(page, view, noteScenario());
      await openFocus(page);
      const note = page.locator('textarea[aria-label="补充说明"]');
      await note.waitFor({ state: 'visible' });
      await note.fill('单行备注');
      await page.waitForTimeout(120);
      const one = await page.evaluate(noteMetricsJS);
      assert.ok(one.height >= (view.compact ? 58 : 50), `single-line note keeps its minimum tap-friendly height: ${JSON.stringify(one)}`);
      const lines8 = Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 行备注：逐行完整显示不截断`).join('\n');
      await note.fill(lines8);
      await page.waitForTimeout(160);
      const eight = await page.evaluate(noteMetricsJS);
      assert.equal(eight.valueLines, 8);
      assert.ok(eight.height > one.height + eight.lineHeight * 4, `8 lines must really grow beyond the old fixed ~54px box: ${JSON.stringify({ one, eight })}`);
      assert.ok(eight.scrollHeight <= eight.clientHeight + 2, `8 lines natural: content fully visible without internal clipping (${JSON.stringify(eight)})`);
      assert.notEqual(eight.overflowY, 'auto', `<=12 natural lines should not enable internal scrolling (${eight.overflowY})`);
      assert.ok(eight.height >= eight.lineHeight * 8 - 1, `8 lines height covers 8 visual lines: ${JSON.stringify(eight)}`);
      const lines12 = Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行备注：恰好十二行仍自然撑高`).join('\n');
      await note.fill(lines12);
      await page.waitForTimeout(160);
      const twelve = await page.evaluate(noteMetricsJS);
      assert.ok(twelve.height > eight.height + twelve.lineHeight * 2, `12 lines grow further than 8 (${JSON.stringify({ eight: eight.height, twelve: twelve.height })}`);
      assert.ok(twelve.scrollHeight <= twelve.clientHeight + 2, `12 natural lines fully visible: ${JSON.stringify(twelve)}`);
      assert.notEqual(twelve.overflowY, 'auto', 'exactly 12 lines still natural (no internal scrollbar)');
      const lines22 = Array.from({ length: 22 }, (_, i) => `第 ${i + 1} 行备注：超过十二行后内部有界滚动并自动滚到底`).join('\n');
      await note.click();
      await note.fill(lines22);
      await page.waitForTimeout(180);
      const many = await page.evaluate(noteMetricsJS);
      assert.equal(many.valueLines, 22);
      const cap = many.lineHeight * 12 + many.paddingTop + many.paddingBottom + 4;
      assert.ok(many.height <= cap, `22 lines must cap near 12-line height (height=${many.height}, cap=${cap}, metrics=${JSON.stringify(many)})`);
      assert.ok(many.height >= many.lineHeight * 10, `capped height still shows a generous ~12-line viewport: ${JSON.stringify(many)}`);
      assert.ok(many.scrollHeight > many.clientHeight + many.lineHeight * 5, `22 lines overflow internally: ${JSON.stringify(many)}`);
      assert.ok(many.overflowY === 'auto' || many.overflowY === 'scroll', `>12 lines enables internal scroll (${many.overflowY})`);
      assert.ok(many.scrollTop + many.clientHeight >= many.scrollHeight - 2, `typing past cap scrolls caret/bottom into view (${JSON.stringify(many)})`);
      assert.deepEqual(errors, [], 'zero console/page errors');
    } finally { await opened.context.close().catch(() => {}); }
  });
}

/* ------------------------------- #3 Last-card submit zero viewport shift ------------------------------- */
function lastCardScenario() {
  const expiresAt = T0 + 30 * 60_000;
  const title = '最后一张待确认卡';
  const topics = [topicOf(2, { title, awaiting: { cardIds: ['c-40'], expiresAt }, cardBindings: [{ cardId: 'c-40', callId: 'call-last', turnId: 't-qa2', attachedAt: T0 }] })];
  const card = cardOf('c-40', '最后一项确认', {
    mode: 'single', items: [{ id: 'fast', label: '确认继续', defaultChecked: true }, { id: 'safe', label: '稍后再说' }],
    actions: [{ id: 'confirm', label: '确认', kind: 'primary', submitsSelections: true }],
  });
  return {
    readUpToSeq: 0, topics,
    choices: { version: 1, agentId: 'a1', nextSeq: 20, archivedAt: null, updatedAt: T0, cards: { 'c-40': card } },
    rounds: { 'qa-2': [roundsText(2, title, 34, 'LAST-CARD-LONG-MARKER')] },
  };
}
for (const view of VIEWPORTS) {
  await check(`${view.tag} #3 提交最后一张卡：定位条为浮层不占流，ScrollView 同节点边界盒/scrollTop/卡片 top 全部零位移（≤2px）`, async () => {
    const errors = [];
    const opened = await openClient(view, errors);
    try {
      const { page } = opened;
      await seed(page, view, lastCardScenario());
      await openFocus(page);
      const cardLoc = page.locator('[data-testid="qa-focus-choices-c-40"]');
      await cardLoc.waitFor({ state: 'attached' });
      await page.locator('[data-testid="qa-pending-locator"]').waitFor({ state: 'visible' });
      await page.evaluate(() => { document.querySelector('[data-testid="qa-focus-choices-c-40"]')?.scrollIntoView({ block: 'center' }); });
      await page.waitForTimeout(180);
      const measure = () => page.evaluate(() => {
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        const card = document.querySelector('[data-testid="qa-focus-choices-c-40"]');
        const sr = sc.getBoundingClientRect();
        const cr = card.getBoundingClientRect();
        return {
          sameNode: window.__r3ScrollNode === sc,
          scrollTop: sc.scrollTop,
          scrollRect: { top: Math.round(sr.top * 10) / 10, bottom: Math.round(sr.bottom * 10) / 10, height: Math.round(sr.height * 10) / 10 },
          cardTop: Math.round(cr.top * 10) / 10,
          locator: document.querySelectorAll('[data-testid="qa-pending-locator"]').length,
          locatorPos: document.querySelector('[data-testid="qa-pending-locator"]') ? getComputedStyle(document.querySelector('[data-testid="qa-pending-locator"]').parentElement ?? document.querySelector('[data-testid="qa-pending-locator"]')).position : null,
          text: document.querySelector('[data-testid="qa-focus-screen"]')?.innerText ?? '',
        };
      });
      await page.evaluate(() => { window.__r3ScrollNode = document.querySelector('[data-testid="qa-focus-scroll"]'); });
      const before = await measure();
      assert.equal(before.locator, 1);
      assert.ok(before.scrollTop > 200, `pre-submit scrollTop should be mid/lower for meaningful geometry: ${JSON.stringify(before)}`);
      assert.ok(before.cardTop > 0 && before.cardTop < view.viewport.height, `last card visible before submit: ${JSON.stringify(before)}`);
      const send = page.locator('[data-testid="qa-followup-send"]');
      assert.equal(await send.isDisabled(), false, 'defaultChecked confirms filled -> send enabled');
      await send.click();
      await page.waitForFunction(() => (window.fixture.qaV3BatchSends?.length ?? 0) === 1);
      await page.waitForFunction(() => !document.querySelector('[data-testid="qa-pending-locator"]'));
      await page.waitForTimeout(320);
      const after = await measure();
      assert.equal(after.locator, 0, 'last pending locator unmounted');
      assert.ok(after.text.includes('已提交'), 'card switched to 已提交');
      assert.equal(after.sameNode, true, 'ScrollView DOM node was not remounted');
      assert.ok(Math.abs(after.scrollTop - before.scrollTop) <= 2, `scrollTop zero shift <=2px: before=${before.scrollTop} after=${after.scrollTop}`);
      assert.ok(Math.abs(after.scrollRect.top - before.scrollRect.top) <= 2, `ScrollView bounding top zero shift <=2px: before=${before.scrollRect.top} after=${after.scrollRect.top}`);
      assert.ok(Math.abs(after.scrollRect.height - before.scrollRect.height) <= 2, `ScrollView bounding height zero shift <=2px: before=${before.scrollRect.height} after=${after.scrollRect.height}`);
      assert.ok(Math.abs(after.cardTop - before.cardTop) <= 2, `answered card viewport top zero shift <=2px: before=${before.cardTop} after=${after.cardTop}`);
      assert.deepEqual(errors, [], 'zero console/page errors');
    } finally { await opened.context.close().catch(() => {}); }
  });
}

/* ------------------------------- B9 ghost unread real Edge ------------------------------- */
function ghostScenario() {
  const earlier = topicOf(1, { title: '更早仍未读', unreadAssistant: true, entrySeq: 1, revision: 2, updatedAt: T0 - 500, settledAt: null });
  const laterRead = topicOf(2, { title: '较后旧游标已越', unreadAssistant: false, entrySeq: 2, revision: 2, updatedAt: T0 - 200, settledAt: T0 - 200 });
  return {
    readUpToSeq: 2, revision: 5, topics: [earlier, laterRead],
    rounds: { 'qa-1': [roundsText(1, '更早仍未读', 2, 'GHOST-EARLIER-UNREAD')], 'qa-2': [roundsText(2, '较后旧游标已越', 2, 'GHOST-LATER-READ')] },
  };
}
for (const view of VIEWPORTS) {
  await check(`${view.tag} B9 幽灵未读真实 Edge：胶囊计数与打开快照逐条未读同源，更早未读可见可点已读，不出现空态/隐藏未读`, async () => {
    const errors = [];
    const opened = await openClient(view, errors);
    try {
      const { page } = opened;
      await seed(page, view, ghostScenario());
      const pillText = (await pill(page).innerText()).trim();
      assert.match(pillText, /问答 · 1/, 'capsule counts the genuinely unread earlier entry');
      await openFocus(page);
      const text = await screen(page).innerText();
      assert.ok(text.includes('GHOST-EARLIER-UNREAD'), 'earlier unread entry is rendered even though scalar readUpToSeq=2');
      assert.ok(!text.includes('GHOST-LATER-READ'), 'the entry explicitly marked read stays hidden');
      assert.equal(await page.locator('[data-testid="qa-focus-empty"]').count(), 0, 'must not show empty state while capsule says 1 unread');
      assert.equal(await page.locator('[data-testid="qa-mark-read"]').count(), 1);
      assert.deepEqual(errors, [], 'zero console/page errors');
    } finally { await opened.context.close().catch(() => {}); }
  });
}

/* ------------------------------- B回2 mixed v3 + legacy real Edge ------------------------------- */
function mixedScenario() {
  const v3 = topicOf(1, { title: 'v3 纯问答未读', entrySeq: 1 });
  const legacy = cardOf('c-9', '旧版待确认：请选择发布方式', {
    hint: '旧数据兼容', mode: 'single', items: [{ id: 'fast', label: '快速发布', defaultChecked: true }, { id: 'safe', label: '稳妥发布' }],
    actions: [{ id: 'ok', label: '确认', kind: 'primary', submitsSelections: true }],
  });
  legacy.createdAt = T0 - 5000;
  return {
    readUpToSeq: 0, topics: [v3],
    choices: { version: 1, agentId: 'a1', nextSeq: 20, archivedAt: null, updatedAt: T0, cards: { 'c-9': legacy } },
    rounds: { 'qa-1': [roundsText(1, 'v3 纯问答未读', 2, 'MIXED-V3-MARKER')] },
  };
}
for (const view of VIEWPORTS) {
  await check(`${view.tag} B回2 v3+legacy 混合真实 Edge：胶囊·2，同一精选流渲染 legacy 待确认卡并由唯一底栏发送提交，计数 1:1`, async () => {
    const errors = [], rawErrors = [];
    const opened = await openClient(view, rawErrors);
    try {
      const { page } = opened;
      await seed(page, view, mixedScenario());
      const pillText = (await pill(page).innerText()).trim();
      assert.match(pillText, /问答 · 2/, 'capsule shows v3 unread + uncovered legacy pending');
      await openFocus(page);
      const card = page.locator('[data-testid="qa-focus-choices-c-9"]');
      await card.waitFor({ state: 'visible' });
      const text = await screen(page).innerText();
      assert.ok(text.includes('MIXED-V3-MARKER'), 'v3 entry rendered in same stream');
      assert.ok(text.includes('旧版待确认：请选择发布方式'), 'legacy pending card rendered in same stream (zero hidden card)');
      const send = page.locator('[data-testid="qa-followup-send"]');
      assert.equal(await send.isDisabled(), false, 'legacy defaultChecked card fills the unified bottom send');
      await send.click();
      await page.waitForFunction(() => {
        const meta = JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}');
        return Boolean(meta['session-workbench-choices']?.cards?.['c-9']?.submission);
      });
      await page.waitForTimeout(240);
      const duringText = await screen(page).innerText();
      assert.ok(duringText.includes('已提交'), 'legacy card switches to 已提交 in place');
      const calls = await page.evaluate(() => ({
        submits: window.fixture.submitCalls.filter(c => c.action === 'submit'),
        sendCalls: window.fixture.sendCalls.length,
      }));
      assert.equal(calls.submits.length, 1, 'legacy choices RPC submit invoked once');
      assert.equal(calls.submits[0].cardId, 'c-9');
      assert.deepEqual(calls.submits[0].selectedIds, ['fast']);
      await page.keyboard.press('Escape');
      await focus(page).waitFor({ state: 'detached' });
      await main(page).waitFor({ state: 'visible' });
      const pillAfter = (await pill(page).innerText()).trim();
      assert.match(pillAfter, /问答 · 1/, 'after legacy submission only v3 unread remains');
      await openFocus(page);
      await page.locator('[data-testid="qa-focus-choices-c-9"]').waitFor({ state: 'detached' }).catch(() => {});
      await page.waitForTimeout(180);
      const reopen = await screen(page).innerText();
      assert.ok(reopen.includes('MIXED-V3-MARKER'));
      assert.equal(await page.locator('[data-testid="qa-focus-choices-c-9"]').count(), 0, 'completed legacy card no longer rendered after reopen');
      assert.deepEqual(errors.concat(rawErrors), [], 'zero console/page errors');
    } finally { await opened.context.close().catch(() => {}); }
  });
}

console.log(`[r174-r3-audit-browser] ${count} checks passed, ${failures.length} failure(s), evidence: ${evidenceDir}`);
await browser.close();
await new Promise(resolve => server.close(resolve));
if (failures.length) process.exitCode = 1;
