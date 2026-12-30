import { afterEach, describe, expect, test } from "vitest";
import * as ReactNative from "react-native";
import * as LightboxModule from "../../client/qa/qa-image-lightbox";

/**
 * R249 纯函数单测（先红后绿）：
 * 手机原生灯箱右上角关闭按钮必须按平台顶部安全区下移，Web/桌面保持 0 偏移；
 * 安全区来源按严格优先级解析并把异常宿主值挡在组件之外，零 DOM、零副作用。
 */

const mod = LightboxModule as any;
const RN: any = ReactNative;

function installStatusBar(value: unknown, throwing = false): void {
  Object.defineProperty(RN, "StatusBar", {
    configurable: true,
    enumerable: true,
    get() {
      if (throwing) throw new Error("host StatusBar getter exploded");
      return value;
    },
  });
}

afterEach(() => {
  try {
    delete RN.StatusBar;
  } catch {
    /* best effort cleanup for host mock namespace */
  }
});

describe("R249 顶部安全区纯函数", () => {
  test("R249 常量：iOS 兜底 62（灵动岛 59+3）、Android 36、安全上限 120", () => {
    expect(mod.QA_IMAGE_NATIVE_IOS_TOP_INSET_FALLBACK).toBe(62);
    expect(mod.QA_IMAGE_NATIVE_ANDROID_TOP_INSET_FALLBACK).toBe(36);
    expect(mod.QA_IMAGE_MAX_TOP_SAFE_AREA_INSET).toBe(120);
  });

  test("R249 extractLayoutSafeAreaTop：优先 safeAreaInsets.top，其次 insets.top，仅接受有限非负数并钳制到 [0,120]", () => {
    const extract = mod.extractLayoutSafeAreaTop;
    expect(typeof extract).toBe("function");
    expect(extract({ safeAreaInsets: { top: 59 } })).toBe(59);
    expect(extract({ insets: { top: 36 } })).toBe(36);
    expect(extract({ safeAreaInsets: { top: 59 }, insets: { top: 99 } })).toBe(59);
    expect(extract({ safeAreaInsets: {}, insets: { top: 20 } })).toBe(20);
    expect(extract({ safeAreaInsets: { top: null }, insets: { top: 20 } })).toBe(20);
    expect(extract({ safeAreaInsets: { top: 0 }, insets: { top: 20 } })).toBe(0);
    expect(extract({ safeAreaInsets: { top: 47.5 } })).toBe(47.5);
    expect(extract({ safeAreaInsets: { top: 120 } })).toBe(120);
    expect(extract({ safeAreaInsets: { top: 200 } })).toBe(120);
    expect(extract({ insets: { top: 130.5 } })).toBe(120);
  });

  test("R249 extractLayoutSafeAreaTop：缺失/非法/负值/异常 getter 一律返回 null 不抛错", () => {
    const extract = mod.extractLayoutSafeAreaTop;
    expect(typeof extract).toBe("function");
    for (const bad of [null, undefined, 0, 59, "59", true, [], {}, { safeAreaInsets: null }, { safeAreaInsets: {} }, { insets: {} }]) {
      expect(extract(bad), `layout=${String(bad)}`).toBeNull();
    }
    for (const value of [-1, -0.01, NaN, Infinity, -Infinity, "59", {}, []]) {
      expect(extract({ safeAreaInsets: { top: value } }), `safeAreaInsets.top=${String(value)}`).toBeNull();
      expect(extract({ insets: { top: value } }), `insets.top=${String(value)}`).toBeNull();
    }
    const throwingTop = { get safeAreaInsets() { throw new Error("safeAreaInsets getter exploded"); } };
    const throwingInsets = { get insets() { throw new Error("insets getter exploded"); } };
    const throwingTopValue = { safeAreaInsets: { get top() { throw new Error("top getter exploded"); } } };
    const hostileProxy = new Proxy({}, { get() { throw new Error("proxy get exploded"); } });
    for (const hostile of [throwingTop, throwingInsets, throwingTopValue, hostileProxy]) {
      expect(() => extract(hostile)).not.toThrow();
      expect(extract(hostile)).toBeNull();
    }
  });

  test("R249 resolveLightboxTopInset：Web/桌面/未知平台恒为 0，任何安全区输入都不抬高偏移", () => {
    const resolve = mod.resolveLightboxTopInset;
    expect(typeof resolve).toBe("function");
    for (const platform of ["web", "desktop", "windows", "macos", "linux", "Web", undefined, null, "", 123]) {
      expect(resolve({
        platform,
        safeAreaTop: 59,
        layout: { safeAreaInsets: { top: 59 } },
        statusBarHeight: 44,
      }), `platform=${String(platform)}`).toBe(0);
    }
  });

  test("R249 resolveLightboxTopInset iOS：显式 safeAreaTop > 正数 layout > 兜底 62；layout 为 0/缺失/异常绝不回落 0", () => {
    const resolve = mod.resolveLightboxTopInset;
    expect(typeof resolve).toBe("function");
    const ios = { platform: "ios" };
    // 默认与缺失 layout/异常 layout 均走 62pt 兜底（覆盖灵动岛 59pt + 3pt 余量）。
    expect(resolve(ios)).toBe(62);
    expect(resolve({ ...ios, layout: undefined })).toBe(62);
    expect(resolve({ ...ios, layout: null })).toBe(62);
    expect(resolve({ ...ios, layout: {} })).toBe(62);
    expect(resolve({ ...ios, layout: { safeAreaInsets: {}, insets: {} } })).toBe(62);
    // 宿主提供正值时优先采用并钳制上限。
    expect(resolve({ ...ios, layout: { safeAreaInsets: { top: 59 } } })).toBe(59);
    expect(resolve({ ...ios, layout: { insets: { top: 47 } } })).toBe(47);
    expect(resolve({ ...ios, layout: { safeAreaInsets: { top: 59 }, insets: { top: 99 } } })).toBe(59);
    expect(resolve({ ...ios, layout: { safeAreaInsets: { top: 200 } } })).toBe(120);
    // 显式 safeAreaTop 优先于 layout，0 是合法显式值，越界钳制，非法值忽略后回落 layout 或兜底。
    expect(resolve({ ...ios, safeAreaTop: 59, layout: { safeAreaInsets: { top: 70 } } })).toBe(59);
    expect(resolve({ ...ios, safeAreaTop: 0, layout: { safeAreaInsets: { top: 59 } } })).toBe(0);
    expect(resolve({ ...ios, safeAreaTop: 200 })).toBe(120);
    expect(resolve({ ...ios, safeAreaTop: -1, layout: { safeAreaInsets: { top: 59 } } })).toBe(59);
    expect(resolve({ ...ios, safeAreaTop: NaN, layout: { safeAreaInsets: { top: 59 } } })).toBe(59);
    expect(resolve({ ...ios, safeAreaTop: Infinity, layout: { safeAreaInsets: { top: 59 } } })).toBe(59);
    expect(resolve({ ...ios, safeAreaTop: "59", layout: { safeAreaInsets: { top: 47 } } })).toBe(47);
    // layout 的 0/负值/非有限值不是可用正数 -> 不得回落 0，而是 62 兜底。
    expect(resolve({ ...ios, layout: { safeAreaInsets: { top: 0 } } })).toBe(62);
    expect(resolve({ ...ios, layout: { insets: { top: 0 } } })).toBe(62);
    expect(resolve({ ...ios, layout: { safeAreaInsets: { top: -5 } } })).toBe(62);
    expect(resolve({ ...ios, layout: { safeAreaInsets: { top: NaN } } })).toBe(62);
    expect(resolve({ ...ios, layout: { safeAreaInsets: { top: Infinity } } })).toBe(62);
    // iOS 不读取 Android StatusBar，只认显式/布局/62。
    installStatusBar({ currentHeight: 44 });
    expect(resolve({ ...ios, statusBarHeight: 44 })).toBe(62);
  });

  test("R249 resolveLightboxTopInset Android：显式 safeAreaTop > 正数 layout > 正数有限 statusBarHeight > 兜底 36", () => {
    const resolve = mod.resolveLightboxTopInset;
    expect(typeof resolve).toBe("function");
    const android = { platform: "android" };
    expect(resolve(android)).toBe(36);
    // 显式值优先且钳制；显式 0 有效，显式非法值忽略。
    expect(resolve({ ...android, safeAreaTop: 24, layout: { safeAreaInsets: { top: 40 } }, statusBarHeight: 44 })).toBe(24);
    expect(resolve({ ...android, safeAreaTop: 0, layout: { safeAreaInsets: { top: 40 } }, statusBarHeight: 44 })).toBe(0);
    expect(resolve({ ...android, safeAreaTop: 999 })).toBe(120);
    expect(resolve({ ...android, safeAreaTop: -2, layout: { safeAreaInsets: { top: 40 } }, statusBarHeight: 44 })).toBe(40);
    expect(resolve({ ...android, safeAreaTop: NaN, statusBarHeight: 44 })).toBe(44);
    expect(resolve({ ...android, safeAreaTop: "24", statusBarHeight: 44 })).toBe(44);
    // layout 正值优先于 statusBarHeight，并遵守 120 上限。
    expect(resolve({ ...android, layout: { safeAreaInsets: { top: 40 } }, statusBarHeight: 44 })).toBe(40);
    expect(resolve({ ...android, layout: { insets: { top: 37 } }, statusBarHeight: 44 })).toBe(37);
    expect(resolve({ ...android, layout: { safeAreaInsets: { top: 200 } }, statusBarHeight: 44 })).toBe(120);
    // layout 为 0/异常时继续用正数有限 statusBarHeight。
    expect(resolve({ ...android, layout: { safeAreaInsets: { top: 0 } }, statusBarHeight: 44 })).toBe(44);
    expect(resolve({ ...android, layout: { safeAreaInsets: { top: NaN } }, statusBarHeight: 44 })).toBe(44);
    expect(resolve({ ...android, layout: { safeAreaInsets: { top: Infinity } }, statusBarHeight: 44 })).toBe(44);
    // 显式 statusBarHeight 正值采用并钳制；0/负数/非有限/非数值全部回落 36。
    expect(resolve({ ...android, statusBarHeight: 44 })).toBe(44);
    expect(resolve({ ...android, statusBarHeight: 200 })).toBe(120);
    for (const bad of [0, -1, -Infinity, NaN, Infinity, null, "44", {}]) {
      expect(resolve({ ...android, statusBarHeight: bad }), `statusBarHeight=${String(bad)}`).toBe(36);
    }
  });

  test("R249 resolveLightboxTopInset Android 默认读取 ReactNative.StatusBar.currentHeight：正值采用，0/缺失/异常 getter 回落 36", () => {
    const resolve = mod.resolveLightboxTopInset;
    expect(typeof resolve).toBe("function");
    installStatusBar({ currentHeight: 44 });
    expect(resolve({ platform: "android" })).toBe(44);
    // 显式 statusBarHeight 存在时不读取宿主默认值。
    installStatusBar({ currentHeight: 44 });
    expect(resolve({ platform: "android", statusBarHeight: NaN })).toBe(36);
    installStatusBar({ currentHeight: 0 });
    expect(resolve({ platform: "android" })).toBe(36);
    installStatusBar({ currentHeight: -8 });
    expect(resolve({ platform: "android" })).toBe(36);
    installStatusBar({ currentHeight: Infinity });
    expect(resolve({ platform: "android" })).toBe(36);
    installStatusBar({ currentHeight: 200 });
    expect(resolve({ platform: "android" })).toBe(120);
    installStatusBar(undefined);
    expect(resolve({ platform: "android" })).toBe(36);
    installStatusBar(undefined, true);
    expect(() => resolve({ platform: "android" })).not.toThrow();
    expect(resolve({ platform: "android" })).toBe(36);
    // 显式正值可用且无需触碰会抛错的宿主 getter。
    expect(resolve({ platform: "android", statusBarHeight: 42 })).toBe(42);
    delete RN.StatusBar;
    expect(resolve({ platform: "android" })).toBe(36);
  });

  test("R249 r2 F1：宿主 StatusBar.currentHeight=44/200 存在时显式 statusBarHeight:null 不穿透，仍返回 Android 兜底 36 且紧凑 closeTop=48", () => {
    const resolve = mod.resolveLightboxTopInset;
    const closeTop = mod.resolveLightboxCloseTop;
    expect(typeof resolve).toBe("function");
    expect(typeof closeTop).toBe("function");
    for (const hostHeight of [44, 200]) {
      installStatusBar({ currentHeight: hostHeight });
      // 缺省 undefined 才允许回读宿主默认值（44 采用、200 钳制 120）。
      expect(resolve({ platform: "android" }), `undefined 仍回读 host=${hostHeight}`).toBe(Math.min(hostHeight, 120));
      // 显式 null 是调用方明确给出的非法值，绝不穿透到宿主 StatusBar.currentHeight。
      expect(resolve({ platform: "android", statusBarHeight: null }), `null 不穿透 host=${hostHeight}`).toBe(36);
      expect(closeTop({ platform: "android", compact: true, statusBarHeight: null }), `null 紧凑 closeTop host=${hostHeight}`).toBe(48);
      expect(closeTop({ platform: "android", compact: false, statusBarHeight: null }), `null 常规 closeTop host=${hostHeight}`).toBe(54);
      // layout 为 0/缺失时同样不能穿透宿主；正数 layout 仍按更高优先级生效。
      expect(resolve({ platform: "android", statusBarHeight: null, layout: { safeAreaInsets: { top: 0 } } })).toBe(36);
      expect(resolve({ platform: "android", statusBarHeight: null, layout: { safeAreaInsets: { top: 40 } } })).toBe(40);
      // 其他显式非正数/非法值也不穿透；显式正数正常采用且不读宿主。
      for (const bad of [0, -1, NaN, Infinity, -Infinity, "44", {}]) {
        expect(resolve({ platform: "android", statusBarHeight: bad as any }), `显式 ${String(bad)} 不穿透 host=${hostHeight}`).toBe(36);
      }
      expect(resolve({ platform: "android", statusBarHeight: 42 })).toBe(42);
    }
  });

  test("R249 resolveLightboxCloseTop：顶部安全区 +（紧凑 12 / 常规 18），iPhone 默认 74、宿主 59 为 71、桌面 18、Web 紧凑 12", () => {
    const closeTop = mod.resolveLightboxCloseTop;
    expect(typeof closeTop).toBe("function");
    expect(closeTop({ platform: "ios", compact: true })).toBe(74);
    expect(closeTop({ platform: "ios", compact: false })).toBe(80);
    expect(closeTop({ platform: "ios" })).toBe(80);
    expect(closeTop({ platform: "ios", compact: true, layout: { safeAreaInsets: { top: 59 } } })).toBe(71);
    expect(closeTop({ platform: "ios", compact: false, layout: { safeAreaInsets: { top: 59 } } })).toBe(77);
    expect(closeTop({ platform: "ios", compact: true, layout: { safeAreaInsets: { top: 0 } } })).toBe(74);
    expect(closeTop({ platform: "ios", compact: true, layout: { safeAreaInsets: { top: NaN } } })).toBe(74);
    expect(closeTop({ platform: "ios", compact: true, safeAreaTop: 59 })).toBe(71);
    expect(closeTop({ platform: "ios", compact: true, layout: { safeAreaInsets: { top: 59 } }, safeAreaTop: 0 })).toBe(12);
    expect(closeTop({ platform: "android", compact: true })).toBe(48);
    expect(closeTop({ platform: "android", compact: false })).toBe(54);
    expect(closeTop({ platform: "android", compact: true, statusBarHeight: 44 })).toBe(56);
    installStatusBar({ currentHeight: 44 });
    expect(closeTop({ platform: "android", compact: true })).toBe(56);
    expect(closeTop({ platform: "web", compact: false })).toBe(18);
    expect(closeTop({ platform: "desktop", compact: false })).toBe(18);
    expect(closeTop({ platform: "web", compact: true })).toBe(12);
    expect(closeTop({ platform: "web", compact: true, safeAreaTop: 59, layout: { safeAreaInsets: { top: 59 } } })).toBe(12);
  });
});
