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

// R48 多选卡片真实无头浏览器 E2E（桌面 + 手机视口）。忠实宿主替身 choices-host.jsx：
// useAgent/useRpc 官方投影 + localStorage 共享 daemon 状态 + 串行 RPC 队列；真实 transformer/renderer
// 来自生产代码 registerChoiceTimeline / ChoiceCard。证据默认写 artifacts 证据目录，不脏仓库。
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

function makeInput(n = 6) {
  return {
    title: '选择要发送的日报条目',
    hint: '勾选后点「发送所选」',
    items: Array.from({ length: n }, (_, i) => ({ id: `opt-${i}`, label: `条目 ${i}`, ...(i === 0 ? { defaultChecked: true } : {}) })),
    actions: [
      { id: 'send_selected', label: '发送所选', kind: 'primary', submitsSelections: true },
      { id: 'skip_today', label: '今天不发', kind: 'secondary', submitsSelections: false },
    ],
  };
}
async function mount(page, form, input, opts) {
  await page.evaluate(({ form, input, opts }) => {
    window.fixture.seedCard('a1', input, opts);
    window.fixture.mountCards([window.fixture.toolCallItem(form, input)]);
  }, { form, input, opts });
  await page.waitForSelector('[data-testid^="choice-card-"]');
}
async function shot(page, name) { await page.screenshot({ path: join(evidenceDir, name), fullPage: true }); }

try {
  // ---------- 桌面视口 ----------
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.stack ?? e.message));
  page.setDefaultTimeout(7000);
  await page.goto(url);

  await check('桌面: Antigravity mcp 形态渲染卡片（标题+6 勾选行）', async () => {
    await mount(page, 'antigravity', makeInput(6));
    assert.ok(await card(page).getByText('选择要发送的日报条目').isVisible());
    assert.equal(await page.getByRole('checkbox').count(), 6);
    await shot(page, 'desktop-01-antigravity-render.png');
  });
  await check('桌面: 视觉保真——未选/已选图标真实可见且不同、按钮左右内边距≥10px、卡片可见边框、行高≥44px', async () => {
    await mount(page, 'antigravity', makeInput(6));
    // 1) 卡片可见边框（RN borderWidth 必须展开 borderStyle:solid）
    const cardBorder = await card(page).evaluate(el => {
      const cs = getComputedStyle(el);
      return { style: cs.borderTopStyle, width: parseFloat(cs.borderTopWidth) };
    });
    assert.ok(cardBorder.style !== 'none' && cardBorder.width >= 1, `卡片应有可见边框: ${JSON.stringify(cardBorder)}`);
    // 2) 未选/已选图标真实可见（SVG 宽/高>0 且含路径）且切换勾选前后不同
    const row1 = checkbox(page, '条目 1');
    const iconInfo = async () => row1.evaluate(el => {
      const icon = el.querySelector('[data-icon]');
      const svg = icon?.querySelector('svg');
      const rect = svg?.getBoundingClientRect();
      return {
        name: icon?.getAttribute('data-icon') ?? null,
        hasSvg: Boolean(svg),
        width: rect?.width ?? 0,
        height: rect?.height ?? 0,
        markup: svg?.innerHTML ?? '',
      };
    });
    const beforeIcon = await iconInfo();
    assert.ok(beforeIcon.hasSvg && beforeIcon.width > 0 && beforeIcon.height > 0 && beforeIcon.markup.length > 0, `未选图标应渲染可见 SVG: ${JSON.stringify(beforeIcon)}`);
    await row1.click();
    const afterIcon = await iconInfo();
    assert.ok(afterIcon.hasSvg && afterIcon.width > 0 && afterIcon.height > 0 && afterIcon.markup.length > 0, `已选图标应渲染可见 SVG: ${JSON.stringify(afterIcon)}`);
    assert.notEqual(beforeIcon.name, afterIcon.name, '勾选前后图标名应切换');
    assert.notEqual(beforeIcon.markup, afterIcon.markup, '未选/已选 SVG 图形应不同');
    // 3) 按钮文字与按钮左右边至少 10px（覆盖主/次动作与全选/全不选按钮）
    for (const label of ['发送所选', '今天不发', '全选', '全不选']) {
      const pad = await button(page, label).evaluate(btn => {
        const span = btn.querySelector('span');
        const br = btn.getBoundingClientRect();
        const sr = span ? span.getBoundingClientRect() : br;
        return { left: sr.left - br.left, right: br.right - sr.right };
      });
      assert.ok(pad.left >= 10 && pad.right >= 10, `按钮「${label}」文字距左右边应≥10px: ${JSON.stringify(pad)}`);
    }
    // 4) 触屏勾选行高至少 44px
    const rowHeights = await page.getByRole('checkbox').evaluateAll(els => els.map(el => el.getBoundingClientRect().height));
    assert.ok(rowHeights.every(h => h >= 44), `所有勾选行高应≥44px: ${JSON.stringify(rowHeights)}`);
  });
  await check('桌面: DSH name 形态渲染卡片', async () => {
    await mount(page, 'dsh', makeInput(6));
    assert.equal(await page.getByRole('checkbox').count(), 6);
    await shot(page, 'desktop-02-dsh-render.png');
  });
  await check('桌面: 勾选切换（真实点击）', async () => {
    await mount(page, 'antigravity', makeInput(6));
    const row = checkbox(page, '条目 1');
    assert.equal(await row.getAttribute('aria-checked'), 'false');
    await row.click();
    assert.equal(await row.getAttribute('aria-checked'), 'true');
    await row.click();
    assert.equal(await row.getAttribute('aria-checked'), 'false');
  });
  await check('桌面: 全选/全不选（>5 条）', async () => {
    await mount(page, 'antigravity', makeInput(6));
    await button(page, '全选').click();
    assert.equal(await page.locator('[role="checkbox"][aria-checked="true"]').count(), 6);
    await button(page, '全不选').click();
    assert.equal(await page.locator('[role="checkbox"][aria-checked="true"]').count(), 0);
    await shot(page, 'desktop-03-select-all-none.png');
  });
  await check('桌面: 零勾选禁用提交并提示', async () => {
    await mount(page, 'antigravity', makeInput(6));
    await button(page, '全不选').click();
    assert.equal(await button(page, '发送所选').getAttribute('aria-disabled'), 'true');
    assert.ok(await card(page).getByText('请至少勾选一项后再提交。').isVisible());
  });
  await check('桌面: 提交→已提交只读回显 + 回传消息', async () => {
    await page.evaluate(() => { window.fixture.submitCalls = []; window.fixture.sendCalls = []; });
    await mount(page, 'antigravity', makeInput(6));
    await checkbox(page, '条目 2').click();
    await button(page, '发送所选').click();
    await card(page).getByText('已提交', { exact: true }).waitFor();
    assert.ok(await card(page).getByText('所点动作：发送所选').isVisible());
    assert.ok(await card(page).getByText(/所选条目：条目 0、条目 2/).isVisible());
    const sends = await page.evaluate(() => window.fixture.sendCalls);
    assert.equal(sends.length, 1);
    assert.equal(sends[0].messageId, 'session-workbench:choices:a1:c-1');
    assert.ok(sends[0].text.includes('<session-workbench-choices submitted>'));
    await shot(page, 'desktop-04-submitted-echo.png');
  });
  await check('桌面: 纯动作「今天不发」不携带勾选', async () => {
    await page.evaluate(() => { window.fixture.sendCalls = []; });
    await mount(page, 'antigravity', makeInput(6));
    await button(page, '今天不发').click();
    await card(page).getByText('已提交', { exact: true }).waitFor();
    const sends = await page.evaluate(() => window.fixture.sendCalls);
    assert.ok(sends[0].text.includes('"selectedIds":[]'));
  });
  await check('桌面: 已过期只读', async () => {
    await mount(page, 'antigravity', makeInput(6), { expiresAt: Date.now() - 1000 });
    assert.ok(await card(page).getByText('已过期', { exact: true }).isVisible());
    assert.ok(await card(page).getByText('卡片已过期，请在对话中重新选择。').isVisible());
    await shot(page, 'desktop-05-expired.png');
  });
  await check('桌面: 会话已归档只读', async () => {
    await mount(page, 'antigravity', makeInput(6));
    await page.evaluate(() => window.fixture.setArchived('a1', true));
    assert.ok(await card(page).getByText('会话已归档', { exact: true }).isVisible());
    await page.evaluate(() => window.fixture.setArchived('a1', false));
  });
  await check('桌面: 发送失败→重试（messageId 不变）', async () => {
    await page.evaluate(() => { window.fixture.sendCalls = []; window.fixture.failNextSubmitSend('网络中断'); });
    await mount(page, 'antigravity', makeInput(6));
    await checkbox(page, '条目 1').click();
    await button(page, '发送所选').click();
    await card(page).getByText('选择已记录，但通知发送失败，请重试。').waitFor();
    await shot(page, 'desktop-06-send-failed.png');
    await button(page, '重试发送').click();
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
    await mount(page, 'antigravity', makeInput(6));
    await button(page, '发送所选').click();
    await card(page).getByText(/权限不足，无法读取此文件/).waitFor();
    const cardText = await card(page).innerText();
    for (const leaked of ['C:\\Users', 'Alice', 'Private Dir', 'secret.json', 'EACCES']) {
      assert.ok(!cardText.includes(leaked), `错误展示不得泄漏 ${leaked}: ${cardText}`);
    }
  });
  await check('桌面: 并发提交首写获胜，仅一条消息', async () => {
    await page.evaluate(() => { window.fixture.sendCalls = []; });
    await mount(page, 'antigravity', makeInput(6));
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
    await mount(page, 'antigravity', makeInput(6));
    await checkbox(page, '条目 3').click();
    await button(page, '发送所选').click();
    await card(page).getByText('已提交', { exact: true }).waitFor();
    const page2 = await ctx.newPage();
    page2.on('pageerror', e => errors.push(e.stack ?? e.message));
    await page2.goto(url);
    await page2.evaluate(({ input }) => { window.fixture.mountCards([window.fixture.toolCallItem('antigravity', input)]); }, { input: makeInput(6) });
    await page2.waitForSelector('[data-testid^="choice-card-"]');
    assert.ok(await card(page2).getByText('已提交', { exact: true }).isVisible());
    await shot(page2, 'desktop-08-cross-page-submitted.png');
    await page2.close();
  });
  await ctx.close();

  // ---------- 手机视口（窄屏）----------
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mpage = await mctx.newPage();
  mpage.on('pageerror', e => errors.push(e.stack ?? e.message));
  mpage.setDefaultTimeout(7000);
  await mpage.goto(url);

  await check('手机: 渲染+勾选+全选+提交全链路', async () => {
    await mount(mpage, 'dsh', makeInput(6));
    assert.ok(await card(mpage).getByText('选择要发送的日报条目').isVisible());
    await checkbox(mpage, '条目 1').click();
    await button(mpage, '全选').click();
    assert.equal(await mpage.locator('[role="checkbox"][aria-checked="true"]').count(), 6);
    await button(mpage, '发送所选').click();
    await card(mpage).getByText('已提交', { exact: true }).waitFor();
    await shot(mpage, 'mobile-01-submitted.png');
  });
  await check('手机: 50 条长列表内部滚动到底（末条可见）', async () => {
    await mount(mpage, 'antigravity', makeInput(50));
    const scroll = mpage.locator('[data-testid^="choice-scroll-"]').first();
    const metrics = await scroll.evaluate(el => ({ sh: el.scrollHeight, ch: el.clientHeight }));
    assert.ok(metrics.sh > metrics.ch, `长列表应可滚动 sh=${metrics.sh} ch=${metrics.ch}`);
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
    const lastVisible = await checkbox(mpage, '条目 49').isVisible();
    assert.ok(lastVisible, '滚到底后末条应可见');
    await shot(mpage, 'mobile-02-long-list-bottom.png');
  });
  await check('手机: 卡片不溢出窄屏 viewport', async () => {
    await mount(mpage, 'antigravity', makeInput(6));
    const box = await card(mpage).boundingBox();
    assert.ok(box.width <= 390, `卡片宽 ${box.width} 应 ≤ 390`);
    await shot(mpage, 'mobile-03-narrow-fit.png');
  });
  await mctx.close();

  // ---- 派单 135-B R1：卡片全部状态 × 浅/深 × 桌面/手机 可读性自动断言 + 截图 ----
  const r1Dir = process.env.R1_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-choices-r1-evidence');
  await mkdir(r1Dir, { recursive: true });
  const states = [
    ['awaiting', async p => { await mount(p, 'antigravity', makeInput(6)); }],
    ['all-selected', async p => { await mount(p, 'antigravity', makeInput(6)); await button(p, '全选').click(); }],
    ['zero-selection', async p => { await mount(p, 'antigravity', makeInput(6)); await button(p, '全不选').click(); }],
    ['submitted', async p => { await mount(p, 'antigravity', makeInput(6)); await checkbox(p, '条目 2').click(); await button(p, '发送所选').click(); await card(p).getByText('已提交', { exact: true }).waitFor(); }],
    ['expired', async p => { await mount(p, 'antigravity', makeInput(6), { expiresAt: Date.now() - 1000 }); }],
    ['archived', async p => { await mount(p, 'antigravity', makeInput(6)); await p.evaluate(() => window.fixture.setArchived('a1', true)); }],
    ['send-failed', async p => { await p.evaluate(() => window.fixture.failNextSubmitSend('网络中断')); await mount(p, 'antigravity', makeInput(6)); await checkbox(p, '条目 1').click(); await button(p, '发送所选').click(); await card(p).getByText('选择已记录，但通知发送失败，请重试。').waitFor(); }],
  ];
  for (const [vp, viewport] of [['desktop', { width: 1200, height: 900 }], ['mobile', { width: 390, height: 844, isMobile: true, hasTouch: true }]]) {
    const rctx = await browser.newContext({ viewport });
    const rpage = await rctx.newPage();
    rpage.on('pageerror', e => errors.push(e.stack ?? e.message));
    rpage.setDefaultTimeout(7000);
    await rpage.goto(url);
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
