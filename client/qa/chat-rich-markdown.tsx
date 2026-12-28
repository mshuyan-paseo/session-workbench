import { useEffect, useMemo, useState } from "react";
import * as ReactNative from "react-native";
import { View } from "react-native";
import { Markdown } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import { CHAT_TIMELINE_IMAGE_MAX_OCCURRENCE, splitMarkdownLocalImageBlocks } from "../../shared/markdown-local-images.ts";
import { ChatTimelineImage, type LoadedQaImage } from "./qa-image.tsx";
import { QaImageLightbox } from "./qa-image-lightbox.tsx";

/**
 * R204 主聊天共享富文本渲染（移动原生 Message 与桌面 Web timeline renderer 共用）：
 *  - 不含任何本地栅格图片语法时：直接返回原样 <Markdown>{text}</Markdown>，零 wrapper/零 RPC；
 *  - 含本地图片时：按共享纯函数拆分器交替渲染文本段 <Markdown> 与安全缩略图 <ChatTimelineImage>；
 *    代码块/行内代码/远程图/普通链接/非栅格文件全部留在文本段交回宿主 Markdown，不越界改动；
 *  - 点击缩略图打开复用的全屏 <QaImageLightbox>（RN Modal 承载，Web 原生均覆盖完整视口），
 *    缩放/拖拽/Esc/关闭全部沿用既有灯箱实现与 Blob URL 引用钉住。
 */

let RNModal: any;
try { RNModal = (ReactNative as any)?.Modal; } catch { RNModal = undefined; }

export interface ChatRichMarkdownProps {
  agentId: string;
  messageId: string;
  text: string;
  theme: PluginTheme;
  compact?: boolean;
}

/** O-01：超过共享 RPC 上限的第 66 张起不再发起取图，按普通 Markdown 链接降级展示（绝不显示错误占位）。 */
function overflowImageAsLink(alt: string, destination: string): string {
  const label = (alt.trim() || "图片").replace(/\\/g, "\\\\").replace(/[\[\]]/g, "\\$&").replace(/\r?\n/g, " ");
  const safeDestination = destination.replace(/</g, "%3C").replace(/>/g, "%3E");
  return `[${label}](<${safeDestination}>)`;
}

export function ChatRichMarkdown({ agentId, messageId, text, theme, compact }: ChatRichMarkdownProps) {
  const parts = useMemo(() => splitMarkdownLocalImageBlocks(text), [text]);
  const [preview, setPreview] = useState<LoadedQaImage | null>(null);

  // 切换消息/原文（复用宿主行或重新挂载）时关闭旧预览，避免把上一张图残留到另一条消息。
  useEffect(() => { setPreview(null); }, [agentId, messageId, text]);

  // R204 性能与行为契约：普通文本/流式无本地图（调用方未接管时）直接走原 Markdown，绝不多包一层 View。
  if (parts.length === 0) return <Markdown>{text}</Markdown>;

  const lightbox = preview ? (
    <QaImageLightbox
      uri={preview.uri}
      alt={preview.alt}
      {...(preview.fileName ? { fileName: preview.fileName } : {})}
      theme={theme}
      compact={compact}
      onClose={() => setPreview(null)}
    />
  ) : null;

  return (
    <View testID={`chat-rich-markdown-${messageId}`} style={{ minWidth: 0, width: "100%", gap: 8 }}>
      {parts.map((part, index) => {
        if (part.kind === "text") {
          if (part.text.trim().length === 0) return null;
          // 每个文本段独占一个轻量容器：原生 Fabric 侧每个 Markdown 都是独立可选择宿主节点，
          // 便于 attachSelectionMenu 在富文本消息内为每段文本分别注入选区批注菜单。
          return <View key={`text-${index}`} style={{ minWidth: 0 }}><Markdown>{part.text}</Markdown></View>;
        }
        if (part.occurrence > CHAT_TIMELINE_IMAGE_MAX_OCCURRENCE) {
          return (
            <View key={`image-overflow-${part.occurrence}`} style={{ minWidth: 0 }}>
              <Markdown>{overflowImageAsLink(part.alt, part.destination)}</Markdown>
            </View>
          );
        }
        return (
          <View key={`image-${part.occurrence}`} style={{ alignSelf: "flex-start", maxWidth: "100%" }}>
            <ChatTimelineImage
              agentId={agentId}
              messageId={messageId}
              occurrence={part.occurrence}
              alt={part.alt}
              theme={theme}
              compact={compact}
              onOpen={setPreview}
            />
          </View>
        );
      })}
      {preview ? (
        RNModal ? (
          <RNModal
            visible
            transparent
            animationType="none"
            presentationStyle="overFullScreen"
            statusBarTranslucent
            onRequestClose={() => setPreview(null)}
          >
            <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>{lightbox}</View>
          </RNModal>
        ) : lightbox
      ) : null}
    </View>
  );
}
