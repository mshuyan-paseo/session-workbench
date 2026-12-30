import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { QaImageLightbox, clampPanForZoom } from "../../client/qa/qa-image-lightbox";

const pinMock = vi.hoisted(() => vi.fn());
const unpinMock = vi.hoisted(() => vi.fn());
vi.mock("../../client/qa/qa-image", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, pinQaImageUri: pinMock, unpinQaImageUri: unpinMock };
});

/**
 * R191 结构红→绿：手机原生 App（platform=ios/android + compact）问答灯箱。
 * 根因 1：旧 showControls = !compact || !nativeMode 把原生紧凑端的缩放栏整个隐藏。
 * 根因 2：旧外层整屏 Pressable + 内部整屏 Pressable + 无差别 capture responder 截胡原生手势。
 * 新契约：原生常驻 ≥44px 的 − / 百分比重置 / ＋ 控制栏、安全底部留白、浅深对比度 ≥4.5:1；
 * 原生根与图片舞台均不再是 Pressable；1x 不挂 capture、双指手势不抢 responder；
 * ＋ 实增 transform scale，放大后单指拖拽平移范围随缩放比例钳制；双击仍可 1x↔2.5x。
 */
const lightTheme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "rgba(26, 26, 30, 0.063)",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { sm: 12, base: 14 },
} as any;
const darkTheme = {
  colors: {
    surface0: "#181B1A", surface1: "#1E2120", surface2: "#272A29", border: "rgba(250, 250, 250, 0.035)",
    foreground: "#fafafa", foregroundMuted: "#A1A5A4", accent: "#20744A", accentForeground: "#ffffff",
    statusSuccess: "#6cb17b", statusWarning: "#c09664", statusDanger: "#d8847b",
  },
  fontSize: { sm: 12, base: 14 },
} as any;
const URI = "blob:https://paseo.local/r191-mobile-zoom";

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
const parseHex = (value: string): [number, number, number] => {
  const m = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (!m) throw new Error(`expected opaque #rrggbb, got ${value}`);
  return [0, 2, 4].map(i => parseInt(m![1]!.slice(i, i + 2), 16)) as [number, number, number];
};
const luminance = (rgb: [number, number, number]) => {
  const [r, g, b] = rgb.map(c => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const l1 = luminance(parseHex(a));
  const l2 = luminance(parseHex(b));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};
const press = async (node: any) => {
  await act(async () => { node.props.onPress(); });
};
const tapNativeSurface = async (node: any) => {
  await act(async () => {
    node.props.onTouchEnd({
      // 同时携带原生触摸事件常见的顶层坐标字段：若实现删掉 pointInsideRenderedImage 的 nativeMode 早退，
      // 它就会继续走 Web DOM 分支读取 document.querySelector，被 poisoned document 探针立刻抓到（S-01 变异必红锁）。
      nativeEvent: {
        touches: [],
        changedTouches: [{ pageX: 195, pageY: 422 }],
        pageX: 195, pageY: 422, clientX: 195, clientY: 422,
      },
    });
  });
};
const nativeDrag = async (root: any, from: { x: number; y: number }, to: { x: number; y: number }) => {
  const stage = one(root, "qa-image-lightbox-stage");
  await act(async () => {
    stage.props.onResponderGrant({ nativeEvent: { pageX: from.x, pageY: from.y } });
    stage.props.onResponderMove({ nativeEvent: { pageX: to.x, pageY: to.y } });
    stage.props.onResponderRelease({ nativeEvent: { pageX: to.x, pageY: to.y } });
  });
};

beforeEach(() => {
  pinMock.mockClear();
  unpinMock.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** R191 永久不变量：原生路径运行时即使存在 document，也绝不允许读取/查询/测量任何 Web DOM API。 */
async function withPoisonedDocument<T>(fn: (dom: { querySelector: any; querySelectorAll: any; getBoundingClientRect: any }) => Promise<T>): Promise<T> {
  const dom = {
    querySelector: vi.fn(() => { throw new Error("native QaImageLightbox must not call document.querySelector"); }),
    querySelectorAll: vi.fn(() => { throw new Error("native QaImageLightbox must not call document.querySelectorAll"); }),
    getBoundingClientRect: vi.fn(() => { throw new Error("native QaImageLightbox must not call getBoundingClientRect"); }),
  };
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: dom });
  try {
    return await fn(dom);
  } finally {
    if (previousDescriptor) Object.defineProperty(globalThis, "document", previousDescriptor);
    else delete (globalThis as any).document;
  }
}

test("R191 纯平移边界助手：1x 归零、未测视口不臆测、已知视口按 W/H×(zoom-1)/2 钳制正负越界", () => {
  const viewport = { width: 390, height: 844 };
  expect(clampPanForZoom({ x: 99, y: -88 }, 1, viewport)).toEqual({ x: 0, y: 0 });
  expect(clampPanForZoom({ x: 30, y: -20 }, 2.5, null)).toEqual({ x: 30, y: -20 });
  expect(clampPanForZoom({ x: 30, y: -20 }, 2.5, { width: 0, height: 0 })).toEqual({ x: 30, y: -20 });
  expect(clampPanForZoom({ x: 999, y: 999 }, 2.5, viewport)).toEqual({ x: 292.5, y: 633 });
  expect(clampPanForZoom({ x: -999, y: -999 }, 2.5, viewport)).toEqual({ x: -292.5, y: -633 });
  expect(clampPanForZoom({ x: 20, y: -30 }, 1.25, viewport)).toEqual({ x: 20, y: -30 });
});

test("R191 原生紧凑缩放栏常驻：iOS/Android 均有 −/百分比/＋，热区 ≥44px、底部安全留白、浅深色文字 ≥4.5:1 且 ＋ 从 100% 实增大", async () => {
  for (const platform of ["ios", "android"]) {
    for (const theme of [lightTheme, darkTheme]) {
      const r = await renderStructure(h(QaImageLightbox, {
        uri: URI, alt: "流程图", fileName: "flow.png", theme, compact: true, platform, onClose: vi.fn(),
      } as any));
      const root = r.root;
      const lightbox = one(root, "qa-image-lightbox");
      expect(lightbox.type, `${platform} 原生灯箱根不得是 Pressable`).not.toBe("Pressable");
      expect(lightbox.props.onPress, "原生根不得挂整屏 onPress 截胡手势").toBeUndefined();
      const rawTree: any = r.toJSON();
      const topNode = Array.isArray(rawTree) ? rawTree[0] : rawTree;
      expect(topNode?.type, `${platform} 原生渲染最外层必须是纯 View`).toBe("View");
      const scroll = one(root, "qa-image-lightbox-scroll");
      expect(scroll.type).toBe("ScrollView");
      const scrollAncestorTypes: string[] = [];
      for (let ancestor: any = scroll.parent; ancestor; ancestor = ancestor.parent) {
        scrollAncestorTypes.push(String(ancestor.type));
      }
      expect(scrollAncestorTypes, `${platform} 最外层禁止用 Pressable 包裹 ScrollView`).not.toContain("Pressable");
      expect(byTestID(root, "qa-image-lightbox-controls").length, `${platform} 原生紧凑必须渲染控制栏`).toBeGreaterThanOrEqual(1);
      const zoomIn = one(root, "qa-image-lightbox-zoom-in");
      const zoomOut = one(root, "qa-image-lightbox-zoom-out");
      const reset = one(root, "qa-image-lightbox-zoom-reset");
      const controls = one(root, "qa-image-lightbox-controls");
      for (const [name, node] of [["zoom-out", zoomOut], ["reset", reset], ["zoom-in", zoomIn]] as const) {
        const style = flatStyle(node);
        expect(style.minWidth, `${platform} ${name} minWidth ≥44`).toBeGreaterThanOrEqual(44);
        expect(style.minHeight, `${platform} ${name} minHeight ≥44`).toBeGreaterThanOrEqual(44);
      }
      expect(flatStyle(controls).bottom, "底部控制栏为原生安全区留白").toBeGreaterThanOrEqual(34);
      // 文字对比度：可用 ＋/百分比用 foreground，100% 时禁用的 − 用 foregroundMuted 且不叠加 alpha 降对比。
      for (const [name, node, token] of [
        ["zoom-in", zoomIn, "foreground"],
        ["zoom-reset", reset, "foreground"],
        ["zoom-out(disabled)", zoomOut, "foregroundMuted"],
      ] as const) {
        const text = node.findAll((n: any) => n.type === "Text")[0];
        const style = flatStyle(text);
        expect(style.color, `${platform} ${name} 用主题前景令牌`).toBe(theme.colors[token]);
        expect(contrast(style.color, flatStyle(node).backgroundColor), `${platform} ${name} 对比度 ≥4.5`).toBeGreaterThanOrEqual(4.5);
        expect(flatStyle(node).opacity ?? 1, `${platform} ${name} 不靠 opacity 削弱到不达标`).toBe(1);
      }

      // 初始 100%，点一次 ＋ 必须真实放大且百分比/transform 同步；重置回 100%。
      expect(percentOf(root)).toBe("100%");
      expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1 });
      await press(zoomIn);
      expect(percentOf(root), `${platform} 点一次＋到 125%`).toBe("125%");
      expect(transformOf(root, "qa-image-lightbox-surface").scale, `${platform} 图片真实放大 1.25x`).toBe(1.25);
      await press(zoomIn);
      expect(percentOf(root)).toBe("150%");
      expect(transformOf(root, "qa-image-lightbox-surface").scale).toBe(1.5);
      await press(reset);
      expect(percentOf(root)).toBe("100%");
      expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1 });

      // 原生图片舞台不是全屏 Pressable；R249 起控制栏为三个缩放按钮 + 仅原生紧凑渲染的底部拇指关闭，右上角关闭仍独立存在。
      const surface = one(root, "qa-image-lightbox-surface");
      expect(surface.type).not.toBe("Pressable");
      expect(surface.props.onPress).toBeUndefined();
      const pressables = root.findAll((n: any) => n.type === "Pressable");
      expect(pressables.map((n: any) => n.props.testID).sort()).toEqual([
        "qa-image-lightbox-bottom-close", "qa-image-lightbox-zoom-in", "qa-image-lightbox-zoom-out", "qa-image-lightbox-zoom-reset", "qa-image-preview-close",
      ]);
      assertCleanStructure(r.toJSON());
      await unmountStructure(r);
    }
  }
});

test("R191 永久不变量锁：iOS/Android 原生仅靠常驻缩放栏放大/重置/双击并关闭，注入 document 探针时零 querySelector/getBoundingClientRect 调用", async () => {
  for (const platform of ["ios", "android"]) {
    await withPoisonedDocument(async (dom) => {
      let now = 2_000_000;
      const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
      const onClose = vi.fn();
      const r = await renderStructure(h(QaImageLightbox, {
        uri: URI, alt: "流程图", fileName: "flow.png", theme: lightTheme, compact: true, platform, onClose,
      } as any));
      const root = r.root;
      expect(byTestID(root, "qa-image-lightbox-controls").length, `${platform} 原生常驻控制栏`).toBe(1);
      for (const id of ["qa-image-lightbox-zoom-out", "qa-image-lightbox-zoom-reset", "qa-image-lightbox-zoom-in"]) {
        expect(byTestID(root, id).length, `${platform} 原生必须渲染 ${id}`).toBe(1);
      }
      // 放大：只走常驻 ＋ 按钮，不发送任何 DOM 查询。
      await press(one(root, "qa-image-lightbox-zoom-in"));
      expect(percentOf(root), `${platform} 原生 ＋ 从 100% 放大`).toBe("125%");
      expect(transformOf(root, "qa-image-lightbox-surface").scale).toBe(1.25);
      // 重置：点击百分比按钮回 100%。
      await press(one(root, "qa-image-lightbox-zoom-reset"));
      expect(percentOf(root)).toBe("100%");
      // 双击：原生 View onTouchStart/onTouchEnd 路径 1x → 2.5x，不走 Pressable/DOM。
      const surface = one(root, "qa-image-lightbox-surface");
      expect(typeof surface.props.onTouchEnd).toBe("function");
      now += 500;
      await tapNativeSurface(surface);
      now += 120;
      await tapNativeSurface(surface);
      expect(percentOf(root), `${platform} 原生双击放大`).toBe("250%");
      // 关闭：只走既有 44×44 × 按钮，不查询 DOM。
      const close = one(root, "qa-image-preview-close");
      expect(close.props.accessibilityLabel).toBe("关闭大图预览");
      await press(close);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(dom.querySelector, `${platform} 不得调用 document.querySelector`).not.toHaveBeenCalled();
      expect(dom.querySelectorAll, `${platform} 不得调用 document.querySelectorAll`).not.toHaveBeenCalled();
      expect(dom.getBoundingClientRect, `${platform} 不得调用 getBoundingClientRect`).not.toHaveBeenCalled();
      dateSpy.mockRestore();
      assertCleanStructure(r.toJSON());
      await unmountStructure(r);
    });
  }
});

test("R191 原生手势与平移根治：1x 不挂 capture、双指不抢 responder；＋放大后拖拽按缩放比钳制边缘，双击仍 1↔2.5x", async () => {
  let now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const r = await renderStructure(h(QaImageLightbox, {
    uri: URI, alt: "流程图", fileName: "flow.png", theme: darkTheme, compact: true, platform: "ios", onClose: vi.fn(),
  } as any));
  const root = r.root;
  const stage = one(root, "qa-image-lightbox-stage");
  const surface = one(root, "qa-image-lightbox-surface");
  const twoFinger = {
    nativeEvent: {
      touches: [{ pageX: 120, pageY: 200 }, { pageX: 240, pageY: 200 }],
      changedTouches: [{ pageX: 120, pageY: 200 }, { pageX: 240, pageY: 200 }],
    },
  };

  // 1x：不得挂 capture 拦截原生 ScrollView 捏合；即使直接调用 bubble 判定也必须拒绝。
  expect(stage.props.onStartShouldSetResponderCapture, "1x 不挂 start capture").toBeUndefined();
  expect(stage.props.onMoveShouldSetResponderCapture, "1x 不挂 move capture").toBeUndefined();
  expect(stage.props.onMoveShouldSetResponder?.(twoFinger) ?? false).toBe(false);
  expect(stage.props.onStartShouldSetResponder?.(twoFinger) ?? false).toBe(false);

  // 记录原生视口 390×844（iPhone 逻辑尺寸），供平移边界随缩放比计算。
  await act(async () => { stage.props.onLayout({ nativeEvent: { layout: { width: 390, height: 844 } } }); });

  // ＋ 从 100% 连续放大到 250%：每步真实改变 transform，不依赖原生命中手势。
  for (let i = 0; i < 6; i += 1) await press(one(root, "qa-image-lightbox-zoom-in"));
  expect(percentOf(root)).toBe("250%");
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 2.5 });

  // 放大后才挂 capture，但双指手势仍必须拒绝，平移权留给原生 ScrollView 捏合。
  expect(typeof stage.props.onStartShouldSetResponderCapture).toBe("function");
  expect(typeof stage.props.onMoveShouldSetResponderCapture).toBe("function");
  expect(stage.props.onStartShouldSetResponderCapture(twoFinger)).toBe(false);
  expect(stage.props.onMoveShouldSetResponderCapture(twoFinger)).toBe(false);
  expect(stage.props.onMoveShouldSetResponder(twoFinger)).toBe(false);

  // 单指大幅拖拽：平移不能把图片拖出视口，边界 = 视口溢出量的一半 = W*(zoom-1)/2 / H*(zoom-1)/2。
  await nativeDrag(root, { x: 200, y: 200 }, { x: 1400, y: 1400 });
  const dragged = transformOf(root, "qa-image-lightbox-surface");
  expect(dragged.scale).toBe(2.5);
  expect(dragged.translateX).toBeCloseTo((390 * (2.5 - 1)) / 2, 4);
  expect(dragged.translateY).toBeCloseTo((844 * (2.5 - 1)) / 2, 4);

  // 缩小到 125%：已有平移必须同步钳制到更窄的可视边界，不能残留 250% 的越界偏移。
  for (let i = 0; i < 5; i += 1) await press(one(root, "qa-image-lightbox-zoom-out"));
  expect(percentOf(root)).toBe("125%");
  const zoomedOut = transformOf(root, "qa-image-lightbox-surface");
  expect(zoomedOut.scale).toBe(1.25);
  expect(zoomedOut.translateX).toBeCloseTo((390 * (1.25 - 1)) / 2, 4);
  expect(zoomedOut.translateY).toBeCloseTo((844 * (1.25 - 1)) / 2, 4);

  // 百分比点击重置：回 100% 并清空平移。
  await press(one(root, "qa-image-lightbox-zoom-reset"));
  expect(percentOf(root)).toBe("100%");
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1 });

  // 原生双击（onTouchEnd 单指）：300ms 内两次 1x → 2.5x；再双击回 1x 并清平移。
  now += 500;
  await tapNativeSurface(one(root, "qa-image-lightbox-surface"));
  expect(transformOf(root, "qa-image-lightbox-surface").scale).toBe(1);
  now += 120;
  await tapNativeSurface(one(root, "qa-image-lightbox-surface"));
  expect(percentOf(root)).toBe("250%");
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 2.5 });
  await nativeDrag(root, { x: 200, y: 300 }, { x: 230, y: 270 });
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 30, translateY: -30, scale: 2.5 });
  now += 500;
  await tapNativeSurface(one(root, "qa-image-lightbox-surface"));
  now += 100;
  await tapNativeSurface(one(root, "qa-image-lightbox-surface"));
  expect(percentOf(root)).toBe("100%");
  expect(transformOf(root, "qa-image-lightbox-surface")).toEqual({ translateX: 0, translateY: 0, scale: 1 });

  // 多指触控结束绝不误判成双击。
  now += 500;
  await act(async () => {
    one(root, "qa-image-lightbox-surface").props.onTouchEnd({
      nativeEvent: { touches: [], changedTouches: [{ pageX: 150, pageY: 300 }, { pageX: 250, pageY: 300 }] },
    });
  });
  now += 80;
  await tapNativeSurface(one(root, "qa-image-lightbox-surface"));
  expect(transformOf(root, "qa-image-lightbox-surface").scale).toBe(1);

  assertCleanStructure(r.toJSON());
  await unmountStructure(r);
});
