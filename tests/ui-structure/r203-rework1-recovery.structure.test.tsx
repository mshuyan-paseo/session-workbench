import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { QaCuratedFocusScreen } from "../../client/qa/qa-curated-focus";
import {
  QA_CONTROL_RPC_NAME, QA_STATE_METADATA_KEY, QA_TOPICS_METADATA_KEY, deriveReview,
  isQaOutboxFailedCompensatedByOlderSent, qaAnnotationLocatorKey, resolveQaOutboxRecovery,
  type QaDoc, type QaOutboxJob, type QaTopic,
} from "../../shared/qa-contract";
import { SessionRegistry } from "../../client/annotations/sessions";
import { AnnotationStore } from "../../shared/store";
import { scopeKey, type Scope } from "../../shared/model";
import { createEditorController } from "../../client/annotations/editor-state";
import { AttachmentSync } from "../../shared/attachment";
import { createToastBridge } from "../../client/annotations/toast-bridge";
import { sha256Hex } from "../../shared/sha256";

/**
 * R203 rework #1 client-side recovery wiring (real QaCuratedFocusScreen + real annotation runtime store):
 *  - slim sent annotation locator keys suppress old failed annotation rehydration on remount;
 *  - partially compensated failed recovery restores ONLY the uncovered annotation and never covered followText;
 *  - MF-04 legacy sent payloadHash backfill still suppresses a later locally-failed retry via older-sent compensation.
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
const host = { id: "host-r203-r1", label: "Host R203 Rework1" } as any;
const NOW = Date.now();

beforeEach(() => { resetHarness(); });

function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title: `R203 返工批注恢复 ${seq}`, createdAt: NOW - 5000 + seq, updatedAt: NOW - 1000 + seq,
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
    return { raw: rawByKey.get(key) ?? emptyRaw, epoch: "r203-r1-structure", seq };
  };
  const registry = new SessionRegistry(call, () => () => {});
  const runtime: any = {
    instanceId: "sw-r203-r1-structure",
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
        rounds: [{ turnId: "t-qa1", blocks: [{ kind: "text", role: "assistant", text: "R203 返工恢复正文" }] }],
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

test("R203-R1-STRUCT-MF03 重开专注页：slim sent 极简锚点键消解旧 failed 批注，零旧批注草稿回灌且 sent 不含 question/quote", async () => {
  const oldAnchor = { messageId: "msg-struct", rowId: "", start: 2, end: 6, quote: "旧引用", prefix: "旧前", suffix: "旧后" };
  const failed: any = {
    jobId: "qj-1", order: 1, kind: "text", messageId: "m-failed-annotation",
    queuedPayloadText: "旧失败线缆", createdAt: NOW - 2000, submittedAt: NOW - 1999, status: "failed", attempts: 1, cardIds: [],
    topicEffects: [], failedAt: NOW - 500, failureReason: "host_rejected",
    recovery: { annotations: [{ question: "旧批注问题不得回灌", anchor: oldAnchor }] },
  };
  const sent: any = {
    jobId: "qj-2", order: 2, kind: "text", messageId: "m-sent-edited-annotation",
    createdAt: NOW - 300, submittedAt: NOW - 299, status: "sent", attempts: 0, cardIds: [], sentAt: NOW - 200,
    payloadHash: sha256Hex("编辑后重新发送的新线缆"), supersededAnnotationKeys: [qaAnnotationLocatorKey(oldAnchor)],
  };
  // The raw fixture mimics metadata delivered to a client before any server canonical rewrite.
  expect(JSON.stringify(sent)).not.toContain("旧批注问题");
  setAgentWithOutbox([failed, sent]);
  const backend = createAnnotationBackend();
  const r = await mountCurated(backend.runtime);
  const scope: Scope = { serverId: host.id, agentId: "a1", workspaceId: "w1" };
  const drafts = backend.registry.get(scope).store.drafts(scope);
  expect(drafts, "已由 slim sent 极简锚点键覆盖的旧批注绝不回灌").toHaveLength(0);
  expect(inputOf(r.root).props.value, "仅含旧批注的已消解失败稿也不回灌旧正文").toBe("");
  await unmountStructure(r);
});

test("R203-R1-STRUCT-MF02 部分补偿：重开专注页仅恢复未覆盖批注 B，已覆盖 followText 与批注 A 不回灌", async () => {
  const annA = { question: "已覆盖批注 A 问题", anchor: { messageId: "msg-part", rowId: "ra", start: 0, end: 2, quote: "A引用", prefix: "", suffix: "" } };
  const annB = { question: "未覆盖批注 B 必须恢复", anchor: { messageId: "msg-part", rowId: "rb", start: 8, end: 11, quote: "B引用", prefix: "前B", suffix: "后B" } };
  const followText = "已被成功重发覆盖的旧正文不应回灌";
  const failed: any = {
    jobId: "qj-1", order: 1, kind: "text", messageId: "m-failed-partial", followTopicId: "qa-1",
    queuedPayloadText: "旧原始线缆A+B", createdAt: NOW - 2000, submittedAt: NOW - 1999, status: "failed", attempts: 1, cardIds: [],
    topicEffects: [], failedAt: NOW - 500, failureReason: "host_rejected",
    recovery: { followText, annotations: [annA, annB] },
  };
  const sent: any = {
    jobId: "qj-2", order: 2, kind: "text", messageId: "m-sent-partial-A", followTopicId: "qa-1",
    createdAt: NOW - 300, submittedAt: NOW - 299, status: "sent", attempts: 0, cardIds: [], sentAt: NOW - 200,
    payloadHash: sha256Hex("重发A的新线缆"), recoveryFollowTextHash: sha256Hex(followText),
    supersededAnnotationKeys: [qaAnnotationLocatorKey(annA.anchor)],
  };
  setAgentWithOutbox([failed, sent]);
  const backend = createAnnotationBackend();
  const r = await mountCurated(backend.runtime);
  const scope: Scope = { serverId: host.id, agentId: "a1", workspaceId: "w1" };
  await act(async () => { await flush(48); });
  const drafts = backend.registry.get(scope).store.drafts(scope);
  expect(drafts.map(draft => draft.question), "仅恢复未覆盖的批注 B，已覆盖的批注 A 零回灌").toEqual(["未覆盖批注 B 必须恢复"]);
  expect(inputOf(r.root).props.value, "已覆盖的 followText 不回灌").toBe("");
  await unmountStructure(r);
});

test("R203-R1-STRUCT-MF04 旧胖 sent 回填 payloadHash 后：更早同键 sent 证据抑制更晚 failed 稿回灌，独立失败稿仍恢复", async () => {
  const text = "旧胖 sent 缺 payloadHash 也要抑制更晚失败稿";
  const messageId = "session-workbench:qa:follow:qa-1:legacy-sent-missing-hash";
  const olderSent: any = {
    jobId: "qj-1", order: 1, kind: "text", messageId,
    createdAt: NOW - 2000, submittedAt: NOW - 1999, status: "sent", attempts: 0, cardIds: [], sentAt: NOW - 1800,
    payloadHash: sha256Hex(text),
  };
  const laterFailedCompensated: any = {
    jobId: "qj-2", order: 2, kind: "text", messageId,
    queuedPayloadText: text, createdAt: NOW - 1000, submittedAt: NOW - 999, status: "failed", attempts: 1, cardIds: [],
    topicEffects: [], failedAt: NOW - 500, failureReason: "host_rejected", recovery: { followText: text },
  };
  // Control: unrelated independent failed draft must still rehydrate.
  const independentText = "独立真实失败稿必须完整恢复";
  const independentFailed: any = {
    jobId: "qj-3", order: 3, kind: "text", messageId: "m-independent-failed",
    queuedPayloadText: independentText, createdAt: NOW - 900, submittedAt: NOW - 899, status: "failed", attempts: 1, cardIds: [],
    topicEffects: [], failedAt: NOW - 400, failureReason: "host_rejected", recovery: { followText: independentText },
  };
  expect(isQaOutboxFailedCompensatedByOlderSent(laterFailedCompensated as QaOutboxJob, [olderSent, laterFailedCompensated] as QaOutboxJob[])).toBe(true);
  expect(resolveQaOutboxRecovery(laterFailedCompensated as QaOutboxJob, [olderSent, laterFailedCompensated, independentFailed] as QaOutboxJob[], { includeUnsent: true }).recovery).toEqual({ followText: text });
  setAgentWithOutbox([olderSent, laterFailedCompensated, independentFailed]);
  const backend = createAnnotationBackend();
  const r = await mountCurated(backend.runtime);
  const value = inputOf(r.root).props.value;
  expect(value, "被更早同键同载荷 sent 补偿的 failed 稿绝不回灌").not.toContain(text);
  expect(value, "独立未补偿失败稿仍 100% 恢复").toBe(independentText);
  await unmountStructure(r);
});

test("R203-R1-STRUCT-MF02-EDIT 同话题编辑后重发成功：重开专注页绝不复活编辑前旧正文，仅批注重发则保留未发正文", async () => {
  const editedOld = "编辑前的旧失败正文-绝不复活";
  const failedEdited: any = {
    jobId: "qj-1", order: 1, kind: "text", messageId: "m-failed-edit-follow", followTopicId: "qa-1",
    queuedPayloadText: editedOld, createdAt: NOW - 2000, submittedAt: NOW - 1999, status: "failed", attempts: 1, cardIds: [],
    topicEffects: [], failedAt: NOW - 500, failureReason: "host_rejected", recovery: { followText: editedOld },
  };
  const sentEdited: any = {
    jobId: "qj-2", order: 2, kind: "text", messageId: "m-sent-edit-follow", followTopicId: "qa-1",
    createdAt: NOW - 300, submittedAt: NOW - 299, status: "sent", attempts: 0, cardIds: [], sentAt: NOW - 200,
    payloadHash: sha256Hex("编辑后的新正文"), recoveryFollowTextHash: sha256Hex("编辑后的新正文"),
  };
  setAgentWithOutbox([failedEdited, sentEdited]);
  const backend1 = createAnnotationBackend();
  const r1 = await mountCurated(backend1.runtime);
  expect(inputOf(r1.root).props.value, "同话题编辑后重发成功，旧正文绝不复活").toBe("");
  await unmountStructure(r1);

  // Control: annotation-only resend on same topic (no followText) must still restore uncovered followText.
  resetHarness();
  const ann = { question: "仅重发批注", anchor: { messageId: "msg-ann-only", rowId: "", start: 0, end: 2, quote: "引用", prefix: "", suffix: "" } };
  const keepFollow = "仅批注重发时必须保留的未发正文";
  const failedMixed: any = {
    jobId: "qj-3", order: 3, kind: "text", messageId: "m-failed-mixed", followTopicId: "qa-1",
    queuedPayloadText: keepFollow, createdAt: NOW - 2000, submittedAt: NOW - 1999, status: "failed", attempts: 1, cardIds: [],
    topicEffects: [], failedAt: NOW - 500, failureReason: "host_rejected", recovery: { followText: keepFollow, annotations: [ann] },
  };
  const sentAnnOnly: any = {
    jobId: "qj-4", order: 4, kind: "text", messageId: "m-sent-ann-only", followTopicId: "qa-1",
    createdAt: NOW - 300, submittedAt: NOW - 299, status: "sent", attempts: 0, cardIds: [], sentAt: NOW - 200,
    payloadHash: sha256Hex("仅批注线缆"), supersededAnnotationKeys: [qaAnnotationLocatorKey(ann.anchor)],
  };
  setAgentWithOutbox([failedMixed, sentAnnOnly]);
  const backend2 = createAnnotationBackend();
  const r2 = await mountCurated(backend2.runtime);
  const scope: Scope = { serverId: host.id, agentId: "a1", workspaceId: "w1" };
  expect(backend2.registry.get(scope).store.drafts(scope), "已覆盖批注不回灌").toHaveLength(0);
  expect(inputOf(r2.root).props.value, "同话题仅批注重发不得抹掉未发 followText").toBe(keepFollow);
  await unmountStructure(r2);
});
