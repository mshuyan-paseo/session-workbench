import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { launchHeadlessChromium } from './launch-chromium.mjs';

/** R208 real-Edge visual/interaction harness using the actual production ChatImageStrip + QaImageLightbox. */
const root = process.cwd();
const built = await build({
  entryPoints: ['tests/r208-chat-image-strip-fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline', absWorkingDir: root,
  plugins: [{ name: 'r208-host', setup(b) {
    b.onResolve({ filter: /^(react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'r208' }));
    b.onLoad({ filter: /.*/, namespace: 'r208' }, async () => ({ contents: await readFile('tests/r208-chat-image-strip-host.jsx', 'utf8'), loader: 'jsx', resolveDir: root }));
  } }],
});
const js = built.outputFiles[0].text;
const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:0}#r208-root{width:100%;box-sizing:border-box}#r208-root button{font-family:"Segoe UI","Microsoft YaHei",sans-serif}</style></head><body><div id="r208-root"></div><script src="/bundle.js"></script></body></html>';
const server = createServer((req, res) => {
  if (req.url === '/bundle.js') { res.setHeader('Content-Type', 'text/javascript; charset=utf-8'); res.end(js); return; }
  res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.R208_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-r208-edge');
await mkdir(evidenceDir, { recursive: true });
const browser = await launchHeadlessChromium();
let count = 0; const failures = [];
async function check(name, fn) { try { await fn(); console.log(`PASS ${++count}: ${name}`); } catch (e) { failures.push(name); console.error(`FAIL: ${name}: ${String(e?.message || e).slice(0, 800)}`); } }
const images = [];
// Official verify:ui runners must be self-contained in the repo (no dependency on external mockup artifacts).
for (const f of ['login-draft.png','dashboard-draft.png','mobile-confirm-draft.png']) images.push((await readFile(resolve(root, 'tests/fixtures/r208', f))).toString('base64'));
// R256 r2 MF-04: real 100×400 portrait PNG generated deterministically in memory (no external fixture).
function crc32(buf) { let c = 0xffffffff; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return (c ^ 0xffffffff) >>> 0; }
function pngChunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, 'ascii'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); }
function solidPng(w, h, rgb) { const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; const row = Buffer.alloc(1 + w * 3); for (let x = 0; x < w; x++) { row[1 + x * 3] = rgb[0]; row[2 + x * 3] = rgb[1]; row[3 + x * 3] = rgb[2]; } const raw = Buffer.concat(Array.from({ length: h }, () => row)); return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]); }
const portraitPng = solidPng(100, 400, [120, 150, 180]);
const portraitBase64 = portraitPng.toString('base64');
const apple = { name: 'Apple Grouped Frost', appearance: 'light', colors: { surface0:'#f5f6f8',surface1:'#ffffff',surface2:'#f0f2f5',surface3:'#e1e5eb',surface4:'#cbd1dc',border:'#e4e7ec',foreground:'#171a1f',foregroundMuted:'#666d7a',accent:'#1f2937',accentForeground:'#ffffff',danger:'#b42318',success:'#177245',warning:'#9a6700' }, fontSize: { sm:12, base:14, lg:16 } };
const ready = i => ({ ok:true, mime:'image/png', byteLength: Buffer.from(images[i % 3], 'base64').length, base64: images[i % 3] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = []; page.on('pageerror', e => errors.push(String(e))); page.on('console', m => { if (m.type() === 'error' && !/React does not recognize|Unknown event handler|In HTML, %s|cannot contain a nested/.test(m.text())) errors.push(m.text()); });
await page.goto(url, { waitUntil: 'load' });
await page.evaluate(({ apple, images }) => { window.__R208_THEME = apple; window.__R208_IMAGES = images; window.r208Reset = () => { window.__R208_CALLS = []; }; }, { apple, images });
const mount = async (config, width = 1280, height = 800) => { await page.setViewportSize({ width, height }); await page.evaluate(() => window.r208Reset()); await page.evaluate(c => { document.body.innerHTML = '<div id="r208-root"></div>'; window.__r208Mount({ ...c, theme: window.__R208_THEME }); }, config); };

await check('Web timeline shell：仅完成且有候选的 assistant_message 被认领，原文原样、streaming/无候选/停止均不碰', async () => {
  const r = await page.evaluate(() => {
    const p = window.__r208RegisterProbe();
    const text = '原样正文 [甲](C:/稿/a.png) 尾部';
    const stream = p.transformer.transform({ item:{ type:'assistant_message', messageId:'m1', text }, phase:'streaming' });
    const none = p.transformer.transform({ item:{ type:'assistant_message', messageId:'m1', text:'纯文字 [远程](https://x/a.png)' }, phase:'complete' });
    const joined = p.transformer.transform({ item:{ type:'assistant_message', messageId:'m2', text:`${text} [乙](C:/稿/b.png)` }, phase:'complete' });
    p.stop();
    return { kind:p.renderer.kind, version:p.renderer.version, stream, none, joined, removed:p.removed };
  });
  assert.equal(r.kind, 'chat-image-strip'); assert.equal(r.version, 1); assert.equal(r.stream, undefined); assert.equal(r.none, undefined);
  assert.deepEqual(r.joined.items[0], { type:'plugin', kind:'chat-image-strip', version:1, data:{ messageId:'m2', text:'原样正文 [甲](C:/稿/a.png) 尾部 [乙](C:/稿/b.png)' } });
  assert.deepEqual(r.removed, ['renderer','transformer']);
});

await check('桌面真实Edge：3张88×64白瓦片+1px边+radius10，仅发起3次RPC，不显示“刚刚/本地附图”示意chrome', async () => {
  await page.setViewportSize({ width:1280, height:800 });
  await page.evaluate(() => { window.r208Reset(); window.__r208Respond = async input => ({ ok:true, mime:'image/png', byteLength:100, base64:window.__R208_IMAGES[input.index % 3] }); });
  await page.evaluate(theme => {
    document.body.innerHTML = '<div id="r208-root"></div>';
    document.getElementById('r208-root').style.cssText = 'width:760px;padding:24px;background:#f5f6f8;';
    window.__r208Mount({ agentId:'a1', messageId:'m-desktop', hostId:'h1', theme, text:'交付引用如下：\n[登录页终稿](C:/稿/登录.png)\n[工作台总览](C:/稿/工作台.png)\n[移动端确认页](C:/稿/确认.png)' });
  }, apple);
  await page.waitForSelector('[data-testid="chat-image-strip-item-2"] img');
  const r = await page.evaluate(() => { const s = document.querySelector('[data-testid="chat-image-strip"]'); const tiles = [...document.querySelectorAll('[data-testid^="chat-image-strip-item-"]')].map(e => { const b=e.getBoundingClientRect(), cs=getComputedStyle(e); return {w:b.width,h:b.height,bg:cs.backgroundColor,border:cs.borderTopColor,bw:cs.borderTopWidth,radius:cs.borderRadius}; }); return { calls:window.__R208_CALLS.map(x => x.index), tiles, text:document.body.innerText }; });
  assert.deepEqual(r.calls, [0,1,2]); assert.equal(r.tiles.length, 3);
  for (const t of r.tiles) { assert.equal(t.w,88); assert.equal(t.h,64); assert.equal(t.bg,'rgb(255, 255, 255)'); assert.equal(t.border,'rgb(228, 231, 236)'); assert.equal(t.bw,'1px'); assert.equal(t.radius,'10px'); }
  assert.equal(/刚刚|本地附图/.test(r.text), false);
  await page.locator('#r208-root').screenshot({ path: join(evidenceDir, 'actual-desktop-strip.png') });
});

await check('真实灯箱：点击第1张打开现行QaImageLightbox，390×844白底控件44+完整截图，点×关闭', async () => {
  await page.setViewportSize({ width:390, height:844 });
  await page.evaluate(() => { window.r208Reset(); window.__r208Respond = async () => ({ ok:true, mime:'image/png', byteLength:window.__R208_IMAGES[0].length, base64:window.__R208_IMAGES[0] }); });
  await page.evaluate(theme => { document.body.innerHTML = '<div id="r208-root"></div>'; window.__r208Mount({ agentId:'a1', messageId:'m-light', hostId:'h1', theme, text:'[登录页终稿](C:/稿/登录.png)' }); }, apple);
  await page.locator('[data-testid="chat-image-strip-item-0"]').click();
  await page.waitForSelector('[data-testid="qa-image-lightbox"]');
  const r = await page.evaluate(() => { const root=document.querySelector('[data-testid="qa-image-lightbox"]'); const b=root.getBoundingClientRect(); const cs=getComputedStyle(root); const close=document.querySelector('[data-testid="qa-image-lightbox-close"]'); const cb=close.getBoundingClientRect(); const buttons=[...root.querySelectorAll('button,[role="button"]')].map(e => ({label:e.getAttribute('aria-label')||e.textContent.trim(),w:e.getBoundingClientRect().width,h:e.getBoundingClientRect().height})); return {w:b.width,h:b.height,bg:cs.backgroundColor,close:[cb.width,cb.height],buttons,img:!!root.querySelector('img')}; });
  assert.equal(r.w,390); assert.equal(r.h,844); assert.equal(r.bg,'rgb(245, 246, 248)'); assert.deepEqual(r.close,[44,44]); assert.equal(r.img,true);
  for (const b of r.buttons.filter(x => x.w>0 && x.h>0)) assert.ok(b.h>=44 && b.w>=44, JSON.stringify(b));
  await page.screenshot({ path: join(evidenceDir,'actual-lightbox-390.png') });
  await page.locator('[data-testid="qa-image-preview-close"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="qa-image-lightbox"]'));
});

await check('手机真实Edge：5张72×56、gap8、strip可横滑，最后一张仅露约38/72，页面根无横溢', async () => {
  await page.setViewportSize({ width:390, height:844 });
  await page.evaluate(() => { window.r208Reset(); window.__r208Respond = async input => ({ ok:true, mime:'image/png', byteLength:100, base64:window.__R208_IMAGES[input.index % 3] }); });
  await page.evaluate(theme => {
    document.body.innerHTML = '<div id="r208-root"></div>'; const el=document.getElementById('r208-root'); el.style.cssText='width:390px;padding:24px 16px;background:#f5f6f8;';
    window.__r208Mount({ agentId:'a1', messageId:'m-mobile', hostId:'h1', theme, text:'六个界面：\n[登录](C:/稿/1.png)\n[工作台](C:/稿/2.png)\n[确认](C:/稿/3.png)\n[专注](C:/稿/4.png)\n[对照](C:/稿/5.png)' });
  }, apple);
  await page.waitForSelector('[data-testid="chat-image-strip-item-4"] img');
  const r = await page.evaluate(() => { const s=document.querySelector('[data-testid="chat-image-strip"]'); const sb=s.getBoundingClientRect(); const tiles=[...document.querySelectorAll('[data-testid^="chat-image-strip-item-"]')].map(e=>{const b=e.getBoundingClientRect();return {x:b.x,w:b.width,h:b.height,right:b.right};}); return {doc:[document.documentElement.clientWidth,document.documentElement.scrollWidth],strip:{x:sb.x,right:sb.right,w:sb.width,client:s.clientWidth,scroll:s.scrollWidth},tiles,calls:window.__R208_CALLS.map(x=>x.index)}; });
  assert.deepEqual(r.doc,[390,390]); assert.equal(r.tiles.length,5); assert.deepEqual(r.calls,[0,1,2,3,4]);
  for (const t of r.tiles) { assert.equal(t.w,72); assert.equal(t.h,56); }
  for (let i=1;i<r.tiles.length;i++) assert.equal(r.tiles[i].x-r.tiles[i-1].right,8);
  assert.equal(r.strip.client,358); assert.equal(r.tiles[4].x,336); assert.equal(r.tiles[4].right,408); assert.equal(r.tiles[4].right-r.strip.right,34);
  await page.locator('#r208-root').screenshot({ path: join(evidenceDir,'actual-mobile-390.png') });
});

await check('状态真实Edge同屏：灰色三点加载、TOO_LARGE不可点灰格、+3幽灵格不发第9次请求、NOT_FOUND隐藏空槽/全失败整条消失', async () => {
  await page.setViewportSize({ width:390, height:844 });
  await page.evaluate(() => {
    window.r208Reset();
    window.__r208Respond = input => {
      if (input.messageId === 'm-loading') return new Promise(() => {});
      if (input.messageId === 'm-oversize') return Promise.resolve(input.index === 0 ? { ok:true,mime:'image/png',byteLength:100,base64:window.__R208_IMAGES[0] } : { ok:false,code:'TOO_LARGE' });
      if (input.messageId === 'm-overflow') return Promise.resolve(input.index === 8 ? { ok:true,mime:'image/png',byteLength:100,base64:window.__R208_IMAGES[0] } : { ok:true,mime:'image/png',byteLength:100,base64:window.__R208_IMAGES[input.index % 3] });
      if (input.messageId === 'm-partial') return Promise.resolve(input.index === 1 ? { ok:false,code:'NOT_FOUND' } : { ok:true,mime:'image/png',byteLength:100,base64:window.__R208_IMAGES[input.index % 3] });
      return Promise.resolve({ ok:false,code:'UNSUPPORTED' });
    };
  });
  const refTexts = Array.from({length:12},(_,n)=>Array.from({length:n},(_,i)=>`[图${i+1}](C:/稿/${i+1}.png)`).join('\n'));
  await page.evaluate(({ theme, refTexts }) => {
    document.body.innerHTML = '<div id="r208-root"></div>'; const el=document.getElementById('r208-root'); el.style.cssText='width:390px;padding:16px;background:#f5f6f8;';
    const mk=(id,text)=>({agentId:'a1',messageId:id,hostId:'h1',theme,text});
    // Real images are supplied from the mockup assets only as RPC bytes in this outer visual harness.
    window.__r208MountMany([mk('m-loading',refTexts[3]),mk('m-oversize',refTexts[2]),mk('m-overflow',refTexts[11]),mk('m-partial',refTexts[3]),mk('m-all-fail',refTexts[2])]);
  }, { theme:apple, refTexts });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-image-strip-item-7"]').length>0 && document.querySelector('[data-testid="chat-image-strip-overflow"]'));
  await page.waitForTimeout(250);
  const r = await page.evaluate(() => {
    const sec = i => [...document.querySelectorAll('[data-r208-section]')][i];
    const loading=sec(0), over=sec(1), overflow=sec(2), partial=sec(3), allfail=sec(4);
    const l=loading.querySelector('[data-testid="chat-image-strip-loading-0"]'); const lb=l.getBoundingClientRect(); const dots=[...l.querySelectorAll('div div')].length;
    const dis=over.querySelector('[data-testid="chat-image-strip-oversized-1"]'); const db=dis.getBoundingClientRect();
    const ghost=overflow.querySelector('[data-testid="chat-image-strip-overflow"]'); const gb=ghost.getBoundingClientRect();
    const pTiles=[...partial.querySelectorAll('[data-testid^="chat-image-strip-item-"]')];
    return { loadingTiles:loading.querySelectorAll('[data-testid^="chat-image-strip-loading-"]').length, loading:[lb.width,lb.height], loadingBg:getComputedStyle(l).backgroundColor, dots,
      disText:dis.innerText, dis:[db.width,db.height], disBg:getComputedStyle(dis).backgroundColor, disCursor:getComputedStyle(dis).cursor, disRole:dis.getAttribute('role'), disDisabled:dis.getAttribute('aria-disabled'),
      ghostText:ghost.innerText, ghost:[gb.width,gb.height], ghostRole:ghost.getAttribute('role'), ghostTag:ghost.tagName, overflowItems:overflow.querySelectorAll('[data-testid^="chat-image-strip-item-"]').length,
      partialIds:pTiles.map(e=>e.getAttribute('data-testid')), partialGaps:pTiles.slice(1).map((e,i)=>Math.round(e.getBoundingClientRect().x-pTiles[i].getBoundingClientRect().right)), allFailHtml:allfail.innerHTML,
      calls:window.__R208_CALLS.map(x=>[x.messageId,x.index]) };
  });
  assert.equal(r.loadingTiles,3); assert.deepEqual(r.loading,[72,56]); assert.equal(r.dots,3); assert.equal(r.loadingBg,'rgb(240, 242, 245)');
  assert.equal(r.disText,'图片过大'); assert.deepEqual(r.dis,[72,56]); assert.equal(r.disBg,'rgb(240, 242, 245)'); assert.notEqual(r.disCursor,'pointer'); assert.equal(r.disRole,null); assert.equal(r.disDisabled,'true');
  assert.equal(r.ghostText,'+3'); assert.deepEqual(r.ghost,[56,56]); assert.equal(r.ghostRole,null); assert.equal(r.ghostTag,'DIV'); assert.equal(r.overflowItems,8);
  assert.deepEqual(r.partialIds,['chat-image-strip-item-0','chat-image-strip-item-2']); assert.deepEqual(r.partialGaps,[8]); assert.equal(r.allFailHtml,'');
  // An all-failed message initially requests its two candidates, then hides the whole strip.
  assert.equal(r.calls.filter(([m])=>m==='m-all-fail').length,2);
  assert.equal(r.calls.filter(([m,i])=>m==='m-overflow' && i>=8).length,0);
  assert.equal(r.calls.filter(([m])=>m==='m-loading').length,3);
  // Like the approved states mockup, show the overflow strip at its real horizontal scroll end so +3 is visible.
  await page.evaluate(() => { const s=[...document.querySelectorAll('[data-r208-section]')][2].querySelector('[data-testid="chat-image-strip"]'); s.scrollLeft=s.scrollWidth; });
  await page.waitForTimeout(80);
  await page.screenshot({ path: join(evidenceDir,'actual-states-390.png') });
});

const runParityCase = async c => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => { window.r208Reset(); window.__r208Respond = async () => ({ ok:true, mime:'image/png', byteLength:100, base64:window.__R208_IMAGES[0] }); });
  await page.evaluate(({ theme, c }) => { document.body.innerHTML = '<div id="r208-root"></div>'; window.__r208Mount({ agentId:'a1', messageId:c.id, hostId:'h1', theme, text:c.text }); }, { theme: apple, c });
  await page.waitForFunction(n => document.querySelectorAll('[data-testid^="chat-image-strip-item-"] img').length >= n, c.waitTiles, { timeout: 1500 }).catch(() => {});
  await page.waitForTimeout(350);
  const r = await page.evaluate(() => ({
    ready: [...document.querySelectorAll('[data-testid^="chat-image-strip-item-"] img')].map(e => e.getAttribute('alt')),
    loading: document.querySelectorAll('[data-testid^="chat-image-strip-loading-"]').length,
    calls: window.__R208_CALLS.map(x => x.index),
    present: !!document.querySelector('[data-testid="chat-image-strip"]'),
  }));
  assert.equal(r.loading, 0, `${c.id}: no forever-loading tiles`);
  assert.equal(r.present, true, `${c.id}: real strip must be present with candidate(s)`);
  assert.deepEqual(r.ready, c.expectedAlts, `${c.id}: only genuine Markdown images outside math are rendered`);
  assert.deepEqual(r.calls, c.expectedAlts.map((_, i) => i), `${c.id}: RPC count/indexes match visible genuine images only`);
};
await check('R208 R2-MF-01 真实Edge正例：偶数双反斜杠是字面量，不吞后续两张真图且只对真图发RPC', async () => {
  await runParityCase({ id: 'm-r2-literal-even', waitTiles: 2, text: String.raw`字面 \\( 不是公式，后面第一张 [字面后真图一](C:/稿/r2-visible-a.png) 与第二张 [字面后真图二](C:/稿/r2-visible-b.png)` , expectedAlts: ['字面后真图一','字面后真图二'] });
});
await check('R208 R2-MF-01 真实Edge反例：公式内双反斜杠不提前闭合，公式内伪图不发RPC，真闭合后仅公式外真图可见', async () => {
  await runParityCase({ id: 'm-r2-even-close', waitTiles: 1, text: String.raw`公式 \( 内部 \\) [公式内伪图](C:/稿/r2-hidden.png) 再正常闭合 \) 后面 [公式外真图](C:/稿/r2-after.png)`, expectedAlts: ['公式外真图'] });
});

/* ---------------- R256 / REQ-124: real Edge ChatAssistantBody + filmstrip + pure-link dedupe ---------------- */
const R256_LIST = 'session-workbench.chat.session.images.list';
const R256_READ = 'session-workbench.chat.session.image.read';
const R256_OLD = 'session-workbench.chat.message.image.read';
const waitCounter = async text => { await page.waitForFunction(t => document.querySelector('[data-testid="qa-image-lightbox-counter-text"]')?.textContent === t, text, { timeout: 4000 }); };
const R256_ITEMS = [
  { kind:'assistant', messageId:'m-inline', index:0, alt:'大图一', fileName:'inline-a.png' },
  { kind:'assistant', messageId:'m-inline', index:1, alt:'大图二', fileName:'inline-b.png' },
  { kind:'assistant', messageId:'m-old', index:0, alt:'旧图三', fileName:'old-c.png' },
  { kind:'assistant', messageId:'m-old', index:1, alt:'旧图四', fileName:'old-d.png' },
  { kind:'user', messageId:'u1', imageId:'u-1', index:0, alt:'用户图五', fileName:'mine-e.png' },
  { kind:'assistant', messageId:'m-next', index:0, alt:'后续图六', fileName:'next-f.png' },
];
const R256_INLINE_TEXT = '说明文字\n![大图一](C:/稿/inline-a.png)\n![大图二](C:/稿/inline-b.png)\n结尾正文';
const r256Rect = `(s) => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return { x:b.x, y:b.y, w:b.width, h:b.height, top:b.top, bottom:b.bottom, left:b.left, right:b.right }; }`;
async function runR256Filmstrip({ width, height, label }) {
  await page.setViewportSize({ width, height });
  await page.evaluate(({ width, height, theme, items, text }) => {
    window.__r256ResetCache?.();
    window.__R256_CALLS = [];
    const ok = i => ({ ok:true, mime:'image/png', byteLength:100, base64:window.__R208_IMAGES[i % window.__R208_IMAGES.length] });
    window.__R256_RESPOND = async (name, input) => {
      window.__R256_CALLS.push({ name, input });
      if (name === R256_LIST_NAME) return { ok:true, items, truncated:false };
      if (name === R256_READ_NAME || name === R256_OLD_NAME) return ok(input.index);
      return { ok:false, code:'NOT_FOUND' };
    };
    const R256_LIST_NAME = 'session-workbench.chat.session.images.list';
    const R256_READ_NAME = 'session-workbench.chat.session.image.read';
    const R256_OLD_NAME = 'session-workbench.chat.message.image.read';
    document.body.innerHTML = '<div id="r208-root"></div>';
    window.scrollTo(0, 0);
    const el = document.getElementById('r208-root');
    el.style.cssText = `width:${width}px;height:${height}px;box-sizing:border-box;padding:${width >= 800 ? '24px' : '16px'};background:#f5f6f8;overflow-y:auto;overflow-x:hidden;`;
    window.__r256MountBody({ agentId:'a1', messageId:'m-inline', hostId:'h1', theme, text });
  }, { width, height, theme: apple, items: R256_ITEMS, text: R256_INLINE_TEXT });
  await page.waitForSelector('[data-testid="chat-inline-image-0"] img');
  await page.waitForSelector('[data-testid="chat-inline-image-1"] img');
  const body = await page.evaluate(`(() => {
    const r = ${r256Rect};
    return {
      strip: document.querySelectorAll('[data-testid="chat-image-strip"]').length,
      inline: [...document.querySelectorAll('[data-testid^="chat-inline-image-"]')].map(e => e.getAttribute('data-testid')),
      inline0: r('[data-testid="chat-inline-image-0"]'), inline1: r('[data-testid="chat-inline-image-1"]'),
      doc:[document.documentElement.clientWidth, document.documentElement.scrollWidth],
      root:[document.getElementById('r208-root').clientWidth, document.getElementById('r208-root').scrollWidth],
      reads: window.__R256_CALLS.filter(c => c.name === 'session-workbench.chat.session.image.read').map(c => c.input),
      olds: window.__R256_CALLS.filter(c => c.name === 'session-workbench.chat.message.image.read').length,
    };
  })()`);
  assert.deepEqual(body.inline, ['chat-inline-image-0', 'chat-inline-image-1'], `${label}: exactly two clickable full-width inline images`);
  assert.equal(body.strip, 0, `${label}: inline ![Image] must NOT create duplicate message-bottom strip thumbnails`);
  assert.ok(body.inline0.w > width - 100 && body.inline0.h > 100, `${label}: inline image must be full-width card, not a tiny thumbnail: ${JSON.stringify(body.inline0)}`);
  assert.ok(body.inline1.top >= body.inline0.bottom - 1, `${label}: consecutive inline big images stack without overlap`);
  assert.deepEqual(body.doc, [width, width], `${label}: page must have zero horizontal overflow`);
  assert.equal(body.root[1] <= body.root[0] + 1, true, `${label}: root must not overflow horizontally: ${JSON.stringify(body.root)}`);
  assert.equal(body.olds, 0, `${label}: inline-only message must not call old strip RPC`);
  assert.deepEqual(body.reads.map(c => `${c.kind}:${c.locator}:${c.index}`).sort(), ['assistant:m-inline:0', 'assistant:m-inline:1'], `${label}: inline bodies load only their own two gallery reads`);
  // Click the first big image -> our own multi-image lightbox opens at gallery index 0 (1/6) with 6-item filmstrip.
  await page.locator('[data-testid="chat-inline-image-0"]').click();
  await page.waitForSelector('[data-testid="qa-image-lightbox"]');
  await waitCounter('1 / 6');
  await page.waitForSelector('[data-testid="qa-image-lightbox-filmstrip-item-5"]');
  await page.waitForFunction(() => !document.querySelector('[data-testid="qa-image-lightbox-loading"]'));
  const opened = await page.evaluate(`(() => {
    const r = ${r256Rect};
    const item = i => document.querySelector('[data-testid="qa-image-lightbox-filmstrip-item-' + i + '"]');
    const cs = e => getComputedStyle(e);
    const film = document.querySelector('[data-testid="qa-image-lightbox-filmstrip"]');
    return {
      caption: document.querySelector('[data-testid="qa-image-lightbox-caption"]')?.textContent,
      surfaceAlt: document.querySelector('[data-testid="qa-image-lightbox-surface"] img')?.getAttribute('alt'),
      film: r('[data-testid="qa-image-lightbox-filmstrip"]'), controls: r('[data-testid="qa-image-lightbox-zoom-controls"]'), captionRect: r('[data-testid="qa-image-lightbox-caption"]'),
      controlButtons: [...document.querySelectorAll('[data-testid="qa-image-lightbox-zoom-controls"] [role="button"]')].map(e => { const b=e.getBoundingClientRect(); return {label:e.getAttribute('aria-label'), top:b.top, bottom:b.bottom, h:b.height, w:b.width}; }),
      swipeControls: !!document.querySelector('[data-testid="qa-image-lightbox-swipe-controls"]'),
      prevCount: document.querySelectorAll('[data-testid="qa-image-lightbox-prev"]').length,
      nextCount: document.querySelectorAll('[data-testid="qa-image-lightbox-next"]').length,
      prevOutsideControls: [...document.querySelectorAll('[data-testid="qa-image-lightbox-prev"]')].filter(e => !e.closest('[data-testid="qa-image-lightbox-controls"]')).length,
      nextOutsideControls: [...document.querySelectorAll('[data-testid="qa-image-lightbox-next"]')].filter(e => !e.closest('[data-testid="qa-image-lightbox-controls"]')).length,
      items: [...document.querySelectorAll('[data-testid^="qa-image-lightbox-filmstrip-item-"]')].map(e => e.getAttribute('data-testid')),
      item0: { ...r('[data-testid="qa-image-lightbox-filmstrip-item-0"]'), borderColor:cs(item(0)).borderTopColor, borderWidth:cs(item(0)).borderTopWidth, selected:item(0).getAttribute('aria-selected'), hasImg:!!item(0).querySelector('img') },
      item2: { ...r('[data-testid="qa-image-lightbox-filmstrip-item-2"]'), borderColor:cs(item(2)).borderTopColor, selected:item(2).getAttribute('aria-selected'), hasImg:!!item(2).querySelector('img') },
      item5: { borderColor:cs(item(5)).borderTopColor, selected:item(5).getAttribute('aria-selected'), fallback:item(5).querySelector('[data-testid="qa-image-lightbox-filmstrip-fallback-5"]')?.textContent },
      filmScroll: [film.clientWidth, film.scrollWidth],
      doc:[document.documentElement.clientWidth, document.documentElement.scrollWidth], bodyScroll: document.body.scrollWidth,
      calls: window.__R256_CALLS.filter(c => c.name === 'session-workbench.chat.session.image.read').map(c => c.input),
      oldCalls: window.__R256_CALLS.filter(c => c.name === 'session-workbench.chat.message.image.read').length,
      label0: item(0).getAttribute('aria-label'), role0: item(0).getAttribute('role'),
    };
  })()`);
  assert.equal(opened.surfaceAlt, '大图一');
  assert.equal(opened.items.length, 6, `${label}: filmstrip renders all 6 thumbnails`);
  assert.equal(opened.label0, '查看第 1 张：大图一'); assert.equal(opened.role0, 'button');
  assert.equal(opened.item0.selected, 'true'); assert.equal(opened.item2.selected, 'false');
  assert.equal(opened.item0.borderColor, 'rgb(31, 41, 55)', `${label}: current filmstrip item uses accent border`);
  assert.equal(opened.item0.borderWidth, '2px');
  assert.equal(opened.item0.hasImg, true, `${label}: cached current item shows real thumbnail`);
  assert.equal(opened.item0.h >= 44 && opened.item0.w >= 52, true, `${label}: filmstrip tap target >=44px high / ~52px wide: ${JSON.stringify(opened.item0)}`);
  assert.equal(opened.item2.selected, 'false');
  assert.ok(['rgb(228, 231, 236)', 'rgb(31, 41, 55)'].includes(opened.item2.borderColor));
  if (opened.item2.hasImg) assert.equal(opened.item2.borderColor, 'rgb(228, 231, 236)', `${label}: non-current thumb uses light gray border`);
  assert.equal(opened.item5.fallback, '6', `${label}: remote uncached item shows clean numbered fallback card`);
  assert.ok(opened.film && opened.controls && opened.captionRect, `${label}: geometry missing`);
  assert.ok(opened.film.bottom <= opened.controls.top + 0.5, `${label}: filmstrip must sit above controls without overlap: ${JSON.stringify({ film:opened.film, controls:opened.controls, buttons:opened.controlButtons })}`);
  assert.ok(opened.captionRect.bottom <= opened.film.top + 0.5, `${label}: caption must sit above filmstrip without overlap: ${JSON.stringify({ caption:opened.captionRect, film:opened.film })}`);
  const compactExpected = width < 600;
  assert.equal(opened.swipeControls, compactExpected, `${label}: production ChatAssistantBody auto-compact must ${compactExpected ? 'show' : 'hide'} the compact bottom prev/next row without an explicit compact prop`);
  assert.equal(opened.prevOutsideControls, compactExpected ? 0 : 1, `${label}: compact layout hides floating side previous arrows; desktop keeps its one side arrow`);
  assert.equal(opened.nextOutsideControls, compactExpected ? 0 : 1, `${label}: compact layout hides floating side next arrows; desktop keeps its one side arrow`);
  assert.equal(opened.prevCount, 1, `${label}: exactly one previous control (compact row or wide floating)`);
  assert.equal(opened.nextCount, 1, `${label}: exactly one next control (compact row or wide floating)`);
  assert.deepEqual(opened.doc, [width, width], `${label}: lightbox filmstrip causes zero horizontal page overflow`);
  assert.equal(opened.bodyScroll <= width, true, `${label}: body scrollWidth <= viewport: ${opened.bodyScroll}`);
  // Only ±2 neighbors prefetched: initial reads = current-message inline 0/1 cached + m-old#0 (global +2). Never the whole 6-item gallery.
  assert.deepEqual(opened.calls.map(c => `${c.kind}:${c.locator}:${c.index}`).sort(), ['assistant:m-inline:0', 'assistant:m-inline:1', 'assistant:m-old:0'], `${label}: filmstrip render must not bulk-fetch all gallery images`);
  assert.equal(opened.oldCalls, 0, `${label}: inline big-image gallery must not call old strip RPC`);
  await page.screenshot({ path: join(evidenceDir, `r256-filmstrip-${label}.png`) });
  // Click the 3rd thumbnail -> immediate jump to 3/6, current highlight moves, filmstrip remains above controls.
  await page.locator('[data-testid="qa-image-lightbox-filmstrip-item-2"]').click();
  await waitCounter('3 / 6');
  await page.waitForFunction(() => document.querySelector('[data-testid="qa-image-lightbox-surface"] img')?.getAttribute('alt') === '旧图三' && !document.querySelector('[data-testid="qa-image-lightbox-loading"]'));
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="qa-image-lightbox-filmstrip-item-0"] img').length === 1 && document.querySelectorAll('[data-testid="qa-image-lightbox-filmstrip-item-3"] img').length === 1);
  const jumped = await page.evaluate(`(() => {
    const r = ${r256Rect}; const item = i => document.querySelector('[data-testid="qa-image-lightbox-filmstrip-item-' + i + '"]'); const cs = e => getComputedStyle(e);
    return { counter:document.querySelector('[data-testid="qa-image-lightbox-counter-text"]')?.textContent, alt:document.querySelector('[data-testid="qa-image-lightbox-surface"] img')?.getAttribute('alt'),
      caption:document.querySelector('[data-testid="qa-image-lightbox-caption"]')?.textContent,
      sel0:item(0).getAttribute('aria-selected'), sel2:item(2).getAttribute('aria-selected'), border2:cs(item(2)).borderTopColor, border0:cs(item(0)).borderTopColor,
      film:r('[data-testid="qa-image-lightbox-filmstrip"]'), controls:r('[data-testid="qa-image-lightbox-zoom-controls"]'), captionRect:r('[data-testid="qa-image-lightbox-caption"]'),
      doc:[document.documentElement.clientWidth,document.documentElement.scrollWidth],
      calls:window.__R256_CALLS.filter(c => c.name === 'session-workbench.chat.session.image.read').map(c => c.input) };
  })()`);
  assert.equal(jumped.counter, '3 / 6'); assert.equal(jumped.alt, '旧图三'); assert.equal(jumped.caption, 'old-c.png');
  assert.equal(jumped.sel2, 'true'); assert.equal(jumped.sel0, 'false'); assert.equal(jumped.border2, 'rgb(31, 41, 55)');
  assert.notEqual(jumped.border0, 'rgb(31, 41, 55)');
  assert.ok(jumped.film.bottom <= jumped.controls.top + 0.5, `${label}: filmstrip still above controls after jump`);
  assert.ok(jumped.captionRect.bottom <= jumped.film.top + 0.5, `${label}: caption still above filmstrip after jump`);
  assert.deepEqual(jumped.doc, [width, width], `${label}: zero horizontal overflow after jump`);
  const readKeys = jumped.calls.map(c => `${c.kind}:${c.locator}:${c.index}`);
  assert.equal(readKeys.includes('assistant:m-next:0'), false, `${label}: farthest gallery item never bulk-fetched`);
  assert.equal(new Set(readKeys).size <= 5, true, `${label}: bounded ±2 reads only, got ${JSON.stringify([...new Set(readKeys)])}`);
  await page.screenshot({ path: join(evidenceDir, `r256-filmstrip-jump-${label}.png`) });
  await page.locator('[data-testid="qa-image-preview-close"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="qa-image-lightbox"]'));
}
await check('R256-EDGE-FILMSTRIP-DESKTOP 真实 Edge 1280x800：连续 ![Image] 只渲染全宽 chat-inline-image-* 零重复缩略图；点击大图进入多图灯箱+底部 filmstrip，±2 预载不全量 RPC，点击第3张直跳并同步高亮、零重叠零横向溢出', async () => {
  await runR256Filmstrip({ width:1280, height:800, label:'desktop-1280' });
});
await check('R256-EDGE-FILMSTRIP-MOBILE-390 真实 Edge 390x844：连续 ![Image] 只渲染全宽可点大图且零重复缩略图条；点击大图进入多图灯箱+底部横排可点 filmstrip，±2 预载不全量 RPC，点第3张直跳3/6、当前高亮同步、caption/胶片/底栏互不重叠、零横向溢出', async () => {
  await runR256Filmstrip({ width:390, height:844, label:'mobile-390' });
});
await check('R256-EDGE-FILMSTRIP-MOBILE-320 真实 Edge 320x720：窄屏连续 ![Image] 全宽可点大图+多图灯箱底部 filmstrip 点击第3张直跳，当前高亮同步，caption/胶片/底栏互不重叠，零横向溢出', async () => {
  await runR256Filmstrip({ width:320, height:720, label:'mobile-320' });
});
async function runR256LinkStrip({ width, height, label, compact }) {
  await page.setViewportSize({ width, height });
  const linkItems = [
    { kind:'assistant', messageId:'m-links', index:0, alt:'链接一', fileName:'l1.png', stripIndex:0 },
    { kind:'assistant', messageId:'m-links', index:1, alt:'链接二', fileName:'l2.png', stripIndex:1 },
    { kind:'assistant', messageId:'m-links', index:2, alt:'链接三', fileName:'l3.png', stripIndex:2 },
  ];
  const linkText = '请看三份交付稿：\n[链接一](C:/稿/l1.png)\n[链接二](C:/稿/l2.png)\n[链接三](C:/稿/l3.png)';
  await page.evaluate(({ theme, items, text, width, height }) => {
    window.__r256ResetCache?.(); window.__R256_CALLS = [];
    window.__R256_RESPOND = async (name, input) => {
      window.__R256_CALLS.push({ name, input });
      if (name === 'session-workbench.chat.session.images.list') return { ok:true, items, truncated:false };
      if (name === 'session-workbench.chat.message.image.read' || name === 'session-workbench.chat.session.image.read') return { ok:true, mime:'image/png', byteLength:100, base64:window.__R208_IMAGES[input.index % 3] };
      return { ok:false, code:'NOT_FOUND' };
    };
    document.body.innerHTML = '<div id="r208-root"></div>';
    window.scrollTo(0, 0);
    const el = document.getElementById('r208-root'); el.style.cssText = `width:${width}px;height:${height}px;box-sizing:border-box;padding:24px;background:#f5f6f8;overflow-y:auto;overflow-x:hidden;`;
    window.__r256MountBody({ agentId:'a1', messageId:'m-links', hostId:'h1', theme, text });
  }, { theme:apple, items:linkItems, text:linkText, width, height });
  await page.waitForSelector('[data-testid="chat-image-strip-item-2"] img');
  const before = await page.evaluate(() => ({
    strip: document.querySelectorAll('[data-testid="chat-image-strip"]').length,
    tiles: document.querySelectorAll('[data-testid^="chat-image-strip-item-"]').length,
    tileRects: [...document.querySelectorAll('[data-testid^="chat-image-strip-item-"]')].map(e => { const b = e.getBoundingClientRect(); return { w:b.width, h:b.height }; }),
    inline: document.querySelectorAll('[data-testid^="chat-inline-image-"]').length,
    doc:[document.documentElement.clientWidth,document.documentElement.scrollWidth],
    root:[document.getElementById('r208-root').clientWidth, document.getElementById('r208-root').scrollWidth],
    oldCalls:window.__R256_CALLS.filter(c => c.name === 'session-workbench.chat.message.image.read').map(c => c.input.index),
    readCalls:window.__R256_CALLS.filter(c => c.name === 'session-workbench.chat.session.image.read').length,
  }));
  assert.equal(before.strip, 1); assert.equal(before.tiles, 3); assert.equal(before.inline, 0, `${label}: pure local links stay links in Markdown, never inline big images`);
  assert.deepEqual(before.doc, [width,width], `${label}: zero horizontal page overflow`); assert.equal(before.root[1] <= before.root[0] + 1, true, `${label}: root zero horizontal overflow ${JSON.stringify(before.root)}`);
  assert.deepEqual(before.oldCalls, [0,1,2]);
  // Production call shape carries NO explicit compact prop: mobile widths must auto-select 72×56; desktop stays 88×64.
  const expectedTile = compact ? { w:72, h:56 } : { w:88, h:64 };
  for (const tileRect of before.tileRects) assert.deepEqual({ w:Math.round(tileRect.w), h:Math.round(tileRect.h) }, expectedTile, `${label}: pure-link tile compact size auto-detected without explicit compact prop: ${JSON.stringify(before.tileRects)}`);
  await page.locator('[data-testid="chat-image-strip-item-0"]').click();
  await page.waitForSelector('[data-testid="qa-image-lightbox"]');
  await waitCounter('1 / 3');
  await page.waitForSelector('[data-testid="qa-image-lightbox-filmstrip-item-2"] img');
  const opened = await page.evaluate(() => ({
    alt: document.querySelector('[data-testid="qa-image-lightbox-surface"] img')?.getAttribute('alt'),
    selected: document.querySelector('[data-testid="qa-image-lightbox-filmstrip-item-0"]')?.getAttribute('aria-selected'),
    reads: window.__R256_CALLS.filter(c => c.name === 'session-workbench.chat.session.image.read').length,
    swipeControls: !!document.querySelector('[data-testid="qa-image-lightbox-swipe-controls"]'),
    prevCount: document.querySelectorAll('[data-testid="qa-image-lightbox-prev"]').length,
    nextCount: document.querySelectorAll('[data-testid="qa-image-lightbox-next"]').length,
    prevOutsideControls: [...document.querySelectorAll('[data-testid="qa-image-lightbox-prev"]')].filter(e => !e.closest('[data-testid="qa-image-lightbox-controls"]')).length,
    nextOutsideControls: [...document.querySelectorAll('[data-testid="qa-image-lightbox-next"]')].filter(e => !e.closest('[data-testid="qa-image-lightbox-controls"]')).length,
    prevInCompactRow: document.querySelectorAll('[data-testid="qa-image-lightbox-swipe-controls"] [data-testid="qa-image-lightbox-prev"]').length,
    nextInCompactRow: document.querySelectorAll('[data-testid="qa-image-lightbox-swipe-controls"] [data-testid="qa-image-lightbox-next"]').length,
    prevRect: (() => { const e = document.querySelector('[data-testid="qa-image-lightbox-controls"] [data-testid="qa-image-lightbox-prev"]'); if (!e) return null; const b = e.getBoundingClientRect(); return { w:Math.round(b.width), h:Math.round(b.height), bottom:Math.round(b.bottom) }; })(),
    controlsBottom: getComputedStyle(document.querySelector('[data-testid="qa-image-lightbox-controls"]')).bottom,
    doc:[document.documentElement.clientWidth,document.documentElement.scrollWidth],
  }));
  assert.equal(opened.alt, '链接一'); assert.equal(opened.selected, 'true');
  assert.equal(opened.reads, 0, `${label}: strip-loaded link images reused by gallery with zero extra READ RPC`);
  assert.equal(opened.swipeControls, compact, `${label}: compact bottom prev/next row matches auto-compact (compact=${compact})`);
  assert.equal(opened.prevOutsideControls, compact ? 0 : 1, `${label}: no floating side previous arrow on compact; desktop keeps one`);
  assert.equal(opened.nextOutsideControls, compact ? 0 : 1, `${label}: no floating side next arrow on compact; desktop keeps one`);
  assert.equal(opened.prevCount, 1, `${label}: exactly one previous control`); assert.equal(opened.nextCount, 1, `${label}: exactly one next control`);
  assert.equal(opened.prevInCompactRow, compact ? 1 : 0, `${label}: compact prev control lives in the bottom compact row`);
  assert.equal(opened.nextInCompactRow, compact ? 1 : 0, `${label}: compact next control lives in the bottom compact row`);
  if (compact) {
    assert.equal(opened.controlsBottom, '16px', `${label}: compact Web controls use 16px bottom inset`);
    assert.ok(opened.prevRect && opened.prevRect.w >= 44 && opened.prevRect.h >= 44, `${label}: compact bottom prev tap target >=44x44: ${JSON.stringify(opened.prevRect)}`);
    await page.screenshot({ path: join(evidenceDir, `r256-link-strip-${label}.png`) });
  } else {
    assert.equal(opened.controlsBottom, '24px', `${label}: desktop controls keep 24px bottom inset`);
  }
  assert.deepEqual(opened.doc, [width,width], `${label}: zero horizontal overflow with lightbox open`);
  await page.locator('[data-testid="qa-image-lightbox-filmstrip-item-2"]').click();
  await waitCounter('3 / 3');
  await page.waitForFunction(() => document.querySelector('[data-testid="qa-image-lightbox-surface"] img')?.getAttribute('alt') === '链接三');
  const jumped = await page.evaluate(() => ({ selected:document.querySelector('[data-testid="qa-image-lightbox-filmstrip-item-2"]')?.getAttribute('aria-selected'), prev:document.querySelector('[data-testid="qa-image-lightbox-filmstrip-item-0"]')?.getAttribute('aria-selected'), doc:[document.documentElement.clientWidth,document.documentElement.scrollWidth] }));
  assert.equal(jumped.selected, 'true'); assert.equal(jumped.prev, 'false'); assert.deepEqual(jumped.doc, [width,width]);
  await page.locator('[data-testid="qa-image-preview-close"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="qa-image-lightbox"]'));
}
await check('R256-EDGE-LINK-STRIP-DESKTOP 真实 Edge 1280x800：同条消息纯本地链接聚成一横排缩略图且不拆 Markdown，点击缩略图进入同一多图灯箱+filmstrip，已缓存链接零额外 READ RPC，零横向溢出', async () => {
  await runR256LinkStrip({ width:1280, height:800, label:'desktop-1280', compact:false });
});
await check('R256-r2-MF03-EDGE-LINK-STRIP-MOBILE-390 真实 Edge 390x844 生产形态不传 compact：纯链接瓦片自动 72×56，点击缩略图进入紧凑底栏灯箱（含 ‹/› 按钮、无左右悬浮箭头、零额外 READ、零横向溢出）', async () => {
  await runR256LinkStrip({ width:390, height:844, label:'mobile-390', compact:true });
});
await check('R256-r2-MF03-EDGE-LINK-STRIP-MOBILE-320 真实 Edge 320x720 生产形态不传 compact：纯链接瓦片自动 72×56，窄屏紧凑底栏含 ‹/› 按钮、无左右悬浮箭头、零额外 READ、零横向溢出', async () => {
  await runR256LinkStrip({ width:320, height:720, label:'mobile-320', compact:true });
});

async function runR256PortraitCaption({ width, height, label }) {
  await page.setViewportSize({ width, height });
  const portraitItems = [
    { kind:'assistant', messageId:'m-portrait', index:0, alt:'竖图一', fileName:'portrait.png' },
    { kind:'assistant', messageId:'m-portrait', index:1, alt:'竖图二', fileName:'portrait-b.png' },
    { kind:'assistant', messageId:'m-portrait', index:2, alt:'竖图三', fileName:'portrait-c.png' },
  ];
  const portraitText = '竖长原图说明：\n![竖图一](C:/稿/portrait.png)\n![竖图二](C:/稿/portrait-b.png)';
  await page.evaluate(({ theme, items, text, width, height, portrait }) => {
    window.__r256ResetCache?.(); window.__R256_CALLS = [];
    window.__R256_RESPOND = async (name, input) => {
      window.__R256_CALLS.push({ name, input });
      if (name === 'session-workbench.chat.session.images.list') return { ok:true, items, truncated:false };
      if (name === 'session-workbench.chat.message.image.read' || name === 'session-workbench.chat.session.image.read') return { ok:true, mime:'image/png', byteLength:700, base64:portrait };
      return { ok:false, code:'NOT_FOUND' };
    };
    document.body.innerHTML = '<div id="r208-root"></div>';
    window.scrollTo(0, 0);
    const el = document.getElementById('r208-root'); el.style.cssText = `width:${width}px;height:${height}px;box-sizing:border-box;padding:24px;background:#f5f6f8;overflow-y:auto;overflow-x:hidden;`;
    window.__r256MountBody({ agentId:'a1', messageId:'m-portrait', hostId:'h1', theme, text });
  }, { theme:apple, items:portraitItems, text:portraitText, width, height, portrait:portraitBase64 });
  await page.waitForSelector('[data-testid="chat-inline-image-0"] img');
  await page.waitForSelector('[data-testid="chat-inline-image-1"] img');
  await page.locator('[data-testid="chat-inline-image-0"]').click();
  await page.waitForSelector('[data-testid="qa-image-lightbox"]');
  await waitCounter('1 / 3');
  await page.waitForSelector('[data-testid="qa-image-lightbox-filmstrip-item-2"] img');
  await page.waitForFunction(() => {
    const img = document.querySelector('[data-testid="qa-image-lightbox-surface"] img');
    return img && img.complete && img.naturalWidth === 100 && img.naturalHeight === 400 && !document.querySelector('[data-testid="qa-image-lightbox-loading"]');
  });
  const geo = await page.evaluate(() => {
    const r = e => { const b = e.getBoundingClientRect(); return { left:b.left, top:b.top, right:b.right, bottom:b.bottom, width:b.width, height:b.height }; };
    const img = document.querySelector('[data-testid="qa-image-lightbox-surface"] img');
    const captionEl = document.querySelector('[data-testid="qa-image-lightbox-caption"]');
    const filmstripEl = document.querySelector('[data-testid="qa-image-lightbox-filmstrip"]');
    const controlsEl = document.querySelector('[data-testid="qa-image-lightbox-controls"]');
    const zoomRowEl = document.querySelector('[data-testid="qa-image-lightbox-zoom-controls"]');
    const scrollEl = document.querySelector('[data-testid="qa-image-lightbox-scroll"]');
    const box = r(img);
    const nw = img.naturalWidth, nh = img.naturalHeight;
    let draw = { ...box };
    if (nw > 0 && nh > 0) {
      const imageAspect = nw / nh, boxAspect = box.width / box.height;
      let drawW, drawH;
      if (imageAspect > boxAspect) { drawW = box.width; drawH = box.width / imageAspect; } else { drawH = box.height; drawW = box.height * imageAspect; }
      const left = box.left + (box.width - drawW) / 2, top = box.top + (box.height - drawH) / 2;
      draw = { left, top, right: left + drawW, bottom: top + drawH, width: drawW, height: drawH };
    }
    const cap = r(captionEl), film = r(filmstripEl), controls = r(controlsEl), zoomRow = r(zoomRowEl);
    const overlap = (a, b) => {
      const w = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
      const h = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
      return { w, h, area: w * h };
    };
    const rootEl = document.getElementById('r208-root');
    const controlsStyle = getComputedStyle(controlsEl);
    return {
      natural: [nw, nh], draw, caption: cap, film, controls, zoomRow,
      captionFilm: overlap(cap, film), filmControls: overlap(film, zoomRow), captionControls: overlap(cap, controls),
      imageCaptionRawBox: overlap(draw, cap),
      captionText: captionEl.textContent,
      doc: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
      root: [rootEl.clientWidth, rootEl.scrollWidth],
      scrollPaddingBottom: getComputedStyle(scrollEl.firstElementChild ?? scrollEl).paddingBottom,
      swipeControls: !!document.querySelector('[data-testid="qa-image-lightbox-swipe-controls"]'),
      pointers: [...document.querySelectorAll('[data-testid="qa-image-lightbox-prev"],[data-testid="qa-image-lightbox-next"]')].length,
      prevOutside: [...document.querySelectorAll('[data-testid="qa-image-lightbox-prev"]')].filter(e => !e.closest('[data-testid="qa-image-lightbox-controls"]')).length,
      controlsBottom: controlsStyle.bottom,
      zoomButtons: [...document.querySelectorAll('[data-testid="qa-image-lightbox-zoom-controls"] [role="button"]')].map(e => { const b = e.getBoundingClientRect(); return { w:Math.round(b.width), h:Math.round(b.height), top:Math.round(b.top), bottom:Math.round(b.bottom) }; }),
    };
  });
  assert.deepEqual(geo.natural, [100,400], `${label}: real 100×400 portrait PNG decoded`);
  assert.equal(geo.captionText, 'portrait.png');
  assert.ok(geo.draw.height > 200 && geo.draw.width > 0, `${label}: portrait draw box measured with real natural aspect: ${JSON.stringify(geo.draw)}`);
  assert.equal(geo.imageCaptionRawBox.area, 0, `${label}: portrait draw box × caption overlap area must be strictly 0: ${JSON.stringify(geo.imageCaptionRawBox)}`);
  assert.equal(geo.captionFilm.area, 0, `${label}: caption↑filmstrip overlap must be exactly 0: ${JSON.stringify(geo.captionFilm)}`);
  assert.equal(geo.filmControls.area, 0, `${label}: filmstrip↑controls overlap must be exactly 0: ${JSON.stringify(geo.filmControls)}`);
  assert.equal(geo.captionControls.area, 0, `${label}: caption↑controls overlap must be exactly 0`);
  assert.ok(geo.draw.bottom <= geo.caption.top + 0.6, `${label}: 100×400 bitmap draw box bottom (${geo.draw.bottom}) must sit above caption top (${geo.caption.top}); overlap=${JSON.stringify(geo.imageCaptionRawBox)}`);
  assert.deepEqual(geo.doc, [width,width], `${label}: zero horizontal page overflow`);
  assert.equal(geo.root[1] <= geo.root[0] + 1, true, `${label}: root zero horizontal overflow`);
  assert.equal(geo.swipeControls, width < 600, `${label}: compact controls auto-detected on narrow viewport`);
  assert.equal(geo.prevOutside, width < 600 ? 0 : 1, `${label}: compact hides floating side arrow; desktop keeps exactly one`);
  const minControlTap = width < 600 ? 44 : 40;
  for (const button of geo.zoomButtons) assert.ok(button.w >= minControlTap && button.h >= minControlTap, `${label}: bottom control tap target >=${minControlTap}: ${JSON.stringify(button)}`);
  await page.screenshot({ path: join(evidenceDir, `r256-portrait-caption-${label}.png`) });
  await page.locator('[data-testid="qa-image-preview-close"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="qa-image-lightbox"]'));
}
await check('R256-r2-MF04-EDGE-PORTRAIT-CAPTION-DESKTOP 真实 Edge 1280x800：100×400 竖长 PNG 的绘制框底边在 caption 上方零交叠，caption–filmstrip–底栏互不重叠，零横向溢出', async () => {
  await runR256PortraitCaption({ width:1280, height:800, label:'desktop-1280' });
});
await check('R256-r2-MF04-EDGE-PORTRAIT-CAPTION-MOBILE-390 真实 Edge 390x844：100×400 竖长 PNG 紧凑底栏，caption 完整占位纳入 Web 底部 padding，绘制框与 caption 交叠面积为 0，零横向溢出', async () => {
  await runR256PortraitCaption({ width:390, height:844, label:'mobile-390' });
});
await check('R256-r2-MF04-EDGE-PORTRAIT-CAPTION-MOBILE-320 真实 Edge 320x720：100×400 竖长 PNG 窄屏紧凑底栏，caption/胶片/控制按钮零重叠，绘制框与 caption 交叠面积为 0，零横向溢出', async () => {
  await runR256PortraitCaption({ width:320, height:720, label:'mobile-320' });
});

console.log(JSON.stringify({ edge:true, checks:count, failures:failures.length, evidenceDir, errors }, null, 2));
await browser.close(); server.close();
if (failures.length) process.exit(1);
