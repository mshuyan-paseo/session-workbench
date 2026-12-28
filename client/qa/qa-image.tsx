import { useEffect, useRef, useState } from "react";
import * as ReactNative from "react-native";
import { Pressable, Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { QA_IMAGE_READ_RPC_NAME, qaImageReadRpc, chatTimelineImageReadRpc, type ChatTimelineImageReadInput, type QaImageReadInput } from "../../shared/qa-contract.ts";
import { createQaImageUri, revokeQaImageUri } from "./web.ts";

/**
 * R145 本地图片懒加载缩略图（服务端安全白名单 realpath + 魔数 + ≤4 MiB 栅格图）。
 * 客户端只持位置 token，永不传路径；Web 用 Blob URL，原生退回 data URI。
 * 缓存 LRU：32 张 / 80 MiB（≥ 单主题 16 张上限）；当前页面/大图预览正在引用的 Blob URL 以引用计数钉住，
 * 严禁被 LRU 淘汰撤销，仅在无引用且超限时回收。
 */

// 通过命名空间按需取 RN Image：宿主/测试替身未提供 Image 时降级为 alt 文本占位，绝不因缺导出崩溃。
let RNImage: any;
try { RNImage = (ReactNative as any)?.Image; } catch { RNImage = undefined; }
const MAX_CACHE_ENTRIES = 32;
const MAX_CACHE_BYTES = 80 * 1024 * 1024;

export interface LoadedQaImage {
  uri: string;
  mime: string;
  byteLength: number;
  alt: string;
  fileName?: string;
}

interface CacheEntry extends LoadedQaImage {
  key: string;
  base64: string;
}

const imageCache = new Map<string, CacheEntry>();
let cachedBytes = 0;
const pinnedKeys = new Map<string, number>();
const pinnedUris = new Map<string, number>();

function isPinned(entry: CacheEntry): boolean {
  return pinnedKeys.has(entry.key) || pinnedUris.has(entry.uri);
}

function cacheKeyOf(input: QaImageReadInput): string {
  return `${input.agentId}\u0000${input.topicId}\u0000${input.turnId}\u0000${input.block}\u0000${input.occurrence ?? 0}`;
}

/** R204：主聊天图片缓存键带命名空间前缀，绝不复用/污染 QA 图片键。 */
function cacheKeyOfChat(input: ChatTimelineImageReadInput): string {
  return `chat\u0000${input.agentId}\u0000${input.messageId}\u0000${input.occurrence}`;
}

function dropEntry(key: string, force = false): void {
  const entry = imageCache.get(key);
  if (!entry) return;
  if (!force && isPinned(entry)) return;
  imageCache.delete(key);
  cachedBytes -= entry.byteLength;
  revokeQaImageUri(entry.uri);
}

function evictIfNeeded(): void {
  while (imageCache.size > MAX_CACHE_ENTRIES || (cachedBytes > MAX_CACHE_BYTES && imageCache.size > 1)) {
    // Map 迭代顺序即 LRU 顺序；只淘汰确认无引用的最旧项。
    let victim: string | undefined;
    for (const [key, entry] of imageCache) {
      if (!isPinned(entry)) { victim = key; break; }
    }
    if (victim === undefined) break;
    dropEntry(victim, true);
  }
}

function rememberImage(key: string, value: Omit<CacheEntry, "key">): CacheEntry {
  const existing = imageCache.get(key);
  if (existing) {
    imageCache.delete(key);
    cachedBytes -= existing.byteLength;
    if (existing.uri !== value.uri) revokeQaImageUri(existing.uri);
  }
  const entry: CacheEntry = { key, ...value };
  imageCache.set(key, entry);
  cachedBytes += entry.byteLength;
  evictIfNeeded();
  return entry;
}

export function resetQaImageCacheForTests(): void {
  pinnedKeys.clear();
  pinnedUris.clear();
  for (const key of [...imageCache.keys()]) dropEntry(key, true);
  cachedBytes = 0;
}

export function pinQaImageKey(key: string): void {
  pinnedKeys.set(key, (pinnedKeys.get(key) ?? 0) + 1);
}

export function unpinQaImageKey(key: string): void {
  const next = (pinnedKeys.get(key) ?? 0) - 1;
  if (next > 0) pinnedKeys.set(key, next); else pinnedKeys.delete(key);
  evictIfNeeded();
}

export function pinQaImageUri(uri: string): void {
  pinnedUris.set(uri, (pinnedUris.get(uri) ?? 0) + 1);
}

export function unpinQaImageUri(uri: string): void {
  const next = (pinnedUris.get(uri) ?? 0) - 1;
  if (next > 0) pinnedUris.set(uri, next); else pinnedUris.delete(uri);
  evictIfNeeded();
}

export function getCachedQaImage(input: QaImageReadInput): LoadedQaImage | null {
  const entry = imageCache.get(cacheKeyOf(input));
  return entry ? { uri: entry.uri, mime: entry.mime, byteLength: entry.byteLength, alt: entry.alt, ...(entry.fileName ? { fileName: entry.fileName } : {}) } : null;
}

const ERROR_LABEL: Record<string, string> = {
  TOO_LARGE: "图片过大", UNSUPPORTED: "不支持的图片格式", NOT_ALLOWED: "图片不可访问", NOT_FOUND: "图片不存在",
};

export interface QaImageProps {
  agentId: string;
  topicId: string;
  turnId: string;
  blockIndex: number;
  alt: string;
  fileName?: string;
  size?: number;
  theme: PluginTheme;
  compact?: boolean;
  onOpen?: (image: LoadedQaImage, input: QaImageReadInput) => void;
}

type LoadedImageState = { status: "loading" | "ready" | "error"; image?: LoadedQaImage; code?: string };

function useLoadedImage(
  key: string,
  alt: string,
  fileName: string | undefined,
  deps: readonly unknown[],
  read: () => Promise<any>,
): LoadedImageState {
  const readRef = useRef(read);
  readRef.current = read;
  const initial = imageCache.get(key);
  const [state, setState] = useState<LoadedImageState>(initial
    ? { status: "ready", image: { uri: initial.uri, mime: initial.mime, byteLength: initial.byteLength, alt: initial.alt, ...(initial.fileName ? { fileName: initial.fileName } : {}) } }
    : { status: "loading" });

  // 当前已挂载缩略图持有的 Blob URL 全程钉住；切换主题/卸载后才允许按 LRU 回收。
  useEffect(() => {
    pinQaImageKey(key);
    return () => { unpinQaImageKey(key); };
  }, [key]);

  useEffect(() => {
    let cancelled = false;
    const hit = imageCache.get(key);
    if (hit) {
      setState({ status: "ready", image: { uri: hit.uri, mime: hit.mime, byteLength: hit.byteLength, alt, ...(hit.fileName ? { fileName: hit.fileName } : {}) } });
      return () => { cancelled = true; };
    }
    setState({ status: "loading" });
    (async () => {
      try {
        const res: any = await readRef.current();
        if (cancelled) return;
        if (!res || res.ok !== true) {
          setState({ status: "error", code: typeof res?.code === "string" ? res.code : "NOT_FOUND" });
          return;
        }
        const uri = createQaImageUri(res.mime, res.base64);
        const entry = rememberImage(key, { uri, mime: res.mime, byteLength: res.byteLength, alt, base64: res.base64, ...(fileName ? { fileName } : {}) });
        if (!cancelled) setState({ status: "ready", image: { uri: entry.uri, mime: entry.mime, byteLength: entry.byteLength, alt, ...(fileName ? { fileName } : {}) } });
      } catch {
        if (!cancelled) setState({ status: "error", code: "NOT_FOUND" });
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, alt, fileName, ...deps]);
  return state;
}

function ImageFrameState({ state, label, kindPrefix, idSuffix, theme, compact, onOpen }: {
  state: LoadedImageState;
  label: string;
  kindPrefix: string;
  idSuffix: string;
  theme: PluginTheme;
  compact?: boolean;
  onOpen?: (image: LoadedQaImage) => void;
}) {
  const c = theme.colors;
  const sm = theme.fontSize?.sm ?? 12;
  const maxW = compact ? 220 : 280;
  const height = compact ? 132 : 158;
  const frameStyle = {
    width: maxW, maxWidth: "100%" as const, height, borderRadius: 10, overflow: "hidden" as const,
    borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, justifyContent: "center" as const, alignItems: "center" as const,
  };
  if (state.status === "ready" && state.image) {
    const image = state.image;
    const content = RNImage
      ? <RNImage source={{ uri: image.uri }} style={{ width: "100%", height: "100%" }} resizeMode="cover" accessibilityLabel={label} />
      : <Text style={{ color: c.foregroundMuted, fontSize: sm }}>{label}</Text>;
    if (!onOpen) return <View testID={`${kindPrefix}-${idSuffix}`} style={frameStyle}>{content}</View>;
    return (
      <Pressable
        testID={`${kindPrefix}-${idSuffix}`}
        accessibilityRole="button"
        accessibilityLabel={`查看大图：${label}`}
        onPress={() => onOpen(image)}
        style={({ pressed }) => ({ ...frameStyle, opacity: pressed ? 0.85 : 1 })}
      >
        {content}
      </Pressable>
    );
  }
  if (state.status === "error") {
    return (
      <View testID={`${kindPrefix}-error-${idSuffix}`} style={frameStyle}>
        <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4, textAlign: "center", paddingHorizontal: 10 }}>
          {ERROR_LABEL[state.code ?? ""] ?? "图片不可用"}
        </Text>
        <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4, textAlign: "center", paddingHorizontal: 10 }} numberOfLines={1}>{label}</Text>
      </View>
    );
  }
  return (
    <View testID={`${kindPrefix}-loading-${idSuffix}`} style={frameStyle}>
      <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4 }}>图片加载中…</Text>
    </View>
  );
}

export function QaImage({ agentId, topicId, turnId, blockIndex, alt, fileName, theme, compact, onOpen }: QaImageProps) {
  const rpc = useRpc(qaImageReadRpc);
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const input: QaImageReadInput = { agentId, topicId, turnId, block: blockIndex, occurrence: 0, variant: "thumb" };
  const key = cacheKeyOf(input);
  const state = useLoadedImage(key, alt, fileName, [agentId, topicId, turnId, blockIndex], () => rpcRef.current(input));
  const label = alt?.trim().length ? alt.trim() : "图片";
  return (
    <ImageFrameState
      state={state}
      label={label}
      kindPrefix="qa-image"
      idSuffix={`${turnId}-${blockIndex}`}
      theme={theme}
      compact={compact}
      onOpen={onOpen ? image => onOpen(image, { ...input, variant: "full" }) : undefined}
    />
  );
}

export interface ChatTimelineImageProps {
  agentId: string;
  messageId: string;
  occurrence: number;
  alt: string;
  theme: PluginTheme;
  compact?: boolean;
  onOpen?: (image: LoadedQaImage) => void;
}

/**
 * R204 主聊天本地设计图缩略图：复用 QaImage 同一套 LRU 缓存（32 张 / 80 MiB）、引用钉住、
 * 安全错误降级与尺寸；客户端只经新 RPC 传 { agentId, messageId, occurrence }，永不传路径。
 */
export function ChatTimelineImage({ agentId, messageId, occurrence, alt, theme, compact, onOpen }: ChatTimelineImageProps) {
  const rpc = useRpc(chatTimelineImageReadRpc);
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const input: ChatTimelineImageReadInput = { agentId, messageId, occurrence };
  const key = cacheKeyOfChat(input);
  const state = useLoadedImage(key, alt, undefined, [agentId, messageId, occurrence], () => rpcRef.current(input));
  const label = alt?.trim().length ? alt.trim() : "图片";
  return (
    <ImageFrameState
      state={state}
      label={label}
      kindPrefix="chat-image"
      idSuffix={`${messageId}-${occurrence}`}
      theme={theme}
      compact={compact}
      onOpen={onOpen}
    />
  );
}

export { QA_IMAGE_READ_RPC_NAME };
