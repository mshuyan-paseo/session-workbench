import { Pressable, Text, View } from "react-native";
import { Modal, TextInput } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import type { Annotation } from "../../shared/model.ts";
import type { QaImagesController } from "./image-attach/use-qa-images.ts";
import { QaImageBar } from "./image-attach/qa-image-bar.tsx";
import { Icon } from "@getpaseo/plugin/client/ui";

/**
 * R193 方案A 追问抽屉（REQ-96 完整实现；仅原生 iOS/Android 挂载，桌面/移动 Web 不渲染）。
 *
 * 键盘定位完全交宿主：SDK Modal → 宿主 Gorhom 底部抽屉（compact keyboardBehavior="extend"、
 * keyboardBlurBehavior="restore"），SDK TextInput 在 BottomSheetScope 内即 BottomSheetTextInput，
 * 聚焦登记给 sheet 由其抬进可视区（宿主契约见 adaptive-modal-sheet.tsx:955-990 / sheet-aware.tsx:7-23）。
 *
 * 本组件只是现有底栏状态的另一个编辑面：草稿/图片/批注仍是专注页同一份状态，
 * 发送仍调专注页唯一 sendBatch/followUp（outbox、幂等、图片、批注、重试、自动回主语义零变化）。
 */
export interface QaComposerSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  theme: PluginTheme;
  compact: boolean;
  title?: string;
  text: string;
  onTextChange: (next: string) => void;
  editable: boolean;
  sendDisabled: boolean;
  sendDisabledReason?: string;
  onSend: () => void;
  images?: QaImagesController;
  annotationDrafts?: Annotation[];
  onOpenAnnotation?: (note: Annotation) => void;
  annotationError?: string;
  error?: string | null;
  pendingNotice?: string | null;
}

export function QaComposerSheet(props: QaComposerSheetProps) {
  const { open, onOpenChange, theme, compact, text, onTextChange, editable, sendDisabled, onSend } = props;
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const lineH = base + 7;
  const smLineH = sm + 5;
  const drafts = props.annotationDrafts ?? [];
  return (
    <Modal title={props.title ?? "继续追问"} open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        {drafts.length > 0 && props.onOpenAnnotation ? (
          <View testID="qa-sheet-annotation-bar" style={{ width: "100%", flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {drafts.map(note => (
              <Pressable
                key={note.id}
                testID={`qa-sheet-annotation-chip-${note.id}`}
                accessibilityRole="button"
                accessibilityLabel={`调整批注：${note.question}`}
                onPress={() => props.onOpenAnnotation?.(note)}
                style={{ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 36, paddingHorizontal: 10, borderRadius: 9, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, maxWidth: compact ? 190 : 260 }}
              >
                <Icon name="MessageSquarePlus" size={14} color={c.accent} />
                <Text numberOfLines={1} style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH, maxWidth: compact ? 150 : 220 }}>{note.question}</Text>
              </Pressable>
            ))}
          </View>
        ) : null}
        {props.annotationError ? (
          <Text testID="qa-sheet-annotation-error" accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH }}>{props.annotationError}</Text>
        ) : null}
        {props.images ? <QaImageBar images={props.images} theme={theme} compact={compact} showPicker /> : null}
        <TextInput
          testID="qa-followup-sheet-input"
          accessibilityLabel="继续追问"
          multiline
          value={text}
          onChangeText={(value: string) => onTextChange(String(value ?? ""))}
          editable={editable}
          placeholder="继续追问…"
          placeholderTextColor={c.foregroundMuted}
          maxLength={8000}
          style={{
            minHeight: 100, maxHeight: 220,
            color: c.foreground, fontSize: base, lineHeight: lineH,
            borderWidth: 1, borderColor: c.border, borderRadius: 10,
            paddingHorizontal: 12, paddingVertical: 10, textAlignVertical: "top",
            backgroundColor: c.surface0,
          }}
        />
        {props.pendingNotice ? (
          <Text testID="qa-sheet-pending-notice" style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>{props.pendingNotice}</Text>
        ) : null}
        {props.error ? (
          <Text testID="qa-sheet-error" accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH }}>{props.error}</Text>
        ) : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 12 }}>
          {props.sendDisabledReason ? (
            <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, flex: 1 }}>{props.sendDisabledReason}</Text>
          ) : null}
          <Pressable
            testID="qa-followup-sheet-send"
            accessibilityRole="button"
            accessibilityLabel="发送"
            accessibilityHint={props.sendDisabledReason}
            disabled={sendDisabled}
            onPress={onSend}
            style={({ pressed }: any) => ({
              minWidth: compact ? 60 : 64, minHeight: compact ? 44 : 40, paddingHorizontal: 14, borderRadius: 10, borderWidth: 1, borderColor: c.accent,
              backgroundColor: pressed ? c.surface2 : c.accent, justifyContent: "center", alignItems: "center", opacity: sendDisabled ? 0.45 : 1, flexShrink: 0,
            })}
          >
            <Text style={{ color: c.accentForeground, fontSize: base, lineHeight: lineH, fontWeight: "600" }}>发送</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}
