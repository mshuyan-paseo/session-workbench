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
 *  - **关键正向证据**：宿主在回合启动失败/取消时也会用同一 clientMessageId/messageId 记一条
 *    `outcome:"rejected"`、无 turnId 的 user_message（agent-manager.js:3644-3651,3684-3690），
 *    而 wire 投影（session.js:7857-7877）不下发 rejected 字段；真正 accepted 入回合的记录
 *    （agent-manager.js:3930-3937,4210-4216）必带非空 turnId。故匹配 id 后还必须：
 *    ① entry/item 显式 rejected===true 或 outcome==="rejected" → 绝不 delivered；
 *    ② entry.turnId 必须是非空字符串（trim 后非空）才返回 delivered；
 *    ③ 匹配到无有效 turnId 或 rejected 的记录一律 unknown（走可重试，绝不补记 sent）。
 *  - 响应 `entries` 必须严格是数组；缺失或非数组属畸形响应 → unknown，绝不按空历史判 absent。
 *  - `refetch` 遇 payload.error 会抛错；`hasOlder` 为 true 时用 `startCursor` + direction:"before"
 *    继续向前翻页，直到找到或确认历史耗尽；
 *  - 任何接口缺失、抛错、payload.error、畸形 entries、分页游标不推进或超过有界页数 → unknown，
 *    绝不盲判已送达/未送达。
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
      // 严格校验响应形状：缺 entries / entries 非数组是畸形响应，绝不能被当成“历史为空”而判 absent。
      if (!Array.isArray(payload.entries)) {
        return { status: "unknown", error: new Error("时间线响应缺少 entries 数组，无法核对送达状态") };
      }
      const entries: unknown[] = payload.entries;
      for (const rawEntry of entries) {
        const entry = rawEntry as {
          item?: { type?: unknown; messageId?: unknown; clientMessageId?: unknown; rejected?: unknown; outcome?: unknown };
          turnId?: unknown;
          rejected?: unknown;
          outcome?: unknown;
        } | null;
        const item = entry?.item;
        if (item?.type !== "user_message") continue;
        if (item.messageId !== messageId && item.clientMessageId !== messageId) continue;
        // 匹配到同一确定性 id：显式 rejected 记录即使意外带 turnId 也绝不认作已送达。
        const explicitlyRejected = entry?.rejected === true || entry?.outcome === "rejected"
          || item.rejected === true || item.outcome === "rejected";
        if (explicitlyRejected) {
          return { status: "unknown", error: new Error("时间线匹配到宿主 rejected 的 user_message，不能认定已送达") };
        }
        // 只有真正 accepted 入回合的记录才带有效非空 turnId（rejected / 无回合启动记录不带）。
        const turnId = entry?.turnId;
        if (typeof turnId !== "string" || turnId.trim().length === 0) {
          return { status: "unknown", error: new Error("时间线匹配的 user_message 缺少有效 accepted turnId，无法确认已送达") };
        }
        return { status: "delivered" };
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
