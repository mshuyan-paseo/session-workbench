/**
 * V14 P1-09 本机受信任租约配置读取（D-5）。
 * 位置固定为 %USERPROFILE%\.paseo\v14\lease-host.json（POSIX ~/.paseo/v14/lease-host.json）。
 * 只由受信任引导在启动时读一次；文件缺失或非法 => 全部域不强制（旧行为），并如实报告未受保护。
 * 本文件不读工具入参、不读会话 env、不解析/输出任何凭据。
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const LEASE_HOST_CONFIG_SCHEMA = "v14.lease-host/1";

export interface LeaseHostConfig {
  schema: typeof LEASE_HOST_CONFIG_SCHEMA;
  repo: string;
  remoteUrl: string;
  hostId: string;
  /** 按域入列开关；仅 === true 才强制。未列/ false 均为旧行为。 */
  enrollment: Readonly<Record<string, boolean>>;
  p0PublicKeys: readonly string[];
  repoBindings: Readonly<Record<string, unknown>>;
  ttlMs?: number;
  clockSkewMs?: number;
  renewIntervalMs?: number;
  path: string;
}

export interface LeaseConfigLoad {
  /** missing = 文件不存在；invalid = 存在但不可读/非法；loaded = 合法配置。 */
  kind: "missing" | "invalid" | "loaded";
  config: LeaseHostConfig | null;
  /** 脱敏短原因，仅用于诊断，不含路径内容以外的敏感信息。 */
  reason: string;
}

export function defaultLeaseHostConfigPath(): string {
  // 默认即 D-5 的 ~/.paseo/v14/lease-host.json；显式 PASEO_HOME（隔离考场/多实例）时跟随该 home，
  // 与插件其余 resolvePaseoHome 口径一致，避免隔离实例读写生产 home 配置。
  const configured = process.env.PASEO_HOME?.trim();
  const paseoHome = configured ? configured.replace(/^~(?=$|[\\/])/, homedir()) : join(homedir(), ".paseo");
  return join(paseoHome, "v14", "lease-host.json");
}

const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const isPlain = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

function nonEmptyText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !CONTROL_RE.test(value);
}

export function parseLeaseHostConfig(raw: unknown, path: string): LeaseConfigLoad {
  const invalid = (reason: string): LeaseConfigLoad => ({ kind: "invalid", config: null, reason });
  if (!isPlain(raw)) return invalid("CONFIG_NOT_OBJECT");
  if (raw.schema !== LEASE_HOST_CONFIG_SCHEMA) return invalid("CONFIG_SCHEMA_INVALID");
  if (!nonEmptyText(raw.repo)) return invalid("CONFIG_REPO_INVALID");
  if (!nonEmptyText(raw.remoteUrl)) return invalid("CONFIG_REMOTE_INVALID");
  if (!nonEmptyText(raw.hostId)) return invalid("CONFIG_HOST_ID_INVALID");
  if (!isPlain(raw.enrollment)) return invalid("CONFIG_ENROLLMENT_INVALID");
  const enrollment: Record<string, boolean> = {};
  for (const [domainId, enabled] of Object.entries(raw.enrollment)) {
    if (!ID_RE.test(domainId) || typeof enabled !== "boolean") return invalid("CONFIG_ENROLLMENT_INVALID");
    enrollment[domainId] = enabled;
  }
  const p0PublicKeys = raw.p0PublicKeys === undefined ? [] : raw.p0PublicKeys;
  if (!Array.isArray(p0PublicKeys) || p0PublicKeys.some(key => typeof key !== "string")) return invalid("CONFIG_P0_KEYS_INVALID");
  const repoBindings = raw.repoBindings === undefined ? {} : raw.repoBindings;
  if (!isPlain(repoBindings)) return invalid("CONFIG_REPO_BINDINGS_INVALID");
  const config: LeaseHostConfig = {
    schema: LEASE_HOST_CONFIG_SCHEMA,
    repo: raw.repo.trim(),
    remoteUrl: raw.remoteUrl.trim(),
    hostId: raw.hostId.trim(),
    enrollment: Object.freeze(enrollment),
    p0PublicKeys: Object.freeze([...p0PublicKeys]),
    repoBindings,
    path,
  };
  for (const key of ["ttlMs", "clockSkewMs", "renewIntervalMs"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || (value as number) < (key === "clockSkewMs" ? 0 : 1)) return invalid("CONFIG_NUMERIC_INVALID");
    (config as unknown as Record<string, unknown>)[key] = value;
  }
  return { kind: "loaded", config, reason: "OK" };
}

/** 读取本机配置。任何失败都收敛为 missing/invalid（调用方等同全部不强制）。 */
export function loadLeaseHostConfig(options: { path?: string; raw?: unknown } = {}): LeaseConfigLoad {
  const path = options.path ?? defaultLeaseHostConfigPath();
  if (options.raw !== undefined) return parseLeaseHostConfig(options.raw, path);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return { kind: "missing", config: null, reason: "CONFIG_MISSING" };
    return { kind: "invalid", config: null, reason: "CONFIG_UNREADABLE" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return { kind: "invalid", config: null, reason: "CONFIG_JSON_INVALID" };
  }
  return parseLeaseHostConfig(raw, path);
}
