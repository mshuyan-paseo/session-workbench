import {
  actionSubmitsSelections, buildChoiceSubmitMessage, choiceInputKey, choiceSubmitMessageId, deriveChoiceCardView,
  newChoicesDoc, DEFAULT_TTL_HOURS, MAX_CARDS, MAX_NOTE_LENGTH,
  type ChoiceCardInput, type ChoiceCardView, type ChoiceControlInput, type ChoiceControlOutput,
  type ChoiceResolved, type ChoiceResolveInput, type ChoicesDoc, type ChoiceSubmission, type StoredChoiceCard,
} from "../../shared/choices.ts";
import { ChoiceStore } from "./store.ts";
import { sanitizeText } from "../../shared/sanitize.ts";

/** 回传发送面：真实 PaseoApi.agents.ref(id).send 满足该契约（R50 统一 queue，不打断并发任务）。 */
export type ChoiceSend = (agentId: string, text: string, options: { messageId: string; activeTurnBehavior: string }) => Promise<void>;

/**
 * 派单 207-A S-03：单次 send 的有界等待上限。宿主 RPC 硬帽约 30s，SDK send 超时为 150s；
 * 插件在锁外只等待此有界时长，超时即按发送失败落 sendFailed:true 并允许幂等重试，绝不阻塞 metadata 事务锁。
 */
export const CHOICE_SEND_TIMEOUT_MS = 20_000;
/** 派单 207-A S-04：发送失败 warning 节流表的容量上限（按 ${agentId}:${cardId} 键，FIFO/LRU 淘汰）。 */
export const SEND_FAILURE_WARN_MAX_KEYS = 256;

export interface ChoiceServiceOptions {
  send: ChoiceSend;
  /** R50：每次创建/提交/撤回落盘后主动通知目标引擎立即重评估并刷新定时器。 */
  onChoicesChanged?: (agentId: string) => void;
  /** 发送有界超时（毫秒）；测试注入短超时，生产默认 CHOICE_SEND_TIMEOUT_MS。 */
  sendTimeoutMs?: number;
}

export interface ChoiceResolveOutcome {
  card: ChoiceCardView;
  alreadyResolved: boolean;
}

/** submit 阶段 1（metadata 事务锁内）产出：要么幂等返回既有提交态，要么已落盘待发提交、需锁外发送。 */
type PreparedSubmit =
  | { kind: "done"; view: ChoiceCardView }
  | { kind: "send"; card: StoredChoiceCard; submission: ChoiceSubmission; view: ChoiceCardView };

/**
 * 会话确认卡片服务（R50 三模式统一 + 按卡撤回 + TTL）：
 * 官方 agent.metadata 串行事务，首写获胜 + 确定性 messageId 幂等。
 * 创建立即返回（不阻塞执行器）；提交采用两阶段（S-03）：
 *   ① 短事务内校验并落盘 submission（sendFailed:false，pending 计数立即清零）后立即释放事务锁；
 *   ② 锁外有界等待 send（queue 回传，不打断后台任务）；失败/超时再进第二个短事务标记 sendFailed:true，
 *      保留已有 submission 不回退 pending，后续重试复用同一 messageId 与原提交内容。
 */
export class ChoiceService {
  private disposed = false;
  private store: ChoiceStore;
  private send: ChoiceSend;
  private onChoicesChanged: ((agentId: string) => void) | undefined;
  private sendTimeoutMs: number;
  /** 发送失败 warning 节流：键 `${agentId}:${cardId}`，Set 插入顺序即 FIFO/LRU，容量有界。 */
  private sendFailureWarned = new Set<string>();

  constructor(store: ChoiceStore, options: ChoiceServiceOptions) {
    this.store = store;
    this.send = options.send;
    this.onChoicesChanged = options.onChoicesChanged;
    const rawTimeout = options.sendTimeoutMs;
    this.sendTimeoutMs = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.max(1, Math.floor(rawTimeout))
      : CHOICE_SEND_TIMEOUT_MS;
  }

  /** 发送失败脱敏 warning（界面行为不变，仅日志）；同会话同卡只记一次，节流表有界且 dispose 清空。 */
  private warnSendFailure(agentId: string, cardId: string, error: unknown): void {
    const key = `${agentId}:${cardId}`;
    if (this.sendFailureWarned.has(key)) return;
    this.sendFailureWarned.add(key);
    while (this.sendFailureWarned.size > SEND_FAILURE_WARN_MAX_KEYS) {
      const oldest = this.sendFailureWarned.values().next().value as string | undefined;
      if (oldest === undefined) break;
      this.sendFailureWarned.delete(oldest);
    }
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

  /** 锁外有界发送：超时按失败处理；底层超时后迟到的 resolve/reject 均被安全消费，绝不产生未处理拒绝。 */
  private async sendOutsideLock(agentId: string, text: string, messageId: string): Promise<void> {
    const timeoutMs = this.sendTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = Promise.resolve().then(() => this.send(agentId, text, { messageId, activeTurnBehavior: "queue" }));
    // 无论竞态胜者是谁，底层 attempt 的迟到 rejection 都必须有处理器。
    void attempt.catch(() => {});
    try {
      await Promise.race([
        attempt,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`多选卡片回传发送超时（${timeoutMs}ms），选择已保留，可稍后重试`)), timeoutMs);
          (timer as { unref?: () => void }).unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** 创建卡片：整批校验已由工具 schema 完成；落盘 + 超限时淘汰最旧已提交/已撤回/已过期未提交卡（活跃待确认卡永不淘汰）。 */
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
      // 派单 207-A S-05：超出 MAX_CARDS 时移除最旧已提交/已撤回/已过期未提交卡（同一 now 判定过期）；
      // 过期未提交卡已无法作答（submit 明确拒绝），属终态垃圾可淘汰；活跃未过期待确认卡仍绝不淘汰。
      let entries = Object.values(cards);
      while (entries.length > MAX_CARDS) {
        const evictable = entries
          .filter(c => c.submission !== null || c.resolved != null || !(c.expiresAt > now))
          .sort((a, b) => a.createdAt - b.createdAt || (a.cardId < b.cardId ? -1 : a.cardId > b.cardId ? 1 : 0))[0];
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

  /** 提交：首写获胜、幂等、send 失败可重试（messageId 不变）；两阶段落盘/外发，RPC 返回即状态已落盘。 */
  async submit(agentId: string, cardId: string, actionId: string, selectedIds: readonly string[], note?: string): Promise<ChoiceCardView> {
    // ---------- 阶段 1：短事务（只做校验 + 落盘提交态/去重），不 await send ----------
    const prepared = await this.store.transaction(agentId, async (): Promise<PreparedSubmit> => {
      const doc = await this.store.readDocLocked(agentId);
      if (!doc) throw new Error(`会话 ${agentId} 没有多选卡片`);
      const card = doc.cards[cardId];
      if (!card) throw new Error(`卡片 ${cardId} 不存在`);
      if (doc.archivedAt !== null) throw new Error(`会话 ${agentId} 已归档，卡片不可提交`);
      const now = Date.now();
      const messageId = choiceSubmitMessageId(agentId, cardId);

      // 已提交（非失败/在途）：首写获胜，幂等返回既有提交态，不再 send（在途并发提交同样在此收敛）。
      if (card.submission && !card.submission.sendFailed) {
        return { kind: "done", view: deriveChoiceCardView(card, now, false) };
      }

      let submission: ChoiceSubmission;
      if (card.submission && card.submission.sendFailed) {
        // 重试发送失败态：messageId/原提交（含 note 与 selectedIds）不变，先恢复提交态再锁外重发。
        submission = { ...card.submission, sendFailed: false };
      } else {
        // 已撤回/标记已解决：不可再提交。
        if (card.resolved != null) throw new Error(`卡片 ${cardId} 已撤回，不可提交`);

        // 首次提交：校验过期/动作/条目/模式；提交类语义统一走 actionSubmitsSelections。
        if (!(card.expiresAt > now)) throw new Error(`卡片 ${cardId} 已过期，不可提交`);
        const action = card.actions.find(a => a.id === actionId);
        if (!action) throw new Error(`动作 ${actionId} 不存在于卡片 ${cardId}`);
        const itemIds = new Set(card.items.map(i => i.id));
        for (const id of selectedIds) {
          if (!itemIds.has(id)) throw new Error(`所选条目 ${id} 不存在于卡片 ${cardId}`);
        }
        const mode = card.mode ?? "multi";
        const cleanNote = typeof note === "string" ? note.trim().slice(0, MAX_NOTE_LENGTH) : "";
        const submits = actionSubmitsSelections(action);
        let effectiveSelected: string[];
        if (mode === "text") {
          if (submits && (card.noteRequired ?? true) && cleanNote.length === 0) {
            throw new Error(`文本回答不能为空，请输入回答或选择推荐答案后再提交`);
          }
          effectiveSelected = [];
        } else {
          if (mode === "single" && selectedIds.length > 1) {
            throw new Error(`单选卡片 ${cardId} 最多只能选择 1 项`);
          }
          // 服务端拦截零勾选（不只客户端禁用）：提交类动作必须至少勾选一项。
          if (submits && selectedIds.length === 0) {
            throw new Error(`动作 ${actionId} 需要至少勾选一项后再提交`);
          }
          effectiveSelected = submits ? [...selectedIds] : [];
        }
        submission = {
          action: actionId,
          selectedIds: effectiveSelected,
          ...(cleanNote.length > 0 ? { note: cleanNote } : {}),
          messageId,
          submittedAt: now,
          sendFailed: false,
        };
      }
      // 先落盘「选择已记录」，事务提交即释放锁；发送在锁外进行。
      const recordedCard: StoredChoiceCard = { ...card, submission };
      const recorded: ChoicesDoc = { ...doc, cards: { ...doc.cards, [cardId]: recordedCard }, updatedAt: now };
      await this.store.writeDocLocked(agentId, recorded);
      return { kind: "send", card: recordedCard, submission, view: deriveChoiceCardView(recordedCard, now, false) };
    });

    if (prepared.kind === "done") return prepared.view;

    // ---------- 阶段 2：锁外有界发送；失败/超时回短事务标记 sendFailed:true（保留 submission） ----------
    try {
      await this.sendOutsideLock(agentId, buildChoiceSubmitMessage(prepared.card, prepared.submission), prepared.submission.messageId);
      this.notifyChanged(agentId);
      return prepared.view;
    } catch (error) {
      this.warnSendFailure(agentId, cardId, error);
      const failedView = await this.store.transaction(agentId, async (): Promise<ChoiceCardView> => {
        const fresh = await this.store.readDocLocked(agentId);
        const freshCard = fresh?.cards[cardId];
        const now = Date.now();
        if (!fresh || !freshCard) return deriveChoiceCardView(prepared.card, now, false);
        // 仅标记本次提交的发送失败；保留已有 submission，绝不清空选择、不回退 pending、不破坏幂等 messageId。
        if (!freshCard.submission || freshCard.submission.messageId !== prepared.submission.messageId) {
          return deriveChoiceCardView(freshCard, now, false);
        }
        if (freshCard.submission.sendFailed) return deriveChoiceCardView(freshCard, now, false);
        const failedCard: StoredChoiceCard = { ...freshCard, submission: { ...freshCard.submission, sendFailed: true } };
        const failed: ChoicesDoc = { ...fresh, cards: { ...fresh.cards, [cardId]: failedCard }, updatedAt: now };
        await this.store.writeDocLocked(agentId, failed);
        return deriveChoiceCardView(failedCard, now, false);
      });
      this.notifyChanged(agentId);
      return failedView;
    }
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
    this.sendFailureWarned.clear();
    await this.store.dispose();
  }
}
