import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sanitizeText } from "../../shared/sanitize.ts";

/**
 * 批注草稿无损目录迁移（一次性、只读拷贝）：
 * 旧 chat-annotations 插件的草稿目录 → 新 session-workbench 目录。
 *
 * 规则：
 *   - 新目录已有任何草稿文件 → 整体跳过（绝不覆盖新数据）；
 *   - 逐个旧目录（真实默认 chat-annotations-mobile，兼容极早期 chat-annotations）
 *     只读拷贝全部 `<sha256>.json` / `<sha256>.v2.json` 草稿文件；
 *   - 目标已存在的同名文件跳过；临时文件 + rename 原子落盘，读者 never 见半残；
 *   - 单个文件失败只记脱敏警告，不阻塞其他文件；
 *   - **严禁删除或改写旧目录**：旧文件原样保留，确保可安全回滚。
 */

export const DRAFT_DIR = "session-workbench";
export const LEGACY_DRAFT_DIRS = ["chat-annotations-mobile", "chat-annotations"] as const;
const DRAFT_FILE = /^[0-9a-f]{64}(?:\.v2)?\.json$/;

export interface DraftMigrationResult {
  migrated: number;
  /** 新目录已有草稿数据：本次完全跳过。 */
  skipped: boolean;
  failed: string[];
}

export async function migrateAnnotationDrafts(options: {
  pluginDataRoot: string;
  log?: (message: string) => void;
}): Promise<DraftMigrationResult> {
  const log = options.log ?? (() => {});
  const target = join(options.pluginDataRoot, DRAFT_DIR);
  const result: DraftMigrationResult = { migrated: 0, skipped: false, failed: [] };

  const targetNames = await readdir(target).catch(() => [] as string[]);
  if (targetNames.some(name => DRAFT_FILE.test(name))) {
    result.skipped = true;
    return result;
  }

  for (const legacyName of LEGACY_DRAFT_DIRS) {
    const source = join(options.pluginDataRoot, legacyName);
    const names = await readdir(source).catch(() => [] as string[]);
    for (const name of names) {
      if (!DRAFT_FILE.test(name)) continue;
      const destination = join(target, name);
      if (existsSync(destination)) continue;
      try {
        const bytes = await readFile(join(source, name));
        await mkdir(target, { recursive: true });
        const temporary = `${destination}.${randomUUID()}.tmp`;
        try {
          await writeFile(temporary, bytes);
          await rename(temporary, destination);
        } catch (error) {
          await unlink(temporary).catch(() => {});
          throw error;
        }
        result.migrated += 1;
      } catch (error) {
        result.failed.push(name);
        log(`批注草稿迁移单文件失败（旧文件保留）：${name}（${sanitizeText(error)}）`);
      }
    }
  }
  if (result.migrated > 0) log(`批注草稿迁移完成：只读拷贝 ${result.migrated} 个草稿文件，旧目录原样保留`);
  return result;
}