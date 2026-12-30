import { act } from "react-test-renderer";
import { createElement as h, useState } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";

const pinMock = vi.hoisted(() => vi.fn());
const unpinMock = vi.hoisted(() => vi.fn());
vi.mock("../../client/qa/qa-image", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, pinQaImageUri: pinMock, unpinQaImageUri: unpinMock };
});

import { QaImageLightbox } from "../../client/qa/qa-image-lightbox";

/**
 * R256 r2 independent review hardening — controlled lightbox regressions:
 *  - MF-04: caption's own line height + spacing is part of bottom occupancy on native/Web.
 *  - MF-05: Web slide commit is decoupled from the visual rAF transition (rapid drag/click never drops a page).
 *  - MF-06: native 1x multi-image stage exposes no bubbling responders and never steals the native pager gesture.
 *  - MF-07: native pager dragEnd commit latch swallows the trailing momentumEnd of the same gesture.
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "rgba(26, 26, 30, 0.063)",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { sm: 12, base: 14, lg: 16 },
} as any;
const URI_A = "blob:https://paseo.local/r256r2-a";
const URI_B = "blob:https://paseo.local/r256r2-b";
const URI_PREV = "blob:https://paseo.local/r256r2-prev";
const URI_NEXT = "blob:https://paseo.local/r256r2-next";

const byTestID = (root: any, testID: string) => root.findAll((n: any) => n.props?.testID === testID);
const one = (root: any, testID: string) => {
  const nodes = byTestID(root, testID);
  expect(nodes.length, `${testID} 应至少有一个节点`).toBeGreaterThanOrEqual(1);
  return nodes[0]!;
};
const textOf = (node: any): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node.children ?? []).map(textOf).join("");
};
const flatStyle = (node: any): Record<string, any> => {
  const style = typeof node.props.style === "function" ? node.props.style({ pressed: false }) : node.props.style;
  if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean).map((item: any) => flatStyle({ props: { style: item } })));
  return style ?? {};
};
const flatTransform = (style: any): Record<string, number> => {
  const transform = Array.isArray(style?.transform) ? style.transform : [];
  const flat: Record<string, number> = {};
  for (const item of transform) if (item && typeof item === "object") Object.assign(flat, item);
  return flat;
};
const flush = async (rounds = 16) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); };
const actFlush = async (rounds = 16) => { await act(async () => { await flush(rounds); }); };
const press = async (node: any) => {
  await act(async () => {
    await node.props.onPress?.();
    await flush(8);
  });
};
const update = async (r: any, props: any) => {
  await act(async () => {
    r.update(h(QaImageLightbox, props as any));
    await flush(8);
  });
};
const multiBase = (over: Record<string, unknown> = {}) => ({
  uri: URI_A, alt: "竖图一", fileName: "portrait.png", theme, compact: true, platform: "ios",
  layout: { safeAreaInsets: { top: 59 } }, totalCount: 3, currentIndex: 1,
  prevUri: URI_PREV, nextUri: URI_NEXT, prevAlt: "上一图", nextAlt: "下一图",
  onNavigate: vi.fn(), onClose: vi.fn(),
  ...over,
});
const responderEvent = (x: number, y: number, count = 1) => {
  const touches = Array.from({ length: count }, (_, i) => ({ pageX: x + i * 40, pageY: y }));
  return { nativeEvent: { pageX: x, pageY: y, clientX: x, clientY: y, touches, changedTouches: touches } };
};
const layoutEvent = (width: number, height = 844) => ({ nativeEvent: { layout: { width, height } } });
const filmstripItems = [
  { key: "p0", index: 0, alt: "竖图零", fileName: "p0.png" },
  { key: "p1", index: 1, alt: "竖图一", fileName: "portrait.png" },
  { key: "p2", index: 2, alt: "竖图二", fileName: "p2.png" },
];

beforeEach(() => {
  pinMock.mockClear();
  unpinMock.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("R256 r2 review hardening lightbox", () => {
  test("R256-r2-MF04 原生紧凑多图 100×400 竖长图：caption 自身行高+间距计入 bottomBarOccupancy 与对称 padding，内容区底部不超过 caption 顶部（交叠面积为 0），caption–胶片–底栏零重叠", async () => {
    const r = await renderStructure(h(QaImageLightbox, multiBase({
      platform: "ios", compact: true, layout: { safeAreaInsets: { top: 59 } },
      filmstripItems, onSelectIndex: vi.fn(),
    }) as any));
    try {
      const root = r.root;
      const scroll = one(root, "qa-image-lightbox-scroll");
      const ccs = scroll.props.contentContainerStyle ?? flatStyle(scroll);
      const paddingTop = Number(ccs.paddingTop);
      const paddingBottom = Number(ccs.paddingBottom);
      const caption = one(root, "qa-image-lightbox-caption");
      expect(textOf(caption)).toBe("portrait.png");
      const captionTextStyle = flatStyle(caption);
      const captionLineHeight = Number(captionTextStyle.lineHeight);
      expect(captionLineHeight).toBeGreaterThanOrEqual(16);
      const captionOuter = caption.parent;
      const captionBoxStyle = flatStyle(captionOuter);
      const captionBottom = Number(captionBoxStyle.bottom);
      const captionHeightReserved = Math.max(28, captionLineHeight + 6);
      expect(Number.isFinite(captionBottom)).toBe(true);
      // Caption's complete occupancy (line height + spacing, >=28) must sit above the image content region.
      expect(paddingBottom).toBeGreaterThanOrEqual(captionBottom + captionHeightReserved);
      expect(paddingTop).toBe(paddingBottom);
      const VIEWPORT_H = 844;
      const contentBottom = VIEWPORT_H - paddingBottom;
      const captionTop = VIEWPORT_H - captionBottom - captionLineHeight;
      const contentCaptionOverlapHeight = Math.max(0, contentBottom - captionTop);
      expect(contentBottom).toBeLessThanOrEqual(captionTop);
      // Portrait draw box (any contained bitmap) lives inside the content region, so its overlap area with caption is exactly 0.
      const drawOverlapArea = contentCaptionOverlapHeight * 100;
      expect(drawOverlapArea).toBe(0);
      const filmstrip = one(root, "qa-image-lightbox-filmstrip");
      const filmStyle = flatStyle(filmstrip);
      const filmBottom = Number(filmStyle.bottom);
      const filmHeight = Number(flatStyle(one(root, "qa-image-lightbox-filmstrip-item-1")).height);
      expect(filmHeight).toBe(48);
      const filmTop = VIEWPORT_H - filmBottom - filmHeight;
      const captionRectBottom = VIEWPORT_H - captionBottom;
      expect(captionRectBottom).toBeLessThanOrEqual(filmTop);
      expect(filmTop - captionRectBottom).toBeGreaterThan(0);
      const controls = one(root, "qa-image-lightbox-controls");
      const controlsBottom = Number(flatStyle(controls).bottom);
      const controlsTopY = VIEWPORT_H - controlsBottom - 96;
      const filmBottomY = VIEWPORT_H - filmBottom;
      expect(controlsBottom + 96).toBeLessThanOrEqual(filmBottom);
      expect(controlsTopY - filmBottomY).toBeGreaterThan(0);
      // caption vs filmstrip and filmstrip vs controls strictly disjoint.
      expect(Math.max(0, captionRectBottom - filmTop)).toBe(0);
      expect(Math.max(0, filmBottomY - controlsTopY)).toBe(0);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R256-r2-MF05 Web 提交意图与视觉动画解耦：50ms 内二次拖拽不足阈值弹回后第一笔翻页仍生效；220ms 内双点 next / prev 各精确前进/后退 2 张", async () => {
    let now = 1_000_000;
    let rafSeq = 0;
    const rafQueue = new Map<number, (ts: number) => void>();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.stubGlobal("requestAnimationFrame", (cb: (ts: number) => void) => { rafQueue.set(++rafSeq, cb); return rafSeq; });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => { rafQueue.delete(id); });
    const tick = async (ms: number) => {
      now += ms;
      const batch = [...rafQueue.entries()];
      rafQueue.clear();
      await act(async () => { for (const [, cb] of batch) cb(now); await flush(8); });
    };
    const nav = vi.fn();
    function WebGallery({ initial, total = 4 }: { initial: number; total?: number }) {
      const [idx, setIdx] = useState(initial);
      return h(QaImageLightbox, {
        uri: `blob:https://paseo.local/r256r2-state-${idx}`, alt: `状态图${idx}`, theme,
        compact: false, platform: "web", layout: { compact: false, platform: "web" },
        totalCount: total, currentIndex: idx,
        prevUri: idx > 0 ? `blob:https://paseo.local/r256r2-state-${idx - 1}` : null,
        nextUri: idx < total - 1 ? `blob:https://paseo.local/r256r2-state-${idx + 1}` : null,
        prevAlt: idx > 0 ? `状态图${idx - 1}` : undefined, nextAlt: idx < total - 1 ? `状态图${idx + 1}` : undefined,
        onNavigate: (delta: -1 | 1) => { nav(delta); setIdx(prev => Math.max(0, Math.min(total - 1, prev + delta))); },
        onClose: vi.fn(),
      } as any);
    }
    const r = await renderStructure(h(WebGallery, { initial: 0, total: 4 }));
    try {
      const root = r.root;
      const stage = () => one(root, "qa-image-lightbox-stage");
      await act(async () => { stage().props.onLayout(layoutEvent(1000, 600)); });
      expect(flatTransform(flatStyle(one(root, "qa-image-lightbox-track"))).translateX).toBe(-1000);
      // Double-click next within 220ms: first slide still in-flight (only 50ms elapsed).
      await press(byTestID(root, "qa-image-lightbox-next").find((n: any) => typeof n.props?.onPress === "function"));
      expect(nav).toHaveBeenCalledTimes(0);
      await tick(50);
      await press(byTestID(root, "qa-image-lightbox-next").find((n: any) => typeof n.props?.onPress === "function"));
      expect(nav.mock.calls.map(call => call[0])).toEqual([1]);
      await tick(220);
      await actFlush();
      expect(nav.mock.calls.map(call => call[0])).toEqual([1, 1]);
      expect(one(root, "qa-image-lightbox-counter-text").props.children).toBe("3 / 4");
      // Double-click prev within 220ms exactly moves back two images (2 -> 0).
      await press(byTestID(root, "qa-image-lightbox-prev").find((n: any) => typeof n.props?.onPress === "function"));
      expect(nav).toHaveBeenCalledTimes(2);
      await tick(50);
      await press(byTestID(root, "qa-image-lightbox-prev").find((n: any) => typeof n.props?.onPress === "function"));
      expect(nav.mock.calls.map(call => call[0])).toEqual([1, 1, -1]);
      await tick(220);
      await actFlush();
      expect(nav.mock.calls.map(call => call[0])).toEqual([1, 1, -1, -1]);
      expect(one(root, "qa-image-lightbox-counter-text").props.children).toBe("1 / 4");
      // First drag left reaches threshold -> slide scheduled. 50ms later a second short drag starts and below-threshold releases.
      await act(async () => {
        stage().props.onStartShouldSetResponderCapture(responderEvent(400, 300));
        expect(stage().props.onMoveShouldSetResponderCapture(responderEvent(320, 300))).toBe(true);
        stage().props.onResponderGrant(responderEvent(320, 300));
        stage().props.onResponderMove(responderEvent(320, 300));
        stage().props.onResponderRelease(responderEvent(320, 300));
      });
      expect(nav).toHaveBeenCalledTimes(4);
      await tick(50);
      await act(async () => {
        stage().props.onStartShouldSetResponderCapture(responderEvent(400, 300));
        expect(stage().props.onMoveShouldSetResponderCapture(responderEvent(370, 300))).toBe(true);
        stage().props.onResponderGrant(responderEvent(370, 300));
      });
      // The first committed delta is flushed synchronously as the new drag starts.
      expect(nav).toHaveBeenCalledTimes(5);
      expect(nav).toHaveBeenLastCalledWith(1);
      await act(async () => { stage().props.onResponderMove(responderEvent(372, 300)); });
      await act(async () => { stage().props.onResponderRelease(responderEvent(372, 300)); });
      await tick(220);
      await actFlush();
      // Second drag was below threshold and springs back; it must not add a nav, nor may the canceled first slide be lost.
      expect(nav).toHaveBeenCalledTimes(5);
      expect(nav.mock.calls.map(call => call[0])).toEqual([1, 1, -1, -1, 1]);
      expect(one(root, "qa-image-lightbox-counter-text").props.children).toBe("2 / 4");
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R256-r2-MF06 原生 1x 多图舞台不挂任何冒泡 responder、不写 swipeRef、不改轨道位移；原生捏合放大态 shouldClaimDrag fail-closed 返回 false", async () => {
    const r = await renderStructure(h(QaImageLightbox, multiBase({ platform: "ios", compact: true }) as any));
    try {
      const root = r.root;
      const stage = () => one(root, "qa-image-lightbox-stage");
      for (const name of [
        "onStartShouldSetResponder", "onMoveShouldSetResponder",
        "onResponderGrant", "onResponderMove", "onResponderRelease", "onResponderTerminate",
      ]) {
        expect(stage().props[name], `native 1x multi-image ${name} must be undefined`).toBeUndefined();
      }
      expect(stage().props.onStartShouldSetResponderCapture).toBeUndefined();
      expect(flatTransform(flatStyle(one(root, "qa-image-lightbox-surface")))).toEqual({ translateX: 0, translateY: 0, scale: 1 });
      // Native pinch zoom reports zoomScale through the inner zoom ScrollView's onScroll; bubbling responders stay absent.
      const inner = one(root, "qa-image-lightbox-scroll");
      await act(async () => { inner.props.onScroll({ nativeEvent: { zoomScale: 1.5 } }); });
      for (const name of ["onStartShouldSetResponder", "onMoveShouldSetResponder", "onResponderGrant", "onResponderMove", "onResponderRelease", "onResponderTerminate"]) {
        expect(stage().props[name], `native pinch-zoomed ${name} must stay undefined`).toBeUndefined();
      }
      const capture = stage().props.onMoveShouldSetResponderCapture;
      if (typeof capture === "function") {
        expect(capture(responderEvent(380, 300))).toBe(false);
      }
      expect(flatTransform(flatStyle(one(root, "qa-image-lightbox-surface")))).toEqual({ translateX: 0, translateY: 0, scale: 1 });
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R256-r2-MF07 原生分页手势级提交锁 P3：onScrollEndDrag(x=780,v=0) 提交 1→2 后同手势尾随 onMomentumScrollEnd(x=780) 被消费不二次跳页；下一次合法滑动正常 2→3", async () => {
    const nav = vi.fn();
    const r = await renderStructure(h(QaImageLightbox, multiBase({
      platform: "ios", compact: true, totalCount: 4, currentIndex: 1, onNavigate: nav,
    }) as any));
    try {
      const root = r.root;
      const pager = () => one(root, "qa-image-lightbox-pager");
      await act(async () => { pager().props.onLayout(layoutEvent(390, 844)); });
      expect(typeof pager().props.onScrollBeginDrag).toBe("function");
      await act(async () => { pager().props.onScrollBeginDrag({ nativeEvent: { contentOffset: { x: 390, y: 0 } } }); });
      await act(async () => {
        pager().props.onScrollEndDrag({ nativeEvent: { contentOffset: { x: 780, y: 0 }, velocity: { x: 0, y: 0 } } });
      });
      expect(nav).toHaveBeenCalledTimes(1);
      expect(nav).toHaveBeenLastCalledWith(1);
      // Macro-task trailing momentumEnd from the same gesture still carries the old offset x=780.
      await act(async () => {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 780, y: 0 } } });
      });
      expect(nav).toHaveBeenCalledTimes(1);
      expect(nav).toHaveBeenLastCalledWith(1);
      // Parent commits 1 -> 2, next independent LEGAL drag 2 -> 3 must work (latch was consumed, fresh onScrollBeginDrag resets too).
      await update(r, multiBase({ platform: "ios", compact: true, totalCount: 4, currentIndex: 2, uri: URI_B, alt: "第二张", onNavigate: nav }));
      await actFlush(24);
      await act(async () => { pager().props.onScrollBeginDrag({ nativeEvent: { contentOffset: { x: 780, y: 0 } } }); });
      await act(async () => {
        pager().props.onScrollEndDrag({ nativeEvent: { contentOffset: { x: 1170, y: 0 }, velocity: { x: 0, y: 0 } } });
      });
      expect(nav).toHaveBeenCalledTimes(2);
      expect(nav).toHaveBeenLastCalledWith(1);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });
});
