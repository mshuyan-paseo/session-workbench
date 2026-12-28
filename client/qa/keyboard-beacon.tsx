import { useCallback, useEffect, useRef } from "react";
import { Dimensions, Keyboard, Platform } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { createBeaconRateLimiter, keyboardBeaconRpc, type KeyboardBeaconReport } from "../../shared/keyboard-beacon.ts";
import { SW_CLIENT_BUILD } from "../../shared/build-info.ts";
import { qaKeyboardEventNames } from "./qa-keyboard-inset.ts";

/**
 * R193 键盘诊断信标（REQ-95，仅宿主设置 keyboardBeacon=true 时生效，默认关闭）。
 *
 * 独立于 useKeyboardInset 再订阅一份公开 RN Keyboard 事件：即使生产 hook 的订阅/解析有问题，
 * 信标也能把"事件到底有没有到达插件 JS"的原始证据（名称/height/screenY/时间）经既有插件 RPC
 * 写进插件日志。另上报构建标识、Platform.OS、window/screen 尺寸、根与底栏 onLayout、hook 解析结果。
 *
 * 隐私：只发结构化数值与固定短标识，绝不携带用户正文/批注/图片；detail 服务端再脱敏。
 * 限频：全局滑动窗口 + 同名事件最小间隔，防事件风暴；卸载立即释放全部订阅。
 */

export interface KeyboardBeaconResolution {
  paddingBottom: number;
  keyboardHeight: number;
  active: boolean;
  alreadyAdjusted: boolean;
  source: string;
}

const BEACON_EVENT_MIN_INTERVAL_MS = 250;
const BEACON_LAYOUT_MIN_INTERVAL_MS = 250;

function readDimension(kind: "window" | "screen"): { width: number; height: number } {
  try {
    const value = Dimensions?.get?.(kind) as { width?: unknown; height?: unknown } | undefined;
    const width = typeof value?.width === "number" && Number.isFinite(value.width) ? value.width : 0;
    const height = typeof value?.height === "number" && Number.isFinite(value.height) ? value.height : 0;
    return { width, height };
  } catch {
    return { width: 0, height: 0 };
  }
}

export function useKeyboardBeacon(options: {
  enabled: boolean;
  screen: string;
  resolution?: KeyboardBeaconResolution;
}): { reportLayout: (name: string, layout: { x?: number; y?: number; width?: number; height?: number }) => void } {
  const { enabled, screen, resolution } = options;
  const rpc = useRpc(keyboardBeaconRpc);
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const limiterRef = useRef<ReturnType<typeof createBeaconRateLimiter> | null>(null);
  if (limiterRef.current === null) limiterRef.current = createBeaconRateLimiter({ capacity: 120, windowMs: 60_000 });
  const lastEventAtRef = useRef(new Map<string, number>());
  const lastLayoutAtRef = useRef(new Map<string, number>());
  const lastResolutionRef = useRef<string>("");

  const send = useCallback((report: Omit<KeyboardBeaconReport, "build" | "platform" | "at">) => {
    if (!enabledRef.current) return;
    if (!limiterRef.current!.allow()) return;
    const payload: KeyboardBeaconReport = {
      build: SW_CLIENT_BUILD,
      platform: Platform?.OS === "ios" || Platform?.OS === "android" || Platform?.OS === "web" ? Platform.OS : "web",
      at: Date.now(),
      ...report,
    };
    try {
      void Promise.resolve(rpcRef.current(payload)).catch(() => { /* 信标尽力而为，绝不反压交互 */ });
    } catch { /* 同上 */ }
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    const platform = typeof Platform?.OS === "string" ? Platform.OS : "";
    const win = readDimension("window");
    const scr = readDimension("screen");
    send({
      kind: "open",
      name: screen,
      width: win.width,
      height: win.height,
      detail: `screen=${scr.width}x${scr.height}`,
    });
    const subs: Array<{ remove?: () => void }> = [];
    const keyboardObject = Keyboard as unknown as { addListener?: (name: string, handler: (event: any) => void) => { remove?: () => void } | undefined };
    if (keyboardObject && typeof keyboardObject.addListener === "function") {
      for (const eventName of qaKeyboardEventNames(platform)) {
        try {
          const sub = keyboardObject.addListener(eventName, (event: any) => {
            const now = Date.now();
            const last = lastEventAtRef.current.get(eventName) ?? 0;
            if (now - last < BEACON_EVENT_MIN_INTERVAL_MS) return;
            lastEventAtRef.current.set(eventName, now);
            const coords = event?.endCoordinates;
            const height = typeof coords?.height === "number" && Number.isFinite(coords.height) ? coords.height : undefined;
            const screenY = typeof coords?.screenY === "number" && Number.isFinite(coords.screenY) ? coords.screenY : undefined;
            send({ kind: "keyboard", name: eventName, ...(height !== undefined ? { height } : {}), ...(screenY !== undefined ? { screenY } : {}) });
          });
          if (sub && typeof sub === "object") subs.push(sub);
        } catch { /* 单事件不可用不拖垮其它监听 */ }
      }
      send({ kind: "subscription", name: screen, value: subs.length, detail: `events=${qaKeyboardEventNames(platform).length}` });
    } else {
      send({ kind: "subscription", name: screen, value: 0, detail: "addListener-missing" });
    }
    let resizeSub: { remove?: () => void } | undefined;
    try {
      if (Dimensions && typeof Dimensions.addEventListener === "function") {
        resizeSub = Dimensions.addEventListener("change", (event: any) => {
          const next = readDimension("window");
          const fromEvent = event?.window;
          const width = typeof fromEvent?.width === "number" ? fromEvent.width : next.width;
          const height = typeof fromEvent?.height === "number" ? fromEvent.height : next.height;
          send({ kind: "window", name: screen, width, height });
        }) as unknown as { remove?: () => void };
      }
    } catch { /* 老宿主无 Dimensions.addEventListener 时静默降级 */ }
    return () => {
      for (const sub of subs) { try { sub.remove?.(); } catch { /* ignore */ } }
      try { resizeSub?.remove?.(); } catch { /* ignore */ }
    };
  }, [enabled, screen, send]);

  useEffect(() => {
    if (!enabled || !resolution) return;
    const signature = `${resolution.paddingBottom}|${resolution.keyboardHeight}|${resolution.active}|${resolution.alreadyAdjusted}|${resolution.source}`;
    if (lastResolutionRef.current === signature) return;
    lastResolutionRef.current = signature;
    send({
      kind: "resolution",
      name: screen,
      value: resolution.paddingBottom,
      height: resolution.keyboardHeight,
      detail: `active=${resolution.active},already=${resolution.alreadyAdjusted},source=${resolution.source}`,
    });
  }, [enabled, resolution, screen, send]);

  const reportLayout = useCallback((name: string, layout: { x?: number; y?: number; width?: number; height?: number }) => {
    if (!enabledRef.current) return;
    const now = Date.now();
    const last = lastLayoutAtRef.current.get(name) ?? 0;
    if (now - last < BEACON_LAYOUT_MIN_INTERVAL_MS) return;
    lastLayoutAtRef.current.set(name, now);
    const height = typeof layout?.height === "number" && Number.isFinite(layout.height) ? layout.height : undefined;
    const width = typeof layout?.width === "number" && Number.isFinite(layout.width) ? layout.width : undefined;
    const y = typeof layout?.y === "number" && Number.isFinite(layout.y) ? layout.y : undefined;
    send({ kind: "layout", name, ...(height !== undefined ? { height } : {}), ...(width !== undefined ? { width } : {}), ...(y !== undefined ? { y } : {}) });
  }, [send]);

  return { reportLayout };
}