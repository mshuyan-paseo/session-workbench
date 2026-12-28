import { Text, View } from "react-native";
import { SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { sessionWorkbenchSettings } from "../../shared/settings.ts";

/**
 * R193 诊断设置页（REQ-95；返工#1 MF-02 改用宿主设置开关 SettingsSwitch）。
 * 键盘诊断信标开关，默认关闭。开启后专注页把构建标识/平台/Keyboard 事件/布局等结构化证据
 * 写插件日志（脱敏+限频，绝不携带用户正文）；用于真机取证，平时保持关闭。
 * 方案A（REQ-96）经用户拍板为完整实现，原生无条件走抽屉，不在此设开关。
 * 控件契约：SDK v0.22.4 SettingsSwitchProps = SettingsRowProps{label,hint?,...} +
 * {value:boolean, onValueChange(value:boolean), disabled?}（ui.d.ts:83-140），
 * 而非作曲家工具栏 Toggle（composer-controls，仅图标、无设置开关语义）。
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
      <SettingsSection title="诊断" info="真机取证开关，默认关闭；平时请保持关闭。">
        <SettingsSwitch
          testID="sw-beacon-switch"
          label="键盘诊断信标"
          hint="开启后，问答专注页把客户端构建标识（revision）、平台、收到的每个键盘事件（名称/高度/坐标/时间）与布局数值经插件 RPC 写进插件日志。只上报结构化数值，绝不携带聊天正文、批注或图片；限频上报。"
          value={values.keyboardBeacon === true}
          onValueChange={(next: boolean) => save({ keyboardBeacon: next === true })}
        />
      </SettingsSection>
      <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 5 }}>
        方案A（原生底部抽屉输入）为已拍板的完整实现，无开关；桌面/移动 Web 保持内联输入。
      </Text>
    </View>
  );
}