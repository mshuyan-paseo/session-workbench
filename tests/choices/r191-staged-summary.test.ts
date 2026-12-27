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

test("R191 摘要: QA v3 staged awaiting 卡片只输出不可点击等待占位，绝不提前给出去问答处理药丸", () => {
  const staged = deriveTimelineChoiceSummary(awaitingView(), { qaStaged: true });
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

test("R191 摘要: qaStaged 只影响 awaiting，不吞掉终态回执或发送中摘要", () => {
  const submitted = deriveTimelineChoiceSummary(awaitingView({
    state: "submitted",
    submission: {
      action: "confirm", selectedIds: ["opt-a"], submittedAt: NOW,
    },
  }), { qaStaged: true });
  assert.deepEqual(submitted, { kind: "receipt", text: "✓ 已提交：今晚 22:00 灰度" });

  const sending = deriveTimelineChoiceSummary(awaitingView({
    state: "sending",
    submission: {
      action: "confirm", selectedIds: ["opt-a"], submittedAt: NOW,
    },
  }), { qaStaged: true });
  assert.equal(sending.kind, "pending");
  assert.equal(sending.kind === "pending" ? sending.subtitle : "", "发送中…");
});
