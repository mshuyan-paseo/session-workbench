import { afterEach, describe, expect, it, vi } from "vitest";
import * as requirementWake from "../../shared/requirement-wake";
import { cleanupFixtureRoots, fixture } from "./helpers";

/**
 * 派单 240-B-r3（复审 1 必修 + 3 修复引入 + 1 建议）：
 * 1) 多批/双规则极限拒单错误整段 200 字预算；2) 真实 v0.5.9 旧指纹字节升级识别迁移；
 * 3) 并发 TOCTOU 写事务内实时探查；4) 未归属仅稳定身份参与语义指纹（用例在 r91-r92-r2.test.ts 同步更新）。
 * 旧基线 558ec45：本文件新增用例先红，修复后全绿。
 */

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupFixtureRoots();
});

const uid = (n: number): string => `${n.toString(16).padStart(8, "0")}-aaaa-4bbb-8ccc-${n.toString(16).padStart(12, "0")}`;
const U1 = uid(1);
const S1 = uid(2);
const MAIN = "agent-a";
const fixCount = (text: string): number => ["①", "②", "③", "④", "⑤"].filter(mark => text.includes(mark)).length;
const BATCH_MARKS = ["A", "B", "C", "D", "E", "F"];
const longBatchName = (index: number): string => `批${BATCH_MARKS[index]}-${"长".repeat(76)}`;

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

function installLocalTree(f: Fixture, childrenByParent: Record<string, Array<{ id: string; status: string }>>) {
  const queriedParents: string[] = [];
  const api = f.paseo.api as any;
  api.agents.list = async (options: any = {}) => {
    const parent = String(options?.filter?.labels?.["paseo.parent-agent-id"]);
    queriedParents.push(parent);
    const rows = childrenByParent[parent] ?? [];
    return {
      entries: rows.map(row => ({ agent: { id: row.id, status: row.status, labels: { "paseo.parent-agent-id": parent } } })),
      pageInfo: { hasMore: false },
    };
  };
  return { get calls() { return queriedParents.length; }, queriedParents };
}

// ---------------------------------------------------------------------------
// 1. 多批同时新冲突：纯分批 2/3/6 批与双规则 2 批、6 目标/6 批极限真实工具路径
// ---------------------------------------------------------------------------

describe("r3-1 多批新冲突拒单错误整段 200 字预算：锁死尾部三改法与首批/首目标关键标识", () => {
  const verifyPureBatch = async (batchCount: number) => {
    const f = await fixture(`r3-1-pure-${batchCount}-`);
    try {
      const seeded: StoredSeed[] = [];
      for (let i = 0; i < batchCount; i += 1) {
        const batch = longBatchName(i);
        seeded.push({ id: `R${i * 2 + 1}`, title: `批${i}小项`, size: "small", area: "core", batch });
        seeded.push({ id: `R${i * 2 + 2}`, title: `批${i}中项`, size: "medium", area: "core", batch });
      }
      seedItems(f, seeded);
      const before = structuredClone(f.paseo.readDoc(MAIN)!);
      const rejected = await f.callUpsert(MAIN, seeded.filter(item => item.size === "medium").map(item => ({ id: item.id, size: "large" })));
      expect(rejected.isError).toBe(true);
      const error: string = rejected.structuredContent.error;
      expect(error.length).toBeLessThanOrEqual(200);
      expect(error.endsWith("…")).toBe(false);
      expect(error).toContain("整批未写入");
      expect(error).toContain("分批");
      expect(error).toContain("small+large");
      expect(error).toContain("批A");
      expect(error).toContain("R1");
      expect(fixCount(error)).toBe(3);
      expect(error).toMatch(/分次提交。$/);
      if (batchCount <= 3) {
        for (let i = 0; i < batchCount; i += 1) expect(error, `应保留第 ${i + 1} 批标识`).toContain(`批${BATCH_MARKS[i]}`);
      } else {
        expect(error).toContain(`等${batchCount}批`);
      }
      expect(f.paseo.readDoc(MAIN)).toEqual(before);
    } finally { await f.dispose(); }
  };
  it("纯分批 2 批同时新形成混批：真实 agent-tools 经 sanitizeText 仍 ≤200、不截断改法、保留涉事批名/编号", async () => { await verifyPureBatch(2); });
  it("纯分批 3 批同时新形成混批：真实 agent-tools 经 sanitizeText 仍 ≤200、不截断改法、保留涉事批名/编号", async () => { await verifyPureBatch(3); });
  it("纯分批 6 批同时新形成混批：真实 agent-tools 经 sanitizeText 仍 ≤200、不截断改法、保留涉事批名/编号", async () => { await verifyPureBatch(6); });

  const verifyBoth = async (count: number) => {
    const f = await fixture(`r3-1-both-${count}-`);
    try {
      const seeded: StoredSeed[] = [];
      for (let i = 0; i < count; i += 1) {
        seeded.push({ id: `R${i + 1}`, title: `小项${i + 1}`, size: "small", area: "core", batch: longBatchName(i) });
      }
      for (let i = 0; i < count; i += 1) {
        seeded.push({ id: `R${count + i + 1}`, title: `大项${i + 1}`, size: "large", area: "core" });
      }
      seedItems(f, seeded);
      const before = structuredClone(f.paseo.readDoc(MAIN)!);
      const updates = Array.from({ length: count }, (_, i) => ({
        id: `R${count + i + 1}`, status: "in_progress", batch: longBatchName(i),
      }));
      const rejected = await f.callUpsert(MAIN, updates);
      expect(rejected.isError).toBe(true);
      const error: string = rejected.structuredContent.error;
      expect(error.length).toBeLessThanOrEqual(200);
      expect(error.endsWith("…")).toBe(false);
      expect(error).toContain("整批未写入");
      expect(error).toContain("开工顺序");
      expect(error).toContain("分批");
      expect(error).toContain("批A");
      expect(error).toContain(`R${count + 1}`);
      expect(error).toContain("R1");
      expect(error).toContain(`等${count}批`);
      if (count === 6) {
        expect(error).toContain("等6项");
      } else {
        expect(error).toContain(`R${count + 2}`);
      }
      expect(error).toContain("small+large");
      expect(error).toContain("userPriority:true");
      expect(error).toContain("batch:\"\"");
      expect(error).toContain("size/area");
      expect(fixCount(error)).toBe(3);
      expect(error).toMatch(/分次提交。$/);
      expect(f.paseo.readDoc(MAIN)).toEqual(before);
    } finally { await f.dispose(); }
  };
  it("双规则叠加：2 个目标与同数批次同时违反顺序与分批（长批名）：真实工具错误 ≤200、不丢目标/首批标识且三改法完整", async () => { await verifyBoth(2); });
  it("双规则叠加：6 个目标与同数批次同时违反顺序与分批（长批名）：真实工具错误 ≤200、不丢目标/首批标识且三改法完整", async () => { await verifyBoth(6); });
});

// ---------------------------------------------------------------------------
// 2. 真实 v0.5.9 v1 旧指纹字节：同组事实识别、静默迁移 v2、同回合静默/T2 才第 2 次
// ---------------------------------------------------------------------------

function item(id: string, over: Record<string, unknown> = {}): any {
  return { id, title: `需求 ${id}`, status: "pending", effectiveBlockedBy: [], revision: 1, ...over };
}

function legacyFacts(over: Record<string, unknown> = {}): any {
  return {
    goal: { visible: true, paused: false, stopped: false, lastTurnOutcome: "completed" },
    main: { settled: true },
    turn: { endedNormally: true, handledRequirementIds: [], turnId: "T1" },
    user: { justMessaged: false },
    requirements: [item("R83", { title: "需求守卫", status: "in_progress", revision: 2 })],
    children: [{ hostId: "self", agentId: S1, status: "idle", labels: { requirement: "R83" } }],
    observation: { directoryOk: true, localComplete: true, remotes: [] },
    previous: { remindedFingerprint: null },
    quietGuard: { since: 0, now: 300_000, idleThresholdMs: 300_000 },
    ...over,
  };
}

describe("r3-2 v0.5.9 真实 v1 指纹保留并识别为同一组已提醒事实", () => {
  it("旧版公式导出：sha256('R83:in_progress:2').slice(0,16) 精确等于真实旧字节 980148b9fb7e728e；v2 与 v1 明确不同", () => {
    const legacyFn = (requirementWake as any).fingerprintEmptyFactsV1;
    expect(typeof legacyFn).toBe("function");
    expect(legacyFn([{ id: "R83", status: "in_progress", revision: 2 }])).toBe("980148b9fb7e728e");
    expect(legacyFn([{ id: "R2", status: "pending", revision: 1 }, { id: "R10", status: "pending", revision: 1 }]))
      .toBe(legacyFn([{ id: "R10", status: "pending", revision: 1 }, { id: "R2", status: "pending", revision: 1 }]));
    expect(legacyFn([])).toBeNull();
    const current = requirementWake.judgeRequirementWake(legacyFacts());
    expect(current.action).toBe("remind");
    expect(current.fingerprint).not.toBe("980148b9fb7e728e");
  });

  it("纯函数：旧字节命中当前空着事实的 v1 指纹 → 同回合 T1 静默并输出 v2 迁移指纹/保留计数1；明确新回合 T2 才第 2 次", () => {
    const current = requirementWake.judgeRequirementWake(legacyFacts());
    const v2 = current.fingerprint!;
    const oldState = { remindedFingerprint: "980148b9fb7e728e", remindedCount: 1, remindedTurnId: "T1" };
    const sameTurn = requirementWake.judgeRequirementWake(legacyFacts({ previous: oldState }));
    expect(sameTurn.action).toBe("silent");
    expect(sameTurn.reason).toBe("dedup_same_facts");
    expect(sameTurn.nextRememberedFingerprint).toBe(v2);
    expect(sameTurn.nextRemindedCount).toBe(1);
    const newTurn = requirementWake.judgeRequirementWake(legacyFacts({
      turn: { endedNormally: true, handledRequirementIds: [], turnId: "T2" },
      previous: oldState,
    }));
    expect(newTurn.action).toBe("remind");
    expect(newTurn.fingerprint).toBe(v2);
    expect(newTurn.nextRememberedFingerprint).toBe(v2);
    expect(newTurn.nextRemindedCount).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 3. 并发 TOCTOU：B 先落盘带死 UUID 原因的较小 pending，A 的开工必须实时探查并拒绝
// ---------------------------------------------------------------------------

describe("r3-3 锁外探查 TOCTOU 根治：检查→探查→校验落盘同一 per-agent 串行流", () => {
  it("初态 R1 large pending；并发 A: R1→in_progress 与 B: 新建 R2 small pending 写「暂不开工：等<不存在UUID>」；B 先落盘则 A 必须探查并拒单，绝不双双成功", async () => {
    const f = await fixture("r3-3-toctou-");
    try {
      const seeded = await f.callUpsert(MAIN, [{ title: "大项先开工", size: "large", status: "pending" }]);
      expect(seeded.isError).toBeUndefined();
      // 后代树无任何子会话：U1 在完整覆盖下缺失 → expired；A 若实时探查则必拒。
      const tree = installLocalTree(f, { [MAIN]: [] });
      const bPromise = f.callUpsert(MAIN, [{ title: "并发写入的小项", size: "small", status: "pending", changeNote: `暂不开工：等 ${U1} 收尾` }]);
      const aPromise = f.callUpsert(MAIN, [{ id: "R1", status: "in_progress" }]);
      const [b, a] = await Promise.all([bPromise, aPromise]);
      expect(b.isError).toBeUndefined();
      expect(b.structuredContent.createdIds).toEqual(["R2"]);
      expect(tree.calls).toBeGreaterThan(0);
      expect(a.isError).toBe(true);
      const error: string = a.structuredContent.error;
      expect(error).toContain("R1");
      expect(error).toContain("R2");
      expect(error).toContain("已结束");
      const doc = f.paseo.readDoc(MAIN)!;
      expect(doc.items).toHaveLength(2);
      expect(doc.items[0]).toMatchObject({ id: "R1", status: "pending", size: "large" });
      expect(doc.items[1]).toMatchObject({ id: "R2", status: "pending", size: "small" });
      expect(doc.items[1]!.latestNote).toContain(U1);
    } finally { await f.dispose(); }
  });
});
