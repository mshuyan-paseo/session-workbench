import type { ChoiceCardView } from "../../shared/choices.ts";

/**
 * R183 主聊天区时间线 ChoiceCard 的极简摘要模型（纯函数，零 UI/宿主依赖）。
 *
 * 主聊天区只承担「一眼知道在等什么 + 一键去问答面板处理/重试」：
 *  - awaiting / send_failed：精简标题 + 一行浅灰（或失败警示）副信息 + 圆润药丸；
 *  - sending：仍在途，只显示「发送中…」中性高对比副信息紧凑摘要，绝不冒充已提交/发送失败；
 *  - submitted / resolved / expired / archived：收敛为单行浅灰回执条。
 * 完整选项清单、备注/回答输入框与提交流程仍由问答专注页与待确认面板内的 ChoiceCardSurface 承载；
 * R183 仅对该组件 focusMode 的输入框/轻切换按钮做浅色主题协调，不改其布局与交互行为。
 */

export const TIMELINE_OPEN_QA_LABEL = "去问答处理 →";
export const TIMELINE_RETRY_LABEL = "去重试 →";
export const TIMELINE_SEND_FAILED_SUBTITLE = "发送失败 · 点右侧重试";
export const TIMELINE_STAGED_WAIT_HINT = "待本轮回复完成后进入问答";

/** 副信息色调：只允许中性高对比或警示色；禁止 accent 作为浅/深主题下的小字号前景色。 */
export type TimelineChoiceTone = "muted" | "danger";

export interface TimelineChoicePendingSummary {
  kind: "pending";
  title: string;
  subtitle: string;
  tone: TimelineChoiceTone;
  actionLabel: string;
  action: "open" | "retry";
}

export interface TimelineChoiceReceiptSummary {
  kind: "receipt";
  text: string;
}

/** R191：QA v3 未被权威公开等待态正向确认时的不可点击等待占位（零药丸零动作）。 */
export interface TimelineChoiceStagedSummary {
  kind: "staged";
  title: string;
  hint: string;
}

export type TimelineChoiceSummary = TimelineChoicePendingSummary | TimelineChoiceReceiptSummary | TimelineChoiceStagedSummary;

const RESOLVED_RECEIPT_LABEL: Record<string, string> = {
  answered_in_chat: "已在聊天中回答",
  withdrawn: "已撤回",
  superseded: "已被新卡片取代",
};

function oneLine(text: string): string {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function submittedReceipt(view: Pick<ChoiceCardView, "submission" | "items" | "actions">): string {
  const submission = view.submission;
  if (!submission) return "✓ 已提交";
  const labels = submission.selectedIds
    .map(id => oneLine(view.items.find(item => item.id === id)?.label ?? id))
    .filter(Boolean);
  if (labels.length > 0) return `✓ 已提交：${labels.join("、")}`;
  const answer = typeof submission.note === "string" ? oneLine(submission.note) : "";
  if (answer.length > 0) return `✓ 已提交：${answer}`;
  const actionLabel = oneLine(view.actions.find(action => action.id === submission.action)?.label ?? submission.action);
  return `✓ 已提交：${actionLabel || "已处理"}`;
}

export function deriveTimelineChoiceSummary(
  view: Pick<ChoiceCardView, "title" | "mode" | "items" | "actions" | "state" | "submission" | "resolved">,
  options?: { qaBlocked?: boolean },
): TimelineChoiceSummary {
  // R191 r2：v3 会话缺少公开等待态正向证据时，所有会渲染可点击入口的 pending 摘要
  // （awaiting / send_failed / sending）统一降级为不可点击等待占位；终态回执与缺省 legacy 不变。
  const actionablePending = view.state === "awaiting" || view.state === "send_failed" || view.state === "sending";
  if (actionablePending && options?.qaBlocked === true) {
    return { kind: "staged", title: view.title, hint: TIMELINE_STAGED_WAIT_HINT };
  }
  switch (view.state) {
    case "awaiting": {
      const mode = view.mode ?? "multi";
      const subtitle = mode === "text"
        ? "待回答 · 文字问答"
        : mode === "single"
          ? `待确认 · 单选 ${view.items.length} 项`
          : `待确认 · 多选 ${view.items.length} 项`;
      return {
        kind: "pending",
        title: view.title,
        subtitle,
        tone: "muted",
        actionLabel: TIMELINE_OPEN_QA_LABEL,
        action: "open",
      };
    }
    case "send_failed":
      return {
        kind: "pending",
        title: view.title,
        subtitle: TIMELINE_SEND_FAILED_SUBTITLE,
        tone: "danger",
        actionLabel: TIMELINE_RETRY_LABEL,
        action: "retry",
      };
    case "sending":
      return {
        kind: "pending",
        title: view.title,
        subtitle: "发送中…",
        // R183 r2：accent 在深色 surface1 上仅 2.83:1；在途状态改用与其它副信息一致的中性高对比令牌。
        tone: "muted",
        actionLabel: TIMELINE_OPEN_QA_LABEL,
        action: "open",
      };
    case "submitted":
      return { kind: "receipt", text: submittedReceipt(view) };
    case "resolved":
      return {
        kind: "receipt",
        text: RESOLVED_RECEIPT_LABEL[view.resolved?.reason ?? ""] ?? "已撤回",
      };
    case "expired":
      return { kind: "receipt", text: "已过期" };
    case "archived":
      return { kind: "receipt", text: "会话已归档" };
    default:
      return { kind: "receipt", text: "已失效" };
  }
}
