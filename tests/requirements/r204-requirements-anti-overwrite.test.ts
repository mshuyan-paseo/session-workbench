import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { fixture } from "./helpers";
import * as sharedRequirements from "../../shared/requirements";
import { computeRequirementNudges, formatOpenRequirementsIndex, type RequirementNudgeOptions } from "../../shared/requirements";
import type { RequirementItem } from "../../shared/contracts";
import { judgeRequirementWake } from "../../shared/requirement-wake";
import {
  buildRequirementChecklistPrompt,
  createRequirementTools,
  REQUIREMENT_LIST_TOOL,
  REQUIREMENT_UPSERT_TOOL,
} from "../../server/requirements/agent-tools";

/**
 * R204 (new block 2): requirement anti-overwrite hardening.
 *  - single-repo area hard validation at entry (new / explicitly supplied non-empty only);
 *  - merge forbidden across different non-empty areas;
 *  - sameArea echoes status + assignees, and area changes trigger new-area peers;
 *  - same-area vs cross-area order reminders, mixed in one nudge;
 *  - precise same-area concurrent in_progress reminder with zero false positives;
 *  - single-source prompts across tool schema/descriptions/checklist/wake reminder.
 */

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const D = "44444444-4444-4444-8444-444444444444";

function isMultiRepoArea(area: string): boolean {
  const fn = (sharedRequirements as any).isMultiRepoAreaValue;
  expect(typeof fn, "shared/requirements.ts 必须导出 isMultiRepoAreaValue").toBe("function");
  return fn(area);
}

describe("R204 2.1 isMultiRepoAreaValue 单一权威纯函数", () => {
  it("命中中英文逗号/顿号/分号/&/＆以及两侧均带有效字符的 +（含空格形式）", () => {
    for (const area of [
      "CHO,SW", "CHO，SW", "CHO、SW", "CHO;SW", "CHO；SW", "CHO&SW", "CHO＆SW",
      "CHO+SW", "CHO + SW", "cho+sw", "C++ + SW", "A+B+C", " a + b ",
    ]) {
      expect(isMultiRepoArea(area), `应拦截 ${JSON.stringify(area)}`).toBe(true);
    }
  });

  it("保留单仓/子模块斜杠、C++ 尾缀、空值与普通单仓命名，不误伤", () => {
    for (const area of [
      "", "   ", "session-workbench", "session-workbench/qa", "requirements/server",
      "C++", "C++/core", "foo++", "++foo", "+", "a+", "+a", "a++b", "A/B/C", "dsh-managed:deepseek",
    ]) {
      expect(isMultiRepoArea(area), `不应拦截 ${JSON.stringify(area)}`).toBe(false);
    }
  });
});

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

describe("R204 2.1 入口单仓 area 硬校验（整批拒绝零落盘 + 兼容旧数据）", () => {
  it("新增跨仓拼串 area 整批拒绝零落盘，错误 ≤200 且明确指引按单仓拆分；单仓斜杠与 C++ 放行", async () => {
    const f = await fixture("r204-area-validate-");
    try {
      for (const badArea of ["CHO+SW", "CHO + SW", "CHO,SW", "CHO，SW", "CHO、SW", "CHO;SW", "CHO；SW", "CHO&SW", "CHO＆SW"]) {
        const res = await f.callUpsert("agent-a", [
          { title: "合法前置", area: "session-workbench" },
          { title: "跨仓拼串", area: badArea },
        ]);
        expect(res.isError, badArea).toBe(true);
        const error = String(res.structuredContent.error);
        expect(error.length, `${badArea} 错误必须 ≤200: ${error}`).toBeLessThanOrEqual(200);
        for (const token of ["单个代码仓/可写边界", "严禁跨仓拼写 area", "拆为独立单仓需求", "双会话写覆盖"]) {
          expect(error, `${badArea} 缺指引 ${token}`).toContain(token);
        }
        expect(f.paseo.readDoc("agent-a"), "整批拒绝零落盘").toBeNull();
      }
      const ok = await f.callUpsert("agent-a", [
        { title: "单仓子模块", area: "session-workbench/qa" },
        { title: "C++ 仓库", area: "C++" },
      ]);
      expect(ok.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items.map(item => item.area)).toEqual(["session-workbench/qa", "C++"]);
    } finally {
      await f.dispose();
    }
  });

  it("存量旧含 + area 只更新其他字段绝不拦截；清空 area 放行；显式再传非空跨仓 area 才拦", async () => {
    const f = await fixture("r204-area-legacy-");
    try {
      const created = await f.callUpsert("agent-a", [{ title: "历史旧数据", area: "legacy-repo" }]);
      expect(created.isError).toBeUndefined();
      const legacy = f.paseo.readDoc("agent-a")!;
      legacy.items[0] = { ...legacy.items[0]!, area: "CHO+SW" };
      f.paseo.seedDoc("agent-a", legacy);

      const touched = await f.callUpsert("agent-a", [{ id: "R1", remaining: "只更新进度" }]);
      expect(touched.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[0]!.area).toBe("CHO+SW");
      expect(f.paseo.readDoc("agent-a")!.items[0]!.remaining).toBe("只更新进度");

      const explicitLegacy = await f.callUpsert("agent-a", [{ id: "R1", area: "CHO+SW", remaining: "显式传入" }]);
      expect(explicitLegacy.isError).toBe(true);
      expect(String(explicitLegacy.structuredContent.error)).toContain("严禁跨仓拼写 area");
      expect(f.paseo.readDoc("agent-a")!.items[0]!.remaining).toBe("只更新进度");

      const cleared = await f.callUpsert("agent-a", [{ id: "R1", area: "   " }]);
      expect(cleared.isError).toBeUndefined();
      expect("area" in f.paseo.readDoc("agent-a")!.items[0]!).toBe(false);
    } finally {
      await f.dispose();
    }
  });
});

describe("R204 2.2 mergedInto 禁跨 area 合并（后门封堵）", () => {
  it("双方均非空且归一化 area 不同拒绝整批零落盘，错误 ≤200；任一方空或同 area 正常放行；历史并入不回溯", async () => {
    const f = await fixture("r204-merge-area-");
    try {
      const seeded = await f.callUpsert("agent-a", [
        { title: "目标 A", detail: "A 原文", area: "Repo-A" },
        { title: "来源 B", detail: "B 原文", area: "repo-a" },
        { title: "来源 C", detail: "C 原文", area: "repo-b" },
        { title: "来源无区", detail: "D 原文" },
        { title: "来源异区待历史", detail: "E 原文", area: "repo-c" },
      ]);
      expect(seeded.isError).toBeUndefined();
      expect(seeded.structuredContent.createdIds).toEqual(["R1", "R2", "R3", "R4", "R5"]);
      const before = structuredClone(f.paseo.readDoc("agent-a")!);

      const rejected = await f.callUpsert("agent-a", [
        { id: "R3", mergedInto: "R1" },
        { id: "R1", detail: "试图跨仓合并后的完整要求" },
      ]);
      expect(rejected.isError).toBe(true);
      const error = String(rejected.structuredContent.error);
      expect(error.length, error).toBeLessThanOrEqual(200);
      for (const token of ["不同仓库/模块", "严禁跨仓合并", "双会话写覆盖", "各自保留或并入同 area 需求"]) {
        expect(error).toContain(token);
      }
      expect(f.paseo.readDoc("agent-a")).toEqual(before);

      const sameCaseInsensitive = await f.callUpsert("agent-a", [
        { id: "R2", mergedInto: "R1" },
        { id: "R1", detail: "A+R2 同仓合并后的完整要求" },
      ]);
      expect(sameCaseInsensitive.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[1]).toMatchObject({ status: "cancelled", mergedInto: "R1" });

      const emptySource = await f.callUpsert("agent-a", [
        { id: "R4", mergedInto: "R1" },
        { id: "R1", detail: "A+R2+R4 合并后的完整要求" },
      ]);
      expect(emptySource.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[3]).toMatchObject({ status: "cancelled", mergedInto: "R1" });

      // 历史里已经存在的跨 area 并入关系（直接播种旧数据）不因其他更新被回溯阻断。
      const historical = f.paseo.readDoc("agent-a")!;
      historical.items[4] = { ...historical.items[4]!, status: "cancelled", mergedInto: "R1", mergedFromStatus: "pending" };
      f.paseo.seedDoc("agent-a", historical);
      const normalUpdate = await f.callUpsert("agent-a", [{ id: "R1", remaining: "继续处理" }]);
      expect(normalUpdate.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[4]).toMatchObject({ mergedInto: "R1", status: "cancelled" });
    } finally {
      await f.dispose();
    }
  });
});

describe("R204 2.3 sameArea 回显 status + assignees，且新增/首填/改仓触发、同值不刷屏", () => {
  it("同 area 回显包含 status/assignees；重复相同 area 不触发；改到新 area 触发并只列新仓同 area；清空不触发", async () => {
    const f = await fixture("r204-same-area-");
    try {
      const first = await f.callUpsert("agent-a", [
        { title: "在办小项", area: "alpha", status: "in_progress", size: "small", assignees: [A, B], remaining: "做 alpha" },
      ]);
      expect(first.isError).toBeUndefined();
      const second = await f.callUpsert("agent-a", [
        { title: "待办中项", area: "beta", status: "pending", size: "medium", remaining: "做 beta" },
        { title: "GAMMA 已有", area: "gamma", status: "pending", size: "medium", remaining: "做 gamma" },
      ]);
      expect(second.isError).toBeUndefined();
      expect("sameArea" in second.structuredContent).toBe(false);

      const created = await f.callUpsert("agent-a", [
        { title: "ALPHA 新需求", area: " Alpha ", size: "medium", assignees: [C], remaining: "新 alpha" },
      ]);
      expect(created.isError).toBeUndefined();
      expect(created.structuredContent.sameArea).toEqual([
        { id: "R1", title: "在办小项", status: "in_progress", assignees: [A, B], size: "small", remaining: "做 alpha", batch: null },
      ]);
      expect(created.structuredContent.sameArea[0].assignees).not.toBe(f.paseo.readDoc("agent-a")!.items[0]!.assignees);

      // 重复传同一 area（忽略大小写/首尾空白）不返回 sameArea。
      const sameAgain = await f.callUpsert("agent-a", [{ id: "R4", area: "ALPHA", remaining: "仅更新进度" }]);
      expect(sameAgain.isError).toBeUndefined();
      expect("sameArea" in sameAgain.structuredContent).toBe(false);

      // 从 beta 改到 alpha：本次只补传 area，仍触发并返回新仓 alpha 的未关闭 peers（不含自身）。
      const changed = await f.callUpsert("agent-a", [{ id: "R2", area: "Alpha" }]);
      expect(changed.isError).toBeUndefined();
      expect(changed.structuredContent.sameArea.map((entry: any) => entry.id)).toEqual(["R1", "R4"]);
      expect(changed.structuredContent.sameArea.every((entry: any) => entry.status === "pending" || entry.status === "in_progress")).toBe(true);
      expect(changed.structuredContent.sameArea[1]).toEqual({
        id: "R4", title: "ALPHA 新需求", status: "pending", assignees: [C], size: "medium", remaining: "仅更新进度", batch: null,
      });

      // 再从 alpha 改到 gamma：触发并返回 gamma 的 R3；旧 alpha 的项不再出现。
      const changedAgain = await f.callUpsert("agent-a", [{ id: "R2", area: "gamma" }]);
      expect(changedAgain.isError).toBeUndefined();
      expect(changedAgain.structuredContent.sameArea).toEqual([
        { id: "R3", title: "GAMMA 已有", status: "pending", size: "medium", remaining: "做 gamma", batch: null },
      ]);
      // 无 assignees 的 peer 不输出空 assignees 键，与精简条目契约一致。
      expect("assignees" in changedAgain.structuredContent.sameArea[0]).toBe(false);

      const cleared = await f.callUpsert("agent-a", [{ id: "R2", area: "" }]);
      expect(cleared.isError).toBeUndefined();
      expect("sameArea" in cleared.structuredContent).toBe(false);
      expect("area" in f.paseo.readDoc("agent-a")!.items[1]!).toBe(false);
    } finally {
      await f.dispose();
    }
  });
});

describe("R204 2.4 顺序提醒按同仓/跨仓分流且混杂合写一条", () => {
  it("仅跨仓保持旧句逐字不变（标为 in_progress 与已在 in_progress 两分支）", () => {
    const items = [
      req("R1", { title: "小项", size: "small", status: "pending", area: "repo-a", doneWhen: "完成" }),
      req("R2", { title: "大项", size: "large", status: "in_progress", area: "repo-b", doneWhen: "完成" }),
    ];
    const marked = computeRequirementNudges(items, { markedInProgressIds: new Set(["R2"]) });
    expect(marked).toEqual([
      "顺序提醒：需求 R2「大项」标为 in_progress，但仍有更小、可推进且尚未开始的需求：R1。请立即并行开始它们；若确要先做大需求，请在 changeNote 写明原因。",
    ]);
    const candidate = computeRequirementNudges(items, { candidateChangedIds: new Set(["R1"]) });
    expect(candidate).toEqual([
      "顺序提醒：需求 R2「大项」已在 in_progress，但本次变更产生了更小、可推进且尚未开始的需求：R1。请立即并行开始它们，不要叠在大需求上等待或拖进大任务批次；若确要先做大需求，请在 changeNote 写明原因。",
    ]);
    // area 缺失也算跨仓（只有双方非空且相同才是同仓）
    const noArea = computeRequirementNudges([req("R1", { title: "小项", size: "small", area: "repo-a" }), req("R2", { title: "大项", size: "large", status: "in_progress" })], { markedInProgressIds: new Set(["R2"]) });
    expect(noArea[0]).toContain("请立即并行开始它们");
  });

  // R245-r2/F2：同仓/混杂采用 220 字硬上限内有界精炼引导（标题≤20、area≤20、多 ID 折叠），核心新规永不截断；跨仓分支仍保持原句。
  const SAME_REPO_GUIDE_R245_R2 = "同仓优先并同会话；终审/发版临界有空机即开独立worktree/新分支并行下一批（禁blockedBy干等）；无空机或有代码依赖再写暂不开工。";

  it("仅同仓：标为/已在 in_progress 都提示优先追加同一在办子会话，终审/发版临界有空闲主机立即独立 worktree/新分支并行开工下一批", () => {
    const items = [
      req("R1", { title: "同仓小项", size: "small", status: "pending", area: "sw", doneWhen: "完成" }),
      req("R2", { title: "同仓大项", size: "large", status: "in_progress", area: " SW ", doneWhen: "完成" }),
    ];
    const marked = computeRequirementNudges(items, { markedInProgressIds: new Set(["R2"]) });
    expect(marked).toEqual([
      "顺序提醒：R2「同仓大项」标为in_progress，更小可推进pending R1 同属area=sw；" + SAME_REPO_GUIDE_R245_R2,
    ]);
    expect(marked[0]).not.toContain("立即并行开始");
    const candidate = computeRequirementNudges(items, { candidateChangedIds: new Set(["R1"]) });
    expect(candidate).toEqual([
      "顺序提醒：R2「同仓大项」已在in_progress，更小可推进pending R1 同属area=sw；" + SAME_REPO_GUIDE_R245_R2,
    ]);
  });

  it("跨仓 + 同仓混杂合写同一条提醒：分段点名跨仓立即并行项与同仓优先合并/并行下一批项，不裂成两条", () => {
    const items = [
      req("R1", { title: "跨仓小项", size: "small", status: "pending", area: "cho", doneWhen: "完成" }),
      req("R2", { title: "同仓小项一", size: "small", status: "pending", area: "sw", doneWhen: "完成" }),
      req("R3", { title: "同仓小项二", size: "small", status: "pending", area: "SW", doneWhen: "完成" }),
      req("R4", { title: "在办大项", size: "large", status: "in_progress", area: "sw", doneWhen: "完成" }),
    ];
    const marked = computeRequirementNudges(items, { markedInProgressIds: new Set(["R4"]) });
    expect(marked.filter(line => line.startsWith("顺序提醒")).length, "每目标只发一条").toBe(1);
    const [line] = marked;
    expect(line).toBe(
      "顺序提醒：R4「在办大项」标为in_progress，更小可推进pending：跨仓 R1 请立即并行开始；同仓 R2、R3 同属area=sw；" + SAME_REPO_GUIDE_R245_R2,
    );
    expect(line).not.toContain("不要叠在大需求上等待或拖进大任务批次");
    const candidate = computeRequirementNudges(items, { candidateChangedIds: new Set(["R1", "R2", "R3"]) });
    expect(candidate.filter(n => n.startsWith("顺序提醒")).length).toBe(1);
    expect(candidate[0]).toBe(
      "顺序提醒：R4「在办大项」已在in_progress，更小可推进pending：跨仓 R1 请立即并行开始；同仓 R2、R3 同属area=sw；" + SAME_REPO_GUIDE_R245_R2,
    );
    expect(candidate[0]).toContain("跨仓 R1 请立即并行开始");
    expect(candidate[0]).toContain("同仓 R2、R3 同属area=sw");
    expect(candidate[0]).toContain("独立worktree/新分支并行");
    expect(candidate[0]).toContain("禁blockedBy干等");
    expect(candidate[0]).toContain("暂不开工");
  });
});

describe("R204 2.5 同 area 双 in_progress 异子会话精准防覆盖提醒", () => {
  const CONCURRENT = (area: string, ids: string) =>
    `同仓并发提醒：area=${area} 下多条 in_progress 需求分属不同子会话（${ids}），存在功能覆盖风险；同仓小需求请优先合并同一子会话，确需并行请确认已用独立 worktree 与分支隔离。`;

  it("同 area 两条 in_progress 的 assignees 完全无交集 → 恰一条提醒；同 area 多个冲突只输出一条且点名冲突项", () => {
    const disjoint = computeRequirementNudges([
      req("R1", { status: "in_progress", area: "Core", assignees: [A] }),
      req("R2", { status: "in_progress", area: "core", assignees: [B] }),
    ]);
    expect(disjoint).toEqual([CONCURRENT("core", "R1、R2")]);

    const three = computeRequirementNudges([
      req("R1", { status: "in_progress", area: "core", assignees: [A, B] }),
      req("R2", { status: "in_progress", area: "core", assignees: [C] }),
      req("R3", { status: "in_progress", area: "CORE", assignees: [B, D] }),
    ]);
    expect(three).toHaveLength(1);
    expect(three[0]).toBe(CONCURRENT("core", "R1、R2、R3"));

    const twoAreas = computeRequirementNudges([
      req("R1", { status: "in_progress", area: "alpha", assignees: [A] }),
      req("R2", { status: "in_progress", area: "alpha", assignees: [B] }),
      req("R3", { status: "in_progress", area: "beta", assignees: [C] }),
      req("R4", { status: "in_progress", area: "beta", assignees: [D] }),
    ]);
    expect(twoAreas).toEqual([CONCURRENT("alpha", "R1、R2"), CONCURRENT("beta", "R3、R4")]);
  });

  it("零误报：任一方 assignees 为空 / 同一需求内部多 assignees / 不同需求共享至少一个子会话 / 非 in_progress 或已关闭均不报", () => {
    const cases: RequirementItem[][] = [
      [req("R1", { status: "in_progress", area: "core", assignees: [A] }), req("R2", { status: "in_progress", area: "core" })],
      [req("R1", { status: "in_progress", area: "core", assignees: [] }), req("R2", { status: "in_progress", area: "core", assignees: [] })],
      [req("R1", { status: "in_progress", area: "core", assignees: [A, B, C] })],
      [req("R1", { status: "in_progress", area: "core", assignees: [A, B] }), req("R2", { status: "in_progress", area: "core", assignees: [B, C] })],
      [req("R1", { status: "in_progress", area: "core", assignees: [A] }), req("R2", { status: "in_progress", area: "core", assignees: [A] })],
      [req("R1", { status: "in_progress", area: "core", assignees: [A] }), req("R2", { status: "waiting", area: "core", assignees: [B] })],
      [req("R1", { status: "in_progress", area: "core", assignees: [A] }), req("R2", { status: "pending", area: "core", assignees: [B] })],
      [req("R1", { status: "in_progress", area: "core", assignees: [A] }), req("R2", { status: "done", area: "core", assignees: [B] })],
      [req("R1", { status: "in_progress", area: "core", assignees: [A] }), req("R2", { status: "cancelled", area: "core", assignees: [B] })],
      [req("R1", { status: "in_progress", area: "core", assignees: [A] }), req("R2", { status: "in_progress", assignees: [B] })],
      [req("R1", { status: "in_progress", area: "core", assignees: [A] }), req("R2", { status: "in_progress", area: "other", assignees: [B] })],
    ];
    for (const [index, items] of cases.entries()) {
      const nudges = computeRequirementNudges(items);
      expect(nudges.some(line => line.startsWith("同仓并发提醒")), `case ${index}: ${JSON.stringify(nudges)}`).toBe(false);
    }
  });

  it("高优先且不挤掉顺序/分批：默认 3 条上限下与顺序、分批同级轮转；area 最多 1 条；未闭索引同步透出", () => {
    const items = [
      req("R1", { title: "在办大项", size: "large", status: "in_progress", area: "core", batch: "B1" }),
      req("R2", { title: "同批小项", size: "small", status: "pending", area: "core", batch: "B1" }),
      req("R3", { title: "并发甲", size: "large", status: "in_progress", area: "repo-x", assignees: [A] }),
      req("R4", { title: "并发乙", size: "large", status: "in_progress", area: "repo-x", assignees: [B] }),
      req("R5", { title: "并发丙", size: "large", status: "in_progress", area: "repo-x", assignees: [C] }),
    ];
    const nudges = computeRequirementNudges(items);
    expect(nudges).toHaveLength(3);
    expect(nudges.some(line => line.startsWith("顺序提醒"))).toBe(true);
    expect(nudges.some(line => line.startsWith("分批提醒"))).toBe(true);
    const concurrent = nudges.filter(line => line.startsWith("同仓并发提醒"));
    expect(concurrent).toHaveLength(1);
    expect(concurrent[0]).toBe(CONCURRENT("repo-x", "R3、R4、R5"));
    expect(computeRequirementNudges(items, { limit: 0 })).toEqual([]);
    expect(computeRequirementNudges(items, { limit: 2 }).some(line => line.startsWith("同仓并发提醒"))).toBe(false);
    // 多条顺序提醒也不饿死防覆盖（与分批同级轮转）。
    const starved = [
      ...Array.from({ length: 4 }, (_, i) => req(`R${i + 1}`, { title: `大项${i + 1}`, size: "large", status: "in_progress", area: "core" })),
      req("R9", { title: "小项", size: "small", status: "pending", area: "core" }),
      req("R10", { title: "并发甲", status: "in_progress", size: "large", area: "repo-y", assignees: [A] }),
      req("R11", { title: "并发乙", status: "in_progress", size: "large", area: "repo-y", assignees: [B] }),
    ];
    const starvedResult = computeRequirementNudges(starved);
    expect(starvedResult).toHaveLength(3);
    expect(starvedResult.filter(line => line.startsWith("顺序提醒")).length).toBeGreaterThanOrEqual(1);
    expect(starvedResult.some(line => line.startsWith("同仓并发提醒：area=repo-y"))).toBe(true);

    const output = formatOpenRequirementsIndex([
      req("R1", { status: "in_progress", area: "core", assignees: [A] }),
      req("R2", { status: "in_progress", area: "core", assignees: [B] }),
    ])!;
    const lines = output.split("\n").filter(line => line.startsWith("待处理提醒："));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("同仓并发提醒：area=core");
    expect(lines[0].length).toBeLessThanOrEqual(220);
    expect(lines[0]).not.toMatch(/[\r\n]/);
  });
});

describe("R204 2.6 三端提示词同源收口", () => {
  it("checklist 第1/4条与 area/batch/mergedInto：取消逐个发版矛盾句，统一单仓边界与同子会话同批合并", () => {
    const both = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL])!;
    const onlyUpsert = buildRequirementChecklistPrompt([REQUIREMENT_UPSERT_TOOL])!;
    for (const prompt of [both, onlyUpsert]) {
      expect(prompt).not.toContain("同插件并行开发、逐个发版");
      expect(prompt).not.toContain("同插件并行开发逐个发版");
      for (const token of [
        "单仓可写边界优先于功能归类",
        "1 条需求只归属单个仓库/可写边界",
        "单 area",
        "严禁跨仓拼串",
        "严禁跨仓合并",
        "双会话写覆盖",
        "按用户目标",
        "同一子会话",
        "同一 batch",
        "一起开发、测试、审查并同批发版",
        "跨仓并行",
        "终审/发版临界不中途加塞",
        "大需求不与紧急小修复混批",
        "sameArea",
        "status/assignees",
      ]) {
        expect(prompt, `checklist 缺 ${token}`).toContain(token);
      }
      expect(prompt).toContain("同批");
      expect(prompt).toContain("各自验收关闭");
    }
  });

  it("requirement_upsert 工具描述、area、batch、mergedInto 参数描述点名单仓/改仓触发/仅同仓合并与只传 id+mergedInto", async () => {
    const tools = createRequirementTools(async () => {
      throw new Error("metadata contract test must not execute tools");
    }, () => {
      throw new Error("metadata contract test must not read the host handle");
    });
    const upsertTool = tools.find(tool => tool.name === REQUIREMENT_UPSERT_TOOL)!;
    const description = String(upsertTool.description);
    expect(description).not.toContain("同插件并行开发、逐个发版");
    for (const token of [
      "单仓可写边界优先于功能归类", "1 条需求只归属单个仓库/可写边界", "严禁跨仓拼串", "严禁跨仓合并",
      "双会话写覆盖", "同一子会话", "同 batch", "同批发版", "终审/发版临界", "大需求不与紧急小修复混批", "改仓",
    ]) {
      expect(description, `upsertTool.description 缺 ${token}`).toContain(token);
    }
    const itemSchema = (upsertTool.input as z.ZodObject).shape.items as z.ZodArray<z.ZodObject>;
    const shape = itemSchema.element.shape;
    const areaDesc = String((shape.area as z.ZodType).description ?? "");
    expect(areaDesc).toContain("单仓");
    expect(areaDesc).toContain("sameArea");
    expect(areaDesc).toContain("status");
    expect(areaDesc).toContain("assignees");
    expect(areaDesc).toContain("改仓");
    expect(areaDesc).toContain("重复相同 area 不触发");
    expect(areaDesc).toContain("空串清除");
    const batchDesc = String((shape.batch as z.ZodType).description ?? "");
    expect(batchDesc).toContain("同一子会话");
    expect(batchDesc).toContain("一起开发");
    expect(batchDesc).toContain("同批发版");
    expect(batchDesc).toContain("各自验收关闭");
    const mergedDesc = String((shape.mergedInto as z.ZodType).description ?? "");
    for (const token of ["仅同仓", "无跨仓冲突", "不同仓库/模块", "严禁跨仓合并", "只能传 id 与 mergedInto", "勿同时传 changeNote/batch", "合并说明写在目标条 changeNote"]) {
      expect(mergedDesc, `mergedInto.description 缺 ${token}`).toContain(token);
    }
  });

  it("requirement-wake 自动催派正文与三端口径一致：同仓已有开发中子会话优先追加并登记 assignees，否则 create_agent", () => {
    const decision = judgeRequirementWake({
      goal: { visible: true, paused: false, stopped: false, lastTurnOutcome: "completed" },
      main: { settled: true },
      turn: { endedNormally: true, handledRequirementIds: [], turnId: "T1" },
      user: { justMessaged: false },
      requirements: [{ id: "R1", title: "待办", status: "pending", effectiveBlockedBy: [], revision: 1 }],
      activeChoiceCardIds: [],
      children: [],
      observation: { directoryOk: true, localComplete: true, remotes: [] },
      previous: { remindedFingerprint: null },
      quietGuard: { since: 0, now: 300_000, idleThresholdMs: 300_000 },
    });
    expect(decision.action).toBe("remind");
    const text = decision.text ?? "";
    expect(text).toContain("请立即开工：同仓已有开发中子会话优先追加并登记 assignees，否则用 create_agent 派单并在 labels 写 requirement=<编号>");
    expect(text).toContain("多个用逗号分隔");
    expect(text).toContain("已在运行的会话用 requirement_upsert 传该需求 id 与 assignees");
  });
});
