// Cross-host single-writer lease authority backed by append-only Git refs.
//
// Authority layout:
//   refs/heads/v14-leases/<domainId>  one append-only chain per domain; every tip commit
//                                     tree contains exactly lease.json (canonical JSON).
//   refs/heads/v14-lease-guard        repo-wide serialization rail; every mutation
//                                     atomically fast-forwards this ref together with the
//                                     domain ref, eliminating cross-domain overlap TOCTOU races.
//
// No force push, no ref deletion, no local-disk fallback is ever used. Every state
// transition is a child commit of the observed remote tip published by real `git push`.
import os from 'node:os';
import { LeaseError } from './errors.mjs';
import { verifyP0ReleaseTicket, verifyP0Ticket } from './p0-ticket.mjs';
import {
  getDefaultProtectedPolicy,
  getRepoBinding,
  isProtectedPolicy,
} from './protected-policy.mjs';
import {
  ACTIVE_NORMAL_STATES,
  BUILTIN_MERGE_DOMAIN,
  DEFAULT_CLOCK_SKEW_MS,
  DEFAULT_TTL_MS,
  GUARD_REF,
  LEASE_SCHEMA,
  createFencingToken,
  leaseExpiresAt,
  leaseRef,
  normalizeChangedFiles,
  normalizeClockSkewMs,
  normalizeOwner,
  normalizeRepoId,
  normalizeTtlMs,
  ownersEqual,
  pathsOverlap,
  resolveDomainAndWritePaths,
  tokensEqual,
  unmatchedChangedFiles,
  validateDomainId,
  validateLeaseRecord,
} from './schema.mjs';
import {
  createWorkspace,
  fetchSnapshot,
  publishTransition,
  readTip,
  resolveRemoteRef,
  verifyBoundRepoEvidence,
  verifyRemoteMain,
} from './git-plumbing.mjs';

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const GIT_SHA_RE = /^[0-9a-f]{40}$/i;
const UNTRUSTED_POLICY_KEYS = [
  'registry', 'registryPath', 'trustPolicy', 'protectedPolicy',
  'p0PublicKeys', 'trustedP0PublicKeys', 'trustedPublicKeyPem',
];
// P1-09 P-4: an authority instance is sealed to the transport/policy fixed at construction.
// Call-time overrides of these keys are refused instead of silently re-targeting the authority.
const SEALED_CONSTRUCTION_KEYS = ['repo', 'remoteUrl', 'gitBin', 'workRoot', 'policy'];

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizePolicy(policy) {
  if (policy === undefined || policy === null) policy = {};
  if (!isPlainObject(policy)) throw new LeaseError('INVALID_ARGUMENT', 'policy 必须是对象');
  const ttlMs = normalizeTtlMs(policy.ttlMs);
  const clockSkewMs = normalizeClockSkewMs(policy.clockSkewMs);
  const maxCasAttempts = policy.maxCasAttempts ?? 24;
  if (!Number.isSafeInteger(maxCasAttempts) || maxCasAttempts < 1 || maxCasAttempts > 200) {
    throw new LeaseError('INVALID_ARGUMENT', 'policy.maxCasAttempts 必须是 1..200 的整数');
  }
  return { ttlMs, clockSkewMs, maxCasAttempts };
}

function resolveNowMs(value) {
  if (value === undefined || value === null) return Date.now();
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new LeaseError('INVALID_ARGUMENT', 'nowMs 必须是非负有限毫秒时间戳');
  }
  return value;
}

function normalizeReason(reason, fallback = 'RELEASED') {
  if (reason === undefined || reason === null) return fallback;
  if (typeof reason !== 'string') throw new LeaseError('INVALID_ARGUMENT', 'reason 必须是字符串');
  const trimmed = reason.trim();
  if (!trimmed) return fallback;
  if (trimmed.length > 500 || CONTROL_RE.test(trimmed)) {
    throw new LeaseError('INVALID_ARGUMENT', 'reason 不能包含控制字符且长度不得超过 500');
  }
  return trimmed;
}

function requireToken(token) {
  if (typeof token !== 'string' || !token.trim()) {
    throw new LeaseError('FENCING_TOKEN_STALE', '租约已失效：缺少有效的 fencingToken', { reason: 'TOKEN_MISMATCH' });
  }
  return token;
}

function stale(reason, extra = {}) {
  return new LeaseError('FENCING_TOKEN_STALE', '租约已失效或被接管：fencingToken 不再是权威尖端持有者', {
    reason,
    ...extra,
  });
}

function describeTip(info, policy, nowMs) {
  const record = info.record;
  if (ACTIVE_NORMAL_STATES.includes(record.state)) {
    const expiresAt = leaseExpiresAt(record, {
      commitTimeMs: info.commitTimeMs,
      clockSkewMs: policy.clockSkewMs,
    });
    const expired = nowMs > expiresAt;
    return {
      effectiveState: expired ? 'EXPIRED' : record.state,
      expired,
      expiresAt,
      active: !expired,
      reserved: false,
    };
  }
  if (record.state === 'PAUSED_FOR_P0') {
    const expiresAt = record.p0ExpiresAt ?? null;
    const expired = expiresAt === null ? false : nowMs > expiresAt;
    return {
      effectiveState: 'PAUSED_FOR_P0',
      expired,
      expiresAt,
      active: !expired,
      reserved: true,
    };
  }
  if (record.state === 'P0_COMPLETED') {
    return {
      effectiveState: 'P0_COMPLETED',
      expired: false,
      expiresAt: null,
      active: false,
      reserved: Boolean(record.pausedOwner),
    };
  }
  return {
    effectiveState: 'RELEASED',
    expired: false,
    expiresAt: null,
    active: false,
    reserved: false,
  };
}

function holdsActiveClaim(info, policy, nowMs) {
  const record = info.record;
  if (ACTIVE_NORMAL_STATES.includes(record.state)) {
    return !describeTip(info, policy, nowMs).expired;
  }
  if (record.state === 'PAUSED_FOR_P0') return true; // paused A reservation + active H hotfix window
  if (record.state === 'P0_COMPLETED') return Boolean(record.pausedOwner);
  return false;
}

function ownerSummary(owner, domainId, expiresAt) {
  return {
    hostId: owner.hostId,
    serverId: owner.serverId,
    sessionId: owner.sessionId,
    branch: owner.branch,
    domainId,
    expiresAt: expiresAt ?? null,
  };
}

function describeStatus(info, policy, nowMs) {
  const record = info.record;
  const desc = describeTip(info, policy, nowMs);
  return {
    ref: leaseRef(record.domainId),
    domainId: record.domainId,
    commitSha: info.tipSha,
    record,
    effectiveState: desc.effectiveState,
    active: desc.active,
    expired: desc.expired,
    reserved: desc.reserved,
    expiresAt: desc.expiresAt,
  };
}

function redactStatus(status) {
  const { fencingToken: _capability, ...safeRecord } = status.record;
  return { ...status, record: safeRecord, hasFencingToken: true };
}

function overlappingPatternPairs(requested, held) {
  const overlapping = [];
  for (const desired of requested) {
    for (const existing of held) {
      if (pathsOverlap([desired], [existing]) && !overlapping.includes(desired)) overlapping.push(desired);
    }
  }
  return overlapping;
}

function heldGuidance(record, expiresAt) {
  const o = record.owner;
  return `将新要求转给负责会话：hostId=${o.hostId} serverId=${o.serverId} sessionId=${o.sessionId} branch=${o.branch}（domainId=${record.domainId}，租约有效至 ${new Date(expiresAt).toISOString()}）。不要另行启动第二个开发会话或重复登记同一功能。`;
}

function rejectP0TrustOverrides(options) {
  if (!options || typeof options !== 'object') return;
  for (const key of ['trustedPublicKeyPem', 'trustedP0PublicKeys', 'p0PublicKeys', 'trustPolicy', 'protectedPolicy']) {
    if (Object.hasOwn(options, key)) {
      throw new LeaseError('P0_AUTH_INVALID', 'P0 管理操作不接受调用方传入公钥或替换信任策略', {
        reason: 'TRUST_ANCHOR_OVERRIDE_FORBIDDEN',
      });
    }
  }
}

export class GitCasAuthority {
  constructor(options = {}) {
    if (!isPlainObject(options)) throw new LeaseError('INVALID_ARGUMENT', 'GitCasAuthority 需要配置对象');
    for (const key of UNTRUSTED_POLICY_KEYS) {
      if (Object.hasOwn(options, key) && key !== 'trustPolicy' && key !== 'protectedPolicy') {
        throw new LeaseError('UNTRUSTED_POLICY_OVERRIDE', `受保护策略只能由受信任宿主通过 trustPolicy 注入，不接受构造参数 ${key}`);
      }
    }
    this.repo = normalizeRepoId(options.repo);
    if (typeof options.remoteUrl !== 'string' || !options.remoteUrl.trim()) {
      throw new LeaseError('INVALID_ARGUMENT', 'remoteUrl 必须是非空 Git 远端地址');
    }
    this.remoteUrl = options.remoteUrl;
    this.policy = normalizePolicy(options.policy);
    this.gitBin = options.gitBin || 'git';
    this.workRoot = options.workRoot || os.tmpdir();
    // P1-09 P-1: trusted credential-provider seam only; null means the daemon account's own Git auth.
    if (options.credentialProvider !== undefined && options.credentialProvider !== null && typeof options.credentialProvider !== 'function') {
      throw new LeaseError('INVALID_ARGUMENT', 'credentialProvider 必须是受信任宿主提供的函数或省略');
    }
    this.credentialProvider = options.credentialProvider ?? null;
    const suppliedPolicy = options.trustPolicy ?? options.protectedPolicy;
    if (suppliedPolicy !== undefined) {
      if (!isProtectedPolicy(suppliedPolicy)) {
        throw new LeaseError('PROTECTED_POLICY_REQUIRED', 'trustPolicy 必须由受保护宿主策略 createProtectedPolicy 构造');
      }
      this.trustPolicy = suppliedPolicy;
    } else {
      this.trustPolicy = getDefaultProtectedPolicy();
    }
  }

  _config(options = {}) {
    if (!isPlainObject(options)) throw new LeaseError('INVALID_ARGUMENT', '调用参数必须是对象');
    for (const key of UNTRUSTED_POLICY_KEYS) {
      if (Object.hasOwn(options, key)) {
        throw new LeaseError('UNTRUSTED_POLICY_OVERRIDE', `调用参数不得覆盖受保护信任策略（${key}）`);
      }
    }
    for (const key of SEALED_CONSTRUCTION_KEYS) {
      if (Object.hasOwn(options, key)) {
        throw new LeaseError('UNTRUSTED_POLICY_OVERRIDE', `调用参数不得覆盖构造时密封的租约权威配置（${key}）`);
      }
    }
    const repo = options.repo !== undefined ? normalizeRepoId(options.repo) : this.repo;
    const remoteUrl = options.remoteUrl !== undefined ? options.remoteUrl : this.remoteUrl;
    if (typeof remoteUrl !== 'string' || !remoteUrl.trim()) {
      throw new LeaseError('INVALID_ARGUMENT', 'remoteUrl 必须是非空 Git 远端地址');
    }
    const policy = options.policy !== undefined ? normalizePolicy(options.policy) : this.policy;
    return {
      repo,
      remoteUrl,
      policy,
      gitBin: options.gitBin || this.gitBin,
      workRoot: options.workRoot || this.workRoot,
      trustPolicy: this.trustPolicy,
    };
  }

  async _read(cfg, fn) {
    const ws = await createWorkspace(cfg);
    try {
      return await fn(ws);
    } finally {
      await ws.cleanup();
    }
  }

  async _mutate(cfg, fn) {
    let lastError = null;
    for (let attempt = 1; attempt <= cfg.policy.maxCasAttempts; attempt += 1) {
      try {
        const result = await this._read(cfg, async (ws) => fn(ws, attempt));
        if (result && result.__retry) {
          lastError = null;
        } else {
          return result;
        }
      } catch (error) {
        throw error;
      }
      const cap = Math.min(80, 8 * attempt);
      const delay = 4 + Math.floor(Math.random() * (cap + 1));
      await sleep(delay);
      lastError = new LeaseError('CAS_CONTENTION_EXHAUSTED', '租约权威 CAS 竞争超限，未写入任何锁', {
        attempts: attempt,
      });
    }
    throw lastError ?? new LeaseError('CAS_CONTENTION_EXHAUSTED', '租约权威 CAS 竞争超限，未写入任何锁');
  }

  async acquire(options = {}) {
    const cfg = this._config(options);
    const nowMs = resolveNowMs(options.nowMs);
    const domainId = validateDomainId(options.domainId);
    const policyRegistry = cfg.trustPolicy.domainRegistry;
    const effectiveRegistry = policyRegistry.repo === cfg.repo
      ? policyRegistry
      : { schema: 'v14.domains/1', repo: cfg.repo, defaultWritePaths: ['**'], domains: {} };
    const resolved = resolveDomainAndWritePaths({
      repo: cfg.repo,
      domainId,
      writePaths: options.writePaths,
      registry: effectiveRegistry,
    });
    const owner = normalizeOwner(options.owner);
    const ttlMs = normalizeTtlMs(options.ttlMs ?? cfg.policy.ttlMs);
    return this._mutate(cfg, async (ws) => {
      const snapshot = await fetchSnapshot(ws, cfg.remoteUrl);
      const tip = snapshot.leases.get(domainId) ?? null;
      let prevInfo = null;
      let prev = null;
      if (tip) {
        prevInfo = await readTip(ws, { domainId, tipSha: tip.tipSha, repo: cfg.repo });
        prev = prevInfo.record;
      }
      if (prev) {
        // P0 paused reservation states take precedence over ordinary active-writer logic.
        if (prev.state === 'PAUSED_FOR_P0' || prev.state === 'P0_COMPLETED' || prev.pausedOwner) {
          const paused = prev.pausedOwner ?? prev.owner;
          const pausedSummary = ownerSummary(paused, domainId, prev.p0ExpiresAt ?? null);
          if (ownersEqual(owner, paused)) {
            if (prev.state === 'PAUSED_FOR_P0') {
              throw new LeaseError(
                'LEASE_PAUSED_FOR_P0',
                '域正被 P0 热修暂停：原持有者保留预约但禁止写入，须待热修完成并通过真实 rebase 证明后恢复',
                {
                  pausedOwner: pausedSummary,
                  currentOwner: ownerSummary(prev.owner, domainId, prev.p0ExpiresAt ?? null),
                  guidance: '等待 P0 完成后调用 resumePausedOwner，提交包含热修主干提交的真实 rebasedOnSha。',
                },
              );
            }
            throw new LeaseError(
              'RESUME_PROOF_REQUIRED',
              'P0 热修已完成但预约仍归原持有者：必须通过 resumePausedOwner 提交真实 rebase 证明，不能直接 acquire',
              {
                pausedOwner: pausedSummary,
                hotfixMainSha: prev.hotfixMainSha,
                guidance: '在本地把分支真实 rebase 到包含 hotfixMainSha 的主干后调用 resumePausedOwner。',
              },
            );
          }
          throw new LeaseError(
            'LEASE_RESERVED_FOR_PAUSED',
            '该域被 P0 暂停预约保留：第三方在暂停持有者恢复或预约被显式释放前不可获取',
            {
              pausedOwner: pausedSummary,
              holder: ownerSummary(prev.owner, domainId, prev.p0ExpiresAt ?? null),
              state: prev.state,
              guidance: '等待原负责会话完成 P0 恢复，或由受信任控制端确认其已归档后显式释放预约。',
            },
          );
        }
        if (ACTIVE_NORMAL_STATES.includes(prev.state)) {
          const desc = describeTip(prevInfo, cfg.policy, nowMs);
          if (!desc.expired) {
            if (ownersEqual(owner, prev.owner)) {
              // Capability hand-back only when the caller already presents the exact token.
              const presented = options.fencingToken;
              if (typeof presented === 'string' && tokensEqual(presented, prev.fencingToken)) {
                return {
                  ok: true,
                  record: prev,
                  commitSha: tip.tipSha,
                  reused: true,
                  takeover: false,
                  resolved,
                  expiresAt: desc.expiresAt,
                };
              }
            }
            const holder = {
              ...ownerSummary(prev.owner, domainId, desc.expiresAt),
              state: prev.state,
              purpose: prev.purpose,
              generation: prev.generation,
            };
            throw new LeaseError(
              'LEASE_HELD_BY_ACTIVE_WRITER',
              `域 ${domainId} 正由会话 ${prev.owner.sessionId} 持有活跃租约，拒绝第二个写者`,
              { holder, expiresAt: desc.expiresAt, guidance: heldGuidance(prev, desc.expiresAt) },
            );
          }
          // Expired active normal lease: fall through to atomic takeover.
        } else if (prev.state !== 'RELEASED') {
          throw new LeaseError('AUTHORITY_CORRUPTED', '租约权威尖端处于未知或不可获取状态', { state: prev.state });
        }
      }
      // Reject write-set overlap with every other active/reserved ORDINARY domain in
      // the same repo. §3.5 __merge__ is a separate integration/release channel: it
      // neither blocks nor is blocked by ordinary domain developers.
      const conflicts = [];
      if (!resolved.integrationLock) {
      for (const [otherDomain, otherTip] of snapshot.leases) {
        if (otherDomain === domainId || otherDomain === BUILTIN_MERGE_DOMAIN) continue;
        const otherInfo = await readTip(ws, { domainId: otherDomain, tipSha: otherTip.tipSha, repo: cfg.repo });
        if (!holdsActiveClaim(otherInfo, cfg.policy, nowMs)) continue;
        if (!pathsOverlap(otherInfo.record.writePaths, resolved.writePaths)) continue;
        const other = otherInfo.record;
        const desc = describeTip(otherInfo, cfg.policy, nowMs);
        const holder = {
          ...ownerSummary(other.owner, otherDomain, desc.expiresAt),
          state: other.state,
          purpose: other.purpose,
          generation: other.generation,
        };
        const conflict = {
          domainId: otherDomain,
          holder,
          state: other.state,
          writePaths: [...other.writePaths],
          overlappingWith: overlappingPatternPairs(resolved.writePaths, other.writePaths),
        };
        if (other.pausedOwner) {
          conflict.pausedOwner = ownerSummary(other.pausedOwner, otherDomain, other.p0ExpiresAt ?? null);
        }
        conflicts.push(conflict);
      }
      }
      if (conflicts.length > 0) {
        conflicts.sort((a, b) => (a.domainId < b.domainId ? -1 : a.domainId > b.domainId ? 1 : 0));
        const first = conflicts[0];
        throw new LeaseError(
          'WRITE_PATH_OVERLAP',
          `写集与活跃域 ${first.domainId}（持有会话 ${first.holder.sessionId}）重叠，拒绝并发写；请走负责会话或登记互不相交的域写集`,
          {
            conflictingDomainId: first.domainId,
            holder: first.holder,
            conflicts,
            guidance: `域 ${first.domainId} 由 hostId=${first.holder.hostId} sessionId=${first.holder.sessionId} branch=${first.holder.branch} 持有；重叠路径：${first.overlappingWith.join(', ')}。`,
          },
        );
      }
      const takeover = Boolean(prev && ACTIVE_NORMAL_STATES.includes(prev.state));
      const generation = prev ? prev.generation + 1 : 1;
      const baseRecord = {
        schema: LEASE_SCHEMA,
        repo: cfg.repo,
        domainId,
        writePaths: resolved.writePaths,
        owner,
        state: takeover ? 'EXPIRED_TAKEOVER' : 'ACQUIRED',
        generation,
        fencingToken: createFencingToken(generation),
        acquiredAt: nowMs,
        heartbeatAt: nowMs,
        ttlMs,
        purpose: 'NORMAL',
      };
      if (prev?.consumedP0TicketIds?.length) baseRecord.consumedP0TicketIds = [...prev.consumedP0TicketIds];
      const record = validateLeaseRecord(baseRecord);
      const published = await publishTransition(ws, {
        remoteUrl: cfg.remoteUrl,
        domainId,
        record,
        parentTip: tip ? tip.tipSha : null,
        guardParentTip: snapshot.guardTip,
        nowMs,
      });
      if (!published.created) return { __retry: true };
      return {
        ok: true,
        record,
        commitSha: published.commitSha,
        guardCommitSha: published.guardCommitSha,
        reused: false,
        takeover,
        resolved,
        expiresAt: leaseExpiresAt(record, {
          commitTimeMs: Math.floor(nowMs / 1000) * 1000,
          clockSkewMs: cfg.policy.clockSkewMs,
        }),
      };
    });
  }

  async renew(options = {}) {
    const cfg = this._config(options);
    const nowMs = resolveNowMs(options.nowMs);
    const domainId = validateDomainId(options.domainId);
    const owner = normalizeOwner(options.owner);
    const token = requireToken(options.fencingToken);
    return this._mutate(cfg, async (ws) => {
      const snapshot = await fetchSnapshot(ws, cfg.remoteUrl);
      const tip = snapshot.leases.get(domainId);
      if (!tip) throw stale('LEASE_NOT_FOUND', { domainId });
      const info = await readTip(ws, { domainId, tipSha: tip.tipSha, repo: cfg.repo });
      const record = info.record;
      if (record.state === 'PAUSED_FOR_P0') {
        throw new LeaseError(
          'LEASE_PAUSED_FOR_P0',
          '域处于 PAUSED_FOR_P0：预约仍受保护但禁止写入/续租，等待 P0 完成并恢复',
          {
            pausedOwner: ownerSummary(record.pausedOwner, domainId, record.p0ExpiresAt ?? null),
            currentOwner: ownerSummary(record.owner, domainId, record.p0ExpiresAt ?? null),
            guidance: '原持有者不得写入；热修持有者应在票据有效期内完成 P0，之后原持有者走 resumePausedOwner。',
          },
        );
      }
      if (!ACTIVE_NORMAL_STATES.includes(record.state)) {
        throw stale('STATE_INACTIVE', { domainId, state: record.state });
      }
      if (!tokensEqual(token, record.fencingToken)) {
        throw stale('TOKEN_MISMATCH', { domainId, state: record.state });
      }
      if (!ownersEqual(owner, record.owner)) {
        throw stale('OWNER_MISMATCH', { domainId, state: record.state });
      }
      const expiresAt = leaseExpiresAt(record, {
        commitTimeMs: info.commitTimeMs,
        clockSkewMs: cfg.policy.clockSkewMs,
      });
      if (nowMs > expiresAt) {
        throw stale('LEASE_EXPIRED', { domainId, state: record.state, expiresAt });
      }
      // Logical clock: wall-clock rollback can never move heartbeat/commit time backwards.
      const logicalNow = Math.max(nowMs, record.heartbeatAt, info.commitTimeMs);
      const next = validateLeaseRecord({
        ...record,
        state: 'RENEWED',
        generation: record.generation + 1,
        heartbeatAt: logicalNow,
      });
      const published = await publishTransition(ws, {
        remoteUrl: cfg.remoteUrl,
        domainId,
        record: next,
        parentTip: tip.tipSha,
        guardParentTip: snapshot.guardTip,
        nowMs: logicalNow,
      });
      if (!published.created) return { __retry: true };
      return {
        ok: true,
        record: next,
        commitSha: published.commitSha,
        guardCommitSha: published.guardCommitSha,
        expiresAt: leaseExpiresAt(next, {
          commitTimeMs: Math.floor(logicalNow / 1000) * 1000,
          clockSkewMs: cfg.policy.clockSkewMs,
        }),
      };
    });
  }

  async release(options = {}) {
    const cfg = this._config(options);
    const nowMs = resolveNowMs(options.nowMs);
    const domainId = validateDomainId(options.domainId);
    const owner = normalizeOwner(options.owner);
    const token = requireToken(options.fencingToken);
    const reason = normalizeReason(options.reason, 'RELEASED');
    return this._mutate(cfg, async (ws) => {
      const snapshot = await fetchSnapshot(ws, cfg.remoteUrl);
      const tip = snapshot.leases.get(domainId);
      if (!tip) throw stale('LEASE_NOT_FOUND', { domainId });
      const info = await readTip(ws, { domainId, tipSha: tip.tipSha, repo: cfg.repo });
      const record = info.record;
      if (record.state === 'RELEASED') {
        if (tokensEqual(token, record.fencingToken) && ownersEqual(owner, record.owner)) {
          return {
            ok: true, record, commitSha: tip.tipSha, reused: true, alreadyReleased: true,
          };
        }
        throw stale('STATE_INACTIVE', { domainId, state: record.state });
      }
      if (record.state === 'PAUSED_FOR_P0') {
        throw new LeaseError(
          'LEASE_PAUSED_FOR_P0',
          '域处于 PAUSED_FOR_P0：原持有者预约受保护，热修未完成前不能按普通 release 释放',
          {
            pausedOwner: ownerSummary(record.pausedOwner, domainId, record.p0ExpiresAt ?? null),
            currentOwner: ownerSummary(record.owner, domainId, record.p0ExpiresAt ?? null),
            guidance: '热修持有者调用 completeP0AndResume；原持有者归档后由控制端走显式预约释放。',
          },
        );
      }
      if (!ACTIVE_NORMAL_STATES.includes(record.state)) {
        throw stale('STATE_INACTIVE', { domainId, state: record.state });
      }
      if (!tokensEqual(token, record.fencingToken)) {
        throw stale('TOKEN_MISMATCH', { domainId, state: record.state });
      }
      if (!ownersEqual(owner, record.owner)) {
        throw stale('OWNER_MISMATCH', { domainId, state: record.state });
      }
      const logicalNow = Math.max(nowMs, record.heartbeatAt, info.commitTimeMs);
      const next = validateLeaseRecord({
        ...record,
        state: 'RELEASED',
        generation: record.generation + 1,
        heartbeatAt: logicalNow,
        releaseReason: reason,
      });
      const published = await publishTransition(ws, {
        remoteUrl: cfg.remoteUrl,
        domainId,
        record: next,
        parentTip: tip.tipSha,
        guardParentTip: snapshot.guardTip,
        nowMs: logicalNow,
      });
      if (!published.created) return { __retry: true };
      return {
        ok: true,
        record: next,
        commitSha: published.commitSha,
        guardCommitSha: published.guardCommitSha,
        alreadyReleased: false,
        reused: false,
      };
    });
  }

  async verifyFencing(options = {}) {
    const cfg = this._config(options);
    const nowMs = resolveNowMs(options.nowMs);
    const domainId = validateDomainId(options.domainId);
    const owner = normalizeOwner(options.owner);
    const token = requireToken(options.fencingToken);
    const hasChanged = options.changedFiles !== undefined;
    const changedFiles = hasChanged ? normalizeChangedFiles(options.changedFiles) : undefined;
    return this._read(cfg, async (ws) => {
      const snapshot = await fetchSnapshot(ws, cfg.remoteUrl);
      const tip = snapshot.leases.get(domainId);
      if (!tip) throw stale('LEASE_NOT_FOUND', { domainId });
      const info = await readTip(ws, { domainId, tipSha: tip.tipSha, repo: cfg.repo });
      const record = info.record;
      let expiresAt;
      if (record.state === 'PAUSED_FOR_P0') {
        if (!tokensEqual(token, record.fencingToken)) throw stale('TOKEN_MISMATCH', { domainId, state: record.state });
        if (!ownersEqual(owner, record.owner)) throw stale('OWNER_MISMATCH', { domainId, state: record.state });
        expiresAt = record.p0ExpiresAt;
        if (nowMs > expiresAt) throw stale('P0_TICKET_EXPIRED', { domainId, state: record.state, expiresAt });
      } else if (ACTIVE_NORMAL_STATES.includes(record.state)) {
        if (!tokensEqual(token, record.fencingToken)) throw stale('TOKEN_MISMATCH', { domainId, state: record.state });
        if (!ownersEqual(owner, record.owner)) throw stale('OWNER_MISMATCH', { domainId, state: record.state });
        expiresAt = leaseExpiresAt(record, {
          commitTimeMs: info.commitTimeMs,
          clockSkewMs: cfg.policy.clockSkewMs,
        });
        if (nowMs > expiresAt) throw stale('LEASE_EXPIRED', { domainId, state: record.state, expiresAt });
      } else {
        throw stale('STATE_INACTIVE', { domainId, state: record.state });
      }
      if (hasChanged) {
        const outOfScope = unmatchedChangedFiles(changedFiles, record.writePaths);
        if (outOfScope.length > 0) {
          throw new LeaseError('OUT_OF_SCOPE_WRITE', '变更文件超出该域已声明并登记的写集，拒绝越界写入', {
            domainId,
            outOfScope,
            declaredWritePaths: [...record.writePaths],
            changedFiles,
          });
        }
      }
      return {
        ok: true,
        valid: true,
        record,
        commitSha: tip.tipSha,
        expiresAt,
        domainId,
        ...(hasChanged ? { changedFiles } : {}),
      };
    });
  }

  async preemptP0(options = {}) {
    rejectP0TrustOverrides(options);
    const cfg = this._config(options);
    const nowMs = resolveNowMs(options.nowMs);
    const domainId = validateDomainId(options.domainId);
    const hotfixOwner = normalizeOwner(options.hotfixOwner);
    // Ticket signature/expiry/domain binding is checked against the authority's
    // constructor-fixed protected keys before touching authority state.
    const ticket = verifyP0Ticket(options.p0Ticket, {
      trustPolicy: cfg.trustPolicy,
      repo: cfg.repo,
      domainId,
      nowMs,
    });
    return this._mutate(cfg, async (ws) => {
      const snapshot = await fetchSnapshot(ws, cfg.remoteUrl);
      const tip = snapshot.leases.get(domainId);
      if (!tip) {
        throw new LeaseError('P0_NOT_PREEMPTABLE', '该域当前没有活跃租约可供 P0 抢占', { domainId });
      }
      const info = await readTip(ws, { domainId, tipSha: tip.tipSha, repo: cfg.repo });
      const record = info.record;
      if (record.state === 'PAUSED_FOR_P0' || record.state === 'P0_COMPLETED' || record.pausedOwner) {
        throw new LeaseError('P0_NOT_PREEMPTABLE', '该域已处于 P0 流程或预约中，不能再次抢占', {
          domainId, state: record.state,
        });
      }
      if (!ACTIVE_NORMAL_STATES.includes(record.state)) {
        throw new LeaseError('P0_NOT_PREEMPTABLE', '当前不是活跃普通写者租约，无可抢占租约', {
          domainId, state: record.state,
        });
      }
      const desc = describeTip(info, cfg.policy, nowMs);
      if (desc.expired) {
        throw new LeaseError('P0_NOT_PREEMPTABLE', '当前租约已过期，应直接走过期接管而非 P0 抢占', {
          domainId, state: record.state,
        });
      }
      if (ownersEqual(hotfixOwner, record.owner)) {
        throw new LeaseError('P0_NOT_PREEMPTABLE', 'hotfixOwner 不能与原活跃持有者相同', { domainId });
      }
      if ((record.consumedP0TicketIds ?? []).includes(ticket.ticketId)) {
        throw new LeaseError('P0_AUTH_INVALID', 'P0 票据已消费，不能重放', { reason: 'TICKET_REPLAYED' });
      }
      const generation = record.generation + 1;
      const next = validateLeaseRecord({
        schema: LEASE_SCHEMA,
        repo: cfg.repo,
        domainId,
        writePaths: [...record.writePaths],
        owner: hotfixOwner,
        state: 'PAUSED_FOR_P0',
        generation,
        fencingToken: createFencingToken(generation),
        acquiredAt: nowMs,
        heartbeatAt: nowMs,
        ttlMs: record.ttlMs,
        purpose: 'P0',
        pausedOwner: record.owner,
        p0TicketId: ticket.ticketId,
        p0ExpiresAt: ticket.expiresAt,
        pausedAt: nowMs,
        consumedP0TicketIds: [...(record.consumedP0TicketIds ?? []), ticket.ticketId],
      });
      const published = await publishTransition(ws, {
        remoteUrl: cfg.remoteUrl,
        domainId,
        record: next,
        parentTip: tip.tipSha,
        guardParentTip: snapshot.guardTip,
        nowMs,
      });
      if (!published.created) return { __retry: true };
      return {
        ok: true,
        record: next,
        commitSha: published.commitSha,
        guardCommitSha: published.guardCommitSha,
        pausedOwner: record.owner,
        ticket: {
          ticketId: ticket.ticketId,
          authorizedBy: ticket.authorizedBy,
          expiresAt: ticket.expiresAt,
          reason: ticket.reason,
        },
      };
    });
  }

  async completeP0AndResume(options = {}) {
    const cfg = this._config(options);
    const nowMs = resolveNowMs(options.nowMs);
    const domainId = validateDomainId(options.domainId);
    const hotfixOwner = normalizeOwner(options.hotfixOwner);
    const token = requireToken(options.hotfixFencingToken);
    if (typeof options.newMainSha !== 'string' || !GIT_SHA_RE.test(options.newMainSha.trim())) {
      throw new LeaseError('INVALID_ARGUMENT', 'newMainSha 必须是合法的 40 位 Git 提交 SHA');
    }
    const newMainSha = options.newMainSha.trim().toLowerCase();
    return this._mutate(cfg, async (ws) => {
      const snapshot = await fetchSnapshot(ws, cfg.remoteUrl);
      const tip = snapshot.leases.get(domainId);
      if (!tip) throw stale('LEASE_NOT_FOUND', { domainId });
      const info = await readTip(ws, { domainId, tipSha: tip.tipSha, repo: cfg.repo });
      const record = info.record;
      if (record.state === 'P0_COMPLETED') {
        if (
          tokensEqual(token, record.fencingToken)
          && ownersEqual(hotfixOwner, record.owner)
          && record.hotfixMainSha === newMainSha
        ) {
          return {
            ok: true, record, commitSha: tip.tipSha, reused: true, alreadyCompleted: true,
          };
        }
        throw stale('STATE_INACTIVE', { domainId, state: record.state });
      }
      if (record.state !== 'PAUSED_FOR_P0' || record.purpose !== 'P0' || !record.pausedOwner) {
        throw stale('STATE_INACTIVE', { domainId, state: record.state });
      }
      if (!tokensEqual(token, record.fencingToken)) {
        throw stale('TOKEN_MISMATCH', { domainId, state: record.state });
      }
      if (!ownersEqual(hotfixOwner, record.owner)) {
        throw stale('OWNER_MISMATCH', { domainId, state: record.state });
      }
      if (nowMs > record.p0ExpiresAt) {
        throw new LeaseError('P0_AUTH_INVALID', 'P0 热修票据已过期，不能再以该票据完成 P0', { reason: 'EXPIRED' });
      }
      const logicalNow = Math.max(nowMs, record.heartbeatAt, info.commitTimeMs);
      const next = validateLeaseRecord({
        ...record,
        state: 'P0_COMPLETED',
        generation: record.generation + 1,
        heartbeatAt: logicalNow,
        hotfixMainSha: newMainSha,
        completedAt: logicalNow,
      });
      const published = await publishTransition(ws, {
        remoteUrl: cfg.remoteUrl,
        domainId,
        record: next,
        parentTip: tip.tipSha,
        guardParentTip: snapshot.guardTip,
        nowMs: logicalNow,
      });
      if (!published.created) return { __retry: true };
      return {
        ok: true,
        record: next,
        commitSha: published.commitSha,
        guardCommitSha: published.guardCommitSha,
        hotfixMainSha: newMainSha,
        pausedOwner: next.pausedOwner,
      };
    });
  }

  async resumePausedOwner(options = {}) {
    const cfg = this._config(options);
    const nowMs = resolveNowMs(options.nowMs);
    const domainId = validateDomainId(options.domainId);
    const owner = normalizeOwner(options.owner);
    const rawRebasedOn = options.rebasedOnSha;
    const rawNewBase = options.newBaseSha;
    const invalidProof = (reason, message = '恢复被拒绝：rebase 证据不满足受保护主干/分支绑定') => new LeaseError(
      'REBASE_PROOF_INVALID',
      message,
      { reason },
    );
    if (typeof rawRebasedOn !== 'string' || !GIT_SHA_RE.test(rawRebasedOn.trim())) {
      throw invalidProof('INVALID_SHA', '恢复被拒绝：rebasedOnSha 必须是真实的 40 位当前主干提交 SHA');
    }
    if (typeof rawNewBase !== 'string' || !GIT_SHA_RE.test(rawNewBase.trim())) {
      throw invalidProof('INVALID_SHA', '恢复被拒绝：newBaseSha 必须是 A 变基后分支尖端的真实 40 位提交 SHA');
    }
    const rebasedOnSha = rawRebasedOn.trim().toLowerCase();
    const newBaseSha = rawNewBase.trim().toLowerCase();
    const binding = getRepoBinding(cfg.trustPolicy, cfg.repo);
    return this._mutate(cfg, async (ws) => {
      const snapshot = await fetchSnapshot(ws, cfg.remoteUrl);
      const tip = snapshot.leases.get(domainId);
      if (!tip) throw new LeaseError('NO_PAUSED_RESERVATION', '当前域没有等待恢复的预约', { domainId, state: null });
      const info = await readTip(ws, { domainId, tipSha: tip.tipSha, repo: cfg.repo });
      const record = info.record;
      if (record.state === 'PAUSED_FOR_P0') {
        throw new LeaseError('P0_ALREADY_ACTIVE', 'P0 热修尚未完成，原持有者不能提前恢复写入', {
          domainId, state: record.state,
        });
      }
      if (record.state !== 'P0_COMPLETED' || !record.pausedOwner || !record.hotfixMainSha) {
        throw new LeaseError('NO_PAUSED_RESERVATION', '当前域没有等待恢复的 pausedOwner 预约', {
          domainId, state: record.state,
        });
      }
      if (!ownersEqual(owner, record.pausedOwner)) {
        throw new LeaseError('PAUSED_OWNER_MISMATCH', '只有原 pausedOwner 本人可以恢复该预约', {
          domainId, state: record.state,
        });
      }
      if (!binding) throw invalidProof('REPO_NOT_BOUND');
      // rebasedOnSha must equal the CURRENT protected main read live from the authority remote.
      const currentMainSha = await resolveRemoteRef({
        gitBin: cfg.gitBin, remoteUrl: cfg.remoteUrl, ref: binding.mainRef,
      });
      if (!currentMainSha) throw invalidProof('MAIN_REF_MISSING');
      if (rebasedOnSha !== currentMainSha) throw invalidProof('MAIN_NOT_CURRENT');
      // Current main must really contain H, verified in the authority's fetched object store.
      const mainCheck = await verifyRemoteMain({
        ws,
        remoteUrl: cfg.remoteUrl,
        mainRef: binding.mainRef,
        currentMainSha,
        hotfixMainSha: record.hotfixMainSha,
      });
      if (!mainCheck.ok) throw invalidProof(mainCheck.reason);
      // Bind to the protected local repo dir/origin/branch; verify real ancestry in that repo.
      const evidence = await verifyBoundRepoEvidence({
        gitBin: cfg.gitBin,
        binding,
        requestedRepoDir: options.gitRepoDir,
        ownerBranch: record.pausedOwner.branch,
        rebasedOnSha,
        newBaseSha,
        hotfixMainSha: record.hotfixMainSha,
      });
      if (!evidence.ok) throw invalidProof(evidence.reason);
      if (evidence.branchTip !== newBaseSha) throw invalidProof('BRANCH_TIP_MISMATCH');
      const logicalNow = Math.max(nowMs, record.heartbeatAt, info.commitTimeMs);
      const generation = record.generation + 1;
      const baseRecord = {
        schema: LEASE_SCHEMA,
        repo: cfg.repo,
        domainId,
        writePaths: [...record.writePaths],
        owner: record.pausedOwner,
        state: 'ACQUIRED',
        generation,
        fencingToken: createFencingToken(generation),
        acquiredAt: logicalNow,
        heartbeatAt: logicalNow,
        ttlMs: record.ttlMs,
        purpose: 'NORMAL',
        hotfixMainSha: record.hotfixMainSha,
        rebasedOnSha,
        rebasedBranchSha: newBaseSha,
        resumedAt: logicalNow,
      };
      if (record.consumedP0TicketIds?.length) baseRecord.consumedP0TicketIds = [...record.consumedP0TicketIds];
      const next = validateLeaseRecord(baseRecord);
      const published = await publishTransition(ws, {
        remoteUrl: cfg.remoteUrl,
        domainId,
        record: next,
        parentTip: tip.tipSha,
        guardParentTip: snapshot.guardTip,
        nowMs: logicalNow,
      });
      if (!published.created) return { __retry: true };
      return {
        ok: true,
        record: next,
        commitSha: published.commitSha,
        guardCommitSha: published.guardCommitSha,
        hotfixMainSha: record.hotfixMainSha,
        rebasedOnSha,
        rebasedBranchSha: newBaseSha,
        expiresAt: leaseExpiresAt(next, {
          commitTimeMs: Math.floor(logicalNow / 1000) * 1000,
          clockSkewMs: cfg.policy.clockSkewMs,
        }),
      };
    });
  }

  async abandonPausedOwner(options = {}) {
    rejectP0TrustOverrides(options);
    const cfg = this._config(options);
    const nowMs = resolveNowMs(options.nowMs);
    const domainId = validateDomainId(options.domainId);
    // Self-asserted actor/confirm flags are never authorization: a release ticket
    // signed by an anchor in the constructor-fixed protected policy is mandatory.
    const ticket = verifyP0ReleaseTicket(options.releaseTicket, {
      trustPolicy: cfg.trustPolicy,
      repo: cfg.repo,
      domainId,
      nowMs,
    });
    if (options.confirmOwnerInactive !== true) {
      throw new LeaseError('CONFIRMATION_REQUIRED', '必须显式确认 pausedOwner 已归档或崩溃（confirmOwnerInactive: true）才能释放预约');
    }
    const releaseReason = `PAUSED_OWNER_ABANDONED[${ticket.ticketId}]: ${ticket.reason}`;
    return this._mutate(cfg, async (ws) => {
      const snapshot = await fetchSnapshot(ws, cfg.remoteUrl);
      const tip = snapshot.leases.get(domainId);
      if (!tip) throw new LeaseError('NO_PAUSED_RESERVATION', '当前域没有等待释放的预约', { domainId, state: null });
      const info = await readTip(ws, { domainId, tipSha: tip.tipSha, repo: cfg.repo });
      const record = info.record;
      if (record.state === 'RELEASED') {
        if (record.purpose === 'P0' && typeof record.releaseReason === 'string'
          && record.releaseReason.startsWith(`PAUSED_OWNER_ABANDONED[${ticket.ticketId}]:`)) {
          return {
            ok: true, record, commitSha: tip.tipSha, reused: true, alreadyReleased: true,
            authorizedBy: ticket.authorizedBy, ticketId: ticket.ticketId,
          };
        }
        throw new LeaseError('NO_PAUSED_RESERVATION', '当前域没有等待释放的预约', { domainId, state: record.state });
      }
      if (!record.pausedOwner) {
        throw new LeaseError('NO_PAUSED_RESERVATION', '当前域没有等待释放的 pausedOwner 预约', {
          domainId, state: record.state,
        });
      }
      if (record.state === 'PAUSED_FOR_P0') {
        if (!(nowMs > record.p0ExpiresAt)) {
          throw new LeaseError('P0_ALREADY_ACTIVE', 'P0 热修仍在票据有效期内，不能释放其预约', {
            domainId, state: record.state, p0ExpiresAt: record.p0ExpiresAt,
          });
        }
      } else if (record.state !== 'P0_COMPLETED') {
        throw new LeaseError('NO_PAUSED_RESERVATION', '当前域没有可释放的暂停预约', { domainId, state: record.state });
      }
      if (!ownersEqual(ticket.pausedOwner, record.pausedOwner)) {
        throw new LeaseError('P0_AUTH_INVALID', '释放预约票据绑定的 pausedOwner 与当前预约不一致', { reason: 'OWNER_MISMATCH' });
      }
      if (ticket.targetState !== record.state) {
        throw new LeaseError('P0_AUTH_INVALID', '释放预约票据绑定的生命周期状态与当前权威尖端不一致', { reason: 'STATE_MISMATCH' });
      }
      if (ticket.hotfixMainSha !== (record.hotfixMainSha ?? null)) {
        throw new LeaseError('P0_AUTH_INVALID', '释放预约票据绑定的 hotfixMainSha 与当前记录不一致', { reason: 'HOTFIX_MISMATCH' });
      }
      if ((record.consumedP0TicketIds ?? []).includes(ticket.ticketId)) {
        throw new LeaseError('P0_AUTH_INVALID', '释放预约票据已消费，不能重放', { reason: 'TICKET_REPLAYED' });
      }
      const logicalNow = Math.max(nowMs, record.heartbeatAt, info.commitTimeMs);
      const { pausedOwner: _dropPausedOwner, ...withoutPaused } = record;
      const next = validateLeaseRecord({
        ...withoutPaused,
        state: 'RELEASED',
        generation: record.generation + 1,
        heartbeatAt: logicalNow,
        releaseReason,
        consumedP0TicketIds: [...(record.consumedP0TicketIds ?? []), ticket.ticketId],
      });
      const published = await publishTransition(ws, {
        remoteUrl: cfg.remoteUrl,
        domainId,
        record: next,
        parentTip: tip.tipSha,
        guardParentTip: snapshot.guardTip,
        nowMs: logicalNow,
      });
      if (!published.created) return { __retry: true };
      return {
        ok: true,
        record: next,
        commitSha: published.commitSha,
        guardCommitSha: published.guardCommitSha,
        alreadyReleased: false,
        reused: false,
        authorizedBy: ticket.authorizedBy,
        ticketId: ticket.ticketId,
        hotfixMainSha: record.hotfixMainSha,
      };
    });
  }

  /** Alias with clearer administrative naming; identical to abandonPausedOwner. */
  async releasePausedReservation(options = {}) {
    return this.abandonPausedOwner(options);
  }

  async getStatus(options = {}) {
    const cfg = this._config(options);
    const nowMs = resolveNowMs(options.nowMs);
    const domainId = validateDomainId(options.domainId);
    return this._read(cfg, async (ws) => {
      const snapshot = await fetchSnapshot(ws, cfg.remoteUrl);
      const tip = snapshot.leases.get(domainId);
      if (!tip) return null;
      const info = await readTip(ws, { domainId, tipSha: tip.tipSha, repo: cfg.repo });
      return redactStatus(describeStatus(info, cfg.policy, nowMs));
    });
  }

  async listLeases(options = {}) {
    const cfg = this._config(options);
    const nowMs = resolveNowMs(options.nowMs);
    const includeCapabilities = options.includeCapabilities === true;
    return this._read(cfg, async (ws) => {
      const snapshot = await fetchSnapshot(ws, cfg.remoteUrl);
      const domains = [...snapshot.leases.keys()].sort();
      const statuses = [];
      for (const domainId of domains) {
        const tip = snapshot.leases.get(domainId);
        const info = await readTip(ws, { domainId, tipSha: tip.tipSha, repo: cfg.repo });
        const status = describeStatus(info, cfg.policy, nowMs);
        statuses.push(includeCapabilities ? status : redactStatus(status));
      }
      return statuses;
    });
  }
}

async function bound(options, method) {
  const authority = new GitCasAuthority(options);
  const callOptions = { ...options };
  delete callOptions.trustPolicy;
  delete callOptions.protectedPolicy;
  for (const key of SEALED_CONSTRUCTION_KEYS) delete callOptions[key];
  delete callOptions.credentialProvider;
  return authority[method](callOptions);
}

async function boundP0(options, method) {
  if (!options || !(options.authority instanceof GitCasAuthority)) {
    throw new LeaseError('P0_AUTH_INVALID', 'P0 管理操作必须经受保护策略构造的 authority 实例调用', {
      reason: 'PROTECTED_AUTHORITY_REQUIRED',
    });
  }
  return options.authority[method](options);
}

export const acquire = (options) => bound(options, 'acquire');
export const renew = (options) => bound(options, 'renew');
export const release = (options) => bound(options, 'release');
export const verifyFencing = (options) => bound(options, 'verifyFencing');
export const preemptP0 = (options) => boundP0(options, 'preemptP0');
export const completeP0AndResume = (options) => bound(options, 'completeP0AndResume');
export const resumePausedOwner = (options) => boundP0(options, 'resumePausedOwner');
export const abandonPausedOwner = (options) => boundP0(options, 'abandonPausedOwner');
export const releasePausedReservation = (options) => boundP0(options, 'releasePausedReservation');
export const getStatus = (options) => bound(options, 'getStatus');
export const listLeases = (options) => bound(options, 'listLeases');
