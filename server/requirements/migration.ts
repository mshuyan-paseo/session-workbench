import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { LEGACY_METADATA_KEY, METADATA_KEY, requirementSessionSchema, type RequirementSessionDoc } from "../../shared/contracts.ts";
import {
  atomicJson,
  boundedJson,
  LEGACY_INDEX_FILE,
  LEGACY_INDEX_LIMIT,
  LEGACY_SESSION_LIMIT,
  LEGACY_SESSIONS_DIR,
  legacySessionFileFor,
  type AgentMetadataAccess,
} from "./store.ts";

/**
 * 一次性无损启动迁移：旧私有文件账本 → 官方 agent.metadata。
 *
 * 旧布局（root = PASEO_HOME/plugin-settings/requirement-checklist）：
 *   index.json                     { version: 1, sessions: { [agentId]: { file, hasItems, archivedAt, updatedAt } } }
 *   sessions/<sha256(agentId)>.json 单会话文档（与 metadata 中的形状完全一致）
 *
 * 规则（派单 B-1）：
 *   - 已有迁移标记 `.migrated-to-metadata.v1` → 直接跳过，后续启动零开销；
 *   - 旧目录不存在 → 无可迁移，直接返回（不创建任何文件）；
 *   - 逐 agentId：先权威读取目标代理当前 metadata —— 已有本插件键则跳过（绝不覆盖新数据）；
 *     代理已彻底删除（refresh 返回 null）则跳过并记警告日志；归档代理正常迁入（宿主实证支持写入）；
 *   - 索引损坏不阻塞：直接扫描 sessions/*.json 自描述文档兜底，逐文件隔离损坏；
 *   - 全部处理完且无写入失败才写迁移标记；任何 setMetadata 失败都不写标记，下次启动幂等重试
 *     （已迁入的代理因 metadata 已存在而自动跳过）；
 *   - 旧文件一律原样保留，供极端回滚；本模块绝不删除/改写旧账本。
 */

export const MIGRATION_MARKER = ".migrated-to-metadata.v1";

const legacyIndexSchema = z.object({
  version: z.literal(1),
  sessions: z.record(z.string(), z.object({
    file: z.string().min(1),
    hasItems: z.boolean(),
    archivedAt: z.number().int().nonnegative().nullable(),
    updatedAt: z.number().int().nonnegative(),
  })),
});

export interface MigrationResult {
  /** 成功迁入 metadata 的代理。 */
  migrated: string[];
  /** 目标代理已有本插件 metadata，跳过（不覆盖）。 */
  skippedExisting: string[];
  /** 代理已彻底删除，跳过并记警告。 */
  skippedDeleted: string[];
  /** 旧文件损坏/无法解析，跳过并记警告（不阻塞其他会话）。 */
  corrupted: string[];
  /** setMetadata 写入失败：不写迁移标记，下次启动重试。 */
  failed: string[];
  /** 标记已存在或旧目录不存在：本次完全跳过。 */
  skipped: boolean;
}

const emptyResult = (skipped: boolean): MigrationResult => ({
  migrated: [], skippedExisting: [], skippedDeleted: [], corrupted: [], failed: [], skipped,
});

const errorCode = (error: unknown): string => {
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "unknown";
};

/** 收集旧账本中全部可解析的会话文档（按 agentId 去重；索引与目录扫描双通道，损坏逐条隔离）。 */
async function collectLegacyDocs(root: string, log: (msg: string) => void): Promise<{ docs: RequirementSessionDoc[]; corrupted: string[] }> {
  const docs = new Map<string, RequirementSessionDoc>();
  const corrupted: string[] = [];

  const parseSessionFile = async (relativePath: string, expectedAgentId?: string): Promise<void> => {
    let raw: unknown;
    try {
      raw = await boundedJson(join(root, relativePath), LEGACY_SESSION_LIMIT);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        // 索引登记但文件缺失：旧账本的不一致状态，如实记录，不阻塞其他会话。
        corrupted.push(relativePath);
        log(`旧账本会话文件缺失，跳过：${relativePath}`);
        return;
      }
      corrupted.push(relativePath);
      if (error instanceof SyntaxError) log(`旧账本会话文件损坏，跳过：${relativePath}`);
      else log(`旧账本会话文件无法读取，跳过：${relativePath}（${String(error)}）`);
      return;
    }
    const parsed = requirementSessionSchema.safeParse(raw);
    if (!parsed.success) {
      corrupted.push(relativePath);
      log(`旧账本会话文件损坏，跳过：${relativePath}`);
      return;
    }
    if (expectedAgentId !== undefined && parsed.data.agentId !== expectedAgentId) {
      corrupted.push(relativePath);
      log(`旧账本会话文件归属不符，跳过：${relativePath}`);
      return;
    }
    if (!docs.has(parsed.data.agentId)) docs.set(parsed.data.agentId, parsed.data);
  };

  // 通道一：索引登记（校验文件指向与旧布局一致）。索引损坏/缺失不致命，走通道二兜底。
  let indexUsable = false;
  try {
    const raw = await boundedJson(join(root, LEGACY_INDEX_FILE), LEGACY_INDEX_LIMIT);
    const parsed = legacyIndexSchema.safeParse(raw);
    if (parsed.success) {
      indexUsable = true;
      for (const [agentId, entry] of Object.entries(parsed.data.sessions)) {
        if (entry.file !== legacySessionFileFor(agentId)) {
          corrupted.push(entry.file);
          log(`旧账本索引文件指向不符，跳过：${agentId}`);
          continue;
        }
        await parseSessionFile(entry.file, agentId);
      }
    } else {
      log("旧账本索引损坏，改按 sessions 目录扫描兜底迁移");
    }
  } catch (error) {
    if (errorCode(error) !== "ENOENT") log(`旧账本索引无法读取，改按 sessions 目录扫描兜底迁移（${String(error)}）`);
  }

  // 通道二：sessions 目录全扫描。既兜底索引损坏，也收纳索引未登记的孤儿文件
  // （旧实现先写会话文件后写索引，崩溃间隙可能留下带真实数据的孤儿）。
  try {
    const names = await readdir(join(root, LEGACY_SESSIONS_DIR));
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const relativePath = join(LEGACY_SESSIONS_DIR, name);
      // 已由索引通道成功解析的文件不再重复读（去重按 agentId，这里按文件省一次 IO）。
      if (indexUsable && [...docs.values()].some(doc => legacySessionFileFor(doc.agentId) === relativePath)) continue;
      await parseSessionFile(relativePath);
    }
  } catch (error) {
    if (errorCode(error) !== "ENOENT") log(`旧账本 sessions 目录无法列举（${String(error)}）`);
  }

  return { docs: [...docs.values()], corrupted };
}

export async function migrateLegacyLedger(options: {
  root: string;
  access: AgentMetadataAccess;
  log?: (msg: string) => void;
}): Promise<MigrationResult> {
  const log = options.log ?? (() => {});
  const markerPath = join(options.root, MIGRATION_MARKER);

  // 已迁移：后续启动零开销跳过。
  try {
    await readFile(markerPath, "utf8");
    return emptyResult(true);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      // 标记存在但读不出内容：仍视为已迁移（存在性即语义），避免重复迁移。
      return emptyResult(true);
    }
  }

  const { docs, corrupted } = await collectLegacyDocs(options.root, log);
  if (docs.length === 0 && corrupted.length === 0) {
    // 旧目录不存在或空账本：无可迁移。目录存在时补写标记，后续启动彻底零开销。
    try {
      await readdir(options.root);
    } catch {
      return emptyResult(true);
    }
    await atomicJson(markerPath, { migratedAt: Date.now(), migrated: 0, note: "空旧账本" });
    return emptyResult(false);
  }

  const result = emptyResult(false);
  result.corrupted = corrupted;
  for (const doc of docs) {
    const agentId = doc.agentId;
    let snapshot: { agent: { metadata?: Readonly<Record<string, unknown>> | null } | null } | null;
    try {
      snapshot = await options.access.ref(agentId).refresh();
    } catch (error) {
      // 读取失败按瞬态处理：不写标记，下次启动重试该代理。
      result.failed.push(agentId);
      log(`迁移读取代理失败，稍后重试：${agentId}（code=${errorCode(error)}）`);
      continue;
    }
    if (!snapshot?.agent) {
      result.skippedDeleted.push(agentId);
      log(`代理已彻底删除，跳过迁移：${agentId}`);
      continue;
    }
    const existingNew = snapshot.agent.metadata?.[METADATA_KEY];
    const existingLegacy = snapshot.agent.metadata?.[LEGACY_METADATA_KEY];
    if ((existingNew !== undefined && existingNew !== null) || (existingLegacy !== undefined && existingLegacy !== null)) {
      result.skippedExisting.push(agentId);
      continue;
    }
    try {
      await options.access.ref(agentId).setMetadata({ [METADATA_KEY]: doc });
      result.migrated.push(agentId);
    } catch (error) {
      result.failed.push(agentId);
      log(`迁移写入代理 metadata 失败，稍后重试：${agentId}（${String(error)}）`);
    }
  }

  if (result.failed.length === 0) {
    // 全部处理完才写标记；旧文件原样保留供极端回滚。
    await atomicJson(markerPath, {
      migratedAt: Date.now(),
      migrated: result.migrated.length,
      skippedExisting: result.skippedExisting.length,
      skippedDeleted: result.skippedDeleted.length,
      corrupted: result.corrupted.length,
    });
    log(`旧账本迁移完成：迁入 ${result.migrated.length}、已有跳过 ${result.skippedExisting.length}、已删除跳过 ${result.skippedDeleted.length}、损坏跳过 ${result.corrupted.length}`);
  } else {
    log(`旧账本迁移部分失败（${result.failed.length} 个代理），不写迁移标记，下次启动幂等重试`);
  }
  return result;
}
