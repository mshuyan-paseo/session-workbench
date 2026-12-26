import { act } from "react-test-renderer";
import { createElement as h, Fragment } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { QaFocusScreen } from "../../client/qa/qa-focus";
import { QA_CONTROL_RPC_NAME, deriveReview, type QaDoc, type QaTopic } from "../../shared/qa-contract";
import { CHOICES_METADATA_KEY } from "../../shared/choices";
import { SessionRegistry } from "../../client/annotations/sessions";
import { AnnotationStore } from "../../shared/store";
import { scopeKey, formatSubmission, type Scope } from "../../shared/model";
import { createEditorController } from "../../client/annotations/editor-state";
import { AttachmentSync } from "../../shared/attachment";
import { createToastBridge } from "../../client/annotations/toast-bridge";
import { createAnnotationPillItem } from "../../client/annotations/annotations";
import { resetQaReturnNoticesForTests } from "../../client/qa/qa-return-notice";

/**
 * R169 + R170 runtime structure contracts:
 *  - R169: pending-card topics keep the regular follow-up composer in the bottom toolbar, move
 *    defer/primary/error inline under the first card inside the chat ScrollView, and still send
 *    follow_up without touching card drafts; inline submit still drives R161 auto-next.
 *  - R170: QA focus consumes the injected PluginRuntime's single SessionRegistry/editor, renders
 *    message chips + lightweight annotate buttons, mounts one modal only even when the underlying
 *    composer pill is mounted, manages 批注 · N drafts, and merges/sends annotations with the
 *    authoritative formatSubmission contract (annotation-only and body+annotations).
 */

const theme = {
  colors: {
    surface0: "#000", surface1: "#111", surface2: "#222", foreground: "#fff", foregroundMuted: "#aaa",
    accent: "#0af", accentForeground: "#000", border: "#444", statusSuccess: "#0c0", statusWarning: "#fc0", statusDanger: "#f00",
  },
  fontSize: { base: 14, sm: 12, lg: 16, xl: 20, content: 15, code: 13, "2xl": 24, "3xl": 28, "4xl": 32 },
} as any;
const compact = { compact: true, platform: "ios" } as any;
const wide = { compact: false, platform: "web" } as any;
const host = { id: "host-x", label: "Host X" } as any;
const NOW = Date.now();

beforeEach(() => {
  resetHarness();
  resetQaReturnNoticesForTests();
});

function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, title: `事项 ${seq}`, createdAt: NOW - 1000, updatedAt: NOW - 1000 + seq,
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
  doc.review = deriveReview(doc, T, doc.review.alertRevision);
  return doc;
}
function setAgent(metadata: Record<string, unknown>) {
  harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata }] as any;
}
const flatStyle = (node: any): Record<string, any> => {
  const style = typeof node.props.style === "function" ? node.props.style({ pressed: false }) : node.props.style;
  return Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : (style ?? {});
};
const textOf = (node: any): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node.children ?? []).map(textOf).join("");
};
const flush = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};
const byTestID = (root: any, testID: string) => root.findAll((n: any) => n.props?.testID === testID);

function pendingChoices() {
  return {
    version: 1, agentId: "a1", nextSeq: 2, archivedAt: null, updatedAt: NOW,
    cards: {
      "c-1": {
        cardId: "c-1", inputKey: "k", title: "请选择方案", hint: "选一个", mode: "multi", allowNote: true,
        groups: [], items: [{ id: "opt-a", label: "方案 A" }, { id: "opt-b", label: "方案 B", defaultChecked: true }],
        actions: [{ id: "send_selected", label: "发送所选", kind: "primary", submitsSelections: true }, { id: "skip_today", label: "今天不发", kind: "secondary", submitsSelections: false }],
        createdAt: NOW, expiresAt: NOW + 60_000, submission: null, resolved: null,
      },
    },
  };
}

test("R169 pending topic: bottom toolbar keeps regular follow-up input+send, inline defer/primary/card-error live under the first card inside ScrollView, and follow-up/choice flows stay intact", async () => {
  const orange = topic(1, { title: "请选择方案", awaiting: { cardIds: ["c-1"], expiresAt: NOW + 60_000 }, revision: 3 });
  const meta = qaDoc([orange], { revision: 5 });
  setAgent({ "session-workbench-qa": meta, [CHOICES_METADATA_KEY]: pendingChoices() });
  const followCalls: any[] = [];
  const submitCalls: any[] = [];
  let failSubmit = true;
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return {
        ok: true, topicMeta: orange, nextCursor: null, source: "archive", contextComplete: true,
        rounds: [{ turnId: "t-1", blocks: [{ kind: "text", role: "user", text: "帮我选" }, { kind: "text", role: "assistant", text: "AI 原文在上方" }] }],
      };
    }
    if (input.action === "follow_up") {
      followCalls.push(input);
      // R169 r2 / SWV085-R169-01: faithfully mirror real server/qa/v3 followUpSingle.
      // Only explicit preservePending:true keeps awaiting/cards active; legacy/omitted resolves them.
      if (input.preservePending === true) {
        return { ok: true, topicRevision: 4, remainingActionable: 1, nextTopicId: "qa-1", delivery: "pending" };
      }
      return { ok: true, topicRevision: 4, remainingActionable: 0, delivery: "pending" };
    }
    if (input.action === "submit_choice") {
      submitCalls.push(input);
      if (failSubmit) throw new Error("提交失败：token=abcdefghijklmnop 模拟错误");
      return { ok: true, topicRevision: 4, remainingActionable: 0, delivery: "pending" };
    }
    return { ok: true };
  };
  const openAgent = vi.fn();
  const r = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", topicId: "qa-1", params: { agentId: "a1", topicId: "qa-1" }, theme, layout: compact, host,
    navigation: { openAgent, openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  await act(async () => { await flush(); });
  const toolbar = () => byTestID(r.root, "qa-focus-toolbar")[0]!;
  // Pending card still keeps the regular composer; no 已读 and no legacy toolbar action buttons.
  expect(toolbar().findAll((n: any) => n.props?.testID === "qa-followup-input" && typeof n.props.onChangeText === "function").length).toBeGreaterThanOrEqual(1);
  expect(toolbar().findAll((n: any) => n.props?.testID === "qa-followup-send" && typeof n.props.onPress === "function").length).toBeGreaterThanOrEqual(1);
  expect(toolbar().findAll((n: any) => n.props?.testID === "qa-mark-read" && typeof n.props.onPress === "function")).toHaveLength(0);
  expect(toolbar().findAll((n: any) => n.props?.testID === "qa-focus-primary" && typeof n.props.onPress === "function")).toHaveLength(0);
  expect(toolbar().findAll((n: any) => n.props?.testID === "qa-focus-defer" && typeof n.props.onPress === "function")).toHaveLength(0);
  // Inline action row sits inside the ScrollView, directly under the interactive first card.
  const scroll = byTestID(r.root, "qa-focus-scroll")[0]!;
  const choices = byTestID(scroll, "qa-focus-choices-c-1")[0]!;
  const defer = choices.findAll((n: any) => n.props?.testID === "qa-focus-defer" && typeof n.props.onPress === "function")[0]!;
  const primary = choices.findAll((n: any) => n.props?.testID === "qa-focus-primary" && typeof n.props.onPress === "function")[0]!;
  expect(defer).toBeTruthy();
  expect(primary).toBeTruthy();
  expect(flatStyle(defer).minHeight).toBeGreaterThanOrEqual(44);
  expect(flatStyle(primary).minHeight).toBeGreaterThanOrEqual(44);
  expect(toolbar().findAll((n: any) => n.props?.testID === "qa-focus-primary" && typeof n.props.onPress === "function")).toHaveLength(0);
  // Typing + sending a regular follow-up while the card waits goes through follow_up only.
  const input = toolbar().findAll((n: any) => n.props?.testID === "qa-followup-input" && typeof n.props.onChangeText === "function")[0]!;
  await act(async () => { input.props.onChangeText("临时补充一句追问"); });
  const send = toolbar().findAll((n: any) => n.props?.testID === "qa-followup-send" && typeof n.props.onPress === "function")[0]!;
  await act(async () => { await send.props.onPress(); await flush(); });
  expect(followCalls).toHaveLength(1);
  expect(followCalls[0]).toMatchObject({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: "临时补充一句追问" });
  expect(followCalls[0].preservePending).toBe(true);
  expect(typeof followCalls[0].clientRequestId).toBe("string");
  expect(submitCalls).toHaveLength(0);
  expect(byTestID(r.root, "qa-focus-card-c-1").length).toBeGreaterThan(0);
  expect(openAgent).not.toHaveBeenCalled();
  // Card error is rendered inline inside the card area, never in the bottom toolbar.
  const primaryNow = () => byTestID(r.root, "qa-focus-primary").find((n: any) => typeof n.props.onPress === "function")!;
  await act(async () => { await primaryNow().props.onPress(); await flush(); });
  // R169 r3 S-03：preservePending 成功回执 topicRevision=4 而 metadata 仍停在 revision=3，
  // 紧接提交必须以回执最新 revision 作为 expectedRevision，不得用迟到旧快照触发 STALE_REVISION。
  expect(submitCalls[0].expectedRevision).toBe(4);
  const errorNode = byTestID(r.root, "qa-focus-card-error")[0]!;
  expect(errorNode).toBeTruthy();
  expect(textOf(errorNode)).toMatch(/提交失败/);
  expect(textOf(errorNode)).not.toContain("abcdefghijklmnop");
  expect(byTestID(r.root, "qa-focus-choices-c-1")[0]!.findAll((n: any) => n.props?.testID === "qa-focus-card-error")).toHaveLength(1);
  expect(toolbar().findAll((n: any) => n.props?.testID === "qa-focus-card-error")).toHaveLength(0);
  // Card draft selection was not destroyed by the follow-up: primary submit still includes defaultChecked opt-b.
  failSubmit = false;
  await act(async () => { await primaryNow().props.onPress(); await flush(); });
  expect(submitCalls).toHaveLength(2);
  expect(submitCalls[1]).toMatchObject({ cardId: "c-1", actionId: "send_selected", selectedIds: ["opt-b"] });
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
    const store = new AnnotationStore({
      read: () => rawByKey.get(key) ?? null,
      write: (value: string) => { rawByKey.set(key, value); },
    });
    if (request.op === "add") store.add(request.scope, request.anchor, request.question);
    else if (request.op === "update") store.update(request.scope, request.id, request.revision, request.question);
    else if (request.op === "remove") store.remove(request.scope, request.id, request.revision);
    else if (request.op === "clear") store.clear(request.scope);
    let seq = seqByKey.get(key) ?? 0;
    if (request.op !== "read") { seq += 1; seqByKey.set(key, seq); }
    calls.push(request);
    return { raw: rawByKey.get(key) ?? emptyRaw, epoch: "r170-structure", seq };
  };
  const registry = new SessionRegistry(call, () => () => {});
  const editor = createEditorController();
  const runtime: any = {
    instanceId: "sw-r170-structure",
    client: { rpc: async () => ({ ok: true }), composers: () => [] },
    registry, sync: new AttachmentSync(), editor, toast: createToastBridge(),
  };
  return { runtime, registry, editor, calls };
}

function r170Setup() {
  const active = topic(2, { title: "解释发布方案", revision: 1, unreadAssistant: true, updatedAt: NOW - 100 });
  setAgent({ "session-workbench-qa": qaDoc([active], { revision: 3 }) });
  const followCalls: any[] = [];
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return {
        ok: true, topicMeta: active, nextCursor: null, source: "archive", contextComplete: true,
        rounds: [{ turnId: "t-r170", blocks: [
          { kind: "text", role: "user", text: "请解释这个发布方案" },
          { kind: "text", role: "assistant", text: "AI 原文：先灰度百分之五，观察十五分钟后再全量发布。" },
        ] }],
      };
    }
    if (input.action === "follow_up") {
      followCalls.push(input);
      return { ok: true, topicRevision: 2, remainingActionable: 0, delivery: "pending" };
    }
    return { ok: true };
  };
  const backend = createAnnotationBackend();
  const Pill = createAnnotationPillItem(backend.runtime);
  const scope: Scope = { serverId: "host-x", agentId: "a1", workspaceId: "w1" };
  const tree = h(Fragment, null,
    h(Pill as any, { host: { id: "host-x", label: "Host X" }, agentId: "a1", workspaceId: "w1", theme, layout: wide, openPopover: vi.fn(), close: vi.fn(), popoverOpen: false } as any),
    h(QaFocusScreen, {
      agentId: "a1", topicId: "qa-2", params: { agentId: "a1", topicId: "qa-2" }, theme, layout: wide, host,
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(), runtime: backend.runtime,
    } as any),
  );
  return { ...backend, scope, tree, followCalls };
}

test("R170 annotations: message button creates a shared draft through one EditorModal, chips edit/delete, 批注 · N bar renders, annotation-only and text+annotations send via formatSubmission and clear drafts", async () => {
  const ctx = r170Setup();
  const r = await renderStructure(ctx.tree);
  await act(async () => { await flush(12); });
  const session = ctx.registry.get(ctx.scope);
  expect(session.ready).toBe(true);
  expect(ctx.editor.getActiveHost()).toBe("qa-focus");
  // Every text message (user + assistant) has a lightweight 批注 entry; the assistant message is second.
  const annotateButtons = () => r.root.findAll((n: any) => n.props?.accessibilityLabel === "批注这条消息" && typeof n.props.onPress === "function");
  expect(annotateButtons().length).toBeGreaterThanOrEqual(2);
  await act(async () => { annotateButtons()[1]!.props.onPress(); await flush(); });
  expect(ctx.editor.getEditing()).toMatchObject({ owner: "qa-focus", anchor: { quote: "AI 原文：先灰度百分之五，观察十五分钟后再全量发布。" } });
  // Even though the underlying composer pill's EditorModal is mounted too, exactly one Modal renders.
  expect(r.root.findAll((n: any) => n.type === "Modal")).toHaveLength(1);
  const questionInput = () => r.root.findAll((n: any) => n.props?.accessibilityLabel === "批注问题" && typeof n.props.onChangeText === "function")[0]!;
  await act(async () => { questionInput().props.onChangeText("灰度观察指标是什么？"); });
  const save = r.root.findAll((n: any) => n.props?.accessibilityLabel === "保存批注" && typeof n.props.onPress === "function")[0]!;
  await act(async () => { save.props.onPress(); await flush(12); });
  expect(ctx.registry.get(ctx.scope).store.drafts(ctx.scope)).toHaveLength(1);
  expect(r.root.findAll((n: any) => n.type === "Modal")).toHaveLength(0);
  // Shared single registry: the underlying main-session pill reflects the same draft.
  expect(r.root.findAll((n: any) => n.type === "ComposerPill").map((n: any) => n.props.label)).toContain("批注 · 1");
  // Focus toolbar shows 批注 · 1 summary + clickable chip above the regular composer.
  const bar = () => byTestID(r.root, "qa-focus-annotation-bar")[0]!;
  expect(bar()).toBeTruthy();
  expect(textOf(byTestID(bar(), "qa-focus-annotation-summary"))).toContain("批注 · 1");
  const draftChip = () => r.root.findAll((n: any) => typeof n.props?.testID === "string" && n.props.testID.startsWith("qa-focus-annotation-chip-") && typeof n.props.onPress === "function")[0]!;
  expect(draftChip()).toBeTruthy();
  // Click chip -> edit existing note -> save updates shared draft.
  await act(async () => { draftChip().props.onPress(); await flush(); });
  expect(r.root.findAll((n: any) => n.type === "Modal")).toHaveLength(1);
  expect(questionInput().props.defaultValue).toBe("灰度观察指标是什么？");
  await act(async () => { questionInput().props.onChangeText("灰度观察哪些指标？"); });
  const saveExisting = () => r.root.findAll((n: any) => n.props?.accessibilityLabel === "保存批注" && typeof n.props.onPress === "function")[0]!;
  await act(async () => { saveExisting().props.onPress(); await flush(12); });
  expect(ctx.registry.get(ctx.scope).store.drafts(ctx.scope)[0]!.question).toBe("灰度观察哪些指标？");
  // Reopen chip -> delete.
  await act(async () => { draftChip().props.onPress(); await flush(); });
  const remove = r.root.findAll((n: any) => n.props?.accessibilityLabel === "删除批注" && typeof n.props.onPress === "function")[0]!;
  await act(async () => { remove.props.onPress(); await flush(12); });
  expect(ctx.registry.get(ctx.scope).store.drafts(ctx.scope)).toHaveLength(0);
  expect(byTestID(r.root, "qa-focus-annotation-bar")).toHaveLength(0);
  expect(r.root.findAll((n: any) => n.type === "ComposerPill")).toHaveLength(0);
  // Seed two shared drafts; annotation-only send (empty input) uses authoritative formatSubmission and clears.
  const anchor = { messageId: "qa-focus:t-r170:1", rowId: "", start: 0, end: 10, quote: "AI 原文：先灰", prefix: "", suffix: "" };
  await act(async () => {
    await session.add({ ...anchor, quote: "消息一" }, "第一问");
    await session.add({ ...anchor, quote: "消息二" }, "第二问");
    await flush(12);
  });
  expect(textOf(byTestID(r.root, "qa-focus-annotation-summary"))).toContain("批注 · 2");
  const draftsBefore = session.store.drafts(ctx.scope);
  const batchBefore = session.store.batchId(ctx.scope)!;
  expect(draftsBefore).toHaveLength(2);
  const sendWithDrafts = async () => {
    const send = r.root.findAll((n: any) => n.props?.testID === "qa-followup-send" && typeof n.props.onPress === "function")[0]!;
    expect(send.props.disabled).not.toBe(true);
    await act(async () => { await send.props.onPress(); await flush(16); });
  };
  const callsBeforeSend = ctx.calls.length;
  await sendWithDrafts();
  expect(ctx.followCalls).toHaveLength(1);
  expect(ctx.followCalls[0]).toMatchObject({ agentId: "a1", action: "follow_up", topicId: "qa-2", text: formatSubmission("", draftsBefore as any, batchBefore) });
  expect(ctx.followCalls[0].text).toContain("<chat-annotations>");
  expect(ctx.followCalls[0].text).toContain("### 批注 2");
  expect(session.store.drafts(ctx.scope)).toHaveLength(0);
  expect(byTestID(r.root, "qa-focus-annotation-bar")).toHaveLength(0);
  expect(r.root.findAll((n: any) => n.type === "ComposerPill")).toHaveLength(0);
  // r3 F-242-R2-01: success cleanup is per-sent-note conditional remove; the scope-wide clear path is gone.
  expect(ctx.calls.some((c) => c.op === "clear")).toBe(false);
  const removals = ctx.calls.slice(callsBeforeSend).filter((c) => c.op === "remove");
  expect(removals.map((c: any) => [c.id, c.revision])).toEqual(draftsBefore.map(n => [n.id, n.revision]));
  // Text + annotations together: body requirement and annotation block travel in one formatted payload.
  await act(async () => { await session.add({ ...anchor, quote: "消息三" }, "第三问"); await flush(12); });
  const draftsSecond = session.store.drafts(ctx.scope);
  const batchSecond = session.store.batchId(ctx.scope)!;
  const input = () => r.root.findAll((n: any) => n.props?.testID === "qa-followup-input" && typeof n.props.onChangeText === "function")[0]!;
  await act(async () => { input().props.onChangeText("请重点关注性能与回滚"); });
  await sendWithDrafts();
  expect(ctx.followCalls).toHaveLength(2);
  expect(ctx.followCalls[1]).toMatchObject({ agentId: "a1", action: "follow_up", topicId: "qa-2", text: formatSubmission("请重点关注性能与回滚", draftsSecond as any, batchSecond) });
  expect(ctx.followCalls[1].text).toContain("请重点关注性能与回滚");
  expect(ctx.followCalls[1].text).toContain("第三问");
  expect(session.store.drafts(ctx.scope)).toHaveLength(0);
  expect(input().props.value).toBe("");
  expect(byTestID(r.root, "qa-focus-annotation-bar")).toHaveLength(0);
  expect(r.root.findAll((n: any) => n.type === "ComposerPill")).toHaveLength(0);
  await unmountStructure(r);
  expect(ctx.editor.getActiveHost()).toBe("default");
});

type R170Context = ReturnType<typeof r170Setup>;
const modalCount = (renderer: any) => renderer.root.findAll((n: any) => n.type === "Modal").length;
const pillElement = (ctx: R170Context) => {
  const Pill = createAnnotationPillItem(ctx.runtime);
  return h(Pill as any, { host: { id: "host-x", label: "Host X" }, agentId: "a1", workspaceId: "w1", theme, layout: wide, openPopover: vi.fn(), close: vi.fn(), popoverOpen: false } as any);
};
const qaElement = (ctx: R170Context) => h(QaFocusScreen, {
  agentId: "a1", topicId: "qa-2", params: { agentId: "a1", topicId: "qa-2" }, theme, layout: wide, host,
  navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(), runtime: ctx.runtime,
} as any);
const annotationAnchor = { messageId: "qa-focus:t-r170:1", rowId: "", start: 0, end: 10, quote: "AI 原文：先灰", prefix: "", suffix: "" };

function setupDeferredFollowUp() {
  const ctx = r170Setup();
  const base = harness.rpcImpls[QA_CONTROL_RPC_NAME];
  let release: (() => void) | undefined;
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "follow_up") {
      await new Promise<void>((resolve) => { release = resolve; });
      return { ok: true, topicRevision: 2, remainingActionable: 0, nextTopicId: "qa-2", delivery: "pending" };
    }
    return base(input);
  };
  return { ctx, release: () => { if (!release) throw new Error("follow_up RPC did not start"); release(); } };
}

async function startFollowUpInFlight(ctx: R170Context, r: any) {
  const send = r.root.findAll((n: any) => n.props?.testID === "qa-followup-send" && typeof n.props.onPress === "function")[0]!;
  expect(send.props.disabled).not.toBe(true);
  await act(async () => { void send.props.onPress(); await flush(10); });
}

test("R170-r2 SWV085-R170-01 clear 分支：仅同 ID 草稿在 follow_up 在途被编辑成新 revision 时保留新修订，不因 all-sent-id 整批 clear", async () => {
  const { ctx, release } = setupDeferredFollowUp();
  const r = await renderStructure(ctx.tree);
  await act(async () => { await flush(12); });
  const session = ctx.registry.get(ctx.scope);
  let originalId = "";
  await act(async () => { await session.add(annotationAnchor, "发送时的旧问题"); originalId = session.store.drafts(ctx.scope)[0]!.id; await flush(12); });
  expect(session.store.drafts(ctx.scope)).toHaveLength(1);
  expect(byTestID(r.root, "qa-focus-annotation-count")).toHaveLength(1);
  await startFollowUpInFlight(ctx, r);
  const sent = session.store.drafts(ctx.scope)[0]!;
  expect(sent).toMatchObject({ id: originalId, revision: 1, question: "发送时的旧问题" });
  // 在途编辑同一个 ID：revision 1→2，问题内容变更；这是尚未发送的新修订。
  await act(async () => { await session.update(originalId, 1, "在途编辑后的新问题"); await flush(12); });
  expect(session.store.drafts(ctx.scope)[0]).toMatchObject({ id: originalId, revision: 2, question: "在途编辑后的新问题" });
  await act(async () => { release(); await flush(24); });
  const remaining = session.store.drafts(ctx.scope);
  expect(remaining).toHaveLength(1);
  expect(remaining[0]).toMatchObject({ id: originalId, revision: 2, question: "在途编辑后的新问题" });
  expect(textOf(byTestID(r.root, "qa-focus-annotation-count"))).toContain("批注 · 1");
  expect(byTestID(r.root, "qa-focus-annotation-bar")).toHaveLength(1);
  expect(r.root.findAll((n: any) => n.type === "ComposerPill").map((n: any) => n.props.label)).toContain("批注 · 1");
  // 旧快照(rev1)已于发送前打包；在途 rev2 未进入旧 payload，且服务端成功后 store 绝不能被清理成 0。
  expect(ctx.calls.filter((c) => c.op === "clear" || c.op === "remove")).toHaveLength(0);
  await unmountStructure(r);
});

test("R170-r2 SWV085-R170-01 remove 分支：在途编辑同 ID 又新增另一条草稿时，新修订与新增草稿均保留，仅精确清理未变化的已发快照", async () => {
  const { ctx, release } = setupDeferredFollowUp();
  const r = await renderStructure(ctx.tree);
  await act(async () => { await flush(12); });
  const session = ctx.registry.get(ctx.scope);
  let originalId = "";
  await act(async () => { await session.add(annotationAnchor, "第一条旧问题"); originalId = session.store.drafts(ctx.scope)[0]!.id; await flush(12); });
  await startFollowUpInFlight(ctx, r);
  // 混合分支：同一 ID 被编辑为新 revision，同时并发新增 B。旧实现会走 remove(latest.id, latest.revision) 删除新修订。
  let addedId = "";
  await act(async () => {
    await session.update(originalId, 1, "第一条在途编辑新问题");
    await session.add({ ...annotationAnchor, quote: "并发新增的消息" }, "在途新增的第二问");
    addedId = session.store.drafts(ctx.scope).find((n) => n.question === "在途新增的第二问")!.id;
    await flush(16);
  });
  expect(session.store.drafts(ctx.scope).map((n) => `${n.id}@r${n.revision}`).sort()).toEqual([`${originalId}@r2`, `${addedId}@r1`].sort());
  await act(async () => { release(); await flush(24); });
  const remaining = session.store.drafts(ctx.scope);
  expect(remaining).toHaveLength(2);
  const edited = remaining.find((n) => n.id === originalId);
  const added = remaining.find((n) => n.id === addedId);
  expect(edited).toMatchObject({ revision: 2, question: "第一条在途编辑新问题" });
  expect(added).toMatchObject({ revision: 1, question: "在途新增的第二问" });
  expect(textOf(byTestID(r.root, "qa-focus-annotation-count"))).toContain("批注 · 2");
  expect(r.root.findAll((n: any) => n.type === "ComposerPill").map((n: any) => n.props.label)).toContain("批注 · 2");
  // 没有旧快照可清理：既不能 clear 整批，也不能 remove 被保护的新修订/新增 B。
  expect(ctx.calls.filter((c) => c.op === "clear" || c.op === "remove")).toHaveLength(0);
  await unmountStructure(r);
});

test("R170-r2 SWV085-R170-02 活跃 QA 下主入口(owner=undefined)调用 openEditor：由当前活跃宿主渲染唯一 1 份 Modal，不再互相压制为 0", async () => {
  const ctx = r170Setup();
  const r = await renderStructure(ctx.tree);
  await act(async () => { await flush(12); });
  expect(ctx.editor.getActiveHost()).toBe("qa-focus");
  assertCleanStructure(r.toJSON());
  await act(async () => { ctx.editor.openEditor(ctx.scope, annotationAnchor, undefined); await flush(); });
  expect(ctx.editor.getEditing()).toMatchObject({ anchor: annotationAnchor });
  expect(ctx.editor.getEditing()?.owner).toBeUndefined();
  expect(modalCount(r)).toBe(1);
  expect(r.root.findAll((n: any) => n.props?.accessibilityLabel === "批注问题" && typeof n.props.onChangeText === "function").length).toBeGreaterThanOrEqual(1);
  await unmountStructure(r);
  expect(ctx.editor.getActiveHost()).toBe("default");
});

test("R170-r2 SWV085-R170-02 预打开主入口草稿后再挂载 QA：全程唯一 1 份 Modal；卸载 QA 无缝切回默认宿主且主入口草稿仍可见", async () => {
  const ctx = r170Setup();
  const r = await renderStructure(pillElement(ctx));
  await act(async () => { await flush(12); });
  const session = ctx.registry.get(ctx.scope);
  await act(async () => { await session.add(annotationAnchor, "主入口预打开的批注问题"); await flush(12); });
  const note = session.store.drafts(ctx.scope)[0]!;
  await act(async () => { ctx.editor.openEditor(ctx.scope, note.anchor, note); await flush(); });
  expect(ctx.editor.getActiveHost()).toBe("default");
  expect(modalCount(r)).toBe(1);
  expect(r.root.findAll((n: any) => n.props?.accessibilityLabel === "批注问题")[0]!.props.defaultValue).toBe("主入口预打开的批注问题");
  // 草稿从主入口预打开后，再挂载全屏 QA（真实宿主同一时刻只保留当前活跃 route）。
  await act(async () => { r.update(h(Fragment, null, pillElement(ctx), qaElement(ctx))); await flush(16); });
  expect(ctx.editor.getActiveHost()).toBe("qa-focus");
  expect(ctx.editor.getEditing()).toMatchObject({ token: expect.any(Number), anchor: annotationAnchor, note: expect.objectContaining({ id: note.id }) });
  expect(modalCount(r)).toBe(1);
  expect(r.root.findAll((n: any) => n.props?.accessibilityLabel === "批注问题")[0]!.props.defaultValue).toBe("主入口预打开的批注问题");
  // 卸载 QA：只释放宿主 token；非 QA owner 的主入口编辑保持打开，默认宿主无缝接管同一份 Modal。
  await act(async () => { r.update(pillElement(ctx)); await flush(16); });
  expect(ctx.editor.getActiveHost()).toBe("default");
  expect(modalCount(r)).toBe(1);
  expect(ctx.editor.getEditing()).toMatchObject({ token: expect.any(Number), anchor: annotationAnchor, note: expect.objectContaining({ id: note.id }) });
  expect(r.root.findAll((n: any) => n.props?.accessibilityLabel === "批注问题")[0]!.props.defaultValue).toBe("主入口预打开的批注问题");
  await unmountStructure(r);
});

test("R169-r3 S-01：话题不存在 early return 时不抢占 EditorModal 宿主，底层主入口预打开仍恰 1 份 Modal", async () => {
  const ctx = r170Setup();
  const r = await renderStructure(pillElement(ctx));
  await act(async () => { await flush(12); });
  await act(async () => { ctx.editor.openEditor(ctx.scope, annotationAnchor, undefined); await flush(); });
  expect(ctx.editor.getActiveHost()).toBe("default");
  expect(modalCount(r)).toBe(1);
  const missingQa = h(QaFocusScreen, {
    agentId: "a1", topicId: "qa-404", params: { agentId: "a1", topicId: "qa-404" }, theme, layout: wide, host,
    navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(), runtime: ctx.runtime,
  } as any);
  await act(async () => { r.update(h(Fragment, null, pillElement(ctx), missingQa)); await flush(16); });
  // 缺失话题只渲染不可用提示，不挂载 QA EditorModal，因此也不得激活 "qa-focus" 宿主。
  expect(ctx.editor.getActiveHost()).toBe("default");
  expect(modalCount(r)).toBe(1);
  expect(textOf(r.toJSON())).toContain("该问答事项不存在或暂不可用");
  expect(r.root.findAll((n: any) => n.props?.accessibilityLabel === "批注问题").length).toBeGreaterThanOrEqual(1);
  await act(async () => { r.update(pillElement(ctx)); await flush(12); });
  expect(ctx.editor.getActiveHost()).toBe("default");
  expect(modalCount(r)).toBe(1);
  await unmountStructure(r);
});
