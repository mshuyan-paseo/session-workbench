import { Text, View } from "react-native";
import { Toggle } from "@getpaseo/plugin/client/ui";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { sessionWorkbenchSettings } from "../../shared/settings.ts";

/**
 * R193 诊断设置页（REQ-95）：键盘诊断信标开关，默认关闭。
 * 开启后专注页把构建标识/平台/Keyboard 事件/布局等结构化证据写插件日志（脱敏+限频，
 * 绝不携带用户正文）；用于真机取证，平时保持关闭。
 * 方案A（REQ-96）经用户拍板为完整实现，原生无条件走抽屉，不在此设开关。
 */
export function DiagnosticsSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(sessionWorkbenchSettings);
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const values = settings.status === "ready" ? settings.values : { keyboardBeacon: false };
  const save = (patch: { keyboardBeacon?: boolean }) => {
    if (settings.status !== "ready") return;
    void settings.save({ ...values, ...patch }, settings.revision);
  };
  return (
    <View style={{ padding: layout.compact ? 16 : 24, gap: 14, backgroundColor: c.surface0 }}>
      <Text style={{ color: c.foreground, fontSize: base, lineHeight: base + 7, fontWeight: "600" }}>诊断（默认关闭）</Text>
      <Toggle
        title="键盘诊断信标"
        icon="Bug"
        value={values.keyboardBeacon === true}
        onValueChange={({ value }) => save({ keyboardBeacon: value === true })}
      />
      <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 5 }}>
        开启后，问答专注页会把客户端构建标识（revision）、平台、收到的每个键盘事件（名称/高度/坐标/时间）与布局数值经插件 RPC 写进插件日志，用于真机取证。只上报结构化数值，绝不携带聊天正文、批注或图片；限频上报，平时请保持关闭。
      </Text>
    </View>
  );
}