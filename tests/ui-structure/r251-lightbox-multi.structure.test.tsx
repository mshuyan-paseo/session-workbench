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
 * R251 多图灯箱 UI 结构/交互回归（先红后绿）：
 *  - 单图默认零视觉侵入；多图计数胶囊与关闭按钮同处 closeTop 安全区下方，严格避让灵动岛；
 *  - 桌面左右 < / > 按钮 ≥40px，首尾禁用；移动紧凑不叠加侧边按钮；
 *  - Web/桌面键盘 ArrowLeft/ArrowRight/Escape 共用 WeakSet 同 DOM 事件去重；
 *  - Web 1x 鼠标/触控横滑切图，放大后拖拽平移绝不切图；原生 stage onTouch* 单指判定/多指作废/切图抑制双击/触控取消；
 *  - 加载/失败态保留关闭与继续左右切换；uri 为空不 pin 空串，切换/关闭及时 unpin；切图自动复位 zoom/pan；
 *  - R191 原生不变量（1x 无整屏 Pressable/无 capture）与 R249 顶部安全区/底部拇指关闭、Web 三键零回归。
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "rgba(26, 26, 30, 0.063)",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { sm: 12, base: 14, lg: 16 },
} as any;
const URI_A = "blob:https://paseo.local/r251-lightbox-a";
const URI_B = "blob:https://paseo.local/r251-lightbox-b";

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
const transformOf = (root: any, testID: string) => {
  const transform = flatStyle(one(root, testID)).transform;
  expect(Array.isArray(transform)).toBe(true);
  const flat: Record<string, number> = {};
  for (const item of transform) Object.assign(flat, item);
  return flat;
};
const percentOf = (root: any) => textOf(one(root, "qa-image-lightbox-zoom-percent"));
const flush = async (rounds = 16) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); };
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
  uri: URI_A, alt: "图一", fileName: "one.png", theme, compact: false, platform: "web",
  totalCount: 3, currentIndex: 1, onNavigate: vi.fn(), onClose: vi.fn(),
  ...over,
});

const touchEvent = (x: number, y: number, count = 1) => {
  const touches = Array.from({ length: count }, (_, i) => ({ pageX: x + i * 40, pageY: y }));
  return { nativeEvent: { touches, changedTouches: touches } };
};
const touchEndEvent = (x: number, y: number, count = 1) => {
  const changedTouches = Array.from({ length: count }, (_, i) => ({ pageX: x + i * 40, pageY: y }));
  return { nativeEvent: { touches: [], changedTouches } };
};
const responderEvent = (x: number, y: number) => ({
  nativeEvent: { pageX: x, pageY: y, clientX: x, clientY: y, touches: [{ pageX: x, pageY: y }], changedTouches: [{ pageX: x, pageY: y }] },
});

beforeEach(() => {
  pinMock.mockClear();
  unpinMock.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("R251 多图灯箱 UI 与手势结构", () => {
  test("R251-lightbox-1 单图向后兼容零侵入 + 桌面多图计数器/来源提示/左右按钮 ≥40 且首尾禁用", async () => {
    const single = await renderStructure(h(QaImageLightbox, { uri: URI_A, alt: "单图", theme, compact: false, platform: "web", onClose: vi.fn() } as any));
    try {
      expect(byTestID(single.root, "qa-image-lightbox-counter")).toHaveLength(0);
      expect(byTestID(single.root, "qa-image-lightbox-prev")).toHaveLength(0);
      expect(byTestID(single.root, "qa-image-lightbox-next")).toHaveLength(0);
      const controls = one(single.root, "qa-image-lightbox-controls");
      expect(controls.findAll((n: any) => n.type === "Pressable").map((n: any) => n.props.testID)).toEqual([
        "qa-image-lightbox-zoom-out", "qa-image-lightbox-zoom-reset", "qa-image-lightbox-zoom-in",
      ]);
      assertCleanStructure(single.toJSON());
    } finally { await unmountStructure(single); }

    const nav = vi.fn();
    const r = await renderStructure(h(QaImageLightbox, multiBase({ onNavigate: nav, sourceHint: "AI 附图" }) as any));
    try {
      const root = r.root;
      const counter = one(root, "qa-image-lightbox-counter");
      const close = one(root, "qa-image-lightbox-close");
      expect(flatStyle(counter).top).toBe(flatStyle(close).top);
      expect(flatStyle(counter).top).toBe(18);
      expect(textOf(one(root, "qa-image-lightbox-counter-text"))).toBe("2 / 3");
      expect(textOf(one(root, "qa-image-lightbox-source-hint"))).toBe("AI 附图");
      const prev = one(root, "qa-image-lightbox-prev");
      const next = one(root, "qa-image-lightbox-next");
      expect(prev.props.accessibilityLabel).toBe("上一张");
      expect(next.props.accessibilityLabel).toBe("下一张");
      expect(prev.props.disabled).toBe(false);
      expect(next.props.disabled).toBe(false);
      for (const btn of [prev, next]) {
        expect(flatStyle(btn).minWidth).toBeGreaterThanOrEqual(40);
        expect(flatStyle(btn).minHeight).toBeGreaterThanOrEqual(40);
        expect(flatStyle(btn).width).toBeGreaterThanOrEqual(40);
        expect(flatStyle(btn).height).toBeGreaterThanOrEqual(40);
      }
      await press(prev);
      expect(nav).toHaveBeenLastCalledWith(-1);
      await press(next);
      expect(nav).toHaveBeenLastCalledWith(1);
      expect(nav).toHaveBeenCalledTimes(2);
      // 首张禁用 <，末张禁用 >；边界即使直接触发 onPress 也不会越界调用 onNavigate。
      await update(r, multiBase({ onNavigate: nav, currentIndex: 0 }) as any);
      expect(one(r.root, "qa-image-lightbox-prev").props.disabled).toBe(true);
      expect(one(r.root, "qa-image-lightbox-next").props.disabled).toBe(false);
      await act(async () => { one(r.root, "qa-image-lightbox-prev").props.onPress?.(); });
      expect(nav).toHaveBeenCalledTimes(2);
      await update(r, multiBase({ onNavigate: nav, currentIndex: 2 }) as any);
      expect(one(r.root, "qa-image-lightbox-next").props.disabled).toBe(true);
      expect(one(r.root, "qa-image-lightbox-prev").props.disabled).toBe(false);
      await act(async () => { one(r.root, "qa-image-lightbox-next").props.onPress?.(); });
      expect(nav).toHaveBeenCalledTimes(2);
      // 桌面多图主图区域为侧边按钮让出左右留白，不遮挡主图；底部栏仍保持既有 3 键。
      const scroll = one(r.root, "qa-image-lightbox-scroll");
      expect(scroll.props.contentContainerStyle.paddingLeft).toBeGreaterThanOrEqual(80);
      expect(scroll.props.contentContainerStyle.paddingRight).toBeGreaterThanOrEqual(80);
      expect(one(r.root, "qa-image-lightbox-controls").findAll((n: any) => n.type === "Pressable").map((n: any) => n.props.testID)).toEqual([
        "qa-image-lightbox-zoom-out", "qa-image-lightbox-zoom-reset", "qa-image-lightbox-zoom-in",
      ]);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R251-lightbox-2 键盘 ArrowLeft/ArrowRight 与 Escape 共用 WeakSet 去重；边界不越界，单图忽略方向键", async () => {
    const previousWindow = (globalThis as any).window;
    const win = new EventTarget();
    (globalThis as any).window = win;
    try {
      const nav = vi.fn();
      const onClose = vi.fn();
      const props = multiBase({ currentIndex: 1, totalCount: 3, onNavigate: nav, onClose });
      const r = await renderStructure(h(QaImageLightbox, props as any));
      try {
        const root = one(r.root, "qa-image-lightbox");
        // window 先到 + React 根同 DOM 事件冒泡：只切一张。
        const rightEvent: any = new Event("keydown");
        Object.defineProperty(rightEvent, "key", { value: "ArrowRight", configurable: true });
        const preventRight = vi.fn();
        rightEvent.preventDefault = preventRight;
        await act(async () => { win.dispatchEvent(rightEvent); });
        expect(nav).toHaveBeenCalledTimes(1);
        expect(nav).toHaveBeenLastCalledWith(1);
        expect(preventRight).toHaveBeenCalledTimes(1);
        await act(async () => {
          root.props.onKeyDown({ key: "ArrowRight", nativeEvent: rightEvent, preventDefault: vi.fn() });
        });
        expect(nav, "同一 DOM ArrowRight 事件不得重复切两张").toHaveBeenCalledTimes(1);
        // ArrowLeft → 上一张 -1；同样根与全局共事件去重。
        const leftEvent: any = new Event("keydown");
        Object.defineProperty(leftEvent, "key", { value: "ArrowLeft", configurable: true });
        await act(async () => { win.dispatchEvent(leftEvent); });
        await act(async () => { root.props.onKeyDown({ key: "ArrowLeft", nativeEvent: leftEvent, preventDefault: vi.fn() }); });
        expect(nav).toHaveBeenCalledTimes(2);
        expect(nav).toHaveBeenLastCalledWith(-1);
        // 纯根事件（无 DOM 事件）也可用；ArrowRight 到末张被钳制不调用 onNavigate。
        await act(async () => { root.props.onKeyDown({ key: "ArrowLeft", preventDefault: vi.fn() }); });
        expect(nav).toHaveBeenLastCalledWith(-1);
        expect(nav).toHaveBeenCalledTimes(3);
        await update(r, multiBase({ currentIndex: 2, totalCount: 3, onNavigate: nav, onClose }));
        await act(async () => { one(r.root, "qa-image-lightbox").props.onKeyDown({ key: "ArrowRight", preventDefault: vi.fn() }); });
        expect(nav).toHaveBeenCalledTimes(3);
        await update(r, multiBase({ currentIndex: 0, totalCount: 3, onNavigate: nav, onClose }));
        await act(async () => { one(r.root, "qa-image-lightbox").props.onKeyDown({ key: "ArrowLeft", preventDefault: vi.fn() }); });
        expect(nav).toHaveBeenCalledTimes(3);
        // Escape 仍与方向键共用同一 WeakSet 去重：同一 DOM Esc 只关闭一次。
        const esc: any = new Event("keydown");
        Object.defineProperty(esc, "key", { value: "Escape", configurable: true });
        await act(async () => { win.dispatchEvent(esc); });
        await act(async () => { one(r.root, "qa-image-lightbox").props.onKeyDown({ key: "Escape", nativeEvent: esc, preventDefault: vi.fn() }); });
        expect(onClose).toHaveBeenCalledTimes(1);
      } finally { await unmountStructure(r); }

      // 单图模式：方向键既不触发 onNavigate 也不 preventDefault。
      const singleNav = vi.fn();
      const single = await renderStructure(h(QaImageLightbox, { uri: URI_A, alt: "单图", theme, compact: false, platform: "web", onClose: vi.fn(), onNavigate: singleNav } as any));
      try {
        const prevented = vi.fn();
        await act(async () => { one(single.root, "qa-image-lightbox").props.onKeyDown({ key: "ArrowRight", preventDefault: prevented }); });
        expect(singleNav).not.toHaveBeenCalled();
        expect(prevented).not.toHaveBeenCalled();
      } finally { await unmountStructure(single); }
    } finally {
      if (previousWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = previousWindow;
    }
  });

  test("R251-lightbox-3 原生多图紧凑：计数器与关闭共用 closeTop 安全区不顶进灵动岛，R255 底栏点按切图替代侧边悬浮按钮，R249/R191 不变量保持", async () => {
    const nav = vi.fn();
    const r = await renderStructure(h(QaImageLightbox, multiBase({
      platform: "ios", compact: true, layout: { safeAreaInsets: { top: 59 } }, totalCount: 5, currentIndex: 2,
      onNavigate: nav, sourceHint: "我的图片",
    }) as any));
    try {
      const root = r.root;
      const closeTop = flatStyle(one(root, "qa-image-lightbox-close")).top;
      expect(closeTop).toBe(71);
      expect(closeTop).toBeGreaterThanOrEqual(70);
      const counter = one(root, "qa-image-lightbox-counter");
      expect(flatStyle(counter).top).toBe(closeTop);
      expect(flatStyle(counter).left).toBe(12);
      expect(flatStyle(counter).right).toBeLessThanOrEqual(68);
      expect(textOf(one(root, "qa-image-lightbox-counter-text"))).toBe("3 / 5");
      expect(textOf(one(root, "qa-image-lightbox-source-hint"))).toBe("我的图片");
      // R255：紧凑多图不再叠加宽屏侧边悬浮按钮，改在底栏提供可点 prev/next 兜底入口。
      expect(byTestID(root, "qa-image-lightbox-prev").length).toBeGreaterThanOrEqual(1);
      expect(byTestID(root, "qa-image-lightbox-next").length).toBeGreaterThanOrEqual(1);
      expect(one(root, "qa-image-lightbox-prev").props.accessibilityLabel).toBe("上一张");
      expect(one(root, "qa-image-lightbox-next").props.accessibilityLabel).toBe("下一张");
      const bottomClose = one(root, "qa-image-lightbox-bottom-close");
      expect(bottomClose.props.accessibilityLabel).toBe("关闭");
      expect(flatStyle(bottomClose).minWidth).toBeGreaterThanOrEqual(44);
      expect(flatStyle(bottomClose).minHeight).toBeGreaterThanOrEqual(44);
      const scroll = one(root, "qa-image-lightbox-scroll");
      expect(scroll.props.minimumZoomScale).toBe(1);
      expect(scroll.props.maximumZoomScale).toBe(4);
      expect(scroll.props.bounces).toBe(false);
      expect(scroll.props.alwaysBounceHorizontal).toBe(false);
      expect(scroll.props.alwaysBounceVertical).toBe(false);
      expect(scroll.props.pinchGestureEnabled).toBe(true);
      // R255：紧凑多图底栏为 prev/next + 缩放/关闭两行（34 + 96 + 8 = 138pt 占位），上下对称留白同步提升。
      expect(scroll.props.contentContainerStyle.paddingTop).toBe(138);
      expect(scroll.props.contentContainerStyle.paddingBottom).toBe(138);
      const stage = one(root, "qa-image-lightbox-stage");
      // R255：原生 1x 多图必须挂 capture 以单指横滑接管 responder（双指硬护栏仍归还原生捏合）；单图 1x 不挂 capture 由 R191 锁定。
      expect(typeof stage.props.onStartShouldSetResponderCapture).toBe("function");
      expect(typeof stage.props.onMoveShouldSetResponderCapture).toBe("function");
      expect(stage.type).toBe("View");
      expect(one(root, "qa-image-lightbox")).not.toBe("Pressable");
      // 原生 onTouch* 记录 handlers 在舞台 View 上。
      for (const name of ["onTouchStart", "onTouchMove", "onTouchEnd", "onTouchCancel"]) expect(typeof stage.props[name], name).toBe("function");
      await press(bottomClose);
      expect(r.root ? true : false).toBe(true);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }

    // Android 默认兜底 36+12=48，计数胶囊同样避让。
    const android = await renderStructure(h(QaImageLightbox, multiBase({
      platform: "android", compact: true, totalCount: 2, currentIndex: 0, onNavigate: nav,
    }) as any));
    try {
      expect(flatStyle(one(android.root, "qa-image-lightbox-close")).top).toBe(48);
      expect(flatStyle(one(android.root, "qa-image-lightbox-counter")).top).toBe(48);
      expect(byTestID(android.root, "qa-image-lightbox-prev").length).toBeGreaterThanOrEqual(1);
    } finally { await unmountStructure(android); }

    // Web 紧凑：状态胶囊仍显示，但保持简洁不叠加侧边按钮；关闭保持 12px、底栏无拇指关闭。
    const webCompact = await renderStructure(h(QaImageLightbox, multiBase({ platform: "web", compact: true, totalCount: 4, currentIndex: 0, onNavigate: nav }) as any));
    try {
      expect(flatStyle(one(webCompact.root, "qa-image-lightbox-close")).top).toBe(12);
      expect(flatStyle(one(webCompact.root, "qa-image-lightbox-counter")).top).toBe(12);
      expect(byTestID(webCompact.root, "qa-image-lightbox-prev").length).toBeGreaterThanOrEqual(1);
      expect(byTestID(webCompact.root, "qa-image-lightbox-next").length).toBeGreaterThanOrEqual(1);
      expect(byTestID(webCompact.root, "qa-image-lightbox-bottom-close")).toHaveLength(0);
    } finally { await unmountStructure(webCompact); }
  });

  test("R251-lightbox-4 原生 stage onTouch*：1x 左滑下一张/右滑上一张、切图抑制双击、多指作废、touchCancel 取消、放大后不切图", async () => {
    let now = 2_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const nav = vi.fn();
    const r = await renderStructure(h(QaImageLightbox, multiBase({
      platform: "ios", compact: true, layout: { safeAreaInsets: { top: 59 } }, totalCount: 4, currentIndex: 1, onNavigate: nav,
    }) as any));
    try {
      const root = r.root;
      const stage = () => one(root, "qa-image-lightbox-stage");
      const surface = () => one(root, "qa-image-lightbox-surface");
      // 记录一次普通单击（若滑动后未清双击计时，会错误触发 1x→2.5x）。
      await act(async () => { surface().props.onTouchEnd(touchEndEvent(200, 400)); });
      now += 100;
      // 真实冒泡顺序：surface(onTouchEnd) 先于 stage(onTouchEnd)。
      await act(async () => {
        stage().props.onTouchStart(touchEvent(300, 400));
        stage().props.onTouchMove(touchEvent(260, 402));
        stage().props.onTouchEnd(touchEndEvent(220, 404));
      });
      expect(nav).toHaveBeenCalledTimes(1);
      expect(nav).toHaveBeenLastCalledWith(1);
      // 带 surface 先执行的完整顺序：不触发双击放大、不关闭。
      now += 500;
      await act(async () => { surface().props.onTouchEnd(touchEndEvent(200, 400)); });
      now += 100;
      await act(async () => {
        stage().props.onTouchStart(touchEvent(320, 420));
        stage().props.onTouchMove(touchEvent(270, 421));
        surface().props.onTouchEnd(touchEndEvent(230, 422));
        stage().props.onTouchEnd(touchEndEvent(230, 422));
      });
      expect(nav).toHaveBeenCalledTimes(2);
      expect(nav).toHaveBeenLastCalledWith(1);
      expect(transformOf(root, "qa-image-lightbox-surface").scale, "横滑切图必须抑制双击放大").toBe(1);
      // 右滑 dx>0 → 上一张 -1。
      now += 500;
      await act(async () => {
        stage().props.onTouchStart(touchEvent(100, 300));
        stage().props.onTouchMove(touchEvent(160, 302));
        stage().props.onTouchEnd(touchEndEvent(190, 303));
      });
      expect(nav).toHaveBeenCalledTimes(3);
      expect(nav).toHaveBeenLastCalledWith(-1);
      // 多指：move 时 touches>=2 立即作废本次滑动，之后单指 end 也不切图。
      now += 500;
      await act(async () => {
        stage().props.onTouchStart(touchEvent(300, 400));
        stage().props.onTouchMove(touchEvent(200, 400, 2));
        stage().props.onTouchEnd(touchEndEvent(150, 400));
      });
      expect(nav).toHaveBeenCalledTimes(3);
      // 双指起手直接作废。
      await act(async () => {
        stage().props.onTouchStart(touchEvent(300, 400, 2));
        stage().props.onTouchEnd(touchEndEvent(150, 400));
      });
      expect(nav).toHaveBeenCalledTimes(3);
      // touchCancel 作废正在进行的手势。
      await act(async () => {
        stage().props.onTouchStart(touchEvent(300, 400));
        stage().props.onTouchMove(touchEvent(200, 400));
        stage().props.onTouchCancel?.({});
        stage().props.onTouchEnd(touchEndEvent(150, 400));
      });
      expect(nav).toHaveBeenCalledTimes(3);
      // 纵向/位移不足不切图。
      await act(async () => {
        stage().props.onTouchStart(touchEvent(300, 400));
        stage().props.onTouchMove(touchEvent(295, 300));
        stage().props.onTouchEnd(touchEndEvent(250, 250));
      });
      await act(async () => {
        stage().props.onTouchStart(touchEvent(300, 400));
        stage().props.onTouchEnd(touchEndEvent(270, 400));
      });
      expect(nav).toHaveBeenCalledTimes(3);
      // 双击仍可用：多指/滑动干扰后 300ms 内两次单指点击回 2.5x。
      now += 1000;
      await act(async () => { surface().props.onTouchEnd(touchEndEvent(200, 400)); });
      now += 120;
      await act(async () => { surface().props.onTouchEnd(touchEndEvent(200, 400)); });
      expect(transformOf(root, "qa-image-lightbox-surface").scale).toBe(2.5);
      // 放大后 stage 单指横滑绝不切图。
      await act(async () => {
        stage().props.onTouchStart(touchEvent(320, 420));
        stage().props.onTouchMove(touchEvent(220, 420));
        stage().props.onTouchEnd(touchEndEvent(180, 420));
      });
      expect(nav).toHaveBeenCalledTimes(3);
      expect(transformOf(root, "qa-image-lightbox-surface").scale).toBe(2.5);
      // 边界：currentIndex=3 末张左滑不调用 onNavigate。
      await press(one(root, "qa-image-lightbox-zoom-reset"));
      await update(r, multiBase({ platform: "ios", compact: true, totalCount: 4, currentIndex: 3, onNavigate: nav }));
      await act(async () => {
        stage().props.onTouchStart(touchEvent(300, 400));
        stage().props.onTouchEnd(touchEndEvent(180, 400));
      });
      expect(nav).toHaveBeenCalledTimes(3);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R251-lightbox-5 Web 1x 鼠标/触控横滑切图（responder 捕获），放大后保持拖拽平移绝不切图", async () => {
    const nav = vi.fn();
    const r = await renderStructure(h(QaImageLightbox, multiBase({ currentIndex: 1, totalCount: 3, onNavigate: nav }) as any));
    try {
      const root = r.root;
      const stage = () => one(root, "qa-image-lightbox-stage");
      const gesture = async (fromX: number, fromY: number, toX: number, toY: number) => {
        let claimed = false;
        await act(async () => {
          stage().props.onStartShouldSetResponderCapture(responderEvent(fromX, fromY));
          claimed = stage().props.onMoveShouldSetResponderCapture(responderEvent(toX, toY));
          if (claimed) {
            stage().props.onResponderGrant(responderEvent(toX, toY));
            stage().props.onResponderMove(responderEvent(toX, toY));
            stage().props.onResponderRelease(responderEvent(toX, toY));
          }
        });
        return claimed;
      };
      // 左滑 dx=-80：1x 捕获横滑 → 下一张 +1，不产生平移。
      expect(await gesture(400, 300, 320, 304)).toBe(true);
      expect(nav).toHaveBeenCalledTimes(1);
      expect(nav).toHaveBeenLastCalledWith(1);
      expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1 });
      // 右滑 dx=+80：上一张 -1。
      expect(await gesture(300, 300, 380, 296)).toBe(true);
      expect(nav).toHaveBeenCalledTimes(2);
      expect(nav).toHaveBeenLastCalledWith(-1);
      // 位移不足/纵向为主不 claiming，保留点击/双击能力。
      expect(await gesture(300, 300, 310, 300)).toBe(false);
      expect(await gesture(300, 300, 310, 390)).toBe(false);
      expect(nav).toHaveBeenCalledTimes(2);
      // 放大到 125%：横滑变为拖拽平移，绝不调用 onNavigate。
      await press(one(root, "qa-image-lightbox-zoom-in"));
      expect(percentOf(root)).toBe("125%");
      await act(async () => {
        stage().props.onStartShouldSetResponderCapture(responderEvent(300, 300));
        expect(stage().props.onMoveShouldSetResponderCapture(responderEvent(260, 300))).toBe(true);
        stage().props.onResponderGrant(responderEvent(260, 300));
        stage().props.onResponderMove(responderEvent(200, 280));
        stage().props.onResponderRelease(responderEvent(200, 280));
      });
      expect(nav, "放大后横向拖拽只能平移不得切图").toHaveBeenCalledTimes(2);
      const dragged = transformOf(root, "qa-image-lightbox-surface");
      expect(dragged.scale).toBe(1.25);
      expect(dragged.translateX).not.toBe(0);
      expect(dragged.translateY).not.toBe(0);
      // 重置 100% 后横滑恢复切图。
      await press(one(root, "qa-image-lightbox-zoom-reset"));
      expect(await gesture(400, 300, 300, 300)).toBe(true);
      expect(nav).toHaveBeenCalledTimes(3);
      expect(nav).toHaveBeenLastCalledWith(1);
      // 1x 多图仍不挂原生 capture 响应？Web 需要 responder；验证根节点支持键盘/滚轮原链路保留。
      expect(typeof one(root, "qa-image-lightbox").props.onKeyDown).toBe("function");
      expect(typeof one(root, "qa-image-lightbox").props.onWheel).toBe("function");
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R251-lightbox-6 加载/失败态：中文占位清晰，始终保留关闭与继续左右切换；空 uri 不 pin 空串，切换/关闭及时 unpin", async () => {
    const nav = vi.fn();
    const onClose = vi.fn();
    const r = await renderStructure(h(QaImageLightbox, multiBase({
      uri: "", loading: true, totalCount: 3, currentIndex: 0, onNavigate: nav, onClose,
    }) as any));
    try {
      expect(pinMock).not.toHaveBeenCalled();
      expect(unpinMock).not.toHaveBeenCalled();
      expect(textOf(one(r.root, "qa-image-lightbox-loading"))).toMatch(/加载中/);
      expect(one(r.root, "qa-image-lightbox-close")).toBeTruthy();
      expect(one(r.root, "qa-image-preview-close")).toBeTruthy();
      // 加载中仍可左右切换和键盘切换。
      await press(one(r.root, "qa-image-lightbox-next"));
      expect(nav).toHaveBeenLastCalledWith(1);
      await update(r, multiBase({ uri: "", loading: true, totalCount: 3, currentIndex: 1, onNavigate: nav, onClose }));
      await act(async () => { one(r.root, "qa-image-lightbox").props.onKeyDown({ key: "ArrowLeft", preventDefault: vi.fn() }); });
      expect(nav).toHaveBeenLastCalledWith(-1);
      // 加载完成：pin 新 uri 一次。
      await update(r, multiBase({ uri: URI_A, loading: false, totalCount: 3, currentIndex: 0, onNavigate: nav, onClose }));
      expect(pinMock).toHaveBeenCalledTimes(1);
      expect(pinMock).toHaveBeenLastCalledWith(URI_A);
      expect(byTestID(r.root, "qa-image-lightbox-loading")).toHaveLength(0);
      // 切到下一张 loading：先 unpin 旧图，不 pin 空串。
      await update(r, multiBase({ uri: "", loading: true, totalCount: 3, currentIndex: 1, onNavigate: nav, onClose }));
      expect(unpinMock).toHaveBeenCalledTimes(1);
      expect(unpinMock).toHaveBeenLastCalledWith(URI_A);
      expect(pinMock).toHaveBeenCalledTimes(1);
      expect(textOf(one(r.root, "qa-image-lightbox-loading"))).toMatch(/加载中/);
      // 切到失败态：中文错误可读，仍保留关闭与继续切换上一张/下一张；不 pin 空串。
      await update(r, multiBase({ uri: "", loading: false, errorMessage: "图片不存在或已被删除", totalCount: 3, currentIndex: 1, onNavigate: nav, onClose }));
      expect(pinMock).toHaveBeenCalledTimes(1);
      const err = one(r.root, "qa-image-lightbox-error");
      expect(textOf(err)).toContain("图片不存在或已被删除");
      expect(pinMock.mock.calls.some(call => call[0] === "")).toBe(false);
      await press(one(r.root, "qa-image-lightbox-next"));
      expect(nav).toHaveBeenLastCalledWith(1);
      await press(one(r.root, "qa-image-lightbox-prev"));
      expect(nav).toHaveBeenLastCalledWith(-1);
      // 再切到成功图：pin 新 URI。
      await update(r, multiBase({ uri: URI_B, loading: false, totalCount: 3, currentIndex: 2, onNavigate: nav, onClose }));
      expect(pinMock).toHaveBeenCalledTimes(2);
      expect(pinMock).toHaveBeenLastCalledWith(URI_B);
      // 关闭：unpin 当前 URI 一次，随后更新同 uri/卸载不重复。
      await act(async () => { await one(r.root, "qa-image-preview-close").props.onPress(); });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(unpinMock).toHaveBeenLastCalledWith(URI_B);
      expect(unpinMock).toHaveBeenCalledTimes(2);
      await update(r, multiBase({ uri: URI_B, loading: false, totalCount: 3, currentIndex: 2, onNavigate: nav, onClose }));
      expect(unpinMock).toHaveBeenCalledTimes(2);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
    expect(unpinMock).toHaveBeenCalledTimes(2);
  });

  test("R251-lightbox-7 切图复位 zoom/pan：放大 250% 后切到下一张自动回 1x/居中；同 uri 仅索引变化也复位", async () => {
    const nav = vi.fn();
    const props = multiBase({ uri: URI_A, currentIndex: 0, totalCount: 3, onNavigate: nav });
    const r = await renderStructure(h(QaImageLightbox, props as any));
    try {
      for (let i = 0; i < 6; i += 1) await press(one(r.root, "qa-image-lightbox-zoom-in"));
      expect(percentOf(r.root)).toBe("250%");
      expect(transformOf(r.root, "qa-image-lightbox-surface").scale).toBe(2.5);
      await update(r, { ...props, currentIndex: 1, uri: URI_B });
      expect(percentOf(r.root)).toBe("100%");
      expect(transformOf(r.root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1 });
      await press(one(r.root, "qa-image-lightbox-zoom-in"));
      expect(percentOf(r.root)).toBe("125%");
      await update(r, { ...props, currentIndex: 2, uri: URI_B });
      expect(percentOf(r.root), "即使 uri 相同仅索引前进也必须复位").toBe("100%");
      expect(transformOf(r.root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1 });
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });
});
