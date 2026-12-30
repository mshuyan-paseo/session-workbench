import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { computeRequirementNudges } from "../../shared/requirements";
import type { RequirementItem } from "../../shared/contracts";
import {
  buildRequirementChecklistPrompt,
  createRequirementTools,
  REQUIREMENT_LIST_TOOL,
  REQUIREMENT_UPSERT_TOOL,
} from "../../server/requirements/agent-tools";

/**
 * R245：统一同仓流水线并行规则 + 分批并发提醒按 batch 精准收口（零新增 schema 字段）。
 *  - 同仓顺序提醒：终审/发版临界时，有空闲主机立即独立 worktree/新分支并行开工下一批，
 *    仅无空闲主机或确有代码依赖时才写暂不开工原因；仅跨仓原句逐字不变。
 *  - 同仓并发提醒（overwriteNudges）：仅同批次拆分（batchKey 相同，含双方均未设 batch）才报；
 *    明确跨批并行（batchKey 不同）不再误报高优「存在功能覆盖风险」。
 *  - checklist 与 requirement_list / requirement_upsert 工具描述三端同源包含新并行规则与 blockedBy 边界。
 */

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const D = "44444444-4444-4444-8444-444444444444";
const E = "55555555-5555-4555-8555-555555555555";

function req(id: string, over: Partial<RequirementItem> = {}): RequirementItem {
  return {
    id,
    title: `需求 ${id}`,
    detail: "",
    status: "pending",
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    doneWhen: "已完成",
    ...over,
  } as RequirementItem;
}

const CONCURRENT = (area: string, ids: string) =>
  `同仓并发提醒：area=${area} 下多条 in_progress 需求分属不同子会话（${ids}），存在功能覆盖风险；同仓小需求请优先合并同一子会话，确需并行请确认已用独立 worktree 与分支隔离。`;

const NEW_SAME_REPO_TAIL =
  "若原会话已进终审/发版临界，有空闲主机请立即开独立 worktree/新分支并行开工下一批（勿用 blockedBy 干等发版）；仅无空闲主机或确有代码依赖时才在 changeNote 写暂不开工原因。";

const OLD_SAME_REPO_TAIL = "若原会话已进终审/发版临界，请在 changeNote 写暂不开工原因。";

describe("R245-1 同仓并发提醒按 batch 精准分层（overwriteNudges）", () => {
  it("R245-01 跨批并行零误报：同 area 异 assignees 明确分属不同 batch（含大小写/首尾空白不同）不报覆盖风险；未分批旧项与已标注新 batch 的下一批同样不报", () => {
    const explicitBatches = computeRequirementNudges([
      req("R1", { status: "in_progress", area: "sw", batch: "sw-0.9.2", assignees: [A] }),
      req("R2", { status: "in_progress", area: "sw", batch: "sw-0.9.3", assignees: [B] }),
    ]);
    expect(explicitBatches.some(line => line.startsWith("同仓并发提醒")), JSON.stringify(explicitBatches)).toBe(false);
    expect(explicitBatches).toEqual([]);

    const normalizedDifferent = computeRequirementNudges([
      req("R1", { status: "in_progress", area: "SW", batch: "sw-0.10.0", assignees: [A] }),
      req("R2", { status: "in_progress", area: "sw", batch: " sw-0.11.0 ", assignees: [B] }),
    ]);
    expect(normalizedDifferent.some(line => line.startsWith("同仓并发提醒"))).toBe(false);

    // 在发版旧项未分批（或 batch 纯空白）与下一批已标注新 batch：batchKey "" !== "sw-0.9.4" → 跨批并行不误报。
    for (const legacyBatch of [undefined, "", "   ", "\t"]) {
      const legacy = computeRequirementNudges([
        req("R1", { status: "in_progress", area: "sw", ...(legacyBatch !== undefined ? { batch: legacyBatch } : {}), assignees: [A] }),
        req("R2", { status: "in_progress", area: "sw", batch: "sw-0.9.4", assignees: [B] }),
      ]);
      expect(legacy.some(line => line.startsWith("同仓并发提醒")), `legacyBatch=${JSON.stringify(legacyBatch)}: ${JSON.stringify(legacy)}`).toBe(false);
    }
  });

  it("R245-02 同批拆分必报：同 batch（忽略大小写/首尾空白）与双方均未设 batch / 纯空白均输出既有精确文案", () => {
    const sameBatch = computeRequirementNudges([
      req("R1", { status: "in_progress", area: "Core", batch: "sw-0.9.4", assignees: [A] }),
      req("R2", { status: "in_progress", area: "core", batch: " SW-0.9.4 ", assignees: [B] }),
    ]);
    expect(sameBatch).toEqual([CONCURRENT("core", "R1、R2")]);

    const bothUnbatched = computeRequirementNudges([
      req("R1", { status: "in_progress", area: "core", assignees: [A] }),
      req("R2", { status: "in_progress", area: "core", assignees: [B] }),
    ]);
    expect(bothUnbatched).toEqual([CONCURRENT("core", "R1、R2")]);

    const bothBlankBatch = computeRequirementNudges([
      req("R1", { status: "in_progress", area: "core", batch: "  ", assignees: [A] }),
      req("R2", { status: "in_progress", area: "core", batch: "", assignees: [B] }),
    ]);
    expect(bothBlankBatch).toEqual([CONCURRENT("core", "R1、R2")]);

    // 同批但共享同一子会话仍不报（R204 2.5 既有防护零回归）。
    const sharedAssigneeSameBatch = computeRequirementNudges([
      req("R1", { status: "in_progress", area: "core", batch: "b1", assignees: [A, B] }),
      req("R2", { status: "in_progress", area: "core", batch: "b1", assignees: [B] }),
    ]);
    expect(sharedAssigneeSameBatch.some(line => line.startsWith("同仓并发提醒"))).toBe(false);
  });

  it("R245-03 混合场景精准点名：b1 下 R1(A)、R2(B) 同批冲突必报，b2 的 R3(C) 不牵连；未分批同批对仍成对检出且不牵连跨批项", () => {
    const base = [
      req("R1", { status: "in_progress", area: "sw", batch: "b1", assignees: [A] }),
      req("R2", { status: "in_progress", area: "sw", batch: "b1", assignees: [B] }),
      req("R3", { status: "in_progress", area: "sw", batch: "b2", assignees: [C] }),
    ];
    const mixed = computeRequirementNudges(base);
    const concurrent = mixed.filter(line => line.startsWith("同仓并发提醒"));
    expect(concurrent).toEqual([CONCURRENT("sw", "R1、R2")]);
    expect(concurrent[0]).not.toContain("R3");

    // R4/R5 均未分批且同 area 异子会话：彼此同批（均 ""）必报；它们与 b1/b2 均分属不同批，不牵连 R3。
    const extended = computeRequirementNudges([
      ...base,
      req("R4", { status: "in_progress", area: "sw", assignees: [D] }),
      req("R5", { status: "in_progress", area: "sw", assignees: [E] }),
    ]);
    const extendedConcurrent = extended.filter(line => line.startsWith("同仓并发提醒"));
    expect(extendedConcurrent).toEqual([CONCURRENT("sw", "R1、R2、R4、R5")]);
    expect(extendedConcurrent[0]).not.toContain("R3");

    // 仅一个跨批并行 + 一个同批冲突：只输出同批冲突。
    const onlyOneConflict = computeRequirementNudges([
      req("R1", { status: "in_progress", area: "sw", batch: "b1", assignees: [A] }),
      req("R2", { status: "in_progress", area: "sw", batch: "b2", assignees: [B] }),
      req("R3", { status: "in_progress", area: "sw", batch: "b2", assignees: [C] }),
    ]);
    expect(onlyOneConflict).toEqual([CONCURRENT("sw", "R2、R3")]);
  });
});

describe("R245-2 同仓顺序提醒：有空闲主机立即独立 worktree/新分支并行开工下一批", () => {
  const items = [
    req("R1", { title: "同仓小项", size: "small", status: "pending", area: "sw", doneWhen: "完成" }),
    req("R2", { title: "同仓大项", size: "large", status: "in_progress", area: " SW ", doneWhen: "完成" }),
  ];

  it("R245-04 仅同仓 marked / candidate 两分支尾句均更新为新规则，保留优先追加同一在办子会话指引", () => {
    const marked = computeRequirementNudges(items, { markedInProgressIds: new Set(["R2"]) });
    expect(marked).toEqual([
      "顺序提醒：需求 R2「同仓大项」标为 in_progress，更小可推进 pending R1 与之同属 area=sw，请优先追加合并进同一在办子会话；" + NEW_SAME_REPO_TAIL,
    ]);
    expect(marked[0]).not.toContain(OLD_SAME_REPO_TAIL);
    expect(marked[0]).toContain("有空闲主机请立即开独立 worktree/新分支并行开工下一批");
    expect(marked[0]).toContain("勿用 blockedBy 干等发版");
    expect(marked[0]).toContain("仅无空闲主机或确有代码依赖时才在 changeNote 写暂不开工原因");
    expect(marked[0]).not.toContain("立即并行开始");

    const candidate = computeRequirementNudges(items, { candidateChangedIds: new Set(["R1"]) });
    expect(candidate).toEqual([
      "顺序提醒：需求 R2「同仓大项」已在 in_progress，更小可推进 pending R1 与之同属 area=sw，请优先追加合并进同一在办子会话；" + NEW_SAME_REPO_TAIL,
    ]);
    expect(candidate[0]).not.toContain(OLD_SAME_REPO_TAIL);
  });

  it("R245-05 跨仓 + 同仓混杂：同仓部分更新新尾句、跨仓原句逐字保留，仍合写同一条；仅跨仓分支保持旧句一字不变", () => {
    const mixedItems = [
      req("R1", { title: "跨仓小项", size: "small", status: "pending", area: "cho", doneWhen: "完成" }),
      req("R2", { title: "同仓小项一", size: "small", status: "pending", area: "sw", doneWhen: "完成" }),
      req("R3", { title: "同仓小项二", size: "small", status: "pending", area: "SW", doneWhen: "完成" }),
      req("R4", { title: "在办大项", size: "large", status: "in_progress", area: "sw", doneWhen: "完成" }),
    ];
    const marked = computeRequirementNudges(mixedItems, { markedInProgressIds: new Set(["R4"]) });
    expect(marked.filter(line => line.startsWith("顺序提醒")).length).toBe(1);
    expect(marked[0]).toBe(
      "顺序提醒：需求 R4「在办大项」标为 in_progress，但仍有更小、可推进且尚未开始的需求：跨仓 R1 请立即并行开始它们；同仓 R2、R3 与之同属 area=sw，请优先追加合并进同一在办子会话；" + NEW_SAME_REPO_TAIL,
    );
    expect(marked[0]).not.toContain(OLD_SAME_REPO_TAIL);
    expect(marked[0]).toContain("跨仓 R1 请立即并行开始它们");

    const candidate = computeRequirementNudges(mixedItems, { candidateChangedIds: new Set(["R1", "R2", "R3"]) });
    expect(candidate.filter(line => line.startsWith("顺序提醒")).length).toBe(1);
    expect(candidate[0]).toBe(
      "顺序提醒：需求 R4「在办大项」已在 in_progress，但本次变更产生了更小、可推进且尚未开始的需求：跨仓 R1，请立即并行开始它们，不要叠在大需求上等待或拖进大任务批次；同仓 R2、R3 与之同属 area=sw，请优先追加合并进同一在办子会话；" + NEW_SAME_REPO_TAIL,
    );
    expect(candidate[0]).not.toContain(OLD_SAME_REPO_TAIL);

    // 仅跨仓：保持既有原句一字不变（兼容全部旧契约）。
    const crossOnly = computeRequirementNudges([
      req("R1", { title: "小项", size: "small", status: "pending", area: "repo-a", doneWhen: "完成" }),
      req("R2", { title: "大项", size: "large", status: "in_progress", area: "repo-b", doneWhen: "完成" }),
    ], { markedInProgressIds: new Set(["R2"]) });
    expect(crossOnly).toEqual([
      "顺序提醒：需求 R2「大项」标为 in_progress，但仍有更小、可推进且尚未开始的需求：R1。请立即并行开始它们；若确要先做大需求，请在 changeNote 写明原因。",
    ]);
    const crossOnlyCandidate = computeRequirementNudges([
      req("R1", { title: "小项", size: "small", status: "pending", area: "repo-a", doneWhen: "完成" }),
      req("R2", { title: "大项", size: "large", status: "in_progress", area: "repo-b", doneWhen: "完成" }),
    ], { candidateChangedIds: new Set(["R1"]) });
    expect(crossOnlyCandidate).toEqual([
      "顺序提醒：需求 R2「大项」已在 in_progress，但本次变更产生了更小、可推进且尚未开始的需求：R1。请立即并行开始它们，不要叠在大需求上等待或拖进大任务批次；若确要先做大需求，请在 changeNote 写明原因。",
    ]);
  });
});

describe("R245-3 三端提示词同源关键词：blockedBy 边界与同仓流水线并行规则", () => {
  const SHARED_KEYWORDS = [
    "blockedBy仅限已查代码的真实文件/接口强依赖",
    "前批终审/发版/上线",
    "blockedBy干等",
    "有空闲主机",
    "基于已过审提交",
    "独立克隆/worktree",
    "新分支",
    "并行开工下一批",
    "新batch",
    "合入前对齐最新main",
  ];

  it("R245-06 checklist（both/onlyUpsert）与 requirement_list / requirement_upsert 工具描述均携带新并行规则与 blockedBy 硬边界，旧诱导干等句已清除", () => {
    const tools = createRequirementTools(async () => {
      throw new Error("metadata contract test must not execute tools");
    }, () => {
      throw new Error("metadata contract test must not read the host handle");
    });
    const listTool = tools.find(tool => tool.name === REQUIREMENT_LIST_TOOL)!;
    const upsertTool = tools.find(tool => tool.name === REQUIREMENT_UPSERT_TOOL)!;
    const listDescription = String(listTool.description ?? "");
    const upsertDescription = String(upsertTool.description ?? "");
    const both = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL])!;
    const onlyUpsert = buildRequirementChecklistPrompt([REQUIREMENT_UPSERT_TOOL])!;
    const onlyList = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL])!;

    for (const [surface, text] of [
      ["checklist both", both],
      ["checklist onlyUpsert", onlyUpsert],
      ["requirement_list.description", listDescription],
      ["requirement_upsert.description", upsertDescription],
    ] as Array<[string, string]>) {
      for (const token of SHARED_KEYWORDS) {
        expect(text, `${surface} 缺 R245 关键词「${token}」`).toContain(token);
      }
      // 必须明确 blockedBy 的硬边界含义与「有空闲主机立即并行下一批」的例外②语义。
      expect(text, `${surface} 缺 blockedBy 强依赖限定`).toContain("真实文件/接口强依赖");
      expect(text, `${surface} 缺空闲主机并行下一批`).toContain("并行开工下一批");
      expect(text, `${surface} 不得保留旧诱导干等句`).not.toContain("若原会话已进终审/发版临界，请在 changeNote 写暂不开工原因");
      expect(text, `${surface} 不得保留旧空等引导`).not.toContain("同仓合并或changeNote「暂不开工：原因」");
    }

    // 仅 list 工具可用时的规范同样引导并行下一批（不泄漏 upsert 工具名）。
    expect(onlyList).toContain("有空闲主机");
    expect(onlyList).toContain("独立克隆/worktree");
    expect(onlyList).toContain("新batch");
    expect(onlyList).not.toContain(REQUIREMENT_UPSERT_TOOL);

    // 既有长度预算仍守（不靠放宽旧测试上限凑字数）。
    expect(both.length, `checklist both=${both.length}`).toBeLessThanOrEqual(1373);
    expect(onlyUpsert.length, `checklist onlyUpsert=${onlyUpsert.length}`).toBeLessThanOrEqual(1235);
    expect(onlyList.length, `checklist onlyList=${onlyList.length}`).toBeLessThanOrEqual(273);
    expect(upsertDescription.length, `upsert description=${upsertDescription.length}`).toBeLessThanOrEqual(1714);
    expect(both.split("\n").length).toBeLessThanOrEqual(10);
  });

  it("R245-07 同批并发提醒仍按原有优先级/上限参与轮转，跨批不占用高优提醒名额", () => {
    // 同 area 仅跨批并行 → 不再消耗高优同仓并发提醒槽位；其余顺序/分批仍照常输出。
    const crossBatchOnly = [
      req("R1", { title: "在办大项", size: "large", status: "in_progress", area: "core", batch: "b1", assignees: [A] }),
      req("R2", { title: "同批小项", size: "small", status: "pending", area: "core", batch: "b1" }),
      req("R3", { title: "下一批大项", size: "large", status: "in_progress", area: "core", batch: "b2", assignees: [B] }),
    ];
    const nudges = computeRequirementNudges(crossBatchOnly);
    expect(nudges.some(line => line.startsWith("同仓并发提醒"))).toBe(false);
    expect(nudges.some(line => line.startsWith("顺序提醒"))).toBe(true);
    expect(nudges.some(line => line.startsWith("分批提醒"))).toBe(true);

    // 同批冲突仍在默认上限内与顺序/分批同级轮转。
    const sameBatchConflict = [
      ...crossBatchOnly,
      req("R4", { title: "同批并发乙", size: "large", status: "in_progress", area: "core", batch: "b1", assignees: [C] }),
    ];
    const withConflict = computeRequirementNudges(sameBatchConflict);
    expect(withConflict).toHaveLength(3);
    expect(withConflict.some(line => line.startsWith("顺序提醒"))).toBe(true);
    expect(withConflict.some(line => line.startsWith("分批提醒"))).toBe(true);
    expect(withConflict.find(line => line.startsWith("同仓并发提醒"))).toBe(CONCURRENT("core", "R1、R4"));
  });
});
