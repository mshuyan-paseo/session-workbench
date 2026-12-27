import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { sanitizeError } from '../shared/sanitize.ts';

/**
 * R184 REAL Edge/Chromium end-to-end (real production client/qa/curated focus + qa-v3 fixture host):
 *  A. same-topic continuation: opening snapshot renders only rounds after the persisted round boundary;
 *  B. slow sendPrompt (3000ms): answering every visible item returns to main immediately and the capsule is hidden
 *     at once, while the single background host delivery completes silently later;
 *  C. slow sendPrompt partial submission: focus stays mounted with the same ScrollView node/scrollTop and the
 *     answered card keeps its viewport position; remaining cards keep the capsule alive.
 * Desktop 1280×900 + mobile 390×844, real msedge via CA_BROWSER_CHANNEL.
 */
const bundle = await build({
  entryPoints: ['tests/qa-v3-fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline',
  plugins: [{
    name: 'r184-host',
    setup(builder) {
      builder.onResolve({ filter: /^(choices-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'r184-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'r184-test' }, async () => ({ contents: await readFile('tests/choices-host.jsx', 'utf8'), loader: 'jsx', resolveDir: process.cwd() }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:0;width:100%;max-width:100%;}body{font:16px system-ui;background:#f5f5f6;color:#252529;} *{box-sizing:border-box;} button{font:inherit;}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
const server = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.R184_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-r184-evidence');
await mkdir(evidenceDir, { recursive: true });

const browser = await launchHeadlessChromium();
let count = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS ${++count}: ${name}`);
  } catch (error) {
    const message = sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error));
    failures.push({ name, message });
    console.error(`FAIL: ${name}\n  ${process.env.R184_RAW_ERROR ? String(error?.message ?? error).slice(0, 7000) : message}`);
  }
}

const T0 = Date.now();
function topicOf(seq, opts = {}) {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: opts.entrySeq ?? seq, title: opts.title ?? `事项 ${seq}`,
    createdAt: T0 - 20_000 + seq, updatedAt: opts.updatedAt ?? T0 - 1000 + seq,
    settledAt: opts.settledAt ?? null, revision: opts.revision ?? 1, unreadAssistant: opts.unreadAssistant ?? true,
    awaiting: opts.awaiting ?? null, turnCount: opts.turnCount ?? 1, turnIds: opts.turnIds ?? [`t-qa${seq}`],
    lastAssistantTurnId: opts.lastAssistantTurnId ?? `t-qa${seq}`, cardBindings: opts.cardBindings ?? [],
    ...(opts.consumedUpToRoundSeq !== undefined ? { consumedUpToRoundSeq: opts.consumedUpToRoundSeq } : {}),
  };
}
function cardOf(cardId, title, extra = {}) {
  return {
    cardId, inputKey: `r184-input-${cardId}`, title, hint: extra.hint ?? '请选择后提交即可继续。', mode: extra.mode ?? 'single',
    allowNote: extra.allowNote ?? false, groups: [], items: extra.items, actions: extra.actions ?? [{ id: 'confirm', label: '确认发送', kind: 'primary', submitsSelections: true }],
    createdAt: T0 - 3000, expiresAt: T0 + 30 * 60_000, submission: null, resolved: null,
  };
}
function roundOf(turnId, marker, paragraphs = 3) {
  const paras = Array.from({ length: paragraphs }, (_, i) =>
    `R184 第 ${i + 1} 段：真实滚动填充文本，用于验证慢速后台投递期间问答面板原位保位、不回顶、不重挂载。`).join('\n\n');
  return {
    turnId,
    blocks: [
      { kind: 'text', role: 'user', text: `请处理：${marker}` },
      { kind: 'text', role: 'assistant', text: `### ${marker}\n\n${marker}-DETAIL\n\n${paras}` },
    ],
  };
}
const viewports = [
  { tag: 'desktop-light', mode: 'light', compact: false, viewport: { width: 1280, height: 900 } },
  { tag: 'mobile-dark', mode: 'dark', compact: true, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
];
const pill = page => page.locator('[data-testid="qa-v3-pills"] button');
const focus = page => page.locator('[data-testid="qa-v3-screen-host"][data-screen="session-workbench-qa-focus"]');
const main = page => page.locator('[data-testid="qa-v3-main"]');
const screen = page => page.locator('[data-testid="qa-focus-screen"]');
const scroll = page => page.locator('[data-testid="qa-focus-scroll"]');
async function openView(view, pageErrors) {
  const context = await browser.newContext({
    viewport: view.viewport,
    ...(view.isMobile ? { isMobile: true, hasTouch: true } : {}),
  });
  const page = await context.newPage();
  page.on('pageerror', error => pageErrors.push(`${view.tag} pageerror: ${error.stack ?? error.message}`));
  page.on('console', msg => { if (msg.type() === 'error') pageErrors.push(`${view.tag} console.error: ${msg.text()}`); });
  page.setDefaultTimeout(5000);
  await page.goto(url);
  return { context, page };
}
async function seed(page, view, spec) {
  // The host route may still be on the focus screen from the previous scenario; close it through the real host button.
  await page.evaluate(() => { document.querySelector('[data-testid="plugin-surface-close"]')?.click(); });
  await page.waitForTimeout(80);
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

function roundCursorScenario() {
  const expiresAt = T0 + 30 * 60_000;
  return {
    topics: [topicOf(27, {
      title: 'R184 同话题续轮', unreadAssistant: true, turnCount: 2, turnIds: ['t-r184-old', 't-r184-new'],
      lastAssistantTurnId: 't-r184-new', consumedUpToRoundSeq: 1,
      awaiting: { cardIds: ['c-53'], expiresAt },
      cardBindings: [{ cardId: 'c-53', callId: 'call-53', turnId: 't-r184-new', attachedAt: T0 }],
    })],
    choices: {
      version: 1, agentId: 'a1', nextSeq: 60, archivedAt: null, updatedAt: T0,
      cards: {
        'c-53': cardOf('c-53', '第二轮新卡片', {
          mode: 'single', items: [{ id: 'go', label: '按第二轮方案继续', defaultChecked: true }],
        }),
      },
    },
    rounds: {
      'qa-27': [
        roundOf('t-r184-old', 'OLD-CONSUMED-ROUND-MARKER', 2),
        roundOf('t-r184-new', 'NEW-ROUND-TWO-MARKER', 3),
      ],
    },
  };
}
function allAnsweredScenario() {
  const expiresAt = T0 + 30 * 60_000;
  return {
    topics: [topicOf(1, {
      title: 'R184 全部答完秒返', unreadAssistant: true,
      awaiting: { cardIds: ['c-1'], expiresAt },
      cardBindings: [{ cardId: 'c-1', callId: 'call-c-1', turnId: 't-qa1', attachedAt: T0 }],
    })],
    choices: {
      version: 1, agentId: 'a1', nextSeq: 5, archivedAt: null, updatedAt: T0,
      cards: {
        'c-1': cardOf('c-1', '唯一待确认卡片', {
          mode: 'single', allowNote: true, items: [{ id: 'ok', label: '确认并继续', defaultChecked: true }],
          hint: '填写备注后发送，全部答完应立即返回主聊天。',
        }),
      },
    },
    rounds: { 'qa-1': [roundOf('t-qa1', 'R184-ALL-ANSWERED-ROUND', 4)] },
  };
}
function partialScenario() {
  const expiresAt = T0 + 30 * 60_000;
  const topics = [
    topicOf(2, { title: '纯问答长原文', unreadAssistant: true }),
    topicOf(3, {
      title: '待确认事项原文', unreadAssistant: true,
      awaiting: { cardIds: ['c-1', 'c-2'], expiresAt },
      cardBindings: [
        { cardId: 'c-1', callId: 'call-c-1', turnId: 't-qa3', attachedAt: T0 },
        { cardId: 'c-2', callId: 'call-c-2', turnId: 't-qa3', attachedAt: T0 },
      ],
    }),
    topicOf(4, {
      title: '稍后仍需确认原文', unreadAssistant: true,
      awaiting: { cardIds: ['c-3'], expiresAt },
      cardBindings: [{ cardId: 'c-3', callId: 'call-c-3', turnId: 't-qa4', attachedAt: T0 }],
    }),
  ];
  const cards = {
    'c-1': cardOf('c-1', '只填这一张默认项', {
      mode: 'single', allowNote: false, items: [{ id: 'ok', label: '默认已选，本次提交', defaultChecked: true }],
    }),
    'c-2': cardOf('c-2', '本次故意不填的第二张', {
      mode: 'multi', allowNote: false, items: [{ id: 'x', label: '保留未选 X' }, { id: 'y', label: '保留未选 Y' }],
    }),
    'c-3': cardOf('c-3', '本次故意不填的第三张', {
      mode: 'single', items: [{ id: 'k', label: '保留卡三 A' }, { id: 'l', label: '保留卡三 B' }],
    }),
  };
  return {
    readUpToSeq: 1,
    topics,
    choices: { version: 1, agentId: 'a1', nextSeq: 20, archivedAt: null, updatedAt: T0, cards },
    rounds: {
      'qa-2': [roundOf('t-qa2', 'R184-PARTIAL-PURE-MARKER', 38)],
      'qa-3': [roundOf('t-qa3', 'R184-PARTIAL-CONFIRM-MARKER', 6)],
      'qa-4': [roundOf('t-qa4', 'R184-PARTIAL-LATER-MARKER', 4)],
    },
  };
}
function failedCardScenario() {
  const expiresAt = T0 + 30 * 60_000;
  return {
    topics: [topicOf(31, {
      title: 'R184 后台失败卡片恢复', unreadAssistant: true, turnCount: 1,
      awaiting: { cardIds: ['c-31'], expiresAt },
      cardBindings: [{ cardId: 'c-31', callId: 'call-c-31', turnId: 't-qa31', roundSeq: 1, attachedAt: T0 }],
    })],
    choices: {
      version: 1, agentId: 'a1', nextSeq: 35, archivedAt: null, updatedAt: T0,
      cards: {
        'c-31': cardOf('c-31', '失败后必须还原的卡片', {
          mode: 'single', allowNote: true,
          items: [{ id: 'a', label: '默认不会选的 A' }, { id: 'b', label: '用户实际选择的 B' }],
        }),
      },
    },
    rounds: { 'qa-31': [roundOf('t-qa31', 'R184-FAILED-CARD-ROUND', 3)] },
  };
}
function failedPureScenario() {
  return {
    readUpToSeq: 0,
    topics: [topicOf(32, { title: 'R184 后台失败纯文字恢复', unreadAssistant: true, turnCount: 1 })],
    rounds: { 'qa-32': [roundOf('t-qa32', 'R184-FAILED-PURE-ROUND', 3)] },
  };
}
function unrelatedLaterJobRecoveryScenario() {
  const t = Date.now();
  const jobA = {
    jobId: 'qj-1', order: 1, kind: 'text', messageId: 'session-workbench:choices:batch:failed-first',
    queuedPayloadText: 'first message must still be recoverable', createdAt: t - 2000, submittedAt: t - 2000,
    status: 'failed', attempts: 0, cardIds: [], failedAt: t - 500, failureReason: '宿主确定性拒绝，已回翻待重试',
    recovery: { followText: 'first message must still be recoverable' },
    topicEffects: [{
      topicId: 'qa-35', previousWatermark: 0, appliedWatermark: 1, previousUnreadAssistant: true,
      previousSettledAt: null, previousAwaitingCardIds: [], submittedCardIds: [],
    }],
  };
  const jobB = {
    jobId: 'qj-2', order: 2, kind: 'text', messageId: 'session-workbench:choices:batch:sent-second',
    queuedPayloadText: 'second unrelated message already delivered', createdAt: t - 1800, submittedAt: t - 1800,
    status: 'sent', attempts: 0, cardIds: [], sentAt: t - 100,
    recovery: { followText: 'second unrelated message already delivered' }, topicEffects: [],
  };
  return {
    updatedAt: t,
    readUpToSeq: 0,
    topics: [
      topicOf(35, { title: 'R184 独立后续任务不得遮蔽旧失败', unreadAssistant: true, turnCount: 1, updatedAt: t - 200 }),
    ],
    outbox: { version: 1, agentId: 'a1', nextSeq: 2, updatedAt: t - 100, jobs: [jobA, jobB] },
    rounds: { 'qa-35': [roundOf('t-qa35', 'R184-MULTI-JOB-RECOVERY-ROUND', 3)] },
  };
}
function failedAnnotationScenario() {
  return {
    readUpToSeq: 0,
    topics: [topicOf(33, { title: 'R184 批注失败恢复与去重', unreadAssistant: true, turnCount: 1 })],
    rounds: { 'qa-33': [roundOf('t-qa33', 'R184-ANNOTATION-RECOVERY-ROUND', 4)] },
  };
}
async function geometry(page, cardId) {
  return page.evaluate(id => {
    const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
    const el = document.querySelector(`[data-testid="qa-focus-choices-${id}"]`);
    const rect = el?.getBoundingClientRect();
    return {
      scrollTop: sc?.scrollTop ?? -1,
      top: rect ? Math.round(rect.top * 10) / 10 : null,
      height: rect ? Math.round(rect.height * 10) / 10 : null,
    };
  }, cardId);
}

for (const view of viewports) {
  const pageErrors = [];
  let opened;
  try {
    opened = await openView(view, pageErrors);
    const { page } = opened;

    await check(`${view.tag} R184 a·同话题续轮二次打开仅见边界之后的新轮次、旧轮次彻底消失`, async () => {
      pageErrors.length = 0;
      await seed(page, view, roundCursorScenario());
      await pill(page).click();
      await focus(page).waitFor({ state: 'visible' });
      await page.getByText('NEW-ROUND-TWO-MARKER', { exact: false }).first().waitFor({ state: 'attached' });
      const state = await page.evaluate(() => ({
        text: document.querySelector('[data-testid="qa-focus-screen"]')?.innerText ?? '',
        oldRounds: document.querySelectorAll('[data-testid="qa-round-t-r184-old"]').length,
        newRounds: document.querySelectorAll('[data-testid="qa-round-t-r184-new"]').length,
        card: document.querySelectorAll('[data-testid="qa-focus-choices-c-53"]').length,
        meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
      }));
      assert.ok(state.text.includes('NEW-ROUND-TWO-MARKER'), 'new round content visible');
      assert.ok(!state.text.includes('OLD-CONSUMED-ROUND-MARKER'), 'consumed round one must never render again');
      assert.equal(state.oldRounds, 0, 'old round DOM node absent');
      assert.equal(state.newRounds, 1, 'only the new round renders');
      assert.equal(state.card, 1, 'new round pending card remains actionable');
      assert.equal(state.meta['session-workbench-qa-state']?.topics?.['qa-27']?.consumedUpToRoundSeq, 1);
      assert.equal(state.meta['session-workbench-qa']?.topics?.['qa-27']?.consumedUpToRoundSeq, undefined, 'private watermark never pollutes frozen public topic');
      assert.equal(Object.hasOwn(state.meta['session-workbench-qa'] ?? {}, 'readUpToSeq'), false);
      assert.deepEqual(pageErrors, [], 'zero console/page errors');
      await page.screenshot({ path: join(evidenceDir, `${view.tag}-round-cursor.png`), fullPage: false });
    });

    await check(`${view.tag} R184 b·慢 sendPrompt 3000ms：全部答完点击发送秒级自动回主聊天且胶囊立刻隐藏`, async () => {
      pageErrors.length = 0;
      await seed(page, view, allAnsweredScenario());
      await page.evaluate(() => window.fixture.setQaV3SendDelay(3000));
      await pill(page).click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-choices-c-1"]').waitFor({ state: 'visible' });
      const note = page.locator('[data-testid="qa-focus-card-c-1"] textarea').first();
      if (await note.count()) await note.fill('慢发送备注也要随队列入队');
      const send = page.locator('[data-testid="qa-followup-send"]');
      assert.equal(await send.isEnabled(), true, 'defaultChecked card enables send');
      const started = Date.now();
      await send.click();
      await main(page).waitFor({ state: 'visible', timeout: 1400 });
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 1400, `main chat must return in sub-second UI time while host send sleeps 3000ms (got ${elapsed}ms)`);
      await focus(page).waitFor({ state: 'detached' });
      assert.equal(await pill(page).count(), 0, '问答胶囊 hides immediately when review reaches zero');
      let state = await page.evaluate(() => ({
        meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
        queued: window.fixture.qaV3QueuedBatches.slice(),
        delivered: window.fixture.qaV3BatchSends.slice(),
        openAgent: window.fixture.openAgentCalls.slice(),
      }));
      assert.equal(state.meta['session-workbench-qa']?.review?.actionableCount, 0, 'server first phase already cleared review');
      assert.equal(state.queued.length, 1, 'exactly one submit_batch queued');
      assert.equal(state.delivered.length, 0, 'background slow send has not completed yet');
      assert.equal(state.meta['session-workbench-choices']?.cards?.['c-1']?.submission?.delivery, 'queued', 'card persisted queued at first phase');
      assert.ok(state.openAgent.length >= 1, 'leave() navigated back to main');
      await page.waitForFunction(() => window.fixture.qaV3BatchSends.length === 1, null, { timeout: 5000 });
      state = await page.evaluate(() => ({
        meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
        delivered: window.fixture.qaV3BatchSends.slice(),
      }));
      assert.equal(state.delivered.length, 1, 'background host send completed exactly once');
      assert.equal(state.meta['session-workbench-choices']?.cards?.['c-1']?.submission?.delivery, 'sent');
      assert.equal(state.meta['session-workbench-qa-state']?.outbox?.jobs?.[0]?.status, 'sent');
      assert.ok(state.delivered[0].text.includes('慢发送备注也要随队列入队'), 'note preserved in queued payload');
      assert.equal(await pill(page).count(), 0, 'capsule remains hidden after background settlement');
      assert.deepEqual(pageErrors, [], 'zero console/page errors');
      await page.screenshot({ path: join(evidenceDir, `${view.tag}-all-answered-returned.png`), fullPage: false });
    });

    await check(`${view.tag} R184 c + v0.8.12 规则 A·慢 sendPrompt：已填默认卡确认提交，未填未触碰 c-2/c-3 同事务原子 superseded（零伪造），受理即秒级回主、胶囊归零，后台静默 sent`, async () => {
      pageErrors.length = 0;
      await seed(page, view, partialScenario());
      await page.evaluate(() => window.fixture.setQaV3SendDelay(3000));
      await pill(page).click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-choices-c-1"]').waitFor({ state: 'attached' });
      await page.getByText('R184-PARTIAL-CONFIRM-MARKER', { exact: false }).first().waitFor({ state: 'attached' }).catch(() => {});
      await page.evaluate(() => {
        const el = document.querySelector('[data-testid="qa-focus-choices-c-1"]');
        el?.scrollIntoView({ block: 'center' });
        window.__r184ScrollNode = document.querySelector('[data-testid="qa-focus-scroll"]');
      });
      await page.waitForTimeout(150);
      const before = await geometry(page, 'c-1');
      assert.ok(before.scrollTop > 50, `expected real scrolled position before send, got ${before.scrollTop}`);
      assert.ok(before.top !== null && before.top > 0 && before.top < view.viewport.height, 'card c-1 in viewport before send');
      const send = page.locator('[data-testid="qa-followup-send"]');
      assert.equal(await send.isDisabled(), false, 'filled default card enables bottom send');
      const started = Date.now();
      await send.click();
      await page.waitForFunction(() => window.fixture.qaV3QueuedBatches.length === 1, null, { timeout: 1400 });
      const ackMs = Date.now() - started;
      assert.ok(ackMs < 1400, `queued stage-one ack must be fast while sendPrompt sleeps 3000ms (got ${ackMs}ms)`);
      await page.waitForTimeout(300);
      const after = await geometry(page, 'c-1');
      const state = await page.evaluate(() => ({
        focusPresent: Boolean(document.querySelector('[data-testid="qa-v3-screen-host"][data-screen="session-workbench-qa-focus"]')),
        mainPresent: Boolean(document.querySelector('[data-testid="qa-v3-main"]')),
        pills: Array.from(document.querySelectorAll('[data-testid="qa-v3-pills"] button')).map(el => el.innerText),
        openAgentCalls: window.fixture.openAgentCalls.slice(),
        delivered: window.fixture.qaV3BatchSends.length,
        meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
        queued: window.fixture.qaV3QueuedBatches.slice(),
      }));
      // v0.8.12 规则 A：发完即走、胶囊归零——不得留在原位，也不得保留未触碰未填卡。
      assert.equal(state.focusPresent, false, 'accepted send must auto-leave the focus page immediately (Rule A)');
      assert.equal(state.mainPresent, true, 'main chat is shown immediately after accepted send');
      assert.ok(state.openAgentCalls.length >= 1, 'navigation.openAgent invoked to return to main');
      assert.equal(state.pills.some(label => label.includes('问答')), false, `问答胶囊立刻消失 pills=${JSON.stringify(state.pills)}`);
      assert.ok(before.scrollTop > 50, 'real pre-send scroll position observed');
      void after;
      assert.equal(state.queued.length, 1);
      assert.deepEqual(state.queued[0].cards, ['c-1'], 'only the filled/touched card travels as a real submission');
      assert.deepEqual(state.queued[0].supersedeCardIds, ['c-2', 'c-3'], 'both untouched unfilled cards travel in the SAME atomic submit_batch as supersedeCardIds');
      assert.equal(state.delivered, 0, 'slow background host send still pending; UI is already unblocked');
      assert.equal(state.meta['session-workbench-choices']?.cards?.['c-1']?.submission?.delivery, 'queued');
      assert.equal(state.meta['session-workbench-choices']?.cards?.['c-2']?.submission, null);
      assert.equal(state.meta['session-workbench-choices']?.cards?.['c-3']?.submission, null);
      assert.equal(state.meta['session-workbench-choices']?.cards?.['c-2']?.resolved?.reason, 'superseded', 'c-2 honestly closed superseded (never fake selected)');
      assert.equal(state.meta['session-workbench-choices']?.cards?.['c-3']?.resolved?.reason, 'superseded', 'c-3 honestly closed superseded (never fake selected)');
      assert.equal(state.meta['session-workbench-qa']?.review?.actionableCount, 0, 'server first-phase atomic transaction zeroes actionableCount immediately');
      assert.equal(state.meta['session-workbench-qa']?.review?.pendingCount, 0);
      assert.equal(state.meta['session-workbench-qa']?.review?.unreadCount, 0);
      assert.equal(state.meta['session-workbench-qa']?.topics?.['qa-2']?.unreadAssistant, false);
      assert.equal(state.meta['session-workbench-qa']?.topics?.['qa-3']?.awaiting, null);
      assert.equal(state.meta['session-workbench-qa']?.topics?.['qa-4']?.awaiting, null);
      assert.equal(await pill(page).count(), 0, 'pill hidden after returning to main at actionable zero');
      await page.waitForFunction(() => window.fixture.qaV3BatchSends.length === 1, null, { timeout: 5000 });
      const settled = await page.evaluate(() => ({
        meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
        delivered: window.fixture.qaV3BatchSends.slice(),
      }));
      assert.equal(settled.delivered.length, 1, 'background send happens exactly once');
      assert.equal((settled.delivered[0].text.match(/<session-workbench-choices submitted>/g) ?? []).length, 1, 'only c-1 submitted block; never a fabricated c-2/c-3 block');
      assert.equal(settled.delivered[0].text.includes('"cardId":"c-2"'), false);
      assert.equal(settled.delivered[0].text.includes('"cardId":"c-3"'), false);
      assert.equal(settled.meta['session-workbench-choices']?.cards?.['c-1']?.submission?.delivery, 'sent');
      assert.equal(settled.meta['session-workbench-qa']?.review?.actionableCount, 0);
      assert.equal(settled.meta['session-workbench-choices']?.cards?.['c-2']?.submission, null);
      assert.equal(settled.meta['session-workbench-choices']?.cards?.['c-3']?.submission, null);
      assert.equal(settled.meta['session-workbench-choices']?.cards?.['c-2']?.resolved?.reason, 'superseded');
      assert.equal(settled.meta['session-workbench-choices']?.cards?.['c-3']?.resolved?.reason, 'superseded');
      assert.deepEqual(pageErrors, [], 'zero console/page errors');
      await page.screenshot({ path: join(evidenceDir, `${view.tag}-rule-a-returned.png`), fullPage: false });
    });

    await check(`${view.tag} R184 d·后台确定性拒绝：自动回主后胶囊重亮，重开专注页完整回灌非默认选项/备注/底栏正文，可一键重试成功`, async () => {
      pageErrors.length = 0;
      await seed(page, view, failedCardScenario());
      await page.evaluate(() => window.fixture.setQaV3SendDelay(250));
      await page.evaluate(() => window.fixture.setQaV3FailDeliveries(1));
      await pill(page).click();
      await focus(page).waitFor({ state: 'visible' });
      const card = page.locator('[data-testid="qa-focus-card-c-31"]');
      await card.waitFor({ state: 'visible' });
      await page.getByText('用户实际选择的 B', { exact: false }).first().click();
      await page.locator('[data-testid="qa-focus-card-c-31"] textarea').first().fill('保留备注：按 B 执行，不得回退默认值');
      const rawSupplement = '底栏补充正文也必须随失败恢复';
      await page.locator('[data-testid="qa-followup-input"]').fill(rawSupplement);
      await page.locator('[data-testid="qa-followup-send"]').click();
      await main(page).waitFor({ state: 'visible', timeout: 1400 });
      await focus(page).waitFor({ state: 'detached' });
      assert.equal(await pill(page).count(), 0, 'capsule hidden at queued acceptance');
      await pill(page).first().waitFor({ state: 'visible', timeout: 5000 });
      let failed = await page.evaluate(() => ({
        meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
      }));
      assert.equal(failed.meta['session-workbench-choices']?.cards?.['c-31']?.submission?.sendFailed, true);
      assert.equal(failed.meta['session-workbench-choices']?.cards?.['c-31']?.submission?.delivery, 'failed');
      assert.equal(failed.meta['session-workbench-qa-state']?.outbox?.jobs?.[0]?.status, 'failed');
      assert.equal(failed.meta['session-workbench-qa-state']?.outbox?.jobs?.[0]?.recovery?.followText, rawSupplement, 'raw composer recovery snapshot persisted');
      assert.equal(failed.meta['session-workbench-qa']?.review?.actionableCount, 1, 'server failure relit review capsule');

      await pill(page).first().click();
      await focus(page).waitFor({ state: 'visible' });
      await page.waitForFunction(expected => {
        const cardEl = document.querySelector('[data-testid="qa-focus-card-c-31"]');
        return cardEl?.querySelector('textarea')?.value === expected
          && document.querySelector('[data-testid="qa-followup-input"]')?.value !== '';
      }, '保留备注：按 B 执行，不得回退默认值', { timeout: 4000 });
      const restored = await page.evaluate(() => {
        const cardEl = document.querySelector('[data-testid="qa-focus-card-c-31"]');
        const meta = JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}');
        return {
          note: cardEl?.querySelector('textarea')?.value ?? null,
          selectedB: Boolean(cardEl?.querySelector('[data-testid="choice-radio-dot-b"]')),
          selectedA: Boolean(cardEl?.querySelector('[data-testid="choice-radio-dot-a"]')),
          follow: document.querySelector('[data-testid="qa-followup-input"]')?.value ?? null,
          meta,
        };
      });
      assert.equal(restored.note, '保留备注：按 B 执行，不得回退默认值', 'failed card note rehydrated into editable draft');
      assert.equal(restored.selectedB, true, 'non-default user selection restored');
      assert.equal(restored.selectedA, false, 'default alternative not silently selected');
      assert.equal(restored.follow, rawSupplement, 'raw bottom composer body restored exactly');
      assert.equal(await page.locator('[data-testid="qa-followup-send"]').isEnabled(), true, 'restored input immediately retryable');
      assert.equal(restored.meta['session-workbench-choices']?.cards?.['c-31']?.submission?.note, '保留备注：按 B 执行，不得回退默认值');
      assert.equal(await pill(page).count(), 0, 'capsule not shown while focus covers chrome');

      await page.evaluate(() => window.fixture.setQaV3SendDelay(0));
      await page.locator('[data-testid="qa-followup-send"]').click();
      await page.waitForFunction(() => window.fixture.qaV3BatchSends.length === 1, null, { timeout: 3000 });
      await main(page).waitFor({ state: 'visible', timeout: 1400 });
      const delivered = await page.evaluate(() => ({
        sent: window.fixture.qaV3BatchSends.slice(),
        meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
      }));
      assert.equal(delivered.sent.length, 1);
      assert.ok(delivered.sent[0].text.includes('保留备注：按 B 执行，不得回退默认值'));
      assert.ok(delivered.sent[0].text.endsWith(rawSupplement), 'retried wire payload carries original supplement');
      assert.equal(delivered.meta['session-workbench-choices']?.cards?.['c-31']?.submission?.delivery, 'sent');
      assert.equal(delivered.meta['session-workbench-choices']?.cards?.['c-31']?.submission?.note, '保留备注：按 B 执行，不得回退默认值');
      assert.equal(delivered.meta['session-workbench-qa']?.review?.actionableCount, 0);
      assert.deepEqual(delivered.meta['session-workbench-qa-state']?.outbox?.jobs?.map(job => job.status), ['failed', 'sent']);
      assert.deepEqual(pageErrors, [], 'zero console/page errors');
      await page.screenshot({ path: join(evidenceDir, `${view.tag}-failed-card-recovered.png`), fullPage: false });
    });

    await check(`${view.tag} R184 e·纯文字后台失败：胶囊重亮，重开专注页恢复原文且服务端未读/水位/游标均回翻，可原样重试`, async () => {
      pageErrors.length = 0;
      await seed(page, view, failedPureScenario());
      await page.evaluate(() => window.fixture.setQaV3SendDelay(250));
      await page.evaluate(() => window.fixture.setQaV3FailDeliveries(1));
      await pill(page).click();
      await focus(page).waitFor({ state: 'visible' });
      const rawText = '纯文字补充正文：后台失败后仍可一键原样重试，绝不丢字';
      await page.locator('[data-testid="qa-followup-input"]').fill(rawText);
      await page.locator('[data-testid="qa-followup-send"]').click();
      await main(page).waitFor({ state: 'visible', timeout: 1400 });
      await focus(page).waitFor({ state: 'detached' });
      assert.equal(await pill(page).count(), 0, 'queued acceptance hid capsule and cleared optimistic inputs');
      await pill(page).first().waitFor({ state: 'visible', timeout: 5000 });
      const failed = await page.evaluate(() => ({ meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}') }));
      const failedTopic = failed.meta['session-workbench-qa']?.topics?.['qa-32'];
      assert.equal(failedTopic?.unreadAssistant, true, 'server unread restored after terminal failure');
      assert.equal(failed.meta['session-workbench-qa-state']?.topics?.['qa-32']?.consumedUpToRoundSeq ?? 0, 0, 'round watermark compensated back to snapshot');
      assert.equal(failed.meta['session-workbench-qa-state']?.readUpToSeq ?? 0, 0, 'cumulative read cursor restored');
      assert.equal(failed.meta['session-workbench-qa']?.review?.actionableCount, 1);
      assert.equal(failed.meta['session-workbench-qa-state']?.outbox?.jobs?.[0]?.status, 'failed');
      assert.equal(failed.meta['session-workbench-qa-state']?.outbox?.jobs?.[0]?.recovery?.followText, rawText);

      await pill(page).first().click();
      await focus(page).waitFor({ state: 'visible' });
      await page.waitForFunction(expected => document.querySelector('[data-testid="qa-followup-input"]')?.value === expected, rawText, { timeout: 4000 });
      const reopened = await page.evaluate(() => ({
        inputValue: document.querySelector('[data-testid="qa-followup-input"]')?.value ?? null,
        text: document.querySelector('[data-testid="qa-focus-screen"]')?.innerText ?? '',
      }));
      assert.equal(reopened.inputValue, rawText, 'raw pure text restored exactly into bottom composer');
      assert.ok(reopened.text.includes('R184-FAILED-PURE-ROUND'), 'restored watermark keeps the failed round context visible on reopen');
      assert.equal(await page.locator('[data-testid="qa-followup-send"]').isEnabled(), true, 'restored pure text immediately retryable');

      await page.evaluate(() => window.fixture.setQaV3SendDelay(0));
      await page.locator('[data-testid="qa-followup-send"]').click();
      await page.waitForFunction(() => window.fixture.qaV3BatchSends.length === 1, null, { timeout: 3000 });
      await main(page).waitFor({ state: 'visible', timeout: 1400 });
      const delivered = await page.evaluate(() => ({
        sent: window.fixture.qaV3BatchSends.slice(),
        meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
      }));
      assert.equal(delivered.sent.length, 1);
      assert.equal(delivered.sent[0].text, rawText, 'manual retry sends byte-identical restored body');
      assert.equal(delivered.meta['session-workbench-qa']?.topics?.['qa-32']?.unreadAssistant, false);
      assert.equal(delivered.meta['session-workbench-qa-state']?.topics?.['qa-32']?.consumedUpToRoundSeq, 1);
      assert.equal(delivered.meta['session-workbench-qa']?.review?.actionableCount, 0);
      assert.deepEqual(delivered.meta['session-workbench-qa-state']?.outbox?.jobs?.map(job => job.status), ['failed', 'sent']);
      assert.deepEqual(pageErrors, [], 'zero console/page errors');
      await page.screenshot({ path: join(evidenceDir, `${view.tag}-failed-pure-recovered.png`), fullPage: false });
    });

    await check(`${view.tag} R184 f·多任务隔离：失败任务之后另有独立已送达任务，不遮蔽旧失败的原文回灌`, async () => {
      pageErrors.length = 0;
      await seed(page, view, unrelatedLaterJobRecoveryScenario());
      await pill(page).first().click();
      await focus(page).waitFor({ state: 'visible' });
      await page.waitForFunction(() => document.querySelector('[data-testid="qa-followup-input"]')?.value === 'first message must still be recoverable', null, { timeout: 4000 });
      const state = await page.evaluate(() => ({
        inputValue: document.querySelector('[data-testid="qa-followup-input"]')?.value ?? null,
        jobs: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}')['session-workbench-qa-state']?.outbox?.jobs?.map(job => job.status) ?? [],
      }));
      assert.equal(state.inputValue, 'first message must still be recoverable', 'older failed job recovery is not hidden by an unrelated later sent job');
      assert.deepEqual(state.jobs, ['failed', 'sent'], 'fixture retains one failed older job and one unrelated delivered later job');
      assert.equal(await page.locator('[data-testid="qa-followup-send"]').isEnabled(), true, 'recovered older input is immediately retryable');
      assert.deepEqual(pageErrors, [], 'zero console/page errors');
      await page.screenshot({ path: join(evidenceDir, `${view.tag}-multi-job-recovery.png`), fullPage: false });
    });

    await check(`${view.tag} R184 g·批注后台失败：空 rowId 恢复为真实待发批注，编辑后卸载重开不重复，重试成功携带编辑后问题`, async () => {
      pageErrors.length = 0;
      await seed(page, view, failedAnnotationScenario());
      await page.evaluate(async () => {
        const fixture = window.fixture;
        const scope = { serverId: 's1', workspaceId: 'w1', agentId: 'a1' };
        const session = fixture.qaAnnotationRuntime.registry.get(scope);
        await session.add({ messageId: 'qa-msg-33', rowId: '', start: 0, end: 4, quote: '回滚边界', prefix: '', suffix: '' }, '这里的回滚边界是什么？');
      });
      await page.evaluate(() => window.fixture.setQaV3SendDelay(250));
      await page.evaluate(() => window.fixture.setQaV3FailDeliveries(1));
      await pill(page).first().click();
      await focus(page).waitFor({ state: 'visible' });
      const rawBody = '解释这几处风险';
      await page.locator('[data-testid="qa-followup-input"]').fill(rawBody);
      assert.equal((await page.evaluate(() => window.fixture.qaAnnotationDrafts())).length, 1, 'fixture starts with one pending annotation draft');
      await page.locator('[data-testid="qa-followup-send"]').click();
      await main(page).waitFor({ state: 'visible', timeout: 1400 });
      await focus(page).waitFor({ state: 'detached' });
      assert.equal((await page.evaluate(() => window.fixture.qaAnnotationDrafts())).length, 0, 'queued acceptance CAS-cleaned the sent annotation');
      await pill(page).first().waitFor({ state: 'visible', timeout: 5000 });
      const failed = await page.evaluate(() => JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'));
      const failedJob = failed['session-workbench-qa-state']?.outbox?.jobs?.[0];
      assert.equal(failedJob?.status, 'failed');
      assert.equal(failedJob?.recovery?.followText, rawBody);
      assert.equal(failedJob?.recovery?.annotations?.[0]?.anchor?.rowId, '', 'real focus annotation with empty rowId accepted and persisted by client schema');
      assert.equal(failedJob?.recovery?.annotations?.[0]?.question, '这里的回滚边界是什么？');

      await pill(page).first().click();
      await focus(page).waitFor({ state: 'visible' });
      await page.waitForFunction(body => document.querySelector('[data-testid="qa-followup-input"]')?.value === body
        && window.fixture.qaAnnotationDrafts().length === 1, rawBody, { timeout: 4000 });
      let drafts = await page.evaluate(() => window.fixture.qaAnnotationDrafts());
      assert.equal(drafts[0].question, '这里的回滚边界是什么？', 'failed annotation rehydrated through the real session.add path');
      assert.equal(drafts[0].anchor.rowId, '', 'empty rowId anchor preserved');
      assert.equal(drafts[0].anchor.quote, '回滚边界');

      // User edits the recovered draft, then leaves and reopens focus while the same failed job remains in the outbox.
      await page.evaluate(async () => {
        const fixture = window.fixture;
        const scope = { serverId: 's1', workspaceId: 'w1', agentId: 'a1' };
        const session = fixture.qaAnnotationRuntime.registry.get(scope);
        const current = fixture.qaAnnotationDrafts()[0];
        await session.update(current.id, current.revision, '编辑后的批注问题：只回滚到哪个边界？');
      });
      await page.waitForFunction(() => window.fixture.qaAnnotationDrafts()[0]?.question === '编辑后的批注问题：只回滚到哪个边界？');
      await page.evaluate(() => { document.querySelector('[data-testid="plugin-surface-close"]')?.click(); });
      await focus(page).waitFor({ state: 'detached' });
      await pill(page).first().waitFor({ state: 'visible', timeout: 3000 });
      await pill(page).first().click();
      await focus(page).waitFor({ state: 'visible' });
      await page.waitForFunction(body => document.querySelector('[data-testid="qa-followup-input"]')?.value === body, rawBody, { timeout: 4000 });
      await page.waitForTimeout(350);
      drafts = await page.evaluate(() => window.fixture.qaAnnotationDrafts());
      assert.equal(drafts.length, 1, 'remount after editing the restored annotation must not add the original a second time');
      assert.equal(drafts[0].question, '编辑后的批注问题：只回滚到哪个边界？', 'user-edited question survives reopen');
      assert.equal(await page.locator('[data-testid="qa-followup-send"]').isEnabled(), true);

      await page.evaluate(() => window.fixture.setQaV3SendDelay(0));
      await page.locator('[data-testid="qa-followup-send"]').click();
      await page.waitForFunction(() => window.fixture.qaV3BatchSends.length === 1, null, { timeout: 3000 });
      await main(page).waitFor({ state: 'visible', timeout: 1400 });
      const delivered = await page.evaluate(() => ({
        sent: window.fixture.qaV3BatchSends.slice(),
        meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
        drafts: window.fixture.qaAnnotationDrafts(),
      }));
      assert.equal(delivered.sent.length, 1);
      assert.ok(delivered.sent[0].text.includes('编辑后的批注问题：只回滚到哪个边界？'), 'retried annotation carries edited question exactly once');
      assert.ok(!delivered.sent[0].text.includes('这里的回滚边界是什么？'), 'old unedited question was not duplicated into retry');
      assert.equal(delivered.drafts.length, 0, 'successful retry cleans the annotation again');
      assert.equal(delivered.meta['session-workbench-qa']?.topics?.['qa-33']?.unreadAssistant, false);
      assert.equal(delivered.meta['session-workbench-qa']?.review?.actionableCount, 0);
      assert.deepEqual(pageErrors, [], 'zero console/page errors');
      await page.screenshot({ path: join(evidenceDir, `${view.tag}-failed-annotation-recovered.png`), fullPage: false });
    });

    await check(`${view.tag} R184 h·移除顶部待处理定位悬浮条：有未完成卡时也无定位 DOM/文案，顶部预留恢复为原始留白且滚动正文直达视口上沿无遮挡`, async () => {
      pageErrors.length = 0;
      const readabilityScenario = allAnsweredScenario();
      readabilityScenario.rounds['qa-1'] = [roundOf('t-qa1', 'R184-ALL-ANSWERED-ROUND', 14)];
      await seed(page, view, readabilityScenario);
      await pill(page).click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-choices-c-1"]').waitFor({ state: 'visible' });
      const info = await page.evaluate(() => {
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        const content = sc?.firstElementChild;
        const screenText = document.querySelector('[data-testid="qa-focus-screen"]')?.innerText ?? '';
        if (sc) {
          sc.scrollTop = Math.min(180, Math.max(0, sc.scrollHeight - sc.clientHeight));
          sc.dispatchEvent(new Event('scroll', { bubbles: true }));
        }
        const sr = sc.getBoundingClientRect();
        const probe = document.elementsFromPoint(sr.left + Math.floor(sr.width / 2), sr.top + 12);
        return {
          locatorCount: document.querySelectorAll('[data-testid="qa-pending-locator"]').length,
          screenText,
          paddingTop: content ? parseFloat(getComputedStyle(content).paddingTop) : null,
          scrollTop: sc.scrollTop,
          probe: probe.map(el => ({ testId: el.getAttribute('data-testid'), insideScroll: sc.contains(el) })),
        };
      });
      assert.equal(info.locatorCount, 0, 'no floating pending locator DOM node while unfinished cards exist');
      assert.equal(/待处理\s*\d+\s*项\s*·\s*下一项\s*↓/.test(info.screenText), false, 'obsolete next-pending floating copy no longer rendered');
      assert.equal(info.paddingTop, view.compact ? 16 : 24, `top padding restored to original content rhythm (got ${info.paddingTop})`);
      assert.ok(info.scrollTop > 0, 'probe actually scrolled the long正文');
      assert.ok(info.probe.some(entry => entry.insideScroll), 'top viewport band is occupied by scrollable正文 content, not a floating overlay');
      assert.equal(info.probe.some(entry => entry.testId === 'qa-pending-locator'), false);
      assert.deepEqual(pageErrors, [], 'zero console/page errors');
      await page.screenshot({ path: join(evidenceDir, `${view.tag}-no-pending-locator.png`), fullPage: false });
    });

    await check(`${view.tag} R184 i + S-02 假 RPC 镜像与真实服务端对齐：纯文字追问 + 未触碰默认卡首阶段原子 supersede（不推进水位），后台确定性失败后 choices/主题 awaiting/unread/胶囊计数全部精确回翻，重开可见原始默认卡与恢复原文`, async () => {
      pageErrors.length = 0;
      const expiresAt = T0 + 30 * 60_000;
      await seed(page, view, {
        readUpToSeq: 0,
        topics: [topicOf(1, {
          title: 'S-02 镜像失败回翻', unreadAssistant: true, entrySeq: 1, revision: 2,
          awaiting: { cardIds: ['c-1'], expiresAt },
          cardBindings: [{ cardId: 'c-1', callId: 'call-s02', turnId: 't-qa1', attachedAt: T0, roundSeq: 1 }],
        })],
        choices: {
          version: 1, agentId: 'a1', nextSeq: 2, archivedAt: null, updatedAt: T0,
          cards: { 'c-1': cardOf('c-1', 'S02 默认卡', { mode: 'single', items: [{ id: 'ok', label: '默认推荐', defaultChecked: true }, { id: 'no', label: '仍要修改' }] }) },
        },
        rounds: { 'qa-1': [roundOf('t-qa1', 'R184-S02-MIRROR-ROLLBACK', 3)] },
      });
      await page.evaluate(() => window.fixture.setQaV3SendDelay(220));
      await page.evaluate(() => window.fixture.setQaV3FailDeliveries(1));
      await pill(page).first().click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-1"]').waitFor({ state: 'visible' });
      const rawText = 'S02 只追问：未触碰默认卡不要伪造提交，后台失败后原始卡应回来';
      await page.locator('[data-testid="qa-followup-input"]').fill(rawText);
      await page.locator('[data-testid="qa-followup-send"]').click();
      await main(page).waitFor({ state: 'visible', timeout: 1400 });
      await focus(page).waitFor({ state: 'detached' });
      assert.equal(await pill(page).count(), 0, '首阶段原子受理：actionable 归零、胶囊隐藏');
      // 首阶段受理后、后台未失败前（220ms 窗口内）核对镜像已实际 supersede 且没有错误推进水位。
      const accepted = await page.evaluate(() => ({
        meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
        queued: window.fixture.qaV3QueuedBatches.slice(),
      }));
      if (accepted.queued.length === 1) {
        assert.deepEqual(accepted.queued[0].cards, [], '纯追问不提交默认卡');
        assert.deepEqual(accepted.queued[0].supersedeCardIds, ['c-1'], '镜像只报告实际收口的 c-1');
        assert.equal(accepted.meta['session-workbench-qa']?.topics?.['qa-1']?.awaiting, null, '首阶段 awaiting 原子清空');
        assert.equal(accepted.meta['session-workbench-qa-state']?.topics?.['qa-1']?.consumedUpToRoundSeq ?? 0, 0, '纯 supersede 不伪造显式回答水位');
      }
      await pill(page).first().waitFor({ state: 'visible', timeout: 5000 });
      const failed = await page.evaluate(() => ({ meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}') }));
      const cAfter = failed.meta['session-workbench-choices']?.cards?.['c-1'];
      const job = failed.meta['session-workbench-qa-state']?.outbox?.jobs?.find(j => j.status === 'failed');
      assert.ok(job, '后台任务终态 failed');
      assert.deepEqual(job.supersededCardIds, ['c-1'], '镜像任务持久化实际收口集合供回翻');
      assert.deepEqual(job.topicEffects?.[0]?.supersededCardIds, ['c-1'], '镜像主题效果必须真实记录 supersededCardIds（旧镜像在已清空 awaiting 上重算恒为空）');
      assert.equal(job.topicEffects?.[0]?.appliedWatermark ?? 0, 0, '纯 supersede 的 appliedWatermark 保持 previous=0');
      assert.equal(cAfter?.submission ?? null, null, '未触碰默认卡从未伪造 submission');
      assert.equal(cAfter?.resolved ?? null, null, '失败后 resolved 精确回翻为 null');
      assert.deepEqual(failed.meta['session-workbench-qa']?.topics?.['qa-1']?.awaiting?.cardIds, ['c-1'], '失败后主题 awaiting 恢复 c-1（旧镜像因缺 effect 不恢复）');
      assert.equal(failed.meta['session-workbench-qa']?.topics?.['qa-1']?.unreadAssistant, true, '失败后主题未读恢复');
      assert.equal(failed.meta['session-workbench-qa']?.review?.actionableCount, 1, '胶囊/侧栏权威 actionable 恢复 1');
      assert.equal(failed.meta['session-workbench-qa']?.review?.pendingCount, 1);
      await pill(page).first().click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-1"]').waitFor({ state: 'visible' });
      // 重开时恢复的原文已回填底栏；存在追问载荷时未触碰默认卡诚实提示“此卡将关闭”，绝不再显示已被取代。
      assert.equal(await page.locator('[data-testid="qa-focus-card-filled-c-1"]').count(), 0, '恢复原文在底栏时未触碰卡不宣称将提交');
      assert.ok((await page.locator('[data-testid="qa-focus-card-c-1"]').innerText()).includes('此卡将关闭'), '恢复后的原始默认卡可交互且如实提示再发将关闭');
      await page.waitForFunction(expected => document.querySelector('[data-testid="qa-followup-input"]')?.value === expected, rawText, { timeout: 4000 });
      assert.ok((await page.locator('[data-testid="qa-focus-card-c-1"]').innerText()).includes('默认推荐'), '原始默认选项可见');
      assert.equal(await page.locator('[data-testid="qa-pending-notice"]').count(), 0, '终态失败不残留待确认提示');
      assert.deepEqual(pageErrors, [], 'zero console/page errors');
    });
  } catch (error) {
    const message = sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error));
    failures.push({ view: view.tag, message });
    console.error(`FAIL ${view.tag}: ${message}`);
  } finally {
    await opened?.context.close().catch(() => {});
  }
}

console.log(`[r184-round-cursor-async-send-browser] ${count} checks passed, ${failures.length} failure(s), evidence: ${evidenceDir}`);
await browser.close();
await new Promise(resolve => server.close(resolve));
if (failures.length) process.exitCode = 1;
