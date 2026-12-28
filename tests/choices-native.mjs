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
function parseCssRgb(value) {
  const m = /^rgba?\(([^)]+)\)$/i.exec(String(value ?? '').trim());
  if (!m) throw new Error(`无法解析计算颜色: ${value}`);
  const parts = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
  assert.equal(parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite), true, `无法解析计算颜色: ${value}`);
  return parts.slice(0, 3);
}
function luminanceOf(rgbTriplet) {
  const channel = value => { const s = Math.max(0, Math.min(255, value)) / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  return 0.2126 * channel(rgbTriplet[0]) + 0.7152 * channel(rgbTriplet[1]) + 0.0722 * channel(rgbTriplet[2]);
}
function contrastRatio(fgCss, bgCss) {
  const a = luminanceOf(parseCssRgb(fgCss));
  const b = luminanceOf(parseCssRgb(bgCss));
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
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
    // R191 r2：seed 的 R183 摘要/可读性用例是“无 v3 QA 文档的存量 legacy choices 会话”；
    // 先清掉同 context 之前 seedFocus 留下的 v3 文档键，保持用例前提隔离（不改任何既有断言）。
    try {
      const storageKey = 'choices.test.meta.a1';
      const meta = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
      delete meta['session-workbench-qa'];
      delete meta['session-workbench-qa-staged'];
      delete meta['session-workbench-qa-state'];
      delete meta['session-workbench-qa-outbox'];
      localStorage.setItem(storageKey, JSON.stringify(meta));
    } catch { /* ignore */ }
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
        turnCount: 1, turnIds: ['t-qa1'], lastAssistantTurnId: 't-qa1',
        // R184 r2 M2: active round-1 card binding with explicit private ordinal (matches real v3 turn.after persistence).
        cardBindings: [{ cardId: 'c-1', callId: 'call-qa1', turnId: 't-qa1', attachedAt: now - 20_000, roundSeq: 1 }],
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
    const receiptToggle = el.querySelector('[data-testid^="choice-timeline-receipt-toggle-"]');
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
      // R204：receipt 文本节点排除新增 toggle/detail（二者 testID 也以 choice-timeline-receipt- 开头）。
      receipt: pick('[data-testid^="choice-timeline-receipt-"]:not([data-testid^="choice-timeline-receipt-toggle-"]):not([data-testid^="choice-timeline-receipt-detail-"])'),
      buttons: el.querySelectorAll('[role="button"],button').length,
      scrolls: el.querySelectorAll('[data-testid^="choice-scroll-"], [data-testid^="choice-more-slot-"]').length,
      inputs: el.querySelectorAll('input,textarea,[contenteditable="true"]').length,
      choices: el.querySelectorAll('[role="checkbox"],[role="radio"],[data-testid^="choice-box-"]').length,
      receipts: el.querySelectorAll('[data-testid^="choice-timeline-receipt-"]:not([data-testid^="choice-timeline-receipt-toggle-"]):not([data-testid^="choice-timeline-receipt-detail-"])').length,
      receiptDetails: el.querySelectorAll('[data-testid^="choice-timeline-receipt-detail-"]').length,
      receiptToggle: receiptToggle ? { role: receiptToggle.getAttribute('role'), expanded: receiptToggle.getAttribute('aria-expanded'), height: receiptToggle.getBoundingClientRect().height, label: receiptToggle.getAttribute('aria-label') ?? '' } : null,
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
  const titleContrast = contrastRatio(m.title.color, m.bg);
  assert.ok(titleContrast >= 4.5, `标题文字对比度须≥4.5:1: ${titleContrast.toFixed(2)}`);
  const subtitleContrast = contrastRatio(m.subtitle.color, m.bg);
  assert.ok(subtitleContrast >= 4.5, `副信息文字对比度须≥4.5:1（${subtitle} / ${mode}）: ${m.subtitle.color} on ${m.bg} = ${subtitleContrast.toFixed(2)}`);
  assert.equal(m.subtitle.color, danger ? rgb(tokens.colors.statusDanger) : rgb(tokens.colors.foregroundMuted));
  assert.equal(m.button.backgroundColor, rgb(tokens.colors.accent));
  assert.equal(m.button.borderRadius, '999px');
  assert.equal(m.button.opacity, '1');
  assert.ok(Math.abs(m.button.height - 36) <= 0.6, `手机药丸触控高度应 36px: ${m.button.height}`);
  assert.ok(m.button.width >= 44, `药丸应留有舒适水平内边距: ${m.button.width}`);
  assert.equal(m.buttonText.color, rgb(tokens.colors.accentForeground));
  assert.equal(m.buttonText.text, action);
  const buttonContrast = contrastRatio(m.buttonText.color, m.button.backgroundColor);
  assert.ok(buttonContrast >= 4.5, `药丸文字对比度须≥4.5:1: ${buttonContrast.toFixed(2)}`);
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
  assert.equal(m.buttons, 1, 'R204：终态回执仅唯一展开/收起 Pressable 开关');
  assert.ok(m.receiptToggle, '应有稳定 receipt toggle');
  assert.equal(m.receiptToggle.role, 'button');
  assert.equal(m.receiptToggle.expanded, 'false');
  assert.ok(m.receiptToggle.height >= 39.5, `原生 toggle 触控高度须≥40: ${m.receiptToggle.height}`);
  assert.ok(m.receiptToggle.label.includes('展开'));
  assert.equal(m.receiptDetails, 0, '默认折叠零详情');
  assert.equal(m.scrolls, 0);
  assert.equal(m.inputs, 0);
  assert.equal(m.choices, 0);
  assert.equal(m.receipts, 1);
  assert.equal(m.receipt.color, rgb(tokens.colors.foregroundMuted));
  const receiptContrast = contrastRatio(m.receipt.color, m.bg);
  assert.ok(receiptContrast >= 4.5, `回执文字对比度须≥4.5:1: ${receiptContrast.toFixed(2)}`);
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
  await check('原生: 真实点按「去问答处理 →」直达问答专注页并真实发送一次——所选/备注/批注全在载荷内、草稿清空、出现已提交回执', async () => {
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
    await note.fill('原生专注页备注需随卡片提交');
    assert.equal(await note.inputValue(), '原生专注页备注需随卡片提交');
    const picked = focusCard.getByRole('checkbox', { name: '更新新成员本地开发环境配置文档', exact: true });
    await picked.tap();
    assert.equal(await picked.getAttribute('aria-checked'), 'true');
    // 通过真实 AnnotationSession 持久化一条批注草稿到当前 QA 专注页 scope，并等待真实批注条出现。
    const seededAnnotations = await page.evaluate(async () => {
      const f = window.fixture;
      const runtime = f.qaAnnotationRuntime;
      const scope = { serverId: 's1', workspaceId: 'w1', agentId: 'a1' };
      const session = runtime.registry.get(scope);
      await session.load();
      await session.add({ messageId: 'm-r183-native-annotation', rowId: 'r1', start: 0, end: 6, quote: '请帮我确认', prefix: '', suffix: '' }, '原生批注：请连同所选和备注一起发送');
      return f.qaAnnotationDrafts(scope).map(item => ({ id: item.id, revision: item.revision, question: item.question }));
    });
    assert.equal(seededAnnotations.length, 1, '真实批注草稿已写入 QA 专注页共享 runtime');
    assert.equal(seededAnnotations[0].question, '原生批注：请连同所选和备注一起发送');
    await page.locator('[data-testid="qa-focus-annotation-bar"]').waitFor({ state: 'visible' });
    assert.ok((await page.locator('[data-testid="qa-focus-annotation-summary"]').innerText()).includes('批注 · 1'), '专注页显示真实批注条');
    const follow = page.locator('[data-testid="qa-followup-input"]');
    await follow.fill('本批一起处理');
    const beforeSend = await page.evaluate(() => ({
      draftKeys: window.fixture.draftKeys(),
      annotations: window.fixture.qaAnnotationDrafts().length,
      noteValue: document.querySelector('[data-testid="qa-focus-card-c-1"] textarea, [data-testid="qa-focus-card-c-1"] input')?.value ?? null,
      followValue: document.querySelector('[data-testid="qa-followup-input"]')?.value ?? null,
    }));
    assert.ok(beforeSend.draftKeys.includes('s1:a1:c-1'), `提交前真实卡片草稿在内存 Map: ${JSON.stringify(beforeSend.draftKeys)}`);
    assert.equal(beforeSend.annotations, 1, '提交前批注草稿仍在');
    assert.equal(beforeSend.followValue, '本批一起处理');
    // 真实节点是底栏唯一发送出口 qa-followup-send（qa-followup-input 旁的「发送」），绝不再查不存在的 qa-focus-send 或条件包裹跳过。
    const send = page.locator('[data-testid="qa-followup-send"]');
    assert.equal(await send.count(), 1, '真实底栏发送节点 qa-followup-send 必须存在且唯一');
    assert.equal(await send.innerText(), '发送');
    const box = await send.boundingBox();
    assert.ok(box && box.height >= 43.5, `专注页底栏发送触控高度保留≥44pt: ${box?.height}`);
    assert.equal(await page.locator('[data-testid="qa-focus-send"]').count(), 0, 'qa-focus-send 是不存在的旧误写节点');
    assert.equal(await send.getAttribute('aria-disabled'), null, '已选/备注/批注/正文齐备时发送可用');
    await send.tap();
    await page.waitForFunction(() => window.fixture.qaV3BatchSends.length === 1);
    // R184 (merged v0.8.9): the single remaining unfinished item was completed, so the focus page auto-returns to
    // main chat immediately. The same compact submitted receipt is rendered on the timeline; focus is intentionally gone.
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}')['session-workbench-choices']?.cards?.['c-1']?.submission?.delivery === 'sent');
    await page.waitForFunction(() => !document.querySelector('[data-testid="qa-focus-screen"]')).catch(() => {});
    await page.waitForTimeout(180);
    const after = await page.evaluate(() => {
      const f = window.fixture;
      const meta = JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}');
      return {
        batchSends: f.qaV3BatchSends.slice(),
        calls: f.qaV3Calls.slice(),
        annotationDrafts: f.qaAnnotationDrafts(),
        annotationSnapshot: f.qaAnnotationSnapshot(),
        draftKeys: f.draftKeys(),
        meta,
        focusVisible: Boolean(document.querySelector('[data-testid="qa-focus-screen"]')),
        focusText: document.querySelector('[data-testid="qa-focus-screen"]')?.innerText ?? '',
        mainVisible: Boolean(document.querySelector('[data-testid="qa-v3-main"]')),
        mainText: document.querySelector('[data-testid="qa-v3-main"]')?.innerText ?? '',
      };
    });
    assert.equal(after.batchSends.length, 1, '真实点击发送只提交一次 send_batch 外发');
    const submitCalls = after.calls.filter(call => call.input.action === 'submit_batch');
    assert.equal(submitCalls.length, 1, '只发出一次 submit_batch RPC');
    assert.equal(after.calls.filter(call => ['submit_choice', 'follow_up', 'mark_read'].includes(call.input.action)).length, 0, '没有拆分提交或隐式消费');
    const payload = submitCalls[0].input;
    assert.deepEqual(payload.cards.map(cardItem => cardItem.cardId), ['c-1']);
    assert.equal(payload.cards[0].actionId, 'send_selected');
    assert.equal(payload.cards[0].selectedIds.length, 5, '默认 4 项 + 真实点选第 5 项全部进入载荷');
    assert.deepEqual([...payload.cards[0].selectedIds].sort(), ['r1', 'r2', 'r3', 'r4', 'r6']);
    assert.ok(payload.cards[0].selectedIds.includes('r4'), '真实点选的 r4 在载荷内');
    assert.equal(payload.cards[0].note, '原生专注页备注需随卡片提交', '卡片备注在载荷内');
    assert.ok(payload.text.includes('本批一起处理'), '底栏正文随统一消息发送');
    assert.ok(payload.text.includes('<chat-annotations>') && payload.text.includes('</chat-annotations>'), '批注以统一 chat-annotations 块进入载荷');
    assert.ok(payload.text.includes('原生批注：请连同所选和备注一起发送'), '批注问题原文在载荷内');
    assert.ok(payload.text.includes('引用原文：') && payload.text.includes('请帮我确认'), '批注引用随载荷发出');
    assert.ok(after.batchSends[0].text.includes('<chat-annotations>') && after.batchSends[0].text.includes('原生批注：请连同所选和备注一起发送'), '实际外发合并消息携带批注');
    assert.ok(after.batchSends[0].text.includes('本批一起处理'));
    assert.equal(after.annotationDrafts.length, 0, '成功回执后批注草稿已从共享 runtime 清理');
    assert.equal(after.annotationSnapshot.drafts.length, 0, 'annotationRaw 中批注草稿已清空');
    assert.equal(after.annotationSnapshot.batchId, null, '批注批次随草稿清空');
    assert.deepEqual(after.draftKeys, [], '成功回执后卡片草稿运行时 Map 已清空');
    const persisted = after.meta['session-workbench-choices'].cards['c-1'].submission;
    assert.equal(persisted.delivery, 'sent');
    assert.equal(persisted.action, 'send_selected');
    assert.deepEqual(persisted.selectedIds, payload.cards[0].selectedIds, '权威 metadata 持久化所选与载荷一致');
    assert.equal(persisted.note, '原生专注页备注需随卡片提交');
    assert.equal(persisted.messageId, after.batchSends[0].messageId);
    assert.equal(after.focusVisible, false, '唯一未完成项发送成功后专注页按 R184 契约自动返回主聊天');
    assert.equal(after.mainVisible, true, '主聊天保持可见');
    assert.ok(after.mainText.includes('已提交'), `主聊天时间线收敛为已提交回执: ${after.mainText.slice(0, 500)}`);
    assert.ok(after.mainText.includes('完成订单导出接口性能优化'), '回执摘要展示真实所选条目');
    const timelineReceiptCard = card(page);
    assert.ok(await timelineReceiptCard.isVisible(), '已提交回执在主聊天时间线可见');
    assert.equal(await timelineReceiptCard.getByRole('checkbox').count(), 0, '已提交回执不再显示可编辑勾选框');
    const overflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    assert.ok(overflow.sw <= overflow.iw + 1, `专注页/主会话不得横向溢出: ${JSON.stringify(overflow)}`);
    await page.screenshot({ path: join(evidenceDir, 'native-r183-send-receipt.png'), fullPage: true });
  });
  await check('原生: 终态 submitted/resolved/expired 默认仍为 40±4px 单行浅灰回执条（仅唯一展开/收起开关、零输入/零滚动、默认零详情），长选中项单行省略不撑半屏', async () => {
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
        const receipt = el.querySelector('[data-testid^="choice-timeline-receipt-"]:not([data-testid^="choice-timeline-receipt-toggle-"]):not([data-testid^="choice-timeline-receipt-detail-"])');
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
      assert.equal(m.buttons, 1, 'R204：终态回执仅唯一展开/收起开关');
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
    assert.equal(m.subtitle.color, rgb(lightTheme.colors.foregroundMuted), '发送中…不得用 accent 当前景色，使用中性高对比令牌');
    assert.ok(contrastRatio(m.subtitle.color, m.bg) >= 4.5, '发送中副信息对比度须≥4.5:1');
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
    ['sending', async () => { await seed(page, [{ input: multiInput({ title: '原生可读性发送中' }), opts: { cardId: 'n-read-sending', submission: { action: 'send_selected', selectedIds: ['r1'], messageId: 'm-native-read-sending', submittedAt: Date.now() - 200, sendFailed: false, delivery: 'pending' } } }]); }],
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
        if (state === 'sending') await expectPending(page, { title: '原生可读性发送中', subtitle: '发送中…', mode });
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
