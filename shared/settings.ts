import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * 会话工作台宿主设置（官方 @getpaseo/plugin defineSettings，0.22.4 宿主
 * PluginSettingsStore.register/read/write/reset 唯一契约）。
 *
 * R125 新增提问未发卡守卫开关：默认开启；宿主未写入设置文件时由 Zod 默认值补全，
 * 持久化于宿主的插件设置目录，不占用或改写任何 agent.metadata。
 */
export const sessionWorkbenchSettings = defineSettings({
  id: "session-workbench",
  scope: "host",
  version: 1,
  schema: z.object({
    askWithoutCardGuard: z.boolean().default(true),
  }),
});

export type SessionWorkbenchSettingsValues = z.output<typeof sessionWorkbenchSettings.schema>;

/** 与宿主 PluginSettings.read() 返回值结构兼容的最小入参（测试替身可直接构造）。 */
export type SessionWorkbenchSettingsState =
  | { status: "ready"; revision: string; values: SessionWorkbenchSettingsValues }
  | { status: "invalid"; revision: string; error: string };

/**
 * R125 开关唯一判定：仅当宿主状态 ready 且显式 askWithoutCardGuard === false 时关闭；
 * 缺失/未初始化/损坏（invalid）一律按默认开启，避免存储异常静默吞掉守卫。
 */
export function isAskWithoutCardGuardEnabled(state: SessionWorkbenchSettingsState | null | undefined): boolean {
  if (!state || state.status !== "ready") return true;
  return state.values?.askWithoutCardGuard !== false;
}
