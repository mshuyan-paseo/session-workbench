import { act } from "react-test-renderer";
import { createElement as h, Fragment } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { registerChoiceTimeline } from "../../client/choices/timeline";
import { QaInboxPill } from "../../client/qa/qa-inbox";
import { CHOICES_METADATA_KEY, choiceInputKey, choiceCardPayloadSchema } from "../../shared/choices";
import {
  QA_STAGED_METADATA_KEY,
  QA_TOPICS_METADATA_KEY,
  deriveReview,
} from "../../shared/qa-contract";

/**
 * R191 结构红→绿：主聊天 ChoiceCard 与底部「问答」胶囊必须同读公开 session-workbench-qa。
 * staged 阶段胶囊隐藏，ChoiceCard 也只能显示不可点击等待提示；一次原子提交后两者同一帧出现。
 * 纯 legacy choices 卡片（无 v3 staged 草稿）绝不能被误隐藏。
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
const host = { id: "host-x", label: "Host X" } as any;
const NOW = Date.now();
const CALL_ID = "call-r191";
const CARD_ID = "c-1";
const TURN_ID = "turn-r191";

const input = {
  title: "请确认今晚发布窗口",
  hint: "只留在问答面板的长提示",
  mode: "multi",
  allowNote: true,
  groups: [],
  items: [
    { id: "opt-a", label: "今晚 22:00 灰度" },
    { id: "opt-b", label: "明早 10:00 全量" },
    { id: "opt-c", label: "延后到下周一" },
    { id: "opt-d", label: "只在白天发布" },
  ],
  actions: [{ id: "confirm", label: "确认并提交", kind: "primary", submitsSelections: true }],
} as any;
const inputKey = choiceInputKey(input);

function cardOf(over: Record<string, any> = {}) {
  const clean = choiceCardPayloadSchema.parse(input);
  return {
    cardId: CARD_ID,
    inputKey,
    title: clean.title,
    ...(clean.hint !== undefined ? { hint: clean.hint } : {}),
    mode: clean.mode,
    allowNote: clean.allowNote,
    groups: clean.groups,
    items: clean.items,
    actions: clean.actions,
    createdAt: NOW - 500,
    expiresAt: NOW + 600_000,
    submission: null,
    resolved: null,
    ...over,
  };
}

function choicesDoc(cards: Record<string, any> = {}) {
  return {
    version: 1, agentId: "a1", nextSeq: 2, archivedAt: null, updatedAt: NOW, cards,
  };
}

function stagedDoc(drafts: any[]) {
  return {
    version: 1, agentId: "a1", nextStageSeq: 1, updatedAt: NOW, drafts, marks: [],
  };
}

function stagedDraft() {
  const clean = choiceCardPayloadSchema.parse(input);
  return {
    stageId: "qs-1", cardId: CARD_ID, turnId: TURN_ID, inputKey, createdAt: NOW - 200, input: clean,
  };
}

function publicQaDoc(cardId: string) {
  const T = Date.now();
  const topic: any = {
    topicId: "qa-1", seq: 1, title: "发布窗口确认", createdAt: T - 1000, updatedAt: T,
    settledAt: null, revision: 1, unreadAssistant: false,
    awaiting: { cardIds: [cardId], expiresAt: T + 600_000 },
    turnCount: 1, turnIds: [TURN_ID], lastAssistantTurnId: null,
    cardBindings: [{ cardId, callId: CALL_ID, turnId: TURN_ID, attachedAt: T }],
  };
  const doc: any = {
    version: 1, agentId: "a1", revision: 1, nextSeq: 1, archivedAt: null, updatedAt: T,
    review: { alertRevision: 0, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: { "qa-1": topic },
  };
  doc.review = deriveReview(doc, T, 1);
  return doc;
}

function setAgent(metadata: Record<string, unknown>) {
  harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "running", metadata }] as any;
}

function captureTimeline() {
  const defs: any[] = [];
  const client: any = {
    openScreen: vi.fn(),
    addTimelineRenderer(def: any) { defs.push(def); return () => {}; },
    addTimelineTransformer() { return () => {}; },
  };
  const cleanup = registerChoiceTimeline(client);
  expect(defs.length).toBe(1);
  return { Component: defs[0].Component, cleanup, openScreen: client.openScreen };
}

function byTestID(r: any, testID: string) {
  return r.root.findAll((n: any) => n.props?.testID === testID);
}
function flatStyle(node: any): Record<string, any> {
  const style = typeof node.props.style === "function" ? node.props.style({ pressed: false }) : node.props.style;
  return Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : (style ?? {});
}
function texts(r: any): string[] {
  return r.root.findAll((n: any) => n.type === "Text").map((n: any) => [].concat(n.props.children ?? []).join("")).filter(Boolean);
}
function pressableByLabel(r: any, label: string) {
  return r.root.findAll((n: any) => n.type === "Pressable" && n.props?.accessibilityLabel === label && typeof n.props?.onPress === "function")[0];
}
async function press(node: any) {
  await act(async () => { await node.props.onPress(); });
}

function Pair({ Component, openScreen }: { Component: any; openScreen: any }) {
  return h(Fragment, null,
    h(QaInboxPill, { agentId: "a1", workspaceId: "w1", theme, layout: wide, host, openScreen, openPopover: vi.fn() } as any),
    h(Component, {
      agentId: "a1",
      item: {
        type: "plugin", kind: "session-workbench-choices", version: 1,
        data: { inputKey, input, callId: CALL_ID },
      },
      timestamp: new Date(NOW),
      host, theme, layout: wide,
    } as any),
  );
}

beforeEach(() => {
  resetHarness();
});

test("R191 真红同步：staged 草稿未进公开 QA 时胶囊隐藏且 ChoiceCard 绝无去问答药丸；原子提交后同一帧两者同时出现", async () => {
  const { Component, cleanup, openScreen } = captureTimeline();
  // 服务端真实 stageChoice 写盘形态：qa-staged 持有草稿、choices 只保留 nextSeq 占号；正式 choices 卡与公开 QA 尚未出现。
  // 同时覆盖既有实机中间态（choices 已出现 awaiting 卡但公开 QA 仍未包含该 cardId）。
  setAgent({
    [CHOICES_METADATA_KEY]: choicesDoc({}),
    [QA_STAGED_METADATA_KEY]: stagedDoc([stagedDraft()]),
  });
  const r = await renderStructure(h(Pair, { Component, openScreen }));
  cleanup();

  expect(r.root.findAll((n: any) => n.type === "ComposerPill").length, "staged 阶段底部问答胶囊不显示").toBe(0);
  const cardRoot = byTestID(r, `choice-card-${CALL_ID}`)[0];
  expect(cardRoot).toBeTruthy();
  expect(flatStyle(cardRoot).backgroundColor).toBe(theme.colors.surface1);
  expect(cardRoot.findAll((n: any) => n.type === "Pressable").length, "等待占位不得有任何可点击按钮/强调色药丸").toBe(0);
  const joined = texts(r).join("\n");
  expect(joined).toContain("请确认今晚发布窗口");
  expect(joined).toContain("待本轮回复完成后进入问答");
  expect(joined).not.toContain("去问答处理 →");
  expect(pressableByLabel(r, "去问答处理 →")).toBeUndefined();

  // 既有实机中间态：即使 choices.cards 已存在 awaiting 卡，只要公开 QA 尚未提交该 cardId，仍保持等待占位。
  setAgent({
    [CHOICES_METADATA_KEY]: choicesDoc({ [CARD_ID]: cardOf() }),
    [QA_STAGED_METADATA_KEY]: stagedDoc([stagedDraft()]),
  });
  await act(async () => { r.update(h(Pair, { Component, openScreen })); });
  expect(r.root.findAll((n: any) => n.type === "ComposerPill").length).toBe(0);
  expect(pressableByLabel(r, "去问答处理 →")).toBeUndefined();
  expect(texts(r).join("\n")).not.toContain("待确认 · 多选 4 项");

  // turn.after 原子提交：同一次 metadata 更新里 choices 卡 + 公开 QA + staged 清理齐全。
  setAgent({
    [CHOICES_METADATA_KEY]: choicesDoc({ [CARD_ID]: cardOf() }),
    [QA_TOPICS_METADATA_KEY]: publicQaDoc(CARD_ID),
    [QA_STAGED_METADATA_KEY]: stagedDoc([]),
  });
  await act(async () => { r.update(h(Pair, { Component, openScreen })); });
  const pill = r.root.findAll((n: any) => n.type === "ComposerPill")[0];
  expect(pill, "提交后同一帧底部胶囊亮起").toBeTruthy();
  expect(pill.props.label).toBe("问答 · 1");
  const committedText = texts(r).join("\n");
  expect(committedText).not.toContain("待本轮回复完成后进入问答");
  expect(committedText).toContain("待确认 · 多选 4 项");
  expect(committedText).toContain("去问答处理 →");
  const action = pressableByLabel(r, "去问答处理 →");
  expect(action).toBeTruthy();
  expect(flatStyle(action).backgroundColor).toBe(theme.colors.accent);
  await press(action);
  expect(openScreen).toHaveBeenCalledWith({ screenId: "session-workbench-qa-focus", params: { agentId: "a1" } });
  await unmountStructure(r);
});

test("R191 向下兼容：无 qa-staged 草稿的 legacy choices awaiting 卡片与胶囊照常同时可用", async () => {
  const { Component, cleanup, openScreen } = captureTimeline();
  setAgent({ [CHOICES_METADATA_KEY]: choicesDoc({ [CARD_ID]: cardOf() }) });
  const r = await renderStructure(h(Pair, { Component, openScreen }));
  cleanup();

  const pill = r.root.findAll((n: any) => n.type === "ComposerPill")[0];
  expect(pill, "legacy 待确认卡仍点亮胶囊").toBeTruthy();
  expect(pill.props.label).toBe("问答 · 1");
  const joined = texts(r).join("\n");
  expect(joined).not.toContain("待本轮回复完成后进入问答");
  expect(joined).toContain("待确认 · 多选 4 项");
  expect(pressableByLabel(r, "去问答处理 →")).toBeTruthy();
  await unmountStructure(r);
});

test("R191 F-01 v3+legacy 混合态：公开 QA 有纯问答未读 + 存量 legacy awaiting 卡时，胶囊计 2 且时间线 ChoiceCard 照常可点", async () => {
  const { Component, cleanup, openScreen } = captureTimeline();
  const legacySingleInput = {
    title: "旧版待确认单选卡",
    hint: "旧数据兼容",
    mode: "single" as const,
    allowNote: false,
    groups: [],
    items: [
      { id: "fast", label: "快速发布", defaultChecked: true },
      { id: "safe", label: "稳妥发布" },
    ],
    actions: [{ id: "confirm", label: "确认", kind: "primary" as const, submitsSelections: true }],
  };
  const legacyCardId = "c-9";
  const legacyCallId = "call-legacy-c9";
  const legacyInputKey = choiceInputKey(legacySingleInput as any);
  const legacyCard = {
    cardId: legacyCardId,
    inputKey: legacyInputKey,
    ...legacySingleInput,
    createdAt: NOW - 5000,
    expiresAt: NOW + 600_000,
    submission: null,
    resolved: null,
  };
  const T = NOW + 10;
  const v3UnreadDoc: any = {
    version: 1, agentId: "a1", revision: 2, nextSeq: 1, archivedAt: null, updatedAt: T,
    review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: {
      "qa-1": {
        topicId: "qa-1", seq: 1, title: "v3 纯问答未读", createdAt: NOW - 1000, updatedAt: T,
        settledAt: null, revision: 1, unreadAssistant: true, awaiting: null,
        turnCount: 1, turnIds: ["turn-1"], lastAssistantTurnId: "turn-1", cardBindings: [],
      },
    },
  };
  v3UnreadDoc.review = deriveReview(v3UnreadDoc, T, 1);

  setAgent({
    [QA_TOPICS_METADATA_KEY]: v3UnreadDoc,
    [CHOICES_METADATA_KEY]: choicesDoc({ [legacyCardId]: legacyCard }),
  });

  const MixedPair = () => h(
    Fragment,
    null,
    h(QaInboxPill, { agentId: "a1", workspaceId: "w1", theme, layout: wide, host, openScreen, openPopover: vi.fn() } as any),
    h(Component, {
      agentId: "a1",
      item: { id: "tl-legacy-9", data: { callId: legacyCallId, inputKey: legacyInputKey, input: legacySingleInput } },
      timestamp: new Date(NOW),
      host, theme, layout: wide,
    } as any),
  );

  const r = await renderStructure(h(MixedPair));
  cleanup();

  const pill = r.root.findAll((n: any) => n.type === "ComposerPill")[0];
  expect(pill, "混合会话胶囊必须显示 2（qa-1 未读 + legacy c-9 待确认）").toBeTruthy();
  expect(pill.props.label).toBe("问答 · 2");
  const joined = texts(r).join("\n");
  expect(joined, "未接管的 legacy awaiting 卡绝不可被永久降级为待本轮回复完成占位").not.toContain("待本轮回复完成后进入问答");
  expect(joined).toContain("旧版待确认单选卡");
  expect(joined).toContain("去问答处理 →");
  const action = pressableByLabel(r, "去问答处理 →");
  expect(action, "时间线 legacy 卡片必须可点击").toBeTruthy();
  await press(action);
  expect(openScreen).toHaveBeenCalledWith({ screenId: "session-workbench-qa-focus", params: { agentId: "a1" } });
  await unmountStructure(r);
});
