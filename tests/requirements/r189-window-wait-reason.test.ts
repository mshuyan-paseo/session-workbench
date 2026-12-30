import { describe, expect, it } from "vitest";
import {
  requirementBriefItemSchema,
  requirementItemSchema,
  requirementSessionSchema,
  type RequirementItem,
} from "../../shared/contracts";
import {
  deriveRequirementLiveSubline,
  partitionRequirements,
  requirementViewOf,
  sortRequirements,
  summarizeRequirements,
  toRequirementBriefItem,
} from "../../shared/requirements";
import {
  buildRequirementChecklistPrompt,
  createRequirementTools,
  REQUIREMENT_LIST_TOOL,
  REQUIREMENT_UPSERT_TOOL,
} from "../../server/requirements/agent-tools";
import { RequirementService } from "../../server/requirements/service";
import { RequirementStore } from "../../server/requirements/store";
import { MetadataTransactionManager } from "../../server/metadata-tx";
import { fixture } from "./helpers";

/**
 * R189：「等外部窗口」用户可见文案改为「等合适时机」，并为 window_wait 需求新增可选的
 * windowWaitReason 短原因（去首尾空白后按用户可见字符计数、禁止换行、绝不截断）。
 * R233（用户经 c-154 于 2026-12-30 拍板）：上限由 8 放宽至 12，10/12 字合法、13 字整批拒绝。
 */

const MAX = 12;
const TWELVE_CJK = "任务收尾等你下班发版确认";
const THIRTEEN_CJK = "任务收尾等你下班发版确认。";
const TEN_MIXED = "等公司-pc零DSH";
const FAMILY = "👨‍👩‍👧‍👦";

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

function failureText(result: any): string {
  return String(result?.structuredContent?.error ?? result?.error ?? result?.text ?? "");
}

function briefsOf(result: any): Map<string, any> {
  const payload = JSON.parse(result.text);
  return new Map<string, any>(payload.items.map((entry: any) => [entry.id, entry]));
}

describe("R189 副行文案与短原因展示（纯函数/契约）", () => {
  it("R189 副行无原因：window_wait 显示「等合适时机」，沙漏灰不变且绝不从 latestNote/remaining/doneWhen 猜原因", () => {
    for (const status of ["pending", "in_progress"] as const) {
      const legacy = item("R1", {
        status,
        wakeExempt: "window_wait",
        latestNote: "暂不开工：等你下班再发布",
        remaining: "任务收尾等你下班",
        doneWhen: "等发布窗口期结束验收",
      });
      expect(deriveRequirementLiveSubline({ item: legacy, byId: new Map(), live: null })).toEqual({
        kind: "exempt_window",
        icon: "Hourglass",
        tone: "muted",
        text: "等合适时机",
      });
      expect(deriveRequirementLiveSubline({ item: legacy, byId: new Map(), live: null, controllerRunning: true })).toEqual({
        kind: "exempt_window",
        icon: "Hourglass",
        tone: "muted",
        text: "等合适时机",
      });
    }
    // 标题、长文本里即使出现旧文案或示例词，也不参与原因推断。
    const titleTrap = item("R2", {
      title: "等外部窗口：任务收尾",
      wakeExempt: "window_wait",
      latestNote: "等外部窗口 · 等你下班",
    });
    const subline = deriveRequirementLiveSubline({ item: titleTrap, byId: new Map(), live: null });
    expect(subline).not.toBeNull();
    expect(subline!.text).toBe("等合适时机");
    expect(subline!.text.includes("·")).toBe(false);
    expect(subline!.text.includes("等外部窗口")).toBe(false);
  });

  it("R233 副行有原因：显示「等合适时机 · 原因」，10 字与恰好 12 字中英文/字素完整显示不截断，图标语义不变", () => {
    const cases: Array<[string, string]> = [
      ["任务收尾", "等合适时机 · 任务收尾"],
      ["等你下班", "等合适时机 · 等你下班"],
      [TEN_MIXED, `等合适时机 · ${TEN_MIXED}`],
      [TWELVE_CJK, `等合适时机 · ${TWELVE_CJK}`],
      ["Release!", "等合适时机 · Release!"],
      ["e\u0301".repeat(MAX), `等合适时机 · ${"e\u0301".repeat(MAX)}`],
      [FAMILY.repeat(MAX), `等合适时机 · ${FAMILY.repeat(MAX)}`],
    ];
    for (const [reason, expected] of cases) {
      for (const status of ["pending", "in_progress"] as const) {
        const target = item("R1", { status, wakeExempt: "window_wait", windowWaitReason: reason });
        expect(deriveRequirementLiveSubline({ item: target, byId: new Map(), live: null })).toEqual({
          kind: "exempt_window",
          icon: "Hourglass",
          tone: "muted",
          text: expected,
        });
        expect(deriveRequirementLiveSubline({ item: target, byId: new Map(), live: null, controllerRunning: true })!.text).toBe(expected);
      }
    }
    // 排序与摘要语义不因新字段变化：同尺寸同状态仍按编号数值升序。
    const withReason = item("R2", { wakeExempt: "window_wait", windowWaitReason: "任务收尾" });
    const plain = item("R1");
    expect(sortRequirements([withReason, plain]).map(entry => entry.id)).toEqual(["R1", "R2"]);
    expect(summarizeRequirements([withReason, plain])).toMatchObject({ pending: 2, activeTotal: 2 });
  });

  it("R189 原因只在 window_wait 时展示：umbrella/无豁免即使带残留原因也不显示，旧数据 schema 与精简回显不伪造字段", () => {
    const umbrella = item("R1", { wakeExempt: "umbrella", windowWaitReason: "任务收尾" } as any);
    expect(deriveRequirementLiveSubline({ item: umbrella, byId: new Map(), live: null })).toEqual({
      kind: "exempt_umbrella",
      icon: "Umbrella",
      tone: "muted",
      text: "总括追踪",
    });
    const plain = item("R2", { remaining: "任务收尾", latestNote: "等你下班" } as any);
    expect(deriveRequirementLiveSubline({ item: { ...plain, windowWaitReason: "任务收尾" } as any, byId: new Map(), live: null })).toEqual({
      kind: "queued",
      icon: "Circle",
      tone: "muted",
      text: "待排期",
    });
    const legacyRaw = {
      version: 1, agentId: "legacy-r189", nextSeq: 3, archivedAt: null, updatedAt: 1,
      items: [
        item("R1", { wakeExempt: "window_wait", latestNote: "暂不开工：等你下班", remaining: "任务收尾等你下班" }),
        item("R2"),
      ],
    };
    const parsed = requirementSessionSchema.parse(legacyRaw);
    expect(parsed.items.every(entry => entry.windowWaitReason === undefined)).toBe(true);
    expect("windowWaitReason" in parsed.items[0]!).toBe(false);
    const brief = toRequirementBriefItem(parsed.items[0]!);
    expect("windowWaitReason" in brief).toBe(false);
    expect(requirementBriefItemSchema.safeParse(brief).success).toBe(true);
    const view = requirementViewOf({ items: parsed.items, archivedAt: null, updatedAt: 1 });
    expect("windowWaitReason" in view.items[0]!).toBe(false);
    expect(deriveRequirementLiveSubline({ item: parsed.items[0]!, byId: new Map(), live: null })).toEqual({
      kind: "exempt_window",
      icon: "Hourglass",
      tone: "muted",
      text: "等合适时机",
    });
    // 有原因时 schema、精简回显、视图完整透出。
    const withReason = item("R3", { wakeExempt: "window_wait", windowWaitReason: "任务收尾" });
    const parsedWith = requirementItemSchema.parse(withReason);
    expect(parsedWith.windowWaitReason).toBe("任务收尾");
    const briefWith = toRequirementBriefItem(parsedWith);
    expect(briefWith.windowWaitReason).toBe("任务收尾");
    expect(requirementBriefItemSchema.parse(briefWith).windowWaitReason).toBe("任务收尾");
    expect(requirementViewOf({ items: [parsedWith], archivedAt: null, updatedAt: 1 }).items[0]!.windowWaitReason).toBe("任务收尾");
  });

  it("R233 持久化 schema 接受 1–12 个用户可见字符的单行原因，拒绝 13 字/换行/空串且不静默截断", () => {
    const validReasons = ["任务收尾", TEN_MIXED, TWELVE_CJK, "Release!", "Release!1234", "e\u0301".repeat(MAX), FAMILY.repeat(MAX), "😀".repeat(MAX)];
    for (const reason of validReasons) {
      const parsed = requirementItemSchema.safeParse(item("R1", { wakeExempt: "window_wait", windowWaitReason: reason }));
      expect(parsed.success, `应接受 ${JSON.stringify(reason)}`).toBe(true);
      if (parsed.success) expect(parsed.data.windowWaitReason).toBe(reason);
    }
    const invalidReasons = [
      THIRTEEN_CJK, "1234567890123", "e\u0301".repeat(MAX + 1), FAMILY.repeat(MAX + 1),
      "任务收尾\n等你下班", "任务收尾\r等你下班", "任务收尾\r\n等你下班", "任务收尾\u2028等你下班", "任务收尾\u2029等你下班",
      "", "   ",
    ];
    for (const reason of invalidReasons) {
      const parsed = requirementItemSchema.safeParse(item("R1", { wakeExempt: "window_wait", windowWaitReason: reason }));
      expect(parsed.success, `应拒绝 ${JSON.stringify(reason)}`).toBe(false);
    }
  });
});

describe("R189 工具入参、工具描述与系统提示词同步", () => {
  const tools = createRequirementTools(async () => {
    throw new Error("元数据契约测试不应执行工具");
  }, () => {
    throw new Error("元数据契约测试不应读取宿主句柄");
  });
  const upsertTool = tools.find(tool => tool.name === REQUIREMENT_UPSERT_TOOL)!;
  const listTool = tools.find(tool => tool.name === REQUIREMENT_LIST_TOOL)!;
  const itemShape = ((upsertTool.input as any).shape.items as any).element.shape;
  const parseWith = (extra: any, wakeExempt: any = "window_wait") =>
    upsertTool.input.safeParse({ items: [{ title: "等合适时机需求", wakeExempt, ...extra }] });

  it("R233 工具 schema：接受 10/12 字短原因/空串/纯空白/null，拒绝 13 字/换行/非字符串，超长报错写清上限 12 与实测 13", () => {
    expect(itemShape.windowWaitReason).toBeDefined();
    expect(itemShape.windowWaitReason.safeParse("任务收尾").success).toBe(true);
    expect(itemShape.windowWaitReason.safeParse("  任务收尾  ").success).toBe(true);
    expect(itemShape.windowWaitReason.safeParse(TEN_MIXED).success).toBe(true);
    expect(itemShape.windowWaitReason.safeParse(TWELVE_CJK).success).toBe(true);
    expect(itemShape.windowWaitReason.safeParse("Release!").success).toBe(true);
    expect(itemShape.windowWaitReason.safeParse("e\u0301".repeat(MAX)).success).toBe(true);
    expect(itemShape.windowWaitReason.safeParse(FAMILY.repeat(MAX)).success).toBe(true);
    expect(itemShape.windowWaitReason.safeParse("").success).toBe(true);
    expect(itemShape.windowWaitReason.safeParse("   ").success).toBe(true);
    expect(itemShape.windowWaitReason.safeParse(null).success).toBe(true);
    for (const extra of [
      { windowWaitReason: "任务收尾" },
      { windowWaitReason: "  任务收尾  " },
      { windowWaitReason: TEN_MIXED },
      { windowWaitReason: TWELVE_CJK },
      { windowWaitReason: "" },
      { windowWaitReason: "   " },
      { windowWaitReason: null },
    ]) {
      expect(parseWith(extra).success, JSON.stringify(extra)).toBe(true);
    }
    const thirteen = parseWith({ windowWaitReason: THIRTEEN_CJK });
    expect(thirteen.success).toBe(false);
    if (!thirteen.success) {
      const message = thirteen.error.issues.map(issue => issue.message).join(" | ");
      expect(message).toContain("windowWaitReason");
      expect(message).toContain("12");
      expect(message).toContain("13");
      expect(message).toContain("上限");
      expect(message).toContain("实际");
    }
    const thirteenPadded = parseWith({ windowWaitReason: `  ${THIRTEEN_CJK}  ` });
    expect(thirteenPadded.success).toBe(false);
    if (!thirteenPadded.success) {
      const message = thirteenPadded.error.issues.map(issue => issue.message).join(" | ");
      expect(message).toContain("12");
      expect(message).toContain("13");
    }
    expect(parseWith({ windowWaitReason: FAMILY.repeat(MAX + 1) }).success).toBe(false);
    expect(parseWith({ windowWaitReason: "e\u0301".repeat(MAX + 1) }).success).toBe(false);
    for (const bad of ["任务收尾\n等你下班", "任务收尾\r等你下班", "任务收尾\r\n等你下班", "任务收尾\u2028等你下班", "\n"]) {
      const result = parseWith({ windowWaitReason: bad });
      expect(result.success, JSON.stringify(bad)).toBe(false);
      if (!result.success) {
        const message = result.error.issues.map(issue => issue.message).join(" | ");
        expect(message).toContain("windowWaitReason");
        expect(message).toContain("换行");
      }
    }
    expect(parseWith({ windowWaitReason: 123 as any }).success).toBe(false);
    expect(parseWith({ windowWaitReason: { reason: "任务收尾" } as any }).success).toBe(false);
  });

  it("R233 工具描述与系统提示词：旧文案改为「等合适时机」，说明原因≤12字并区分等需求/等窗口，长度仍守既有上限", () => {
    const upsertDescription = String(upsertTool.description ?? "");
    const listDescription = String(listTool.description ?? "");
    const wakeDescription = String(itemShape.wakeExempt.description ?? "");
    const reasonDescription = String(itemShape.windowWaitReason.description ?? "");
    for (const text of [upsertDescription, listDescription, wakeDescription, reasonDescription]) {
      expect(text).not.toContain("等外部窗口");
    }
    expect(wakeDescription).toContain("等合适时机");
    expect(wakeDescription).toContain("windowWaitReason");
    expect(wakeDescription).toContain("任务收尾");
    expect(wakeDescription).toContain("等你下班");
    expect(wakeDescription).toContain("null");
    expect(reasonDescription).toContain("等合适时机");
    expect(reasonDescription).toContain("windowWaitReason");
    expect(reasonDescription).toContain("12");
    expect(reasonDescription).toContain("任务收尾");
    expect(reasonDescription).toContain("等你下班");
    expect(reasonDescription).toContain("换行");
    expect(reasonDescription).toContain("null");
    expect(reasonDescription).toContain("window_wait");
    expect(upsertDescription).toContain("等合适时机");
    expect(upsertDescription).toContain("windowWaitReason");
    expect(upsertDescription).toContain("任务收尾");
    expect(upsertDescription).toContain("等你下班");
    expect(upsertDescription).toContain("12");
    expect(upsertDescription).toContain("清空豁免");
    expect(listDescription).toContain("windowWaitReason");
    expect(upsertDescription.length).toBeLessThanOrEqual(1714);

    const both = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL])!;
    const onlyUpsert = buildRequirementChecklistPrompt([REQUIREMENT_UPSERT_TOOL])!;
    for (const prompt of [both, onlyUpsert]) {
      // R233：任务明确要求在提示词中用半句区分「等外部窗口…同轮标 window_wait」；
      // 去掉这半句后仍不得残留把 window_wait 称为「等外部窗口」的旧文案。
      expect(prompt.replace("等外部窗口在归档/挂门铃同轮标window_wait", "")).not.toContain("等外部窗口");
      expect(prompt).toContain("等合适时机");
      expect(prompt).toContain("wakeExempt");
      expect(prompt).toContain("window_wait");
      expect(prompt).toContain("windowWaitReason");
      expect(prompt).toContain("任务收尾");
      expect(prompt).toContain("等你下班");
      expect(prompt).toContain("≤12字");
      expect(prompt).toMatch(/windowWaitReason≤12字/);
      expect(prompt).toContain("等别的需求用blockedBy");
      expect(prompt).toContain("等外部窗口在归档/挂门铃同轮标window_wait");
    }
    expect(both.length).toBeLessThanOrEqual(1373);
    expect(onlyUpsert.length).toBeLessThanOrEqual(1235);
  });
});

describe("R189 登记校验、持久化、清除联动与旧数据", () => {
  it("R233 登记落盘：短原因去首尾空白后保存，10 字与恰好 12 字中英文/字素完整保留，精简回显/视图/完整条目都带上", async () => {
    const f = await fixture("r189-store-");
    try {
      const accentTwelve = "e\u0301".repeat(MAX);
      const familyTwelve = FAMILY.repeat(MAX);
      const res = await f.callUpsert("agent-r189", [
        { title: "等发布收尾", wakeExempt: "window_wait", windowWaitReason: "任务收尾" },
        { title: "最长十二字中文原因", wakeExempt: "window_wait", windowWaitReason: `  ${TWELVE_CJK}  ` },
        { title: "十二字符号原因", wakeExempt: "window_wait", windowWaitReason: "Release!1234" },
        { title: "组合十二字符", wakeExempt: "window_wait", windowWaitReason: accentTwelve },
        { title: "表情十二字符", wakeExempt: "window_wait", windowWaitReason: familyTwelve },
        { title: "无原因等时机", wakeExempt: "window_wait" },
      ]);
      expect(res.isError, failureText(res)).toBeUndefined();
      const doc = f.paseo.readDoc("agent-r189")!;
      expect(doc.items.map(entry => entry.wakeExempt)).toEqual(Array(6).fill("window_wait"));
      expect(doc.items.map(entry => entry.windowWaitReason)).toEqual([
        "任务收尾", TWELVE_CJK, "Release!1234", accentTwelve, familyTwelve, undefined,
      ]);
      expect("windowWaitReason" in doc.items[5]!).toBe(false);

      const briefs = briefsOf(res);
      expect(briefs.get("R1")).toMatchObject({ wakeExempt: "window_wait", windowWaitReason: "任务收尾" });
      expect(briefs.get("R2")!.windowWaitReason).toBe(TWELVE_CJK);
      expect(briefs.get("R3")!.windowWaitReason).toBe("Release!1234");
      expect(briefs.get("R4")!.windowWaitReason).toBe(accentTwelve);
      expect(briefs.get("R5")!.windowWaitReason).toBe(familyTwelve);
      expect("windowWaitReason" in briefs.get("R6")!).toBe(false);
      expect("detail" in briefs.get("R2")!).toBe(false);

      const listed = briefsOf(await f.callList("agent-r189"));
      expect(listed.get("R2")).toMatchObject({ wakeExempt: "window_wait", windowWaitReason: TWELVE_CJK });
      expect("windowWaitReason" in listed.get("R6")!).toBe(false);
      for (const entry of listed.values()) {
        expect(requirementBriefItemSchema.safeParse(entry).success, `${entry.id} brief schema`).toBe(true);
      }

      const full = JSON.parse((await f.callList("agent-r189", { includeDetail: true, ids: ["R2"] })).text);
      expect(full.items[0].windowWaitReason).toBe(TWELVE_CJK);
      expect(full.items[0].detail).toBe("");

      const view = await f.callControl("agent-r189", "get");
      const viewR2 = view.items.find(entry => entry.id === "R2")!;
      expect(viewR2.windowWaitReason).toBe(TWELVE_CJK);
      const viewR6 = view.items.find(entry => entry.id === "R6")!;
      expect("windowWaitReason" in viewR6).toBe(false);
      expect(deriveRequirementLiveSubline({ item: viewR2, byId: new Map(view.items.map(entry => [entry.id, entry])), live: null })).toEqual({
        kind: "exempt_window", icon: "Hourglass", tone: "muted", text: `等合适时机 · ${TWELVE_CJK}`,
      });
      expect(deriveRequirementLiveSubline({ item: viewR6, byId: new Map(view.items.map(entry => [entry.id, entry])), live: null })).toEqual({
        kind: "exempt_window", icon: "Hourglass", tone: "muted", text: "等合适时机",
      });
    } finally {
      await f.dispose();
    }
  });

  it("R233 超长整批拒绝且零落盘：13 字报错写清上限 12 与实测 13，绝不静默截断或写入同批合法条", async () => {
    const f = await fixture("r189-too-long-");
    try {
      const writes0 = f.paseo.calls.setMetadata.length;
      const res = await f.callUpsert("agent-r189", [
        { title: "同批合法条", wakeExempt: "window_wait", windowWaitReason: "任务收尾" },
        { title: "超长十三字条", wakeExempt: "window_wait", windowWaitReason: THIRTEEN_CJK },
      ]);
      expect(res.isError).toBe(true);
      const message = failureText(res);
      expect(message).toContain("windowWaitReason");
      expect(message).toMatch(/上限\s*12/);
      expect(message).toMatch(/实际\s*13/);
      expect(message).toContain("整批未写入");
      expect(f.paseo.calls.setMetadata.length).toBe(writes0);
      expect(f.paseo.readDoc("agent-r189")).toBeNull();

      const ok = await f.callUpsert("agent-r189", [{ title: "已有条目", wakeExempt: "window_wait", windowWaitReason: "等你下班" }]);
      expect(ok.isError, failureText(ok)).toBeUndefined();
      const before = JSON.stringify(f.paseo.readDoc("agent-r189"));
      const writes1 = f.paseo.calls.setMetadata.length;

      for (const bad of [`  ${THIRTEEN_CJK}  `, "1234567890123", FAMILY.repeat(MAX + 1), "e\u0301".repeat(MAX + 1), "😀".repeat(MAX + 1)]) {
        const rejected = await f.callUpsert("agent-r189", [{ id: "R1", windowWaitReason: bad }]);
        expect(rejected.isError, `应拒绝 ${JSON.stringify(bad)}`).toBe(true);
        const msg = failureText(rejected);
        expect(msg).toContain("windowWaitReason");
        expect(msg).toMatch(/上限\s*12/);
        expect(msg).toMatch(/实际\s*13/);
        expect(f.paseo.calls.setMetadata.length).toBe(writes1);
        expect(JSON.stringify(f.paseo.readDoc("agent-r189"))).toBe(before);
      }
      // 失败后原值原样保留，未被截断成 12 字。
      expect(f.paseo.readDoc("agent-r189")!.items[0]!.windowWaitReason).toBe("等你下班");
    } finally {
      await f.dispose();
    }
  });

  it("R189 换行拒绝且零落盘：LF/CRLF/CR/U+2028/U+2029/单独换行均明确报错，不写入任何一条", async () => {
    const f = await fixture("r189-newline-");
    try {
      const badReasons = ["任务收尾\n等你下班", "任务收尾\r\n等你下班", "任务收尾\r等你下班", "任务收尾\u2028等你下班", "任务收尾\u2029等你下班", "\n"];
      for (const bad of badReasons) {
        const writes = f.paseo.calls.setMetadata.length;
        const res = await f.callUpsert("agent-r189", [
          { title: "同批合法条", wakeExempt: "window_wait", windowWaitReason: "任务收尾" },
          { title: "含换行原因", wakeExempt: "window_wait", windowWaitReason: bad },
        ]);
        expect(res.isError, JSON.stringify(bad)).toBe(true);
        const message = failureText(res);
        expect(message).toContain("windowWaitReason");
        expect(message).toContain("换行");
        expect(f.paseo.calls.setMetadata.length).toBe(writes);
        expect(f.paseo.readDoc("agent-r189")).toBeNull();
      }
    } finally {
      await f.dispose();
    }
  });

  it("R189 非 window_wait 传原因整批拒绝零落盘；已有 window_wait 只补原因或改原因放行", async () => {
    const f = await fixture("r189-not-window-wait-");
    try {
      const seeded = await f.callUpsert("agent-r189", [
        { title: "普通需求" },
        { title: "总括父需求", wakeExempt: "umbrella" },
        { title: "等发布", wakeExempt: "window_wait", windowWaitReason: "等你下班" },
      ]);
      expect(seeded.isError, failureText(seeded)).toBeUndefined();
      const before = JSON.stringify(f.paseo.readDoc("agent-r189"));
      const writes = f.paseo.calls.setMetadata.length;
      const invalidBatches: Array<[string, unknown[]]> = [
        ["新建未设豁免却传原因", [{ title: "无豁免带原因", windowWaitReason: "任务收尾" }]],
        ["新建 umbrella 却传原因", [{ title: "总括带原因", wakeExempt: "umbrella", windowWaitReason: "任务收尾" }]],
        ["更新普通条目传原因", [{ id: "R1", windowWaitReason: "任务收尾" }]],
        ["更新 umbrella 条目传原因", [{ id: "R2", windowWaitReason: "任务收尾" }]],
        ["同批清豁免仍带原因", [{ id: "R3", wakeExempt: null, windowWaitReason: "任务收尾" }]],
        ["同批改 umbrella 仍带原因", [{ id: "R3", wakeExempt: "umbrella", windowWaitReason: "任务收尾" }]],
        ["同批合法条与非法条混合", [{ id: "R3", windowWaitReason: "任务收尾" }, { id: "R1", windowWaitReason: "等你下班" }]],
        ["非字符串原因", [{ id: "R3", windowWaitReason: 42 as any }]],
      ];
      for (const [label, items] of invalidBatches) {
        const rejected = await f.callUpsert("agent-r189", items);
        expect(rejected.isError, label).toBe(true);
        const message = failureText(rejected);
        expect(message, label).toContain("windowWaitReason");
        expect(f.paseo.calls.setMetadata.length, `${label} 零落盘`).toBe(writes);
        expect(JSON.stringify(f.paseo.readDoc("agent-r189")), `${label} 文档不变`).toBe(before);
      }
      // 已有 window_wait 只补原因或替换原因：缺省 wakeExempt 仍按条目现有豁免判定。
      const first = await f.callUpsert("agent-r189", [{ id: "R3", windowWaitReason: "  任务收尾  " }]);
      expect(first.isError, failureText(first)).toBeUndefined();
      expect(f.paseo.readDoc("agent-r189")!.items[2]).toMatchObject({ wakeExempt: "window_wait", windowWaitReason: "任务收尾" });
      const replaced = await f.callUpsert("agent-r189", [{ id: "R3", windowWaitReason: TWELVE_CJK }]);
      expect(replaced.isError, failureText(replaced)).toBeUndefined();
      expect(f.paseo.readDoc("agent-r189")!.items[2]).toMatchObject({ wakeExempt: "window_wait", windowWaitReason: TWELVE_CJK });
      expect(briefsOf(replaced).get("R3")!.windowWaitReason).toBe(TWELVE_CJK);
    } finally {
      await f.dispose();
    }
  });

  it("R189 清除原因与豁免联动：空串/纯空白/null 清原因保留等合适时机；清豁免或改 umbrella 连带清原因；其它更新保留", async () => {
    const f = await fixture("r189-clear-");
    try {
      const created = await f.callUpsert("agent-r189", [
        { title: "空串清除", wakeExempt: "window_wait", windowWaitReason: "任务收尾" },
        { title: "null清除", wakeExempt: "window_wait", windowWaitReason: "等你下班" },
        { title: "纯空白清除", wakeExempt: "window_wait", windowWaitReason: "任务收尾" },
        { title: "其它更新保留", wakeExempt: "window_wait", windowWaitReason: "等你下班" },
        { title: "清豁免连带清", wakeExempt: "window_wait", windowWaitReason: "任务收尾" },
        { title: "改umbrella连带清", wakeExempt: "window_wait", windowWaitReason: "等你下班" },
      ]);
      expect(created.isError, failureText(created)).toBeUndefined();

      const clearedEmpty = await f.callUpsert("agent-r189", [{ id: "R1", windowWaitReason: "" }]);
      expect(clearedEmpty.isError, failureText(clearedEmpty)).toBeUndefined();
      expect(f.paseo.readDoc("agent-r189")!.items[0]).toMatchObject({ wakeExempt: "window_wait" });
      expect("windowWaitReason" in f.paseo.readDoc("agent-r189")!.items[0]!).toBe(false);
      expect("windowWaitReason" in briefsOf(clearedEmpty).get("R1")!).toBe(false);
      expect(deriveRequirementLiveSubline({ item: f.paseo.readDoc("agent-r189")!.items[0]!, byId: new Map(), live: null })!.text).toBe("等合适时机");

      const clearedNull = await f.callUpsert("agent-r189", [{ id: "R2", windowWaitReason: null }]);
      expect(clearedNull.isError, failureText(clearedNull)).toBeUndefined();
      expect(f.paseo.readDoc("agent-r189")!.items[1]).toMatchObject({ wakeExempt: "window_wait" });
      expect("windowWaitReason" in f.paseo.readDoc("agent-r189")!.items[1]!).toBe(false);
      expect("windowWaitReason" in briefsOf(clearedNull).get("R2")!).toBe(false);

      const clearedBlank = await f.callUpsert("agent-r189", [{ id: "R3", windowWaitReason: "   " }]);
      expect(clearedBlank.isError, failureText(clearedBlank)).toBeUndefined();
      expect(f.paseo.readDoc("agent-r189")!.items[2]).toMatchObject({ wakeExempt: "window_wait" });
      expect("windowWaitReason" in f.paseo.readDoc("agent-r189")!.items[2]!).toBe(false);

      // 清除后仍可重新填写；只更新其他字段时原因保留；替换原因同样 trim。
      const refilled = await f.callUpsert("agent-r189", [{ id: "R2", windowWaitReason: "  任务收尾  " }]);
      expect(refilled.isError, failureText(refilled)).toBeUndefined();
      expect(f.paseo.readDoc("agent-r189")!.items[1]!.windowWaitReason).toBe("任务收尾");
      const touched = await f.callUpsert("agent-r189", [{ id: "R4", remaining: "只差发布", changeNote: "继续等" }]);
      expect(touched.isError, failureText(touched)).toBeUndefined();
      expect(f.paseo.readDoc("agent-r189")!.items[3]).toMatchObject({ wakeExempt: "window_wait", windowWaitReason: "等你下班", remaining: "只差发布" });
      expect(briefsOf(touched).get("R4")!.windowWaitReason).toBe("等你下班");
      const replaced = await f.callUpsert("agent-r189", [{ id: "R4", windowWaitReason: `  ${TWELVE_CJK}  ` }]);
      expect(replaced.isError, failureText(replaced)).toBeUndefined();
      expect(f.paseo.readDoc("agent-r189")!.items[3]!.windowWaitReason).toBe(TWELVE_CJK);

      // 清豁免：原因随之一并删除，副行回到普通待排期；同时显式传 null 也合法。
      const clearExempt = await f.callUpsert("agent-r189", [{ id: "R5", wakeExempt: null, windowWaitReason: null }]);
      expect(clearExempt.isError, failureText(clearExempt)).toBeUndefined();
      const clearedR5 = f.paseo.readDoc("agent-r189")!.items[4]!;
      expect(clearedR5.wakeExempt).toBeUndefined();
      expect("wakeExempt" in clearedR5).toBe(false);
      expect("windowWaitReason" in clearedR5).toBe(false);
      expect("windowWaitReason" in briefsOf(clearExempt).get("R5")!).toBe(false);
      expect("wakeExempt" in briefsOf(clearExempt).get("R5")!).toBe(false);
      expect(deriveRequirementLiveSubline({ item: clearedR5, byId: new Map(), live: null })).toEqual({ kind: "queued", icon: "Circle", tone: "muted", text: "待排期" });

      // 改为 umbrella：原因一并删除，副行显示总括追踪。
      const toUmbrella = await f.callUpsert("agent-r189", [{ id: "R6", wakeExempt: "umbrella" }]);
      expect(toUmbrella.isError, failureText(toUmbrella)).toBeUndefined();
      const clearedR6 = f.paseo.readDoc("agent-r189")!.items[5]!;
      expect(clearedR6.wakeExempt).toBe("umbrella");
      expect("windowWaitReason" in clearedR6).toBe(false);
      expect("windowWaitReason" in briefsOf(toUmbrella).get("R6")!).toBe(false);
      expect(deriveRequirementLiveSubline({ item: clearedR6, byId: new Map(), live: null })).toEqual({ kind: "exempt_umbrella", icon: "Umbrella", tone: "muted", text: "总括追踪" });
      const view = await f.callControl("agent-r189", "get");
      expect(view.items.find(entry => entry.id === "R6")!.windowWaitReason).toBeUndefined();
    } finally {
      await f.dispose();
    }
  });

  it("R189 旧数据读取：无该字段的旧存储与旧账本自然兼容，零写盘、精简回显不输出该键，只显示「等合适时机」", async () => {
    const f = await fixture("r189-legacy-");
    try {
      f.paseo.seedDoc("agent-legacy", {
        version: 1, agentId: "agent-legacy", nextSeq: 4, archivedAt: null, updatedAt: 1,
        items: [
          item("R1", { status: "pending", wakeExempt: "window_wait", latestNote: "暂不开工：等你下班再发布", remaining: "任务收尾等你下班" }),
          item("R2", { status: "in_progress", wakeExempt: "window_wait", latestNote: "等外部窗口：任务收尾等你下班", doneWhen: "等发布窗口" }),
          item("R3", { status: "pending", latestNote: "暂不开工：任务收尾" }),
        ],
      });
      const before = JSON.stringify(f.paseo.readDoc("agent-legacy"));
      const writes = f.paseo.calls.setMetadata.length;
      const listed = briefsOf(await f.callList("agent-legacy"));
      for (const id of ["R1", "R2", "R3"]) {
        expect("windowWaitReason" in listed.get(id)!, `${id} 旧数据不输出原因键`).toBe(false);
      }
      expect(listed.get("R1")!.wakeExempt).toBe("window_wait");
      const view = await f.callControl("agent-legacy", "get");
      const byId = new Map(view.items.map(entry => [entry.id, entry]));
      for (const id of ["R1", "R2"]) {
        const entry = byId.get(id)!;
        expect(entry.windowWaitReason).toBeUndefined();
        expect("windowWaitReason" in entry).toBe(false);
        expect(deriveRequirementLiveSubline({ item: entry, byId, live: null })).toEqual({
          kind: "exempt_window", icon: "Hourglass", tone: "muted", text: "等合适时机",
        });
      }
      // R3 没有豁免：旧 latestNote 照旧走暂缓短因，不出现等合适时机字样。
      expect(deriveRequirementLiveSubline({ item: byId.get("R3")!, byId, live: null })).toEqual({
        kind: "deferred", icon: "Circle", tone: "muted", text: "暂缓 · 任务收尾",
      });
      expect(f.paseo.calls.setMetadata.length).toBe(writes);
      expect(JSON.stringify(f.paseo.readDoc("agent-legacy"))).toBe(before);
    } finally {
      await f.dispose();
    }
  });

  it("R189 前向兼容：旧版插件残留的原因在 umbrella/普通项不展示，重新设为 window_wait 且未填原因时不复活脏值", async () => {
    const f = await fixture("r189-stale-");
    try {
      f.paseo.seedDoc("agent-stale", {
        version: 1, agentId: "agent-stale", nextSeq: 4, archivedAt: null, updatedAt: 1,
        items: [
          item("R1", { status: "pending", wakeExempt: "umbrella", windowWaitReason: "任务收尾" } as any),
          item("R2", { status: "pending", windowWaitReason: "等你下班" } as any),
          item("R3", { status: "pending", wakeExempt: "window_wait", windowWaitReason: TWELVE_CJK }),
        ],
      });
      const view = await f.callControl("agent-stale", "get");
      const byId = new Map(view.items.map(entry => [entry.id, entry]));
      expect(deriveRequirementLiveSubline({ item: byId.get("R1")!, byId, live: null })).toEqual({ kind: "exempt_umbrella", icon: "Umbrella", tone: "muted", text: "总括追踪" });
      expect(deriveRequirementLiveSubline({ item: byId.get("R2")!, byId, live: null })).toEqual({ kind: "queued", icon: "Circle", tone: "muted", text: "待排期" });
      expect(deriveRequirementLiveSubline({ item: byId.get("R3")!, byId, live: null })).toEqual({ kind: "exempt_window", icon: "Hourglass", tone: "muted", text: `等合适时机 · ${TWELVE_CJK}` });
      const listed = briefsOf(await f.callList("agent-stale"));
      expect("windowWaitReason" in listed.get("R2")!).toBe(false);

      const r1 = await f.callUpsert("agent-stale", [{ id: "R1", wakeExempt: "window_wait" }]);
      expect(r1.isError, failureText(r1)).toBeUndefined();
      expect(f.paseo.readDoc("agent-stale")!.items[0]).toMatchObject({ wakeExempt: "window_wait" });
      expect("windowWaitReason" in f.paseo.readDoc("agent-stale")!.items[0]!).toBe(false);
      expect(deriveRequirementLiveSubline({ item: f.paseo.readDoc("agent-stale")!.items[0]!, byId: new Map(), live: null })!.text).toBe("等合适时机");
      const r2 = await f.callUpsert("agent-stale", [{ id: "R2", wakeExempt: "window_wait" }]);
      expect(r2.isError, failureText(r2)).toBeUndefined();
      expect("windowWaitReason" in f.paseo.readDoc("agent-stale")!.items[1]!).toBe(false);
    } finally {
      await f.dispose();
    }
  });
});

describe("R189 重启恢复、并入与拆回", () => {
  it("R189 重启恢复：真实服务重建后原因随 metadata 持久恢复，控制视图/精简回显/完整条目/副行完整", async () => {
    const f = await fixture("r189-restart-");
    try {
      const created = await f.callUpsert("agent-r189-restart", [
        { title: "等发布收尾", wakeExempt: "window_wait", windowWaitReason: "任务收尾", status: "in_progress" },
      ]);
      expect(created.isError, failureText(created)).toBeUndefined();
      await f.cleanup();
      const harness2: any = { hooks: new Map(), handlers: new Map() };
      const { createRequirementChecklistServer } = await import("../../server/requirements/index");
      const server2 = {
        paseo: f.paseo.api,
        addHook(name: string, fn: any) { harness2.hooks.set(name, fn); return () => harness2.hooks.delete(name); },
        handle(contract: { name: string }, fn: any) { harness2.handlers.set(contract.name, fn); },
      } as any;
      const cleanup2 = createRequirementChecklistServer(server2);
      try {
        const view = await harness2.handlers.get("requirement-checklist.control")!({ agentId: "agent-r189-restart", action: "get" }, { paseo: f.paseo.api });
        expect(view.visible).toBe(true);
        const restarted = view.items[0];
        expect(restarted).toMatchObject({ id: "R1", status: "in_progress", wakeExempt: "window_wait", windowWaitReason: "任务收尾" });
        expect(deriveRequirementLiveSubline({ item: restarted, byId: new Map([[restarted.id, restarted]]), live: null, controllerRunning: true })).toEqual({
          kind: "exempt_window", icon: "Hourglass", tone: "muted", text: "等合适时机 · 任务收尾",
        });
      } finally {
        await cleanup2();
      }
      const service2 = new RequirementService(new RequirementStore(f.paseo.api.agents as any, new MetadataTransactionManager(f.paseo.api.agents as any)));
      try {
        const listed = await service2.list("agent-r189-restart");
        expect(listed.items[0]).toMatchObject({ id: "R1", wakeExempt: "window_wait", windowWaitReason: "任务收尾" });
        expect("detail" in listed.items[0]!).toBe(false);
        const full = await service2.list("agent-r189-restart", "all", { includeDetail: true });
        expect(full.items[0]).toMatchObject({ wakeExempt: "window_wait", windowWaitReason: "任务收尾", status: "in_progress" });
      } finally {
        await service2.dispose();
      }
    } finally {
      await f.dispose();
    }
  });

  it("R189 并入与拆回：原因随被并入项原样保留、合并期不展示、拆回完整恢复；并入锁定字段拒绝改写原因", async () => {
    const f = await fixture("r189-merge-");
    try {
      const created = await f.callUpsert("agent-r189-merge", [
        { title: "等发布收尾", wakeExempt: "window_wait", windowWaitReason: "任务收尾" },
        { title: "主线需求" },
        { title: "总括目标也在等", wakeExempt: "window_wait", windowWaitReason: "等你下班" },
        { title: "待并入总括目标" },
      ]);
      expect(created.isError, failureText(created)).toBeUndefined();
      const merged = await f.callUpsert("agent-r189-merge", [
        { id: "R1", mergedInto: "R2" },
        { id: "R2", detail: "合并 R1 后的完整要求" },
      ]);
      expect(merged.isError, failureText(merged)).toBeUndefined();
      let doc = f.paseo.readDoc("agent-r189-merge")!;
      expect(doc.items[0]).toMatchObject({
        id: "R1", status: "cancelled", mergedInto: "R2", wakeExempt: "window_wait", windowWaitReason: "任务收尾",
      });
      expect(doc.items[1]).toMatchObject({ id: "R2", detail: "合并 R1 后的完整要求" });
      expect("wakeExempt" in doc.items[1]!).toBe(false);
      const mergedBrief = briefsOf(merged).get("R1")!;
      expect(mergedBrief).toMatchObject({ id: "R1", mergedInto: "R2", wakeExempt: "window_wait", windowWaitReason: "任务收尾" });
      expect(deriveRequirementLiveSubline({ item: doc.items[0]!, byId: new Map(doc.items.map(entry => [entry.id, entry])), live: null })).toBeNull();
      const partition = partitionRequirements(doc.items);
      expect(partition.open.map(entry => entry.id)).not.toContain("R1");
      expect([...partition.open, ...partition.closed].map(entry => entry.id)).not.toContain("R1");
      const listedMerged = briefsOf(await f.callList("agent-r189-merge", { ids: ["R1"] }));
      expect(listedMerged.get("R1")).toMatchObject({ status: "cancelled", mergedInto: "R2", wakeExempt: "window_wait", windowWaitReason: "任务收尾" });

      // 已并入项不可改原因；借拆回夹带改原因也被锁定字段拒绝，整批零落盘。
      const before = JSON.stringify(doc);
      const writes = f.paseo.calls.setMetadata.length;
      for (const items of [
        [{ id: "R1", windowWaitReason: "等你下班" }],
        [{ id: "R1", mergedInto: null, windowWaitReason: "等你下班" }],
      ]) {
        const rejected = await f.callUpsert("agent-r189-merge", items as any);
        expect(rejected.isError).toBe(true);
        expect(failureText(rejected)).toContain("R1");
        expect(f.paseo.calls.setMetadata.length).toBe(writes);
        expect(JSON.stringify(f.paseo.readDoc("agent-r189-merge"))).toBe(before);
      }

      const unmerged = await f.callUpsert("agent-r189-merge", [{ id: "R1", mergedInto: null }]);
      expect(unmerged.isError, failureText(unmerged)).toBeUndefined();
      doc = f.paseo.readDoc("agent-r189-merge")!;
      expect(doc.items[0]).toMatchObject({ id: "R1", status: "pending", wakeExempt: "window_wait", windowWaitReason: "任务收尾" });
      expect("mergedInto" in doc.items[0]!).toBe(false);
      const unmergedBrief = briefsOf(unmerged).get("R1")!;
      expect(unmergedBrief).toMatchObject({ id: "R1", status: "pending", wakeExempt: "window_wait", windowWaitReason: "任务收尾" });
      expect(deriveRequirementLiveSubline({ item: doc.items[0]!, byId: new Map(doc.items.map(entry => [entry.id, entry])), live: null })).toEqual({
        kind: "exempt_window", icon: "Hourglass", tone: "muted", text: "等合适时机 · 任务收尾",
      });
      const listedBack = briefsOf(await f.callList("agent-r189-merge", { ids: ["R1"] }));
      expect(listedBack.get("R1")).toMatchObject({ status: "pending", wakeExempt: "window_wait", windowWaitReason: "任务收尾" });

      // 目标是 window_wait 且自带原因：另一条并入目标时，目标自身原因不受影响。
      const mergedIntoWaiting = await f.callUpsert("agent-r189-merge", [
        { id: "R4", mergedInto: "R3" },
        { id: "R3", detail: "R4 并入后的完整要求" },
      ]);
      expect(mergedIntoWaiting.isError, failureText(mergedIntoWaiting)).toBeUndefined();
      doc = f.paseo.readDoc("agent-r189-merge")!;
      expect(doc.items[2]).toMatchObject({ id: "R3", status: "pending", wakeExempt: "window_wait", windowWaitReason: "等你下班", detail: "R4 并入后的完整要求" });
      expect(doc.items[3]).toMatchObject({ id: "R4", status: "cancelled", mergedInto: "R3" });
      expect(deriveRequirementLiveSubline({ item: doc.items[2]!, byId: new Map(doc.items.map(entry => [entry.id, entry])), live: null })).toEqual({
        kind: "exempt_window", icon: "Hourglass", tone: "muted", text: "等合适时机 · 等你下班",
      });
    } finally {
      await f.dispose();
    }
  });
});
