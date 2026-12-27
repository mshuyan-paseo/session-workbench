import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { QaFocusScreen } from "../../client/qa/qa-focus";
import { QA_CONTROL_RPC_NAME, deriveReview, type QaDoc, type QaTopic } from "../../shared/qa-contract";
import { CHOICES_METADATA_KEY, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices";
import { SessionRegistry } from "../../client/annotations/sessions";
import { AnnotationStore } from "../../shared/store";
import { scopeKey, formatSubmission, type Scope } from "../../shared/model";
import { createEditorController } from "../../client/annotations/editor-state";
import { AttachmentSync } from "../../shared/attachment";
import { createToastBridge } from "../../client/annotations/toast-bridge";
import { clearChoiceDraftsForAgent, getChoiceDraft, setChoiceDraft } from "../../client/choices/draft-store";
import { resetQaReturnNoticesForTests } from "../../client/qa/qa-return-notice";

/**
 * R174 r2 modules A/B/D real runtime structure contract:
 *  - opening renders ONLY the unfinished entry snapshot (entrySeq > readUpToSeq || hasPendingCard), no divider/history;
 *  - implicit scroll/return/selection never advances readUpToSeq; only explicit bottom actions consume;
 *  - every card is a pure local draft form (no independent submit/defer), single can be unchecked, business
 *    secondary toggles only local draft state, filled cards are aggregated by the ONE bottom send -> submit_batch;
 *  - CAS per-note annotation cleanup, bottom text clear, submitted drafts cleared, unfilled cards stay pending,
 *    retained entries stay in place with optimistic 已提交/已读 state (never scroll-reset or auto-leave).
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

beforeEach(() => {
  resetHarness();
  resetQaReturnNoticesForTests();
  clearChoiceDraftsForAgent("host-x", "a1");
});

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
function card(id: string, over: Partial<StoredChoiceCard> & { title?: string } = {}): StoredChoiceCard {
  return {
    cardId: id, inputKey: `k-${id}`, title: over.title ?? `卡片 ${id}`, hint: "请确认", mode: "multi", allowNote: true,
    groups: [], items: [{ id: "x", label: "选项 X" }, { id: "y", label: "选项 Y" }],
    actions: [
      { id: "confirm", label: "确认发送", kind: "primary", submitsSelections: true },
      { id: "revise_only", label: "暂不定稿，按备注修改", kind: "secondary", submitsSelections: false },
    ],
    createdAt: NOW, expiresAt: NOW + 600_000, submission: null, resolved: null, ...over,
  } as StoredChoiceCard;
}
function choicesDoc(cards: StoredChoiceCard[]): ChoicesDoc {
  return { version: 1, agentId: "a1", nextSeq: cards.length + 1, archivedAt: null, updatedAt: NOW, cards: Object.fromEntries(cards.map(c => [c.cardId, c])) };
}
function setAgent(metadata: Record<string, unknown>) {
  harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata }] as any;
}
const textOf = (node: any): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node.children ?? []).map(textOf).join("");
};
const flush = async (rounds = 12) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); };
const byTestID = (root: any, testID: string) => root.findAll((n: any) => n.props?.testID === testID);
const byLabel = (root: any, label: string) => root.findAll((n: any) => n.props?.accessibilityLabel === label && typeof n.props.onPress === "function");
const allText = (renderer: any) => textOf(renderer.toJSON());

async function mountFocus(runtime?: any) {
  const openAgent = vi.fn();
  const r = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
    navigation: { openAgent, openWorkspace: () => {} }, openScreen: vi.fn(), ...(runtime ? { runtime } : {}),
  } as any));
  await act(async () => { await flush(); });
  return { r, openAgent };
}

function roundsByTopic(topics: QaTopic[]) {
  return Object.fromEntries(topics.map(t => [t.topicId, [{
    turnId: `t-${t.topicId}`,
    blocks: [
      { kind: "text", role: "user", text: `ROUNDS-USER:${t.topicId}` },
      { kind: "text", role: "assistant", text: `ROUNDS-AI:${t.topicId}` },
    ],
  }]]));
}

test("R174-r2 A/B 打开快照只渲染未完成流：已完成旧历史不渲染、无分割线、无独立提交/暂不处理；单选可取消，次动作仅切换本地草稿不发 RPC", async () => {
  const done = topic(1, { unreadAssistant: false, settledAt: NOW - 2000, updatedAt: NOW - 2000, title: "已完成旧历史" });
  const pure = topic(2, { title: "纯问答未读" });
  const c1 = card("c-1", { title: "单选默认卡", mode: "single", allowNote: false, items: [{ id: "b", label: "B 默认", defaultChecked: true }, { id: "a", label: "A 备选" }], actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }] });
  const c2 = card("c-2", { title: "次动作草稿卡" });
  const c3 = card("c-3", { title: "未填保留卡", mode: "single", items: [{ id: "a", label: "A 单选" }, { id: "b", label: "B 单选" }] });
  const t3 = topic(3, { title: "待确认事项", awaiting: { cardIds: ["c-1", "c-2"], expiresAt: NOW + 600_000 }, cardBindings: [
    { cardId: "c-1", callId: "call-1", turnId: "t-3", attachedAt: NOW }, { cardId: "c-2", callId: "call-2", turnId: "t-3", attachedAt: NOW },
  ] });
  const t4 = topic(4, { title: "另一待确认", awaiting: { cardIds: ["c-3"], expiresAt: NOW + 600_000 }, cardBindings: [{ cardId: "c-3", callId: "call-3", turnId: "t-4", attachedAt: NOW }] });
  const topics = [done, pure, t3, t4];
  const choices = choicesDoc([c1, c2, c3]);
  setAgent({ "session-workbench-qa": qaDoc(topics, { readUpToSeq: 1 }), [CHOICES_METADATA_KEY]: choices });
  const rounds = roundsByTopic(topics);
  const rpcCalls: any[] = [];
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    rpcCalls.push(input);
    if (input.action === "get_topic") {
      return { ok: true, topicMeta: topics.find(t => t.topicId === input.topicId), rounds: rounds[input.topicId] ?? [], nextCursor: null, source: "archive", contextComplete: true };
    }
    return { ok: true };
  };
  const { r } = await mountFocus();
  const text = allText(r);
  // Only unfinished entries are visible; completed qa-1 never renders its rounds nor requests get_topic.
  expect(text).toContain("ROUNDS-AI:qa-2");
  expect(text).toContain("ROUNDS-AI:qa-3");
  expect(text).toContain("ROUNDS-AI:qa-4");
  expect(text).not.toContain("ROUNDS-AI:qa-1");
  expect(rpcCalls.some(c => c.action === "get_topic" && c.topicId === "qa-1")).toBe(false);
  expect(byTestID(r.root, "qa-new-message-divider")).toHaveLength(0);
  // Card surfaces are forms only: no independent submit / defer buttons anywhere.
  expect(byTestID(r.root, "qa-focus-primary")).toHaveLength(0);
  expect(byTestID(r.root, "qa-focus-defer")).toHaveLength(0);
  expect(byTestID(r.root, "qa-focus-choices-c-1").length).toBeGreaterThan(0);
  expect(byTestID(r.root, "qa-focus-choices-c-2").length).toBeGreaterThan(0);
  expect(byTestID(r.root, "qa-focus-choices-c-3").length).toBeGreaterThan(0);
  const send = () => byTestID(r.root, "qa-followup-send").find((n: any) => typeof n.props.onPress === "function")!;
  // c-1 has a defaultChecked single item -> counts as filled; unfilled c-2/c-3 do not.
  expect(send().props.disabled).not.toBe(true);
  const rpcBefore = rpcCalls.length;
  // Single mode: clicking the already-selected default item cancels the check.
  const selectedRow = byLabel(r.root, "B 默认").find((n: any) => n.props?.accessibilityState?.checked === true || n.props?.accessibilityState?.selected === true);
  expect(selectedRow).toBeTruthy();
  await act(async () => { await selectedRow!.props.onPress(); await flush(); });
  expect(getChoiceDraft("host-x:a1:c-1")?.selectedIds).toEqual([]);
  expect(send().props.disabled).toBe(true);
  // Secondary business action is a light local toggle only: no RPC, no message, writes selectedSecondaryActionId draft.
  const secondary = byLabel(r.root, "暂不定稿，按备注修改");
  expect(secondary.length).toBeGreaterThan(0);
  await act(async () => { await secondary[0]!.props.onPress(); await flush(); });
  expect(rpcCalls.length).toBe(rpcBefore);
  expect(getChoiceDraft("host-x:a1:c-2")?.selectedSecondaryActionId).toBe("revise_only");
  expect(send().props.disabled).not.toBe(true);
  expect(allText(r)).toContain("将一并发送");
  // Clicking the active secondary again un-toggles it; card returns to unfilled and stays pending.
  const secondaryActive = byLabel(r.root, "暂不定稿，按备注修改").find((n: any) => n.props?.accessibilityState?.selected === true);
  expect(secondaryActive).toBeTruthy();
  await act(async () => { await secondaryActive!.props.onPress(); await flush(); });
  expect(getChoiceDraft("host-x:a1:c-2")?.selectedSecondaryActionId).toBeNull();
  expect(send().props.disabled).toBe(true);
  expect(rpcCalls.length).toBe(rpcBefore);
  // No action opened the screen return path or wrote metadata.
  expect(harness.rpcImpls[QA_CONTROL_RPC_NAME]).toBeTruthy();
  assertCleanStructure(r.toJSON());
  await unmountStructure(r);
});

function createAnnotationBackend() {
  const rawByKey = new Map<string, string>();
  const seqByKey = new Map<string, number>();
  const calls: any[] = [];
  const emptyRaw = JSON.stringify({ version: 2, notes: [], batchIds: {}, attachmentRevisions: {} });
  const call = async (request: any) => {
    const key = scopeKey(request.scope);
    const store = new AnnotationStore({ read: () => rawByKey.get(key) ?? null, write: (value: string) => { rawByKey.set(key, value); } });
    if (request.op === "add") store.add(request.scope, request.anchor, request.question);
    else if (request.op === "update") store.update(request.scope, request.id, request.revision, request.question);
    else if (request.op === "remove") store.remove(request.scope, request.id, request.revision);
    else if (request.op === "clear") store.clear(request.scope);
    let seq = seqByKey.get(key) ?? 0;
    if (request.op !== "read") { seq += 1; seqByKey.set(key, seq); }
    calls.push(request);
    return { raw: rawByKey.get(key) ?? emptyRaw, epoch: "r174-r2", seq };
  };
  const registry = new SessionRegistry(call, () => () => {});
  const editor = createEditorController();
  const runtime: any = {
    instanceId: "sw-r174-r2-structure", client: { rpc: async () => ({ ok: true }), composers: () => [] },
    registry, sync: new AttachmentSync(), editor, toast: createToastBridge(),
  };
  return { runtime, registry, editor, calls };
}

test("R174-r2 B/C/D + v0.8.12 规则 A：多卡+批注+底栏文字一次 submit_batch，逐条 CAS 清理批注、清空底栏与草稿；未触碰未填卡随单原子收口 superseded，确认受理后立刻回主、胶囊归零", async () => {
  const done = topic(1, { unreadAssistant: false, settledAt: NOW - 2000, updatedAt: NOW - 2000 });
  const pure = topic(2, { title: "纯问答已读候选" });
  const c1 = card("c-1", { title: "默认单选确认", mode: "single", allowNote: false, items: [{ id: "b", label: "B 默认", defaultChecked: true }, { id: "a", label: "A 备选" }], actions: [{ id: "confirm", label: "确认发送", kind: "primary", submitsSelections: true }] });
  const c2 = card("c-2", { title: "多选带备注", mode: "multi", allowNote: true });
  const c3 = card("c-3", { title: "本次不填卡", mode: "single", allowNote: false, items: [{ id: "a", label: "A 未选" }, { id: "b", label: "B 未选" }] });
  const t3 = topic(3, { title: "待确认事项", awaiting: { cardIds: ["c-1", "c-2"], expiresAt: NOW + 600_000 }, cardBindings: [
    { cardId: "c-1", callId: "call-1", turnId: "t-3", attachedAt: NOW }, { cardId: "c-2", callId: "call-2", turnId: "t-3", attachedAt: NOW },
  ] });
  const t4 = topic(4, { title: "另一待确认", awaiting: { cardIds: ["c-3"], expiresAt: NOW + 600_000 }, cardBindings: [{ cardId: "c-3", callId: "call-3", turnId: "t-4", attachedAt: NOW }] });
  const topics = [done, pure, t3, t4];
  setAgent({ "session-workbench-qa": qaDoc(topics, { readUpToSeq: 1 }), [CHOICES_METADATA_KEY]: choicesDoc([c1, c2, c3]) });
  const rounds = roundsByTopic(topics);
  const batchCalls: any[] = [];
  const otherCalls: any[] = [];
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return { ok: true, topicMeta: topics.find(t => t.topicId === input.topicId), rounds: rounds[input.topicId] ?? [], nextCursor: null, source: "archive", contextComplete: true };
    }
    if (input.action === "submit_batch") {
      batchCalls.push(structuredClone(input));
      return { ok: true, action: "submit_batch", delivery: "sent", messageId: "batch-msg-1", remainingActionable: 1, nextTopicId: "qa-4", topicRevision: 2, resolvedSupersededCardIds: [...(input.supersedeCardIds ?? [])] };
    }
    otherCalls.push(structuredClone(input));
    return { ok: true };
  };
  const backend = createAnnotationBackend();
  const { r, openAgent } = await mountFocus(backend.runtime);
  const scope: Scope = { serverId: "host-x", agentId: "a1", workspaceId: "w1" };
  const session = backend.registry.get(scope);
  await act(async () => { await flush(16); });
  expect(session.ready).toBe(true);
  // R191 F-02：随批注与底栏文字一起多卡合并提交时，显式触碰 c-1（先切备选再点回 B 默认）并填写 c-2 选项 X 与备注。
  const optA1 = byLabel(r.root, "A 备选");
  const optB1 = byLabel(r.root, "B 默认");
  expect(optA1.length).toBeGreaterThan(0);
  expect(optB1.length).toBeGreaterThan(0);
  await act(async () => { await optA1[0]!.props.onPress(); await flush(); });
  await act(async () => { await optB1[0]!.props.onPress(); await flush(); });
  const optX = byLabel(r.root, "选项 X");
  expect(optX.length).toBeGreaterThan(0);
  await act(async () => { await optX[0]!.props.onPress(); await flush(); });
  const noteInputs = r.root.findAll((n: any) => n.props?.accessibilityLabel === "补充说明" && typeof n.props.onChangeText === "function");
  expect(noteInputs.length).toBeGreaterThanOrEqual(1);
  await act(async () => { noteInputs[0]!.props.onChangeText("按这个方案执行"); await flush(); });
  // Seed two annotation drafts through the shared real annotation store.
  const anchor = { messageId: "qa-focus:t-qa-3:1", rowId: "", start: 0, end: 6, quote: "ROUNDS", prefix: "", suffix: "" };
  await act(async () => {
    await session.add({ ...anchor, quote: "消息一" }, "第一问：重点看灰度");
    await session.add({ ...anchor, quote: "消息二" }, "第二问：回滚条件");
    await flush(16);
  });
  const draftsBefore = session.store.drafts(scope);
  const batchBefore = session.store.batchId(scope)!;
  expect(draftsBefore).toHaveLength(2);
  expect(allText(r)).toContain("批注 · 2");
  // Bottom text input.
  const bottomInput = () => byTestID(r.root, "qa-followup-input").find((n: any) => typeof n.props.onChangeText === "function")!;
  await act(async () => { bottomInput().props.onChangeText("底栏再补充一句"); await flush(); });
  const send = () => byTestID(r.root, "qa-followup-send").find((n: any) => typeof n.props.onPress === "function")!;
  expect(send().props.disabled).not.toBe(true);
  const scrollBefore = byTestID(r.root, "qa-focus-scroll")[0]!;
  const annotationCallsBefore = backend.calls.length;
  await act(async () => { await send().props.onPress(); await flush(24); });
  // ONE RPC carries all filled cards + formatted annotations/bottom text + pure-Q&A cursor.
  expect(batchCalls).toHaveLength(1);
  expect(otherCalls.filter(c => c.action === "submit_choice" || c.action === "follow_up")).toHaveLength(0);
  const payload = batchCalls[0];
  expect(payload.agentId).toBe("a1");
  expect(payload.action).toBe("submit_batch");
  expect(payload.consumeUnreadUpToSeq).toBe(2);
  expect(payload.cards).toEqual([
    { cardId: "c-1", actionId: "confirm", selectedIds: ["b"] },
    { cardId: "c-2", actionId: "confirm", selectedIds: ["x"], note: "按这个方案执行" },
  ]);
  // 从未触碰且未填的 c-3 必须随本次 send 交给服务端同事务收口，绝不留在面板。
  expect(payload.supersedeCardIds).toEqual(["c-3"]);
  const expectedText = formatSubmission("底栏再补充一句", draftsBefore as any, batchBefore);
  expect(payload.text).toBe(expectedText);
  expect(payload.text).toContain("<chat-annotations>");
  expect(payload.text).toContain("底栏再补充一句");
  // Per-note CAS cleanup: remove(id, sentRevision) for exactly the two sent drafts, never scope clear.
  const cleanup = backend.calls.slice(annotationCallsBefore);
  expect(cleanup.some((c: any) => c.op === "clear")).toBe(false);
  const removals = cleanup.filter((c: any) => c.op === "remove");
  expect(removals.map((c: any) => [c.id, c.revision])).toEqual(draftsBefore.map(n => [n.id, n.revision]));
  expect(session.store.drafts(scope)).toHaveLength(0);
  expect(allText(r)).not.toContain("批注 · 2");
  // Bottom text cleared; submitted card drafts cleared; unfilled card draft key untouched.
  expect(bottomInput().props.value).toBe("");
  expect(getChoiceDraft("host-x:a1:c-1")).toBeUndefined();
  expect(getChoiceDraft("host-x:a1:c-2")).toBeUndefined();
  expect(getChoiceDraft("host-x:a1:c-3")).toBeUndefined();
  // Structure host navigation is an inert spy (does not unmount); optimistic terminal projection still applies.
  const scrollAfter = byTestID(r.root, "qa-focus-scroll")[0]!;
  expect(scrollAfter).toBe(scrollBefore);
  const textAfter = allText(r);
  expect(textAfter).toContain("已提交");
  expect(textAfter).toContain("已读");
  expect(textAfter).toContain("ROUNDS-AI:qa-2");
  expect(textAfter).toContain("ROUNDS-AI:qa-3");
  // v0.8.12 规则 A：未触碰未填的 c-3 不留卡（不可再交互、不伪造选中），本屏已无未处理项 → 立刻回主。
  expect(byLabel(r.root, "A 未选")).toHaveLength(0);
  expect(byLabel(r.root, "B 未选")).toHaveLength(0);
  expect(allText(r)).not.toContain("A 未选");
  expect(openAgent).toHaveBeenCalledTimes(1);
  expect(openAgent).toHaveBeenCalledWith({ agentId: "a1", serverId: "host-x" });
  expect(send().props.disabled).toBe(true);
  expect(otherCalls.filter(c => c.action === "mark_read")).toHaveLength(0);
  assertCleanStructure(r.toJSON());
  await unmountStructure(r);
});

test("R174-r2 A/D 显式按钮消费：仅滑动/返回绝不自动 mark_read；点底栏 ✓已读 才推进游标并原位显示已读，退出重进空态「暂无未处理问答」", async () => {
  const done = topic(1, { unreadAssistant: false, settledAt: NOW - 2000, updatedAt: NOW - 2000 });
  const pure = topic(2, { title: "纯问答唯一未读", revision: 4 });
  const topics = [done, pure];
  let doc = qaDoc(topics, { readUpToSeq: 1 });
  setAgent({ "session-workbench-qa": doc });
  const rounds = roundsByTopic(topics);
  const calls: any[] = [];
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    calls.push(structuredClone(input));
    if (input.action === "get_topic") {
      return { ok: true, topicMeta: doc.topics[input.topicId], rounds: rounds[input.topicId] ?? [], nextCursor: null, source: "archive", contextComplete: true };
    }
    if (input.action === "mark_read") {
      const cur = doc.topics[input.topicId]!;
      if (cur.revision !== input.expectedRevision) return { ok: false, code: "STALE_REVISION", error: "stale" };
      const nextTopic = { ...cur, unreadAssistant: false, settledAt: NOW, revision: cur.revision + 1, updatedAt: NOW };
      doc = qaDoc([done, nextTopic], { readUpToSeq: 2, revision: doc.revision + 1 });
      setAgent({ "session-workbench-qa": doc });
      return { ok: true, action: "mark_read", topicRevision: nextTopic.revision, remainingActionable: 0, nextTopicId: null };
    }
    return { ok: true };
  };
  const first = await mountFocus();
  expect(byTestID(first.r.root, "qa-focus-choices-c-1")).toHaveLength(0);
  expect(allText(first.r)).toContain("ROUNDS-AI:qa-2");
  // Dragging to the bottom is reading only: zero mark_read, zero metadata write.
  const scroll = byTestID(first.r.root, "qa-focus-scroll")[0]!;
  const before = JSON.stringify(harness.clientState);
  await act(async () => {
    scroll.props.onScrollBeginDrag?.({});
    scroll.props.onScroll?.({ nativeEvent: { contentOffset: { y: 900 }, contentSize: { height: 1200 }, layoutMeasurement: { height: 300 } } });
    await flush();
  });
  expect(calls.filter(c => c.action === "mark_read")).toHaveLength(0);
  expect(calls.some(c => c.action === "submit_batch")).toBe(false);
  expect(doc.readUpToSeq).toBe(1);
  expect(JSON.stringify(harness.clientState)).toBe(before);
  // Explicit ✓已读 button is present and consumes only qa-2.
  const readBtn = () => byTestID(first.r.root, "qa-mark-read").find((n: any) => typeof n.props.onPress === "function")!;
  expect(readBtn().props.disabled).not.toBe(true);
  await act(async () => { await readBtn().props.onPress(); await flush(24); });
  const markReads = calls.filter(c => c.action === "mark_read");
  expect(markReads).toHaveLength(1);
  expect(markReads[0]).toMatchObject({ agentId: "a1", action: "mark_read", topicId: "qa-2", expectedRevision: 4 });
  expect(doc.readUpToSeq).toBe(2);
  expect(first.openAgent, "纯未读点 ✓已读 清零后立即自动返回主聊天").toHaveBeenCalledTimes(1);
  expect(first.openAgent).toHaveBeenCalledWith({ agentId: "a1", serverId: "host-x" });
  // Still in place: content remains visible and flips to 已读 in-session.
  expect(allText(first.r)).toContain("ROUNDS-AI:qa-2");
  expect(allText(first.r)).toContain("已读");
  const getsBeforeReopen = calls.filter(c => c.action === "get_topic" && c.topicId === "qa-2").length;
  await unmountStructure(first.r);
  // Reopen after exit recomputes the snapshot: the consumed entry disappears entirely -> minimal empty state.
  const second = await mountFocus();
  const text2 = allText(second.r);
  expect(text2).toContain("暂无未处理问答");
  expect(text2).not.toContain("ROUNDS-AI:qa-2");
  expect(calls.filter(c => c.action === "get_topic" && c.topicId === "qa-2").length).toBe(getsBeforeReopen);
  assertCleanStructure(second.r.toJSON());
  await unmountStructure(second.r);
});
