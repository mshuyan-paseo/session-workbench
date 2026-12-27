import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * 会话工作台宿主设置（官方 @getpaseo/plugin defineSettings，0.22.4 宿主
 * PluginSettingsStore.register/read/write/reset 唯一契约）。
 *
 * R186：唯一旧布尔开关随 R125「提问未发卡 · 自检」提醒彻底退役，不做替代开关。
 * 仍保留同一 id/scope/version 的宿主设置定义，但 schema 为严格空对象；Zod 默认剥离未知键，
 * 因此历史设置文件中残留的旧开关字段（任意旧值/损坏值）一律被安全忽略为 {}，
 * 升级后不报错、不迁移、不写回，也不再影响任何提醒行为。
 */
export const sessionWorkbenchSettings = defineSettings({
  id: "session-workbench",
  scope: "host",
  version: 1,
  schema: z.object({}),
});

export type SessionWorkbenchSettingsValues = z.output<typeof sessionWorkbenchSettings.schema>;
