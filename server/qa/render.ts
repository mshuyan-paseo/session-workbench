import type { StoredChoiceCard } from "../../shared/choices.ts";
import type { QaRenderedBlock, QaRenderedRound } from "../../shared/qa-contract.ts";
import { decodeWorkspaceLocalImageDestination } from "./images.ts";
import { sha256Hex, type ArchivedRound, type ArchivedTopic } from "./archive.ts";

/**
 * 服务端原文 → 客户端展示块（纯函数）。
 * 原文 Markdown 不被摘要/改写：仅在图片语法位置拆出 image 块，其余文字原样保留；
 * R244：图片展示预算按「单轮」独立计算——单轮最多 16 个 image 引用，超出及远程/HTML 图一律
 * 纯文本安全占位；不同轮次互不共享预算，任意轮次切片/分页/已读水位推进都不改变同一轮的
 * blocks/blockIndex/imgRef/imageSources。imgRef 为不透明短令牌，客户端永不见路径。
 */

export type ImageBlockSource =
  | { kind: "path"; dest: string }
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
 * R244：单轮最多 16 个 image 块。预算严格限定在单个 renderArchivedRound 调用内部：
 * 超出预算的本地图、远程/非白名单 Markdown 图与原始 HTML 图片一律降级为纯文本安全占位，
 * 完整保持 R145-r2 D11「展示预算与安全净化解耦」（预算耗尽也必须净化危险语法）。
 */
export const MAX_IMAGES_PER_ROUND = 16;
const RASTER_EXT_RE = /\.(?:png|jpe?g|gif|webp)$/i;

function isRasterPath(pathValue: string): boolean {
  return RASTER_EXT_RE.test(pathValue.split(/[?#]/)[0] ?? pathValue);
}

function makeImgRef(agentId: string, topicId: string, turnId: string, blockIndex: number, occurrence: number): string {
  return "i" + sha256Hex(`${agentId}\u0001${topicId}\u0001${turnId}\u0001${blockIndex}\u0001${occurrence}`).slice(0, 20);
}

interface TextEvent {
  start: number;
  end: number;
  alt: string;
  dest: string;
  eligible: boolean;
  kind: "markdown" | "html";
}

function cleanDest(raw: string): string {
  let d = raw.trim();
  if (d.startsWith("<") && d.endsWith(">")) d = d.slice(1, -1).trim();
  return d;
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
 * 不参与任何图片/富 HTML 净化替换。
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

function overlapsProtected(ranges: readonly CodeRange[], start: number, end: number): boolean {
  return ranges.some(r => start < r.end && end > r.start);
}

/** 把引用式图片 `![alt][id]` 归一为内联形态（定义行不再展示），保持其余文字原样。 */
function expandReferenceImagesProse(text: string): string {
  const defs = new Map<string, string>();
  const lines = text.split("\n");
  const kept: string[] = [];
  let sawDefinition = false;
  for (const line of lines) {
    const m = /^\s*\[([^\]]+)\]:\s*(<[^>]+>|\S+)(?:\s+["'(].*)?$/.exec(line);
    if (m) {
      defs.set(m[1]!.trim().toLowerCase(), cleanDest(m[2]!));
      sawDefinition = true;
      continue;
    }
    kept.push(line);
  }
  if (!sawDefinition || defs.size === 0) return text;
  let out = kept.join("\n");
  out = out.replace(/!\[([^\]]*)\]\[([^\]]*)\]/g, (whole, alt: string, idRaw: string) => {
    const id = (idRaw.trim().length > 0 ? idRaw : alt).trim().toLowerCase();
    const dest = defs.get(id);
    if (!dest) return whole;
    return `![${alt}](${dest})`;
  });
  return out;
}

function expandReferenceImages(text: string): string {
  const ranges = findCodeRanges(text);
  if (ranges.length === 0) return expandReferenceImagesProse(text);
  // 仅对代码区间之外的普通 Markdown 段落归一引用式图片，代码块/行内代码逐字保留。
  let out = "";
  let cursor = 0;
  for (const r of ranges) {
    if (r.start > cursor) out += expandReferenceImagesProse(text.slice(cursor, r.start));
    out += text.slice(r.start, r.end);
    cursor = r.end;
  }
  if (cursor < text.length) out += expandReferenceImagesProse(text.slice(cursor));
  return out;
}

/**
 * R145-r3 D11：方括号深度平衡扫描 Markdown 内联图片（支持任意嵌套 `[...]` alt、折行空白与尖括号 URL）。
 * 代码区间内不扫描；其余位置一律产出事件，远程/非本机白名单图片最终降级为安全占位。
 */
function scanMarkdownImages(text: string, codeRanges: readonly CodeRange[]): TextEvent[] {
  const events: TextEvent[] = [];
  let i = 0;
  while (i < text.length - 1) {
    if (isProtectedIndex(codeRanges, i)) { i += 1; continue; }
    if (text[i] !== "!" || text[i + 1] !== "[") { i += 1; continue; }
    if (isEscapedAt(text, i)) { i += 1; continue; }
    let j = i + 2;
    let depth = 1;
    let labelEnd = -1;
    while (j < text.length) {
      const ch = text[j]!;
      if (ch === "\\") { j += 2; continue; }
      if (ch === "`") {
        // R145-r4：alt 文本内的 CommonMark 行内 code span：匹配等长反引号闭合序列，其内 [ ] 不计深度。
        let runLen = 0;
        while (j + runLen < text.length && text[j + runLen] === "`") runLen += 1;
        let k = j + runLen;
        let closeAt = -1;
        while (k < text.length) {
          if (text[k] !== "`") { k += 1; continue; }
          let closeRun = 0;
          while (k + closeRun < text.length && text[k + closeRun] === "`") closeRun += 1;
          if (closeRun === runLen) { closeAt = k + closeRun; break; }
          k += closeRun;
        }
        if (closeAt > 0) { j = closeAt; continue; }
        j += runLen;
        continue;
      }
      if (ch === "[") depth += 1;
      else if (ch === "]") { depth -= 1; if (depth === 0) { labelEnd = j; break; } }
      j += 1;
    }
    if (labelEnd < 0) { i += 2; continue; }
    let k = labelEnd + 1;
    while (k < text.length && /\s/.test(text[k]!)) k += 1;
    if (text[k] !== "(") { i += 2; continue; }
    k += 1;
    while (k < text.length && /\s/.test(text[k]!)) k += 1;
    let dest = "";
    if (text[k] === "<") {
      k += 1;
      const dStart = k;
      while (k < text.length && text[k] !== ">") k += 1;
      if (text[k] !== ">") { i += 2; continue; }
      dest = text.slice(dStart, k).trim();
      k += 1;
    } else {
      const dStart = k;
      let parenDepth = 0;
      while (k < text.length) {
        const ch = text[k]!;
        if (ch === "\\" && k + 1 < text.length) { k += 2; continue; }
        if (ch === "(") { parenDepth += 1; k += 1; continue; }
        if (ch === ")") { if (parenDepth === 0) break; parenDepth -= 1; k += 1; continue; }
        if (/\s/.test(ch)) break;
        k += 1;
      }
      dest = text.slice(dStart, k).trim();
    }
    while (k < text.length && /\s/.test(text[k]!)) k += 1;
    if (text[k] === "\"" || text[k] === "'") {
      const quote = text[k]!;
      k += 1;
      while (k < text.length) {
        if (text[k] === "\\") { k += 2; continue; }
        if (text[k] === quote) { k += 1; break; }
        k += 1;
      }
      while (k < text.length && /\s/.test(text[k]!)) k += 1;
    } else if (text[k] === "(") {
      // R145-r5 D11（CommonMark §6.3）：第三种合法链接 title 形态 (...)，支持可选嵌套/平衡括号与反斜杠转义。
      k += 1;
      let titleDepth = 1;
      while (k < text.length) {
        const ch = text[k]!;
        if (ch === "\\" && k + 1 < text.length) { k += 2; continue; }
        if (ch === "(") titleDepth += 1;
        else if (ch === ")") {
          titleDepth -= 1;
          if (titleDepth === 0) { k += 1; break; }
        }
        k += 1;
      }
      if (titleDepth !== 0) { i += 2; continue; }
      while (k < text.length && /\s/.test(text[k]!)) k += 1;
    }
    if (text[k] !== ")") { i += 2; continue; }
    const end = k + 1;
    const alt = text.slice(i + 2, labelEnd);
    const cleanedDest = cleanDest(dest);
    // R254 / REQ-122: Markdown 图片语法统一支持工作区相对路径；绝对路径仍沿用既有本机规则。
    const decoded = decodeWorkspaceLocalImageDestination(cleanedDest);
    const eligible = decoded.ok && isRasterPath(decoded.path);
    events.push({ start: i, end, alt, dest: cleanedDest, eligible, kind: "markdown" });
    i = end;
  }
  return events;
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

/**
 * R145-r3 D11：富 HTML 安全事件：img/picture/source/svg/image/iframe/video/audio/object/embed/script/style/link…
 * 单标签、自闭合与成对嵌套块均整体降级为纯文本占位；代码区间内原文不触碰。
 */
function scanRichHtmlEvents(text: string, codeRanges: readonly CodeRange[]): TextEvent[] {
  const tokens = tokenizeHtmlTags(text, codeRanges);
  const events: TextEvent[] = [];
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
    events.push({ start: token.start, end, alt, dest: "", eligible: false, kind: "html" });
    coveredUntil.push(end);
  }
  return events;
}

function findImageEvents(text: string): TextEvent[] {
  const codeRanges = findCodeRanges(text);
  const events: TextEvent[] = scanMarkdownImages(text, codeRanges);
  const linkRe = /\[([^\]]+)\]\(\s*(<[^>]+>|[^\s)]+)(?:\s+["'][^"']*["'])?\s*\)/g;
  for (const m of text.matchAll(linkRe)) {
    const start = m.index ?? 0;
    if (overlapsProtected(codeRanges, start, start + m[0].length)) continue;
    if (start > 0 && text[start - 1] === "!") continue; // 已由图片规则处理
    if (events.some(e => start >= e.start && start < e.end)) continue;
    const dest = cleanDest(m[2]!);
    // R254 / REQ-122: 本地图片链接与 ![] 图片语法共用同一工作区相对路径解码器。
    const decoded = decodeWorkspaceLocalImageDestination(dest);
    if (!decoded.ok || !isRasterPath(decoded.path)) continue;
    events.push({ start, end: start + m[0].length, alt: m[1] ?? "", dest, eligible: true, kind: "markdown" });
  }
  for (const ev of scanRichHtmlEvents(text, codeRanges)) {
    if (events.some(e => ev.start >= e.start && ev.start < e.end)) continue;
    events.push(ev);
  }
  events.sort((a, b) => a.start - b.start);
  // 去掉被前一个更宽事件覆盖的重叠片段
  const nonOverlap: TextEvent[] = [];
  for (const ev of events) {
    const last = nonOverlap[nonOverlap.length - 1];
    if (last && ev.start < last.end) continue;
    nonOverlap.push(ev);
  }
  return nonOverlap;
}

interface RenderContext {
  agentId: string;
  topicId: string;
  turnId: string;
  blocks: QaRenderedBlock[];
  sources: RenderedImageSource[];
  imageBudget: { remaining: number };
}

function appendImageBlock(ctx: RenderContext, role: "user" | "assistant", alt: string, source: ImageBlockSource, meta: { fileName?: string; mimeType?: string; size?: number } = {}): void {
  if (ctx.imageBudget.remaining <= 0) return;
  ctx.imageBudget.remaining -= 1;
  const blockIndex = ctx.blocks.length;
  const imgRef = makeImgRef(ctx.agentId, ctx.topicId, ctx.turnId, blockIndex, 0);
  ctx.blocks.push({
    kind: "image", role, imgRef, alt: alt.slice(0, 300),
    ...(meta.fileName !== undefined ? { fileName: meta.fileName.slice(0, 255) } : {}),
    ...(meta.mimeType !== undefined ? { mimeType: meta.mimeType.slice(0, 64) } : {}),
    ...(meta.size !== undefined ? { size: meta.size } : {}),
  });
  ctx.sources.push({ turnId: ctx.turnId, blockIndex, source });
}

function appendMarkdownText(ctx: RenderContext, role: "user" | "assistant", raw: string): void {
  const text = expandReferenceImages(raw);
  if (text.trim().length === 0) {
    // 纯空白不生成可见块
    return;
  }
  const events = findImageEvents(text);
  let cursor = 0;
  const pushPlaceholder = (altRaw: string): void => {
    const cleanAlt = altRaw.replace(/[\[\]<>`\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
    ctx.blocks.push({ kind: "text", role, text: `[图片：${cleanAlt.length > 0 ? cleanAlt : "未提供说明"}]` });
  };
  for (const ev of events) {
    if (ev.start < cursor) continue;
    const before = text.slice(cursor, ev.start);
    if (before.length > 0) ctx.blocks.push({ kind: "text", role, text: before });
    cursor = ev.end;
    if (ev.kind === "markdown" && ev.eligible && ctx.imageBudget.remaining > 0) {
      appendImageBlock(ctx, role, ev.alt.trim().length > 0 ? ev.alt.trim() : "图片", { kind: "path", dest: ev.dest });
    } else {
      // 远程/非本机栅格 Markdown 图、原始 HTML <img>、以及本轮 16 图展示预算耗尽后的本地图：
      // 一律替换为纯文本安全占位，绝不让原始危险语法泄漏给 Markdown 渲染器。
      pushPlaceholder(ev.alt);
    }
  }
  if (cursor < text.length) {
    const rest = text.slice(cursor);
    if (rest.trim().length > 0) ctx.blocks.push({ kind: "text", role, text: rest });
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
  const ctx: RenderContext = { agentId, topicId, turnId: round.turnId, blocks: [], sources: [], imageBudget };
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
