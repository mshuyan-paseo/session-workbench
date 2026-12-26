import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { sanitizeError } from '../shared/sanitize.ts';
import { lightTheme, darkTheme, hostPillTokens, hexToRgb } from './host-theme.mjs';

/**
 * R81（派单 223）真实无头 Chromium E2E：
 * 用户最终指定顺序：运行中的会话（宿主固定最前，不归插件）→ 待确认 → 批注 → 需求 → 目标。
 * - 平时（目标运行中/继续由引擎驱动）：待确认 → 批注 → 需求 → 目标（末位 session-goal）。
 * - 目标不会自己继续（blocked/stopped/conversing/paused/waiting_user）：待确认 → 批注 → 目标（session-goal-attention）→ 需求。
 * - 批注排在第二位：无草稿时其根 View 必须脱离排版（position:'absolute' 零尺寸），既不影响 tagComposerPane，
 *   也不产生额外间距：有待确认时待确认与下一枚胶囊间距仍等于标准轨道间距；待确认也隐藏时首个胶囊紧贴轨道起点。
 * - 真实选区右键批注保存后出现真实 data-ca-marker 与「批注 · 1」胶囊；删除草稿后胶囊隐藏、标记消失、空 View 复归脱离排版。
 * - 桌面 1280×900 与手机 390×844、浅色与深色全部组合实测；所有可见胶囊仍命中真实宿主 0.22.4 规格与主题令牌。
 * - 另测目标面板打开时状态在两组之间切换（暂停/继续）：如实记录弹层保持或关闭；断言操作成功、无报错、绝不双胶囊。
 *
 * 环境变量：
 * - R81_EVIDENCE_DIR：证据目录（截图 + 实测 JSON），默认系统临时目录；
 * - R81_SCREENSHOT_PREFIX：截图/实测文件名前缀，默认 r81。
 */
const bundle = await build({
  entryPoints: ['tests/choices-r81-fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline',
  plugins: [{
    name: 'r81-host',
    setup(builder) {
      builder.onResolve({ filter: /^(browser-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'r81-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'r81-test' }, async () => ({ contents: await (await import('node:fs/promises')).readFile('tests/browser-host.jsx', 'utf8'), loader: 'jsx', resolveDir: process.cwd() }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body,#root{margin:0;padding:0}body{background:#fff}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.R81_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-choices-r81-evidence');
const prefix = process.env.R81_SCREENSHOT_PREFIX?.trim() || 'r81';
await mkdir(evidenceDir, { recursive: true });

const PENDING_ID = 'plugin-composer-pill-session-workbench-choices-pending';
const ANNOTATION_ID = 'plugin-composer-pill-session-workbench-annotations';
const GOAL_ATTENTION_ID = 'plugin-composer-pill-session-workbench-session-goal-attention';
const REQUIREMENT_ID = 'plugin-composer-pill-session-workbench-requirement-checklist';
const GOAL_ID = 'plugin-composer-pill-session-workbench-session-goal';
const GOAL_TEXT = 'R81 验证顶栏胶囊：是否要用户操作、是否常看决定顺序';
const ANNOTATION_QUESTION = 'R81 批注草稿：选区标记正常';
const TRACK_GAP = 4;
const VIEWPORTS = [
  { vp: 'desktop', viewport: { width: 1280, height: 900 }, compact: false },
  { vp: 'mobile', viewport: { width: 390, height: 844 }, compact: true },
];
const MODES = ['light', 'dark'];

const browser = await launchHeadlessChromium();
const errors = [];
const failures = [];
const measurements = {};
let total = 0;
let passed = 0;

async function check(name, fn) {
  total += 1;
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${total} (${passed}/${total}): ${name}`);
    return true;
  } catch (error) {
    const message = String(error instanceof Error ? error.stack ?? error.message : error).split(homedir()).join('~');
    failures.push({ name, message: sanitizeError(message) });
    console.error(`FAIL ${total}: ${name}\n  ${sanitizeError(message)}`);
    return false;
  }
}

const rgb = hex => { const [r, g, b] = hexToRgb(hex); return `rgb(${r}, ${g}, ${b})`; };
const cssRgbaNormalized = value => {
  const match = /^rgba?\((.+)\)$/.exec(value);
  if (!match) return value;
  const parts = match[1].split(',').map(part => part.trim());
  if (parts.length !== 4) return value;
  return `rgba(${Number(parts[0])}, ${Number(parts[1])}, ${Number(parts[2])}, ${Number(Number(parts[3]).toFixed(2))})`;
};
const round3 = value => Math.round(value * 1000) / 1000;
const near = (a, b, tolerance = 0.06) => Math.abs(a - b) <= tolerance;

function multiInput(title) {
  return {
    title,
    hint: '勾选后提交，卡片会保留在时间线并实时同步状态',
    items: [
      { id: 'opt-a', label: '条目 A：整理发布说明' },
      { id: 'opt-b', label: '条目 B：补充回归报告' },
    ],
    actions: [
      { id: 'send_selected', label: '发送所选', kind: 'primary', submitsSelections: true },
      { id: 'skip_today', label: '今天不发', kind: 'secondary', submitsSelections: false },
    ],
  };
}

async function openCombo(browserInstance, { viewport, compact }) {
  const ctx = await browserInstance.newContext(compact ? { viewport, isMobile: true, hasTouch: true } : { viewport });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.stack ?? e.message));
  page.setDefaultTimeout(8000);
  await page.goto(url);
  await page.waitForSelector('[data-ca-scope]');
  return { ctx, page };
}

async function prepareBase(page, { mode, compact }) {
  await page.evaluate(({ mode: themeMode, compact: isCompact, input, goalText }) => {
    const fixture = window.fixture;
    fixture.setTheme(themeMode);
    fixture.setLayout({ compact: isCompact, platform: isCompact ? 'ios' : 'web' });
    fixture.setAgentStatus('a1', 'running');
    // R111：真实观察可用时先提供完整 live 快照（确定字段），不再以缺失字段推断运行中。
    fixture.setAgentLive('a1', { status: 'running', waitingOn: 0, localWaitingOn: 0, nextTurnPending: false, pendingPermissions: [], backgroundWork: { count: 0 } });
    fixture.seedGoal('a1', goalText, {});
    fixture.seedRequirements('a1', [
      { title: 'R81 待确认→批注→需求→目标', status: 'in_progress' },
      { title: 'R81 目标停下时排在批注之后需求之前', status: 'pending' },
    ]);
    // R145-r2 D6：恢复存量 session-workbench-choices 单独存在的真实回归，同时保留新 QA v3 用例。
    fixture.seedChoices('a1', [{ input, opts: { cardId: 'c-1' } }]);
    fixture.seedQaV3Pending('a1', input.title);
  }, { mode, compact, input: multiInput('R81 四胶囊重排：请选择要写入日报的内容'), goalText: GOAL_TEXT });
  for (const id of [PENDING_ID, REQUIREMENT_ID, GOAL_ID]) {
    await page.locator(`[data-testid="${id}"]`).waitFor({ state: 'visible', timeout: 5000 });
  }
}

async function selectAndAnnotate(page, question) {
  const pos = await page.evaluate(() => {
    const el = document.querySelector('[data-message-id="m1"]');
    el.scrollIntoView({ block: 'center' });
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let n; (n = walker.nextNode());) nodes.push(n);
    const all = nodes.map(n => n.textContent).join('');
    const quote = '选区验证';
    const start = all.indexOf(quote);
    if (start < 0) throw new Error('missing quote in message m1: ' + all);
    const range = document.createRange();
    let offset = 0;
    for (const node of nodes) {
      const end = offset + node.length;
      if (start >= offset && start < end) range.setStart(node, start - offset);
      if (start + quote.length > offset && start + quote.length <= end) range.setEnd(node, start + quote.length - offset);
      offset = end;
    }
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const rect = range.getClientRects()[0];
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, quote, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } };
  });
  await page.mouse.click(pos.x, pos.y, { button: 'right' });
  const menuItem = page.getByRole('menuitem', { name: '批注', exact: true });
  await menuItem.waitFor({ state: 'visible', timeout: 4000 });
  await menuItem.click();
  const input = page.getByRole('textbox', { name: '批注问题' });
  await input.waitFor({ state: 'visible', timeout: 4000 });
  await input.fill(question);
  await page.getByRole('button', { name: '保存批注', exact: true }).click();
  return pos;
}

async function deleteAnnotationViaMarker(page) {
  const marker = page.locator('[data-ca-marker]').first();
  await marker.waitFor({ state: 'visible', timeout: 5000 });
  await marker.click();
  const dialog = page.locator('[role="dialog"][aria-label="聊天批注"]');
  await dialog.waitFor({ state: 'visible', timeout: 4000 });
  const deleteButton = dialog.getByRole('button', { name: '删除', exact: true });
  await deleteButton.click();
  await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 0, null, { timeout: 5000 });
}

async function collectLayout(page) {
  return page.evaluate(ids => {
    const round = value => Math.round(value * 1000) / 1000;
    const rectOf = el => {
      const r = el.getBoundingClientRect();
      return { x: round(r.x), y: round(r.y), left: round(r.left), right: round(r.right), top: round(r.top), bottom: round(r.bottom), width: round(r.width), height: round(r.height) };
    };
    const pills = [...document.querySelectorAll('[data-host-composer-pill="true"]')].map(button => {
      const cs = getComputedStyle(button);
      const label = button.querySelector('[data-composer-pill-label="true"]');
      const labelCs = getComputedStyle(label);
      const iconBox = button.querySelector('[data-host-pill-icon="true"]');
      const glyph = iconBox?.querySelector('[data-icon]') ?? null;
      const svg = iconBox?.querySelector('svg') ?? null;
      const rect = rectOf(button);
      const labelRect = rectOf(label);
      const iconBoxRect = iconBox ? rectOf(iconBox) : { width: 0, height: 0 };
      const glyphRect = glyph ? rectOf(glyph) : { width: 0, height: 0 };
      const svgRect = svg ? rectOf(svg) : { width: 0, height: 0 };
      return {
        testId: button.getAttribute('data-testid'),
        text: button.textContent.trim(),
        ariaLabel: button.getAttribute('aria-label'),
        ariaBusy: button.getAttribute('aria-busy'),
        popoverOpen: button.getAttribute('data-host-popover-open'),
        rect,
        height: round(rect.height),
        width: round(rect.width),
        minHeight: cs.minHeight,
        maxWidth: cs.maxWidth,
        flexShrink: cs.flexShrink,
        minWidth: cs.minWidth,
        display: cs.display,
        flexDirection: cs.flexDirection,
        alignItems: cs.alignItems,
        paddingLeft: cs.paddingLeft,
        paddingRight: cs.paddingRight,
        paddingTop: cs.paddingTop,
        paddingBottom: cs.paddingBottom,
        gap: cs.columnGap || cs.gap,
        borderRadius: cs.borderTopLeftRadius,
        borderWidth: cs.borderTopWidth,
        borderStyle: cs.borderTopStyle,
        borderColor: cs.borderTopColor,
        backgroundColor: cs.backgroundColor,
        fontSize: labelCs.fontSize,
        fontWeight: labelCs.fontWeight,
        lineHeight: labelCs.lineHeight,
        textColor: labelCs.color,
        labelRect,
        labelClientWidth: label.clientWidth,
        labelScrollWidth: label.scrollWidth,
        labelTextOverflow: labelCs.textOverflow,
        labelWhiteSpace: labelCs.whiteSpace,
        labelOverflowX: labelCs.overflowX,
        iconBoxSize: { width: iconBoxRect.width, height: iconBoxRect.height },
        iconName: glyph?.getAttribute('data-icon') ?? null,
        iconSize: { width: glyphRect.width, height: glyphRect.height },
        iconSvgSize: { width: svgRect.width, height: svgRect.height },
        iconColor: glyph ? getComputedStyle(glyph).color : null,
        iconSvgStroke: svg ? getComputedStyle(svg).stroke : null,
        iconSvgFill: svg ? getComputedStyle(svg).fill : null,
      };
    });
    const track = document.querySelector('[data-testid="composer-track"]');
    const scroll = document.querySelector('[data-testid="composer-track-scroll"]');
    const trackRect = rectOf(track);
    const trackChildren = [...track.children].map(el => {
      const cs = getComputedStyle(el);
      return {
        tag: el.tagName,
        testId: el.getAttribute('data-testid'),
        isPill: el.getAttribute('data-host-composer-pill') === 'true',
        containsPill: !!el.querySelector('[data-host-composer-pill="true"]'),
        position: cs.position,
        display: cs.display,
        rect: rectOf(el),
      };
    });
    const scope = document.querySelector('[data-ca-scope]');
    const scopeTag = scope?.getAttribute('data-testid') ?? null;
    let scopeDataset = null;
    try { scopeDataset = scope ? JSON.parse(scope.dataset.caScope ?? 'null') : null; } catch { scopeDataset = null; }
    const marker = document.querySelector('[data-ca-marker]');
    const annotationRoot = trackChildren.find(child => child.containsPill) ?? trackChildren.find(child => !child.isPill) ?? null;
    return {
      innerWidth,
      innerHeight,
      scrollLeft: scroll.scrollLeft,
      scrollWidth: scroll.scrollWidth,
      clientWidth: scroll.clientWidth,
      track: trackRect,
      trackChildren,
      pills,
      annotationRoot,
      scope: { count: document.querySelectorAll('[data-ca-scope]').length, scopeTag, scopeDataset, hasOwner: !!scope?.dataset.caOwner },
      markers: [...document.querySelectorAll('[data-ca-marker]')].map(m => ({ ariaLabel: m.getAttribute('aria-label'), rect: rectOf(m) })),
    };
  });
}

async function saveShot(page, name) {
  await page.mouse.move(1, 1);
  await page.screenshot({ path: join(evidenceDir, `${prefix}-${name}.png`), fullPage: false });
}

function gapsOf(layout) {
  const gaps = [];
  for (let i = 1; i < layout.pills.length; i += 1) {
    gaps.push({ from: layout.pills[i - 1].testId, to: layout.pills[i].testId, gap: round3(layout.pills[i].rect.left - layout.pills[i - 1].rect.right) });
  }
  return gaps;
}

function assertVisibleOrder(label, layout, expectedIds) {
  assert.deepEqual(layout.pills.map(p => p.testId), expectedIds, `${label}: 可见胶囊 DOM 顺序必须等于期望（宿主按注册顺序渲染，隐藏项不占位）: ${JSON.stringify(layout.pills.map(p => p.testId))}`);
  for (const pill of layout.pills) assert.ok(pill.width > 0 && pill.height > 0, `${label}: ${pill.testId} 真实渲染且有实体尺寸`);
  for (let i = 1; i < layout.pills.length; i += 1) {
    assert.ok(layout.pills[i].rect.left > layout.pills[i - 1].rect.left, `${label}: 从左到右 x 严格递增 ${layout.pills.map(p => `${p.text || p.testId}@${p.rect.left}`).join(' | ')}`);
    assert.ok(near(layout.pills[i].rect.top, layout.pills[i - 1].rect.top, 0.6), `${label}: 同一横排`);
  }
}

function assertGaps(label, layout, expectedCount) {
  const gaps = gapsOf(layout);
  assert.equal(gaps.length, expectedCount, `${label}: 相邻间距数量`);
  for (const item of gaps) assert.ok(near(item.gap, TRACK_GAP, 0.06), `${label}: ${item.from.split('-').pop()}→${item.to.split('-').pop()} 间距必须等于标准轨道间距 ${TRACK_GAP}px，实际 ${item.gap}px（全部=${JSON.stringify(gaps)}）`);
  return gaps;
}

function assertAnnotationRootOutOfFlow(label, layout) {
  const root = layout.annotationRoot;
  assert.ok(root, `${label}: 批注根 View 仍存在于轨道 DOM（承载 pane Ref 与编辑器容器）`);
  assert.equal(root.position, 'absolute', `${label}: 无草稿时批注根 View position 必须为 absolute 脱离排版`);
  assert.ok(root.rect.width <= 0.5 && root.rect.height <= 0.5, `${label}: 空批注根 View 不占尺寸: ${JSON.stringify(root.rect)}`);
  assert.equal(root.containsPill, false, `${label}: 无草稿时根 View 内不渲染批注胶囊`);
}

function assertHostSpec(label, layout, tokens, mode) {
  const expectedWarning = rgb((mode === 'dark' ? darkTheme : lightTheme).colors.statusWarning);
  const expectedMuted = rgb(tokens.colors.foregroundMuted);
  const expectedSurface1 = rgb(tokens.colors.surface1);
  const expectedBorder = cssRgbaNormalized(tokens.colors.borderAccent);
  const expectedIcons = {
    [PENDING_ID]: 'MessageSquareText',
    [ANNOTATION_ID]: 'MessageSquareText',
    [GOAL_ATTENTION_ID]: 'Target',
    [REQUIREMENT_ID]: 'ClipboardList',
    [GOAL_ID]: 'Target',
  };
  for (const m of layout.pills) {
    const who = `${label} ${m.testId.split('session-workbench-').pop()}`;
    assert.equal(m.minHeight, '32px', `${who}: 宿主 minHeight 32（桌面/手机一致）`);
    assert.equal(m.height, tokens.minHeight, `${who}: 实际渲染高度 ${tokens.minHeight}`);
    assert.equal(m.maxWidth, '160px', `${who}: 宿主 maxWidth 160`);
    assert.equal(m.flexShrink, '1', `${who}: 宿主 flexShrink 1`);
    assert.equal(m.minWidth, '0px', `${who}: 宿主 minWidth 0`);
    assert.equal(m.display, 'flex', `${who}: 横向胶囊`);
    assert.equal(m.flexDirection, 'row', `${who}: flexDirection row`);
    assert.equal(m.alignItems, 'center', `${who}: alignItems center`);
    assert.equal(m.paddingLeft, '12px', `${who}: paddingHorizontal spacing[3]=12`);
    assert.equal(m.paddingRight, '12px', `${who}: paddingHorizontal spacing[3]=12`);
    assert.equal(m.paddingTop, '4px', `${who}: paddingVertical spacing[1]=4`);
    assert.equal(m.paddingBottom, '4px', `${who}: paddingVertical spacing[1]=4`);
    assert.equal(m.gap, '8px', `${who}: gap spacing[2]=8`);
    assert.equal(m.borderRadius, '16px', `${who}: borderRadius 2xl=16`);
    assert.equal(m.borderWidth, '1px', `${who}: borderWidth[1]=1`);
    assert.equal(m.borderStyle, 'solid', `${who}: 边框实线`);
    assert.equal(m.fontSize, '12px', `${who}: 宿主 fontSize.sm=12（桌面与手机同一规格）`);
    assert.equal(m.fontWeight, '400', `${who}: 宿主不设字重（正常 400）`);
    assert.equal(m.lineHeight, 'normal', `${who}: 宿主不设行高`);
    assert.equal(`${m.iconSize.width}x${m.iconSize.height}`, '14x14', `${who}: PILL_ICON_SIZE=14`);
    assert.equal(`${m.iconBoxSize.width}x${m.iconBoxSize.height}`, '16x16', `${who}: 图标容器 16×16`);
    assert.equal(`${m.iconSvgSize.width}x${m.iconSvgSize.height}`, '14x14', `${who}: Lucide SVG 实际 14×14`);
    assert.equal(m.labelWhiteSpace, 'nowrap', `${who}: 单行`);
    assert.equal(m.labelTextOverflow, 'ellipsis', `${who}: 省略号截断`);
    assert.equal(m.labelOverflowX, 'hidden', `${who}: 溢出隐藏`);
    assert.ok(m.labelScrollWidth <= m.labelClientWidth + 0.5, `${who}: 文字未被截断 scroll=${m.labelScrollWidth} client=${m.labelClientWidth}`);
    assert.equal(m.iconName, expectedIcons[m.testId], `${who}: 图标与胶囊身份一致`);
    assert.equal(m.iconColor, m.testId === PENDING_ID ? expectedWarning : expectedMuted, `${who}: 仅待确认图标为 statusWarning，其余 foregroundMuted`);
    assert.equal(m.iconSvgStroke, m.iconColor, `${who}: SVG stroke 继承图标色`);
    assert.equal(m.textColor, expectedMuted, `${who}: 文字跟随宿主 foregroundMuted`);
    assert.equal(cssRgbaNormalized(m.borderColor), expectedBorder, `${who}: 边框跟随宿主 borderAccent`);
    assert.equal(m.backgroundColor, expectedSurface1, `${who}: 常态背景跟随宿主 surface1`);
  }
}

async function inspectGoalArea(page) {
  return page.evaluate(ids => {
    const round = value => Math.round(value * 1000) / 1000;
    const rectOf = el => { const r = el.getBoundingClientRect(); return { left: round(r.left), right: round(r.right), top: round(r.top), bottom: round(r.bottom), width: round(r.width), height: round(r.height) }; };
    const panels = [...document.querySelectorAll('[data-testid="session-goal-panel"]')];
    const panel = panels[0] ?? null;
    const buttons = panel ? [...panel.querySelectorAll('[role="button"]')].map(el => ({ label: el.getAttribute('aria-label'), rect: rectOf(el), visible: el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0 })) : [];
    const pillIds = [ids.goalAttention, ids.goal];
    const goalPills = pillIds.flatMap(id => [...document.querySelectorAll(`[data-testid="${id}"]`)].map(el => ({ testId: id, text: el.textContent.trim(), ariaLabel: el.getAttribute('aria-label'), raised: el.getAttribute('data-host-popover-open') === 'true', rect: rectOf(el) })));
    return {
      panelCount: panels.length,
      panelOpen: !!panel && panel.getBoundingClientRect().width > 0 && panel.getBoundingClientRect().height > 0,
      panelRect: panel ? rectOf(panel) : null,
      panelText: panel ? panel.textContent.replace(/\s+/g, ' ').slice(0, 400) : null,
      buttons,
      editableFieldsInPanel: panel ? panel.querySelectorAll('input, textarea, [contenteditable="true"]').length : 0,
      alertTextsInPanel: panel ? [...panel.querySelectorAll('[role="alert"]')].map(el => el.textContent.trim()) : [],
      popoverCount: document.querySelectorAll('[data-ca-popover="true"]').length,
      popoverHosts: [...document.querySelectorAll('[data-host-pill-popover="true"]')].map(el => ({ pillId: el.getAttribute('data-host-pill-id'), placement: el.getAttribute('data-placement'), anchorTestId: el.getAttribute('data-anchor-testid'), rect: rectOf(el) })),
      goalPills,
      toastErrors: [...(window.__toastErrors ?? [])],
      goalCalls: window.fixture.goalCalls.map(c => ({ action: c.action, agentId: c.agentId })),
    };
  }, { goalAttention: GOAL_ATTENTION_ID, goal: GOAL_ID });
}

/** R82（派单 226）同类胶囊横扫：通用读取可见宿主胶囊、宿主帧弹层（含位置/形态/文案）与指定面板节点。 */
async function inspectPillArea(page, panelTestId = null) {
  return page.evaluate(panelId => {
    const round = value => Math.round(value * 1000) / 1000;
    const rectOf = el => { const r = el.getBoundingClientRect(); return { left: round(r.left), right: round(r.right), top: round(r.top), bottom: round(r.bottom), width: round(r.width), height: round(r.height) }; };
    const pills = [...document.querySelectorAll('[data-host-composer-pill="true"]')].map(el => ({
      testId: el.getAttribute('data-testid'), text: el.textContent.trim(), raised: el.getAttribute('data-host-popover-open') === 'true', rect: rectOf(el),
    }));
    const panels = panelId ? [...document.querySelectorAll(`[data-testid="${panelId}"]`)] : [];
    return {
      pills,
      panelCount: panelId ? panels.length : null,
      panelOpen: panelId ? panels.some(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }) : null,
      panelText: panelId && panels[0] ? panels[0].textContent.replace(/\s+/g, ' ').slice(0, 400) : null,
      popoverHosts: [...document.querySelectorAll('[data-host-pill-popover="true"]')].map(el => ({
        pillId: el.getAttribute('data-host-pill-id'), placement: el.getAttribute('data-placement'), anchorTestId: el.getAttribute('data-anchor-testid'),
        text: el.textContent.replace(/\s+/g, ' ').slice(0, 400), rect: rectOf(el),
      })),
      toastErrors: [...(window.__toastErrors ?? [])],
    };
  }, panelTestId);
}

try {
  // ---------- 1) 桌面 1280 / 手机 390 × 浅色 / 深色：两序布局、无批注间距、真实批注选区标记 ----------
  for (const view of VIEWPORTS) {
    for (const mode of MODES) {
      const tag = `${view.vp}-${mode}`;
      const tokens = hostPillTokens[mode];
      let opened;
      try {
        opened = await openCombo(browser, view);
        const { page } = opened;
        measurements[tag] = { viewport: view.viewport, compact: view.compact, mode, scenarios: {} };
        await prepareBase(page, { mode, compact: view.compact });
        await page.mouse.move(1, 1);
        const initialLayout = await collectLayout(page);
        measurements[tag].scenarios.initialNoDraft = initialLayout;

        await check(`R81 ${tag}: 无草稿时批注根 View 仍被 tagComposerPane 标记且 position absolute 零尺寸脱离排版`, async () => {
          assert.equal(initialLayout.innerWidth, view.viewport.width, `${tag}: 视口宽 ${view.viewport.width}`);
          assertVisibleOrder(`${tag} 初始无草稿`, initialLayout, [PENDING_ID, REQUIREMENT_ID, GOAL_ID]);
          assertAnnotationRootOutOfFlow(`${tag} 初始无草稿`, initialLayout);
          // 批注根 View 是轨道直接子项（真实宿主 Provider 不产生 DOM），空 View 仍存在并排在注册顺序第二位（待确认之后）。
          const children = initialLayout.trackChildren;
          assert.equal(children.length, 4, `${tag}: 轨道 DOM 应含 空批注根 View + 待确认/需求/目标三枚胶囊: ${JSON.stringify(children.map(c => [c.tag, c.testId, c.position]))}`);
          assert.equal(children[0].testId, PENDING_ID, `${tag}: 待确认仍是首个可见胶囊`);
          assert.equal(children[1].isPill, false, `${tag}: 第二位注册的批注此刻只是空根 View`);
          assert.equal(children[2].testId, REQUIREMENT_ID, `${tag}: 第三位需求紧随其后`);
          assert.equal(children[3].testId, GOAL_ID, `${tag}: 目标运行中在末位`);
          // tagComposerPane 仍把唯一祖先 pane 标记为本 agent 的作用域（根 View 完整经历挂载/useLayoutEffect/Ref 流程）。
          assert.equal(initialLayout.scope.count, 1, `${tag}: 唯一 data-ca-scope 标记`);
          assert.equal(initialLayout.scope.scopeTag, 'r81-pane', `${tag}: 标记落在包含聊天区与输入框的最近祖先 pane`);
          assert.equal(initialLayout.scope.hasOwner, true, `${tag}: 带有本实例 owner`);
          assert.equal(initialLayout.scope.scopeDataset?.agentId, 'a1', `${tag}: 标记作用域 agentId=a1`);
          assert.equal(initialLayout.markers.length, 0, `${tag}: 无草稿无选区标记`);
        });

        let annotationCreated = false;
        let selectionPos = null;
        await check(`R81 ${tag}: 真实选区右键批注可保存并出现 data-ca-marker 与批注胶囊（批注功能与选区标记正常）`, async () => {
          selectionPos = await selectAndAnnotate(page, ANNOTATION_QUESTION);
          await page.locator(`[data-testid="${ANNOTATION_ID}"]`).waitFor({ state: 'visible', timeout: 5000 });
          await page.locator(`[data-ca-marker][aria-label="打开批注：${ANNOTATION_QUESTION}"]`).waitFor({ state: 'visible', timeout: 5000 });
          await page.waitForFunction(() => window.fixture.attachmentCount('a1') === 1, null, { timeout: 5000 });
          const attached = await page.evaluate(() => window.fixture.attachmentItems('a1').map(item => ({ identifier: item.identifier, text: item.text })));
          assert.equal(attached.length, 1, `${tag}: 生成一个官方聚合附件`);
          assert.equal(attached[0].identifier, '批注 · 1', `${tag}: 聚合附件摘要同步批注计数`);
          assert.ok(attached[0].text.includes(ANNOTATION_QUESTION), `${tag}: 附件携带批注问题`);
          assert.ok(attached[0].text.includes(selectionPos.quote), `${tag}: 附件携带真实选区引用`);
          annotationCreated = true;
        });
        measurements[tag].annotationFlow = { selectionPos, annotationCreated };

        if (annotationCreated) {
          await page.mouse.move(1, 1);
          const normalDraft = await collectLayout(page);
          measurements[tag].scenarios.normalWithDraft = normalDraft;
          await saveShot(page, `${tag}-normal`);
          if (view.compact) {
            // 手机 390 轨道沿用宿主横向滚动：四枚总宽超过可视区，主截图固定在 scrollLeft=0；
            // 另存一张滚到轨道末端的补充图，完整展示排在后面的目标胶囊（不改动任何尺寸/间距）。
            const scrolled = await page.evaluate(() => {
              const scroll = document.querySelector('[data-testid="composer-track-scroll"]');
              scroll.scrollLeft = scroll.scrollWidth;
              return { scrollLeft: scroll.scrollLeft, max: scroll.scrollWidth - scroll.clientWidth };
            });
            await page.waitForTimeout(80);
            measurements[tag].normalTrackEndScroll = scrolled;
            await saveShot(page, `${tag}-normal-track-end`);
            await page.evaluate(() => { document.querySelector('[data-testid="composer-track-scroll"]').scrollLeft = 0; });
            await page.waitForTimeout(80);
          }

          await check(`R81 ${tag}: 平时顺序 待确认→批注→需求→目标（运行中在末位），四胶囊从左到右排列且命中宿主规格`, async () => {
            assertVisibleOrder(`${tag} 平时`, normalDraft, [PENDING_ID, ANNOTATION_ID, REQUIREMENT_ID, GOAL_ID]);
            assert.equal(normalDraft.pills[0].text, '问答 · 1', `${tag}: 首枚问答（R145 有待选时仅计数）`);
            assert.equal(normalDraft.pills[1].text, '批注 · 1', `${tag}: 第二枚批注（有真实草稿）`);
            assert.equal(normalDraft.pills[2].text, '需求 · 0/2', `${tag}: 第三枚需求`);
            assert.equal(normalDraft.pills[3].text, '运行中', `${tag}: 末位目标运行中`);
            assert.equal(normalDraft.pills[3].ariaLabel, '会话目标 · 运行中', `${tag}: 目标保持短标题`);
            assertGaps(`${tag} 平时有草稿`, normalDraft, 3);
            assertHostSpec(`${tag} 平时有草稿`, normalDraft, tokens, mode);
            assert.equal(normalDraft.markers.length, 1, `${tag}: 真实选区标记仍在`);
            assert.equal(normalDraft.markers[0].ariaLabel, `打开批注：${ANNOTATION_QUESTION}`, `${tag}: 标记可访问名指向草稿`);
            assert.ok(normalDraft.markers[0].rect.width > 0 && normalDraft.markers[0].rect.height > 0, `${tag}: 选区标记有实体尺寸`);
            assert.ok(normalDraft.markers[0].rect.left >= -0.5 && normalDraft.markers[0].rect.right <= view.viewport.width + 0.5, `${tag}: 选区标记完整落在视口内`);
            // 有草稿时批注根 View 回到常规流式布局（非绝对定位，参与轨道排版，包住真实胶囊）。
            const annRoot = normalDraft.annotationRoot;
            assert.ok(annRoot && annRoot.containsPill, `${tag}: 有草稿时批注根 View 包住真实批注胶囊`);
            assert.notEqual(annRoot.position, 'absolute', `${tag}: 有草稿时布局照旧（非 absolute）`);
            if (view.compact) {
              assert.equal(normalDraft.scrollLeft, 0, `${tag}: 手机未横向滚动`);
              const first = normalDraft.pills[0].rect;
              assert.ok(first.left >= -0.5 && first.right <= normalDraft.track.right + 0.5, `${tag}: 待确认完整落在未滚动的手机轨道可视区`);
            }
          });

          await check(`R81 ${tag}: R145-r2 D6 移除 QA v3 键后存量 choices 单独存在仍点亮问答胶囊且不破坏槽位顺序`, async () => {
            await page.evaluate(() => window.fixture.clearQaV3Pending('a1'));
            await page.locator(`[data-testid="${PENDING_ID}"]`).waitFor({ state: 'visible', timeout: 5000 });
            assert.equal((await page.locator(`[data-testid="${PENDING_ID}"]`).innerText()).trim(), '问答 · 1', `${tag}: 存量 choices 活跃卡独立点亮计数`);
            const legacyOnly = await collectLayout(page);
            assertVisibleOrder(`${tag} 存量 choices 单独存在`, legacyOnly, [PENDING_ID, ANNOTATION_ID, REQUIREMENT_ID, GOAL_ID]);
            // 恢复新 QA v3 种子（仍与 legacy c-1 共存，由 v3 awaiting 接管去重）
            await page.evaluate(() => window.fixture.seedQaV3Pending('a1', 'R81 问答待选'));
            await page.locator(`[data-testid="${PENDING_ID}"]`).waitFor({ state: 'visible', timeout: 5000 });
          });

          // 在面板外用真实广播把运行中目标切为已暂停：目标不再自己继续 → 应唯一地出现在批注之后、需求之前。
          await page.evaluate(({ goalText }) => { window.fixture.seedGoal('a1', goalText, { paused: true }); }, { goalText: GOAL_TEXT });
          await page.locator(`[data-testid="${GOAL_ATTENTION_ID}"]`).waitFor({ state: 'visible', timeout: 5000 });
          await page.waitForFunction(id => !document.querySelector(`[data-testid="${id}"]`), GOAL_ID, { timeout: 5000 });
          await page.mouse.move(1, 1);
          const attentionDraft = await collectLayout(page);
          measurements[tag].scenarios.attentionWithDraft = attentionDraft;
          await saveShot(page, `${tag}-attention`);
          if (view.compact) {
            const scrolled = await page.evaluate(() => {
              const scroll = document.querySelector('[data-testid="composer-track-scroll"]');
              scroll.scrollLeft = scroll.scrollWidth;
              return { scrollLeft: scroll.scrollLeft, max: scroll.scrollWidth - scroll.clientWidth };
            });
            await page.waitForTimeout(80);
            measurements[tag].attentionTrackEndScroll = scrolled;
            await saveShot(page, `${tag}-attention-track-end`);
            await page.evaluate(() => { document.querySelector('[data-testid="composer-track-scroll"]').scrollLeft = 0; });
            await page.waitForTimeout(80);
          }

          await check(`R81 ${tag}: 目标已暂停时顺序切换为 待确认→批注→目标→需求，目标位于批注之后需求之前且尺寸不变`, async () => {
            assertVisibleOrder(`${tag} 目标停下`, attentionDraft, [PENDING_ID, ANNOTATION_ID, GOAL_ATTENTION_ID, REQUIREMENT_ID]);
            assert.equal(attentionDraft.pills[0].text, '问答 · 1', `${tag}: 首枚问答（R145 有待选时仅计数）`);
            assert.equal(attentionDraft.pills[1].text, '批注 · 1', `${tag}: 第二枚批注`);
            assert.equal(attentionDraft.pills[2].text, '已暂停', `${tag}: 第三枚为不会自己继续的目标`);
            assert.equal(attentionDraft.pills[2].ariaLabel, '会话目标 · 已暂停', `${tag}: 目标停在停下位仍用同一短标题`);
            assert.equal(attentionDraft.pills[3].text, '需求 · 0/2', `${tag}: 需求被排到目标之后`);
            assert.equal(await page.evaluate(id => document.querySelectorAll(`[data-testid="${id}"]`).length, GOAL_ID), 0, `${tag}: 末位目标槽此时不渲染`);
            assert.equal(await page.evaluate(id => document.querySelectorAll(`[data-testid="${id}"]`).length, GOAL_ATTENTION_ID), 1, `${tag}: 停下位恰一枚目标`);
            assertGaps(`${tag} 目标停下有草稿`, attentionDraft, 3);
            assertHostSpec(`${tag} 目标停下有草稿`, attentionDraft, tokens, mode);
            assert.equal(attentionDraft.markers.length, 1, `${tag}: 切换目标槽不影响批注标记`);
            if (view.compact) assert.equal(attentionDraft.scrollLeft, 0, `${tag}: 手机未横向滚动`);
          });

          // 真实删除草稿（标记 → 编辑弹层 → 删除）→ 批注胶囊隐藏、标记消失、空 View 复归脱离排版。
          let annotationDeleted = false;
          await check(`R81 ${tag}: 删除草稿后批注胶囊隐藏、标记消失且空 View 重回脱离排版`, async () => {
            await deleteAnnotationViaMarker(page);
            await page.locator(`[data-testid="${ANNOTATION_ID}"]`).waitFor({ state: 'detached', timeout: 5000 });
            annotationDeleted = true;
            await page.mouse.move(1, 1);
            const afterDelete = await collectLayout(page);
            measurements[tag].scenarios.afterDelete = afterDelete;
            assert.equal(afterDelete.markers.length, 0, `${tag}: 删除后选区标记消失`);
            assert.equal(afterDelete.pills.some(p => p.testId === ANNOTATION_ID), false, `${tag}: 删除后批注胶囊隐藏`);
            assert.equal(afterDelete.scope.count, 1, `${tag}: 删除草稿后 pane 仍被本实例标记（空 View 仍挂载）`);
            assertAnnotationRootOutOfFlow(`${tag} 删除草稿后`, afterDelete);
          });
          measurements[tag].annotationFlow.annotationDeleted = annotationDeleted;

          if (annotationDeleted) {
            // 目标仍已暂停、待确认仍在 → 无草稿时：待确认 → 目标（停下位）→ 需求，空 View 不得多占一个间距。
            const attentionNoDraft = await collectLayout(page);
            measurements[tag].scenarios.attentionNoDraftWithPending = attentionNoDraft;
            await check(`R81 ${tag}: 无草稿且有目标停下时 待确认→目标→需求 间距与标准间距一致（空 View 不占位）`, async () => {
              assertVisibleOrder(`${tag} 停下位无草稿`, attentionNoDraft, [PENDING_ID, GOAL_ATTENTION_ID, REQUIREMENT_ID]);
              assertAnnotationRootOutOfFlow(`${tag} 停下位无草稿`, attentionNoDraft);
              assert.equal(attentionNoDraft.trackChildren[0].testId, PENDING_ID, `${tag}: 待确认仍是轨道首个 DOM 子项（首枚可见胶囊）`);
              assert.equal(attentionNoDraft.trackChildren[1].isPill, false, `${tag}: 空批注根 View 仍占注册位（紧随待确认）`);
              assert.equal(attentionNoDraft.trackChildren[1].position, 'absolute', `${tag}: 空批注根 View 脱离排版`);
              const gaps = assertGaps(`${tag} 停下位无草稿`, attentionNoDraft, 2);
              assert.equal(gaps[0].from, PENDING_ID, `${tag}: 首个间距必须是待确认与紧随其后的胶囊（目标）之间`);
              assert.equal(gaps[0].to, GOAL_ATTENTION_ID, `${tag}: 待确认后直接是停下位目标`);
              assert.equal(gaps[1].to, REQUIREMENT_ID, `${tag}: 最后是需求`);
              assertHostSpec(`${tag} 停下位无草稿`, attentionNoDraft, tokens, mode);
            });

            // 运行中目标回到末位（无草稿、有待确认）→ 待确认 → 需求 → 目标；待确认与需求的间距必须等于标准轨道间距。
            await page.evaluate(({ goalText }) => { window.fixture.seedGoal('a1', goalText, {}); }, { goalText: GOAL_TEXT });
            await page.waitForFunction(id => { const el = document.querySelector(`[data-testid="${id}"]`); return !!el && el.textContent.trim() === '运行中'; }, GOAL_ID, { timeout: 5000 });
            await page.waitForFunction(id => !document.querySelector(`[data-testid="${id}"]`), GOAL_ATTENTION_ID, { timeout: 5000 });
            await page.mouse.move(1, 1);
            const normalNoDraft = await collectLayout(page);
            measurements[tag].scenarios.normalNoDraftWithPending = normalNoDraft;
            await check(`R81 ${tag}: 无草稿且目标运行中时 待确认→需求→目标 间距与标准间距一致（空 View 不占位）`, async () => {
              assertVisibleOrder(`${tag} 平时无草稿`, normalNoDraft, [PENDING_ID, REQUIREMENT_ID, GOAL_ID]);
              assertAnnotationRootOutOfFlow(`${tag} 平时无草稿`, normalNoDraft);
              assert.equal(normalNoDraft.trackChildren[0].testId, PENDING_ID, `${tag}: 待确认是首个可见胶囊`);
              assert.equal(normalNoDraft.trackChildren[1].isPill, false, `${tag}: 空批注根 View 仍占注册位但在 DOM 中不占位`);
              const gaps = assertGaps(`${tag} 平时无草稿`, normalNoDraft, 2);
              assert.equal(gaps[0].from, PENDING_ID, `${tag}: 待确认后紧随的可见胶囊是需求（批注无草稿不显示）`);
              assert.equal(gaps[0].to, REQUIREMENT_ID, `${tag}: 待确认→需求相邻`);
              assert.ok(near(gaps[0].gap, gaps[1].gap, 0.06), `${tag}: 待确认→需求 与 需求→目标 间距一致`);
              assertHostSpec(`${tag} 平时无草稿`, normalNoDraft, tokens, mode);
              if (view.compact) {
                assert.equal(normalNoDraft.scrollLeft, 0, `${tag}: 手机未横向滚动`);
                const first = normalNoDraft.pills[0].rect;
                assert.ok(first.left >= -0.5 && first.right <= normalNoDraft.track.right + 0.5, `${tag}: 手机待确认完整落在轨道可视区`);
              }
            });

            // 待确认也不显示（清除全部待确认卡）→ 空批注根 View 成为首个 DOM 子项，但首枚可见胶囊必须紧贴轨道起点，无多余前置空隙。
            await page.evaluate(() => { window.fixture.clearQaV3Pending('a1'); window.fixture.clearChoices('a1'); });
            await page.locator(`[data-testid="${PENDING_ID}"]`).waitFor({ state: 'detached', timeout: 5000 });
            await page.mouse.move(1, 1);
            const normalNoPending = await collectLayout(page);
            measurements[tag].scenarios.normalNoPendingNoDraft = normalNoPending;
            await check(`R81 ${tag}: 待确认与批注都不显示时 需求为首个胶囊且紧贴轨道起点无多余前置空隙`, async () => {
              assertVisibleOrder(`${tag} 无待确认无草稿`, normalNoPending, [REQUIREMENT_ID, GOAL_ID]);
              assertAnnotationRootOutOfFlow(`${tag} 无待确认无草稿`, normalNoPending);
              assert.equal(normalNoPending.trackChildren[0].isPill, false, `${tag}: 空批注根 View 是轨道首个 DOM 子项`);
              assert.equal(normalNoPending.trackChildren[0].position, 'absolute', `${tag}: 首个 DOM 子项脱离排版`);
              const first = normalNoPending.pills[0];
              assert.equal(first.testId, REQUIREMENT_ID, `${tag}: 需求是首枚可见胶囊`);
              const leading = round3(first.rect.left - normalNoPending.track.left);
              assert.ok(near(leading, 0, 0.06), `${tag}: 首个胶囊前不得有多余空隙（应为 0px，实际 ${leading}px）`);
              assertGaps(`${tag} 无待确认无草稿`, normalNoPending, 1);
              assertHostSpec(`${tag} 无待确认无草稿`, normalNoPending, tokens, mode);
            });

            // 待确认也不显示 + 目标停下：空批注根 View 之后直接是停下位目标 → 必须紧贴轨道起点，随后才是需求。
            await page.evaluate(({ goalText }) => { window.fixture.seedGoal('a1', goalText, { paused: true }); }, { goalText: GOAL_TEXT });
            await page.waitForFunction(id => { const el = document.querySelector(`[data-testid="${id}"]`); return !!el && el.textContent.trim() === '已暂停'; }, GOAL_ATTENTION_ID, { timeout: 5000 });
            await page.mouse.move(1, 1);
            const attentionNoPending = await collectLayout(page);
            measurements[tag].scenarios.attentionNoPendingNoDraft = attentionNoPending;
            await check(`R81 ${tag}: 待确认不显示且目标停下时 目标为首个胶囊紧贴轨道起点、位于需求之前无多余前置空隙`, async () => {
              assertVisibleOrder(`${tag} 无待确认目标停下`, attentionNoPending, [GOAL_ATTENTION_ID, REQUIREMENT_ID]);
              assertAnnotationRootOutOfFlow(`${tag} 无待确认目标停下`, attentionNoPending);
              assert.equal(attentionNoPending.trackChildren[0].isPill, false, `${tag}: 空批注根 View 是轨道首个 DOM 子项`);
              assert.equal(attentionNoPending.trackChildren[0].position, 'absolute', `${tag}: 首个 DOM 子项脱离排版`);
              const first = attentionNoPending.pills[0];
              assert.equal(first.testId, GOAL_ATTENTION_ID, `${tag}: 停下位目标是首枚可见胶囊`);
              const leading = round3(first.rect.left - attentionNoPending.track.left);
              assert.ok(near(leading, 0, 0.06), `${tag}: 首个胶囊前不得有多余空隙（应为 0px，实际 ${leading}px）`);
              assertGaps(`${tag} 无待确认目标停下`, attentionNoPending, 1);
              assertHostSpec(`${tag} 无待确认目标停下`, attentionNoPending, tokens, mode);
            });
          }
        }
      } catch (error) {
        const message = sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error));
        failures.push({ name: `R81 ${tag}: prepare/render`, message });
        console.error(`FAIL ${tag} prepare/render: ${message}`);
      } finally {
        await opened?.ctx.close().catch(() => {});
      }
    }
  }

  // ---------- 2) 真实 Chromium 状态矩阵：每个可见 GoalDecisionState 恰好一枚目标胶囊且停在正确槽位 ----------
  {
    let opened;
    try {
      opened = await openCombo(browser, { viewport: { width: 1280, height: 900 }, compact: false });
      const { page } = opened;
      await prepareBase(page, { mode: 'light', compact: false });
      const now = Date.now();
      const rows = [
        { state: 'paused', slot: 'attention', status: 'running', patch: { paused: true }, title: '会话目标 · 已暂停', label: '已暂停' },
        { state: 'blocked', slot: 'attention', status: 'idle', patch: { obstruction: { reason: 'turn_failed', since: now - 1000 } }, title: '会话目标 · 受阻', label: '受阻' },
        { state: 'stopped', slot: 'attention', status: 'idle', patch: { obstruction: { reason: 'user_stopped', since: now - 1000 } }, title: '会话目标 · 已停', label: '已停' },
        { state: 'conversing', slot: 'attention', status: 'running', patch: { obstruction: { reason: 'network_timeout', since: now - 1000 } }, title: '会话目标 · 未运行', label: '未运行' },
        { state: 'waiting_user', slot: 'attention', status: 'idle', patch: {}, choices: true, title: '会话目标 · 等待你确认', label: '等待你确认' },
        { state: 'running', slot: 'rest', status: 'running', patch: {}, title: '会话目标 · 运行中', label: '运行中' },
        { state: 'waiting', slot: 'rest', status: 'idle', patch: { waitingLocal: true }, title: '会话目标 · 等待子会话', label: '等待子会话' },
        { state: 'resuming', slot: 'rest', status: 'idle', patch: { resumeRequestedAt: now - 1000 }, title: '会话目标 · 续跑中', label: '续跑中' },
        { state: 'verifying', slot: 'rest', status: 'idle', patch: { continuationIntent: { key: 'r81-verify', turnId: 't-verify', at: now + 60_000, messageId: 'session-workbench:goal-continue:r81:verify', text: '待发原文', action: 'goal-continue' } }, title: '会话目标 · 核对中', label: '核对中' },
        { state: 'waiting_retry', slot: 'rest', status: 'idle', patch: { retryPlan: { id: 'r81-retry', at: now + 600_000, reason: 'network_timeout', failures: 1, firstFailureAt: now - 1000, mode: 'transient' } }, title: '会话目标 · 等待重试' },
        { state: 'unknown', slot: 'rest', status: 'idle', patch: { lastTurn: { turnId: 't-unknown', outcome: 'unknown', at: now - 1000 } }, title: '会话目标 · 状态未知', label: '状态未知' },
      ];
      const observed = [];
      await check('R81 浏览器状态矩阵: 真实 Chromium 逐个种子 11 个可见 GoalDecisionState，每个状态恰好一枚目标胶囊且停在正确槽位', async () => {
        for (const row of rows) {
          await page.evaluate(({ goalText, row }) => {
            const fixture = window.fixture;
            fixture.setAgentStatus('a1', row.status);
            fixture.setAgentLive('a1', { status: row.status, waitingOn: 0, localWaitingOn: 0, nextTurnPending: false, pendingPermissions: [], backgroundWork: { count: 0 } });
            fixture.seedGoal('a1', goalText, row.patch);
            if (row.choices) {
              // waiting_user 决策仍由真实 choices 活跃卡集合驱动；R145 顶栏胶囊读 QA v3 权威索引，两者同时种子。
              fixture.seedChoices('a1', [{ input: { title: 'R81 状态矩阵待确认', items: [{ id: 'a', label: 'A' }], actions: [{ id: 'ok', label: '好', kind: 'primary', submitsSelections: true }] } }]);
              fixture.seedQaV3Pending('a1', 'R81 状态矩阵待选');
            } else {
              fixture.clearChoices('a1');
              fixture.clearQaV3Pending('a1');
            }
          }, { goalText: GOAL_TEXT, row });
          const expectedId = row.slot === 'attention' ? GOAL_ATTENTION_ID : GOAL_ID;
          await page.waitForFunction(id => document.querySelectorAll(`[data-testid="${id}"]`).length === 1, expectedId, { timeout: 5000 });
          // 等 React 完成两槽重渲染后再读 DOM，确认另一槽为 0。
          await page.waitForTimeout(60);
          const info = await page.evaluate(ids => {
            const goalButtons = [...document.querySelectorAll('[data-host-composer-pill="true"]')].filter(el => [ids.goal, ids.goalAttention].includes(el.getAttribute('data-testid')));
            const req = document.querySelector(`[data-testid="${ids.req}"]`);
            return {
              goalCount: goalButtons.length,
              goals: goalButtons.map(el => ({ testId: el.getAttribute('data-testid'), text: el.textContent.trim(), ariaLabel: el.getAttribute('aria-label'), left: Math.round(el.getBoundingClientRect().left * 1000) / 1000 })),
              reqLeft: req ? Math.round(req.getBoundingClientRect().left * 1000) / 1000 : null,
              visibleOrder: [...document.querySelectorAll('[data-host-composer-pill="true"]')].map(el => el.getAttribute('data-testid').split('session-workbench-').pop()),
            };
          }, { goal: GOAL_ID, goalAttention: GOAL_ATTENTION_ID, req: REQUIREMENT_ID });
          observed.push({ state: row.state, slot: row.slot, expectedId, info });
          assert.equal(info.goalCount, 1, `状态 ${row.state}: 恰好一枚目标胶囊，实际 ${JSON.stringify(info.goals)}`);
          const pill = info.goals[0];
          assert.equal(pill.testId, expectedId, `状态 ${row.state}: 必须渲染在 ${row.slot} 槽`);
          assert.equal(pill.ariaLabel, row.title, `状态 ${row.state}: 极简短标题 ${row.title}`);
          if (row.label) assert.equal(pill.text, row.label, `状态 ${row.state}: 可见短状态 ${row.label}`);
          else assert.match(pill.text, /^\d{2}:\d{2} 续跑$/, `状态 ${row.state}: 等待重试只显示本地时间+续跑`);
          if (info.reqLeft !== null) {
            if (row.slot === 'attention') assert.ok(pill.left < info.reqLeft, `状态 ${row.state}: 停下位目标必须位于需求之前 (${pill.left} < ${info.reqLeft})`);
            else assert.ok(pill.left > info.reqLeft, `状态 ${row.state}: 末位目标必须位于需求之后 (${pill.left} > ${info.reqLeft})`);
          }
        }
        measurements.browserStateMatrix = observed;
      });
    } catch (error) {
      const message = sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error));
      failures.push({ name: 'R81 浏览器状态矩阵 prepare/render', message });
      console.error(`FAIL state matrix prepare/render: ${message}`);
    } finally {
      await opened?.ctx.close().catch(() => {});
    }
  }

  // ---------- 3) 目标面板打开时状态在两组之间切换：如实记录弹层保持或关闭 ----------
  for (const view of [{ vp: 'desktop', viewport: { width: 1280, height: 900 }, compact: false }, { vp: 'mobile', viewport: { width: 390, height: 844 }, compact: true }]) {
    const tag = `goal-panel-switch-${view.vp}`;
    let opened;
    try {
      opened = await openCombo(browser, view);
      const { page } = opened;
      await prepareBase(page, { mode: 'light', compact: view.compact });
      await page.mouse.move(1, 1);
      await page.locator(`[data-testid="${GOAL_ID}"]`).click();
      const panel = page.locator('[data-testid="session-goal-panel"]');
      await panel.waitFor({ state: 'visible', timeout: 5000 });
      const initial = await inspectGoalArea(page);
      measurements[tag] = { initial };

      await check(`R81 ${tag}: 运行中目标面板已打开（末位胶囊锚定，只读面板无编辑输入）`, async () => {
        assert.equal(initial.goalPills.length, 1, `${tag}: 打开时恰一枚目标胶囊`);
        assert.equal(initial.goalPills[0].testId, GOAL_ID, `${tag}: 运行中目标在末位`);
        assert.ok(initial.goalPills[0].raised, `${tag}: 打开且锚定到本胶囊时宿主 raised`);
        assert.equal(initial.panelOpen, true, `${tag}: GoalPanel 真实可见`);
        assert.ok(initial.panelText.includes('执行：运行中'), `${tag}: 面板显示执行中: ${initial.panelText}`);
        assert.ok(initial.buttons.some(button => button.label === '暂停目标模式' && button.visible), `${tag}: 面板显示暂停按钮`);
        assert.equal(initial.editableFieldsInPanel, 0, `${tag}: 面板只读（R36 起无原地编辑输入，不存在正在编辑的目标文本）`);
        assert.equal(initial.toastErrors.length, 0, `${tag}: 初始无 toast 错误`);
      });

      // 在面板里点「暂停」：目标从末位组（rest）切到停下位组（attention）。
      await page.getByRole('button', { name: '暂停目标模式', exact: true }).click();
      await page.waitForFunction(() => window.fixture.goalCalls.some(c => c.action === 'pause'), null, { timeout: 5000 });
      await page.waitForFunction(id => { const el = document.querySelector(`[data-testid="${id}"]`); return !!el && el.textContent.trim() === '已暂停'; }, GOAL_ATTENTION_ID, { timeout: 5000 });
      await page.waitForFunction(id => !document.querySelector(`[data-testid="${id}"]`), GOAL_ID, { timeout: 5000 });
      await page.waitForTimeout(120);
      const afterPause = await inspectGoalArea(page);
      measurements[tag].afterPause = afterPause;

      await check(`R82 ${tag}: 面板内点暂停后切到停下位恰一枚目标胶囊不报错；桌面旧槽位弹层自动关闭、手机抽屉保持打开并实时刷新`, async () => {
        assert.ok(afterPause.goalCalls.some(c => c.action === 'pause'), `${tag}: 暂停 RPC 已发出并成功完成`);
        assert.equal(afterPause.goalPills.length, 1, `${tag}: 暂停后绝不出现两个目标胶囊: ${JSON.stringify(afterPause.goalPills)}`);
        assert.equal(afterPause.goalPills[0].testId, GOAL_ATTENTION_ID, `${tag}: 已暂停目标唯一渲染在批注之后需求之前的停下位`);
        assert.equal(afterPause.goalPills[0].text, '已暂停', `${tag}: 胶囊短状态更新为已暂停`);
        assert.equal(afterPause.toastErrors.length, 0, `${tag}: 暂停后无 toast 错误`);
        assert.ok(afterPause.panelCount <= 1, `${tag}: 宿主最多一个目标面板`);
        assert.equal(afterPause.alertTextsInPanel.length, 0, `${tag}: 面板内无错误提示: ${JSON.stringify(afterPause.alertTextsInPanel)}`);
        measurements[tag].popoverAfterPause = afterPause.panelOpen ? '保持打开' : '关闭';
        console.log(`OBSERVE ${tag}: 暂停后弹层${afterPause.panelOpen ? '保持打开' : '关闭'}；panelOpen=${afterPause.panelOpen} panelCount=${afterPause.panelCount} popoverHosts=${JSON.stringify(afterPause.popoverHosts)} raised=${afterPause.goalPills[0].raised}`);
        if (view.compact) {
          // R82（派单 226）：移动端/窄屏是贴底全宽抽屉，没有水平胶囊锚点，点暂停后继续实时刷新状态与主控按钮。
          assert.equal(afterPause.panelCount, 1, `${tag}: 手机抽屉保持挂载（旧槽位帧持有同一抽屉）`);
          assert.equal(afterPause.panelOpen, true, `${tag}: 手机抽屉保持打开`);
          assert.equal(afterPause.popoverHosts.length, 1, `${tag}: 手机仍只有宿主的一个底部抽屉`);
          assert.equal(afterPause.popoverHosts[0].placement, 'bottom-sheet', `${tag}: 手机弹层形态是 bottom-sheet`);
          assert.ok(afterPause.panelText.includes('执行：已暂停'), `${tag}: 保持打开的面板内容随状态更新: ${afterPause.panelText}`);
          assert.ok(afterPause.buttons.some(button => button.label === '继续目标模式' && button.visible), `${tag}: 保持打开的面板显示继续按钮`);
        } else {
          // R82（派单 226）：桌面端弹层锚定在旧槽位胶囊上；旧槽位卸载后宿主帧仍持有弹层，必须由面板在桌面端自动关闭，绝不悬停在旧锚点。
          assert.equal(afterPause.panelCount, 0, `${tag}: 桌面端旧槽位弹层已自动卸载（panelCount 必为 0）: ${JSON.stringify({ panelCount: afterPause.panelCount, popoverHosts: afterPause.popoverHosts })}`);
          assert.equal(afterPause.panelOpen, false, `${tag}: 桌面端旧槽位弹层不再可见`);
          assert.equal(afterPause.popoverHosts.length, 0, `${tag}: 宿主旧槽位帧不再残留任何弹层: ${JSON.stringify(afterPause.popoverHosts)}`);
          assert.equal(afterPause.goalPills[0].raised, false, `${tag}: 新停下位胶囊不处于 raised（没有锚定到它的弹层）`);
        }
      });
      await saveShot(page, `goal-switch-${view.vp}-after-pause`);

      // 在面板里点「继续」：桌面端旧槽位弹层已自动关闭，须重新点开第三位的「已暂停」胶囊并验证正确锚定；
      // 手机端抽屉仍打开且实时刷新，直接在同一个抽屉里点「继续」。
      let resumedFrom = null;
      let reopenedFromAttention = null;
      if (afterPause.panelOpen && afterPause.buttons.some(button => button.label === '继续目标模式' && button.visible)) {
        await page.getByRole('button', { name: '继续目标模式', exact: true }).click();
        resumedFrom = '保持打开的同一面板';
      } else {
        await page.locator(`[data-testid="${GOAL_ATTENTION_ID}"]`).click();
        await panel.waitFor({ state: 'visible', timeout: 5000 });
        await page.waitForTimeout(80);
        reopenedFromAttention = await inspectGoalArea(page);
        measurements[tag].reopenedFromAttention = reopenedFromAttention;
        await check(`R82 ${tag}: 从第三位「已暂停」胶囊重新打开面板——弹层正确打开并锚定在第三位新胶囊正上方 12px`, async () => {
          const pill = reopenedFromAttention.goalPills[0];
          assert.equal(reopenedFromAttention.panelCount, 1, `${tag}: 重新打开后恰一个目标面板`);
          assert.equal(reopenedFromAttention.panelOpen, true, `${tag}: 重新打开的面板真实可见`);
          assert.ok(reopenedFromAttention.panelText.includes('执行：已暂停'), `${tag}: 重新打开的面板显示已暂停: ${reopenedFromAttention.panelText}`);
          assert.ok(reopenedFromAttention.buttons.some(button => button.label === '继续目标模式' && button.visible), `${tag}: 重新打开的面板显示继续按钮`);
          assert.equal(pill.testId, GOAL_ATTENTION_ID, `${tag}: 第三位胶囊是停下位 session-goal-attention`);
          assert.equal(pill.raised, true, `${tag}: 弹层打开后第三位胶囊处于 raised`);
          assert.equal(reopenedFromAttention.popoverHosts.length, 1, `${tag}: 恰一个宿主弹层`);
          const host = reopenedFromAttention.popoverHosts[0];
          assert.equal(host.pillId, 'session-goal-attention', `${tag}: 弹层由第三位停下位帧持有: ${JSON.stringify(host)}`);
          assert.equal(host.anchorTestId, GOAL_ATTENTION_ID, `${tag}: 弹层锚点 testID 指向第三位新胶囊`);
          assert.equal(host.placement, 'anchored', `${tag}: 桌面端锚定弹层`);
          const expectedLeft = Math.max(8, Math.min(pill.rect.left, view.viewport.width - 8 - 440));
          assert.ok(Math.abs(host.rect.left - expectedLeft) <= 0.6, `${tag}: 弹层左缘对齐第三位胶囊锚点（期望 ${expectedLeft}，实际 ${host.rect.left}；新胶囊 left=${pill.rect.left}）`);
          assert.ok(Math.abs(host.rect.left - pill.rect.left) <= 0.6, `${tag}: 弹层左缘与第三位新胶囊 left 对齐（不再使用旧末位坐标）`);
          assert.ok(Math.abs(host.rect.bottom - (pill.rect.top - 12)) <= 0.6, `${tag}: 弹层底缘位于第三位胶囊顶缘上方 12px（期望 ${pill.rect.top - 12}，实际 ${host.rect.bottom}）`);
        });
        await saveShot(page, 'goal-switch-desktop-reopened-from-attention');
        await page.getByRole('button', { name: '继续目标模式', exact: true }).click();
        resumedFrom = '重新打开停下位胶囊后的面板';
      }
      await page.waitForFunction(() => window.fixture.goalCalls.some(c => c.action === 'resume'), null, { timeout: 5000 });
      await page.waitForFunction(id => { const el = document.querySelector(`[data-testid="${id}"]`); return !!el && el.textContent.trim() === '运行中'; }, GOAL_ID, { timeout: 5000 });
      await page.waitForFunction(id => !document.querySelector(`[data-testid="${id}"]`), GOAL_ATTENTION_ID, { timeout: 5000 });
      await page.waitForTimeout(160);
      const afterResume = await inspectGoalArea(page);
      measurements[tag].afterResume = { ...afterResume, resumedFrom };

      await check(`R82 ${tag}: 面板内点继续后（${resumedFrom}）恢复运行中末位、恰一枚目标胶囊、操作成功不报错；桌面第三位旧弹层自动关闭、手机抽屉保持打开并实时刷新`, async () => {
        assert.ok(afterResume.goalCalls.some(c => c.action === 'resume'), `${tag}: 继续 RPC 已发出并成功完成`);
        assert.equal(afterResume.goalPills.length, 1, `${tag}: 继续后绝不出现两个目标胶囊: ${JSON.stringify(afterResume.goalPills)}`);
        assert.equal(afterResume.goalPills[0].testId, GOAL_ID, `${tag}: 恢复运行中目标唯一渲染在末位（需求之后）`);
        assert.equal(afterResume.goalPills[0].text, '运行中', `${tag}: 胶囊短状态恢复运行中`);
        assert.equal(afterResume.toastErrors.length, 0, `${tag}: 继续后无 toast 错误`);
        assert.ok(afterResume.panelCount <= 1, `${tag}: 宿主最多一个目标面板`);
        assert.equal(afterResume.alertTextsInPanel.length, 0, `${tag}: 面板内无错误提示: ${JSON.stringify(afterResume.alertTextsInPanel)}`);
        measurements[tag].popoverAfterResume = afterResume.panelOpen ? '保持打开' : '关闭';
        measurements[tag].raisedAfterResume = afterResume.goalPills[0].raised;
        console.log(`OBSERVE ${tag}: 继续后弹层${afterResume.panelOpen ? '保持打开' : '关闭'}（经由 ${resumedFrom}）；panelCount=${afterResume.panelCount} popoverHosts=${JSON.stringify(afterResume.popoverHosts)} raised=${afterResume.goalPills[0].raised}`);
        if (view.compact) {
          assert.equal(afterResume.panelCount, 1, `${tag}: 手机抽屉在点继续后仍保持挂载`);
          assert.equal(afterResume.panelOpen, true, `${tag}: 手机抽屉在点继续后保持打开`);
          assert.equal(afterResume.popoverHosts.length, 1, `${tag}: 手机仍只有宿主的一个底部抽屉`);
          assert.equal(afterResume.popoverHosts[0].placement, 'bottom-sheet', `${tag}: 手机弹层形态仍是 bottom-sheet`);
          assert.ok(afterResume.panelText.includes('执行：运行中'), `${tag}: 保持打开的面板内容回到运行中: ${afterResume.panelText}`);
          assert.ok(afterResume.buttons.some(button => button.label === '暂停目标模式' && button.visible), `${tag}: 面板恢复暂停按钮`);
        } else {
          assert.equal(afterResume.panelCount, 0, `${tag}: 桌面端第三位旧槽位弹层在继续回末位后已自动卸载: ${JSON.stringify({ panelCount: afterResume.panelCount, popoverHosts: afterResume.popoverHosts })}`);
          assert.equal(afterResume.panelOpen, false, `${tag}: 桌面端第三位旧弹层不再可见`);
          assert.equal(afterResume.popoverHosts.length, 0, `${tag}: 宿主第三位旧帧不再残留任何弹层: ${JSON.stringify(afterResume.popoverHosts)}`);
          assert.equal(afterResume.goalPills[0].raised, false, `${tag}: 回末位后的新胶囊不处于 raised（没有悬停弹层）`);
        }
      });
      await saveShot(page, `goal-switch-${view.vp}-after-resume`);
    } catch (error) {
      const message = sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error));
      failures.push({ name: `R81 ${tag}: prepare/render`, message });
      console.error(`FAIL ${tag} prepare/render: ${message}`);
    } finally {
      await opened?.ctx.close().catch(() => {});
    }
  }

  // ---------- 4) R82（派单 226）：桌面端后台外部状态推送（不经面板按钮）同样自动关闭旧槽位弹层 ----------
  {
    const tag = 'R82-external-desktop';
    const viewport = { width: 1280, height: 900 };
    let opened;
    try {
      opened = await openCombo(browser, { vp: 'desktop', viewport, compact: false });
      const { page } = opened;
      await prepareBase(page, { mode: 'light', compact: false });
      const panel = page.locator('[data-testid="session-goal-panel"]');
      measurements[tag] = {};
      const noGoalMutationRpc = info => assert.equal(info.goalCalls.some(c => ['pause', 'resume', 'delete', 'set', 'update', 'complete', 'cancel'].includes(c.action)), false, `${tag}: 外部推送路径不得经面板按钮发出任何目标写 RPC`);

      await check('R82 桌面外部推送: 运行中→已暂停（rest→attention）不经按钮也自动关闭旧末位弹层，胶囊唯一移到第三位', async () => {
        await page.mouse.move(1, 1);
        await page.locator(`[data-testid="${GOAL_ID}"]`).click();
        await panel.waitFor({ state: 'visible', timeout: 5000 });
        await page.waitForTimeout(80);
        const openedInfo = await inspectGoalArea(page);
        assert.equal(openedInfo.panelCount, 1, `${tag}: 前置条件——从末位运行中胶囊打开面板`);
        await page.evaluate(({ goalText }) => { window.fixture.seedGoal('a1', goalText, { paused: true }); }, { goalText: GOAL_TEXT });
        await page.waitForFunction(id => { const el = document.querySelector(`[data-testid="${id}"]`); return !!el && el.textContent.trim() === '已暂停'; }, GOAL_ATTENTION_ID, { timeout: 5000 });
        await page.waitForFunction(id => !document.querySelector(`[data-testid="${id}"]`), GOAL_ID, { timeout: 5000 });
        await page.waitForFunction(() => document.querySelectorAll('[data-testid="session-goal-panel"]').length === 0, null, { timeout: 5000 });
        await page.waitForTimeout(120);
        const info = await inspectGoalArea(page);
        measurements[tag].runningToPaused = { opened: openedInfo, after: info };
        noGoalMutationRpc(info);
        assert.equal(info.goalPills.length, 1, `${tag}: 外部暂停后恰一枚目标胶囊: ${JSON.stringify(info.goalPills)}`);
        assert.equal(info.goalPills[0].testId, GOAL_ATTENTION_ID, `${tag}: 唯一胶囊在第三位停下位`);
        assert.equal(info.goalPills[0].text, '已暂停', `${tag}: 短状态实时更新为已暂停`);
        assert.equal(info.panelCount, 0, `${tag}: 旧末位弹层自动卸载（panelCount=0）`);
        assert.equal(info.panelOpen, false, `${tag}: 旧末位弹层不可见`);
        assert.equal(info.popoverHosts.length, 0, `${tag}: 无残留宿主弹层: ${JSON.stringify(info.popoverHosts)}`);
        assert.equal(info.goalPills[0].raised, false, `${tag}: 新胶囊无 raised`);
        assert.equal(info.toastErrors.length, 0, `${tag}: 无 toast 错误`);
        await saveShot(page, 'external-running-to-paused-closed');
      });

      await check('R82 桌面外部推送: 已暂停→运行中（attention→rest）不经按钮也自动关闭第三位旧弹层，胶囊唯一回末位', async () => {
        await page.locator(`[data-testid="${GOAL_ATTENTION_ID}"]`).click();
        await panel.waitFor({ state: 'visible', timeout: 5000 });
        await page.waitForTimeout(80);
        const openedInfo = await inspectGoalArea(page);
        assert.equal(openedInfo.panelCount, 1, `${tag}: 前置条件——从第三位已暂停胶囊打开面板`);
        assert.equal(openedInfo.popoverHosts[0]?.pillId, 'session-goal-attention', `${tag}: 前置条件——弹层由第三位帧持有`);
        await page.evaluate(({ goalText }) => { window.fixture.seedGoal('a1', goalText, {}); }, { goalText: GOAL_TEXT });
        await page.waitForFunction(id => { const el = document.querySelector(`[data-testid="${id}"]`); return !!el && el.textContent.trim() === '运行中'; }, GOAL_ID, { timeout: 5000 });
        await page.waitForFunction(id => !document.querySelector(`[data-testid="${id}"]`), GOAL_ATTENTION_ID, { timeout: 5000 });
        await page.waitForFunction(() => document.querySelectorAll('[data-testid="session-goal-panel"]').length === 0, null, { timeout: 5000 });
        await page.waitForTimeout(120);
        const info = await inspectGoalArea(page);
        measurements[tag].pausedToRunning = { opened: openedInfo, after: info };
        noGoalMutationRpc(info);
        assert.equal(info.goalPills.length, 1, `${tag}: 外部恢复后恰一枚目标胶囊`);
        assert.equal(info.goalPills[0].testId, GOAL_ID, `${tag}: 唯一胶囊回末位`);
        assert.equal(info.goalPills[0].text, '运行中', `${tag}: 短状态实时恢复运行中`);
        assert.equal(info.panelCount, 0, `${tag}: 第三位旧弹层自动卸载（panelCount=0）`);
        assert.equal(info.panelOpen, false, `${tag}: 第三位旧弹层不可见`);
        assert.equal(info.popoverHosts.length, 0, `${tag}: 无残留宿主弹层: ${JSON.stringify(info.popoverHosts)}`);
        assert.equal(info.goalPills[0].raised, false, `${tag}: 末位新胶囊无 raised`);
        await saveShot(page, 'external-paused-to-running-closed');
      });

      await check('R82 桌面外部推送: 运行中→已停（rest→attention，user_stopped）同样自动关闭旧末位弹层', async () => {
        // 先清掉 prepareBase 的待确认卡：有未答卡时非 running 的实时状态按唯一 decide() 优先判为 waiting_user（等待你确认）；
        // 本用例专测 user_stopped → stopped（已停）这一 rest→attention 后台推送路径。
        await page.evaluate(() => { window.fixture.clearQaV3Pending('a1'); window.fixture.clearChoices('a1'); });
        await page.locator(`[data-testid="${PENDING_ID}"]`).waitFor({ state: 'detached', timeout: 5000 });
        await page.mouse.move(1, 1);
        await page.locator(`[data-testid="${GOAL_ID}"]`).click();
        await panel.waitFor({ state: 'visible', timeout: 5000 });
        await page.waitForTimeout(80);
        const openedInfo = await inspectGoalArea(page);
        assert.equal(openedInfo.panelCount, 1, `${tag}: 前置条件——再次从末位运行中胶囊打开面板`);
        await page.evaluate(({ goalText }) => {
          const fixture = window.fixture;
          fixture.setAgentStatus('a1', 'idle');
          fixture.seedGoal('a1', goalText, { obstruction: { reason: 'user_stopped', since: Date.now() - 1000 } });
        }, { goalText: GOAL_TEXT });
        await page.waitForFunction(id => { const el = document.querySelector(`[data-testid="${id}"]`); return !!el && el.textContent.trim() === '已停'; }, GOAL_ATTENTION_ID, { timeout: 5000 });
        await page.waitForFunction(id => !document.querySelector(`[data-testid="${id}"]`), GOAL_ID, { timeout: 5000 });
        await page.waitForFunction(() => document.querySelectorAll('[data-testid="session-goal-panel"]').length === 0, null, { timeout: 5000 });
        await page.waitForTimeout(120);
        const info = await inspectGoalArea(page);
        measurements[tag].runningToStopped = { opened: openedInfo, after: info };
        noGoalMutationRpc(info);
        assert.equal(info.goalPills.length, 1, `${tag}: 外部已停后恰一枚目标胶囊`);
        assert.equal(info.goalPills[0].testId, GOAL_ATTENTION_ID, `${tag}: 已停目标唯一渲染在第三位停下位`);
        assert.equal(info.goalPills[0].text, '已停', `${tag}: 短状态实时更新为已停`);
        assert.equal(info.panelCount, 0, `${tag}: 旧末位弹层自动卸载`);
        assert.equal(info.popoverHosts.length, 0, `${tag}: 无残留宿主弹层: ${JSON.stringify(info.popoverHosts)}`);
        assert.equal(info.goalPills[0].raised, false, `${tag}: 新胶囊无 raised`);
        await saveShot(page, 'external-running-to-stopped-closed');
      });
    } catch (error) {
      const message = sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error));
      failures.push({ name: `R82 桌面外部推送 prepare/render`, message });
      console.error(`FAIL ${tag} prepare/render: ${message}`);
    } finally {
      await opened?.ctx.close().catch(() => {});
    }
  }

  // ---------- 5) R82 桌面端报错态保护（R2-G5-04）：!goal && error 时弹层保留展示错误与关闭按钮，不被自动误关 ----------
  {
    const tag = 'R82-error-desktop';
    let opened;
    try {
      opened = await openCombo(browser, { vp: 'desktop', viewport: { width: 1280, height: 900 }, compact: false });
      const { page } = opened;
      await prepareBase(page, { mode: 'light', compact: false });
      const panel = page.locator('[data-testid="session-goal-panel"]');
      await page.mouse.move(1, 1);
      await page.locator(`[data-testid="${GOAL_ID}"]`).click();
      await panel.waitFor({ state: 'visible', timeout: 5000 });
      await page.waitForTimeout(80);

      await check('R82 桌面报错保护（R2-G5-04）: 清除成功但退出发送失败、目标已隐藏时面板保留展示脱敏错误与关闭按钮，不被自动误关', async () => {
        await page.evaluate(() => window.fixture.failNextGoalRpc('目标已删除，但退出指令发送失败：宿主暂时不可用', { clearGoal: true }));
        await page.getByRole('button', { name: '清除会话目标', exact: true }).click();
        await page.getByRole('button', { name: '确认清除会话目标', exact: true }).click();
        await page.waitForFunction(() => window.fixture.goalCalls.some(c => c.action === 'delete'), null, { timeout: 5000 });
        await page.waitForFunction(() => {
          const el = document.querySelector('[data-testid="session-goal-panel"]');
          return !!el && el.textContent.includes('目标已删除') && el.textContent.includes('退出指令发送失败');
        }, null, { timeout: 5000 });
        // 留出多轮 effect/微任务时间：若桌面自动关闭未尊重 error 保护，弹层此时已被宿主卸载。
        await page.waitForTimeout(240);
        const info = await inspectGoalArea(page);
        measurements[tag] = { info };
        assert.ok(info.goalCalls.some(c => c.action === 'delete'), `${tag}: delete RPC 已发出并失败`);
        assert.equal(info.goalPills.length, 0, `${tag}: 目标已被宿主广播置为已删除/隐藏，两槽均无目标胶囊`);
        assert.equal(info.panelCount, 1, `${tag}: R2-G5-04——报错态旧槽位弹层必须保留挂载`);
        assert.equal(info.panelOpen, true, `${tag}: R2-G5-04——报错态弹层仍可见`);
        assert.equal(info.popoverHosts.length, 1, `${tag}: 宿主帧仍持有唯一报错弹层`);
        assert.ok(info.alertTextsInPanel.some(text => text.includes('目标已删除') && text.includes('退出指令发送失败')), `${tag}: 面板内展示脱敏后的退出失败错误: ${JSON.stringify(info.alertTextsInPanel)}`);
        assert.ok(!info.panelText.includes('正在读取会话目标'), `${tag}: 报错态不得退化为读取占位: ${info.panelText}`);
        assert.ok(info.buttons.some(button => button.label === '关闭目标面板' && button.visible), `${tag}: 报错态保留关闭按钮`);
        await saveShot(page, 'error-state-kept');
        await page.getByRole('button', { name: '关闭目标面板', exact: true }).click();
        await page.waitForFunction(() => document.querySelectorAll('[data-testid="session-goal-panel"]').length === 0, null, { timeout: 5000 });
        await page.waitForTimeout(80);
        const closed = await inspectGoalArea(page);
        measurements[tag].afterManualClose = closed;
        assert.equal(closed.panelCount, 0, `${tag}: 用户点关闭按钮后才关闭`);
        assert.equal(closed.popoverHosts.length, 0, `${tag}: 用户关闭后无残留弹层`);
      });
    } catch (error) {
      const message = sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error));
      failures.push({ name: `R82 桌面报错保护 prepare/render`, message });
      console.error(`FAIL ${tag} prepare/render: ${message}`);
    } finally {
      await opened?.ctx.close().catch(() => {});
    }
  }

  // ---------- 6) R82 同类胶囊横扫（真实 Chromium）：需求胶囊与批注胶囊在宿主帧内隐藏后是否残留旧锚点弹层 ----------
  for (const view of [{ vp: 'desktop', viewport: { width: 1280, height: 900 }, compact: false }, { vp: 'mobile', viewport: { width: 390, height: 844 }, compact: true }]) {
    const reqTag = `R82-requirement-${view.vp}`;
    let reqOpened;
    try {
      reqOpened = await openCombo(browser, view);
      const { page } = reqOpened;
      await prepareBase(page, { mode: 'light', compact: view.compact });
      await page.mouse.move(1, 1);
      await check(`R82 同类横扫 ${reqTag}: 需求胶囊因外部状态隐藏后，桌面旧锚点弹层自动关闭、手机抽屉保持打开并实时刷新为空态`, async () => {
        await page.locator(`[data-testid="${REQUIREMENT_ID}"]`).click();
        await page.locator('[data-testid="requirement-checklist-panel"]').waitFor({ state: 'visible', timeout: 5000 });
        await page.waitForTimeout(80);
        const openedInfo = await inspectPillArea(page, 'requirement-checklist-panel');
        assert.equal(openedInfo.popoverHosts.length, 1, `${reqTag}: 前置条件——需求面板已打开且有宿主弹层`);
        assert.equal(openedInfo.popoverHosts[0].pillId, 'requirement-checklist', `${reqTag}: 弹层由需求胶囊帧持有`);
        assert.equal(openedInfo.pills.some(p => p.testId === REQUIREMENT_ID && p.raised), true, `${reqTag}: 打开时需求胶囊 raised`);
        // 外部状态推送：会话需求文档被移除/清空 → 需求胶囊隐藏。面板内没有任何按钮被点击。
        await page.evaluate(() => window.fixture.removeRequirements('a1'));
        await page.locator(`[data-testid="${REQUIREMENT_ID}"]`).waitFor({ state: 'detached', timeout: 5000 });
        if (view.compact) {
          await page.waitForFunction(() => { const el = document.querySelector('[data-testid="requirement-checklist-panel"]'); return !!el && el.textContent.includes('暂无需求'); }, null, { timeout: 5000 });
        } else {
          await page.waitForFunction(() => document.querySelectorAll('[data-testid="requirement-checklist-panel"]').length === 0, null, { timeout: 5000 });
        }
        await page.waitForTimeout(160);
        const info = await inspectPillArea(page, 'requirement-checklist-panel');
        measurements[reqTag] = { opened: openedInfo, after: info };
        assert.equal(info.pills.some(p => p.testId === REQUIREMENT_ID), false, `${reqTag}: 需求胶囊已隐藏`);
        assert.equal(info.toastErrors.length, 0, `${reqTag}: 无 toast 错误`);
        if (view.compact) {
          assert.equal(info.panelCount, 1, `${reqTag}: 手机底部抽屉保持挂载`);
          assert.equal(info.panelOpen, true, `${reqTag}: 手机底部抽屉保持打开`);
          assert.equal(info.popoverHosts.length, 1, `${reqTag}: 手机仍只有宿主的一个底部抽屉`);
          assert.equal(info.popoverHosts[0].placement, 'bottom-sheet', `${reqTag}: 手机弹层形态是 bottom-sheet`);
          assert.ok(info.panelText.includes('暂无需求'), `${reqTag}: 抽屉内容实时刷新为空态: ${info.panelText}`);
        } else {
          assert.equal(info.panelCount, 0, `${reqTag}: 桌面端需求胶囊隐藏后旧弹层自动卸载（不悬停旧锚点）: ${JSON.stringify({ panelCount: info.panelCount, popoverHosts: info.popoverHosts })}`);
          assert.equal(info.panelOpen, false, `${reqTag}: 桌面端旧需求弹层不再可见`);
          assert.equal(info.popoverHosts.length, 0, `${reqTag}: 宿主需求胶囊帧不再残留弹层: ${JSON.stringify(info.popoverHosts)}`);
        }
        await saveShot(page, `requirement-${view.vp}-after-external-hide`);
      });
    } catch (error) {
      const message = sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error));
      failures.push({ name: `R82 同类横扫 ${reqTag} prepare/render`, message });
      console.error(`FAIL ${reqTag} prepare/render: ${message}`);
    } finally {
      await reqOpened?.ctx.close().catch(() => {});
    }

    const annTag = `R82-annotations-${view.vp}`;
    let annOpened;
    try {
      annOpened = await openCombo(browser, view);
      const { page } = annOpened;
      await prepareBase(page, { mode: 'light', compact: view.compact });
      await page.mouse.move(1, 1);
      await check(`R82 同类横扫 ${annTag}: 批注草稿清空、批注胶囊隐藏后，桌面旧锚点管理弹层自动关闭、手机抽屉保持打开并实时刷新为 0 条`, async () => {
        await page.evaluate(async () => { await window.fixture.seedAnnotationDraft('a1', 'R82 批注管理弹层锚点验证草稿'); });
        await page.locator(`[data-testid="${ANNOTATION_ID}"]`).waitFor({ state: 'visible', timeout: 5000 });
        await page.waitForFunction(() => window.fixture.attachmentCount('a1') === 1, null, { timeout: 5000 });
        // 等宿主发布渲染快照、批注会话完成一次真实观察（之后移除附件才会进入清理草稿路径）。
        await page.waitForFunction(() => window.fixture.attachmentScans > 0, null, { timeout: 5000 });
        await page.waitForTimeout(220);
        await page.mouse.move(1, 1);
        await page.locator(`[data-testid="${ANNOTATION_ID}"]`).click();
        await page.waitForFunction(() => { const el = document.querySelector('[data-host-pill-popover="true"][data-host-pill-id="annotations"]'); return !!el && el.textContent.includes('1 条批注'); }, null, { timeout: 5000 });
        await page.waitForTimeout(80);
        const openedInfo = await inspectPillArea(page);
        assert.equal(openedInfo.popoverHosts.length, 1, `${annTag}: 前置条件——批注管理弹层已打开`);
        assert.equal(openedInfo.popoverHosts[0].pillId, 'annotations', `${annTag}: 弹层由批注胶囊帧持有`);
        assert.equal(openedInfo.pills.some(p => p.testId === ANNOTATION_ID && p.raised), true, `${annTag}: 打开时批注胶囊 raised`);
        // 真实外部路径：用户从输入框移除官方聚合附件 → 批注对账清理草稿 → 批注胶囊隐藏（不经管理弹层内按钮）。
        await page.evaluate(() => window.fixture.removePluginAttachment('a1'));
        await page.locator(`[data-testid="${ANNOTATION_ID}"]`).waitFor({ state: 'detached', timeout: 5000 });
        if (view.compact) {
          await page.waitForFunction(() => { const el = document.querySelector('[data-host-pill-popover="true"][data-host-pill-id="annotations"]'); return !!el && el.textContent.includes('0 条批注'); }, null, { timeout: 5000 });
        } else {
          await page.waitForFunction(() => !document.querySelector('[data-host-pill-popover="true"][data-host-pill-id="annotations"]'), null, { timeout: 5000 });
        }
        await page.waitForTimeout(160);
        const info = await inspectPillArea(page);
        measurements[annTag] = { opened: openedInfo, after: info };
        assert.equal(info.pills.some(p => p.testId === ANNOTATION_ID), false, `${annTag}: 批注胶囊已隐藏（0 草稿）`);
        assert.equal(info.toastErrors.length, 0, `${annTag}: 无 toast 错误`);
        if (view.compact) {
          assert.equal(info.popoverHosts.length, 1, `${annTag}: 手机底部抽屉保持挂载`);
          assert.equal(info.popoverHosts[0].placement, 'bottom-sheet', `${annTag}: 手机弹层形态是 bottom-sheet`);
          assert.ok(info.popoverHosts[0].text.includes('0 条批注') && info.popoverHosts[0].text.includes('暂无待发送批注'), `${annTag}: 抽屉内容实时刷新为 0 条: ${info.popoverHosts[0].text}`);
        } else {
          assert.equal(info.popoverHosts.length, 0, `${annTag}: 桌面端批注胶囊隐藏后旧管理弹层自动卸载（不悬停旧锚点）: ${JSON.stringify(info.popoverHosts)}`);
        }
        await saveShot(page, `annotations-${view.vp}-after-external-hide`);
      });
    } catch (error) {
      const message = sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error));
      failures.push({ name: `R82 同类横扫 ${annTag} prepare/render`, message });
      console.error(`FAIL ${annTag} prepare/render: ${message}`);
    } finally {
      await annOpened?.ctx.close().catch(() => {});
    }
  }
} catch (error) {
  failures.push({ name: 'R81 顶层异常', message: sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error)) });
  console.error('[choices-r81-browser] top-level error:', error);
} finally {
  if (errors.length) {
    console.error('PAGE ERRORS:\n' + errors.join('\n'));
    failures.push({ name: 'pageerror', message: sanitizeError(errors.join('\n')) });
  }
  await writeFile(join(evidenceDir, `${prefix}-measurements.json`), JSON.stringify({
    generatedAt: new Date().toISOString(),
    source: 'tests/choices-r81-browser.mjs',
    hostContract: {
      bundle: 'D:/software/Paseo/resources/app-dist/_expo/static/js/web/index-dce8ff286672cf877bc45ef7a9c5ed08.js',
      modules: { ComposerPill: 2263, Pill: 2265, PluginComposerPillItems: 3680 },
      note: 'Pill/ComposerPill 规格取自本机已装 Paseo 0.22.4 客户端 bundle；R81 额外只读核实模块 3680 PluginComposerPillItems：每个注册项独立帧持有 popover/popoverOpen 状态，Provider 不产生 DOM，目标胶囊返回 null 时该帧不渲染按钮。',
    },
    screenshotPrefix: prefix,
    passed, total, failures, measurements,
  }, null, 2), 'utf8');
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
  if (teardownNotes.length > 0) console.warn(`choices-r81-browser teardown diagnostics (main result unaffected): ${teardownNotes.join(' | ').slice(0, 300)}`);
}

if (failures.length > 0) {
  console.error(`[choices-r81-browser] FAIL ${failures.length} failure(s), ${passed}/${total} checks passed (desktop 1280 + mobile 390, light + dark), evidence: ${evidenceDir}`);
  process.exitCode = 1;
} else {
  console.log(`[choices-r81-browser] PASS ${passed}/${total} checks (desktop 1280 + mobile 390, light + dark), screenshots prefix "${prefix}", evidence: ${evidenceDir}`);
}
