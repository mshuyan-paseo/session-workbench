/**
 * R127 先红后绿回归（服务端契约）：
 * 问答面板「标已读即直接移除」——markRead 从 items/order 移除条目并保留 seq；
 * markAllRead 清空全部回答（含旧版 read:true 残留）并保留 seq；无文档/空 items 幂等零写；
 * remove RPC 兼容保留且与 markRead 共用同一移除逻辑；mark_unread 与 read/readAt schema 继续兼容；
 * 提示词/工具描述精准说明“用户标已读后该回答会从面板移除”。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakePaseo, createHarness } from "./helpers.ts";
import {
  QA_ANSWERS_METADATA_KEY, QA_ANSWERS_RPC_NAME, QA_ANSWERS_TOOL,
  buildQaAnswerPrompt, listQaAnswers, qaAnswerInputSchema, qaAnswersDocSchema,
  qaControlInputSchema, summarizeQaAnswers,
} from "../../shared/qa-answers.ts";

const QA_KEY = QA_ANSWERS_METADATA_KEY;
const QA_RPC = QA_ANSWERS_RPC_NAME;

async function loadServer(): Promise<any> {
  return await import("../../server/qa/index.ts") as any;
}

function answerInput(over: Record<string, unknown> = {}) {
  return {
    question: "为什么标已读就直接移除？",
    summary: "标已读代表用户已看完这条回答。",
    answer: "### 结论\n\n- **标已读即移除**：不再占用问答卡片。",
    detail: "### 依据\n\n- seq 单调递增，已删 ID 永不复用。",
    ...over,
  };
}

async function qaFixture(options: { now?: number } = {}) {
  const serverModule = await loadServer();
  const paseo = createFakePaseo();
  const harness = createHarness(paseo.api);
  let clock = options.now ?? 1_900_000_000_000;
  const cleanup = serverModule.createQaServer(harness.server, { now: () => clock });
  const opened = await harness.hooks.get("agent.open.before")!({
    request: {
      background: false, purpose: "interactive", labels: {}, appendSystemPrompt: [], tools: [],
      capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
    },
  }) as { tools: Array<{ name: string; description?: string; execute: (input: unknown, context: any) => Promise<any> }>; appendSystemPrompt?: string[] } | undefined;
  const tool = opened?.tools?.find(entry => entry.name === QA_ANSWERS_TOOL);
  const callTool = async (agentId: string, input: unknown) => {
    assert.ok(tool, `${QA_ANSWERS_TOOL} 必须已附着到交互式根会话`);
    const result = await tool!.execute(input, {
      agent: { id: agentId }, paseo: paseo.api, notifications: {}, signal: new AbortController().signal,
    }) as { text?: string; structuredContent?: any; isError?: boolean };
    const payload = result.structuredContent ?? (result.text ? JSON.parse(result.text) : {});
    return { ...payload, isError: result.isError ?? false } as any;
  };
  const callRpc = (input: unknown) => harness.handlers.get(QA_RPC)!(input, { paseo: paseo.api } as any);
  return {
    paseo, harness, opened, tool, clock: () => clock,
    advance(ms: number) { clock += ms; },
    callTool, callRpc, cleanup,
    async dispose() { await cleanup?.(); },
  };
}

function storedItem(n: number, patch: Record<string, unknown> = {}) {
  return {
    answerId: `qa-${n}`,
    question: `问题 ${n}`,
    answer: `回答 ${n}`,
    read: false,
    readAt: null,
    createdAt: n,
    updatedAt: n,
    ...patch,
  };
}

function storedDoc(agentId: string, entries: Array<Record<string, any>>, seqOverride?: number) {
  const items = Object.fromEntries(entries.map(item => [item.answerId, item]));
  const seqOf = (id: string) => Number(/(\d+)$/.exec(id)?.[1] ?? 0);
  const order = entries.slice().sort((a, b) => (b.updatedAt - a.updatedAt) || (seqOf(b.answerId) - seqOf(a.answerId))).map(item => item.answerId);
  return { version: 1, agentId, seq: seqOverride ?? Math.max(0, ...entries.map(item => seqOf(item.answerId))), order, items };
}

function storedQa(f: Awaited<ReturnType<typeof qaFixture>>): any {
  return f.paseo.agents.get("a1")!.metadata[QA_KEY] as any;
}

function seed(f: Awaited<ReturnType<typeof qaFixture>>, doc: unknown) {
  f.paseo.ensureRecord("a1").metadata[QA_KEY] = doc;
  f.paseo.calls.setMetadata.length = 0;
}

function rawBytes(f: Awaited<ReturnType<typeof qaFixture>>): string {
  return JSON.stringify(storedQa(f));
}

function assertOnlyQaKeyWrites(f: Awaited<ReturnType<typeof qaFixture>>) {
  for (const call of f.paseo.calls.setMetadata) {
    assert.equal(call.agentId, "a1");
    assert.deepEqual(Object.keys(call.patch), [QA_KEY], "只能写问答独占键");
  }
}

// ---------------------------------------------------------------------------
// S01/S02/S03：markRead 直接移除
// ---------------------------------------------------------------------------
test("R127-S01 markRead 未读项：从 items/order 直接移除并返回剩余计数与原 item，seq 不回退、后续发布绝不复用已删 ID", async () => {
  const f = await qaFixture();
  try {
    const t0 = f.clock();
    const p1 = await f.callTool("a1", answerInput({ question: "问题一", answer: "回答一", summary: undefined, detail: undefined }));
    f.advance(10);
    const p2 = await f.callTool("a1", answerInput({ question: "问题二", answer: "回答二", summary: undefined, detail: undefined }));
    f.advance(10);
    const p3 = await f.callTool("a1", answerInput({ question: "问题三", answer: "回答三", summary: undefined, detail: undefined }));
    assert.deepEqual([p1.answerId, p2.answerId, p3.answerId], ["qa-1", "qa-2", "qa-3"]);
    const before = storedQa(f);
    const existing3 = structuredClone(before.items["qa-3"]);
    assert.equal(existing3.read, false);
    assert.equal(existing3.readAt, null);
    const writesBefore = f.paseo.calls.setMetadata.length;

    // 删最高序号 qa-3：seq 保持 3，剩余 qa-2/qa-1 顺序不变。
    const read3 = await f.callRpc({ agentId: "a1", action: "mark_read", answerId: "qa-3" });
    assert.equal(read3.ok, true, JSON.stringify(read3));
    assert.equal(read3.unreadCount, 2, "剩余未读计数只统计 items 中仍在的回答");
    assert.equal(read3.totalCount, 2);
    assert.deepEqual(read3.item, existing3, "返回被移除前的原条目（不改成 read:true）");
    assert.equal(f.paseo.calls.setMetadata.length, writesBefore + 1, "标已读必须真实写盘移除");
    let doc = storedQa(f);
    assert.equal(Object.hasOwn(doc.items, "qa-3"), false, "items 不得保留 qa-3");
    assert.equal(doc.items["qa-3"], undefined);
    assert.deepEqual(doc.order, ["qa-2", "qa-1"]);
    assert.equal(doc.seq, 3, "seq 单调不回退");
    assert.deepEqual(Object.keys(doc.items).sort(), ["qa-1", "qa-2"]);
    assert.equal(qaAnswersDocSchema.safeParse(doc).success, true, "移除后的文档必须自洽");
    assertOnlyQaKeyWrites(f);

    // 再发布：必须分配 qa-4，绝不复用已删的 qa-3。
    f.advance(10);
    const p4 = await f.callTool("a1", answerInput({ question: "问题四", answer: "回答四", summary: undefined, detail: undefined }));
    assert.equal(p4.ok, true);
    assert.equal(p4.answerId, "qa-4", "后续新回答绝不复用已删除的 qa-3");
    assert.deepEqual([p4.unreadCount, p4.totalCount], [3, 3]);
    doc = storedQa(f);
    assert.equal(doc.seq, 4);
    assert.deepEqual(doc.order, ["qa-4", "qa-2", "qa-1"]);
    assert.equal(Object.hasOwn(doc.items, "qa-3"), false);

    // 删中间项 qa-2：仅移除该条并保持其余相对顺序。
    const existing2 = structuredClone(doc.items["qa-2"]);
    const read2 = await f.callRpc({ agentId: "a1", action: "mark_read", answerId: "qa-2" });
    assert.equal(read2.ok, true);
    assert.equal(read2.unreadCount, 2);
    assert.equal(read2.totalCount, 2);
    assert.deepEqual(read2.item, existing2);
    doc = storedQa(f);
    assert.deepEqual(doc.order, ["qa-4", "qa-1"]);
    assert.deepEqual(Object.keys(doc.items).sort(), ["qa-1", "qa-4"]);
    assert.equal(doc.seq, 4, "删除中间项 seq 仍不回退");
    assert.equal(doc.items["qa-1"].createdAt, t0);
    f.advance(10);
    const p5 = await f.callTool("a1", answerInput({ question: "问题五", answer: "回答五", summary: undefined, detail: undefined }));
    assert.equal(p5.answerId, "qa-5", "连续删除后新回答继续单调递增");
    assert.equal(storedQa(f).seq, 5);
    assertOnlyQaKeyWrites(f);
  } finally { await f.dispose(); }
});

test("R127-S02 markRead 旧版已读残留：不再只标 read/readAt 留存，直接移除且返回原已读 item，seq 保持", async () => {
  const f = await qaFixture();
  try {
    const legacyRead = storedItem(5, { question: "旧版已读问题", answer: "旧版已读回答", read: true, readAt: 1_800_000_000_500, createdAt: 1_800_000_000_100, updatedAt: 1_800_000_000_200 });
    const unread = storedItem(2, { read: false, readAt: null, createdAt: 1_800_000_000_300, updatedAt: 1_800_000_000_400 });
    f.paseo.ensureRecord("a1").metadata["other.module"] = { keep: "other" };
    seed(f, storedDoc("a1", [legacyRead, unread], 5));
    const beforeItem = structuredClone(legacyRead);
    const beforeOther = structuredClone(f.paseo.ensureRecord("a1").metadata["other.module"]);

    const res = await f.callRpc({ agentId: "a1", action: "mark_read", answerId: "qa-5" });
    assert.equal(res.ok, true, `旧已读残留标已读必须成功移除: ${JSON.stringify(res)}`);
    assert.equal(res.unreadCount, 1, "仅剩未读 qa-2：不能把旧已读算作未读或留存");
    assert.equal(res.totalCount, 1);
    assert.deepEqual(res.item, beforeItem, "原样返回旧版 read:true/readAt item");
    assert.equal(f.paseo.calls.setMetadata.length, 1, "旧已读也必须真实写盘删除，不得早退零写");
    const doc = storedQa(f);
    assert.equal(Object.hasOwn(doc.items, "qa-5"), false);
    assert.deepEqual(Object.keys(doc.items), ["qa-2"]);
    assert.deepEqual(doc.order, ["qa-2"]);
    assert.equal(doc.seq, 5, "删除旧残留不得回退 seq");
    assert.deepEqual(f.paseo.ensureRecord("a1").metadata["other.module"], beforeOther, "其他模块 metadata 不受影响");
    assert.equal(qaAnswersDocSchema.safeParse(doc).success, true);

    // 后续新回答取 seq+1=qa-6，绝不复用 qa-5。
    const p = await f.callTool("a1", answerInput({ question: "新问题", answer: "新回答", summary: undefined, detail: undefined }));
    assert.equal(p.answerId, "qa-6");
    assert.equal(storedQa(f).seq, 6);
    assert.deepEqual(storedQa(f).order, ["qa-6", "qa-2"]);
    assertOnlyQaKeyWrites(f);
  } finally { await f.dispose(); }
});

test("R127-S03 markRead 未知 answerId/无文档明确 ok:false 含「不存在」、零写盘、不制造空文档", async () => {
  const f = await qaFixture();
  try {
    // 无文档：明确失败、不创建 QA 文档。
    const noDoc = await f.callRpc({ agentId: "a1", action: "mark_read", answerId: "qa-1" });
    assert.equal(noDoc.ok, false, "无文档 mark_read 必须明确报错不静默成功");
    assert.equal(typeof noDoc.error, "string");
    assert.match(noDoc.error, /不存在/);
    assert.ok(noDoc.error.length <= 200);
    assert.equal(f.paseo.calls.setMetadata.length, 0, "无文档零写盘");
    assert.equal(f.paseo.ensureRecord("a1").metadata[QA_KEY], undefined, "绝不凭空制造空文档");

    const p = await f.callTool("a1", answerInput());
    assert.equal(p.ok, true);
    const before = rawBytes(f);
    const beforeCalls = f.paseo.calls.setMetadata.length;
    const missing = await f.callRpc({ agentId: "a1", action: "mark_read", answerId: "qa-999" });
    assert.equal(missing.ok, false, "未知 answerId 必须明确 ok:false");
    assert.equal(typeof missing.error, "string");
    assert.match(missing.error, /不存在/);
    assert.ok(missing.error.length <= 200);
    assert.equal(f.paseo.calls.setMetadata.length, beforeCalls, "未知 id 零写盘");
    assert.equal(rawBytes(f), before, "未知 id 原文档逐字节不变");
    assert.equal(Object.hasOwn(storedQa(f).items, "qa-1"), true, "原回答仍在");
    assert.equal(storedQa(f).order[0], "qa-1");
  } finally { await f.dispose(); }
});

// ---------------------------------------------------------------------------
// S04：remove 兼容且与 markRead 同逻辑
// ---------------------------------------------------------------------------
test("R127-S04 remove RPC 兼容保留且与 markRead 同逻辑：结果/计数/seq/item 一致，未知 id 明确报错零写盘", async () => {
  const sharedDoc = storedDoc("a1", [
    storedItem(1, { updatedAt: 100, read: false, readAt: null }),
    storedItem(2, { updatedAt: 200, read: true, readAt: 150 }),
    storedItem(3, { updatedAt: 300, read: false, readAt: null }),
  ], 7);
  const outcomes: Array<{ result: any; doc: any; docBytes: string; writes: number }> = [];
  for (const action of ["remove", "mark_read"] as const) {
    const f = await qaFixture({ now: 1_900_000_000_999 });
    try {
      f.paseo.ensureRecord("a1").metadata["other.module"] = { untouched: true };
      seed(f, structuredClone(sharedDoc));
      const res = await f.callRpc({ agentId: "a1", action, answerId: "qa-2" });
      outcomes.push({ result: res, doc: structuredClone(storedQa(f)), docBytes: rawBytes(f), writes: f.paseo.calls.setMetadata.length });
      assert.equal(res.ok, true, `${action}: ${JSON.stringify(res)}`);
      assert.equal(res.unreadCount, 2);
      assert.equal(res.totalCount, 2);
      assert.deepEqual(res.item, storedItem(2, { updatedAt: 200, read: true, readAt: 150 }), `${action} 返回原 item`);
      assert.equal(res.markedUpdatedAt, 200, `${action} 显式回执权威 updatedAt 水位`);
      assert.deepEqual(res.markedVersions, { "qa-2": { createdAt: 2, updatedAt: 200, read: true } }, `${action} 显式回执权威版本表`);
      assert.equal(f.paseo.calls.setMetadata.length, 1);
      assert.deepEqual(Object.keys(res).sort(), ["item", "markedUpdatedAt", "markedVersions", "ok", "totalCount", "unreadCount"], `${action} 回执字段一致`);
      assert.deepEqual(storedQa(f).order, ["qa-3", "qa-1"]);
      assert.equal(storedQa(f).seq, 7, "seq 保留");
      assert.equal(Object.hasOwn(storedQa(f).items, "qa-2"), false);
      assert.deepEqual(f.paseo.ensureRecord("a1").metadata["other.module"], { untouched: true });
      assert.equal(qaAnswersDocSchema.safeParse(storedQa(f)).success, true);
      assertOnlyQaKeyWrites(f);
    } finally { await f.dispose(); }
  }
  assert.deepEqual(outcomes[0]!.result, outcomes[1]!.result, "remove 与 mark_read 回执完全一致");
  assert.deepEqual(outcomes[0]!.doc, outcomes[1]!.doc, "remove 与 mark_read 落盘文档完全一致");
  assert.equal(outcomes[0]!.docBytes, outcomes[1]!.docBytes);
  assert.equal(outcomes[0]!.writes, outcomes[1]!.writes);

  // remove 未知 id 同样明确报错且零写盘。
  const missingFixture = await qaFixture();
  try {
    seed(missingFixture, structuredClone(sharedDoc));
    const before = rawBytes(missingFixture);
    const missing = await missingFixture.callRpc({ agentId: "a1", action: "remove", answerId: "qa-404" });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /不存在/);
    assert.equal(missingFixture.paseo.calls.setMetadata.length, 0);
    assert.equal(rawBytes(missingFixture), before);
  } finally { await missingFixture.dispose(); }
});

// ---------------------------------------------------------------------------
// S05/S06：markAllRead 清空全部并保留 seq；空态幂等零写
// ---------------------------------------------------------------------------
test("R127-S05 markAllRead 清空全部回答含旧版 read:true 残留：items/order 归零、seq 保持不回退，后续发布取 seq+1", async () => {
  const f = await qaFixture();
  try {
    f.paseo.ensureRecord("a1").metadata["other.module"] = { keep: "other" };
    f.paseo.ensureRecord("a1").metadata["session-workbench-choices"] = { keep: "choices" };
    const beforeOther = structuredClone(f.paseo.ensureRecord("a1").metadata);
    const mixed = storedDoc("a1", [
      storedItem(2, { updatedAt: 200, read: false, readAt: null }),
      storedItem(4, { updatedAt: 400, read: true, readAt: 350 }),
      storedItem(5, { updatedAt: 500, read: true, readAt: 450 }),
    ], 5);
    seed(f, structuredClone(mixed));
    const res = await f.callRpc({ agentId: "a1", action: "mark_all_read" });
    assert.deepEqual(res, {
      ok: true, unreadCount: 0, totalCount: 0,
      markedVersions: {
        "qa-2": { createdAt: 2, updatedAt: 200, read: false },
        "qa-4": { createdAt: 4, updatedAt: 400, read: true },
        "qa-5": { createdAt: 5, updatedAt: 500, read: true },
      },
    }, "markAllRead 清空后计数归零，并回执本次实际清空条目的权威版本表");
    assert.equal(f.paseo.calls.setMetadata.length, 1, "有残留必须写盘一次");
    const doc = storedQa(f);
    assert.deepEqual(doc, { version: 1, agentId: "a1", seq: 5, order: [], items: {} }, "items/order 清空、seq 原样保留");
    assert.equal(Object.keys(doc.items).length, 0, "旧版 read:true 残留也一并清空");
    assert.deepEqual(f.paseo.ensureRecord("a1").metadata["other.module"], beforeOther["other.module"]);
    assert.deepEqual(f.paseo.ensureRecord("a1").metadata["session-workbench-choices"], beforeOther["session-workbench-choices"]);
    assert.equal(qaAnswersDocSchema.safeParse(doc).success, true);
    assertOnlyQaKeyWrites(f);

    // 再次 mark_all_read：已是空 items，零写返回精确零。
    const again = await f.callRpc({ agentId: "a1", action: "mark_all_read" });
    assert.deepEqual(again, { ok: true, unreadCount: 0, totalCount: 0, markedVersions: {} });
    assert.equal(f.paseo.calls.setMetadata.length, 1, "已清空后重复调用零冗余写入");

    // 后续新回答必须从 seq+1 开始，绝不复用 qa-1..qa-5 中任何已删 ID。
    f.advance(100);
    const p = await f.callTool("a1", answerInput({ question: "清空后的新回答", answer: "新正文", summary: undefined, detail: undefined }));
    assert.equal(p.ok, true);
    assert.equal(p.answerId, "qa-6", "清空后新回答取原 seq+1，绝不复用已删 ID");
    assert.deepEqual([p.unreadCount, p.totalCount], [1, 1]);
    const after = storedQa(f);
    assert.equal(after.seq, 6);
    assert.deepEqual(after.order, ["qa-6"]);
    assert.deepEqual(Object.keys(after.items), ["qa-6"]);
    assert.equal(f.paseo.calls.setMetadata.length, 2);
    assertOnlyQaKeyWrites(f);
  } finally { await f.dispose(); }
});

test("R127-S06 markAllRead 无文档/空 items 幂等零写并返回精确零计数；有旧已读残留时必须写一次清空，再次调用零写", async () => {
  // 1) 无文档：精确零计数、零写、不制造空文档。
  const noDoc = await qaFixture();
  try {
    const res = await noDoc.callRpc({ agentId: "a1", action: "mark_all_read" });
    assert.deepEqual(res, { ok: true, unreadCount: 0, totalCount: 0, markedVersions: {} });
    assert.equal(noDoc.paseo.calls.setMetadata.length, 0);
    assert.equal(noDoc.paseo.ensureRecord("a1").metadata[QA_KEY], undefined);
  } finally { await noDoc.dispose(); }

  // 2) 已有文档但 items 本身为空（seq 可为历史高水位）：幂等零写，原文档不变。
  const empty = await qaFixture();
  try {
    const emptyDoc = { version: 1, agentId: "a1", seq: 7, order: [], items: {} };
    seed(empty, emptyDoc);
    const before = rawBytes(empty);
    const res = await empty.callRpc({ agentId: "a1", action: "mark_all_read" });
    assert.deepEqual(res, { ok: true, unreadCount: 0, totalCount: 0, markedVersions: {} });
    assert.equal(empty.paseo.calls.setMetadata.length, 0, "items 为空时零写入");
    assert.equal(rawBytes(empty), before);
    assert.equal(storedQa(empty).seq, 7, "空文档 seq 高水位保持");
  } finally { await empty.dispose(); }

  // 3) 仅旧版 read:true 残留（无任何未读）：旧代码会零写留存并返回 totalCount>0；新契约必须写一次清空。
  const legacy = await qaFixture();
  try {
    const legacyDoc = storedDoc("a1", [
      storedItem(1, { updatedAt: 100, read: true, readAt: 90 }),
      storedItem(3, { updatedAt: 300, read: true, readAt: 250 }),
    ], 3);
    seed(legacy, legacyDoc);
    const first = await legacy.callRpc({ agentId: "a1", action: "mark_all_read" });
    assert.deepEqual(first, {
      ok: true, unreadCount: 0, totalCount: 0,
      markedVersions: {
        "qa-1": { createdAt: 1, updatedAt: 100, read: true },
        "qa-3": { createdAt: 3, updatedAt: 300, read: true },
      },
    }, "旧已读残留清空后必须返回零计数并回执全部实际删除条目的权威版本");
    assert.equal(legacy.paseo.calls.setMetadata.length, 1, "仅旧已读残留也必须真实写盘清空一次");
    assert.deepEqual(storedQa(legacy), { version: 1, agentId: "a1", seq: 3, order: [], items: {} });
    const second = await legacy.callRpc({ agentId: "a1", action: "mark_all_read" });
    assert.deepEqual(second, { ok: true, unreadCount: 0, totalCount: 0, markedVersions: {} });
    assert.equal(legacy.paseo.calls.setMetadata.length, 1, "清空后再次调用零写");
    const p = await legacy.callTool("a1", answerInput({ question: "旧库清空后新问题", answer: "新回答正文", summary: undefined, detail: undefined }));
    assert.equal(p.answerId, "qa-4", "旧库 seq=3 清空后新回答取 qa-4");
    assert.equal(storedQa(legacy).seq, 4);
  } finally { await legacy.dispose(); }
});

// ---------------------------------------------------------------------------
// S07/S08：mark_unread 与 read/readAt schema 兼容
// ---------------------------------------------------------------------------
test("R127-S07 mark_unread 兼容保留：旧 read:true 残留翻回未读清 readAt 且不改 updatedAt、未读幂等零写、未知 id 明确报错", async () => {
  const f = await qaFixture({ now: 1_900_000_000_777 });
  try {
    const readLegacy = storedItem(1, { updatedAt: 2_000, read: true, readAt: 1_500 });
    const unread = storedItem(2, { updatedAt: 1_000, read: false, readAt: null });
    seed(f, storedDoc("a1", [readLegacy, unread], 2));
    const res = await f.callRpc({ agentId: "a1", action: "mark_unread", answerId: "qa-1" });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.unreadCount, 2);
    assert.equal(res.totalCount, 2);
    assert.deepEqual(res.item, { ...readLegacy, read: false, readAt: null });
    assert.equal(f.paseo.calls.setMetadata.length, 1);
    let doc = storedQa(f);
    assert.equal(doc.items["qa-1"].read, false);
    assert.equal(doc.items["qa-1"].readAt, null);
    assert.equal(doc.items["qa-1"].updatedAt, 2_000, "读态切换不修改 updatedAt");
    assert.deepEqual(doc.order, ["qa-1", "qa-2"], "读态切换不改变排序");
    assert.equal(doc.seq, 2);

    // 已未读再标未读：幂等零写。
    const again = await f.callRpc({ agentId: "a1", action: "mark_unread", answerId: "qa-1" });
    assert.equal(again.ok, true);
    assert.deepEqual([again.unreadCount, again.totalCount], [2, 2]);
    assert.equal(f.paseo.calls.setMetadata.length, 1, "已未读幂等零写");
    const other = await f.callRpc({ agentId: "a1", action: "mark_unread", answerId: "qa-2" });
    assert.equal(other.ok, true);
    assert.deepEqual([other.unreadCount, other.totalCount], [2, 2]);
    assert.equal(f.paseo.calls.setMetadata.length, 1, "原本未读项标未读幂等零写");

    const missing = await f.callRpc({ agentId: "a1", action: "mark_unread", answerId: "qa-404" });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /不存在/);
    assert.equal(f.paseo.calls.setMetadata.length, 1);
    doc = storedQa(f);
    assert.equal(doc.items["qa-1"].read, false);
  } finally { await f.dispose(); }
});

test("R127-S08 滚动升级兼容契约：read/readAt 旧文档与 tool/control schema 保持可读可用，已读旧条目可被 mark_read/mark_all_read 清除", async () => {
  // 数据 schema / 入参 schema：字段与四动作集合保持原样。
  const legacyDoc = storedDoc("a1", [storedItem(1, { updatedAt: 2_000, read: true, readAt: 1_500 })], 1);
  const parsed = qaAnswersDocSchema.safeParse(legacyDoc);
  assert.equal(parsed.success, true, "旧版 read:true 文档必须继续通过 schema");
  assert.equal(parsed.success ? parsed.data.items["qa-1"].read : null, true);
  assert.equal(parsed.success ? parsed.data.items["qa-1"].readAt : null, 1_500);
  assert.deepEqual(summarizeQaAnswers(legacyDoc, "a1"), { totalAnswers: 1, unreadCount: 0 }, "旧已读残留汇总仍可读");
  assert.equal(listQaAnswers(legacyDoc, "a1").length, 1);

  // tool 入参 schema 保持：未知字段仍拒绝，既有 answerId 更新入参仍接受。
  assert.equal(qaAnswerInputSchema.safeParse(answerInput()).success, true);
  assert.equal(qaAnswerInputSchema.safeParse({ ...answerInput(), answerId: "qa-1" }).success, true);
  assert.equal(qaAnswerInputSchema.safeParse({ ...answerInput(), read: false }).success, false, "未知字段仍整单拒绝");
  // control schema 四动作保持兼容：旧端仍可发送 mark_unread/remove 等。
  for (const input of [
    { agentId: "a1", action: "mark_read", answerId: "qa-1" },
    { agentId: "a1", action: "mark_unread", answerId: "qa-1" },
    { agentId: "a1", action: "mark_all_read" },
    { agentId: "a1", action: "remove", answerId: "qa-1" },
  ]) {
    assert.equal(qaControlInputSchema.safeParse(input).success, true, `控制 schema 必须继续接受 ${JSON.stringify(input)}`);
  }
  assert.equal(qaControlInputSchema.safeParse({ agentId: "a1", action: "purge_all" }).success, false);

  // 真实服务：旧 read:true 条目可被 publish 原位更新重标未读，也可被 mark_read 直接清除；混合旧数据可被 mark_all_read 清空。
  const f = await qaFixture();
  try {
    seed(f, structuredClone(legacyDoc));
    f.advance(50);
    const updated = await f.callTool("a1", answerInput({ answerId: "qa-1", question: "升级后原位补充", answer: "升级后新正文", summary: undefined, detail: undefined }));
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.equal(updated.created, false);
    assert.equal(updated.answerId, "qa-1");
    assert.deepEqual([updated.unreadCount, updated.totalCount], [1, 1]);
    let doc = storedQa(f);
    assert.equal(doc.items["qa-1"].read, false, "旧已读原位更新后重标未读");
    assert.equal(doc.items["qa-1"].readAt, null);
    assert.equal(doc.items["qa-1"].updatedAt, f.clock(), "原位更新 updatedAt 推进");
    assert.equal(doc.items["qa-1"].createdAt, 1, "createdAt 稳定");
    assert.equal(doc.seq, 1, "原位更新不递增 seq");

    f.advance(50);
    const removed = await f.callRpc({ agentId: "a1", action: "mark_read", answerId: "qa-1" });
    assert.equal(removed.ok, true);
    assert.deepEqual([removed.unreadCount, removed.totalCount], [0, 0]);
    doc = storedQa(f);
    assert.deepEqual(doc, { version: 1, agentId: "a1", seq: 1, order: [], items: {} });

    // 再播种混合旧数据，验证 mark_all_read 清除。
    seed(f, storedDoc("a1", [
      storedItem(2, { updatedAt: 200, read: false, readAt: null }),
      storedItem(3, { updatedAt: 300, read: true, readAt: 250 }),
    ], 3));
    const cleared = await f.callRpc({ agentId: "a1", action: "mark_all_read" });
    assert.deepEqual(cleared, {
      ok: true, unreadCount: 0, totalCount: 0,
      markedVersions: {
        "qa-2": { createdAt: 2, updatedAt: 200, read: false },
        "qa-3": { createdAt: 3, updatedAt: 300, read: true },
      },
    });
    assert.deepEqual(storedQa(f), { version: 1, agentId: "a1", seq: 3, order: [], items: {} });
  } finally { await f.dispose(); }
});

// ---------------------------------------------------------------------------
// S09：提示词/工具描述/注释同步
// ---------------------------------------------------------------------------
test("R127-S09 提示词/工具描述/注释同步：明确用户标已读后回答从面板移除，保留既有禁止项与精炼上限", async () => {
  const REMOVED_PHRASE = "用户标已读后该回答会从面板移除";
  const qaPrompt = buildQaAnswerPrompt([QA_ANSWERS_TOOL]);
  assert.ok(qaPrompt, "附着 publish_qa_answer 时必须注入 QA 规范");
  assert.ok(qaPrompt.includes(REMOVED_PHRASE), `QA 系统提示词必须明确「${REMOVED_PHRASE}」: ${qaPrompt}`);
  assert.equal(qaPrompt.includes("供用户随时回看"), false, "不得再暗示标已读后留在面板供长期回看");
  assert.ok(qaPrompt.split("\n").length <= 5, `QA 规范仍 ≤5 行，实际 ${qaPrompt.split("\n").length}`);
  assert.ok(qaPrompt.length <= 700, `QA 规范仍精炼 ≤700 字，实际 ${qaPrompt.length}`);
  for (const token of [
    QA_ANSWERS_TOOL, "明确提问", "原理", "取舍", "方案对比", "聊天批注", "极简 Markdown",
    "小标题", "短列表", "少量加粗", "宽表格", "大段原始日志", "常规派单汇报", "子会话回调",
    "执行确认", "非问答", "子会话", "仅交互式顶层根会话", "待确认卡", "waiting",
    "request_user_choices", "answerId", "summary", "detail",
  ]) {
    assert.ok(qaPrompt.includes(token), `既有 QA 规范约束不得丢失「${token}」`);
  }

  const f = await qaFixture();
  try {
    const description = String(f.tool?.description ?? "");
    assert.ok(description.includes(REMOVED_PHRASE), `publish_qa_answer 工具描述必须明确「${REMOVED_PHRASE}」: ${description}`);
    assert.equal(description.includes("供随时回看"), false, "工具描述不得再暗示标已读后留在面板供长期回看");
    for (const token of [
      QA_ANSWERS_TOOL, "明确提问", "原理", "取舍", "方案对比", "聊天批注", "极简 Markdown",
      "派单汇报", "子会话", "waiting", "request_user_choices", "answerId",
    ]) {
      assert.ok(description.includes(token), `工具描述既有约束不得丢失「${token}」`);
    }
  } finally { await f.dispose(); }

  // 注释/文档字符串同步：共享契约与服务源码不得残留旧“标已读写 readAt 留存”表述，明确标已读即移除。
  const here = dirname(fileURLToPath(import.meta.url));
  const sharedSource = readFileSync(resolve(here, "../../shared/qa-answers.ts"), "utf8");
  const serviceSource = readFileSync(resolve(here, "../../server/qa/service.ts"), "utf8");
  const toolSource = readFileSync(resolve(here, "../../server/qa/agent-tools.ts"), "utf8");
  assert.equal(sharedSource.includes("标已读写 readAt"), false, "shared 旧注释必须更新");
  assert.equal(sharedSource.includes("供用户随时回看"), false, "shared 提示词旧表述必须更新");
  assert.ok(sharedSource.includes("标已读") && sharedSource.includes("移除"), "shared 注释需说明标已读即移除");
  assert.equal(serviceSource.includes("已读幂等零写"), false, "service 旧 markRead 注释必须更新");
  assert.ok(serviceSource.includes("标已读") && serviceSource.includes("移除"), "service 注释需说明标已读即移除");
  assert.equal(toolSource.includes("供随时回看"), false, "agent-tools 旧描述必须更新");
  assert.ok(toolSource.includes(REMOVED_PHRASE), "agent-tools 描述需写明标已读即移除");
});
