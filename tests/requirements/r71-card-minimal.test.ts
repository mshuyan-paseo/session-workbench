import { describe, expect, it, vi } from "vitest";

/**
 * 派单 176（R71）：需求卡片彻底精简——列表只列出有哪些需求。
 *
 * 用户明确纠偏：需求卡片中不要向用户展示大中小和还差什么，列表只需要简洁列出有哪些需求就可以。
 * 因此即使条目显式设置了 size: "small" / "medium" / "large" 且 remaining 非空：
 *  1. 折叠态每一行只渲染 [状态图标 + 标题]，标题列只有 1 个子节点即标题 <Text>
 *     （无大小徽标、无「还差：…」、无「等待 Rx」、无「批次：…」、无「已并入 Rx」，整行元信息块删除）；
 *  2. 点击展开后仍按需展示阻塞依据、完成标准、最新备注、原要求（仅已并入项）、
 *     已并入 Rx / 批次：xxx（如有）与未完成项关单按钮；展开态同样不显示大小徽标与「还差：…」；
 *  3. 排序仍完全取自 shared/requirements.ts 的 sortRequirements（显式 size 与旧数据默认 medium 照常参与），
 *     条目上的 size / remaining / blockedBy / batch / mergedInto 数据原样保留，面板只读不改写。
 *
 * 旧 v0.3.4（9657d3e）实现下本文件前三条用例稳定报红：旧面板在折叠态为显式项画「小/中/大」徽标与
 * 「还差：…」，并把等待/批次/已并入标签放在标题下方；展开态这些噪声仍在。
 */
vi.mock("react-native", () => ({
  Platform: { OS: "web" },
  Pressable: function Pressable(_props: any) { return null; },
  Text: function Text(_props: any) { return null; },
  View: function View(_props: any) { return null; },
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: function Icon(_props: any) { return null; },
}));

import { Pressable, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { RequirementCard } from "../../client/requirements/card";
import { requirementSizeOf, requirementSizeRank, sortRequirements } from "../../shared/requirements";
import type { RequirementItem } from "../../shared/contracts";

const theme = {
  colors: {
    surface0: "#000", surface1: "#111", surface2: "#222", foreground: "#fff", foregroundMuted: "#aaa",
    accent: "#0af", accentForeground: "#000", border: "#444", statusSuccess: "#0c0", statusWarning: "#fc0", statusDanger: "#f00",
  },
  fontSize: { base: 14 },
} as any;

const item = (patch: Partial<RequirementItem> = {}): RequirementItem => ({
  id: "R1", title: "需求", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1, ...patch,
});

const LEAF_TYPES = new Set<any>([View, Text, Pressable, Icon]);
/** 与 r69-meta-display 相同的替身展开：宿主组件视为叶子，函数组件递归展开取元素树。 */
function collect(node: any, out: any[] = [], expand = false): any[] {
  if (node === null || node === undefined || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const child of node) collect(child, out, expand); return out; }
  if (node.type) {
    out.push(node);
    if (expand && typeof node.type === "function" && !LEAF_TYPES.has(node.type)) {
      collect(node.type(node.props), out, expand);
    } else {
      collect(node.props?.children, out, expand);
    }
  }
  return out;
}
const textContent = (el: any): string => {
  const flatten = (node: any): string => {
    if (node === null || node === undefined || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(flatten).join("");
    if (typeof node === "object" && node.props) return flatten(node.props.children);
    return "";
  };
  return flatten(el.props.children);
};
const texts = (tree: any[]) => tree.filter(el => el.type === Text).map(textContent);
const pressables = (tree: any[]) => tree.filter(el => el.type === Pressable);
const render = (items: RequirementItem[], patch: Record<string, any> = {}) => collect(RequirementCard({ items, theme, ...patch }), [], true);
const rowIdOf = (el: any) => String(el.props.accessibilityLabel ?? "").split(" ")[0];
const rowIdsInOrder = (tree: any[]) => pressables(tree).map(rowIdOf).filter(id => /^R\d+$/.test(id));
/** 行框架 View：其直接子节点含该编号标题行 Pressable 的 View（承载轨道几何）。 */
const frameOf = (tree: any[], id: string) => tree.find(el => {
  if (el.type !== View) return false;
  const kids = Array.isArray(el.props.children) ? el.props.children : [el.props.children];
  return kids.some((k: any) => k && k.type === Pressable && String(k.props?.accessibilityLabel ?? "").startsWith(`${id} `));
})!;
const rowTree = (tree: any[], id: string) => collect(frameOf(tree, id), [], true);
const rowTexts = (tree: any[], id: string) => texts(rowTree(tree, id));
const rowPressables = (tree: any[], id: string) => pressables(rowTree(tree, id));
/** 标题列：Pressable 内 flex:1 + minWidth:0 的列 View；R71 要求它只有 1 个子节点即标题 <Text>。 */
const titleColumnOf = (tree: any[], id: string) => {
  const press = pressables(rowTree(tree, id)).find(el => String(el.props.accessibilityLabel ?? "").startsWith(`${id} `));
  return collect(press, [], true).find(el => el.type === View && el.props.style?.flex === 1 && el.props.style?.minWidth === 0);
};
const columnChildrenOf = (tree: any[], id: string) => {
  const column = titleColumnOf(tree, id);
  expect(column).toBeTruthy();
  const raw = column.props.children;
  const list = Array.isArray(raw) ? raw : [raw];
  return list.filter((child: any) => child !== null && child !== undefined && child !== false && child !== true);
};
const titleTextOf = (tree: any[], id: string) => {
  const children = columnChildrenOf(tree, id);
  return children.length === 1 && children[0].type === Text ? children[0] : null;
};
const NO_WORKLOAD_NOISE = (all: string[]) => {
  expect(all.filter(text => text === "小" || text === "中" || text === "大")).toEqual([]);
  expect(all.some(text => text.startsWith("还差："))).toBe(false);
  expect(all.some(text => text.includes("未填写"))).toBe(false);
};

describe("派单176 R71：需求卡片彻底精简——列表只列出有哪些需求", () => {
  it("派单176 R71：折叠态只列 [状态图标 + 标题]——显式 small/medium/large 与非空 remaining 不渲染小/中/大徽标或「还差：…」，无等待/批次/已并入标签，折叠行标题列仅 1 个子节点即标题 Text", () => {
    const items = [
      item({ id: "R1", title: "显式小项：折叠只列标题", status: "in_progress", size: "small", remaining: "只差回归与实测", doneWhen: "v0.3.4 实测通过", latestNote: "正在收尾", area: "session-workbench", batch: "v0.3.4" }),
      item({ id: "R2", title: "显式中项：折叠只列标题", status: "pending", size: "medium", remaining: "补一轮桌面实测" }),
      item({ id: "R3", title: "显式大项：折叠只列标题", status: "waiting", size: "large", remaining: "收尾回归与文档" }),
      item({ id: "R4", title: "只填还差的旧项", status: "pending", remaining: "补回归测试" }),
      item({ id: "R7", title: "已并入来源：折叠只列标题", status: "cancelled", mergedInto: "R1", size: "small", remaining: "并入后的剩余描述", detail: "被并入原文正文", doneWhen: "主题可读性达标", latestNote: "并入历史备注", area: "session-workbench", batch: "v0.3.4" }),
      item({ id: "R5", title: "旧数据无元信息项", status: "pending" }),
      item({ id: "R6", title: "仅被阻塞的旧项", status: "pending", blockedBy: [{ id: "R1", evidence: "接口 onTurnAfter 的等待事实" }] }),
      item({ id: "R8", title: "已完成：折叠只列标题", status: "done", size: "large", remaining: "完成后旧剩余", area: "session-workbench", batch: "v0.3.4" }),
    ];
    // 排序仍由共享 sortRequirements 决定：R1(小,已开始) → R2/R4/R5(中,待办,含旧数据默认中) → R6(被阻塞,中) → R3(等用户,大) → R8(done) → R7(merged)。
    const expectedOrder = ["R1", "R2", "R4", "R5", "R6", "R3", "R8", "R7"];
    expect(sortRequirements(items).map(entry => entry.id)).toEqual(expectedOrder);
    const byId = new Map(items.map(entry => [entry.id, entry]));
    const expectedTitles = expectedOrder.map(id => byId.get(id)!.title);
    for (const compact of [false, true]) {
      const tree = render(items, { compact });
      expect(rowIdsInOrder(tree)).toEqual(expectedOrder);
      expect(pressables(tree)).toHaveLength(items.length);
      expect(pressables(tree).every(el => el.props.accessibilityRole === "button")).toBe(true);
      // 整个折叠面板的文本节点只剩按轨道顺序排列的标题。
      expect(texts(tree)).toEqual(expectedTitles);
      // 每行标题列只有标题 <Text> 一个子节点；没有任何元信息容器（整块 hasMeta 已删除）。
      for (const entry of items) {
        const children = columnChildrenOf(tree, entry.id);
        expect(children).toHaveLength(1);
        expect(children[0].type).toBe(Text);
        expect(textContent(children[0])).toBe(entry.title);
        expect(titleTextOf(tree, entry.id)).toBe(children[0]);
        expect(rowTexts(tree, entry.id)).toEqual([entry.title]);
      }
      const allNodes = collect(tree, [], false);
      expect(allNodes.some(el => el.type === View && el.props.style?.flexWrap === "wrap")).toBe(false);
      const all = texts(tree);
      NO_WORKLOAD_NOISE(all);
      // 剩余量、等待、批次、已并入等原始文案折叠态一个字都不出现。
      for (const hidden of ["只差回归与实测", "补一轮桌面实测", "收尾回归与文档", "补回归测试", "并入后的剩余描述", "完成后旧剩余", "等待 ", "依据：", "批次：", "已并入 R1", "原要求：", "完成标准：", "正在收尾", "并入历史备注"]) {
        expect(all.some(text => text.includes(hidden))).toBe(false);
      }
      // 状态图标保留且顺序与行一致：进行中 CircleDot / 待确认 Clock / 已完成 CircleCheck / 已取消(并入) CircleX / 其余 Circle。
      const icons = allNodes.filter(el => el.type === Icon);
      expect(icons.map(el => el.props.name)).toEqual(["CircleDot", "Circle", "Circle", "Circle", "Circle", "Clock", "CircleCheck", "CircleX"]);
      expect(icons.every(el => el.props.size === 16)).toBe(true);
      // 已关闭项（done / cancelled / 已并入）仍保留灰化删除线标题。
      for (const closedId of ["R8", "R7"]) {
        const title = titleTextOf(tree, closedId)!;
        expect(title.props.style.textDecorationLine).toBe("line-through");
        expect(title.props.style.opacity).toBe(0.6);
      }
      for (const openId of ["R1", "R2", "R3", "R4", "R5", "R6"]) {
        const title = titleTextOf(tree, openId)!;
        expect(title.props.style.textDecorationLine).toBe("none");
        expect(title.props.style.opacity).toBeUndefined();
      }
      // item.id 与状态文案保留在 accessibilityLabel；已并入项仍以「已并入 R1」作为状态文案。
      const labels = pressables(tree).map(el => el.props.accessibilityLabel);
      for (const label of [
        "R1 显式小项：折叠只列标题，进行中",
        "R2 显式中项：折叠只列标题，待办",
        "R3 显式大项：折叠只列标题，待确认",
        "R4 只填还差的旧项，待办",
        "R5 旧数据无元信息项，待办",
        "R6 仅被阻塞的旧项，待办",
        "R8 已完成：折叠只列标题，已完成",
        "R7 已并入来源：折叠只列标题，已并入 R1",
      ]) expect(labels).toContain(label);
    }
  });

  it("派单176 R71：点击展开后仍按需展示阻塞依据/批次/完成标准/最新备注/关单按钮，但展开态也不渲染大小徽标与「还差：…」", () => {
    const items = [
      item({
        id: "R1", title: "带批次与阻塞的显式小项", status: "in_progress", size: "small", remaining: "只差回归与实测",
        blockedBy: [{ id: "R2", evidence: "接口 onTurnAfter 的等待事实" }], doneWhen: "v0.3.4 实测通过", latestNote: "正在收尾",
        area: "session-workbench", batch: "v0.3.4",
      }),
      item({ id: "R2", title: "前置大项", status: "pending", size: "large", remaining: "收尾回归与文档" }),
      item({ id: "R3", title: "旧数据无备注项", status: "pending" }),
    ];
    for (const compact of [false, true]) {
      // 真实展开 R1：标题、批次、等待依据、完成标准、最新备注、关单按钮依次可见且齐全。
      const expandedR1 = render(items, { compact, expandedId: "R1" });
      expect(rowTexts(expandedR1, "R1")).toEqual([
        "带批次与阻塞的显式小项",
        "批次：v0.3.4",
        "等待 R2 的依据：接口 onTurnAfter 的等待事实",
        "完成标准：v0.3.4 实测通过",
        "正在收尾",
        "标记完成",
        "取消需求",
      ]);
      expect(rowPressables(expandedR1, "R1").map(el => el.props.accessibilityLabel)).toEqual([
        "R1 带批次与阻塞的显式小项，进行中",
        "标记完成 R1",
        "取消需求 R1",
      ]);
      // 展开态同样不显示大小徽标与剩余量/还差——原始数据仍在条目上，只是不给用户看。
      NO_WORKLOAD_NOISE(rowTexts(expandedR1, "R1"));
      for (const hidden of ["小", "还差：只差回归与实测", "只差回归与实测"]) expect(rowTexts(expandedR1, "R1")).not.toContain(hidden);
      expect(rowTexts(expandedR1, "R1").some(text => text.startsWith("等待 R2") && !text.includes("依据"))).toBe(false);
      expect(rowTexts(expandedR1, "R1").some(text => text.startsWith("原要求："))).toBe(false);
      // 未展开的行仍只有标题，标题列仅标题 Text（展开块是兄弟节点，不影响标题列）。
      expect(rowTexts(expandedR1, "R2")).toEqual(["前置大项"]);
      expect(rowTexts(expandedR1, "R3")).toEqual(["旧数据无备注项"]);
      for (const id of ["R1", "R2", "R3"]) expect(columnChildrenOf(expandedR1, id)).toHaveLength(1);
      // 展开 R2（另一条显式大项）：无批次/无依据/无 doneWhen，只剩标题 + 默认备注 + 关单按钮，仍无任何工作量标记。
      const expandedR2 = render(items, { compact, expandedId: "R2" });
      expect(rowTexts(expandedR2, "R2")).toEqual(["前置大项", "暂无进展备注", "标记完成", "取消需求"]);
      NO_WORKLOAD_NOISE(rowTexts(expandedR2, "R2"));
      expect(rowTexts(expandedR2, "R2")).not.toContain("大");
      expect(rowTexts(expandedR2, "R2").some(text => text.includes("收尾回归与文档"))).toBe(false);
      expect(rowTexts(expandedR2, "R2").some(text => text.includes("依据：") || text.includes("批次：") || text.includes("原要求："))).toBe(false);
      expect(rowTexts(expandedR2, "R1")).toEqual(["带批次与阻塞的显式小项"]);
      expect(rowPressables(expandedR2, "R2").map(el => el.props.accessibilityLabel)).toEqual([
        "R2 前置大项，待办",
        "标记完成 R2",
        "取消需求 R2",
      ]);
    }
  });

  it("派单176 R71：已并入/已关闭项展开后才显示原要求、已并入 Rx 与批次等历史标签，不显示任何大小/还差，且不渲染关单按钮", () => {
    const items = [
      item({ id: "R1", title: "仍开放的目标", status: "in_progress", size: "small", remaining: "只差收尾", area: "session-workbench", batch: "v0.3.4" }),
      item({
        id: "R2", title: "已并入来源", status: "cancelled", mergedInto: "R1", size: "small", remaining: "并入后的剩余描述",
        detail: "被并入原文正文", doneWhen: "主题可读性达标", latestNote: "并入历史备注", area: "session-workbench", batch: "v0.3.4",
      }),
      item({ id: "R3", title: "已完成保留批次", status: "done", size: "large", remaining: "完成后旧剩余", doneWhen: "验收通过", latestNote: "验收备注", area: "session-workbench", batch: "v0.3.4" }),
      item({ id: "R4", title: "已取消无历史标签", status: "cancelled", size: "medium", remaining: "取消前旧剩余" }),
    ];
    const expectedOrder = ["R1", "R3", "R4", "R2"];
    expect(sortRequirements(items).map(entry => entry.id)).toEqual(expectedOrder);
    for (const compact of [false, true]) {
      // 折叠态：全部只剩状态图标 + 标题；批次/已并入标签不画在列表里。
      const collapsed = render(items, { compact });
      expect(rowIdsInOrder(collapsed)).toEqual(expectedOrder);
      expect(texts(collapsed)).toEqual(expectedOrder.map(id => items.find(entry => entry.id === id)!.title));
      for (const entry of items) {
        expect(rowTexts(collapsed, entry.id)).toEqual([entry.title]);
        const children = columnChildrenOf(collapsed, entry.id);
        expect(children).toHaveLength(1);
        expect(children[0].type).toBe(Text);
      }
      NO_WORKLOAD_NOISE(texts(collapsed));
      expect(texts(collapsed).some(text => text.startsWith("批次：") || text.startsWith("已并入 "))).toBe(false);
      const labels = pressables(collapsed).map(el => el.props.accessibilityLabel);
      expect(labels).toContain("R1 仍开放的目标，进行中");
      expect(labels).toContain("R2 已并入来源，已并入 R1");
      expect(labels).not.toContain("R2 已并入来源，已取消");
      expect(labels).toContain("R3 已完成保留批次，已完成");
      expect(labels).toContain("R4 已取消无历史标签，已取消");

      // 展开已并入来源：原要求 → 批次/已并入历史标签 → 完成标准 → 历史备注；无按钮、无大小/还差。
      const mergedExpanded = render(items, { compact, expandedId: "R2" });
      expect(rowTexts(mergedExpanded, "R2")).toEqual([
        "已并入来源",
        "原要求：被并入原文正文",
        "批次：v0.3.4",
        "已并入 R1",
        "完成标准：主题可读性达标",
        "并入历史备注",
      ]);
      expect(rowPressables(mergedExpanded, "R2")).toHaveLength(1); // 仅标题行手风琴按钮；已结束项无任何关单按钮
      expect(rowPressables(mergedExpanded, "R2").map(el => el.props.accessibilityLabel)).toEqual(["R2 已并入来源，已并入 R1"]);
      const mergedRow = rowTexts(mergedExpanded, "R2");
      NO_WORKLOAD_NOISE(mergedRow);
      for (const hidden of ["小", "还差：并入后的剩余描述", "并入后的剩余描述", "完成后旧剩余", "取消前旧剩余", "只差收尾"]) {
        expect(mergedRow).not.toContain(hidden);
      }
      expect(mergedRow).not.toContain("标记完成");
      expect(mergedRow).not.toContain("取消需求");
      // 历史标签沿用原主题语义色：批次 accent、已并入 statusWarning，只出现在展开详情里。
      const mergedTree = rowTree(mergedExpanded, "R2");
      const labelEls = mergedTree.filter(el => el.type === Text && ["批次：v0.3.4", "已并入 R1"].includes(textContent(el)));
      expect(labelEls.map(textContent)).toEqual(["批次：v0.3.4", "已并入 R1"]);
      expect(labelEls[0].props.style.color).toBe(theme.colors.accent);
      expect(labelEls[1].props.style.color).toBe(theme.colors.statusWarning);
      // 同一时刻其他行保持折叠且只有标题。
      expect(rowTexts(mergedExpanded, "R1")).toEqual(["仍开放的目标"]);
      expect(columnChildrenOf(mergedExpanded, "R2")).toHaveLength(1);

      // 展开 done + 批次：只在展开详情显示批次，无大小/还差/关单按钮。
      const doneExpanded = render(items, { compact, expandedId: "R3" });
      expect(rowTexts(doneExpanded, "R3")).toEqual(["已完成保留批次", "批次：v0.3.4", "完成标准：验收通过", "验收备注"]);
      expect(rowPressables(doneExpanded, "R3")).toHaveLength(1);
      NO_WORKLOAD_NOISE(rowTexts(doneExpanded, "R3"));
      expect(rowTexts(doneExpanded, "R3").some(text => text.includes("完成后旧剩余"))).toBe(false);

      // 展开已取消且无任何历史标签：只剩标题 + 默认备注；无批次/已并入/大小/还差。
      const cancelledExpanded = render(items, { compact, expandedId: "R4" });
      expect(rowTexts(cancelledExpanded, "R4")).toEqual(["已取消无历史标签", "暂无进展备注"]);
      expect(rowPressables(cancelledExpanded, "R4")).toHaveLength(1);
      NO_WORKLOAD_NOISE(rowTexts(cancelledExpanded, "R4"));
      expect(rowTexts(cancelledExpanded, "R4").some(text => text.includes("取消前旧剩余"))).toBe(false);

      // 展开仍开放的批次项：批次进详情按需核对，同时保留默认备注与关单按钮；仍无大小/还差。
      const openExpanded = render(items, { compact, expandedId: "R1" });
      expect(rowTexts(openExpanded, "R1")).toEqual(["仍开放的目标", "批次：v0.3.4", "暂无进展备注", "标记完成", "取消需求"]);
      expect(rowPressables(openExpanded, "R1").map(el => el.props.accessibilityLabel)).toEqual([
        "R1 仍开放的目标，进行中",
        "标记完成 R1",
        "取消需求 R1",
      ]);
      NO_WORKLOAD_NOISE(rowTexts(openExpanded, "R1"));
      expect(rowTexts(openExpanded, "R1").some(text => text.includes("只差收尾"))).toBe(false);
    }
  });

  it("派单176 R71：排序与数据契约不被 UI 精简改变——sortRequirements 仍按显式 size/旧数据默认 medium 排序，条目上的 size/remaining/blockedBy/batch/mergedInto 原样保留", () => {
    expect(requirementSizeOf({ size: undefined })).toBe("medium");
    expect(requirementSizeRank({ size: undefined })).toBe(requirementSizeRank({ size: "medium" }));
    const items = [
      item({ id: "R1", title: "显式大项", size: "large", remaining: "收尾大项", status: "pending" }),
      item({ id: "R2", title: "旧数据项", status: "pending" }),
      item({ id: "R3", title: "显式小项", size: "small", remaining: "只差小项", status: "pending" }),
      item({ id: "R4", title: "显式中项", size: "medium", remaining: "补中项", status: "in_progress" }),
      item({ id: "R5", title: "被阻塞小项", size: "small", remaining: "等 R3", status: "pending", blockedBy: [{ id: "R3", evidence: "接口 POST /agents/turn" }] }),
      item({ id: "R6", title: "带批次大项", size: "large", remaining: "批次剩余", status: "pending", batch: "v0.3.4" }),
      item({ id: "R7", title: "已并入来源", size: "small", remaining: "并入剩余", status: "cancelled", mergedInto: "R6", batch: "v0.3.4" }),
    ];
    const before = JSON.stringify(items);
    const tree = render(items, { expandedId: "R4" });
    // 可推进：R3(小) → R4(中,已开始) → R2(旧数据默认中) → R1(大) → R6(大)；非可推进：R5(被阻塞小项)；已结束：R7(并入沉底)。
    expect(rowIdsInOrder(tree)).toEqual(["R3", "R4", "R2", "R1", "R6", "R5", "R7"]);
    expect(rowIdsInOrder(tree)).toEqual(sortRequirements(items).map(entry => entry.id));
    expect(JSON.stringify(items)).toBe(before);
    expect(items.find(entry => entry.id === "R5")).toMatchObject({ size: "small", remaining: "等 R3", blockedBy: [{ id: "R3", evidence: "接口 POST /agents/turn" }] });
    expect(items.find(entry => entry.id === "R7")).toMatchObject({ size: "small", remaining: "并入剩余", batch: "v0.3.4", mergedInto: "R6" });
    // 即使展开 R4，四类被保留的数据字段仍原样在条目上。
    expect(rowTexts(tree, "R4")).not.toContain("补中项");
    expect(rowTexts(tree, "R4")).toContain("标记完成");
    expect(items.find(entry => entry.id === "R4")).toMatchObject({ size: "medium", remaining: "补中项" });
  });
});
