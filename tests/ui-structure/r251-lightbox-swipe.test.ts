import { describe, expect, test } from "vitest";
import * as Lightbox from "../../client/qa/qa-image-lightbox";

/**
 * R251 灯箱横滑纯函数判定器（先红后绿）：
 *  - 仅 zoom <= 1（原始比例 100%）且非多指手势时才允许横滑切图；
 *  - |dx| >= 48 且 |dx| >= |dy| * 1.4；
 *  - 列表顺序旧→新：右滑 dx>0 上一张（-1，要求 currentIndex>0），左滑 dx<0 下一张（+1，要求 currentIndex<totalCount-1）；
 *  - 放大、双指、纵向为主、位移不足或首尾边界一律 0。
 */

const L = Lightbox as any;

function delta(input: Record<string, unknown>) {
  expect(typeof L.resolveLightboxSwipeDelta, "必须导出纯函数 resolveLightboxSwipeDelta").toBe("function");
  return L.resolveLightboxSwipeDelta({
    dx: 0, dy: 0, zoom: 1, multiTouch: false, currentIndex: 1, totalCount: 3,
    ...input,
  });
}

describe("R251 resolveLightboxSwipeDelta 手势判定器", () => {
  test("R251-swipe-1 常量与方向约定：阈值 48 / 方向比 1.4；1x 左滑下一张 +1、右滑上一张 -1", () => {
    expect(L.LIGHTBOX_SWIPE_MIN_DX).toBe(48);
    expect(L.LIGHTBOX_SWIPE_DIRECTION_RATIO).toBe(1.4);
    expect(typeof L.resolveLightboxSwipeDelta).toBe("function");
    expect(delta({ dx: -48, dy: 0 })).toBe(1);
    expect(delta({ dx: -120, dy: 10 })).toBe(1);
    expect(delta({ dx: 48, dy: 0 })).toBe(-1);
    expect(delta({ dx: 120, dy: -10 })).toBe(-1);
    expect(delta({ dx: -200, dy: 100, zoom: 1 })).toBe(1);
  });

  test("R251-swipe-2 放大互斥：zoom > 1 的任何横滑都返回 0，绝不切图；仅有限 zoom <= 1 才放行", () => {
    for (const zoom of [1.0001, 1.25, 1.5, 2.5, 4, 99]) {
      expect(delta({ dx: -300, dy: 0, zoom }), `zoom=${zoom} 左滑`).toBe(0);
      expect(delta({ dx: 300, dy: 0, zoom }), `zoom=${zoom} 右滑`).toBe(0);
    }
    expect(delta({ dx: -100, dy: 0, zoom: 1 })).toBe(1);
    expect(delta({ dx: -100, dy: 0, zoom: 0.5 })).toBe(1);
    for (const zoom of [NaN, Infinity, -Infinity]) {
      expect(delta({ dx: -100, dy: 0, zoom }), `zoom=${String(zoom)} 非法值`).toBe(0);
    }
  });

  test("R251-swipe-3 多指手势永不误触：multiTouch=true 即使 1x 大位移横滑也返回 0", () => {
    expect(delta({ dx: -300, dy: 0, multiTouch: true })).toBe(0);
    expect(delta({ dx: 300, dy: 0, multiTouch: true })).toBe(0);
    expect(delta({ dx: -300, dy: 0, multiTouch: false })).toBe(1);
    expect(delta({ dx: -300, dy: 0, multiTouch: undefined as any })).toBe(1);
  });

  test("R251-swipe-4 位移与方向阈值：不足 48 或纵向为主/斜向不达 1.4 倍一律 0，等于边界放行", () => {
    expect(delta({ dx: -47.99, dy: 0 })).toBe(0);
    expect(delta({ dx: 47.99, dy: 0 })).toBe(0);
    expect(delta({ dx: -48, dy: 0 })).toBe(1);
    expect(delta({ dx: 60, dy: 80 })).toBe(0);
    expect(delta({ dx: -60, dy: -80 })).toBe(0);
    expect(delta({ dx: 60, dy: 43 })).toBe(0); // 60 < 43*1.4=60.2
    expect(delta({ dx: -70, dy: 50 })).toBe(1); // 70 >= 70 边界
    expect(delta({ dx: 70, dy: -50 })).toBe(-1);
    expect(delta({ dx: -48, dy: 35 })).toBe(0); // 48*5=240 < 35*7=245，斜向不达 1.4 倍
    expect(delta({ dx: 0, dy: 0 })).toBe(0);
    expect(delta({ dx: NaN, dy: 0 })).toBe(0);
    expect(delta({ dx: -100, dy: NaN })).toBe(0);
    expect(delta({ dx: -Infinity, dy: 0 })).toBe(0);
    expect(delta({ dx: -100, dy: Infinity })).toBe(0);
  });

  test("R251-swipe-5 首尾边界钳制：首张右滑与末张左滑一律 0，中间位置按方向返回 ±1", () => {
    expect(delta({ dx: 100, currentIndex: 0, totalCount: 3 })).toBe(0);
    expect(delta({ dx: 100, currentIndex: 1, totalCount: 3 })).toBe(-1);
    expect(delta({ dx: -100, currentIndex: 1, totalCount: 3 })).toBe(1);
    expect(delta({ dx: -100, currentIndex: 2, totalCount: 3 })).toBe(0);
    for (const totalCount of [1, 0, -3, 2.5, NaN, Infinity]) {
      expect(delta({ dx: -200, currentIndex: 0, totalCount }), `totalCount=${String(totalCount)}`).toBe(0);
      expect(delta({ dx: 200, currentIndex: 0, totalCount }), `totalCount=${String(totalCount)} 右滑`).toBe(0);
    }
    for (const currentIndex of [-1, 3, 5, 1.5, NaN, Infinity]) {
      expect(delta({ dx: -200, currentIndex, totalCount: 3 }), `currentIndex=${String(currentIndex)}`).toBe(0);
    }
    expect(delta({ dx: 100, currentIndex: 0, totalCount: 2 })).toBe(0);
    expect(delta({ dx: -100, currentIndex: 0, totalCount: 2 })).toBe(1);
    expect(delta({ dx: 100, currentIndex: 1, totalCount: 2 })).toBe(-1);
    expect(delta({ dx: -100, currentIndex: 1, totalCount: 2 })).toBe(0);
  });

  test("R251-error-message 失败态中文提示映射：四类封闭错误均有清晰可读文案", () => {
    expect(typeof L.lightboxErrorMessage, "必须导出 lightboxErrorMessage").toBe("function");
    expect(L.lightboxErrorMessage("TOO_LARGE")).toMatch(/图片过大/);
    expect(L.lightboxErrorMessage("UNSUPPORTED")).toMatch(/不支持/);
    expect(L.lightboxErrorMessage("NOT_ALLOWED")).toMatch(/不可访问|无法访问/);
    expect(L.lightboxErrorMessage("NOT_FOUND")).toMatch(/不存在|已删除/);
    expect(L.lightboxErrorMessage("WHATEVER")).toMatch(/加载失败|不可用|无法/);
    expect(L.lightboxErrorMessage(null)).toMatch(/加载失败|不可用|无法/);
  });
});
