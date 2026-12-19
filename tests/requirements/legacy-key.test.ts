import { afterEach, describe, expect, it } from "vitest";
import { LEGACY_METADATA_KEY, METADATA_KEY, newRequirementSessionDoc, type RequirementSessionDoc } from "../../shared/contracts";
import { requirementViewFromMetadata } from "../../client/requirements/requirement-view";
import { RequirementService } from "../../server/requirements/service";
import { RequirementStore } from "../../server/requirements/store";
import { MIGRATION_MARKER, migrateLegacyLedger } from "../../server/requirements/migration";
import { legacySessionFileFor } from "../../server/requirements/store";
import { cleanupFixtureRoots, createFakePaseo, fixture } from "./helpers";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

afterEach(async () => { await cleanupFixtureRoots(); });

const docWith = (agentId: string, title: string): RequirementSessionDoc => ({
  ...newRequirementSessionDoc(agentId),
  nextSeq: 2,
  updatedAt: 5,
  items: [{ id: "R1", title, detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1 }],
});

describe("旧 requirement-checklist 键无损双键兼容", () => {
  it("只有旧键：读路径无缝返回旧数据（服务端与客户端一致）", async () => {
    const paseo = createFakePaseo();
    const store = new RequirementStore(paseo.api.agents);
    const service = new RequirementService(store);
    await service.start();
    try {
      paseo.ensureRecord("agent-a").metadata[LEGACY_METADATA_KEY] = docWith("agent-a", "旧需求");
      const listed = await service.list("agent-a");
      expect(listed.items.map(item => item.title)).toEqual(["旧需求"]);
      const view = await service.control({ agentId: "agent-a", action: "get" });
      expect(view.visible).toBe(true);
      // 客户端派生同样回退旧键。
      const clientView = requirementViewFromMetadata({ [LEGACY_METADATA_KEY]: docWith("agent-a", "旧需求") }, "agent-a");
      expect(clientView.visible).toBe(true);
      expect(clientView.items[0]!.title).toBe("旧需求");
    } finally { await service.dispose(); }
  });

  it("首次写入迁至新键，旧键原样保留（可安全回滚），后续读以新键为准", async () => {
    const paseo = createFakePaseo();
    const store = new RequirementStore(paseo.api.agents);
    const service = new RequirementService(store);
    await service.start();
    try {
      const legacyDoc = docWith("agent-a", "旧需求");
      paseo.ensureRecord("agent-a").metadata[LEGACY_METADATA_KEY] = legacyDoc;
      await service.upsert("agent-a", [{ title: "新需求" }]);
      const metadata = paseo.agents.get("agent-a")!.metadata;
      const migrated = metadata[METADATA_KEY] as RequirementSessionDoc;
      expect(migrated.items.map(item => item.title)).toEqual(["旧需求", "新需求"]);
      expect(migrated.nextSeq, "编号接在旧清单之后").toBe(3);
      // 旧键原样保留，绝不强删。
      expect(metadata[LEGACY_METADATA_KEY]).toEqual(legacyDoc);
      // 新键优先：此后旧键即使被外部改动也不影响读。
      (metadata[LEGACY_METADATA_KEY] as RequirementSessionDoc).items = [];
      expect((await service.list("agent-a")).items.length).toBe(2);
    } finally { await service.dispose(); }
  });

  it("新键存在时优先新键；损坏的新键不回退旧键（fail-closed）", async () => {
    const paseo = createFakePaseo();
    const store = new RequirementStore(paseo.api.agents);
    const service = new RequirementService(store);
    await service.start();
    try {
      const metadata = paseo.ensureRecord("agent-a").metadata;
      metadata[LEGACY_METADATA_KEY] = docWith("agent-a", "旧需求");
      metadata[METADATA_KEY] = { ...docWith("agent-a", "新需求"), items: [{ id: "R1", title: "新需求", detail: "", status: "done", revision: 2, createdAt: 1, updatedAt: 2 }] };
      expect((await service.list("agent-a")).items[0]!.title).toBe("新需求");
      metadata[METADATA_KEY] = { version: 1, broken: true };
      await expect(service.list("agent-a")).rejects.toThrow(/损坏|归属/);
    } finally { await service.dispose(); }
  });

  it("旧文件账本迁移：目标代理已有旧 metadata 键时跳过，绝不覆盖", async () => {
    const f = await fixture("req-legacy-key-skip-", async legacyRoot => {
      await mkdir(join(legacyRoot, "sessions"), { recursive: true });
      const doc = docWith("agent-a", "账本需求");
      await writeFile(join(legacyRoot, "sessions", legacySessionFileFor("agent-a").split(/[\\/]/).pop()!), JSON.stringify(doc));
    });
    try {
      // 代理已有旧插件键（历史会话经 requirement-checklist 写入 metadata）。
      f.paseo.ensureRecord("agent-a").metadata[LEGACY_METADATA_KEY] = docWith("agent-a", "既有需求");
      const result = await migrateLegacyLedger({ root: f.legacyRoot, access: f.paseo.api.agents });
      expect(result.skippedExisting).toContain("agent-a");
      expect(result.migrated).toEqual([]);
      const metadata = f.paseo.agents.get("agent-a")!.metadata;
      expect((metadata[LEGACY_METADATA_KEY] as RequirementSessionDoc).items[0]!.title).toBe("既有需求");
      expect(metadata[METADATA_KEY]).toBeUndefined();
      expect(result.failed).toEqual([]);
      // 迁移标记写入（全部处理完）。
      const { readFile } = await import("node:fs/promises");
      expect(JSON.parse(await readFile(join(f.legacyRoot, MIGRATION_MARKER), "utf8")).migrated).toBe(0);
    } finally { await f.dispose(); }
  });
});