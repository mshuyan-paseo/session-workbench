import { CHOICES_METADATA_KEY, choicesDocSchema, type ChoicesDoc } from "../../shared/choices.ts";
import { MetadataTransactionManager } from "../metadata-tx.ts";

/**
 * 多选卡片持久化层 —— 官方 agent.metadata（顶层键 CHOICES_METADATA_KEY）。
 * 与需求清单同一事务纪律：共享 MetadataTransactionManager 按 agentId 串行，
 * 每次写入前新鲜读（setMetadata 无 CAS，严防并发覆写）；损坏 fail-closed 明确报错。
 */
export interface AgentMetadataHandle {
  refresh(): Promise<{ agent: { metadata?: Readonly<Record<string, unknown>> | null } | null } | null>;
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

  /** 新鲜权威读：返回完整 metadata 快照与本模块卡片文档（损坏/归属不符明确报错绝不改写）。 */
  async readWithMetadataLocked(agentId: string): Promise<{
    metadata: Readonly<Record<string, unknown>> | null;
    doc: ChoicesDoc | null;
  }> {
    const snapshot = await this.access.ref(agentId).refresh();
    if (!snapshot?.agent) return { metadata: null, doc: null };
    const metadata = snapshot.agent.metadata ?? null;
    const raw = metadata?.[CHOICES_METADATA_KEY];
    if (raw === undefined || raw === null) return { metadata, doc: null };
    const parsed = choicesDocSchema.safeParse(raw);
    if (!parsed.success || parsed.data.agentId !== agentId) {
      throw new Error(`会话 ${agentId} 的多选卡片 metadata 损坏或归属不符，已保留原数据`);
    }
    return { metadata, doc: parsed.data };
  }

  /** 新鲜权威读：代理不存在→null；无本插件键→null；损坏/归属不符→明确报错绝不改写。 */
  async readDocLocked(agentId: string): Promise<ChoicesDoc | null> {
    return (await this.readWithMetadataLocked(agentId)).doc;
  }

  async writeDocLocked(agentId: string, doc: ChoicesDoc, extraPatch?: Record<string, unknown>): Promise<void> {
    await this.access.ref(agentId).setMetadata({ [CHOICES_METADATA_KEY]: doc, ...(extraPatch ?? {}) });
  }

  readDoc(agentId: string): Promise<ChoicesDoc | null> {
    return this.transaction(agentId, () => this.readDocLocked(agentId));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.ownsTx) await this.tx.dispose();
  }
}
