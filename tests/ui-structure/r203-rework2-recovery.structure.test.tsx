import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { QaCuratedFocusScreen } from "../../client/qa/qa-curated-focus";
import {
  QA_CONTROL_RPC_NAME, QA_STATE_METADATA_KEY, QA_TOPICS_METADATA_KEY, canonicalizeQaOutboxDoc, deriveReview,
  qaAnnotationLocatorKey, type QaDoc, type QaOutboxJob, type QaTopic,
} from "../../shared/qa-contract";
import { SessionRegistry } from "../../client/annotations/sessions";
import { AnnotationStore } from "../../shared/store";
import { scopeKey, type Scope } from "../../shared/model";
import { createEditorController } from "../../client/annotations/editor-state";
import { AttachmentSync } from "../../shared/attachment";
import { createToastBridge } from "../../client/annotations/toast-bridge";
import { sha256Hex } from "../../shared/sha256";

/**
 * R203 rework #2 client-side recovery wiring (real QaCuratedFocusScreen + real annotation runtime store):
 *  - R2-MF-01: server canonicalization atomically tombstones a newer failed record compensated by an older same-key
 *    same-payload sent; after 13 unrelated sends evict that older sent summary, remounting focus rehydrates nothing;
 *  - R2-MF-03: multiple different-question annotations on the SAME anchor are all restored from a failed job, survive
 *    remounts and question edits without duplication/loss, and stay stable when other anchors are partially pruned.
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    border: "rgba(26,26,30,0.063)", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { base: 14, sm: 12, lg: 16 },
} as any;
const webLayout = { compact: true, platform: "web" } as any;
const host = { id: "host-r203-r2", label: "Host R203 Rework2" } as any;
const NOW = Date.now();

beforeEach(() => { resetHarness(); });

function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title: `R203 返工#2 批注恢复 ${seq}`, createdAt: NOW - 5000 + seq, updatedAt: NOW - 1000 + seq,
    settledAt: null, revision: 1, unreadAssistant: true, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`],
    lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over,
  } as QaTopic;
}
function qaDoc(topics: QaTopic[]): QaDoc {
  const T = NOW + 10;
  const doc: QaDoc = {
    version: 1, agentId: "a1", revision: 3, nextSeq: Math.max(0, ...topics.map(t => t.seq)), archivedAt: null,
    updatedAt: T, review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: Object.fromEntries(topics.map(t => [t.topicId, t])),
  };
  doc.review = deriveReview(doc, T, 1);
  return doc;
}
const flush = async (rounds = 32) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); };
const byTestID = (root: any, testID: string) => root.findAll((n: any) => n.props?.testID === testID);
const inputOf = (root: any) => byTestID(root, "qa-followup-input").find((n: any) => typeof n.props.onChangeText === "function")!;

function createAnnotationBackend() {
  const rawByKey = new Map<string, string>();
  const seqByKey = new Map<string, number>();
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
    return { raw: rawByKey.get(key) ?? emptyRaw, epoch: "r203-r2-structure", seq };
  };
  const registry = new SessionRegistry(call, () => () => {});
  const runtime: any = {
    instanceId: "sw-r203-r2-structure",
    client: { rpc: async () => ({ ok: true }), composers: () => [] },
    registry, sync: new AttachmentSync(), editor: createEditorController(), toast: createToastBridge(),
  };
  return { runtime, registry };
}

function outboxState(jobs: any[]) {
  return {
    version: 1, agentId: "a1", updatedAt: NOW + 10, readUpToSeq: 0,
    topics: { "qa-1": { entrySeq: 1 } },
    outbox: { version: 1, agentId: "a1", nextSeq: Math.max(1, ...jobs.map(job => job.order)), updatedAt: NOW + 10, jobs },
  };
}

function setAgentWithOutbox(jobs: any[]) {
  const t = topic(1);
  harness.clientState.agents = [{
    id: "a1", workspaceId: "w1", title: "会话", status: "idle",
    metadata: { [QA_TOPICS_METADATA_KEY]: qaDoc([t]), [QA_STATE_METADATA_KEY]: outboxState(jobs) },
  }] as any;
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return {
        ok: true, topicMeta: t, nextCursor: null, source: "archive", contextComplete: true,
        rounds: [{ turnId: "t-qa1", blocks: [{ kind: "text", role: "assistant", text: "R203 返工#2 恢复正文" }] }],
      };
    }
    return { ok: true };
  };
}

async function mountCurated(runtime: any) {
  const r = await renderStructure(h(QaCuratedFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: webLayout, host,
    navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(), runtime,
  } as any));
  await act(async () => { await flush(48); });
  return r;
}

/** Give the asynchronous failed-annotation rehydration loop enough macrotask/microtask turns to settle. */
async function settleDrafts(session: any, scope: Scope, expectedCount: number, rounds = 80) {
  for (let i = 0; i < rounds; i += 1) {
    if (session.store.drafts(scope).length >= expectedCount) break;
    await act(async () => { await flush(8); await new Promise<void>(resolve => setTimeout(resolve, 1)); });
  }
  await act(async () => { await flush(64); });
  await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 8)); await flush(32); });
  return session.store.drafts(scope) as any[];
}

test("R203-R2-STRUCT-MF01 服务端先消解旧 sent 补偿的 failed 为墓碑：13 条无关发送挤出旧 sent 后真实 QaCuratedFocusScreen 重挂载零回灌", async () => {
  const text = "R203 返工#2 旧 sent 反向补偿较新 failed 的正文绝不回灌";
  const messageId = "session-workbench:qa:follow:qa-1:rework2-older-sent";
  const payloadHash = sha256Hex(text);
  const olderSent: any = {
    jobId: "qj-1", order: 1, kind: "text", messageId, createdAt: NOW - 5000, submittedAt: NOW - 4999,
    status: "sent", attempts: 0, cardIds: [], followTopicId: "qa-1", payloadHash,
    recoveryFollowTextHash: sha256Hex(text), sentAt: NOW - 4900,
  };
  const laterFailed: any = {
    jobId: "qj-2", order: 2, kind: "text", messageId, queuedPayloadText: text,
    createdAt: NOW - 3000, submittedAt: NOW - 3000, status: "failed", attempts: 1, cardIds: [],
    followTopicId: "qa-1", payloadHash, recovery: { followText: text }, topicEffects: [],
    failedAt: NOW - 2000, failureReason: "宿主确定性拒绝，已回翻待重试",
  };
  const unrelated = Array.from({ length: 13 }, (_, index) => ({
    jobId: `qj-${3 + index}`, order: 3 + index, kind: "text",
    messageId: `session-workbench:qa:follow:qa-2:rework2-unrelated-${index}`,
    createdAt: NOW - 1500 + index, submittedAt: NOW - 1500 + index, status: "sent", attempts: 0, cardIds: [],
    followTopicId: "qa-2", payloadHash: sha256Hex(`rework2-unrelated-${index}`), sentAt: NOW - 1000 + index,
  }));
  const rawOutbox: any = { version: 1, agentId: "a1", nextSeq: 15, updatedAt: NOW - 900, jobs: [olderSent, laterFailed, ...unrelated] };
  // The server persists exactly this shared canonical projection before the client ever mounts.
  const canonical = canonicalizeQaOutboxDoc(rawOutbox);
  setAgentWithOutbox(canonical.jobs as any[]);
  const backend = createAnnotationBackend();
  const r1 = await mountCurated(backend.runtime);
  const scope: Scope = { serverId: host.id, agentId: "a1", workspaceId: "w1" };
  const value1 = inputOf(r1.root).props.value as string;
  await unmountStructure(r1);
  // Re-mount the real focus screen from the same persisted projection.
  const r2 = await mountCurated(backend.runtime);
  const value2 = inputOf(r2.root).props.value as string;
  const drafts = backend.registry.get(scope).store.drafts(scope);
  await unmountStructure(r2);

  expect(value1, "重开专注页：被旧 sent 补偿消解的 failed 墓碑绝不回灌正文").toBe("");
  expect(value2, "再次重挂载仍零回灌").toBe("");
  expect(drafts, "零批注草稿回灌").toHaveLength(0);
  const tombstone: any = canonical.jobs.find((job: QaOutboxJob) => job.order === 2)!;
  expect(tombstone, "较新 failed 仍须以墓碑留痕").toBeTruthy();
  expect(tombstone.status).toBe("failed");
  expect(typeof tombstone.recoveryResolvedAt, "服务端 canonical 必须在 12 条裁剪前将其原子消解为墓碑").toBe("number");
  expect(tombstone.recoveryResolvedAt).toBe(olderSent.sentAt);
  expect("recovery" in tombstone).toBe(false);
  expect("queuedPayloadText" in tombstone).toBe(false);
  expect("topicEffects" in tombstone).toBe(false);
  expect(canonical.jobs.some((job: QaOutboxJob) => job.order === 1), "旧 sent 已被挤出 12 条窗口").toBe(false);
  expect(canonical.jobs.filter((job: QaOutboxJob) => job.status === "sent")).toHaveLength(12);
});

test("R203-R2-STRUCT-MF03 同锚点多条不同问题批注失败稿：重挂载/编辑一条/编辑全部后全部无损恢复且无重复", async () => {
  const anchor = { messageId: "msg-r2-same-anchor", rowId: "row-same", start: 4, end: 9, quote: "同锚点引用", prefix: "前文", suffix: "后文" };
  const failed: any = {
    jobId: "qj-1", order: 1, kind: "text", messageId: "m-r2-same-anchor-failed",
    queuedPayloadText: "同锚点批注失败旧线缆", createdAt: NOW - 2000, submittedAt: NOW - 1999, status: "failed", attempts: 1, cardIds: [],
    topicEffects: [], failedAt: NOW - 500, failureReason: "host_rejected",
    recovery: {
      annotations: [
        { question: "同锚点问题甲", anchor: { ...anchor } },
        { question: "同锚点问题乙", anchor: { ...anchor } },
      ],
    },
  };
  setAgentWithOutbox([failed]);
  const backend = createAnnotationBackend();
  const scope: Scope = { serverId: host.id, agentId: "a1", workspaceId: "w1" };
  const session = backend.registry.get(scope);

  const r1 = await mountCurated(backend.runtime);
  const first = await settleDrafts(session, scope, 2);
  await unmountStructure(r1);
  expect(first.map((draft: any) => draft.question).sort(), "同锚点 2 条不同问题批注必须全部无损恢复").toEqual(["同锚点问题甲", "同锚点问题乙"].sort());
  expect(first, "首轮恢复恰 2 条").toHaveLength(2);
  const idsAfterFirst = first.map((draft: any) => draft.id).sort();

  // Remount #1: no duplicate, no loss.
  const r2 = await mountCurated(backend.runtime);
  const second = await settleDrafts(session, scope, 2);
  await unmountStructure(r2);
  expect(second, "再次重挂载仍恰 2 条（无重复无丢失）").toHaveLength(2);
  expect(second.map((draft: any) => draft.id).sort()).toEqual(idsAfterFirst);
  expect(second.map((draft: any) => draft.question).sort()).toEqual(["同锚点问题甲", "同锚点问题乙"].sort());

  // Edit one of the two same-anchor questions.
  const targetA = second.find((draft: any) => draft.question === "同锚点问题甲")!;
  await act(async () => { await session.update(targetA.id, targetA.revision, "同锚点问题甲-已编辑"); });
  await act(async () => { await flush(64); });
  expect(session.store.drafts(scope), "编辑其中一条后仍为 2 条").toHaveLength(2);
  const r3 = await mountCurated(backend.runtime);
  const third = await settleDrafts(session, scope, 2);
  await unmountStructure(r3);
  expect(third, "编辑其中一条后重挂载仍恰 2 条且不重复恢复原问题甲").toHaveLength(2);
  expect(third.map((draft: any) => draft.id).sort()).toEqual(idsAfterFirst);
  expect(third.map((draft: any) => draft.question).sort()).toEqual(["同锚点问题甲-已编辑", "同锚点问题乙"].sort());

  // Edit BOTH same-anchor questions.
  const draftB = third.find((draft: any) => draft.question === "同锚点问题乙")!;
  const draftA2 = third.find((draft: any) => draft.question === "同锚点问题甲-已编辑")!;
  await act(async () => { await session.update(draftB.id, draftB.revision, "同锚点问题乙-也已编辑"); });
  await act(async () => { await flush(64); });
  const refreshedA = session.store.drafts(scope).find((draft: any) => draft.id === draftA2.id)!;
  await act(async () => { await session.update(refreshedA.id, refreshedA.revision, "同锚点问题甲-也已编辑"); });
  await act(async () => { await flush(64); });
  expect(session.store.drafts(scope), "全部问题文本编辑后仍为 2 条").toHaveLength(2);
  const r4 = await mountCurated(backend.runtime);
  const fourth = await settleDrafts(session, scope, 2);
  await unmountStructure(r4);
  expect(fourth, "全部编辑后重挂载仍恰 2 条（不重复恢复任何旧问题）").toHaveLength(2);
  expect(fourth.map((draft: any) => draft.id).sort()).toEqual(idsAfterFirst);
  expect(fourth.map((draft: any) => draft.question).sort()).toEqual(["同锚点问题甲-也已编辑", "同锚点问题乙-也已编辑"].sort());

  // One more plain remount after edits to prove idempotent steady state.
  const r5 = await mountCurated(backend.runtime);
  const fifth = await settleDrafts(session, scope, 2);
  await unmountStructure(r5);
  expect(fifth).toHaveLength(2);
  expect(fifth.map((draft: any) => draft.id).sort()).toEqual(idsAfterFirst);
});

test("R203-R2-STRUCT-MF03-PRUNE 部分剪除前面其他锚点导致序号移位后：同锚点 2 条剩余批注仍全部恢复、稳定不重复", async () => {
  const anchorX1 = { messageId: "msg-r2-x1", rowId: "rx1", start: 0, end: 2, quote: "X1引用", prefix: "", suffix: "" };
  const anchorX2 = { messageId: "msg-r2-x2", rowId: "rx2", start: 3, end: 5, quote: "X2引用", prefix: "p2", suffix: "s2" };
  const anchorA = { messageId: "msg-r2-a-same", rowId: "ra", start: 6, end: 11, quote: "A引用", prefix: "前A", suffix: "后A" };
  const failed: any = {
    jobId: "qj-1", order: 1, kind: "text", messageId: "m-r2-prune-failed",
    queuedPayloadText: "X1+X2+A1+A2 旧失败线缆", createdAt: NOW - 2000, submittedAt: NOW - 1999, status: "failed", attempts: 1, cardIds: [],
    topicEffects: [], failedAt: NOW - 500, failureReason: "host_rejected",
    recovery: {
      annotations: [
        { question: "X1旧问题-后续已被覆盖", anchor: { ...anchorX1 } },
        { question: "X2旧问题-后续已被覆盖", anchor: { ...anchorX2 } },
        { question: "同锚点剩余问题一", anchor: { ...anchorA } },
        { question: "同锚点剩余问题二", anchor: { ...anchorA } },
      ],
    },
  };
  const sentCoveringEarlierAnchors: any = {
    jobId: "qj-2", order: 2, kind: "text", messageId: "m-r2-prune-sent",
    createdAt: NOW - 300, submittedAt: NOW - 299, status: "sent", attempts: 0, cardIds: [], sentAt: NOW - 200,
    payloadHash: sha256Hex("仅重发 X1/X2 锚点的新线缆"),
    supersededAnnotationKeys: [qaAnnotationLocatorKey(anchorX1), qaAnnotationLocatorKey(anchorX2)],
  };
  const rawOutbox: any = { version: 1, agentId: "a1", nextSeq: 2, updatedAt: NOW, jobs: [failed, sentCoveringEarlierAnchors] };
  setAgentWithOutbox([failed, sentCoveringEarlierAnchors]);
  const backend = createAnnotationBackend();
  const scope: Scope = { serverId: host.id, agentId: "a1", workspaceId: "w1" };
  const session = backend.registry.get(scope);

  const r1 = await mountCurated(backend.runtime);
  const first = await settleDrafts(session, scope, 2);
  await unmountStructure(r1);
  expect(first, "前面 X1/X2 两个其他锚点被部分剪除后，剩余同锚点 A 的 2 条仍全部恢复").toHaveLength(2);
  expect(first.map((draft: any) => draft.question).sort()).toEqual(["同锚点剩余问题一", "同锚点剩余问题二"].sort());
  expect(first.some((draft: any) => draft.question.startsWith("X"))).toBe(false);
  expect(first.every((draft: any) => draft.anchor.messageId === anchorA.messageId && draft.anchor.rowId === anchorA.rowId)).toBe(true);
  const ids = first.map((draft: any) => draft.id).sort();

  // Remount from the same partially-pruned view: local occurrence counters stay stable -> no duplicates.
  const r2 = await mountCurated(backend.runtime);
  const second = await settleDrafts(session, scope, 2);
  await unmountStructure(r2);
  expect(second).toHaveLength(2);
  expect(second.map((draft: any) => draft.id).sort()).toEqual(ids);

  // Now feed the server-canonicalized projection (recovery already physically pruned to the two A annotations)
  // and remount again from fresh metadata: still exactly two drafts, same identities.
  const canonical = canonicalizeQaOutboxDoc(rawOutbox);
  const canonicalFailed: any = canonical.jobs.find((job: QaOutboxJob) => job.order === 1)!;
  expect(typeof canonicalFailed.recoveryTrimmedAt, "服务端已记录部分剪除").toBe("number");
  expect(canonicalFailed.recovery.annotations.map((item: any) => item.question)).toEqual(["同锚点剩余问题一", "同锚点剩余问题二"]);
  setAgentWithOutbox(canonical.jobs as any[]);
  const r3 = await mountCurated(backend.runtime);
  const third = await settleDrafts(session, scope, 2);
  await unmountStructure(r3);
  expect(third).toHaveLength(2);
  expect(third.map((draft: any) => draft.id).sort()).toEqual(ids);
  expect(third.map((draft: any) => draft.question).sort()).toEqual(["同锚点剩余问题一", "同锚点剩余问题二"].sort());
});
