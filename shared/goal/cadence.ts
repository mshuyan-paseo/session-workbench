import type { GoalDoc, GoalFailureStreak, GoalRetryPlan, GoalStopReason } from "./contracts.ts";

/**
 * 派单151-S / R57（设计四点七）：续跑节奏唯一规则源。
 * 纯函数、可注入时钟/随机数；生产默认值与测试缩短参数分离，不得在别处复制阈值。
 */
export const GOAL_MINUTE_MS = 60_000;
export const GOAL_HOUR_MS = 60 * GOAL_MINUTE_MS;
export const GOAL_DAY_MS = 24 * GOAL_HOUR_MS;

/** 临时错误：1、2、5、10、30 分钟后重试，之后每 30 分钟；连续失败满 24 小时停。 */
export const GOAL_TRANSIENT_BACKOFF_MS = [1, 2, 5, 10, 30].map(minutes => minutes * GOAL_MINUTE_MS) as readonly number[];
export const GOAL_TRANSIENT_STEADY_MS = 30 * GOAL_MINUTE_MS;
export const GOAL_TRANSIENT_WINDOW_MS = GOAL_DAY_MS;
/** 限额无重置时间：每 30 分钟，满 8 天停。 */
export const GOAL_QUOTA_UNKNOWN_INTERVAL_MS = 30 * GOAL_MINUTE_MS;
export const GOAL_QUOTA_UNKNOWN_WINDOW_MS = 8 * GOAL_DAY_MS;
/** 限额有重置时间：重置点后 60～120 秒（基础 60s + 0～60s 错峰）。 */
export const GOAL_QUOTA_RESET_BASE_DELAY_MS = 60_000;
export const GOAL_QUOTA_RESET_MAX_DELAY_MS = 120_000;
/** 所有计划错开 0～60 秒随机量；24 小时上限判断用生产绝对窗口。 */
export const GOAL_PLAN_JITTER_MAX_MS = 60_000;
/** 任意 5 分钟内已发 5 次续跑即停（频繁停下）。 */
export const GOAL_FREQUENCY_WINDOW_MS = 5 * GOAL_MINUTE_MS;
export const GOAL_FREQUENCY_LIMIT = 5;
/** 近 5 次续跑时间。 */
export const GOAL_RECENT_CONTINUATIONS_LIMIT = 5;

export type GoalFailureKind = "transient" | "quota" | "unrecoverable";

export interface GoalFailureClassification {
  /** transient=可重试临时错误；quota=限额；unrecoverable=登录/权限/模型/上下文等不可恢复。 */
  kind: GoalFailureKind;
  reason: GoalStopReason;
}

/** 仅供测试/真实隔离宿主测试专用环境缩短等待；未给出的字段沿用生产默认值。 */
export interface GoalCadenceOverrides {
  transientBackoffMs?: readonly number[];
  transientSteadyMs?: number;
  transientWindowMs?: number;
  quotaUnknownIntervalMs?: number;
  quotaUnknownWindowMs?: number;
  quotaResetBaseDelayMs?: number;
  quotaResetMaxDelayMs?: number;
  jitterMaxMs?: number;
  frequencyWindowMs?: number;
  frequencyLimit?: number;
}

export interface GoalCadenceConfig {
  transientBackoffMs: readonly number[];
  transientSteadyMs: number;
  transientWindowMs: number;
  quotaUnknownIntervalMs: number;
  quotaUnknownWindowMs: number;
  quotaResetBaseDelayMs: number;
  quotaResetMaxDelayMs: number;
  jitterMaxMs: number;
  frequencyWindowMs: number;
  frequencyLimit: number;
}

export const DEFAULT_GOAL_CADENCE: GoalCadenceConfig = Object.freeze({
  transientBackoffMs: GOAL_TRANSIENT_BACKOFF_MS,
  transientSteadyMs: GOAL_TRANSIENT_STEADY_MS,
  transientWindowMs: GOAL_TRANSIENT_WINDOW_MS,
  quotaUnknownIntervalMs: GOAL_QUOTA_UNKNOWN_INTERVAL_MS,
  quotaUnknownWindowMs: GOAL_QUOTA_UNKNOWN_WINDOW_MS,
  quotaResetBaseDelayMs: GOAL_QUOTA_RESET_BASE_DELAY_MS,
  quotaResetMaxDelayMs: GOAL_QUOTA_RESET_MAX_DELAY_MS,
  jitterMaxMs: GOAL_PLAN_JITTER_MAX_MS,
  frequencyWindowMs: GOAL_FREQUENCY_WINDOW_MS,
  frequencyLimit: GOAL_FREQUENCY_LIMIT,
});

export function resolveGoalCadence(overrides?: GoalCadenceOverrides | null): GoalCadenceConfig {
  if (!overrides) return DEFAULT_GOAL_CADENCE;
  return { ...DEFAULT_GOAL_CADENCE, ...overrides };
}

/** 解析测试专用环境注入（仅 index.server 使用；生产无该环境时恒为默认值）。 */
export function parseGoalCadenceOverrides(raw: string | undefined | null): GoalCadenceOverrides | undefined {
  if (!raw || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const out: GoalCadenceOverrides = {};
    const nums = ["transientSteadyMs", "transientWindowMs", "quotaUnknownIntervalMs", "quotaUnknownWindowMs", "quotaResetBaseDelayMs", "quotaResetMaxDelayMs", "jitterMaxMs", "frequencyWindowMs", "frequencyLimit"] as const;
    for (const key of nums) {
      const v = parsed[key];
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) (out as Record<string, unknown>)[key] = Math.floor(v);
    }
    if (Array.isArray(parsed.transientBackoffMs) && parsed.transientBackoffMs.length > 0 && parsed.transientBackoffMs.every(v => typeof v === "number" && Number.isFinite(v) && v >= 0)) {
      out.transientBackoffMs = (parsed.transientBackoffMs as number[]).map(v => Math.floor(v));
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch { return undefined; }
}

/*
 * R57 第三轮 R1：有序、可读的分诊规则表。每条只做完整码/明确分段或明确文案匹配，不用 auth、limit 之类裸子串。
 * 真实样例与出处：
 * - DSH 0.3.0-rc.4：ACCOUNT_SIGN_IN_REQUIRED/ACCOUNT_TOKEN_INVALID/MISSING_CREDENTIAL；RATE_LIMIT("Rate limit exceeded")；
 *   ACL "Sign in to DeepSeek..."、无 API key、Insufficient Balance/ACCOUNT_QUOTA。
 * - agy 1.6.2 可执行文件：authentication expired；Agy 执行器错误以文本 "\n⚠ agent executor error: ...\n" 透传。
 * - Claude Code 2.1.356/SDK：Invalid API key · Please run /login；OAuth token expired；5-hour/weekly usage credits 文案。
 * - 复审真实 503：session_resolution_failed、dsh_supplier_unavailable（判临时）；Google API_KEY_INVALID "API key not valid"；
 *   OpenAI "Incorrect API key provided"；rate_limit_error + monthly spending limit（判限额）。
 */
const TRIAGE = {
  fatalCode: /(?:^|[_-])(?:authentication_error|authentication_failed|invalid_api_key|api_key_invalid|api_key_expired|api_key_revoked|invalid_grant|unauthorized|permission_error|permission_denied|forbidden|access_denied|model_not_found|model_not_supported|model_unsupported|not_found_error|context_length_exceeded|invalid_credential|invalid_credentials|missing_credential|no_credential_store|account_sign_in_required|account_token_invalid|signed_out)(?:$|[_-])|^(?:401|403|404)$/,
  quotaCode: /(?:^|[_-])(?:quota|quota_exceeded|insufficient_quota|usage_limit|insufficient_balance|insufficient_credits|insufficient_credit|insufficient_funds|credit_exhausted|credits_exhausted|billing|billing_hard_limit|payment_required|spending_limit)(?:$|[_-])|^402$/,
  transientCode: /(?:^|[_-])(?:rate_limit|rate_limit_error|rate_limited|too_many_requests|overload|overloaded|server_error|internal_server_error|service_unavailable|temporarily_unavailable|bad_gateway|gateway_timeout|unavailable|timeout|timed_out)(?:$|[_-])|^(?:429|500|502|503|504)$/,
  networkCode: /timeout|timed[_ -]?out|etimedout|esockettimedout|econnaborted|eai_again|enotfound|econnreset|econnrefused|und_err|network|socket/,
  quotaText: /quota|usage limit|usage credits|usage allocation|extra usage|insufficient (?:quota|credits?|balance|funds)|余额不足|欠费|充值|额度已?用?尽|额度不足|超出配额|hit your (?:[\w-]+ )?(?:limit|quota)|reached your (?:[\w-]+ )?(?:limit|quota)|out of (?:usage|extra usage|credits|quota)|plan limit|credit balance|credits? (?:exhausted|used up)|payment required|exceeded your current quota|monthly (?:spending )?limit|spending limit|billing (?:hard )?limit|increase (?:your )?(?:quota|usage limit|usage|limits?)/i,
  fatalText: /invalid api key|api key (?:is )?not valid|incorrect api key|invalid x-api-key|authentication (?:error|failed|expired)|authentication_expired|oauth token (?:has expired|is invalid|expired)|please run \/login|not authenticated|login required|api key.*(?:invalid|not valid|expired|missing|revoked)|no api key for provider route|missing credential|no credential|please sign in again|\bsign in again\b|\bsign in to (?:deepseek|claude|anthropic|openai|antigravity|use)\b|signed out before this request finished|\baccount (?:has been )?(?:signed out|disabled|suspended)\b|\bnot signed in\b|unauthorized|密钥.*(?:失效|无效|缺失)|登录.*(?:失效|过期)|permission denied|do not have access|does not have access|not have permission|you may not have permission|not authorized|your organization has been disabled|your org is out of usage · contact your admin|this service is disabled for your org|无权限|没有权限|权限不足|model[: ] .*not found|model .*does not exist|model_not_found|there'?s an issue with the selected model|may not exist or you may not have access|模型不存在|prompt is too long|input is too long|context length exceeded|maximum context length|context window.*(?:exceed|too)|too many tokens (?:for|in) (?:the )?(?:context|prompt|model)|exceeds? (?:the )?(?:model'?s )?(?:maximum )?context|上下文.*(?:超长|过长|超过)/i,
  networkText: /timeout|timed out|etimedout|econnreset|econnrefused|enotfound|eai_again|network error|network is unreachable|fetch failed|socket hang up|connection reset|request was aborted|temporarily unavailable|service unavailable|overloaded|连接超时|网络超时|网络错误|网络不可用/i,
  transientText: /rate[ _-]?limit(?:ed|ing)? exceeded|rate limit reached|too many requests|internal (?:server )?error|bad gateway|gateway timeout|\b(?:429|500|502|503|504)\b/i,
};
const NETWORK_CODE_RE = /timeout|timed[_ -]?out|etimedout|esockettimedout|econnaborted|eai_again|enotfound|econnreset|econnrefused|und_err|network|socket/;
const NETWORK_TEXT_RE = /timeout|timed out|etimedout|econnreset|econnrefused|enotfound|eai_again|network error|network is unreachable|fetch failed|socket hang up|connection reset|request was aborted|temporarily unavailable|service unavailable|overloaded|连接超时|网络超时|网络错误|网络不可用/i;
const TRANSIENT_TEXT_RE = /rate[ _-]?limit(?:ed|ing)? exceeded|rate limit reached|too many requests|internal (?:server )?error|bad gateway|gateway timeout|\b(?:429|500|502|503|504)\b/i;
const PROCESS_CODE_RE = /process[_ -]?exit|agent[_ -]?exit|exited|exit[_ -]?code/;
const PROCESS_TEXT_RE = /exited unexpectedly|process exited|agent process exited|exited with code|exited code|进程退出|子进程退出|agent exited/i;

/**
 * 不可恢复分类（真实来源样例）：
 * - Claude SDK sdk.mjs 的 usage-credit 文案属于限额（"You've hit your…"/"You've reached your…"/"You're out of usage credits"/"Your org is out of usage…"/"Your seat type doesn't include usage credits"/"Your usage allocation has been disabled by your admin"/"Your group's usage limit is set to $0"/"You're out of extra usage"）；
 * - Claude Code / Anthropic API 登录、权限、模型、上下文错误原文（SDK is_error result 透传）："Invalid API key · Please run /login"、"OAuth token has expired"、"authentication_error"、"permission_error"、"You do not have access to Claude"、"model: … not found"、"There's an issue with the selected model (…). It may not exist or you may not have access to it."、"prompt is too long: … tokens > … maximum"、"context_length_exceeded"。
 * 仅明确命中才判不可恢复；其余（含无法分类）按临时错误处理。
 */
const FATAL_TEXT_RE = /invalid api key|invalid x-api-key|authentication (?:error|failed|expired)|authentication_expired|oauth token (?:has expired|is invalid|expired)|please run \/login|not authenticated|login required|api key.*(?:invalid|expired|missing)|no api key for provider route|missing credential|no credential|please sign in again|\bsign in again\b|\bsign in to (?:deepseek|claude|anthropic|openai|antigravity|use)\b|signed out before this request finished|\baccount (?:has been )?(?:signed out|disabled|suspended)\b|\bnot signed in\b|unauthorized|密钥.*(?:失效|无效|缺失)|登录.*(?:失效|过期)|permission denied|do not have access|does not have access|not have permission|you may not have permission|not authorized|your organization has been disabled|your org is out of usage · contact your admin|this service is disabled for your org|无权限|没有权限|权限不足|model[: ] .*not found|model .*does not exist|model_not_found|there'?s an issue with the selected model|may not exist or you may not have access|模型不存在|prompt is too long|input is too long|context length exceeded|maximum context length|context window.*(?:exceed|too)|too many tokens|exceeds? (?:the )?(?:model'?s )?maximum|上下文.*(?:超长|过长|超过)/i;

/** 失败分类唯一入口；guardStatus=quota_wait 优先按限额。无法分类→临时错误(turn_failed)。 */
export function classifyGoalFailure(message: string | undefined | null, code: string | undefined | null, guardStatus: "idle" | "switching" | "quota_wait" = "idle"): GoalFailureClassification {
  const c = (code ?? "").toLowerCase();
  const m = (message ?? "").toLowerCase();
  // 1 明确认证/无效密钥码；2 软守卫限额态（明确 unrecoverable 已先返回，不被守卫掩盖）；3 明确额度码；4 明确额度/套餐文案。
  if (TRIAGE.fatalCode.test(c)) return { kind: "unrecoverable", reason: "unrecoverable" };
  if (guardStatus === "quota_wait") return TRIAGE.fatalText.test(m) ? { kind: "unrecoverable", reason: "unrecoverable" } : { kind: "quota", reason: "quota_wait" };
  if (TRIAGE.quotaCode.test(c)) return { kind: "quota", reason: "quota_wait" };
  if (TRIAGE.quotaText.test(m)) return { kind: "quota", reason: "quota_wait" };
  // 5 明确限流/429/过载/5xx 码先于上下文长度等文案，故 auth_service_unavailable/503/限流+too many tokens 都只临时。
  if (TRIAGE.transientCode.test(c)) return { kind: "transient", reason: "turn_failed" };
  if (TRIAGE.fatalText.test(m)) return { kind: "unrecoverable", reason: "unrecoverable" };
  if (TRIAGE.networkCode.test(c) || TRIAGE.networkText.test(m)) return { kind: "transient", reason: "network_timeout" };
  if (TRIAGE.transientText.test(m)) return { kind: "transient", reason: "turn_failed" };
  if (PROCESS_CODE_RE.test(c) || PROCESS_TEXT_RE.test(m)) return { kind: "transient", reason: "process_exit" };
  return { kind: "transient", reason: "turn_failed" };
}

// ---- 重置时间解析（纯函数） ----

interface ZonedParts { year: number; month: number; day: number; hour: number; minute: number; second: number; }
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat | null {
  const cached = formatterCache.get(timeZone);
  if (cached) return cached;
  try {
    const fmt = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    formatterCache.set(timeZone, fmt);
    return fmt;
  } catch { return null; }
}

export function isValidTimeZone(timeZone: string): boolean { return formatterFor(timeZone) !== null; }

function partsIn(timeZone: string, epochMs: number): ZonedParts | null {
  const fmt = formatterFor(timeZone);
  if (!fmt) return null;
  try {
    const parts = fmt.formatToParts(new Date(epochMs));
    const get = (type: string) => Number(parts.find(p => p.type === type)?.value);
    const year = get("year"); const month = get("month"); const day = get("day");
    let hour = get("hour"); const minute = get("minute"); const second = get("second");
    if (hour === 24) hour = 0;
    if (![year, month, day, hour, minute, second].every(Number.isFinite)) return null;
    return { year, month, day, hour, minute, second };
  } catch { return null; }
}

function wallAsUtc(year: number, month: number, day: number, hour: number, minute: number): number {
  return Date.UTC(year, month - 1, day, hour, minute, 0, 0);
}

/** 把某时区的本地墙钟时间换算为 epoch；处理夏令时偏移跳变。 */
export function zonedWallTimeToEpoch(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number | null {
  const desired = wallAsUtc(year, month, day, hour, minute);
  let guess = desired;
  for (let i = 0; i < 4; i++) {
    const p = partsIn(timeZone, guess);
    if (!p) return null;
    const actual = wallAsUtc(p.year, p.month, p.day, p.hour, p.minute);
    const diff = desired - actual;
    if (diff === 0) return guess;
    guess += diff;
  }
  const finalParts = partsIn(timeZone, guess);
  if (!finalParts) return null;
  return wallAsUtc(finalParts.year, finalParts.month, finalParts.day, finalParts.hour, finalParts.minute) === desired ? guess : null;
}

function addWallDays(year: number, month: number, day: number, delta: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

const MONTHS: Record<string, number> = { jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12 };

const WEEKDAYS: Record<string, number> = {
  sunday: 0, sun: 0, monday: 1, mon: 1, tuesday: 2, tue: 2, tues: 2, wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4, friday: 5, fri: 5, saturday: 6, sat: 6,
};
const RESET_RE = /\bresets?(?:\s+at|\s+on)?\s+(?:(?<weekday>monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues|tue|thurs|thur|thu|wed|fri|sat|sun)\b\s*,?\s*(?:at\s+)?|(?<month>[A-Za-z]{3,9})\s+(?<mday>\d{1,2})(?:,?\s+(?<myear>\d{4}))?|(?<iyear>\d{4})-(?<imonth>\d{2})-(?<iday>\d{2}))?(?:,?\s+(?:at\s+)?)?(?<hour>\d{1,2})(?::(?<minute>\d{2}))?\s*(?<ampm>am|pm)?\s*(?:\((?<tz>[A-Za-z][A-Za-z0-9_+\-/]*)\)|\b(?<tz2>(?:UTC|GMT|Etc\/[A-Za-z0-9_+\-]+|[A-Za-z]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?))\b)/i;

/**
 * 解析失败文字中的重置时间，返回失败时刻之后最近一次（epoch ms）。
 * - 时区必填（IANA 括号内或 UTC/Area/City）；缺时区/非法时区返回 null，不猜。
 * - 仅时刻：当天将来说明未到；已过 ≤10 分钟视为刚已重置，返回当天该时刻（不再推到次日）；已过 >10 分钟取次日。
 * - 星期：按目标时区当地日历取下一次该星期墙钟；当天尚未到取当天，刚过≤10分钟视作本次刚重置，
 *   当天已过超过宽限取下周同一天；跨夏令时用日历日+IANA墙钟换算，春季不存在/无效墙钟返回 null。
 * - 带日期：严格按该日期时刻（过期超过宽限不滚动）。
 * - 无法解析/非法日期/非法墙钟（如 25:00）返回 null。
 */
export function parseQuotaResetAt(message: string | undefined | null, failedAt: number): number | null {
  if (!message || !Number.isFinite(failedAt)) return null;
  const m = RESET_RE.exec(message);
  if (!m?.groups) return null;
  const tz = m.groups.tz ?? m.groups.tz2;
  if (!tz || !isValidTimeZone(tz)) return null;
  const minute = m.groups.minute !== undefined ? Number(m.groups.minute) : 0;
  let hour = Number(m.groups.hour);
  const ampm = m.groups.ampm?.toLowerCase();
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  if (ampm) {
    if (hour < 1 || hour > 12) return null;
    if (ampm === "am") hour = hour === 12 ? 0 : hour;
    else hour = hour === 12 ? 12 : hour + 12;
  } else if (hour < 0 || hour > 23) return null;

  const localNow = partsIn(tz, failedAt);
  if (!localNow) return null;
  const GRACE_MS = 10 * 60_000;

  if (m.groups.weekday) {
    const targetDow = WEEKDAYS[m.groups.weekday.toLowerCase()];
    if (targetDow === undefined) return null;
    const localDow = new Date(Date.UTC(localNow.year, localNow.month - 1, localNow.day)).getUTCDay();
    const delta = (targetDow - localDow + 7) % 7;
    const candidateDate = addWallDays(localNow.year, localNow.month, localNow.day, delta);
    const epochOf = (date: { year: number; month: number; day: number }): number | null => {
      const epoch = zonedWallTimeToEpoch(date.year, date.month, date.day, hour, minute, tz);
      if (epoch === null) return null;
      const verify = partsIn(tz, epoch);
      return verify && verify.year === date.year && verify.month === date.month && verify.day === date.day && verify.hour === hour && verify.minute === minute ? epoch : null;
    };
    const candidate = epochOf(candidateDate);
    if (candidate === null) return null;
    if (candidate >= failedAt || failedAt - candidate <= GRACE_MS) return candidate;
    const nextWeek = addWallDays(candidateDate.year, candidateDate.month, candidateDate.day, 7);
    return epochOf(nextWeek);
  }

  let date: { year: number; month: number; day: number } | null = null;
  let hasExplicitDate = false;
  if (m.groups.month) {
    const month = MONTHS[m.groups.month.toLowerCase()];
    const day = Number(m.groups.mday);
    if (!month || !Number.isInteger(day) || day < 1 || day > 31) return null;
    let year = m.groups.myear ? Number(m.groups.myear) : localNow.year;
    date = { year, month, day };
    hasExplicitDate = true;
    // 月日不带年份：若当年该日期已经过去超过宽限，则取下一年的该日期。
    if (!m.groups.myear) {
      const candidate = zonedWallTimeToEpoch(year, month, day, hour, minute, tz);
      if (candidate === null) return null;
      if (candidate < failedAt - GRACE_MS) { year += 1; date = { year, month, day }; }
    }
    const epoch = zonedWallTimeToEpoch(date.year, date.month, date.day, hour, minute, tz);
    if (epoch === null) return null;
    // 校验墙钟存在（例如 2 月 30 日会被 Date 进位，拒绝）。
    const verify = partsIn(tz, epoch);
    if (!verify || verify.month !== date.month || verify.day !== date.day || verify.hour !== hour || verify.minute !== minute) {
      // DST 春季不存在的墙钟时间无法代表该时区本地时刻；退回不猜。
      return null;
    }
    if (epoch < failedAt - GRACE_MS) return null;
    return epoch;
  } else if (m.groups.iyear) {
    const year = Number(m.groups.iyear); const month = Number(m.groups.imonth); const day = Number(m.groups.iday);
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(day) || day < 1 || day > 31) return null;
    date = { year, month, day };
    const epoch = zonedWallTimeToEpoch(year, month, day, hour, minute, tz);
    if (epoch === null) return null;
    const verify = partsIn(tz, epoch);
    if (!verify || verify.month !== month || verify.day !== day || verify.hour !== hour || verify.minute !== minute) return null;
    return epoch < failedAt - GRACE_MS ? null : epoch;
  }
  // 仅时刻（无日期）：按失败时刻在目标时区的本地日期求最近一次。
  const today = zonedWallTimeToEpoch(localNow.year, localNow.month, localNow.day, hour, minute, tz);
  if (today === null) return null;
  if (today >= failedAt) return today;
  if (failedAt - today <= GRACE_MS) return today;
  const nextDay = addWallDays(localNow.year, localNow.month, localNow.day, 1);
  const tomorrow = zonedWallTimeToEpoch(nextDay.year, nextDay.month, nextDay.day, hour, minute, tz);
  if (tomorrow === null) return null;
  if (hasExplicitDate && !date) return null;
  return tomorrow;
}

/** 从官方 paseo.providers.listUsage() 返回值中提取该 Provider 已用尽窗口最晚 resetsAt。 */
export function exhaustedQuotaResetFromUsage(payload: unknown, provider: string, failedAt: number): number | null {
  if (!payload || typeof payload !== "object") return null;
  const providers = (payload as { providers?: unknown }).providers;
  if (!Array.isArray(providers)) return null;
  let latest: number | null = null;
  for (const raw of providers) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as { providerId?: unknown; status?: unknown; windows?: unknown };
    if (typeof entry.providerId !== "string") continue;
    if (!(entry.providerId === provider || provider.startsWith(`${entry.providerId}/`))) continue;
    if (entry.status !== "available" || !Array.isArray(entry.windows)) continue;
    for (const w of entry.windows) {
      if (!w || typeof w !== "object") continue;
      const win = w as { usedPct?: unknown; remainingPct?: unknown; resetsAt?: unknown };
      const exhausted = (typeof win.remainingPct === "number" && Number.isFinite(win.remainingPct) && win.remainingPct <= 0)
        || (typeof win.usedPct === "number" && Number.isFinite(win.usedPct) && win.usedPct >= 100);
      if (!exhausted || typeof win.resetsAt !== "string") continue;
      const at = Date.parse(win.resetsAt);
      if (!Number.isFinite(at)) continue;
      // 已过期（超过10分钟宽限）或超过8天均不可用；最晚的合格窗口胜出。
      if (at < failedAt - 10 * 60_000) continue;
      if (at > failedAt + GOAL_QUOTA_UNKNOWN_WINDOW_MS) continue;
      if (latest === null || at > latest) latest = at;
    }
  }
  return latest;
}

/** 临时错误的随机错峰 0～jitterMax（含端点，整数毫秒）。random 必须落 [0,1)。 */
export function planJitter(random: () => number, config: GoalCadenceConfig = DEFAULT_GOAL_CADENCE): number {
  const r = random();
  const clamped = Number.isFinite(r) ? Math.min(Math.max(r, 0), 0.999999999) : 0;
  return Math.floor(clamped * (config.jitterMaxMs + 1));
}

export interface BuildFailurePlanInput {
  now: number;
  classification: GoalFailureClassification;
  /** 已知额度重置点（文字或用量源已解析）；null/undefined 表示取不到。 */
  resetAt?: number | null;
  previous?: GoalFailureStreak;
  planId: string;
  random: () => number;
  config?: GoalCadenceConfig;
}

export interface BuildFailurePlanResult {
  /** 写入下次重试计划；不可恢复/到期停下时无。 */
  plan?: GoalRetryPlan;
  /** 直接停止的阻碍；否则为 undefined。 */
  stoppedObstruction?: { reason: "unrecoverable" | "retry_exhausted"; since: number; detail?: string };
  /** 更新后的失败串（计划/停下时都记录；成功/用户操作清零）。 */
  streak?: GoalFailureStreak;
}

/** 失败后节奏唯一计算：返回计划或直接停；不读写外部状态。 */
export function buildFailurePlan(input: BuildFailurePlanInput): BuildFailurePlanResult {
  const config = input.config ?? DEFAULT_GOAL_CADENCE;
  const { now, classification } = input;
  if (classification.kind === "unrecoverable") {
    return { stoppedObstruction: { reason: "unrecoverable", since: now }, streak: undefined };
  }
  const failures = (input.previous?.count ?? 0) + 1;
  const firstFailureAt = input.previous?.firstFailureAt ?? now;
  const streak: GoalFailureStreak = { count: failures, firstFailureAt, kind: classification.kind };
  if (classification.kind === "quota") {
    const resetAt = input.resetAt ?? null;
    // “超过8天按取不到”用生产绝对期限；测试缩短 quotaUnknownWindowMs 只影响无限额停等的模拟时长，不把未来11小时重置误判过期。
    const validReset = resetAt !== null && Number.isFinite(resetAt) && resetAt >= now - 10 * 60_000 && resetAt <= now + GOAL_QUOTA_UNKNOWN_WINDOW_MS ? resetAt : null;
    if (validReset !== null) {
      const base = Math.max(now, validReset) + config.quotaResetBaseDelayMs;
      const jitter = planJitter(input.random, config);
      const at = Math.floor(Math.min(base + jitter, Math.max(now, validReset) + config.quotaResetMaxDelayMs));
      return { streak, plan: { id: input.planId, at, reason: "quota_wait", failures, firstFailureAt, mode: "quota_reset" } };
    }
    if (now - firstFailureAt >= config.quotaUnknownWindowMs) {
      return { streak: undefined, stoppedObstruction: { reason: "retry_exhausted", since: now } };
    }
    const at = Math.floor(now + config.quotaUnknownIntervalMs + planJitter(input.random, config));
    return { streak, plan: { id: input.planId, at, reason: "quota_wait", failures, firstFailureAt, mode: "quota_unknown" } };
  }
  // transient
  if (now - firstFailureAt >= config.transientWindowMs) {
    return { streak: undefined, stoppedObstruction: { reason: "retry_exhausted", since: now } };
  }
  const delay = failures <= config.transientBackoffMs.length ? config.transientBackoffMs[failures - 1]! : config.transientSteadyMs;
  const at = Math.floor(now + delay + planJitter(input.random, config));
  return { streak, plan: { id: input.planId, at, reason: classification.reason, failures, firstFailureAt, mode: "transient" } };
}

/** 任意 5 分钟内已发次数（仅统计轨道内且有记录的续跑）。 */
export function recentContinuationCount(doc: Pick<GoalDoc, "recentContinuations">, now: number, config: GoalCadenceConfig = DEFAULT_GOAL_CADENCE): number {
  // R57-08：回拨后已记录时间戳可能落在 now 之后；按“仍在窗口内”计入（now-t 为负必小于窗口），
  // 不得因未来时间戳失真而释放可发送次数。时钟追上后仍按正常窗口滑出。
  return (doc.recentContinuations ?? []).filter(t => Number.isFinite(t) && now - t < config.frequencyWindowMs).length;
}

export function isTooFrequent(doc: Pick<GoalDoc, "recentContinuations">, now: number, config: GoalCadenceConfig = DEFAULT_GOAL_CADENCE): boolean {
  return recentContinuationCount(doc, now, config) >= config.frequencyLimit;
}

/** 追加一次已发出续跑（保留近5次时间）。 */
export function appendRecentContinuation(existing: readonly number[] | undefined, now: number): number[] {
  return [...(existing ?? []), now].slice(-GOAL_RECENT_CONTINUATIONS_LIMIT);
}

/** 本地时间 HH:mm（等待重试显示）。 */
export function formatLocalRetryTime(at: number): string {
  const d = new Date(at);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}
