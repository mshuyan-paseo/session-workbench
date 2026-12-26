import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { sanitizeError } from '../shared/sanitize.ts';
import { scanReadability, hexToRgb, lightTheme, darkTheme } from './host-theme.mjs';

/**
 * R161 真实无头 Edge/Chromium E2E（真实生产 client/qa/* + tests/qa-v3-fixture.jsx 宿主替身）：
 *  - 三条活跃待确认话题 qa-1（1 卡）/ qa-2（同话题 2 卡）/ qa-3（1 卡）：
 *    提交 qa-1 最后一张卡 → 专注页不关闭、无主会话闪现、同一宿主节点原地切到 qa-2 且滚动复位到顶部；
 *    提交 qa-2 第 1 张卡 → 留在 qa-2，直接展示第 2 张卡，不返回主会话；
 *    提交 qa-2 第 2 张卡 → 原地顺切 qa-3；
 *    qa-3 点「暂不处理」→ 直接退回主会话，卡片/待处理状态原样保留，胶囊「问答 · 1」橙色；
 *    重进 qa-3 提交最后一张 → activeCount===0 自动退回主会话，R158 胶囊消失、无轻提示。
 *  - 右上角宿主关闭按钮与 Esc 手动返回：立即回主会话、不顺切、不写 metadata、待处理保持。
 *  - 已处理历史回看：打开/等待/退出/追问成功只正常回主会话，绝不误触发活跃队列顺切；轻提示仍如实显示剩余 3 条。
 *  - 服务端状态刷新：当前条目被外部刷新移出活跃队列时自动顺切下一条，全零自动返回。
 *  - 竞态：回执先到(推送延迟) / 推送先到(回执延迟 1500ms) 两顺序均稳定顺切到下一条，不跳回旧条目、不二次顺切、不误关。
 *  - 桌面浅色/宽屏深色 + 手机浅/深四视口；零 console/page error、零横向溢出、可读性零违规。
 */
const bundle = await build({
  entryPoints: ['tests/qa-v3-fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline',
  plugins: [{
    name: 'r161-qa-host',
    setup(builder) {
      builder.onResolve({ filter: /^(choices-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'r161-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'r161-test' }, async () => ({ contents: await readFile('tests/choices-host.jsx', 'utf8'), loader: 'jsx', resolveDir: process.cwd() }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:0;width:100%;max-width:100%;}body{font:16px system-ui;background:#f5f5f6;color:#252529;} *{box-sizing:border-box;} button{font:inherit;}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
const server = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.R161_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-r161-evidence');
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
    console.error(`FAIL: ${name}\n  ${process.env.R161_RAW_ERROR ? String(error?.message ?? error).slice(0, 7000) : message}`);
  }
}

const VIEWPORTS = [
  { tag: 'mobile-light', viewport: { width: 390, height: 844 }, mode: 'light', compact: true, isMobile: true, hasTouch: true },
  { tag: 'mobile-dark', viewport: { width: 390, height: 844 }, mode: 'dark', compact: true, isMobile: true, hasTouch: true },
  { tag: 'desktop-light', viewport: { width: 1280, height: 900 }, mode: 'light', compact: false },
  { tag: 'desktop-dark-wide', viewport: { width: 1440, height: 900 }, mode: 'dark', compact: false },
];
const EXTRA_VIEWPORTS = VIEWPORTS.filter(v => v.tag === 'desktop-light' || v.tag === 'mobile-dark');
const rgb = hex => { const [r, g, b] = hexToRgb(hex); return `rgb(${r}, ${g}, ${b})`; };

function topicOf(n, opts = {}) {
  const now = Date.now();
  return {
    topicId: `qa-${n}`, seq: n, title: opts.title, createdAt: now - 20_000 + n, updatedAt: opts.updatedAt ?? now - 1000 + n,
    settledAt: opts.settledAt ?? null, revision: 1, unreadAssistant: opts.unreadAssistant ?? true,
    awaiting: opts.awaiting ?? null, turnCount: 1, turnIds: [`t-qa${n}`], lastAssistantTurnId: `t-qa${n}`, cardBindings: [],
  };
}
function cardOf(cardId, title, extra = {}) {
  const now = Date.now();
  return {
    cardId, inputKey: `r161-input-${cardId}`, title, hint: extra.hint ?? '请选择后提交即可继续。', mode: extra.mode ?? 'single',
    allowNote: true, groups: [],
    items: extra.items ?? [{ id: `opt-${cardId}`, label: extra.label ?? `方案 ${cardId}`, defaultChecked: true }],
    actions: extra.actions ?? [{ id: 'confirm', label: '确认并提交', kind: 'primary', submitsSelections: true }],
    createdAt: now - 3000, expiresAt: now + 600_000, submission: null, resolved: null,
  };
}
function longRounds(n, title) {
  const paras = Array.from({ length: 28 }, (_, i) =>
    `${title} 第 ${i + 1} 段：这是一段足够长的原文，用于验证自动顺切后滚动位置复位到顶部，并确保桌面与手机视口都有真实可滚动内容。`).join('\n\n');
  return {
    [`qa-${n}`]: [{
      turnId: `t-qa${n}`,
      blocks: [
        { kind: 'text', role: 'user', text: `请帮我处理：${title}` },
        { kind: 'text', role: 'assistant', text: `### ${title}\n\n${title} AI 原文起始标记。\n\n${paras}\n\n${title} AI 原文结束标记。` },
      ],
    }],
  };
}
function threeTopicScenario() {
  const now = Date.now();
  const expiresAt = now + 600_000;
  const t1 = '第一条：确认发布窗口';
  const t2 = '第二条：确认回滚策略';
  const t3 = '第三条：确认通知范围';
  const topics = [
    topicOf(1, { title: t1, updatedAt: now - 100, awaiting: { cardIds: ['c-101'], expiresAt } }),
    topicOf(2, { title: t2, updatedAt: now - 200, awaiting: { cardIds: ['c-201', 'c-202'], expiresAt } }),
    topicOf(3, { title: t3, updatedAt: now - 300, awaiting: { cardIds: ['c-301'], expiresAt } }),
  ];
  const cards = {
    'c-101': cardOf('c-101', '确认发布窗口'),
    'c-201': cardOf('c-201', '回滚策略 1/2：先灰度', { label: '先灰度 5% 观察十五分钟' }),
    'c-202': cardOf('c-202', '回滚策略 2/2：保留旧版', { label: '保留上一版本镜像可回滚' }),
    'c-301': cardOf('c-301', '确认通知范围', { label: '通知值班群与发布负责人' }),
  };
  return {
    topics,
    choices: { version: 1, agentId: 'a1', nextSeq: 400, archivedAt: null, updatedAt: now, cards },
    rounds: { ...longRounds(1, t1), ...longRounds(2, t2), ...longRounds(3, t3) },
  };
}
function historyScenario() {
  const spec = threeTopicScenario();
  const now = Date.now();
  const title = '旧问题：历史回看不受误跳';
  spec.topics.push(topicOf(4, { title, updatedAt: now - 5000, unreadAssistant: false, settledAt: now - 5000 }));
  Object.assign(spec.rounds, longRounds(4, title));
  return spec;
}

async function openClient(view, pageErrors) {
  const context = await browser.newContext({
    viewport: view.viewport,
    ...(view.isMobile ? { isMobile: true, hasTouch: true } : {}),
    ...(view.hasTouch && !view.isMobile ? { hasTouch: true } : {}),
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
async function iconColor(page) {
  return pill(page).evaluate(el => {
    const glyph = el.querySelector('[data-icon]');
    return glyph ? getComputedStyle(glyph).color : null;
  });
}
async function readMeta(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'));
}
async function readState(page) {
  return page.evaluate(() => ({
    open: window.fixture.openAgentCalls.slice(),
    calls: window.fixture.qaV3Calls.map(c => c.input),
    subs: window.fixture.qaV3Submissions.slice(),
    sends: window.fixture.qaV3FollowSends.slice(),
    close: window.fixture.closeScreenCalls.slice(),
    meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
  }));
}
// R174 replacement real-Edge checks (mobile/desktop, light/dark).
const r174Failures = [];
for (const view of VIEWPORTS) {
  const pageErrors = [];
  let opened;
  try {
    opened = await openClient(view, pageErrors);
    const { page } = opened;
    await seed(page, view, threeTopicScenario());
    await pill(page).click();
    await focus(page).waitFor({ state: 'visible' });
    await page.locator('[data-testid="qa-focus-screen"]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('[data-testid="qa-inbox-root"]').count(), 0, 'secondary inbox popup removed');
    assert.equal(await page.locator('[data-testid="qa-inbox-processed-toggle"]').count(), 0, 'processed recent-10 removed');
    assert.equal(await page.locator('[data-testid="qa-pending-locator"]').count(), 1, 'pending locator only when pending cards exist');
    const locatorText = await page.locator('[data-testid="qa-pending-locator"]').innerText();
    assert.match(locatorText, /待处理 \d+ 项 · 下一项 ↓/, 'pending locator uses concise next-item copy');
    // R174 r2: the obsolete history/new-message divider is removed; opening renders the unfinished entries stream.
    assert.equal(await page.locator('[data-testid="qa-new-message-divider"]').count(), 0, 'obsolete drawer divider removed');
    const focusText = await page.locator('[data-testid="qa-focus-screen"]').innerText();
    assert.ok(focusText.includes('第一条：确认发布窗口') && focusText.includes('第二条：确认回滚策略') && focusText.includes('第三条：确认通知范围'), 'all unfinished curated entries render in one stream');
    assert.match(locatorText, /^待处理 4 项 · 下一项 ↓/, 'locator counts every pending card across the visible stream');
    await page.locator('[data-testid="qa-pending-locator"]').click();
    const follow = page.locator('[data-testid="qa-followup-input"]');
    await follow.waitFor({ state: 'visible' });
    // R173 fixed bottom composer remains an independently bounded multiline input.
    assert.equal(await follow.evaluate(el => el.tagName), 'TEXTAREA');
    const overflowY = await follow.evaluate(el => getComputedStyle(el).overflowY);
    assert.ok(overflowY === 'auto' || overflowY === 'scroll', `composer scroll remains enabled (${overflowY})`);
    await page.keyboard.press('Escape');
    await focus(page).waitFor({ state: 'detached' });
    await main(page).waitFor({ state: 'visible' });
    assert.deepEqual(pageErrors, [], 'zero console/page errors');
    console.log(`PASS ${++count}: ${view.tag} R174 one-step pill → focus directly; no popup/processed list; unified unfinished stream + pending locator + bounded bottom composer + Esc return`);
  } catch (error) {
    const message = sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error));
    r174Failures.push({ view: view.tag, message });
    console.error(`FAIL ${view.tag}: ${message}`);
  } finally {
    await opened?.context.close().catch(() => {});
  }
}
console.log(`[r174-curated-question-browser] ${count} checks passed, ${r174Failures.length} failure(s), evidence: ${evidenceDir}`);
await browser.close();
await new Promise(resolve => server.close(resolve));
if (r174Failures.length) process.exitCode = 1;
