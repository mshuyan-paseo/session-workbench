#!/usr/bin/env node
/**
 * R208 R1-S-03 — REAL HOST verification tool (NOT part of npm test / verify:ui).
 *
 * Purpose: after v0.8.20 rolls out to company-pc only, compare the SAME assistant message in the
 * REAL Paseo Web app (real daemon, real Edge page) with the plugin ENABLED (R208 public Markdown
 * shell + bottom strip) and DISABLED (v0.8.19 host original rendering). This is intentionally
 * outside automated gates: it must be run by the main controller on a real host after release.
 *
 * Operator flow (keep the same Edge page, viewport, zoom, theme, scroll position and message):
 *   1. Start Microsoft Edge with remote debugging on a dedicated port and open the real Paseo Web
 *      UI, e.g. `msedge.exe --remote-debugging-port=9333 <paseo-web-url>` (or use your normal
 *      remote-debug profile). Do not use a mock/server fixture.
 *   2. Pick a completed assistant message containing a local raster image reference and a unique
 *      visible marker phrase. Recommended: pass `--body-selector` matching that message's
 *      Markdown body root (same element in both states). Without it the tool derives the enabled
 *      body from the production strip's previous sibling, and for disabled uses a conservative
 *      unique-marker text-block heuristic — always review the two captured screenshots.
 *   3. ENABLED capture:  node tests/manual/r208-real-paseo-web-ab.mjs capture --phase enabled \
 *        --marker "<unique phrase>" --out artifacts/r208-real-host [--body-selector "<css>"]
 *        [--cdp http://127.0.0.1:9333] [--url-match <substring>]
 *   4. Without closing/reloading the page, disable ONLY session-workbench (or roll back to
 *      v0.8.19 host rendering as approved), wait until the message is rendered natively, then:
 *        ... capture --phase disabled --marker "<same phrase>" --out <same dir> [same options]
 *   5. Compare: node tests/manual/r208-real-paseo-web-ab.mjs compare --out <same dir>
 *      Exit 0 ONLY if DOM, innerText, geometry (<=0.01px), link attributes and real Ctrl+C copy
 *      text are identical. Non-zero means STOP: roll back to v0.8.19 and report; do not roll out.
 *
 * Captures land in the operator-chosen --out directory (use an external artifacts dir; they are
 * evidence, not source). This script never installs/reloads/disables anything; the human operator
 * performs the host state switch and decides rollout.
 */
import { chromium } from 'playwright';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const USAGE = 'Usage: node tests/manual/r208-real-paseo-web-ab.mjs capture --phase enabled|disabled --marker <text> --out <dir> [--cdp http://127.0.0.1:9333] [--url-match <substr>] [--body-selector <css>] [--strip-selector <css>]\n       node tests/manual/r208-real-paseo-web-ab.mjs compare --out <dir>';
function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!['capture', 'compare'].includes(command)) throw new Error(USAGE);
  const options = { command, cdp: 'http://127.0.0.1:9333', urlMatch: '', phase: '', marker: '', out: '', bodySelector: '', stripSelector: '[data-testid="chat-image-strip"]' };
  for (let i = 0; i < rest.length; i += 1) {
    const key = rest[i];
    const value = rest[i + 1];
    const map = { '--phase': 'phase', '--marker': 'marker', '--out': 'out', '--cdp': 'cdp', '--url-match': 'urlMatch', '--body-selector': 'bodySelector', '--strip-selector': 'stripSelector' };
    if (!map[key] || value === undefined || value.startsWith('--')) throw new Error(`unknown/incomplete option ${key}\n${USAGE}`);
    options[map[key]] = value; i += 1;
  }
  if (!options.out) throw new Error(USAGE);
  if (command === 'capture' && (!['enabled', 'disabled'].includes(options.phase) || !options.marker)) throw new Error(USAGE);
  return options;
}

async function capture(options) {
  const browser = await chromium.connectOverCDP(options.cdp);
  try {
    let target = null;
    for (const context of browser.contexts()) {
      for (const page of context.pages()) {
        if (options.urlMatch && !page.url().includes(options.urlMatch)) continue;
        if (page.isClosed()) continue;
        const matches = await page.evaluate(({ marker, selector }) => {
          const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          return [...document.querySelectorAll(selector || 'body')].some(el => visible(el) && (el.innerText || '').includes(marker));
        }, { marker: options.marker, selector: options.bodySelector }).catch(() => false);
        if (matches) { target = { context, page }; break; }
      }
      if (target) break;
    }
    if (!target) throw new Error(`no real Paseo Web page via ${options.cdp} contains marker. Open the real page / pass --url-match / --body-selector.`);
    const { context, page } = target;
    const stripCount = await page.locator(options.stripSelector).count();
    if (options.phase === 'enabled' && stripCount === 0) throw new Error('ENABLED capture requires the real R208 production strip (data-testid="chat-image-strip"); none visible. Is v0.8.20 running and this message a completed candidate?');
    if (options.phase === 'disabled' && stripCount > 0) throw new Error('DISABLED capture still shows R208 strip; wait for plugin disable/native re-render before capturing.');
    // Resolve the Markdown body element in-page. Explicit selector is recommended for the real app.
    const body = await page.evaluateHandle(({ marker, selector, phase, stripSelector }) => {
      const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      if (selector) {
        const hits = [...document.querySelectorAll(selector)].filter(el => visible(el) && (el.innerText || '').includes(marker));
        if (hits.length !== 1) throw new Error(`--body-selector must match exactly one visible message body containing marker; got ${hits.length}`);
        return hits[0];
      }
      if (phase === 'enabled') {
        const strips = [...document.querySelectorAll(stripSelector)].filter(visible);
        const candidates = strips.map(s => s.previousElementSibling).filter(el => el && visible(el) && (el.innerText || '').includes(marker));
        if (candidates.length !== 1) throw new Error(`could not derive unique enabled body from strip.previousElementSibling (got ${candidates.length}); pass --body-selector explicitly`);
        return candidates[0];
      }
      // Disabled/real host fallback: locate unique visible text leaf containing the marker, then
      // ascend to the nearest ancestor holding multiple Markdown block structures but still a
      // single message-sized text (no composer/textbox). Main controller should review screenshot.
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const leaves = []; let t;
      while ((t = walker.nextNode())) {
        if (!t.nodeValue?.includes(marker) || !t.parentElement || !visible(t.parentElement)) continue;
        const cs = getComputedStyle(t.parentElement);
        if (cs.visibility === 'hidden' || cs.display === 'none') continue;
        leaves.push(t.parentElement);
      }
      if (leaves.length !== 1) throw new Error(`disabled auto-discovery found ${leaves.length} text leaves containing marker; pass --body-selector explicitly`);
      let el = leaves[0]; let best = el;
      const blockSel = 'h1,h2,h3,h4,h5,h6,p,ul,ol,table,pre,blockquote,strong,em,code,a';
      for (let depth = 0; depth < 10 && el; depth += 1, el = el.parentElement) {
        const text = el.innerText || '';
        if (el.matches?.('input,textarea,[contenteditable="true"],button') || el.querySelector?.('input,textarea,[contenteditable="true"]')) break;
        if (text.length > 20000) break;
        if (el.querySelectorAll?.(blockSel).length >= 2) best = el;
      }
      return best;
    }, { marker: options.marker, selector: options.bodySelector, phase: options.phase, stripSelector: options.stripSelector });
    const snapshot = await body.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return {
        tag: el.tagName, outerHTML: el.outerHTML, innerHTML: el.innerHTML, innerText: el.innerText, textContent: el.textContent,
        geometry: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left },
        links: [...el.querySelectorAll('a')].map(a => ({ text: a.textContent, href: a.getAttribute('href') })),
        style: { color: getComputedStyle(el).color, fontFamily: getComputedStyle(el).fontFamily, fontSize: getComputedStyle(el).fontSize, lineHeight: getComputedStyle(el).lineHeight },
      };
    });
    const clip = await page.evaluate(async el => {
      const range = document.createRange(); range.selectNodeContents(el); const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
      window.__r208CopyAudit = null;
      document.addEventListener('copy', e => { window.__r208CopyAudit = { trusted: e.isTrusted, selected: window.getSelection().toString() }; }, { once: true });
      return { selected: sel.toString(), ranges: sel.rangeCount, collapsed: sel.isCollapsed };
    }, body);
    await page.keyboard.press('Control+C');
    await page.waitForTimeout(200);
    let copiedText = null;
    try { const cdp = await context.newCDPSession(page); await cdp.send('Browser.grantPermissions', { origin: new URL(page.url()).origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] }); copiedText = await page.evaluate(() => navigator.clipboard.readText()); } catch { /* fallback below */ }
    const copyAudit = await page.evaluate(() => window.__r208CopyAudit);
    if (!copyAudit?.trusted || copyAudit.selected !== clip.selected) throw new Error('real Ctrl+C did not produce trusted selection copy event');
    if (copiedText === null) copiedText = copyAudit.selected; // copy event is authoritative even if OS clipboard read permission is unavailable
    const dir = resolve(options.out); await mkdir(dir, { recursive: true });
    const screenshot = join(dir, `r208-real-host-${options.phase}.png`);
    await page.screenshot({ path: screenshot, fullPage: false });
    const record = { schema: 'r208-real-host-ab/v1', capturedAt: new Date().toISOString(), pageUrl: page.url().replace(/[?#].*$/, ''), viewport: page.viewportSize(), deviceScaleFactor: await page.evaluate(() => window.devicePixelRatio), phase: options.phase, marker: options.marker, stripCount, body: snapshot, copy: { selectedChars: clip.selected.length, clipboardChars: copiedText.length, clipboardText: copiedText.replace(/\r\n/g, '\n'), trustedCopyEvent: true }, screenshot };
    const file = join(dir, `r208-real-host-${options.phase}.json`);
    await writeFile(file, JSON.stringify(record, null, 2), 'utf8');
    console.log(`captured ${options.phase}: ${file}\n  body chars=${snapshot.innerText.length} rect=${JSON.stringify(snapshot.geometry)}\n  copied chars=${record.copy.clipboardChars}; stripCount=${stripCount}`);
    console.log('Keep page/viewport/theme/scroll unchanged; switch real host state and capture the other phase, then run compare.');
  } finally { await browser.close(); }
}

async function compare(options) {
  const dir = resolve(options.out); const load = async phase => JSON.parse(await readFile(join(dir, `r208-real-host-${phase}.json`), 'utf8'));
  const enabled = await load('enabled'); const disabled = await load('disabled');
  const checks = {
    sameViewportAndScale: JSON.stringify(enabled.viewport) === JSON.stringify(disabled.viewport) && enabled.deviceScaleFactor === disabled.deviceScaleFactor,
    enabledReallyHadStrip: enabled.stripCount > 0, disabledHadNoStrip: disabled.stripCount === 0,
    outerHTML: enabled.body.outerHTML === disabled.body.outerHTML, innerHTML: enabled.body.innerHTML === disabled.body.innerHTML,
    innerText: enabled.body.innerText === disabled.body.innerText, textContent: enabled.body.textContent === disabled.body.textContent,
    geometry: Object.keys(disabled.body.geometry).every(k => Math.abs(enabled.body.geometry[k] - disabled.body.geometry[k]) <= 0.01),
    links: JSON.stringify(enabled.body.links) === JSON.stringify(disabled.body.links), style: JSON.stringify(enabled.body.style) === JSON.stringify(disabled.body.style),
    selectionAndClipboard: enabled.copy.trustedCopyEvent && disabled.copy.trustedCopyEvent && enabled.copy.clipboardText === disabled.copy.clipboardText && enabled.copy.selectedChars === disabled.copy.selectedChars && enabled.copy.clipboardChars === disabled.copy.clipboardChars && enabled.copy.clipboardText.length > 0,
  };
  const pass = Object.values(checks).every(Boolean);
  const report = { schema: 'r208-real-host-ab-compare/v1', comparedAt: new Date().toISOString(), pass, checks, enabled: { url: enabled.pageUrl, capturedAt: enabled.capturedAt, stripCount: enabled.stripCount, rect: enabled.body.geometry, copyChars: enabled.copy.clipboardChars }, disabled: { url: disabled.pageUrl, capturedAt: disabled.capturedAt, stripCount: disabled.stripCount, rect: disabled.body.geometry, copyChars: disabled.copy.clipboardChars } };
  const file = join(dir, 'r208-real-host-compare.json'); await writeFile(file, JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify(report, null, 2));
  if (pass) console.log('PASS real host enabled-vs-disabled: DOM/innerText/geometry/copy identical. Candidate for controlled rollout.'); else console.error('FAIL real host comparison: roll back company-pc to v0.8.19 and STOP rollout.');
  process.exitCode = pass ? 0 : 1;
}

try { const options = parseArgs(process.argv.slice(2)); if (options.command === 'capture') await capture(options); else await compare(options); } catch (error) { console.error(String(error?.stack || error)); process.exitCode = 1; }
