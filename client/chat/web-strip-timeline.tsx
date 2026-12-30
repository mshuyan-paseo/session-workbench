import React from "react";
import { Platform, View } from "react-native";
import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { z } from "zod";
import { extractChatGalleryAssistantCandidates } from "../../shared/chat-image-strip.ts";
import { ChatAssistantBody } from "./chat-assistant-body.tsx";

export const CHAT_IMAGE_STRIP_TIMELINE_KIND = "chat-image-strip";
const dataSchema = z.object({ messageId: z.string(), text: z.string() });
type Data = z.output<typeof dataSchema>;

/**
 * Desktop Web shell. ONLY a completed assistant_message with stable messageId and at least one
 * local raster image (inline `![...]` or pure link `[label](local)`) is claimed; every other item
 * returns undefined and stays on the host's own renderer. R256 / REQ-124: the shared ChatAssistantBody
 * renders Markdown segments, clean clickable inline big images and the pure-link thumbnail strip.
 */
function WebBodyWithStrip(props: PluginTimelineItemProps<Data>) {
  return (
    <View style={{ minWidth: 0 }}>
      <ChatAssistantBody
        agentId={props.agentId}
        messageId={props.item.data.messageId}
        text={props.item.data.text}
        hostId={props.host.id}
        theme={props.theme}
        layout={props.layout}
      />
    </View>
  );
}

export function registerWebChatImageStrip(client: PluginClientContext): () => void {
  if (Platform.OS !== "web") return () => {};
  const removers = [
    client.addTimelineRenderer({ kind: CHAT_IMAGE_STRIP_TIMELINE_KIND, version: 1, schema: dataSchema, Component: WebBodyWithStrip }),
    client.addTimelineTransformer({
      id: CHAT_IMAGE_STRIP_TIMELINE_KIND,
      query: { itemType: "assistant_message" },
      transform: ({ item, phase }) => {
        if (phase === "streaming" || !item.messageId) return;
        // R256 / REQ-124: claim when the message has any local raster inline image or pure link;
        // pure text messages stay entirely on the host renderer.
        if (extractChatGalleryAssistantCandidates(item.text).items.length === 0) return;
        return { items: [{ type: "plugin", kind: CHAT_IMAGE_STRIP_TIMELINE_KIND, version: 1, data: { messageId: item.messageId, text: item.text } }] };
      },
    }),
  ];
  return () => { for (const remove of removers) remove(); };
}
