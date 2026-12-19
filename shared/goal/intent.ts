/**
 * 目标模式意图的确定性核实（派单 63 REQ-18，纯函数，服务端与测试共用）。
 * 词表是唯一权威：目标模式 / /goal / goal mode（不区分大小写）。
 * 原话匹配先统一空白（连续空白折叠为单个空格、去首尾），再逐字包含比较；
 * 大小写不参与原话匹配（逐字），只参与意图词匹配。
 */

export const GOAL_INTENT_KEYWORDS = ["目标模式", "/goal", "goal mode"] as const;

/** 空白统一：连续空白（含换行/制表符/全角空格）折叠为单个空格，去首尾。 */
export function normalizeGoalWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 原话是否包含明确的目标模式意图词（统一空白后不区分大小写）。 */
export function hasGoalIntent(text: string): boolean {
  const normalized = normalizeGoalWhitespace(text).toLowerCase();
  return GOAL_INTENT_KEYWORDS.some(keyword => normalized.includes(keyword.toLowerCase()));
}

/** userQuote 是否逐字出现在用户最新消息中（先统一空白再比较）。 */
export function quoteInMessage(quote: string, message: string): boolean {
  const normalizedQuote = normalizeGoalWhitespace(quote);
  if (!normalizedQuote) return false;
  return normalizeGoalWhitespace(message).includes(normalizedQuote);
}