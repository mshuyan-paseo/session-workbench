import { matchChoiceToolCall, type ChoiceCardInput } from "../../shared/choices.ts";
import { QA_MARK_TOOL, qaMarkInputKey, qaMarkTopicInputSchema, type QaMarkTopicInput } from "../../shared/qa-contract.ts";

/**
 * R145 原文抽取/降噪（纯函数，零宿主/文件副作用）。
 *
 * 白名单：只保留 user_message（经降噪后仍有真实内容/附件/真实选择回传）与 assistant_message 原文；
 * reasoning/todo/error/notification/compaction/provider_switch/plugin/tool_call 全部剔除出原文。
 * tool_call 仅在服务端用 completed && error==null 的 request_user_choices / mark_qa_topic 调用做卡绑定与问答入栏证据。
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

export interface CompletedQaMarkCall {
  callId: string;
  input: QaMarkTopicInput;
  inputKey: string;
  order: number;
}

export interface ExtractedTurn {
  turnId: string;
  user: ExtractedUserPart[];
  assistant: ExtractedAssistantPart[];
  hasRealUser: boolean;
  completedChoiceCalls: CompletedChoiceCall[];
  completedQaMarks: CompletedQaMarkCall[];
  /** R162-r2 M2：timeline 中存在明确非成功终态（failed/canceled/error/aborted 或带 error）的 mark_qa_topic 调用。 */
  terminalFailedQaMark: boolean;
}

export interface NoiseStripResult {
  text: string;
  changed: boolean;
  hasRealContent: boolean;
}

const NOISE_MESSAGE_ID_PREFIXES = [
  "session-workbench:goal-",
  // R186 历史兼容：R125「提问未发卡 · 自检」提醒已彻底退役且不再投递；仅保留旧 messageId 命名空间识别，
  // 防止升级前已写入时间线的旧自检消息被当成真实用户输入混进问答栏（最小识别面，绝不用于新提醒）。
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

/**
 * 整条文本是否为已知程序生成模板：标题前缀只是必要条件，必须同时命中真实模板正文特征；
 * 用户正常提问「【会话目标】为什么不更新？」「【提问未发卡 · 自检】是什么」绝不整条丢弃。
 */
export function isKnownInjectedTemplate(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  if (/^【会话目标】/.test(trimmed)) {
    return /接力继续|你有一个进行中的目标|自动续跑|继续执行(?:会话)?目标|<\/?session-goal>|目标模式/.test(trimmed);
  }
  if (/^【会话目标续跑/.test(trimmed)) {
    return /继续执行|自动继续|<\/?session-goal>|目标模式|无需重复|执行以下|续跑正文/.test(trimmed);
  }
  if (/^【(?:会话需求|需求看守|需求提醒|跨会话目标接力)】/.test(trimmed)) {
    return /继续推进|已停滞|未关闭|请继续|执行需求|需求模式|跨会话接力|自动提醒正文|无需重复/.test(trimmed);
  }
  // R186 历史兼容：同上，仅识别旧版自检模板正文（标题 + 真实模板特征）防止旧消息混进问答栏；
  // 用户正常提问「【提问未发卡 · 自检】是什么/为什么」没有模板正文特征，必须原样保留。
  if (/^【提问未发卡\s*·\s*自检】/.test(trimmed)) {
    return /漏发卡|request_user_choices|需要发卡|自检提醒|自检正文/.test(trimmed);
  }
  if (trimmed.startsWith("[跨主机实时负载]") || trimmed.startsWith("[跨主机弹性调度]")) {
    const hasTemplateBody = /仅会话数观测|共\s*\d+\s*台|可承接主机提醒|若无待派任务可忽略本提醒|【可承接主机提醒】|可达在线主机/.test(trimmed);
    if (hasTemplateBody) return true;
  }
  return false;
}

/** 剥离整段边界上的真实 XML 注入噪音块（独立成行/整段）；问句正文里引用的标签片段保留。 */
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
  const isBoundaryStart = (start: number): boolean => {
    let i = start - 1;
    while (i >= 0 && (input[i] === " " || input[i] === "\t" || input[i] === "\r")) i -= 1;
    return i < 0 || input[i] === "\n";
  };
  const isBoundaryEnd = (end: number): boolean => {
    let i = end;
    while (i < input.length && (input[i] === " " || input[i] === "\t" || input[i] === "\r")) i += 1;
    return i >= input.length || input[i] === "\n";
  };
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
    if (stack.length === 0 && isBoundaryStart(opened.start) && isBoundaryEnd(token.end)) ranges.push({ start: opened.start, end: token.end });
  }
  // 仅独立成行的未闭合系统注入标签保守移除到文本末尾；用户问句中的片段保持原文。
  for (const leftover of stack) if (isBoundaryStart(leftover.start)) ranges.push({ start: leftover.start, end: input.length });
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
  let text = input;
  // 1) 先解析宿主机尾部真实信封（只匹配文本最末尾的自闭合标记，不会命中反引号/围栏代码）。
  const env = parseTrailingEnvelopes(text);
  if (env.changed) {
    text = env.rest + env.kept.join("");
  }
  // 2) 围栏代码块与行内反引号整体占位保护：标签/模板规则永不触碰代码引用。
  const protectedSpans: string[] = [];
  const masked = text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`/g, span => {
    const idx = protectedSpans.length;
    protectedSpans.push(span);
    return `\uE000SWQA_CODE_${idx}\uE001`;
  });
  const restore = (value: string): string => value.replace(/\uE000SWQA_CODE_(\d+)\uE001/g, (_whole, idx: string) => protectedSpans[Number(idx)] ?? "");
  let work = masked;
  let structuralChanged = env.changed;
  for (const tag of ["agent-notification", "paseo-message", "paseo-system"]) {
    for (let round = 0; round < 8; round += 1) {
      const stripped = stripTagBlocks(work, tag);
      if (!stripped.changed) break;
      work = stripped.text;
      structuralChanged = true;
    }
  }
  // 残留 Paseo 自闭合信封标记（带真实 kind/message-id/length 属性）；代码块已占位保护。
  const residualSelfClosing = work.replace(/<paseo-message\b[^>]*(?:kind|message-id|length)\s*=\s*["'][^"']*["'][^>]*\/>/gi, "");
  if (residualSelfClosing !== work) { work = residualSelfClosing; structuralChanged = true; }
  text = restore(work);
  const changed = structuralChanged || text !== input;
  if (isKnownInjectedTemplate(text)) return { text: "", changed: true, hasRealContent: false };
  if (text.trim().length === 0) return { text: "", changed, hasRealContent: false };
  return { text, changed, hasRealContent: true };
}

interface ChoiceTextRange { start: number; end: number }

function choiceLineBoundsAt(text: string, start: number): { end: number; next: number } {
  let end = start;
  while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end += 1;
  let next = end;
  if (next < text.length && text[next] === "\r" && text[next + 1] === "\n") next += 2;
  else if (next < text.length) next += 1;
  return { end, next };
}

function isEscapedBacktick(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) slashes += 1;
  return slashes % 2 === 1;
}

/**
 * R145-r2 D4 + R2 F-01：识别围栏代码块与行内反引号区间（与 render.ts 的代码区间算法同口径），
 * 代码里的字面提交标签绝不参与真实围栏解析/剥离。
 */
function findChoiceCodeRanges(text: string): ChoiceTextRange[] {
  const ranges: ChoiceTextRange[] = [];
  let pos = 0;
  while (pos < text.length) {
    const bounds = choiceLineBoundsAt(text, pos);
    const lineEnd = bounds.end;
    const nextPos = bounds.next;
    const line = text.slice(pos, lineEnd);
    const fence = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    const validFence = fence !== null && (fence[1]![0] !== "`" || !line.slice(fence[0].length).includes("`"));
    if (fence && validFence) {
      const marker = fence[1]!;
      const closeRe = new RegExp(`^[ \\t]{0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}[ \\t]*$`);
      let scan = nextPos;
      let end = text.length;
      while (scan < text.length) {
        const scanBounds = choiceLineBoundsAt(text, scan);
        if (closeRe.test(text.slice(scan, scanBounds.end))) { end = scanBounds.next; break; }
        scan = scanBounds.next;
      }
      ranges.push({ start: pos, end });
      pos = end;
      continue;
    }
    let j = pos;
    while (j < lineEnd) {
      if (text[j] !== "`") { j += 1; continue; }
      if (isEscapedBacktick(text, j)) { j += 1; continue; }
      let openLen = 0;
      while (j + openLen < lineEnd && text[j + openLen] === "`") openLen += 1;
      let k = j + openLen;
      let closeAt = -1;
      while (k < lineEnd) {
        if (text[k] !== "`") { k += 1; continue; }
        let run = 0;
        while (k + run < lineEnd && text[k + run] === "`") run += 1;
        if (run === openLen) { closeAt = k + run; break; }
        k += run;
      }
      if (closeAt > 0) { ranges.push({ start: j, end: closeAt }); j = closeAt; }
      else j += openLen;
    }
    pos = nextPos;
  }
  return ranges;
}

function parseChoiceFencePayload(raw: string): ExtractedUserAction | null {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (typeof rec.action !== "string" || rec.action.length === 0) return null;
  const selectedIds = Array.isArray(rec.selectedIds) ? rec.selectedIds.filter((id): id is string => typeof id === "string") : [];
  const note = typeof rec.note === "string" && rec.note.length > 0 ? rec.note : undefined;
  const cardId = typeof rec.cardId === "string" && rec.cardId.length > 0 ? rec.cardId : undefined;
  return { ...(cardId !== undefined ? { cardId } : {}), action: rec.action, selectedIds, ...(note !== undefined ? { note } : {}) };
}

const CHOICE_SUBMIT_OPEN_TAG = "<session-workbench-choices submitted>";
const CHOICE_SUBMIT_CLOSE_TAG = "</session-workbench-choices>";
const MAX_CHOICE_JSON_DEPTH = 32;

// R4 F-01-R3：RFC 8259 外层 JSON 词法允许字符（字符串内的 `<`/`>`/反引号/花括号等不受此表限制）。
// 允许空白仅 \t \n \r 空格；其余非结构/非数字/非字面量字符（含 `<`、`>`、反引号、反斜杠、控制字符、非 ASCII）即刻快速失败。
const CHOICE_JSON_OUTER_CHAR = new Uint8Array(128);
for (const ch of "{}[]:,\"-+.0123456789eEtrufalsn\t\n\r ") CHOICE_JSON_OUTER_CHAR[ch.charCodeAt(0)] = 1;

function skipChoiceWhitespace(rawText: string, index: number): number {
  let pos = index;
  while (pos < rawText.length && /\s/.test(rawText[pos]!)) pos += 1;
  return pos;
}

/** findChoiceCodeRanges 已按 start 单调产出；此处 O(M) 合并重叠/相邻区间，保证有序非重叠供二分使用。 */
function normalizeChoiceCodeRanges(ranges: readonly ChoiceTextRange[]): ChoiceTextRange[] {
  const merged: ChoiceTextRange[] = [];
  for (const range of ranges) {
    if (range.end <= range.start) continue;
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) {
      if (range.end > last.end) last.end = range.end;
    } else {
      merged.push({ start: range.start, end: range.end });
    }
  }
  return merged;
}

/** 在有序非重叠代码区间中二分定位包含 index 的区间；无则 null。O(log M)。 */
function choiceCodeRangeAt(ranges: readonly ChoiceTextRange[], index: number): ChoiceTextRange | null {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const range = ranges[mid]!;
    if (range.start <= index) {
      if (index < range.end) return range;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return null;
}

interface ChoiceJsonScanOutcome {
  /** 对应闭合 `}` 下标；失败为 -1。 */
  closeIndex: number;
  /** 扫到 scanLimit 仍处于字符串内时，当前未闭合字符串的起始引号下标。 */
  unterminatedStringAt?: number;
}

/**
 * R3 F-01-R2 + R4 F-01-R3：严格线性单次扫描的标准 JSON 词法边界扫描（最终仍由 JSON.parse 做完整语法/值校验）。
 *  - 字符串内允许闭标签/开标签/{/}/反引号/\" / \\ 等任意 >0x1F 字符；未转义控制字符立即失败；
 *  - 字符串外仅允许 RFC 8259 词法字符，遇 `<`/`>`/反引号等立即返回 -1（重复 `{"x":` 仅扫 5 字符即停）；
 *  - 追踪 {} / [] 嵌套总深度，超过 MAX_CHOICE_JSON_DEPTH 立即失败，杜绝 `{{{{...` 长扫；
 *  - 扫描上界严格为 scanLimit（最后一个闭标签起点），扫到上界仍 inString 时报告未闭合引号位置，供调用方记忆避免二次长扫。
 */
function scanChoiceJsonObjectClose(rawText: string, openBraceIndex: number, scanLimit: number): ChoiceJsonScanOutcome {
  if (rawText[openBraceIndex] !== "{") return { closeIndex: -1 };
  let depth = 0;
  let inString = false;
  let escaped = false;
  let stringStart = -1;
  for (let index = openBraceIndex; index < scanLimit; index += 1) {
    const code = rawText.charCodeAt(index);
    if (inString) {
      if (escaped) {
        escaped = false;
        // RFC 8259：转义后也不允许原始控制字符（如反斜杠后紧跟原始换行）。
        if (code < 0x20) return { closeIndex: -1 };
        continue;
      }
      if (code === 0x5c) { escaped = true; continue; }
      if (code === 0x22) { inString = false; stringStart = -1; continue; }
      if (code < 0x20) return { closeIndex: -1 };
      continue;
    }
    if (code === 0x22) { inString = true; stringStart = index; continue; }
    if (code === 0x7b || code === 0x5b) {
      depth += 1;
      if (depth > MAX_CHOICE_JSON_DEPTH) return { closeIndex: -1 };
      continue;
    }
    if (code === 0x7d || code === 0x5d) {
      if (depth === 0) return { closeIndex: -1 };
      depth -= 1;
      if (depth === 0) return code === 0x7d ? { closeIndex: index } : { closeIndex: -1 };
      continue;
    }
    if (code >= 128 || CHOICE_JSON_OUTER_CHAR[code] !== 1) return { closeIndex: -1 };
  }
  if (inString) return { closeIndex: -1, unterminatedStringAt: stringStart };
  return { closeIndex: -1 };
}

/**
 * R2 F-01 + R3 F-01-R2 + R4 F-01-R3：确定性全局按序解析一条消息内的全部真实提交围栏，严格 O(N)。
 * 弃用非贪婪闭合正则：从每个开标签后定位 `{`，按 JSON 词法状态机找对应闭合 `}`，再要求跳过空白后精确紧跟闭标签，
 * 对对象切片执行 JSON.parse + 合法提交字段校验。note 内嵌闭标签/开标签/反引号/换行/转义引号均不会提前截断。
 * R145-r2 D4：开标签位于代码保护区，或整段围栏完全落在代码区间内时跳过；损坏候选只前进到开标签之后，不牵连后续合法围栏。
 * 性能：先取 lastCloseTag 作为硬上界（不存在闭标签零扫描直接返回）；损坏 JSON 快速失败；未闭合字符串位置记忆后跳过其后的
 * 候选（该引号后到上界无未转义引号，不可能存在任何合法 JSON 动作）；代码保护判定用合并区间二分 O(log M)，杜绝 O(N²) 重扫。
 */
function parseChoiceSubmitFenceRanges(rawText: string): { actions: ExtractedUserAction[]; ranges: ChoiceTextRange[] } {
  const actions: ExtractedUserAction[] = [];
  const ranges: ChoiceTextRange[] = [];
  if (typeof rawText !== "string" || rawText.length === 0) return { actions, ranges };
  const lastCloseTag = rawText.lastIndexOf(CHOICE_SUBMIT_CLOSE_TAG);
  if (lastCloseTag < 0) return { actions, ranges };
  const codeRanges = normalizeChoiceCodeRanges(findChoiceCodeRanges(rawText));
  let cursor = 0;
  let unterminatedStringFrom = Number.POSITIVE_INFINITY;
  while (cursor < lastCloseTag) {
    const start = rawText.indexOf(CHOICE_SUBMIT_OPEN_TAG, cursor);
    if (start < 0 || start >= lastCloseTag) break;
    const openTagEnd = start + CHOICE_SUBMIT_OPEN_TAG.length;
    // R145-r2 D4：开标签本身落在代码保护区间 → 跳过字面示例。
    if (choiceCodeRangeAt(codeRanges, start) !== null) {
      cursor = openTagEnd;
      continue;
    }
    const objectStart = skipChoiceWhitespace(rawText, openTagEnd);
    if (objectStart >= lastCloseTag || rawText[objectStart] !== "{") {
      cursor = openTagEnd;
      continue;
    }
    // R4 未闭合记忆：之前的扫描已证明从 q 到 scanLimit 无未转义引号，其后的候选不可能构成含字符串字段的合法 JSON。
    if (objectStart > unterminatedStringFrom) {
      cursor = openTagEnd;
      continue;
    }
    const scanned = scanChoiceJsonObjectClose(rawText, objectStart, lastCloseTag);
    if (scanned.unterminatedStringAt !== undefined) {
      if (scanned.unterminatedStringAt < unterminatedStringFrom) unterminatedStringFrom = scanned.unterminatedStringAt;
      cursor = openTagEnd;
      continue;
    }
    const objectClose = scanned.closeIndex;
    if (objectClose < 0) {
      cursor = openTagEnd;
      continue;
    }
    const closeTagStart = skipChoiceWhitespace(rawText, objectClose + 1);
    if (!rawText.startsWith(CHOICE_SUBMIT_CLOSE_TAG, closeTagStart)) {
      cursor = openTagEnd;
      continue;
    }
    const end = closeTagStart + CHOICE_SUBMIT_CLOSE_TAG.length;
    // R145-r2 D4：整段候选围栏完全落在代码区间内 → 用户引用的字面示例，绝不解析/剥离。
    const enclosingCodeRange = choiceCodeRangeAt(codeRanges, start);
    if (enclosingCodeRange !== null && enclosingCodeRange.end >= end) {
      cursor = openTagEnd;
      continue;
    }
    const action = parseChoiceFencePayload(rawText.slice(objectStart, objectClose + 1));
    if (!action) {
      cursor = openTagEnd;
      continue;
    }
    actions.push(action);
    ranges.push({ start, end });
    cursor = end;
  }
  return { actions, ranges };
}

function stripChoiceFenceRanges(rawText: string, ranges: readonly ChoiceTextRange[]): string {
  if (ranges.length === 0) return rawText;
  let out = "";
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) { cursor = Math.max(cursor, range.end); continue; }
    out += rawText.slice(cursor, range.start);
    cursor = range.end;
  }
  return out + rawText.slice(cursor);
}

/** 解析用户点击选择产生的机器回传围栏为结构化 userAction（单段兼容；多段请经 extractTurnContext 全量解析）。 */
export function parseChoiceSubmitFence(rawText: string): ExtractedUserAction | null {
  return parseChoiceSubmitFenceRanges(rawText).actions[0] ?? null;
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

function isQaMarkToolRecord(record: Record<string, unknown>): boolean {
  const mcp = record.mcp as { server?: unknown; tool?: unknown } | undefined;
  if (mcp?.server === "paseo" && mcp?.tool === QA_MARK_TOOL) return true;
  if (typeof record.name !== "string") return false;
  return [`mcp__paseo__${QA_MARK_TOOL}`, `mcp_paseo_${QA_MARK_TOOL}`, `paseo.${QA_MARK_TOOL}`].includes(record.name);
}

/**
 * R162-r2 M2：只认明确终态失败，不把 running/尚无状态的延迟落盘误判为失败。
 * failed/canceled/cancelled/error/aborted，或任何带非空 error 的 mark 调用都视为不会晋升的终态失败。
 */
export function isTerminalFailedQaMarkCall(item: unknown): boolean {
  if (typeof item !== "object" || item === null) return false;
  const record = item as Record<string, unknown>;
  if (record.type !== "tool_call" || !isQaMarkToolRecord(record)) return false;
  if (record.error !== null && record.error !== undefined) return true;
  const status = typeof record.status === "string" ? record.status : "";
  return ["failed", "canceled", "cancelled", "error", "aborted"].includes(status);
}

/** 匹配器双形态（Antigravity mcp / DSH name）：只认 completed 且 error==null 的 mark_qa_topic，并入参可严格解析。 */
export function matchQaMarkToolCall(item: unknown): { input: QaMarkTopicInput; inputKey: string } | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const record = item as Record<string, unknown>;
  if (record.type !== "tool_call" || record.status !== "completed") return undefined;
  if (record.error !== null && record.error !== undefined) return undefined;
  if (!isQaMarkToolRecord(record)) return undefined;
  const detail = record.detail as { input?: unknown } | undefined;
  const parsed = qaMarkTopicInputSchema.safeParse(detail?.input);
  if (!parsed.success) return undefined;
  return { input: parsed.data, inputKey: qaMarkInputKey(parsed.data) };
}

/** 从时间线 wire entries 抽取单个回合的真实原文与成功选择题/mark_qa_topic 调用（严格按 turnId/seq 去重排序）。 */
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
  const completedQaMarks: CompletedQaMarkCall[] = [];
  let terminalFailedQaMark = false;

  for (const { item } of list) {
    const type = item.type;
    if (type === "user_message") {
      const rawText = typeof item.text === "string" ? item.text : "";
      const messageId = typeof item.messageId === "string" && item.messageId.length > 0 ? item.messageId : undefined;
      const clientMessageId = typeof item.clientMessageId === "string" && item.clientMessageId.length > 0 ? item.clientMessageId : undefined;
      const images = normalizeImages(item.images);
      const parsedFences = parseChoiceSubmitFenceRanges(rawText);
      const userActions = parsedFences.actions;
      let textCandidate = rawText;
      if (userActions.length > 0) {
        const before = stripChoiceFenceRanges(textCandidate, parsedFences.ranges);
        // 去掉 buildChoiceSubmitMessage 的机器指引行（不属于人类原文）。
        textCandidate = before.split(/\r?\n/).filter(line => !line.trim().startsWith("用户已在确认卡片上完成选择或回答")).join("\n");
      }
      const noise = stripInjectedNoise(textCandidate, { messageId: messageId ?? clientMessageId });
      if (userActions.length > 0) {
        const residual = noise.hasRealContent ? noise.text : "";
        // 单段围栏保持既有快照形态：残余正文/原始 images/消息 id 与 userAction 同一 part。
        user.push({
          ...(residual.length > 0 ? { text: residual } : {}),
          ...(messageId !== undefined ? { messageId } : {}),
          ...(clientMessageId !== undefined ? { clientMessageId } : {}),
          ...(images.length > 0 ? { images } : {}),
          userAction: userActions[0]!,
        });
        // R2 F-01：同一条批量消息内其余真实提交围栏各自生成独立 userAction 条目，按原围栏顺序输出。
        for (const userAction of userActions.slice(1)) user.push({ userAction });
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
      if (isTerminalFailedQaMarkCall(item)) {
        terminalFailedQaMark = true;
        continue;
      }
      const mark = matchQaMarkToolCall(item);
      if (mark) {
        const callId = typeof item.callId === "string" ? item.callId : "";
        if (callId.length === 0 || callId.length > 256 || /[\u0000-\u001f\u007f]/.test(callId)) continue;
        completedQaMarks.push({ callId, input: mark.input, inputKey: mark.inputKey, order: completedQaMarks.length });
        continue;
      }
      const matched = matchChoiceToolCall(item);
      if (!matched) continue;
      const callId = typeof item.callId === "string" ? item.callId : "";
      if (callId.length === 0 || callId.length > 256 || /[\u0000-\u001f\u007f]/.test(callId)) continue;
      completedChoiceCalls.push({ callId, input: matched.input, inputKey: matched.inputKey, order: completedChoiceCalls.length });
    }
  }
  const hasRealUser = user.some(part => part.userAction !== undefined || (part.images?.length ?? 0) > 0 || (typeof part.text === "string" && part.text.trim().length > 0));
  return { turnId, user, assistant, hasRealUser, completedChoiceCalls, completedQaMarks, terminalFailedQaMark };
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

/** R162：staged 标记与 timeline completed mark_qa_topic 按 inputKey + 完成顺序一一配对；多余/不匹配不算成功配对。 */
export function pairMarksWithCalls<T extends { markId: string; inputKey: string }>(
  marks: readonly T[],
  calls: readonly { callId: string; inputKey: string }[],
): Array<{ mark: T; callId: string }> {
  const usedMarks = new Set<string>();
  const usedCalls = new Set<string>();
  const pairs: Array<{ mark: T; callId: string }> = [];
  for (const call of calls) {
    if (usedCalls.has(call.callId)) continue;
    const mark = marks.find(m => !usedMarks.has(m.markId) && m.inputKey === call.inputKey);
    if (!mark) continue;
    usedMarks.add(mark.markId);
    usedCalls.add(call.callId);
    pairs.push({ mark, callId: call.callId });
  }
  return pairs;
}
