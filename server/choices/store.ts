import { CHOICES_METADATA_KEY, choicesDocSchema, type ChoicesDoc } from "../../shared/choices.ts";
import { MetadataTransactionManager } from "../metadata-tx.ts";

/**
 * 多选卡片持久化层 —— 官方 agent.metadata（顶层键 CHOICES_METADATA_KEY）。
 * 与需求清单同一事务纪律：共享 MetadataTransactionManager 按 agentId 串行，
 * 每次写入前新鲜读（setMetadata 无 CAS，严防并发覆写）；损坏 fail-closed 明确报错。
 */
export interface AgentMetadataHandle {
  refresh(): Promise<{ agent: { metadata?: Readonly<Record<string, unknown>> | null; [key: string]: unknown } | null } | null>;
  setMetadata(patch: Record<string, unknown>): Promise<void>;
}
export interface AgentMetadataAccess {
  ref(agentId: string): AgentMetadataHandle;
}

export class ChoiceStore {
  private disposed = false;
  private ownsTx: boolean;
  private tx: MetadataTransactionManager;
  private access: AgentMetadataAccess;

  constructor(access: AgentMetadataAccess, tx?: MetadataTransactionManager) {
    this.access = access;
    this.ownsTx = tx === undefined;
    this.tx = tx ?? new MetadataTransactionManager(access);
  }

  transaction<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    return this.tx.run(agentId, async () => {
      if (this.disposed) throw new Error("多选卡片插件已停止");
      return work();
    });
  }

  /** 新鲜权威读：代理不存在→null；无本插件键→null；损坏/归属不符→明确报错绝不改写。 */
  async readDocLocked(agentId: string): Promise<ChoicesDoc | null> {
    const snapshot = await this.access.ref(agentId).refresh();
    if (!snapshot?.agent) return null;
    return this.parseLockedDoc(agentId, snapshot.agent.metadata);
  }

  private parseLockedDoc(agentId: string, metadata: Readonly<Record<string, unknown>> | null | undefined): ChoicesDoc | null {
    const raw = metadata?.[CHOICES_METADATA_KEY];
    if (raw === undefined || raw === null) return null;
    const parsed = choicesDocSchema.safeParse(raw);
    if (!parsed.success || parsed.data.agentId !== agentId) {
      throw new Error(`会话 ${agentId} 的多选卡片 metadata 损坏或归属不符，已保留原数据`);
    }
    return parsed.data;
  }

  /**
   * R203: one refresh returns both the parsed choices document and an isolated read-only view of the
   * metadata/agent snapshot, so a batch submit can resolve its follow topic and augment QA state from this exact
   * same transaction snapshot. R203 rework #1 S-01: callers can never mutate the live host snapshot by accident;
   * the parsed doc is independent, the metadata is cloned exactly once, and readDocLocked stays clone-free.
   */
  async readSnapshotLocked(agentId: string): Promise<{
    doc: ChoicesDoc | null;
    metadata: Readonly<Record<string, unknown>>;
    agent: unknown;
  }> {
    const snapshot = await this.access.ref(agentId).refresh();
    if (!snapshot?.agent) return { doc: null, metadata: {}, agent: null };
    const rawMetadata = snapshot.agent.metadata ?? {};
    const doc = this.parseLockedDoc(agentId, rawMetadata);
    const cloneRecordSafely = (input: Record<string, unknown>): Record<string, unknown> => {
      try {
        return structuredClone(input) as Record<string, unknown>;
      } catch {
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(input)) {
          try { out[key] = structuredClone(value); } catch { out[key] = value; }
        }
        return out;
      }
    };
    const metadata = Object.freeze(cloneRecordSafely(rawMetadata));
    const { metadata: _liveMetadata, ...agentRest } = snapshot.agent as Record<string, unknown>;
    const agent = Object.freeze({ ...cloneRecordSafely(agentRest), metadata });
    return { doc, metadata, agent };
  }

  /**
   * R145：可附带同一原子 patch 的其它顶层键（QA v3 提交时 choices + QA + staged 一次 setMetadata）。
   * 不传 extraPatch 时行为与旧版完全一致。
   */
  async writeDocLocked(agentId: string, doc: ChoicesDoc, extraPatch?: Record<string, unknown>): Promise<void> {
    await this.access.ref(agentId).setMetadata({ ...(extraPatch ?? {}), [CHOICES_METADATA_KEY]: doc });
  }

  readDoc(agentId: string): Promise<ChoicesDoc | null> {
    return this.transaction(agentId, () => this.readDocLocked(agentId));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.ownsTx) await this.tx.dispose();
  }
}
