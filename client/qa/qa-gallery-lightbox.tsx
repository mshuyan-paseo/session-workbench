import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { qaImageReadRpc, type QaRenderedBlock, type QaRenderedRound } from "../../shared/qa-contract.ts";
import { prefetchSecureImage, qaImageCacheKeyOf, useCachedSecureImage } from "./qa-image.tsx";
import { QaImageLightbox, lightboxErrorMessage } from "./qa-image-lightbox.tsx";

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
  useEffect(() => { setIndex(initialIndex); }, [initialKey, initialIndex]);
  const safeIndex = safeSlides.length > 0 ? Math.max(0, Math.min(safeSlides.length - 1, index)) : 0;
  const current = safeSlides[safeIndex];
  const multiMode = safeSlides.length > 1;

  const readSlide = useCallback((slide: QaGallerySlide | undefined) => {
    if (!slide) return Promise.resolve({ ok: false, code: "NOT_FOUND" });
    return rpcRef.current({ agentId: slide.agentId, topicId: slide.topicId, turnId: slide.turnId, block: slide.blockIndex, occurrence: 0, variant: "full" });
  }, []);
  const state = useCachedSecureImage(current?.key ?? "\u0000qa-gallery-empty", current?.alt ?? "图片", () => readSlide(current));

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

  useEffect(() => {
    if (!multiMode) return;
    for (const target of [safeIndex - 1, safeIndex + 1]) {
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
  return (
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
      onClose={onClose}
    />
  );
}
