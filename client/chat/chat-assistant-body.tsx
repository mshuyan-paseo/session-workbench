import React, { useEffect, useMemo, useRef, useState } from "react";
import * as ReactNative from "react-native";
import { Pressable, Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { chatMessageTextHash, chatSessionImageReadRpc, chatSessionImagesListRpc } from "../../shared/chat-image-contract.ts";
import { QA_IMAGE_MAX_SIZE_LABEL } from "../../shared/qa-contract.ts";
import { analyzeChatAssistantBody, type ChatAssistantBodyModel } from "../../shared/chat-image-strip.ts";
import { type LoadedQaImage, useCachedSecureImage } from "../qa/qa-image.tsx";
import { ChatGalleryLightbox } from "./chat-gallery-lightbox.tsx";
import { ChatImageStrip } from "./image-strip.tsx";
import { chatInlineImageCacheKey } from "./chat-image-cache-keys.ts";
import { readChatSessionAssistantImageCompat } from "./chat-image-rpc-compat.ts";

// Same graceful getter pattern as image-strip.tsx: partial host/test RN namespaces never crash rendering.
let RNImage: any; let RNModal: any; let rnUseWindowDimensions: any;
try { RNImage = (ReactNative as any)?.Image; } catch { RNImage = undefined; }
try { RNModal = (ReactNative as any)?.Modal; } catch { RNModal = undefined; }
try { rnUseWindowDimensions = (ReactNative as any)?.useWindowDimensions; } catch { rnUseWindowDimensions = undefined; }
const useViewportDims: () => { width?: number; height?: number } = typeof rnUseWindowDimensions === "function"
  ? rnUseWindowDimensions
  : () => ({ width: 1280, height: 800 });

export interface ChatAssistantBodyProps {
  agentId: string;
  messageId: string;
  text: string;
  hostId: string;
  theme: PluginTheme;
  /** Optional override; omitted => auto compact on native, layout.compact===true, or viewport width <600. */
  compact?: boolean;
  /** Extra top margin for the pure-link strip beyond the body stack gap (defaults to 2 -> total ~8). */
  topMargin?: number;
  layout?: unknown;
  /** R256 r3 / O-01 residual: native annotations may compute analyzeChatAssistantBody(text) once for both body + offsets. */
  precomputedAnalysis?: ChatAssistantBodyModel;
}

interface InlineImageProps {
  agentId: string;
  messageId: string;
  /** R258: authoritative text fingerprint isolating reused messageIds in RPC + cache keys. */
  textHash: string;
  hostId: string;
  theme: PluginTheme;
  galleryIndex: number;
  alt: string;
  fileName: string;
  compact: boolean;
  onOpen: (image: LoadedQaImage, galleryIndex: number) => void;
}

function InlineChatImage({ agentId, messageId, textHash, hostId, theme, galleryIndex, alt, fileName, compact, onOpen }: InlineImageProps) {
  const rpc = useRpc(chatSessionImageReadRpc);
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const listRpc = useRpc(chatSessionImagesListRpc);
  const listRpcRef = useRef(listRpc);
  listRpcRef.current = listRpc;
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const label = alt.trim() || fileName.trim() || "图片";
  const key = chatInlineImageCacheKey(hostId, agentId, messageId, galleryIndex, textHash);
  const state = useCachedSecureImage(key, label, () => readChatSessionAssistantImageCompat({
    hostId, agentId, locator: messageId, index: galleryIndex, textHash,
    readRpc: input => rpcRef.current(input),
    listRpc: input => listRpcRef.current(input),
  }));
  const [aspectRatio, setAspectRatio] = useState<number>(4 / 3);
  const frameStyle: any = {
    width: "100%", maxWidth: "100%", aspectRatio, marginVertical: 4, borderRadius: 12, borderWidth: 1,
    borderColor: c.border, backgroundColor: c.surface1, overflow: "hidden",
    alignItems: "center", justifyContent: "center", alignSelf: "stretch", minWidth: 0,
  };
  if (state.status === "loading" || state.status === "evicted" || (state.status === "ready" && !state.image)) {
    return (
      <View testID={`chat-inline-image-loading-${galleryIndex}`} accessibilityLabel={`图片加载中：${label}`} style={frameStyle}>
        <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4 }}>图片加载中…</Text>
      </View>
    );
  }
  if (state.status === "error") {
    const oversized = state.code === "TOO_LARGE";
    const oversizedLabel = `图片过大（单张上限 ${QA_IMAGE_MAX_SIZE_LABEL}）`;
    return (
      <View testID={`chat-inline-image-error-${galleryIndex}`} accessibilityLabel={oversized ? oversizedLabel : `图片暂不可用：${label}`} style={frameStyle}>
        <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4, textAlign: "center", paddingHorizontal: 16 }}>
          {oversized ? oversizedLabel : "图片暂不可用"}
        </Text>
      </View>
    );
  }
  const image = state.image!;
  const content = RNImage ? (
    <RNImage
      source={{ uri: image.uri }}
      style={{ width: "100%", height: "100%" }}
      resizeMode="contain"
      accessibilityLabel={label}
      onLoad={(event: any) => {
        const source = event?.nativeEvent?.source;
        const width = Number(source?.width);
        const height = Number(source?.height);
        if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
          const next = Math.max(0.5, Math.min(3, width / height));
          setAspectRatio(prev => (Math.abs(prev - next) < 0.01 ? prev : next));
        }
      }}
    />
  ) : (
    <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: base + 4 }}>{label}</Text>
  );
  return (
    <Pressable
      testID={`chat-inline-image-${galleryIndex}`}
      accessibilityRole="button"
      accessibilityLabel={`查看大图：${label}`}
      onPress={() => onOpen(image, galleryIndex)}
      style={({ pressed }: any) => ({ ...frameStyle, opacity: pressed ? 0.86 : 1 })}
    >
      {content}
    </Pressable>
  );
}

/**
 * R256 / REQ-124 shared assistant message body (native annotations + desktop web shell):
 *  - pure text messages render exactly one public <Markdown> block (zero churn);
 *  - legal local raster inline images `![...]` are split out of Markdown and rendered as clean full-width
 *    clickable images that open OUR multi-image ChatGalleryLightbox at the exact whole-message gallery index;
 *  - pure local raster links `[label](local.png)` stay in Markdown (blue links) and are collected below by
 *    ChatImageStrip into one horizontal thumbnail row; paths already rendered as inline images are excluded.
 */
export function ChatAssistantBody({ agentId, messageId, text, hostId, theme, compact, topMargin, layout, precomputedAnalysis }: ChatAssistantBodyProps) {
  const dims = useViewportDims();
  let nativeOS = false;
  try { nativeOS = (ReactNative as any)?.Platform?.OS !== "web"; } catch { nativeOS = false; }
  const layoutCompact = !!(layout && typeof layout === "object" && (layout as any).compact === true);
  const viewportWidth = Number(dims?.width) > 0 ? Number(dims.width) : 1280;
  // MF-03: same auto-compact rule as image-strip.tsx; never default to desktop false.
  const effectiveCompact = compact ?? (nativeOS || layoutCompact || viewportWidth < 600);
  // R258: Antigravity may reuse `step-N` ids after account switch; hash the authoritative text once.
  const textHash = useMemo(() => chatMessageTextHash(text), [text]);
  // O-01: one AST walk gives both split blocks and the precomputed pure-link strip extraction.
  const model = useMemo<ChatAssistantBodyModel>(() => {
    if (precomputedAnalysis) return precomputedAnalysis;
    try { return analyzeChatAssistantBody(text); }
    catch { return { blocks: [{ kind: "markdown", text, startOffset: 0 }], strip: { items: [], total: 0, countCapped: false } }; }
  }, [text, precomputedAnalysis]);
  const blocks = model.blocks;
  const [preview, setPreview] = useState<{ image: LoadedQaImage; index: number } | null>(null);
  useEffect(() => { setPreview(null); }, [hostId, agentId, messageId, text]);
  const c = theme.colors;
  const lightbox = preview ? (
    <ChatGalleryLightbox
      agentId={agentId}
      messageId={messageId}
      textHash={textHash}
      hostId={hostId}
      initialImage={preview.image}
      initialIndex={preview.index}
      initialMatch="gallery"
      theme={theme}
      compact={effectiveCompact}
      layout={layout}
      onClose={() => setPreview(null)}
    />
  ) : null;
  // Fragment (no extra host wrapper): on native, Markdown remains a direct child of the annotated
  // Message View so the private selection-menu fiber probe keeps working; parent stack gaps provide spacing.
  return (
    <>
      {blocks.map((block, index) => {
        if (block.kind === "inline_image") {
          return (
            <InlineChatImage
              key={`inline-${block.galleryIndex}-${index}`}
              agentId={agentId}
              messageId={messageId}
              textHash={textHash}
              hostId={hostId}
              theme={theme}
              galleryIndex={block.galleryIndex}
              alt={block.alt}
              fileName={block.fileName}
              compact={effectiveCompact}
              onOpen={(image, galleryIndex) => setPreview({ image, index: galleryIndex })}
            />
          );
        }
        if (block.text.trim().length === 0) return null;
        return <Markdown key={`markdown-${index}`}>{block.text}</Markdown>;
      })}
      {model.strip.items.length > 0 ? (
        <ChatImageStrip
          agentId={agentId}
          messageId={messageId}
          textHash={textHash}
          text={text}
          hostId={hostId}
          theme={theme}
          compact={effectiveCompact}
          extraction={model.strip}
          topMargin={topMargin ?? 8}
          layout={layout}
        />
      ) : null}
      {preview ? (
        RNModal ? (
          <RNModal
            visible
            transparent
            animationType="none"
            presentationStyle="overFullScreen"
            statusBarTranslucent
            onRequestClose={() => setPreview(null)}
          >
            <View style={{ flex: 1, minWidth: 0, minHeight: 0, backgroundColor: c.surface0 }}>{lightbox}</View>
          </RNModal>
        ) : lightbox
      ) : null}
    </>
  );
}
