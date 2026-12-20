import { afterEach, describe, expect, it, vi } from "vitest";
import {
  requirementBriefItemSchema,
  requirementItemSchema,
  requirementSessionSchema,
  type RequirementBriefItem,
  type RequirementItem,
} from "../../shared/contracts";
import {
  computeRequirementNudges,
  formatOpenRequirementsIndex,
  toRequirementBriefItem,
} from "../../shared/requirements";
import { cleanupFixtureRoots, fixture } from "./helpers";

/**
 * 派单 77（R24）先红后绿回归 · 第 1 部分：
 * 共享契约向后兼容扩展（doneWhen/staleTurns/RequirementBriefItem）、
 * 精简索引与确定性 nudges 纯函数、requirement_upsert 精简回显与 doneWhen 清空语义、
 * requirement_list 精简/includeDetail/ids 精确筛选。
 * 旧 metadata（无 doneWhen/staleTurns）必须 100% 无损兼容。
 */

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupFixtureRoots();
});

const item = (patch: Partial<RequirementItem> = {}): RequirementItem => ({
  id: "R1", title: "需求", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1, ...patch,
});

describe("R24 共享契约扩展：doneWhen/staleTurns/精简条目", () => {
  it("doneWhen 与 staleTurns 为可选字段：旧条目（无新字段）100% 无损兼容", () => {
    expect(requirementItemSchema.safeParse(item()).success).toBe(true);
    expect(requirementItemSchema.safeParse(item({ doneWhen: "实测导出 CSV 与 Excel 均成功即完成" })).success).toBe(true);
    expect(requirementItemSchema.safeParse(item({ doneWhen: "x".repeat(300) })).success).toBe(true);
    expect(requirementItemSchema.safeParse(item({ doneWhen: "x".repeat(301) })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ staleTurns: 0 })).success).toBe(true);
    expect(requirementItemSchema.safeParse(item({ staleTurns: 999 })).success).toBe(true);
    expect(requirementItemSchema.safeParse(item({ staleTurns: -1 })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ staleTurns: 1000 })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ staleTurns: 1.5 })).success).toBe(false);
    // 旧会话文档（完全没有新字段）照常解析。
    const legacyDoc = {
      version: 1, agentId: "agent-a", nextSeq: 2, archivedAt: null, updatedAt: 5,
      items: [{ id: "R1", title: "旧需求", detail: "正文", status: "in_progress", revision: 3, createdAt: 1, updatedAt: 5 }],
    };
    expect(requirementSessionSchema.safeParse(legacyDoc).success).toBe(true);
  });

  it("requirementBriefItemSchema 严格不含 detail（也不含 createdAt），字段边界与完整条目一致", () => {
    expect("detail" in requirementBriefItemSchema.shape).toBe(false);
    expect("createdAt" in requirementBriefItemSchema.shape).toBe(false);
    const brief: RequirementBriefItem = { id: "R1", title: "需求", status: "pending", revision: 1, updatedAt: 1 };
    expect(requirementBriefItemSchema.safeParse(brief).success).toBe(true);
    expect(requirementBriefItemSchema.safeParse({ ...brief, doneWhen: "判据", latestNote: "备注", staleTurns: 3 }).success).toBe(true);
    expect(requirementBriefItemSchema.safeParse({ ...brief, title: "" }).success).toBe(false);
    expect(requirementBriefItemSchema.safeParse({ ...brief, revision: 0 }).success).toBe(false);
    expect(requirementBriefItemSchema.safeParse({ ...brief, staleTurns: 1000 }).success).toBe(false);
    expect(requirementBriefItemSchema.safeParse({ ...brief, doneWhen: "x".repeat(301) }).success).toBe(false);
  });

  it("toRequirementBriefItem 只保留约定字段：绝不泄漏 detail/createdAt，可选字段仅有值才出现", () => {
    const full = item({ detail: "很长的正文".repeat(100), latestNote: "备注", doneWhen: "判据", staleTurns: 4 });
    const brief = toRequirementBriefItem(full);
    expect(brief).toEqual({
      id: "R1", title: "需求", status: "pending", revision: 1,
      doneWhen: "判据", latestNote: "备注", staleTurns: 4, updatedAt: 1,
    });
    expect("detail" in brief).toBe(false);
    expect("createdAt" in brief).toBe(false);
    const minimal = toRequirementBriefItem(item());
    expect(minimal).toEqual({ id: "R1", title: "需求", status: "pending", revision: 1, updatedAt: 1 });
    expect("doneWhen" in minimal).toBe(false);
    expect("latestNote" in minimal).toBe(false);
    expect("staleTurns" in minimal).toBe(false);
    expect(requirementBriefItemSchema.safeParse(brief).success).toBe(true);
  });
});

describe("R24 computeRequirementNudges 三类提醒与边界", () => {
  it("陈旧在办提醒：in_progress 且 staleTurns>=3 才提醒；本批 touchedIds 排除；waiting/pending 不触发", () => {
    const stale = item({ status: "in_progress", staleTurns: 3, doneWhen: "判据" });
    const nudges = computeRequirementNudges([stale]);
    expect(nudges.some(text => text.includes("R1") && text.includes("停滞"))).toBe(true);
    expect(computeRequirementNudges([item({ status: "in_progress", staleTurns: 2, doneWhen: "判据" })])).toEqual([]);
    expect(computeRequirementNudges([item({ status: "in_progress", doneWhen: "判据" })])).toEqual([]);
    expect(computeRequirementNudges([stale], { touchedIds: new Set(["R1"]) })).toEqual([]);
    expect(computeRequirementNudges([item({ id: "R2", status: "waiting", staleTurns: 9, doneWhen: "判据" })])).toEqual([]);
    expect(computeRequirementNudges([item({ id: "R3", status: "pending", staleTurns: 9 })])).toEqual([]);
    // 提醒文案引导核查 doneWhen 关单或改标 waiting。
    expect(nudges[0]).toContain("doneWhen");
    expect(nudges[0]).toContain("waiting");
  });

  it("雪球膨胀提醒：未关闭且 detail>=800 或 revision>=6；已结束条目不提醒", () => {
    const byDetail = computeRequirementNudges([item({ detail: "x".repeat(800) })]);
    expect(byDetail.some(text => text.includes("R1") && text.includes("拆"))).toBe(true);
    const byRevision = computeRequirementNudges([item({ revision: 6 })]);
    expect(byRevision.some(text => text.includes("R1"))).toBe(true);
    expect(computeRequirementNudges([item({ detail: "x".repeat(799), revision: 5 })])).toEqual([]);
    expect(computeRequirementNudges([item({ status: "done", detail: "x".repeat(4000), revision: 20 })])).toEqual([]);
    expect(computeRequirementNudges([item({ status: "cancelled", detail: "x".repeat(4000), revision: 20 })])).toEqual([]);
    // waiting 也属于未关闭，同样提醒拆分。
    expect(computeRequirementNudges([item({ status: "waiting", revision: 6 })]).length).toBeGreaterThan(0);
  });

  it("缺完成判据提醒：in_progress 且 doneWhen 缺失/纯空白才提醒", () => {
    const missing = computeRequirementNudges([item({ status: "in_progress" })]);
    expect(missing.some(text => text.includes("R1") && text.includes("doneWhen"))).toBe(true);
    expect(computeRequirementNudges([item({ status: "in_progress", doneWhen: "   " })]).length).toBeGreaterThan(0);
    expect(computeRequirementNudges([item({ status: "in_progress", doneWhen: "实测通过即关单" })])).toEqual([]);
    expect(computeRequirementNudges([item({ status: "pending" })])).toEqual([]);
    expect(computeRequirementNudges([item({ status: "waiting" })])).toEqual([]);
  });

  it("干净清单返回空数组；结果确定且不改入参", () => {
    const clean = [item({ status: "in_progress", doneWhen: "判据" }), item({ id: "R2", status: "done" })];
    expect(computeRequirementNudges(clean)).toEqual([]);
    const mixed = [item({ status: "in_progress", staleTurns: 5 }), item({ id: "R2", revision: 7 })];
    const snapshot = JSON.stringify(mixed);
    const first = computeRequirementNudges(mixed);
    expect(computeRequirementNudges(mixed)).toEqual(first);
    expect(JSON.stringify(mixed)).toBe(snapshot);
    expect(first.length).toBe(3); // R1 陈旧 + R1 缺判据 + R2 膨胀
  });
});

describe("R24 formatOpenRequirementsIndex 精简未闭索引", () => {
  it("空清单与纯已结束清单返回 undefined；有未闭包裹在 <session-requirements-open> 中", () => {
    expect(formatOpenRequirementsIndex([])).toBeUndefined();
    expect(formatOpenRequirementsIndex([item({ status: "done" }), item({ id: "R2", status: "cancelled" })])).toBeUndefined();
    const output = formatOpenRequirementsIndex([item({ status: "in_progress", doneWhen: "判据" })])!;
    expect(output.startsWith("<session-requirements-open>")).toBe(true);
    expect(output.endsWith("</session-requirements-open>")).toBe(true);
    expect(output).toContain("R1");
    expect(output).toContain("in_progress");
    expect(output).toContain("rev");
    expect(output).toContain("完成标准：判据");
    expect(output).not.toContain("detail");
  });

  it("staleTurns>=1 标出停滞轮数；0/未定义不标；latestNote 精简展示", () => {
    const stalled = formatOpenRequirementsIndex([item({ status: "in_progress", staleTurns: 2, latestNote: "等用户确认格式", doneWhen: "判据" })])!;
    expect(stalled).toContain("停滞 2 轮");
    expect(stalled).toContain("等用户确认格式");
    const fresh = formatOpenRequirementsIndex([item({ status: "in_progress", staleTurns: 0, doneWhen: "判据" })])!;
    expect(fresh).not.toContain("停滞");
    const undefinedStale = formatOpenRequirementsIndex([item({ status: "in_progress", doneWhen: "判据" })])!;
    expect(undefinedStale).not.toContain("停滞");
  });

  it("每条单行：标题截断、换行折叠；超长 detail 绝不进入索引", () => {
    const longTitle = "长标题".repeat(100);
    const output = formatOpenRequirementsIndex([
      item({ title: longTitle, detail: "x".repeat(4000), status: "in_progress", doneWhen: "判据" }),
      item({ id: "R2", title: "带\n换行\n的标题", status: "pending" }),
    ])!;
    const entryLines = output.split("\n").filter(line => line.startsWith("- "));
    expect(entryLines).toHaveLength(2);
    expect(entryLines[0]).toContain("…");
    expect(entryLines[0]!.length).toBeLessThan(300);
    expect(output).not.toContain("x".repeat(100));
    expect(entryLines[1]).not.toContain("\n");
  });

  it("默认上限 12 条：超出附一行其余 N 条指引；maxItems 可定制", () => {
    const items = Array.from({ length: 13 }, (_, index) => item({ id: `R${index + 1}`, status: "pending" }));
    const output = formatOpenRequirementsIndex(items)!;
    expect(output.split("\n").filter(line => line.startsWith("- "))).toHaveLength(12);
    expect(output).toContain("其余 1 条");
    expect(output).toContain("requirement_list");
    const custom = formatOpenRequirementsIndex(items, { maxItems: 2 })!;
    expect(custom.split("\n").filter(line => line.startsWith("- "))).toHaveLength(2);
    expect(custom).toContain("其余 11 条");
    // 恰好 12 条不出现溢出提示。
    expect(formatOpenRequirementsIndex(items.slice(0, 12))!).not.toContain("其余");
  });

  it("allowToolHints:false（工具被禁边界）：溢出提示不引导调用任何工具", () => {
    const items = Array.from({ length: 13 }, (_, index) => item({ id: `R${index + 1}`, status: "pending" }));
    const output = formatOpenRequirementsIndex(items, { allowToolHints: false })!;
    expect(output).toContain("其余 1 条");
    expect(output).not.toContain("requirement_list");
    expect(output).not.toContain("requirement_upsert");
  });
});

describe("R24 requirement_upsert 精简回显与 doneWhen 语义", () => {
  it("默认回显为精简数组：绝不含 detail/createdAt，始终携带 nudges（无提醒为空数组）", async () => {
    const f = await fixture("r24-upsert-brief-");
    try {
      const created = await f.callUpsert("agent-a", [{ title: "甲", detail: "正文".repeat(200), status: "in_progress", doneWhen: "实测甲通过即关单" }]);
      expect(created.isError).toBeUndefined();
      const items = created.structuredContent.items;
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ id: "R1", title: "甲", status: "in_progress", revision: 1, doneWhen: "实测甲通过即关单" });
      expect("detail" in items[0]).toBe(false);
      expect("createdAt" in items[0]).toBe(false);
      expect(Array.isArray(created.structuredContent.nudges)).toBe(true);
      // 干净条目（有 doneWhen、无膨胀、无停滞）→ 空提醒。
      expect(created.structuredContent.nudges).toEqual([]);
      // 全文仍可经 includeDetail 读取，持久化 detail 不受影响。
      const full = await f.callList("agent-a", { includeDetail: true });
      expect(full.structuredContent.items[0].detail).toBe("正文".repeat(200));
      expect(f.paseo.readDoc("agent-a")!.items[0]!.detail).toBe("正文".repeat(200));
      // text 与 structuredContent 一致。
      expect(JSON.parse(created.text)).toEqual(created.structuredContent);
    } finally { await f.dispose(); }
  });

  it("doneWhen 清空语义：传空串或纯空白删除字段，未传保留，非空 trim 后覆写", async () => {
    const f = await fixture("r24-upsert-donewhen-");
    try {
      await f.callUpsert("agent-a", [{ title: "甲", doneWhen: "  实测甲通过  " }]);
      expect(f.paseo.readDoc("agent-a")!.items[0]!.doneWhen).toBe("实测甲通过");
      // 未传 doneWhen：保留。
      await f.callUpsert("agent-a", [{ id: "R1", status: "in_progress" }]);
      expect(f.paseo.readDoc("agent-a")!.items[0]!.doneWhen).toBe("实测甲通过");
      // 空串清空。
      const cleared = await f.callUpsert("agent-a", [{ id: "R1", doneWhen: "" }]);
      expect("doneWhen" in f.paseo.readDoc("agent-a")!.items[0]!).toBe(false);
      expect("doneWhen" in cleared.structuredContent.items[0]).toBe(false);
      // 重新写入后纯空白同样清空。
      await f.callUpsert("agent-a", [{ id: "R1", doneWhen: "新判据" }]);
      await f.callUpsert("agent-a", [{ id: "R1", doneWhen: "   " }]);
      expect("doneWhen" in f.paseo.readDoc("agent-a")!.items[0]!).toBe(false);
      // 新增时纯空白不写入字段。
      await f.callUpsert("agent-a", [{ title: "乙", doneWhen: "  " }]);
      expect("doneWhen" in f.paseo.readDoc("agent-a")!.items[1]!).toBe(false);
    } finally { await f.dispose(); }
  });

  it("upsert 更新后 staleTurns 归零（仅原值非 0 时清零）；未触碰条目保持；新增不带 staleTurns", async () => {
    const f = await fixture("r24-upsert-stale-");
    try {
      f.paseo.seedDoc("agent-a", {
        version: 1, agentId: "agent-a", nextSeq: 4, archivedAt: null, updatedAt: 100,
        items: [
          { id: "R1", title: "停滞条", detail: "", status: "in_progress", revision: 2, staleTurns: 5, doneWhen: "判据", createdAt: 1, updatedAt: 100 },
          { id: "R2", title: "未触碰", detail: "", status: "in_progress", revision: 1, staleTurns: 4, doneWhen: "判据", createdAt: 1, updatedAt: 100 },
          { id: "R3", title: "零值条", detail: "", status: "in_progress", revision: 1, staleTurns: 0, doneWhen: "判据", createdAt: 1, updatedAt: 100 },
        ],
      });
      const result = await f.callUpsert("agent-a", [{ id: "R1", changeNote: "继续推进" }, { id: "R3", changeNote: "继续推进" }, { title: "新增条", doneWhen: "新判据" }]);
      expect(result.isError).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items.find(entry => entry.id === "R1")!.staleTurns).toBe(0);
      expect(doc.items.find(entry => entry.id === "R2")!.staleTurns).toBe(4);
      expect(doc.items.find(entry => entry.id === "R3")!.staleTurns).toBe(0);
      expect("staleTurns" in doc.items.find(entry => entry.id === "R4")!).toBe(false);
      // 本批触碰的 R1 不再收到陈旧提醒；未触碰的 R2（staleTurns 4>=3）仍提醒。
      const nudges: string[] = result.structuredContent.nudges;
      expect(nudges.some(text => text.includes("R2") && text.includes("停滞"))).toBe(true);
      expect(nudges.some(text => text.includes("R1") && text.includes("停滞"))).toBe(false);
      // 回显精简且带 staleTurns 现值。
      expect(result.structuredContent.items.find((entry: any) => entry.id === "R1").staleTurns).toBe(0);
      expect("detail" in result.structuredContent.items[0]).toBe(false);
    } finally { await f.dispose(); }
  });

  it("工具入参禁止 staleTurns；doneWhen 超 300 拒收（schema 严格）", async () => {
    const f = await fixture("r24-upsert-schema-");
    try {
      expect(f.upsert.input.safeParse({ items: [{ title: "x", staleTurns: 1 }] }).success).toBe(false);
      expect(f.upsert.input.safeParse({ items: [{ title: "x", doneWhen: "x".repeat(301) }] }).success).toBe(false);
      expect(f.upsert.input.safeParse({ items: [{ title: "x", doneWhen: "x".repeat(300) }] }).success).toBe(true);
      expect(f.upsert.input.safeParse({ items: [{ id: "R1", staleTurns: 0 }] }).success).toBe(false);
    } finally { await f.dispose(); }
  });

  it("upsert 后 nudges 立即反映缺判据/膨胀：in_progress 无 doneWhen 当批提醒", async () => {
    const f = await fixture("r24-upsert-nudges-");
    try {
      const created = await f.callUpsert("agent-a", [{ title: "甲", status: "in_progress" }]);
      const nudges: string[] = created.structuredContent.nudges;
      expect(nudges.some(text => text.includes("R1") && text.includes("doneWhen"))).toBe(true);
      // 补上 doneWhen 后提醒消失。
      const fixed = await f.callUpsert("agent-a", [{ id: "R1", doneWhen: "实测通过" }]);
      expect(fixed.structuredContent.nudges).toEqual([]);
      // 膨胀条目（revision>=6）持续提醒拆分。
      f.paseo.seedDoc("agent-b", {
        version: 1, agentId: "agent-b", nextSeq: 2, archivedAt: null, updatedAt: 1,
        items: [{ id: "R1", title: "雪球", detail: "x".repeat(900), status: "pending", revision: 7, createdAt: 1, updatedAt: 1 }],
      });
      const listed = await f.callList("agent-b");
      expect(listed.structuredContent.nudges.some((text: string) => text.includes("R1") && text.includes("拆"))).toBe(true);
    } finally { await f.dispose(); }
  });
});

describe("R24 requirement_list 精简/includeDetail/ids", () => {
  async function seeded() {
    const f = await fixture("r24-list-");
    await f.callUpsert("agent-a", [
      { title: "待办一", detail: "正文一" },
      { title: "进行中", detail: "正文二", status: "in_progress", doneWhen: "判据二" },
      { title: "已完成", detail: "正文三", status: "done" },
    ]);
    return f;
  }

  it("默认精简回显不含 detail，始终返回 nudges；summary/openIds 仍基于全量", async () => {
    const f = await seeded();
    try {
      const result = await f.callList("agent-a");
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent.items.map((entry: any) => entry.id)).toEqual(["R1", "R2", "R3"]);
      for (const entry of result.structuredContent.items) {
        expect("detail" in entry).toBe(false);
        expect("createdAt" in entry).toBe(false);
      }
      expect(result.structuredContent.items[1]).toMatchObject({ id: "R2", doneWhen: "判据二" });
      expect(Array.isArray(result.structuredContent.nudges)).toBe(true);
      expect(result.structuredContent.summary.total).toBe(3);
      expect(result.structuredContent.openIds).toEqual(["R1", "R2"]);
      // 空会话同样携带空 nudges。
      const empty = await f.callList("agent-empty");
      expect(empty.structuredContent.nudges).toEqual([]);
      expect(empty.structuredContent.items).toEqual([]);
    } finally { await f.dispose(); }
  });

  it("includeDetail:true 返回原文 detail；ids 精确筛选且与状态筛选可叠加", async () => {
    const f = await seeded();
    try {
      const full = await f.callList("agent-a", { includeDetail: true });
      expect(full.structuredContent.items.map((entry: any) => entry.detail)).toEqual(["正文一", "正文二", "正文三"]);
      const picked = await f.callList("agent-a", { ids: ["R3", "R1"] });
      expect(picked.structuredContent.items.map((entry: any) => entry.id)).toEqual(["R1", "R3"]);
      expect(picked.structuredContent.summary.total).toBe(3);
      expect(picked.structuredContent.openIds).toEqual(["R1", "R2"]);
      const combined = await f.callList("agent-a", { status: "in_progress", ids: ["R1", "R2"] });
      expect(combined.structuredContent.items.map((entry: any) => entry.id)).toEqual(["R2"]);
      const unknown = await f.callList("agent-a", { ids: ["R99"] });
      expect(unknown.structuredContent.items).toEqual([]);
      expect(unknown.structuredContent.summary.total).toBe(3);
      const detailPicked = await f.callList("agent-a", { ids: ["R2"], includeDetail: true });
      expect(detailPicked.structuredContent.items[0].detail).toBe("正文二");
    } finally { await f.dispose(); }
  });

  it("list 入参 schema：includeDetail 布尔、ids 最多 50 个、拒绝多余键", async () => {
    const f = await seeded();
    try {
      expect(f.list.input.safeParse({ includeDetail: true }).success).toBe(true);
      expect(f.list.input.safeParse({ includeDetail: false }).success).toBe(true);
      expect(f.list.input.safeParse({ includeDetail: "yes" }).success).toBe(false);
      expect(f.list.input.safeParse({ ids: ["R1"] }).success).toBe(true);
      expect(f.list.input.safeParse({ ids: Array.from({ length: 50 }, (_, i) => `R${i + 1}`) }).success).toBe(true);
      expect(f.list.input.safeParse({ ids: Array.from({ length: 51 }, (_, i) => `R${i + 1}`) }).success).toBe(false);
      expect(f.list.input.safeParse({ ids: [""] }).success).toBe(false);
      expect(f.list.input.safeParse({ ids: "R1" }).success).toBe(false);
      expect(f.list.input.safeParse({ status: "open", extra: 1 }).success).toBe(false);
    } finally { await f.dispose(); }
  });
});
