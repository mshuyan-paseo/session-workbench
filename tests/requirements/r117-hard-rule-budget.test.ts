import { afterEach, describe, expect, it } from "vitest";
import { sanitizeText } from "../../shared/sanitize";
import { MetadataTransactionManager } from "../../server/metadata-tx";
import { RequirementService } from "../../server/requirements/service";
import { RequirementStore } from "../../server/requirements/store";
import { cleanupFixtureRoots, fixture } from "./helpers";

/**
 * R117（240-F4 终审 S-02）红基线：R92 硬约束拒单 200 字预算兼容 schema 合法的 32 字符长编号。
 * 旧实现兜底把完整长编号/批摘要反复拼进正文与改法，纯顺序 260 字、双规则 302 字，工具出口 sanitizeText(...,200)
 * 截掉改法③或大部分改法。新实现先为固定尾部改法①②③预留不可裁剪预算，再动态折叠/短显示超长编号与批次，
 * 保证 raw 与 sanitizeText(raw) 完全一致且 ≤200、三种改法完整、核心定位信息保留。
 */

const MAIN = "agent-a";
const FIX_MARKS = ["①", "②", "③"] as const;

type Fixture = Awaited<ReturnType<typeof fixture>>;

interface StoredSeed {
  id: string;
  title: string;
  size: "small" | "medium" | "large";
  status?: string;
  area?: string;
  batch?: string;
  latestNote?: string;
  [key: string]: unknown;
}

afterEach(async () => {
  await cleanupFixtureRoots();
});

/** 生成恰好 32 字符的 schema 合法长编号（首尾可区分，避免共享前缀造成假定位）。 */
function longId(prefix: string, suffix: string): string {
  const id = `${prefix}${"长".repeat(Math.max(0, 32 - prefix.length - suffix.length))}${suffix}`;
  expect(id.length).toBe(32);
  return id;
}

function seedItems(f: Fixture, items: StoredSeed[]): void {
  f.paseo.seedDoc(MAIN, {
    version: 1 as const,
    agentId: MAIN,
    nextSeq: items.length + 1,
    archivedAt: null,
    updatedAt: 1,
    items: items.map(item => ({
      detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1, ...item,
    })) as any,
  });
}

/** 直接驱动真实 RequirementService.upsert 捕获未经工具漏斗截断的原始 Error.message。 */
async function rawUpsertReject(f: Fixture, entries: unknown[]): Promise<string> {
  const tx = new MetadataTransactionManager(f.paseo.api.agents);
  const store = new RequirementStore(f.paseo.api.agents, tx);
  const service = new RequirementService(store);
  try {
    let caught: unknown;
    try {
      await service.upsert(MAIN, entries as any);
    } catch (error) {
      caught = error;
    }
    expect(caught, "必须被 R92 硬约束整批拒绝").toBeInstanceOf(Error);
    return (caught as Error).message;
  } finally {
    await service.dispose();
    await tx.dispose();
  }
}

function expectCompleteFixes(raw: string): string {
  expect(raw.length, `原始拒单必须自带预算 ≤200，实际 ${raw.length}`).toBeLessThanOrEqual(200);
  const safe = sanitizeText(raw);
  expect(safe.length, "sanitizeText 后必须 ≤200").toBeLessThanOrEqual(200);
  expect(safe, "原始错误已 ≤200，sanitizeText 不得截断/改写任何改法").toBe(raw);
  expect(safe.endsWith("…"), "拒单不得以省略号截断结尾").toBe(false);
  expect(safe).toContain("整批未写入");
  expect(safe).toMatch(/改法：①/);
  for (const mark of FIX_MARKS) expect(safe, `必须完整保留改法${mark}`).toContain(mark);
  expect(safe).toMatch(/。$/);
  return safe;
}

describe("R117 S-02：R92 硬约束拒单 200 字预算兼容 32 字符合法长编号", () => {
  it("R117 S-02 纯顺序 32 字符长编号：raw 与 sanitizeText ≤200、改法①②③完整且保留目标/小项核心定位", async () => {
    const f = await fixture("r117-s02-order-");
    try {
      const smallId = longId("S小", "01");
      const targetId = longId("T大", "01");
      seedItems(f, [
        { id: smallId, title: "同一目录的小修复", size: "small", status: "pending", area: "core" },
        { id: targetId, title: "同一目录的大重构", size: "large", status: "pending", area: "core" },
      ]);
      const before = structuredClone(f.paseo.readDoc(MAIN)!);
      const writes = f.paseo.calls.setMetadata.length;
      const raw = await rawUpsertReject(f, [{ id: targetId, status: "in_progress" }]);
      const safe = expectCompleteFixes(raw);
      expect(safe).toContain("开工顺序");
      expect(safe).toContain(targetId);
      expect(safe).toContain(smallId);
      expect(safe).toContain("in_progress");
      expect(safe).toContain("暂不开工");
      expect(safe).toContain("userPriority:true");
      expect(f.paseo.calls.setMetadata.length).toBe(writes);
      expect(f.paseo.readDoc(MAIN)).toEqual(before);

      // 真实工具出口（errorResult → sanitizeText）逐字一致、不截断。
      const tool = await f.callUpsert(MAIN, [{ id: targetId, status: "in_progress" }]);
      expect(tool.isError).toBe(true);
      expect(tool.structuredContent.error).toBe(safe);
      expect(tool.structuredContent.error.length).toBeLessThanOrEqual(200);
    } finally {
      await f.dispose();
    }
  });

  it("R117 S-02 纯顺序多目标/多小项 32 字符长编号：折叠数量后仍保留首个目标与小项定位与三改法", async () => {
    const f = await fixture("r117-s02-order-many-");
    try {
      const smallA = longId("S小甲", "A1");
      const smallB = longId("S小乙", "B2");
      const targetA = longId("T大甲", "C3");
      const targetB = longId("T大乙", "D4");
      seedItems(f, [
        { id: smallA, title: "小项甲", size: "small", status: "pending", area: "core" },
        { id: smallB, title: "小项乙", size: "small", status: "pending", area: "core" },
        { id: targetA, title: "大项甲", size: "large", status: "pending", area: "core" },
        { id: targetB, title: "大项乙", size: "large", status: "pending", area: "core" },
      ]);
      const raw = await rawUpsertReject(f, [
        { id: targetA, status: "in_progress" },
        { id: targetB, status: "in_progress" },
      ]);
      const safe = expectCompleteFixes(raw);
      // 排序后首个目标/小项为「乙」系；积极折叠数量时仍保留首个可辨识前缀并注明等N项。
      expect(safe).toContain(targetB.slice(0, 8));
      expect(safe).toContain(smallB.slice(0, 8));
      expect(safe).toContain("等2项");
      expect(safe).toContain("userPriority:true");
    } finally {
      await f.dispose();
    }
  });

  it("R117 S-02 纯分批 32 字符长编号/长批名：raw 与 sanitizeText ≤200、三改法完整且保留首批名/首成员定位", async () => {
    const f = await fixture("r117-s02-batch-");
    try {
      const sA = longId("S批甲", "A1");
      const mA = longId("M批甲", "A2");
      const sB = longId("S批乙", "B1");
      const mB = longId("M批乙", "B2");
      const batchA = `批A-${"长".repeat(29)}`;
      const batchB = `批B-${"长".repeat(29)}`;
      expect(batchA.length).toBe(32);
      expect(batchB.length).toBe(32);
      seedItems(f, [
        { id: sA, title: "批甲小项", size: "small", status: "pending", area: "core", batch: batchA },
        { id: mA, title: "批甲中项", size: "medium", status: "pending", area: "core", batch: batchA },
        { id: sB, title: "批乙小项", size: "small", status: "pending", area: "core", batch: batchB },
        { id: mB, title: "批乙中项", size: "medium", status: "pending", area: "core", batch: batchB },
      ]);
      const before = structuredClone(f.paseo.readDoc(MAIN)!);
      const raw = await rawUpsertReject(f, [{ id: mA, size: "large" }, { id: mB, size: "large" }]);
      const safe = expectCompleteFixes(raw);
      expect(safe).toContain("分批");
      expect(safe).toContain("small+large");
      expect(safe).toContain("批A");
      expect(safe).toContain(sA);
      expect(safe).toContain("batch:\"\"");
      expect(safe).toContain("size");
      expect(safe).toContain("area");
      expect(safe).toMatch(/分次提交。$/);
      expect(f.paseo.readDoc(MAIN)).toEqual(before);
      const tool = await f.callUpsert(MAIN, [{ id: mA, size: "large" }, { id: mB, size: "large" }]);
      expect(tool.isError).toBe(true);
      expect(tool.structuredContent.error).toBe(safe);
    } finally {
      await f.dispose();
    }
  });

  it("R117 S-02 双规则（顺序+分批）32 字符长编号/长批名：raw 与 sanitizeText ≤200、三改法完整且保留目标/小项/首批首成员定位", async () => {
    const f = await fixture("r117-s02-both-");
    try {
      const smallA = longId("S小甲", "A1");
      const smallB = longId("S小乙", "B2");
      const targetA = longId("T大甲", "C3");
      const targetB = longId("T大乙", "D4");
      const batchA = `批A-${"长".repeat(29)}`;
      const batchB = `批B-${"长".repeat(29)}`;
      seedItems(f, [
        { id: smallA, title: "批甲小项", size: "small", status: "pending", area: "core", batch: batchA },
        { id: smallB, title: "批乙小项", size: "small", status: "pending", area: "core", batch: batchB },
        { id: targetA, title: "批甲大项", size: "large", status: "pending", area: "core" },
        { id: targetB, title: "批乙大项", size: "large", status: "pending", area: "core" },
      ]);
      const before = structuredClone(f.paseo.readDoc(MAIN)!);
      const updates = [
        { id: targetA, status: "in_progress", batch: batchA },
        { id: targetB, status: "in_progress", batch: batchB },
      ];
      const raw = await rawUpsertReject(f, updates);
      const safe = expectCompleteFixes(raw);
      expect(safe).toContain("开工顺序");
      expect(safe).toContain("分批");
      expect(safe).toContain("small+large");
      expect(safe).toContain("userPriority:true");
      expect(safe).toContain("batch:\"\"");
      expect(safe).toContain("size/area");
      expect(safe).toContain("暂不开工");
      expect(safe).toContain("批A");
      // 三类核心定位（首个需开工目标、首个更小 pending、首批首成员）在预算内均可辨识。
      expect(safe).toContain(targetB.slice(0, 8));
      expect(safe).toContain(smallB.slice(0, 8));
      expect(safe).toContain("A1");
      expect(safe).toMatch(/分次提交。$/);
      expect(f.paseo.readDoc(MAIN)).toEqual(before);
      const tool = await f.callUpsert(MAIN, updates);
      expect(tool.isError).toBe(true);
      expect(tool.structuredContent.error).toBe(safe);
      expect(tool.structuredContent.error.length).toBeLessThanOrEqual(200);
    } finally {
      await f.dispose();
    }
  });

  it("R117 S-02 双规则 6 目标/6 批 32 字符极限长编号：仍 ≤200、三改法完整并保留折叠批数/项数", async () => {
    const f = await fixture("r117-s02-both-six-");
    try {
      const marks = ["A", "B", "C", "D", "E", "F"];
      const seeded: StoredSeed[] = [];
      for (let i = 0; i < 6; i += 1) {
        seeded.push({ id: longId(`S小${marks[i]}`, `${i}1`), title: `小项${i}`, size: "small", status: "pending", area: "core", batch: `批${marks[i]}-${"长".repeat(29)}` });
      }
      for (let i = 0; i < 6; i += 1) {
        seeded.push({ id: longId(`T大${marks[i]}`, `${i}2`), title: `大项${i}`, size: "large", status: "pending", area: "core" });
      }
      seedItems(f, seeded);
      const updates = Array.from({ length: 6 }, (_, i) => ({
        id: seeded[6 + i]!.id, status: "in_progress", batch: `批${marks[i]}-${"长".repeat(29)}`,
      }));
      const raw = await rawUpsertReject(f, updates);
      const safe = expectCompleteFixes(raw);
      expect(safe).toContain("开工顺序");
      expect(safe).toContain("分批");
      expect(safe).toContain("small+large");
      expect(safe).toContain("userPriority:true");
      expect(safe).toContain("batch:\"\"");
      expect(safe).toContain("size/area");
      expect(safe).toMatch(/等6批/);
      const tool = await f.callUpsert(MAIN, updates);
      expect(tool.isError).toBe(true);
      expect(tool.structuredContent.error).toBe(safe);
      expect(tool.structuredContent.error.length).toBeLessThanOrEqual(200);
    } finally {
      await f.dispose();
    }
  });
});
