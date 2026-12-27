import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  QA_IMAGE_MESSAGES,
  addQaImageItem,
  clearQaImageItems,
  parseQaImageFrameMessage,
  qaImageFrameErrorNotice,
  removeQaImageItem,
  type QaImageBatchResult,
  type QaImageItem,
  type QaImageNotice,
  type QaImageRejectCode,
  type QaImageRejection,
} from "../../../shared/qa-images.ts";
import {
  isQaImageWeb,
  openQaImageFilePicker,
  readQaImageFile,
  subscribeQaImageWebInput,
  type QaWebInputSource,
  type QaWebReadErrorCode,
} from "./web.ts";

/**
 * R185 问答底部图片选择状态机（跨端）：
 *  - 状态只驻留内存：items/notice 不写草稿存储、不写 agent.metadata、不打印日志；
 *  - Web/桌面：挂载期间文档级监听粘贴/拖拽；pickFiles() 打开浏览器文件选择；
 *  - 手机原生：QaImageBar 内的 HtmlFrame 回传经 acceptFrameMessage() 校验 token/结构/大小后入库；
 *  - 对外唯一运行时入口为 useQaImages()，发送载荷统一走 toHostImages(controller.items)。
 */

export interface QaImagesController {
  readonly items: readonly QaImageItem[];
  readonly notice: QaImageNotice | null;
  /** 本次挂载的手机 HtmlFrame 来源校验 token；只在内存中。 */
  readonly frameToken: string;
  /** Web/桌面：打开文件选择器；取消时给出提示。原生端为 no-op。 */
  readonly pickFiles: () => Promise<void>;
  /** 追加浏览器 File（或同结构对象）；逐张读取校验，部分成功，返回汇总。 */
  readonly addFiles: (files: readonly any[], source?: QaWebInputSource | "pick") => Promise<QaImageBatchResult>;
  /** R185 r2：同步读取最新内存图片（含 await 期间追加/删除），供自动离开判定与提交快照使用。 */
  readonly getItems: () => readonly QaImageItem[];
  readonly remove: (id: string) => void;
  readonly clear: () => void;
  /** 供 QaImageBar 的 HtmlFrame onMessage 调用；外部一般无需直接调用。 */
  readonly acceptFrameMessage: (value: unknown) => void;
  /** 供 QaImageBar 的 HtmlFrame onError 调用；不透传/记录错误原文。 */
  readonly handleFrameError: () => void;
}

function createFrameToken(): string {
  try {
    const g = globalThis as any;
    if (g.crypto && typeof g.crypto.getRandomValues === "function" && typeof g.Uint8Array === "function") {
      const bytes = new g.Uint8Array(16);
      g.crypto.getRandomValues(bytes);
      let hex = "";
      for (let index = 0; index < bytes.length; index += 1) hex += Number(bytes[index]).toString(16).padStart(2, "0");
      return `qa_img_${hex}`;
    }
  } catch { /* fall through */ }
  return `qa_img_${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
}

function messageForReadError(code: QaWebReadErrorCode): string {
  switch (code) {
    case "unsupported_type": return QA_IMAGE_MESSAGES.unsupportedType;
    case "too_large": return QA_IMAGE_MESSAGES.tooLarge;
    case "decode_failed": return QA_IMAGE_MESSAGES.decodeFailed;
    case "read_failed": return QA_IMAGE_MESSAGES.readFailed;
  }
}

function noticeFromRejections(rejected: readonly QaImageRejection[]): QaImageNotice | null {
  if (rejected.length === 0) return null;
  const messages: string[] = [];
  for (const rejection of rejected) {
    if (!messages.includes(rejection.message)) messages.push(rejection.message);
  }
  const tone: QaImageNotice["tone"] = rejected.some((rejection) => rejection.code !== "duplicate") ? "error" : "info";
  return { text: messages.join("；"), tone };
}

export function useQaImages(): QaImagesController {
  const [items, setItemsState] = useState<readonly QaImageItem[]>([]);
  const [notice, setNoticeState] = useState<QaImageNotice | null>(null);
  const itemsRef = useRef<readonly QaImageItem[]>([]);
  const mountedRef = useRef(true);
  const tokenRef = useRef<string>("");
  if (tokenRef.current.length === 0) tokenRef.current = createFrameToken();

  const updateItems = useCallback((next: readonly QaImageItem[]) => {
    itemsRef.current = next;
    if (mountedRef.current) setItemsState(next);
  }, []);
  const updateNotice = useCallback((next: QaImageNotice | null) => {
    if (mountedRef.current) setNoticeState(next);
  }, []);
  const getItems = useCallback(() => itemsRef.current, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const addFiles = useCallback(async (
    files: readonly any[],
    source: QaWebInputSource | "pick" = "pick",
  ): Promise<QaImageBatchResult> => {
    void source;
    const list: any[] = [];
    try {
      if (files && typeof (files as any)[Symbol.iterator] === "function") {
        for (const file of files) list.push(file);
      }
    } catch { /* treat as unreadable input below */ }
    if (!isQaImageWeb()) {
      return { items: itemsRef.current, added: [], rejected: [], notice: null };
    }
    if (list.length === 0) {
      updateNotice({ text: QA_IMAGE_MESSAGES.cancel, tone: "info" });
      return { items: itemsRef.current, added: [], rejected: [], notice: null };
    }
    updateNotice(null);
    const added: QaImageItem[] = [];
    const rejected: QaImageRejection[] = [];
    for (const file of list) {
      let readResult;
      try {
        readResult = await readQaImageFile(file);
      } catch {
        readResult = { ok: false as const, code: "read_failed" as const, fileName: "图片" };
      }
      if (!mountedRef.current) break;
      if (!readResult.ok) {
        rejected.push({
          code: readResult.code as QaImageRejectCode,
          fileName: readResult.fileName,
          message: messageForReadError(readResult.code),
        });
        continue;
      }
      // R185 r2: never write back an await-stale snapshot. Merge each completion against the live ref so a
      // user removal during read cannot be resurrected and concurrently appended images cannot be overwritten.
      const result = addQaImageItem(itemsRef.current, readResult.input);
      if (result.item) {
        added.push(result.item);
        updateItems(result.items);
      }
      if (result.rejection) rejected.push(result.rejection);
    }
    const finalNotice = noticeFromRejections(rejected);
    updateNotice(finalNotice);
    return { items: itemsRef.current, added, rejected, notice: finalNotice };
  }, [updateItems, updateNotice]);

  const pickFiles = useCallback(async () => {
    if (!isQaImageWeb()) return;
    openQaImageFilePicker({
      onFiles: (files) => { void addFiles(files, "pick").catch(() => updateNotice({ text: QA_IMAGE_MESSAGES.readFailed, tone: "error" })); },
      onCancel: () => updateNotice({ text: QA_IMAGE_MESSAGES.cancel, tone: "info" }),
    });
  }, [addFiles, updateNotice]);

  useEffect(() => {
    if (!isQaImageWeb()) return undefined;
    return subscribeQaImageWebInput({
      onFiles: (files, source) => {
        void addFiles(files, source).catch(() => updateNotice({ text: QA_IMAGE_MESSAGES.readFailed, tone: "error" }));
      },
    });
  }, [addFiles, updateNotice]);

  const remove = useCallback((id: string) => {
    updateItems(removeQaImageItem(itemsRef.current, id));
    updateNotice(null);
  }, [updateItems, updateNotice]);

  const clear = useCallback(() => {
    updateItems(clearQaImageItems(itemsRef.current));
    updateNotice(null);
  }, [updateItems, updateNotice]);

  const acceptFrameMessage = useCallback((value: unknown) => {
    const parsed = parseQaImageFrameMessage(value, tokenRef.current);
    switch (parsed.kind) {
      case "ignore":
        return;
      case "invalid":
        updateNotice({ text: QA_IMAGE_MESSAGES.frameInvalid, tone: "error" });
        return;
      case "start":
        updateNotice(null);
        return;
      case "cancel":
        updateNotice({ text: QA_IMAGE_MESSAGES.cancel, tone: "info" });
        return;
      case "error":
        updateNotice({ text: qaImageFrameErrorNotice(parsed.code), tone: "error" });
        return;
      case "image": {
        const result = addQaImageItem(itemsRef.current, parsed.input);
        if (result.item) updateItems(result.items);
        if (result.rejection) {
          updateNotice({ text: result.rejection.message, tone: result.rejection.code === "duplicate" ? "info" : "error" });
        }
        return;
      }
    }
  }, [updateItems, updateNotice]);

  const handleFrameError = useCallback(() => {
    updateNotice({ text: QA_IMAGE_MESSAGES.frameError, tone: "error" });
  }, [updateNotice]);

  const frameToken = tokenRef.current;
  return useMemo<QaImagesController>(() => ({
    items,
    notice,
    frameToken,
    pickFiles,
    addFiles,
    getItems,
    remove,
    clear,
    acceptFrameMessage,
    handleFrameError,
  }), [items, notice, frameToken, pickFiles, addFiles, getItems, remove, clear, acceptFrameMessage, handleFrameError]);
}
