import {
  buildChoiceSubmitMessage, choiceInputKey, choiceSubmitMessageId, deriveChoiceCardView,
  newChoicesDoc, DEFAULT_TTL_HOURS, MAX_CARDS,
  type ChoiceCardInput, type ChoiceCardView, type ChoiceControlInput, type ChoiceControlOutput,
  type ChoicesDoc, type StoredChoiceCard,
} from "../../shared/choices.ts";
import { ChoiceStore } from "./store.ts";
import { sanitizeText } from "../../shared/sanitize.ts";

/** 回传发送面：真实 PaseoApi.agents.ref(id).send 满足该契约（方法双变）。 */
export type ChoiceSend = (agentId: string, text: string, options: { messageId: string; activeTurnBehavior: string }) => Promise<void>;

/**
 * 多选卡片会话级服务：官方 agent.metadata 串行事务，首写获胜 + 确定性 messageId 幂等。
 * 创建立即返回（不阻塞执行器）；提交经 RPC 落盘后 send 回传结构化消息（steer）。
 */
export class ChoiceService {
  private disposed = false;
  private store: ChoiceStore;
  private send: ChoiceSend;
  /** 发送失败 warning 按卡节流（同卡重试不重复刷日志，遵循现有日志节流约定）。 */
  private sendFailureWarned = new Set<string>();

  constructor(store: ChoiceStore, options: { send: ChoiceSend }) {
    this.store = store;
    this.send = options.send;
  }

  /** 发送失败脱敏 warning（界面行为不变，仅日志）；同卡只记一次。 */
  private warnSendFailure(cardId: string, error: unknown): void {
    if (this.sendFailureWarned.has(cardId)) return;
    this.sendFailureWarned.add(cardId);
    console.warn(`[session-workbench] 多选卡片回传发送失败（非致命，选择已记录可重试）：${sanitizeText(error)}`);
  }

  private viewsOf(doc: ChoicesDoc | null, now: number): ChoiceCardView[] {
    if (!doc) return [];
    const archived = doc.archivedAt !== null;
    return Object.values(doc.cards)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(card => deriveChoiceCardView(card, now, archived));
  }

  /** 创建卡片：整批校验已由工具 schema 完成；落盘 + 淘汰最旧已提交卡（未提交不淘汰）。 */
  createCard(agentId: string, input: ChoiceCardInput): Promise<{ cardId: string; view: ChoiceCardView }> {
    return this.store.transaction(agentId, async () => {
      const doc = (await this.store.readDocLocked(agentId)) ?? newChoicesDoc(agentId);
      const now = Date.now();
      const cardId = `c-${doc.nextSeq}`;
      const ttlHours = input.ttlHours ?? DEFAULT_TTL_HOURS;
      const card: StoredChoiceCard = {
        cardId,
        inputKey: choiceInputKey(input),
        title: input.title,
        ...(input.hint !== undefined ? { hint: input.hint } : {}),
        groups: input.groups ?? [],
        items: input.items,
        actions: input.actions,
        createdAt: now,
        expiresAt: now + ttlHours * 3600_000,
        submission: null,
      };
      const cards = { ...doc.cards, [cardId]: card };
      // 淘汰：超出 MAX_CARDS 时移除最旧已提交卡；未提交卡绝不淘汰。
      let entries = Object.values(cards);
      while (entries.length > MAX_CARDS) {
        const oldestSubmitted = entries
          .filter(c => c.submission !== null)
          .sort((a, b) => a.createdAt - b.createdAt)[0];
        if (!oldestSubmitted) break;
        delete cards[oldestSubmitted.cardId];
        entries = Object.values(cards);
      }
      const next: ChoicesDoc = { ...doc, cards, nextSeq: doc.nextSeq + 1, updatedAt: now, archivedAt: null };
      await this.store.writeDocLocked(agentId, next);
      return { cardId, view: deriveChoiceCardView(card, now, false) };
    });
  }

  /** 提交：首写获胜、幂等、send 失败可重试（messageId 不变）。 */
  submit(agentId: string, cardId: string, actionId: string, selectedIds: readonly string[]): Promise<ChoiceCardView> {
    return this.store.transaction(agentId, async () => {
      const doc = await this.store.readDocLocked(agentId);
      if (!doc) throw new Error(`会话 ${agentId} 没有多选卡片`);
      const card = doc.cards[cardId];
      if (!card) throw new Error(`卡片 ${cardId} 不存在`);
      if (doc.archivedAt !== null) throw new Error(`会话 ${agentId} 已归档，卡片不可提交`);
      const now = Date.now();
      const messageId = choiceSubmitMessageId(agentId, cardId);

      // 已提交（非失败）：首写获胜，幂等返回既有提交态，不再 send。
      if (card.submission && !card.submission.sendFailed) {
        return deriveChoiceCardView(card, now, false);
      }

      // 重试发送失败态：messageId 不变，重发；成功转 submitted。
      if (card.submission && card.submission.sendFailed) {
        const submission = { ...card.submission, sendFailed: false };
        try {
          await this.send(agentId, buildChoiceSubmitMessage(card, submission), { messageId, activeTurnBehavior: "steer" });
        } catch (error) {
          this.warnSendFailure(cardId, error);
          const failed: ChoicesDoc = { ...doc, cards: { ...doc.cards, [cardId]: { ...card, submission: { ...card.submission, sendFailed: true } } }, updatedAt: now };
          await this.store.writeDocLocked(agentId, failed);
          return deriveChoiceCardView(failed.cards[cardId], now, false);
        }
        const next: ChoicesDoc = { ...doc, cards: { ...doc.cards, [cardId]: { ...card, submission } }, updatedAt: now };
        await this.store.writeDocLocked(agentId, next);
        return deriveChoiceCardView(next.cards[cardId], now, false);
      }

      // 首次提交：校验过期/动作/条目。
      if (now > card.expiresAt) throw new Error(`卡片 ${cardId} 已过期，不可提交`);
      const action = card.actions.find(a => a.id === actionId);
      if (!action) throw new Error(`动作 ${actionId} 不存在于卡片 ${cardId}`);
      const itemIds = new Set(card.items.map(i => i.id));
      for (const id of selectedIds) {
        if (!itemIds.has(id)) throw new Error(`所选条目 ${id} 不存在于卡片 ${cardId}`);
      }
      // 服务端拦截零勾选（不只客户端禁用）：提交类动作（submitsSelections !== false）必须至少勾选一项。
      if (action.submitsSelections !== false && selectedIds.length === 0) {
        throw new Error(`动作 ${actionId} 需要至少勾选一项后再提交`);
      }
      const effectiveSelected = action.submitsSelections === false ? [] : [...selectedIds];
      const submission = { action: actionId, selectedIds: effectiveSelected, messageId, submittedAt: now, sendFailed: false };
      // 先落盘「选择已记录」，再发送；发送失败标记 sendFailed 保留选择。
      const recorded: ChoicesDoc = { ...doc, cards: { ...doc.cards, [cardId]: { ...card, submission } }, updatedAt: now };
      await this.store.writeDocLocked(agentId, recorded);
      try {
        await this.send(agentId, buildChoiceSubmitMessage(recorded.cards[cardId], submission), { messageId, activeTurnBehavior: "steer" });
      } catch (error) {
        this.warnSendFailure(cardId, error);
        const failed: ChoicesDoc = { ...doc, cards: { ...doc.cards, [cardId]: { ...card, submission: { ...submission, sendFailed: true } } }, updatedAt: now };
        await this.store.writeDocLocked(agentId, failed);
        return deriveChoiceCardView(failed.cards[cardId], now, false);
      }
      return deriveChoiceCardView(recorded.cards[cardId], now, false);
    });
  }

  async getCards(agentId: string): Promise<ChoiceCardView[]> {
    const doc = await this.store.readDoc(agentId);
    return this.viewsOf(doc, Date.now());
  }

  async control(input: ChoiceControlInput): Promise<ChoiceControlOutput> {
    if (input.action === "submit") {
      const card = await this.submit(input.agentId, input.cardId, input.actionId, input.selectedIds);
      return { card };
    }
    return { cards: await this.getCards(input.agentId) };
  }

  /** agent.archive.after：标记归档（客户端视图转 archived）。无文档/已归档零写入。 */
  async archive(agentId: string): Promise<void> {
    await this.store.transaction(agentId, async () => {
      const doc = await this.store.readDocLocked(agentId);
      if (doc && doc.archivedAt === null) {
        await this.store.writeDocLocked(agentId, { ...doc, archivedAt: Date.now() });
      }
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.store.dispose();
  }
}
