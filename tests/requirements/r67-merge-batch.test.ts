import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  requirementBriefItemSchema,
  requirementItemSchema,
  requirementSessionSchema,
  type RequirementItem,
  type RequirementSessionDoc,
} from "../../shared/contracts";
import {
  clearableRequirementCount,
  computeRequirementNudges,
  nextRequirement,
  openRequirementIds,
  requirementSessionState,
  requirementViewOf,
  sortRequirements,
  summarizeRequirements,
  toRequirementBriefItem,
} from "../../shared/requirements";
import { cleanupFixtureRoots, fixture, seedActiveChoiceCard } from "./helpers";

/**
 * 派单 169 追加一（2026-12-23，合并与编批）先红后绿回归：
 * area / batch / mergedInto 可选字段；同 area 未完成项提示（≤5、不重复刷屏）；
 * 合并保留原文与历史、目标同批写全 detail；自并/成环/目标不存在/已关闭/已并入拒绝；
 * 被并入项不可直接改、可拆回原状态；依赖自动改指目标、指向自身则移除记历史；
 * 同批不改变剩余工作量排序；summary.merged 单列不计完成/取消；clearClosed 保留已并入来源；
 * 旧数据与旧版插件读取新数据不报错。
 */

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupFixtureRoots();
});

const item = (patch: Partial<RequirementItem> = {}): RequirementItem => ({
  id: "R1", title: "需求", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1, ...patch,
});

/** 独立于新 schema 的旧版插件读取替身：只认识 R24 字段，未知新字段按旧 zod 默认剥离，不报错。 */
const legacyPluginDocSchema = z.object({
  version: z.literal(1),
  agentId: z.string().min(1),
  nextSeq: z.number().int().positive(),
  archivedAt: z.number().int().nonnegative().nullable(),
  updatedAt: z.number().int().nonnegative(),
  items: z.array(z.object({
    id: z.string().min(1), title: z.string().min(1), detail: z.string(), status: z.enum(["pending", "in_progress", "waiting", "done", "cancelled"]),
    revision: z.number().int().positive(), latestNote: z.string().optional(), doneWhen: z.string().optional(), staleTurns: z.number().int().optional(),
    createdAt: z.number().int().nonnegative(), updatedAt: z.number().int().nonnegative(),
  })),
});

describe("R67 契约与统计：area/batch/mergedInto 可选，merged 单列", () => {
  it("新字段可选且旧条目照常解析；精简回显收录 area/batch/mergedInto 但不泄漏内部恢复位/未知字段", () => {
    expect(requirementItemSchema.safeParse(item()).success).toBe(true);
    const merged = item({ status: "cancelled", mergedInto: "R2", area: "session-workbench", batch: "v0.3.3", detail: "原要求", doneWhen: "原判据", latestNote: "原历史" });
    expect(requirementItemSchema.safeParse(merged).success).toBe(true);
    expect(requirementItemSchema.safeParse(item({ area: "x".repeat(81) })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ batch: "x".repeat(81) })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ mergedInto: "x".repeat(33) })).success).toBe(false);
    const brief = toRequirementBriefItem(merged) as any;
    expect(brief).toMatchObject({ id: "R1", status: "cancelled", mergedInto: "R2", area: "session-workbench", batch: "v0.3.3" });
    expect("mergedFromStatus" in brief).toBe(false);
    expect("detail" in brief).toBe(false);
    expect(requirementBriefItemSchema.safeParse(brief).success).toBe(true);
  });

  it("summary 单独计 merged：不计完成、不计取消；total 含 merged；仅 merged 不算 completed", () => {
    const items = [
      item({ id: "R1", status: "pending", area: "p" }),
      item({ id: "R2", status: "in_progress", doneWhen: "判据" }),
      item({ id: "R3", status: "waiting" }),
      item({ id: "R4", status: "done" }),
      item({ id: "R5", status: "cancelled" }),
      item({ id: "R6", status: "cancelled", mergedInto: "R1" }),
      item({ id: "R7", status: "cancelled", mergedInto: "R2" }),
    ];
    const summary = summarizeRequirements(items);
    expect(summary).toEqual({ total: 7, activeTotal: 4, pending: 1, inProgress: 1, waiting: 1, done: 1, cancelled: 1, merged: 2 });
    expect(requirementSessionState(summary)).toBe("active");
    const view = requirementViewOf({ items, archivedAt: null, updatedAt: 9 })!;
    expect(view.summary.merged).toBe(2);
    expect(view.summary.cancelled).toBe(1);
    expect(clearableRequirementCount(view)).toBe(2); // done1 + cancelled1；merged 不算可清理取消项
    // 仅剩已并入项：activeTotal=0 → 不算 completed。
    const onlyMerged = summarizeRequirements([item({ status: "cancelled", mergedInto: "R9" })]);
    expect(onlyMerged).toMatchObject({ total: 1, activeTotal: 0, done: 0, cancelled: 0, merged: 1 });
    expect(requirementSessionState(onlyMerged)).toBe("active");
    // 完成 + 已并入：完成判定只看有效需求，merged 不拖累分母。
    const donePlusMerged = summarizeRequirements([item({ status: "done" }), item({ id: "R2", status: "cancelled", mergedInto: "R1" })]);
    expect(donePlusMerged).toMatchObject({ total: 2, activeTotal: 1, done: 1, merged: 1 });
    expect(requirementSessionState(donePlusMerged)).toBe("completed");
  });

  it("已并入（存储 status=cancelled+mergedInto）对外不进 openIds/next/可推进排序/可执行提醒；旧版插件读取新数据不报错", () => {
    const items = [
      item({ id: "R1", size: "large", remaining: "目标还差回归", status: "pending" }),
      item({ id: "R2", size: "small", status: "cancelled", mergedInto: "R1", area: "session-workbench", batch: "v0.3.3" }),
    ];
    expect(openRequirementIds(items)).toEqual(["R1"]);
    expect(nextRequirement(items)).toEqual({ id: "R1", title: "需求", remaining: "目标还差回归" });
    expect(sortRequirements(items).map(entry => entry.id)).toEqual(["R1", "R2"]);
    expect(computeRequirementNudges(items)).toEqual([]);
    const doc = { version: 1, agentId: "agent-a", nextSeq: 3, archivedAt: null, updatedAt: 9, items } as RequirementSessionDoc;
    expect(requirementSessionSchema.safeParse(doc).success).toBe(true);
    // 旧版插件：未知新字段被剥离，但 status=cancelled 可识别，整份文档与条目均不报错。
    const legacy = legacyPluginDocSchema.safeParse(doc);
    expect(legacy.success).toBe(true);
    if (legacy.success) {
      expect(legacy.data.items[1]!.status).toBe("cancelled");
      expect("mergedInto" in legacy.data.items[1]!).toBe(false);
      expect("area" in legacy.data.items[1]!).toBe(false);
    }
  });

  it("工具入参 schema 收录 area/batch/mergedInto：合并传目标编号、拆回可传空串或 null，边界严格且拒收内部恢复位/未知键", async () => {
    const f = await fixture("r67-input-schema-");
    try {
      const ok = (item: unknown) => f.upsert.input.safeParse({ items: [item] }).success;
      expect(ok({ title: "x", area: " session-workbench ", batch: "v0.3.3" })).toBe(true);
      expect(ok({ id: "R1", mergedInto: "R2" })).toBe(true);
      expect(ok({ id: "R1", mergedInto: "" })).toBe(true);
      expect(ok({ id: "R1", mergedInto: null })).toBe(true);
      expect(ok({ id: "R1", mergedInto: " R2 " })).toBe(true);
      expect(ok({ id: "R1", area: "x".repeat(81) })).toBe(false);
      expect(ok({ id: "R1", batch: "x".repeat(81) })).toBe(false);
      expect(ok({ id: "R1", mergedInto: "x".repeat(33) })).toBe(false);
      expect(ok({ id: "R1", mergedInto: 42 })).toBe(false);
      expect(ok({ id: "R1", mergedFromStatus: "pending" })).toBe(false);
      expect(ok({ title: "x", area: 1 })).toBe(false);
    } finally { await f.dispose(); }
  });
});

describe("R67 同 area 提示：新增/首次填写才返回，最多 5 条，不额外提醒不刷屏", () => {
  it("新增返回同 area 未完成项（编号/标题/大小/还差/batch，按新排序）；无同类不返回；再次更新不重复返回；r2 新规：size 进展新形成同批 small+large 被硬约束拒绝并零落盘", async () => {
    const f = await fixture("r67-same-area-");
    try {
      const first = await f.callUpsert("agent-a", [
        { title: "侧边栏状态", area: " Session-Workbench ", size: "small", remaining: "补回归", batch: " v0.3.3 " },
      ]);
      expect(first.isError).toBeUndefined();
      // 无同类：不返回 sameArea 字段；也不产生额外 nudges。
      expect("sameArea" in first.structuredContent).toBe(false);
      expect(first.structuredContent.nudges).toEqual([]);
      expect(f.paseo.readDoc("agent-a")!.items[0]).toMatchObject({ area: "Session-Workbench", batch: "v0.3.3" });

      // R92.2：同批新增大项会被硬约束拒绝；此处先以 medium 合理入批（同 area、大小相近），随后仅因剩余工作量随进展变大才形成混批。
      const second = await f.callUpsert("agent-a", [{ title: "需求清单排序", area: "session-workbench", size: "medium", remaining: "实现合并编批", batch: "v0.3.3", doneWhen: "R67 回归通过" }]);
      expect(second.isError).toBeUndefined();
      expect(second.structuredContent.sameArea).toEqual([
        { id: "R1", title: "侧边栏状态", status: "pending", size: "small", remaining: "补回归", batch: "v0.3.3" },
      ]);
      // sameArea 不是提醒，不计入 nudges；small+medium 同 area 合理编批零提醒。
      expect(second.structuredContent.nudges).toEqual([]);
      const beforeGrowth = structuredClone(f.paseo.readDoc("agent-a")!);
      // r2-3/4：即使不显式动 batch/area，仅随进展把 R2 的剩余量改为 large 也新形成 small+large 混批 → 整批拒绝、零落盘。
      const grown = await f.callUpsert("agent-a", [{ id: "R2", size: "large" }]);
      expect(grown.isError).toBe(true);
      expect(grown.structuredContent.error).toContain("v0.3.3");
      expect(grown.structuredContent.error).toContain("small+large");
      expect(grown.structuredContent.error).toContain("R1");
      expect(grown.structuredContent.error).toContain("R2");
      expect(f.paseo.readDoc("agent-a")).toEqual(beforeGrowth);
      expect(f.paseo.readDoc("agent-a")!.items[1]!.size).toBe("medium");

      // 已填写 area 后再次更新（含重复传同 area）不重复提示；大小写/首尾空格规范化后仍相同。
      for (const patch of [{ remaining: "实现依赖改指" }, { area: "  SESSION-WORKBENCH  " }, { area: "session-workbench", batch: "v0.3.3" }]) {
        const updated = await f.callUpsert("agent-a", [{ id: "R2", ...patch }]);
        expect(updated.isError).toBeUndefined();
        expect("sameArea" in updated.structuredContent).toBe(false);
      }
      expect(f.paseo.readDoc("agent-a")!.items[1]!.area).toBe("session-workbench");

      // 首次给旧条目填写 area：返回同 area 的现有未完成项。
      await f.callUpsert("agent-a", [{ title: "旧条目未填area", size: "medium", remaining: "待补字段" }]);
      const fill = await f.callUpsert("agent-a", [{ id: "R3", area: "Session-Workbench" }]);
      expect(fill.isError).toBeUndefined();
      expect(fill.structuredContent.sameArea.map((entry: any) => entry.id)).toEqual(["R1", "R2"]);
      expect(fill.structuredContent.sameArea[1]).toMatchObject({ id: "R2", title: "需求清单排序", size: "medium", remaining: "实现依赖改指", batch: "v0.3.3" });
      const again = await f.callUpsert("agent-a", [{ id: "R3", area: "Session-Workbench", remaining: "继续处理" }]);
      expect("sameArea" in again.structuredContent).toBe(false);
      // 清空 area 后不再参与同 area；重新首次填写可再次获得提示（此时同 area 未完成项仍在）。
      await f.callUpsert("agent-a", [{ id: "R3", area: "" }]);
      expect("area" in f.paseo.readDoc("agent-a")!.items[2]!).toBe(false);
      const refill = await f.callUpsert("agent-a", [{ id: "R3", area: "session-workbench" }]);
      expect(refill.structuredContent.sameArea.map((entry: any) => entry.id)).toEqual(["R1", "R2"]);
    } finally { await f.dispose(); }
  });

  it("最多返回 5 条且只含同 area 未完成项（不含自身/已关闭/已并入），按剩余工作量排序", async () => {
    const f = await fixture("r67-same-area-limit-");
    try {
      seedActiveChoiceCard(f.paseo, "agent-a");
      await f.callUpsert("agent-a", [
        { title: "同区小待办", area: "Core", size: "small", remaining: "小" },
        { title: "同区大待办", area: "core", size: "large", remaining: "大" },
        { title: "同区已完成", area: "CORE", size: "small", status: "done", doneWhen: "完成" },
        { title: "同区等用户", area: "core", size: "medium", status: "waiting", remaining: "等确认" },
        { title: "异区", area: "other", size: "small", remaining: "异" },
        { title: "同区中一", area: "CORE", size: "medium", remaining: "中一" },
        { title: "同区中二", area: "core", size: "medium", remaining: "中二" },
        { title: "同区中三", area: "core", size: "medium", remaining: "中三" },
      ]);
      const added = await f.callUpsert("agent-a", [{ title: "新来的同区需求", area: "cOrE", size: "large", remaining: "新" }]);
      expect(added.isError).toBeUndefined();
      const peers = added.structuredContent.sameArea;
      expect(peers).toHaveLength(5);
      // 排序：小 → 中（同 medium 未开始按编号）→ 大；waiting 在后；done 不入。
      expect(peers.map((entry: any) => entry.id)).toEqual(["R1", "R6", "R7", "R8", "R2"]);
      expect(peers.every((entry: any) => entry.id !== "R9" && entry.id !== "R5" && entry.id !== "R3")).toBe(true);
      for (const peer of peers) {
        expect(Object.keys(peer).sort()).toEqual(["batch", "id", "remaining", "size", "status", "title"]);
        expect(peer.batch).toBeNull();
      }
      expect(peers.find((entry: any) => entry.id === "R6")).toEqual({ id: "R6", title: "同区中一", status: "pending", size: "medium", remaining: "中一", batch: null });
    } finally { await f.dispose(); }
  });
});

describe("R67 合并：保留原文与历史、目标同批写全、可拆回", () => {
  async function cardFixture(prefix: string) {
    const f = await fixture(prefix);
    seedActiveChoiceCard(f.paseo, "agent-a");
    const created = await f.callUpsert("agent-a", [
      {
        title: "多选卡片：多选与提交", status: "in_progress", size: "medium", remaining: "只差合并验收", detail: "目标原文A：多选卡片提交所选内容",
        doneWhen: "v0.3.2 多选提交实测通过", changeNote: "目标历史TH", area: "session-workbench", batch: "v0.3.2",
      },
      {
        title: "卡片样式：与宿主主题一致", status: "waiting", size: "small", remaining: "样式回归", detail: "被并入原文B：浅深主题、滚动条、选择态全部保留",
        doneWhen: "浅深主题可读性达标", changeNote: "被并入历史SH", area: "session-workbench", batch: "v0.3.2",
      },
    ]);
    expect(created.structuredContent.createdIds).toEqual(["R1", "R2"]);
    return f;
  }

  it("卡片样式并入多选卡片：保留原文/判据/历史；目标同批写全 detail+doneWhen；summary.merged=1 不计完成取消", async () => {
    const f = await cardFixture("r67-merge-card-");
    try {
      const before = f.paseo.readDoc("agent-a")!;
      const merged = await f.callUpsert("agent-a", [
        { id: "R2", mergedInto: "R1" },
        { id: "R1", detail: "合并后完整要求：多选卡片支持多选提交（原A），样式与宿主浅深主题一致并保证可读性（原B）。", doneWhen: "v0.3.3 多选提交与浅深主题样式实测通过", changeNote: "已并入R2，写成合并后完整要求" },
      ]);
      expect(merged.isError).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      const target = doc.items[0]!, source = doc.items[1]!;
      expect(target).toMatchObject({
        id: "R1", status: "in_progress", detail: "合并后完整要求：多选卡片支持多选提交（原A），样式与宿主浅深主题一致并保证可读性（原B）。",
        doneWhen: "v0.3.3 多选提交与浅深主题样式实测通过", latestNote: "已并入R2，写成合并后完整要求",
      });
      expect(target.detail).not.toContain("被并入原文B：浅深主题、滚动条、选择态全部保留"); // 程序不自动拼接重复正文
      // 被并入项：存储层 status=cancelled + mergedInto；原文、doneWhen、历史原样保留；不可改状态。
      expect(source).toMatchObject({
        id: "R2", status: "cancelled", mergedInto: "R1", detail: "被并入原文B：浅深主题、滚动条、选择态全部保留",
        doneWhen: "浅深主题可读性达标", latestNote: "被并入历史SH", title: "卡片样式：与宿主主题一致", size: "small", remaining: "样式回归", area: "session-workbench", batch: "v0.3.2",
      });
      expect(source.revision).toBe(before.items[1]!.revision + 1);
      expect(source.updatedAt).toBeGreaterThanOrEqual(before.items[1]!.updatedAt);
      // 回显：仅本次改动 R1/R2；summary.merged 单列。
      expect(merged.structuredContent.updatedIds).toEqual(["R2", "R1"]);
      expect(merged.structuredContent.items.map((entry: any) => entry.id)).toEqual(["R1", "R2"]);
      expect(merged.structuredContent.items.find((entry: any) => entry.id === "R2")).toMatchObject({ status: "cancelled", mergedInto: "R1" });
      expect(merged.structuredContent.summary).toEqual({ total: 2, activeTotal: 1, pending: 0, inProgress: 1, waiting: 0, done: 0, cancelled: 0, merged: 1 });
      expect(merged.structuredContent.openIds).toEqual(["R1"]);
      expect(merged.structuredContent.next).toEqual({ id: "R1", title: "多选卡片：多选与提交", remaining: "只差合并验收" });
      expect(merged.structuredContent.nudges).toEqual([]);
      // 默认 list：R1 可推进在前，R2 已并入沉底；includeDetail 可查目标与来源原文/历史/判据。
      const listed = await f.callList("agent-a");
      expect(listed.structuredContent.items.map((entry: any) => entry.id)).toEqual(["R1", "R2"]);
      expect(listed.structuredContent.summary.merged).toBe(1);
      const full = await f.callList("agent-a", { includeDetail: true });
      const fullTarget = full.structuredContent.items.find((entry: any) => entry.id === "R1");
      const fullSource = full.structuredContent.items.find((entry: any) => entry.id === "R2");
      expect(fullTarget.detail).toContain("合并后完整要求");
      expect(fullSource).toMatchObject({ mergedInto: "R1", detail: "被并入原文B：浅深主题、滚动条、选择态全部保留", doneWhen: "浅深主题可读性达标", latestNote: "被并入历史SH" });
      const view = await f.callControl("agent-a");
      expect(view.summary).toMatchObject({ total: 2, done: 0, cancelled: 0, merged: 1 });
      // 新数据经当前 schema 与旧版插件 schema 均可读取。
      expect(requirementSessionSchema.safeParse(doc).success).toBe(true);
      const legacy = legacyPluginDocSchema.safeParse(doc);
      expect(legacy.success).toBe(true);
      if (legacy.success) expect(legacy.data.items[1]!.status).toBe("cancelled");
    } finally { await f.dispose(); }
  });

  it("校验：目标未更新 detail/目标不存在/已关闭/已并入/自并/成环一律整批拒绝零写入", async () => {
    const f = await fixture("r67-merge-validation-");
    try {
      await f.callUpsert("agent-a", [
        { title: "目标甲", detail: "甲原完整要求", doneWhen: "甲判据", status: "pending" },
        { title: "重复乙", detail: "乙原完整要求", status: "pending" },
        { title: "重复丙", detail: "丙原完整要求", status: "pending" },
        { title: "已完成丁", detail: "丁原完整要求", status: "done", doneWhen: "丁已达成" },
        { title: "待并入戊", detail: "戊原完整要求", status: "pending" },
      ]);
      const before = f.paseo.readDoc("agent-a");
      const reject = async (items: unknown[], contains: string[]) => {
        const result = await f.callUpsert("agent-a", items);
        expect(result.isError, JSON.stringify(items)).toBe(true);
        for (const text of contains) expect(result.structuredContent.error).toContain(text);
        expect(f.paseo.readDoc("agent-a")).toEqual(before);
      };
      // 目标不存在。
      await reject([{ id: "R2", mergedInto: "R99" }, { id: "R99", detail: "幽灵" }], ["R99", "不存在"]);
      // 自并。
      await reject([{ id: "R2", mergedInto: "R2" }], ["R2", "自身"]);
      // 关联到已关闭目标（即使同批给目标写 detail 也不能并入已关闭项）。
      await reject([{ id: "R2", mergedInto: "R4" }, { id: "R4", detail: "试图复活已完成目标" }], ["R4", "已关闭"]);
      // 目标 detail 未在同一批更新（缺目标条目 / 只改 doneWhen / detail 纯空白）。
      await reject([{ id: "R2", mergedInto: "R1" }], ["R1", "detail"]);
      await reject([{ id: "R2", mergedInto: "R1" }, { id: "R1", doneWhen: "只改判据" }], ["R1", "detail"]);
      await reject([{ id: "R2", mergedInto: "R1" }, { id: "R1", detail: "   " }], ["R1", "detail"]);
      // 两项成环（只传合并关系也必须在校验阶段拒绝）。
      await reject([{ id: "R1", mergedInto: "R2" }, { id: "R2", mergedInto: "R1" }], ["成环"]);
      // 三项成环。
      await reject([{ id: "R1", mergedInto: "R2" }, { id: "R2", mergedInto: "R3" }, { id: "R3", mergedInto: "R1" }], ["成环"]);
      // 链式：R2→R1 同时 R1→R3，R1 作为目标自身已被并入 → 拒绝整批（含同批看似合法的 R3 detail 更新也不落盘）。
      await reject([{ id: "R2", mergedInto: "R1" }, { id: "R1", mergedInto: "R3" }, { id: "R3", detail: "链式合并后的要求" }], ["R1", "已被并入"]);
      // 被并入项合并时不可夹带改写原文/历史/状态。
      await reject([{ id: "R2", mergedInto: "R1", changeNote: "试图覆盖历史" }, { id: "R1", detail: "目标新要求" }], ["R2", "合并", "保留"]);

      // 建立真实“已被并入”的目标：先合法把 R5 并入 R1。
      const ok = await f.callUpsert("agent-a", [{ id: "R5", mergedInto: "R1" }, { id: "R1", detail: "甲+戊合并后的完整要求", doneWhen: "合并判据" }]);
      expect(ok.isError).toBeUndefined();
      const afterMerge = f.paseo.readDoc("agent-a");
      // 再尝试把 R2 并入已是被并入项的 R5 → 拒绝零写入。
      const intoMerged = await f.callUpsert("agent-a", [{ id: "R2", mergedInto: "R5" }, { id: "R5", detail: "试图把已并入项当目标" }]);
      expect(intoMerged.isError).toBe(true);
      expect(intoMerged.structuredContent.error).toContain("R5");
      expect(intoMerged.structuredContent.error).toMatch(/已被并入|已并入/);
      expect(f.paseo.readDoc("agent-a")).toEqual(afterMerge);
    } finally { await f.dispose(); }
  });

  it("被并入项不可直接改内容/状态/再并入；清空 mergedInto 拆回原状态，原文/判据/历史完整，之后可正常更新", async () => {
    const f = await cardFixture("r67-unmerge-");
    try {
      await f.callUpsert("agent-a", [{ id: "R2", mergedInto: "R1" }, { id: "R1", detail: "合并后目标完整要求", doneWhen: "合并后判据" }]);
      const mergedDoc = f.paseo.readDoc("agent-a");
      for (const items of [
        [{ id: "R2", detail: "篡改原要求" }],
        [{ id: "R2", title: "篡改标题" }],
        [{ id: "R2", status: "in_progress" }],
        [{ id: "R2", changeNote: "篡改历史" }],
        [{ id: "R2", doneWhen: "篡改判据" }],
        [{ id: "R2", area: "other" }],
        [{ id: "R2", mergedInto: "R1" }],
      ]) {
        const rejected = await f.callUpsert("agent-a", items);
        expect(rejected.isError, JSON.stringify(items)).toBe(true);
        expect(rejected.structuredContent.error).toContain("R2");
        expect(rejected.structuredContent.error).toMatch(/已并入|拆回/);
        expect(f.paseo.readDoc("agent-a")).toEqual(mergedDoc);
      }
      // 拆回：清空 mergedInto（空串），恢复并入前的 waiting 原状态；原内容与历史分毫不变。
      const unmerged = await f.callUpsert("agent-a", [{ id: "R2", mergedInto: "" }]);
      expect(unmerged.isError).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      const restored = doc.items[1]!;
      expect(restored).toMatchObject({
        id: "R2", status: "waiting", title: "卡片样式：与宿主主题一致", detail: "被并入原文B：浅深主题、滚动条、选择态全部保留",
        doneWhen: "浅深主题可读性达标", latestNote: "被并入历史SH", size: "small", remaining: "样式回归", area: "session-workbench", batch: "v0.3.2",
      });
      expect("mergedInto" in restored).toBe(false);
      expect("mergedFromStatus" in restored).toBe(false);
      expect(unmerged.structuredContent.summary).toMatchObject({ total: 2, activeTotal: 2, waiting: 1, merged: 0, cancelled: 0 });
      expect(unmerged.structuredContent.openIds).toEqual(["R1", "R2"]);
      // 拆回后可以正常更新内容；目标仍保留 AI 写的合并后完整要求，不因拆回丢内容。
      const edited = await f.callUpsert("agent-a", [{ id: "R2", remaining: "重新独立推进", changeNote: "拆回后独立维护" }]);
      expect(edited.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[0]).toMatchObject({ detail: "合并后目标完整要求", doneWhen: "合并后判据" });
      expect(f.paseo.readDoc("agent-a")!.items[1]).toMatchObject({ status: "waiting", remaining: "重新独立推进", latestNote: "拆回后独立维护" });

      // 第二次合并后用 null 清空同样拆回；并入前为 in_progress 也能恢复原状态。
      const again = await f.callUpsert("agent-a", [{ id: "R2", mergedInto: "R1" }, { id: "R1", detail: "再次合并后的目标要求" }]);
      expect(again.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[1]!.mergedInto).toBe("R1");
      const restoredAgain = await f.callUpsert("agent-a", [{ id: "R2", mergedInto: null }]);
      expect(restoredAgain.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[1]!.status).toBe("waiting");
    } finally { await f.dispose(); }
  });

  it("拆回原状态覆盖 in_progress/waiting；clearClosed 保留已并入来源供查询，只清 done/cancelled", async () => {
    const f = await fixture("r67-clear-merged-");
    try {
      await f.callUpsert("agent-a", [
        { title: "目标", detail: "目标原文", status: "in_progress", doneWhen: "目标判据" },
        { title: "并入源", detail: "源原文", status: "in_progress", area: "p-core", batch: "v1" },
        { title: "独立完成", status: "done", doneWhen: "已达成" },
        { title: "独立取消", status: "cancelled" },
      ]);
      const merged = await f.callUpsert("agent-a", [{ id: "R2", mergedInto: "R1" }, { id: "R1", detail: "合并后完整要求", doneWhen: "合并后判据" }]);
      expect(merged.isError).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items[1]).toMatchObject({ status: "cancelled", mergedInto: "R1" });
      // 清理只移除 done R3 / cancelled R4，保留未完成与已并入来源 R2。
      const cleared = await f.callControl("agent-a", "clear_closed");
      expect(cleared.visible).toBe(true);
      expect(cleared.items.map(entry => entry.id)).toEqual(["R1", "R2"]);
      expect(cleared.summary).toMatchObject({ total: 2, activeTotal: 1, done: 0, cancelled: 0, merged: 1 });
      expect(cleared.items.find(entry => entry.id === "R2")).toMatchObject({ mergedInto: "R1", detail: "源原文", status: "cancelled" });
      expect(f.paseo.readDoc("agent-a")!.items.find(entry => entry.id === "R2")!.detail).toBe("源原文");
      expect(clearableRequirementCount(cleared)).toBe(0);
      // 再次 clear_closed 无可清理项：幂等不写入。
      const writes = f.paseo.calls.setMetadata.length;
      await f.callControl("agent-a", "clear_closed");
      expect(f.paseo.calls.setMetadata.length).toBe(writes);
      // 面板手动 set_status 也不可改已并入项，更不能把它当作可清理取消项。
      await expect(f.setStatus("agent-a", "R2", "done")).rejects.toThrow(/已并入|拆回/);
      expect(f.paseo.readDoc("agent-a")!.items[1]!.status).toBe("cancelled");
      // 清理后仍可拆回，恢复并入前的 in_progress 原状态，原文/判据/历史/批次字段完整。
      const unmerged = await f.callUpsert("agent-a", [{ id: "R2", mergedInto: "" }]);
      expect(unmerged.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[1]).toMatchObject({ status: "in_progress", title: "并入源", detail: "源原文", area: "p-core", batch: "v1" });
      expect("mergedInto" in f.paseo.readDoc("agent-a")!.items[1]!).toBe(false);
    } finally { await f.dispose(); }
  });
});

describe("R67 依赖改指与同批排序", () => {
  it("其他需求 blockedBy 指向被并入项自动改指目标并保留依据；目标自身因此指向自身则移除并记历史", async () => {
    const f = await fixture("r67-redirect-");
    try {
      await f.callUpsert("agent-a", [
        { title: "续跑新规则目标", detail: "目标原要求", status: "pending", size: "medium", remaining: "合并状态机", changeNote: "目标历史" },
        { title: "续跑状态机重复项", detail: "状态机原文", status: "pending", size: "large", remaining: "将被并入", changeNote: "状态机历史SH" },
        { title: "等待状态机的小项", detail: "", status: "pending", size: "small", remaining: "等状态机接口", blockedBy: [{ id: "R2", evidence: "接口 onTurnAfter 状态机落盘" }] },
        { title: "等待状态机的另一项", detail: "", status: "pending", size: "small", remaining: "等状态机回归", blockedBy: [{ id: "R2", evidence: "改同一处代码：server/goal/engine.ts" }] },
        { title: "已完成但历史上曾等待状态机", detail: "历史完成项原文", status: "done", doneWhen: "早已达成", blockedBy: [{ id: "R2", evidence: "历史依赖依据" }] },
      ]);
      // 目标 R1 自己也在等 R2（合并后应指向自身→移除记历史）。
      await f.callUpsert("agent-a", [{ id: "R1", blockedBy: [{ id: "R2", evidence: "目标原本等待重复项完成" }] }]);
      const before = f.paseo.readDoc("agent-a")!;
      const merged = await f.callUpsert("agent-a", [
        { id: "R2", mergedInto: "R1" },
        { id: "R1", detail: "续跑新规则：合并状态机后的完整要求", doneWhen: "合并后状态机回归通过", changeNote: "已并入R2" },
      ]);
      expect(merged.isError).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      const target = doc.items[0]!, source = doc.items[1]!, waiterA = doc.items[2]!, waiterB = doc.items[3]!, closedWaiter = doc.items[4]!;
      expect(source).toMatchObject({ status: "cancelled", mergedInto: "R1", detail: "状态机原文", latestNote: "状态机历史SH" });
      expect(target).toMatchObject({ status: "pending", detail: "续跑新规则：合并状态机后的完整要求", doneWhen: "合并后状态机回归通过" });
      // R1 自身不再等待已并入的 R2（改指后指向自身被移除），并在历史里记一条。
      expect("blockedBy" in target).toBe(false);
      expect(target.latestNote).toContain("R2");
      expect(target.latestNote).toContain("并入");
      expect(target.latestNote).toContain("移除");
      expect(target.latestNote).not.toContain("目标历史"); // 目标历史本就被本次 changeNote 覆写为新要求；合并说明保留
      // 其他等待者改指目标 R1，evidence 原样保留，状态/原文不动，并在历史记一条。
      expect(waiterA.blockedBy).toEqual([{ id: "R1", evidence: "接口 onTurnAfter 状态机落盘" }]);
      expect(waiterB.blockedBy).toEqual([{ id: "R1", evidence: "改同一处代码：server/goal/engine.ts" }]);
      expect(waiterA).toMatchObject({ status: "pending", title: "等待状态机的小项", remaining: "等状态机接口" });
      expect(waiterB.status).toBe("pending");
      expect(waiterA.revision).toBe(before.items[2]!.revision + 1);
      expect(waiterB.revision).toBe(before.items[3]!.revision + 1);
      expect(waiterA.latestNote).toContain("R2");
      expect(waiterA.latestNote).toContain("R1");
      expect(waiterA.latestNote).toContain("并入");
      expect(waiterB.latestNote).toContain("改指");
      // 已结束但未并入的等待者同样改指目标并保留依据/历史，不保留指向已并入项的悬空引用。
      expect(closedWaiter).toMatchObject({ status: "done", detail: "历史完成项原文", doneWhen: "早已达成", revision: before.items[4]!.revision + 1 });
      expect(closedWaiter.blockedBy).toEqual([{ id: "R1", evidence: "历史依赖依据" }]);
      expect(closedWaiter.latestNote).toContain("R2");
      expect(closedWaiter.latestNote).toContain("R1");
      expect(closedWaiter.latestNote).toContain("并入");
      // 目标成为可推进；等待者改等目标仍被阻塞，不误报依赖已解除可开工。
      expect(merged.structuredContent.summary).toMatchObject({ total: 5, pending: 3, done: 1, activeTotal: 4, cancelled: 0, merged: 1 });
      expect(sortRequirements(doc.items).map(entry => entry.id)).toEqual(["R1", "R3", "R4", "R5", "R2"]);
      expect(merged.structuredContent.openIds).toEqual(["R1", "R3", "R4"]);
      expect(merged.structuredContent.next).toEqual({ id: "R1", title: "续跑新规则目标", remaining: "合并状态机" });
      expect(merged.structuredContent.nudges.some((text: string) => text.includes("依赖已解除") && (text.includes("R3") || text.includes("R4")))).toBe(false);
      // 改指后目标关闭：依赖自动解除流程仍照常作用于改指后的等待者。
      await f.callUpsert("agent-a", [{ id: "R1", status: "done" }]);
      const afterDone = f.paseo.readDoc("agent-a")!;
      expect("blockedBy" in afterDone.items[2]!).toBe(false);
      expect("blockedBy" in afterDone.items[3]!).toBe(false);
    } finally { await f.dispose(); }
  });

  it("改指去重：本就等待目标又等待被并入项时只保留一个目标引用，仍保持阻塞", async () => {
    const f = await fixture("r67-redirect-dedupe-");
    try {
      await f.callUpsert("agent-a", [
        { title: "目标", detail: "目标原要求", status: "pending" },
        { title: "来源", detail: "来源原要求", status: "pending" },
        { title: "同时等两项", status: "pending", remaining: "等目标与来源", blockedBy: [{ id: "R1", evidence: "已有目标依据" }] },
      ]);
      await f.callUpsert("agent-a", [{ id: "R3", blockedBy: [{ id: "R1", evidence: "已有目标依据" }, { id: "R2", evidence: "来源并入依据" }] }]);
      const merged = await f.callUpsert("agent-a", [{ id: "R2", mergedInto: "R1" }, { id: "R1", detail: "合并后要求" }]);
      expect(merged.isError).toBeUndefined();
      const waiter = f.paseo.readDoc("agent-a")!.items[2]!;
      expect(waiter.blockedBy).toHaveLength(1);
      expect(waiter.blockedBy![0]!.id).toBe("R1");
      expect(["已有目标依据", "来源并入依据"]).toContain(waiter.blockedBy![0]!.evidence);
      expect(waiter.status).toBe("pending");
      // R1 可推进在前；R3 仍被 R1 阻塞在后；已并入的 R2 沉底。
      expect(sortRequirements(f.paseo.readDoc("agent-a")!.items).map(entry => entry.id)).toEqual(["R1", "R3", "R2"]);
    } finally { await f.dispose(); }
  });

  it("同批不改变按剩余工作量的排序：batch/area 不参与比较；同批小项仍先于大项，合并沉底", () => {
    const base = [
      item({ id: "R1", title: "大项同批", size: "large", status: "pending", area: "session-workbench", batch: "v0.3.3" }),
      item({ id: "R2", title: "中项他批", size: "medium", status: "pending", area: "session-workbench", batch: "v0.3.4" }),
      item({ id: "R3", title: "小项同批", size: "small", status: "pending", area: "session-workbench", batch: "v0.3.3" }),
      item({ id: "R4", title: "中项同批已开始", size: "medium", status: "in_progress", area: "session-workbench", batch: "v0.3.3" }),
      item({ id: "R5", title: "大项已并入小项", size: "large", status: "cancelled", mergedInto: "R3", area: "session-workbench", batch: "v0.3.3" }),
      item({ id: "R6", title: "等待中同批小项", size: "small", status: "waiting", area: "session-workbench", batch: "v0.3.3" }),
      item({ id: "R7", title: "同批小项但被阻塞", size: "small", status: "pending", area: "session-workbench", batch: "v0.3.3", blockedBy: [{ id: "R1", evidence: "接口 X" }] }),
    ];
    // 与不带任何合并/编批字段的同形清单排序逐项一致（batch/area/mergedInto 不改变可推进项顺序）。
    const bare = base.map(entry => {
      const copy: RequirementItem = { ...entry };
      delete copy.area; delete copy.batch; delete copy.mergedInto;
      return copy;
    });
    // 可推进：小 R3 → 中（已开始 R4 先于未开始 R2）→ 大 R1；后段：被阻塞/等用户小项按编号 R6、R7；已并入 R5 沉底。
    const expected = ["R3", "R4", "R2", "R1", "R6", "R7", "R5"];
    expect(sortRequirements(base).map(entry => entry.id)).toEqual(expected);
    expect(sortRequirements(bare).map(entry => entry.id)).toEqual(expected);
    // 同批的 R3 小项第一，绝不被同批大项 R1 拖后；同批 R6 waiting 仍在可推进之后。
    expect(sortRequirements(base).slice(0, 4).map(entry => entry.id)).toEqual(["R3", "R4", "R2", "R1"]);
  });
});
