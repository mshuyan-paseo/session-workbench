import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { Keyboard, Platform } from "react-native";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { QaFocusScreen } from "../../client/qa/qa-focus";
import { QaInboxPill } from "../../client/qa/qa-inbox";
import { QA_CONTROL_RPC_NAME, QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, deriveReview, projectQaStateDoc, serializeQaPublicDoc, type QaDoc, type QaTopic } from "../../shared/qa-contract";
import { CHOICES_METADATA_KEY, CHOICES_RPC_NAME, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices";
import { deriveUnifiedQaInbox } from "../../client/qa/qa-model";
import { clearChoiceDraftsForAgent, getChoiceDraft } from "../../client/choices/draft-store";

/**
 * R174 r3 audit structure contracts (red→green):
 *  - B9 ghost unread: frontend snapshot must use the SAME hasPendingCard || per-entry unread predicate as the
 *    server capsule; an earlier still-unread entry stays visible even when an old scalar cursor is ahead.
 *  - B回2 mixed v3 + legacy: uncovered legacy pending choice cards render in the SAME curated stream and are
 *    submitted through the ONE bottom 发送 with the legacy choices RPC (no hidden pending card).
 */

const theme = {
  colors: {
    surface0: "#000", surface1: "#111", surface2: "#222", foreground: "#fff", foregroundMuted: "#aaa",
    accent: "#0af", accentForeground: "#000", border: "#444", statusSuccess: "#0c0", statusWarning: "#fc0", statusDanger: "#f00",
  },
  fontSize: { base: 14, sm: 12, lg: 16, xl: 20, content: 15, code: 13, "2xl": 24, "3xl": 28, "4xl": 32 },
} as any;
const wide = { compact: false, platform: "web" } as any;
const host = { id: "host-x", label: "Host X" } as any;
const NOW = Date.now();

beforeEach(() => { resetHarness(); clearChoiceDraftsForAgent("host-x", "a1"); });

function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title: `事项 ${seq}`, createdAt: NOW - 5000 + seq, updatedAt: NOW - 1000 + seq,
    settledAt: null, revision: 1, unreadAssistant: true, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`],
    lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over,
  };
}
function qaDoc(topics: QaTopic[], over: Partial<QaDoc> = {}): QaDoc {
  const T = NOW + 10;
  const doc: QaDoc = {
    version: 1, agentId: "a1", revision: 3, nextSeq: Math.max(0, ...topics.map(t => t.seq)), archivedAt: null,
    updatedAt: T, review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: Object.fromEntries(topics.map(t => [t.topicId, t])), ...over,
  };
  doc.review = deriveReview(doc, T, 1);
  return doc;
}
function legacyCard(id: string): StoredChoiceCard {
  return {
    cardId: id, inputKey: `legacy-${id}`, title: "旧版待确认：请选择发布方式", hint: "旧数据兼容", mode: "single", allowNote: false,
    groups: [], items: [{ id: "fast", label: "快速发布", defaultChecked: true }, { id: "safe", label: "稳妥发布" }],
    actions: [{ id: "ok", label: "确认", kind: "primary", submitsSelections: true }],
    createdAt: NOW - 2000, expiresAt: NOW + 600_000, submission: null, resolved: null,
  } as StoredChoiceCard;
}
function choicesDoc(cards: StoredChoiceCard[]): ChoicesDoc {
  return { version: 1, agentId: "a1", nextSeq: cards.length + 10, archivedAt: null, updatedAt: NOW, cards: Object.fromEntries(cards.map(c => [c.cardId, c])) };
}
function setAgent(metadata: Record<string, unknown>) {
  harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata }] as any;
}
function persistedMetadata(doc: QaDoc, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    [QA_TOPICS_METADATA_KEY]: serializeQaPublicDoc(doc),
    [QA_STATE_METADATA_KEY]: projectQaStateDoc("a1", doc, null, doc.updatedAt),
    ...extra,
  };
}
const textOf = (node: any): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node.children ?? []).map(textOf).join("");
};
const allText = (renderer: any) => textOf(renderer.toJSON());
const byTestID = (root: any, testID: string) => root.findAll((n: any) => n.props?.testID === testID);
const flush = async (rounds = 14) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); };

function roundsFor(topics: QaTopic[]) {
  return Object.fromEntries(topics.map(t => [t.topicId, [{
    turnId: `t-${t.topicId}`,
    blocks: [{ kind: "text", role: "user", text: `USER:${t.topicId}` }, { kind: "text", role: "assistant", text: `ROUNDS-AI:${t.topicId}` }],
  }]]));
}

test("R174-r3 B9 幽灵未读根治：服务端 review 仍计 1 条时前端快照/胶囊必须用同一逐条未读谓词显示更早未读，绝不因 readUpToSeq 超前而藏掉", async () => {
  const earlier = topic(1, { title: "更早仍未读", unreadAssistant: true, entrySeq: 1, revision: 2, updatedAt: NOW - 500 });
  const laterRead = topic(2, { title: "较后已点已读", unreadAssistant: false, settledAt: NOW - 200, entrySeq: 2, revision: 2, updatedAt: NOW - 200 });
  const doc = qaDoc([earlier, laterRead], { readUpToSeq: 2 });
  // Server review and capsule still see the genuinely unread earlier entry.
  expect(doc.review.unreadCount).toBe(1);
  expect(doc.review.actionableCount).toBe(1);
  expect(doc.review.items.map(i => i.topicId)).toEqual(["qa-1"]);
  const metadata = persistedMetadata(doc);
  setAgent(metadata);
  const inbox = deriveUnifiedQaInbox(metadata as any, "a1", doc, NOW);
  expect(inbox.active.map(e => e.id)).toEqual(["qa-1"]);
  const pill = await renderStructure(h(QaInboxPill, { agentId: "a1", workspaceId: "w1", theme, layout: wide, host, openScreen: vi.fn(), openPopover: vi.fn() } as any));
  const pillNode = pill.root.findAll((n: any) => n.type === "ComposerPill")[0]!;
  expect(pillNode.props.label).toBe("问答 · 1");
  await unmountStructure(pill);
  const rounds = roundsFor([earlier, laterRead]);
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") return { ok: true, topicMeta: doc.topics[input.topicId], rounds: rounds[input.topicId] ?? [], nextCursor: null, source: "archive", contextComplete: true };
    return { ok: true };
  };
  const r = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
    navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  await act(async () => { await flush(); });
  const text = allText(r);
  expect(r.root.findAll((n: any) => n.props?.testID === "qa-focus-empty")).toHaveLength(0);
  expect(text).toContain("ROUNDS-AI:qa-1");
  expect(text).not.toContain("ROUNDS-AI:qa-2");
  expect(byTestID(r.root, "qa-mark-read").length).toBeGreaterThan(0);
  assertCleanStructure(r.toJSON());
  await unmountStructure(r);
});

test("R174-r3 B回2 v3 与 legacy 混合：未接管的 legacy 活跃待确认卡纳入同一精选流并可由唯一底栏发送提交，胶囊计数 2 与流内可见待办 1:1", async () => {
  const v3Unread = topic(1, { title: "v3 纯问答未读", unreadAssistant: true, entrySeq: 1 });
  const doc = qaDoc([v3Unread], { readUpToSeq: 0 });
  const legacy = legacyCard("c-9");
  const metadata = persistedMetadata(doc, { [CHOICES_METADATA_KEY]: choicesDoc([legacy]) });
  setAgent(metadata);
  const inbox = deriveUnifiedQaInbox(metadata as any, "a1", doc, NOW);
  expect(inbox.active.map(e => e.id).sort()).toEqual(["legacy-choice-c-9", "qa-1"]);
  expect(doc.review.unreadCount).toBe(1);
  const pill = await renderStructure(h(QaInboxPill, { agentId: "a1", workspaceId: "w1", theme, layout: wide, host, openScreen: vi.fn(), openPopover: vi.fn() } as any));
  expect(pill.root.findAll((n: any) => n.type === "ComposerPill")[0]!.props.label).toBe("问答 · 2");
  await unmountStructure(pill);
  const rounds = roundsFor([v3Unread]);
  const legacyCalls: any[] = [];
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") return { ok: true, topicMeta: doc.topics[input.topicId], rounds: rounds[input.topicId] ?? [], nextCursor: null, source: "archive", contextComplete: true };
    if (input.action === "submit_batch") throw new Error("legacy-only send must not call v3 submit_batch");
    return { ok: true };
  };
  harness.rpcImpls[CHOICES_RPC_NAME] = async (input: any) => {
    legacyCalls.push(structuredClone(input));
    return { card: { ...legacy, state: "submitted" } };
  };
  const r = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
    navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  await act(async () => { await flush(); });
  const text = allText(r);
  expect(text).toContain("ROUNDS-AI:qa-1");
  expect(text).toContain("旧版待确认：请选择发布方式");
  expect(byTestID(r.root, "qa-focus-choices-c-9").length).toBeGreaterThan(0);
  const send = () => byTestID(r.root, "qa-followup-send").find((n: any) => typeof n.props.onPress === "function")!;
  // Legacy card has a defaultChecked single item -> counts as filled for the unified bottom send.
  expect(send().props.disabled).not.toBe(true);
  await act(async () => { await send().props.onPress(); await flush(24); });
  expect(legacyCalls).toHaveLength(1);
  expect(legacyCalls[0]).toMatchObject({ agentId: "a1", action: "submit", cardId: "c-9", actionId: "ok", selectedIds: ["fast"] });
  expect(getChoiceDraft("host-x:a1:c-9")).toBeUndefined();
  expect(allText(r)).toContain("已提交");
  assertCleanStructure(r.toJSON());
  await unmountStructure(r);
});

test("R184-s legacy fallback 同样彻底移除待处理悬浮定位条：仅 legacy choices 会话仍显示待确认卡，但零定位节点/旧文案且保留完整卡片", async () => {
  const legacy = legacyCard("c-9");
  setAgent({ [CHOICES_METADATA_KEY]: choicesDoc([legacy]) });
  const r = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
    navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  await act(async () => { await flush(); });
  const text = allText(r);
  expect(text).toContain("旧版待确认：请选择发布方式");
  expect(byTestID(r.root, "qa-focus-choices-c-9").length).toBeGreaterThan(0);
  expect(byTestID(r.root, "qa-pending-locator")).toHaveLength(0);
  expect(text).not.toMatch(/待处理\s*\d+\s*项\s*·\s*下一项\s*↓/);
  assertCleanStructure(r.toJSON());
  await unmountStructure(r);
});

test("V0813-NATIVE-KB-LEGACY-1 历史/卡片专注页（QaFocusScreen legacy-only，R193 新原生契约）：键盘交宿主抽屉，根 paddingBottom 恒 0；底栏为抽屉入口 Pressable（onPress、无 onChangeText）；无 KeyboardAvoidingView", async () => {
  const previousPlatform = Platform.OS;
  Platform.OS = "ios";
  const legacy = legacyCard("c-9");
  setAgent({ [CHOICES_METADATA_KEY]: choicesDoc([legacy]) });
  const r = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: { compact: true, platform: "ios" }, host,
    navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  try {
    await act(async () => { await flush(); });
    expect(byTestID(r.root, "qa-focus-choices-c-9").length).toBeGreaterThan(0);
    const root = byTestID(r.root, "qa-focus-screen").find((n: any) => typeof n.type === "string")!;
    const padding = () => {
      const style = typeof root.props.style === "function" ? root.props.style({}) : root.props.style;
      return Number((Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : (style ?? {})).paddingBottom ?? 0);
    };
    expect(padding()).toBe(0);
    expect(r.root.findAll((n: any) => n.type === "KeyboardAvoidingView" || n.props?.testID === "qa-focus-keyboard-avoider")).toHaveLength(0);
    // 底栏为抽屉入口 Pressable（onPress、无 onChangeText）。
    const entry = byTestID(r.root, "qa-followup-input").find((n: any) => typeof n.type === "string")!;
    expect(entry, "legacy 底栏入口节点保留原 testID").toBeTruthy();
    expect(typeof entry.props.onPress, "原生 legacy 底栏同样成为入口").toBe("function");
    expect(entry.props.onChangeText).toBeUndefined();
    // 原生键盘事件到达根仍恒 0（宿主抽屉负责避让，插件不再订阅公开 RN Keyboard）。
    await act(async () => { (Keyboard as any).emit("keyboardWillShow", { endCoordinates: { height: 300, screenY: 500 } }); });
    expect(padding(), "legacy 原生键盘交宿主，根 paddingBottom 恒 0").toBe(0);
    await act(async () => { (Keyboard as any).emit("keyboardDidShow", { endCoordinates: { height: 300, screenY: 500 } }); });
    expect(padding()).toBe(0);
    await act(async () => { (Keyboard as any).emit("keyboardWillChangeFrame", { endCoordinates: { height: 350, screenY: 450 } }); });
    expect(padding()).toBe(0);
    await act(async () => { (Keyboard as any).emit("keyboardWillHide", { endCoordinates: { height: 0, screenY: 800 } }); });
    expect(padding()).toBe(0);
    // 入口点按打开 SDK Modal 抽屉，抽屉内出现 TextInput。
    await act(async () => { entry.props.onPress(); await flush(); });
    expect(byTestID(r.root, "qa-followup-sheet-input").length, "点按入口后抽屉内出现 TextInput").toBeGreaterThan(0);
    expect(r.root.findAll((n: any) => n.type === "Modal").length, "抽屉必须是 SDK Modal").toBeGreaterThan(0);
  } finally {
    Platform.OS = previousPlatform;
    await unmountStructure(r);
  }
});
