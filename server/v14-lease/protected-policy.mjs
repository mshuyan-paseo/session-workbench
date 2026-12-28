// Protected trust policy fixed by the trusted host at construction time.
// Operations can never supply/override P0 keys, the domain baseline or repo bindings.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LeaseError } from './errors.mjs';
import { normalizeRepoId, validateDomainRegistry } from './schema.mjs';

export const DEFAULT_MAIN_REF = 'refs/heads/main';
export const PROTECTED_BASELINE_SHA256 = 'a98f8f7fb942a7a3223e5982edcf2bfdae1efa995e7f7b4d7e49503ac41bc368';

const BRAND = new WeakSet();
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// Host plugin loaders may bundle this module into a single file where import.meta.url is absent.
// The sealed baseline is therefore kept byte-identical both on disk and as an embedded fallback;
// either source must still match PROTECTED_BASELINE_SHA256 before it is trusted.
let here = '';
try {
  here = path.dirname(fileURLToPath(import.meta.url));
} catch {
  here = '';
}
const PROTECTED_BASELINE_PATH = here ? path.join(here, 'protected', 'domains.session-workbench.json') : '';
const EMBEDDED_PROTECTED_BASELINE = "{\n  \"schema\": \"v14.domains/1\",\n  \"repo\": \"session-workbench\",\n  \"defaultWritePaths\": [\n    \"**\"\n  ],\n  \"domains\": [\n    {\n      \"id\": \"qa-panel\",\n      \"repo\": \"session-workbench\",\n      \"paths\": [\n        \"client/qa/**\",\n        \"client/choices/**\",\n        \"server/qa/**\",\n        \"server/choices/**\",\n        \"shared/qa*.ts\"\n      ],\n      \"aliases\": [\n        \"问答面板\",\n        \"QA 面板\"\n      ],\n      \"ownerDoc\": \"REQ-65/73/74/26/84\"\n    }\n  ]\n}\n";

let defaultRegistryCache = null;
let defaultPolicyCache = null;

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function loadDefaultRegistry() {
  if (defaultRegistryCache) return defaultRegistryCache;
  let bytes;
  try {
    bytes = fs.readFileSync(PROTECTED_BASELINE_PATH);
  } catch {
    if (!EMBEDDED_PROTECTED_BASELINE) throw new LeaseError('PROTECTED_POLICY_INVALID', '受保护域基线文件不可读');
    bytes = Buffer.from(EMBEDDED_PROTECTED_BASELINE, 'utf8');
  }
  // P1-09 rework M4: a trusted Windows CRLF checkout must not silently disable the policy.
  // Pure LF or pure CRLF are canonicalized to LF before the SHA anchor check; any mixed/lone-CR
  // variant is rejected outright (never normalized leniently).
  let baselineText = bytes.toString('utf8');
  if (baselineText.includes('\r')) {
    const stripped = baselineText.replace(/\r\n/g, '');
    if (stripped.includes('\r') || stripped.includes('\n')) {
      throw new LeaseError('PROTECTED_POLICY_INVALID', '受保护域基线换行符混合或含孤立 CR，拒绝加载');
    }
    bytes = Buffer.from(baselineText.replace(/\r\n/g, '\n'), 'utf8');
  }
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  if (digest !== PROTECTED_BASELINE_SHA256) {
    throw new LeaseError('PROTECTED_POLICY_INVALID', '受保护域基线摘要不匹配，拒绝加载被篡改的基线');
  }
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new LeaseError('PROTECTED_POLICY_INVALID', '受保护域基线不是合法 JSON');
  }
  try {
    defaultRegistryCache = deepFreeze(validateDomainRegistry(parsed));
  } catch (error) {
    throw new LeaseError('PROTECTED_POLICY_INVALID', `受保护域基线非法：${error?.message ?? '未知错误'}`);
  }
  return defaultRegistryCache;
}

function normalizeP0Keys(rawKeys) {
  if (rawKeys === undefined || rawKeys === null) return [];
  if (!Array.isArray(rawKeys)) throw new LeaseError('PROTECTED_POLICY_INVALID', 'P0 受信任公钥必须是数组');
  const out = [];
  const seen = new Set();
  for (const raw of rawKeys) {
    let key;
    try {
      key = raw instanceof crypto.KeyObject ? raw : crypto.createPublicKey(raw);
    } catch {
      throw new LeaseError('PROTECTED_POLICY_INVALID', 'P0 受信任公钥格式非法');
    }
    if (!key || key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') {
      throw new LeaseError('PROTECTED_POLICY_INVALID', 'P0 受信任公钥必须是 Ed25519 公钥');
    }
    const pem = key.export({ type: 'spki', format: 'pem' }).toString();
    const der = key.export({ type: 'spki', format: 'der' });
    const fingerprint = crypto.createHash('sha256').update(der).digest('hex');
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    out.push(Object.freeze({ fingerprint, pem, key }));
  }
  return Object.freeze(out);
}

function normalizeBindings(rawBindings) {
  if (rawBindings === undefined || rawBindings === null) return Object.freeze({});
  if (!isPlainObject(rawBindings)) throw new LeaseError('PROTECTED_POLICY_INVALID', 'repoBindings 必须是对象');
  const out = {};
  for (const [repoKey, raw] of Object.entries(rawBindings)) {
    const repo = normalizeRepoId(repoKey);
    if (!isPlainObject(raw)) throw new LeaseError('PROTECTED_POLICY_INVALID', `仓库 ${repo} 的绑定必须是对象`);
    if (typeof raw.repoDir !== 'string' || !raw.repoDir.trim()) {
      throw new LeaseError('PROTECTED_POLICY_INVALID', `仓库 ${repo} 绑定缺少 repoDir`);
    }
    if (typeof raw.originUrl !== 'string' || !raw.originUrl.trim()) {
      throw new LeaseError('PROTECTED_POLICY_INVALID', `仓库 ${repo} 绑定缺少受信任 originUrl`);
    }
    const mainRef = raw.mainRef ?? DEFAULT_MAIN_REF;
    if (typeof mainRef !== 'string' || !/^refs\/heads\/[A-Za-z0-9._/-]+$/.test(mainRef) || mainRef.includes('..') || mainRef.includes('//')) {
      throw new LeaseError('PROTECTED_POLICY_INVALID', `仓库 ${repo} 绑定的 mainRef 非法`);
    }
    out[repo] = Object.freeze({
      repo,
      repoDir: path.resolve(raw.repoDir),
      originUrl: raw.originUrl.trim(),
      mainRef,
    });
  }
  return Object.freeze(out);
}

/**
 * Trusted host bootstrap. The returned policy is frozen and branded; authority
 * instances keep it for their whole lifetime and per-call options cannot replace it.
 */
export function createProtectedPolicy(options = {}) {
  if (!isPlainObject(options)) throw new LeaseError('PROTECTED_POLICY_INVALID', '受保护策略必须是对象');
  const rawRegistry = options.domainRegistry === undefined ? loadDefaultRegistry() : options.domainRegistry;
  let domainRegistry;
  try {
    domainRegistry = options.domainRegistry === undefined ? rawRegistry : deepFreeze(validateDomainRegistry(rawRegistry));
  } catch (error) {
    if (error instanceof LeaseError && error.code === 'PROTECTED_POLICY_INVALID') throw error;
    throw new LeaseError('PROTECTED_POLICY_INVALID', `受保护域注册表非法：${error?.message ?? '未知错误'}`);
  }
  const policy = {
    schema: 'v14.protected-policy/1',
    p0Keys: normalizeP0Keys(options.p0PublicKeys ?? options.trustedP0PublicKeys),
    domainRegistry,
    repoBindings: normalizeBindings(options.repoBindings),
  };
  deepFreeze(policy);
  BRAND.add(policy);
  return policy;
}

/** Built-in fail-closed policy: sealed qa-panel baseline, no P0 keys, no repo bindings. */
export function getDefaultProtectedPolicy() {
  if (!defaultPolicyCache) {
    defaultPolicyCache = createProtectedPolicy({ domainRegistry: loadDefaultRegistry() });
  }
  return defaultPolicyCache;
}

export function isProtectedPolicy(value) {
  return Boolean(value && typeof value === 'object' && BRAND.has(value));
}

export function getRepoBinding(policy, repo) {
  if (!isProtectedPolicy(policy)) return null;
  const key = normalizeRepoId(repo);
  return policy.repoBindings[key] ?? null;
}
