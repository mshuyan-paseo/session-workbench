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
import { makeDailyReportInput, makePlainChoicesInput } from './choices-sample.mjs';

// R48 多选卡片移动端布局/滚动断言（忠实 RN 宿主替身，layout.compact=true，真实浏览器排版测量）。
// 派单 161：手机行高 40pt（行与行相连、整行可点，依据派单 161 设计，REQUIREMENTS.md 已记录）、
// 所有可点元素 ≥40pt、滚动容器 flexShrink:1/minHeight:0/maxHeight:300（不塌陷）、
// 长列表内部可滚到底、窄屏不溢出、已提交紧凑摘要完整。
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

try {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.stack ?? e.message));
  page.setDefaultTimeout(7000);
  await page.goto(url);
  await page.evaluate(() => window.fixture.setLayout({ compact: true, platform: 'ios' }));
  const mountInput = async (input, opts) => {
    await page.evaluate(({ input, opts }) => {
      window.fixture.seedCard('a1', input, opts);
      window.fixture.mountCards([window.fixture.toolCallItem('antigravity', input)]);
    }, { input, opts });
    await page.waitForSelector('[data-testid^="choice-card-"]');
  };

  await check('原生: 勾选行触控命中区 40±1pt 且行间距 0（派单 161 紧凑设计）', async () => {
    await mountInput(makePlainChoicesInput(6));
    const metrics = await page.getByRole('checkbox').evaluateAll(els => els.map(el => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, height: r.height };
    }));
    assert.ok(metrics.every(m => m.height >= 39 && m.height <= 41), `命中区高度 ${JSON.stringify(metrics)} 应均 40±1`);
    for (let i = 1; i < metrics.length; i++) {
      assert.ok(Math.abs(metrics[i].top - metrics[i - 1].bottom) <= 0.5, '原生手机行间距应为 0');
    }
  });
  await check('原生: 全部可点按钮命中区 ≥40pt（含全选与底部动作）', async () => {
    const btns = await page.locator('[data-testid^="choice-card-"] [role="button"]').evaluateAll(els =>
      els.map(el => ({ label: el.getAttribute('aria-label') || el.textContent, h: el.getBoundingClientRect().height })),
    );
    assert.ok(btns.length >= 3, `应含全选与动作按钮: ${JSON.stringify(btns)}`);
    for (const b of btns) assert.ok(b.h >= 40, `按钮「${b.label}」高度 ${b.h} 应 ≥40`);
  });
  await check('原生: 滚动容器 flexShrink:1/minHeight:0/maxHeight:360（不塌陷，含下方还有内容提示）', async () => {
    await mountInput(makePlainChoicesInput(50));
    await page.waitForTimeout(100);
    const sizing = await page.locator('[data-testid^="choice-scroll-"]').first().evaluate(el => {
      const cs = getComputedStyle(el);
      return { flexShrink: cs.flexShrink, minHeight: cs.minHeight, maxHeight: cs.maxHeight, sh: el.scrollHeight, ch: el.clientHeight };
    });
    assert.equal(sizing.flexShrink, '1');
    assert.equal(sizing.minHeight, '0px');
    assert.equal(sizing.maxHeight, '360px');
    assert.ok(sizing.sh > sizing.ch, `长列表应可滚 sh=${sizing.sh} ch=${sizing.ch}`);
    const moreBtn = page.getByRole('button', { name: '下方还有内容', exact: true });
    assert.ok(await moreBtn.isVisible(), '长列表应显示「下方还有内容」');
    assert.ok((await moreBtn.boundingBox()).height >= 40, '原生「下方还有内容」触控高度应 ≥40pt');
  });
  await check('原生: 长列表滚到底末条可见且提示消失按钮不跳动', async () => {
    const btnYBefore = (await page.getByRole('button', { name: '发送所选', exact: true }).boundingBox()).y;
    const scroll = page.locator('[data-testid^="choice-scroll-"]').first();
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); });
    await page.waitForTimeout(100);
    assert.ok(await page.getByRole('checkbox', { name: '工作进展事项 50', exact: true }).isVisible());
    assert.equal(await page.getByText('下方还有内容', { exact: true }).count(), 0);
    const btnYAfter = (await page.getByRole('button', { name: '发送所选', exact: true }).boundingBox()).y;
    assert.ok(Math.abs(btnYAfter - btnYBefore) <= 0.5, `按钮位置不应跳动: ${btnYBefore} -> ${btnYAfter}`);
    await page.screenshot({ path: join(evidenceDir, 'native-01-long-list-bottom.png'), fullPage: true });
  });
  await check('原生: 窄屏卡片不溢出且提交摘要完整', async () => {
    await mountInput(makeDailyReportInput());
    const box = await page.locator('[data-testid^="choice-card-"]').first().boundingBox();
    assert.ok(box.width <= 390);
    await page.getByRole('button', { name: '发送所选', exact: true }).click();
    await page.locator('[data-testid^="choice-card-"]').first().getByText('已提交', { exact: true }).waitFor();
    const text = await page.locator('[data-testid^="choice-card-"]').first().innerText();
    assert.match(text, /发送所选 · 4 项 · \d{2}:\d{2}/);
    assert.ok(await page.locator('[data-testid^="choice-card-"]').first().getByText('完成订单导出接口性能优化').isVisible());
    await page.screenshot({ path: join(evidenceDir, 'native-02-submitted-echo.png'), fullPage: true });
  });

  // ---- 派单 135-B R1：卡片状态浅/深可读性自动断言 + 截图 ----
  const r1Dir = process.env.R1_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-choices-native-r1-evidence');
  await mkdir(r1Dir, { recursive: true });
  const nativeStates = [
    ['awaiting', async () => { await mountInput(makeDailyReportInput()); }],
    ['submitted', async () => { await mountInput(makeDailyReportInput()); await page.getByRole('button', { name: '发送所选', exact: true }).click(); await page.locator('[data-testid^="choice-card-"]').first().getByText('已提交', { exact: true }).waitFor(); }],
    ['expired', async () => { await mountInput(makeDailyReportInput(), { expiresAt: Date.now() - 1000 }); }],
    ['send-failed', async () => { await page.evaluate(() => window.fixture.failNextSubmitSend('网络中断')); await mountInput(makeDailyReportInput()); await page.getByRole('button', { name: '发送所选', exact: true }).click(); await page.locator('[data-testid^="choice-card-"]').first().getByText('发送失败', { exact: true }).waitFor(); }],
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
