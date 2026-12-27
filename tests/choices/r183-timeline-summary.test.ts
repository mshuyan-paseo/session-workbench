import test from "node:test";
import assert from "node:assert/strict";
import {
  TIMELINE_OPEN_QA_LABEL,
  TIMELINE_RETRY_LABEL,
  TIMELINE_SEND_FAILED_SUBTITLE,
  deriveTimelineChoiceSummary,
} from "../../client/choices/timeline-summary.ts";
import type { ChoiceCardView } from "../../shared/choices.ts";

const NOW = 1_800_000_000_000;

function view(over: Record<string, any> = {}): ChoiceCardView {
  return {
    cardId: "c-1",
    title: "请确认今晚发布窗口",
    hint: "这是一段不应出现在主聊天区摘要里的长提示",
    mode: "multi",
    allowNote: true,
    groups: [],
    items: [
      { id: "opt-a", label: "今晚 22:00 灰度" },
      { id: "opt-b", label: "明早 10:00 全量" },
      { id: "opt-c", label: "延后到下周一" },
    ],
    actions: [
      { id: "confirm", label: "确认并提交", kind: "primary", submitsSelections: true },
      { id: "skip_today", label: "今天不发", kind: "secondary", submitsSelections: false },
    ],
    state: "awaiting",
    submission: null,
    resolved: null,
    createdAt: NOW - 1000,
    expiresAt: NOW + 600_000,
    ...over,
  };
}

test("R183 摘要: awaiting 多选/单选/文字问答各自输出极简副信息与统一去问答处理药丸", () => {
  const multi = deriveTimelineChoiceSummary(view({ mode: "multi" }));
  assert.deepEqual(multi, {
    kind: "pending",
    title: "请确认今晚发布窗口",
    subtitle: "待确认 · 多选 3 项",
    tone: "muted",
    actionLabel: "去问答处理 →",
    action: "open",
  });
  assert.equal(multi.actionLabel, TIMELINE_OPEN_QA_LABEL);

  const single = deriveTimelineChoiceSummary(view({
    mode: "single",
    items: [
      { id: "plan-a", label: "方案 A" },
      { id: "plan-b", label: "方案 B" },
      { id: "plan-c", label: "方案 C" },
    ],
  }));
  assert.equal(single.kind, "pending");
  assert.equal(single.kind === "pending" ? single.subtitle : "", "待确认 · 单选 3 项");
  assert.equal(single.kind === "pending" ? single.tone : "", "muted");

  const text = deriveTimelineChoiceSummary(view({ mode: "text", items: [{ id: "q1", label: "先发日报" }] }));
  assert.equal(text.kind, "pending");
  assert.equal(text.kind === "pending" ? text.subtitle : "", "待回答 · 文字问答");
  assert.equal(text.kind === "pending" ? text.actionLabel : "", "去问答处理 →");
});

test("R183 摘要: send_failed 使用醒目警示副信息「发送失败 · 点右侧重试」与去重试药丸", () => {
  const failed = deriveTimelineChoiceSummary(view({
    state: "send_failed",
    submission: {
      action: "confirm",
      selectedIds: ["opt-a"],
      note: "保留失败前选择",
      submittedAt: NOW - 500,
      messageId: "m-1",
      sendFailed: true,
      delivery: "failed",
    },
  }));
  assert.deepEqual(failed, {
    kind: "pending",
    title: "请确认今晚发布窗口",
    subtitle: "发送失败 · 点右侧重试",
    tone: "danger",
    actionLabel: "去重试 →",
    action: "retry",
  });
  assert.equal(failed.kind === "pending" ? failed.subtitle : "", TIMELINE_SEND_FAILED_SUBTITLE);
  assert.equal(failed.kind === "pending" ? failed.actionLabel : "", TIMELINE_RETRY_LABEL);
});

test("R183 摘要: sending 仍在途——只显示发送中…，绝不冒充已提交/发送失败/终态回执", () => {
  const sending = deriveTimelineChoiceSummary(view({
    state: "sending",
    submission: {
      action: "confirm",
      selectedIds: ["opt-a"],
      note: "在途说明",
      submittedAt: NOW - 500,
      messageId: "m-1",
      sendFailed: false,
      delivery: "pending",
    },
  }));
  assert.equal(sending.kind, "pending");
  assert.equal(sending.kind === "pending" ? sending.subtitle : "", "发送中…");
  assert.equal(sending.kind === "pending" ? sending.tone : "", "muted", "发送中…必须使用中性高对比副信息色调，禁止 accent 前景色");
  assert.equal(sending.kind === "pending" ? sending.actionLabel : "", TIMELINE_OPEN_QA_LABEL);
  assert.equal(sending.kind === "pending" ? sending.action : "", "open");
});

test("R183 摘要: submitted 收敛为单行「✓ 已提交：选项名」回执（多选取全部选中标签）", () => {
  const multi = deriveTimelineChoiceSummary(view({
    state: "submitted",
    submission: {
      action: "confirm",
      selectedIds: ["opt-a", "opt-b"],
      note: "备注不再占用时间线空间",
      submittedAt: NOW - 100,
      messageId: "m-1",
      sendFailed: false,
      delivery: "sent",
    },
  }));
  assert.deepEqual(multi, { kind: "receipt", text: "✓ 已提交：今晚 22:00 灰度、明早 10:00 全量" });
  const single = deriveTimelineChoiceSummary(view({
    mode: "single",
    state: "submitted",
    submission: {
      action: "confirm",
      selectedIds: ["opt-c"],
      submittedAt: NOW - 100,
      messageId: "m-1",
      sendFailed: false,
      delivery: "sent",
    },
  }));
  assert.deepEqual(single, { kind: "receipt", text: "✓ 已提交：延后到下周一" });
});

test("R183 摘要: submitted 纯文字问答/纯动作回执分别取回答正文首行化与动作名", () => {
  const text = deriveTimelineChoiceSummary(view({
    mode: "text",
    items: [],
    state: "submitted",
    submission: {
      action: "submit",
      selectedIds: [],
      note: "先发日报\n再修缺陷",
      submittedAt: NOW - 100,
      messageId: "m-1",
      sendFailed: false,
      delivery: "sent",
    },
  }));
  assert.deepEqual(text, { kind: "receipt", text: "✓ 已提交：先发日报 再修缺陷" });
  const actionOnly = deriveTimelineChoiceSummary(view({
    state: "submitted",
    submission: {
      action: "skip_today",
      selectedIds: [],
      submittedAt: NOW - 100,
      messageId: "m-1",
      sendFailed: false,
      delivery: "sent",
    },
  }));
  assert.deepEqual(actionOnly, { kind: "receipt", text: "✓ 已提交：今天不发" });
});

test("R183 摘要: resolved 撤回/已答/被取代、expired 与 archived 全部极简单行回执", () => {
  assert.deepEqual(
    deriveTimelineChoiceSummary(view({ state: "resolved", resolved: { reason: "withdrawn", at: NOW } })),
    { kind: "receipt", text: "已撤回" },
  );
  assert.deepEqual(
    deriveTimelineChoiceSummary(view({ state: "resolved", resolved: { reason: "answered_in_chat", at: NOW } })),
    { kind: "receipt", text: "已在聊天中回答" },
  );
  assert.deepEqual(
    deriveTimelineChoiceSummary(view({ state: "resolved", resolved: { reason: "superseded", at: NOW } })),
    { kind: "receipt", text: "已被新卡片取代" },
  );
  assert.deepEqual(deriveTimelineChoiceSummary(view({ state: "expired" })), { kind: "receipt", text: "已过期" });
  assert.deepEqual(deriveTimelineChoiceSummary(view({ state: "archived" })), { kind: "receipt", text: "会话已归档" });
});

test("R183 摘要: 缺省/未知字段安全降级——默认多选、空选中回退动作名、未知 resolved 原因回退已撤回", () => {
  const minimal = {
    cardId: "c-min",
    title: "最简卡",
    mode: "multi",
    allowNote: false,
    groups: [],
    items: [],
    actions: [],
    state: "awaiting",
    submission: null,
    resolved: null,
    createdAt: 0,
    expiresAt: 0,
  } as unknown as ChoiceCardView;
  const pending = deriveTimelineChoiceSummary(minimal);
  assert.equal(pending.kind === "pending" ? pending.subtitle : "", "待确认 · 多选 0 项");
  const unknownResolved = deriveTimelineChoiceSummary(view({
    state: "resolved",
    resolved: { reason: "mystery_reason", at: NOW },
  }));
  assert.equal(unknownResolved.kind === "receipt" ? unknownResolved.text : "", "已撤回");
});
