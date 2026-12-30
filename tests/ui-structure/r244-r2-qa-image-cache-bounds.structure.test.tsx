import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { QA_IMAGE_READ_RPC_NAME } from "../../shared/qa-contract.ts";

/**
 * R244-r2 F1：客户端 QA 图片缓存 pin/LRU 硬上界守卫与零死 Blob URL 退回。
 * 真实装载生产 `QaImage` / `useCachedSecureImage`（scripts/ui-structure 忠实宿主替身 + 仅替换 web.ts
 * 的 Blob URL 构造/撤销以稳定追踪），真实异步 RPC 逐个完成并验证任意时刻硬上界：
 *  - 单轮 16 / 双轮 32 且 ≤80 MiB：零驱逐（兼容 D10）；
 *  - 3 轮 16+16+8 = 40 张同时挂载：任意时刻 cache size ≤ 32；
 *  - 21 × 4,193,936 B 同时挂载：任意时刻 cachedBytes ≤ 80 MiB；
 *  - 正在灯箱预览（pinQaImageUri = pinnedUris）的条目在 40 张压力下永不被淘汰；
 *  - 被淘汰的旧 <QaImage> 立刻脱离已撤销的 URI 显示文件名/alt + accessibilityRole=button「点击加载」，
 *    点击后重新触发 qaImageReadRpc 并恢复 ready；useCachedSecureImage 同步切到安全可恢复态（不持死 URI）。
 */

const webState = vi.hoisted(() => ({ seq: 0, created: [] as string[], revoked: [] as string[] }));
vi.mock("../../client/qa/web.ts", () => ({
  createQaImageUri: (_mime: string, _base64: string) => {
    const uri = `blob:qa-r244r2-${++webState.seq}`;
    webState.created.push(uri);
    return uri;
  },
  revokeQaImageUri: (uri: string | undefined) => {
    if (typeof uri === "string" && uri.length > 0 && !webState.revoked.includes(uri)) webState.revoked.push(uri);
  },
}));

import * as qaImage from "../../client/qa/qa-image.tsx";

const MAX_ENTRIES = 32;
const MAX_BYTES = 80 * 1024 * 1024;

const THEME: any = {
  colors: {
    border: "#dddddd",
    surface0: "#ffffff",
    surface1: "#f5f5f5",
    surface2: "#eeeeee",
    foreground: "#111111",
    foregroundMuted: "#666666",
    accent: "#ff6600",
    accentForeground: "#ffffff",
  },
  fontSize: { sm: 12, base: 14 },
};

type Deferred = { resolve: (value: any) => void; reject: (error?: any) => void };

let rpcPending = new Map<string, Deferred[]>();
let rpcCalls: Record<string, number> = {};
let securePending = new Map<string, Deferred[]>();
let secureReads: Record<string, number> = {};
let secureImmediate = false;
const mounted: any[] = [];

function cacheInput(index: number) {
  return { agentId: "a1", topicId: "qa-1", turnId: `t-${index}`, block: 0 };
}

function countCall(target: Record<string, number>, key: string): void {
  target[key] = (target[key] ?? 0) + 1;
}

function installDeferredRpc(): void {
  rpcPending = new Map();
  rpcCalls = {};
  harness.rpcImpls[QA_IMAGE_READ_RPC_NAME] = (input: any) => {
    countCall(rpcCalls, input.turnId);
    return new Promise((resolve, reject) => {
      const queue = rpcPending.get(input.turnId) ?? [];
      queue.push({ resolve, reject });
      rpcPending.set(input.turnId, queue);
    });
  };
}

function installImmediateRpc(byteLength: number, base64 = "AAAA"): void {
  harness.rpcImpls[QA_IMAGE_READ_RPC_NAME] = async (input: any) => {
    countCall(rpcCalls, input.turnId);
    return { ok: true as const, mime: "image/png", byteLength, base64 };
  };
}

async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

async function resolveRpc(turnId: string, byteLength: number, base64 = "AAAA"): Promise<void> {
  const queue = rpcPending.get(turnId);
  const waiter = queue?.shift();
  if (!waiter) throw new Error(`RPC for ${turnId} not pending`);
  await act(async () => {
    waiter.resolve({ ok: true, mime: "image/png", byteLength, base64 });
    await flushMicrotasks();
  });
}

async function resolveSecure(id: number, byteLength: number): Promise<void> {
  const queue = securePending.get(String(id));
  const waiter = queue?.shift();
  if (!waiter) throw new Error(`secure read for ${id} not pending`);
  await act(async () => {
    waiter.resolve({ ok: true, mime: "image/png", byteLength, base64: "AAAA" });
    await flushMicrotasks();
  });
}

function cacheStats(): any {
  const fn = (qaImage as any).getQaImageCacheStatsForTests;
  if (typeof fn !== "function") throw new Error("client/qa/qa-image.tsx 必须导出只读诊断 getQaImageCacheStatsForTests()");
  return fn();
}

function maybeStats(): any | null {
  const fn = (qaImage as any).getQaImageCacheStatsForTests;
  return typeof fn === "function" ? fn() : null;
}

function expectHardBoundsWith(stats: any, label: string): any {
  expect(stats.maxEntries, `${label}: 条目硬上界常量`).toBe(MAX_ENTRIES);
  expect(stats.maxBytes, `${label}: 字节硬上界常量`).toBe(MAX_BYTES);
  expect(stats.size, `${label}: 缓存条目数硬上界 32，实际 ${stats.size}`).toBeLessThanOrEqual(MAX_ENTRIES);
  expect(stats.bytes, `${label}: 缓存字节硬上界 80MiB，实际 ${stats.bytes}`).toBeLessThanOrEqual(MAX_BYTES);
  return stats;
}

function expectHardBounds(label: string): any {
  return expectHardBoundsWith(cacheStats(), label);
}

/** 旧基线尚无只读诊断导出时返回 null，让红基线先命中真正的缓存上界/死 URI 业务断言；新实现始终返回统计并强断言。 */
function checkHardBoundsIfExported(label: string): any | null {
  const stats = maybeStats();
  return stats ? expectHardBoundsWith(stats, label) : null;
}

function Gallery({ indexes }: { indexes: readonly number[] }) {
  return h(
    "View",
    null,
    indexes.map(index => h(qaImage.QaImage, {
      key: index,
      agentId: "a1",
      topicId: "qa-1",
      turnId: `t-${index}`,
      blockIndex: 0,
      alt: `图片 ${index}`,
      fileName: `file-${index}.png`,
      theme: THEME,
      compact: false,
    } as any)),
  );
}

function SecureGallery({ ids, states }: { ids: readonly number[]; states: Map<number, any> }) {
  return h("View", null, ids.map(id => h(SecureProbe, { key: id, id, states })));
}

function SecureProbe({ id, states }: { id: number; states: Map<number, any> }) {
  const state = qaImage.useCachedSecureImage(`chat-strip\u0000${id}`, `图片 ${id}`, () => {
    countCall(secureReads, String(id));
    if (secureImmediate) return Promise.resolve({ ok: true as const, mime: "image/png", byteLength: 64 * 1024, base64: "AAAA" });
    return new Promise((resolve, reject) => {
      const queue = securePending.get(String(id)) ?? [];
      queue.push({ resolve, reject });
      securePending.set(String(id), queue);
    });
  });
  states.set(id, state);
  return h("View", { testID: `secure-probe-${id}-${state.status}` });
}

async function mount(element: any): Promise<any> {
  const renderer = await renderStructure(element);
  mounted.push(renderer);
  await act(async () => { await flushMicrotasks(4); });
  return renderer;
}

function treeText(node: any): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(treeText).join(" ");
  return treeText(node.children ?? []);
}

function treeIds(renderer: any): string[] {
  const ids: string[] = [];
  const walk = (node: any): void => {
    if (!node || typeof node === "string") return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node.props?.testID === "string") ids.push(node.props.testID);
    (node.children ?? []).forEach(walk);
  };
  walk(renderer.toJSON());
  return ids;
}

beforeEach(() => {
  resetHarness();
  webState.seq = 0;
  webState.created.length = 0;
  webState.revoked.length = 0;
  rpcPending = new Map();
  rpcCalls = {};
  securePending = new Map();
  secureReads = {};
  secureImmediate = false;
  (qaImage as any).resetQaImageCacheForTests();
});

afterEach(async () => {
  while (mounted.length > 0) {
    const renderer = mounted.pop();
    await unmountStructure(renderer);
  }
  (qaImage as any).resetQaImageCacheForTests();
  resetHarness();
});

test("F1-01 兼容 R145-r2 D10：单轮 16 / 双轮 32 张且 ≤80MiB 同时挂载零驱逐、全部 ready", async () => {
  installDeferredRpc();
  const indexes = Array.from({ length: 32 }, (_, i) => i);
  const renderer = await mount(h(Gallery, { indexes }));
  expect(Object.keys(rpcCalls).length).toBe(32);

  for (let i = 0; i < indexes.length; i += 1) {
    await resolveRpc(`t-${i}`, 64 * 1024);
    const stats = checkHardBoundsIfExported(`D10 第 ${i + 1} 张`);
    if (stats) expect(stats.size, "未超 32 张/80MiB 预算不得淘汰").toBe(i + 1);
    expect(webState.revoked, "预算内零撤销").toEqual([]);
  }
  const finalStats = checkHardBoundsIfExported("D10 32 张终态");
  if (finalStats) {
    expect(finalStats.size).toBe(32);
    expect(finalStats.bytes).toBe(32 * 64 * 1024);
  }
  expect(indexes.every(i => qaImage.getCachedQaImage(cacheInput(i)) !== null)).toBe(true);
  expect(treeIds(renderer).filter(id => id.startsWith("qa-image-evicted-"))).toEqual([]);
  expect(treeIds(renderer).filter(id => id.startsWith("qa-image-t-")).length).toBe(32);
});

test("F1-02 3 轮 16+16+8 = 40 张同时挂载：任意时刻缓存条目数 ≤32；最旧缩略图被通知驱逐并进入点击加载占位，点击重加载后恢复 ready 且不再有死 Blob URL", async () => {
  installDeferredRpc();
  const indexes = Array.from({ length: 40 }, (_, i) => i);
  const renderer = await mount(h(Gallery, { indexes }));
  expect(Object.keys(rpcCalls).length).toBe(40);

  for (let i = 0; i < indexes.length; i += 1) {
    await resolveRpc(`t-${i}`, 64 * 1024);
    const cached = indexes.slice(0, i + 1).filter(index => qaImage.getCachedQaImage(cacheInput(index)) !== null).length;
    expect(cached, `第 ${i + 1} 张落地后实际缓存条目 ${cached} 必须 ≤32`).toBeLessThanOrEqual(MAX_ENTRIES);
    const stats = checkHardBoundsIfExported(`40 张压力第 ${i + 1} 步`);
    if (stats) expect(stats.size, "缓存条目数必须严格 ≤32").toBeLessThanOrEqual(MAX_ENTRIES);
  }
  const finalStats = expectHardBounds("40 张终态");
  expect(finalStats.size).toBe(32);
  expect(finalStats.bytes).toBe(32 * 64 * 1024);
  expect(webState.revoked.length, "超出 8 张必须撤销对应旧 URI").toBe(8);
  expect(qaImage.getCachedQaImage(cacheInput(0))).toBeNull();
  expect(qaImage.getCachedQaImage(cacheInput(7))).toBeNull();
  expect(qaImage.getCachedQaImage(cacheInput(8))).not.toBeNull();
  expect(qaImage.getCachedQaImage(cacheInput(39))).not.toBeNull();

  const ids = treeIds(renderer);
  const evictedIds = ids.filter(id => id.startsWith("qa-image-evicted-")).sort();
  expect(evictedIds).toEqual(Array.from({ length: 8 }, (_, i) => `qa-image-evicted-t-${i}-0`));
  expect(ids).not.toContain("qa-image-t-0-0");
  expect(ids).toContain("qa-image-t-8-0");
  const evictedText = treeText(renderer.toJSON());
  expect(evictedText).toContain("file-0.png");
  expect(evictedText).toContain("点击加载");
  // 占位态绝不渲染已撤销的死 Blob URL。
  expect(JSON.stringify(renderer.toJSON())).not.toContain("blob:qa-r244r2-1");

  // 点击最旧被驱逐项：显示克制按钮（accessibilityRole=button），重新触发 RPC 并恢复 ready。
  const reloadButton = renderer.root.findByProps({ testID: "qa-image-reload-t-0-0" });
  expect(reloadButton.props.accessibilityRole).toBe("button");
  expect(rpcCalls["t-0"]).toBe(1);
  const revokedBeforeReload = [...webState.revoked];
  installImmediateRpc(64 * 1024, "QkJCQg==");
  await act(async () => {
    reloadButton.props.onPress();
    await flushMicrotasks(12);
  });
  expect(rpcCalls["t-0"], "点击重加载必须重新触发 qaImageReadRpc").toBe(2);
  const reloaded = expectHardBounds("重加载后");
  expect(reloaded.size).toBeLessThanOrEqual(MAX_ENTRIES);
  const restored = qaImage.getCachedQaImage(cacheInput(0));
  expect(restored, "重加载后必须重新进入缓存").not.toBeNull();
  expect(restored!.uri).not.toBe(revokedBeforeReload[0]);
  expect(webState.revoked).not.toContain(restored!.uri);
  const afterIds = treeIds(renderer);
  expect(afterIds).toContain("qa-image-t-0-0");
  expect(afterIds).not.toContain("qa-image-evicted-t-0-0");
  // 新进入的 entry 受 protectedKey 保护，被淘汰的是剩余最旧缩略图 t-8（同样安全占位）。
  expect(afterIds).toContain("qa-image-evicted-t-8-0");
  expect(treeText(renderer.toJSON())).not.toContain("blob:qa-r244r2-");
});

test("F1-03 21 × 4,193,936 B（>80MiB）同时挂载：任意时刻 cachedBytes ≤80MiB、条目 ≤32，只保留预算内的 20 张且旧 URI 安全撤销", async () => {
  installDeferredRpc();
  const indexes = Array.from({ length: 21 }, (_, i) => i);
  const renderer = await mount(h(Gallery, { indexes }));
  const NEAR_4MIB = 4_193_936;
  expect(NEAR_4MIB * 21).toBeGreaterThan(MAX_BYTES);
  expect(NEAR_4MIB * 20).toBeLessThanOrEqual(MAX_BYTES);

  for (let i = 0; i < indexes.length; i += 1) {
    await resolveRpc(`t-${i}`, NEAR_4MIB);
    const cached = indexes.slice(0, i + 1).filter(index => qaImage.getCachedQaImage(cacheInput(index)) !== null).length;
    expect(cached, `第 ${i + 1} 张落地后缓存张数 ${cached} 必须 ≤20（4MiB×21>80MiB）`).toBeLessThanOrEqual(20);
    const stats = checkHardBoundsIfExported(`21×4MiB 第 ${i + 1} 步`);
    if (stats) {
      expect(stats.bytes, "任意时刻 cachedBytes 必须 ≤80MiB").toBeLessThanOrEqual(MAX_BYTES);
      expect(stats.size).toBeLessThanOrEqual(MAX_ENTRIES);
    }
  }
  const finalStats = expectHardBounds("21×4MiB 终态");
  expect(finalStats.size).toBe(20);
  expect(finalStats.bytes).toBe(NEAR_4MIB * 20);
  expect(finalStats.bytes).toBeLessThanOrEqual(MAX_BYTES);
  expect(webState.revoked).toEqual([webState.created[0]]);
  expect(qaImage.getCachedQaImage(cacheInput(0))).toBeNull();
  expect(qaImage.getCachedQaImage(cacheInput(1))).not.toBeNull();
  expect(qaImage.getCachedQaImage(cacheInput(20))).not.toBeNull();
  expect(treeIds(renderer)).toContain("qa-image-evicted-t-0-0");
});

test("F1-04 灯箱硬钉住（pinnedUris）永不被驱逐：最旧条目被 pinQaImageUri 后在 40 张并发压力下仍保留在缓存并保持 ready", async () => {
  installDeferredRpc();
  const indexes = Array.from({ length: 40 }, (_, i) => i);
  const renderer = await mount(h(Gallery, { indexes }));

  for (let i = 0; i < 20; i += 1) await resolveRpc(`t-${i}`, 64 * 1024);
  const pinnedEntry = qaImage.getCachedQaImage(cacheInput(0));
  expect(pinnedEntry, "前 20 张落地后最旧条目在缓存").not.toBeNull();
  const pinnedUri = pinnedEntry!.uri;
  qaImage.pinQaImageUri(pinnedUri);

  for (let i = 20; i < 40; i += 1) {
    await resolveRpc(`t-${i}`, 64 * 1024);
    const cachedCount = indexes.slice(0, i + 1).filter(index => qaImage.getCachedQaImage(cacheInput(index)) !== null).length;
    expect(cachedCount, `灯箱保护第 ${i + 1} 步缓存条目 ${cachedCount} 必须 ≤32`).toBeLessThanOrEqual(MAX_ENTRIES);
    const stats = checkHardBoundsIfExported(`灯箱保护第 ${i + 1} 步`);
    if (stats) expect(stats.size).toBeLessThanOrEqual(MAX_ENTRIES);
  }
  const finalStats = expectHardBounds("灯箱保护 40 张终态");
  expect(finalStats.size).toBe(32);
  const kept = qaImage.getCachedQaImage(cacheInput(0));
  expect(kept, "正在灯箱预览的最旧条目绝不能因缩略图压力被淘汰").not.toBeNull();
  expect(kept!.uri).toBe(pinnedUri);
  expect(webState.revoked).not.toContain(pinnedUri);
  const ids = treeIds(renderer);
  expect(ids).toContain("qa-image-t-0-0");
  expect(ids).not.toContain("qa-image-evicted-t-0-0");
  // 不牵连：其余未 pin 的最旧缩略图仍按硬上界被驱逐到安全占位。
  expect(ids).toContain("qa-image-evicted-t-1-0");
  expect(ids).toContain("qa-image-evicted-t-8-0");
  expect(webState.revoked.length).toBe(8);
  expect(treeText(renderer.toJSON())).not.toContain(pinnedUri);
});

test("F1-05 useCachedSecureImage 驱逐通知：同步脱离失效 URI 进入安全可恢复态（不保留死 URI），调用 reload 后重新读取并恢复 ready", async () => {
  const ids = Array.from({ length: 33 }, (_, i) => i);
  const states = new Map<number, any>();
  const renderer = await mount(h(SecureGallery, { ids, states }));
  expect(Object.keys(secureReads).length).toBe(33);

  for (let i = 0; i < ids.length; i += 1) {
    await resolveSecure(i, 64 * 1024);
    const stats = checkHardBoundsIfExported(`secure ${i + 1}`);
    if (stats) expect(stats.size).toBeLessThanOrEqual(MAX_ENTRIES);
  }
  const finalStats = checkHardBoundsIfExported("secure 33 终态");
  if (finalStats) expect(finalStats.size).toBe(32);
  // 最旧订阅方收到驱逐通知：不保留旧 ready 状态/死 URI。
  const evictedState = states.get(0);
  expect(evictedState, "key 0 状态必须已回落").toBeTruthy();
  expect(evictedState.status, "被驱逐的订阅方必须脱离 ready").not.toBe("ready");
  expect(evictedState.image, "安全占位/可恢复态绝不保留失效 image(uri)").toBeUndefined();
  expect(evictedState.status).toBe("evicted");
  expect(typeof evictedState.reload).toBe("function");
  expect(webState.revoked).toEqual([webState.created[0]]);
  expect(treeIds(renderer)).toContain("secure-probe-0-evicted");

  // 可恢复：调用 reload 重新读取，成功后恢复 ready 且新 URI 未被撤销。
  secureImmediate = true;
  await act(async () => {
    evictedState.reload();
    await flushMicrotasks(12);
  });
  const restoredState = states.get(0);
  expect(restoredState.status).toBe("ready");
  expect(restoredState.image?.uri).toBeTruthy();
  expect(restoredState.image.uri).not.toBe(webState.created[0]);
  expect(webState.revoked).not.toContain(restoredState.image.uri);
  expect(secureReads["0"]).toBe(2);
  checkHardBoundsIfExported("secure 恢复后");
  expect(treeIds(renderer)).toContain("secure-probe-0-ready");
});
