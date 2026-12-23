import {
  WAITING_USER_DEFAULT_TTL_HOURS,
  WAITING_USER_MAX_ITEMS,
  newWaitingUserDoc,
  resolveClearedWaitingIds,
  type WaitingTimelineEntry,
  type WaitingUserDoc,
  type WaitingUserItem,
} from "../../shared/waiting-user.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import { WaitingUserStore, cardWaitingItemId } from "./store.ts";

export interface WaitingUserClock {
  now(): number;
}

export interface MarkConfirmationResult {
  ok: true;
  skipped?: "native_permission_active";
  itemId?: string;
  expiresAt?: number;
}

export interface ClearConfirmationResult {
  ok: true;
  removedCount: number;
  remainingCount: number;
}

/**
 * R50「等待用户确认」服务端唯一写服务（派单 158 第一段）：
 * - 轻量文字确认登记（执行前查原生 pendingPermissions 防重）；
 * - 模型撤销（默认仅撤 text_confirm；撤卡必须传 cardId；无 scope:"all"）；
 * - 同一清除函数接入 agent.turn.before 与 agent.turn.after（completed/failed/canceled 全算）；
 * - 读时间线失败记 pendingRecheck，下一次钩子放宽窗口补判，零轮询；
 * - 归档清除与损坏数据安全保护。
 */
export class WaitingUserService {
  private store: WaitingUserStore;
  private clock: WaitingUserClock;
  private log: (message: string) => void;
  /** 上一次钩子读取时间线失败的会话集合；下一次钩子到达时自动放宽窗口补判（无轮询）。 */
  private pendingRecheck = new Set<string>();

  constructor(
    store: WaitingUserStore,
    options: { clock?: WaitingUserClock; log?: (message: string) => void } = {},
  ) {
    this.store = store;
    this.clock = options.clock ?? { now: () => Date.now() };
    this.log = options.log ?? (message => console.warn(`[session-workbench] ${sanitizeText(message)}`));
  }

  hasPendingRecheck(agentId: string): boolean {
    return this.pendingRecheck.has(agentId);
  }

  /**
   * 登记轻量纯文字确认（立即返回不阻塞）：
   * - 若宿主实时快照已有原生 pendingPermissions（如 Claude AskUserQuestion），跳过不写盘；
   * - 若已有 text_confirm 项则覆盖更新摘要与过期时间，不影响未提交的 choice_card 项。
   */
  markTextConfirmation(
    agentId: string,
    summary: string,
    ttlHours: number = WAITING_USER_DEFAULT_TTL_HOURS,
  ): Promise<MarkConfirmationResult> {
    return this.store.transaction(agentId, async () => {
      const snap = await this.store.readSnapshotLocked(agentId);
      if (snap.pendingPermissions > 0) {
        return { ok: true, skipped: "native_permission_active" };
      }
      if (snap.corrupt) {
        throw new Error(`会话 ${agentId} 的等待用户确认数据损坏，已保留原数据未覆盖`);
      }
      const now = this.clock.now();
      const base = snap.doc ?? newWaitingUserDoc(agentId);
      const itemId = `prompt:${base.nextSeq}`;
      const expiresAt = now + ttlHours * 3600_000;
      const item: WaitingUserItem = {
        id: itemId,
        kind: "text_confirm",
        summary,
        createdAt: now,
        expiresAt,
      };
      // 保留所有未过期卡片项，替换旧 text_confirm（防同一问题重复刷条）。
      const preserved = base.items.filter(existing => existing.kind !== "text_confirm" && existing.expiresAt > now);
      const items = [...preserved, item].slice(-WAITING_USER_MAX_ITEMS);
      const next: WaitingUserDoc = {
        ...base,
        nextSeq: base.nextSeq + 1,
        archivedAt: null,
        updatedAt: now,
        items,
      };
      await this.store.writeDocLocked(agentId, next);
      return { ok: true, itemId, expiresAt };
    });
  }

  /**
   * 模型主动撤销（派单 158 修订 #4）：
   * - 未传 cardId：仅撤销 text_confirm，不动未提交卡片；
   * - 传 cardId：仅撤销对应 card:<cardId>，不动其他卡片或 text_confirm。
   */
  clearByTool(agentId: string, options: { cardId?: string } = {}): Promise<ClearConfirmationResult> {
    return this.store.transaction(agentId, async () => {
      const snap = await this.store.readSnapshotLocked(agentId);
      if (snap.corrupt || !snap.doc) {
        return { ok: true, removedCount: 0, remainingCount: 0 };
      }
      const targetCardItemId = options.cardId ? cardWaitingItemId(options.cardId) : null;
      const items = snap.doc.items.filter(item => {
        if (targetCardItemId !== null) return item.id !== targetCardItemId;
        return item.kind !== "text_confirm";
      });
      const removedCount = snap.doc.items.length - items.length;
      if (removedCount > 0) {
        await this.store.writeDocLocked(agentId, { ...snap.doc, updatedAt: this.clock.now(), items });
      }
      return { ok: true, removedCount, remainingCount: items.length };
    });
  }

  /**
   * 同一清除函数供 agent.turn.before 与 agent.turn.after（completed/failed/canceled）共用：
   * - 读取本回合全部时间线条目（若上次读取失败处于 pendingRecheck，则放宽至最近 5 个回合补判）；
   * - 读取失败保留等待并记 pendingRecheck，待下一次钩子到达时补判（无轮询）；
   * - 仅移除确定早于真实用户消息（item.createdAt < 用户消息时间，同刻以时间线先后为准）的等待项。
   */
  async reconcileUserReplies(agentId: string, turnId: string | null): Promise<void> {
    const needsRecovery = this.pendingRecheck.has(agentId);
    let entries: readonly WaitingTimelineEntry[];
    try {
      const ref = this.store.ref(agentId);
      if (!ref.timeline?.refetch) return;
      const page = await ref.timeline.refetch({
        direction: "tail",
        limit: needsRecovery ? 5 : 2,
        wholeTurns: true,
      });
      const rawEntries = (page?.entries ?? []) as WaitingTimelineEntry[];
      entries = !needsRecovery && turnId !== null
        ? rawEntries.filter(entry => entry.turnId === turnId)
        : rawEntries;
      if (needsRecovery) this.pendingRecheck.delete(agentId);
    } catch (error) {
      this.pendingRecheck.add(agentId);
      this.log(`等待用户确认读取时间线失败（保留等待，下次钩子补判）：${sanitizeText(error)}`);
      return;
    }
    if (entries.length === 0) return;

    await this.store.transaction(agentId, async () => {
      const snap = await this.store.readSnapshotLocked(agentId);
      if (snap.corrupt || !snap.doc || snap.doc.archivedAt !== null || snap.doc.items.length === 0) return;
      const toClear = resolveClearedWaitingIds(snap.doc.items, entries);
      if (toClear.size === 0) return;
      const remaining = snap.doc.items.filter(item => !toClear.has(item.id));
      await this.store.writeDocLocked(agentId, { ...snap.doc, updatedAt: this.clock.now(), items: remaining });
    });
  }

  /** agent.archive.after：清空等待项并记录 archivedAt；损坏数据安全跳过不抛错。 */
  async archive(agentId: string): Promise<void> {
    this.pendingRecheck.delete(agentId);
    await this.store.transaction(agentId, async () => {
      const snap = await this.store.readSnapshotLocked(agentId);
      if (snap.corrupt || !snap.doc) return;
      if (snap.doc.archivedAt !== null && snap.doc.items.length === 0) return;
      await this.store.writeDocLocked(agentId, {
        ...snap.doc,
        archivedAt: this.clock.now(),
        updatedAt: this.clock.now(),
        items: [],
      });
    });
  }

  async dispose(): Promise<void> {
    this.pendingRecheck.clear();
    await this.store.dispose();
  }
}
