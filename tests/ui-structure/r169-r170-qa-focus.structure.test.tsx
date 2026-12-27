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

test("R169/R174-r2 + v0.8.12 规则 A pending topic: 底栏唯一发送；未填未触碰卡时发文字仅送达文字并原子 supersede 未触碰卡 → 立刻回主；重新进入触碰卡片后仍随唯一发送正常提交", async () => {
  const orange = topic(1, { title: "请选择方案", awaiting: { cardIds: ["c-1"], expiresAt: NOW + 60_000 }, revision: 3 });
  const meta = qaDoc([orange], { revision: 5 });
  const choices = pendingChoices();
  // No defaultChecked: the card is unfilled until the user explicitly selects something (or a note/secondary).
  choices.cards["c-1"].items = [{ id: "opt-a", label: "方案 A" }, { id: "opt-b", label: "方案 B" }];
  setAgent({ "session-workbench-qa": meta, [CHOICES_METADATA_KEY]: choices });
  const batchCalls: any[] = [];
  let fail = false;
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return {
        ok: true, topicMeta: orange, nextCursor: null, source: "archive", contextComplete: true,
        rounds: [{ turnId: "t-1", blocks: [{ kind: "text", role: "user", text: "帮我选" }, { kind: "text", role: "assistant", text: "AI 原文在上方" }] }],
      };
    }
    if (input.action === "submit_batch") {
      if (fail) throw new Error("提交失败：token=abcdefghijklmnop 模拟错误");
      batchCalls.push(structuredClone(input));
      return { ok: true, action: "submit_batch", delivery: "sent", messageId: `batch-${batchCalls.length}`, topicRevision: 4, remainingActionable: 1, nextTopicId: "qa-1", resolvedSupersededCardIds: [...(input.supersedeCardIds ?? [])] };
    }
    throw new Error("unexpected " + input.action);
  };
  const openAgent = vi.fn();
  const r = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: compact, host,
    navigation: { openAgent, openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  await act(async () => { await flush(); });
  const toolbar = () => byTestID(r.root, "qa-focus-toolbar")[0]!;
  expect(toolbar().findAll((n: any) => n.props?.testID === "qa-followup-input" && typeof n.props.onChangeText === "function").length).toBeGreaterThanOrEqual(1);
  expect(toolbar().findAll((n: any) => n.props?.testID === "qa-followup-send" && typeof n.props.onPress === "function").length).toBeGreaterThanOrEqual(1);
  expect(toolbar().findAll((n: any) => n.props?.testID === "qa-mark-read" && typeof n.props.onPress === "function")).toHaveLength(0);
  expect(byTestID(r.root, "qa-focus-primary")).toHaveLength(0);
  expect(byTestID(r.root, "qa-focus-defer")).toHaveLength(0);
  const scroll = byTestID(r.root, "qa-focus-scroll")[0]!;
  expect(byTestID(scroll, "qa-focus-choices-c-1").length).toBeGreaterThan(0);
  // Unfilled card: send disabled even though the secondary toggle exists; toggling it is local draft only (no RPC).
  const send = () => toolbar().findAll((n: any) => n.props?.testID === "qa-followup-send" && typeof n.props.onPress === "function")[0]!;
  expect(send().props.disabled).toBe(true);
  const secondary = byTestID(scroll, "qa-focus-secondary-c-1-skip_today").find((n: any) => typeof n.props.onPress === "function")!;
  expect(secondary).toBeTruthy();
  expect(textOf(secondary)).toBe("今天不发");
  await act(async () => { secondary.props.onPress(); await flush(); });
  expect(batchCalls).toHaveLength(0);
  expect(textOf(byTestID(r.root, "qa-focus-card-filled-c-1"))).toContain("将一并发送");
  expect(send().props.disabled).not.toBe(true);
  // Un-toggle the secondary again -> still unfilled; then typing plain follow-up text is allowed and sends a text-only batch.
  await act(async () => { secondary.props.onPress(); await flush(); });
  expect(send().props.disabled).toBe(true);
  const input = toolbar().findAll((n: any) => n.props?.testID === "qa-followup-input" && typeof n.props.onChangeText === "function")[0]!;
  await act(async () => { input.props.onChangeText("临时补充一句追问"); await flush(); });
  expect(send().props.disabled).not.toBe(true);
  await act(async () => { await send().props.onPress(); await flush(24); });
  expect(batchCalls).toHaveLength(1);
  expect(batchCalls[0]).toMatchObject({ agentId: "a1", action: "submit_batch", cards: [], text: "临时补充一句追问" });
  expect(batchCalls[0].consumeUnreadUpToSeq).toBeUndefined();
  expect(batchCalls[0].topicId).toBeUndefined();
  expect(batchCalls[0].preservePending).toBeUndefined();
  // v0.8.12 规则 A：未触碰且未填的 c-1 绝不被伪造提交，而是随文字追问原子收口为 superseded；回执成功即回主。
  expect(batchCalls[0].supersedeCardIds).toEqual(["c-1"]);
  expect(openAgent).toHaveBeenCalledTimes(1);
  expect(openAgent).toHaveBeenCalledWith({ agentId: "a1", serverId: "host-x" });
  expect(toolbar().findAll((n: any) => n.props?.testID === "qa-followup-input" && typeof n.props.onChangeText === "function")[0]!.props.value).toBe("");
  expect(scroll.findAll((n: any) => n.props?.accessibilityLabel === "方案 B" && typeof n.props?.onPress === "function")).toHaveLength(0);
  await unmountStructure(r);

  // S-03：此结构夹具的 RPC 替身不落盘，重挂仍使用未变更的原始 meta/choices；它只验证“用户主动触碰填选”仍走同一唯一发送并正常提交，
  // 不冒充服务端 supersede 收口后的重开快照（真实收口后重开为空由真实 Edge V0812-EDGE-RA3/RA5 与真实 Node RA-S3/RA6 覆盖）。
  openAgent.mockClear();
  const r2 = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: compact, host,
    navigation: { openAgent, openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  await act(async () => { await flush(); });
  const scroll2 = byTestID(r2.root, "qa-focus-scroll")[0]!;
  const optB = scroll2.findAll((n: any) => n.props?.accessibilityLabel === "方案 B" && typeof n.props?.onPress === "function")[0]!;
  expect(optB).toBeTruthy();
  await act(async () => { optB.props.onPress(); await flush(); });
  const send2 = byTestID(r2.root, "qa-followup-send").find((n: any) => typeof n.props.onPress === "function")!;
  expect(send2.props.disabled).not.toBe(true);
  await act(async () => { await send2.props.onPress(); await flush(24); });
  expect(batchCalls).toHaveLength(2);
  expect(batchCalls[1]).toMatchObject({ agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "send_selected", selectedIds: ["opt-b"] }] });
  expect(batchCalls[1].text).toBeUndefined();
  expect(batchCalls[1].supersedeCardIds).toBeUndefined();
  assertCleanStructure(r2.toJSON());
  await unmountStructure(r2);
  // Retryable failure keeps inline sanitized error at page level; content is not cleared.
  setAgent({ "session-workbench-qa": meta, [CHOICES_METADATA_KEY]: choices });
  const rFail = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: compact, host,
    navigation: { openAgent, openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  await act(async () => { await flush(); });
  const inputF = byTestID(rFail.root, "qa-followup-input").find((n: any) => typeof n.props.onChangeText === "function")!;
  await act(async () => { inputF.props.onChangeText("这次会失败"); await flush(); });
  fail = true;
  const sendF = byTestID(rFail.root, "qa-followup-send").find((n: any) => typeof n.props.onPress === "function")!;
  await act(async () => { await sendF.props.onPress(); await flush(24); });
  const errorNode = byTestID(rFail.root, "qa-focus-error")[0]!;
  expect(errorNode).toBeTruthy();
  expect(textOf(errorNode)).toMatch(/提交失败/);
  expect(textOf(errorNode)).not.toContain("abcdefghijklmnop");
  expect(byTestID(rFail.root, "qa-focus-toolbar")[0]!.findAll((n: any) => n.props?.testID === "qa-focus-card-error")).toHaveLength(0);
  expect(byTestID(rFail.root, "qa-followup-input").find((n: any) => typeof n.props.onChangeText === "function")!.props.value).toBe("这次会失败");
  assertCleanStructure(rFail.toJSON());
  await unmountStructure(rFail);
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
    if (input.action === "submit_batch") {
      followCalls.push(input);
      return { ok: true, action: "submit_batch", messageId: "r170-batch", topicRevision: 2, remainingActionable: 0, delivery: "sent" };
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
  expect(ctx.followCalls[0]).toMatchObject({ agentId: "a1", action: "submit_batch", cards: [], text: formatSubmission("", draftsBefore as any, batchBefore), consumeUnreadUpToSeq: 2 });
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
  expect(ctx.followCalls[1]).toMatchObject({ agentId: "a1", action: "submit_batch", cards: [], text: formatSubmission("请重点关注性能与回滚", draftsSecond as any, batchSecond), consumeUnreadUpToSeq: 2 });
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
    if (input.action === "submit_batch") {
      await new Promise<void>((resolve) => { release = resolve; });
      return { ok: true, action: "submit_batch", messageId: "r170-deferred", topicRevision: 2, remainingActionable: 0, nextTopicId: "qa-2", delivery: "sent" };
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
  // R174-r2: an unreadable/corrupt QA doc renders the unavailable early return (no content, no focus host claim).
  setAgent({ "session-workbench-qa": { version: 1, agentId: "a1", topics: "broken" } });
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
