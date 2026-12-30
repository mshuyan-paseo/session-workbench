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

/**
 * R255 r2（同批 sw-0.9.8 追加）：真机 iPhone 体验收口
 *  - 原生多图：外层水平分页 ScrollView（qa-image-lightbox-pager, horizontal/pagingEnabled）三槽 [prev|current|next]，
 *    相邻槽显示 prevUri/nextUri（未加载完显示轻量「加载中…」占位），onMomentumScrollEnd 左/右页触发 onNavigate(-1/+1)；
 *    初始 contentOffset 落在当前中心页，页宽按实测 onLayout（兜底 useWindowDimensions）绝不错位；
 *  - 缩放互锁：外层 pager scrollEnabled={!zoomedNow}；内层中心缩放 ScrollView 保留 1..4/bouncesZoom/pinch 与 onScroll 同步原生 zoomScale，
 *    一旦放大（按钮/双击 JS zoom 或原生捏合 zoomScale>1.02）外层立即锁分页，重置后恢复；
 *  - Web/桌面多图：三槽并排轨道 [prev|current|next]（track），拖动时相邻图随 swipeOffsetX 1:1 跟手进入，
 *    松手达阈值在无 rAF 的测试替身中同步落定，真实浏览器由 rAF 220ms cubic-bezier 动画后提交。
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "rgba(26, 26, 30, 0.063)",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { sm: 12, base: 14, lg: 16 },
} as any;
const URI_A = "blob:https://paseo.local/r255r2-a";
const URI_B = "blob:https://paseo.local/r255r2-b";
const URI_PREV = "blob:https://paseo.local/r255r2-prev";
const URI_NEXT = "blob:https://paseo.local/r255r2-next";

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
  uri: URI_A, alt: "当前图", fileName: "current.png", theme, compact: true, platform: "ios",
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

beforeEach(() => {
  pinMock.mockClear();
  unpinMock.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("R255 r2 原生分页器与 Web 三槽连滑轨道", () => {
  test("R255-r2-pager-1 原生多图水平分页器：horizontal/pagingEnabled/初始中心页 contentOffset、三槽相邻图 URI/alt 展示、onMomentumScrollEnd 左右页触发 onNavigate(-1/+1) 并复位新中心页", async () => {
    const nav = vi.fn();
    const r = await renderStructure(h(QaImageLightbox, multiBase({ onNavigate: nav }) as any));
    try {
      const root = r.root;
      const pager = () => one(root, "qa-image-lightbox-pager");
      expect(pager().type).toBe("ScrollView");
      expect(pager().props.horizontal).toBe(true);
      expect(pager().props.pagingEnabled).toBe(true);
      expect(pager().props.directionalLockEnabled).toBe(true);
      expect(pager().props.bounces).toBe(true);
      expect(pager().props.showsHorizontalScrollIndicator).toBe(false);
      expect(pager().props.scrollEnabled).toBe(true);
      expect(typeof pager().props.onMomentumScrollEnd).toBe("function");
      expect(typeof pager().props.onScrollEndDrag).toBe("function");
      // 实测页宽（390）优先于窗口兜底；三槽按存在性排成连续页 [prev, current, next]，初始中心页 index=1。
      await act(async () => { pager().props.onLayout(layoutEvent(390, 844)); });
      expect(pager().props.contentOffset).toEqual({ x: 390, y: 0 });
      expect(byTestID(root, "qa-image-lightbox-slot-prev")).toHaveLength(1);
      expect(byTestID(root, "qa-image-lightbox-slot-current")).toHaveLength(1);
      expect(byTestID(root, "qa-image-lightbox-slot-next")).toHaveLength(1);
      expect(flatStyle(one(root, "qa-image-lightbox-slot-prev")).width).toBe(390);
      expect(flatStyle(one(root, "qa-image-lightbox-slot-current")).width).toBe(390);
      expect(flatStyle(one(root, "qa-image-lightbox-slot-next")).width).toBe(390);
      // rn-mock 无 RN Image 时相邻槽优雅降级为 alt 文本，仍可验证相邻 URI/alt 已透传槽位。
      expect(textOf(one(root, "qa-image-lightbox-slot-prev"))).toContain("上一图");
      expect(textOf(one(root, "qa-image-lightbox-slot-next"))).toContain("下一图");

      // 原生弹簧翻到左页（上一张）：onNavigate(-1)。
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(1);
      expect(nav).toHaveBeenLastCalledWith(-1);

      // 父级切到 currentIndex=2（末张）：页集变为 [prev, current]，中心页仍为 1，contentOffset 复位 390。
      await actFlush(24);
      await update(r, multiBase({ onNavigate: nav, currentIndex: 2, uri: URI_B, alt: "末图", nextUri: null, nextAlt: undefined }));
      expect(pager().props.contentOffset).toEqual({ x: 390, y: 0 });
      expect(byTestID(root, "qa-image-lightbox-slot-next")).toHaveLength(0);
      expect(byTestID(root, "qa-image-lightbox-slot-prev")).toHaveLength(1);
      // 复位到中心页的落定事件不得二次切图（delta=0）；滑到右页（下一张）才 +1。
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 390, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(1);
      await update(r, multiBase({ onNavigate: nav, currentIndex: 1, uri: URI_A, alt: "当前图", nextUri: URI_NEXT }));
      expect(pager().props.contentOffset).toEqual({ x: 390, y: 0 });
      await act(async () => { pager().props.onScrollEndDrag({ nativeEvent: { contentOffset: { x: 780, y: 0 }, velocity: { x: 0, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(2);
      expect(nav).toHaveBeenLastCalledWith(1);

      // 首张：页集 [current, next]，中心页 index=0，contentOffset x=0；向上一张页不存在不调用。
      await update(r, multiBase({ onNavigate: nav, currentIndex: 0, uri: URI_A, alt: "首图", prevUri: null, prevAlt: undefined, nextUri: URI_NEXT, nextAlt: "下一图" }));
      expect(pager().props.contentOffset).toEqual({ x: 0, y: 0 });
      expect(byTestID(root, "qa-image-lightbox-slot-prev")).toHaveLength(0);
      expect(byTestID(root, "qa-image-lightbox-slot-next")).toHaveLength(1);
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: -200, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(2);
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 390, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(3);
      expect(nav).toHaveBeenLastCalledWith(1);

      // 有惯性速度的 onScrollEndDrag 不提前提交（等 onMomentumScrollEnd 停稳）；无惯性时才兼容提交。
      await update(r, multiBase({ onNavigate: nav, currentIndex: 1, uri: URI_B, alt: "中图", nextUri: URI_NEXT }));
      await actFlush(16);
      await act(async () => { pager().props.onScrollEndDrag({ nativeEvent: { contentOffset: { x: 780, y: 0 }, velocity: { x: 1.8, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(3);
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 780, y: 0 } } }); });
      expect(nav).toHaveBeenCalledTimes(4);
      expect(nav).toHaveBeenLastCalledWith(1);

      // 无 scrollTo 的测试替身：底栏/悬浮按钮直接同步提交 onNavigate，不悬空等待动画。
      await update(r, multiBase({ onNavigate: nav, currentIndex: 1, uri: URI_A, alt: "当前图", nextUri: URI_NEXT }));
      await press(one(root, "qa-image-lightbox-next"));
      expect(nav).toHaveBeenLastCalledWith(1);
      expect(nav).toHaveBeenCalledTimes(5);
      await press(one(root, "qa-image-lightbox-prev"));
      expect(nav).toHaveBeenLastCalledWith(-1);
      expect(nav).toHaveBeenCalledTimes(6);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R255-r2-pager-2 相邻槽未加载占位 + 原生缩放与分页互锁：内层保留 1..4 捏合/onScroll，放大后外层 pager scrollEnabled=false，重置恢复", async () => {
    const nav = vi.fn();
    const r = await renderStructure(h(QaImageLightbox, multiBase({ onNavigate: nav, prevUri: null, nextUri: null, compact: true }) as any));
    try {
      const root = r.root;
      const pager = () => one(root, "qa-image-lightbox-pager");
      const scroll = () => one(root, "qa-image-lightbox-scroll");
      // 相邻槽存在但 URI 未就绪：显示干净轻量「加载中…」占位，不渲染错误/空 uri 图片，不触发 pin。
      expect(byTestID(root, "qa-image-lightbox-slot-prev")).toHaveLength(1);
      expect(byTestID(root, "qa-image-lightbox-slot-next")).toHaveLength(1);
      expect(byTestID(root, "qa-image-lightbox-slot-loading-prev")).toHaveLength(1);
      expect(byTestID(root, "qa-image-lightbox-slot-loading-next")).toHaveLength(1);
      expect(textOf(one(root, "qa-image-lightbox-slot-loading-prev"))).toBe("加载中…");
      expect(textOf(one(root, "qa-image-lightbox-slot-loading-next"))).toBe("加载中…");
      expect(byTestID(root, "qa-image-lightbox-error")).toHaveLength(0);
      expect(pinMock).toHaveBeenCalledTimes(1);
      expect(pinMock).toHaveBeenCalledWith(URI_A);

      // 中心页内层缩放 ScrollView：1x 保持 R249/R255 属性；原生 1x 多图舞台不再挂 responder capture（水平手势归外层原生分页）。
      expect(scroll().type).toBe("ScrollView");
      expect(scroll().props.minimumZoomScale).toBe(1);
      expect(scroll().props.maximumZoomScale).toBe(4);
      expect(scroll().props.pinchGestureEnabled).toBe(true);
      expect(scroll().props.bouncesZoom).toBe(true);
      expect(scroll().props.bounces).toBe(false);
      expect(scroll().props.alwaysBounceHorizontal).toBe(false);
      expect(scroll().props.alwaysBounceVertical).toBe(false);
      expect(typeof scroll().props.onScroll).toBe("function");
      expect(scroll().props.scrollEventThrottle).toBe(16);
      expect(one(root, "qa-image-lightbox-stage").props.onStartShouldSetResponderCapture).toBeUndefined();
      expect(pager().props.scrollEnabled).toBe(true);

      // 原生捏合 onScroll 报告 zoomScale=2：立即锁外层分页，内层 bounces 恢复；非法值忽略不覆盖。
      await act(async () => { scroll().props.onScroll({ nativeEvent: { zoomScale: 2 } }); });
      expect(pager().props.scrollEnabled).toBe(false);
      expect(scroll().props.bounces).toBe(true);
      for (const bad of [NaN, 0, -1, Infinity, "2", null, undefined]) {
        await act(async () => { scroll().props.onScroll({ nativeEvent: { zoomScale: bad } }); });
        expect(pager().props.scrollEnabled).toBe(false);
      }
      // 放大态下原生分页事件即使误达也不提交切图。
      await act(async () => { pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0, y: 0 } } }); });
      expect(nav).not.toHaveBeenCalled();
      // 重置缩放：外层分页解锁、内层 bounces 回 false。
      await press(one(root, "qa-image-lightbox-zoom-reset"));
      expect(pager().props.scrollEnabled).toBe(true);
      expect(scroll().props.bounces).toBe(false);

      // JS 放大（＋按钮）同样锁外层分页；重置后恢复；此时舞台放大拖拽 capture 重新可用（R177/R191 平移不回归）。
      await press(one(root, "qa-image-lightbox-zoom-in"));
      expect(pager().props.scrollEnabled).toBe(false);
      expect(scroll().props.bounces).toBe(true);
      await press(one(root, "qa-image-lightbox-zoom-reset"));
      expect(pager().props.scrollEnabled).toBe(true);
      expect(scroll().props.bounces).toBe(false);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R255-r2-web-track-1 Web/桌面三槽并排轨道：overflow hidden 视口、prev/current/next 槽位与相邻图、1:1 跟手 translateX、松手达阈值切下一张并复位、小位移回弹归位、按钮/键盘保留", async () => {
    const nav = vi.fn();
    const r = await renderStructure(h(QaImageLightbox, multiBase({
      platform: "web", compact: false, layout: { compact: false, platform: "web" }, totalCount: 3, currentIndex: 1, onNavigate: nav,
    }) as any));
    try {
      const root = r.root;
      expect(byTestID(root, "qa-image-lightbox-pager")).toHaveLength(0);
      const stage = () => one(root, "qa-image-lightbox-stage");
      const track = () => one(root, "qa-image-lightbox-track");
      expect(flatStyle(stage()).overflow).toBe("hidden");
      expect(flatStyle(track()).flexDirection).toBe("row");
      expect(byTestID(root, "qa-image-lightbox-slot-prev")).toHaveLength(1);
      expect(byTestID(root, "qa-image-lightbox-slot-current")).toHaveLength(1);
      expect(byTestID(root, "qa-image-lightbox-slot-next")).toHaveLength(1);
      expect(textOf(one(root, "qa-image-lightbox-slot-prev"))).toContain("上一图");
      expect(textOf(one(root, "qa-image-lightbox-slot-next"))).toContain("下一图");
      // 实测舞台宽 1000：轨道宽 3000，静止位于中心页 translateX=-1000。
      await act(async () => { stage().props.onLayout(layoutEvent(1000, 600)); });
      const slotWidth = () => flatStyle(one(root, "qa-image-lightbox-slot-current")).width;
      expect(slotWidth()).toBe(1000);
      expect(flatStyle(track()).width).toBe(3000);
      expect(flatTransform(flatStyle(track())).translateX).toBe(-1000);
      expect(flatStyle(track()).transform).toEqual([{ translateX: -1000 }]);

      // 左拖 80px：相邻下一图与当前图 1:1 跟手（translateX=-1080），当前 surface 不再承担横滑位移。
      await act(async () => {
        stage().props.onStartShouldSetResponderCapture(responderEvent(400, 300));
        expect(stage().props.onMoveShouldSetResponderCapture(responderEvent(320, 302))).toBe(true);
        stage().props.onResponderGrant(responderEvent(320, 302));
        stage().props.onResponderMove(responderEvent(320, 302));
      });
      expect(flatTransform(flatStyle(track())).translateX).toBe(-1080);
      // 松手 dx=-80 >=48：无 rAF 测试替身立即滑到目标偏移 -1000（完整滑过一页）并提交 +1。
      await act(async () => { stage().props.onResponderRelease(responderEvent(320, 302)); });
      expect(nav).toHaveBeenCalledTimes(1);
      expect(nav).toHaveBeenLastCalledWith(1);
      expect(flatTransform(flatStyle(track())).translateX).toBe(-2000);
      expect(flatTransform(flatStyle(one(root, "qa-image-lightbox-surface")))).toEqual({ translateX: 0, translateY: 0, scale: 1 });

      // 父级切到新当前页后 resetKey 复位轨道 offset；小位移 dx=-30 松手未达阈值回弹原位不切图。
      await update(r, multiBase({
        platform: "web", compact: false, layout: { compact: false, platform: "web" }, totalCount: 3, currentIndex: 1, uri: URI_B, alt: "新当前", onNavigate: nav,
      }));
      expect(flatTransform(flatStyle(track())).translateX).toBe(-1000);
      await act(async () => {
        stage().props.onStartShouldSetResponderCapture(responderEvent(400, 300));
        expect(stage().props.onMoveShouldSetResponderCapture(responderEvent(388, 300))).toBe(true);
        stage().props.onResponderGrant(responderEvent(388, 300));
        stage().props.onResponderMove(responderEvent(370, 300));
      });
      expect(flatTransform(flatStyle(track())).translateX).toBe(-1030);
      await act(async () => { stage().props.onResponderRelease(responderEvent(370, 300)); });
      expect(nav).toHaveBeenCalledTimes(1);
      expect(flatTransform(flatStyle(track())).translateX).toBe(-1000);

      // 右拖 dx=+80 滑向上一页：目标 +1000 → translateX=0（完整显示上一图）并提交 -1；Node 替身同步。
      await act(async () => {
        stage().props.onStartShouldSetResponderCapture(responderEvent(200, 300));
        expect(stage().props.onMoveShouldSetResponderCapture(responderEvent(212, 300))).toBe(true);
        stage().props.onResponderGrant(responderEvent(212, 300));
        stage().props.onResponderMove(responderEvent(280, 300));
      });
      expect(flatTransform(flatStyle(track())).translateX).toBe(-920);
      await act(async () => { stage().props.onResponderRelease(responderEvent(280, 300)); });
      expect(nav).toHaveBeenCalledTimes(2);
      expect(nav).toHaveBeenLastCalledWith(-1);
      expect(flatTransform(flatStyle(track())).translateX).toBe(0);

      // 父级切到首张：仍渲染三槽轨道（prev 空槽不显示加载占位），键盘/悬浮按钮链路保持。
      await update(r, multiBase({
        platform: "web", compact: false, layout: { compact: false, platform: "web" }, totalCount: 3, currentIndex: 0, uri: URI_A, alt: "首图", prevUri: null, prevAlt: undefined, onNavigate: nav,
      }));
      expect(byTestID(root, "qa-image-lightbox-slot-prev")).toHaveLength(1);
      expect(byTestID(root, "qa-image-lightbox-slot-current")).toHaveLength(1);
      expect(byTestID(root, "qa-image-lightbox-slot-next")).toHaveLength(1);
      expect(byTestID(root, "qa-image-lightbox-slot-loading-prev")).toHaveLength(0);
      expect(flatTransform(flatStyle(track())).translateX).toBe(-1000);
      await act(async () => { one(root, "qa-image-lightbox").props.onKeyDown({ key: "ArrowRight", preventDefault: vi.fn() }); });
      expect(nav).toHaveBeenLastCalledWith(1);
      expect(nav).toHaveBeenCalledTimes(3);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });
});
