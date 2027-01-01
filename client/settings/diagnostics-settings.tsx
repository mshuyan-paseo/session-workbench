import { Text, View } from "react-native";
import { SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ARCHIFY_PROACTIVE_MODES, sessionWorkbenchSettings, type ArchifyProactiveMode } from "../../shared/settings.ts";

/**
 * R193 诊断设置页（REQ-95；返工#1 MF-02 改用宿主设置开关 SettingsSwitch）。
 * 键盘诊断信标开关，默认关闭。开启后专注页把构建标识/平台/Keyboard 事件/布局等结构化证据
 * 写插件日志（脱敏+限频，绝不携带用户正文）；用于真机取证，平时保持关闭。
 * 方案A（REQ-96）经用户拍板为完整实现，原生无条件走抽屉，不在此设开关。
 * R265：同页上方新增宿主级「Archify 主动配图」设置节，复用官方 SettingsSelect
 * （SettingsSelectProps<Value> = SettingsRowProps{label,hint?,error?,children?,testID?} +
 * {value:Value, options:readonly{label,value}[], onValueChange(value:Value), disabled?}）。
 * 两个字段互相独立：任何一次 save 都以当前两字段完整快照为底再合并 patch，切任一字段都不丢另一字段。
 * 控件契约：SettingsSwitchProps = SettingsRowProps + {value:boolean, onValueChange(value:boolean), disabled?}，
 * 而非作曲家工具栏 Toggle（composer-controls，仅图标、无设置开关语义）。
 */
const ARCHIFY_MODE_OPTIONS: readonly { label: string; value: ArchifyProactiveMode }[] = [
  { label: "主动配图（推荐）", value: "proactive" },
  { label: "仅按需生成", value: "on-demand" },
  { label: "关闭注入", value: "off" },
];

function normalizeArchifyMode(value: unknown): ArchifyProactiveMode {
  return typeof value === "string" && (ARCHIFY_PROACTIVE_MODES as readonly string[]).includes(value)
    ? (value as ArchifyProactiveMode)
    : "proactive";
}

export function DiagnosticsSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(sessionWorkbenchSettings);
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const ready = settings.status === "ready";
  const values = ready ? settings.values : { keyboardBeacon: false, archifyProactiveMode: "proactive" as ArchifyProactiveMode };
  const archifyMode = normalizeArchifyMode(values.archifyProactiveMode);
  const keyboardBeacon = values.keyboardBeacon === true;
  const save = (patch: { keyboardBeacon?: boolean; archifyProactiveMode?: ArchifyProactiveMode }) => {
    if (settings.status !== "ready") return;
    void settings.save({ keyboardBeacon, archifyProactiveMode: archifyMode, ...patch }, settings.revision);
  };
  return (
    <View style={{ padding: layout.compact ? 16 : 24, gap: 14, backgroundColor: c.surface0 }}>
      <SettingsSection
        title="Archify 主动配图"
        testID="sw-archify-section"
        info="仅对交互式顶层根会话生效；子会话、后台任务与 history 会话永不注入。默认主动配图。"
      >
        <SettingsSelect
          testID="sw-archify-mode-select"
          label="调用模式"
          hint="主动配图：架构/链路/复杂流程/根因链/多方案取舍等结构图明显更快讲清全局时主动调用；仅按需：只在用户明确要求画图时调用；关闭注入：不追加任何 Archify 规则。"
          value={archifyMode}
          options={ARCHIFY_MODE_OPTIONS}
          onValueChange={(next: ArchifyProactiveMode) => save({ archifyProactiveMode: next })}
          disabled={!ready}
        />
      </SettingsSection>
      <SettingsSection title="诊断" info="真机取证开关，默认关闭；平时请保持关闭。">
        <SettingsSwitch
          testID="sw-beacon-switch"
          label="键盘诊断信标"
          hint="开启后，问答专注页把客户端构建标识（revision）、平台、收到的每个键盘事件（名称/高度/坐标/时间）与布局数值经插件 RPC 写进插件日志。只上报结构化数值，绝不携带聊天正文、批注或图片；限频上报。"
          value={keyboardBeacon}
          onValueChange={(next: boolean) => save({ keyboardBeacon: next === true })}
          disabled={!ready}
        />
      </SettingsSection>
      <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 5 }}>
        方案A（原生底部抽屉输入）为已拍板的完整实现，无开关；桌面/移动 Web 保持内联输入。
      </Text>
    </View>
  );
}
