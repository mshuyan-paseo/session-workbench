import type { ChoiceCardView } from "../../shared/choices.ts";
import {
  QA_STAGED_METADATA_KEY,
  QA_STATE_METADATA_KEY,
  QA_TOPICS_METADATA_KEY,
  parseQaDocStrict,
  parseQaStagedDocStrict,
  type QaDoc,
} from "../../shared/qa-contract.ts";

/**
 * R191 r2（F-242-SW-R191-01）：只认「正向证据」的主聊天 ChoiceCard 可点击入口闸门。
 *
 * QA v3 会话里，`request_user_choices` 先写私有 `session-workbench-qa-staged` 草稿；
 * 只有回合完稿 `turn.after` 把正式卡与公开 `session-workbench-qa` 的等待态原子写入后，
 * 主聊天卡片与底部胶囊才是同一真相。草稿被 `resolve_user_choices` 撤回、被新卡取代、
 * 回合中断/失败未提交或归档重开时，草稿缺失或公开等待态不存在——这些情况不再反向推断为“可处理”，
 * 而是统一因找不到权威公开等待态而保持不可点击的极轻占位。
 *
 * 唯一放行条件（v3）：严格解析本会话公开 `session-workbench-qa`，在未归档的活跃主题
 * `awaiting.cardIds` 中确实找到本时间线对应的 cardId，且该 awaiting 尚未过期。
 * `cardBindings` 只用于把 timeline callId 映射到候选 cardId，本身不代表仍在等待。
 *
 * 向下兼容：没有任何 v3 metadata 键（qa / qa-staged / qa-state）的存量 legacy choices 会话，
 * 始终走原有 awaiting/send_failed/sending 可点击语义；损坏或错属的 v3 metadata fail-closed 为不可点击。
 */
export interface TimelineChoiceQaSyncInput {
  metadata: Readonly<Record<string, unknown>> | null | undefined;
  agentId: string;
  inputKey: string;
  /** 宿主时间线 tool_call 的 callId；用于从公开 QA cardBindings 正向定位已提交卡片。 */
  callId?: string;
  state: ChoiceCardView["state"];
  /** 权威 choices.cards 已存在时的 cardId；仅入参预览时为空。 */
  cardId?: string;
  /** deriveRenderView 是否命中了正式 choices.cards（未命中则是流式预览，cardId 为空）。 */
  resolved?: boolean;
  /** 当前时间；公开 awaiting.expiresAt 必须晚于此刻才仍处于可行动等待态。 */
  now?: number;
}

function isQaV3Session(metadata: Readonly<Record<string, unknown>>): boolean {
  for (const key of [QA_TOPICS_METADATA_KEY, QA_STAGED_METADATA_KEY, QA_STATE_METADATA_KEY]) {
    const value = metadata[key];
    if (value !== undefined && value !== null) return true;
  }
  return false;
}

/** 公开权威等待态：未归档文档中存在活跃主题的 awaiting 明确包含该 cardId 且尚未过期。 */
export function isPublicQaAwaitingCard(doc: QaDoc | null, cardId: string | undefined, now: number): boolean {
  if (!doc || doc.archivedAt !== null || typeof cardId !== "string" || cardId.length === 0) return false;
  return Object.values(doc.topics).some(topic =>
    topic.settledAt === null
    && topic.awaiting !== null
    && topic.awaiting.expiresAt > now
    && topic.awaiting.cardIds.includes(cardId),
  );
}

export function isTimelineChoiceQaActionable(input: TimelineChoiceQaSyncInput): boolean {
  const { metadata, agentId, inputKey, callId, cardId, resolved, now = Date.now() } = input;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return true;
  const record = metadata as Record<string, unknown>;
  // 没有任何 v3 写入痕迹的存量旧会话：保持 legacy choices 卡片原有可点击处理能力。
  if (!isQaV3Session(record)) return true;

  // v3 会话只认公开等待态：损坏/错属/归档/过期/仅有 binding 一律不可点击。
  const publicQa = parseQaDocStrict(record[QA_TOPICS_METADATA_KEY], agentId);
  if (!publicQa || publicQa.archivedAt !== null) return false;

  let targetCardId: string | undefined;
  if (resolved && typeof cardId === "string" && cardId.length > 0) {
    targetCardId = cardId;
  }
  if (!targetCardId && typeof callId === "string" && callId.length > 0) {
    for (const topic of Object.values(publicQa.topics)) {
      const binding = topic.cardBindings.find(candidate => candidate.callId === callId);
      if (binding) {
        targetCardId = binding.cardId;
        break;
      }
    }
  }
  if (!targetCardId && !resolved) {
    // 正式 choices 卡尚未出现在客户端快照时的预览映射：只借合法 staged 草稿把 inputKey 对应到候选 cardId，
    // 仍必须由下面的公开 awaiting 正向命中才放行，草稿存在本身绝不等于可点击。
    const staged = parseQaStagedDocStrict(record[QA_STAGED_METADATA_KEY], agentId);
    targetCardId = staged?.drafts
      .filter(candidate => candidate.inputKey === inputKey)
      .sort((a, b) => b.createdAt - a.createdAt)[0]?.cardId;
  }
  return isPublicQaAwaitingCard(publicQa, targetCardId, now);
}
