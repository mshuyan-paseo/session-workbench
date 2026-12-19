import * as fsp from "node:fs/promises";
import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { METADATA_KEY } from "../../shared/contracts";
import { RequirementService } from "../../server/requirements/service";
import { atomicText, RequirementStore } from "../../server/requirements/store";
import { createFakePaseo } from "./helpers";

// Wrap rename so a test can make it fail deterministically on any platform; every other call stays real.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename) };
});
const renameMock = () => vi.mocked(fsp.rename);
const tmpFiles = async (dir: string) => (await readdir(dir)).filter(name => name.endsWith(".tmp"));
const errno = (code: string) => Object.assign(new Error(`${code}: simulated rename failure`), { code });

const roots: string[] = [];
afterEach(async () => {
  renameMock().mockReset();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

describe("atomicText failure handling（迁移标记写入用）", () => {
  it("removes the temporary file and keeps the target when rename fails", async () => {
    const dir = await tempRoot("req-atomic-");
    // Occupy the target with a directory so renaming a file onto it fails on every platform.
    const target = join(dir, "index.json");
    await mkdir(target);
    await expect(atomicText(target, "payload")).rejects.toThrow();
    expect(await tmpFiles(dir)).toEqual([]);
    expect((await readdir(dir)).sort()).toEqual(["index.json"]);
  });

  it("retries a transient Windows rename with short backoff and then commits", async () => {
    const dir = await tempRoot("req-atomic-retry-");
    const target = join(dir, "index.json");
    renameMock().mockClear();
    renameMock().mockImplementationOnce(async () => { throw errno("EPERM"); });
    await atomicText(target, "payload", { platform: "win32", retryDelaysMs: [1, 1] });
    expect(await readFile(target, "utf8")).toBe("payload");
    expect(renameMock()).toHaveBeenCalledTimes(2);
    expect(await tmpFiles(dir)).toEqual([]);
  });

  it("does not retry a transient error on non-Windows platforms", async () => {
    const dir = await tempRoot("req-atomic-linux-");
    const target = join(dir, "index.json");
    renameMock().mockClear();
    renameMock().mockImplementationOnce(async () => { throw errno("EPERM"); });
    await expect(atomicText(target, "payload", { platform: "linux", retryDelaysMs: [1, 1] })).rejects.toThrow(/EPERM/);
    expect(renameMock()).toHaveBeenCalledTimes(1);
    expect(await tmpFiles(dir)).toEqual([]);
  });

  it("gives up after the bounded retries and still cleans up the temporary file", async () => {
    const dir = await tempRoot("req-atomic-exhaust-");
    const target = join(dir, "index.json");
    renameMock().mockClear();
    renameMock().mockImplementation(async () => { throw errno("EBUSY"); });
    await expect(atomicText(target, "payload", { platform: "win32", retryDelaysMs: [1, 1] })).rejects.toThrow(/EBUSY/);
    expect(renameMock()).toHaveBeenCalledTimes(3); // initial attempt + two bounded retries
    expect(await tmpFiles(dir)).toEqual([]);
    await expect(readFile(target, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not retry a non-transient rename error even on Windows", async () => {
    const dir = await tempRoot("req-atomic-nontransient-");
    const target = join(dir, "index.json");
    renameMock().mockClear();
    renameMock().mockImplementationOnce(async () => { throw errno("ENOENT"); });
    await expect(atomicText(target, "payload", { platform: "win32", retryDelaysMs: [1, 1] })).rejects.toThrow(/ENOENT/);
    expect(renameMock()).toHaveBeenCalledTimes(1);
    expect(await tmpFiles(dir)).toEqual([]);
  });
});

describe("metadata 并发串行与损坏隔离", () => {
  async function setup() {
    const paseo = createFakePaseo();
    const store = new RequirementStore(paseo.api.agents);
    const service = new RequirementService(store);
    await service.start();
    return { paseo, store, service };
  }

  it("同会话并发 upsert 串行写入：编号单调唯一、不丢更新（setMetadata 无 CAS 的防线）", async () => {
    const { service, paseo } = await setup();
    try {
      const results = await Promise.all(Array.from({ length: 20 }, (_, index) =>
        service.upsert("agent-a", [{ title: `需求 ${index}` }])));
      const ids = results.flatMap(result => result.createdIds);
      expect(ids).toEqual(Array.from({ length: 20 }, (_, index) => `R${index + 1}`));
      const final = await service.list("agent-a");
      expect(final.items).toHaveLength(20);
      expect(final.summary.total).toBe(20);
      expect(new Set(final.items.map(item => item.id)).size).toBe(20);
      // 并发更新同一条也不丢 revision：每次 +1 串行累计。
      await Promise.all(Array.from({ length: 5 }, () => service.upsert("agent-a", [{ id: "R1", detail: "合并" }])));
      const updated = (await service.list("agent-a")).items.find(item => item.id === "R1")!;
      expect(updated.revision).toBe(6);
      // 每次写入前都新鲜读（refresh 次数 >= 写入次数的两倍：读+写事务各一次以上）。
      expect(paseo.calls.setMetadata.length).toBe(25);
      expect(paseo.calls.refresh.length).toBeGreaterThanOrEqual(25);
    } finally { await service.dispose(); }
  });

  it("每次写入前新鲜读：外部并发写入的条目不被覆写丢失", async () => {
    const { service, paseo } = await setup();
    try {
      await service.upsert("agent-a", [{ title: "甲" }]);
      // 模拟另一写者在两次事务之间写入 metadata（宿主广播路径）：串行事务的新鲜读必须看到它。
      const doc = paseo.readDoc("agent-a")!;
      paseo.seedDoc("agent-a", {
        ...doc,
        nextSeq: doc.nextSeq + 1,
        items: [...doc.items, { id: `R${doc.nextSeq}`, title: "外部写入", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1 }],
      });
      const created = await service.upsert("agent-a", [{ title: "丙" }]);
      // 新编号接在外部写入之后，绝不覆写丢条。
      expect(created.createdIds).toEqual(["R3"]);
      expect((await service.list("agent-a")).items.map(item => item.title)).toEqual(["甲", "外部写入", "丙"]);
    } finally { await service.dispose(); }
  });

  it("不同会话互不影响：一个会话 metadata 损坏不阻塞其他会话读写", async () => {
    const { paseo, service } = await setup();
    try {
      await service.upsert("agent-a", [{ title: "甲" }]);
      await service.upsert("agent-b", [{ title: "乙" }]);
      paseo.ensureRecord("agent-b").metadata[METADATA_KEY] = { version: 1, broken: true };
      await expect(service.upsert("agent-b", [{ title: "丙" }])).rejects.toThrow(/损坏|归属/);
      // 损坏数据原样保留，绝不静默覆盖。
      expect(paseo.readDoc("agent-b")).toEqual({ version: 1, broken: true });
      // 其他会话照常读写。
      const created = await service.upsert("agent-a", [{ title: "追加" }]);
      expect(created.createdIds).toEqual(["R2"]);
      expect((await service.list("agent-a")).items).toHaveLength(2);
      // 损坏会话的读取同样明确报错，而不是返回伪造的空清单。
      await expect(service.list("agent-b")).rejects.toThrow(/损坏|归属/);
    } finally { await service.dispose(); }
  });

  it("归属不符（agentId 错位）：视为损坏并保留原数据", async () => {
    const { paseo, service } = await setup();
    try {
      const foreign = { version: 1, agentId: "agent-other", nextSeq: 1, archivedAt: null, updatedAt: 1, items: [] };
      paseo.ensureRecord("agent-a").metadata[METADATA_KEY] = foreign;
      await expect(service.upsert("agent-a", [{ title: "新" }])).rejects.toThrow(/归属不符|损坏/);
      expect(paseo.readDoc("agent-a")).toEqual(foreign);
    } finally { await service.dispose(); }
  });

  it("已删除代理：读取按无文档处理（隐藏视图），写入由宿主拒绝并向上报错", async () => {
    const { paseo, service } = await setup();
    try {
      await service.upsert("agent-a", [{ title: "甲" }]);
      paseo.ensureRecord("agent-a").deleted = true;
      expect((await service.list("agent-a")).items).toEqual([]);
      await expect(service.upsert("agent-a", [{ title: "新" }])).rejects.toThrow(/不存在/);
    } finally { await service.dispose(); }
  });

  it("写入失败（宿主拒绝）：错误向上抛出，串行队列不被毒化，后续事务照常", async () => {
    const { paseo, service } = await setup();
    try {
      await service.upsert("agent-a", [{ title: "甲" }]);
      paseo.failWrites.set("agent-a", new Error("宿主暂时不可写"));
      await expect(service.upsert("agent-a", [{ title: "乙" }])).rejects.toThrow("宿主暂时不可写");
      paseo.failWrites.delete("agent-a");
      const created = await service.upsert("agent-a", [{ title: "丙" }]);
      expect(created.createdIds).toEqual(["R2"]);
    } finally { await service.dispose(); }
  });

  it("dispose 后拒绝一切读写", async () => {
    const { service } = await setup();
    await service.dispose();
    await expect(service.upsert("agent-a", [{ title: "新" }])).rejects.toThrow(/已停止/);
    await expect(service.list("agent-a")).rejects.toThrow(/已停止/);
  });
});
