/**
 * R110/R117：确认卡片回传送达核对（只读宿主公开时间线 + 待发送队列）。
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
 *    （agent-manager.js:3930-3937,4210-4216）必带非空 turnId。故严格判定统一由
 *    `server/host-delivery.ts#classifyHostTimelineEntries` 提供（choices 与 goal/R88 共用同一权威契约）：
 *    ① entry/item 显式 rejected===true 或 outcome==="rejected" → 绝不 delivered；
 *    ② entry.turnId 必须是非空字符串（trim 后非空）才返回 delivered；
 *    ③ 匹配到无有效 turnId 或 rejected 的记录一律 unknown（走可重试，绝不补记 sent）。
 *  - 响应 `entries` 必须严格是数组；缺失或非数组属畸形响应 → unknown，绝不按空历史判 absent。
 *  - `refetch` 遇 payload.error 会抛错；`hasOlder` 为 true 时用 `startCursor` + direction:"before"
 *    继续向前翻页，直到找到或确认历史耗尽；
 *  - 任何接口缺失、抛错、payload.error、畸形 entries、分页游标不推进或超过有界页数 → unknown，
 *    绝不盲判已送达/未送达。
 *
 * R117 M-01：时间线确认 absent 时还必须核对宿主待发送队列 `agents.ref(id).queue.list()`：
 *  - 队列仍持有同一 messageId 的未完成项 → `queued`（宿主已接收、不重发不假报失败，由 service 推进 sent）；
 *  - 队列查询缺失接口按无队列（旧替身兼容）；查询抛错/返回空或畸形 → unknown，绝不误判 absent 重发；
 *  - 时间线显式 rejected/无 turnId 证据优先，即使队列意外同号也只 unknown，绝不 delivered/queued。
 */

import { classifyHostTimelineEntries, lookupHostQueueMessage } from "../host-delivery.ts";
import { scanTimeline as scanBoundedTimeline, type TimelineLike, type TimelineReadReason } from "../timeline-reader.ts";

export type ChoiceDeliveryProbeUnknownReason = "rejected" | "missing_turn" | "malformed" | "unavailable" | "page_limit" | "queue_error";

export type ChoiceDeliveryProbeResult =
  | { status: "delivered" }
  | { status: "queued" }
  | { status: "absent" }
  | { status: "unknown"; error: unknown; reason?: ChoiceDeliveryProbeUnknownReason };

/**
 * R221 D-C5 explicit cumulative budget. The old fixed 20-page ceiling collapsed to only a few
 * dozen rows under 0.23.0's 512 KiB page budget; budgets are now explicit and generous while
 * any exhausted budget is still reported as unknown(page_limit), never absent/delivered.
 */
export const CHOICE_TIMELINE_PROBE_PAGE_LIMIT = 200;
export const CHOICE_TIMELINE_PROBE_MAX_PAGES = 200;
export const CHOICE_TIMELINE_PROBE_MAX_ENTRIES = 40_000;
export const CHOICE_TIMELINE_PROBE_MAX_BYTES = 64 * 1024 * 1024;
export const CHOICE_TIMELINE_PROBE_TIMEOUT_MS = 15_000;

type TimelineScanResult =
  | { status: "delivered" }
  | { status: "absent" }
  | { status: "unknown"; error: Error; reason: ChoiceDeliveryProbeUnknownReason };

async function scanTimeline(timeline: any, messageId: string): Promise<TimelineScanResult> {
  try {
    let matched: ReturnType<typeof classifyHostTimelineEntries> | null = null;
    const scan = await scanBoundedTimeline<unknown>(timeline as TimelineLike<unknown>, {
      limit: CHOICE_TIMELINE_PROBE_PAGE_LIMIT,
      maxPages: CHOICE_TIMELINE_PROBE_MAX_PAGES,
      maxEntries: CHOICE_TIMELINE_PROBE_MAX_ENTRIES,
      maxBytes: CHOICE_TIMELINE_PROBE_MAX_BYTES,
      timeoutMs: CHOICE_TIMELINE_PROBE_TIMEOUT_MS,
      onPage(entries) {
        const match = classifyHostTimelineEntries(entries, messageId);
        if (match.status !== "not_found") {
          matched = match;
          return "stop";
        }
        return undefined;
      },
    });
    const match = matched as ReturnType<typeof classifyHostTimelineEntries> | null;
    if (match?.status === "accepted") return { status: "delivered" };
    if (match?.status === "unaccepted") {
      return {
        status: "unknown",
        reason: match.reason,
        error: new Error(match.reason === "rejected"
          ? "时间线匹配到宿主 rejected 的 user_message，不能认定已送达"
          : "时间线匹配的 user_message 缺少有效 accepted turnId，无法确认已送达"),
      };
    }
    if (match?.status === "malformed") {
      return { status: "unknown", reason: "malformed", error: new Error("时间线响应含畸形条目，无法核对送达状态") };
    }
    if (scan.complete) return { status: "absent" };
    const reason = scan.reason as TimelineReadReason | undefined;
    if (reason === "malformed") {
      return { status: "unknown", reason: "malformed", error: new Error("时间线响应缺少 entries 数组，无法核对送达状态") };
    }
    if (reason === "error" || reason === "throw" || reason === "unavailable") {
      return { status: "unknown", reason: "unavailable", error: new Error(String(scan.error ?? "时间线查询返回错误，无法核对送达状态")) };
    }
    return {
      status: "unknown",
      reason: "page_limit",
      error: new Error(reason === "cursor_missing"
        ? "时间线仍有更早历史但缺少分页游标"
        : reason === "cursor_stuck"
          ? "时间线分页游标未推进"
          : `时间线核对预算未穷尽（${String(reason ?? "unknown")}）`),
    };
  } catch (error) {
    return { status: "unknown", reason: "unavailable", error: error instanceof Error ? error : new Error(String(error)) };
  }
}

export async function probeChoiceTimelineDelivery(
  paseo: any,
  agentId: string,
  messageId: string,
): Promise<ChoiceDeliveryProbeResult> {
  try {
    let ref: any;
    try {
      ref = paseo?.agents?.ref?.(agentId);
    } catch (error) {
      return { status: "unknown", reason: "unavailable", error };
    }
    const timeline = ref?.timeline;
    let timelineResult: TimelineScanResult;
    if (!timeline || (typeof timeline.pages !== "function" && typeof timeline.refetch !== "function")) {
      timelineResult = { status: "unknown", reason: "unavailable", error: new Error("宿主未提供会话时间线查询接口") };
    } else {
      timelineResult = await scanTimeline(timeline, messageId);
    }
    if (timelineResult.status === "delivered") return { status: "delivered" };
    if (timelineResult.status === "unknown" && (timelineResult.reason === "rejected" || timelineResult.reason === "missing_turn")) {
      return { status: "unknown", reason: timelineResult.reason, error: timelineResult.error };
    }

    // 时间线 absent 或查询不明时继续核对宿主待发送队列：队列持有正面证据可救回；队列不清不判 absent。
    let queuePresent = false;
    let queueError: Error | undefined;
    const queue = ref?.queue;
    if (queue && typeof queue.list === "function") {
      try {
        const listed = await Promise.resolve().then(() => queue.list());
        const lookup = lookupHostQueueMessage(listed, messageId);
        if (!lookup.ok) queueError = lookup.error;
        else queuePresent = lookup.present;
      } catch (error) {
        queueError = error instanceof Error ? error : new Error(String(error));
      }
    }
    if (queuePresent) return { status: "queued" };
    if (timelineResult.status === "unknown") return timelineResult;
    if (queueError) return { status: "unknown", reason: "queue_error", error: queueError };
    return { status: "absent" };
  } catch (error) {
    return { status: "unknown", reason: "unavailable", error };
  }
}
