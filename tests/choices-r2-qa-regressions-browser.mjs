// R174-DEPRECATED: legacy v0.8.5 multi-topic / QaInboxPanel popup suite. R174 deliberately removed the secondary popup and multi-topic focus switching, so these obsolete scenarios are retired. Replacement real-Edge coverage: tests/r174-curated-question-browser.mjs (plus updated tests/browser.mjs, choices-r80/r50 suites).
console.log('[r174] retired legacy suite: choices-r2-qa-regressions-browser.mjs (superseded by single curated stream + one-step focus)');
process.exit(0);
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { sanitizeError } from '../shared/sanitize.ts';

/**
 * R2 真实无头 Edge（CA_BROWSER_CHANNEL=msedge）回归套件：
 *  - F-01（R161 必修）：陈旧快照下跨多次本地完成（holdNextQaV3Metadata 保持客户端快照滞留），
 *    ① 两话题连续提交 qa-1→qa-2 绝不跳回已完成 qa-1，直接 leave 回主会话；释放快照后胶囊消失。
 *    ② 三话题含同话题多卡与标已读：qa-2 首卡停留不立墓碑，随后开启 hold 连续完成 qa-2 末卡→qa-3 已读→qa-1 提交，
 *       队尾回绕跳过已完成的 qa-2/qa-3，最终全部清零回主会话。
 *    ③ 服务端推送 revision > completedRevision 的新回合时自动清除墓碑恢复可见，完成后正常顺切至新回合。
 */
const bundle = await build({
  entryPoints: ['tests/qa-v3-fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline',
  plugins: [{
    name: 'r2-qa-regressions-host',
    setup(builder) {
      builder.onResolve({ filter: /^(choices-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'r2-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'r2-test' }, async () => ({ contents: await readFile('tests/choices-host.jsx', 'utf8'), loader: 'jsx', resolveDir: process.cwd() }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:0;width:100%;max-width:100%;}body{font:16px system-ui;background:#f5f5f6;color:#252529;} *{box-sizing:border-box;} button{font:inherit;}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
const server = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.R2_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-r2-evidence');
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
    console.error(`FAIL: ${name}\n  ${process.env.R2_RAW_ERROR ? String(error?.message ?? error).slice(0, 7000) : message}`);
  }
}

const VIEWPORTS = [
  { tag: 'mobile-dark', viewport: { width: 390, height: 844 }, mode: 'dark', compact: true, isMobile: true, hasTouch: true },
  { tag: 'desktop-light', viewport: { width: 1280, height: 900 }, mode: 'light', compact: false },
];

function topicOf(n, opts = {}) {
  const now = Date.now();
  return {
    topicId: `qa-${n}`, seq: n, title: opts.title, createdAt: now - 20_000 + n, updatedAt: opts.updatedAt ?? now - 1000 + n,
    settledAt: opts.settledAt ?? null, revision: opts.revision ?? 1, unreadAssistant: opts.unreadAssistant ?? true,
    awaiting: opts.awaiting ?? null, turnCount: 1, turnIds: [`t-qa${n}`], lastAssistantTurnId: `t-qa${n}`, cardBindings: [],
  };
}
function cardOf(cardId, title, label = `方案 ${cardId}`) {
  const now = Date.now();
  return {
    cardId, inputKey: `r2-input-${cardId}`, title, hint: '请选择后提交即可继续。', mode: 'single',
    allowNote: true, groups: [],
    items: [{ id: `opt-${cardId}`, label, defaultChecked: true }],
    actions: [{ id: 'confirm', label: '确认并提交', kind: 'primary', submitsSelections: true }],
    createdAt: now - 3000, expiresAt: now + 600_000, submission: null, resolved: null,
  };
}
function roundsOf(entries) {
  const out = {};
  for (const [n, title] of entries) {
    out[`qa-${n}`] = [{
      turnId: `t-qa${n}`,
      blocks: [
        { kind: 'text', role: 'user', text: `请确认：${title}` },
        { kind: 'text', role: 'assistant', text: `### ${title}\n\n${title} AI 原文内容，供陈旧快照连续顺切验证。` },
      ],
    }];
  }
  return out;
}

function twoTopicScenario() {
  const now = Date.now();
  const expiresAt = now + 600_000;
  return {
    topics: [
      topicOf(1, { title: '第一条：发布审批', updatedAt: now - 100, awaiting: { cardIds: ['c-101'], expiresAt } }),
      topicOf(2, { title: '第二条：灰度比例', updatedAt: now - 200, awaiting: { cardIds: ['c-201'], expiresAt } }),
    ],
    choices: {
      version: 1, agentId: 'a1', nextSeq: 300, archivedAt: null, updatedAt: now,
      cards: { 'c-101': cardOf('c-101', '发布审批'), 'c-201': cardOf('c-201', '灰度比例') },
    },
    rounds: roundsOf([[1, '第一条：发布审批'], [2, '第二条：灰度比例']]),
  };
}

function threeTopicMultiCardScenario() {
  const now = Date.now();
  const expiresAt = now + 600_000;
  return {
    topics: [
      topicOf(1, { title: '第一条：确认窗口', updatedAt: now - 100, awaiting: { cardIds: ['c-101'], expiresAt } }),
      topicOf(2, { title: '第二条：双卡回滚', updatedAt: now - 200, awaiting: { cardIds: ['c-201', 'c-202'], expiresAt } }),
      topicOf(3, { title: '第三条：未读结论', updatedAt: now - 300, unreadAssistant: true, awaiting: null }),
    ],
    choices: {
      version: 1, agentId: 'a1', nextSeq: 400, archivedAt: null, updatedAt: now,
      cards: {
        'c-101': cardOf('c-101', '确认窗口'),
        'c-201': cardOf('c-201', '回滚策略 1/2'),
        'c-202': cardOf('c-202', '回滚策略 2/2'),
      },
    },
    rounds: roundsOf([[1, '第一条：确认窗口'], [2, '第二条：双卡回滚'], [3, '第三条：未读结论']]),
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
  page.setDefaultTimeout(8000);
  await page.goto(url);
  return { context, page };
}
const pill = page => page.locator('[data-testid="qa-v3-pills"] button');
const panel = page => page.locator('[data-testid="qa-inbox-root"]');
const focus = page => page.locator('[data-testid="qa-v3-screen-host"][data-screen="session-workbench-qa-focus"]');
const main = page => page.locator('[data-testid="qa-v3-main"]');
async function seed(page, view, spec) {
  await page.evaluate(({ view, spec }) => {
    const fixture = window.fixture;
    fixture.resetUiHost?.();
    fixture.resetQaV3?.();
    fixture.setTheme(view.mode);
    fixture.setLayout({ compact: view.compact, platform: view.compact ? 'ios' : 'web' });
    fixture.seedQaV3('a1', spec);
  }, { view: { mode: view.mode, compact: view.compact }, spec });
}
async function readState(page) {
  return page.evaluate(() => ({
    open: window.fixture.openAgentCalls.slice(),
    calls: window.fixture.qaV3Calls.map(c => c.input),
    subs: window.fixture.qaV3Submissions.slice(),
    meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
  }));
}
async function assertNoHorizontalOverflow(page, label) {
  const m = await page.evaluate(() => ({ innerWidth, docW: document.documentElement.scrollWidth, bodyW: document.body.scrollWidth }));
  assert.ok(m.docW <= m.innerWidth + 1, `${label}: 不得横向溢出 ${JSON.stringify(m)}`);
  assert.ok(m.bodyW <= m.innerWidth + 1, `${label}: body 不得横向溢出 ${JSON.stringify(m)}`);
}

for (const view of VIEWPORTS) {
  const { tag } = view;

  await check(`${tag}: R2 F-01 陈旧快照下 holdNextQaV3Metadata 连续提交 qa-1→qa-2 绝不回绕旧 qa-1，直接 leave 返回主会话并清零胶囊`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      await seed(page, view, twoTopicScenario());
      await pill(page).waitFor({ state: 'visible' });
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-1"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-101"]').waitFor({ state: 'visible' });

      // 延迟客户端 metadata 推送，使客户端快照一直滞留在 [qa-1, qa-2]。
      await page.evaluate(() => window.fixture.holdNextQaV3Metadata());

      // 第 1 次完成：提交 qa-1 → 原地顺切 qa-2，客户端快照仍含 qa-1。
      await page.locator('[data-testid="qa-focus-primary"]').click();
      await page.locator('[data-testid="qa-round-t-qa2"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-201"]').waitFor({ state: 'visible' });
      const mid = await readState(page);
      assert.equal(mid.meta['session-workbench-qa'].topics['qa-1'].awaiting !== null, true, '客户端快照仍滞留含 qa-1');
      assert.equal(mid.subs.length, 1);
      assert.deepEqual(mid.open, [], '完成 qa-1 后不返回主会话');

      // 第 2 次完成（快照仍滞留 [qa-1, qa-2]）：提交 qa-2 → 必须直接 leave 回主会话，绝不能跳回已完成 qa-1。
      await page.locator('[data-testid="qa-focus-primary"]').click();
      await main(page).waitFor({ state: 'visible', timeout: 4000 });
      assert.equal(await focus(page).count(), 0, '两话题均本地完成后专注页必须关闭返回主会话，不得跳回 qa-1');
      const afterLeave = await readState(page);
      assert.equal(afterLeave.subs.length, 2);
      assert.deepEqual(afterLeave.subs.map(s => s.topicId), ['qa-1', 'qa-2']);
      assert.equal(afterLeave.open.length, 1, '全清后调用一次 openAgent 返回主会话');
      assert.deepEqual(
        afterLeave.calls.filter(c => c.action === 'get_topic').map(c => c.topicId),
        ['qa-1', 'qa-2'],
        '严禁把已完成旧话题 qa-1 当下一条再次加载',
      );
      await assertNoHorizontalOverflow(page, `${tag} leave`);

      // 释放延迟推送的 metadata：服务端已将 qa-1/qa-2 均 settled，胶囊随之消失。
      await page.evaluate(() => window.fixture.releaseHeldQaV3Metadata());
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="qa-v3-pills"] button').length === 0);
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} F-01 两话题连刷零错误: ${pageErrors.join('\n')}`);
  });

  await check(`${tag}: R2 F-01 三话题连刷含同话题多卡与标已读——部分提交不立墓碑，陈旧快照连刷 qa-2→qa-1→qa-3 不回绕并正确 leave`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      await seed(page, view, threeTopicMultiCardScenario());
      await pill(page).waitFor({ state: 'visible' });
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-2"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-201"]').waitFor({ state: 'visible' });

      // qa-2 首卡提交（stillActive=true）：留在 qa-2 展示第 2 张卡 c-202，不立墓碑；
      // 提交后 qa-2.updatedAt 最新，权威队列为 [qa-2, qa-1, qa-3]。
      await page.locator('[data-testid="qa-focus-primary"]').click();
      await page.locator('[data-testid="qa-focus-card-c-202"]').waitFor({ state: 'visible' });
      assert.equal(await page.locator('[data-testid="qa-round-t-qa2"]').isVisible(), true);

      // 冻结客户端 metadata 快照于 [qa-2, qa-1, qa-3]，连续完成 3 条。
      await page.evaluate(() => window.fixture.holdNextQaV3Metadata());

      // 完成 qa-2 末卡 → 顺切 qa-1（待确认）。
      await page.locator('[data-testid="qa-focus-primary"]').click();
      await page.locator('[data-testid="qa-round-t-qa1"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-101"]').waitFor({ state: 'visible' });

      // 完成 qa-1 → 跳过已完成墓碑 qa-2，顺切 qa-3（蓝未读）。
      await page.locator('[data-testid="qa-focus-primary"]').click();
      await page.locator('[data-testid="qa-round-t-qa3"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-mark-read"]').waitFor({ state: 'visible' });

      // 标已读 qa-3 → 三话题均已完成，队尾回绕跳过两座墓碑 qa-2/qa-1，立即 leave 回主会话。
      await page.locator('[data-testid="qa-mark-read"]').click();
      await main(page).waitFor({ state: 'visible', timeout: 4000 });
      assert.equal(await focus(page).count(), 0);
      const after = await readState(page);
      assert.equal(after.open.length, 1);
      assert.deepEqual(
        after.calls.filter(c => c.action === 'get_topic').map(c => c.topicId),
        ['qa-2', 'qa-2', 'qa-1', 'qa-3'],
        '三话题连刷仅在 qa-2 首卡 revision+1 时重载一次，随后按 qa-2→qa-1→qa-3 单程推进，绝不回绕任何已完成旧话题',
      );
      await page.evaluate(() => window.fixture.releaseHeldQaV3Metadata());
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="qa-v3-pills"] button').length === 0);
      await assertNoHorizontalOverflow(page, `${tag} three-topic`);
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} F-01 三话题多卡连刷零错误: ${pageErrors.join('\n')}`);
  });
}

await check('desktop-light: R2 F-01 服务端推送新回合 revision > completedRevision 自动清除墓碑恢复可见并可顺切', async () => {
  const view = VIEWPORTS[1];
  const pageErrors = [];
  const { context, page } = await openClient(view, pageErrors);
  try {
    await seed(page, view, twoTopicScenario());
    await pill(page).waitFor({ state: 'visible' });
    await pill(page).click();
    await panel(page).locator('[data-testid="qa-inbox-row-qa-1"]').click();
    await focus(page).waitFor({ state: 'visible' });
    await page.locator('[data-testid="qa-focus-card-c-101"]').waitFor({ state: 'visible' });

    // 在 hold 期间提交 qa-1 → 写入 qa-1 墓碑并顺切 qa-2。
    await page.evaluate(() => window.fixture.holdNextQaV3Metadata());
    await page.locator('[data-testid="qa-focus-primary"]').click();
    await page.locator('[data-testid="qa-round-t-qa2"]').waitFor({ state: 'visible' });
    await page.evaluate(() => window.fixture.releaseHeldQaV3Metadata());
    await page.waitForFunction(() => {
      const doc = JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}')['session-workbench-qa'];
      return doc?.topics?.['qa-1']?.revision >= 2 && doc.topics['qa-1'].awaiting === null;
    });

    // 服务端推送 qa-1 新回合（revision > completedRevision）：自动清除 qa-1 墓碑恢复可见。
    await page.evaluate(() => window.fixture.refreshQaV3Externally('a1', 'qa-1', { unreadAssistant: true, settledAt: null }));
    await page.waitForFunction(() => {
      const doc = JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}')['session-workbench-qa'];
      return doc?.topics?.['qa-1']?.revision >= 3 && doc.topics['qa-1'].unreadAssistant === true;
    });

    // 提交 qa-2 → 不应被旧墓碑屏蔽，顺切回已恢复的新回合 qa-1。
    await page.locator('[data-testid="qa-focus-primary"]').click();
    await page.locator('[data-testid="qa-round-t-qa1"]').waitFor({ state: 'visible' });
    await page.locator('[data-testid="qa-mark-read"]').waitFor({ state: 'visible' });
    assert.equal(await focus(page).isVisible(), true, '新回合 revision>墓碑 恢复可见并可顺切');

    // 标已读 qa-1 新回合 → 全部清零返回主会话并隐藏胶囊。
    await page.locator('[data-testid="qa-mark-read"]').click();
    await main(page).waitFor({ state: 'visible', timeout: 4000 });
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="qa-v3-pills"] button').length === 0);
    await context.close();
  } catch (error) {
    await context.close();
    throw error;
  }
  assert.deepEqual(pageErrors, [], `F-01 新回合清墓碑零错误: ${pageErrors.join('\n')}`);
});

await check('mobile-dark: R3 F-01b 外部刷新移出 qa-2 后重放旧快照 4 次再提交 qa-3 与 qa-1，必回主会话且绝不渲染幽灵 qa-2', async () => {
  const view = VIEWPORTS[0]; // 390×844 mobile-dark
  const pageErrors = [];
  const { context, page } = await openClient(view, pageErrors);
  try {
    const now = Date.now();
    const expiresAt = now + 600_000;
    const spec = {
      topics: [
        topicOf(1, { title: '第一条：确认灰度名单', updatedAt: now - 100, awaiting: { cardIds: ['c-101'], expiresAt } }),
        topicOf(2, { title: '第二条：外部已完成幽灵话题', updatedAt: now - 200, awaiting: { cardIds: ['c-201'], expiresAt } }),
        topicOf(3, { title: '第三条：确认监控告警', updatedAt: now - 300, awaiting: { cardIds: ['c-301'], expiresAt } }),
      ],
      choices: {
        version: 1, agentId: 'a1', nextSeq: 400, archivedAt: null, updatedAt: now,
        cards: {
          'c-101': cardOf('c-101', '确认灰度名单'),
          'c-201': cardOf('c-201', '外部已完成幽灵话题'),
          'c-301': cardOf('c-301', '确认监控告警'),
        },
      },
      rounds: roundsOf([[1, '第一条：确认灰度名单'], [2, '第二条：外部已完成幽灵话题'], [3, '第三条：确认监控告警']]),
    };
    await seed(page, view, spec);
    // 抓取初始陈旧快照（含 qa-2 rev=1 待确认），供外部完成 qa-2 后反复重放。
    const staleSnapshot = await page.evaluate(() => JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'));

    await pill(page).waitFor({ state: 'visible' });
    await pill(page).click();
    await panel(page).locator('[data-testid="qa-inbox-row-qa-2"]').click();
    await focus(page).waitFor({ state: 'visible' });
    await page.locator('[data-testid="qa-round-t-qa2"]').waitFor({ state: 'visible' });
    await page.locator('[data-testid="qa-focus-card-c-201"]').waitFor({ state: 'visible' });

    // 外部权威刷新完成 qa-2（revision 1→2）→ UI 自动顺切 qa-3。
    await page.evaluate(() => window.fixture.refreshQaV3Externally('a1', 'qa-2', { awaiting: null, unreadAssistant: false }));
    await page.locator('[data-testid="qa-round-t-qa3"]').waitFor({ state: 'visible' });
    await page.locator('[data-testid="qa-focus-card-c-301"]').waitFor({ state: 'visible' });

    // 反复重放仍称 qa-2 活跃（rev=1）的陈旧快照 4 次，验证页面稳停 qa-3 不抖动。
    for (let i = 0; i < 4; i += 1) {
      await page.evaluate(snap => { window.fixture.setAgentMetadata('a1', snap); }, staleSnapshot);
      await page.waitForTimeout(40);
      assert.equal(await page.locator('[data-testid="qa-round-t-qa3"]').isVisible(), true, `第 ${i + 1} 次重放旧快照仍应稳停 qa-3`);
      assert.equal(await page.locator('[data-testid="qa-focus-card-c-201"]').count(), 0, `第 ${i + 1} 次重放旧快照不得渲染幽灵 qa-2`);
    }

    // 真实提交 qa-3 → 顺切 qa-1。
    await page.locator('[data-testid="qa-focus-primary"]').click();
    await page.locator('[data-testid="qa-round-t-qa1"]').waitFor({ state: 'visible' });
    await page.locator('[data-testid="qa-focus-card-c-101"]').waitFor({ state: 'visible' });

    // 真实提交 qa-1 → 必须 leave 返回主会话，绝不回绕渲染已外部完成的幽灵 qa-2 / c-201。
    await page.locator('[data-testid="qa-focus-primary"]').click();
    await main(page).waitFor({ state: 'visible', timeout: 4000 });
    assert.equal(await focus(page).count(), 0, '完成 qa-3 与 qa-1 后必须返回主会话，绝不回绕幽灵 qa-2');
    assert.equal(await page.locator('[data-testid="qa-focus-card-c-201"]').count(), 0, '严禁再次渲染已外部完成的幽灵卡片 c-201');
    const after = await readState(page);
    assert.equal(after.open.length, 1, '全部完成后调用一次 openAgent 返回主会话');
    assert.deepEqual(after.subs.map(s => s.topicId), ['qa-3', 'qa-1'], '仅提交 qa-3 与 qa-1，绝不提交幽灵 qa-2');
    const visitedTopics = after.calls
      .filter(c => c.action === 'get_topic')
      .map(c => c.topicId)
      .reduce((acc, id) => (acc.at(-1) === id ? acc : [...acc, id]), []);
    assert.deepEqual(
      visitedTopics,
      ['qa-2', 'qa-3', 'qa-1'],
      '外部移出 qa-2 后经 4 次旧快照重放，单程推进 qa-2→qa-3→qa-1，绝不再次回绕拉取幽灵 qa-2',
    );
    await assertNoHorizontalOverflow(page, 'mobile-dark F-01b');
    await context.close();
  } catch (error) {
    await context.close();
    throw error;
  }
  assert.deepEqual(pageErrors, [], `F-01b 外部移出+旧快照重放零错误: ${pageErrors.join('\n')}`);
});

await check('mobile-dark: R4 F-01c 三话题 [qa-1, qa-2, qa-3] 重放早于 qa-3 诞生前旧快照 3 次再恢复三话题，连刷 qa-1→qa-2 必顺切 qa-3 不提前退回', async () => {
  const view = VIEWPORTS[0]; // 390×844 mobile-dark
  const pageErrors = [];
  const { context, page } = await openClient(view, pageErrors);
  try {
    const now = Date.now();
    const expiresAt = now + 600_000;
    const spec = {
      revision: 3,
      topics: [
        topicOf(1, { title: '第一条：确认发布时段', updatedAt: now - 100, awaiting: { cardIds: ['c-101'], expiresAt } }),
        topicOf(2, { title: '第二条：确认灰度策略', updatedAt: now - 200, awaiting: { cardIds: ['c-201'], expiresAt } }),
        topicOf(3, { title: '第三条：晚到诞生话题 qa-3', updatedAt: now - 300, awaiting: { cardIds: ['c-301'], expiresAt } }),
      ],
      choices: {
        version: 1, agentId: 'a1', nextSeq: 400, archivedAt: null, updatedAt: now,
        cards: {
          'c-101': cardOf('c-101', '确认发布时段'),
          'c-201': cardOf('c-201', '确认灰度策略'),
          'c-301': cardOf('c-301', '晚到诞生话题 qa-3'),
        },
      },
      rounds: roundsOf([[1, '第一条：确认发布时段'], [2, '第二条：确认灰度策略'], [3, '第三条：晚到诞生话题 qa-3']]),
    };
    await seed(page, view, spec);
    const fresh3Snap = await page.evaluate(() => JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'));
    // 构造早于 qa-3 诞生前的合法旧快照（只含 qa-1、qa-2，彻底不含 qa-3）：
    //  - preBirthLowDocRev：低文档世代 doc.revision = 2（验证主防线 docRevision 整帧丢弃）；
    //  - preBirthSameDocRev：同文档世代 doc.revision = 3（验证次防线绝不给缺席未结算的 qa-3 立误墓碑）。
    const makePreBirth = docRev => {
      const snap = structuredClone(fresh3Snap);
      const doc = snap['session-workbench-qa'];
      delete doc.topics['qa-3'];
      doc.revision = docRev;
      doc.nextSeq = 2;
      doc.review.pendingCount = 2;
      doc.review.actionableCount = 2;
      doc.review.items = doc.review.items.filter(item => item.topicId !== 'qa-3');
      delete snap['session-workbench-choices'].cards['c-301'];
      return snap;
    };
    const preBirthLowDocRev = makePreBirth(2);
    const preBirthSameDocRev = makePreBirth(3);

    await pill(page).waitFor({ state: 'visible' });
    await pill(page).click();
    await panel(page).locator('[data-testid="qa-inbox-row-qa-1"]').click();
    await focus(page).waitFor({ state: 'visible' });
    await page.locator('[data-testid="qa-round-t-qa1"]').waitFor({ state: 'visible' });
    await page.locator('[data-testid="qa-focus-card-c-101"]').waitFor({ state: 'visible' });

    // 重放早于 qa-3 诞生前的旧快照共 3 次（2 次低 docRevision + 1 次同 docRevision 缺员），绝不可给 qa-3 误立墓碑。
    for (const snap of [preBirthLowDocRev, preBirthLowDocRev, preBirthSameDocRev]) {
      await page.evaluate(s => { window.fixture.setAgentMetadata('a1', s); }, snap);
      await page.waitForTimeout(40);
      assert.equal(await page.locator('[data-testid="qa-round-t-qa1"]').isVisible(), true, '重放早于 qa-3 的旧快照期间应稳停 qa-1');
    }

    // 送回最新权威三话题快照（qa-3 仍为 rev=1）。
    await page.evaluate(s => { window.fixture.setAgentMetadata('a1', s); }, fresh3Snap);
    await page.waitForTimeout(40);

    // 提交 qa-1 → 顺切 qa-2。
    await page.locator('[data-testid="qa-focus-primary"]').click();
    await page.locator('[data-testid="qa-round-t-qa2"]').waitFor({ state: 'visible' });
    await page.locator('[data-testid="qa-focus-card-c-201"]').waitFor({ state: 'visible' });

    // 提交 qa-2 → 必须顺切到 qa-3，绝不可提前退回主会话把未处理的 qa-3 跳过！
    await page.locator('[data-testid="qa-focus-primary"]').click();
    await page.locator('[data-testid="qa-round-t-qa3"]').waitFor({ state: 'visible', timeout: 4000 });
    await page.locator('[data-testid="qa-focus-card-c-301"]').waitFor({ state: 'visible', timeout: 4000 });
    assert.equal(await focus(page).isVisible(), true, '提交 qa-2 后必须留在专注页展示 qa-3');
    const mid = await readState(page);
    assert.deepEqual(mid.open, [], 'qa-3 尚未处理前绝不可提前退回主会话');

    // 提交 qa-3 → 全部清零才返回主会话且胶囊消失。
    await page.locator('[data-testid="qa-focus-primary"]').click();
    await main(page).waitFor({ state: 'visible', timeout: 4000 });
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="qa-v3-pills"] button').length === 0);
    const after = await readState(page);
    assert.equal(after.open.length, 1);
    assert.deepEqual(after.subs.map(s => s.topicId), ['qa-1', 'qa-2', 'qa-3'], '三话题完整提交，未跳过 qa-3');
    await assertNoHorizontalOverflow(page, 'mobile-dark F-01c');
    await context.close();
  } catch (error) {
    await context.close();
    throw error;
  }
  assert.deepEqual(pageErrors, [], `F-01c 早于诞生前旧快照不误立墓碑零错误: ${pageErrors.join('\n')}`);
});

await browser.close();
await new Promise(resolve => server.close(resolve));

console.log(`\n[choices-r2-qa-regressions-browser] ${failures.length === 0 ? 'PASS' : 'FAIL'} ${count} checks passed, ${failures.length} failure(s), evidence: ${evidenceDir}`);
if (failures.length > 0) {
  console.error(JSON.stringify(failures.map(f => ({ name: f.name, message: f.message.slice(0, 800) })), null, 2));
  process.exit(1);
}
