import type { ChoiceCardView } from "../../shared/choices.ts";
import {
  QA_STAGED_METADATA_KEY,
  QA_TOPICS_METADATA_KEY,
  parseQaDocStrict,
  parseQaStagedDocStrict,
} from "../../shared/qa-contract.ts";

/**
 * R191：主聊天轻卡与公开「问答」胶囊的唯一同步判定。
 *
 * QA v3 阶段一（request_user_choices）只把草稿放到私有 session-workbench-qa-staged，
 * 正式 choices 卡与公开 session-workbench-qa 都要等 turn.after 才原子写入。
 * ChoiceCard 绝不能仅凭入参预览或 choices.nextSeq 占号就提前给出可点击药丸：
 * 只有「qa-staged 中确有本卡草稿」且「公开 session-workbench-qa 尚未收录该 cardId」才判定为等待本轮完稿。
 *
 * 向下兼容：legacy 纯 choices 会话没有匹配的 staged 草稿，始终走原有 awaiting/终态渲染；
 * 草稿损坏/归属不符 fail-closed 为不隐藏，公开 QA 一旦在 awaiting.cardIds 或 cardBindings 收录该 cardId 立即放行。
 */
export interface TimelineChoiceStagingInput {
  metadata: Readonly<Record<string, unknown>> | null | undefined;
  agentId: string;
  inputKey: string;
  state: ChoiceCardView["state"];
  /** 权威 choices.cards 已存在时的 cardId；仅入参预览时为空，由 inputKey 精确匹配 staged 草稿。 */
  cardId?: string;
  /** deriveRenderView 是否命中了正式 choices.cards（未命中则是流式预览，cardId 为空）。 */
  resolved?: boolean;
}

export function isTimelineChoiceStagedAwaitingCommit(input: TimelineChoiceStagingInput): boolean {
  const { metadata, agentId, inputKey, state, cardId, resolved } = input;
  if (state !== "awaiting") return false;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  const staged = parseQaStagedDocStrict(metadata[QA_STAGED_METADATA_KEY], agentId);
  if (!staged || staged.drafts.length === 0) return false;

  let draft = resolved && typeof cardId === "string" && cardId.length > 0
    ? staged.drafts.find(candidate => candidate.cardId === cardId)
    : undefined;
  if (!draft && !resolved) {
    draft = staged.drafts
      .filter(candidate => candidate.inputKey === inputKey)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
  }
  if (!draft) return false;

  // staged 草稿仍在，但公开 QA 已经原子收录该 cardId（即使旧草稿清理存在延迟）→ 立即视为已提交。
  const publicQa = parseQaDocStrict(metadata[QA_TOPICS_METADATA_KEY], agentId);
  if (publicQa) {
    for (const topic of Object.values(publicQa.topics)) {
      if (topic.awaiting?.cardIds.includes(draft.cardId)) return false;
      if (topic.cardBindings.some(binding => binding.cardId === draft.cardId)) return false;
    }
  }
  return true;
}
