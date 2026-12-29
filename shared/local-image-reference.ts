/**
 * R208: pure local-image destination rules shared by the server reader and the client-side
 * conservative candidate recognizer. No Node APIs, no React Native, no filesystem access.
 *
 * This is the same parser historically embedded in server/qa/images.ts (R145/R184); it is moved
 * here verbatim so the QA reader and the new chat attachment-strip recognizer cannot drift.
 */

export type LocalDestinationResult = { ok: true; path: string } | { ok: false };

const WINDOWS_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

function decodePercentOnce(input: string): string | null {
  if (/%(?![0-9A-Fa-f]{2})/.test(input)) return null;
  try { return decodeURIComponent(input); } catch { return null; }
}

function validateDecodedSegments(normalized: string, windowsDrive: boolean): boolean {
  if (/[\u0000-\u001f\u007f]/.test(normalized)) return false;
  const body = windowsDrive ? normalized.slice(3) : normalized.slice(1);
  if (windowsDrive && body.includes(":")) return false;
  const segments = body.split("/");
  for (const seg of segments) {
    if (seg.length === 0) continue;
    if (seg === ".." || seg === ".") return false;
    if (/[. ]$/.test(seg)) return false;
    if (windowsDrive && WINDOWS_RESERVED.test(seg)) return false;
  }
  return true;
}

/**
 * 解析 markdown 图片/链接目标为本机路径（只解析一次百分号编码）。
 * 拒绝 http/https/ssh/smb/data/javascript/ftp/blob、UNC、相对路径、ADS、保留设备名、尾随空格/点、非法编码、控制符。
 */
export function decodeLocalImageDestination(dest: unknown): LocalDestinationResult {
  if (typeof dest !== "string") return { ok: false };
  let raw = dest.trim();
  if (raw.length === 0) return { ok: false };
  if (/[\u0000-\u001f\u007f]/.test(raw)) return { ok: false };
  // 远程/危险协议一律拒绝（仅 file 单独处理）
  if (/^(?:https?|ssh|smb|data|javascript|ftp|blob|tel|mailto|vbscript):/i.test(raw)) return { ok: false };
  if (/^\/\//.test(raw) || /^\\\\/.test(raw)) return { ok: false };
  const genericScheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(raw);
  let fileUrl = false;
  if (genericScheme) {
    const scheme = genericScheme[0].slice(0, -1).toLowerCase();
    if (scheme !== "file") {
      // Windows 盘符（C:\ / C:/）是唯一合法单字母 "scheme"
      if (!(scheme.length === 1 && /^[A-Za-z]:[\\/]/.test(raw))) return { ok: false };
    } else {
      if (!/^file:\/\//i.test(raw)) return { ok: false };
      const after = raw.slice("file://".length);
      if (!after.startsWith("/")) return { ok: false }; // file://host/share UNC
      fileUrl = true;
      raw = after;
    }
  }
  const decoded = decodePercentOnce(raw);
  if (decoded === null) return { ok: false };
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return { ok: false };
  let normalized = decoded.replace(/\\/g, "/");
  if (fileUrl) {
    if (/^\/[A-Za-z]:\//.test(normalized)) normalized = normalized.slice(1);
    else if (/^\/[A-Za-z]:$/.test(normalized)) return { ok: false };
  }
  if (normalized.startsWith("//")) return { ok: false };
  const driveMatch = /^([A-Za-z]):\/(.*)$/.exec(normalized);
  if (driveMatch) {
    normalized = `${driveMatch[1]!.toUpperCase()}:/${driveMatch[2]!}`;
    if (!validateDecodedSegments(normalized, true)) return { ok: false };
    return { ok: true, path: normalized };
  }
  if (/^[A-Za-z]:/.test(normalized)) return { ok: false };
  if (!normalized.startsWith("/")) return { ok: false }; // 相对路径拒绝
  if (!validateDecodedSegments(normalized, false)) return { ok: false };
  return { ok: true, path: normalized };
}

/** Local raster extension allowlist (final type is always decided by server magic sniffing). */
export function isLocalRasterPath(pathValue: string): boolean {
  return /\.(?:png|jpe?g|gif|webp)$/i.test(pathValue);
}

/**
 * R208-only dedupe key (R1-S-01 + R2-S-01): unify separator direction and fold repeated slashes;
 * only Windows drive-letter paths compare case-insensitively. POSIX paths are case-sensitive
 * (Linux/Cage hosts may contain distinct Logo.png/logo.png). Used ONLY by the message-bottom
 * strip; shared decoding/QA reader never see it.
 */
export function localImageDedupeKey(normalizedPath: string): string {
  const folded = normalizedPath.replace(/\\/g, "/").replace(/\/+/g, "/");
  return /^[A-Za-z]:\//.test(folded) ? folded.toLowerCase() : folded;
}
