import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as ReactNative from "react-native";
import { View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { qaImageReadRpc, type QaRenderedBlock, type QaRenderedRound } from "../../shared/qa-contract.ts";
import { peekCachedQaImageUri, prefetchSecureImage, qaImageCacheKeyOf, useCachedNeighborImage, useCachedSecureImage, useQaImageCacheVersion } from "./qa-image.tsx";
import { QaImageLightbox, lightboxErrorMessage, type QaImageFilmstripItem } from "./qa-image-lightbox.tsx";

// R255 r2: 原生全屏灯箱必须运行在宿主侧边栏 Drawer 之上的原生 Modal 层，隔离右滑拉出会话列表手势；
// 测试替身/旧宿主无 Modal 时平滑降级直接渲染灯箱（与 chat/image-strip.tsx 相同策略）。
let RNModal: any;
try { RNModal = (ReactNative as any)?.Modal; } catch { RNModal = undefined; }
function isNativeNativePlatform(): boolean {
  try {
    const os = String((ReactNative as any)?.Platform?.OS ?? "web").toLowerCase();
    return os === "ios" || os === "android";
  } catch { return false; }
}

/**
 * R251 问答面板同主题多轮图片队列：
 * 汇总当前问答主题已加载 rounds 中全部 image block（按轮次/块顺序旧→新），点开任意一张即定位到
 * 对应索引并复用 QaImageLightbox 的多图能力；图片读取复用 qaImageReadRpc 与既有 32 张/80 MiB 缓存，
 * 未命中时按需读取当前图并仅轻量预载相邻 ±1。
 */

export interface QaGallerySlide {
  key: string;
  agentId: string;
  topicId: string;
  turnId: string;
  blockIndex: number;
  alt: string;
  fileName?: string;
  sourceHint: "AI 附图" | "我的图片";
}

/** Flatten loaded rounds' image blocks into a stable chronological queue for the current topic. */
export function buildQaGallerySlides(rounds: readonly QaRenderedRound[] | null | undefined, agentId: string, topicId: string): QaGallerySlide[] {
  const slides: QaGallerySlide[] = [];
  if (!Array.isArray(rounds)) return slides;
  for (const round of rounds as readonly QaRenderedRound[]) {
    if (!round || !Array.isArray(round.blocks)) continue;
    (round.blocks as readonly QaRenderedBlock[]).forEach((block: QaRenderedBlock, blockIndex: number) => {
      if (!block || block.kind !== "image") return;
      const fileName = typeof block.fileName === "string" && block.fileName.trim().length > 0 ? block.fileName.trim() : undefined;
      slides.push({
        key: qaImageCacheKeyOf(agentId, topicId, round.turnId, blockIndex, 0),
        agentId,
        topicId,
        turnId: round.turnId,
        blockIndex,
        alt: block.alt?.trim() || fileName || "图片",
        ...(fileName ? { fileName } : {}),
        sourceHint: block.role === "user" ? "我的图片" : "AI 附图",
      });
    });
  }
  return slides;
}

/** R255 / REQ-123: minimal structural inputs for the cross-topic gallery (no import cycle with focus screens). */
export interface QaGalleryTopicEntry {
  readonly topicId: string;
}

export type QaGalleryRoundsByTopic = Readonly<Record<string, { readonly rounds?: readonly QaRenderedRound[] | null } | null | undefined>>;

/**
 * R255 / REQ-123: aggregate every loaded image of every currently visible QA topic, in the focus page's
 * topic display order — within one topic rounds/blocks keep their loaded chronological (old -> new) order.
 * Opening any image builds one multi-image queue so the user can swipe/click across topics; `initialKey`
 * locates the clicked image precisely. Unknown, duplicate, unloaded or prototypal topics are skipped safely.
 */
export function buildQaTopicsGallerySlides(
  entries: readonly QaGalleryTopicEntry[] | null | undefined,
  roundsByTopic: QaGalleryRoundsByTopic | null | undefined,
  agentId: string,
): QaGallerySlide[] {
  const slides: QaGallerySlide[] = [];
  if (!Array.isArray(entries) || !roundsByTopic || typeof roundsByTopic !== "object") return slides;
  const seen = new Set<string>();
  for (const entry of entries as readonly (QaGalleryTopicEntry | null | undefined)[]) {
    const topicId = entry && typeof entry.topicId === "string" ? entry.topicId : "";
    if (topicId.length === 0 || seen.has(topicId)) continue;
    seen.add(topicId);
    if (!Object.hasOwn(roundsByTopic, topicId)) continue;
    const state = roundsByTopic[topicId];
    if (!state || typeof state !== "object" || !Array.isArray(state.rounds)) continue;
    slides.push(...buildQaGallerySlides(state.rounds, agentId, topicId));
  }
  return slides;
}

export interface QaGalleryLightboxProps {
  slides: readonly QaGallerySlide[];
  initialKey: string;
  theme: PluginTheme;
  compact?: boolean;
  layout?: unknown;
  onClose: () => void;
}

export function QaGalleryLightbox({ slides, initialKey, theme, compact, layout, onClose }: QaGalleryLightboxProps) {
  const readRpc = useRpc(qaImageReadRpc);
  const rpcRef = useRef(readRpc);
  rpcRef.current = readRpc;
  const safeSlides = useMemo(() => Array.isArray(slides) ? slides : [], [slides]);
  const initialIndex = useMemo(() => {
    const found = safeSlides.findIndex(slide => slide.key === initialKey);
    return found >= 0 ? found : 0;
  }, [safeSlides, initialKey]);
  const [index, setIndex] = useState(initialIndex);
  const cacheVersion = useQaImageCacheVersion();
  useEffect(() => { setIndex(initialIndex); }, [initialKey, initialIndex]);
  const safeIndex = safeSlides.length > 0 ? Math.max(0, Math.min(safeSlides.length - 1, index)) : 0;
  const current = safeSlides[safeIndex];
  const multiMode = safeSlides.length > 1;

  const readSlide = useCallback((slide: QaGallerySlide | undefined) => {
    if (!slide) return Promise.resolve({ ok: false, code: "NOT_FOUND" });
    return rpcRef.current({ agentId: slide.agentId, topicId: slide.topicId, turnId: slide.turnId, block: slide.blockIndex, occurrence: 0, variant: "full" });
  }, []);
  const state = useCachedSecureImage(current?.key ?? "\u0000qa-gallery-empty", current?.alt ?? "图片", () => readSlide(current));
  // R255 r2：±1 相邻图只读订阅同一有限缓存（既有预载已发起），零额外 RPC/零新增 pin，未就绪时返回空 uri 显示轻量加载占位。
  const prevSlide = multiMode && safeIndex > 0 ? safeSlides[safeIndex - 1] : undefined;
  const nextSlide = multiMode && safeIndex < safeSlides.length - 1 ? safeSlides[safeIndex + 1] : undefined;
  const prevState = useCachedNeighborImage(prevSlide?.key, prevSlide?.alt ?? "上一张");
  const nextState = useCachedNeighborImage(nextSlide?.key, nextSlide?.alt ?? "下一张");

  useEffect(() => {
    if (state.status === "evicted") state.reload?.();
  }, [state.status, state.reload]);

  const navigate = useCallback((delta: -1 | 1) => {
    if (delta !== -1 && delta !== 1) return;
    setIndex(prev => {
      const next = prev + delta;
      return next >= 0 && next < safeSlides.length ? next : prev;
    });
  }, [safeSlides.length]);
  const selectIndex = useCallback((target: number) => {
    if (!Number.isInteger(target) || target < 0 || target >= safeSlides.length) return;
    setIndex(target);
  }, [safeSlides.length]);

  useEffect(() => {
    if (!multiMode) return;
    // R256 / REQ-124: bounded ±2 prefetch (at most 4 neighbors); never bulk-loads the whole gallery.
    for (const target of [safeIndex - 2, safeIndex - 1, safeIndex + 1, safeIndex + 2]) {
      if (target < 0 || target >= safeSlides.length) continue;
      const slide = safeSlides[target];
      if (!slide) continue;
      prefetchSecureImage(slide.key, slide.alt, () => readSlide(slide));
    }
  }, [multiMode, safeIndex, safeSlides, readSlide]);

  if (!current) return null;
  const uri = state.status === "ready" && state.image ? state.image.uri : "";
  const loading = state.status === "loading" || state.status === "evicted";
  const errorMessage = state.status === "error" ? lightboxErrorMessage(state.code) : null;
  const prevUri = prevState.status === "ready" && prevState.image ? prevState.image.uri : undefined;
  const nextUri = nextState.status === "ready" && nextState.image ? nextState.image.uri : undefined;
  const filmstripItems: QaImageFilmstripItem[] | undefined = multiMode ? (() => {
    void cacheVersion;
    return safeSlides.map((slide, slideIndex) => ({
      key: slide.key,
      index: slideIndex,
      alt: slide.alt,
      ...(slide.fileName ? { fileName: slide.fileName } : {}),
      uri: peekCachedQaImageUri(slide.key),
    }));
  })() : undefined;
  const lightbox = (
    <QaImageLightbox
      uri={uri}
      cacheKey={current.key}
      alt={current.alt}
      {...(current.fileName ? { fileName: current.fileName } : {})}
      theme={theme}
      compact={compact}
      layout={layout}
      loading={loading}
      errorMessage={errorMessage}
      totalCount={multiMode ? safeSlides.length : undefined}
      currentIndex={multiMode ? safeIndex : undefined}
      onNavigate={multiMode ? navigate : undefined}
      sourceHint={multiMode ? current.sourceHint : undefined}
      prevUri={multiMode ? prevUri : undefined}
      nextUri={multiMode ? nextUri : undefined}
      prevAlt={multiMode ? prevSlide?.alt : undefined}
      nextAlt={multiMode ? nextSlide?.alt : undefined}
      filmstripItems={multiMode ? filmstripItems : undefined}
      onSelectIndex={multiMode ? selectIndex : undefined}
      onClose={onClose}
    />
  );
  if (RNModal && isNativeNativePlatform()) {
    return (
      <RNModal
        visible
        transparent
        animationType="none"
        presentationStyle="overFullScreen"
        statusBarTranslucent
        onRequestClose={onClose}
      >
        <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>{lightbox}</View>
      </RNModal>
    );
  }
  return lightbox;
}
