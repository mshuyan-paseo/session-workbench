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

/**
 * R183 真实 Edge/Chromium E2E（桌面 1280 浅/深 + 手机 390 浅/深，真实生产 client/choices/* + client/qa/*）：
 *  - 主聊天区时间线 ChoiceCard 收轻为苹果风紧凑摘要卡：surface1 + 1px border + 14px 圆角 + 11×13 内边距；
 *    无选项清单、无内部 ScrollView、无补充说明/回答输入框、无旧式提交/重试方框按钮；
 *  - awaiting/send_failed 待处理态：标题 + 一行浅灰/浅红副信息 + 圆润药丸「去问答处理 →」/「去重试 →」；
 *    药丸 borderRadius 999 / accent 底 / accentForeground 字 / opacity 1，桌面高 30、手机高 36；
 *  - 点击药丸经真实 registerChoiceTimeline 闭包 client.openScreen 路由到真实 QaFocusScreen：页内完整
 *    ChoiceCardSurface 选项/备注/操作保持可用；send_failed 亦可直达专注页重试；
 *  - 终态 submitted/resolved/expired/archived 收为单行浅灰回执条（surface1 轻框，桌面 36 / 手机 40px）；
 *  - sending 在途仍只显示「发送中…」，绝不冒充已提交/发送失败；R183 r2 起副信息使用中性 foregroundMuted，
 *    浅/深主题正文/副信息/药丸/回执均做明确数值对比度 ≥4.5:1 断言（修复 r1 仅用 accent、深色仅 2.83:1 的漏测）；
 *  - 桌面/手机 × 浅/深可读性矩阵均含 sending；三套矩阵分别为本文件桌面矩阵、本文件手机矩阵、choices-native 矩阵；
 *  - 浅/深主题可读性扫描对已覆盖状态无违规、零 pageerror/console.error/横向溢出，证据截图存仓外；
 *  - R183 r2 追加 fullFormSuite（6 checks）：在途防重+按钮定宽、send_failed 同载荷重试 messageId、RPC 报错脱敏、
 *    并发首写获胜一条消息、跨页第二页实时已提交，全部迁移至待处理面板/问答专注页仍使用完整 ChoiceCardSurface 的入口。
 * 宿主替身 tests/qa-v3-fixture.jsx 同时挂载真实生产 registerChoiceTimeline 与 registerQaV3。
 */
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
const evidenceDir = process.env.CHOICES_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-choices-evidence');
await mkdir(evidenceDir, { recursive: true });
const r1Dir = process.env.R1_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-choices-r1-evidence');
await mkdir(r1Dir, { recursive: true });
const browser = await launchHeadlessChromium();
let count = 0;
const failures = [];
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
const CHOICES_KEY = 'session-workbench-choices';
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
const focusHost = page => page.locator(`[data-testid="qa-v3-screen-host"][data-screen="${QA_SCREEN}"]`);
const focusScreen = page => page.locator('[data-testid="qa-focus-screen"]');
const actionButton = (scope, label) => scope.getByRole('button', { name: label, exact: true });
const shot = (page, name) => page.screenshot({ path: join(evidenceDir, name), fullPage: true });

function multiInput(over = {}) {
  return { ...makeDailyReportInput(), allowNote: true, notePlaceholder: '补充你的发布理由', ...over };
}
function singleInput(title = '请拍板今晚发布方案') {
  return {
    title,
    hint: '请从下面方案中拍板一个，点击另一项会自动取消前一项',
    mode: 'single',
    allowNote: true,
    items: [
      { id: 'plan-a', label: '方案 A：今晚灰度发布' },
      { id: 'plan-b', label: '方案 B：明早全量发布' },
      { id: 'plan-c', label: '方案 C：延后到下周一' },
    ],
    actions: [
      { id: 'confirm_plan', label: '确认方案', kind: 'primary', submitsSelections: true },
      { id: 'hold', label: '暂不决定', kind: 'secondary', submitsSelections: false },
    ],
  };
}
function textInput(title = '今天优先推进什么？') {
  return {
    title,
    hint: '可以直接点快捷推荐填入文字框，也可以自己输入；完整表单只在问答面板里出现',
    mode: 'text',
    allowNote: true,
    items: [
      { id: 'q1', label: '先发日报，再修缺陷' },
      { id: 'q2', label: '先修缺陷，日报明早补' },
    ],
    actions: [{ id: 'submit', label: '提交回答', kind: 'primary', submitsSelections: true }],
  };
}
function topicOf(seq, title, cardIds, now, expiresAt) {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title,
    createdAt: now - 20_000 + seq, updatedAt: now - 1000 + seq,
    settledAt: null, revision: 1, unreadAssistant: true,
    awaiting: { cardIds, expiresAt }, turnCount: 1, turnIds: [`t-qa${seq}`], lastAssistantTurnId: `t-qa${seq}`, cardBindings: [],
  };
}
function roundsOf(seq, title) {
  return {
    [`qa-${seq}`]: [{
      turnId: `t-qa${seq}`,
      blocks: [
        { kind: 'text', role: 'user', text: `请帮我确认：${title}` },
        { kind: 'text', role: 'assistant', text: `### ${title}\n\n这是完整保留在问答专注页里的上下文原文，主聊天区时间线只保留紧凑摘要。` },
      ],
    }],
  };
}

async function seedTimeline(page, defs, { archived = false } = {}) {
  await page.evaluate(({ archived }) => window.fixture.clearTimeline?.(), { archived });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="choice-card-"]').length === 0).catch(() => {});
  await page.evaluate(({ defs, archived }) => {
    const f = window.fixture;
    // R191 r2：下方 seedCards 模拟的是“没有 v3 QA 文档的存量 legacy choices 会话”。
    // 同一浏览器 context 前面 seedWithFocus 留下过 v3 公开文档，必须先清掉这些键，
    // 否则会把历史 v3 文档带进 legacy 用例（只修正夹具隔离，不改任何既有断言）。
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
    const created = f.seedCards('a1', defs);
    if (archived) f.setArchived('a1', true);
    f.mountTimeline(defs.map(d => f.toolCallItem(d.form ?? 'antigravity', d.input)));
    return created;
  }, { defs, archived });
  await page.waitForFunction(expected => document.querySelectorAll('[data-testid^="choice-card-"]').length === expected, defs.length);
}

async function seedWithFocus(page, input, { cardOpts = {}, mode = 'light', compact = false } = {}) {
  await page.evaluate(({ compact }) => {
    window.fixture.setLayout({ compact, platform: compact ? 'ios' : 'web' });
  }, { compact });
  await page.evaluate(({ input, cardOpts, mode }) => {
    const f = window.fixture;
    f.resetUiHost?.();
    f.resetQaV3?.();
    f.resetQaAnnotations?.();
    f.resetUiHost?.();
    f.setTheme(mode);
    f.setArchived('a1', false);
    f.clearCards?.();
    f.clearTimeline?.();
  }, { input, cardOpts, mode });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="choice-card-"]').length === 0).catch(() => {});
  await page.evaluate(({ input, cardOpts }) => {
    const f = window.fixture;
    const now = Date.now();
    f.seedCards('a1', [{ input, opts: { cardId: 'c-1', ...cardOpts } }]);
    const title = input.title;
    f.seedQaV3('a1', {
      readUpToSeq: 0,
      topics: [{
        topicId: 'qa-1', seq: 1, entrySeq: 1, title,
        createdAt: now - 20_000, updatedAt: now - 1000,
        settledAt: null, revision: 1, unreadAssistant: true,
        awaiting: { cardIds: ['c-1'], expiresAt: now + 600_000 },
        turnCount: 1, turnIds: ['t-qa1'], lastAssistantTurnId: 't-qa1',
        // R184 r2 M2: active round-1 card binding with explicit private round ordinal (real v3 turn.after always persists this).
        cardBindings: [{ cardId: 'c-1', callId: 'call-qa1', turnId: 't-qa1', attachedAt: now - 20_000, roundSeq: 1 }],
      }],
      rounds: {
        'qa-1': [{ turnId: 't-qa1', blocks: [
          { kind: 'text', role: 'user', text: `请帮我确认：${title}` },
          { kind: 'text', role: 'assistant', text: `### ${title}\n\n完整上下文只在问答专注页呈现。` },
        ] }],
      },
    });
    f.mountTimeline([f.toolCallItem('antigravity', input)]);
  }, { input, cardOpts });
  await cards(page).first().waitFor({ state: 'visible' });
}

async function inspectCard(scope) {
  const target = typeof scope?.goto === 'function' ? card(scope) : scope;
  return target.evaluate(el => {
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const title = el.querySelector('[data-testid^="choice-timeline-title-"]');
    const subtitle = el.querySelector('[data-testid^="choice-timeline-subtitle-"]');
    const receipt = el.querySelector('[data-testid^="choice-timeline-receipt-"]:not([data-testid^="choice-timeline-receipt-toggle-"]):not([data-testid^="choice-timeline-receipt-detail-"])');
    const btn = el.querySelector('[data-testid^="choice-timeline-action-"]');
    const receiptToggle = el.querySelector('[data-testid^="choice-timeline-receipt-toggle-"]');
    const btnText = btn?.querySelector('span') ?? null;
    const styleOf = node => {
      if (!node) return null;
      const s = getComputedStyle(node);
      const r = node.getBoundingClientRect();
      return {
        color: s.color, backgroundColor: s.backgroundColor, fontWeight: s.fontWeight, fontSize: s.fontSize,
        lineHeight: s.lineHeight, borderRadius: s.borderTopLeftRadius, opacity: s.opacity,
        height: r.height, width: r.width, top: r.top, bottom: r.bottom,
        whiteSpace: s.whiteSpace, textOverflow: s.textOverflow, overflow: s.overflow,
        webkitLineClamp: s.webkitLineClamp || s.getPropertyValue('-webkit-line-clamp'),
        disabled: node.getAttribute('aria-disabled'), text: node.textContent ?? '',
      };
    };
    return {
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, top: rect.top, bottom: rect.bottom },
      style: {
        backgroundColor: cs.backgroundColor, borderTopWidth: cs.borderTopWidth, borderTopColor: cs.borderTopColor,
        borderTopLeftRadius: cs.borderTopLeftRadius, paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom,
        paddingLeft: cs.paddingLeft, paddingRight: cs.paddingRight, flexDirection: cs.flexDirection,
        alignItems: cs.alignItems, justifyContent: cs.justifyContent, opacity: cs.opacity,
        overflowY: cs.overflowY, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
        scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
      },
      text: el.innerText,
      title: styleOf(title), subtitle: styleOf(subtitle), receipt: styleOf(receipt), button: styleOf(btn), buttonText: styleOf(btnText),
      titleLines: title?.getAttribute('data-lines') ?? null,
      counts: {
        buttons: el.querySelectorAll('[role="button"], button').length,
        pressed: el.querySelectorAll('[aria-disabled="true"]').length,
        scroll: el.querySelectorAll('[data-testid^="choice-scroll-"], [data-testid^="choice-more-slot-"]').length,
        inputs: el.querySelectorAll('input, textarea, [contenteditable="true"]').length,
        choices: el.querySelectorAll('[role="checkbox"], [role="radio"], [data-testid^="choice-box-"]').length,
        pills: el.querySelectorAll('[data-testid^="choice-timeline-action-"]').length,
        receipts: el.querySelectorAll('[data-testid^="choice-timeline-receipt-"]:not([data-testid^="choice-timeline-receipt-toggle-"]):not([data-testid^="choice-timeline-receipt-detail-"])').length,
        receiptToggles: el.querySelectorAll('[data-testid^="choice-timeline-receipt-toggle-"]').length,
        receiptDetails: el.querySelectorAll('[data-testid^="choice-timeline-receipt-detail-"]').length,
      },
      receiptToggle: receiptToggle ? {
        role: receiptToggle.getAttribute('role'),
        expanded: receiptToggle.getAttribute('aria-expanded'),
        height: receiptToggle.getBoundingClientRect().height,
        label: receiptToggle.getAttribute('aria-label') ?? '',
      } : null,
    };
  });
}

async function assertPendingVisual(page, { title, subtitle, action = '去问答处理 →', mode = 'light', compact = false, danger = false }) {
  const m = await inspectCard(page);
  const tokens = mode === 'dark' ? darkTheme : lightTheme;
  assert.ok(m.text.includes(title), `应显示精简标题 ${title}: ${m.text}`);
  assert.ok(m.text.includes(subtitle), `应显示副信息 ${subtitle}: ${m.text}`);
  assert.ok(!m.text.includes('\n工作进展事项') && !m.text.includes('完成订单导出接口性能优化'), '主聊天区不得渲染选项清单标签');
  assert.ok(!m.text.includes('批量查询响应时间') && !m.text.includes('勾选今天要汇总'), '主聊天区不得渲染说明/hint 长文');
  assert.equal(m.counts.buttons, 1, '待处理卡片右侧只有一个药丸按钮');
  assert.equal(m.counts.pills, 1);
  assert.equal(m.counts.receipts, 0);
  assert.equal(m.counts.scroll, 0, '不得有内部 ScrollView/下方还有内容提示');
  assert.equal(m.counts.inputs, 0, '不得有补充说明/回答输入框');
  assert.equal(m.counts.choices, 0, '不得有复选/单选行');
  assert.equal(m.counts.pressed, 0);
  assert.equal(m.style.backgroundColor, rgb(tokens.colors.surface1), '容器 surface1 主题语义底色');
  assert.equal(m.style.borderTopWidth, '1px');
  assert.equal(m.style.borderTopLeftRadius, '14px');
  assert.equal(m.style.paddingTop, '11px');
  assert.equal(m.style.paddingBottom, '11px');
  assert.equal(m.style.paddingLeft, '13px');
  assert.equal(m.style.paddingRight, '13px');
  assert.equal(m.style.flexDirection, 'row');
  assert.equal(m.style.alignItems, 'center');
  assert.equal(m.style.overflowY, 'visible');
  assert.ok(m.style.scrollHeight <= m.style.clientHeight + 1, `卡片不得内部滚动/裁切: ${m.style.scrollHeight}/${m.style.clientHeight}`);
  assert.ok(m.rect.height <= 84, `待处理紧凑摘要高度应远小于旧整卡: ${m.rect.height}`);
  assert.ok(m.rect.height >= 56, `待处理高度应保留舒适呼吸感: ${m.rect.height}`);
  assert.ok(m.rect.width <= (compact ? 390 : 1280), '不得横向溢出视口');
  assert.ok(m.title, '应有精简标题节点');
  assert.equal(m.title.fontWeight, '600');
  assert.equal(m.title.color, rgb(tokens.colors.foreground));
  const titleContrast = contrastRatio(m.title.color, m.style.backgroundColor);
  assert.ok(titleContrast >= 4.5, `标题文字对比度须≥4.5:1: ${titleContrast.toFixed(2)}`);
  assert.ok(Math.abs(m.title.height - (parseFloat(m.title.lineHeight) * Math.round(m.title.height / parseFloat(m.title.lineHeight)))) < 1.5, '标题行整洁');
  assert.ok(m.title.height <= parseFloat(m.title.lineHeight) * 2 + 1, `标题最多两行: ${m.title.height}/${m.title.lineHeight}`);
  assert.ok(m.subtitle, '应有一行极轻副信息');
  assert.equal(m.subtitle.fontWeight, danger ? '600' : '400');
  const subtitleContrast = contrastRatio(m.subtitle.color, m.style.backgroundColor);
  assert.ok(subtitleContrast >= 4.5, `副信息文字对比度须≥4.5:1（${subtitle} / ${mode}）: ${m.subtitle.color} on ${m.style.backgroundColor} = ${subtitleContrast.toFixed(2)}`);
  assert.equal(m.subtitle.color, danger ? rgb(tokens.colors.statusDanger) : rgb(tokens.colors.foregroundMuted));
  assert.ok(m.subtitle.height <= parseFloat(m.subtitle.lineHeight) + 1.5, '副信息单行');
  assert.ok(m.button, '应有圆润药丸按钮');
  assert.equal(m.buttonText.text, action);
  assert.equal(m.button.backgroundColor, rgb(tokens.colors.accent), '药丸底色 accent，无泥灰方块');
  assert.equal(m.button.borderRadius, '999px');
  assert.equal(m.button.opacity, '1', '药丸无 opacity:0.45 泥灰态');
  assert.equal(m.button.disabled, null);
  assert.ok(Math.abs(m.button.height - (compact ? 36 : 30)) <= 0.6, `药丸高度应 ${compact ? 36 : 30}px: ${m.button.height}`);
  assert.equal(m.buttonText.color, rgb(tokens.colors.accentForeground));
  assert.equal(m.buttonText.fontWeight, '600');
  const buttonContrast = contrastRatio(m.buttonText.color, m.button.backgroundColor);
  assert.ok(buttonContrast >= 4.5, `药丸文字对比度须≥4.5:1: ${buttonContrast.toFixed(2)}`);
  return m;
}

async function assertReceipt(page, expected, { mode = 'light', compact = false } = {}) {
  const m = await inspectCard(page);
  const tokens = mode === 'dark' ? darkTheme : lightTheme;
  assert.equal(m.text.trim(), expected);
  assert.equal(m.counts.buttons, 1, '终态回执仅允许唯一展开/收起 Pressable 开关');
  assert.equal(m.counts.receiptToggles, 1, '必须有稳定 receipt toggle');
  assert.equal(m.counts.receiptDetails, 0, '默认折叠不得渲染详情');
  assert.equal(m.receiptToggle.role, 'button');
  assert.equal(m.receiptToggle.expanded, 'false');
  assert.ok(m.receiptToggle.height >= (compact ? 39.5 : 35.5), `toggle 触控高度不足: ${m.receiptToggle.height}`);
  assert.ok(m.receiptToggle.label.includes('展开'));
  assert.equal(m.counts.scroll, 0);
  assert.equal(m.counts.inputs, 0);
  assert.equal(m.counts.choices, 0);
  assert.equal(m.counts.receipts, 1);
  assert.equal(m.style.backgroundColor, rgb(tokens.colors.surface1));
  assert.equal(m.style.borderTopWidth, '1px');
  assert.equal(m.style.borderTopLeftRadius, '14px');
  assert.ok(m.rect.height >= (compact ? 39.5 : 35.5), `终态回执不应塌陷: ${m.rect.height}`);
  assert.ok(m.rect.height <= 44.5, `终态回执必须≤44.5px 仅约 36~44px: ${m.rect.height}`);
  assert.ok(m.receipt, '应有回执文本节点');
  assert.equal(m.receipt.color, rgb(tokens.colors.foregroundMuted));
  const receiptContrast = contrastRatio(m.receipt.color, m.style.backgroundColor);
  assert.ok(receiptContrast >= 4.5, `回执文字对比度须≥4.5:1: ${receiptContrast.toFixed(2)}`);
  assert.ok(m.receipt.height <= parseFloat(m.receipt.lineHeight) + 1.5, `回执必须单行: ${m.receipt.height}/${m.receipt.lineHeight}`);
  assert.equal(m.receipt.whiteSpace.includes('nowrap') || m.receipt.overflow === 'hidden' || m.receipt.webkitLineClamp === '1', true, '单行省略保护');
  return m;
}

async function assertReadable(page, state, mode, compact) {
  const tokens = mode === 'dark' ? darkTheme : lightTheme;
  const result = await page.evaluate(scanReadability, { mutedRgb: hexToRgb(tokens.colors.foregroundMuted), roots: ['[data-testid^="choice-card-"]'] });
  assert.ok(result.scanned > 0, `${state}/${mode}: 应扫描到可见文字`);
  assert.deepEqual(result.violations, [], `${state}/${mode} 可读性违规: ${JSON.stringify(result.violations)}`);
  await shot(page, `${compact ? 'mobile' : 'desktop'}-r183-${state}-${mode}.png`);
}

async function desktopSuite() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(`desktop pageerror: ${error.stack ?? error.message}`));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(`desktop console.error: ${msg.text()}`); });
  page.setDefaultTimeout(8000);
  await page.goto(url);
  await page.evaluate(() => { window.fixture.setLayout({ compact: false, platform: 'web' }); window.fixture.setTheme('light'); });

  await check('R183 桌面1280: 主聊天区待处理多选长卡收轻为苹果风紧凑摘要（surface1/1px/14px/11×13、高度≤84、仅一个 accent 去问答处理药丸）', async () => {
    await page.evaluate(() => window.fixture.setTheme('light'));
    await seedTimeline(page, [{ input: multiInput() }]);
    await assertPendingVisual(page, { title: '选择要写入日报的内容', subtitle: '待确认 · 多选 8 项', mode: 'light', compact: false });
    const pageInfo = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    assert.ok(pageInfo.sw <= pageInfo.iw + 1, `桌面页面不得横向溢出: ${JSON.stringify(pageInfo)}`);
    await shot(page, 'desktop-r183-pending-multi-light.png');
  });

  await check('R183 桌面1280: 50 项长列表零内部 ScrollView/零「下方还有内容」，摘要保持单卡紧凑不裁切', async () => {
    const input = { ...makePlainChoicesInput(50), title: '50 项长列表只留摘要' };
    await seedTimeline(page, [{ input }]);
    const m = await assertPendingVisual(page, { title: '50 项长列表只留摘要', subtitle: '待确认 · 多选 50 项', mode: 'light' });
    assert.ok(m.rect.height <= 64, `50 项摘要仍为一行标题+一行副信息高度: ${m.rect.height}`);
    assert.equal(await card(page).locator('[data-testid^="choice-scroll-"], [data-testid^="choice-more-slot-"]').count(), 0);
    assert.equal(await card(page).getByText('下方还有内容', { exact: true }).count(), 0);
    assert.equal(await card(page).getByRole('checkbox').count(), 0);
  });

  await check('R183 桌面1280: 单选显示「待确认 · 单选 3 项」、文字问答显示「待回答 · 文字问答」，文字模式也无输入框且药丸不灰', async () => {
    await page.evaluate(() => window.fixture.setTheme('light'));
    await seedTimeline(page, [{ input: singleInput() }]);
    await assertPendingVisual(page, { title: '请拍板今晚发布方案', subtitle: '待确认 · 单选 3 项', mode: 'light' });
    await seedTimeline(page, [{ input: textInput() }]);
    await assertPendingVisual(page, { title: '今天优先推进什么？', subtitle: '待回答 · 文字问答', mode: 'light' });
    assert.equal(await card(page).locator('textarea, input').count(), 0, '文字问答在主聊天区没有回答输入框');
    assert.equal(await card(page).getByRole('textbox').count(), 0);
  });

  await check('R183 桌面1280: 点击「去问答处理 →」经真实 openScreen 闭包打开问答专注页，页内完整 ChoiceCardSurface（8 复选框/备注输入/可勾选）零回归', async () => {
    const input = multiInput({ title: '请确认今晚发布清单' });
    await seedWithFocus(page, input, { mode: 'light', compact: false });
    await assertPendingVisual(page, { title: '请确认今晚发布清单', subtitle: '待确认 · 多选 8 项', mode: 'light', compact: false });
    await actionButton(card(page), '去问答处理 →').click();
    await focusHost(page).waitFor({ state: 'visible' });
    await focusScreen(page).waitFor({ state: 'visible' });
    const calls = await page.evaluate(() => window.fixture.openScreenCalls.slice());
    assert.deepEqual(calls, [{ screenId: QA_SCREEN, params: { agentId: 'a1' } }], '一次点击只触发一次官方 openScreen 并携带当前 agentId');
    const focusCard = page.locator('[data-testid="qa-focus-card-c-1"]');
    await focusCard.waitFor({ state: 'visible' });
    assert.equal(await focusCard.getByRole('checkbox').count(), 8, '问答专注页保留完整 8 项复选框');
    const note = focusCard.getByRole('textbox', { name: '补充说明', exact: true });
    assert.ok(await note.isVisible(), '问答专注页保留完整备注输入框');
    assert.equal(await note.getAttribute('placeholder'), '补充你的发布理由');
    const first = focusCard.getByRole('checkbox', { name: '更新新成员本地开发环境配置文档', exact: true });
    assert.equal(await first.getAttribute('aria-checked'), 'false');
    await first.click();
    assert.equal(await first.getAttribute('aria-checked'), 'true', '专注页完整表单仍可真实勾选草稿');
    await note.fill('专注页备注草稿仍正常输入');
    assert.equal(await note.inputValue(), '专注页备注草稿仍正常输入');
    await shot(page, 'desktop-r183-focus-opened.png');
    assert.equal(await page.evaluate(() => window.fixture.submitCalls.filter(c => c.action === 'submit').length), 0, '时间线药丸与草稿操作绝不偷发提交');
    await page.locator('[data-testid="plugin-surface-close"]').click();
    await page.locator('[data-testid="qa-v3-main"]').waitFor({ state: 'visible' });
    await assertPendingVisual(page, { title: '请确认今晚发布清单', subtitle: '待确认 · 多选 8 项', mode: 'light', compact: false });
  });

  await check('R183 桌面1280: send_failed 显示浅红「发送失败 · 点右侧重试」+「去重试 →」药丸，点击直达问答专注页可编辑重试，零旧式摘要/提交按钮', async () => {
    const input = multiInput({ title: '发送失败的发布清单' });
    const failed = {
      action: 'send_selected', selectedIds: ['r1', 'r2'], note: '失败前填写的说明',
      messageId: 'session-workbench:choices:a1:c-1', submittedAt: Date.now() - 500, sendFailed: true, delivery: 'failed',
    };
    await seedWithFocus(page, input, { mode: 'light', compact: false, cardOpts: { submission: failed } });
    const m = await assertPendingVisual(page, { title: '发送失败的发布清单', subtitle: '发送失败 · 点右侧重试', action: '去重试 →', mode: 'light', compact: false, danger: true });
    assert.ok(!m.text.includes('失败前填写的说明'));
    assert.ok(!m.text.includes('发送所选'));
    assert.ok(!m.text.includes('失败前'));
    await shot(page, 'desktop-r183-send-failed-light.png');
    await actionButton(card(page), '去重试 →').click();
    await focusHost(page).waitFor({ state: 'visible' });
    await focusScreen(page).waitFor({ state: 'visible' });
    const calls = await page.evaluate(() => window.fixture.openScreenCalls.slice());
    assert.deepEqual(calls, [{ screenId: QA_SCREEN, params: { agentId: 'a1' } }]);
    const focusCard = page.locator('[data-testid="qa-focus-card-c-1"]');
    await focusCard.waitFor({ state: 'visible' });
    assert.ok(await focusCard.getByRole('textbox', { name: '补充说明', exact: true }).isVisible(), 'send_failed 在专注页保持可编辑重试表单');
    assert.equal(await focusCard.getByRole('checkbox').count(), 8);
    assert.equal(await page.evaluate(() => window.fixture.submitCalls.filter(c => c.action === 'submit').length), 0, '去重试只打开问答专注页，不自动重发');
    await page.locator('[data-testid="plugin-surface-close"]').click();
    await page.locator('[data-testid="qa-v3-main"]').waitFor({ state: 'visible' });
  });

  await check('R183/R204 桌面1280: 终态 submitted/resolved/expired 默认仍为单行浅灰回执条（surface1 轻框、36~44px、仅唯一展开开关、零滚动零输入零详情）', async () => {
    await page.evaluate(() => window.fixture.setTheme('light'));
    const submittedInput = multiInput({ title: '已提交的多选卡' });
    const withdrawnInput = singleInput('已撤回的单选卡');
    const expiredInput = textInput('已过期的文字问答');
    const now = Date.now();
    await seedTimeline(page, [
      { input: submittedInput, opts: { cardId: 'c-submitted', submission: { action: 'send_selected', selectedIds: ['r1', 'r2'], note: '备注不占回执', messageId: 'm-submitted', submittedAt: now - 200, sendFailed: false, delivery: 'sent' } } },
      { input: withdrawnInput, opts: { cardId: 'c-withdrawn', resolved: { at: now - 1000, reason: 'withdrawn' } } },
      { input: expiredInput, opts: { cardId: 'c-expired', expiresAt: now - 2000 } },
    ]);
    assert.equal(await cards(page).count(), 3);
    await assertReceipt(page.locator('[data-testid^="choice-card-"]').filter({ hasText: '✓ 已提交：' }).first(), '✓ 已提交：完成订单导出接口性能优化、修复移动端列表底部裁切问题');
    await assertReceipt(page.locator('[data-testid^="choice-card-"]').filter({ hasText: '已撤回' }).first(), '已撤回');
    await assertReceipt(page.locator('[data-testid^="choice-card-"]').filter({ hasText: '已过期' }).first(), '已过期');
    const heights = await cards(page).evaluateAll(els => els.map(el => el.getBoundingClientRect().height));
    assert.ok(heights.every(h => h >= 35.5 && h <= 44.5), `桌面终态高度均应约 36px: ${JSON.stringify(heights)}`);
    const allText = await page.locator('[data-testid="timeline-host"]').innerText();
    assert.ok(!allText.includes('备注不占回执'));
    assert.ok(!allText.includes('方案 A：今晚灰度发布'));
    assert.equal(await page.locator('[data-testid="timeline-host"] [data-testid^="choice-timeline-receipt-toggle-"]').count(), 3);
    assert.equal(await page.locator('[data-testid="timeline-host"] [data-testid^="choice-timeline-receipt-detail-"]').count(), 0);
    assert.equal(await page.locator('[data-testid="timeline-host"] [data-testid^="choice-timeline-action-"]').count(), 0);
    await shot(page, 'desktop-r183-receipts-light.png');
  });

  await check('R204 桌面 Edge：已答确认卡片点击展开完整只读回看（标题/提示/分组全部选项/选中与推荐/多行长标识/备注原文/动作与时间），再次点击收起，零输入零横向溢出', async () => {
    await page.evaluate(() => window.fixture.setTheme('light'));
    const LONG = 'super_long_identifier_segment_without_any_break_opportunity_0123456789abcdefghijklmnopqrstuvwxyz';
    const note = `第一段补充理由\n第二段包含超长标识 ${LONG}\n第三段保持原文`;
    const richInput = {
      title: '发布窗口终审确认',
      hint: '请确认后提交；完整提示只在展开详情回看',
      mode: 'multi',
      allowNote: true,
      groups: [{ id: 'tonight', label: '今晚窗口' }, { id: 'tomorrow', label: '明日窗口' }],
      items: [
        { id: 'opt-a', label: '今晚 22:00 灰度', description: `第一行说明\n第二行超长标识 ${LONG}`, recommended: true, groupId: 'tonight' },
        { id: 'opt-b', label: '今晚 23:00 回滚', description: '保留回滚窗口', groupId: 'tonight' },
        { id: 'opt-c', label: '明早 10:00 全量', description: '次日全量发布说明', groupId: 'tomorrow' },
        { id: 'opt-d', label: '未分组补充项', description: '未分组项说明' },
      ],
      actions: [
        { id: 'confirm', label: '确认发布', kind: 'primary', submitsSelections: true },
        { id: 'hold', label: '暂缓发布', kind: 'secondary', submitsSelections: false },
      ],
    };
    const now = Date.now();
    await seedTimeline(page, [{
      input: richInput,
      opts: { cardId: 'c-r204-expand', submission: { action: 'confirm', selectedIds: ['opt-a', 'opt-c'], note, messageId: 'm-r204-expand', submittedAt: now - 200, sendFailed: false, delivery: 'sent' } },
    }]);
    const root = card(page);
    await root.waitFor({ state: 'visible' });
    const collapsed = await inspectCard(root);
    assert.equal(collapsed.text.trim(), '✓ 已提交：今晚 22:00 灰度、明早 10:00 全量');
    assert.ok(!collapsed.text.includes(note));
    assert.equal(collapsed.counts.receiptDetails, 0);
    assert.equal(collapsed.receiptToggle.expanded, 'false');
    const toggle = root.locator('[data-testid^="choice-timeline-receipt-toggle-"]');
    await toggle.click();
    await root.locator('[data-testid^="choice-timeline-receipt-detail-"]').waitFor({ state: 'visible' });
    const expanded = await root.evaluate(el => {
      const toggle = el.querySelector('[data-testid^="choice-timeline-receipt-toggle-"]');
      const detail = el.querySelector('[data-testid^="choice-timeline-receipt-detail-"]');
      const noteNode = el.querySelector('[data-testid^="choice-receipt-note-"]');
      const desc = el.querySelector('[data-testid="choice-receipt-description-opt-a"]');
      const selected = [...el.querySelectorAll('[data-testid^="choice-receipt-selected-"]')].map(n => n.getAttribute('data-testid'));
      const recommended = el.querySelector('[data-testid^="choice-receipt-recommended-"]');
      const rect = el.getBoundingClientRect();
      return {
        expanded: toggle?.getAttribute('aria-expanded'),
        toggleRole: toggle?.getAttribute('role'),
        toggleHeight: toggle?.getBoundingClientRect().height,
        detailText: detail?.innerText ?? '',
        detailScrollWidth: detail?.scrollWidth ?? 0,
        detailClientWidth: detail?.clientWidth ?? 0,
        rootScrollWidth: el.scrollWidth,
        rootClientWidth: el.clientWidth,
        rootHeight: rect.height,
        docScrollWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
        inputs: detail?.querySelectorAll('input,textarea,select,[contenteditable="true"]').length ?? -1,
        buttonsInsideDetail: detail?.querySelectorAll('[role="button"],button').length ?? -1,
        selected,
        recommended: recommended?.innerText?.trim() ?? '',
        descOverflowWrap: desc ? getComputedStyle(desc).overflowWrap : '',
        descWhiteSpace: desc ? getComputedStyle(desc).whiteSpace : '',
        noteText: noteNode?.innerText ?? '',
        footerText: el.querySelector('[data-testid^="choice-receipt-footer-"]')?.innerText ?? '',
        cardText: el.innerText,
      };
    });
    assert.equal(expanded.expanded, 'true');
    assert.equal(expanded.toggleRole, 'button');
    assert.ok(expanded.toggleHeight >= 35.5, `桌面 toggle 触控高度须≥36: ${expanded.toggleHeight}`);
    for (const token of [
      '发布窗口终审确认', '请确认后提交；完整提示只在展开详情回看',
      '今晚窗口', '明日窗口', '今晚 22:00 灰度', '今晚 23:00 回滚', '明早 10:00 全量', '未分组补充项',
      '第一行说明\n第二行超长标识 ' + LONG, '保留回滚窗口', '次日全量发布说明', '未分组项说明', '推荐', note,
    ]) {
      assert.ok(expanded.detailText.includes(token), `展开详情缺 ${JSON.stringify(token.slice(0, 40))}: ${expanded.detailText.slice(0, 900)}`);
    }
    const order = ['今晚窗口', '今晚 22:00 灰度', '今晚 23:00 回滚', '明日窗口', '明早 10:00 全量', '未分组补充项'].map(token => expanded.detailText.indexOf(token));
    assert.ok(order.every(index => index >= 0) && [...order].sort((a, b) => a - b).join(',') === order.join(','), `分组顺序不符: ${order}`);
    assert.deepEqual(expanded.selected, ['choice-receipt-selected-opt-a', 'choice-receipt-selected-opt-c']);
    assert.equal(expanded.recommended, '推荐');
    assert.equal(expanded.noteText, note);
    assert.equal(expanded.descOverflowWrap, 'anywhere');
    assert.notEqual(expanded.descWhiteSpace, 'nowrap');
    assert.ok(expanded.descWhiteSpace === 'normal' || expanded.descWhiteSpace === 'pre-wrap' || expanded.descWhiteSpace === 'pre-line', `说明自然多行: ${expanded.descWhiteSpace}`);
    assert.equal(expanded.inputs, 0, '只读回看零输入控件');
    assert.equal(expanded.buttonsInsideDetail, 0, '详情内部零额外按钮');
    assert.ok(expanded.detailScrollWidth <= expanded.detailClientWidth + 1, `详情横向不得溢出: ${expanded.detailScrollWidth}/${expanded.detailClientWidth}`);
    assert.ok(expanded.rootScrollWidth <= expanded.rootClientWidth + 1, `卡片横向不得溢出: ${expanded.rootScrollWidth}/${expanded.rootClientWidth}`);
    assert.ok(expanded.docScrollWidth <= expanded.viewportWidth + 1, `页面横向不得溢出: ${expanded.docScrollWidth}/${expanded.viewportWidth}`);
    assert.ok(expanded.rootHeight > 44.5, '展开后高度自然增长');
    assert.ok(expanded.footerText.includes('确认发布') && expanded.footerText.includes('提交时间'));
    const contrast = await page.evaluate(scanReadability, { mutedRgb: hexToRgb(lightTheme.colors.foregroundMuted), roots: ['[data-testid^="choice-card-"]'] });
    assert.deepEqual(contrast.violations, [], `展开详情可读性违规: ${JSON.stringify(contrast.violations)}`);
    await shot(page, 'desktop-r204-receipt-expanded-light.png');
    await toggle.click();
    await root.locator('[data-testid^="choice-timeline-receipt-detail-"]').waitFor({ state: 'detached' });
    const recollapsed = await inspectCard(root);
    assert.equal(recollapsed.text.trim(), '✓ 已提交：今晚 22:00 灰度、明早 10:00 全量');
    assert.equal(recollapsed.receiptToggle.expanded, 'false');
    assert.ok(!recollapsed.text.includes(note));
    assert.ok(recollapsed.rect.height >= 35.5 && recollapsed.rect.height <= 44.5, `收起后恢复紧凑: ${recollapsed.rect.height}`);
    assert.equal(await page.evaluate(() => window.fixture.qaImageCalls.length), 0, '回看零额外图片 RPC');
  });

  await check('R183 桌面1280: archived 会话归档收为单行「会话已归档」回执条，不占半屏无按钮', async () => {
    await page.evaluate(() => window.fixture.setTheme('light'));
    await seedTimeline(page, [{ input: multiInput({ title: '归档会话里的卡片' }) }], { archived: true });
    await assertReceipt(card(page), '会话已归档');
    await page.evaluate(() => window.fixture.setArchived('a1', false));
  });

  await check('R183 桌面1280: sending 在途只显示「发送中…」紧凑摘要，不显示已提交/发送失败/旧式提交重试按钮', async () => {
    await page.evaluate(() => window.fixture.setTheme('light'));
    const input = multiInput({ title: '正在回传的发布清单' });
    await seedTimeline(page, [{
      input,
      opts: {
        cardId: 'c-sending',
        submission: { action: 'send_selected', selectedIds: ['r1'], note: '在途备注', messageId: 'm-sending', submittedAt: Date.now() - 300, sendFailed: false, delivery: 'pending' },
      },
    }]);
    const m = await inspectCard(page);
    assert.ok(m.text.includes('正在回传的发布清单'));
    assert.ok(m.text.includes('发送中…'));
    assert.ok(!m.text.includes('✓ 已提交'));
    assert.ok(!m.text.includes('发送失败'));
    assert.ok(!m.text.includes('发送所选'));
    assert.ok(!m.text.includes('在途备注'));
    assert.equal(m.counts.receipts, 0);
    assert.equal(m.counts.scroll, 0);
    assert.equal(m.counts.inputs, 0);
    assert.equal(m.counts.choices, 0);
    assert.equal(m.counts.buttons, 1);
    assert.equal(m.button.backgroundColor, rgb(lightTheme.colors.accent));
    assert.equal(m.button.opacity, '1');
    assert.equal(m.subtitle.color, rgb(lightTheme.colors.foregroundMuted), '发送中…不得再用 accent 作前景色，改用中性高对比宿主令牌');
    assert.ok(contrastRatio(m.subtitle.color, m.style.backgroundColor) >= 4.5, '发送中副信息对比度须≥4.5:1');
    assert.ok(m.rect.height <= 84);
    assert.equal(await actionButton(card(page), '重试').count(), 0);
    assert.equal(await actionButton(card(page), '发送所选').count(), 0);
  });

  await check('R183 桌面1280: metadata 实时广播——pending 摘要可即时变为 send_failed 警示态并再收敛为已提交回执', async () => {
    const input = multiInput({ title: '实时同步状态的卡片' });
    await seedTimeline(page, [{ input, opts: { cardId: 'c-live' } }]);
    await assertPendingVisual(page, { title: '实时同步状态的卡片', subtitle: '待确认 · 多选 8 项', mode: 'light' });
    await page.evaluate(key => {
      const f = window.fixture;
      const doc = structuredClone(f.cardDoc('a1'));
      doc.cards['c-live'].submission = { action: 'send_selected', selectedIds: ['r1'], note: '说明', messageId: 'm-live', submittedAt: Date.now(), sendFailed: true, delivery: 'failed' };
      f.setAgentMetadata('a1', { [key]: doc });
    }, CHOICES_KEY);
    await page.waitForFunction(() => document.querySelector('[data-testid^="choice-card-"]')?.innerText.includes('发送失败 · 点右侧重试'));
    await assertPendingVisual(page, { title: '实时同步状态的卡片', subtitle: '发送失败 · 点右侧重试', action: '去重试 →', mode: 'light', danger: true });
    await page.evaluate(key => {
      const f = window.fixture;
      const doc = structuredClone(f.cardDoc('a1'));
      doc.cards['c-live'].submission = { ...doc.cards['c-live'].submission, sendFailed: false, delivery: 'sent' };
      f.setAgentMetadata('a1', { [key]: doc });
    }, CHOICES_KEY);
    await page.waitForFunction(() => document.querySelector('[data-testid^="choice-card-"]')?.innerText.includes('✓ 已提交：'));
    await assertReceipt(card(page), '✓ 已提交：完成订单导出接口性能优化');
  });

  // 浅/深主题可读性：覆盖待处理多选/单选/文字、发送失败、发送中在途、已提交、已撤回、已过期、已归档。
  for (const mode of ['light', 'dark']) {
    for (const [state, setup] of [
      ['pending-multi', async () => { await seedTimeline(page, [{ input: multiInput({ title: '可读性：待处理多选' }) }]); }],
      ['pending-single', async () => { await seedTimeline(page, [{ input: singleInput('可读性：待处理单选') }]); }],
      ['pending-text', async () => { await seedTimeline(page, [{ input: textInput('可读性：待回答文字') }]); }],
      ['send-failed', async () => { await seedTimeline(page, [{ input: multiInput({ title: '可读性：发送失败' }), opts: { submission: { action: 'send_selected', selectedIds: ['r1'], messageId: 'm-read-fail', submittedAt: Date.now() - 100, sendFailed: true, delivery: 'failed' } } }]); }],
      ['sending', async () => { await seedTimeline(page, [{ input: multiInput({ title: '可读性：发送中' }), opts: { cardId: 'c-read-sending', submission: { action: 'send_selected', selectedIds: ['r1'], messageId: 'm-read-sending', submittedAt: Date.now() - 200, sendFailed: false, delivery: 'pending' } } }]); }],
      ['submitted', async () => { await seedTimeline(page, [{ input: multiInput({ title: '可读性：已提交' }), opts: { submission: { action: 'send_selected', selectedIds: ['r1'], messageId: 'm-read-sent', submittedAt: Date.now() - 100, sendFailed: false, delivery: 'sent' } } }]); }],
      ['resolved', async () => { await seedTimeline(page, [{ input: multiInput({ title: '可读性：已撤回' }), opts: { resolved: { at: Date.now() - 100, reason: 'withdrawn' } } }]); }],
      ['expired', async () => { await seedTimeline(page, [{ input: multiInput({ title: '可读性：已过期' }), opts: { expiresAt: Date.now() - 1000 } }]); }],
      ['archived', async () => { await seedTimeline(page, [{ input: multiInput({ title: '可读性：已归档' }) }], { archived: true }); }],
    ]) {
      await check(`R183 桌面1280 可读性 ${state}/${mode}: 紧凑摘要/回执可见文字对比度达标（正文≥4.5 次要≥3）`, async () => {
        await page.evaluate(m => window.fixture.setTheme(m), mode);
        await setup();
        if (state === 'pending-multi') await assertPendingVisual(page, { title: '可读性：待处理多选', subtitle: '待确认 · 多选 8 项', mode });
        if (state === 'pending-single') await assertPendingVisual(page, { title: '可读性：待处理单选', subtitle: '待确认 · 单选 3 项', mode });
        if (state === 'pending-text') await assertPendingVisual(page, { title: '可读性：待回答文字', subtitle: '待回答 · 文字问答', mode });
        if (state === 'send-failed') await assertPendingVisual(page, { title: '可读性：发送失败', subtitle: '发送失败 · 点右侧重试', action: '去重试 →', mode, danger: true });
        if (state === 'sending') await assertPendingVisual(page, { title: '可读性：发送中', subtitle: '发送中…', mode });
        if (state === 'submitted') await assertReceipt(page, '✓ 已提交：完成订单导出接口性能优化', { mode });
        if (state === 'resolved') await assertReceipt(page, '已撤回', { mode });
        if (state === 'expired') await assertReceipt(page, '已过期', { mode });
        if (state === 'archived') await assertReceipt(page, '会话已归档', { mode });
        await assertReadable(page, state, mode, false);
        if (state === 'archived') await page.evaluate(() => window.fixture.setArchived('a1', false));
      });
    }
  }

  await check('R183 桌面1280: 全程零 pageerror / console.error', async () => {
    assert.deepEqual(errors, []);
  });
  await context.close();
}

async function mobileSuite() {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(`mobile pageerror: ${error.stack ?? error.message}`));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(`mobile console.error: ${msg.text()}`); });
  page.setDefaultTimeout(8000);
  await page.goto(url);
  await page.evaluate(() => { window.fixture.setLayout({ compact: true, platform: 'ios' }); window.fixture.setTheme('light'); });

  await check('R183 手机390: 主聊天区待处理多选收轻为紧凑摘要，药丸触控高度 36px/圆角999/accent 底色 opacity 1，无内部滚动/输入框/选项清单/横溢', async () => {
    await page.evaluate(() => window.fixture.setTheme('light'));
    await seedTimeline(page, [{ input: multiInput({ title: '手机上也要轻巧的确认卡' }) }]);
    const m = await assertPendingVisual(page, { title: '手机上也要轻巧的确认卡', subtitle: '待确认 · 多选 8 项', mode: 'light', compact: true });
    assert.ok(m.rect.height <= 84, `手机紧凑摘要高度: ${m.rect.height}`);
    const metrics = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, bodySw: document.body.scrollWidth }));
    assert.ok(metrics.sw <= metrics.iw + 1 && metrics.bodySw <= metrics.iw + 1, `手机不得横向溢出: ${JSON.stringify(metrics)}`);
    await shot(page, 'mobile-r183-pending-multi-light.png');
  });

  await check('R183 手机390: 50 项长列表摘要仍单屏紧凑零内部滚动；单选/文字问答副信息正确且文字模式零输入框', async () => {
    await seedTimeline(page, [{ input: { ...makePlainChoicesInput(50), title: '手机 50 项也只留摘要' } }]);
    await assertPendingVisual(page, { title: '手机 50 项也只留摘要', subtitle: '待确认 · 多选 50 项', mode: 'light', compact: true });
    await seedTimeline(page, [{ input: singleInput('手机单选：选择发布方案') }]);
    await assertPendingVisual(page, { title: '手机单选：选择发布方案', subtitle: '待确认 · 单选 3 项', mode: 'light', compact: true });
    await seedTimeline(page, [{ input: textInput('手机文字问答：今天先做什么？') }]);
    await assertPendingVisual(page, { title: '手机文字问答：今天先做什么？', subtitle: '待回答 · 文字问答', mode: 'light', compact: true });
    assert.equal(await card(page).locator('textarea, input').count(), 0);
  });

  await check('R183 手机390: 真实点按「去问答处理 →」经 openScreen 打开问答专注页，页内完整 ChoiceCardSurface 选项/备注表单可用且无横溢', async () => {
    const input = multiInput({ title: '手机请确认今晚发布清单' });
    await seedWithFocus(page, input, { mode: 'light', compact: true });
    await assertPendingVisual(page, { title: '手机请确认今晚发布清单', subtitle: '待确认 · 多选 8 项', mode: 'light', compact: true });
    await actionButton(card(page), '去问答处理 →').tap();
    await focusHost(page).waitFor({ state: 'visible' });
    await focusScreen(page).waitFor({ state: 'visible' });
    const calls = await page.evaluate(() => window.fixture.openScreenCalls.slice());
    assert.deepEqual(calls, [{ screenId: QA_SCREEN, params: { agentId: 'a1' } }]);
    const focusCard = page.locator('[data-testid="qa-focus-card-c-1"]');
    await focusCard.waitFor({ state: 'visible' });
    assert.equal(await focusCard.getByRole('checkbox').count(), 8, '手机专注页仍展示完整 8 项复选框');
    const note = focusCard.getByRole('textbox', { name: '补充说明', exact: true });
    assert.ok(await note.isVisible(), '手机专注页仍保留备注输入框');
    const first = focusCard.getByRole('checkbox', { name: '更新新成员本地开发环境配置文档', exact: true });
    await first.tap();
    assert.equal(await first.getAttribute('aria-checked'), 'true');
    const focusMetrics = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    assert.ok(focusMetrics.sw <= focusMetrics.iw + 1, `专注页不得横向溢出: ${JSON.stringify(focusMetrics)}`);
    await shot(page, 'mobile-r183-focus-opened.png');
    await page.locator('[data-testid="plugin-surface-close"]').tap();
    await page.locator('[data-testid="qa-v3-main"]').waitFor({ state: 'visible' });
  });

  await check('R183 手机390: send_failed 浅红警示副信息 + 高 36px「去重试 →」药丸点按直达专注页可编辑重试，零旧式灰块', async () => {
    const input = textInput('手机发送失败的文字问答');
    const failed = { action: 'submit', selectedIds: [], note: '失败前输入的回答', messageId: 'session-workbench:choices:a1:c-1', submittedAt: Date.now() - 500, sendFailed: true, delivery: 'failed' };
    await seedWithFocus(page, input, { mode: 'light', compact: true, cardOpts: { submission: failed } });
    const m = await assertPendingVisual(page, { title: '手机发送失败的文字问答', subtitle: '发送失败 · 点右侧重试', action: '去重试 →', mode: 'light', compact: true, danger: true });
    assert.ok(!m.text.includes('失败前输入的回答'));
    await shot(page, 'mobile-r183-send-failed-light.png');
    await actionButton(card(page), '去重试 →').tap();
    await focusHost(page).waitFor({ state: 'visible' });
    await focusScreen(page).waitFor({ state: 'visible' });
    const calls = await page.evaluate(() => window.fixture.openScreenCalls.slice());
    assert.deepEqual(calls, [{ screenId: QA_SCREEN, params: { agentId: 'a1' } }]);
    const focusCard = page.locator('[data-testid="qa-focus-card-c-1"]');
    await focusCard.waitFor({ state: 'visible' });
    assert.ok(await focusCard.getByRole('textbox', { name: '回答内容', exact: true }).isVisible(), '文字问答失败后专注页仍保留可编辑回答输入框');
    await page.locator('[data-testid="plugin-surface-close"]').tap();
    await page.locator('[data-testid="qa-v3-main"]').waitFor({ state: 'visible' });
  });

  await check('R183/R204 手机390: 终态 submitted/resolved/expired 默认仍为单行浅灰回执条，仅唯一展开开关、零输入零滚动零详情零横溢', async () => {
    await page.evaluate(() => window.fixture.setTheme('light'));
    const now = Date.now();
    await seedTimeline(page, [
      { input: multiInput({ title: '手机已提交卡' }), opts: { cardId: 'm-submitted', submission: { action: 'send_selected', selectedIds: ['r1', 'r2', 'r3', 'r6'], note: '长备注折叠不留痕', messageId: 'm-mobile-sent', submittedAt: now - 100, sendFailed: false, delivery: 'sent' } } },
      { input: singleInput('手机已撤回卡'), opts: { cardId: 'm-withdrawn', resolved: { at: now - 500, reason: 'withdrawn' } } },
      { input: textInput('手机已过期卡'), opts: { cardId: 'm-expired', expiresAt: now - 1000 } },
    ]);
    const expectedSubmitted = '✓ 已提交：完成订单导出接口性能优化、修复移动端列表底部裁切问题、梳理支付回调幂等校验逻辑并补充异常重试与超时边界的集成测试用例，确认压测零重复入账、排查测试环境缓存命中率波动';
    const all = cards(page);
    assert.equal(await all.count(), 3);
    for (const [i, expected] of [[0, expectedSubmitted], [1, '已撤回'], [2, '已过期']]) {
      const m = await all.nth(i).evaluate(el => ({ text: el.innerText.trim(), h: el.getBoundingClientRect().height, bg: getComputedStyle(el).backgroundColor, radius: getComputedStyle(el).borderTopLeftRadius, buttons: el.querySelectorAll('[role="button"],button').length, scroll: el.querySelectorAll('[data-testid^="choice-scroll-"]').length, inputs: el.querySelectorAll('input,textarea').length, receipt: el.querySelector('[data-testid^="choice-timeline-receipt-"]:not([data-testid^="choice-timeline-receipt-toggle-"]):not([data-testid^="choice-timeline-receipt-detail-"])') ? (() => { const r = el.querySelector('[data-testid^="choice-timeline-receipt-"]:not([data-testid^="choice-timeline-receipt-toggle-"]):not([data-testid^="choice-timeline-receipt-detail-"])'); const cs = getComputedStyle(r); const rr = r.getBoundingClientRect(); return { color: cs.color, h: rr.height, lh: parseFloat(cs.lineHeight), overflow: cs.overflow, textOverflow: cs.textOverflow, whiteSpace: cs.whiteSpace }; })() : null }));
      assert.equal(m.text, expected);
      assert.equal(m.bg, rgb(lightTheme.colors.surface1));
      assert.equal(m.radius, '14px');
      assert.ok(m.h >= 39.5 && m.h <= 44.5, `手机终态回执高度应约 40px: ${m.h}`);
      assert.equal(m.buttons, 1, '手机终态回执仅唯一展开/收起 Pressable');
      assert.equal(m.scroll, 0);
      assert.equal(m.inputs, 0);
      assert.ok(m.receipt && m.receipt.h <= m.receipt.lh + 1.5, `手机回执必须单行省略: ${JSON.stringify(m.receipt)}`);
      assert.equal(m.receipt.color, rgb(lightTheme.colors.foregroundMuted));
      assert.ok(m.receipt.whiteSpace.includes('nowrap') || m.receipt.overflow === 'hidden' || m.receipt.textOverflow === 'ellipsis');
    }
    const overflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    assert.ok(overflow.sw <= overflow.iw + 1, `手机回执不得横向溢出: ${JSON.stringify(overflow)}`);
    await shot(page, 'mobile-r183-receipts-light.png');
  });

  await check('R204 手机390 Edge：已答卡片点击展开只读完整详情（触控开关≥40、长标识多行不横溢），再次点击收起', async () => {
    await page.evaluate(() => window.fixture.setTheme('light'));
    const LONG = 'super_long_identifier_segment_without_any_break_opportunity_0123456789abcdefghijklmnopqrstuvwxyz';
    const note = `手机第一段备注\n手机第二段超长标识 ${LONG}`;
    const input = {
      title: '手机发布终审', hint: '手机端提示文案完整回看', mode: 'multi', allowNote: true,
      groups: [{ id: 'tonight', label: '今晚窗口' }],
      items: [
        { id: 'opt-a', label: '今晚灰度', description: `说明第一行\n说明第二行 ${LONG}`, recommended: true, groupId: 'tonight' },
        { id: 'opt-b', label: '今晚回滚', description: '回滚说明', groupId: 'tonight' },
      ],
      actions: [{ id: 'confirm', label: '确认发布', kind: 'primary', submitsSelections: true }],
    };
    const now = Date.now();
    await seedTimeline(page, [{ input, opts: { cardId: 'c-r204-mobile-expand', submission: { action: 'confirm', selectedIds: ['opt-a'], note, messageId: 'm-r204-mobile-expand', submittedAt: now - 50, sendFailed: false, delivery: 'sent' } } }]);
    const root = card(page);
    await root.waitFor({ state: 'visible' });
    const toggle = root.locator('[data-testid^="choice-timeline-receipt-toggle-"]');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.ok((await toggle.boundingBox()).height >= 39.5, '手机 toggle 触控高度须≥40');
    await toggle.click();
    await root.locator('[data-testid^="choice-timeline-receipt-detail-"]').waitFor({ state: 'visible' });
    const state = await root.evaluate(el => {
      const detail = el.querySelector('[data-testid^="choice-timeline-receipt-detail-"]');
      const desc = el.querySelector('[data-testid="choice-receipt-description-opt-a"]');
      return {
        expanded: el.querySelector('[data-testid^="choice-timeline-receipt-toggle-"]')?.getAttribute('aria-expanded'),
        detailText: detail?.innerText ?? '',
        detailScrollWidth: detail?.scrollWidth ?? 0,
        detailClientWidth: detail?.clientWidth ?? 0,
        rootScrollWidth: el.scrollWidth,
        rootClientWidth: el.clientWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
        descOverflowWrap: desc ? getComputedStyle(desc).overflowWrap : '',
        inputs: el.querySelectorAll('input,textarea,select,[contenteditable="true"]').length,
        selected: [...el.querySelectorAll('[data-testid^="choice-receipt-selected-"]')].map(n => n.getAttribute('data-testid')),
      };
    });
    assert.equal(state.expanded, 'true');
    for (const token of ['手机发布终审', '手机端提示文案完整回看', '今晚窗口', '今晚灰度', '今晚回滚', '说明第一行\n说明第二行 ' + LONG, '回滚说明', '推荐', note]) {
      assert.ok(state.detailText.includes(token), `手机展开缺 ${JSON.stringify(token.slice(0, 30))}`);
    }
    assert.deepEqual(state.selected, ['choice-receipt-selected-opt-a']);
    assert.equal(state.descOverflowWrap, 'anywhere');
    assert.equal(state.inputs, 0);
    assert.ok(state.detailScrollWidth <= state.detailClientWidth + 1, `手机详情不得横溢: ${state.detailScrollWidth}/${state.detailClientWidth}`);
    assert.ok(state.rootScrollWidth <= state.rootClientWidth + 1, `手机卡片不得横溢: ${state.rootScrollWidth}/${state.rootClientWidth}`);
    assert.ok(state.docScrollWidth <= state.viewportWidth + 1, `手机页面不得横溢: ${state.docScrollWidth}/${state.viewportWidth}`);
    await shot(page, 'mobile-r204-receipt-expanded-light.png');
    await toggle.click();
    await root.locator('[data-testid^="choice-timeline-receipt-detail-"]').waitFor({ state: 'detached' });
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal((await root.innerText()).trim(), '✓ 已提交：今晚灰度');
  });

  await check('R183 手机390: archived 与 sending 状态正确——归档收 40px「会话已归档」回执，在途仅「发送中…」紧凑摘要', async () => {
    await page.evaluate(() => window.fixture.setTheme('light'));
    await seedTimeline(page, [{ input: multiInput({ title: '手机归档卡' }) }], { archived: true });
    await assertReceipt(card(page), '会话已归档', { mode: 'light', compact: true });
    await page.evaluate(() => window.fixture.setArchived('a1', false));
    await seedTimeline(page, [{
      input: multiInput({ title: '手机在途卡' }),
      opts: { cardId: 'm-sending', submission: { action: 'send_selected', selectedIds: ['r1'], messageId: 'm-mobile-sending', submittedAt: Date.now() - 200, sendFailed: false, delivery: 'pending' } },
    }]);
    const m = await inspectCard(page);
    assert.ok(m.text.includes('手机在途卡') && m.text.includes('发送中…'));
    assert.ok(!m.text.includes('✓ 已提交') && !m.text.includes('发送失败'));
    assert.equal(m.counts.receipts, 0);
    assert.equal(m.counts.buttons, 1);
    assert.equal(m.button.height, 36);
    assert.equal(m.button.backgroundColor, rgb(lightTheme.colors.accent));
    assert.equal(m.subtitle.color, rgb(lightTheme.colors.foregroundMuted));
    assert.ok(contrastRatio(m.subtitle.color, m.style.backgroundColor) >= 4.5);
  });

  for (const mode of ['light', 'dark']) {
    for (const [state, setup] of [
      ['pending-multi', async () => { await seedTimeline(page, [{ input: multiInput({ title: '手机可读性待处理' }) }]); }],
      ['send-failed', async () => { await seedTimeline(page, [{ input: multiInput({ title: '手机可读性发送失败' }), opts: { submission: { action: 'send_selected', selectedIds: ['r1'], messageId: 'm-mobile-read-fail', submittedAt: Date.now() - 100, sendFailed: true, delivery: 'failed' } } }]); }],
      ['sending', async () => { await seedTimeline(page, [{ input: multiInput({ title: '手机可读性发送中' }), opts: { cardId: 'm-read-sending', submission: { action: 'send_selected', selectedIds: ['r1'], messageId: 'm-mobile-read-sending', submittedAt: Date.now() - 200, sendFailed: false, delivery: 'pending' } } }]); }],
      ['submitted', async () => { await seedTimeline(page, [{ input: multiInput({ title: '手机可读性已提交' }), opts: { submission: { action: 'send_selected', selectedIds: ['r1'], messageId: 'm-mobile-read-sent', submittedAt: Date.now() - 100, sendFailed: false, delivery: 'sent' } } }]); }],
      ['expired', async () => { await seedTimeline(page, [{ input: textInput('手机可读性已过期'), opts: { expiresAt: Date.now() - 1000 } }]); }],
    ]) {
      await check(`R183 手机390 可读性 ${state}/${mode}: 紧凑摘要/回执可见文字对比度达标（正文≥4.5 次要≥3）`, async () => {
        await page.evaluate(m => window.fixture.setTheme(m), mode);
        await setup();
        if (state === 'pending-multi') await assertPendingVisual(page, { title: '手机可读性待处理', subtitle: '待确认 · 多选 8 项', mode, compact: true });
        if (state === 'send-failed') await assertPendingVisual(page, { title: '手机可读性发送失败', subtitle: '发送失败 · 点右侧重试', action: '去重试 →', mode, compact: true, danger: true });
        if (state === 'sending') await assertPendingVisual(page, { title: '手机可读性发送中', subtitle: '发送中…', mode, compact: true });
        if (state === 'submitted') await assertReceipt(page, '✓ 已提交：完成订单导出接口性能优化', { mode, compact: true });
        if (state === 'expired') await assertReceipt(page, '已过期', { mode, compact: true });
        await assertReadable(page, state, mode, true);
      });
    }
  }

  await check('R183 手机390: 全程零 pageerror / console.error', async () => {
    assert.deepEqual(errors, []);
  });
  await context.close();
}

/**
 * R183 r2 / F-242-R183-03：choices-browser 改写时删除的 5 类保护迁移到仍在使用完整 ChoiceCardSurface 的入口。
 *  - 在途防重复点击 + 按钮定宽、提交 RPC 报错脱敏零路径泄漏、并发首写获胜仅一条消息、跨页第二页实时见已提交：
 *    走真实生产 PendingChoicesPill → PendingChoicesPanel → ChoiceCardSurface（legacy 待处理面板完整表单）。
 *  - send_failed 重试 messageId：按现行契约走真实生产 QaFocusScreen 完整表单同载荷重试（复用原 messageId）。
 * 全部真实 Edge + 真实生产组件 + tests/qa-v3-fixture.jsx 忠实宿主替身，不使用「找不到就跳过」的可选断言。
 */
async function fullFormSuite() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(`full-form pageerror: ${error.stack ?? error.message}`));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(`full-form console.error: ${msg.text()}`); });
  page.setDefaultTimeout(10000);
  const legacyPill = target => target.getByRole('button', { name: /^问答 · \d+待答$/ });
  const legacyPanel = target => target.locator('[data-testid="choices-pending-panel"]');
  const legacyCard = (target, id = 'c-1') => legacyPanel(target).locator(`[data-testid="choice-pending-card-${id}"]`);
  async function resetLegacyPage(mode = 'light') {
    await page.goto(url);
    await page.evaluate(({ mode }) => {
      const f = window.fixture;
      f.qaV3LegacyPillEnabled = true;
      f.setTheme(mode);
      f.setLayout({ compact: false, platform: 'web' });
      f.setArchived('a1', false);
    }, { mode });
  }
  async function seedLegacyCards(defs) {
    await page.evaluate(({ defs }) => {
      const f = window.fixture;
      // R191 r2：完整表单 legacy 用例同样要求干净的“无 v3 QA 文档”会话；清掉前一页面遗留的 v3 文档键。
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
      f.seedCards('a1', defs);
    }, { defs });
  }
  async function openLegacyPanel() {
    await legacyPill(page).waitFor({ state: 'visible' });
    await legacyPill(page).click();
    await legacyPanel(page).waitFor({ state: 'visible' });
    await legacyCard(page).waitFor({ state: 'visible' });
  }

  await check('R183 r2 完整表单-待处理面板: 提交在途显示「发送中…」、按钮定宽不跳变且禁用防重复点击，仅一条消息', async () => {
    await resetLegacyPage();
    await page.evaluate(() => {
      const f = window.fixture;
      f.submitCalls = [];
      f.sendCalls = [];
      f.delayNextSubmitRpc(240);
    });
    await seedLegacyCards([{ input: multiInput({ title: 'R183 r2 完整表单在途防重' }) }]);
    await openLegacyPanel();
    const cardView = legacyCard(page);
    const sendBtn = actionButton(cardView, '发送所选');
    assert.ok(await sendBtn.isVisible(), '完整表单主按钮「发送所选」可见');
    const widthBefore = (await sendBtn.boundingBox()).width;
    await sendBtn.click();
    const busyBtn = cardView.getByRole('button', { name: '发送中…', exact: true });
    await busyBtn.waitFor({ state: 'visible' });
    const widthDuring = (await busyBtn.boundingBox()).width;
    assert.ok(Math.abs(widthDuring - widthBefore) <= 1.5, `提交中按钮宽度不应跳变: ${widthBefore} -> ${widthDuring}`);
    assert.equal(await busyBtn.getAttribute('aria-disabled'), 'true', '提交中按钮禁用防重复点击');
    await busyBtn.click({ force: true });
    await page.waitForFunction(() => window.fixture.sendCalls.length === 1);
    await legacyPill(page).waitFor({ state: 'detached' });
    await page.waitForTimeout(280);
    const state = await page.evaluate(() => ({
      sends: window.fixture.sendCalls.slice(),
      submits: window.fixture.submitCalls.filter(call => call.action === 'submit').slice(),
      pendingPanel: Boolean(document.querySelector('[data-testid="choices-pending-panel"]')),
    }));
    assert.equal(state.sends.length, 1, '在途重复点击不得产生第二条消息');
    assert.equal(state.submits.length, 1, '整次提交只发出一次 choices.submit RPC');
    assert.equal(state.sends[0].activeTurnBehavior, 'queue');
    assert.equal(state.sends[0].messageId, 'session-workbench:choices:a1:c-1');
    assert.equal(state.pendingPanel, false, '成功提交后待处理面板自动关闭');
  });

  await check('R183 r2 完整表单-问答专注页: send_failed 同载荷重试沿用原 messageId（现行契约）、仅发一次并收敛为回执', async () => {
    await page.goto(url);
    await page.evaluate(() => { window.fixture.qaV3LegacyPillEnabled = false; });
    const input = multiInput({ title: 'R183 r2 专注页失败重试' });
    const failedMessageId = 'session-workbench:choices:a1:c-1';
    const failed = {
      action: 'send_selected', selectedIds: ['r1', 'r2'], note: '失败前已选两项',
      messageId: failedMessageId, submittedAt: Date.now() - 500, sendFailed: true, delivery: 'failed',
    };
    await seedWithFocus(page, input, { mode: 'light', compact: false, cardOpts: { submission: failed } });
    await actionButton(card(page), '去重试 →').click();
    await focusHost(page).waitFor({ state: 'visible' });
    await focusScreen(page).waitFor({ state: 'visible' });
    const focusCard = page.locator('[data-testid="qa-focus-card-c-1"]');
    await focusCard.waitFor({ state: 'visible' });
    assert.equal(await focusCard.getByRole('textbox', { name: '补充说明', exact: true }).isVisible(), true, '专注页失败卡保持完整可编辑表单');
    const send = page.locator('[data-testid="qa-followup-send"]');
    await send.waitFor({ state: 'visible' });
    assert.equal(await send.isDisabled(), false, '失败卡保留的已选草稿使底栏发送可用');
    await send.click();
    await page.waitForFunction(() => window.fixture.qaV3BatchSends.length === 1);
    // R184 (merged v0.8.9): successful retry consumes the only remaining unfinished item, so the curated focus page
    // immediately returns to main chat (R184 all-answered auto-return) while the same-id receipt converges in metadata.
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}')['session-workbench-choices']?.cards?.['c-1']?.submission?.delivery === 'sent');
    await page.waitForFunction(() => document.querySelector('[data-testid="qa-v3-screen-host"]')?.getAttribute('data-screen') !== 'session-workbench-qa-focus').catch(() => {});
    const state = await page.evaluate(() => ({
      sends: window.fixture.qaV3BatchSends.slice(),
      actions: window.fixture.qaV3Calls.map(call => call.input.action),
      meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'),
      focusText: document.querySelector('[data-testid="qa-focus-screen"]')?.innerText ?? '',
      mainText: document.querySelector('[data-testid="qa-v3-main"]')?.innerText ?? '',
      mainVisible: Boolean(document.querySelector('[data-testid="qa-v3-main"]')),
      activeScreen: document.querySelector('[data-testid="qa-v3-screen-host"]')?.getAttribute('data-screen') ?? null,
    }));
    assert.equal(state.sends.length, 1, '失败重试只真实发送一次 submit_batch');
    assert.equal(state.actions.filter(action => action === 'submit_batch').length, 1);
    assert.equal(state.sends[0].messageId, failedMessageId, '同载荷 send_failed 重试沿用原失败 messageId（现行契约）');
    assert.ok(state.sends[0].text.includes(failedMessageId), '重试回传正文内的 messageId 同样保持原值');
    assert.equal(state.meta['session-workbench-choices'].cards['c-1'].submission.delivery, 'sent');
    assert.equal(state.meta['session-workbench-choices'].cards['c-1'].submission.sendFailed, false);
    assert.equal(state.meta['session-workbench-choices'].cards['c-1'].submission.note, '失败前已选两项', '原失败草稿备注随同载荷重试保留');
    assert.notEqual(state.activeScreen, 'session-workbench-qa-focus', '唯一未完成项重试成功后 R184 自动返回主聊天');
    assert.equal(state.mainVisible, true, '主聊天保持可见');
    assert.ok(state.mainText.includes('已提交'), `主聊天时间线收敛为已提交回执（实际: ${state.mainText.slice(0, 240)}）`);
    await shot(page, 'desktop-r183-r2-fullform-retry-receipt.png');
  });

  await check('R183 r2 完整表单-待处理面板: 提交 RPC 报错经 formatDisplayError 脱敏展示且零路径/用户名/文件名泄漏', async () => {
    await resetLegacyPage();
    await page.evaluate(() => {
      window.fixture.failNextSubmitRpc("EACCES: permission denied, open 'C:\\Users\\Alice\\Private Dir\\secret.json'");
    });
    await seedLegacyCards([{ input: multiInput({ title: 'R183 r2 完整表单报错脱敏' }) }]);
    await openLegacyPanel();
    const cardView = legacyCard(page);
    await actionButton(cardView, '发送所选').click();
    await cardView.getByText(/权限不足，无法读取此文件/).waitFor({ state: 'visible' });
    const cardText = await cardView.innerText();
    for (const leaked of ['C:\\Users', 'Alice', 'Private Dir', 'secret.json', 'EACCES']) {
      assert.ok(!cardText.includes(leaked), `错误展示不得泄漏 ${leaked}: ${cardText}`);
    }
    const sends = await page.evaluate(() => window.fixture.sendCalls.length);
    assert.equal(sends, 0, 'RPC 拒绝先于发送，零消息泄漏或误发');
    await shot(page, 'desktop-r183-r2-fullform-error-sanitized.png');
  });

  await check('R183 r3 完整表单-双页并发: 两真实 Edge 页各自完整表单选不同选项并用可控延迟重叠提交，仅先写入者生效、只外发一条消息、两页收敛同一回执', async () => {
    const raceInput = {
      title: 'R183 r3 双页并发首写',
      hint: '两个真实页面各自在待处理面板完整表单选择不同选项后真实点击提交',
      mode: 'multi',
      allowNote: false,
      items: [
        { id: 'opt-1', label: '选项一：今天发布' },
        { id: 'opt-2', label: '选项二：明天发布' },
      ],
      actions: [{ id: 'send_selected', label: '发送所选', kind: 'primary', submitsSelections: true }],
    };
    await resetLegacyPage();
    await seedLegacyCards([{ input: raceInput }]);
    await page.evaluate(({ input }) => {
      const f = window.fixture;
      f.mountTimeline([f.toolCallItem('antigravity', input)]);
    }, { input: raceInput });
    await openLegacyPanel();
    const p1Card = legacyCard(page);
    const p1Choice = p1Card.getByRole('checkbox', { name: '选项一：今天发布', exact: true });
    await p1Choice.click();
    assert.equal(await p1Choice.getAttribute('aria-checked'), 'true', '第一页在真实完整表单选择选项一');
    const page2 = await context.newPage();
    page2.on('pageerror', error => errors.push(`full-form r3 race page2 pageerror: ${error.stack ?? error.message}`));
    page2.on('console', msg => { if (msg.type() === 'error') errors.push(`full-form r3 race page2 console.error: ${msg.text()}`); });
    page2.setDefaultTimeout(10000);
    await page2.goto(url);
    await page2.evaluate(({ input }) => {
      const f = window.fixture;
      f.qaV3LegacyPillEnabled = true;
      f.setTheme('light');
      f.setLayout({ compact: false, platform: 'web' });
      f.setArchived('a1', false);
      f.mountTimeline([f.toolCallItem('antigravity', input)]);
    }, { input: raceInput });
    await legacyPill(page2).waitFor({ state: 'visible' });
    await legacyPill(page2).click();
    await legacyPanel(page2).waitFor({ state: 'visible' });
    const p2Card = legacyCard(page2);
    await p2Card.waitFor({ state: 'visible' });
    const p2Choice = p2Card.getByRole('checkbox', { name: '选项二：明天发布', exact: true });
    await p2Choice.click();
    assert.equal(await p2Choice.getAttribute('aria-checked'), 'true', '第二页在真实完整表单选择选项二');
    assert.ok((await card(page).innerText()).includes('待确认 · 多选 2 项'), '第一页时间线初始为待确认摘要');
    assert.ok((await card(page2).innerText()).includes('待确认 · 多选 2 项'), '第二页时间线初始为待确认摘要');
    await page.evaluate(() => {
      const f = window.fixture;
      f.submitCalls = [];
      f.sendCalls = [];
      f.delayNextSubmitRpc(2500);
    });
    await page2.evaluate(() => {
      const f = window.fixture;
      f.submitCalls = [];
      f.sendCalls = [];
    });
    // 两页各自真实点击自己的完整表单「发送所选」；第一页请求被可控延迟 2500ms，第二页请求在延迟窗口内到达并先写入。
    await actionButton(p1Card, '发送所选').click();
    await p1Card.getByRole('button', { name: '发送中…', exact: true }).waitFor({ state: 'visible' });
    const p1InFlight = await page.evaluate(() => ({
      sends: window.fixture.sendCalls.length,
      submits: window.fixture.submitCalls.filter(call => call.action === 'submit').length,
      panelOpen: Boolean(document.querySelector('[data-testid="choices-pending-panel"]')),
    }));
    assert.equal(p1InFlight.sends, 0);
    assert.equal(p1InFlight.submits, 0, '第一页表单点击已进入真实异步提交，但受控延迟使其 RPC 尚未到达写盘');
    assert.equal(p1InFlight.panelOpen, true);
    await actionButton(p2Card, '发送所选').click();
    await page2.waitForFunction(() => document.querySelector('[data-testid^="choice-card-"]')?.innerText.includes('✓ 已提交：选项二：明天发布'));
    const overlap = await page.evaluate(() => {
      const f = window.fixture;
      const doc = JSON.parse(localStorage.getItem('choices.test.meta.a1'))['session-workbench-choices'];
      return {
        sends: f.sendCalls.length,
        submits: f.submitCalls.filter(call => call.action === 'submit').length,
        persisted: doc.cards['c-1'].submission.selectedIds,
      };
    });
    assert.equal(overlap.sends, 0, '第二页先写入时第一页延迟请求仍在途，尚未外发');
    assert.equal(overlap.submits, 0, '第二页落盘完成时第一页 RPC 仍未到达写盘 → 两次请求真实重叠');
    assert.deepEqual(overlap.persisted, ['opt-2'], '第二页（先写入者）的选项二立即成为权威提交');
    await page.waitForFunction(() => window.fixture.submitCalls.filter(call => call.action === 'submit').length === 1);
    await page.waitForTimeout(180);
    await legacyPill(page).waitFor({ state: 'detached' });
    await legacyPill(page2).waitFor({ state: 'detached' });
    await page.waitForTimeout(120);
    const readState = async target => target.evaluate(() => {
      const f = window.fixture;
      const doc = JSON.parse(localStorage.getItem('choices.test.meta.a1'))['session-workbench-choices'];
      const el = document.querySelector('[data-testid^="choice-card-"]');
      return {
        sends: f.sendCalls.slice(),
        submits: f.submitCalls.filter(call => call.action === 'submit'),
        persisted: doc.cards['c-1'].submission.selectedIds,
        sendFailed: doc.cards['c-1'].submission.sendFailed,
        receipt: el?.innerText ?? '',
        timelineButtons: el?.querySelectorAll('[role="button"],button').length ?? -1,
        height: el?.getBoundingClientRect().height ?? -1,
        pendingPanel: Boolean(document.querySelector('[data-testid="choices-pending-panel"]')),
      };
    });
    const p1 = await readState(page);
    const p2 = await readState(page2);
    assert.equal(p2.sends.length, 1, `先写入的第二页只外发一条消息（actual p2.sends=${p2.sends.length}）`);
    assert.equal(p1.sends.length, 0, `后到的第一页请求在外发前被首写保护短路，不得产生第二条消息（actual p1.sends=${p1.sends.length}, p2.sends=${p2.sends.length}, p1.persisted=${JSON.stringify(p1.persisted)}, p2.persisted=${JSON.stringify(p2.persisted)}, p1.receipt=${JSON.stringify(p1.receipt.trim())}）`);
    assert.equal(p2.submits.length, 1);
    assert.equal(p1.submits.length, 1, '第一页延迟 RPC 在第二页落盘后仍进入只读短路，不覆盖首写');
    assert.deepEqual(p2.persisted, ['opt-2'], '第二页先写入者生效');
    assert.deepEqual(p1.persisted, ['opt-2'], '第一页共享存储读到同一先写入结果，未被其选项一覆盖');
    assert.equal(p1.sendFailed, false);
    assert.equal(p2.sendFailed, false);
    const expectedReceipt = '✓ 已提交：选项二：明天发布';
    assert.equal(p1.receipt.trim(), expectedReceipt, '第一页收敛到先写入者的同一回执');
    assert.equal(p2.receipt.trim(), expectedReceipt, '第二页收敛到同一回执');
    assert.equal(p1.timelineButtons, 1, '回执仅唯一展开/收起开关');
    assert.equal(p2.timelineButtons, 1, '回执仅唯一展开/收起开关');
    assert.ok(p1.height >= 35.5 && p1.height <= 44.5, `第一页回执高度应约 36px: ${p1.height}`);
    assert.ok(p2.height >= 35.5 && p2.height <= 44.5, `第二页回执高度应约 36px: ${p2.height}`);
    assert.equal(p1.pendingPanel, false);
    assert.equal(p2.pendingPanel, false);
    await page.screenshot({ path: join(evidenceDir, 'desktop-r183-r3-two-page-race-page1.png'), fullPage: true });
    await page2.screenshot({ path: join(evidenceDir, 'desktop-r183-r3-two-page-race-page2.png'), fullPage: true });
    await page2.close();
  });

  await check('R183 r3 完整表单-待处理面板: 同一浏览器任务内对同一提交按钮连续两次真实 DOM click（重渲染禁用前）被同步防重入锁挡住，只 1 次提交 RPC、1 条外发消息', async () => {
    await resetLegacyPage();
    await page.evaluate(() => {
      const f = window.fixture;
      f.submitCalls = [];
      f.sendCalls = [];
      f.delayNextSubmitRpc(220);
    });
    await seedLegacyCards([{ input: multiInput({ title: 'R183 r3 同任务真实连击防重入' }) }]);
    await openLegacyPanel();
    const cardView = legacyCard(page);
    const sendBtn = actionButton(cardView, '发送所选');
    const probe = await sendBtn.evaluate(el => {
      const nativeClicks = [];
      const capture = event => {
        nativeClicks.push({ ariaDisabled: el.getAttribute('aria-disabled'), defaultPrevented: event.defaultPrevented });
      };
      const snap = label => ({ label, ariaDisabled: el.getAttribute('aria-disabled'), connected: el.isConnected });
      el.addEventListener('click', capture, true);
      const states = [snap('before')];
      // 同一个 evaluate 回调 = 同一个浏览器任务；两次 el.click() 是真实 DOM click 派发（非直接调用组件函数/onPress）。
      el.click();
      states.push(snap('after-first-before-second'));
      el.click();
      states.push(snap('after-second'));
      el.removeEventListener('click', capture, true);
      return { nativeClicks, states };
    });
    console.log(`R3_RENTRANCY_PROBE ${JSON.stringify(probe)}`);
    assert.equal(probe.nativeClicks.length, 2, '同一任务必须真实派发两次 DOM click 事件');
    await page.waitForFunction(() => window.fixture.sendCalls.length === 1);
    await legacyPill(page).waitFor({ state: 'detached' });
    await page.waitForTimeout(280);
    const state = await page.evaluate(() => ({
      sends: window.fixture.sendCalls.slice(),
      submits: window.fixture.submitCalls.filter(call => call.action === 'submit'),
      pendingPanel: Boolean(document.querySelector('[data-testid="choices-pending-panel"]')),
    }));
    assert.equal(state.submits.length, 1, `同任务两次真实 DOM click 只能有 1 次提交 RPC（actual submits=${state.submits.length}, sends=${state.sends.length}, probe=${JSON.stringify(probe)}）`);
    assert.equal(state.sends.length, 1, `同任务两次真实 DOM click 只能外发一条消息（actual submits=${state.submits.length}, sends=${state.sends.length}, probe=${JSON.stringify(probe)}）`);
    assert.equal(state.sends[0].messageId, 'session-workbench:choices:a1:c-1');
    assert.equal(state.pendingPanel, false);
  });

  await check('R183 r2 完整表单-待处理面板跨页同步: 第一页完整表单真实提交，第二页实时看到已提交回执', async () => {
    await resetLegacyPage();
    const input = multiInput({ title: 'R183 r2 跨页同步' });
    await seedLegacyCards([{ input }]);
    await openLegacyPanel();
    const page2 = await context.newPage();
    page2.on('pageerror', error => errors.push(`full-form page2 pageerror: ${error.stack ?? error.message}`));
    page2.on('console', msg => { if (msg.type() === 'error') errors.push(`full-form page2 console.error: ${msg.text()}`); });
    page2.setDefaultTimeout(10000);
    await page2.goto(url);
    await page2.evaluate(({ input }) => {
      const f = window.fixture;
      f.setTheme('light');
      f.setLayout({ compact: false, platform: 'web' });
      f.mountTimeline([f.toolCallItem('antigravity', input)]);
    }, { input });
    const page2Card = card(page2);
    await page2Card.waitFor({ state: 'visible' });
    assert.ok((await page2Card.innerText()).includes('待确认 · 多选 8 项'), '第二页初始为待确认紧凑摘要');
    assert.equal(await page2Card.getByRole('button', { name: '去问答处理 →', exact: true }).count(), 1);
    await actionButton(legacyCard(page), '发送所选').click();
    await page2.waitForFunction(() => document.querySelector('[data-testid^="choice-card-"]')?.innerText.includes('✓ 已提交：'));
    const page2Text = await page2Card.innerText();
    assert.ok(page2Text.includes('✓ 已提交：完成订单导出接口性能优化、修复移动端列表底部裁切问题、梳理支付回调幂等校验逻辑并补充异常重试与超时边界的集成测试用例，确认压测零重复入账、排查测试环境缓存命中率波动'), `第二页应实时收到已提交回执: ${page2Text}`);
    assert.equal(await page2Card.getByRole('button').count(), 1, 'R204：已答回执仅有唯一展开/收起开关');
    assert.equal(await page2Card.getByRole('button', { name: '展开已答卡片详情', exact: true }).getAttribute('aria-expanded'), 'false');
    const height = await page2Card.evaluate(el => el.getBoundingClientRect().height);
    assert.ok(height >= 35.5 && height <= 44.5, `第二页已提交回执应约 36px: ${height}`);
    await page2.screenshot({ path: join(evidenceDir, 'desktop-r183-r2-cross-page-submitted.png'), fullPage: true });
    const page1State = await page.evaluate(() => ({ sends: window.fixture.sendCalls.length, pendingPanel: Boolean(document.querySelector('[data-testid="choices-pending-panel"]')) }));
    assert.equal(page1State.sends, 1);
    assert.equal(page1State.pendingPanel, false);
    await page2.close();
  });

  await check('R242 完整表单-待处理面板 single：零勾选仅填补充说明即可直接提交，双空/纯空白仍禁用且提示含「或填写补充说明」；回传载荷 selectedIds:[] + note 与落盘一致', async () => {
    await resetLegacyPage();
    await page.evaluate(() => { window.fixture.submitCalls = []; window.fixture.sendCalls = []; });
    const input = singleInput('R242 单选只写补充说明');
    await seedLegacyCards([{ input }]);
    await openLegacyPanel();
    const cardView = legacyCard(page);
    const confirm = actionButton(cardView, '确认方案');
    const hintOf = async button => (await button.getAttribute('aria-description')) || (await button.getAttribute('data-accessibility-hint')) || '';
    assert.equal(await confirm.getAttribute('aria-disabled'), 'true', '双空初始主按钮禁用');
    assert.equal(await hintOf(confirm), '请选择一个选项或填写补充说明后再提交', '禁用要求文案准确反映可填写补充说明');
    const note = cardView.getByRole('textbox', { name: '补充说明', exact: true });
    await note.fill('   ');
    assert.equal(await confirm.getAttribute('aria-disabled'), 'true', '纯空白补充说明不解除禁用');
    assert.equal(await hintOf(confirm), '请选择一个选项或填写补充说明后再提交');
    await note.fill('  不选任何方案，先按我的补充说明小范围试运行  ');
    assert.equal(await confirm.getAttribute('aria-disabled'), null, '非空补充说明使零勾选主按钮可点击');
    assert.equal((await hintOf(confirm)).length, 0, '可提交后不再输出禁用原因');
    await confirm.click();
    await legacyPill(page).waitFor({ state: 'detached' });
    await page.waitForFunction(() => window.fixture.sendCalls.length === 1);
    const state = await page.evaluate(() => {
      const sends = window.fixture.sendCalls.slice();
      const doc = JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}')['session-workbench-choices'];
      return { sends, submission: doc?.cards?.['c-1']?.submission ?? null };
    });
    assert.equal(state.sends.length, 1, '点击一次只外发一条消息');
    const payload = JSON.parse(state.sends[0].text.split('\n')[1]);
    assert.deepEqual({ cardId: payload.cardId, action: payload.action, selectedIds: payload.selectedIds, note: payload.note }, {
      cardId: 'c-1', action: 'confirm_plan', selectedIds: [], note: '不选任何方案，先按我的补充说明小范围试运行',
    });
    assert.deepEqual(state.submission.selectedIds, []);
    assert.equal(state.submission.note, '不选任何方案，先按我的补充说明小范围试运行');
    assert.equal(state.submission.sendFailed, false);
    // choices-host 的 legacy 单卡替身沿用旧文档形态（缺省 delivery 且 sendFailed:false 等价 sent）；真实服务端两阶段另由 R242 node 回归锁定。
    assert.ok(state.submission.delivery === undefined || state.submission.delivery === 'sent', `legacy 替身落盘应为已送达语义: ${state.submission.delivery}`);
    await shot(page, 'r242-legacy-single-note-submit.png');
  });

  await check('R242 问答专注页真实 Edge：single 与 multi 零勾选仅填补充说明底栏发送均放行，双空/纯空白仍禁用并输出含备注提示；submit_batch 载荷/宿主回传/落盘/时间线回执全链路闭环', async () => {
    const variants = [
      { mode: 'single', input: singleInput('R242 专注页单选只写补充说明'), actionId: 'confirm_plan', label: '确认方案', hint: '请选择一个选项或填写补充说明后再提交' },
      {
        mode: 'multi',
        input: {
          ...multiInput(),
          title: 'R242 专注页多选只写补充说明',
          groups: [],
          notePlaceholder: '补充说明（可选）',
          items: [{ id: 'opt-a', label: '选项 A' }, { id: 'opt-b', label: '选项 B' }],
        },
        actionId: 'send_selected',
        label: '发送所选',
        hint: '请至少勾选一项或填写补充说明后再提交',
      },
    ];
    for (const variant of variants) {
      await page.goto(url);
      await page.evaluate(() => { window.fixture.qaV3LegacyPillEnabled = false; });
      await seedWithFocus(page, variant.input, { mode: 'light', compact: false });
      await actionButton(card(page), '去问答处理 →').click();
      await focusHost(page).waitFor({ state: 'visible' });
      await focusScreen(page).waitFor({ state: 'visible' });
      const focusCard = page.locator('[data-testid="qa-focus-card-c-1"]');
      await focusCard.waitFor({ state: 'visible' });
      const send = page.locator('[data-testid="qa-followup-send"]');
      await send.waitFor({ state: 'visible' });
      const hintOf = async () => (await send.getAttribute('aria-description')) || (await send.getAttribute('data-accessibility-hint')) || '';
      assert.equal(await send.getAttribute('aria-disabled'), 'true', `${variant.mode}: 双空底栏发送禁用`);
      assert.equal(await hintOf(), variant.hint, `${variant.mode}: 禁用无障碍原因包含备注提示`);
      const note = focusCard.getByRole('textbox', { name: '补充说明', exact: true });
      await note.fill('   ');
      assert.equal(await send.getAttribute('aria-disabled'), 'true', `${variant.mode}: 纯空白备注仍禁用`);
      assert.equal(await hintOf(), variant.hint);
      const noteText = variant.mode === 'single' ? '只在专注页写补充说明，先小范围验证' : '多选都不合适，按补充说明执行';
      await note.fill(`  ${noteText}  `);
      assert.equal(await send.getAttribute('aria-disabled'), null, `${variant.mode}: 非空补充说明使底栏发送放行`);
      assert.equal((await hintOf()).length, 0, `${variant.mode}: 可发送后不输出禁用原因`);
      await send.click();
      await page.waitForFunction(() => window.fixture.qaV3BatchSends.length === 1);
      await page.waitForFunction(() => JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}')['session-workbench-choices']?.cards?.['c-1']?.submission?.delivery === 'sent');
      await page.waitForFunction(() => (document.querySelector('[data-testid^="choice-card-"]')?.innerText ?? '').includes('✓ 已提交：'));
      const state = await page.evaluate(() => {
        const meta = JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}');
        const f = window.fixture;
        return {
          batchCalls: f.qaV3Calls.filter(call => call.input?.action === 'submit_batch').map(call => call.input),
          sends: f.qaV3BatchSends.slice(),
          submission: meta['session-workbench-choices']?.cards?.['c-1']?.submission ?? null,
          receipt: document.querySelector('[data-testid^="choice-card-"]')?.innerText ?? '',
        };
      });
      assert.equal(state.batchCalls.length, 1, `${variant.mode}: 仅一次 submit_batch`);
      assert.deepEqual(state.batchCalls[0].cards, [{ cardId: 'c-1', actionId: variant.actionId, selectedIds: [], note: noteText }], `${variant.mode}: 批量载荷零勾选 + trim 后 note`);
      assert.equal(state.sends.length, 1, `${variant.mode}: 仅外发一条`);
      assert.ok(state.sends[0].text.includes('<session-workbench-choices submitted>'), `${variant.mode}: 回传含固定围栏`);
      const fenced = JSON.parse(state.sends[0].text.split('\n')[1]);
      assert.deepEqual({ cardId: fenced.cardId, action: fenced.action, selectedIds: fenced.selectedIds, note: fenced.note }, {
        cardId: 'c-1', action: variant.actionId, selectedIds: [], note: noteText,
      }, `${variant.mode}: 发回主控载荷 selectedIds:[] + note`);
      assert.deepEqual(state.submission.selectedIds, []);
      assert.equal(state.submission.action, variant.actionId);
      assert.equal(state.submission.note, noteText);
      assert.equal(state.submission.delivery, 'sent');
      assert.equal(state.submission.sendFailed, false);
      assert.ok(state.receipt.includes(`✓ 已提交：${noteText}`), `${variant.mode}: 主聊天时间线回执展示补充说明原文: ${state.receipt}`);
      await shot(page, `r242-focus-${variant.mode}-note-submit.png`);
    }
  });

  await check('R183 r2 完整表单迁移: 全程零 pageerror / console.error', async () => {
    assert.deepEqual(errors, []);
  });
  await context.close();
}

try {
  await desktopSuite();
  await mobileSuite();
  await fullFormSuite();
} catch (error) {
  const raw = String(error instanceof Error ? error.stack ?? error.message : error);
  failures.push({ name: 'suite', raw });
  console.error(`[choices-browser] SUITE ERROR: ${process.env.R183_RAW_ERROR ? raw.slice(0, 8000) : sanitizeError(raw)}`);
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
    console.warn(`choices-browser teardown diagnostics (main result unaffected): ${teardownNotes.join(' | ').slice(0, 300)}`);
  }
}
if (failures.length > 0) {
  console.error(`[choices-browser] FAIL ${count} passed, ${failures.length} failed, evidence: ${evidenceDir}`);
  process.exitCode = 1;
} else {
  console.log(`[choices-browser] PASS ${count} checks, evidence: ${evidenceDir}`);
}
