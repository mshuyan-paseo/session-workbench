import { createElement as h } from "react";
import { expect, test } from "vitest";

import {
  assertCleanStructure,
  renderStructure,
  unmountStructure,
  type JsonNode,
} from "../../scripts/ui-structure/structure-check";
import { RequirementCard } from "../../client/requirements/card";
import type { RequirementItem } from "../../shared/contracts";

/**
 * R248 UI 结构回归（canonical-v3 node 结构，仅验证真实组件输出；真实排版/计算样式由
 * tests/r248-requirement-emphasis-browser.mjs 在 Edge 实测）：
 *  - 标题内 **关键词** 只产出嵌套的纯内联 <Text>，无背景块/胶囊/padding；
 *  - 未完成标题高亮 = 主题 accent + 600；已关闭标题高亮仅 600，继承外层灰化删除线；
 *  - 完成标准/最新进展高亮 = 正文主色 + 600，普通说明保持次要色 + 400；
 *  - 展开区只出现「总目标 / 暂缓等待（· 原因）」与带目标标题的等待行，不再泄露内部调度术语；
 *  - 读屏无障碍名去除成对 ** 标记。
 */

const theme = {
  colors: {
    surface0: "#000", surface1: "#111", surface2: "#222", foreground: "#fafafa", foregroundMuted: "#a1a5a4",
    accent: "#20744a", accentForeground: "#fff", border: "#444", statusSuccess: "#0c0", statusWarning: "#fc0", statusDanger: "#f00",
  },
  fontSize: { base: 14, sm: 12 },
} as any;
const colors = theme.colors;

const item = (patch: Partial<RequirementItem> = {}): RequirementItem => ({
  id: "R1", title: "需求", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1, ...patch,
});

const MARK_TEST_ID = "requirement-emphasis-mark";

function walk(node: JsonNode | string | null | undefined, visit: (node: JsonNode, ancestors: JsonNode[]) => void, ancestors: JsonNode[] = []): void {
  if (node === null || node === undefined || typeof node === "string") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit, ancestors);
    return;
  }
  visit(node, ancestors);
  for (const child of node.children ?? []) {
    if (typeof child !== "string") walk(child, visit, [...ancestors, node]);
  }
}

function markHits(tree: JsonNode): Array<{ node: JsonNode; ancestors: JsonNode[] }> {
  const hits: Array<{ node: JsonNode; ancestors: JsonNode[] }> = [];
  walk(tree, (node, ancestors) => {
    if (node.type === "Text" && node.props?.testID === MARK_TEST_ID) hits.push({ node, ancestors });
  });
  return hits;
}

function textContent(node: JsonNode | string | null | undefined): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string") return node;
  return (node.children ?? []).map(child => textContent(child)).join("");
}

/** 顶层文本块（外层 <Text> 的完整文本，嵌套高亮标记并入其外层，不重复计数）。 */
function topLevelTextBlocks(node: JsonNode | string | null | undefined, insideText = false, out: string[] = []): string[] {
  if (node === null || node === undefined || typeof node === "string") return out;
  if (node.type === "Text") {
    if (!insideText) out.push(textContent(node));
    return out;
  }
  for (const child of node.children ?? []) topLevelTextBlocks(child, insideText, out);
  return out;
}

function rowFrame(tree: JsonNode, id: string): JsonNode {
  let found: JsonNode | null = null;
  walk(tree, node => {
    if (found || node.type !== "View") return;
    const children = node.children ?? [];
    if (children.some(child => typeof child !== "string" && child.type === "Pressable" && String(child.props?.accessibilityLabel ?? "").startsWith(`${id} `))) found = node;
  });
  expect(found, `row frame ${id}`).toBeTruthy();
  return found!;
}

function rowButton(tree: JsonNode, id: string): JsonNode {
  const frame = rowFrame(tree, id);
  const button = (frame.children ?? []).find(child => typeof child !== "string" && child.type === "Pressable" && String(child.props?.accessibilityLabel ?? "").startsWith(`${id} `));
  expect(button, `row button ${id}`).toBeTruthy();
  return button as JsonNode;
}

function rowTexts(tree: JsonNode, id: string): string[] {
  return topLevelTextBlocks(rowFrame(tree, id));
}

async function renderCard(items: RequirementItem[], patch: Record<string, unknown> = {}) {
  return renderStructure(h(RequirementCard, { items, theme, ...patch }));
}

test("R248 结构：标题 **关键词** 纯内联高亮——未完成项 accent+600、已关闭项仅 600 继承灰化删除线、普通标题零碎裂且读屏无星号", async () => {
  const items = [
    item({ id: "R1", title: "修复**登录**闪退", status: "pending" }),
    item({ id: "R2", title: "导出**周报**并**核对格式**", status: "in_progress" }),
    item({ id: "R3", title: "普通需求", status: "pending" }),
    item({ id: "R4", title: "**清理**旧缓存", status: "done" }),
    item({ id: "R5", title: "**下线**旧入口", status: "cancelled" }),
  ];
  for (const compact of [false, true]) {
    const renderer = await renderCard(items, { compact });
    const tree = renderer.toJSON() as JsonNode;
    assertCleanStructure(tree);
    expect(tree).toBeTruthy();

    const expectedMarks: Record<string, string[]> = {
      R1: ["登录"], R2: ["周报", "核对格式"], R3: [], R4: ["清理"], R5: ["下线"],
    };
    for (const entry of items) {
      const rowMarks = markHits(rowButton(tree, entry.id));
      expect(rowMarks.map(hit => textContent(hit.node)), `${entry.id} 标题高亮`).toEqual(expectedMarks[entry.id]);
    }
    const marks = markHits(tree);
    expect(marks).toHaveLength(5);
    expect(marks.map(hit => textContent(hit.node)).sort()).toEqual(["下线", "周报", "核对格式", "清理", "登录"].sort());
    for (const hit of marks) {
      const keyword = textContent(hit.node);
      const parent = hit.ancestors[hit.ancestors.length - 1];
      expect(parent?.type, `${keyword} 必须直接嵌套在外层标题 Text 中`).toBe("Text");
      expect(parent?.props?.testID).not.toBe(MARK_TEST_ID);
      const open = keyword === "登录" || keyword === "周报" || keyword === "核对格式";
      if (open) {
        expect(hit.node.props.style, `未完成标题高亮 ${keyword}`).toEqual({ color: colors.accent, fontWeight: "600" });
      } else {
        expect(hit.node.props.style, `已关闭标题高亮 ${keyword} 只轻加字重`).toEqual({ fontWeight: "600" });
        expect(hit.node.props.style.color).toBeUndefined();
      }
      expect(Object.keys(hit.node.props.style).sort()).toEqual(open ? ["color", "fontWeight"] : ["fontWeight"]);
      for (const forbidden of ["backgroundColor", "borderRadius", "padding", "paddingHorizontal", "paddingVertical", "margin", "display"]) {
        expect(hit.node.props.style[forbidden], `行内高亮不得带块级样式 ${forbidden}`).toBeUndefined();
      }
    }

    const titleOuter = (id: string) => {
      const blocks = topLevelTextBlocks(rowButton(tree, id));
      expect(blocks.length).toBeGreaterThanOrEqual(1);
      return blocks[0]!;
    };
    // R243 × R248：标题外层 <Text> 同时承载行首轻量编号与高亮标题，纯文本为「Rxxx 标题」。
    expect(rowTexts(tree, "R1")[0]).toBe("R1 修复登录闪退");
    expect(rowTexts(tree, "R2")[0]).toBe("R2 导出周报并核对格式");
    expect(rowTexts(tree, "R3")[0]).toBe("R3 普通需求");
    expect(rowTexts(tree, "R4")[0]).toBe("R4 清理旧缓存");
    expect(rowTexts(tree, "R5")[0]).toBe("R5 下线旧入口");
    for (const id of ["R1", "R2", "R3", "R4", "R5"]) {
      expect(rowTexts(tree, id).join("\n"), `${id} 不得出现裸 **`).not.toContain("**");
    }

    // 普通标题不产生高亮嵌套 Text（保持 R71 极简结构 + R243 行首编号）；高亮标题在普通片段上仍是原始字符串。
    for (const [id, prefix] of [["R1", "R1 "], ["R2", "R2 "], ["R3", "R3 "], ["R4", "R4 "], ["R5", "R5 "]] as const) {
      let idNode: JsonNode | null = null;
      walk(rowButton(tree, id), node => {
        if (!idNode && node.type === "Text" && node.props?.testID === `requirement-title-id-${id}`) idNode = node;
      });
      expect(idNode, `${id} 行首 R243 编号节点`).toBeTruthy();
      expect(textContent(idNode)).toBe(prefix);
      expect((idNode as unknown as JsonNode).props.style).toEqual({ color: colors.foregroundMuted, fontVariant: ["tabular-nums"] });
    }
    let plainTitleOuter: JsonNode | null = null;
    walk(rowButton(tree, "R3"), node => {
      if (!plainTitleOuter && node.type === "Text" && node.props?.testID === undefined && textContent(node) === "R3 普通需求") plainTitleOuter = node;
    });
    expect(plainTitleOuter).toBeTruthy();
    expect((plainTitleOuter as unknown as JsonNode).children).toEqual([
      expect.objectContaining({ type: "Text", props: expect.objectContaining({ testID: "requirement-title-id-R3" }) }),
      "普通需求",
    ]);
    expect(JSON.stringify(rowButton(tree, "R3"))).not.toContain(MARK_TEST_ID);
    const r1Marks = markHits(rowButton(tree, "R1"));
    expect(r1Marks).toHaveLength(1);
    const r1TitleOuter = r1Marks[0]!.ancestors[r1Marks[0]!.ancestors.length - 1]!;
    expect(r1TitleOuter.props.style).toMatchObject({ color: colors.foregroundMuted, fontWeight: "400", textDecorationLine: "none" });
    expect(r1TitleOuter.children?.some(child => typeof child === "string" && child === "修复")).toBe(true);
    expect(r1TitleOuter.children?.some(child => typeof child === "string" && child === "闪退")).toBe(true);

    const r2Marks = markHits(rowButton(tree, "R2"));
    const r2TitleOuter = r2Marks[0]!.ancestors[r2Marks[0]!.ancestors.length - 1]!;
    expect(r2TitleOuter.props.style).toMatchObject({ color: colors.foreground, fontWeight: "400", textDecorationLine: "none" });

    // 已关闭 done/cancelled：外层灰化 + 删除线 + opacity 0.6 原样保留，高亮仅继承不抢焦点。
    for (const id of ["R4", "R5"]) {
      const outerHits = markHits(rowButton(tree, id));
      expect(outerHits).toHaveLength(1);
      const outer = outerHits[0]!.ancestors[outerHits[0]!.ancestors.length - 1]!;
      expect(outer.props.style).toMatchObject({ color: colors.foregroundMuted, fontWeight: "400", opacity: 0.6, textDecorationLine: "line-through" });
      expect(outerHits[0]!.node.props.style).toEqual({ fontWeight: "600" });
    }

    // 读屏无障碍名：成对标记去掉，只读自然标题与状态/新的人话豁免标签。
    const labels = items.map(entry => String(rowButton(tree, entry.id).props.accessibilityLabel));
    expect(labels).toEqual([
      "R1 修复登录闪退，待办",
      "R2 导出周报并核对格式，进行中",
      "R3 普通需求，待办",
      "R4 清理旧缓存，已完成",
      "R5 下线旧入口，已取消",
    ]);
    expect(labels.join("\n")).not.toContain("**");
    await unmountStructure(renderer);
  }
});

test("R248 结构：展开说明「完成标准 / 最新进展」高亮正文主色+600、普通说明保持次要色+400，纯内联嵌套且普通文本不碎裂", async () => {
  const items = [
    item({
      id: "R1", title: "修复**登录**闪退", status: "pending",
      doneWhen: "用户能**正常登录**且数据**不丢失**",
      latestNote: "已定位**会话过期**原因，正在**补回归测试**",
    }),
    item({ id: "R2", title: "普通说明项", status: "pending", doneWhen: "导出报表能直接打开", latestNote: "已收到三份反馈" }),
    item({ id: "R3", title: "**清理**旧缓存", status: "done", doneWhen: "旧缓存被**安全清除**", latestNote: "已**验证通过**" }),
  ];
  for (const compact of [false, true]) {
    const renderer = await renderCard(items, { compact, expandedId: "R1" });
    const tree = renderer.toJSON() as JsonNode;
    assertCleanStructure(tree);
    const r1Marks = markHits(rowFrame(tree, "R1"));
    // 标题 1 个 + 完成标准 2 个 + 最新进展 2 个。
    expect(r1Marks.map(hit => textContent(hit.node))).toEqual(["登录", "正常登录", "不丢失", "会话过期", "补回归测试"]);
    const detailKeywordSet = new Set(["正常登录", "不丢失", "会话过期", "补回归测试"]);
    for (const hit of r1Marks) {
      const keyword = textContent(hit.node);
      if (keyword === "登录") continue;
      expect(detailKeywordSet.has(keyword)).toBe(true);
      const parent = hit.ancestors[hit.ancestors.length - 1]!;
      expect(parent.type, `${keyword} 必须直接嵌套在说明外层 Text 中`).toBe("Text");
      expect(hit.node.props.style).toEqual({ color: colors.foreground, fontWeight: "600" });
      expect(Object.keys(hit.node.props.style).sort()).toEqual(["color", "fontWeight"]);
      expect(parent.props.style).toMatchObject({ color: colors.foregroundMuted, fontWeight: "400" });
      for (const forbidden of ["backgroundColor", "borderRadius", "padding", "paddingHorizontal", "paddingVertical", "display"]) {
        expect(hit.node.props.style[forbidden]).toBeUndefined();
      }
    }
    const r1Texts = rowTexts(tree, "R1");
    expect(r1Texts).toContain("完成标准：用户能正常登录且数据不丢失");
    expect(r1Texts).toContain("已定位会话过期原因，正在补回归测试");
    expect(r1Texts.join("\n")).not.toContain("**");
    await unmountStructure(renderer);

    // 无 ** 的普通说明：外层直接承载纯字符串，不生成任何嵌套高亮 Text。
    const plainRenderer = await renderCard(items, { compact, expandedId: "R2" });
    const plainTree = plainRenderer.toJSON() as JsonNode;
    expect(markHits(rowFrame(plainTree, "R2"))).toHaveLength(0);
    const plainTexts = rowTexts(plainTree, "R2");
    expect(plainTexts).toContain("完成标准：导出报表能直接打开");
    expect(plainTexts).toContain("已收到三份反馈");
    await unmountStructure(plainRenderer);

    // 已关闭项展开后的说明仍走 detail 层级：高亮正文主色+600，普通说明保持次要色+400。
    const doneRenderer = await renderCard(items, { compact, expandedId: "R3" });
    const doneTree = doneRenderer.toJSON() as JsonNode;
    const doneMarks = markHits(rowFrame(doneTree, "R3"));
    expect(doneMarks.map(hit => textContent(hit.node))).toEqual(["清理", "安全清除", "验证通过"]);
    for (const hit of doneMarks.slice(1)) {
      expect(hit.node.props.style).toEqual({ color: colors.foreground, fontWeight: "600" });
      const parent = hit.ancestors[hit.ancestors.length - 1]!;
      expect(parent.props.style).toMatchObject({ color: colors.foregroundMuted, fontWeight: "400" });
    }
    expect(rowTexts(doneTree, "R3")).toContain("完成标准：旧缓存被安全清除");
    expect(rowTexts(doneTree, "R3")).toContain("已验证通过");
    await unmountStructure(doneRenderer);
  }
});

test("R248 结构：展开区去内部调度术语——总目标、暂缓等待（· 原因）、带目标标题的等待行与空标题降级", async () => {
  const items = [
    item({ id: "R1", title: "**修复**登录", status: "pending" }),
    item({ id: "R2", title: "导出**对账表**", status: "pending", blockedBy: [{ id: "R1", evidence: "接口 refreshSession 修复后才能联调" }] }),
    item({ id: "R3", title: "**整理**发布说明", status: "pending", wakeExempt: "umbrella" }),
    item({ id: "R4", title: "等**发布窗口**", status: "pending", wakeExempt: "window_wait", windowWaitReason: "等你下班" }),
    item({ id: "R5", title: "无原因窗口", status: "pending", wakeExempt: "window_wait" }),
    item({ id: "R6", title: "", status: "pending" }),
    item({ id: "R7", title: "等**空标题**目标的对账单", status: "pending", blockedBy: [{ id: "R6", evidence: "接口契约未定稿" }] }),
    item({ id: "R8", title: "旧脏依赖项", status: "pending", blockedBy: [{ id: "R404", evidence: "指向不存在的目标不展示" }] }),
  ];
  for (const compact of [false, true]) {
    const renderUmbrella = await renderCard(items, { compact, expandedId: "R3" });
    const umbrellaTree = renderUmbrella.toJSON() as JsonNode;
    assertCleanStructure(umbrellaTree);
    const umbrellaTexts = rowTexts(umbrellaTree, "R3");
    expect(umbrellaTexts).toContain("总目标");
    expect(umbrellaTexts.join("\n")).not.toMatch(/免催派|总括父需求/);
    expect(String(rowButton(umbrellaTree, "R3").props.accessibilityLabel)).toBe("R3 整理发布说明，待办，总目标");
    await unmountStructure(renderUmbrella);

    const renderWindow = await renderCard(items, { compact, expandedId: "R4" });
    const windowTree = renderWindow.toJSON() as JsonNode;
    const windowTexts = rowTexts(windowTree, "R4");
    expect(windowTexts).toContain("暂缓等待 · 等你下班");
    expect(windowTexts.join("\n")).not.toMatch(/免催派|总括父需求/);
    expect(String(rowButton(windowTree, "R4").props.accessibilityLabel)).toBe("R4 等发布窗口，待办，暂缓等待 · 等你下班");
    await unmountStructure(renderWindow);

    const renderWindowPlain = await renderCard(items, { compact, expandedId: "R5" });
    const windowPlainTree = renderWindowPlain.toJSON() as JsonNode;
    const windowPlainTexts = rowTexts(windowPlainTree, "R5");
    expect(windowPlainTexts).toContain("暂缓等待");
    expect(windowPlainTexts).not.toContain("暂缓等待 · ");
    expect(String(rowButton(windowPlainTree, "R5").props.accessibilityLabel)).toBe("R5 无原因窗口，待办，暂缓等待");
    await unmountStructure(renderWindowPlain);

    // 开放阻塞：带目标标题（去 ** 标记）的等待行。
    const renderBlocked = await renderCard(items, { compact, expandedId: "R2" });
    const blockedTree = renderBlocked.toJSON() as JsonNode;
    const blockedTexts = rowTexts(blockedTree, "R2");
    expect(blockedTexts).toContain("等待 R1「修复登录」：接口 refreshSession 修复后才能联调");
    expect(blockedTexts.join("\n")).not.toContain("的依据：");
    expect(blockedTexts.join("\n")).not.toContain("**");
    expect(String(rowButton(blockedTree, "R2").props.accessibilityLabel)).toBe("R2 导出对账表，待办");
    await unmountStructure(renderBlocked);

    // 目标存在但标题为空：降级为「等待 Rx：证据」，绝不出现空引号。
    const renderEmptyTarget = await renderCard(items, { compact, expandedId: "R7" });
    const emptyTargetTree = renderEmptyTarget.toJSON() as JsonNode;
    const emptyTargetTexts = rowTexts(emptyTargetTree, "R7");
    expect(emptyTargetTexts).toContain("等待 R6：接口契约未定稿");
    expect(emptyTargetTexts.join("\n")).not.toContain("「」");
    // 目标不存在：shared effectiveBlockedBy 已过滤，不产生任何等待依据行。
    const renderDangling = await renderCard(items, { compact, expandedId: "R8" });
    const danglingTree = renderDangling.toJSON() as JsonNode;
    const danglingTexts = rowTexts(danglingTree, "R8");
    expect(danglingTexts.some(text => text.startsWith("等待 R404"))).toBe(false);
    await unmountStructure(renderDangling);
    await unmountStructure(renderEmptyTarget);
  }
});

test("R248 × R243 合并回归：行首编号与高亮标题同行共存，折叠等待副行带目标标题且去星号，展开等待行同样去星号", async () => {
  const items = [
    item({ id: "R1", title: "修复**登录**闪退", status: "pending" }),
    item({ id: "R2", title: "导出**对账表**", status: "pending", blockedBy: [{ id: "R1", evidence: "接口 refreshSession 修复后才能联调" }] }),
    item({ id: "R3", title: "清理**旧缓存**", status: "in_progress", blockedBy: [{ id: "R2", evidence: "等对账表字段定稿" }] }),
  ];
  for (const compact of [false, true]) {
    const renderer = await renderCard(items, { compact, expandedId: "R2" });
    const tree = renderer.toJSON() as JsonNode;
    assertCleanStructure(tree);

    // 行首编号：R243 轻量次色等宽内联 <Text>，与标题同处一个外层标题 <Text>，不另起行/块。
    for (const [id, titleOuterText, keyword] of [["R1", "R1 修复登录闪退", "登录"], ["R2", "R2 导出对账表", "对账表"], ["R3", "R3 清理旧缓存", "旧缓存"]] as const) {
      const rowMarks = markHits(rowButton(tree, id));
      expect(rowMarks.map(hit => textContent(hit.node)), `${id} 标题仍只高亮关键词`).toEqual([keyword]);
      const outer = rowMarks[0]!.ancestors[rowMarks[0]!.ancestors.length - 1]!;
      expect(outer.type).toBe("Text");
      expect(textContent(outer)).toBe(titleOuterText);
      const children = outer.children ?? [];
      const idNode = children[0];
      expect(typeof idNode).not.toBe("string");
      if (typeof idNode !== "string") {
        expect(idNode.props.testID).toBe(`requirement-title-id-${id}`);
        expect(textContent(idNode)).toBe(`${id} `);
        expect(idNode.props.style).toEqual({ color: colors.foregroundMuted, fontVariant: ["tabular-nums"] });
      }
      expect(rowMarks[0]!.node.props.style).toEqual({ color: colors.accent, fontWeight: "600" });
      expect(rowTexts(tree, id).join("\n")).not.toContain("**");
    }

    // R243 折叠副行：带被等目标标题，且目标标题内成对 ** 已由共享派生函数去星号；展开等待行同样去星号。
    expect(rowTexts(tree, "R2")[0]).toBe("R2 导出对账表");
    expect(rowTexts(tree, "R2")).toContain("等 R1 · 修复登录闪退");
    expect(rowTexts(tree, "R3")[0]).toBe("R3 清理旧缓存");
    expect(rowTexts(tree, "R3")).toContain("等 R2 · 导出对账表");
    expect(rowTexts(tree, "R2")).toContain("等待 R1「修复登录闪退」：接口 refreshSession 修复后才能联调");
    expect(rowTexts(tree, "R2").join("\n")).not.toContain("**");
    expect(rowTexts(tree, "R3").join("\n")).not.toContain("**");
    expect(String(rowButton(tree, "R2").props.accessibilityLabel)).toBe("R2 导出对账表，待办");
    await unmountStructure(renderer);
  }
});
