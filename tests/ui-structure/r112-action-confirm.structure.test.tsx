import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { ChoiceCardSurface } from "../../client/choices/choice-card";
import { clearChoiceDraftsForAgent } from "../../client/choices/draft-store";
import { choicesRpc } from "../../shared/choices";

/**
 * R112 r2 / O1（r3 参数化桌面 + 移动端）：极简行动确认卡（single + 仅 1 项 + defaultChecked:true）UI 结构回归。
 * 真实生产组件 ChoiceCardSurface + 真实 draft-store 默认草稿 + 真实点击流：
 *  - 首屏即预选唯一默认项（radio checked/selected=true），不需要用户先勾选；
 *  - 主确认按钮直接可点（disabled=false、opacity=1），零前置点击；
 *  - 单点确认即向真实 choices RPC 提交 selectedIds:["done"]，无需凑假选项。
 * 若破坏 draft-store 对 single 的 defaultChecked 预选，本用例会直接变红。
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    border: "rgba(26, 26, 30, 0.063)", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { base: 14, sm: 12 },
} as any;
const wide = { compact: false, platform: "web" } as any;
const compact = { compact: true, platform: "ios" } as any;

beforeEach(() => {
  resetHarness();
  clearChoiceDraftsForAgent("h", "agent-a");
});

for (const [variant, layout] of [["桌面 compact:false", wide], ["移动端 compact:true", compact]] as const) {
test(`R112 结构 O1（${variant}）: single + defaultChecked:true 行动确认卡首屏预选、确认按钮直接可点、无需勾选单点提交 selectedIds:['done']`, async () => {
  const now = Date.now();
  const view = {
    cardId: "r112-action-confirm",
    title: "请切换代理节点后确认",
    hint: "完成后点确认，主控将继续复验",
    mode: "single",
    allowNote: true,
    groups: [],
    items: [{ id: "done", label: "我已完成，请继续", recommended: true, defaultChecked: true }],
    actions: [
      { id: "confirm", label: "确认并继续", kind: "primary", submitsSelections: true },
      { id: "defer", label: "暂不处理", kind: "secondary", submitsSelections: false },
    ],
    state: "awaiting",
    submission: null,
    resolved: null,
    createdAt: now,
    expiresAt: now + 600_000,
  } as any;
  const rpcCalls: any[] = [];
  harness.rpcImpls[choicesRpc.name] = async (input: any) => {
    rpcCalls.push(input);
    return {
      card: {
        ...view,
        state: "submitted",
        submission: { action: input.actionId, selectedIds: input.selectedIds, submittedAt: now, sendFailed: false },
      },
    };
  };

  const renderer = await renderStructure(h(ChoiceCardSurface, {
    agentId: "agent-a", hostId: "h", view, interactive: true, testID: "r112-action-confirm-card", theme, layout,
  }));
  try {
    const pressables = (role?: string) => renderer.root.findAll((n: any) => n.type === "Pressable" && (role === undefined || n.props.accessibilityRole === role));
    const radios = () => pressables("radio");
    const button = (label: string) => pressables("button").filter((n: any) => n.props.accessibilityLabel === label);

    // 首屏：唯一选项已被默认草稿预选，无需任何前置点击。
    expect(radios()).toHaveLength(1);
    expect(radios()[0].props.accessibilityLabel).toBe("我已完成，请继续");
    expect(radios()[0].props.accessibilityState).toEqual({ selected: true, checked: true });
    const labels = renderer.root.findAll((n: any) => n.type === "Text").flatMap((n: any) => Array.isArray(n.props.children) ? n.props.children : [n.props.children]);
    expect(labels).toContain("我已完成，请继续");
    expect(labels).toContain("推荐");
    expect(rpcCalls).toHaveLength(0);
    expect(harness.rpcCalls).toHaveLength(0);

    // 主确认按钮无需先点选项：非 disabled、视觉不透明，可直接点击。
    const confirm = button("确认并继续");
    expect(confirm).toHaveLength(1);
    expect(confirm[0].props.disabled).toBe(false);
    const style = typeof confirm[0].props.style === "function" ? confirm[0].props.style({ pressed: false }) : confirm[0].props.style;
    expect(style.opacity).toBe(1);
    expect(confirm[0].props.accessibilityHint).toBeUndefined();
    // 可选次动作沿用 secondary 语义，保持可点。
    const defer = button("暂不处理");
    expect(defer).toHaveLength(1);
    expect(defer[0].props.disabled).toBe(false);

    // 不点任何 radio，直接单点确认：默认勾选的 done 随 RPC 提交。
    await act(async () => {
      confirm[0].props.onPress();
      await new Promise<void>(resolve => setImmediate(resolve));
    });
    expect(harness.rpcCalls).toHaveLength(1);
    expect(harness.rpcCalls[0]).toEqual({
      name: choicesRpc.name,
      input: {
        agentId: "agent-a",
        action: "submit",
        cardId: "r112-action-confirm",
        actionId: "confirm",
        selectedIds: ["done"],
      },
    });
    expect(rpcCalls).toHaveLength(1);
  } finally {
    await unmountStructure(renderer);
  }
});
}
