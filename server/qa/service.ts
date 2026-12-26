import {
  MAX_QA_ANSWERS,
  newQaAnswersDoc,
  orderedQaAnswerIds,
  qaAnswerInputSchema,
  qaAnswersDocSchema,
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
  const values: QaAnswerItem[] = [];
  for (const key of Object.keys(items)) {
    if (Object.hasOwn(items, key) && items[key]) values.push(items[key]!);
  }
  let unreadCount = 0;
  for (const item of values) if (!item.read) unreadCount += 1;
  return { unreadCount, totalCount: values.length };
}

/**
 * 容量淘汰：优先最老的已读（createdAt 升序、同时间按序号升序）；全为未读时按最老创建时间淘汰。
 * R122-S-02：改用 Map 自有键删除并设确定性收敛防线，绝不通过 items[item.answerId] 命中原型链或死循环。
 */
function evictOverflow(items: Record<string, QaAnswerItem>): Record<string, QaAnswerItem> {
  const working = new Map<string, QaAnswerItem>();
  for (const key of Object.keys(items)) {
    if (Object.hasOwn(items, key) && items[key]) working.set(key, items[key]!);
  }
  if (working.size <= MAX_QA_ANSWERS) return items;
  const oldestFirst = (a: QaAnswerItem, b: QaAnswerItem) =>
    a.createdAt - b.createdAt
    || sequenceOf(a.answerId) - sequenceOf(b.answerId)
    || (a.answerId < b.answerId ? -1 : a.answerId > b.answerId ? 1 : 0);
  let guard = working.size + 1;
  while (working.size > MAX_QA_ANSWERS && guard > 0) {
    guard -= 1;
    let victim: { key: string; item: QaAnswerItem } | null = null;
    for (const [key, item] of working) {
      if (item.read && (!victim || oldestFirst(item, victim.item) < 0)) victim = { key, item };
    }
    if (!victim) {
      for (const [key, item] of working) {
        if (!victim || oldestFirst(item, victim.item) < 0) victim = { key, item };
      }
    }
    if (!victim || !working.delete(victim.key)) break;
  }
  if (working.size > MAX_QA_ANSWERS) {
    throw new Error("问答回答容量淘汰未能收敛，已拒绝写入");
  }
  return Object.fromEntries(working);
}

function inputError(input: QaAnswerInput | unknown): Error {
  const parsed = qaAnswerInputSchema.safeParse(input);
  if (parsed.success) return new Error("问答回答入参非法");
  return new Error(parsed.error.issues.map(issue => `${issue.path.join(".") || "input"}: ${issue.message}`).join("；"));
}

/**
 * R122 问答回答服务：独立 metadata 键 + 共享 MetadataTransactionManager 原子事务。
 * 所有写操作新鲜读后只替换 QA 键。R127 起用户「标已读」即直接移除该回答、「全部已读」即清空全部回答
 * （含旧版 read:true 残留），仅真实删除/清空时写盘且永远保留 seq 单调不回退；
 * remove RPC 与 markRead 复用同一移除逻辑，mark_unread 与 read/readAt 字段仅作滚动升级兼容保留。
 * 无文档/未知 answerId 明确报错不静默成功，更新不存在 ID 同样报错。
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

  /** R122-S-02：服务层写盘前最终不变量硬校验；任何非法/错属状态在 setMetadata 前即抛错，绝不落盘。 */
  private async writeValidated(agentId: string, nextDoc: QaAnswersDoc): Promise<void> {
    const parsed = qaAnswersDocSchema.parse(nextDoc);
    if (parsed.agentId !== agentId) {
      throw new Error("问答回答归属校验失败，已拒绝写入");
    }
    await this.store.writeDocLocked(agentId, parsed);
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
        if (!Object.hasOwn(doc.items, data.answerId)) throw new Error(`回答 ${data.answerId} 不存在，无法更新`);
        const existing = doc.items[data.answerId]!;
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
        while (Object.hasOwn(doc.items, `qa-${next}`)) next += 1;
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
      await this.writeValidated(agentId, nextDoc);
      const counts = countsOf(nextDoc.items);
      return { answerId, created, ...counts };
    });
  }

  /**
   * R127 标已读即直接移除：从未读或旧版 read:true 残留都直接删除该回答并同步 items/order，
   * 保留 seq 单调不回退；返回剩余计数与被移除前的原 item。与 remove 复用同一移除逻辑。
   */
  async markRead(agentId: string, answerId: string): Promise<QaControlOutput> {
    return this.removeAnswer(agentId, answerId);
  }

  /**
   * 标未读（滚动升级兼容保留）：仅可能作用于旧版已落盘的 read:true 残留（或旧端显式调用）；
   * 未读幂等零写；已读翻回 read=false/readAt=null，不改 updatedAt/排序。
   */
  async markUnread(agentId: string, answerId: string): Promise<QaControlOutput> {
    return this.store.transaction(agentId, async () => {
      const doc = await this.store.readDocLocked(agentId);
      if (!doc) throw new Error(`回答 ${answerId} 不存在`);
      if (!Object.hasOwn(doc.items, answerId)) throw new Error(`回答 ${answerId} 不存在`);
      const existing = doc.items[answerId]!;
      if (existing.read !== true) return { ok: true, ...countsOf(doc.items), item: existing };
      const item: QaAnswerItem = { ...existing, read: false, readAt: null };
      const items = { ...doc.items, [answerId]: item };
      await this.writeValidated(agentId, { ...doc, items });
      return { ok: true, ...countsOf(items), item };
    });
  }

  /**
   * R127 全部已读即清空全部回答：items 置 {}、order 置 []，保留 doc.seq 单调不回退；
   * 包括任何旧版 read:true 残留一并清除。无文档或 items 本身为空时幂等零写并返回精确零计数。
   */
  async markAllRead(agentId: string): Promise<QaControlOutput> {
    return this.store.transaction(agentId, async () => {
      const doc = await this.store.readDocLocked(agentId);
      if (!doc) return { ok: true, unreadCount: 0, totalCount: 0, markedVersions: {} };
      if (countsOf(doc.items).totalCount === 0) return { ok: true, unreadCount: 0, totalCount: 0, markedVersions: {} };
      // R134 r2 / D2：在事务内对本次实际清空的每个条目做权威版本快照（含旧版 read:true 残留），随回执返回。
      const markedVersions = Object.fromEntries(Object.entries(doc.items).map(([id, entry]) => [
        id,
        { createdAt: entry.createdAt, updatedAt: entry.updatedAt, read: entry.read === true },
      ]));
      // 清空全部回答但保留 seq（历史最高已分配序号），后续新回答仍取 seq+1，绝不复用任何已删 ID。
      await this.writeValidated(agentId, { ...doc, items: {}, order: [] });
      return { ok: true, unreadCount: 0, totalCount: 0, markedVersions };
    });
  }

  /** 单条移除（保留 action remove 兼容）：与 markRead 复用同一移除逻辑，未知 ID/无文档明确报错。 */
  async remove(agentId: string, answerId: string): Promise<QaControlOutput> {
    return this.removeAnswer(agentId, answerId);
  }

  /** markRead 与 remove 的唯一移除实现：删除 items 条目并同步 order，保留 seq；返回原 item 与剩余计数。 */
  private async removeAnswer(agentId: string, answerId: string): Promise<QaControlOutput> {
    return this.store.transaction(agentId, async () => {
      const doc = await this.store.readDocLocked(agentId);
      if (!doc) throw new Error(`回答 ${answerId} 不存在`);
      if (!Object.hasOwn(doc.items, answerId)) throw new Error(`回答 ${answerId} 不存在`);
      const existing = doc.items[answerId]!;
      const items = { ...doc.items };
      delete items[answerId];
      const order = doc.order.filter(id => id !== answerId);
      // 对历史 order 不完整的数据以 items 实际键兜底补齐（保序追加）。
      const missing = orderedQaAnswerIds(items).filter(id => !order.includes(id));
      const nextDoc: QaAnswersDoc = { ...doc, items, order: [...order, ...missing] };
      await this.writeValidated(agentId, nextDoc);
      // R134 r2 / D2：item 是被删除时刻的权威原条目；额外显式回执 markedUpdatedAt/markedVersions 供客户端写 tombstone。
      return {
        ok: true, ...countsOf(items), item: existing,
        markedUpdatedAt: existing.updatedAt,
        markedVersions: { [answerId]: { createdAt: existing.createdAt, updatedAt: existing.updatedAt, read: existing.read === true } },
      };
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
