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
 * R80（派单 221）真实无头 Chromium E2E：
 * 桌面 1280 与手机 390、浅色与深色下，挂载统一入口 contribute 注册的四个真实胶囊组件
 * （待确认/目标/需求/批注），由忠实宿主 ComposerPill 替身（真实 0.22.4 Pill 规格）渲染：
 * - 待确认直接复用宿主 ComposerPill：高度、字号、字重、左右内边距、图标尺寸、圆角、边框宽度与其它三个宿主胶囊相等且命中真实规格；
 * - 橙色只保留在待确认图标（statusWarning），文字/边框/背景跟随宿主，与其它胶囊一致；
 * - 注册顺序即宿主渲染顺序：R81（派单 223）起平时顺序为 待确认 → 批注 → 需求 → 目标（运行中/其余状态的目标在末位），
 *   本文件四胶囊同屏夹具使用运行中目标 + 一条批注草稿，故断言从左到右 x 严格递增的可见顺序为 待确认→批注→需求→目标；
 * - 手机 390 宽度下不滚动即可完整看到排在最前的待确认胶囊（轨道 scrollLeft=0、整胶囊与文字均在可见区域且未被截断）；
 * - 宿主接管悬停/打开态（surface2）与弹层：桌面弹层固定锚定在待确认胶囊上方 12px，手机仍为贴底抽屉；点击打开原待确认面板，关闭后恢复。
 *
 * 环境变量：
 * - R80_EVIDENCE_DIR：证据目录（截图 + 实测 JSON），默认系统临时目录；
 * - R80_SCREENSHOT_PREFIX：截图/实测文件名前缀（before/after），默认 r80。
 */
const bundle = await build({
  entryPoints: ['tests/choices-r80-fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline',
  plugins: [{
    name: 'r80-host',
    setup(builder) {
      builder.onResolve({ filter: /^(browser-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'r80-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'r80-test' }, async () => ({ contents: await (await import('node:fs/promises')).readFile('tests/browser-host.jsx', 'utf8'), loader: 'jsx', resolveDir: process.cwd() }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body,#root{margin:0;padding:0}body{background:#fff}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.R80_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-choices-r80-evidence');
const prefix = process.env.R80_SCREENSHOT_PREFIX?.trim() || 'r80';
await mkdir(evidenceDir, { recursive: true });

const PENDING_ID = 'plugin-composer-pill-session-workbench-choices-pending';
// R81（派单 223）：平时顺序 待确认 → 批注 → 需求 → 目标（运行中目标在末位 session-goal）。
const PILL_IDS = [
  PENDING_ID,
  'plugin-composer-pill-session-workbench-annotations',
  'plugin-composer-pill-session-workbench-requirement-checklist',
  'plugin-composer-pill-session-workbench-session-goal',
];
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
  } catch (error) {
    const message = String(error instanceof Error ? error.stack ?? error.message : error).split(homedir()).join('~');
    failures.push({ name, message: sanitizeError(message) });
    console.error(`FAIL ${total}: ${name}\n  ${sanitizeError(message)}`);
  }
}

const rgb = hex => { const [r, g, b] = hexToRgb(hex); return `rgb(${r}, ${g}, ${b})`; };
// Chromium 的 getComputedStyle 把 rgba alpha 序列化为两位小数（0.059 → 0.06）；比较时按相同精度归一。
const cssRgbaNormalized = value => {
  const match = /^rgba?\((.+)\)$/.exec(value);
  if (!match) return value;
  const parts = match[1].split(',').map(part => part.trim());
  if (parts.length !== 4) return value;
  return `rgba(${Number(parts[0])}, ${Number(parts[1])}, ${Number(parts[2])}, ${Number(Number(parts[3]).toFixed(2))})`;
};
const pendingButton = page => page.getByRole('button', { name: /^问答 · \d+$/ });
// R145：choices-pending 槽位现在是官方「问答 · N」胶囊 + 极简单列 qa-inbox-root 弹层；旧 R122 双区面板退役。
const pendingPanel = page => page.locator('[data-testid="qa-inbox-root"]');

function multiInput(title) {
  return {
    title,
    hint: '勾选后提交，卡片会保留在时间线并实时同步状态',
    items: [
      { id: 'opt-a', label: '条目 A：整理发布说明' },
      { id: 'opt-b', label: '条目 B：补充回归报告' },
      { id: 'opt-c', label: '条目 C：同步下周排期' },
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
  return { ctx, page };
}

async function prepare(page, { mode, compact }) {
  await page.evaluate(({ mode: themeMode, compact: isCompact, input }) => {
    window.fixture.setTheme(themeMode);
    window.fixture.setLayout({ compact: isCompact, platform: isCompact ? 'ios' : 'web' });
    window.fixture.setAgentStatus('a1', 'running');
    // R111：真实观察可用时必须已有该会话完整 live 快照（waitingOn/localWaitingOn/nextTurnPending/pendingPermissions），
    // 未知字段不得当作 0 推断运行中；此夹具目标是确定运行中状态，故显式提供宿主全量字段。
    window.fixture.setAgentLive('a1', { status: 'running', waitingOn: 0, localWaitingOn: 0, nextTurnPending: false, pendingPermissions: [], backgroundWork: { count: 0 } });
    window.fixture.seedGoal('a1', 'R80 验证顶栏胶囊对齐与重要信息优先展示');
    window.fixture.seedRequirements('a1', [
      { title: 'R80 待确认胶囊直接复用宿主 ComposerPill', status: 'in_progress' },
      { title: 'R80 重要胶囊排在前面', status: 'pending' },
    ]);
    // R145-r2 D6：真实回归存量 choices 单独存在，同时保留新 QA v3；c-1 由 v3 awaiting 接管不重复计数。
    window.fixture.seedChoices('a1', [{ input, opts: { cardId: 'c-1' } }]);
    window.fixture.seedQaV3Pending('a1', input.title);
  }, { mode, compact, input: multiInput('R80 四胶囊同屏：请选择要写入日报的内容') });
  await page.evaluate(() => window.fixture.seedAnnotationDraft('a1', 'R80 批注草稿：验证第四枚胶囊'));
  for (const id of PILL_IDS) {
    if (id === PENDING_ID) {
      // 修改前旧自绘胶囊没有宿主 testID，但仍有 role=button + label；新实现由宿主提供 testID。
      await pendingButton(page).waitFor({ state: 'visible', timeout: 4000 });
      continue;
    }
    try {
      await page.locator(`[data-testid="${id}"]`).waitFor({ state: 'visible', timeout: 4000 });
    } catch (error) {
      const dom = await page.evaluate(() => [...document.querySelectorAll('[data-host-composer-pill], [role="button"]')].map(el => ({ testId: el.getAttribute('data-testid'), label: el.getAttribute('aria-label'), text: el.textContent?.trim().slice(0, 40) })));
      await writeFile(join(evidenceDir, `${prefix}-debug.json`), JSON.stringify({ missing: id, dom, pageErrors: errors.slice(-5), body: await page.evaluate(() => document.body.innerText.slice(0, 800)) }, null, 2), 'utf8');
      throw new Error(`${id} 未出现；DOM 胶囊=${JSON.stringify(dom)}；pageErrors=${JSON.stringify(errors.slice(-3))}；cause=${error.message}`);
    }
  }
  await pendingButton(page).waitFor({ state: 'visible' });
}

async function collectMetrics(page) {
  return page.evaluate(() => {
    const round = value => Math.round(value * 1000) / 1000;
    const rectOf = el => {
      const r = el.getBoundingClientRect();
      return { x: round(r.x), y: round(r.y), left: round(r.left), right: round(r.right), top: round(r.top), bottom: round(r.bottom), width: round(r.width), height: round(r.height) };
    };
    // 修改前旧自绘待确认胶囊不带 data-host-composer-pill，仅以旧 testID 识别以便留痕修改前真实实测值。
    return [...document.querySelectorAll('[data-host-composer-pill="true"], [data-testid="choices-pending-pill"]')].map(button => {
      const cs = getComputedStyle(button);
      const label = button.querySelector('[data-composer-pill-label="true"]') ?? button.querySelector('span:not([data-icon])');
      const labelCs = getComputedStyle(label);
      let iconBox = button.querySelector('[data-host-pill-icon="true"]');
      let glyph = iconBox?.querySelector('[data-icon]') ?? null;
      if (!iconBox) { glyph = button.querySelector('[data-icon]'); iconBox = glyph; }
      const svg = iconBox?.querySelector('svg') ?? glyph?.querySelector('svg') ?? null;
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
  });
}

async function waitBackground(page, expected) {
  await page.waitForFunction(({ id, color }) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    return !!el && getComputedStyle(el).backgroundColor === color;
  }, { id: PENDING_ID, color: expected }, { timeout: 3000 });
}

async function saveShot(page, name) {
  await page.screenshot({ path: join(evidenceDir, `${prefix}-${name}.png`), fullPage: false });
}

try {
  // ---------- 0) 先统一留痕：修改前/后的手机与桌面截图（四胶囊同屏 + 待确认弹层打开态），不依赖断言是否通过 ----------
  for (const view of VIEWPORTS) {
    for (const mode of MODES) {
      const tag = `${view.vp}-${mode}`;
      let opened;
      try {
        opened = await openCombo(browser, view);
        const { page } = opened;
        await prepare(page, { mode, compact: view.compact });
        await saveShot(page, `${tag}-pills`);
        await pendingButton(page).click();
        await pendingPanel(page).waitFor({ state: 'visible' });
        await saveShot(page, `${tag}-pending-open`);
      } catch (error) {
        const message = sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error));
        failures.push({ name: `R80 截图留痕 ${tag}`, message });
        console.error(`FAIL screenshot ${tag}: ${message}`);
      } finally {
        await opened?.ctx.close().catch(() => {});
      }
    }
  }

  // ---------- 1) 断言矩阵：桌面 1280 / 手机 390 × 浅色 / 深色 ----------
  for (const view of VIEWPORTS) {
    for (const mode of MODES) {
      const tag = `${view.vp}-${mode}`;
      const tokens = hostPillTokens[mode];
      const expectedWarning = rgb((mode === 'dark' ? darkTheme : lightTheme).colors.statusWarning);
      const expectedMuted = rgb(tokens.colors.foregroundMuted);
      const expectedSurface1 = rgb(tokens.colors.surface1);
      const expectedSurface2 = rgb(tokens.colors.surface2);
      const expectedBorder = cssRgbaNormalized(tokens.colors.borderAccent);
      let opened;
      try {
        opened = await openCombo(browser, view);
        const { page } = opened;
        await prepare(page, { mode, compact: view.compact });
        let metrics = await collectMetrics(page);
        measurements[tag] = { viewport: view.viewport, compact: view.compact, mode, expected: tokens, pills: metrics };

        await check(`R80 ${tag}: 四胶囊统一复用宿主 ComposerPill，按 R81 平时顺序从待确认→批注→需求→目标 注册并从左到右排列`, async () => {
          assert.deepEqual(metrics.map(m => m.testId), PILL_IDS, `DOM 顺序必须等于注册顺序（宿主按注册顺序渲染）: ${JSON.stringify(metrics.map(m => m.testId))}`);
          assert.equal(metrics[0].text, '问答 · 1', '最前且唯一橙色的必须是问答胶囊（R145 有待选时仅计数）');
          assert.equal(metrics[0].ariaLabel, '问答 · 1', '宿主以 label 作为可访问名');
          assert.equal(metrics[1].text, '批注 · 1', '第二枚必须是批注胶囊（有待发送批注草稿）');
          assert.equal(metrics[1].ariaLabel, '聊天批注', '批注胶囊沿用宿主 title 可访问名');
          assert.equal(metrics[2].text, '需求 · 0/2', '第三枚必须是需求胶囊');
          assert.ok(metrics[3].text.length > 0, '最后必须是会话目标胶囊（运行中在末位，宿主 label 短状态）');
          assert.equal(metrics[3].ariaLabel, '会话目标 · 运行中', '末位目标胶囊 title 为极简短标题');
          assert.ok(metrics.every(m => m.width > 0 && m.height > 0), '四枚胶囊均真实渲染');
          for (let i = 1; i < metrics.length; i += 1) {
            assert.ok(metrics[i].rect.left > metrics[i - 1].rect.left, `从左到右 x 必须严格递增: ${metrics.map(m => `${m.text}@${m.rect.left}`).join(' | ')}`);
          }
          if (!view.compact) {
            for (const m of metrics) {
              assert.ok(m.rect.left >= 0 && m.rect.right <= view.viewport.width + 0.5, `桌面 1280 内四枚胶囊应完整可见: ${m.text} ${JSON.stringify(m.rect)}`);
              assert.ok(m.labelScrollWidth <= m.labelClientWidth + 0.5, `桌面 1280 内胶囊文字不应截断: ${m.text}`);
            }
          }
        });

        await check(`R80 ${tag}: 待确认与目标/需求/批注胶囊的高度、字号、字重、左右内边距、图标尺寸、圆角、边框宽度全部相等并命中宿主 0.22.4 规格`, async () => {
          metrics = await collectMetrics(page);
          measurements[tag].pills = metrics;
          const equalFields = ['height', 'fontSize', 'fontWeight', 'lineHeight', 'paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom', 'gap', 'borderRadius', 'borderWidth'];
          for (const field of equalFields) {
            const values = [...new Set(metrics.map(m => String(m[field])))];
            assert.equal(values.length, 1, `${field} 四胶囊必须完全相等: ${JSON.stringify(metrics.map(m => [m.testId, m[field]]))}`);
          }
          for (const field of ['iconSize', 'iconBoxSize', 'iconSvgSize']) {
            const values = [...new Set(metrics.map(m => `${m[field].width}x${m[field].height}`))];
            assert.equal(values.length, 1, `${field} 四胶囊图标尺寸必须完全相等: ${JSON.stringify(metrics.map(m => [m.text, m[field]]))}`);
          }
          for (const m of metrics) {
            const who = `${tag} ${m.text}`;
            assert.equal(m.minHeight, '32px', `${who}: 宿主 minHeight 32（桌面/手机一致）`);
            assert.equal(m.height, tokens.minHeight, `${who}: 实际渲染高度 ${tokens.minHeight}`);
            assert.equal(m.maxWidth, '160px', `${who}: 宿主 maxWidth 160`);
            assert.equal(m.flexShrink, '1', `${who}: 宿主 flexShrink 1`);
            assert.equal(m.minWidth, '0px', `${who}: 宿主 minWidth 0`);
            // 轨道是 flex 容器，按 CSS 规范子项 inline-flex 被块化为 flex 计算值；仍是横向内部布局。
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
          }
          assert.equal(metrics[0].labelScrollWidth <= metrics[0].labelClientWidth + 0.5, true, `${tag}: 待确认文字完整显示 ${metrics[0].labelScrollWidth}/${metrics[0].labelClientWidth}`);
        });

        await check(`R80 ${tag}: 橙色只保留在待确认图标（statusWarning），文字/边框/背景与其它三枚一致跟随宿主`, async () => {
          metrics = measurements[tag].pills;
          const pending = metrics[0];
          assert.equal(pending.iconName, 'MessageSquareText', '待确认图标为 MessageSquareText');
          assert.equal(pending.iconColor, expectedWarning, `${tag}: 待确认图标取宿主主题 statusWarning`);
          assert.equal(pending.iconSvgStroke, expectedWarning, `${tag}: SVG stroke 继承 statusWarning`);
          for (let i = 1; i < metrics.length; i += 1) {
            assert.equal(metrics[i].iconColor, expectedMuted, `${tag}: 其它胶囊图标保持宿主 foregroundMuted (${metrics[i].text})`);
          }
          assert.deepEqual(metrics.map(m => m.iconName), ['MessageSquareText', 'MessageSquareText', 'ClipboardList', 'Target'], '四枚胶囊均使用真实 Lucide 图标（待确认/批注 MessageSquareText、需求 ClipboardList、目标 Target）');
          for (const m of metrics) {
            assert.equal(m.textColor, expectedMuted, `${tag} ${m.text}: 文字跟随宿主 foregroundMuted`);
            assert.equal(cssRgbaNormalized(m.borderColor), expectedBorder, `${tag} ${m.text}: 边框跟随宿主 borderAccent`);
            assert.equal(m.backgroundColor, expectedSurface1, `${tag} ${m.text}: 常态背景跟随宿主 surface1`);
          }
          assert.equal(pending.textColor, metrics[1].textColor, '待确认文字颜色与目标胶囊一致');
          assert.equal(pending.borderColor, metrics[1].borderColor, '待确认边框颜色与目标胶囊一致');
          assert.notEqual(pending.iconColor, pending.textColor, '待确认胶囊只有图标是橙色');
          assert.notEqual(pending.borderColor, expectedWarning, '待确认边框不得再自绘成橙色');
        });

        if (view.compact) {
          await check(`R80 ${tag}: 手机 390 宽度下不横向滚动即可完整看到最前的待确认胶囊（整胶囊与文字均未裁切、中心可命中）`, async () => {
            const info = await page.evaluate(id => {
              const scroll = document.querySelector('[data-testid="composer-track-scroll"]');
              const button = document.querySelector(`[data-testid="${id}"]`);
              const label = button.querySelector('[data-composer-pill-label="true"]');
              const glyph = button.querySelector('[data-icon]');
              const r = button.getBoundingClientRect();
              const s = scroll.getBoundingClientRect();
              const cs = getComputedStyle(button);
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              return {
                innerWidth, innerHeight,
                scrollLeft: scroll.scrollLeft,
                scrollWidth: scroll.scrollWidth,
                clientWidth: scroll.clientWidth,
                button: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height },
                track: { left: s.left, right: s.right, top: s.top, bottom: s.bottom },
                label: { scrollWidth: label.scrollWidth, clientWidth: label.clientWidth, left: label.getBoundingClientRect().left, right: label.getBoundingClientRect().right },
                glyph: { left: glyph.getBoundingClientRect().left, right: glyph.getBoundingClientRect().right },
                visibility: cs.visibility,
                display: cs.display,
                opacity: cs.opacity,
                hitInside: hit === button || button.contains(hit),
                hitTag: hit?.tagName ?? null,
                hitTestId: hit?.getAttribute('data-testid') ?? hit?.getAttribute('data-icon') ?? null,
              };
            }, PENDING_ID);
            measurements[tag].mobileVisibility = info;
            assert.equal(info.innerWidth, 390, '手机视口宽 390');
            assert.equal(info.scrollLeft, 0, '页面未进行任何横向滚动');
            assert.equal(info.visibility, 'visible', '胶囊可见');
            assert.equal(info.opacity, '1', '胶囊不透明');
            assert.ok(info.button.width > 0 && info.button.height === tokens.minHeight, `整胶囊有实体尺寸: ${JSON.stringify(info.button)}`);
            assert.ok(info.button.left >= -0.5 && info.button.right <= info.innerWidth + 0.5, `待确认胶囊完整落在 390 视口内: ${JSON.stringify(info.button)}`);
            assert.ok(info.button.left >= info.track.left - 0.5 && info.button.right <= info.track.right + 0.5, `待确认胶囊完整落在未滚动的轨道可视区内: ${JSON.stringify({ button: info.button, track: info.track })}`);
            assert.ok(info.glyph.left >= info.button.left && info.glyph.right <= info.button.right, '图标完整在胶囊内');
            assert.ok(info.label.scrollWidth <= info.label.clientWidth + 0.5, `待确认文字未被省略号截断: ${JSON.stringify(info.label)}`);
            assert.ok(info.label.left >= info.button.left && info.label.right <= info.button.right, '文字完整在胶囊内');
            assert.ok(info.hitInside, `胶囊中心未被遮挡/裁切且命中胶囊（图标/文字/按钮本体）: hit=${info.hitTag} ${info.hitTestId}`);
          });
        }

        await check(`R80 ${tag}: 复用宿主 ComposerPill 后悬停/打开态/弹层锚定与无障碍由宿主接管（${view.compact ? '手机贴底抽屉' : '桌面临胶囊上方锚定'}）`, async () => {
          const pending = pendingButton(page);
          const id = PENDING_ID;
          assert.equal(await pending.getAttribute('aria-label'), '问答 · 1', '无障碍名来自宿主 label');
          assert.equal(await pending.getAttribute('aria-busy'), 'false', '宿主 aria-busy 状态在位');
          assert.equal(await pending.evaluate(el => getComputedStyle(el).backgroundColor), expectedSurface1, '常态 surface1');

          if (!view.compact) {
            await pending.hover();
            await waitBackground(page, expectedSurface2);
            await page.mouse.move(1, 1);
            await waitBackground(page, expectedSurface1);
          }

          await pending.click();
          await pendingPanel(page).waitFor({ state: 'visible' });
          if (!view.compact) await page.mouse.move(1, 1);
          await waitBackground(page, expectedSurface2);
          assert.equal(await pending.getAttribute('data-host-popover-open'), 'true', '打开且仍锚定到本胶囊时宿主 raised（surface2）');

          const geometry = await page.evaluate(({ id: pillId, pendingId }) => {
            const host = document.querySelector(`[data-host-pill-popover="true"][data-host-pill-id="${pillId}"]`);
            const button = document.querySelector(`[data-testid="${pendingId}"]`);
            const panel = document.querySelector('[data-testid="qa-inbox-root"]');
            const sheet = host?.querySelector('[data-host-bottom-sheet="true"]');
            const rect = el => { const r = el?.getBoundingClientRect(); return r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } : null; };
            return {
              innerWidth, innerHeight,
              pill: rect(button), host: rect(host), panel: rect(panel), sheet: rect(sheet),
              placement: host?.getAttribute('data-placement') ?? null,
              anchorTestId: host?.getAttribute('data-anchor-testid') ?? null,
              popoverCount: document.querySelectorAll('[data-ca-popover="true"]').length,
            };
          }, { id: 'choices-pending', pendingId: PENDING_ID });
          measurements[tag].popoverGeometry = geometry;
          assert.equal(geometry.popoverCount, 1, '弹层由宿主单实例承载');
          assert.ok(geometry.panel && geometry.panel.width > 0 && geometry.panel.height > 0, '原待确认面板真实渲染');
          if (view.compact) {
            assert.equal(geometry.placement, 'bottom-sheet', '手机仍为底部抽屉');
            assert.equal(geometry.anchorTestId, null, '手机抽屉不使用桌面锚定');
            assert.ok(geometry.sheet, '存在宿主底部抽屉承载壳体');
            assert.ok(Math.abs(geometry.sheet.bottom - geometry.innerHeight) <= 0.75, `抽屉贴底: ${JSON.stringify(geometry.sheet)} viewport=${geometry.innerHeight}`);
            assert.ok(Math.abs(geometry.sheet.left) <= 0.75 && Math.abs(geometry.sheet.right - geometry.innerWidth) <= 0.75, `抽屉全宽: ${JSON.stringify(geometry.sheet)} viewport=${geometry.innerWidth}`);
            assert.ok(geometry.sheet.top >= -0.5 && geometry.sheet.height > 0, '抽屉自底部向上出现');
            assert.ok(geometry.panel.left >= -0.5 && geometry.panel.right <= geometry.innerWidth + 0.5, '待确认面板不横向溢出手机视口');
          } else {
            assert.equal(geometry.placement, 'anchored', '桌面由宿主锚定到胶囊');
            assert.equal(geometry.anchorTestId, PENDING_ID, '锚定目标就是该待确认胶囊的宿主 testID');
            assert.ok(Math.abs((geometry.pill.top - geometry.host.bottom) - 12) <= 1, `桌面弹层位于胶囊上方 offset 12px: pill=${JSON.stringify(geometry.pill)} host=${JSON.stringify(geometry.host)}`);
            assert.ok(Math.abs(geometry.host.left - geometry.pill.left) <= 1, '桌面弹层左缘对齐锚定胶囊（align start）');
            assert.ok(geometry.host.right <= geometry.innerWidth + 0.5 && geometry.host.left >= -0.5, '桌面弹层完整在视口内');
            assert.ok(geometry.panel.left >= geometry.host.left - 0.75 && geometry.panel.right <= geometry.host.right + 0.75, '待确认面板位于锚定壳体内部');
          }
          assert.equal(await pendingPanel(page).getByText('问答', { exact: true }).count(), 1, 'R145：点击打开极简单列问答弹层（标题「问答」）');
          assert.equal(await pendingPanel(page).getByText('R80 四胶囊同屏：请选择要写入日报的内容', { exact: true }).count(), 1, '弹层列出真实待选事项标题');
          assert.equal(await pendingPanel(page).locator('[data-testid="qa-inbox-row-qa-1"]').count(), 1, '单行列表行可点击（官方路由 data-testid）');

          await page.keyboard.press('Escape');
          await pendingPanel(page).waitFor({ state: 'detached' });
          await page.locator('[data-host-pill-popover="true"]').waitFor({ state: 'detached' });
          assert.equal(await pending.getAttribute('data-host-popover-open'), null, '关闭后退出打开态');
          // 根因：触屏/键盘 Escape 关闭时指针仍停在胶囊上，宿主被动 hover 高亮必须同步清理；真实指针移开为额外保障。
          await page.mouse.move(1, 1);
          await waitBackground(page, expectedSurface1);
        });
        await check(`R80 ${tag}: R145-r2 D6 存量 choices 单独存在（移除 QA v3 键）胶囊与弹层仍可用`, async () => {
          await page.evaluate(() => window.fixture.clearQaV3Pending('a1'));
          const pending = pendingButton(page);
          await pending.waitFor({ state: 'visible' });
          assert.equal((await pending.innerText()).trim(), '问答 · 1', '仅 legacy session-workbench-choices 活跃卡也点亮胶囊计数');
          await pending.click();
          await pendingPanel(page).locator('[data-testid="qa-inbox-row-legacy-choice-c-1"]').waitFor({ state: 'visible' });
          assert.equal(await pendingPanel(page).getByText('R80 四胶囊同屏：请选择要写入日报的内容', { exact: true }).count(), 1, '旧版 choices 卡片标题由兼容层展示');
          await page.keyboard.press('Escape');
          await pendingPanel(page).waitFor({ state: 'detached' });
        });
      } catch (error) {
        const message = sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error));
        failures.push({ name: `R80 ${tag}: prepare/render`, message });
        console.error(`FAIL ${tag} prepare/render: ${message}`);
      } finally {
        await opened?.ctx.close().catch(() => {});
      }
    }
  }
} catch (error) {
  failures.push({ name: 'R80 顶层异常', message: sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error)) });
  console.error('[choices-r80-browser] top-level error:', error);
} finally {
  if (errors.length) {
    console.error('PAGE ERRORS:\n' + errors.join('\n'));
    failures.push({ name: 'pageerror', message: sanitizeError(errors.join('\n')) });
  }
  await writeFile(join(evidenceDir, `${prefix}-measurements.json`), JSON.stringify({
    generatedAt: new Date().toISOString(),
    source: 'tests/choices-r80-browser.mjs',
    hostContract: {
      bundle: 'D:/software/Paseo/resources/app-dist/_expo/static/js/web/index-dce8ff286672cf877bc45ef7a9c5ed08.js',
      modules: { ComposerPill: 2263, Pill: 2265, PluginComposerPillItems: 3680, ComposerTrackBar: 3960 },
      note: 'Pill/ComposerPill 规格取自本机已装 Paseo 0.22.4 客户端 bundle；见 artifacts/self-check-204/r80-pill/host-pill-contract-extracted.json',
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
  if (teardownNotes.length > 0) console.warn(`choices-r80-browser teardown diagnostics (main result unaffected): ${teardownNotes.join(' | ').slice(0, 300)}`);
}

if (failures.length > 0) {
  console.error(`[choices-r80-browser] FAIL ${failures.length} failure(s), ${passed}/${total} checks passed (desktop 1280 + mobile 390, light + dark), evidence: ${evidenceDir}`);
  process.exitCode = 1;
} else {
  console.log(`[choices-r80-browser] PASS ${passed}/${total} checks (desktop 1280 + mobile 390, light + dark), screenshots prefix "${prefix}", evidence: ${evidenceDir}`);
}
