import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { sanitizeError } from '../shared/sanitize.ts';
// 派单 135-B R1：真实主题 + WCAG 可读性自动断言（卡片状态，浅/深）。
import { scanReadability, hexToRgb, lightTheme, darkTheme } from './host-theme.mjs';

// R48 多选卡片移动端布局/滚动断言（忠实 RN 宿主替身，真实浏览器排版测量）。
// 复用 choices-fixture/choices-host（与桌面 E2E 同一生产 transformer/renderer）。
// 核验 REQ-01/派单 83 教训：触控命中区 ≥44pt、滚动容器 flexShrink:1/minHeight:0（不塌陷）、
// 长列表内部可滚到底、窄屏不溢出、已提交回显布局完整。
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
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font:16px system-ui;background:#f5f5f6;margin:0}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.CHOICES_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-choices-native-evidence');
await mkdir(evidenceDir, { recursive: true });
const browser = await launchHeadlessChromium();
let count = 0;
const errors = [];
async function check(name, fn) { await fn(); console.log(`PASS ${++count}: ${name}`); }
function makeInput(n) {
  return {
    title: '选择要发送的日报条目',
    items: Array.from({ length: n }, (_, i) => ({ id: `opt-${i}`, label: `条目 ${i}` })),
    actions: [{ id: 'send_selected', label: '发送所选', kind: 'primary', submitsSelections: true }],
  };
}
try {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.stack ?? e.message));
  page.setDefaultTimeout(7000);
  await page.goto(url);
  const mount = async (n) => {
    await page.evaluate(({ input }) => { window.fixture.seedCard('a1', input); window.fixture.mountCards([window.fixture.toolCallItem('antigravity', input)]); }, { input: makeInput(n) });
    await page.waitForSelector('[data-testid^="choice-card-"]');
  };

  await check('原生: 勾选行触控命中区 ≥44pt', async () => {
    await mount(6);
    const heights = await page.getByRole('checkbox').evaluateAll(els => els.map(el => el.getBoundingClientRect().height));
    assert.ok(heights.every(h => h >= 44), `命中区高度 ${heights} 应均 ≥44`);
  });
  await check('原生: 动作按钮命中区 ≥40pt', async () => {
    const h = await page.getByRole('button', { name: '发送所选', exact: true }).evaluate(el => el.getBoundingClientRect().height);
    assert.ok(h >= 40, `按钮高度 ${h} 应 ≥40`);
  });
  await check('原生: 滚动容器 flexShrink:1/minHeight:0（不塌陷）', async () => {
    await mount(50);
    const sizing = await page.locator('[data-testid^="choice-scroll-"]').first().evaluate(el => {
      const cs = getComputedStyle(el);
      return { flexShrink: cs.flexShrink, minHeight: cs.minHeight, sh: el.scrollHeight, ch: el.clientHeight };
    });
    assert.equal(sizing.flexShrink, '1');
    assert.equal(sizing.minHeight, '0px');
    assert.ok(sizing.sh > sizing.ch, `长列表应可滚 sh=${sizing.sh} ch=${sizing.ch}`);
  });
  await check('原生: 长列表滚到底末条可见', async () => {
    const scroll = page.locator('[data-testid^="choice-scroll-"]').first();
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
    assert.ok(await page.getByRole('checkbox', { name: '条目 49', exact: true }).isVisible());
    await page.screenshot({ path: join(evidenceDir, 'native-01-long-list-bottom.png'), fullPage: true });
  });
  await check('原生: 窄屏卡片不溢出且提交回显完整', async () => {
    await mount(6);
    const box = await page.locator('[data-testid^="choice-card-"]').first().boundingBox();
    assert.ok(box.width <= 390);
    await page.getByRole('checkbox', { name: '条目 0', exact: true }).click();
    await page.getByRole('button', { name: '发送所选', exact: true }).click();
    await page.locator('[data-testid^="choice-card-"]').first().getByText('已提交', { exact: true }).waitFor();
    const echo = await page.locator('[data-testid^="choice-card-"]').first().getByText(/所选条目：条目 0/).isVisible();
    assert.ok(echo);
    await page.screenshot({ path: join(evidenceDir, 'native-02-submitted-echo.png'), fullPage: true });
  });
  // ---- 派单 135-B R1：卡片状态浅/深可读性自动断言 + 截图 ----
  const r1Dir = process.env.R1_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-choices-native-r1-evidence');
  await mkdir(r1Dir, { recursive: true });
  const nativeStates = [
    ['awaiting', async () => { await mount(6); }],
    ['submitted', async () => { await mount(6); await page.getByRole('checkbox', { name: '条目 0', exact: true }).click(); await page.getByRole('button', { name: '发送所选', exact: true }).click(); await page.locator('[data-testid^="choice-card-"]').first().getByText('已提交', { exact: true }).waitFor(); }],
    ['expired', async () => { await page.evaluate(() => { const input = { title: '选择要发送的日报条目', items: Array.from({ length: 6 }, (_, i) => ({ id: `opt-${i}`, label: `条目 ${i}` })), actions: [{ id: 'send_selected', label: '发送所选', kind: 'primary', submitsSelections: true }] }; window.fixture.seedCard('a1', input, { expiresAt: Date.now() - 1000 }); window.fixture.mountCards([window.fixture.toolCallItem('antigravity', input)]); }); await page.waitForSelector('[data-testid^="choice-card-"]'); }],
    ['send-failed', async () => { await page.evaluate(() => window.fixture.failNextSubmitSend('网络中断')); await mount(6); await page.getByRole('checkbox', { name: '条目 1', exact: true }).click(); await page.getByRole('button', { name: '发送所选', exact: true }).click(); await page.locator('[data-testid^="choice-card-"]').first().getByText('选择已记录，但通知发送失败，请重试。').waitFor(); }],
  ];
  for (const [state, setup] of nativeStates) {
    await setup();
    for (const mode of ['light', 'dark']) {
      await check(`原生可读性 ${state}/${mode}：卡片可见文字对比度达标（正文≥4.5/次要≥3）`, async () => {
        await page.evaluate(m => window.fixture.setTheme(m), mode);
        await page.waitForTimeout(150);
        const mutedRgb = hexToRgb((mode === 'dark' ? darkTheme : lightTheme).colors.foregroundMuted);
        const result = await page.evaluate(scanReadability, { mutedRgb, roots: ['[data-testid^="choice-card-"]'] });
        assert.ok(result.scanned > 0, '应扫描到卡片可见文字');
        assert.deepEqual(result.violations, [], `${state}/${mode} 可读性违规：${JSON.stringify(result.violations)}`);
        await page.screenshot({ path: join(r1Dir, `native-${state}-${mode}.png`), fullPage: true });
      });
    }
  }
  await ctx.close();
  if (errors.length) { console.error('PAGE ERRORS:\n' + errors.join('\n')); process.exitCode = 1; }
  console.log(`[choices-native] PASS ${count} layout checks, evidence: ${evidenceDir}`);
} catch (error) {
  console.error(`[choices-native] FAIL after ${count} checks:`, error);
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
    console.warn(`choices-native teardown diagnostics (main result unaffected): ${teardownNotes.join(' | ').slice(0, 300)}`);
  }
}
