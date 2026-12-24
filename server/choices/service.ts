import {
  buildChoiceSubmitMessage, choiceInputKey, choiceSubmitMessageId, deriveChoiceCardView,
  newChoicesDoc, DEFAULT_TTL_HOURS, MAX_CARDS, MAX_NOTE_LENGTH,
  type ChoiceCardInput, type ChoiceCardView, type ChoiceControlInput, type ChoiceControlOutput,
  type ChoiceResolved, type ChoiceResolveInput, type ChoicesDoc, type ChoiceSubmission, type StoredChoiceCard,
} from "../../shared/choices.ts";
import { ChoiceStore } from "./store.ts";
import { sanitizeText } from "../../shared/sanitize.ts";

/** 回传发送面：真实 PaseoApi.agents.ref(id).send 满足该契约（R50 统一 queue，不打断并发任务）。 */
export type ChoiceSend = (agentId: string, text: string, options: { messageId: string; activeTurnBehavior: string }) => Promise<void>;

export interface ChoiceServiceOptions {
  send: ChoiceSend;
  /** R50：每次创建/提交/撤回落盘后主动通知目标引擎立即重评估并刷新定时器。 */
  onChoicesChanged?: (agentId: string) => void;
}

export interface ChoiceResolveOutcome {
  card: ChoiceCardView;
  alreadyResolved: boolean;
}

/**
 * 会话确认卡片服务（R50 三模式统一 + 按卡撤回 + TTL）：
 * 官方 agent.metadata 串行事务，首写获胜 + 确定性 messageId 幂等。
 * 创建立即返回（不阻塞执行器）；提交在事务内先落盘 submission（sendFailed 也不计入待确认），
 * 再以 activeTurnBehavior:"queue" 回传结构化消息，不打断后台正在执行的其他任务。
 */
export class ChoiceService {
  private disposed = false;
  private store: ChoiceStore;
  private send: ChoiceSend;
  private onChoicesChanged: ((agentId: string) => void) | undefined;
  /** 发送失败 warning 按卡节流（同卡重试不重复刷日志，遵循现有日志节流约定）。 */
  private sendFailureWarned = new Set<string>();

  constructor(store: ChoiceStore, options: ChoiceServiceOptions) {
    this.store = store;
    this.send = options.send;
    this.onChoicesChanged = options.onChoicesChanged;
  }

  /** 发送失败脱敏 warning（界面行为不变，仅日志）；同卡只记一次。 */
  private warnSendFailure(cardId: string, error: unknown): void {
    if (this.sendFailureWarned.has(cardId)) return;
    this.sendFailureWarned.add(cardId);
    console.warn(`[session-workbench] 多选卡片回传发送失败（非致命，选择已记录可重试）：${sanitizeText(error)}`);
  }

  private notifyChanged(agentId: string): void {
    try { this.onChoicesChanged?.(agentId); } catch { /* 目标重评估通知失败绝不影响卡片落盘结果 */ }
  }

  private viewsOf(doc: ChoicesDoc | null, now: number): ChoiceCardView[] {
    if (!doc) return [];
    const archived = doc.archivedAt !== null;
    return Object.values(doc.cards)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(card => deriveChoiceCardView(card, now, archived));
  }

  /** 创建卡片：整批校验已由工具 schema 完成；落盘 + 淘汰最旧已提交卡（未提交不淘汰）。 */
  async createCard(agentId: string, input: ChoiceCardInput): Promise<{ cardId: string; view: ChoiceCardView }> {
    const result = await this.store.transaction(agentId, async () => {
      const doc = (await this.store.readDocLocked(agentId)) ?? newChoicesDoc(agentId);
      const now = Date.now();
      const cardId = `c-${doc.nextSeq}`;
      const ttlHours = input.ttlHours ?? DEFAULT_TTL_HOURS;
      const mode = input.mode ?? "multi";
      const card: StoredChoiceCard = {
        cardId,
        inputKey: choiceInputKey(input),
        title: input.title,
        ...(input.hint !== undefined ? { hint: input.hint } : {}),
        ...(input.detail !== undefined && input.detail.length > 0 ? { detail: input.detail } : {}),
        mode,
        allowNote: input.allowNote === true || mode === "text",
        ...(input.notePlaceholder !== undefined ? { notePlaceholder: input.notePlaceholder } : {}),
        ...(input.noteRequired !== undefined ? { noteRequired: input.noteRequired } : {}),
        groups: input.groups ?? [],
        items: input.items,
        actions: input.actions,
        createdAt: now,
        expiresAt: now + ttlHours * 3600_000,
        submission: null,
        resolved: null,
      };
      const cards = { ...doc.cards, [cardId]: card };
      // 淘汰：超出 MAX_CARDS 时移除最旧已提交/已撤回/已过期卡；未提交未撤回未过期卡绝不淘汰。
      // 仅已提交卡可淘汰以保持既有语义；撤回/过期卡不占未提交名额但保守只淘汰已提交卡。
      let entries = Object.values(cards);
      while (entries.length > MAX_CARDS) {
        const evictable = entries
          .filter(c => c.submission !== null || c.resolved != null)
          .sort((a, b) => a.createdAt - b.createdAt)[0];
        if (!evictable) break;
        delete cards[evictable.cardId];
        entries = Object.values(cards);
      }
      const next: ChoicesDoc = { ...doc, cards, nextSeq: doc.nextSeq + 1, updatedAt: now, archivedAt: null };
      await this.store.writeDocLocked(agentId, next);
      return { cardId, view: deriveChoiceCardView(card, now, false) };
    });
    this.notifyChanged(agentId);
    return result;
  }

  /** 提交：首写获胜、幂等、send 失败可重试（messageId 不变）；RPC 返回即已落盘 submission。 */
  async submit(agentId: string, cardId: string, actionId: string, selectedIds: readonly string[], note?: string): Promise<ChoiceCardView> {
    const outcome = await this.store.transaction(agentId, async (): Promise<{ view: ChoiceCardView; changed: boolean }> => {
      const doc = await this.store.readDocLocked(agentId);
      if (!doc) throw new Error(`会话 ${agentId} 没有多选卡片`);
      const card = doc.cards[cardId];
      if (!card) throw new Error(`卡片 ${cardId} 不存在`);
      if (doc.archivedAt !== null) throw new Error(`会话 ${agentId} 已归档，卡片不可提交`);
      const now = Date.now();
      const messageId = choiceSubmitMessageId(agentId, cardId);

      // 已提交（非失败）：首写获胜，幂等返回既有提交态，不再 send。
      if (card.submission && !card.submission.sendFailed) {
        return { view: deriveChoiceCardView(card, now, false), changed: false };
      }

      // 重试发送失败态：messageId/原提交（含 note）不变，重发；成功转 submitted。
      if (card.submission && card.submission.sendFailed) {
        const submission: ChoiceSubmission = { ...card.submission, sendFailed: false };
        try {
          await this.send(agentId, buildChoiceSubmitMessage(card, submission), { messageId, activeTurnBehavior: "queue" });
        } catch (error) {
          this.warnSendFailure(cardId, error);
          const failed: ChoicesDoc = { ...doc, cards: { ...doc.cards, [cardId]: { ...card, submission: { ...card.submission, sendFailed: true } } }, updatedAt: now };
          await this.store.writeDocLocked(agentId, failed);
          return { view: deriveChoiceCardView(failed.cards[cardId], now, false), changed: true };
        }
        const next: ChoicesDoc = { ...doc, cards: { ...doc.cards, [cardId]: { ...card, submission } }, updatedAt: now };
        await this.store.writeDocLocked(agentId, next);
        return { view: deriveChoiceCardView(next.cards[cardId], now, false), changed: true };
      }

      // 已撤回/标记已解决：不可再提交。
      if (card.resolved != null) throw new Error(`卡片 ${cardId} 已撤回，不可提交`);

      // 首次提交：校验过期/动作/条目/模式。
      if (!(card.expiresAt > now)) throw new Error(`卡片 ${cardId} 已过期，不可提交`);
      const action = card.actions.find(a => a.id === actionId);
      if (!action) throw new Error(`动作 ${actionId} 不存在于卡片 ${cardId}`);
      const itemIds = new Set(card.items.map(i => i.id));
      for (const id of selectedIds) {
        if (!itemIds.has(id)) throw new Error(`所选条目 ${id} 不存在于卡片 ${cardId}`);
      }
      const mode = card.mode ?? "multi";
      const cleanNote = typeof note === "string" ? note.trim().slice(0, MAX_NOTE_LENGTH) : "";
      let effectiveSelected: string[];
      if (mode === "text") {
        if (action.submitsSelections !== false && (card.noteRequired ?? true) && cleanNote.length === 0) {
          throw new Error(`文本回答不能为空，请输入回答或选择推荐答案后再提交`);
        }
        effectiveSelected = [];
      } else {
        if (mode === "single" && selectedIds.length > 1) {
          throw new Error(`单选卡片 ${cardId} 最多只能选择 1 项`);
        }
        // 服务端拦截零勾选（不只客户端禁用）：提交类动作（submitsSelections !== false）必须至少勾选一项。
        if (action.submitsSelections !== false && selectedIds.length === 0) {
          throw new Error(`动作 ${actionId} 需要至少勾选一项后再提交`);
        }
        effectiveSelected = action.submitsSelections === false ? [] : [...selectedIds];
      }
      const submission: ChoiceSubmission = {
        action: actionId,
        selectedIds: effectiveSelected,
        ...(cleanNote.length > 0 ? { note: cleanNote } : {}),
        messageId,
        submittedAt: now,
        sendFailed: false,
      };
      // 先落盘「选择已记录」，再发送；发送失败标记 sendFailed 保留选择（pending 计数已立即清零）。
      const recorded: ChoicesDoc = { ...doc, cards: { ...doc.cards, [cardId]: { ...card, submission } }, updatedAt: now };
      await this.store.writeDocLocked(agentId, recorded);
      try {
        await this.send(agentId, buildChoiceSubmitMessage(recorded.cards[cardId], submission), { messageId, activeTurnBehavior: "queue" });
      } catch (error) {
        this.warnSendFailure(cardId, error);
        const failed: ChoicesDoc = { ...doc, cards: { ...doc.cards, [cardId]: { ...card, submission: { ...submission, sendFailed: true } } }, updatedAt: now };
        await this.store.writeDocLocked(agentId, failed);
        return { view: deriveChoiceCardView(failed.cards[cardId], now, false), changed: true };
      }
      return { view: deriveChoiceCardView(recorded.cards[cardId], now, false), changed: true };
    });
    if (outcome.changed) this.notifyChanged(agentId);
    return outcome.view;
  }

  /** R50：按 cardId 精准撤回/标记已解决；已撤回幂等零写，已提交明确拒绝零写。 */
  async resolve(agentId: string, input: ChoiceResolveInput): Promise<ChoiceResolveOutcome> {
    const outcome = await this.store.transaction(agentId, async (): Promise<ChoiceResolveOutcome & { changed: boolean }> => {
      const doc = await this.store.readDocLocked(agentId);
      if (!doc) throw new Error(`会话 ${agentId} 没有多选卡片`);
      const card = doc.cards[input.cardId];
      if (!card) throw new Error(`卡片 ${input.cardId} 不存在`);
      if (doc.archivedAt !== null) throw new Error(`会话 ${agentId} 已归档，卡片不可撤回`);
      if (card.submission) throw new Error(`卡片 ${input.cardId} 已提交，不可撤回`);
      if (card.resolved != null) return { card: deriveChoiceCardView(card, Date.now(), false), alreadyResolved: true, changed: false };
      const now = Date.now();
      const note = typeof input.note === "string" ? input.note.trim() : "";
      const resolved: ChoiceResolved = {
        at: now,
        reason: input.reason ?? "withdrawn",
        ...(note.length > 0 ? { note } : {}),
      };
      const nextCard: StoredChoiceCard = { ...card, resolved };
      const next: ChoicesDoc = { ...doc, cards: { ...doc.cards, [input.cardId]: nextCard }, updatedAt: now };
      await this.store.writeDocLocked(agentId, next);
      return { card: deriveChoiceCardView(nextCard, now, false), alreadyResolved: false, changed: true };
    });
    if (outcome.changed) this.notifyChanged(agentId);
    return { card: outcome.card, alreadyResolved: outcome.alreadyResolved };
  }

  async getCards(agentId: string): Promise<ChoiceCardView[]> {
    const doc = await this.store.readDoc(agentId);
    return this.viewsOf(doc, Date.now());
  }

  async control(input: ChoiceControlInput): Promise<ChoiceControlOutput> {
    if (input.action === "submit") {
      const card = await this.submit(input.agentId, input.cardId, input.actionId, input.selectedIds, input.note);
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
