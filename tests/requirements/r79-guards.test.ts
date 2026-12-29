import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequirementItem } from "../../shared/contracts";
import {
  AUTO_UNBLOCK_NOTE_PREFIX,
  computeRequirementNudges,
  formatOpenRequirementsIndex,
} from "../../shared/requirements";
import {
  buildRequirementChecklistPrompt,
  createRequirementTools,
  REQUIREMENT_LIST_TOOL,
  REQUIREMENT_UPSERT_TOOL,
} from "../../server/requirements/agent-tools";
import { cleanupFixtureRoots, fixture, seedActiveChoiceCard } from "./helpers";

/**
 * 派单 210（R79）先红后绿回归：
 * ① 已有较大需求在 in_progress 时，本次新增/改小/解阻/置回 pending 的更小可推进 pending 必弹顺序提醒；
 * ② 同一非空 batch 的未关闭需求大小悬殊（rank 差 ≥2）或跨非空 area 必弹分批提醒；
 * ③ <session-requirements-open> 同步透传当前活跃 nudges（最多 3 条短行），无提醒零多余行；
 * ④ requirement_list / requirement_upsert 端到端落盘、返回与规则文案同口径。
 */

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupFixtureRoots();
});

const item = (patch: Partial<RequirementItem> = {}): RequirementItem => ({
  id: "R1", title: "需求", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1, ...patch,
});

const dep = (id: string, evidence = `改同一处代码：server/${id}.ts`) => ({ id, evidence });
const orderNudges = (texts: readonly string[]) => texts.filter(text => text.startsWith("顺序提醒："));
const batchNudges = (texts: readonly string[]) => texts.filter(text => text.startsWith("分批提醒："));
const RELEVANT_INSTRUCTION = ["将更小或独立模块的需求清空/拆出该 batch", "先完成先发版关闭", "不要被大任务拖住"];

describe("R79 顺序提醒：已有大需求在办时，本次产生更小可推进 pending 立即提醒", () => {
  it("R79 顺序提醒：已有大需求在办，本次新建 small 可推进 pending 立即弹提醒并点名新需求", () => {
    const items = [
      item({ id: "R1", title: "大重构", size: "large", status: "in_progress", doneWhen: "全量回归通过" }),
      item({ id: "R2", title: "小修", size: "small", status: "pending", remaining: "只差发版" }),
    ];
    const nudges = computeRequirementNudges(items, {
      markedInProgressIds: new Set<string>(),
      candidateChangedIds: new Set(["R2"]),
    } as any);
    const matched = orderNudges(nudges).filter(text => text.includes("R1") && text.includes("R2"));
    expect(matched).toHaveLength(1);
    expect(matched[0]).toContain("已在 in_progress");
    expect(matched[0]).toContain("R2");
    expect(matched[0]).toContain("立即并行");
    expect(matched[0]).toContain("不要叠在大需求上等待");
    expect(matched[0]).toContain("changeNote");
    // 仅传本次候选集合的纯函数调用同样进入“已有目标 + 新候选”口径，不误报成本次标为 in_progress。
    const candidateOnly = computeRequirementNudges(items, { candidateChangedIds: new Set(["R2"]) } as any);
    expect(orderNudges(candidateOnly)).toHaveLength(1);
    expect(orderNudges(candidateOnly)[0]).toContain("已在 in_progress");
    expect(orderNudges(candidateOnly)[0]).not.toContain("标为 in_progress");
  });

  it("R79 顺序提醒：已有 pending 条目改小为更小尺寸后立即提醒（large→small / medium→small）", () => {
    const cases: Array<{ target: "large" | "medium"; candidate: "small" | "medium" }> = [
      { target: "large", candidate: "small" },
      { target: "large", candidate: "medium" },
      { target: "medium", candidate: "small" },
    ];
    for (const entry of cases) {
      const items = [
        item({ id: "R1", title: "在办", size: entry.target, status: "in_progress", doneWhen: "判据" }),
        item({ id: "R2", title: "改小项", size: entry.candidate, status: "pending" }),
      ];
      const nudges = computeRequirementNudges(items, {
        markedInProgressIds: new Set<string>(),
        candidateChangedIds: new Set(["R2"]),
      } as any);
      const matched = orderNudges(nudges).filter(text => text.includes("R1") && text.includes("R2"));
      expect(matched, `${entry.target}→${entry.candidate}`).toHaveLength(1);
      expect(matched[0]).toContain("立即并行");
    }
  });

  it("R79 顺序提醒：解阻后的可推进小 pending 当次提醒；仍被阻塞或 waiting 不误报", () => {
    const blocked = [
      item({ id: "R1", title: "大重构", size: "large", status: "in_progress", doneWhen: "判据" }),
      item({ id: "R2", title: "受阻小项", size: "small", status: "pending", blockedBy: [dep("R3")] }),
      item({ id: "R3", title: "大前置", size: "large", status: "pending" }),
    ];
    const blockedNudges = computeRequirementNudges(blocked, {
      markedInProgressIds: new Set<string>(),
      candidateChangedIds: new Set(["R2"]),
    } as any);
    expect(orderNudges(blockedNudges)).toEqual([]);

    const waiting = [
      item({ id: "R1", title: "大重构", size: "large", status: "in_progress", doneWhen: "判据" }),
      item({ id: "R2", title: "等用户", size: "small", status: "waiting" }),
    ];
    const waitingNudges = computeRequirementNudges(waiting, {
      markedInProgressIds: new Set<string>(),
      candidateChangedIds: new Set(["R2"]),
    } as any);
    expect(orderNudges(waitingNudges)).toEqual([]);

    const unblocked = [
      blocked[0]!,
      item({ id: "R2", title: "解阻小项", size: "small", status: "pending" }),
      blocked[2]!,
    ];
    const unblockedNudges = computeRequirementNudges(unblocked, {
      markedInProgressIds: new Set<string>(),
      candidateChangedIds: new Set(["R2"]),
    } as any);
    const matched = orderNudges(unblockedNudges).filter(text => text.includes("R1") && text.includes("R2"));
    expect(matched).toHaveLength(1);
    expect(matched[0]).toContain("立即并行");
    expect(matched[0]).toContain("不要叠在大需求上等待");
  });

  it("R79 顺序提醒：只给在办大需求补进展不重复轰炸，requirement_list 全量视角仍报告", () => {
    const items = [
      item({ id: "R1", title: "大重构", size: "large", status: "in_progress", doneWhen: "判据", remaining: "补一句进展" }),
      item({ id: "R2", title: "已有小项", size: "small", status: "pending" }),
    ];
    for (const candidateChangedIds of [new Set<string>(), new Set(["R1"])]) {
      const upsertNudges = computeRequirementNudges(items, {
        markedInProgressIds: new Set<string>(),
        candidateChangedIds,
      } as any);
      expect(orderNudges(upsertNudges)).toEqual([]);
    }
    const listNudges = computeRequirementNudges(items);
    expect(orderNudges(listNudges).some(text => text.includes("R1") && text.includes("R2"))).toBe(true);
  });
});

describe("R79 分批提醒：同 batch 未关闭需求混批的确定性守卫", () => {
  it("R79 分批提醒：同 batch 混入 small+large 未关闭需求立即点名批次冲突编号并给出拆批口径", () => {
    const items = [
      item({ id: "R1", title: "小需求", size: "small", status: "pending", area: "Session-Workbench", batch: "v0.3.4" }),
      item({ id: "R3", title: "已完成历史项", size: "small", status: "done", doneWhen: "已完成", area: "other", batch: "v0.3.4" }),
      item({ id: "R2", title: "大需求", size: "large", status: "pending", area: "session-workbench", batch: "v0.3.4" }),
    ];
    const nudges = computeRequirementNudges(items);
    const matched = batchNudges(nudges);
    expect(matched).toHaveLength(1);
    expect(matched[0]).toContain("v0.3.4");
    expect(matched[0]).toContain("R1");
    expect(matched[0]).toContain("R2");
    expect(matched[0]).not.toContain("R3");
    expect(matched[0]).toContain("small");
    expect(matched[0]).toContain("large");
    expect(matched[0]).toContain("大小悬殊");
    for (const fragment of RELEVANT_INSTRUCTION) expect(matched[0]).toContain(fragment);
  });

  it("R79 分批提醒：同 batch 跨不同非空 area（忽略大小写与首尾空格）立即提醒，不靠大小悬殊", () => {
    const items = [
      item({ id: "R1", title: "核心小项", size: "small", status: "pending", area: " Core ", batch: "v1" }),
      item({ id: "R2", title: "另一模块中项", size: "medium", status: "pending", area: "Other-Module", batch: "v1" }),
    ];
    const matched = batchNudges(computeRequirementNudges(items));
    expect(matched).toHaveLength(1);
    expect(matched[0]).toContain("v1");
    expect(matched[0]).toContain("R1");
    expect(matched[0]).toContain("R2");
    expect(matched[0]).toContain("跨 area");
    expect(matched[0]).not.toContain("大小悬殊");
    expect(matched[0]).toContain("Core");
    expect(matched[0]).toContain("Other-Module");
    for (const fragment of RELEVANT_INSTRUCTION) expect(matched[0]).toContain(fragment);
  });

  it("R79 分批提醒：同 area 且 small/small、medium/medium、small/medium、medium/large 合理编批不误报", () => {
    const cases: Array<[RequirementItem["size"], RequirementItem["size"]]> = [
      ["small", "small"],
      ["medium", "medium"],
      ["small", "medium"],
      ["medium", "large"],
    ];
    for (const [firstSize, secondSize] of cases) {
      const items = [
        item({ id: "R1", title: "同区一", size: firstSize, status: "pending", area: "Core", batch: "合理批" }),
        item({ id: "R2", title: "同区二", size: secondSize, status: "pending", area: "  cOrE  ", batch: "合理批" }),
      ];
      expect(batchNudges(computeRequirementNudges(items)), `${firstSize}+${secondSize}`).toEqual([]);
    }
    const noAreaCloseSize = [
      item({ id: "R1", size: "small", status: "pending", batch: "无区批" }),
      item({ id: "R2", size: "medium", status: "pending", area: "   ", batch: "无区批" }),
    ];
    expect(batchNudges(computeRequirementNudges(noAreaCloseSize))).toEqual([]);
  });

  it("R79 分批提醒：已关闭、已并入、缺失或空白 batch 均不参与混批告警", () => {
    const onlyOneOpen = [
      item({ id: "R1", title: "仍打开的小项", size: "small", status: "pending", area: "core", batch: "B" }),
      item({ id: "R2", title: "已完成大项", size: "large", status: "done", doneWhen: "完成", area: "other", batch: "B" }),
      item({ id: "R3", title: "已取消小项", size: "small", status: "cancelled", area: "third", batch: "B" }),
      item({ id: "R4", title: "已并入大项", size: "large", status: "cancelled", mergedInto: "R1", area: "fourth", batch: "B" }),
    ];
    expect(batchNudges(computeRequirementNudges(onlyOneOpen))).toEqual([]);
    // 再打开一条同 area 小项：仍只有 close-size 的未关闭需求，关闭项的大尺寸/异 area 永不参与。
    const twoOpenSmall = [
      ...onlyOneOpen,
      item({ id: "R5", title: "同区小项二", size: "small", status: "pending", area: " CORE ", batch: "B" }),
    ];
    expect(batchNudges(computeRequirementNudges(twoOpenSmall))).toEqual([]);
    const blankOrMissingBatch = [
      item({ id: "R1", size: "small", status: "pending", area: "a", batch: "   " }),
      item({ id: "R2", size: "large", status: "pending", area: "b", batch: "\t" }),
      item({ id: "R3", size: "small", status: "pending", area: "a" }),
      item({ id: "R4", size: "large", status: "pending", area: "b" }),
    ];
    expect(batchNudges(computeRequirementNudges(blankOrMissingBatch))).toEqual([]);
  });

  it("R79 分批提醒：大小悬殊与跨 area 同时命中只生成一条提醒且信息完整", () => {
    const items = [
      item({ id: "R1", title: "小项", size: "small", status: "pending", area: "Alpha", batch: "Mixed" }),
      item({ id: "R2", title: "大项", size: "large", status: "pending", area: "Beta", batch: "Mixed" }),
    ];
    const matched = batchNudges(computeRequirementNudges(items));
    expect(matched).toHaveLength(1);
    expect(matched[0]).toContain("Mixed");
    expect(matched[0]).toContain("R1");
    expect(matched[0]).toContain("R2");
    expect(matched[0]).toContain("大小悬殊");
    expect(matched[0]).toContain("跨 area");
    expect(matched[0]).toContain("small");
    expect(matched[0]).toContain("large");
    expect(matched[0]).toContain("Alpha");
    expect(matched[0]).toContain("Beta");
    for (const fragment of RELEVANT_INSTRUCTION) expect(matched[0]).toContain(fragment);
  });
});

describe("R79 提醒排序与上限：关键提醒不被低优先项挤掉", () => {
  it("R79 提醒上限：多条顺序提醒不挤掉分批提醒，默认最多 3 条且结果确定", () => {
    const items = [
      item({ id: "R1", title: "大项一", size: "large", status: "in_progress", doneWhen: "判据", area: "core", batch: "B1" }),
      item({ id: "R2", title: "大项二", size: "large", status: "in_progress", doneWhen: "判据", area: "core", batch: "B2" }),
      item({ id: "R3", title: "大项三", size: "large", status: "in_progress", doneWhen: "判据", area: "core", batch: "B3" }),
      item({ id: "R4", title: "新小项", size: "small", status: "pending", area: "core", batch: "B1" }),
    ];
    const first = computeRequirementNudges(items);
    expect(first).toHaveLength(3);
    expect(orderNudges(first)).toHaveLength(2);
    const matchedBatch = batchNudges(first);
    expect(matchedBatch).toHaveLength(1);
    expect(matchedBatch[0]).toContain("B1");
    expect(matchedBatch[0]).toContain("R1");
    expect(matchedBatch[0]).toContain("R4");
    expect(computeRequirementNudges(items)).toEqual(first);
  });

  it("R79 提醒上限：顺序、分批、doneWhen 同时活跃时均保留，limit 截断仍优先高优先类别", () => {
    const items = [
      item({ id: "R1", title: "在办大项", size: "large", status: "in_progress", area: "core", batch: "B1" }),
      item({ id: "R2", title: "新小项", size: "small", status: "pending", area: "core", batch: "B1" }),
    ];
    const all = computeRequirementNudges(items);
    expect(all).toHaveLength(3);
    expect(orderNudges(all)).toHaveLength(1);
    expect(batchNudges(all)).toHaveLength(1);
    expect(all.filter(text => text.includes("doneWhen"))).toHaveLength(1);
    const limited = computeRequirementNudges(items, { limit: 2 });
    expect(limited).toHaveLength(2);
    expect(orderNudges(limited)).toHaveLength(1);
    expect(batchNudges(limited)).toHaveLength(1);
    expect(computeRequirementNudges(items, { limit: 0 })).toEqual([]);
  });
});

describe("R79 未闭索引：每轮 <session-requirements-open> 同步活跃 nudges", () => {
  it("R79 未闭索引：有活跃顺序与分批提醒时末尾追加「待处理提醒：」短行，最多 3 条", () => {
    const items = [
      item({ id: "R1", title: "大需求", size: "large", status: "in_progress", doneWhen: "判据", area: "core", batch: "v1" }),
      item({ id: "R2", title: "小需求", size: "small", status: "pending", area: "core", batch: "v1" }),
    ];
    const output = formatOpenRequirementsIndex(items)!;
    const lines = output.split("\n");
    const reminders = lines.filter(line => line.startsWith("待处理提醒："));
    expect(reminders.length).toBeGreaterThan(0);
    expect(reminders.length).toBeLessThanOrEqual(3);
    expect(reminders.some(line => line.includes("顺序提醒") && line.includes("R2"))).toBe(true);
    expect(reminders.some(line => line.includes("分批提醒") && line.includes("v1") && line.includes("R1") && line.includes("R2"))).toBe(true);
    // 既有条目行格式不变；提醒全部位于条目/溢出指引之后、闭合标签之前。
    expect(lines.filter(line => line.startsWith("- "))).toHaveLength(2);
    expect(lines.at(-2)).toContain("待处理提醒：");
    expect(lines.at(-1)).toBe("</session-requirements-open>");
    expect(output).not.toContain("待处理提醒：\n");
  });

  it("R79 未闭索引：依赖已解除与缺 doneWhen 活跃时同样透传且每条严格单行", () => {
    const released = [
      item({
        id: "R1", title: "恢复的小项", size: "small", status: "pending",
        latestNote: `${AUTO_UNBLOCK_NOTE_PREFIX}R0（已完成）已关闭，已自动移除 blockedBy。现在可以开工。`,
      }),
    ];
    const releaseOutput = formatOpenRequirementsIndex(released)!;
    const releaseLines = releaseOutput.split("\n").filter(line => line.startsWith("待处理提醒："));
    expect(releaseLines).toHaveLength(1);
    expect(releaseLines[0]).toContain("依赖已解除");
    expect(releaseLines[0]).toContain("R1");

    const missingDoneWhen = [
      item({ id: "R1", title: "在办项", size: "medium", status: "in_progress" }),
    ];
    const missingOutput = formatOpenRequirementsIndex(missingDoneWhen)!;
    const missingLines = missingOutput.split("\n").filter(line => line.startsWith("待处理提醒："));
    expect(missingLines).toHaveLength(1);
    expect(missingLines[0]).toContain("R1");
    expect(missingLines[0]).toContain("doneWhen");
  });

  it("R79 未闭索引：无活跃 nudges 时零多余行，输出与既有精简格式逐字一致", () => {
    const items = [
      item({ id: "R1", title: "中需求", size: "medium", status: "pending", remaining: "做中", area: "core", batch: "v1" }),
      item({ id: "R2", title: "小需求", size: "small", status: "pending", remaining: "做小", area: "core", batch: "v1" }),
    ];
    expect(computeRequirementNudges(items)).toEqual([]);
    const output = formatOpenRequirementsIndex(items)!;
    expect(output).toBe([
      "<session-requirements-open>",
      "当前未关闭需求（共 2 条，按剩余工作量顺序）：",
      "- R2 | 小需求 | small | 还差：做小 | 等：无",
      "- R1 | 中需求 | medium | 还差：做中 | 等：无",
      "</session-requirements-open>",
    ].join("\n"));
    expect(output).not.toContain("待处理提醒：");
  });

  it("R79 未闭索引：超长标题、超大批次与长 area 下提醒仍单行且有严格长度上限", () => {
    const orderOutput = formatOpenRequirementsIndex([
      item({ id: "R1", title: "大".repeat(160), size: "large", status: "in_progress", doneWhen: "通过" }),
      item({ id: "R2", title: "小", size: "small", status: "pending" }),
    ])!;
    const orderLines = orderOutput.split("\n").filter(line => line.startsWith("待处理提醒："));
    expect(orderLines).toHaveLength(1);
    expect(orderLines[0]).toContain("顺序提醒");
    expect(orderLines[0]).toContain("R2");
    expect(orderLines[0].length).toBeLessThanOrEqual(220);
    expect(orderLines[0]).not.toMatch(/[\r\n]/);

    const longBatch = "批".repeat(80);
    const batchItems = Array.from({ length: 10 }, (_, index) => item({
      id: `R${index + 1}`,
      title: `需求${index + 1}`,
      size: index === 0 ? "small" : index === 1 ? "large" : "medium",
      status: "pending",
      area: `${index % 2 === 0 ? "甲" : "乙"}`.repeat(80),
      batch: longBatch,
    }));
    const batchOutput = formatOpenRequirementsIndex(batchItems)!;
    const batchLines = batchOutput.split("\n").filter(line => line.startsWith("待处理提醒："));
    expect(batchLines).toHaveLength(1);
    expect(batchLines[0]).toContain("分批提醒");
    expect(batchLines[0]).toContain("R1");
    expect(batchLines[0].length).toBeLessThanOrEqual(220);
    expect(batchLines[0]).not.toMatch(/[\r\n]/);
  });
});

describe("R79 服务端端到端：requirement_upsert 与 requirement_list", () => {
  it("R79 服务端顺序：已有大需求在办，新来 small pending 当次 upsert 立即弹顺序提醒且 list 同步", async () => {
    const f = await fixture("r79-svc-new-small-");
    try {
      const first = await f.callUpsert("agent-a", [
        { title: "大重构", size: "large", status: "in_progress", doneWhen: "全量回归通过", remaining: "搭骨架" },
      ]);
      expect(first.isError).toBeUndefined();
      expect(first.structuredContent.nudges).toEqual([]);
      const second = await f.callUpsert("agent-a", [
        { title: "小修复", size: "small", status: "pending", remaining: "只差发版" },
      ]);
      expect(second.isError).toBeUndefined();
      expect(second.structuredContent.createdIds).toEqual(["R2"]);
      const upsertOrder = orderNudges(second.structuredContent.nudges);
      expect(upsertOrder.some((text: string) => text.includes("R1") && text.includes("R2") && text.includes("立即并行") && text.includes("不要叠在大需求上等待"))).toBe(true);
      const listed = await f.callList("agent-a");
      expect(listed.isError).toBeUndefined();
      expect(orderNudges(listed.structuredContent.nudges).some((text: string) => text.includes("R1") && text.includes("R2"))).toBe(true);
    } finally { await f.dispose(); }
  });

  it("R79 服务端顺序：已有 pending 从 large 改小为 small 当次 upsert 立即弹顺序提醒", async () => {
    const f = await fixture("r79-svc-shrink-");
    try {
      const first = await f.callUpsert("agent-a", [
        { title: "大重构", size: "large", status: "in_progress", doneWhen: "全量回归通过", remaining: "搭骨架" },
        { title: "原大待办", size: "large", status: "pending", remaining: "原计划大改" },
      ]);
      expect(first.isError).toBeUndefined();
      expect(first.structuredContent.nudges).toEqual([]);
      const shrunk = await f.callUpsert("agent-a", [{ id: "R2", size: "small", remaining: "缩小为小修", changeNote: "剩余量改小" }]);
      expect(shrunk.isError).toBeUndefined();
      expect(shrunk.structuredContent.updatedIds).toEqual(["R2"]);
      const matched = orderNudges(shrunk.structuredContent.nudges).filter((text: string) => text.includes("R1") && text.includes("R2"));
      expect(matched).toHaveLength(1);
      expect(matched[0]).toContain("立即并行");
      expect(matched[0]).toContain("不要叠在大需求上等待");
      expect(orderNudges((await f.callList("agent-a")).structuredContent.nudges).some((text: string) => text.includes("R1") && text.includes("R2"))).toBe(true);
    } finally { await f.dispose(); }
  });

  it("R79 服务端顺序：显式清空 blockedBy 解阻小 pending 当次 upsert 立即弹顺序提醒", async () => {
    const f = await fixture("r79-svc-unblock-explicit-");
    try {
      const first = await f.callUpsert("agent-a", [
        { title: "大重构", size: "large", status: "in_progress", doneWhen: "全量回归通过" },
        { title: "受阻小修", size: "small", status: "pending", blockedBy: [dep("R3")] },
        { title: "大前置", size: "large", status: "pending" },
      ]);
      expect(first.isError).toBeUndefined();
      expect(first.structuredContent.nudges).toEqual([]);
      const unblocked = await f.callUpsert("agent-a", [{ id: "R2", blockedBy: [], changeNote: "解除阻塞" }]);
      expect(unblocked.isError).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items[1]!.blockedBy).toBeUndefined();
      const matched = orderNudges(unblocked.structuredContent.nudges).filter((text: string) => text.includes("R1") && text.includes("R2"));
      expect(matched).toHaveLength(1);
      expect(matched[0]).toContain("立即并行");
      expect(matched[0]).toContain("不要叠在大需求上等待");
      expect(orderNudges((await f.callList("agent-a")).structuredContent.nudges).some((text: string) => text.includes("R1") && text.includes("R2"))).toBe(true);
    } finally { await f.dispose(); }
  });

  it("R79 服务端顺序：依赖自动解除的小 pending 当次同时弹顺序提醒与依赖已解除", async () => {
    const f = await fixture("r79-svc-unblock-auto-");
    try {
      expect((await f.callUpsert("agent-a", [
        { title: "大重构", size: "large", status: "in_progress", doneWhen: "全量回归通过" },
      ])).structuredContent.nudges).toEqual([]);
      const created = await f.callUpsert("agent-a", [
        { title: "受阻小修", size: "small", status: "pending", blockedBy: [dep("R3")] },
        { title: "大前置", size: "large", status: "pending" },
      ]);
      expect(created.isError).toBeUndefined();
      expect(created.structuredContent.nudges).toEqual([]);
      const released = await f.callUpsert("agent-a", [{ id: "R3", status: "done", changeNote: "前置实测通过" }]);
      expect(released.isError).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items[1]!.latestNote).toContain(AUTO_UNBLOCK_NOTE_PREFIX);
      const nudges = released.structuredContent.nudges;
      const matchedOrder = orderNudges(nudges).filter((text: string) => text.includes("R1") && text.includes("R2"));
      expect(matchedOrder).toHaveLength(1);
      expect(matchedOrder[0]).toContain("立即并行");
      expect(matchedOrder[0]).toContain("不要叠在大需求上等待");
      const release = nudges.filter((text: string) => text.startsWith("依赖已解除：") && text.includes("R2"));
      expect(release).toHaveLength(1);
      expect(release[0]).toContain("R3");
      expect(nudges.length).toBeLessThanOrEqual(3);
      const listed = await f.callList("agent-a");
      expect(orderNudges(listed.structuredContent.nudges).some((text: string) => text.includes("R1") && text.includes("R2"))).toBe(true);
      expect(listed.structuredContent.nudges.some((text: string) => text.startsWith("依赖已解除：") && text.includes("R2"))).toBe(true);
    } finally { await f.dispose(); }
  });

  it("R79 服务端顺序：小需求状态置回 pending 当次 upsert 立即弹顺序提醒", async () => {
    const f = await fixture("r79-svc-back-pending-");
    try {
      seedActiveChoiceCard(f.paseo, "agent-a");
      const first = await f.callUpsert("agent-a", [
        { title: "大重构", size: "large", status: "in_progress", doneWhen: "全量回归通过" },
        { title: "等用户的小修", size: "small", status: "waiting", changeNote: "等用户确认" },
      ]);
      expect(first.isError).toBeUndefined();
      expect(first.structuredContent.nudges).toEqual([]);
      const back = await f.callUpsert("agent-a", [{ id: "R2", status: "pending", remaining: "用户已确认可开工", changeNote: "恢复待办" }]);
      expect(back.isError).toBeUndefined();
      const matched = orderNudges(back.structuredContent.nudges).filter((text: string) => text.includes("R1") && text.includes("R2"));
      expect(matched).toHaveLength(1);
      expect(matched[0]).toContain("立即并行");
      expect(matched[0]).toContain("不要叠在大需求上等待");
      expect(orderNudges((await f.callList("agent-a")).structuredContent.nudges).some((text: string) => text.includes("R1") && text.includes("R2"))).toBe(true);
    } finally { await f.dispose(); }
  });

  it("R79 服务端顺序：用户指定优先的大需求放行开工（R92.1）；之后只给在办大需求补 remaining 不重复弹顺序提醒，requirement_list 全量仍报告", async () => {
    const f = await fixture("r79-svc-no-repeat-");
    try {
      const created = await f.callUpsert("agent-a", [
        // R92.1：同批把 large 标为 in_progress 而仍有更小可推进 pending 时，只有目标 userPriority:true 才放行；顺序提醒仍照常产生。
        { title: "大重构", size: "large", status: "in_progress", doneWhen: "全量回归通过", remaining: "搭骨架", userPriority: true, userPriorityReason: "用户明确要求先做大重构" },
        { title: "已有小修", size: "small", status: "pending", remaining: "只差发版" },
      ]);
      expect(created.isError).toBeUndefined();
      expect(orderNudges(created.structuredContent.nudges)).not.toEqual([]);
      const progress = await f.callUpsert("agent-a", [{ id: "R1", remaining: "补一句最新进展" }]);
      expect(progress.isError).toBeUndefined();
      expect(progress.structuredContent.updatedIds).toEqual(["R1"]);
      expect(orderNudges(progress.structuredContent.nudges)).toEqual([]);
      expect(progress.structuredContent.nudges).toEqual([]);
      const listed = await f.callList("agent-a");
      expect(orderNudges(listed.structuredContent.nudges).some((text: string) => text.includes("R1") && text.includes("R2"))).toBe(true);
    } finally { await f.dispose(); }
  });

  it("R79 服务端分批：历史遗留的 small+large 同批数据在普通 upsert 与 list 保留提醒（新写入同批由 r2 硬约束拒绝），已关闭项忽略且关闭小项后消失", async () => {
    const f = await fixture("r79-svc-batch-size-");
    try {
      // r2-3/4：规则升级前已存在的 size 混批（仅该既有维度）属于历史数据，后续普通更新不再重造混批、保留现有提醒。
      f.paseo.seedDoc("agent-a", {
        version: 1, agentId: "agent-a", nextSeq: 4, archivedAt: null, updatedAt: 1,
        items: [
          item({ id: "R1", title: "小修", size: "small", status: "pending", area: "core", batch: "v0.3.4", remaining: "小改" }),
          item({ id: "R2", title: "大重构", size: "large", status: "pending", area: "core", batch: "v0.3.4", remaining: "待评估" }),
          item({ id: "R3", title: "已完成历史小项", size: "small", status: "done", doneWhen: "早已完成", area: "other-module", batch: "v0.3.4" }),
        ],
      });
      const listedBefore = await f.callList("agent-a");
      const initial = batchNudges(listedBefore.structuredContent.nudges);
      expect(initial).toHaveLength(1);
      expect(initial[0]).toContain("v0.3.4");
      expect(initial[0]).toContain("R1");
      expect(initial[0]).toContain("R2");
      expect(initial[0]).not.toContain("R3");
      // 普通更新旧批成员（不改 size/batch/area，不新引入维度）→ 放行并保留一条分批提醒。
      const touched = await f.callUpsert("agent-a", [{ id: "R2", remaining: "大改" }]);
      expect(touched.isError).toBeUndefined();
      const mixed = batchNudges(touched.structuredContent.nudges);
      expect(mixed).toHaveLength(1);
      expect(mixed[0]).toContain("v0.3.4");
      expect(mixed[0]).toContain("R1");
      expect(mixed[0]).toContain("R2");
      expect(mixed[0]).not.toContain("R3");
      expect(mixed[0]).toContain("大小悬殊");
      for (const fragment of RELEVANT_INSTRUCTION) expect(mixed[0]).toContain(fragment);
      const listed = await f.callList("agent-a");
      expect(batchNudges(listed.structuredContent.nudges)).toHaveLength(1);
      const closed = await f.callUpsert("agent-a", [{ id: "R1", status: "done", changeNote: "小修先完成发版" }]);
      expect(closed.isError).toBeUndefined();
      expect(batchNudges(closed.structuredContent.nudges)).toEqual([]);
      expect(batchNudges((await f.callList("agent-a")).structuredContent.nudges)).toEqual([]);
    } finally { await f.dispose(); }
  });

  it("R79 服务端分批：同 area 大小相近合理编批不误报；显式把不同 area 新编入同批被 R92.2 拒绝且整批零落盘", async () => {
    const f = await fixture("r79-svc-batch-area-");
    try {
      expect(batchNudges((await f.callUpsert("agent-a", [
        { title: "核心小项", size: "small", status: "pending", area: "Core", batch: "v1" },
      ])).structuredContent.nudges)).toEqual([]);
      const reasonable = await f.callUpsert("agent-a", [
        { title: "核心中项", size: "medium", status: "pending", area: "  CORE  ", batch: "v1" },
      ]);
      expect(reasonable.isError).toBeUndefined();
      expect(reasonable.structuredContent.nudges).toEqual([]);
      expect(f.paseo.readDoc("agent-a")!.items[1]!.area).toBe("CORE");
      expect(batchNudges((await f.callList("agent-a")).structuredContent.nudges)).toEqual([]);
      const crossArea = await f.callUpsert("agent-a", [
        { title: "另一模块中项", size: "medium", status: "pending", area: "Other", batch: "v1" },
      ]);
      expect(crossArea.isError).toBe(true);
      expect(crossArea.structuredContent.error).toContain("跨 area");
      expect(crossArea.structuredContent.error).toContain("v1");
      expect(crossArea.structuredContent.error).toContain("R1");
      expect(crossArea.structuredContent.error).toContain("Other");
      expect(f.paseo.readDoc("agent-a")!.items.map(entry => entry.id)).toEqual(["R1", "R2"]);
      expect(batchNudges((await f.callList("agent-a")).structuredContent.nudges)).toEqual([]);
    } finally { await f.dispose(); }
  });

  it("R79 服务端分批：已有冲突 batch 仅在被本次 upsert 涉及时提醒，无关条目零噪声，list 始终全量报告", async () => {
    const f = await fixture("r79-svc-batch-touched-");
    try {
      // R92.2：此前已存在的混批（规则上线前旧数据）不拒绝，保留现有分批提醒；新写入不再允许形成这种混批。
      f.paseo.seedDoc("agent-a", {
        version: 1, agentId: "agent-a", nextSeq: 3, archivedAt: null, updatedAt: 1,
        items: [
          item({ id: "R1", title: "旧批小项", size: "small", status: "pending", area: "core", batch: "LegacyBatch" }),
          item({ id: "R2", title: "旧批大项", size: "large", status: "pending", area: "core", batch: "LegacyBatch" }),
        ],
      });
      expect(batchNudges((await f.callList("agent-a")).structuredContent.nudges)).toHaveLength(1);
      const unrelated = await f.callUpsert("agent-a", [
        { title: "另一批小项", size: "small", status: "pending", area: "other", batch: "OtherBatch" },
      ]);
      expect(unrelated.isError).toBeUndefined();
      expect(unrelated.structuredContent.nudges).toEqual([]);
      const listed = await f.callList("agent-a");
      const listedAlerts = batchNudges(listed.structuredContent.nudges);
      expect(listedAlerts).toHaveLength(1);
      expect(listedAlerts[0]).toContain("LegacyBatch");
      expect(listedAlerts[0]).toContain("R1");
      expect(listedAlerts[0]).toContain("R2");
      const touched = await f.callUpsert("agent-a", [{ id: "R1", remaining: "更新旧批小项进展" }]);
      expect(touched.isError).toBeUndefined();
      const touchedAlerts = batchNudges(touched.structuredContent.nudges);
      expect(touchedAlerts).toHaveLength(1);
      expect(touchedAlerts[0]).toContain("LegacyBatch");
      expect(touchedAlerts[0]).toContain("R1");
      expect(touchedAlerts[0]).toContain("R2");
    } finally { await f.dispose(); }
  });
});

describe("R79 规则文案：需求工具规范与工具描述同步「分批提醒」「先完成先发」", () => {
  it("R79 规则文案：工具规范与工具描述统一分批提醒与先完成先发拆批口径，规范总长度仍守既有上限", () => {
    const both = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL])!;
    const onlyUpsert = buildRequirementChecklistPrompt([REQUIREMENT_UPSERT_TOOL])!;
    const onlyList = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL])!;
    for (const prompt of [both, onlyUpsert]) {
      expect(prompt).toContain("分批提醒");
      expect(prompt).toContain("先完成先发");
      expect(prompt).toContain("清空/拆出");
      expect(prompt).toMatch(/不得同batch|不得混批|禁止混批/);
      expect(prompt).not.toContain("同插件并行开发、逐个发版");
      expect(prompt).toContain("同一子会话");
      expect(prompt).toContain("一起开发、测试、审查并同批发版");
      expect(prompt).toContain("终审/发版临界不中途加塞");
      expect(prompt).toContain("下一版");
    }
    expect(both.length).toBeLessThanOrEqual(1373);
    expect(onlyUpsert.length).toBeLessThanOrEqual(1235);
    expect(onlyList).toContain("分批提醒");
    expect(onlyList).toContain("清空/拆出");
    expect(onlyList).toContain("先完成先发");
    expect(onlyList).not.toContain(REQUIREMENT_UPSERT_TOOL);
    expect(onlyList.length).toBeLessThanOrEqual(273);
    const tools = createRequirementTools(async () => {
      throw new Error("元数据契约测试不应执行工具");
    }, () => {
      throw new Error("元数据契约测试不应读取宿主句柄");
    });
    const listTool = tools.find(tool => tool.name === REQUIREMENT_LIST_TOOL)!;
    const upsertTool = tools.find(tool => tool.name === REQUIREMENT_UPSERT_TOOL)!;
    for (const description of [listTool.description, upsertTool.description]) {
      expect(description).toContain("分批提醒");
      expect(description).toContain("先完成先发");
      expect(description).toContain("清空/拆出");
    }
  });
});
