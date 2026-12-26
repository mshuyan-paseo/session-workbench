// R174-DEPRECATED: legacy v0.8.5 multi-topic / QaInboxPanel popup suite. R174 deliberately removed the secondary popup and multi-topic focus switching, so these obsolete scenarios are retired. Replacement real-Edge coverage: tests/r174-curated-question-browser.mjs (plus updated tests/browser.mjs, choices-r80/r50 suites).
console.log('[r174] retired legacy suite: choices-r161-qa-browser.mjs (superseded by single curated stream + one-step focus)');
process.exit(0);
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
async function installFocusObserver(page) {
  await page.evaluate(() => {
    const root = document.getElementById('root');
    const host = document.querySelector('[data-testid="qa-v3-screen-host"]');
    const state = { mainAppeared: false, host, hostChanged: false, hostDisappeared: false };
    state.observer = new MutationObserver(() => {
      if (document.querySelector('[data-testid="qa-v3-main"]')) state.mainAppeared = true;
      const now = document.querySelector('[data-testid="qa-v3-screen-host"]');
      if (now !== state.host) {
        if (now) state.hostChanged = true;
        else state.hostDisappeared = true;
      }
    });
    state.observer.observe(root, { childList: true, subtree: true });
    window.__r161Observer = state;
  });
}
async function observerSnapshot(page) {
  return page.evaluate(() => {
    const state = window.__r161Observer;
    return {
      mainAppeared: state.mainAppeared,
      sameHost: document.querySelector('[data-testid="qa-v3-screen-host"]') === state.host,
      hostChanged: state.hostChanged,
      hostDisappeared: state.hostDisappeared,
    };
  });
}
async function stopObserver(page) {
  await page.evaluate(() => { try { window.__r161Observer?.observer?.disconnect(); } catch { /* ignore */ } });
}
async function scrollToBottom(page, label) {
  const y = await page.locator('[data-testid="qa-focus-scroll"]').evaluate(el => {
    el.scrollTop = el.scrollHeight;
    el.dispatchEvent(new Event('scroll'));
    return el.scrollTop;
  });
  assert.ok(y > 0, `${label}: 切换前专注页应处于向下滚动位置 y=${y}`);
  return y;
}
async function waitScrollTop(page, label) {
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="qa-focus-scroll"]');
    return !!el && el.scrollTop === 0;
  }, null, { timeout: 4000 }).catch(async () => {
    const cur = await page.locator('[data-testid="qa-focus-scroll"]').evaluate(el => el.scrollTop);
    throw new Error(`${label}: 顺切后滚动未复位到顶部 scrollTop=${cur}`);
  });
}
async function assertNoHorizontalOverflow(page, label) {
  const m = await page.evaluate(() => ({ innerWidth, docW: document.documentElement.scrollWidth, bodyW: document.body.scrollWidth }));
  assert.ok(m.docW <= m.innerWidth + 1, `${label}: documentElement 不得横向溢出 ${JSON.stringify(m)}`);
  assert.ok(m.bodyW <= m.innerWidth + 1, `${label}: body 不得横向溢出 ${JSON.stringify(m)}`);
}

for (const view of VIEWPORTS) {
  const { tag, mode } = view;
  const tokens = mode === 'dark' ? darkTheme : lightTheme;
  const mutedRgb = hexToRgb(tokens.colors.foregroundMuted);

  await check(`${tag}: R161 三活跃话题全链路——提交 qa-1 最后一张卡原地顺切 qa-2 且滚动复位；qa-2 同话题两卡首卡停留、次卡顺切 qa-3；暂不处理退回主会话保留 1 条；重进提交清零自动返回并隐藏胶囊`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      await seed(page, view, threeTopicScenario());
      await pill(page).waitFor({ state: 'visible' });
      assert.equal((await pill(page).innerText()).trim(), '问答 · 3');
      assert.equal(await iconColor(page), rgb(tokens.colors.statusWarning), '三条待确认胶囊图标橙色');
      await pill(page).click();
      await panel(page).waitFor({ state: 'visible' });
      const rows = panel(page).locator('[data-testid^="qa-inbox-row-"][role="button"]');
      assert.deepEqual(await rows.evaluateAll(els => els.map(el => el.getAttribute('data-testid'))), ['qa-inbox-row-qa-1', 'qa-inbox-row-qa-2', 'qa-inbox-row-qa-3'], '问答列表权威顺序 qa-1→qa-2→qa-3');
      await panel(page).locator('[data-testid="qa-inbox-row-qa-1"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-round-t-qa1"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-101"]').waitFor({ state: 'visible' });
      await installFocusObserver(page);

      // 1) 提交 qa-1 最后一张卡 → 原地直接展示 qa-2
      await scrollToBottom(page, 'qa-1');
      await page.locator('[data-testid="qa-focus-primary"]').click();
      await page.locator('[data-testid="qa-round-t-qa2"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-201"]').waitFor({ state: 'visible' });
      let obs = await observerSnapshot(page);
      assert.equal(obs.mainAppeared, false, '提交 qa-1 后绝不闪现/跳回主会话');
      assert.equal(obs.sameHost, true, '专注页宿主节点原地复用，无重建');
      assert.equal(obs.hostChanged || obs.hostDisappeared, false);
      let state = await readState(page);
      assert.equal(await focus(page).isVisible(), true, '专注页保持打开');
      assert.deepEqual(state.open, [], '自动顺切不调用 openAgent 返回主会话');
      assert.equal(state.subs.length, 1);
      assert.equal(state.subs[0].topicId, 'qa-1'); assert.equal(state.subs[0].cardId, 'c-101');
      assert.equal(state.meta['session-workbench-qa'].topics['qa-1'].awaiting, null, 'qa-1 已提交离队');
      assert.ok(state.meta['session-workbench-qa'].topics['qa-1'].settledAt > 0);
      assert.equal(state.calls.filter(c => c.action === 'get_topic').at(-1).topicId, 'qa-2', '直接按 qa-2 重新加载原文');
      await page.locator('text=第二条：确认回滚策略 AI 原文结束标记').waitFor({ state: 'visible' });
      await waitScrollTop(page, 'qa-1→qa-2');
      let scan = await page.evaluate(scanReadability, { mutedRgb, roots: ['[data-testid="qa-v3-screen-host"]'] });
      assert.ok(scan.scanned > 0 && scan.violations.length === 0, `${tag} qa-2 顺切后可读性: ${JSON.stringify(scan)}`);
      await page.screenshot({ path: join(evidenceDir, `r161-${tag}-focus-qa2.png`) });

      // 2) qa-2 同话题两张卡：提交第 1 张 → 留在 qa-2，直接展示第 2 张
      await scrollToBottom(page, 'qa-2 before first card');
      await page.locator('[data-testid="qa-focus-primary"]').click();
      await page.waitForFunction(() => !document.querySelector('[data-testid="qa-focus-card-c-201"]') && !!document.querySelector('[data-testid="qa-focus-card-c-202"]'));
      state = await readState(page);
      obs = await observerSnapshot(page);
      assert.equal(await focus(page).isVisible(), true, '同话题还有待确认卡片时保持停留');
      assert.equal(await page.locator('[data-testid="qa-round-t-qa2"]').isVisible(), true, '仍停留在 qa-2 专注页原文');
      assert.equal(await page.locator('[data-testid="qa-focus-card-c-202"]').isVisible(), true, '第 2 张卡直接展示可交互');
      assert.equal(await page.locator('[data-testid="qa-focus-card-c-201"]').count(), 0, '第 1 张卡已提交移出');
      assert.equal(obs.mainAppeared, false, '部分提交不闪现主会话');
      assert.equal(obs.sameHost, true);
      assert.deepEqual(state.open, [], '部分提交不调用 navigation.openAgent');
      assert.equal(state.subs.length, 2); assert.equal(state.subs[1].topicId, 'qa-2'); assert.equal(state.subs[1].cardId, 'c-201');
      assert.deepEqual(state.meta['session-workbench-qa'].topics['qa-2'].awaiting.cardIds, ['c-202'], 'qa-2 仍保留第 2 张待确认卡');
      assert.equal(state.meta['session-workbench-qa'].topics['qa-2'].settledAt, null, 'qa-2 尚未 settled');
      assert.ok(state.meta['session-workbench-choices'].cards['c-201'].submission, 'c-201 已落盘 submission');
      assert.equal(state.meta['session-workbench-choices'].cards['c-202'].submission, null, 'c-202 保持未提交');
      assert.equal(state.calls.filter(c => c.action === 'get_topic').at(-1).topicId, 'qa-2', '未跳去 qa-3');

      // 3) 提交 qa-2 第 2 张（最后一张）→ 直接顺切 qa-3，滚动复位顶部
      await scrollToBottom(page, 'qa-2 before last card');
      await page.locator('[data-testid="qa-focus-primary"]').click();
      await page.locator('[data-testid="qa-round-t-qa3"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-301"]').waitFor({ state: 'visible' });
      await page.locator('text=第三条：确认通知范围 AI 原文结束标记').waitFor({ state: 'visible' });
      await waitScrollTop(page, 'qa-2→qa-3');
      obs = await observerSnapshot(page);
      assert.equal(obs.mainAppeared, false, 'qa-2→qa-3 期间不闪现主会话');
      assert.equal(obs.sameHost, true, 'qa-2→qa-3 仍在同一专注页实例原地切换');
      state = await readState(page);
      assert.equal(await focus(page).isVisible(), true);
      assert.deepEqual(state.open, [], '顺切 qa-3 不调用 openAgent');
      assert.equal(state.subs.length, 3); assert.equal(state.subs[2].topicId, 'qa-2'); assert.equal(state.subs[2].cardId, 'c-202');
      const qa2 = state.meta['session-workbench-qa'].topics['qa-2'];
      assert.equal(qa2.awaiting, null, 'qa-2 两张卡全部提交后 awaiting 清空');
      assert.ok(qa2.settledAt > 0, 'qa-2 已 settled');
      assert.equal(state.calls.filter(c => c.action === 'get_topic').at(-1).topicId, 'qa-3', '直接切换到 qa-3 并加载原文');
      await page.screenshot({ path: join(evidenceDir, `r161-${tag}-focus-qa3.png`) });

      // 4) qa-3 点「暂不处理」→ 直接退回主会话，卡片/待处理原样保留，胶囊「问答 · 1」橙色
      const beforeDefer = await page.evaluate(() => ({ meta: localStorage.getItem('choices.test.meta.a1'), calls: window.fixture.qaV3Calls.length, open: window.fixture.openAgentCalls.length }));
      await page.locator('[data-testid="qa-focus-defer"]').click();
      await main(page).waitFor({ state: 'visible' });
      await page.waitForFunction(() => document.querySelector('[data-testid="qa-v3-pills"] button')?.textContent.trim() === '问答 · 1');
      state = await readState(page);
      const beforeMeta = JSON.parse(beforeDefer.meta);
      assert.equal(await focus(page).count(), 0, '暂不处理立即关闭专注页');
      assert.equal(state.calls.length, beforeDefer.calls, '暂不处理仅本地返回，零新 RPC');
      assert.equal(state.open.length, beforeDefer.open + 1, '仅一次本地 openAgent 返回');
      assert.deepEqual(state.open.at(-1), { agentId: 'a1', serverId: 's1' });
      assert.deepEqual(state.meta['session-workbench-qa'].topics['qa-3'].awaiting, beforeMeta['session-workbench-qa'].topics['qa-3'].awaiting, 'qa-3 待确认状态原样保留');
      assert.equal(state.meta['session-workbench-choices'].cards['c-301'].submission, null, 'c-301 卡片未被消耗');
      assert.equal((await pill(page).innerText()).trim(), '问答 · 1', '主会话胶囊计数为 1');
      assert.equal(await iconColor(page), rgb(tokens.colors.statusWarning), '剩余待确认胶囊仍橙色');
      assert.equal(await page.locator('[data-testid="qa-return-notice-next"]').count(), 0, '本地暂缓不产生轻提示');
      await page.screenshot({ path: join(evidenceDir, `r161-${tag}-main-after-defer.png`) });

      // 5) 重进 qa-3 提交最后一张 → 全部清零自动退回主会话，胶囊消失
      const openBeforeFinal = state.open.length;
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-3"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-301"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-primary"]').click();
      await main(page).waitFor({ state: 'visible' });
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="qa-v3-pills"] button').length === 0);
      state = await readState(page);
      assert.equal(await focus(page).count(), 0, '全部清零自动关闭专注页');
      assert.equal(state.open.length, openBeforeFinal + 1, '全部清零调用一次 openAgent 返回');
      assert.deepEqual(state.open.at(-1), { agentId: 'a1', serverId: 's1' });
      assert.equal(state.subs.length, 4); assert.equal(state.subs[3].topicId, 'qa-3'); assert.equal(state.subs[3].cardId, 'c-301');
      assert.equal(state.meta['session-workbench-qa'].review.actionableCount, 0, '活跃计数清零');
      for (const n of [1, 2, 3]) {
        assert.equal(state.meta['session-workbench-qa'].topics[`qa-${n}`].awaiting, null, `qa-${n} awaiting 已清空`);
        assert.equal(state.meta['session-workbench-qa'].topics[`qa-${n}`].unreadAssistant, false, `qa-${n} 未读已清`);
      }
      assert.equal(await pill(page).count(), 0, 'R158：无活跃条目时问答胶囊彻底消失');
      assert.equal(await page.locator('[data-testid="qa-return-notice-next"]').count(), 0, '清零无轻提示');
      assert.equal(await page.locator('[data-testid="qa-v3-pills"] [aria-label="问答"], [data-testid="qa-v3-pills"] [aria-label^="问答 ·"]').count(), 0);
      await assertNoHorizontalOverflow(page, `${tag} R161 main final`);
      scan = await page.evaluate(scanReadability, { mutedRgb, roots: ['[data-testid="qa-v3-main"]'] });
      assert.ok(scan.scanned > 0 && scan.violations.length === 0, `${tag} R161 结束主会话可读性: ${JSON.stringify(scan)}`);
      await page.screenshot({ path: join(evidenceDir, `r161-${tag}-main-final.png`) });
      await stopObserver(page);
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} R161 主链路零 console/page error: ${pageErrors.join('\n')}`);
  });
}

for (const view of EXTRA_VIEWPORTS) {
  const { tag } = view;

  await check(`${tag}: R161 不变量3/4——右上角宿主关闭与 Esc 立即返回主会话不顺切且待处理原样保留；已处理历史打开/退出/追问成功只正常返回，不误跳活跃队列`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      await seed(page, view, historyScenario());
      await pill(page).waitFor({ state: 'visible' });
      assert.equal((await pill(page).innerText()).trim(), '问答 · 3', '仅统计 3 条活跃，历史不计入胶囊');

      // 右上角宿主关闭：直接回主会话，不自动跳下一条，不发 RPC、不写 metadata。
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-1"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-101"]').waitFor({ state: 'visible' });
      const beforeClose = await page.evaluate(() => ({ meta: localStorage.getItem('choices.test.meta.a1'), calls: window.fixture.qaV3Calls.length, open: window.fixture.openAgentCalls.length, close: window.fixture.closeScreenCalls.length }));
      await page.locator('[data-testid="plugin-surface-close"]').click();
      await main(page).waitFor({ state: 'visible' });
      let state = await readState(page);
      assert.equal(await focus(page).count(), 0, '右上角关闭立即关闭专注页');
      assert.equal(state.close.length, beforeClose.close + 1, '宿主关闭按钮触发一次关闭路由');
      assert.equal(state.open.length, beforeClose.open, '宿主关闭不调用插件 navigation.openAgent');
      assert.equal(state.calls.length, beforeClose.calls, '关闭不产生任何新 RPC');
      assert.equal(JSON.stringify(state.meta), JSON.stringify(JSON.parse(beforeClose.meta)), '关闭不写 metadata，卡片与待处理原样保留');
      assert.equal((await pill(page).innerText()).trim(), '问答 · 3', '关闭后主会话胶囊仍为 3');
      assert.equal(await page.locator('[data-testid="qa-return-notice-next"]').count(), 0, '手动关闭不产生轻提示');
      // 重新播种含已处理历史 qa-4 的三活跃话题场景，验证历史回看。
      await seed(page, view, historyScenario());
      await pill(page).waitFor({ state: 'visible' });

      // 主动点开已处理历史 qa-4：不自动顺切，等待观察仍留在历史。
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-processed-toggle"]').click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-4"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-round-t-qa4"]').waitFor({ state: 'visible' });
      await page.waitForTimeout(160);
      state = await readState(page);
      assert.equal(await focus(page).isVisible(), true, '历史回看保持在 qa-4 专注页');
      assert.equal(await page.locator('[data-testid="qa-round-t-qa4"]').isVisible(), true, '历史原文仍展示');
      assert.equal(state.calls.filter(c => c.action === 'get_topic').at(-1).topicId, 'qa-4', '只加载历史 qa-4，未误跳活跃队列');
      assert.deepEqual(state.open, [], '打开历史不自动顺切也不返回');

      // 历史页按 Esc → 正常返回主会话一次，不跳向任何活跃条目。
      const metaBeforeEsc = JSON.stringify(state.meta);
      await page.keyboard.press('Escape');
      await main(page).waitFor({ state: 'visible' });
      state = await readState(page);
      assert.equal(await focus(page).count(), 0);
      assert.deepEqual(state.open, [{ agentId: 'a1', serverId: 's1' }], 'Esc 只做一次正常返回');
      assert.equal(JSON.stringify(state.meta), metaBeforeEsc, 'Esc 返回不改写任何 metadata');
      assert.equal((await pill(page).innerText()).trim(), '问答 · 3', '历史回看退出后活跃仍 3 条');
      assert.equal(await page.locator('[data-testid="qa-return-notice-next"]').count(), 0, '历史 Esc 退出不弹误跳提示');

      // 重开历史并发起追问：成功只正常返回主会话，不误跳活跃队列；轻提示如实显示剩余 3 条。
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-processed-toggle"]').click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-4"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-round-t-qa4"]').waitFor({ state: 'visible' });
      const input = page.locator('[data-testid="qa-followup-input"]');
      await input.fill('追问历史记录不应误跳');
      await page.locator('[data-testid="qa-followup-send"]').click();
      await main(page).waitFor({ state: 'visible' });
      state = await readState(page);
      assert.equal(await focus(page).count(), 0, '历史追问成功正常离开专注页');
      assert.equal(state.sends.length, 1); assert.equal(state.sends[0].topicId, 'qa-4'); assert.equal(state.sends[0].text, '追问历史记录不应误跳');
      assert.deepEqual(state.open, [{ agentId: 'a1', serverId: 's1' }, { agentId: 'a1', serverId: 's1' }], '历史追问成功仅一次正常返回，绝不额外跳向活跃 qa-1/2/3');
      assert.equal(state.calls.filter(c => c.action === 'get_topic').every(c => c.topicId === 'qa-4'), true, '历史操作全程未切去任何活跃 topic');
      assert.equal(state.meta['session-workbench-qa'].topics['qa-4'].awaiting, null);
      assert.equal(state.meta['session-workbench-qa'].topics['qa-4'].unreadAssistant, false, '历史 qa-4 仍是已处理');
      const notice = page.locator('[data-testid="qa-return-notice-next"]');
      await notice.waitFor({ state: 'visible' });
      assert.equal((await notice.innerText()).trim(), '还有 3 条待查看 · 看下一条', '正常返回主会话的轻提示剩余数如实为 3');
      assert.equal((await pill(page).innerText()).trim(), '问答 · 3');
      await page.screenshot({ path: join(evidenceDir, `r161-${tag}-history-return-notice.png`) });
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} R161 手动关闭/历史回看零 console/page error: ${pageErrors.join('\n')}`);
  });

  await check(`${tag}: R161 不变量2 服务端状态刷新——当前条目被外部刷新移出活跃队列时自动顺切下一条，连续移出全零自动返回主会话隐藏胶囊`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      await seed(page, view, threeTopicScenario());
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-1"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-101"]').waitFor({ state: 'visible' });
      await installFocusObserver(page);
      // 外部服务端刷新先让 qa-1 离开活跃队列（非本页动作、无 RPC 回执）。
      const refreshed1 = await page.evaluate(() => window.fixture.refreshQaV3Externally('a1', 'qa-1', { awaiting: null, unreadAssistant: false }));
      assert.equal(refreshed1, true);
      await page.locator('[data-testid="qa-round-t-qa2"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-201"]').waitFor({ state: 'visible' });
      let state = await readState(page);
      let obs = await observerSnapshot(page);
      assert.equal(await focus(page).isVisible(), true, '外部刷新移除当前 qa-1 后自动留在专注页并切到 qa-2');
      assert.equal(obs.mainAppeared, false, '外部刷新顺切绝不闪现主会话');
      assert.equal(obs.sameHost, true);
      assert.deepEqual(state.open, [], '外部刷新顺切不调用 navigation.openAgent');
      assert.equal(state.calls.filter(c => c.action === 'get_topic').at(-1).topicId, 'qa-2', '自动加载 qa-2 原文');
      // 再把 qa-2 移出活跃队列 → 自动切到 qa-3。
      const refreshed2 = await page.evaluate(() => window.fixture.refreshQaV3Externally('a1', 'qa-2', { awaiting: null, unreadAssistant: false }));
      assert.equal(refreshed2, true);
      await page.locator('[data-testid="qa-round-t-qa3"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-301"]').waitFor({ state: 'visible' });
      state = await readState(page);
      obs = await observerSnapshot(page);
      assert.equal(await focus(page).isVisible(), true);
      assert.equal(obs.mainAppeared, false);
      assert.equal(obs.sameHost, true);
      assert.deepEqual(state.open, []);
      assert.equal(state.calls.filter(c => c.action === 'get_topic').at(-1).topicId, 'qa-3');
      // 最后一条 qa-3 也被外部刷新移出 → activeCount===0 自动返回主会话，胶囊消失。
      const refreshed3 = await page.evaluate(() => window.fixture.refreshQaV3Externally('a1', 'qa-3', { awaiting: null, unreadAssistant: false }));
      assert.equal(refreshed3, true);
      await main(page).waitFor({ state: 'visible' });
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="qa-v3-pills"] button').length === 0);
      state = await readState(page);
      assert.equal(await focus(page).count(), 0, '全部活跃被刷新移除后自动关闭专注页');
      assert.deepEqual(state.open, [{ agentId: 'a1', serverId: 's1' }], '全零自动返回主会话一次');
      assert.equal(state.meta['session-workbench-qa'].review.actionableCount, 0);
      assert.equal(await pill(page).count(), 0, '无剩余活跃问答胶囊消失');
      await stopObserver(page);
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} R161 外部刷新顺切零 console/page error: ${pageErrors.join('\n')}`);
  });

  await check(`${tag}: R161 不变量5 竞态A 回执先到、metadata 推送稍后到——立即原地顺切 qa-2，迟到快照不跳回旧 qa-1 也不二次顺切 qa-3`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      await seed(page, view, threeTopicScenario());
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-1"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-101"]').waitFor({ state: 'visible' });
      await installFocusObserver(page);
      await page.evaluate(() => window.fixture.holdNextQaV3Metadata());
      await page.locator('[data-testid="qa-focus-primary"]').click();
      await page.locator('[data-testid="qa-round-t-qa2"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-201"]').waitFor({ state: 'visible' });
      const beforePush = await readState(page);
      assert.equal(beforePush.meta['session-workbench-qa'].topics['qa-1'].awaiting !== null, true, '此时客户端 metadata 仍为旧快照（推送被刻意延迟）');
      assert.equal(beforePush.subs.length, 1, '服务端已受理并返回回执');
      assert.equal(await focus(page).isVisible(), true, '回执先到即可立即原地顺切到 qa-2');
      assert.deepEqual(beforePush.open, [], '尚未返回主会话');
      let obs = await observerSnapshot(page);
      assert.equal(obs.mainAppeared, false);
      assert.equal(obs.sameHost, true);
      // 释放迟到推送快照：qa-1 变为已处理，只应稳定停留在 qa-2。
      await page.evaluate(() => window.fixture.releaseHeldQaV3Metadata());
      await page.waitForFunction(() => {
        const doc = JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}')['session-workbench-qa'];
        return !!doc?.topics?.['qa-1'] && doc.topics['qa-1'].awaiting === null && doc.topics['qa-1'].unreadAssistant === false;
      });
      await page.waitForTimeout(180);
      const afterPush = await readState(page);
      obs = await observerSnapshot(page);
      assert.equal(await focus(page).isVisible(), true, '迟到推送后仍留在专注页');
      assert.equal(await page.locator('[data-testid="qa-round-t-qa2"]').isVisible(), true, '仍展示 qa-2，不跳回旧 qa-1');
      assert.equal(await page.locator('[data-testid="qa-round-t-qa3"]').count(), 0, '不因迟到推送二次顺切 qa-3');
      assert.equal(afterPush.subs.length, 1, '不重复提交');
      assert.equal(afterPush.meta['session-workbench-qa'].topics['qa-1'].awaiting, null, '迟到推送已落定 qa-1 已处理');
      assert.deepEqual(afterPush.open, [], '迟到推送不导致关闭回主会话');
      assert.equal(obs.mainAppeared, false);
      assert.equal(obs.sameHost, true);
      assert.equal(afterPush.calls.filter(c => c.action === 'get_topic').at(-1).topicId, 'qa-2');
      await stopObserver(page);
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} R161 竞态A 零 console/page error: ${pageErrors.join('\n')}`);
  });

  await check(`${tag}: R161 不变量5 竞态B metadata 推送先到、回执迟到 1500ms——推送到达即先顺切 qa-2，迟到回执不重复顺切 qa-3 也不误关`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      await seed(page, view, threeTopicScenario());
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-1"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-101"]').waitFor({ state: 'visible' });
      await installFocusObserver(page);
      await page.evaluate(() => window.fixture.delayNextQaV3Reply('submit_choice', 1500));
      await page.locator('[data-testid="qa-focus-primary"]').click();
      await page.locator('[data-testid="qa-round-t-qa2"]').waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('[data-testid="qa-focus-card-c-201"]').waitFor({ state: 'visible', timeout: 5000 });
      const beforeReceipt = await readState(page);
      const delayedBefore = await page.evaluate(() => window.fixture.qaV3DelayedDeliveries.length);
      assert.equal(delayedBefore, 0, 'RPC 回执仍在延迟中，尚未送达客户端');
      assert.equal(beforeReceipt.meta['session-workbench-qa'].topics['qa-1'].awaiting, null, '服务端已先写入并推送快照');
      assert.equal(await focus(page).isVisible(), true, '仅靠推送快照移除当前 qa-1 就已原地顺切到 qa-2');
      assert.equal(await page.locator('[data-testid="qa-round-t-qa2"]').isVisible(), true);
      assert.deepEqual(beforeReceipt.open, [], '先到推送不触发返回主会话');
      let obs = await observerSnapshot(page);
      assert.equal(obs.mainAppeared, false);
      assert.equal(obs.sameHost, true);
      // 等待迟到回执真正送达，再观察是否稳定在 qa-2。
      await page.waitForFunction(() => window.fixture.qaV3DelayedDeliveries.length === 1, null, { timeout: 5000 });
      await page.waitForTimeout(180);
      const afterReceipt = await readState(page);
      obs = await observerSnapshot(page);
      assert.equal(await focus(page).isVisible(), true, '迟到回执后仍留在专注页');
      assert.equal(await page.locator('[data-testid="qa-round-t-qa2"]').isVisible(), true, '仍停留 qa-2');
      assert.equal(await page.locator('[data-testid="qa-round-t-qa3"]').count(), 0, '迟到回执不重复顺切到 qa-3');
      assert.equal(afterReceipt.subs.length, 1, '仍只有一次真实提交');
      assert.deepEqual(afterReceipt.open, [], '迟到回执不误关回主会话');
      assert.equal(obs.mainAppeared, false);
      assert.equal(obs.sameHost, true);
      assert.equal(afterReceipt.calls.filter(c => c.action === 'get_topic').at(-1).topicId, 'qa-2');
      await stopObserver(page);
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} R161 竞态B 零 console/page error: ${pageErrors.join('\n')}`);
  });
}

// ==== R169 + R170 real Edge QA focus contracts (appended to the existing R161 gate script) ====
const r169Views = VIEWPORTS.filter(v => v.tag === 'mobile-light' || v.tag === 'desktop-light');
const r170Views = VIEWPORTS.filter(v => v.tag === 'mobile-light' || v.tag === 'desktop-light');
const swScreenshotDir = process.env.SW_V085_SCREENSHOT_DIR?.trim() || evidenceDir;
await mkdir(swScreenshotDir, { recursive: true });

for (const view of r169Views) {
  const { tag } = view;
  await check(`${tag}: R169 待确认时底栏仍常驻常规追问输入+发送；暂不处理/主提交/卡片错误全部内联到 ScrollView 首卡下方；待确认态可真实追问发送且不提交卡片`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      const spec = threeTopicScenario();
      // R169 r2：真实草稿交互——先主动把单选草稿从默认「直接全量」切换到「先灰度 5%」，随后追问必须保留它。
      spec.choices.cards['c-101'].items = [
        { id: 'draft-a', label: '先灰度 5%' },
        { id: 'draft-b', label: '直接全量', defaultChecked: true },
      ];
      await seed(page, view, spec);
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-1"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-101"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-toolbar"] [data-testid="qa-followup-input"]').waitFor({ state: 'visible' });
      const draftRadio = page.locator('[role="radio"][aria-label="先灰度 5%"]');
      await draftRadio.click();
      assert.equal(await draftRadio.getAttribute('aria-checked'), 'true', '发送追问前用户已真实勾选单选草稿 draft-a');
      assert.equal(await page.locator('[data-testid="choice-radio-dot-draft-a"]').count(), 1, '草稿选中态视觉圆点存在');
      const layout = await page.evaluate(() => {
        const rect = sel => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
        const toolbar = document.querySelector('[data-testid="qa-focus-toolbar"]');
        const scroll = document.querySelector('[data-testid="qa-focus-scroll"]');
        const choices = document.querySelector('[data-testid="qa-focus-choices-c-101"]');
        const primary = choices?.querySelector('[data-testid="qa-focus-primary"]');
        const defer = choices?.querySelector('[data-testid="qa-focus-defer"]');
        return {
          toolbarInput: toolbar?.querySelector('[data-testid="qa-followup-input"]') ? true : false,
          toolbarSend: toolbar?.querySelector('[data-testid="qa-followup-send"]') ? true : false,
          toolbarMarkRead: toolbar?.querySelector('[data-testid="qa-mark-read"]') ? true : false,
          toolbarPrimary: !!toolbar?.querySelector('[data-testid="qa-focus-primary"]'),
          toolbarDefer: !!toolbar?.querySelector('[data-testid="qa-focus-defer"]'),
          scrollHasPrimary: !!scroll?.querySelector('[data-testid="qa-focus-primary"]'),
          scrollHasDefer: !!scroll?.querySelector('[data-testid="qa-focus-defer"]'),
          choicesHasPrimary: !!primary, choicesHasDefer: !!defer,
          choicesRect: choices ? (() => { const r = choices.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; })() : null,
          cardRect: rect('[data-testid="qa-focus-card-c-101"]'),
          primaryRect: rect('[data-testid="qa-focus-primary"]'),
          deferRect: rect('[data-testid="qa-focus-defer"]'),
          inputRect: rect('[data-testid="qa-followup-input"]'),
          sendRect: rect('[data-testid="qa-followup-send"]'),
          toolbarRect: rect('[data-testid="qa-focus-toolbar"]'),
        };
      });
      assert.equal(layout.toolbarInput, true, '待确认时底栏仍渲染常规追问输入框');
      assert.equal(layout.toolbarSend, true, '待确认时底栏仍渲染发送按钮');
      assert.equal(layout.toolbarMarkRead, false, '待确认时底栏不显示已读按钮');
      assert.equal(layout.toolbarPrimary || layout.toolbarDefer, false, '底栏不再渲染暂不处理/主提交按钮');
      assert.equal(layout.scrollHasPrimary && layout.scrollHasDefer && layout.choicesHasPrimary && layout.choicesHasDefer, true, '两个处理按钮都内联在 ScrollView 的首卡容器紧下方');
      assert.ok(layout.cardRect && layout.primaryRect && layout.deferRect && layout.choicesRect, '卡片与按钮均有几何');
      assert.ok(layout.primaryRect.top >= layout.cardRect.bottom - 1 && layout.deferRect.top >= layout.cardRect.bottom - 1, `按钮行位于选项卡片下方 card.bottom=${layout.cardRect.bottom} primary.top=${layout.primaryRect.top} defer.top=${layout.deferRect.top}`);
      assert.ok(layout.primaryRect.top <= layout.cardRect.bottom + 28 && layout.deferRect.top <= layout.cardRect.bottom + 28, '按钮行紧贴卡片下方而非远离');
      assert.ok(layout.primaryRect.height >= 40 && layout.deferRect.height >= 40, `按钮保持可点高度: ${JSON.stringify({ primary: layout.primaryRect, defer: layout.deferRect })}`);
      if (view.compact) assert.ok(layout.primaryRect.height >= 44 && layout.deferRect.height >= 44, `手机触控按钮高度 ≥44px: primary=${layout.primaryRect.height} defer=${layout.deferRect.height}`);
      assert.ok(layout.inputRect.bottom <= layout.toolbarRect.bottom + 1 && layout.inputRect.top >= layout.toolbarRect.top - 1, '追问输入完整处于底栏');
      await page.locator('[data-testid="qa-focus-scroll"]').evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); });
      await page.waitForTimeout(160);
      if (tag === 'mobile-light') await page.screenshot({ path: join(swScreenshotDir, 'sw-v085-r169-qa-focus-inline-mobile-390.png') });
      if (tag === 'desktop-light') await page.screenshot({ path: join(swScreenshotDir, 'sw-v085-r169-qa-focus-inline-desktop-1280.png') });
      // Real pending-state follow_up send from the persistent toolbar input.
      const before = await page.evaluate(() => window.fixture.qaV3FollowSends.length);
      await page.locator('[data-testid="qa-followup-input"]').fill('R169 待确认时先补充一句追问');
      await page.locator('[data-testid="qa-followup-send"]').click();
      await page.waitForFunction(n => window.fixture.qaV3FollowSends.length > n, before, { timeout: 5000 });
      const sent = await page.evaluate(() => window.fixture.qaV3FollowSends.at(-1));
      assert.equal(sent.agentId, 'a1');
      assert.equal(sent.topicId, 'qa-1');
      assert.equal(sent.text, 'R169 待确认时先补充一句追问', '无批注草稿时追问正文原样发送，不夹带批注块');
      // R169 r2 / SWV085-R169-01：客户端必须显式 preservePending:true，真实服务端契约/忠实替身保留 awaiting/卡片。
      const followCall = await page.evaluate(() => window.fixture.qaV3Calls.map(c => c.input).filter(c => c.action === 'follow_up').at(-1));
      assert.equal(followCall.preservePending, true, '待确认态底栏 follow_up 显式携带 preservePending:true');
      const afterFollow = await readState(page);
      const pendingTopic = afterFollow.meta['session-workbench-qa'].topics['qa-1'];
      assert.ok(pendingTopic.awaiting && pendingTopic.awaiting.cardIds.includes('c-101'), '追问成功后 topic.awaiting 与 c-101 仍保留');
      assert.equal(pendingTopic.settledAt, null, '待确认话题未被误结清');
      const pendingCard = afterFollow.meta['session-workbench-choices'].cards['c-101'];
      assert.equal(pendingCard.resolved, null, '待确认卡片未被写成 answered_in_chat');
      assert.equal(pendingCard.submission, null, '卡片仍处于未提交 pending 状态');
      assert.equal(afterFollow.subs.length, 0, '追问本身不提交卡片');
      assert.equal(await page.locator('[data-testid="qa-focus-card-c-101"]').isVisible(), true, '追问返回后待确认卡片仍显示在专注页');
      assert.equal(await draftRadio.getAttribute('aria-checked'), 'true', '追问成功后原已选草稿 draft-a 仍保持勾选');
      // 随后真实点击「提交」：走 submit_choice 并携带原草稿 selectedIds=['draft-a'] 成功。
      await page.locator('[data-testid="qa-focus-primary"]').click();
      await page.waitForFunction(() => window.fixture.qaV3Submissions.length > 0, null, { timeout: 5000 });
      const afterSubmit = await readState(page);
      const submission = afterSubmit.subs.at(-1);
      assert.equal(submission.topicId, 'qa-1');
      assert.equal(submission.cardId, 'c-101');
      assert.equal(submission.actionId, 'confirm');
      assert.deepEqual(submission.selectedIds, ['draft-a'], '追问后提交仍携带原草稿 selectedIds');
      const submittedCard = afterSubmit.meta['session-workbench-choices'].cards['c-101'];
      assert.deepEqual(submittedCard.submission.selectedIds, ['draft-a'], '真实提交已落盘 submission.selectedIds=draft-a');
      assert.equal(afterSubmit.meta['session-workbench-qa'].topics['qa-1'].awaiting, null, '真正提交后 awaiting 才清空');
      await assertNoHorizontalOverflow(page, `${tag} R169`);
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} R169 零 console/page error: ${pageErrors.join('\n')}`);
  });
}

function r170Scenario() {
  const now = Date.now();
  const title = '解释灰度发布方案的关键指标';
  return {
    topics: [topicOf(2, { title, updatedAt: now - 100, unreadAssistant: true })],
    rounds: {
      'qa-2': [{
        turnId: 't-r170',
        blocks: [
          { kind: 'text', role: 'user', text: '请解释灰度发布方案，并说明哪些指标决定是否继续放量。' },
          { kind: 'text', role: 'assistant', text: '灰度发布先按 5% 流量观察 15 分钟，重点看错误率、P95 延迟与回滚成功率，三项都稳定后再逐步放量。' },
        ],
      }],
    },
  };
}

for (const view of r170Views) {
  const { tag } = view;
  await check(`${tag}: R170 问答专注页消息级批注+Web划词批注共用单一注册表/唯一EditorModal；批注 · N 可编辑；仅批注与正文+批注随 follow_up 发送后清空且主会话无残留`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      await seed(page, view, r170Scenario());
      await page.evaluate(() => { window.fixture.resetQaAnnotations(); window.fixture.qaV3MountUnderlyingPill = true; });
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-2"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-round-t-r170"]').waitFor({ state: 'visible' });
      const annotateButtons = page.locator('[data-testid="qa-focus-scroll"] [aria-label="批注这条消息"]');
      await annotateButtons.first().waitFor({ state: 'visible' });
      assert.ok(await annotateButtons.count() >= 2, '每条含正文的用户/AI消息下方都有轻量批注入口');
      // 1) Message-level lightweight 批注 button opens the one and only EditorModal (underlying pill EditorModal suppressed).
      await annotateButtons.last().click();
      const modal = page.locator('[data-testid="plugin-modal"]');
      await modal.waitFor({ state: 'visible' });
      assert.equal(await page.locator('[data-testid="plugin-modal"]').count(), 1, '底层批注胶囊同时挂载时全屏仍只有一份 EditorModal');
      await modal.locator('textarea[aria-label="批注问题"]').fill('请解释灰度观察指标与放量阈值');
      await modal.locator('[aria-label="保存批注"]').click();
      await page.locator('[data-testid="qa-focus-annotation-bar"]').waitFor({ state: 'visible' });
      await page.waitForFunction(() => window.fixture.qaAnnotationDrafts().length === 1);
      assert.equal(await page.locator('[data-testid="plugin-modal"]').count(), 0, '保存后模态关闭');
      const draft1 = await page.evaluate(() => window.fixture.qaAnnotationDrafts()[0]);
      assert.equal(draft1.question, '请解释灰度观察指标与放量阈值');
      assert.equal(draft1.agentId, 'a1');
      assert.equal(draft1.serverId, 's1');
      assert.ok(draft1.anchor.messageId.includes('t-r170'), `批注锚定到该条消息: ${draft1.anchor.messageId}`);
      assert.ok(draft1.anchor.quote.includes('灰度发布先按 5% 流量'), '消息级锚点引用整条 AI 正文');
      assert.equal((await page.locator('[data-testid="qa-v3-underlying-pill"]').innerText()).includes('批注 · 1'), true, '底层主会话批注胶囊读取同一 SessionRegistry 草稿为 批注 · 1');
      assert.ok((await page.locator('[data-testid="qa-focus-annotation-bar"]').innerText()).includes('批注 · 1'), '专注页底栏显示 批注 · 1 入口');
      // Re-click underlying annotate button -> existing draft chip under message visible; QA bar chip click edits existing draft.
      await page.locator('[data-testid="qa-focus-annotation-bar"] [data-testid^="qa-focus-annotation-chip-"]').first().click();
      await modal.waitFor({ state: 'visible' });
      assert.equal(await page.locator('[data-testid="plugin-modal"]').count(), 1);
      assert.equal(await modal.locator('textarea[aria-label="批注问题"]').inputValue(), '请解释灰度观察指标与放量阈值');
      await modal.locator('textarea[aria-label="批注问题"]').fill('请解释灰度观察指标、放量阈值与回滚条件');
      await modal.locator('[aria-label="保存批注"]').click();
      await page.waitForFunction(() => window.fixture.qaAnnotationDrafts()[0]?.question === '请解释灰度观察指标、放量阈值与回滚条件');
      assert.equal((await page.locator('[data-testid="qa-v3-underlying-pill"]').innerText()).includes('批注 · 1'), true, '编辑后草稿仍唯一且主会话一致');
      // 2) Real web selection inside the QA assistant message is owned by the same annotation runtime.
      await page.evaluate(() => {
        const el = Array.from(document.querySelectorAll('[data-testid="qa-focus-scroll"] [data-message-id]')).at(-1);
        if (!el) throw new Error('QA 消息缺少 data-message-id 归属标记');
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let textNode = null;
        while (walker.nextNode()) { if ((walker.currentNode.data ?? '').trim().length > 0) { textNode = walker.currentNode; break; } }
        if (!textNode) throw new Error('QA 消息缺少可选中的文本节点');
        const range = document.createRange();
        range.setStart(textNode, 0);
        range.setEnd(textNode, Math.min(18, textNode.data.length));
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 140, clientY: 280 }));
      });
      const menu = page.locator('.ca-popup.ca-menu');
      await menu.waitFor({ state: 'visible' });
      await menu.getByRole('menuitem', { name: '批注', exact: true }).click();
      const webEditor = page.locator('.ca-popup[role="dialog"]:not(.ca-menu)');
      await webEditor.waitFor({ state: 'visible' });
      await webEditor.locator('textarea[aria-label="批注问题"]').fill('划词追问：回滚成功率如何计算？');
      await webEditor.getByRole('button', { name: '保存批注', exact: true }).click();
      await page.waitForFunction(() => window.fixture.qaAnnotationDrafts().length === 2);
      const drafts2 = await page.evaluate(() => window.fixture.qaAnnotationDrafts());
      const selectedDraft = drafts2.find(d => d.question === '划词追问：回滚成功率如何计算？');
      assert.ok(selectedDraft, 'PC 专注页内划词触发「批注」写入同一批注系统');
      assert.ok(selectedDraft.anchor.quote.length > 0 && selectedDraft.anchor.quote.length < drafts2.find(d => d.question.includes('放量阈值')).anchor.quote.length, '划词锚点只引用选区而非整条消息');
      assert.ok((await page.locator('[data-testid="qa-focus-annotation-bar"]').innerText()).includes('批注 · 2'), '批注 · N 随新增草稿实时更新为 批注 · 2');
      if (tag === 'mobile-light') await page.screenshot({ path: join(swScreenshotDir, 'sw-v085-r170-qa-annotations-mobile-390.png') });
      // 3) Annotation-only send: empty composer still sends through follow_up with authoritative formatSubmission block and clears drafts.
      const snapshot2 = await page.evaluate(() => window.fixture.qaAnnotationSnapshot());
      assert.equal(await page.locator('[data-testid="qa-followup-input"]').inputValue(), '');
      const sendBefore = await page.evaluate(() => window.fixture.qaV3FollowSends.length);
      await page.locator('[data-testid="qa-followup-send"]').click();
      await page.waitForFunction(n => window.fixture.qaV3FollowSends.length > n, sendBefore, { timeout: 5000 });
      const sentOne = await page.evaluate(() => window.fixture.qaV3FollowSends.at(-1));
      assert.equal(sentOne.topicId, 'qa-2');
      assert.ok(sentOne.text.includes('<chat-annotations>') && sentOne.text.includes(`batch: ${snapshot2.batchId}`), `仅批注发送复用权威 formatSubmission 格式（同 batchId）: ${sentOne.text.slice(0, 210)}`);
      assert.ok(sentOne.text.includes('请解释灰度观察指标、放量阈值与回滚条件') && sentOne.text.includes('划词追问：回滚成功率如何计算？'), '两条批注内容随 follow_up 一并发送');
      await page.waitForFunction(() => window.fixture.qaAnnotationDrafts().length === 0);
      await page.waitForFunction(() => !document.querySelector('[data-testid="qa-focus-annotation-bar"]'));
      const pillTextAfterOne = await page.locator('[data-testid="qa-v3-underlying-pill"]').innerText().catch(() => '');
      assert.equal(pillTextAfterOne.includes('批注 ·'), false, '发送成功后主会话批注胶囊无残留（不会双发）');
      // 4) Body + annotations on a fresh active topic: one more draft via real message button, type regular text, send together.
      await seed(page, view, r170Scenario());
      await page.evaluate(() => { window.fixture.qaV3MountUnderlyingPill = true; });
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-2"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-round-t-r170"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-scroll"] [aria-label="批注这条消息"]').last().click();
      await modal.waitFor({ state: 'visible' });
      await modal.locator('textarea[aria-label="批注问题"]').fill('第二问：回滚步骤请分条列出');
      await modal.locator('[aria-label="保存批注"]').click();
      await page.locator('[data-testid="qa-focus-annotation-bar"]').waitFor({ state: 'visible' });
      await page.waitForFunction(() => window.fixture.qaAnnotationDrafts().length === 1);
      const snapshot1 = await page.evaluate(() => window.fixture.qaAnnotationSnapshot());
      const bodyText = '请把上面的说明整理成上线检查清单';
      await page.locator('[data-testid="qa-followup-input"]').fill(bodyText);
      const sendBeforeTwo = await page.evaluate(() => window.fixture.qaV3FollowSends.length);
      await page.locator('[data-testid="qa-followup-send"]').click();
      await page.waitForFunction(n => window.fixture.qaV3FollowSends.length > n, sendBeforeTwo, { timeout: 5000 });
      const sentTwo = await page.evaluate(() => window.fixture.qaV3FollowSends.at(-1));
      assert.ok(sentTwo.text.includes(bodyText), '正文与批注同包发送，正文未丢失');
      assert.ok(sentTwo.text.includes('第二问：回滚步骤请分条列出') && sentTwo.text.includes(`batch: ${snapshot1.batchId}`), '正文+批注同样复用统一格式与 batchId');
      await page.waitForFunction(() => window.fixture.qaAnnotationDrafts().length === 0);
      await page.waitForFunction(() => !document.querySelector('[data-testid="qa-focus-annotation-bar"]'));
      assert.equal(await page.locator('[data-testid="plugin-modal"]').count(), 0, '发送后无残留批注编辑器');
      assert.equal((await page.locator('[data-testid="qa-v3-underlying-pill"]').innerText().catch(() => '')).includes('批注 ·'), false, '正文+批注发送后主会话草稿清零');
      await assertNoHorizontalOverflow(page, `${tag} R170`);
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} R170 零 console/page error: ${pageErrors.join('\n')}`);
  });
}

await browser.close();
await new Promise(resolve => server.close(resolve));

console.log(`\n[choices-r161-qa-browser] ${failures.length === 0 ? 'PASS' : 'FAIL'} ${count} checks passed, ${failures.length} failure(s), evidence: ${evidenceDir}`);
if (failures.length > 0) {
  console.error(JSON.stringify(failures.map(f => ({ name: f.name, message: f.message.slice(0, 800) })), null, 2));
  process.exit(1);
}
