import test from "node:test";
import assert from "node:assert/strict";
import {
  TIMELINE_OPEN_QA_LABEL,
  deriveTimelineChoiceSummary,
} from "../../client/choices/timeline-summary.ts";
import type { ChoiceCardView } from "../../shared/choices.ts";

const NOW = 1_800_000_000_000;

function awaitingView(over: Partial<ChoiceCardView> = {}): ChoiceCardView {
  return {
    cardId: "c-1",
    title: "请确认今晚发布窗口",
    mode: "multi",
    allowNote: true,
    groups: [],
    items: [
      { id: "opt-a", label: "今晚 22:00 灰度" },
      { id: "opt-b", label: "明早 10:00 全量" },
      { id: "opt-c", label: "延后到下周一" },
      { id: "opt-d", label: "只在白天发布" },
    ],
    actions: [
      { id: "confirm", label: "确认并提交", kind: "primary", submitsSelections: true },
    ],
    state: "awaiting",
    submission: null,
    resolved: null,
    createdAt: NOW - 1000,
    expiresAt: NOW + 600_000,
    ...over,
  };
}

test("R191 摘要: QA v3 缺少公开等待态正向证据的 awaiting 卡片只输出不可点击等待占位，绝不提前给出去问答处理药丸", () => {
  const staged = deriveTimelineChoiceSummary(awaitingView(), { qaBlocked: true });
  assert.equal(staged.kind, "staged");
  assert.equal(staged.kind === "staged" ? staged.title : "", "请确认今晚发布窗口");
  assert.equal(staged.kind === "staged" ? staged.hint : "", "待本轮回复完成后进入问答");
  assert.equal("actionLabel" in staged, false, "等待占位不得携带药丸动作文案");
  assert.equal("action" in staged, false, "等待占位不得携带可点击动作");

  const legacyOrCommitted = deriveTimelineChoiceSummary(awaitingView());
  assert.equal(legacyOrCommitted.kind, "pending");
  assert.equal(legacyOrCommitted.kind === "pending" ? legacyOrCommitted.actionLabel : "", TIMELINE_OPEN_QA_LABEL);
  assert.equal(legacyOrCommitted.kind === "pending" ? legacyOrCommitted.subtitle : "", "待确认 · 多选 4 项");
});

test("R191 摘要: qaBlocked 统一拦截 awaiting/send_failed/sending 三类可点击 pending，终态回执与 legacy 缺省零回归", () => {
  const failed = deriveTimelineChoiceSummary(awaitingView({
    state: "send_failed",
    submission: {
      action: "confirm", selectedIds: ["opt-a"], submittedAt: NOW,
    },
  }), { qaBlocked: true });
  assert.equal(failed.kind, "staged");
  assert.equal(failed.kind === "staged" ? failed.hint : "", "待本轮回复完成后进入问答");

  const submitted = deriveTimelineChoiceSummary(awaitingView({
    state: "submitted",
    submission: {
      action: "confirm", selectedIds: ["opt-a"], submittedAt: NOW,
    },
  }), { qaBlocked: true });
  assert.deepEqual(submitted, { kind: "receipt", text: "✓ 已提交：今晚 22:00 灰度" });

  const sending = deriveTimelineChoiceSummary(awaitingView({
    state: "sending",
    submission: {
      action: "confirm", selectedIds: ["opt-a"], submittedAt: NOW,
    },
  }), { qaBlocked: true });
  assert.equal(sending.kind, "staged");
  assert.equal(sending.kind === "staged" ? sending.hint : "", "待本轮回复完成后进入问答");

  // 缺省（legacy / 已获正向公开等待态证据）保持 R183 原有可点击摘要。
  const legacySending = deriveTimelineChoiceSummary(awaitingView({
    state: "sending",
    submission: {
      action: "confirm", selectedIds: ["opt-a"], submittedAt: NOW,
    },
  }));
  assert.equal(legacySending.kind, "pending");
  assert.equal(legacySending.kind === "pending" ? legacySending.subtitle : "", "发送中…");
  const legacyFailed = deriveTimelineChoiceSummary(awaitingView({
    state: "send_failed",
    submission: { action: "confirm", selectedIds: ["opt-a"], submittedAt: NOW },
  }));
  assert.equal(legacyFailed.kind, "pending");
  assert.equal(legacyFailed.kind === "pending" ? legacyFailed.actionLabel : "", "去重试 →");
});
