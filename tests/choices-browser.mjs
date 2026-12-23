import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { sanitizeError } from '../shared/sanitize.ts';
// 派单 135-B R1：真实主题 + WCAG 可读性自动断言（覆盖卡片全部状态，浅/深 × 桌面/手机）。
import { scanReadability, hexToRgb, lightTheme, darkTheme } from './host-theme.mjs';
import { makeDailyReportInput, makePlainChoicesInput } from './choices-sample.mjs';

// R48 多选卡片真实无头浏览器 E2E（桌面 + 手机视口，派单 161 紧凑设计全契约）。
// 忠实宿主替身 choices-host.jsx：useAgent/useRpc 官方投影 + localStorage 共享 daemon 状态 +
// 串行 RPC 队列 + layout.compact 响应式注入；真实 transformer/renderer 来自生产代码。
const bundle = await build({
  entryPoints: ['tests/choices-fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline',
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
const evidenceDir = process.env.CHOICES_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-choices-browser-evidence');
await mkdir(evidenceDir, { recursive: true });

const browser = await launchHeadlessChromium();
let count = 0;
const errors = [];
async function check(name, fn) { await fn(); console.log(`PASS ${++count}: ${name}`); }
const card = page => page.locator('[data-testid^="choice-card-"]').first();
const checkbox = (page, label) => page.getByRole('checkbox', { name: label, exact: true });
const button = (page, label) => page.getByRole('button', { name: label, exact: true });

async function mount(page, form, input, opts) {
  await page.evaluate(({ form, input, opts }) => {
    window.fixture.seedCard('a1', input, opts);
    window.fixture.mountCards([window.fixture.toolCallItem(form, input)]);
  }, { form, input, opts });
  await page.waitForSelector('[data-testid^="choice-card-"]');
}
async function shot(page, name) { await page.screenshot({ path: join(evidenceDir, name), fullPage: true }); }

try {
  // ---------- 桌面视口（layout.compact = false）----------
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.stack ?? e.message));
  page.setDefaultTimeout(7000);
  await page.goto(url);
  await page.evaluate(() => window.fixture.setLayout({ compact: false, platform: 'web' }));

  await check('桌面: Antigravity mcp 形态渲染日报多选卡片（标题+2 分组+8 勾选行且全部可见无截断）', async () => {
    await mount(page, 'antigravity', makeDailyReportInput());
    await page.waitForTimeout(100);
    assert.ok(await card(page).getByText('选择要写入日报的内容').isVisible());
    assert.equal(await page.getByRole('checkbox').count(), 8);
    assert.ok(await card(page).getByText('已选 4/8', { exact: true }).isVisible());
    // 去掉标题前装饰图标（ListChecks 不再存在）
    assert.equal(await card(page).locator('[data-icon="ListChecks"]').count(), 0);
    // 派单 161 追加：桌面 maxHeight 420，本次 8 条样例应全部完整可见，不截断、无需滚动
    const scroll = page.locator('[data-testid^="choice-scroll-"]').first();
    const m = await scroll.evaluate(el => ({ sh: el.scrollHeight, ch: el.clientHeight }));
    assert.ok(m.sh <= m.ch + 1, `桌面 8 条样例应全部可见无需滚动 sh=${m.sh} ch=${m.ch}`);
    assert.equal(await card(page).getByText('下方还有内容', { exact: true }).count(), 0);
    await shot(page, 'desktop-01-antigravity-render.png');
  });

  await check('桌面: 紧凑行高 32±1、行间距 0、勾选框可区分且已选行不铺灰底、按钮左右内边距≥10px、可见边框', async () => {
    await mount(page, 'antigravity', makePlainChoicesInput(6));
    // 1) 卡片可见边框（1px solid）
    const cardBorder = await card(page).evaluate(el => {
      const cs = getComputedStyle(el);
      return { style: cs.borderTopStyle, width: parseFloat(cs.borderTopWidth) };
    });
    assert.ok(cardBorder.style !== 'none' && cardBorder.width >= 1, `卡片应有可见边框: ${JSON.stringify(cardBorder)}`);

    // 2) 单行条目高度 32±1、相邻行间距 0
    const rowMetrics = await page.getByRole('checkbox').evaluateAll(els => els.map(el => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, height: r.height };
    }));
    for (const m of rowMetrics) {
      assert.ok(m.height >= 31 && m.height <= 33, `桌面单行高应为 32±1px，实际 ${m.height}`);
    }
    for (let i = 1; i < rowMetrics.length; i++) {
      const gap = rowMetrics[i].top - rowMetrics[i - 1].bottom;
      assert.ok(Math.abs(gap) <= 0.5, `桌面行间距应为 0px，实际 ${gap}`);
    }

    // 3) 未选/已选勾选框 16px 可区分（已选实心主题色+白勾 SVG，未选灰色描边无勾），且已选行未悬停时不铺灰底
    const row1 = checkbox(page, '工作进展事项 2');
    const inspectRow = async () => row1.evaluate(el => {
      const box = el.querySelector('[data-testid^="choice-box-"]');
      const cs = box ? getComputedStyle(box) : null;
      const svg = box?.querySelector('svg');
      const rect = box?.getBoundingClientRect();
      return {
        rowBg: getComputedStyle(el).backgroundColor,
        boxW: rect?.width ?? 0,
        boxH: rect?.height ?? 0,
        boxBg: cs?.backgroundColor ?? '',
        boxBorder: cs?.borderTopColor ?? '',
        hasCheckSvg: Boolean(svg && svg.innerHTML.length > 0),
      };
    });
    const before = await inspectRow();
    assert.ok(Math.abs(before.boxW - 16) <= 1 && Math.abs(before.boxH - 16) <= 1, `勾选框应为 16px: ${JSON.stringify(before)}`);
    assert.equal(before.hasCheckSvg, false, '未选时不应有白勾 SVG');
    await row1.click();
    // 移开鼠标并失焦，验证静态已选行不铺灰底
    await page.mouse.move(1, 1);
    await row1.evaluate(el => el.blur());
    const after = await inspectRow();
    assert.equal(after.hasCheckSvg, true, '已选时应渲染白勾 SVG');
    assert.notEqual(before.boxBg, after.boxBg, '未选/已选勾选框底色应不同（主题色实心 vs 透明）');
    assert.ok(after.rowBg === 'rgba(0, 0, 0, 0)' || after.rowBg === 'transparent', `已选行未悬停时不铺灰底，实际 ${after.rowBg}`);

    // 4) 底部按钮文字距左右边 ≥10px 且桌面按钮高度 30±1
    for (const label of ['发送所选', '今天不发']) {
      const info = await button(page, label).evaluate(btn => {
        const span = btn.querySelector('span');
        const br = btn.getBoundingClientRect();
        const sr = span ? span.getBoundingClientRect() : br;
        return { h: br.height, left: sr.left - br.left, right: br.right - sr.right };
      });
      assert.ok(info.left >= 10 && info.right >= 10, `按钮「${label}」左右内边距应≥10px: ${JSON.stringify(info)}`);
      assert.ok(info.h >= 29 && info.h <= 31, `桌面按钮高度应为 30±1px: ${JSON.stringify(info)}`);
    }
  });

  await check('桌面: 勾选前后卡片高度不变；零勾选禁用主按钮并写入无障碍提示', async () => {
    await mount(page, 'antigravity', makePlainChoicesInput(6));
    const hInitial = (await card(page).boundingBox()).height;
    // 取消唯一默认勾选项 → 零勾选，卡片高度不得跳动，不再渲染「请至少勾选一项后再提交。」文本
    await checkbox(page, '工作进展事项 1').click();
    const hZero = (await card(page).boundingBox()).height;
    assert.ok(Math.abs(hZero - hInitial) <= 0.5, `零勾选时卡片高度不应跳变: ${hInitial} -> ${hZero}`);
    assert.equal(await card(page).getByText('请至少勾选一项后再提交。').count(), 0);
    const sendBtn = button(page, '发送所选');
    assert.equal(await sendBtn.getAttribute('aria-disabled'), 'true');
    const hint = (await sendBtn.getAttribute('aria-description')) || (await sendBtn.getAttribute('data-accessibility-hint')) || '';
    assert.ok(hint.includes('请至少勾选一项'), `主按钮无障碍提示应说明禁用原因: ${hint}`);
    // 重新勾选 2 项，高度仍不变
    await checkbox(page, '工作进展事项 2').click();
    await checkbox(page, '工作进展事项 3').click();
    const hTwo = (await card(page).boundingBox()).height;
    assert.ok(Math.abs(hTwo - hInitial) <= 0.5, `勾选后卡片高度不应跳变: ${hInitial} -> ${hTwo}`);
  });

  await check('桌面: 头部单行「已选 X/Y」+「全选/清空」无底色文字按钮', async () => {
    await mount(page, 'antigravity', makeDailyReportInput());
    const toggleBtn = button(page, '全选');
    const bg = await toggleBtn.evaluate(el => getComputedStyle(el).backgroundColor);
    assert.ok(bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent', `全选文字按钮不应有底色: ${bg}`);
    await toggleBtn.click();
    assert.equal(await page.locator('[role="checkbox"][aria-checked="true"]').count(), 8);
    assert.ok(await card(page).getByText('已选 8/8', { exact: true }).isVisible());
    assert.ok(await button(page, '清空').isVisible());
    await button(page, '清空').click();
    assert.equal(await page.locator('[role="checkbox"][aria-checked="true"]').count(), 0);
    assert.ok(await card(page).getByText('已选 0/8', { exact: true }).isVisible());
    assert.ok(await button(page, '全选').isVisible());
    await shot(page, 'desktop-03-select-all-none.png');
  });

  await check('桌面: DSH name 形态渲染卡片与长标题自然换行不溢出', async () => {
    await mount(page, 'dsh', makeDailyReportInput());
    assert.equal(await page.getByRole('checkbox').count(), 8);
    const cardBox = await card(page).boundingBox();
    const longRow = checkbox(page, '梳理支付回调幂等校验逻辑并补充异常重试与超时边界的集成测试用例，确认压测零重复入账');
    const overflow = await longRow.evaluate((el, cardRight) => {
      const r = el.getBoundingClientRect();
      return { overflowX: el.scrollWidth > el.clientWidth + 1, rightExceeds: r.right > cardRight + 1 };
    }, cardBox.x + cardBox.width);
    assert.equal(overflow.overflowX, false, '长标题不应产生水平溢出');
    assert.equal(overflow.rightExceeds, false, '长标题行不应超出卡片右边界');
    await shot(page, 'desktop-02-dsh-render.png');
  });

  await check('桌面: 勾选切换（真实点击）与键盘 Tab/空格操作', async () => {
    await mount(page, 'antigravity', makePlainChoicesInput(6));
    const row = checkbox(page, '工作进展事项 2');
    assert.equal(await row.getAttribute('aria-checked'), 'false');
    await row.click();
    assert.equal(await row.getAttribute('aria-checked'), 'true');
    await row.click();
    assert.equal(await row.getAttribute('aria-checked'), 'false');
    // 键盘 Tab 聚焦并用空格切换勾选
    await button(page, '全选').focus();
    let reached = false;
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      const focusedLabel = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '');
      if (focusedLabel === '工作进展事项 2') { reached = true; break; }
    }
    assert.ok(reached, '应能经键盘 Tab 聚焦到勾选行');
    await page.keyboard.press('Space');
    assert.equal(await row.getAttribute('aria-checked'), 'true', '按空格键应勾选当前聚焦条目');
    await page.keyboard.press('Space');
    assert.equal(await row.getAttribute('aria-checked'), 'false', '再次按空格键应取消勾选');
  });

  await check('桌面: 提交中显示「发送中…」且按钮宽度不跳变、防重复点击', async () => {
    await page.evaluate(() => { window.fixture.submitCalls = []; window.fixture.sendCalls = []; window.fixture.delayNextSubmitRpc(180); });
    await mount(page, 'antigravity', makeDailyReportInput());
    const sendBtn = button(page, '发送所选');
    const widthBefore = (await sendBtn.boundingBox()).width;
    await sendBtn.click();
    const busyBtn = page.getByRole('button', { name: '发送中…', exact: true });
    await busyBtn.waitFor();
    const widthDuring = (await busyBtn.boundingBox()).width;
    assert.ok(Math.abs(widthDuring - widthBefore) <= 1.5, `提交中按钮宽度不应跳变: ${widthBefore} -> ${widthDuring}`);
    // 尝试再次点击（已禁用）
    await busyBtn.click({ force: true });
    await card(page).getByText('已提交', { exact: true }).waitFor();
    const sends = await page.evaluate(() => window.fixture.sendCalls);
    assert.equal(sends.length, 1, '提交中重复点击不得产生第二条消息');
  });

  await check('桌面: 提交后收成紧凑摘要（含 3 行折叠与「展开全部」、无旧标签与提示）', async () => {
    await page.evaluate(() => { window.fixture.submitCalls = []; window.fixture.sendCalls = []; });
    await mount(page, 'antigravity', makeDailyReportInput());
    // 默认已选 4 项（r1/r2/r3/r6），超出 3 行应显示「展开全部」
    await button(page, '发送所选').click();
    await card(page).getByText('已提交', { exact: true }).waitFor();
    const textBefore = await card(page).innerText();
    assert.match(textBefore, /发送所选 · 4 项 · \d{2}:\d{2}/, `摘要行格式应为「动作 · N 项 · HH:mm」: ${textBefore}`);
    for (const forbidden of ['所点动作：', '所选条目：', '提交时间：', '勾选今天要汇总的工作进展']) {
      assert.ok(!textBefore.includes(forbidden), `提交后不应再显示「${forbidden}」: ${textBefore}`);
    }
    assert.ok(await card(page).getByText('完成订单导出接口性能优化').isVisible());
    assert.equal(await card(page).getByText('排查测试环境缓存命中率波动').count(), 0, '超过 3 项时第 4 项初始应折叠');
    await button(page, '展开全部').click();
    assert.ok(await card(page).getByText('排查测试环境缓存命中率波动').isVisible(), '点击「展开全部」后第 4 项应可见');
    const sends = await page.evaluate(() => window.fixture.sendCalls);
    assert.equal(sends.length, 1);
    assert.equal(sends[0].messageId, 'session-workbench:choices:a1:c-1');
    assert.ok(sends[0].text.includes('<session-workbench-choices submitted>'));
    await shot(page, 'desktop-04-submitted-echo.png');
  });

  await check('桌面: 纯动作「今天不发」仅显示动作名与时间，不携带勾选', async () => {
    await page.evaluate(() => { window.fixture.sendCalls = []; });
    await mount(page, 'antigravity', makeDailyReportInput());
    await button(page, '今天不发').click();
    await card(page).getByText('已提交', { exact: true }).waitFor();
    const text = await card(page).innerText();
    assert.match(text, /今天不发 · \d{2}:\d{2}/, `无选择动作只显示动作名和时间: ${text}`);
    assert.ok(!text.includes('0 项') && !text.includes('（无）'), `无选择动作不应出现 0 项或（无）: ${text}`);
    const sends = await page.evaluate(() => window.fixture.sendCalls);
    assert.ok(sends[0].text.includes('"selectedIds":[]'));
  });

  await check('桌面: 超出不足 1 行半（14 条=448px < 420+48）直接完整显示，不出现滚动与提示', async () => {
    await mount(page, 'antigravity', makePlainChoicesInput(14));
    await page.waitForTimeout(100);
    const scroll = page.locator('[data-testid^="choice-scroll-"]').first();
    const metrics = await scroll.evaluate(el => ({ sh: el.scrollHeight, ch: el.clientHeight }));
    assert.ok(metrics.sh <= metrics.ch + 1, `14 条超出不足 1 行半应完整显示 sh=${metrics.sh} ch=${metrics.ch}`);
    assert.equal(await card(page).getByText('下方还有内容', { exact: true }).count(), 0, '未滚动时不应出现「下方还有内容」');
    assert.ok(await checkbox(page, '工作进展事项 14').isVisible(), '末条应完整可见');
  });

  await check('桌面: 恰好落在行边界仍需滚动时显示分隔线+「下方还有内容」，点击滚一屏，到底隐藏且按钮不跳动', async () => {
    // 构造内容在 y=420 处恰好落在行边界（2 条带说明=100 + 10 条单行=320 => 420，后再加 4 条单行=548 > 420+48）
    const boundaryInput = {
      title: '选择要写入日报的内容',
      items: [
        { id: 'b0', label: '带说明条目一', description: '用于对齐 420px 行边界的说明文字', defaultChecked: true },
        { id: 'b1', label: '带说明条目二', description: '用于对齐 420px 行边界的说明文字' },
        ...Array.from({ length: 14 }, (_, i) => ({ id: `b${i + 2}`, label: `边界校验事项 ${i + 1}` })),
      ],
      actions: [
        { id: 'send_selected', label: '发送所选', kind: 'primary', submitsSelections: true },
        { id: 'skip_today', label: '今天不发', kind: 'secondary', submitsSelections: false },
      ],
    };
    await mount(page, 'antigravity', boundaryInput);
    await page.waitForTimeout(100);
    const moreBtn = button(page, '下方还有内容');
    assert.ok(await moreBtn.isVisible(), '行边界截断时必须显示「下方还有内容」');
    const divider = await moreBtn.evaluate(el => {
      const slot = el.parentElement;
      const cs = getComputedStyle(slot);
      return { style: cs.borderTopStyle, width: parseFloat(cs.borderTopWidth) };
    });
    assert.ok(divider.style !== 'none' && divider.width >= 1, `提示上方应有细分隔线: ${JSON.stringify(divider)}`);
    const btnYBefore = (await button(page, '发送所选').boundingBox()).y;
    const scroll = page.locator('[data-testid^="choice-scroll-"]').first();
    await moreBtn.click();
    await page.waitForTimeout(100);
    const afterClick = await scroll.evaluate(el => ({ top: el.scrollTop, sh: el.scrollHeight, ch: el.clientHeight }));
    assert.ok(afterClick.top > 0, `点击「下方还有内容」应向下滚动一屏，实际 scrollTop=${afterClick.top}`);
    // 滚到底后提示消失，且底部按钮 y 位置不变
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); });
    await page.waitForTimeout(100);
    assert.equal(await card(page).getByText('下方还有内容', { exact: true }).count(), 0, '滚到底后「下方还有内容」应隐藏');
    const btnYAfter = (await button(page, '发送所选').boundingBox()).y;
    assert.ok(Math.abs(btnYAfter - btnYBefore) <= 0.5, `提示消失前后按钮不应跳动: ${btnYBefore} -> ${btnYAfter}`);
  });

  await check('桌面: 50 项长列表最大高度 420 显示「下方还有内容」，点击可滚、滚到底提示消失且按钮不跳动', async () => {
    await mount(page, 'antigravity', makePlainChoicesInput(50));
    await page.waitForTimeout(100);
    const scroll = page.locator('[data-testid^="choice-scroll-"]').first();
    const metrics = await scroll.evaluate(el => ({ sh: el.scrollHeight, ch: el.clientHeight, maxH: getComputedStyle(el).maxHeight }));
    assert.equal(metrics.maxH, '420px', `桌面列表最大高度应为 420px，实际 ${metrics.maxH}`);
    assert.ok(metrics.sh > metrics.ch, `50 项应内部滚动 sh=${metrics.sh} ch=${metrics.ch}`);
    const moreBtn = button(page, '下方还有内容');
    assert.ok(await moreBtn.isVisible(), '50 项初始应显示「下方还有内容」');
    const btnYBefore = (await button(page, '发送所选').boundingBox()).y;
    await moreBtn.click();
    await page.waitForTimeout(80);
    const topAfterClick = await scroll.evaluate(el => el.scrollTop);
    assert.ok(topAfterClick >= 350, `点击应向下滚动约一屏（~420px），实际 ${topAfterClick}`);
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); });
    await page.waitForTimeout(100);
    assert.equal(await card(page).getByText('下方还有内容', { exact: true }).count(), 0, '滚到底后应隐藏「下方还有内容」');
    const btnYAfter = (await button(page, '发送所选').boundingBox()).y;
    assert.ok(Math.abs(btnYAfter - btnYBefore) <= 0.5, `滚到底后底部按钮不应跳动: ${btnYBefore} -> ${btnYAfter}`);
    assert.ok(await checkbox(page, '工作进展事项 50').isVisible(), '滚到底后末条应可见');
    assert.ok(await card(page).getByText('选择要写入日报的内容').isVisible(), '滚动后头部应始终可见');
    assert.ok(await button(page, '发送所选').isVisible(), '滚动后底部主按钮应始终可见');
  });

  await check('桌面: 已过期只读（标题+右侧状态+一行说明，不列条目）', async () => {
    await mount(page, 'antigravity', makeDailyReportInput(), { expiresAt: Date.now() - 1000 });
    assert.ok(await card(page).getByText('已过期', { exact: true }).isVisible());
    assert.ok(await card(page).getByText('卡片已过期，请在对话中重新选择。').isVisible());
    assert.equal(await page.getByRole('checkbox').count(), 0);
    await shot(page, 'desktop-05-expired.png');
  });

  await check('桌面: 会话已归档只读（标题+右侧状态+一行说明，不列条目）', async () => {
    await mount(page, 'antigravity', makeDailyReportInput());
    await page.evaluate(() => window.fixture.setArchived('a1', true));
    assert.ok(await card(page).getByText('会话已归档', { exact: true }).isVisible());
    assert.equal(await page.getByRole('checkbox').count(), 0);
    await page.evaluate(() => window.fixture.setArchived('a1', false));
  });

  await check('桌面: 发送失败保留已选摘要、红色短句「发送失败」、按钮「重试」（messageId 不变）', async () => {
    await page.evaluate(() => { window.fixture.sendCalls = []; window.fixture.failNextSubmitSend('网络中断'); });
    await mount(page, 'antigravity', makeDailyReportInput());
    await button(page, '发送所选').click();
    await card(page).getByText('发送失败', { exact: true }).waitFor();
    assert.ok(await card(page).getByText('完成订单导出接口性能优化').isVisible(), '发送失败应保留已选摘要');
    assert.equal(await page.getByRole('checkbox').count(), 0, '发送失败态应展示已选摘要而非整张待选清单');
    await shot(page, 'desktop-06-send-failed.png');
    await button(page, '重试').click();
    await card(page).getByText('已提交', { exact: true }).waitFor();
    const sends = await page.evaluate(() => window.fixture.sendCalls);
    assert.equal(sends.length, 2);
    assert.equal(sends[0].messageId, sends[1].messageId);
    await shot(page, 'desktop-07-retry-submitted.png');
  });

  await check('桌面: 提交 RPC 报错经 formatDisplayError 脱敏展示且零路径泄漏', async () => {
    await page.evaluate(() => {
      window.fixture.failNextSubmitRpc("EACCES: permission denied, open 'C:\\Users\\Alice\\Private Dir\\secret.json'");
    });
    await mount(page, 'antigravity', makeDailyReportInput());
    await button(page, '发送所选').click();
    await card(page).getByText(/权限不足，无法读取此文件/).waitFor();
    const cardText = await card(page).innerText();
    for (const leaked of ['C:\\Users', 'Alice', 'Private Dir', 'secret.json', 'EACCES']) {
      assert.ok(!cardText.includes(leaked), `错误展示不得泄漏 ${leaked}: ${cardText}`);
    }
  });

  await check('桌面: 并发提交首写获胜，仅一条消息', async () => {
    await page.evaluate(() => { window.fixture.sendCalls = []; });
    await mount(page, 'antigravity', makePlainChoicesInput(6));
    const res = await page.evaluate(async () => {
      const [r1, r2] = await Promise.all([
        window.fixture.callChoicesRpc({ agentId: 'a1', action: 'submit', cardId: 'c-1', actionId: 'send_selected', selectedIds: ['opt-1'] }),
        window.fixture.callChoicesRpc({ agentId: 'a1', action: 'submit', cardId: 'c-1', actionId: 'send_selected', selectedIds: ['opt-2'] }),
      ]);
      return { s1: r1.card.submission.selectedIds, s2: r2.card.submission.selectedIds, sends: window.fixture.sendCalls.length };
    });
    assert.deepEqual(res.s1, res.s2);
    assert.equal(res.sends, 1);
  });

  await check('桌面: 跨页同步（第二页见已提交态）', async () => {
    await page.evaluate(() => { window.fixture.sendCalls = []; });
    await mount(page, 'antigravity', makeDailyReportInput());
    await button(page, '发送所选').click();
    await card(page).getByText('已提交', { exact: true }).waitFor();
    const page2 = await ctx.newPage();
    page2.on('pageerror', e => errors.push(e.stack ?? e.message));
    await page2.goto(url);
    await page2.evaluate(({ input }) => { window.fixture.mountCards([window.fixture.toolCallItem('antigravity', input)]); }, { input: makeDailyReportInput() });
    await page2.waitForSelector('[data-testid^="choice-card-"]');
    assert.ok(await card(page2).getByText('已提交', { exact: true }).isVisible());
    await shot(page2, 'desktop-08-cross-page-submitted.png');
    await page2.close();
  });
  await ctx.close();

  // ---------- 手机视口（窄屏 390，layout.compact = true）----------
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mpage = await mctx.newPage();
  mpage.on('pageerror', e => errors.push(e.stack ?? e.message));
  mpage.setDefaultTimeout(7000);
  await mpage.goto(url);
  await mpage.evaluate(() => window.fixture.setLayout({ compact: true, platform: 'ios' }));

  await check('手机: 行高 40±1、行间距 0、所有可点元素高度≥40px', async () => {
    await mount(mpage, 'antigravity', makePlainChoicesInput(6));
    const rowMetrics = await mpage.getByRole('checkbox').evaluateAll(els => els.map(el => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, height: r.height };
    }));
    for (const m of rowMetrics) {
      assert.ok(m.height >= 39 && m.height <= 41, `手机单行高应为 40±1px，实际 ${m.height}`);
    }
    for (let i = 1; i < rowMetrics.length; i++) {
      const gap = rowMetrics[i].top - rowMetrics[i - 1].bottom;
      assert.ok(Math.abs(gap) <= 0.5, `手机行间距应为 0px，实际 ${gap}`);
    }
    const allButtons = await mpage.locator('[data-testid^="choice-card-"] [role="button"]').evaluateAll(els =>
      els.map(el => ({ label: el.getAttribute('aria-label') || el.textContent, h: el.getBoundingClientRect().height })),
    );
    assert.ok(allButtons.length >= 3, `手机应包含全选及底部动作按钮: ${JSON.stringify(allButtons)}`);
    for (const b of allButtons) {
      assert.ok(b.h >= 40, `手机可点元素「${b.label}」高度应≥40px，实际 ${b.h}`);
    }
  });

  await check('手机: 渲染+勾选+全选+提交+展开全部全链路（含可点热区≥40）', async () => {
    await mount(mpage, 'dsh', makeDailyReportInput());
    assert.ok(await card(mpage).getByText('选择要写入日报的内容').isVisible());
    await checkbox(mpage, '更新新成员本地开发环境配置文档').click();
    await button(mpage, '全选').click();
    assert.equal(await mpage.locator('[role="checkbox"][aria-checked="true"]').count(), 8);
    await button(mpage, '发送所选').click();
    await card(mpage).getByText('已提交', { exact: true }).waitFor();
    const expandBtn = button(mpage, '展开全部');
    assert.ok((await expandBtn.boundingBox()).height >= 40, '手机「展开全部」按钮高度应≥40px');
    await expandBtn.click();
    assert.ok(await card(mpage).getByText('跟进第三方短信通道配额预警').isVisible());
    await shot(mpage, 'mobile-01-submitted.png');
  });

  await check('手机: 多行条目（带说明/换行标题）上下内边距统一为 8，相邻条目视觉间隔差≤4px', async () => {
    await mount(mpage, 'antigravity', makeDailyReportInput());
    await mpage.waitForTimeout(120);
    // 同组内（前 5 条：r1 带说明、r2 单行、r3 换行长标题、r4 单行、r5 带说明）量取文字块真实上下边界与行内上下边距
    const stats = await mpage.getByRole('checkbox').evaluateAll(els => els.slice(0, 5).map(el => {
      const r = el.getBoundingClientRect();
      const spans = Array.from(el.querySelectorAll('span')).filter(s => !s.closest('[data-testid^="choice-box-"]'));
      const top = Math.min(...spans.map(s => s.getBoundingClientRect().top));
      const bottom = Math.max(...spans.map(s => s.getBoundingClientRect().bottom));
      return {
        label: el.getAttribute('aria-label'),
        rowH: Math.round(r.height * 10) / 10,
        padTop: Math.round((top - r.top) * 10) / 10,
        padBottom: Math.round((r.bottom - bottom) * 10) / 10,
        textTop: top,
        textBottom: bottom,
      };
    }));
    // 多行条目（r1 带说明、r3 换行标题、r5 带说明）上下内边距统一为 8±1
    for (const idx of [0, 2, 4]) {
      assert.ok(stats[idx].padTop >= 7 && stats[idx].padTop <= 9, `手机多行条目「${stats[idx].label}」上内边距应为 8±1，实际 ${stats[idx].padTop}`);
      assert.ok(stats[idx].padBottom >= 7 && stats[idx].padBottom <= 9, `手机多行条目「${stats[idx].label}」下内边距应为 8±1，实际 ${stats[idx].padBottom}`);
    }
    // 相邻条目视觉文字间隔最大差 ≤ 4px
    const gaps = [];
    for (let i = 1; i < stats.length; i++) {
      gaps.push(Math.round((stats[i].textTop - stats[i - 1].textBottom) * 10) / 10);
    }
    const spread = Math.max(...gaps) - Math.min(...gaps);
    assert.ok(spread <= 4.1, `相邻条目视觉间隔差应 ≤4px，实际 gaps=${JSON.stringify(gaps)} spread=${spread}`);
  });

  await check('手机: 超出不足 1 行半（10 条=400px < 360+60）直接完整显示，不出现滚动与提示', async () => {
    await mount(mpage, 'antigravity', makePlainChoicesInput(10));
    await mpage.waitForTimeout(100);
    const scroll = mpage.locator('[data-testid^="choice-scroll-"]').first();
    const m = await scroll.evaluate(el => ({ sh: el.scrollHeight, ch: el.clientHeight }));
    assert.ok(m.sh <= m.ch + 1, `手机 10 条超出不足 1 行半应完整显示 sh=${m.sh} ch=${m.ch}`);
    assert.equal(await card(mpage).getByText('下方还有内容', { exact: true }).count(), 0);
  });

  await check('手机: 50 条长列表最大高度 360 显示「下方还有内容」（高≥40），滚到底隐藏且按钮不跳动', async () => {
    await mount(mpage, 'antigravity', makePlainChoicesInput(50));
    await mpage.waitForTimeout(100);
    const scroll = mpage.locator('[data-testid^="choice-scroll-"]').first();
    const metrics = await scroll.evaluate(el => ({ sh: el.scrollHeight, ch: el.clientHeight, maxH: getComputedStyle(el).maxHeight }));
    assert.equal(metrics.maxH, '360px', `手机列表最大高度应为 360px，实际 ${metrics.maxH}`);
    assert.ok(metrics.sh > metrics.ch, `长列表应可滚动 sh=${metrics.sh} ch=${metrics.ch}`);
    const moreBtn = button(mpage, '下方还有内容');
    assert.ok(await moreBtn.isVisible(), '手机 50 条初始应显示「下方还有内容」');
    assert.ok((await moreBtn.boundingBox()).height >= 40, '手机「下方还有内容」可点高度应 ≥40px');
    const btnYBefore = (await button(mpage, '发送所选').boundingBox()).y;
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); });
    await mpage.waitForTimeout(100);
    assert.equal(await card(mpage).getByText('下方还有内容', { exact: true }).count(), 0, '滚到底后应隐藏「下方还有内容」');
    const btnYAfter = (await button(mpage, '发送所选').boundingBox()).y;
    assert.ok(Math.abs(btnYAfter - btnYBefore) <= 0.5, `手机滚到底后按钮不应跳动: ${btnYBefore} -> ${btnYAfter}`);
    assert.ok(await checkbox(mpage, '工作进展事项 50').isVisible(), '滚到底后末条应可见');
    assert.ok(await button(mpage, '发送所选').isVisible(), '滚到底后底部按钮应可见');
    await shot(mpage, 'mobile-02-long-list-bottom.png');
  });

  await check('手机: 卡片与长标题不溢出 390 窄屏 viewport', async () => {
    await mount(mpage, 'antigravity', makeDailyReportInput());
    const box = await card(mpage).boundingBox();
    assert.ok(box.width <= 390, `卡片宽 ${box.width} 应 ≤ 390`);
    const longRow = checkbox(mpage, '梳理支付回调幂等校验逻辑并补充异常重试与超时边界的集成测试用例，确认压测零重复入账');
    const overflow = await longRow.evaluate(el => el.scrollWidth > el.clientWidth + 1);
    assert.equal(overflow, false, '窄屏长标题不应水平溢出');
    await shot(mpage, 'mobile-03-narrow-fit.png');
  });
  await mctx.close();

  // ---- 派单 135-B R1：卡片全部状态 × 浅/深 × 桌面/手机 可读性自动断言 + 截图（不放宽阈值）----
  const r1Dir = process.env.R1_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-choices-r1-evidence');
  await mkdir(r1Dir, { recursive: true });
  const states = [
    ['awaiting', async p => { await mount(p, 'antigravity', makeDailyReportInput()); }],
    ['all-selected', async p => { await mount(p, 'antigravity', makeDailyReportInput()); await button(p, '全选').click(); }],
    ['zero-selection', async p => { await mount(p, 'antigravity', makeDailyReportInput()); await button(p, '全选').click(); await button(p, '清空').click(); }],
    ['submitted', async p => { await mount(p, 'antigravity', makeDailyReportInput()); await button(p, '发送所选').click(); await card(p).getByText('已提交', { exact: true }).waitFor(); }],
    ['expired', async p => { await mount(p, 'antigravity', makeDailyReportInput(), { expiresAt: Date.now() - 1000 }); }],
    ['archived', async p => { await mount(p, 'antigravity', makeDailyReportInput()); await p.evaluate(() => window.fixture.setArchived('a1', true)); }],
    ['send-failed', async p => { await p.evaluate(() => window.fixture.failNextSubmitSend('网络中断')); await mount(p, 'antigravity', makeDailyReportInput()); await button(p, '发送所选').click(); await card(p).getByText('发送失败', { exact: true }).waitFor(); }],
  ];
  for (const [vp, viewport, compact] of [
    ['desktop', { width: 1200, height: 900 }, false],
    ['mobile', { width: 390, height: 844, isMobile: true, hasTouch: true }, true],
  ]) {
    const rctx = await browser.newContext({ viewport });
    const rpage = await rctx.newPage();
    rpage.on('pageerror', e => errors.push(e.stack ?? e.message));
    rpage.setDefaultTimeout(7000);
    await rpage.goto(url);
    await rpage.evaluate(c => window.fixture.setLayout({ compact: c, platform: c ? 'ios' : 'web' }), compact);
    for (const [state, setup] of states) {
      await rpage.evaluate(() => window.fixture.setArchived('a1', false));
      await setup(rpage);
      for (const mode of ['light', 'dark']) {
        await check(`可读性 ${vp}/${state}/${mode}：卡片可见文字对比度达标（正文≥4.5/次要≥3）`, async () => {
          await rpage.evaluate(m => window.fixture.setTheme(m), mode);
          await rpage.waitForTimeout(150);
          const mutedRgb = hexToRgb((mode === 'dark' ? darkTheme : lightTheme).colors.foregroundMuted);
          const result = await rpage.evaluate(scanReadability, { mutedRgb, roots: ['[data-testid^="choice-card-"]'] });
          assert.ok(result.scanned > 0, '应扫描到卡片可见文字');
          assert.deepEqual(result.violations, [], `${vp}/${state}/${mode} 可读性违规：${JSON.stringify(result.violations)}`);
          await rpage.screenshot({ path: join(r1Dir, `${vp}-${state}-${mode}.png`), fullPage: true });
        });
      }
    }
    await rctx.close();
  }

  if (errors.length) { console.error('PAGE ERRORS:\n' + errors.join('\n')); process.exitCode = 1; }
  console.log(`[choices-browser] PASS ${count} checks (desktop + mobile), evidence: ${evidenceDir}`);
} catch (error) {
  console.error(`[choices-browser] FAIL after ${count} checks:`, error);
  process.exitCode = 1;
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
