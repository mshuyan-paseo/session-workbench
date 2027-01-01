import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * 会话工作台宿主设置（官方 @getpaseo/plugin defineSettings，0.22.4 宿主
 * PluginSettingsStore.register/read/write/reset 唯一契约）。
 *
 * R186：唯一旧布尔开关随 R125「提问未发卡 · 自检」提醒彻底退役，不做替代开关。
 * 历史设置文件中残留的旧开关字段（任意旧值/损坏值）一律被安全忽略，
 * 升级后不报错、不迁移、不写回，也不再影响任何提醒行为。
 *
 * R193（REQ-95，原型分支 fix/r191-kb-redesign）：新增默认关闭的诊断开关，
 * additive 默认值字段（旧存储 {} 解析为 false，version 保持 1 兼容）：
 *  - keyboardBeacon：键盘诊断信标。开启后专注页把构建标识/平台/Keyboard 事件/布局等
 *    结构化证据经 mobile.keyboard.beacon 写插件日志（脱敏+限频，绝不携带用户正文）。
 * 方案A（REQ-96）经用户拍板为完整实现：原生 iOS/Android 无条件走 SDK Modal 底部抽屉，
 * 不再设开关；桌面/移动 Web 保持 v0.8.13 内联输入，故无 composerSheet 字段。
 *
 * R265（session-workbench v0.9.10）：新增宿主级 Archify 主动配图模式，additive 默认值字段
 * （旧存储 {} / 仅含 keyboardBeacon / 仅含 R186 已退役旧字段均可无损解析，version 保持 1）：
 *  - archifyProactiveMode：仅向交互式顶层根会话注入 Archify 调用规则的宿主级开关；
 *    proactive（默认，高价值场景主动配图）/ on-demand（仅按需生成）/ off（关闭注入）。
 */
export const ARCHIFY_PROACTIVE_MODES = ["proactive", "on-demand", "off"] as const;
export type ArchifyProactiveMode = (typeof ARCHIFY_PROACTIVE_MODES)[number];

export const sessionWorkbenchSettings = defineSettings({
  id: "session-workbench",
  scope: "host",
  version: 1,
  schema: z.object({
    keyboardBeacon: z.boolean().default(false),
    archifyProactiveMode: z.enum(ARCHIFY_PROACTIVE_MODES).default("proactive"),
  }),
});

export type SessionWorkbenchSettingsValues = z.output<typeof sessionWorkbenchSettings.schema>;
