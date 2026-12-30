/**
 * R257 R145 compatibility shield (downgrade-only, NEVER discovery/promotion):
 *
 * The unified mdast recognizer in `shared/chat-image-strip.ts` is the sole authority for deciding
 * which images/links are real. Two legacy adversarial syntaxes are intentionally not parsed into
 * mdast `image` nodes by CommonMark/micromark 2.x:
 *  1. parenthesized link titles with unescaped nested parentheses, e.g. `(a (nested) title)`;
 *  2. Markdown image-looking lines swallowed by a raw HTML block (`<img ...>\n![remote](https://...)`).
 * R145-r3/r4/r5 require both to still be downgraded to safe plain-text placeholders and never leak
 * remote URLs / raw image syntax. This module therefore only *downgrades residual raw image syntax*
 * that the authoritative AST pass did not already handle; it never yields image blocks, strip
 * candidates, gallery items, or trusted paths, and it skips all code/math/occurrence ranges.
 */

export interface LegacySafetyImageEvent {
  readonly start: number;
  readonly end: number;
  readonly alt: string;
}

export interface LegacySafetyLinkEvent {
  readonly start: number;
  readonly end: number;
  readonly label: string;
}

export interface LegacySafetyDefinitionEvent {
  readonly start: number;
  readonly end: number;
}

interface Range { readonly start: number; readonly end: number }

function isEscapedAt(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) slashes += 1;
  return slashes % 2 === 1;
}

function isProtectedIndex(ranges: readonly Range[], index: number): boolean {
  return ranges.some(r => index >= r.start && index < r.end);
}

function overlapsAny(ranges: readonly Range[], start: number, end: number): boolean {
  return ranges.some(r => start < r.end && end > r.start);
}

function cleanDest(raw: string): string {
  let d = raw.trim();
  if (d.startsWith("<") && d.endsWith(">")) d = d.slice(1, -1).trim();
  return d;
}

export function scanLegacyResidualMarkdownImages(
  text: string,
  protectedRanges: readonly Range[],
  coveredRanges: readonly Range[],
): LegacySafetyImageEvent[] {
  const events: LegacySafetyImageEvent[] = [];
  if (typeof text !== "string" || text.length < 4) return events;
  let i = 0;
  while (i < text.length - 1) {
    if (isProtectedIndex(protectedRanges, i)) { i += 1; continue; }
    if (text[i] !== "!" || text[i + 1] !== "[") { i += 1; continue; }
    if (isEscapedAt(text, i)) { i += 1; continue; }
    const matchStart = i;
    let j = i + 2;
    let depth = 1;
    let labelEnd = -1;
    while (j < text.length) {
      const ch = text[j]!;
      if (ch === "\\") { j += 2; continue; }
      if (ch === "`") {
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
    const matchEnd = k + 1;
    i = matchEnd;
    if (!cleanDest(dest)) continue;
    if (overlapsAny(protectedRanges, matchStart, matchEnd)) continue;
    if (overlapsAny(coveredRanges, matchStart, matchEnd)) continue;
    events.push({ start: matchStart, end: matchEnd, alt: text.slice(matchStart + 2, labelEnd) });
  }
  return events;
}

/**
 * Residual pure local raster links that sit inside raw HTML blocks (or legacy nested-paren titles)
 * were not parsed into mdast `link` nodes. They must never reach the QA `<Markdown>` host with a
 * `file:///` destination: downgrade them to plain readable label text only (never strip/gallery).
 */
export function scanLegacyResidualLocalLinks(
  text: string,
  protectedRanges: readonly Range[],
  coveredRanges: readonly Range[],
  isLocalRasterPath: (path: string) => boolean,
  decodeLocal: (dest: string) => { ok: true; path: string } | { ok: false },
): LegacySafetyLinkEvent[] {
  const events: LegacySafetyLinkEvent[] = [];
  if (typeof text !== "string" || text.length < 4) return events;
  const linkRe = /\[([^\]]+)\]\(\s*(<[^>]+>|[^\s)]+)(?:\s+["'][^"']*["'])?\s*\)/g;
  for (const match of text.matchAll(linkRe)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlapsAny(protectedRanges, start, end) || overlapsAny(coveredRanges, start, end)) continue;
    if (start > 0 && text[start - 1] === "!") continue;
    const decoded = decodeLocal(cleanDest(match[2] ?? ""));
    if (!decoded.ok || !isLocalRasterPath(decoded.path)) continue;
    events.push({ start, end, label: match[1] ?? "" });
  }
  return events;
}

/** Residual Markdown definition lines inside raw HTML blocks: strip them so local paths cannot leak. */
export function scanLegacyResidualDefinitions(
  text: string,
  protectedRanges: readonly Range[],
  coveredRanges: readonly Range[],
): LegacySafetyDefinitionEvent[] {
  const events: LegacySafetyDefinitionEvent[] = [];
  if (typeof text !== "string" || text.length < 5) return events;
  const defRe = /^[ \t]{0,3}\[[^\]]+\]:[ \t]*(?:<[^>]+>|\S+)[^\r\n]*/gm;
  for (const match of text.matchAll(defRe)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (end <= start) continue;
    if (overlapsAny(protectedRanges, start, end) || overlapsAny(coveredRanges, start, end)) continue;
    events.push({ start, end });
  }
  return events;
}
