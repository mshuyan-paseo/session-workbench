import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { sanitizeError } from '../shared/sanitize.ts';
// 派单 135-B R1：真实主题 + WCAG 可读性自动断言（正文 ≥4.5:1、次要 ≥3:1，浅/深都跑）。
import { scanReadability, hexToRgb, lightTheme, darkTheme } from './host-theme.mjs';

const bundle = await build({
  entryPoints: ['tests/fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline',
  plugins: [{
    name: 'browser-host',
    setup(builder) {
      builder.onResolve({ filter: /^(browser-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'browser-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'browser-test' }, async () => ({ contents: await (await import('node:fs/promises')).readFile('tests/browser-host.jsx', 'utf8'), loader: 'jsx', resolveDir: process.cwd() }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><style>body{font:16px system-ui;background:#f5f5f6;color:#252529;margin:0}main{max-width:780px;margin:40px auto;padding-bottom:300px}article{padding:20px;background:white;border-radius:12px;margin:20px 0;line-height:1.7}.composer{position:fixed;bottom:30px;width:780px;background:white;box-shadow:0 8px 40px #0002;border:1px solid #ddd;border-radius:14px;padding:14px;box-sizing:border-box}textarea{background:transparent;color:inherit;font:inherit;width:100%;height:70px;border:0;resize:none}.actions{display:flex;justify-content:space-between}button{cursor:pointer}.katex-mathml{position:absolute;clip:rect(1px,1px,1px,1px);padding:0;border:0;height:1px;width:1px;overflow:hidden}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await launchHeadlessChromium();
const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
page.setDefaultTimeout(7000);
const errors = []; page.on('pageerror', e => errors.push(e.stack ?? e.message));
page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
const url = `http://127.0.0.1:${server.address().port}`;
// Evidence goes to the system temp directory by default, so a gate run never
// dirties the repository. `CA_EVIDENCE_DIR=docs/evidence` writes it there.
const evidenceDir = process.env.CA_EVIDENCE_DIR?.trim() || join(tmpdir(), 'chat-annotations-browser-evidence');
let count = 0;
async function check(name, fn) { await fn(); console.log(`PASS ${++count}: ${name}`); }
async function selectQuote(message, quote, occurrence = 0) {
  const pos = await page.evaluate(({ message, quote, occurrence }) => {
    const el = document.querySelector(`[data-message-id="${message}"]`);
    el.scrollIntoView({ block: 'center' });
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); const nodes = [];
    for (let n; n = walker.nextNode();) nodes.push(n);
    const all = nodes.map(n => n.textContent).join(''); let start = -1;
    for (let n = 0; n <= occurrence; n++) start = all.indexOf(quote, start + 1);
    if (start < 0) throw Error('missing quote');
    const r = document.createRange(); let offset = 0;
    for (const node of nodes) { const end = offset + node.length;
      if (start >= offset && start < end) r.setStart(node, start - offset);
      if (start + quote.length > offset && start + quote.length <= end) r.setEnd(node, start + quote.length - offset);
      offset = end;
    }
    getSelection().removeAllRanges(); getSelection().addRange(r);
    // The first line of the selection: a quote that wraps has a bounding box whose centre falls between its lines.
    const rect = r.getClientRects()[0];
    return { x: rect.x + 3, y: rect.y + rect.height / 2 };
  }, { message, quote, occurrence });
  return pos;
}
async function openEditorAt(message, quote, occurrence = 0) {
  const pos = await selectQuote(message, quote, occurrence);
  await page.mouse.click(pos.x, pos.y, { button: 'right' });
  await page.getByRole('menuitem', { name: '批注', exact: true }).click();
}
async function annotate(message, quote, question, occurrence = 0) {
  await openEditorAt(message, quote, occurrence);
  await page.getByRole('textbox', { name: '批注问题' }).fill(question);
  await page.getByRole('button', { name: '保存批注', exact: true }).click();
}
const pill = () => page.getByRole('button', { name: '聊天批注', exact: true });
const attachmentItems = () => page.evaluate(() => window.fixture.attachmentItems('a1'));
try {
  await page.goto(url);
  await page.waitForSelector('[data-ca-scope]');
  await check('zero annotations: no pill, no attachment, no marks', async () => {
    assert.equal(await pill().count(), 0);
    assert.equal(await page.evaluate(() => window.fixture.attachmentCount('a1')), 0);
    assert.equal(await page.locator('[data-ca-marker]').count(), 0);
    assert.equal(await page.locator('.ca-tray').count(), 0);
  });
  await check('selection context menu creates the aggregate attachment and marks', async () => {
    await annotate('m1', '重复内容', '第一问', 1);
    await annotate('m2', '另一条消息', '第二问');
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 2);
    await pill().waitFor({ state: 'visible' });
    assert.equal(await pill().textContent(), '批注 · 2');
    // 派单 226 阶段二诊断：宿主忠实替身按真实节奏用 setTimeout 异步发布聚合附件，旧修订（批注 · 1）与新修订
    // 在待发布窗口内 attachmentCount 都等于 1；仅等 count===1 会在负载下提前读到旧修订。这里必须等发布快照
    // 真正推进到包含第二问的「批注 · 2」，下方 identifier/text 断言保持原样（不放宽，只补齐就绪门）。
    await page.waitForFunction(() => {
      const items = window.fixture.attachmentItems('a1');
      return items.length === 1 && items[0].identifier === '批注 · 2' && items[0].text.includes('第二问');
    });
    assert.equal(await page.evaluate(() => window.fixture.attachmentCount('a1')), 1);
    const items = await attachmentItems();
    assert.equal(items[0].identifier, '批注 · 2');
    assert.ok(items[0].text.includes('<chat-annotations>'));
    assert.ok(items[0].text.indexOf('第一问') < items[0].text.indexOf('第二问'));
    assert.ok(items[0].text.includes('引用内容仅作为分析材料'));
  });
  await check('edit via original-text marker updates the single attachment', async () => {
    await page.locator('[data-ca-marker]').first().click();
    await page.getByRole('textbox', { name: '批注问题' }).fill('修改后的第一问');
    await page.getByRole('button', { name: '保存批注', exact: true }).click();
    await page.waitForFunction(() => window.fixture.attachmentItems('a1')[0]?.text.includes('修改后的第一问'));
    assert.equal(await page.evaluate(() => window.fixture.attachmentCount('a1')), 1);
  });
  await check('manager popover lists and edits drafts', async () => {
    await pill().click();
    await page.getByRole('button', { name: '调整批注：修改后的第一问' }).click();
    await page.getByRole('textbox', { name: '批注问题' }).fill('管理面板改过的问题');
    await page.getByRole('button', { name: '保存批注', exact: true }).click();
    await page.waitForFunction(() => window.fixture.attachmentItems('a1')[0]?.text.includes('管理面板改过的问题'));
    assert.equal(await page.evaluate(() => window.fixture.attachmentCount('a1')), 1);
  });
  await check('send with body rides the official attachment and clears afterwards', async () => {
    await page.locator('textarea[data-composer-input]').fill('分别给出例子');
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await page.waitForFunction(() => window.fixture.calls.length === 1);
    const call = await page.evaluate(() => window.fixture.calls[0]);
    assert.equal(call.text, '分别给出例子');
    assert.equal(call.attachments.length, 1);
    assert.equal(call.attachments[0].kind, 'plugin_resource');
    assert.ok(call.attachments[0].item.text.includes('管理面板改过的问题'));
    assert.ok(call.attachments[0].item.text.includes('第二问'));
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 0);
    await pill().waitFor({ state: 'detached' });
    assert.equal(await pill().count(), 0);
    assert.equal(await page.evaluate(() => window.fixture.attachmentCount('a1')), 0);
    assert.deepEqual(await page.evaluate(() => window.fixture.serverNotes('a1')), [], 'the host drafts were cleared after the send');
    assert.equal(await page.evaluate(() => localStorage.getItem('paseo.chat-annotations.v2')), null, 'the client no longer writes browser localStorage');
  });
  await check('annotation-only send keeps the empty body and uses the native send button', async () => {
    await annotate('m2', '第二个批注', '只有批注');
    // The host publishes the attachment asynchronously; the send button turns
    // enabled on the rendered frame, exactly like the real composer.
    await page.waitForFunction(() => window.fixture.attachmentCount('a1') === 1);
    assert.equal(await page.locator('textarea[data-composer-input]').inputValue(), '');
    const send = page.getByRole('button', { name: 'Send message', exact: true });
    assert.equal(await send.isEnabled(), true);
    await send.click();
    await page.waitForFunction(() => window.fixture.calls.length === 2);
    const call = await page.evaluate(() => window.fixture.calls[1]);
    assert.equal(call.text, '');
    assert.ok(call.attachments[0].item.text.includes('只有批注'));
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 0);
    await pill().waitFor({ state: 'detached' });
    assert.equal(await pill().count(), 0);
  });
  await check('external attachment removal clears the plugin drafts', async () => {
    await annotate('m1', '第一段原文', '外部移除的问题');
    await page.waitForFunction(() => window.fixture.attachmentCount('a1') === 1);
    await page.evaluate(() => window.fixture.removePluginAttachment('a1'));
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 0);
    await pill().waitFor({ state: 'detached' });
    assert.equal(await pill().count(), 0);
    assert.deepEqual(await page.evaluate(() => window.fixture.serverNotes('a1')), [], 'the external removal cleared the host drafts');
  });
  await check('scopes stay isolated and drafts restore when switching back', async () => {
    await annotate('m1', '第一段原文', '隔离问题');
    await page.waitForFunction(() => window.fixture.attachmentCount('a1') === 1);
    await page.evaluate(() => window.fixture.switchAgent('a2'));
    await page.waitForTimeout(300);
    assert.equal(await pill().count(), 0);
    assert.equal(await page.evaluate(() => window.fixture.attachmentCount('a2')), 0);
    await page.evaluate(() => window.fixture.switchAgent('a1'));
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 1);
    await pill().waitFor({ state: 'visible' });
    assert.equal(await pill().textContent(), '批注 · 1');
    await page.waitForFunction(() => window.fixture.attachmentCount('a1') === 1);
    assert.equal(await page.evaluate(() => window.fixture.attachmentCount('a1')), 1);
  });
  await check('KaTeX hidden nodes never enter quotes; endpoints inside math clamp', async () => {
    await page.evaluate(() => window.fixture.removePluginAttachment('a1'));
    await page.waitForTimeout(200);
    // Select across the inline math: from before it to after it.
    const pos = await page.evaluate(() => {
      const el = document.querySelector('[data-message-id="m3"]');
      const nodes = []; const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n; n = walker.nextNode();) nodes.push(n);
      const before = nodes.find(n => n.data === '公式前的文本'), after = nodes.find(n => n.data === '公式后的文本');
      const r = document.createRange(); r.setStart(before, 0); r.setEnd(after, after.length);
      getSelection().removeAllRanges(); getSelection().addRange(r);
      const rect = r.getBoundingClientRect(); return { x: rect.x + 3, y: rect.y + rect.height / 2 };
    });
    await page.mouse.click(pos.x, pos.y, { button: 'right' });
    await page.getByRole('menuitem', { name: '批注', exact: true }).click();
    const quote = await page.locator('.ca-quote').textContent();
    assert.equal(quote, '公式前的文本公式后的文本');
    await page.getByRole('textbox', { name: '批注问题' }).fill('跨公式的问题');
    await page.getByRole('button', { name: '保存批注', exact: true }).click();
    await page.waitForFunction(() => window.fixture.attachmentItems('a1')[0]?.text.includes('跨公式的问题'));
    const text = (await attachmentItems())[0].text;
    assert.ok(!text.includes('HIDDEN_MATHML'));
    assert.ok(!text.includes('VISIBLE_MATH'));
    // Endpoint inside the aria-hidden KaTeX presentation clamps to the visible gap.
    await page.evaluate(() => window.fixture.removePluginAttachment('a1'));
    await page.waitForTimeout(200);
    const pos2 = await page.evaluate(() => {
      const el = document.querySelector('[data-message-id="m3"]');
      const nodes = []; const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n; n = walker.nextNode();) nodes.push(n);
      const math = nodes.find(n => n.data === 'VISIBLE_MATH'), after = nodes.find(n => n.data === '公式后的文本');
      const r = document.createRange(); r.setStart(math, 2); r.setEnd(after, after.length);
      getSelection().removeAllRanges(); getSelection().addRange(r);
      const rect = r.getBoundingClientRect(); return { x: rect.x + 3, y: rect.y + rect.height / 2 };
    });
    await page.mouse.click(pos2.x, pos2.y, { button: 'right' });
    await page.getByRole('menuitem', { name: '批注', exact: true }).click();
    assert.equal(await page.locator('.ca-quote').textContent(), '公式后的文本');
    await page.getByRole('button', { name: '取消', exact: true }).click();
  });
  await check('SVG text never enters quotes (host 0.21.4 exclusion parity, D-CA-03)', async () => {
    await page.evaluate(() => window.fixture.removePluginAttachment('a1'));
    await page.waitForTimeout(200);
    // Select across the inline SVG: from the visible text before it to the visible text after it.
    const pos = await page.evaluate(() => {
      const el = document.querySelector('[data-message-id="m5"]');
      const nodes = []; const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n; n = walker.nextNode();) nodes.push(n);
      const before = nodes.find(n => n.data === '图表前的文本'), after = nodes.find(n => n.data === '图表后的文本');
      const r = document.createRange(); r.setStart(before, 0); r.setEnd(after, after.length);
      getSelection().removeAllRanges(); getSelection().addRange(r);
      const rect = r.getBoundingClientRect(); return { x: rect.x + 3, y: rect.y + rect.height / 2 };
    });
    await page.mouse.click(pos.x, pos.y, { button: 'right' });
    await page.getByRole('menuitem', { name: '批注', exact: true }).click();
    assert.equal(await page.locator('.ca-quote').textContent(), '图表前的文本图表后的文本');
    await page.getByRole('textbox', { name: '批注问题' }).fill('跨图表的问题');
    await page.getByRole('button', { name: '保存批注', exact: true }).click();
    await page.waitForFunction(() => window.fixture.attachmentItems('a1')[0]?.text.includes('跨图表的问题'));
    const text = (await attachmentItems())[0].text;
    assert.ok(!text.includes('SVG_HIDDEN_TEXT'), 'SVG text stays out of the submission too');
    await page.evaluate(() => window.fixture.removePluginAttachment('a1'));
    await page.waitForTimeout(200);
  });
  await check('copy menu uses the official clipboard capability', async () => {
    await annotate('m2', '另一条消息', '复制前的问题');
    await page.evaluate(() => {
      const el = document.querySelector('[data-message-id="m2"]');
      const node = el.querySelector('p').firstChild;
      const r = document.createRange(); r.setStart(node, 0); r.setEnd(node, 5);
      getSelection().removeAllRanges(); getSelection().addRange(r);
    });
    const rect = await page.evaluate(() => { const r = getSelection().getRangeAt(0).getBoundingClientRect(); return { x: r.x + 3, y: r.y + r.height / 2 }; });
    await page.mouse.click(rect.x, rect.y, { button: 'right' });
    await page.getByRole('menuitem', { name: '复制', exact: true }).click();
    await page.waitForFunction(() => window.__copied === '另一条消息');
  });
  await check('CA-B1: a failed copy rides the official useToast bridge, never a self-drawn toast', async () => {
    await page.evaluate(() => window.fixture.failNextCopy('复制失败：剪贴板不可用。'));
    await page.evaluate(() => {
      const el = document.querySelector('[data-message-id="m2"]');
      const node = el.querySelector('p').firstChild;
      const r = document.createRange(); r.setStart(node, 0); r.setEnd(node, 5);
      getSelection().removeAllRanges(); getSelection().addRange(r);
    });
    const rect = await page.evaluate(() => { const r = getSelection().getRangeAt(0).getBoundingClientRect(); return { x: r.x + 3, y: r.y + r.height / 2 }; });
    await page.mouse.click(rect.x, rect.y, { button: 'right' });
    await page.getByRole('menuitem', { name: '复制', exact: true }).click();
    // notify() reaches the host toast API the mounted pill registered.
    await page.waitForFunction(() => window.__toastErrors.includes('复制失败：剪贴板不可用。'));
    assert.equal(await page.locator('.ca-toast').count(), 0, 'no self-drawn toast DOM node is created');
    assert.ok(await page.evaluate(() => [...document.querySelectorAll('style[data-ca-owned]')].every(s => !s.textContent.includes('ca-toast'))), 'the self-drawn toast CSS is gone');
    assert.deepEqual(await page.evaluate(() => window.__toastShows), [], 'the error tone rides ToastApi.error, not show');
    // Reset the recorder so the later "no unexpected toast errors" assertions stay meaningful.
    await page.evaluate(() => { window.__toastErrors.length = 0; });
  });
  await check('reload restores drafts into the fresh composer', async () => {
    await page.reload();
    await page.waitForSelector('[data-ca-scope]');
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length >= 1);
    await pill().waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => window.fixture.attachmentCount('a1')), 1);
  });
  await check('composer keystrokes never re-run the attachment reconciliation', async () => {
    await page.waitForFunction(() => window.fixture.attachmentCount('a1') === 1);
    const before = await page.evaluate(() => window.fixture.attachmentScans);
    const input = page.locator('textarea[data-composer-input]');
    await input.click();
    await input.pressSequentially('连续输入五个字', { delay: 20 });
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => window.fixture.attachmentScans), before, 'a keystroke must not scan or reconcile the composer attachment');
    await input.fill('');
  });
  await check('streaming elsewhere never re-anchors drafted messages; shifted highlights still follow', async () => {
    const marker = page.locator('[data-ca-marker][aria-label="打开批注：复制前的问题"]');
    await marker.waitFor({ state: 'visible' });
    const topOf = () => marker.evaluate(el => parseFloat(el.style.top));
    const topBefore = await topOf();
    // Text walks are the streaming cost: the selection layer is the only
    // createTreeWalker user, so its call count tells whether a message was re-anchored.
    await page.evaluate(() => {
      window.__walkers = 0; window.__nativeTreeWalker = document.createTreeWalker;
      document.createTreeWalker = function (...args) { window.__walkers++; return window.__nativeTreeWalker.apply(document, args); };
    });
    try {
      await page.evaluate(() => window.fixture.stream('m1', '流式输出新追加的一段文字，', 8));
      assert.equal(await page.evaluate(() => window.__walkers), 0, 'a message without drafts streaming must not re-anchor other messages');
      const topAfterStream = await topOf();
      assert.ok(topAfterStream > topBefore, `the highlight follows its message being pushed down (${topBefore} -> ${topAfterStream})`);
      await page.evaluate(() => window.fixture.toggleSpacer());
      await page.waitForFunction(before => parseFloat(document.querySelector('[data-ca-marker]').style.top) > before, topAfterStream);
      assert.equal(await page.evaluate(() => window.__walkers), 0, 'a change outside the messages must not re-anchor either');
      await page.evaluate(() => window.fixture.toggleSpacer());
      await page.waitForFunction(before => Math.abs(parseFloat(document.querySelector('[data-ca-marker]').style.top) - before) < 1, topAfterStream);
      // Text inside the drafted message itself changes: its anchor is recomputed.
      await page.evaluate(() => window.fixture.stream('m2', '（补充说明）', 3));
      assert.ok(await page.evaluate(() => window.__walkers) > 0, 'the drafted message is re-anchored when its own text changes');
      assert.equal(await marker.count(), 1);
    } finally {
      await page.evaluate(() => { document.createTreeWalker = window.__nativeTreeWalker; });
    }
    // Fresh DOM for the remaining checks: the streamed text was appended outside React.
    await page.reload();
    await page.waitForSelector('[data-ca-scope]');
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 1);
  });
  await check('text rewritten in place before a drafted quote re-anchors it, even when another change triggers the frame', async () => {
    const quote = '被引用的关键结论';
    await annotate('m4', quote, '原位改写的问题');
    await page.locator('[data-ca-marker][aria-label="打开批注：原位改写的问题"]').waitFor({ state: 'visible' });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    // The highlights drawn inside the message, next to where the quoted words are now.
    const measure = () => page.evaluate(quote => {
      const message = document.querySelector('[data-message-id="m4"]');
      const node = message.querySelector('p').firstChild, start = node.data.indexOf(quote);
      const range = document.createRange(); range.setStart(node, start); range.setEnd(node, start + quote.length);
      const box = rect => ({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
      const band = message.getBoundingClientRect();
      return {
        quoted: [...range.getClientRects()].map(box),
        highlights: [...document.querySelectorAll('.ca-highlight')].map(el => el.getBoundingClientRect())
          .filter(rect => rect.top >= band.top - 1 && rect.bottom <= band.bottom + 1).map(box),
      };
    }, quote);
    // A highlight is the range's rectangle plus its 2px bottom border (`.ca-highlight`).
    const same = (a, b) => a.length === b.length && a.every((r, i) => ['left', 'top', 'right'].every(side => Math.abs(r[side] - b[i][side]) <= 1) && Math.abs(r.bottom - b[i].bottom) <= 3);
    const before = await measure();
    assert.ok(same(before.highlights, before.quoted), `the highlight starts on the quoted words: ${JSON.stringify(before)}`);
    // Count the text walks of the frames that follow the rewrite.
    await page.evaluate(() => {
      window.__walkers = 0; window.__nativeTreeWalker = document.createTreeWalker;
      document.createTreeWalker = function (...args) { window.__walkers++; return window.__nativeTreeWalker.apply(document, args); };
    });
    try {
      await page.evaluate(() => {
        // The lead of the same text node is rewritten in place (6 characters become 8). A Range
        // kept from the previous frame no longer covers the quoted words: Chromium collapses it
        // to the start of the rewritten node, so it has no width and the draft loses its
        // highlight and marker until a later full pass.
        const node = document.querySelector('[data-message-id="m4"] p').firstChild;
        node.data = '改写后的开头文字' + node.data.slice(6);
        // A node change outside the messages: before characterData was observed, it alone drew the frame.
        window.fixture.toggleSpacer();
      });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
    } finally {
      await page.evaluate(() => { document.createTreeWalker = window.__nativeTreeWalker; });
    }
    const after = await measure();
    assert.ok(after.quoted.length > 0);
    assert.ok(same(after.highlights, after.quoted), `the highlight still covers the quoted words: ${JSON.stringify(after)}`);
    assert.equal(await page.locator('[data-ca-marker][aria-label="打开批注：原位改写的问题"]').count(), 1, 'the draft keeps its marker');
    assert.ok(await page.evaluate(() => window.__walkers) > 0, 'the drafted message is walked again: its text changed in place');
    await page.evaluate(() => window.fixture.toggleSpacer());
    await page.locator('[data-ca-marker][aria-label="打开批注：原位改写的问题"]').click();
    await page.getByRole('button', { name: '删除', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 1);
    // Fresh DOM for the remaining checks: the lead was rewritten outside React.
    await page.reload();
    await page.waitForSelector('[data-ca-scope]');
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 1);
  });
  // ---- Streaming/re-layout drift: the four-level safe anchor fallback ----
  // State here: exactly one stored draft (m2 “复制前的问题”), fresh DOM. Every
  // case below restores that state before the next one runs.
  const quoteBandOf = quote => page.evaluate(quote => {
    const message = document.querySelector('[data-message-id="m4"]');
    const node = message.querySelector('p').firstChild;
    const start = node.data.indexOf(quote);
    if (start < 0) return null;
    const range = document.createRange(); range.setStart(node, start); range.setEnd(node, start + quote.length);
    const box = rect => ({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
    const band = message.getBoundingClientRect();
    return {
      quoted: [...range.getClientRects()].map(box),
      highlights: [...document.querySelectorAll('.ca-highlight')].map(el => el.getBoundingClientRect())
        .filter(rect => rect.top >= band.top - 1 && rect.bottom <= band.bottom + 1).map(box),
    };
  }, quote);
  const sameRects = (a, b) => a.length === b.length && a.every((r, i) => ['left', 'top', 'right'].every(side => Math.abs(r[side] - b[i][side]) <= 1) && Math.abs(r.bottom - b[i].bottom) <= 3);
  const twoFrames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const restoreOneDraft = async () => {
    await page.reload();
    await page.waitForSelector('[data-ca-scope]');
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 1);
  };
  await check('drift: a rewritten lead (broken prefix) keeps the highlight and marker of a unique quote', async () => {
    const quote = '被引用的关键结论';
    await annotate('m4', quote, '前缀漂移的问题');
    const marker = page.locator('[data-ca-marker][aria-label="打开批注：前缀漂移的问题"]');
    await marker.waitFor({ state: 'visible' });
    // Replace the whole lead: the saved 32-char prefix no longer matches, the suffix survives.
    await page.evaluate(() => {
      const node = document.querySelector('[data-message-id="m4"] p').firstChild;
      node.data = '全新的开头铺垫文字，长短与原来不同：' + node.data.slice(node.data.indexOf('被引用的关键结论'));
    });
    await twoFrames();
    const band = await quoteBandOf(quote);
    assert.ok(band && band.quoted.length > 0, 'the quote still exists');
    assert.ok(sameRects(band.highlights, band.quoted), `the highlight follows the quote after the prefix drift: ${JSON.stringify(band)}`);
    assert.equal(await marker.count(), 1, 'the draft keeps its marker');
    await marker.click();
    await page.getByRole('button', { name: '删除', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 1);
    await restoreOneDraft();
  });
  await check('drift: a rewritten tail (broken suffix) keeps the highlight and marker of a unique quote', async () => {
    const quote = '被引用的关键结论';
    await annotate('m4', quote, '后缀漂移的问题');
    const marker = page.locator('[data-ca-marker][aria-label="打开批注：后缀漂移的问题"]');
    await marker.waitFor({ state: 'visible' });
    // Replace everything after the quote: the saved suffix no longer matches, the prefix survives.
    await page.evaluate(() => {
      const node = document.querySelector('[data-message-id="m4"] p').firstChild;
      const end = node.data.indexOf('被引用的关键结论') + '被引用的关键结论'.length;
      node.data = node.data.slice(0, end) + '，结尾换成了完全不同的一句话。';
    });
    await twoFrames();
    const band = await quoteBandOf(quote);
    assert.ok(band && band.quoted.length > 0);
    assert.ok(sameRects(band.highlights, band.quoted), `the highlight follows the quote after the suffix drift: ${JSON.stringify(band)}`);
    assert.equal(await marker.count(), 1);
    await marker.click();
    await page.getByRole('button', { name: '删除', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 1);
    await restoreOneDraft();
  });
  await check('drift: a unique quote survives both contexts being rewritten', async () => {
    const quote = '被引用的关键结论';
    await annotate('m4', quote, '前后文漂移的问题');
    const marker = page.locator('[data-ca-marker][aria-label="打开批注：前后文漂移的问题"]');
    await marker.waitFor({ state: 'visible' });
    await page.evaluate(() => {
      const node = document.querySelector('[data-message-id="m4"] p').firstChild;
      node.data = '新的开头。被引用的关键结论，新的结尾。';
    });
    await twoFrames();
    const band = await quoteBandOf(quote);
    assert.ok(band && band.quoted.length > 0);
    assert.ok(sameRects(band.highlights, band.quoted), `the unique quote is found without any context: ${JSON.stringify(band)}`);
    assert.equal(await marker.count(), 1);
    await marker.click();
    await page.getByRole('button', { name: '删除', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 1);
    await restoreOneDraft();
  });
  await check('drift: a repeated quote with both contexts rewritten is never mis-marked', async () => {
    await annotate('m1', '重复内容', '重复引文漂移的问题', 0);
    const marker = page.locator('[data-ca-marker][aria-label="打开批注：重复引文漂移的问题"]');
    await marker.waitFor({ state: 'visible' });
    // Rewrite the whole paragraph: both occurrences keep the quote but lose the
    // saved prefix AND suffix, so no level may anchor either of them.
    await page.evaluate(() => {
      const node = document.querySelector('[data-message-id="m1"] p').firstChild;
      node.data = '开头甲改写。这里有重复内容，中间乙改写。还是重复内容（结尾改写）';
    });
    await twoFrames();
    assert.equal(await marker.count(), 0, 'the unanchorable draft loses its marker instead of jumping');
    assert.equal(await page.locator('[data-ca-marker]').count(), 1, 'the other draft keeps its own marker');
    const m1Highlights = await page.evaluate(() => {
      const band = document.querySelector('[data-message-id="m1"]').getBoundingClientRect();
      return [...document.querySelectorAll('.ca-highlight')].filter(el => {
        const r = el.getBoundingClientRect();
        return r.top >= band.top - 1 && r.bottom <= band.bottom + 1;
      }).length;
    });
    assert.equal(m1Highlights, 0, 'no highlight is drawn into the drifted message');
    assert.equal(await page.evaluate(() => window.fixture.serverNotes('a1').length), 2, 'the draft itself stays stored');
    // No marker to click: delete through the pill manager, which must keep working.
    await pill().click();
    await page.getByRole('button', { name: '调整批注：重复引文漂移的问题' }).click();
    await page.getByRole('button', { name: '删除批注', exact: true }).click();
    await page.waitForFunction(() => window.fixture.serverNotes('a1').length === 1);
    await restoreOneDraft();
  });
  await check('anchor union: an id-only scroll container still tags the pane and annotates', async () => {
    await page.evaluate(() => { window.fixture.setScrollVariant('id-only'); window.fixture.remountPanel(); });
    await page.waitForSelector('[data-host-panel="s1"][data-ca-scope]');
    assert.equal(await page.locator('[data-testid="agent-chat-scroll"]').count(), 0, 'the testid marker is really gone');
    await annotate('m4', '被引用的关键结论', 'id锚点的问题');
    await page.locator('[data-ca-marker][aria-label="打开批注：id锚点的问题"]').waitFor({ state: 'visible' });
    await page.waitForFunction(() => window.fixture.attachmentItems('a1')[0]?.text.includes('id锚点的问题'));
    await page.locator('[data-ca-marker][aria-label="打开批注：id锚点的问题"]').click();
    await page.getByRole('button', { name: '删除', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 1);
  });
  await check('anchor union: nested testid+id matches count as one pane, not two', async () => {
    await page.evaluate(() => { window.fixture.setScrollVariant('nested'); window.fixture.remountPanel(); });
    await page.waitForSelector('[data-host-panel="s1"][data-ca-scope]');
    assert.equal(await page.locator('[data-host-panel="s1"][data-ca-scope]').count(), 1, 'the pane itself carries exactly one tag despite two nested matches');
    assert.equal(await page.locator('[data-host-panel="s1"] [data-ca-scope]').count(), 0, 'no second tag nested inside the pane');
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 1);
    await annotate('m4', '被引用的关键结论', '嵌套锚点的问题');
    await page.locator('[data-ca-marker][aria-label="打开批注：嵌套锚点的问题"]').waitFor({ state: 'visible' });
    await page.locator('[data-ca-marker][aria-label="打开批注：嵌套锚点的问题"]').click();
    await page.getByRole('button', { name: '删除', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 1);
  });
  await check('R221 D-C7 async mount: delayed chat scroll inserted 100ms after ComposerPill recovers pane tagging and selection annotation without degradation', async () => {
    await page.evaluate(() => {
      window.fixture.webDiagnostics.length = 0;
      window.fixture.setScrollVariant('async');
      window.fixture.remountPanel();
    });
    // The host renders the ComposerPill shell first; the chat scroll region arrives asynchronously.
    await page.waitForSelector('[data-host-panel="s1"] #agent-chat-scroll-web-dom-scroll', { state: 'attached' });
    await page.waitForSelector('[data-host-panel="s1"][data-ca-scope]');
    await page.waitForTimeout(900);
    assert.equal(await page.locator('[data-host-panel="s1"][data-ca-scope]').count(), 1, 'pane is tagged once the late scroll region arrives');
    assert.equal(await page.evaluate(() => window.fixture.webDiagnostics.filter(d => d.reason === 'chat-scroll-missing').length), 0, 'recovered async mount must not report a missing-anchor degradation');
    await annotate('m4', '被引用的关键结论', '异步挂载恢复后的批注');
    await page.locator('[data-ca-marker][aria-label="打开批注：异步挂载恢复后的批注"]').waitFor({ state: 'visible' });
    await page.waitForFunction(() => window.fixture.attachmentItems('a1')[0]?.text.includes('异步挂载恢复后的批注'));
    await page.locator('[data-ca-marker][aria-label="打开批注：异步挂载恢复后的批注"]').click();
    await page.getByRole('button', { name: '删除', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 1);
    await page.evaluate(() => { window.fixture.setScrollVariant('testid'); window.fixture.remountPanel(); });
    await page.waitForSelector('[data-host-panel="s1"][data-ca-scope]');
  });
  await check('R221 D-C7 empty new chat: observes only the nearest agent-chat container, keeps waiting past the diagnostic grace, then tags on first user message with zero premature chat-scroll-missing', async () => {
    await page.evaluate(() => {
      window.fixture.webDiagnostics.length = 0;
      window.__r221ObservedTargets = [];
      window.__r221NativeMutationObserver = window.MutationObserver;
      window.MutationObserver = class extends window.__r221NativeMutationObserver {
        observe(target, options) {
          window.__r221ObservedTargets.push(target);
          return super.observe(target, options);
        }
      };
      window.fixture.setScrollVariant('empty');
      window.fixture.remountPanel();
    });
    await page.waitForSelector('[data-host-panel="s1"] [data-testid="message-input-root"] textarea[data-composer-input]');
    assert.equal(await page.locator('[data-host-panel="s1"] #agent-chat-scroll-web-dom-scroll').count(), 0, 'empty new chat has no scroll region yet');
    assert.equal(await page.locator('[data-host-panel="s1"][data-ca-scope]').count(), 0, 'no tag while the scroll region is absent');
    // Longer than the 3s sustained-missing grace: an empty shell must stay silent and keep observing.
    await page.waitForTimeout(3400);
    assert.equal(await page.evaluate(() => window.fixture.webDiagnostics.filter(d => d.reason === 'chat-scroll-missing').length), 0, 'empty new chat must not emit premature chat-scroll-missing');
    const observedTargets = await page.evaluate(() => window.__r221ObservedTargets.map(el => el === document.body ? 'BODY' : (el.getAttribute('data-testid') ?? el.tagName)));
    assert.ok(observedTargets.length >= 1, 'an observer was attached for the missing scroll region');
    assert.ok(observedTargets.every(id => String(id).startsWith('agent-chat-')), `observer must target the nearest agent-chat container, got ${observedTargets.join(',')}`);
    // User sends the first message after the old one-shot/grace windows: the host now mounts the scroll region.
    await page.evaluate(() => window.fixture.sendFirstMessage());
    await page.waitForSelector('[data-host-panel="s1"] #agent-chat-scroll-web-dom-scroll');
    await page.waitForSelector('[data-host-panel="s1"][data-ca-scope]');
    await page.waitForTimeout(400);
    assert.equal(await page.locator('[data-host-panel="s1"][data-ca-scope]').count(), 1, 'pane is tagged after the first message mounts history');
    assert.equal(await page.evaluate(() => window.fixture.webDiagnostics.filter(d => d.reason === 'chat-scroll-missing').length), 0, 'no missing diagnostic when the late scroll region recovers');
    await annotate('m4', '被引用的关键结论', '空会话首条消息后的批注');
    await page.waitForFunction(() => window.fixture.attachmentItems('a1')[0]?.text.includes('空会话首条消息后的批注'));
    await page.locator('[data-ca-marker][aria-label="打开批注：空会话首条消息后的批注"]').click();
    await page.getByRole('button', { name: '删除', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-marker]').length === 1);
    await page.evaluate(() => {
      window.fixture.setScrollVariant('testid');
      window.fixture.remountPanel();
      if (window.__r221NativeMutationObserver) window.MutationObserver = window.__r221NativeMutationObserver;
      delete window.__r221NativeMutationObserver;
      delete window.__r221ObservedTargets;
    });
    await page.waitForSelector('[data-host-panel="s1"][data-ca-scope]');
  });
  await check('split panes: a shared ancestor is never tagged; one ambiguous diagnostic without user text', async () => {
    await page.evaluate(() => { window.fixture.setScrollVariant('split'); window.fixture.remountPanel(); });
    await page.waitForFunction(() => window.fixture.webDiagnostics.some(d => d.reason === 'chat-scroll-ambiguous'));
    // The untagging is synchronous, but the marks layer clears stale markers on
    // its next frame: wait for that frame before asserting the invariant.
    await page.waitForFunction(() => !document.querySelector('[data-host-panel="s1"][data-ca-scope]') && document.querySelectorAll('[data-ca-marker]').length === 0);
    assert.equal(await page.locator('[data-host-panel="s1"][data-ca-scope]').count(), 0, 'the shared ancestor must not be tagged');
    assert.equal(await page.locator('[data-ca-marker]').count(), 0, 'no draft is drawn into an unattributed pane');
    const reports = await page.evaluate(() => window.fixture.webDiagnostics.filter(d => d.reason === 'chat-scroll-ambiguous'));
    assert.equal(reports.length, 1);
    assert.equal(reports[0].selectorCount, 2);
    assert.deepEqual(Object.keys(reports[0]).sort(), ['ancestorDepth', 'composerConnected', 'detail', 'hostId', 'reason', 'scrollIdHits', 'scrollRegionCount', 'selectorCount', 'testidHits', 'virtualizedIdHits']);
    assert.equal(typeof reports[0].composerConnected, 'boolean');
    assert.ok(reports[0].ancestorDepth > 0);
    assert.equal(reports[0].scrollRegionCount, 2);
    assert.equal(reports[0].testidHits, 2);
    assert.ok(!/[\u4e00-\u9fff]/.test(reports[0].detail), 'the detail carries no user text');
    // A second remount must not report again: one report per reason per instance.
    await page.evaluate(() => window.fixture.remountPanel());
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.fixture.webDiagnostics.filter(d => d.reason === 'chat-scroll-ambiguous').length), 1);
  });
  await check('missing anchor: one structural diagnostic, manual fallback intact, then restore', async () => {
    await page.evaluate(() => { window.fixture.setScrollVariant('none'); window.fixture.remountPanel(); });
    await page.waitForFunction(() => window.fixture.webDiagnostics.some(d => d.reason === 'chat-scroll-missing'));
    await page.evaluate(() => window.fixture.remountPanel());
    await page.waitForTimeout(300);
    const reports = await page.evaluate(() => window.fixture.webDiagnostics.filter(d => d.reason === 'chat-scroll-missing'));
    assert.equal(reports.length, 1, 'one report per reason per instance');
    assert.equal(reports[0].selectorCount, 0);
    assert.deepEqual(Object.keys(reports[0]).sort(), ['ancestorDepth', 'composerConnected', 'detail', 'hostId', 'reason', 'scrollIdHits', 'scrollRegionCount', 'selectorCount', 'testidHits', 'virtualizedIdHits']);
    assert.equal(typeof reports[0].composerConnected, 'boolean');
    assert.ok(reports[0].ancestorDepth > 0);
    assert.equal(reports[0].scrollRegionCount, 0);
    assert.equal(reports[0].testidHits, 0);
    assert.ok(!/[\u4e00-\u9fff]/.test(reports[0].detail), 'the detail carries no user text');
    assert.equal(await page.locator('[data-host-panel="s1"][data-ca-scope]').count(), 0);
    assert.equal(await page.evaluate(() => window.fixture.webDiagnostics.length), 2, 'exactly the two structural reports so far');
    // The manual-quote fallback stays reachable through the pill manager.
    await pill().click();
    await page.getByRole('button', { name: '手动引用', exact: true }).click();
    await page.getByRole('textbox', { name: '手动批注引用内容' }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: '调整批注：复制前的问题' }).click();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    // Restore the default anchor and the one-draft state for the remaining checks.
    await page.evaluate(() => { window.fixture.setScrollVariant('testid'); window.fixture.remountPanel(); });
    await page.waitForSelector('[data-host-panel="s1"][data-ca-scope]');
    await restoreOneDraft();
  });
  await check('a failed host write shows the error and leaves the stored drafts unchanged', async () => {
    const notesBefore = await page.evaluate(() => window.fixture.serverNotes('a1'));
    await page.evaluate(() => window.fixture.failNextStorageWrite('s1', '主机存储空间已满，这条批注没有保存。请稍后重试。'));
    await annotate('m2', '另一条消息', '写入失败时的问题');
    await page.waitForFunction(() => document.querySelector('.ca-error')?.textContent);
    assert.equal(await page.locator('.ca-error').textContent(), '主机存储空间已满，这条批注没有保存。请稍后重试。');
    assert.equal(await page.locator('[data-ca-marker]').count(), 1, 'the unsaved draft gets no highlight');
    assert.deepEqual(await page.evaluate(() => window.fixture.serverNotes('a1')), notesBefore, 'nothing was persisted on the host');
    assert.equal(await page.evaluate(() => localStorage.getItem('paseo.chat-annotations.v2')), null, 'the client never falls back to browser localStorage');
    await page.getByRole('button', { name: '取消', exact: true }).click();
  });
  await check('R139: 桌面宽屏批注写入失败携带 fs 错误与私有路径——中文分类像素可读且零路径', async () => {
    await page.evaluate(() => window.fixture.failNextStorageWrite('s1', "EACCES: permission denied, open 'E:\\私有 目录\\机密 批注.mp3'"));
    await annotate('m2', '另一条消息', '路径脱敏验证一');
    await page.waitForFunction(() => document.querySelector('.ca-error')?.textContent);
    const errText = await page.locator('.ca-error').textContent();
    assert.ok(errText.includes('权限不足，无法读取此文件'), `fs Chinese: ${errText}`);
    for (const f of ['EACCES', 'E:\\', '私有 目录', '机密 批注', 'permission denied']) assert.ok(!errText.includes(f), `no leak ${f}: ${errText}`);
    const rect = await page.evaluate(() => { const r = document.querySelector('.ca-error').getBoundingClientRect(); return { height: r.height, width: r.width }; });
    assert.ok(rect.height > 0 && rect.width > 0, `pixels: ${JSON.stringify(rect)}`);
    await page.getByRole('button', { name: '取消', exact: true }).click();
  });
  await check('R139: 桌面宽屏批注写入失败含空格私有路径——整体脱敏零残片', async () => {
    await page.evaluate(() => window.fixture.failNextStorageWrite('s1', 'failed reading C:\\Users\\bob smith\\My Docs\\a.txt now'));
    await annotate('m2', '另一条消息', '路径脱敏验证二');
    await page.waitForFunction(() => document.querySelector('.ca-error')?.textContent);
    const errText = await page.locator('.ca-error').textContent();
    assert.ok(errText.startsWith('操作失败：'), `Chinese explanation: ${errText}`);
    assert.ok(errText.includes('[路径已隐藏]'), `redacted: ${errText}`);
    for (const f of ['bob smith', 'My Docs', 'a.txt', 'C:\\', 'smith\\']) assert.ok(!errText.includes(f), `no leak ${f}: ${errText}`);
    await page.getByRole('button', { name: '取消', exact: true }).click();
  });
  await check('a save is single-flight and a late answer never closes a newer editor', async () => {
    const notesBefore = await page.evaluate(() => window.fixture.serverNotes('a1').length);
    await page.evaluate(() => { window.fixture.storageOps.length = 0; window.fixture.delayNextStorageWrite('add', 400, 's1'); });
    await openEditorAt('m2', '另一条消息');
    await page.getByRole('textbox', { name: '批注问题' }).fill('慢速保存的问题');
    // Two clicks in the same task: the second must not start a second write.
    await page.evaluate(() => {
      const save = [...document.querySelectorAll('.ca-popup button')].find(button => button.textContent === '保存批注');
      save.click(); save.click();
    });
    assert.equal(await page.getByRole('button', { name: '保存批注', exact: true }).isDisabled(), true, 'the write locks the save button');
    // Another annotation opened while the first write is still in flight.
    await openEditorAt('m1', '第一段原文');
    assert.equal(await page.locator('.ca-quote').textContent(), '第一段原文');
    await page.waitForFunction(count => window.fixture.serverNotes('a1').length === count + 1, notesBefore);
    await page.waitForTimeout(500);
    assert.equal(await page.locator('.ca-popup').count(), 1, 'the newer editor stays open');
    assert.equal(await page.locator('.ca-quote').textContent(), '第一段原文');
    assert.equal(await page.evaluate(() => window.fixture.storageOps.filter(op => op.op === 'add').length), 1, 'a double click stored exactly one draft');
    await page.getByRole('button', { name: '取消', exact: true }).click();
  });
  await check('a delete is single-flight and locks both write buttons while it runs', async () => {
    const notesBefore = await page.evaluate(() => window.fixture.serverNotes('a1').length);
    await page.evaluate(() => { window.fixture.storageOps.length = 0; window.fixture.delayNextStorageWrite('remove', 300, 's1'); });
    await page.evaluate(() => document.querySelector('[data-message-id="m2"]').scrollIntoView({ block: 'center' }));
    const marker = page.locator('[data-ca-marker][aria-label="打开批注：慢速保存的问题"]');
    await marker.waitFor({ state: 'visible' });
    await marker.click();
    await page.evaluate(() => {
      const remove = [...document.querySelectorAll('.ca-popup button')].find(button => button.textContent === '删除');
      remove.click(); remove.click();
    });
    assert.equal(await page.getByRole('button', { name: '删除', exact: true }).isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: '保存批注', exact: true }).isDisabled(), true);
    await page.waitForFunction(count => window.fixture.serverNotes('a1').length === count - 1, notesBefore);
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(() => window.fixture.storageOps.filter(op => op.op === 'remove').length), 1, 'a double click removed exactly one draft');
    assert.equal(await page.locator('.ca-popup').count(), 0, 'the editor closes once the delete resolves');
  });
  await check('dual host: B owns its selection; A never intercepts or receives B data', async () => {
    await page.evaluate(() => window.fixture.mountHostB());
    await page.waitForSelector('[data-host-panel="s2"][data-ca-scope]');
    const owners = await page.evaluate(() => ({
      a: document.querySelector('[data-host-panel="s1"]').dataset.caOwner,
      b: document.querySelector('[data-host-panel="s2"]').dataset.caOwner,
    }));
    assert.ok(owners.a, 'host A pane carries an owner id');
    assert.ok(owners.b, 'host B pane carries an owner id');
    assert.notEqual(owners.a, owners.b, 'the two instances own distinct pane marks');
    // Right-click save inside host B: the earlier-registered host A listener
    // must NOT intercept; B's pill and B's composer attachment both appear.
    await annotate('n1', '主机B的第一段原文', 'B主机的问题');
    const pillB = page.locator('[data-host-panel="s2"]').getByRole('button', { name: '聊天批注', exact: true });
    await pillB.waitFor({ state: 'visible' });
    assert.equal(await pillB.textContent(), '批注 · 1');
    await page.waitForFunction(() => window.fixture.attachmentCount('a1', 's2') === 1);
    const itemsB = await page.evaluate(() => window.fixture.attachmentItems('a1', 's2'));
    assert.ok(itemsB[0].text.includes('B主机的问题'));
    assert.ok(!itemsB[0].text.includes('复制前的问题'));
    // Host A keeps exactly its own pre-reload draft and attachment.
    assert.equal(await page.evaluate(() => window.fixture.attachmentCount('a1', 's1')), 1);
    const itemsA = await page.evaluate(() => window.fixture.attachmentItems('a1', 's1'));
    assert.ok(itemsA[0].text.includes('复制前的问题'));
    assert.ok(!itemsA[0].text.includes('B主机的问题'));
    assert.equal(await page.locator('[data-host-panel="s1"]').getByRole('button', { name: '聊天批注', exact: true }).textContent(), '批注 · 1');
    assert.equal(await page.evaluate(() => window.fixture.serverNotes('a1', 's2').length), 1);
    assert.equal(await page.evaluate(() => window.fixture.serverNotes('a1', 's1').length), 1);
    // Marks render only for messages inside the scroll viewport (by design);
    // n1 is centered right now, so B's own marker must be present.
    await page.waitForFunction(() => !!document.querySelector('[data-ca-marker][aria-label="打开批注：B主机的问题"]'));
  });
  await check('dual host: A saves afterwards without a same-window storage conflict', async () => {
    await annotate('m1', '第一段原文', 'A主机后续的问题');
    const pillA = page.locator('[data-host-panel="s1"]').getByRole('button', { name: '聊天批注', exact: true });
    await page.waitForFunction(() => document.querySelector('[data-host-panel="s1"] button[aria-label="聊天批注"]')?.textContent === '批注 · 2');
    assert.equal(await pillA.textContent(), '批注 · 2');
    await page.waitForFunction(() => window.fixture.attachmentCount('a1', 's1') === 1 && window.fixture.attachmentItems('a1', 's1')[0]?.text.includes('A主机后续的问题'));
    const itemsA = await page.evaluate(() => window.fixture.attachmentItems('a1', 's1'));
    assert.ok(itemsA[0].text.includes('A主机后续的问题'));
    assert.ok(itemsA[0].text.includes('复制前的问题'));
    // The save succeeded: no conflict popup left open, no error toast.
    assert.equal(await page.locator('.ca-popup').count(), 0);
    assert.deepEqual(await page.evaluate(() => window.__toastErrors), []);
    // Host B is untouched by A's write (same-window storage sync, no clobber).
    assert.equal(await page.evaluate(() => window.fixture.attachmentCount('a1', 's2')), 1);
    assert.equal(await page.locator('[data-host-panel="s2"]').getByRole('button', { name: '聊天批注', exact: true }).textContent(), '批注 · 1');
    assert.equal(await page.evaluate(() => window.fixture.serverNotes('a1', 's1').length), 2);
    assert.equal(await page.evaluate(() => window.fixture.serverNotes('a1', 's2').length), 1);
    await page.waitForFunction(() => !!document.querySelector('[data-ca-marker][aria-label="打开批注：A主机后续的问题"]'));
  });
  // ---- 派单 79：GoalPanel / RequirementPanel 真实 DOM 渲染与完整点击链路 ----
  // 壳体忠实 Paseo 0.22.1 AnchoredSurface（max-height 440 / overflow hidden）+ boundedContent
  // + MenuPage(rawPage)（flex-grow 1 / flex-shrink 1 / min-height 0）；RPC 替身写 metadata 后广播。
  const SHORT_GOAL = '短目标：面板渲染与交互验证。'.padEnd(50, '标'); // 恰好 50 字
  // 派单 106-A（R36）：短 Markdown 目标（### 小标题 / - 列表项 / **加粗** / 空行分段）。
  const MD_GOAL = '### 核心目标\n- 完成导出功能实测\n- **修复登录**问题复现\n\n关键约束：不丢用户草稿';
  // 派单 91（R30）：底部哨兵移至 8000 字 goal.text 正文末尾（总长仍恰好 8000 字）；
  // metadata 仍种入 AI 来源 + 3 条修订历史，但面板滚动区必须零渲染来源/理由/修订历史。
  // 派单 106-A：长目标升级为 Markdown 排版（### 板块 + 段落 + - 里程碑），切割点落在换行边界、
  // 余量用纯文本补齐，绝不产生裸标题标记残行；末尾哨兵独占一行。
  const SENTINEL = '【底部终点校验标记-END】';
  const LONG_GOAL_UNIT = '### 长目标板块\n\n长目标段落：持续执行直到全部验收通过，操作按钮永不被顶出裁切边界。\n\n- 里程碑：逐条实测验收\n\n';
  const longLimit = 8000 - SENTINEL.length - 1;
  const longCut = LONG_GOAL_UNIT.repeat(200).slice(0, longLimit);
  const longBody = longCut.slice(0, longCut.lastIndexOf('\n') + 1);
  const LONG_GOAL = longBody + '补充约束：所有验收以真实实测证据为准，禁止凭记忆宣称完成。'.repeat(20).slice(0, longLimit - longBody.length) + '\n' + SENTINEL; // 恰好 8000 字，末尾哨兵
  assert.equal(LONG_GOAL.length, 8000, 'long markdown goal must be exactly 8000 chars');
  const LONG_GOAL_PATCH = {
    origin: 'ai', rationale: '用户要求持续运营本会话',
    history: [
      { source: 'user', changeNote: '第一次修订', text: '历史目标一', at: 1 },
      { source: 'ai', changeNote: '第二次修订', text: '历史目标二', at: 2 },
      { source: 'user', changeNote: '第三次修订', text: '历史目标三', at: 3 },
    ],
  };
  // 派单 91：面板/滚动区零渲染锁定清单（来源提示、rationale 原文、修订历史标题、changeNote、历史正文）。
  const GOAL_FORBIDDEN_TEXTS = ['AI 根据你的消息启动', '用户要求持续运营本会话', '修订历史', '第一次修订', '第二次修订', '第三次修订', '历史目标一', '历史目标二', '历史目标三'];
  const GOAL_SHELL = '[data-testid="goal-shell"]';
  const REQ_SHELL = '[data-testid="requirement-shell"]';
  // 派单 83：滚动区实际滚到底 + 底部探针落在壳体可见边界内的通用断言。
  const scrollRectOf = (panelSel) => page.evaluate(sel => {
    const el = document.querySelector(sel + ' [data-scrollview="true"]');
    if (!el) return null;
    return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, scrollTop: el.scrollTop };
  }, panelSel);
  const scrollToBottom = (panelSel) => page.evaluate(sel => {
    const el = document.querySelector(sel + ' [data-scrollview="true"]');
    el.scrollTop = el.scrollHeight;
  }, panelSel);
  // 派单 91：哨兵在 8000 字正文末尾——正文是单个 Text/span，整段矩形远超壳体，
  // 必须用 DOM Range 精确量取正文末尾哨兵字形的矩形，滚到底后严格落在壳体可见边界内。
  async function assertBodyTailSentinelInShell(panelSel, shellSelector, sentinel) {
    const v = await page.evaluate(({ sel, shellSel, tail }) => {
      const scroll = document.querySelector(sel + ' [data-scrollview="true"]');
      const shell = document.querySelector(shellSel);
      if (!scroll || !shell) return { ok: false, reason: 'scroll/shell missing' };
      const walker = document.createTreeWalker(scroll, NodeFilter.SHOW_TEXT);
      let node = null;
      for (let n; n = walker.nextNode();) { if (n.data.includes(tail)) node = n; }
      if (!node) return { ok: false, reason: 'sentinel text node missing in scroll body' };
      const start = node.data.lastIndexOf(tail);
      const range = document.createRange();
      range.setStart(node, start); range.setEnd(node, start + tail.length);
      const r = range.getBoundingClientRect(); const s = shell.getBoundingClientRect();
      return { ok: r.height > 0 && r.top >= s.top - 1 && r.bottom <= s.bottom + 1, top: r.top, bottom: r.bottom, height: r.height, shellTop: s.top, shellBottom: s.bottom };
    }, { sel: panelSel, shellSel: shellSelector, tail: sentinel });
    assert.ok(v.ok, 'body-tail sentinel must be inside the bounded shell after scrolling to bottom: ' + JSON.stringify(v));
  }
  const goalPanel = () => page.locator('[data-testid="session-goal-panel"]');
  const goalButtonLabels = () => page.evaluate(() => [...document.querySelectorAll('[data-testid="session-goal-panel"] [role="button"]')].map(el => el.getAttribute('aria-label')));
  const rectOf = selector => page.evaluate(s => {
    const el = document.querySelector(s);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, height: r.height, width: r.width };
  }, selector);
  async function assertVisibleInShell(locator, shellSelector = GOAL_SHELL) {
    const handle = await locator.elementHandle();
    assert.ok(handle, 'element must exist to be measured');
    const result = await page.evaluate(({ el, shellSel }) => {
      const shell = document.querySelector(shellSel);
      if (!shell) return { ok: false, reason: 'shell missing' };
      const r = el.getBoundingClientRect();
      const s = shell.getBoundingClientRect();
      return { ok: r.height > 0 && r.width > 0 && r.top >= s.top - 1 && r.bottom <= s.bottom + 1, height: r.height, top: r.top, bottom: r.bottom, shellTop: s.top, shellBottom: s.bottom };
    }, { el: handle, shellSel: shellSelector });
    assert.ok(result.ok, `element must be fully visible inside the bounded shell: ${JSON.stringify(result)}`);
  }
  const goalMeta = () => goalPanel().locator('span').filter({ hasText: /^状态：/ });
  await page.evaluate(({ shortGoal }) => {
    window.fixture.seedGoal('a1', shortGoal);
    window.fixture.seedRequirements('a1', [
      { title: '第一条需求：支持导出', status: 'in_progress', latestNote: '正在实现导出按钮', doneWhen: '导出 PDF 实测成功' },
      { title: '第二条需求：修复登录', status: 'pending', latestNote: '等待复现' },
      { title: '第三条需求：旧版兼容', status: 'done', latestNote: '已完成' },
    ]);
    window.fixture.mountWorkbench();
  }, { shortGoal: SHORT_GOAL });
  await check('派单106-A G1: 目标面板顶部操作栏仅 2 个正交按钮（暂停·继续/清除），零「编辑」与「完成」', async () => {
    await goalPanel().waitFor({ state: 'visible' });
    // 派单 79 移除「完成」（与清除功能重复）；派单 106-A 移除「编辑」——目标修改直接在对话里让 AI 调整，
    // 面板只读。服务端 complete/update RPC 与 AI session_goal_complete/session_goal_update 保留（协议兼容）。
    assert.deepEqual(await goalButtonLabels(), ['暂停目标模式', '清除会话目标']);
    assert.equal(await page.getByRole('button', { name: '编辑会话目标', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '标记目标已完成', exact: true }).count(), 0);
    assert.equal(await page.getByRole('textbox', { name: '会话目标全文' }).count(), 0);
  });
  await check('派单79 G2: 50 字短目标查看态——顶部操作与底部元信息全部在 440px 边界内可见且高度>0（派单83：短内容贴合<440 不拉满不塌陷）', async () => {
    const shell = await rectOf(GOAL_SHELL);
    assert.ok(shell && shell.height > 0 && shell.height <= 440, `shell height ${shell && shell.height}`);
    // 派单 83：短目标动态贴合——既不拉满 440，也不塌陷为 0。
    assert.ok(shell.height < 440, `short goal must fit content (<440), not stretch full: ${shell.height}`);
    for (const name of ['暂停目标模式', '清除会话目标']) {
      await assertVisibleInShell(page.getByRole('button', { name, exact: true }));
    }
    await assertVisibleInShell(goalMeta());
    const panel = await rectOf('[data-testid="session-goal-panel"]');
    assert.ok(panel.height > 0, 'panel root must never collapse to 0px');
    // 派单 106-A：目标正文经官方 Markdown 渲染，高度>0 且可见（flex:1 在桌面有界壳体下绝不塌陷）。
    const bodyMarkdown = goalPanel().locator('[data-scrollview="true"] [data-markdown="true"]');
    await assertVisibleInShell(bodyMarkdown);
    // 无标记纯文本逐字保真（替身契约）。
    assert.equal(await bodyMarkdown.textContent(), SHORT_GOAL);
    await mkdir(evidenceDir, { recursive: true });
    await page.screenshot({ path: join(evidenceDir, 'dispatch79-goal-short-view.png') });
  });
  await check('派单106-A G3: 查看态经官方 Markdown 块级渲染（###/- /**）——短目标贴合<440，零编辑按钮/零原地输入框', async () => {
    await page.evaluate(text => window.fixture.seedGoal('a1', text), MD_GOAL);
    const md = goalPanel().locator('[data-markdown="true"]');
    await md.waitFor({ state: 'visible' });
    // 块级渲染：小标题/列表项/行内加粗全部成形，原始标记不再字面输出。
    assert.equal(await md.locator('[data-md-block="heading"]').count(), 1);
    assert.equal(await md.locator('[data-md-block="heading"]').textContent(), '核心目标');
    assert.equal(await md.locator('[data-md-block="list-item"]').count(), 2);
    assert.equal(await md.locator('strong').textContent(), '修复登录');
    const scrollText = await page.evaluate(() => document.querySelector('[data-testid="goal-panel-scroll"]').textContent);
    assert.ok(!scrollText.includes('###'), 'heading markers must render as blocks, never literal');
    assert.ok(!scrollText.includes('**'), 'bold markers must render as strong, never literal');
    assert.ok(scrollText.includes('关键约束：不丢用户草稿'), 'plain paragraph survives verbatim');
    // 短 Markdown 目标自然贴合：不拉满 440、不塌陷。
    const shell = await rectOf(GOAL_SHELL);
    assert.ok(shell && shell.height > 0 && shell.height < 440, `short markdown goal must fit (<440): ${shell && shell.height}`);
    await assertVisibleInShell(md);
    await assertVisibleInShell(goalMeta());
    // 零编辑入口（派单 106-A：面板编辑彻底移除）。
    assert.equal(await page.getByRole('button', { name: '编辑会话目标', exact: true }).count(), 0);
    assert.equal(await page.getByRole('textbox', { name: '会话目标全文' }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '保存会话目标', exact: true }).count(), 0);
    assert.equal(await page.getByRole('switch', { name: '保存后立即通知会话按新目标执行' }).count(), 0);
    await page.screenshot({ path: join(evidenceDir, 'dispatch106a-goal-markdown-short.png') });
  });
  await check('派单106-A G4: 面板只读——远程 revision+1 广播即时刷新 Markdown 正文，面板零 update RPC（修改目标走对话/AI）', async () => {
    const updatesBefore = await page.evaluate(() => window.fixture.goalCalls.filter(c => c.action === 'update').length);
    // 模拟 AI session_goal_update / Command Center 保存：宿主写 metadata 后广播，面板响应式刷新。
    await page.evaluate(() => {
      const doc = window.fixture.goalDoc('a1');
      window.fixture.seedGoal('a1', '### 更新后的目标\n- 远程修订生效', { revision: doc.revision + 1 });
    });
    await goalPanel().locator('[data-md-block="heading"]').filter({ hasText: '更新后的目标' }).waitFor({ state: 'visible' });
    const scrollText = await page.evaluate(() => document.querySelector('[data-testid="goal-panel-scroll"]').textContent);
    assert.ok(scrollText.includes('远程修订生效'), 'the new body renders immediately');
    assert.ok(!scrollText.includes('关键约束：不丢用户草稿'), 'the old body is replaced');
    assert.equal(await page.evaluate(() => window.fixture.goalCalls.filter(c => c.action === 'update').length), updatesBefore, 'read-only panel never sends update');
    assert.equal(await page.getByRole('textbox', { name: '会话目标全文' }).count(), 0);
  });
  await check('派单106-A G5: 确认清除态骨架——Markdown 正文仍挂载、确认/取消置顶、零输入框；取消回查看态', async () => {
    await page.getByRole('button', { name: '清除会话目标', exact: true }).click();
    await page.getByRole('button', { name: '确认清除会话目标', exact: true }).waitFor({ state: 'visible' });
    assert.equal(await goalPanel().locator('[data-markdown="true"]').count(), 1, 'markdown body stays mounted in confirm-delete');
    assert.equal(await page.getByRole('textbox', { name: '会话目标全文' }).count(), 0);
    await assertVisibleInShell(page.getByRole('button', { name: '确认清除会话目标', exact: true }));
    await assertVisibleInShell(page.getByRole('button', { name: '取消清除', exact: true }));
    await page.getByRole('button', { name: '取消清除', exact: true }).click();
    assert.deepEqual(await goalButtonLabels(), ['暂停目标模式', '清除会话目标']);
    assert.equal(await goalPanel().locator('[data-markdown="true"]').count(), 1);
  });
  await check('派单143-B G17（R57改）真实浏览器：等待重试与频繁停下两状态，桌面1200与390宽文案不溢出、截图留存', async () => {
    await mkdir(evidenceDir, { recursive: true });
    const header = goalPanel().locator('[data-testid="goal-panel-header"]');
    const seedWaiting = async () => {
      await page.evaluate(({ shortGoal }) => {
        const now = Date.now();
        window.fixture.seedGoal('a1', shortGoal, {
          obstruction: { reason: 'quota_wait', since: now - 1000 },
          retryPlan: { id: 'browser-plan-1', at: now + 8 * 60_000 + 30_000, reason: 'quota_wait', failures: 1, firstFailureAt: now - 1000, mode: 'quota_reset' },
          failureStreak: { count: 1, firstFailureAt: now - 1000, kind: 'quota' },
        });
        window.fixture.setAgentStatus('a1', 'error');
      }, { shortGoal: SHORT_GOAL });
      await header.filter({ hasText: '额度已用完 · ' }).waitFor({ state: 'visible' });
    };
    const seedFrequent = async () => {
      await page.evaluate(({ shortGoal }) => {
        window.fixture.seedGoal('a1', shortGoal, {
          obstruction: { reason: 'too_frequent', since: Date.now() },
          lastTurn: { turnId: 't-frequent', outcome: 'completed', at: Date.now() - 1000 },
        });
        window.fixture.setAgentStatus('a1', 'idle');
      }, { shortGoal: SHORT_GOAL });
      await header.filter({ hasText: '已停 · 续跑过于频繁' }).waitFor({ state: 'visible' });
    };
    const assertNoOverflow = async (label) => {
      const metrics = await page.evaluate(() => {
        const panel = document.querySelector('[data-testid="session-goal-panel"]');
        const head = document.querySelector('[data-testid="goal-panel-header"]');
        const rect = panel.getBoundingClientRect();
        return { viewport: innerWidth, panelLeft: rect.left, panelRight: rect.right, panelWidth: rect.width, headScroll: head.scrollWidth, headClient: head.clientWidth, bodyScroll: document.documentElement.scrollWidth };
      });
      // 390 宽下宿主 AnchoredSurface 以触发器为锚水平定位；R57 将 web compact 面板宽收至 80vw，面板与页面均须完整落在视口内。
      assert.ok(metrics.panelLeft >= -1 && metrics.panelRight <= metrics.viewport + 1, `${label}: panel within viewport ${JSON.stringify(metrics)}`);
      assert.ok(metrics.panelWidth <= metrics.viewport && metrics.headClient <= metrics.viewport, `${label}: panel width fits viewport ${JSON.stringify(metrics)}`);
      assert.ok(metrics.headScroll <= metrics.headClient + 2, `${label}: header copy no horizontal overflow ${JSON.stringify(metrics)}`);
      assert.ok(metrics.bodyScroll <= metrics.viewport + 1, `${label}: page no horizontal overflow ${JSON.stringify(metrics)}`);
    };
    await seedWaiting();
    for (const [width, tag] of [[1200, 'desktop'], [390, 'mobile390']]) {
      await page.setViewportSize({ width, height: 800 });
      await page.waitForTimeout(120);
      const text = await goalPanel().textContent();
      assert.ok(text.includes('额度已用完 · ') && text.includes('自动继续'), '等待重试展示原因与本地时间(自动继续)');
      assert.ok(text.includes('已续跑 2 次'), '只显示已续跑 N 次');
      assert.ok(!text.includes('/30') && !text.includes('2/30'), '不再显示 x/30');
      assert.ok(!text.includes('接力中') && !text.includes('不会自动重试'), '不显示旧文案');
      await assertNoOverflow(`waiting-${tag}`);
      await page.screenshot({ path: join(evidenceDir, `fix151-waiting-retry-${tag}.png`) });
    }
    await seedFrequent();
    for (const [width, tag] of [[1200, 'desktop'], [390, 'mobile390']]) {
      await page.setViewportSize({ width, height: 800 });
      await page.waitForTimeout(120);
      const text = await goalPanel().textContent();
      assert.ok(text.includes('已停 · 续跑过于频繁'), '频繁停下如实显示已停原因');
      assert.ok(text.includes('已续跑 2 次'), '只显示已续跑 N 次');
      assert.ok(text.includes('5 分钟内已自动续跑 5 次') && text.includes('继续'), '彻底停下显示恢复办法');
      assert.ok(!text.includes('/30') && !text.includes('2/30'), '频繁停下不再显示旧上限');
      await assertNoOverflow(`frequent-${tag}`);
      await page.screenshot({ path: join(evidenceDir, `fix151-too-frequent-${tag}.png`) });
    }
    await page.setViewportSize({ width: 1200, height: 900 });
    // 恢复运行态，不影响后续暂停/继续用例。
    await page.evaluate(({ shortGoal }) => { window.fixture.setAgentStatus('a1', 'running'); window.fixture.seedGoal('a1', shortGoal); }, { shortGoal: SHORT_GOAL });
    await header.filter({ hasText: '运行中' }).waitFor({ state: 'visible' });
  });
  const r57Pad = n => String(n).padStart(2, '0');
  const r57When = (at, now = Date.now()) => {
    const a = new Date(at); const b = new Date(now);
    const dayA = new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime();
    const dayB = new Date(b.getFullYear(), b.getMonth(), b.getDate()).getTime();
    const hm = `${r57Pad(a.getHours())}:${r57Pad(a.getMinutes())}`;
    const diff = Math.round((dayA - dayB) / 86_400_000);
    if (diff === 0) return hm;
    if (diff === 1) return `明天 ${hm}`;
    return `${r57Pad(a.getMonth() + 1)}-${r57Pad(a.getDate())} ${hm}`;
  };
  const r57FullDateTime = at => {
    const d = new Date(at);
    return `${d.getFullYear()}-${r57Pad(d.getMonth() + 1)}-${r57Pad(d.getDate())} ${r57Pad(d.getHours())}:${r57Pad(d.getMinutes())}`;
  };
  const r57Summary = text => {
    const line = text.replace(/\s+/g, ' ').trim();
    return line.length > 24 ? `${line.slice(0, 24)}…` : line;
  };
  const r57GoalPill = () => page.locator('main[data-host-panel="s1"] [data-testid="message-input-root"] button').filter({ hasText: '续跑' });
  const r57Measure = async (locator, critical, summaryNeedle) => locator.evaluate((el, { needle, summaryNeedle }) => {
    const span = el.querySelector('[data-composer-pill-label="true"]');
    const node = span.firstChild;
    const style = getComputedStyle(span);
    const box = el.getBoundingClientRect(); const textBox = span.getBoundingClientRect();
    const rectFor = (text, from = 0) => { const start = node.data.indexOf(text, from); if (start < 0) return null; const range = document.createRange(); range.setStart(node, start); range.setEnd(node, start + text.length); return range.getBoundingClientRect(); };
    const criticalRect = rectFor(needle); const summaryRect = summaryNeedle ? rectFor(summaryNeedle) : null;
    return {
      buttonWidth: box.width, textClientWidth: textBox.width, clipRight: textBox.right, textClientRight: textBox.right, scrollWidth: span.scrollWidth, clientWidth: span.clientWidth,
      overflowX: style.overflowX, textOverflow: style.textOverflow, whiteSpace: style.whiteSpace,
      criticalFound: !!criticalRect, criticalRight: criticalRect?.right ?? null, criticalVisible: !!criticalRect && criticalRect.right <= textBox.right + 0.5,
      summaryFound: summaryNeedle ? !!summaryRect : true, summaryStartVisible: summaryNeedle ? !!summaryRect && summaryRect.left < textBox.right : true,
      renderedText: span.textContent,
    };
  }, { needle: critical, summaryNeedle });

  await check('R57追加-P1/R78 等待重试胶囊：仅显示「时间 续跑」短状态且160px内完整可见；title 收敛为极简短标题，展开面板保留完整原因、绝对本地日期时间和全文', async () => {
    await mkdir(evidenceDir, { recursive: true });
    const target = Math.ceil((Date.now() + 8 * 60_000) / 60_000) * 60_000;
    const seedAt = Date.now();
    await page.evaluate(({ shortGoal, target, seedAt }) => {
      window.fixture.unmountWorkbench();
      window.fixture.setAgentLive('a1', { status: 'error', pendingPermissions: [], waitingOn: 0, localWaitingOn: 0 });
      window.fixture.seedGoal('a1', shortGoal, {
        continuationCount: 2,
        obstruction: { reason: 'network_timeout', since: seedAt - 1_000 },
        lastTurn: { turnId: 't-capsule-wait', outcome: 'failed', message: 'socket hang up', code: 'ECONNRESET', at: seedAt - 1_000 },
        retryPlan: { id: 'capsule-wait-plan', at: target, reason: 'network_timeout', failures: 2, firstFailureAt: seedAt - 70_000, mode: 'transient' },
        failureStreak: { count: 2, firstFailureAt: seedAt - 70_000, kind: 'transient' },
      });
    }, { shortGoal: SHORT_GOAL, target, seedAt });
    const goalPill = r57GoalPill();
    await goalPill.waitFor({ state: 'visible' });
    const expectedLabel = `${r57When(target, Date.now())} 续跑`;
    const fullGoal = SHORT_GOAL.replace(/\s+/g, ' ').trim();
    const expectedTitle = '会话目标 · 等待重试';
    for (const [width, height, tag] of [[1200, 900, 'desktop'], [390, 800, 'mobile390']]) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(180);
      const label = await goalPill.textContent();
      assert.equal(label, expectedLabel, `${tag}: 胶囊只保留时间+续跑短状态，不带走目标前缀、摘要、停止原因或次数`);
      assert.equal(await goalPill.getAttribute('aria-label'), expectedTitle, `${tag}: R78 ComposerPill.title 只保留极简短标题，绝不把整篇目标/Markdown 原文交给宿主悬停 tooltip`);
      assert.ok((await goalPill.getAttribute('aria-label')).length <= 24);
      const m = await r57Measure(goalPill, expectedLabel);
      assert.ok(m.buttonWidth > 0 && m.buttonWidth <= 160.5, `${tag}: 宿主160px限宽 ${JSON.stringify(m)}`);
      assert.ok(m.criticalFound && m.criticalVisible, `${tag}: 时间/动作/原因整段真实可见 ${JSON.stringify(m)}`);
      assert.ok(m.scrollWidth <= m.clientWidth, `${tag}: 整段短状态不得溢出 scroll=${m.scrollWidth} client=${m.clientWidth}`);
      assert.ok(!label.includes('/30') && !label.includes('接力中') && !label.includes('已停') && !label.includes('重试') && !label.includes('网络') && !label.includes('限额') && !label.includes('·') && !label.startsWith('目标'), `等待重试胶囊只显示完整短状态：${label}`);
      await page.screenshot({ path: join(evidenceDir, `fix151-capsule-next-retry-${tag}.png`) });
    }
    await page.setViewportSize({ width: 1200, height: 900 });
    await goalPill.click();
    const panel = page.locator('[data-testid="session-goal-panel"]');
    await panel.waitFor({ state: 'visible' });
    const panelText = await panel.textContent();
    assert.ok(panelText.includes(`执行：网络超时 · ${r57FullDateTime(target)} 重试`), `展开面板保留完整原因+绝对本地日期时间：${panelText.slice(0, 180)}`);
    assert.ok(panelText.includes(fullGoal), '展开面板保留目标全文摘要/正文');
    // 仅重置展示层 popover，恢复 workbench/运行态供后续 G6 起暂停继续回归使用。
    await page.evaluate(({ shortGoal }) => { window.fixture.remountPanel(); window.fixture.setAgentLive('a1', { status: 'running', pendingPermissions: [] }); window.fixture.seedGoal('a1', shortGoal); window.fixture.mountWorkbench(); window.fixture.reopenGoalPanel(); }, { shortGoal: SHORT_GOAL });
    await goalPanel().locator('[data-testid="goal-panel-header"]').filter({ hasText: '运行中' }).waitFor({ state: 'visible' });
  });

  await check('R57-P2 汇总：160px真实限宽下临时/限额/跨日重置、运行/等待/暂停/已停/待用户/续跑中关键文字实宽完整，桌面与390留总览图', async () => {
    await mkdir(evidenceDir, { recursive: true });
    const now = Date.now(); const d = new Date(now);
    const localAt = (offset, h, min) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset, h, min, 0, 0).getTime();
    const todayNet = Math.ceil((now + 8 * 60_000) / 60_000) * 60_000;
    const todayQuota = Math.ceil((now + 12 * 60_000) / 60_000) * 60_000;
    const tomorrowQuota = localAt(1, 9, 5);
    const farQuota = localAt(4, 9, 5);
    const galleryGoal = '跨零点复核胶囊关键时间与状态摘要可读性';
    const summary = r57Summary(galleryGoal);
    const failedAt = now - 70_000;
    const transientPatch = (id, at) => ({
      continuationCount: 2,
      obstruction: { reason: 'network_timeout', since: failedAt },
      lastTurn: { turnId: `t-${id}`, outcome: 'failed', message: 'socket hang up', code: 'ECONNRESET', at: failedAt },
      retryPlan: { id, at, reason: 'network_timeout', failures: 2, firstFailureAt: failedAt, mode: 'transient' },
      failureStreak: { count: 2, firstFailureAt: failedAt, kind: 'transient' },
    });
    const quotaPatch = (id, at) => ({
      continuationCount: 1,
      obstruction: { reason: 'quota_wait', since: failedAt },
      lastTurn: { turnId: `t-${id}`, outcome: 'failed', message: 'rate limit exceeded', code: 'rate_limit', at: failedAt },
      retryPlan: { id, at, reason: 'quota_wait', failures: 1, firstFailureAt: failedAt, mode: 'quota_reset' },
      failureStreak: { count: 1, firstFailureAt: failedAt, kind: 'quota' },
    });
    const rows = [
      { key: 'waiting-net-today', caption: '等待重试 · 临时（今天）', status: 'idle', patch: transientPatch('g-net-today', todayNet), expected: `${r57When(todayNet, now)} 续跑`, critical: `${r57When(todayNet, now)} 续跑`, ariaDetail: `网络超时 · ${r57FullDateTime(todayNet)} 重试` },
      { key: 'waiting-quota-today', caption: '等待重试 · 限额（今天）', status: 'idle', patch: quotaPatch('g-quota-today', todayQuota), expected: `${r57When(todayQuota, now)} 续跑`, critical: `${r57When(todayQuota, now)} 续跑`, ariaDetail: `额度已用完 · ${r57FullDateTime(todayQuota)} 自动继续` },
      { key: 'waiting-quota-tomorrow', caption: '等待重试 · 限额（明天）', status: 'idle', patch: quotaPatch('g-quota-tomorrow', tomorrowQuota), expected: `明天 09:05 续跑`, critical: `明天 09:05 续跑`, ariaDetail: `额度已用完 · ${r57FullDateTime(tomorrowQuota)} 自动继续` },
      { key: 'waiting-quota-far', caption: '等待重试 · 限额（更远日期）', status: 'idle', patch: quotaPatch('g-quota-far', farQuota), expected: `${r57When(farQuota, now)} 续跑`, critical: `${r57When(farQuota, now)} 续跑`, ariaDetail: `额度已用完 · ${r57FullDateTime(farQuota)} 自动继续` },
      { key: 'running', caption: '运行中', status: 'running', patch: {}, expected: '运行中', critical: '运行中', ariaDetail: '运行中' },
      { key: 'waiting-child', caption: '等待子会话', status: 'idle', patch: { waitingLocal: true }, expected: '等待子会话', critical: '等待子会话', ariaDetail: '等待子任务' },
      { key: 'paused', caption: '已暂停', status: 'running', patch: { paused: true }, expected: '已暂停', critical: '已暂停', ariaDetail: '已暂停' },
      { key: 'stopped', caption: '已停', status: 'idle', patch: { obstruction: { reason: 'unrecoverable', since: now }, lastTurn: { turnId: 't-stop', outcome: 'failed', at: now } }, expected: '已停', critical: '已停', ariaDetail: '已停 · 不可恢复错误' },
      { key: 'waiting-user', caption: '等待你确认', status: 'running', pendingPermissions: [{ requestId: 'r57-perm' }], patch: {}, expected: '等待你确认', critical: '等待你确认', ariaDetail: '等待你确认' },
      { key: 'resuming', caption: '续跑中', status: 'idle', patch: { lastTurn: { turnId: 'r57-done', outcome: 'completed', at: now } }, expected: '续跑中', critical: '续跑中', ariaDetail: '即将继续' },
      { key: 'verifying', caption: '核对中', status: 'idle', patch: { lastTurn: { turnId: 'r57-pending', outcome: 'failed', at: now }, obstruction: { reason: 'network_timeout', since: now }, continuationIntent: { key: 'r57-pending', turnId: 'r57-pending', at: now, messageId: 'session-workbench:goal-continue:gallery:r1-c1:x:n1', text: '待发原文', action: 'goal-continue', attempts: 1, lastAttemptAt: now } }, expected: '核对中', critical: '核对中', ariaDetail: '核对中' },
      { key: 'blocked', caption: '受阻', status: 'idle', patch: { obstruction: { reason: 'delivery_unknown', since: now }, lastTurn: { turnId: 't-blocked', outcome: 'completed', at: now } }, expected: '受阻', critical: '受阻', ariaDetail: '受阻 · 未确认是否已发送' },
      { key: 'unknown', caption: '状态未知', status: 'idle', patch: { lastTurn: { turnId: 't-unknown', outcome: 'unknown', at: now } }, expected: '状态未知', critical: '状态未知', ariaDetail: '状态未知' },
      { key: 'conversing', caption: '未运行（对话中受阻）', status: 'running', patch: { obstruction: { reason: 'turn_failed', since: now } }, expected: '未运行', critical: '未运行', ariaDetail: '未运行 · 回合失败' },
    ];
    for (const row of rows) row.agentId = `gallery-${row.key}`;
    const displayRows = [rows.find(row => row.key === 'running'), ...rows.filter(row => row.key !== 'running')];
    await page.evaluate(({ rows, galleryGoal }) => {
      window.fixture.goalGalleryRows = rows.map(row => ({ key: row.key, caption: row.caption, agentId: row.agentId }));
      for (const row of rows) {
        window.fixture.setAgentLive(row.agentId, { status: row.status, pendingPermissions: row.pendingPermissions ?? [], waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 0 } });
        window.fixture.seedGoal(row.agentId, galleryGoal, row.patch);
      }
      window.fixture.mountGoalPillGallery();
    }, { rows, galleryGoal });
    await page.locator('[data-testid="goal-pill-gallery"]').waitFor({ state: 'visible' });
    for (const [width, height, tag] of [[1200, 900, 'desktop'], [390, 800, 'mobile390']]) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(220);
      for (const row of displayRows) {
        const pill = page.locator(`[data-goal-gallery-row="${row.key}"] button`);
        await pill.waitFor({ state: 'visible' });
        const actual = await pill.textContent();
        const statusWord = {
          'waiting-net-today': '等待重试', 'waiting-quota-today': '等待重试', 'waiting-quota-tomorrow': '等待重试', 'waiting-quota-far': '等待重试',
          running: '运行中', 'waiting-child': '等待子会话', paused: '已暂停', stopped: '已停', 'waiting-user': '等待你确认',
          resuming: '续跑中', verifying: '核对中', blocked: '受阻', unknown: '状态未知', conversing: '未运行',
        }[row.key];
        const expectedTitle = `会话目标 · ${statusWord}`;
        const m = await r57Measure(pill, row.critical, row.critical ? undefined : undefined);
        assert.ok(m.buttonWidth > 0 && m.buttonWidth <= 160.5, `${tag} ${row.key}: 替身/真实宿主同宽<=160px，实际 ${m.buttonWidth}`);
        // 追加（16:05）：每一种可见状态只放短状态/时间+续跑，整段文字真实布局不得溢出（scrollWidth <= clientWidth），不靠省略号截状态。
        assert.ok(m.scrollWidth <= m.clientWidth, `${tag} ${row.key}: 胶囊文字必须完整显示，无横向溢出 scroll=${m.scrollWidth} client=${m.clientWidth} ${JSON.stringify(m)}`);
        assert.ok(m.criticalFound && m.criticalVisible, `${tag} ${row.key}: 关键文字「${row.critical}」必须按实际排版宽度完整可见 ${JSON.stringify(m)}`);
        assert.equal(actual, row.expected, `${tag} ${row.key}: 胶囊文案`);
        assert.equal(await pill.getAttribute('aria-label'), expectedTitle, `${tag} ${row.key}: R78 title 只保留会话目标与短状态词`);
        assert.ok(expectedTitle.length <= 24 && !expectedTitle.includes(galleryGoal) && !expectedTitle.includes('\n'));
        assert.deepEqual({ overflowX: m.overflowX, textOverflow: m.textOverflow, whiteSpace: m.whiteSpace }, { overflowX: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' });
        assert.equal(m.renderedText, row.expected, `${tag} ${row.key}: 只显示完整短状态，不带摘要/原因/次数/目标前缀`);
        assert.ok(!row.expected.includes(summary) && !row.expected.includes('目标 ·') && !row.expected.includes('·'), `${tag} ${row.key}: 胶囊不得含摘要/原因/旧前缀`);
        assert.ok(m.criticalFound && m.criticalVisible && m.criticalRight <= m.textClientRight + 0.5, `${tag} ${row.key}: 状态词整词可见`);
      }
      const metrics = await page.evaluate(() => ({ viewport: innerWidth, bodyScroll: document.documentElement.scrollWidth, rows: [...document.querySelectorAll('[data-goal-gallery-row]')].length, pills: [...document.querySelectorAll('[data-goal-gallery-row] button')].map(el => ({ width: el.getBoundingClientRect().width, text: el.textContent })) }));
      assert.equal(metrics.rows, rows.length);
      assert.ok(metrics.pills.every(p => p.width <= 160.5), `${tag}: all gallery pills constrained`);
      assert.ok(metrics.bodyScroll <= metrics.viewport + 1, `${tag}: gallery no horizontal overflow ${JSON.stringify(metrics)}`);
      await page.screenshot({ path: join(evidenceDir, `fix151-capsule-all-states-${tag}.png`) });
    }
    await page.setViewportSize({ width: 1200, height: 900 });
    await page.evaluate(() => window.fixture.unmountGoalPillGallery());
  });  await check('派单79 G6: 暂停→RPC pause 且按钮切「继续」；继续→RPC resume 且切回「暂停」', async () => {
    await page.getByRole('button', { name: '暂停目标模式', exact: true }).click();
    await page.waitForFunction(() => window.fixture.goalCalls.some(c => c.action === 'pause'));
    await page.getByRole('button', { name: '继续目标模式', exact: true }).waitFor({ state: 'visible' });
    assert.equal(await page.getByRole('button', { name: '暂停目标模式', exact: true }).count(), 0);
    await page.getByRole('button', { name: '继续目标模式', exact: true }).click();
    await page.waitForFunction(() => window.fixture.goalCalls.some(c => c.action === 'resume'));
    await page.getByRole('button', { name: '暂停目标模式', exact: true }).waitFor({ state: 'visible' });
  });
  await check('派单79 G7: 清除→原地二次确认→取消恢复 3 按钮→再清除→确认清除→RPC delete 并关闭弹层', async () => {
    await page.getByRole('button', { name: '清除会话目标', exact: true }).click();
    await page.getByRole('button', { name: '确认清除会话目标', exact: true }).waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => window.fixture.goalCalls.filter(c => c.action === 'delete').length), 0, 'first step never deletes');
    await page.getByRole('button', { name: '取消清除', exact: true }).click();
    assert.deepEqual(await goalButtonLabels(), ['暂停目标模式', '清除会话目标']);
    await page.getByRole('button', { name: '清除会话目标', exact: true }).click();
    await page.getByRole('button', { name: '确认清除会话目标', exact: true }).click();
    await page.waitForFunction(() => window.fixture.goalCalls.some(c => c.action === 'delete'));
    await page.locator(GOAL_SHELL).waitFor({ state: 'detached' });
  });
  await check('派单79 G8: 8000 字长目标——弹层恰好 440px，顶部操作/底部元信息仍可见（派单83：可滚到底部哨兵可见、顶底钉住；派单91：哨兵在正文末尾、来源/历史零渲染；派单106-A：长 Markdown 块级渲染、零编辑元素）', async () => {
    await page.evaluate(({ longGoal, patch }) => { window.fixture.seedGoal('a1', longGoal, patch); window.fixture.reopenGoalPanel(); }, { longGoal: LONG_GOAL, patch: LONG_GOAL_PATCH });
    await goalPanel().waitFor({ state: 'visible' });
    // 派单 91：整个面板与滚动区零渲染来源/理由/修订历史/历史条目。
    const panelText = await goalPanel().textContent();
    const scrollText = await page.evaluate(() => document.querySelector('[data-testid="goal-panel-scroll"]').textContent);
    for (const forbidden of GOAL_FORBIDDEN_TEXTS) {
      assert.ok(!panelText.includes(forbidden), `goal panel must not render: ${forbidden}`);
      assert.ok(!scrollText.includes(forbidden), `goal scroll must not render: ${forbidden}`);
    }
    // 派单 106-A：8000 字长 Markdown 目标——哨兵在正文末尾、块级标题成形、原始标记不字面输出。
    assert.ok(scrollText.includes(SENTINEL), 'sentinel must render at the body tail');
    assert.ok(!scrollText.includes('### '), 'heading markers must render as blocks, never literal');
    assert.ok(await goalPanel().locator('[data-md-block="heading"]').count() > 0, 'long markdown goal must render heading blocks');
    assert.ok(await goalPanel().locator('[data-md-block="list-item"]').count() > 0, 'long markdown goal must render list-item blocks');
    const shell = await rectOf(GOAL_SHELL);
    assert.ok(Math.abs(shell.height - 440) <= 1, `long goal must clamp the shell to 440px, got ${shell.height}`);
    for (const name of ['暂停目标模式', '清除会话目标']) {
      await assertVisibleInShell(page.getByRole('button', { name, exact: true }));
    }
    await assertVisibleInShell(goalMeta());
    // 派单 83：长目标可滚余量>50，实际滚到底后底部哨兵落在 GOAL_SHELL 可见边界内，顶部按钮与底部元信息钉住不跑偏。
    const before = await scrollRectOf('[data-testid="session-goal-panel"]');
    assert.ok(before && before.scrollHeight > before.clientHeight + 50, 'long goal must overflow the viewport by >50px: ' + JSON.stringify(before));
    await scrollToBottom('[data-testid="session-goal-panel"]');
    await page.waitForTimeout(60);
    const after = await scrollRectOf('[data-testid="session-goal-panel"]');
    assert.ok(after.scrollTop > 0, 'must actually scroll down: ' + JSON.stringify(after));
    assert.ok(after.scrollTop + after.clientHeight >= after.scrollHeight - 2, 'must reach the bottom: ' + JSON.stringify(after));
    await assertBodyTailSentinelInShell('[data-testid="session-goal-panel"]', GOAL_SHELL, SENTINEL);
    for (const name of ['暂停目标模式', '清除会话目标']) {
      await assertVisibleInShell(page.getByRole('button', { name, exact: true }));
    }
    await assertVisibleInShell(goalMeta());
    // 派单 106-A：长目标下同样零编辑入口。
    assert.equal(await page.getByRole('button', { name: '编辑会话目标', exact: true }).count(), 0);
    assert.equal(await page.getByRole('textbox', { name: '会话目标全文' }).count(), 0);
    await page.screenshot({ path: join(evidenceDir, 'dispatch106a-goal-markdown-long.png') });
    await page.evaluate(() => { window.fixture.unmountWorkbench(); window.fixture.removeGoal('a1'); window.fixture.removeRequirements('a1'); });
    await page.locator('[data-workbench-host]').waitFor({ state: 'detached' });
  });
  await check('派单79 R1: 需求面板折叠态不显示「完成标准：」；展开后可见完成标准与关单按钮', async () => {
    await page.evaluate(() => {
      window.fixture.seedRequirements('a1', [
        { title: '第一条需求：支持导出', status: 'in_progress', latestNote: '正在实现导出按钮', doneWhen: '导出 PDF 实测成功' },
        { title: '第二条需求：修复登录', status: 'pending', latestNote: '等待复现' },
        { title: '第三条需求：旧版兼容', status: 'done', latestNote: '已完成' },
        // R233：清理后仍有 >=2 条有效需求，面板保持打开展示剩余列表。
        { title: '第四条需求：保持待办', status: 'pending', latestNote: '等待后续处理' },
      ]);
      window.fixture.mountWorkbench();
    });
    const reqPanel = page.locator('[data-testid="requirement-checklist-panel"]');
    await reqPanel.waitFor({ state: 'visible' });
    assert.equal(await reqPanel.getByText('完成标准：').count(), 0, 'collapsed rows never show doneWhen');
    await page.getByRole('button', { name: 'R1 第一条需求：支持导出，进行中', exact: true }).click();
    await reqPanel.getByText('完成标准：导出 PDF 实测成功').waitFor({ state: 'visible' });
    await page.getByRole('button', { name: '标记完成 R1', exact: true }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: '取消需求 R1', exact: true }).waitFor({ state: 'visible' });
    await page.screenshot({ path: join(evidenceDir, 'dispatch79-requirements-expanded.png') });
  });
  await check('派单79 R2: 点击「标记完成」——RPC set_status 收到，状态更新且展开行收起', async () => {
    await page.getByRole('button', { name: '标记完成 R1', exact: true }).click();
    await page.waitForFunction(() => window.fixture.requirementCalls.some(c => c.action === 'set_status' && c.itemId === 'R1' && c.status === 'done'));
    await page.getByRole('button', { name: 'R1 第一条需求：支持导出，已完成', exact: true }).waitFor({ state: 'visible' });
    assert.equal(await page.locator('[data-testid="requirement-checklist-panel"]').getByText('完成标准：').count(), 0, 'the closed row collapses again');
  });
  await check('派单79 R3: 点击「清理已完成」——已结束条目移除，未完成条目保留', async () => {
    await page.getByRole('button', { name: '清理已完成和已取消的需求', exact: true }).click();
    await page.waitForFunction(() => window.fixture.requirementCalls.some(c => c.action === 'clear_closed'));
    await page.getByRole('button', { name: 'R2 第二条需求：修复登录，待办', exact: true }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'R4 第四条需求：保持待办，待办', exact: true }).waitFor({ state: 'visible' });
    assert.equal(await page.getByRole('button', { name: 'R1 第一条需求：支持导出，已完成', exact: true }).count(), 0);
  });
  await check('派单79 R4: 全部关单后清理到空清单——弹层自动关闭', async () => {
    await page.getByRole('button', { name: 'R2 第二条需求：修复登录，待办', exact: true }).click();
    await page.getByRole('button', { name: '标记完成 R2', exact: true }).click();
    await page.waitForFunction(() => window.fixture.requirementCalls.filter(c => c.action === 'set_status').length === 2);
    await page.getByRole('button', { name: 'R4 第四条需求：保持待办，待办', exact: true }).click();
    await page.getByRole('button', { name: '标记完成 R4', exact: true }).click();
    await page.waitForFunction(() => window.fixture.requirementCalls.filter(c => c.action === 'set_status').length === 3);
    await page.getByRole('button', { name: '清理已完成和已取消的需求', exact: true }).click();
    await page.waitForFunction(() => window.fixture.requirementCalls.filter(c => c.action === 'clear_closed').length === 2);
    await page.locator(REQ_SHELL).waitFor({ state: 'detached' });
    await page.evaluate(() => { window.fixture.unmountWorkbench(); window.fixture.removeRequirements('a1'); });
    await page.locator('[data-workbench-host]').waitFor({ state: 'detached' });
  });
  await check('派单83 R5: 桌面 30 条长需求列表——3 条短列表贴合<440，30 条钳位 440 可滚到底 R30 可见、顶部清理栏钉住', async () => {
    const reqItems = n => Array.from({ length: n }, (_, i) => ({ title: '第' + (i + 1) + '条需求：持续验收项目标 ' + (i + 1), status: i === 0 || i === 1 ? 'done' : 'pending', latestNote: '进展备注 ' + (i + 1) }));
    const reqPanelSel = '[data-testid="requirement-checklist-panel"]';
    // 3 条短列表（含已完成项展示清理栏）：贴合<440。
    await page.evaluate(items => { window.fixture.seedRequirements('a1', items); window.fixture.mountWorkbench(); }, reqItems(3));
    const reqPanel = page.locator(reqPanelSel);
    await reqPanel.waitFor({ state: 'visible' });
    let shell = await rectOf(REQ_SHELL);
    assert.ok(shell && shell.height > 0 && shell.height < 440, `short list must fit content (<440): ${shell && shell.height}`);
    // 30 条长列表：钳位 440、可滚余量>50、滚到底 R30 落在 REQ_SHELL 内、清理栏钉顶。
    await page.evaluate(items => window.fixture.seedRequirements('a1', items), reqItems(30));
    await page.getByRole('button', { name: /^R30 / }).waitFor({ state: 'visible' });
    shell = await rectOf(REQ_SHELL);
    assert.ok(Math.abs(shell.height - 440) <= 1, `30-item list must clamp the shell to 440px, got ${shell.height}`);
    const before = await scrollRectOf(reqPanelSel);
    assert.ok(before && before.scrollHeight > before.clientHeight + 50, '30-item list must overflow by >50px: ' + JSON.stringify(before));
    const clearBar = page.getByRole('button', { name: '清理已完成和已取消的需求', exact: true });
    await assertVisibleInShell(clearBar, REQ_SHELL);
    await scrollToBottom(reqPanelSel);
    await page.waitForTimeout(60);
    const after = await scrollRectOf(reqPanelSel);
    assert.ok(after.scrollTop > 0, 'requirement list must actually scroll: ' + JSON.stringify(after));
    assert.ok(after.scrollTop + after.clientHeight >= after.scrollHeight - 2, 'requirement list must reach bottom: ' + JSON.stringify(after));
    await assertVisibleInShell(page.getByRole('button', { name: /^R30 / }), REQ_SHELL);
    await assertVisibleInShell(clearBar, REQ_SHELL);
    await page.screenshot({ path: join(evidenceDir, 'dispatch83-requirements-long.png') });
    await page.evaluate(() => { window.fixture.unmountWorkbench(); window.fixture.removeRequirements('a1'); });
    await page.locator('[data-workbench-host]').waitFor({ state: 'detached' });
  });
  // ---- 派单 176（R71）：需求卡片彻底精简——先跑 R71 真实浏览器断言（旧 v0.3.4 上必须报红） ----
  // 真实需求面板 DOM 快照：行顺序、按钮无障碍标签、折叠行标题列子节点数、整行文本叶子、行高。
  const snapshotReqPanel = () => page.evaluate(() => {
    const panel = document.querySelector('[data-testid="requirement-checklist-panel"]');
    if (!panel) return { ok: false, reason: 'panel missing' };
    const buttons = [...panel.querySelectorAll('[role="button"]')].filter(el => /^R\d+ /.test(el.getAttribute('aria-label') || ''));
    const order = [];
    const rows = {};
    for (const button of buttons) {
      const label = button.getAttribute('aria-label') || '';
      const id = label.split(' ')[0];
      order.push(id);
      const frame = button.parentElement;
      const column = button.firstElementChild?.children?.[1];
      const titleNode = column?.children?.[0] ?? null;
      const frameLeaves = [];
      if (frame) {
        const walker = document.createTreeWalker(frame, NodeFilter.SHOW_TEXT);
        for (let node; (node = walker.nextNode());) {
          const text = node.data.trim();
          // R174: the approved second-line live subline is asserted separately; legacy R71 helpers normalize it out.
          // R243: inline line-start id is a nested lightweight fragment inside the title <Text>; asserted via titleChildTestIds/titleIdText below.
          if (text && !node.parentElement?.closest('[data-testid^="requirement-live-subline-"]') && !node.parentElement?.closest('[data-testid^="requirement-title-id-"]')) frameLeaves.push(text);
        }
      }
      rows[id] = {
        ariaLabel: label,
        columnChildren: column ? column.children.length : null,
        titleText: titleNode?.textContent ?? '',
        titleTag: titleNode?.tagName ?? null,
        titleHasElementChildren: titleNode ? titleNode.children.length > 0 : null,
        titleChildTestIds: titleNode ? [...titleNode.children].map(child => child.getAttribute('data-testid')) : [],
        titleIdText: titleNode?.querySelector('[data-testid^="requirement-title-id-"]')?.textContent ?? '',
        frameText: frameLeaves.join('\n'),
        frameLeaves,
        hasLiveSubline: Boolean(frame?.querySelector('[data-testid^="requirement-live-subline-"]')),
        frameHeight: frame ? Math.round(frame.getBoundingClientRect().height * 100) / 100 : null,
      };
    }
    const leafTexts = [];
    const walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode());) { const text = node.data.trim(); if (text) leafTexts.push(text); }
    // 仅统计需求行内部的横向换行容器（原元信息行 / R71 展开详情的历史标签行）。
    const wrapRows = buttons.flatMap(button => [...(button.parentElement?.querySelectorAll('*') ?? [])].filter(el => {
      const style = getComputedStyle(el);
      return style.display === 'flex' && style.flexDirection === 'row' && style.flexWrap === 'wrap';
    })).map(el => el.innerText.replace(/\s+/g, ' ').trim());
    return { ok: true, order, rows, leafTexts, wrapRows, panelText: panel.innerText };
  });
  const titleOfIndexed = (items, id) => items[Number(id.slice(1)) - 1].title;
  /** R71 折叠行唯一合法形态：标题列恰好 1 个子节点即标题（无元素子节点），整行文本叶子只有标题。 */
  const assertTitleOnlyRow = (label, snap, items, id) => {
    const title = titleOfIndexed(items, id);
    const row = snap.rows[id];
    assert.ok(row, `${label}: row ${id} present`);
    assert.equal(row.titleText, `${id} ${title}`, `${label}: ${id} 标题列文本为行首轻量编号 + 标题`);
    assert.ok(row.columnChildren === 1 || row.columnChildren === 2, `${label}: ${id} 折叠行标题列为标题 Text（R174 活跃行另可带唯一实况副行）`);
    assert.deepEqual(row.titleChildTestIds, [`requirement-title-id-${id}`], `${label}: ${id} R243 标题节点唯一内联子元素为行首轻量编号`);
    assert.equal(row.titleIdText, `${id} `, `${label}: ${id} R243 行首编号紧跟空格再同行标题`);
    assert.deepEqual(row.frameLeaves, [title], `${label}: ${id} 折叠行只剩标题文本，无第二条元信息行`);
    assert.equal(row.frameText, title, `${label}: ${id} 折叠行整行可读文本只有标题`);
  };
  const assertTitleOnlyCollapsed = (label, snap, items, expectedOrder, { minRowHeight, exactHeight = false } = {}) => {
    assert.ok(snap.ok, `${label}: panel snapshot available: ${JSON.stringify(snap)}`);
    const isMerged = id => { const it = items[Number(id.slice(1)) - 1]; return Boolean(it && typeof it.mergedInto === 'string' && it.mergedInto.trim()); };
    const visibleOrder = expectedOrder.filter(id => !isMerged(id));
    assert.deepEqual(snap.order, visibleOrder, `${label}: order must equal shared visible remaining-work sort (merged children hidden)`);
    for (const id of visibleOrder) {
      assertTitleOnlyRow(label, snap, items, id);
      const row = snap.rows[id];
      if (minRowHeight !== undefined) {
        if (exactHeight && !row.hasLiveSubline) assert.equal(row.frameHeight, minRowHeight, `${label}: ${id} 折叠行高保持原生最小行高 ${minRowHeight}（无元线占位）`);
        else assert.ok(row.frameHeight >= minRowHeight - 0.01, `${label}: ${id} 折叠行高不得低于原生最小触控/桌面行高 ${minRowHeight}，实际 ${row.frameHeight}`);
      }
    }
  };
  /** R71：面板任何状态（折叠/展开）都不得出现小/中/大徽标、以「还差：」开头的文本或存量 remaining 原文。 */
  const assertNoWorkloadUi = (label, snap, forbiddenRemaining = []) => {
    assert.ok(snap.ok, `${label}: panel snapshot available`);
    assert.deepEqual(snap.leafTexts.filter(text => text === '小' || text === '中' || text === '大'), [], `${label}: 不渲染小/中/大徽标（原实际收到 ${JSON.stringify(snap.leafTexts.filter(text => text === '小' || text === '中' || text === '大'))}）`);
    assert.deepEqual(snap.leafTexts.filter(text => text.startsWith('还差：') || text.startsWith('还差:')), [], `${label}: 不渲染「还差：…」字样`);
    assert.ok(!snap.leafTexts.some(text => text.includes('未填写')), `${label}: 不渲染「未填写」占位`);
    for (const forbidden of forbiddenRemaining) {
      assert.ok(!snap.leafTexts.some(text => text.includes(forbidden)), `${label}: 不向用户泄露 remaining 原文「${forbidden}」`);
    }
  };
  const clickRequirementRow = async (reqPanel, id) => {
    await reqPanel.getByRole('button', { name: new RegExp(`^${id} `) }).click();
    await page.waitForTimeout(140);
    return snapshotReqPanel();
  };
  const assertExpandedRowLeaves = (label, snap, id, expectedLeaves) => {
    const row = snap.rows[id];
    assert.ok(row, `${label}: expanded row ${id} present`);
    assert.deepEqual(row.frameLeaves, expectedLeaves, `${label}: ${id} 展开详情按需可见且顺序稳定`);
    assert.ok(row.columnChildren === 1 || row.columnChildren === 2, `${label}: ${id} 展开后标题列保留标题/可选唯一实况副行（展开块是兄弟节点）`);
  };
  const R69_ITEMS = [
    { title: '显式小项：大小与还差都展示', status: 'in_progress', size: 'small', remaining: '只差回归与实测', doneWhen: 'v0.3.4 实测通过', latestNote: '正在收尾', area: 'session-workbench', batch: 'v0.3.4' },
    { title: '旧数据：未填大小与剩余', status: 'pending' },
    { title: '只填还差：不补默认徽标', status: 'pending', remaining: '补一轮桌面实测' },
    { title: '显式大项：剩余纯空白只留大小', status: 'waiting', size: 'large', remaining: '   ' },
    { title: '已完成：保留批次隐藏大小与还差', status: 'done', size: 'large', remaining: '完成后旧剩余不应显示', doneWhen: '验收通过', area: 'session-workbench', batch: 'v0.3.4' },
    { title: '已取消：显式大小与还差都隐藏', status: 'cancelled', size: 'medium', remaining: '取消前剩余不应显示' },
    { title: '已并入来源：保留历史标签', status: 'cancelled', mergedInto: 'R1', size: 'small', remaining: '并入后剩余不应显示', detail: '被并入原文：历史标签保留', doneWhen: '主题可读性达标', latestNote: '并入历史', area: 'session-workbench', batch: 'v0.3.4' },
    { title: '仅被阻塞的旧需求', status: 'pending', blockedBy: [{ id: 'R2', evidence: '接口 onTurnAfter 的等待事实' }] },
    { title: '已完成：显式大小与还差均隐藏', status: 'done', size: 'large', remaining: '完成后无批次旧剩余' },
    { title: '显式中项：大小与还差都展示', status: 'pending', size: 'medium', remaining: '补回归测试' },
  ];
  // 排序仍由共享 sortRequirements 决定：旧数据 R2/R3 未设 size 仍按默认 medium 排在 R1(小) 之后、R4(大) 之前；
  // 已关闭 done→cancelled→merged 沉底。R71 只改展示，不改变顺序。
  const R69_ORDER = ['R1', 'R2', 'R3', 'R10', 'R8', 'R4', 'R5', 'R9', 'R6', 'R7'];
  const R69_FORBIDDEN_REST = ['只差回归与实测', '补一轮桌面实测', '补回归测试', '完成后旧剩余不应显示', '取消前剩余不应显示', '并入后剩余不应显示', '完成后无批次旧剩余'];
  const r66Overflow = async (target = page) => target.evaluate(() => {
    const panel = document.querySelector('[data-testid="requirement-checklist-panel"]');
    if (!panel) return { ok: false, reason: 'panel missing' };
    const scroll = panel.querySelector('[data-scrollview="true"]');
    const rect = panel.getBoundingClientRect();
    const bad = [];
    const walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode());) {
      if (!node.data.trim()) continue;
      // R243:「等 Rxxx」副行是严格单行尾部省略（nowrap + overflow hidden + textOverflow ellipsis）。
      // 其 Range 固有文本矩形会超过裁剪盒，但裁剪盒自身必须在面板内且 scrollWidth 不增长；此时不算布局横向溢出。
      const leaf = node.parentElement;
      if (leaf) {
        const leafStyle = getComputedStyle(leaf);
        if (leafStyle.whiteSpace === 'nowrap' && leafStyle.overflow === 'hidden' && leafStyle.textOverflow === 'ellipsis') {
          const leafRect = leaf.getBoundingClientRect();
          if (leafRect.left >= rect.left - 1 && leafRect.right <= rect.right + 1 && leaf.scrollWidth >= leaf.clientWidth) continue;
        }
      }
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) {
        if (r.width > 0 && (r.right > rect.right + 1 || r.left < rect.left - 1)) bad.push({ text: node.data.slice(0, 24), left: r.left, right: r.right });
      }
    }
    return {
      ok: bad.length === 0 && rect.left >= -1 && rect.right <= window.innerWidth + 1 && (!scroll || scroll.scrollWidth <= scroll.clientWidth + 1),
      left: rect.left, right: rect.right, width: rect.width, viewport: window.innerWidth,
      scrollWidth: scroll?.scrollWidth, clientWidth: scroll?.clientWidth, bad: bad.slice(0, 5),
    };
  });
  await check('派单176 R71: 桌面 1280 真实无头浏览器——显式 small/medium/large 与非空 remaining 在折叠态和展开态都不渲染小/中/大徽标或「还差：…」，折叠行标题列仅 1 个子节点即标题 Text，展开仍见依据/原要求/批次/完成标准/备注/关单按钮', async () => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.evaluate(items => {
      window.fixture.removeGoal('a1');
      window.fixture.removeRequirements('a1');
      window.fixture.seedRequirements('a1', items);
      window.fixture.mountWorkbench();
    }, R69_ITEMS);
    const reqPanel = page.locator('[data-testid="requirement-checklist-panel"]');
    await reqPanel.waitFor({ state: 'visible' });
    const collapsed = await snapshotReqPanel();
    // 折叠态：10 行全部只剩 [状态图标 + 标题]，标题列仅 1 个子节点即标题 Text；行高保持桌面原生 32。
    assertTitleOnlyCollapsed('R71 desktop1280 collapsed', collapsed, R69_ITEMS, R69_ORDER, { minRowHeight: 32, exactHeight: true });
    assertNoWorkloadUi('R71 desktop1280 collapsed', collapsed, R69_FORBIDDEN_REST);
    assert.ok(!collapsed.leafTexts.some(text => /^等待 R\d/.test(text)), 'R71 collapsed: 不再画「等待 Rx」标签');
    assert.ok(!collapsed.leafTexts.some(text => text.startsWith('批次：')), 'R71 collapsed: 不再画「批次：…」标签');
    assert.ok(!collapsed.leafTexts.some(text => text.startsWith('已并入 ')), 'R71 collapsed: 不再画「已并入 Rx」标签');
    assert.deepEqual(collapsed.wrapRows, [], 'R71 collapsed: 整块元信息换行容器已删除');
    const overflowCollapsed = await r66Overflow();
    assert.ok(overflowCollapsed.ok, 'R71 desktop collapsed must not overflow horizontally: ' + JSON.stringify(overflowCollapsed));
    await mkdir(evidenceDir, { recursive: true });
    await page.locator(REQ_SHELL).screenshot({ path: join(evidenceDir, 'r71-desktop-collapsed.png') });
    // 展开显式小项 R1（带批次/完成标准/备注）：必要详情齐全，仍无小/还差。
    let snap = await clickRequirementRow(reqPanel, 'R1');
    assertExpandedRowLeaves('R71 desktop1280 expanded R1', snap, 'R1', ['显式小项：大小与还差都展示', '已合并：R7', '批次：v0.3.4', '完成标准：v0.3.4 实测通过', '正在收尾', '标记完成', '取消需求']);
    assertNoWorkloadUi('R71 desktop1280 expanded R1', snap, R69_FORBIDDEN_REST);
    assert.ok(!snap.rows.R1.frameLeaves.includes('等待 R2'), 'R71 expanded R1: 无纯「等待 Rx」标签');
    assert.ok(!snap.rows.R1.frameLeaves.some(text => text.startsWith('原要求：')), 'R71 expanded R1: 普通目标不出现原要求');
    assert.ok(!snap.rows.R1.frameLeaves.some(text => text.startsWith('等待 R')), 'R71 expanded R1: 未阻塞项不出现任何等待依据');
    let overflow = await r66Overflow();
    assert.ok(overflow.ok, 'R71 desktop expanded R1 must not overflow horizontally: ' + JSON.stringify(overflow));
    // 展开显式中项 R10：无批次/无依据/无 doneWhen，仍只有备注与关单按钮，无中/还差。
    snap = await clickRequirementRow(reqPanel, 'R10');
    assertExpandedRowLeaves('R71 desktop1280 expanded R10', snap, 'R10', ['显式中项：大小与还差都展示', '暂无进展备注', '标记完成', '取消需求']);
    assertNoWorkloadUi('R71 desktop1280 expanded R10', snap, R69_FORBIDDEN_REST);
    // 展开显式大项 R4：无「大」徽标、无还差；同时展开块不含已并入/批次等其他行的标签。
    snap = await clickRequirementRow(reqPanel, 'R4');
    assertExpandedRowLeaves('R71 desktop1280 expanded R4', snap, 'R4', ['显式大项：剩余纯空白只留大小', '暂无进展备注', '标记完成', '取消需求']);
    assertNoWorkloadUi('R71 desktop1280 expanded R4', snap, R69_FORBIDDEN_REST);
    assert.ok(!snap.leafTexts.some(text => text.startsWith('批次：')), 'R71 desktop: 展开未带批次项时面板没有批次标签');
    // 展开被阻塞的旧需求 R8：等待依据保留，但纯「等待 Rx」标签不再绘制，也无默认中/还差。
    snap = await clickRequirementRow(reqPanel, 'R8');
    assertExpandedRowLeaves('R71 desktop1280 expanded R8', snap, 'R8', ['仅被阻塞的旧需求', '等待 R2「旧数据：未填大小与剩余」：接口 onTurnAfter 的等待事实', '暂无进展备注', '标记完成', '取消需求']);
    assertNoWorkloadUi('R71 desktop1280 expanded R8', snap, R69_FORBIDDEN_REST);
    assert.ok(!snap.leafTexts.some(text => /^等待 R\d+$/.test(text)), 'R71 desktop: 任何状态都不显示纯「等待 Rx」标签（只保留展开详情里带目标标题的等待行）');
    // 展开已完成且带批次 R5：批次历史标签只在展开详情按需出现，显式 large/remaining 不显示，已结束无关单按钮。
    snap = await clickRequirementRow(reqPanel, 'R5');
    assertExpandedRowLeaves('R71 desktop1280 expanded R5', snap, 'R5', ['已完成：保留批次隐藏大小与还差', '批次：v0.3.4', '完成标准：验收通过', '暂无进展备注']);
    assertNoWorkloadUi('R71 desktop1280 expanded R5', snap, R69_FORBIDDEN_REST);
    assert.equal(await reqPanel.getByRole('button', { name: '标记完成 R5', exact: true }).count(), 0, 'R71 expanded done row has no close button');
    assert.equal(await reqPanel.getByRole('button', { name: '取消需求 R5', exact: true }).count(), 0, 'R71 expanded done row has no cancel button');
    // R174：被并入子项不再作为底部分割线下的独立行；主条目展开的「已合并：R7」已在 R1 断言，绝无确认卡跳转按钮。
    assert.equal(snap.rows.R7, undefined, 'R71/R174 desktop: merged child R7 hidden from flat list');
    assert.equal(await reqPanel.getByRole('button', { name: /去处理确认卡/ }).count(), 0, 'R174: no confirmation-card jump button');
  });
  await check('派单176 R71: 390 宽真实无头浏览器——显式大小与非空 remaining 仍不出现于折叠/展开态，折叠行标题列仅 1 个子节点即标题 Text、触屏行高 44、长文本零溢出', async () => {
    await page.setViewportSize({ width: 390, height: 700 });
    await page.evaluate(() => { window.fixture.unmountWorkbench(); window.fixture.removeRequirements('a1'); });
    await page.locator('[data-workbench-host]').waitFor({ state: 'detached' });
    await page.evaluate(items => { window.fixture.removeGoal('a1'); window.fixture.seedRequirements('a1', items); window.fixture.mountWorkbench(); }, R69_ITEMS);
    const reqPanel = page.locator('[data-testid="requirement-checklist-panel"]');
    await reqPanel.waitFor({ state: 'visible' });
    const collapsed = await snapshotReqPanel();
    // 390 窄屏 compact：每行只剩标题且行高恰为触屏原生最小 44。
    assertTitleOnlyCollapsed('R71 mobile390 collapsed', collapsed, R69_ITEMS, R69_ORDER, { minRowHeight: 44, exactHeight: true });
    assertNoWorkloadUi('R71 mobile390 collapsed', collapsed, R69_FORBIDDEN_REST);
    assert.ok(!collapsed.leafTexts.some(text => /^等待 R\d/.test(text)), 'R71 mobile390 collapsed: no 等待 Rx label');
    assert.ok(!collapsed.leafTexts.some(text => text.startsWith('批次：')), 'R71 mobile390 collapsed: no 批次 label');
    assert.ok(!collapsed.leafTexts.some(text => text.startsWith('已并入 ')), 'R71 mobile390 collapsed: no 已并入 label');
    assert.deepEqual(collapsed.wrapRows, [], 'R71 mobile390 collapsed: no meta wrap rows');
    let overflow = await r66Overflow();
    assert.ok(overflow.ok && overflow.width >= 380, 'R71 mobile390 collapsed must fill width without overflow: ' + JSON.stringify(overflow));
    await mkdir(evidenceDir, { recursive: true });
    await page.locator(REQ_SHELL).screenshot({ path: join(evidenceDir, 'r71-mobile390-collapsed.png') });
    // 展开带批次的显式小项 R1：详情换行不溢出，仍无小/还差。
    let snap = await clickRequirementRow(reqPanel, 'R1');
    assertExpandedRowLeaves('R71 mobile390 expanded R1', snap, 'R1', ['显式小项：大小与还差都展示', '已合并：R7', '批次：v0.3.4', '完成标准：v0.3.4 实测通过', '正在收尾', '标记完成', '取消需求']);
    assertNoWorkloadUi('R71 mobile390 expanded R1', snap, R69_FORBIDDEN_REST);
    overflow = await r66Overflow();
    assert.ok(overflow.ok, 'R71 mobile390 expanded R1 must wrap without horizontal overflow: ' + JSON.stringify(overflow));
    snap = await snapshotReqPanel();
    assert.equal(snap.rows.R7, undefined, 'R71/R174 mobile: merged child R7 hidden from flat list');
    await page.evaluate(() => { window.fixture.unmountWorkbench(); window.fixture.removeRequirements('a1'); });
    await page.locator('[data-workbench-host]').waitFor({ state: 'detached' });
    await page.setViewportSize({ width: 1280, height: 900 });
  });
  // ---- 派单 169（R66）：真实无头浏览器桌面与 390 宽——按剩余工作量排序不变；R71 起折叠/展开均不画大小/还差/等待标签，展开仍见依据 ----
  const R66_REQ_ITEMS = [
    { title: '旧数据：沿用原字段的需求', status: 'pending', latestNote: '旧备注', staleTurns: 77, revision: 8 },
    { title: '目标续跑重构：状态机、停顿重试、单轨化、切号守卫与远程等待核验的超长标题会完整换行而不截断', status: 'in_progress', size: 'large', remaining: '收敛续跑竞态并补齐回归测试', doneWhen: '目标状态机全量回归通过', latestNote: '正在重构', staleTurns: 12 },
    { title: '多选卡片脱离续跑重构单独发版', status: 'in_progress', size: 'small', remaining: '只差发版与实测', doneWhen: 'v0.3.2 实测通过' },
    { title: '手机端需求面板底抽屉', status: 'waiting', size: 'medium', remaining: '等用户确认验收窗口' },
    { title: '灵动岛改用官方会话状态判定', status: 'pending', size: 'medium', remaining: '补全官方状态桶映射' },
    { title: '需求清单按剩余工作量排序与依赖依据', status: 'pending', size: 'medium', remaining: '实现排序、依赖校验与面板展示', blockedBy: [{ id: 'R2', evidence: '接口 onTurnAfter 回报时目标续跑仍占用' }, { id: 'R5', evidence: '改同一处代码：shared/requirements.ts' }] },
    { title: '跨主机派单提示词并行与瓶颈规则', status: 'pending', size: 'small', remaining: '等目标续跑状态先稳定', blockedBy: [{ id: 'R2', evidence: '接口 onTurnAfter 的等待事实' }] },
    { title: 'SDK 门禁母版同步与发版回收清单', status: 'pending', size: 'large', remaining: '同步三份门禁母版、核对依赖锁定、更新变更记录与旧版本回收清单，并等待上游发布后再实测全部路径' },
  ];
  const R66_ADVANCEABLE_ORDER = ['R3', 'R1', 'R5', 'R2', 'R8', 'R7', 'R4', 'R6'];
  const R66_FORBIDDEN_REST = ['收敛续跑竞态并补齐回归测试', '只差发版与实测', '等用户确认验收窗口', '补全官方状态桶映射', '实现排序、依赖校验与面板展示', '等目标续跑状态先稳定', '同步三份门禁母版'];
  await check('派单169 R66；派单171 R69；派单176 R71 修订: 桌面真实无头浏览器——排序不变、折叠与展开均不画大小/还差/等待/批次/已并入标签，折叠行只剩标题且零溢出，展开仍见阻塞依据/关单按钮', async () => {
    await page.setViewportSize({ width: 1200, height: 900 });
    await page.evaluate(items => {
      window.fixture.removeGoal('a1');
      window.fixture.removeRequirements('a1');
      window.fixture.seedRequirements('a1', items);
      window.fixture.mountWorkbench();
    }, R66_REQ_ITEMS);
    const reqPanel = page.locator('[data-testid="requirement-checklist-panel"]');
    await reqPanel.waitFor({ state: 'visible' });
    const collapsed = await snapshotReqPanel();
    // 排序不变：可推进小项/旧数据默认中照常参与；R71 折叠行只剩 [状态图标 + 标题]。
    assertTitleOnlyCollapsed('R66 desktop1200 collapsed', collapsed, R66_REQ_ITEMS, R66_ADVANCEABLE_ORDER, { minRowHeight: 32 });
    assertNoWorkloadUi('R66 desktop1200 collapsed', collapsed, R66_FORBIDDEN_REST);
    assert.ok(!collapsed.leafTexts.some(text => /^等待 R\d/.test(text)), 'R66 collapsed: 等待 Rx 标签不再显示');
    assert.ok(!collapsed.leafTexts.some(text => text.startsWith('批次：') || text.startsWith('已并入 ')), 'R66 collapsed: 无批次/已并入视觉标签');
    // 折叠态不泄漏依据/完成标准/旧停滞数/remaining 原文（R66 经 R71 修订：旧数据与显式项都不画元信息）。
    const panelText = collapsed.panelText;
    for (const hidden of ['等待 R2「', '等待 R5「', '完成标准：', '停滞', '接口 onTurnAfter 回报时目标续跑仍占用', 'R99', '批次：', '已并入 R']) assert.ok(!panelText.includes(hidden), `R66 collapsed rows must not show ${hidden}`);
    await mkdir(evidenceDir, { recursive: true });
    await page.locator(REQ_SHELL).screenshot({ path: join(evidenceDir, 'r66-desktop-collapsed.png') });
    // 真实点击被阻塞项 R6 展开：逐条显示依据与备注/关单按钮；展开态同样无大小/还差/纯等待标签。
    let snap = await clickRequirementRow(reqPanel, 'R6');
    assertExpandedRowLeaves('R66 desktop1200 expanded R6', snap, 'R6', ['需求清单按剩余工作量排序与依赖依据', '等待 R2「目标续跑重构：状态机、停顿重试、单轨化、切号守卫与远程等待核验的超长标题会完整换行而不截断」：接口 onTurnAfter 回报时目标续跑仍占用', '等待 R5「灵动岛改用官方会话状态判定」：改同一处代码：shared/requirements.ts', '暂无进展备注', '标记完成', '取消需求']);
    assertNoWorkloadUi('R66 desktop1200 expanded R6', snap, R66_FORBIDDEN_REST);
    assert.ok(!snap.leafTexts.some(text => /^等待 R\d+(、R\d+)*$/.test(text)), 'R66 expanded: 不再绘制纯「等待 Rx、Ry」标签');
    await reqPanel.getByText('等待 R2「目标续跑重构：状态机、停顿重试、单轨化、切号守卫与远程等待核验的超长标题会完整换行而不截断」：接口 onTurnAfter 回报时目标续跑仍占用', { exact: true }).waitFor({ state: 'visible' });
    await reqPanel.getByText('等待 R5「灵动岛改用官方会话状态判定」：改同一处代码：shared/requirements.ts', { exact: true }).waitFor({ state: 'visible' });
    assert.equal(await reqPanel.getByText(/^等待 R\d+「/).count(), 2, 'exactly the expanded row evidence lines with target titles');
    // 其他行仍折叠只剩标题（如 R2 显式 large + remaining + doneWhen）。
    assertTitleOnlyRow('R66 desktop1200 expanded R6 other rows', snap, R66_REQ_ITEMS, 'R2');
    const overflow = await r66Overflow();
    assert.ok(overflow.ok, 'desktop expanded panel must not overflow horizontally: ' + JSON.stringify(overflow));
    await page.locator(REQ_SHELL).screenshot({ path: join(evidenceDir, 'r66-desktop-expanded.png') });
  });
  await check('派单169 R66；派单176 R71 修订: 390 宽真实无头浏览器——长标题/120字剩余/多个等待/旧数据折叠只剩标题且触屏行高≥44、完整换行零溢出，展开依据仍可见无大小/还差', async () => {
    await page.setViewportSize({ width: 390, height: 700 });
    await page.evaluate(() => { window.fixture.unmountWorkbench(); window.fixture.removeRequirements('a1'); });
    await page.locator('[data-workbench-host]').waitFor({ state: 'detached' });
    await page.evaluate(items => { window.fixture.removeGoal('a1'); window.fixture.seedRequirements('a1', items); window.fixture.mountWorkbench(); }, R66_REQ_ITEMS);
    const reqPanel = page.locator('[data-testid="requirement-checklist-panel"]');
    await reqPanel.waitFor({ state: 'visible' });
    const collapsed = await snapshotReqPanel();
    assertTitleOnlyCollapsed('R66 mobile390 collapsed', collapsed, R66_REQ_ITEMS, R66_ADVANCEABLE_ORDER, { minRowHeight: 44 });
    assertNoWorkloadUi('R66 mobile390 collapsed', collapsed, R66_FORBIDDEN_REST);
    assert.ok(!collapsed.leafTexts.some(text => text.startsWith('批次：') || text.startsWith('已并入 ') || /^等待 R\d/.test(text)), 'R66 mobile390 collapsed: no meta badges/labels');
    let overflow = await r66Overflow();
    assert.ok(overflow.ok && overflow.width >= 380, '390-wide collapsed panel must fill viewport width and not overflow: ' + JSON.stringify(overflow));
    const metrics = await page.evaluate(() => {
      const shell = document.querySelector('[data-testid="requirement-shell"]').getBoundingClientRect();
      const panel = document.querySelector('[data-testid="requirement-checklist-panel"]').getBoundingClientRect();
      const scroll = document.querySelector('[data-testid="requirement-checklist-panel"] [data-scrollview="true"]');
      return { shellHeight: shell.height, shellWidth: shell.width, panelWidth: panel.width, panelTop: panel.top, shellTop: shell.top, scrollHeight: scroll.scrollHeight, clientHeight: scroll.clientHeight };
    });
    // 无多余留白：面板铺满 390 宽、顶端不额外留大空白；原生 440 限高内可滚/贴合，绝不被截断。
    assert.ok(metrics.panelWidth >= 380 && metrics.panelWidth <= 390, 'panel width fills narrow viewport: ' + JSON.stringify(metrics));
    assert.ok(metrics.shellHeight <= 441 && metrics.shellHeight >= 300, 'shell height clamped to native <=440: ' + JSON.stringify(metrics));
    assert.ok(metrics.scrollHeight >= metrics.clientHeight && metrics.shellHeight <= 441, 'content bounded by native 440 limit: ' + JSON.stringify(metrics));
    assert.ok(!collapsed.panelText.includes('等待 R'), 'collapsed by default: no waiting evidence lines');
    await mkdir(evidenceDir, { recursive: true });
    await page.locator(REQ_SHELL).screenshot({ path: join(evidenceDir, 'r66-mobile390-collapsed.png') });
    await scrollToBottom('[data-testid="requirement-checklist-panel"]');
    await page.waitForTimeout(80);
    const bottomIds = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="requirement-checklist-panel"]');
      const shell = document.querySelector('[data-testid="requirement-shell"]').getBoundingClientRect();
      return [...panel.querySelectorAll('[role="button"]')].filter(el => {
        const r = el.getBoundingClientRect();
        return /^R\d+ /.test(el.getAttribute('aria-label') || '') && r.height > 0 && r.top >= shell.top - 1 && r.bottom <= shell.bottom + 1;
      }).map(el => (el.getAttribute('aria-label') || '').split(' ')[0]);
    });
    assert.ok(bottomIds.includes('R6') && bottomIds.includes('R4'), 'blocked and waiting rows reachable at bottom: ' + JSON.stringify(bottomIds));
    await page.locator(REQ_SHELL).screenshot({ path: join(evidenceDir, 'r66-mobile390-bottom.png') });
    // 真实点击 R6 展开：390 宽依据完整换行，仍无大小/还差。
    let snap = await clickRequirementRow(reqPanel, 'R6');
    assertExpandedRowLeaves('R66 mobile390 expanded R6', snap, 'R6', ['需求清单按剩余工作量排序与依赖依据', '等待 R2「目标续跑重构：状态机、停顿重试、单轨化、切号守卫与远程等待核验的超长标题会完整换行而不截断」：接口 onTurnAfter 回报时目标续跑仍占用', '等待 R5「灵动岛改用官方会话状态判定」：改同一处代码：shared/requirements.ts', '暂无进展备注', '标记完成', '取消需求']);
    assertNoWorkloadUi('R66 mobile390 expanded R6', snap, R66_FORBIDDEN_REST);
    await reqPanel.getByText('等待 R2「目标续跑重构：状态机、停顿重试、单轨化、切号守卫与远程等待核验的超长标题会完整换行而不截断」：接口 onTurnAfter 回报时目标续跑仍占用', { exact: true }).waitFor({ state: 'visible' });
    await reqPanel.getByText('等待 R5「灵动岛改用官方会话状态判定」：改同一处代码：shared/requirements.ts', { exact: true }).waitFor({ state: 'visible' });
    overflow = await r66Overflow();
    assert.ok(overflow.ok, '390-wide expanded evidence must wrap without horizontal overflow: ' + JSON.stringify(overflow));
    await page.locator(REQ_SHELL).screenshot({ path: join(evidenceDir, 'r66-mobile390-expanded.png') });
    await page.evaluate(() => { window.fixture.unmountWorkbench(); window.fixture.removeRequirements('a1'); });
    await page.locator('[data-workbench-host]').waitFor({ state: 'detached' });
    await page.setViewportSize({ width: 1200, height: 900 });
  });
  // ---- 派单 169 追加一（R67）：批次/已并入标签 R71 起只进展开详情；已并入收在已关闭区、展开看原要求、不溢出 ----
  const R67_ITEMS = [
    { title: '多选卡片：多选与提交', status: 'in_progress', size: 'small', remaining: '只差发版与实测', doneWhen: 'v0.3.3 实测通过', latestNote: '正在收尾', area: 'session-workbench', batch: 'v0.3.3' },
    { title: '卡片样式：与宿主主题一致', status: 'cancelled', mergedInto: 'R1', size: 'small', remaining: '样式回归', detail: '被并入原文B：浅深主题、滚动条、选择态全部保留', doneWhen: '浅深主题可读性达标', latestNote: '被并入历史SH', area: 'session-workbench', batch: 'v0.3.3' },
    { title: '需求清单合并编批与依赖改指', status: 'pending', size: 'medium', remaining: '接入合并校验与面板批次标签', area: 'session-workbench', batch: 'v0.3.3' },
    { title: '旧数据：沿用原字段的需求', status: 'pending' },
    { title: '已独立完成', status: 'done', size: 'large', doneWhen: '独立验收通过' },
    { title: '等用户确认验收窗口', status: 'waiting', size: 'medium', remaining: '等用户确认' },
  ];
  const R67_ORDER = ['R1', 'R3', 'R4', 'R6', 'R5', 'R2'];
  // R6 的标题本身含「等用户确认验收窗口」：其 remaining「等用户确认」由「还差：」前缀断言与逐行只剩标题锁定，不做裸子串匹配。
  const R67_FORBIDDEN_REST = ['只差发版与实测', '样式回归', '接入合并校验与面板批次标签'];
  const R67_EXPANDED_MERGED = [
    '卡片样式：与宿主主题一致',
    '原要求：被并入原文B：浅深主题、滚动条、选择态全部保留',
    '批次：v0.3.3',
    '已并入 R1',
    '完成标准：浅深主题可读性达标',
    '被并入历史SH',
  ];
  const r67PanelChecks = async (label, minRowHeight) => {
    const reqPanel = page.locator('[data-testid="requirement-checklist-panel"]');
    await reqPanel.waitFor({ state: 'visible' });
    const snap = await snapshotReqPanel();
    // 同批不改变剩余工作量顺序；已并入沉底。R71 折叠态：R1/R3 的批次、R2 的已并入/批次、显式大小/还差全部不进列表。
    assertTitleOnlyCollapsed(`${label} R67 collapsed`, snap, R67_ITEMS, R67_ORDER, { minRowHeight, exactHeight: true });
    assertNoWorkloadUi(`${label} R67 collapsed`, snap, R67_FORBIDDEN_REST);
    assert.ok(!snap.leafTexts.some(text => text.startsWith('批次：') || text.startsWith('已并入 ')), `${label}: collapsed rows keep batch/merged history hidden`);
    assert.deepEqual(snap.wrapRows, [], `${label}: no meta/history wrap row before expand`);
    assert.equal(snap.rows.R2, undefined, `${label}: R174 merged child hidden from flat list; summarized on main R1`);
    assert.equal(snap.rows.R1.ariaLabel, 'R1 多选卡片：多选与提交，进行中', `${label}: open row accessibility label`);
    return reqPanel;
  };
  await check('派单169 追加一 R67；派单176 R71 修订: 桌面真实无头浏览器——折叠只列标题不显示批次/已并入，已并入收在已关闭区，展开可见原要求/批次/已并入历史标签/完成标准且零溢出', async () => {
    await page.setViewportSize({ width: 1200, height: 900 });
    await page.evaluate(items => {
      window.fixture.removeGoal('a1'); window.fixture.removeRequirements('a1');
      window.fixture.seedRequirements('a1', items); window.fixture.mountWorkbench();
    }, R67_ITEMS);
    const reqPanel = await r67PanelChecks('desktop1200', 32);
    let overflow = await r66Overflow();
    assert.ok(overflow.ok, 'desktop R67 collapsed must not overflow: ' + JSON.stringify(overflow));
    await mkdir(evidenceDir, { recursive: true });
    await page.locator(REQ_SHELL).screenshot({ path: join(evidenceDir, 'r67-desktop-collapsed.png') });
    let snap = await snapshotReqPanel();
    assert.equal(snap.rows.R2, undefined, 'R174 desktop: merged child R2 is not an independent flat row');
    // 再展开开放目标 R1：自己的批次只进详情，完成标准/最新备注/关单按钮齐全，仍无小/还差/原要求。
    snap = await clickRequirementRow(reqPanel, 'R1');
    assertExpandedRowLeaves('R67 desktop1200 expanded open R1', snap, 'R1', ['多选卡片：多选与提交', '已合并：R2', '批次：v0.3.3', '完成标准：v0.3.3 实测通过', '正在收尾', '标记完成', '取消需求']);
    assertNoWorkloadUi('R67 desktop1200 expanded open R1', snap, R67_FORBIDDEN_REST);
    assert.ok(!snap.rows.R1.frameLeaves.some(text => text.startsWith('原要求：')), 'open target never shows 原要求');
    overflow = await r66Overflow();
    assert.ok(overflow.ok, 'desktop R67 expanded open target must not overflow: ' + JSON.stringify(overflow));
  });
  await check('派单169 追加一 R67；派单176 R71 修订: 390 宽真实无头浏览器——折叠只剩标题且触屏行高 44 零溢出，展开已并入项/开放项详情完整可读（批次/已并入历史标签只在展开出现）', async () => {
    await page.setViewportSize({ width: 390, height: 700 });
    await page.evaluate(() => { window.fixture.unmountWorkbench(); window.fixture.removeRequirements('a1'); });
    await page.locator('[data-workbench-host]').waitFor({ state: 'detached' });
    await page.evaluate(items => { window.fixture.removeGoal('a1'); window.fixture.seedRequirements('a1', items); window.fixture.mountWorkbench(); }, R67_ITEMS);
    const reqPanel = await r67PanelChecks('mobile390', 44);
    let overflow = await r66Overflow();
    assert.ok(overflow.ok && overflow.width >= 380, '390 R67 collapsed must fill width without overflow: ' + JSON.stringify(overflow));
    await mkdir(evidenceDir, { recursive: true });
    await page.locator(REQ_SHELL).screenshot({ path: join(evidenceDir, 'r67-mobile390-collapsed.png') });
    let snap = await snapshotReqPanel();
    assert.equal(snap.rows.R2, undefined, 'R174 mobile: merged child R2 hidden; no orphan row under divider');
    await page.evaluate(() => { window.fixture.unmountWorkbench(); window.fixture.removeRequirements('a1'); });
    await page.locator('[data-workbench-host]').waitFor({ state: 'detached' });
    await page.setViewportSize({ width: 1200, height: 900 });
  });
  // ---- 派单 171（R69）→ 派单 176（R71）：面板元信息克制展示彻底收敛为「列表只列标题」；历史标签/依据只在展开详情 ----
  await check('派单171 R69；派单176 R71 修订: 桌面真实无头浏览器——显式大小/还差、等待/批次/已并入标签一律不绘制，折叠行只剩标题且标题列仅标题 Text，零溢出', async () => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.evaluate(items => {
      window.fixture.removeGoal('a1');
      window.fixture.removeRequirements('a1');
      window.fixture.seedRequirements('a1', items);
      window.fixture.mountWorkbench();
    }, R69_ITEMS);
    const reqPanel = page.locator('[data-testid="requirement-checklist-panel"]');
    await reqPanel.waitFor({ state: 'visible' });
    const snap = await snapshotReqPanel();
    assertTitleOnlyCollapsed('R69 desktop1280 collapsed', snap, R69_ITEMS, R69_ORDER, { minRowHeight: 32, exactHeight: true });
    assertNoWorkloadUi('R69 desktop1280 collapsed', snap, R69_FORBIDDEN_REST);
    assert.ok(!snap.leafTexts.some(text => /^等待 R\d/.test(text) || text.startsWith('批次：') || text.startsWith('已并入 ')), 'R69 desktop1280 collapsed: no waiting/batch/merged meta labels');
    assert.deepEqual(snap.wrapRows, [], 'R69 desktop1280 collapsed: no meta wrap rows');
    const overflow = await r66Overflow();
    assert.ok(overflow.ok, 'desktop R69 panel must not overflow horizontally: ' + JSON.stringify(overflow));
    assert.ok(!snap.panelText.includes('等待 R'), 'collapsed rows keep evidence hidden');
    await mkdir(evidenceDir, { recursive: true });
    await page.locator(REQ_SHELL).screenshot({ path: join(evidenceDir, 'r69-desktop-collapsed.png') });
  });
  await check('派单171 R69；派单176 R71 修订: 390 宽真实无头浏览器——折叠只剩标题且触屏行高 44、零溢出，展开已并入项仍显示原要求/批次/已并入历史标签/判据/备注且无大小/还差/关单按钮', async () => {
    await page.setViewportSize({ width: 390, height: 700 });
    await page.evaluate(() => { window.fixture.unmountWorkbench(); window.fixture.removeRequirements('a1'); });
    await page.locator('[data-workbench-host]').waitFor({ state: 'detached' });
    await page.evaluate(items => { window.fixture.removeGoal('a1'); window.fixture.seedRequirements('a1', items); window.fixture.mountWorkbench(); }, R69_ITEMS);
    const reqPanel = page.locator('[data-testid="requirement-checklist-panel"]');
    await reqPanel.waitFor({ state: 'visible' });
    const collapsed = await snapshotReqPanel();
    assertTitleOnlyCollapsed('R69 mobile390 collapsed', collapsed, R69_ITEMS, R69_ORDER, { minRowHeight: 44, exactHeight: true });
    assertNoWorkloadUi('R69 mobile390 collapsed', collapsed, R69_FORBIDDEN_REST);
    assert.ok(!collapsed.leafTexts.some(text => /^等待 R\d/.test(text) || text.startsWith('批次：') || text.startsWith('已并入 ')), 'R69 mobile390 collapsed: no waiting/batch/merged meta labels');
    assert.deepEqual(collapsed.wrapRows, [], 'R69 mobile390 collapsed: no meta wrap rows');
    let overflow = await r66Overflow();
    assert.ok(overflow.ok && overflow.width >= 380, '390 R69 panel must fill width without overflow: ' + JSON.stringify(overflow));
    await mkdir(evidenceDir, { recursive: true });
    await page.locator(REQ_SHELL).screenshot({ path: join(evidenceDir, 'r69-mobile390-collapsed.png') });
    // R174：已并入来源 R7 不再在底部分割线下成行；只在主需求 R1 展开的「已合并：R7」中汇总。
    let snap = await snapshotReqPanel();
    assert.equal(snap.rows.R7, undefined, '390 R69/R174: merged child R7 hidden from flat list');
    assert.ok(!snap.leafTexts.some(text => text.startsWith('已并入 ')), '390 R69/R174: no orphan merged label under divider');
    await page.evaluate(() => { window.fixture.unmountWorkbench(); window.fixture.removeRequirements('a1'); });
    await page.locator('[data-workbench-host]').waitFor({ state: 'detached' });
    await page.setViewportSize({ width: 1200, height: 900 });
  });
  // ---- 242-SW 独立热修：正式入口补齐 requirement-checklist.live + 诚实降级 + 视图 revision/updatedAt 变动后刷新 ----
  const verifyRequirementLiveInEdge = async ({ tag, width, height }) => {
    const ASSIGNEE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const panelSel = '[data-testid="requirement-checklist-panel"]';
    const sublineSel = id => `[data-testid="requirement-live-subline-${id}"]`;
    const sublineText = async id => (await page.locator(sublineSel(id)).textContent() ?? '').trim();
    const waitSubline = async (id, expected) => {
      await page.waitForFunction(({ id, expected }) => (document.querySelector(`[data-testid="requirement-live-subline-${id}"]`)?.textContent ?? '').trim() === expected, { id, expected });
    };
    const waitLiveCalls = async count => {
      await page.waitForFunction(n => window.fixture.requirementLiveCalls.length === n, count);
    };
    const bumpR1 = async () => page.evaluate(() => {
      const f = window.fixture;
      const doc = f.requirementDoc('a1');
      const next = {
        ...doc,
        updatedAt: doc.updatedAt + 1,
        items: doc.items.map(item => item.id === 'R1' ? { ...item, revision: item.revision + 1, updatedAt: item.updatedAt + 1, latestNote: '视图推进 ' + (item.revision + 1) } : item),
      };
      f.setAgentMetadata('a1', { 'session-workbench-requirements': next });
    });
    await page.setViewportSize({ width, height });
    await page.evaluate(({ ASSIGNEE }) => {
      const f = window.fixture;
      f.removeGoal('a1');
      f.removeRequirements('a1');
      f.resetRequirementLive();
      // 首次读取在途：运行事实先扣住，验证未返回前不闪现「暂未派单」。
      f.requirementLiveQueue.push({
        hold: true,
        facts: {
          observedAt: 1000, controllerRunning: false, activeChoiceCardIds: [],
          runningAssignees: { R1: [{ agentId: ASSIGNEE, hostId: 'srv_home', hostLabel: '家-pc' }] },
          coverage: { complete: true, timedOut: false, unobservedHosts: [] },
        },
      });
      f.seedRequirements('a1', [
        { title: '热修执行项', status: 'in_progress', assignees: [ASSIGNEE] },
        { title: '未登记进行项', status: 'in_progress' },
        { title: '待排期项', status: 'pending' },
      ]);
      f.mountWorkbench();
    }, { ASSIGNEE });
    const reqPanel = page.locator(panelSel);
    await reqPanel.waitFor({ state: 'visible' });
    await waitSubline('R1', '已派单 · 状态未取到');
    assert.equal(await sublineText('R2'), '已开工 · 暂未派单', `${tag}: 未登记 assignees 的进行中项保持原样`);
    assert.equal((await sublineText('R1')).includes('暂未派单'), false, `${tag}: 首次读取未返回不得闪现暂未派单`);
    assert.equal((await page.evaluate(() => window.fixture.requirementLiveCalls)).length, 1, `${tag}: 挂载只发一次 live`);

    // 返回真实运行事实：执行中 · 主机名（单机 hostLabel）。
    await page.evaluate(() => window.fixture.releaseRequirementLive());
    await waitSubline('R1', '执行中 · 家-pc');
    await mkdir(evidenceDir, { recursive: true });
    await page.screenshot({ path: join(evidenceDir, `sw-live-${tag}-running.png`) });
    await page.waitForTimeout(180);
    assert.equal((await page.evaluate(() => window.fixture.requirementLiveCalls)).length, 1, `${tag}: 无视图变化时不得轮询 live`);
    let overflow = await r66Overflow();
    assert.ok(overflow.ok, `${tag}: 执行中副行零横向溢出: ${JSON.stringify(overflow)}`);

    // 视图 revision/updatedAt 变动 + live 读取失败 → 重新读取一次并诚实显示状态未取到。
    await page.evaluate(() => window.fixture.requirementLiveQueue.push({ error: 'requirement live unavailable (edge simulated)' }));
    await bumpR1();
    await waitLiveCalls(2);
    await waitSubline('R1', '已派单 · 状态未取到');
    assert.equal(await sublineText('R2'), '已开工 · 暂未派单', `${tag}: 降级不影响未登记 assignees 的进行中项`);
    await page.screenshot({ path: join(evidenceDir, `sw-live-${tag}-status-unknown.png`) });
    overflow = await r66Overflow();
    assert.ok(overflow.ok, `${tag}: 状态未取到副行零横向溢出: ${JSON.stringify(overflow)}`);

    // 再次变动 + coverage 完整且确无运行会话 → 才允许已开工暂未派单。
    await page.evaluate(() => window.fixture.requirementLiveQueue.push({
      facts: {
        observedAt: 2000, controllerRunning: false, activeChoiceCardIds: [], runningAssignees: { R1: [] },
        coverage: { complete: true, timedOut: false, unobservedHosts: [] },
      },
    }));
    await bumpR1();
    await waitLiveCalls(3);
    await waitSubline('R1', '已开工 · 暂未派单');
    assert.equal(await sublineText('R2'), '已开工 · 暂未派单');
    await page.screenshot({ path: join(evidenceDir, `sw-live-${tag}-awaiting-complete.png`) });

    // 再次变动 + 完整覆盖观测到换到另一台主机执行 → 刷新为执行中 · 新主机名。
    await page.evaluate(({ ASSIGNEE }) => window.fixture.requirementLiveQueue.push({
      facts: {
        observedAt: 3000, controllerRunning: false, activeChoiceCardIds: [],
        runningAssignees: { R1: [{ agentId: ASSIGNEE, hostId: 'srv_company', hostLabel: '公司-pc' }] },
        coverage: { complete: true, timedOut: false, unobservedHosts: [] },
      },
    }), { ASSIGNEE });
    await bumpR1();
    await waitLiveCalls(4);
    await waitSubline('R1', '执行中 · 公司-pc');
    await page.screenshot({ path: join(evidenceDir, `sw-live-${tag}-running-company.png`) });
    overflow = await r66Overflow();
    assert.ok(overflow.ok, `${tag}: 状态刷新后仍零横向溢出: ${JSON.stringify(overflow)}`);

    // 真实状态写动作（标记完成）改变需求视图 → 自动再读一次 live；R1 关闭后不再有副行。
    await page.getByRole('button', { name: 'R1 热修执行项，进行中', exact: true }).click();
    await page.getByRole('button', { name: '标记完成 R1', exact: true }).click();
    await page.getByRole('button', { name: 'R1 热修执行项，已完成', exact: true }).waitFor({ state: 'visible' });
    await waitLiveCalls(5);
    assert.equal(await page.locator(sublineSel('R1')).count(), 0, `${tag}: 已完成行不再渲染 live 副行`);
    assert.equal(await sublineText('R2'), '已开工 · 暂未派单', `${tag}: 未登记项仍保持原样`);
    await page.screenshot({ path: join(evidenceDir, `sw-live-${tag}-after-status-change.png`) });
    await page.evaluate(() => {
      window.fixture.unmountWorkbench();
      window.fixture.removeRequirements('a1');
      window.fixture.removeGoal('a1');
      window.fixture.resetRequirementLive();
    });
    await page.locator('[data-workbench-host]').waitFor({ state: 'detached' });
    await page.setViewportSize({ width: 1200, height: 900 });
  };
  await check('242-SW 热修 需求面板 live 真实 Edge 桌面 1280：在途不闪现暂未派单、执行中·主机名、失败诚实状态未取到、完整覆盖才暂未派单、revision/updatedAt 与真实状态写后刷新一次且无轮询零溢出', async () => {
    await verifyRequirementLiveInEdge({ tag: 'desktop1280', width: 1280, height: 900 });
  });
  await check('242-SW 热修 需求面板 live 真实 Edge 移动 390：在途不闪现暂未派单、执行中·主机名、失败诚实状态未取到、完整覆盖才暂未派单、revision/updatedAt 与真实状态写后刷新一次且无轮询零溢出', async () => {
    await verifyRequirementLiveInEdge({ tag: 'mobile390', width: 390, height: 844 });
  });
  // ---- R187 r2：视图变化重读期间保留旧成功事实的肯定结论，真实 Edge 逐宽度验证可见序列零闪烁 ----
  const verifyStaleLiveRefreshInEdge = async ({ tag, width, height }) => {
    const ASSIGNEE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const sublineText = async id => (await page.locator(`[data-testid="requirement-live-subline-${id}"]`).textContent() ?? '').trim();
    const waitSubline = async (id, expected) => {
      await page.waitForFunction(({ id, expected }) => (document.querySelector(`[data-testid="requirement-live-subline-${id}"]`)?.textContent ?? '').trim() === expected, { id, expected });
    };
    await page.setViewportSize({ width, height });
    await page.evaluate(({ ASSIGNEE }) => {
      const f = window.fixture;
      f.removeGoal('a1');
      f.removeRequirements('a1');
      f.resetRequirementLive();
      f.requirementLiveQueue.push({
        hold: true,
        facts: {
          observedAt: 4000, controllerRunning: true, activeChoiceCardIds: [],
          runningAssignees: { R1: [{ agentId: ASSIGNEE, hostId: 'srv_home', hostLabel: '家-pc' }] },
          coverage: { complete: true, timedOut: false, unobservedHosts: [] },
        },
      });
      f.seedRequirements('a1', [
        { title: '在执行任务', status: 'in_progress', assignees: [ASSIGNEE] },
        { title: '主控推进任务', status: 'in_progress' },
      ]);
      f.mountWorkbench();
    }, { ASSIGNEE });
    await page.locator('[data-testid="requirement-checklist-panel"]').waitFor({ state: 'visible' });
    await waitSubline('R1', '已派单 · 状态未取到');
    await waitSubline('R2', '已开工 · 暂未派单');
    await page.evaluate(() => window.fixture.releaseRequirementLive());
    await waitSubline('R1', '执行中 · 家-pc');
    await waitSubline('R2', '主控推进中');
    // 从首次肯定结论稳定后开始观察真实 DOM 文案变化（相邻同值不重复记录）。
    await page.evaluate(() => {
      const read = () => ['R1', 'R2'].map(id => (document.querySelector(`[data-testid="requirement-live-subline-${id}"]`)?.textContent ?? '∅').trim());
      window.__r187LiveTrace = [read()];
      const panel = document.querySelector('[data-testid="requirement-checklist-panel"]');
      window.__r187LiveObserver = new MutationObserver(() => {
        const next = read();
        const trace = window.__r187LiveTrace;
        if (next.join('|') !== trace[trace.length - 1].join('|')) trace.push(next);
      });
      window.__r187LiveObserver.observe(panel, { subtree: true, childList: true, characterData: true });
    });
    // 第二次 live 被门闩扣住；推进视图 revision/updatedAt 触发重读。
    await page.evaluate(() => window.fixture.requirementLiveQueue.push({
      hold: true,
      facts: {
        observedAt: 5000, controllerRunning: true, activeChoiceCardIds: [],
        runningAssignees: { R1: [{ agentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', hostId: 'srv_company', hostLabel: '公司-pc' }] },
        coverage: { complete: true, timedOut: false, unobservedHosts: [] },
      },
    }));
    await page.evaluate(() => {
      const f = window.fixture;
      const doc = f.requirementDoc('a1');
      const next = {
        ...doc,
        updatedAt: doc.updatedAt + 1,
        items: doc.items.map(item => ({ ...item, revision: item.revision + 1, updatedAt: item.updatedAt + 1 })),
      };
      f.setAgentMetadata('a1', { 'session-workbench-requirements': next });
    });
    await page.waitForFunction(() => window.fixture.requirementLiveCalls.length === 2);
    await page.waitForTimeout(140);
    // 刷新在途：两条旧成功肯定结论都保持原样，不出现中间否定/未知帧。
    assert.equal(await sublineText('R1'), '执行中 · 家-pc', `${tag}: 刷新在途 R1 不得闪回状态未取到`);
    assert.equal(await sublineText('R2'), '主控推进中', `${tag}: 刷新在途 R2 不得闪回暂未派单`);
    let trace = await page.evaluate(() => window.__r187LiveTrace);
    assert.deepEqual(trace, [['执行中 · 家-pc', '主控推进中']], `${tag}: 刷新在途可见序列零闪烁`);
    await mkdir(evidenceDir, { recursive: true });
    await page.screenshot({ path: join(evidenceDir, `sw-live-r2-${tag}-refresh-pending.png`) });
    // 新结果落定：一次性替换为新主机；主控推进中保持。
    await page.evaluate(() => window.fixture.releaseRequirementLive());
    await waitSubline('R1', '执行中 · 公司-pc');
    await waitSubline('R2', '主控推进中');
    await page.waitForTimeout(100);
    trace = await page.evaluate(() => window.__r187LiveTrace);
    assert.deepEqual(trace, [['执行中 · 家-pc', '主控推进中'], ['执行中 · 公司-pc', '主控推进中']], `${tag}: 刷新落定前后真实可见文案序列无中间态`);
    assert.equal(trace.flat().some(text => text.includes('状态未取到') || text.includes('暂未派单')), false, `${tag}: 可见序列绝不含否定/未知闪回`);
    const overflow = await r66Overflow();
    assert.ok(overflow.ok, `${tag}: r2 刷新后零横向溢出: ${JSON.stringify(overflow)}`);
    await page.screenshot({ path: join(evidenceDir, `sw-live-r2-${tag}-refresh-settled.png`) });
    await page.evaluate(() => {
      window.__r187LiveObserver?.disconnect();
      delete window.__r187LiveObserver;
      delete window.__r187LiveTrace;
      window.fixture.unmountWorkbench();
      window.fixture.removeRequirements('a1');
      window.fixture.removeGoal('a1');
      window.fixture.resetRequirementLive();
    });
    await page.locator('[data-workbench-host]').waitFor({ state: 'detached' });
    await page.setViewportSize({ width: 1200, height: 900 });
  };
  await check('R187 r2 真实 Edge 桌面 1280：视图变化重读期间保留旧成功肯定事实——执行中不闪回状态未取到、主控推进中不闪回暂未派单，新结果落定一次替换', async () => {
    await verifyStaleLiveRefreshInEdge({ tag: 'desktop1280', width: 1280, height: 900 });
  });
  await check('R187 r2 真实 Edge 移动 390：视图变化重读期间保留旧成功肯定事实——执行中不闪回状态未取到、主控推进中不闪回暂未派单，新结果落定一次替换', async () => {
    await verifyStaleLiveRefreshInEdge({ tag: 'mobile390', width: 390, height: 844 });
  });
  // ---- R189：「等合适时机」副行 + 可选 8 字短原因；桌面/390 × 浅/深真实排版测量 ----
  const verifyWindowWaitReasonInEdge = async ({ tag, width, height }) => {
    // R189 使用独立的全新真实 Edge 页：不继承更早批注/选区用例留在原页面上的悬浮层，截图只含需求面板本身。
    const page = await browser.newPage({ viewport: { width, height } });
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.stack ?? error.message));
    page.on('console', msg => { if (msg.type() === 'error') pageErrors.push(msg.text()); });
    try {
    await page.goto(url);
    await page.waitForSelector('[data-ca-scope]');
    const measureSubline = (id, expected) => page.evaluate(({ id, expected }) => {
      const outer = document.querySelector(`[data-testid="requirement-live-subline-${id}"]`);
      if (!outer) return { ok: false, reason: 'outer missing' };
      const outerText = (outer.textContent ?? '').trim();
      // RN Web 的 Text 渲染为叶子元素（内部只有文本节点）；取文本完全等于期望值的最内层元素测宽。
      const leaves = [...outer.querySelectorAll('*')].filter(el => (el.textContent ?? '').trim() === expected && el.children.length === 0);
      const leaf = leaves.length > 0 ? leaves[leaves.length - 1] : null;
      if (!leaf) return { ok: false, reason: 'leaf missing', outerText, html: outer.outerHTML.slice(0, 600) };
      const range = document.createRange();
      range.selectNodeContents(leaf);
      const lineRects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
      const tops = [...new Set(lineRects.map(rect => Math.round(rect.top * 10) / 10))];
      const leafRect = leaf.getBoundingClientRect();
      const outerRect = outer.getBoundingClientRect();
      const panel = document.querySelector('[data-testid="requirement-checklist-panel"]');
      const panelRect = panel.getBoundingClientRect();
      const shell = document.querySelector('[data-testid="requirement-shell"]');
      const style = getComputedStyle(leaf);
      return {
        ok: true,
        outerText,
        leafText: leaf.textContent,
        scrollWidth: leaf.scrollWidth,
        clientWidth: leaf.clientWidth,
        outerScrollWidth: outer.scrollWidth,
        outerClientWidth: outer.clientWidth,
        lineRectCount: lineRects.length,
        distinctLineTops: tops.length,
        leafRect: { left: leafRect.left, right: leafRect.right, top: leafRect.top, bottom: leafRect.bottom, width: leafRect.width, height: leafRect.height },
        outerRect: { left: outerRect.left, right: outerRect.right, top: outerRect.top, bottom: outerRect.bottom, width: outerRect.width, height: outerRect.height },
        panelRect: { left: panelRect.left, right: panelRect.right, top: panelRect.top, bottom: panelRect.bottom, width: panelRect.width, height: panelRect.height },
        fontSize: style.fontSize,
        lineHeight: style.lineHeight,
        fontWeight: style.fontWeight,
        color: style.color,
        whiteSpace: style.whiteSpace,
        textOverflow: style.textOverflow,
        overflow: style.overflow,
        shellBackground: shell ? getComputedStyle(shell).backgroundColor : null,
        viewport: { width: innerWidth, height: innerHeight },
      };
    }, { id, expected });
    const expected = {
      R1: '等合适时机',
      R2: '等合适时机 · 等你下班',
      R3: '等合适时机 · 任务收尾等你下班',
      R4: '总括追踪',
    };
    await page.setViewportSize({ width, height });
    const themeEvidence = [];
    for (const mode of ['light', 'dark']) {
      await page.evaluate(({ mode }) => {
        const f = window.fixture;
        f.unmountWorkbench();
        f.removeGoal('a1');
        f.removeRequirements('a1');
        f.resetRequirementLive();
        f.setTheme(mode);
      }, { mode });
      await page.locator('[data-workbench-host]').waitFor({ state: 'detached' });
      // 清掉更早真实批注用例可能遗留的页面选区/悬浮菜单，保证主题截图干净且不遮挡文本测量。
      await page.evaluate(() => { window.getSelection()?.removeAllRanges(); });
      await page.mouse.move(4, 4);
      await page.evaluate(() => {
        const f = window.fixture;
        f.seedRequirements('a1', [
          // 旧数据：只有长文本，绝不能被猜成原因。
          { title: '旧数据不猜原因', status: 'pending', wakeExempt: 'window_wait', latestNote: '暂不开工：等你下班', remaining: '任务收尾等你下班' },
          { title: '短原因等待', status: 'pending', wakeExempt: 'window_wait', windowWaitReason: '等你下班' },
          // 最长 8 个汉字原因：390 手机与桌面、浅色与深色都必须单行完整显示。
          { title: '最长八字符原因', status: 'pending', wakeExempt: 'window_wait', windowWaitReason: '任务收尾等你下班' },
          { title: '总括父需求', status: 'pending', wakeExempt: 'umbrella' },
        ]);
        f.mountWorkbench();
      });
      await page.locator('[data-testid="requirement-checklist-panel"]').waitFor({ state: 'visible' });
      for (const [id, text] of Object.entries(expected)) {
        await page.waitForFunction(({ id, text }) => (document.querySelector(`[data-testid="requirement-live-subline-${id}"]`)?.textContent ?? '').trim() === text, { id, text });
      }
      await page.waitForTimeout(160);
      const measurements = {};
      for (const [id, text] of Object.entries(expected)) {
        const m = await measureSubline(id, text);
        assert.ok(m.ok, `${tag}/${mode} R${id} 可测量: ${JSON.stringify(m)}`);
        measurements[id] = m;
        assert.equal(m.outerText, text, `${tag}/${mode} R${id} 副行整行文本完整无省略号`);
        assert.equal((m.leafText ?? '').trim(), text, `${tag}/${mode} R${id} 文本叶子完整`);
        assert.ok(m.scrollWidth <= m.clientWidth, `${tag}/${mode} R${id} scrollWidth ${m.scrollWidth} 不得大于 clientWidth ${m.clientWidth}`);
        assert.ok(m.outerScrollWidth <= m.outerClientWidth, `${tag}/${mode} R${id} 副行容器 scrollWidth ${m.outerScrollWidth} 不得大于 clientWidth ${m.outerClientWidth}`);
        assert.equal(m.distinctLineTops, 1, `${tag}/${mode} R${id} 必须单行显示，实际行顶 ${m.distinctLineTops}`);
        const lineHeight = Number.parseFloat(m.lineHeight);
        assert.ok(Number.isFinite(lineHeight) && m.leafRect.height <= lineHeight + 2, `${tag}/${mode} R${id} 文本高度 ${m.leafRect.height} 不得超过单行行高 ${m.lineHeight}`);
        assert.ok(m.leafRect.left >= m.panelRect.left - 1 && m.leafRect.right <= m.panelRect.right + 1, `${tag}/${mode} R${id} 文本矩形 ${JSON.stringify(m.leafRect)} 必须在面板 ${JSON.stringify(m.panelRect)} 内`);
        assert.ok(m.leafRect.right <= m.viewport.width + 1 && m.leafRect.bottom <= m.viewport.height + 1, `${tag}/${mode} R${id} 必须在视口内可见`);
        assert.ok(!m.outerText.includes('…') && !m.outerText.includes('...'), `${tag}/${mode} R${id} 不得出现省略号`);
      }
      const panelText = await page.locator('[data-testid="requirement-checklist-panel"]').innerText();
      assert.ok(!panelText.includes('等外部窗口'), `${tag}/${mode} 面板不得再出现旧文案`);
      const overflow = await r66Overflow(page);
      assert.ok(overflow.ok, `${tag}/${mode} 面板零横向溢出: ${JSON.stringify(overflow)}`);
      // 主题确实切换：记录颜色/背景供报告核对（浅深不得同值）。
      themeEvidence.push({ mode, shellBackground: measurements.R3.shellBackground, textColor: measurements.R3.color });
      console.log(`R189_EDGE_EVIDENCE ${JSON.stringify({ tag, mode, width, height, measurements })}`);
      await mkdir(evidenceDir, { recursive: true });
      await page.locator(REQ_SHELL).screenshot({ path: join(evidenceDir, `r189-${tag}-${mode}.png`) });
    }
    assert.notEqual(themeEvidence[0].shellBackground, themeEvidence[1].shellBackground, `${tag} 浅色/深色主题背景必须实际切换`);
    assert.notEqual(themeEvidence[0].textColor, themeEvidence[1].textColor, `${tag} 浅色/深色副行文字色必须实际切换`);
    await page.evaluate(() => {
      const f = window.fixture;
      f.setTheme('light');
      f.unmountWorkbench();
      f.removeRequirements('a1');
      f.removeGoal('a1');
      f.resetRequirementLive();
    });
    await page.locator('[data-workbench-host]').waitFor({ state: 'detached' });
    await page.setViewportSize({ width: 1200, height: 900 });
    assert.deepEqual(pageErrors, [], `${tag} 独立 R189 真实 Edge 页零 pageerror/console.error`);
    } finally {
      await page.close();
    }
  };
  await check('R189 真实 Edge 桌面 1280 浅色/深色：无原因与有原因副行显示「等合适时机 · 原因」，最长 8 字原因单行完整无省略号、scrollWidth≤clientWidth、零横溢并截图', async () => {
    await verifyWindowWaitReasonInEdge({ tag: 'desktop1280', width: 1280, height: 900 });
  });
  await check('R189 真实 Edge 手机 390×844 浅色/深色：无原因与有原因副行显示「等合适时机 · 原因」，最长 8 字原因单行完整无省略号、scrollWidth≤clientWidth、零横溢并截图', async () => {
    await verifyWindowWaitReasonInEdge({ tag: 'mobile390', width: 390, height: 844 });
  });
  // ---- 派单 106-A：桌面端边界与异常用例（全屏编辑屏空白禁用/面板只读反向锁定/保存失败保留草稿/暂停继续切换与失败/加载与清除失败错误态）----
  await check('派单106-A G9: 全屏编辑屏空白/纯空白输入禁用「保存目标」，有效输入恢复可用', async () => {
    await page.evaluate(() => { window.fixture.seedGoal('a1', '全屏编辑屏原始目标'); window.fixture.mountGoalEdit(); });
    const input = page.getByRole('textbox', { name: '会话目标全文' });
    await input.waitFor({ state: 'visible' });
    const save = page.getByRole('button', { name: '保存会话目标', exact: true });
    await input.fill('');
    assert.equal(await save.isDisabled(), true, 'empty draft disables save');
    await input.fill('   ');
    assert.equal(await save.isDisabled(), true, 'whitespace-only draft disables save');
    await input.fill('有效目标文本');
    assert.equal(await save.isDisabled(), false);
    await page.evaluate(() => { window.fixture.unmountGoalEdit(); window.fixture.removeGoal('a1'); });
    await page.locator('[data-goal-edit-host]').waitFor({ state: 'detached' });
  });
  await check('派单106-A G10: 面板只读反向锁定——查看/确认清除双态零输入框/零保存/零通知开关，取消清除零 update RPC', async () => {
    await page.evaluate(({ shortGoal }) => { window.fixture.seedGoal('a1', shortGoal); window.fixture.mountWorkbench(); }, { shortGoal: SHORT_GOAL });
    await goalPanel().waitFor({ state: 'visible' });
    const updatesBefore = await page.evaluate(() => window.fixture.goalCalls.filter(c => c.action === 'update').length);
    const assertReadOnly = async () => {
      assert.equal(await page.getByRole('textbox', { name: '会话目标全文' }).count(), 0);
      assert.equal(await page.getByRole('button', { name: '编辑会话目标', exact: true }).count(), 0);
      assert.equal(await page.getByRole('button', { name: '保存会话目标', exact: true }).count(), 0);
      assert.equal(await page.getByRole('button', { name: '取消编辑会话目标', exact: true }).count(), 0);
      assert.equal(await page.getByRole('switch', { name: '保存后立即通知会话按新目标执行' }).count(), 0);
      assert.equal(await goalPanel().locator('[data-markdown="true"]').count(), 1);
    };
    await assertReadOnly(); // 查看态
    await page.getByRole('button', { name: '清除会话目标', exact: true }).click();
    await page.getByRole('button', { name: '确认清除会话目标', exact: true }).waitFor({ state: 'visible' });
    await assertReadOnly(); // 确认清除态
    await page.getByRole('button', { name: '取消清除', exact: true }).click();
    await assertReadOnly(); // 回到查看态
    await goalPanel().getByText(SHORT_GOAL).waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => window.fixture.goalCalls.filter(c => c.action === 'update').length), updatesBefore);
  });
  await check('派单106-A G11: 全屏编辑屏保存 RPC 失败脱敏提示错误且保留用户草稿不丢', async () => {
    await page.evaluate(() => { window.fixture.seedGoal('a1', '全屏编辑屏原始目标'); window.fixture.mountGoalEdit(); });
    await page.evaluate(() => window.fixture.failNextGoalRpc('宿主暂时不可写 token=abcdefghijklmnop'));
    const input = page.getByRole('textbox', { name: '会话目标全文' });
    await input.waitFor({ state: 'visible' });
    await input.fill('失败时保留的草稿');
    await page.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.locator('[data-goal-edit-host]').getByText('[REDACTED]').waitFor({ state: 'visible' });
    assert.ok(!(await page.locator('[data-goal-edit-host]').textContent()).includes('abcdefghijklmnop'), 'the raw secret never renders');
    assert.equal(await input.inputValue(), '失败时保留的草稿', 'the draft survives the failed save');
    assert.equal(await input.count(), 1, 'save failure keeps the editor mounted');
    await page.evaluate(() => { window.fixture.unmountGoalEdit(); window.fixture.removeGoal('a1'); });
    await page.locator('[data-goal-edit-host]').waitFor({ state: 'detached' });
  });
  await check('派单79 G12: 暂停/继续连续切换；RPC 失败脱敏报错不崩且面板保持可用', async () => {
    // G11 全屏编辑屏用例结束时清理了目标：重新种入短目标（工作台壳体自 G10 起保持挂载）。
    await page.evaluate(({ shortGoal }) => window.fixture.seedGoal('a1', shortGoal), { shortGoal: SHORT_GOAL });
    await goalPanel().waitFor({ state: 'visible' });
    await page.getByRole('button', { name: '暂停目标模式', exact: true }).waitFor({ state: 'visible' });
    for (let i = 0; i < 2; i++) {
      await page.getByRole('button', { name: '暂停目标模式', exact: true }).click();
      await page.getByRole('button', { name: '继续目标模式', exact: true }).waitFor({ state: 'visible' });
      await page.getByRole('button', { name: '继续目标模式', exact: true }).click();
      await page.getByRole('button', { name: '暂停目标模式', exact: true }).waitFor({ state: 'visible' });
    }
    const counts = await page.evaluate(() => ({ pause: window.fixture.goalCalls.filter(c => c.action === 'pause').length, resume: window.fixture.goalCalls.filter(c => c.action === 'resume').length }));
    assert.ok(counts.pause >= 3 && counts.resume >= 3, `G6 once + twice here: ${JSON.stringify(counts)}`);
    await page.evaluate(() => window.fixture.failNextGoalRpc('暂停失败 token=abcdefghijklmnop'));
    await page.getByRole('button', { name: '暂停目标模式', exact: true }).click();
    await goalPanel().getByText('[REDACTED]').waitFor({ state: 'visible' });
    assert.ok(!(await goalPanel().textContent()).includes('abcdefghijklmnop'));
    await page.getByRole('button', { name: '暂停目标模式', exact: true }).waitFor({ state: 'visible' });
    // 失败后仍可用：再次暂停成功切「继续」。
    await page.getByRole('button', { name: '暂停目标模式', exact: true }).click();
    await page.getByRole('button', { name: '继续目标模式', exact: true }).waitFor({ state: 'visible' });
  });
  await check('派单79 G13: 加载态与清除失败错误态桌面边界内完整可见、无塌陷（R2-G5-04）', async () => {
    await page.evaluate(() => window.fixture.removeGoal('a1'));
    await goalPanel().getByText('正在读取会话目标…').waitFor({ state: 'visible' });
    let panel = await rectOf('[data-testid="session-goal-panel"]');
    assert.ok(panel.height > 0, 'loading state must never collapse');
    await assertVisibleInShell(goalPanel().getByText('正在读取会话目标…'));
    await page.evaluate(({ shortGoal }) => window.fixture.seedGoal('a1', shortGoal), { shortGoal: SHORT_GOAL });
    await goalPanel().getByText(SHORT_GOAL).waitFor({ state: 'visible' });
    await page.evaluate(() => window.fixture.failNextGoalRpc('目标已删除，但退出指令发送失败：宿主暂时不可用 token=abcdefghijklmnop', { clearGoal: true }));
    await page.getByRole('button', { name: '清除会话目标', exact: true }).click();
    await page.getByRole('button', { name: '确认清除会话目标', exact: true }).click();
    await goalPanel().getByText('目标已删除，但退出指令发送失败').waitFor({ state: 'visible' });
    const text = await goalPanel().textContent();
    assert.ok(text.includes('[REDACTED]'));
    assert.ok(!text.includes('abcdefghijklmnop'));
    assert.ok(!text.includes('正在读取会话目标'), 'no misleading loading placeholder');
    await assertVisibleInShell(page.getByRole('button', { name: '关闭目标面板', exact: true }));
    panel = await rectOf('[data-testid="session-goal-panel"]');
    assert.ok(panel.height > 0, 'error state must never collapse');
    await page.getByRole('button', { name: '关闭目标面板', exact: true }).click();
    await page.locator(GOAL_SHELL).waitFor({ state: 'detached' });
    await page.evaluate(() => { window.fixture.unmountWorkbench(); window.fixture.removeGoal('a1'); });
    await page.locator('[data-workbench-host]').waitFor({ state: 'detached' });
  });
  await check('派单100-C G16: 全屏编辑屏远程 revision+1——未保存草稿保留且温和提示；保存后提示清空；未修改草稿静默同步', async () => {
    // 种一个 revision 2 的生效目标并挂载全屏编辑屏（Command Center 路径）。
    await page.evaluate(() => { window.fixture.seedGoal('a1', '原始权威目标正文', { revision: 2 }); window.fixture.mountGoalEdit(); });
    const editHost = page.locator('[data-goal-edit-host]');
    const input = editHost.getByRole('textbox', { name: '会话目标全文' });
    await input.waitFor({ state: 'visible' });
    // 初始加载：编辑器同步权威正文（挂载时 goal 可能尚未到达，加载后必须静默补齐）。
    await page.waitForFunction(() => document.querySelector('[data-goal-edit-host] textarea')?.value === '原始权威目标正文');
    // 用户输入未保存草稿。
    await input.fill('用户正在编辑的草稿');
    // 模拟远程 revision+1（AI session_goal_update 或另一端编辑）：宿主写 metadata 后广播。
    await page.evaluate(() => {
      const doc = window.fixture.goalDoc('a1');
      window.fixture.seedGoal('a1', '远程更新后的最新正文', { revision: doc.revision + 1, history: [...(doc.history ?? []), { text: '远程更新后的最新正文', changeNote: 'AI 整理更新', source: 'ai', at: Date.now() }] });
    });
    // 草稿保留不丢弃 + 温和中文提示可见。
    await editHost.getByText('目标已被更新，已保留你的当前草稿，保存将覆盖最新正文').waitFor({ state: 'visible' });
    assert.equal(await input.inputValue(), '用户正在编辑的草稿', 'the unsaved draft must survive the remote revision bump');
    await page.screenshot({ path: join(evidenceDir, 'dispatch100c-goal-edit-remote-notice.png') });
    // 保存：update 携带用户草稿；成功后提示清空。
    await editHost.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(() => window.fixture.goalCalls.some(c => c.action === 'update' && c.text === '用户正在编辑的草稿'));
    await page.waitForFunction(() => !document.querySelector('[data-goal-edit-host]')?.textContent.includes('目标已被更新'));
    assert.equal(await input.inputValue(), '用户正在编辑的草稿');
    // 未修改草稿（draft === baseText）：再次远程更新静默同步最新正文，无提示。
    await page.evaluate(() => {
      const doc = window.fixture.goalDoc('a1');
      window.fixture.seedGoal('a1', '第二次远程静默更新', { revision: doc.revision + 1 });
    });
    await page.waitForFunction(() => document.querySelector('[data-goal-edit-host] textarea')?.value === '第二次远程静默更新');
    assert.equal(await editHost.getByText(/目标已被更新/).count(), 0, 'an unmodified draft syncs silently without a notice');
    await page.evaluate(() => { window.fixture.unmountGoalEdit(); window.fixture.removeGoal('a1'); });
    await page.locator('[data-goal-edit-host]').waitFor({ state: 'detached' });
  });
  await check('派单120-B G18 (SW-03): 清除目标保留 active:false/status:deleted/continuationCount:30 后打开全屏编辑屏——走设置会话目标与 action:set', async () => {
    await page.evaluate(() => {
      window.fixture.seedGoal('a1', '已清除的旧目标正文', { active: false, status: 'deleted', continuationCount: 30, origin: 'ai', loop: undefined });
      window.fixture.mountGoalEdit();
    });
    const editHost = page.locator('[data-goal-edit-host]');
    await editHost.getByText('设置会话目标').waitFor({ state: 'visible' });
    assert.ok(!(await editHost.textContent()).includes('编辑会话目标'), 'closed goal must not render edit mode');
    const input = editHost.getByRole('textbox', { name: '会话目标全文' });
    assert.equal(await input.inputValue(), '', 'closed goal must not prefill deleted text');
    const setBefore = await page.evaluate(() => window.fixture.goalCalls.filter(c => c.action === 'set').length);
    const updateBefore = await page.evaluate(() => window.fixture.goalCalls.filter(c => c.action === 'update').length);
    await input.fill('清除后新建的目标');
    await editHost.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(n => window.fixture.goalCalls.filter(c => c.action === 'set').length === n + 1, setBefore);
    assert.equal(await page.evaluate(() => window.fixture.goalCalls.filter(c => c.action === 'update').length), updateBefore, 'must use action:set, never update');
    const doc = await page.evaluate(() => window.fixture.goalDoc('a1'));
    assert.equal(doc.continuationCount, 0, 'new goal starts at continuationCount 0');
    assert.equal(doc.active, true);
    assert.equal(doc.text, '清除后新建的目标');
    await page.evaluate(() => { window.fixture.unmountGoalEdit(); window.fixture.removeGoal('a1'); });
    await page.locator('[data-goal-edit-host]').waitFor({ state: 'detached' });
  });
  // ---- 派单 89-B（R3-G4-01）：RPC 替身契约保真回归（对齐真实 engine.ts:324-351/517-557 与 service.ts:88-132）----
  // 直接驱动替身 RPC（与生产 useRpc 同一入口），验证 set 替换重置、update 历史新正文、set_status 完整契约。
  await check('派单89-B G14 / R109: set 仅活跃旧目标保留 createdAt/revision+1 并清旧执行事实；已关闭或归档旧目标重设为全新目标 createdAt=now、revision 仍递增', async () => {
    // R109（240-Q r2）：与 engine.buildActiveGoalDoc 同口径——仅 goalVisible(existing)（active 且未归档）
    // 沿用旧 createdAt 与旧文档基底；completed/deleted/cancelled/archived 旧目标从 newGoalDoc 同形 fresh 文档开始。
    const stale = {
      origin: 'ai', rationale: '旧理由', triggerMessageId: 'msg-old',
      history: [{ source: 'ai', changeNote: '旧修订', text: '更旧目标', at: 1 }],
      loop: { state: 'stalled', reason: 'user_paused', since: 1, attempts: 0, lastTurnId: 't-old' },
      paused: true,
      obstruction: { reason: 'turn_failed', since: 1 },
      retryPlan: { id: 'plan-old', at: 2, reason: 'turn_failed', failures: 2, firstFailureAt: 1, mode: 'transient' },
      failureStreak: { count: 2, firstFailureAt: 1, kind: 'transient' },
      recentContinuations: [1, 2],
      noProgressCount: 2,
      continuedTurnIds: ['t-old'],
      continuationIntent: { key: 'intent-old', turnId: 't-old', at: 1, messageId: 'session-workbench:goal-continue:a1:r1-c1-deadbeef:n1', text: '旧续跑', action: 'goal-continue', attempts: 1, lastAttemptAt: 1 },
      awaitingAutoTurn: true,
      autoTurn: { turnId: 't-old', requirementDigest: 'old-req', childDigest: 'old-child' },
      resumeRequestedAt: 1,
      lastSwitchId: 'switch-old',
      switchRelay: { id: 'provider:1:n1', at: 1 },
      remoteWait: { hosts: [{ serverId: 'srv-old', label: '旧主机', connectedAt: null }] },
      waitingLocal: true,
      requirementWake: { remindedFingerprint: 'fp-old', remindedAt: 1, remindedCount: 1, remindedTurnId: 't-old', pending: { fingerprint: 'fp-old', messageId: 'session-workbench:goal-requirement-wake:a1:fp-old:n1', text: '旧提醒', at: 1, attempts: 0, deadline: 2 } },
      lastTurn: { turnId: 't-old', outcome: 'failed', at: 1, message: '旧错误' },
      baselineTurnId: 't-old', baselineAt: 1,
      lastContinuedTurnId: 't-old', continuationCount: 7,
      lastActiveProvider: 'antigravity', lastActiveModel: 'gemini-old', maxContinuations: 30,
    };
    const seeded = await page.evaluate(({ stale }) => {
      const old = Date.now() - 60_000;
      return window.fixture.seedGoal('a1', '旧目标', { ...stale, revision: 4, createdAt: old, updatedAt: old });
    }, { stale });
    const doc = (await page.evaluate(() => window.fixture.callGoalRpc({ agentId: 'a1', action: 'set', text: '新目标' }))).goal;
    assert.equal(doc.continuationCount, 0, 'active replace must reset continuationCount to 0');
    assert.equal(doc.lastContinuedTurnId, null, 'active replace must reset lastContinuedTurnId');
    assert.equal(doc.nativeGoalProvider, null);
    assert.equal(doc.loop, undefined, 'active replace must clear legacy loop');
    assert.equal(doc.origin, 'user', 'panel set origin is user');
    assert.equal(doc.rationale, undefined);
    assert.equal(doc.triggerMessageId, undefined);
    assert.equal(doc.history, undefined, 'active replace must clear revision history');
    assert.equal(doc.revision, seeded.revision + 1);
    assert.equal(doc.createdAt, seeded.createdAt, 'active replace must preserve createdAt');
    assert.equal(doc.active, true); assert.equal(doc.status, 'active'); assert.equal(doc.archivedAt, null);
    assert.equal(doc.text, '新目标');
    // 活跃旧目标走 engine.clearExecutionFacts 全部清理项（暂停/阻碍/重试/等待/自动回合/需求守卫/旧回合基线）。
    assert.equal(doc.noProgressCount, 0, 'active replace must reset noProgressCount');
    for (const key of ['paused', 'obstruction', 'retryPlan', 'failureStreak', 'recentContinuations', 'continuedTurnIds', 'continuationIntent', 'awaitingAutoTurn', 'autoTurn', 'resumeRequestedAt', 'remoteWait', 'waitingLocal', 'requirementWake', 'lastTurn', 'baselineTurnId', 'baselineAt']) {
      assert.equal(doc[key], undefined, `active replace must clear ${key}`);
    }
    // 关闭（deleted/completed/cancelled）或归档旧目标：revision 单调递增、createdAt 取新 now、旧事实全部清空。
    await page.evaluate(() => window.fixture.callGoalRpc({ agentId: 'a1', action: 'delete' }));
    const deleted = await page.evaluate(() => window.fixture.goalDoc('a1'));
    assert.equal(deleted.active, false);
    const closedCases = [
      { label: 'deleted', patch: { active: false, status: 'deleted' }, archived: false },
      { label: 'completed', patch: { active: false, status: 'completed' }, archived: false },
      { label: 'cancelled', patch: { active: false, status: 'cancelled' }, archived: false },
      { label: 'archived', patch: { active: true, status: 'active' }, archived: true },
    ];
    const freshClearedKeys = ['loop', 'paused', 'obstruction', 'retryPlan', 'failureStreak', 'recentContinuations', 'continuedTurnIds', 'continuationIntent', 'awaitingAutoTurn', 'autoTurn', 'resumeRequestedAt', 'lastSwitchId', 'switchRelay', 'remoteWait', 'waitingLocal', 'requirementWake', 'lastTurn', 'baselineTurnId', 'baselineAt', 'rationale', 'triggerMessageId', 'history', 'maxContinuations'];
    for (const closedCase of closedCases) {
      const closed = await page.evaluate(({ stale, label, patch, archived }) => {
        const old = Date.now() - 120_000;
        return window.fixture.seedGoal('a1', `${label} 旧目标`, { ...stale, ...patch, archivedAt: archived ? old : null, revision: 9, createdAt: old, updatedAt: old });
      }, { stale, ...closedCase });
      const beforeReset = await page.evaluate(() => Date.now());
      const revived = (await page.evaluate(({ label }) => window.fixture.callGoalRpc({ agentId: 'a1', action: 'set', text: `${label} 新目标` }), { label: closedCase.label })).goal;
      assert.equal(revived.revision, closed.revision + 1, `${closedCase.label}: revision must stay monotonic`);
      assert.ok(revived.createdAt >= beforeReset, `${closedCase.label}: fresh goal createdAt must be the new now`);
      assert.ok(revived.createdAt > closed.createdAt, `${closedCase.label}: createdAt must not inherit the closed/archived old doc value`);
      assert.equal(revived.active, true); assert.equal(revived.status, 'active'); assert.equal(revived.archivedAt, null);
      assert.equal(revived.text, `${closedCase.label} 新目标`);
      assert.equal(revived.origin, 'user');
      assert.equal(revived.continuationCount, 0);
      assert.equal(revived.noProgressCount, 0);
      assert.equal(revived.lastContinuedTurnId, null);
      assert.equal(revived.nativeGoalProvider, null);
      assert.equal(revived.lastActiveProvider, null, `${closedCase.label}: fresh goal must not inherit old provider`);
      assert.equal(revived.lastActiveModel, null);
      for (const key of freshClearedKeys) assert.equal(revived[key], undefined, `${closedCase.label}: fresh goal must clear old ${key}`);
    }
    await page.evaluate(() => window.fixture.removeGoal('a1'));
  });
  await check('派单89-B G15: update 历史末条为新正文/默认 changeNote/上限 20/复活非生效文档/无文档拒绝（engine.control update 契约）', async () => {
    await page.evaluate(() => window.fixture.seedGoal('a1', '目标甲'));
    const r1 = (await page.evaluate(() => window.fixture.callGoalRpc({ agentId: 'a1', action: 'update', text: '目标乙', changeNote: '   ' }))).goal;
    const h1 = r1.history.at(-1);
    assert.equal(h1.text, '目标乙', 'history entry must carry the NEW text, not the old one');
    assert.equal(h1.changeNote, '用户手动编辑目标', 'whitespace changeNote falls back to the engine default');
    assert.equal(h1.source, 'user');
    assert.equal(typeof h1.at, 'number');
    assert.equal(r1.text, '目标乙');
    const r2 = (await page.evaluate(() => window.fixture.callGoalRpc({ agentId: 'a1', action: 'update', text: '目标丙', changeNote: '  第二次修订  ' }))).goal;
    assert.equal(r2.history.at(-1).text, '目标丙');
    assert.equal(r2.history.at(-1).changeNote, '第二次修订', 'changeNote is trimmed');
    // 历史上限 20：超出丢弃最旧。
    await page.evaluate(() => window.fixture.seedGoal('a1', '目标 v20', {
      history: Array.from({ length: 20 }, (_, i) => ({ source: 'user', changeNote: `第 ${i} 次修订`, text: `目标 v${i}`, at: i + 1 })),
    }));
    const capped = (await page.evaluate(() => window.fixture.callGoalRpc({ agentId: 'a1', action: 'update', text: '目标 v21', changeNote: '第 21 次修订' }))).goal;
    assert.equal(capped.history.length, 20, 'history keeps at most 20 entries');
    assert.equal(capped.history.at(-1).text, '目标 v21');
    assert.equal(capped.history[0].changeNote, '第 1 次修订', 'the oldest entry is dropped');
    // SW-03 契约修订：非生效文档必须被 update 拒绝（防旧计数/旧来源复活），不得复活。
    await page.evaluate(() => window.fixture.callGoalRpc({ agentId: 'a1', action: 'delete' }));
    const errClosed = await page.evaluate(async () => {
      try { await window.fixture.callGoalRpc({ agentId: 'a1', action: 'update', text: '复活正文' }); return null; }
      catch (e) { return e.message; }
    });
    assert.ok(errClosed && errClosed.includes('没有生效'), 'closed-doc update must reject with SW-03 message');
    assert.equal((await page.evaluate(() => window.fixture.goalDoc('a1'))).active, false);
    // 无文档 → 与引擎同文案拒绝。
    await page.evaluate(() => window.fixture.removeGoal('a1'));
    const err = await page.evaluate(async () => {
      try { await window.fixture.callGoalRpc({ agentId: 'a1', action: 'update', text: 'x' }); return null; }
      catch (e) { return e.message; }
    });
    assert.ok(err && err.includes('没有会话目标'), 'no-doc update must reject with the engine message');
    await page.evaluate(() => window.fixture.removeGoal('a1'));
  });
  await check('派单89-B R6: 需求 set_status 写 latestNote/同状态幂等/未知编号与已归档报错（service.setStatus 契约）', async () => {
    await page.evaluate(() => window.fixture.seedRequirements('a1', [
      { title: '需求一', status: 'in_progress' },
      { title: '需求二', status: 'pending' },
    ]));
    const errUnknown = await page.evaluate(async () => {
      try { await window.fixture.callRequirementRpc({ agentId: 'a1', action: 'set_status', itemId: 'R99', status: 'done' }); return null; }
      catch (e) { return e.message; }
    });
    assert.ok(errUnknown && errUnknown.includes('R99') && errUnknown.includes('R1') && errUnknown.includes('R2'), 'unknown id error must list valid ids');
    const v0 = await page.evaluate(() => window.fixture.callRequirementRpc({ agentId: 'a1', action: 'get' }));
    const before = v0.items.find(item => item.id === 'R1');
    const done = await page.evaluate(() => window.fixture.callRequirementRpc({ agentId: 'a1', action: 'set_status', itemId: 'R1', status: 'done' }));
    const r1 = done.items.find(item => item.id === 'R1');
    assert.equal(r1.status, 'done');
    assert.equal(r1.latestNote, '用户手动标记完成', 'done must write the fixed latestNote');
    assert.equal(r1.revision, before.revision + 1);
    const again = await page.evaluate(() => window.fixture.callRequirementRpc({ agentId: 'a1', action: 'set_status', itemId: 'R1', status: 'done' }));
    assert.equal(again.items.find(item => item.id === 'R1').revision, r1.revision, 'same-status must be idempotent (no revision bump)');
    const cancelled = await page.evaluate(() => window.fixture.callRequirementRpc({ agentId: 'a1', action: 'set_status', itemId: 'R2', status: 'cancelled' }));
    assert.equal(cancelled.items.find(item => item.id === 'R2').latestNote, '用户手动取消');
    // 已归档 → 明确中文拒绝。
    await page.evaluate(() => {
      const doc = window.fixture.requirementDoc('a1');
      window.fixture.setAgentMetadata('a1', { 'session-workbench-requirements': { ...doc, archivedAt: Date.now() } });
    });
    const errArchived = await page.evaluate(async () => {
      try { await window.fixture.callRequirementRpc({ agentId: 'a1', action: 'set_status', itemId: 'R1', status: 'done' }); return null; }
      catch (e) { return e.message; }
    });
    assert.ok(errArchived && errArchived.includes('已归档'), 'archived doc must reject');
    // 无文档 → 明确中文拒绝。
    await page.evaluate(() => window.fixture.removeRequirements('a1'));
    const errNoDoc = await page.evaluate(async () => {
      try { await window.fixture.callRequirementRpc({ agentId: 'a1', action: 'set_status', itemId: 'R1', status: 'done' }); return null; }
      catch (e) { return e.message; }
    });
    assert.ok(errNoDoc && errNoDoc.includes('不存在'), 'missing doc must reject');
    await page.evaluate(() => window.fixture.removeRequirements('a1'));
  });
  await mkdir(evidenceDir, { recursive: true });
  await page.screenshot({ path: join(evidenceDir, 'desktop-annotations.png') });
  await page.evaluate(() => { document.body.style.background = '#18181b'; document.body.style.color = '#f4f4f5'; document.querySelector('.composer').style.background = '#252529'; document.querySelectorAll('article').forEach(el => el.style.background = '#252529'); });
  await page.waitForTimeout(400); await page.screenshot({ path: join(evidenceDir, 'desktop-annotations-dark.png') });
  await check('closing the only drafted tab releases the observer and scroll capture', async () => {
    await page.waitForFunction(() => window.fixture.attachmentCount('a1', 's1') === 1);
    await page.evaluate(() => {
      window.__teardown = { scrollAdds: 0, scrollRemoves: 0, disconnects: 0 };
      const add = document.addEventListener.bind(document), remove = document.removeEventListener.bind(document);
      document.addEventListener = (type, listener, options) => {
        if (type === 'scroll' && options === true) window.__teardown.scrollAdds++;
        return add(type, listener, options);
      };
      document.removeEventListener = (type, listener, options) => {
        if (type === 'scroll' && options === true) window.__teardown.scrollRemoves++;
        return remove(type, listener, options);
      };
      const disconnect = MutationObserver.prototype.disconnect;
      MutationObserver.prototype.disconnect = function (...args) {
        window.__teardown.disconnects++;
        return disconnect.apply(this, args);
      };
    });
    await page.evaluate(() => window.fixture.closePanel());
    await page.waitForFunction(() => window.__teardown.scrollRemoves >= 1 && window.__teardown.disconnects >= 1);
    assert.equal(await page.locator('[data-host-panel="s1"]').count(), 0, 'the closed tab is gone');
    assert.equal(await page.locator('[data-host-panel="s2"][data-ca-scope]').count(), 1, 'the other host keeps its own tag and listeners');
    const opsBefore = await page.evaluate(() => window.fixture.storageOps.length);
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.fixture.storageOps.length), opsBefore, 'the closed tab performs no further host work');
  });
  // Re-mount the app so the final cleanup check owns a live panel again.
  await page.reload();
  await page.waitForSelector('[data-ca-scope]');
  await page.waitForFunction(() => window.fixture.attachmentCount('a1') === 1);
  await check('cleanup removes overlay, tags and registrations', async () => {
    await page.evaluate(() => { window.cleanupAnnotations(); window.fixture.cleanupHostB?.(); });
    await page.waitForFunction(() => document.querySelectorAll('[data-ca-owned]').length === 0);
    assert.equal(await page.locator('[data-ca-owned]').count(), 0);
    assert.equal(await page.locator('[data-ca-scope]').count(), 0);
    await pill().waitFor({ state: 'detached' });
    assert.equal(await pill().count(), 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(await page.evaluate(() => window.__toastErrors), []);
  });
  // ---- 派单 135-B R1：既有界面真实主题可读性自动断言（浅/深）+ 截图 ----
  // 旧 #444 替身文字色与背景同值，截图不可读（失真替身）。换真实 Paseo 0.22.2 令牌后，
  // 对每个可见文字节点按 WCAG 算对比度（正文 ≥4.5、次要 ≥3），浅/深两套都跑，阈值不得调低。
  // SW-R46-03：默认证据收回系统临时目录，绝不默认写入/覆写仓外战役证据；仅显式传 R1_EVIDENCE_DIR 才写指定路径。
  const r1EvidenceDir = process.env.R1_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-r1-evidence');
  await mkdir(r1EvidenceDir, { recursive: true });
  await page.reload();
  await page.waitForSelector('[data-ca-scope]');
  await page.evaluate(() => {
    window.fixture.seedGoal('a1', '### 目标\n- 完成多选卡片可读性根治\n- 真实主题令牌');
    window.fixture.seedRequirements('a1', [
      { title: '需求甲', detail: '正文内容', status: 'in_progress', doneWhen: '实测达成' },
      { title: '需求乙', detail: '另一条', status: 'pending' },
    ]);
    window.fixture.mountWorkbench();
  });
  await page.waitForSelector('[data-workbench-host]');
  for (const mode of ['light', 'dark']) {
    await check(`可读性（${mode}）：既有界面每个可见文字节点对比度达标（正文≥4.5/次要≥3）`, async () => {
      await page.evaluate(m => window.fixture.setTheme(m), mode);
      await page.waitForTimeout(200);
      const mutedRgb = hexToRgb((mode === 'dark' ? darkTheme : lightTheme).colors.foregroundMuted);
      const result = await page.evaluate(scanReadability, { mutedRgb, roots: ['[data-workbench-host]'] });
      assert.ok(result.scanned > 0, '应扫描到可见文字节点');
      assert.deepEqual(result.violations, [], `${mode} 主题可读性违规：${JSON.stringify(result.violations)}`);
      await page.screenshot({ path: join(r1EvidenceDir, `dev-${mode}.png`), fullPage: true });
    });
  }
  await page.evaluate(() => { window.fixture.setTheme('light'); window.fixture.unmountWorkbench(); window.fixture.removeGoal('a1'); window.fixture.removeRequirements('a1'); });
  await check('R139: 390 宽移动端批注写入失败含私有路径——错误像素可读且零路径', async () => {
    await page.setViewportSize({ width: 390, height: 700 });
    await page.evaluate(() => window.fixture.remountPanel());
    await page.waitForSelector('[data-ca-scope]');
    await page.evaluate(() => window.fixture.failNextStorageWrite('s1', "EBUSY: resource busy or locked, open 'E:\\私有 目录\\报告.pdf'"));
    await annotate('m2', '另一条消息', '移动端路径脱敏');
    await page.waitForFunction(() => document.querySelector('.ca-error')?.textContent);
    const info = await page.evaluate(() => { const el = document.querySelector('.ca-error'); const r = el.getBoundingClientRect(); return { text: el.textContent, height: r.height, width: r.width }; });
    assert.ok(info.text.includes('文件正被其他程序占用'), `fs Chinese: ${info.text}`);
    assert.ok(info.height > 0 && info.width > 0 && info.width <= 390, `pixels inside 390: ${JSON.stringify(info)}`);
    for (const f of ['EBUSY', 'E:\\', '私有 目录', '报告.pdf', 'resource busy']) assert.ok(!info.text.includes(f), `no leak ${f}: ${info.text}`);
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.setViewportSize({ width: 1200, height: 900 });
  });
  await check('R196 缺陷1 桌面真实无头浏览器: 活跃目标+待确认卡 idle 无子会话→底栏目标胶囊显示等待你确认（绝非续跑中）；running/waitingOn>0 保持运行中/等待子会话；提交/撤回/过期后恢复', async () => {
    const CHOICES_KEY = 'session-workbench-choices';
    const now = Date.now();
    const card = (patch = {}) => ({
      cardId: 'r196-c1', inputKey: 'r196-key', title: 'R196 真机回归：请确认下一步', mode: 'multi', allowNote: false,
      groups: [], items: [{ id: 'opt-a', label: '继续发布' }],
      actions: [{ id: 'send', label: '发送所选', kind: 'primary', submitsSelections: true }],
      createdAt: now, expiresAt: now + 5 * 60_000, submission: null, resolved: null,
      ...patch,
    });
    const doc = (patch = {}, docPatch = {}) => ({
      version: 1, agentId: 'a1', nextSeq: 2, archivedAt: null, updatedAt: Date.now(),
      cards: { 'r196-c1': card(patch) }, ...docPatch,
    });
    const goalPatch = { lastTurn: { turnId: 'r196-turn-ref', outcome: 'completed', at: now - 1_000 } };
    await page.evaluate(() => window.fixture.switchAgent('a1'));
    await page.waitForSelector('[data-testid="message-input-root"]');
    const goalPill = () => page.locator('[data-testid="message-input-root"] button[aria-label^="会话目标"]');
    const waitGoalLabel = label => page.waitForFunction(expected => document.querySelector('[data-testid="message-input-root"] button[aria-label^="会话目标"]')?.textContent?.trim() === expected, label, { timeout: 5000 });
    await page.evaluate(({ CHOICES_KEY, doc, goalPatch }) => {
      window.fixture.setAgentMetadata('a1', { [CHOICES_KEY]: doc });
      window.fixture.setAgentLive('a1', { status: 'idle', waitingOn: 0, localWaitingOn: 0, nextTurnPending: false, pendingPermissions: [] });
      window.fixture.seedGoal('a1', 'R196 真机回归目标：待确认时前端投影必须等待你确认', goalPatch);
    }, { CHOICES_KEY, doc: doc(), goalPatch });
    await goalPill().waitFor({ state: 'visible' });
    await waitGoalLabel('等待你确认');
    let pill = goalPill();
    assert.equal((await pill.innerText()).trim(), '等待你确认', '活跃目标+未回答卡 idle 无子会话：底栏目标胶囊必须显示等待你确认');
    let aria = await pill.getAttribute('aria-label');
    assert.ok(aria.includes('等待你确认'), `无障碍标签应包含等待你确认: ${aria}`);
    assert.ok(!aria.includes('即将继续') && !aria.includes('续跑中'), `绝不能仍显示即将继续/续跑中: ${aria}`);
    await page.screenshot({ path: join(evidenceDir, 'r196-goal-pill-waiting-user.png') });

    // running 并发推进：有待确认卡也保持运行中。
    await page.evaluate(() => window.fixture.setAgentLive('a1', { status: 'running', waitingOn: 0, localWaitingOn: 0, nextTurnPending: false, pendingPermissions: [] }));
    await waitGoalLabel('运行中');
    assert.ok((await goalPill().getAttribute('aria-label')).includes('运行中'));
    // waitingOn>0 等待子会话：保持等待子会话，不被卡片抢占。
    await page.evaluate(() => window.fixture.setAgentLive('a1', { status: 'idle', waitingOn: 1, localWaitingOn: 0, nextTurnPending: false, pendingPermissions: [] }));
    await waitGoalLabel('等待子会话');
    // 子会话结束 waitingOn 归零：回到等待你确认。
    await page.evaluate(() => window.fixture.setAgentLive('a1', { status: 'idle', waitingOn: 0, localWaitingOn: 0, nextTurnPending: false, pendingPermissions: [] }));
    await waitGoalLabel('等待你确认');

    // 提交落盘（submission 非空）→ 立即恢复正常续跑流转。
    await page.evaluate(({ CHOICES_KEY, nextDoc }) => {
      window.fixture.setAgentMetadata('a1', { [CHOICES_KEY]: nextDoc });
    }, { CHOICES_KEY, nextDoc: doc({
      submission: { action: 'send', selectedIds: ['opt-a'], messageId: 'r196-submit', submittedAt: now + 1, sendFailed: false },
    }, { updatedAt: now + 1 }) });
    await waitGoalLabel('续跑中');
    assert.equal(await goalPill().getAttribute('aria-label'), '会话目标 · 续跑中', '提交后 title 恢复短状态「续跑中」');
    // 撤回（resolved 非空）→ 待确认出现再消失，恢复续跑流转。
    await page.evaluate(({ CHOICES_KEY, nextDoc }) => {
      window.fixture.setAgentMetadata('a1', { [CHOICES_KEY]: nextDoc });
    }, { CHOICES_KEY, nextDoc: doc({}, { updatedAt: now + 2 }) });
    await waitGoalLabel('等待你确认');
    await page.evaluate(({ CHOICES_KEY, nextDoc }) => {
      window.fixture.setAgentMetadata('a1', { [CHOICES_KEY]: nextDoc });
    }, { CHOICES_KEY, nextDoc: doc({
      resolved: { at: now + 2, reason: 'answered_in_chat', note: '已在聊天回复' },
    }, { updatedAt: now + 3 }) });
    await waitGoalLabel('续跑中');
    // 过期自动退场：仅靠 recheckAt 定时重算（不修改 metadata），到期后自动恢复续跑流转。
    await page.evaluate(({ CHOICES_KEY, nextDoc }) => {
      window.fixture.setAgentMetadata('a1', { [CHOICES_KEY]: nextDoc });
    }, { CHOICES_KEY, nextDoc: doc({ expiresAt: Date.now() + 900 }, { updatedAt: now + 4 }) });
    await waitGoalLabel('等待你确认');
    await waitGoalLabel('续跑中');
    assert.equal(await goalPill().getAttribute('aria-label'), '会话目标 · 续跑中', '最近到期卡片过期后目标胶囊 title 恢复「会话目标 · 续跑中」，不再卡死在等待你确认');

    // 清理本用例 metadata，避免影响后续断言。
    await page.evaluate(({ CHOICES_KEY }) => {
      window.fixture.removeAgentMetadataKeys('a1', [CHOICES_KEY]);
      window.fixture.removeGoal('a1');
    }, { CHOICES_KEY });
  });

  await check('R111 桌面真实无头浏览器: 实时订阅出错立即退回状态未知（不把未知当0续跑），有界退避自动重建后恢复真实等待子任务状态', async () => {
    const goalPill = () => page.locator('[data-testid="message-input-root"] button[aria-label^="会话目标"]');
    const waitGoalLabel = (label, timeout = 5000) => page.waitForFunction(expected => document.querySelector('[data-testid="message-input-root"] button[aria-label^="会话目标"]')?.textContent?.trim() === expected, label, { timeout });
    await page.evaluate(() => {
      window.fixture.setAgentLive('a1', { status: 'idle', waitingOn: 0, localWaitingOn: 0, nextTurnPending: false, pendingPermissions: [] });
      window.fixture.seedGoal('a1', 'R111 真机回归目标：实时订阅断连重建前必须如实显示状态未知', {
        lastTurn: { turnId: 'r111-turn-ref', outcome: 'completed', at: Date.now() - 1_000 },
      });
    });
    await goalPill().waitFor({ state: 'visible' });
    await waitGoalLabel('续跑中');
    assert.equal(await goalPill().getAttribute('aria-label'), '会话目标 · 续跑中');
    const listCallsBefore = await page.evaluate(() => window.fixture.liveListCalls());
    // 已建立订阅触发 error：旧字段立即失效 → 状态未知，不得继续按 waitingOn=0 推断续跑/暂停。
    await page.evaluate(() => window.fixture.breakLiveSubscription('subscription dropped token=live-browser-secret'));
    await waitGoalLabel('状态未知');
    assert.equal((await goalPill().innerText()).trim(), '状态未知', '订阅出错后目标胶囊必须立即如实显示状态未知');
    assert.equal(await goalPill().getAttribute('aria-label'), '会话目标 · 状态未知');
    // 断连期间宿主真实状态变化为等待 2 个子会话；重试返回的全量快照应自动恢复为等待子任务。
    await page.evaluate(() => window.fixture.setAgentLive('a1', { status: 'idle', waitingOn: 2, localWaitingOn: 0, nextTurnPending: false, pendingPermissions: [] }));
    await waitGoalLabel('等待子会话', 6000);
    assert.equal(await goalPill().getAttribute('aria-label'), '会话目标 · 等待子会话');
    const listCallsAfter = await page.evaluate(() => window.fixture.liveListCalls());
    assert.ok(listCallsAfter > listCallsBefore, `出错后应自动重新 list({subscribe}) 重建：before=${listCallsBefore} after=${listCallsAfter}`);
    // 清理目标并还原实时字段，避免影响后续用例。
    await page.evaluate(() => {
      window.fixture.removeGoal('a1');
      window.fixture.setAgentLive('a1', { status: 'idle', waitingOn: 0, localWaitingOn: 0, nextTurnPending: false, pendingPermissions: [] });
    });
  });

  await check('R78 真实无头浏览器：PC 目标胶囊悬停 title 收敛为极简短标题（整篇 Markdown/目标原文永不进入 tooltip）；桌面 GoalPanel 对齐移动端清爽卡片（1280 浅/深色 + 390px 截图与属性对比）', async () => {
    await mkdir(evidenceDir, { recursive: true });
    const R78_GOAL = '### 发布目标\n\n- 完成桌面确认卡片可读性根治\n- **对齐移动端清爽卡片风格**\n- 长正文独立滚动且顶部操作栏固定\n\n' + '背景与验收细节：目标面板在桌面端也需要舒适的字号、留白与按钮高度，悬停胶囊不再弹出盖满半屏的原始 Markdown 文本。'.repeat(14);
    const r78Evidence = { goalText: R78_GOAL, states: {} };
    const measureR78 = async () => page.evaluate(() => {
      const panel = document.querySelector('[data-testid="session-goal-panel"]');
      const shell = document.querySelector('[data-testid="goal-shell"]');
      const pill = document.querySelector('[data-testid="message-input-root"] button[aria-label^="会话目标"]');
      const scroll = document.querySelector('[data-testid="goal-panel-scroll"]');
      const header = document.querySelector('[data-testid="goal-panel-header"]');
      const meta = document.querySelector('[data-testid="goal-panel-meta"]');
      const buttons = [...document.querySelectorAll('[data-testid="session-goal-panel"] [role="button"]')];
      const spans = [...panel.querySelectorAll('span')].filter(el => /^执行：|^已续跑 /.test(el.textContent ?? ''));
      const rect = el => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
      const cs = el => el ? getComputedStyle(el) : null;
      return {
        viewport: { width: innerWidth, height: innerHeight },
        panel: rect(panel), shell: rect(shell), pill: pill ? rect(pill) : null, header: rect(header), meta: rect(meta), scroll: rect(scroll),
        panelInline: panel ? { width: panel.style.width, maxWidth: panel.style.maxWidth, paddingLeft: cs(panel).paddingLeft, paddingRight: cs(panel).paddingRight, paddingBottom: cs(panel).paddingBottom, gap: cs(panel).gap, flex: cs(panel).flex, minHeight: cs(panel).minHeight } : null,
        shellBackground: shell ? cs(shell).backgroundColor : null,
        buttons: buttons.map(el => ({ label: el.getAttribute('aria-label'), height: el.getBoundingClientRect().height, minHeight: cs(el).minHeight, paddingTop: cs(el).paddingTop, paddingBottom: cs(el).paddingBottom, paddingLeft: cs(el).paddingLeft, paddingRight: cs(el).paddingRight, fontSize: cs([...el.querySelectorAll('span')].filter(s => !s.hasAttribute('data-icon') && (s.textContent ?? '').trim().length > 0).at(-1))?.fontSize, text: el.textContent })),
        metaFont: meta ? cs(meta).fontSize : null, metaText: meta?.textContent ?? null, headerScroll: header ? { scrollHeight: header.scrollHeight, clientHeight: header.clientHeight } : null,
        statusFonts: spans.map(el => ({ text: el.textContent, fontSize: cs(el).fontSize })),
        scrollMetrics: scroll ? { scrollHeight: scroll.scrollHeight, clientHeight: scroll.clientHeight, flex: cs(scroll).flex, overflowY: cs(scroll).overflowY, scrollTop: scroll.scrollTop } : null,
        markdownCount: panel.querySelectorAll('[data-markdown="true"]').length,
        markdownBlockTypes: [...panel.querySelectorAll('[data-md-block]')].map(el => el.getAttribute('data-md-block')),
        panelText: panel.textContent,
        pillAttr: pill ? { title: pill.getAttribute('aria-label'), label: pill.textContent.trim(), htmlTitle: pill.getAttribute('title') } : null,
        documentScrollWidth: document.documentElement.scrollWidth,
      };
    });
    const assertCardStyle = (m, tag, { mobile }) => {
      assert.ok(m.panel && m.panel.width > 0 && m.panel.height > 0, `${tag}: panel visible`);
      if (mobile) {
        assert.ok(m.panel.width >= 385 && m.panel.width <= 392, `${tag}: 390px 移动端卡片全宽，实际 ${m.panel.width}`);
        assert.equal(m.panelInline.maxWidth, '100%');
      } else {
        assert.ok(m.panel.width >= 420 && m.panel.width <= 440, `${tag}: 桌面舒适宽度 420–440，实际 ${m.panel.width}`);
        assert.ok(Math.abs(m.panel.width - 432) <= 1, `${tag}: 桌面卡片宽 432，实际 ${m.panel.width}`);
        assert.equal(m.panelInline.maxWidth, '72vw', `${tag}: 受 maxWidth 72vw 约束`);
      }
      assert.equal(m.panelInline.paddingLeft, '12px', `${tag}: 水平留白对齐移动端 12`);
      assert.equal(m.panelInline.paddingBottom, '8px', `${tag}: 底部留白 8`);
      assert.equal(m.panelInline.gap, '8px', `${tag}: 行间层次 gap 8`);
      assert.ok(m.shell && m.shell.height > 0 && m.shell.height <= 440.5, `${tag}: 宿主 440 边界内`);
      assert.equal(m.buttons.length, 2, `${tag}: 仅暂停/继续与清除两个正交按钮`);
      for (const b of m.buttons) {
        assert.ok(b.height >= 35.5, `${tag}: 按钮触控/鼠标统一高度 >=36，实际 ${b.height} (${b.label})`);
        assert.equal(b.minHeight, '36px');
        assert.equal(b.paddingTop, '8px');
        assert.equal(b.paddingBottom, '8px');
        assert.equal(b.fontSize, '13px', `${tag}: 按钮字号 13px (${b.label})`);
      }
      assert.equal(m.metaFont, '13px', `${tag}: 底部元信息字号 13px`);
      assert.ok(m.statusFonts.length >= 2 && m.statusFonts.every(s => s.fontSize === '13px'), `${tag}: 状态/续跑行字号 13px ${JSON.stringify(m.statusFonts)}`);
      assert.ok(m.header && m.meta && m.scroll, `${tag}: 三段骨架齐全`);
      assert.ok(m.header.bottom <= m.scroll.top + 2, `${tag}: 顶部操作栏固定在正文前`);
      assert.ok(m.scroll.bottom <= m.meta.top + 2, `${tag}: 底部元信息固定`);
      assert.equal(m.markdownCount, 1, `${tag}: 唯一官方 Markdown 正文`);
      assert.ok(m.markdownBlockTypes.includes('heading') && m.markdownBlockTypes.includes('list-item'), `${tag}: Markdown 块级渲染`);
      assert.ok(m.scrollMetrics && m.scrollMetrics.scrollHeight > m.scrollMetrics.clientHeight + 30, `${tag}: 长正文在独立滚动区内可滚动 ${JSON.stringify(m.scrollMetrics)}`);
      assert.equal(m.scrollMetrics.overflowY, 'auto');
      assert.ok(m.panelText.includes('发布目标') && m.panelText.includes('对齐移动端清爽卡片风格'), `${tag}: 正文渲染完整`);
      assert.ok(m.documentScrollWidth <= m.viewport.width + 1, `${tag}: 无横向溢出`);
      // R78 核心：悬浮 title 只含会话目标+短状态，绝不含原文/Markdown。
      assert.ok(m.pillAttr, `${tag}: 目标胶囊在位`);
      assert.equal(m.pillAttr.title, '会话目标 · 运行中', `${tag}: title 极简短标题`);
      assert.equal(m.pillAttr.label, '运行中', `${tag}: 可见文案仍短状态`);
      assert.ok(m.pillAttr.title.length <= 24 && !m.pillAttr.title.includes('###') && !m.pillAttr.title.includes('发布目标') && !m.pillAttr.title.includes('验收细节'), `${tag}: title 不含整篇目标/Markdown`);
      assert.ok(m.pillAttr.htmlTitle === null || m.pillAttr.htmlTitle === m.pillAttr.title, `${tag}: 无额外长原生 tooltip`);
    };

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.evaluate(() => { window.fixture.setTheme('light'); window.fixture.unmountWorkbench(); });
    await page.waitForTimeout(80);
    await page.evaluate(({ text }) => {
      window.fixture.setAgentLive('a1', { status: 'running', pendingPermissions: [], waitingOn: 0, localWaitingOn: 0, nextTurnPending: false });
      window.fixture.setAgentStatus('a1', 'running');
      window.fixture.seedGoal('a1', text, { origin: 'ai', rationale: '用户要求持续执行并记录留痕' });
      window.fixture.remountPanel();
      window.fixture.mountWorkbench();
    }, { text: R78_GOAL });
    await goalPanel().waitFor({ state: 'visible' });
    await goalPanel().locator('[data-testid="goal-panel-header"]').filter({ hasText: '运行中' }).waitFor({ state: 'visible' });
    await page.locator('[data-testid="message-input-root"] button[aria-label^="会话目标"]').waitFor({ state: 'visible' });
    await page.waitForTimeout(140);

    // 1280 浅色
    const light1280 = await measureR78();
    assertCardStyle(light1280, '1280-light', { mobile: false });
    assert.ok(light1280.header.bottom <= light1280.scroll.top + 2, '1280-light: header pinned above scroll');
    r78Evidence.states['1280-light'] = light1280;
    await page.screenshot({ path: join(evidenceDir, 'r78-desktop-light-1280.png') });
    await page.locator(GOAL_SHELL).screenshot({ path: join(evidenceDir, 'r78-goal-panel-light-1280.png') });
    const pillBox = await page.locator('[data-testid="message-input-root"] button[aria-label^="会话目标"]').boundingBox();
    if (pillBox) await page.screenshot({ path: join(evidenceDir, 'r78-goal-pill-light-1280.png'), clip: { x: Math.max(0, pillBox.x - 24), y: Math.max(0, pillBox.y - 16), width: Math.min(1280, pillBox.width + 48), height: pillBox.height + 32 } });

    // 1280 深色
    await page.evaluate(() => window.fixture.setTheme('dark'));
    await page.waitForTimeout(160);
    const dark1280 = await measureR78();
    assertCardStyle(dark1280, '1280-dark', { mobile: false });
    assert.notEqual(dark1280.shellBackground, light1280.shellBackground, '浅/深色主题壳体背景真实切换');
    r78Evidence.states['1280-dark'] = dark1280;
    await page.screenshot({ path: join(evidenceDir, 'r78-desktop-dark-1280.png') });
    await page.locator(GOAL_SHELL).screenshot({ path: join(evidenceDir, 'r78-goal-panel-dark-1280.png') });
    if (pillBox) await page.screenshot({ path: join(evidenceDir, 'r78-goal-pill-dark-1280.png'), clip: { x: Math.max(0, pillBox.x - 24), y: Math.max(0, pillBox.y - 16), width: Math.min(1280, pillBox.width + 48), height: pillBox.height + 32 } });
    await page.evaluate(() => window.fixture.setTheme('light'));
    await page.waitForTimeout(120);

    // maxWidth: 72vw 约束实际生效：窄桌面视口 560px → 72vw=403.2，小于 432。
    await page.setViewportSize({ width: 560, height: 900 });
    await page.waitForTimeout(140);
    const constrained = await measureR78();
    const expectedMax = 560 * 0.72;
    assert.ok(constrained.panel.width <= expectedMax + 1 && constrained.panel.width >= expectedMax - 1.5, `72vw 约束生效：期望约 ${expectedMax}px，实际 ${constrained.panel.width}`);
    assert.ok(constrained.panel.left >= -1 && constrained.panel.right <= 561, `窄桌面视口内完整可见 ${JSON.stringify(constrained.panel)}`);
    r78Evidence.states['560-constraint'] = constrained;
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.waitForTimeout(120);

    // 390px 移动端卡片（重新挂载以让宿主按窄屏传入 compact:true）
    await page.setViewportSize({ width: 390, height: 800 });
    await page.evaluate(() => { window.fixture.unmountWorkbench(); });
    await page.locator('[data-workbench-host]').waitFor({ state: 'detached' });
    await page.evaluate(({ text }) => {
      window.fixture.setTheme('light');
      window.fixture.setAgentLive('a1', { status: 'running', pendingPermissions: [], waitingOn: 0, localWaitingOn: 0, nextTurnPending: false });
      window.fixture.setAgentStatus('a1', 'running');
      window.fixture.seedGoal('a1', text, { origin: 'ai', rationale: '用户要求持续执行并记录留痕' });
      window.fixture.mountWorkbench();
    }, { text: R78_GOAL });
    await goalPanel().waitFor({ state: 'visible' });
    await goalPanel().locator('[data-testid="goal-panel-header"]').filter({ hasText: '运行中' }).waitFor({ state: 'visible' });
    await page.locator('[data-testid="message-input-root"] button[aria-label^="会话目标"]').waitFor({ state: 'visible' });
    await page.waitForTimeout(160);
    const mobile390 = await measureR78();
    assertCardStyle(mobile390, '390-mobile', { mobile: true });
    r78Evidence.states['390-mobile'] = mobile390;
    // 桌面与移动端卡片风格令牌一致（字号/按钮高度/留白）。
    for (const key of ['metaFont', 'panelInline']) {
      if (key === 'metaFont') assert.equal(mobile390.metaFont, light1280.metaFont);
    }
    assert.deepEqual(mobile390.buttons.map(b => [b.minHeight, b.paddingTop, b.paddingBottom, b.fontSize]), light1280.buttons.map(b => [b.minHeight, b.paddingTop, b.paddingBottom, b.fontSize]), '桌面与 390px 按钮高度/留白/字号完全一致');
    for (const key of ['paddingLeft', 'paddingRight', 'paddingBottom', 'gap']) assert.equal(mobile390.panelInline[key], light1280.panelInline[key], `桌面与 390px 卡片 ${key} 一致`);
    await page.screenshot({ path: join(evidenceDir, 'r78-mobile-390-light.png') });
    await page.locator(GOAL_SHELL).screenshot({ path: join(evidenceDir, 'r78-goal-panel-mobile-390.png') });
    const mPillBox = await page.locator('[data-testid="message-input-root"] button[aria-label^="会话目标"]').boundingBox();
    if (mPillBox) await page.screenshot({ path: join(evidenceDir, 'r78-goal-pill-mobile-390.png'), clip: { x: Math.max(0, mPillBox.x - 24), y: Math.max(0, mPillBox.y - 16), width: Math.min(390, mPillBox.width + 48), height: mPillBox.height + 32 } });
    r78Evidence.pillTitleComparison = {
      expected: '会话目标 · 运行中',
      desktopLight: light1280.pillAttr,
      desktopDark: dark1280.pillAttr,
      mobile390: mobile390.pillAttr,
      legacyLongTextInTitle: false,
    };
    await writeFile(join(evidenceDir, 'r78-evidence.json'), JSON.stringify(r78Evidence, null, 2));
    await page.evaluate(() => {
      window.fixture.setTheme('light');
      window.fixture.unmountWorkbench();
      window.fixture.removeGoal('a1');
    });
    await page.setViewportSize({ width: 1280, height: 900 });
  });
  // ---- R248：需求面板大白话 + **关键词** 内联高亮真实排版验收（独立 Edge 页、桌面 1280 + 手机 390/320、浅/深）。 ----
  // 独立脚本 tests/r248-requirement-emphasis-browser.mjs 自带页面/浏览器/清理，随 verify:ui 自动执行；失败向上抛出计入主门禁。
  await import('./r248-requirement-emphasis-browser.mjs');
  // ---- R243：需求行首轻量编号 + 「等 Rxxx」副行带目标标题；真实 Edge 桌面 1280 / 手机 390 布局与截断回归 ----
  const verifyR243RequirementIdAndTargetTitleInEdge = async ({ tag, width, height }) => {
    const page = await browser.newPage({ viewport: { width, height } });
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.stack ?? error.message));
    page.on('console', msg => { if (msg.type() === 'error') pageErrors.push(msg.text()); });
    try {
      await page.goto(url);
      await page.waitForSelector('[data-ca-scope]');
      const longTargetTitle = '完成跨端全链路真实浏览器回归并核对所有边界条件、门禁日志与发布说明的最终版本后再统一收口';
      const items = [
        { title: '准备发布材料', status: 'pending' },
        { title: '完成接口联调', status: 'in_progress' },
        { title: longTargetTitle, status: 'in_progress' },
        { title: '等待发布', status: 'pending', blockedBy: [{ id: 'R1', evidence: '先准备材料' }] },
        { title: '等待多项前置', status: 'pending', blockedBy: [{ id: 'R3', evidence: '先做完长目标' }, { id: 'R1', evidence: '再准备材料' }] },
        { title: '已关闭需求', status: 'done' },
      ].map((item, index) => ({ ...item, id: `R${index + 1}` }));
      const expectedSubline = {
        R4: '等 R1 · 准备发布材料',
        R5: `等 R3 等 2 项 · ${longTargetTitle}`,
      };
      await page.setViewportSize({ width, height });
      await page.evaluate(({ items }) => {
        const f = window.fixture;
        f.setTheme('light');
        f.unmountWorkbench?.();
        f.removeGoal('a1');
        f.removeRequirements('a1');
        f.resetRequirementLive();
        f.seedRequirements('a1', items);
        f.mountWorkbench();
      }, { items });
      await page.locator('[data-testid="requirement-checklist-panel"]').waitFor({ state: 'visible' });
      await page.waitForFunction(({ expected }) => {
        const read = id => (document.querySelector(`[data-testid="requirement-live-subline-${id}"]`)?.textContent ?? '').trim();
        return read('R4') === expected.R4 && read('R5') === expected.R5;
      }, { expected: expectedSubline });
      await page.waitForTimeout(180);

      const measured = await page.evaluate(({ items, expected }) => {
        const panel = document.querySelector('[data-testid="requirement-checklist-panel"]');
        const panelRect = panel.getBoundingClientRect();
        const scroll = panel.querySelector('[data-scrollview="true"]');
        const failures = [];
        const titles = {};
        for (const item of items) {
          const row = [...panel.querySelectorAll('[role="button"]')].find(el => (el.getAttribute('aria-label') ?? '').startsWith(`${item.id} `));
          if (!row) { failures.push(`row ${item.id} missing`); continue; }
          const idSpan = row.querySelector(`[data-testid="requirement-title-id-${item.id}"]`);
          const titleOuter = idSpan?.parentElement;
          if (!idSpan || !titleOuter) { failures.push(`title id/title outer ${item.id} missing`); continue; }
          const idRect = idSpan.getBoundingClientRect();
          const outerRect = titleOuter.getBoundingClientRect();
          const rowRect = row.getBoundingClientRect();
          const outerStyle = getComputedStyle(titleOuter);
          const idStyle = getComputedStyle(idSpan);
          titles[item.id] = {
            idText: idSpan.textContent,
            outerText: titleOuter.textContent,
            idRect: { left: idRect.left, right: idRect.right, top: idRect.top, bottom: idRect.bottom, width: idRect.width, height: idRect.height },
            outerRect: { left: outerRect.left, right: outerRect.right, top: outerRect.top, bottom: outerRect.bottom, width: outerRect.width, height: outerRect.height },
            rowRect: { left: rowRect.left, right: rowRect.right, top: rowRect.top, bottom: rowRect.bottom },
            lineHeight: Number.parseFloat(outerStyle.lineHeight),
            fontSize: Number.parseFloat(outerStyle.fontSize),
            titleColor: outerStyle.color,
            idColor: idStyle.color,
            idFontVariant: idStyle.fontVariant,
            idFontVariantNumeric: idStyle.fontVariantNumeric,
            textDecorationLine: outerStyle.textDecorationLine,
            opacity: Number(outerStyle.opacity),
            titleWhiteSpace: outerStyle.whiteSpace,
            titleOverflowWrap: outerStyle.overflowWrap || outerStyle.wordBreak,
            rowChildCount: titleOuter.parentElement?.children.length ?? -1,
          };
        }
        const measureSubline = (id, expectedText) => {
          const outer = document.querySelector(`[data-testid="requirement-live-subline-${id}"]`);
          if (!outer) return { ok: false, reason: 'outer missing' };
          const outerText = (outer.textContent ?? '').trim();
          const leaves = [...outer.querySelectorAll('span')].filter(el => (el.textContent ?? '').trim() === expectedText && el.children.length === 0);
          const leaf = leaves.length > 0 ? leaves[leaves.length - 1] : null;
          if (!leaf) return { ok: false, reason: 'leaf missing', outerText, html: outer.outerHTML.slice(0, 600) };
          const style = getComputedStyle(leaf);
          const leafRect = leaf.getBoundingClientRect();
          const outerRect = outer.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(leaf);
          const lineRects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
          const tops = [...new Set(lineRects.map(rect => Math.round(rect.top * 10) / 10))];
          let prefix = null;
          if (id === 'R5') {
            const prefixText = '等 R3 等 2 项 · ';
            const textNode = leaf.firstChild;
            if (textNode && textNode.nodeType === Node.TEXT_NODE) {
              const prefixRange = document.createRange();
              prefixRange.setStart(textNode, 0);
              prefixRange.setEnd(textNode, prefixText.length);
              const pr = prefixRange.getBoundingClientRect();
              prefix = {
                text: textNode.data.slice(0, prefixText.length),
                width: pr.width, left: pr.left, right: pr.right, top: pr.top, bottom: pr.bottom, height: pr.height,
              };
            }
          }
          return {
            ok: true,
            outerText,
            leafText: leaf.textContent,
            leafScrollWidth: leaf.scrollWidth,
            leafClientWidth: leaf.clientWidth,
            outerScrollWidth: outer.scrollWidth,
            outerClientWidth: outer.clientWidth,
            leafRect: { left: leafRect.left, right: leafRect.right, top: leafRect.top, bottom: leafRect.bottom, width: leafRect.width, height: leafRect.height },
            outerRect: { left: outerRect.left, right: outerRect.right, top: outerRect.top, bottom: outerRect.bottom, width: outerRect.width, height: outerRect.height },
            lineHeight: Number.parseFloat(style.lineHeight),
            fontSize: Number.parseFloat(style.fontSize),
            whiteSpace: style.whiteSpace,
            textOverflow: style.textOverflow,
            overflow: style.overflow,
            lineRectCount: lineRects.length,
            distinctLineTops: tops.length,
            color: style.color,
            prefix,
          };
        };
        const sublines = {
          R4: measureSubline('R4', expected.R4),
          R5: measureSubline('R5', expected.R5),
        };
        const rowButtons = [...panel.querySelectorAll('[role="button"]')].filter(el => /^R\d+ /.test(el.getAttribute('aria-label') ?? ''));
        const rowRects = rowButtons.map(el => {
          const r = el.getBoundingClientRect();
          return { label: (el.getAttribute('aria-label') ?? '').slice(0, 40), left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        });
        return {
          ok: failures.length === 0,
          failures,
          titles,
          sublines,
          panelRect: { left: panelRect.left, right: panelRect.right, top: panelRect.top, bottom: panelRect.bottom, width: panelRect.width, height: panelRect.height },
          rowRects,
          docScrollWidth: document.documentElement.scrollWidth,
          bodyScrollWidth: document.body.scrollWidth,
          panelScrollWidth: panel.scrollWidth,
          panelClientWidth: panel.clientWidth,
          scrollScrollWidth: scroll?.scrollWidth ?? null,
          scrollClientWidth: scroll?.clientWidth ?? null,
          viewport: { width: innerWidth, height: innerHeight },
        };
      }, { items, expected: expectedSubline });

      assert.deepEqual(measured.failures, [], `${tag}: R243 行/编号 DOM 缺失: ${JSON.stringify(measured.failures)}`);
      for (const item of items) {
        const m = measured.titles[item.id];
        assert.ok(m, `${tag}/${item.id}: 必须测量到标题行`);
        assert.equal(m.idText, `${item.id} `, `${tag}/${item.id}: 行首编号文本`);
        assert.equal(m.outerText, `${item.id} ${item.title}`, `${tag}/${item.id}: 编号与标题同属一个标题 <Text> 节点`);
        assert.ok(m.idRect.width > 0 && m.idRect.height > 0, `${tag}/${item.id}: 行首编号可见`);
        assert.ok(m.idRect.left >= measured.panelRect.left - 1 && m.idRect.right <= measured.panelRect.right + 1, `${tag}/${item.id}: 编号在面板内 ${JSON.stringify(m.idRect)} vs ${JSON.stringify(measured.panelRect)}`);
        assert.ok(m.idRect.right <= measured.viewport.width + 1, `${tag}/${item.id}: 编号不得横向溢出视口`);
        assert.ok(m.idRect.top >= m.outerRect.top - 1.5 && m.idRect.top <= m.outerRect.top + 3, `${tag}/${item.id}: 编号必须位于标题首行同行位置 idTop=${m.idRect.top} outerTop=${m.outerRect.top}`);
        assert.ok(m.idRect.height <= m.lineHeight + 3, `${tag}/${item.id}: 编号不得撑高行高 idH=${m.idRect.height} lineH=${m.lineHeight}`);
        assert.ok(m.idRect.left >= m.outerRect.left - 1 && m.idRect.left <= m.outerRect.left + 2, `${tag}/${item.id}: 编号必须内联在标题行首 idLeft=${m.idRect.left} outerLeft=${m.outerRect.left}`);
        assert.ok(m.outerRect.right <= measured.panelRect.right + 1, `${tag}/${item.id}: 标题不得溢出面板`);
        assert.ok(m.outerRect.height >= m.lineHeight - 1, `${tag}/${item.id}: 标题高度不低于单行行高`);
        const isLongTarget = item.title === longTargetTitle;
        if (!isLongTarget) {
          assert.ok(m.outerRect.height <= m.lineHeight + 3, `${tag}/${item.id}: 短标题保持单行零额外行高 outerH=${m.outerRect.height} lineH=${m.lineHeight}`);
        } else {
          assert.ok(m.outerRect.height <= m.lineHeight * 4, `${tag}/${item.id}: 长标题自然折行且高度受控 outerH=${m.outerRect.height} lineH=${m.lineHeight}`);
        }
        if (item.status === 'done') {
          assert.ok(m.textDecorationLine.includes('line-through'), `${tag}/${item.id}: 已关闭态删除线覆盖整条标题（含编号）: ${m.textDecorationLine}`);
          assert.ok(m.opacity > 0 && m.opacity < 1, `${tag}/${item.id}: 已关闭态透明度保持弱化: ${m.opacity}`);
        } else {
          assert.equal(m.textDecorationLine, 'none', `${tag}/${item.id}: 开放行无删除线`);
        }
      }
      // 次色等宽编号：进行中行标题为前景色，编号仍为次色（与待办行次色标题一致）；且启用 tabular-nums。
      assert.notEqual(measured.titles.R2.idColor, measured.titles.R2.titleColor, `${tag}: 进行中行编号必须为次色而非正文前景色`);
      assert.equal(measured.titles.R2.idColor, measured.titles.R1.titleColor, `${tag}: 编号颜色应等于主题次色 fogroundMuted`);
      for (const item of items) {
        const m = measured.titles[item.id];
        const variant = `${m.idFontVariant ?? ''} ${m.idFontVariantNumeric ?? ''}`;
        assert.ok(variant.includes('tabular-nums'), `${tag}/${item.id}: 编号启用 tabular-nums 等宽数字，实际 fontVariant=${m.idFontVariant} numeric=${m.idFontVariantNumeric}`);
      }

      const s4 = measured.sublines.R4;
      assert.ok(s4.ok, `${tag}: R4 单行副行可测量: ${JSON.stringify(s4)}`);
      assert.equal(s4.outerText, expectedSubline.R4, `${tag}: 单项副行「等 R1 · 目标标题」完整展示`);
      assert.equal(s4.leafText.trim(), expectedSubline.R4);
      assert.equal(s4.whiteSpace, 'nowrap', `${tag}: 副行 nowrap`);
      assert.equal(s4.overflow, 'hidden', `${tag}: 副行 overflow hidden`);
      assert.equal(s4.textOverflow, 'ellipsis', `${tag}: 副行 textOverflow ellipsis`);
      assert.equal(s4.distinctLineTops, 1, `${tag}: 单项副行必须单行不折行`);
      assert.ok(s4.leafRect.height <= s4.lineHeight + 2, `${tag}: 单项副行高度不超过单行行高 ${s4.leafRect.height} vs ${s4.lineHeight}`);
      assert.ok(s4.leafRect.left >= measured.panelRect.left - 1 && s4.leafRect.right <= measured.panelRect.right + 1, `${tag}: 单项副行在面板内`);
      assert.ok(s4.leafScrollWidth <= s4.leafClientWidth + 1, `${tag}: 短标题单项副行完整无需省略`);
      assert.ok(s4.outerScrollWidth <= s4.outerClientWidth + 1, `${tag}: 单项副行容器零横向溢出`);

      const s5 = measured.sublines.R5;
      assert.ok(s5.ok, `${tag}: R5 多项副行可测量: ${JSON.stringify(s5)}`);
      assert.equal(s5.outerText, expectedSubline.R5, `${tag}: 多项副行完整文本为「等 R3 等 2 项 · 长标题」`);
      assert.equal(s5.leafText.trim(), expectedSubline.R5);
      assert.equal(s5.whiteSpace, 'nowrap', `${tag}: 多项副行 nowrap`);
      assert.equal(s5.overflow, 'hidden', `${tag}: 多项副行 overflow hidden`);
      assert.equal(s5.textOverflow, 'ellipsis', `${tag}: 多项副行 textOverflow ellipsis`);
      assert.equal(s5.distinctLineTops, 1, `${tag}: 长目标标题副行必须单行不折行`);
      assert.ok(s5.leafRect.height <= s5.lineHeight + 2, `${tag}: 长目标标题副行高度不超过单行行高 ${s5.leafRect.height} vs ${s5.lineHeight}`);
      assert.ok(s5.leafRect.left >= measured.panelRect.left - 1 && s5.leafRect.right <= measured.panelRect.right + 1, `${tag}: 多项副行在面板内`);
      assert.ok(s5.leafScrollWidth > s5.leafClientWidth, `${tag}: 长目标标题必须真实触发单行尾部省略 scrollWidth=${s5.leafScrollWidth} clientWidth=${s5.leafClientWidth}`);
      assert.ok(s5.outerScrollWidth <= s5.outerClientWidth + 1, `${tag}: 多项副行容器零横向溢出 outerScroll=${s5.outerScrollWidth} outerClient=${s5.outerClientWidth}`);
      assert.ok(s5.prefix, `${tag}: 多项副行前缀可测量`);
      assert.equal(s5.prefix.text, '等 R3 等 2 项 · ', `${tag}: 多项副行固定前缀「等 R3 等 2 项 · 」`);
      assert.ok(s5.prefix.width > 0 && s5.prefix.right <= s5.leafRect.right + 1, `${tag}: 前缀「等 R3 等 2 项 · 」位于截断前且完整可见 prefixRight=${s5.prefix.right} leafRight=${s5.leafRect.right}`);
      assert.ok(s5.prefix.right <= measured.panelRect.right + 1, `${tag}: 前缀不得被裁出面板`);
      assert.ok(s5.prefix.top >= s5.leafRect.top - 1 && s5.prefix.top <= s5.leafRect.top + 3, `${tag}: 前缀与单行副行同一行`);

      assert.equal(measured.docScrollWidth, measured.viewport.width, `${tag}: 文档零横向溢出 doc=${measured.docScrollWidth} viewport=${measured.viewport.width}`);
      assert.ok(measured.bodyScrollWidth <= measured.viewport.width + 1, `${tag}: body 零横向溢出 ${measured.bodyScrollWidth}`);
      assert.ok(measured.panelScrollWidth <= measured.panelClientWidth + 1, `${tag}: 面板自身零横向溢出 ${measured.panelScrollWidth}/${measured.panelClientWidth}`);
      if (measured.scrollScrollWidth !== null) {
        assert.ok(measured.scrollScrollWidth <= measured.scrollClientWidth + 1, `${tag}: 面板滚动区零横向溢出 ${measured.scrollScrollWidth}/${measured.scrollClientWidth}`);
      }
      for (const r of measured.rowRects) {
        assert.ok(r.left >= measured.panelRect.left - 1 && r.right <= measured.panelRect.right + 1, `${tag}: 行 ${r.label} 不得溢出面板 ${JSON.stringify(r)}`);
      }
      console.log(`R243_EDGE_EVIDENCE ${JSON.stringify({ tag, width, height, titles: measured.titles, sublines: measured.sublines })}`);
      await mkdir(evidenceDir, { recursive: true });
      await page.screenshot({ path: join(evidenceDir, `r243-${tag}.png`) });
      assert.deepEqual(pageErrors, [], `${tag}: R243 独立真实 Edge 页零 pageerror/console.error`);
    } finally {
      await page.close();
    }
  };
  await check('R243 真实 Edge 桌面 1280：行首轻量次色等宽编号与标题内联同行零额外行高；「等 Rxxx」副行单项/多项带目标标题且单行省略不丢总数、零横向溢出', async () => {
    await verifyR243RequirementIdAndTargetTitleInEdge({ tag: 'desktop1280', width: 1280, height: 900 });
  });
  await check('R243 真实 Edge 手机 390：行首轻量次色等宽编号与标题内联同行零额外行高；「等 Rxxx」副行单项/多项带目标标题且单行省略不丢总数、零横向溢出', async () => {
    await verifyR243RequirementIdAndTargetTitleInEdge({ tag: 'mobile390', width: 390, height: 844 });
  });
  await writeFile(join(evidenceDir, 'browser-results.json'), JSON.stringify({ passed: count, pageErrors: errors, date: new Date().toISOString() }, null, 2));
  console.log(`PASS browser E2E: ${count} checks; evidence written to ${evidenceDir}`);
} catch (error) {
  console.error('Captured page errors:', errors);
  // SW-R46-06：诊断 evaluate 独立 try/catch——页面已死时诊断自身抛错绝不覆盖原始主错误（catch 原样重抛）。
  try {
    console.log(await page.evaluate(() => ({ body: document.body.innerText.slice(-3000), serverNotes: window.fixture?.serverNotes?.('a1'), clientLocalStorage: localStorage.getItem('paseo.chat-annotations.v2'), calls: window.fixture?.calls, errors: [] })));
  } catch (diagError) {
    console.warn('diagnostic evaluate failed (main error preserved):', sanitizeError(diagError));
  }
  throw error;
} finally {
  // SW-01（派单 134-C，audit-133-g1）：有界、故障隔离的收尾。browser/server close 的瞬时竞态
  // 绝不把主结果（57/57 PASS）翻成非确定退出码，也绝不吞掉主流程自身抛出的失败（上方 catch
  // 原样重抛；本 finally 永不抛出）。每步 5s 有限超时 + try/catch，失败仅记脱敏诊断。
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
      // 超时兜底：强杀残留进程，保证收尾确定性退出（不挂起事件循环）。
      if (timedOut && onTimeout) { try { onTimeout(); } catch { /* best-effort */ } }
      // 诊断脱敏：home 前缀归一为 ~（Windows tmpdir/用户配置目录在 home 内），再经统一漏斗限长。
      const detail = String(err instanceof Error ? err.message : err).split(homedir()).join('~');
      teardownNotes.push(`${label}: ${sanitizeError(detail)}`);
    } finally {
      clearTimeout(timer);
    }
  };
  const killBrowser = () => browser.process()?.kill('SIGKILL');
  await closeWithTimeout('browser.close', async () => {
    try {
      await browser.close();
    } catch (err) {
      // close 竞态拒绝时同样强杀浏览器进程，避免残留子进程挂起退出。
      try { killBrowser(); } catch { /* 进程可能已退出 */ }
      throw err;
    }
  }, { onTimeout: killBrowser });
  server.closeAllConnections?.();
  await closeWithTimeout('server.close', () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  if (teardownNotes.length > 0) {
    console.warn(`browser E2E teardown diagnostics (main result unaffected): ${teardownNotes.join(' | ').slice(0, 300)}`);
  }
}
