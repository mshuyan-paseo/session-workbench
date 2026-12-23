import type { PluginClientContext } from "@getpaseo/plugin/client";
import { z } from "zod";
import { choiceCardInputSchema, matchChoiceToolCall } from "../../shared/choices.ts";
import { ChoiceCard } from "./choice-card.tsx";

/** 插件时间线条目 kind（renderer 与 transformer 共用）。 */
export const CHOICES_TIMELINE_KIND = "session-workbench-choices";

const dataSchema = z.object({
  inputKey: z.string(),
  input: choiceCardInputSchema,
  callId: z.string(),
});

/**
 * 注册多选卡片时间线 transformer + renderer（桌面/移动同 API）。
 * 匹配器双形态兼容 Antigravity（mcp 字段）与 DSH（name=mcp__paseo__*），
 * 校验 detail.input 可被本插件 schema 解析后才渲染；提交态由组件 useAgent 响应式读取。
 */
export function registerChoiceTimeline(client: PluginClientContext): () => void {
  const removers = [
    client.addTimelineRenderer({ kind: CHOICES_TIMELINE_KIND, version: 1, schema: dataSchema, Component: ChoiceCard }),
    client.addTimelineTransformer({
      id: CHOICES_TIMELINE_KIND,
      query: { itemType: "tool_call" },
      transform: ({ item }) => {
        const matched = matchChoiceToolCall(item);
        if (!matched) return;
        return {
          items: [{
            type: "plugin",
            kind: CHOICES_TIMELINE_KIND,
            version: 1,
            data: { inputKey: matched.inputKey, input: matched.input, callId: item.callId },
          }],
        };
      },
    }),
  ];
  return () => { for (const remove of removers) remove(); };
}
