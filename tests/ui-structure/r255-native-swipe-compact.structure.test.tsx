import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";

const pinMock = vi.hoisted(() => vi.fn());
const unpinMock = vi.hoisted(() => vi.fn());
vi.mock("../../client/qa/qa-image", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, pinQaImageUri: pinMock, unpinQaImageUri: unpinMock };
});

import { QaImageLightbox } from "../../client/qa/qa-image-lightbox";
import { qaImageCacheKeyOf } from "../../client/qa/qa-image";
import * as GalleryModule from "../../client/qa/qa-gallery-lightbox";

/**
 * R255 / REQ-123 先红后绿回归：
 *  - 原生 1x 多图：ScrollView 关闭 bounces/alwaysBounce* 但完整保留 pinchGesture/bouncesZoom/min/max；
 *  - 舞台 responder capture 在 native 1x multiMode 同样挂载并单指水平接管，滑动中拒绝释放 responder，跟手 translateX 首尾 0.3 阻尼、松手复位；
 *  - 双指硬护栏：任意阶段 touches>=2 立即放弃/清空 swipe 并复位偏移；
 *  - onScroll 同步原生 zoomScale：报告 2x 后 1x 横滑不再接管/切图，重置后恢复；非法 zoomScale 忽略；
 *  - 手机 compact 多图底栏出现可点 prev/next（44x44、首尾禁用、点按切图），宽屏侧边按钮保持既有；
 *  - 问答流跨话题图库 buildQaTopicsGallerySlides 按可见话题顺序汇总并精确定位 initialKey。
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "rgba(26, 26, 30, 0.063)",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { sm: 12, base: 14, lg: 16 },
} as any;
const URI_A = "blob:https://paseo.local/r255-lightbox-a";
const URI_B = "blob:https://paseo.local/r255-lightbox-b";

const byTestID = (root: any, testID: string) => root.findAll((n: any) => n.props?.testID === testID);
const one = (root: any, testID: string) => {
  const nodes = byTestID(root, testID);
  expect(nodes.length, `${testID} 应至少有一个节点`).toBeGreaterThanOrEqual(1);
  return nodes[0]!;
};
const flatStyle = (node: any): Record<string, any> => {
  const style = typeof node.props.style === "function" ? node.props.style({ pressed: false }) : node.props.style;
  if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean).map((item: any) => flatStyle({ props: { style: item } })));
  return style ?? {};
};
const transformOf = (root: any, testID: string) => {
  const transform = flatStyle(one(root, testID)).transform;
  expect(Array.isArray(transform)).toBe(true);
  const flat: Record<string, number> = {};
  for (const item of transform) Object.assign(flat, item);
  return flat;
};
const flush = async (rounds = 12) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); };
const press = async (node: any) => {
  await act(async () => {
    await node.props.onPress?.();
    await flush(4);
  });
};
const update = async (r: any, props: any) => {
  await act(async () => {
    r.update(h(QaImageLightbox, props as any));
    await flush(4);
  });
};

const multiBase = (over: Record<string, unknown> = {}) => ({
  uri: URI_A, alt: "图一", fileName: "one.png", theme, compact: true, platform: "ios",
  layout: { safeAreaInsets: { top: 59 } },
  totalCount: 4, currentIndex: 1, onNavigate: vi.fn(), onClose: vi.fn(),
  ...over,
});

const responderEvent = (x: number, y: number, count = 1) => {
  const touches = Array.from({ length: count }, (_, i) => ({ pageX: x + i * 40, pageY: y }));
  return { nativeEvent: { pageX: x, pageY: y, clientX: x, clientY: y, touches, changedTouches: touches } };
};

beforeEach(() => {
  pinMock.mockClear();
  unpinMock.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("R255 原生滑切/compact 底栏/跨话题图库", () => {
  test("R255-struct-1 原生 iOS 1x 多图：外层原生分页 pager 接管横滑、内层缩放保留 pinch 且关 bounces，舞台不再挂 capture/onTouch 防双触发；分页停稳切图与缩放互锁", async () => {
    const nav = vi.fn();
    const r = await renderStructure(h(QaImageLightbox, multiBase({ onNavigate: nav }) as any));
    try {
      const root = r.root;
      const pager = () => one(root, "qa-image-lightbox-pager");
      const scroll = () => one(root, "qa-image-lightbox-scroll");
      const stage = () => one(root, "qa-image-lightbox-stage");
      // 外层原生分页 ScrollView：水平分页 + 方向锁 + 回弹；内层缩放 ScrollView 完整保留 1..4 捏合能力。
      expect(pager().type).toBe("ScrollView");
      expect(pager().props.horizontal).toBe(true);
      expect(pager().props.pagingEnabled).toBe(true);
      expect(pager().props.directionalLockEnabled).toBe(true);
      expect(pager().props.bounces).toBe(true);
      expect(pager().props.showsHorizontalScrollIndicator).toBe(false);
      expect(pager().props.scrollEnabled).toBe(true);
      expect(scroll().props.minimumZoomScale).toBe(1);
      expect(scroll().props.maximumZoomScale).toBe(4);
      expect(scroll().props.bouncesZoom).toBe(true);
      expect(scroll().props.pinchGestureEnabled).toBe(true);
      expect(scroll().props.bounces).toBe(false);
      expect(scroll().props.alwaysBounceHorizontal).toBe(false);
      expect(scroll().props.alwaysBounceVertical).toBe(false);
      expect(scroll().props.scrollEnabled).toBe(true);
      expect(typeof scroll().props.onScroll).toBe("function");
      expect(scroll().props.scrollEventThrottle).toBe(16);
      // 原生 1x 多图：舞台不再挂 responder capture 与旧 onTouch*，避免与原生分页器双触发；单图 1x 由 R191 锁定。
      expect(stage().props.onStartShouldSetResponderCapture).toBeUndefined();
      expect(stage().props.onMoveShouldSetResponderCapture).toBeUndefined();
      expect(stage().props.onTouchStart).toBeUndefined();
      expect(stage().props.onTouchEnd).toBeUndefined();
      // 实测页宽 390 后中心页 offset=390；三槽 [prev, current, next] 且未加载相邻槽显示轻量占位。
      await act(async () => { pager().props.onLayout({ nativeEvent: { layout: { width: 390, height: 844 } } }); });
      expect(pager().props.contentOffset).toEqual({ x: 390, y: 0 });
      expect(byTestID(root, "qa-image-lightbox-slot-prev")).toHaveLength(1);
      expect(byTestID(root, "qa-image-lightbox-slot-current")).toHaveLength(1);
      expect(byTestID(root, "qa-image-lightbox-slot-next")).toHaveLength(1);
      expect(byTestID(root, "qa-image-lightbox-slot-loading-prev")).toHaveLength(1);
      expect(byTestID(root, "qa-image-lightbox-slot-loading-next")).toHaveLength(1);
      // 原生分页停稳：左页（prev）→ -1，右页（next）→ +1；每页只提交一次。
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(1);
      expect(nav).toHaveBeenLastCalledWith(-1);
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 780, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(2);
      expect(nav).toHaveBeenLastCalledWith(1);
      // JS 放大（＋）→ 外层分页立刻锁死、内层 bounces 恢复、舞台 capture 重新挂载用于放大平移；重置恢复。
      await press(one(root, "qa-image-lightbox-zoom-in"));
      expect(pager().props.scrollEnabled).toBe(false);
      expect(scroll().props.bounces).toBe(true);
      expect(typeof stage().props.onMoveShouldSetResponderCapture).toBe("function");
      await press(one(root, "qa-image-lightbox-zoom-reset"));
      expect(pager().props.scrollEnabled).toBe(true);
      expect(scroll().props.bounces).toBe(false);
      expect(stage().props.onMoveShouldSetResponderCapture).toBeUndefined();
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R255-struct-2 onScroll 同步原生捏合 zoomScale：内层 bounces 恢复且外层分页立即锁死；非法 zoomScale 忽略；重置后恢复 bounces=false 与分页可用", async () => {
    const nav = vi.fn();
    const r = await renderStructure(h(QaImageLightbox, multiBase({ onNavigate: nav }) as any));
    try {
      const root = r.root;
      const pager = () => one(root, "qa-image-lightbox-pager");
      const scroll = () => one(root, "qa-image-lightbox-scroll");
      expect(pager().props.scrollEnabled).toBe(true);
      expect(scroll().props.bounces).toBe(false);
      await act(async () => { pager().props.onLayout({ nativeEvent: { layout: { width: 390, height: 844 } } }); });
      // 原生捏合缩放到 2x：onScroll 报告 zoomScale=2 → 外层分页锁定，内层 bounces 恢复。
      await act(async () => { scroll().props.onScroll({ nativeEvent: { zoomScale: 2 } }); });
      expect(pager().props.scrollEnabled).toBe(false);
      expect(scroll().props.bounces).toBe(true);
      // 放大态下分页停稳事件绝不误切图。
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0, y: 0 } } }); });
      expect(nav).not.toHaveBeenCalled();
      // 非法 zoomScale 一律忽略，绝不覆盖已记录的 2x。
      for (const bad of [NaN, 0, -1, Infinity, "2", null, undefined]) {
        await act(async () => { scroll().props.onScroll({ nativeEvent: { zoomScale: bad } }); });
        expect(pager().props.scrollEnabled).toBe(false);
        expect(scroll().props.bounces).toBe(true);
      }
      // 重置：清空原生 zoom 跟踪 → 分页解锁、内层 bounces 回 false。
      await press(one(root, "qa-image-lightbox-zoom-reset"));
      expect(pager().props.scrollEnabled).toBe(true);
      expect(scroll().props.bounces).toBe(false);
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 780, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(1);
      expect(nav).toHaveBeenLastCalledWith(1);
      // 重置后可再次进入原生放大态与重置。
      await act(async () => { scroll().props.onScroll({ nativeEvent: { zoomScale: 1.5 } }); });
      expect(pager().props.scrollEnabled).toBe(false);
      expect(scroll().props.bounces).toBe(true);
      await press(one(root, "qa-image-lightbox-zoom-reset"));
      expect(pager().props.scrollEnabled).toBe(true);
      expect(scroll().props.bounces).toBe(false);
      // 缩放比例阈值：<=1.02 仍视为 1x（分页可用），>1.02 视为放大（锁分页）。
      await act(async () => { scroll().props.onScroll({ nativeEvent: { zoomScale: 1.01 } }); });
      expect(pager().props.scrollEnabled).toBe(true);
      expect(scroll().props.bounces).toBe(false);
      await act(async () => { scroll().props.onScroll({ nativeEvent: { zoomScale: 1.03 } }); });
      expect(pager().props.scrollEnabled).toBe(false);
      expect(scroll().props.bounces).toBe(true);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R255-zoom-lock-3 放大态绝对禁止滑切：JS 放大/双击放大与原生捏合 zoomScale>1.01 均立刻锁死外层 pager、四路 onScroll 同步缩放、分页停稳/拖拽事件绝不 onNavigate；缩回 1 或点 100% 重置后自动解锁恢复左右滑切", async () => {
    const nav = vi.fn();
    const r = await renderStructure(h(QaImageLightbox, multiBase({ onNavigate: nav }) as any));
    try {
      const root = r.root;
      const pager = () => one(root, "qa-image-lightbox-pager");
      const scroll = () => one(root, "qa-image-lightbox-scroll");
      const surface = () => one(root, "qa-image-lightbox-surface");
      await act(async () => { pager().props.onLayout({ nativeEvent: { layout: { width: 390, height: 844 } } }); });
      // ① JS 放大（＋）：pager 立刻禁用；放大态下任何分页停稳/拖拽事件都绝不调用 onNavigate。
      expect(pager().props.scrollEnabled).toBe(true);
      await press(one(root, "qa-image-lightbox-zoom-in"));
      expect(one(root, "qa-image-lightbox-zoom-percent").props.children).toBe("125%");
      expect(pager().props.scrollEnabled).toBe(false);
      expect(scroll().props.bounces).toBe(true);
      expect(typeof one(root, "qa-image-lightbox-stage").props.onMoveShouldSetResponderCapture).toBe("function");
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0, y: 0 } } }); });
      await act(async () => { pager().props.onScrollEndDrag({ nativeEvent: { contentOffset: { x: 780, y: 0 }, velocity: { x: 0, y: 0 } } }); });
      await act(async () => { pager().props.onScrollEndDrag({ nativeEvent: { contentOffset: { x: 780, y: 0 }, velocity: { x: 2, y: 0 } } }); });
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 780, y: 0 } } }); });
      expect(nav).not.toHaveBeenCalled();
      // 层 3：点 100% 重置 → 双源归零、内层 ScrollView 重置 key 递增、pager 立刻重新可用且左右滑切恢复。
      await press(one(root, "qa-image-lightbox-zoom-reset"));
      expect(one(root, "qa-image-lightbox-zoom-percent").props.children).toBe("100%");
      expect(pager().props.scrollEnabled).toBe(true);
      expect(scroll().props.bounces).toBe(false);
      expect(one(root, "qa-image-lightbox-stage").props.onMoveShouldSetResponderCapture).toBeUndefined();
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(1);
      expect(nav).toHaveBeenLastCalledWith(-1);
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 780, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(2);
      expect(nav).toHaveBeenLastCalledWith(1);
      // 双击放大（JS 2.5x）：同样锁死；再双击复原为 100% 后解锁。
      await act(async () => { surface().props.onTouchEnd({ nativeEvent: { touches: [], changedTouches: [{ pageX: 200, pageY: 400 }] } }); });
      await act(async () => { surface().props.onTouchEnd({ nativeEvent: { touches: [], changedTouches: [{ pageX: 200, pageY: 400 }] } }); });
      expect(one(root, "qa-image-lightbox-zoom-percent").props.children).toBe("250%");
      expect(pager().props.scrollEnabled).toBe(false);
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(2);
      await act(async () => { surface().props.onTouchEnd({ nativeEvent: { touches: [], changedTouches: [{ pageX: 200, pageY: 400 }] } }); });
      await act(async () => { surface().props.onTouchEnd({ nativeEvent: { touches: [], changedTouches: [{ pageX: 200, pageY: 400 }] } }); });
      expect(one(root, "qa-image-lightbox-zoom-percent").props.children).toBe("100%");
      expect(pager().props.scrollEnabled).toBe(true);
      // ② 原生捏合 onScroll 报告 zoomScale=1.05（>1.01 阈值）：立刻锁死；分页停稳/拖拽绝不 onNavigate；
      // 四路 onScroll* 均绑定同一缩放追踪器。
      for (const name of ["onScroll", "onScrollBeginDrag", "onScrollEndDrag", "onMomentumScrollEnd"]) {
        expect(typeof scroll().props[name], name).toBe("function");
      }
      expect(scroll().props.scrollEventThrottle).toBe(16);
      await act(async () => { scroll().props.onScroll({ nativeEvent: { zoomScale: 1.05 } }); });
      expect(pager().props.scrollEnabled).toBe(false);
      expect(scroll().props.bounces).toBe(true);
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0, y: 0 } } }); });
      await act(async () => { pager().props.onScrollEndDrag({ nativeEvent: { contentOffset: { x: 780, y: 0 }, velocity: { x: 0, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(2);
      await act(async () => { scroll().props.onScrollBeginDrag({ nativeEvent: { zoomScale: 1.5 } }); });
      expect(pager().props.scrollEnabled).toBe(false);
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 780, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(2);
      // ③ a) 原生 onScroll 回到 zoomScale=1（<=1.01 正常大小）：自动解锁并恢复左右滑切。
      await act(async () => { scroll().props.onScrollEndDrag({ nativeEvent: { zoomScale: 1 } }); });
      expect(pager().props.scrollEnabled).toBe(true);
      expect(scroll().props.bounces).toBe(false);
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(3);
      expect(nav).toHaveBeenLastCalledWith(-1);
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 780, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(4);
      expect(nav).toHaveBeenLastCalledWith(1);
      // ③ b) 再次原生放大到 1.05 后点击 100% 复位按钮：同样自动解锁并恢复左/右切图。
      await act(async () => { scroll().props.onScroll({ nativeEvent: { zoomScale: 1.05 } }); });
      expect(pager().props.scrollEnabled).toBe(false);
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(4);
      await press(one(root, "qa-image-lightbox-zoom-reset"));
      expect(pager().props.scrollEnabled).toBe(true);
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(5);
      expect(nav).toHaveBeenLastCalledWith(-1);
      await act(async () => { pager().props.onScrollEndDrag({ nativeEvent: { contentOffset: { x: 780, y: 0 }, velocity: { x: 0, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(6);
      expect(nav).toHaveBeenLastCalledWith(1);
      // 阈值精度：严格 >1.01，1.01 本身仍属正常大小；JS 放大态下点按 ‹/› 显式按钮仍允许（不在此处阻断）。
      await act(async () => { scroll().props.onScroll({ nativeEvent: { zoomScale: 1.01 } }); });
      expect(pager().props.scrollEnabled).toBe(true);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R255-struct-3 手机紧凑多图底栏：prev/next 真实出现、44x44、accessibilityLabel 明确、首尾禁用并可点按切图；宽屏悬浮按钮与单图零侵入保持", async () => {
    const nav = vi.fn();
    const r = await renderStructure(h(QaImageLightbox, multiBase({ onNavigate: nav, totalCount: 3, currentIndex: 1 }) as any));
    try {
      const root = r.root;
      const controls = one(root, "qa-image-lightbox-controls");
      const ids = controls.findAll((n: any) => n.type === "Pressable").map((n: any) => n.props.testID);
      for (const expectedId of ["qa-image-lightbox-prev", "qa-image-lightbox-next", "qa-image-lightbox-zoom-out", "qa-image-lightbox-zoom-reset", "qa-image-lightbox-zoom-in", "qa-image-lightbox-bottom-close"]) {
        expect(ids, `compact 底栏必须包含 ${expectedId}`).toContain(expectedId);
      }
      const prev = one(root, "qa-image-lightbox-prev");
      const next = one(root, "qa-image-lightbox-next");
      expect(prev.props.accessibilityLabel).toBe("上一张");
      expect(next.props.accessibilityLabel).toBe("下一张");
      expect(prev.props.disabled).toBe(false);
      expect(next.props.disabled).toBe(false);
      for (const btn of [prev, next]) {
        const style = flatStyle(btn);
        expect(style.minWidth).toBeGreaterThanOrEqual(44);
        expect(style.minHeight).toBeGreaterThanOrEqual(44);
        expect(style.width).toBeGreaterThanOrEqual(44);
        expect(style.height).toBeGreaterThanOrEqual(44);
      }
      await press(prev);
      expect(nav).toHaveBeenLastCalledWith(-1);
      await press(next);
      expect(nav).toHaveBeenLastCalledWith(1);
      expect(nav).toHaveBeenCalledTimes(2);

      // 首张：prev 禁用灰显（opacity<1），next 可用；直接触发 onPress 也不越界。
      await update(r, multiBase({ onNavigate: nav, totalCount: 3, currentIndex: 0 }));
      const prevFirst = one(r.root, "qa-image-lightbox-prev");
      const nextFirst = one(r.root, "qa-image-lightbox-next");
      expect(prevFirst.props.disabled).toBe(true);
      expect(nextFirst.props.disabled).toBe(false);
      expect(Number(flatStyle(prevFirst).opacity)).toBeLessThan(1);
      await act(async () => { prevFirst.props.onPress?.(); });
      expect(nav).toHaveBeenCalledTimes(2);

      // 末张：next 禁用灰显，prev 可用；直接触发 onPress 也不越界。
      await update(r, multiBase({ onNavigate: nav, totalCount: 3, currentIndex: 2 }));
      const prevLast = one(r.root, "qa-image-lightbox-prev");
      const nextLast = one(r.root, "qa-image-lightbox-next");
      expect(nextLast.props.disabled).toBe(true);
      expect(prevLast.props.disabled).toBe(false);
      expect(Number(flatStyle(nextLast).opacity)).toBeLessThan(1);
      await act(async () => { nextLast.props.onPress?.(); });
      expect(nav).toHaveBeenCalledTimes(2);
      await press(one(r.root, "qa-image-lightbox-prev"));
      expect(nav).toHaveBeenLastCalledWith(-1);
      expect(nav).toHaveBeenCalledTimes(3);

      // 装载/失败态同样保留紧凑切图按钮。
      await update(r, multiBase({ onNavigate: nav, totalCount: 3, currentIndex: 1, uri: "", loading: true }));
      expect(byTestID(r.root, "qa-image-lightbox-prev").length).toBeGreaterThanOrEqual(1);
      expect(byTestID(r.root, "qa-image-lightbox-next").length).toBeGreaterThanOrEqual(1);
      await update(r, multiBase({ onNavigate: nav, totalCount: 3, currentIndex: 1, uri: "", errorMessage: "图片不可访问" }));
      expect(byTestID(r.root, "qa-image-lightbox-prev").length).toBeGreaterThanOrEqual(1);
      expect(byTestID(r.root, "qa-image-lightbox-next").length).toBeGreaterThanOrEqual(1);

      // Web/Android compact 多图同样出现底栏切图按钮；Web 不出现原生底部关闭。
      for (const platform of ["web", "android"]) {
        const compact = await renderStructure(h(QaImageLightbox, multiBase({ platform, compact: true, totalCount: 3, currentIndex: 1, onNavigate: nav, uri: URI_A }) as any));
        try {
          expect(byTestID(compact.root, "qa-image-lightbox-prev").length, `${platform} compact prev`).toBeGreaterThanOrEqual(1);
          expect(byTestID(compact.root, "qa-image-lightbox-next").length, `${platform} compact next`).toBeGreaterThanOrEqual(1);
          if (platform === "web") expect(byTestID(compact.root, "qa-image-lightbox-bottom-close")).toHaveLength(0);
          assertCleanStructure(compact.toJSON());
        } finally { await unmountStructure(compact); }
      }

      // 宽屏（!compact）：仍保留左右悬浮按钮，底栏保持 zoom 三键（原生常规无底部关闭）。
      const wide = await renderStructure(h(QaImageLightbox, multiBase({ platform: "web", compact: false, totalCount: 3, currentIndex: 1, onNavigate: nav }) as any));
      try {
        const widePrev = one(wide.root, "qa-image-lightbox-prev");
        const wideNext = one(wide.root, "qa-image-lightbox-next");
        expect(flatStyle(widePrev).position).toBe("absolute");
        expect(flatStyle(wideNext).position).toBe("absolute");
        expect(one(wide.root, "qa-image-lightbox-controls").findAll((n: any) => n.type === "Pressable").map((n: any) => n.props.testID)).toEqual([
          "qa-image-lightbox-zoom-out", "qa-image-lightbox-zoom-reset", "qa-image-lightbox-zoom-in",
        ]);
        assertCleanStructure(wide.toJSON());
      } finally { await unmountStructure(wide); }

      // 单图 compact 零侵入：不出现 prev/next。
      const single = await renderStructure(h(QaImageLightbox, multiBase({ platform: "ios", compact: true, totalCount: undefined, currentIndex: undefined, onNavigate: undefined, uri: URI_A }) as any));
      try {
        expect(byTestID(single.root, "qa-image-lightbox-prev")).toHaveLength(0);
        expect(byTestID(single.root, "qa-image-lightbox-next")).toHaveLength(0);
        assertCleanStructure(single.toJSON());
      } finally { await unmountStructure(single); }
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R255-struct-4 buildQaTopicsGallerySlides：按问答页可见话题顺序汇总全部已加载图片，同话题按轮次/块旧→新，跨话题 initialKey 精确定位", () => {
    const buildTopics = (GalleryModule as any).buildQaTopicsGallerySlides;
    expect(typeof buildTopics, "qa-gallery-lightbox.tsx 必须导出 buildQaTopicsGallerySlides").toBe("function");

    const img = (alt: string, role: "assistant" | "user" = "assistant", fileName?: string) => ({
      kind: "image", role, imgRef: `i-${alt}`, alt, ...(fileName ? { fileName } : {}),
    });
    const round = (turnId: string, blocks: any[]) => ({ turnId, producedAt: 1, roundSeq: 1, blocks });
    const roundsByTopic: Record<string, { rounds: any[] }> = {
      // 可见顺序 entries=[qa-2, qa-1, qa-3, qa-1]：qa-2 的图先于 qa-1 的图（不按编号/seq 重排）。
      "qa-2": { rounds: [
        round("t2-old", [{ kind: "text", role: "assistant", text: "x" }, img("B 旧图"), { kind: "user_action", role: "user", action: "a", actionLabel: "b", selectedIds: [], selectedLabels: [] }]),
        round("t2-new", [img("B 新图（我的）", "user", "mine.png")]),
      ] },
      "qa-1": { rounds: [
        round("t1-old", [img("A 旧图")]),
        round("t1-new", [img("A 中图"), { kind: "text", role: "assistant", text: "y" }, img("A 新图", "assistant", "a-new.png")]),
      ] },
      "qa-3": { rounds: [] },
      // 未列入可见 entries 的话题即使已加载也不得混入。
      "qa-9": { rounds: [round("t9", [img("不应出现")])] },
    };
    const entries = [{ topicId: "qa-2" }, { topicId: "qa-1" }, { topicId: "qa-0-missing" }, { topicId: "qa-3" }, { topicId: "qa-1" }];
    const slides = buildTopics(entries, roundsByTopic, "agent-r255");
    expect(slides.map((s: any) => s.alt)).toEqual(["B 旧图", "B 新图（我的）", "A 旧图", "A 中图", "A 新图"]);
    expect(slides.map((s: any) => s.topicId)).toEqual(["qa-2", "qa-2", "qa-1", "qa-1", "qa-1"]);
    expect(slides.map((s: any) => s.turnId)).toEqual(["t2-old", "t2-new", "t1-old", "t1-new", "t1-new"]);
    expect(slides.map((s: any) => s.blockIndex)).toEqual([1, 0, 0, 0, 2]);
    expect(slides.map((s: any) => s.sourceHint)).toEqual(["AI 附图", "我的图片", "AI 附图", "AI 附图", "AI 附图"]);
    expect(slides.map((s: any) => s.agentId)).toEqual(Array(5).fill("agent-r255"));
    expect(slides.map((s: any) => s.key)).toEqual([
      qaImageCacheKeyOf("agent-r255", "qa-2", "t2-old", 1, 0),
      qaImageCacheKeyOf("agent-r255", "qa-2", "t2-new", 0, 0),
      qaImageCacheKeyOf("agent-r255", "qa-1", "t1-old", 0, 0),
      qaImageCacheKeyOf("agent-r255", "qa-1", "t1-new", 0, 0),
      qaImageCacheKeyOf("agent-r255", "qa-1", "t1-new", 2, 0),
    ]);
    expect(slides[4].fileName).toBe("a-new.png");
    expect(slides[1].fileName).toBe("mine.png");
    // 从任意话题点开的 initialKey 都能在跨话题队列中精确定位。
    expect(slides.findIndex((s: any) => s.key === qaImageCacheKeyOf("agent-r255", "qa-1", "t1-new", 2, 0))).toBe(4);
    expect(slides.findIndex((s: any) => s.key === qaImageCacheKeyOf("agent-r255", "qa-2", "t2-new", 0, 0))).toBe(1);

    // 防御：空/畸形输入返回空队列，不抛错。
    expect(buildTopics(null, roundsByTopic, "a")).toEqual([]);
    expect(buildTopics(entries, null, "a")).toEqual([]);
    expect(buildTopics([], roundsByTopic, "a")).toEqual([]);
    expect(buildTopics([{ topicId: "qa-2" }], { "qa-2": { rounds: null } }, "a")).toEqual([]);
    expect(buildTopics([null, {}, { topicId: 7 }, { topicId: "qa-3" }], roundsByTopic, "a")).toEqual([]);
    // 不读取原型链上的同名话题。
    expect(buildTopics([{ topicId: "__proto__" }], roundsByTopic, "a")).toEqual([]);
    // 既有单话题构造器保持兼容（qa-focus.tsx legacy 仍使用）。
    const singleTopic = (GalleryModule as any).buildQaGallerySlides(roundsByTopic["qa-1"]!.rounds, "agent-r255", "qa-1");
    expect(singleTopic.map((s: any) => s.alt)).toEqual(["A 旧图", "A 中图", "A 新图"]);
  });
});
