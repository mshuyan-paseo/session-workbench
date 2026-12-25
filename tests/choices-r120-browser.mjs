import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { sanitizeError } from '../shared/sanitize.ts';
import { scanReadability, hexToRgb, lightTheme, darkTheme } from './host-theme.mjs';

/**
 * R120（待确认卡片选项说明小字可展开）真实无头浏览器 E2E：
 * 桌面 1280 弹层 + 移动 390 底抽屉、浅/深色，真实点击/触控与排版测量：
 *  - 无 item.detail 的长 description 默认真实单行截断（-webkit-line-clamp:1），右侧同级独立「展开 ▸」可点；
 *  - 展开后 numberOfLines 解除（line-clamp:none），说明元素/选项行完整高度显著增加、scrollHeight 不超出可见高度，
 *    全文（含换行）逐字可见；再点「收起 ▾」恢复单行；全程不改勾选/单选/输入草稿与 note 草稿；
 *  - 短说明「仅 6 个字」不显示多余按钮；含换行短说明必可展开；
 *  - 同时有 detail：保留原「详情 ▸/收起 ▾」按钮，展开同时解除 description 单行并与 itemDetailBlock 一起完整显示；
 *  - single / multi / text 三模式；移动端新按钮热区≥40；长说明同时展开后中间可滚动、底部操作栏吸底在边界内、零横向溢出；
 *  - 多卡切换/关闭重开不串扰；切回卡片恢复折叠。
 * 环境变量 R120_EVIDENCE_DIR 可指定证据目录。
 */
const bundle = await build({
  entryPoints: ['tests/choices-r50-fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline',
  plugins: [{
    name: 'choices-host',
    setup(builder) {
      builder.onResolve({ filter: /^(choices-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'choices-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'choices-test' }, async () => ({ contents: await (await import('node:fs/promises')).readFile('tests/choices-host.jsx', 'utf8'), loader: 'jsx', resolveDir: process.cwd() }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font:16px system-ui;background:#f5f5f6;color:#252529;margin:0}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.R120_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-choices-r120-evidence');
await mkdir(evidenceDir, { recursive: true });

const browser = await launchHeadlessChromium();
const errors = [];
const failures = [];
const evidence = { desktop: {}, mobile: {}, dark: {} };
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

const pill = page => page.getByRole('button', { name: /^待确认 · \d+$/ });
const panel = page => page.locator('[data-testid="choices-pending-panel"]');
const pendingCard = (page, id) => panel(page).locator(`[data-testid="choice-pending-card-${id}"]`);
const collapsed = (page, id) => panel(page).locator(`[data-testid="choice-pending-collapsed-${id}"]`);
const buttonIn = (scope, label) => scope.getByRole('button', { name: label, exact: true });
const checkboxIn = (scope, label) => scope.getByRole('checkbox', { name: label, exact: true });
const radioIn = (scope, label) => scope.getByRole('radio', { name: label, exact: true });
const innerScroll = card => card.locator('[data-testid^="choice-scroll-"]');
const descEl = (scope, id) => scope.locator(`[data-testid="choice-description-${id}"]`);
const descToggle = (scope, id) => scope.locator(`[data-testid="choice-description-toggle-${id}"]`);
const detailToggle = (scope, id) => scope.locator(`[data-testid="choice-detail-toggle-${id}"]`);
const itemDetail = (scope, id) => scope.locator(`[data-testid="choice-item-detail-${id}"]`);
const rgb = hex => { const [r, g, b] = hexToRgb(hex); return `rgb(${r}, ${g}, ${b})`; };

// 162 个中文字符（远大于 30 且 < schema 300 上限）：桌面/移动单行都会真实截断。
const LONG_DESC = '这是一段用于验证待确认卡片选项说明小字展开能力的长说明文字。它刻意包含较多的中文字符与标点，以便无论桌面弹层还是移动端底抽屉，在默认单行 numberOfLines 限制下都会发生真实截断；点击右侧独立的展开按钮之后，小字必须解除单行限制并完整换行展示全部内容，不能出现省略、裁切、重叠，也不能改变当前选项的勾选或单选状态。';
const SHORT_DESC = '仅 6 个字';
const NEWLINE_DESC = '第一行短说明\n第二行短说明';
const DETAIL_TEXT = '详情第一段：这是只在点开详情后才显示的完整补充说明，包含背景、取舍与核验要点，展开时应当与上方解除单行限制的说明小字同时完整可见，不能互相遮挡。\n\n详情第二段：详情块仍位于选项行下方，保留原有换行分段与浅色背景，底部主操作按钮始终吸底可见。';

function r120Multi(title) {
  return {
    title, hint: '长说明小字可点右侧独立按钮展开全文', allowNote: true,
    items: [
      { id: 'm-long', label: '长说明无详情选项', description: LONG_DESC, defaultChecked: true },
      { id: 'm-short', label: '短说明无详情选项', description: SHORT_DESC },
      { id: 'm-newline', label: '含换行短说明选项', description: NEWLINE_DESC },
      { id: 'm-detail', label: '同时带详情选项', description: `${LONG_DESC}（同时带详情）`, detail: DETAIL_TEXT },
    ],
    actions: [
      { id: 'confirm', label: '确认方案', kind: 'primary', submitsSelections: true },
      { id: 'hold', label: '暂不决定', kind: 'secondary', submitsSelections: false },
    ],
  };
}
function r120Single(title) {
  return {
    title, hint: '互斥单选下展开说明全文也不改变已选方案', mode: 'single',
    items: [
      { id: 's-long', label: '长说明单选方案', description: LONG_DESC },
      { id: 's-short', label: '已选短说明方案', description: SHORT_DESC, defaultChecked: true },
      { id: 's-detail', label: '单选带详情方案', description: `${LONG_DESC}（单选带详情）`, detail: DETAIL_TEXT },
    ],
    actions: [{ id: 'confirm', label: '确认方案', kind: 'primary', submitsSelections: true }],
  };
}
function r120Text(title) {
  return {
    title, hint: '可直接点推荐条目填入，也可自己输入；独立展开说明不覆盖输入草稿', mode: 'text',
    items: [
      { id: 'q-long', label: '先发日报再修缺陷', description: LONG_DESC, recommended: true },
      { id: 'q-short', label: '先修缺陷日报明早补', description: SHORT_DESC },
      { id: 'q-newline', label: '先同步排期再推进', description: NEWLINE_DESC },
      { id: 'q-detail', label: '先补回归再上线', description: `${LONG_DESC}（推荐带详情）`, detail: DETAIL_TEXT },
    ],
    actions: [{ id: 'submit', label: '提交回答', kind: 'primary', submitsSelections: true }],
  };
}

async function seed(page, defs) {
  await page.evaluate((defs) => {
    window.fixture.clearChoices('a1');
    window.fixture.clearCards();
    window.fixture.seedCards('a1', defs);
  }, defs);
}
async function closePanel(page) {
  if (await panel(page).count()) {
    await panel(page).getByRole('button', { name: '关闭待确认面板', exact: true }).click();
    await panel(page).waitFor({ state: 'detached' });
  }
}
async function descMetrics(card, id) {
  return descEl(card, id).evaluate(el => {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return {
      h: r.height, w: r.width, clientH: el.clientHeight, scrollH: el.scrollHeight, clientW: el.clientWidth, scrollW: el.scrollWidth,
      clamp: cs.webkitLineClamp || cs.getPropertyValue('-webkit-line-clamp'), whiteSpace: cs.whiteSpace, text: el.textContent,
    };
  });
}
function assertCollapsed(m, label) {
  assert.equal(m.clamp, '1', `${label}: 默认必须真实单行截断（-webkit-line-clamp:1），实际 ${m.clamp}`);
  assert.ok(m.h > 0 && m.h <= 22, `${label}: 折叠态说明小字高度应为单行且可见，实际 ${m.h}`);
}
function assertExpandedFull(m, original, collapsedH, label) {
  assert.equal(m.text, original, `${label}: 展开后说明文本必须与原文逐字一致`);
  assert.ok(m.clamp === 'none' || m.clamp === '', `${label}: 展开后必须解除单行截断，实际 line-clamp=${m.clamp}`);
  assert.ok(m.h > collapsedH + 8, `${label}: 展开后说明元素完整高度必须显著增加，折叠 ${collapsedH} → 展开 ${m.h}`);
  assert.ok(m.scrollH <= m.clientH + 1, `${label}: 展开后文本不得纵向裁切 scrollHeight=${m.scrollH} clientHeight=${m.clientH}`);
  assert.ok(m.scrollW <= m.clientW + 1, `${label}: 展开后文本不得横向溢出 scrollWidth=${m.scrollW} clientWidth=${m.clientW}`);
  assert.equal(m.whiteSpace, 'pre-wrap', `${label}: 应保留 pre-wrap 换行显示`);
}
async function assertNoHorizontalOverflow(page, card) {
  const cardM = await card.evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
  assert.ok(cardM.sw <= cardM.cw + 1, `卡片不得横向溢出: ${JSON.stringify(cardM)}`);
  const panelM = await panel(page).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
  assert.ok(panelM.sw <= panelM.cw + 1, `弹层不得横向溢出: ${JSON.stringify(panelM)}`);
  const docM = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: innerWidth }));
  assert.ok(docM.sw <= docM.iw + 1, `页面不得横向溢出: ${JSON.stringify(docM)}`);
}
async function footerGeometry(page, card, labels = ['确认方案', '暂不决定']) {
  const buttons = [];
  for (const label of labels) {
    const btn = buttonIn(card, label);
    const box = await btn.boundingBox();
    buttons.push({ label, box, visible: await btn.isVisible() });
  }
  const vp = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
  const shell = await page.locator('[data-testid="choices-popover-shell"]').boundingBox().catch(() => null);
  const panelBox = await panel(page).boundingBox();
  const cardBox = await card.boundingBox();
  return { buttons, vp, shell, panelBox, cardBox };
}
function assertFooterInside(g, { viewportH }) {
  for (const { label, box, visible } of g.buttons) {
    assert.ok(visible, `底部按钮「${label}」必须可见`);
    assert.ok(box, `底部按钮「${label}」必须有布局盒`);
    assert.ok(box.y >= -0.5, `底部按钮「${label}」不得被顶出视口上方: y=${box.y}`);
    assert.ok(box.y + box.height <= viewportH + 0.5, `底部按钮「${label}」必须始终在视口内: bottom=${box.y + box.height} > ${viewportH}`);
    if (g.shell) assert.ok(box.y >= g.shell.y - 0.5 && box.y + box.height <= g.shell.y + g.shell.height + 0.5, `底部按钮「${label}」不得超出弹层边界: ${JSON.stringify({ box, shell: g.shell })}`);
    if (g.panelBox) assert.ok(box.y + box.height <= g.panelBox.y + g.panelBox.height + 0.5, `底部按钮「${label}」不得超出面板边界: ${JSON.stringify({ box, panel: g.panelBox })}`);
    if (g.cardBox) assert.ok(box.y + box.height <= g.cardBox.y + g.cardBox.height + 0.5, `底部按钮「${label}」不得被挤出卡片: ${JSON.stringify({ box, card: g.cardBox })}`);
  }
}
async function scrollInnerTo(page, card, where) {
  await innerScroll(card).evaluate((el, target) => {
    el.scrollTop = target === 'bottom' ? el.scrollHeight : 0;
    el.dispatchEvent(new Event('scroll'));
  }, where);
  await page.waitForTimeout(140);
}
async function assertCompactTargets(card, label) {
  const list = await card.locator('[role="button"], [role="checkbox"], [role="radio"]').evaluateAll(els => els.filter(el => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }).map(el => ({ name: el.getAttribute('aria-label') || el.textContent?.slice(0, 24), h: el.getBoundingClientRect().height, w: el.getBoundingClientRect().width })));
  for (const c of list) assert.ok(c.h >= 39.5, `${label}: 390 可点控件「${c.name}」高度应 ≥40，实际 ${c.h}`);
  return list;
}

try {
  // ======================= 桌面 1280 =======================
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.stack ?? e.message));
  page.setDefaultTimeout(8000);
  await page.goto(url);
  await page.evaluate(() => window.fixture.setLayout({ compact: false, platform: 'web' }));
  await page.evaluate(() => window.fixture.setTheme('light'));

  await check('R120 桌面1280 多选: 长说明无detail默认真实单行截断、独立「展开 ▸」解除单行全文可见且高度增加；收起恢复单行；不改变勾选与note草稿', async () => {
    await seed(page, [{ input: r120Multi('R120 多选：长说明小字可展开') }]);
    await pill(page).click();
    const card = pendingCard(page, 'c-1');
    await card.waitFor({ state: 'visible' });
    const rowLong = checkboxIn(card, '长说明无详情选项');
    assert.equal(await rowLong.getAttribute('aria-checked'), 'true');
    const longDesc = descEl(card, 'm-long');
    assert.equal(await longDesc.count(), 1, '说明小字应有可定位的 choice-description-m-long');
    const before = await descMetrics(card, 'm-long');
    assert.equal(before.text, LONG_DESC);
    assertCollapsed(before, '桌面长说明折叠');
    const rowBefore = await rowLong.boundingBox();
    const toggle = descToggle(card, 'm-long');
    assert.equal(await toggle.count(), 1, '长说明必须提供独立展开按钮');
    assert.equal((await toggle.innerText()).trim(), '展开 ▸');
    assert.equal(await toggle.getAttribute('role'), 'button');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    // 独立同级：按钮父容器与复选框 Pressable 是同一父容器，且按钮不在选项/任何 Pressable 内。
    const sibling = await toggle.evaluate(el => ({
      prevRole: el.previousElementSibling?.getAttribute('role') ?? null,
      nestedInChoice: Boolean(el.closest('[role="checkbox"], [role="radio"]')),
      parentRole: el.parentElement?.getAttribute('role') ?? null,
    }));
    assert.equal(sibling.prevRole, 'checkbox', '说明展开按钮必须紧邻并独立于选项 Pressable');
    assert.equal(sibling.nestedInChoice, false, '说明展开按钮绝不嵌在选中 Pressable 内');
    assert.equal(sibling.parentRole, null);
    // 键盘焦点高亮：聚焦后边框为主题 accent，失焦透明。
    await toggle.focus();
    await page.waitForTimeout(40);
    const focusBorder = await toggle.evaluate(el => getComputedStyle(el).borderTopColor);
    assert.equal(focusBorder, rgb(lightTheme.colors.accent), `键盘焦点边框应为 accent，实际 ${focusBorder}`);
    await toggle.blur();
    // 短说明无任何多余按钮。
    assert.equal(await descToggle(card, 'm-short').count(), 0, '「仅 6 个字」不得出现说明展开按钮');
    assert.equal(await detailToggle(card, 'm-short').count(), 0);
    assert.equal((await descMetrics(card, 'm-short')).text, SHORT_DESC);
    assertCollapsed(await descMetrics(card, 'm-short'), '短说明');
    // note 草稿。
    const note = card.getByRole('textbox', { name: '补充说明', exact: true });
    await note.fill('R120 note 草稿必须保留');

    await toggle.click();
    await page.waitForTimeout(120);
    assert.equal((await toggle.innerText()).trim(), '收起 ▾');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    const expanded = await descMetrics(card, 'm-long');
    assertExpandedFull(expanded, LONG_DESC, before.h, '桌面长说明展开');
    const rowAfter = await rowLong.boundingBox();
    assert.ok(rowAfter.height > rowBefore.height + 8, `展开后选项行整体高度必须增加: ${rowBefore.height} → ${rowAfter.height}`);
    assert.equal(await rowLong.getAttribute('aria-checked'), 'true', '展开说明不得取消/改变已勾选选项');
    assert.equal(await checkboxIn(card, '短说明无详情选项').getAttribute('aria-checked'), 'false');
    assert.equal(await note.inputValue(), 'R120 note 草稿必须保留', '展开说明不得覆盖补充说明草稿');
    evidence.desktop.longCollapsedH = before.h;
    evidence.desktop.longExpandedH = expanded.h;

    await toggle.click();
    await page.waitForTimeout(120);
    assert.equal((await toggle.innerText()).trim(), '展开 ▸');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    const recollapsed = await descMetrics(card, 'm-long');
    assertCollapsed(recollapsed, '桌面收起长说明');
    assert.ok(Math.abs(recollapsed.h - before.h) <= 1.5, `收起后应恢复原单行高度 ${before.h}，实际 ${recollapsed.h}`);
    assert.equal(recollapsed.text, LONG_DESC, '收起仅视觉截断，不丢全文');
    assert.equal(await rowLong.getAttribute('aria-checked'), 'true', '收起说明不得改变勾选状态');
    assert.equal(await note.inputValue(), 'R120 note 草稿必须保留', '收起说明不得覆盖补充说明草稿');

    // 换行短说明：即使只有两行短文字也必须可展开，height 增加且保留换行。
    const newlineDesc = descEl(card, 'm-newline');
    const nBefore = await descMetrics(card, 'm-newline');
    assert.equal(nBefore.text, NEWLINE_DESC);
    assertCollapsed(nBefore, '换行短说明折叠');
    const nToggle = descToggle(card, 'm-newline');
    assert.equal(await nToggle.count(), 1);
    await nToggle.click();
    await page.waitForTimeout(100);
    const nExpanded = await descMetrics(card, 'm-newline');
    assertExpandedFull(nExpanded, NEWLINE_DESC, nBefore.h, '换行短说明展开');
    assert.ok(nExpanded.h >= nBefore.h + 12, `两行短说明展开后高度至少增加一行: ${nBefore.h} → ${nExpanded.h}`);
    assert.ok(nExpanded.text.includes('\n'), '换行说明必须保留显式换行');
    await nToggle.click();
    await page.waitForTimeout(80);
    assertCollapsed(await descMetrics(card, 'm-newline'), '换行说明收起');
    assert.equal(await rowLong.getAttribute('aria-checked'), 'true');
    await assertNoHorizontalOverflow(page, card);
    await closePanel(page);
  });

  await check('R120 桌面1280 多选: 同时有detail保留原详情按钮，展开同步解除description单行并与itemDetailBlock一起完整展示；收起一并恢复且不改勾选', async () => {
    await seed(page, [{ input: r120Multi('R120 多选：详情与说明同步展开') }]);
    await pill(page).click();
    const card = pendingCard(page, 'c-1');
    await card.waitFor({ state: 'visible' });
    const row = checkboxIn(card, '同时带详情选项');
    assert.equal(await row.getAttribute('aria-checked'), 'false');
    const dToggle = detailToggle(card, 'm-detail');
    assert.equal(await dToggle.count(), 1, '有 detail 必须保留 choice-detail-toggle 契约');
    assert.equal((await dToggle.innerText()).trim(), '详情 ▸');
    assert.equal(await descToggle(card, 'm-detail').count(), 0, '有 detail 时不应再出现重复说明展开按钮');
    assert.equal(await itemDetail(card, 'm-detail').count(), 0);
    const before = await descMetrics(card, 'm-detail');
    assertCollapsed(before, '带详情长说明折叠');
    assert.equal(before.text, `${LONG_DESC}（同时带详情）`);

    await dToggle.click();
    await itemDetail(card, 'm-detail').waitFor({ state: 'visible' });
    assert.equal((await dToggle.innerText()).trim(), '收起 ▾');
    assert.equal(await dToggle.getAttribute('aria-expanded'), 'true');
    const detailText = await itemDetail(card, 'm-detail').evaluate(el => ({ text: el.textContent, h: el.getBoundingClientRect().height }));
    assert.equal(detailText.text, DETAIL_TEXT, 'itemDetailBlock 保留全文与换行');
    assert.ok(detailText.h > 20);
    const descExpanded = await descMetrics(card, 'm-detail');
    assertExpandedFull(descExpanded, `${LONG_DESC}（同时带详情）`, before.h, '带详情时说明同步展开');
    assert.equal(await row.getAttribute('aria-checked'), 'false', '展开详情/说明绝不误勾选该项');
    assert.equal(await checkboxIn(card, '长说明无详情选项').getAttribute('aria-checked'), 'true', '其他项勾选态不变');
    // 两块的布局盒不重叠：说明块底边 <= itemDetail 顶边（同一正常文档流）。
    const descBox = await descEl(card, 'm-detail').boundingBox();
    const detailBox = await itemDetail(card, 'm-detail').boundingBox();
    assert.ok(descBox.y + descBox.height <= detailBox.y + 0.5, `展开后说明小字与详情块不得重叠: descBottom=${descBox.y + descBox.height} detailTop=${detailBox.y}`);

    await dToggle.click();
    await page.waitForTimeout(100);
    assert.equal(await itemDetail(card, 'm-detail').count(), 0);
    assert.equal((await dToggle.innerText()).trim(), '详情 ▸');
    assert.equal(await dToggle.getAttribute('aria-expanded'), 'false');
    const restored = await descMetrics(card, 'm-detail');
    assertCollapsed(restored, '带详情收起后说明恢复单行');
    assert.ok(Math.abs(restored.h - before.h) <= 1.5);
    assert.equal(await row.getAttribute('aria-checked'), 'false', '收起后仍不改勾选');
    await assertNoHorizontalOverflow(page, card);
    await closePanel(page);
  });

  await check('R120 桌面1280 单选: 展开/收起长说明不改变已选 radio 的 selected/checked；再点选项主体仍正常互斥转选', async () => {
    await seed(page, [{ input: r120Single('R120 单选：说明展开不改互斥选择') }]);
    await pill(page).click();
    const card = pendingCard(page, 'c-1');
    await card.waitFor({ state: 'visible' });
    const radioLong = radioIn(card, '长说明单选方案');
    const radioShort = radioIn(card, '已选短说明方案');
    const radioDetail = radioIn(card, '单选带详情方案');
    assert.equal(await radioLong.getAttribute('aria-checked'), 'false');
    assert.equal(await radioLong.getAttribute('aria-selected'), 'false');
    assert.equal(await radioShort.getAttribute('aria-checked'), 'true');
    assert.equal(await radioShort.getAttribute('aria-selected'), 'true');
    const tLong = descToggle(card, 's-long');
    assert.equal(await tLong.count(), 1);
    const before = await descMetrics(card, 's-long');
    assertCollapsed(before, '单选长说明折叠');
    await tLong.click();
    await page.waitForTimeout(100);
    assert.equal(await tLong.getAttribute('aria-expanded'), 'true');
    assertExpandedFull(await descMetrics(card, 's-long'), LONG_DESC, before.h, '单选长说明展开');
    assert.equal(await radioLong.getAttribute('aria-checked'), 'false', '展开说明不得选中该项');
    assert.equal(await radioLong.getAttribute('aria-selected'), 'false');
    assert.equal(await radioShort.getAttribute('aria-checked'), 'true');
    assert.equal(await radioShort.getAttribute('aria-selected'), 'true');
    await tLong.click();
    await page.waitForTimeout(80);
    assertCollapsed(await descMetrics(card, 's-long'), '单选长说明收起');
    assert.equal(await radioShort.getAttribute('aria-checked'), 'true');
    assert.equal(await radioShort.getAttribute('aria-selected'), 'true');

    // 带 detail 的单选项：点详情切换也不改互斥选中。
    const tDetail = detailToggle(card, 's-detail');
    assert.equal(await tDetail.count(), 1);
    assert.equal(await descToggle(card, 's-detail').count(), 0);
    const dBefore = await descMetrics(card, 's-detail');
    await tDetail.click();
    await itemDetail(card, 's-detail').waitFor({ state: 'visible' });
    assertExpandedFull(await descMetrics(card, 's-detail'), `${LONG_DESC}（单选带详情）`, dBefore.h, '单选带详情说明展开');
    assert.equal(await radioShort.getAttribute('aria-checked'), 'true');
    assert.equal(await radioDetail.getAttribute('aria-checked'), 'false');
    assert.equal(await radioLong.getAttribute('aria-selected'), 'false');
    // 点选项主体才转选：展开态保持。
    await radioLong.click();
    assert.equal(await radioLong.getAttribute('aria-checked'), 'true');
    assert.equal(await radioLong.getAttribute('aria-selected'), 'true');
    assert.equal(await radioShort.getAttribute('aria-checked'), 'false');
    assert.equal(await radioDetail.getAttribute('aria-checked'), 'false');
    assert.equal(await descToggle(card, 's-long').getAttribute('aria-expanded'), 'false');
    assert.equal(await tDetail.getAttribute('aria-expanded'), 'true');
    await assertNoHorizontalOverflow(page, card);
    await closePanel(page);
  });

  await check('R120 桌面1280 文字问答: 快捷推荐长说明独立展开/收起不填入不覆盖输入草稿；短说明无按钮；换行可展开；带detail同步展开说明与详情', async () => {
    await seed(page, [{ input: r120Text('R120 文字问答：推荐说明可展开') }]);
    await pill(page).click();
    const card = pendingCard(page, 'c-1');
    await card.waitFor({ state: 'visible' });
    const input = card.getByRole('textbox', { name: '回答内容', exact: true });
    assert.equal(await input.inputValue(), '');
    const qLong = card.locator('[data-testid="choice-quick-q-long"]');
    assert.ok(await qLong.isVisible());
    assert.equal(await descToggle(card, 'q-short').count(), 0, '快捷推荐短说明无多余按钮');
    assert.equal(await detailToggle(card, 'q-short').count(), 0);
    assert.equal(await descToggle(card, 'q-detail').count(), 0);
    assert.equal(await detailToggle(card, 'q-detail').count(), 1);
    const tLong = descToggle(card, 'q-long');
    assert.equal(await tLong.count(), 1);
    const sibling = await tLong.evaluate(el => ({ prevTestId: el.previousElementSibling?.getAttribute('data-testid'), nested: Boolean(el.closest('[data-testid^="choice-quick-"]')) }));
    assert.equal(sibling.prevTestId, 'choice-quick-q-long');
    assert.equal(sibling.nested, false, '快捷推荐说明按钮绝不嵌在填入 Pressable 内');
    const before = await descMetrics(card, 'q-long');
    assert.equal(before.text, LONG_DESC);
    assertCollapsed(before, '快捷推荐长说明折叠');
    await input.fill('我的自定义回答草稿，不能被展开按钮覆盖');
    const draft = '我的自定义回答草稿，不能被展开按钮覆盖';
    await tLong.click();
    await page.waitForTimeout(100);
    assert.equal((await tLong.innerText()).trim(), '收起 ▾');
    assert.equal(await tLong.getAttribute('aria-expanded'), 'true');
    const expanded = await descMetrics(card, 'q-long');
    assertExpandedFull(expanded, LONG_DESC, before.h, '快捷推荐长说明展开');
    assert.ok((await qLong.boundingBox()).height > 42, '推荐条目主体随说明展开自然增高');
    assert.equal(await input.inputValue(), draft, '展开说明绝不得填入 label 或覆盖用户输入草稿');
    await tLong.click();
    await page.waitForTimeout(80);
    assert.equal((await tLong.innerText()).trim(), '展开 ▸');
    assertCollapsed(await descMetrics(card, 'q-long'), '快捷推荐长说明收起');
    assert.equal(await input.inputValue(), draft, '收起说明不得覆盖输入草稿');

    // 点推荐主体才填入 label，可继续编辑；再点独立说明展开/带 detail 的详情都不覆盖。
    await qLong.click();
    assert.equal(await input.inputValue(), '先发日报再修缺陷');
    await input.fill('先发日报再修缺陷；补充自定义尾注');
    const custom = '先发日报再修缺陷；补充自定义尾注';
    const tDetail = detailToggle(card, 'q-detail');
    const dBefore = await descMetrics(card, 'q-detail');
    assertCollapsed(dBefore, '推荐带详情折叠');
    await tDetail.click();
    await itemDetail(card, 'q-detail').waitFor({ state: 'visible' });
    assert.equal((await tDetail.innerText()).trim(), '收起 ▾');
    assert.equal((await itemDetail(card, 'q-detail').evaluate(el => el.textContent)), DETAIL_TEXT);
    assertExpandedFull(await descMetrics(card, 'q-detail'), `${LONG_DESC}（推荐带详情）`, dBefore.h, '推荐带详情说明同步展开');
    assert.equal(await input.inputValue(), custom, '展开推荐详情绝不得覆盖输入草稿');
    const tNewline = descToggle(card, 'q-newline');
    const nBefore = await descMetrics(card, 'q-newline');
    assertCollapsed(nBefore, '推荐换行短说明折叠');
    assert.equal(await tNewline.count(), 1);
    await tNewline.click();
    await page.waitForTimeout(100);
    assertExpandedFull(await descMetrics(card, 'q-newline'), NEWLINE_DESC, nBefore.h, '推荐换行短说明展开');
    assert.equal(await input.inputValue(), custom, '展开换行说明不得覆盖输入草稿');
    await assertNoHorizontalOverflow(page, card);
    await closePanel(page);
  });

  await check('R120 桌面1280 隔离: 两张卡同名选项的说明展开互不串扰；切卡回来/关闭重开均恢复折叠', async () => {
    await seed(page, [
      { input: r120Multi('R120 隔离卡片 A'), opts: { cardId: 'c-a' } },
      { input: r120Multi('R120 隔离卡片 B'), opts: { cardId: 'c-b' } },
    ]);
    await pill(page).click();
    const cardA = pendingCard(page, 'c-a');
    await cardA.waitFor({ state: 'visible' });
    await descToggle(cardA, 'm-long').click();
    await page.waitForTimeout(80);
    assert.equal(await descToggle(cardA, 'm-long').getAttribute('aria-expanded'), 'true');
    assert.ok((await descMetrics(cardA, 'm-long')).h > 40);
    // 点折叠条切到 B：B 同名 m-long 必须仍是默认折叠，不继承 A 的展开态。
    await collapsed(page, 'c-b').click();
    const cardB = pendingCard(page, 'c-b');
    await cardB.waitFor({ state: 'visible' });
    assert.equal(await descToggle(cardB, 'm-long').getAttribute('aria-expanded'), 'false', '切到卡片 B 后同名选项不得继承 A 的展开态');
    assertCollapsed(await descMetrics(cardB, 'm-long'), '卡片 B 默认折叠');
    await descToggle(cardB, 'm-long').click();
    await page.waitForTimeout(80);
    assert.equal(await descToggle(cardB, 'm-long').getAttribute('aria-expanded'), 'true');
    // 切回 A（重新挂载）：恢复默认折叠，不继承 B 的展开态。
    await collapsed(page, 'c-a').click();
    await cardA.waitFor({ state: 'visible' });
    assert.equal(await descToggle(cardA, 'm-long').getAttribute('aria-expanded'), 'false', '切回卡片 A 必须恢复默认折叠');
    assertCollapsed(await descMetrics(cardA, 'm-long'), '卡片 A 切回折叠');
    // 在 A 再展开后关闭重开：恢复默认折叠。
    await descToggle(cardA, 'm-long').click();
    await page.waitForTimeout(80);
    assert.equal(await descToggle(cardA, 'm-long').getAttribute('aria-expanded'), 'true');
    await closePanel(page);
    assert.equal(await pill(page).count(), 1);
    assert.ok((await pill(page).innerText()).includes('2'));
    await pill(page).click();
    const reopened = pendingCard(page, 'c-a');
    await reopened.waitFor({ state: 'visible' });
    assert.equal(await descToggle(reopened, 'm-long').getAttribute('aria-expanded'), 'false', '关闭重开必须恢复默认折叠');
    assertCollapsed(await descMetrics(reopened, 'm-long'), '关闭重开默认折叠');
    await closePanel(page);
  });
  await ctx.close();

  // ======================= 390 窄屏（compact=true） =======================
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mpage = await mctx.newPage();
  mpage.on('pageerror', e => errors.push(e.stack ?? e.message));
  mpage.setDefaultTimeout(8000);
  await mpage.goto(url);
  await mpage.evaluate(() => window.fixture.setLayout({ compact: true, platform: 'ios' }));
  await mpage.evaluate(() => window.fixture.setTheme('light'));

  await check('R120 390窄屏 多选: 触控展开/收起长说明全文可见、热区≥40且不改勾选/note草稿；短说明无按钮；含换行短说明可展开；带detail同步解除单行', async () => {
    await seed(mpage, [{ input: r120Multi('R120 390 多选：长说明小字触控展开') }]);
    await pill(mpage).click();
    const card = pendingCard(mpage, 'c-1');
    await card.waitFor({ state: 'visible' });
    const rowLong = checkboxIn(mpage, '长说明无详情选项');
    const rowBefore = await rowLong.boundingBox();
    const before = await descMetrics(card, 'm-long');
    assertCollapsed(before, '390 长说明折叠');
    const tLong = descToggle(card, 'm-long');
    assert.equal(await tLong.count(), 1);
    const tBox = await tLong.boundingBox();
    assert.ok(tBox.height >= 39.5, `390 说明展开按钮触控高度应 ≥40，实际 ${tBox.height}`);
    assert.ok(tBox.width >= 39.5, `390 说明展开按钮触控宽度应 ≥40，实际 ${tBox.width}`);
    assert.equal((await tLong.innerText()).trim(), '展开 ▸');
    assert.equal(await tLong.getAttribute('aria-expanded'), 'false');
    assert.equal(await descToggle(card, 'm-short').count(), 0, '390 短说明不得出现多余按钮');
    assertCollapsed(await descMetrics(card, 'm-short'), '390 短说明');
    const note = card.getByRole('textbox', { name: '补充说明', exact: true });
    await note.fill('390 note 草稿保持');

    await tLong.tap();
    await mpage.waitForTimeout(140);
    assert.equal((await tLong.innerText()).trim(), '收起 ▾');
    assert.equal(await tLong.getAttribute('aria-expanded'), 'true');
    const expanded = await descMetrics(card, 'm-long');
    assertExpandedFull(expanded, LONG_DESC, before.h, '390 长说明展开');
    assert.ok((await tLong.boundingBox()).height >= 39.5);
    const rowAfter = await rowLong.boundingBox();
    assert.ok(rowAfter.height > rowBefore.height + 8, `390 展开后选项行高度应增加: ${rowBefore.height} → ${rowAfter.height}`);
    assert.equal(await rowLong.getAttribute('aria-checked'), 'true', '390 点说明展开不得误改勾选');
    assert.equal(await checkboxIn(mpage, '短说明无详情选项').getAttribute('aria-checked'), 'false');
    assert.equal(await note.inputValue(), '390 note 草稿保持', '390 展开说明不得覆盖 note 草稿');
    evidence.mobile.longCollapsedH = before.h;
    evidence.mobile.longExpandedH = expanded.h;

    await tLong.tap();
    await mpage.waitForTimeout(120);
    assert.equal((await tLong.innerText()).trim(), '展开 ▸');
    const recollapsed = await descMetrics(card, 'm-long');
    assertCollapsed(recollapsed, '390 长说明收起');
    assert.ok(Math.abs(recollapsed.h - before.h) <= 1.5, `390 收起应恢复单行高度 ${before.h}，实际 ${recollapsed.h}`);
    assert.equal(await rowLong.getAttribute('aria-checked'), 'true');
    assert.equal(await note.inputValue(), '390 note 草稿保持');

    // 短换行说明可展开并保留换行。
    const nToggle = descToggle(card, 'm-newline');
    assert.equal(await nToggle.count(), 1);
    const nBefore = await descMetrics(card, 'm-newline');
    assertCollapsed(nBefore, '390 换行说明折叠');
    await nToggle.tap();
    await mpage.waitForTimeout(120);
    assertExpandedFull(await descMetrics(card, 'm-newline'), NEWLINE_DESC, nBefore.h, '390 换行说明展开');
    assert.ok((await descToggle(card, 'm-newline').boundingBox()).height >= 39.5);

    // 带 detail：原详情按钮触控≥40，展开同时解除说明单行并显示完整详情。
    const tDetail = detailToggle(card, 'm-detail');
    assert.equal(await tDetail.count(), 1);
    assert.equal(await descToggle(card, 'm-detail').count(), 0);
    const dBefore = await descMetrics(card, 'm-detail');
    assertCollapsed(dBefore, '390 带详情折叠');
    await tDetail.tap();
    await itemDetail(card, 'm-detail').waitFor({ state: 'visible' });
    assert.equal((await tDetail.innerText()).trim(), '收起 ▾');
    assert.ok((await tDetail.boundingBox()).height >= 39.5, '390 详情按钮触控高度应 ≥40');
    assert.equal(await itemDetail(card, 'm-detail').evaluate(el => el.textContent), DETAIL_TEXT);
    assertExpandedFull(await descMetrics(card, 'm-detail'), `${LONG_DESC}（同时带详情）`, dBefore.h, '390 带详情说明同步展开');
    assert.equal(await checkboxIn(mpage, '同时带详情选项').getAttribute('aria-checked'), 'false');
    assert.equal(await rowLong.getAttribute('aria-checked'), 'true');

    // 同时展开长说明 + 换行说明 + 带详情：中间可滚动，底部提交/取消吸底始终在视口/弹层/卡片内，按钮不跳动，零横向溢出。
    await tLong.tap();
    await mpage.waitForTimeout(180);
    assert.equal(await tLong.getAttribute('aria-expanded'), 'true');
    assert.equal(await nToggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await tDetail.getAttribute('aria-expanded'), 'true');
    const m = await innerScroll(card).evaluate(el => ({ sh: el.scrollHeight, ch: el.clientHeight, sw: el.scrollWidth, cw: el.clientWidth, top: el.scrollTop }));
    assert.ok(m.sh > m.ch + 20, `390 同时展开多段长说明后中间内容必须可纵向滚动: ${JSON.stringify(m)}`);
    assert.ok(m.sw <= m.cw + 1, `390 中间滚动内容不得横向溢出: ${JSON.stringify(m)}`);
    await assertNoHorizontalOverflow(mpage, card);
    await assertCompactTargets(card, '390 多选展开');
    let g = await footerGeometry(mpage, card);
    assertFooterInside(g, { viewportH: 844 });
    const btnYBefore = g.buttons.map(b => b.box.y);
    await scrollInnerTo(mpage, card, 'bottom');
    const after = await innerScroll(card).evaluate(el => ({ top: el.scrollTop, sh: el.scrollHeight, ch: el.clientHeight }));
    assert.ok(after.top > 0, `390 中间内容应实际滚动到底，scrollTop=${after.top}`);
    g = await footerGeometry(mpage, card);
    assertFooterInside(g, { viewportH: 844 });
    g.buttons.forEach((b, i) => assert.ok(Math.abs(b.box.y - btnYBefore[i]) <= 0.75, `390 滚动展开内容时底部按钮「${b.label}」不得跳动: ${btnYBefore[i]} -> ${b.box.y}`));
    // 滚到底最后一项的详情/展开说明仍完整可见、未被底部操作栏覆盖。
    assert.ok(await itemDetail(card, 'm-detail').isVisible());
    assert.ok(await descEl(card, 'm-detail').isVisible());
    const detailBottom = await itemDetail(card, 'm-detail').evaluate(el => el.getBoundingClientRect().bottom);
    const footerTop = await buttonIn(card, '确认方案').evaluate(el => el.getBoundingClientRect().top);
    assert.ok(detailBottom <= footerTop + 1, `390 末尾详情底边不得被底部操作栏覆盖: detailBottom=${detailBottom} footerTop=${footerTop}`);
    evidence.mobile.scroll = m;
    await closePanel(mpage);
  });

  await check('R120 390窄屏 单选: 触控展开/收起长说明全文可见且热区≥40，不改变互斥已选方案；点选项主体仍正常转选', async () => {
    await seed(mpage, [{ input: r120Single('R120 390 单选：说明触控展开') }]);
    await pill(mpage).click();
    const card = pendingCard(mpage, 'c-1');
    await card.waitFor({ state: 'visible' });
    const radioLong = radioIn(card, '长说明单选方案');
    const radioShort = radioIn(card, '已选短说明方案');
    assert.equal(await radioShort.getAttribute('aria-checked'), 'true');
    assert.equal(await radioLong.getAttribute('aria-checked'), 'false');
    const tLong = descToggle(card, 's-long');
    assert.equal(await tLong.count(), 1);
    assert.ok((await tLong.boundingBox()).height >= 39.5);
    const before = await descMetrics(card, 's-long');
    assertCollapsed(before, '390 单选长说明折叠');
    await tLong.tap();
    await mpage.waitForTimeout(120);
    assert.equal(await tLong.getAttribute('aria-expanded'), 'true');
    assertExpandedFull(await descMetrics(card, 's-long'), LONG_DESC, before.h, '390 单选长说明展开');
    assert.equal(await radioShort.getAttribute('aria-checked'), 'true', '390 展开说明不得改变已选单选');
    assert.equal(await radioShort.getAttribute('aria-selected'), 'true');
    assert.equal(await radioLong.getAttribute('aria-checked'), 'false');
    assert.equal(await radioLong.getAttribute('aria-selected'), 'false');
    await tLong.tap();
    await mpage.waitForTimeout(100);
    assertCollapsed(await descMetrics(card, 's-long'), '390 单选长说明收起');
    assert.equal(await radioShort.getAttribute('aria-checked'), 'true');
    assert.equal(await radioLong.getAttribute('aria-checked'), 'false');
    await tLong.tap();
    await mpage.waitForTimeout(100);
    await radioLong.tap();
    assert.equal(await radioLong.getAttribute('aria-checked'), 'true', '点选项主体仍正常互斥转选');
    assert.equal(await radioLong.getAttribute('aria-selected'), 'true');
    assert.equal(await radioShort.getAttribute('aria-checked'), 'false');
    assert.equal((await descMetrics(card, 's-long')).clamp, 'none', '转选后已展开说明保持展开');
    await assertNoHorizontalOverflow(mpage, card);
    await assertCompactTargets(card, '390 单选展开');
    await closePanel(mpage);
  });

  await check('R120 390窄屏 文字问答: 快捷推荐长说明触控展开不填入不覆盖草稿、热区≥40；短说明无按钮；换行可展开；带detail同步展示；底部提交在视口内零横向溢出', async () => {
    await seed(mpage, [{ input: r120Text('R120 390 文字问答：推荐说明触控展开') }]);
    await pill(mpage).click();
    const card = pendingCard(mpage, 'c-1');
    await card.waitFor({ state: 'visible' });
    const input = card.getByRole('textbox', { name: '回答内容', exact: true });
    const qLong = card.locator('[data-testid="choice-quick-q-long"]');
    assert.equal(await descToggle(card, 'q-short').count(), 0);
    assert.equal(await detailToggle(card, 'q-short').count(), 0);
    assert.equal(await descToggle(card, 'q-detail').count(), 0);
    const tLong = descToggle(card, 'q-long');
    assert.equal(await tLong.count(), 1);
    const box = await tLong.boundingBox();
    assert.ok(box.height >= 39.5 && box.width >= 39.5, `390 快捷推荐说明按钮热区应 ≥40，实际 ${JSON.stringify(box)}`);
    const before = await descMetrics(card, 'q-long');
    assertCollapsed(before, '390 快捷推荐长说明折叠');
    await input.fill('390 自定义回答草稿，不能被展开按钮覆盖');
    const draft = '390 自定义回答草稿，不能被展开按钮覆盖';
    await tLong.tap();
    await mpage.waitForTimeout(140);
    assert.equal((await tLong.innerText()).trim(), '收起 ▾');
    assert.equal(await tLong.getAttribute('aria-expanded'), 'true');
    assertExpandedFull(await descMetrics(card, 'q-long'), LONG_DESC, before.h, '390 快捷推荐长说明展开');
    assert.equal(await input.inputValue(), draft, '390 展开说明绝不得填入 label 或覆盖输入草稿');
    assert.ok((await qLong.boundingBox()).height > 42);
    await tLong.tap();
    await mpage.waitForTimeout(100);
    assertCollapsed(await descMetrics(card, 'q-long'), '390 快捷推荐长说明收起');
    assert.equal(await input.inputValue(), draft);

    await qLong.tap();
    assert.equal(await input.inputValue(), '先发日报再修缺陷', '390 点推荐主体仍正常填入 label');
    await input.fill('390 微调后的回答；保留自定义尾注');
    const custom = '390 微调后的回答；保留自定义尾注';
    const tDetail = detailToggle(card, 'q-detail');
    const dBefore = await descMetrics(card, 'q-detail');
    await tDetail.tap();
    await itemDetail(card, 'q-detail').waitFor({ state: 'visible' });
    assert.equal(await itemDetail(card, 'q-detail').evaluate(el => el.textContent), DETAIL_TEXT);
    assertExpandedFull(await descMetrics(card, 'q-detail'), `${LONG_DESC}（推荐带详情）`, dBefore.h, '390 快捷推荐带详情说明同步展开');
    assert.equal(await input.inputValue(), custom, '390 展开带详情推荐绝不覆盖输入草稿');
    const tNewline = descToggle(card, 'q-newline');
    const nBefore = await descMetrics(card, 'q-newline');
    await tNewline.tap();
    await mpage.waitForTimeout(120);
    assertExpandedFull(await descMetrics(card, 'q-newline'), NEWLINE_DESC, nBefore.h, '390 快捷推荐换行说明展开');
    assert.equal(await input.inputValue(), custom);
    const list = await assertCompactTargets(card, '390 文字问答展开');
    assert.ok(list.some(c => c.name === '展开 ▸' || c.name === '收起 ▾' || c.name?.includes('收起')));
    const submit = buttonIn(card, '提交回答');
    assert.ok(await submit.isVisible());
    const submitBox = await submit.boundingBox();
    assert.ok(submitBox.height >= 39.5 && submitBox.y >= 0 && submitBox.y + submitBox.height <= 844.5, `390 文字问答提交按钮触控≥40且在视口内: ${JSON.stringify(submitBox)}`);
    await assertNoHorizontalOverflow(mpage, card);
    const inner = await innerScroll(card).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth, sh: el.scrollHeight, ch: el.clientHeight }));
    assert.ok(inner.sw <= inner.cw + 1, `390 文字问答滚动区不得横向溢出: ${JSON.stringify(inner)}`);
    await closePanel(mpage);
  });
  await mctx.close();

  // ======================= 桌面/移动 × 浅/深色：展开后真实截图 + 可读性扫描 =======================
  const visualMatrix = [
    { vp: 'desktop', viewport: { width: 1280, height: 900 }, compact: false, mode: 'light', title: 'R120 desktop/light: 展开长说明全文后文本/按钮可读性扫描零违规且零横向溢出' },
    { vp: 'desktop', viewport: { width: 1280, height: 900 }, compact: false, mode: 'dark', title: 'R120 desktop/dark: 展开长说明全文后文本/按钮可读性扫描零违规且零横向溢出' },
    { vp: 'mobile', viewport: { width: 390, height: 844 }, compact: true, mode: 'light', title: 'R120 mobile/light: 展开长说明全文后文本/按钮可读性扫描零违规且零横向溢出' },
    { vp: 'mobile', viewport: { width: 390, height: 844 }, compact: true, mode: 'dark', title: 'R120 mobile/dark: 展开长说明全文后文本/按钮可读性扫描零违规且零横向溢出' },
  ];
  for (const { vp, viewport, compact, mode, title } of visualMatrix) {
      await check(title, async () => {
        const vctx = await browser.newContext(compact ? { viewport, isMobile: true, hasTouch: true } : { viewport });
        const vpage = await vctx.newPage();
        vpage.on('pageerror', e => errors.push(e.stack ?? e.message));
        vpage.setDefaultTimeout(8000);
        try {
          await vpage.goto(url);
          await vpage.evaluate(({ compact }) => window.fixture.setLayout({ compact, platform: compact ? 'ios' : 'web' }), { compact });
          await vpage.evaluate(m => window.fixture.setTheme(m), mode);
          await seed(vpage, [{ input: r120Multi(`R120 ${vp} ${mode} 可读性：长说明展开`) }]);
          await pill(vpage).click();
          const card = pendingCard(vpage, 'c-1');
          await card.waitFor({ state: 'visible' });
          const toggle = descToggle(card, 'm-long');
          await (compact ? toggle.tap() : toggle.click());
          await vpage.waitForTimeout(140);
          assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
          const m = await descMetrics(card, 'm-long');
          assert.equal(m.clamp, 'none');
          assert.ok(m.h > 60);
          await vpage.screenshot({ path: join(evidenceDir, `r120-${vp}-${mode}-long-expanded.png`), fullPage: false });
          const mutedRgb = hexToRgb((mode === 'dark' ? darkTheme : lightTheme).colors.foregroundMuted);
          const result = await vpage.evaluate(scanReadability, { mutedRgb, roots: ['[data-testid="composer-bar"]', '[data-testid="choices-popover-shell"]'] });
          assert.ok(result.scanned > 0, `${vp}/${mode}: 应扫描到可见文字`);
          assert.deepEqual(result.violations, [], `${vp}/${mode} 可读性违规: ${JSON.stringify(result.violations)}`);
          await assertNoHorizontalOverflow(vpage, card);
          evidence.dark[`${vp}-${mode}`] = { scanned: result.scanned, violations: result.violations.length, expandedH: m.h };
          await closePanel(vpage);
        } finally {
          await vctx.close();
        }
      });
  }

  if (errors.length) {
    failures.push({ name: 'pageerror', message: sanitizeError(errors.join('\n')) });
    console.error('PAGE ERRORS:\n' + errors.join('\n'));
  }
  await writeFile(join(evidenceDir, 'r120-browser-evidence.json'), JSON.stringify({ total, passed, failed: failures.length, evidence, failures }, null, 2), 'utf8');
  if (failures.length > 0) {
    console.error(`[choices-r120-browser] FAIL ${failures.length} failure(s), ${passed}/${total} checks passed; evidence: ${evidenceDir}`);
    process.exitCode = 1;
  } else {
    console.log(`[choices-r120-browser] PASS ${passed}/${total} checks (desktop 1280 + mobile 390, light + dark), evidence: ${evidenceDir}`);
  }
} finally {
  try { await browser.close(); } catch { /* best effort */ }
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(() => resolve()));
}
