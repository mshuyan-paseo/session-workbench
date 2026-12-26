import type { StoredChoiceCard } from "../../shared/choices.ts";
import type { QaRenderedBlock, QaRenderedRound } from "../../shared/qa-contract.ts";
import { decodeLocalImageDestination } from "./images.ts";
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
const RASTER_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp)$/i;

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
  kind: "markdown" | "html_img";
}

function cleanDest(raw: string): string {
  let d = raw.trim();
  if (d.startsWith("<") && d.endsWith(">")) d = d.slice(1, -1).trim();
  return d;
}

/** 把引用式图片 `![alt][id]` 归一为内联形态（定义行不再展示），保持其余文字原样。 */
function expandReferenceImages(text: string): string {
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

function findImageEvents(text: string): TextEvent[] {
  const events: TextEvent[] = [];
  const inlineImageRe = /!\[([^\]]*)\]\(\s*(<[^>]+>|[^\s)]+)(?:\s+["'][^"']*["'])?\s*\)/g;
  for (const m of text.matchAll(inlineImageRe)) {
    const dest = cleanDest(m[2]!);
    const decoded = decodeLocalImageDestination(dest);
    const eligible = decoded.ok && isRasterPath(decoded.path);
    events.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, alt: m[1] ?? "", dest, eligible, kind: "markdown" });
  }
  const linkRe = /\[([^\]]+)\]\(\s*(<[^>]+>|[^\s)]+)(?:\s+["'][^"']*["'])?\s*\)/g;
  for (const m of text.matchAll(linkRe)) {
    const start = m.index ?? 0;
    if (start > 0 && text[start - 1] === "!") continue; // 已由图片规则处理
    if (events.some(e => start >= e.start && start < e.end)) continue;
    const dest = cleanDest(m[2]!);
    const decoded = decodeLocalImageDestination(dest);
    if (!decoded.ok || !isRasterPath(decoded.path)) continue;
    events.push({ start, end: start + m[0].length, alt: m[1] ?? "", dest, eligible: true, kind: "markdown" });
  }
  // R145-r2 D11：原始 HTML <img> 永不交给 Markdown 渲染器（含远程 src / onerror 等），统一替换为安全纯文本占位。
  const htmlImgRe = /<img\b[^>]*>/gi;
  for (const m of text.matchAll(htmlImgRe)) {
    const start = m.index ?? 0;
    if (events.some(e => start >= e.start && start < e.end)) continue;
    const tag = m[0];
    const altMatch = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const alt = altMatch?.[1] ?? altMatch?.[2] ?? altMatch?.[3] ?? "";
    events.push({ start, end: start + tag.length, alt, dest: "", eligible: false, kind: "html_img" });
  }
  events.sort((a, b) => a.start - b.start);
  return events;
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
    rendered: { turnId: round.turnId, producedAt: round.producedAt, blocks: ctx.blocks },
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
