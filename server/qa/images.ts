import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { QA_IMAGE_MAX_BYTES, type QaImageErrorCode, type QaImageMime } from "../../shared/qa-contract.ts";

/**
 * R145 本地图片安全读取（服务端唯一入口）：
 *  - 客户端永不传路径：只传位置，服务端从权威原文/附件重新解析并校验；
 *  - 文本路径只接受本机绝对路径 / file:///（百分号解码一次）；拒绝远程、UNC、data、ADS、设备名；
 *  - realpath 多根白名单 containment（cwd + 当前用户受信任会话产物目录；大小写归一）+ regular file + fstat；
 *  - 只认栅格位图魔数（PNG/JPEG/GIF/WebP），拒绝 SVG/HTML/PDF/脚本/BMP；≤4 MiB。
 */

export const MAX_IMAGE_BYTES = QA_IMAGE_MAX_BYTES;

export type QaImageReadResult =
  | { ok: true; mime: QaImageMime; byteLength: number; base64: string }
  | { ok: false; code: QaImageErrorCode };

const fail = (code: QaImageErrorCode): QaImageReadResult => ({ ok: false, code });

export function sniffRasterMime(bytes: Uint8Array): QaImageMime | null {
  if (!(bytes instanceof Uint8Array)) return null;
  const len = bytes.length;
  if (len >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (len >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (len >= 6) {
    const head = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!, bytes[4]!, bytes[5]!);
    if (head === "GIF87a" || head === "GIF89a") return "image/gif";
  }
  if (len >= 12) {
    const riff = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
    const webp = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
    if (riff === "RIFF" && webp === "WEBP") return "image/webp";
  }
  return null;
}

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

function withinRoot(realRoot: string, realCandidate: string): boolean {
  const a = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const b = process.platform === "win32" ? realCandidate.toLowerCase() : realCandidate;
  const rel = path.relative(a, b);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function readRegularRaster(filePath: string): Promise<QaImageReadResult> {
  let stat;
  try { stat = await fs.lstat(filePath); } catch (error: any) {
    return fail(error?.code === "ENOENT" || error?.code === "ENOTDIR" ? "NOT_FOUND" : "NOT_ALLOWED");
  }
  if (!stat.isFile()) return fail("NOT_ALLOWED");
  if (stat.size > MAX_IMAGE_BYTES) return fail("TOO_LARGE");
  if (stat.size <= 0) return fail("UNSUPPORTED");
  let handle;
  try { handle = await fs.open(filePath, "r"); } catch (error: any) {
    return fail(error?.code === "ENOENT" ? "NOT_FOUND" : "NOT_ALLOWED");
  }
  try {
    const fstat = await handle.stat();
    if (!fstat.isFile()) return fail("NOT_ALLOWED");
    if (stat.ino !== 0 && fstat.ino !== 0 && fstat.ino !== stat.ino) return fail("NOT_ALLOWED");
    if (fstat.size > MAX_IMAGE_BYTES) return fail("TOO_LARGE");
    const buffer = Buffer.allocUnsafe(Math.min(Math.max(fstat.size, 1), MAX_IMAGE_BYTES + 1));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_IMAGE_BYTES) return fail("TOO_LARGE");
    const bytes = buffer.subarray(0, offset);
    const mime = sniffRasterMime(bytes);
    if (!mime) return fail("UNSUPPORTED");
    return { ok: true, mime, byteLength: bytes.length, base64: bytes.toString("base64") };
  } catch (error: any) {
    if (error?.code === "EISDIR") return fail("NOT_ALLOWED");
    return fail("NOT_ALLOWED");
  } finally {
    try { await handle.close(); } catch { /* best effort */ }
  }
}

export interface SafeRasterOptions {
  /** 已解码的本机路径（服务端内部解析；不再做百分号解码）。 */
  path: string;
  /** 向下兼容单根调用：文本路径必须位于该根 realpath 内；可信附件不需要。 */
  root?: string;
  /** R184: trusted root directory list. Every existing root is realpath-resolved; candidate realpath must be inside one. */
  roots?: readonly string[];
  /** Used only when neither root nor roots is supplied: default trusted roots for this cwd (if any) + user artifact dirs. */
  cwd?: string;
  /** item.images[].path 由宿主登记的附件文件：逐文件校验放行，不开放整个目录。 */
  trustedAttachment?: boolean;
}

/**
 * R184 default trusted roots: agent cwd (when available) + current user's Antigravity brain / Paseo / DSH data dirs.
 * Returned paths are candidates; readSafeRasterImage realpath-resolves only existing directories before containment.
 */
export function trustedQaImageRoots(cwd?: string, home: string = os.homedir()): string[] {
  const roots: string[] = [];
  const push = (candidate: string | undefined): void => {
    if (typeof candidate !== "string" || candidate.length === 0 || candidate.includes("\u0000")) return;
    if (!roots.includes(candidate)) roots.push(candidate);
  };
  push(cwd);
  if (typeof home === "string" && home.length > 0) {
    push(path.join(home, ".gemini", "antigravity-cli", "brain"));
    push(path.join(home, ".paseo"));
    push(path.join(home, ".dsh"));
  }
  return roots;
}

export async function readSafeRasterImage(options: SafeRasterOptions): Promise<QaImageReadResult> {
  try {
    const rawPath = options?.path;
    if (typeof rawPath !== "string" || rawPath.length === 0 || /[\u0000-\u001f\u007f]/.test(rawPath)) return fail("NOT_ALLOWED");
    const normalizedInput = rawPath.replace(/\\/g, "/");
    if (normalizedInput.split("/").some(seg => seg === "..")) return fail("NOT_ALLOWED");
    if (options.trustedAttachment === true) {
      if (!path.isAbsolute(rawPath)) return fail("NOT_ALLOWED");
      return await readRegularRaster(rawPath);
    }
    const roots = options.roots !== undefined
      ? [...options.roots]
      : (typeof options.root === "string" && options.root.length > 0 ? [options.root] : trustedQaImageRoots(options.cwd));
    if (roots.length === 0) return fail("NOT_ALLOWED");
    if (!path.isAbsolute(rawPath)) return fail("NOT_ALLOWED");
    const realRoots: string[] = [];
    for (const root of roots) {
      if (typeof root !== "string" || root.length === 0 || root.includes("\u0000")) continue;
      try {
        const realRoot = await fs.realpath(root);
        if ((await fs.lstat(realRoot)).isDirectory()) realRoots.push(realRoot);
      } catch { /* non-existent or inaccessible trusted root is skipped; it never grants access */ }
    }
    if (realRoots.length === 0) return fail("NOT_ALLOWED");
    const lexicalRoots = [...roots, ...realRoots].filter(root => typeof root === "string" && root.length > 0);
    const candidateResolved = path.resolve(rawPath);
    const lexicallyInsideTrustedRoot = lexicalRoots.some(root => {
      try { return withinRoot(path.resolve(root), candidateResolved); } catch { return false; }
    });
    let realCandidate: string;
    try { realCandidate = await fs.realpath(rawPath); } catch (error: any) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
        // Missing targets under an escaping/dangling symlink or junction still fail closed as NOT_ALLOWED: walk to the
        // nearest existing ancestor, reject any link that cannot be resolved, then require its realpath to stay inside
        // a trusted root before reporting NOT_FOUND for a plain missing file.
        let probe = rawPath;
        let realAncestor: string | null = null;
        for (let depth = 0; depth < 64; depth += 1) {
          let entry: Awaited<ReturnType<typeof fs.lstat>> | null = null;
          try { entry = await fs.lstat(probe); } catch { entry = null; }
          if (entry !== null) {
            if (entry.isSymbolicLink()) return fail("NOT_ALLOWED");
            try { realAncestor = await fs.realpath(probe); } catch { return fail("NOT_ALLOWED"); }
            break;
          }
          {
            const parent = path.dirname(probe);
            if (parent === probe) break;
            probe = parent;
          }
        }
        const insideOrAtRoot = realAncestor !== null && realRoots.some(realRoot =>
          (process.platform === "win32" ? realRoot.toLowerCase() === realAncestor!.toLowerCase() : realRoot === realAncestor)
          || withinRoot(realRoot, realAncestor!));
        if (realAncestor !== null && !insideOrAtRoot) return fail("NOT_ALLOWED");
        return fail(lexicallyInsideTrustedRoot ? "NOT_FOUND" : "NOT_ALLOWED");
      }
      return fail("NOT_ALLOWED");
    }
    if (!realRoots.some(realRoot => withinRoot(realRoot, realCandidate))) return fail("NOT_ALLOWED");
    return await readRegularRaster(realCandidate);
  } catch {
    return fail("NOT_FOUND");
  }
}
