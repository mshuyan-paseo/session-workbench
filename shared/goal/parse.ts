/**
 * /goal 命令识别与目标标记检测（纯函数，服务端与测试共用）。
 * 匹配 /^\s*\/goal(?:\s+([\s\S]+))?$/i：
 *   - 有目标文本 → { kind: "set", text }（激活或更新目标）；
 *   - /goal clear 或 /goal cancel → { kind: "clear" }（退出目标模式）；
 *   - /goal pause → { kind: "pause" }、/goal resume → { kind: "resume" }（派单 74 CLI 兜底）；
 *   - 裸 /goal 或无关文本 → null（不做任何事）。
 */
import { GOAL_CANCELLED_MARKER, GOAL_COMPLETE_MARKER, GOAL_MESSAGE_PREFIX, isGoalManagedMessageId } from "./contracts.ts";

export type GoalCommand = { kind: "set"; text: string } | { kind: "clear" } | { kind: "pause" } | { kind: "resume" };

/**
 * 客户端斜杠命令 /goal 的参数解析（派单 67：单一权威，客户端与单测共用）。
 * 空参 → open（打开设置面板）；clear/cancel 整词忽略大小写 → delete；
 * pause 整词忽略大小写 → pause（派单 74）；resume 整词忽略大小写 → resume；
 * 其余非空文本 → set（超 8000 字抛清晰中文错误，绝不前端截断或静默吞掉）。
 */
export type GoalSlashArgs =
  | { kind: "open" }
  | { kind: "delete" }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "set"; text: string };

export function parseGoalSlashArgs(args: string): GoalSlashArgs {
  const trimmed = args.trim();
  if (!trimmed) return { kind: "open" };
  if (/^(?:clear|cancel)$/i.test(trimmed)) return { kind: "delete" };
  if (/^pause$/i.test(trimmed)) return { kind: "pause" };
  if (/^resume$/i.test(trimmed)) return { kind: "resume" };
  if (trimmed.length > 8000) {
    throw new Error("目标内容超过 8000 字上限，请精简后重试（不会截断或静默丢弃）");
  }
  return { kind: "set", text: trimmed };
}

const GOAL_COMMAND = /^\s*\/goal(?:\s+([\s\S]+))?$/i;

export function parseGoalCommand(text: string): GoalCommand | null {
  const match = GOAL_COMMAND.exec(text);
  if (!match) return null;
  const arg = (match[1] ?? "").trim();
  if (!arg) return null;
  if (/^(?:clear|cancel)$/i.test(arg)) return { kind: "clear" };
  if (/^pause$/i.test(arg)) return { kind: "pause" };
  if (/^resume$/i.test(arg)) return { kind: "resume" };
  return { kind: "set", text: arg };
}

export type GoalMarker = "complete" | "cancelled";

/**
 * 剥离代码内容后保留正文：CommonMark 围栏代码块（``` / ~~~，含未闭合围栏保守吞尾）、
 * 缩进代码行（≥4 空格或 Tab）与行内代码跨度（N 个反引号开、同长度闭）。
 * AI 在解释规则或代码示例中引用标记时不得误关闭正在进行的目标。
 */
function stripCode(text: string): string {
  const out: string[] = [];
  let fence: { char: string; len: number } | null = null;
  for (const line of text.split("\n")) {
    if (fence) {
      const close = new RegExp(`^[ \\t]*${fence.char}{${fence.len},}[ \\t]*$`);
      if (close.test(line)) fence = null;
      continue; // 围栏内（含闭合行）一律视为代码
    }
    if (/^(?: {4,}|\t)/.test(line)) continue; // 缩进代码行
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (open) {
      const run = open[1]!;
      // 反引号围栏的 info string 不得含反引号，否则不是合法围栏开启行
      if (!(run[0] === "`" && line.slice(open[0].length).includes("`"))) {
        fence = { char: run[0]!, len: run.length };
        continue;
      }
    }
    out.push(line);
  }
  return out.join("\n").replace(/(`+)[\s\S]*?\1/g, "");
}

/** 仅在非代码正文中检测完成/取消标记；同时出现时完成优先。 */
export function detectGoalMarker(text: string): GoalMarker | null {
  const prose = stripCode(text);
  if (GOAL_COMPLETE_MARKER.test(prose)) return "complete";
  if (GOAL_CANCELLED_MARKER.test(prose)) return "cancelled";
  return null;
}

/**
 * 触发来源判定（派单 63 返工 1 §A，依据 _scratch/trigger-source-evidence.md 的宿主源码链）：
 * 从时间线页尾部向前找最新一条「入站消息」——
 *   - user_message：真实用户消息（user）；messageId/clientMessageId 是目标引擎托管的续跑/接力 → plugin；
 *     确认卡片回传（session-workbench:choices:*）→ user-card（用户主动交互回合，与真实用户同级语义）；
 *     其余本插件通知（goal-set/goal-update/goal-pause/goal-exit 等）→ plugin-control（非用户、也不计入自动续跑）；
 *   - tool_call 且 callId 前缀为 paseo-agent-message: / paseo-system: / paseo-change-request:：
 *     其他会话消息、完成/出错/权限/关闭通知、定时任务、PR 更新（non-user）——宿主投影决定它们不是 user_message
 *     （envelope.js:315-366）；
 *   - assistant_message / reasoning / 普通 tool_call 等是 AI 自己的输出，不是入站消息，跳过。
 * 整页无入站消息返回 null（调用方 fail-closed 拒绝）。
 */
export type InboundMessage =
  | { kind: "user"; messageId: string | null; clientMessageId: string | null }
  | { kind: "plugin"; messageId: string | null }
  | { kind: "user-card"; messageId: string | null; clientMessageId: string | null }
  | { kind: "plugin-control"; messageId: string | null }
  | { kind: "non-user" };

const INBOUND_TOOL_CALL_PREFIXES = ["paseo-agent-message:", "paseo-system:", "paseo-change-request:"];

export interface InboundTimelineEntry {
  item?: { type?: string; text?: unknown; messageId?: unknown; clientMessageId?: unknown; callId?: unknown } | null;
}

export function latestInboundMessage(entries: readonly InboundTimelineEntry[]): InboundMessage | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const item = entries[index]?.item;
    if (item?.type === "user_message") {
      const messageId = typeof item.messageId === "string" ? item.messageId : null;
      const clientMessageId = typeof item.clientMessageId === "string" ? item.clientMessageId : null;
      const ids = [messageId, clientMessageId].filter((id): id is string => typeof id === "string");
      // S-01：唯一身份函数只认 goal-continue/goal-relay；choices 回传单独分类，绝不落入 plugin/ours。
      if (ids.some(isGoalManagedMessageId)) {
        return { kind: "plugin", messageId: messageId ?? clientMessageId };
      }
      if (ids.some(id => id.startsWith(`${GOAL_MESSAGE_PREFIX}choices:`))) {
        return { kind: "user-card", messageId, clientMessageId };
      }
      if (ids.some(id => id.startsWith(GOAL_MESSAGE_PREFIX))) {
        return { kind: "plugin-control", messageId: messageId ?? clientMessageId };
      }
      return { kind: "user", messageId, clientMessageId };
    }
    if (item?.type === "tool_call" && typeof item.callId === "string") {
      const callId = item.callId;
      if (INBOUND_TOOL_CALL_PREFIXES.some(prefix => callId.startsWith(prefix))) {
        return { kind: "non-user" };
      }
    }
  }
  return null;
}
