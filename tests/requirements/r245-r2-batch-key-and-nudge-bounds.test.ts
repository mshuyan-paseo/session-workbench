import { describe, expect, it } from "vitest";
import type { RequirementItem } from "../../shared/contracts";
import * as requirementsModule from "../../shared/requirements";
import { computeRequirementNudges, formatOpenRequirementsIndex, OPEN_REQUIREMENTS_NUDGE_LINE_MAX_CHARS } from "../../shared/requirements";
import { fixture } from "./helpers";

/**
 * R245-r2 跨机 max 终审 F2/F3/F4 回归：
 *  - F2：formatOpenRequirementsIndex 220 字硬上限下，同仓/混杂顺序提醒采用有界精炼模板
 *        （标题≤20、area≤20、多 ID 折叠），任意合法长标题/长 area/多 pending 均不裁掉核心新规。
 *  - F3：requirementBatchKey 唯一 batch 身份归一化；batchNudges 分批提醒、service 混批硬校验、
 *        overwriteNudges 同仓并发提醒三处对大小写/首尾空白变体口径 100% 一致。
 *  - F4：checklist 保留「同一件事只建1条」「batch/area混批拒」守则；list/upsert 描述补全
 *        「同仓并发提醒仅同 batch 或双方均未设 batch 时报」，且既有严格长度预算零放宽。
 */

const GUIDE = "同仓优先并同会话；终审/发版临界有空机即开独立worktree/新分支并行下一批（禁blockedBy干等）；无空机或有代码依赖再写暂不开工。";
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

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

function nudgeLines(output: string | undefined): string[] {
  return String(output ?? "").split("\n").filter(line => line.startsWith("待处理提醒："));
}

function assertBoundedCoreRules(line: string, label: string): void {
  expect(line.length, `${label} 行长 ${line.length} 必须 ≤ ${OPEN_REQUIREMENTS_NUDGE_LINE_MAX_CHARS}: ${line}`).toBeLessThanOrEqual(OPEN_REQUIREMENTS_NUDGE_LINE_MAX_CHARS);
  for (const token of ["独立worktree/新分支并行", "禁blockedBy干等", "暂不开工"]) {
    expect(line, `${label} 缺核心新规「${token}」: ${line}`).toContain(token);
  }
  expect(line, `${label} 必须完整保留精炼同仓引导句，不得被 220 截断`).toContain(GUIDE);
}

const SAME_REPO_AREA = "session-workbench/qa";

describe("F2 formatOpenRequirementsIndex 220 字硬上限：同仓/混杂精炼提醒永不截断核心引导", () => {
  it("F2-01 24 字标题 + 4 个 pending + session-workbench/qa：行≤220 且完整含独立worktree/新分支并行、禁blockedBy干等、暂不开工", () => {
    const title24 = "同仓并行规则收口验证".padEnd(24, "题");
    expect(title24.length).toBe(24);
    const items: RequirementItem[] = [
      req("R9", { title: title24, size: "large", status: "in_progress", area: SAME_REPO_AREA }),
      ...["R1", "R2", "R3", "R4"].map(id => req(id, { title: `同仓小项 ${id}`, size: "small", status: "pending", area: SAME_REPO_AREA })),
    ];
    const output = formatOpenRequirementsIndex(items);
    const lines = nudgeLines(output);
    expect(lines.length, `应有顺序提醒: ${JSON.stringify(output)}`).toBe(1);
    const line = lines[0]!;
    assertBoundedCoreRules(line, "同仓场景");
    expect(line, "长标题按 ≤20 字截断并标省略号").toContain(`「${title24.slice(0, 20)}…」`);
    expect(line, "4 个 pending 折叠为前两项 + 等 4 项").toContain("R1、R2 等 4 项");
    expect(line).toContain(`area=${SAME_REPO_AREA}`);
    const direct = computeRequirementNudges(items)[0]!;
    expect(line).toBe(`待处理提醒：${direct}`);
    expect(line.endsWith("…"), "行长未触顶，尾部不得被省略号截断").toBe(false);
  });

  it("F2-02 混杂场景：24 字标题 + 跨仓/同仓 pending + session-workbench/qa，行≤220 且完整含核心引导与跨仓立即并行指引", () => {
    const title24 = "混杂场景同仓优先跨仓并行验证".padEnd(24, "题");
    expect(title24.length).toBe(24);
    const items: RequirementItem[] = [
      req("R9", { title: title24, size: "large", status: "in_progress", area: SAME_REPO_AREA }),
      ...["R1", "R2"].map(id => req(id, { title: `跨仓小项 ${id}`, size: "small", status: "pending", area: "cho" })),
      ...["R3", "R4"].map(id => req(id, { title: `同仓小项 ${id}`, size: "small", status: "pending", area: SAME_REPO_AREA })),
      ...["R5", "R6"].map(id => req(id, { title: `跨仓小项 ${id}`, size: "small", status: "pending", area: "cho" })),
    ];
    const output = formatOpenRequirementsIndex(items);
    const lines = nudgeLines(output);
    expect(lines.length).toBe(1);
    const line = lines[0]!;
    assertBoundedCoreRules(line, "混杂场景");
    expect(line).toContain("跨仓 R1、R2 等 4 项 请立即并行开始");
    expect(line).toContain("同仓 R3、R4 同属area=session-workbench/qa");
    const direct = computeRequirementNudges(items)[0]!;
    expect(line).toBe(`待处理提醒：${direct}`);
  });

  it("F2-03 最坏合法场景：60 字标题 + 40 字 area + 8 个同仓 pending（以及 8 跨仓+8 同仓混杂）行≤215 且完整不截断核心引导", () => {
    const title60 = "极长标题".repeat(15); // 4 × 15 = 60 字
    expect(title60.length).toBe(60);
    const longArea = "超长仓库可写边界路径".repeat(4).slice(0, 40); // 40 字合法 area
    expect(longArea.length).toBe(40);

    const sameOnlyItems: RequirementItem[] = [
      req("R9", { title: title60, size: "large", status: "in_progress", area: longArea }),
      ...Array.from({ length: 8 }, (_, i) => req(`R${i + 1}`, { title: `同仓小项 ${i + 1}`, size: "small", status: "pending", area: longArea })),
    ];
    const sameOutput = formatOpenRequirementsIndex(sameOnlyItems);
    const sameLine = nudgeLines(sameOutput)[0]!;
    expect(nudgeLines(sameOutput).length).toBe(1);
    expect(sameLine.length, `最坏同仓行长 ${sameLine.length}: ${sameLine}`).toBeLessThanOrEqual(215);
    assertBoundedCoreRules(sameLine, "最坏同仓");
    expect(sameLine).toContain("R1、R2 等 8 项");
    expect(sameLine, "长 area 截断到 ≤20 字并标省略号，确保总长有界").toContain(`area=${longArea.slice(0, 20)}…`);
    expect(sameLine).toBe(`待处理提醒：${computeRequirementNudges(sameOnlyItems)[0]!}`);
    expect(sameLine.endsWith("…")).toBe(false);

    const mixedItems: RequirementItem[] = [
      req("R999", { title: title60, size: "large", status: "in_progress", area: longArea }),
      ...Array.from({ length: 8 }, (_, i) => req(`R${101 + i}`, { title: `跨仓小项 ${i + 1}`, size: "small", status: "pending", area: "cho" })),
      ...Array.from({ length: 8 }, (_, i) => req(`R${i + 1}`, { title: `同仓小项 ${i + 1}`, size: "small", status: "pending", area: longArea })),
    ];
    const mixedOutput = formatOpenRequirementsIndex(mixedItems);
    const mixedLines = nudgeLines(mixedOutput);
    expect(mixedLines.length).toBe(1);
    const mixedLine = mixedLines[0]!;
    expect(mixedLine.length, `最坏混杂行长 ${mixedLine.length}: ${mixedLine}`).toBeLessThanOrEqual(215);
    assertBoundedCoreRules(mixedLine, "最坏混杂");
    expect(mixedLine).toContain("跨仓 R101、R102 等 8 项 请立即并行开始");
    expect(mixedLine).toContain("同仓 R1、R2 等 8 项 同属area=");
    expect(mixedLine).toBe(`待处理提醒：${computeRequirementNudges(mixedItems)[0]!}`);
    expect(mixedLine.endsWith("…")).toBe(false);
  });
});

describe("F3 requirementBatchKey 唯一 batch 身份归一化（分批提醒 / 混批硬校验 / 同仓并发提醒三处一致）", () => {
  it("F3-01 导出纯函数 requirementBatchKey：去首尾空白 + 忽略大小写，未设/空/纯空白统一为空串", () => {
    const fn = (requirementsModule as any).requirementBatchKey;
    expect(typeof fn, "shared/requirements.ts 必须导出 requirementBatchKey").toBe("function");
    expect(fn("SW-0.9.4")).toBe("sw-0.9.4");
    expect(fn("  sw-0.9.4  ")).toBe("sw-0.9.4");
    expect(fn("Sw-0.9.4")).toBe("sw-0.9.4");
    expect(fn("")).toBe("");
    expect(fn("   ")).toBe("");
    expect(fn(undefined)).toBe("");
    expect(fn(null as any)).toBe("");
  });

  it("F3-02 分批提醒与同仓并发提醒：SW-0.9.4 与 sw-0.9.4 大小写变体归为同一批次（首次出现原名展示）并同时触发分批提醒与同仓并发提醒", () => {
    // 分批提醒：大小写变体在旧实现被拆成两个单条分组而漏报；统一归一化后应合并并按极差报一批。
    const batchItems = [
      req("R1", { title: "小项", size: "small", status: "pending", area: "repo-a", batch: "SW-0.9.4" }),
      req("R2", { title: "大项", size: "large", status: "pending", area: "repo-a", batch: " sw-0.9.4 " }),
    ];
    const batchNudges = computeRequirementNudges(batchItems).filter(line => line.startsWith("分批提醒"));
    expect(batchNudges.length, JSON.stringify(computeRequirementNudges(batchItems))).toBe(1);
    expect(batchNudges[0]).toContain("批次「SW-0.9.4」");
    expect(batchNudges[0]).toContain("存在大小悬殊（small+large）");
    expect(batchNudges[0]).toContain("R1（small，area=repo-a）、R2（large，area=repo-a）");

    // touchedBatchNames 用任一变体/归一化键都命中同一批次，不因大小写漏触发。
    for (const touched of ["sw-0.9.4", "SW-0.9.4", " Sw-0.9.4 "]) {
      const touchedNudges = computeRequirementNudges(batchItems, { touchedBatchNames: new Set([touched]) }).filter(line => line.startsWith("分批提醒"));
      expect(touchedNudges.length, `touched=${touched}`).toBe(1);
    }
    const untouched = computeRequirementNudges(batchItems, { touchedBatchNames: new Set(["other-batch"]) }).filter(line => line.startsWith("分批提醒"));
    expect(untouched).toEqual([]);

    // 同仓并发提醒：同一归一化 batch 的异子会话 in_progress 仍必报既有精确文案。
    const concurrent = computeRequirementNudges([
      req("R1", { size: "large", status: "in_progress", area: "sw", batch: "SW-0.9.4", assignees: [A] }),
      req("R2", { size: "large", status: "in_progress", area: "sw", batch: " sw-0.9.4 ", assignees: [B] }),
    ]);
    expect(concurrent).toEqual([
      "同仓并发提醒：area=sw 下多条 in_progress 需求分属不同子会话（R1、R2），存在功能覆盖风险；同仓小需求请优先合并同一子会话，确需并行请确认已用独立 worktree 与分支隔离。",
    ]);
  });

  it("F3-03 service 混批硬校验：先 small batch=SW-0.9.4，再 large batch=sw-0.9.4 必须按同一批次整批拒绝零落盘；同极差反向同样拦截", async () => {
    const f = await fixture("r245-r2-batch-key-");
    try {
      const first = await f.callUpsert("agent-a", [
        { title: "分批小项", size: "small", status: "pending", area: "repo-a", batch: "SW-0.9.4", doneWhen: "完成" },
      ]);
      expect(first.isError, JSON.stringify(first)).toBeUndefined();
      const second = await f.callUpsert("agent-a", [
        { title: "分批大项", size: "large", status: "pending", area: "repo-a", batch: " sw-0.9.4 ", doneWhen: "完成" },
      ]);
      expect(second.isError, `大小写变体必须归为同一批次并因 small+large 混批整批拒绝: ${JSON.stringify(second)}`).toBe(true);
      const error = String(second.structuredContent.error ?? "");
      expect(error).toContain("分批");
      expect(error).toContain("混批");
      const doc = f.paseo.readDoc("agent-a") as any;
      expect(doc.items.map((item: any) => item.id)).toEqual(["R1"]);
      expect(doc.items[0].batch).toBe("SW-0.9.4");

      // 同大小但跨 area 的大小写变体同样属于同一批次：应拦截。
      const f2 = await fixture("r245-r2-batch-key-area-");
      try {
        const a = await f2.callUpsert("agent-a", [
          { title: "同批 A 区", size: "medium", status: "pending", area: "repo-a", batch: "Sw-0.9.5", doneWhen: "完成" },
        ]);
        expect(a.isError).toBeUndefined();
        const b = await f2.callUpsert("agent-a", [
          { title: "同批 B 区", size: "medium", status: "pending", area: "repo-b", batch: "sw-0.9.5", doneWhen: "完成" },
        ]);
        expect(b.isError, `大小写变体跨 area 混批必须整批拒绝: ${JSON.stringify(b)}`).toBe(true);
        expect(String(b.structuredContent.error)).toContain("混批");
        expect((f2.paseo.readDoc("agent-a") as any).items.map((item: any) => item.id)).toEqual(["R1"]);
      } finally {
        await f2.dispose();
      }
    } finally {
      await f.dispose();
    }
  });
});

describe("F4 checklist 精炼要点与描述精确化（既有严格预算零放宽）", () => {
  it("F4-01 checklist both/onlyUpsert 保留「同一件事只建1条」「batch/area混批拒」；list/upsert 描述明确「同仓并发提醒仅同 batch 或双方均未设 batch 时报」", async () => {
    const agentTools = await import("../../server/requirements/agent-tools");
    const tools = agentTools.createRequirementTools(async () => {
      throw new Error("metadata contract test must not execute tools");
    }, () => {
      throw new Error("metadata contract test must not read the host handle");
    });
    const listTool = tools.find(tool => tool.name === agentTools.REQUIREMENT_LIST_TOOL)!;
    const upsertTool = tools.find(tool => tool.name === agentTools.REQUIREMENT_UPSERT_TOOL)!;
    const listDescription = String(listTool.description ?? "");
    const upsertDescription = String(upsertTool.description ?? "");
    const both = agentTools.buildRequirementChecklistPrompt([agentTools.REQUIREMENT_LIST_TOOL, agentTools.REQUIREMENT_UPSERT_TOOL])!;
    const onlyUpsert = agentTools.buildRequirementChecklistPrompt([agentTools.REQUIREMENT_UPSERT_TOOL])!;
    const onlyList = agentTools.buildRequirementChecklistPrompt([agentTools.REQUIREMENT_LIST_TOOL])!;

    for (const [surface, text] of [["checklist both", both], ["checklist onlyUpsert", onlyUpsert]] as Array<[string, string]>) {
      expect(text, `${surface} 缺「同一件事只建1条」`).toContain("同一件事只建1条");
      expect(text, `${surface} 缺「batch/area混批拒」`).toContain("batch/area混批拒");
    }
    for (const [surface, text] of [["requirement_list.description", listDescription], ["requirement_upsert.description", upsertDescription]] as Array<[string, string]>) {
      expect(text, `${surface} 必须精确说明同仓并发提醒仅同 batch 或双方均未设 batch 时报`).toContain("同仓并发提醒仅同 batch 或双方均未设 batch 时报");
      expect(text, `${surface} 不得残留旧「仅同batch拆分才报」口径`).not.toContain("同仓并发提醒仅同batch拆分才报");
    }
    // 既有严格长度预算零放宽。
    expect(both.length, `both=${both.length}`).toBeLessThanOrEqual(1373);
    expect(onlyUpsert.length, `onlyUpsert=${onlyUpsert.length}`).toBeLessThanOrEqual(1235);
    expect(onlyList.length, `onlyList=${onlyList.length}`).toBeLessThanOrEqual(273);
    expect(upsertDescription.length, `upsertDesc=${upsertDescription.length}`).toBeLessThanOrEqual(1714);
    // R245 三端同源关键词仍全部保留。
    for (const text of [both, onlyUpsert, listDescription, upsertDescription]) {
      for (const token of ["blockedBy仅限已查代码的真实文件/接口强依赖", "前批终审/发版/上线", "blockedBy干等", "有空闲主机", "基于已过审提交", "独立克隆/worktree", "新分支", "并行开工下一批", "新batch", "合入前对齐最新main"]) {
        expect(text, `缺既有 R245 关键词「${token}」`).toContain(token);
      }
    }
  });
});
