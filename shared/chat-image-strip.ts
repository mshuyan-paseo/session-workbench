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
const UNC_TOKEN_RE = /\\+[A-Za-z0-9._-]+\\[^\s<>()[\]"'，。；：！？（）【】、]+/y;
const HOME_TOKEN_RE = /~\/[^\s<>()[\]"'，。；：！？（）【】、]+/y;
const POSIX_TOKEN_RE = /\/(?:[^\s<>()[\]"'，。；：！？（）【】、/]+\/)+[^\s<>()[\]"'，。；：！？（）【】、/]+/y;
const CHINESE_PUNCTUATION = "，。；：！？（）【】、";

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

/** End index (exclusive) of a local path token starting at `index`, or -1 when none starts there. */
function matchLocalPathTokenEnd(text: string, index: number): number {
  const trySticky = (re: RegExp): number => {
    re.lastIndex = index;
    const match = re.exec(text);
    return match && match.index === index ? index + match[0].length : -1;
  };
  // Priority 2: file:// (any case, URL encoding, parentheses inside the body).
  const fileEnd = trySticky(FILE_URI_TOKEN_RE);
  if (fileEnd > 0) return fileEnd;
  // Priority 3: Windows drive path.
  if (isDriveLeftBoundaryOk(text, index)) {
    const driveEnd = trySticky(WINDOWS_DRIVE_TOKEN_RE);
    if (driveEnd > 0) return driveEnd;
  }
  // Priority 4: UNC (raw double backslash or mdast-unescaped single backslash).
  const uncEnd = trySticky(UNC_TOKEN_RE);
  if (uncEnd > 0) return uncEnd;
  // Priority 5: home directory.
  if (isHomeLeftBoundaryOk(text, index)) {
    const homeEnd = trySticky(HOME_TOKEN_RE);
    if (homeEnd > 0) return homeEnd;
  }
  // Priority 6: POSIX absolute path with at least two non-empty segments.
  if (text[index] === "/" && isPosixLeftBoundaryOk(text, index)) {
    const posixEnd = trySticky(POSIX_TOKEN_RE);
    if (posixEnd > 0) return posixEnd;
  }
  return -1;
}

function safeVisiblePathReplacement(token: string): string {
  const safe = safeVisiblePathBasename(token);
  return safe.length > 0 ? safe : "图片";
}

/**
 * R257 r3 / R2-B1+B2 root rewrite: protocol-first single-pass visible path sanitizer.
 * Non-local URIs and ordinary prose are preserved exactly; only real local path/file tokens are
 * replaced by their safe basename so raw paths can never reach chat alt or QA body.
 */
export function sanitizeVisiblePathTokens(raw: string | null | undefined): string {
  const text = String(raw ?? "");
  if (text.length === 0) return "";
  let out = "";
  let i = 0;
  while (i < text.length) {
    // Priority 1: non-local URI protocols (whole segment copied verbatim).
    const uriLength = matchNonLocalUriLength(text, i);
    if (uriLength > 0) {
      out += text.slice(i, i + uriLength);
      i += uriLength;
      continue;
    }
    // Paired angle brackets are only stripped when they wrap a REAL local path/file token.
    if (text[i] === "<") {
      const innerEnd = matchLocalPathTokenEnd(text, i + 1);
      if (innerEnd > i + 1 && text[innerEnd] === ">") {
        out += safeVisiblePathReplacement(text.slice(i + 1, innerEnd));
        i = innerEnd + 1;
        continue;
      }
      out += "<";
      i += 1;
      continue;
    }
    const localEnd = matchLocalPathTokenEnd(text, i);
    if (localEnd > i) {
      out += safeVisiblePathReplacement(text.slice(i, localEnd));
      i = localEnd;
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

/** HTML void elements (never open a raw-HTML scope). */
const HTML_VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr", "bgsound", "frame", "image",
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
        else if (!tag.selfClosing && !HTML_VOID_TAGS.has(tag.name)) openHtmlTags.push(tag.name);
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

function plainTextOf(root: AstNode): string {
  let out = "";
  const stack: AstNode[] = [...(root.children ?? [])].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "text" || node.type === "inlineCode" || node.type === "code") {
      if (typeof node.value === "string") out += node.value;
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
  return sanitizeVisiblePathTokens(out);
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
function readableTextWithImagePlaceholders(root: AstNode): string {
  let out = "";
  const stack: AstNode[] = [...(root.children ?? [])].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "text" || node.type === "inlineCode" || node.type === "code") {
      if (typeof node.value === "string") out += node.value;
      continue;
    }
    if (node.type === "image" || node.type === "imageReference") {
      const readable = readablePlaceholderAlt(sanitizeVisiblePathTokens(node.alt ?? ""));
      out += `[图片：${readable.length > 0 ? readable : "未提供说明"}]`;
      continue;
    }
    if (node.children && node.children.length > 0) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]!);
    }
  }
  return sanitizeVisiblePathTokens(out);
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

function parseChatMarkdown(markdown: string): ParsedChatMarkdown {
  const root = fromMarkdown(markdown, {
    extensions: [gfmTable(), math()],
    mdastExtensions: [gfmTableFromMarkdown(), mathFromMarkdown()],
  }) as unknown as AstNode;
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
      rawLabel = node.alt ?? "";
    } else if (node.type === "imageReference") {
      kind = "inline_image";
      rawDestination = typeof node.identifier === "string" ? parsed.definitions.get(node.identifier) ?? null : null;
      rawLabel = node.alt ?? "";
    } else if (node.type === "link") {
      kind = "link";
      if (isAutolinkLinkNode(markdown, node)) continue;
      if (containsImageDescendant(node)) continue;
      if (typeof node.url !== "string") continue;
      rawDestination = node.url;
      rawLabel = plainTextOf(node);
    } else if (node.type === "linkReference") {
      kind = "link";
      if (containsImageDescendant(node)) continue;
      if (typeof node.identifier !== "string") continue;
      rawDestination = parsed.definitions.get(node.identifier) ?? null;
      rawLabel = plainTextOf(node);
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
          linkWrapper = { start: wrapperStart, end: wrapperEnd, text: readableTextWithImagePlaceholders(ancestor) };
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
  if (typeof markdown !== "string" || markdown.length === 0) return { occurrences: [], definitions: [], htmlRanges: [], protectedRanges: [] };
  const parsed = parseChatMarkdown(markdown);
  const protectedRanges: Array<{ start: number; end: number }> = [...parsed.slashMathRanges];
  const htmlRanges: Array<{ start: number; end: number }> = [];
  for (const node of walk(parsed.root)) {
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;
    if (typeof start !== "number" || typeof end !== "number" || end <= start) continue;
    if (node.type === "html") htmlRanges.push({ start, end });
    if (node.type === "code" || node.type === "inlineCode" || node.type === "math" || node.type === "inlineMath") protectedRanges.push({ start, end });
  }
  protectedRanges.sort((a, b) => a.start - b.start);
  htmlRanges.sort((a, b) => a.start - b.start);
  return {
    occurrences: collectOccurrencesFromParsed(markdown, parsed),
    definitions: collectDefinitionRanges(parsed.root),
    htmlRanges,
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
 * Inline raw HTML is tracked with a REAL streaming code-element stack over ALL descendants (not a
 * direct-parent check): the code tag set is strictly {code, pre, kbd, samp, var}. While that stack
 * is non-empty (even when the delimiter text sits inside `**strong**` / `*emphasis*` / links), no
 * `\(`/`\[`/`\)`/`\]` is recognized. Non-code tags (svg/script/style/img/iframe/…) never touch the
 * stack, so math containing harmless or dangerous non-code tags keeps pairing normally. The stack
 * resets at every block/paragraph boundary; unmatched openers still fail closed through EOF.
 * Delimiters pair across text nodes/paragraphs in document order for the common inline case.
 */
const INLINE_HTML_CODE_TAGS = new Set(["code", "pre", "kbd", "samp", "var"]);

function collectSlashMathRanges(root: AstNode, originalMarkdown: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const openers: Array<{ kind: "(" | "["; start: number }> = [];
  const codeHtmlStack: string[] = [];
  const stack: AstNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (BLOCK_BOUNDARY_NODE_TYPES.has(node.type)) codeHtmlStack.length = 0;
    if (node.type === "html" && typeof node.value === "string") {
      forEachHtmlTag(node.value, tag => {
        if (!INLINE_HTML_CODE_TAGS.has(tag.name)) return;
        if (tag.closing) popMatchingHtmlTag(codeHtmlStack, tag.name);
        else if (!tag.selfClosing) codeHtmlStack.push(tag.name);
      });
    } else if (node.type === "text" && codeHtmlStack.length === 0) {
      // R1-S2: harmless inline HTML keeps pairing active; any code-tag ancestor is excluded above.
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
