import { describe, expect, it, vi } from "vitest";

/**
 * 派单 171（R69）：需求面板元信息克制展示——只渲染有实际信息量的内容。
 *  1. 只有 item.remaining?.trim() 非空才渲染「还差：<内容>」，为空绝不渲染「还差：未填写」；
 *  2. item.size 未显式设置（undefined）不渲染默认兜底的灰色「中」徽标（排序函数仍按默认 medium，不改）；
 *     排序函数 requirementSizeOf / sortRequirements 仍按默认 medium 参与排序，仅面板不硬画未设的「中」；
 *  3. 已关闭条目（status === "done" || status === "cancelled"）不再渲染剩余大小徽标与「还差：…」，
 *     只按需保留有历史意义的「批次：…」「已并入 Rx」等标签；
 *  4. 某条目没有任何实际要显示的元信息时，整行不渲染元信息 View 容器（连 marginTop: 2 都不占）。
 *
 * 这些断言在 v0.3.3（da7a566）旧实现上全部为红：旧实现无条件渲染 size 徽标（requirementSizeOf 默认 medium）
 * 与 `还差：${remaining || "未填写"}`，旧数据与已关闭行都会出现「中」「还差：未填写」噪声。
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
/** 元信息行 View 的唯一可识别样式：横向 flexWrap 行容器（标题列内只有它会设置 flexWrap: "wrap"）。 */
const metaViews = (tree: any[]) => tree.filter(el => el.type === View && el.props.style?.flexWrap === "wrap" && el.props.style?.flexDirection === "row");
const isMetaView = (el: any) => el.type === View && el.props.style?.flexWrap === "wrap" && el.props.style?.flexDirection === "row";
/** 行框架 View：其直接子节点含该编号标题行 Pressable 的 View（承载轨道几何）。 */
const frameOf = (tree: any[], id: string) => tree.find(el => {
  if (el.type !== View) return false;
  const kids = Array.isArray(el.props.children) ? el.props.children : [el.props.children];
  return kids.some((k: any) => k && k.type === Pressable && String(k.props?.accessibilityLabel ?? "").startsWith(`${id} `));
})!;
const rowTexts = (tree: any[], id: string) => texts(collect(frameOf(tree, id), [], true));
const rowMetaViews = (tree: any[], id: string) => collect(frameOf(tree, id), [], true).filter(isMetaView);
const render = (items: RequirementItem[], patch: Record<string, any> = {}) => collect(RequirementCard({ items, theme, ...patch }), [], true);
const rowIdsInOrder = (tree: any[]) => pressables(tree).map(el => String(el.props.accessibilityLabel).split(" ")[0]);

describe("派单171 R69：需求面板元信息克制展示", () => {
  it("旧数据未设 size/remaining：不画默认「中」徽标、不画「还差：未填写」，每行只剩标题且整行不渲染元信息 View", () => {
    const legacy = [
      item({ id: "R1", title: "旧待办" }),
      item({ id: "R2", title: "旧进行中", status: "in_progress" }),
      item({ id: "R3", title: "旧待确认", status: "waiting" }),
    ];
    for (const compact of [false, true]) {
      const tree = render(legacy, { compact });
      expect(rowTexts(tree, "R1")).toEqual(["旧待办"]);
      expect(rowTexts(tree, "R2")).toEqual(["旧进行中"]);
      expect(rowTexts(tree, "R3")).toEqual(["旧待确认"]);
      for (const id of ["R1", "R2", "R3"]) expect(rowMetaViews(tree, id)).toHaveLength(0);
      expect(metaViews(tree)).toHaveLength(0);
      const all = texts(tree);
      expect(all).not.toContain("中");
      expect(all).not.toContain("小");
      expect(all).not.toContain("大");
      expect(all.some(t => t.includes("还差"))).toBe(false);
      expect(all.some(t => t.includes("未填写"))).toBe(false);
      expect(pressables(tree)).toHaveLength(3);
    }
  });

  it("显式设置 size 才显示对应徽标：显式小/中/大都正常显示（显式中不是被去掉的默认兜底）", () => {
    const items = [
      item({ id: "R1", title: "显式小", size: "small", remaining: "只差实测" }),
      item({ id: "R2", title: "显式中", size: "medium" }),
      item({ id: "R3", title: "显式大", size: "large", remaining: "只剩回归" }),
    ];
    const tree = render(items);
    expect(rowTexts(tree, "R1")).toEqual(["显式小", "小", "还差：只差实测"]);
    expect(rowTexts(tree, "R2")).toEqual(["显式中", "中"]);
    expect(rowTexts(tree, "R3")).toEqual(["显式大", "大", "还差：只剩回归"]);
    for (const id of ["R1", "R2", "R3"]) expect(rowMetaViews(tree, id)).toHaveLength(1);
    expect(texts(tree)).not.toContain("还差：未填写");
  });

  it("只有 remaining.trim() 非空才渲染「还差：…」：仅填还差不补默认徽标，纯空白不渲染，展示内容 trim", () => {
    const items = [
      item({ id: "R1", title: "只填还差", remaining: "补一轮实测" }),
      item({ id: "R2", title: "全空白还差", remaining: "   \t  " }),
      item({ id: "R3", title: "带空白还差", remaining: "  收尾回归  " }),
      item({ id: "R4", title: "显式中等空白还差", size: "medium", remaining: "   " }),
    ];
    const tree = render(items);
    expect(rowTexts(tree, "R1")).toEqual(["只填还差", "还差：补一轮实测"]);
    expect(rowTexts(tree, "R2")).toEqual(["全空白还差"]);
    expect(rowTexts(tree, "R3")).toEqual(["带空白还差", "还差：收尾回归"]);
    expect(rowTexts(tree, "R4")).toEqual(["显式中等空白还差", "中"]);
    for (const id of ["R1", "R2", "R3", "R4"]) expect(rowMetaViews(tree, id)).toHaveLength(id === "R2" ? 0 : 1);
    expect(texts(tree).filter(t => t === "中")).toEqual(["中"]); // 仅显式 medium 的 R4，不补到 R1/R2/R3
    expect(texts(tree).some(t => t.includes("还差：未填写"))).toBe(false);
    expect(texts(tree).filter(t => t.startsWith("还差："))).toEqual(["还差：补一轮实测", "还差：收尾回归"]);
  });

  it("已关闭（done/cancelled）隐藏剩余大小徽标与「还差：…」：即使显式填了 size/remaining 也不显示，无历史标签时元信息整行不渲染", () => {
    const closed = [
      item({ id: "R1", title: "已完成：显式大小与还差", status: "done", size: "large", remaining: "完成后旧剩余", latestNote: "已验收" }),
      item({ id: "R2", title: "已取消：显式大小与还差", status: "cancelled", size: "small", remaining: "取消前旧剩余" }),
      item({ id: "R3", title: "已完成：只填显式中等", status: "done", size: "medium" }),
      item({ id: "R4", title: "已取消：显式大且剩余空白", status: "cancelled", size: "large", remaining: "   " }),
    ];
    for (const compact of [false, true]) {
      const tree = render(closed, { compact });
      expect(rowTexts(tree, "R1")).toEqual(["已完成：显式大小与还差"]);
      expect(rowTexts(tree, "R2")).toEqual(["已取消：显式大小与还差"]);
      expect(rowTexts(tree, "R3")).toEqual(["已完成：只填显式中等"]);
      expect(rowTexts(tree, "R4")).toEqual(["已取消：显式大且剩余空白"]);
      for (const id of ["R1", "R2", "R3", "R4"]) expect(rowMetaViews(tree, id)).toHaveLength(0);
      expect(metaViews(tree)).toHaveLength(0);
      const all = texts(tree);
      expect(all).not.toContain("中");
      expect(all).not.toContain("小");
      expect(all).not.toContain("大");
      expect(all.some(t => t.includes("还差："))).toBe(false);
      expect(all.some(t => t.includes("未填写") || t.includes("旧剩余"))).toBe(false);
    }
  });

  it("已关闭条目只按需保留有历史意义的标签：done 保留批次、已并入保留批次与「已并入 Rx」，仍无剩余大小/还差", () => {
    const items = [
      item({ id: "R1", title: "仍开放的目标", status: "in_progress", size: "small", remaining: "只差收尾" }),
      item({ id: "R2", title: "已完成：保留批次", status: "done", size: "large", remaining: "完成后旧剩余", doneWhen: "验收通过", area: "session-workbench", batch: "v0.3.4" }),
      item({
        id: "R3", title: "已并入来源", status: "cancelled", mergedInto: "R1", size: "small", remaining: "并入后的剩余描述",
        detail: "被并入原文正文", doneWhen: "主题可读性达标", latestNote: "并入历史备注", area: "session-workbench", batch: "v0.3.4",
      }),
      item({ id: "R4", title: "已取消：保留批次", status: "cancelled", size: "small", remaining: "取消后旧剩余", batch: "v0.3.4" }),
    ];
    for (const compact of [false, true]) {
      const tree = render(items, { compact });
      // 开放显式项照常显示。
      expect(rowTexts(tree, "R1")).toEqual(["仍开放的目标", "小", "还差：只差收尾"]);
      // 已关闭项：仅批次 / 批次 + 已并入，不再画大小徽标与还差。
      expect(rowTexts(tree, "R2")).toEqual(["已完成：保留批次", "批次：v0.3.4"]);
      expect(rowTexts(tree, "R3")).toEqual(["已并入来源", "批次：v0.3.4", "已并入 R1"]);
      expect(rowTexts(tree, "R4")).toEqual(["已取消：保留批次", "批次：v0.3.4"]);
      for (const id of ["R1", "R2", "R3", "R4"]) expect(rowMetaViews(tree, id)).toHaveLength(1);
      const all = texts(tree);
      expect(all).not.toContain("大");
      expect(all.filter(t => t === "小")).toEqual(["小"]); // 仅开放的 R1；R3/R4 已关闭不画
      expect(all.some(t => t.includes("还差：") && !t.includes("只差收尾"))).toBe(false);
      expect(all.some(t => t.includes("旧剩余") || t.includes("并入后的剩余描述"))).toBe(false);
      expect(all).not.toContain("未填写");
      expect(all).not.toContain("已取消");
      expect(all.filter(t => t === "批次：v0.3.4")).toHaveLength(3);
      const mergedLabel = pressables(tree).find(el => String(el.props.accessibilityLabel).startsWith("R3 "))!;
      expect(mergedLabel.props.accessibilityLabel).toBe("R3 已并入来源，已并入 R1");
    }
    // 展开已并入项仍可见原要求/判据/历史，但元信息里仍无剩余大小与还差。
    const expanded = render(items, { expandedId: "R3" });
    const expandedTexts = texts(collect(frameOf(expanded, "R3"), [], true));
    expect(expandedTexts).toContain("原要求：被并入原文正文");
    expect(expandedTexts).toContain("完成标准：主题可读性达标");
    expect(expandedTexts).toContain("并入历史备注");
    expect(expandedTexts.some(t => t.includes("还差："))).toBe(false);
    expect(expandedTexts.some(t => t.includes("并入后的剩余描述"))).toBe(false);
    expect(expandedTexts).not.toContain("小");
    expect(expandedTexts).not.toContain("标记完成");
    expect(expandedTexts).not.toContain("取消需求");
    expect(metaViews(expanded).map(meta => texts(collect(meta, [], true)))).toContainEqual(["批次：v0.3.4", "已并入 R1"]);
  });

  it("开放但仅被阻塞的条目仍显示「等待 Rx」：元信息行只含等待标签，不夹杂默认中或未填写", () => {
    const items = [
      item({ id: "R1", title: "前置需求" }),
      item({ id: "R2", title: "等待中的旧需求", blockedBy: [{ id: "R1", evidence: "接口 onTurnAfter 的等待事实" }] }),
    ];
    const tree = render(items);
    expect(rowTexts(tree, "R1")).toEqual(["前置需求"]);
    expect(rowMetaViews(tree, "R1")).toHaveLength(0);
    expect(rowTexts(tree, "R2")).toEqual(["等待中的旧需求", "等待 R1"]);
    expect(rowMetaViews(tree, "R2")).toHaveLength(1);
    const all = texts(tree);
    expect(all).not.toContain("中");
    expect(all.some(t => t.includes("还差") || t.includes("未填写"))).toBe(false);
  });

  it("排序口径不变：未设 size 的旧条目仍按默认 medium 参与排序，面板只是不画未设的「中」", () => {
    expect(requirementSizeOf({ size: undefined })).toBe("medium");
    expect(requirementSizeRank({ size: undefined })).toBe(requirementSizeRank({ size: "medium" }));
    const items = [
      item({ id: "R1", title: "显式大项", size: "large" }),
      item({ id: "R2", title: "旧数据项" }),
      item({ id: "R3", title: "显式小项", size: "small" }),
      item({ id: "R4", title: "显式中项", size: "medium" }),
      item({ id: "R5", title: "旧数据项二" }),
    ];
    const tree = render(items);
    // 小项 R3 → medium 组（旧数据 R2/R5 与显式中 R4 按编号数值）→ 大项 R1；旧条目仍按 medium 排，不因不画徽标而失序。
    expect(rowIdsInOrder(tree)).toEqual(["R3", "R2", "R4", "R5", "R1"]);
    expect(rowTexts(tree, "R2")).toEqual(["旧数据项"]);
    expect(rowTexts(tree, "R5")).toEqual(["旧数据项二"]);
    expect(rowTexts(tree, "R3")).toEqual(["显式小项", "小"]);
    expect(rowTexts(tree, "R4")).toEqual(["显式中项", "中"]);
    expect(rowTexts(tree, "R1")).toEqual(["显式大项", "大"]);
  });
});
