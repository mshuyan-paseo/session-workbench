import { CHOICES_METADATA_KEY, choicesDocSchema, deriveChoiceCardView, type StoredChoiceCard } from "../../shared/choices.ts";
import { QA_ANSWERS_METADATA_KEY, listQaAnswers, type QaAnswerItem } from "../../shared/qa-answers.ts";
import { QA_STAGED_METADATA_KEY, QA_TOPICS_METADATA_KEY, normalizeQaTitle, parseQaStagedDocStrict, type QaDoc, type QaTopic } from "../../shared/qa-contract.ts";

/**
 * R145-r2 D6：胶囊/列表的统一只读派生。
 *  - 权威 v3 文档存在且合法：以 v3 为准，同时补入尚未被 v3 接管的存量 choices 活跃卡 / legacy qa-answers 未读；
 *  - 权威 v3 键完全不存在：只读兼容旧 session-workbench-choices 活跃卡与旧 session-workbench-qa-answers 未读；
 *  - 权威 v3 键存在但损坏或已归档：fail-closed 为空，绝不回退旧键伪造提醒。
 */
export const LEGACY_CHOICE_PREFIX = "legacy-choice-";
export const LEGACY_ANSWER_PREFIX = "legacy-answer-";

export interface QaV3InboxEntry {
  kind: "v3";
  id: string;
  title: string;
  pending: boolean;
  updatedAt: number;
  topic: QaTopic;
}

export interface LegacyChoiceInboxEntry {
  kind: "legacy_choice";
  id: string;
  title: string;
  pending: true;
  updatedAt: number;
  cardId: string;
  card: StoredChoiceCard;
}

export interface LegacyAnswerInboxEntry {
  kind: "legacy_answer";
  id: string;
  title: string;
  pending: false;
  updatedAt: number;
  answerId: string;
  answer: QaAnswerItem;
}

export type QaInboxItem = QaV3InboxEntry | LegacyChoiceInboxEntry | LegacyAnswerInboxEntry;

export interface QaInboxView {
  active: QaInboxItem[];
  processed: QaTopic[];
}

export function legacyChoiceTopicId(cardId: string): string {
  return `${LEGACY_CHOICE_PREFIX}${cardId}`;
}

export function legacyAnswerTopicId(answerId: string): string {
  return `${LEGACY_ANSWER_PREFIX}${answerId}`;
}

export function parseLegacyChoiceId(topicId: string | undefined): string | null {
  return typeof topicId === "string" && topicId.startsWith(LEGACY_CHOICE_PREFIX) ? topicId.slice(LEGACY_CHOICE_PREFIX.length) : null;
}

export function parseLegacyAnswerId(topicId: string | undefined): string | null {
  return typeof topicId === "string" && topicId.startsWith(LEGACY_ANSWER_PREFIX) ? topicId.slice(LEGACY_ANSWER_PREFIX.length) : null;
}

export function qaMetadataKeyPresent(metadata: Record<string, unknown> | null | undefined): boolean {
  if (!metadata || typeof metadata !== "object") return false;
  const raw = metadata[QA_TOPICS_METADATA_KEY];
  return raw !== undefined && raw !== null;
}

export function legacyChoicesDocOf(metadata: Record<string, unknown> | null | undefined, agentId: string) {
  if (!metadata || typeof metadata !== "object") return null;
  const raw = metadata[CHOICES_METADATA_KEY];
  if (raw === undefined || raw === null) return null;
  const parsed = choicesDocSchema.safeParse(raw);
  if (!parsed.success || parsed.data.agentId !== agentId || parsed.data.archivedAt !== null) return null;
  return parsed.data;
}

export function legacyAnswerItemsOf(metadata: Record<string, unknown> | null | undefined, agentId: string): QaAnswerItem[] {
  if (!metadata || typeof metadata !== "object") return [];
  const raw = metadata[QA_ANSWERS_METADATA_KEY];
  if (raw === undefined || raw === null) return [];
  return listQaAnswers(raw, agentId);
}

/** 旧 choices / 旧 qa-answers 中尚未被 v3 接管、仍需用户处理/查看的条目。 */
export function deriveLegacyQaEntries(
  metadata: Record<string, unknown> | null | undefined,
  agentId: string,
  doc: QaDoc | null,
  now: number,
): Array<LegacyChoiceInboxEntry | LegacyAnswerInboxEntry> {
  const entries: Array<LegacyChoiceInboxEntry | LegacyAnswerInboxEntry> = [];
  const covered = new Set<string>();
  if (doc) {
    for (const topic of Object.values(doc.topics)) {
      for (const id of topic.awaiting?.cardIds ?? []) covered.add(id);
      for (const binding of topic.cardBindings) covered.add(binding.cardId);
    }
  }
  const choices = legacyChoicesDocOf(metadata, agentId);
  if (choices) {
    // R191：若同一 cardId 仍在当前回合的 qa-staged 草稿中（公开 QA 尚未收录），它还不是可行动的历史卡片；
    // 与 ChoiceCard 同一同步判定，避免任何中间态提前亮起「问答」胶囊。正式提交由公开 QA 接管并自动放行。
    const staged = parseQaStagedDocStrict(metadata?.[QA_STAGED_METADATA_KEY], agentId);
    const stagedCardIds = new Set((staged?.drafts ?? []).map(draft => draft.cardId));
    for (const card of Object.values(choices.cards)) {
      if (covered.has(card.cardId)) continue;
      if (stagedCardIds.has(card.cardId)) continue;
      if (deriveChoiceCardView(card, now, false).state !== "awaiting") continue;
      const title = card.title.trim().length > 0 ? card.title : "旧版待确认";
      entries.push({ kind: "legacy_choice", id: legacyChoiceTopicId(card.cardId), title, pending: true, updatedAt: card.createdAt, cardId: card.cardId, card });
    }
  }
  for (const answer of legacyAnswerItemsOf(metadata, agentId)) {
    if (answer.read) continue;
    const title = normalizeQaTitle(answer.question) || "旧版问答";
    entries.push({ kind: "legacy_answer", id: legacyAnswerTopicId(answer.answerId), title, pending: false, updatedAt: answer.updatedAt, answerId: answer.answerId, answer });
  }
  return entries;
}

/** 单一极简列表模型：橙（待选）优先、蓝（未读）其次；组内 updatedAt 新→旧；已处理仅最近 10 条。 */
export function deriveQaInboxView(
  doc: QaDoc | null,
  now: number,
  legacy?: { metadata?: Record<string, unknown> | null; agentId?: string; allowLegacy?: boolean },
): QaInboxView {
  const active: QaInboxItem[] = [];
  const processed: QaTopic[] = [];
  if (doc) {
    for (const topic of Object.values(doc.topics)) {
      const pending = topic.awaiting !== null && topic.awaiting.expiresAt > now;
      const unread = topic.unreadAssistant;
      if (pending || unread) {
        active.push({ kind: "v3", id: topic.topicId, title: topic.title, pending, updatedAt: topic.updatedAt, topic });
      } else processed.push(topic);
    }
  }
  if (legacy?.allowLegacy && legacy.metadata && legacy.agentId) {
    active.push(...deriveLegacyQaEntries(legacy.metadata, legacy.agentId, doc, now));
  }
  active.sort((a, b) => Number(b.pending) - Number(a.pending) || b.updatedAt - a.updatedAt || (a.kind === "v3" && b.kind === "v3" ? b.topic.seq - a.topic.seq : a.id.localeCompare(b.id)));
  processed.sort((a, b) => (b.settledAt ?? b.updatedAt) - (a.settledAt ?? a.updatedAt) || b.seq - a.seq);
  return { active, processed: processed.slice(0, 10) };
}

/** R145-r2 D6 统一入口：损坏/归档的 v3 文档 fail-closed；缺失 v3 键或合法 v3 文档时按规则合并未接管旧数据。 */
export function deriveUnifiedQaInbox(metadata: Record<string, unknown> | null | undefined, agentId: string, doc: QaDoc | null, now: number): QaInboxView {
  const rawPresent = qaMetadataKeyPresent(metadata);
  if (rawPresent && !doc) return { active: [], processed: [] };
  if (doc && doc.archivedAt !== null) return { active: [], processed: [] };
  return deriveQaInboxView(doc, now, { metadata, agentId, allowLegacy: true });
}

export function countUnifiedQaActionable(metadata: Record<string, unknown> | null | undefined, agentId: string, doc: QaDoc | null, now: number): number {
  return deriveUnifiedQaInbox(metadata, agentId, doc, now).active.length;
}
