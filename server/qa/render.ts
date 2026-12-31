import type { StoredChoiceCard } from "../../shared/choices.ts";
import type { QaRenderedBlock, QaRenderedRound } from "../../shared/qa-contract.ts";
import { collectQaMarkdownImageAnalysis, readablePlaceholderAlt, sanitizeVisiblePathTokens, type QaMarkdownImageOccurrence } from "../../shared/chat-image-strip.ts";
import { decodeWorkspaceLocalImageDestination, isLocalRasterPath } from "../../shared/local-image-reference.ts";
import { sha256Hex, type ArchivedRound, type ArchivedTopic } from "./archive.ts";
import {
  scanLegacyResidualAutolinks, scanLegacyResidualDefinitions, scanLegacyResidualLocalLinks, scanLegacyResidualMarkdownImages,
} from "./render-legacy-safety.ts";

/**
 * 服务端原文 → 客户端展示块（纯函数）。
 *
 * R257：Markdown 图片/链接识别唯一权威源是 `shared/chat-image-strip.ts` 的 mdast 语法树引擎
 * （CommonMark + GFM table + $…$/$$…$$ 数学 + inline raw-HTML 边界 + 相对/绝对路径单次解码），
 * 本文件不再维护任何手写 Markdown 图片/链接正则：
 *  - 顶层段落直接子节点的合法本地栅格 `![...]` 原地拆为 `display:"inline"` image 块；
 *  - 嵌套在列表/引用/表格/链接包图/强调/标题内的合法本地图不被裸切：原语法位置替换为
 *    无路径安全可读占位（链接包图整体替换为内部占位文字，外层 y 绝不泄漏/误收），
 *    图片归入本回合末尾 `display:"strip"` 缩略图条；
 *  - 纯本地栅格图片链接 `[文字](本地图)` 在正文中清洗为可读纯文本（如保留链接文字），
 *    编号列表/正文绝不拆分，去重后按文档顺序收集到回合末尾 `display:"strip"` 块；
 *  - 引用式定义行（可能携带本机路径/远程 URL）从正文移除，图片/链接仍经 AST definitions 解析。
 *
 * 既有安全红线原样保留：代码围栏/行内反引号原文逐字保真；原始危险 HTML（`<img>`/`<svg>`/
 * `<script>`/`<iframe>` 等及危险事件属性）按 R145-r3/r4/r5 降级为纯文本 `[图片：…]`；
 * 远程/非栅格/越界/预算耗尽的 `![...]` 图片降级为 `[图片：…]`；客户端仅见不透明 imgRef，
 * 永不接触本机路径。R244：单轮 `MAX_IMAGES_PER_ROUND = 16` 独立预算与引用透明性 100% 保留。
 */

export type ImageBlockSource =
  | { kind: "path"; dest: string; relative: boolean }
  | { kind: "attachment"; path: string; fileName?: string; mimeType?: string; size?: number };

export interface RenderedImageSource {
  turnId: string;
  blockIndex: number;
  source: ImageBlockSource;
}

export interface RenderTopicResult {
  rounds: QaRenderedRound[];
  imageSources: RenderedImageSource[];
}

/**
 * R244：单轮最多 16 个 image 块（附件 + inline 大图 + strip 缩略图共用同一单轮预算）。
 * 预算严格限定在单个 renderArchivedRound 调用内部：超出预算的本地图、远程/非白名单 Markdown 图
 * 与原始 HTML 图片一律降级为纯文本安全占位，完整保持 R145-r2 D11「展示预算与安全净化解耦」。
 */
export const MAX_IMAGES_PER_ROUND = 16;

function makeImgRef(agentId: string, topicId: string, turnId: string, blockIndex: number, occurrence: number): string {
  return "i" + sha256Hex(`${agentId}\u0001${topicId}\u0001${turnId}\u0001${blockIndex}\u0001${occurrence}`).slice(0, 20);
}

interface CodeRange { start: number; end: number }

/**
 * R145-r4：行扫描统一兼容 \r\n / \n / \r，返回不含行终止符的 [start,end) 与下一行起点。
 * 不改变原文索引，确保代码区间内外替换偏移精确。
 */
function lineBoundsAt(text: string, start: number): { end: number; next: number } {
  let end = start;
  while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end += 1;
  let next = end;
  if (next < text.length && text[next] === "\r" && text[next + 1] === "\n") next += 2;
  else if (next < text.length) next += 1;
  return { end, next };
}

/** R145-r4 公共纯函数：向前数连续反斜杠，奇数才转义，偶数不转义（\? / \\! / \\\\! 均正确）。 */
export function isEscapedAt(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) slashes += 1;
  return slashes % 2 === 1;
}

/**
 * R145-r3 D11：识别围栏代码块与行内反引号区间；这些区间内的 Markdown/HTML 原文必须逐字保留，
 * 不参与任何图片/富 HTML 净化替换。R257 起 Markdown 图片/链接识别改由 mdast 完成，本函数只服务
 * 于原始危险 HTML 的 R145 词法扫描（保持 R145-r4/r5 全部反斜杠/围栏边界逐字不变）。
 */
function findCodeRanges(text: string): CodeRange[] {
  const ranges: CodeRange[] = [];
  let pos = 0;
  while (pos < text.length) {
    const bounds = lineBoundsAt(text, pos);
    const lineEnd = bounds.end;
    const nextPos = bounds.next;
    const line = text.slice(pos, lineEnd);
    const fence = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    // R145-r5 D11（CommonMark §4.5）：反引号围栏的 info string 严禁包含任何反引号；含 ` 的开行不是围栏。
    // 波浪线围栏 info 允许反引号；合法 ``` / ```` 围栏照常开启。
    const validFence = fence !== null && (fence[1]![0] !== "`" || !line.slice(fence[0].length).includes("`"));
    if (fence && validFence) {
      const marker = fence[1]!;
      const closeRe = new RegExp(`^[ \\t]{0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}[ \\t]*$`);
      let scan = nextPos;
      let end = text.length;
      while (scan < text.length) {
        const scanBounds = lineBoundsAt(text, scan);
        if (closeRe.test(text.slice(scan, scanBounds.end))) { end = scanBounds.next; break; }
        scan = scanBounds.next;
      }
      ranges.push({ start: pos, end });
      pos = end;
      continue;
    }
    // 行内反引号：按相同长度 run 配对保护（支持 ``含 ` 的代码``），未闭合 run 按普通文字处理。
    let j = pos;
    while (j < lineEnd) {
      if (text[j] !== "`") { j += 1; continue; }
      // R145-r5 D11：奇数个反斜杠转义的反引号不开启 inline code；偶数反斜杠仍正常开启并保真代码内原文。
      if (isEscapedAt(text, j)) { j += 1; continue; }
      let openLen = 0;
      while (j + openLen < lineEnd && text[j + openLen] === "`") openLen += 1;
      let k = j + openLen;
      let closeAt = -1;
      while (k < lineEnd) {
        if (text[k] !== "`") { k += 1; continue; }
        let run = 0;
        while (k + run < lineEnd && text[k + run] === "`") run += 1;
        if (run === openLen) { closeAt = k + run; break; }
        k += run;
      }
      if (closeAt > 0) { ranges.push({ start: j, end: closeAt }); j = closeAt; }
      else j += openLen;
    }
    pos = nextPos;
  }
  return ranges;
}

function isProtectedIndex(ranges: readonly CodeRange[], index: number): boolean {
  return ranges.some(r => index >= r.start && index < r.end);
}

const DANGEROUS_HTML_TAGS = new Set([
  "img", "picture", "source", "svg", "image", "iframe", "video", "audio", "object", "embed",
  "script", "link", "style", "meta", "base", "form", "input", "button", "textarea", "select",
  "option", "canvas", "applet", "frame", "frameset", "portal", "noscript", "template", "marquee",
  "track", "param", "math", "bgsound",
]);
const VOID_HTML_TAGS = new Set(["img", "source", "embed", "link", "image", "base", "meta", "input", "track", "param", "frame", "area", "bgsound"]);

interface HtmlToken { start: number; end: number; closing: boolean; name: string; selfClosing: boolean; raw: string }

/** 词法扫描代码区间之外的原始 HTML 标签（支持大小写/空白/换行/属性引号内 >）。 */
function tokenizeHtmlTags(text: string, codeRanges: readonly CodeRange[]): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  let i = 0;
  while (i < text.length) {
    if (isProtectedIndex(codeRanges, i)) { i += 1; continue; }
    if (text[i] !== "<") { i += 1; continue; }
    let j = i + 1;
    while (j < text.length && /\s/.test(text[j]!)) j += 1;
    let closing = false;
    if (text[j] === "/") { closing = true; j += 1; }
    if (text[j] === "!" || text[j] === "?") {
      const gt = text.indexOf(">", j);
      i = gt < 0 ? text.length : gt + 1;
      continue;
    }
    const nameStart = j;
    while (j < text.length && /[A-Za-z0-9:-]/.test(text[j]!)) j += 1;
    if (j === nameStart) { i += 1; continue; }
    const name = text.slice(nameStart, j).toLowerCase();
    const attrsStart = j;
    let quote: string | null = null;
    while (j < text.length) {
      const ch = text[j]!;
      if (quote) { if (ch === quote) quote = null; }
      else if (ch === "\"" || ch === "'") quote = ch;
      else if (ch === ">") break;
      j += 1;
    }
    if (text[j] !== ">") { i += 1; continue; }
    const end = j + 1;
    const raw = text.slice(i, end);
    const selfClosing = /\/\s*>$/.test(raw);
    if (closing) {
      tokens.push({ start: i, end, closing: true, name, selfClosing, raw });
    } else {
      let attrs = "";
      try { attrs = text.slice(attrsStart, j); } catch { attrs = ""; }
      const hasEventOrActiveAttr = /\bon[a-z]+\s*=|\bsrcdoc\s*=|\bsrcset\s*=|\b(?:href|src|xlink:href|data|action|formaction)\s*=\s*(?:["']\s*)?(?:javascript:|data:|https?:|ftp:|\/\/)/i.test(attrs);
      const isDangerous = DANGEROUS_HTML_TAGS.has(name) || hasEventOrActiveAttr;
      if (isDangerous) tokens.push({ start: i, end, closing: false, name, selfClosing, raw });
      // 即使非危险标签也跳过其完整范围，避免属性引号里的 '<' 被误认为新标签。
    }
    i = end;
  }
  return tokens;
}

interface HtmlEvent { start: number; end: number; alt: string }

/**
 * R145-r3 D11：富 HTML 安全事件：img/picture/source/svg/image/iframe/video/audio/object/embed/script/style/link…
 * 单标签、自闭合与成对嵌套块均整体降级为纯文本占位；代码区间内原文不触碰。
 */
function scanRichHtmlEvents(text: string, codeRanges: readonly CodeRange[]): HtmlEvent[] {
  const tokens = tokenizeHtmlTags(text, codeRanges);
  const events: HtmlEvent[] = [];
  const coveredUntil: number[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.closing) continue;
    if (coveredUntil.some(end => token.start < end)) continue;
    let end = token.end;
    if (!VOID_HTML_TAGS.has(token.name) && !token.selfClosing) {
      let depth = 1;
      for (let j = i + 1; j < tokens.length; j += 1) {
        const t = tokens[j]!;
        if (t.name !== token.name) continue;
        if (t.closing) {
          depth -= 1;
          if (depth === 0) { end = t.end; break; }
        } else if (!t.selfClosing && !VOID_HTML_TAGS.has(t.name)) depth += 1;
      }
    }
    const rawBlock = text.slice(token.start, end);
    let alt = "";
    if (token.name === "img" || token.name === "image") {
      const altMatch = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(rawBlock);
      alt = altMatch?.[1] ?? altMatch?.[2] ?? altMatch?.[3] ?? "";
    }
    events.push({ start: token.start, end, alt });
    coveredUntil.push(end);
  }
  return events;
}

function placeholderText(altRaw: string | null | undefined): string {
  const clean = readablePlaceholderAlt(sanitizeVisiblePathTokens(altRaw));
  return `[图片：${clean.length > 0 ? clean : "未提供说明"}]`;
}

interface RoundStripCandidate {
  readonly role: "user" | "assistant";
  readonly key: string;
  readonly destination: string;
  readonly relative: boolean;
  readonly alt: string;
}

interface RenderContext {
  agentId: string;
  topicId: string;
  turnId: string;
  blocks: QaRenderedBlock[];
  sources: RenderedImageSource[];
  imageBudget: { remaining: number };
  /** R257: nested legal local images + pure local raster links queued for the round-bottom strip. */
  stripCandidates: RoundStripCandidate[];
  /** R257: keys of inline images actually emitted in this round (links/nested duplicates are excluded). */
  inlineShownKeys: Set<string>;
}

function appendImageBlock(
  ctx: RenderContext,
  role: "user" | "assistant",
  alt: string,
  source: ImageBlockSource,
  meta: { fileName?: string; mimeType?: string; size?: number } = {},
  display?: "inline" | "strip",
): boolean {
  if (ctx.imageBudget.remaining <= 0) return false;
  ctx.imageBudget.remaining -= 1;
  const blockIndex = ctx.blocks.length;
  const imgRef = makeImgRef(ctx.agentId, ctx.topicId, ctx.turnId, blockIndex, 0);
  ctx.blocks.push({
    kind: "image", role, imgRef, alt: alt.slice(0, 300),
    ...(display !== undefined ? { display } : {}),
    ...(meta.fileName !== undefined ? { fileName: meta.fileName.slice(0, 255) } : {}),
    ...(meta.mimeType !== undefined ? { mimeType: meta.mimeType.slice(0, 64) } : {}),
    ...(meta.size !== undefined ? { size: meta.size } : {}),
  });
  ctx.sources.push({ turnId: ctx.turnId, blockIndex, source });
  return true;
}

type QaBodyEvent =
  | { start: number; end: number; kind: "inline_image"; occurrence: QaMarkdownImageOccurrence }
  | { start: number; end: number; kind: "plain_link"; occurrence: QaMarkdownImageOccurrence; text: string }
  | { start: number; end: number; kind: "plain_text"; text: string }
  | { start: number; end: number; kind: "placeholder"; text: string }
  | { start: number; end: number; kind: "definition" };

interface QaBodyAnalysis {
  readonly events: readonly QaBodyEvent[];
  /**
   * R257 r2 / R1-M5: strip candidates are completely decoupled from body-replacement events.
   * Every eligible non-htmlOpaque nested image (including EVERY inner image of a multi-image link
   * wrapper) and every eligible pure local raster link appears here once in document order.
   */
  readonly stripOccurrences: readonly QaMarkdownImageOccurrence[];
}

function mergeRangeList(ranges: readonly { readonly start: number; readonly end: number }[]): { start: number; end: number }[] {
  const sorted = ranges.filter(r => r.end > r.start).map(r => ({ start: r.start, end: r.end })).sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

/**
 * R257: one AST analysis produces in-place text substitutions plus the only block-splitting events
 * (promotable top-level inline local images). Everything else is merged inline into one Markdown
 * text block so lists/tables/blockquotes never break apart.
 */
function buildQaBodyAnalysis(raw: string): QaBodyAnalysis {
  const analysis = collectQaMarkdownImageAnalysis(raw);
  const events: QaBodyEvent[] = [];
  const stripOccurrences: QaMarkdownImageOccurrence[] = [];
  for (const range of analysis.definitions) events.push({ start: range.start, end: range.end, kind: "definition" });
  const seenWrapperRanges = new Set<string>();
  for (const occ of analysis.occurrences) {
    const start = occ.start;
    const end = occ.end;
    if (typeof start !== "number" || typeof end !== "number" || end <= start) continue;
    if (occ.kind === "link") {
      events.push({ start, end, kind: "plain_link", occurrence: occ, text: occ.alt.length > 0 ? occ.alt : "链接" });
      if (!occ.htmlOpaque) stripOccurrences.push(occ);
      continue;
    }
    // Inline image occurrence.
    if (occ.linkWrapper) {
      // R1-M5: decouple candidate collection from the single wrapper replacement event; every
      // eligible inner local image joins the strip in document order, even when another inner image
      // (remote or local) already produced the wrapper's one-time placeholder text.
      if (occ.eligible && !occ.htmlOpaque) stripOccurrences.push(occ);
      const wrapperKey = `${occ.linkWrapper.start}:${occ.linkWrapper.end}`;
      if (seenWrapperRanges.has(wrapperKey)) continue;
      seenWrapperRanges.add(wrapperKey);
      events.push({ start: occ.linkWrapper.start, end: occ.linkWrapper.end, kind: "placeholder", text: occ.linkWrapper.text });
      continue;
    }
    if (occ.eligible && !occ.htmlOpaque && occ.promotable) {
      events.push({ start, end, kind: "inline_image", occurrence: occ });
      continue;
    }
    if (occ.eligible && !occ.htmlOpaque) stripOccurrences.push(occ);
    events.push({ start, end, kind: "placeholder", text: placeholderText(occ.alt) });
  }
  // R145 compatibility shield (downgrade-only): residual raw image syntax that mdast leaves in raw HTML
  // blocks or rejects due to legacy nested-parentheses titles is still converted to a safe placeholder.
  // Ranges already handled by the authoritative AST pass are excluded; code/math ranges are protected.
  const coveredRanges: Array<{ start: number; end: number }> = [];
  for (const occ of analysis.occurrences) {
    if (typeof occ.start === "number" && typeof occ.end === "number" && occ.end > occ.start) coveredRanges.push({ start: occ.start, end: occ.end });
  }
  for (const range of analysis.definitions) coveredRanges.push(range);
  // R1-M4: raw-HTML sanitization and the legacy safety shield share the SAME mdast protected ranges
  // (all code/inlineCode/math/inlineMath + slash math) unioned with the legacy code-range guard.
  const protectedRanges = mergeRangeList([...analysis.protectedRanges, ...findCodeRanges(raw)]);
  for (const legacy of scanLegacyResidualMarkdownImages(raw, protectedRanges, coveredRanges)) {
    events.push({ start: legacy.start, end: legacy.end, kind: "placeholder", text: placeholderText(legacy.alt) });
  }
  for (const legacy of scanLegacyResidualLocalLinks(raw, protectedRanges, coveredRanges, isLocalRasterPath, decodeWorkspaceLocalImageDestination)) {
    events.push({ start: legacy.start, end: legacy.end, kind: "plain_text", text: legacy.label });
  }
  for (const legacy of scanLegacyResidualAutolinks(raw, protectedRanges, coveredRanges)) {
    events.push({ start: legacy.start, end: legacy.end, kind: "placeholder", text: placeholderText(legacy.label) });
  }
  for (const legacy of scanLegacyResidualDefinitions(raw, protectedRanges, coveredRanges, analysis.htmlRanges, analysis.paragraphRanges)) {
    events.push({ start: legacy.start, end: legacy.end, kind: "definition" });
  }
  for (const html of scanRichHtmlEvents(raw, protectedRanges)) {
    events.push({ start: html.start, end: html.end, kind: "placeholder", text: placeholderText(html.alt) });
  }
  events.sort((a, b) => (a.start - b.start) || (b.end - a.end));
  const nonOverlap: QaBodyEvent[] = [];
  let lastEnd = -1;
  for (const ev of events) {
    if (ev.start < lastEnd) continue;
    nonOverlap.push(ev);
    lastEnd = ev.end;
  }
  return { events: nonOverlap, stripOccurrences };
}

function appendMarkdownText(ctx: RenderContext, role: "user" | "assistant", raw: string): void {
  if (typeof raw !== "string" || raw.trim().length === 0) return;
  const { events, stripOccurrences } = buildQaBodyAnalysis(raw);
  let out = "";
  let cursor = 0;
  const flushText = (): void => {
    if (out.trim().length > 0) ctx.blocks.push({ kind: "text", role, text: out });
    out = "";
  };
  for (const ev of events) {
    if (ev.start < cursor) continue;
    out += raw.slice(cursor, ev.start);
    cursor = ev.end;
    if (ev.kind === "inline_image") {
      flushText();
      const occ = ev.occurrence;
      const alt = occ.alt.trim().length > 0 ? occ.alt.trim() : "图片";
      const emitted = appendImageBlock(ctx, role, alt, { kind: "path", dest: occ.destination, relative: occ.relative }, {}, "inline");
      if (emitted) ctx.inlineShownKeys.add(occ.key);
      else out += placeholderText(occ.alt);
    } else if (ev.kind === "plain_link") {
      out += ev.text;
    } else if (ev.kind === "plain_text") {
      out += ev.text;
    } else if (ev.kind === "placeholder") {
      out += ev.text;
    }
    // kind === "definition": reference definitions are dropped from the visible body.
  }
  out += raw.slice(cursor);
  flushText();
  // Decoupled ordered strip candidates: nested images (every inner wrapper image) + pure local links.
  for (const occ of stripOccurrences) {
    ctx.stripCandidates.push({ role, key: occ.key, destination: occ.destination, relative: occ.relative, alt: occ.alt });
  }
}

/**
 * R257: flush round-bottom strip candidates in document order under the same single-round budget.
 * Same-round dedupe: paths already emitted inline win; nested images/links share one first-wins key set.
 */
function flushRoundStripCandidates(ctx: RenderContext): void {
  if (ctx.stripCandidates.length === 0) return;
  const seen = new Set<string>(ctx.inlineShownKeys);
  for (const candidate of ctx.stripCandidates) {
    if (candidate.key.length === 0 || seen.has(candidate.key)) continue;
    seen.add(candidate.key);
    if (ctx.imageBudget.remaining <= 0) continue;
    const alt = candidate.alt.trim().length > 0 ? candidate.alt.trim() : "图片";
    appendImageBlock(ctx, candidate.role, alt, { kind: "path", dest: candidate.destination, relative: candidate.relative }, {}, "strip");
  }
}

function actionBlock(part: NonNullable<ArchivedRound["user"][number]>, cards: Readonly<Record<string, StoredChoiceCard>> | undefined, role: "user"): QaRenderedBlock | null {
  const action = part.userAction;
  if (!action) return null;
  const card = action.cardId && cards ? cards[action.cardId] : undefined;
  const actionLabel = card?.actions.find(a => a.id === action.action)?.label ?? action.action;
  const selectedLabels = action.selectedIds.map(id => card?.items.find(item => item.id === id)?.label ?? id);
  const textMode = card?.mode === "text";
  return {
    kind: "user_action", role, ...(action.cardId !== undefined ? { cardId: action.cardId } : {}),
    action: action.action, actionLabel, selectedIds: [...action.selectedIds], selectedLabels,
    ...(action.note !== undefined ? { note: action.note.slice(0, 4000) } : {}),
    ...(textMode ? { textMode: true } : {}),
  };
}

/**
 * 渲染单个归档回合；blocks 下标即图像 RPC 的位置（服务端据此重新校验，不信任客户端路径）。
 * R244 + R245-r2/O1：函数内部固定新建全新单轮独立预算 `const imageBudget = { remaining: MAX_IMAGES_PER_ROUND }`，
 * 不再对外暴露任何可变 imageBudget 参数，从类型签名上永久杜绝跨轮共享预算回潮。
 * R257：strip 候选同样只存在本次调用的局部上下文中，于回合末尾按文档顺序消耗同一单轮预算。
 * 本函数对 (agentId, topicId, round, cards) 100% 引用透明：不读取也不修改任何跨轮/跨调用状态，
 * 任意调用顺序、轮次切片、分页或已读水位推进都产出逐字段相同的 rendered/sources。
 */
export function renderArchivedRound(
  agentId: string,
  topicId: string,
  round: ArchivedRound,
  cards: Readonly<Record<string, StoredChoiceCard>> | undefined,
): { rendered: QaRenderedRound; sources: RenderedImageSource[] } {
  const imageBudget = { remaining: MAX_IMAGES_PER_ROUND };
  const ctx: RenderContext = {
    agentId, topicId, turnId: round.turnId, blocks: [], sources: [], imageBudget,
    stripCandidates: [], inlineShownKeys: new Set<string>(),
  };
  for (const part of round.user) {
    if (part.userAction) {
      if (typeof part.text === "string" && part.text.trim().length > 0) appendMarkdownText(ctx, "user", part.text);
      const block = actionBlock(part, cards, "user");
      if (block) ctx.blocks.push(block);
    } else if (typeof part.text === "string") {
      appendMarkdownText(ctx, "user", part.text);
    }
    if (part.images && part.images.length > 0) {
      for (const image of part.images) {
        if (typeof image.path !== "string") continue;
        if (ctx.imageBudget.remaining <= 0) break;
        const alt = image.fileName ?? "附件图片";
        appendImageBlock(ctx, "user", alt, { kind: "attachment", path: image.path, ...(image.fileName ? { fileName: image.fileName } : {}), ...(image.mimeType ? { mimeType: image.mimeType } : {}), ...(image.size !== undefined ? { size: image.size } : {}) }, {
          ...(image.fileName ? { fileName: image.fileName } : {}),
          ...(image.mimeType ? { mimeType: image.mimeType } : {}),
          ...(image.size !== undefined ? { size: image.size } : {}),
        });
      }
    }
  }
  for (const part of round.assistant) {
    if (typeof part.text === "string") appendMarkdownText(ctx, "assistant", part.text);
  }
  // R257: legal nested local images and pure local raster links collect at the round bottom as a strip.
  flushRoundStripCandidates(ctx);
  return {
    rendered: {
      turnId: round.turnId, producedAt: round.producedAt,
      ...(typeof round.roundSeq === "number" ? { roundSeq: round.roundSeq } : {}),
      blocks: ctx.blocks,
    },
    sources: ctx.sources,
  };
}

/**
 * 渲染整条归档话题：R244 对每个 round 独立调用 renderArchivedRound（各自默认全新单轮预算），
 * 不再向各轮传递跨轮共享的可变 imageBudget。get_topic 可见轮次切片与 imageRead 单轮读取因此共用
 * 同一个纯渲染函数与同一预算口径。
 */
export function renderArchivedTopic(topic: ArchivedTopic, cards: Readonly<Record<string, StoredChoiceCard>> | undefined): RenderTopicResult {
  const rounds: QaRenderedRound[] = [];
  const imageSources: RenderedImageSource[] = [];
  const ordered = [...topic.rounds].sort((a, b) => {
    const ai = topic.allTurnIds.indexOf(a.turnId);
    const bi = topic.allTurnIds.indexOf(b.turnId);
    return (ai < 0 ? Number.MAX_SAFE_INTEGER : ai) - (bi < 0 ? Number.MAX_SAFE_INTEGER : bi);
  });
  for (const round of ordered) {
    // R244：每轮独立预算（函数内部固定新建，无任何可变外部参数），单轮渲染引用透明。
    const { rendered, sources } = renderArchivedRound(topic.agentId, topic.topicId, round, cards);
    rounds.push(rendered);
    imageSources.push(...sources);
  }
  return { rounds, imageSources };
}
