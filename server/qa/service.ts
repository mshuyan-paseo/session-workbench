import {
  MAX_QA_ANSWERS,
  newQaAnswersDoc,
  orderedQaAnswerIds,
  qaAnswerInputSchema,
  qaControlInputSchema,
  type QaAnswerInput,
  type QaAnswerItem,
  type QaAnswersDoc,
  type QaControlInput,
  type QaControlOutput,
} from "../../shared/qa-answers.ts";
import { QaAnswerStore } from "./store.ts";

export interface QaAnswerServiceOptions {
  /** 测试可注入确定性时钟（毫秒）；生产缺省 Date.now。 */
  now?: () => number;
}

export interface QaPublishResult {
  answerId: string;
  created: boolean;
  unreadCount: number;
  totalCount: number;
}

function sequenceOf(answerId: string): number {
  return Number(/(\d+)$/.exec(answerId)?.[1] ?? 0);
}

function countsOf(items: Readonly<Record<string, QaAnswerItem>>): { unreadCount: number; totalCount: number } {
  const values = Object.values(items);
  let unreadCount = 0;
  for (const item of values) if (!item.read) unreadCount += 1;
  return { unreadCount, totalCount: values.length };
}

/** 容量淘汰：优先最老的已读（createdAt 升序、同时间按序号升序）；全为未读时按最老创建时间淘汰。 */
function evictOverflow(items: Record<string, QaAnswerItem>): Record<string, QaAnswerItem> {
  let entries = Object.values(items);
  if (entries.length <= MAX_QA_ANSWERS) return items;
  const oldestFirst = (a: QaAnswerItem, b: QaAnswerItem) =>
    a.createdAt - b.createdAt
    || sequenceOf(a.answerId) - sequenceOf(b.answerId)
    || (a.answerId < b.answerId ? -1 : a.answerId > b.answerId ? 1 : 0);
  while (entries.length > MAX_QA_ANSWERS) {
    const readCandidates = entries.filter(item => item.read).sort(oldestFirst);
    const victim = readCandidates[0] ?? entries.slice().sort(oldestFirst)[0];
    if (!victim) break;
    delete items[victim.answerId];
    entries = Object.values(items);
  }
  return items;
}

function inputError(input: QaAnswerInput | unknown): Error {
  const parsed = qaAnswerInputSchema.safeParse(input);
  if (parsed.success) return new Error("问答回答入参非法");
  return new Error(parsed.error.issues.map(issue => `${issue.path.join(".") || "input"}: ${issue.message}`).join("；"));
}

/**
 * R122 问答回答服务：独立 metadata 键 + 共享 MetadataTransactionManager 原子事务。
 * 所有写操作新鲜读后只替换 QA 键；标记读态幂等且无变化零写入；移除/更新不存在 ID 明确报错。
 */
export class QaAnswerService {
  private disposed = false;
  private store: QaAnswerStore;
  private clock: () => number;

  constructor(store: QaAnswerStore, options: QaAnswerServiceOptions = {}) {
    this.store = store;
    this.clock = options.now ?? Date.now;
  }

  private timestamp(): number {
    const raw = this.clock();
    const value = typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : Date.now();
    return Math.max(0, value);
  }

  /** 发布新回答或按既有 answerId 原位更新（更新正文重标未读并置顶；不存在的 answerId 明确报错）。 */
  async publish(agentId: string, input: QaAnswerInput): Promise<QaPublishResult> {
    const parsed = qaAnswerInputSchema.safeParse(input);
    if (!parsed.success) throw inputError(input);
    const data = parsed.data;
    const cleanSummary = data.summary === undefined ? undefined : data.summary.trim();
    const cleanDetail = data.detail === undefined ? undefined : data.detail.trim();

    return this.store.transaction(agentId, async () => {
      const existingDoc = await this.store.readDocLocked(agentId);
      const doc = existingDoc ?? newQaAnswersDoc(agentId);
      const now = this.timestamp();
      let seq = doc.seq;
      let answerId: string;
      let item: QaAnswerItem;
      let created: boolean;

      if (data.answerId !== undefined) {
        const existing = doc.items[data.answerId];
        if (!existing) throw new Error(`回答 ${data.answerId} 不存在，无法更新`);
        // 可选字段：更新时未传（undefined）保留旧值；传空串/纯空白显式清除；传非空替换。
        const summary = cleanSummary === undefined ? existing.summary : cleanSummary.length > 0 ? cleanSummary : undefined;
        const detail = cleanDetail === undefined ? existing.detail : cleanDetail.length > 0 ? cleanDetail : undefined;
        answerId = existing.answerId;
        item = {
          answerId,
          question: data.question,
          ...(summary !== undefined ? { summary } : {}),
          answer: data.answer,
          ...(detail !== undefined ? { detail } : {}),
          read: false,
          readAt: null,
          createdAt: existing.createdAt,
          // 单调推进 updatedAt：即使同一毫秒内补充完善，也保证最新更新排到最前。
          updatedAt: now > existing.updatedAt ? now : existing.updatedAt + 1,
        };
        created = false;
      } else {
        let next = Math.max(doc.seq, ...Object.keys(doc.items).map(sequenceOf)) + 1;
        while (doc.items[`qa-${next}`] !== undefined) next += 1;
        seq = next;
        answerId = `qa-${next}`;
        item = {
          answerId,
          question: data.question,
          ...(cleanSummary !== undefined && cleanSummary.length > 0 ? { summary: cleanSummary } : {}),
          answer: data.answer,
          ...(cleanDetail !== undefined && cleanDetail.length > 0 ? { detail: cleanDetail } : {}),
          read: false,
          readAt: null,
          createdAt: now,
          updatedAt: now,
        };
        created = true;
      }

      let items: Record<string, QaAnswerItem> = { ...doc.items, [answerId]: item };
      items = evictOverflow(items);
      const nextDoc: QaAnswersDoc = {
        version: 1,
        agentId,
        seq,
        order: orderedQaAnswerIds(items),
        items,
      };
      await this.store.writeDocLocked(agentId, nextDoc);
      const counts = countsOf(nextDoc.items);
      return { answerId, created, ...counts };
    });
  }

  /** 标已读：已读幂等零写；未读写 read=true/readAt=now（不改 updatedAt/排序）。 */
  async markRead(agentId: string, answerId: string): Promise<QaControlOutput> {
    return this.store.transaction(agentId, async () => {
      const doc = await this.store.readDocLocked(agentId);
      if (!doc) throw new Error(`回答 ${answerId} 不存在`);
      const existing = doc.items[answerId];
      if (!existing) throw new Error(`回答 ${answerId} 不存在`);
      if (existing.read === true) return { ok: true, ...countsOf(doc.items), item: existing };
      const now = this.timestamp();
      const item: QaAnswerItem = { ...existing, read: true, readAt: now };
      const items = { ...doc.items, [answerId]: item };
      await this.store.writeDocLocked(agentId, { ...doc, items });
      return { ok: true, ...countsOf(items), item };
    });
  }

  /** 标未读：未读幂等零写；已读写 read=false/readAt=null。 */
  async markUnread(agentId: string, answerId: string): Promise<QaControlOutput> {
    return this.store.transaction(agentId, async () => {
      const doc = await this.store.readDocLocked(agentId);
      if (!doc) throw new Error(`回答 ${answerId} 不存在`);
      const existing = doc.items[answerId];
      if (!existing) throw new Error(`回答 ${answerId} 不存在`);
      if (existing.read !== true) return { ok: true, ...countsOf(doc.items), item: existing };
      const item: QaAnswerItem = { ...existing, read: false, readAt: null };
      const items = { ...doc.items, [answerId]: item };
      await this.store.writeDocLocked(agentId, { ...doc, items });
      return { ok: true, ...countsOf(items), item };
    });
  }

  /** 全部标已读：无文档/无未读幂等零写；否则所有未读一次性写 readAt=now。 */
  async markAllRead(agentId: string): Promise<QaControlOutput> {
    return this.store.transaction(agentId, async () => {
      const doc = await this.store.readDocLocked(agentId);
      if (!doc) return { ok: true, unreadCount: 0, totalCount: 0 };
      const entries = Object.values(doc.items);
      if (!entries.some(item => !item.read)) return { ok: true, ...countsOf(doc.items) };
      const now = this.timestamp();
      const items: Record<string, QaAnswerItem> = {};
      for (const [id, item] of Object.entries(doc.items)) {
        items[id] = item.read ? item : { ...item, read: true, readAt: now };
      }
      await this.store.writeDocLocked(agentId, { ...doc, items });
      return { ok: true, ...countsOf(items) };
    });
  }

  /** 单条移除：删除 items 条目并同步 order；未知 ID 明确报错不静默成功。 */
  async remove(agentId: string, answerId: string): Promise<QaControlOutput> {
    return this.store.transaction(agentId, async () => {
      const doc = await this.store.readDocLocked(agentId);
      if (!doc) throw new Error(`回答 ${answerId} 不存在`);
      const existing = doc.items[answerId];
      if (!existing) throw new Error(`回答 ${answerId} 不存在`);
      const items = { ...doc.items };
      delete items[answerId];
      const order = doc.order.filter(id => id !== answerId);
      // 对历史 order 不完整的数据以 items 实际键兜底补齐（保序追加）。
      const missing = orderedQaAnswerIds(items).filter(id => !order.includes(id));
      const nextDoc: QaAnswersDoc = { ...doc, items, order: [...order, ...missing] };
      await this.store.writeDocLocked(agentId, nextDoc);
      return { ok: true, ...countsOf(items), item: existing };
    });
  }

  async control(input: QaControlInput): Promise<QaControlOutput> {
    if (this.disposed) throw new Error("问答面板插件已停止");
    const parsed = qaControlInputSchema.safeParse(input);
    if (!parsed.success) throw inputError(input);
    const data = parsed.data;
    if (data.action === "mark_read") return this.markRead(data.agentId, data.answerId);
    if (data.action === "mark_unread") return this.markUnread(data.agentId, data.answerId);
    if (data.action === "mark_all_read") return this.markAllRead(data.agentId);
    return this.remove(data.agentId, data.answerId);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.store.dispose();
  }
}

export { QaAnswerService as QaAnswersService };
