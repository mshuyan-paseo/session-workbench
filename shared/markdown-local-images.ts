/**
 * R204 shared pure Markdown local-image primitives (zero Node/RN/DOM side effects).
 *
 * Lifted authority from the R145 QA renderer + image decoder so main chat, the QA renderer and the
 * server chat-image RPC all share ONE syntax scanner and ONE local destination decoder:
 *  - fenced code blocks and inline code are protected verbatim (an image-looking line inside code
 *    is NEVER treated as an image);
 *  - only absolute local files (file:/// or POSIX/Windows drive) with a raster extension are
 *    eligible; remote URLs, UNC paths, relative paths, SVG/HTML/PDF and escaped syntax stay text;
 *  - reference-style local images are normalized exactly like the QA renderer before splitting.
 * Actual filesystem access is still exclusively server-side (server/qa/images.ts).
 */

export type LocalDestinationResult = { ok: true; path: string } | { ok: false };

const WINDOWS_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const RASTER_EXT_RE = /\.(?:png|jpe?g|gif|webp)$/i;

function decodePercentOnce(input: string): string | null {
  if (/%(?![0-9A-Fa-f]{2})/.test(input)) return null;
  try { return decodeURIComponent(input); } catch { return null; }
}

function validateDecodedSegments(normalized: string, windowsDrive: boolean): boolean {
  if (/[\u0000-\u001f\u007f]/.test(normalized)) return false;
  const body = windowsDrive ? normalized.slice(3) : normalized.slice(1);
  if (windowsDrive && body.includes(":")) return false;
  const segments = body.split("/");
  for (const seg of segments) {
    if (seg.length === 0) continue;
    if (seg === ".." || seg === ".") return false;
    if (/[. ]$/.test(seg)) return false;
    if (windowsDrive && WINDOWS_RESERVED.test(seg)) return false;
  }
  return true;
}

/**
 * 解析 markdown 图片/链接目标为本机路径（只解析一次百分号编码）。
 * 拒绝 http/https/ssh/smb/data/javascript/ftp/blob、UNC、相对路径、ADS、保留设备名、尾随空格/点、非法编码、控制符。
 */
export function decodeLocalImageDestination(dest: unknown): LocalDestinationResult {
  if (typeof dest !== "string") return { ok: false };
  let raw = dest.trim();
  if (raw.length === 0) return { ok: false };
  if (/[\u0000-\u001f\u007f]/.test(raw)) return { ok: false };
  // 远程/危险协议一律拒绝（仅 file 单独处理）
  if (/^(?:https?|ssh|smb|data|javascript|ftp|blob|tel|mailto|vbscript):/i.test(raw)) return { ok: false };
  if (/^\/\//.test(raw) || /^\\\\/.test(raw)) return { ok: false };
  const genericScheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(raw);
  let fileUrl = false;
  if (genericScheme) {
    const scheme = genericScheme[0].slice(0, -1).toLowerCase();
    if (scheme !== "file") {
      // Windows 盘符（C:\ / C:/）是唯一合法单字母 "scheme"
      if (!(scheme.length === 1 && /^[A-Za-z]:[\\/]/.test(raw))) return { ok: false };
    } else {
      if (!/^file:\/\//i.test(raw)) return { ok: false };
      const after = raw.slice("file://".length);
      if (!after.startsWith("/")) return { ok: false }; // file://host/share UNC
      fileUrl = true;
      raw = after;
    }
  }
  const decoded = decodePercentOnce(raw);
  if (decoded === null) return { ok: false };
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return { ok: false };
  let normalized = decoded.replace(/\\/g, "/");
  if (fileUrl) {
    if (/^\/[A-Za-z]:\//.test(normalized)) normalized = normalized.slice(1);
    else if (/^\/[A-Za-z]:$/.test(normalized)) return { ok: false };
  }
  if (normalized.startsWith("//")) return { ok: false };
  const driveMatch = /^([A-Za-z]):\/(.*)$/.exec(normalized);
  if (driveMatch) {
    normalized = `${driveMatch[1]!.toUpperCase()}:/${driveMatch[2]!}`;
    if (!validateDecodedSegments(normalized, true)) return { ok: false };
    return { ok: true, path: normalized };
  }
  if (/^[A-Za-z]:/.test(normalized)) return { ok: false };
  if (!normalized.startsWith("/")) return { ok: false }; // 相对路径拒绝
  if (!validateDecodedSegments(normalized, false)) return { ok: false };
  return { ok: true, path: normalized };
}

export function isLocalRasterPath(pathValue: string): boolean {
  return RASTER_EXT_RE.test(pathValue.split(/[?#]/)[0] ?? pathValue);
}

export interface CodeRange { start: number; end: number }

/** 行扫描统一兼容 \r\n / \n / \r，返回不含行终止符的 [start,end) 与下一行起点。 */
function lineBoundsAt(text: string, start: number): { end: number; next: number } {
  let end = start;
  while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end += 1;
  let next = end;
  if (next < text.length && text[next] === "\r" && text[next + 1] === "\n") next += 2;
  else if (next < text.length) next += 1;
  return { end, next };
}

/** 公共纯函数：向前数连续反斜杠，奇数才转义，偶数不转义（\? / \\! / \\\\! 均正确）。 */
export function isEscapedAt(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) slashes += 1;
  return slashes % 2 === 1;
}

/**
 * 识别围栏代码块与行内反引号区间；这些区间内的 Markdown/HTML 原文必须逐字保留，
 * 不参与任何图片/富 HTML 净化替换。
 */
export function findCodeRanges(text: string): CodeRange[] {
  const ranges: CodeRange[] = [];
  let pos = 0;
  while (pos < text.length) {
    const bounds = lineBoundsAt(text, pos);
    const lineEnd = bounds.end;
    const nextPos = bounds.next;
    const line = text.slice(pos, lineEnd);
    const fence = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    // CommonMark §4.5：反引号围栏的 info string 严禁包含任何反引号；含 ` 的开行不是围栏。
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

export function isProtectedIndex(ranges: readonly CodeRange[], index: number): boolean {
  return ranges.some(r => index >= r.start && index < r.end);
}

export function overlapsProtected(ranges: readonly CodeRange[], start: number, end: number): boolean {
  return ranges.some(r => start < r.end && end > r.start);
}

export function cleanDest(raw: string): string {
  let d = raw.trim();
  if (d.startsWith("<") && d.endsWith(">")) d = d.slice(1, -1).trim();
  return d;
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

export function expandReferenceImages(text: string): string {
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

export interface MarkdownImageEvent {
  start: number;
  end: number;
  alt: string;
  dest: string;
  eligible: boolean;
  kind: "markdown";
}

/**
 * 方括号深度平衡扫描 Markdown 内联图片（支持任意嵌套 `[...]` alt、折行空白与尖括号 URL）。
 * 代码区间内不扫描；其余位置一律产出事件，远程/非本机白名单图片最终降级为安全占位。
 */
export function scanMarkdownImages(text: string, codeRanges: readonly CodeRange[]): MarkdownImageEvent[] {
  const events: MarkdownImageEvent[] = [];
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
        // alt 文本内的 CommonMark 行内 code span：匹配等长反引号闭合序列，其内 [ ] 不计深度。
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
      // CommonMark §6.3：第三种合法链接 title 形态 (...)，支持可选嵌套/平衡括号与反斜杠转义。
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
    const decoded = decodeLocalImageDestination(cleanedDest);
    const eligible = decoded.ok && isLocalRasterPath(decoded.path);
    events.push({ start: i, end, alt, dest: cleanedDest, eligible, kind: "markdown" });
    i = end;
  }
  return events;
}

export interface MarkdownLocalImageTextPart {
  kind: "text";
  text: string;
  start: number;
  end: number;
}

export interface MarkdownLocalImageImagePart {
  kind: "image";
  occurrence: number;
  alt: string;
  destination: string;
  raw: string;
  start: number;
  end: number;
}

export type MarkdownLocalImagePart = MarkdownLocalImageTextPart | MarkdownLocalImageImagePart;

function eligibleMarkdownImageEvents(markdown: string): { expanded: string; events: MarkdownImageEvent[] } {
  const expanded = expandReferenceImages(markdown);
  const events = scanMarkdownImages(expanded, findCodeRanges(expanded)).filter(event => event.eligible);
  return { expanded, events };
}

/**
 * 主聊天/服务端共用拆分器：把正文按普通文本段与本地栅格图片语法段交替切分。
 * 无任何本地栅格图片语法时返回空数组（0 拆分，调用方直接原样交给 Markdown / 返回 NOT_FOUND）。
 * occurrence 为 0 基，只统计真正本地栅格图片事件；代码块/行内代码/转义/远程/非栅格永远留在文本段。
 */
export function splitMarkdownLocalImageBlocks(markdown: string): MarkdownLocalImagePart[] {
  if (typeof markdown !== "string" || markdown.length === 0) return [];
  const { expanded, events } = eligibleMarkdownImageEvents(markdown);
  if (events.length === 0) return [];
  const parts: MarkdownLocalImagePart[] = [];
  let cursor = 0;
  let occurrence = 0;
  for (const event of events) {
    if (event.start > cursor) {
      parts.push({ kind: "text", text: expanded.slice(cursor, event.start), start: cursor, end: event.start });
    }
    parts.push({
      kind: "image",
      occurrence: occurrence++,
      alt: event.alt,
      destination: event.dest,
      raw: expanded.slice(event.start, event.end),
      start: event.start,
      end: event.end,
    });
    cursor = event.end;
  }
  if (cursor < expanded.length) {
    parts.push({ kind: "text", text: expanded.slice(cursor), start: cursor, end: expanded.length });
  }
  return parts;
}

export function hasLocalMarkdownImages(markdown: string): boolean {
  if (typeof markdown !== "string" || markdown.length === 0) return false;
  return eligibleMarkdownImageEvents(markdown).events.length > 0;
}
