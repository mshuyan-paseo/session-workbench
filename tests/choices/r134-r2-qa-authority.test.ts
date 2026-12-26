import test from "node:test";
import assert from "node:assert/strict";
import { createFakePaseo, createHarness } from "./helpers.ts";
import { QA_ANSWERS_METADATA_KEY, QA_ANSWERS_RPC_NAME } from "../../shared/qa-answers.ts";

/**
 * R134 r2 / D2：QA mark_read / mark_all_read 回执必须显式携带本次实际删除的权威版本水位
 * （markedUpdatedAt / markedVersions），客户端据此对并发原位更新后真正被删的 v2 写 tombstone，
 * 而不是依赖发起 RPC 时的旧前端闭包版本。
 */

const QA_KEY = QA_ANSWERS_METADATA_KEY;
const QA_RPC = QA_ANSWERS_RPC_NAME;

async function qaFixture() {
  const serverModule = await import("../../server/qa/index.ts") as any;
  const paseo = createFakePaseo();
  const harness = createHarness(paseo.api);
  let clock = 1_900_000_000_000;
  const cleanup = serverModule.createQaServer(harness.server, { now: () => clock });
  const callRpc = (input: unknown) => harness.handlers.get(QA_RPC)!(input, { paseo: paseo.api } as any);
  return { paseo, harness, callRpc, cleanup, async dispose() { await cleanup?.(); } };
}

function item(n: number, patch: Record<string, unknown> = {}) {
  return {
    answerId: `qa-${n}`, question: `问题 ${n}`, answer: `回答 ${n}`,
    read: false, readAt: null, createdAt: n * 1000, updatedAt: n * 1000, ...patch,
  };
}
function doc(agentId: string, items: Array<Record<string, any>>) {
  const map = Object.fromEntries(items.map(entry => [entry.answerId, entry]));
  return {
    version: 1, agentId, seq: Math.max(0, ...items.map(entry => Number(/(\d+)$/.exec(entry.answerId)?.[1] ?? 0))),
    order: items.slice().sort((a, b) => b.updatedAt - a.updatedAt).map(entry => entry.answerId), items: map,
  };
}

test("R134-r2-D2-S1 mark_read 回执带被删原条目的权威版本水位：并发原位更新后的 v2（updatedAt=9000）被实际删除时回执即 v2", async () => {
  const f = await qaFixture();
  try {
    // 前端发起时只见过 v1（updatedAt=1000），但 RPC 事务实际读到并删除的是并发原位更新后的 v2（updatedAt=9000）。
    f.paseo.ensureRecord("a1").metadata[QA_KEY] = doc("a1", [
      item(1, { answer: "并发原位更新后的 v2 正文", updatedAt: 9000, read: false }),
      item(2, { read: true, readAt: 9500, updatedAt: 8000 }),
    ]);
    const res: any = await f.callRpc({ agentId: "a1", action: "mark_read", answerId: "qa-1" });
    assert.equal(res.ok, true);
    assert.equal(res.item.updatedAt, 9000, "既有 item 也是实际删除版本");
    assert.equal(res.markedUpdatedAt, 9000, "显式回执权威 updatedAt 水位");
    assert.deepEqual(res.markedVersions, {
      "qa-1": { createdAt: 1000, updatedAt: 9000, read: false },
    }, "markedVersions 精确给出本次实际删除的 v2 版本三要素");
    const stored = f.paseo.agents.get("a1")!.metadata[QA_KEY] as any;
    assert.deepEqual(Object.keys(stored.items), ["qa-2"], "qa-1 已真实删除");
  } finally { await f.dispose(); }
});

test("R134-r2-D2-S2 mark_all_read 回执带本次实际清空的全部条目权威版本表；空/无文档幂等返回空表", async () => {
  const f = await qaFixture();
  try {
    f.paseo.ensureRecord("a1").metadata[QA_KEY] = doc("a1", [
      item(1, { updatedAt: 9100, read: false }),
      item(2, { updatedAt: 8200, read: true, readAt: 8300 }),
      item(3, { createdAt: 3000, updatedAt: 9300, read: false }),
    ]);
    const res: any = await f.callRpc({ agentId: "a1", action: "mark_all_read" });
    assert.equal(res.ok, true);
    assert.deepEqual(res.markedVersions, {
      "qa-1": { createdAt: 1000, updatedAt: 9100, read: false },
      "qa-2": { createdAt: 2000, updatedAt: 8200, read: true },
      "qa-3": { createdAt: 3000, updatedAt: 9300, read: false },
    }, "mark_all_read 必须回报每个实际删除条目的权威版本（含旧版 read:true 残留）");
    assert.deepEqual((f.paseo.agents.get("a1")!.metadata[QA_KEY] as any).items, {});
    // 空 items / 无文档幂等零写：没有实际删除任何条目 → 空版本表，不伪造。
    const again: any = await f.callRpc({ agentId: "a1", action: "mark_all_read" });
    assert.equal(again.ok, true);
    assert.deepEqual(again.markedVersions, {}, "空 items 幂等回执空表");
    const missing: any = await f.callRpc({ agentId: "no-such", action: "mark_all_read" });
    assert.equal(missing.ok, true);
    assert.deepEqual(missing.markedVersions, {}, "无文档幂等回执空表");
  } finally { await f.dispose(); }
});

test("R134-r2-D2-S3 remove 兼容动作与 mark_read 共用权威回执；mark_unread 保留旧形不声明删除水位", async () => {
  const f = await qaFixture();
  try {
    f.paseo.ensureRecord("a1").metadata[QA_KEY] = doc("a1", [item(1, { read: true, readAt: 1500, updatedAt: 5200 })]);
    const removed: any = await f.callRpc({ agentId: "a1", action: "remove", answerId: "qa-1" });
    assert.equal(removed.markedUpdatedAt, 5200);
    assert.deepEqual(removed.markedVersions, { "qa-1": { createdAt: 1000, updatedAt: 5200, read: true } });
    f.paseo.ensureRecord("a1").metadata[QA_KEY] = doc("a1", [item(2, { read: true, readAt: 1500, updatedAt: 6000 })]);
    const unread: any = await f.callRpc({ agentId: "a1", action: "mark_unread", answerId: "qa-2" });
    assert.equal(unread.ok, true);
    assert.equal(unread.markedUpdatedAt, undefined, "mark_unread 不删除条目，不声明删除水位");
    assert.equal(unread.markedVersions, undefined);
  } finally { await f.dispose(); }
});
