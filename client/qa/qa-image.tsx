import { useEffect, useRef, useState } from "react";
import * as ReactNative from "react-native";
import { Pressable, Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { QA_IMAGE_READ_RPC_NAME, qaImageReadRpc, type QaImageReadInput } from "../../shared/qa-contract.ts";
import { createQaImageUri, revokeQaImageUri } from "./web.ts";

/**
 * R145 本地图片懒加载缩略图（服务端安全白名单 realpath + 魔数 + ≤4 MiB 栅格图）。
 * 客户端只持位置 token，永不传路径；Web 用 Blob URL，原生退回 data URI。
 * 缓存 LRU：8 张 / 24 MiB，淘汰/切换时撤销 Blob URL。
 */

// 通过命名空间按需取 RN Image：宿主/测试替身未提供 Image 时降级为 alt 文本占位，绝不因缺导出崩溃。
let RNImage: any;
try { RNImage = (ReactNative as any)?.Image; } catch { RNImage = undefined; }
const MAX_CACHE_ENTRIES = 8;
const MAX_CACHE_BYTES = 24 * 1024 * 1024;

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

function cacheKeyOf(input: QaImageReadInput): string {
  return `${input.agentId}\u0000${input.topicId}\u0000${input.turnId}\u0000${input.block}\u0000${input.occurrence ?? 0}`;
}

function dropEntry(key: string): void {
  const entry = imageCache.get(key);
  if (!entry) return;
  imageCache.delete(key);
  cachedBytes -= entry.byteLength;
  revokeQaImageUri(entry.uri);
}

function rememberImage(key: string, value: Omit<CacheEntry, "key">): CacheEntry {
  const existing = imageCache.get(key);
  if (existing) imageCache.delete(key);
  const entry: CacheEntry = { key, ...value };
  imageCache.set(key, entry);
  cachedBytes += entry.byteLength;
  while (imageCache.size > MAX_CACHE_ENTRIES || (cachedBytes > MAX_CACHE_BYTES && imageCache.size > 1)) {
    const oldest = imageCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    dropEntry(oldest);
  }
  return entry;
}

export function resetQaImageCacheForTests(): void {
  for (const key of [...imageCache.keys()]) dropEntry(key);
  cachedBytes = 0;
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

export function QaImage({ agentId, topicId, turnId, blockIndex, alt, fileName, theme, compact, onOpen }: QaImageProps) {
  const rpc = useRpc(qaImageReadRpc);
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const inputRef = useRef<QaImageReadInput>({ agentId, topicId, turnId, block: blockIndex, occurrence: 0, variant: "thumb" });
  inputRef.current = { agentId, topicId, turnId, block: blockIndex, occurrence: 0, variant: "thumb" };
  const cached = getCachedQaImage(inputRef.current);
  const [state, setState] = useState<{ status: "loading" | "ready" | "error"; image?: LoadedQaImage; code?: string }>(cached ? { status: "ready", image: cached } : { status: "loading" });
  const c = theme.colors;
  const sm = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;

  useEffect(() => {
    let cancelled = false;
    const key = cacheKeyOf(inputRef.current);
    const hit = imageCache.get(key);
    if (hit) {
      setState({ status: "ready", image: { uri: hit.uri, mime: hit.mime, byteLength: hit.byteLength, alt, ...(hit.fileName ? { fileName: hit.fileName } : {}) } });
      return () => { cancelled = true; };
    }
    setState({ status: "loading" });
    (async () => {
      try {
        const res: any = await rpcRef.current(inputRef.current);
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
  }, [agentId, topicId, turnId, blockIndex, alt, fileName]);

  const label = alt?.trim().length ? alt.trim() : "图片";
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
    if (!onOpen) return <View testID={`qa-image-${turnId}-${blockIndex}`} style={frameStyle}>{content}</View>;
    return (
      <Pressable
        testID={`qa-image-${turnId}-${blockIndex}`}
        accessibilityRole="button"
        accessibilityLabel={`查看大图：${label}`}
        onPress={() => onOpen(image, { ...inputRef.current, variant: "full" })}
        style={({ pressed }) => ({ ...frameStyle, opacity: pressed ? 0.85 : 1 })}
      >
        {content}
      </Pressable>
    );
  }
  if (state.status === "error") {
    return (
      <View testID={`qa-image-error-${turnId}-${blockIndex}`} style={frameStyle}>
        <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4, textAlign: "center", paddingHorizontal: 10 }}>
          {ERROR_LABEL[state.code ?? ""] ?? "图片不可用"}
        </Text>
        <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4, textAlign: "center", paddingHorizontal: 10 }} numberOfLines={1}>{label}</Text>
      </View>
    );
  }
  return (
    <View testID={`qa-image-loading-${turnId}-${blockIndex}`} style={frameStyle}>
      <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4 }}>图片加载中…</Text>
    </View>
  );
}

export { QA_IMAGE_READ_RPC_NAME };
