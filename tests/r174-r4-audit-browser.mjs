import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { sanitizeError } from '../shared/sanitize.ts';

/**
 * R174 r4 surgical boundary real-Edge audit (#3 legacy_answer in curated direct stream):
 *  - capsule counts v3 unread + uncovered legacy qa-answers unread: 问答 · 2;
 *  - opening the unified focus renders BOTH unfinished entries in the same stream (v3 text + legacy answer);
 *  - explicit ✓已读 consumes both (v3 mark_read + legacy qa-answers mark_read), flips both in place to 已读,
 *    exit -> capsule zero/hidden; legacy answer item is durably removed;
 *  - explicit bottom 发送 also consumes visible legacy unread answers via legacy mark_read write-back, with the
 *    same in-place 已读 retention and zero capsule after exit;
 *  - runs real Edge/Chromium desktop-light 1280x900 + mobile-dark 390x844 against real production client/qa/*.
 */
const bundle = await build({
  entryPoints: ['tests/qa-v3-fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline',
  plugins: [{
    name: 'r174-r4-host',
    setup(builder) {
      builder.onResolve({ filter: /^(choices-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'r174-r4-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'r174-r4-test' }, async () => ({ contents: await readFile('tests/choices-host.jsx', 'utf8'), loader: 'jsx', resolveDir: process.cwd() }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:0;width:100%;max-width:100%;}body{font:16px system-ui;background:#f5f5f6;color:#252529;} *{box-sizing:border-box;} button{font:inherit;}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
const server = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.R174_R4_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-r174-r4-evidence');
await mkdir(evidenceDir, { recursive: true });

const browser = await launchHeadlessChromium();
let count = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS ${++count}: ${name}`);
  } catch (error) {
    failures.push({ name, raw: String(error instanceof Error ? error.message : error) });
    console.error(`FAIL: ${name}\n  ${sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error))}`);
  }
}

const VIEWPORTS = [
  { tag: 'desktop-light', viewport: { width: 1280, height: 900 }, mode: 'light', compact: false },
  { tag: 'mobile-dark', viewport: { width: 390, height: 844 }, mode: 'dark', compact: true, isMobile: true, hasTouch: true },
];
const T0 = Date.now();
const QA_META_KEY = 'session-workbench-qa-answers';

function topicOf(seq, opts = {}) {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: opts.entrySeq ?? seq, title: opts.title ?? `事项 ${seq}`,
    createdAt: T0 - 20_000 + seq, updatedAt: opts.updatedAt ?? T0 - 1000 + seq,
    settledAt: null, revision: 1, unreadAssistant: opts.unreadAssistant ?? true,
    awaiting: opts.awaiting ?? null, turnCount: 1, turnIds: [`t-qa${seq}`], lastAssistantTurnId: `t-qa${seq}`, cardBindings: [],
  };
}
function mixedLegacyAnswerScenario(nonce = '') {
  const v3Marker = `R4-V3-UNREAD-${nonce}`;
  const legacyMarker = `R4-LEGACY-ANSWER-${nonce}`;
  return {
    readUpToSeq: 0,
    topics: [topicOf(1, { title: 'v3 未读问答', entrySeq: 1 })],
    choices: { version: 1, agentId: 'a1', nextSeq: 20, archivedAt: null, updatedAt: T0, cards: {} },
    rounds: { 'qa-1': [{ turnId: 't-qa1', blocks: [
      { kind: 'text', role: 'user', text: '这是 v3 问用户的问题。' },
      { kind: 'text', role: 'assistant', text: `### v3 回复标题\n\n${v3Marker}\n\n这是 v3 的完整未读回复正文。` },
    ] }] },
    legacyAnswers: [{
      answerId: 'qa-7', question: `旧版未读问题：如何安全回滚？${nonce}`, answer: `旧版回答正文：先停写入，再切回上一版本。${legacyMarker}`,
      detail: '旧版补充细节：保留备份并验证数据一致性。', read: false, createdAt: T0 - 5000, updatedAt: T0 - 5000,
    }],
    v3Marker, legacyMarker,
  };
}

async function openClient(view, pageErrors) {
  const context = await browser.newContext({ viewport: view.viewport, ...(view.isMobile ? { isMobile: true, hasTouch: true } : {}) });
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
  await page.evaluate(({ view, spec, base }) => {
    const fixture = window.fixture;
    fixture.resetUiHost?.();
    fixture.resetQaV3?.();
    fixture.resetQaAnnotations?.();
    fixture.clearQaAnswers?.('a1');
    fixture.setTheme(view.mode);
    fixture.setLayout({ compact: view.compact, platform: view.compact ? 'ios' : 'web' });
    const { legacyAnswers, ...qaSpec } = spec;
    fixture.seedQaV3('a1', qaSpec);
    if (legacyAnswers?.length) fixture.seedQaAnswers('a1', legacyAnswers, base);
  }, { view: { mode: view.mode, compact: view.compact }, spec, base: T0 - 5000 });
}
async function openFocus(page) {
  await pill(page).click();
  await focus(page).waitFor({ state: 'visible' });
  await screen(page).waitFor({ state: 'visible' });
}
async function readAuthoritative(page) {
  return page.evaluate(key => {
    const meta = JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}');
    return { qa: meta['session-workbench-qa'] ?? null, answers: meta[key] ?? null, calls: window.fixture.qaCalls.slice() };
  }, QA_META_KEY);
}
async function expectBothVisible(page, spec) {
  const text = await screen(page).innerText();
  assert.ok(text.includes(spec.v3Marker), 'v3 unread reply is visible in the unified stream');
  assert.ok(text.includes('旧版未读问题：如何安全回滚？'), 'legacy_answer question is visible in the unified stream');
  assert.ok(text.includes('旧版回答正文：先停写入，再切回上一版本。'), 'legacy_answer answer body is visible');
  assert.ok(text.includes(spec.legacyMarker), 'legacy_answer unique marker is visible');
  assert.ok(text.includes('旧版补充细节：保留备份并验证数据一致性。'), 'legacy_answer detail tail is visible');
  assert.equal(await page.locator('[data-testid="qa-entry-qa-1"]').count(), 1, 'v3 entry present');
  assert.equal(await page.locator('[data-testid="qa-entry-legacy-answer-qa-7"]').count(), 1, 'legacy_answer entry present as a first-class curated stream entry');
}
async function expectBothReadInPlace(page, spec) {
  await page.waitForFunction(key => {
    const meta = JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}');
    const qa = meta['session-workbench-qa'];
    const answers = meta[key];
    return qa?.topics?.['qa-1']?.unreadAssistant === false && Object.keys(answers?.items ?? {}).length === 0;
  }, QA_META_KEY);
  await page.waitForTimeout(260);
  const statusV3 = page.locator('[data-testid="qa-entry-status-qa-1"]');
  const statusLegacy = page.locator('[data-testid="qa-entry-status-legacy-answer-qa-7"]');
  await statusV3.waitFor({ state: 'visible' });
  await statusLegacy.waitFor({ state: 'visible' });
  assert.equal((await statusV3.innerText()).trim(), '已读', 'v3 entry flips to 已读 in place in this visit');
  assert.equal((await statusLegacy.innerText()).trim(), '已读', 'legacy answer flips to 已读 in place in this visit');
  const retained = await screen(page).innerText();
  assert.ok(retained.includes(spec.v3Marker) && retained.includes(spec.legacyMarker), 'both consumed entries stay rendered (已读) until leaving, never yanked from viewport');
  assert.equal((await readAuthoritative(page)).calls.some(call => call.action === 'mark_read' && call.answerId === 'qa-7'), true, 'legacy qa-answers mark_read write-back was invoked');
}
async function exitAndAssertCapsuleGone(page, view) {
  await page.keyboard.press('Escape');
  await focus(page).waitFor({ state: 'detached' });
  await main(page).waitFor({ state: 'visible' });
  await page.waitForTimeout(260);
  assert.equal(await pill(page).count(), 0, 'capsule disappears at zero unread/pending (问答 · 2 -> 0)');
  const auth = await readAuthoritative(page);
  assert.equal(auth.answers?.items ? Object.keys(auth.answers.items).length : 0, 0, 'legacy answer is durably removed after explicit consumption');
  assert.equal(auth.qa?.topics?.['qa-1']?.unreadAssistant, false, 'v3 unread bit is durably consumed');
  assert.equal(auth.qa?.review?.unreadCount ?? 0, 0);
  assert.equal(auth.qa?.review?.pendingCount ?? 0, 0);
}

for (const view of VIEWPORTS) {
  await check(`${view.tag} R174-r4 #3a v3+legacy_answer 混合：胶囊 问答·2 → 直达流两条均可见 → ✓已读两条均消费并原位已读 → 退出胶囊归零隐藏`, async () => {
    const errors = [];
    const opened = await openClient(view, errors);
    try {
      const { page } = opened;
      const spec = mixedLegacyAnswerScenario('READ');
      await seed(page, view, spec);
      assert.equal((await pill(page).innerText()).trim(), '问答 · 2', 'capsule counts v3 unread + legacy_answer unread');
      await openFocus(page);
      await expectBothVisible(page, spec);
      const markRead = page.locator('[data-testid="qa-mark-read"]');
      await markRead.waitFor({ state: 'visible' });
      assert.equal(await markRead.isDisabled(), false, '✓已读 enabled for v3 + legacy_answer unread');
      await markRead.click();
      await expectBothReadInPlace(page, spec);
      await exitAndAssertCapsuleGone(page, view);
      assert.deepEqual(errors, [], 'zero console/page errors');
    } finally { await opened.context.close().catch(() => {}); }
  });

  await check(`${view.tag} R174-r4 #3b R184 v3+legacy_answer 混合：底栏发送秒级同步消费 v3 与 legacy 已读，全部答完自动返回主聊天且胶囊归零隐藏`, async () => {
    const errors = [];
    const opened = await openClient(view, errors);
    try {
      const { page } = opened;
      const spec = mixedLegacyAnswerScenario('SEND');
      await seed(page, view, spec);
      assert.equal((await pill(page).innerText()).trim(), '问答 · 2');
      await openFocus(page);
      await expectBothVisible(page, spec);
      const input = page.locator('[data-testid="qa-followup-input"]');
      await input.fill('请继续说明，并同步确认已读。');
      const send = page.locator('[data-testid="qa-followup-send"]');
      assert.equal(await send.isDisabled(), false);
      const started = Date.now();
      await send.click();
      await main(page).waitFor({ state: 'visible', timeout: 1500 });
      assert.ok(Date.now() - started < 1500, 'all-answered mixed send returns to main immediately');
      await focus(page).waitFor({ state: 'detached' });
      await page.waitForFunction(key => {
        const meta = JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}');
        const qa = meta['session-workbench-qa'];
        const answers = meta[key];
        return qa?.topics?.['qa-1']?.unreadAssistant === false && Object.keys(answers?.items ?? {}).length === 0;
      }, QA_META_KEY);
      await page.waitForFunction(() => (window.fixture.qaV3BatchSends?.length ?? 0) === 1);
      await page.waitForTimeout(120);
      assert.equal(await pill(page).count(), 0, 'capsule hides immediately at zero actionable');
      const auth = await readAuthoritative(page);
      assert.equal(auth.qa?.topics?.['qa-1']?.unreadAssistant, false, 'submit_batch text consumed visible v3 pure unread');
      assert.equal(auth.calls.some(call => call.action === 'mark_read' && call.answerId === 'qa-7'), true, 'legacy mark_read written back on successful bottom send');
      assert.equal(auth.qa?.review?.unreadCount ?? 0, 0);
      assert.equal(auth.qa?.review?.pendingCount ?? 0, 0);
      assert.equal(auth.answers?.items ? Object.keys(auth.answers.items).length : 0, 0, 'legacy answer durably consumed');
      assert.deepEqual(errors, [], 'zero console/page errors');
    } finally { await opened.context.close().catch(() => {}); }
  });
}

console.log(`[r174-r4-audit-browser] ${count} checks passed, ${failures.length} failure(s), evidence: ${evidenceDir}`);
await browser.close();
await new Promise(resolve => server.close(resolve));
if (failures.length) process.exitCode = 1;
