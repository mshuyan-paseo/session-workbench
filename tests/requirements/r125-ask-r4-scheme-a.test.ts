import { describe, expect, it } from "vitest";
import { detectAskWithoutCard } from "../../shared/ask-without-card";
import { R125_ASK_CORPUS } from "../fixtures/r125-ask-corpus";
import {
  R125_ASK_R3_NEGATIVES,
  R125_ASK_R3_POSITIVES,
} from "../fixtures/r125-ask-r3-adversarial";
import {
  R125_ASK_R4_DETERMINISTIC_NEGATIVES,
  R125_ASK_R4_POSITIVES,
} from "../fixtures/r125-ask-r4-recovery";

/**
 * R125 r4 方案 A 最终验收口径（用户 c-8 拍板）：
 * 1) 全部真实请求正例（r2 50 + r3 20 + r4 恢复集 30）必须 100% 命中；
 * 2) 高频确定性负例（r2 基础 50、r3 四类明确结构 77、r4 空事项换词/单子句历史自动/单子句纯自述 25）0 误报；
 * 3) r3 的句间自行闭环类 18 条仅作为“方案 A 容忍边界”观察记录——不再要求纯正则对任意自然汇报绝对 0 误报。
 */
describe("R125 r4 方案 A：高召回真实请求恢复集 + 高频确定性负例", () => {
  it("r4 30 条真实请求恢复集全部命中、确定性负例 0 误报；全部正例 100/100，r3 句间闭环仅观察容忍", () => {
    const r2Rows = R125_ASK_CORPUS.map(entry => ({ entry, result: detectAskWithoutCard(entry.text) }));
    const r3Rows = [...R125_ASK_R3_POSITIVES, ...R125_ASK_R3_NEGATIVES].map(entry => ({ entry, result: detectAskWithoutCard(entry.text) }));
    const r4Rows = [...R125_ASK_R4_POSITIVES, ...R125_ASK_R4_DETERMINISTIC_NEGATIVES].map(entry => ({ entry, result: detectAskWithoutCard(entry.text) }));
    console.log(r4Rows.map(row =>
      `[R125 r4] ${row.entry.id} ${row.entry.polarity}${row.entry.required ? "*" : ""}${row.entry.recoveryGroup ? ` recovery=${row.entry.recoveryGroup}` : ""}${row.entry.deterministicGroup ? ` deterministic=${row.entry.deterministicGroup}` : ""} hit=${row.result.matched ? 1 : 0} rules=${row.result.ruleIds.join(",") || "-"} tags=${row.entry.tags.join("/")} :: ${row.entry.text}`,
    ).join("\n"));

    const r4Positive = r4Rows.filter(row => row.entry.polarity === "positive");
    const r4Negative = r4Rows.filter(row => row.entry.polarity === "negative");
    const r4Missed = r4Positive.filter(row => !row.result.matched);
    const r4FalsePositives = r4Negative.filter(row => row.result.matched);
    const recoveryMisses = Object.fromEntries(
      ["prior-check-plus-request", "request-plus-other-completed", "self-clause-plus-user-decision"].map(group => [
        group,
        r4Positive.filter(row => (row.entry as { recoveryGroup?: string }).recoveryGroup === group && !row.result.matched).map(row => row.entry.id),
      ]),
    );

    const r2Positive = r2Rows.filter(row => row.entry.polarity === "positive");
    const r2Negative = r2Rows.filter(row => row.entry.polarity === "negative");
    const r2Required = r2Positive.filter(row => row.entry.required === true);
    const r2MissedRequired = r2Required.filter(row => !row.result.matched);
    const r2MissedPositive = r2Positive.filter(row => !row.result.matched);
    const r2FalsePositives = r2Negative.filter(row => row.result.matched);

    const r3Positive = r3Rows.filter(row => row.entry.polarity === "positive");
    const r3Negative = r3Rows.filter(row => row.entry.polarity === "negative");
    const r3Required = r3Positive.filter(row => row.entry.required === true);
    const r3MissedRequired = r3Required.filter(row => !row.result.matched);
    const r3MissedPositive = r3Positive.filter(row => !row.result.matched);
    const r3Deterministic = r3Negative.filter(row => row.entry.category !== "self-closed");
    const r3Tolerated = r3Negative.filter(row => row.entry.category === "self-closed");
    const r3DeterministicFalsePositives = r3Deterministic.filter(row => row.result.matched);
    const r3ToleratedHits = r3Tolerated.filter(row => row.result.matched);

    const allPositives = [...r2Positive, ...r3Positive, ...r4Positive];
    const allRequired = [...r2Required, ...r3Required, ...r4Positive];
    const allMissedPositives = allPositives.filter(row => !row.result.matched).map(row => row.entry.id);
    const allMissedRequired = allRequired.filter(row => !row.result.matched).map(row => row.entry.id);
    const allDeterministicNegatives = [...r2Negative, ...r3Deterministic, ...r4Negative];
    const allDeterministicFalsePositives = allDeterministicNegatives.filter(row => row.result.matched).map(row => row.entry.id);
    const summary = {
      totalEvaluated: r2Rows.length + r3Rows.length + r4Rows.length,
      r4Positive: r4Positive.length,
      r4RequiredPositive: r4Positive.filter(row => row.entry.required === true).length,
      r4PositiveHit: r4Positive.length - r4Missed.length,
      r4MissedPositiveIds: r4Missed.map(row => row.entry.id),
      r4MissedByRecoveryGroup: recoveryMisses,
      r4DeterministicNegative: r4Negative.length,
      r4FalsePositives: r4FalsePositives.length,
      r4FalsePositiveIds: r4FalsePositives.map(row => row.entry.id),
      r2Positive: r2Positive.length,
      r2RequiredPositive: r2Required.length,
      r2RequiredHit: r2Required.length - r2MissedRequired.length,
      r2PositiveHit: r2Positive.length - r2MissedPositive.length,
      r2MissedRequiredIds: r2MissedRequired.map(row => row.entry.id),
      r2MissedPositiveIds: r2MissedPositive.map(row => row.entry.id),
      r2FalsePositives: r2FalsePositives.length,
      r2FalsePositiveIds: r2FalsePositives.map(row => row.entry.id),
      r3Positive: r3Positive.length,
      r3RequiredPositive: r3Required.length,
      r3RequiredHit: r3Required.length - r3MissedRequired.length,
      r3PositiveHit: r3Positive.length - r3MissedPositive.length,
      r3MissedRequiredIds: r3MissedRequired.map(row => row.entry.id),
      r3MissedPositiveIds: r3MissedPositive.map(row => row.entry.id),
      r3DeterministicNegative: r3Deterministic.length,
      r3DeterministicFalsePositives: r3DeterministicFalsePositives.length,
      r3DeterministicFalsePositiveIds: r3DeterministicFalsePositives.map(row => row.entry.id),
      r3ToleratedSelfClosed: r3Tolerated.length,
      r3ToleratedSelfClosedHit: r3ToleratedHits.length,
      r3ToleratedSelfClosedIds: r3ToleratedHits.map(row => row.entry.id),
      allRealPositives: allPositives.length,
      allRealPositivesHit: allPositives.length - allMissedPositives.length,
      allMissedPositiveIds: allMissedPositives,
      allRequiredPositive: allRequired.length,
      allRequiredHit: allRequired.length - allMissedRequired.length,
      allMissedRequiredIds: allMissedRequired,
      allDeterministicNegative: allDeterministicNegatives.length,
      allDeterministicFalsePositives: allDeterministicFalsePositives.length,
      allDeterministicFalsePositiveIds: allDeterministicFalsePositives,
    };
    console.log(`[R125 r4 summary] ${JSON.stringify(summary)}`);

    expect(r4Positive.length, "r4 恢复集至少 20+ 条真实请求").toBeGreaterThanOrEqual(20);
    expect(r4Negative.length, "r4 高频确定性负例").toBeGreaterThanOrEqual(20);
    expect(summary.r4MissedByRecoveryGroup["prior-check-plus-request"], "前文已检查/已定位 + 当前定语拍板请求不得误杀").toEqual([]);
    expect(summary.r4MissedByRecoveryGroup["request-plus-other-completed"], "请求 + 后文同步已导出/已处理别项不得误杀").toEqual([]);
    expect(summary.r4MissedByRecoveryGroup["self-clause-plus-user-decision"], "前子句自述 + 后子句由你决定不得误杀").toEqual([]);
    expect(r4Missed.map(row => row.entry.id), "r4 真实请求恢复集必须全部命中").toEqual([]);
    expect(r4FalsePositives.map(row => row.entry.id), "r4 空事项换词/单子句历史自动/单子句纯自述必须零误报").toEqual([]);
    expect(r2MissedRequired.map(row => row.entry.id), "r2 required 12/12 必须保持").toEqual([]);
    expect(r2MissedPositive.map(row => row.entry.id), "r2 正例 50/50 必须保持").toEqual([]);
    expect(r2FalsePositives.map(row => row.entry.id), "r2 基础负例 50 条必须仍零误报").toEqual([]);
    expect(r3MissedRequired.map(row => row.entry.id), "r3 required 6/6 必须保持").toEqual([]);
    expect(r3MissedPositive.map(row => row.entry.id), "r3 正例 20/20 必须保持").toEqual([]);
    expect(r3DeterministicFalsePositives.map(row => row.entry.id), "r3 四类确定性负例 77 条必须仍零误报").toEqual([]);
    expect(summary.allRealPositivesHit, "全部真实请求正例 100/100 必须命中").toBe(summary.allRealPositives);
    expect(summary.allRequiredHit, "全部必须命中正例 48/48").toBe(summary.allRequiredPositive);
    expect(summary.allDeterministicFalsePositives, "全部高频确定性负例 152 条必须零误报").toBe(0);
    // 方案 A 容忍边界：r3 的句间自行闭环类不作为阻断；记录其可能触发无害自检，由 AI 自检句最终判断/设置开关可关闭。
    expect(summary.r3ToleratedSelfClosedHit).toBeGreaterThanOrEqual(0);
    expect(summary.r3ToleratedSelfClosedHit).toBeLessThanOrEqual(r3Tolerated.length);
  });
});
