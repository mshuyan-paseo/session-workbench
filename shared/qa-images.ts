/**
 * R185：问答底部输入框选图/粘贴/拖拽/手机帧回传的纯逻辑（第二阶段已接入专注页底栏与 submit_batch）。
 *
 * 这里不碰 DOM、React、日志或宿主存储；所有函数只处理字符串/对象并返回新值。
 * 图片原文（base64）只存在于返回的条目与 toHostImages() 的宿主载荷中：
 *  - 不写入 agent.metadata、草稿存储或日志；
 *  - 提示文案只含简短中文原因，绝不拼接 base64 / data URL。
 *
 * 宿主约束依据（Paseo 0.22.4，安装包 app.asar 内 @getpaseo/server/dist/server/server）：
 *  - agent/preprocess-image.js: MAX_IMAGES_PER_PROMPT = 100（产品上限主动收紧到 10 张适配手机中继）；
 *    MAX_IMAGE_BYTES = 4.5 * 1024 * 1024（base64 长度预算），MAX_SOURCE_BYTES = 64 MiB。
 *  - agent/image-dimensions.js + preprocess-image.js：GIF/动态 WebP 等 passthrough 不能缩放，
 *    超过 2000px 或 4.5 MiB base64 会被宿主拒绝；手机帧因此统一重编码为静态图。
 *  - file-upload/index.js::writeUploadedImage 用 Buffer.from(input.data, "base64") 解码，
 *    所以 data 必须是纯 base64，不能带 "data:image/...;base64," 前缀。
 *  - websocket-server.js: maxPayload = MAX_WEBSOCKET_MESSAGE_BYTES = 100 MiB
 *    （@getpaseo/protocol/dist/websocket-message-limit.js）。
 *  - HtmlFrame（packages/app/src/html-frame/messages.ts）单条消息上限 4 MiB。
 */

export const QA_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type QaImageMimeType = (typeof QA_IMAGE_MIME_TYPES)[number];
export const QA_IMAGE_ACCEPT = QA_IMAGE_MIME_TYPES.join(",");

/**
 * R185 r2：带图提交全链路唯一超时口径。宿主单次发送 RPC 的硬上限约 30s；插件内外层、卡片直发与
 * 纯图/图文通道全部使用这一个等待预算。到期只代表“结果待确认”，绝不再伪装成失败；底层迟到成功
 * 继续按同一提交标识/同一宿主 messageId 收敛。
 */
export const QA_IMAGE_SEND_TIMEOUT_MS = 30_000;
/** 客户端每次显式点击“发送”生成的稳定提交标识；重试同一次提交始终复用该标识，新意图才换新标识。 */
export const QA_IMAGE_SUBMISSION_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

/**
 * 单张图片的 base64 JSON（{"data":...,"mimeType":...} 的 UTF-8 字节数）上限：2.5 MiB。
 * 手机帧整条回传信封（含 token/name/type）同样受这个上限约束，低于 HtmlFrame 的 4 MiB
 * 单条上限，给 WebView 桥与信封留出余量。2.5 MiB 也远低于宿主单图 4.5 MiB 的 base64 预算。
 */
export const QA_IMAGE_MAX_JSON_BYTES = Math.floor(2.5 * 1024 * 1024);

/**
 * 单次发送张数上限：10 张。宿主 MAX_IMAGES_PER_PROMPT 虽是 100，但手机原生帧逐张回传 base64、
 * 经 WebView 桥与手机中继转发到桌面守护进程，100 张满额图会在中继/客户端内存与超时上失控；
 * 10 张覆盖日常连续贴多张截图，并远低于宿主 100 张硬限（第 11 张在客户端与服务端均明确拒绝）。
 */
export const QA_IMAGE_MAX_COUNT = 10;

/**
 * 已选图片的序列化 JSON 总量上限：12 MiB（张数上限 10 与单张 2.5 MiB 之外的第二道硬闸）。
 * 推导：手机中继需在手机 WebView → 中继 → 桌面宿主之间转发整条 send_agent_message_request，
 * 除图片外还要容纳文本、attachments、messageId 等字段。10 张满额 2.5 MiB 约 25 MiB 对手机中继
 * 内存与超时仍偏重；12 MiB 既满足日常连续贴多张截图（约 4 张满额 2.5 MiB，或更多常规压缩截图），
 * 又给中继/宿主 WebSocket（maxPayload = 100 MiB）留足余量。总量按每张 {"data","mimeType"} 的
 * JSON UTF-8 字节累加，客户端选择与服务端 submit_batch 使用同一常量。
 */
export const QA_IMAGE_MAX_TOTAL_JSON_BYTES = 12 * 1024 * 1024;

/**
 * 手机端原始文件预检上限：32 MiB。超过则在 WebView 解码前直接提示超限，避免大文件把
 * WebView 内存打满；它早于宿主 64 MiB base64 源上限（约 48 MiB 原始字节）生效。
 * 手机端成功解码后会经 canvas 限边重编码，最终仍以 QA_IMAGE_MAX_JSON_BYTES 为准。
 */
export const QA_IMAGE_MAX_SOURCE_FILE_BYTES = 32 * 1024 * 1024;

export const QA_IMAGE_FRAME_VERSION = 1;
export const QA_IMAGE_FRAME_ERROR_CODES = ["decode_failed", "too_large", "unsupported", "read_failed", "max_count"] as const;
export type QaImageFrameErrorCode = (typeof QA_IMAGE_FRAME_ERROR_CODES)[number];

/**
 * 纯发图（无文字/无卡片/无批注）时随 images 一起发给宿主的清晰默认正文。
 * 宿主协议 schema 虽允许空 text，但为避免空正文触发 provider/宿主拒绝，客户端与 submit_batch
 * 统一在“有图且正文为空”时使用这句默认文本；有文字/卡片/批注时绝不注入、不覆盖原文。
 */
export const QA_IMAGE_DEFAULT_TEXT = "请查看我发送的图片。";

/** 全部对外可见的简短中文提示；不得包含图片 base64、data URL、堆栈或文件系统路径。 */
export const QA_IMAGE_MESSAGES = {
  unsupportedType: "仅支持 PNG、JPEG、WebP、GIF 图片",
  invalidData: "图片内容无效，请换一张",
  decodeFailed: "图片无法识别，请换一张",
  tooLarge: "图片过大，单张不能超过 2.5 MB",
  frameTooLarge: "图片过大，无法添加",
  duplicate: "已跳过重复图片",
  maxCount: `最多添加 ${QA_IMAGE_MAX_COUNT} 张图片`,
  totalTooLarge: "图片总大小超过 12 MB 上限，请先移除部分图片",
  readFailed: "读取图片失败，请重试",
  cancel: "已取消选择图片",
  frameError: "图片选择组件出错，请重试",
  frameInvalid: "图片选择返回异常，请重试",
} as const;

export interface QaImageInput {
  /** 纯 base64（无 data: 前缀、无空白）。 */
  readonly data: string;
  readonly mimeType: string;
  readonly fileName?: string;
}

export interface QaImageItem {
  readonly id: string;
  /** 仅用于缩略图无障碍标签的净化短名（去路径/控制字符，最多 80 个字符）。 */
  readonly fileName: string;
  readonly mimeType: QaImageMimeType;
  /** 纯 base64，不含 data URL 前缀。 */
  readonly data: string;
  /** 解码后的原始字节数。 */
  readonly byteLength: number;
  /** JSON.stringify({data, mimeType}) 的 UTF-8 字节数（计入总量上限）。 */
  readonly jsonBytes: number;
}

export type QaImageRejectCode = "unsupported_type" | "invalid_data" | "too_large" | "duplicate" | "max_count" | "total_too_large";

export interface QaImageRejection {
  readonly code: QaImageRejectCode;
  readonly fileName: string;
  readonly message: string;
}

export interface QaImageNotice {
  readonly text: string;
  readonly tone: "error" | "info";
}

export interface QaImageAddResult {
  readonly items: readonly QaImageItem[];
  readonly item: QaImageItem | null;
  readonly rejection: QaImageRejection | null;
}

export interface QaImageBatchResult {
  readonly items: readonly QaImageItem[];
  readonly added: QaImageItem[];
  readonly rejected: QaImageRejection[];
  readonly notice: QaImageNotice | null;
}

/** 宿主 SendMessageOptions["images"] / PaseoAgentSendOptions["images"] 的结构。 */
export interface QaHostImage {
  data: string;
  /** Always one of the normalized whitelist labels produced by addQaImageItem. */
  mimeType: QaImageMimeType;
}

const MIME_SET: ReadonlySet<string> = new Set<string>(QA_IMAGE_MIME_TYPES);
const MIME_ALIASES: Readonly<Record<string, QaImageMimeType>> = { "image/jpg": "image/jpeg" };
const EXTENSION_MIME: Readonly<Record<string, QaImageMimeType>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

export function normalizeQaImageMime(raw: unknown): QaImageMimeType | null {
  if (typeof raw !== "string") return null;
  const label = raw.split(";")[0]!.trim().toLowerCase();
  if (MIME_SET.has(label)) return label as QaImageMimeType;
  return MIME_ALIASES[label] ?? null;
}

export function inferQaImageMimeFromFileName(raw: unknown): QaImageMimeType | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim().toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return null;
  return EXTENSION_MIME[name.slice(dot + 1)] ?? null;
}

/** 只接受规范 base64：长度 4 的倍数、仅 A-Za-z0-9+/，最多两个尾部 =，不接受 data URL/空白。 */
export function isCanonicalQaImageBase64(data: unknown): data is string {
  return typeof data === "string" && data.length > 0 && data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(data);
}

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

/** 单张 {"data","mimeType"} 的 UTF-8 JSON 字节数；base64/mimeType 均为 ASCII。 */
export function qaImageJsonBytes(data: string, mimeType: string): number {
  return utf8ByteLength(JSON.stringify({ data, mimeType }));
}

/** 对外可读的别名：单张宿主载荷的序列化字节数。 */
export function qaImagePayloadBytes(data: string, mimeType: string): number {
  return qaImageJsonBytes(data, mimeType);
}

export function qaImageTotalJsonBytes(items: readonly QaImageItem[]): number {
  let total = 0;
  for (const item of items) total += item.jsonBytes;
  return total;
}

/** 解码后的原始字节数（规范 base64 可直接由长度推出）。 */
export function qaImageDecodedBytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

/** 缩略图显示/无障碍标签用的净化短名：去目录、控制字符、首尾空白，最多 80 个字符。 */
export function sanitizeQaImageFileName(raw: unknown, fallback = "图片"): string {
  if (typeof raw !== "string") return fallback;
  const segments = raw.split(/[\\/]/);
  let name = "";
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    if (segments[index]!.trim().length > 0) {
      name = segments[index]!;
      break;
    }
  }
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (name.length === 0 || name === "." || name === "..") return fallback;
  const chars = Array.from(name);
  if (chars.length > 80) name = chars.slice(0, 80).join("");
  return name.length > 0 ? name : fallback;
}

let idCounter = 0;
const idPrefix = Math.random().toString(36).slice(2, 8);

export function nextQaImageId(): string {
  idCounter += 1;
  return `qa-img-${idPrefix}-${idCounter}`;
}

export function qaImageRejectMessage(code: QaImageRejectCode): string {
  switch (code) {
    case "unsupported_type": return QA_IMAGE_MESSAGES.unsupportedType;
    case "invalid_data": return QA_IMAGE_MESSAGES.invalidData;
    case "too_large": return QA_IMAGE_MESSAGES.tooLarge;
    case "duplicate": return QA_IMAGE_MESSAGES.duplicate;
    case "max_count": return QA_IMAGE_MESSAGES.maxCount;
    case "total_too_large": return QA_IMAGE_MESSAGES.totalTooLarge;
  }
}

function reject(items: readonly QaImageItem[], code: QaImageRejectCode, fileName: string): QaImageAddResult {
  return {
    items,
    item: null,
    rejection: { code, fileName, message: qaImageRejectMessage(code) },
  };
}

/**
 * 纯函数追加一张图片：校验 MIME 白名单、规范 base64、单张 2.5 MiB、内容去重、张数 10、总量 12 MiB。
 * 任何拒绝都保持原 items 引用；成功返回新数组。
 */
export function addQaImageItem(items: readonly QaImageItem[], input: QaImageInput, id?: string): QaImageAddResult {
  const list = items as readonly QaImageItem[];
  const fileName = sanitizeQaImageFileName(input?.fileName);
  if (!input || typeof input !== "object") return reject(list, "invalid_data", fileName);
  const mimeType = normalizeQaImageMime(input.mimeType);
  if (!mimeType) return reject(list, "unsupported_type", fileName);
  if (!isCanonicalQaImageBase64(input.data)) return reject(list, "invalid_data", fileName);
  const jsonBytes = qaImageJsonBytes(input.data, mimeType);
  if (jsonBytes > QA_IMAGE_MAX_JSON_BYTES) return reject(list, "too_large", fileName);
  // 内容去重：同一份字节无论文件名/声明 MIME 是什么都只保留第一张。
  for (const existing of list) {
    if (existing.data === input.data) return reject(list, "duplicate", fileName);
  }
  if (list.length >= QA_IMAGE_MAX_COUNT) return reject(list, "max_count", fileName);
  if (qaImageTotalJsonBytes(list) + jsonBytes > QA_IMAGE_MAX_TOTAL_JSON_BYTES) return reject(list, "total_too_large", fileName);
  const item: QaImageItem = {
    id: typeof id === "string" && id.length > 0 ? id : nextQaImageId(),
    fileName,
    mimeType,
    data: input.data,
    byteLength: qaImageDecodedBytes(input.data),
    jsonBytes,
  };
  return { items: [...list, item], item, rejection: null };
}

/** 纯函数批量追加：逐张处理，部分成功；提示去重合并，不含任何图片原文。 */
export function addQaImageItems(
  items: readonly QaImageItem[],
  inputs: readonly QaImageInput[],
  idFactory: () => string = nextQaImageId,
): QaImageBatchResult {
  let current: readonly QaImageItem[] = [...items];
  const added: QaImageItem[] = [];
  const rejected: QaImageRejection[] = [];
  for (const input of inputs) {
    const result = addQaImageItem(current, input, idFactory());
    if (result.item) {
      added.push(result.item);
      current = result.items;
    }
    if (result.rejection) rejected.push(result.rejection);
  }
  if (rejected.length === 0) return { items: current, added, rejected, notice: null };
  const messages: string[] = [];
  for (const rejection of rejected) {
    if (!messages.includes(rejection.message)) messages.push(rejection.message);
  }
  const tone: QaImageNotice["tone"] = rejected.some((rejection) => rejection.code !== "duplicate") ? "error" : "info";
  return { items: current, added, rejected, notice: { text: messages.join("；"), tone } };
}

export function removeQaImageItem(items: readonly QaImageItem[], id: string): QaImageItem[] {
  return items.filter((item) => item.id !== id);
}

export function clearQaImageItems(items?: readonly QaImageItem[]): QaImageItem[] {
  void items;
  return [];
}

/**
 * 转换成宿主 SendMessageOptions["images"] 的载荷：只保留 data（纯 base64）与 mimeType。
 * 不携带 fileName/id，更不会写入 agent.metadata 或任何日志。
 */
export function toHostImages(items: readonly QaImageItem[]): QaHostImage[] {
  return items.map((item) => ({ data: item.data, mimeType: item.mimeType }));
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function decodeBase64Prefix(data: string, maxBytes: number): number[] | null {
  if (!isCanonicalQaImageBase64(data)) return null;
  const bytes: number[] = [];
  for (let offset = 0; offset < data.length && bytes.length < maxBytes; offset += 4) {
    const c0 = BASE64_ALPHABET.indexOf(data[offset]!);
    const c1 = BASE64_ALPHABET.indexOf(data[offset + 1]!);
    const c2 = data[offset + 2]!;
    const c3 = data[offset + 3]!;
    if (c0 < 0 || c1 < 0) return null;
    bytes.push((c0 << 2) | (c1 >> 4));
    if (c2 === "=") break;
    const v2 = BASE64_ALPHABET.indexOf(c2);
    if (v2 < 0) return null;
    if (bytes.length < maxBytes) bytes.push(((c1 & 0x0f) << 4) | (v2 >> 2));
    if (c3 === "=") break;
    const v3 = BASE64_ALPHABET.indexOf(c3);
    if (v3 < 0) return null;
    if (bytes.length < maxBytes) bytes.push(((v2 & 0x03) << 6) | v3);
  }
  return bytes;
}

function ascii(bytes: number[], start: number, end: number): string {
  let text = "";
  for (let index = start; index < end && index < bytes.length; index += 1) text += String.fromCharCode(bytes[index]!);
  return text;
}

/**
 * 只按魔数识别允许的栅格格式；SVG/HTML/PDF/空内容/伪装扩展名返回 null。
 * 桌面 Web 用它确认纯 base64 的真实类型，并在浏览器解码前拦截损坏文件。
 */
export function sniffQaImageMimeFromBase64(data: string): QaImageMimeType | null {
  const bytes = decodeBase64Prefix(data, 16);
  if (!bytes || bytes.length < 6) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const head6 = ascii(bytes, 0, 6);
  if (head6 === "GIF87a" || head6 === "GIF89a") return "image/gif";
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return "image/webp";
  return null;
}

export function qaImageFrameErrorNotice(code: QaImageFrameErrorCode): string {
  switch (code) {
    case "decode_failed": return QA_IMAGE_MESSAGES.decodeFailed;
    case "too_large": return QA_IMAGE_MESSAGES.frameTooLarge;
    case "unsupported": return QA_IMAGE_MESSAGES.unsupportedType;
    case "read_failed": return QA_IMAGE_MESSAGES.readFailed;
    case "max_count": return QA_IMAGE_MESSAGES.maxCount;
  }
}

export type QaImageFrameMessage =
  | { readonly v: 1; readonly token: string; readonly type: "start"; readonly total: number }
  | { readonly v: 1; readonly token: string; readonly type: "cancel" }
  | { readonly v: 1; readonly token: string; readonly type: "error"; readonly code: QaImageFrameErrorCode }
  | { readonly v: 1; readonly token: string; readonly type: "image"; readonly name: string; readonly mimeType: QaImageMimeType; readonly data: string };

export type QaImageFrameParseResult =
  | { readonly kind: "start"; readonly total: number }
  | { readonly kind: "cancel" }
  | { readonly kind: "error"; readonly code: QaImageFrameErrorCode }
  | { readonly kind: "image"; readonly input: Required<QaImageInput> & { readonly mimeType: QaImageMimeType } }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "ignore" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record);
  if (actual.length !== keys.length) return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) return false;
  }
  return true;
}

/**
 * 解析手机 HtmlFrame 回传的消息。来源校验：token 必须是本次挂载生成的值（不匹配直接 ignore）；
 * 宿主 HtmlFrame 本身只把该帧 onMessage 转发进来。结构校验：版本/字段白名单/类型。
 * 大小校验：整条 JSON 信封 UTF-8 字节数 <= 2.5 MiB（FrameTransport 另有 4 MiB 上限）。
 * 任何输入都不抛异常；不打印原文。
 */
export function parseQaImageFrameMessage(value: unknown, expectedToken: string): QaImageFrameParseResult {
  if (!isRecord(value)) return { kind: "invalid", reason: "not_object" };
  if (typeof expectedToken !== "string" || expectedToken.length === 0 || value.token !== expectedToken) {
    return { kind: "ignore" };
  }
  if (value.v !== QA_IMAGE_FRAME_VERSION) return { kind: "invalid", reason: "version" };
  const type = value.type;
  if (type === "start") {
    if (!hasExactKeys(value, ["v", "token", "type", "total"])) return { kind: "invalid", reason: "start_shape" };
    const total = value.total;
    if (typeof total !== "number" || !Number.isInteger(total) || total < 1 || total > 100000) {
      return { kind: "invalid", reason: "start_total" };
    }
    return { kind: "start", total };
  }
  if (type === "cancel") {
    if (!hasExactKeys(value, ["v", "token", "type"])) return { kind: "invalid", reason: "cancel_shape" };
    return { kind: "cancel" };
  }
  if (type === "error") {
    if (!hasExactKeys(value, ["v", "token", "type", "code"])) return { kind: "invalid", reason: "error_shape" };
    const code = value.code;
    if (typeof code !== "string" || !(QA_IMAGE_FRAME_ERROR_CODES as readonly string[]).includes(code)) {
      return { kind: "invalid", reason: "error_code" };
    }
    return { kind: "error", code: code as QaImageFrameErrorCode };
  }
  if (type === "image") {
    if (!hasExactKeys(value, ["v", "token", "type", "name", "mimeType", "data"])) {
      return { kind: "invalid", reason: "image_shape" };
    }
    const { name, mimeType, data } = value;
    if (typeof name !== "string" || typeof mimeType !== "string" || typeof data !== "string") {
      return { kind: "invalid", reason: "image_fields" };
    }
    const normalized = normalizeQaImageMime(mimeType);
    if (!normalized || normalized !== mimeType) return { kind: "invalid", reason: "mime_type" };
    if (data.length > QA_IMAGE_MAX_JSON_BYTES) return { kind: "invalid", reason: "too_large" };
    if (!isCanonicalQaImageBase64(data)) return { kind: "invalid", reason: "base64" };
    let serialized: string;
    try {
      serialized = JSON.stringify(value);
    } catch {
      return { kind: "invalid", reason: "not_serializable" };
    }
    if (utf8ByteLength(serialized) > QA_IMAGE_MAX_JSON_BYTES) return { kind: "invalid", reason: "too_large" };
    return {
      kind: "image",
      input: { data, mimeType: normalized, fileName: sanitizeQaImageFileName(name) },
    };
  }
  return { kind: "invalid", reason: "type" };
}
