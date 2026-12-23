import {
  WAITING_USER_MAX_ITEMS,
  WAITING_USER_METADATA_KEY,
  newWaitingUserDoc,
  parseWaitingUserDoc,
  waitingUserDocSchema,
  type WaitingUserDoc,
  type WaitingUserItem,
} from "../../shared/waiting-user.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import { MetadataTransactionManager } from "../metadata-tx.ts";

/**
 * 「等待用户确认」持久化层 —— 官方 agent.metadata["session-workbench-waiting-user"]。
 * 与目标/需求/多选卡片共享按 agentId 串行的 MetadataTransactionManager；
 * 读取损坏数据 fail-safe 记脱敏日志并返回 null，绝不抛错阻断其他模块，也不覆写损坏原文。
 */
export interface WaitingAgentHandle {
  refresh(): Promise<{
    agent: {
      metadata?: Readonly<Record<string, unknown>> | null;
      pendingPermissions?: number | readonly unknown[] | null;
      archivedAt?: string | null;
    } | null;
  } | null>;
  setMetadata(patch: Record<string, unknown>): Promise<void>;
  timeline?: {
    refetch(options: { direction: "tail" | "before"; limit: number; wholeTurns: true }): Promise<{
      entries?: readonly any[] | null;
    } | null>;
  };
}

export interface WaitingAgentAccess {
  ref(agentId: string): WaitingAgentHandle;
}

export function cardWaitingItemId(cardId: string): string {
  return `card:${cardId}`;
}

/** 纯计算：向等待文档追加或更新卡片等待项（供 ChoiceService 同事务原子双键写入）。 */
export function nextWaitingDocWithCard(
  existingMetadata: Readonly<Record<string, unknown>> | null | undefined,
  agentId: string,
  card: { cardId: string; inputKey: string; title: string; createdAt: number; expiresAt: number },
  now: number,
): WaitingUserDoc | null {
  const raw = existingMetadata?.[WAITING_USER_METADATA_KEY];
  if (raw !== undefined && raw !== null) {
    const parsed = waitingUserDocSchema.safeParse(raw);
    if (!parsed.success || parsed.data.agentId !== agentId) {
      // 已有键损坏或归属不符：保护现场不覆写。
      return null;
    }
  }
  const base = parseWaitingUserDoc(existingMetadata, agentId) ?? newWaitingUserDoc(agentId);
  const id = cardWaitingItemId(card.cardId);
  const nextItem: WaitingUserItem = {
    id,
    kind: "choice_card",
    cardId: card.cardId,
    inputKey: card.inputKey,
    summary: card.title,
    createdAt: card.createdAt,
    expiresAt: card.expiresAt,
  };
  const filtered = base.items.filter(item => item.id !== id && item.expiresAt > now);
  const items = [...filtered, nextItem].slice(-WAITING_USER_MAX_ITEMS);
  return { ...base, archivedAt: null, updatedAt: now, items };
}

/** 纯计算：从等待文档移除指定卡片等待项（仅移除该 cardId，其他卡片或文字确认项完整保留）。 */
export function nextWaitingDocWithoutCard(
  existingMetadata: Readonly<Record<string, unknown>> | null | undefined,
  agentId: string,
  cardId: string,
  now: number,
): WaitingUserDoc | null {
  const base = parseWaitingUserDoc(existingMetadata, agentId);
  if (!base) return null;
  const targetId = cardWaitingItemId(cardId);
  const items = base.items.filter(item => item.id !== targetId);
  if (items.length === base.items.length) return null;
  return { ...base, updatedAt: now, items };
}

export class WaitingUserStore {
  private disposed = false;
  private ownsTx: boolean;
  private tx: MetadataTransactionManager;
  private access: WaitingAgentAccess;
  private log: (message: string) => void;

  constructor(
    access: WaitingAgentAccess,
    tx?: MetadataTransactionManager,
    log: (message: string) => void = message => console.warn(`[session-workbench] ${sanitizeText(message)}`),
  ) {
    this.access = access;
    this.ownsTx = tx === undefined;
    this.tx = tx ?? new MetadataTransactionManager(access as any);
    this.log = log;
  }

  transaction<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    return this.tx.run(agentId, async () => {
      if (this.disposed) throw new Error("等待用户确认模块已停止");
      return work();
    });
  }

  /** 新鲜读并区分缺失/合法/损坏：损坏不抛错，返回 corrupt:true 以便写侧保护原数据。 */
  async readSnapshotLocked(agentId: string): Promise<{
    exists: boolean;
    doc: WaitingUserDoc | null;
    corrupt: boolean;
    pendingPermissions: number;
  }> {
    const snapshot = await this.access.ref(agentId).refresh();
    const agent = snapshot?.agent;
    if (!agent) return { exists: false, doc: null, corrupt: false, pendingPermissions: 0 };
    const pending = Array.isArray(agent.pendingPermissions)
      ? agent.pendingPermissions.length
      : typeof agent.pendingPermissions === "number" && Number.isFinite(agent.pendingPermissions)
        ? Math.max(0, agent.pendingPermissions)
        : 0;
    const raw = agent.metadata?.[WAITING_USER_METADATA_KEY];
    if (raw === undefined || raw === null) {
      return { exists: true, doc: null, corrupt: false, pendingPermissions: pending };
    }
    const parsed = waitingUserDocSchema.safeParse(raw);
    if (!parsed.success || parsed.data.agentId !== agentId) {
      this.log(`会话 ${agentId} 的等待用户确认 metadata 损坏或归属不符，已保留原数据`);
      return { exists: true, doc: null, corrupt: true, pendingPermissions: pending };
    }
    return { exists: true, doc: parsed.data, corrupt: false, pendingPermissions: pending };
  }

  async writeDocLocked(agentId: string, doc: WaitingUserDoc): Promise<void> {
    await this.access.ref(agentId).setMetadata({ [WAITING_USER_METADATA_KEY]: doc });
  }

  ref(agentId: string): WaitingAgentHandle {
    return this.access.ref(agentId);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.ownsTx) await this.tx.dispose();
  }
}
