import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';

/**
 * R208 highest-risk real-Edge A/B: ONE completed assistant message with local Markdown images,
 * rendered by (A) the original host renderer (plugin transformer returns undefined for streaming)
 * vs (B) the production registered plugin Web shell/public <Markdown>. The controlled rich host
 * renderer is shared by both paths; it preserves headings/paragraphs/links/code/lists/table and
 * raw local-image literals so DOM, selection and copy are real browser behaviors, not snapshots.
 */
const root = process.cwd();
const built = await build({
  entryPoints: ['tests/r208-chat-image-strip-fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline', absWorkingDir: root,
  plugins: [{ name: 'r208-host', setup(b) {
    b.onResolve({ filter: /^(react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'r208' }));
    b.onLoad({ filter: /.*/, namespace: 'r208' }, async () => ({ contents: await readFile('tests/r208-chat-image-strip-host.jsx', 'utf8'), loader: 'jsx', resolveDir: root }));
  } }],
});
const js = built.outputFiles[0].text;
const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:0;background:#f5f6f8}#r208-root{box-sizing:border-box;width:100%}#r208-root button{font-family:"Segoe UI","Microsoft YaHei",sans-serif}</style></head><body><div id="r208-root"></div><script src="/bundle.js"></script></body></html>';
const server = createServer((req, res) => {
  if (req.url === '/bundle.js') { res.setHeader('Content-Type', 'text/javascript; charset=utf-8'); res.end(js); return; }
  res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.R208_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-r208-ab');
await mkdir(evidenceDir, { recursive: true });
const browser = await launchHeadlessChromium();
const images = [];
// Tracked fixture bytes keep this official verify:ui runner independent of external mockup artifacts.
for (const f of ['login-draft.png','dashboard-draft.png','mobile-confirm-draft.png']) images.push((await readFile(resolve(root, 'tests/fixtures/r208', f))).toString('base64'));
const theme = { name:'Apple Grouped Frost', appearance:'light', colors:{ surface0:'#f5f6f8',surface1:'#ffffff',surface2:'#f0f2f5',surface3:'#e1e5eb',surface4:'#cbd1dc',border:'#e4e7ec',foreground:'#171a1f',foregroundMuted:'#666d7a',accent:'#1f2937',accentForeground:'#ffffff' }, fontSize:{ sm:12, base:14, lg:16 } };
const TEXT = [
  '# 霜雾白 · 交付校样',
  '',
  '**已完成** 三套关键稿的视觉收口，请先核对 [发布说明](https://example.invalid/r208-release) 与接口 `qa.image.read`，再继续评审。',
  '',
  '- 登录页：保留大留白与纯白浮层',
  '- 工作台：深钛墨侧栏压住信息密度',
  '- 移动端：轻边框、柔和圆角',
  '',
  '| 场景 | 尺寸 | 状态 |',
  '| --- | --- | --- |',
  '| 桌面 | 88×64 | 已确认 |',
  '| 手机 | 72×56 | 已确认 |',
  '',
  '```md',
  '![代码内伪图](C:/稿/not-a-tile.png)',
  '```',
  '',
  '交付引用（纯链接见消息底部缩略图条）：[登录页终稿](C:/稿/登录页.png)',
  '',
  '参考式：[工作台总览][wb] [移动端确认页][mob]',
  '',
  '[wb]: C:/稿/工作台.png "工作台"',
  '[mob]: C:/稿/移动端.png',
  '',
  '结尾可选中文字 R208-END-TOKEN。',
  '',
].join('\n');
const context = await browser.newContext({ viewport: { width: 880, height: 1000 }, permissions: ['clipboard-read', 'clipboard-write'] });
const page = await context.newPage();
try {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Browser.grantPermissions', { origin: new URL(url).origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
} catch (error) { console.warn('clipboard grant warning', String(error?.message || error)); }
const errors = []; page.on('pageerror', e => errors.push(String(e))); page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
await page.goto(url, { waitUntil: 'load' });
await page.evaluate(imgs => { window.__R208_IMAGES = imgs; window.__r208Respond = async input => ({ ok: true, mime:'image/png', byteLength:100, base64:window.__R208_IMAGES[input.index % 3] }); }, images);
const mount = async mode => {
  await page.setViewportSize({ width: 880, height: 1000 });
  await page.evaluate(({ mode, text, theme }) => {
    const el = document.getElementById('r208-root'); el.style.cssText = 'width:880px;padding:28px 32px;background:#f5f6f8;';
    window.__r208MountWebScenario({ mode, text, theme });
  }, { mode, text: TEXT, theme });
};
const snapshot = () => page.evaluate(() => {
  const md = document.querySelector('[data-host-markdown]'); const b = md.getBoundingClientRect(); const range = document.createRange(); range.selectNodeContents(md); const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range); const selectedTextLength = sel.toString().length; sel.removeAllRanges();
  return { outerHTML: md.outerHTML, innerHTML: md.innerHTML, innerText: md.innerText, textContent: md.textContent, selectedTextLength, rect: { x:b.x, y:b.y, width:b.width, height:b.height, right:b.right, bottom:b.bottom }, tags: [...md.querySelectorAll('*')].map(e => e.tagName), links: [...md.querySelectorAll('a')].map(a => ({text:a.textContent,href:a.getAttribute('href')})), stripInBody: !!md.querySelector('[data-testid="chat-image-strip"]'), publicCalls: window.__R208_MARKDOWN_CALLS.slice() };
});
const results = {};
let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}
try {
  // A: original host renderer (plugin does not claim this completed message when invoked directly as original).
  await mount('original');
  await page.waitForSelector('[data-testid="host-original-message"] [data-host-markdown]');
  const original = await snapshot();
  await page.locator('#r208-root').screenshot({ path: join(evidenceDir, 'web-ab-original.png') });

  // B: actual registered production shell.
  await mount('shell');
  await page.waitForSelector('[data-testid="chat-image-strip-item-2"] img');
  const shell = await snapshot();
  await page.locator('#r208-root').screenshot({ path: join(evidenceDir, 'web-ab-shell.png') });

  assert.deepEqual(shell.publicCalls, [TEXT], 'public <Markdown> must receive exactly one call containing the complete raw string');
  assert.equal(original.publicCalls.length, 0, 'original private host renderer is not the plugin public Markdown call');
  assert.equal(shell.outerHTML, original.outerHTML, 'public shell Markdown DOM must equal original renderer DOM');
  assert.equal(shell.innerHTML, original.innerHTML);
  assert.equal(shell.innerText, original.innerText, 'innerText must be identical');
  assert.equal(shell.textContent, original.textContent);
  assert.deepEqual(shell.rect, original.rect, 'Markdown bounding box must not shift');
  assert.deepEqual(shell.tags, original.tags);
  assert.deepEqual(shell.links, original.links);
  // R256 / REQ-124: pure local links stay as ordinary Markdown links in the body and are ALSO collected into the strip below.
  assert.equal(shell.links.length, 2); assert.equal(shell.links[0].text, '发布说明');
  assert.equal(shell.links[1].text, '登录页终稿'); assert.equal(shell.links[1].href, 'C:/稿/登录页.png');
  assert.equal(shell.stripInBody, false, 'strip is sibling, never inside Markdown body');
  assert.equal(original.stripInBody, false);
  const sibling = await page.evaluate(() => { const md=document.querySelector('[data-host-markdown]'); const strip=document.querySelector('[data-testid="chat-image-strip"]'); return { prev: strip.previousElementSibling===md, parentSame: strip.parentElement===md.parentElement }; });
  assert.deepEqual(sibling, { prev:true, parentSame:true });
  assert.ok(shell.innerText.includes('登录页终稿'), 'pure local link remains ordinary Markdown text in the body');
  assert.ok(shell.innerText.includes('![代码内伪图](C:/稿/not-a-tile.png)'), 'code pseudo-image remains untouched inside pre/code');
  assert.equal(shell.innerText.includes('[工作台总览][wb]'), true, 'reference link literal remains raw text for this controlled host');
  assert.equal(await page.locator('[data-testid^="chat-image-strip-item-"]').count(), 3, 'only real pure-link/defined reference strip candidates become tiles');

  // Real browser link click on both paths.
  for (const [name, expected] of [['original','original'],['shell','shell']]) {
    if (name === 'original') { await mount('original'); await page.waitForSelector('[data-testid="host-original-message"] [data-host-markdown]'); }
    else { await mount('shell'); await page.waitForSelector('[data-testid="chat-image-strip-item-2"] img'); }
    await page.evaluate(() => { const a=document.querySelector('[data-host-markdown] a[data-md-link]'); window.__R208_CLICK=null; a.addEventListener('click', e => { e.preventDefault(); window.__R208_CLICK={href:a.href,text:a.textContent,isTrusted:e.isTrusted}; }, { once:true }); });
    await page.locator('[data-host-markdown] a[href^="https://"]').first().click();
    const clicked = await page.evaluate(() => window.__R208_CLICK);
    assert.equal(clicked.href, 'https://example.invalid/r208-release'); assert.equal(clicked.text, '发布说明'); assert.equal(clicked.isTrusted, true, `${expected} <a> receives a real click event`);
  }

  // Real selection + Ctrl+C clipboard copy on original and on the completed plugin shell.
  const copySnapshot = async label => {
    const selection = await page.evaluate(() => { const md=document.querySelector('[data-host-markdown]'); const r=document.createRange(); r.selectNodeContents(md); const s=window.getSelection(); s.removeAllRanges(); s.addRange(r); return { selected:s.toString(), ranges:s.rangeCount, collapsed:s.isCollapsed }; });
    assert.equal(selection.ranges, 1); assert.equal(selection.collapsed, false);
    assert.ok(selection.selected.includes('霜雾白 · 交付校样')); assert.ok(selection.selected.includes('发布说明')); assert.ok(selection.selected.includes('R208-END-TOKEN'));
    await page.evaluate(() => { window.__R208_COPY = null; document.addEventListener('copy', e => { window.__R208_COPY = { trusted:e.isTrusted, clipboardText:e.clipboardData.getData('text/plain'), selected:window.getSelection().toString() }; }, { once:true }); });
    await page.keyboard.press('Control+C');
    await page.waitForTimeout(120);
    const copied = await page.evaluate(() => window.__R208_COPY);
    assert.ok(copied && copied.trusted === true, `${label}: real keyboard Ctrl+C emits trusted copy event`);
    assert.equal(copied.selected, selection.selected);
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    // Windows clipboard canonicalizes line endings to CRLF; compare text content modulo that platform convention.
    assert.equal(clip.replace(/\r\n/g, '\n'), selection.selected, `${label}: Ctrl+C real clipboard must equal selected Markdown text`);
    return { chars: selection.selected.length, shaProofTail: selection.selected.slice(-24) };
  };
  // Shell is currently mounted after click loop? loop ended with original+click, remount shell for selection/copy.
  await mount('shell'); await page.waitForSelector('[data-testid="chat-image-strip-item-2"] img');
  const copiedOriginal = await (async () => { await mount('original'); await page.waitForSelector('[data-testid="host-original-message"] [data-host-markdown]'); return copySnapshot('original'); })();
  await mount('shell'); await page.waitForSelector('[data-testid="chat-image-strip-item-2"] img');
  const copiedShell = await copySnapshot('shell');
  assert.deepEqual(copiedShell, copiedOriginal, 'copy text identical between original and shell');

  // Streaming -> completed transition in one mounted timeline slot.
  await page.evaluate(() => { window.__R208_MARKDOWN_CALLS = []; });
  await mount('transition');
  await page.waitForSelector('[data-testid="host-original-message"] [data-host-markdown]');
  const streaming = await snapshot();
  assert.equal(streaming.publicCalls.length, 0, 'during streaming plugin returns undefined; only original private renderer runs');
  assert.equal(await page.locator('[data-testid="chat-image-strip"]').count(), 0, 'no strip during streaming');
  await page.locator('#r208-root').screenshot({ path: join(evidenceDir, 'web-ab-streaming.png') });
  await page.evaluate(() => {
    window.__R208_FRAMES = []; window.__R208_MONITOR = true;
    const sample = ts => { if (!window.__R208_MONITOR) return; const md=document.querySelector('[data-host-markdown]'); const b=md?.getBoundingClientRect(); window.__R208_FRAMES.push({ ts, html:md?.innerHTML ?? null, text:md?.innerText ?? null, rect:b?{x:b.x,y:b.y,w:b.width,h:b.height}:null }); requestAnimationFrame(sample); };
    requestAnimationFrame(sample);
  });
  await page.evaluate(() => window.__r208FinishTurn());
  await page.waitForSelector('[data-testid="chat-image-strip-item-2"] img');
  await page.waitForTimeout(180);
  await page.evaluate(() => { window.__R208_MONITOR = false; });
  const after = await snapshot();
  await page.locator('#r208-root').screenshot({ path: join(evidenceDir, 'web-ab-completed.png') });
  const frames = await page.evaluate(() => window.__R208_FRAMES.slice());
  assert.ok(frames.length >= 2, 'rAF monitor observed frames across transition');
  const expectedFrameRect = { x: streaming.rect.x, y: streaming.rect.y, w: streaming.rect.width, h: streaming.rect.height };
  for (const f of frames) {
    assert.equal(f.text, streaming.innerText, `no blank/changed body text in any painted frame (ts=${f.ts})`);
    assert.equal(f.html, streaming.innerHTML, `no DOM structure change in any painted frame (ts=${f.ts})`);
    assert.deepEqual(f.rect, expectedFrameRect, `no geometry shift in any painted frame (ts=${f.ts})`);
  }
  assert.deepEqual(after.publicCalls, [TEXT], 'after streaming->completed public Markdown called exactly once with complete raw string');
  assert.equal(after.outerHTML, streaming.outerHTML);
  assert.equal(after.innerText, streaming.innerText);
  assert.deepEqual(after.rect, streaming.rect);
  assert.equal(await page.locator('[data-testid^="chat-image-strip-item-"]').count(), 3);
  assert.equal(await page.evaluate(() => !!document.querySelector('[data-testid="host-original-message"]')), false, 'host original renderer replaced by plugin shell only at completed boundary');
  results.checks = 8;
  // Authoritative original host-renderer DOM text range length (independent of clipboard/Ctrl+C measurement).
  results.originalVsShell = { domEqual: shell.outerHTML === original.outerHTML && shell.innerHTML === original.innerHTML, innerTextEqual: shell.innerText === original.innerText && shell.textContent === original.textContent, rectEqual: JSON.stringify(shell.rect) === JSON.stringify(original.rect), links: shell.links.length, linkClickable: true, expectedCopyChars: original.selectedTextLength, copiedOriginal, copiedShell };
  results.transition = { sampledFrames: frames.length, everyFrameBodyStable: frames.length >= 2 && frames.every(f => f.text === streaming.innerText && f.html === streaming.innerHTML && JSON.stringify(f.rect) === JSON.stringify(expectedFrameRect)), publicMarkdownCallsAfterCompletion: after.publicCalls.length, rawStringExact: after.publicCalls[0] === TEXT, bodyChars: after.innerText.length };
  results.pageErrors = errors;
  assert.deepEqual(errors, []);
  await check('R208 real-Edge A/B: original host renderer == public Markdown shell DOM/innerText/geometry; click/select/Ctrl+C identical', async () => {
    assert.equal(results.originalVsShell.domEqual, true, 'DOM equality recorded');
    assert.equal(results.originalVsShell.innerTextEqual, true, 'innerText/textContent equality recorded');
    assert.equal(results.originalVsShell.rectEqual, true, 'Markdown bounding rectangle equality recorded');
    assert.equal(results.originalVsShell.links, 2); assert.equal(results.originalVsShell.linkClickable, true);
    assert.deepEqual(results.originalVsShell.copiedShell, results.originalVsShell.copiedOriginal);
    // MF-08: exact count derived from the authoritative original-renderer fixture text (251 chars) — no silent truncation allowed.
    assert.equal(results.originalVsShell.expectedCopyChars, 251, `authoritative original fixture copied text length is exactly 251 (actual ${results.originalVsShell.expectedCopyChars})`);
    assert.equal(results.originalVsShell.copiedShell.chars, results.originalVsShell.expectedCopyChars, 'Ctrl+C copies every authoritative fixture character (exact length, never >200 slack)');
    assert.equal(results.originalVsShell.copiedShell.shaProofTail, results.originalVsShell.copiedOriginal.shaProofTail, 'tail token selection survives exactly');
  });
  await check('R208 real-Edge transition: streaming original -> completed shell, every rAF frame body-stable, public Markdown exactly once with raw full string', async () => {
    assert.equal(results.transition.everyFrameBodyStable, true, 'every sampled animation frame keeps identical body DOM/text/geometry');
    assert.ok(results.transition.sampledFrames >= 2);
    assert.equal(results.transition.publicMarkdownCallsAfterCompletion, 1);
    assert.equal(results.transition.rawStringExact, true);
    assert.equal(results.transition.bodyChars, after.innerText.length);
    assert.deepEqual(results.pageErrors, []);
  });
  assert.equal(passed, 2);
  console.log(JSON.stringify(results, null, 2));
} finally { await browser.close(); server.close(); }
