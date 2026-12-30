import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { ChoiceCardSurface } from "../../client/choices/choice-card";
import { clearChoiceDraftsForAgent } from "../../client/choices/draft-store";
import { choicesRpc, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices";
import { QaCuratedFocusScreen } from "../../client/qa/qa-curated-focus";
import { deriveQaSendDisabledReason } from "../../client/qa/qa-focus-guards";
import { QA_CONTROL_RPC_NAME, QA_TOPICS_METADATA_KEY, deriveReview, type QaDoc, type QaTopic } from "../../shared/qa-contract";
import { CHOICES_METADATA_KEY } from "../../shared/choices";

/**
 * R242 客户端回归：
 *  - 单卡 ChoiceCardSurface：single/multi 在 allowNote!==false 且补充说明非空时，零勾选可提交；双空/纯空白仍禁用；
 *    禁用无障碍提示准确包含「或填写补充说明」；allowNote=false 保持旧提示且不出现备注入口；text 模式语义不变；
 *    单选再次点击已选项（含 defaultChecked:true）可取消。
 *  - 问答专注页底栏批量发送：同一草稿 filled 口径放行零勾选 + 非空补充说明；双空仍禁用并输出新提示。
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
const host = { id: "host-r242", label: "Host R242" } as any;
const NOW = Date.now();

beforeEach(() => {
  resetHarness();
  clearChoiceDraftsForAgent("h", "agent-a");
  clearChoiceDraftsForAgent("host-r242", "a1");
});

const flush = async (rounds = 20) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); };
const flatStyle = (style: any): Record<string, any> => {
  if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean).map(flatStyle));
  if (typeof style === "function") return flatStyle(style({ pressed: false }));
  return style ?? {};
};
const textOf = (node: any): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node.children ?? []).map(textOf).join("");
};
const byTestID = (root: any, testID: string) => root.findAll((n: any) => n.props?.testID === testID);

function surfaceView(mode: "single" | "multi" | "text", over: Record<string, unknown> = {}) {
  return {
    cardId: `r242-${mode}`,
    title: "R242 卡片",
    hint: "请选择，或填写补充说明",
    mode,
    allowNote: true,
    groups: [],
    items: mode === "text" ? [{ id: "q1", label: "快捷回答" }] : [{ id: "opt-a", label: "选项 A" }, { id: "opt-b", label: "选项 B" }],
    actions: mode === "text"
      ? [{ id: "submit", label: "提交回答", kind: "primary", submitsSelections: true }]
      : [{ id: "confirm", label: "确认并提交", kind: "primary", submitsSelections: true }],
    state: "awaiting",
    submission: null,
    resolved: null,
    createdAt: NOW,
    expiresAt: NOW + 600_000,
    ...over,
  } as any;
}

function pressables(renderer: any, role?: string) {
  return renderer.root.findAll((n: any) => n.type === "Pressable" && (role === undefined || n.props.accessibilityRole === role));
}
function buttonByLabel(renderer: any, label: string) {
  return pressables(renderer, "button").filter((n: any) => n.props.accessibilityLabel === label);
}
function noteInput(renderer: any) {
  return renderer.root.findAll((n: any) => n.type === "TextInput" && n.props.accessibilityLabel === "补充说明");
}
async function click(node: any) {
  await act(async () => {
    node.props.onPress();
    await new Promise<void>(resolve => setImmediate(resolve));
    await flush();
  });
}
async function type(node: any, value: string) {
  await act(async () => {
    node.props.onChangeText(value);
    await flush();
  });
}

for (const mode of ["single", "multi"] as const) {
  test(`R242 单卡 ${mode}：零勾选 + 非空补充说明放行提交并携带 selectedIds:[] 与 note；双空/纯空白仍禁用、提示含「或填写补充说明」`, async () => {
    const view = surfaceView(mode);
    harness.rpcImpls[choicesRpc.name] = async () => ({ card: { ...view, state: "submitted" } });
    const renderer = await renderStructure(h(ChoiceCardSurface, {
      agentId: "agent-a", hostId: "h", view, interactive: true, testID: `r242-${mode}-card`, theme, layout: wide,
    }));
    try {
      const expectedHint = mode === "single" ? "请选择一个选项或填写补充说明后再提交" : "请至少勾选一项或填写补充说明后再提交";
      const confirm = () => buttonByLabel(renderer, "确认并提交")[0]!;
      expect(noteInput(renderer), "allowNote=true 必须渲染补充说明输入").toHaveLength(1);
      expect(confirm().props.disabled, "双空初始必须禁用").toBe(true);
      expect(confirm().props.accessibilityHint, "禁用提示必须准确反映可填写补充说明").toBe(expectedHint);

      await type(noteInput(renderer)[0], "   \n\t ");
      expect(confirm().props.disabled, "仅空白补充说明等同未填写，仍禁用").toBe(true);
      expect(confirm().props.accessibilityHint).toBe(expectedHint);

      await type(noteInput(renderer)[0], "  只写补充说明也能提交  ");
      expect(confirm().props.disabled, "allowNote!==false 且 note trim 非空：零勾选可直接提交").toBe(false);
      expect(confirm().props.accessibilityHint, "已可提交时不再输出禁用提示").toBeUndefined();
      const style = flatStyle(confirm().props.style({ pressed: false }));
      expect(style.opacity, "可用主按钮不灰").toBe(1);
      expect(harness.rpcCalls).toHaveLength(0);

      await click(confirm());
      expect(harness.rpcCalls).toHaveLength(1);
      expect(harness.rpcCalls[0]!.name).toBe(choicesRpc.name);
      expect(harness.rpcCalls[0]!.input).toEqual({
        agentId: "agent-a", action: "submit", cardId: `r242-${mode}`, actionId: "confirm",
        selectedIds: [], note: "只写补充说明也能提交",
      });

      // 清空后再次回到双空禁用。
      await type(noteInput(renderer)[0], "");
      expect(confirm().props.disabled).toBe(true);
      expect(confirm().props.accessibilityHint).toBe(expectedHint);
    } finally {
      await unmountStructure(renderer);
    }
  });
}

test("R242 单卡 allowNote=false：不渲染补充说明入口，零勾选仍禁用并保持原提示，绝不出现「或填写补充说明」", async () => {
  for (const mode of ["single", "multi"] as const) {
    const view = surfaceView(mode, { allowNote: false, cardId: `r242-disabled-${mode}` });
    const renderer = await renderStructure(h(ChoiceCardSurface, {
      agentId: "agent-a", hostId: "h", view, interactive: true, testID: `r242-disabled-${mode}-card`, theme, layout: wide,
    }));
    try {
      const confirm = buttonByLabel(renderer, "确认并提交")[0]!;
      expect(confirm.props.disabled).toBe(true);
      const oldHint = mode === "single" ? "请选择一个选项后再提交" : "请至少勾选一项后再提交";
      expect(confirm.props.accessibilityHint).toBe(oldHint);
      expect(confirm.props.accessibilityHint).not.toContain("填写补充说明");
      expect(noteInput(renderer), "allowNote=false 不提供备注输入").toHaveLength(0);
      expect(textOf(renderer.toJSON())).not.toContain("补充说明（可选）");
    } finally {
      await unmountStructure(renderer);
    }
  }
});

test("R242 单选交互保留：defaultChecked:true 可再次点击取消勾选；取消后凭非空补充说明仍可提交且 selectedIds:[]", async () => {
  const view = surfaceView("single", {
    cardId: "r242-single-default", allowNote: true,
    items: [{ id: "done", label: "我已完成，请继续", defaultChecked: true }],
  });
  harness.rpcImpls[choicesRpc.name] = async () => ({ card: { ...view, state: "submitted" } });
  const renderer = await renderStructure(h(ChoiceCardSurface, {
    agentId: "agent-a", hostId: "h", view, interactive: true, testID: "r242-single-default-card", theme, layout: wide,
  }));
  try {
    const confirm = () => buttonByLabel(renderer, "确认并提交")[0]!;
    const radio = () => pressables(renderer, "radio")[0]!;
    expect(radio().props.accessibilityState).toEqual({ selected: true, checked: true });
    expect(confirm().props.disabled, "默认勾选可直接提交").toBe(false);

    await click(radio());
    expect(radio().props.accessibilityState).toEqual({ selected: false, checked: false });
    expect(confirm().props.disabled, "取消到零勾选且无补充说明 → 禁用").toBe(true);
    expect(confirm().props.accessibilityHint).toBe("请选择一个选项或填写补充说明后再提交");

    await click(radio());
    expect(radio().props.accessibilityState).toEqual({ selected: true, checked: true });
    expect(confirm().props.disabled).toBe(false);

    await click(radio());
    expect(radio().props.accessibilityState).toEqual({ selected: false, checked: false });
    await type(noteInput(renderer)[0], "不选任何选项，按我的说明处理");
    expect(confirm().props.disabled).toBe(false);
    await click(confirm());
    expect(harness.rpcCalls[0]!.input).toEqual({
      agentId: "agent-a", action: "submit", cardId: "r242-single-default", actionId: "confirm",
      selectedIds: [], note: "不选任何选项，按我的说明处理",
    });
  } finally {
    await unmountStructure(renderer);
  }
});

test("R242 text 模式语义不变：空回答仍禁用并保留原提示；填写回答后提交 selectedIds:[] + note，仍不走零勾选备注分支", async () => {
  const view = surfaceView("text", { cardId: "r242-text", allowNote: true });
  harness.rpcImpls[choicesRpc.name] = async () => ({ card: { ...view, state: "submitted" } });
  const renderer = await renderStructure(h(ChoiceCardSurface, {
    agentId: "agent-a", hostId: "h", view, interactive: true, testID: "r242-text-card", theme, layout: wide,
  }));
  try {
    const submit = () => buttonByLabel(renderer, "提交回答")[0]!;
    const input = () => renderer.root.findAll((n: any) => n.type === "TextInput" && n.props.accessibilityLabel === "回答内容")[0]!;
    expect(submit().props.disabled).toBe(true);
    expect(submit().props.accessibilityHint).toBe("请输入回答或选择推荐答案后再提交");
    await type(input(), "纯文字回答");
    expect(submit().props.disabled).toBe(false);
    await click(submit());
    expect(harness.rpcCalls[0]!.input).toEqual({
      agentId: "agent-a", action: "submit", cardId: "r242-text", actionId: "submit",
      selectedIds: [], note: "纯文字回答",
    });
  } finally {
    await unmountStructure(renderer);
  }
});

test("R242 守卫 deriveQaSendDisabledReason：allowNote!==false 的 single/multi 提示含「或填写补充说明」，allowNote=false 保留旧提示，text 与非零填充不变", () => {
  const base = {
    sendDisabled: true, busy: null as null, filledPendingCount: 0,
    hasText: false, hasImages: false, hasAnnotations: false,
  };
  expect(deriveQaSendDisabledReason({ ...base, pendingCards: [{ mode: "single", allowNote: true }] }))
    .toBe("请选择一个选项或填写补充说明后再提交");
  expect(deriveQaSendDisabledReason({ ...base, pendingCards: [{ mode: "multi", allowNote: true }] }))
    .toBe("请至少勾选一项或填写补充说明后再提交");
  expect(deriveQaSendDisabledReason({ ...base, pendingCards: [{ mode: "single", allowNote: false }] }))
    .toBe("请选择一个选项后再提交");
  expect(deriveQaSendDisabledReason({ ...base, pendingCards: [{ mode: "multi", allowNote: false }] }))
    .toBe("请至少勾选一项后再提交");
  expect(deriveQaSendDisabledReason({ ...base, pendingCards: [{ mode: "multi", allowNote: true }, { mode: "multi", allowNote: false }] }))
    .toBe("请至少勾选一项或填写补充说明后再提交");
  expect(deriveQaSendDisabledReason({ ...base, pendingCards: [{ mode: "text", allowNote: true }] }))
    .toBe("请输入回答或选择推荐答案后再提交");
  // 已有可提交内容（filledPendingCount>0，例如零勾选+非空 note 的卡已 filled）或底栏有文本/图片/批注 → 非禁用无原因。
  expect(deriveQaSendDisabledReason({ ...base, sendDisabled: false, filledPendingCount: 1, pendingCards: [{ mode: "single", allowNote: true }] })).toBeUndefined();
  expect(deriveQaSendDisabledReason({ ...base, sendDisabled: false, hasText: true, pendingCards: [{ mode: "multi", allowNote: true }] })).toBeUndefined();
  expect(deriveQaSendDisabledReason({ ...base, busy: "send", pendingCards: [{ mode: "multi", allowNote: true }] })).toBeUndefined();
});

function focusTopic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title: `事项 ${seq}`, createdAt: NOW - 5000 + seq, updatedAt: NOW - 1000 + seq,
    settledAt: null, revision: 2, unreadAssistant: true, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`],
    lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over,
  };
}
function focusQaDoc(topics: QaTopic[]): QaDoc {
  const T = Math.max(NOW + 10, ...topics.map(t => t.updatedAt));
  const doc: QaDoc = {
    version: 1, agentId: "a1", revision: 4, nextSeq: Math.max(0, ...topics.map(t => t.seq)), archivedAt: null,
    updatedAt: T, review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: Object.fromEntries(topics.map(t => [t.topicId, t])),
  };
  doc.review = deriveReview(doc, T, 1);
  return doc;
}
function focusChoicesDoc(cards: StoredChoiceCard[]): ChoicesDoc {
  return {
    version: 1, agentId: "a1", nextSeq: cards.length + 1, archivedAt: null, updatedAt: NOW,
    cards: Object.fromEntries(cards.map(card => [card.cardId, card])),
  };
}

for (const mode of ["single", "multi"] as const) {
  test(`R242 问答专注页 ${mode}：零勾选仅填补充说明底栏发送放行并提交 submit_batch(selectedIds:[], note)；双空仍禁用且无障碍原因含备注提示`, async () => {
    // qaCardIdSchema 仅接受 c-<正整数>；两种模式各自独立渲染，统一使用 c-1。
    const cardId = "c-1";
    const card: StoredChoiceCard = {
      cardId, inputKey: `k-r242-${mode}`, title: `专注页 ${mode} 备注提交`, hint: "请确认", mode, allowNote: true,
      groups: [], items: [{ id: "opt-a", label: "选项 A" }, { id: "opt-b", label: "选项 B" }],
      actions: [{ id: "confirm", label: "确认并提交", kind: "primary", submitsSelections: true }],
      createdAt: NOW - 1000, expiresAt: NOW + 600_000, submission: null, resolved: null,
    };
    const t1 = focusTopic(1, {
      title: "专注页备注提交",
      awaiting: { cardIds: [cardId], expiresAt: NOW + 600_000 },
      cardBindings: [{ cardId, callId: `call-${cardId}`, turnId: "t-1", attachedAt: NOW }],
    });
    harness.clientState.agents = [{
      id: "a1", workspaceId: "w1", title: "会话", status: "idle",
      metadata: { [QA_TOPICS_METADATA_KEY]: focusQaDoc([t1]), [CHOICES_METADATA_KEY]: focusChoicesDoc([card]) },
    }] as any;
    const batchCalls: any[] = [];
    harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
      if (input.action === "get_topic") {
        return {
          ok: true, topicMeta: t1, nextCursor: null, source: "archive", contextComplete: true,
          rounds: [{ turnId: "t-1", blocks: [{ kind: "text", role: "assistant", text: "请选择或补充说明" }] }],
        };
      }
      if (input.action === "submit_batch") {
        batchCalls.push(structuredClone(input));
        return { ok: true, action: "submit_batch", delivery: "queued", messageId: "m-r242", remainingActionable: 0, topicRevision: 3 };
      }
      return { ok: true };
    };

    const renderer = await renderStructure(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
    } as any));
    try {
      await act(async () => { await flush(30); });
      const expectedHint = mode === "single" ? "请选择一个选项或填写补充说明后再提交" : "请至少勾选一项或填写补充说明后再提交";
      const send = () => byTestID(renderer.root, "qa-followup-send").find((n: any) => typeof n.props.onPress === "function")!;
      const inputs = () => renderer.root.findAll((n: any) => n.type === "TextInput" && n.props.accessibilityLabel === "补充说明");
      expect(send().props.disabled, "双空（未选且无补充说明）底栏发送必须禁用").toBe(true);
      expect(send().props.accessibilityHint).toBe(expectedHint);

      await type(inputs()[0], "   ");
      expect(send().props.disabled, "纯空白补充说明不解除禁用").toBe(true);
      expect(send().props.accessibilityHint).toBe(expectedHint);

      await type(inputs()[0], "  只在专注页写补充说明  ");
      expect(send().props.disabled, "非空补充说明使草稿 filled=true，底栏发送放行").not.toBe(true);
      expect(send().props.accessibilityHint).toBeUndefined();
      expect(batchCalls).toHaveLength(0);

      await click(send());
      expect(batchCalls).toHaveLength(1);
      const sent = batchCalls[0]!;
      expect(sent.action).toBe("submit_batch");
      expect(sent.cards).toEqual([{ cardId, actionId: "confirm", selectedIds: [], note: "只在专注页写补充说明" }]);
      expect(sent.cards[0].selectedIds).toEqual([]);
      expect(sent.cards[0].note).toBe("只在专注页写补充说明");
    } finally {
      await unmountStructure(renderer);
    }
  });
}
