import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Modal, TextInput } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";

/**
 * R193 方案A 卡片备注/回答抽屉（REQ-96 完整实现；仅原生 iOS/Android 挂载，桌面/移动 Web 不渲染）。
 * 只编辑 ChoiceCardSurface 同一份草稿（draft-store），不提交：结构化提交仍由
 * 卡片动作按钮或专注页唯一底栏发送完成（cardId/actionId/selectedIds/note 语义零变化）。
 * 键盘定位交宿主 Gorhom 抽屉（SDK Modal + SDK TextInput 的 BottomSheetScope 契约）。
 */
export function ChoiceNoteSheet(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  theme: PluginTheme;
  label: string;
  value: string;
  onChange: (next: string) => void;
  editable: boolean;
  placeholder?: string;
  testID: string;
}) {
  const { open, onOpenChange, theme, label, value, onChange, editable, testID } = props;
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const lineH = base + 7;
  // v0.8.15 真机中文 IME 根治（同 editor-modal.tsx:92 先例）：非受控 defaultValue + 稳定 key；
  // 仅关闭→打开时以最新草稿重挂；输入期间不重挂、不回绑 value。onChangeText 实时写 draft-store，
  // 故关闭/外部提交都能带上刚输入的备注，关闭再开不丢。
  const [sessionKey, setSessionKey] = useState(0);
  const [initialValue, setInitialValue] = useState(value);
  const prevOpenRef = useRef(open);
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (open && !wasOpen) {
      setInitialValue(value);
      setSessionKey(k => k + 1);
    }
  }, [open, value]);
  return (
    <Modal title={label} open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        <TextInput
          key={sessionKey}
          testID={testID}
          accessibilityLabel={label}
          multiline
          defaultValue={initialValue}
          onChangeText={(next: string) => onChange(String(next ?? ""))}
          editable={editable}
          placeholder={props.placeholder ?? label}
          placeholderTextColor={c.foregroundMuted}
          maxLength={4000}
          style={{
            minHeight: 120, maxHeight: 260,
            color: c.foreground, fontSize: base, lineHeight: lineH,
            borderWidth: 1, borderColor: c.border, borderRadius: 10,
            paddingHorizontal: 12, paddingVertical: 10, textAlignVertical: "top",
            backgroundColor: c.surface0,
          }}
        />
        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <Pressable
            testID="choice-sheet-done"
            accessibilityRole="button"
            accessibilityLabel="完成"
            onPress={() => onOpenChange(false)}
            style={({ pressed }: any) => ({
              minHeight: 40, paddingHorizontal: 16, borderRadius: 10, borderWidth: 1, borderColor: c.accent,
              backgroundColor: pressed ? c.surface2 : c.accent, justifyContent: "center", alignItems: "center",
            })}
          >
            <Text style={{ color: c.accentForeground, fontSize: base, lineHeight: lineH, fontWeight: "600" }}>完成</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}
