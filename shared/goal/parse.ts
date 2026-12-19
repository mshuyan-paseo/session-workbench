/**
 * /goal 命令识别（纯函数，服务端与测试共用）。
 * 匹配 /^\s*\/goal(?:\s+([\s\S]+))?$/i：
 *   - 有目标文本 → { kind: "set", text }（激活或更新目标）；
 *   - /goal clear 或 /goal cancel → { kind: "clear" }（退出目标模式）；
 *   - 裸 /goal 或无关文本 → null（不做任何事）。
 */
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