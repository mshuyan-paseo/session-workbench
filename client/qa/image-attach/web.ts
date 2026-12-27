import { Platform } from "react-native";
import {
  QA_IMAGE_ACCEPT,
  QA_IMAGE_MAX_JSON_BYTES,
  inferQaImageMimeFromFileName,
  isCanonicalQaImageBase64,
  normalizeQaImageMime,
  qaImageJsonBytes,
  sanitizeQaImageFileName,
  sniffQaImageMimeFromBase64,
  type QaImageMimeType,
} from "../../../shared/qa-images.ts";

/**
 * R185 Web/桌面专属适配层（仓库约定同 client/qa/web.ts、client/annotations/web.ts）：
 * 所有浏览器 API（document/window/FileReader/Image/Blob/URL）只允许出现在本文件，
 * 且全部通过 globalThis 在调用时读取，并由 Platform.OS === "web" 门控。
 * 原生端不会执行这里的任何 DOM 路径；tsconfig 不启用 DOM lib，避免 DOM 全局泄漏到跨端代码。
 */

export function isQaImageWeb(): boolean {
  return (Platform as any)?.OS === "web";
}

export type QaWebReadErrorCode = "unsupported_type" | "too_large" | "decode_failed" | "read_failed";

export type QaWebReadResult =
  | { readonly ok: true; readonly input: { readonly data: string; readonly mimeType: QaImageMimeType; readonly fileName: string } }
  | { readonly ok: false; readonly code: QaWebReadErrorCode; readonly fileName: string };

function isBrowserFileLike(value: any): boolean {
  return Boolean(value) && typeof value === "object" && typeof value.size === "number";
}

function readAsDataUrl(file: any): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const g = globalThis as any;
      const Reader = g.FileReader;
      if (typeof Reader !== "function") { resolve(null); return; }
      const reader = new Reader();
      let settled = false;
      const finish = (value: string | null) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      reader.onload = () => finish(typeof reader.result === "string" ? reader.result : null);
      reader.onerror = () => finish(null);
      reader.onabort = () => finish(null);
      reader.readAsDataURL(file);
    } catch {
      resolve(null);
    }
  });
}

/**
 * 用浏览器自身解码器确认图片真的可解码（损坏/截断/伪装 SVG 会被拒绝）。
 * 先把纯 base64 解成 Blob URL 再交给 Image；加载完成即 revoke，不产生预览 URL 泄漏。
 */
function browserCanDecode(data: string, mimeType: QaImageMimeType): Promise<boolean> {
  return new Promise((resolve) => {
    const g = globalThis as any;
    let url: string | null = null;
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (url) {
        try { g.URL?.revokeObjectURL?.(url); } catch { /* best effort */ }
      }
      resolve(ok);
    };
    try {
      if (typeof g.atob !== "function" || typeof g.Uint8Array !== "function" || typeof g.Blob !== "function"
        || typeof g.URL?.createObjectURL !== "function" || typeof g.Image !== "function") {
        finish(false);
        return;
      }
      const binary = g.atob(data) as string;
      const bytes = new g.Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      const blob = new g.Blob([bytes], { type: mimeType });
      url = g.URL.createObjectURL(blob) as string;
      const img = new g.Image();
      img.onload = () => {
        const width = Number(img.naturalWidth ?? img.width ?? 0);
        const height = Number(img.naturalHeight ?? img.height ?? 0);
        finish(width > 0 && height > 0);
      };
      img.onerror = () => finish(false);
      img.onabort = () => finish(false);
      img.src = url;
    } catch {
      finish(false);
    }
  });
}

/**
 * 读取一个桌面/Web File：白名单 + 原始大小预算 + 纯 base64 + 魔数 + 浏览器解码 + 单张 JSON <= 2.5 MiB。
 * 不压缩、不改写像素；超限或损坏均返回明确原因代码供 UI 显示中文提示。
 */
export async function readQaImageFile(file: any): Promise<QaWebReadResult> {
  const rawName = typeof file?.name === "string" ? file.name : "";
  const fileName = sanitizeQaImageFileName(rawName);
  if (!isQaImageWeb()) return { ok: false, code: "unsupported_type", fileName };
  if (!isBrowserFileLike(file)) return { ok: false, code: "read_failed", fileName };
  const declared = normalizeQaImageMime(file.type) ?? inferQaImageMimeFromFileName(rawName);
  if (!declared) return { ok: false, code: "unsupported_type", fileName };
  // 任何原始字节 > floor(limit/4)*3 都必然产生超过预算的 base64，无需读入内存。
  const hardRawMax = Math.floor(QA_IMAGE_MAX_JSON_BYTES / 4) * 3;
  if (file.size > hardRawMax) return { ok: false, code: "too_large", fileName };
  if (file.size <= 0) return { ok: false, code: "decode_failed", fileName };

  const dataUrl = await readAsDataUrl(file);
  if (!dataUrl) return { ok: false, code: "read_failed", fileName };
  const marker = ";base64,";
  const at = dataUrl.indexOf(marker);
  if (dataUrl.slice(0, 5) !== "data:" || at < 5) return { ok: false, code: "decode_failed", fileName };
  const data = dataUrl.slice(at + marker.length);
  if (!isCanonicalQaImageBase64(data)) return { ok: false, code: "decode_failed", fileName };
  const actual = sniffQaImageMimeFromBase64(data);
  if (!actual) return { ok: false, code: "decode_failed", fileName };
  if (qaImageJsonBytes(data, actual) > QA_IMAGE_MAX_JSON_BYTES) return { ok: false, code: "too_large", fileName };
  const decodable = await browserCanDecode(data, actual);
  if (!decodable) return { ok: false, code: "decode_failed", fileName };
  return { ok: true, input: { data, mimeType: actual, fileName } };
}

export interface QaWebPickerHandlers {
  readonly onFiles: (files: any[]) => void;
  readonly onCancel: () => void;
}

/**
 * 选择图片：临时创建一个浏览器原生 input[type=file][multiple]，点击后等待 change/cancel 并清理。
 * 取消（cancel 事件或空选择）明确回调 onCancel；不支持 cancel 的旧环境可能没有提示。
 */
export function openQaImageFilePicker(handlers: QaWebPickerHandlers): void {
  if (!isQaImageWeb()) return;
  const g = globalThis as any;
  const doc = g.document;
  if (!doc || typeof doc.createElement !== "function" || !doc.body || typeof doc.body.appendChild !== "function") {
    handlers.onCancel();
    return;
  }
  let input: any;
  try {
    input = doc.createElement("input");
    input.type = "file";
    input.accept = QA_IMAGE_ACCEPT;
    input.multiple = true;
    input.setAttribute("data-qa-image-picker", "true");
    input.style.position = "fixed";
    input.style.left = "-10000px";
    input.style.top = "0";
    input.style.opacity = "0";
    input.style.pointerEvents = "none";
  } catch {
    handlers.onCancel();
    return;
  }
  let settled = false;
  const cleanup = () => {
    try { input.removeEventListener("change", onChange); } catch { /* ignore */ }
    try { input.removeEventListener("cancel", onCancel); } catch { /* ignore */ }
    try { if (input.parentNode) input.parentNode.removeChild(input); } catch { /* ignore */ }
  };
  const onChange = () => {
    if (settled) return;
    settled = true;
    const files: any[] = [];
    try {
      const list = input.files;
      if (list && typeof list.length === "number") {
        for (let index = 0; index < list.length; index += 1) files.push(list[index]);
      }
    } catch { /* empty selection below */ }
    cleanup();
    if (files.length === 0) handlers.onCancel();
    else handlers.onFiles(files);
  };
  const onCancel = () => {
    if (settled) return;
    settled = true;
    cleanup();
    handlers.onCancel();
  };
  try {
    input.addEventListener("change", onChange);
    input.addEventListener("cancel", onCancel);
    doc.body.appendChild(input);
    input.click();
  } catch {
    if (!settled) {
      settled = true;
      cleanup();
      handlers.onCancel();
    }
  }
}

export type QaWebInputSource = "paste" | "drop";

export interface QaWebInputHandlers {
  readonly onFiles: (files: any[], source: QaWebInputSource) => void;
}

function filesFromTransfer(dataTransfer: any): any[] {
  const files: any[] = [];
  if (!dataTransfer) return files;
  try {
    const list = dataTransfer.files;
    if (list && typeof list.length === "number") {
      for (let index = 0; index < list.length; index += 1) {
        if (list[index]) files.push(list[index]);
      }
    }
  } catch { /* fall through to items */ }
  if (files.length === 0) {
    try {
      const items = dataTransfer.items;
      if (items && typeof items.length === "number") {
        for (let index = 0; index < items.length; index += 1) {
          const item = items[index];
          if (item && item.kind === "file" && typeof item.getAsFile === "function") {
            const file = item.getAsFile();
            if (file) files.push(file);
          }
        }
      }
    } catch { /* ignore */ }
  }
  return files;
}

function looksLikeImageFile(file: any): boolean {
  const type = typeof file?.type === "string" ? file.type.toLowerCase() : "";
  if (type.startsWith("image/")) return true;
  return inferQaImageMimeFromFileName(file?.name) !== null;
}

function isFileDrag(event: any): boolean {
  const types = event?.dataTransfer?.types;
  if (!types) return false;
  if (typeof types.includes === "function") {
    try { return Boolean(types.includes("Files")); } catch { return false; }
  }
  if (typeof types.length === "number") {
    for (let index = 0; index < types.length; index += 1) {
      if (types[index] === "Files") return true;
    }
  }
  return false;
}

/**
 * 文档级粘贴/拖拽监听（仅 Web）：
 *  - 粘贴：只有剪贴板里确实带图片文件时才 preventDefault/stopPropagation；纯文字/纯文本粘贴完全不拦截。
 *  - 拖拽：只有 dataTransfer 携带 Files 时才成为投放目标；纯文字拖拽不拦截。
 * 返回清理函数；原生端直接返回空清理函数，不读取 DOM 全局。
 */
export function subscribeQaImageWebInput(handlers: QaWebInputHandlers): () => void {
  if (!isQaImageWeb()) return () => {};
  const g = globalThis as any;
  const win = g.window;
  const doc = g.document;
  if (!win || !doc || typeof doc.addEventListener !== "function" || typeof doc.removeEventListener !== "function") return () => {};

  const onPaste = (event: any) => {
    try {
      const dataTransfer = event?.clipboardData;
      if (!dataTransfer) return;
      const files = filesFromTransfer(dataTransfer);
      if (files.length === 0) return;
      // 图片/声明为 image/* 的剪贴板文件才接管；纯文字粘贴根本走不到这里。
      if (!files.some((file) => looksLikeImageFile(file))) return;
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      handlers.onFiles(files, "paste");
    } catch { /* 不让输入事件处理异常打断用户输入 */ }
  };

  const onDragOver = (event: any) => {
    try {
      if (!isFileDrag(event)) return;
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (event.dataTransfer) {
        try { event.dataTransfer.dropEffect = "copy"; } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  };

  const onDrop = (event: any) => {
    try {
      if (!isFileDrag(event)) return;
      const files = filesFromTransfer(event.dataTransfer);
      if (files.length === 0) return;
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      handlers.onFiles(files, "drop");
    } catch { /* ignore */ }
  };

  doc.addEventListener("paste", onPaste, true);
  doc.addEventListener("dragenter", onDragOver, true);
  doc.addEventListener("dragover", onDragOver, true);
  doc.addEventListener("drop", onDrop, true);
  return () => {
    try { doc.removeEventListener("paste", onPaste, true); } catch { /* ignore */ }
    try { doc.removeEventListener("dragenter", onDragOver, true); } catch { /* ignore */ }
    try { doc.removeEventListener("dragover", onDragOver, true); } catch { /* ignore */ }
    try { doc.removeEventListener("drop", onDrop, true); } catch { /* ignore */ }
  };
}
