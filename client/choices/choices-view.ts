import { useAgent } from "@getpaseo/plugin/client";
import {
  CHOICES_METADATA_KEY, choicesDocSchema, deriveChoiceCardView,
  defaultTextActions,
  type ChoiceCardInput, type ChoiceCardView, type ChoicesDoc, type StoredChoiceCard,
} from "../../shared/choices.ts";

/**
 * 多选卡片视图的官方原生响应式读取（与需求视图同范式）。
 * transform 结果被宿主按 item+phase 缓存，提交态绝不能烘焙进 transform data——
 * 渲染组件经 useAgent 读 metadata[CHOICES_METADATA_KEY]，写入广播/重连水合即自动重渲染。
 */

/** 纯函数：从代理 metadata 解析卡片文档（损坏/归属不符一律 null，不泄露伪造状态）。 */
export function choicesDocFromMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  agentId: string,
): ChoicesDoc | null {
  const raw = metadata?.[CHOICES_METADATA_KEY];
  if (raw === undefined || raw === null) return null;
  const parsed = choicesDocSchema.safeParse(raw);
  if (!parsed.success || parsed.data.agentId !== agentId) return null;
  return parsed.data;
}

/** 按 inputKey 指纹定位权威卡片（同指纹多卡取最新 createdAt）。 */
export function matchStoredCard(doc: ChoicesDoc | null, inputKey: string): StoredChoiceCard | null {
  if (!doc) return null;
  const matches = Object.values(doc.cards).filter(c => c.inputKey === inputKey);
  if (!matches.length) return null;
  return matches.sort((a, b) => b.createdAt - a.createdAt)[0];
}

/** 从工具入参派生预览视图（metadata 尚未广播时的流式占位，提交禁用直至权威卡到达）。 */
export function previewViewFromInput(input: ChoiceCardInput): ChoiceCardView {
  const mode = input.mode ?? "multi";
  const items = input.items ?? [];
  const actions = input.actions && input.actions.length > 0
    ? input.actions
    : (mode === "text" ? defaultTextActions() : []);
  return {
    cardId: "",
    title: input.title,
    ...(input.hint !== undefined ? { hint: input.hint } : {}),
    ...(input.detail !== undefined && input.detail.length > 0 ? { detail: input.detail } : {}),
    mode,
    allowNote: input.allowNote === true || mode === "text",
    ...(input.notePlaceholder !== undefined ? { notePlaceholder: input.notePlaceholder } : {}),
    ...(input.noteRequired !== undefined ? { noteRequired: input.noteRequired } : {}),
    groups: input.groups ?? [],
    items,
    actions,
    state: "awaiting",
    submission: null,
    resolved: null,
    createdAt: 0,
    expiresAt: 0,
  };
}

export interface ChoicesSnapshot {
  doc: ChoicesDoc | null;
  /** R191：同一次 metadata 订阅同时供 staging 同步判定读取（公开 QA / qa-staged），不新增订阅。 */
  metadata: Record<string, unknown> | null;
}

/** 一个会话的 choices 文档 + 完整 metadata 快照：useAgent 只取 agent.metadata，更新即重渲染。 */
export function useChoicesSnapshot(agentId: string): ChoicesSnapshot {
  const metadata = useAgent(agentId, agent => agent.metadata);
  const record = metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? metadata as Record<string, unknown>
    : null;
  return { doc: record ? choicesDocFromMetadata(record, agentId) : null, metadata: record };
}

/** 一个会话的多选卡片文档：useAgent 选择器只取本插件 metadata 键，快照更新即重渲染。 */
export function useChoicesDoc(agentId: string): ChoicesDoc | null {
  return useChoicesSnapshot(agentId).doc;
}

/** 渲染态视图：优先权威存储卡（含提交/过期/归档态），无则入参预览。 */
export function deriveRenderView(doc: ChoicesDoc | null, inputKey: string, input: ChoiceCardInput, now: number): { view: ChoiceCardView; resolved: boolean } {
  const card = matchStoredCard(doc, inputKey);
  if (card) return { view: deriveChoiceCardView(card, now, doc!.archivedAt !== null), resolved: true };
  return { view: previewViewFromInput(input), resolved: false };
}
