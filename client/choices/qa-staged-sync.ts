import { CHOICES_METADATA_KEY, choicesDocSchema, deriveChoiceCardView, type ChoiceCardView, type StoredChoiceCard } from "../../shared/choices.ts";
import {
  QA_STAGED_METADATA_KEY,
  QA_STATE_METADATA_KEY,
  QA_TOPICS_METADATA_KEY,
  parseQaDocStrict,
  parseQaStagedDocStrict,
  type QaDoc,
} from "../../shared/qa-contract.ts";

/**
 * R191 r2（F-242-SW-R191-01）+ 终审 F-01：主聊天 ChoiceCard 与底部「问答」胶囊共用的唯一闸门。
 *
 * QA v3 会话里，`request_user_choices` 先写私有 `session-workbench-qa-staged` 草稿；
 * 只有回合完稿 `turn.after` 把正式卡与公开 `session-workbench-qa` 的等待态原子写入后，
 * 主聊天卡片与底部胶囊才是同一真相。草稿被 `resolve_user_choices` 撤回、被新卡取代、
 * 回合中断/失败未提交或归档重开时，草稿缺失或公开等待态不存在——统一保持不可点击的极轻占位。
 *
 * 唯一放行条件：
 *  1) 纯 legacy 会话（无任何 v3 metadata 键）：保持原有 awaiting/send_failed/sending 可点击语义；
 *  2) v3 正向等待态：公开未归档 `session-workbench-qa` 活跃主题 `awaiting.cardIds` 明确包含本卡且未过期；
 *  3) v3+legacy 混合会话（F-01，与 `qa-model.ts::deriveLegacyQaEntries` 共用同一判定）：
 *     若公开 `session-workbench-qa` 未损坏且未归档（或不存在），且 `choices.cards[cardId]` 是已正式落盘、
 *     未被任何公开 v3 topic（`awaiting.cardIds` / `cardBindings`）覆盖、且不在合法 `qa-staged` 草稿中的
 *     legacy `awaiting`/`send_failed` 卡片，则照常放行可点，保证胶囊计数与时间线入口 1:1 严格同源。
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

/** 公开 v3 文档已接管（awaiting 或 cardBindings 收录）的所有 cardId 集合，胶囊与时间线共用。 */
export function collectQaV3CoveredCardIds(doc: QaDoc | null): Set<string> {
  const covered = new Set<string>();
  if (!doc) return covered;
  for (const topic of Object.values(doc.topics)) {
    for (const id of topic.awaiting?.cardIds ?? []) covered.add(id);
    for (const binding of topic.cardBindings) covered.add(binding.cardId);
  }
  return covered;
}

/** 当前回合合法 `qa-staged` 草稿中的 cardId 集合，胶囊与时间线共用。 */
export function collectQaStagedCardIds(metadata: Readonly<Record<string, unknown>> | null | undefined, agentId: string): Set<string> {
  const staged = parseQaStagedDocStrict(metadata?.[QA_STAGED_METADATA_KEY], agentId);
  return new Set((staged?.drafts ?? []).map(draft => draft.cardId));
}

/** 判定某张正式落盘的 `choices.cards` 卡是否为未被 v3 接管、非 staged 的存量 legacy 卡。 */
export function isUncoveredLegacyChoiceCard(
  card: StoredChoiceCard,
  coveredCardIds: ReadonlySet<string>,
  stagedCardIds: ReadonlySet<string>,
  now: number,
  options?: { allowSendFailed?: boolean },
): boolean {
  if (coveredCardIds.has(card.cardId)) return false;
  if (stagedCardIds.has(card.cardId)) return false;
  const state = deriveChoiceCardView(card, now, false).state;
  return state === "awaiting" || (options?.allowSendFailed === true && state === "send_failed");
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

  const rawPublicQa = record[QA_TOPICS_METADATA_KEY];
  const publicQaKeyPresent = rawPublicQa !== undefined && rawPublicQa !== null;
  const publicQa = publicQaKeyPresent ? parseQaDocStrict(rawPublicQa, agentId) : null;
  // 公开 QA 键存在但损坏/错属/已归档：与胶囊 deriveUnifiedQaInbox 一致，fail-closed 为不可点击。
  if (publicQaKeyPresent && (!publicQa || publicQa.archivedAt !== null)) return false;

  if (publicQa) {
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
    if (isPublicQaAwaitingCard(publicQa, targetCardId, now)) return true;
  }

  // F-01：v3+legacy 混合会话里，正式落入 choices.cards 且未被 v3 接管、也不在合法 staged 中的旧卡照常可点，
  // 与 qa-model.ts::deriveLegacyQaEntries 共用同一判定，保证胶囊计数与时间线入口严格一致。
  if (resolved && typeof cardId === "string" && cardId.length > 0) {
    const rawChoices = record[CHOICES_METADATA_KEY];
    if (rawChoices !== undefined && rawChoices !== null) {
      const parsedChoices = choicesDocSchema.safeParse(rawChoices);
      if (parsedChoices.success && parsedChoices.data.agentId === agentId && parsedChoices.data.archivedAt === null) {
        const storedCard = parsedChoices.data.cards[cardId];
        if (storedCard) {
          const coveredCardIds = collectQaV3CoveredCardIds(publicQa);
          const stagedCardIds = collectQaStagedCardIds(record, agentId);
          if (isUncoveredLegacyChoiceCard(storedCard, coveredCardIds, stagedCardIds, now, { allowSendFailed: true })) {
            return true;
          }
        }
      }
    }
  }
  return false;
}
