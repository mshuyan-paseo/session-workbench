import { matchChoiceToolCall, type ChoiceCardInput } from "../../shared/choices.ts";

/**
 * R145 原文抽取/降噪（纯函数，零宿主/文件副作用）。
 *
 * 白名单：只保留 user_message（经降噪后仍有真实内容/附件/真实选择回传）与 assistant_message 原文；
 * reasoning/todo/error/notification/compaction/provider_switch/plugin/tool_call 全部剔除出原文。
 * tool_call 仅在服务端用 completed && error==null 的 request_user_choices 叫调用做卡绑定。
 */

export interface UploadedImageLike {
  id?: string;
  fileName?: string;
  mimeType?: string;
  size?: number;
  /** 仅服务端内部用于取图；绝不下发给客户端。 */
  path?: string;
}

export interface ExtractedUserAction {
  cardId?: string;
  action: string;
  selectedIds: string[];
  note?: string;
}

export interface ExtractedUserPart {
  text?: string;
  messageId?: string;
  clientMessageId?: string;
  images?: UploadedImageLike[];
  userAction?: ExtractedUserAction;
}

export interface ExtractedAssistantPart {
  text: string;
  messageId?: string;
}

export interface CompletedChoiceCall {
  callId: string;
  input: ChoiceCardInput;
  inputKey: string;
  order: number;
}

export interface ExtractedTurn {
  turnId: string;
  user: ExtractedUserPart[];
  assistant: ExtractedAssistantPart[];
  hasRealUser: boolean;
  completedChoiceCalls: CompletedChoiceCall[];
}

export interface NoiseStripResult {
  text: string;
  changed: boolean;
  hasRealContent: boolean;
}

const NOISE_MESSAGE_ID_PREFIXES = [
  "session-workbench:goal-",
  "session-workbench:ask-without-card-wake:",
  "cho-elastic-wake-",
  "cho-remote-wake-",
  "cross-host-orchestrator:",
];

function isProgrammaticMessageId(messageId: string | undefined): boolean {
  if (typeof messageId !== "string" || messageId.length === 0) return false;
  // 真实用户点击回传与专注页追问是人为输入，不在自动提醒命名空间内。
  if (messageId.startsWith("session-workbench:choices:") || messageId.startsWith("session-workbench:qa:")) return false;
  return NOISE_MESSAGE_ID_PREFIXES.some(prefix => messageId.startsWith(prefix));
}

const TEMPLATE_TITLES = [
  /^【会话目标】/,
  /^【会话目标续跑/,
  /^【会话需求】/,
  /^【需求看守】/,
  /^【需求提醒】/,
  /^【跨会话目标接力】/,
  /^【提问未发卡\s*·\s*自检】/,
];

/** 整条文本是否为已知程序生成模板（不是只要行首出现关键词就删真实用户引用）。 */
export function isKnownInjectedTemplate(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  if (TEMPLATE_TITLES.some(re => re.test(trimmed))) return true;
  if (trimmed.startsWith("[跨主机实时负载]") || trimmed.startsWith("[跨主机弹性调度]")) {
    const hasTemplateBody = /仅会话数观测|共\s*\d+\s*台|可承接主机提醒|若无待派任务可忽略本提醒|【可承接主机提醒】|可达在线主机/.test(trimmed);
    if (hasTemplateBody) return true;
  }
  return false;
}

/** 剥离 XML 成对噪音块（支持同名嵌套/跨行/属性/多块），保留块外真实文字。 */
function stripTagBlocks(input: string, tag: string): { text: string; changed: boolean } {
  const openRe = new RegExp(`<${tag}\\b[^>]*>`, "gi");
  const closeRe = new RegExp(`</${tag}\\s*>`, "gi");
  interface Token { kind: "open" | "close" | "self"; start: number; end: number }
  const tokens: Token[] = [];
  for (const m of input.matchAll(openRe)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    tokens.push({ kind: /\/\s*>$/.test(m[0]) ? "self" : "open", start, end });
  }
  for (const m of input.matchAll(closeRe)) {
    const start = m.index ?? 0;
    tokens.push({ kind: "close", start, end: start + m[0].length });
  }
  tokens.sort((a, b) => a.start - b.start);
  const ranges: Array<{ start: number; end: number }> = [];
  const stack: Array<{ start: number }> = [];
  for (const token of tokens) {
    if (token.kind === "self") continue;
    if (token.kind === "open") {
      if (stack.length < 16) stack.push({ start: token.start });
      continue;
    }
    const opened = stack.pop();
    if (!opened) continue;
    if (stack.length === 0) ranges.push({ start: opened.start, end: token.end });
  }
  // 未闭合的开标签保守移除到文本末尾（系统注入不得泄漏为原文）。
  for (const leftover of stack) ranges.push({ start: leftover.start, end: input.length });
  if (ranges.length === 0) return { text: input, changed: false };
  ranges.sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  for (const r of ranges) {
    if (r.start < cursor) { cursor = Math.max(cursor, r.end); continue; }
    out += input.slice(cursor, r.start);
    cursor = r.end;
  }
  out += input.slice(cursor);
  return { text: out, changed: true };
}

/** 解析尾部连续 Paseo 原生 <paseo-message .../> 信封：非 user-message 整段丢弃，user-message 只留声明正文。 */
function parseTrailingEnvelopes(input: string): { rest: string; kept: string[]; changed: boolean } {
  let rest = input;
  const kept: string[] = [];
  let changed = false;
  for (let round = 0; round < 24; round += 1) {
    const m = /<paseo-message\b([^>]*?)\/>\s*$/.exec(rest);
    if (!m) break;
    const attrs = m[1] ?? "";
    const kind = /\bkind\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1] ?? "";
    const lengthRaw = /\blength\s*=\s*["']?(\d+)["']?/.exec(attrs)?.[1];
    const markerStart = m.index;
    let contentStart = markerStart;
    if (lengthRaw !== undefined) {
      const length = Number(lengthRaw);
      if (!Number.isFinite(length) || length < 0) break;
      contentStart = markerStart - length;
      if (contentStart < 0) break;
    } else if (kind === "user-message") {
      break;
    }
    const content = rest.slice(contentStart, markerStart);
    rest = rest.slice(0, contentStart);
    changed = true;
    if (kind === "user-message") kept.unshift(content);
    // agent-message / agent-notification / schedule / change-request-update 等整段丢弃。
  }
  return { rest, kept, changed };
}

/**
 * 用户原文降噪（纯函数）：
 * 1) messageId 命中已知自动提醒命名空间整条丢弃；
 * 2) 尾部原生信封 + XML 噪音块剥离；
 * 3) 已知模板整条丢弃；真实用户引用/混合文字保留。
 */
export function stripInjectedNoise(rawText: string, options: { messageId?: string } = {}): NoiseStripResult {
  const input = typeof rawText === "string" ? rawText : "";
  if (input.length === 0) return { text: "", changed: false, hasRealContent: false };
  if (isProgrammaticMessageId(options.messageId)) return { text: "", changed: true, hasRealContent: false };
  let changed = false;
  let text = input;
  const env = parseTrailingEnvelopes(text);
  if (env.changed) {
    changed = true;
    text = env.rest + env.kept.join("");
  }
  for (const tag of ["agent-notification", "paseo-message", "paseo-system"]) {
    for (let round = 0; round < 8; round += 1) {
      const stripped = stripTagBlocks(text, tag);
      if (!stripped.changed) break;
      text = stripped.text;
      changed = true;
    }
  }
  const residualSelfClosing = text.replace(/<paseo-message\b[^>]*\/>/gi, "");
  if (residualSelfClosing !== text) { text = residualSelfClosing; changed = true; }
  if (isKnownInjectedTemplate(text)) return { text: "", changed: true, hasRealContent: false };
  if (text.trim().length === 0) return { text: "", changed, hasRealContent: false };
  return { text, changed, hasRealContent: true };
}

const CHOICE_FENCE_RE = /<session-workbench-choices submitted>\s*([\s\S]*?)\s*<\/session-workbench-choices>/;

/** 解析用户点击选择产生的机器回传围栏为结构化 userAction（不把围栏当正文）。 */
export function parseChoiceSubmitFence(rawText: string): ExtractedUserAction | null {
  if (typeof rawText !== "string") return null;
  const m = CHOICE_FENCE_RE.exec(rawText);
  if (!m) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(m[1]!); } catch { return null; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (typeof rec.action !== "string" || rec.action.length === 0) return null;
  const selectedIds = Array.isArray(rec.selectedIds) ? rec.selectedIds.filter((id): id is string => typeof id === "string") : [];
  const note = typeof rec.note === "string" && rec.note.length > 0 ? rec.note : undefined;
  const cardId = typeof rec.cardId === "string" && rec.cardId.length > 0 ? rec.cardId : undefined;
  return { ...(cardId !== undefined ? { cardId } : {}), action: rec.action, selectedIds, ...(note !== undefined ? { note } : {}) };
}

function normalizeImages(raw: unknown): UploadedImageLike[] {
  if (!Array.isArray(raw)) return [];
  const images: UploadedImageLike[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.path !== "string" || rec.path.length === 0) continue;
    images.push({
      ...(typeof rec.id === "string" ? { id: rec.id } : {}),
      ...(typeof rec.fileName === "string" ? { fileName: rec.fileName } : {}),
      ...(typeof rec.mimeType === "string" ? { mimeType: rec.mimeType } : {}),
      ...(typeof rec.size === "number" && Number.isFinite(rec.size) ? { size: rec.size } : {}),
      path: rec.path,
    });
  }
  return images;
}

function entryTurnId(entry: any): string | null {
  return typeof entry?.turnId === "string" ? entry.turnId : null;
}

/** 从时间线 wire entries 抽取单个回合的真实原文与成功选择题调用（严格按 turnId/seq 去重排序）。 */
export function extractTurnContext(entries: readonly unknown[], turnId: string): ExtractedTurn {
  const list: Array<{ seq: number; seqEnd: number; item: Record<string, unknown>; index: number }> = [];
  const seen = new Set<string>();
  entries.forEach((rawEntry, index) => {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return;
    const entry = rawEntry as Record<string, unknown>;
    if (entryTurnId(entry) !== turnId) return;
    const item = entry.item;
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const seq = typeof entry.seqStart === "number" && Number.isFinite(entry.seqStart) ? entry.seqStart : index;
    const seqEnd = typeof entry.seqEnd === "number" && Number.isFinite(entry.seqEnd) ? entry.seqEnd : seq;
    const type = typeof (item as Record<string, unknown>).type === "string" ? String((item as Record<string, unknown>).type) : "";
    const dedupeKey = `${turnId}:${seq}:${seqEnd}:${type}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    list.push({ seq, seqEnd, item: item as Record<string, unknown>, index });
  });
  list.sort((a, b) => a.seq - b.seq || a.seqEnd - b.seqEnd || a.index - b.index);

  const user: ExtractedUserPart[] = [];
  const assistant: ExtractedAssistantPart[] = [];
  const completedChoiceCalls: CompletedChoiceCall[] = [];

  for (const { item } of list) {
    const type = item.type;
    if (type === "user_message") {
      const rawText = typeof item.text === "string" ? item.text : "";
      const messageId = typeof item.messageId === "string" && item.messageId.length > 0 ? item.messageId : undefined;
      const clientMessageId = typeof item.clientMessageId === "string" && item.clientMessageId.length > 0 ? item.clientMessageId : undefined;
      const images = normalizeImages(item.images);
      const userAction = parseChoiceSubmitFence(rawText) ?? undefined;
      let textCandidate = rawText;
      if (userAction) {
        const before = textCandidate.replace(CHOICE_FENCE_RE, "");
        // 去掉 buildChoiceSubmitMessage 的机器指引行（不属于人类原文）。
        textCandidate = before.split(/\r?\n/).filter(line => !line.trim().startsWith("用户已在确认卡片上完成选择或回答")).join("\n");
      }
      const noise = stripInjectedNoise(textCandidate, { messageId: messageId ?? clientMessageId });
      if (userAction) {
        const residual = noise.hasRealContent ? noise.text : "";
        user.push({
          ...(residual.length > 0 ? { text: residual } : {}),
          ...(messageId !== undefined ? { messageId } : {}),
          ...(clientMessageId !== undefined ? { clientMessageId } : {}),
          ...(images.length > 0 ? { images } : {}),
          userAction,
        });
      } else if (noise.hasRealContent || images.length > 0) {
        user.push({
          ...(noise.hasRealContent ? { text: noise.text } : {}),
          ...(messageId !== undefined ? { messageId } : {}),
          ...(clientMessageId !== undefined ? { clientMessageId } : {}),
          ...(images.length > 0 ? { images } : {}),
        });
      }
      continue;
    }
    if (type === "assistant_message") {
      const text = typeof item.text === "string" ? item.text : "";
      if (text.trim().length === 0) continue;
      const messageId = typeof item.messageId === "string" && item.messageId.length > 0 ? item.messageId : undefined;
      assistant.push({ text, ...(messageId !== undefined ? { messageId } : {}) });
      continue;
    }
    if (type === "tool_call") {
      const matched = matchChoiceToolCall(item);
      if (!matched) continue;
      const callId = typeof item.callId === "string" ? item.callId : "";
      if (callId.length === 0 || callId.length > 256 || /[\u0000-\u001f\u007f]/.test(callId)) continue;
      completedChoiceCalls.push({ callId, input: matched.input, inputKey: matched.inputKey, order: completedChoiceCalls.length });
    }
  }
  const hasRealUser = user.some(part => part.userAction !== undefined || (part.images?.length ?? 0) > 0 || (typeof part.text === "string" && part.text.trim().length > 0));
  return { turnId, user, assistant, hasRealUser, completedChoiceCalls };
}

/** 按 inputKey + 完成顺序一一配对成功调用与草稿；每 call 唯一绑定一张卡，多余/不匹配草稿为孤儿。 */
export function pairDraftsWithCalls<T extends { cardId: string; inputKey: string }>(
  drafts: readonly T[],
  calls: readonly { callId: string; inputKey: string }[],
): Array<{ draft: T; callId: string }> {
  const usedDrafts = new Set<string>();
  const usedCalls = new Set<string>();
  const pairs: Array<{ draft: T; callId: string }> = [];
  for (const call of calls) {
    if (usedCalls.has(call.callId)) continue;
    const draft = drafts.find(d => !usedDrafts.has(d.cardId) && d.inputKey === call.inputKey);
    if (!draft) continue;
    usedDrafts.add(draft.cardId);
    usedCalls.add(call.callId);
    pairs.push({ draft, callId: call.callId });
  }
  return pairs;
}
