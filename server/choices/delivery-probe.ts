/**
 * R110：确认卡片回传送达核对（只读宿主公开时间线）。
 *
 * 真实 Paseo 0.22.4 契约（@getpaseo/client@0.22.4 的 PaseoAgentHandle.timeline.refetch →
 * daemonClient.fetchAgentTimeline → fetch_agent_timeline_request；宿主 session.js:
 * handleFetchAgentTimelineRequest 返回 fetch_agent_timeline_response payload）：
 *  - 返回 `{ entries: Array<{ item }>, hasOlder, startCursor, endCursor, error, ... }`；
 *  - 已提交的人类消息为 `item.type === "user_message"`，同一条确定性发送 messageId 同时写入
 *    `item.clientMessageId` 与 `item.messageId`（宿主 agent-manager.js recordSubmittedPrompt /
 *    formatSubmittedTimelineItem / reconcileSubmittedPromptEcho；envelope.js projectedMessageIds）；
 *  - `refetch` 遇 payload.error 会抛错；`hasOlder` 为 true 时用 `startCursor` + direction:"before"
 *    继续向前翻页，直到找到或确认历史耗尽；
 *  - 任何接口缺失、抛错、payload.error、分页游标不推进或超过有界页数 → unknown，绝不盲判已送达/未送达。
 */

export type ChoiceDeliveryProbeResult =
  | { status: "delivered" }
  | { status: "absent" }
  | { status: "unknown"; error: unknown };

/** 单次核对最多向前翻 20 页 × 200 条；更早历史未核完时按 unknown 保守转可重试，不冒充结论。 */
export const CHOICE_TIMELINE_PROBE_PAGE_LIMIT = 200;
export const CHOICE_TIMELINE_PROBE_MAX_PAGES = 20;

export async function probeChoiceTimelineDelivery(
  paseo: any,
  agentId: string,
  messageId: string,
): Promise<ChoiceDeliveryProbeResult> {
  try {
    const timeline = paseo?.agents?.ref?.(agentId)?.timeline;
    if (!timeline || typeof timeline.refetch !== "function") {
      return { status: "unknown", error: new Error("宿主未提供会话时间线查询接口") };
    }
    let cursor: { epoch?: unknown; seq?: unknown } | undefined;
    let direction: "tail" | "before" = "tail";
    for (let page = 0; page < CHOICE_TIMELINE_PROBE_MAX_PAGES; page += 1) {
      const payload = await timeline.refetch({
        direction,
        limit: CHOICE_TIMELINE_PROBE_PAGE_LIMIT,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      if (!payload || payload.error !== undefined && payload.error !== null) {
        return { status: "unknown", error: new Error(String(payload?.error ?? "时间线查询返回空结果")) };
      }
      const entries: unknown[] = Array.isArray(payload.entries) ? payload.entries : [];
      for (const rawEntry of entries) {
        const item = (rawEntry as { item?: { type?: unknown; messageId?: unknown; clientMessageId?: unknown } } | null)?.item;
        if (item?.type !== "user_message") continue;
        if (item.messageId === messageId || item.clientMessageId === messageId) return { status: "delivered" };
      }
      if (payload.hasOlder !== true) return { status: "absent" };
      const next = payload.startCursor as { epoch?: unknown; seq?: unknown } | null | undefined;
      if (!next || typeof next !== "object") {
        return { status: "unknown", error: new Error("时间线仍有更早历史但缺少分页游标") };
      }
      if (cursor && next.epoch === cursor.epoch && next.seq === cursor.seq) {
        return { status: "unknown", error: new Error("时间线分页游标未推进") };
      }
      if (page === CHOICE_TIMELINE_PROBE_MAX_PAGES - 1) {
        return { status: "unknown", error: new Error("时间线历史超过核对页数上限") };
      }
      cursor = next;
      direction = "before";
    }
    return { status: "unknown", error: new Error("时间线历史未能完成核对") };
  } catch (error) {
    return { status: "unknown", error };
  }
}
