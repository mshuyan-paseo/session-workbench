// R174-DEPRECATED: legacy v0.8.5 multi-topic / QaInboxPanel popup suite. R174 deliberately removed the secondary popup and multi-topic focus switching, so these obsolete scenarios are retired. Replacement real-Edge coverage: tests/r174-curated-question-browser.mjs (plus updated tests/browser.mjs, choices-r80/r50 suites).
console.log('[r174] retired legacy suite: choices-r163-qa-keyboard-browser.mjs (superseded by single curated stream + one-step focus)');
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
 * R163 真实无头 Edge（CA_BROWSER_CHANNEL=msedge）390×844 移动端 Web 软键盘 E2E：
 *  - 真实生产 client/qa/qa-focus.tsx + client/choices/choice-card.tsx + 真实宿主替身 visualViewport 夹具；
 *  - 模拟软键盘弹起 300px（visualViewport.height = innerHeight - 300，resize 事件）：
 *    ① 外层 qa-focus-screen 得 paddingBottom=300px，底栏 qa-focus-toolbar 底部整体上移贴齐键盘上沿（bottom ≤ 844-300+4）；
 *    ② 点击/聚焦卡片备注 TextInput：即使聚焦前仅部分露出被底栏裁剪，rAF 后 scrollToEnd 让输入框完整处于 ScrollView 可视区、底栏上方与键盘上方，可真实键入；
 *       键盘收起后再弹起（输入框保持聚焦）0→300 同样自动滚到输入框可见；
 *    ③ 底栏「继续追问」TextInput 聚焦同样触发 scrollToEnd，输入框在随键盘上移的底栏内完整可见可输入；
 *    ④ 键盘收起 paddingBottom 计算样式恢复 0px，底栏回到底部；
 *    ⑤ qa-focus-scroll 已声明 keyboardShouldPersistTaps="handled" 与 keyboardDismissMode="interactive"；
 *    ⑥ 宿主已自动把根缩到 visualViewport.height=544 时不重复叠加 padding（保持 0px，工具条自然贴键盘上沿）。
 *  - 390×844 手机浅色/深色两主题；零 console/page error、零横向溢出。
 */
const bundle = await build({
  entryPoints: ['tests/qa-v3-fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline',
  plugins: [{
    name: 'r163-qa-keyboard-host',
    setup(builder) {
      builder.onResolve({ filter: /^(choices-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'r163-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'r163-test' }, async () => ({ contents: await readFile('tests/choices-host.jsx', 'utf8'), loader: 'jsx', resolveDir: process.cwd() }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:0;width:100%;max-width:100%;}body{font:16px system-ui;background:#f5f5f6;color:#252529;} *{box-sizing:border-box;} button{font:inherit;}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
const server = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.R163_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-r163-evidence');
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
    console.error(`FAIL: ${name}\n  ${process.env.R163_RAW_ERROR ? String(error?.message ?? error).slice(0, 7000) : message}`);
  }
}

const VIEWPORTS = [
  { tag: 'mobile-390-light', viewport: { width: 390, height: 844 }, mode: 'light', compact: true, isMobile: true, hasTouch: true },
  { tag: 'mobile-390-dark', viewport: { width: 390, height: 844 }, mode: 'dark', compact: true, isMobile: true, hasTouch: true },
];
const KEYBOARD_HEIGHT = 300;

function topicOf(n, opts = {}) {
  const now = Date.now();
  return {
    topicId: `qa-${n}`, seq: n, title: opts.title, createdAt: now - 20_000 + n, updatedAt: opts.updatedAt ?? now - 1000 + n,
    settledAt: opts.settledAt ?? null, revision: 1, unreadAssistant: opts.unreadAssistant ?? true,
    awaiting: opts.awaiting ?? null, turnCount: 1, turnIds: [`t-qa${n}`], lastAssistantTurnId: `t-qa${n}`, cardBindings: [],
  };
}
function longRounds(n, title, paragraphs = 18) {
  const body = Array.from({ length: paragraphs }, (_, i) =>
    `${title} 第 ${i + 1} 段：这是一段有意拉长的问答原文，用于让卡片与底部输入框处于长内容下方，验证软键盘弹起后聚焦滚动能完整露出正在输入的文字。`).join('\n\n');
  return {
    [`qa-${n}`]: [{
      turnId: `t-qa${n}`,
      blocks: [
        { kind: 'text', role: 'user', text: `请帮我确认：${title}` },
        { kind: 'text', role: 'assistant', text: `### ${title}\n\n${body}\n\n${title} 原文结束标记。` },
      ],
    }],
  };
}
function keyboardScenario() {
  const now = Date.now();
  const expiresAt = now + 600_000;
  const t1 = '第一条：填写上线备注';
  const t2 = '第二条：继续追问详情';
  const noteCard = {
    cardId: 'c-401', inputKey: 'r163-input-c-401', title: '请确认本次发布窗口与回滚策略', hint: '请在下方勾选并补充必要备注。',
    mode: 'multi', allowNote: true, groups: [],
    items: [
      { id: 'opt-a', label: '今晚 22:00 小流量灰度', defaultChecked: false, description: '先观察错误率与延迟十五分钟。' },
      { id: 'opt-b', label: '明天 10:00 全量发布', defaultChecked: true, description: '值班同学全程在场。' },
      { id: 'opt-c', label: '保留上一版本镜像可回滚', defaultChecked: false, description: '回滚窗口内随时可切回。' },
      { id: 'opt-d', label: '通知值班群与发布负责人', defaultChecked: false, description: '发布与回滚均同步通知。' },
    ],
    actions: [{ id: 'confirm', label: '确认并提交', kind: 'primary', submitsSelections: true }],
    createdAt: now - 3000, expiresAt: now + 600_000, submission: null, resolved: null,
  };
  // 同话题第 2 张待确认卡：验证多卡场景聚焦第 1 张卡备注输入框时滚到当前卡片可见位置，而不是盲目 scrollToEnd 把第 1 张顶出上方。
  const secondCard = {
    ...noteCard,
    cardId: 'c-402', inputKey: 'r163-input-c-402', title: '请确认回滚补充说明（第 2 张待确认卡）',
    items: noteCard.items.map(item => ({ ...item, id: `b-${item.id}`, label: `${item.label}（回滚副本）` })),
    actions: noteCard.actions.map(action => ({ ...action })),
  };
  return {
    topics: [
      topicOf(1, { title: t1, updatedAt: now - 100, awaiting: { cardIds: ['c-401', 'c-402'], expiresAt } }),
      topicOf(2, { title: t2, updatedAt: now - 200, unreadAssistant: true, awaiting: null }),
    ],
    choices: { version: 1, agentId: 'a1', nextSeq: 10, archivedAt: null, updatedAt: now, cards: { 'c-401': noteCard, 'c-402': secondCard } },
    rounds: { ...longRounds(1, t1), ...longRounds(2, t2) },
  };
}

async function openClient(view, pageErrors) {
  const context = await browser.newContext({
    viewport: view.viewport, isMobile: true, hasTouch: true,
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
    fixture.setLayout({ compact: view.compact, platform: 'ios' });
    fixture.setSimulatedKeyboardHeight(0);
    fixture.seedQaV3('a1', spec);
  }, { view: { mode: view.mode, compact: view.compact }, spec });
}
async function setKeyboard(page, height) {
  await page.evaluate(h => window.fixture.setSimulatedKeyboardHeight(h), height);
}
async function rects(page) {
  return page.evaluate(() => {
    const box = selector => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
    };
    const root = document.querySelector('[data-testid="qa-focus-screen"]');
    const scroll = document.querySelector('[data-testid="qa-focus-scroll"]');
    return {
      innerHeight: window.innerHeight,
      vvHeight: window.visualViewport?.height ?? null,
      root: box('[data-testid="qa-focus-screen"]'),
      rootPaddingBottom: root ? getComputedStyle(root).paddingBottom : null,
      scroll: box('[data-testid="qa-focus-scroll"]'),
      toolbar: box('[data-testid="qa-focus-toolbar"]'),
      note: box('[data-testid="qa-focus-card-c-401"] textarea[aria-label="补充说明"]'),
      card1: box('[data-testid="qa-focus-choices-c-401"]'),
      card2: box('[data-testid="qa-focus-choices-c-402"]'),
      followup: box('[data-testid="qa-followup-input"]'),
      scrollTop: scroll ? scroll.scrollTop : null,
      scrollHeight: scroll ? scroll.scrollHeight : null,
      clientHeight: scroll ? scroll.clientHeight : null,
      activeLabel: document.activeElement?.getAttribute?.('aria-label') ?? null,
      scrollPersist: scroll?.getAttribute('data-keyboard-should-persist-taps') ?? null,
      scrollDismiss: scroll?.getAttribute('data-keyboard-dismiss-mode') ?? null,
    };
  });
}
async function waitPadding(page, expected) {
  await page.waitForFunction(value => {
    const root = document.querySelector('[data-testid="qa-focus-screen"]');
    return !!root && getComputedStyle(root).paddingBottom === value;
  }, `${expected}px`, { timeout: 4000 }).catch(async () => {
    const cur = await rects(page);
    throw new Error(`等待 paddingBottom=${expected}px 超时，当前=${cur.rootPaddingBottom} rects=${JSON.stringify(cur)}`);
  });
}
async function assertNoHorizontalOverflow(page, label) {
  const m = await page.evaluate(() => ({ innerWidth, docW: document.documentElement.scrollWidth, bodyW: document.body.scrollWidth }));
  assert.ok(m.docW <= m.innerWidth + 1, `${label}: documentElement 不得横向溢出 ${JSON.stringify(m)}`);
  assert.ok(m.bodyW <= m.innerWidth + 1, `${label}: body 不得横向溢出 ${JSON.stringify(m)}`);
}

for (const view of VIEWPORTS) {
  const { tag } = view;
  await check(`${tag}: R163 软键盘 300px 整体上移——卡片备注 TextInput 与底栏继续追问 TextInput 聚焦后完整可见可输入；收起 paddingBottom 归零；keyboardShouldPersistTaps='handled'；已收缩根不重复叠加`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      await seed(page, view, keyboardScenario());
      await pill(page).waitFor({ state: 'visible' });
      assert.equal((await pill(page).innerText()).trim(), '问答 · 2', '待确认 qa-1 + 未读 qa-2');
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-1"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-round-t-qa1"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-401"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-402"]').waitFor({ state: 'visible' });
      assert.equal(await page.locator('[data-testid="qa-focus-card-c-402"] textarea[aria-label="补充说明"]').isDisabled(), true, '同话题第 2 张卡展示但不可交互（仅首卡可作答）');
      await page.locator('[data-testid="qa-focus-card-c-401"] textarea[aria-label="补充说明"]').waitFor({ state: 'attached' });

      // ⑤ ScrollView 键盘 prop 已声明
      let r = await rects(page);
      assert.equal(r.innerHeight, 844, '390×844 视口高度');
      assert.equal(r.scrollPersist, 'handled', 'qa-focus-scroll 必须声明 keyboardShouldPersistTaps="handled"');
      assert.equal(r.scrollDismiss, 'interactive', 'qa-focus-scroll 必须声明 keyboardDismissMode="interactive"');
      assert.equal(r.rootPaddingBottom, '0px', '未弹键盘 paddingBottom 为 0');
      const toolbarBaseBottom = r.toolbar.bottom;
      assert.ok(toolbarBaseBottom >= 840, `弹键盘前底栏在视口底部 bottom=${toolbarBaseBottom}`);
      await page.screenshot({ path: join(evidenceDir, `r163-${tag}-before-keyboard.png`) });

      // 模拟软键盘弹起 300px：外层 paddingBottom=300px，底栏贴键盘上沿
      await setKeyboard(page, KEYBOARD_HEIGHT);
      await waitPadding(page, 300);
      r = await rects(page);
      assert.equal(r.vvHeight, 544, '模拟后 visualViewport.height=844-300=544');
      assert.equal(r.rootPaddingBottom, '300px', '外层 qa-focus-screen paddingBottom=300px');
      const keyboardTop = r.innerHeight - KEYBOARD_HEIGHT;
      assert.ok(r.toolbar.bottom <= keyboardTop + 4, `① 底栏底部整体上移贴齐键盘上沿: toolbar.bottom=${r.toolbar.bottom} ≤ ${keyboardTop + 4}`);
      assert.ok(r.toolbar.bottom >= keyboardTop - 2, `底栏紧贴键盘上沿而非过度上移: toolbar.bottom=${r.toolbar.bottom} ≈ ${keyboardTop}`);
      assert.ok(r.toolbar.bottom < toolbarBaseBottom - 250, `底栏相对弹键盘前上移约 300px: before=${toolbarBaseBottom} after=${r.toolbar.bottom}`);
      assert.ok(r.scroll.bottom <= r.toolbar.top + 1, 'ScrollView 底部止于底栏上沿，不被底栏覆盖');

      // 将外层滚动到备注输入框仅顶部露出、底部被底栏/键盘裁剪（模拟用户真实滑到卡片备注处准备点按）
      const clip = await page.evaluate(() => {
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        const input = document.querySelector('[data-testid="qa-focus-card-c-401"] textarea[aria-label="补充说明"]');
        const sr = sc.getBoundingClientRect();
        const ir = input.getBoundingClientRect();
        const visible = 46;
        const delta = (ir.top - (sr.bottom - visible));
        sc.scrollTop += delta;
        sc.dispatchEvent(new Event('scroll'));
        const after = input.getBoundingClientRect();
        return { scrollTop: sc.scrollTop, top: after.top, bottom: after.bottom, scrollBottom: sr.bottom, height: after.height, left: after.left, width: after.width };
      });
      assert.ok(clip.top >= clip.scrollBottom - 48 && clip.top < clip.scrollBottom - 20, `点按前仅部分露出输入框顶部: ${JSON.stringify(clip)}`);
      assert.ok(clip.bottom > clip.scrollBottom + 4, `点按前输入框底部仍被裁剪在可视区外: ${JSON.stringify(clip)}`);
      // 真实指针点击可见部分（不用 locator.click 的自动滚动，避免掩盖应用自身聚焦滚动）
      await page.mouse.click(clip.left + Math.min(40, clip.width / 2), clip.top + 12);
      await page.waitForFunction(() => {
        const input = document.querySelector('[data-testid="qa-focus-card-c-401"] textarea[aria-label="补充说明"]');
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        const tb = document.querySelector('[data-testid="qa-focus-toolbar"]');
        if (!input || !sc || !tb || document.activeElement !== input) return false;
        const ir = input.getBoundingClientRect(); const sr = sc.getBoundingClientRect(); const tr = tb.getBoundingClientRect();
        return ir.top >= sr.top - 1 && ir.bottom <= sr.bottom + 1 && ir.bottom <= tr.top + 1;
      }, null, { timeout: 4000 }).catch(async () => {
        throw new Error(`① 卡片备注输入框聚焦后未自动滚到完整可见: ${JSON.stringify(await rects(page))}`);
      });
      r = await rects(page);
      assert.equal(r.activeLabel, '补充说明', '卡片备注 TextInput 已获焦');
      assert.ok(r.note.top >= r.scroll.top - 1, `② 卡片输入框顶部在 ScrollView 可视区内: note.top=${r.note.top} ≥ scroll.top=${r.scroll.top}`);
      assert.ok(r.note.bottom <= r.scroll.bottom + 1, `② 卡片输入框底部未被底栏遮挡: note.bottom=${r.note.bottom} ≤ scroll.bottom=${r.scroll.bottom}`);
      assert.ok(r.note.bottom <= r.toolbar.top + 1, `② 卡片输入框完整位于底栏上方: note.bottom=${r.note.bottom} ≤ toolbar.top=${r.toolbar.top}`);
      assert.ok(r.note.bottom <= keyboardTop + 1, `② 卡片输入框完整位于键盘上方: note.bottom=${r.note.bottom} ≤ keyboardTop=${keyboardTop}`);
      assert.ok(r.scrollTop > 0, `聚焦触发 rAF 延迟一帧滚动露出输入框: before=${clip.scrollTop} after=${r.scrollTop}`);
      assert.ok(r.scrollTop < r.scrollHeight - r.clientHeight - 20, `多卡场景按聚焦卡片位置滚动而非盲目 scrollToEnd: scrollTop=${r.scrollTop} max=${r.scrollHeight - r.clientHeight}`);
      assert.equal(r.toolbar.bottom <= keyboardTop + 4, true, '底栏在聚焦后仍贴齐键盘上沿');
      await page.keyboard.type('R163 note typed');
      assert.equal(await page.locator('[data-testid="qa-focus-card-c-401"] textarea[aria-label="补充说明"]').inputValue(), 'R163 note typed', '卡片备注输入框聚焦可见后可真实键入');
      await page.screenshot({ path: join(evidenceDir, `r163-${tag}-card-note-visible.png`) });

      // ③ 键盘收起：paddingBottom 计算样式立即恢复 0px，底栏回到底部
      await setKeyboard(page, 0);
      await waitPadding(page, 0);
      r = await rects(page);
      assert.equal(r.rootPaddingBottom, '0px', '③ 键盘收起后 paddingBottom 恢复 0px');
      assert.ok(r.toolbar.bottom >= 840, `③ 键盘收起底栏回到底部: toolbar.bottom=${r.toolbar.bottom}`);
      assert.equal(r.activeLabel, '补充说明', '模拟收起不改变输入框焦点');
      // 保持焦点不变，重置滚动到顶部后再模拟 0→300 键盘弹起：hook 键盘高度 0→>0 且当前有输入框获焦 → 自动延迟一帧再次 scrollToEnd。
      await page.evaluate(() => {
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        sc.scrollTop = 0; sc.dispatchEvent(new Event('scroll'));
      });
      const atTop = await rects(page);
      assert.ok(atTop.note.top > atTop.scroll.bottom + 20, `复位后备注输入框在可视区下方: note.top=${atTop.note.top} scroll.bottom=${atTop.scroll.bottom}`);
      await setKeyboard(page, KEYBOARD_HEIGHT);
      await waitPadding(page, 300);
      await page.waitForFunction(() => {
        const input = document.querySelector('[data-testid="qa-focus-card-c-401"] textarea[aria-label="补充说明"]');
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        const ir = input.getBoundingClientRect(); const sr = sc.getBoundingClientRect();
        return ir.top >= sr.top - 1 && ir.bottom <= sr.bottom + 1;
      }, null, { timeout: 4000 }).catch(async () => {
        throw new Error(`键盘由 0→300 且输入框已聚焦时未自动滚到输入框可见: ${JSON.stringify(await rects(page))}`);
      });
      r = await rects(page);
      assert.ok(r.scrollTop > 0, '键盘 0→>0 且输入框获焦触发 scrollToEnd');
      assert.ok(r.note.bottom <= r.toolbar.top + 1 && r.note.bottom <= keyboardTop + 1, '再次弹键盘后输入框完整露出在底栏与键盘之上');
      assert.equal(await page.locator('[data-testid="qa-focus-card-c-401"] textarea[aria-label="补充说明"]').inputValue(), 'R163 note typed', '收起再弹起草稿文字保持');
      await setKeyboard(page, 0);
      await waitPadding(page, 0);
      await page.evaluate(() => { document.activeElement?.blur?.(); });

      // 关闭 qa-1 专注页回主会话，重开蓝色未读 qa-2（无待选 → 底栏「继续追问」输入框）
      await page.locator('[data-testid="plugin-surface-close"]').click();
      await main(page).waitFor({ state: 'visible' });
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-2"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-round-t-qa2"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-followup-input"]').waitFor({ state: 'visible' });
      await setKeyboard(page, KEYBOARD_HEIGHT);
      await waitPadding(page, 300);
      r = await rects(page);
      assert.equal(r.activeLabel, null, '底栏输入框聚焦前无输入框获焦');
      assert.equal(r.scrollTop, 0, '聚焦前外层仍在顶部');
      assert.ok(r.scrollHeight > r.clientHeight, '长原文可滚动');
      assert.ok(r.toolbar.bottom <= keyboardTop + 4, `① 底栏继续追问工具条整体上移至键盘上沿: toolbar.bottom=${r.toolbar.bottom} ≤ ${keyboardTop + 4}`);
      assert.ok(r.followup.bottom <= keyboardTop + 1, `底栏输入框位于键盘上方: followup.bottom=${r.followup.bottom} ≤ ${keyboardTop}`);
      assert.ok(r.followup.top >= r.toolbar.top - 1 && r.followup.bottom <= r.toolbar.bottom + 1, `底栏输入框完整位于已上移的底栏内: ${JSON.stringify({ followup: r.followup, toolbar: r.toolbar })}`);
      // 真实鼠标点击底栏「继续追问」输入框（键盘已弹起）→ onFocus 触发延迟一帧 scrollToEnd，同时底栏已紧贴键盘上沿。
      await page.mouse.click(r.followup.left + r.followup.width / 2, r.followup.top + r.followup.height / 2);
      await page.waitForFunction(() => {
        const input = document.querySelector('textarea[aria-label="继续追问"]');
        const sc = document.querySelector('[data-testid="qa-focus-scroll"]');
        return !!input && document.activeElement === input && sc.scrollTop > 0;
      }, null, { timeout: 4000 }).catch(async () => {
        throw new Error(`底栏继续追问输入框聚焦后未触发 scrollToEnd 或未获焦: ${JSON.stringify(await rects(page))}`);
      });
      r = await rects(page);
      assert.equal(r.activeLabel, '继续追问', '底栏继续追问 TextInput 已获焦');
      assert.ok(r.scrollTop > 0, `底栏输入框聚焦触发 rAF scrollToEnd: scrollTop=${r.scrollTop}`);
      assert.ok(r.followup.bottom <= keyboardTop + 1, `② 底栏聚焦输入框底部不被键盘遮挡: followup.bottom=${r.followup.bottom} ≤ ${keyboardTop}`);
      assert.ok(r.followup.top >= r.toolbar.top - 1 && r.followup.bottom <= r.toolbar.bottom + 1, '② 底栏聚焦输入框完整处于随键盘上移的底栏工具条内');
      assert.ok(r.followup.top >= 0 && r.followup.bottom <= r.innerHeight, '② 底栏输入框完整处于可视视口内');
      assert.ok(r.toolbar.bottom <= keyboardTop + 4, '底栏继续追问时工具条仍紧贴键盘上沿');
      await page.keyboard.type('R163 follow typed');
      assert.equal(await page.locator('textarea[aria-label="继续追问"]').inputValue(), 'R163 follow typed', '底栏输入框在键盘上方可真实键入');
      await page.screenshot({ path: join(evidenceDir, `r163-${tag}-followup-visible.png`) });

      // ④ 键盘收起：paddingBottom 归零，底栏回到底部
      await setKeyboard(page, 0);
      await waitPadding(page, 0);
      r = await rects(page);
      assert.equal(r.rootPaddingBottom, '0px', '④ 键盘收起 paddingBottom 归零');
      assert.ok(r.toolbar.bottom >= 840, `④ 键盘收起底栏回到底部: toolbar.bottom=${r.toolbar.bottom}`);
      assert.equal(await page.locator('textarea[aria-label="继续追问"]').inputValue(), 'R163 follow typed', '收起键盘后底栏输入内容保留');
      await page.evaluate(() => { document.activeElement?.blur?.(); });

      // ⑥ 移动端 Web 宿主/浏览器已把根高度收缩到 visualViewport.height=544：不重复叠加 padding，工具条底部仍自然贴键盘上沿。
      await page.evaluate(() => { document.querySelector('[data-testid="qa-v3-screen-host"]').style.height = '544px'; });
      await page.waitForFunction(() => {
        const root = document.querySelector('[data-testid="qa-focus-screen"]');
        return !!root && Math.abs(root.getBoundingClientRect().height - 544) <= 1;
      }, null, { timeout: 4000 }).catch(async () => { throw new Error(`宿主根收缩到 544px 后 onLayout 未更新: ${JSON.stringify(await rects(page))}`); });
      await setKeyboard(page, KEYBOARD_HEIGHT);
      await page.waitForFunction(() => {
        const root = document.querySelector('[data-testid="qa-focus-screen"]');
        const vv = window.visualViewport;
        return !!root && vv.height === 544 && getComputedStyle(root).paddingBottom === '0px';
      }, null, { timeout: 4000 }).catch(async () => { throw new Error(`根已等于 vv.height=544 时仍错误叠加 paddingBottom: ${JSON.stringify(await rects(page))}`); });
      r = await rects(page);
      assert.equal(r.rootPaddingBottom, '0px', `⑥ 根高度已与 vv.height 一致时不重复叠加 paddingBottom: ${r.rootPaddingBottom}`);
      assert.ok(r.root.height <= 545, `根高度保持 544（未被 padding 再次顶起）: ${r.root.height}`);
      assert.ok(r.toolbar.bottom <= keyboardTop + 4, `⑥ 宿主已自动收缩时底栏自然贴键盘上沿: toolbar.bottom=${r.toolbar.bottom} ≤ ${keyboardTop + 4}`);
      await setKeyboard(page, 0);
      await waitPadding(page, 0);
      await assertNoHorizontalOverflow(page, `${tag} R163 keyboard`);
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} R163 零 console/page error: ${pageErrors.join('\n')}`);
  });
}

await browser.close();
await new Promise(resolve => server.close(resolve));

console.log(`\n[choices-r163-qa-keyboard-browser] ${failures.length === 0 ? 'PASS' : 'FAIL'} ${count} checks passed, ${failures.length} failure(s), evidence: ${evidenceDir}`);
if (failures.length > 0) {
  console.error(JSON.stringify(failures.map(f => ({ name: f.name, message: f.message.slice(0, 900) })), null, 2));
  process.exit(1);
}
