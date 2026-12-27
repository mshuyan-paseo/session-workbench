/**
 * R117（240-F4 M-01/M-02）：宿主消息送达证据的单一权威严格契约。
 *
 * 真实 Paseo 0.22.4 宿主事实（@getpaseo/client@0.22.4 + 本仓已落盘证据）：
 *  - 时间线 accepted 入回合的 user_message 必带非空 `turnId`；回合启动失败/取消时宿主以同一
 *    确定性 messageId 写入 `outcome:"rejected"`、无 turnId 的记录（wire 投影可能不下发 rejected 字段）；
 *  - queue.list 只证明宿主仍持有尚未完成/未入回合的消息，绝不证明已受理入回合；
 *  - 回执 pending → send 抛 agent_request_outcome_unknown；completed → deduplicated；异指纹 → key_conflict。
 *
 * choices 时间线与 goal/R88 送达核对必须共用本模块，禁止各自维护宽松判定。
 */

export type HostTimelineMatch =
  | { status: "accepted"; turnId: string }
  | { status: "unaccepted"; reason: "rejected" | "missing_turn" }
  | { status: "not_found" }
  | { status: "malformed" };

/**
 * 严格判定单页/多页时间线中同一确定性 messageId 的证据：
 *  - item.type === "user_message" 且 item.messageId/clientMessageId/id 命中；
 *  - 显式 rejected（entry/item rejected===true 或 outcome==="rejected"）→ unaccepted(rejected)；
 *  - entry.turnId 必须是非空字符串（trim 后非空）→ accepted；否则 unaccepted(missing_turn)；
 *  - 非对象条目 → malformed（由调用方 fail-closed 为 unknown）。
 * 采用首个命中条目的判定，保持既有 choices 探针「命中即定性」的保守语义。
 */
export function classifyHostTimelineEntries(entries: readonly unknown[], messageId: string): HostTimelineMatch {
  for (const rawEntry of entries) {
    if (rawEntry === null || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return { status: "malformed" };
    const entry = rawEntry as {
      item?: { type?: unknown; id?: unknown; messageId?: unknown; clientMessageId?: unknown; rejected?: unknown; outcome?: unknown } | null;
      turnId?: unknown;
      rejected?: unknown;
      outcome?: unknown;
    };
    const item = entry.item;
    if (!item || typeof item !== "object") continue;
    if (item.type !== "user_message") continue;
    const matched = item.messageId === messageId || item.clientMessageId === messageId || item.id === messageId;
    if (!matched) continue;
    const explicitlyRejected = entry.rejected === true || entry.outcome === "rejected"
      || item.rejected === true || item.outcome === "rejected";
    if (explicitlyRejected) return { status: "unaccepted", reason: "rejected" };
    const turnId = entry.turnId;
    if (typeof turnId !== "string" || turnId.trim().length === 0) return { status: "unaccepted", reason: "missing_turn" };
    return { status: "accepted", turnId };
  }
  return { status: "not_found" };
}

export type HostQueueLookupResult =
  | { ok: true; present: boolean }
  | { ok: false; error: Error };

const TERMINAL_QUEUE_STATES = new Set(["withdrawn", "delivered", "failed", "cancelled", "canceled", "completed", "rejected", "removed"]);

/**
 * 严格校验 queue.list 响应并查找同一 messageId 的未完成队列项：
 *  - 响应缺失/非对象、items 非数组（undefined 视为空）→ ok:false（unknown，绝不按空队列判 absent）；
 *  - 命中 id/messageId/clientMessageId 且未处于终态 → present:true（宿主仍持有，非已入回合）。
 */
export function lookupHostQueueMessage(result: unknown, messageId: string): HostQueueLookupResult {
  if (result === null || result === undefined || typeof result !== "object") {
    return { ok: false, error: new Error("宿主队列查询返回空/畸形结果，无法确认未送达") };
  }
  const rawItems = (result as { items?: unknown }).items;
  if (!Array.isArray(rawItems)) {
    return { ok: false, error: new Error("宿主队列响应缺少 items 数组，无法确认未送达") };
  }
  const items = rawItems as readonly unknown[];
  for (const rawItem of items) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const item = rawItem as { id?: unknown; messageId?: unknown; clientMessageId?: unknown; state?: unknown };
    if (typeof item.state === "string" && TERMINAL_QUEUE_STATES.has(item.state.toLowerCase())) continue;
    if (item.messageId === messageId || item.clientMessageId === messageId || item.id === messageId) {
      return { ok: true, present: true };
    }
  }
  return { ok: true, present: false };
}

/**
 * 区分「宿主回执未定/重复/待定/超时」与确定拒绝：
 * uncertain 必须走统一时间线+队列核对，绝不直接伪失败或盲目重发。
 */
export function isUncertainHostSendError(error: unknown): boolean {
  const record = error !== null && typeof error === "object" ? error as Record<string, unknown> : null;
  const parts = [
    typeof error === "string" ? error : undefined,
    record?.message,
    record?.code,
    record?.name,
    record?.errorCode,
  ].filter((value): value is string => typeof value === "string");
  const normalized = parts.join(" ").toLowerCase();
  if (normalized.length === 0) return false;
  return /agent_request_(?:outcome_unknown|key_conflict|duplicate|pending|in_progress)|outcome_unknown|key_conflict|duplicate|already[\s_-]+(?:sent|delivered|accepted|queued|admitted|pending|processing|exists|dispatched)|in[\s_-]?progress|pending[\s_-]+(?:receipt|request|message)|receipt[\s_-]+pending|request[\s_-]+pending|still[\s_-]+pending|timeout|timed[\s_-]+out|超时/.test(normalized);
}

/**
 * R185 r2：传输层断线/超时/暂时不可达属于“结果待确认”，与确定性宿主拒绝区分。卡片带图直发、
 * 纯图通道与 R184 outbox 共用同一分类器；只有确定拒绝才允许落 failed。
 */
export function isTransientNetworkSendError(error: unknown): boolean {
  const record = error !== null && typeof error === "object" ? error as Record<string, unknown> : null;
  const parts = [
    typeof error === "string" ? error : undefined,
    record?.message, record?.code, record?.name, record?.errorCode,
  ].filter((value): value is string => typeof value === "string");
  const normalized = parts.join(" ").toLowerCase();
  if (normalized.length === 0) return false;
  return /econnreset|econnrefused|econnaborted|etimedout|ehostunreach|enetunreach|eai_again|eagain|socket hang up|fetch failed|network(?:[\s_-]+error)?|temporarily unavailable|service unavailable|bad gateway|gateway timeout|connection (?:reset|refused|closed|aborted)|连接(?:重置|中断|断开|被重置)|网络(?:错误|异常|抖动|不可用|超时)|临时不可用|网关超时/.test(normalized);
}
