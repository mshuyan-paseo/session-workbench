import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { ChoiceCardSurface } from "../../client/choices/choice-card";
import { clearChoiceDraftsForAgent } from "../../client/choices/draft-store";

/**
 * R74（派单 200）确认卡片「言简意赅 + 按需展开」两层自包含结构红基线：
 * 真实组件树 + 真实 hooks + 真实点击流（react-test-renderer 驱动生产组件）：
 *  - 问题区默认极简；仅 view.detail 非空时渲染「▸ 查看背景与依据」/「▾ 收起背景」并带 accessibilityState.expanded；
 *  - 选项/快捷推荐详情触发器必须是选中/填入 Pressable 的同级兄弟，严禁 Pressable 嵌套；
 *  - 点击「详情 ▸」只展开/收起详述，绝不改变复选/单选/输入框态；点快捷主体只填 label；
 *  - recommended===true 才渲染「推荐」小标签；description 单行副文案；
 *  - 时间线历史卡（已提交/已撤回/已过期）仍可按需回看背景与选项详情。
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

const BG_ONE = "背景第一段：为什么需要这个决定。";
const BG_TWO = "背景第二段：前因后果与约束。";
const BG_TEXT = `${BG_ONE}\n\n${BG_TWO}`;
const A_DETAIL_ONE = "推荐理由第一段：影响面小。";
const A_DETAIL_TWO = "推荐理由第二段：可观察一整轮监控。";
const A_DETAIL = `${A_DETAIL_ONE}\n\n${A_DETAIL_TWO}`;
const B_DETAIL = "备选利弊：白天人力充足，但新功能晚一天上线。";

beforeEach(() => {
  resetHarness();
  clearChoiceDraftsForAgent("h", "agent-a");
});

function mkView(over: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    cardId: "r74-multi", title: "今晚灰度还是明早全量？", hint: "一句话结论：推荐今晚小范围灰度",
    detail: BG_TEXT, mode: "multi", allowNote: false, groups: [],
    items: [
      { id: "opt-a", label: "今晚灰度 5%", description: "风险可控，最快验证", recommended: true, detail: A_DETAIL, defaultChecked: true },
      { id: "opt-b", label: "明早全量发布", description: "更稳妥但晚一天", detail: B_DETAIL },
      { id: "opt-c", label: "延后到下周一", description: "不推荐，节奏受影响" },
    ],
    actions: [
      { id: "confirm", label: "确认方案", kind: "primary", submitsSelections: true },
      { id: "hold", label: "暂不决定", kind: "secondary", submitsSelections: false },
    ],
    state: "awaiting", submission: null, resolved: null, createdAt: 1, expiresAt: now + 600_000,
    ...over,
  } as any;
}

function mkText(over: Record<string, unknown> = {}) {
  return mkView({
    cardId: "r74-text", title: "今天优先推进什么？", hint: "可直接点推荐条目填入，也可自己输入", mode: "text",
    items: [
      { id: "q1", label: "先发日报，再修缺陷", description: "保持日报节奏", recommended: true, detail: "推荐理由：日报时效性强，缺陷可随后集中修复。" },
      { id: "q2", label: "先修缺陷，日报明早补", description: "缺陷优先，日报顺延", detail: "备选理由：保障线上质量，但日报会晚一天。" },
      { id: "q3", label: "先同步排期，再逐项推进" },
    ],
    actions: [{ id: "submit", label: "提交回答", kind: "primary", submitsSelections: true }],
    ...over,
  });
}

function renderCard(view: any, layout: any = wide) {
  return renderStructure(h(ChoiceCardSurface, {
    agentId: "agent-a", hostId: "h", view, interactive: view.state === "awaiting", testID: `card-${view.cardId}`, theme, layout,
  }));
}

function hostJsonNodes(node: any, out: any[] = []): any[] {
  if (node == null) return out;
  if (Array.isArray(node)) { for (const child of node) hostJsonNodes(child, out); return out; }
  if (typeof node !== "object") return out;
  out.push(node);
  for (const child of node.children ?? []) hostJsonNodes(child, out);
  return out;
}

function allTextStrings(node: any, out: string[] = []): string[] {
  if (node == null) return out;
  if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const c of node) allTextStrings(c, out); return out; }
  for (const c of node.children ?? []) allTextStrings(c, out);
  return out;
}

function texts(renderer: any): string[] {
  return allTextStrings(renderer.toJSON());
}

function joinedText(renderer: any): string {
  return texts(renderer).join(" ");
}

function pressables(renderer: any): any[] {
  return renderer.root.findAll((n: any) => n.type === "Pressable");
}

function pressableByLabel(renderer: any, role: string, label: string): any {
  const hit = pressables(renderer).filter((n: any) => n.props.accessibilityRole === role && n.props.accessibilityLabel === label);
  expect(hit.length, `应存在唯一 ${role}「${label}」`).toBe(1);
  return hit[0];
}

function withTestId(renderer: any, testID: string): any[] {
  return pressables(renderer).filter((n: any) => n.props.testID === testID);
}

function assertNoNestedPressable(renderer: any) {
  for (const p of pressables(renderer)) {
    let parent = p.parent;
    while (parent) {
      expect(parent.type, `Pressable「${p.props.accessibilityLabel ?? p.props.testID ?? "?"}」不得嵌套在另一个 Pressable 内`).not.toBe("Pressable");
      parent = parent.parent;
    }
  }
}

test("R74 结构: 详情触发器与选中/填入区为同级兄弟，三模式均严禁 Pressable 嵌套", async () => {
  for (const view of [mkView(), mkView({ mode: "single", cardId: "r74-single" }), mkText()]) {
    const renderer = await renderCard(view);
    try {
      assertNoNestedPressable(renderer);
      if (view.mode === "text") {
        const body = withTestId(renderer, "choice-quick-q1");
        expect(body.length).toBe(1);
        const toggle = withTestId(renderer, "choice-detail-toggle-q1");
        expect(toggle.length, "快捷推荐项有 detail 时必须渲染独立详情按钮").toBe(1);
        expect(toggle[0].parent).toBe(body[0].parent);
        expect(body[0].props.accessibilityRole).toBe("button");
        expect(body[0].props.accessibilityLabel).toBe("先发日报，再修缺陷");
        const detailToggle = toggle[0];
        expect(detailToggle.props.accessibilityRole).toBe("button");
      } else {
        const role = view.mode === "single" ? "radio" : "checkbox";
        const selectA = pressableByLabel(renderer, role, "今晚灰度 5%");
        const toggleA = withTestId(renderer, "choice-detail-toggle-opt-a");
        expect(toggleA.length, "选项有 detail 时必须渲染独立详情按钮").toBe(1);
        expect(toggleA[0].parent).toBe(selectA.parent);
        assertNoNestedPressable(renderer);
        // 无 detail 的选项绝不渲染详情按钮。
        expect(withTestId(renderer, "choice-detail-toggle-opt-c").length).toBe(0);
      }
    } finally {
      await unmountStructure(renderer);
    }
  }
});

test("R74 结构: 背景默认折叠，仅 detail 非空时渲染 ▸ 查看背景与依据；点击原地展开保留换行与 expanded，未填 detail 绝不渲染按钮", async () => {
  const renderer = await renderCard(mkView());
  try {
    expect(joinedText(renderer)).not.toContain(BG_ONE);
    expect(texts(renderer)).not.toContain(BG_TEXT);
    const toggles = withTestId(renderer, "choice-background-toggle");
    expect(toggles.length, "detail 非空时必须渲染背景折叠开关").toBe(1);
    let toggle = toggles[0];
    expect(toggle.props.accessibilityState).toEqual({ expanded: false });
    expect(texts(renderer)).toContain("▸ 查看背景与依据");
    expect(toggle.props.accessibilityLabel).toBe("▸ 查看背景与依据");

    await act(async () => { toggle.props.onPress(); });
    toggle = withTestId(renderer, "choice-background-toggle")[0];
    expect(toggle.props.accessibilityState).toEqual({ expanded: true });
    expect(texts(renderer)).toContain("▾ 收起背景");
    expect(toggle.props.accessibilityLabel).toBe("▾ 收起背景");
    expect(texts(renderer)).toContain(BG_TEXT);
    expect(texts(renderer).find(t => t === BG_TEXT)?.includes("\n\n")).toBe(true);

    await act(async () => { toggle.props.onPress(); });
    toggle = withTestId(renderer, "choice-background-toggle")[0];
    expect(toggle.props.accessibilityState).toEqual({ expanded: false });
    expect(texts(renderer)).toContain("▸ 查看背景与依据");
    expect(joinedText(renderer)).not.toContain(BG_ONE);
  } finally {
    await unmountStructure(renderer);
  }

  for (const noDetail of [undefined, "", "   \n  "]) {
    const view = mkView({ cardId: `r74-nodetail-${String(noDetail).length}`, detail: noDetail });
    if (noDetail === undefined) delete (view as any).detail;
    const r = await renderCard(view);
    try {
      expect(withTestId(r, "choice-background-toggle"), "未填 detail（或纯空白）绝不得渲染任何背景按钮").toHaveLength(0);
      expect(joinedText(r)).not.toContain("查看背景与依据");
      expect(joinedText(r)).not.toContain("收起背景");
      expect(joinedText(r)).toContain("今晚灰度还是明早全量？");
      expect(joinedText(r)).toContain("一句话结论：推荐今晚小范围灰度");
    } finally {
      await unmountStructure(r);
    }
  }
});

test("R74 结构: recommended===true 才渲染柔和「推荐」小标签，description 为单行简洁副文案", async () => {
  const renderer = await renderCard(mkView());
  try {
    const badges = renderer.root.findAll((n: any) => n.type === "View" && n.props.testID === "choice-recommended-opt-a");
    expect(badges.length, "recommended:true 的选项必须渲染推荐标签").toBe(1);
    expect(renderer.root.findAll((n: any) => n.type === "Text" && n.props.children === "推荐" && n.parent === badges[0]).length).toBe(1);
    expect(renderer.root.findAll((n: any) => n.type === "View" && n.props.testID === "choice-recommended-opt-b").length).toBe(0);
    expect(renderer.root.findAll((n: any) => n.type === "View" && n.props.testID === "choice-recommended-opt-c").length).toBe(0);
    expect(texts(renderer).filter(t => t === "推荐").length).toBe(1);

    // description 单行副文案（numberOfLines=1）。
    const descA = renderer.root.findAll((n: any) => n.type === "Text" && n.props.numberOfLines === 1 && n.props.children === "风险可控，最快验证");
    expect(descA.length, "选项 description 必须按 1 行副文案渲染").toBe(1);
    const descB = renderer.root.findAll((n: any) => n.type === "Text" && n.props.numberOfLines === 1 && n.props.children === "更稳妥但晚一天");
    expect(descB.length).toBe(1);
  } finally {
    await unmountStructure(renderer);
  }

  const textRenderer = await renderCard(mkText());
  try {
    expect(textRenderer.root.findAll((n: any) => n.type === "View" && n.props.testID === "choice-recommended-q1").length).toBe(1);
    expect(textRenderer.root.findAll((n: any) => n.type === "View" && n.props.testID === "choice-recommended-q2").length).toBe(0);
    expect(textRenderer.root.findAll((n: any) => n.type === "Text" && n.props.numberOfLines === 1 && n.props.children === "保持日报节奏").length).toBe(1);
  } finally {
    await unmountStructure(textRenderer);
  }
});

test("R74 结构: 点击选项「详情 ▸」只展开/收起该项详述，绝不改变多选/单选状态；点选择区仍正常切换", async () => {
  const renderer = await renderCard(mkView());
  try {
    const checkState = () => {
      const a = pressableByLabel(renderer, "checkbox", "今晚灰度 5%");
      const b = pressableByLabel(renderer, "checkbox", "明早全量发布");
      const c = pressableByLabel(renderer, "checkbox", "延后到下周一");
      return [a.props.accessibilityState?.checked, b.props.accessibilityState?.checked, c.props.accessibilityState?.checked];
    };
    expect(checkState()).toEqual([true, false, false]);
    expect(joinedText(renderer)).not.toContain(A_DETAIL_ONE);
    expect(joinedText(renderer)).not.toContain(B_DETAIL);

    // 点 A 的详情：展开 A 的详述，勾选态不变。
    await act(async () => { withTestId(renderer, "choice-detail-toggle-opt-a")[0].props.onPress(); });
    let toggleA = withTestId(renderer, "choice-detail-toggle-opt-a")[0];
    expect(toggleA.props.accessibilityState).toEqual({ expanded: true });
    expect(texts(renderer)).toContain("收起 ▾");
    expect(texts(renderer)).toContain(A_DETAIL);
    expect(joinedText(renderer)).toContain(A_DETAIL_ONE);
    expect(joinedText(renderer)).toContain(A_DETAIL_TWO);
    expect(checkState()).toEqual([true, false, false]);

    // 点 B 的详情：同时展开 B，仍不改变任何勾选态，A 详述保持展开。
    await act(async () => { withTestId(renderer, "choice-detail-toggle-opt-b")[0].props.onPress(); });
    expect(withTestId(renderer, "choice-detail-toggle-opt-b")[0].props.accessibilityState).toEqual({ expanded: true });
    expect(texts(renderer)).toContain(B_DETAIL);
    expect(texts(renderer)).toContain(A_DETAIL);
    expect(checkState()).toEqual([true, false, false]);

    // 点选择区 B：正常勾选 B，详述展开态不受影响。
    await act(async () => { pressableByLabel(renderer, "checkbox", "明早全量发布").props.onPress(); });
    expect(checkState()).toEqual([true, true, false]);
    expect(texts(renderer)).toContain(B_DETAIL);
    expect(texts(renderer)).toContain(A_DETAIL);

    // 收起 B 的详情：只收起 B 详述，B 仍保持已勾选。
    await act(async () => { withTestId(renderer, "choice-detail-toggle-opt-b")[0].props.onPress(); });
    toggleA = withTestId(renderer, "choice-detail-toggle-opt-a")[0];
    const toggleB = withTestId(renderer, "choice-detail-toggle-opt-b")[0];
    expect(toggleA.props.accessibilityState).toEqual({ expanded: true });
    expect(toggleB.props.accessibilityState).toEqual({ expanded: false });
    expect(joinedText(renderer)).not.toContain(B_DETAIL);
    expect(joinedText(renderer)).toContain(A_DETAIL);
    expect(checkState()).toEqual([true, true, false]);
  } finally {
    await unmountStructure(renderer);
  }

  // 单选模式：点详情绝不改变互斥选中的那一项。
  const single = await renderCard(mkView({
    cardId: "r74-single", mode: "single",
    items: mkView().items.map((item: any) => {
      const { defaultChecked, ...rest } = item;
      void defaultChecked;
      return rest;
    }),
  }));
  try {
    const selectedOf = () => pressables(single)
      .filter((n: any) => n.props.accessibilityRole === "radio")
      .map((n: any) => ({ label: n.props.accessibilityLabel, checked: n.props.accessibilityState?.checked, selected: n.props.accessibilityState?.selected }));
    const initial = selectedOf();
    expect(initial.every(s => s.checked === false && s.selected === false)).toBe(true);
    await act(async () => { pressableByLabel(single, "radio", "明早全量发布").props.onPress(); });
    expect(selectedOf().find(s => s.label === "明早全量发布")).toMatchObject({ checked: true, selected: true });
    await act(async () => { withTestId(single, "choice-detail-toggle-opt-a")[0].props.onPress(); });
    expect(joinedText(single)).toContain(A_DETAIL);
    expect(selectedOf().find(s => s.label === "明早全量发布")).toMatchObject({ checked: true, selected: true });
    expect(selectedOf().filter(s => s.checked === true).length).toBe(1);
    await act(async () => { withTestId(single, "choice-detail-toggle-opt-b")[0].props.onPress(); });
    expect(joinedText(single)).toContain(B_DETAIL);
    expect(selectedOf().find(s => s.label === "明早全量发布")).toMatchObject({ checked: true, selected: true });
    expect(selectedOf().find(s => s.label === "今晚灰度 5%")).toMatchObject({ checked: false, selected: false });
    // 再点选择区 A 正常互斥切换，详情展开不受影响。
    await act(async () => { pressableByLabel(single, "radio", "今晚灰度 5%").props.onPress(); });
    expect(selectedOf().find(s => s.label === "今晚灰度 5%")).toMatchObject({ checked: true, selected: true });
    expect(selectedOf().find(s => s.label === "明早全量发布")).toMatchObject({ checked: false, selected: false });
    expect(joinedText(single)).toContain(A_DETAIL);
    expect(joinedText(single)).toContain(B_DETAIL);
  } finally {
    await unmountStructure(single);
  }
});

test("R74 结构: 纯文字问答推荐条目为紧凑卡片（label+推荐+单行 description），点主体填入 label；点独立详情只展开理由、不覆盖输入框", async () => {
  const renderer = await renderCard(mkText());
  try {
    const inputOf = () => renderer.root.findAll((n: any) => n.type === "TextInput").find((n: any) => n.props.accessibilityLabel === "回答内容")!;
    expect(inputOf()).toBeTruthy();
    expect(inputOf().props.value).toBe("");
    const quickBody = () => withTestId(renderer, "choice-quick-q1")[0];
    expect(quickBody().props.accessibilityRole).toBe("button");
    expect(quickBody().props.accessibilityLabel).toBe("先发日报，再修缺陷");
    // 紧凑推荐条目卡片：主体 flex:1 占据行宽、圆角 ≤10（不再是小圆角药丸 16）、左对齐内容。
    const resolved = typeof quickBody().props.style === "function" ? quickBody().props.style({ pressed: false }) : quickBody().props.style;
    expect(resolved.flex).toBe(1);
    expect(resolved.borderRadius).toBeLessThanOrEqual(10);
    expect(resolved.alignItems).not.toBe("center");
    expect(texts(renderer)).toContain("先发日报，再修缺陷");
    expect(texts(renderer)).toContain("保持日报节奏");
    expect(renderer.root.findAll((n: any) => n.type === "View" && n.props.testID === "choice-recommended-q1").length).toBe(1);
    expect(joinedText(renderer)).not.toContain("推荐理由：日报时效性强");

    // 点详情：只展开理由，输入框保持为空（绝不把详情当答案填入）。
    await act(async () => { withTestId(renderer, "choice-detail-toggle-q1")[0].props.onPress(); });
    expect(withTestId(renderer, "choice-detail-toggle-q1")[0].props.accessibilityState).toEqual({ expanded: true });
    expect(joinedText(renderer)).toContain("推荐理由：日报时效性强，缺陷可随后集中修复。");
    expect(inputOf().props.value).toBe("");

    // 点推荐条目主体：填入 label 原文。
    await act(async () => { quickBody().props.onPress(); });
    expect(inputOf().props.value).toBe("先发日报，再修缺陷");

    // 用户微调后的自定义输入，再点其他条目的详情，绝不覆盖输入框。
    await act(async () => { inputOf().props.onChangeText("先发日报，再修缺陷；下午补回归"); });
    expect(inputOf().props.value).toBe("先发日报，再修缺陷；下午补回归");
    await act(async () => { withTestId(renderer, "choice-detail-toggle-q2")[0].props.onPress(); });
    expect(joinedText(renderer)).toContain("备选理由：保障线上质量，但日报会晚一天。");
    expect(inputOf().props.value).toBe("先发日报，再修缺陷；下午补回归");
    expect(withTestId(renderer, "choice-detail-toggle-q1")[0].props.accessibilityState).toEqual({ expanded: true });
    // 收起 q1 详情同样不碰输入框。
    await act(async () => { withTestId(renderer, "choice-detail-toggle-q1")[0].props.onPress(); });
    expect(inputOf().props.value).toBe("先发日报，再修缺陷；下午补回归");
    expect(joinedText(renderer)).not.toContain("推荐理由：日报时效性强");
    expect(withTestId(renderer, "choice-detail-toggle-q3").length).toBe(0);
  } finally {
    await unmountStructure(renderer);
  }
});

test("R74 结构: 时间线历史卡（已提交/发送失败/已过期/已撤回）保持可读，背景与选项详情仍可按需展开回看", async () => {
  const now = Date.now();
  // 已提交：摘要中所选项详情可回看，背景独立折叠。
  const submitted = await renderCard(mkView({
    cardId: "r74-submitted", state: "submitted",
    submission: { action: "confirm", selectedIds: ["opt-a"], submittedAt: now, sendFailed: false },
  }));
  try {
    expect(joinedText(submitted)).toContain("已提交");
    expect(joinedText(submitted)).toContain("今晚灰度 5%");
    expect(joinedText(submitted)).not.toContain(BG_ONE);
    expect(joinedText(submitted)).not.toContain(A_DETAIL_ONE);
    expect(withTestId(submitted, "choice-background-toggle").length).toBe(1);
    const sumToggle = withTestId(submitted, "choice-detail-toggle-opt-a");
    expect(sumToggle.length, "已提交摘要中所选项有 detail 时应提供回看按钮").toBe(1);
    expect(sumToggle[0].props.accessibilityRole).toBe("button");
    await act(async () => { withTestId(submitted, "choice-detail-toggle-opt-a")[0].props.onPress(); });
    expect(joinedText(submitted)).toContain(A_DETAIL_ONE);
    expect(joinedText(submitted)).toContain(A_DETAIL_TWO);
    await act(async () => { withTestId(submitted, "choice-background-toggle")[0].props.onPress(); });
    expect(joinedText(submitted)).toContain(BG_ONE);
    expect(joinedText(submitted)).toContain(BG_TWO);
    // 历史卡只读：摘要回看按钮不改变任何勾选/单选角色。
    expect(pressables(submitted).filter((n: any) => n.props.accessibilityRole === "checkbox" || n.props.accessibilityRole === "radio").length).toBe(0);
  } finally {
    await unmountStructure(submitted);
  }

  const failed = await renderCard(mkView({
    cardId: "r74-send-failed", state: "send_failed",
    submission: { action: "confirm", selectedIds: ["opt-a"], submittedAt: now, sendFailed: true },
  }));
  try {
    expect(joinedText(failed)).toContain("发送失败");
    expect(withTestId(failed, "choice-detail-toggle-opt-a").length).toBe(1);
    await act(async () => { withTestId(failed, "choice-detail-toggle-opt-a")[0].props.onPress(); });
    expect(joinedText(failed)).toContain(A_DETAIL_ONE);
    await act(async () => { withTestId(failed, "choice-background-toggle")[0].props.onPress(); });
    expect(joinedText(failed)).toContain(BG_ONE);
  } finally {
    await unmountStructure(failed);
  }

  // 已过期：仍不列可选条目（零 checkbox/radio），但背景与带 detail 的选项可按需回看。
  const expired = await renderCard(mkView({ cardId: "r74-expired", state: "expired", expiresAt: now - 1 }));
  try {
    expect(joinedText(expired)).toContain("已过期");
    expect(pressables(expired).filter((n: any) => n.props.accessibilityRole === "checkbox" || n.props.accessibilityRole === "radio").length).toBe(0);
    expect(joinedText(expired)).not.toContain(A_DETAIL_ONE);
    expect(joinedText(expired)).not.toContain(BG_ONE);
    await act(async () => { withTestId(expired, "choice-background-toggle")[0].props.onPress(); });
    expect(joinedText(expired)).toContain(BG_ONE);
    expect(withTestId(expired, "choice-detail-toggle-opt-a").length).toBe(1);
    expect(withTestId(expired, "choice-detail-toggle-opt-c").length).toBe(0);
    await act(async () => { withTestId(expired, "choice-detail-toggle-opt-a")[0].props.onPress(); });
    expect(joinedText(expired)).toContain(A_DETAIL_ONE);
    await act(async () => { withTestId(expired, "choice-detail-toggle-opt-b")[0].props.onPress(); });
    expect(joinedText(expired)).toContain(B_DETAIL);
    expect(pressables(expired).filter((n: any) => n.props.accessibilityRole === "checkbox" || n.props.accessibilityRole === "radio").length).toBe(0);
  } finally {
    await unmountStructure(expired);
  }

  // 已撤回/已解决：只读状态可读，详情仍可展开。
  const resolved = await renderCard(mkView({
    cardId: "r74-resolved", state: "resolved",
    resolved: { at: now, reason: "answered_in_chat", note: "已在聊天确认" },
  }));
  try {
    expect(joinedText(resolved)).toContain("已在聊天中回答");
    expect(joinedText(resolved)).toContain("卡片已在聊天中回答，不再需要确认。");
    expect(withTestId(resolved, "choice-background-toggle").length).toBe(1);
    expect(withTestId(resolved, "choice-detail-toggle-opt-a").length).toBe(1);
    await act(async () => { withTestId(resolved, "choice-background-toggle")[0].props.onPress(); });
    expect(joinedText(resolved)).toContain(BG_TWO);
  } finally {
    await unmountStructure(resolved);
  }
});

test("R74 结构: 紧凑布局（390xp）背景开关/详情按钮/选项/提交按钮触摸热区≥40，且带 maxHeight 时卡片保持 minHeight:0 可收缩", async () => {
  const renderer = await renderStructure(h(ChoiceCardSurface, {
    agentId: "agent-a", hostId: "h", view: mkView(), interactive: true, testID: "card-compact", theme, layout: compact, maxHeight: 560,
  } as any));
  try {
    const bg = withTestId(renderer, "choice-background-toggle")[0];
    const bgStyle = typeof bg.props.style === "function" ? bg.props.style({ pressed: false }) : bg.props.style;
    expect(bgStyle.minHeight).toBeGreaterThanOrEqual(40);
    const detailBtn = withTestId(renderer, "choice-detail-toggle-opt-a")[0];
    const detailStyle = typeof detailBtn.props.style === "function" ? detailBtn.props.style({ pressed: false }) : detailBtn.props.style;
    expect(detailStyle.minHeight).toBeGreaterThanOrEqual(40);
    for (const role of ["checkbox", "radio"]) {
      const rows = pressables(renderer).filter((n: any) => n.props.accessibilityRole === role);
      for (const row of rows) {
        const style = typeof row.props.style === "function" ? row.props.style({ pressed: false }) : row.props.style;
        expect(style.minHeight, `${role} 选项热区应 ≥40`).toBeGreaterThanOrEqual(40);
      }
    }
    // 卡片根传入 maxHeight 时 minHeight:0（Yoga 可收缩，防止按钮被挤出）。
    const root = renderer.root.findAll((n: any) => n.type === "View" && n.props.testID === "card-compact")[0];
    expect(root.props.style.maxHeight).toBe(560);
    expect(root.props.style.minHeight).toBe(0);
    // 背景折叠按钮位于头部、选项滚动区之前；提交按钮位于滚动 ScrollView 之外（固定吸底的前提）。
    const json = hostJsonNodes(renderer.toJSON());
    const scrollIdx = json.findIndex((n: any) => n.type === "ScrollView");
    const submitBtn = pressables(renderer).find((n: any) => n.props.accessibilityRole === "button" && n.props.accessibilityLabel === "确认方案");
    expect(scrollIdx).toBeGreaterThanOrEqual(0);
    expect(submitBtn).toBeTruthy();
    // 背景折叠开关位于固定头部、底部提交按钮位于滚动区之外（头部和底部操作栏固定吸底的前提）；
    // 选项详情按钮属于中间可滚动内容的一部分。
    for (const fixed of [bg, submitBtn]) {
      let parent = fixed.parent;
      let insideScroll = false;
      while (parent) { if (parent.type === "ScrollView") insideScroll = true; parent = parent.parent; }
      expect(insideScroll).toBe(false);
    }
  } finally {
    await unmountStructure(renderer);
  }
});
