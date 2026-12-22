/**
 * 全插件唯一日志脱敏限长入口（零 Node/RN 副作用，服务端与客户端共用）。
 *
 * 规则（先脱敏、再限长 200 字符）：
 *   1. `Bearer <token>` Authorization 头；
 *   2. URL 内嵌凭据 `://user:pass@`；
 *   3. `api_key` / `token` / `secret` / `password` 等敏感键的 key=value / key: value；
 *   4. ≥32 位的长秘密串（base64/hex 样式的连续字母数字串）。
 * 控制字符与换行折叠为空格，保证每条日志单行；最后截断到 200 字符。
 * 任何日志/错误展示路径都必须先经过 sanitizeText / sanitizeError，绝不输出原始凭据。
 *
 * 派单 139 扩展：sanitizeText / sanitizeError 也用于服务端日志、抛错正文、RPC payload
 * 与 agent 工具结果（会被发送/持久化/再次匹配），故**不**在其中加入路径脱敏，以免改写
 * 用户批注/目标/需求正文里的功能性路径。面向用户的错误展示改用下方 formatDisplayError
 * （显示专用漏斗：fs 错误码中文 + 绝对路径脱敏 + 中文说明，语义与 MFO/RWS 一致）。
 */

export const SANITIZE_MAX_LENGTH = 200;

const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const URL_CREDENTIALS = /:\/\/[^/\s:@]+:[^/\s@]+@/g;
// SW-R46-04（与母版 S9 同口径）：键侧容忍 JSON 闭引号、值侧接受带引号串（含转义引号/空格），
// 使 {"token":"abc123short"} / {'password':'shortpw'} 等短秘密经 JSON 序列化不漏出；裸 key=value 保持旧输出。
const SECRET_KEY_VALUE =
  /\b(api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|secret|client[_-]?secret|password|passwd|pwd|access[_-]?key|private[_-]?key|authorization)(["']?)\s*([:=])\s*(?!Bearer\b)(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^\s,;&"']+))/gi;
const LONG_SECRET_RUN = /[A-Za-z0-9+/_=-]{32,}/g;

/** 凭据脱敏（不含控制字符折叠/限长），sanitizeText 与 formatDisplayError 共用。 */
function redactCredentials(text: string): string {
  return text
    .replace(BEARER, "Bearer [REDACTED]")
    .replace(URL_CREDENTIALS, "://[REDACTED]@")
    .replace(SECRET_KEY_VALUE, (_match, key: string, keyQuote: string, sep: string, dq?: string, sq?: string) => {
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : "";
      return `${key}${keyQuote}${sep}${quote}[REDACTED]${quote}`;
    })
    .replace(LONG_SECRET_RUN, "[REDACTED]");
}

/** 先脱敏再限长；输入可以是任意值（Error 取 message）。 */
export function sanitizeText(input: unknown): string {
  let text: string;
  if (typeof input === "string") text = input;
  else if (input instanceof Error) text = input.message;
  else if (input === null || input === undefined) text = String(input);
  else text = String(input);
  text = redactCredentials(text)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  if (text.length > SANITIZE_MAX_LENGTH) text = `${text.slice(0, SANITIZE_MAX_LENGTH - 1)}…`;
  return text;
}

/** 错误对象 → 脱敏单行消息（面板错误展示与日志共用）。 */
export function sanitizeError(error: unknown): string {
  return sanitizeText(error instanceof Error ? error.message : error);
}

// ---------------------------------------------------------------------------
// 显示专用漏斗（派单 139 扩展，REQ 见 REQUIREMENTS）：语义与 paseo-mobile-file-open /
// remote-workspaces-sidebar 一致——fs 错误码中文、绝对路径脱敏（引号整体 + 无引号跨空格
// 延伸，宁多遮不漏）、凭据脱敏、未识别英文加「操作失败：」中文说明、先脱敏后截断、幂等。
// 仅用于面向用户的错误/告警展示；正文/日志/payload 仍走 sanitizeText/sanitizeError。
// ---------------------------------------------------------------------------

const FS_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  EACCES: "权限不足，无法读取此文件，请检查文件权限后重试。",
  EPERM: "权限不足，无法读取此文件，请检查文件权限后重试。",
  EBUSY: "文件正被其他程序占用，请关闭占用程序后重试。",
  ENOENT: "文件不存在或已被移动，请刷新文件列表后重试。",
  EMFILE: "系统打开的文件过多，暂时无法读取此文件，请稍后重试。",
  ENFILE: "系统打开的文件过多，暂时无法读取此文件，请稍后重试。",
  EIO: "读取文件时发生输入/输出错误，请检查磁盘或文件状态后重试。",
  EISDIR: "该路径是文件夹，无法作为文件预览或试听。",
  ENOTDIR: "路径中的某一段不是文件夹，无法读取此文件。",
};
const FS_GENERIC_MESSAGE = "读取文件失败，请稍后重试或使用其他应用打开。";
const FS_CODE_RE = /(?:^|[^A-Za-z])(E[A-Z]{2,}|UNKNOWN):/;
const PATH_PLACEHOLDER = "[路径已隐藏]";
// Full-width punctuation (，。；：！？、) is a HARD path boundary: an unquoted path
// stops before it, so guidance prose after a path (「，请检查权限后重试」) survives.
const PATH_BOUNDARY = String.raw`\s'"<>|，。；：！？、`;
const ABS_PATH_SOURCE = String.raw`file:\/\/[^${PATH_BOUNDARY}]+|\\\\[^${PATH_BOUNDARY}]+|(?<![A-Za-z0-9])[A-Za-z]:[\\/][^${PATH_BOUNDARY}]*|(?<![\/:\w])\/[A-Za-z0-9._~\-\u4e00-\u9fff]+(?:\/[^${PATH_BOUNDARY}]*)+`;
const PATH_START_RE = new RegExp(ABS_PATH_SOURCE, "g");
const QUOTED_ABS_PATH_RE = /(['"])(file:\/\/[^'"]*|\\\\[^'"]*|[A-Za-z]:[\\/][^'"]*|\/[^'"]*)\1/g;
const PATH_SEGMENT_RE = /^[^\s,;:!?()[\]{}"'<>|，。；：！？、（）【】《》]+/;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

function looksLikePathContinuation(segment: string): boolean {
  if (URL_SCHEME_RE.test(segment)) return false;
  return /[\\/]/.test(segment) || /\.[A-Za-z0-9]{1,10}/.test(segment) || /[\u4e00-\u9fff]/.test(segment);
}
function redactUnquotedAbsolutePaths(text: string): string {
  let result = "";
  let last = 0;
  PATH_START_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PATH_START_RE.exec(text)) !== null) {
    const start = match.index;
    let end = start + match[0].length;
    for (;;) {
      const rest = text.slice(end);
      const spaces = /^ +/.exec(rest);
      if (!spaces) break;
      const segmentMatch = PATH_SEGMENT_RE.exec(rest.slice(spaces[0].length));
      if (!segmentMatch || !looksLikePathContinuation(segmentMatch[0])) break;
      end += spaces[0].length + segmentMatch[0].length;
    }
    result += text.slice(last, start) + PATH_PLACEHOLDER;
    last = end;
    PATH_START_RE.lastIndex = end;
  }
  return result + text.slice(last);
}
function fsErrorMessage(raw: string): string | null {
  const match = FS_CODE_RE.exec(raw);
  if (!match) return null;
  const code = match[1]!;
  return Object.hasOwn(FS_ERROR_MESSAGES, code) ? FS_ERROR_MESSAGES[code]! : FS_GENERIC_MESSAGE;
}

/** 面向用户的错误展示漏斗：fs 中文 + 路径脱敏 + 中文说明，先脱敏后截断，幂等。 */
export function formatDisplayError(error: unknown, maxChars: number = SANITIZE_MAX_LENGTH): string {
  const raw = error instanceof Error
    ? error.message
    : error !== null && typeof error === "object" && "message" in error && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : String(error ?? "");
  const fs = fsErrorMessage(raw);
  let text: string;
  if (fs !== null) {
    text = fs;
  } else {
    const singleLine = raw.replace(/[\r\n\t]+/g, " ");
    const localized = /^[\u4e00-\u9fff]/.test(singleLine.trimStart());
    let cleaned = redactUnquotedAbsolutePaths(singleLine.replace(QUOTED_ABS_PATH_RE, PATH_PLACEHOLDER));
    cleaned = redactCredentials(cleaned)
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
    if (!cleaned) cleaned = "操作失败，请稍后重试。";
    else if (!localized) cleaned = `操作失败：${cleaned}`;
    text = cleaned;
  }
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}
