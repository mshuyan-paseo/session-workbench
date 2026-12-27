// Signed control-plane tickets. Verification keys come ONLY from a frozen
// ProtectedPolicy fixed in the authority constructor; per-call key parameters are refused.
import crypto from 'node:crypto';
import { LeaseError } from './errors.mjs';
import { isProtectedPolicy } from './protected-policy.mjs';

export const P0_TICKET_SCHEMA = 'v14.p0-ticket/1';
export const P0_RELEASE_TICKET_SCHEMA = 'v14.p0-release-ticket/1';
export const P0_RELEASE_ACTION = 'ABANDON_PAUSED_OWNER';

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SHA40_RE = /^[0-9a-f]{40}$/i;

function invalid(reason = 'INVALID_TICKET') {
  return new LeaseError('P0_AUTH_INVALID', 'P0 控制面票据鉴权失败（签名/有效期/绑定字段不合法）', { reason });
}

function assertField(value, name, { control = true } = {}) {
  if (typeof value !== 'string' || !value.trim() || (control && CONTROL_RE.test(value))) {
    throw new LeaseError('INVALID_ARGUMENT', `票据字段 ${name} 非法`);
  }
  return value;
}

function canonicalPayload(ticket) {
  if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket)) {
    throw new LeaseError('INVALID_ARGUMENT', 'P0 票据必须是对象');
  }
  if (ticket.schema !== undefined && ticket.schema !== P0_TICKET_SCHEMA) {
    throw new LeaseError('INVALID_ARGUMENT', `P0 票据 schema 必须为 ${P0_TICKET_SCHEMA}`);
  }
  if (!Number.isSafeInteger(ticket.expiresAt) || ticket.expiresAt <= 0) {
    throw new LeaseError('INVALID_ARGUMENT', 'P0 票据 expiresAt 必须是正整数毫秒时间戳');
  }
  return {
    schema: P0_TICKET_SCHEMA,
    ticketId: assertField(ticket.ticketId, 'ticketId'),
    repo: assertField(ticket.repo, 'repo'),
    domainId: assertField(ticket.domainId, 'domainId'),
    reason: assertField(ticket.reason, 'reason'),
    authorizedBy: assertField(ticket.authorizedBy, 'authorizedBy'),
    expiresAt: ticket.expiresAt,
  };
}

/** Deterministic UTF-8 payload actually covered by the preempt-ticket signature. */
export function canonicalP0TicketPayload(ticket) {
  return JSON.stringify(canonicalPayload(ticket));
}

/** Control-side signing helper (trusted control/tests only). */
export function signP0Ticket(payload, privateKeyPem) {
  const canonical = canonicalPayload(payload);
  const message = Buffer.from(JSON.stringify(canonical), 'utf8');
  let signature;
  try {
    signature = crypto.sign(null, message, privateKeyPem).toString('base64');
  } catch {
    throw new LeaseError('INVALID_ARGUMENT', 'P0 签名私钥无效');
  }
  return { ...canonical, signature };
}

function verifyProtectedSignature(message, signature, trustPolicy) {
  if (!isProtectedPolicy(trustPolicy)) throw invalid('TRUST_POLICY_MISSING');
  if (!trustPolicy.p0Keys || trustPolicy.p0Keys.length === 0) throw invalid('NO_TRUSTED_KEY');
  for (const entry of trustPolicy.p0Keys) {
    let ok = false;
    try {
      ok = crypto.verify(null, message, entry.key, signature);
    } catch {
      ok = false;
    }
    if (ok) return entry.fingerprint;
  }
  throw invalid('BAD_SIGNATURE');
}

/**
 * Verify preempt authorization against the authority's protected trust anchors.
 * Options never carry key material; a raw `trustedPublicKeyPem` is rejected.
 */
export function verifyP0Ticket(ticket, options = {}) {
  try {
    if (!options || typeof options !== 'object') throw invalid();
    for (const forbidden of ['trustedPublicKeyPem', 'trustedP0PublicKeys', 'p0PublicKeys']) {
      if (Object.hasOwn(options, forbidden)) throw invalid('TRUST_ANCHOR_OVERRIDE_FORBIDDEN');
    }
    const { trustPolicy, repo, domainId, nowMs } = options;
    if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket)) throw invalid();
    if (ticket.schema !== P0_TICKET_SCHEMA) throw invalid();
    const canonical = canonicalPayload(ticket);
    if (typeof ticket.signature !== 'string' || !BASE64_RE.test(ticket.signature)) throw invalid('BAD_SIGNATURE');
    const signature = Buffer.from(ticket.signature, 'base64');
    if (signature.length !== 64) throw invalid('BAD_SIGNATURE');
    const message = Buffer.from(JSON.stringify(canonical), 'utf8');
    verifyProtectedSignature(message, signature, trustPolicy);
    if (canonical.repo !== repo) throw invalid('REPO_MISMATCH');
    if (canonical.domainId !== domainId) throw invalid('DOMAIN_MISMATCH');
    if (!Number.isFinite(nowMs)) throw invalid();
    if (nowMs > canonical.expiresAt) throw invalid('EXPIRED');
    return canonical;
  } catch (error) {
    if (error instanceof LeaseError && error.code === 'P0_AUTH_INVALID') throw error;
    throw invalid();
  }
}

// ---------------------------------------------------------------------------
// Reservation-release ticket: separate action/schema, cryptographically bound
// to the exact pausedOwner, target lifecycle state and hotfixMainSha.
// ---------------------------------------------------------------------------
function canonicalReleasePayload(ticket, { forSign = false } = {}) {
  if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket)) {
    throw new LeaseError('INVALID_ARGUMENT', '释放预约票据必须是对象');
  }
  const schema = ticket.schema ?? (forSign ? P0_RELEASE_TICKET_SCHEMA : undefined);
  if (schema !== P0_RELEASE_TICKET_SCHEMA) throw new LeaseError('INVALID_ARGUMENT', '释放预约票据 schema 非法');
  const action = ticket.action ?? (forSign ? P0_RELEASE_ACTION : undefined);
  if (action !== P0_RELEASE_ACTION) throw new LeaseError('INVALID_ARGUMENT', `释放预约票据 action 必须为 ${P0_RELEASE_ACTION}`);
  if (ticket.targetState !== 'P0_COMPLETED' && ticket.targetState !== 'PAUSED_FOR_P0') {
    throw new LeaseError('INVALID_ARGUMENT', '释放预约票据 targetState 必须是 P0_COMPLETED 或 PAUSED_FOR_P0');
  }
  let hotfixMainSha;
  if (ticket.targetState === 'P0_COMPLETED') {
    if (typeof ticket.hotfixMainSha !== 'string' || !SHA40_RE.test(ticket.hotfixMainSha)) {
      throw new LeaseError('INVALID_ARGUMENT', 'P0_COMPLETED 释放票据必须绑定 40 位 hotfixMainSha');
    }
    hotfixMainSha = ticket.hotfixMainSha.toLowerCase();
  } else {
    if (ticket.hotfixMainSha !== null && ticket.hotfixMainSha !== undefined) {
      throw new LeaseError('INVALID_ARGUMENT', 'PAUSED_FOR_P0 释放票据的 hotfixMainSha 必须为 null');
    }
    hotfixMainSha = null;
  }
  const po = ticket.pausedOwner;
  if (!po || typeof po !== 'object' || Array.isArray(po)) {
    throw new LeaseError('INVALID_ARGUMENT', '释放预约票据必须绑定 pausedOwner');
  }
  const pausedOwner = {
    hostId: assertField(po.hostId, 'pausedOwner.hostId'),
    serverId: assertField(po.serverId, 'pausedOwner.serverId'),
    sessionId: assertField(po.sessionId, 'pausedOwner.sessionId'),
    branch: assertField(po.branch, 'pausedOwner.branch'),
  };
  if (!Number.isSafeInteger(ticket.expiresAt) || ticket.expiresAt <= 0) {
    throw new LeaseError('INVALID_ARGUMENT', '释放预约票据 expiresAt 必须是正整数毫秒时间戳');
  }
  return {
    schema: P0_RELEASE_TICKET_SCHEMA,
    ticketId: assertField(ticket.ticketId, 'ticketId'),
    action: P0_RELEASE_ACTION,
    repo: assertField(ticket.repo, 'repo'),
    domainId: assertField(ticket.domainId, 'domainId'),
    pausedOwner,
    targetState: ticket.targetState,
    hotfixMainSha,
    reason: assertField(ticket.reason, 'reason'),
    authorizedBy: assertField(ticket.authorizedBy, 'authorizedBy'),
    expiresAt: ticket.expiresAt,
  };
}

export function canonicalP0ReleaseTicketPayload(ticket) {
  return JSON.stringify(canonicalReleasePayload(ticket));
}

export function signP0ReleaseTicket(payload, privateKeyPem) {
  const canonical = canonicalReleasePayload({ ...payload, schema: payload.schema ?? P0_RELEASE_TICKET_SCHEMA, action: payload.action ?? P0_RELEASE_ACTION }, { forSign: true });
  const message = Buffer.from(JSON.stringify(canonical), 'utf8');
  let signature;
  try {
    signature = crypto.sign(null, message, privateKeyPem).toString('base64');
  } catch {
    throw new LeaseError('INVALID_ARGUMENT', '释放预约票据签名私钥无效');
  }
  return { ...canonical, signature };
}

export function verifyP0ReleaseTicket(ticket, options = {}) {
  try {
    if (!options || typeof options !== 'object') throw invalid();
    for (const forbidden of ['trustedPublicKeyPem', 'trustedP0PublicKeys', 'p0PublicKeys']) {
      if (Object.hasOwn(options, forbidden)) throw invalid('TRUST_ANCHOR_OVERRIDE_FORBIDDEN');
    }
    const { trustPolicy, repo, domainId, nowMs } = options;
    if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket)) throw invalid('INVALID_TICKET');
    const canonical = canonicalReleasePayload(ticket);
    if (typeof ticket.signature !== 'string' || !BASE64_RE.test(ticket.signature)) throw invalid('BAD_SIGNATURE');
    const signature = Buffer.from(ticket.signature, 'base64');
    if (signature.length !== 64) throw invalid('BAD_SIGNATURE');
    const message = Buffer.from(JSON.stringify(canonical), 'utf8');
    verifyProtectedSignature(message, signature, trustPolicy);
    if (canonical.repo !== repo) throw invalid('REPO_MISMATCH');
    if (canonical.domainId !== domainId) throw invalid('DOMAIN_MISMATCH');
    if (!Number.isFinite(nowMs)) throw invalid();
    if (nowMs > canonical.expiresAt) throw invalid('EXPIRED');
    return canonical;
  } catch (error) {
    if (error instanceof LeaseError && error.code === 'P0_AUTH_INVALID') throw error;
    throw invalid();
  }
}
