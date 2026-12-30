import { describe, expect, it } from "vitest";
import { performance } from "node:perf_hooks";
import {
  formatOpenRequirementsIndex,
  parseRequirementEmphasis,
  stripRequirementEmphasis,
} from "../../shared/requirements";
import {
  buildRequirementChecklistPrompt,
  createRequirementTools,
  REQUIREMENT_LIST_TOOL,
  REQUIREMENT_UPSERT_TOOL,
} from "../../server/requirements/agent-tools";
import type { RequirementItem } from "../../shared/contracts";

/**
 * R248：需求面板改用用户看得懂的大白话，并以 **关键词** 纯内联强调核心词。
 * 共享解析必须零依赖、严格线性、对未闭合/非法标记安全降级为字面文本；
 * 工具字段与精简提示词同步立规且不突破既有字符预算。
 */

const item = (patch: Partial<RequirementItem> = {}): RequirementItem => ({
  id: "R1",
  title: "普通需求",
  detail: "",
  status: "pending",
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  ...patch,
});

function createTools() {
  return createRequirementTools(
    async () => { throw new Error("R248 元数据契约测试不执行工具"); },
    () => { throw new Error("R248 元数据契约测试不读取宿主句柄"); },
  );
}

describe("R248 共享解析：parseRequirementEmphasis / stripRequirementEmphasis", () => {
  it("R248 解析：普通文本单段不高亮，空串返回空数组", () => {
    expect(parseRequirementEmphasis("")).toEqual([]);
    expect(parseRequirementEmphasis("修复登录闪退")).toEqual([{ text: "修复登录闪退", highlighted: false }]);
    expect(parseRequirementEmphasis("3 * 4 = 12，*重点* 仍普通")).toEqual([
      { text: "3 * 4 = 12，*重点* 仍普通", highlighted: false },
    ]);
    expect(stripRequirementEmphasis("")).toBe("");
    expect(stripRequirementEmphasis("修复登录闪退")).toBe("修复登录闪退");
  });

  it("R248 解析：单处与多处 **关键词** 成对解析，strip 与展示纯文本同源且不残留成对星号", () => {
    expect(parseRequirementEmphasis("修复**登录**闪退")).toEqual([
      { text: "修复", highlighted: false },
      { text: "登录", highlighted: true },
      { text: "闪退", highlighted: false },
    ]);
    const text = "**导出**和**搜索**都要**快**，别漏**登录**后的**周报**";
    const segments = parseRequirementEmphasis(text);
    expect(segments).toEqual([
      { text: "导出", highlighted: true },
      { text: "和", highlighted: false },
      { text: "搜索", highlighted: true },
      { text: "都要", highlighted: false },
      { text: "快", highlighted: true },
      { text: "，别漏", highlighted: false },
      { text: "登录", highlighted: true },
      { text: "后的", highlighted: false },
      { text: "周报", highlighted: true },
    ]);
    expect(segments.filter(segment => segment.highlighted).map(segment => segment.text)).toEqual(["导出", "搜索", "快", "登录", "周报"]);
    expect(stripRequirementEmphasis(text)).toBe("导出和搜索都要快，别漏登录后的周报");
    expect(stripRequirementEmphasis(text)).toBe(segments.map(segment => segment.text).join(""));
    expect(stripRequirementEmphasis(text)).not.toContain("**");
  });

  it("R248 解析：相邻普通片段自动合并，相邻高亮各自保留且标记边缘内容不丢失", () => {
    const adjacent = parseRequirementEmphasis("a**b**c**d**e");
    expect(adjacent).toEqual([
      { text: "a", highlighted: false },
      { text: "b", highlighted: true },
      { text: "c", highlighted: false },
      { text: "d", highlighted: true },
      { text: "e", highlighted: false },
    ]);
    expect(parseRequirementEmphasis("**a****b**")).toEqual([
      { text: "a", highlighted: true },
      { text: "b", highlighted: true },
    ]);
    expect(parseRequirementEmphasis("前缀** 保留 空格 **后缀")).toEqual([
      { text: "前缀", highlighted: false },
      { text: " 保留 空格 ", highlighted: true },
      { text: "后缀", highlighted: false },
    ]);
    expect(parseRequirementEmphasis("A****B")).toEqual([{ text: "A****B", highlighted: false }]);
    // 任意输出都不得出现两个相邻的普通片段。
    for (const text of ["纯文本", "a**b**cd", "**a**b**c**d", "**a****b**c", "x** **y z", "**a**\n**b**"]) {
      const segments = parseRequirementEmphasis(text);
      for (let i = 1; i < segments.length; i += 1) {
        expect(segments[i]!.highlighted || segments[i - 1]!.highlighted, `相邻普通片段未合并：${JSON.stringify(text)}`).toBe(true);
      }
      expect(segments.every(segment => segment.text.length > 0)).toBe(true);
      expect(stripRequirementEmphasis(text)).toBe(segments.map(segment => segment.text).join(""));
    }
  });

  it("R248 解析：未闭合孤立 **、空 ****、纯空白 **  **、跨行未闭合全部安全降级为字面文本", () => {
    const literals = [
      "**未闭合",
      "前面孤立 ** 后面没闭合",
      "****",
      "**  **",
      "**\t**",
      "**　**",
      "**第一行\n第二行**",
      "**第一行\r\n第二行**",
      "**第一行\r第二行**",
      "前**\n后",
    ];
    for (const text of literals) {
      const segments = parseRequirementEmphasis(text);
      expect(segments.every(segment => !segment.highlighted), `非法标记不得高亮：${JSON.stringify(text)}`).toBe(true);
      expect(segments).toEqual([{ text, highlighted: false }]);
      expect(stripRequirementEmphasis(text)).toBe(text);
    }
    // 合法高亮之后的孤立 **、空对与跨行标记仍原样留在普通文本里，不吞字、不抛错。
    expect(parseRequirementEmphasis("**标题**\n**跨\n行** 尾巴 **")).toEqual([
      { text: "标题", highlighted: true },
      { text: "\n**跨\n行** 尾巴 **", highlighted: false },
    ]);
    expect(stripRequirementEmphasis("**标题**\n**跨\n行** 尾巴 **")).toBe("标题\n**跨\n行** 尾巴 **");
    expect(parseRequirementEmphasis("**有效** 中间 **** 和 **  **")).toEqual([
      { text: "有效", highlighted: true },
      { text: " 中间 **** 和 **  **", highlighted: false },
    ]);
  });

  it("R248 解析：10,000 组重复 ** 压力输入保持严格 O(N) 线性耗时且不丢字不抛错", () => {
    const paired = "**x ".repeat(10000);
    const startPaired = performance.now();
    const pairedSegments = parseRequirementEmphasis(paired);
    const pairedStripped = stripRequirementEmphasis(paired);
    const pairedMs = performance.now() - startPaired;
    expect(paired.length).toBe(40000);
    // 交替出现的成对标记把每两个 `**x ` 解析成「高亮 x  + 普通 x 」，共 10,000 段且逐段与原文等长，零回溯零丢字。
    expect(pairedSegments.length).toBe(10000);
    expect(pairedSegments.every((segment, index) => segment.text === "x " && segment.highlighted === (index % 2 === 0))).toBe(true);
    expect(pairedStripped).toBe("x ".repeat(10000));
    expect(pairedMs, `10,000 组重复 **x 实测 ${pairedMs.toFixed(2)}ms，必须严格线性`).toBeLessThan(500);

    const invalid = "** ".repeat(10000);
    const startInvalid = performance.now();
    const invalidSegments = parseRequirementEmphasis(invalid);
    const invalidStripped = stripRequirementEmphasis(invalid);
    const invalidMs = performance.now() - startInvalid;
    expect(invalidSegments).toEqual([{ text: invalid, highlighted: false }]);
    expect(invalidStripped).toBe(invalid);
    expect(invalidMs, `10,000 组空纯空白 ** 实测 ${invalidMs.toFixed(2)}ms，必须严格线性`).toBeLessThan(500);
  });
});

describe("R248 系统索引与工具规范：去星号、面向用户大白话与关键词预算", () => {
  it("R248 未闭索引：展示标题经 stripRequirementEmphasis 去掉成对标记，不出现裸星号且非法字面原样保留", () => {
    const index = formatOpenRequirementsIndex([
      item({ id: "R1", title: "修复**登录**闪退", status: "in_progress", remaining: "补测试" }),
      item({ id: "R2", title: "导出**周报**和**对账表**", status: "pending" }),
      item({ id: "R3", title: "字面****保留", status: "pending" }),
    ])!;
    const lines = index.split("\n");
    const r1 = lines.find(line => line.startsWith("- R1 | "))!;
    const r2 = lines.find(line => line.startsWith("- R2 | "))!;
    const r3 = lines.find(line => line.startsWith("- R3 | "))!;
    expect(r1).toContain("| 修复登录闪退 |");
    expect(r1).not.toContain("**");
    expect(r2).toContain("| 导出周报和对账表 |");
    expect(r2).not.toContain("**");
    expect(r3).toContain("| 字面****保留 |");
  });

  it("R248 工具字段 title：面向用户大白话短标题，用 **关键词** 突出 1–2 个核心词，禁整句加粗与内部噪声", () => {
    const upsert = createTools().find(tool => tool.name === REQUIREMENT_UPSERT_TOOL)!;
    const shape = (upsert.input as any).shape.items.element.shape;
    const description = String(shape.title.description ?? "");
    for (const token of ["面向用户", "短标题", "大白话", "**关键词**", "核心词", "禁整句加粗", "仓库缩写", "文件名", "函数名", "会话 ID", "提交哈希"]) {
      expect(description, `title.description 缺少「${token}」`).toContain(token);
    }
    expect(description).toMatch(/1[–\-~至到]2/);
    expect(description).toContain("新增必填");
  });

  it("R248 工具字段 doneWhen：面向用户的完成标准（卡片展开展示），大白话写清用户可见结果，可用 **关键词** 突出 1–2 词", () => {
    const upsert = createTools().find(tool => tool.name === REQUIREMENT_UPSERT_TOOL)!;
    const shape = (upsert.input as any).shape.items.element.shape;
    const description = String(shape.doneWhen.description ?? "");
    for (const token of ["面向用户", "完成标准", "卡片展开展示", "大白话", "用户可见结果", "**关键词**", "关键词", "staleTurns", "纯空白"]) {
      expect(description, `doneWhen.description 缺少「${token}」`).toContain(token);
    }
    expect(description).toMatch(/1[–\-~至到]2/);
    expect(description).toMatch(/达成.*(?:即完成|即标\s*done)/);
  });

  it("R248 工具字段 changeNote：面向用户的最新进展（卡片展开直接展示），大白话写清做到哪一步，可用 **关键词** 突出 1–3 个关键进展且禁内部术语", () => {
    const upsert = createTools().find(tool => tool.name === REQUIREMENT_UPSERT_TOOL)!;
    const shape = (upsert.input as any).shape.items.element.shape;
    const description = String(shape.changeNote.description ?? "");
    for (const token of ["面向用户", "最新进展", "卡片展开直接展示给用户", "大白话", "做到哪一步", "**关键词**", "关键进展", "禁堆内部术语", "函数名", "哈希"]) {
      expect(description, `changeNote.description 缺少「${token}」`).toContain(token);
    }
    expect(description).toMatch(/1[–\-~至到]3/);
    expect(description).not.toBe("本次变更说明（保留在需求账本历史中供 AI 核对）");
    expect(description).toContain("需求账本");
  });

  it("R248 精简提示词与工具描述：同步 title/doneWhen/changeNote 用户大白话+**关键词** 规范，且不突破既有字符预算", () => {
    const tools = createTools();
    const upsert = tools.find(tool => tool.name === REQUIREMENT_UPSERT_TOOL)!;
    const both = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL])!;
    const onlyUpsert = buildRequirementChecklistPrompt([REQUIREMENT_UPSERT_TOOL])!;
    const onlyList = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL])!;
    const compactRule = "title/doneWhen/changeNote写用户大白话并用**关键词**突出1-2词";
    for (const [name, text] of [["both checklist", both], ["onlyUpsert checklist", onlyUpsert]] as const) {
      expect(text, `${name} 缺少三字段大白话关键词规范`).toContain(compactRule);
      expect(text, `${name} 第 1 条须同步规范`).toMatch(/^1\. .*title\/doneWhen\/changeNote/m);
    }
    expect(String(upsert.description)).toContain(compactRule);
    expect(onlyList).not.toContain(REQUIREMENT_UPSERT_TOOL);
    expect(onlyList).not.toContain(compactRule);
    expect(both.length, `both checklist 实测 ${both.length} 必须 ≤1373`).toBeLessThanOrEqual(1373);
    expect(onlyUpsert.length, `onlyUpsert checklist 实测 ${onlyUpsert.length} 必须 ≤1235`).toBeLessThanOrEqual(1235);
    expect(onlyList.length, `onlyList checklist 实测 ${onlyList.length} 必须 ≤273`).toBeLessThanOrEqual(273);
    expect(String(upsert.description).length, `requirement_upsert.description 实测 ${String(upsert.description).length} 必须 ≤1714`).toBeLessThanOrEqual(1714);
  });
});
