import { describe, expect, it } from "vitest";
import {
  REQUIREMENT_WINDOW_WAIT_REASON_MAX_CHARS,
  inspectRequirementWindowWaitReason,
  requirementBriefItemSchema,
  requirementItemSchema,
  requirementWindowWaitReasonSchema,
  type RequirementItem,
  type RequirementStatus,
  type RequirementView,
} from "../../shared/contracts";
import {
  formatOpenRequirementsIndex,
  isRequirementPillVisible,
  requirementSessionState,
  summarizeRequirements,
} from "../../shared/requirements";
import { requirementPill } from "../../client/requirements/requirement-view";
import {
  buildRequirementChecklistPrompt,
  createRequirementTools,
  REQUIREMENT_LIST_TOOL,
  REQUIREMENT_UPSERT_TOOL,
} from "../../server/requirements/agent-tools";
import { fixture } from "./helpers";

/**
 * R233（用户经确认卡 c-154 于 2026-12-30 拍板）：
 * 1. 有效需求 activeTotal <= 1 隐藏需求胶囊，RequirementPanel 桌面弹层同步自动关闭且不发 live；
 * 2. windowWaitReason 用户可见字符上限由 8 放宽至 12，10/12 字合法、13 字整批拒绝绝不截断；
 * 3. <session-requirements-open> 索引「等：」列静态回显 window_wait（零扫描、零额外 RPC）。
 */

const TEN_MIXED = "等公司-pc零DSH";
const TWELVE_CJK = "任务收尾等你下班发版确认";
const THIRTEEN_CJK = `${TWELVE_CJK}。`;
const TWELVE_MIXED = "等公司-pc零DSH窗口";
const THIRTEEN_MIXED = "等公司-pc零DSH窗口开";

function item(id: string, over: Partial<RequirementItem> = {}): RequirementItem {
  return {
    id,
    title: `需求 ${id}`,
    detail: `需求 ${id} 的完整说明`,
    status: "pending",
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function viewOf(items: RequirementItem[], patch: Partial<RequirementView> = {}): RequirementView {
  const summary = summarizeRequirements(items);
  return {
    visible: items.length > 0,
    sessionState: requirementSessionState(summary),
    items,
    summary,
    updatedAt: 1,
    ...patch,
  };
}

function failureText(result: any): string {
  return String(result?.structuredContent?.error ?? result?.error ?? result?.text ?? "");
}

describe("R233 项1：需求胶囊可见性唯一真相源", () => {
  it("隐藏/无视图/不可见/空清单一律隐藏", () => {
    expect(isRequirementPillVisible(null)).toBe(false);
    expect(isRequirementPillVisible(undefined)).toBe(false);
    expect(isRequirementPillVisible(viewOf([]))).toBe(false);
    const twoActive = viewOf([item("R1"), item("R2")]);
    expect(isRequirementPillVisible({ ...twoActive, visible: false })).toBe(false);
    expect(isRequirementPillVisible({ ...twoActive, items: [] })).toBe(false);
  });

  it("0 条或仅 1 条有效需求（pending/in_progress/waiting/done/cancelled/仅已并入）一律隐藏，胶囊返回 null", () => {
    const statuses: RequirementStatus[] = ["pending", "in_progress", "waiting", "done", "cancelled"];
    for (const status of statuses) {
      const view = viewOf([item("R1", { status })]);
      expect(isRequirementPillVisible(view), `${status} 单条隐藏`).toBe(false);
      expect(requirementPill(view), `${status} 单条胶囊为 null`).toBeNull();
    }
    const mergedOnly = viewOf([item("R1", { status: "cancelled", mergedInto: "R9" })]);
    expect(mergedOnly.summary).toMatchObject({ activeTotal: 0, merged: 1 });
    expect(isRequirementPillVisible(mergedOnly)).toBe(false);
    expect(requirementPill(mergedOnly)).toBeNull();
    const cancelledPlusDone = viewOf([item("R1", { status: "done" }), item("R2", { status: "cancelled" })]);
    expect(cancelledPlusDone.summary).toMatchObject({ activeTotal: 1, cancelled: 1 });
    expect(isRequirementPillVisible(cancelledPlusDone)).toBe(false);
    expect(requirementPill(cancelledPlusDone)).toBeNull();
  });

  it("仅 activeTotal >= 2 时显示；已完成、待确认与普通进度文案口径保持", () => {
    const twoPending = viewOf([item("R1"), item("R2")]);
    expect(isRequirementPillVisible(twoPending)).toBe(true);
    expect(requirementPill(twoPending)).toEqual({ title: "需求清单", label: "需求 · 0/2" });

    const twoDone = viewOf([item("R1", { status: "done" }), item("R2", { status: "done" })]);
    expect(isRequirementPillVisible(twoDone)).toBe(true);
    expect(requirementPill(twoDone)).toEqual({ title: "需求清单", label: "需求 · 已完成 2/2" });

    const waitingAndDone = viewOf([item("R1", { status: "waiting" }), item("R2", { status: "done" })]);
    expect(isRequirementPillVisible(waitingAndDone)).toBe(true);
    expect(requirementPill(waitingAndDone)).toEqual({ title: "需求清单", label: "需求 · 待确认 1/2" });

    const waitingOnlyTwo = viewOf([item("R1", { status: "waiting" }), item("R2", { status: "waiting" })]);
    expect(isRequirementPillVisible(waitingOnlyTwo)).toBe(true);
    expect(requirementPill(waitingOnlyTwo)).toEqual({ title: "需求清单", label: "需求 · 待确认 0/2" });

    const mixed = viewOf([
      item("R1", { status: "in_progress" }),
      item("R2", { status: "waiting" }),
      item("R3", { status: "cancelled" }),
    ]);
    expect(isRequirementPillVisible(mixed)).toBe(true);
    expect(requirementPill(mixed)).toEqual({ title: "需求清单", label: "需求 · 0/2" });
  });
});

describe("R233 项2：windowWaitReason 上限 12 个用户可见字符", () => {
  it("常量、校验内核与持久化/精简 schema 统一为 12；10 字与 12 字合法且不截断", () => {
    expect(REQUIREMENT_WINDOW_WAIT_REASON_MAX_CHARS).toBe(12);
    for (const reason of [TEN_MIXED, TWELVE_CJK, TWELVE_MIXED, "Release!1234", "e\u0301".repeat(12), "👨‍👩‍👧‍👦".repeat(12)]) {
      const inspected = inspectRequirementWindowWaitReason(`  ${reason}  `);
      expect(inspected, reason).toEqual({ kind: "set", value: reason, length: expect.any(Number) });
      if (inspected.kind === "set") {
        expect(inspected.length, `${reason} 可见字符数`).toBe(reason === "e\u0301".repeat(12) || reason === "👨‍👩‍👧‍👦".repeat(12) ? 12 : Array.from(reason).length);
      }
      expect(requirementWindowWaitReasonSchema.safeParse(reason).success, reason).toBe(true);
      const parsed = requirementItemSchema.safeParse(item("R1", { wakeExempt: "window_wait", windowWaitReason: reason }));
      expect(parsed.success, reason).toBe(true);
      if (parsed.success) expect(parsed.data.windowWaitReason).toBe(reason);
      const brief = requirementBriefItemSchema.safeParse({
        id: "R1", title: "需求", status: "pending", revision: 1, updatedAt: 1,
        wakeExempt: "window_wait", windowWaitReason: reason,
      });
      expect(brief.success, `${reason} brief`).toBe(true);
    }
  });

  it("13 字（中英文/字素）拒绝，报错写清上限 12 与实际 13、绝不截断；换行仍拒绝", () => {
    for (const reason of [THIRTEEN_CJK, THIRTEEN_MIXED, "e\u0301".repeat(13), "👨‍👩‍👧‍👦".repeat(13)]) {
      const inspected = inspectRequirementWindowWaitReason(` ${reason} `);
      expect(inspected.kind, reason).toBe("error");
      if (inspected.kind === "error") {
        expect(inspected.reason).toBe("too_long");
        expect(inspected.length).toBe(13);
        expect(inspected.message).toContain("上限 12 个字符");
        expect(inspected.message).toContain("实际 13 个字符");
        expect(inspected.message).toContain("绝不截断");
      }
      expect(requirementWindowWaitReasonSchema.safeParse(reason).success, reason).toBe(false);
      expect(requirementItemSchema.safeParse(item("R1", { wakeExempt: "window_wait", windowWaitReason: reason })).success, reason).toBe(false);
      expect(requirementBriefItemSchema.safeParse({
        id: "R1", title: "需求", status: "pending", revision: 1, updatedAt: 1,
        wakeExempt: "window_wait", windowWaitReason: reason,
      }).success, `${reason} brief`).toBe(false);
    }
    for (const bad of ["任务收尾\n等你下班", "任务收尾\r\n等你下班", "任务收尾\u2028等你下班", "\n"]) {
      expect(inspectRequirementWindowWaitReason(bad).kind, JSON.stringify(bad)).toBe("error");
    }
  });

  it("工具 schema：10 字/12 字合法通过，13 字拒绝并报上限 12 与实际 13", () => {
    const tools = createRequirementTools(async () => { throw new Error("不应执行"); }, () => { throw new Error("不应读取"); });
    const upsertTool = tools.find(tool => tool.name === REQUIREMENT_UPSERT_TOOL)!;
    const parseReason = (reason: unknown) => upsertTool.input.safeParse({
      items: [{ title: "等窗口需求", wakeExempt: "window_wait", windowWaitReason: reason }],
    });
    for (const reason of [TEN_MIXED, TWELVE_CJK, TWELVE_MIXED]) {
      expect(parseReason(reason).success, reason).toBe(true);
    }
    const tooLong = parseReason(THIRTEEN_CJK);
    expect(tooLong.success).toBe(false);
    if (!tooLong.success) {
      const message = tooLong.error.issues.map(issue => issue.message).join(" | ");
      expect(message).toContain("windowWaitReason");
      expect(message).toContain("上限 12 个字符");
      expect(message).toContain("实际 13 个字符");
      expect(message).toContain("绝不截断");
    }
    const reasonDescription = String((((upsertTool.input as any).shape.items as any).element.shape.windowWaitReason.description) ?? "");
    const upsertDescription = String(upsertTool.description ?? "");
    for (const text of [reasonDescription, upsertDescription]) {
      expect(text).toContain("12");
      expect(text).not.toMatch(/(?:上限|最多|≤)\s*8(?:\s*个)?字?/);
    }
  });

  it("服务登记：10 字与 12 字原因去首尾空白后原样落盘；13 字混在同批时整批拒绝、零落盘、不截断", async () => {
    const f = await fixture("r233-window-");
    try {
      const first = await f.callUpsert("agent-r233", [
        { title: "十字混合原因", wakeExempt: "window_wait", windowWaitReason: `  ${TEN_MIXED}  ` },
        { title: "十二字中文原因", wakeExempt: "window_wait", windowWaitReason: `  ${TWELVE_CJK}  ` },
        { title: "十二字混合原因", wakeExempt: "window_wait", windowWaitReason: TWELVE_MIXED },
      ]);
      expect(first.isError, failureText(first)).toBeUndefined();
      let doc = f.paseo.readDoc("agent-r233")!;
      expect(doc.items.map(entry => entry.windowWaitReason)).toEqual([TEN_MIXED, TWELVE_CJK, TWELVE_MIXED]);
      const briefReasons = JSON.parse(first.text).items.map((entry: any) => entry.windowWaitReason);
      expect(briefReasons).toEqual(expect.arrayContaining([TEN_MIXED, TWELVE_CJK, TWELVE_MIXED]));

      const before = JSON.stringify(doc);
      const writesBefore = f.paseo.calls.setMetadata.length;
      const rejected = await f.callUpsert("agent-r233", [
        { title: "同批合法新条", wakeExempt: "window_wait", windowWaitReason: "等你下班" },
        { id: "R1", windowWaitReason: `  ${THIRTEEN_CJK}  ` },
      ]);
      expect(rejected.isError).toBe(true);
      const message = failureText(rejected);
      expect(message).toContain("windowWaitReason");
      expect(message).toContain("上限 12 个字符");
      expect(message).toContain("实际 13 个字符");
      expect(message).toContain("绝不截断");
      doc = f.paseo.readDoc("agent-r233")!;
      expect(JSON.stringify(doc)).toBe(before);
      expect(doc.items).toHaveLength(3);
      expect(doc.items.map(entry => entry.windowWaitReason)).toEqual([TEN_MIXED, TWELVE_CJK, TWELVE_MIXED]);
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
    } finally {
      await f.cleanup();
    }
  });

  it("R233 工具提示词：≤12 字并区分等需求用 blockedBy、等外部窗口同轮标 window_wait；预算不增", () => {
    const both = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL])!;
    const onlyUpsert = buildRequirementChecklistPrompt([REQUIREMENT_UPSERT_TOOL])!;
    for (const prompt of [both, onlyUpsert]) {
      expect(prompt).toMatch(/windowWaitReason≤12字/);
      expect(prompt).not.toMatch(/windowWaitReason≤8字/);
      expect(prompt).toContain("等别的需求用blockedBy");
      expect(prompt).toContain("等外部窗口在归档/挂门铃同轮标window_wait");
      expect(prompt).toContain("任务收尾");
      expect(prompt).toContain("等你下班");
    }
    expect(both.length).toBeLessThanOrEqual(1373);
    expect(onlyUpsert.length).toBeLessThanOrEqual(1235);
  });
});

describe("R233 项3：未闭索引「等：」列静态回显 window_wait（零扫描/零额外 RPC）", () => {
  it("有原因显示 窗口(<reason>)，无原因显示 窗口；与生效 blockedBy 组合且不丢等待因素；umbrella/普通不误显", () => {
    const items: RequirementItem[] = [
      item("R231", { title: "依赖甲", status: "pending" }),
      item("R222", { title: "依赖乙", status: "in_progress" }),
      item("R223", {
        title: "窗口并等依赖", status: "pending", wakeExempt: "window_wait", windowWaitReason: "等最后2仓",
        blockedBy: [{ id: "R231", evidence: "等 R231" }, { id: "R222", evidence: "等 R222" }],
      }),
      item("R224", { title: "仅窗口有原因", status: "in_progress", wakeExempt: "window_wait", windowWaitReason: TEN_MIXED }),
      item("R225", { title: "仅窗口无原因", status: "pending", wakeExempt: "window_wait" }),
      item("R226", { title: "等用户确认", status: "waiting" }),
      item("R227", { title: "用户加窗口", status: "waiting", wakeExempt: "window_wait", windowWaitReason: "等窗口" }),
      item("R228", { title: "用户加依赖", status: "waiting", blockedBy: [{ id: "R231", evidence: "等 R231" }] }),
      item("R229", { title: "总括不误显", status: "pending", wakeExempt: "umbrella", windowWaitReason: "旧脏原因" } as any),
      item("R230", { title: "普通无依赖", status: "pending", remaining: "等窗口", latestNote: "等外部窗口" }),
      item("R232", {
        title: "窗口依赖已关闭", status: "pending", wakeExempt: "window_wait", windowWaitReason: "等你下班",
        blockedBy: [{ id: "R299", evidence: "旧依赖已关闭" }],
      }),
      item("R299", { title: "已关闭依赖", status: "done" }),
    ];
    const output = formatOpenRequirementsIndex(items)!;
    const entryLines = output.split("\n").filter(line => line.startsWith("- "));
    expect(entryLines).toHaveLength(11);
    const waitingOf = new Map<string, string>();
    for (const line of entryLines) {
      expect(line).not.toMatch(/[\r\n]/);
      const fields = line.slice(2).split(" | ");
      expect(fields).toHaveLength(5);
      waitingOf.set(fields[0]!, fields[4]!);
    }
    expect(waitingOf.get("R223")).toBe("等：R231、R222、窗口(等最后2仓)");
    expect(waitingOf.get("R224")).toBe("等：窗口(等公司-pc零DSH)");
    expect(waitingOf.get("R225")).toBe("等：窗口");
    expect(waitingOf.get("R226")).toBe("等：用户");
    expect(waitingOf.get("R227")).toBe("等：用户、窗口(等窗口)");
    expect(waitingOf.get("R228")).toBe("等：R231、用户");
    expect(waitingOf.get("R229")).toBe("等：无");
    expect(waitingOf.get("R230")).toBe("等：无");
    expect(waitingOf.get("R231")).toBe("等：无");
    expect(waitingOf.get("R222")).toBe("等：无");
    expect(waitingOf.get("R232")).toBe("等：窗口(等你下班)");
    expect(output).not.toContain("R299");
    // 同一输入重复格式化结果逐字一致；纯函数不读时钟、不发 RPC、不落盘。
    expect(formatOpenRequirementsIndex(items)).toBe(output);
  });
});
