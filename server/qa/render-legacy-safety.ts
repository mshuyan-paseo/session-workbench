import { readablePlaceholderAlt, sanitizeLinkVisibleText, sanitizeVisiblePathTokens } from "../../shared/chat-image-strip.ts";

/**
 * R257 R145 compatibility shield (downgrade-only, NEVER discovery/promotion):
 *
 * The unified mdast recognizer in `shared/chat-image-strip.ts` is the sole authority for deciding
 * which images/links are real. Legacy adversarial syntaxes that mdast leaves inside raw HTML block
 * leaves or rejects due to nested-parentheses titles are still downgraded here to path-free text:
 *  - inline `![alt](dest "title")` and residual reference-style `![alt][ref]` / `![alt][]` images;
 *  - local raster links with balanced nested labels, balanced paren/angle destinations, escapes,
 *    and any of the three CommonMark titles (including nested-paren titles);
 *  - local `file:///` autolinks;
 *  - strict CommonMark §4.7 reference definitions on every non-protected full line (ordinary
 *    Markdown paragraphs and raw HTML blocks alike) that mdast did not already remove.
 *
 * R257 r3 / R2-B3+B6+B7+SUG-02:
 *  - protection is decided by whether the match START index falls inside a protected range, so a
 *    tiny inline-code backtick span inside alt/label can never disable downgrade of the whole
 *    residual image/link/autolink;
 *  - a residual local link whose balanced label itself contains residual image syntax is downgraded
 *    to a readable plain-text placeholder (`[图片：alt]`) — never to raw `![…](…)` or paths.
 * This shield never yields image blocks, strip candidates, gallery items, or trusted paths, and it
 * skips protected code/math ranges plus already-covered AST occurrence ranges.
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

export interface LegacySafetyAutolinkEvent {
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

/** R257 r3 / R2-B7: path-free placeholder text for a residual image nested inside a link label. */
function legacyImagePlaceholder(altRaw: string): string {
  const clean = readablePlaceholderAlt(sanitizeVisiblePathTokens(altRaw));
  return `[图片：${clean.length > 0 ? clean : "未提供说明"}]`;
}

/** Balanced CommonMark label bracket scanner: supports nested `[...]`, escapes and inline code spans. */
function findBalancedBracketEnd(text: string, openIndex: number): number {
  if (text[openIndex] !== "[") return -1;
  let j = openIndex + 1;
  let depth = 1;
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
    else if (ch === "]") { depth -= 1; if (depth === 0) return j; }
    j += 1;
  }
  return -1;
}

/**
 * Balanced CommonMark inline tail after `](`: angle `<...>` or bare destination with balanced
 * parentheses and backslash escapes (incl. `a\ b.png`), optional `"..."` / `'...'` / `(...)`
 * title (paren titles may nest), trailing whitespace, closing `)`.
 */
function parseInlineDestinationAndTitle(text: string, openParenIndex: number): { end: number; destination: string } | null {
  if (text[openParenIndex] !== "(") return null;
  let k = openParenIndex + 1;
  const len = text.length;
  while (k < len && /\s/.test(text[k]!)) k += 1;
  if (k >= len) return null;
  let destination = "";
  if (text[k] === "<") {
    k += 1;
    const start = k;
    while (k < len) {
      const ch = text[k]!;
      if (ch === "\\" && k + 1 < len) { k += 2; continue; }
      if (ch === ">") break;
      if (ch === "<" || ch === "\n" || ch === "\r") return null;
      k += 1;
    }
    if (text[k] !== ">") return null;
    destination = text.slice(start, k);
    k += 1;
  } else {
    const start = k;
    let depth = 0;
    while (k < len) {
      const ch = text[k]!;
      if (ch === "\\" && k + 1 < len) { k += 2; continue; }
      if (ch === "(") { depth += 1; k += 1; continue; }
      if (ch === ")") { if (depth === 0) break; depth -= 1; k += 1; continue; }
      if (/\s/.test(ch)) break;
      if (ch === "<") return null;
      k += 1;
    }
    if (depth !== 0) return null;
    destination = text.slice(start, k);
  }
  if (destination.length === 0) return null;
  let hadSpace = false;
  while (k < len && /\s/.test(text[k]!)) { hadSpace = true; k += 1; }
  if (k < len && text[k] !== ")") {
    if (!hadSpace) return null;
    const opener = text[k]!;
    if (opener === "\"" || opener === "'") {
      k += 1;
      let closed = false;
      while (k < len) {
        const ch = text[k]!;
        if (ch === "\\" && k + 1 < len) { k += 2; continue; }
        if (ch === opener) { k += 1; closed = true; break; }
        k += 1;
      }
      if (!closed) return null;
    } else if (opener === "(") {
      k += 1;
      let depth = 1;
      while (k < len) {
        const ch = text[k]!;
        if (ch === "\\" && k + 1 < len) { k += 2; continue; }
        if (ch === "(") depth += 1;
        else if (ch === ")") {
          depth -= 1;
          if (depth === 0) { k += 1; break; }
        }
        k += 1;
      }
      if (depth !== 0) return null;
    } else {
      return null;
    }
    while (k < len && /\s/.test(text[k]!)) k += 1;
  }
  if (text[k] !== ")") return null;
  return { end: k + 1, destination };
}

/** Inline `![alt](dest title)` or residual reference-style `![alt][ref]` / `![alt][]` downgrade scanner. */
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
    const labelEnd = findBalancedBracketEnd(text, i + 1);
    if (labelEnd < 0) { i += 2; continue; }
    const alt = text.slice(i + 2, labelEnd);
    let k = labelEnd + 1;
    if (text[k] === "[") {
      // R1-S1: full/collapsed reference-style image inside a raw HTML block.
      const refEnd = findBalancedBracketEnd(text, k);
      if (refEnd < 0) { i += 2; continue; }
      const matchEnd = refEnd + 1;
      i = matchEnd;
      // R257 r3 / R2-B6+SUG-02: start-index protection only; a backtick span inside alt must not
      // disable downgrade of the reference-style image.
      if (isProtectedIndex(protectedRanges, matchStart)) continue;
      if (isProtectedIndex(coveredRanges, matchStart)) continue;
      events.push({ start: matchStart, end: matchEnd, alt });
      continue;
    }
    if (text[k] !== "(") { i += 2; continue; }
    const tail = parseInlineDestinationAndTitle(text, k);
    if (!tail) { i += 2; continue; }
    const matchEnd = tail.end;
    i = matchEnd;
    if (isProtectedIndex(protectedRanges, matchStart)) continue;
    if (isProtectedIndex(coveredRanges, matchStart)) continue;
    events.push({ start: matchStart, end: matchEnd, alt });
  }
  return events;
}

/** R257 r3 / R2-B7: replace residual image syntax inside a link label with safe placeholders. */
function sanitizeResidualLinkLabel(
  text: string,
  labelStart: number,
  labelEnd: number,
  _protectedRanges: readonly Range[],
  _coveredRanges: readonly Range[],
): string {
  const rawLabel = text.slice(labelStart, labelEnd);
  let replaced = "";
  let cursor = 0;
  // The outer link is being downgraded to plain text, so every residual image form inside its label
  // (including one wrapped in backticks) must become a placeholder rather than survive as raw `![`.
  for (const image of scanLegacyResidualMarkdownImages(rawLabel, [], [])) {
    replaced += rawLabel.slice(cursor, image.start);
    replaced += legacyImagePlaceholder(image.alt);
    cursor = image.end;
  }
  replaced += rawLabel.slice(cursor);
  // Residual link labels become plain readable text: inline-code backticks are stripped so no raw
  // Markdown/image/link syntax survives after the outer `[label](dest)` has been downgraded.
  return sanitizeLinkVisibleText(replaced.replace(/`/g, " "));
}

/** Balanced residual local raster links inside raw HTML blocks: downgrade to readable label only. */
export function scanLegacyResidualLocalLinks(
  text: string,
  protectedRanges: readonly Range[],
  coveredRanges: readonly Range[],
  isLocalRasterPath: (path: string) => boolean,
  decodeLocal: (dest: string) => { ok: true; path: string } | { ok: false },
): LegacySafetyLinkEvent[] {
  const events: LegacySafetyLinkEvent[] = [];
  if (typeof text !== "string" || text.length < 4) return events;
  let i = 0;
  while (i < text.length - 1) {
    if (isProtectedIndex(protectedRanges, i)) { i += 1; continue; }
    if (text[i] !== "[" || (i > 0 && text[i - 1] === "!") || isEscapedAt(text, i)) { i += 1; continue; }
    const labelEnd = findBalancedBracketEnd(text, i);
    if (labelEnd < 0) { i += 1; continue; }
    const k = labelEnd + 1;
    if (text[k] !== "(") { i += 1; continue; }
    const tail = parseInlineDestinationAndTitle(text, k);
    if (!tail) { i += 1; continue; }
    const start = i;
    const end = tail.end;
    i = end;
    if (isProtectedIndex(protectedRanges, start)) continue;
    if (isProtectedIndex(coveredRanges, start)) continue;
    const decoded = decodeLocal(tail.destination);
    if (!decoded.ok || !isLocalRasterPath(decoded.path)) continue;
    events.push({ start, end, label: sanitizeResidualLinkLabel(text, start + 1, labelEnd, protectedRanges, coveredRanges) });
  }
  return events;
}

/** Local `file:///…` autolinks outside protected/covered ranges: downgrade to a path-free label. */
export function scanLegacyResidualAutolinks(
  text: string,
  protectedRanges: readonly Range[],
  coveredRanges: readonly Range[],
): LegacySafetyAutolinkEvent[] {
  const events: LegacySafetyAutolinkEvent[] = [];
  if (typeof text !== "string" || text.length < 10) return events;
  const autolinkRe = /<file:\/\/\/[^<>\s]+>/gi;
  for (const match of text.matchAll(autolinkRe)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (isProtectedIndex(protectedRanges, start)) continue;
    if (isProtectedIndex(coveredRanges, start)) continue;
    const url = match[0].slice(1, -1);
    const safe = sanitizeLinkVisibleText(url);
    events.push({ start, end, label: safe.length > 0 ? safe : "图片" });
  }
  return events;
}

/**
 * Strict CommonMark §4.7 link reference definition line (after up to 3 leading spaces):
 * `[label]:` + single destination token (`<...>` or bare balanced token) + optional valid title
 * (`"..."` / `'...'` / balanced `(...)`) + only trailing spaces/tabs. Any trailing prose makes it
 * ordinary text, so it is never deleted.
 */
export function isStrictCommonMarkDefinitionLine(line: string): boolean {
  if (typeof line !== "string" || line.length < 4) return false;
  let i = 0;
  let leadingSpaces = 0;
  while (i < line.length && line[i] === " " && leadingSpaces < 3) { i += 1; leadingSpaces += 1; }
  if (line[i] !== "[") return false;
  i += 1;
  const labelStart = i;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\" && i + 1 < line.length) { i += 2; continue; }
    if (ch === "[") return false;
    if (ch === "]") break;
    i += 1;
  }
  if (line[i] !== "]") return false;
  const label = line.slice(labelStart, i);
  if (label.length === 0 || label.length > 999 || label.trim().length === 0) return false;
  i += 1;
  if (line[i] !== ":") return false;
  i += 1;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  if (i >= line.length) return false;
  if (line[i] === "<") {
    i += 1;
    const start = i;
    while (i < line.length) {
      const ch = line[i]!;
      if (ch === "\\" && i + 1 < line.length) { i += 2; continue; }
      if (ch === ">") break;
      if (ch === "<") return false;
      i += 1;
    }
    if (line[i] !== ">" || i === start) return false;
    i += 1;
  } else {
    const start = i;
    let depth = 0;
    while (i < line.length) {
      const ch = line[i]!;
      if (ch === "\\" && i + 1 < line.length) { i += 2; continue; }
      if (ch === "(") { depth += 1; i += 1; continue; }
      if (ch === ")") {
        if (depth === 0) return false;
        depth -= 1;
        i += 1;
        continue;
      }
      if (ch === " " || ch === "\t") break;
      if (ch === "<" || ch === ">") return false;
      i += 1;
    }
    if (i === start || depth !== 0) return false;
  }
  let hadSpace = false;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) { hadSpace = true; i += 1; }
  if (i >= line.length) return true;
  if (!hadSpace) return false;
  const opener = line[i]!;
  if (opener === "\"" || opener === "'") {
    i += 1;
    let closed = false;
    while (i < line.length) {
      const ch = line[i]!;
      if (ch === "\\" && i + 1 < line.length) { i += 2; continue; }
      if (ch === opener) { i += 1; closed = true; break; }
      i += 1;
    }
    if (!closed) return false;
  } else if (opener === "(") {
    i += 1;
    let depth = 1;
    while (i < line.length) {
      const ch = line[i]!;
      if (ch === "\\" && i + 1 < line.length) { i += 2; continue; }
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) { i += 1; break; }
      }
      i += 1;
    }
    if (depth !== 0) return false;
  } else {
    return false;
  }
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  return i === line.length;
}

/**
 * R257 r3 / R2-B3 + r4 / R3-B3: residual definitions are removed only when the line is a strictly
 * valid CommonMark §4.7 definition AND:
 *  - inside a raw HTML block range (`htmlRanges`: any such full line), OR
 *  - inside an ordinary mdast paragraph at its block-start line, or on a consecutive leading line
 *    whose every preceding paragraph line was also a strictly valid definition that was removed.
 * CommonMark §4.7: a link reference definition can NEVER interrupt a paragraph. Continuation
 * lines such as `前文\n[good]: C:/secret/good.png "title"\n后文` are ordinary paragraph text and are
 * preserved byte-for-byte. Lines already removed by mdast (`coveredRanges`) and protected code/math
 * lines are skipped. When `paragraphRanges` is omitted (legacy direct callers), the old all-lines
 * behavior is retained for backward compatibility; render.ts always passes mdast paragraph ranges.
 */
export function scanLegacyResidualDefinitions(
  text: string,
  protectedRanges: readonly Range[],
  coveredRanges: readonly Range[],
  htmlRanges?: readonly Range[],
  paragraphRanges?: readonly Range[],
): LegacySafetyDefinitionEvent[] {
  const events: LegacySafetyDefinitionEvent[] = [];
  if (typeof text !== "string" || text.length < 5) return events;
  const useParagraphRules = Array.isArray(htmlRanges) && Array.isArray(paragraphRanges);
  const paragraphStillOnlyDefinitions = new Map<string, boolean>();
  const markParagraphPreserved = (lineStart: number, lineEnd: number): void => {
    if (!useParagraphRules) return;
    const paragraph = paragraphRanges!.find(range =>
      (range.start <= lineStart && lineStart < range.end) ||
      (lineStart < range.start && range.start < lineEnd && lineEnd <= range.end));
    if (!paragraph) return;
    paragraphStillOnlyDefinitions.set(`${paragraph.start}:${paragraph.end}`, false);
  };
  let pos = 0;
  while (pos <= text.length) {
    let lineEnd = pos;
    while (lineEnd < text.length && text[lineEnd] !== "\n" && text[lineEnd] !== "\r") lineEnd += 1;
    if (lineEnd > pos) {
      if (overlapsAny(protectedRanges, pos, lineEnd) || overlapsAny(coveredRanges, pos, lineEnd)) {
        markParagraphPreserved(pos, lineEnd);
      } else if (useParagraphRules) {
        const insideRawHtml = htmlRanges!.some(range => pos >= range.start && pos < range.end);
        if (insideRawHtml) {
          if (isStrictCommonMarkDefinitionLine(text.slice(pos, lineEnd))) events.push({ start: pos, end: lineEnd });
        } else {
          const paragraph = paragraphRanges!.find(range =>
            (range.start <= pos && pos < range.end) ||
            (pos < range.start && range.start < lineEnd && lineEnd <= range.end));
          if (paragraph) {
            const key = `${paragraph.start}:${paragraph.end}`;
            let stillOnlyDefinitions = paragraphStillOnlyDefinitions.get(key);
            if (stillOnlyDefinitions === undefined) {
              stillOnlyDefinitions = true;
              paragraphStillOnlyDefinitions.set(key, true);
            }
            if (stillOnlyDefinitions) {
              // Container first lines (`> [g3]: …`, `- [g3]: …`) start the paragraph after the marker.
              const contentStart = paragraph.start <= pos && pos < paragraph.end ? pos : paragraph.start;
              if (isStrictCommonMarkDefinitionLine(text.slice(contentStart, lineEnd))) {
                events.push({ start: pos, end: lineEnd });
              } else {
                paragraphStillOnlyDefinitions.set(key, false);
              }
            }
          }
        }
      } else if (isStrictCommonMarkDefinitionLine(text.slice(pos, lineEnd))) {
        events.push({ start: pos, end: lineEnd });
      }
    }
    if (lineEnd >= text.length) break;
    pos = lineEnd;
    if (text[pos] === "\r" && text[pos + 1] === "\n") pos += 2;
    else pos += 1;
  }
  return events;
}
