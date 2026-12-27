import { useMemo } from "react";
import { View } from "react-native";
import { HtmlFrame } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import { buildQaImagePickerHtml } from "./mobile-picker-html.ts";
import type { QaImagesController } from "./use-qa-images.ts";

/**
 * 手机端选图入口：宿主公开的 HtmlFrame（底层 react-native-webview）。
 * 34x34 图标 + 44x44 热区完全在帧内；帧内 canvas 限边压缩后逐张 window.parent.postMessage 回传，
 * 宿主 HtmlFrame 只把本帧 onMessage 转发进来，再由 acceptFrameMessage 校验来源 token/结构/大小。
 * 这里不渲染任何 DOM，也不在原生端引用 web.ts 的浏览器实现（仅 hook 的 Web 门控路径使用）。
 */
export function MobileQaImagePicker(props: { readonly images: QaImagesController; readonly theme: PluginTheme }) {
  const { images, theme } = props;
  const accent = theme.colors.accent;
  const accentForeground = theme.colors.accentForeground;
  const surface0 = theme.colors.surface0;
  const html = useMemo(() => buildQaImagePickerHtml({
    token: images.frameToken,
    colors: { background: accent, foreground: accentForeground, matte: surface0 },
  }), [images.frameToken, accent, accentForeground, surface0]);
  return (
    <View style={{ width: 44, height: 44, flexShrink: 0 }}>
      <HtmlFrame
        html={html}
        height={44}
        autoHeight={false}
        scrollEnabled={false}
        testID="qa-image-picker-frame"
        onMessage={(message: unknown) => images.acceptFrameMessage(message)}
        onError={() => images.handleFrameError()}
      />
    </View>
  );
}
