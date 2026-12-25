import { describe, expect, it } from "vitest";
import { detectAskWithoutCard } from "../../shared/ask-without-card";
import { R125_ASK_CORPUS } from "../fixtures/r125-ask-corpus";

/**
 * R125 r2 S-2：带标注中文语料的命中矩阵与精度门槛。
 * 门槛：语料 ≥80 句且正负各半；负例误报 = 0；required 正例（审查“必须命中”清单）= 100%；
 * 全部人工标注正例（当前、直接面向用户的请求）也应命中。矩阵逐句输出，便于审查追溯。
 */
describe("R125 r2 语料命中矩阵", () => {
  it("100 句标注语料：负例误报 0、required 正例 100% 命中、全部正例命中", () => {
    const rows = R125_ASK_CORPUS.map(entry => {
      const result = detectAskWithoutCard(entry.text);
      return { entry, hit: result.matched, rules: result.ruleIds };
    });
    const lines = rows.map(row =>
      `[R125 corpus] ${row.entry.id} ${row.entry.polarity}${row.entry.required ? "*" : ""} hit=${row.hit ? 1 : 0} rules=${row.rules.join(",") || "-"} tags=${row.entry.tags.join("/")} :: ${row.entry.text.replace(/\n/g, "\\n")}`,
    );
    console.log(lines.join("\n"));

    const positive = rows.filter(row => row.entry.polarity === "positive");
    const negative = rows.filter(row => row.entry.polarity === "negative");
    const requiredPositive = positive.filter(row => row.entry.required === true);
    const falsePositives = negative.filter(row => row.hit);
    const missedRequired = requiredPositive.filter(row => !row.hit);
    const missedPositive = positive.filter(row => !row.hit);
    const summary = {
      total: rows.length,
      positive: positive.length,
      negative: negative.length,
      requiredPositive: requiredPositive.length,
      requiredHit: requiredPositive.length - missedRequired.length,
      positiveHit: positive.length - missedPositive.length,
      falsePositives: falsePositives.length,
      falsePositiveIds: falsePositives.map(row => row.entry.id),
      missedRequiredIds: missedRequired.map(row => row.entry.id),
      missedPositiveIds: missedPositive.map(row => row.entry.id),
    };
    console.log(`[R125 corpus summary] ${JSON.stringify(summary)}`);

    expect(rows.length).toBeGreaterThanOrEqual(80);
    expect(positive.length).toBe(negative.length);
    expect(requiredPositive.length).toBeGreaterThanOrEqual(10);
    expect(summary.falsePositiveIds, "负例误报必须为 0").toEqual([]);
    expect(summary.missedRequiredIds, "审查必须命中清单必须 100% 命中").toEqual([]);
    expect(summary.missedPositiveIds, "全部直接请求正例均应命中").toEqual([]);
  });
});
