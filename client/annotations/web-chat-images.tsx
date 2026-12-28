import { Platform } from "react-native";
import { z } from "zod";
import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { hasLocalMarkdownImages } from "../../shared/markdown-local-images.ts";
import { ChatRichMarkdown } from "../qa/chat-rich-markdown.tsx";

/**
 * R204 桌面 Web 主聊天本地设计图安全 timeline transformer + renderer。
 *
 * 只接管：phase === "complete"、带非空 messageId、且正文确实含至少 1 处本地栅格图片语法的
 * assistant_message。流式消息与不含本地图的普通消息（含仅远程图/仅代码内伪图）返回 undefined，
 * 完全继续由宿主原渲染器负责；web.ts 划词批注依赖真实宿主包在行外的 data-history-row-id /
 * data-message-id（Paseo 0.22.4 对 plugin 行按 source.id 原样保留），因此插件内只输出聊天正文，
 * 绝不设置 data-ca-owned / 篡改宿主 DOM 锚点；Markdown 文本仍可被 web.ts 选取批注，图片按钮被其
 * EXCLUDED 规则排除在引用文本之外。
 */

export const CHAT_IMAGES_TIMELINE_KIND = "session-workbench-chat-local-images";

const chatImageTimelineDataSchema = z.object({
  messageId: z.string().min(1).max(300),
  text: z.string(),
}).strict();
type ChatImageTimelineData = z.output<typeof chatImageTimelineDataSchema>;

type AssistantMessageTimelineItem = { type: "assistant_message"; text: string; messageId?: string };

function WebChatMessage(props: PluginTimelineItemProps<ChatImageTimelineData>) {
  const data = props.item.data;
  return (
    <ChatRichMarkdown
      agentId={props.agentId}
      messageId={data.messageId}
      text={data.text}
      theme={props.theme}
      compact={Boolean((props as any).layout?.compact)}
    />
  );
}

export function registerWebChatImages(client: PluginClientContext): () => void {
  if (Platform.OS !== "web") return () => {};
  const removers = [
    client.addTimelineRenderer({
      kind: CHAT_IMAGES_TIMELINE_KIND,
      version: 1,
      schema: chatImageTimelineDataSchema,
      Component: WebChatMessage,
    }),
    client.addTimelineTransformer({
      id: CHAT_IMAGES_TIMELINE_KIND,
      query: { itemType: "assistant_message" },
      transform: ({ item, phase }) => {
        if (phase !== "complete") return;
        const message = item as unknown as AssistantMessageTimelineItem;
        if ((message as { type?: unknown }).type !== "assistant_message") return;
        if (typeof message.messageId !== "string" || message.messageId.length === 0 || message.messageId.length > 300) return;
        if (typeof message.text !== "string" || message.text.length === 0) return;
        // 安全/性能边界：只有确实包含本地栅格图的消息才接管，普通消息零插件开销。
        if (!hasLocalMarkdownImages(message.text)) return;
        return {
          items: [{
            type: "plugin",
            kind: CHAT_IMAGES_TIMELINE_KIND,
            version: 1,
            data: { messageId: message.messageId, text: message.text },
          }],
        };
      },
    }),
  ];
  return () => { for (const remove of removers) remove(); };
}
