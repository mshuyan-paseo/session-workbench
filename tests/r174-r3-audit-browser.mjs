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
  await check(`${view.tag} #3 R184 提交最后一张卡：本屏已无未完成事项，秒级自动返回主聊天且胶囊立刻隐藏（原位保位由部分提交场景覆盖）`, async () => {
    const errors = [];
    const opened = await openClient(view, errors);
    try {
      const { page } = opened;
      await seed(page, view, lastCardScenario());
      await openFocus(page);
      const cardLoc = page.locator('[data-testid="qa-focus-choices-c-40"]');
      await cardLoc.waitFor({ state: 'attached' });
      assert.equal(await page.locator('[data-testid="qa-pending-locator"]').count(), 0, 'R184 amendment removed floating pending locator before send');
      const send = page.locator('[data-testid="qa-followup-send"]');
      assert.equal(await send.isDisabled(), false, 'defaultChecked confirms filled -> send enabled');
      const started = Date.now();
      await send.click();
      await main(page).waitFor({ state: 'visible', timeout: 1500 });
      assert.ok(Date.now() - started < 1500, 'all-answered submit returns to main in sub-second UI time');
      await focus(page).waitFor({ state: 'detached' });
      await page.waitForFunction(() => (window.fixture.qaV3BatchSends?.length ?? 0) === 1);
      assert.equal(await pill(page).count(), 0, 'capsule hidden immediately after zero remaining actionable');
      const meta = await page.evaluate(() => JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'));
      assert.equal(meta['session-workbench-qa']?.review?.actionableCount, 0);
      assert.equal(meta['session-workbench-choices']?.cards?.['c-40']?.submission?.delivery, 'sent');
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

/* =====================================================================================
 * R192 真实 Edge 390×844 移动端 visualViewport 软键盘：真实生效入口 QaCuratedFocusScreen
 *  - 底栏「继续追问」：键盘弹起外层 paddingBottom=遮挡高，底栏真实上移并收缩 ScrollView；
 *    宿主已把根缩到 visualViewport.height 时 paddingBottom 归零不双倍，但键盘 0→>0 仍由入口真实联动自动滚到底部；
 *  - 聊天记录中段卡片（多选补充说明 + 文字问答）：键盘已弹起时真实点按被底栏裁剪的输入框，
 *    必须按卡片真实 y/height 精确 scrollTo 留在键盘与底栏上方可视区，而不是盲目 scrollToEnd 顶出屏幕；
 *    键盘激活时 ScrollView content 底部留出足够可滚动余量；多行增高后继续跟随；文字问答输入可真实键入。
 * ===================================================================================== */
const R192_KEYBOARD_HEIGHT = 300;
const R192_VIEWPORTS = [
  { tag: 'mobile-390-light', viewport: { width: 390, height: 844 }, mode: 'light', compact: true, isMobile: true, hasTouch: true },
  { tag: 'mobile-390-dark', viewport: { width: 390, height: 844 }, mode: 'dark', compact: true, isMobile: true, hasTouch: true },
];

function r192FollowScenario() {
  const title = 'R192 底部追问随键盘上移';
  const topics = [topicOf(1, { title, updatedAt: T0 - 100 })];
  return {
    readUpToSeq: 0, topics,
    rounds: { 'qa-1': [roundsText(1, title, 26, 'R192-FOLLOW-LONG-MARKER')] },
  };
}

function r192MiddleCardScenario() {
  const expiresAt = T0 + 30 * 60_000;
  const t1 = topicOf(1, {
    title: 'R192 中段卡片输入', updatedAt: T0 - 100,
    awaiting: { cardIds: ['c-21', 'c-22'], expiresAt },
    cardBindings: [
      { cardId: 'c-21', callId: 'r192-call-note', turnId: 't-qa1', attachedAt: T0 },
      { cardId: 'c-22', callId: 'r192-call-text', turnId: 't-qa1', attachedAt: T0 },
    ],
  });
  const t2 = topicOf(2, { title: 'R192 卡片之后的后续长对话', updatedAt: T0 - 200 });
  const noteCard = cardOf('c-21', '中段多选补充说明卡', {
    hint: '请选择并填写补充说明。', mode: 'multi', allowNote: true,
    items: [
      { id: 'opt-a', label: '今晚 22:00 小流量灰度', defaultChecked: true, description: '先观察错误率与延迟十五分钟。' },
      { id: 'opt-b', label: '保留上一版本镜像可回滚', description: '回滚窗口内随时可切回。' },
      { id: 'opt-c', label: '通知值班群与发布负责人', description: '发布与回滚均同步通知。' },
    ],
  });
  const textCard = cardOf('c-22', '中段文字问答卡', {
    hint: '请填写你的回答。', mode: 'text', allowNote: false,
    items: [{ id: 'quick-a', label: '保持灰度节奏', recommended: true, description: '沿用当前灰度节奏继续观察。' }],
    actions: [{ id: 'submit', label: '提交回答', kind: 'primary', submitsSelections: true }],
  });
  return {
    readUpToSeq: 0, topics: [t1, t2],
    choices: { version: 1, agentId: 'a1', nextSeq: 30, archivedAt: null, updatedAt: T0, cards: { 'c-21': noteCard, 'c-22': textCard } },
    rounds: {
      'qa-1': [roundsText(1, 'R192 中段卡片上文', 7, 'R192-CARD-ROUND-MARKER')],
      'qa-2': [roundsText(2, 'R192 卡片之后的后续长文', 28, 'R192-AFTER-CARD-LONG-MARKER')],
    },
  };
}

async function r192Metrics(page, inputLabel = null, cardId = null) {
  return page.evaluate(({ inputLabel: label, cardId: id }) => {
    const box = selector => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
    };
    const root = document.querySelector('[data-testid="qa-focus-screen"]');
    const scroll = document.querySelector('[data-testid="qa-focus-scroll"]');
    const content = scroll?.querySelector('[data-scroll-content="true"]');
    return {
      innerHeight: window.innerHeight,
      vvHeight: window.visualViewport?.height ?? null,
      root: box('[data-testid="qa-focus-screen"]'),
      rootPaddingBottom: root ? getComputedStyle(root).paddingBottom : null,
      scroll: box('[data-testid="qa-focus-scroll"]'),
      toolbar: box('[data-testid="qa-focus-toolbar"]'),
      followup: box('[data-testid="qa-followup-input"]'),
      card: id ? box(`[data-testid="qa-focus-choices-${id}"]`) : null,
      input: label ? box(`textarea[aria-label="${label}"]`) : null,
      contentPaddingBottom: content ? getComputedStyle(content).paddingBottom : null,
      scrollTop: scroll ? scroll.scrollTop : null,
      scrollHeight: scroll ? scroll.scrollHeight : null,
      clientHeight: scroll ? scroll.clientHeight : null,
      maxScroll: scroll ? Math.max(0, scroll.scrollHeight - scroll.clientHeight) : null,
      activeLabel: document.activeElement?.getAttribute?.('aria-label') ?? null,
    };
  }, { inputLabel, cardId });
}

async function r192Seed(page, view, spec) {
  await seed(page, view, spec);
  await page.evaluate(() => { window.fixture.setSimulatedKeyboardHeight(0); });
}
async function r192SetKeyboard(page, height) {
  await page.evaluate(h => { window.fixture.setSimulatedKeyboardHeight(h); }, height);
}
async function r192WaitPadding(page, expected) {
  await page.waitForFunction(value => {
    const root = document.querySelector('[data-testid="qa-focus-screen"]');
    return !!root && getComputedStyle(root).paddingBottom === value;
  }, `${expected}px`, { timeout: 4000 }).catch(async () => {
    throw new Error(`等待 R192 paddingBottom=${expected}px 超时，当前=${JSON.stringify(await r192Metrics(page))}`);
  });
}

for (const view of R192_VIEWPORTS) {
  const { tag } = view;
  await check(`${tag} R192-A 底栏追问：visualViewport 软键盘弹起 paddingBottom=遮挡高并真实抬起底栏/收缩 ScrollView；宿主已收缩不双倍，0→300 仍自动滚到底部`, async () => {
    const errors = [];
    const opened = await openClient(view, errors);
    try {
      const { page } = opened;
      await r192Seed(page, view, r192FollowScenario());
      await pill(page).click();
      await focus(page).waitFor({ state: 'visible' });
      await screen(page).waitFor({ state: 'visible' });
      await page.waitForFunction(() => {
        const marker = document.querySelector('[data-testid="qa-focus-screen"]')?.textContent ?? '';
        const scroll = document.querySelector('[data-testid="qa-focus-scroll"]');
        return marker.includes('R192-FOLLOW-LONG-MARKER') && !!scroll && scroll.scrollHeight > scroll.clientHeight + 120;
      }, null, { timeout: 8000 });
      await page.waitForTimeout(160);
      let m = await r192Metrics(page);
      assert.equal(m.innerHeight, 844, '390×844 视口');
      assert.equal(m.rootPaddingBottom, '0px', '键盘未弹起根 paddingBottom=0');
      const toolbarBottomBefore = m.toolbar.bottom;
      assert.ok(toolbarBottomBefore >= 840, `弹键盘前底栏贴屏底: ${toolbarBottomBefore}`);
      const scrollHeightBefore = m.scroll.height;
      assert.ok(scrollHeightBefore > 300, `底栏上方 ScrollView 有可视高度: ${scrollHeightBefore}`);

      // 正常 overlay：键盘弹起 300 → 根 paddingBottom=300，底栏真实上移贴键盘上沿，ScrollView 被压缩 300。
      await r192SetKeyboard(page, R192_KEYBOARD_HEIGHT);
      await r192WaitPadding(page, R192_KEYBOARD_HEIGHT);
      // S-01：等待 ScrollView 实际 clientHeight 收缩到位，替代固定 sleep 避免竞态
      await page.waitForFunction((beforeH) => {
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        return !!sc && sc.clientHeight < beforeH - 250;
      }, scrollHeightBefore, { timeout: 4000 });
      m = await r192Metrics(page);
      const keyboardTop = 844 - R192_KEYBOARD_HEIGHT;
      assert.equal(m.vvHeight, 544, 'visualViewport.height=844-300=544');
      assert.equal(m.rootPaddingBottom, '300px', '真实 visualViewport 遮挡 → 根 paddingBottom=300px');
      assert.ok(m.toolbar.bottom <= keyboardTop + 4 && m.toolbar.bottom >= keyboardTop - 2, `底栏整体上移贴齐键盘上沿: toolbar.bottom=${m.toolbar.bottom} keyboardTop=${keyboardTop}`);
      assert.ok(m.toolbar.bottom < toolbarBottomBefore - 250, `底栏真实上移约 300px: before=${toolbarBottomBefore} after=${m.toolbar.bottom}`);
      assert.ok(m.scroll.bottom <= m.toolbar.top + 1, `ScrollView 底部止于底栏上沿: scroll.bottom=${m.scroll.bottom} toolbar.top=${m.toolbar.top}`);
      assert.ok(m.scroll.height < scrollHeightBefore - 250, `ScrollView 可视高度真实收缩约 300px: before=${scrollHeightBefore} after=${m.scroll.height}`);
      assert.ok(m.followup && m.followup.bottom <= keyboardTop + 1, `底栏追问输入框完整位于键盘上方: ${JSON.stringify(m.followup)}`);
      assert.ok(m.followup.top >= m.toolbar.top - 1 && m.followup.bottom <= m.toolbar.bottom + 1, '底栏追问输入框完整处于已上移的底栏内');
      assert.equal(m.contentPaddingBottom, '28px', '底栏追问无卡片聚焦时 content paddingBottom 保持基础 28px');

      // 真实鼠标点击底栏追问输入框（键盘已在上方）→ 聚焦触发聊天列表滚到底部，最新内容紧贴底栏上方。
      await page.evaluate(() => {
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        sc.scrollTop = 0; sc.dispatchEvent(new Event('scroll'));
      });
      await page.mouse.click(m.followup.left + m.followup.width / 2, m.followup.top + m.followup.height / 2);
      await page.waitForFunction(() => {
        const input = document.querySelector('textarea[aria-label="继续追问"]');
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        return !!input && document.activeElement === input && !!sc
          && Math.abs(sc.scrollTop - Math.max(0, sc.scrollHeight - sc.clientHeight)) <= 3;
      }, null, { timeout: 4000 }).catch(async () => { throw new Error(`底栏追问聚焦未自动滚到底部: ${JSON.stringify(await r192Metrics(page))}`); });
      m = await r192Metrics(page);
      assert.equal(m.activeLabel, '继续追问', '底栏追问真实获焦');
      assert.ok(Math.abs(m.scrollTop - m.maxScroll) <= 3, `底栏追问聚焦滚到底部: scrollTop=${m.scrollTop} max=${m.maxScroll}`);
      assert.ok(m.followup.bottom <= keyboardTop + 1 && m.followup.top >= m.toolbar.top - 1, '聚焦后底栏追问仍在键盘上方底栏内');
      await page.keyboard.type('R192 follow typed');
      assert.equal(await page.locator('textarea[aria-label="继续追问"]').inputValue(), 'R192 follow typed', '键盘上方底栏可真实键入');
      await page.screenshot({ path: join(evidenceDir, `r192-${tag}-followup-keyboard.png`) });

      // 键盘收起：paddingBottom 归零，底栏回屏底；输入框保持焦点。
      await r192SetKeyboard(page, 0);
      await r192WaitPadding(page, 0);
      await page.waitForFunction((beforeH) => {
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        return !!sc && Math.abs(sc.clientHeight - beforeH) <= 4;
      }, scrollHeightBefore, { timeout: 4000 });
      m = await r192Metrics(page);
      assert.equal(m.rootPaddingBottom, '0px', '键盘收起 paddingBottom 归零');
      assert.ok(m.toolbar.bottom >= 840, `键盘收起底栏回到底部: ${m.toolbar.bottom}`);
      assert.equal(m.activeLabel, '继续追问', '模拟收起不改变输入框焦点');

      // 宿主/浏览器已把根收缩到 visualViewport.height=544：paddingBottom 必须为 0（不双倍顶起），
      // 但保持焦点时键盘 0→300 仍必须由真实 QaCuratedFocusScreen 入口联动自动滚到底部（旧入口漏迁 effect 时此处 scrollTop 仍为 0）。
      await page.evaluate(() => { document.querySelector('[data-testid="qa-v3-screen-host"]').style.height = '544px'; });
      await page.waitForFunction((beforeH) => {
        const root = document.querySelector('[data-testid="qa-focus-screen"]');
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        return !!root && Math.abs(root.getBoundingClientRect().height - 544) <= 1 && !!sc && sc.clientHeight < beforeH - 250;
      }, scrollHeightBefore, { timeout: 4000 }).catch(async () => { throw new Error(`宿主收缩到 544px 后根/ScrollView 未跟随: ${JSON.stringify(await r192Metrics(page))}`); });
      await page.evaluate(() => {
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        sc.scrollTop = 0; sc.dispatchEvent(new Event('scroll'));
      });
      m = await r192Metrics(page);
      assert.equal(m.activeLabel, '继续追问', '宿主收缩后输入框仍保持焦点');
      assert.ok(m.scrollTop === 0, `复位后外层位于顶部: ${m.scrollTop}`);
      await r192SetKeyboard(page, R192_KEYBOARD_HEIGHT);
      await page.waitForFunction(() => {
        const root = document.querySelector('[data-testid="qa-focus-screen"]');
        return !!root && window.visualViewport.height === 544 && getComputedStyle(root).paddingBottom === '0px';
      }, null, { timeout: 4000 }).catch(async () => { throw new Error(`宿主已收缩到 544 时仍错误叠加 paddingBottom: ${JSON.stringify(await r192Metrics(page))}`); });
      await page.waitForFunction(() => {
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        return !!sc && Math.abs(sc.scrollTop - Math.max(0, sc.scrollHeight - sc.clientHeight)) <= 3;
      }, null, { timeout: 4000 }).catch(async () => { throw new Error(`宿主已收缩不补 padding 时，保持聚焦的底栏追问在键盘 0→300 未触发自动滚到底部: ${JSON.stringify(await r192Metrics(page))}`); });
      m = await r192Metrics(page);
      assert.equal(m.rootPaddingBottom, '0px', '根高度已等于 vv.height=544 不重复叠加 paddingBottom');
      assert.ok(m.root.height <= 545, `根高度保持 544 未被 padding 顶起: ${m.root.height}`);
      assert.ok(m.toolbar.bottom <= keyboardTop + 4 && m.toolbar.bottom >= keyboardTop - 2, `宿主已收缩时底栏自然贴键盘上沿: ${m.toolbar.bottom}`);
      assert.ok(Math.abs(m.scrollTop - m.maxScroll) <= 3, `键盘 0→300 真实联动滚到底部: scrollTop=${m.scrollTop} max=${m.maxScroll}`);
      assert.ok(m.followup.bottom <= m.toolbar.bottom + 1 && m.followup.top >= m.toolbar.top - 1, '底栏追问完整位于随键盘上移的底栏内');
      assert.deepEqual(errors, [], 'zero console/page errors');
    } finally { await opened.context.close().catch(() => {}); }
  });

  await check(`${tag} R192-B 聊天记录中间卡片：键盘已弹起时点按被裁剪的补充说明输入框，按卡片真实几何精确 scrollTo 留在底栏上方；底部留余量、多行增高继续跟随；文字问答输入同样可见可键入`, async () => {
    const errors = [];
    const opened = await openClient(view, errors);
    try {
      const { page } = opened;
      await r192Seed(page, view, r192MiddleCardScenario());
      assert.match((await pill(page).innerText()).trim(), /问答 · 2/, '两个未完成条目均点亮胶囊');
      await pill(page).click();
      await focus(page).waitFor({ state: 'visible' });
      await screen(page).waitFor({ state: 'visible' });
      await page.waitForFunction(() => {
        const text = document.querySelector('[data-testid="qa-focus-screen"]')?.textContent ?? '';
        return text.includes('R192-CARD-ROUND-MARKER') && text.includes('R192-AFTER-CARD-LONG-MARKER')
          && !!document.querySelector('[data-testid="qa-focus-card-c-21"]') && !!document.querySelector('[data-testid="qa-focus-card-c-22"]');
      }, null, { timeout: 8000 });
      await page.waitForTimeout(220);
      // 待确认首卡自动定位可能已把 c-21 置于视口上部；弹起真实 visualViewport 软键盘。
      await r192SetKeyboard(page, R192_KEYBOARD_HEIGHT);
      await r192WaitPadding(page, R192_KEYBOARD_HEIGHT);
      await page.waitForTimeout(160);
      const keyboardTop = 844 - R192_KEYBOARD_HEIGHT;

      // 将 c-21 的补充说明输入框滚到仅顶部 28px 露出在底栏上沿（模拟用户真实滑到中段卡片准备点按输入）。
      const clip = await page.evaluate(() => {
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        const input = document.querySelector('textarea[aria-label="补充说明"]');
        const sr = sc.getBoundingClientRect();
        const ir = input.getBoundingClientRect();
        const visible = 28;
        const delta = ir.top - (sr.bottom - visible);
        sc.scrollTop += delta;
        sc.dispatchEvent(new Event('scroll'));
        const after = input.getBoundingClientRect();
        return { scrollTop: sc.scrollTop, top: after.top, bottom: after.bottom, left: after.left, width: after.width, scrollBottom: sr.bottom, height: after.height };
      });
      assert.ok(clip.top >= clip.scrollBottom - 36 && clip.top < clip.scrollBottom - 12, `点按前仅顶部露出、底部被底栏裁剪: ${JSON.stringify(clip)}`);
      assert.ok(clip.bottom > clip.scrollBottom + 4, `点按前输入框底部仍在可视区外: ${JSON.stringify(clip)}`);
      const before = await r192Metrics(page, '补充说明', 'c-21');
      assert.equal(before.activeLabel, null, '点按前无输入框聚焦');
      assert.equal(before.contentPaddingBottom, '28px', '键盘激活但尚未聚焦卡片时 content paddingBottom 仍为基础 28px');
      assert.ok(before.scrollTop < before.maxScroll - 20, `初始仍可继续向下滚动（中段卡片之后有长历史）: ${before.scrollTop}/${before.maxScroll}`);

      // 真实指针点击露出的 28px；不使用 locator.click 的自动滚动，避免掩盖应用自身聚焦滚动。
      await page.mouse.click(clip.left + Math.min(40, clip.width / 2), clip.top + 10);
      await page.waitForFunction(() => {
        const input = document.querySelector('textarea[aria-label="补充说明"]');
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        const tb = document.querySelector('[data-testid="qa-focus-toolbar"]');
        if (!input || !sc || !tb || document.activeElement !== input) return false;
        const ir = input.getBoundingClientRect(); const sr = sc.getBoundingClientRect(); const tr = tb.getBoundingClientRect();
        return ir.top >= sr.top - 1 && ir.bottom <= sr.bottom + 1 && ir.bottom <= tr.top + 1;
      }, null, { timeout: 2200 }).catch(async () => {
        throw new Error(`中间卡片补充说明聚焦后未精确滚入键盘/底栏上方可视区（旧代码盲目 scrollToEnd 会把中段卡片顶出视口）: ${JSON.stringify(await r192Metrics(page, '补充说明', 'c-21'))}`);
      });
      let m = await r192Metrics(page, '补充说明', 'c-21');
      assert.equal(m.activeLabel, '补充说明', '补充说明输入框真实获焦');
      assert.ok(m.input.top >= m.scroll.top - 1, `输入框顶部在 ScrollView 可视区内: input.top=${m.input.top} scroll.top=${m.scroll.top}`);
      assert.ok(m.input.bottom <= m.scroll.bottom + 1, `输入框底部未被底栏遮挡: input.bottom=${m.input.bottom} scroll.bottom=${m.scroll.bottom}`);
      assert.ok(m.input.bottom <= m.toolbar.top + 1 && m.input.bottom <= keyboardTop + 1, `输入框完整位于底栏与键盘上方: input.bottom=${m.input.bottom} toolbar.top=${m.toolbar.top} keyboardTop=${keyboardTop}`);
      assert.ok(m.scrollTop > clip.scrollTop, `聚焦后按需向下精确滚动: before=${clip.scrollTop} after=${m.scrollTop}`);
      assert.ok(m.scrollTop < m.maxScroll - 20, `精确 scrollTo 中段卡片而非滚到底部: scrollTop=${m.scrollTop} max=${m.maxScroll}`);
      assert.ok(Number.parseFloat(m.contentPaddingBottom) >= R192_KEYBOARD_HEIGHT, `键盘激活聚焦卡片时 ScrollView 内容底部留足可滚动余量: paddingBottom=${m.contentPaddingBottom}`);
      assert.ok(m.card && m.card.bottom >= m.input.bottom, `卡片几何覆盖输入框: card=${JSON.stringify(m.card)} input=${JSON.stringify(m.input)}`);
      const noteHeightBefore = m.input.height;
      const scrollTopBeforeGrow = m.scrollTop;
      await page.screenshot({ path: join(evidenceDir, `r192-${tag}-middle-card-focused.png`) });

      // 多行输入让卡片内补充说明从 1 行自然增高到 8 行：卡片真实高度增长后必须继续滚动让正在输入的光标/文本留在键盘上方。
      const lines8 = Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 行补充说明：卡片输入随键盘与多行增高保持可见`).join('\n');
      await page.locator('textarea[aria-label="补充说明"]').fill(lines8);
      await page.waitForFunction(prev => {
        const input = document.querySelector('textarea[aria-label="补充说明"]');
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        const tb = document.querySelector('[data-testid="qa-focus-toolbar"]');
        if (!input || !sc || !tb || document.activeElement !== input) return false;
        const ir = input.getBoundingClientRect(); const sr = sc.getBoundingClientRect(); const tr = tb.getBoundingClientRect();
        return ir.height > prev.height + 40 && sc.scrollTop > prev.scrollTop + 10
          && ir.top >= sr.top - 1 && ir.bottom <= sr.bottom + 1 && ir.bottom <= tr.top + 1;
      }, { height: noteHeightBefore, scrollTop: scrollTopBeforeGrow }, { timeout: 3000 }).catch(async () => {
        throw new Error(`卡片输入框多行增高后未继续跟随滚动留在键盘上方: ${JSON.stringify(await r192Metrics(page, '补充说明', 'c-21'))}`);
      });
      m = await r192Metrics(page, '补充说明', 'c-21');
      assert.equal(m.activeLabel, '补充说明', '多行输入保持焦点');
      assert.equal(await page.locator('textarea[aria-label="补充说明"]').inputValue(), lines8, '8 行补充说明草稿真实写入');
      assert.ok(m.input.height > noteHeightBefore + 40, `补充说明输入框真实增高: before=${noteHeightBefore} after=${m.input.height}`);
      assert.ok(m.input.bottom <= m.toolbar.top + 1 && m.input.bottom <= keyboardTop + 1, '增高后输入框底部仍在底栏与键盘上方');
      assert.ok(m.scrollTop > scrollTopBeforeGrow, `增高后自动继续向下滚动: before=${scrollTopBeforeGrow} after=${m.scrollTop}`);
      assert.ok(m.scrollTop < m.maxScroll - 20, `仍未盲目滚到底部: scrollTop=${m.scrollTop} max=${m.maxScroll}`);
      assert.ok(Number.parseFloat(m.contentPaddingBottom) >= R192_KEYBOARD_HEIGHT, '底部可滚动余量持续保留');
      await page.screenshot({ path: join(evidenceDir, `r192-${tag}-middle-card-grown.png`) });

      // 文字问答卡（text 模式）同样位于聊天记录中段：把「回答内容」输入框滑到仅顶部露出后真实点按聚焦。
      const textClip = await page.evaluate(() => {
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        const input = document.querySelector('textarea[aria-label="回答内容"]');
        const sr = sc.getBoundingClientRect();
        const ir = input.getBoundingClientRect();
        const visible = 24;
        const delta = ir.top - (sr.bottom - visible);
        sc.scrollTop += delta;
        sc.dispatchEvent(new Event('scroll'));
        const after = input.getBoundingClientRect();
        return { scrollTop: sc.scrollTop, top: after.top, bottom: after.bottom, left: after.left, width: after.width, scrollBottom: sr.bottom, height: after.height };
      });
      assert.ok(textClip.top >= textClip.scrollBottom - 32 && textClip.top < textClip.scrollBottom - 8, `文字问答点按前仅顶部露出: ${JSON.stringify(textClip)}`);
      assert.ok(textClip.bottom > textClip.scrollBottom + 4, `文字问答点按前底部被裁剪: ${JSON.stringify(textClip)}`);
      await page.mouse.click(textClip.left + Math.min(40, textClip.width / 2), textClip.top + 10);
      await page.waitForFunction(() => {
        const input = document.querySelector('textarea[aria-label="回答内容"]');
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        const tb = document.querySelector('[data-testid="qa-focus-toolbar"]');
        if (!input || !sc || !tb || document.activeElement !== input) return false;
        const ir = input.getBoundingClientRect(); const sr = sc.getBoundingClientRect(); const tr = tb.getBoundingClientRect();
        return ir.top >= sr.top - 1 && ir.bottom <= sr.bottom + 1 && ir.bottom <= tr.top + 1;
      }, null, { timeout: 2200 }).catch(async () => {
        throw new Error(`中段文字问答输入框聚焦后未滚入键盘/底栏上方可视区: ${JSON.stringify(await r192Metrics(page, '回答内容', 'c-22'))}`);
      });
      m = await r192Metrics(page, '回答内容', 'c-22');
      assert.equal(m.activeLabel, '回答内容', '文字问答输入框真实获焦');
      assert.ok(m.input.top >= m.scroll.top - 1 && m.input.bottom <= m.scroll.bottom + 1, `文字问答输入框完整处于 ScrollView 可视区: input=${JSON.stringify(m.input)} scroll=${JSON.stringify(m.scroll)}`);
      assert.ok(m.input.bottom <= m.toolbar.top + 1 && m.input.bottom <= keyboardTop + 1, `文字问答输入框完整位于底栏与键盘上方: input.bottom=${m.input.bottom} toolbar.top=${m.toolbar.top}`);
      assert.ok(m.scrollTop < m.maxScroll - 20, `文字问答同样精确 scrollTo 而非滚到底部: scrollTop=${m.scrollTop} max=${m.maxScroll}`);
      assert.ok(Number.parseFloat(m.contentPaddingBottom) >= R192_KEYBOARD_HEIGHT, '文字问答聚焦时底部可滚动余量仍保留');
      await page.keyboard.type('R192 text answer');
      assert.equal(await page.locator('textarea[aria-label="回答内容"]').inputValue(), 'R192 text answer', '文字问答输入框在键盘上方可真实键入');
      await page.screenshot({ path: join(evidenceDir, `r192-${tag}-middle-text-card.png`) });
      assert.deepEqual(errors, [], 'zero console/page errors');
    } finally { await opened.context.close().catch(() => {}); }
  });
}

/* --------------------- Mark-Read Auto-Leave (Desktop + Mobile Real Edge) --------------------- */
for (const view of VIEWPORTS) {
  const { tag } = view;
  await check(`${tag} MARK-READ-1 纯未读问答点「✓ 已读」立即自动返回主聊天界面且胶囊隐藏`, async () => {
    const errors = [];
    const opened = await openClient(view, errors);
    try {
      const { page } = opened;
      const topics = [
        topicOf(1, { title: '已完成历史', unreadAssistant: false, settledAt: T0 - 5000, entrySeq: 1 }),
        topicOf(2, { title: '纯未读待确认已读', unreadAssistant: true, entrySeq: 2, revision: 3 }),
      ];
      await seed(page, view, {
        readUpToSeq: 1,
        topics,
        choices: { version: 1, agentId: 'a1', nextSeq: 10, archivedAt: null, updatedAt: T0, cards: {} },
        rounds: { 'qa-2': [roundsText(2, '纯未读待确认已读', 2, 'MARK-READ-PURE-MARKER')] },
      });
      assert.match((await pill(page).innerText()).trim(), /问答 · 1/, '打开前胶囊显示 1 条未读');
      await openFocus(page);
      await page.getByText('MARK-READ-PURE-MARKER', { exact: false }).first().waitFor({ state: 'visible' });
      const readBtn = page.locator('[data-testid="qa-mark-read"]');
      await readBtn.waitFor({ state: 'visible' });
      assert.equal(await readBtn.isDisabled(), false);
      const started = Date.now();
      await readBtn.click();
      // 清零后无需手动按 Esc，必须自动关闭专注页返回主聊天界面
      await main(page).waitFor({ state: 'visible', timeout: 2000 });
      await focus(page).waitFor({ state: 'detached', timeout: 2000 });
      assert.ok(Date.now() - started < 2000, '点已读清零后立即自动回主');
      await page.waitForTimeout(160);
      assert.equal(await pill(page).count(), 0, '回主后胶囊自动隐藏');
      const state = await page.evaluate(() => ({
        openAgentCalls: window.fixture.openAgentCalls.slice(),
        meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
        markReads: window.fixture.qaV3Calls.filter(c => c.input.action === 'mark_read').length,
      }));
      assert.equal(state.markReads, 1, '发出一次权威 mark_read');
      assert.equal(state.openAgentCalls.length, 1, '调用一次 navigation.openAgent 自动回主');
      assert.equal(state.meta['session-workbench-qa']?.topics?.['qa-2']?.unreadAssistant, false);
      assert.equal(state.meta['session-workbench-qa']?.review?.unreadCount ?? 0, 0);
      assert.deepEqual(errors, [], 'zero console/page errors');
    } finally { await opened.context.close().catch(() => {}); }
  });

  await check(`${tag} v0.8.12 MARK-READ-2 同时有未读问答和待确认卡时隐藏「✓ 已读」；用户触碰卡片并发送后卡片+纯未读一并归零、立刻回主、胶囊隐藏`, async () => {
    const errors = [];
    const opened = await openClient(view, errors);
    try {
      const { page } = opened;
      const c51 = cardOf('c-51', '保留原位的待确认卡', {
        mode: 'multi',
        items: [{ id: 'opt-a', label: '继续灰度' }, { id: 'opt-b', label: '全量发布' }],
      });
      const topics = [
        topicOf(1, { title: '纯未读说明', unreadAssistant: true, entrySeq: 1, revision: 2 }),
        topicOf(2, {
          title: '待确认卡事项', unreadAssistant: true, entrySeq: 2, revision: 2,
          awaiting: { cardIds: ['c-51'], expiresAt: T0 + 30 * 60_000 },
          cardBindings: [{ cardId: 'c-51', callId: 'call-51', turnId: 't-qa2', attachedAt: T0, roundSeq: 1 }],
        }),
      ];
      await seed(page, view, {
        readUpToSeq: 0,
        topics,
        choices: { version: 1, agentId: 'a1', nextSeq: 52, archivedAt: null, updatedAt: T0, cards: { 'c-51': c51 } },
        rounds: {
          'qa-1': [roundsText(1, '纯未读说明', 1, 'MARK-READ-MIX-PURE')],
          'qa-2': [roundsText(2, '待确认卡事项', 1, 'MARK-READ-MIX-CARD')],
        },
      });
      assert.match((await pill(page).innerText()).trim(), /问答 · 2/, '打开前胶囊计 2 条');
      await openFocus(page);
      await page.getByText('MARK-READ-MIX-PURE', { exact: false }).first().waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-51"]').waitFor({ state: 'visible' });
      // v0.8.12 Plan A：有待处理卡片时隐藏「✓ 已读」，纯未读仍未消费，等本次发送一并清零。
      assert.equal(await page.locator('[data-testid="qa-mark-read"]').count(), 0, '待处理卡片存在时隐藏 ✓已读');
      assert.equal(await focus(page).count(), 1);
      assert.equal(await main(page).count(), 0);
      let state = await page.evaluate(() => ({
        markReads: window.fixture.qaV3Calls.filter(c => c.input.action === 'mark_read').length,
        meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
      }));
      assert.equal(state.markReads, 0, '隐藏 ✓已读 后绝无 mark_read 调用');
      assert.equal(state.meta['session-workbench-qa']?.topics?.['qa-1']?.unreadAssistant, true, '纯未读此时尚未被消费');
      // 用户显式勾选待确认卡并发送 → 卡片提交 + 纯未读游标一并送达，全部归零立刻回主。
      await page.locator('[data-testid="qa-focus-card-c-51"] [role="checkbox"][aria-label="继续灰度"]').click();
      await page.locator('[data-testid="qa-followup-send"]').click();
      await main(page).waitFor({ state: 'visible', timeout: 2500 });
      await focus(page).waitFor({ state: 'detached', timeout: 2500 });
      await page.waitForTimeout(160);
      state = await page.evaluate(() => ({
        openAgentCalls: window.fixture.openAgentCalls.slice(),
        meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
        sends: window.fixture.qaV3BatchSends.slice(),
      }));
      assert.equal(state.openAgentCalls.length, 1, '本屏全部处理完毕后自动回主一次');
      assert.equal(state.meta['session-workbench-qa']?.topics?.['qa-1']?.unreadAssistant, false, '纯未读已随本次发送落盘消费');
      assert.equal(state.meta['session-workbench-qa']?.topics?.['qa-2']?.awaiting, null, '待确认卡已提交收口');
      assert.equal(state.meta['session-workbench-qa']?.topics?.['qa-2']?.unreadAssistant, false);
      assert.equal(state.meta['session-workbench-qa']?.review?.actionableCount, 0);
      assert.deepEqual(state.sends[0].cards, ['c-51']);
      assert.deepEqual(state.sends[0].supersedeCardIds, []);
      assert.equal(await pill(page).count(), 0, '处理完剩余待确认卡后胶囊隐藏');
      assert.deepEqual(errors, [], 'zero console/page errors');
    } finally { await opened.context.close().catch(() => {}); }
  });

  await check(`${tag} MARK-READ-3 仅存旧版 qa-answers（无 v3 键）点「✓ 已读」同样自动返回主聊且不卡在「该问答事项不存在或暂不可用」`, async () => {
    const errors = [];
    const opened = await openClient(view, errors);
    try {
      const { page } = opened;
      await page.evaluate(({ viewMode, viewCompact, now }) => {
        const fixture = window.fixture;
        fixture.resetUiHost?.();
        fixture.resetQaV3?.();
        fixture.resetQaAnnotations?.();
        fixture.setTheme(viewMode);
        fixture.setLayout({ compact: viewCompact, platform: viewCompact ? 'ios' : 'web' });
        fixture.seedQaV3Raw('a1', {}, {});
        fixture.seedQaAnswers('a1', [{
          answerId: 'qa-1',
          question: '旧版纯问答：本次发布需要注意什么？',
          answer: 'LEGACY-ONLY-ANSWER-BODY：请确认镜像版本与回滚开关。',
          read: false,
          createdAt: now - 2000,
          updatedAt: now - 1000,
        }], now);
      }, { viewMode: view.mode, viewCompact: view.compact, now: T0 });
      assert.match((await pill(page).innerText()).trim(), /问答 · 1/, '旧版 qa-answers 点亮胶囊');
      await openFocus(page);
      await page.getByText('LEGACY-ONLY-ANSWER-BODY', { exact: false }).first().waitFor({ state: 'visible', timeout: 3000 });
      const readBtn = page.locator('[data-testid="qa-mark-read"]');
      await readBtn.waitFor({ state: 'visible' });
      assert.equal(await readBtn.isDisabled(), false);
      await readBtn.click();
      await main(page).waitFor({ state: 'visible', timeout: 2000 });
      await focus(page).waitFor({ state: 'detached', timeout: 2000 });
      await page.waitForTimeout(160);
      assert.equal(await pill(page).count(), 0, '旧版回答清空后胶囊隐藏');
      const bodyText = await page.evaluate(() => document.body?.innerText ?? '');
      assert.equal(bodyText.includes('该问答事项不存在或暂不可用'), false, '绝不出现卡死错误页');
      const state = await page.evaluate(() => ({
        openAgentCalls: window.fixture.openAgentCalls.slice(),
        meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
      }));
      assert.equal(state.openAgentCalls.length, 1, '旧版 qa-answers 标已读清零后自动回主');
      assert.equal(Object.keys(state.meta['session-workbench-qa-answers']?.items ?? {}).length, 0, '旧版 qa-answers 已清空');
      assert.equal(state.meta['session-workbench-qa'], undefined, '未伪造 v3 键');
      assert.deepEqual(errors, [], 'zero console/page errors');
    } finally { await opened.context.close().catch(() => {}); }
  });

  await check(`${tag} v0.8.12 F02/Rule A 只发底栏追问文字绝不伪造提交未触碰默认卡：原子 supersede 收口、立刻回主、胶囊归零；另开一次底栏为空点发送仍保留一键确认默认卡`, async () => {
    const errors = [];
    const opened = await openClient(view, errors);
    try {
      const { page } = opened;
      const expiresAt = T0 + 30 * 60_000;
      const c31 = cardOf('c-31', '默认推荐确认卡（未触碰不应被追问带走）', {
        mode: 'single',
        allowNote: true,
        items: [
          { id: 'recommended-a', label: '推荐方案 A', defaultChecked: true, recommended: true },
          { id: 'alt-b', label: '备选方案 B' },
        ],
        actions: [{ id: 'confirm', label: '确认', kind: 'primary', submitsSelections: true }],
      });
      await seed(page, view, {
        readUpToSeq: 0,
        topics: [topicOf(31, {
          title: 'F02 追问不误提交默认卡',
          unreadAssistant: true,
          entrySeq: 1,
          revision: 2,
          awaiting: { cardIds: ['c-31'], expiresAt },
          cardBindings: [{ cardId: 'c-31', callId: 'call-c-31', turnId: 't-qa31', attachedAt: T0, roundSeq: 1 }],
        })],
        choices: { version: 1, agentId: 'a1', nextSeq: 32, archivedAt: null, updatedAt: T0, cards: { 'c-31': c31 } },
        rounds: { 'qa-31': [roundsText(31, 'F02 追问不误提交默认卡', 2, 'F02-UNTOUCHED-DEFAULT-CARD')] },
      });
      await openFocus(page);
      await page.locator('[data-testid="qa-focus-card-c-31"]').waitFor({ state: 'visible' });
      // 不碰卡片，只在底栏输入追问文字并点击发送
      const followup = page.locator('[data-testid="qa-followup-input"]');
      await followup.fill('先问一个细节问题，暂时不确认上面这张卡');
      const send = page.locator('[data-testid="qa-followup-send"]');
      assert.equal(await send.isDisabled(), false);
      await send.click();
      await main(page).waitFor({ state: 'visible', timeout: 3000 });
      await focus(page).waitFor({ state: 'detached', timeout: 3000 });
      await page.waitForTimeout(200);
      const afterFollowup = await page.evaluate(() => ({
        batchInputs: (window.fixture.qaV3Calls ?? []).filter(c => c.input?.action === 'submit_batch').map(c => c.input),
        meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
        focusCount: document.querySelectorAll('[data-testid="qa-v3-screen-host"][data-screen="session-workbench-qa-focus"]').length,
        cardCount: document.querySelectorAll('[data-testid="qa-focus-card-c-31"]').length,
        openAgentCalls: window.fixture.openAgentCalls.slice(),
        pills: Array.from(document.querySelectorAll('[data-testid="qa-v3-pills"] button')).map(el => el.innerText),
      }));
      assert.equal(afterFollowup.batchInputs.length, 1);
      assert.deepEqual(afterFollowup.batchInputs[0].cards, [], '只输入底栏追问文字且卡片未触碰时，submit_batch.cards 必须为空数组');
      assert.equal(afterFollowup.batchInputs[0].text, '先问一个细节问题，暂时不确认上面这张卡');
      assert.equal(afterFollowup.batchInputs[0].text.includes('<session-workbench-choices'), false, '绝不发送伪造选择块');
      assert.deepEqual(afterFollowup.batchInputs[0].supersedeCardIds, ['c-31'], '未触碰默认卡随追问进入 supersedeCardIds 同事务收口');
      assert.equal(afterFollowup.meta['session-workbench-choices']?.cards?.['c-31']?.submission ?? null, null, '未触碰的默认勾选卡绝不能被提交');
      assert.equal(afterFollowup.meta['session-workbench-choices']?.cards?.['c-31']?.resolved?.reason, 'superseded', '卡片原子收口为 superseded 终态');
      assert.equal(afterFollowup.meta['session-workbench-qa']?.topics?.['qa-31']?.awaiting, null, '卡片所属主题 awaiting 已清零');
      assert.equal(afterFollowup.meta['session-workbench-qa']?.topics?.['qa-31']?.unreadAssistant, false);
      assert.equal(afterFollowup.meta['session-workbench-qa']?.review?.actionableCount, 0, 'actionableCount 归零');
      assert.equal(afterFollowup.focusCount, 0, '确认受理后立刻自动返回主聊天（面板已卸载）');
      assert.equal(afterFollowup.cardCount, 0, '未触碰卡不再留在面板');
      assert.equal(afterFollowup.openAgentCalls.length, 1, '自动回主调用一次');
      assert.equal(afterFollowup.pills.some(label => label.includes('问答')), false, '问答胶囊立即消失');

      // 另起一次全新用户会话（重新 seed，清空调用记录）：底栏无任何文字/批注/图片时直接点发送 → 保留 v0.8.10 一键确认默认卡。
      await seed(page, view, {
        readUpToSeq: 0,
        topics: [topicOf(31, {
          title: 'F02 底栏为空一键确认默认卡',
          unreadAssistant: true,
          entrySeq: 1,
          revision: 2,
          awaiting: { cardIds: ['c-31'], expiresAt },
          cardBindings: [{ cardId: 'c-31', callId: 'call-c-31', turnId: 't-qa31', attachedAt: T0, roundSeq: 1 }],
        })],
        choices: { version: 1, agentId: 'a1', nextSeq: 32, archivedAt: null, updatedAt: T0, cards: { 'c-31': c31 } },
        rounds: { 'qa-31': [roundsText(31, 'F02 底栏为空一键确认默认卡', 2, 'F02-EMPTY-BAR-QUICK-CONFIRM')] },
      });
      await openFocus(page);
      await page.locator('[data-testid="qa-focus-card-c-31"]').waitFor({ state: 'visible' });
      assert.equal(await page.locator('[data-testid="qa-followup-input"]').inputValue(), '', '底栏为空');
      assert.equal(await page.locator('[data-testid="qa-followup-send"]').isDisabled(), false, '存在默认勾选卡时底栏为空发送仍可一键确认');
      assert.equal(await page.locator('[data-testid="qa-focus-card-filled-c-31"]').count(), 1, '底栏为空时默认卡显示将一并发送');
      await page.locator('[data-testid="qa-followup-send"]').click();
      await main(page).waitFor({ state: 'visible', timeout: 2500 });
      await focus(page).waitFor({ state: 'detached', timeout: 2500 });
      const afterConfirm = await page.evaluate(() => ({
        batchInputs: (window.fixture.qaV3Calls ?? []).filter(c => c.input?.action === 'submit_batch').map(c => c.input),
        meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
        pills: Array.from(document.querySelectorAll('[data-testid="qa-v3-pills"] button')).map(el => el.innerText),
      }));
      assert.equal(afterConfirm.batchInputs.length, 1);
      assert.deepEqual(afterConfirm.batchInputs[0].cards, [{ cardId: 'c-31', actionId: 'confirm', selectedIds: ['recommended-a'] }], '底栏无追问内容时点发送保留一键确认默认卡');
      assert.equal(afterConfirm.batchInputs[0].supersedeCardIds ?? undefined, undefined, '全部 filled 已提交，无额外 supersede');
      assert.equal(afterConfirm.meta['session-workbench-choices']?.cards?.['c-31']?.submission?.delivery, 'sent');
      assert.deepEqual(afterConfirm.meta['session-workbench-choices']?.cards?.['c-31']?.submission?.selectedIds, ['recommended-a']);
      assert.equal(afterConfirm.meta['session-workbench-qa']?.topics?.['qa-31']?.awaiting, null);
      assert.equal(afterConfirm.pills.some(label => label.includes('问答')), false, '一键确认后胶囊同样立即消失');
      assert.deepEqual(errors, [], 'zero console/page errors');
    } finally { await opened.context.close().catch(() => {}); }
  });
}

for (const view of R192_VIEWPORTS) {
  const { tag } = view;
  await check(`${tag} F05 历史回放精确序列：聚焦底栏追问→键盘300→收起0且宿主缩至544→手动复位scrollTop=0(不重点击)→重弹300仍滚底且paddingBottom=0`, async () => {
    const errors = [];
    const opened = await openClient(view, errors);
    try {
      const { page } = opened;
      await r192Seed(page, view, r192FollowScenario());
      await pill(page).click();
      await focus(page).waitFor({ state: 'visible' });
      await screen(page).waitFor({ state: 'visible' });
      await page.waitForFunction(() => {
        const marker = document.querySelector('[data-testid="qa-focus-screen"]')?.textContent ?? '';
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        return marker.includes('R192-FOLLOW-LONG-MARKER') && !!sc && sc.scrollHeight > sc.clientHeight + 120;
      }, null, { timeout: 8000 });
      const box = (await r192Metrics(page)).followup;
      // 1) 点击底栏追问框获焦
      await page.mouse.click(box.left + box.width / 2, box.top + box.height / 2);
      await page.waitForFunction(() => document.activeElement?.getAttribute?.('aria-label') === '继续追问', null, { timeout: 3000 });
      // 2) setSimulatedKeyboardHeight(300)
      await r192SetKeyboard(page, R192_KEYBOARD_HEIGHT);
      await r192WaitPadding(page, R192_KEYBOARD_HEIGHT);
      await page.waitForFunction(() => {
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        return !!sc && Math.abs(sc.scrollTop - Math.max(0, sc.scrollHeight - sc.clientHeight)) <= 2;
      }, null, { timeout: 4000 });
      // 3) 收起到 0 且宿主收缩到 544
      await r192SetKeyboard(page, 0);
      await r192WaitPadding(page, 0);
      await page.evaluate(() => { document.querySelector('[data-testid="qa-v3-screen-host"]').style.height = '544px'; });
      await page.waitForFunction(() => {
        const root = document.querySelector('[data-testid="qa-focus-screen"]');
        return !!root && Math.abs(root.getBoundingClientRect().height - 544) <= 1;
      }, null, { timeout: 4000 });
      // 4) 手动把外层 scrollTop 复位为 0（焦点保留、不再点击）
      await page.evaluate(() => {
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        sc.scrollTop = 0;
        sc.dispatchEvent(new Event('scroll'));
      });
      let m = await r192Metrics(page);
      assert.equal(m.activeLabel, '继续追问', '焦点保持在底栏追问输入框，未重新点击');
      assert.equal(m.scrollTop, 0, '手动复位到 scrollTop=0');
      // 5) 键盘重弹到 300
      await r192SetKeyboard(page, R192_KEYBOARD_HEIGHT);
      await page.waitForFunction(() => {
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        const root = document.querySelector('[data-testid="qa-focus-screen"]');
        return !!sc && !!root && window.visualViewport?.height === 544
          && getComputedStyle(root).paddingBottom === '0px'
          && Math.abs(sc.scrollTop - Math.max(0, sc.scrollHeight - sc.clientHeight)) <= 2;
      }, null, { timeout: 4000 }).catch(async () => {
        throw new Error(`F05 键盘重弹未滚到底部: ${JSON.stringify(await r192Metrics(page))}`);
      });
      m = await r192Metrics(page);
      assert.equal(m.rootPaddingBottom, '0px', '根 paddingBottom 为 0px 不双倍顶起');
      assert.ok(Math.abs(m.scrollTop - m.maxScroll) <= 1.5, `键盘重弹必须滚到底: scrollTop=${m.scrollTop} maxScroll=${m.maxScroll}`);
      assert.deepEqual(errors, [], 'zero console/page errors');
    } finally { await opened.context.close().catch(() => {}); }
  });
}

console.log(`[r174-r3-audit-browser] ${count} checks passed, ${failures.length} failure(s), evidence: ${evidenceDir}`);
await browser.close();
await new Promise(resolve => server.close(resolve));
if (failures.length) process.exitCode = 1;
