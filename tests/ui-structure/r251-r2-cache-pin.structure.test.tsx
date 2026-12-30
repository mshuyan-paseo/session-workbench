import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Platform } from "react-native";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { QaImageLightbox } from "../../client/qa/qa-image-lightbox";
import * as qaImage from "../../client/qa/qa-image.tsx";

/**
 * R251 r2 F-02 先红后绿：真实原生 data: URI（绝不 mock 成 blob:）相同 4 MiB 字节的 40 个不同 key
 * 在灯箱打开期间连续入缓存，严格守住 32 条 / 80 MiB 硬上界，并按条目 key 精确保护当前展示图。
 */

const FOUR_MIB = 4 * 1024 * 1024;
const MAX_ENTRIES = 32;
const MAX_BYTES = 80 * 1024 * 1024;
const theme: any = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "rgba(26, 26, 30, 0.063)",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { sm: 12, base: 14, lg: 16 },
};
const byTestID = (root: any, testID: string) => root.findAll((n: any) => n.props?.testID === testID);
const one = (root: any, testID: string) => {
  const nodes = byTestID(root, testID);
  expect(nodes.length, `${testID} 应至少有一个节点`).toBeGreaterThanOrEqual(1);
  return nodes[0]!;
};
const press = async (node: any) => {
  await act(async () => { await node.props.onPress?.(); await Promise.resolve(); });
};
function stats(): any {
  return qaImage.getQaImageCacheStatsForTests();
}
async function loadNativeDataImage(key: string, base64 = "AAAA", byteLength = FOUR_MIB): Promise<string> {
  const state = await qaImage.loadSecureImage(key, `alt-${key}`, async () => ({ ok: true, mime: "image/png", byteLength, base64 }));
  expect(state.status, `${key} 应加载成功`).toBe("ready");
  const uri = state.image!.uri;
  expect(uri.startsWith("data:image/png;base64,"), "必须走真实原生 data: URI 路径，绝不 mock 成 blob:").toBe(true);
  return uri;
}
function expectHardBounds(label: string): any {
  const s = stats();
  expect(s.maxEntries, `${label}: 条目硬上界常量`).toBe(MAX_ENTRIES);
  expect(s.maxBytes, `${label}: 字节硬上界常量`).toBe(MAX_BYTES);
  expect(s.size, `${label}: 缓存条目数必须 ≤32，实际 ${s.size}`).toBeLessThanOrEqual(MAX_ENTRIES);
  expect(s.bytes, `${label}: 缓存字节必须 ≤80 MiB，实际 ${s.bytes}`).toBeLessThanOrEqual(MAX_BYTES);
  return s;
}

beforeEach(() => {
  Platform.OS = "ios";
  qaImage.resetQaImageCacheForTests();
});
afterEach(() => {
  Platform.OS = "web";
  qaImage.resetQaImageCacheForTests();
  vi.restoreAllMocks();
});

describe("R251 r2 F-02 原生 data: URI 缓存硬上界与精确 key pin", () => {
  test("R251-R2-F02a 原生 data: URI 同 4MiB 字节 40 不同 key + 灯箱 cacheKey 精确 pin：始终 ≤32 条/≤80MiB、当前图不驱逐、关闭后 pinnedKeyCounts 归零", async () => {
    const pinnedKey = "r251-r2-pinned-key";
    const pinnedUri = await loadNativeDataImage(pinnedKey);
    expect(pinnedUri).toBe("data:image/png;base64,AAAA");
    const onClose = vi.fn();
    const r = await renderStructure(h(QaImageLightbox, {
      uri: pinnedUri, cacheKey: pinnedKey, alt: "R2 原生锁定图", theme, compact: false, platform: "ios", onClose,
    } as any));
    try {
      for (let i = 1; i <= 40; i += 1) {
        const uri = await loadNativeDataImage(`r251-r2-same-bytes-${i}`);
        expect(uri, "40 个不同 key 共用同一内容等值 data: URI").toBe(pinnedUri);
        const s = expectHardBounds(`第 ${i} 个同 data URI 条目落地后`);
        expect(qaImage.getCachedSecureImage(pinnedKey), `第 ${i} 步当前灯箱展示图必须仍在缓存`).not.toBeNull();
      }
      const end = expectHardBounds("40 条同 data URI 压力终态");
      expect(end.size, "4MiB×20=80MiB 上限内最多保留 20 条").toBe(20);
      expect(end.bytes).toBe(80 * 1024 * 1024);
      expect(end.pinnedKeyCounts, "灯箱必须优先按 cacheKey 精确钉住").toBe(1);
      expect(end.pinnedUris, "cacheKey 模式不依赖非唯一 data: URI 兜底豁免").toBe(0);
      expect(qaImage.getCachedSecureImage(pinnedKey), "最旧但被精确 key 钉住的当前灯箱图绝不被驱逐").not.toBeNull();
      // 关闭灯箱：精确 key 立即且只释放一次，pin 计数归零。
      await press(one(r.root, "qa-image-preview-close"));
      expect(onClose).toHaveBeenCalledTimes(1);
      const closed = stats();
      expect((closed as any).pinnedKeyCounts, "关闭后精确 key pin 归零").toBe(0);
      expect(closed.pinnedUris).toBe(0);
      expect(closed.pinnedKeys, "未挂载缩略图/钩子时无软 pin 泄漏").toBe(0);
      // 关闭后不再受保护：再加载一条 4MiB 新条目即可按 LRU 淘汰最旧的已解锁条目。
      await loadNativeDataImage("r251-r2-after-close");
      expect(expectHardBounds("关闭后再加载").size).toBe(20);
      expect(qaImage.getCachedSecureImage(pinnedKey), "释放后可正常参与 LRU 淘汰").toBeNull();
    } finally { await unmountStructure(r); }
    expect((stats() as any).pinnedKeyCounts).toBe(0);
  });

  test("R251-R2-F02b 未传 cacheKey 的 pinQaImageUri 兜底：同 data: URI 至多豁免最新绑定的 1 条，仍守住 ≤32/≤80MiB 且当前展示图不被驱逐", async () => {
    const pinnedKey = "r251-r2-uri-fallback-key";
    const pinnedUri = await loadNativeDataImage(pinnedKey);
    const r = await renderStructure(h(QaImageLightbox, {
      uri: pinnedUri, alt: "R2 URI 兜底锁定图", theme, compact: false, platform: "ios", onClose: vi.fn(),
    } as any));
    try {
      expect(stats().pinnedUris, "未传 cacheKey 走既有 URI pin 兜底").toBe(1);
      for (let i = 1; i <= 40; i += 1) {
        await loadNativeDataImage(`r251-r2-uri-fallback-${i}`);
        const s = expectHardBounds(`URI 兜底第 ${i} 条`);
        expect(qaImage.getCachedSecureImage(pinnedKey), `URI 兜底第 ${i} 步当前展示图仍被保护`).not.toBeNull();
      }
      const end = expectHardBounds("URI 兜底 40 条终态");
      expect(end.pinnedUris).toBe(1);
      expect(end.pinnedKeyCounts).toBe(0);
      expect(end.size).toBe(20);
      expect(end.bytes).toBe(80 * 1024 * 1024);
      expect(qaImage.getCachedSecureImage(pinnedKey)).not.toBeNull();
      // 关闭释放唯一 URI pin。
      await press(one(r.root, "qa-image-preview-close"));
      const closed = stats();
      expect(closed.pinnedUris).toBe(0);
      expect((closed as any).pinnedKeyCounts).toBe(0);
      // 再加载 2 条后最旧的已解锁条目被淘汰，证明其余同 URI 条目从未获得整体豁免。
      await loadNativeDataImage("r251-r2-uri-after-close-1");
      await loadNativeDataImage("r251-r2-uri-after-close-2");
      expect(expectHardBounds("URI 关闭后继续加载").size).toBe(20);
      expect(qaImage.getCachedSecureImage(pinnedKey)).toBeNull();
    } finally { await unmountStructure(r); }
    expect(stats().pinnedUris).toBe(0);
    expect((stats() as any).pinnedKeyCounts).toBe(0);
  });

  test("R251-R2-F02c pinQaImageKey 按条目 key 引用计数：切换 cacheKey 先释放旧 key 再钉新 key 不泄漏，重复 pin 需等量 unpin", async () => {
    const keyA = "r251-r2-key-a";
    const keyB = "r251-r2-key-b";
    const uriA = await loadNativeDataImage(keyA, "AAAA");
    const uriB = await loadNativeDataImage(keyB, "BBBB");
    expect(uriA).not.toBe(uriB);
    const r = await renderStructure(h(QaImageLightbox, {
      uri: uriA, cacheKey: keyA, alt: "A", theme, compact: false, platform: "ios", onClose: vi.fn(),
    } as any));
    try {
      expect((stats() as any).pinnedKeyCounts).toBe(1);
      await act(async () => {
        r.update(h(QaImageLightbox, { uri: uriB, cacheKey: keyB, alt: "B", theme, compact: false, platform: "ios", onClose: vi.fn() } as any));
      });
      expect((stats() as any).pinnedKeyCounts, "切换 key 后旧 key 已释放且新 key 已钉住").toBe(1);
      expect(stats().pinnedUris).toBe(0);
      await press(one(r.root, "qa-image-preview-close"));
      expect((stats() as any).pinnedKeyCounts, "关闭只 unpin 一次归零").toBe(0);
    } finally { await unmountStructure(r); }
    // 直接引用计数：同一 key pin 两次需要两次 unpin；独立于软 pinnedKeys 与 URI pins。
    qaImage.resetQaImageCacheForTests();
    const refKey = "r251-r2-refcount-key";
    const refUri = await loadNativeDataImage(refKey);
    qaImage.pinQaImageKey(refKey);
    qaImage.pinQaImageKey(refKey);
    expect((stats() as any).pinnedKeyCounts).toBe(1);
    expect(stats().pinnedKeys).toBe(0);
    expect(stats().pinnedUris).toBe(0);
    for (let i = 1; i <= 20; i += 1) await loadNativeDataImage(`r251-r2-refcount-other-${i}`);
    expect(expectHardBounds("引用计数压力中").size).toBe(20);
    expect(qaImage.getCachedSecureImage(refKey)).not.toBeNull();
    qaImage.unpinQaImageKey(refKey);
    expect((stats() as any).pinnedKeyCounts, "一次 unpin 后仍剩 1 次引用").toBe(1);
    await loadNativeDataImage("r251-r2-refcount-pressure-1");
    expect(expectHardBounds("引用计数仍 protected").size).toBe(20);
    expect(qaImage.getCachedSecureImage(refKey)).not.toBeNull();
    qaImage.unpinQaImageKey(refKey);
    expect((stats() as any).pinnedKeyCounts).toBe(0);
    await loadNativeDataImage("r251-r2-refcount-pressure-2");
    expect(expectHardBounds("引用计数归零后").size).toBe(20);
    expect(qaImage.getCachedSecureImage(refKey), "引用计数归零后最旧条目可正常 LRU 淘汰").toBeNull();
    expect(refUri.startsWith("data:")).toBe(true);
  });
});
