import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { sanitizeError } from '../shared/sanitize.ts';
import { scanReadability, hexToRgb, lightTheme, darkTheme } from './host-theme.mjs';
import { makeDailyReportInput, makePlainChoicesInput } from './choices-sample.mjs';

// R183 iOS/Android 紧凑（layout.compact=true, platform=ios）移动端布局/可读性断言（真实 Edge 排版测量）：
// 主聊天区时间线 ChoiceCard 收轻为极简苹果风紧凑摘要 + 一键直达问答面板；终态为单行浅灰回执条。
// 旧式选项行/内部限高滚动/补充说明输入框/泥灰方框提交按钮不再出现在主聊天区；完整表单保留在问答专注页。
const bundle = await build({
  entryPoints: ['tests/qa-v3-fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline',
  plugins: [{
    name: 'choices-host',
    setup(builder) {
      builder.onResolve({ filter: /^(choices-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'choices-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'choices-test' }, async () => ({ contents: await readFile('tests/choices-host.jsx', 'utf8'), loader: 'jsx', resolveDir: process.cwd() }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:0;width:100%;max-width:100%;}body{font:16px system-ui,-apple-system,"Segoe UI",sans-serif;background:#f5f5f6;color:#252529;} *{box-sizing:border-box;} button{font:inherit;}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
const server = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.CHOICES_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-choices-native-evidence');
await mkdir(evidenceDir, { recursive: true });
const r1Dir = process.env.R1_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-choices-native-r1-evidence');
await mkdir(r1Dir, { recursive: true });
const browser = await launchHeadlessChromium();
let count = 0;
const failures = [];
const errors = [];
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS ${++count}: ${name}`);
  } catch (error) {
    const raw = String(error instanceof Error ? error.stack ?? error.message : error);
    failures.push({ name, raw });
    console.error(`FAIL: ${name}\n  ${process.env.R183_RAW_ERROR ? raw.slice(0, 8000) : sanitizeError(raw)}`);
  }
}
const QA_SCREEN = 'session-workbench-qa-focus';
const rgb = hex => { const [r, g, b] = hexToRgb(hex); return `rgb(${r}, ${g}, ${b})`; };
const card = page => page.locator('[data-testid^="choice-card-"]').first();
const cards = page => page.locator('[data-testid^="choice-card-"]');
const buttonIn = (scope, label) => scope.getByRole('button', { name: label, exact: true });

function multiInput(over = {}) {
  return { ...makeDailyReportInput(), allowNote: true, notePlaceholder: '补充你的发布理由', ...over };
}
function singleInput(title = '请拍板发布方案') {
  return {
    title,
    hint: '请从下面方案中拍板一个',
    mode: 'single',
    items: [
      { id: 'plan-a', label: '方案 A：今晚灰度发布' },
      { id: 'plan-b', label: '方案 B：明早全量发布' },
      { id: 'plan-c', label: '方案 C：延后到下周一' },
    ],
    actions: [{ id: 'confirm_plan', label: '确认方案', kind: 'primary', submitsSelections: true }],
  };
}
function textInput(title = '今天优先推进什么？') {
  return {
    title,
    hint: '可直接输入回答或点快捷推荐',
    mode: 'text',
    allowNote: true,
    items: [{ id: 'q1', label: '先发日报，再修缺陷' }, { id: 'q2', label: '先修缺陷，日报明早补' }],
    actions: [{ id: 'submit', label: '提交回答', kind: 'primary', submitsSelections: true }],
  };
}

async function seed(page, defs, { archived = false } = {}) {
  await page.evaluate(() => window.fixture.clearTimeline?.());
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="choice-card-"]').length === 0).catch(() => {});
  await page.evaluate(({ defs, archived }) => {
    const f = window.fixture;
    f.setArchived('a1', false);
    f.clearCards?.();
    f.seedCards('a1', defs);
    if (archived) f.setArchived('a1', true);
    f.mountTimeline(defs.map(d => f.toolCallItem(d.form ?? 'antigravity', d.input)));
  }, { defs, archived });
  await page.waitForFunction(expected => document.querySelectorAll('[data-testid^="choice-card-"]').length === expected, defs.length);
}
async function seedFocus(page, input, mode = 'light') {
  await page.evaluate(({ mode }) => {
    const f = window.fixture;
    f.resetUiHost?.();
    f.resetQaV3?.();
    f.resetQaAnnotations?.();
    f.resetUiHost?.();
    f.setTheme(mode);
    f.setArchived('a1', false);
    f.clearCards?.();
    f.clearTimeline?.();
  }, { mode });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="choice-card-"]').length === 0).catch(() => {});
  await page.evaluate(({ input }) => {
    const f = window.fixture;
    const now = Date.now();
    f.seedCards('a1', [{ input, opts: { cardId: 'c-1', allowNote: true } }]);
    f.seedQaV3('a1', {
      readUpToSeq: 0,
      topics: [{
        topicId: 'qa-1', seq: 1, entrySeq: 1, title: input.title,
        createdAt: now - 20_000, updatedAt: now - 1000,
        settledAt: null, revision: 1, unreadAssistant: true,
        awaiting: { cardIds: ['c-1'], expiresAt: now + 600_000 },
        turnCount: 1, turnIds: ['t-qa1'], lastAssistantTurnId: 't-qa1', cardBindings: [],
      }],
      rounds: { 'qa-1': [{ turnId: 't-qa1', blocks: [
        { kind: 'text', role: 'user', text: `请帮我确认：${input.title}` },
        { kind: 'text', role: 'assistant', text: '### 完整上下文\n\n主聊天区只留摘要，完整表单与原文在问答专注页。' },
      ] }] },
    });
    f.mountTimeline([f.toolCallItem('antigravity', input)]);
  }, { input });
  await card(page).waitFor({ state: 'visible' });
}
async function metrics(page) {
  return card(page).evaluate(el => {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const pick = sel => {
      const n = el.querySelector(sel);
      if (!n) return null;
      const s = getComputedStyle(n);
      const b = n.getBoundingClientRect();
      return { color: s.color, fontWeight: s.fontWeight, opacity: s.opacity, backgroundColor: s.backgroundColor, borderRadius: s.borderTopLeftRadius, height: b.height, width: b.width, lineHeight: parseFloat(s.lineHeight), overflow: s.overflow, whiteSpace: s.whiteSpace, textOverflow: s.textOverflow, text: n.textContent ?? '' };
    };
    return {
      text: el.innerText, rect: { width: r.width, height: r.height, top: r.top, bottom: r.bottom },
      bg: cs.backgroundColor, border: cs.borderTopWidth, radius: cs.borderTopLeftRadius,
      padding: [cs.paddingTop, cs.paddingBottom, cs.paddingLeft, cs.paddingRight], overflowY: cs.overflowY,
      scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
      title: pick('[data-testid^="choice-timeline-title-"]'), subtitle: pick('[data-testid^="choice-timeline-subtitle-"]'),
      button: pick('[data-testid^="choice-timeline-action-"]'), buttonText: (() => { const n = el.querySelector('[data-testid^="choice-timeline-action-"] span'); if (!n) return null; const s = getComputedStyle(n); return { color: s.color, fontWeight: s.fontWeight, text: n.textContent ?? '' }; })(),
      receipt: pick('[data-testid^="choice-timeline-receipt-"]'),
      buttons: el.querySelectorAll('[role="button"],button').length,
      scrolls: el.querySelectorAll('[data-testid^="choice-scroll-"], [data-testid^="choice-more-slot-"]').length,
      inputs: el.querySelectorAll('input,textarea,[contenteditable="true"]').length,
      choices: el.querySelectorAll('[role="checkbox"],[role="radio"],[data-testid^="choice-box-"]').length,
      receipts: el.querySelectorAll('[data-testid^="choice-timeline-receipt-"]').length,
    };
  });
}
async function expectPending(page, { title, subtitle, action = '去问答处理 →', mode = 'light', danger = false }) {
  const m = await metrics(page);
  const tokens = mode === 'dark' ? darkTheme : lightTheme;
  assert.ok(m.text.includes(title) && m.text.includes(subtitle), `紧凑摘要应含标题与副信息: ${m.text}`);
  assert.ok(!m.text.includes('完成订单导出接口性能优化') && !m.text.includes('批量查询响应时间'), '不得出现旧选项/说明清单');
  assert.equal(m.bg, rgb(tokens.colors.surface1));
  assert.equal(m.border, '1px');
  assert.equal(m.radius, '14px');
  assert.deepEqual(m.padding, ['11px', '11px', '13px', '13px']);
  assert.equal(m.overflowY, 'visible');
  assert.ok(m.scrollHeight <= m.clientHeight + 1, '不得内部滚动或裁切');
  assert.ok(m.rect.height >= 56 && m.rect.height <= 84, `紧凑摘要高度应在舒适紧凑范围: ${m.rect.height}`);
  assert.ok(m.rect.width <= 390, `不得超出 390 视口: ${m.rect.width}`);
  assert.equal(m.buttons, 1);
  assert.equal(m.scrolls, 0);
  assert.equal(m.inputs, 0);
  assert.equal(m.choices, 0);
  assert.equal(m.receipts, 0);
  assert.equal(m.title.fontWeight, '600');
  assert.equal(m.subtitle.fontWeight, danger ? '600' : '400');
  assert.equal(m.subtitle.color, danger ? rgb(tokens.colors.statusDanger) : rgb(tokens.colors.foregroundMuted));
  assert.equal(m.button.backgroundColor, rgb(tokens.colors.accent));
  assert.equal(m.button.borderRadius, '999px');
  assert.equal(m.button.opacity, '1');
  assert.ok(Math.abs(m.button.height - 36) <= 0.6, `手机药丸触控高度应 36px: ${m.button.height}`);
  assert.ok(m.button.width >= 44, `药丸应留有舒适水平内边距: ${m.button.width}`);
  assert.equal(m.buttonText.color, rgb(tokens.colors.accentForeground));
  assert.equal(m.buttonText.text, action);
  return m;
}
async function expectReceipt(page, expected, mode = 'light') {
  const m = await metrics(page);
  const tokens = mode === 'dark' ? darkTheme : lightTheme;
  assert.equal(m.text.trim(), expected);
  assert.equal(m.bg, rgb(tokens.colors.surface1));
  assert.equal(m.border, '1px');
  assert.equal(m.radius, '14px');
  assert.ok(m.rect.height >= 39.5 && m.rect.height <= 44.5, `手机终态回执应约 40px: ${m.rect.height}`);
  assert.equal(m.buttons, 0);
  assert.equal(m.scrolls, 0);
  assert.equal(m.inputs, 0);
  assert.equal(m.choices, 0);
  assert.equal(m.receipts, 1);
  assert.equal(m.receipt.color, rgb(tokens.colors.foregroundMuted));
  assert.ok(m.receipt.height <= m.receipt.lineHeight + 1.5, `回执必须单行: ${m.receipt.height}/${m.receipt.lineHeight}`);
  assert.ok(m.receipt.whiteSpace.includes('nowrap') || m.receipt.overflow === 'hidden' || m.receipt.textOverflow === 'ellipsis');
  return m;
}

try {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.stack ?? e.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`); });
  page.setDefaultTimeout(8000);
  await page.goto(url);
  await page.evaluate(() => { window.fixture.setLayout({ compact: true, platform: 'ios' }); window.fixture.setTheme('light'); });

  await check('原生: 待处理摘要紧凑高度≤84、药丸命中区高度 36pt/圆角999/accent 底且 opacity 1，零选项/零内部滚动/零输入框', async () => {
    await seed(page, [{ input: multiInput({ title: '手机原生紧凑确认卡' }) }]);
    await expectPending(page, { title: '手机原生紧凑确认卡', subtitle: '待确认 · 多选 8 项', mode: 'light' });
    await page.screenshot({ path: join(evidenceDir, 'native-r183-pending.png'), fullPage: true });
  });
  await check('原生: 50 项长列表不再出现内部滚动容器/下方还有内容，整卡保持单屏紧凑一次可见', async () => {
    await seed(page, [{ input: { ...makePlainChoicesInput(50), title: '原生 50 项只留摘要' } }]);
    const m = await expectPending(page, { title: '原生 50 项只留摘要', subtitle: '待确认 · 多选 50 项', mode: 'light' });
    assert.ok(m.rect.height <= 64, `50 项摘要仍单行标题+单行副信息高度: ${m.rect.height}`);
    assert.equal(await card(page).locator('[data-testid^="choice-scroll-"]').count(), 0);
    assert.equal(await card(page).getByText('下方还有内容', { exact: true }).count(), 0);
  });
  await check('原生: 单选/文字问答副信息正确，文字模式无回答输入框；所有待处理药丸触控高度≥36pt', async () => {
    await seed(page, [{ input: singleInput('原生单选拍板') }]);
    await expectPending(page, { title: '原生单选拍板', subtitle: '待确认 · 单选 3 项', mode: 'light' });
    await seed(page, [{ input: textInput('原生文字问答') }]);
    await expectPending(page, { title: '原生文字问答', subtitle: '待回答 · 文字问答', mode: 'light' });
    assert.equal(await card(page).getByRole('textbox').count(), 0);
    assert.equal(await card(page).locator('textarea,input').count(), 0);
  });
  await check('原生: 发送失败显示浅红「发送失败 · 点右侧重试」+ 36pt「去重试 →」药丸，无旧式摘要/方框重试按钮', async () => {
    await seed(page, [{
      input: multiInput({ title: '原生发送失败卡' }),
      opts: { submission: { action: 'send_selected', selectedIds: ['r1', 'r2'], note: '失败前说明', messageId: 'm-native-fail', submittedAt: Date.now() - 500, sendFailed: true, delivery: 'failed' } },
    }]);
    const m = await expectPending(page, { title: '原生发送失败卡', subtitle: '发送失败 · 点右侧重试', action: '去重试 →', mode: 'light', danger: true });
    assert.ok(!m.text.includes('失败前说明') && !m.text.includes('发送所选'));
    assert.equal(await buttonIn(card(page), '重试').count(), 0);
    await page.screenshot({ path: join(evidenceDir, 'native-r183-send-failed.png'), fullPage: true });
  });
  await check('原生: 真实点按「去问答处理 →」经官方 openScreen 直达问答专注页，页内完整选项/备注/提交表单与手机热区零回归', async () => {
    await seedFocus(page, multiInput({ title: '原生请确认发布清单' }), 'light');
    await expectPending(page, { title: '原生请确认发布清单', subtitle: '待确认 · 多选 8 项', mode: 'light' });
    await buttonIn(card(page), '去问答处理 →').tap();
    await page.locator(`[data-testid="qa-v3-screen-host"][data-screen="${QA_SCREEN}"]`).waitFor({ state: 'visible' });
    await page.locator('[data-testid="qa-focus-screen"]').waitFor({ state: 'visible' });
    const calls = await page.evaluate(() => window.fixture.openScreenCalls.slice());
    assert.deepEqual(calls, [{ screenId: QA_SCREEN, params: { agentId: 'a1' } }]);
    const focusCard = page.locator('[data-testid="qa-focus-card-c-1"]');
    await focusCard.waitFor({ state: 'visible' });
    assert.equal(await focusCard.getByRole('checkbox').count(), 8);
    const note = focusCard.getByRole('textbox', { name: '补充说明', exact: true });
    assert.ok(await note.isVisible(), '专注页备注输入框完整保留');
    await note.fill('原生专注页草稿');
    assert.equal(await note.inputValue(), '原生专注页草稿');
    const first = focusCard.getByRole('checkbox', { name: '更新新成员本地开发环境配置文档', exact: true });
    await first.tap();
    assert.equal(await first.getAttribute('aria-checked'), 'true');
    const submit = page.locator('[data-testid="qa-focus-send"]');
    if (await submit.count()) {
      const box = await submit.boundingBox();
      assert.ok(box.height >= 36, `专注页底栏发送触控高度保留: ${box.height}`);
    }
    const overflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    assert.ok(overflow.sw <= overflow.iw + 1, `专注页不得横向溢出: ${JSON.stringify(overflow)}`);
  });
  await check('原生: 终态 submitted/resolved/expired 均收为 40±4px 单行浅灰回执条（零按钮/零输入/零滚动），长选中项单行省略不撑半屏', async () => {
    await page.evaluate(() => window.fixture.resetUiHost?.());
    await page.goto(url);
    await page.evaluate(() => { window.fixture.setLayout({ compact: true, platform: 'ios' }); window.fixture.setTheme('light'); });
    const now = Date.now();
    await seed(page, [
      { input: multiInput({ title: '原生已提交卡' }), opts: { cardId: 'n-submitted', submission: { action: 'send_selected', selectedIds: ['r1', 'r2', 'r3'], note: '备注不显示', messageId: 'm-native-sent', submittedAt: now - 100, sendFailed: false, delivery: 'sent' } } },
      { input: singleInput('原生已撤回卡'), opts: { cardId: 'n-withdrawn', resolved: { at: now - 500, reason: 'withdrawn' } } },
      { input: textInput('原生已过期卡'), opts: { cardId: 'n-expired', expiresAt: now - 1000 } },
    ]);
    const expected = [
      '✓ 已提交：完成订单导出接口性能优化、修复移动端列表底部裁切问题、梳理支付回调幂等校验逻辑并补充异常重试与超时边界的集成测试用例，确认压测零重复入账',
      '已撤回',
      '已过期',
    ];
    const all = cards(page);
    for (let i = 0; i < expected.length; i += 1) {
      const m = await all.nth(i).evaluate(el => {
        const receipt = el.querySelector('[data-testid^="choice-timeline-receipt-"]');
        const cs = receipt ? getComputedStyle(receipt) : null;
        const rr = receipt?.getBoundingClientRect();
        return {
          text: el.innerText.trim(), height: el.getBoundingClientRect().height, width: el.getBoundingClientRect().width,
          bg: getComputedStyle(el).backgroundColor, radius: getComputedStyle(el).borderTopLeftRadius,
          buttons: el.querySelectorAll('[role="button"],button').length, scrolls: el.querySelectorAll('[data-testid^="choice-scroll-"]').length,
          inputs: el.querySelectorAll('input,textarea').length, choices: el.querySelectorAll('[role="checkbox"],[role="radio"]').length,
          receipt: receipt && cs ? { color: cs.color, height: rr.height, lineHeight: parseFloat(cs.lineHeight), overflow: cs.overflow, textOverflow: cs.textOverflow, whiteSpace: cs.whiteSpace } : null,
        };
      });
      assert.equal(m.text, expected[i]);
      assert.equal(m.bg, rgb(lightTheme.colors.surface1));
      assert.equal(m.radius, '14px');
      assert.ok(m.height >= 39.5 && m.height <= 44.5, `原生终态回执高度应约 40px: ${m.height}`);
      assert.ok(m.width <= 390, `回执宽度不得超过 390 视口: ${m.width}`);
      assert.equal(m.buttons, 0);
      assert.equal(m.scrolls, 0);
      assert.equal(m.inputs, 0);
      assert.equal(m.choices, 0);
      assert.ok(m.receipt && m.receipt.height <= m.receipt.lineHeight + 1.5, '回执必须单行省略');
      assert.equal(m.receipt.color, rgb(lightTheme.colors.foregroundMuted));
      assert.ok(m.receipt.whiteSpace.includes('nowrap') || m.receipt.overflow === 'hidden' || m.receipt.textOverflow === 'ellipsis');
    }
    await page.screenshot({ path: join(evidenceDir, 'native-r183-receipts.png'), fullPage: true });
  });
  await check('原生: archived 归档回执 40px、sending 在途仍为紧凑摘要「发送中…」不冒充终态', async () => {
    await seed(page, [{ input: multiInput({ title: '原生归档卡' }) }], { archived: true });
    await expectReceipt(page, '会话已归档', 'light');
    await page.evaluate(() => window.fixture.setArchived('a1', false));
    await seed(page, [{ input: multiInput({ title: '原生在途卡' }), opts: { cardId: 'n-sending', submission: { action: 'send_selected', selectedIds: ['r1'], messageId: 'm-native-sending', submittedAt: Date.now() - 200, sendFailed: false, delivery: 'pending' } } }]);
    const m = await metrics(page);
    assert.ok(m.text.includes('原生在途卡') && m.text.includes('发送中…'));
    assert.ok(!m.text.includes('✓ 已提交') && !m.text.includes('发送失败'));
    assert.equal(m.receipts, 0);
    assert.equal(m.buttons, 1);
    assert.equal(m.button.height, 36);
  });
  await check('原生: 长标题最多两行且不溢出 390 窄屏，副信息保持单行，卡片整体高度≤84', async () => {
    const longTitle = '请确认是否把这条特别特别长的发布说明同时同步给所有业务负责人并抄送值班同学与测试同学后再执行今晚的灰度发布计划';
    await seed(page, [{ input: multiInput({ title: longTitle }) }]);
    const m = await expectPending(page, { title: longTitle, subtitle: '待确认 · 多选 8 项', mode: 'light' });
    assert.ok(m.title.height <= m.title.lineHeight * 2 + 1, `长标题最多两行: ${m.title.height}/${m.title.lineHeight}`);
    assert.ok(m.subtitle.height <= m.subtitle.lineHeight + 1.5, '副信息单行');
    assert.ok(m.rect.width <= 390);
    const overflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    assert.ok(overflow.sw <= overflow.iw + 1, `长标题不得撑出横向滚动: ${JSON.stringify(overflow)}`);
  });

  // 派单 135-B R1 延续：紧凑摘要/回执在浅/深主题下可读性自动断言 + 证据截图。
  const nativeStates = [
    ['awaiting', async () => { await seed(page, [{ input: multiInput({ title: '原生可读性待确认' }) }]); }],
    ['send-failed', async () => { await seed(page, [{ input: multiInput({ title: '原生可读性发送失败' }), opts: { submission: { action: 'send_selected', selectedIds: ['r1'], messageId: 'm-native-read-fail', submittedAt: Date.now() - 100, sendFailed: true, delivery: 'failed' } } }]); }],
    ['submitted', async () => { await seed(page, [{ input: multiInput({ title: '原生可读性已提交' }), opts: { submission: { action: 'send_selected', selectedIds: ['r1'], messageId: 'm-native-read-sent', submittedAt: Date.now() - 100, sendFailed: false, delivery: 'sent' } } }]); }],
    ['expired', async () => { await seed(page, [{ input: textInput('原生可读性已过期'), opts: { expiresAt: Date.now() - 1000 } }]); }],
  ];
  for (const [state, setup] of nativeStates) {
    for (const mode of ['light', 'dark']) {
      await check(`原生可读性 ${state}/${mode}: 卡片可见文字对比度达标（正文≥4.5/次要≥3）`, async () => {
        await page.evaluate(m => window.fixture.setTheme(m), mode);
        await setup();
        if (state === 'awaiting') await expectPending(page, { title: '原生可读性待确认', subtitle: '待确认 · 多选 8 项', mode });
        if (state === 'send-failed') await expectPending(page, { title: '原生可读性发送失败', subtitle: '发送失败 · 点右侧重试', action: '去重试 →', mode, danger: true });
        if (state === 'submitted') await expectReceipt(page, '✓ 已提交：完成订单导出接口性能优化', mode);
        if (state === 'expired') await expectReceipt(page, '已过期', mode);
        const mutedRgb = hexToRgb((mode === 'dark' ? darkTheme : lightTheme).colors.foregroundMuted);
        const result = await page.evaluate(scanReadability, { mutedRgb, roots: ['[data-testid^="choice-card-"]'] });
        assert.ok(result.scanned > 0, '应扫描到卡片可见文字');
        assert.deepEqual(result.violations, [], `${state}/${mode} 可读性违规：${JSON.stringify(result.violations)}`);
        await page.screenshot({ path: join(r1Dir, `native-r183-${state}-${mode}.png`), fullPage: true });
      });
    }
  }
  await check('原生: 全程零 pageerror / console.error', async () => { assert.deepEqual(errors, []); });
  await ctx.close();
} catch (error) {
  const raw = String(error instanceof Error ? error.stack ?? error.message : error);
  failures.push({ name: 'suite', raw });
  console.error(`[choices-native] SUITE ERROR: ${process.env.R183_RAW_ERROR ? raw.slice(0, 8000) : sanitizeError(raw)}`);
} finally {
  // SW-R46-05 / SW-01：有界、故障隔离收尾（5s 帽 + SIGKILL + closeAllConnections）。
  const teardownNotes = [];
  const closeWithTimeout = async (label, fn, { ms = 5000, onTimeout } = {}) => {
    let timer;
    let timedOut = false;
    try {
      await Promise.race([
        Promise.resolve().then(fn),
        new Promise((_, reject) => { timer = setTimeout(() => { timedOut = true; reject(new Error(`${label} timed out after ${ms}ms`)); }, ms); }),
      ]);
    } catch (err) {
      if (timedOut && onTimeout) { try { onTimeout(); } catch { /* best-effort */ } }
      const detail = String(err instanceof Error ? err.message : err).split(homedir()).join('~');
      teardownNotes.push(`${label}: ${sanitizeError(detail)}`);
    } finally {
      clearTimeout(timer);
    }
  };
  const killBrowser = () => browser.process()?.kill('SIGKILL');
  await closeWithTimeout('browser.close', async () => {
    try { await browser.close(); } catch (err) { try { killBrowser(); } catch { /* 进程可能已退出 */ } throw err; }
  }, { onTimeout: killBrowser });
  server.closeAllConnections?.();
  await closeWithTimeout('server.close', () => new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))));
  if (teardownNotes.length > 0) {
    console.warn(`choices-native teardown diagnostics (main result unaffected): ${teardownNotes.join(' | ').slice(0, 300)}`);
  }
}
if (failures.length > 0) {
  console.error(`[choices-native] FAIL ${count} passed, ${failures.length} failed, evidence: ${evidenceDir}`);
  process.exitCode = 1;
} else {
  console.log(`[choices-native] PASS ${count} checks, evidence: ${evidenceDir}`);
}
