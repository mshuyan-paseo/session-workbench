import { describe, expect, it } from "vitest";
import { detectAskWithoutCard } from "../../shared/ask-without-card";
import { R125_ASK_CORPUS } from "../fixtures/r125-ask-corpus";
import {
  R125_ASK_R3_NEGATIVES,
  R125_ASK_R3_NEGATIVES_BY_CATEGORY,
  R125_ASK_R3_POSITIVES,
  type AskR3Category,
  type AskR3Entry,
} from "../fixtures/r125-ask-r3-adversarial";

const CATEGORIES: readonly AskR3Category[] = ["empty-declaration", "attributive-resolved", "third-party-or-carrier", "self-directed", "self-closed"];
const DETERMINISTIC_CATEGORIES: readonly AskR3Category[] = ["empty-declaration", "attributive-resolved", "third-party-or-carrier", "self-directed"];

describe("R125 r3 对抗语料（方案 A 口径）：确定性结构零误报 + 句间闭环仅观察容忍 + 引号隔离自检", () => {
  it("r3 四类确定性负例零误报、正例全部命中、句间已闭环仅记录方案 A 容忍边界、纯引号隔离生效", () => {
    const baseRows = R125_ASK_CORPUS.map(entry => ({ entry, result: detectAskWithoutCard(entry.text) }));
    const r3Rows = [...R125_ASK_R3_POSITIVES, ...R125_ASK_R3_NEGATIVES].map(entry => ({ entry, result: detectAskWithoutCard(entry.text) }));
    console.log(r3Rows.map(row =>
      `[R125 r3] ${row.entry.id} ${row.entry.polarity}${row.entry.required ? "*" : ""}${row.entry.category ? ` category=${row.entry.category}` : ""} hit=${row.result.matched ? 1 : 0} rules=${row.result.ruleIds.join(",") || "-"} tags=${row.entry.tags.join("/")} :: ${row.entry.text.replace(/\n/g, "\\n")}`,
    ).join("\n"));

    const baseNegatives = baseRows.filter(row => row.entry.polarity === "negative");
    const basePositives = baseRows.filter(row => row.entry.polarity === "positive");
    const baseRequired = basePositives.filter(row => row.entry.required === true);
    const r3Negatives = r3Rows.filter(row => row.entry.polarity === "negative");
    const r3Positives = r3Rows.filter(row => row.entry.polarity === "positive");
    const r3Required = r3Positives.filter(row => row.entry.required === true);
    const baseFalsePositives = baseNegatives.filter(row => row.result.matched);
    const r3DeterministicNegatives = r3Negatives.filter(row => row.entry.category !== "self-closed");
    const r3ToleratedNegatives = r3Negatives.filter(row => row.entry.category === "self-closed");
    const r3DeterministicFalsePositives = r3DeterministicNegatives.filter(row => row.result.matched);
    const r3ToleratedHits = r3ToleratedNegatives.filter(row => row.result.matched);
    const missedBaseRequired = baseRequired.filter(row => !row.result.matched);
    const missedBasePositives = basePositives.filter(row => !row.result.matched);
    const missedR3Required = r3Required.filter(row => !row.result.matched);
    const missedR3Positives = r3Positives.filter(row => !row.result.matched);
    const categoryCounts = Object.fromEntries(CATEGORIES.map(category => [category, R125_ASK_R3_NEGATIVES_BY_CATEGORY[category].length])) as Record<AskR3Category, number>;
    const quoteIsolation = R125_ASK_R3_NEGATIVES.filter(entry => entry.quoteIsolation === true).map(entry => ({
      id: entry.id,
      defaultHit: detectAskWithoutCard(entry.text).matched,
      hitWhenQuoteStrippingDisabled: detectAskWithoutCard(entry.text, { disableQuoteStrippingForSelfCheck: true }).matched,
    }));
    const summary = {
      totalEvaluated: baseRows.length + r3Rows.length,
      baseTotal: baseRows.length,
      r3Positive: r3Positives.length,
      r3Negative: r3Negatives.length,
      r3RequiredPositive: r3Required.length,
      r3RequiredHit: r3Required.length - missedR3Required.length,
      r3PositiveHit: r3Positives.length - missedR3Positives.length,
      schemeA: true,
      r3DeterministicNegative: r3DeterministicNegatives.length,
      r3DeterministicFalsePositives: r3DeterministicFalsePositives.length,
      r3DeterministicFalsePositiveIds: r3DeterministicFalsePositives.map(row => row.entry.id),
      r3ToleratedSelfClosed: r3ToleratedNegatives.length,
      r3ToleratedSelfClosedHit: r3ToleratedHits.length,
      r3ToleratedSelfClosedIds: r3ToleratedHits.map(row => row.entry.id),
      missedR3RequiredIds: missedR3Required.map(row => row.entry.id),
      missedR3PositiveIds: missedR3Positives.map(row => row.entry.id),
      baseNegative: baseNegatives.length,
      basePositive: basePositives.length,
      baseFalsePositives: baseFalsePositives.length,
      baseFalsePositiveIds: baseFalsePositives.map(row => row.entry.id),
      baseRequiredPositive: baseRequired.length,
      baseRequiredHit: baseRequired.length - missedBaseRequired.length,
      basePositiveHit: basePositives.length - missedBasePositives.length,
      missedBaseRequiredIds: missedBaseRequired.map(row => row.entry.id),
      missedBasePositiveIds: missedBasePositives.map(row => row.entry.id),
      quoteIsolation,
      categoryCounts,
    };
    console.log(`[R125 r3 summary] ${JSON.stringify(summary)}`);

    expect(r3Negatives.length, "至少新增 40 条高质量自然中文负例").toBeGreaterThanOrEqual(40);
    expect(r3Positives.length, "补强直接请求正例保底").toBeGreaterThanOrEqual(15);
    for (const category of CATEGORIES) expect(categoryCounts[category], `语料仍覆盖五类之一：${category}`).toBeGreaterThanOrEqual(10);
    expect(DETERMINISTIC_CATEGORIES).toEqual(["empty-declaration", "attributive-resolved", "third-party-or-carrier", "self-directed"]);
    expect(r3DeterministicFalsePositives.map(row => row.entry.id), "方案 A 仍要求 r3 四类高频确定性负例零误报").toEqual([]);
    // 方案 A（用户 c-8 拍板）：r3 的 self-closed 句间自行闭环类不再作为阻断门槛，仅记录其可能触发无害自检的容忍边界。
    expect(r3ToleratedHits.length).toBeGreaterThanOrEqual(0);
    expect(r3ToleratedHits.length).toBeLessThanOrEqual(r3ToleratedNegatives.length);
    expect(missedR3Required.map(row => row.entry.id), "r3 required 正例必须全部命中").toEqual([]);
    expect(missedR3Positives.map(row => row.entry.id), "r3 补强正例必须全部命中").toEqual([]);
    expect(baseFalsePositives.map(row => row.entry.id), "r2 100 句基础语料负例仍必须零误报").toEqual([]);
    expect(missedBaseRequired.map(row => row.entry.id), "r2 required 12/12 必须保持").toEqual([]);
    expect(missedBasePositives.map(row => row.entry.id), "r2 正例 50/50 必须保持").toEqual([]);

    // M1a：纯靠成对引号隔离的负例，关掉引号剥离后必须重新命中，证明测试对该阶段有独立杀伤力。
    const pureQuote = quoteIsolation.filter(row => row.id === "R3N50" || row.id === "R3N51");
    expect(pureQuote.length, "至少两条不带转述词的纯引号隔离负例").toBeGreaterThanOrEqual(2);
    for (const row of pureQuote) {
      expect(row.defaultHit, `${row.id} 默认剥离引号后不得命中`).toBe(false);
      expect(row.hitWhenQuoteStrippingDisabled, `${row.id} 关闭引号剥离逻辑时测试必须变红`).toBe(true);
    }
  });

  it("四类确定性过滤不是针对单句硬编码：同类换词/换对象/换标点仍稳定区分报告与当前请求；句间闭环按方案 A 仅观察", () => {
    const syntheticNegatives: ReadonlyArray<askSyntheticCase> = [
      { id: "S-C1-1", category: "empty-declaration", text: "需要你决定的条目：没有；我已按默认值继续。" },
      { id: "S-C1-2", category: "empty-declaration", text: "待你提供的资料：无。" },
      { id: "S-C2-1", category: "attributive-resolved", text: "原本需要你核对的几项数据现已自动校验完成。" },
      { id: "S-C2-2", category: "attributive-resolved", text: "刚才确认过，需要你拍板的事项均已处理完。" },
      { id: "S-C3-1", category: "third-party-or-carrier", text: "旧版提示框文案：请你重新输入密码。我已经改成自动填充。" },
      { id: "S-C3-2", category: "third-party-or-carrier", text: "邮件回复提到需要你补充收件地址，我已从签名里补齐。" },
      { id: "S-C3-3", category: "third-party-or-carrier", text: "按钮说明写着「辛苦你重新提交表单」，我已改掉这段文案。" },
      { id: "S-C4-1", category: "self-directed", text: "我先去排查一下数据库锁是否可行，再决定是否重启。" },
      { id: "S-C4-2", category: "self-directed", text: "我来测试一下这条回滚路径行吗，测完同步给你。" },
    ];
    for (const row of syntheticNegatives) {
      expect(detectAskWithoutCard(row.text).matched, `${row.id} ${row.category} 应保持静默`).toBe(false);
    }
    const syntheticPositives: readonly string[] = [
      "需要你决定的条目：端口号用 17870 还是 17871。",
      "她已经把报价单发给客户，请你确认客户是否回传了盖章件。",
      "我刚才检查过日志，现在麻烦你抽空把完整日志包发我。",
      "你这边看这样处理行吗？",
      "请问周五下午发布是否可行？",
    ];
    for (const text of syntheticPositives) expect(detectAskWithoutCard(text).matched, `直接请求不应误伤：${text}`).toBe(true);
    const toleratedSchemeA: readonly string[] = [
      "麻烦你确认一下权限清单，我已将其整理好并归档。",
      "请你确认是否收到回执。我已经确认并回复对方了。",
    ];
    console.log(`[R125 r3 tolerated] ${JSON.stringify(toleratedSchemeA.map(text => ({ hit: detectAskWithoutCard(text).matched, text })))}`);
  });
});

// 仅用于测试内合成变体类型（避免把测试辅助类型带入生产 API）。
type askSyntheticCase = { id: string; category: AskR3Category; text: string };

// 编译期确保新增语料仍满足公共结构（id/polarity/text/tags）。
const _r3TypeCheck: readonly AskR3Entry[] = [...R125_ASK_R3_POSITIVES, ...R125_ASK_R3_NEGATIVES];
void _r3TypeCheck;
