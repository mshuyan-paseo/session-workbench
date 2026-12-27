import * as ReactNative from "react-native";
import { Platform, Pressable, ScrollView, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import type { QaImageItem } from "../../../shared/qa-images.ts";
import type { QaImagesController } from "./use-qa-images.ts";
import { MobileQaImagePicker } from "./mobile-qa-image-picker.tsx";

/**
 * R185 问答底部图片缩略图条（桌面 Web 与手机共用）：
 *  - 单行横向 ScrollView，可移除，每张缩略图/移除按钮都有中文无障碍标签；
 *  - 所有颜色只取宿主 PluginTheme 令牌，无字面量颜色；错误提示 role=alert；
 *  - Web/桌面：左侧「添加图片」按钮调 controller.pickFiles()，粘贴/拖拽由 useQaImages 文档级监听；
 *  - 手机原生：左侧 44px HtmlFrame 选图入口，缩略图仍由本组件原生渲染，数据只从帧内回传。
 * 本组件不持久化任何图片，也不写日志/metadata；发送与清空时机见 WIRING.md。
 */

// 仓库 RN 结构替身未必导出 Image；真实宿主/浏览器必有。缺失时降级为文件名文字，绝不崩溃。
let RNImage: any;
try { RNImage = (ReactNative as any)?.Image; } catch { RNImage = undefined; }

const THUMB_SIZE = 64;
const REMOVE_HIT_SIZE = 44;

export interface QaImageBarProps {
  readonly images: QaImagesController;
  readonly theme: PluginTheme;
  /** 手机/紧凑布局下略微收紧添加按钮水平内边距；热区始终 >= 44px。 */
  readonly compact?: boolean;
  readonly testID?: string;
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
          width: THUMB_SIZE, height: THUMB_SIZE, borderRadius: 10, overflow: "hidden",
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
          paddingTop: 2, paddingRight: 2,
          alignItems: "flex-end", justifyContent: "flex-start",
          opacity: pressed ? 0.65 : 1,
        })}
      >
        <View
          style={{
            width: 24, height: 24, borderRadius: 12,
            backgroundColor: c.surface0, borderWidth: 1, borderColor: c.border,
            alignItems: "center", justifyContent: "center",
          }}
        >
          <Text style={{ color: c.statusDanger, fontSize: 16, lineHeight: 18, fontWeight: "700" }}>{"×"}</Text>
        </View>
      </Pressable>
    </View>
  );
}

export function QaImageBar(props: QaImageBarProps) {
  const { images, theme, compact } = props;
  const c = theme.colors;
  const sm = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;
  const mobile = Platform?.OS !== "web";
  const items = images.items;

  return (
    <View testID={props.testID ?? "qa-image-attach-bar"} style={{ width: "100%", gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
        {mobile ? (
          <MobileQaImagePicker images={images} theme={theme} />
        ) : (
          <Pressable
            testID="qa-image-add-button"
            accessibilityRole="button"
            accessibilityLabel="添加图片"
            onPress={() => { void images.pickFiles(); }}
            style={({ pressed }: any) => ({
              minWidth: 44, minHeight: 44,
              paddingHorizontal: compact ? 10 : 12, paddingVertical: 8,
              borderRadius: 10, borderWidth: 1, borderColor: c.accent,
              backgroundColor: c.accent, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
              opacity: pressed ? 0.82 : 1, flexShrink: 0,
            })}
          >
            <Icon name="ImagePlus" size={18} color={c.accentForeground} />
            <Text style={{ color: c.accentForeground, fontSize: base, lineHeight: base + 4, fontWeight: "600" }}>{"添加图片"}</Text>
          </Pressable>
        )}
        {items.length > 0 ? (
          <ScrollView
            testID="qa-image-thumb-scroll"
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ flex: 1, minWidth: 0 }}
            contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 8, paddingRight: 4 }}
          >
            {items.map((item) => (
              <Thumbnail key={item.id} item={item} images={images} theme={theme} />
            ))}
          </ScrollView>
        ) : null}
      </View>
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
