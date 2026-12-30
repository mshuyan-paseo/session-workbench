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

interface AstNode {
  type: string;
  url?: string | null;
  alt?: string | null;
  identifier?: string | null;
  children?: readonly AstNode[];
  position?: { start?: { offset?: number | null }; end?: { offset?: number | null } } | null;
}

function cleanAlt(raw: string | null | undefined): string {
  // mdast already decodes escapes/entities in `alt`; only normalize whitespace and bound size.
  return Array.from((raw ?? "").replace(/\s+/g, " ").trim()).slice(0, CHAT_IMAGE_STRIP_ALT_MAX_CODE_POINTS).join("");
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
function* walkConservative(root: AstNode): Generator<{ node: AstNode; htmlOpaque: boolean }> {
  const stack: Array<{ node: AstNode; htmlOpaque: boolean }> = [{ node: root, htmlOpaque: false }];
  while (stack.length > 0) {
    const { node, htmlOpaque } = stack.pop()!;
    yield { node, htmlOpaque };
    const children = node.children;
    if (!children || children.length === 0) continue;
    const inlineHtmlBoundary = node !== root && children.some(child => child.type === "html");
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push({ node: children[i]!, htmlOpaque: htmlOpaque || inlineHtmlBoundary });
  }
}

/** R1B: image nodes only, excluding the conservative inline-raw-HTML boundary. */
function* walkImageNodes(root: AstNode): Generator<AstNode> {
  for (const { node, htmlOpaque } of walkConservative(root)) {
    if (!htmlOpaque && (node.type === "image" || node.type === "imageReference")) yield node;
  }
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
  for (const { node, htmlOpaque } of walkConservative(root)) {
    if (htmlOpaque || node.type !== "text") continue;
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
  const root = fromMarkdown(markdown, {
    extensions: [gfmTable(), math()],
    mdastExtensions: [gfmTableFromMarkdown(), mathFromMarkdown()],
  }) as unknown as AstNode;
  const slashMathRanges = collectSlashMathRanges(root, markdown);
  const insideSlashMath = (offset: number | null | undefined): boolean => {
    if (typeof offset !== "number") return true; // no source position => cannot clear the node, fail closed
    return slashMathRanges.some(range => offset >= range.start && offset < range.end);
  };
  // First collect parsed definitions only. Definitions inside code/inlineCode/html/math never
  // become `definition` nodes. CommonMark identifiers are already Unicode-normalized lowercase.
  const definitions = new Map<string, string>();
  for (const node of walk(root)) {
    if (node.type !== "definition" || typeof node.identifier !== "string" || typeof node.url !== "string") continue;
    if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url); // first definition wins
  }
  const seen = new Set<string>();
  const all: ChatStripImageCandidate[] = [];
  let distinct = 0;
  for (const node of walkImageNodes(root)) {
    let rawDestination: string | null = null;
    let rawAlt: string | null | undefined;
    if (node.type === "image" && typeof node.url === "string") {
      rawDestination = node.url;
      rawAlt = node.alt;
    } else if (node.type === "imageReference" && typeof node.identifier === "string") {
      // Only resolved references are candidates; unresolved labels remain ordinary text/AST nodes.
      rawDestination = definitions.get(node.identifier) ?? null;
      rawAlt = node.alt;
    } else continue;
    if (rawDestination === null) continue;
    if (insideSlashMath(node.position?.start?.offset)) continue;
    // The ONLY percent decoding in the whole chain. Store the decoded normalized path.
    // R254 / REQ-122: workspace-relative raster candidates are allowed; absolute paths keep the legacy rule.
    const decoded = decodeWorkspaceLocalImageDestination(rawDestination);
    if (!decoded.ok || !isLocalRasterPath(decoded.path)) continue;
    // R1-S-01: strip-only dedupe normalization folds repeated separators and case. Decoded path
    // itself is never rewritten, so returned destination preserves the first occurrence's path.
    const key = localImageDedupeKey(decoded.path);
    if (seen.has(key)) continue;
    seen.add(key);
    if (distinct < CHAT_IMAGE_STRIP_MAX_TRACKED) {
      all.push({ index: all.length, destination: decoded.path, relative: decoded.relative, alt: cleanAlt(rawAlt) });
    }
    distinct += 1;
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
