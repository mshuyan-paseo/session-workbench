import { describe, expect, it, vi } from "vitest";

/**
 * 派单 171（R69）面板元信息克制展示——经派单 176（R71）用户纠偏后的最终口径：
 * 需求卡片中不向用户展示大中小和还差什么，列表只简洁列出有哪些需求。
 *  1. 旧数据未设 size/remaining：不画默认「中」、不画「还差：未填写」，每行只剩标题且不渲染元信息 View；
 *  2. 即使显式设置 size（small/medium/large）且 remaining 非空，折叠态与展开态都不渲染大小徽标与「还差：…」；
 *  3. 折叠态也不再画「等待 Rx」「批次：…」「已并入 Rx」：每行只渲染 [状态图标 + 标题]，标题列仅标题 <Text>；
 *  4. 点击展开后按需展示原要求（仅已并入项）、批次/已并入历史标签（如有）、等待依据（开放阻塞）、
 *     完成标准、最新备注与未完成项关单按钮；排序仍由 shared/requirements.ts 的 sortRequirements 唯一决定。
 *
 * 旧 v0.3.4（9657d3e）实现下本文件中显式 size/remaining、历史标签、阻塞等待等断言稳定报红：
 * 旧实现仍在标题下方绘制「小/中/大」「还差：…」「等待 Rx」「批次：…」「已并入 Rx」。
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
import { requirementSizeOf, requirementSizeRank } from "../../shared/requirements";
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
/** 与 client.test.ts 相同的替身组件展开：宿主组件视为叶子，函数组件递归展开取元素树。 */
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
/** 元信息/历史标签行 View：横向 flexWrap 行容器（标题列内从不渲染；仅展开详情的批次/已并入历史标签使用）。 */
const metaViews = (tree: any[]) => tree.filter(el => el.type === View && el.props.style?.flexWrap === "wrap" && el.props.style?.flexDirection === "row");
const isMetaView = (el: any) => el.type === View && el.props.style?.flexWrap === "wrap" && el.props.style?.flexDirection === "row";
/** 行框架 View：其直接子节点含该编号标题行 Pressable 的 View（承载轨道几何）。 */
const frameOf = (tree: any[], id: string) => tree.find(el => {
  if (el.type !== View) return false;
  const kids = Array.isArray(el.props.children) ? el.props.children : [el.props.children];
  return kids.some((k: any) => k && k.type === Pressable && String(k.props?.accessibilityLabel ?? "").startsWith(`${id} `));
})!;
const rowTree = (tree: any[], id: string) => collect(frameOf(tree, id), [], true);
const rowTexts = (tree: any[], id: string) => texts(rowTree(tree, id));
const rowMetaViews = (tree: any[], id: string) => rowTree(tree, id).filter(isMetaView);
/** 标题列（flex:1 + minWidth:0）的有效子节点：R71 起任何折叠行都恰好只有标题 <Text> 一个。 */
const titleColumnChildren = (tree: any[], id: string) => {
  const press = pressables(rowTree(tree, id)).find(el => String(el.props.accessibilityLabel ?? "").startsWith(`${id} `));
  const column = collect(press, [], true).find(el => el.type === View && el.props.style?.flex === 1 && el.props.style?.minWidth === 0);
  expect(column).toBeTruthy();
  const raw = column.props.children;
  const list = Array.isArray(raw) ? raw : [raw];
  return list.filter((child: any) => child !== null && child !== undefined && child !== false && child !== true);
};
const render = (items: RequirementItem[], patch: Record<string, any> = {}) => collect(RequirementCard({ items, theme, ...patch }), [], true);
const rowIdsInOrder = (tree: any[]) => pressables(tree).map(el => String(el.props.accessibilityLabel).split(" ")[0]).filter(id => /^R\d+$/.test(id));
const expectOnlyTitles = (tree: any[], items: RequirementItem[], id: string) => {
  const entry = items.find(candidate => candidate.id === id)!;
  expect(rowTexts(tree, id)).toEqual([entry.title]);
  const children = titleColumnChildren(tree, id);
  expect(children).toHaveLength(1);
  expect(children[0].type).toBe(Text);
  expect(textContent(children[0])).toBe(entry.title);
  expect(rowMetaViews(tree, id)).toHaveLength(0);
};

describe("派单171 R69（经派单176 R71 彻底精简修订）：需求面板元信息展示", () => {
  it("派单176 R71 修订（原派单171 R69）：旧数据未设 size/remaining 不画默认「中」或「还差：未填写」，每行只剩标题且无元信息容器", () => {
    const legacy = [
      item({ id: "R1", title: "旧待办" }),
      item({ id: "R2", title: "旧进行中", status: "in_progress" }),
      item({ id: "R3", title: "旧待确认", status: "waiting" }),
    ];
    for (const compact of [false, true]) {
      const tree = render(legacy, { compact });
      for (const id of ["R1", "R2", "R3"]) expectOnlyTitles(tree, legacy, id);
      expect(metaViews(tree)).toHaveLength(0);
      const all = texts(tree);
      expect(all).toEqual(["旧进行中", "旧待办", "旧待确认"]);
      expect(all).not.toContain("中");
      expect(all).not.toContain("小");
      expect(all).not.toContain("大");
      expect(all.some(text => text.startsWith("还差："))).toBe(false);
      expect(all.some(text => text.includes("未填写"))).toBe(false);
      expect(pressables(tree)).toHaveLength(3);
    }
  });

  it("派单176 R71 修订（原派单171 R69）：显式 small/medium/large 与非空 remaining 在折叠与展开都不画徽标或「还差：…」，折叠标题列仅标题 Text", () => {
    const items = [
      item({ id: "R1", title: "显式小", status: "in_progress", size: "small", remaining: "只差实测", latestNote: "正在收尾" }),
      item({ id: "R2", title: "显式中", status: "pending", size: "medium", remaining: "补回归测试" }),
      item({ id: "R3", title: "显式大", status: "waiting", size: "large", remaining: "只剩回归" }),
    ];
    for (const compact of [false, true]) {
      const tree = render(items, { compact });
      expect(metaViews(tree)).toHaveLength(0);
      for (const id of ["R1", "R2", "R3"]) expectOnlyTitles(tree, items, id);
      const all = texts(tree);
      expect(all.filter(text => text === "小" || text === "中" || text === "大")).toEqual([]);
      expect(all.some(text => text.startsWith("还差："))).toBe(false);
      expect(all.some(text => text.includes("只差实测") || text.includes("补回归测试") || text.includes("只剩回归"))).toBe(false);
      // 展开任一显式项：大小与还差仍不出现；必要的备注/关单按钮照常展示。
      const expanded = render(items, { compact, expandedId: "R1" });
      expect(rowTexts(expanded, "R1")).toEqual(["显式小", "正在收尾", "标记完成", "取消需求"]);
      expect(metaViews(expanded)).toHaveLength(0);
      expect(rowTexts(expanded, "R2")).toEqual(["显式中"]);
      expect(rowTexts(expanded, "R3")).toEqual(["显式大"]);
      const expandedAll = texts(expanded);
      expect(expandedAll.filter(text => text === "小" || text === "中" || text === "大")).toEqual([]);
      expect(expandedAll.some(text => text.startsWith("还差：") || text.includes("只差实测"))).toBe(false);
      for (const id of ["R1", "R2", "R3"]) expect(titleColumnChildren(expanded, id)).toHaveLength(1);
    }
  });

  it("派单176 R71 修订（原派单171 R69）：只填 remaining 不补默认徽标，纯空白不渲染，显式大小与非空还差一律不向用户展示", () => {
    const items = [
      item({ id: "R1", title: "只填还差", remaining: "补一轮实测" }),
      item({ id: "R2", title: "全空白还差", remaining: "   \t  " }),
      item({ id: "R3", title: "带空白还差", remaining: "  收尾回归  " }),
      item({ id: "R4", title: "显式中等空白还差", size: "medium", remaining: "   " }),
    ];
    const tree = render(items);
    for (const id of ["R1", "R2", "R3", "R4"]) expectOnlyTitles(tree, items, id);
    expect(metaViews(tree)).toHaveLength(0);
    const all = texts(tree);
    expect(all.filter(text => text === "中")).toEqual([]); // 显式 medium 也不再画；旧数据更不补默认中
    expect(all.some(text => text.startsWith("还差：") || text.includes("未填写"))).toBe(false);
    expect(all.some(text => text.includes("补一轮实测") || text.includes("收尾回归"))).toBe(false);
    // 展开 R3（带空白 remaining 的旧数据）也不显示 remaining。
    const expanded = render(items, { expandedId: "R3" });
    expect(rowTexts(expanded, "R3")).toEqual(["带空白还差", "暂无进展备注", "标记完成", "取消需求"]);
    expect(texts(expanded).some(text => text.startsWith("还差：") || text.includes("收尾回归"))).toBe(false);
  });

  it("派单176 R71 修订（原派单171 R69）：已关闭 done/cancelled 折叠只剩标题、展开仍隐藏显式 size/remaining；带批次或已并入的历史标签只在展开详情出现", () => {
    const items = [
      item({ id: "R1", title: "仍开放的目标", status: "in_progress", size: "small", remaining: "只差收尾", latestNote: "推进中" }),
      item({ id: "R2", title: "已完成保留批次", status: "done", size: "large", remaining: "完成后旧剩余", doneWhen: "验收通过", latestNote: "已验收", area: "session-workbench", batch: "v0.3.4" }),
      item({
        id: "R3", title: "已并入来源", status: "cancelled", mergedInto: "R1", size: "small", remaining: "并入后的剩余描述",
        detail: "被并入原文正文", doneWhen: "主题可读性达标", latestNote: "并入历史备注", area: "session-workbench", batch: "v0.3.4",
      }),
      item({ id: "R4", title: "已取消保留批次", status: "cancelled", size: "large", remaining: "取消后旧剩余", batch: "v0.3.4" }),
      item({ id: "R5", title: "已完成显式残留", status: "done", size: "medium", remaining: "完成后旧剩余二" }),
    ];
    for (const compact of [false, true]) {
      const tree = render(items, { compact });
      // 折叠态：所有行（含带批次/已并入的行）都只剩状态图标 + 标题。
      for (const entry of items) expectOnlyTitles(tree, items, entry.id);
      expect(metaViews(tree)).toHaveLength(0);
      const all = texts(tree);
      expect(all).toEqual(["仍开放的目标", "已完成保留批次", "已完成显式残留", "已取消保留批次", "已并入来源"]);
      expect(all.filter(text => text === "小" || text === "中" || text === "大")).toEqual([]);
      expect(all.some(text => text.startsWith("还差：") || text.includes("未填写"))).toBe(false);
      expect(all.some(text => text.startsWith("批次：") || text.startsWith("已并入 ") || text.includes("旧剩余") || text.includes("剩余描述"))).toBe(false);
      // 无障碍标签保留编号、标题与状态文案（已并入项以「已并入 R1」作为状态文案）。
      const labels = pressables(tree).map(el => el.props.accessibilityLabel);
      expect(labels).toContain("R3 已并入来源，已并入 R1");
      expect(labels).toContain("R2 已完成保留批次，已完成");
      expect(labels).not.toContain("R3 已并入来源，已取消");
      expect(labels).toContain("R1 仍开放的目标，进行中");

      // 展开已并入项：历史标签移入展开详情，原要求/完成标准/历史备注齐全，无大小/还差/关单按钮。
      const mergedExpanded = render(items, { compact, expandedId: "R3" });
      expect(rowTexts(mergedExpanded, "R3")).toEqual([
        "已并入来源", "原要求：被并入原文正文", "批次：v0.3.4", "已并入 R1", "完成标准：主题可读性达标", "并入历史备注",
      ]);
      expect(metaViews(mergedExpanded).map(meta => texts(collect(meta, [], true)))).toContainEqual(["批次：v0.3.4", "已并入 R1"]);
      expect(pressables(rowTree(mergedExpanded, "R3"))).toHaveLength(1);
      const mergedRow = rowTexts(mergedExpanded, "R3");
      expect(mergedRow).not.toContain("小");
      expect(mergedRow.some(text => text.includes("还差：") || text.includes("并入后的剩余描述"))).toBe(false);
      expect(mergedRow).not.toContain("标记完成");
      expect(mergedRow).not.toContain("取消需求");
      expect(titleColumnChildren(mergedExpanded, "R3")).toHaveLength(1);
      // 其他行仍只剩标题。
      expect(rowTexts(mergedExpanded, "R2")).toEqual(["已完成保留批次"]);
      expect(rowTexts(mergedExpanded, "R1")).toEqual(["仍开放的目标"]);

      // 展开 done + 批次：仅在展开详情看到批次，仍隐藏 large 与 remaining，且无按钮。
      const doneExpanded = render(items, { compact, expandedId: "R2" });
      expect(rowTexts(doneExpanded, "R2")).toEqual(["已完成保留批次", "批次：v0.3.4", "完成标准：验收通过", "已验收"]);
      expect(pressables(rowTree(doneExpanded, "R2"))).toHaveLength(1);
      expect(texts(doneExpanded).some(text => text === "大" || text.startsWith("还差：") || text.includes("完成后旧剩余"))).toBe(false);
      // 展开已取消 + 批次：同样只在详情出现批次，历史备注缺省为「暂无进展备注」。
      const cancelledExpanded = render(items, { compact, expandedId: "R4" });
      expect(rowTexts(cancelledExpanded, "R4")).toEqual(["已取消保留批次", "批次：v0.3.4", "暂无进展备注"]);
      expect(pressables(rowTree(cancelledExpanded, "R4"))).toHaveLength(1);
      // 展开已完成且无批次：只剩标题 + 备注，不渲染任何标签容器。
      const plainClosed = render(items, { compact, expandedId: "R5" });
      expect(rowTexts(plainClosed, "R5")).toEqual(["已完成显式残留", "暂无进展备注"]);
      expect(metaViews(plainClosed)).toHaveLength(0);
      // 展开仍开放的显式小项 R1：备注与关单按钮保留，仍不显示小/还差。
      const openExpanded = render(items, { compact, expandedId: "R1" });
      expect(rowTexts(openExpanded, "R1")).toEqual(["仍开放的目标", "推进中", "标记完成", "取消需求"]);
      expect(rowTexts(openExpanded, "R1")).not.toContain("小");
      expect(rowTexts(openExpanded, "R1").some(text => text.startsWith("还差：") || text.includes("只差收尾"))).toBe(false);
    }
  });

  it("派单176 R71 修订（原派单171 R69）：被阻塞项折叠只列标题（不画「等待 Rx」），展开逐条显示等待依据且无大小/还差", () => {
    const items = [
      item({ id: "R1", title: "前置需求", size: "small", remaining: "只差收尾" }),
      item({ id: "R2", title: "等待中的旧需求", blockedBy: [{ id: "R1", evidence: "接口 onTurnAfter 的等待事实" }] }),
      item({ id: "R3", title: "显式大且被阻塞", size: "large", remaining: "重写状态机", doneWhen: "回归通过", blockedBy: [{ id: "R1", evidence: "改同一处代码：shared/requirements.ts" }] }),
    ];
    for (const compact of [false, true]) {
      const tree = render(items, { compact });
      for (const entry of items) expectOnlyTitles(tree, items, entry.id);
      expect(metaViews(tree)).toHaveLength(0);
      const all = texts(tree);
      expect(all.some(text => text.startsWith("等待 R") || text.startsWith("还差：") || text.includes("未填写"))).toBe(false);
      expect(all.filter(text => text === "小" || text === "大")).toEqual([]);
      // 展开 R2：逐条依据可见；不显示纯「等待 Rx」标签，也不显示大小/还差。
      const expanded = render(items, { compact, expandedId: "R2" });
      expect(rowTexts(expanded, "R2")).toEqual(["等待中的旧需求", "等待 R1 的依据：接口 onTurnAfter 的等待事实", "暂无进展备注", "标记完成", "取消需求"]);
      expect(rowTexts(expanded, "R2")).not.toContain("等待 R1");
      expect(rowTexts(expanded, "R2")).not.toContain("中");
      expect(rowTexts(expanded, "R2").some(text => text.startsWith("还差："))).toBe(false);
      expect(rowTexts(expanded, "R1")).toEqual(["前置需求"]);
      expect(titleColumnChildren(expanded, "R2")).toHaveLength(1);
      // 展开 R3（显式大 + remaining + doneWhen + 两条之一依据）：依据与完成标准在，仍无「大」「还差」。
      const expandedR3 = render(items, { compact, expandedId: "R3" });
      expect(rowTexts(expandedR3, "R3")).toEqual([
        "显式大且被阻塞", "等待 R1 的依据：改同一处代码：shared/requirements.ts", "完成标准：回归通过", "暂无进展备注", "标记完成", "取消需求",
      ]);
      expect(rowTexts(expandedR3, "R3")).not.toContain("大");
      expect(rowTexts(expandedR3, "R3").some(text => text.startsWith("还差：") || text.includes("重写状态机"))).toBe(false);
    }
  });

  it("派单176 R71 修订（原派单171 R69）：排序口径不变——未设 size 的旧条目仍按默认 medium 参与排序，显式 size 照常决定顺序但面板不画徽标", () => {
    expect(requirementSizeOf({ size: undefined })).toBe("medium");
    expect(requirementSizeRank({ size: undefined })).toBe(requirementSizeRank({ size: "medium" }));
    const items = [
      item({ id: "R1", title: "显式大项", size: "large", remaining: "大" }),
      item({ id: "R2", title: "旧数据项" }),
      item({ id: "R3", title: "显式小项", size: "small", remaining: "小" }),
      item({ id: "R4", title: "显式中项", size: "medium", remaining: "中" }),
      item({ id: "R5", title: "旧数据项二" }),
    ];
    const tree = render(items);
    // 小项 R3 → medium 组（旧数据 R2/R5 与显式中 R4 按编号数值）→ 大项 R1；旧条目仍按 medium 排，不因不画徽标而失序。
    expect(rowIdsInOrder(tree)).toEqual(["R3", "R2", "R4", "R5", "R1"]);
    for (const entry of items) expectOnlyTitles(tree, items, entry.id);
    const all = texts(tree);
    expect(all.filter(text => text === "小" || text === "中" || text === "大")).toEqual([]);
    expect(all.some(text => text.startsWith("还差："))).toBe(false);
  });
});
