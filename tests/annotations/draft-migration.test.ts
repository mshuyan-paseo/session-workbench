import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { migrateAnnotationDrafts, DRAFT_DIR, LEGACY_DRAFT_DIRS } from "../../server/annotations/migration.ts";
import { scopeKey } from "../../shared/model.ts";

const draftName = (agentId: string, v2 = true) =>
  `${createHash("sha256").update(scopeKey({ serverId: "s1", workspaceId: "w1", agentId })).digest("hex")}${v2 ? ".v2" : ""}.json`;
const draftRaw = (question: string) => JSON.stringify({
  version: 2,
  notes: [{ id: "n1", serverId: "s1", workspaceId: "w1", agentId: "a1", order: 1, revision: 1, question, anchor: { messageId: "m1", rowId: "", start: 0, end: 2, quote: "原文", prefix: "", suffix: "" }, createdAt: 1, updatedAt: 1 }],
  batchIds: {}, attachmentRevisions: {},
});

async function withRoot(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "sw-draft-migration-"));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test("旧目录草稿只读拷贝到新目录，旧目录原样保留", async () => withRoot(async root => {
  const legacy = join(root, "plugin-data", "chat-annotations-mobile");
  await mkdir(legacy, { recursive: true });
  const name = draftName("a1");
  await writeFile(join(legacy, name), draftRaw("旧草稿"));
  const result = await migrateAnnotationDrafts({ pluginDataRoot: join(root, "plugin-data") });
  assert.equal(result.migrated, 1);
  assert.equal(result.skipped, false);
  const copied = await readFile(join(root, "plugin-data", DRAFT_DIR, name), "utf8");
  assert.ok(copied.includes("旧草稿"));
  // 旧文件原样保留（严禁删除，确保可安全回滚）。
  const legacyFiles = await readdir(legacy);
  assert.deepEqual(legacyFiles, [name]);
  assert.equal(await readFile(join(legacy, name), "utf8"), draftRaw("旧草稿"));
}));

test("新目录已有草稿数据：整体跳过，绝不覆盖", async () => withRoot(async root => {
  const dataRoot = join(root, "plugin-data");
  const legacy = join(dataRoot, "chat-annotations-mobile");
  const target = join(dataRoot, DRAFT_DIR);
  await mkdir(legacy, { recursive: true });
  await mkdir(target, { recursive: true });
  const name = draftName("a1");
  await writeFile(join(legacy, name), draftRaw("旧草稿"));
  await writeFile(join(target, name), draftRaw("新草稿"));
  const result = await migrateAnnotationDrafts({ pluginDataRoot: dataRoot });
  assert.equal(result.skipped, true);
  assert.equal(result.migrated, 0);
  assert.ok((await readFile(join(target, name), "utf8")).includes("新草稿"));
}));

test("兼容极早期 chat-annotations 目录；v1 与 v2 文件都拷贝", async () => withRoot(async root => {
  const dataRoot = join(root, "plugin-data");
  const legacy = join(dataRoot, "chat-annotations");
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, draftName("a1", true)), draftRaw("v2 草稿"));
  await writeFile(join(legacy, draftName("a2", false)), draftRaw("v1 草稿"));
  await writeFile(join(legacy, "无关.txt"), "不是草稿");
  const result = await migrateAnnotationDrafts({ pluginDataRoot: dataRoot });
  assert.equal(result.migrated, 2);
  const files = await readdir(join(dataRoot, DRAFT_DIR));
  assert.equal(files.length, 2);
  assert.ok(!files.includes("无关.txt"));
}));

test("目标已存在同名文件：跳过不覆盖；两个旧目录都扫描", async () => withRoot(async root => {
  const dataRoot = join(root, "plugin-data");
  for (const dir of LEGACY_DRAFT_DIRS) await mkdir(join(dataRoot, dir), { recursive: true });
  const name = draftName("a1");
  await writeFile(join(dataRoot, LEGACY_DRAFT_DIRS[0], name), draftRaw("目录一"));
  await writeFile(join(dataRoot, LEGACY_DRAFT_DIRS[1], name), draftRaw("目录二"));
  const result = await migrateAnnotationDrafts({ pluginDataRoot: dataRoot });
  assert.equal(result.migrated, 1);
  assert.ok((await readFile(join(dataRoot, DRAFT_DIR, name), "utf8")).includes("目录一"));
}));

test("旧目录不存在：零迁移零报错", async () => withRoot(async root => {
  const result = await migrateAnnotationDrafts({ pluginDataRoot: join(root, "plugin-data") });
  assert.equal(result.migrated, 0);
  assert.equal(result.skipped, false);
  assert.deepEqual(result.failed, []);
}));