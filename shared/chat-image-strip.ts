import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { mathFromMarkdown } from "mdast-util-math";
import { gfmTable } from "micromark-extension-gfm-table";
import { math } from "micromark-extension-math";
import { decodeWorkspaceLocalImageDestination, isLocalRasterPath, localImageDedupeKey } from "./local-image-reference.ts";

/**
 * R208 (R1-MF-02 redesign): ONE shared CommonMark/GFM/math AST recognizer used by both the
 * client layout and the authoritative server re-scan. No handwritten Markdown/HTML/code/math
 * regexes. We only read `image` nodes and `imageReference` nodes that resolve to a parsed
 * `definition`; code/inlineCode/html/math/inlineMath are parser-owned opaque nodes and are
 * never image nodes. Raw HTML is deliberately NOT normalized into Markdown (private host
 * implementation, not replicated): `<img>`/block HTML is conservatively ignored.
 *
 * Parser versions are pinned exact in dependencies. Core three match installed Paseo 0.22.4:
 * mdast-util-from-markdown 2.0.3, mdast-util-gfm-table 2.0.0, micromark-extension-gfm-table 2.1.2.
 * Paseo 0.22.4 has no published math package dependency; canonical mdast/micromark math v3
 * (mdast-util-math 3.0.0 + micromark-extension-math 3.1.0) makes `$…$`/`$$…$$` real math nodes.
 *
 * Pure metadata discovery only: never returns rewritten Markdown, never touches QA extraction.
 * Dedupe key folds separators/case for this strip only (R1-S-01); shared decoding is untouched.
 */
export const CHAT_IMAGE_STRIP_MAX_VISIBLE = 8;
export const CHAT_IMAGE_STRIP_MAX_INDEX = CHAT_IMAGE_STRIP_MAX_VISIBLE - 1;
export const CHAT_IMAGE_STRIP_MAX_TRACKED = 64;
export const CHAT_IMAGE_STRIP_ALT_MAX_CODE_POINTS = 120;
/** R256 / REQ-124: hard bound for the assistant whole-message gallery candidates (server session cap is 200). */
export const CHAT_GALLERY_ASSISTANT_MAX_TRACKED = 200;

export interface ChatStripImageCandidate {
  readonly index: number;
  /** Decoded, normalized local path (decoded EXACTLY ONCE here; server must not decode again). */
  readonly destination: string;
  /** R254 / REQ-122: true for a validated workspace-relative destination (server resolves only against agent cwd). */
  readonly relative: boolean;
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

/** R256 / REQ-124: one assistant-message gallery candidate (inline `![...]` and link `[...](local)`) in document order. */
export interface ChatGalleryAssistantCandidate extends ChatStripImageCandidate {
  /** Present only when this image is also a visible message-bottom link-strip candidate. */
  readonly stripIndex?: number;
}

export interface ChatGalleryAssistantExtraction {
  readonly items: readonly ChatGalleryAssistantCandidate[];
  readonly total: number;
  readonly countCapped: boolean;
}

export type ChatAssistantBlock =
  | { readonly kind: "markdown"; readonly text: string; readonly startOffset: number }
  | { readonly kind: "inline_image"; readonly galleryIndex: number; readonly alt: string; readonly fileName: string };

interface AstNode {
  type: string;
  url?: string | null;
  alt?: string | null;
  value?: string | null;
  identifier?: string | null;
  children?: readonly AstNode[];
  position?: { start?: { offset?: number | null }; end?: { offset?: number | null } } | null;
}

function cleanAlt(raw: string | null | undefined): string {
  // mdast already decodes escapes/entities in `alt`; only normalize whitespace and bound size.
  return Array.from((raw ?? "").replace(/\s+/g, " ").trim()).slice(0, CHAT_IMAGE_STRIP_ALT_MAX_CODE_POINTS).join("");
}

function safeVisiblePathBasename(token: string): string {
  let value = token.replace(/^file:\/\/\/?/i, "");
  value = value.replace(/[.,;:!?，。；：！？]+$/g, "");
  while (value.endsWith(")") && (value.match(/\)/g)?.length ?? 0) > (value.match(/\(/g)?.length ?? 0)) value = value.slice(0, -1);
  value = value.split(/[?#]/)[0] ?? value;
  let decoded = value;
  try { decoded = decodeURIComponent(value); } catch { /* keep literal token */ }
  const segments = decoded.split(/[\\/]+/).filter(seg => seg.length > 0 && seg !== "." && seg !== ".." && !/^[A-Za-z]:$/.test(seg));
  const last = segments[segments.length - 1] ?? "";
  return last.replace(/[\u0000-\u001f\u007f]/g, "").trim();
}

/**
 * R257 r6 / R5-B1: full-text cross-line math range scanner for the visible-path lexer. Recognizes
 * paired `$$…$$`, `$…$` (unescaped dollars), `\(…\)` and `\[…\]` across line breaks. Backslash-run
 * parity decides delimiters (odd run + bracket); an odd run escapes the next character (so `\$` is
 * literal). Dollar fences close on a matching unescaped run (1 or 2); slash delimiters pair on a
 * stack. Only PAIRED ranges are emitted (an unclosed opener is ordinary text, never fail-closed to
 * EOF, so a stray `$5` never shields a following real path). Math content is copied byte-for-byte by
 * `sanitizeVisiblePathTokens` and never enters any path rule.
 *
 * R257 r7 / R6-B2 three deterministic defenses: (1) skip whole backtick code spans so their `$`/`\(`/
 * `\[` never join pairing; (2) single `$` follows Pandoc/GitHub opening (next non-space, not a currency
 * amount prefix) / closing (prev non-space, next non-digit) rules and never crosses a blank line — `$$`,
 * `\(…\)`, `\[…\]` keep cross-line pairing; (3) a candidate single-`$` span whose interior contains a
 * clear NON-backslash bare local absolute path is never emitted as a math免洗 range (two ordinary `$`
 * bracketing a real path), and scanning resumes after the opening so a later genuine `$x+y$` still pairs.
 */
export function collectVisibleMathRanges(text: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const len = text.length;
  const slashStack: Array<{ closer: ")" | "]"; start: number }> = [];
  let i = 0;
  while (i < len) {
    const ch = text[i]!;
    if (ch === "`") {
      const skip = codeSpanEnd(text, i, len);
      if (skip > i) { i = skip; continue; }
      i += 1;
      continue;
    }
    if (ch === "\\") {
      let run = 1;
      while (i + run < len && text[i + run] === "\\") run += 1;
      const next = text[i + run];
      if (run % 2 === 1 && (next === "(" || next === "[" || next === ")" || next === "]")) {
        const delimStart = i + run - 1;
        if (next === "(" || next === "[") {
          slashStack.push({ closer: next === "(" ? ")" : "]", start: delimStart });
        } else {
          const top = slashStack[slashStack.length - 1];
          if (top && top.closer === next) {
            slashStack.pop();
            ranges.push({ start: top.start, end: i + run + 1 });
          }
        }
        i += run + 1;
        continue;
      }
      // Odd run escapes the next character (e.g. `\$`); even run is literal escaped backslashes.
      i += run + (run % 2 === 1 && i + run < len ? 1 : 0);
      continue;
    }
    if (ch === "$") {
      let run = 1;
      while (i + run < len && text[i + run] === "$") run += 1;
      if (run >= 2) {
        const closeEnd = findDisplayDollarClose(text, i + 2, len);
        if (closeEnd > 0) { ranges.push({ start: i, end: closeEnd }); i = closeEnd; continue; }
        i += run;
        continue;
      }
      const next = text[i + 1];
      if (next === undefined || /\s/.test(next)) { i += 1; continue; }
      if (/^\d+(?:[.,]\d+)?(?=\s|[^A-Za-z0-9\\^_+=<>*/-]|$)/.test(text.slice(i + 1))) { i += 1; continue; }
      const closeEnd = findSingleDollarClose(text, i + 1, len);
      if (closeEnd > 0) {
        if (!containsBareLocalAbsolutePath(text.slice(i + 1, closeEnd - 1))) {
          ranges.push({ start: i, end: closeEnd });
          i = closeEnd;
          continue;
        }
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return ranges.sort((a, b) => a.start - b.start);
}

/** R257 r7 / R6-B2: end of a backtick code span opening at `start` (run of n closed by an equal run), or -1. */
function codeSpanEnd(text: string, start: number, len: number): number {
  let n = 0;
  while (start + n < len && text[start + n] === "`") n += 1;
  let j = start + n;
  while (j < len) {
    if (text[j] === "`") {
      let r = 0;
      while (j + r < len && text[j + r] === "`") r += 1;
      if (r === n) return j + r;
      j += r;
      continue;
    }
    j += 1;
  }
  return -1;
}

/** R257 r7 / R6-B2: cross-line `$$` display close (skip escaped dollars and code spans). */
function findDisplayDollarClose(text: string, from: number, len: number): number {
  let j = from;
  while (j < len) {
    const cj = text[j]!;
    if (cj === "\\") {
      let r = 1;
      while (j + r < len && text[j + r] === "\\") r += 1;
      j += r + (r % 2 === 1 && j + r < len ? 1 : 0);
      continue;
    }
    if (cj === "`") {
      const skip = codeSpanEnd(text, j, len);
      if (skip > j) { j = skip; continue; }
      j += 1;
      continue;
    }
    if (cj === "$") {
      let r = 1;
      while (j + r < len && text[j + r] === "$") r += 1;
      if (r >= 2) return j + 2;
      j += r;
      continue;
    }
    j += 1;
  }
  return -1;
}

/** R257 r7 / R6-B2: single-`$` inline close (prev non-space, next non-digit, no blank line, skip code spans). */
function findSingleDollarClose(text: string, from: number, len: number): number {
  let j = from;
  while (j < len) {
    const cj = text[j]!;
    if (cj === "\n" || cj === "\r") {
      let k = j;
      if (text[k] === "\r" && text[k + 1] === "\n") k += 2; else k += 1;
      while (k < len && (text[k] === " " || text[k] === "\t")) k += 1;
      if (k < len && (text[k] === "\n" || text[k] === "\r")) return -1;
      j = k;
      continue;
    }
    if (cj === "\\") {
      let r = 1;
      while (j + r < len && text[j + r] === "\\") r += 1;
      j += r + (r % 2 === 1 && j + r < len ? 1 : 0);
      continue;
    }
    if (cj === "`") {
      const skip = codeSpanEnd(text, j, len);
      if (skip > j) { j = skip; continue; }
      j += 1;
      continue;
    }
    if (cj === "$") {
      let r = 1;
      while (j + r < len && text[j + r] === "$") r += 1;
      if (r === 1) {
        const prev = text[j - 1];
        const after = text[j + 1];
        if (prev !== undefined && !/\s/.test(prev) && (after === undefined || !/\d/.test(after))) return j + 1;
      }
      j += r;
      continue;
    }
    j += 1;
  }
  return -1;
}

/** R257 r7 / R6-B2: a candidate single-`$` interior contains a clear NON-backslash bare local absolute path. */
function containsBareLocalAbsolutePath(segment: string): boolean {
  if (/file:\/\//i.test(segment)) return true;
  if (/[A-Za-z]:[\\/]/.test(segment)) return true;
  if (/~\//.test(segment)) return true;
  for (let p = 0; p < segment.length; p += 1) {
    if (segment[p] !== "/") continue;
    if (!isPosixLeftBoundaryOk(segment, p)) continue;
    POSIX_TOKEN_RE.lastIndex = p;
    const m = POSIX_TOKEN_RE.exec(segment);
    if (m && m.index === p) return true;
  }
  return false;
}

function isInsideMathRanges(ranges: readonly { start: number; end: number }[], index: number): boolean {
  return ranges.some(r => index >= r.start && index < r.end);
}

function mathRangesOverlap(ranges: readonly { start: number; end: number }[], start: number, end: number): boolean {
  return ranges.some(r => start < r.end && end > r.start);
}

/** Slash-delimited math ranges of a raw label, shifted to absolute source offsets (label begins at labelStart). */
function labelSlashMathRanges(rawLabel: string, labelStart: number): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  for (const r of collectVisibleMathRanges(rawLabel)) {
    if (rawLabel[r.start] === "\\") out.push({ start: r.start + labelStart, end: r.end + labelStart });
  }
  return out;
}

/**
 * R257 r5 / R4-B1: mdast decodes CommonMark escapes in text/alt leaves. A real UNC path authored in
 * Markdown starts with a source `\\host\share…` pair, which mdast hands to us as a single `\host\…`;
 * feeding that to the sanitizer would make it indistinguishable from a LaTeX command chain. Restore
 * the SOURCE leading backslash width before sanitizing.
 *
 * R257 r7 / R6-B1: for any source run of `k >= 2` backslashes followed by `host\` (UNC/TeX form) outside
 * math, CommonMark unescapes it to `ceil(k/2)` leading backslashes. `k === 2` (true UNC `\\host\share`)
 * restores to 2 so `UNC_DOUBLE` cleans it; `k === 4` (serialized true UNC `\\\\host\\share`) already
 * unescapes to legal width 2 and cleans as-is; odd `k >= 3` (TeX line break `\\` + command `\alpha`, e.g.
 * `\\\alpha\beta\gamma` / `\\\\\alpha\beta\gamma`) and even `k >= 6` restore to the ORIGINAL source width
 * `k`, so the sanitizer's strict "only 2/4 is UNC" rule keeps them byte-for-byte. inlineCode/raw HTML
 * carry raw backslashes and source single-backslash LaTeX (`\alpha\beta\gamma`) is never touched.
 */
export function preserveSourceUncDoubleBackslash(rawSlice: string, unescapedText: string): string {
  if (typeof rawSlice !== "string" || typeof unescapedText !== "string" || unescapedText.length === 0) return unescapedText;
  if (!rawSlice.includes("\\\\")) return unescapedText;
  // R257 r6 / R5-B1: never touch math/inlineMath content. Skip source UNC pairs whose start falls in a
  // math range of rawSlice, and skip insertion points that fall in a math range of the output text.
  const rawMathRanges = collectVisibleMathRanges(rawSlice);
  const outMathRanges = collectVisibleMathRanges(unescapedText).map(r => ({ start: r.start, end: r.end }));
  const sourceUncRun = /(?<!\\)(\\{2,})([A-Za-z0-9._-]+)\\(?!\\)/g;
  let out = unescapedText;
  let searchFrom = 0;
  let match: RegExpExecArray | null;
  while ((match = sourceUncRun.exec(rawSlice)) !== null) {
    if (isInsideMathRanges(rawMathRanges, match.index)) continue;
    const k = match[1]!.length;
    const host = match[2]!;
    if (k === 4) continue;
    const unescapedWidth = Math.ceil(k / 2);
    const targetWidth = k === 2 ? 2 : k;
    const insert = targetWidth - unescapedWidth;
    if (insert <= 0) continue;
    const leading = "\\".repeat(unescapedWidth) + host + "\\";
    const at = out.indexOf(leading, searchFrom);
    if (at < 0) continue;
    if (at > 0 && out[at - 1] === "\\") {
      searchFrom = at + leading.length;
      continue;
    }
    if (isInsideMathRanges(outMathRanges, at)) {
      searchFrom = at + leading.length;
      continue;
    }
    out = out.slice(0, at) + "\\".repeat(insert) + out.slice(at);
    for (const r of outMathRanges) if (r.start > at) { r.start += insert; r.end += insert; }
    searchFrom = at + leading.length + insert;
  }
  return out;
}

/**
 * R257 r3 / R2-B1+B2: deterministic protocol-first single-pass lexer for visible path tokens.
 *
 * Priority (first match wins, whole token consumed once):
 *  1. Non-local URI schemes (`https:`, `http:`, `ftp:`, `ssh:`, `mailto:`, `tel:`, `urn:` …) are
 *     copied verbatim and never enter local drive/POSIX matching (so `https://` is not `httpbar`).
 *  2. `file://…` or `<file://…>` → safe basename (fallback `图片` when there is no basename).
 *  3. Windows drive path `C:\…` / `C:/…` with a strict left boundary outside `[A-Za-z0-9+._-]`
 *     (CJK, ASCII colon, full-width brackets may precede it).
 *  4. UNC path raw `\\server\share\…` or mdast-unescaped `\server\share\…` → safe basename.
 *  5. Home path `~/…` with the same left boundary; POSIX requires an absolute `/seg/seg…` form.
 *  6. POSIX absolute path with a left boundary outside `[A-Za-z0-9+._/-]` (a non-`://` colon is
 *     allowed so `路径:/home/…` is caught) and at least two path segments (never `a/b`, `TCP/IP`,
 *     `2026/12/30`).
 *
 * Angle brackets are NEVER stripped globally: plain `x < y > z` stays byte-for-byte; only a paired
 * `<…>` whose interior is a real local path/file token loses its wrapper and becomes the basename.
 */
const NON_LOCAL_URI_SCHEME_RE = /[A-Za-z][A-Za-z0-9+.-]*:/y;
const NON_AUTHORITY_URI_SCHEMES = new Set([
  "mailto", "tel", "urn", "sms", "xmpp", "sip", "sips", "geo", "news", "magnet", "about", "blob", "data", "cid", "mid",
]);
const FILE_URI_TOKEN_RE = /file:\/\/[^\s<>"'`\[\]，。；：！？（）【】、]+/iy;
const WINDOWS_DRIVE_TOKEN_RE = /[A-Za-z]:[\\/][^\s<>"'`\[\]，。；：！？（）【】、]*/y;
const UNC_DOUBLE_TOKEN_RE = /\\\\[A-Za-z0-9._-]+\\[^\s<>()[\]"'，。；：！？（）【】、]+/y;
const UNC_QUAD_TOKEN_RE = /\\\\\\\\[A-Za-z0-9._-]+\\[^\s<>()[\]"'，。；：！？（）【】、]+/y;
const UNC_SINGLE_TOKEN_RE = /\\[A-Za-z0-9._-]+\\[^\s<>()[\]"'，。；：！？（）【】、]+/y;
const HOME_TOKEN_RE = /~\/[^\s<>()[\]"'，。；：！？（）【】、]+/y;
const POSIX_TOKEN_RE = /\/+(?:[^\s<>()[\]"'，。；：！？（）【】、/]+\/)+[^\s<>()[\]"'，。；：！？（）【】、/]+/y;
const CHINESE_PUNCTUATION = "，。；：！？（）【】、";
/**
 * R257 r6 / R5-B2+B4: closed whitelist of real common file extensions (lowercase), replacing the broad
 * `/\.ext$/` heuristic so version-directory suffixes (`.v1`/`.v2`/`.v10`/`.beta`/`.old`/`.d`) are never
 * mistaken for a file extension. Only a final segment `<non-empty non-dot name>.<ext>` with `ext` in
 * this set keeps its basename; everything else becomes the neutral 「图片」 placeholder.
 */
const KNOWN_FILE_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif", "tif", "tiff", "heic", "heif", "psd",
  "md", "markdown", "txt", "pdf", "html", "htm", "css", "scss", "less", "json", "jsonc", "yaml", "yml",
  "xml", "csv", "tsv", "toml", "ini", "cfg", "conf", "env", "log", "sql", "graphql",
  "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rb", "php", "go", "rs", "java", "kt", "swift",
  "c", "cc", "cpp", "h", "hpp", "cs", "sh", "bash", "zsh", "ps1", "bat", "cmd",
  "doc", "docx", "xls", "xlsx", "ppt", "pptx", "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar",
  "mp4", "webm", "mov", "mkv", "mp3", "wav", "ogg", "flac", "m4a", "exe", "dll", "dmg", "pkg", "deb", "rpm", "apk", "ipa",
]);

function hasKnownFileExtension(segment: string): boolean {
  const dot = segment.lastIndexOf(".");
  if (dot <= 0 || dot === segment.length - 1) return false;
  const name = segment.slice(0, dot);
  if (name.length === 0 || name === "." || name === "..") return false;
  return KNOWN_FILE_EXTENSIONS.has(segment.slice(dot + 1).toLowerCase());
}

/** R257 r6 / R5-B3: only core coordinating conjunctions block spaced continuation (no stopword table). */
const CORE_CONJUNCTIONS = new Set(["and", "or", "but"]);
function isCoreConjunction(word: string): boolean {
  return CORE_CONJUNCTIONS.has(word.toLowerCase());
}

/** R257 r6 / R5-B4: TitleCase directory continuation (DoS cap 32 words); uppercase function words stop. */
const TITLE_CASE_DIRECTORY_WORD_RE = /^[A-Z][A-Za-z0-9._-]*$/;
const TITLE_CASE_STOP_WORDS = new Set(["AND", "OR", "BUT", "IS", "ARE", "WAS", "WERE", "HERE", "THERE"]);
const SPACED_DIRECTORY_WORD_LIMIT = 32;

function isUriTerminator(ch: string): boolean {
  return /\s/.test(ch) || ch === "<" || ch === ">" || ch === "\"" || ch === "'" || ch === "`" || ch === "]" || ch === ")" || CHINESE_PUNCTUATION.includes(ch);
}

function isDriveLeftBoundaryOk(text: string, index: number): boolean {
  if (index <= 0) return true;
  return !/[A-Za-z0-9+._-]/.test(text[index - 1]!);
}

function isHomeLeftBoundaryOk(text: string, index: number): boolean {
  if (index <= 0) return true;
  return !/[A-Za-z0-9+._-]/.test(text[index - 1]!);
}

function isPosixLeftBoundaryOk(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text[index - 1]!;
  // A colon is normally a valid left neighbour (`路径:/home/…`), except as part of a `://` scheme.
  if (prev === ":") return text[index + 1] !== "/";
  return !/[A-Za-z0-9+._/-]/.test(prev);
}

/** Length of a non-local URI starting at `index`, or 0 when no non-local URI starts there. */
function matchNonLocalUriLength(text: string, index: number): number {
  NON_LOCAL_URI_SCHEME_RE.lastIndex = index;
  const match = NON_LOCAL_URI_SCHEME_RE.exec(text);
  if (!match || match.index !== index) return 0;
  const rawScheme = match[0].slice(0, -1);
  if (rawScheme.length < 2) return 0; // single letters are Windows drive prefixes, not URI schemes
  const scheme = rawScheme.toLowerCase();
  if (scheme === "file") return 0; // file:// is handled by the local file-URI rule
  const afterScheme = index + match[0].length;
  const hasAuthority = text.startsWith("//", afterScheme);
  if (!hasAuthority && !NON_AUTHORITY_URI_SCHEMES.has(scheme)) return 0;
  let end = afterScheme;
  while (end < text.length && !isUriTerminator(text[end]!)) end += 1;
  if (hasAuthority ? end <= afterScheme + 2 : end <= afterScheme) return 0;
  return end - index;
}

function isSpacedPathStopChar(ch: string): boolean {
  if (/\s/.test(ch)) return true;
  if (ch === "<" || ch === ">" || ch === "\"" || ch === "'" || ch === "`") return true;
  if (ch === "[" || ch === "]" || ch === "(" || ch === ")" || ch === "{" || ch === "}") return true;
  if (ch === "," || ch === "." || ch === ";" || ch === ":" || ch === "!" || ch === "?" || ch === "|") return true;
  return CHINESE_PUNCTUATION.includes(ch);
}

/** Inside an already-accepted path segment dots belong to filenames/extensions (a.png, a.tar.gz). */
function isSpacedPathSegmentStopChar(ch: string): boolean {
  return ch !== "." && isSpacedPathStopChar(ch);
}

/** Does a new absolute path start at `index`? Used to stop spaced-directory continuation. */
function startsNewAbsolutePath(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) return false;
  const ch = text[index]!;
  if (ch === "/") return true;
  if (ch === "~" && text[index + 1] === "/") return true;
  if (ch === "\\" && text[index + 1] === "\\") return true;
  if (/^[A-Za-z]:[\\/]/.test(text.slice(index, index + 3))) return true;
  if (/^file:\/\//i.test(text.slice(index, index + 7))) return true;
  return false;
}

const ASCII_PATH_WORD_CHAR_RE = /[A-Za-z0-9._-]/;

/**
 * R257 r8 / R7-B1: a dot INSIDE a directory/file segment (prev AND next both `[A-Za-z0-9_-]`, e.g.
 * `Project.v2`, `Release 1.2`, `Notes.md`, `v1.2.3`) is a path character, not a sentence stop. A
 * sentence-final dot (followed by whitespace/newline/EOF/punctuation/slash/another dot) or a leading
 * dot is NOT interior and still terminates the scan, so prose after a sentence period is never swallowed.
 */
function isInteriorSegmentDot(text: string, q: number): boolean {
  if (text[q] !== ".") return false;
  const prev = q > 0 ? text[q - 1]! : "";
  const next = q + 1 < text.length ? text[q + 1]! : "";
  return /[A-Za-z0-9_-]/.test(prev) && /[A-Za-z0-9_-]/.test(next);
}

function isArchSuffixAt(text: string, index: number): number {
  const match = /^\((?:x86|x64|arm64)\)/i.exec(text.slice(index));
  return match ? match[0].length : 0;
}

/**
 * R257 r6 / R5-B3 Rule B: after a local path prefix matched up to a space, accept space-connected
 * directory words that lead to a real path separator. Windows drive paths use "mixed" (both `\` and
 * `/`); POSIX/home use "slash" (only `/`); UNC uses "backslash" (only `\`). A forward slash is a real
 * separator ONLY when the segment right after it ends with a known file extension OR a further
 * separator follows in the same path (structural rule — no fragile slash-phrase table, so `a/b`,
 * `and/or`, `either/or`, `yes/no`, `TCP/IP`, `read/write` are all rejected automatically). Never
 * crosses a newline/punctuation (only `(x86)`/`(x64)`/`(arm64)` arch suffixes)/new absolute path/
 * non-local URI/core conjunction (and/or/but). Returns index just after the accepted separator, or -1.
 */
function scanSpacedPathContinuation(text: string, spaceStart: number, sepStyle: "backslash" | "slash" | "mixed"): number {
  const len = text.length;
  let q = spaceStart;
  while (q < len && (text[q] === " " || text[q] === "\t")) q += 1;
  if (q >= len || text[q] === "\n" || text[q] === "\r") return -1;
  if (startsNewAbsolutePath(text, q) || matchNonLocalUriLength(text, q) > 0) return -1;
  let wordStart = q;
  while (q < len) {
    const ch = text[q]!;
    if (ch === "\n" || ch === "\r") return -1;
    if (ch === "\\" || ch === "/") {
      const left = text.slice(wordStart, q);
      if (left.length === 0 || isCoreConjunction(left)) return -1;
      if (ch === "\\") {
        if (sepStyle === "slash") return -1;
        return q + 1;
      }
      if (sepStyle === "backslash") return -1;
      let rightEnd = q + 1;
      while (rightEnd < len && ASCII_PATH_WORD_CHAR_RE.test(text[rightEnd]!)) rightEnd += 1;
      if (hasKnownFileExtension(text.slice(q + 1, rightEnd))) return q + 1;
      if (hasFurtherPathSeparator(text, q + 1, sepStyle)) return q + 1;
      return -1;
    }
    if (ch === " " || ch === "\t") {
      const word = text.slice(wordStart, q);
      if (word.length === 0 || isCoreConjunction(word)) return -1;
      let n = q;
      while (n < len && (text[n] === " " || text[n] === "\t")) n += 1;
      if (n >= len || text[n] === "\n" || text[n] === "\r") return -1;
      if (startsNewAbsolutePath(text, n) || matchNonLocalUriLength(text, n) > 0) return -1;
      q = n;
      wordStart = q;
      continue;
    }
    if (ch === "(") {
      const archLen = isArchSuffixAt(text, q);
      if (archLen <= 0) return -1;
      q += archLen;
      continue;
    }
    // R257 r8 / R7-B1: allow an interior segment dot (Project.v2/Notes.md/1.2) to keep scanning toward
    // the real separator; a sentence-final dot still stops immediately (never cross-sentence).
    if (ch === ".") {
      if (isInteriorSegmentDot(text, q)) { q += 1; continue; }
      return -1;
    }
    if (!ASCII_PATH_WORD_CHAR_RE.test(ch) || isSpacedPathStopChar(ch)) return -1;
    q += 1;
  }
  return -1;
}

/**
 * R257 r6 / R5-B3 structural slash condition 2: from `from` (the segment right after a `/`), is there
 * a further acceptable path separator ahead in the same spaced path? Linear word scan with the same
 * conjunction/newline/punctuation/new-path/URI guards as the continuation scanner.
 */
function hasFurtherPathSeparator(text: string, from: number, sepStyle: "backslash" | "slash" | "mixed"): boolean {
  const len = text.length;
  let q = from;
  let wordStart = q;
  while (q < len) {
    const ch = text[q]!;
    if (ch === "\n" || ch === "\r") return false;
    if (ch === "\\" || ch === "/") {
      const left = text.slice(wordStart, q);
      if (left.length === 0 || isCoreConjunction(left)) return false;
      if (ch === "\\" && sepStyle === "slash") return false;
      if (ch === "/" && sepStyle === "backslash") return false;
      return true;
    }
    if (ch === " " || ch === "\t") {
      const word = text.slice(wordStart, q);
      if (word.length === 0 || isCoreConjunction(word)) return false;
      let n = q;
      while (n < len && (text[n] === " " || text[n] === "\t")) n += 1;
      if (n >= len || text[n] === "\n" || text[n] === "\r") return false;
      if (startsNewAbsolutePath(text, n) || matchNonLocalUriLength(text, n) > 0) return false;
      q = n;
      wordStart = q;
      continue;
    }
    if (ch === "(") {
      const archLen = isArchSuffixAt(text, q);
      if (archLen <= 0) return false;
      q += archLen;
      continue;
    }
    // R257 r8 / R7-B1: interior segment dots keep the structural slash lookahead scanning.
    if (ch === ".") {
      if (isInteriorSegmentDot(text, q)) { q += 1; continue; }
      return false;
    }
    if (!ASCII_PATH_WORD_CHAR_RE.test(ch) || isSpacedPathStopChar(ch)) return false;
    q += 1;
  }
  return false;
}

/**
 * R257 r6 / R5-B4 Rule D (replaces R5 fixed 3-word cap + finite stopword table): after a pure directory
 * path (no further separator, final segment without a known file extension), consume spaced TitleCase
 * directory continuation words ONLY when the final segment itself starts with an uppercase ASCII letter
 * (`Program`, `Private`, `My`, `One`). No 3-word cap (DoS cap 32 words); a lowercase-starting final
 * segment (`docs`, `docs.v2`) consumes ZERO words. Each continuation word must match
 * `/^[A-Z][A-Za-z0-9._-]*$/` (or an `(x86)`/`(x64)`/`(arm64)` arch suffix) and not be a core uppercase
 * function word (AND/OR/BUT/IS/ARE/WAS/WERE/HERE/THERE). Any lowercase-starting word, CJK, punctuation,
 * newline, new absolute path, non-local URI or EOF stops immediately.
 */
function scanSpacedDirectoryTail(text: string, spaceStart: number, lastSegment: string): number {
  if (!/^[A-Z]/.test(lastSegment)) return -1;
  const len = text.length;
  let p = spaceStart;
  let end = spaceStart;
  let consumed = 0;
  while (consumed < SPACED_DIRECTORY_WORD_LIMIT) {
    let q = p;
    while (q < len && (text[q] === " " || text[q] === "\t")) q += 1;
    if (q >= len || text[q] === "\n" || text[q] === "\r") break;
    if (startsNewAbsolutePath(text, q) || matchNonLocalUriLength(text, q) > 0) break;
    let wordEnd = q;
    const archLen = isArchSuffixAt(text, q);
    if (archLen > 0) {
      wordEnd = q + archLen;
      if (wordEnd < len && !/\s/.test(text[wordEnd]!)) break;
    } else {
      // R257 r8 / R7-B1: a TitleCase directory word may contain interior dots (Backups.v2/Project.json)
      // but a sentence-final dot ends the word (the dot stays prose, never cross-sentence).
      while (wordEnd < len) {
        const c = text[wordEnd]!;
        if (c === ".") {
          if (isInteriorSegmentDot(text, wordEnd)) { wordEnd += 1; continue; }
          break;
        }
        if (!ASCII_PATH_WORD_CHAR_RE.test(c)) break;
        wordEnd += 1;
      }
      if (wordEnd === q) break;
      const word = text.slice(q, wordEnd);
      if (!TITLE_CASE_DIRECTORY_WORD_RE.test(word) || TITLE_CASE_STOP_WORDS.has(word)) break;
      if (wordEnd < len && text[wordEnd] === ".") {
        // Consume this word up to (not including) the sentence-final dot, then stop continuation.
        end = wordEnd;
        consumed += 1;
        break;
      }
      if (wordEnd < len && !/\s/.test(text[wordEnd]!)) break;
    }
    end = wordEnd;
    consumed += 1;
    p = wordEnd;
  }
  return consumed > 0 ? end : -1;
}

function tokenEndsWithSafeFileExtension(text: string, tokenStart: number, end: number): boolean {
  const safe = safeVisiblePathBasename(text.slice(tokenStart, end));
  return safe.length > 0 && hasKnownFileExtension(safe);
}

/**
 * R257 r6 / R5-B2+B3+B4 unified spaced local path extension (zero-heuristic structural rules):
 *  A. an already-extended file token (known extension) stops immediately (never swallows prose/and/or/paths);
 *  B. separator directory continuation (mixed for drive, slash for POSIX/home, backslash for UNC)
 *     consumes following path segments until a known file extension;
 *  D. a pure spaced directory consumes TitleCase continuation words (32-word DoS cap) only when the
 *     final segment is TitleCase, then stops. R5 bare-write Rule C is removed: without angle brackets
 *     or a further separator we NEVER glue a spaced pseudo-filename (`config.yaml`/`secret.png`).
 */
function extendSpacedLocalPathEnd(text: string, tokenStart: number, initialEnd: number, sepStyle: "backslash" | "slash" | "mixed"): { end: number; forceDirectoryPlaceholder: boolean } {
  let end = initialEnd;
  if (tokenEndsWithSafeFileExtension(text, tokenStart, end)) return { end, forceDirectoryPlaceholder: false };
  const len = text.length;
  while (end < len && (text[end] === " " || text[end] === "\t")) {
    const spaceStart = end;
    const afterSeparator = scanSpacedPathContinuation(text, spaceStart, sepStyle);
    if (afterSeparator > end) {
      end = afterSeparator;
      while (end < len) {
        const ch = text[end]!;
        if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || isSpacedPathSegmentStopChar(ch)) break;
        end += 1;
      }
      if (tokenEndsWithSafeFileExtension(text, tokenStart, end)) return { end, forceDirectoryPlaceholder: false };
      continue;
    }
    const lastSegment = safeVisiblePathBasename(text.slice(tokenStart, end));
    const directoryTailEnd = scanSpacedDirectoryTail(text, spaceStart, lastSegment);
    // R257 r7 / R6-B3: TitleCase pure-directory consumption forces the neutral placeholder; the consumed
    // spaced words are directory names, never a file basename (even if the last word looks like a file).
    if (directoryTailEnd > end) return { end: directoryTailEnd, forceDirectoryPlaceholder: true };
    break;
  }
  return { end, forceDirectoryPlaceholder: false };
}

function isEscapedByBackslashes(text: string, index: number, lineStart: number): boolean {
  let run = 0;
  for (let k = index - 1; k >= lineStart && text[k] === "\\"; k -= 1) run += 1;
  return run % 2 === 1;
}

/** R4-B1: inside `\(...\)` / `\[...\]` math context on the same line? */
function isInsideSlashMathOnLine(text: string, index: number, lineStart: number, lineEnd: number): boolean {
  const stack: Array<{ closer: ")" | "]"; start: number }> = [];
  let k = lineStart;
  while (k < lineEnd) {
    if (text[k] !== "\\") { k += 1; continue; }
    let run = 1;
    while (k + run < lineEnd && text[k + run] === "\\") run += 1;
    if (run % 2 === 1 && k + run < lineEnd) {
      const next = text[k + run]!;
      if (next === "(" || next === "[") {
        stack.push({ closer: next === "(" ? ")" : "]", start: k });
      } else if (next === ")" || next === "]") {
        const top = stack[stack.length - 1];
        if (top && top.closer === next) {
          stack.pop();
          const rangeEnd = k + run + 1;
          if (index >= top.start && index < rangeEnd) return true;
        }
      }
    }
    k += run;
  }
  return false;
}

/**
 * R4-B1: same-line math context for a single-leading-backslash token: both `$...$` / `$$...$$`
 * (unescaped dollar delimiters) and `\(...\)` / `\[...\]` slash-delimited math.
 */
function isInsideMathContext(text: string, index: number): boolean {
  const len = text.length;
  let lineStart = index;
  while (lineStart > 0 && text[lineStart - 1] !== "\n" && text[lineStart - 1] !== "\r") lineStart -= 1;
  let lineEnd = index;
  while (lineEnd < len && text[lineEnd] !== "\n" && text[lineEnd] !== "\r") lineEnd += 1;
  let before = -1;
  for (let k = index - 1; k >= lineStart; k -= 1) {
    if (text[k] === "$" && !isEscapedByBackslashes(text, k, lineStart)) { before = k; break; }
  }
  if (before >= 0) {
    let after = -1;
    for (let k = index + 1; k < lineEnd; k += 1) {
      if (text[k] === "$" && !isEscapedByBackslashes(text, k, lineStart)) { after = k; break; }
    }
    if (after >= 0) return true;
  }
  return isInsideSlashMathOnLine(text, index, lineStart, lineEnd);
}

/**
 * R4-B1: a single-leading-backslash token is accepted ONLY when it is outside math context, has at
 * least 2 non-empty segments, and its last segment carries a clear file extension. No segment-count
 * guessing: `\alpha\beta\gamma` / `$\alpha\beta\gamma$` / `\(...\)` stay byte-for-byte. Real UNC
 * authored with source `\\` is restored to double-leading by `preserveSourceUncDoubleBackslash`
 * and handled by the unconditional double-backslash rule instead.
 */
function isSingleUncTokenAccepted(text: string, index: number, token: string): boolean {
  const segments = token.split("\\").filter(segment => segment.length > 0);
  if (segments.length < 2) return false;
  const last = segments[segments.length - 1]!;
  if (!hasKnownFileExtension(last)) return false;
  return !isInsideMathContext(text, index);
}

/** Structured local path token match starting at `index`, or null when none starts there. */
function matchLocalPathTokenEnd(text: string, index: number): { end: number; forceDirectoryPlaceholder: boolean } | null {
  const trySticky = (re: RegExp): number => {
    re.lastIndex = index;
    const match = re.exec(text);
    return match && match.index === index ? index + match[0].length : -1;
  };
  // Priority 2: file:// (any case, URL encoding, parentheses inside the body).
  const fileEnd = trySticky(FILE_URI_TOKEN_RE);
  if (fileEnd > 0) return { end: fileEnd, forceDirectoryPlaceholder: false };
  // Priority 3: Windows drive path.
  if (isDriveLeftBoundaryOk(text, index)) {
    const driveEnd = trySticky(WINDOWS_DRIVE_TOKEN_RE);
    if (driveEnd > 0) return extendSpacedLocalPathEnd(text, index, driveEnd, "mixed");
  }
  // Priority 4: UNC. R257 r6 / R5-B1: the leading backslash width is strictly an even power of two
  // (2 native `\\host\share` or 4 serialized `\\\\host\\share`), aligned with private-text-redaction.
  // An odd 3-backslash run (TeX line break `\\` + command `\alpha`) or any width >= 5 never matches UNC
  // and stays byte-for-byte. Single-leading is only the mdast-unescaped form of a real UNC.
  if (text[index] === "\\" && (index === 0 || text[index - 1] !== "\\")) {
    let run = 1;
    while (index + run < text.length && text[index + run] === "\\") run += 1;
    if (run === 2) {
      const doubleEnd = trySticky(UNC_DOUBLE_TOKEN_RE);
      if (doubleEnd > 0) return extendSpacedLocalPathEnd(text, index, doubleEnd, "backslash");
    } else if (run === 4) {
      const quadEnd = trySticky(UNC_QUAD_TOKEN_RE);
      if (quadEnd > 0) return extendSpacedLocalPathEnd(text, index, quadEnd, "backslash");
    } else if (run === 1) {
      const singleEnd = trySticky(UNC_SINGLE_TOKEN_RE);
      if (singleEnd > 0 && isSingleUncTokenAccepted(text, index, text.slice(index, singleEnd))) {
        return extendSpacedLocalPathEnd(text, index, singleEnd, "backslash");
      }
    }
  }
  // Priority 5: home directory.
  if (isHomeLeftBoundaryOk(text, index)) {
    const homeEnd = trySticky(HOME_TOKEN_RE);
    if (homeEnd > 0) return extendSpacedLocalPathEnd(text, index, homeEnd, "slash");
  }
  // Priority 6: POSIX absolute path with at least two non-empty segments.
  if (text[index] === "/" && isPosixLeftBoundaryOk(text, index)) {
    const posixEnd = trySticky(POSIX_TOKEN_RE);
    if (posixEnd > 0) return extendSpacedLocalPathEnd(text, index, posixEnd, "slash");
  }
  return null;
}

function safeVisiblePathReplacement(token: string, allowSpacedFilename = false): string {
  const safe = safeVisiblePathBasename(token);
  // R4-B2: only explicit file extensions keep a basename; pure directories/targetless tokens become
  // the neutral placeholder so spaced directory tails (`Program Files`, `Private Folder`, …) never leak.
  if (safe.length === 0 || !hasKnownFileExtension(safe)) return "图片";
  // R257 r7 / R6-B3: a bare (non-angle-wrapped) path whose basename contains whitespace is a spaced
  // directory union, never a real filename → always 「图片」. Only explicit <…> wrappers allow spaces.
  if (!allowSpacedFilename && /\s/.test(safe)) return "图片";
  return safe;
}

/**
 * R3-B4: paired angle brackets around a real local path may contain spaces
 * (`<C:\Program Files\secret.png>`, `</home/alice/my secret/a.png>`, `<~/my secret/a.png>`,
 * `<file:///C:/a b.png>`). Consume to the matching `>` and replace the whole wrapper by basename.
 */
function matchAngleWrappedLocalPath(text: string, openIndex: number): { end: number; replacement: string } | null {
  let gt = openIndex + 1;
  while (gt < text.length) {
    const ch = text[gt]!;
    if (ch === ">") break;
    if (ch === "<" || ch === "\n" || ch === "\r") return null;
    gt += 1;
  }
  if (gt >= text.length || text[gt] !== ">") return null;
  const candidate = text.slice(openIndex + 1, gt);
  if (candidate.length === 0) return null;
  const local = matchLocalPathTokenEnd(candidate, 0);
  if (!local || local.end <= 0) return null;
  return { end: gt + 1, replacement: safeVisiblePathReplacement(candidate, true) };
}

/**
 * R257 r3 / R2-B1+B2 root rewrite: protocol-first single-pass visible path sanitizer.
 * Non-local URIs and ordinary prose are preserved exactly; only real local path/file tokens are
 * replaced by their safe basename so raw paths can never reach chat alt or QA body.
 */
export function sanitizeVisiblePathTokens(raw: string | null | undefined): string {
  const text = String(raw ?? "");
  if (text.length === 0) return "";
  // R257 r6 / R5-B1: full-text cross-line math ranges are copied byte-for-byte and never enter any path
  // rule; a path token starting before a math range is clipped at the range start so math stays verbatim.
  const mathRanges = collectVisibleMathRanges(text);
  let out = "";
  let i = 0;
  let rangeIdx = 0;
  while (i < text.length) {
    while (rangeIdx < mathRanges.length && mathRanges[rangeIdx]!.end <= i) rangeIdx += 1;
    const range = mathRanges[rangeIdx];
    if (range && i >= range.start && i < range.end) {
      out += text.slice(range.start, range.end);
      i = range.end;
      continue;
    }
    // Priority 1: non-local URI protocols (whole segment copied verbatim).
    const uriLength = matchNonLocalUriLength(text, i);
    if (uriLength > 0) {
      out += text.slice(i, i + uriLength);
      i += uriLength;
      continue;
    }
    // Paired angle brackets are only stripped when they wrap a REAL local path/file token.
    if (text[i] === "<") {
      const angle = matchAngleWrappedLocalPath(text, i);
      if (angle !== null) {
        out += angle.replacement;
        i = angle.end;
        continue;
      }
      out += "<";
      i += 1;
      continue;
    }
    const local = matchLocalPathTokenEnd(text, i);
    if (local && local.end > i) {
      let end = local.end;
      for (let r = rangeIdx; r < mathRanges.length; r += 1) {
        const mr = mathRanges[r]!;
        if (mr.start >= end) break;
        if (mr.start > i) { end = mr.start; break; }
      }
      out += local.forceDirectoryPlaceholder ? "图片" : safeVisiblePathReplacement(text.slice(i, end));
      i = end;
      continue;
    }
    out += text[i]!;
    i += 1;
  }
  return out;
}

/** R257 r2 / R1-M1 + r3 / R2-B1: normalized path-free alt/body label for pure local raster links. */
export function sanitizeLinkVisibleText(raw: string | null | undefined): string {
  // Never strip angle brackets globally: `x < y > z` must stay literal; the lexer already removed
  // only `<…>` wrappers around real local paths (e.g. `<file:///…>` → basename).
  return cleanAlt(sanitizeVisiblePathTokens(raw));
}

/** Pre-order document traversal without recursion (very deep messages cannot overflow the stack). */
function* walk(root: AstNode): Generator<AstNode> {
  const stack: AstNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    yield node;
    const children = node.children;
    if (children && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]!);
    }
  }
}

/** Block-level mdast containers where inline HTML element scopes cannot cross a block boundary. */
const BLOCK_BOUNDARY_NODE_TYPES = new Set([
  "root", "paragraph", "heading", "blockquote", "list", "listItem", "table", "tableRow", "tableCell",
  "footnoteDefinition", "definition", "thematicBreak", "code", "math", "yaml", "toml",
]);

/**
 * R3-B2 / HTML5: ONLY true void elements never enter an element stack. Every other tag — including
 * `<span/>`, `<span />`, `<code/>` and custom `<x-widget/>` — opens an element even when written
 * with `/>`, and stays open until a real matching closing tag (or fail-closed block end).
 */
const HTML_VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);

interface HtmlTagToken {
  readonly name: string;
  readonly closing: boolean;
  readonly selfClosing: boolean;
}

/**
 * Deterministic HTML tag scanner for mdast `html` node values: skips comments, CDATA, declarations
 * and processing instructions; honours quoted attribute values (so `>` inside quotes does not end a
 * tag); yields lower-cased tag name + closing/self-closing flags. Never uses a regex over the whole
 * document and never throws on malformed input.
 */
function forEachHtmlTag(raw: string, callback: (tag: HtmlTagToken) => void): void {
  let i = 0;
  while (i < raw.length) {
    const lt = raw.indexOf("<", i);
    if (lt < 0) return;
    i = lt;
    if (raw.startsWith("<!--", i)) {
      const end = raw.indexOf("-->", i + 4);
      if (end < 0) return;
      i = end + 3;
      continue;
    }
    if (raw.startsWith("<![CDATA[", i)) {
      const end = raw.indexOf("]]>", i + 9);
      if (end < 0) return;
      i = end + 3;
      continue;
    }
    if (raw.startsWith("<!", i) || raw.startsWith("<?", i)) {
      const end = raw.indexOf(">", i + 2);
      if (end < 0) return;
      i = end + 1;
      continue;
    }
    let j = i + 1;
    let closing = false;
    if (raw[j] === "/") { closing = true; j += 1; }
    if (j >= raw.length || !/[A-Za-z]/.test(raw[j]!)) { i = lt + 1; continue; }
    const nameStart = j;
    while (j < raw.length && /[A-Za-z0-9:-]/.test(raw[j]!)) j += 1;
    const name = raw.slice(nameStart, j).toLowerCase();
    let quote = "";
    let k = j;
    let closed = false;
    while (k < raw.length) {
      const ch = raw[k]!;
      if (quote) { if (ch === quote) quote = ""; }
      else if (ch === "\"" || ch === "'") quote = ch;
      else if (ch === ">") { closed = true; break; }
      k += 1;
    }
    const rawTag = closed ? raw.slice(i, k + 1) : raw.slice(i);
    const selfClosing = /\/\s*>$/.test(rawTag);
    callback({ name, closing, selfClosing });
    i = closed ? k + 1 : raw.length;
  }
}

function popMatchingHtmlTag(stack: string[], name: string): void {
  for (let s = stack.length - 1; s >= 0; s -= 1) {
    if (stack[s] === name) { stack.length = s; return; }
  }
}

/**
 * R257 r3 / R2-B5: raw-HTML opacity is a real streaming open-element scope, not a paragraph-wide
 * boolean. Markdown-looking text inside an open inline raw-HTML element (`<span>…</span>`,
 * `<code>…</code>`, `<svg>…</svg>`) is opaque for discovery; after the matching closing tag (or a
 * void tag such as `<img>`) ordinary Markdown text is visible again. Scopes never cross block
 * boundaries (each paragraph/table cell/heading resets the stack).
 */
function* walkConservative(root: AstNode): Generator<{ node: AstNode; htmlOpaque: boolean; ancestors: readonly AstNode[] }> {
  const stack: Array<{ node: AstNode; ancestors: readonly AstNode[] }> = [{ node: root, ancestors: [] }];
  const openHtmlTags: string[] = [];
  while (stack.length > 0) {
    const { node, ancestors } = stack.pop()!;
    if (BLOCK_BOUNDARY_NODE_TYPES.has(node.type)) openHtmlTags.length = 0;
    const htmlOpaque = openHtmlTags.length > 0;
    if (node.type === "html" && typeof node.value === "string") {
      forEachHtmlTag(node.value, tag => {
        if (tag.closing) popMatchingHtmlTag(openHtmlTags, tag.name);
        else if (!HTML_VOID_TAGS.has(tag.name)) openHtmlTags.push(tag.name);
      });
    }
    yield { node, htmlOpaque, ancestors };
    const children = node.children;
    if (!children || children.length === 0) continue;
    const childAncestors = [...ancestors, node];
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push({ node: children[i]!, ancestors: childAncestors });
  }
}

/** MF-02: a link/linkReference with any image/imageReference descendant is an image wrapper, never a pure link. */
function containsImageDescendant(root: AstNode): boolean {
  const stack: AstNode[] = [...(root.children ?? [])];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "image" || node.type === "imageReference") return true;
    if (node.children && node.children.length > 0) for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]!);
  }
  return false;
}

/** Balanced CommonMark label bracket scanner (nested `[...]`, escapes, inline code spans). */
function findBalancedLabelEnd(text: string, openIndex: number): number {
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

function rawImageLabelFromSource(markdown: string, node: AstNode): string | null {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (typeof start !== "number" || typeof end !== "number" || end <= start + 3) return null;
  if (markdown[start] !== "!" || markdown[start + 1] !== "[") return null;
  const labelEnd = findBalancedLabelEnd(markdown, start + 1);
  if (labelEnd < 0 || labelEnd >= end) return null;
  return markdown.slice(start + 2, labelEnd);
}

/** Raw balanced `[...]` label source for a link/linkReference node (position starts at `[`). */
function rawLinkLabelFromSource(markdown: string, node: AstNode): string | null {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (typeof start !== "number" || typeof end !== "number" || end <= start + 2) return null;
  if (markdown[start] !== "[") return null;
  const labelEnd = findBalancedLabelEnd(markdown, start);
  if (labelEnd < 0 || labelEnd >= end) return null;
  return markdown.slice(start + 1, labelEnd);
}

/**
 * Flatten label AST to visible text while keeping original `$…$` / `$$…$$` math delimiters from source.
 * R257 r6 / R5-B1: mdast unescapes `\(`/`\[`/`\)`/`\]` in text leaves, so slash-delimited math ranges
 * (which mdast does not model) are restored from raw source for any text node overlapping them.
 */
function flattenLabelText(root: AstNode, source: string, slashRanges: readonly { start: number; end: number }[] = []): string {
  let out = "";
  const stack: AstNode[] = [...(root.children ?? [])].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "text" || node.type === "inlineCode" || node.type === "code") {
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (node.type === "text" && typeof start === "number" && typeof end === "number" && end > start && mathRangesOverlap(slashRanges, start, end)) {
        out += source.slice(start, end);
      } else if (typeof node.value === "string") out += node.value;
      continue;
    }
    if (node.type === "inlineMath" || node.type === "math") {
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (typeof start === "number" && typeof end === "number" && end > start) out += source.slice(start, end);
      else if (typeof node.value === "string") out += `$${node.value}$`;
      continue;
    }
    if (node.type === "image" || node.type === "imageReference") {
      if (typeof node.alt === "string") out += node.alt;
      continue;
    }
    if (node.children && node.children.length > 0) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]!);
    }
  }
  return preserveSourceUncDoubleBackslash(source, out);
}

/**
 * R3-B5: mdast's computed `image.alt` drops `$` math delimiters. Reconstruct the visible alt from
 * the raw balanced label when the label actually contains math nodes, preserving `$…$`.
 * R4-B1: also restore source-authored double-backslash UNC (`\\host\share…`) before sanitizing,
 * for every image/imageReference alt path (with or without math).
 */
function imageAltWithSourceMath(markdown: string, node: AstNode, fallbackAlt: string): string {
  const rawLabel = rawImageLabelFromSource(markdown, node);
  if (rawLabel === null) return fallbackAlt;
  const slashRanges = labelSlashMathRanges(rawLabel, 0);
  if (rawLabel.includes("$") || slashRanges.length > 0) {
    const labelRoot = fromMarkdown(rawLabel, {
      extensions: [gfmTable(), math()],
      mdastExtensions: [gfmTableFromMarkdown(), mathFromMarkdown()],
    }) as unknown as AstNode;
    let hasMath = false;
    for (const child of walk(labelRoot)) {
      if (child.type === "inlineMath" || child.type === "math") { hasMath = true; break; }
    }
    if (hasMath || slashRanges.length > 0) return flattenLabelText(labelRoot, rawLabel, slashRanges);
  }
  return preserveSourceUncDoubleBackslash(rawLabel, fallbackAlt);
}

function plainTextOf(root: AstNode, markdown: string): string {
  const rawLabel = rawLinkLabelFromSource(markdown, root);
  const labelStart = root.position?.start?.offset;
  const slashRanges = rawLabel !== null && typeof labelStart === "number" ? labelSlashMathRanges(rawLabel, labelStart + 1) : [];
  let out = "";
  const stack: AstNode[] = [...(root.children ?? [])].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "text" || node.type === "inlineCode" || node.type === "code") {
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (node.type === "text" && typeof start === "number" && typeof end === "number" && end > start && mathRangesOverlap(slashRanges, start, end)) {
        out += markdown.slice(start, end);
      } else if (typeof node.value === "string") out += node.value;
      continue;
    }
    if (node.type === "inlineMath" || node.type === "math") {
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (typeof start === "number" && typeof end === "number" && end > start) out += markdown.slice(start, end);
      else if (typeof node.value === "string") out += `$${node.value}$`;
      continue;
    }
    if (node.type === "image" || node.type === "imageReference") {
      if (typeof node.alt === "string") out += node.alt;
      continue;
    }
    if (node.children && node.children.length > 0) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]!);
    }
  }
  const sourcePreserved = rawLabel !== null ? preserveSourceUncDoubleBackslash(rawLabel, out) : out;
  return sanitizeVisiblePathTokens(sourcePreserved);
}

/**
 * R257 r2 / R1-M1: CommonMark autolinks (`<file:///…>`, `<https://…>`, `<user@example.com>`) are
 * link nodes in mdast but are never authored image-link syntax; they must never enter chat strip/
 * gallery or QA strip candidates. Source slice `<...>` plus the single matching autolink text child
 * distinguishes them from ordinary `[label](dest)` links.
 */
function isAutolinkLinkNode(markdown: string, node: AstNode): boolean {
  if (node.type !== "link") return false;
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (typeof start !== "number" || typeof end !== "number" || end <= start + 1) return false;
  const raw = markdown.slice(start, end);
  if (!raw.startsWith("<") || !raw.endsWith(">")) return false;
  const inner = raw.slice(1, -1);
  if (inner.length === 0 || /[\s<>]/.test(inner)) return false;
  const children = node.children;
  if (!children || children.length !== 1) return false;
  const child = children[0]!;
  if (child.type !== "text" || typeof child.value !== "string") return false;
  return child.value === inner && (typeof node.url === "string" ? child.value === node.url || node.url === `mailto:${child.value}` : true);
}

/** R257: readable fallback for a link wrapper that contains an image: replace each image node with `[图片：alt]`. */
function readableTextWithImagePlaceholders(root: AstNode, markdown: string): string {
  const rawLabel = rawLinkLabelFromSource(markdown, root);
  const labelStart = root.position?.start?.offset;
  const slashRanges = rawLabel !== null && typeof labelStart === "number" ? labelSlashMathRanges(rawLabel, labelStart + 1) : [];
  let out = "";
  const stack: AstNode[] = [...(root.children ?? [])].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "text" || node.type === "inlineCode" || node.type === "code") {
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (node.type === "text" && typeof start === "number" && typeof end === "number" && end > start && mathRangesOverlap(slashRanges, start, end)) {
        out += markdown.slice(start, end);
      } else if (typeof node.value === "string") out += node.value;
      continue;
    }
    if (node.type === "inlineMath" || node.type === "math") {
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (typeof start === "number" && typeof end === "number" && end > start) out += markdown.slice(start, end);
      else if (typeof node.value === "string") out += `$${node.value}$`;
      continue;
    }
    if (node.type === "image" || node.type === "imageReference") {
      const rawAltLabel = rawImageLabelFromSource(markdown, node);
      const rawAlt = rawAltLabel !== null ? preserveSourceUncDoubleBackslash(rawAltLabel, node.alt ?? "") : (node.alt ?? "");
      const readable = readablePlaceholderAlt(sanitizeVisiblePathTokens(rawAlt));
      out += `[图片：${readable.length > 0 ? readable : "未提供说明"}]`;
      continue;
    }
    if (node.children && node.children.length > 0) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]!);
    }
  }
  const sourcePreserved = rawLabel !== null ? preserveSourceUncDoubleBackslash(rawLabel, out) : out;
  return sanitizeVisiblePathTokens(sourcePreserved);
}

/** R145 placeholder alt normalization (shared by QA render placeholders + link-wrapper fallback text). */
export function readablePlaceholderAlt(raw: string | null | undefined): string {
  return String(raw ?? "").replace(/[\[\]<>\`\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

interface ParsedChatMarkdown {
  readonly root: AstNode;
  readonly definitions: ReadonlyMap<string, string>;
  readonly insideSlashMath: (offset: number | null | undefined) => boolean;
  readonly slashMathRanges: readonly { start: number; end: number }[];
}

/**
 * R257 r4 / R3-B1: mdast keeps a line that STARTS with `<script>`/`<style>`/`<textarea>`/`<iframe>`/
 * `<title>`/`<pre>` as one raw block `html` leaf, even after its closing tag. Inline-context
 * wrappers (`前文 <script>…`) are already normal paragraph children; for block-start raw text
 * elements we parse only the suffix AFTER the real closing tag as Markdown at its original source
 * offsets, so trailing genuine links/images stay discoverable (and dangerous trailing HTML is still
 * sanitized by the raw scanner). Content inside the element remains opaque.
 */
const RAW_BLOCK_SUFFIX_RECOVERY_TAGS = new Set(["script", "style", "textarea", "iframe", "title", "pre"]);

function shiftAstOffsets(node: AstNode, delta: number): AstNode {
  const stack: AstNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const position = current.position;
    if (position) {
      if (position.start && typeof position.start.offset === "number") position.start.offset += delta;
      if (position.end && typeof position.end.offset === "number") position.end.offset += delta;
    }
    if (current.children) for (const child of current.children) stack.push(child);
  }
  return node;
}

function rawBlockSuffix(node: AstNode, markdown: string): { suffix: string; suffixStart: number } | null {
  if (node.type !== "html" || typeof node.value !== "string") return null;
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (typeof start !== "number" || typeof end !== "number" || end <= start) return null;
  const raw = markdown.slice(start, end);
  const openMatch = /^[ \t]{0,3}<([A-Za-z][A-Za-z0-9-]*)\b[^>]*>/.exec(raw);
  if (!openMatch) return null;
  const tag = openMatch[1]!.toLowerCase();
  if (!RAW_BLOCK_SUFFIX_RECOVERY_TAGS.has(tag)) return null;
  const closeRe = new RegExp(`</${tag}\\s*>`, "ig");
  closeRe.lastIndex = openMatch[0].length;
  const closeMatch = closeRe.exec(raw);
  if (!closeMatch) return null;
  const closeEnd = closeMatch.index + closeMatch[0].length;
  const suffix = raw.slice(closeEnd);
  if (suffix.trim().length === 0) return null;
  return { suffix, suffixStart: start + closeEnd };
}

function augmentRawBlockSuffixes(root: AstNode, markdown: string): void {
  const children = root.children;
  if (!children || children.length === 0) return;
  const next: AstNode[] = [];
  let changed = false;
  for (const child of children) {
    next.push(child);
    const recovered = rawBlockSuffix(child, markdown);
    if (!recovered) continue;
    const suffixRoot = fromMarkdown(recovered.suffix, {
      extensions: [gfmTable(), math()],
      mdastExtensions: [gfmTableFromMarkdown(), mathFromMarkdown()],
    }) as unknown as AstNode;
    augmentRawBlockSuffixes(suffixRoot, recovered.suffix);
    for (const suffixChild of suffixRoot.children ?? []) {
      next.push(shiftAstOffsets(suffixChild, recovered.suffixStart));
    }
    changed = true;
  }
  if (changed) (root as { children?: readonly AstNode[] }).children = next;
}

function parseChatMarkdown(markdown: string): ParsedChatMarkdown {
  const root = fromMarkdown(markdown, {
    extensions: [gfmTable(), math()],
    mdastExtensions: [gfmTableFromMarkdown(), mathFromMarkdown()],
  }) as unknown as AstNode;
  augmentRawBlockSuffixes(root, markdown);
  const slashMathRanges = collectSlashMathRanges(root, markdown);
  const insideSlashMath = (offset: number | null | undefined): boolean => {
    if (typeof offset !== "number") return true; // no source position => cannot clear the node, fail closed
    return slashMathRanges.some(range => offset >= range.start && offset < range.end);
  };
  // Definitions inside code/inlineCode/html/math never become `definition` nodes.
  // CommonMark identifiers are already Unicode-normalized lowercase.
  const definitions = new Map<string, string>();
  for (const node of walk(root)) {
    if (node.type !== "definition" || typeof node.identifier !== "string" || typeof node.url !== "string") continue;
    if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url); // first definition wins
  }
  return { root, definitions, insideSlashMath, slashMathRanges };
}

export interface QaMarkdownLinkWrapper {
  readonly start: number;
  readonly end: number;
  /** Path-free readable replacement text (inner images become `[图片：alt]`). */
  readonly text: string;
}

/**
 * R257: one unified mdast occurrence shared by the chat recognizer and the QA renderer.
 *  - `eligible` is true only for a decoded legal local raster destination;
 *  - `htmlOpaque` mirrors the chat raw-inline-HTML boundary (chat excludes opaque occurrences;
 *    QA still sanitizes them to plain text placeholders without ever promoting them to image blocks);
 *  - `promotable` is true only for a top-level paragraph direct child image (QA inline split);
 *  - `linkWrapper` identifies an enclosing link/linkReference for image-wrapped links so QA can
 *    replace the whole wrapper and never leak the outer destination.
 */
export interface QaMarkdownImageOccurrence {
  readonly kind: "inline_image" | "link";
  readonly key: string;
  readonly destination: string;
  readonly relative: boolean;
  readonly alt: string;
  readonly start: number | null;
  readonly end: number | null;
  readonly promotable: boolean;
  readonly eligible: boolean;
  readonly htmlOpaque: boolean;
  readonly linkWrapper: QaMarkdownLinkWrapper | null;
}

export interface QaMarkdownDefinitionRange {
  readonly start: number;
  readonly end: number;
}

export interface QaMarkdownImageAnalysis {
  readonly occurrences: readonly QaMarkdownImageOccurrence[];
  readonly definitions: readonly QaMarkdownDefinitionRange[];
  /** R257 r2 / R1-M3: raw HTML node ranges (block HTML leaves + inline tag nodes) for strict residual definitions. */
  readonly htmlRanges: readonly { readonly start: number; readonly end: number }[];
  /** R257 r4 / R3-B3: mdast paragraph node ranges so definition-like continuation lines are never deleted. */
  readonly paragraphRanges: readonly { readonly start: number; readonly end: number }[];
  /**
   * R145 safety shield: parser-owned opaque ranges (code/inlineCode/math/inlineMath + slash-delimiter math)
   * where residual legacy-syntax downgrade must never touch source text.
   */
  readonly protectedRanges: readonly { readonly start: number; readonly end: number }[];
}

/**
 * R256 / REQ-124 single AST walk: collect every legal local-raster image in document order,
 * distinguishing host-rendered inline images (`image`/`imageReference`) from pure local links
 * (`link`/`linkReference`). The same conservative HTML/math/code filters as R208 apply to both.
 * Percent decoding happens exactly once here (R1-MF-01).
 */
function collectOccurrencesFromParsed(markdown: string, parsed: ParsedChatMarkdown): QaMarkdownImageOccurrence[] {
  const out: QaMarkdownImageOccurrence[] = [];
  for (const { node, htmlOpaque, ancestors } of walkConservative(parsed.root)) {
    let kind: "inline_image" | "link";
    let rawDestination: string | null = null;
    let rawLabel = "";
    if (node.type === "image") {
      kind = "inline_image";
      rawDestination = typeof node.url === "string" ? node.url : null;
      rawLabel = imageAltWithSourceMath(markdown, node, node.alt ?? "");
    } else if (node.type === "imageReference") {
      kind = "inline_image";
      rawDestination = typeof node.identifier === "string" ? parsed.definitions.get(node.identifier) ?? null : null;
      rawLabel = imageAltWithSourceMath(markdown, node, node.alt ?? "");
    } else if (node.type === "link") {
      kind = "link";
      if (isAutolinkLinkNode(markdown, node)) continue;
      if (containsImageDescendant(node)) continue;
      if (typeof node.url !== "string") continue;
      rawDestination = node.url;
      rawLabel = plainTextOf(node, markdown);
    } else if (node.type === "linkReference") {
      kind = "link";
      if (containsImageDescendant(node)) continue;
      if (typeof node.identifier !== "string") continue;
      rawDestination = parsed.definitions.get(node.identifier) ?? null;
      rawLabel = plainTextOf(node, markdown);
    } else continue;
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;
    if (parsed.insideSlashMath(start)) continue;
    const decoded: ReturnType<typeof decodeWorkspaceLocalImageDestination> = rawDestination === null
      ? { ok: false }
      : decodeWorkspaceLocalImageDestination(rawDestination);
    const eligible = decoded.ok && isLocalRasterPath(decoded.path);
    // Pure links only participate when they resolve to a legal local raster path (R256 behavior).
    // Image/imageReference nodes are also reported when remote/invalid/unresolved so QA can still
    // downgrade their raw syntax to a safe plain-text placeholder (chat filters them via `eligible`).
    if (kind === "link" && !eligible) continue;
    let linkWrapper: QaMarkdownLinkWrapper | null = null;
    if (kind === "inline_image") {
      for (let i = ancestors.length - 1; i >= 0; i -= 1) {
        const ancestor = ancestors[i]!;
        if (ancestor.type !== "link" && ancestor.type !== "linkReference") continue;
        const wrapperStart = ancestor.position?.start?.offset;
        const wrapperEnd = ancestor.position?.end?.offset;
        if (typeof wrapperStart === "number" && typeof wrapperEnd === "number" && wrapperEnd > wrapperStart) {
          linkWrapper = { start: wrapperStart, end: wrapperEnd, text: readableTextWithImagePlaceholders(ancestor, markdown) };
        }
        break;
      }
    }
    out.push({
      kind,
      key: decoded.ok ? localImageDedupeKey(decoded.path) : "",
      destination: decoded.ok ? decoded.path : (rawDestination ?? ""),
      relative: decoded.ok ? decoded.relative : false,
      alt: sanitizeLinkVisibleText(rawLabel),
      start: typeof start === "number" ? start : null,
      end: typeof end === "number" ? end : null,
      promotable: kind === "inline_image" && ancestors.length === 2 && ancestors[0]!.type === "root" && ancestors[1]!.type === "paragraph",
      eligible,
      htmlOpaque,
      linkWrapper,
    });
  }
  return out;
}

function collectLocalImageOccurrences(markdown: string): readonly QaMarkdownImageOccurrence[] {
  return collectOccurrencesFromParsed(markdown, parseChatMarkdown(markdown));
}

function collectDefinitionRanges(root: AstNode): QaMarkdownDefinitionRange[] {
  const ranges: QaMarkdownDefinitionRange[] = [];
  for (const node of walk(root)) {
    if (node.type !== "definition") continue;
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;
    if (typeof start === "number" && typeof end === "number" && end > start) ranges.push({ start, end });
  }
  return ranges.sort((a, b) => a.start - b.start);
}

/** R257: single authoritative AST occurrence list shared with QA (chat consumers filter `eligible`/`htmlOpaque`). */
export function collectChatImageOccurrences(markdown: string): readonly QaMarkdownImageOccurrence[] {
  if (typeof markdown !== "string" || markdown.length === 0) return [];
  return collectLocalImageOccurrences(markdown);
}

/**
 * R257: QA-facing view of the same mdast parse: every legal local raster link plus every
 * image/imageReference occurrence (including non-local ones so QA can safely downgrade them),
 * with decoded-once destinations and definition ranges for path-free rewriting.
 */
export function collectQaMarkdownImageAnalysis(markdown: string): QaMarkdownImageAnalysis {
  if (typeof markdown !== "string" || markdown.length === 0) return { occurrences: [], definitions: [], htmlRanges: [], paragraphRanges: [], protectedRanges: [] };
  const parsed = parseChatMarkdown(markdown);
  const protectedRanges: Array<{ start: number; end: number }> = [...parsed.slashMathRanges];
  const htmlRanges: Array<{ start: number; end: number }> = [];
  const paragraphRanges: Array<{ start: number; end: number }> = [];
  for (const node of walk(parsed.root)) {
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;
    if (typeof start !== "number" || typeof end !== "number" || end <= start) continue;
    if (node.type === "html") htmlRanges.push({ start, end });
    if (node.type === "paragraph") paragraphRanges.push({ start, end });
    if (node.type === "code" || node.type === "inlineCode" || node.type === "math" || node.type === "inlineMath") protectedRanges.push({ start, end });
  }
  protectedRanges.sort((a, b) => a.start - b.start);
  htmlRanges.sort((a, b) => a.start - b.start);
  paragraphRanges.sort((a, b) => a.start - b.start);
  return {
    occurrences: collectOccurrencesFromParsed(markdown, parsed),
    definitions: collectDefinitionRanges(parsed.root),
    htmlRanges,
    paragraphRanges,
    protectedRanges,
  };
}

function buildStripExtraction(occurrences: readonly QaMarkdownImageOccurrence[]): ChatStripImageExtraction {
  const inlineKeys = new Set<string>();
  for (const occ of occurrences) if (!occ.htmlOpaque && occ.eligible && occ.kind === "inline_image") inlineKeys.add(occ.key);
  const seen = new Set<string>();
  const all: ChatStripImageCandidate[] = [];
  let distinct = 0;
  for (const occ of occurrences) {
    if (occ.htmlOpaque || !occ.eligible) continue;
    if (occ.kind !== "link") continue;
    if (inlineKeys.has(occ.key) || seen.has(occ.key)) continue;
    seen.add(occ.key);
    if (distinct < CHAT_IMAGE_STRIP_MAX_TRACKED) {
      all.push({ index: all.length, destination: occ.destination, relative: occ.relative, alt: occ.alt });
    }
    distinct += 1;
  }
  return {
    items: all.slice(0, CHAT_IMAGE_STRIP_MAX_VISIBLE),
    total: Math.min(distinct, CHAT_IMAGE_STRIP_MAX_TRACKED),
    countCapped: distinct > CHAT_IMAGE_STRIP_MAX_TRACKED,
  };
}

function buildGalleryExtraction(occurrences: readonly QaMarkdownImageOccurrence[]): ChatGalleryAssistantExtraction {
  const inlineKeys = new Set<string>();
  for (const occ of occurrences) if (!occ.htmlOpaque && occ.eligible && occ.kind === "inline_image") inlineKeys.add(occ.key);
  // Map visible pure-link strip candidates to their strip index (mirrors buildStripExtraction).
  const linkStripIndex = new Map<string, number>();
  const seenLinks = new Set<string>();
  for (const occ of occurrences) {
    if (occ.htmlOpaque || !occ.eligible) continue;
    if (occ.kind !== "link") continue;
    if (inlineKeys.has(occ.key) || seenLinks.has(occ.key)) continue;
    seenLinks.add(occ.key);
    if (seenLinks.size <= CHAT_IMAGE_STRIP_MAX_VISIBLE) linkStripIndex.set(occ.key, seenLinks.size - 1);
  }
  const seen = new Set<string>();
  const all: ChatGalleryAssistantCandidate[] = [];
  let distinct = 0;
  for (const occ of occurrences) {
    if (occ.htmlOpaque || !occ.eligible) continue;
    if (seen.has(occ.key)) continue;
    seen.add(occ.key);
    if (distinct < CHAT_GALLERY_ASSISTANT_MAX_TRACKED) {
      const stripIdx = occ.kind === "link" ? linkStripIndex.get(occ.key) : undefined;
      all.push({
        index: all.length,
        destination: occ.destination,
        relative: occ.relative,
        alt: occ.alt,
        ...(stripIdx !== undefined ? { stripIndex: stripIdx } : {}),
      });
    }
    distinct += 1;
  }
  return {
    items: all,
    total: Math.min(distinct, CHAT_GALLERY_ASSISTANT_MAX_TRACKED),
    countCapped: distinct > CHAT_GALLERY_ASSISTANT_MAX_TRACKED,
  };
}

function displayFileNameFromDestination(destination: string): string {
  const segments = destination.split(/[\\/]/);
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const segment = segments[i]!.trim();
    if (segment.length > 0 && segment !== "." && segment !== "..") return segment;
  }
  return "图片";
}

/**
 * R1B + R257 r3 / R2-B4+B5 (host adaptMarkdownMath parity for slash delimiters; NOT a copy of private code):
 * Paseo 0.22.4 hides `\(…\)` and `\[…\]` math ranges from final image collection. Canonical
 * micromark math only recognizes dollar forms, so we conservatively derive slash-delimiter ranges
 * from mdast `text` node raw source positions only. Text inside code/inlineCode/math nodes is never
 * a `text` child, so a delimiter merely quoted in code cannot open/close math.
 *
 * R257 r4 / R3-B1+B2: inline raw HTML is tracked with a REAL streaming HTML5 element stack over ALL
 * descendants (not a direct-parent check). Only true HTML void elements skip pushing; every other
 * non-void tag (script/style/textarea/svg/iframe/template/object/title/code/pre/span/… including
 * `<code/>` or `<span/>` written with `/>`) pushes until a real matching closing tag or block end.
 *
 * State-driven slash math:
 *  - while no formula is open (`openers.length === 0`), ANY non-empty HTML element stack makes all
 *    descendant `text` nodes (even inside `**strong**` / `*emphasis*` / links) ineligible to open a
 *    new `\(` / `\[`;
 *  - once a formula was legally opened in pure Markdown text (`htmlStack.length === 0`), non-code
 *    HTML tags encountered inside the formula are NOT pushed and never block the closing `\)`/`\]`;
 *    code-class tags ({code, pre, kbd, samp, var}) still shield their inner text. After the closing
 *    delimiter returns `openers.length` to 0, full HTML stack tracking resumes.
 * The stack resets at every block/paragraph boundary; unmatched openers still fail closed through
 * EOF. Delimiters pair across text nodes/paragraphs in document order for the common inline case.
 */
const INLINE_HTML_CODE_TAGS = new Set(["code", "pre", "kbd", "samp", "var"]);

function collectSlashMathRanges(root: AstNode, originalMarkdown: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const openers: Array<{ kind: "(" | "["; start: number }> = [];
  const htmlStack: string[] = [];
  const stack: AstNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (BLOCK_BOUNDARY_NODE_TYPES.has(node.type)) htmlStack.length = 0;
    if (node.type === "html" && typeof node.value === "string") {
      forEachHtmlTag(node.value, tag => {
        if (tag.closing) {
          popMatchingHtmlTag(htmlStack, tag.name);
          return;
        }
        if (HTML_VOID_TAGS.has(tag.name)) return;
        // Inside an already-open formula, only code-class HTML tags keep shielding delimiters;
        // non-code tags (svg/script/b/…) must never block the closing `\)` / `\]`.
        if (openers.length > 0 && !INLINE_HTML_CODE_TAGS.has(tag.name)) return;
        htmlStack.push(tag.name);
      });
    } else if (node.type === "text" && htmlStack.length === 0) {
      // R1-S2: harmless inline HTML inside a formula keeps pairing active; any open HTML element
      // while no formula is open (or a code-class element inside a formula) excludes this text.
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (typeof start !== "number" || typeof end !== "number" || start < 0 || end <= start) {
        // fall through to child traversal below (text nodes have no children)
      } else {
        const raw = originalMarkdown.slice(start, end);
        let i = 0;
        while (i < raw.length) {
          if (raw[i] !== "\\") { i += 1; continue; }
          // R2-MF-01: consume the maximal consecutive backslash run. Only an ODD run escapes the
          // final backslash into a LaTeX delimiter; even runs are literal escaped backslashes.
          const runStart = i;
          while (i < raw.length && raw[i] === "\\") i += 1;
          const runEnd = i;
          const runLen = runEnd - runStart;
          const next = raw[runEnd];
          if (runLen % 2 === 1 && (next === "(" || next === "[" || next === ")" || next === "]")) {
            const delimStart = runEnd - 1; // the last (odd) backslash pairs with the following bracket
            if (next === "(" || next === "[") {
              openers.push({ kind: next, start: start + delimStart });
            } else {
              const wanted = next === ")" ? "(" : "[";
              const top = openers[openers.length - 1];
              if (top && top.kind === wanted) {
                openers.pop();
                ranges.push({ start: top.start, end: start + runEnd + 1 });
              }
              // Mismatched/orphan closers are ordinary characters; an outer unmatched opener stays open
              // and consequently fails closed to EOF.
            }
            i = runEnd + 1; // skip both the last backslash and its paired bracket
          }
          // Even run or non-target following character: the whole backslash run is already skipped.
        }
      }
    }
    const children = node.children;
    if (children && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]!);
    }
  }
  for (const leftover of openers) ranges.push({ start: leftover.start, end: originalMarkdown.length });
  return ranges;
}

/**
 * Pure, deterministic extraction. Never mutates the original string or returns a modified copy.
 * Throws only if the parser itself rejects weird non-string input; callers pass authoritative text.
 */
export function extractChatStripImageCandidates(markdown: string): ChatStripImageExtraction {
  if (typeof markdown !== "string" || markdown.length === 0) return { items: [], total: 0, countCapped: false };
  return buildStripExtraction(collectLocalImageOccurrences(markdown));
}

/**
 * R256 / REQ-124: whole-message assistant gallery candidates in document order.
 * Includes BOTH host-rendered inline images (`![...]`) and pure local raster links (`[label](local)`),
 * deduplicated by the shared path key on first occurrence. `stripIndex` is present only for images
 * that are also visible link-strip candidates (for zero-extra-RPC strip tile cache reuse).
 */
export function extractChatGalleryAssistantCandidates(markdown: string): ChatGalleryAssistantExtraction {
  if (typeof markdown !== "string" || markdown.length === 0) return { items: [], total: 0, countCapped: false };
  return buildGalleryExtraction(collectLocalImageOccurrences(markdown));
}

function splitAssistantBlocksFromOccurrences(markdown: string, occurrences: readonly QaMarkdownImageOccurrence[]): readonly ChatAssistantBlock[] {
  const galleryIndexByKey = new Map<string, number>();
  for (const item of buildGalleryExtraction(occurrences).items) {
    galleryIndexByKey.set(localImageDedupeKey(item.destination), item.index);
  }
  // MF-01: only direct children of a top-level paragraph (root -> paragraph -> image) may be promoted.
  // Lists, blockquotes, tables, links, emphasis/strong/delete, headings etc stay byte-for-byte in one markdown block.
  const inline = occurrences
    .filter((occ): occ is QaMarkdownImageOccurrence & { start: number; end: number } =>
      occ.eligible && !occ.htmlOpaque && occ.promotable && typeof occ.start === "number" && typeof occ.end === "number" && occ.end > occ.start)
    .sort((a, b) => a.start - b.start);
  if (inline.length === 0) return [{ kind: "markdown", text: markdown, startOffset: 0 }];
  const blocks: ChatAssistantBlock[] = [];
  let cursor = 0;
  for (const occ of inline) {
    if (occ.start < cursor) continue; // overlapping/nested inline image cannot be split twice
    const before = markdown.slice(cursor, occ.start);
    if (before.trim().length > 0) blocks.push({ kind: "markdown", text: before, startOffset: cursor });
    const galleryIndex = galleryIndexByKey.get(occ.key);
    if (galleryIndex !== undefined) {
      const fileName = displayFileNameFromDestination(occ.destination);
      blocks.push({
        kind: "inline_image",
        galleryIndex,
        alt: occ.alt.trim().length > 0 ? occ.alt : fileName,
        fileName,
      });
    }
    cursor = occ.end;
  }
  const tail = markdown.slice(cursor);
  if (tail.trim().length > 0) blocks.push({ kind: "markdown", text: tail, startOffset: cursor });
  return blocks.length > 0 ? blocks : [{ kind: "markdown", text: markdown, startOffset: 0 }];
}

/**
 * R256 / REQ-124: split an assistant message at legal local-raster inline image positions.
 * Messages without a promotable top-level paragraph `![...]` return one untouched markdown block
 * (startOffset 0, zero churn). Inline images never enter the message-bottom link strip.
 */
export function splitChatAssistantBlocks(markdown: string): readonly ChatAssistantBlock[] {
  if (typeof markdown !== "string" || markdown.length === 0) return [{ kind: "markdown", text: typeof markdown === "string" ? markdown : "", startOffset: 0 }];
  const occurrences = collectLocalImageOccurrences(markdown);
  return splitAssistantBlocksFromOccurrences(markdown, occurrences);
}

export interface ChatAssistantBodyModel {
  readonly blocks: readonly ChatAssistantBlock[];
  readonly strip: ChatStripImageExtraction;
}

/**
 * R256 r2 / O-01: one AST parse + one occurrence walk produces both the body layout blocks and the
 * precomputed pure-link strip extraction. ChatAssistantBody renders ChatImageStrip only when
 * `strip.items.length > 0` and passes `strip` so the strip never parses/subscribes for text-only messages.
 */
export function analyzeChatAssistantBody(markdown: string): ChatAssistantBodyModel {
  const text = typeof markdown === "string" ? markdown : "";
  if (text.length === 0) return { blocks: [{ kind: "markdown", text, startOffset: 0 }], strip: { items: [], total: 0, countCapped: false } };
  const occurrences = collectLocalImageOccurrences(text);
  return {
    blocks: splitAssistantBlocksFromOccurrences(text, occurrences),
    strip: buildStripExtraction(occurrences),
  };
}

/** Client-only visible "+N" label; never sent to the server and never creates a fetchable slot. */
export function chatStripOverflowLabel(extraction: ChatStripImageExtraction): string | null {
  if (extraction.total <= CHAT_IMAGE_STRIP_MAX_VISIBLE) return null;
  const n = extraction.total - CHAT_IMAGE_STRIP_MAX_VISIBLE;
  return `+${n}${extraction.countCapped ? "+" : ""}`;
}
