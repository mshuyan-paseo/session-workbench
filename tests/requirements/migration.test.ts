import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { METADATA_KEY, type RequirementSessionDoc } from "../../shared/contracts";
import { MIGRATION_MARKER, migrateLegacyLedger } from "../../server/requirements/migration";
import { legacySessionFileFor } from "../../server/requirements/store";
import { cleanupFixtureRoots, createFakePaseo, fixture } from "./helpers";

/**
 * 一次性无损启动迁移专项（派单 B-1）：
 * 旧 JSON 账本逐 agentId 无损迁入 agent.metadata；已有新 metadata 不覆盖；
 * 已删除代理跳过并记警告；归档代理正常写入；损坏逐条隔离；
 * 全部处理完才写标记，失败不写标记下次幂等重试；旧文件一律原样保留。
 */

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupFixtureRoots();
});

const docOf = (agentId: string, patch: Partial<RequirementSessionDoc> = {}): RequirementSessionDoc => ({
  version: 1, agentId, nextSeq: 3, archivedAt: null, updatedAt: 5,
  items: [
    { id: "R1", title: `${agentId} 需求一`, detail: "正文", status: "done", revision: 2, latestNote: "完成说明", createdAt: 1, updatedAt: 5 },
    { id: "R2", title: `${agentId} 需求二`, detail: "", status: "waiting", revision: 1, createdAt: 2, updatedAt: 5 },
  ],
  ...patch,
});

/** 在临时旧账本目录写一份完整索引 + 会话文件。 */
async function seedLegacy(root: string, docs: RequirementSessionDoc[], options: { index?: boolean } = {}) {
  await mkdir(join(root, "sessions"), { recursive: true });
  const sessions: Record<string, unknown> = {};
  for (const doc of docs) {
    const file = legacySessionFileFor(doc.agentId);
    await writeFile(join(root, file), JSON.stringify(doc));
    sessions[doc.agentId] = { file, hasItems: doc.items.length > 0, archivedAt: doc.archivedAt, updatedAt: doc.updatedAt };
  }
  if (options.index !== false) {
    await writeFile(join(root, "index.json"), JSON.stringify({ version: 1, sessions }));
  }
}

const snapshotTree = async (root: string) => (await readdir(root, { recursive: true, withFileTypes: true }))
  .filter(entry => entry.isFile())
  .map(entry => join(entry.parentPath, entry.name).substring(root.length + 1))
  .sort();

describe("一次性无损迁移", () => {
  it("多会话逐条无损迁入：数据形状/编号/状态/备注完全保留，旧文件原样不动", async () => {
    const docs = [docOf("agent-a"), docOf("agent-b", { archivedAt: 12345 }), docOf("agent-c", { nextSeq: 9 })];
    const f = await fixture("req-migrate-lossless-", async (root) => { await seedLegacy(root, docs); });
    try {
      for (const doc of docs) f.paseo.ensureRecord(doc.agentId);
      const before = await snapshotTree(f.legacyRoot);
      const view = await f.callControl("agent-a");
      expect(view.items).toEqual(docs[0]!.items);
      expect(f.paseo.readDoc("agent-a")).toEqual(docs[0]);
      expect(f.paseo.readDoc("agent-b")).toEqual(docs[1]);
      expect(f.paseo.readDoc("agent-c")).toEqual(docs[2]);
      // 旧账本除新增标记外分毫不动（会话文件与索引内容原样）。
      const after = await snapshotTree(f.legacyRoot);
      expect(after).toEqual([...before, MIGRATION_MARKER].sort());
      for (const doc of docs) {
        expect(JSON.parse(await readFile(join(f.legacyRoot, legacySessionFileFor(doc.agentId)), "utf8"))).toEqual(doc);
      }
      // 迁移后编号继续单调：agent-c 从 R9 续发。
      const next = await f.callUpsert("agent-c", [{ title: "迁移后新增" }]);
      expect(next.structuredContent.createdIds).toEqual(["R9"]);
    } finally { await f.dispose(); }
  });

  it("归档代理正常迁入（宿主实证支持归档代理 setMetadata）", async () => {
    const archived = docOf("agent-archived", { archivedAt: 999 });
    const f = await fixture("req-migrate-archived-", async (root) => { await seedLegacy(root, [archived]); });
    try {
      f.paseo.ensureRecord("agent-archived");
      expect(await f.callControl("agent-archived")).toEqual(expect.objectContaining({ visible: false }));
      expect(f.paseo.readDoc("agent-archived")).toEqual(archived);
      // 归档代理恢复运行：清除标记后视图恢复。
      await f.fireTurnBefore("agent-archived");
      expect((await f.callControl("agent-archived")).visible).toBe(true);
    } finally { await f.dispose(); }
  });

  it("目标代理已有新 metadata：跳过绝不覆盖", async () => {
    const legacy = docOf("agent-a");
    const f = await fixture("req-migrate-existing-", async (root) => { await seedLegacy(root, [legacy]); });
    try {
      const newer = docOf("agent-a", { nextSeq: 99, items: [{ id: "R1", title: "新数据", detail: "", status: "pending", revision: 1, createdAt: 9, updatedAt: 9 }] });
      f.paseo.seedDoc("agent-a", newer);
      await f.callControl("agent-a");
      expect(f.paseo.readDoc("agent-a")).toEqual(newer);
      expect(await readFile(join(f.legacyRoot, MIGRATION_MARKER), "utf8")).toBeTruthy();
    } finally { await f.dispose(); }
  });

  it("代理已彻底删除：跳过并记警告日志，不阻塞其他会话", async () => {
    const docs = [docOf("agent-gone"), docOf("agent-live")];
    const f = await fixture("req-migrate-deleted-", async (root) => { await seedLegacy(root, docs); });
    const warn = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      // agent-gone 不在 fake 代理表中：refresh 返回 null（官方未知代理契约）。
      f.paseo.ensureRecord("agent-live");
      await f.callControl("agent-live");
      expect(f.paseo.readDoc("agent-live")).toEqual(docs[1]);
      expect(f.paseo.readDoc("agent-gone")).toBeNull();
      expect(warn.mock.calls.some(([first]) => String(first).includes("代理已彻底删除，跳过迁移：agent-gone"))).toBe(true);
      expect(await readFile(join(f.legacyRoot, MIGRATION_MARKER), "utf8")).toBeTruthy();
    } finally { await f.dispose(); }
  });

  it("幂等：标记存在时后续启动零开销跳过，不重复读写", async () => {
    const f = await fixture("req-migrate-idempotent-", async (root) => { await seedLegacy(root, [docOf("agent-a")]); });
    try {
      f.paseo.ensureRecord("agent-a");
      await f.callControl("agent-a");
      const refreshCount = f.paseo.calls.refresh.length;
      const writeCount = f.paseo.calls.setMetadata.length;
      // 直接再跑一次迁移入口：标记存在 → 完全跳过。
      const result = await migrateLegacyLedger({ root: f.legacyRoot, access: f.paseo.api.agents });
      expect(result.skipped).toBe(true);
      expect(f.paseo.calls.refresh.length).toBe(refreshCount);
      expect(f.paseo.calls.setMetadata.length).toBe(writeCount);
    } finally { await f.dispose(); }
  });
});

describe("损坏隔离与兜底", () => {
  it("索引损坏：按 sessions 目录扫描兜底，无损迁入全部可解析文档", async () => {
    const docs = [docOf("agent-a"), docOf("agent-b")];
    const f = await fixture("req-migrate-badindex-", async (root) => {
      await seedLegacy(root, docs);
      await writeFile(join(root, "index.json"), "{ broken");
    });
    try {
      for (const doc of docs) f.paseo.ensureRecord(doc.agentId);
      await f.callControl("agent-a");
      expect(f.paseo.readDoc("agent-a")).toEqual(docs[0]);
      expect(f.paseo.readDoc("agent-b")).toEqual(docs[1]);
      // 损坏索引原样保留。
      expect(await readFile(join(f.legacyRoot, "index.json"), "utf8")).toBe("{ broken");
    } finally { await f.dispose(); }
  });

  it("单会话文件损坏：跳过该条并记警告，其他会话照常迁入", async () => {
    const f = await fixture("req-migrate-corrupt-", async (root) => {
      await seedLegacy(root, [docOf("agent-a"), docOf("agent-b")]);
      await writeFile(join(root, legacySessionFileFor("agent-b")), "{ broken");
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      f.paseo.ensureRecord("agent-a");
      f.paseo.ensureRecord("agent-b");
      await f.callControl("agent-a");
      expect(f.paseo.readDoc("agent-a")).toEqual(docOf("agent-a"));
      expect(f.paseo.readDoc("agent-b")).toBeNull();
      expect(log.mock.calls.some(([first]) => String(first).includes("旧账本会话文件损坏，跳过"))).toBe(true);
      // 损坏不阻塞标记写入（损坏文件已跳过处理，无写入失败）。
      expect(await readFile(join(f.legacyRoot, MIGRATION_MARKER), "utf8")).toBeTruthy();
    } finally { await f.dispose(); }
  });

  it("索引未登记的孤儿会话文件（崩溃间隙遗留）：同样无损收纳", async () => {
    const f = await fixture("req-migrate-orphan-", async (root) => {
      await seedLegacy(root, [docOf("agent-a")]);
      // 追加一个索引未登记的孤儿文件。
      await writeFile(join(root, legacySessionFileFor("agent-orphan")), JSON.stringify(docOf("agent-orphan")));
    });
    try {
      f.paseo.ensureRecord("agent-a");
      f.paseo.ensureRecord("agent-orphan");
      await f.callControl("agent-a");
      expect(f.paseo.readDoc("agent-orphan")).toEqual(docOf("agent-orphan"));
    } finally { await f.dispose(); }
  });

  it("索引登记但文件缺失：记录跳过，不阻塞其他会话", async () => {
    const f = await fixture("req-migrate-missing-", async (root) => {
      await seedLegacy(root, [docOf("agent-a"), docOf("agent-b")]);
      const { rm } = await import("node:fs/promises");
      await rm(join(root, legacySessionFileFor("agent-b")));
    });
    try {
      f.paseo.ensureRecord("agent-a");
      await f.callControl("agent-a");
      expect(f.paseo.readDoc("agent-a")).toEqual(docOf("agent-a"));
      expect(await readFile(join(f.legacyRoot, MIGRATION_MARKER), "utf8")).toBeTruthy();
    } finally { await f.dispose(); }
  });
});

describe("失败重试与标记语义", () => {
  it("setMetadata 失败：不写标记；下次启动幂等重试成功（已迁入者自动跳过）", async () => {
    const docs = [docOf("agent-a"), docOf("agent-b")];
    const f = await fixture("req-migrate-retry-", async (root) => { await seedLegacy(root, docs); });
    try {
      f.paseo.ensureRecord("agent-a");
      f.paseo.ensureRecord("agent-b");
      f.paseo.failWrites.set("agent-b", new Error("宿主暂时不可写"));
      await f.callControl("agent-a");
      expect(f.paseo.readDoc("agent-a")).toEqual(docs[0]);
      expect(f.paseo.readDoc("agent-b")).toBeNull();
      expect(await readFile(join(f.legacyRoot, MIGRATION_MARKER), "utf8").catch(() => null)).toBeNull();

      // 下次启动（直接再跑迁移入口模拟）：故障解除，agent-a 已有 metadata 跳过，agent-b 重试成功。
      f.paseo.failWrites.delete("agent-b");
      const result = await migrateLegacyLedger({ root: f.legacyRoot, access: f.paseo.api.agents });
      expect(result.skipped).toBe(false);
      expect(result.migrated).toEqual(["agent-b"]);
      expect(result.skippedExisting).toEqual(["agent-a"]);
      expect(f.paseo.readDoc("agent-b")).toEqual(docs[1]);
      expect(await readFile(join(f.legacyRoot, MIGRATION_MARKER), "utf8")).toBeTruthy();
    } finally { await f.dispose(); }
  });

  it("旧目录不存在：完全跳过，不创建任何文件", async () => {
    const f = await fixture("req-migrate-nohome-");
    try {
      const result = await migrateLegacyLedger({ root: f.legacyRoot, access: f.paseo.api.agents });
      expect(result.skipped).toBe(true);
      expect(f.paseo.calls.refresh).toEqual([]);
      expect(f.paseo.calls.setMetadata).toEqual([]);
    } finally { await f.dispose(); }
  });

  it("空旧账本（空索引）：写标记后彻底零开销", async () => {
    const f = await fixture("req-migrate-empty-", async (root) => {
      await mkdir(root, { recursive: true });
      await writeFile(join(root, "index.json"), JSON.stringify({ version: 1, sessions: {} }));
    });
    try {
      const first = await migrateLegacyLedger({ root: f.legacyRoot, access: f.paseo.api.agents });
      expect(first.skipped).toBe(false);
      expect(first.migrated).toEqual([]);
      const second = await migrateLegacyLedger({ root: f.legacyRoot, access: f.paseo.api.agents });
      expect(second.skipped).toBe(true);
    } finally { await f.dispose(); }
  });

  it("待迁移旧账本存在时：无 metadata 会话的回合钩子也唤醒服务完成迁移", async () => {
    const doc = docOf("agent-a");
    const f = await fixture("req-migrate-hook-", async (root) => { await seedLegacy(root, [doc]); });
    try {
      f.paseo.ensureRecord("agent-a");
      // 钩子快照无本插件键，但旧账本待迁移 → 仍唤醒服务；resume 新鲜读看到已迁入文档。
      await f.fireTurnBefore("agent-a");
      expect(f.paseo.readDoc("agent-a")).toEqual(doc);
    } finally { await f.dispose(); }
  });
});
