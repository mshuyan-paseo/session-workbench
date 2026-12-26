import type { QaDoc, QaTopic } from "../../shared/qa-contract.ts";

export interface QaInboxEntry {
  topic: QaTopic;
  pending: boolean;
}

export interface QaInboxView {
  active: QaInboxEntry[];
  processed: QaTopic[];
}

/** 单一极简列表模型：橙（待选）优先、蓝（未读）其次；组内 updatedAt 新→旧、同刻 seq 大→小；已处理仅最近 10 条。 */
export function deriveQaInboxView(doc: QaDoc | null, now: number): QaInboxView {
  if (!doc) return { active: [], processed: [] };
  const active: QaInboxEntry[] = [];
  const processed: QaTopic[] = [];
  for (const topic of Object.values(doc.topics)) {
    const pending = topic.awaiting !== null && topic.awaiting.expiresAt > now;
    const unread = topic.unreadAssistant;
    if (pending || unread) active.push({ topic, pending });
    else processed.push(topic);
  }
  active.sort((a, b) => Number(b.pending) - Number(a.pending) || b.topic.updatedAt - a.topic.updatedAt || b.topic.seq - a.topic.seq);
  processed.sort((a, b) => (b.settledAt ?? b.updatedAt) - (a.settledAt ?? a.updatedAt) || b.seq - a.seq);
  return { active, processed: processed.slice(0, 10) };
}
