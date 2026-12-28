import type { StoredChoiceCard } from "../../shared/choices.ts";
import type { QaRenderedBlock, QaRenderedRound } from "../../shared/qa-contract.ts";
import {
  cleanDest, decodeLocalImageDestination, expandReferenceImages, findCodeRanges,
  isLocalRasterPath as isRasterPath, isProtectedIndex, overlapsProtected, scanMarkdownImages, type CodeRange,
} from "../../shared/markdown-local-images.ts";
export { isEscapedAt } from "../../shared/markdown-local-images.ts";
import { sha256Hex, type ArchivedRound, type ArchivedTopic } from "./archive.ts";

/**
 * 服务端原文 → 客户端展示块（纯函数）。
 * 原文 Markdown 不被摘要/改写：仅在图片语法位置拆出 image 块，其余文字原样保留；
 * 每主题最多 16 个 image 引用，超出后保留原文文本。imgRef 为不透明短令牌，客户端永不见路径。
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

const MAX_IMAGES_PER_TOPIC = 16;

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
    const decoded = decodeLocalImageDestination(dest);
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
      // 远程/非本机栅格 Markdown 图、原始 HTML <img>、以及 16 图展示预算耗尽后的本地图：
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

/** 渲染单个归档回合；blocks 下标即图像 RPC 的位置（服务端据此重新校验，不信任客户端路径）。 */
export function renderArchivedRound(
  agentId: string,
  topicId: string,
  round: ArchivedRound,
  cards: Readonly<Record<string, StoredChoiceCard>> | undefined,
  imageBudget: { remaining: number },
): { rendered: QaRenderedRound; sources: RenderedImageSource[] } {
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

export function renderArchivedTopic(topic: ArchivedTopic, cards: Readonly<Record<string, StoredChoiceCard>> | undefined): RenderTopicResult {
  const imageBudget = { remaining: MAX_IMAGES_PER_TOPIC };
  const rounds: QaRenderedRound[] = [];
  const imageSources: RenderedImageSource[] = [];
  const ordered = [...topic.rounds].sort((a, b) => {
    const ai = topic.allTurnIds.indexOf(a.turnId);
    const bi = topic.allTurnIds.indexOf(b.turnId);
    return (ai < 0 ? Number.MAX_SAFE_INTEGER : ai) - (bi < 0 ? Number.MAX_SAFE_INTEGER : bi);
  });
  for (const round of ordered) {
    const { rendered, sources } = renderArchivedRound(topic.agentId, topic.topicId, round, cards, imageBudget);
    rounds.push(rendered);
    imageSources.push(...sources);
  }
  return { rounds, imageSources };
}
