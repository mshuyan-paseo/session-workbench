/**
 * MetadataTransactionManager —— 按 agentId 串行化的 metadata 事务管理器。
 *
 * 目标状态（session-workbench-goal）与需求清单（session-workbench-requirements）
 * 并发读写同一 agent.metadata 时绝不互相覆盖：
 *   - 每个 agentId 一条独立 FIFO Promise 队列，跨模块共享同一管理器实例；
 *   - 每次事务内新鲜读（refresh 权威快照）→ 只修改本模块顶层键 → setMetadata 写回；
 *   - 单次事务失败只拒绝该次调用，队列经 catch 续接，绝不毒化后续事务；
 *   - dispose 后拒绝新事务并等待在途事务落定。
 *
 * 本文件零 SDK 依赖：access 为最小结构化契约，真实 PaseoApi.agents 满足该契约。
 */

/** 权威新鲜读结果：未知/已删除代理为 null（官方 fetch_agent 契约）。 */
export interface MetadataRefreshResult {
  agent: {
    metadata?: Readonly<Record<string, unknown>> | null;
    provider?: string;
    model?: string | null;
    status?: string;
  } | null;
}

export interface AgentMetadataHandle {
  refresh(): Promise<MetadataRefreshResult | null>;
  /** 顶层键替换；null 删除键。只替换补丁中出现的键，不触碰其他键。 */
  setMetadata(patch: Record<string, unknown>): Promise<void>;
}

export interface AgentMetadataAccess {
  ref(agentId: string): AgentMetadataHandle;
}

/** 事务内可用的两个动作：新鲜读与只写本模块键的写回。 */
export interface MetadataTransaction {
  refresh(): Promise<MetadataRefreshResult | null>;
  write(patch: Record<string, unknown>): Promise<void>;
}

export class MetadataTransactionManager {
  private queues = new Map<string, Promise<unknown>>();
  private access: AgentMetadataAccess | undefined;
  private disposed = false;

  constructor(access?: AgentMetadataAccess) {
    this.access = access;
  }

  /** 首个到达的宿主上下文绑定访问面；后续绑定幂等忽略（同一插件进程只服务一个宿主连接）。 */
  bind(access: AgentMetadataAccess): void {
    if (this.disposed) throw new Error("会话工作台插件已停止");
    if (this.access === undefined) this.access = access;
  }

  /**
   * 在 agentId 的串行队列内执行事务。work 内必须先 refresh 新鲜读再写回；
   * 失败向上抛出给调用方，但队列本身继续可用。
   */
  run<T>(agentId: string, work: (tx: MetadataTransaction) => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("会话工作台插件已停止"));
    const access = this.access;
    if (!access) return Promise.reject(new Error("会话工作台尚未绑定宿主上下文"));
    const previous = this.queues.get(agentId) ?? Promise.resolve();
    const tx: MetadataTransaction = {
      refresh: () => access.ref(agentId).refresh(),
      write: patch => access.ref(agentId).setMetadata(patch),
    };
    const next = previous.catch(() => {}).then(() => work(tx));
    // 队列只保留“已落定”的链尾：单次失败绝不锁死后续事务。
    this.queues.set(agentId, next.catch(() => {}));
    return next;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const pending = [...this.queues.values()];
    this.queues.clear();
    await Promise.all(pending.map(promise => promise.catch(() => {})));
  }
}