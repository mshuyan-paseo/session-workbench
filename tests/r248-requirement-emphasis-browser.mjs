import { build } from "esbuild";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { launchHeadlessChromium } from "./launch-chromium.mjs";
import { sanitizeError } from "../shared/sanitize.ts";
import { lightTheme, darkTheme, hexToRgb } from "./host-theme.mjs";

/**
 * R248 真实 Edge UI 验收（桌面 1280 + 手机 390/320，浅色/深色）：
 * 真实生产 RequirementCard 经 fixture 的 WorkbenchHost / AnchoredSurface 挂载，
 * 浏览器真实渲染 RN Web 嵌套 <Text>（browser-host.jsx -> span）后用 getComputedStyle 实测：
 *  - 标题 **关键词** 未完成项：主题 accent + fontWeight 600，无背景色块/圆角/padding，display:inline；
 *  - 已关闭项：外层灰化 opacity 0.6 + line-through 原样保留，高亮只加字重、继承灰化色不抢焦点；
 *  - 展开说明（完成标准/最新进展）高亮：正文主色 foreground + 600；普通说明保持 foregroundMuted + 400；
 *  - 无障碍 aria-label 不读出 ** 星号；折叠态不带任何新块级盒；
 *  - 长标题含高亮跨行自然折行：各行行顶间距 === lineHeight，外层高度 === 行数 × lineHeight，零横溢；
 *  - 展开区只出现「总目标」「暂缓等待 · 原因」与带目标标题的等待行，不出现旧内部调度术语。
 */

const root = process.cwd();
const bundle = await build({
  entryPoints: ["tests/fixture.jsx"],
  bundle: true,
  write: false,
  format: "iife",
  sourcemap: "inline",
  absWorkingDir: root,
  plugins: [{
    name: "r248-browser-host",
    setup(builder) {
      builder.onResolve({ filter: /^(browser-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: "host", namespace: "r248-browser" }));
      builder.onLoad({ filter: /.*/, namespace: "r248-browser" }, async () => {
        const { readFile } = await import("node:fs/promises");
        return { contents: await readFile("tests/browser-host.jsx", "utf8"), loader: "jsx", resolveDir: root };
      });
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><style>body{font:16px system-ui;background:#f5f5f6;color:#252529;margin:0}main{max-width:780px;margin:40px auto;padding-bottom:300px}article{padding:20px;background:white;border-radius:12px;margin:20px 0;line-height:1.7}.composer{position:fixed;bottom:30px;width:780px;background:white;box-shadow:0 8px 40px #0002;border:1px solid #ddd;border-radius:14px;padding:14px;box-sizing:border-box}textarea{background:transparent;color:inherit;font:inherit;width:100%;height:70px;border:0;resize:none}.actions{display:flex;justify-content:space-between}button{cursor:pointer}.katex-mathml{position:absolute;clip:rect(1px,1px,1px,1px);padding:0;border:0;height:1px;width:1px;overflow:hidden}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll("</script", "<\\/script")}</script>`;
const server = createServer((_req, res) => { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end(html); });
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const browser = await launchHeadlessChromium();
let page;

const PLAIN = {
  R1: "修复登录后导出周报时偶尔闪退的问题并补齐回归测试",
  R2: "导出周报到表格",
  R3: "清理旧缓存",
  R4: "下线旧入口",
  R5: "导出对账表",
  R6: "整理发布说明",
  R7: "等发布窗口",
};
const TITLE_MARKS = {
  R1: ["周报"], R2: ["周报"], R3: ["清理"], R4: ["下线"], R5: ["对账表"], R6: ["整理"], R7: ["发布窗口"],
};
const OPEN_IDS = ["R1", "R2", "R5", "R6", "R7"];
const CLOSED_IDS = ["R3", "R4"];
const ROW_ITEMS = [
  {
    title: "修复登录后导出**周报**时偶尔闪退的问题并补齐回归测试",
    status: "pending",
    doneWhen: "用户能**正常登录**，导出**周报**不再闪退",
    latestNote: "已定位**会话过期**原因，正在**补回归测试**",
  },
  {
    title: "导出**周报**到表格",
    status: "in_progress",
    doneWhen: "导出的表格**能直接打开**",
    latestNote: "已完成**导出按钮**，正在**校验格式**",
  },
  { title: "**清理**旧缓存", status: "done", doneWhen: "旧缓存被**安全清除**", latestNote: "已**验证通过**" },
  { title: "**下线**旧入口", status: "cancelled", doneWhen: "旧入口不再**自动弹出**", latestNote: "已**下线**并通知用户" },
  { title: "导出**对账表**", status: "pending", blockedBy: [{ id: "R1", evidence: "接口 refreshSession 修复后才能联调" }] },
  { title: "**整理**发布说明", status: "pending", wakeExempt: "umbrella" },
  { title: "等**发布窗口**", status: "pending", wakeExempt: "window_wait", windowWaitReason: "等你下班" },
];
const DETAIL_MARKS = ["正常登录", "周报", "会话过期", "补回归测试"];
const R1_DONE_WHEN_PLAIN = "完成标准：用户能正常登录，导出周报不再闪退";
const R1_NOTE_PLAIN = "已定位会话过期原因，正在补回归测试";

const r = hex => hexToRgb(hex)[0];
const g = hex => hexToRgb(hex)[1];
const b = hex => hexToRgb(hex)[2];
const cssRgb = hex => `rgb(${r(hex)}, ${g(hex)}, ${b(hex)})`;
const luminance = hex => {
  const channel = value => {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r(hex)) + 0.7152 * channel(g(hex)) + 0.0722 * channel(b(hex));
};
const contrast = (fgHex, bgHex) => {
  const a = luminance(fgHex);
  const c = luminance(bgHex);
  return Math.round(((Math.max(a, c) + 0.05) / (Math.min(a, c) + 0.05)) * 100) / 100;
};

const evidenceDir = process.env.CA_EVIDENCE_DIR?.trim() || join(tmpdir(), "r248-requirement-emphasis-browser-evidence");
const evidence = [];
let count = 0;
const check = async (name, fn) => { await fn(); count += 1; console.log(`PASS R248-${count}: ${name}`); };

try {
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.stack ?? error.message));
  page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
  const url = `http://127.0.0.1:${server.address().port}`;
  await page.goto(url);
  await page.waitForSelector("[data-ca-scope]");

  const panelSel = '[data-testid="requirement-checklist-panel"]';
  const rowSel = id => `${panelSel} [role="button"][aria-label^="${id} "]`;
  const clickRow = async id => {
    await page.locator(rowSel(id)).click();
    await page.waitForFunction(sel => document.querySelector(sel)?.getAttribute("aria-expanded") === "true", rowSel(id));
    await page.waitForTimeout(80);
  };

  const snapshotRows = () => page.evaluate(() => {
    const panel = document.querySelector('[data-testid="requirement-checklist-panel"]');
    if (!panel) return { ok: false, reason: "panel missing" };
    const buttons = [...panel.querySelectorAll('[role="button"]')].filter(el => /^R\d+ /.test(el.getAttribute("aria-label") || ""));
    const rows = {};
    for (const button of buttons) {
      const ariaLabel = button.getAttribute("aria-label") || "";
      const id = ariaLabel.split(" ")[0];
      const frame = button.parentElement;
      const marks = [...button.querySelectorAll('[data-testid="requirement-emphasis-mark"]')];
      const title = marks.length > 0 ? marks[0].parentElement : null;
      let lineMetrics = null;
      if (title) {
        const style = getComputedStyle(title);
        const range = document.createRange();
        range.selectNodeContents(title);
        const rects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
        const tops = [];
        for (const rect of rects) {
          const top = Math.round(rect.top * 100) / 100;
          if (!tops.some(existing => Math.abs(existing - top) <= 0.5)) tops.push(top);
        }
        tops.sort((x, y) => x - y);
        const lineHeight = Number.parseFloat(style.lineHeight);
        const outerRect = title.getBoundingClientRect();
        lineMetrics = {
          lineHeight,
          lineCount: tops.length,
          tops,
          gaps: tops.slice(1).map((top, index) => Math.round((top - tops[index]) * 100) / 100),
          outerRect: { left: outerRect.left, right: outerRect.right, top: outerRect.top, bottom: outerRect.bottom, width: outerRect.width, height: outerRect.height },
          fontSize: style.fontSize,
          scrollWidth: title.scrollWidth,
          clientWidth: title.clientWidth,
        };
      }
      rows[id] = {
        ariaLabel,
        ariaExpanded: button.getAttribute("aria-expanded"),
        frameHeight: frame ? Math.round(frame.getBoundingClientRect().height * 100) / 100 : null,
        titleText: title ? title.textContent : null,
        titleTag: title ? title.tagName : null,
        idNode: (() => {
          const node = button.querySelector(`[data-testid="requirement-title-id-${id}"]`);
          if (!node) return null;
          const cs = getComputedStyle(node);
          return {
            text: node.textContent,
            color: cs.color,
            fontVariantNumeric: cs.fontVariantNumeric,
            display: cs.display,
            parentIsTitle: Boolean(title) && node.parentElement === title,
          };
        })(),
        sublineText: frame?.querySelector(`[data-testid="requirement-live-subline-${id}"]`)?.textContent ?? null,
        titleStyle: title ? (() => {
          const cs = getComputedStyle(title);
          return {
            color: cs.color, fontWeight: cs.fontWeight, opacity: cs.opacity, textDecorationLine: cs.textDecorationLine,
            fontSize: cs.fontSize, lineHeight: cs.lineHeight, display: cs.display,
            backgroundColor: cs.backgroundColor, borderRadius: cs.borderRadius, padding: cs.padding,
          };
        })() : null,
        marks: marks.map(mark => {
          const cs = getComputedStyle(mark);
          const markRect = mark.getBoundingClientRect();
          return {
            text: mark.textContent,
            color: cs.color, fontWeight: cs.fontWeight, backgroundColor: cs.backgroundColor, borderRadius: cs.borderRadius,
            paddingTop: cs.paddingTop, paddingRight: cs.paddingRight, paddingBottom: cs.paddingBottom, paddingLeft: cs.paddingLeft,
            display: cs.display, opacity: cs.opacity, textDecorationLine: cs.textDecorationLine,
            parentIsTitle: Boolean(title) && mark.parentElement === title,
            rect: { left: markRect.left, right: markRect.right, top: markRect.top, bottom: markRect.bottom, width: markRect.width, height: markRect.height },
          };
        }),
        lineMetrics,
      };
    }
    const panelRect = panel.getBoundingClientRect();
    const scroll = panel.querySelector('[data-scrollview="true"]');
    const bad = [];
    const walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode());) {
      if (!node.data.trim()) continue;
      // R243 × R248：折叠等待副行是宿主认可的单行尾部省略文本（whiteSpace:nowrap/overflow:hidden/textOverflow:ellipsis），
      // 原始文本 Range 宽度可超出裁剪盒，由 R243 专属断言核验 scrollWidth<=clientWidth；此处只扫描标题/展开说明等非截断文本。
      if (node.parentElement?.closest('[data-testid^="requirement-live-subline-"]')) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) {
        if (rect.width > 0 && (rect.right > panelRect.right + 1 || rect.left < panelRect.left - 1)) {
          bad.push({ text: node.data.slice(0, 24), left: rect.left, right: rect.right });
        }
      }
    }
    return {
      ok: bad.length === 0 && panelRect.left >= -1 && panelRect.right <= innerWidth + 1 && (!scroll || scroll.scrollWidth <= scroll.clientWidth + 1),
      panel: { left: panelRect.left, right: panelRect.right, width: panelRect.width, height: panelRect.height },
      viewport: { width: innerWidth, height: innerHeight },
      scroll: scroll ? { scrollWidth: scroll.scrollWidth, clientWidth: scroll.clientWidth, scrollHeight: scroll.scrollHeight, clientHeight: scroll.clientHeight } : null,
      bad: bad.slice(0, 5),
      rows,
    };
  });

  const snapshotDetails = id => page.evaluate(rowId => {
    const panel = document.querySelector('[data-testid="requirement-checklist-panel"]');
    const button = [...panel.querySelectorAll('[role="button"]')].find(el => (el.getAttribute("aria-label") || "").startsWith(rowId + " "));
    if (!button) return { ok: false, reason: "row missing" };
    const frame = button.parentElement;
    const marks = [...frame.querySelectorAll('[data-testid="requirement-emphasis-mark"]')].filter(mark => !button.contains(mark));
    return {
      ok: true,
      expanded: button.getAttribute("aria-expanded"),
      frameText: frame.innerText,
      marks: marks.map(mark => {
        const cs = getComputedStyle(mark);
        const parent = mark.parentElement;
        const pcs = getComputedStyle(parent);
        return {
          text: mark.textContent,
          color: cs.color, fontWeight: cs.fontWeight, backgroundColor: cs.backgroundColor, borderRadius: cs.borderRadius, padding: cs.padding, display: cs.display,
          parentText: parent.textContent,
          parentColor: pcs.color, parentFontWeight: pcs.fontWeight,
        };
      }),
    };
  }, id);

  const verifyViewport = async ({ tag, width, height }) => {
    await page.setViewportSize({ width, height });
    for (const mode of ["light", "dark"]) {
      const palette = mode === "dark" ? darkTheme : lightTheme;
      const expected = {
        accent: cssRgb(palette.colors.accent),
        foreground: cssRgb(palette.colors.foreground),
        foregroundMuted: cssRgb(palette.colors.foregroundMuted),
        surface: palette.colors.surface1,
      };
      await page.evaluate(({ mode: nextMode, items }) => {
        const f = window.fixture;
        f.unmountWorkbench();
        f.removeGoal("a1");
        f.removeRequirements("a1");
        f.resetRequirementLive();
        f.setTheme(nextMode);
        window.getSelection()?.removeAllRanges();
        f.seedRequirements("a1", items);
        f.mountWorkbench();
      }, { mode, items: ROW_ITEMS });
      await page.locator(panelSel).waitFor({ state: "visible" });
      await page.waitForTimeout(120);

      const snap = await snapshotRows();
      assert.ok(snap.ok, `${tag}/${mode} 折叠态面板零横向溢出: ${JSON.stringify({ panel: snap.panel, viewport: snap.viewport, scroll: snap.scroll, bad: snap.bad })}`);
      assert.deepEqual(Object.keys(snap.rows).sort(), ["R1", "R2", "R3", "R4", "R5", "R6", "R7"], `${tag}/${mode} 七条需求全部真实渲染`);
      for (const entry of ROW_ITEMS) {
        for (const mark of snap.rows[`R${ROW_ITEMS.indexOf(entry) + 1}`].marks) {
          assert.ok(!String(mark.text).includes("**"), `${tag}/${mode} 星号标记不得出现在渲染文本`);
        }
      }
      for (const id of [...OPEN_IDS, ...CLOSED_IDS]) {
        const row = snap.rows[id];
        // R243 × R248：行首轻量编号与高亮标题同处一个外层标题 span，去标记纯文本为「Rxxx 标题」，高亮标记仍是其直接子 span。
        assert.equal(row.titleText, `${id} ${PLAIN[id]}`, `${tag}/${mode} ${id} 标题为编号+去标记纯文本`);
        assert.equal(row.titleTag, "SPAN", `${tag}/${mode} ${id} 标题仍是宿主 Text span`);
        assert.ok(!row.ariaLabel.includes("**"), `${tag}/${mode} ${id} aria-label 不读出星号: ${row.ariaLabel}`);
        assert.ok(row.ariaLabel.startsWith(`${id} ${PLAIN[id]}，`), `${tag}/${mode} ${id} aria-label 含去标记标题: ${row.ariaLabel}`);
        assert.ok(row.idNode, `${tag}/${mode} ${id} R243 行首编号节点存在`);
        assert.equal(row.idNode.text, `${id} `, `${tag}/${mode} ${id} 行首编号纯文本含尾随空格`);
        assert.equal(row.idNode.color, expected.foregroundMuted, `${tag}/${mode} ${id} 行首编号保持轻量次色`);
        assert.equal(row.idNode.fontVariantNumeric, "tabular-nums", `${tag}/${mode} ${id} 行首编号等宽数字`);
        assert.equal(row.idNode.display, "inline", `${tag}/${mode} ${id} 行首编号纯内联`);
        assert.equal(row.idNode.parentIsTitle, true, `${tag}/${mode} ${id} 行首编号与标题同一外层 Text 自然混排`);
        assert.deepEqual(row.marks.map(mark => mark.text), TITLE_MARKS[id], `${tag}/${mode} ${id} 标题内高亮标记`);
        const mark = row.marks[0];
        assert.equal(mark.parentIsTitle, true, `${tag}/${mode} ${id} 高亮标记与行首编号同为外层标题直接子节点`);
        assert.equal(mark.fontWeight, "600", `${tag}/${mode} ${id} 高亮字重 600`);
        assert.equal(mark.backgroundColor, "rgba(0, 0, 0, 0)", `${tag}/${mode} ${id} 高亮无背景色块`);
        assert.equal(mark.borderRadius, "0px", `${tag}/${mode} ${id} 高亮无圆角胶囊`);
        assert.equal(mark.paddingTop, "0px", `${tag}/${mode} ${id} 高亮无 paddingTop`);
        assert.equal(mark.paddingRight, "0px", `${tag}/${mode} ${id} 高亮无 paddingRight`);
        assert.equal(mark.paddingBottom, "0px", `${tag}/${mode} ${id} 高亮无 paddingBottom`);
        assert.equal(mark.paddingLeft, "0px", `${tag}/${mode} ${id} 高亮无 paddingLeft`);
        assert.equal(mark.display, "inline", `${tag}/${mode} ${id} 高亮纯内联嵌入自然折行`);
        if (OPEN_IDS.includes(id)) {
          assert.equal(mark.color, expected.accent, `${tag}/${mode} ${id} 未完成高亮使用主题 accent`);
          assert.equal(row.titleStyle.fontWeight, "400", `${tag}/${mode} ${id} 普通标题保持 400`);
          assert.equal(row.titleStyle.opacity, "1", `${tag}/${mode} ${id} 未完成标题不灰化`);
          assert.equal(row.titleStyle.textDecorationLine, "none", `${tag}/${mode} ${id} 未完成标题无删除线`);
        } else {
          assert.equal(mark.color, expected.foregroundMuted, `${tag}/${mode} ${id} 已关闭高亮继承外层灰化色`);
          assert.notEqual(mark.color, expected.accent, `${tag}/${mode} ${id} 已关闭高亮不得抢用 accent`);
          assert.equal(row.titleStyle.fontWeight, "400", `${tag}/${mode} ${id} 已关闭外层仍 400`);
          assert.equal(row.titleStyle.opacity, "0.6", `${tag}/${mode} ${id} 已关闭外层保留 opacity 0.6`);
          assert.equal(row.titleStyle.textDecorationLine, "line-through", `${tag}/${mode} ${id} 已关闭外层保留删除线`);
          assert.equal(row.titleStyle.color, expected.foregroundMuted, `${tag}/${mode} ${id} 已关闭外层灰化色`);
        }
      }
      // 读屏/人话标签：新豁免标签与去星号标题，且不含旧内部调度术语。
      assert.equal(snap.rows.R3.ariaLabel, "R3 清理旧缓存，已完成", `${tag}/${mode} R3 读屏标签`);
      assert.equal(snap.rows.R4.ariaLabel, "R4 下线旧入口，已取消", `${tag}/${mode} R4 读屏标签`);
      assert.equal(snap.rows.R6.ariaLabel, "R6 整理发布说明，待办，总目标", `${tag}/${mode} R6 读屏标签使用人话总目标`);
      assert.equal(snap.rows.R7.ariaLabel, "R7 等发布窗口，待办，暂缓等待 · 等你下班", `${tag}/${mode} R7 读屏标签使用人话暂缓等待`);
      const panelTextCollapsed = await page.locator(panelSel).innerText();
      assert.ok(!panelTextCollapsed.includes("**"), `${tag}/${mode} 折叠态面板不出现裸 **`);
      assert.ok(!/免催派|总括父需求|的依据：/.test(panelTextCollapsed), `${tag}/${mode} 折叠态不泄露内部调度术语`);
      // R243 × R248：折叠等待副行保留目标标题且目标标题内 ** 已去星号（R5 等待 R1）。
      assert.equal(snap.rows.R5.sublineText, `等 R1 · ${PLAIN.R1}`, `${tag}/${mode} R5 等待副行带去星号目标标题`);
      assert.ok(!snap.rows.R5.sublineText.includes("**"), `${tag}/${mode} R5 等待副行不出现星号`);

      // 自然折行与零行高异常：所有带高亮标题的行高与显式 lineHeight 严格一致；长标题在手机窄宽必须真实多行。
      for (const id of ["R1", "R2", "R3", "R4", "R5", "R6", "R7"]) {
        const m = snap.rows[id].lineMetrics;
        assert.ok(m && Number.isFinite(m.lineHeight) && m.lineHeight > 0, `${tag}/${mode} ${id} 有真实行高`);
        assert.ok(m.lineCount >= 1, `${tag}/${mode} ${id} 至少一行`);
        for (const gap of m.gaps) assert.ok(Math.abs(gap - m.lineHeight) <= 0.6, `${tag}/${mode} ${id} 行顶间距 ${gap} 必须等于行高 ${m.lineHeight}`);
        assert.ok(Math.abs(m.outerRect.height - m.lineCount * m.lineHeight) <= 1, `${tag}/${mode} ${id} 外层高度 ${m.outerRect.height} 必须等于 ${m.lineCount}×${m.lineHeight}`);
        for (const mark of snap.rows[id].marks) {
          assert.ok(mark.rect.left >= m.outerRect.left - 1 && mark.rect.right <= m.outerRect.right + 1, `${tag}/${mode} ${id} 高亮矩形 ${JSON.stringify(mark.rect)} 必须落在标题盒 ${JSON.stringify(m.outerRect)} 内`);
          assert.ok(mark.rect.height <= m.lineHeight + 1.5, `${tag}/${mode} ${id} 高亮字形高 ${mark.rect.height} 不得超过行盒 ${m.lineHeight}`);
        }
      }
      const longTitle = snap.rows.R1.lineMetrics;
      if (width <= 390) assert.ok(longTitle.lineCount >= 2, `${tag}/${mode} 长标题在 ${width} 窄宽必须自然折行，实际 ${longTitle.lineCount} 行`);

      // 展开 R1：完成标准 + 最新进展两处说明高亮。
      await clickRow("R1");
      const details = await snapshotDetails("R1");
      assert.ok(details.ok && details.expanded === "true", `${tag}/${mode} R1 真实点击展开`);
      assert.deepEqual(details.marks.map(mark => mark.text), DETAIL_MARKS, `${tag}/${mode} R1 展开说明高亮关键词`);
      for (const mark of details.marks) {
        assert.equal(mark.color, expected.foreground, `${tag}/${mode} 展开说明高亮 ${mark.text} 使用正文主色`);
        assert.equal(mark.fontWeight, "600", `${tag}/${mode} 展开说明高亮 ${mark.text} 字重 600`);
        assert.equal(mark.backgroundColor, "rgba(0, 0, 0, 0)", `${tag}/${mode} 展开说明高亮 ${mark.text} 无背景色块`);
        assert.equal(mark.borderRadius, "0px", `${tag}/${mode} 展开说明高亮 ${mark.text} 无圆角胶囊`);
        assert.equal(mark.padding, "0px", `${tag}/${mode} 展开说明高亮 ${mark.text} 无 padding`);
        assert.equal(mark.display, "inline", `${tag}/${mode} 展开说明高亮 ${mark.text} 纯内联`);
        assert.equal(mark.parentColor, expected.foregroundMuted, `${tag}/${mode} 普通说明文字保持次要色`);
        assert.equal(mark.parentFontWeight, "400", `${tag}/${mode} 普通说明文字保持 400`);
      }
      assert.ok(details.marks[0].parentText.startsWith("完成标准：") && details.marks[0].parentText === R1_DONE_WHEN_PLAIN, `${tag}/${mode} 完成标准纯文本= ${details.marks[0].parentText}`);
      assert.ok(details.marks[2].parentText === R1_NOTE_PLAIN, `${tag}/${mode} 最新进展纯文本= ${details.marks[2].parentText}`);
      assert.ok(!details.frameText.includes("**"), `${tag}/${mode} R1 展开区不出现裸 **`);
      const expandedOverflow = await page.evaluate(() => {
        const panel = document.querySelector('[data-testid="requirement-checklist-panel"]');
        const scroll = panel.querySelector('[data-scrollview="true"]');
        const rect = panel.getBoundingClientRect();
        return rect.left >= -1 && rect.right <= innerWidth + 1 && (!scroll || scroll.scrollWidth <= scroll.clientWidth + 1);
      });
      assert.ok(expandedOverflow, `${tag}/${mode} R1 展开后零横向溢出`);

      // 展开 R5：等待行带目标标题（目标 R1 标题内的 ** 已去星号）。
      await clickRow("R5");
      const blocked = await snapshotDetails("R5");
      const waitingLine = `等待 R1「${PLAIN.R1}」：接口 refreshSession 修复后才能联调`;
      assert.ok(blocked.frameText.includes(waitingLine), `${tag}/${mode} R5 等待行带目标标题与依据，实际：${blocked.frameText}`);
      assert.ok(!blocked.frameText.includes("的依据："), `${tag}/${mode} R5 不再出现旧「的依据：」`);
      assert.ok(!blocked.frameText.includes("**"), `${tag}/${mode} R5 等待行目标标题已去星号`);

      // 展开 R6：总目标（替代旧「免催派：总括父需求」）。
      await clickRow("R6");
      const umbrella = await snapshotDetails("R6");
      assert.ok(umbrella.frameText.split("\n").some(line => line.trim() === "总目标"), `${tag}/${mode} R6 展开显示「总目标」: ${umbrella.frameText}`);
      assert.ok(!/免催派|总括父需求/.test(umbrella.frameText), `${tag}/${mode} R6 不出现旧内部术语`);

      // 展开 R7：暂缓等待 · 原因（替代旧「免催派：等合适时机」）。
      await clickRow("R7");
      const windowWait = await snapshotDetails("R7");
      assert.ok(windowWait.frameText.split("\n").some(line => line.trim() === "暂缓等待 · 等你下班"), `${tag}/${mode} R7 展开显示「暂缓等待 · 等你下班」: ${windowWait.frameText}`);
      assert.ok(!/免催派|总括父需求|依据：/.test(windowWait.frameText), `${tag}/${mode} R7 不出现旧内部术语`);

      const themeEvidence = {
        tag, mode, width, height,
        expected: {
          accent: expected.accent, foreground: expected.foreground, foregroundMuted: expected.foregroundMuted, surface: expected.surface,
          contrast: {
            accentOnSurface: contrast(palette.colors.accent, palette.colors.surface1),
            foregroundOnSurface: contrast(palette.colors.foreground, palette.colors.surface1),
            foregroundMutedOnSurface: contrast(palette.colors.foregroundMuted, palette.colors.surface1),
          },
        },
        titleOpenSample: { id: "R2", color: snap.rows.R2.marks[0].color, fontWeight: snap.rows.R2.marks[0].fontWeight, backgroundColor: snap.rows.R2.marks[0].backgroundColor, borderRadius: snap.rows.R2.marks[0].borderRadius, padding: snap.rows.R2.marks[0].paddingTop, display: snap.rows.R2.marks[0].display, outerFontWeight: snap.rows.R2.titleStyle.fontWeight, outerColor: snap.rows.R2.titleStyle.color },
        r243CoexistSample: { id: "R2", titleText: snap.rows.R2.titleText, idNode: snap.rows.R2.idNode, mark: { text: snap.rows.R2.marks[0].text, parentIsTitle: snap.rows.R2.marks[0].parentIsTitle, color: snap.rows.R2.marks[0].color, fontWeight: snap.rows.R2.marks[0].fontWeight }, sublineText: snap.rows.R5.sublineText },
        titleClosedSample: { id: "R3", color: snap.rows.R3.marks[0].color, fontWeight: snap.rows.R3.marks[0].fontWeight, backgroundColor: snap.rows.R3.marks[0].backgroundColor, display: snap.rows.R3.marks[0].display, outerColor: snap.rows.R3.titleStyle.color, outerOpacity: snap.rows.R3.titleStyle.opacity, outerTextDecorationLine: snap.rows.R3.titleStyle.textDecorationLine, outerFontWeight: snap.rows.R3.titleStyle.fontWeight },
        titleCancelledSample: { id: "R4", color: snap.rows.R4.marks[0].color, fontWeight: snap.rows.R4.marks[0].fontWeight, outerOpacity: snap.rows.R4.titleStyle.opacity, outerTextDecorationLine: snap.rows.R4.titleStyle.textDecorationLine },
        detailSample: details.marks.map(mark => ({ text: mark.text, color: mark.color, fontWeight: mark.fontWeight, backgroundColor: mark.backgroundColor, borderRadius: mark.borderRadius, padding: mark.padding, display: mark.display, parentColor: mark.parentColor, parentFontWeight: mark.parentFontWeight })),
        lineMetrics: Object.fromEntries(["R1", "R3"].map(id => [id, { fontSize: snap.rows[id].lineMetrics.fontSize, lineHeight: snap.rows[id].lineMetrics.lineHeight, lineCount: snap.rows[id].lineMetrics.lineCount, gaps: snap.rows[id].lineMetrics.gaps, outerHeight: snap.rows[id].lineMetrics.outerRect.height, tops: snap.rows[id].lineMetrics.tops, markRect: snap.rows[id].marks[0].rect }])),
        overflow: { ok: snap.ok, panelWidth: snap.panel.width, viewportWidth: snap.viewport.width, scrollWidth: snap.scroll?.scrollWidth, clientWidth: snap.scroll?.clientWidth },
        labels: { R1: snap.rows.R1.ariaLabel, R3: snap.rows.R3.ariaLabel, R6: snap.rows.R6.ariaLabel, R7: snap.rows.R7.ariaLabel },
        plainLanguage: { waiting: waitingLine, umbrella: "总目标", windowWait: "暂缓等待 · 等你下班" },
      };
      evidence.push(themeEvidence);
      console.log(`R248_EDGE_EVIDENCE ${JSON.stringify({ tag, mode, width, accent: themeEvidence.titleOpenSample.color, titleWeight: themeEvidence.titleOpenSample.fontWeight, detailColor: details.marks[0].color, detailWeight: details.marks[0].fontWeight, closedColor: themeEvidence.titleClosedSample.color, closedOpacity: themeEvidence.titleClosedSample.outerOpacity, closedDecoration: themeEvidence.titleClosedSample.outerTextDecorationLine, r1Lines: longTitle.lineCount, r1LineHeight: longTitle.lineHeight, r1OuterHeight: longTitle.outerRect.height, r1Gaps: longTitle.gaps, r243Id: `${snap.rows.R2.idNode.text}|${snap.rows.R2.idNode.color}|${snap.rows.R2.idNode.fontVariantNumeric}|${snap.rows.R2.idNode.display}`, r243Subline: snap.rows.R5.sublineText, overflowOk: snap.ok, contrast: themeEvidence.expected.contrast })}`);
      await mkdir(evidenceDir, { recursive: true });
      await page.locator('[data-testid="requirement-shell"]').screenshot({ path: join(evidenceDir, `r248-${tag}-${mode}.png`) });
    }
  };

  await check("R248 真实 Edge 桌面 1280：标题/展开说明关键词主题色与字重、已关闭灰化删除线、纯内联自然折行零横溢、人话展开（R243 编号+高亮+副行去星号共存）", async () => {
    await verifyViewport({ tag: "desktop1280", width: 1280, height: 900 });
  });
  await check("R248 真实 Edge 手机 390×844：标题/展开说明关键词主题色与字重、已关闭灰化删除线、长标题自然多行零行高异常零横溢、人话展开（R243 编号+高亮+副行去星号共存）", async () => {
    await verifyViewport({ tag: "mobile390", width: 390, height: 844 });
  });
  await check("R248 真实 Edge 手机 320×720：标题/展开说明关键词主题色与字重、已关闭灰化删除线、长标题自然多行零行高异常零横溢、人话展开（R243 编号+高亮+副行去星号共存）", async () => {
    await verifyViewport({ tag: "mobile320", width: 320, height: 720 });
  });

  await page.evaluate(() => {
    const f = window.fixture;
    f.setTheme("light");
    f.unmountWorkbench();
    f.removeGoal("a1");
    f.removeRequirements("a1");
    f.resetRequirementLive();
  });
  assert.deepEqual(errors, [], `R248 真实 Edge 页零 pageerror/console.error: ${sanitizeError(errors)}`);
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(join(evidenceDir, "r248-edge-evidence.json"), JSON.stringify({ checks: count, evidence }, null, 2));
  console.log(`R248_EDGE_OK ${count} checks; evidence written to ${evidenceDir}`);
} finally {
  if (page) await page.close();
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
