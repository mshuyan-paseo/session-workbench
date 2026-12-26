import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtractedAssistantPart, ExtractedUserPart, UploadedImageLike, ExtractedUserAction } from "./extract.ts";

/**
 * R145 本地私有原文归档（可淘汰、可回源的只读缓存；绝不是状态权威）。
 * 路径：<paseo-home>/plugin-data/session-workbench/qa/<sha256(agentId)>/
 *  - index.json   已提交/已忽略 turn 索引、出站路由 journal、兼容基线状态；
 *  - journal.json turn.before 轻量活跃回合 journal（普通无卡回合掉钩子恢复用）；
 *  - topics/<topicId>.json 每主题有序 rounds 原文（仅在服务端内部使用，绝不经 RPC 泄漏路径）。
 * 所有写入临时文件 + rename 原子替换；写失败只告警不阻塞 metadata 原子提交。
 */

export interface ArchivedRound {
  turnId: string;
  producedAt: number;
  user: ExtractedUserPart[];
  assistant: ExtractedAssistantPart[];
  hasRealUser: boolean;
}

export interface ArchivedTopic {
  version: 1;
  agentId: string;
  topicId: string;
  allTurnIds: string[];
  rounds: ArchivedRound[];
  updatedAt: number;
}

export interface OutboundRecord {
  messageId: string;
  topicId: string;
  clientRequestId?: string;
  textHash?: string;
  status: "pending" | "sent" | "unknown" | "failed";
  createdAt: number;
}

export interface ArchiveIndex {
  version: 1;
  agentId: string;
  committedTurns: Record<string, string>;
  ignoredTurnIds: string[];
  outbound: Record<string, OutboundRecord>;
  baselineEstablished?: boolean;
}

export interface QaJournal {
  version: 1;
  agentId: string;
  baselineEstablished: boolean;
  activeTurnId: string | null;
  pendingTurns: string[];
  updatedAt: number;
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function emptyIndex(agentId: string): ArchiveIndex {
  return { version: 1, agentId, committedTurns: {}, ignoredTurnIds: [], outbound: {}, baselineEstablished: false };
}

function boundedRecord<T>(record: Record<string, T>, max: number): Record<string, T> {
  const keys = Object.keys(record);
  if (keys.length <= max) return record;
  const next: Record<string, T> = {};
  for (const key of keys.slice(keys.length - max)) next[key] = record[key]!;
  return next;
}

export class QaArchive {
  readonly root: string;
  /** R145-r2 S2：按 agentId 串行互斥队列，避免 index/topic/journal 并发读改写丢失更新或 Windows rename 竞争。 */
  private readonly agentQueues = new Map<string, Promise<void>>();

  constructor(root: string) {
    this.root = root;
  }

  private runExclusive<T>(agentId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.agentQueues.get(agentId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => gate);
    this.agentQueues.set(agentId, tail);
    return (async () => {
      await previous.catch(() => {});
      try {
        return await task();
      } finally {
        release();
        if (this.agentQueues.get(agentId) === tail) this.agentQueues.delete(agentId);
      }
    })();
  }

  private agentDir(agentId: string): string {
    return join(this.root, sha256Hex(agentId));
  }

  private async readJson<T>(file: string): Promise<T | null> {
    try {
      const text = await fs.readFile(file, "utf8");
      return JSON.parse(text) as T;
    } catch {
      return null;
    }
  }

  private async writeJsonAtomic(file: string, value: unknown): Promise<void> {
    await fs.mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.floor(Math.random() * 1e9)}.tmp`;
    const text = JSON.stringify(value);
    try {
      await fs.writeFile(tmp, text, "utf8");
      await fs.rename(tmp, file);
    } catch (error) {
      try { await fs.rm(tmp, { force: true }); } catch { /* best effort */ }
      throw error;
    }
  }

  async loadIndex(agentId: string): Promise<ArchiveIndex> {
    const raw = await this.readJson<ArchiveIndex>(join(this.agentDir(agentId), "index.json"));
    if (!raw || raw.version !== 1 || raw.agentId !== agentId || typeof raw.committedTurns !== "object" || raw.committedTurns === null) {
      return emptyIndex(agentId);
    }
    return {
      version: 1, agentId,
      committedTurns: { ...raw.committedTurns },
      ignoredTurnIds: Array.isArray(raw.ignoredTurnIds) ? raw.ignoredTurnIds.filter(x => typeof x === "string").slice(-256) : [],
      outbound: raw.outbound && typeof raw.outbound === "object" ? { ...raw.outbound } : {},
      ...(raw.baselineEstablished === true ? { baselineEstablished: true } : {}),
    };
  }

  private async saveIndex(agentId: string, index: ArchiveIndex): Promise<void> {
    index.committedTurns = boundedRecord(index.committedTurns, 1000);
    index.ignoredTurnIds = index.ignoredTurnIds.slice(-256);
    index.outbound = boundedRecord(index.outbound, 300);
    await this.writeJsonAtomic(join(this.agentDir(agentId), "index.json"), index);
  }

  async isTurnAccounted(agentId: string, turnId: string): Promise<{ committed: boolean; topicId?: string; ignored: boolean }> {
    const index = await this.loadIndex(agentId);
    if (Object.hasOwn(index.committedTurns, turnId)) return { committed: true, topicId: index.committedTurns[turnId], ignored: false };
    return { committed: false, ignored: index.ignoredTurnIds.includes(turnId) };
  }

  async markCommitted(agentId: string, turnId: string, topicId: string): Promise<void> {
    await this.runExclusive(agentId, async () => {
      const index = await this.loadIndex(agentId);
      index.committedTurns[turnId] = topicId;
      index.ignoredTurnIds = index.ignoredTurnIds.filter(id => id !== turnId);
      await this.saveIndex(agentId, index);
    });
  }

  async markIgnored(agentId: string, turnId: string): Promise<void> {
    await this.runExclusive(agentId, async () => {
      const index = await this.loadIndex(agentId);
      if (!Object.hasOwn(index.committedTurns, turnId) && !index.ignoredTurnIds.includes(turnId)) {
        index.ignoredTurnIds.push(turnId);
        await this.saveIndex(agentId, index);
      }
    });
  }

  async setBaselineEstablished(agentId: string): Promise<void> {
    await this.runExclusive(agentId, async () => {
      const index = await this.loadIndex(agentId);
      if (index.baselineEstablished === true) return;
      index.baselineEstablished = true;
      await this.saveIndex(agentId, index);
    });
  }

  async isBaselineEstablished(agentId: string): Promise<boolean> {
    const index = await this.loadIndex(agentId);
    return index.baselineEstablished === true;
  }

  private topicFile(agentId: string, topicId: string): string {
    return join(this.agentDir(agentId), "topics", `${topicId}.json`);
  }

  async loadTopic(agentId: string, topicId: string): Promise<ArchivedTopic | null> {
    const raw = await this.readJson<ArchivedTopic>(this.topicFile(agentId, topicId));
    if (!raw || raw.version !== 1 || raw.agentId !== agentId || raw.topicId !== topicId || !Array.isArray(raw.rounds) || !Array.isArray(raw.allTurnIds)) return null;
    return raw;
  }

  async saveTopic(agentId: string, topic: ArchivedTopic): Promise<void> {
    await this.runExclusive(agentId, async () => {
      await this.writeJsonAtomic(this.topicFile(agentId, topic.topicId), topic);
    });
  }

  /**
   * 幂等写穿单个归档回合（成功后按时间线写穿，失败仅告警）。
   * R145-r2 D1：allowedTurnIds 提供时严格裁剪为当前 topic.turnIds 的子集，清理陈旧/失败回合残片。
   */
  async appendRound(agentId: string, topicId: string, round: ArchivedRound, updatedAt: number, allowedTurnIds?: readonly string[]): Promise<void> {
    await this.runExclusive(agentId, async () => {
      const existing = await this.loadTopic(agentId, topicId);
      const topic: ArchivedTopic = existing ?? { version: 1, agentId, topicId, allTurnIds: [], rounds: [], updatedAt };
      if (allowedTurnIds !== undefined) {
        const allowed = new Set(allowedTurnIds);
        topic.rounds = topic.rounds.filter(r => allowed.has(r.turnId));
        topic.allTurnIds = topic.allTurnIds.filter(id => allowed.has(id));
      }
      const idx = topic.rounds.findIndex(r => r.turnId === round.turnId);
      if (idx >= 0) topic.rounds[idx] = round;
      else topic.rounds.push(round);
      if (!topic.allTurnIds.includes(round.turnId)) topic.allTurnIds.push(round.turnId);
      // allTurnIds 只描述实际存在的归档轮次（按 rounds 顺序），防止陈旧残片影响排序。
      topic.allTurnIds = topic.rounds.map(r => r.turnId);
      topic.updatedAt = updatedAt;
      await this.writeJsonAtomic(this.topicFile(agentId, topic.topicId), topic);
    });
  }

  /** R145-r2 D1：只保留当前 topic.turnIds 允许的归档轮次，清理陈旧/失败回合残片。 */
  async pruneRounds(agentId: string, topicId: string, allowedTurnIds: readonly string[], updatedAt: number): Promise<void> {
    await this.runExclusive(agentId, async () => {
      const existing = await this.loadTopic(agentId, topicId);
      if (!existing) return;
      const allowed = new Set(allowedTurnIds);
      const rounds = existing.rounds.filter(r => allowed.has(r.turnId));
      const allTurnIds = rounds.map(r => r.turnId);
      if (rounds.length === existing.rounds.length && allTurnIds.length === existing.allTurnIds.length && allTurnIds.every((id, i) => id === existing.allTurnIds[i])) return;
      await this.writeJsonAtomic(this.topicFile(agentId, topicId), { ...existing, rounds, allTurnIds, updatedAt });
    });
  }

  async loadJournal(agentId: string): Promise<QaJournal | null> {
    const raw = await this.readJson<QaJournal>(join(this.agentDir(agentId), "journal.json"));
    if (!raw || raw.version !== 1 || raw.agentId !== agentId) return null;
    return raw;
  }

  async saveJournal(agentId: string, journal: QaJournal): Promise<void> {
    await this.runExclusive(agentId, async () => {
      journal.pendingTurns = journal.pendingTurns.slice(-32);
      await this.writeJsonAtomic(join(this.agentDir(agentId), "journal.json"), journal);
    });
  }

  async recordOutbound(agentId: string, record: OutboundRecord): Promise<void> {
    await this.runExclusive(agentId, async () => {
      const index = await this.loadIndex(agentId);
      index.outbound[record.messageId] = record;
      await this.saveIndex(agentId, index);
    });
  }

  async updateOutbound(agentId: string, messageId: string, patch: Partial<OutboundRecord>): Promise<void> {
    await this.runExclusive(agentId, async () => {
      const index = await this.loadIndex(agentId);
      const current = index.outbound[messageId];
      if (!current) return;
      index.outbound[messageId] = { ...current, ...patch };
      await this.saveIndex(agentId, index);
    });
  }

  async findOutboundByClientRequestId(agentId: string, topicId: string, clientRequestId: string): Promise<OutboundRecord | null> {
    const index = await this.loadIndex(agentId);
    for (const record of Object.values(index.outbound)) {
      if (record.topicId === topicId && record.clientRequestId === clientRequestId) return record;
    }
    return null;
  }

  async listTopicIdsFromRounds(agentId: string): Promise<string[]> {
    try {
      const entries = await fs.readdir(join(this.agentDir(agentId), "topics"));
      return entries.filter(name => /^qa-[1-9]\d{0,8}\.json$/.test(name)).map(name => name.replace(/\.json$/, ""));
    } catch {
      return [];
    }
  }
}

export type { UploadedImageLike, ExtractedUserAction };
