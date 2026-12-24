/**
 * 派单 207-A S-02：submitsSelections 省略口径前后端一致（唯一权威 actionSubmitsSelections）。
 * 语义：显式布尔优先；省略时主要动作（primary / 未标 kind / danger）默认提交，
 * 次要动作（secondary，如「暂不决定」）默认不提交。schema 归一化、服务端校验与客户端按钮禁用/载荷共用该函数。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createFakePaseo } from "./helpers.ts";
import { CHOICES_METADATA_KEY, MAX_NOTE_LENGTH, type ChoiceAction, type ChoicesDoc } from "../../shared/choices.ts";
import { ChoiceStore } from "../../server/choices/store.ts";
import { ChoiceService } from "../../server/choices/service.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";

const BASE = Date.parse("2026-01-23T00:00:00.000Z");

function storedDoc(agentId: string, actions: unknown[], mode: "multi" | "single" | "text" = "multi"): ChoicesDoc {
  return {
    version: 1, agentId, nextSeq: 2, archivedAt: null, updatedAt: BASE,
    cards: {
      "c-1": {
        cardId: "c-1", inputKey: "k-c1", title: "S-02 缺省动作口径", mode, allowNote: mode === "text",
        groups: [], items: mode === "text" ? [] : [{ id: "opt-a", label: "A" }, { id: "opt-b", label: "B" }],
        actions: actions as ChoiceAction[],
        createdAt: Date.now() - 1000, expiresAt: Date.now() + 3_600_000, submission: null, resolved: null,
      },
    },
  };
}

function serviceFor(doc: ChoicesDoc) {
  const paseo = createFakePaseo();
  paseo.seedDoc("a1", doc);
  const tx = new MetadataTransactionManager(paseo.api.agents);
  const sent: Array<{ agentId: string; text: string; messageId?: string }> = [];
  const store = new ChoiceStore(paseo.api.agents, tx);
  const service = new ChoiceService(store, {
    send: async (agentId, text, options) => { sent.push({ agentId, text, messageId: options.messageId }); },
  });
  return { paseo, tx, service, sent };
}

test("S-02 契约：actionSubmitsSelections 唯一权威默认语义（显式优先；省略时主要动作提交、次要动作不提交）", async () => {
  const shared: any = await import("../../shared/choices.ts");
  assert.equal(typeof shared.actionSubmitsSelections, "function", "shared/choices.ts 必须导出唯一权威 actionSubmitsSelections");
  const helper = shared.actionSubmitsSelections as (action: { id?: string; label?: string; kind?: string; submitsSelections?: boolean }) => boolean;
  assert.equal(helper({ id: "a", label: "A", submitsSelections: true }), true);
  assert.equal(helper({ id: "a", label: "A", submitsSelections: false, kind: "primary" }), false, "显式 false 永远优先于 kind");
  assert.equal(helper({ id: "a", label: "A", kind: "primary" }), true, "省略的主动作默认提交");
  assert.equal(helper({ id: "a", label: "A" }), true, "省略 kind 与字段的单一确认按钮默认提交");
  assert.equal(helper({ id: "a", label: "A", kind: "danger" }), true, "危险动作仍属确认动作，默认提交");
  assert.equal(helper({ id: "a", label: "A", kind: "secondary" }), false, "省略的次要动作默认不提交");
  assert.equal(helper({ id: "a", label: "A", kind: "secondary", submitsSelections: true }), true, "次要动作显式 true 仍可提交");
});

test("S-02 schema 归一化：省略 submitsSelections 的合法动作被归一为显式布尔，且至少一个提交动作的校验按统一语义", async () => {
  const shared: any = await import("../../shared/choices.ts");
  const { choiceCardInputSchema } = shared;
  const mixed = choiceCardInputSchema.safeParse({
    title: "缺省动作字段", items: [{ id: "opt-a", label: "A" }],
    actions: [{ id: "ok", label: "确认", kind: "primary" }, { id: "later", label: "暂不决定", kind: "secondary" }],
  });
  assert.equal(mixed.success, true, JSON.stringify(mixed.success ? "" : mixed.error.issues));
  assert.equal(mixed.data.actions[0].submitsSelections, true);
  assert.equal(mixed.data.actions[1].submitsSelections, false);

  // 仅次要且全部省略：没有任何提交动作，仍须整批拒绝。
  const none = choiceCardInputSchema.safeParse({
    title: "无提交动作", items: [{ id: "opt-a", label: "A" }],
    actions: [{ id: "later", label: "暂不决定", kind: "secondary" }],
  });
  assert.equal(none.success, false);

  // 纯动作卡：全部动作显式 false 仍拒绝；但省略次要字段 + 省略主要字段应合法。
  const textDefault = choiceCardInputSchema.safeParse({ title: "纯文字", mode: "text", items: [{ id: "q1", label: "好的" }] });
  assert.equal(textDefault.success, true);
  assert.equal(textDefault.data.actions[0].submitsSelections, true);
  const textMixed = choiceCardInputSchema.safeParse({
    title: "纯文字", mode: "text", items: [{ id: "q1", label: "好的" }],
    actions: [{ id: "ok", label: "提交回答", kind: "primary" }, { id: "later", label: "暂不决定", kind: "secondary" }],
  });
  assert.equal(textMixed.success, true);
  assert.equal(textMixed.data.actions[0].submitsSelections, true);
  assert.equal(textMixed.data.actions[1].submitsSelections, false);
});

test("S-02 服务端多选：省略字段的次要动作（暂不决定）零勾选可提交，且不携带勾选；省略字段的主要动作仍要求勾选", async () => {
  const doc = storedDoc("a1", [
    { id: "ok", label: "确认", kind: "primary" },
    { id: "later", label: "暂不决定", kind: "secondary" },
  ]);
  const { tx, service, sent } = serviceFor(doc);
  try {
    // 旧代码：省略即视为提交 → 零勾选必抛「需要至少勾选一项后再提交」。
    const later = await service.submit("a1", "c-1", "later", []);
    assert.equal(later.state, "submitted");
    assert.equal(later.submission?.action, "later");
    assert.deepEqual(later.submission?.selectedIds, []);
    assert.ok(sent[0]?.text.includes("<session-workbench-choices submitted>"));
  } finally { await tx.dispose(); }

  // 新卡再验证主要动作默认提交：零勾选拒绝；勾选后成功携带。
  for (const selected of [[], ["opt-a"]]) {
    const fresh = serviceFor(doc);
    try {
      if (selected.length === 0) {
        await assert.rejects(() => fresh.service.submit("a1", "c-1", "ok", []), /至少勾选一项/);
        assert.equal(fresh.sent.length, 0);
      } else {
        const ok = await fresh.service.submit("a1", "c-1", "ok", selected);
        assert.equal(ok.state, "submitted");
        assert.deepEqual(ok.submission?.selectedIds, ["opt-a"]);
      }
    } finally { await fresh.tx.dispose(); }
  }
});

test("S-02 服务端文本：省略字段的次要动作（暂不决定）空回答可提交；省略字段的主要动作空回答仍拒绝", async () => {
  const doc = storedDoc("a1", [
    { id: "ok", label: "提交回答", kind: "primary" },
    { id: "later", label: "暂不决定", kind: "secondary" },
  ], "text");
  const { tx, service, paseo, sent } = serviceFor(doc);
  try {
    const later = await service.submit("a1", "c-1", "later", []);
    assert.equal(later.state, "submitted");
    assert.equal(later.submission?.action, "later");
    assert.equal(later.submission?.note, undefined);
    assert.equal(sent.length, 1);
    assert.ok((paseo.readDoc("a1")?.cards["c-1"].submission?.sendFailed ?? true) === false);
  } finally { await tx.dispose(); }

  const fresh = serviceFor(doc);
  try {
    await assert.rejects(() => fresh.service.submit("a1", "c-1", "ok", [], "   "), /文本回答不能为空/);
    assert.equal(fresh.sent.length, 0);
    const withNote = await fresh.service.submit("a1", "c-1", "ok", [], "已确认立即执行");
    assert.equal(withNote.state, "submitted");
    assert.equal(withNote.submission?.note, "已确认立即执行");
  } finally { await fresh.tx.dispose(); }
});

test("S-02 服务端旧文档兼容：已持久化省略字段的旧卡读取时同样按统一口径", async () => {
  const doc = storedDoc("a1", [{ id: "hold", label: "暂不决定", kind: "secondary" }]);
  assert.equal((doc.cards["c-1"].actions[0] as any).submitsSelections, undefined);
  const { tx, service } = serviceFor(doc);
  try {
    const out = await service.submit("a1", "c-1", "hold", []);
    assert.equal(out.state, "submitted");
    assert.deepEqual(out.submission?.selectedIds, []);
  } finally { await tx.dispose(); }
});
