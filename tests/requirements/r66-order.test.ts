import { afterEach, describe, expect, it, vi } from "vitest";
import {
  requirementBriefItemSchema,
  requirementItemSchema,
  requirementSessionSchema,
  type RequirementItem,
  type RequirementStatus,
} from "../../shared/contracts";
import {
  AUTO_UNBLOCK_NOTE_PREFIX,
  computeRequirementNudges,
  formatOpenRequirementsIndex,
  nextRequirement,
  openRequirementIds,
  partitionRequirements,
  sortRequirements,
  toRequirementBriefItem,
} from "../../shared/requirements";
import { cleanupFixtureRoots, fixture, seedActiveChoiceCard } from "./helpers";

/**
 * 派单 169（R66）回归：需求清单按剩余工作量排序、依赖必须有代码依据、
 * 被等需求关闭后自动解除、一次只提示下一个该关闭哪项、返回与提醒精简。
 *
 * 夹具取自 R46～R65 的真实形态：多选卡片（小、已开始、只差发版）、续跑重构（大）、
 * 侧边栏/灵动岛、目标状态机、SDK/门禁同步、错误漏斗等混合清单。
 */

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupFixtureRoots();
});

const item = (patch: Partial<RequirementItem> = {}): RequirementItem => ({
  id: "R1", title: "需求", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1, ...patch,
});

const dep = (id: string, evidence = `改同一处代码：server/${id}.ts`) => ({ id, evidence });

describe("R66 契约：新字段可选、旧数据兼容、未知字段不丢", () => {
  it("新字段全部可选：旧条目/旧文档无这些字段照常解析；合法边界通过", () => {
    expect(requirementItemSchema.safeParse(item()).success).toBe(true);
    const full = item({
      size: "small",
      remaining: "只差发版",
      blockedBy: [dep("R2")],
      userPriority: true,
      userPriorityReason: "用户说先做这个",
    });
    expect(requirementItemSchema.safeParse(full).success).toBe(true);
    expect(requirementItemSchema.safeParse(item({ remaining: "x".repeat(120) })).success).toBe(true);
    expect(requirementItemSchema.safeParse(item({ remaining: "x".repeat(121) })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ blockedBy: [{ id: "R2", evidence: "x".repeat(200) }] })).success).toBe(true);
    expect(requirementItemSchema.safeParse(item({ blockedBy: [{ id: "R2", evidence: "x".repeat(201) }] })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ blockedBy: [{ id: "R2", evidence: "" }] })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ blockedBy: [{ id: "R2" } as never] })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ size: "huge" as never })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ userPriority: "yes" as never })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ userPriorityReason: "x".repeat(301) })).success).toBe(false);
    const legacyDoc = {
      version: 1, agentId: "agent-a", nextSeq: 3, archivedAt: null, updatedAt: 5,
      items: [
        { id: "R1", title: "旧待办", detail: "正文", status: "pending", revision: 1, createdAt: 1, updatedAt: 5 },
        { id: "R2", title: "旧进行中", detail: "", status: "in_progress", revision: 4, staleTurns: 9, createdAt: 1, updatedAt: 5 },
      ],
    };
    expect(requirementSessionSchema.safeParse(legacyDoc).success).toBe(true);
  });

  it("未知字段不丢：文档顶层、条目与依赖项的未来字段经解析/回显/写回仍保留，精简回显不泄漏", () => {
    const raw = {
      version: 1, agentId: "agent-a", nextSeq: 2, archivedAt: null, updatedAt: 5,
      futureDoc: { schema: 2, flags: ["x"] },
      items: [{
        id: "R1", title: "未来条目", detail: "很长的正文".repeat(20), status: "pending", revision: 1, createdAt: 1, updatedAt: 5,
        futureItem: { nested: true, n: 7 },
        blockedBy: [{ id: "R2", evidence: "接口 POST /x", futureDep: "keep-me" }],
      }],
    };
    const parsed = requirementSessionSchema.parse(raw) as any;
    expect(parsed.futureDoc).toEqual({ schema: 2, flags: ["x"] });
    expect(parsed.items[0].futureItem).toEqual({ nested: true, n: 7 });
    expect(parsed.items[0].blockedBy[0].futureDep).toBe("keep-me");
    const brief = toRequirementBriefItem(parsed.items[0]) as any;
    expect("futureItem" in brief).toBe(false);
    expect("detail" in brief).toBe(false);
    expect("futureDep" in brief.blockedBy[0]).toBe(false);
  });
});

describe("R66 纯排序：唯一实现", () => {
  it("可推进在前，被阻塞与等用户在后；可推进按 用户指定优先→剩余工作量小到大→已开始先于未开始→编号", () => {
    const items: RequirementItem[] = [
      item({ id: "R1", size: "small" }),
      item({ id: "R2", size: "large" }),
      item({ id: "R3", size: "medium", status: "in_progress" }),
      item({ id: "R4", size: "medium", userPriority: true, userPriorityReason: "用户要求先做" }),
      item({ id: "R5", size: "small", status: "waiting" }),
      item({ id: "R6", size: "large", blockedBy: [dep("R1")] }),
      item({ id: "R7", size: "small", status: "in_progress", blockedBy: [dep("R1")] }),
      item({ id: "R8" }), // 未填大小按 medium
      item({ id: "R9", size: "small", userPriority: true, userPriorityReason: "用户点名优先" }),
      item({ id: "R10", size: "small", status: "done" }),
      item({ id: "R11", size: "small", status: "cancelled" }),
    ];
    const snapshot = JSON.stringify(items);
    const sorted = sortRequirements(items);
    expect(sorted.map(entry => entry.id)).toEqual(["R9", "R4", "R1", "R3", "R8", "R2", "R7", "R5", "R6", "R10", "R11"]);
    expect(JSON.stringify(items)).toBe(snapshot);
    const { open, closed } = partitionRequirements(items);
    expect(open.map(entry => entry.id)).toEqual(["R9", "R4", "R1", "R3", "R8", "R2", "R7", "R5", "R6"]);
    expect(closed.map(entry => entry.id)).toEqual(["R10", "R11"]);
  });

  it("编号按数值升序（R2 在 R10 前）；同键稳定；被关闭需求不计为阻塞", () => {
    const items = [
      item({ id: "R10", size: "small" }),
      item({ id: "R2", size: "small" }),
      item({ id: "R3", size: "small", blockedBy: [dep("R9")] }),
      item({ id: "R9", status: "done" }),
      item({ id: "R4", size: "small", blockedBy: [dep("R9")] }),
    ];
    // R3 等待的 R9 已关闭 → 不构成生效阻塞，R3 与 R4 同为可推进小项，按数值编号排在 R4 之后、R10 之前。
    expect(sortRequirements(items).map(entry => entry.id)).toEqual(["R2", "R3", "R4", "R10", "R9"]);
  });

  it("next：取排序第一的已开始项；没有则取排序第一的可推进项；全被阻塞/等用户时为 null", () => {
    const started = [
      item({ id: "R1", size: "small", remaining: "补测试" }),
      item({ id: "R2", size: "large", status: "in_progress", remaining: "重写引擎" }),
      item({ id: "R3", size: "medium", status: "in_progress", remaining: "接线" }),
    ];
    // 排序：R1(small pending)、R3(medium in_progress)、R2(large in_progress)；第一个已开始项是 R3。
    expect(nextRequirement(started)).toEqual({ id: "R3", title: "需求", remaining: "接线" });
    expect(nextRequirement([
      item({ id: "R1", size: "large", remaining: "大" }),
      item({ id: "R2", size: "small", remaining: "小" }),
      item({ id: "R3", size: "small", status: "waiting", remaining: "等用户" }),
    ])).toEqual({ id: "R2", title: "需求", remaining: "小" });
    expect(nextRequirement([
      item({ id: "R1", status: "waiting", remaining: "等用户" }),
      item({ id: "R2", size: "small", blockedBy: [dep("R1")], remaining: "被阻塞" }),
    ])).toBeNull();
    // 旧条目无 remaining：字段仍存在，回退为空串。
    expect(nextRequirement([item({ id: "R5", title: "旧条目" })])).toEqual({ id: "R5", title: "旧条目", remaining: "" });
    expect(nextRequirement([])).toBeNull();
  });

  it("openRequirementIds 按新排序输出未关闭编号；partition 与 sort 共用同一顺序", () => {
    const items = [
      item({ id: "R1", size: "large" }),
      item({ id: "R2", size: "small", userPriority: true, userPriorityReason: "先做" }),
      item({ id: "R3", size: "small", blockedBy: [dep("R1")] }),
      item({ id: "R4", status: "done" }),
    ];
    expect(openRequirementIds(items)).toEqual(["R2", "R1", "R3"]);
    expect(sortRequirements(items).filter(entry => entry.status !== "done" && entry.status !== "cancelled").map(entry => entry.id))
      .toEqual(openRequirementIds(items));
  });
});

describe("R66 提醒精简：只保留可执行三类，最多 3 条", () => {
  it("取消停滞与膨胀提醒：staleTurns 再大、detail/revision 再高也不提醒；数据仍可读取", () => {
    const noisy = [
      item({ id: "R1", status: "in_progress", staleTurns: 99, doneWhen: "已达成即关", detail: "x".repeat(2000), revision: 12 }),
      item({ id: "R2", status: "in_progress", staleTurns: 999, doneWhen: "判据", detail: "x".repeat(3000), revision: 30 }),
    ];
    expect(computeRequirementNudges(noisy)).toEqual([]);
    const brief = toRequirementBriefItem(noisy[0]!) as any;
    expect("staleTurns" in brief).toBe(false);
    expect(requirementItemSchema.safeParse(noisy[0]).success).toBe(true);
    expect(requirementBriefItemSchema.safeParse(brief).success).toBe(true);
  });

  it("顺序不合理：把较大需求标为 in_progress 时，列出可推进、更小、尚未开始的编号，要求立即并行或写明原因", () => {
    const base = [
      item({ id: "R1", size: "small", status: "pending", title: "多选卡片发版" }),
      item({ id: "R2", size: "medium", status: "pending", title: "侧边栏状态" }),
      item({ id: "R3", size: "small", status: "pending", blockedBy: [dep("R4")], title: "被阻塞的小项" }),
      item({ id: "R4", size: "large", status: "pending", title: "大前置" }),
      item({ id: "R5", size: "small", status: "waiting", title: "等用户的小项" }),
      item({ id: "R6", size: "large", status: "in_progress", title: "续跑重构" }),
    ];
    const nudges = computeRequirementNudges(base, { markedInProgressIds: new Set(["R6"]) });
    const order = nudges.filter(text => text.includes("R6") && text.includes("并行"));
    expect(order).toHaveLength(1);
    expect(order[0]).toContain("R1");
    expect(order[0]).toContain("R2");
    expect(order[0]).not.toContain("R3");
    expect(order[0]).not.toContain("R5");
    expect(order[0]).toContain("changeNote");
    // 标小项自身或未标 in_progress 不触发顺序提醒。
    const markedSmall = base.map(entry => entry.id === "R1" ? { ...entry, status: "in_progress" as const } : entry);
    expect(computeRequirementNudges(markedSmall, { markedInProgressIds: new Set(["R1"]) }).some(text => text.includes("并行"))).toBe(false);
    expect(computeRequirementNudges(base, { markedInProgressIds: new Set() }).some(text => text.includes("并行"))).toBe(false);
    // 仅更新备注不重新标 in_progress：不重复提醒；list 无批次参数时按现状评估。
    expect(computeRequirementNudges(base).some(text => text.includes("R6") && text.includes("并行"))).toBe(true);
  });

  it("依赖已解除可以开工：只提醒真正恢复可推进的等待者；仍有其他阻塞或等用户时不误报", () => {
    const items = [
      item({ id: "R1", status: "pending", remaining: "做多选卡片", blockedBy: undefined }),
      item({ id: "R2", status: "pending", blockedBy: [dep("R3")] }),
      item({ id: "R3", status: "waiting" }),
    ];
    const released = new Map([["R1", ["R9"]], ["R2", ["R9"]], ["R3", ["R9"]]]);
    const nudges = computeRequirementNudges(items, { releasedBy: released });
    const release = nudges.filter(text => text.includes("开工"));
    expect(release).toHaveLength(1);
    expect(release[0]).toContain("R1");
    expect(release[0]).toContain("依赖已解除");
    // 自动解除后在 latestNote 留下历史；后续 requirement_list 仍能据此提醒开工。
    const persisted = [item({ id: "R7", status: "pending", latestNote: `${AUTO_UNBLOCK_NOTE_PREFIX}R3（已完成）已关闭，已自动移除 blockedBy。现在可以开工。` })];
    expect(computeRequirementNudges(persisted).some(text => text.includes("R7") && text.includes("依赖已解除"))).toBe(true);
    expect(computeRequirementNudges(persisted).some(text => text.includes("R2"))).toBe(false);
  });

  it("doneWhen 缺失仅对 in_progress；提醒总数封顶 3 条且顺序确定", () => {
    const missing = Array.from({ length: 5 }, (_, index) => item({ id: `R${index + 1}`, status: "in_progress", title: `在办${index + 1}` }));
    expect(computeRequirementNudges([item({ status: "pending" }), item({ id: "R2", status: "waiting" })])).toEqual([]);
    const five = computeRequirementNudges(missing);
    expect(five).toHaveLength(3);
    expect(five.every(text => text.includes("doneWhen"))).toBe(true);
    const mixed = computeRequirementNudges([
      item({ id: "R1", size: "small", status: "pending" }),
      item({ id: "R2", size: "large", status: "in_progress", title: "大在办" }),
      item({ id: "R3", size: "large", status: "in_progress", title: "大在办二" }),
      item({ id: "R4", size: "large", status: "in_progress", title: "大在办三", doneWhen: "判据" }),
    ], { markedInProgressIds: new Set(["R2", "R3"]) });
    expect(mixed).toHaveLength(3);
    expect(mixed[0]).toContain("并行");
    // 优先级：先两条顺序提醒（R2、R3 各一条），第 3 条才是 doneWhen 缺失提醒。
    expect(mixed.filter(text => text.includes("顺序提醒"))).toHaveLength(2);
    expect(mixed.filter(text => text.includes("doneWhen"))).toHaveLength(1);
    expect(mixed[2]).toContain("R2");
    expect(mixed.every(text => !text.includes("停滞") && !text.includes("膨胀"))).toBe(true);
  });
});

describe("R66 未关闭索引块：新排序、精简字段", () => {
  it("每项一行：编号、标题、大小、还差什么、等谁；按新排序；不再输出 doneWhen、停滞数、备注与依据", () => {
    const items = [
      item({ id: "R1", title: "续跑重构", size: "large", status: "pending", remaining: "重写状态机", doneWhen: "DONE_WHEN_SENTINEL", staleTurns: 77, latestNote: "NOTE_SENTINEL" }),
      item({ id: "R2", title: "多选卡片发版", size: "small", status: "in_progress", remaining: "只差发版与实测" }),
      item({ id: "R3", title: "需求排序", size: "medium", status: "pending", remaining: "等代码依据", blockedBy: [{ id: "R1", evidence: "EVIDENCE_SENTINEL 改同一处代码：server/goal/engine.ts" }] }),
      item({ id: "R4", title: "旧数据条目", status: "pending" }),
      item({ id: "R5", title: "等用户拍板", size: "small", status: "waiting", remaining: "等确认" }),
      item({ id: "R6", title: "已完成", status: "done" }),
    ];
    const output = formatOpenRequirementsIndex(items)!;
    const lines = output.split("\n").filter(line => line.startsWith("- "));
    expect(lines.map(line => line.split(" | ")[0]!.replace(/^- /, ""))).toEqual(["R2", "R4", "R1", "R5", "R3"]);
    expect(lines[0]).toContain("多选卡片发版");
    expect(lines[0]).toContain("small");
    expect(lines[0]).toContain("只差发版与实测");
    expect(lines[1]).toContain("medium"); // 旧数据未填大小按默认 medium
    expect(lines[1]).toContain("未填写");
    expect(lines[3]).toContain("等：用户");
    expect(lines[4]).toContain("等：R1");
    expect(output).not.toContain("DONE_WHEN_SENTINEL");
    expect(output).not.toContain("完成标准");
    expect(output).not.toContain("NOTE_SENTINEL");
    expect(output).not.toContain("EVIDENCE_SENTINEL");
    expect(output).not.toContain("停滞");
    expect(output).toContain("共 5 条");
  });

  it("默认上限 12 条按新排序截断；溢出指引保留工具禁用边界", () => {
    const items = Array.from({ length: 14 }, (_, index) => item({
      id: `R${index + 1}`, title: `需求${index + 1}`, size: index === 13 ? "small" : "large", status: "pending",
    }));
    const output = formatOpenRequirementsIndex(items)!;
    const lines = output.split("\n").filter(line => line.startsWith("- "));
    expect(lines).toHaveLength(12);
    expect(lines[0]).toContain("R14");
    expect(output).toContain("其余 2 条");
    expect(output).toContain("requirement_list");
    expect(formatOpenRequirementsIndex(items, { allowToolHints: false })!).not.toContain("requirement_list");
    expect(formatOpenRequirementsIndex([])).toBeUndefined();
  });
});

describe("R66 requirement_upsert 新字段、精简返回与校验", () => {
  it("新字段保存/更新/清除语义；upsert 只返回本次改动条目，带 summary/openIds/next/必要提醒", async () => {
    const f = await fixture("r66-upsert-fields-");
    try {
      const created = await f.callUpsert("agent-a", [
        { title: "多选卡片发版", status: "in_progress", size: "small", remaining: "  只差发版与实测  ", doneWhen: "v0.3.2 实测通过即关", changeNote: "已合入待发" },
        { title: "续跑重构", size: "large", remaining: "重写引擎状态机", doneWhen: "目标状态机全量测试通过" },
        { title: "用户点名先做", size: "medium", userPriority: true, userPriorityReason: "  用户说先把这个做完  " },
      ]);
      expect(created.isError).toBeUndefined();
      const c = created.structuredContent;
      expect(c.createdIds).toEqual(["R1", "R2", "R3"]);
      expect(c.items.map((entry: any) => entry.id)).toEqual(["R3", "R1", "R2"]);
      expect(c.items.find((entry: any) => entry.id === "R1")).toMatchObject({ size: "small", remaining: "只差发版与实测", doneWhen: "v0.3.2 实测通过即关" });
      expect(c.items.find((entry: any) => entry.id === "R3")).toMatchObject({ userPriority: true, userPriorityReason: "用户说先把这个做完" });
      expect(c.next).toEqual({ id: "R1", title: "多选卡片发版", remaining: "只差发版与实测" });
      expect(c.openIds).toEqual(["R3", "R1", "R2"]);
      expect(c.nudges).toEqual([]);
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items[0]).toMatchObject({ id: "R1", size: "small", remaining: "只差发版与实测" });
      expect(doc.items[1]).not.toHaveProperty("size", undefined);
      expect("detail" in c.items[0]).toBe(false);
      expect("createdAt" in c.items[0]).toBe(false);
      expect("staleTurns" in c.items[0]).toBe(false);

      // 只更新 R2：回显只含 R2，不携带未改动的 R1/R3。
      const updated = await f.callUpsert("agent-a", [{ id: "R2", size: "medium", remaining: "只剩回归测试", userPriority: true, userPriorityReason: "用户改口要先做续跑" }]);
      expect(updated.isError).toBeUndefined();
      expect(updated.structuredContent.updatedIds).toEqual(["R2"]);
      expect(updated.structuredContent.items).toHaveLength(1);
      expect(updated.structuredContent.items[0]).toMatchObject({ id: "R2", size: "medium", remaining: "只剩回归测试", userPriority: true });
      expect(updated.structuredContent.summary.total).toBe(3);
      expect(updated.structuredContent.next).toEqual({ id: "R1", title: "多选卡片发版", remaining: "只差发版与实测" });

      // 清除语义：remaining 空串删除；userPriority:false 清除优先与原话；size 可改大改小。
      const cleared = await f.callUpsert("agent-a", [
        { id: "R2", remaining: "   ", userPriority: false, size: "large" },
        { id: "R3", userPriority: false, size: "small", remaining: "" },
      ]);
      expect(cleared.isError).toBeUndefined();
      const after = f.paseo.readDoc("agent-a")!;
      expect(after.items[1]).toMatchObject({ id: "R2", size: "large", userPriority: false });
      expect("remaining" in after.items[1]!).toBe(false);
      expect("userPriorityReason" in after.items[1]!).toBe(false);
      expect("userPriorityReason" in after.items[2]!).toBe(false);
      expect("remaining" in after.items[2]!).toBe(false);
      expect(cleared.structuredContent.next).toEqual({ id: "R1", title: "多选卡片发版", remaining: "只差发版与实测" });
    } finally { await f.dispose(); }
  });

  it("校验：缺 evidence、超长、非法大小、userPriority 缺理由或无端理由一律整批拒绝零写入", async () => {
    const f = await fixture("r66-validate-fields-");
    try {
      await f.callUpsert("agent-a", [{ title: "甲" }, { title: "乙" }]);
      const before = f.paseo.readDoc("agent-a");
      const cases: Array<{ items: unknown[]; contains: string }> = [
        { items: [{ title: "合法新增" }, { title: "无依据", blockedBy: [{ id: "R1" }] }], contains: "evidence" },
        { items: [{ id: "R1", blockedBy: [{ id: "R2", evidence: "   " }] }], contains: "evidence" },
        { items: [{ id: "R1", blockedBy: [{ id: "R2", evidence: "x".repeat(201) }] }], contains: "200" },
        { items: [{ title: "超长剩余", remaining: "x".repeat(121) }], contains: "120" },
        { items: [{ id: "R1", size: "huge" }], contains: "size" },
        { items: [{ id: "R1", userPriority: true }], contains: "userPriorityReason" },
        { items: [{ id: "R1", userPriority: true, userPriorityReason: "   " }], contains: "userPriorityReason" },
        { items: [{ id: "R1", userPriorityReason: "没有要求优先" }], contains: "userPriorityReason" },
        { items: [{ id: "R1", userPriority: false, userPriorityReason: "冲突" }], contains: "userPriorityReason" },
      ];
      for (const entry of cases) {
        const result = await f.callUpsert("agent-a", entry.items);
        expect(result.isError, JSON.stringify(entry.items)).toBe(true);
        expect(result.structuredContent.error).toContain(entry.contains);
        expect(result.structuredContent.error).toContain("整批未写入");
        expect(f.paseo.readDoc("agent-a")).toEqual(before);
      }
      expect(f.paseo.calls.setMetadata).toHaveLength(1);
    } finally { await f.dispose(); }
  });

  it("校验：blockedBy 引用不存在/已关闭/自身拒绝；批量按整批结果判断（同批关闭后被引用也拒绝，同批重开可引用）", async () => {
    const f = await fixture("r66-validate-refs-");
    try {
      await f.callUpsert("agent-a", [
        { title: "待办甲", status: "pending" },
        { title: "进行乙", status: "in_progress", doneWhen: "判据" },
        { title: "已完成丙", status: "done" },
        { title: "已取消丁", status: "cancelled" },
      ]);
      const before = f.paseo.readDoc("agent-a");
      const tryReject = async (items: unknown[], contains: string[]) => {
        const result = await f.callUpsert("agent-a", items);
        expect(result.isError).toBe(true);
        for (const text of contains) expect(result.structuredContent.error).toContain(text);
        expect(f.paseo.readDoc("agent-a")).toEqual(before);
      };
      await tryReject([{ id: "R1", blockedBy: [dep("R99")] }], ["R99", "不存在"]);
      await tryReject([{ id: "R1", blockedBy: [dep("R3")] }], ["R3", "已关闭"]);
      await tryReject([{ id: "R1", blockedBy: [dep("R4")] }], ["R4", "已关闭"]);
      await tryReject([{ id: "R1", blockedBy: [dep("R1")] }], ["R1", "自身"]);
      // 同批把 R2 关闭，同时让 R1 等待 R2：整批结果里 R2 已关闭 → 拒绝整个批次（包括同批合法新增）。
      await tryReject([{ title: "合法新增不应落盘" }, { id: "R2", status: "done" }, { id: "R1", blockedBy: [dep("R2")] }], ["R2", "已关闭"]);
      // 同批把已关闭的 R3 重开为 pending 后，R1 可等待它（按整批结果判断）。
      const reopened = await f.callUpsert("agent-a", [{ id: "R3", status: "pending" }, { id: "R1", blockedBy: [dep("R3", "接口 GET /requirements")] }]);
      expect(reopened.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[0]!.blockedBy).toEqual([{ id: "R3", evidence: "接口 GET /requirements" }]);
      // 引用同批新增条目（编号按整批签发结果）也按整批结果解析。
      const withNew = await f.callUpsert("agent-a", [{ title: "新依赖项" }, { id: "R2", blockedBy: [dep("R5")] }]);
      expect(withNew.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[1]!.blockedBy).toEqual([{ id: "R5", evidence: "改同一处代码：server/R5.ts" }]);
    } finally { await f.dispose(); }
  });

  it("校验：两项、三项、同批形成的循环等待一律拒绝；无环链与解除后可推进", async () => {
    const f = await fixture("r66-validate-cycles-");
    try {
      await f.callUpsert("agent-a", [{ title: "甲", status: "pending" }, { title: "乙", status: "pending" }, { title: "丙", status: "pending" }]);
      const before = f.paseo.readDoc("agent-a");
      const two = await f.callUpsert("agent-a", [{ id: "R1", blockedBy: [dep("R2")] }, { id: "R2", blockedBy: [dep("R1")] }]);
      expect(two.isError).toBe(true);
      expect(two.structuredContent.error).toContain("循环等待");
      expect(two.structuredContent.error).toContain("R1");
      expect(two.structuredContent.error).toContain("R2");
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
      const three = await f.callUpsert("agent-a", [
        { id: "R1", blockedBy: [dep("R2")] }, { id: "R2", blockedBy: [dep("R3")] }, { id: "R3", blockedBy: [dep("R1")] },
      ]);
      expect(three.isError).toBe(true);
      expect(three.structuredContent.error).toContain("循环等待");
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
      // 一条已存在 + 同批补上反向边：整批结果成环同样拒绝，旧边也不变。
      const chain = await f.callUpsert("agent-a", [{ id: "R2", blockedBy: [dep("R1")] }]);
      expect(chain.isError).toBeUndefined();
      const snapshot = f.paseo.readDoc("agent-a");
      const closeLoop = await f.callUpsert("agent-a", [{ id: "R1", blockedBy: [dep("R2")] }]);
      expect(closeLoop.isError).toBe(true);
      expect(closeLoop.structuredContent.error).toContain("循环等待");
      expect(f.paseo.readDoc("agent-a")).toEqual(snapshot);
      expect(f.paseo.readDoc("agent-a")!.items[1]!.blockedBy).toEqual([dep("R1")]);
    } finally { await f.dispose(); }
  });

  it("工具入参 schema 收录新字段并保持严格：staleTurns 仍禁传，超限/缺依据在契约层拒收", async () => {
    const f = await fixture("r66-schema-");
    try {
      const ok = f.upsert.input.safeParse({ items: [{
        title: "x", size: "small", remaining: "还差测试", blockedBy: [{ id: "R2", evidence: "接口 POST /x" }],
        userPriority: true, userPriorityReason: "用户原话",
      }] });
      expect(ok.success).toBe(true);
      expect(f.upsert.input.safeParse({ items: [{ title: "x", size: "tiny" }] }).success).toBe(false);
      expect(f.upsert.input.safeParse({ items: [{ title: "x", remaining: "x".repeat(121) }] }).success).toBe(false);
      expect(f.upsert.input.safeParse({ items: [{ title: "x", remaining: "x".repeat(120) }] }).success).toBe(true);
      expect(f.upsert.input.safeParse({ items: [{ title: "x", blockedBy: [{ id: "R2" }] }] }).success).toBe(false);
      expect(f.upsert.input.safeParse({ items: [{ title: "x", blockedBy: [{ id: "R2", evidence: "   " }] }] }).success).toBe(false);
      expect(f.upsert.input.safeParse({ items: [{ title: "x", blockedBy: [{ id: "R2", evidence: "x".repeat(201) }] }] }).success).toBe(false);
      expect(f.upsert.input.safeParse({ items: [{ title: "x", userPriority: true, userPriorityReason: "原话" }] }).success).toBe(true);
      expect(f.upsert.input.safeParse({ items: [{ title: "x", userPriority: "yes" }] }).success).toBe(false);
      expect(f.upsert.input.safeParse({ items: [{ title: "x", staleTurns: 1 }] }).success).toBe(false);
      expect(f.upsert.input.safeParse({ items: [{ title: "x", blockedBy: [{ id: "R2", evidence: "接口", bogus: 1 }] }] }).success).toBe(false);
      expect(f.upsert.input.safeParse({ items: [{ title: "x", futureField: 1 }] }).success).toBe(false);
    } finally { await f.dispose(); }
  });
});

describe("R66 依赖自动解除与历史留痕", () => {
  async function blockedFixture(prefix: string) {
    const f = await fixture(prefix);
    await f.callUpsert("agent-a", [
      { title: "被等甲", status: "in_progress", doneWhen: "判据甲" },
      { title: "被等乙", status: "pending" },
      // R92.1 硬约束：被阻塞的等待者不可推进，R1 开工不会把更小可推进的 R3 晾着；随后 linked 再显式绑定同一依赖。
      { title: "等待者", status: "pending", size: "small", remaining: "等甲和乙", blockedBy: [dep("R1", "接口 A"), dep("R2", "改同一处代码：shared/b.ts")] },
    ]);
    const linked = await f.callUpsert("agent-a", [{ id: "R3", blockedBy: [dep("R1", "接口 A"), dep("R2", "改同一处代码：shared/b.ts")] }]);
    expect(linked.isError).toBeUndefined();
    return f;
  }

  it("被等需求 done 后自动移除对应 blockedBy 并记历史；仍有阻塞时不误报可开工，不改 status", async () => {
    const f = await blockedFixture("r66-unblock-done-");
    try {
      const before = f.paseo.readDoc("agent-a")!.items[2]!;
      expect(sortRequirements(f.paseo.readDoc("agent-a")!.items).map(entry => entry.id)).toEqual(["R1", "R2", "R3"]);
      const closed = await f.callUpsert("agent-a", [{ id: "R1", status: "done", changeNote: "实测通过" }]);
      expect(closed.isError).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      const waiter = doc.items[2]!;
      expect(waiter.status).toBe("pending");
      expect(waiter.blockedBy).toEqual([dep("R2", "改同一处代码：shared/b.ts")]);
      expect(waiter.revision).toBe(before.revision + 1);
      expect(waiter.latestNote).toContain("R1");
      expect(waiter.latestNote).toContain("已完成");
      expect(waiter.latestNote).toContain("已自动移除");
      expect(waiter.updatedAt).toBeGreaterThanOrEqual(before.updatedAt);
      // 自动解除也是本次改动：精简 items 同时含关闭项与等待者；提醒只说仍可执行的事。
      const ids = closed.structuredContent.items.map((entry: any) => entry.id);
      expect(ids).toContain("R1");
      expect(ids).toContain("R3");
      expect(closed.structuredContent.nudges.some((text: string) => text.includes("R3") && text.includes("开工"))).toBe(false);
      expect(closed.structuredContent.next).toEqual({ id: "R2", title: "被等乙", remaining: "" });
      // 仍有 R2 阻塞：R3 仍在后段，不会排到可推进的 R2 前面。
      expect(sortRequirements(doc.items).map(entry => entry.id)).toEqual(["R2", "R3", "R1"]);
    } finally { await f.dispose(); }
  });

  it("最后一项依赖取消后全部解除：恢复可推进、提醒可以开工、next 指向它而不是已完成/阻塞项", async () => {
    const f = await blockedFixture("r66-unblock-cancelled-");
    try {
      await f.callUpsert("agent-a", [{ id: "R1", status: "done" }]);
      const released = await f.callUpsert("agent-a", [{ id: "R2", status: "cancelled", changeNote: "用户撤销" }]);
      expect(released.isError).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      const waiter = doc.items[2]!;
      expect(waiter.status).toBe("pending");
      expect("blockedBy" in waiter).toBe(false);
      expect(waiter.latestNote).toContain("R2");
      expect(waiter.latestNote).toContain("已取消");
      expect(waiter.latestNote!.startsWith(AUTO_UNBLOCK_NOTE_PREFIX)).toBe(true);
      // R1(done) R2(cancelled) 关闭，R3 恢复可推进；next 回退到排序第一的可推进项 R3。
      expect(released.structuredContent.openIds).toEqual(["R3"]);
      expect(released.structuredContent.next).toEqual({ id: "R3", title: "等待者", remaining: "等甲和乙" });
      const releaseNudges = released.structuredContent.nudges.filter((text: string) => text.includes("R3") && text.includes("开工"));
      expect(releaseNudges).toHaveLength(1);
      expect(releaseNudges[0]).toContain("依赖已解除");
      // 后续 requirement_list 仍提示可开工；开始处理后 changeNote 覆盖历史，提醒消失。
      const listed = await f.callList("agent-a");
      expect(listed.structuredContent.nudges.some((text: string) => text.includes("R3") && text.includes("开工"))).toBe(true);
      expect(listed.structuredContent.items[0]).toMatchObject({ id: "R3", status: "pending" });
      await f.callUpsert("agent-a", [{ id: "R3", status: "in_progress", changeNote: "已开工" }]);
      expect((await f.callList("agent-a")).structuredContent.nudges.some((text: string) => text.includes("开工"))).toBe(false);
    } finally { await f.dispose(); }
  });

  it("面板手动 set_status 关单同样自动解除：等待者移除引用、记历史、不改状态；RPC 后 list 可提示开工", async () => {
    const f = await blockedFixture("r66-unblock-setstatus-");
    try {
      await f.setStatus("agent-a", "R1", "done");
      await f.setStatus("agent-a", "R2", "cancelled");
      const doc = f.paseo.readDoc("agent-a")!;
      const waiter = doc.items[2]!;
      expect(waiter.status).toBe("pending");
      expect("blockedBy" in waiter).toBe(false);
      expect(waiter.revision).toBe(4);
      expect(waiter.latestNote).toMatch(/R2.*已取消/);
      const view = await f.callControl("agent-a");
      expect(view.items.find(entry => entry.id === "R3")!.blockedBy).toBeUndefined();
      expect(view.summary).toMatchObject({ done: 1, cancelled: 1, pending: 1 });
      const listed = await f.callList("agent-a");
      expect(listed.structuredContent.nudges.some((text: string) => text.includes("R3") && text.includes("开工"))).toBe(true);
    } finally { await f.dispose(); }
  });

  it("等待者自身处于 waiting 或已完成时自动解除不擅自改状态；部分解除记部分历史", async () => {
    const f = await fixture("r66-unblock-waiting-");
    try {
      seedActiveChoiceCard(f.paseo, "agent-a");
      await f.callUpsert("agent-a", [
        { title: "依赖一", status: "pending" },
        { title: "依赖二", status: "pending" },
        { title: "等用户拍板", status: "waiting", blockedBy: [dep("R1")] },
        { title: "在办被阻塞", status: "in_progress", doneWhen: "判据", blockedBy: [dep("R1"), dep("R2")] },
        { title: "已关闭等待者", status: "done", blockedBy: [dep("R1")] },
      ]);
      const closed = await f.callUpsert("agent-a", [{ id: "R1", status: "done" }]);
      expect(closed.isError).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      // waiting 仍 waiting，不擅自改 pending；blockedBy 移除，但不算“可以开工”。
      expect(doc.items[2]).toMatchObject({ status: "waiting" });
      expect("blockedBy" in doc.items[2]!).toBe(false);
      expect(closed.structuredContent.nudges.some((text: string) => text.includes("R2") && text.includes("开工"))).toBe(false);
      // 在办等待者只解除一项，仍有 R2；历史写部分解除。
      expect(doc.items[3]!.status).toBe("in_progress");
      expect(doc.items[3]!.blockedBy).toEqual([dep("R2")]);
      expect(doc.items[3]!.latestNote).toContain("部分解除");
      expect(doc.items[3]!.latestNote).toContain("R2");
      // 已关闭等待者的历史也如实记录解除，但状态不变。
      expect(doc.items[4]!.status).toBe("done");
      expect("blockedBy" in doc.items[4]!).toBe(false);
      expect(doc.items[4]!.latestNote).toContain("R1");
      expect(closed.structuredContent.nudges.some((text: string) => text.includes("R4") && text.includes("开工"))).toBe(false);
    } finally { await f.dispose(); }
  });
});

describe("R66 兼容、重启、隔离与并发", () => {
  it("旧数据无新字段：读取/排序/列表照常，更新不强制迁移补字段", async () => {
    const f = await fixture("r66-legacy-");
    try {
      f.paseo.seedDoc("agent-a", {
        version: 1, agentId: "agent-a", nextSeq: 4, archivedAt: null, updatedAt: 100,
        items: [
          { id: "R1", title: "旧待办", detail: "旧正文", status: "pending", revision: 1, staleTurns: 5, doneWhen: "旧判据", latestNote: "旧备注", createdAt: 1, updatedAt: 100 },
          { id: "R2", title: "旧在办", detail: "", status: "in_progress", revision: 2, staleTurns: 8, createdAt: 1, updatedAt: 100 },
          { id: "R3", title: "旧完成", detail: "", status: "done", revision: 1, createdAt: 1, updatedAt: 100 },
        ],
      });
      const listed = await f.callList("agent-a");
      expect(listed.isError).toBeUndefined();
      // 同为默认 medium：已开始的 R2 在未开始的 R1 前；closed 在后。
      expect(listed.structuredContent.items.map((entry: any) => entry.id)).toEqual(["R2", "R1", "R3"]);
      expect(listed.structuredContent.openIds).toEqual(["R2", "R1"]);
      expect(listed.structuredContent.next).toEqual({ id: "R2", title: "旧在办", remaining: "" });
      const brief = listed.structuredContent.items[0];
      expect("size" in brief).toBe(false);
      expect("remaining" in brief).toBe(false);
      expect("blockedBy" in brief).toBe(false);
      expect("userPriority" in brief).toBe(false);
      expect("staleTurns" in brief).toBe(false);
      // 旧在办有 doneWhen？R2 没有 → 仅剩 doneWhen 缺失提醒；R1 的旧停滞/膨胀不提醒。
      expect(listed.structuredContent.nudges).toHaveLength(1);
      expect(listed.structuredContent.nudges[0]).toContain("R2");
      expect(listed.structuredContent.nudges[0]).toContain("doneWhen");

      const updated = await f.callUpsert("agent-a", [{ id: "R1", title: "旧待办改名" }]);
      expect(updated.isError).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items[0]).toMatchObject({ id: "R1", title: "旧待办改名", detail: "旧正文", staleTurns: 0, revision: 2 });
      for (const key of ["size", "remaining", "blockedBy", "userPriority", "userPriorityReason"]) {
        expect(key in doc.items[0]!).toBe(false);
        expect(key in doc.items[1]!).toBe(false);
        expect(key in doc.items[2]!).toBe(false);
      }
      expect(f.paseo.readDoc("agent-a")!.items[1]).toEqual({ id: "R2", title: "旧在办", detail: "", status: "in_progress", revision: 2, staleTurns: 8, createdAt: 1, updatedAt: 100 });
    } finally { await f.dispose(); }
  });

  it("新字段经 upsert 写入后未知字段保留、重启（服务重建）后依赖/自动解除终态与 next 完整恢复", async () => {
    const f = await fixture("r66-restart-");
    try {
      f.paseo.ensureRecord("agent-a").metadata["other-plugin"] = { keep: true };
      await f.callUpsert("agent-a", [
        { title: "续跑重构", size: "large", status: "in_progress", doneWhen: "状态机通过", remaining: "重写", changeNote: "开工" },
        { title: "多选卡片发版", size: "small", status: "pending", remaining: "只差发版", doneWhen: "v0.3.2 通过", blockedBy: [dep("R1", "接口 onTurnAfter")] },
      ]);
      // 模拟未来版本字段已存在于存储文档。
      const stored = f.paseo.readDoc("agent-a") as any;
      stored.futureTop = "keep-top";
      stored.items[0].futureItem = "keep-item";
      await f.callUpsert("agent-a", [{ id: "R1", status: "done", changeNote: "实测通过" }]);
      await f.cleanup();
      const harness2 = { hooks: new Map(), handlers: new Map() } as any;
      const { createRequirementChecklistServer } = await import("../../server/requirements/index");
      const server2 = {
        paseo: f.paseo.api,
        addHook(name: string, fn: any) { harness2.hooks.set(name, fn); return () => harness2.hooks.delete(name); },
        handle(contract: { name: string }, fn: any) { harness2.handlers.set(contract.name, fn); },
      } as any;
      const cleanup2 = createRequirementChecklistServer(server2);
      try {
        const view = await harness2.handlers.get("requirement-checklist.control")!({ agentId: "agent-a", action: "get" }, { paseo: f.paseo.api });
        const waiter = view.items.find((entry: any) => entry.id === "R2");
        expect(waiter).toMatchObject({ status: "pending", size: "small", remaining: "只差发版" });
        expect("blockedBy" in waiter).toBe(false);
        expect(waiter.latestNote).toContain("R1");
        const doc = f.paseo.readDoc("agent-a") as any;
        expect(doc.futureTop).toBe("keep-top");
        expect(doc.items[0].futureItem).toBe("keep-item");
        expect(doc.items[0]).toMatchObject({ id: "R1", size: "large", status: "done", remaining: "重写" });
        const main = harness2.handlers.get("other-plugin");
        expect(main).toBeUndefined();
        expect(f.paseo.ensureRecord("agent-a").metadata["other-plugin"]).toEqual({ keep: true });
      } finally { await cleanup2(); }
    } finally { await f.dispose(); }
  });

  it("多会话隔离：同编号需求的字段、依赖、排序、next 与自动解除互不串扰", async () => {
    const f = await fixture("r66-isolation-");
    try {
      await f.callUpsert("agent-a", [
        { title: "甲的被等项", size: "large", status: "pending", remaining: "甲的大项" },
        { title: "甲的等待者", size: "small", status: "pending", remaining: "等甲R1", blockedBy: [dep("R1")] },
      ]);
      await f.callUpsert("agent-b", [
        { title: "乙的被等项", size: "small", status: "pending", remaining: "乙的小项" },
        { title: "乙的等待者", size: "large", status: "pending", remaining: "等乙R1", blockedBy: [dep("R1")] },
      ]);
      expect((await f.callList("agent-a")).structuredContent.openIds).toEqual(["R1", "R2"]);
      expect((await f.callList("agent-b")).structuredContent.openIds).toEqual(["R1", "R2"]);
      expect((await f.callList("agent-a")).structuredContent.next).toEqual({ id: "R1", title: "甲的被等项", remaining: "甲的大项" });
      expect((await f.callList("agent-b")).structuredContent.next).toEqual({ id: "R1", title: "乙的被等项", remaining: "乙的小项" });
      await f.callUpsert("agent-a", [{ id: "R1", status: "done" }]);
      const a = f.paseo.readDoc("agent-a")!;
      const b = f.paseo.readDoc("agent-b")!;
      expect("blockedBy" in a.items[1]!).toBe(false);
      expect(b.items[1]!.blockedBy).toEqual([dep("R1")]);
      expect(b.items[0]!.status).toBe("pending");
      expect(b.items[1]!.latestNote).toBeUndefined();
      expect((await f.callList("agent-b")).structuredContent.items.map((entry: any) => entry.id)).toEqual(["R1", "R2"]);
    } finally { await f.dispose(); }
  });

  it("并发更新：同会话串行不丢字段/依赖，关闭与写入按队列顺序收敛；跨会话互不影响", async () => {
    const f = await fixture("r66-concurrency-");
    try {
      await f.callUpsert("agent-a", [
        { title: "大需求", size: "large", status: "pending", remaining: "待设计" },
        { title: "小卡片", size: "small", status: "in_progress", remaining: "只差发版", doneWhen: "发版通过" },
        { title: "依赖方", size: "medium", status: "pending", remaining: "等大项" },
      ]);
      const [linked, closed, edited, other] = await Promise.all([
        f.callUpsert("agent-a", [{ id: "R3", blockedBy: [dep("R1", "改同一处代码：shared/requirements.ts")] }]),
        f.callUpsert("agent-a", [{ id: "R1", status: "done", changeNote: "设计完成" }]),
        f.callUpsert("agent-a", [{ id: "R2", remaining: "已发版待观测" }]),
        f.callUpsert("agent-b", [{ title: "乙会话独立项", size: "small", status: "pending", remaining: "乙" }]),
      ]);
      expect(linked.isError).toBeUndefined();
      expect(closed.isError).toBeUndefined();
      expect(edited.isError).toBeUndefined();
      expect(other.isError).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items[0]).toMatchObject({ id: "R1", status: "done", latestNote: "设计完成" });
      expect(doc.items[1]).toMatchObject({ id: "R2", remaining: "已发版待观测" });
      expect(doc.items[2]).toMatchObject({ id: "R3", status: "pending" });
      expect("blockedBy" in doc.items[2]!).toBe(false);
      expect(doc.items[2]!.latestNote).toContain("R1");
      expect(doc.items[2]!.latestNote).toContain("已完成");
      const b = f.paseo.readDoc("agent-b")!;
      expect(b.items).toHaveLength(1);
      expect(b.items[0]).toMatchObject({ title: "乙会话独立项", size: "small", remaining: "乙" });
      expect((await f.callList("agent-a")).structuredContent.next).toEqual({ id: "R2", title: "小卡片", remaining: "已发版待观测" });
    } finally { await f.dispose(); }
  });
});
