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
 */

export const SANITIZE_MAX_LENGTH = 200;

const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const URL_CREDENTIALS = /:\/\/[^/\s:@]+:[^/\s@]+@/g;
// SW-R46-04（与母版 S9 同口径）：键侧容忍 JSON 闭引号、值侧接受带引号串（含转义引号/空格），
// 使 {"token":"abc123short"} / {'password':'shortpw'} 等短秘密经 JSON 序列化不漏出；裸 key=value 保持旧输出。
const SECRET_KEY_VALUE =
  /\b(api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|secret|client[_-]?secret|password|passwd|pwd|access[_-]?key|private[_-]?key|authorization)(["']?)\s*([:=])\s*(?!Bearer\b)(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^\s,;&"']+))/gi;
const LONG_SECRET_RUN = /[A-Za-z0-9+/_=-]{32,}/g;

/** 先脱敏再限长；输入可以是任意值（Error 取 message）。 */
export function sanitizeText(input: unknown): string {
  let text: string;
  if (typeof input === "string") text = input;
  else if (input instanceof Error) text = input.message;
  else if (input === null || input === undefined) text = String(input);
  else text = String(input);
  text = text
    .replace(BEARER, "Bearer [REDACTED]")
    .replace(URL_CREDENTIALS, "://[REDACTED]@")
    .replace(SECRET_KEY_VALUE, (_match, key: string, keyQuote: string, sep: string, dq?: string, sq?: string) => {
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : "";
      return `${key}${keyQuote}${sep}${quote}[REDACTED]${quote}`;
    })
    .replace(LONG_SECRET_RUN, "[REDACTED]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  if (text.length > SANITIZE_MAX_LENGTH) text = `${text.slice(0, SANITIZE_MAX_LENGTH - 1)}…`;
  return text;
}

/** 错误对象 → 脱敏单行消息（面板错误展示与日志共用）。 */
export function sanitizeError(error: unknown): string {
  return sanitizeText(error instanceof Error ? error.message : error);
}