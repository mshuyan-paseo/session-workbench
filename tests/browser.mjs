import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';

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
    await page.waitForFunction(() => window.fixture.attachmentCount('a1') === 1);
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
    assert.deepEqual(Object.keys(reports[0]).sort(), ['detail', 'hostId', 'reason', 'selectorCount']);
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
    assert.deepEqual(Object.keys(reports[0]).sort(), ['detail', 'hostId', 'reason', 'selectorCount']);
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
  await writeFile(join(evidenceDir, 'browser-results.json'), JSON.stringify({ passed: count, pageErrors: errors, date: new Date().toISOString() }, null, 2));
  console.log(`PASS browser E2E: ${count} checks; evidence written to ${evidenceDir}`);
} catch (error) {
  console.error('Captured page errors:', errors);
  console.log(await page.evaluate(() => ({ body: document.body.innerText.slice(-3000), serverNotes: window.fixture?.serverNotes?.('a1'), clientLocalStorage: localStorage.getItem('paseo.chat-annotations.v2'), calls: window.fixture?.calls, errors: [] })));
  throw error;
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
