import { QA_ANSWERS_METADATA_KEY, parseQaAnswersDocStrict, qaAnswersDocSchema, type QaAnswersDoc } from "../../shared/qa-answers.ts";
import { MetadataTransactionManager } from "../metadata-tx.ts";

/**
 * R122 AI 回答持久化层 —— 官方 agent.metadata 独占键 QA_ANSWERS_METADATA_KEY。
 * 与 choices/requirements/goal 共用 MetadataTransactionManager 按 agentId 串行：
 * 每次写入前新鲜 refresh；只 setMetadata({ [QA_ANSWERS_METADATA_KEY]: doc }) 替换本模块键；
 * 损坏/归属不符明确抛错并保留原数据，绝不静默覆盖。
 */
export interface QaAgentMetadataHandle {
  refresh(): Promise<{ agent: { metadata?: Readonly<Record<string, unknown>> | null } | null } | null>;
  setMetadata(patch: Record<string, unknown>): Promise<void>;
}
export interface QaAgentMetadataAccess {
  ref(agentId: string): QaAgentMetadataHandle;
}

export class QaAnswerStore {
  private disposed = false;
  private ownsTx: boolean;
  private tx: MetadataTransactionManager;
  private access: QaAgentMetadataAccess;

  constructor(access: QaAgentMetadataAccess, tx?: MetadataTransactionManager) {
    this.access = access;
    this.ownsTx = tx === undefined;
    this.tx = tx ?? new MetadataTransactionManager(access);
  }

  transaction<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    return this.tx.run(agentId, async () => {
      if (this.disposed) throw new Error("问答面板插件已停止");
      return work();
    });
  }

  /** 新鲜权威读：代理不存在/无本键 → null；损坏/归属不符 → 明确报错，调用方不得写回。 */
  async readDocLocked(agentId: string): Promise<QaAnswersDoc | null> {
    const snapshot = await this.access.ref(agentId).refresh();
    if (!snapshot || typeof snapshot !== "object" || !snapshot.agent || typeof snapshot.agent !== "object") return null;
    const raw = snapshot.agent.metadata && typeof snapshot.agent.metadata === "object"
      ? snapshot.agent.metadata[QA_ANSWERS_METADATA_KEY]
      : undefined;
    if (raw === undefined || raw === null) return null;
    // R122 r3 / R-01：与客户端 summary/list 共用唯一严格解析入口（含 Zod 前原始自有键扫描）；
    // 含自有 "__proto__" 等非法键与既有损坏/错属文档同一出口抛错，绝不静默清洗或写回。
    const parsed = parseQaAnswersDocStrict(raw, agentId);
    if (!parsed) {
      throw new Error(`会话 ${agentId} 的问答回答 metadata 损坏或归属不符，已保留原数据`);
    }
    return parsed;
  }

  async writeDocLocked(agentId: string, doc: QaAnswersDoc): Promise<void> {
    // R122-S-02 最后防线：任何写盘（含未来新增动作）都必须再次通过完整不变量，归属不符/非法状态绝不落盘。
    const validated = qaAnswersDocSchema.parse(doc);
    if (validated.agentId !== agentId) {
      throw new Error("问答回答归属校验失败，已拒绝写入");
    }
    await this.access.ref(agentId).setMetadata({ [QA_ANSWERS_METADATA_KEY]: validated });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.ownsTx) await this.tx.dispose();
  }
}

/** 复数别名（调用方可按模块名自然选择）。 */
export { QaAnswerStore as QaAnswersStore };
