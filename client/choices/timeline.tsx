import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { z } from "zod";
import { choiceCardInputSchema, matchChoiceToolCall } from "../../shared/choices.ts";
import { openQaFocus } from "../qa/open-focus.ts";
import { ChoiceCard, type ChoiceTimelineData } from "./choice-card.tsx";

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
  // R183：时间线渲染器拿不到宿主 openScreen props，只能在注册工厂闭包里安全捕获 client.openScreen，
  // 再经 openQaFocus(agentId) 回调透传给 ChoiceCard。极端老宿主缺 openScreen 时保持 undefined，
  // 点击药丸由 openQaFocus 安全兜底返回 false，绝不抛错。
  const host = client as unknown as { openScreen?: unknown } | null | undefined;
  const rawOpenScreen = host?.openScreen;
  const boundOpenScreen = typeof rawOpenScreen === "function" ? rawOpenScreen.bind(host) : undefined;
  const openQaFocusForAgent = (agentId: string) => { openQaFocus(boundOpenScreen, agentId); };
  const TimelineChoiceCard = (props: PluginTimelineItemProps<ChoiceTimelineData>) => (
    <ChoiceCard {...props} openQaFocus={openQaFocusForAgent} />
  );
  const removers = [
    client.addTimelineRenderer({ kind: CHOICES_TIMELINE_KIND, version: 1, schema: dataSchema, Component: TimelineChoiceCard }),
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
