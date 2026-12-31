import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  chatMessageImageReadRpc,
  chatSessionImageReadRpc,
  chatSessionImagesListRpc,
  CHAT_SESSION_GALLERY_MAX_ITEMS,
  type ChatSessionGalleryItem,
} from "../../shared/chat-image-contract.ts";
import { type LoadedQaImage, peekCachedQaImageUri, prefetchSecureImage, useCachedNeighborImage, useCachedSecureImage, useQaImageCacheVersion } from "../qa/qa-image.tsx";
import { QaImageLightbox, lightboxErrorMessage, type QaImageFilmstripItem } from "../qa/qa-image-lightbox.tsx";
import { chatGalleryUserImageCacheKey, chatInlineImageCacheKey, chatStripImageCacheKey } from "./chat-image-cache-keys.ts";
import { markHostTextHashSupport, readChatMessageImageCompat, readChatSessionAssistantImageCompat } from "./chat-image-rpc-compat.ts";

/**
 * R251 主聊天整场相册控制器（职责单一，不撑大 image-strip.tsx）：
 *  - 点击附图立即用已加载图零延迟打开灯箱；同时异步拉取整场会话相册清单，定位当前图后升级多图；
 *  - 清单失败/畸形/仅当前 1 张时平滑保持单图灯箱，不报错；
 *  - 切换只按需加载当前图并轻量预载相邻 ±1（复用 qa-image.tsx 既有 32 张 / 80 MiB 硬上界缓存与 pin），
 *    绝不批量拉全会话所有图；useCachedSecureImage 的 key 守卫 + 取消标记防乱序响应覆盖当前图。
 */

const DEFAULT_GALLERY_ALT = "图片";

export interface ParsedChatGalleryList {
  items: ChatSessionGalleryItem[];
  truncated: boolean;
}

/** Defensive runtime parser: malformed/failed list responses degrade to null (single-image fallback). */
export function parseChatSessionGalleryListResponse(raw: unknown): ParsedChatGalleryList | null {
  if (!raw || typeof raw !== "object") return null;
  const response = raw as { ok?: unknown; items?: unknown; truncated?: unknown };
  if (response.ok !== true || !Array.isArray(response.items) || response.items.length > CHAT_SESSION_GALLERY_MAX_ITEMS) return null;
  const items: ChatSessionGalleryItem[] = [];
  for (const entry of response.items) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const item = entry as Record<string, unknown>;
    if (typeof item.messageId !== "string" || item.messageId.length === 0 || item.messageId.length > 300) return null;
    if (typeof item.index !== "number" || !Number.isInteger(item.index) || item.index < 0) return null;
    if (item.kind === "assistant") {
      if (typeof item.alt !== "string" || typeof item.fileName !== "string") return null;
      if (item.stripIndex !== undefined && (typeof item.stripIndex !== "number" || !Number.isInteger(item.stripIndex) || item.stripIndex < 0 || item.stripIndex > 7)) return null;
      if (item.textHash !== undefined && (typeof item.textHash !== "string" || !/^[0-9a-f]{16}$/.test(item.textHash))) return null;
      items.push({
        kind: "assistant",
        messageId: item.messageId,
        index: item.index,
        alt: item.alt,
        fileName: item.fileName,
        ...(typeof item.stripIndex === "number" ? { stripIndex: item.stripIndex } : {}),
        ...(typeof item.textHash === "string" ? { textHash: item.textHash } : {}),
      });
    } else if (item.kind === "user") {
      if (typeof item.imageId !== "string" || typeof item.alt !== "string") return null;
      if (item.fileName !== undefined && typeof item.fileName !== "string") return null;
      items.push({
        kind: "user",
        messageId: item.messageId,
        imageId: item.imageId,
        index: item.index,
        alt: item.alt,
        ...(typeof item.fileName === "string" && item.fileName.length > 0 ? { fileName: item.fileName } : {}),
      });
    } else {
      return null;
    }
  }
  return { items, truncated: response.truncated === true };
}

/**
 * Locate the assistant message image the user just clicked inside the chronological session gallery.
 * R256 / REQ-124: strip-tile clicks match `stripIndex` first (legacy servers without stripIndex fall back
 * to the matching item.index); inline big-image clicks pass matchMode="gallery" to match item.index.
 */
export function findAssistantGalleryIndex(
  items: readonly ChatSessionGalleryItem[],
  messageId: string,
  index: number,
  matchMode: "strip" | "gallery" = "strip",
  textHash?: string,
): number {
  const locate = (predicate: (item: any) => boolean): number => {
    if (matchMode === "gallery") {
      return items.findIndex(item => item.kind === "assistant" && item.messageId === messageId && item.index === index && predicate(item));
    }
    const byStripIndex = items.findIndex(item => item.kind === "assistant" && item.messageId === messageId && item.stripIndex === index && predicate(item));
    if (byStripIndex >= 0) return byStripIndex;
    return items.findIndex(item => item.kind === "assistant" && item.messageId === messageId && item.index === index && predicate(item));
  };
  if (textHash !== undefined && textHash.length > 0) {
    // R258: new servers tag assistant items with textHash; exact (messageId, textHash) wins so a
    // reused `step-67` never jumps to the wrong old message.
    const exact = locate(item => item.textHash === textHash);
    if (exact >= 0) return exact;
    // Legacy server compatibility: only items that carry no textHash at all may fall back to the
    // old messageId-only match; hashed items with another body must never be selected.
    return locate(item => item.textHash === undefined);
  }
  return locate(() => true);
}

interface GallerySlide {
  key: string;
  alt: string;
  fileName?: string;
  sourceHint: "AI 附图" | "我的图片";
  item: ChatSessionGalleryItem;
}

export interface ChatGalleryLightboxProps {
  agentId: string;
  messageId: string;
  /** R258: authoritative text fingerprint of the opened message; disambiguates reused messageIds. */
  textHash?: string;
  hostId: string;
  /** Loaded tile image already present in the bounded secure cache (zero-latency open). */
  initialImage: LoadedQaImage;
  /** Assistant Markdown candidate index of the clicked tile inside `messageId`. */
  initialIndex: number;
  /** R256: whether initialIndex is a message-bottom strip index (default) or an inline gallery index. */
  initialMatch?: "strip" | "gallery";
  theme: PluginTheme;
  compact?: boolean;
  /** R249 host layout pass-through for native top safe area. */
  layout?: unknown;
  onClose: () => void;
}

export function ChatGalleryLightbox({
  agentId, messageId, textHash, hostId, initialImage, initialIndex, initialMatch = "strip", theme, compact, layout, onClose,
}: ChatGalleryLightboxProps) {
  const listRpc = useRpc(chatSessionImagesListRpc);
  const readRpc = useRpc(chatSessionImageReadRpc);
  const oldReadRpc = useRpc(chatMessageImageReadRpc);
  const listRpcRef = useRef(listRpc);
  listRpcRef.current = listRpc;
  const readRpcRef = useRef(readRpc);
  readRpcRef.current = readRpc;
  const oldReadRpcRef = useRef(oldReadRpc);
  oldReadRpcRef.current = oldReadRpc;

  const [items, setItems] = useState<ChatSessionGalleryItem[] | null>(null);
  const [currentIndex, setCurrentIndex] = useState<number | null>(null);
  const cacheVersion = useQaImageCacheVersion();

  useEffect(() => {
    let cancelled = false;
    setItems(null);
    setCurrentIndex(null);
    (async () => {
      try {
        const res: any = await listRpcRef.current({ agentId });
        if (cancelled) return;
        const parsed = parseChatSessionGalleryListResponse(res);
        if (!parsed) {
          setItems([]);
          return;
        }
        // R4-B4: a valid list response with assistant entries is authoritative for host capability;
        // any item carrying a valid textHash marks the host new (never downgrade), all lacking it marks legacy.
        const assistantItems = parsed.items.filter(item => item.kind === "assistant");
        if (assistantItems.length > 0) {
          markHostTextHashSupport(hostId, assistantItems.some(item => item.kind === "assistant" && typeof item.textHash === "string"));
        }
        setItems(parsed.items);
        const matched = findAssistantGalleryIndex(parsed.items, messageId, initialIndex, initialMatch, textHash);
        if (matched >= 0) setCurrentIndex(matched);
      } catch {
        if (!cancelled) setItems([]);
      }
    })();
    return () => { cancelled = true; };
  }, [hostId, agentId, messageId, initialIndex, initialMatch, textHash]);

  const slides = useMemo<GallerySlide[]>(() => {
    if (!items) return [];
    // R256 / REQ-124 + r2 S-03: new servers tag pure-link assistant items with stripIndex. For legacy servers
    // (no stripIndex anywhere, opened via strip) assistant item.index is the strip index and keeps the strip cache key.
    // In every new-server response (opened from any inline big image OR response contains stripIndex items) ALL
    // non-stripBacked assistant items are host-rendered inline images: unify them under chatInlineImageCacheKey across
    // all messages so crossing messages reuses the already-loaded cache entry with zero extra READ and no duplicate slot.
    const hasStripAwareAssistant = items.some(entry => entry.kind === "assistant" && typeof entry.stripIndex === "number");
    const newServerGalleryResponse = initialMatch === "gallery" || hasStripAwareAssistant;
    return items.map(item => {
      if (item.kind === "assistant") {
        const stripBacked = typeof item.stripIndex === "number";
        const inlineKeyed = !stripBacked && newServerGalleryResponse;
        // R258: new-server items carry their own authoritative textHash. Legacy items without one
        // reuse the opened message's textHash only when they belong to that same message (so the
        // tile/inline cache entry remains shared); other legacy messages keep old unhashed keys.
        const itemTextHash = typeof item.textHash === "string" && item.textHash.length > 0
          ? item.textHash
          : (item.messageId === messageId ? textHash : undefined);
        return {
          // R256: pure-link strip candidates reuse the exact strip tile cache key (zero extra RPC);
          // host-rendered inline big images reuse the ChatAssistantBody inline gallery key.
          key: inlineKeyed
            ? chatInlineImageCacheKey(hostId, agentId, item.messageId, item.index, itemTextHash)
            : chatStripImageCacheKey(hostId, agentId, item.messageId, stripBacked ? item.stripIndex! : item.index, itemTextHash),
          alt: item.alt.trim() || item.fileName.trim() || DEFAULT_GALLERY_ALT,
          fileName: item.fileName.trim() || undefined,
          sourceHint: "AI 附图" as const,
          item,
        };
      }
      const alt = item.alt.trim() || item.fileName?.trim() || "用户图片";
      return {
        key: chatGalleryUserImageCacheKey(agentId, item.messageId, item.imageId, item.index),
        alt,
        fileName: item.fileName?.trim() || undefined,
        sourceHint: "我的图片" as const,
        item,
      };
    });
  }, [items, hostId, agentId, initialMatch, messageId, textHash]);

  const multiActive = items !== null && slides.length > 1 && currentIndex !== null && currentIndex >= 0 && currentIndex < slides.length;

  const fallbackSlide: GallerySlide = {
    key: initialMatch === "gallery"
      ? chatInlineImageCacheKey(hostId, agentId, messageId, initialIndex, textHash)
      : chatStripImageCacheKey(hostId, agentId, messageId, initialIndex, textHash),
    alt: initialImage.alt?.trim() || initialImage.fileName?.trim() || DEFAULT_GALLERY_ALT,
    fileName: initialImage.fileName,
    sourceHint: "AI 附图",
    item: { kind: "assistant", messageId, index: initialIndex, alt: initialImage.alt || "", fileName: initialImage.fileName || "", ...(textHash !== undefined && textHash.length > 0 ? { textHash } : {}) },
  };
  const activeSlide = multiActive ? slides[currentIndex!]! : fallbackSlide;
  const activeItem = activeSlide.item;

  const readSlide = useCallback((item: ChatSessionGalleryItem) => {
    if (item.kind === "assistant") {
      const itemTextHash = typeof item.textHash === "string" && item.textHash.length > 0
        ? item.textHash
        : (item.messageId === messageId ? textHash : undefined);
      return readChatSessionAssistantImageCompat({
        hostId, agentId, locator: item.messageId, index: item.index, textHash: itemTextHash,
        readRpc: input => readRpcRef.current(input),
        listRpc: input => listRpcRef.current(input),
      });
    }
    return readRpcRef.current({ agentId, kind: "user", locator: item.messageId, index: item.index });
  }, [hostId, agentId, messageId, textHash]);

  const readActive = () => {
    if (multiActive) return readSlide(activeItem);
    if (initialMatch === "gallery") {
      return readChatSessionAssistantImageCompat({
        hostId, agentId, locator: messageId, index: initialIndex, textHash,
        readRpc: input => readRpcRef.current(input),
        listRpc: input => listRpcRef.current(input),
      });
    }
    return readChatMessageImageCompat({
      hostId, agentId, messageId, index: initialIndex, textHash,
      oldReadRpc: input => oldReadRpcRef.current(input),
      listRpc: input => listRpcRef.current(input),
    });
  };
  const imageState = useCachedSecureImage(activeSlide.key, activeSlide.alt, readActive);
  // R255 r2：±1 相邻图只读订阅同一有限缓存（既有预载已发起），零额外 RPC/零新增 pin，未就绪 → undefined → 轻量加载占位。
  const prevSlide = multiActive && currentIndex !== null && currentIndex > 0 ? slides[currentIndex - 1] : undefined;
  const nextSlide = multiActive && currentIndex !== null && currentIndex < slides.length - 1 ? slides[currentIndex + 1] : undefined;
  const prevState = useCachedNeighborImage(prevSlide?.key, prevSlide?.alt ?? "上一张");
  const nextState = useCachedNeighborImage(nextSlide?.key, nextSlide?.alt ?? "下一张");

  useEffect(() => {
    if (imageState.status === "evicted") imageState.reload?.();
  }, [imageState.status, imageState.reload]);

  const navigate = useCallback((delta: -1 | 1) => {
    if (delta !== -1 && delta !== 1) return;
    setCurrentIndex(prev => {
      if (prev === null || items === null) return prev;
      const next = prev + delta;
      return next >= 0 && next < items.length ? next : prev;
    });
  }, [items]);
  const selectIndex = useCallback((target: number) => {
    if (!Number.isInteger(target) || items === null || target < 0 || target >= items.length) return;
    setCurrentIndex(target);
  }, [items]);

  // R251/R256 轻量预载：仅相邻 ±2（最多 4 张相邻图），命中缓存或已在途时零请求；绝不批量拉全会话。
  useEffect(() => {
    if (!multiActive || currentIndex === null) return;
    for (const target of [currentIndex - 2, currentIndex - 1, currentIndex + 1, currentIndex + 2]) {
      if (target < 0 || target >= slides.length) continue;
      const slide = slides[target];
      if (!slide) continue;
      prefetchSecureImage(slide.key, slide.alt, () => readSlide(slide.item));
    }
  }, [multiActive, currentIndex, slides, readSlide]);

  const uri = imageState.status === "ready" && imageState.image ? imageState.image.uri : "";
  const loading = imageState.status === "loading" || imageState.status === "evicted";
  const errorMessage = imageState.status === "error" ? lightboxErrorMessage(imageState.code) : null;
  const prevUri = prevState.status === "ready" && prevState.image ? prevState.image.uri : undefined;
  const nextUri = nextState.status === "ready" && nextState.image ? nextState.image.uri : undefined;
  const filmstripItems = useMemo<QaImageFilmstripItem[] | undefined>(() => {
    if (slides.length <= 1) return undefined;
    void cacheVersion; // re-read cached URIs whenever the bounded cache inserts/evicts
    return slides.map((slide, index) => ({
      key: slide.key,
      index,
      alt: slide.alt,
      ...(slide.fileName ? { fileName: slide.fileName } : {}),
      uri: peekCachedQaImageUri(slide.key),
    }));
  }, [slides, cacheVersion]);

  return (
    <QaImageLightbox
      uri={uri}
      cacheKey={activeSlide.key}
      alt={activeSlide.alt}
      {...(activeSlide.fileName ? { fileName: activeSlide.fileName } : {})}
      theme={theme}
      compact={compact}
      layout={layout}
      loading={loading}
      errorMessage={errorMessage}
      totalCount={multiActive ? slides.length : undefined}
      currentIndex={multiActive ? currentIndex! : undefined}
      onNavigate={multiActive ? navigate : undefined}
      sourceHint={multiActive ? activeSlide.sourceHint : undefined}
      prevUri={multiActive ? prevUri : undefined}
      nextUri={multiActive ? nextUri : undefined}
      prevAlt={multiActive ? prevSlide?.alt : undefined}
      nextAlt={multiActive ? nextSlide?.alt : undefined}
      filmstripItems={multiActive ? filmstripItems : undefined}
      onSelectIndex={multiActive ? selectIndex : undefined}
      onClose={onClose}
    />
  );
}
