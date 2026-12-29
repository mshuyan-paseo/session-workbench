import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * R193 键盘诊断信标契约（REQ-95）。
 *
 * 目的：v0.8.12（KAV）与 v0.8.13（公开 RN Keyboard 事件）两轮真机修复均失败，且宿主自身
 * 从不消费 RN Keyboard 事件通道（主聊天走 RNKC+Reanimated 原生驱动）。静态源码无法判定
 * 真机上事件是否到达插件，本信标把决定性证据经既有插件 RPC 写进插件日志：
 * 客户端构建标识、Platform.OS、每个 Keyboard 事件（名称/height/screenY/时间）、根与底栏
 * onLayout、window 尺寸、hook 解析结果。
 *
 * 隐私与限频：载荷只允许结构化数值与固定枚举/短标识；detail 上限 160 字符且服务端经
 * sanitizeText 遮罩；未知键一律拒绝（杜绝正文夹带）。客户端与服务端双重限频。
 * 仅当宿主设置 keyboardBeacon=true（默认 false）时客户端才上报。
 */

export const KEYBOARD_BEACON_KINDS = ["open", "keyboard", "layout", "window", "subscription", "resolution"] as const;
export type KeyboardBeaconKind = (typeof KEYBOARD_BEACON_KINDS)[number];

export const KEYBOARD_BEACON_REPORT_KEYS = [
  "build", "platform", "kind", "name", "height", "screenY", "width", "y", "value", "at", "detail",
] as const;

export const keyboardBeaconReportSchema = z.object({
  /** 客户端 bundle 内嵌构建标识（版本+Git short SHA，shared/build-info.ts 自动 stamped）。 */
  build: z.string().regex(/^\d+\.\d+\.\d+\+[A-Za-z0-9._-]{1,40}$/),
  /** Platform.OS 原值，限定枚举。 */
  platform: z.enum(["ios", "android", "web"]),
  kind: z.enum(KEYBOARD_BEACON_KINDS),
  /** 事件名或节点 testID 等固定短标识（安全字符集），绝不携带用户正文。 */
  name: z.string().regex(/^[A-Za-z0-9_.:-]{1,48}$/).optional(),
  height: z.number().finite().optional(),
  screenY: z.number().finite().optional(),
  width: z.number().finite().optional(),
  y: z.number().finite().optional(),
  /** 解析结果数值（如根 paddingBottom）。 */
  value: z.number().finite().optional(),
  /** 客户端毫秒时间戳。 */
  at: z.number().int().nonnegative(),
  /** 结构化短说明（安全字符集，如 subs=6 / active=true,source=native），服务端仍会逐字段脱敏。 */
  detail: z.string().regex(/^[A-Za-z0-9_=.,:xX-]{0,160}$/).optional(),
}).strict();

export type KeyboardBeaconReport = z.infer<typeof keyboardBeaconReportSchema>;

export const keyboardBeaconRpc = defineRpc({
  name: "mobile.keyboard.beacon",
  input: keyboardBeaconReportSchema,
  output: z.object({ ok: z.literal(true) }),
  permissions: ["daemon.manage"],
});

/**
 * 滑动窗口限频器（纯函数，可注入时钟）：窗口内最多 capacity 次，超额丢弃。
 * 客户端用它防事件风暴，服务端用它防日志洪水。
 */
export function createBeaconRateLimiter(options: { capacity: number; windowMs: number; now?: () => number }): { allow: () => boolean } {
  const capacity = Math.max(1, Math.floor(options.capacity));
  const windowMs = Math.max(1, options.windowMs);
  const now = options.now ?? (() => Date.now());
  const hits: number[] = [];
  return {
    allow() {
      const t = now();
      while (hits.length > 0 && t - hits[0] >= windowMs) hits.shift();
      if (hits.length >= capacity) return false;
      hits.push(t);
      return true;
    },
  };
}
