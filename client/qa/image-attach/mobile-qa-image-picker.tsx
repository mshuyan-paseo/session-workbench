import { useMemo } from "react";
import { View } from "react-native";
import { HtmlFrame } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import { buildQaImagePickerHtml } from "./mobile-picker-html.ts";
import type { QaImagesController } from "./use-qa-images.ts";

/**
 * 手机端选图入口：宿主公开的 HtmlFrame（底层 react-native-webview）。
 * v0.8.12 Plan A：与输入框同底色（surface0）的透明感浅灰细线图标（未选图 foregroundMuted / 已选图 foreground），
 * 40x40 热区完全在帧内，不再有 accent 大黑块；帧内 canvas 限边压缩后逐张 window.parent.postMessage 回传，
 * 宿主 HtmlFrame 只把本帧 onMessage 转发进来，再由 acceptFrameMessage 校验来源 token/结构/大小。
 * 这里不渲染任何 DOM，也不在原生端引用 web.ts 的浏览器实现（仅 hook 的 Web 门控路径使用）。
 */
export function MobileQaImagePicker(props: { readonly images: QaImagesController; readonly theme: PluginTheme }) {
  const { images, theme } = props;
  const surface0 = theme.colors.surface0;
  // 始终保持柔和 foregroundMuted：绝不因 items 数量变化重建 html（那会重载 WebView iframe，打断多图回传）。
  const foreground = theme.colors.foregroundMuted;
  const html = useMemo(() => buildQaImagePickerHtml({
    token: images.frameToken,
    colors: { background: surface0, foreground, matte: surface0 },
  }), [images.frameToken, foreground, surface0]);
  return (
    <View style={{ width: 40, height: 40, flexShrink: 0 }}>
      <HtmlFrame
        html={html}
        height={40}
        autoHeight={false}
        scrollEnabled={false}
        testID="qa-image-picker-frame"
        onMessage={(message: unknown) => images.acceptFrameMessage(message)}
        onError={() => images.handleFrameError()}
      />
    </View>
  );
}
