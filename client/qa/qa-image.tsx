import { useCallback, useEffect, useRef, useState } from "react";
import * as ReactNative from "react-native";
import { Pressable, Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { QA_IMAGE_MAX_SIZE_LABEL, QA_IMAGE_READ_RPC_NAME, qaImageReadRpc, type QaImageReadInput } from "../../shared/qa-contract.ts";
import { createQaImageUri, revokeQaImageUri } from "./web.ts";

/**
 * R145 本地图片懒加载缩略图（服务端安全白名单 realpath + 魔数 + R257 起 ≤8 MiB 栅格图）。
 * 客户端只持位置 token，永不传路径；Web 用 Blob URL，原生退回 data URI。
 * 缓存 LRU 严格硬上界：32 张 / 80 MiB（可同时容纳 10 张 8 MiB 单图；R257 inline 大图与 strip 缩略图
 * 共用同一 qaImageCacheKeyOf 缓存键，点击缩略图打开大图命中缓存零重复 RPC）。
 * R244-r2 F1：pinnedKeys 表示已挂载缩略图的软保护（超限兜底时可被驱逐并通知订阅方重载安全占位）；
 * R251 r2 F02：pinnedKeyCounts 表示灯箱 cacheKey 的精确条目 key 硬保护（永不被驱逐，按引用计数）；
 * pinnedUris 保留为无 cacheKey 调用方的 URI 兜底——blob: 唯一对象 URL 原语义不变，data: 等非唯一
 * 内容等值 URI 每个至多只豁免最新绑定的 1 条匹配条目，绝不整组豁免。淘汰两阶段：先淘汰完全未 pin 的最旧项；
 * 若仍超限再淘汰最旧的软保护缩略图并立刻通知其订阅方脱离已撤销 Blob URL，硬保护条目始终保留。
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
}

const imageCache = new Map<string, CacheEntry>();
let cachedBytes = 0;
const pinnedKeys = new Map<string, number>();
const pinnedKeyCounts = new Map<string, number>();
const pinnedUris = new Map<string, number>();
const pinnedUriTargetKeys = new Map<string, string | null>();
const evictionListeners = new Map<string, Set<() => void>>();
const cacheChangeListeners = new Set<(key?: string | null) => void>();
const inflightSecureReads = new Map<string, Promise<CachedImageState>>();

function isUniqueObjectUri(uri: string): boolean {
  return uri.startsWith("blob:");
}

function newestCacheKeyForUri(uri: string): string | null {
  let found: string | null = null;
  for (const [key, entry] of imageCache) {
    if (entry.uri === uri) found = key;
  }
  return found;
}

/** Non-unique content-equivalent URIs (data:) bind to at most one target entry key while pinned. */
function resolvePinnedUriTargetKey(uri: string): string | null {
  const current = pinnedUriTargetKeys.get(uri);
  if (typeof current === "string") {
    const entry = imageCache.get(current);
    if (entry && entry.uri === uri) return current;
  }
  const fallback = newestCacheKeyForUri(uri);
  pinnedUriTargetKeys.set(uri, fallback);
  return fallback;
}

function isHardPinnedEntry(key: string, entry: CacheEntry): boolean {
  if (pinnedKeyCounts.has(key)) return true;
  if (!pinnedUris.has(entry.uri)) return false;
  if (isUniqueObjectUri(entry.uri)) return true;
  return resolvePinnedUriTargetKey(entry.uri) === key;
}

function isFullyPinned(entry: CacheEntry): boolean {
  return pinnedKeys.has(entry.key) || isHardPinnedEntry(entry.key, entry);
}

function subscribeQaImageEviction(key: string, listener: () => void): () => void {
  let listeners = evictionListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    evictionListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = evictionListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) evictionListeners.delete(key);
  };
}

function notifyQaImageEvicted(key: string): void {
  const listeners = evictionListeners.get(key);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* 订阅方异常绝不能阻断淘汰与撤销 */ }
  }
}

function notifyCacheChanged(key: string): void {
  for (const listener of [...cacheChangeListeners]) {
    try { listener(key); } catch { /* 订阅方异常绝不能阻断缓存写入/淘汰 */ }
  }
}

function cacheKeyOf(input: QaImageReadInput): string {
  return qaImageCacheKeyOf(input.agentId, input.topicId, input.turnId, input.block, input.occurrence ?? 0);
}

/** R251: single authoritative cache key for QA archive images (shared by thumbnails and gallery lightbox). */
export function qaImageCacheKeyOf(agentId: string, topicId: string, turnId: string, block: number, occurrence = 0): string {
  return `${agentId}\u0000${topicId}\u0000${turnId}\u0000${block}\u0000${occurrence}`;
}

function dropEntry(key: string, force = false): void {
  const entry = imageCache.get(key);
  if (!entry) return;
  if (!force && isFullyPinned(entry)) return;
  imageCache.delete(key);
  cachedBytes = Math.max(0, cachedBytes - entry.byteLength);
  for (const [uri, target] of pinnedUriTargetKeys) {
    if (target === key) pinnedUriTargetKeys.set(uri, null);
  }
  notifyCacheChanged(key);
  notifyQaImageEvicted(key);
  revokeQaImageUri(entry.uri);
}

function cacheOverBudget(): boolean {
  return imageCache.size > MAX_CACHE_ENTRIES || (cachedBytes > MAX_CACHE_BYTES && imageCache.size > 1);
}

function evictIfNeeded(protectedKey?: string): void {
  // 阶段 1：优先淘汰最旧且既无软保护也无硬保护的条目（与既有 LRU 完全一致）。
  while (cacheOverBudget()) {
    let victim: string | undefined;
    for (const [key, entry] of imageCache) {
      if (key === protectedKey) continue;
      if (!pinnedKeys.has(entry.key) && !isHardPinnedEntry(entry.key, entry)) { victim = key; break; }
    }
    if (victim === undefined) break;
    dropEntry(victim, true);
  }
  // 阶段 2（超限兜底）：仍超硬上界时，淘汰最旧的软保护已挂载缩略图（可驱逐占位）；
  // 精确 cacheKey 硬保护与非唯一 URI 唯一豁免目标永不被驱逐。
  // 通过 evictionListeners 通知对应已挂载订阅方立刻脱离失效 URI 并进入安全占位，随后安全撤销 Blob URL。
  while (cacheOverBudget()) {
    let victim: string | undefined;
    for (const [key, entry] of imageCache) {
      if (key === protectedKey) continue;
      if (isHardPinnedEntry(key, entry)) continue;
      victim = key; break;
    }
    if (victim === undefined) break;
    dropEntry(victim, true);
  }
}

function rememberImage(key: string, value: Omit<CacheEntry, "key">): CacheEntry {
  const existing = imageCache.get(key);
  if (existing) {
    imageCache.delete(key);
    cachedBytes = Math.max(0, cachedBytes - existing.byteLength);
    if (existing.uri !== value.uri) {
      notifyQaImageEvicted(key);
      revokeQaImageUri(existing.uri);
    }
  }
  const entry: CacheEntry = { key, ...value };
  imageCache.set(key, entry);
  cachedBytes += entry.byteLength;
  if (pinnedUris.has(entry.uri) && !isUniqueObjectUri(entry.uri)) {
    const target = pinnedUriTargetKeys.get(entry.uri);
    const valid = typeof target === "string" && imageCache.get(target)?.uri === entry.uri;
    if (!valid) pinnedUriTargetKeys.set(entry.uri, key);
  }
  evictIfNeeded(key);
  notifyCacheChanged(key);
  return entry;
}

export function resetQaImageCacheForTests(): void {
  pinnedKeys.clear();
  pinnedKeyCounts.clear();
  pinnedUris.clear();
  pinnedUriTargetKeys.clear();
  evictionListeners.clear();
  inflightSecureReads.clear();
  for (const key of [...imageCache.keys()]) dropEntry(key, true);
  cachedBytes = 0;
}

export interface QaImageCacheStats {
  size: number;
  bytes: number;
  maxEntries: number;
  maxBytes: number;
  pinnedKeys: number;
  /** R251 r2 F-02: hard exact-key pins (lightbox cacheKey), independent from soft mounted pinnedKeys. */
  pinnedKeyCounts: number;
  pinnedUris: number;
  listeners: number;
}

/** 只读诊断快照（仅测试直接精准断言 32 张 / 80 MiB 硬上界；生产渲染/加载路径零额外开销）。 */
export function getQaImageCacheStatsForTests(): QaImageCacheStats {
  let listeners = 0;
  for (const set of evictionListeners.values()) listeners += set.size;
  return {
    size: imageCache.size,
    bytes: cachedBytes,
    maxEntries: MAX_CACHE_ENTRIES,
    maxBytes: MAX_CACHE_BYTES,
    pinnedKeys: pinnedKeys.size,
    pinnedKeyCounts: pinnedKeyCounts.size,
    pinnedUris: pinnedUris.size,
    listeners,
  };
}

export function pinQaImageKey(key: string): void {
  pinnedKeyCounts.set(key, (pinnedKeyCounts.get(key) ?? 0) + 1);
}

export function unpinQaImageKey(key: string): void {
  const next = (pinnedKeyCounts.get(key) ?? 0) - 1;
  if (next > 0) pinnedKeyCounts.set(key, next); else pinnedKeyCounts.delete(key);
  evictIfNeeded();
}

/** Internal soft pin for mounted thumbnails/hooks: protected in phase 1, evictable with notification in phase 2. */
function pinMountedQaImageKey(key: string): void {
  pinnedKeys.set(key, (pinnedKeys.get(key) ?? 0) + 1);
}

function unpinMountedQaImageKey(key: string): void {
  const next = (pinnedKeys.get(key) ?? 0) - 1;
  if (next > 0) pinnedKeys.set(key, next); else pinnedKeys.delete(key);
  evictIfNeeded();
}

export function pinQaImageUri(uri: string): void {
  pinnedUris.set(uri, (pinnedUris.get(uri) ?? 0) + 1);
  if (!isUniqueObjectUri(uri)) {
    const current = pinnedUriTargetKeys.get(uri);
    const valid = typeof current === "string" && imageCache.get(current)?.uri === uri;
    if (!valid) pinnedUriTargetKeys.set(uri, newestCacheKeyForUri(uri));
  }
}

export function unpinQaImageUri(uri: string): void {
  const next = (pinnedUris.get(uri) ?? 0) - 1;
  if (next > 0) {
    pinnedUris.set(uri, next);
  } else {
    pinnedUris.delete(uri);
    pinnedUriTargetKeys.delete(uri);
  }
  evictIfNeeded();
}

export function getCachedQaImage(input: QaImageReadInput): LoadedQaImage | null {
  const entry = imageCache.get(cacheKeyOf(input));
  return entry ? { uri: entry.uri, mime: entry.mime, byteLength: entry.byteLength, alt: entry.alt, ...(entry.fileName ? { fileName: entry.fileName } : {}) } : null;
}

/** R251: read-only cache hit for generic secure images (chat strip / chat gallery / QA gallery). */
export function getCachedSecureImage(key: string): LoadedQaImage | null {
  const entry = imageCache.get(key);
  return entry ? { uri: entry.uri, mime: entry.mime, byteLength: entry.byteLength, alt: entry.alt, ...(entry.fileName ? { fileName: entry.fileName } : {}) } : null;
}

export interface CachedImageState {
  status: "loading" | "ready" | "error" | "evicted";
  image?: LoadedQaImage;
  code?: string;
  /** 仅 evicted 安全可恢复态提供：调用后重新核对缓存/重新读取，绝不恢复已撤销的旧 URI。 */
  reload?: () => void;
}

function readySecureState(entry: CacheEntry, alt: string): CachedImageState {
  return { status: "ready", image: { uri: entry.uri, mime: entry.mime, byteLength: entry.byteLength, alt } };
}

/**
 * R251: single-flight generic secure image loader on top of the existing bounded LRU/pin cache.
 * Both the mounted hook and adjacent gallery prefetch share one in-flight request per cache key;
 * failures are returned to the caller but never inserted into the cache.
 */
export function loadSecureImage(key: string, alt: string, read: () => Promise<any>): Promise<CachedImageState> {
  const hit = imageCache.get(key);
  if (hit) return Promise.resolve(readySecureState(hit, alt));
  const running = inflightSecureReads.get(key);
  if (running) return running;
  let task!: Promise<CachedImageState>;
  task = (async (): Promise<CachedImageState> => {
    try {
      const res: any = await read();
      if (!res || res.ok !== true) {
        return { status: "error", code: typeof res?.code === "string" ? res.code : "NOT_FOUND" };
      }
      const raced = imageCache.get(key);
      if (raced) return readySecureState(raced, alt);
      const uri = createQaImageUri(res.mime, res.base64);
      const entry = rememberImage(key, { uri, mime: res.mime, byteLength: res.byteLength, alt });
      return readySecureState(entry, alt);
    } catch {
      return { status: "error", code: "NOT_FOUND" };
    }
  })().finally(() => {
    if (inflightSecureReads.get(key) === task) inflightSecureReads.delete(key);
  });
  inflightSecureReads.set(key, task);
  return task;
}

/** R251: light adjacent prefetch reusing the existing cache; never duplicates an in-flight read or caches failures. */
export function prefetchSecureImage(key: string, alt: string, read: () => Promise<any>): void {
  if (imageCache.has(key) || inflightSecureReads.has(key)) return;
  void loadSecureImage(key, alt, read).catch(() => { /* prefetch failures are intentionally not cached */ });
}

/**
 * R208: generic secure-image loader reusing the exact QA LRU/pin/URI lifecycle.
 * Callers must pass a namespaced key (the chat strip uses `chat-strip\0host\0agent\0message\0index`),
 * so strip entries share bounded memory without ever colliding with QA archive cache keys.
 */
export function useCachedSecureImage(key: string, alt: string, read: () => Promise<any>): CachedImageState {
  const readRef = useRef(read);
  readRef.current = read;
  const [reloadNonce, setReloadNonce] = useState(0);
  const reload = useCallback(() => { setReloadNonce(n => n + 1); }, []);
  const freshState = useCallback((targetKey: string): CachedImageState => {
    const hit = imageCache.get(targetKey);
    return hit ? readySecureState(hit, alt) : { status: "loading" };
  }, [alt]);
  const [record, setRecord] = useState<{ key: string; value: CachedImageState }>(() => ({ key, value: freshState(key) }));
  useEffect(() => {
    pinMountedQaImageKey(key);
    return () => { unpinMountedQaImageKey(key); };
  }, [key]);
  useEffect(() => {
    const listener = () => {
      setRecord(prev => {
        if (prev.key !== key) return prev;
        if (prev.value.status !== "ready" || !prev.value.image) return prev;
        const live = imageCache.get(key);
        if (live && live.uri === prev.value.image.uri) return prev;
        return { key, value: { status: "evicted", reload } };
      });
    };
    return subscribeQaImageEviction(key, listener);
  }, [key, reload]);
  useEffect(() => {
    let cancelled = false;
    const hit = imageCache.get(key);
    if (hit) {
      setRecord({ key, value: readySecureState(hit, alt) });
      return () => { cancelled = true; };
    }
    setRecord({ key, value: { status: "loading" } });
    void loadSecureImage(key, alt, () => readRef.current()).then(result => {
      if (cancelled) return;
      setRecord({ key, value: result });
    });
    return () => { cancelled = true; };
  }, [key, alt, reloadNonce]);
  // Keyed guard: when key changes, never expose the previous slide's URI for even one render.
  return record.key === key ? record.value : freshState(key);
}

/**
 * R255 r2: read-only reactive snapshot of an already cached neighbor slide (prev/next ±1).
 * It NEVER pins, loads, or initiates an RPC: galleries keep using their existing bounded ±1 prefetch,
 * and this hook merely re-renders when the shared cache inserts/evicts that key. Cache miss => loading.
 */
export function useCachedNeighborImage(key: string | null | undefined, alt: string): CachedImageState {
  const cacheKey = typeof key === "string" && key.length > 0 ? key : null;
  const [, setVersion] = useState(0);
  useEffect(() => {
    if (!cacheKey) return undefined;
    const listener = (changedKey?: string | null) => {
      if (changedKey === undefined || changedKey === null || changedKey === cacheKey) setVersion(v => v + 1);
    };
    cacheChangeListeners.add(listener);
    return () => { cacheChangeListeners.delete(listener); };
  }, [cacheKey]);
  if (!cacheKey) return { status: "loading" };
  const hit = imageCache.get(cacheKey);
  if (hit) return readySecureState(hit, alt);
  return { status: "loading" };
}

/**
 * R256 / REQ-124: read-only cache peek for the full-screen filmstrip. Never pins, never loads,
 * never initiates RPC; a cache miss returns null so callers render a lightweight numbered card.
 */
export function peekCachedQaImageUri(key: string | null | undefined): string | null {
  if (typeof key !== "string" || key.length === 0) return null;
  const hit = imageCache.get(key);
  return hit && typeof hit.uri === "string" && hit.uri.length > 0 ? hit.uri : null;
}

/** R256 / REQ-124: lightweight subscription to cache insert/evict events (returns an unsubscribe fn). */
export function subscribeQaImageCache(listener: (key?: string | null) => void): () => void {
  if (typeof listener !== "function") return () => {};
  cacheChangeListeners.add(listener);
  return () => { cacheChangeListeners.delete(listener); };
}

/** R256 / REQ-124: re-render on any bounded-cache insert/evict so visible filmstrip thumbs fill in live. */
export function useQaImageCacheVersion(): number {
  const [version, setVersion] = useState(0);
  useEffect(() => subscribeQaImageCache(() => setVersion(v => v + 1)), []);
  return version;
}

const ERROR_LABEL: Record<string, string> = {
  TOO_LARGE: `图片过大（单张上限 ${QA_IMAGE_MAX_SIZE_LABEL}）`,
  UNSUPPORTED: "不支持的图片格式", NOT_ALLOWED: "图片不可访问", NOT_FOUND: "图片不存在",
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
  /** R257: inline (default) = clean full-width adaptive rounded image; strip = horizontal-row thumbnail tile (desktop 88×64 / compact 72×56). */
  display?: "inline" | "strip";
  onOpen?: (image: LoadedQaImage, input: QaImageReadInput) => void;
}

export function QaImage({ agentId, topicId, turnId, blockIndex, alt, fileName, theme, compact, display, onOpen }: QaImageProps) {
  const rpc = useRpc(qaImageReadRpc);
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const inputRef = useRef<QaImageReadInput>({ agentId, topicId, turnId, block: blockIndex, occurrence: 0, variant: "thumb" });
  inputRef.current = { agentId, topicId, turnId, block: blockIndex, occurrence: 0, variant: "thumb" };
  const key = cacheKeyOf(inputRef.current);
  const cached = getCachedQaImage(inputRef.current);
  const [state, setState] = useState<{ status: "loading" | "ready" | "error" | "evicted"; image?: LoadedQaImage; code?: string }>(cached ? { status: "ready", image: cached } : { status: "loading" });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [aspectRatio, setAspectRatio] = useState<number>(4 / 3);
  const c = theme.colors;
  const sm = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;
  const displayMode: "inline" | "strip" = display === "strip" ? "strip" : "inline";

  // 当前已挂载缩略图持有的 Blob URL 全程钉住；切换主题/卸载后才允许按 LRU 回收。
  useEffect(() => {
    pinMountedQaImageKey(key);
    return () => { unpinMountedQaImageKey(key); };
  }, [key]);

  // R244-r2 F1：被超限兜底驱逐的已挂载缩略图立刻脱离已撤销 URI（不渲染死 Blob URL），进入可点击重载占位态。
  useEffect(() => {
    const listener = () => {
      setState(prev => {
        if (prev.status !== "ready" || !prev.image) return prev;
        const live = imageCache.get(key);
        if (live && live.uri === prev.image.uri) return prev;
        return { status: "evicted" };
      });
    };
    return subscribeQaImageEviction(key, listener);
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
        const res: any = await rpcRef.current(inputRef.current);
        if (cancelled) return;
        if (!res || res.ok !== true) {
          setState({ status: "error", code: typeof res?.code === "string" ? res.code : "NOT_FOUND" });
          return;
        }
        const uri = createQaImageUri(res.mime, res.base64);
        const entry = rememberImage(key, { uri, mime: res.mime, byteLength: res.byteLength, alt, ...(fileName ? { fileName } : {}) });
        if (!cancelled) setState({ status: "ready", image: { uri: entry.uri, mime: entry.mime, byteLength: entry.byteLength, alt, ...(fileName ? { fileName } : {}) } });
      } catch {
        if (!cancelled) setState({ status: "error", code: "NOT_FOUND" });
      }
    })();
    return () => { cancelled = true; };
  }, [agentId, topicId, turnId, blockIndex, alt, fileName, key, reloadNonce]);

  const label = alt?.trim().length ? alt.trim() : "图片";
  const smLineH = sm + 4;
  const tileWidth = compact ? 72 : 88;
  const tileHeight = compact ? 56 : 64;
  const frameStyle: any = displayMode === "strip"
    ? {
        width: tileWidth, height: tileHeight, borderRadius: 10, overflow: "hidden" as const,
        borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1,
        justifyContent: "center" as const, alignItems: "center" as const,
      }
    : {
        width: "100%" as const, maxWidth: "100%" as const, aspectRatio, marginVertical: 4, borderRadius: 12, overflow: "hidden" as const,
        borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1,
        justifyContent: "center" as const, alignItems: "center" as const, alignSelf: "stretch" as const, minWidth: 0,
      };
  if (state.status === "ready" && state.image) {
    const image = state.image;
    const content = RNImage
      ? (
        <RNImage
          source={{ uri: image.uri }}
          style={{ width: "100%", height: "100%" }}
          resizeMode={displayMode === "strip" ? "cover" : "contain"}
          accessibilityLabel={label}
          {...(displayMode === "strip" ? {} : {
            onLoad: (event: any) => {
              const source = event?.nativeEvent?.source;
              const width = Number(source?.width);
              const height = Number(source?.height);
              if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
                const next = Math.max(0.5, Math.min(3, width / height));
                setAspectRatio(prev => (Math.abs(prev - next) < 0.01 ? prev : next));
              }
            },
          })}
        />
      )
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
  if (state.status === "evicted") {
    if (displayMode === "strip") {
      return (
        <View testID={`qa-image-evicted-${turnId}-${blockIndex}`} style={frameStyle}>
          <Pressable
            testID={`qa-image-reload-${turnId}-${blockIndex}`}
            accessibilityRole="button"
            accessibilityLabel={`点击加载：${label}`}
            onPress={() => setReloadNonce(n => n + 1)}
            style={({ pressed }: any) => ({
              width: "100%", height: "100%", alignItems: "center", justifyContent: "center",
              opacity: pressed ? 0.78 : 1,
            })}
          >
            <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, fontWeight: "500", textAlign: "center" }}>点击加载</Text>
          </Pressable>
        </View>
      );
    }
    // 安全占位：绝不渲染已撤销的 Blob URL；显示文件名/alt 与克制「点击加载」，点击后经 RPC 重新加载入缓存。
    const display = fileName && fileName.trim().length > 0 ? fileName.trim() : label;
    return (
      <View testID={`qa-image-evicted-${turnId}-${blockIndex}`} style={frameStyle}>
        <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4, textAlign: "center", paddingHorizontal: 10 }} numberOfLines={1}>{display}</Text>
        <Pressable
          testID={`qa-image-reload-${turnId}-${blockIndex}`}
          accessibilityRole="button"
          accessibilityLabel={`点击加载：${label}`}
          onPress={() => setReloadNonce(n => n + 1)}
          style={({ pressed }: any) => ({
            marginTop: 8, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999, borderWidth: 1,
            borderColor: c.border, backgroundColor: c.surface2 ?? c.surface1, opacity: pressed ? 0.75 : 1,
          })}
        >
          <Text style={{ color: c.foreground, fontSize: sm, fontWeight: "600" }}>点击加载</Text>
        </Pressable>
      </View>
    );
  }
  if (state.status === "error") {
    if (displayMode === "strip") {
      const oversized = state.code === "TOO_LARGE";
      return (
        <View testID={`qa-image-error-${turnId}-${blockIndex}`} accessibilityLabel={oversized ? "图片过大" : `图片不可用：${label}`} style={{ ...frameStyle, backgroundColor: c.surface2 ?? c.surface1, paddingHorizontal: 4 }}>
          <Text style={{ color: c.foregroundMuted, fontSize: Math.max(11, sm - 1), lineHeight: smLineH, fontWeight: "500", textAlign: "center" }}>
            {oversized ? "图片过大" : (ERROR_LABEL[state.code ?? ""] ?? "图片不可用")}
          </Text>
          {oversized ? (
            <Text style={{ color: c.foregroundMuted, fontSize: Math.max(10, sm - 2), lineHeight: smLineH, textAlign: "center" }}>{`单张上限 ${QA_IMAGE_MAX_SIZE_LABEL}`}</Text>
          ) : null}
        </View>
      );
    }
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
    displayMode === "strip" ? (
      <View
        testID={`qa-image-loading-${turnId}-${blockIndex}`}
        accessibilityLabel="图片加载中"
        style={{ ...frameStyle, backgroundColor: c.surface2 ?? c.surface1, flexDirection: "row", gap: 3 }}
      >
        {[0.55, 0.82, 0.55].map((opacity, i) => (
          <View key={i} style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: c.foregroundMuted, opacity }} />
        ))}
      </View>
    ) : (
      <View testID={`qa-image-loading-${turnId}-${blockIndex}`} accessibilityLabel={`图片加载中：${label}`} style={frameStyle}>
        <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>图片加载中…</Text>
      </View>
    )
  );
}

export { QA_IMAGE_READ_RPC_NAME };
