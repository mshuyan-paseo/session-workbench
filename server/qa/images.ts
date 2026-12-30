import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { QA_IMAGE_MAX_BYTES, type QaImageErrorCode, type QaImageMime } from "../../shared/qa-contract.ts";
import { decodeWorkspaceLocalImageDestination, type WorkspaceLocalDestinationResult } from "../../shared/local-image-reference.ts";

/**
 * R145 本地图片安全读取（服务端唯一入口）：
 *  - 客户端永不传路径：只传位置，服务端从权威原文/附件重新解析并校验；
 *  - 文本路径只接受本机绝对路径 / file:///（百分号解码一次）；拒绝远程、UNC、data、ADS、设备名；
 *  - realpath 多根白名单 containment（cwd + 当前用户受信任会话产物目录；大小写归一）+ regular file + fstat；
 *  - 只认栅格位图魔数（PNG/JPEG/GIF/WebP），拒绝 SVG/HTML/PDF/脚本/BMP；R257 起单图只读预览上限 ≤8 MiB。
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

export { decodeLocalImageDestination, decodeWorkspaceLocalImageDestination } from '../../shared/local-image-reference.ts';
export type { LocalDestinationResult, WorkspaceLocalDestinationResult } from '../../shared/local-image-reference.ts';

function withinRoot(realRoot: string, realCandidate: string): boolean {
  const a = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const b = process.platform === "win32" ? realCandidate.toLowerCase() : realCandidate;
  const rel = path.relative(a, b);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export type ResolvedWorkspaceLocalImageTarget =
  | { ok: true; path: string; roots: string[] }
  | { ok: false; code: QaImageErrorCode };

function absoluteWorkspaceCwd(cwd: unknown): string | null {
  if (typeof cwd !== "string" || cwd.length === 0) return null;
  if (/[\u0000-\u001f\u007f]/.test(cwd)) return null;
  if (!path.isAbsolute(cwd)) return null;
  return cwd;
}

/**
 * R254 / REQ-122 server-side single authority for local-image read targets.
 *  - absolute destinations keep the existing trusted roots (cwd + user artifact dirs);
 *  - workspace-relative destinations require a valid ABSOLUTE workspace cwd, resolve with
 *    path.resolve(cwd, relativePath) and return STRICTLY [cwd] as roots — never home/.paseo/.gemini/.dsh;
 *  - missing/empty/non-absolute cwd fails closed as NOT_ALLOWED. readSafeRasterImage then applies
 *    realpath containment + symlink/junction escape checks + raster magic + ≤8 MiB validation (R257).
 */
export function resolveWorkspaceLocalImageReadTarget(
  decoded: WorkspaceLocalDestinationResult | { ok: false },
  options: { cwd?: unknown; trustedHome?: string } = {},
): ResolvedWorkspaceLocalImageTarget {
  if (!decoded || decoded.ok !== true) return { ok: false, code: "NOT_ALLOWED" };
  const trustedHome = options.trustedHome ?? os.homedir();
  if (decoded.relative === true) {
    const cwd = absoluteWorkspaceCwd(options.cwd);
    if (cwd === null) return { ok: false, code: "NOT_ALLOWED" };
    const resolvedCwd = path.resolve(cwd);
    const resolved = path.resolve(cwd, decoded.path);
    // Defense in depth: a normalized relative path can never escape cwd lexically.
    if (!withinRoot(resolvedCwd, resolved)) return { ok: false, code: "NOT_ALLOWED" };
    return { ok: true, path: resolved, roots: [cwd] };
  }
  const rawCwd = typeof options.cwd === "string" && options.cwd.length > 0 ? options.cwd : undefined;
  return { ok: true, path: decoded.path, roots: trustedQaImageRoots(rawCwd, trustedHome) };
}

/** For callers that already hold a decoded-once candidate (R1-MF-01: never percent-decode again). */
export function resolveDecodedWorkspaceLocalImageTarget(
  decodedPath: unknown,
  relative: boolean,
  options: { cwd?: unknown; trustedHome?: string } = {},
): ResolvedWorkspaceLocalImageTarget {
  if (typeof decodedPath !== "string" || decodedPath.length === 0) return { ok: false, code: "NOT_ALLOWED" };
  return resolveWorkspaceLocalImageReadTarget({ ok: true, path: decodedPath, relative: relative === true }, options);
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
