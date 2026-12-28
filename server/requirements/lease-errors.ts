/**
 * V14 P1-09 租约错误的唯一对外投影：白名单重建、固定模板、枚举/长度限制（返工#1 M5/M6 强化）。
 * 绝不透传上游 details/record/stack/stderr；绝不含 fencingToken、远端 URL、路径或凭据。
 */
import { sanitizeText } from "../../shared/sanitize.ts";

export interface LeaseOwnerView { hostId?: string; serverId?: string; sessionId?: string; branch?: string; domainId?: string; expiresAt?: number | null; state?: string; purpose?: string; generation?: number; }

export interface LeaseErrorPayload {
  ok: false;
  error: string;
  leaseError: {
    code: string;
    retryable: boolean;
    domainId?: string;
    holder?: LeaseOwnerView;
    pausedOwner?: LeaseOwnerView;
    currentOwner?: LeaseOwnerView;
    state?: string;
    hotfixMainSha?: string;
    reason?: string;
    guidance?: string;
    expiresAt?: number | null;
    retryAfterMs?: number | null;
    compensation?: "RELEASED" | "PENDING" | "NOT_NEEDED";
    options?: Array<{ domain: string; description: string }>;
    conflictingDomainId?: string;
    itemId?: string;
  };
}

const MAX_TEXT = 300;
const OWNER_STATES = new Set(["ACQUIRED", "RENEWED", "EXPIRED_TAKEOVER", "PAUSED_FOR_P0", "P0_COMPLETED", "RELEASED"]);
const PURPOSES = new Set(["NORMAL", "P0"]);
const STALE_REASONS = new Set(["LEASE_EXPIRED", "TOKEN_MISMATCH", "STATE_INACTIVE", "OWNER_MISMATCH", "P0_TICKET_EXPIRED", "NOT_TRACKED", "NOT_VALID", "LOCAL_TTL_DEADLINE", "LEASE_PAUSED_FOR_P0"]);
const UNAVAILABLE_STAGES = new Set(["REMOTE_UNAVAILABLE", "CAS_BUSY", "UNKNOWN"]);
const OWNER_UNRESOLVED_REASONS = new Set(["HOST_IDENTITY_UNAVAILABLE", "SESSION_UNKNOWN", "BRANCH_UNRESOLVED"]);
const COMPENSATIONS = new Set(["RELEASED", "PENDING", "NOT_NEEDED"]);
const PUBLIC_CODES = new Set([
  "DOMAIN_REQUIRED", "LEASE_HELD_BY_ACTIVE_WRITER", "LEASE_RESERVED_FOR_PAUSED", "LEASE_PAUSED_FOR_P0",
  "RESUME_PROOF_REQUIRED", "LEASE_STALE", "LEASE_AUTHORITY_UNAVAILABLE", "LEASE_WRITE_FAILED",
  "LEASE_RELEASE_PENDING", "LEASE_DOMAIN_INVALID", "LEASE_BINDING_IMMUTABLE", "LEASE_MERGE_DOMAIN_CONFLICT",
  "LEASE_DOMAIN_SWITCH_REQUIRES_RELEASE_FIRST", "LEASE_OWNER_UNRESOLVED", "LEASE_CONFIG_INVALID",
  "WRITE_PATH_OVERLAP", "LEASE_INTERNAL_ERROR",
]);
const ID_MAX = 128;
const BRANCH_MAX = 200;
const CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** 清洗任意字符串为单行限长纯文本；最终再交现有唯一脱敏漏斗 sanitizeText。 */
export function cleanLeaseText(value: unknown, max = MAX_TEXT): string {
  if (typeof value !== "string") return "";
  const single = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s{2,}/g, " ").trim();
  const cut = single.length > max ? `${single.slice(0, Math.max(0, max - 1))}…` : single;
  return sanitizeText(cut).slice(0, max);
}

function cleanId(value: unknown, max = ID_MAX): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = cleanLeaseText(value, max);
  return text || undefined;
}

function cleanBranch(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = cleanLeaseText(value, BRANCH_MAX);
  return text || undefined;
}

function cleanTime(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  return undefined;
}

function projectOwner(raw: unknown, domainId?: string): LeaseOwnerView | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const out: LeaseOwnerView = {};
  const hostId = cleanId(o.hostId);
  const serverId = cleanId(o.serverId);
  const sessionId = cleanId(o.sessionId);
  const branch = cleanBranch(o.branch);
  if (hostId !== undefined) out.hostId = hostId;
  if (serverId !== undefined) out.serverId = serverId;
  if (sessionId !== undefined) out.sessionId = sessionId;
  if (branch !== undefined) out.branch = branch;
  const dom = cleanId(o.domainId ?? domainId, 64);
  if (dom !== undefined) out.domainId = dom;
  const expires = cleanTime(o.expiresAt);
  if (expires !== undefined) out.expiresAt = expires;
  if (typeof o.state === "string" && OWNER_STATES.has(o.state)) out.state = o.state;
  if (typeof o.purpose === "string" && PURPOSES.has(o.purpose)) out.purpose = o.purpose;
  if (typeof o.generation === "number" && Number.isSafeInteger(o.generation) && o.generation > 0) out.generation = o.generation;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 逐字段重建：只允许 LeaseErrorPayload.leaseError 的公开键，未知/恶意键全部丢弃。 */
function projectPublicFields(raw: unknown): Omit<LeaseErrorPayload["leaseError"], "code" | "retryable"> {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const out: Omit<LeaseErrorPayload["leaseError"], "code" | "retryable"> = {};
  const domainId = cleanId(source.domainId, 64);
  if (domainId !== undefined) out.domainId = domainId;
  for (const key of ["holder", "pausedOwner", "currentOwner"] as const) {
    const owner = projectOwner(source[key], domainId);
    if (owner !== undefined) out[key] = owner;
  }
  if (typeof source.state === "string" && OWNER_STATES.has(source.state)) out.state = source.state;
  if (typeof source.hotfixMainSha === "string" && /^[0-9a-f]{40}$/.test(source.hotfixMainSha)) out.hotfixMainSha = source.hotfixMainSha;
  if (typeof source.reason === "string" && CODE_RE.test(source.reason)) out.reason = source.reason;
  if (typeof source.guidance === "string") {
    const guidance = cleanLeaseText(source.guidance, MAX_TEXT);
    if (guidance) out.guidance = guidance;
  }
  for (const key of ["expiresAt", "retryAfterMs"] as const) {
    const cleaned = cleanTime(source[key]);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  if (typeof source.compensation === "string" && COMPENSATIONS.has(source.compensation)) {
    out.compensation = source.compensation as "RELEASED" | "PENDING" | "NOT_NEEDED";
  }
  if (Array.isArray(source.options)) {
    const options = source.options.slice(0, 32).flatMap(entry => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const o = entry as Record<string, unknown>;
      const domain = cleanId(o.domain, 64);
      if (!domain) return [];
      return [{ domain, description: cleanLeaseText(o.description, 80) }];
    });
    if (options.length > 0) out.options = options;
  }
  const conflictingDomainId = cleanId(source.conflictingDomainId, 64);
  if (conflictingDomainId !== undefined) out.conflictingDomainId = conflictingDomainId;
  if (typeof source.itemId === "string") {
    const itemId = cleanLeaseText(source.itemId, 64);
    if (itemId) out.itemId = itemId;
  }
  return out;
}

export class RequirementLeaseToolError extends Error {
  #code: string;
  #retryable: boolean;
  #message: string;
  #fields: unknown;

  constructor(code: string, retryable: boolean, publicMessage: string, fields: Omit<LeaseErrorPayload["leaseError"], "code" | "retryable"> = {}) {
    const canonicalCode = typeof code === "string" && PUBLIC_CODES.has(code) ? code : "LEASE_INTERNAL_ERROR";
    const canonicalMessage = cleanLeaseText(publicMessage, MAX_TEXT) || "LEASE_INTERNAL_ERROR：租约操作未完成，本次未完成写入；请稍后重试。";
    super(canonicalMessage);
    this.name = "RequirementLeaseToolError";
    this.#code = canonicalCode;
    this.#retryable = retryable === true;
    this.#message = canonicalMessage;
    this.#fields = fields;
  }

  get code(): string { return this.#code; }
  get retryable(): boolean { return this.#retryable; }
  get publicMessage(): string { return this.#message; }
  get fields(): Omit<LeaseErrorPayload["leaseError"], "code" | "retryable"> { return { ...projectPublicFields(this.#fields) }; }

  toPayload(): LeaseErrorPayload {
    return {
      ok: false,
      error: sanitizeText(this.#message),
      leaseError: { code: this.#code, retryable: this.#retryable, ...projectPublicFields(this.#fields) },
    };
  }
}

export function isRequirementLeaseToolError(value: unknown): value is RequirementLeaseToolError {
  return value instanceof RequirementLeaseToolError;
}

export type OwnerUnresolvedReason = "HOST_IDENTITY_UNAVAILABLE" | "SESSION_UNKNOWN" | "BRANCH_UNRESOLVED";

/** M6：宿主身份/会话/cwd/分支解析失败的显式类型；port/mapLeaseError 统一映射 LEASE_OWNER_UNRESOLVED。 */
export class OwnerUnresolvedError extends Error {
  readonly code = "LEASE_OWNER_UNRESOLVED";
  readonly reason: OwnerUnresolvedReason;
  constructor(reason: OwnerUnresolvedReason) {
    super(`lease owner unresolved: ${reason}`);
    this.name = "OwnerUnresolvedError";
    this.reason = OWNER_UNRESOLVED_REASONS.has(reason) ? reason : "SESSION_UNKNOWN";
  }
}

export function classifyOwnerFailure(error: unknown): OwnerUnresolvedReason {
  if (error && typeof error === "object") {
    const candidate = (error as { reason?: unknown }).reason;
    if (typeof candidate === "string" && OWNER_UNRESOLVED_REASONS.has(candidate)) return candidate as OwnerUnresolvedReason;
  }
  const text = (error instanceof Error ? error.message : String((error as { message?: unknown } | null)?.message ?? "")).toLowerCase();
  if (/serverid|hostidentity|host id|directory|hosts\.list/.test(text)) return "HOST_IDENTITY_UNAVAILABLE";
  if (/cwd|branch|detached|rev-parse/.test(text)) return "BRANCH_UNRESOLVED";
  return "SESSION_UNKNOWN";
}

function ownerUnresolvedError(reason: OwnerUnresolvedReason, domainId?: string): RequirementLeaseToolError {
  const text = reason === "HOST_IDENTITY_UNAVAILABLE"
    ? "宿主身份（serverId/hostId）不可用"
    : reason === "BRANCH_UNRESOLVED" ? "会话工作目录或当前分支不可解析" : "会话身份不可确认";
  return new RequirementLeaseToolError("LEASE_OWNER_UNRESOLVED", false, `LEASE_OWNER_UNRESOLVED：${text}，无法安全确定租约负责人，本次未写入；请修复宿主上下文后重试。`, { domainId, reason });
}

/**
 * 返工 #2 建议2：仅用于 resolveOwner 的 catch。身份解析调用抛出的普通 Error/TypeError 都发生在这个路径，
 * 在这里分类成 LEASE_OWNER_UNRESOLVED；通用 mapLeaseError 绝不把普通内部 Error 猜成身份故障。
 */
export function mapOwnerResolutionError(error: unknown, domainId?: string): RequirementLeaseToolError {
  if (error instanceof RequirementLeaseToolError) return error;
  if (error instanceof OwnerUnresolvedError || (error as { code?: unknown } | null)?.code === "LEASE_OWNER_UNRESOLVED") {
    return ownerUnresolvedError(classifyOwnerFailure(error), domainId);
  }
  if ((error as { code?: unknown } | null)?.code && typeof (error as { code?: unknown }).code === "string") {
    return mapLeaseError(error, domainId);
  }
  return ownerUnresolvedError(classifyOwnerFailure(error), domainId);
}

function guidanceForHolder(holder: LeaseOwnerView | undefined, domainId: string | undefined): string {
  const d = domainId ?? holder?.domainId ?? "该域";
  const who = holder?.sessionId ? `会话 ${holder.sessionId}` : "另一活跃会话";
  const host = holder?.hostId ? `（主机 ${holder.hostId}${holder.branch ? `，分支 ${holder.branch}` : ""}）` : "";
  return cleanLeaseText(`将新要求转交给负责${who}${host}，由它作为 ${d} 的唯一负责会话；不要另行登记同一功能或另开第二个开发会话。`, MAX_TEXT);
}

function holderSummaryError(code: string, domainId: string | undefined, holder: LeaseOwnerView | undefined, expiresAt: number | null | undefined): RequirementLeaseToolError {
  const when = typeof expiresAt === "number" ? `，租约有效至 ${new Date(expiresAt).toISOString()}` : "";
  const guidance = guidanceForHolder(holder, domainId);
  const msg = cleanLeaseText(`${code}：域 ${domainId ?? holder?.domainId ?? "未知"} 正由负责会话 ${holder?.sessionId ?? "未知"} 持有活跃租约${when}。${guidance}`, MAX_TEXT);
  return new RequirementLeaseToolError(code, false, msg, { domainId, holder, expiresAt: expiresAt ?? null, guidance });
}

/** 将 P1-08 LeaseError / 本地失权/未知错误统一收敛为对外安全错误。 */
export function mapLeaseError(error: unknown, domainId?: string): RequirementLeaseToolError {
  if (error instanceof RequirementLeaseToolError) return error;
  if (error instanceof OwnerUnresolvedError || (error as { code?: unknown } | null)?.code === "LEASE_OWNER_UNRESOLVED") {
    return ownerUnresolvedError(classifyOwnerFailure(error), domainId);
  }
  const e = (error && typeof error === "object" ? error : {}) as { code?: unknown; details?: unknown };
  const code = typeof e.code === "string" ? e.code : "UNKNOWN";
  const details = (e.details && typeof e.details === "object" && !Array.isArray(e.details) ? e.details : {}) as Record<string, unknown>;
  switch (code) {
    case "LEASE_HELD_BY_ACTIVE_WRITER": {
      const holder = projectOwner(details.holder, domainId);
      const expiresAt = cleanTime(details.expiresAt ?? holder?.expiresAt);
      return holderSummaryError("LEASE_HELD_BY_ACTIVE_WRITER", domainId ?? holder?.domainId, holder, expiresAt ?? null);
    }
    case "LEASE_RESERVED_FOR_PAUSED": {
      const pausedOwner = projectOwner(details.pausedOwner, domainId);
      const holder = projectOwner(details.holder, domainId);
      const state = typeof details.state === "string" && OWNER_STATES.has(details.state) ? details.state : undefined;
      return new RequirementLeaseToolError(code, false, `LEASE_RESERVED_FOR_PAUSED：域 ${domainId ?? ""} 被 P0 热修预约保留，第三方在预约释放或原持有者完成恢复前不可登记。`, { domainId, pausedOwner, holder, state });
    }
    case "LEASE_PAUSED_FOR_P0": {
      const pausedOwner = projectOwner(details.pausedOwner, domainId);
      const currentOwner = projectOwner(details.currentOwner, domainId);
      return new RequirementLeaseToolError(code, false, `LEASE_PAUSED_FOR_P0：域 ${domainId ?? ""} 正被 P0 热修暂停，原持有者保留预约但禁止写入，须待控制面完成恢复。`, { domainId, pausedOwner, currentOwner });
    }
    case "RESUME_PROOF_REQUIRED": {
      const pausedOwner = projectOwner(details.pausedOwner, domainId);
      const hotfixMainSha = typeof details.hotfixMainSha === "string" && /^[0-9a-f]{40}$/.test(details.hotfixMainSha) ? details.hotfixMainSha : undefined;
      return new RequirementLeaseToolError(code, false, `RESUME_PROOF_REQUIRED：域 ${domainId ?? ""} 的 P0 热修已完成，原持有者须经真实 rebase 证明恢复后才能继续写入。`, { domainId, pausedOwner, hotfixMainSha });
    }
    case "FENCING_TOKEN_STALE": {
      const rawReason = typeof details.reason === "string" ? details.reason : "";
      const reason = STALE_REASONS.has(rawReason) ? rawReason : "STATE_INACTIVE";
      const expiresAt = cleanTime(details.expiresAt);
      return new RequirementLeaseToolError("LEASE_STALE", false, `LEASE_STALE：本会话对域 ${domainId ?? ""} 的租约已失效或被接管（${reason}），本次未写入；请重新确认负责关系。`, { domainId, reason, ...(expiresAt !== undefined ? { expiresAt } : {}) });
    }
    case "AUTHORITY_UNREACHABLE":
    case "CAS_CONTENTION_EXHAUSTED": {
      const rawStage = typeof details.stage === "string" ? details.stage : typeof details.reason === "string" ? details.reason : "";
      const stage = code === "CAS_CONTENTION_EXHAUSTED" ? "CAS_BUSY" : (UNAVAILABLE_STAGES.has(rawStage) ? rawStage : "REMOTE_UNAVAILABLE");
      return new RequirementLeaseToolError("LEASE_AUTHORITY_UNAVAILABLE", true, `LEASE_AUTHORITY_UNAVAILABLE：租约权威暂不可用（${stage}），已失败关闭且整批未写入，可稍后重试。`, { domainId, reason: stage, retryAfterMs: 2000 });
    }
    case "WRITE_PATH_OVERLAP": {
      const holder = projectOwner(details.holder, domainId);
      const conflictingDomainId = cleanId(details.conflictingDomainId, 64);
      return new RequirementLeaseToolError("WRITE_PATH_OVERLAP", false, `WRITE_PATH_OVERLAP：写集与活跃域 ${conflictingDomainId ?? ""} 重叠，拒绝并发登记；请转交该域负责会话。`, { domainId, conflictingDomainId, holder });
    }
    default:
      // M5：未知/恶意上游 code 一律固定占位，不回显。
      return new RequirementLeaseToolError("LEASE_INTERNAL_ERROR", true, "LEASE_INTERNAL_ERROR：租约操作发生内部错误，本次未完成写入；请稍后重试。", { domainId });
  }
}

export function domainRequiredError(repo: string, options: Array<{ domain: string; description: string }>): RequirementLeaseToolError {
  const list = options.map(o => `${o.domain}（${o.description}）`).join("、") || "（当前无可用域）";
  return new RequirementLeaseToolError(
    "DOMAIN_REQUIRED",
    false,
    `DOMAIN_REQUIRED：入列 area 的开放条目必须显式声明 domain（旧在途条目首次离开再回来/重开同样适用）；可选域：${list}。本次整批未写入。`,
    { options: options.map(o => ({ domain: cleanId(o.domain, 64) ?? "unknown", description: cleanLeaseText(o.description, 80) })) },
  );
}
