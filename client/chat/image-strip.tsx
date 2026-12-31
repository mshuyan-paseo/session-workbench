import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as ReactNative from "react-native";
import { Pressable, ScrollView, Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { chatMessageImageReadRpc, chatMessageTextHash, chatSessionImagesListRpc } from "../../shared/chat-image-contract.ts";
import { QA_IMAGE_MAX_SIZE_LABEL } from "../../shared/qa-contract.ts";
import { chatStripOverflowLabel, extractChatStripImageCandidates, type ChatStripImageCandidate, type ChatStripImageExtraction } from "../../shared/chat-image-strip.ts";
import { type LoadedQaImage, useCachedSecureImage } from "../qa/qa-image.tsx";
import { ChatGalleryLightbox } from "./chat-gallery-lightbox.tsx";
import { chatStripImageCacheKey } from "./chat-image-cache-keys.ts";
import { readChatMessageImageCompat } from "./chat-image-rpc-compat.ts";

// Older hosts / partial RN mocks may expose getters that throw on namespace property access.
let RNImage: any; let RNModal: any; let rnUseWindowDimensions: any;
try { RNImage = (ReactNative as any)?.Image; } catch { RNImage = undefined; }
try { RNModal = (ReactNative as any)?.Modal; } catch { RNModal = undefined; }
try { rnUseWindowDimensions = (ReactNative as any)?.useWindowDimensions; } catch { rnUseWindowDimensions = undefined; }
const useWindowDims: () => { width: number; height: number } =
  typeof rnUseWindowDimensions === "function" ? rnUseWindowDimensions : () => ({ width: 1024, height: 768 });

type Outcome = "loading" | "ready" | "oversized" | "hidden";

export interface ChatImageStripProps {
  agentId: string;
  messageId: string;
  /** R258: optional precomputed authoritative text fingerprint; otherwise derived from `text`. */
  textHash?: string;
  text: string;
  hostId: string;
  theme: PluginTheme;
  /** Optional override (tests). Otherwise native and <=600px web use the compact 72×56 tile. */
  compact?: boolean;
  /** R1-S-04: top margin inside an existing parent stack gap. Web default 8; native parent gap6 -> pass 2. */
  topMargin?: number;
  /** R249/R251: host layout pass-through for native top safe-area resolution. */
  layout?: unknown;
  /** R256 r2 / O-01: precomputed pure-link extraction shared with ChatAssistantBody (one AST walk). */
  extraction?: ChatStripImageExtraction;
}

function stripKey(hostId: string, agentId: string, messageId: string, index: number, textHash: string): string {
  return chatStripImageCacheKey(hostId, agentId, messageId, index, textHash);
}

/** R208 pure classification used by UI and tests. Only TOO_LARGE has a visible disabled tile. */
export function classifyChatStripFailure(code: unknown): "oversized" | "hidden" {
  return code === "TOO_LARGE" ? "oversized" : "hidden";
}

interface TileProps {
  agentId: string;
  messageId: string;
  textHash: string;
  hostId: string;
  theme: PluginTheme;
  compact: boolean;
  candidate: ChatStripImageCandidate;
  onOutcome: (index: number, outcome: Outcome) => void;
  onOpen: (image: LoadedQaImage, index: number) => void;
}

function StripTile({ agentId, messageId, textHash, hostId, theme, compact, candidate, onOutcome, onOpen }: TileProps) {
  const rpc = useRpc(chatMessageImageReadRpc);
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const listRpc = useRpc(chatSessionImagesListRpc);
  const listRpcRef = useRef(listRpc);
  listRpcRef.current = listRpc;
  const label = candidate.alt.trim() || "图片";
  const key = stripKey(hostId, agentId, messageId, candidate.index, textHash);
  const state = useCachedSecureImage(key, label, () => readChatMessageImageCompat({
    hostId, agentId, messageId, index: candidate.index, textHash,
    oldReadRpc: input => rpcRef.current(input),
    listRpc: input => listRpcRef.current(input),
  }));
  const c = theme.colors;
  const width = compact ? 72 : 88;
  const height = compact ? 56 : 64;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const smLineH = sm + 4;

  useEffect(() => {
    if (state.status === "ready") onOutcome(candidate.index, "ready");
    else if (state.status === "error") onOutcome(candidate.index, classifyChatStripFailure(state.code));
    else onOutcome(candidate.index, "loading");
  }, [state.status, state.code, candidate.index, onOutcome]);

  if (state.status === "error") {
    if (classifyChatStripFailure(state.code) === "hidden") return null;
    return (
      <View
        testID={`chat-image-strip-oversized-${candidate.index}`}
        accessibilityLabel={`图片过大（单张上限 ${QA_IMAGE_MAX_SIZE_LABEL}）`}
        aria-disabled={true}
        style={{ width, height, borderRadius: 10, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface2 ?? c.surface1, alignItems: "center", justifyContent: "center" }}
      >
        <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, fontWeight: "500", textAlign: "center" }}>图片过大</Text>
      </View>
    );
  }
  if (state.status === "evicted") {
    // R244-r2 F1：缓存超硬上界兜底驱逐后不保留死 Blob URL；保守显示可点击重载占位，点击后重新读取。
    return (
      <Pressable
        testID={`chat-image-strip-evicted-${candidate.index}`}
        accessibilityRole="button"
        accessibilityLabel={`点击加载：${label}`}
        onPress={() => state.reload?.()}
        style={({ pressed }: any) => ({ width, height, borderRadius: 10, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface2 ?? c.surface1, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.78 : 1 })}
      >
        <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, fontWeight: "500", textAlign: "center" }}>点击加载</Text>
      </Pressable>
    );
  }
  if (state.status === "loading" || !state.image) {
    return (
      <View
        testID={`chat-image-strip-loading-${candidate.index}`}
        accessibilityLabel="图片加载中"
        style={{ width, height, borderRadius: 10, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface2 ?? c.surface1, alignItems: "center", justifyContent: "center", flexDirection: "row", gap: 3 }}
      >
        {[0.55, 0.82, 0.55].map((opacity, i) => (
          <View key={i} style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: c.foregroundMuted, opacity }} />
        ))}
      </View>
    );
  }
  const image = state.image;
  const content = RNImage
    ? <RNImage source={{ uri: image.uri }} style={{ width: "100%", height: "100%" }} resizeMode="cover" accessibilityLabel={label} />
    : <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>{label}</Text>;
  return (
    <Pressable
      testID={`chat-image-strip-item-${candidate.index}`}
      accessibilityRole="button"
      accessibilityLabel={`查看大图：${label}`}
      onPress={() => onOpen(image, candidate.index)}
      style={({ pressed }: any) => ({ width, height, borderRadius: 10, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, overflow: "hidden", opacity: pressed ? 0.86 : 1 })}
    >
      {content}
    </Pressable>
  );
}

/**
 * R208 message-bottom attachment strip. Purely additive sibling of the host Markdown body.
 * No candidates => zero nodes and zero RPC. Failed slots vanish; TOO_LARGE is a static notice;
 * the "+N" overflow ghost is never pressable and never causes a ninth request.
 */
export function ChatImageStrip({ agentId, messageId, textHash: textHashOverride, text, hostId, theme, compact: compactOverride, topMargin, layout, extraction: precomputedExtraction }: ChatImageStripProps) {
  const c = theme.colors;
  // R258: derive the stable fingerprint from the authoritative text held by this component.
  const computedTextHash = useMemo(() => chatMessageTextHash(text), [text]);
  const textHash = typeof textHashOverride === "string" && textHashOverride.length > 0 ? textHashOverride : computedTextHash;
  const extraction = useMemo(() => precomputedExtraction ?? extractChatStripImageCandidates(text), [text, precomputedExtraction]);
  const dims = useWindowDims();
  let nativeOS = false;
  try { nativeOS = (ReactNative as any)?.Platform?.OS !== "web"; } catch { nativeOS = false; }
  const compact = compactOverride ?? (nativeOS || dims.width < 600);
  const [outcomes, setOutcomes] = useState<Record<number, Outcome>>({});
  const [preview, setPreview] = useState<{ image: LoadedQaImage; index: number } | null>(null);
  useEffect(() => { setOutcomes({}); setPreview(null); }, [hostId, agentId, messageId, text]);
  const onOutcome = useCallback((index: number, outcome: Outcome) => {
    setOutcomes(prev => prev[index] === outcome ? prev : { ...prev, [index]: outcome });
  }, []);
  const onOpen = useCallback((image: LoadedQaImage, index: number) => setPreview({ image, index }), []);
  const overflow = chatStripOverflowLabel(extraction);
  if (extraction.items.length === 0) return null;
  const visible = extraction.items.filter(item => outcomes[item.index] !== "hidden");
  // All candidates failed with hidden codes (or were removed): the entire strip disappears.
  if (visible.length === 0) return null;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const lightbox = preview ? (
    <ChatGalleryLightbox
      agentId={agentId}
      messageId={messageId}
      textHash={textHash}
      hostId={hostId}
      initialImage={preview.image}
      initialIndex={preview.index}
      theme={theme}
      compact={compact}
      layout={layout}
      onClose={() => setPreview(null)}
    />
  ) : null;
  return (
    <>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        testID="chat-image-strip"
        accessibilityLabel="消息附图条"
        style={{ marginTop: topMargin ?? 8, maxWidth: "100%", flexGrow: 0 }}
        contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 8 }}
      >
        {visible.map(candidate => (
          <StripTile
            key={`${hostId}:${agentId}:${messageId}:${candidate.index}:${textHash}`}
            agentId={agentId}
            messageId={messageId}
            textHash={textHash}
            hostId={hostId}
            theme={theme}
            compact={compact}
            candidate={candidate}
            onOutcome={onOutcome}
            onOpen={onOpen}
          />
        ))}
        {overflow ? (
          <View
            testID="chat-image-strip-overflow"
            accessibilityLabel={`还有 ${overflow.slice(1)} 张未展示`}
            aria-disabled={true}
            style={{ width: 56, height: 56, borderRadius: 10, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, alignItems: "center", justifyContent: "center", opacity: 0.72 }}
          >
            <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: base + 4, fontWeight: "600" }}>{overflow}</Text>
          </View>
        ) : null}
      </ScrollView>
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
            <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>{lightbox}</View>
          </RNModal>
        ) : lightbox
      ) : null}
    </>
  );
}
