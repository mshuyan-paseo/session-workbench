import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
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
    const text = '原样正文 ![甲](C:/稿/a.png) 尾部';
    const stream = p.transformer.transform({ item:{ type:'assistant_message', messageId:'m1', text }, phase:'streaming' });
    const none = p.transformer.transform({ item:{ type:'assistant_message', messageId:'m1', text:'纯文字 ![远程](https://x/a.png)' }, phase:'complete' });
    const joined = p.transformer.transform({ item:{ type:'assistant_message', messageId:'m2', text:`${text} ![乙](C:/稿/b.png)` }, phase:'complete' });
    p.stop();
    return { kind:p.renderer.kind, version:p.renderer.version, stream, none, joined, removed:p.removed };
  });
  assert.equal(r.kind, 'chat-image-strip'); assert.equal(r.version, 1); assert.equal(r.stream, undefined); assert.equal(r.none, undefined);
  assert.deepEqual(r.joined.items[0], { type:'plugin', kind:'chat-image-strip', version:1, data:{ messageId:'m2', text:'原样正文 ![甲](C:/稿/a.png) 尾部 ![乙](C:/稿/b.png)' } });
  assert.deepEqual(r.removed, ['renderer','transformer']);
});

await check('桌面真实Edge：3张88×64白瓦片+1px边+radius10，仅发起3次RPC，不显示“刚刚/本地附图”示意chrome', async () => {
  await page.setViewportSize({ width:1280, height:800 });
  await page.evaluate(() => { window.r208Reset(); window.__r208Respond = async input => ({ ok:true, mime:'image/png', byteLength:100, base64:window.__R208_IMAGES[input.index % 3] }); });
  await page.evaluate(theme => {
    document.body.innerHTML = '<div id="r208-root"></div>';
    document.getElementById('r208-root').style.cssText = 'width:760px;padding:24px;background:#f5f6f8;';
    window.__r208Mount({ agentId:'a1', messageId:'m-desktop', hostId:'h1', theme, text:'交付引用如下：\n![登录页终稿](C:/稿/登录.png)\n![工作台总览](C:/稿/工作台.png)\n![移动端确认页](C:/稿/确认.png)' });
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
  await page.evaluate(theme => { document.body.innerHTML = '<div id="r208-root"></div>'; window.__r208Mount({ agentId:'a1', messageId:'m-light', hostId:'h1', theme, text:'![登录页终稿](C:/稿/登录.png)' }); }, apple);
  await page.locator('[data-testid="chat-image-strip-item-0"]').click();
  await page.waitForSelector('[data-testid="qa-image-lightbox"]');
  const r = await page.evaluate(() => { const root=document.querySelector('[data-testid="qa-image-lightbox"]'); const b=root.getBoundingClientRect(); const cs=getComputedStyle(root); const close=document.querySelector('[data-testid="qa-image-lightbox-close"]'); const cb=close.getBoundingClientRect(); const buttons=[...root.querySelectorAll('button,[role="button"]')].map(e => ({label:e.getAttribute('aria-label')||e.textContent.trim(),w:e.getBoundingClientRect().width,h:e.getBoundingClientRect().height})); return {w:b.width,h:b.height,bg:cs.backgroundColor,close:[cb.width,cb.height],buttons,img:!!root.querySelector('img')}; });
  assert.equal(r.w,390); assert.equal(r.h,844); assert.equal(r.bg,'rgb(245, 246, 248)'); assert.deepEqual(r.close,[44,44]); assert.equal(r.img,true);
  for (const b of r.buttons.filter(x => x.w>0 && x.h>0)) assert.ok(b.h>=44 && b.w>=44, JSON.stringify(b));
  await page.screenshot({ path: join(evidenceDir,'actual-lightbox-390.png') });
  await page.locator('[data-testid="qa-image-lightbox-close"] button, button[aria-label="关闭大图预览"]').first().click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="qa-image-lightbox"]'));
});

await check('手机真实Edge：5张72×56、gap8、strip可横滑，最后一张仅露约38/72，页面根无横溢', async () => {
  await page.setViewportSize({ width:390, height:844 });
  await page.evaluate(() => { window.r208Reset(); window.__r208Respond = async input => ({ ok:true, mime:'image/png', byteLength:100, base64:window.__R208_IMAGES[input.index % 3] }); });
  await page.evaluate(theme => {
    document.body.innerHTML = '<div id="r208-root"></div>'; const el=document.getElementById('r208-root'); el.style.cssText='width:390px;padding:24px 16px;background:#f5f6f8;';
    window.__r208Mount({ agentId:'a1', messageId:'m-mobile', hostId:'h1', theme, text:'六个界面：\n![登录](C:/稿/1.png)\n![工作台](C:/稿/2.png)\n![确认](C:/稿/3.png)\n![专注](C:/稿/4.png)\n![对照](C:/稿/5.png)' });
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
  const refTexts = Array.from({length:12},(_,n)=>Array.from({length:n},(_,i)=>`![图${i+1}](C:/稿/${i+1}.png)`).join('\n'));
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
  await runParityCase({ id: 'm-r2-literal-even', waitTiles: 2, text: String.raw`字面 \\( 不是公式，后面第一张 ![字面后真图一](C:/稿/r2-visible-a.png) 与第二张 ![字面后真图二](C:/稿/r2-visible-b.png)` , expectedAlts: ['字面后真图一','字面后真图二'] });
});
await check('R208 R2-MF-01 真实Edge反例：公式内双反斜杠不提前闭合，公式内伪图不发RPC，真闭合后仅公式外真图可见', async () => {
  await runParityCase({ id: 'm-r2-even-close', waitTiles: 1, text: String.raw`公式 \( 内部 \\) ![公式内伪图](C:/稿/r2-hidden.png) 再正常闭合 \) 后面 ![公式外真图](C:/稿/r2-after.png)`, expectedAlts: ['公式外真图'] });
});

console.log(JSON.stringify({ edge:true, checks:count, failures:failures.length, evidenceDir, errors }, null, 2));
await browser.close(); server.close();
if (failures.length) process.exit(1);
