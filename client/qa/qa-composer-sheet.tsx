import { useEffect, useRef } from "react";
import { Pressable, Text, View } from "react-native";
import { Modal, TextInput } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import type { Annotation } from "../../shared/model.ts";
import type { QaImagesController } from "./image-attach/use-qa-images.ts";
import { QaImageBar, QaImagePickerButton } from "./image-attach/qa-image-bar.tsx";
import { Icon } from "@getpaseo/plugin/client/ui";

/**
 * R193 方案A 追问抽屉（REQ-96 完整实现；仅原生 iOS/Android 挂载，桌面/移动 Web 不渲染）。
 *
 * 键盘定位完全交宿主：SDK Modal → 宿主 Gorhom 底部抽屉（compact keyboardBehavior="extend"、
 * keyboardBlurBehavior="restore"），SDK TextInput 在 BottomSheetScope 内即 BottomSheetTextInput，
 * 聚焦登记给 sheet 由其抬进可视区（宿主契约见 adaptive-modal-sheet.tsx:955-990 / sheet-aware.tsx:7-23）。
 *
 * 本组件只是现有底栏状态的另一个编辑面：草稿/图片/批注仍是专注页同一份状态；
 * v0.8.16 起「完成」仅保存草稿并关抽屉，发送由问答页底栏统一触发（outbox、幂等、图片、批注、重试、自动回主语义零变化）。
 * v0.8.17：弹出即自动聚焦（autoFocus=open&&editable + 打开当次短延时 focus 兜底 iOS present 过渡），
 * 仅绑定 open false→true 转换，不绑 text/value；关闭/不可编辑/卸载绝不聚焦、清定时器。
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
  /** v0.8.16：仅确认编辑完成并关抽屉，绝不发送；最终提交由底栏右下角「发送」执行。 */
  onDone: () => void;
  /** 外部聚焦回调（若有则串联，不吞掉）。 */
  onFocus?: (event?: any) => void;
  images?: QaImagesController;
  annotationDrafts?: Annotation[];
  onOpenAnnotation?: (note: Annotation) => void;
  annotationError?: string;
  error?: string | null;
  pendingNotice?: string | null;
  /** v0.8.15 返工#1 MF-02：父级显式单调递增的外部清空信号（仅发送成功/迟到 sent CAS 真正清空时递增）；用户删到空绝不递增。 */
  resetSeq?: number;
}

export function QaComposerSheet(props: QaComposerSheetProps) {
  const { open, onOpenChange, theme, compact, text, onTextChange, editable, onDone } = props;
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const lineH = base + 7;
  const smLineH = sm + 5;
  const drafts = props.annotationDrafts ?? [];
  // v0.8.15 真机中文 IME 根治（同 editor-modal.tsx:92 先例）：TextInput 非受控 defaultValue + 稳定 key。
  // 返工#1 MF-01：渲染期同步派生挂载 key/初值（open 关闭→打开 或 父级 resetSeq 递增 的当帧即重挂取最新草稿），
  // 彻底取消 useEffect 延迟派生，消除重开首帧旧值/空帧竞态。
  // 返工#1 MF-02：删除「text 非空→空即重挂」启发式；重挂仅来自 open 转换或父级显式 resetSeq（外部 CAS 清空），
  // 用户按键删到空绝不重挂、不失焦。输入期间挂载稳定、绝不回绑 value。
  const resetSeq = props.resetSeq ?? 0;
  const mountKeyRef = useRef(0);
  const initialTextRef = useRef(text);
  const prevOpenRef = useRef(open);
  const prevResetSeqRef = useRef(resetSeq);
  // v0.8.17 自动聚焦 + 返工#1 MF-01：focusedInOpenRef 区分「首帧从未聚焦（需兜底）」与「已聚焦后用户主动 blur（绝不重抢）」。
  // 打开当次重置 focusedInOpenRef；onFocus 一旦发生立即置 true 并当场取消兜底定时器；
  // 兜底回调仅在本次打开从未获得过焦点且当前未聚焦时才 focus，调用后置 true；关闭/卸载/不可编辑取消定时器。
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
    initialTextRef.current = text;
    focusedInOpenRef.current = false;
  } else if (resetSeq !== prevResetSeqRef.current) {
    mountKeyRef.current += 1;
    initialTextRef.current = text;
  }
  prevOpenRef.current = open;
  prevResetSeqRef.current = resetSeq;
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
        {/* v0.8.15 反馈3：上方仅缩略图条（showPicker=false，0 图返回 null 不占行）；选图入口与输入框同行居左。 */}
        {props.images ? <QaImageBar images={props.images} theme={theme} compact={compact} showPicker={false} /> : null}
        <View
          style={{
            flexDirection: "row", alignItems: "flex-start", gap: 8,
            borderWidth: 1, borderColor: c.border, borderRadius: 10,
            backgroundColor: c.surface0, paddingHorizontal: 8, paddingVertical: 8,
          }}
        >
          {/* S-02：顶部对齐 + 图标 marginTop 4 与首行文字基线齐平。 */}
          {props.images ? <View style={{ marginTop: 4, flexShrink: 0 }}><QaImagePickerButton images={props.images} theme={theme} compact={compact} /></View> : null}
          <TextInput
            key={mountKeyRef.current}
            ref={inputRef}
            testID="qa-followup-sheet-input"
            accessibilityLabel="继续追问"
            multiline
            autoFocus={open && editable}
            onFocus={handleInputFocus}
            defaultValue={initialTextRef.current}
            onChangeText={(value: string) => onTextChange(String(value ?? ""))}
            editable={editable}
            placeholder="继续追问…"
            placeholderTextColor={c.foregroundMuted}
            maxLength={8000}
            style={{
              flex: 1, minWidth: 0, minHeight: 84, maxHeight: 220,
              color: c.foreground, fontSize: base, lineHeight: lineH,
              borderWidth: 0, paddingHorizontal: 4, paddingVertical: 4, textAlignVertical: "top",
              backgroundColor: "transparent",
            }}
          />
        </View>
        {props.pendingNotice ? (
          <Text testID="qa-sheet-pending-notice" style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>{props.pendingNotice}</Text>
        ) : null}
        {props.error ? (
          <Text testID="qa-sheet-error" accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH }}>{props.error}</Text>
        ) : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 12 }}>
          <Pressable
            testID="qa-followup-sheet-done"
            accessibilityRole="button"
            accessibilityLabel="完成"
            accessibilityHint="确认文字输入完毕并返回问答页，不会发送"
            onPress={onDone}
            style={({ pressed }: any) => ({
              minWidth: compact ? 60 : 64, minHeight: compact ? 44 : 40, paddingHorizontal: 14, borderRadius: 10, borderWidth: 1, borderColor: c.accent,
              backgroundColor: pressed ? c.surface2 : c.accent, justifyContent: "center", alignItems: "center", flexShrink: 0,
            })}
          >
            <Text style={{ color: c.accentForeground, fontSize: base, lineHeight: lineH, fontWeight: "600" }}>完成</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}
