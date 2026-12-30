import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { RequirementCard } from "../../client/requirements/card";
import type { RequirementItem } from "../../shared/contracts";

/**
 * R243 组件结构回归：
 *  - 行首轻量次色等宽编号与标题同属一个 <Text> 节点内联渲染（不是独立图标/前置列），自然同行折行、零额外行高；
 *  - 已关闭态删除线/透明度落在同一标题 <Text>，编号仍内联可见；
 *  - 「等 Rxxx」副行 Text 单行省略（numberOfLines=1 / ellipsizeMode="tail" + Web overflow/textOverflow/whiteSpace），
 *    多项固定「等 R1 等 N 项 · 标题」顺序。
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    border: "rgba(26, 26, 30, 0.063)", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { base: 14, sm: 12, lg: 16 },
} as any;
const wide = { compact: false, platform: "web" } as any;
const compact = { compact: true, platform: "ios" } as any;

beforeEach(() => { resetHarness(); });

const item = (patch: Partial<RequirementItem> = {}): RequirementItem => ({
  id: "R1", title: "需求", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1, ...patch,
});

const LONG_TARGET_TITLE = "完成跨端全链路真实浏览器回归并核对所有边界条件、门禁日志与发布说明的最终版本后再统一收口";

function items(): RequirementItem[] {
  return [
    item({ id: "R1", title: "准备发布材料", status: "pending" }),
    item({ id: "R2", title: LONG_TARGET_TITLE, status: "in_progress" }),
    item({ id: "R3", title: "等待发布", status: "pending", blockedBy: [{ id: "R1", evidence: "先准备材料" }] }),
    item({ id: "R4", title: "等待两项", status: "pending", blockedBy: [{ id: "R2", evidence: "先做完回归" }, { id: "R1", evidence: "再准备材料" }] }),
    item({ id: "R5", title: "已关闭需求", status: "done" }),
  ];
}

function flatten(value: any): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(flatten).join("");
  if (value && typeof value === "object" && value.props) return flatten(value.props.children);
  return "";
}
function flatStyle(style: any): Record<string, any> {
  if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean).map(flatStyle));
  if (typeof style === "function") return flatStyle(style({ pressed: false }));
  return style ?? {};
}
function textNodes(renderer: any) {
  return renderer.root.findAll((n: any) => n.type === "Text").map((node: any) => ({ node, text: flatten(node.props.children) }));
}

for (const [variant, layout] of [["桌面 wide", wide], ["手机 compact", compact]] as const) {
  test(`R243 组件 ${variant}：行首编号与标题内联同一 <Text>，次色等宽 tokens；已关闭态删除线/透明度仍在同一标题节点`, async () => {
    const list = items();
    const renderer = await renderStructure(h(RequirementCard, { items: list, theme, compact: layout.compact }));
    try {
      const texts = textNodes(renderer);
      for (const entry of list) {
        const full = `${entry.id} ${entry.title}`;
        const matched = texts.filter((t: any) => t.text === full);
        expect(matched, `${entry.id} 标题<Text> 文本应为「编号 + 空格 + 标题」`).toHaveLength(1);
        const outer = matched[0]!.node;
        const children = outer.props.children;
        expect(Array.isArray(children), "标题 <Text> 必须以数组形式内联编号 <Text> 与标题正文").toBe(true);
        expect(children).toHaveLength(2);
        const idNode = children[0];
        expect(typeof idNode === "object" && idNode !== null, "行首编号必须是内联 Text 元素").toBe(true);
        expect(idNode.type).toBe("Text");
        expect(idNode.props.children).toBe(`${entry.id} `);
        expect(children[1]).toBe(entry.title);
        const idStyle = flatStyle(idNode.props.style);
        expect(idStyle.color, "编号使用次色 foregroundMuted").toBe(theme.colors.foregroundMuted);
        expect(idStyle.fontVariant, "编号启用 tabular-nums 等宽数字").toEqual(["tabular-nums"]);
        // 编号不是独立 View/图标，未增加行高：外层标题 Text 行高仍为单一基线令牌。
        const outerStyle = flatStyle(outer.props.style);
        expect(outerStyle.fontSize, "外层标题沿用原有单一行高令牌，编号不引入新字号/行高").toBe(theme.fontSize.base);
        expect(outerStyle.lineHeight).toBeGreaterThan(outerStyle.fontSize);
        if (entry.status === "done") {
          expect(outerStyle.textDecorationLine, "已关闭态删除线覆盖整条标题（含编号）").toBe("line-through");
          expect(outerStyle.opacity, "已关闭态透明度覆盖整条标题").toBeGreaterThan(0);
          expect(outerStyle.opacity).toBeLessThan(1);
          // 编号自身仍明确次色，且处于同一含删除线的外层 Text 内。
          expect(idStyle.color).toBe(theme.colors.foregroundMuted);
        } else {
          expect(outerStyle.textDecorationLine).toBe("none");
        }
      }
    } finally {
      await unmountStructure(renderer);
    }
  });
}

test("R243 组件：单行副行带目标标题（单项/多项固定前缀），numberOfLines=1 + ellipsizeMode=tail + Web overflow/textOverflow/whiteSpace", async () => {
  const renderer = await renderStructure(h(RequirementCard, { items: items(), theme, compact: false }));
  try {
    const subline = (id: string) => renderer.root.findAll((n: any) => n.props?.testID === `requirement-live-subline-${id}`)[0]!;
    const single = subline("R3");
    const singleTexts = single.findAll((n: any) => n.type === "Text");
    expect(singleTexts).toHaveLength(1);
    expect(flatten(singleTexts[0]!.props.children)).toBe("等 R1 · 准备发布材料");
    expect(singleTexts[0]!.props.numberOfLines).toBe(1);
    expect(singleTexts[0]!.props.ellipsizeMode).toBe("tail");
    const singleStyle = flatStyle(singleTexts[0]!.props.style);
    expect(singleStyle.overflow).toBe("hidden");
    expect(singleStyle.textOverflow).toBe("ellipsis");
    expect(singleStyle.whiteSpace).toBe("nowrap");
    expect(singleStyle.minWidth).toBe(0);
    expect(singleStyle.flexShrink).toBe(1);

    const multi = subline("R4");
    const multiTexts = multi.findAll((n: any) => n.type === "Text");
    expect(multiTexts).toHaveLength(1);
    expect(flatten(multiTexts[0]!.props.children)).toBe(`等 R2 等 2 项 · ${LONG_TARGET_TITLE}`);
    expect(multiTexts[0]!.props.numberOfLines).toBe(1);
    expect(multiTexts[0]!.props.ellipsizeMode).toBe("tail");
    const multiStyle = flatStyle(multiTexts[0]!.props.style);
    expect(multiStyle.overflow).toBe("hidden");
    expect(multiStyle.textOverflow).toBe("ellipsis");
    expect(multiStyle.whiteSpace).toBe("nowrap");

    // 关闭项不渲染副行；仅被阻塞的开放项渲染单行副行（未阻塞待办目标只显示普通「待排期」）。
    expect(renderer.root.findAll((n: any) => n.props?.testID === "requirement-live-subline-R5")).toHaveLength(0);
    const targetSubline = renderer.root.findAll((n: any) => n.props?.testID === "requirement-live-subline-R1")[0]!;
    expect(flatten(targetSubline.findAll((n: any) => n.type === "Text")[0]!.props.children)).toBe("待排期");
  } finally {
    await unmountStructure(renderer);
  }
});
