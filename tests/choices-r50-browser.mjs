import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { sanitizeError } from '../shared/sanitize.ts';
import { scanReadability, hexToRgb, lightTheme, darkTheme, hostPillTokens } from './host-theme.mjs';

// R50（派单 184）真实无头浏览器 E2E：顶栏橙色「问答 · N待答」胶囊（R122 起由「待确认 · N」升级改名）、单一卡片三模式、多卡顺滑切换、
// 草稿关闭重开保留、提交自动关闭/切下一张、溢出滚动；桌面 1280 与 390 窄屏、浅/深色真实截图。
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
const evidenceDir = process.env.R50_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-choices-r50-evidence');
await mkdir(evidenceDir, { recursive: true });

const browser = await launchHeadlessChromium();
let count = 0;
const errors = [];
async function check(name, fn) { await fn(); console.log(`PASS ${++count}: ${name}`); }

// 派单 221（R80）：待确认胶囊直接复用宿主 ComposerPill，不再有插件自建 testID；按宿主无障碍名（label）定位。
const pill = page => page.getByRole('button', { name: /^问答 · \d+待答$/ });
const panel = page => page.locator('[data-testid="choices-pending-panel"]');
const pendingCard = (page, id) => panel(page).locator(`[data-testid="choice-pending-card-${id}"]`);
const collapsed = (page, id) => panel(page).locator(`[data-testid="choice-pending-collapsed-${id}"]`);
const buttonIn = (scope, label) => scope.getByRole('button', { name: label, exact: true });
const radioIn = (scope, label) => scope.getByRole('radio', { name: label, exact: true });
const checkboxIn = (scope, label) => scope.getByRole('checkbox', { name: label, exact: true });

function multiInput(title, over = {}) {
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
    ...over,
  };
}
function singleInput(title, over = {}) {
  return {
    title,
    hint: '请从下面方案中拍板一个，点击另一项会自动取消前一项',
    mode: 'single',
    items: [
      { id: 'plan-a', label: '方案 A：今晚灰度发布' },
      { id: 'plan-b', label: '方案 B：明早全量发布' },
      { id: 'plan-c', label: '方案 C：延后到下周一' },
    ],
    actions: [
      { id: 'confirm_plan', label: '确认方案', kind: 'primary', submitsSelections: true },
      { id: 'hold', label: '暂不决定', kind: 'secondary', submitsSelections: false },
    ],
    ...over,
  };
}
function textInput(title, over = {}) {
  return {
    title,
    hint: '可以直接点快捷推荐填入文字框，也可以自己输入；纯文字问答同样保留在时间线',
    mode: 'text',
    items: [
      { id: 'q1', label: '先发日报，再修缺陷' },
      { id: 'q2', label: '先修缺陷，日报明早补' },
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

try {
  // ---------- 桌面 1280（浅色主体断言） ----------
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.stack ?? e.message));
  page.setDefaultTimeout(8000);
  await page.goto(url);
  await page.evaluate(() => window.fixture.setLayout({ compact: false, platform: 'web' }));
  await page.evaluate(() => window.fixture.setTheme('light'));

  await check('R50 桌面1280: 无待确认卡时顶栏胶囊彻底隐藏（返回 null，不占位）', async () => {
    await seed(page, []);
    assert.equal(await pill(page).count(), 0, 'pendingCount===0 必须不渲染任何胶囊');
    assert.equal(await page.locator('[data-testid="composer-pills"]').innerText(), '');
  });

  await check('R50 桌面1280: 有待确认卡直接复用宿主 ComposerPill 渲染图标 statusWarning 的「待确认 · N」胶囊，单卡点击直接展开内容', async () => {
    await seed(page, [{ input: multiInput('单卡直展：选择要写入日报的内容') }]);
    const p = pill(page);
    await p.waitFor({ state: 'visible' });
    assert.equal((await p.innerText()).trim(), '问答 · 1待答');
    const style = await p.evaluate(el => {
      const glyph = el.querySelector('[data-icon="MessageSquareText"]');
      const label = el.querySelector('[data-composer-pill-label="true"]');
      return {
        icon: glyph ? getComputedStyle(glyph).color : null,
        text: label ? getComputedStyle(label).color : null,
        border: getComputedStyle(el).borderTopColor,
        background: getComputedStyle(el).backgroundColor,
        height: el.getBoundingClientRect().height,
      };
    });
    const warning = hexToRgb(lightTheme.colors.statusWarning).slice(0, 3);
    const rgb = `rgb(${warning[0]}, ${warning[1]}, ${warning[2]})`;
    const muted = hexToRgb(lightTheme.colors.foregroundMuted).slice(0, 3);
    assert.equal(style.icon, rgb, `橙色只保留在图标：MessageSquareText 必须取 statusWarning: ${JSON.stringify(style)}`);
    assert.equal(style.text, `rgb(${muted[0]}, ${muted[1]}, ${muted[2]})`, `胶囊文字跟随宿主 foregroundMuted，不再自绘橙色: ${JSON.stringify(style)}`);
    assert.equal(style.border, hostPillTokens.light.colors.borderAccent, `胶囊边框跟随宿主 borderAccent: ${JSON.stringify(style)}`);
    assert.equal(style.background, 'rgb(250, 250, 250)', `胶囊背景跟随宿主 surface1: ${JSON.stringify(style)}`);
    assert.equal(style.height, hostPillTokens.light.minHeight, `胶囊高度遵循宿主 minHeight 32: ${JSON.stringify(style)}`);
    assert.equal(await p.getAttribute('aria-label'), '问答 · 1待答');
    await p.click();
    const body = pendingCard(page, 'c-1');
    await body.waitFor({ state: 'visible' });
    assert.ok(await body.getByText('单卡直展：选择要写入日报的内容', { exact: true }).isVisible());
    assert.equal(await panel(page).locator('[data-testid^="choice-pending-collapsed-"]').count(), 0, '只有 1 张卡时直接展开，不出现折叠标题条');
    assert.equal(await panel(page).getByText('问答', { exact: true }).count(), 1, '弹层标题为「问答」');
    assert.equal((await panel(page).locator('[data-testid="qa-panel-status"]').innerText()).trim(), '1待答', '顶栏精简状态同步显示待答计数');
    assert.ok(await buttonIn(body, '发送所选').isVisible(), '单卡直展后动作按钮直接可见');
    await closePanel(page);
  });

  await check('R50 桌面1280: 多卡默认展开第1张、其余折叠标题条，可点击切换；提交后移出减计数并自动展开下一张，全部答完自动关闭', async () => {
    await seed(page, [
      { input: multiInput('第一张：选择要汇报的内容') },
      { input: singleInput('第二张：请拍板发布方案') },
      { input: textInput('第三张：补充上线说明') },
    ]);
    await page.evaluate(() => { window.fixture.submitCalls = []; window.fixture.sendCalls = []; });
    const p = pill(page);
    await p.waitFor({ state: 'visible' });
    assert.equal((await p.innerText()).trim(), '问答 · 3待答');
    await p.click();
    await panel(page).waitFor({ state: 'visible' });
    assert.equal(await panel(page).getByText('问答', { exact: true }).count(), 1);
    assert.equal((await panel(page).locator('[data-testid="qa-panel-status"]').innerText()).trim(), '3待答');
    await pendingCard(page, 'c-1').waitFor({ state: 'visible' });
    assert.equal(await collapsed(page, 'c-2').isVisible(), true, '第 2 张默认为紧凑标题条');
    assert.equal(await collapsed(page, 'c-3').isVisible(), true, '第 3 张默认为紧凑标题条');
    assert.equal(await pendingCard(page, 'c-2').count(), 0);

    // 点击第 2 张折叠条 → 切到单选卡；第 1 张收回为标题条。
    await collapsed(page, 'c-2').click();
    await pendingCard(page, 'c-2').waitFor({ state: 'visible' });
    assert.equal(await collapsed(page, 'c-1').isVisible(), true, '切换后原展开卡收为紧凑标题条');
    assert.equal(await panel(page).getByRole('radio').count(), 3);
    // 点击第 3 张 → 纯文字问答卡。
    await collapsed(page, 'c-3').click();
    await pendingCard(page, 'c-3').waitFor({ state: 'visible' });
    assert.ok(await panel(page).getByRole('textbox', { name: '回答内容', exact: true }).isVisible());
    // 切回第 1 张并作答。
    await collapsed(page, 'c-1').click();
    await pendingCard(page, 'c-1').waitFor({ state: 'visible' });
    const first = pendingCard(page, 'c-1');
    await checkboxIn(first, '条目 A：整理发布说明').click();
    await buttonIn(first, '发送所选').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="qa-panel-status"]')?.textContent?.trim() === '2待答');
    assert.equal((await pill(page).innerText()).trim(), '问答 · 2待答', '提交后胶囊立即减 1');
    assert.equal(await pendingCard(page, 'c-1').count(), 0, '已提交卡立即移出待确认弹层');
    await pendingCard(page, 'c-2').waitFor({ state: 'visible' });
    assert.equal(await collapsed(page, 'c-2').count(), 0, '下一张（第 2 张）自动展开');
    assert.equal(await collapsed(page, 'c-3').isVisible(), true);

    // 答第 2 张（互斥单选）。
    const second = pendingCard(page, 'c-2');
    await radioIn(second, '方案 B：明早全量发布').click();
    await buttonIn(second, '确认方案').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="qa-panel-status"]')?.textContent?.trim() === '1待答');
    assert.equal((await pill(page).innerText()).trim(), '问答 · 1待答');
    await pendingCard(page, 'c-3').waitFor({ state: 'visible' });
    // 答最后一张（文字问答）→ 自动关闭弹层，胶囊隐藏。
    const third = pendingCard(page, 'c-3');
    await buttonIn(third, '先发日报，再修缺陷').click();
    await buttonIn(third, '提交回答').click();
    await panel(page).waitFor({ state: 'detached' });
    await pill(page).waitFor({ state: 'detached' });
    assert.equal(await pill(page).count(), 0, '全部答完胶囊彻底隐藏');
    const sends = await page.evaluate(() => window.fixture.sendCalls);
    assert.equal(sends.length, 3);
    assert.ok(sends.every(s => s.activeTurnBehavior === 'queue'), '每次提交回传均使用 queue');
    assert.deepEqual(JSON.parse(sends[1].text.split('\n')[1]).selectedIds, ['plan-b']);
    assert.equal(JSON.parse(sends[2].text.split('\n')[1]).note, '先发日报，再修缺陷');
  });

  await check('R50 桌面1280: 单选模式视觉为互斥圆点，点 A 自动取消、最多 1 项选中；补充说明随卡回传', async () => {
    await seed(page, [{ input: singleInput('单选拍板：选择发布策略', { allowNote: true, notePlaceholder: '补充你的拍板理由' }) }]);
    await page.evaluate(() => { window.fixture.sendCalls = []; });
    await pill(page).click();
    const card = pendingCard(page, 'c-1');
    await card.waitFor({ state: 'visible' });
    const rowA = radioIn(card, '方案 A：今晚灰度发布');
    const rowB = radioIn(card, '方案 B：明早全量发布');
    assert.equal(await card.getByRole('checkbox').count(), 0, '单选卡不渲染多选复选框');
    assert.equal(await rowA.getAttribute('aria-checked'), 'false');
    await rowA.click();
    assert.equal(await rowA.getAttribute('aria-checked'), 'true');
    assert.equal(await card.locator('[role="radio"][aria-checked="true"]').count(), 1);
    // 圆点视觉：圆形容器（borderRadius>=8）+ 内点。
    const dot = await card.locator('[data-testid="choice-box-plan-a"]').evaluate(el => ({
      radius: parseFloat(getComputedStyle(el).borderTopLeftRadius), border: parseFloat(getComputedStyle(el).borderTopWidth),
    }));
    assert.ok(dot.radius >= 8, `单选圆点应为圆形，radius=${dot.radius}`);
    await rowB.click();
    assert.equal(await rowA.getAttribute('aria-checked'), 'false', '点选 B 自动取消 A');
    assert.equal(await rowB.getAttribute('aria-checked'), 'true');
    assert.equal(await card.locator('[role="radio"][aria-checked="true"]').count(), 1, '最多保留 1 个选中项');
    const note = card.getByRole('textbox', { name: '补充说明', exact: true });
    assert.equal(await note.getAttribute('placeholder'), '补充你的拍板理由');
    await note.fill('灰度发布风险更低');
    await buttonIn(card, '确认方案').click();
    await panel(page).waitFor({ state: 'detached' });
    const sends = await page.evaluate(() => window.fixture.sendCalls);
    assert.equal(sends.length, 1);
    const json = JSON.parse(sends[0].text.split('\n')[1]);
    assert.deepEqual(json.selectedIds, ['plan-b']);
    assert.equal(json.note, '灰度发布风险更低');
  });

  await check('R50 桌面1280: 纯文字问答快捷推荐点击即填入文字框、可再编辑；空回答禁提并提示，提交携带 note', async () => {
    await seed(page, [{ input: textInput('文字问答：今天优先推进什么？') }]);
    await page.evaluate(() => { window.fixture.sendCalls = []; });
    await pill(page).click();
    const card = pendingCard(page, 'c-1');
    await card.waitFor({ state: 'visible' });
    const input = card.getByRole('textbox', { name: '回答内容', exact: true });
    assert.ok(await input.isVisible(), 'text 模式默认强制展示输入框');
    const submit = buttonIn(card, '提交回答');
    assert.equal(await submit.getAttribute('aria-disabled'), 'true', '未填文字未选快捷项时提交类动作禁用');
    const hint = (await submit.getAttribute('aria-description')) || (await submit.getAttribute('data-accessibility-hint')) || '';
    assert.match(hint, /回答|推荐|输入/, '禁用原因写入无障碍提示');
    const quick = buttonIn(card, '先发日报，再修缺陷');
    assert.ok(await quick.isVisible());
    await quick.click();
    assert.equal(await input.inputValue(), '先发日报，再修缺陷', '点快捷推荐直接把文案填入文字框');
    assert.equal(await submit.getAttribute('aria-disabled'), null, '有文字后提交可用');
    await input.fill('');
    assert.equal(await submit.getAttribute('aria-disabled'), 'true', '清空后再次禁用');
    await input.fill('先发日报，再修缺陷；下午补回归');
    await submit.click();
    await panel(page).waitFor({ state: 'detached' });
    const sends = await page.evaluate(() => window.fixture.sendCalls);
    assert.equal(sends.length, 1);
    const json = JSON.parse(sends[0].text.split('\n')[1]);
    assert.equal(json.action, 'submit');
    assert.deepEqual(json.selectedIds, []);
    assert.equal(json.note, '先发日报，再修缺陷；下午补回归');
    assert.equal(sends[0].activeTurnBehavior, 'queue');
  });

  await check('R50 桌面1280: 多选补充说明可选——关闭抽屉重开不丢草稿（运行时内存 Map，不写 localStorage），提交成功后清理', async () => {
    await seed(page, [{ input: multiInput('草稿保留：选择要发送的日报条目', { allowNote: true, notePlaceholder: '补充说明（可选）' }) }]);
    await page.evaluate(() => { window.fixture.sendCalls = []; });
    await pill(page).click();
    let card = pendingCard(page, 'c-1');
    await card.waitFor({ state: 'visible' });
    await checkboxIn(card, '条目 B：补充回归报告').click();
    const note = card.getByRole('textbox', { name: '补充说明', exact: true });
    await note.fill('这段说明要在关闭重开后仍然保留');
    assert.equal(await page.evaluate(() => window.fixture.draftKeys().length), 1, '草稿保存在运行时内存 Map');
    assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter(k => !k.startsWith('choices.test.'))), [], '插件草稿绝不写入 window.localStorage');
    // 关闭弹层 → 胶囊仍在 → 重开草稿不丢。
    await closePanel(page);
    assert.equal((await pill(page).innerText()).trim(), '问答 · 1待答');
    await pill(page).click();
    card = pendingCard(page, 'c-1');
    await card.waitFor({ state: 'visible' });
    assert.equal(await checkboxIn(card, '条目 B：补充回归报告').getAttribute('aria-checked'), 'true', '关闭重开保留勾选草稿');
    assert.equal(await card.getByRole('textbox', { name: '补充说明', exact: true }).inputValue(), '这段说明要在关闭重开后仍然保留', '关闭重开保留输入框草稿');
    await buttonIn(card, '发送所选').click();
    await panel(page).waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => window.fixture.draftKeys().length), 0, '提交成功后清理该卡草稿');
    const sends = await page.evaluate(() => window.fixture.sendCalls);
    const json = JSON.parse(sends[0].text.split('\n')[1]);
    assert.deepEqual(json.selectedIds, ['opt-b']);
    assert.equal(json.note, '这段说明要在关闭重开后仍然保留');
  });

  await check('R50 桌面1280: 卡片过期自动退场——胶囊按时消失、草稿清理，时间线显示已过期', async () => {
    await seed(page, [{ input: multiInput('即将过期的卡片', { allowNote: true }), opts: { expiresAt: Date.now() + 900 } }], { mountTimeline: true });
    const p = pill(page);
    await p.waitFor({ state: 'visible' });
    await p.click();
    const card = pendingCard(page, 'c-1');
    await card.waitFor({ state: 'visible' });
    await checkboxIn(card, '条目 A：整理发布说明').click();
    await card.getByRole('textbox', { name: '补充说明', exact: true }).fill('过期前未提交草稿');
    assert.equal(await page.evaluate(() => window.fixture.draftKeys().length), 1);
    await p.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(await pill(page).count(), 0, 'TTL 到期后胶囊立即退场');
    await page.waitForFunction(() => window.fixture.draftKeys().length === 0);
    // R183：主聊天区时间线收轻为单行浅灰回执条（surface1 轻框约 36~44px），不再展开旧整卡/选项清单。
    const timelineCard = page.locator('[data-testid^="choice-card-"]').first();
    await timelineCard.getByText('已过期', { exact: true }).waitFor({ state: 'visible' });
    const expiredHeight = await timelineCard.evaluate(el => el.getBoundingClientRect().height);
    assert.ok(expiredHeight >= 35.5 && expiredHeight <= 44.5, `已过期回执应约 36px 单行条: ${expiredHeight}`);
    assert.equal(await timelineCard.getByRole('checkbox').count(), 0);
    // R204：终态回执仅保留唯一可展开只读回看的按钮，不再有旧式作答/重试按钮。
    assert.equal(await timelineCard.getByRole('button', { name: '展开已答卡片详情', exact: true }).count(), 1);
    assert.equal(await timelineCard.locator('[data-testid^="choice-timeline-receipt-detail-"]').count(), 0);
    assert.equal(await timelineCard.locator('textarea, input').count(), 0);
  });

  await check('R50 桌面1280: 时间线原卡保留并实时同步提交/撤回状态', async () => {
    await seed(page, [
      { input: multiInput('时间线同步：选择要归档的条目') },
      { input: singleInput('已撤回的卡片', { title: '已撤回的卡片' }), opts: { resolved: { at: Date.now() - 1000, reason: 'answered_in_chat', note: '已在聊天回复' } } },
    ], { mountTimeline: true });
    const timeline = page.locator('[data-testid="timeline-host"]');
    assert.equal(await timeline.locator('[data-testid^="choice-card-"]').count(), 2);
    // 已撤回卡只读历史，不参与待确认计数（胶囊显示 1）。
    assert.equal((await pill(page).innerText()).trim(), '问答 · 1待答');
    const withdrawnCard = timeline.locator('[data-testid^="choice-card-"]').nth(1);
    assert.ok(await withdrawnCard.getByText('已在聊天中回答', { exact: true }).isVisible(), '时间线显示撤回原因');
    assert.equal(await withdrawnCard.getByRole('radio').count(), 0, '已撤回卡不再可作答');
    await pill(page).click();
    const popCard = pendingCard(page, 'c-1');
    await popCard.waitFor({ state: 'visible' });
    await checkboxIn(popCard, '条目 A：整理发布说明').click();
    await buttonIn(popCard, '发送所选').click();
    await panel(page).waitFor({ state: 'detached' });
    const submittedCard = timeline.locator('[data-testid^="choice-card-"]').first();
    await submittedCard.getByText('✓ 已提交：条目 A：整理发布说明', { exact: true }).waitFor({ state: 'visible' });
    assert.equal(await submittedCard.getByRole('checkbox').count(), 0);
    assert.equal(await submittedCard.getByRole('button', { name: '展开已答卡片详情', exact: true }).count(), 1);
    assert.equal(await submittedCard.locator('[data-testid^="choice-timeline-receipt-detail-"]').count(), 0);
    const submittedHeight = await submittedCard.evaluate(el => el.getBoundingClientRect().height);
    assert.ok(submittedHeight >= 35.5 && submittedHeight <= 44.5, `已提交回执应约 36px 单行条: ${submittedHeight}`);
    assert.ok(!(await submittedCard.innerText()).includes('发送所选 · 1 项'), 'R183 回执只保留 ✓ 已提交：选项名，不再展开旧式动作/数量摘要');
  });

  await check('R110 桌面1280: pending 回传在途时间线显示发送中…而非已提交/发送失败，不提供重试且不计入待确认', async () => {
    await seed(page, [{
      input: multiInput('R110 发件中：保留选择等待回传'),
      opts: {
        submission: {
          action: 'send_selected', selectedIds: ['opt-a'], note: '保留说明',
          messageId: 'session-workbench:choices:a1:c-1', submittedAt: Date.now() - 500,
          delivery: 'pending', sendFailed: false,
        },
      },
    }], { mountTimeline: true });
    assert.equal(await pill(page).count(), 0, 'pending 已记录选择不再计入待确认胶囊');
    const card = page.locator('[data-testid="timeline-host"] [data-testid^="choice-card-"]').first();
    await card.waitFor({ state: 'visible' });
    await card.getByText('发送中…', { exact: true }).first().waitFor({ state: 'visible' });
    assert.equal(await card.getByText('已提交', { exact: true }).count(), 0, 'pending 绝不可标成已提交完成态');
    assert.equal(await card.getByText('发送失败', { exact: true }).count(), 0, 'pending 不是失败态');
    assert.equal(await card.getByRole('button', { name: '重试', exact: true }).count(), 0, '发送中不提供失败重试入口');
    assert.equal(await card.getByRole('button', { name: '发送所选', exact: true }).count(), 0, '发送中不提供可再次提交的按钮');
    assert.equal(await card.getByRole('checkbox').count(), 0, '发送中历史卡只读');
    assert.equal(await card.locator('textarea, input').count(), 0, 'R183 主聊天区不再渲染补充说明输入框');
    const sendingMetrics = await card.evaluate(el => ({ height: el.getBoundingClientRect().height, bg: getComputedStyle(el).backgroundColor, radius: getComputedStyle(el).borderTopLeftRadius, text: el.innerText, pills: el.querySelectorAll('[data-testid^="choice-timeline-action-"]').length }));
    assert.ok(sendingMetrics.height <= 84, `发送中在途保持紧凑摘要高度: ${sendingMetrics.height}`);
    assert.equal(sendingMetrics.bg, 'rgb(250, 250, 250)');
    assert.equal(sendingMetrics.radius, '14px');
    assert.equal(sendingMetrics.pills, 1, '在途摘要保留唯一「去问答处理 →」药丸供查看进度');
    assert.equal(await card.getByRole('button', { name: '去问答处理 →', exact: true }).count(), 1);
    assert.ok(sendingMetrics.text.includes('R110 发件中：保留选择等待回传'));
    assert.ok(!sendingMetrics.text.includes('发送所选 · 1 项') && !sendingMetrics.text.includes('补充说明：保留说明'), 'R183 在途摘要不再展开旧式选择/说明长摘要');
  });

  await check('R50 桌面1280: 归档会话清理草稿并隐藏胶囊', async () => {
    await seed(page, [{ input: multiInput('归档清理：选择待办', { allowNote: true }) }]);
    await pill(page).click();
    const card = pendingCard(page, 'c-1');
    await card.waitFor({ state: 'visible' });
    await checkboxIn(card, '条目 A：整理发布说明').click();
    await card.getByRole('textbox', { name: '补充说明', exact: true }).fill('归档前草稿');
    assert.equal(await page.evaluate(() => window.fixture.draftKeys().length), 1);
    await page.evaluate(() => window.fixture.setArchived('a1', true));
    await page.waitForFunction(() => window.fixture.draftKeys().length === 0);
    await pill(page).waitFor({ state: 'detached' });
    assert.equal(await pill(page).count(), 0, '归档会话不显示待确认胶囊');
    await page.evaluate(() => window.fixture.setArchived('a1', false));
  });

  await check('R50 桌面1280: 弹层溢出时内部可滚动到底，不水平溢出', async () => {
    const items = Array.from({ length: 18 }, (_, i) => ({ id: `long-${i + 1}`, label: `长列表条目 ${i + 1}` }));
    await seed(page, [
      { input: multiInput('长列表卡片：选择要导出的条目', { items }), opts: { cardId: 'c-1' } },
      { input: singleInput('折叠卡一'), opts: { cardId: 'c-2' } },
      { input: singleInput('折叠卡二'), opts: { cardId: 'c-3' } },
    ]);
    await pill(page).click();
    await pendingCard(page, 'c-1').waitFor({ state: 'visible' });
    const scroll = panel(page).locator('[data-testid="choices-pending-scroll"]');
    await scroll.waitFor({ state: 'visible' });
    const metrics = await scroll.evaluate(el => ({ sh: el.scrollHeight, ch: el.clientHeight, sw: el.scrollWidth, cw: el.clientWidth }));
    assert.ok(metrics.sh > metrics.ch, `多卡弹层溢出时应可滚动: ${JSON.stringify(metrics)}`);
    assert.ok(metrics.sw <= metrics.cw + 1, `弹层不应水平溢出: ${JSON.stringify(metrics)}`);
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); });
    await page.waitForTimeout(100);
    assert.ok(await collapsed(page, 'c-3').isVisible(), '滚动到底应可见最后的折叠标题条');
    const overflow = await panel(page).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
    assert.ok(overflow.sw <= overflow.cw + 1, `面板自身不应横向溢出: ${JSON.stringify(overflow)}`);
    await closePanel(page);
  });

  await check('R196 缺陷2 桌面1280: 单选模式无障碍——选中项 aria-selected="true" 且 aria-checked="true"，其余 false，点选互斥同步', async () => {
    await seed(page, [{ input: singleInput('R196 单选无障碍：请拍板发布方案') }]);
    await pill(page).click();
    const card = pendingCard(page, 'c-1');
    await card.waitFor({ state: 'visible' });
    const rowA = radioIn(card, '方案 A：今晚灰度发布');
    const rowB = radioIn(card, '方案 B：明早全量发布');
    assert.equal(await rowA.getAttribute('aria-selected'), 'false', '未选中单选项 aria-selected 应为 false');
    assert.equal(await rowA.getAttribute('aria-checked'), 'false');
    await rowA.click();
    assert.equal(await rowA.getAttribute('aria-selected'), 'true', '选中单选项 aria-selected 必须为 true');
    assert.equal(await rowA.getAttribute('aria-checked'), 'true');
    assert.equal(await rowB.getAttribute('aria-selected'), 'false');
    assert.equal(await rowB.getAttribute('aria-checked'), 'false');
    await rowB.click();
    assert.equal(await rowA.getAttribute('aria-selected'), 'false', '互斥切换后原选项 aria-selected 回到 false');
    assert.equal(await rowA.getAttribute('aria-checked'), 'false');
    assert.equal(await rowB.getAttribute('aria-selected'), 'true');
    assert.equal(await rowB.getAttribute('aria-checked'), 'true');
    assert.equal(await card.locator('[role="radio"][aria-selected="true"]').count(), 1, '同时仅一个单选项 aria-selected=true');
    await closePanel(page);
  });
  await check('派单207-A S-02 桌面真实浏览器: submitsSelections 省略时前后端统一——省略的主动作默认提交并携带勾选；省略的次要动作（暂不决定）多选/文本空回答均可提交', async () => {
    const cases = [
      {
        name: 'multi 省略字段的主动作',
        input: {
          title: 'S-02 多选缺省主动作', hint: '确认默认提交并携带所选条目',
          items: [{ id: 'opt-a', label: '条目 A' }, { id: 'opt-b', label: '条目 B' }],
          actions: [{ id: 'ok_default', label: '确认默认提交', kind: 'primary' }, { id: 'later', label: '暂不决定', kind: 'secondary' }],
        },
        run: async card => { await checkboxIn(card, '条目 A').click(); await buttonIn(card, '确认默认提交').click(); },
        expect: { action: 'ok_default', selectedIds: ['opt-a'] },
      },
      {
        name: 'multi 省略字段的次要动作',
        input: {
          title: 'S-02 多选缺省次要动作', hint: '暂不决定无需勾选',
          items: [{ id: 'opt-a', label: '条目 A' }],
          actions: [{ id: 'ok_default', label: '确认默认提交', kind: 'primary' }, { id: 'later', label: '暂不决定', kind: 'secondary' }],
        },
        run: async card => { await buttonIn(card, '暂不决定').click(); },
        expect: { action: 'later', selectedIds: [] },
      },
      {
        name: 'text 省略字段的次要动作',
        input: {
          title: 'S-02 文本问答缺省次要动作', hint: '暂不决定允许空回答', mode: 'text',
          items: [{ id: 'q1', label: '好的，继续' }],
          actions: [{ id: 'ok_text', label: '提交回答', kind: 'primary' }, { id: 'later', label: '暂不决定', kind: 'secondary' }],
        },
        run: async card => { await buttonIn(card, '暂不决定').click(); },
        expect: { action: 'later', selectedIds: [] },
      },
    ];
    for (const c of cases) {
      await seed(page, [{ input: c.input }]);
      await page.evaluate(() => { window.fixture.submitCalls = []; window.fixture.sendCalls = []; });
      await pill(page).click();
      const card = pendingCard(page, 'c-1');
      await card.waitFor({ state: 'visible' });
      // 旧客户端把省略当作非提交：主动作勾选后仍发空 selectedIds；旧服务端把省略当作提交：次要动作空勾选/空回答必拒。
      await c.run(card);
      await page.waitForTimeout(280);
      assert.equal(await page.evaluate(() => window.fixture.sendCalls.length), 1, `${c.name}: 点击后必须成功提交并发送回传，而不是报错停在卡片上（错误：${await card.locator('[role="alert"]').count() ? await card.locator('[role="alert"]').first().textContent() : '无'}）`);
      const sent = await page.evaluate(() => window.fixture.sendCalls[0]);
      const payload = JSON.parse(sent.text.split('\n')[1]);
      assert.equal(payload.action, c.expect.action, `${c.name}: action 正确`);
      assert.deepEqual(payload.selectedIds, c.expect.selectedIds, `${c.name}: selectedIds 口径正确`);
      await pill(page).waitFor({ state: 'detached' });
      assert.equal(await panel(page).count(), 0, `${c.name}: 全部答完后待确认面板自动关闭`);
    }
  });
  await ctx.close();

  // ---------- 390 窄屏（compact=true） ----------
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mpage = await mctx.newPage();
  mpage.on('pageerror', e => errors.push(e.stack ?? e.message));
  mpage.setDefaultTimeout(8000);
  await mpage.goto(url);
  await mpage.evaluate(() => window.fixture.setLayout({ compact: true, platform: 'ios' }));
  await mpage.evaluate(() => window.fixture.setTheme('light'));

  await check('R50 390窄屏: 胶囊遵循宿主规格高度32、图标橙色语义、单卡直展、文字问答快捷填入全链路', async () => {
    await seed(mpage, [{ input: textInput('390 窄屏文字问答：今天优先推进什么？') }]);
    await mpage.evaluate(() => { window.fixture.sendCalls = []; });
    const p = pill(mpage);
    await p.waitFor({ state: 'visible' });
    assert.equal((await p.innerText()).trim(), '问答 · 1待答');
    const box = await p.boundingBox();
    assert.equal(box.height, hostPillTokens.light.minHeight, `手机端与桌面端同一宿主规格：minHeight 32，实际 ${box.height}`);
    await p.click();
    const shell = mpage.locator('[data-testid="choices-popover-shell"]');
    assert.equal(await shell.getAttribute('data-placement'), 'bottom-sheet');
    const card = pendingCard(mpage, 'c-1');
    await card.waitFor({ state: 'visible' });
    const cardBox = await card.boundingBox();
    assert.ok(cardBox.x >= -0.5 && cardBox.x + cardBox.width <= 390.5, `390 窄屏卡片不得横向溢出: ${JSON.stringify(cardBox)}`);
    const input = card.getByRole('textbox', { name: '回答内容', exact: true });
    await buttonIn(card, '先修缺陷，日报明早补').click();
    assert.equal(await input.inputValue(), '先修缺陷，日报明早补');
    const submit = buttonIn(card, '提交回答');
    const sb = await submit.boundingBox();
    assert.ok(sb.height >= 40, `移动端提交按钮触控高度应 ≥40，实际 ${sb.height}`);
    await submit.click();
    await panel(mpage).waitFor({ state: 'detached' });
    const sends = await mpage.evaluate(() => window.fixture.sendCalls);
    assert.equal(JSON.parse(sends[0].text.split('\n')[1]).note, '先修缺陷，日报明早补');
    assert.equal(await pill(mpage).count(), 0);
  });

  await check('R50 390窄屏: 多卡切换/提交切下一张/全部关闭，所有点击热区≥40且无横向溢出', async () => {
    await seed(mpage, [
      { input: multiInput('窄屏第一张：选择要汇报的内容') },
      { input: singleInput('窄屏第二张：拍板发布方案') },
    ]);
    await mpage.evaluate(() => { window.fixture.sendCalls = []; });
    const p = pill(mpage);
    await p.click();
    await pendingCard(mpage, 'c-1').waitFor({ state: 'visible' });
    assert.ok(await collapsed(mpage, 'c-2').isVisible());
    const collapsedBox = await collapsed(mpage, 'c-2').boundingBox();
    assert.ok(collapsedBox.height >= 40, `移动端折叠标题条热区应 ≥40，实际 ${collapsedBox.height}`);
    const clickables = await panel(mpage).locator('[role="button"], [role="checkbox"], [role="radio"]').evaluateAll(els => els.filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }).map(el => ({ label: el.getAttribute('aria-label') || el.textContent?.slice(0, 20), h: el.getBoundingClientRect().height })));
    for (const c of clickables) assert.ok(c.h >= 39.5, `移动端可点元素「${c.label}」高度应 ≥40，实际 ${c.h}`);
    const first = pendingCard(mpage, 'c-1');
    await checkboxIn(first, '条目 A：整理发布说明').click();
    await buttonIn(first, '发送所选').click();
    await pendingCard(mpage, 'c-2').waitFor({ state: 'visible' });
    assert.equal((await p.innerText()).trim(), '问答 · 1待答');
    const second = pendingCard(mpage, 'c-2');
    await radioIn(second, '方案 A：今晚灰度发布').click();
    await buttonIn(second, '确认方案').click();
    await panel(mpage).waitFor({ state: 'detached' });
    await pill(mpage).waitFor({ state: 'detached' });
    const widths = await mpage.evaluate(() => ({ doc: document.documentElement.scrollWidth, win: innerWidth }));
    assert.ok(widths.doc <= widths.win + 1, `390 页面不得横向溢出: ${JSON.stringify(widths)}`);
  });

  await check('R50 390窄屏: 草稿关闭重开保留、提交后清理；长弹层溢出可滚动', async () => {
    const items = Array.from({ length: 14 }, (_, i) => ({ id: `m-${i + 1}`, label: `移动端长列表条目 ${i + 1}` }));
    await seed(mpage, [{ input: multiInput('窄屏长列表与草稿', { items, allowNote: true }) }]);
    await pill(mpage).click();
    let card = pendingCard(mpage, 'c-1');
    await card.waitFor({ state: 'visible' });
    await checkboxIn(card, '移动端长列表条目 1').click();
    await card.getByRole('textbox', { name: '补充说明', exact: true }).fill('窄屏草稿保留');
    await closePanel(mpage);
    await pill(mpage).click();
    card = pendingCard(mpage, 'c-1');
    await card.waitFor({ state: 'visible' });
    assert.equal(await card.getByRole('textbox', { name: '补充说明', exact: true }).inputValue(), '窄屏草稿保留');
    const shell = await mpage.locator('[data-testid="choices-popover-shell"]').boundingBox();
    assert.ok(shell.width <= 390.5, `390 底部抽屉不得超出视口: ${JSON.stringify(shell)}`);
    const scroll = panel(mpage).locator('[data-testid="choices-pending-scroll"]');
    const metrics = await scroll.evaluate(el => ({ sh: el.scrollHeight, ch: el.clientHeight, sw: el.scrollWidth, cw: el.clientWidth }));
    assert.ok(metrics.sh > metrics.ch, `390 窄屏弹层溢出应可滚动: ${JSON.stringify(metrics)}`);
    assert.ok(metrics.sw <= metrics.cw + 1, `390 窄屏弹层不得横向溢出: ${JSON.stringify(metrics)}`);
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); });
    await mpage.waitForTimeout(100);
    assert.ok(await buttonIn(panel(mpage), '发送所选').isVisible(), '滚到底底部动作仍可见');
    await buttonIn(panel(mpage), '发送所选').click();
    await panel(mpage).waitFor({ state: 'detached' });
    assert.equal(await mpage.evaluate(() => window.fixture.draftKeys().length), 0);
  });
  await mctx.close();

  // ---------- 桌面 1280 / 390 窄屏 × 浅/深色：真实交互截图 + 可读性自动断言 ----------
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
      const shot = name => vpage.screenshot({ path: join(evidenceDir, `r50-${vp}-${mode}-${name}.png`), fullPage: false });
      const readability = async tag => {
        const mutedRgb = hexToRgb((mode === 'dark' ? darkTheme : lightTheme).colors.foregroundMuted);
        const result = await vpage.evaluate(scanReadability, { mutedRgb, roots: ['[data-testid="composer-bar"]', '[data-testid="choices-popover-shell"]'] });
        assert.ok(result.scanned > 0, `${vp}/${mode}/${tag}: 应扫描到可见文字`);
        assert.deepEqual(result.violations, [], `${vp}/${mode}/${tag} 可读性违规: ${JSON.stringify(result.violations)}`);
      };
      // 01 胶囊（有待确认、弹层未开）
      await seed(vpage, [
        { input: multiInput('选择要写入日报的内容') },
        { input: singleInput('请拍板发布方案') },
      ]);
      await pill(vpage).waitFor({ state: 'visible' });
      if (mode === 'dark') {
        const warning = hexToRgb(darkTheme.colors.statusWarning).slice(0, 3);
        const iconColor = await pill(vpage).evaluate(el => {
          const glyph = el.querySelector('[data-icon="MessageSquareText"]');
          return glyph ? getComputedStyle(glyph).color : null;
        });
        assert.equal(iconColor, `rgb(${warning[0]}, ${warning[1]}, ${warning[2]})`, '深色主题下橙色同样只保留在图标并取 statusWarning');
      }
      await readability('pill');
      await shot('01-pill');
      // 02 单卡直展
      await seed(vpage, [{ input: multiInput('单卡直展：选择要写入日报的内容') }]);
      await pill(vpage).click();
      await pendingCard(vpage, 'c-1').waitFor({ state: 'visible' });
      await readability('single-direct');
      await shot('02-single-card-direct');
      await closePanel(vpage);
      // 03 多卡切换（默认第1张展开，点击第2张折叠条切换）
      await seed(vpage, [
        { input: multiInput('第一张：选择要汇报的内容') },
        { input: singleInput('第二张：请拍板发布方案') },
      ]);
      await pill(vpage).click();
      await pendingCard(vpage, 'c-1').waitFor({ state: 'visible' });
      await collapsed(vpage, 'c-2').click();
      await pendingCard(vpage, 'c-2').waitFor({ state: 'visible' });
      await readability('multi-switch');
      await shot('03-multi-switch');
      await closePanel(vpage);
      // 04 单选模式（选中 B，互斥圆点）
      await seed(vpage, [{ input: singleInput('请拍板发布方案') }]);
      await pill(vpage).click();
      await pendingCard(vpage, 'c-1').waitFor({ state: 'visible' });
      await radioIn(pendingCard(vpage, 'c-1'), '方案 B：明早全量发布').click();
      await readability('single-radio');
      await shot('04-single-radio');
      await closePanel(vpage);
      // 05 纯问答含快捷推荐项 + 输入框（已点击快捷填入并补充文字）
      await seed(vpage, [{ input: textInput('今天优先推进什么？') }]);
      await pill(vpage).click();
      const tcard = pendingCard(vpage, 'c-1');
      await tcard.waitFor({ state: 'visible' });
      await buttonIn(tcard, '先发日报，再修缺陷').click();
      await tcard.getByRole('textbox', { name: '回答内容', exact: true }).fill('先发日报，再修缺陷；下午补回归');
      await readability('text-quick-input');
      await shot('05-text-quick-input');
      await closePanel(vpage);
      // 06 提交后自动收起并切下一张（多卡场景）
      await seed(vpage, [
        { input: multiInput('第一张：选择要汇报的内容') },
        { input: singleInput('第二张：请拍板发布方案') },
      ]);
      await vpage.evaluate(() => { window.fixture.sendCalls = []; });
      await pill(vpage).click();
      const fcard = pendingCard(vpage, 'c-1');
      await fcard.waitFor({ state: 'visible' });
      await checkboxIn(fcard, '条目 A：整理发布说明').click();
      await buttonIn(fcard, '发送所选').click();
      await pendingCard(vpage, 'c-2').waitFor({ state: 'visible' });
      assert.equal((await pill(vpage).innerText()).trim(), '问答 · 1待答');
      await readability('after-submit-next');
      await shot('06-after-submit-next');
      // 07 全部提交后自动关闭：胶囊与弹层均消失（保留时间线历史）
      const scard = pendingCard(vpage, 'c-2');
      await radioIn(scard, '方案 A：今晚灰度发布').click();
      await buttonIn(scard, '确认方案').click();
      await panel(vpage).waitFor({ state: 'detached' });
      await pill(vpage).waitFor({ state: 'detached' });
      await readability('all-submitted-closed');
      await shot('07-all-submitted-closed');
      await cctx.close();
    }
  }

  if (errors.length) { console.error('PAGE ERRORS:\n' + errors.join('\n')); process.exitCode = 1; }
  console.log(`[choices-r50-browser] PASS ${count} checks (desktop 1280 + mobile 390, light + dark), evidence: ${evidenceDir}`);
} catch (error) {
  console.error(`[choices-r50-browser] FAIL after ${count} checks:`, error);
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
  if (teardownNotes.length > 0) console.warn(`choices-r50-browser teardown diagnostics (main result unaffected): ${teardownNotes.join(' | ').slice(0, 300)}`);
}
