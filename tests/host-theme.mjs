/**
 * 共享测试主题模块（派单 135-B R1）——真实 Paseo 主题令牌 + 可读性自动断言探针。
 *
 * PROVENANCE（公司-pc 本机已装 Paseo 0.22.2 真实客户端产物，只读求值 2026-12-22）：
 *  - 文件：D:\software\Paseo\resources\app-dist\_expo\static\js\web\index-4a8baf8a7e4fb338069b6a399b32b3a9.js
 *  - 主题模块 Metro id 350（导出 baseColors / buildLightTheme / buildDarkTheme / lightTheme / darkTheme），
 *    经 toPluginTheme（Metro id 3180）映射为 PluginTheme 11 色令牌。
 *  - 取值方式：临时脚本 C:\Users\Administrator\AppData\Local\Temp\choice-card-135\extract-theme.mjs
 *    shim Metro __d/require 注册全部 4315 模块后求值 id 350 + 3180，输出 lightTheme/darkTheme 的精确计算值。
 *  - 与 SDK PluginTheme 契约（@getpaseo/plugin/dist/contracts.d.ts:17-33）11 色逐一核对一致。
 *  - 交叉核实：cross-host-orchestrator/tests/ui-browser/browser-host.jsx:48-56（Paseo 0.22.1 探针）
 *    浅色 surface0/1/2、foreground、foregroundMuted、accent 与本值一致（status 色 0.22.2 略有调整，以本机 0.22.2 为准）。
 *  不得凭记忆或自编颜色；本模块所有色值均来自上述真实产物求值。
 */

export const lightTheme = {
  colors: {
    surface0: '#ffffff',
    surface1: '#fafafa',
    surface2: '#f4f4f5',
    border: 'rgba(26, 26, 30, 0.063)',
    foreground: '#1a1a1e',
    foregroundMuted: '#71717a',
    accent: '#20744A',
    accentForeground: '#ffffff',
    statusSuccess: '#3e704a',
    statusWarning: '#7b5d39',
    statusDanger: '#9d433b',
  },
  fontSize: { sm: 12, base: 14 },
};

export const darkTheme = {
  colors: {
    surface0: '#181B1A',
    surface1: '#1E2120',
    surface2: '#272A29',
    border: 'rgba(250, 250, 250, 0.035)',
    foreground: '#fafafa',
    foregroundMuted: '#A1A5A4',
    accent: '#20744A',
    accentForeground: '#ffffff',
    statusSuccess: '#6cb17b',
    statusWarning: '#c09664',
    statusDanger: '#d8847b',
  },
  fontSize: { sm: 12, base: 14 },
};

/**
 * 派单 221（R80）：宿主 0.22.4 内部主题中 Pill / ComposerPill 实际消费的令牌（非插件 11 色映射）。
 * PROVENANCE：只读求值本机已装 Paseo 客户端 bundle
 * `D:\software\Paseo\resources\app-dist\_expo\static\js\web\index-dce8ff286672cf877bc45ef7a9c5ed08.js`
 * 模块 350（buildLightTheme/buildDarkTheme）与模块 2265（Pill 样式），探针与原始输出见
 * `artifacts/self-check-204/r80-pill/tools/extract-host-pill-contract.mjs` 与 `host-pill-contract-extracted.json`。
 * Pill：minHeight 32、paddingHorizontal spacing[3]=12、paddingVertical spacing[1]=4、gap spacing[2]=8、
 * borderRadius["2xl"]=16、borderWidth[1]=1、背景 surface1/悬停或打开态 surface2、图标容器 16×16、
 * PILL_ICON_SIZE=14、文字 fontSize.sm=12（不设字重/行高，numberOfLines:1）、maxWidth 160/flexShrink 1/minWidth 0。
 */
export const hostPillTokens = {
  light: {
    minHeight: 32,
    iconSize: 14,
    iconBox: 16,
    maxWidth: 160,
    spacing: { 1: 4, 2: 8, 3: 12 },
    fontSize: { sm: 12 },
    borderRadius: { "2xl": 16 },
    borderWidth: { 1: 1 },
    opacity: { 50: 0.5 },
    colors: {
      surface1: "#fafafa",
      surface2: "#f4f4f5",
      borderAccent: "rgba(26, 26, 30, 0.09)",
      foregroundMuted: "#71717a",
      statusWarning: "#7b5d39",
    },
  },
  dark: {
    minHeight: 32,
    iconSize: 14,
    iconBox: 16,
    maxWidth: 160,
    spacing: { 1: 4, 2: 8, 3: 12 },
    fontSize: { sm: 12 },
    borderRadius: { "2xl": 16 },
    borderWidth: { 1: 1 },
    opacity: { 50: 0.5 },
    colors: {
      surface1: "#1e2120",
      surface2: "#272a29",
      borderAccent: "rgba(250, 250, 250, 0.059)",
      foregroundMuted: "#a1a5a4",
      statusWarning: "#c09664",
    },
  },
};

/** 按宿主当前浅/深主题取 Pill 令牌（替身主题对象与真实宿主一样随 setTheme 原位更新）。 */
export function hostPillTokensFor(theme) {
  return theme?.colors?.surface1 === darkTheme.colors.surface1 ? hostPillTokens.dark : hostPillTokens.light;
}

/** WCAG 阈值（不得调低）：正文 ≥4.5:1，次要文字（foregroundMuted）≥3:1。 */
export const BODY_MIN_CONTRAST = 4.5;
export const MUTED_MIN_CONTRAST = 3;

/**
 * 自包含浏览器端可读性扫描（供 page.evaluate 直接执行，无外部依赖）。
 * 对每个可见文字节点：取计算文字色与其最近不透明背景色，按 WCAG 算对比度。
 * 文字色等于 theme.foregroundMuted 的按次要 ≥3:1，其余按正文 ≥4.5:1。
 * 返回 { scanned, violations:[{text,color,bg,ratio,required}] }。
 * 参数 { mutedRgb, roots }：mutedRgb 为当前主题 foregroundMuted 的 [r,g,b]（0-255），用于次要文字分类；
 * roots 为可选 CSS 选择器数组，限定扫描的插件界面根（排除测试夹具 chrome）；缺省扫描 body。
 */
export function scanReadability({ mutedRgb, roots }) {
  const parse = (str) => {
    if (!str) return null;
    str = str.trim();
    let m = /^#([0-9a-f]{3})$/i.exec(str);
    if (m) return [parseInt(m[1][0] + m[1][0], 16), parseInt(m[1][1] + m[1][1], 16), parseInt(m[1][2] + m[1][2], 16), 1];
    m = /^#([0-9a-f]{6})$/i.exec(str);
    if (m) return [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16), 1];
    m = /^rgba?\(([^)]+)\)$/i.exec(str);
    if (m) {
      const parts = m[1].split(/[,/\s]+/).filter(Boolean).map(Number);
      if (parts.length >= 3) return [parts[0], parts[1], parts[2], parts.length >= 4 ? parts[3] : 1];
    }
    if (str === 'transparent') return [0, 0, 0, 0];
    return null;
  };
  const lum = (rgb) => {
    const f = (c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
  };
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); const hi = Math.max(l1, l2), lo = Math.min(l1, l2); return (hi + 0.05) / (lo + 0.05); };
  const over = (fg, bg) => { const a = fg[3]; return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1]; };
  const sameRgb = (a, b) => Math.round(a[0]) === Math.round(b[0]) && Math.round(a[1]) === Math.round(b[1]) && Math.round(a[2]) === Math.round(b[2]);
  // SW-R46-07：沿祖先链收集半透明层，直至不透明层或文档根主题底色，再自远及近完整 alpha 合成。
  // 旧实现首个半透明层直接 over(bg,白) 即返回（硬编码白底假定），叠非白祖先会误算背景色。
  const effectiveBg = (el) => {
    const layers = [];
    let base = null;
    let node = el;
    while (node && node !== document.documentElement) {
      const bg = parse(getComputedStyle(node).backgroundColor);
      if (bg && bg[3] > 0) {
        if (bg[3] >= 1) { base = bg; break; }
        layers.push(bg);
      }
      node = node.parentElement;
    }
    if (!base) base = parse(getComputedStyle(document.documentElement).backgroundColor) || [255, 255, 255, 1];
    if (base[3] < 1) base = over(base, [255, 255, 255, 1]);
    let acc = base;
    for (let i = layers.length - 1; i >= 0; i--) acc = over(layers[i], acc);
    return acc;
  };
  const visible = (el) => {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const violations = [];
  let scanned = 0;
  const seen = new Set();
  const rootNodes = (roots && roots.length ? roots.flatMap(sel => Array.from(document.querySelectorAll(sel))) : [document.body]).filter(Boolean);
  for (const root of rootNodes) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const text = n.textContent.trim();
      if (!text) continue;
      const el = n.parentElement;
      if (!el || seen.has(el) || el.tagName === 'SCRIPT' || el.tagName === 'STYLE') continue;
      if (!visible(el)) continue;
      seen.add(el);
      const fg = parse(getComputedStyle(el).color);
      if (!fg) continue;
      const bg = effectiveBg(el);
      const fgSolid = fg[3] >= 1 ? fg : over(fg, bg);
      const r = ratio(fgSolid, bg);
      const muted = sameRgb(fgSolid, mutedRgb);
      const required = muted ? 3 : 4.5;
      scanned++;
      if (r < required) violations.push({ text: text.slice(0, 40), color: getComputedStyle(el).color, bg: `rgb(${bg.map(Math.round).join(',')})`, ratio: Math.round(r * 100) / 100, required });
    }
  }
  return { scanned, violations };
}

/** 把 #rrggbb 转 [r,g,b]（供 runner 传 mutedRgb 参数）。 */
export function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error('bad hex ' + hex);
  return [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16)];
}
