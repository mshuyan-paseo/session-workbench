import { decodeLocalImageDestination, isLocalRasterPath, localImageDedupeKey } from "./local-image-reference.ts";

/**
 * R208: conservative, zero-dependency candidate recognizer for the message-bottom image strip.
 *
 * This is a UI discovery helper, NOT a Markdown renderer and NOT an authorization boundary.
 * It never returns or modifies rewritten Markdown. The server always re-runs it against the
 * authoritative timeline text; the client uses the same pure function only to lay out slots.
 *
 * Deliberately conservative (cheap false negatives are acceptable; the body is never touched):
 *   - masks fenced / indented code, inline code spans, HTML opaque containers/comments/tags,
 *     and common TeX math regions;
 *   - recognizes inline and full/collapsed/shortcut reference Markdown images only;
 *   - raw HTML <img> is not recognized in v1 (main-controller ruling O1);
 *   - only locally decodable absolute PNG/JPEG/GIF/WebP candidates are returned;
 *   - de-duplicates by normalized decoded path, first occurrence wins (ruling O2);
 *   - returns at most 8 visible candidates (index 0..7) plus a bounded distinct overflow count.
 */

export const CHAT_IMAGE_STRIP_MAX_VISIBLE = 8;
export const CHAT_IMAGE_STRIP_MAX_INDEX = CHAT_IMAGE_STRIP_MAX_VISIBLE - 1;
export const CHAT_IMAGE_STRIP_MAX_TRACKED = 64;
export const CHAT_IMAGE_STRIP_ALT_MAX_CODE_POINTS = 120;

export interface ChatStripImageCandidate {
  readonly index: number;
  readonly destination: string;
  readonly alt: string;
}

export interface ChatStripImageExtraction {
  /** At most 8 de-duplicated local raster candidates; index is the array position. */
  readonly items: readonly ChatStripImageCandidate[];
  /** Distinct candidate count, capped at CHAT_IMAGE_STRIP_MAX_TRACKED. */
  readonly total: number;
  /** True when more distinct candidates exist beyond the tracked cap. */
  readonly countCapped: boolean;
}

type Def = { raw: string };

function mark(mask: Uint8Array, start: number, end: number): void {
  const from = Math.max(0, start);
  const to = Math.min(mask.length, end);
  for (let i = from; i < to; i += 1) mask[i] = 1;
}

function maskRegex(text: string, rawMask: Uint8Array, re: RegExp): void {
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  let m: RegExpExecArray | null;
  while ((m = g.exec(text)) !== null) {
    if (m[0].length === 0) { g.lastIndex += 1; continue; }
    mark(rawMask, m.index, m.index + m[0].length);
  }
}

/** Strip common blockquote/list container prefixes only for fence recognition. */
function containerTail(line: string): string {
  let s = line;
  for (let k = 0; k < 12; k += 1) {
    const next = s
      .replace(/^[ \t]{0,12}>\s?/, "")
      .replace(/^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+/, "");
    if (next === s) break;
    s = next;
  }
  return s;
}

function maskFencedAndIndented(text: string, rawMask: Uint8Array): void {
  let pos = 0;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceStart = -1;
  while (pos <= text.length) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0) nl = text.length;
    const line = text.slice(pos, nl);
    const lineEnd = nl + (nl < text.length ? 1 : 0);
    if (fenceStart >= 0) {
      const close = containerTail(line).match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
        mark(rawMask, fenceStart, lineEnd);
        fenceStart = -1;
      }
      pos = lineEnd;
      continue;
    }
    const open = containerTail(line).match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (open && !(open[1]![0] === "`" && open[2]!.includes("`"))) {
      fenceChar = open[1]![0]!;
      fenceLen = open[1]!.length;
      fenceStart = pos;
      pos = lineEnd;
      continue;
    }
    // Conservative indentation rule: a non-empty line starting with a tab or >=4 spaces is opaque.
    if (/^(?:\t| {4})/.test(line) && line.trim().length > 0) mark(rawMask, pos, lineEnd);
    pos = lineEnd;
    if (nl === text.length) break;
  }
  if (fenceStart >= 0) mark(rawMask, fenceStart, text.length);
}

function maskInlineCode(text: string, rawMask: Uint8Array): void {
  let i = 0;
  while (i < text.length) {
    if (rawMask[i] || text[i] !== "`") { i += 1; continue; }
    let n = 0;
    while (text[i + n] === "`") n += 1;
    let j = i + n;
    let closeAt = -1;
    while (j < text.length) {
      if (text[j] === "`") {
        let m = 0;
        while (text[j + m] === "`") m += 1;
        if (m === n) { closeAt = j; break; }
        j += m;
      } else j += 1;
    }
    if (closeAt >= 0) {
      mark(rawMask, i, closeAt + n);
      i = closeAt + n;
    } else {
      let eol = text.indexOf("\n", i + n);
      if (eol < 0) eol = text.length;
      mark(rawMask, i, eol);
      i = eol;
    }
  }
}

function maskObviousNonProse(text: string, rawMask: Uint8Array): void {
  maskFencedAndIndented(text, rawMask);
  // HTML comments/declarations and opaque raw-text elements. Not an HTML renderer.
  maskRegex(text, rawMask, /<!--[\s\S]*?(?:-->|$)/g);
  maskRegex(text, rawMask, /<!\[CDATA\[[\s\S]*?(?:\]\]>|$)/g);
  maskRegex(text, rawMask, /<\?[\s\S]*?(?:\?>|$)/g);
  maskRegex(text, rawMask, /<(pre|code|script|style|textarea|svg|math)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi);
  // Every remaining HTML tag lexeme is skipped so attribute text is never treated as prose.
  maskRegex(text, rawMask, /<\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>])[^>\n]*>/g);
  // Obvious TeX regions. Coarse on purpose: over-masking only omits a thumbnail.
  maskRegex(text, rawMask, /\$\$[\s\S]*?(?:\$\$|$)/g);
  maskRegex(text, rawMask, /\\\[[\s\S]*?(?:\\\]|$)/g);
  maskRegex(text, rawMask, /\\\([\s\S]*?(?:\\\)|$)/g);
  maskRegex(text, rawMask, /\$(?!\$)(?=\S)[^$\n]*?(?<=\S)\$(?!\$)/g);
  maskInlineCode(text, rawMask);
}

function normalizeLabel(label: string): string {
  return label.replace(/\s+/g, " ").trim().toLowerCase();
}

function collectDefinitions(text: string, rawMask: Uint8Array): Map<string, Def> {
  const defs = new Map<string, Def>();
  const re = /^[ ]{0,3}\[([^\[\]\n]+)\]:[ \t]*(?:<([^>\n]+)>|([^\s]+))[ \t]*(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\))?[ \t]*$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (rawMask[m.index]) continue;
    const key = normalizeLabel(m[1]!);
    if (key.length === 0 || defs.has(key)) continue; // first definition wins
    const raw = m[2] ?? m[3] ?? "";
    if (raw) defs.set(key, { raw });
  }
  return defs;
}

function isEscaped(text: string, index: number): boolean {
  let n = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) n += 1;
  return (n & 1) === 1;
}

function parseInlineDestination(text: string, openParen: number): { raw: string; end: number } | null {
  let i = openParen + 1;
  while (i < text.length && /[ \t\n]/.test(text[i]!)) i += 1;
  if (i >= text.length) return null;
  let raw = "";
  if (text[i] === "<") {
    i += 1;
    const start = i;
    while (i < text.length && text[i] !== ">" && text[i] !== "\n") {
      if (text[i] === "\\" && i + 1 < text.length) i += 2;
      else i += 1;
    }
    if (text[i] !== ">") return null;
    raw = text.slice(start, i);
    i += 1;
  } else {
    const start = i;
    let depth = 0;
    while (i < text.length) {
      const c = text[i]!;
      if (c === "\\" && i + 1 < text.length) { i += 2; continue; }
      if (c === "(") { depth += 1; i += 1; continue; }
      if (c === ")") {
        if (depth === 0) break;
        depth -= 1; i += 1; continue;
      }
      if (/\s/.test(c)) break;
      i += 1;
    }
    raw = text.slice(start, i);
  }
  while (i < text.length && /[ \t\n]/.test(text[i]!)) i += 1;
  // Optional title then closing parenthesis. Be tolerant of nested inline title punctuation.
  if (text[i] === '"' || text[i] === "'") {
    const quote = text[i]!;
    i += 1;
    while (i < text.length && text[i] !== quote) {
      if (text[i] === "\\" && i + 1 < text.length) i += 2;
      else i += 1;
    }
    if (text[i] !== quote) return null;
    i += 1;
    while (i < text.length && /[ \t\n]/.test(text[i]!)) i += 1;
  }
  if (text[i] !== ")") return null;
  return { raw, end: i + 1 };
}

function cleanAlt(raw: string): string {
  const text = raw
    .replace(/\\([\\\[\]`*_{}()#+.!>\-])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(text).slice(0, CHAT_IMAGE_STRIP_ALT_MAX_CODE_POINTS).join("");
}

/**
 * Pure, deterministic extraction. It never mutates `markdown` and returns only metadata.
 */
export function extractChatStripImageCandidates(markdown: string): ChatStripImageExtraction {
  if (typeof markdown !== "string" || markdown.length === 0) return { items: [], total: 0, countCapped: false };
  const text = markdown.replace(/\r\n?/g, "\n");
  const rawMask = new Uint8Array(text.length);
  maskObviousNonProse(text, rawMask);
  const defs = collectDefinitions(text, rawMask);
  const mask = new Uint8Array(rawMask);
  maskInlineCode(text, mask);

  const seen = new Set<string>();
  const all: ChatStripImageCandidate[] = [];
  let distinct = 0;
  let i = 0;
  while (i < text.length - 1) {
    if (mask[i] || text[i] !== "!" || text[i + 1] !== "[" || isEscaped(text, i)) { i += 1; continue; }
    let j = i + 2;
    let depth = 0;
    while (j < text.length) {
      const c = text[j]!;
      if (c === "\\" && j + 1 < text.length) { j += 2; continue; }
      if (c === "[") { depth += 1; j += 1; continue; }
      if (c === "]") {
        if (depth === 0) break;
        depth -= 1; j += 1; continue;
      }
      j += 1;
    }
    if (j >= text.length || text[j] !== "]") { i += 2; continue; }
    const altRaw = text.slice(i + 2, j);
    let k = j + 1;
    let destRaw: string | null = null;
    let next = k;
    if (text[k] === "(") {
      const parsed = parseInlineDestination(text, k);
      if (!parsed) { i = j + 1; continue; }
      destRaw = parsed.raw;
      next = parsed.end;
    } else {
      let label: string | null = null;
      if (text[k] === "[") {
        let e = k + 1;
        while (e < text.length && text[e] !== "]" && text[e] !== "\n") {
          if (text[e] === "\\" && e + 1 < text.length) e += 2;
          else e += 1;
        }
        if (text[e] !== "]") { i = j + 1; continue; }
        label = normalizeLabel(text.slice(k + 1, e));
        next = e + 1;
      }
      const key = label !== null && label.length > 0 ? label : normalizeLabel(altRaw);
      const def = key.length > 0 ? defs.get(key) : undefined;
      if (!def) { i = j + 1; continue; }
      destRaw = def.raw;
    }
    // Entire image syntax must be outside code/HTML/math opaque regions.
    let opaque = false;
    for (let p = i; p < next; p += 1) if (mask[p]) { opaque = true; break; }
    if (opaque || destRaw === null) { i = next; continue; }
    const decoded = decodeLocalImageDestination(destRaw);
    if (decoded.ok && isLocalRasterPath(decoded.path)) {
      const key = localImageDedupeKey(decoded.path);
      if (!seen.has(key)) {
        seen.add(key);
        if (distinct < CHAT_IMAGE_STRIP_MAX_TRACKED) {
          all.push({ index: all.length, destination: decoded.path, alt: cleanAlt(altRaw) });
        }
        distinct += 1;
      }
    }
    i = next;
  }
  return {
    items: all.slice(0, CHAT_IMAGE_STRIP_MAX_VISIBLE),
    total: Math.min(distinct, CHAT_IMAGE_STRIP_MAX_TRACKED),
    countCapped: distinct > CHAT_IMAGE_STRIP_MAX_TRACKED,
  };
}

/** Client-only visible "+N" label; never sent to the server and never creates a fetchable slot. */
export function chatStripOverflowLabel(extraction: ChatStripImageExtraction): string | null {
  if (extraction.total <= CHAT_IMAGE_STRIP_MAX_VISIBLE) return null;
  const n = extraction.total - CHAT_IMAGE_STRIP_MAX_VISIBLE;
  return `+${n}${extraction.countCapped ? "+" : ""}`;
}
