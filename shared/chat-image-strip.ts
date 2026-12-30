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
 * R257 r2 / R1-M1: any file:/// or absolute path (Windows drive, UNC, POSIX) embedded in visible
 * link/wrapper text is replaced by its safe basename so raw paths can never reach chat alt or QA body.
 */
export function sanitizeVisiblePathTokens(raw: string | null | undefined): string {
  const text = String(raw ?? "");
  if (text.length === 0) return "";
  return text.replace(
    /file:\/\/[^\s<>\[\]"']+|[A-Za-z]:[\\/][^\s<>\[\]"']*|\\\\[^\s<>\[\]"']+|(?:^|(?<=[\s(<\["']))\/[^\s<>\[\]"']+\/[^\s<>\[\]"']*/gi,
    token => {
      const safe = safeVisiblePathBasename(token);
      return safe.length > 0 ? safe : "图片";
    },
  );
}

/** R257 r2 / R1-M1: normalized path-free alt/body label for pure local raster links. */
export function sanitizeLinkVisibleText(raw: string | null | undefined): string {
  // Residual raw HTML labels keep literal angle brackets around autolinks; never emit them as markup.
  return cleanAlt(sanitizeVisiblePathTokens(raw).replace(/[<>]/g, " "));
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

/**
 * Conservative raw-HTML boundary on top of pure mdast node types (no HTML lexing/regexes):
 * mdast emits block HTML as a leaf `html` node, but inline raw tags inside a paragraph/table cell
 * are sibling `html` nodes and Markdown-looking text between them is still parsed. We treat any
 * non-root inline container that directly contains a raw `html` child as opaque for discovery,
 * so `<code>![fake](…)</code>` or `<span>![fake](…)</span>` cannot become a tile. This may skip a
 * real image sharing a paragraph with inline HTML (accepted false negative: same policy as host
 * raw HTML being private/unreplicated). Definitions are still collected from ordinary AST nodes.
 */
function* walkConservative(root: AstNode): Generator<{ node: AstNode; htmlOpaque: boolean; ancestors: readonly AstNode[] }> {
  const stack: Array<{ node: AstNode; htmlOpaque: boolean; ancestors: readonly AstNode[] }> = [{ node: root, htmlOpaque: false, ancestors: [] }];
  while (stack.length > 0) {
    const { node, htmlOpaque, ancestors } = stack.pop()!;
    yield { node, htmlOpaque, ancestors };
    const children = node.children;
    if (!children || children.length === 0) continue;
    const inlineHtmlBoundary = node !== root && children.some(child => child.type === "html");
    const childAncestors = [...ancestors, node];
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push({ node: children[i]!, htmlOpaque: htmlOpaque || inlineHtmlBoundary, ancestors: childAncestors });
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
 * R1B (host adaptMarkdownMath parity for slash delimiters; NOT a copy of private code):
 * Paseo 0.22.4 hides `\(…\)` and `\[…\]` math ranges from final image collection. Canonical
 * micromark math only recognizes dollar forms, so we conservatively derive slash-delimiter ranges
 * from mdast `text` node raw source positions only. Text inside code/inlineCode/html/math nodes is
 * never a `text` child (or is under the htmlOpaque boundary), so a delimiter merely quoted in code
 * cannot open/close math. Delimiters pair across text nodes/paragraphs in document order for the
 * common inline case; any unmatched opener fails closed through EOF. We intentionally do not parse
 * TeX, validate escapes beyond raw `\\(`/`\\[` pairs, or reproduce the host's private full scanner.
 */
function collectSlashMathRanges(root: AstNode, originalMarkdown: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const openers: Array<{ kind: "(" | "["; start: number }> = [];
  const rawHtmlCodeLikeTags = /^<\/?\s*(?:code|pre|kbd|samp|script|style|textarea|iframe|svg|math|object|embed|template)\b/i;
  for (const { node, htmlOpaque, ancestors } of walkConservative(root)) {
    // R1-S2: harmless inline HTML (e.g. `<b>`) must not disable slash-math pairing protection.
    if (node.type !== "text") continue;
    // Existing R1B contract: raw HTML code-like elements are opaque, so delimiters written inside
    // `<code>\(</code>` never open a formula. Only harmless inline HTML keeps pairing active.
    if (htmlOpaque) {
      const container = ancestors[ancestors.length - 1];
      const codeLikeRawHtml = container?.children?.some(child =>
        child.type === "html" && typeof child.value === "string" && rawHtmlCodeLikeTags.test(child.value.trim()));
      if (codeLikeRawHtml) continue;
    }
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;
    if (typeof start !== "number" || typeof end !== "number" || start < 0 || end <= start) continue;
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
