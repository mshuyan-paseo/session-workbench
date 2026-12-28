import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { LEGACY_METADATA_KEY, METADATA_KEY, requirementSessionSchema, type RequirementSessionDoc } from "../../shared/contracts.ts";
import { MetadataTransactionManager } from "../metadata-tx.ts";

/**
 * 需求清单持久化层 —— 官方 agent.metadata（顶层键 METADATA_KEY）。
 *
 * v0.3.1+（dev）存储范式迁移：不再维护 PASEO_HOME/plugin-settings 下的私有 JSON 账本，
 * 数据直接存放在代理自身的 metadata 中，随代理存亡、卸载重装不丢、宿主原生广播全端。
 *
 * 安全保证（与文件账本时代同一事务纪律）：
 *   - 所有读写经同一条 Promise 链队列串行化：setMetadata 顶层键 last-write-wins 无 CAS，
 *     单写者串行 + 每次写入前新鲜读（refresh 权威快照）严防并发覆写丢更新；
 *   - 损坏隔离：metadata 中的文档损坏/归属不符时抛出明确错误，绝不静默覆盖原数据；
 *     只有成功读取并校验后的状态才允许写入；
 *   - 代理已彻底删除时 refresh 返回 null（官方 fetch_agent 契约：未知代理是 null 不是错误），
 *     读取按“无文档”处理，写入由宿主拒绝并向上报错。
 *
 * 本文件同时保留迁移所需的原子写/有界读工具（一次性旧账本迁移写标记文件用）。
 */

/** 最小代理 metadata 访问面：真实 PaseoApi.agents 结构满足该契约（方法双变）。 */
export interface AgentMetadataHandle {
  /** 权威新鲜读：未知/已删除代理返回 null（官方 fetch_agent 契约）。 */
  refresh(): Promise<{ agent: { metadata?: Readonly<Record<string, unknown>> | null; activeTurn?: { turnId?: unknown } | null } | null } | null>;
  /** 顶层键替换；null 删除键。需要宿主 entityMetadata 能力（0.21.4+ 恒具备）。 */
  setMetadata(patch: Record<string, unknown>): Promise<void>;
}
export interface AgentMetadataAccess {
  ref(agentId: string): AgentMetadataHandle;
}

/** 同一次 tx.refresh() 快照里的需求文档与完整 agent.metadata（R112：choices 活跃卡从同一快照解析，零额外 RPC）。 */
export interface RequirementSessionSnapshot {
  doc: RequirementSessionDoc | null;
  metadata: Readonly<Record<string, unknown>> | null;
  /** R204：同一次 refresh 的当轮快照（只读；仅 upsert 解析当前 turnId，供 staged 卡片当轮绑定过滤）。 */
  agent?: { activeTurn?: { turnId?: unknown } | null } | null;
}

/** Rename failures Windows reports while antivirus, an indexer or an editor briefly holds the target. */
const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
/** Bounded short backoff (ms) between rename retries; the initial attempt plus one per entry. */
const DEFAULT_RENAME_RETRY_DELAYS_MS = [25, 50, 100] as const;
const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** Options let tests drive both platform branches and keep the backoff short; production uses the defaults. */
export interface AtomicWriteOptions {
  /** Defaults to `process.platform`; only `win32` retries a transient rename. */
  platform?: NodeJS.Platform;
  /** Backoff schedule overriding the default bounded retries. */
  retryDelaysMs?: readonly number[];
}

/**
 * Replaces a file with `text` in one step, so a reader never sees a partial write.
 * A transient Windows rename failure is retried a bounded number of times with short backoff; if the
 * write or the final rename still fails, the temporary file is removed and the original error rethrown.
 * 仅用于一次性迁移的标记文件写入；需求数据本体不再落盘。
 */
export async function atomicText(path: string, text: string, options: AtomicWriteOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform;
  const delays = options.retryDelaysMs ?? DEFAULT_RENAME_RETRY_DELAYS_MS;
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  let committed = false;
  try {
    await writeFile(temporary, text, "utf8");
    for (let attempt = 0; ; attempt++) {
      try { await rename(temporary, path); committed = true; break; }
      catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        const transient = platform === "win32" && code !== undefined && TRANSIENT_RENAME_CODES.has(code);
        if (!transient || attempt >= delays.length) throw e;
        await delay(delays[attempt]!);
      }
    }
  } finally {
    // Only clean up when the rename never committed; a committed temporary no longer exists under its old name.
    if (!committed) await unlink(temporary).catch(() => {});
  }
}

export async function atomicJson(path: string, value: unknown): Promise<void> {
  await atomicText(path, JSON.stringify(value));
}

/** 有界读取：拒绝目录/超大文件，避免把异常内容当数据解析（迁移读旧账本用）。 */
export async function boundedJson(path: string, limit: number): Promise<unknown> {
  const info = await stat(path);
  if (!info.isFile() || info.size > limit) throw new Error("需求清单文件格式或大小不正确");
  const bytes = await readFile(path);
  if (bytes.length > limit) throw new Error("需求清单文件过大");
  return JSON.parse(bytes.toString("utf8"));
}

export class RequirementStore {
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private ownsTx: boolean;
  private tx: MetadataTransactionManager;
  private access: AgentMetadataAccess;

  /**
   * tx 为跨模块共享的按 agentId 串行事务管理器（目标胶囊与需求清单共用，
   * 保证同一会话的并发读改写绝不互相覆盖）；未注入时自建并独占。
   */
  constructor(access: AgentMetadataAccess, tx?: MetadataTransactionManager) {
    this.access = access;
    this.ownsTx = tx === undefined;
    this.tx = tx ?? new MetadataTransactionManager(access);
  }

  /** 统一串行队列：任何读写都排队执行，并发调用不产生半残状态（metadata 无 CAS 的唯一防线）。 */
  serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.catch(() => {}).then(async () => {
      if (this.disposed) throw new Error("需求清单插件已停止");
      return work();
    });
    this.queue = next;
    return next;
  }

  /** 按 agentId 的共享串行事务：与目标模块在同一队列上排队，跨模块互不覆写。 */
  transaction<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    return this.tx.run(agentId, async () => {
      if (this.disposed) throw new Error("需求清单插件已停止");
      return work();
    });
  }

  /** 以下 *Locked 方法只能在 serial() 内部调用（调用方已持有队列）。 */

  /**
   * 新鲜权威读：refresh 取宿主当前快照（写入前必经，防 last-write-wins 覆写）。
   * 代理不存在 → null；无本插件键 → null；文档损坏/归属不符 → 明确报错且绝不改写。
   * 无损双键兼容：优先新键 session-workbench-requirements；新键不存在时无缝回退
   * 旧 requirement-checklist 键（历史会话零丢失）。
   */
  async readSessionSnapshotLocked(agentId: string): Promise<RequirementSessionSnapshot> {
    const snapshot = await this.access.ref(agentId).refresh();
    if (!snapshot?.agent) return { doc: null, metadata: null };
    return {
      ...this.parseSessionSnapshot(agentId, snapshot.agent.metadata ?? null),
      agent: { activeTurn: snapshot.agent.activeTurn ?? null },
    };
  }

  /**
   * R134 SW-H1：从调用方已经取得的同一份 agent.metadata 快照解析需求文档（纯函数、零 I/O），
   * 供 GoalEngine 把 open/all 需求读取合并到其权威 refresh 快照上，避免重复 RPC。
   * 解析/归属校验与 readSessionSnapshotLocked 完全同源同严格。
   */
  parseSessionSnapshot(agentId: string, metadata: Readonly<Record<string, unknown>> | null): RequirementSessionSnapshot {
    const raw = metadata?.[METADATA_KEY] ?? metadata?.[LEGACY_METADATA_KEY];
    if (raw === undefined || raw === null) return { doc: null, metadata };
    const parsed = requirementSessionSchema.safeParse(raw);
    if (!parsed.success || parsed.data.agentId !== agentId) {
      throw new Error(`会话 ${agentId} 的需求 metadata 损坏或归属不符，已保留原数据`);
    }
    return { doc: parsed.data, metadata };
  }

  async readSessionLocked(agentId: string): Promise<RequirementSessionDoc | null> {
    return (await this.readSessionSnapshotLocked(agentId)).doc;
  }

  /**
   * 一次写入：调用方必须已在同一串行事务内新鲜读取并校验当前状态。
   * setMetadata 只替换本模块新键，不触碰代理的其他 metadata（旧键原样保留以便安全回滚）；
   * 成功后宿主原生广播全端。
   */
  async writeSessionLocked(agentId: string, doc: RequirementSessionDoc): Promise<void> {
    await this.access.ref(agentId).setMetadata({ [METADATA_KEY]: doc });
  }

  readSession(agentId: string): Promise<RequirementSessionDoc | null> {
    return this.transaction(agentId, () => this.readSessionLocked(agentId));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.queue.catch(() => {});
    if (this.ownsTx) await this.tx.dispose();
  }
}

/** 旧文件账本布局常量与路径规则（仅一次性迁移读取用；迁移完成后不再读写）。 */
export const LEGACY_INDEX_FILE = "index.json";
export const LEGACY_SESSIONS_DIR = "sessions";
export const LEGACY_INDEX_LIMIT = 1024 * 1024;
export const LEGACY_SESSION_LIMIT = 8 * 1024 * 1024;
export const legacySessionFileFor = (agentId: string): string =>
  join(LEGACY_SESSIONS_DIR, `${createHash("sha256").update(agentId).digest("hex")}.json`);
