import * as ReactNative from "react-native";
import { Platform, Pressable, ScrollView, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import type { QaImageItem } from "../../../shared/qa-images.ts";
import type { QaImagesController } from "./use-qa-images.ts";
import { MobileQaImagePicker } from "./mobile-qa-image-picker.tsx";

/**
 * R185 / v0.8.12 Plan A 问答底部图片组件（桌面 Web 与手机共用）：
 *  - QaImagePickerButton：轻量图标入口，背景 surface0（与输入框完全同底色）、浅灰细线前景 foregroundMuted，
 *    40x40 热区（手机端为 HtmlFrame；Web 端为无边框 Pressable），不再使用 accent 深色大块；
 *    R191 专注页把它内嵌在输入框左侧同一个圆角边框容器里；独立宿主（QaImageBar 默认 showPicker=true）也可复用。
 *  - QaImageBar：缩略图条 + 提示。v0.8.12 起 compact 版本（专注页传入 showPicker=false）只在 items.length>0 时
 *    渲染 48px 横向缩略图条；0 图且无错误提示时返回 null（不渲染任何占位 View）。错误提示仍 role=alert。
 *  - 缩略图 48x48，右上角 × 移除热区 44x44，均有中文无障碍标签；所有颜色只取宿主 PluginTheme 令牌。
 * 本组件不持久化任何图片，也不写日志/metadata；发送与清空时机见 WIRING.md。
 */

const THUMB_SIZE = 48;
const REMOVE_HIT_SIZE = 44;
const STRIP_HEIGHT = 48;
const PICKER_HIT_SIZE = 40;

// 仓库 RN 结构替身未必导出 Image；真实宿主/浏览器必有。缺失时降级为文件名文字，绝不崩溃。
let RNImage: any;
try { RNImage = (ReactNative as any)?.Image; } catch { RNImage = undefined; }

export interface QaImageBarProps {
  readonly images: QaImagesController;
  readonly theme: PluginTheme;
  /** 手机/紧凑布局下略微收紧水平内边距；热区始终 >= 40px。 */
  readonly compact?: boolean;
  readonly testID?: string;
  /**
   * v0.8.12：专注页把选图入口内嵌到输入框左侧后传 false，QaImageBar 仅负责“有图才渲染”的缩略图条与提示。
   * 独立测试宿主/旧调用缺省 true，保持自包含选图入口 + 缩略图条。
   */
  readonly showPicker?: boolean;
}

/**
 * 选图入口（Web 轻量图标 / 原生 HtmlFrame）。透明感底板 = surface0，线条 foregroundMuted（已选图时可切 foreground）。
 * 40x40 热区满足移动端 >=40x40 最小可点区域，视觉上没有深色 accent 方块。
 */
export function QaImagePickerButton(props: { readonly images: QaImagesController; readonly theme: PluginTheme; readonly compact?: boolean }) {
  const { images, theme } = props;
  void props.compact;
  const c = theme.colors;
  const mobile = Platform?.OS !== "web";
  const selected = images.items.length > 0;
  if (mobile) return <MobileQaImagePicker images={images} theme={theme} />;
  const iconColor = selected ? c.foreground : c.foregroundMuted;
  return (
    <Pressable
      testID="qa-image-add-button"
      accessibilityRole="button"
      accessibilityLabel="添加图片"
      onPress={() => { void images.pickFiles(); }}
      style={({ pressed }: any) => ({
        width: PICKER_HIT_SIZE, height: PICKER_HIT_SIZE, minWidth: PICKER_HIT_SIZE, minHeight: PICKER_HIT_SIZE,
        borderRadius: 10, borderWidth: 0, backgroundColor: c.surface0,
        alignItems: "center", justifyContent: "center", flexShrink: 0,
        opacity: pressed ? 0.72 : 1,
      })}
    >
      <Icon name="ImagePlus" size={20} color={iconColor} />
    </Pressable>
  );
}

function Thumbnail(props: {
  readonly item: QaImageItem;
  readonly images: QaImagesController;
  readonly theme: PluginTheme;
}) {
  const { item, images, theme } = props;
  const c = theme.colors;
  const sm = theme.fontSize?.sm ?? 12;
  return (
    <View
      testID={`qa-image-thumb-${item.id}`}
      style={{ width: THUMB_SIZE, height: THUMB_SIZE }}
    >
      <View
        style={{
          width: THUMB_SIZE, height: THUMB_SIZE, borderRadius: 8, overflow: "hidden",
          borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1,
          alignItems: "center", justifyContent: "center",
        }}
      >
        {RNImage ? (
          <RNImage
            testID={`qa-image-preview-${item.id}`}
            source={{ uri: `data:${item.mimeType};base64,${item.data}` }}
            style={{ width: "100%", height: "100%" }}
            resizeMode="cover"
            accessibilityLabel={`已选图片：${item.fileName}`}
          />
        ) : (
          <Text
            testID={`qa-image-preview-fallback-${item.id}`}
            numberOfLines={1}
            style={{ color: c.foregroundMuted, fontSize: sm - 2, lineHeight: sm + 2, paddingHorizontal: 3 }}
          >
            {item.fileName}
          </Text>
        )}
      </View>
      <Pressable
        testID={`qa-image-remove-${item.id}`}
        accessibilityRole="button"
        accessibilityLabel={`移除图片：${item.fileName}`}
        onPress={() => images.remove(item.id)}
        style={({ pressed }: any) => ({
          position: "absolute", top: 0, right: 0,
          width: REMOVE_HIT_SIZE, height: REMOVE_HIT_SIZE,
          paddingTop: 1, paddingRight: 1,
          alignItems: "flex-end", justifyContent: "flex-start",
          opacity: pressed ? 0.65 : 1,
        })}
      >
        <View
          style={{
            width: 20, height: 20, borderRadius: 10,
            backgroundColor: c.surface0, borderWidth: 1, borderColor: c.border,
            alignItems: "center", justifyContent: "center",
          }}
        >
          <Text style={{ color: c.statusDanger, fontSize: 14, lineHeight: 16, fontWeight: "700" }}>{"×"}</Text>
        </View>
      </Pressable>
    </View>
  );
}

export function QaImageBar(props: QaImageBarProps) {
  const { images, theme, compact } = props;
  const c = theme.colors;
  const sm = theme.fontSize?.sm ?? 12;
  const items = images.items;
  const showPicker = props.showPicker !== false;

  // v0.8.12 Plan A：专注页(showPicker=false) 0 图且无真实错误提示时严格不渲染任何节点（上方缩略图区高度 0）。
  if (!showPicker && items.length === 0 && !images.notice) return null;

  const picker = showPicker ? (Platform?.OS !== "web" ? (
    <MobileQaImagePicker images={images} theme={theme} />
  ) : (
    <QaImagePickerButton images={images} theme={theme} compact={compact} />
  )) : null;

  const thumbs = items.length > 0 ? (
    <ScrollView
      testID="qa-image-thumb-scroll"
      horizontal
      showsHorizontalScrollIndicator={false}
      style={showPicker ? { flex: 1, minWidth: 0, height: STRIP_HEIGHT } : { width: "100%", flexGrow: 0, height: STRIP_HEIGHT }}
      contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6, paddingRight: 4 }}
    >
      {items.map((item) => (
        <Thumbnail key={item.id} item={item} images={images} theme={theme} />
      ))}
    </ScrollView>
  ) : null;

  return (
    <View testID={props.testID ?? "qa-image-attach-bar"} style={{ width: "100%", gap: 4 }}>
      {showPicker ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
          {picker}
          {thumbs}
        </View>
      ) : thumbs}
      {images.notice ? (
        <Text
          testID="qa-image-notice"
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          style={{
            color: images.notice.tone === "error" ? c.statusDanger : c.foregroundMuted,
            fontSize: sm, lineHeight: sm + 4,
          }}
        >
          {images.notice.text}
        </Text>
      ) : null}
    </View>
  );
}
