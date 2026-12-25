import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { sanitizeError } from '../shared/sanitize.ts';
import { scanReadability, hexToRgb, lightTheme, darkTheme } from './host-theme.mjs';

// R74（派单 200）真实无头浏览器 E2E：确认卡片「言简意赅 + 按需展开」两层自包含结构。
// 覆盖默认极简态、背景折叠、选项独立详情不误改选中态、纯文字问答推荐条目卡片、
// 长背景+多个选项详情展开后中间可滚且底部按钮吸底可见、零横向溢出、桌面 1280 与 390 窄屏、浅/深色。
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
const evidenceDir = process.env.R74_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-choices-r74-evidence');
await mkdir(evidenceDir, { recursive: true });

const browser = await launchHeadlessChromium();
let count = 0;
const errors = [];
async function check(name, fn) { await fn(); console.log(`PASS ${++count}: ${name}`); }

// 派单 221（R80）/ R122：问答胶囊直接复用宿主 ComposerPill，按宿主无障碍名（label）定位；仅有待处理时标签为「问答 · N待答」。
const pill = page => page.getByRole('button', { name: /^问答 · \d+待答$/ });
const panel = page => page.locator('[data-testid="choices-pending-panel"]');
const pendingCard = (page, id) => panel(page).locator(`[data-testid="choice-pending-card-${id}"]`);
const collapsed = (page, id) => panel(page).locator(`[data-testid="choice-pending-collapsed-${id}"]`);
const buttonIn = (scope, label) => scope.getByRole('button', { name: label, exact: true });
const radioIn = (scope, label) => scope.getByRole('radio', { name: label, exact: true });
const checkboxIn = (scope, label) => scope.getByRole('checkbox', { name: label, exact: true });
const innerScroll = card => card.locator('[data-testid^="choice-scroll-"]');
const bgToggle = card => card.locator('[data-testid="choice-background-toggle"]');
const bgDetail = card => card.locator('[data-testid="choice-background-detail"]');
const itemToggle = (card, id) => card.locator(`[data-testid="choice-detail-toggle-${id}"]`);
const itemDetail = (card, id) => card.locator(`[data-testid="choice-item-detail-${id}"]`);

const BASE_BG_ONE = '背景第一段：本次发布包含支付回调幂等改造，已在预发环境完成压测与回滚演练。';
const BASE_BG_TWO = '背景第二段：今晚灰度可先放量 5%，明早全量更稳妥但晚一天；灰度窗口约 15 分钟可回滚。';
const BASE_BG = `${BASE_BG_ONE}\n\n${BASE_BG_TWO}`;
const A_DETAIL_ONE = '推荐理由第一段：灰度范围小，出错只影响少量流量，回滚成本最低。';
const A_DETAIL_TWO = '推荐理由第二段：明早全量前还有一整个窗口可以观察监控与错误率。';
const A_DETAIL = `${A_DETAIL_ONE}\n\n${A_DETAIL_TWO}`;
const B_DETAIL = '备选利弊第一段：白天人力充足，回滚协作更快。\n\n备选利弊第二段：但用户晚一天用上新功能，灰度验证也更晚。';
const BASE_HINT = '一句话结论：推荐今晚小范围灰度，风险可控且最快验证';
const LONG_BG = Array.from({ length: 16 }, (_, i) => `长背景第 ${i + 1} 段：` + '本次发布涉及支付回调幂等改造与订单导出链路，需要同时权衡上线速度、影响面、回滚窗口与白天协作人力，因此把完整前因后果放进默认折叠的背景依据里。').join('\n\n');
const LONG_DETAILS = {
  'opt-a': Array.from({ length: 5 }, (_, i) => `推荐方案第 ${i + 1} 点：` + '灰度范围小、监控指标齐全，出问题时可在 15 分钟内回滚到旧版本，对用户影响最小，同时能在明早全量前拿到真实流量数据。').join('\n\n'),
  'opt-b': Array.from({ length: 5 }, (_, i) => `备选方案第 ${i + 1} 点：` + '白天人力充足、协作排查更快，但新功能晚一天上线，灰度验证也要顺延，遇到问题时发布窗口与值班安排需要重新协调。').join('\n\n'),
  'opt-c': Array.from({ length: 5 }, (_, i) => `延后方案第 ${i + 1} 点：` + '可以等待更多前置条件成熟，但会拖慢本周迭代节奏，并影响已经排期的运营活动与对外沟通，需要额外说明延期原因。').join('\n\n'),
};

function r74Multi(title, over = {}) {
  return {
    title,
    hint: BASE_HINT,
    detail: BASE_BG,
    items: [
      { id: 'opt-a', label: '今晚灰度 5%', description: '风险可控，最快验证', recommended: true, detail: A_DETAIL, defaultChecked: true },
      { id: 'opt-b', label: '明早全量发布', description: '更稳妥但晚一天', detail: B_DETAIL },
      { id: 'opt-c', label: '延后到下周一', description: '不推荐，迭代节奏受影响' },
    ],
    actions: [
      { id: 'confirm', label: '确认方案', kind: 'primary', submitsSelections: true },
      { id: 'hold', label: '暂不决定', kind: 'secondary', submitsSelections: false },
    ],
    ...over,
  };
}
function r74NoDetail(title) {
  return r74Multi(title, {
    title,
    detail: undefined,
    items: [
      { id: 'opt-a', label: '直接确认', description: '一句话说明结论' },
      { id: 'opt-b', label: '再想一想', description: '另一句简洁说明' },
    ],
    actions: [
      { id: 'confirm', label: '确认', kind: 'primary', submitsSelections: true },
      { id: 'hold', label: '取消', kind: 'secondary', submitsSelections: false },
    ],
  });
}
function r74Long(title) {
  return {
    title,
    hint: '长背景与多个长选项详情同时展开时，中间可滚动且底部按钮始终可见',
    detail: LONG_BG,
    items: [
      { id: 'opt-a', label: '今晚灰度 5%', description: '风险可控，最快验证', recommended: true, detail: LONG_DETAILS['opt-a'], defaultChecked: true },
      { id: 'opt-b', label: '明早全量发布', description: '更稳妥但晚一天', detail: LONG_DETAILS['opt-b'] },
      { id: 'opt-c', label: '延后到下周一', description: '不推荐，迭代节奏受影响', detail: LONG_DETAILS['opt-c'] },
    ],
    actions: [
      { id: 'confirm', label: '确认方案', kind: 'primary', submitsSelections: true },
      { id: 'hold', label: '暂不决定', kind: 'secondary', submitsSelections: false },
    ],
  };
}
function r74Text(title, over = {}) {
  return {
    title,
    hint: '可直接点推荐条目填入文字框，也可以自己输入；点详情只看理由不覆盖输入',
    detail: BASE_BG,
    mode: 'text',
    items: [
      { id: 'q1', label: '先发日报，再修缺陷', description: '保持日报节奏，缺陷随后集中修复', recommended: true, detail: '推荐理由：日报时效性强，先发日报能保证信息同步，再集中修复缺陷效率更高。' },
      { id: 'q2', label: '先修缺陷，日报明早补', description: '缺陷优先，日报顺延到明早', detail: '备选理由：线上缺陷影响面更大时优先修复，但日报会晚一天送达，需要提前告知读者。' },
      { id: 'q3', label: '先同步排期，再逐项推进', description: '先对齐优先级再执行' },
    ],
    ...over,
  };
}

async function seed(page, defs, { mountTimeline = false } = {}) {
  await page.evaluate(({ defs, mountTimeline }) => {
    window.fixture.clearChoices('a1');
    window.fixture.clearCards();
    const cards = window.fixture.seedCards('a1', defs);
    if (mountTimeline) window.fixture.mountCards(defs.map(d => window.fixture.toolCallItem('antigravity', d.input)));
    return cards;
  }, { defs, mountTimeline });
}
async function closePanel(page) {
  if (await panel(page).count()) {
    await panel(page).getByRole('button', { name: '关闭问答面板', exact: true }).click();
    await panel(page).waitFor({ state: 'detached' });
  }
}
async function scrollInnerTo(page, card, where) {
  await innerScroll(card).evaluate((el, target) => {
    el.scrollTop = target === 'bottom' ? el.scrollHeight : 0;
    el.dispatchEvent(new Event('scroll'));
  }, where);
  await page.waitForTimeout(140);
}
async function footerGeometry(page, card, labels = ['确认方案', '暂不决定']) {
  const buttons = [];
  for (const label of labels) {
    const btn = buttonIn(card, label);
    const box = await btn.boundingBox();
    buttons.push({ label, box, visible: await btn.isVisible() });
  }
  const vp = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
  const shell = await page.locator('[data-testid="choices-popover-shell"]').boundingBox();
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
async function assertNoHorizontalOverflow(page, card) {
  const cardM = await card.evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
  assert.ok(cardM.sw <= cardM.cw + 1, `卡片不得横向溢出: ${JSON.stringify(cardM)}`);
  const panelM = await panel(page).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
  assert.ok(panelM.sw <= panelM.cw + 1, `弹层不得横向溢出: ${JSON.stringify(panelM)}`);
  const docM = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: innerWidth }));
  assert.ok(docM.sw <= docM.iw + 1, `页面不得横向溢出: ${JSON.stringify(docM)}`);
}

try {
  // ======================= 桌面 1280（浅色主体断言） =======================
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.stack ?? e.message));
  page.setDefaultTimeout(8000);
  await page.goto(url);
  await page.evaluate(() => window.fixture.setLayout({ compact: false, platform: 'web' }));
  await page.evaluate(() => window.fixture.setTheme('light'));

  await check('R74 桌面1280: 默认极简——仅标题+简短导语+推荐小标签+单行副文案；background/选项详情默认折叠，无详情项无按钮', async () => {
    await seed(page, [{ input: r74Multi('R74 默认极简：选择发布方案') }]);
    await pill(page).click();
    const card = pendingCard(page, 'c-1');
    await card.waitFor({ state: 'visible' });
    const box = await card.boundingBox();
    assert.ok(box.height <= 340, `默认精简态卡片高度应克制（≤340px），实际 ${box.height}`);
    assert.ok(await card.getByText('R74 默认极简：选择发布方案', { exact: true }).isVisible());
    assert.ok(await card.getByText(BASE_HINT, { exact: true }).isVisible());
    // 默认不展示任何背景/选项详述正文。
    assert.equal(await bgDetail(card).count(), 0, '背景正文默认折叠不渲染');
    assert.equal(await card.locator('[data-testid^="choice-item-detail-"]').count(), 0, '选项详情默认折叠不渲染');
    assert.equal(await card.getByText(BASE_BG_ONE, { exact: false }).count(), 0);
    assert.ok(await buttonIn(card, '▸ 查看背景与依据').isVisible(), 'detail 非空时默认显示一行背景折叠开关');
    assert.equal(await bgToggle(card).getAttribute('aria-expanded'), 'false');
    // 仅带 detail 的选项渲染独立「详情 ▸」。
    const toggles = card.locator('[data-testid^="choice-detail-toggle-"]');
    assert.equal(await toggles.count(), 2, 'opt-a/opt-b 有 detail 各一个独立详情按钮，opt-c 无 detail 不渲染');
    for (const text of await toggles.allInnerTexts()) assert.equal(text.trim(), '详情 ▸');
    assert.equal(await itemToggle(card, 'opt-c').count(), 0);
    // 推荐小标签只给 recommended:true 的选项。
    const badge = card.locator('[data-testid="choice-recommended-opt-a"]');
    assert.equal(await badge.count(), 1);
    assert.equal((await badge.innerText()).trim(), '推荐');
    assert.ok(await badge.isVisible());
    assert.equal(await card.locator('[data-testid="choice-recommended-opt-b"]').count(), 0);
    assert.equal(await card.locator('[data-testid="choice-recommended-opt-c"]').count(), 0);
    // 1 行简洁副文案。
    assert.ok(await card.getByText('风险可控，最快验证', { exact: true }).isVisible());
    assert.ok(await card.getByText('更稳妥但晚一天', { exact: true }).isVisible());
    const descBox = await card.getByText('风险可控，最快验证', { exact: true }).evaluate(el => ({ h: el.getBoundingClientRect().height, text: el.textContent }));
    assert.ok(descBox.h <= 20, `description 应为 1 行简洁副文案，实际高度 ${descBox.h}`);
    await closePanel(page);

    // 未填 detail、无 recommended/details 的旧式卡片绝不渲染任何新增开关或标签。
    await seed(page, [{ input: r74NoDetail('R74 旧式极简卡') }]);
    await pill(page).click();
    const plain = pendingCard(page, 'c-1');
    await plain.waitFor({ state: 'visible' });
    assert.equal(await bgToggle(plain).count(), 0, '未填 detail 绝不渲染背景按钮');
    assert.equal(await plain.getByText(/查看背景与依据|收起背景/).count(), 0);
    assert.equal(await plain.locator('[data-testid^="choice-recommended-"]').count(), 0);
    assert.equal(await plain.locator('[data-testid^="choice-detail-toggle-"]').count(), 0);
    assert.ok(await buttonIn(plain, '确认').isVisible());
    await closePanel(page);
  });

  await check('R74 桌面1280: 背景折叠开关 ▸ 查看背景与依据 ↔ ▾ 收起背景（aria-expanded），原地展开保留换行分段，再点收起', async () => {
    await seed(page, [{ input: r74Multi('R74 背景折叠：选择发布方案') }]);
    await pill(page).click();
    const card = pendingCard(page, 'c-1');
    await card.waitFor({ state: 'visible' });
    const toggle = bgToggle(card);
    assert.equal((await toggle.innerText()).trim(), '▸ 查看背景与依据');
    assert.equal(await toggle.getAttribute('aria-label'), '▸ 查看背景与依据');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await toggle.getAttribute('role'), 'button');
    await toggle.click();
    await page.waitForTimeout(120);
    assert.equal((await toggle.innerText()).trim(), '▾ 收起背景');
    assert.equal(await toggle.getAttribute('aria-label'), '▾ 收起背景');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await bgDetail(card).waitFor({ state: 'visible' });
    const detail = await bgDetail(card).evaluate(el => {
      const spans = Array.from(el.querySelectorAll('span'));
      return { text: el.textContent, ws: spans.map(s => getComputedStyle(s).whiteSpace) };
    });
    assert.ok(detail.text.includes(BASE_BG_ONE) && detail.text.includes(BASE_BG_TWO), '展开后应显示完整背景正文');
    assert.ok(detail.text.includes('\n'), '背景正文必须保留换行分段，不得压成一行');
    assert.ok(detail.ws.includes('pre-wrap'), `背景正文应以 pre-wrap 保留换行分段: ${JSON.stringify(detail.ws)}`);
    // 折叠后正文彻底移出可见树。
    await toggle.click();
    await page.waitForTimeout(100);
    assert.equal((await toggle.innerText()).trim(), '▸ 查看背景与依据');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await bgDetail(card).count(), 0, '收起后背景正文不再渲染');
    await closePanel(page);
  });

  await check('R74 桌面1280: 选项独立「详情 ▸」只展开/收起该项详述，绝不改变当前勾选/单选态；点选择区仍正常勾选', async () => {
    await seed(page, [{ input: r74Multi('R74 选项详情：选择发布方案') }]);
    await pill(page).click();
    const card = pendingCard(page, 'c-1');
    await card.waitFor({ state: 'visible' });
    const rowA = checkboxIn(card, '今晚灰度 5%');
    const rowB = checkboxIn(card, '明早全量发布');
    const rowC = checkboxIn(card, '延后到下周一');
    assert.equal(await rowA.getAttribute('aria-checked'), 'true');
    assert.equal(await rowB.getAttribute('aria-checked'), 'false');
    assert.equal(await rowC.getAttribute('aria-checked'), 'false');

    const toggleA = itemToggle(card, 'opt-a');
    const toggleB = itemToggle(card, 'opt-b');
    assert.equal((await toggleA.innerText()).trim(), '详情 ▸');
    assert.equal(await toggleA.getAttribute('aria-expanded'), 'false');
    await toggleA.click();
    await itemDetail(card, 'opt-a').waitFor({ state: 'visible' });
    assert.equal((await toggleA.innerText()).trim(), '收起 ▾');
    assert.equal(await toggleA.getAttribute('aria-expanded'), 'true');
    const textA = await itemDetail(card, 'opt-a').innerText();
    assert.ok(textA.includes(A_DETAIL_ONE) && textA.includes(A_DETAIL_TWO), '应展开该项完整推荐理由');
    assert.ok((await itemDetail(card, 'opt-a').evaluate(el => el.textContent)).includes('\n'), '选项详情保留换行分段');
    assert.equal(await rowA.getAttribute('aria-checked'), 'true', '点 A 的详情后 A 仍保持已勾选');
    assert.equal(await rowB.getAttribute('aria-checked'), 'false', '点 A 的详情不得误勾选 B');
    assert.equal(await rowC.getAttribute('aria-checked'), 'false');
    assert.equal(await itemDetail(card, 'opt-b').count(), 0, '只展开 A 的详述，不展开其他项');

    await toggleB.click();
    await itemDetail(card, 'opt-b').waitFor({ state: 'visible' });
    assert.ok((await itemDetail(card, 'opt-b').innerText()).includes('备选利弊第一段'));
    assert.equal(await rowA.getAttribute('aria-checked'), 'true');
    assert.equal(await rowB.getAttribute('aria-checked'), 'false', '点 B 的详情后 B 仍未勾选——详情按钮绝不触发选择');
    assert.equal(await itemDetail(card, 'opt-a').isVisible(), true, '不同选项详情可同时展开互不影响');

    // 点选择区 B 才真正改变勾选态，详情展开态不受影响。
    await rowB.click();
    assert.equal(await rowB.getAttribute('aria-checked'), 'true');
    assert.equal(await rowA.getAttribute('aria-checked'), 'true');
    assert.ok(await itemDetail(card, 'opt-a').isVisible());
    assert.ok(await itemDetail(card, 'opt-b').isVisible());
    // 收起 B 详情：只收起详述，B 保持已勾选。
    await toggleB.click();
    await page.waitForTimeout(80);
    assert.equal(await itemDetail(card, 'opt-b').count(), 0);
    assert.equal((await toggleB.innerText()).trim(), '详情 ▸');
    assert.equal(await rowB.getAttribute('aria-checked'), 'true', '收起详情不得取消勾选');
    assert.ok(await itemDetail(card, 'opt-a').isVisible(), '收起 B 不影响 A 的展开态');
    await closePanel(page);

    // 单选模式同样：点详情不改变互斥选中项，再点选择区才切换。
    await seed(page, [{ input: r74Multi('R74 单选详情：拍板方案', { mode: 'single', items: [
      { id: 'plan-a', label: '方案 A：今晚灰度', description: '风险可控', recommended: true, detail: '方案 A 详情第一段\n方案 A 详情第二段', defaultChecked: true },
      { id: 'plan-b', label: '方案 B：明早全量', description: '更稳妥', detail: '方案 B 详情' },
    ], actions: [{ id: 'confirm_plan', label: '确认方案', kind: 'primary', submitsSelections: true }] }) }]);
    await pill(page).click();
    const scard = pendingCard(page, 'c-1');
    await scard.waitFor({ state: 'visible' });
    const radioA = radioIn(scard, '方案 A：今晚灰度');
    const radioB = radioIn(scard, '方案 B：明早全量');
    assert.equal(await radioA.getAttribute('aria-checked'), 'true');
    assert.equal(await radioB.getAttribute('aria-checked'), 'false');
    await itemToggle(scard, 'plan-b').click();
    await itemDetail(scard, 'plan-b').waitFor({ state: 'visible' });
    assert.equal(await radioA.getAttribute('aria-checked'), 'true', '点 B 的详情绝不得把单选从 A 切到 B');
    assert.equal(await radioA.getAttribute('aria-selected'), 'true');
    assert.equal(await radioB.getAttribute('aria-checked'), 'false');
    assert.equal(await radioB.getAttribute('aria-selected'), 'false');
    await itemToggle(scard, 'plan-a').click();
    assert.ok(await itemDetail(scard, 'plan-a').isVisible());
    assert.equal(await radioA.getAttribute('aria-checked'), 'true');
    assert.equal(await radioB.getAttribute('aria-checked'), 'false');
    await radioB.click();
    assert.equal(await radioB.getAttribute('aria-checked'), 'true');
    assert.equal(await radioA.getAttribute('aria-checked'), 'false');
    assert.ok(await itemDetail(scard, 'plan-a').isVisible());
    assert.ok(await itemDetail(scard, 'plan-b').isVisible());
    await closePanel(page);
  });

  await check('R74 桌面1280: 同时展开长背景+多个长选项详情——中间内容区可滚动、底部提交/取消吸底在视口内、零横向溢出', async () => {
    await seed(page, [{ input: r74Long('R74 长文展开：长背景与多个长选项详情') }]);
    await pill(page).click();
    const card = pendingCard(page, 'c-1');
    await card.waitFor({ state: 'visible' });
    const defaultH = (await card.boundingBox()).height;
    assert.ok(defaultH <= 340, `默认精简态高度应克制（≤340px），实际 ${defaultH}`);
    await bgToggle(card).click();
    for (const id of ['opt-a', 'opt-b', 'opt-c']) await itemToggle(card, id).click();
    await page.waitForTimeout(220);
    assert.equal(await bgDetail(card).count(), 1);
    for (const id of ['opt-a', 'opt-b', 'opt-c']) assert.equal(await itemDetail(card, id).count(), 1);
    const cardBox = await card.boundingBox();
    assert.ok(cardBox.height <= 480 + 1.5, `桌面弹层卡片高度应有界（≤480px），实际 ${cardBox.height}`);
    const m = await innerScroll(card).evaluate(el => ({ sh: el.scrollHeight, ch: el.clientHeight, sw: el.scrollWidth, cw: el.clientWidth, top: el.scrollTop }));
    assert.ok(m.sh > m.ch + 20, `长背景+多选项详情展开后中间内容区必须可纵向滚动: ${JSON.stringify(m)}`);
    assert.ok(m.sw <= m.cw + 1, `中间滚动内容不得横向溢出: ${JSON.stringify(m)}`);
    await assertNoHorizontalOverflow(page, card);

    let g = await footerGeometry(page, card);
    assertFooterInside(g, { viewportH: 900 });
    const btnYBefore = g.buttons.map(b => b.box.y);
    // 中间内容滚到底：底部按钮位置不变、仍在视口内。
    await scrollInnerTo(page, card, 'bottom');
    const after = await innerScroll(card).evaluate(el => ({ top: el.scrollTop, sh: el.scrollHeight, ch: el.clientHeight }));
    assert.ok(after.top > 0, `中间内容应实际滚动到底，scrollTop=${after.top}`);
    g = await footerGeometry(page, card);
    assertFooterInside(g, { viewportH: 900 });
    g.buttons.forEach((b, i) => assert.ok(Math.abs(b.box.y - btnYBefore[i]) <= 0.75, `滚动中间内容时底部按钮「${b.label}」不得跳动: ${btnYBefore[i]} -> ${b.box.y}`));
    // 滚到底后最后一项详述可见（在滚动视口内），底部按钮仍可见。
    assert.ok(await buttonIn(card, '确认方案').isVisible());
    assert.ok(await buttonIn(card, '暂不决定').isVisible());
    await assertNoHorizontalOverflow(page, card);
    await closePanel(page);
  });

  await check('R74 桌面1280: 纯文字问答推荐条目升级为紧凑卡片——label+推荐+单行 description；点主体填 label，点独立详情只展开理由不覆盖输入框', async () => {
    await seed(page, [{ input: r74Text('R74 文字问答：今天优先推进什么？') }]);
    await page.evaluate(() => { window.fixture.sendCalls = []; });
    await pill(page).click();
    const card = pendingCard(page, 'c-1');
    await card.waitFor({ state: 'visible' });
    const input = card.getByRole('textbox', { name: '回答内容', exact: true });
    assert.equal(await input.inputValue(), '');
    const q1 = card.locator('[data-testid="choice-quick-q1"]');
    const q2 = card.locator('[data-testid="choice-quick-q2"]');
    assert.ok(await q1.isVisible());
    const qBox = await q1.boundingBox();
    assert.ok(qBox.width > 200, `推荐条目应为占行宽的紧凑卡片，而非几个字的窄药丸，实际宽 ${qBox.width}`);
    const radius = await q1.evaluate(el => parseFloat(getComputedStyle(el).borderTopLeftRadius));
    assert.ok(radius <= 10, `推荐条目应为紧凑卡片圆角而非旧 16px 药丸，实际 radius=${radius}`);
    assert.ok(await q1.getByText('先发日报，再修缺陷', { exact: true }).isVisible());
    assert.ok(await q1.getByText('保持日报节奏，缺陷随后集中修复', { exact: true }).isVisible());
    const q1DescH = await q1.getByText('保持日报节奏，缺陷随后集中修复', { exact: true }).evaluate(el => el.getBoundingClientRect().height);
    assert.ok(q1DescH <= 20, `推荐条目 description 应为 1 行简洁副文案，实际高度 ${q1DescH}`);
    assert.equal(await card.locator('[data-testid="choice-recommended-q1"]').count(), 1, '推荐快捷条目应显示推荐小标签');
    assert.equal((await card.locator('[data-testid="choice-recommended-q1"]').innerText()).trim(), '推荐');
    assert.equal(await card.locator('[data-testid="choice-recommended-q2"]').count(), 0);
    assert.equal(await card.locator('[data-testid="choice-recommended-q3"]').count(), 0);
    assert.equal(await card.locator('[data-testid="choice-detail-toggle-q3"]').count(), 0, '无 detail 的快捷条目不渲染详情按钮');
    assert.equal(await itemDetail(card, 'q1').count(), 0, '快捷条目详情默认折叠');

    // 点详情：仅展开完整推荐理由，输入框保持为空（不填框）。
    await itemToggle(card, 'q1').click();
    await itemDetail(card, 'q1').waitFor({ state: 'visible' });
    assert.ok((await itemDetail(card, 'q1').innerText()).includes('推荐理由：日报时效性强'));
    assert.equal(await input.inputValue(), '', '点击详情绝不得把推荐文字填进输入框');
    assert.equal((await itemToggle(card, 'q1').innerText()).trim(), '收起 ▾');
    assert.equal(await itemToggle(card, 'q1').getAttribute('aria-expanded'), 'true');

    // 点主体：把推荐文案 label 填入下方文字输入框（可微调）。
    await q1.click();
    assert.equal(await input.inputValue(), '先发日报，再修缺陷', '点击推荐条目主体直接把 label 填入文字框');
    await input.fill('先发日报，再修缺陷；下午补回归');
    // 用户已微调，点另一条的详情/收起详情都绝不覆盖输入框。
    await itemToggle(card, 'q2').click();
    await itemDetail(card, 'q2').waitFor({ state: 'visible' });
    assert.ok((await itemDetail(card, 'q2').innerText()).includes('备选理由：线上缺陷影响面更大'));
    assert.equal(await input.inputValue(), '先发日报，再修缺陷；下午补回归', '点其他条目详情不得覆盖用户输入');
    assert.ok(await itemDetail(card, 'q1').isVisible(), 'q1 详情仍展开');
    await itemToggle(card, 'q1').click();
    await page.waitForTimeout(80);
    assert.equal(await itemDetail(card, 'q1').count(), 0);
    assert.equal(await input.inputValue(), '先发日报，再修缺陷；下午补回归', '收起详情同样不得覆盖输入框');
    assert.ok(await itemDetail(card, 'q2').isVisible());
    // 点 q2 主体才替换输入框为 q2 的 label。
    await q2.click();
    assert.equal(await input.inputValue(), '先修缺陷，日报明早补');
    assert.ok(await buttonIn(card, '提交回答').isVisible());
    await closePanel(page);
  });

  await check('R74 桌面1280: 时间线历史卡（提交/过期）保持可读，背景与选项详情仍可按需展开回看', async () => {
    const now = Date.now();
    await seed(page, [
      { input: r74Multi('R74 历史卡：已提交'), opts: { cardId: 'c-1', submission: { action: 'confirm', selectedIds: ['opt-a'], messageId: 'm-hist', submittedAt: now - 1000, sendFailed: false } } },
      { input: r74Multi('R74 历史卡：已过期', { detail: '过期背景第一段\n\n过期背景第二段', items: [
        { id: 'e1', label: '过期方案一', detail: '过期选项一的第一段详情\n\n过期选项一的第二段详情' },
        { id: 'e2', label: '过期方案二' },
      ] }), opts: { cardId: 'c-2', expiresAt: now - 1000 } },
    ], { mountTimeline: true });
    const timeline = page.locator('[data-testid="timeline-host"]');
    const submitted = timeline.locator('[data-testid^="choice-card-"]').nth(0);
    const expired = timeline.locator('[data-testid^="choice-card-"]').nth(1);
    await submitted.getByText('已提交', { exact: true }).waitFor();
    assert.ok(await submitted.getByText('今晚灰度 5%', { exact: true }).isVisible());
    assert.equal(await bgDetail(submitted).count(), 0);
    await bgToggle(submitted).click();
    await bgDetail(submitted).waitFor({ state: 'visible' });
    assert.ok((await bgDetail(submitted).innerText()).includes(BASE_BG_ONE));
    assert.equal((await itemToggle(submitted, 'opt-a').innerText()).trim(), '详情 ▸');
    await itemToggle(submitted, 'opt-a').click();
    await itemDetail(submitted, 'opt-a').waitFor({ state: 'visible' });
    assert.ok((await itemDetail(submitted, 'opt-a').innerText()).includes(A_DETAIL_ONE), '已提交历史卡可按需回看所选项详情');
    assert.equal(await submitted.getByRole('checkbox').count(), 0, '历史卡只读，不可再勾选');

    await expired.getByText('已过期', { exact: true }).waitFor();
    assert.equal(await expired.getByRole('checkbox').count(), 0, '过期卡不列可选条目');
    assert.equal(await expired.getByRole('radio').count(), 0);
    await bgToggle(expired).click();
    await bgDetail(expired).waitFor({ state: 'visible' });
    assert.ok((await bgDetail(expired).innerText()).includes('过期背景第一段'));
    assert.equal(await itemToggle(expired, 'e2').count(), 0, '无 detail 的选项不渲染回看按钮');
    await itemToggle(expired, 'e1').click();
    await itemDetail(expired, 'e1').waitFor({ state: 'visible' });
    assert.ok((await itemDetail(expired, 'e1').innerText()).includes('过期选项一的第一段详情'), '过期历史卡仍可按需展开回看选项详情');
    assert.ok((await itemDetail(expired, 'e1').evaluate(el => el.textContent)).includes('\n'));
    assert.equal(await pill(page).count(), 0, '已提交/过期卡均不计入待确认胶囊');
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

  await check('R74 390窄屏: 默认精简、背景/选项详情可点开、推荐标签可见；所有可点控件热区≥40且零横向溢出', async () => {
    await seed(mpage, [{ input: r74Multi('R74 390 默认极简：选择发布方案') }]);
    await pill(mpage).click();
    const card = pendingCard(mpage, 'c-1');
    await card.waitFor({ state: 'visible' });
    const box = await card.boundingBox();
    assert.ok(box.x >= -0.5 && box.x + box.width <= 390.5, `390 卡片不得横向溢出: ${JSON.stringify(box)}`);
    assert.ok(box.height <= 400, `390 默认精简态卡片高度应克制（≤400px），实际 ${box.height}`);
    assert.equal(await bgDetail(card).count(), 0);
    assert.equal(await card.locator('[data-testid^="choice-item-detail-"]').count(), 0);
    assert.equal(await card.locator('[data-testid="choice-recommended-opt-a"]').count(), 1);
    assert.ok(await card.getByText('风险可控，最快验证', { exact: true }).isVisible());
    const clickables = async () => card.locator('[role="button"], [role="checkbox"], [role="radio"]').evaluateAll(els => els.filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }).map(el => ({ label: el.getAttribute('aria-label') || el.textContent?.slice(0, 24), h: el.getBoundingClientRect().height, w: el.getBoundingClientRect().width })));
    let list = await clickables();
    assert.ok(list.some(c => c.label === '▸ 查看背景与依据'));
    assert.ok(list.some(c => c.label === '详情 ▸'));
    assert.ok(list.some(c => c.label === '今晚灰度 5%'));
    assert.ok(list.some(c => c.label === '确认方案'));
    for (const c of list) assert.ok(c.h >= 39.5, `390 可点控件「${c.label}」高度应 ≥40，实际 ${c.h}`);

    // 点背景展开：热区仍 ≥40，正文可见，选中态不变。
    await bgToggle(card).click();
    await bgDetail(card).waitFor({ state: 'visible' });
    assert.equal(await bgToggle(card).getAttribute('aria-expanded'), 'true');
    assert.equal((await bgToggle(card).innerText()).trim(), '▾ 收起背景');
    const bgBox = await bgToggle(card).boundingBox();
    assert.ok(bgBox.height >= 39.5, `390 背景展开按钮高度应 ≥40，实际 ${bgBox.height}`);
    // 依次点 A、B 的独立详情：勾选态保持不变，详情可见，热区≥40。
    const rowA = checkboxIn(card, '今晚灰度 5%');
    const rowB = checkboxIn(card, '明早全量发布');
    assert.equal(await rowA.getAttribute('aria-checked'), 'true');
    await itemToggle(card, 'opt-a').click();
    await itemDetail(card, 'opt-a').waitFor({ state: 'visible' });
    assert.equal(await rowA.getAttribute('aria-checked'), 'true');
    assert.equal(await rowB.getAttribute('aria-checked'), 'false');
    await itemToggle(card, 'opt-b').click();
    await itemDetail(card, 'opt-b').waitFor({ state: 'visible' });
    assert.equal(await rowA.getAttribute('aria-checked'), 'true');
    assert.equal(await rowB.getAttribute('aria-checked'), 'false', '点 B 详情不得误选 B');
    const detailBox = await itemToggle(card, 'opt-b').boundingBox();
    assert.ok(detailBox.height >= 39.5, `390 选项详情按钮高度应 ≥40，实际 ${detailBox.height}`);
    list = await clickables();
    for (const c of list) assert.ok(c.h >= 39.5, `390 展开后控件「${c.label}」高度应 ≥40，实际 ${c.h}`);
    await assertNoHorizontalOverflow(mpage, card);
    const inlineOverflow = await card.locator('[data-testid="choice-item-detail-opt-a"]').evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
    assert.ok(inlineOverflow.sw <= inlineOverflow.cw + 1, `选项详情块不得横向溢出: ${JSON.stringify(inlineOverflow)}`);
    await closePanel(mpage);
  });

  await check('R74 390窄屏: 同时展开长背景+多个长选项详情——中间可纵向滚动、底部提交/取消吸底始终在视口内、零横向溢出', async () => {
    await seed(mpage, [{ input: r74Long('R74 390 长文展开：吸底验证') }]);
    await pill(mpage).click();
    const card = pendingCard(mpage, 'c-1');
    await card.waitFor({ state: 'visible' });
    const defaultH = (await card.boundingBox()).height;
    assert.ok(defaultH <= 400, `390 默认精简态高度应克制（≤400px），实际 ${defaultH}`);
    const shell = await mpage.locator('[data-testid="choices-popover-shell"]').boundingBox();
    assert.ok(shell.width <= 390.5, `390 底部抽屉不得超出视口: ${JSON.stringify(shell)}`);
    await bgToggle(card).click();
    for (const id of ['opt-a', 'opt-b', 'opt-c']) await itemToggle(card, id).click();
    await mpage.waitForTimeout(240);
    assert.equal(await bgDetail(card).count(), 1);
    for (const id of ['opt-a', 'opt-b', 'opt-c']) assert.equal(await itemDetail(card, id).count(), 1);
    const cardBox = await card.boundingBox();
    assert.ok(cardBox.height <= 560 + 1.5, `390 底抽屉内卡片高度应有界（≤560px），实际 ${cardBox.height}`);
    const m = await innerScroll(card).evaluate(el => ({ sh: el.scrollHeight, ch: el.clientHeight, sw: el.scrollWidth, cw: el.clientWidth, top: el.scrollTop }));
    assert.ok(m.sh > m.ch + 20, `390 展开长背景+多选项详情后中间内容区必须可纵向滚动: ${JSON.stringify(m)}`);
    assert.ok(m.sw <= m.cw + 1, `390 中间滚动内容不得横向溢出: ${JSON.stringify(m)}`);
    await assertNoHorizontalOverflow(mpage, card);
    // 所有可点控件高度≥40（长文展开时同样保持可点热区）。
    const list = await card.locator('[role="button"], [role="checkbox"], [role="radio"]').evaluateAll(els => els.filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }).map(el => ({ label: el.getAttribute('aria-label') || el.textContent?.slice(0, 24), h: el.getBoundingClientRect().height })));
    for (const c of list) assert.ok(c.h >= 39.5, `390 长文展开时控件「${c.label}」高度应 ≥40，实际 ${c.h}`);

    let g = await footerGeometry(mpage, card);
    assertFooterInside(g, { viewportH: 844 });
    const btnYBefore = g.buttons.map(b => b.box.y);
    await scrollInnerTo(mpage, card, 'bottom');
    const after = await innerScroll(card).evaluate(el => ({ top: el.scrollTop, sh: el.scrollHeight, ch: el.clientHeight }));
    assert.ok(after.top > 0, `390 中间内容应实际滚动到底，scrollTop=${after.top}`);
    g = await footerGeometry(mpage, card);
    assertFooterInside(g, { viewportH: 844 });
    g.buttons.forEach((b, i) => assert.ok(Math.abs(b.box.y - btnYBefore[i]) <= 0.75, `390 滚动中间内容时底部按钮「${b.label}」不得跳动: ${btnYBefore[i]} -> ${b.box.y}`));
    assert.ok(await buttonIn(card, '确认方案').isVisible());
    assert.ok(await buttonIn(card, '暂不决定').isVisible());
    const submitBox = await buttonIn(card, '确认方案').boundingBox();
    assert.ok(submitBox.height >= 39.5, `390 提交按钮触控高度应 ≥40，实际 ${submitBox.height}`);
    await assertNoHorizontalOverflow(mpage, card);
    await closePanel(mpage);
  });

  await check('R74 390窄屏: 纯文字问答推荐条目卡片——点主体填入 label、点独立详情只展开理由不覆盖输入框，控件热区≥40且零横向溢出', async () => {
    await seed(mpage, [{ input: r74Text('R74 390 文字问答：今天优先推进什么？') }]);
    await pill(mpage).click();
    const card = pendingCard(mpage, 'c-1');
    await card.waitFor({ state: 'visible' });
    const input = card.getByRole('textbox', { name: '回答内容', exact: true });
    assert.equal(await input.inputValue(), '');
    const q1 = card.locator('[data-testid="choice-quick-q1"]');
    const q2 = card.locator('[data-testid="choice-quick-q2"]');
    const qBox = await q1.boundingBox();
    assert.ok(qBox.width > 200, `390 推荐条目应为占行宽的紧凑卡片，实际宽 ${qBox.width}`);
    assert.ok(qBox.height >= 39.5, `390 推荐条目主体热区应 ≥40，实际 ${qBox.height}`);
    const radius = await q1.evaluate(el => parseFloat(getComputedStyle(el).borderTopLeftRadius));
    assert.ok(radius <= 10, `390 推荐条目应为紧凑卡片圆角，实际 radius=${radius}`);
    assert.ok(await card.locator('[data-testid="choice-recommended-q1"]').isVisible());
    assert.ok(await card.getByText('保持日报节奏，缺陷随后集中修复', { exact: true }).isVisible());
    const toggleQ1 = itemToggle(card, 'q1');
    const toggleBox = await toggleQ1.boundingBox();
    assert.ok(toggleBox.height >= 39.5, `390 快捷项详情按钮高度应 ≥40，实际 ${toggleBox.height}`);
    assert.equal(await itemToggle(card, 'q3').count(), 0);

    await toggleQ1.tap();
    await itemDetail(card, 'q1').waitFor({ state: 'visible' });
    assert.equal(await input.inputValue(), '', '390 点快捷项详情绝不得填入输入框');
    assert.equal((await toggleQ1.innerText()).trim(), '收起 ▾');
    assert.equal(await toggleQ1.getAttribute('aria-expanded'), 'true');
    await q1.tap();
    assert.equal(await input.inputValue(), '先发日报，再修缺陷', '390 点推荐条目主体把 label 填入文字框');
    await input.fill('先发日报，再修缺陷；下午补回归');
    await itemToggle(card, 'q2').tap();
    await itemDetail(card, 'q2').waitFor({ state: 'visible' });
    assert.equal(await input.inputValue(), '先发日报，再修缺陷；下午补回归', '390 点其他条目详情不得覆盖用户输入');
    assert.ok(await itemDetail(card, 'q1').isVisible());
    const list = await card.locator('[role="button"], [role="checkbox"], [role="radio"]').evaluateAll(els => els.filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }).map(el => ({ label: el.getAttribute('aria-label') || el.textContent?.slice(0, 24), h: el.getBoundingClientRect().height })));
    for (const c of list) assert.ok(c.h >= 39.5, `390 文字问答控件「${c.label}」高度应 ≥40，实际 ${c.h}`);
    const submit = buttonIn(card, '提交回答');
    assert.ok(await submit.isVisible());
    const submitBox = await submit.boundingBox();
    assert.ok(submitBox.y >= 0 && submitBox.y + submitBox.height <= 844.5, `390 文字问答提交按钮应在视口内: ${JSON.stringify(submitBox)}`);
    await assertNoHorizontalOverflow(mpage, card);
    const inner = await innerScroll(card).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
    assert.ok(inner.sw <= inner.cw + 1, `390 文字问答滚动区不得横向溢出: ${JSON.stringify(inner)}`);
    await closePanel(mpage);
  });
  await mctx.close();

  // ======================= 桌面 1280 / 390 窄屏 × 浅/深色：真实交互截图 + 可读性自动断言 =======================
  for (const [vp, viewport, compact] of [
    ['desktop', { width: 1280, height: 900 }, false],
    ['mobile', { width: 390, height: 844 }, true],
  ]) {
    for (const mode of ['light', 'dark']) {
      const cctx = await browser.newContext(compact ? { viewport, isMobile: true, hasTouch: true } : { viewport });
      const vpage = await cctx.newPage();
      vpage.on('pageerror', e => errors.push(e.stack ?? e.message));
      vpage.setDefaultTimeout(8000);
      await vpage.goto(url);
      await vpage.evaluate(({ compact }) => window.fixture.setLayout({ compact, platform: compact ? 'ios' : 'web' }), { compact });
      await vpage.evaluate(m => window.fixture.setTheme(m), mode);
      const shot = name => vpage.screenshot({ path: join(evidenceDir, `r74-${vp}-${mode}-${name}.png`), fullPage: false });
      const readability = async tag => {
        const mutedRgb = hexToRgb((mode === 'dark' ? darkTheme : lightTheme).colors.foregroundMuted);
        const result = await vpage.evaluate(scanReadability, { mutedRgb, roots: ['[data-testid="composer-bar"]', '[data-testid="choices-popover-shell"]'] });
        assert.ok(result.scanned > 0, `${vp}/${mode}/${tag}: 应扫描到可见文字`);
        assert.deepEqual(result.violations, [], `${vp}/${mode}/${tag} 可读性违规: ${JSON.stringify(result.violations)}`);
      };

      // 01 默认极简态
      await seed(vpage, [{ input: r74Multi('选择发布方案：默认极简态') }]);
      await pill(vpage).click();
      let card = pendingCard(vpage, 'c-1');
      await card.waitFor({ state: 'visible' });
      await readability('default-minimal');
      await shot('01-default-minimal');

      // 02 展开问题背景态
      await bgToggle(card).click();
      await bgDetail(card).waitFor({ state: 'visible' });
      await readability('background-expanded');
      await shot('02-background-expanded');

      // 03 展开选项详情态（证明选中态未被误改：A 仍勾选、B 仍不勾选）
      const rowA = checkboxIn(card, '今晚灰度 5%');
      const rowB = checkboxIn(card, '明早全量发布');
      assert.equal(await rowA.getAttribute('aria-checked'), 'true');
      await itemToggle(card, 'opt-a').click();
      await itemDetail(card, 'opt-a').waitFor({ state: 'visible' });
      await itemToggle(card, 'opt-b').click();
      await itemDetail(card, 'opt-b').waitFor({ state: 'visible' });
      assert.equal(await rowA.getAttribute('aria-checked'), 'true', '展开选项详情后 A 保持选中');
      assert.equal(await rowB.getAttribute('aria-checked'), 'false', '展开 B 详情并未误选 B');
      await readability('option-detail-expanded');
      await shot('03-option-detail-expanded');
      await closePanel(vpage);

      // 04 纯文字问答推荐条目 + 详情态（输入框保持为空，证明点详情未填框）
      await seed(vpage, [{ input: r74Text('今天优先推进什么？') }]);
      await pill(vpage).click();
      card = pendingCard(vpage, 'c-1');
      await card.waitFor({ state: 'visible' });
      await itemToggle(card, 'q1').click();
      await itemDetail(card, 'q1').waitFor({ state: 'visible' });
      assert.equal(await card.getByRole('textbox', { name: '回答内容', exact: true }).inputValue(), '');
      await readability('text-quick-detail');
      await shot('04-text-quick-detail');
      await closePanel(vpage);

      // 05 长背景 + 多个长选项详情同时展开，中间滚动到底，底部按钮仍吸底可见
      await seed(vpage, [{ input: r74Long('长背景与长选项详情：底部按钮吸底验证') }]);
      await pill(vpage).click();
      card = pendingCard(vpage, 'c-1');
      await card.waitFor({ state: 'visible' });
      await bgToggle(card).click();
      for (const id of ['opt-a', 'opt-b', 'opt-c']) await itemToggle(card, id).click();
      await vpage.waitForTimeout(240);
      await scrollInnerTo(vpage, card, 'bottom');
      const g = await footerGeometry(vpage, card);
      assertFooterInside(g, { viewportH: viewport.height });
      await readability('long-expanded-sticky-footer');
      await shot('05-long-expanded-sticky-footer');
      await closePanel(vpage);
      await cctx.close();
    }
  }

  if (errors.length) { console.error('PAGE ERRORS:\n' + errors.join('\n')); process.exitCode = 1; }
  console.log(`[choices-r74-browser] PASS ${count} checks (desktop 1280 + mobile 390, light + dark), evidence: ${evidenceDir}`);
} catch (error) {
  console.error(`[choices-r74-browser] FAIL after ${count} checks:`, error);
  process.exitCode = 1;
} finally {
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
  if (teardownNotes.length > 0) console.warn(`choices-r74-browser teardown diagnostics (main result unaffected): ${teardownNotes.join(' | ').slice(0, 300)}`);
}
