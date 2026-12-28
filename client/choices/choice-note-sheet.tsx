import { useEffect, useRef } from "react";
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
  /** 外部聚焦回调（若有则串联，不吞掉）。 */
  onFocus?: (event?: any) => void;
  /** v0.8.15 返工#1 MF-02：父级显式外部清空信号（提交成功清草稿时递增）；用户删到空绝不递增。 */
  resetSeq?: number;
}) {
  const { open, onOpenChange, theme, label, value, onChange, editable, testID } = props;
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const lineH = base + 7;
  // v0.8.15 真机中文 IME 根治（同 editor-modal.tsx:92 先例）：非受控 defaultValue + 稳定 key。
  // 返工#1 MF-01：渲染期同步派生（open 关闭→打开 或 resetSeq 递增 当帧重挂取最新草稿），取消 useEffect 延迟。
  // 返工#1 MF-02：重挂仅来自 open 转换或父级显式 resetSeq；用户删到空不重挂不失焦。onChangeText 实时写 draft-store。
  const resetSeq = props.resetSeq ?? 0;
  const mountKeyRef = useRef(0);
  const initialValueRef = useRef(value);
  const prevOpenRef = useRef(open);
  const prevResetSeqRef = useRef(resetSeq);
  // v0.8.17 自动聚焦 + 返工#1 MF-01（与 QaComposerSheet 完全一致）：focusedInOpenRef 区分从未聚焦 vs 已聚焦后用户 blur。
  const inputRef = useRef<any>(null);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focusedInOpenRef = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  const editableRef = useRef(editable);
  editableRef.current = editable;
  const prevOpenForFocusRef = useRef(open);
  const cancelFocusTimer = () => { if (focusTimerRef.current) { clearTimeout(focusTimerRef.current); focusTimerRef.current = null; } };
  const handleInputFocus = (event?: any) => {
    focusedInOpenRef.current = true;
    cancelFocusTimer();
    props.onFocus?.(event);
  };
  useEffect(() => {
    const opened = open && !prevOpenForFocusRef.current;
    prevOpenForFocusRef.current = open;
    // focusedInOpenRef 的重置在渲染期 open 转换处完成（早于 mount autoFocus 的 onFocus），此处绝不重置。
    cancelFocusTimer();
    if (!open || !editable || !opened) return;
    focusTimerRef.current = setTimeout(() => {
      focusTimerRef.current = null;
      const el = inputRef.current;
      if (!openRef.current || !editableRef.current || focusedInOpenRef.current || el?.isFocused?.()) return;
      el?.focus?.();
      focusedInOpenRef.current = true;
    }, 120);
    return cancelFocusTimer;
  }, [open, editable]);
  if (open && !prevOpenRef.current) {
    mountKeyRef.current += 1;
    initialValueRef.current = value;
    focusedInOpenRef.current = false;
  } else if (resetSeq !== prevResetSeqRef.current) {
    mountKeyRef.current += 1;
    initialValueRef.current = value;
  }
  prevOpenRef.current = open;
  prevResetSeqRef.current = resetSeq;
  return (
    <Modal title={label} open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        <TextInput
          key={mountKeyRef.current}
          ref={inputRef}
          testID={testID}
          accessibilityLabel={label}
          multiline
          autoFocus={open && editable}
          onFocus={handleInputFocus}
          defaultValue={initialValueRef.current}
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
