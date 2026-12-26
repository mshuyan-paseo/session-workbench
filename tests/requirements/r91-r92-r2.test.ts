import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseDeferReason,
  judgeRequirementWake,
  fingerprintEmptyFacts,
  type RequirementWakeChildFact,
  type RequirementWakeFacts,
  type RequirementWakeItemFact,
  type RequirementWakeObservation,
} from "../../shared/requirement-wake";
import { cleanupFixtureRoots, fixture } from "./helpers";

/**
 * 派单 240-B-r2（独立审查 240-B2 七项必修 + 一项修复引入 + 两项建议的集中返工回归）。
 * 旧代码基线 ad3e515：本文件所有断言均应按最终统一方案失败，修复后全绿。
 */

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupFixtureRoots();
});

const uid = (n: number): string => `${n.toString(16).padStart(8, "0")}-aaaa-4bbb-8ccc-${n.toString(16).padStart(12, "0")}`;
const U1 = uid(1);
const U2 = uid(2);
const U3 = uid(3);
const MAIN = "agent-a";

const fixMethodCount = (text: string): number => ["①", "②", "③", "④", "⑤"].filter(mark => text.includes(mark)).length;

type Fixture = Awaited<ReturnType<typeof fixture>>;

interface TreeAgent {
  id: string;
  status: string;
  labels?: Record<string, string>;
  title?: string;
  name?: string;
}

/** 给 fixture 的假 PaseoApi 安装按 parent 标签路由的本机后代树；记录 list 调用次数与查询过的 parent。 */
function installLocalTree(f: Fixture, childrenByParent: Record<string, TreeAgent[]>) {
  const queriedParents: string[] = [];
  const api = f.paseo.api as any;
  api.agents.list = async (options: any = {}) => {
    const parent = options?.filter?.labels?.["paseo.parent-agent-id"];
    queriedParents.push(String(parent));
    const rows = childrenByParent[String(parent)] ?? [];
    return {
      entries: rows.map(row => ({
        agent: {
          id: row.id,
          status: row.status,
          labels: { ...(row.labels ?? {}), "paseo.parent-agent-id": String(parent) },
          ...(row.title !== undefined ? { title: row.title } : {}),
          ...(row.name !== undefined ? { name: row.name } : {}),
        },
      })),
      pageInfo: { hasMore: false },
    };
  };
  return {
    get calls() { return queriedParents.length; },
    queriedParents,
  };
}

/** 给 fixture 安装一个有离线启用主机的 hosts 目录（使后代探查覆盖不完整）。 */
function installOfflineRemote(f: Fixture) {
  const api = f.paseo.api as any;
  api.hosts = {
    async list() {
      return {
        self: { serverId: "srv_self" },
        hosts: [{ serverId: "srv_offline", label: "离线主机", status: "offline", connectedAt: null, enabled: true }],
      };
    },
  };
}

// ---------------------------------------------------------------------------
// 1. 过期「暂不开工」原因不得豁免顺序硬约束（与守卫 evaluateReason 同一权威）
// ---------------------------------------------------------------------------

describe("r2-1 顺序硬约束复用共享原因有效性判定 + 按需实时后代探查", () => {
  async function seedDeferredPair(f: Fixture, deferNote: string) {
    const seeded = await f.callUpsert(MAIN, [
      { title: "小修复", size: "small", status: "pending", remaining: "待小项", changeNote: deferNote },
      { title: "大重构", size: "large", status: "pending", remaining: "待大项" },
    ]);
    expect(seeded.isError).toBeUndefined();
    expect(seeded.structuredContent.createdIds).toEqual(["R1", "R2"]);
  }

  it("引用会话已观测为非运行（idle）+ 覆盖完整 → 原因失效，拒绝大项开工并说明引用会话已结束", async () => {
    const f = await fixture("r2-1-expired-idle-");
    try {
      await seedDeferredPair(f, `暂不开工：等会话 ${U1} 完成联调`);
      const tree = installLocalTree(f, { [MAIN]: [{ id: U1, status: "idle" }] });
      const rejected = await f.callUpsert(MAIN, [{ id: "R2", status: "in_progress" }]);
      expect(tree.calls).toBeGreaterThan(0);
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent.error).toContain("R2");
      expect(rejected.structuredContent.error).toContain("R1");
      expect(rejected.structuredContent.error).toContain("已结束");
      expect(f.paseo.readDoc(MAIN)!.items[1]!.status).toBe("pending");
    } finally { await f.dispose(); }
  });

  it("引用会话在完整探查中缺失 → 视为已结束，拒绝开工", async () => {
    const f = await fixture("r2-1-expired-missing-");
    try {
      await seedDeferredPair(f, `暂不开工：等 ${U2} 完成`);
      const tree = installLocalTree(f, { [MAIN]: [] });
      const rejected = await f.callUpsert(MAIN, [{ id: "R2", status: "in_progress" }]);
      expect(tree.calls).toBeGreaterThan(0);
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent.error).toContain("R1");
      expect(rejected.structuredContent.error).toContain("已结束");
      expect(f.paseo.readDoc(MAIN)!.items[1]!.status).toBe("pending");
    } finally { await f.dispose(); }
  });

  it("覆盖不完整但已观测到引用会话非运行 → 仍判 expired 并拒绝开工", async () => {
    const f = await fixture("r2-1-expired-incomplete-observed-");
    try {
      await seedDeferredPair(f, `暂不开工：等 ${U1} 结束`);
      installOfflineRemote(f);
      const tree = installLocalTree(f, { [MAIN]: [{ id: U1, status: "closed" }] });
      const rejected = await f.callUpsert(MAIN, [{ id: "R2", status: "in_progress" }]);
      expect(tree.calls).toBeGreaterThan(0);
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent.error).toContain("已结束");
      expect(f.paseo.readDoc(MAIN)!.items[1]!.status).toBe("pending");
    } finally { await f.dispose(); }
  });

  it("覆盖不完整且引用会话未观测到结束 → 与守卫 unresolved 对齐：不判失效、不误拒（探查仍已按需执行）", async () => {
    const f = await fixture("r2-1-unresolved-incomplete-");
    try {
      await seedDeferredPair(f, `暂不开工：等 ${U3} 结束`);
      installOfflineRemote(f);
      const tree = installLocalTree(f, { [MAIN]: [] });
      const allowed = await f.callUpsert(MAIN, [{ id: "R2", status: "in_progress" }]);
      expect(tree.calls).toBeGreaterThan(0);
      expect(allowed.isError).toBeUndefined();
      expect(f.paseo.readDoc(MAIN)!.items[1]!.status).toBe("in_progress");
    } finally { await f.dispose(); }
  });

  it("引用会话仍 active（running/initializing）→ 原因有效，探查后放行", async () => {
    const f = await fixture("r2-1-active-valid-");
    try {
      await seedDeferredPair(f, `暂不开工：等 ${U1} 与 ${U2} 收尾`);
      const tree = installLocalTree(f, {
        [MAIN]: [{ id: U1, status: "running" }, { id: U2, status: "initializing" }],
      });
      const allowed = await f.callUpsert(MAIN, [{ id: "R2", status: "in_progress" }]);
      expect(tree.calls).toBeGreaterThan(0);
      expect(allowed.isError).toBeUndefined();
      expect(f.paseo.readDoc(MAIN)!.items[1]!.status).toBe("in_progress");
    } finally { await f.dispose(); }
  });

  it("无会话 UUID 引用的「暂不开工：」原因平时零探查 RPC，仍按原规则豁免", async () => {
    const f = await fixture("r2-1-no-probe-plain-");
    try {
      await seedDeferredPair(f, "暂不开工：等用户确认视觉稿");
      const tree = installLocalTree(f, { [MAIN]: [{ id: U1, status: "idle" }] });
      const allowed = await f.callUpsert(MAIN, [{ id: "R2", status: "in_progress" }]);
      expect(allowed.isError).toBeUndefined();
      expect(tree.calls).toBe(0);
      expect(f.paseo.readDoc(MAIN)!.items[1]!.status).toBe("in_progress");
    } finally { await f.dispose(); }
  });

  it("原因含 UUID 但不属于待校验的更小 pending（例如目标自身或无关更新）不触发探查", async () => {
    const f = await fixture("r2-1-no-need-no-probe-");
    try {
      await seedDeferredPair(f, `暂不开工：等 ${U1}`);
      const tree = installLocalTree(f, { [MAIN]: [{ id: U1, status: "idle" }] });
      const progressed = await f.callUpsert(MAIN, [{ id: "R1", remaining: "补充进展但不改原因" }]);
      expect(progressed.isError).toBeUndefined();
      expect(tree.calls).toBe(0);
    } finally { await f.dispose(); }
  });
});

// ---------------------------------------------------------------------------
// 2. 同批自动注记置前时仍识别显式「暂不开工：」；截断优先保全原因/UUID
// ---------------------------------------------------------------------------

describe("r2-2 parseDeferReason 识别自动注记分隔符后的原因 + combineAutoNote 保全关键原因", () => {
  it("唯一权威解析：开头前缀与「本次说明：暂不开工：」均可解析，提取其后全部 UUID；多段自动注记取最后的有效原因", () => {
    const direct = parseDeferReason(`暂不开工：等 ${U1} 与 ${U2}`);
    expect(direct?.sessionIds).toEqual([U1, U2]);
    const combined = parseDeferReason(`依赖已解除：R1（已完成）已关闭，已自动移除 blockedBy。现在可以开工。 本次说明：暂不开工：等会话 ${U1} 收尾`);
    expect(combined).not.toBeNull();
    expect(combined?.reason).toBe(`等会话 ${U1} 收尾`);
    expect(combined?.sessionIds).toEqual([U1]);
    const combinedAscii = parseDeferReason(`依赖改指：R1已并入R2，等待改指R2。 本次说明：暂不开工: 等 ${U3}`);
    expect(combinedAscii?.sessionIds).toEqual([U3]);
    const chained = parseDeferReason(`依赖部分解除：R4（已完成）已关闭…… 本次说明：依赖改指：R1已并入R2，等待改指R2。 本次说明：暂不开工：等 ${U1}、${U2} 完成`);
    expect(chained).not.toBeNull();
    expect(chained?.sessionIds).toEqual([U1, U2]);
    // 非原因文本、自动注记后不是暂不开工前缀仍返回 null。
    expect(parseDeferReason("依赖已解除：R1已关闭。 本次说明：等用户拍板")).toBeNull();
    expect(parseDeferReason("本次说明：暂不开工：   ")).toBeNull();
  });

  it("同批解阻：R1→done 自动移除 R2 的 blockedBy，同时 R2 写「暂不开工：…」且大项 R3→in_progress → 放行；守卫判定 deferred", async () => {
    const f = await fixture("r2-2-unblock-defer-");
    try {
      const seeded = await f.callUpsert(MAIN, [
        { title: "被等前置", size: "small", status: "pending" },
        { title: "等待小项", size: "small", status: "pending", blockedBy: [{ id: "R1", evidence: "改同一处代码：shared/a.ts" }] },
        { title: "大重构", size: "large", status: "pending" },
      ]);
      expect(seeded.isError).toBeUndefined();
      const allowed = await f.callUpsert(MAIN, [
        { id: "R1", status: "done", changeNote: "实测完成" },
        { id: "R2", changeNote: "暂不开工：等用户确认视觉稿" },
        { id: "R3", status: "in_progress" },
      ]);
      expect(allowed.isError).toBeUndefined();
      const waiter = f.paseo.readDoc(MAIN)!.items[1]!;
      expect(waiter.status).toBe("pending");
      expect(waiter.blockedBy).toBeUndefined();
      expect(waiter.latestNote).toContain("依赖已解除：");
      expect(waiter.latestNote).toContain("本次说明：暂不开工：等用户确认视觉稿");
      const parsed = parseDeferReason(waiter.latestNote);
      expect(parsed?.reason).toBe("等用户确认视觉稿");
      expect(parsed?.sessionIds).toEqual([]);
      // 守卫用同一解析函数：有效无引用原因 → deferred（不算空着）。
      const verdict = judgeRequirementWake(wakeFacts({
        requirements: [wakeItem("R2", { status: "pending", latestNote: waiter.latestNote })],
      })).verdicts.find(entry => entry.id === "R2");
      expect(verdict?.state).toBe("deferred");
      expect(f.paseo.readDoc(MAIN)!.items[2]!.status).toBe("in_progress");
    } finally { await f.dispose(); }
  });

  it("改指场景：R1 并入 R2 让等待项 blockedBy 自动改指，同时显式写「暂不开工：…」→ 放行且自动注记后仍可解析", async () => {
    const f = await fixture("r2-2-redirect-defer-");
    try {
      const seeded = await f.callUpsert(MAIN, [
        { title: "源需求", size: "small", status: "pending" },
        { title: "目标需求", detail: "旧正文", size: "medium", status: "pending" },
        { title: "等待项", size: "small", status: "pending", blockedBy: [{ id: "R1", evidence: "改同一处代码：server/a.ts" }] },
      ]);
      expect(seeded.isError).toBeUndefined();
      const allowed = await f.callUpsert(MAIN, [
        { id: "R1", mergedInto: "R2" },
        { id: "R2", detail: "合并后的完整正文" },
        { id: "R3", changeNote: "暂不开工：等用户拍板后继续" },
      ]);
      expect(allowed.isError).toBeUndefined();
      const waiter = f.paseo.readDoc(MAIN)!.items[2]!;
      expect(waiter.blockedBy?.map(entry => entry.id)).toEqual(["R2"]);
      expect(waiter.latestNote).toContain("依赖改指：");
      expect(waiter.latestNote).toContain("本次说明：暂不开工：等用户拍板后继续");
      const parsed = parseDeferReason(waiter.latestNote);
      expect(parsed?.reason).toBe("等用户拍板后继续");
      expect(f.paseo.readDoc(MAIN)!.items[0]).toMatchObject({ status: "cancelled", mergedInto: "R2" });
    } finally { await f.dispose(); }
  });

  it("自动注记 + 接近 300 字的显式原因且 UUID 在尾部：优先保全「本次说明：暂不开工：…」完整原因与 UUID，不被截断丢失", async () => {
    const f = await fixture("r2-2-long-defer-keep-uuid-");
    try {
      const seeded = await f.callUpsert(MAIN, [
        { title: "被等前置", size: "small", status: "pending" },
        { title: "等待小项", size: "small", status: "pending", blockedBy: [{ id: "R1", evidence: "改同一处代码：shared/a.ts" }] },
        { title: "大重构", size: "large", status: "pending" },
      ]);
      expect(seeded.isError).toBeUndefined();
      const explicit = `暂不开工：${"等用户确认细节".repeat(35)} 会话 ${U1}`;
      expect(explicit.length).toBeGreaterThan(250);
      expect(explicit.length).toBeLessThanOrEqual(300);
      installLocalTree(f, { [MAIN]: [{ id: U1, status: "running" }] });
      const allowed = await f.callUpsert(MAIN, [
        { id: "R1", status: "done", changeNote: "完成" },
        { id: "R2", changeNote: explicit },
        { id: "R3", status: "in_progress" },
      ]);
      expect(allowed.isError).toBeUndefined();
      const note = f.paseo.readDoc(MAIN)!.items[1]!.latestNote!;
      expect(note.length).toBeLessThanOrEqual(300);
      expect(note).toContain("本次说明：");
      expect(note.endsWith(`会话 ${U1}`)).toBe(true);
      const parsed = parseDeferReason(note);
      expect(parsed).not.toBeNull();
      expect(parsed?.sessionIds).toEqual([U1]);
      expect(parsed?.reason).toContain(`会话 ${U1}`);
    } finally { await f.dispose(); }
  });
});

// ---------------------------------------------------------------------------
// 3 & 4. R92.2 按 mixedSize / crossArea 两维分别比较 before/after，不再豁免新引入维度
// ---------------------------------------------------------------------------

const stored = (id: string, patch: Record<string, unknown> = {}) => ({
  id, title: `需求 ${id}`, detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1, ...patch,
});
const docOf = (items: unknown[]) => ({ version: 1 as const, agentId: MAIN, nextSeq: 9, archivedAt: null, updatedAt: 1, items: items as any });

describe("r2-3/4 R92.2 混批硬约束两维独立比较（任何途径新形成某维冲突即拒绝，只豁免既有维度）", () => {
  it("size 变大：干净批次里仅把 medium 改为 large 形成 small+large → 拒绝并零落盘", async () => {
    const f = await fixture("r2-4-size-grow-");
    try {
      expect((await f.callUpsert(MAIN, [
        { title: "小项", size: "small", status: "pending", area: "core", batch: "v1" },
        { title: "中项", size: "medium", status: "pending", area: "core", batch: "v1" },
      ])).isError).toBeUndefined();
      const before = structuredClone(f.paseo.readDoc(MAIN)!);
      const rejected = await f.callUpsert(MAIN, [{ id: "R2", size: "large", remaining: "越做越大" }]);
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent.error).toContain("small+large");
      expect(rejected.structuredContent.error).toContain("v1");
      expect(f.paseo.readDoc(MAIN)).toEqual(before);
    } finally { await f.dispose(); }
  });

  it("重开 done / cancelled 到干净批次形成 small+large → 拒绝并零落盘", async () => {
    for (const closedStatus of ["done", "cancelled"] as const) {
      const f = await fixture(`r2-4-reopen-${closedStatus}-`);
      try {
        const seeded = await f.callUpsert(MAIN, [
          { title: "批内小项", size: "small", status: "pending", area: "core", batch: "v1" },
          { title: "历史大项", size: "large", status: closedStatus, area: "core", batch: "v1", doneWhen: "历史判据" },
        ]);
        expect(seeded.isError).toBeUndefined();
        const before = structuredClone(f.paseo.readDoc(MAIN)!);
        const rejected = await f.callUpsert(MAIN, [{ id: "R2", status: "pending" }]);
        expect(rejected.isError, closedStatus).toBe(true);
        expect(rejected.structuredContent.error).toContain("small+large");
        expect(rejected.structuredContent.error).toContain("v1");
        expect(f.paseo.readDoc(MAIN)).toEqual(before);
        expect(f.paseo.readDoc(MAIN)!.items[1]!.status).toBe(closedStatus);
      } finally { await f.dispose(); }
    }
  });

  it("拆回 mergedInto：被并入的大项恢复为 pending 加入干净批次形成 small+large → 拒绝，仍保持已并入", async () => {
    const f = await fixture("r2-4-restore-merged-");
    try {
      f.paseo.seedDoc(MAIN, docOf([
        stored("R1", { title: "批内小项", size: "small", area: "core", batch: "v1", status: "pending" }),
        stored("R2", { title: "已并入大项", size: "large", area: "core", batch: "v1", status: "cancelled", mergedInto: "R1", mergedFromStatus: "pending" }),
      ]));
      const before = structuredClone(f.paseo.readDoc(MAIN)!);
      const rejected = await f.callUpsert(MAIN, [{ id: "R2", mergedInto: "" }]);
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent.error).toContain("small+large");
      expect(f.paseo.readDoc(MAIN)).toEqual(before);
      expect(f.paseo.readDoc(MAIN)!.items[1]).toMatchObject({ status: "cancelled", mergedInto: "R1" });
    } finally { await f.dispose(); }
  });

  it("此前仅跨 area（size 接近）：本次仅改 size 新引入 small+large → 拒绝（只豁免既有 crossArea，不豁免 mixedSize）", async () => {
    const f = await fixture("r2-4-old-cross-new-size-");
    try {
      f.paseo.seedDoc(MAIN, docOf([
        stored("R1", { title: "小项", size: "small", area: "core", batch: "v1" }),
        stored("R2", { title: "中项", size: "medium", area: "other", batch: "v1" }),
      ]));
      const before = structuredClone(f.paseo.readDoc(MAIN)!);
      const rejected = await f.callUpsert(MAIN, [{ id: "R2", size: "large" }]);
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent.error).toContain("small+large");
      expect(f.paseo.readDoc(MAIN)).toEqual(before);
    } finally { await f.dispose(); }
  });

  it("此前仅大小悬殊（同 area）：本次仅改 area 新引入跨 area → 拒绝（只豁免既有 mixedSize，不豁免 crossArea）", async () => {
    const f = await fixture("r2-4-old-size-new-cross-");
    try {
      f.paseo.seedDoc(MAIN, docOf([
        stored("R1", { title: "小项", size: "small", area: "core", batch: "v1" }),
        stored("R2", { title: "大项", size: "large", area: "core", batch: "v1" }),
      ]));
      const before = structuredClone(f.paseo.readDoc(MAIN)!);
      const rejected = await f.callUpsert(MAIN, [{ id: "R2", area: "other" }]);
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent.error).toContain("跨 area");
      expect(f.paseo.readDoc(MAIN)).toEqual(before);
    } finally { await f.dispose(); }
  });

  it("此前已同时存在两个维度冲突：不再新引入维度时仍放行并保留原提醒（两维各自既有才豁免）", async () => {
    const f = await fixture("r2-4-both-preexisting-");
    try {
      f.paseo.seedDoc(MAIN, docOf([
        stored("R1", { title: "小项", size: "small", area: "core", batch: "v1" }),
        stored("R2", { title: "大项", size: "large", area: "other", batch: "v1" }),
      ]));
      const updated = await f.callUpsert(MAIN, [{ id: "R1", remaining: "只更新进展" }]);
      expect(updated.isError).toBeUndefined();
      expect(updated.structuredContent.nudges.some((text: string) => text.startsWith("分批提醒：") && text.includes("v1"))).toBe(true);
      // 既有两维冲突下，撤掉 size 冲突但仍保留 crossArea：不是新引入维度 → 放行。
      const changed = await f.callUpsert(MAIN, [{ id: "R2", size: "medium" }]);
      expect(changed.isError).toBeUndefined();
      // 再改回 large：mixedSize 调用前已不存在（当前仅 crossArea）→ 新引入 mixedSize → 拒绝。
      const reintroduced = await f.callUpsert(MAIN, [{ id: "R2", size: "large" }]);
      expect(reintroduced.isError).toBe(true);
      expect(reintroduced.structuredContent.error).toContain("small+large");
      expect(f.paseo.readDoc(MAIN)!.items[1]!.size).toBe("medium");
    } finally { await f.dispose(); }
  });
});

// ---------------------------------------------------------------------------
// 5. 硬约束拒单错误紧凑格式化：极限输入下仍在 200 字内且不截断编号要点/三种改法
// ---------------------------------------------------------------------------

describe("r2-5 硬约束拒单专用紧凑格式化（真实 agent-tools/sanitizeText 路径）", () => {
  it("2 目标 + 3 小项：顺序错误完整保留折叠编号与三种改法，不被 200 字截断", async () => {
    const f = await fixture("r2-5-order-limit-");
    try {
      expect((await f.callUpsert(MAIN, [
        { title: "小项一", size: "small", status: "pending" },
        { title: "小项二", size: "small", status: "pending" },
        { title: "小项三", size: "small", status: "pending" },
        { title: "大项一", size: "large", status: "pending" },
        { title: "大项二", size: "large", status: "pending" },
      ])).isError).toBeUndefined();
      const rejected = await f.callUpsert(MAIN, [
        { id: "R4", status: "in_progress" },
        { id: "R5", status: "in_progress" },
      ]);
      expect(rejected.isError).toBe(true);
      const error: string = rejected.structuredContent.error;
      expect(error.length).toBeLessThanOrEqual(200);
      expect(error.endsWith("…")).toBe(false);
      expect(error).toContain("R4");
      expect(error).toContain("R5");
      expect(error).toContain("等3项");
      expect(error).toContain("一并改为 in_progress");
      expect(error).toContain("changeNote");
      expect(error).toContain("userPriority:true");
      expect(error).toContain("userPriorityReason");
      expect(fixMethodCount(error)).toBe(3);
      expect(error).toMatch(/userPriorityReason。$/);
      expect(f.paseo.readDoc(MAIN)!.items.slice(3).map(item => item.status)).toEqual(["pending", "pending"]);
    } finally { await f.dispose(); }
  });

  it("80 字长批次名 + 4 成员：分批错误折叠长名/成员但仍点名冲突批次与三种完整改法", async () => {
    const f = await fixture("r2-5-batch-limit-");
    try {
      const longBatch = "批".repeat(80);
      expect((await f.callUpsert(MAIN, [
        { title: "批内小一", size: "small", status: "pending", area: "core", batch: longBatch },
        { title: "批内小二", size: "small", status: "pending", area: "core", batch: longBatch },
        { title: "批外大一", size: "large", status: "pending", area: "other" },
        { title: "批外大二", size: "large", status: "pending", area: "third" },
      ])).isError).toBeUndefined();
      const before = structuredClone(f.paseo.readDoc(MAIN)!);
      const rejected = await f.callUpsert(MAIN, [
        { id: "R3", batch: longBatch },
        { id: "R4", batch: longBatch },
      ]);
      expect(rejected.isError).toBe(true);
      const error: string = rejected.structuredContent.error;
      expect(error.length).toBeLessThanOrEqual(200);
      expect(error.endsWith("…")).toBe(false);
      expect(error).toContain(`「${"批".repeat(10)}…」`);
      expect(error).toContain("等4项");
      expect(error).toContain("small+large");
      expect(error).toContain("跨 area");
      expect(error).toContain("size与area");
      expect(fixMethodCount(error)).toBe(3);
      expect(error).toMatch(/分次提交。$/);
      expect(f.paseo.readDoc(MAIN)).toEqual(before);
    } finally { await f.dispose(); }
  });

  it("极限双规则同时违规：2 目标 + 3 小项 + 80 字长批次名 + 4 成员，三种改法全部完整存在且未被 … 截断", async () => {
    const f = await fixture("r2-5-both-limit-");
    try {
      const longBatch = "批".repeat(80);
      expect((await f.callUpsert(MAIN, [
        { title: "批内小一", size: "small", status: "pending", area: "core", batch: longBatch },
        { title: "批内小二", size: "small", status: "pending", area: "core", batch: longBatch },
        { title: "批外小三", size: "small", status: "pending", area: "core" },
        { title: "大项一", size: "large", status: "pending", area: "core" },
        { title: "大项二", size: "large", status: "pending", area: "core" },
      ])).isError).toBeUndefined();
      const before = structuredClone(f.paseo.readDoc(MAIN)!);
      const writesBefore = f.paseo.calls.setMetadata.length;
      const rejected = await f.callUpsert(MAIN, [
        { id: "R4", status: "in_progress", batch: longBatch, area: "core" },
        { id: "R5", status: "in_progress", batch: longBatch, area: "core" },
      ]);
      expect(rejected.isError).toBe(true);
      const error: string = rejected.structuredContent.error;
      expect(error.length).toBeLessThanOrEqual(200);
      expect(error.endsWith("…")).toBe(false);
      expect(error).toContain("整批未写入");
      expect(error).toContain("开工顺序");
      expect(error).toContain("分批");
      expect(error).toContain("R4");
      expect(error).toContain("R5");
      expect(error).toContain("R1");
      expect(error).toContain("等3项");
      expect(error).toContain("等4项");
      expect(error).toContain("small+large");
      expect(error).toContain("userPriority:true");
      expect(error).toContain("batch:\"\"");
      expect(error).toContain("size/area");
      expect(fixMethodCount(error)).toBe(3);
      expect(error).toMatch(/分次提交。$/);
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
      expect(f.paseo.readDoc(MAIN)).toEqual(before);
    } finally { await f.dispose(); }
  });
});

// ---------------------------------------------------------------------------
// 6. 已关闭/已并入需求上的登记仍锁定该会话，严禁回退旧标签
// ---------------------------------------------------------------------------

describe("r2-6 登记过（含已关闭/已并入）的运行中会话不回退旧标签", () => {
  it.each([
    ["done", { status: "done" as const }],
    ["cancelled", { status: "cancelled" as const }],
    ["mergedInto", { status: "cancelled" as const, mergedInto: "R80" }],
  ])("登记所在需求 %s 后：运行中会话旧标签指向 R84 也不得把 R84 算作有人在做，会话归入未归属并点名", (_label, closedPatch) => {
    const d = judgeRequirementWake(wakeFacts({
      requirements: [
        wakeItem("R82", { title: "已关闭的登记需求", ...closedPatch, assignees: [U1] }),
        wakeItem("R84", { title: "旧标签误指的待办", status: "pending" }),
      ],
      children: [wakeChild(U1, "running", { requirement: "R84" }, { title: "旧标签会话", hostId: "self" })],
    }));
    expect(d.verdicts.find(entry => entry.id === "R84")?.state).toBe("empty");
    expect(d.verdicts.find(entry => entry.id === "R84")?.activeChildIds).toEqual([]);
    expect(d.unassignedRunningChildren.map(entry => entry.agentId)).toEqual([U1]);
    // R152：有运行中子会话 → 空着催派静默；空着事实与未归属诊断仍保留。
    expect(d.action).toBe("silent");
    expect(d.reason).toBe("empty_children_running");
    expect(d.text).toBeUndefined();
    expect(d.emptyIds).toEqual(["R84"]);
  });

  it("同一运行中会话登记在一条已关闭需求与一条未关闭需求：只覆盖未关闭那条，忽略旧标签但不算未归属", () => {
    const d = judgeRequirementWake(wakeFacts({
      requirements: [
        wakeItem("R82", { status: "done", assignees: [U1] }),
        wakeItem("R83", { status: "in_progress", assignees: [U1] }),
        wakeItem("R84", { status: "pending" }),
      ],
      children: [wakeChild(U1, "running", { requirement: "R84" }, { hostId: "self" })],
    }));
    expect(d.verdicts.find(entry => entry.id === "R83")?.state).toBe("busy");
    expect(d.verdicts.find(entry => entry.id === "R84")?.state).toBe("empty");
    expect(d.unassignedRunningChildren).toEqual([]);
  });

  it("关闭 R83 后 C1 的登记仍在 R83（done）上：旧标签 R84 不得遮蔽 R84 空着诊断与未归属 C1；R152 有人在做时静默不催派", () => {
    const d = judgeRequirementWake(wakeFacts({
      requirements: [
        wakeItem("R83", { status: "done", assignees: [U1] }),
        wakeItem("R84", { status: "pending" }),
      ],
      children: [wakeChild(U1, "running", { requirement: "R84" }, { hostId: "self", title: "旧标签会话" })],
    }));
    expect(d.emptyIds).toEqual(["R84"]);
    expect(d.action).toBe("silent");
    expect(d.reason).toBe("empty_children_running");
    expect(d.text).toBeUndefined();
    expect(d.unassignedRunningChildren.map(entry => entry.agentId)).toEqual([U1]);
  });
});

// ---------------------------------------------------------------------------
// 9. assignees 工具 schema 先去重后 ≤10，经真实 parseAsync
// ---------------------------------------------------------------------------

describe("r2-9 requirement_upsert 输入 schema 与去重后 ≤10 对齐", () => {
  it("真实 parseAsync：11 个重复 UUID 去重后 1 个 → 通过；11 个不同 UUID → 拒绝且文案与 service 对齐；原始 >50 防滥用拒绝", async () => {
    const f = await fixture("r2-9-schema-dedupe-");
    try {
      const schema = f.upsert.input as any;
      const repeated = Array.from({ length: 11 }, () => U1);
      const parsed = await schema.parseAsync({ items: [{ title: "被登记需求", assignees: repeated }] });
      expect(parsed.items[0].assignees).toHaveLength(11);
      // 真实执行路径：解析后的输入交给工具执行，最终存储按去重后写入 1 个。
      const executed = await f.upsert.execute(parsed, { agent: { id: MAIN }, paseo: f.paseo.api, notifications: {}, signal: new AbortController().signal } as any);
      expect(executed.isError).toBeUndefined();
      expect(f.paseo.readDoc(MAIN)!.items[0]!.assignees).toEqual([U1]);
      await expect(schema.parseAsync({ items: [{ id: "R1", assignees: Array.from({ length: 11 }, (_, i) => uid(i + 20)) }] }))
        .rejects.toThrow(/去重后最多 10 个会话 agentId/);
      await expect(schema.parseAsync({ items: [{ id: "R1", assignees: Array.from({ length: 51 }, () => U1) }] }))
        .rejects.toThrow();
    } finally { await f.dispose(); }
  });
});

// ---------------------------------------------------------------------------
// 10. 稳定语义指纹：不含 revision；无实质变化重复 upsert 不重置 3 次预算
// ---------------------------------------------------------------------------

function wakeItem(id: string, over: Partial<RequirementWakeItemFact> = {}): RequirementWakeItemFact {
  return { id, title: `需求 ${id}`, status: "pending", effectiveBlockedBy: [], revision: 1, ...over };
}

function wakeChild(agentId: string, status: string, labels: Record<string, string> | null = {}, over: Partial<RequirementWakeChildFact> = {}): RequirementWakeChildFact {
  return { hostId: "self", agentId, status, labels, ...over };
}

const COMPLETE: RequirementWakeObservation = { directoryOk: true, localComplete: true, remotes: [] };

function wakeFacts(over: Partial<RequirementWakeFacts> = {}): RequirementWakeFacts {
  return {
    goal: { visible: true, paused: false, stopped: false, lastTurnOutcome: "completed" },
    main: { settled: true },
    turn: { endedNormally: true, handledRequirementIds: [], turnId: "T1" },
    user: { justMessaged: false },
    requirements: [],
    children: [],
    observation: COMPLETE,
    previous: { remindedFingerprint: null },
    quietGuard: { since: 0, now: 300_000, idleThresholdMs: 300_000 },
    ...over,
  };
}

function turnAt(turnId: string, over: Partial<RequirementWakeFacts> = {}): RequirementWakeFacts {
  return wakeFacts({ turn: { endedNormally: true, handledRequirementIds: [], turnId }, ...over });
}

function deliveredState(previous: RequirementWakeFacts["previous"], decision: ReturnType<typeof judgeRequirementWake>, turnId: string) {
  expect(decision.action).toBe("remind");
  return {
    ...previous,
    remindedFingerprint: decision.nextRememberedFingerprint,
    remindedCount: decision.nextRemindedCount,
    remindedTurnId: turnId,
  };
}

describe("r2-10 稳定语义指纹不含 revision：同值重写不刷新 3 次预算，实质变更才重置", () => {
  it("修订号变化但实质事实相同 → 指纹不变且按已送达次数继续累计；满 3 次后重写同值仍静默", () => {
    const empty = () => ({
      requirements: [wakeItem("R84", { title: "空着小修", status: "pending", revision: 1, remaining: "只差回归" })],
      children: [wakeChild(U1, "idle", { requirement: "R84" })],
      observation: COMPLETE,
    });
    const f1 = turnAt("T1", empty());
    const d1 = judgeRequirementWake(f1);
    expect(d1.action).toBe("remind");
    const fp = d1.fingerprint!;
    let prev = deliveredState(wakeFacts().previous, d1, "T1");
    // 重写 remaining/说明让 revision 递增，但守卫实质事实未变：同指纹、同组第 2 次（不是重置为 1）。
    const f2 = turnAt("T2", {
      ...empty(),
      requirements: [wakeItem("R84", { title: "空着小修", status: "pending", revision: 2, remaining: "只差回归（改写同值进展）" })],
    });
    const d2 = judgeRequirementWake({ ...f2, previous: prev });
    expect(d2.action).toBe("remind");
    expect(d2.fingerprint).toBe(fp);
    expect(d2.nextRemindedCount).toBe(2);
    prev = deliveredState(prev, d2, "T2");
    const f3 = turnAt("T3", {
      ...empty(),
      requirements: [wakeItem("R84", { title: "空着小修", status: "pending", revision: 3, remaining: "再次改写" })],
    });
    const d3 = judgeRequirementWake({ ...f3, previous: prev });
    expect(d3.action).toBe("remind");
    expect(d3.fingerprint).toBe(fp);
    expect(d3.nextRemindedCount).toBe(3);
    prev = deliveredState(prev, d3, "T3");
    // 满 3 次后反复重写同值（revision 继续递增）→ 指纹不变、静默，不刷新预算。
    for (const rev of [4, 5, 6]) {
      const rewritten = turnAt(`T${rev}`, {
        ...empty(),
        requirements: [wakeItem("R84", { title: "空着小修", status: "pending", revision: rev, remaining: `同值重写 ${rev}` })],
      });
      const silent = judgeRequirementWake({ ...rewritten, previous: prev });
      expect(silent.action, `rev=${rev}`).toBe("silent");
      expect(silent.fingerprint).toBe(fp);
      expect(silent.nextRemindedCount).toBe(3);
    }
    // 仅改标题也不影响守卫判断 → 不重置。
    const titleOnly = turnAt("T7", {
      ...empty(),
      requirements: [wakeItem("R84", { title: "换个标题但仍是同一条空着需求", status: "pending", revision: 7 })],
    });
    expect(judgeRequirementWake({ ...titleOnly, previous: prev }).action).toBe("silent");
  });

  it("实质变更（size / assignees / 原因状态变化）改变指纹并重置为第 1 次", () => {
    const baseReq = () => ({ requirements: [wakeItem("R84", { status: "pending", revision: 1, size: "small" as const, assignees: [U1] })] });
    const first = judgeRequirementWake(turnAt("T1", baseReq()));
    const fp = first.fingerprint!;
    const atCap: RequirementWakeFacts["previous"] = { remindedFingerprint: fp, remindedCount: 3, remindedTurnId: "T3" };
    // size 变化 → 新指纹重置。
    const sizeChanged = judgeRequirementWake(turnAt("T4", { requirements: [wakeItem("R84", { status: "pending", revision: 1, size: "large", assignees: [U1] })] , previous: atCap }));
    expect(sizeChanged.action).toBe("remind");
    expect(sizeChanged.fingerprint).not.toBe(fp);
    expect(sizeChanged.nextRemindedCount).toBe(1);
    // assignees 变化 → 新指纹重置。
    const assigneesChanged = judgeRequirementWake(turnAt("T4", { requirements: [wakeItem("R84", { status: "pending", revision: 1, size: "small", assignees: [U1, U2] })], previous: atCap }));
    expect(assigneesChanged.action).toBe("remind");
    expect(assigneesChanged.nextRemindedCount).toBe(1);
    expect(assigneesChanged.fingerprint).not.toBe(fp);
    // 原因状态 / 失效引用集合变化 → 新指纹重置（直接调用稳定指纹函数、带 revision 字段也被忽略）。
    const expiredA = fingerprintEmptyFacts([{ id: "R84", status: "pending", revision: 9, reasonState: "expired", expiredSessionIds: [U1] }]);
    const expiredASameOtherRev = fingerprintEmptyFacts([{ id: "R84", status: "pending", revision: 99, reasonState: "expired", expiredSessionIds: [U1] }]);
    const expiredB = fingerprintEmptyFacts([{ id: "R84", status: "pending", revision: 9, reasonState: "expired", expiredSessionIds: [U2] }]);
    expect(expiredA).toBe(expiredASameOtherRev);
    expect(expiredA).not.toBe(expiredB);
  });

  it("R152：运行中的未归属子会话存在时静默不催派空着（emptyIds 仍可诊断）；回到 0 在跑后稳定语义指纹去重/满 3 次封顶仍生效，实质变化才重置", () => {
    const running = () => [wakeChild(U1, "idle", { requirement: "R84" }), wakeChild(U2, "running", {}, { hostId: "srv_r", title: "未归属旧会话" })];
    const d1 = judgeRequirementWake(turnAt("T1", { requirements: [wakeItem("R84", { revision: 2 })], children: running() }));
    expect(d1.action).toBe("silent");
    expect(d1.reason).toBe("empty_children_running");
    expect(d1.fingerprint).toBeNull();
    expect(d1.emptyIds).toEqual(["R84"]);
    expect(d1.unassignedRunningChildren.map(entry => entry.agentId)).toEqual([U2]);
    // 改标题/hostLabel 或 running↔initializing：仍在跑 → 继续静默不催派，诊断标题随事实更新。
    const retitledRunning = judgeRequirementWake(turnAt("T4", {
      requirements: [wakeItem("R84", { revision: 2 })],
      children: [wakeChild(U1, "idle", { requirement: "R84" }), wakeChild(U2, "initializing", {}, { hostId: "srv_r", title: "新标题", hostLabel: "改名后的主机" })],
    }));
    expect(retitledRunning.action).toBe("silent");
    expect(retitledRunning.reason).toBe("empty_children_running");
    expect(retitledRunning.unassignedRunningChildren[0]?.title).toBe("新标题");

    // 全部子会话结束回到 0 在跑：恢复防遗忘提醒并按既有稳定语义指纹/次数约束。
    const zeroRunning = () => [wakeChild(U1, "idle", { requirement: "R84", title: "改名一" }), wakeChild(U2, "idle", {}, { hostId: "srv_r", title: "改名二" })];
    const reminded = judgeRequirementWake(turnAt("T1", { requirements: [wakeItem("R84", { revision: 2 })], children: zeroRunning() }));
    expect(reminded.action).toBe("remind");
    const fp = reminded.fingerprint!;
    const atCap: RequirementWakeFacts["previous"] = { remindedFingerprint: fp, remindedCount: 3, remindedTurnId: "T3" };
    const sameOtherRev = judgeRequirementWake(turnAt("T4", { requirements: [wakeItem("R84", { revision: 9 })], children: zeroRunning(), previous: atCap }));
    expect(sameOtherRev.action).toBe("silent");
    expect(sameOtherRev.reason).toBe("dedup_same_facts");
    expect(sameOtherRev.fingerprint).toBe(fp);
    expect(sameOtherRev.nextRemindedCount).toBe(3);
    const retitledIdle = judgeRequirementWake(turnAt("T4", {
      requirements: [wakeItem("R84", { revision: 2 })],
      children: [wakeChild(U1, "idle", { requirement: "R84", title: "新标题一" }), wakeChild(U2, "closed", {}, { hostId: "srv_r", title: "新标题二", hostLabel: "另一主机" })],
      previous: atCap,
    }));
    expect(retitledIdle.action).toBe("silent");
    expect(retitledIdle.reason).toBe("dedup_same_facts");
    expect(retitledIdle.fingerprint).toBe(fp);
    expect(retitledIdle.unassignedRunningChildren).toEqual([]);
    const substantive = judgeRequirementWake(turnAt("T4", {
      requirements: [wakeItem("R84", { revision: 2, size: "large" })],
      children: running(),
    }));
    // 有运行中子会话仍静默；0 在跑时实质变化才产生新指纹并提醒。
    expect(substantive.action).toBe("silent");
    const substantiveZero = judgeRequirementWake(turnAt("T4", {
      requirements: [wakeItem("R84", { revision: 2, size: "large" })],
      children: zeroRunning(),
      previous: atCap,
    }));
    expect(substantiveZero.action).toBe("remind");
    expect(substantiveZero.fingerprint).not.toBe(fp);
    expect(substantiveZero.nextRemindedCount).toBe(1);
  });
});
