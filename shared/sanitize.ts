/**
 * 全插件唯一日志/错误/显示脱敏限长入口（零 Node/RN 副作用，服务端与客户端共用）。
 *
 * 派单 145 起，路径/凭据/邮箱的识别规则全部委托共享母版 `shared/private-text-redaction.ts`
 * （由 scripts/sync-gates.mjs 按字节同步）；本文件不再自带任何路径、凭据或邮箱正则，只保留本仓特例：
 *   - sanitizeText / sanitizeError：服务端日志、抛错正文、RPC payload、agent 工具结果与降级公告。
 *     路径与主目录类整段遮为 `[路径已隐藏]`、凭据遮为 `[REDACTED]`、邮箱遮为 `[邮箱已隐藏]`；
 *     控制字符与换行折叠为空格，先脱敏后由共享母版 maxLength 限长 200 字符（`…` 计入上限，
 *     截断不切开 P2 包坐标或已渲染占位符）。
 *   - formatDisplayError：面向用户的错误/告警显示漏斗。错误分类（Node fs 错误码 → 固定中文）
 *     必须在脱敏前用原始错误完成；其余文本按共享模块遮罩后保留中文说明前缀、空白折叠、
 *     先脱敏后限长（`…` 计入上限）与幂等。
 *
 * 用户正文、目标全文与需求内容由各自存储/协议原样读写（见 tests/shared/redaction-145.test.ts），
 * 绝不经过本文件的日志/错误出口，避免功能性路径、邮箱样式文本或类凭据文字被改写。
 */
import { redactPrivateText } from "./private-text-redaction.ts";

export const SANITIZE_MAX_LENGTH = 200;

const PATH_PLACEHOLDER = "[路径已隐藏]";
const EMAIL_PLACEHOLDER = "[邮箱已隐藏]";
const CREDENTIAL_PLACEHOLDER = "[REDACTED]";
const TRUNCATION_MARKER = "…";

function redactExitText(text: string, maxLength?: number): string {
  return redactPrivateText(text, {
    mode: "all",
    placeholder: PATH_PLACEHOLDER,
    homePlaceholder: PATH_PLACEHOLDER,
    redactEmails: true,
    emailPlaceholder: EMAIL_PLACEHOLDER,
    credentialPlaceholder: CREDENTIAL_PLACEHOLDER,
    ...(maxLength === undefined ? {} : { maxLength, truncationMarker: TRUNCATION_MARKER }),
  });
}

/** 日志/错误正文出口：先脱敏（共享模块）→ 折叠控制字符 → 限长 200；输入可为任意值（Error 取 message）。 */
export function sanitizeText(input: unknown): string {
  let text: string;
  if (typeof input === "string") text = input;
  else if (input instanceof Error) text = input.message;
  else if (input === null || input === undefined) text = String(input);
  else text = String(input);
  const singleLine = text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return redactExitText(singleLine, SANITIZE_MAX_LENGTH);
}

/** 错误对象 → 脱敏单行消息（日志/抛错/RPC 共用；不用于用户正文）。 */
export function sanitizeError(error: unknown): string {
  return sanitizeText(error instanceof Error ? error.message : error);
}

// ---------------------------------------------------------------------------
// 显示专用漏斗：本仓保留 fs 错误码中文映射、`操作失败：` 本地化、空白折叠、先脱敏后截断与幂等；
// 路径/凭据/邮箱识别全部由共享 private-text-redaction.ts 承担（含撇号路径、含空格括号路径与
// 无分隔符前缀凭据键名）。仅用于面向用户的错误/告警展示；正文/持久化不经此函数。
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

function fsErrorMessage(raw: string): string | null {
  const match = FS_CODE_RE.exec(raw);
  if (!match) return null;
  const code = match[1]!;
  return Object.hasOwn(FS_ERROR_MESSAGES, code) ? FS_ERROR_MESSAGES[code]! : FS_GENERIC_MESSAGE;
}

/** 面向用户的错误展示漏斗：错误分类先于脱敏；共享模块遮罩路径/凭据/邮箱 + 中文说明，先脱敏后截断，幂等。 */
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
    let cleaned = redactExitText(singleLine)
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
    if (!cleaned) cleaned = "操作失败，请稍后重试。";
    // 229-1: if a leading Chinese word was glued to a masked span, cleaned may now start
    // with a placeholder. Add the generic Chinese explanation in that case too; the next
    // pass sees a Chinese prefix and is a fixed point.
    else if (!localized || !/^[\u4e00-\u9fff]/.test(cleaned)) cleaned = `操作失败：${cleaned}`;
    text = cleaned;
  }
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return TRUNCATION_MARKER;
  // Cap-only second pass through the same master: the text is already redacted/localized, so
  // it is an idempotent fixed point; maxLength applies the boundary without slicing P2 or a
  // placeholder in half.
  return redactExitText(text, maxChars);
}
