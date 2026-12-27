// P1-08 schema: identifiers, write-path sets, pilot domain registry, lease records,
// fencing tokens and liveness math. Pure, deterministic, zero dependencies.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { LeaseError } from './errors.mjs';
import { concretePathMatches, patternsOverlap, unmatchedConcretePaths } from './glob.mjs';

export const LEASE_SCHEMA = 'v14.lease/1';
export const DOMAIN_REGISTRY_SCHEMA = 'v14.domains/1';
export const BUILTIN_MERGE_DOMAIN = '__merge__';
export const DEFAULT_TTL_MS = 180_000;
export const DEFAULT_CLOCK_SKEW_MS = 30_000;
export const LEASE_REF_PREFIX = 'refs/heads/v14-leases/';
export const GUARD_REF = 'refs/heads/v14-lease-guard';
export const FENCING_TOKEN_RE = /^v14f\.\d{16}\.[0-9a-f]{32}$/;
export const GIT_SHA1_RE = /^[0-9a-f]{40}$/;

export const LEASE_STATES = Object.freeze([
  'ACQUIRED',
  'RENEWED',
  'PAUSED_FOR_P0',
  'RELEASED',
  'EXPIRED_TAKEOVER',
  'P0_COMPLETED',
]);
export const ACTIVE_NORMAL_STATES = Object.freeze(['ACQUIRED', 'RENEWED', 'EXPIRED_TAKEOVER']);
export const TERMINAL_INACTIVE_STATES = Object.freeze(['RELEASED']);
export const PURPOSE_VALUES = Object.freeze(['NORMAL', 'P0']);

const DOMAIN_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const OWNER_KEYS = ['hostId', 'serverId', 'sessionId', 'branch'];
const RECORD_KEYS = [
  'schema', 'repo', 'domainId', 'writePaths', 'owner', 'state', 'generation', 'fencingToken',
  'acquiredAt', 'heartbeatAt', 'ttlMs', 'purpose',
  'pausedOwner', 'releaseReason', 'p0TicketId', 'p0ExpiresAt', 'pausedAt',
  'hotfixMainSha', 'completedAt', 'rebasedOnSha', 'rebasedBranchSha', 'resumedAt', 'consumedP0TicketIds',
];
const OPTIONAL_ORDER = [
  'pausedOwner', 'releaseReason', 'p0TicketId', 'p0ExpiresAt', 'pausedAt',
  'hotfixMainSha', 'completedAt', 'rebasedOnSha', 'rebasedBranchSha', 'resumedAt', 'consumedP0TicketIds',
];

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function validateDomainId(domainId) {
  if (typeof domainId !== 'string') {
    throw new LeaseError('INVALID_DOMAIN_ID', 'domainId 必须是字符串');
  }
  if (domainId === BUILTIN_MERGE_DOMAIN) return domainId;
  if (!DOMAIN_ID_RE.test(domainId)) {
    throw new LeaseError('INVALID_DOMAIN_ID', 'domainId 只允许 /^[a-z0-9][a-z0-9-]*$/（内置集成锁例外为 __merge__）');
  }
  return domainId;
}

export function leaseRef(domainId) {
  return `${LEASE_REF_PREFIX}${validateDomainId(domainId)}`;
}

export function normalizeRepoId(repo) {
  if (typeof repo !== 'string') throw new LeaseError('INVALID_REPO', 'repo 必须是字符串');
  const normalized = repo.trim();
  if (!normalized || CONTROL_RE.test(normalized)) {
    throw new LeaseError('INVALID_REPO', 'repo 不能为空且不能包含控制字符');
  }
  return normalized;
}

function normalizeRepoRelative(input, code, { allowGlob = true } = {}) {
  if (typeof input !== 'string') {
    throw new LeaseError(code, '路径必须是字符串');
  }
  let value = input.trim();
  if (!value) throw new LeaseError(code, '路径不能为空串');
  if (CONTROL_RE.test(value)) throw new LeaseError(code, '路径不能包含控制字符');
  value = value.replace(/\\/g, '/');
  if (value.startsWith('/')) throw new LeaseError(code, '只允许仓库相对路径，禁止绝对路径');
  if (/^[a-zA-Z]:/.test(value)) throw new LeaseError(code, '只允许仓库相对路径，禁止盘符路径');
  const parts = value.split('/');
  const out = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') throw new LeaseError(code, '路径不允许包含 .. 穿越段');
    if (!allowGlob && part.includes('*')) {
      throw new LeaseError(code, 'changedFiles 必须是具体文件路径，不能包含通配符');
    }
    out.push(part);
  }
  if (out.length === 0) throw new LeaseError(code, '路径规范化后为空');
  return out.join('/');
}

export function normalizeWritePath(input) {
  return normalizeRepoRelative(input, 'INVALID_WRITE_PATHS', { allowGlob: true });
}

export function normalizeWritePaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new LeaseError('INVALID_WRITE_PATHS', 'writePaths 必须是非空字符串数组');
  }
  const normalized = [];
  for (let i = 0; i < paths.length; i += 1) {
    try {
      normalized.push(normalizeWritePath(paths[i]));
    } catch (error) {
      if (error instanceof LeaseError) {
        throw new LeaseError('INVALID_WRITE_PATHS', `writePaths[${i}] 非法：${error.message}`, { index: i });
      }
      throw error;
    }
  }
  return [...new Set(normalized)].sort();
}

export function normalizeChangedFiles(files) {
  if (!Array.isArray(files)) {
    throw new LeaseError('INVALID_CHANGED_FILES', 'changedFiles 必须是字符串数组');
  }
  const normalized = [];
  for (let i = 0; i < files.length; i += 1) {
    try {
      normalized.push(normalizeRepoRelative(files[i], 'INVALID_CHANGED_FILES', { allowGlob: false }));
    } catch (error) {
      if (error instanceof LeaseError && error.code !== 'INVALID_CHANGED_FILES') {
        throw new LeaseError('INVALID_CHANGED_FILES', `changedFiles[${i}] 非法：${error.message}`, { index: i });
      }
      if (error instanceof LeaseError) {
        throw new LeaseError('INVALID_CHANGED_FILES', `changedFiles[${i}] 非法：${error.message}`, { index: i });
      }
      throw error;
    }
  }
  return [...new Set(normalized)];
}

export function normalizeOwner(owner) {
  if (!isPlainObject(owner)) throw new LeaseError('INVALID_OWNER', 'owner 必须是包含 hostId/serverId/sessionId/branch 的对象');
  const out = {};
  for (const key of OWNER_KEYS) {
    const value = owner[key];
    if (typeof value !== 'string' || !value.trim() || CONTROL_RE.test(value)) {
      throw new LeaseError('INVALID_OWNER', `owner.${key} 必须是非空且不含控制字符的字符串`, { field: key });
    }
    out[key] = value.trim();
  }
  return out;
}

export function ownersEqual(a, b) {
  if (!a || !b) return false;
  return OWNER_KEYS.every((key) => a[key] === b[key]);
}

export function normalizeTtlMs(ttlMs) {
  if (ttlMs === undefined || ttlMs === null) return DEFAULT_TTL_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new LeaseError('INVALID_TTL', 'ttlMs 必须是正整数毫秒');
  }
  return ttlMs;
}

export function normalizeClockSkewMs(clockSkewMs) {
  if (clockSkewMs === undefined || clockSkewMs === null) return DEFAULT_CLOCK_SKEW_MS;
  if (!Number.isSafeInteger(clockSkewMs) || clockSkewMs < 0) {
    throw new LeaseError('INVALID_ARGUMENT', 'clockSkewMs 必须是非负整数毫秒');
  }
  return clockSkewMs;
}

/** Does any pattern in A share at least one concrete file path with any pattern in B? */
export function pathsOverlap(pathsA, pathsB) {
  if (!Array.isArray(pathsA) || !Array.isArray(pathsB)) {
    throw new LeaseError('INVALID_WRITE_PATHS', 'pathsOverlap 需要两个路径模式数组');
  }
  if (pathsA.length === 0 || pathsB.length === 0) return false;
  const a = [...new Set(pathsA.map(normalizeWritePath))];
  const b = [...new Set(pathsB.map(normalizeWritePath))];
  return patternsOverlap(a, b);
}

/** Does the concrete changed file fall inside at least one declared write pattern? */
export function pathCoveredByPatterns(filePath, patterns) {
  if (!Array.isArray(patterns)) throw new LeaseError('INVALID_WRITE_PATHS', 'patterns 必须是数组');
  if (patterns.length === 0) return false;
  const concrete = normalizeChangedFiles([filePath])[0];
  const normalizedPatterns = [...new Set(patterns.map(normalizeWritePath))];
  return concretePathMatches(concrete, normalizedPatterns);
}

/** Concrete paths not covered by any pattern, in stable input order. */
export function unmatchedChangedFiles(changedFiles, patterns) {
  const concrete = normalizeChangedFiles(changedFiles);
  const normalizedPatterns = [...new Set(patterns.map(normalizeWritePath))];
  return unmatchedConcretePaths(concrete, normalizedPatterns);
}

export function validateDomainRegistry(input) {
  if (!isPlainObject(input)) throw new LeaseError('DOMAIN_REGISTRY_INVALID', '域注册表必须是 JSON 对象');
  if (input.schema !== DOMAIN_REGISTRY_SCHEMA) {
    throw new LeaseError('DOMAIN_REGISTRY_INVALID', `域注册表 schema 必须为 ${DOMAIN_REGISTRY_SCHEMA}`);
  }
  let repo;
  try {
    repo = normalizeRepoId(input.repo);
  } catch {
    throw new LeaseError('DOMAIN_REGISTRY_INVALID', '域注册表 repo 非法');
  }
  if (!isPlainObject(input.domains)) {
    if (!Array.isArray(input.domains)) {
      throw new LeaseError('DOMAIN_REGISTRY_INVALID', '域注册表 domains 必须是条目数组（或旧式映射）');
    }
  }
  let defaultWritePaths;
  try {
    defaultWritePaths = normalizeWritePaths(input.defaultWritePaths ?? ['**']);
  } catch {
    throw new LeaseError('DOMAIN_REGISTRY_INVALID', '域注册表 defaultWritePaths 非法');
  }
  const domains = {};
  const entries = Array.isArray(input.domains)
    ? input.domains.map((entry) => {
      if (!isPlainObject(entry)) throw new LeaseError('DOMAIN_REGISTRY_INVALID', '域注册条目必须是对象');
      const domainId = entry.id;
      try {
        validateDomainId(domainId);
      } catch {
        throw new LeaseError('DOMAIN_REGISTRY_INVALID', `域注册条目包含非法 id：${String(domainId)}`);
      }
      if (entry.repo !== undefined) {
        let entryRepo;
        try {
          entryRepo = normalizeRepoId(entry.repo);
        } catch {
          throw new LeaseError('DOMAIN_REGISTRY_INVALID', `域 ${domainId} 的 repo 非法`);
        }
        if (entryRepo !== repo) throw new LeaseError('DOMAIN_REGISTRY_INVALID', `域 ${domainId} 的 repo 与注册表不一致`);
      }
      return [domainId, entry];
    })
    : Object.entries(input.domains);
  for (const [domainId, entry] of entries) {
    if (Object.hasOwn(domains, domainId)) throw new LeaseError('DOMAIN_REGISTRY_INVALID', `域注册表包含重复域：${domainId}`);
    try {
      validateDomainId(domainId);
    } catch {
      throw new LeaseError('DOMAIN_REGISTRY_INVALID', `域注册表包含非法 domainId：${domainId}`);
    }
    const rawPaths = isPlainObject(entry) ? (entry.paths ?? entry.writePaths) : undefined;
    if (!isPlainObject(entry) || !Array.isArray(rawPaths) || rawPaths.length === 0) {
      throw new LeaseError('DOMAIN_REGISTRY_INVALID', `域 ${domainId} 必须声明非空 paths 数组`);
    }
    let writePaths;
    try {
      writePaths = normalizeWritePaths(rawPaths);
    } catch (error) {
      throw new LeaseError('DOMAIN_REGISTRY_INVALID', `域 ${domainId} 的 paths 非法：${error.message}`);
    }
    const normalizedEntry = { id: domainId, repo, writePaths };
    if (entry.aliases !== undefined) {
      if (!Array.isArray(entry.aliases) || entry.aliases.some((a) => typeof a !== 'string' || !a.trim() || CONTROL_RE.test(a))) {
        throw new LeaseError('DOMAIN_REGISTRY_INVALID', `域 ${domainId} 的 aliases 非法`);
      }
      normalizedEntry.aliases = entry.aliases.map((a) => a.trim());
    }
    if (entry.ownerDoc !== undefined) {
      if (typeof entry.ownerDoc !== 'string' || !entry.ownerDoc.trim() || CONTROL_RE.test(entry.ownerDoc)) {
        throw new LeaseError('DOMAIN_REGISTRY_INVALID', `域 ${domainId} 的 ownerDoc 非法`);
      }
      normalizedEntry.ownerDoc = entry.ownerDoc.trim();
    }
    for (const meta of ['title', 'description']) {
      if (typeof entry[meta] === 'string' && entry[meta].trim()) normalizedEntry[meta] = entry[meta].trim();
    }
    domains[domainId] = normalizedEntry;
  }
  const out = { schema: DOMAIN_REGISTRY_SCHEMA, repo, defaultWritePaths, domains };
  for (const meta of ['description']) {
    if (typeof input[meta] === 'string' && input[meta].trim()) out[meta] = input[meta].trim();
  }
  return out;
}

/** Synchronous loader; all failures are sanitized as DOMAIN_REGISTRY_INVALID (no file path leak). */
export function loadDomainRegistry(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new LeaseError('DOMAIN_REGISTRY_INVALID', '域注册表文件路径非法');
  }
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    throw new LeaseError('DOMAIN_REGISTRY_INVALID', '域注册表文件不可读或不存在');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new LeaseError('DOMAIN_REGISTRY_INVALID', '域注册表不是合法 JSON');
  }
  return validateDomainRegistry(parsed);
}

/**
 * Resolve the authoritative write set for a (repo, domainId) request.
 * Registered domains cannot be narrowed/overridden by caller claims.
 * Unregistered domains conservatively collapse to whole-repo ["**"] whenever a
 * registry is in force. Without a registry, explicit validated writePaths are
 * accepted for ad-hoc/unit callers; omission is still conservative ["**"].
 */
export function resolveDomainAndWritePaths(options = {}) {
  if (!isPlainObject(options)) throw new LeaseError('INVALID_ARGUMENT', 'resolveDomainAndWritePaths 需要对象参数');
  const repo = normalizeRepoId(options.repo);
  if (options.domainId === undefined || options.domainId === null || options.domainId === '') {
    throw new LeaseError('DOMAIN_ID_REQUIRED', '必须提供 domainId 才能解析写集与租约引用');
  }
  const domainId = validateDomainId(options.domainId);
  // §3.5: __merge__ is a short-lived integration/release lock outside ordinary
  // domain write sets. It never carries an ordinary write set and never blocks
  // (or is blocked by) ordinary domain developers.
  if (domainId === BUILTIN_MERGE_DOMAIN) {
    return {
      repo,
      domainId,
      writePaths: [],
      registered: false,
      conservative: false,
      integrationLock: true,
      integration: true,
      source: 'builtin-integration-lock',
      ignoredCallerWritePaths: options.writePaths !== undefined,
    };
  }
  let registry = options.registry;
  if (registry === undefined && typeof options.registryPath === 'string') {
    registry = loadDomainRegistry(options.registryPath);
  } else if (typeof registry === 'string') {
    registry = loadDomainRegistry(registry);
  }
  if (registry !== undefined && registry !== null) {
    registry = validateDomainRegistry(registry);
    if (registry.repo !== repo) {
      throw new LeaseError('DOMAIN_REPO_MISMATCH', '域注册表所属 repo 与请求 repo 不一致', {
        registryRepo: registry.repo, repo,
      });
    }
    const entry = registry.domains[domainId];
    if (entry) {
      if (options.writePaths !== undefined) {
        const supplied = normalizeWritePaths(options.writePaths);
        const registered = entry.writePaths;
        const same = supplied.length === registered.length && supplied.every((p, i) => p === registered[i]);
        if (!same) {
          throw new LeaseError('DOMAIN_WRITE_SET_MISMATCH', '已登记域必须使用注册表登记的完整 writePaths，不得少报或改写', {
            domainId, registeredWritePaths: [...registered], suppliedWritePaths: supplied,
          });
        }
      }
      return {
        repo, domainId, writePaths: [...entry.writePaths], registered: true, conservative: false, source: 'registry',
      };
    }
    // Caller claims are ignored for unregistered domains, but malformed paths are still rejected at the boundary.
    if (options.writePaths !== undefined) normalizeWritePaths(options.writePaths);
    return {
      repo,
      domainId,
      writePaths: [...registry.defaultWritePaths ?? ['**']],
      registered: false,
      conservative: true,
      source: 'default-unregistered',
      ignoredCallerWritePaths: options.writePaths !== undefined,
    };
  }
  if (options.writePaths !== undefined) {
    const writePaths = normalizeWritePaths(options.writePaths);
    return {
      repo, domainId, writePaths, registered: false, conservative: false, source: 'explicit',
    };
  }
  return {
    repo, domainId, writePaths: ['**'], registered: false, conservative: true, source: 'default-conservative',
  };
}

/**
 * Validate a lease record and rebuild it in canonical key order.
 * Any unknown field or type/shape drift fails closed.
 */
export function validateLeaseRecord(input, expected = {}) {
  if (!isPlainObject(input)) throw new LeaseError('INVALID_LEASE_RECORD', '租约记录必须是对象');
  for (const key of Object.keys(input)) {
    if (!RECORD_KEYS.includes(key)) throw new LeaseError('INVALID_LEASE_RECORD', `租约记录包含未知字段：${key}`);
  }
  if (input.schema !== LEASE_SCHEMA) throw new LeaseError('INVALID_LEASE_RECORD', '租约记录 schema 非法');
  const repo = normalizeRepoId(input.repo);
  if (repo !== input.repo) throw new LeaseError('INVALID_LEASE_RECORD', 'repo 未规范化');
  if (expected.repo !== undefined && repo !== expected.repo) {
    throw new LeaseError('INVALID_LEASE_RECORD', '租约记录 repo 与请求不一致');
  }
  const domainId = validateDomainId(input.domainId);
  if (domainId !== input.domainId) throw new LeaseError('INVALID_LEASE_RECORD', 'domainId 未规范化');
  if (expected.domainId !== undefined && domainId !== expected.domainId) {
    throw new LeaseError('INVALID_LEASE_RECORD', '租约记录 domainId 与引用不一致');
  }
  let writePaths;
  const integrationLock = domainId === BUILTIN_MERGE_DOMAIN;
  if (integrationLock && Array.isArray(input.writePaths) && input.writePaths.length === 0) {
    writePaths = [];
  } else {
    try {
      writePaths = normalizeWritePaths(input.writePaths);
    } catch {
      throw new LeaseError('INVALID_LEASE_RECORD', 'writePaths 非法');
    }
    if (integrationLock) {
      throw new LeaseError('INVALID_LEASE_RECORD', '__merge__ 集成锁不得携带普通域写集');
    }
    if (JSON.stringify(writePaths) !== JSON.stringify(input.writePaths)) {
      throw new LeaseError('INVALID_LEASE_RECORD', 'writePaths 不是规范化的排序去重 POSIX 形式');
    }
  }
  const owner = normalizeOwner(input.owner);
  if (!ownersEqual(owner, input.owner)) throw new LeaseError('INVALID_LEASE_RECORD', 'owner 未规范化');
  if (!LEASE_STATES.includes(input.state)) throw new LeaseError('INVALID_LEASE_RECORD', '租约 state 非法');
  if (!Number.isSafeInteger(input.generation) || input.generation < 1) {
    throw new LeaseError('INVALID_LEASE_RECORD', 'generation 必须是正安全整数');
  }
  if (typeof input.fencingToken !== 'string' || !FENCING_TOKEN_RE.test(input.fencingToken)) {
    throw new LeaseError('INVALID_LEASE_RECORD', 'fencingToken 格式非法');
  }
  for (const field of ['acquiredAt', 'heartbeatAt']) {
    if (typeof input[field] !== 'number' || !Number.isFinite(input[field]) || input[field] < 0) {
      throw new LeaseError('INVALID_LEASE_RECORD', `${field} 必须是非负有限毫秒时间戳`);
    }
  }
  if (input.heartbeatAt < input.acquiredAt) {
    throw new LeaseError('INVALID_LEASE_RECORD', 'heartbeatAt 不能早于 acquiredAt');
  }
  if (!Number.isSafeInteger(input.ttlMs) || input.ttlMs <= 0) {
    throw new LeaseError('INVALID_LEASE_RECORD', 'ttlMs 必须是正整数');
  }
  if (!PURPOSE_VALUES.includes(input.purpose)) throw new LeaseError('INVALID_LEASE_RECORD', 'purpose 非法');
  const out = {
    schema: LEASE_SCHEMA,
    repo,
    domainId,
    writePaths,
    owner,
    state: input.state,
    generation: input.generation,
    fencingToken: input.fencingToken,
    acquiredAt: input.acquiredAt,
    heartbeatAt: input.heartbeatAt,
    ttlMs: input.ttlMs,
    purpose: input.purpose,
  };
  for (const key of OPTIONAL_ORDER) {
    if (input[key] === undefined || input[key] === null) continue;
    const value = input[key];
    if (key === 'pausedOwner') {
      const pausedOwner = normalizeOwner(value);
      if (!ownersEqual(pausedOwner, value)) throw new LeaseError('INVALID_LEASE_RECORD', 'pausedOwner 未规范化');
      out.pausedOwner = pausedOwner;
    } else if (key === 'releaseReason') {
      if (typeof value !== 'string' || !value.trim() || CONTROL_RE.test(value)) {
        throw new LeaseError('INVALID_LEASE_RECORD', 'releaseReason 非法');
      }
      out.releaseReason = value.trim();
    } else if (key === 'p0TicketId') {
      if (typeof value !== 'string' || !value.trim() || CONTROL_RE.test(value)) {
        throw new LeaseError('INVALID_LEASE_RECORD', 'p0TicketId 非法');
      }
      out.p0TicketId = value.trim();
    } else if (key === 'hotfixMainSha' || key === 'rebasedOnSha' || key === 'rebasedBranchSha') {
      if (typeof value !== 'string' || !GIT_SHA1_RE.test(value)) {
        throw new LeaseError('INVALID_LEASE_RECORD', `${key} 必须是 40 位小写 SHA-1 提交号`);
      }
      out[key] = value;
    } else if (key === 'consumedP0TicketIds') {
      if (!Array.isArray(value) || value.length === 0 || value.some((id) => typeof id !== 'string' || !id.trim() || CONTROL_RE.test(id))) {
        throw new LeaseError('INVALID_LEASE_RECORD', 'consumedP0TicketIds 必须是非空字符串数组');
      }
      const unique = [...new Set(value.map((id) => id.trim()))];
      if (unique.length !== value.length) throw new LeaseError('INVALID_LEASE_RECORD', 'consumedP0TicketIds 不得重复');
      out.consumedP0TicketIds = unique;
    } else if (key === 'resumedAt') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new LeaseError('INVALID_LEASE_RECORD', `${key} 非法`);
      }
      out[key] = value;
    } else {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new LeaseError('INVALID_LEASE_RECORD', `${key} 非法`);
      }
      out[key] = value;
    }
  }
  // State-specific minimum invariants.
  if (ACTIVE_NORMAL_STATES.includes(out.state)) {
    if (out.purpose !== 'NORMAL') throw new LeaseError('INVALID_LEASE_RECORD', '活跃普通租约 purpose 必须为 NORMAL');
    if (out.pausedOwner) throw new LeaseError('INVALID_LEASE_RECORD', '活跃普通租约不应带 pausedOwner');
  } else if (out.state === 'PAUSED_FOR_P0') {
    if (out.purpose !== 'P0' || !out.pausedOwner || !out.p0TicketId || out.p0ExpiresAt === undefined) {
      throw new LeaseError('INVALID_LEASE_RECORD', 'PAUSED_FOR_P0 记录缺少 pausedOwner/p0TicketId/p0ExpiresAt/purpose=P0');
    }
  } else if (out.state === 'P0_COMPLETED') {
    if (out.purpose !== 'P0' || !out.pausedOwner || !out.hotfixMainSha || out.completedAt === undefined) {
      throw new LeaseError('INVALID_LEASE_RECORD', 'P0_COMPLETED 记录缺少 hotfixMainSha/pausedOwner/completedAt');
    }
  } else if (out.state === 'RELEASED') {
    if (out.pausedOwner) throw new LeaseError('INVALID_LEASE_RECORD', 'RELEASED 墓碑不应保留 pausedOwner');
    if (!out.releaseReason) throw new LeaseError('INVALID_LEASE_RECORD', 'RELEASED 墓碑必须带 releaseReason');
  }
  return out;
}

/** Canonical pretty-printed JSON file body (`lease.json`), always ending with exactly one LF. */
export function serializeLeaseRecord(record) {
  return `${JSON.stringify(validateLeaseRecord(record), null, 2)}\n`;
}

/** Monotonic counter prefix + 128-bit unguessable random suffix; never derived from credentials. */
export function createFencingToken(generation) {
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new LeaseError('INVALID_ARGUMENT', 'generation 必须是正整数');
  }
  return `v14f.${String(generation).padStart(16, '0')}.${crypto.randomBytes(16).toString('hex')}`;
}

/** Constant-time equality for fencing tokens. */
export function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** Last proven-liveness anchor: never earlier than stored heartbeat, acquisition or commit time. */
export function leaseAnchorMs(record, commitTimeMs = 0) {
  return Math.max(
    Number.isFinite(record.heartbeatAt) ? record.heartbeatAt : 0,
    Number.isFinite(record.acquiredAt) ? record.acquiredAt : 0,
    Number.isFinite(commitTimeMs) ? commitTimeMs : 0,
  );
}

/**
 * Expiry boundary (inclusive-valid): now > anchor + ttlMs + clockSkewMs => expired.
 * The Git commit timestamp is an extra anchor so a rolled-back wall clock cannot
 * make a commit look older than it is.
 */
export function leaseExpiresAt(record, { commitTimeMs = 0, clockSkewMs = DEFAULT_CLOCK_SKEW_MS } = {}) {
  return leaseAnchorMs(record, commitTimeMs) + record.ttlMs + clockSkewMs;
}
