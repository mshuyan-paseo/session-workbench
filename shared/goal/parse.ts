/**
 * /goal 命令识别与目标标记检测（纯函数，服务端与测试共用）。
 * 匹配 /^\s*\/goal(?:\s+([\s\S]+))?$/i：
 *   - 有目标文本 → { kind: "set", text }（激活或更新目标）；
 *   - /goal clear 或 /goal cancel → { kind: "clear" }（退出目标模式）；
 *   - 裸 /goal 或无关文本 → null（不做任何事）。
 */
import { GOAL_CANCELLED_MARKER, GOAL_COMPLETE_MARKER } from "./contracts.ts";

export type GoalCommand = { kind: "set"; text: string } | { kind: "clear" };

const GOAL_COMMAND = /^\s*\/goal(?:\s+([\s\S]+))?$/i;

export function parseGoalCommand(text: string): GoalCommand | null {
  const match = GOAL_COMMAND.exec(text);
  if (!match) return null;
  const arg = (match[1] ?? "").trim();
  if (!arg) return null;
  if (/^(?:clear|cancel)$/i.test(arg)) return { kind: "clear" };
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