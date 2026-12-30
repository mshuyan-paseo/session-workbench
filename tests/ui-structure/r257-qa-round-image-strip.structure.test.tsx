import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Platform } from "react-native";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { QaCuratedFocusScreen } from "../../client/qa/qa-curated-focus";
import { QaFocusScreen } from "../../client/qa/qa-focus";
import { lightboxErrorMessage } from "../../client/qa/qa-image-lightbox";
import { QA_CONTROL_RPC_NAME, QA_IMAGE_READ_RPC_NAME, QA_TOPICS_METADATA_KEY, deriveReview, type QaDoc, type QaTopic } from "../../shared/qa-contract";
import { clearChoiceDraftsForAgent } from "../../client/choices/draft-store";
import * as qaImage from "../../client/qa/qa-image.tsx";

/**
 * R257 red-first UI structure regression:
 *  - consecutive `kind:"image" && display==="strip"` blocks group into one horizontal scroll row
 *    (`qa-round-image-strip`) with chat-aligned tiles (desktop 88×64 / compact 72×56, radius 10);
 *  - `display !== "strip"` inline/attachment images stay clean full-width adaptive rounded images;
 *  - clicking any strip tile or inline image opens the same QaGalleryLightbox at the exact
 *    round/topic gallery position and reuses the shared bounded cache (zero duplicate RPC);
 *  - 8 MiB entries fit the 80 MiB / 32-entry hard-bounded LRU with exact-key pin protection;
 *  - TOO_LARGE copy is derived from QA_IMAGE_MAX_BYTES and shows 8 MiB.
 */

const webState = vi.hoisted(() => ({ seq: 0, created: [] as string[], revoked: [] as string[] }));
vi.mock("../../client/qa/web.ts", () => ({
  isQaWeb: () => true,
  createQaImageUri: (_mime: string, base64: string) => {
    const uri = `blob:r257-${++webState.seq}-${base64}`;
    webState.created.push(uri);
    return uri;
  },
  revokeQaImageUri: (uri: string | undefined) => {
    if (typeof uri === "string" && uri.length > 0 && !webState.revoked.includes(uri)) webState.revoked.push(uri);
  },
  subscribeQaKeydown: (handler: (event: any) => void) => {
    const win = (globalThis as any).window;
    if (!win || typeof win.addEventListener !== "function") return () => {};
    const listener = (event: any) => handler(event);
    win.addEventListener("keydown", listener);
    return () => { try { win.removeEventListener("keydown", listener); } catch { /* ignore */ } };
  },
}));

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "rgba(26, 26, 30, 0.063)",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { sm: 12, base: 14, lg: 16 },
} as any;

const byTestID = (root: any, testID: string) => root.findAll((n: any) => n.props?.testID === testID);
const one = (root: any, testID: string) => {
  const nodes = byTestID(root, testID);
  expect(nodes.length, `${testID} 应至少有一个节点`).toBeGreaterThanOrEqual(1);
  return nodes[0]!;
};
const press = async (node: any) => {
  await act(async () => {
    await node.props.onPress?.();
    for (let i = 0; i < 32; i += 1) await Promise.resolve();
  });
};
const textOf = (node: any): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node.children ?? []).map(textOf).join("");
};
const flatStyle = (node: any): Record<string, any> => {
  let style = typeof node.props.style === "function" ? node.props.style({ pressed: false }) : node.props.style;
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.filter(Boolean).map((item: any) => flatStyle({ props: { style: item } })));
  }
  return style ?? {};
};
const counterText = (root: any) => {
  const nodes = byTestID(root, "qa-image-lightbox-counter-text");
  return nodes.length ? textOf(nodes[0]) : null;
};
const surfaceLabel = (root: any) => one(root, "qa-image-lightbox-surface").props.accessibilityLabel;
const captionText = (root: any) => {
  const nodes = byTestID(root, "qa-image-lightbox-caption");
  return nodes.length ? textOf(nodes[0]) : "";
};
const okImage = (token: string) => ({ ok: true, mime: "image/png", byteLength: 4, base64: token });

const NOW = Date.now();
function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title: `事项 ${seq}`, createdAt: NOW - 5000 + seq, updatedAt: NOW - 1000 + seq,
    settledAt: null, revision: 1, unreadAssistant: true, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`],
    lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over,
  };
}
function qaDoc(topics: QaTopic[]): QaDoc {
  const T = NOW + 10;
  const doc: QaDoc = {
    version: 1, agentId: "a1", revision: 3, nextSeq: Math.max(0, ...topics.map(t => t.seq)), archivedAt: null,
    updatedAt: T, review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: Object.fromEntries(topics.map(t => [t.topicId, t])),
  };
  doc.review = deriveReview(doc, T, 1);
  return doc;
}

const R257_ROUNDS = [
  { turnId: "t-r257-a", blocks: [
    { kind: "text", role: "assistant", text: "截图如下：" },
    { kind: "image", role: "assistant", imgRef: "img:inline-1", alt: "内联大图", fileName: "inline.png", mimeType: "image/png", size: 4, display: "inline" },
    { kind: "image", role: "assistant", imgRef: "img:strip-1", alt: "缩略一", fileName: "s1.png", mimeType: "image/png", size: 4, display: "strip" },
    { kind: "image", role: "assistant", imgRef: "img:strip-2", alt: "缩略二", fileName: "s2.png", mimeType: "image/png", size: 4, display: "strip" },
    { kind: "image", role: "assistant", imgRef: "img:strip-3", alt: "缩略三", fileName: "s3.png", mimeType: "image/png", size: 4, display: "strip" },
    { kind: "image", role: "user", imgRef: "img:attach-1", alt: "我的附件", fileName: "u.png", mimeType: "image/png", size: 4 },
  ] },
  { turnId: "t-r257-b", blocks: [
    { kind: "image", role: "assistant", imgRef: "img:strip-4", alt: "第二轮缩略", fileName: "s4.png", mimeType: "image/png", size: 4, display: "strip" },
  ] },
];

function installQaRpc() {
  const calls: any[] = [];
  const t = topic(1, { title: "R257 图片条验收", turnIds: ["t-r257-a", "t-r257-b"], lastAssistantTurnId: "t-r257-b", turnCount: 2 });
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input?.action === "get_topic") {
      return { ok: true, topicMeta: t, nextCursor: null, source: "archive", contextComplete: true, rounds: R257_ROUNDS };
    }
    return { ok: true };
  };
  harness.rpcImpls[QA_IMAGE_READ_RPC_NAME] = async (input: any) => {
    calls.push(input);
    return okImage(`r257-${input.turnId}-${input.block}-${input.variant ?? "x"}`);
  };
  harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata: { [QA_TOPICS_METADATA_KEY]: qaDoc([t]) } }] as any;
  return { calls, topic: t };
}

beforeEach(() => {
  resetHarness();
  webState.seq = 0;
  webState.created.length = 0;
  webState.revoked.length = 0;
  Platform.OS = "web";
  clearChoiceDraftsForAgent("host-r257", "a1");
  (qaImage as any).resetQaImageCacheForTests();
});
afterEach(() => {
  Platform.OS = "web";
  (qaImage as any).resetQaImageCacheForTests();
  vi.restoreAllMocks();
});

describe("R257 问答专注页图片条与 8 MiB 缓存/文案", () => {
  test("R257-UI-1 groupQaRoundRenderUnits：仅连续 kind:image && display:'strip' 块聚合为一组，inline/附件/文本保持独立顺序与原始 blockIndex", async () => {
    const mod: any = await import("../../client/qa/qa-round-image-strip.tsx").catch(() => null);
    expect(typeof mod?.groupQaRoundRenderUnits, "必须导出纯分组函数 groupQaRoundRenderUnits").toBe("function");
    const blocks: any[] = [
      { kind: "text", role: "assistant", text: "t" },
      { kind: "image", role: "assistant", imgRef: "a", alt: "s1", display: "strip" },
      { kind: "image", role: "assistant", imgRef: "b", alt: "s2", display: "strip" },
      { kind: "image", role: "assistant", imgRef: "c", alt: "inline", display: "inline" },
      { kind: "image", role: "user", imgRef: "d", alt: "legacy" },
      { kind: "image", role: "assistant", imgRef: "e", alt: "s3", display: "strip" },
      { kind: "text", role: "assistant", text: "e" },
    ];
    const units = mod.groupQaRoundRenderUnits(blocks);
    expect(units.map((u: any) => u.kind)).toEqual(["block", "image_strip", "block", "block", "image_strip", "block"]);
    expect(units[0].index).toBe(0);
    expect(units[1].items.map((it: any) => it.index)).toEqual([1, 2]);
    expect(units[1].items.map((it: any) => it.block.imgRef)).toEqual(["a", "b"]);
    expect(units[2].index).toBe(3);
    expect(units[3].index).toBe(4);
    expect(units[4].items.map((it: any) => it.index)).toEqual([5]);
    expect(units[5].index).toBe(6);
    // 旧归档缺省 display 等同 inline，不误入 strip。
    expect(units[3].block.display).toBeUndefined();
  });

  test("R257-UI-2 真实 QaCuratedFocusScreen 桌面：连续 strip 块聚成单条横向滚动 qa-round-image-strip（88×64 瓦片），inline/附件全宽自适应圆角大图；点缩略图/大图打开同一 QaGalleryLightbox 精确定位、连滑且零额外 RPC", async () => {
    const { calls } = installQaRpc();
    const r = await renderStructure(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: { compact: false, platform: "web", width: 1280, height: 800 },
      host: { id: "host-r257", label: "Host R257" },
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
    } as any));
    try {
      await act(async () => { for (let i = 0; i < 80; i += 1) await Promise.resolve(); });
      // 两轮各一组连续 strip 条；第一轮 3 个瓦片，第二轮 1 个。
      const strips = byTestID(r.root, "qa-round-image-strip");
      expect(strips.length).toBe(2);
      const firstStrip = strips[0]!;
      expect(firstStrip.props.horizontal).toBe(true);
      expect(firstStrip.props.showsHorizontalScrollIndicator).toBe(false);
      const stripContent = flatStyle({ props: { style: firstStrip.props.contentContainerStyle } });
      expect(stripContent.flexDirection).toBe("row");
      expect(stripContent.gap).toBe(8);
      const firstStripTiles = firstStrip.findAll((n: any) => n.props?.testID === "qa-image-t-r257-a-2" || n.props?.testID === "qa-image-t-r257-a-3" || n.props?.testID === "qa-image-t-r257-a-4");
      expect(new Set(firstStripTiles.map((n: any) => n.props.testID))).toEqual(new Set(["qa-image-t-r257-a-2", "qa-image-t-r257-a-3", "qa-image-t-r257-a-4"]));
      for (const testID of ["qa-image-t-r257-a-2", "qa-image-t-r257-a-3", "qa-image-t-r257-a-4"]) {
        const tile = byTestID(firstStrip, testID).find((n: any) => typeof n.props?.onPress === "function");
        expect(tile, `${testID} 必须可点打开灯箱`).toBeTruthy();
        const style = flatStyle(tile);
        expect(style.width, `${testID} 桌面瓦片宽 88`).toBe(88);
        expect(style.height, `${testID} 桌面瓦片高 64`).toBe(64);
        expect(style.borderRadius).toBe(10);
        expect(style.borderWidth).toBe(1);
        expect(style.overflow).toBe("hidden");
      }
      // inline 大图与用户附件均全宽自适应圆角大图，且不在 strip 内。
      for (const testID of ["qa-image-t-r257-a-1", "qa-image-t-r257-a-5"]) {
        const big = byTestID(r.root, testID).find((n: any) => typeof n.props?.onPress === "function");
        expect(big, `${testID} 应渲染可点全宽大图`).toBeTruthy();
        expect(firstStrip.findAll((n: any) => n.props?.testID === testID)).toHaveLength(0);
        const style = flatStyle(big);
        expect(style.width).toBe("100%");
        expect(style.maxWidth).toBe("100%");
        expect(style.aspectRatio).toBeGreaterThanOrEqual(0.5);
        expect(style.borderRadius).toBe(12);
        expect(style.borderWidth).toBe(1);
        expect(style.alignSelf).toBe("stretch");
      }
      // 全部 6 张挂载缩略/大图各一次 thumb RPC；灯箱读取复用同一 qaImageCacheKeyOf 缓存键。
      expect(calls.length).toBe(6);
      expect(calls.every(c => c.variant === "thumb")).toBe(true);
      expect(calls.map(c => `${c.turnId}:${c.block}`).sort()).toEqual([
        "t-r257-a:1", "t-r257-a:2", "t-r257-a:3", "t-r257-a:4", "t-r257-a:5", "t-r257-b:0",
      ]);
      // 点击第三条 strip 缩略图（块索引 3）：队列 [inline-1(0), strip-1(1), strip-2(2), strip-3(3), attach-4(4), roundB-strip(5)] => 3/6。
      await press(byTestID(firstStrip, "qa-image-t-r257-a-3").find((n: any) => typeof n.props?.onPress === "function"));
      expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(1);
      expect(counterText(r.root)).toBe("3 / 6");
      expect(surfaceLabel(r.root)).toBe("缩略二");
      expect(captionText(r.root)).toBe("s2.png");
      expect(calls.length, "打开灯箱必须命中已缓存条目，零额外 RPC").toBe(6);
      await press(one(r.root, "qa-image-lightbox-next"));
      expect(counterText(r.root)).toBe("4 / 6");
      expect(surfaceLabel(r.root)).toBe("缩略三");
      expect(captionText(r.root)).toBe("s3.png");
      expect(calls.length).toBe(6);
      // 底部胶片条与队列一致（6 项，当前高亮第 4 项）。
      expect(byTestID(r.root, "qa-image-lightbox-filmstrip-item-3")).toHaveLength(1);
      expect(one(r.root, "qa-image-lightbox-filmstrip-item-3").props.accessibilityState?.selected ?? one(r.root, "qa-image-lightbox-filmstrip-item-3").props["aria-selected"]).toBeTruthy();
      await press(one(r.root, "qa-image-preview-close"));
      expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(0);
      // 点击 inline 大图（块索引 1）：定位 1/6。
      await press(byTestID(r.root, "qa-image-t-r257-a-1").find((n: any) => typeof n.props?.onPress === "function"));
      expect(counterText(r.root)).toBe("1 / 6");
      expect(surfaceLabel(r.root)).toBe("内联大图");
      expect(captionText(r.root)).toBe("inline.png");
      expect(calls.length).toBe(6);
      // 用户上传附件（缺省 display 等同 inline）：定位 5/6，来源提示「我的图片」。
      await press(one(r.root, "qa-image-lightbox-next"));
      await press(one(r.root, "qa-image-lightbox-next"));
      await press(one(r.root, "qa-image-lightbox-next"));
      await press(one(r.root, "qa-image-lightbox-next"));
      expect(counterText(r.root)).toBe("5 / 6");
      expect(surfaceLabel(r.root)).toBe("我的附件");
      expect(textOf(one(r.root, "qa-image-lightbox-source-hint"))).toBe("我的图片");
      expect(calls.length).toBe(6);
      assertCleanStructure(r.toJSON());
    } finally {
      await unmountStructure(r);
    }
  });

  test("R257-UI-3 移动紧凑 72×56 与旧 QaFocusScreen：紧凑 strip 瓦片尺寸正确，旧专注页同样聚合横排并可点击定位", async () => {
    Platform.OS = "web";
    const { calls } = installQaRpc();
    const layout = { compact: true, platform: "web", width: 390, height: 844 };
    const r = await renderStructure(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout,
      host: { id: "host-r257", label: "Host R257" },
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
    } as any));
    try {
      await act(async () => { for (let i = 0; i < 80; i += 1) await Promise.resolve(); });
      const strips = byTestID(r.root, "qa-round-image-strip");
      expect(strips.length).toBe(2);
      const tile = byTestID(strips[0]!, "qa-image-t-r257-a-2").find((n: any) => typeof n.props?.onPress === "function");
      expect(tile).toBeTruthy();
      const style = flatStyle(tile);
      expect(style.width).toBe(72);
      expect(style.height).toBe(56);
      expect(style.borderRadius).toBe(10);
      await press(byTestID(strips[0]!, "qa-image-t-r257-a-4").find((n: any) => typeof n.props?.onPress === "function"));
      expect(counterText(r.root)).toBe("4 / 6");
      expect(surfaceLabel(r.root)).toBe("缩略三");
      expect(calls.length).toBe(6);
      assertCleanStructure(r.toJSON());
    } finally {
      await unmountStructure(r);
    }

    // Legacy QaFocusScreen shares the same grouping + gallery positioning.
    resetHarness();
    (qaImage as any).resetQaImageCacheForTests();
    Platform.OS = "ios";
    const legacy = installQaRpc();
    const lr = await renderStructure(h(QaFocusScreen, {
      agentId: "a1", topicId: "qa-1", params: { agentId: "a1", topicId: "qa-1" }, theme,
      layout: { compact: true, platform: "ios", width: 390, height: 844, safeAreaInsets: { top: 59 } },
      host: { id: "host-r257", label: "Host R257" },
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
    } as any));
    try {
      await act(async () => { for (let i = 0; i < 80; i += 1) await Promise.resolve(); });
      const strips = byTestID(lr.root, "qa-round-image-strip");
      expect(strips.length).toBe(2);
      const tile = byTestID(strips[0]!, "qa-image-t-r257-a-3").find((n: any) => typeof n.props?.onPress === "function");
      expect(tile).toBeTruthy();
      expect(flatStyle(tile).width).toBe(72);
      expect(flatStyle(tile).height).toBe(56);
      await press(tile);
      expect(counterText(lr.root)).toBe("3 / 6");
      expect(surfaceLabel(lr.root)).toBe("缩略二");
      expect(legacy.calls.length).toBe(6);
      assertCleanStructure(lr.toJSON());
    } finally {
      await unmountStructure(lr);
    }
  });

  test("R257-UI-4 8 MiB 单图缓存：80 MiB / 32 张硬上界可同时容纳 10 张精确 8 MiB 图，第 11 张按 LRU 淘汰最旧，精确 key 硬保护永不被驱逐", async () => {
    const EIGHT_MIB = 8 * 1024 * 1024;
    const MAX_BYTES = 80 * 1024 * 1024;
    const keyOf = (i: number) => `r257-8m\u0000${i}`;
    const load = async (i: number) => {
      const state = await qaImage.loadSecureImage(keyOf(i), `八兆图${i}`, async () => ({ ok: true, mime: "image/png", byteLength: EIGHT_MIB, base64: "AAAA" }));
      expect(state.status).toBe("ready");
    };
    for (let i = 0; i < 10; i += 1) await load(i);
    let stats: any = (qaImage as any).getQaImageCacheStatsForTests();
    expect(stats.maxEntries).toBe(32);
    expect(stats.maxBytes).toBe(MAX_BYTES);
    expect(stats.size).toBe(10);
    expect(stats.bytes).toBe(EIGHT_MIB * 10);
    expect(stats.bytes).toBe(MAX_BYTES);
    for (let i = 0; i < 10; i += 1) expect(qaImage.getCachedSecureImage(keyOf(i)), `第 ${i} 张 8MiB 图必须在缓存`).not.toBeNull();
    // 第 11 张必然超出 80 MiB：淘汰最旧（key 0），其余 10 张保留，字节恒 ≤80 MiB。
    await load(10);
    stats = (qaImage as any).getQaImageCacheStatsForTests();
    expect(stats.size).toBe(10);
    expect(stats.bytes).toBe(EIGHT_MIB * 10);
    expect(stats.bytes).toBeLessThanOrEqual(MAX_BYTES);
    expect(qaImage.getCachedSecureImage(keyOf(0))).toBeNull();
    expect(qaImage.getCachedSecureImage(keyOf(1))).not.toBeNull();
    expect(qaImage.getCachedSecureImage(keyOf(10))).not.toBeNull();
    // 硬钉住当前最旧（key 1）后继续加载：仍淘汰未 pin 的下一个最旧，受保护项保留。
    qaImage.pinQaImageKey(keyOf(1));
    await load(11);
    stats = (qaImage as any).getQaImageCacheStatsForTests();
    expect(stats.size).toBe(10);
    expect(stats.bytes).toBe(EIGHT_MIB * 10);
    expect(qaImage.getCachedSecureImage(keyOf(1))).not.toBeNull();
    expect(qaImage.getCachedSecureImage(keyOf(2))).toBeNull();
    qaImage.unpinQaImageKey(keyOf(1));
    await load(12);
    stats = (qaImage as any).getQaImageCacheStatsForTests();
    expect(stats.size).toBe(10);
    expect(stats.bytes).toBeLessThanOrEqual(MAX_BYTES);
    expect(qaImage.getCachedSecureImage(keyOf(1))).toBeNull();
    expect(qaImage.getCachedSecureImage(keyOf(12))).not.toBeNull();
  });

  test("R257-UI-5 TOO_LARGE 文案动态显示 8 MiB：QaImage inline/strip 失败态与灯箱错误消息均基于 QA_IMAGE_MAX_BYTES 派生", async () => {
    harness.rpcImpls[QA_IMAGE_READ_RPC_NAME] = async () => ({ ok: false, code: "TOO_LARGE" });
    const inline = await renderStructure(h(qaImage.QaImage, {
      agentId: "a1", topicId: "qa-1", turnId: "t-err", blockIndex: 0, alt: "超大图", theme, compact: false, display: "inline",
    } as any));
    try {
      await act(async () => { for (let i = 0; i < 32; i += 1) await Promise.resolve(); });
      const errText = textOf(one(inline.root, "qa-image-error-t-err-0"));
      expect(errText).toMatch(/图片过大/);
      expect(errText).toMatch(/8 MiB/);
      expect(errText).not.toMatch(/4 MiB/);
    } finally { await unmountStructure(inline); }
    (qaImage as any).resetQaImageCacheForTests();
    const strip = await renderStructure(h(qaImage.QaImage, {
      agentId: "a1", topicId: "qa-1", turnId: "t-err2", blockIndex: 0, alt: "超大图", theme, compact: true, display: "strip",
    } as any));
    try {
      await act(async () => { for (let i = 0; i < 32; i += 1) await Promise.resolve(); });
      const errText = textOf(one(strip.root, "qa-image-error-t-err2-0"));
      expect(errText).toMatch(/图片过大/);
      expect(errText).toMatch(/8 MiB/);
      const style = flatStyle(one(strip.root, "qa-image-error-t-err2-0"));
      expect(style.width).toBe(72);
      expect(style.height).toBe(56);
    } finally { await unmountStructure(strip); }
    const msg = lightboxErrorMessage("TOO_LARGE");
    expect(msg).toMatch(/图片过大/);
    expect(msg).toMatch(/8 MiB/);
    expect(msg).not.toMatch(/4 MiB/);
  });
});
