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

// R122 起「待确认」胶囊升级为「问答」分层胶囊：仅待处理时 label 为「问答 · N待答」；R120 全部行为断言不变。
const pill = page => page.getByRole('button', { name: /^问答 · \d+待答$/ });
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
await panel(page).getByRole('button', { name: '关闭问答面板', exact: true }).click();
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

  // ======================= R120 r2（240-F2 独立审查）F1 长词断行 + F2 真实宽度/字素簇校准 =======================
  const R2_A64 = 'A'.repeat(64);
  const R2_URL = 'https://example.com/' + 'very-long-path-segment/'.repeat(8) + 'resource?query=' + 'x'.repeat(40);
  const R2_PATH = 'C:\\Users\\Administrator\\AppData\\Local\\SessionWorkbench\\resources\\very-long-directory-name\\another-long-folder\\file-without-breaks.txt';
  const R2_MIXED = '请打开下面这个链接核对发布记录与回滚步骤：https://example.com/release/2026/12/25/very-long-path-without-any-spaces?token=abcdefghijklmnopqrstuvwxyz0123456789';
  const R2_DETAIL = 'https://example.com/' + 'detail-segment-without-spaces/'.repeat(12) + 'C:\\Users\\Administrator\\AppData\\Local\\very-long-detail-file-name.txt';
  const R2_F1_TOKENS = [['ascii', R2_A64], ['url', R2_URL], ['path', R2_PATH], ['mixed', R2_MIXED]];
  const R2_FAMILY = '👨‍👩‍👧‍👦';
  const R2_FLAG = '🇨🇳';
  const R2_SMILE = '😀';
  const R2_LOWER48 = 'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuv';
  const R2_SHORT_URL = 'https://example.com/docs/r120';
  const R2_SHORT_PATH = 'C:\\Users\\Dev\\Documents\\r120\\notes.txt';
  function r2Multi(title, items, over = {}) {
    return {
      title, hint: 'R120 r2 真实字体宽度与长词断行', allowNote: false, items,
      actions: [
        { id: 'confirm', label: '确认方案', kind: 'primary', submitsSelections: true },
        { id: 'hold', label: '暂不决定', kind: 'secondary', submitsSelections: false },
      ],
      ...over,
    };
  }
  function r2Text(title, items) {
    return { title, hint: '快捷推荐真实宽度与长词断行', mode: 'text', items, actions: [{ id: 'submit', label: '提交回答', kind: 'primary', submitsSelections: true }] };
  }
  async function withFreshR2Page(viewport, compact, fn) {
    const cctx = await browser.newContext(compact ? { viewport, isMobile: true, hasTouch: true } : { viewport });
    const p = await cctx.newPage();
    p.on('pageerror', e => errors.push(e.stack ?? e.message));
    p.setDefaultTimeout(8000);
    try {
      await p.goto(url);
      await p.evaluate(({ compact }) => window.fixture.setLayout({ compact, platform: compact ? 'ios' : 'web' }), { compact });
      await p.evaluate(() => window.fixture.setTheme('light'));
      return await fn(p);
    } finally {
      await cctx.close();
    }
  }
  async function openR2Card(p, defs, cardId = 'c-1') {
    await seed(p, defs);
    await pill(p).click();
    const card = pendingCard(p, cardId);
    await card.waitFor({ state: 'visible' });
    return card;
  }
  async function r2DetailMetrics(card, id) {
    const text = itemDetail(card, id).locator('span').first();
    return text.evaluate(el => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return {
        text: el.textContent, h: r.height, w: r.width, clientH: el.clientHeight, scrollH: el.scrollHeight,
        clientW: el.clientWidth, scrollW: el.scrollWidth, overflowWrap: cs.overflowWrap, wordBreak: cs.wordBreak,
        whiteSpace: cs.whiteSpace, minWidth: cs.minWidth,
      };
    });
  }
  async function assertR2DetailWrapped(card, id, expected, label) {
    const m = await r2DetailMetrics(card, id);
    assert.equal(m.text, expected, `${label}: detail 全文完整`);
    assert.equal(m.overflowWrap, 'anywhere', `${label}: detail overflowWrap:anywhere`);
    assert.equal(m.wordBreak, 'break-word', `${label}: detail wordBreak:break-word`);
    assert.equal(m.whiteSpace, 'pre-wrap', `${label}: detail 保留换行`);
    assert.equal(m.minWidth, '0px', `${label}: detail minWidth:0`);
    assert.ok(m.h > 24, `${label}: 长 URL/路径 detail 必须真实折成多行高度显著大于单行，实际 ${m.h}`);
    assert.ok(m.scrollW <= m.clientW + 1, `${label}: detail 文本不得横向溢出 scrollW=${m.scrollW} clientW=${m.clientW}`);
    assert.ok(m.scrollH <= m.clientH + 1, `${label}: detail 文本不得纵向裁切 scrollH=${m.scrollH} clientH=${m.clientH}`);
    const block = await itemDetail(card, id).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
    assert.ok(block.sw <= block.cw + 1, `${label}: itemDetailBlock 不得横向溢出 ${JSON.stringify(block)}`);
  }

  await check('R120 r2 F1 桌面1280: A×64/长URL/长Windows路径/中文+URL混排无空格说明展开后真实折成多行、高度显著增加、说明与中间ScrollView零横溢', async () => {
    await withFreshR2Page({ width: 1280, height: 900 }, false, async p => {
      const items = R2_F1_TOKENS.map(([id, text], index) => ({ id: `f1-${id}`, label: `长词说明 ${id}`, description: text, ...(index === 0 ? { defaultChecked: true } : {}) }));
      const card = await openR2Card(p, [{ input: r2Multi('R120 r2 F1 桌面长词断行', items) }]);
      for (const [id, text] of R2_F1_TOKENS) {
        const elementId = `f1-${id}`;
        const toggle = descToggle(card, elementId);
        await toggle.waitFor({ state: 'visible' });
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        const before = await descMetrics(card, elementId);
        assert.equal(before.text, text);
        assertCollapsed(before, `桌面 F1 ${id} 折叠`);
        await toggle.click();
        await p.waitForTimeout(140);
        assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
        const expanded = await descMetrics(card, elementId);
        assertExpandedFull(expanded, text, before.h, `桌面 F1 ${id} 展开`);
        const css = await descEl(card, elementId).evaluate(el => ({ overflowWrap: getComputedStyle(el).overflowWrap, wordBreak: getComputedStyle(el).wordBreak, minWidth: getComputedStyle(el).minWidth }));
        assert.equal(css.overflowWrap, 'anywhere', `桌面 F1 ${id} 展开必须 overflowWrap:anywhere`);
        assert.equal(css.wordBreak, 'break-word', `桌面 F1 ${id} 展开必须 wordBreak:break-word`);
        assert.equal(css.minWidth, '0px', `桌面 F1 ${id} minWidth:0`);
        const inner = await innerScroll(card).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
        assert.ok(inner.sw <= inner.cw + 1, `桌面 F1 ${id} 中间 ScrollView 不得横向溢出 ${JSON.stringify(inner)}`);
        await assertNoHorizontalOverflow(p, card);
        evidence.r2 ??= {};
        evidence.r2[`desktop-f1-${id}`] = { collapsedH: before.h, expandedH: expanded.h, scrollW: expanded.scrollW, clientW: expanded.clientW };
        await toggle.click();
        await p.waitForTimeout(100);
        assertCollapsed(await descMetrics(card, elementId), `桌面 F1 ${id} 收起恢复单行`);
      }
      assert.equal(await checkboxIn(card, '长词说明 ascii').getAttribute('aria-checked'), 'true', '展开/收起长词说明不得改变已勾选状态');
      await closePanel(p);
    });
  });

  await check('R120 r2 F1 桌面1280 带detail: A×64说明与itemDetailBlock长URL/Windows路径详情展开均真实折行、零横溢且不重叠', async () => {
    await withFreshR2Page({ width: 1280, height: 900 }, false, async p => {
      const card = await openR2Card(p, [{ input: r2Multi('R120 r2 F1 桌面详情断行', [{ id: 'd1', label: '带详情长词选项', description: R2_A64, detail: R2_DETAIL }]) }]);
      assert.equal(await detailToggle(card, 'd1').count(), 1);
      assert.equal(await descToggle(card, 'd1').count(), 0);
      const before = await descMetrics(card, 'd1');
      assertCollapsed(before, '桌面详情说明折叠');
      assert.equal(await itemDetail(card, 'd1').count(), 0);
      await detailToggle(card, 'd1').click();
      await itemDetail(card, 'd1').waitFor({ state: 'visible' });
      await p.waitForTimeout(140);
      const descExpanded = await descMetrics(card, 'd1');
      assertExpandedFull(descExpanded, R2_A64, before.h, '桌面带详情 A×64 说明同步折行');
      assert.equal(descExpanded.scrollW <= descExpanded.clientW + 1, true);
      assert.equal(await descEl(card, 'd1').evaluate(el => getComputedStyle(el).overflowWrap), 'anywhere');
      await assertR2DetailWrapped(card, 'd1', R2_DETAIL, '桌面 itemDetailBlock 长URL/路径');
      const descBox = await descEl(card, 'd1').boundingBox();
      const detailBox = await itemDetail(card, 'd1').boundingBox();
      assert.ok(descBox.y + descBox.height <= detailBox.y + 0.5, '展开说明与详情块不得重叠');
      const inner = await innerScroll(card).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
      assert.ok(inner.sw <= inner.cw + 1, `桌面详情中间 ScrollView 不得横向溢出 ${JSON.stringify(inner)}`);
      await assertNoHorizontalOverflow(p, card);
      evidence.r2 ??= {};
      evidence.r2['desktop-detail'] = { descCollapsedH: before.h, descExpandedH: descExpanded.h, descScrollW: descExpanded.scrollW, descClientW: descExpanded.clientW };
      await closePanel(p);
    });
  });

  await check('R120 r2 F1 移动390/360/320: A×64/长URL/长Windows路径/中文+URL混排及带detail长词展开后真实多行、高度增加、说明/详情/中间ScrollView零横溢', async () => {
    for (const width of [390, 360, 320]) {
      await withFreshR2Page({ width, height: 844 }, true, async p => {
        const items = R2_F1_TOKENS.map(([id, text], index) => ({ id: `f1-${id}`, label: `长词说明 ${id}`, description: text, ...(index === 0 ? { defaultChecked: true } : {}) }));
        items.push({ id: 'f1-detail', label: '带详情长词说明', description: R2_PATH, detail: R2_DETAIL });
        const card = await openR2Card(p, [{ input: r2Multi(`R120 r2 F1 移动${width}长词断行`, items) }]);
        for (const [id, text] of [...R2_F1_TOKENS, ['detail', R2_PATH]]) {
          const elementId = `f1-${id}`;
          const toggle = id === 'detail' ? detailToggle(card, elementId) : descToggle(card, elementId);
          await toggle.waitFor({ state: 'visible' });
          const before = await descMetrics(card, elementId);
          assert.equal(before.text, text);
          assertCollapsed(before, `移动${width} F1 ${id} 折叠`);
          await toggle.tap();
          await p.waitForTimeout(160);
          assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
          const expanded = await descMetrics(card, elementId);
          assertExpandedFull(expanded, text, before.h, `移动${width} F1 ${id} 展开`);
          assert.equal(await descEl(card, elementId).evaluate(el => getComputedStyle(el).overflowWrap), 'anywhere');
          if (id === 'detail') {
            await itemDetail(card, elementId).waitFor({ state: 'visible' });
            await assertR2DetailWrapped(card, elementId, R2_DETAIL, `移动${width} itemDetailBlock`);
          }
          const inner = await innerScroll(card).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
          assert.ok(inner.sw <= inner.cw + 1, `移动${width} F1 ${id} 中间 ScrollView 不得横向溢出 ${JSON.stringify(inner)}`);
          await assertNoHorizontalOverflow(p, card);
          evidence.r2 ??= {};
          evidence.r2[`mobile${width}-f1-${id}`] = { collapsedH: before.h, expandedH: expanded.h, scrollW: expanded.scrollW, clientW: expanded.clientW };
        }
        assert.equal(await checkboxIn(card, '长词说明 ascii').getAttribute('aria-checked'), 'true', `移动${width}: 展开长词不改勾选`);
        await closePanel(p);
      });
    }
  });

  await check('R120 r2 F2 移动360漏判修复: 😀×18真实截断必须出现按钮且展开全文不横溢；😀×16放得下无按钮；按钮出现后不因占位反馈消失/振荡', async () => {
    await withFreshR2Page({ width: 360, height: 844 }, true, async p => {
      const card = await openR2Card(p, [{ input: r2Multi('R120 r2 F2 360彩色emoji', [
        { id: 'e18', label: '18个彩色笑脸', description: R2_SMILE.repeat(18) },
        { id: 'e16', label: '16个彩色笑脸', description: R2_SMILE.repeat(16) },
      ]) }]);
      await p.waitForTimeout(320);
      const t18 = descToggle(card, 'e18');
      assert.equal(await t18.count(), 1, '360窄屏 😀×18 真实已截断必须显示展开按钮');
      assert.equal(await t18.isVisible(), true);
      assert.equal(await descToggle(card, 'e16').count(), 0, '360窄屏 😀×16 真实约265px<可用282px，不得误出按钮');
      const before = await descMetrics(card, 'e18');
      assert.equal(before.text, R2_SMILE.repeat(18));
      assertCollapsed(before, '360 😀×18 折叠');
      assert.ok(await descEl(card, 'e16').evaluate(el => el.scrollWidth <= el.clientWidth + 1), '😀×16 未出按钮时整行完整无横向裁切');
      await t18.tap();
      await p.waitForTimeout(220);
      assert.equal(await t18.getAttribute('aria-expanded'), 'true');
      const expanded = await descMetrics(card, 'e18');
      assertExpandedFull(expanded, R2_SMILE.repeat(18), before.h, '360 😀×18 展开');
      const inner = await innerScroll(card).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
      assert.ok(inner.sw <= inner.cw + 1, `360 😀×18 展开中间滚动区零横溢 ${JSON.stringify(inner)}`);
      await assertNoHorizontalOverflow(p, card);
      // 反馈回路：按钮占位后即使等多次重排，仍稳定保持按钮与展开态，不消失不折叠。
      await p.waitForTimeout(520);
      assert.equal(await t18.count(), 1, '按钮出现后不得因自身占位压缩宽度而被 onLayout 反馈误撤');
      assert.equal(await t18.getAttribute('aria-expanded'), 'true');
      assert.ok((await descMetrics(card, 'e18')).h > before.h + 8);
      assert.equal(await descToggle(card, 'e16').count(), 0, '😀×16 始终不出现多余按钮');
      await t18.tap();
      await p.waitForTimeout(220);
      assert.equal(await t18.getAttribute('aria-expanded'), 'false');
      assertCollapsed(await descMetrics(card, 'e18'), '360 😀×18 收起');
      await p.waitForTimeout(320);
      assert.equal(await t18.count(), 1, '收起后仍保持可展开入口，不振荡');
      evidence.r2 ??= {};
      evidence.r2['mobile360-emoji18'] = { collapsedH: before.h, expandedH: expanded.h, buttonStableMs: 520 };
      await closePanel(p);
    });
  });

  await check('R120 r2 F2 移动320漏判修复: 😀×16与😀×18均真实截断出现按钮，展开后完整多行、零横溢且按钮稳定', async () => {
    await withFreshR2Page({ width: 320, height: 844 }, true, async p => {
      const card = await openR2Card(p, [{ input: r2Multi('R120 r2 F2 320彩色emoji', [
        { id: 'e16', label: '16个彩色笑脸', description: R2_SMILE.repeat(16) },
        { id: 'e18', label: '18个彩色笑脸', description: R2_SMILE.repeat(18) },
      ]) }]);
      await p.waitForTimeout(320);
      for (const [id, text] of [['e16', R2_SMILE.repeat(16)], ['e18', R2_SMILE.repeat(18)]]) {
        const toggle = descToggle(card, id);
        assert.equal(await toggle.count(), 1, `320窄屏 😀×${id.slice(1)} 真实截断必须显示展开按钮`);
        const before = await descMetrics(card, id);
        assert.equal(before.text, text);
        assertCollapsed(before, `320 😀×${id.slice(1)} 折叠`);
        await toggle.tap();
        await p.waitForTimeout(220);
        assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
        const expanded = await descMetrics(card, id);
        assertExpandedFull(expanded, text, before.h, `320 😀×${id.slice(1)} 展开`);
        const inner = await innerScroll(card).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
        assert.ok(inner.sw <= inner.cw + 1, `320 😀×${id.slice(1)} 中间滚动区零横溢 ${JSON.stringify(inner)}`);
        await assertNoHorizontalOverflow(p, card);
        await p.waitForTimeout(360);
        assert.equal(await toggle.count(), 1, `320 😀×${id.slice(1)} 展开后按钮持续稳定`);
        assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
        evidence.r2 ??= {};
        evidence.r2[`mobile320-emoji${id.slice(1)}`] = { collapsedH: before.h, expandedH: expanded.h, scrollW: expanded.scrollW, clientW: expanded.clientW };
      }
      await closePanel(p);
    });
  });

  await check('R120 r2 F2 防误报: 桌面1280/移动390/360/320 下 ZWJ 家庭序列×10 与国旗×12 真实放得下，绝不出现多余展开按钮（行模式）', async () => {
    for (const [width, height, compact] of [[1280, 900, false], [390, 844, true], [360, 844, true], [320, 844, true]]) {
      await withFreshR2Page({ width, height }, compact, async p => {
        const family10 = R2_FAMILY.repeat(10);
        const flag12 = R2_FLAG.repeat(12);
        const card = await openR2Card(p, [{ input: r2Multi(`R120 r2 F2 ${width}防误报家庭国旗`, [
          { id: 'family', label: '家庭序列十个', description: family10 },
          { id: 'flag', label: '国旗十二面', description: flag12 },
        ]) }]);
        await p.waitForTimeout(340);
        assert.equal(await descToggle(card, 'family').count(), 0, `${width}: ZWJ 家庭序列×10 不得误报按钮`);
        assert.equal(await descToggle(card, 'flag').count(), 0, `${width}: 国旗×12 不得误报按钮`);
        const fm = await descMetrics(card, 'family');
        const fg = await descMetrics(card, 'flag');
        assert.equal(fm.text, family10);
        assert.equal(fg.text, flag12);
        assert.ok(fm.h <= 22 && fg.h <= 22, `${width}: family/flag 说明保持一行`);
        assert.ok(fm.scrollW <= fm.clientW + 1, `${width}: family序列实际可完整显示不横溢 ${fm.scrollW}/${fm.clientW}`);
        assert.ok(fg.scrollW <= fg.clientW + 1, `${width}: 国旗实际可完整显示不横溢 ${fg.scrollW}/${fg.clientW}`);
        evidence.r2 ??= {};
        evidence.r2[`no-false-${width}`] = { familyWidth: fm.w, flagWidth: fg.w, toggles: 0 };
        await closePanel(p);
      });
    }
  });

  await check('R120 r2 F2 文字问答入口: 移动360 快捷推荐家庭序列/国旗不误报；😀×18真实截断显示按钮并可展开全文，输入草稿保持不变', async () => {
    await withFreshR2Page({ width: 360, height: 844 }, true, async p => {
      const card = await openR2Card(p, [{ input: r2Text('R120 r2 F2 快捷推荐真实宽度', [
        { id: 'q-family', label: '家庭推荐', description: R2_FAMILY.repeat(8) },
        { id: 'q-flag', label: '国旗推荐', description: R2_FLAG.repeat(12) },
        { id: 'q-emoji18', label: '笑脸推荐', description: R2_SMILE.repeat(18) },
      ]) }]);
      await p.waitForTimeout(340);
      assert.equal(await descToggle(card, 'q-family').count(), 0, '快捷推荐 ZWJ 家庭序列不得误报多余按钮');
      assert.equal(await descToggle(card, 'q-flag').count(), 0, '快捷推荐国旗不得误报多余按钮');
      const toggle = descToggle(card, 'q-emoji18');
      assert.equal(await toggle.count(), 1, '快捷推荐 😀×18 在360真实截断必须显示展开按钮');
      const input = card.getByRole('textbox', { name: '回答内容', exact: true });
      await input.fill('快捷推荐展开不得覆盖此草稿');
      const before = await descMetrics(card, 'q-emoji18');
      assertCollapsed(before, '360快捷推荐😀×18折叠');
      await toggle.tap();
      await p.waitForTimeout(220);
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      const expanded = await descMetrics(card, 'q-emoji18');
      assertExpandedFull(expanded, R2_SMILE.repeat(18), before.h, '360快捷推荐😀×18展开');
      assert.equal(await input.inputValue(), '快捷推荐展开不得覆盖此草稿', '快捷推荐说明展开不覆盖输入草稿');
      const inner = await innerScroll(card).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
      assert.ok(inner.sw <= inner.cw + 1, `快捷推荐展开中间滚动区零横溢 ${JSON.stringify(inner)}`);
      await assertNoHorizontalOverflow(p, card);
      await closePanel(p);
    });
  });

  await check('R120 r2 F2 桌面短 ASCII 边界: 48字小写串/短URL/短Windows路径真实完全放得下，不出现误报按钮也不横向裁切', async () => {
    await withFreshR2Page({ width: 1280, height: 900 }, false, async p => {
      const card = await openR2Card(p, [{ input: r2Multi('R120 r2 F2 桌面短ASCII边界', [
        { id: 'lower48', label: '四十八字符小写', description: R2_LOWER48 },
        { id: 'url', label: '短链接', description: R2_SHORT_URL },
        { id: 'path', label: '短Windows路径', description: R2_SHORT_PATH },
      ]) }]);
      await p.waitForTimeout(360);
      for (const [id, text] of [['lower48', R2_LOWER48], ['url', R2_SHORT_URL], ['path', R2_SHORT_PATH]]) {
        assert.equal(await descToggle(card, id).count(), 0, `桌面短ASCII「${id}」真实放得下不得误报按钮`);
        const m = await descMetrics(card, id);
        assert.equal(m.text, text);
        assertCollapsed(m, `桌面短ASCII ${id}`);
        assert.ok(m.scrollW <= m.clientW + 1, `桌面短ASCII ${id} 完整显示不横向裁切 scrollW=${m.scrollW} clientW=${m.clientW}`);
        evidence.r2 ??= {};
        evidence.r2[`ascii-${id}`] = { width: m.w, scrollW: m.scrollW, clientW: m.clientW, toggles: 0 };
      }
      await closePanel(p);
    });
  });

  // ======================= R120 r3（240-F2 r2 复审唯一阻断 R2-1 动态 resize/compact/font/content + 可选 W1 独立 CR） =======================
  const R3_RESIZE_URL = 'https://example.com/' + 'a'.repeat(20); // 真实字体固有宽≈256.69px：390完整行312放得下，320完整行242/桌面缩窄后真实截断
  const R3_C30 = '中'.repeat(30); // 真实固有宽360px：桌面1280完整行364放得下；390/320或compact=false@438放不下；sm=16放大到480px
  async function r3ToggleBoxWidth(card, id) {
    const box = await descToggle(card, id).boundingBox();
    return box?.width ?? 0;
  }
  function assertR3SameNode(isSame, label) {
    assert.equal(isSame, true, `${label}: 必须仍是同一挂载的 DOM 实例，未重挂载/重建节点`);
  }
  async function r3ReseedContent(p, title, description) {
    await p.evaluate(({ title, description }) => {
      window.fixture.seedCards('a1', [{
        input: {
          title, hint: 'R120 r3 同卡同id描述内容更新', allowNote: false, mode: 'multi',
          items: [{ id: 'r3-content', label: '动态内容选项', description }],
          actions: [{ id: 'confirm', label: '确认方案', kind: 'primary', submitsSelections: true }],
        },
        opts: { cardId: 'c-1' },
      }]);
    }, { title, description });
  }

  await check('R120 r3 R2-1 动态resize 390→320: 同一挂载长URL由放得下变为真实截断后自动出现展开按钮并可展开全文、零横溢、不振荡', async () => {
    await withFreshR2Page({ width: 390, height: 844 }, true, async p => {
      const title = 'R120 r3 动态resize长URL';
      const card = await openR2Card(p, [{ input: r2Multi(title, [{ id: 'r3-url', label: '动态长URL选项', description: R3_RESIZE_URL }]) }]);
      const desc = descEl(card, 'r3-url');
      const toggle = descToggle(card, 'r3-url');
      await p.waitForTimeout(360);
      assert.equal(await toggle.count(), 0, '390完整行312px > URL固有宽≈256.69px，初始不得误出按钮');
      const before390 = await descMetrics(card, 'r3-url');
      assert.equal(before390.text, R3_RESIZE_URL);
      assertCollapsed(before390, '390 动态长URL初始');
      assert.ok(before390.scrollW <= before390.clientW + 1, `390 长URL完整单行不裁切 ${before390.scrollW}/${before390.clientW}`);
      await desc.evaluate(el => { window.__r3UrlNode = el; });

      await p.setViewportSize({ width: 320, height: 844 });
      await toggle.waitFor({ state: 'visible', timeout: 5000 });
      await p.waitForTimeout(220);
      assert.equal(await desc.evaluate(el => el === window.__r3UrlNode), true, '390→320 同一说明DOM节点未重挂载');
      assert.equal(await toggle.count(), 1, '320完整行242px < URL固有宽≈256.69px，同一挂载实例必须自动出现按钮');
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      const before320 = await descMetrics(card, 'r3-url');
      assertCollapsed(before320, '320 动态长URL按钮出现后折叠');
      const toggleW320 = await r3ToggleBoxWidth(card, 'r3-url');
      const fullWidthWithButton = before320.w + toggleW320 + 4;
      assert.ok(Math.abs(fullWidthWithButton - 242) < 1, `320无按钮完整行宽应恒定≈242，descW+toggleW+4实际 ${fullWidthWithButton} (${before320.w}+${toggleW320}+4)`);
      await toggle.tap();
      await p.waitForTimeout(220);
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      const expanded = await descMetrics(card, 'r3-url');
      assertExpandedFull(expanded, R3_RESIZE_URL, before320.h, '390→320 长URL展开');
      assert.equal(await descEl(card, 'r3-url').evaluate(el => getComputedStyle(el).overflowWrap), 'anywhere');
      const inner = await innerScroll(card).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
      assert.ok(inner.sw <= inner.cw + 1, `390→320 长URL展开后中间ScrollView零横溢 ${JSON.stringify(inner)}`);
      await assertNoHorizontalOverflow(p, card);
      await p.waitForTimeout(520);
      assert.equal(await toggle.count(), 1, '320按钮占位被恒定完整行宽公式抵消，等待520ms仍稳定不消失');
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      evidence.r3 ??= {};
      evidence.r3['mobile390to320-url'] = { widthAt390: before390.w, widthAt320WithButton: before320.w, toggleW: toggleW320, fullWidthComputed: fullWidthWithButton, collapsedH: before320.h, expandedH: expanded.h };
      await closePanel(p);
    });
  });

  await check('R120 r3 R2-1 动态resize 320→390: 同一挂载 😀×18 由真实截断变为放得下后按钮自动消失、清理展开态；再缩回320重新出现且默认折叠', async () => {
    await withFreshR2Page({ width: 320, height: 844 }, true, async p => {
      const card = await openR2Card(p, [{ input: r2Multi('R120 r3 动态resize笑脸', [{ id: 'r3-e18', label: '动态18笑脸', description: R2_SMILE.repeat(18) }]) }]);
      const desc = descEl(card, 'r3-e18');
      const toggle = descToggle(card, 'r3-e18');
      await p.waitForTimeout(360);
      assert.equal(await toggle.count(), 1, '320完整行242px下 😀×18(≈296.58px)初始必须显示按钮');
      await desc.evaluate(el => { window.__r3EmojiNode = el; });
      const before = await descMetrics(card, 'r3-e18');
      assertCollapsed(before, '320 😀×18初始');
      await toggle.tap();
      await p.waitForTimeout(220);
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      const expanded320 = await descMetrics(card, 'r3-e18');
      assertExpandedFull(expanded320, R2_SMILE.repeat(18), before.h, '320 😀×18展开');

      await p.setViewportSize({ width: 390, height: 844 });
      await p.waitForTimeout(520);
      assert.equal(await desc.evaluate(el => el === window.__r3EmojiNode), true, '320→390 同一说明DOM节点未重挂载');
      assert.equal(await descToggle(card, 'r3-e18').count(), 0, '390完整行312px > 😀×18真实≈296.58px，放得下后按钮必须自动消失');
      const widened = await descMetrics(card, 'r3-e18');
      assert.equal(widened.text, R2_SMILE.repeat(18));
      assertCollapsed(widened, '390 😀×18自动收起为完整单行');
      assert.ok(widened.scrollW <= widened.clientW + 1, `390 😀×18完整显示不横溢 ${widened.scrollW}/${widened.clientW}`);

      await p.setViewportSize({ width: 320, height: 844 });
      await descToggle(card, 'r3-e18').waitFor({ state: 'visible', timeout: 5000 });
      await p.waitForTimeout(220);
      assert.equal(await desc.evaluate(el => el === window.__r3EmojiNode), true, '320→390→320 同一说明DOM节点未重挂载');
      assert.equal(await descToggle(card, 'r3-e18').count(), 1, '缩回320后按钮应重新出现');
      assert.equal(await descToggle(card, 'r3-e18').getAttribute('aria-expanded'), 'false', '由放得下变回截断时必须清理旧展开态，重新出现默认折叠');
      const back = await descMetrics(card, 'r3-e18');
      assertCollapsed(back, '缩回320重新出现为折叠态');
      assert.ok(back.h < expanded320.h - 8, '旧展开态不得残留，重新出现高度应回到单行');
      evidence.r3 ??= {};
      evidence.r3['mobile320to390-emoji18'] = { collapsedH: before.h, expandedH: expanded320.h, widthAt390: widened.w, heightBackAt320: back.h };
      await closePanel(p);
    });
  });

  await check('R120 r3 R2-1 动态resize 桌面1280→390→320: 同一挂载中文30字由放得下→缩窄自动出现按钮并可展开→回宽自动消失清展开态→320再次折叠出现', async () => {
    await withFreshR2Page({ width: 1280, height: 900 }, false, async p => {
      const card = await openR2Card(p, [{ input: r2Multi('R120 r3 桌面缩放中文30字', [{ id: 'r3-c30', label: '动态中文三十字', description: R3_C30 }]) }]);
      const desc = descEl(card, 'r3-c30');
      const toggle = descToggle(card, 'r3-c30');
      await p.waitForTimeout(360);
      assert.equal(await toggle.count(), 0, '桌面1280完整行364px > 中文30字360px，初始不得误出按钮');
      const at1280 = await descMetrics(card, 'r3-c30');
      assert.equal(at1280.text, R3_C30);
      assertCollapsed(at1280, '桌面1280中文30字初始');
      assert.ok(at1280.scrollW <= at1280.clientW + 1, `桌面1280中文30字完整单行不裁切 ${at1280.scrollW}/${at1280.clientW}`);
      await desc.evaluate(el => { window.__r3C30Node = el; });

      await p.setViewportSize({ width: 390, height: 900 });
      await toggle.waitFor({ state: 'visible', timeout: 5000 });
      await p.waitForTimeout(220);
      assert.equal(await desc.evaluate(el => el === window.__r3C30Node), true, '1280→390 同一说明DOM节点未重挂载');
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      const before390 = await descMetrics(card, 'r3-c30');
      assertCollapsed(before390, '桌面缩放390中文30字');
      await toggle.click();
      await p.waitForTimeout(220);
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      const expanded390 = await descMetrics(card, 'r3-c30');
      assertExpandedFull(expanded390, R3_C30, before390.h, '桌面缩窄390中文30字展开');
      await assertNoHorizontalOverflow(p, card);

      await p.setViewportSize({ width: 1280, height: 900 });
      await p.waitForTimeout(520);
      assert.equal(await desc.evaluate(el => el === window.__r3C30Node), true, '1280→390→1280 同一说明DOM节点未重挂载');
      assert.equal(await descToggle(card, 'r3-c30').count(), 0, '回宽1280放得下后按钮必须自动消失');
      assertCollapsed(await descMetrics(card, 'r3-c30'), '回宽1280中文30字自动恢复单行');
      await p.setViewportSize({ width: 320, height: 900 });
      await descToggle(card, 'r3-c30').waitFor({ state: 'visible', timeout: 5000 });
      await p.waitForTimeout(220);
      assert.equal(await desc.evaluate(el => el === window.__r3C30Node), true, '1280→…→320 同一说明DOM节点未重挂载');
      assert.equal(await descToggle(card, 'r3-c30').getAttribute('aria-expanded'), 'false', '1280回宽清理展开态后，再次缩窄到320应以折叠态出现');
      const at320 = await descMetrics(card, 'r3-c30');
      assertCollapsed(at320, '桌面缩放320中文30字重新出现折叠');
      assert.ok(at320.h < expanded390.h - 8, '桌面1280→390→320 不残留390展开高度');
      const inner = await innerScroll(card).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
      assert.ok(inner.sw <= inner.cw + 1, `桌面缩放320中文30字零横溢 ${JSON.stringify(inner)}`);
      await assertNoHorizontalOverflow(p, card);
      evidence.r3 ??= {};
      evidence.r3['desktop1280-390-320-c30'] = { widthAt1280: at1280.w, collapsedAt390: before390.h, expandedAt390: expanded390.h, heightBackAt320: at320.h };
      await closePanel(p);
    });
  });

  await check('R120 r3 R2-1 动态compact切换: 同一挂载438px中文30字 compact=true放得下无按钮 → compact=false自动出现并可展开 → 切回true自动消失清展开态 → 再切false重新折叠出现', async () => {
    await withFreshR2Page({ width: 438, height: 844 }, true, async p => {
      const card = await openR2Card(p, [{ input: r2Multi('R120 r3 动态compact中文30字', [{ id: 'r3-c30', label: '动态紧凑切换中文三十字', description: R3_C30 }]) }]);
      const desc = descEl(card, 'r3-c30');
      const toggle = descToggle(card, 'r3-c30');
      await p.waitForTimeout(360);
      assert.equal(await toggle.count(), 0, '438px compact=true完整行360px容得下中文30字360px，不得出按钮');
      const compactTrue = await descMetrics(card, 'r3-c30');
      assert.equal(compactTrue.text, R3_C30);
      assertCollapsed(compactTrue, '438 compact=true中文30字初始');
      assert.ok(Math.abs(compactTrue.w - 360) < 1);
      assert.ok(compactTrue.scrollW <= compactTrue.clientW + 1);
      await desc.evaluate(el => { window.__r3CompactNode = el; });

      await p.evaluate(() => window.fixture.setLayout({ compact: false, platform: 'web' }));
      await toggle.waitFor({ state: 'visible', timeout: 5000 });
      await p.waitForTimeout(220);
      assert.equal(await desc.evaluate(el => el === window.__r3CompactNode), true, 'compact=true→false 同一说明DOM节点未重挂载');
      assert.equal(await toggle.count(), 1, '同宽切换compact=false后完整行≈336px < 360px，必须自动出现按钮');
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      const compactFalse = await descMetrics(card, 'r3-c30');
      assertCollapsed(compactFalse, 'compact=false中文30字折叠');
      const toggleW = await r3ToggleBoxWidth(card, 'r3-c30');
      assert.ok(Math.abs((compactFalse.w + toggleW + 4) - 336) < 1, `compact=false恒定完整行宽应≈336，实际 ${compactFalse.w}+${toggleW}+4=${compactFalse.w + toggleW + 4}`);
      await toggle.click();
      await p.waitForTimeout(220);
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      const expanded = await descMetrics(card, 'r3-c30');
      assertExpandedFull(expanded, R3_C30, compactFalse.h, 'compact=false中文30字展开');
      await assertNoHorizontalOverflow(p, card);

      await p.evaluate(() => window.fixture.setLayout({ compact: true, platform: 'ios' }));
      await p.waitForTimeout(520);
      assert.equal(await desc.evaluate(el => el === window.__r3CompactNode), true, 'compact=false→true 同一说明DOM节点未重挂载');
      assert.equal(await descToggle(card, 'r3-c30').count(), 0, '切回compact=true放得下后按钮必须自动消失');
      assertCollapsed(await descMetrics(card, 'r3-c30'), 'compact=true中文30字恢复完整单行');
      await p.evaluate(() => window.fixture.setLayout({ compact: false, platform: 'web' }));
      await descToggle(card, 'r3-c30').waitFor({ state: 'visible', timeout: 5000 });
      await p.waitForTimeout(220);
      assert.equal(await descToggle(card, 'r3-c30').getAttribute('aria-expanded'), 'false', 'compact切回true已清展开态，再切false应默认折叠');
      const reappeared = await descMetrics(card, 'r3-c30');
      assertCollapsed(reappeared, 'compact=false再次出现折叠');
      assert.ok(reappeared.h < expanded.h - 8);
      evidence.r3 ??= {};
      evidence.r3['compact438-c30'] = { compactTrueWidth: compactTrue.w, compactFalseDescW: compactFalse.w, toggleW, fullWidthComputed: compactFalse.w + toggleW + 4, expandedH: expanded.h, heightAfterReappear: reappeared.h };
      await closePanel(p);
    });
  });

  await check('R120 r3 R2-1 动态字号sm变化: 同一挂载桌面中文30字 sm12放得下无按钮 → sm16真实固有宽480px自动出现按钮并可展开 → 回sm12自动消失清展开态 → 再sm16折叠出现', async () => {
    await withFreshR2Page({ width: 1280, height: 900 }, false, async p => {
      const card = await openR2Card(p, [{ input: r2Multi('R120 r3 动态字号中文30字', [{ id: 'r3-c30', label: '动态字号中文三十字', description: R3_C30 }]) }]);
      const desc = descEl(card, 'r3-c30');
      const toggle = descToggle(card, 'r3-c30');
      await p.waitForTimeout(360);
      assert.equal(await toggle.count(), 0, 'sm12桌面完整行364 > 中文30字360，初始不得出按钮');
      await desc.evaluate(el => { window.__r3FontNode = el; });
      const before = await descMetrics(card, 'r3-c30');
      assert.equal(await desc.evaluate(el => getComputedStyle(el).fontSize), '12px');

      await p.evaluate(() => window.fixture.setFontSize({ sm: 16 }));
      await toggle.waitFor({ state: 'visible', timeout: 5000 });
      await p.waitForTimeout(240);
      assert.equal(await desc.evaluate(el => el === window.__r3FontNode), true, 'sm12→16 同一说明DOM节点未重挂载');
      assert.equal(await desc.evaluate(el => getComputedStyle(el).fontSize), '16px');
      assert.equal(await toggle.count(), 1, 'sm16真实固有宽480px > 完整行364px，必须自动出现按钮');
      const at16 = await descMetrics(card, 'r3-c30');
      assert.equal(at16.text, R3_C30);
      assert.equal(at16.clamp, '1');
      assert.ok(at16.h > 0 && at16.h <= 26, `sm16折叠单行高度应约20px，实际 ${at16.h}`);
      await toggle.click();
      await p.waitForTimeout(220);
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      const expanded = await descMetrics(card, 'r3-c30');
      assertExpandedFull(expanded, R3_C30, at16.h, 'sm16中文30字展开');
      await assertNoHorizontalOverflow(p, card);

      await p.evaluate(() => window.fixture.setFontSize({ sm: 12 }));
      await p.waitForTimeout(520);
      assert.equal(await desc.evaluate(el => el === window.__r3FontNode), true, 'sm16→12 同一说明DOM节点未重挂载');
      assert.equal(await desc.evaluate(el => getComputedStyle(el).fontSize), '12px');
      assert.equal(await descToggle(card, 'r3-c30').count(), 0, '回sm12放得下后按钮必须自动消失');
      const back = await descMetrics(card, 'r3-c30');
      assertCollapsed(back, '回sm12中文30字完整单行');
      assert.ok(back.h < expanded.h - 8, '字号回12后不得残留sm16展开高度');
      await p.evaluate(() => window.fixture.setFontSize({ sm: 16 }));
      await descToggle(card, 'r3-c30').waitFor({ state: 'visible', timeout: 5000 });
      await p.waitForTimeout(240);
      assert.equal(await descToggle(card, 'r3-c30').getAttribute('aria-expanded'), 'false', 'sm16再次出现应默认折叠，旧展开态已清理');
      assert.equal(await descToggle(card, 'r3-c30').count(), 1);
      evidence.r3 ??= {};
      evidence.r3['font-sm12-16-c30'] = { collapsedAt12: before.h, collapsedAt16: at16.h, expandedAt16: expanded.h, heightBackAt12: back.h };
      await closePanel(p);
    });
  });

  await check('R120 r3 R2-1 动态description内容变化: 同一挂载同id短说明无按钮 → 原地更新为长URL自动出现并可展开 → 更新回短说明自动消失清展开态 → 再更新长URL折叠出现', async () => {
    await withFreshR2Page({ width: 1280, height: 900 }, false, async p => {
      const title = 'R120 r3 动态描述内容同id';
      const shortA = '短说明放得下';
      const shortB = '改短后仍放得下';
      const card = await openR2Card(p, [{ input: r2Multi(title, [{ id: 'r3-content', label: '动态内容选项', description: shortA }]) }]);
      const desc = descEl(card, 'r3-content');
      await p.waitForTimeout(360);
      assert.equal(await descToggle(card, 'r3-content').count(), 0, '初始短说明不应出按钮');
      assert.equal((await descMetrics(card, 'r3-content')).text, shortA);
      await desc.evaluate(el => { window.__r3ContentNode = el; });

      await r3ReseedContent(p, title, R2_URL);
      await descToggle(card, 'r3-content').waitFor({ state: 'visible', timeout: 5000 });
      await p.waitForTimeout(240);
      assert.equal(await desc.evaluate(el => el === window.__r3ContentNode), true, 'description原地更新为长URL后仍是同一说明DOM节点（未重挂载）');
      assert.equal(await descToggle(card, 'r3-content').count(), 1, '同id说明内容由短变长后必须自动重测并出现按钮');
      const before = await descMetrics(card, 'r3-content');
      assert.equal(before.text, R2_URL);
      assertCollapsed(before, '动态长URL折叠');
      await descToggle(card, 'r3-content').click();
      await p.waitForTimeout(220);
      assert.equal(await descToggle(card, 'r3-content').getAttribute('aria-expanded'), 'true');
      const expanded = await descMetrics(card, 'r3-content');
      assertExpandedFull(expanded, R2_URL, before.h, '动态长URL展开');
      await assertNoHorizontalOverflow(p, card);

      await r3ReseedContent(p, title, shortB);
      await p.waitForTimeout(520);
      assert.equal(await desc.evaluate(el => el === window.__r3ContentNode), true, 'description原地更新回短说明后仍是同一说明DOM节点');
      assert.equal(await descToggle(card, 'r3-content').count(), 0, '同id内容变短放得下后按钮必须自动消失');
      const shortened = await descMetrics(card, 'r3-content');
      assert.equal(shortened.text, shortB);
      assertCollapsed(shortened, '更新回短说明恢复单行');
      assert.ok(shortened.h < expanded.h - 8, '内容变短后旧长URL展开高度不得残留');
      await r3ReseedContent(p, title, R2_URL);
      await descToggle(card, 'r3-content').waitFor({ state: 'visible', timeout: 5000 });
      await p.waitForTimeout(240);
      assert.equal(await desc.evaluate(el => el === window.__r3ContentNode), true, 'description再次更新为长URL仍是同一节点');
      assert.equal(await descToggle(card, 'r3-content').getAttribute('aria-expanded'), 'false', '内容更新回长URL重新出现时应已清理旧展开态，默认折叠');
      const reappeared = await descMetrics(card, 'r3-content');
      assert.equal(reappeared.text, R2_URL);
      assertCollapsed(reappeared, '长URL再次出现折叠');
      evidence.r3 ??= {};
      evidence.r3['description-content-update'] = { initial: shortA, collapsedLongH: before.h, expandedLongH: expanded.h, shortenedH: shortened.h, heightReappeared: reappeared.h, sameNode: true };
      await closePanel(p);
    });
  });

  await check('R120 r3 W1 可选独立CR: 说明含独立 \\r / \\r\\n 仅展示归一化为 \\n，展开后真实多行高度>16px；itemDetailBlock detail 同样归一化真实折行', async () => {
    await withFreshR2Page({ width: 1280, height: 900 }, false, async p => {
      const rawRow = '第一行短说明\r第二行短说明\r\n第三行短说明';
      const normRow = '第一行短说明\n第二行短说明\n第三行短说明';
      const rawDetailDesc = '说明甲\r说明乙';
      const normDetailDesc = '说明甲\n说明乙';
      const rawDetail = '详情甲\r详情乙\r\n详情丙';
      const normDetail = '详情甲\n详情乙\n详情丙';
      const card = await openR2Card(p, [{ input: r2Multi('R120 r3 W1 独立CR换行', [
        { id: 'cr-row', label: '独立CR说明选项', description: rawRow },
        { id: 'cr-detail', label: '独立CR带详情选项', description: rawDetailDesc, detail: rawDetail },
      ]) }]);
      await p.waitForTimeout(300);
      const rowToggle = descToggle(card, 'cr-row');
      assert.equal(await rowToggle.count(), 1, '含独立 CR 的短说明必须提供展开入口');
      const before = await descMetrics(card, 'cr-row');
      assert.equal(before.text, normRow, '独立 CR/CRLF 展示必须归一化为 LF');
      assertCollapsed(before, '独立CR说明折叠');
      await rowToggle.click();
      await p.waitForTimeout(180);
      assert.equal(await rowToggle.getAttribute('aria-expanded'), 'true');
      const expanded = await descMetrics(card, 'cr-row');
      assertExpandedFull(expanded, normRow, before.h, '独立CR说明展开真实多行');
      assert.ok(expanded.h > 16, `独立 CR 展开后高度必须>16px真实多行，实际 ${expanded.h}`);
      assert.ok(expanded.h >= before.h + 32, `三行说明展开高度至少增加两行，实际 ${before.h}→${expanded.h}`);
      const inner = await innerScroll(card).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
      assert.ok(inner.sw <= inner.cw + 1);
      await assertNoHorizontalOverflow(p, card);

      assert.equal(await descToggle(card, 'cr-detail').count(), 0, '同时带 detail 继续保留原详情按钮契约');
      assert.equal(await detailToggle(card, 'cr-detail').count(), 1);
      assert.equal((await descMetrics(card, 'cr-detail')).text, normDetailDesc, '带详情选项的 description 中独立 CR 同样展示归一化');
      await detailToggle(card, 'cr-detail').click();
      await itemDetail(card, 'cr-detail').waitFor({ state: 'visible' });
      await p.waitForTimeout(180);
      await assertR2DetailWrapped(card, 'cr-detail', normDetail, 'itemDetailBlock 独立CR detail');
      evidence.r3 ??= {};
      evidence.r3['w1-cr-newlines'] = { normalized: true, collapsedH: before.h, expandedH: expanded.h };
      await closePanel(p);
    });
  });

  await check('R120 r3 R2-1 无ResizeObserver回退 window.resize: 真机环境禁用RO后同一挂载390→320长URL仍自动重测出现按钮并可展开', async () => {
    const cctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const p = await cctx.newPage();
    p.on('pageerror', e => errors.push(e.stack ?? e.message));
    p.setDefaultTimeout(8000);
    try {
      await p.addInitScript(() => {
        try { Object.defineProperty(window, 'ResizeObserver', { value: undefined, writable: true, configurable: true }); } catch { window.ResizeObserver = undefined; }
      });
      await p.goto(url);
      await p.evaluate(() => window.fixture.setLayout({ compact: true, platform: 'ios' }));
      await p.evaluate(() => window.fixture.setTheme('light'));
      assert.equal(await p.evaluate(() => typeof window.ResizeObserver), 'undefined', '本用例必须真实禁用 ResizeObserver 以验证 window.resize 回退');
      const card = await openR2Card(p, [{ input: r2Multi('R120 r3 回退window.resize', [{ id: 'r3-url-fallback', label: 'RO缺失动态长URL', description: R3_RESIZE_URL }]) }]);
      const desc = descEl(card, 'r3-url-fallback');
      const toggle = descToggle(card, 'r3-url-fallback');
      await p.waitForTimeout(360);
      assert.equal(await toggle.count(), 0, '390长URL放得下初始无按钮');
      await desc.evaluate(el => { window.__r3FallbackNode = el; });
      await p.setViewportSize({ width: 320, height: 844 });
      await toggle.waitFor({ state: 'visible', timeout: 5000 });
      await p.waitForTimeout(220);
      assert.equal(await desc.evaluate(el => el === window.__r3FallbackNode), true, 'window.resize回退路径同一DOM节点未重挂载');
      assert.equal(await toggle.count(), 1, '无ResizeObserver时必须由window.resize监听自动重测并显示320截断按钮');
      const before = await descMetrics(card, 'r3-url-fallback');
      assertCollapsed(before, 'RO缺失320折叠');
      await toggle.tap();
      await p.waitForTimeout(220);
      const expanded = await descMetrics(card, 'r3-url-fallback');
      assertExpandedFull(expanded, R3_RESIZE_URL, before.h, 'RO缺失window.resize回退展开');
      await assertNoHorizontalOverflow(p, card);
      evidence.r3 ??= {};
      evidence.r3['fallback-window-resize'] = { resizeObserverAvailable: false, collapsedH: before.h, expandedH: expanded.h };
      await closePanel(p);
      // 面板卸载后再触发窗口 resize，不应出现已卸载节点异常（pageerror 由 errors 收口）。
      await p.setViewportSize({ width: 360, height: 844 });
      await p.waitForTimeout(180);
    } finally {
      await cctx.close();
    }
  });

  // ======================= R120 r4（240-F2 r3 复审唯一阻断 R3-1：无按钮时不得多加 4px gap） =======================
  const R4_EN = 'a'.repeat(55) + 'i'; // 真实字体固有宽≈367.998px：桌面无按钮完整行364px，真实溢出≈3.998px，旧代码无按钮也加4px → 368.5阈值漏判
  const R4_PATH = 'C:\\AppData\\Local\\SessionWorkbench\\resources\\app\\choices.jsx'; // 真实字体固有宽≈367.0195px：真实溢出≈3.0195px，旧代码同样漏判
  const R4_CJK25 = '中'.repeat(25); // 真实固有宽300px：375px compact完整行297px，真实溢出3px；390px完整行312px放得下

  await check('R120 r4 R3-1 近阈值边界: 桌面1280下溢出约3~4px的英文/Windows路径与375px下25个中文(300px>297px溢出3px)初始即出现按钮、可展开零横溢；375↔390动态显隐清展开态无振荡', async () => {
    const missing = [];
    await withFreshR2Page({ width: 1280, height: 900 }, false, async p => {
      const card = await openR2Card(p, [{ input: r2Multi('R120 r4 R3-1 桌面近阈值', [
        { id: 'r4-en', label: '近阈值无空格英文', description: R4_EN },
        { id: 'r4-path', label: '近阈值Windows路径', description: R4_PATH },
      ]) }]);
      await p.waitForTimeout(380);
      const counts = { english: await descToggle(card, 'r4-en').count(), path: await descToggle(card, 'r4-path').count() };
      if (counts.english !== 1 || counts.path !== 1) {
        missing.push({ viewport: 'desktop1280', expected: { english: 1, path: 1 }, actual: counts });
      } else {
        evidence.r4 ??= {};
        for (const [id, text, key] of [['r4-en', R4_EN, 'english'], ['r4-path', R4_PATH, 'path']]) {
          const toggle = descToggle(card, id);
          assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
          const before = await descMetrics(card, id);
          assert.equal(before.text, text);
          assertCollapsed(before, `桌面 R3-1 近阈值 ${key} 初始`);
          const toggleW = await r3ToggleBoxWidth(card, id);
          const fullComputed = before.w + toggleW + 4;
          assert.ok(Math.abs(fullComputed - 364) < 1, `桌面有按钮时恒定完整行宽仍应≈364，实际 ${before.w}+${toggleW}+4=${fullComputed}`);
          await toggle.click();
          await p.waitForTimeout(220);
          assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
          const expanded = await descMetrics(card, id);
          assertExpandedFull(expanded, text, before.h, `桌面 R3-1 近阈值 ${key} 展开`);
          const inner = await innerScroll(card).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
          assert.ok(inner.sw <= inner.cw + 1, `桌面 R3-1 近阈值 ${key} 展开后中间ScrollView零横溢 ${JSON.stringify(inner)}`);
          await assertNoHorizontalOverflow(p, card);
          evidence.r4[`desktop-${key}`] = { intrinsicWidth: key === 'english' ? 367.998 : 367.0195, noButtonFullWidth: 364, overflowPx: key === 'english' ? 3.998 : 3.0195, descWWithToggle: before.w, toggleW, fullWidthComputed: fullComputed, collapsedH: before.h, expandedH: expanded.h };
        }
      }
      await closePanel(p);
    });

    await withFreshR2Page({ width: 375, height: 844 }, true, async p => {
      const card = await openR2Card(p, [{ input: r2Multi('R120 r4 R3-1 移动375近阈值', [{ id: 'r4-cjk25', label: '近阈值25个中文', description: R4_CJK25 }]) }]);
      const toggle = descToggle(card, 'r4-cjk25');
      await p.waitForTimeout(380);
      const initialCount = await toggle.count();
      if (initialCount !== 1) {
        missing.push({ viewport: 'mobile375-cjk25', expected: 1, actual: initialCount });
      } else {
        const desc = descEl(card, 'r4-cjk25');
        await desc.evaluate(el => { window.__r4CjkNode = el; });
        const before = await descMetrics(card, 'r4-cjk25');
        assert.equal(before.text, R4_CJK25);
        assertCollapsed(before, '375 中文25字初始');
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        const toggleW = await r3ToggleBoxWidth(card, 'r4-cjk25');
        const fullComputed = before.w + toggleW + 4;
        assert.ok(Math.abs(fullComputed - 297) < 1, `375有按钮时恒定完整行宽应≈297（无按钮297，真实固有300溢出3），实际 ${before.w}+${toggleW}+4=${fullComputed}`);
        await toggle.tap();
        await p.waitForTimeout(220);
        assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
        const expanded = await descMetrics(card, 'r4-cjk25');
        assertExpandedFull(expanded, R4_CJK25, before.h, '375 中文25字展开');
        assert.ok(expanded.h > before.h + 8, `25中文300px在压缩后可用宽真实折成多行，高度 ${before.h}→${expanded.h}`);
        const inner = await innerScroll(card).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
        assert.ok(inner.sw <= inner.cw + 1, `375 中文25字展开中间ScrollView零横溢 ${JSON.stringify(inner)}`);
        await assertNoHorizontalOverflow(p, card);
        await p.waitForTimeout(420);
        assert.equal(await toggle.count(), 1, '375按钮出现后占位不振荡，等待420ms仍保持');
        assert.equal(await toggle.getAttribute('aria-expanded'), 'true');

        await p.setViewportSize({ width: 390, height: 844 });
        await toggle.waitFor({ state: 'detached', timeout: 5000 });
        await p.waitForTimeout(320);
        assert.equal(await desc.evaluate(el => el === window.__r4CjkNode), true, '375→390同一说明DOM节点未重挂载');
        assert.equal(await descToggle(card, 'r4-cjk25').count(), 0, '390完整行312px > 中文25字300px，放得下后按钮自动消失');
        const widened = await descMetrics(card, 'r4-cjk25');
        assert.equal(widened.text, R4_CJK25);
        assertCollapsed(widened, '390 中文25字自动恢复完整单行');
        assert.ok(widened.scrollW <= widened.clientW + 1, `390中文25字放得下无裁切 ${widened.scrollW}/${widened.clientW}`);
        await p.waitForTimeout(260);
        assert.equal(await descToggle(card, 'r4-cjk25').count(), 0, '390放得下后不振荡复出');

        await p.setViewportSize({ width: 375, height: 844 });
        await descToggle(card, 'r4-cjk25').waitFor({ state: 'visible', timeout: 5000 });
        await p.waitForTimeout(240);
        assert.equal(await desc.evaluate(el => el === window.__r4CjkNode), true, '375→390→375同一说明DOM节点未重挂载');
        assert.equal(await descToggle(card, 'r4-cjk25').getAttribute('aria-expanded'), 'false', '缩回375重现有按钮但必须默认折叠（390时已清展开态）');
        const back = await descMetrics(card, 'r4-cjk25');
        assertCollapsed(back, '缩回375重现为折叠16px单行入口');
        assert.ok(back.h < expanded.h - 8, '旧展开高度不得残留');
        await p.waitForTimeout(420);
        assert.equal(await descToggle(card, 'r4-cjk25').count(), 1, '375重现后保持稳定不振荡');
        evidence.r4 ??= {};
        evidence.r4['mobile375-cjk25'] = { intrinsicWidth: 300, noButtonFullWidthAt375: 297, overflowPx: 3, descWWithToggle: before.w, toggleW, fullWidthComputed: fullComputed, collapsedAt375: before.h, expandedAt375: expanded.h, widthAt390: widened.w, heightBackAt375: back.h };
      }
      await closePanel(p);
    });
    assert.deepEqual(missing, [], `R3-1近阈值漏报（旧实现无按钮也加4px gap）: ${missing.map(x => `${x.viewport} expected=${JSON.stringify(x.expected)} actual=${JSON.stringify(x.actual)}`).join('；')}`);
  });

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
