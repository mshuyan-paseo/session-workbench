import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { QaFocusScreen } from "../../client/qa/qa-focus";
import { QA_CONTROL_RPC_NAME, deriveReview, parseQaDocStrict, type QaDoc, type QaTopic } from "../../shared/qa-contract";
import { MobileStorage } from "../../server/annotations/mobile-storage";
import { SessionRegistry, type StateCall, type StateSubscribe } from "../../client/annotations/sessions";
import { AnnotationStore } from "../../shared/store";
import { scopeKey, type Annotation, type Scope } from "../../shared/model";
import type { MobileStateSnapshot } from "../../shared/mobile-rpc";
import { createEditorController } from "../../client/annotations/editor-state";
import { AttachmentSync } from "../../shared/attachment";
import { createToastBridge } from "../../client/annotations/toast-bridge";

/**
 * SW v0.8.5 r3 F-242-R2-01 + S-02 integration on the REAL stack:
 * real MobileStorage on disk + real SessionRegistry/HostSession + real AnnotationStore snapshots,
 * with only React host primitives doubled. The QA client mirror intentionally stays on r1 while
 * the server already has r2/new drafts (delayed push), reproducing C/D/E/S-02 TOCTOU races.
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
const scope: Scope = { serverId: "host-x", agentId: "a1", workspaceId: "w1" };
const anchor = { messageId: "m-r3", rowId: "", start: 0, end: 4, quote: "原文四字", prefix: "", suffix: "" };
const flush = async (rounds = 12) => { for (let i = 0; i < rounds; i++) await Promise.resolve(); };
const byTestID = (root: any, testID: string) => root.findAll((n: any) => n.props?.testID === testID);
const textOf = (node: any): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node.children ?? []).map(textOf).join("");
};
const NOW = Date.now();

beforeEach(() => { resetHarness(); });

function setFocusMetadata() {
  const active: QaTopic = {
    topicId: "qa-2", seq: 2, title: "R3 真实批注清理", createdAt: NOW - 1000, updatedAt: NOW - 500,
    settledAt: null, revision: 1, unreadAssistant: true, awaiting: null, turnCount: 1,
    turnIds: ["t-r3"], lastAssistantTurnId: "t-r3", cardBindings: [],
  };
  const doc: QaDoc = {
    version: 1, agentId: "a1", revision: 3, nextSeq: 2, archivedAt: null, updatedAt: NOW,
    topics: { "qa-2": active },
    review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
  };
  doc.review = deriveReview(doc, NOW, 1);
  harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata: { "session-workbench-qa": doc } }] as any;
  return active;
}

function installFocusRpc(followUp: () => Promise<any>, inputs: any[] = []) {
  const active = (harness.clientState.agents as any[])[0].metadata["session-workbench-qa"].topics["qa-2"];
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    inputs.push(input);
    if (input.action === "get_topic") {
      return {
        ok: true, topicMeta: active, nextCursor: null, source: "archive", contextComplete: true,
        rounds: [{ turnId: "t-r3", blocks: [{ kind: "text", role: "user", text: "R3 问题" }, { kind: "text", role: "assistant", text: "R3 回答" }] }],
      };
    }
    if (input.action === "submit_batch") return followUp();
    return { ok: true };
  };
}

async function createRealHarness() {
  const folder = await mkdtemp(join(tmpdir(), "sw-r3-cleanup-"));
  const storage = new MobileStorage(folder);
  let holdPushes = false;
  const watchers = new Set<{ onEvent: (s: MobileStateSnapshot) => void; latest: MobileStateSnapshot | null }>();
  let updateGate: { id: string; promise: Promise<void>; markEntered: () => void } | null = null;
  const call: StateCall = async request => {
    const snapshot = await storage.action(request);
    const gate = updateGate;
    if (gate && request.op === "update" && request.id === gate.id) {
      gate.markEntered();
      await gate.promise;
    }
    return snapshot;
  };
  const subscribe: StateSubscribe = (target, onEvent) => {
    const record = { onEvent, latest: null as MobileStateSnapshot | null };
    watchers.add(record);
    const watch = storage.watch(target, snapshot => {
      if (holdPushes) record.latest = snapshot;
      else onEvent(snapshot);
    });
    watch.ready.catch(() => {});
    return () => { watchers.delete(record); try { watch.unsubscribe(); } catch { /* already closed */ } };
  };
  const registry = new SessionRegistry(call, subscribe, { idleLeaseMs: 60_000 });
  const runtime: any = {
    instanceId: "r3-real-runtime", client: { rpc: async () => ({ ok: true }), composers: () => [] },
    registry, sync: new AttachmentSync(), editor: createEditorController(), toast: createToastBridge(),
  };
  return {
    folder, storage, registry, runtime,
    holdPushes() { holdPushes = true; },
    releasePushes() { holdPushes = false; for (const rec of watchers) { const latest = rec.latest; rec.latest = null; if (latest) rec.onEvent(latest); } },
    setUpdateGate(gate: typeof updateGate) { updateGate = gate; },
    clearUpdateGate() { updateGate = null; },
    async dispose() { registry.dispose(); await rm(folder, { recursive: true, force: true }); },
  };
}
type RealHarness = Awaited<ReturnType<typeof createRealHarness>>;

async function renderFocus(qa: RealHarness, inputs: any[]) {
  const rawMeta = (harness.clientState.agents as any[])[0]?.metadata?.["session-workbench-qa"];
  if (!parseQaDocStrict(rawMeta, "a1")) throw new Error(`debug invalid qa metadata: ${JSON.stringify(rawMeta)}`);
  const r = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", topicId: "qa-2", params: { agentId: "a1", topicId: "qa-2" }, theme, layout: wide, host,
    navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(), runtime: qa.runtime,
  } as any));
  await act(async () => { await flush(20); });
  const session = qa.registry.get(scope);
  await act(async () => {
    const start = Date.now();
    while (!session.ready && Date.now() - start < 4000) await new Promise(resolve => setTimeout(resolve, 5));
    await flush(12);
  });
  expect(session.ready).toBe(true);
  return { r, session, inputs };
}

async function serverDrafts(qa: RealHarness): Promise<Annotation[]> {
  const snapshot = await qa.storage.action({ op: "read", scope });
  const store = new AnnotationStore({ read: () => snapshot.raw, write: () => { throw new Error("read only"); } });
  return store.drafts(scope);
}

async function startDeferredFollowUp(r: any, qa: RealHarness) {
  let releaseFollow!: (value: any) => void;
  const response = new Promise<any>(resolve => { releaseFollow = resolve; });
  // R174-r2: replace only the submit_batch branch while keeping the existing get_topic handler.
  const base = harness.rpcImpls[QA_CONTROL_RPC_NAME];
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => input.action === "submit_batch" ? response : base(input);
  let sendPromise: Promise<any> = Promise.resolve();
  await act(async () => {
    const send = r.root.findAll((n: any) => n.props?.testID === "qa-followup-send" && typeof n.props.onPress === "function")[0]!;
    if (!send) throw new Error(`qa-followup-send not rendered; screen text: ${textOf(r.toJSON()).slice(0, 500)}`);
    expect(send.props.disabled).not.toBe(true);
    sendPromise = send.props.onPress() as Promise<any>;
    await flush(12);
  });
  return {
    async resolve() { await act(async () => { releaseFollow({ ok: true, action: "submit_batch", messageId: "r3-batch", topicRevision: 2, remainingActionable: 1, nextTopicId: "qa-2", delivery: "sent" }); await flush(16); }); },
    sendPromise: () => sendPromise,
  };
}

test("R3-C F-242-R2-01 同 HostSession 在途编辑延迟返回：QA 本地仍旧 r1，发送成功清理不得 clear 服务端 r2，新修订保留", async () => {
  setFocusMetadata();
  const inputs: any[] = [];
  installFocusRpc(async () => ({ ok: true }), inputs);
  const qa = await createRealHarness();
  try {
    const { r, session } = await renderFocus(qa, inputs);
    await act(async () => { await session.add(anchor, "C 原问题 r1"); await flush(24); });
    const note = session.store.drafts(scope)[0]!;
    expect(note.revision).toBe(1);
    expect((await serverDrafts(qa)).map(n => [n.id, n.revision])).toEqual([[note.id, 1]]);
    const follow = await startDeferredFollowUp(r, qa);
    qa.holdPushes();
    let releaseUpdate!: () => void; let enteredResolve!: () => void;
    const entered = new Promise<void>(resolve => { enteredResolve = resolve; });
    const gate = new Promise<void>(resolve => { releaseUpdate = resolve; });
    qa.setUpdateGate({ id: note.id, promise: gate, markEntered: enteredResolve });
    // Same HostSession: host persists r2 immediately, but both push and update response are delayed.
    const pendingUpdate = session.update(note.id, 1, "C 同会话在途编辑 r2");
    await entered;
    expect(session.store.drafts(scope)[0], "QA local mirror is still stale r1").toMatchObject({ id: note.id, revision: 1, question: "C 原问题 r1" });
    expect(await serverDrafts(qa)).toEqual([expect.objectContaining({ id: note.id, revision: 2, question: "C 同会话在途编辑 r2" })]);
    await follow.resolve();
    await act(async () => { releaseUpdate(); qa.clearUpdateGate(); await pendingUpdate; await follow.sendPromise(); await flush(28); });
    qa.releasePushes();
    await act(async () => { await flush(20); });
    expect(await serverDrafts(qa)).toEqual([expect.objectContaining({ id: note.id, revision: 2, question: "C 同会话在途编辑 r2" })]);
    expect(session.store.drafts(scope)).toEqual([expect.objectContaining({ id: note.id, revision: 2, question: "C 同会话在途编辑 r2" })]);
    expect(textOf(byTestID(r.root, "qa-focus-annotation-count"))).toContain("批注 · 1");
    expect(byTestID(r.root, "qa-focus-annotation-bar")).toHaveLength(1);
    await unmountStructure(r);
  } finally { await qa.dispose(); }
});

test("R3-D F-242-R2-01 另一窗口在途新增草稿未推到 QA：清理仅条件移除已发 A，绝不清空服务端并发新增 B", async () => {
  setFocusMetadata();
  const inputs: any[] = [];
  installFocusRpc(async () => ({ ok: true }), inputs);
  const qa = await createRealHarness();
  try {
    const { r, session } = await renderFocus(qa, inputs);
    await act(async () => { await session.add(anchor, "D 已发 A"); await flush(24); });
    const noteA = session.store.drafts(scope)[0]!;
    const follow = await startDeferredFollowUp(r, qa);
    qa.holdPushes();
    // Other window writes directly to the real host store; QA mirror stays on only-A because push is held.
    await qa.storage.action({ op: "add", scope, anchor: { ...anchor, quote: "另一窗口新增" }, question: "D 另一窗口新增 B" });
    expect(session.store.drafts(scope).map(n => n.question)).toEqual(["D 已发 A"]);
    expect((await serverDrafts(qa)).map(n => n.question)).toEqual(["D 已发 A", "D 另一窗口新增 B"]);
    await follow.resolve();
    await act(async () => { await follow.sendPromise(); await flush(28); });
    qa.releasePushes();
    await act(async () => { await flush(20); });
    const server = await serverDrafts(qa);
    expect(server.some(n => n.id === noteA.id)).toBe(false);
    expect(server).toEqual([expect.objectContaining({ revision: 1, question: "D 另一窗口新增 B" })]);
    expect(session.store.drafts(scope)).toEqual([expect.objectContaining({ revision: 1, question: "D 另一窗口新增 B" })]);
    expect(textOf(byTestID(r.root, "qa-focus-annotation-count"))).toContain("批注 · 1");
    await unmountStructure(r);
  } finally { await qa.dispose(); }
});

test("R3-E F-242-R2-01 另一窗口并发编辑同 ID 至 r2 未推到 QA：旧 r1 条件移除被拒跳过，服务端 r2 完好", async () => {
  setFocusMetadata();
  const inputs: any[] = [];
  installFocusRpc(async () => ({ ok: true }), inputs);
  const qa = await createRealHarness();
  try {
    const { r, session } = await renderFocus(qa, inputs);
    await act(async () => { await session.add(anchor, "E 原问题 r1"); await flush(24); });
    const note = session.store.drafts(scope)[0]!;
    const follow = await startDeferredFollowUp(r, qa);
    qa.holdPushes();
    // Host has r2 already, but QA's mirror is intentionally stale r1 (remote push delayed).
    await qa.storage.action({ op: "update", scope, id: note.id, revision: 1, question: "E 另一窗口改 r2" });
    expect(session.store.drafts(scope)[0]).toMatchObject({ id: note.id, revision: 1, question: "E 原问题 r1" });
    expect(await serverDrafts(qa)).toEqual([expect.objectContaining({ id: note.id, revision: 2, question: "E 另一窗口改 r2" })]);
    await follow.resolve();
    await act(async () => { await follow.sendPromise(); await flush(28); });
    expect(await serverDrafts(qa), "stale r1 conditional remove never deletes host r2").toEqual([expect.objectContaining({ id: note.id, revision: 2, question: "E 另一窗口改 r2" })]);
    qa.releasePushes();
    await act(async () => { await flush(20); });
    expect(session.store.drafts(scope)).toEqual([expect.objectContaining({ id: note.id, revision: 2, question: "E 另一窗口改 r2" })]);
    expect(textOf(byTestID(r.root, "qa-focus-annotation-count"))).toContain("批注 · 1");
    await unmountStructure(r);
  } finally { await qa.dispose(); }
});

test("R3-S-02 逐条容错：发送 A/B/C 其中 B 被并发修订为 r2，A/C 仍被条件移除、B 保留，单条 stale 不中断清理也不阻断发送成功收尾", async () => {
  setFocusMetadata();
  const inputs: any[] = [];
  installFocusRpc(async () => ({ ok: true }), inputs);
  const qa = await createRealHarness();
  try {
    const { r, session } = await renderFocus(qa, inputs);
    await act(async () => {
      await session.add({ ...anchor, quote: "A原文" }, "S02 A");
      await session.add({ ...anchor, quote: "B原文" }, "S02 B");
      await session.add({ ...anchor, quote: "C原文" }, "S02 C");
      await flush(24);
    });
    const before = session.store.drafts(scope);
    expect(before.map(n => n.question)).toEqual(["S02 A", "S02 B", "S02 C"]);
    const noteB = before[1]!;
    const follow = await startDeferredFollowUp(r, qa);
    qa.holdPushes();
    await qa.storage.action({ op: "update", scope, id: noteB.id, revision: 1, question: "S02 B 并发修订 r2" });
    expect(session.store.drafts(scope).map(n => n.question), "QA mirror still r1 for all three").toEqual(["S02 A", "S02 B", "S02 C"]);
    await follow.resolve();
    await act(async () => { await follow.sendPromise(); await flush(36); });
    // Real MobileStorage sequential CAS removes are disk-async: briefly yield until cleanup settles.
    for (let i = 0; i < 80; i += 1) {
      if ((await serverDrafts(qa)).length <= 1) break;
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); await flush(12); });
    }
    qa.releasePushes();
    await act(async () => { await flush(24); });
    const server = await serverDrafts(qa);
    expect(server).toEqual([expect.objectContaining({ id: noteB.id, revision: 2, question: "S02 B 并发修订 r2" })]);
    expect(server.map(n => n.question)).toEqual(["S02 B 并发修订 r2"]);
    expect(session.store.drafts(scope)).toEqual([expect.objectContaining({ id: noteB.id, revision: 2, question: "S02 B 并发修订 r2" })]);
    expect(session.error).toBe("");
    expect(byTestID(r.root, "qa-focus-annotation-error")).toHaveLength(0);
    expect(textOf(byTestID(r.root, "qa-focus-annotation-count"))).toContain("批注 · 1");
    expect(byTestID(r.root, "qa-focus-error")).toHaveLength(0);
    await unmountStructure(r);
  } finally { await qa.dispose(); }
});
