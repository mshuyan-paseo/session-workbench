import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const pinMock = vi.hoisted(() => vi.fn());
const unpinMock = vi.hoisted(() => vi.fn());
vi.mock("../../client/qa/qa-image", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, pinQaImageUri: pinMock, unpinQaImageUri: unpinMock };
});

import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import {
  QaImageLightbox,
  QA_IMAGE_DOUBLE_TAP_ZOOM,
  QA_IMAGE_MAX_ZOOM,
  QA_IMAGE_MIN_ZOOM,
  QA_IMAGE_ZOOM_STEP,
  clampZoom,
  formatZoomPercent,
  nextWheelZoom,
  stepZoom,
  toggleDoubleTapZoom,
} from "../../client/qa/qa-image-lightbox";

/**
 * R174 模块 5 大图灯箱结构契约（真实 React 语义 + 标准 RN/宿主替身）：
 *  - 移动紧凑原生：ScrollView minimumZoomScale=1 / maximumZoomScale=4，双击 1x ↔ 2.5x，仅放大后拖拽平移，关闭按钮可点；
 *  - Web/桌面：初始 100%，−/百分比重置/＋ 控件、滚轮缩放并钳制 1..4、重置清缩放与平移、放大后拖拽平移、Esc 关闭；
 *  - Blob 生命周期：挂载 pinQaImageUri，关闭/卸载立即 unpin 且不重复，切换 uri 先释放旧图再钉新图。
 */

const theme = {
  colors: {
    surface0: "#000", surface1: "#111", surface2: "#222", foreground: "#fff", foregroundMuted: "#aaa",
    accent: "#0af", accentForeground: "#000", border: "#444", statusSuccess: "#0c0", statusWarning: "#fc0", statusDanger: "#f00",
  },
  fontSize: { base: 14, sm: 12, lg: 16, xl: 20, content: 15, code: 13, "2xl": 24, "3xl": 28, "4xl": 32 },
} as any;
const URI = "blob:https://paseo.local/qa-lightbox-a";
const URI_B = "blob:https://paseo.local/qa-lightbox-b";

const byTestID = (root: any, testID: string) => root.findAll((n: any) => n.props?.testID === testID);
const one = (root: any, testID: string) => {
  const nodes = byTestID(root, testID);
  expect(nodes.length, `${testID} 应恰有一个节点`).toBeGreaterThanOrEqual(1);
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
  return Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : (style ?? {});
};
const transformOf = (root: any, testID: string) => {
  const transform = flatStyle(one(root, testID)).transform;
  expect(Array.isArray(transform)).toBe(true);
  const flat: Record<string, number> = {};
  for (const item of transform) Object.assign(flat, item);
  return flat;
};
const percentOf = (root: any) => textOf(one(root, "qa-image-lightbox-zoom-percent"));

async function setup(overrides: Record<string, unknown> = {}) {
  const onClose = vi.fn();
  const props: Record<string, unknown> = {
    uri: URI, alt: "流程图", fileName: "flow.png", theme, compact: false, onClose, ...overrides,
  };
  const r = await renderStructure(h(QaImageLightbox, props as any));
  return { r, onClose, props };
}
const press = async (node: any) => {
  await act(async () => {
    if (typeof node.props.onPress === "function") node.props.onPress();
    else node.props.onTouchEnd({ nativeEvent: { touches: [], changedTouches: [{ pageX: 200, pageY: 200 }] } });
  });
};
const drag = async (root: any, from: { x: number; y: number }, to: { x: number; y: number }) => {
  const stage = () => one(root, "qa-image-lightbox-stage");
  await act(async () => {
    // R256 r2 MF-06: native non-JS-zoomed stage has no bubbling responder; only JS zoom panning mounts it.
    stage().props.onResponderGrant?.({ nativeEvent: { pageX: from.x, pageY: from.y } });
    stage().props.onResponderMove?.({ nativeEvent: { pageX: to.x, pageY: to.y } });
    stage().props.onResponderRelease?.({ nativeEvent: { pageX: to.x, pageY: to.y } });
  });
};
const wheel = async (root: any, deltaY: number, extra: Record<string, unknown> = {}) => {
  const preventDefault = vi.fn();
  await act(async () => {
    one(root, "qa-image-lightbox").props.onWheel({ deltaY, preventDefault, ...extra });
  });
  return preventDefault;
};

beforeEach(() => {
  pinMock.mockClear();
  unpinMock.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

test("R174 纯缩放助手：1..4 钳制、25% 步进、滚轮方向/归一化、双击 1↔2.5、百分比格式", () => {
  expect([QA_IMAGE_MIN_ZOOM, QA_IMAGE_MAX_ZOOM, QA_IMAGE_DOUBLE_TAP_ZOOM, QA_IMAGE_ZOOM_STEP]).toEqual([1, 4, 2.5, 0.25]);
  expect([clampZoom(NaN), clampZoom(-3), clampZoom(0.5), clampZoom(1), clampZoom(2.5), clampZoom(99), clampZoom(Infinity), clampZoom(-Infinity)])
    .toEqual([1, 1, 1, 1, 2.5, 4, 4, 1]);
  expect(clampZoom(1.00000001)).toBe(1);
  expect(stepZoom(1, 0.25)).toBe(1.25);
  expect(stepZoom(2.5, 0.25)).toBe(2.75);
  expect(stepZoom(4, 0.25)).toBe(4);
  expect(stepZoom(1, -0.25)).toBe(1);
  expect(stepZoom(1, NaN)).toBe(1);
  expect(nextWheelZoom(1, -100)).toBe(1.25);
  expect(nextWheelZoom(1, 100)).toBe(1);
  expect(nextWheelZoom(2, -50)).toBe(2.125);
  expect(nextWheelZoom(3.9, -100)).toBe(4);
  expect(nextWheelZoom(4, -100000)).toBe(4);
  expect(nextWheelZoom(1, 100000)).toBe(1);
  expect(nextWheelZoom(1.5, 0)).toBe(1.5);
  expect(nextWheelZoom(1.5, NaN)).toBe(1.5);
  expect(nextWheelZoom(1, -3, 1)).toBeCloseTo(1.2475, 4);
  expect(nextWheelZoom(1, -1, 2)).toBe(2);
  expect(toggleDoubleTapZoom(1)).toBe(2.5);
  expect(toggleDoubleTapZoom(2.5)).toBe(1);
  expect(toggleDoubleTapZoom(1.25)).toBe(1);
  expect(formatZoomPercent(1)).toBe("100%");
  expect(formatZoomPercent(2.5)).toBe("250%");
  expect(formatZoomPercent(4)).toBe("400%");
  expect(formatZoomPercent(1.2475)).toBe("125%");
});

test("R174 移动紧凑原生：ScrollView 捏合 1x–4x，双击 1x ↔ 2.5x，仅放大后拖拽改变平移 transform", async () => {
  let now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const { r, onClose } = await setup({ compact: true, platform: "ios" });
  const root = r.root;

  const scroll = one(root, "qa-image-lightbox-scroll");
  expect(scroll.type).toBe("ScrollView");
  expect(scroll.props.minimumZoomScale).toBe(1);
  expect(scroll.props.maximumZoomScale).toBe(4);
  expect(scroll.props.bouncesZoom).toBe(true);
  expect(scroll.props.pinchGestureEnabled).toBe(true);
  // R191 迁移：原生紧凑模式同样常驻 −/百分比/＋ 缩放栏（旧断言“不渲染工具栏”正是手机无法放大的根因）；
  // 关闭按钮仍有 44px 点击区与明确标签。
  expect(byTestID(root, "qa-image-lightbox-controls")).toHaveLength(1);
  expect(byTestID(root, "qa-image-lightbox-zoom-in")).toHaveLength(1);
  expect(byTestID(root, "qa-image-lightbox-zoom-out")).toHaveLength(1);
  expect(byTestID(root, "qa-image-lightbox-zoom-reset")).toHaveLength(1);
  const close = one(root, "qa-image-preview-close");
  expect(close.props.accessibilityLabel).toBe("关闭大图预览");
  expect(flatStyle(close).width).toBeGreaterThanOrEqual(44);
  expect(flatStyle(close).height).toBeGreaterThanOrEqual(44);
  expect(byTestID(root, "qa-image-lightbox-close")).toHaveLength(1);
  expect(flatStyle(one(root, "qa-image-lightbox")).backgroundColor).toBe(theme.colors.surface0);
  // 替身无 RN Image 时优雅降级为 alt 文本；提供 fileName 时底部说明优先文件名。
  expect(textOf(one(root, "qa-image-lightbox-surface"))).toContain("流程图");
  expect(textOf(one(root, "qa-image-lightbox-caption"))).toBe("flow.png");

  // 初始 1x；单击不缩放。
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1 });
  await press(one(root, "qa-image-lightbox-surface"));
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1 });

  // 未放大时拖拽完全无效（transform 仍为 1x 居中）。
  await drag(root, { x: 200, y: 200 }, { x: 260, y: 170 });
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1 });

  // 第二次点击落在 300ms 内：1x → 2.5x。
  now += 120;
  await press(one(root, "qa-image-lightbox-surface"));
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 2.5 });

  // 放大后微小抖动（<4px）不抢占 Pressable，仍可双击复位；超过阈值才接管为拖拽。
  const stage = one(root, "qa-image-lightbox-stage");
  let smallMoveClaims = true;
  let dragMoveClaims = false;
  await act(async () => {
    stage.props.onStartShouldSetResponderCapture({ nativeEvent: { pageX: 200, pageY: 200 } });
    smallMoveClaims = stage.props.onMoveShouldSetResponderCapture({ nativeEvent: { pageX: 201, pageY: 201 } });
    dragMoveClaims = stage.props.onMoveShouldSetResponderCapture({ nativeEvent: { pageX: 212, pageY: 200 } });
  });
  expect(smallMoveClaims).toBe(false);
  expect(dragMoveClaims).toBe(true);

  // 已放大：拖拽按指针位移平移，仅改变 transform（缩放保持 2.5）。
  await drag(root, { x: 200, y: 200 }, { x: 230, y: 180 });
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 30, translateY: -20, scale: 2.5 });

  // 超时的两次单击不算双击：每次只记为新的第一次；再补一次快速点击才构成双击切回 1x，并清空平移。
  now += 500;
  await press(one(root, "qa-image-lightbox-surface"));
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 30, translateY: -20, scale: 2.5 });
  now += 301;
  await press(one(root, "qa-image-lightbox-surface"));
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 30, translateY: -20, scale: 2.5 });
  now += 100;
  await press(one(root, "qa-image-lightbox-surface"));
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1 });

  // 再次双击放大后，双击复位回 1x 且清空平移。
  await press(one(root, "qa-image-lightbox-surface"));
  await press(one(root, "qa-image-lightbox-surface"));
  expect(transformOf(root, "qa-image-lightbox-surface").scale).toBe(2.5);
  await drag(root, { x: 50, y: 60 }, { x: 90, y: 100 });
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 40, translateY: 40, scale: 2.5 });
  await press(one(root, "qa-image-lightbox-surface"));
  await press(one(root, "qa-image-lightbox-surface"));
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1 });

  expect(onClose).not.toHaveBeenCalled();
  expect(pinMock).toHaveBeenCalledWith(URI);
  assertCleanStructure(r.toJSON());
  await unmountStructure(r);
});

test("R174 Web/桌面：初始 100%，−/百分比重置/＋ 步进并钳制 1..4，滚轮缩放钳制，放大后鼠标拖拽平移，重置归零", async () => {
  const { r } = await setup({ compact: false, platform: "web" });
  const root = r.root;

  expect(typeof one(root, "qa-image-lightbox").props.onWheel).toBe("function");
  expect(typeof one(root, "qa-image-lightbox").props.onKeyDown).toBe("function");
  expect(percentOf(root)).toBe("100%");
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1 });
  expect(one(root, "qa-image-lightbox-zoom-out").props.disabled).toBe(true);
  expect(one(root, "qa-image-lightbox-zoom-in").props.disabled).toBe(false);
  expect(one(root, "qa-image-lightbox-zoom-in").props.accessibilityLabel).toBe("放大");
  expect(one(root, "qa-image-lightbox-zoom-out").props.accessibilityLabel).toBe("缩小");
  expect(one(root, "qa-image-lightbox-zoom-reset").props.accessibilityLabel).toBe("重置缩放");

  // 1x 时鼠标拖拽不产生平移。
  await drag(root, { x: 100, y: 100 }, { x: 140, y: 130 });
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1 });

  // ＋ 每次 +25%，连续点击钳制在 400%。
  await press(one(root, "qa-image-lightbox-zoom-in"));
  expect(percentOf(root)).toBe("125%");
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1.25 });
  await act(async () => {
    for (let i = 0; i < 20; i += 1) one(root, "qa-image-lightbox-zoom-in").props.onPress();
  });
  expect(percentOf(root)).toBe("400%");
  expect(transformOf(root, "qa-image-lightbox-surface").scale).toBe(4);
  expect(one(root, "qa-image-lightbox-zoom-in").props.disabled).toBe(true);
  expect(one(root, "qa-image-lightbox-zoom-out").props.disabled).toBe(false);

  // − 每次 −25%；到 100% 后继续点不越界。
  await act(async () => {
    for (let i = 0; i < 3; i += 1) one(root, "qa-image-lightbox-zoom-out").props.onPress();
  });
  expect(percentOf(root)).toBe("325%");
  await act(async () => {
    for (let i = 0; i < 20; i += 1) one(root, "qa-image-lightbox-zoom-out").props.onPress();
  });
  expect(percentOf(root)).toBe("100%");
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1 });
  expect(one(root, "qa-image-lightbox-zoom-out").props.disabled).toBe(true);

  // 滚轮向上放大、向下缩小，两端钳制 1..4，并阻止页面滚动。
  const prevented = await wheel(root, -100);
  expect(prevented).toHaveBeenCalledTimes(1);
  expect(percentOf(root)).toBe("125%");
  await wheel(root, -100);
  expect(percentOf(root)).toBe("150%");
  expect(transformOf(root, "qa-image-lightbox-surface").scale).toBe(1.5);

  // 放大后鼠标拖拽平移。
  await drag(root, { x: 300, y: 220 }, { x: 270, y: 250 });
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: -30, translateY: 30, scale: 1.5 });

  // 滚轮上界/下界。
  await wheel(root, -100000);
  expect(percentOf(root)).toBe("400%");
  expect(transformOf(root, "qa-image-lightbox-surface").scale).toBe(4);
  await wheel(root, 100000);
  expect(percentOf(root)).toBe("100%");
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1 });

  // 再放大并拖拽后点击百分比按钮：重置到 100% 且清空平移；0 增量滚轮保持原值。
  await wheel(root, -100);
  await drag(root, { x: 100, y: 100 }, { x: 125, y: 140 });
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 25, translateY: 40, scale: 1.25 });
  await press(one(root, "qa-image-lightbox-zoom-reset"));
  expect(percentOf(root)).toBe("100%");
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1 });
  await wheel(root, 0);
  expect(percentOf(root)).toBe("100%");

  // 根节点 onKeyDown：Esc 关闭并阻止默认；其它按键不关闭。
  let preventedKey = false;
  await act(async () => {
    one(root, "qa-image-lightbox").props.onKeyDown({ key: "Enter", preventDefault: () => { preventedKey = true; } });
  });
  expect(preventedKey).toBe(false);
  expect(r.root.findAll((n: any) => n.props?.accessibilityLabel === "关闭大图预览").length).toBeGreaterThanOrEqual(1);
  assertCleanStructure(r.toJSON());
  await unmountStructure(r);
});

test("R174 Esc：根 onKeyDown 与全局 window keydown 均可关闭；同一 DOM 事件只触发一次 onClose", async () => {
  const previousWindow = (globalThis as any).window;
  const win = new EventTarget();
  (globalThis as any).window = win;
  try {
    const { r, onClose } = await setup({ compact: false, platform: "web" });
    const root = r.root;

    // 纯根事件（无 DOM Event 实例）：直接关闭。
    const preventDefault = vi.fn();
    await act(async () => {
      one(root, "qa-image-lightbox").props.onKeyDown({ key: "Escape", preventDefault });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(unpinMock).toHaveBeenCalledTimes(1);

    // 同一 DOM KeyboardEvent 先到 window、再到 React 根：去重后 onClose 不重复。
    const domKey: any = new Event("keydown");
    Object.defineProperty(domKey, "key", { value: "Escape", configurable: true });
    const preventDom = vi.fn();
    domKey.preventDefault = preventDom;
    await act(async () => { win.dispatchEvent(domKey); });
    expect(onClose).toHaveBeenCalledTimes(2);
    await act(async () => {
      one(root, "qa-image-lightbox").props.onKeyDown({ key: "Escape", nativeEvent: domKey, preventDefault: vi.fn() });
    });
    expect(onClose).toHaveBeenCalledTimes(2);
    // 普通键不关闭。
    const other: any = new Event("keydown");
    Object.defineProperty(other, "key", { value: "a", configurable: true });
    await act(async () => { win.dispatchEvent(other); });
    expect(onClose).toHaveBeenCalledTimes(2);
    // 关闭已释放 pin；随后真正卸载不重复 unpin。
    expect(unpinMock).toHaveBeenCalledTimes(1);
    await unmountStructure(r);
    expect(unpinMock).toHaveBeenCalledTimes(1);
  } finally {
    if (previousWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = previousWindow;
  }
});

test("R174 全局 window wheel（React Native Web 未转发 onWheel 时仍可用）与根 onWheel 同事件去重", async () => {
  const previousWindow = (globalThis as any).window;
  const win = new EventTarget();
  (globalThis as any).window = win;
  try {
    const { r } = await setup({ compact: false, platform: "web" });
    const root = r.root;
    const domWheel: any = new Event("wheel");
    Object.defineProperty(domWheel, "deltaY", { value: -100, configurable: true });
    Object.defineProperty(domWheel, "deltaMode", { value: 0, configurable: true });
    const preventDom = vi.fn();
    domWheel.preventDefault = preventDom;
    await act(async () => { win.dispatchEvent(domWheel); });
    expect(percentOf(root)).toBe("125%");
    expect(preventDom).toHaveBeenCalledTimes(1);
    // 模拟同一 DOM 事件继续冒泡到 React 根 onWheel：不再二次放大。
    await act(async () => {
      one(root, "qa-image-lightbox").props.onWheel({ nativeEvent: domWheel, preventDefault: vi.fn() });
    });
    expect(percentOf(root)).toBe("125%");
    await unmountStructure(r);
  } finally {
    if (previousWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = previousWindow;
  }
});

test("R174 pinQaImageUri 生命周期：挂载钉住，关闭/卸载立即释放且不重复，切换 uri 释放旧图并钉新图", async () => {
  // 1) 关闭按钮：立即 unpin，随后卸载不二次释放。
  const a = await setup({ compact: false, platform: "web" });
  expect(pinMock).toHaveBeenCalledTimes(1);
  expect(pinMock).toHaveBeenLastCalledWith(URI);
  expect(unpinMock).not.toHaveBeenCalled();
  const close = one(a.r.root, "qa-image-preview-close");
  expect(close.props.accessibilityLabel).toBe("关闭大图预览");
  await press(close);
  expect(a.onClose).toHaveBeenCalledTimes(1);
  expect(unpinMock).toHaveBeenCalledTimes(1);
  expect(unpinMock).toHaveBeenLastCalledWith(URI);
  await unmountStructure(a.r);
  expect(unpinMock).toHaveBeenCalledTimes(1);
  expect(pinMock).toHaveBeenCalledTimes(1);

  // 2) 直接卸载（父级撤下预览）：同样立即释放，零泄漏；仅关闭按钮可触发 onClose。
  pinMock.mockClear();
  unpinMock.mockClear();
  const b = await setup({ compact: true, platform: "ios" });
  expect(pinMock).toHaveBeenCalledTimes(1);
  expect(unpinMock).not.toHaveBeenCalled();
  await unmountStructure(b.r);
  expect(unpinMock).toHaveBeenCalledTimes(1);
  expect(unpinMock).toHaveBeenLastCalledWith(URI);
  expect(b.onClose).not.toHaveBeenCalled();

  // 3) uri 切换：同一实例先释放旧 uri，再钉住新 uri；卸载释放新 uri。
  pinMock.mockClear();
  unpinMock.mockClear();
  const c = await setup({ compact: false, platform: "web", uri: URI });
  expect(pinMock.mock.calls).toEqual([[URI]]);
  await act(async () => {
    c.r.update(h(QaImageLightbox, { ...c.props, uri: URI_B } as any));
  });
  expect(unpinMock.mock.calls).toEqual([[URI]]);
  expect(pinMock.mock.calls).toEqual([[URI], [URI_B]]);
  await unmountStructure(c.r);
  expect(pinMock.mock.calls).toEqual([[URI], [URI_B]]);
  expect(unpinMock.mock.calls).toEqual([[URI], [URI_B]]);
  expect(pinMock.mock.calls.length).toBe(unpinMock.mock.calls.length);
});
