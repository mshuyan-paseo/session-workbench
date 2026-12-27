// Low-level Git plumbing for the append-only lease authority.
// Every mutation creates a single-parent commit in a transient bare object store
// and publishes it with a plain, non-forced `git push --atomic` fast-forward.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LeaseError } from './errors.mjs';
import {
  GUARD_REF,
  LEASE_REF_PREFIX,
  serializeLeaseRecord,
  validateLeaseRecord,
} from './schema.mjs';

const AUTHOR_NAME = 'V14 Lease Authority';
const AUTHOR_EMAIL = 'v14-lease@authority.local';
const WORK_PREFIX = 'v14-p1-08-work-';

function unreachable(stage) {
  return new LeaseError('AUTHORITY_UNREACHABLE', '租约权威远端不可达，本次操作已失败关闭（绝不降级为本地放行）', {
    reason: 'REMOTE_UNAVAILABLE',
    stage,
  });
}

function corrupted(reason) {
  return new LeaseError('AUTHORITY_CORRUPTED', '租约权威远端状态不合法，已失败关闭', { reason });
}

/** Run git without a shell; capture stdout/stderr; never print them. */
export function runGit(gitBin, args, { cwd, env, input, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(gitBin || 'git', args, {
        cwd,
        env: { ...process.env, ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      resolve({ status: null, stdout: '', stderr: '', spawnError: error });
      return;
    }
    const stdout = [];
    const stderr = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      resolve({ status: null, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), spawnError: new Error('git timeout') });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: null, stdout: '', stderr: '', spawnError: error });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        status: code,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

function identityEnv(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const date = `${seconds} +0000`;
  return {
    GIT_AUTHOR_NAME: AUTHOR_NAME,
    GIT_AUTHOR_EMAIL: AUTHOR_EMAIL,
    GIT_COMMITTER_NAME: AUTHOR_NAME,
    GIT_COMMITTER_EMAIL: AUTHOR_EMAIL,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };
}

export async function createWorkspace({ gitBin = 'git', workRoot = os.tmpdir() } = {}) {
  fs.mkdirSync(workRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(workRoot, WORK_PREFIX));
  const init = await runGit(gitBin, ['init', '--bare', '--quiet', dir], { env: { GIT_TERMINAL_PROMPT: '0' } });
  if (init.status !== 0) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
    throw unreachable('init-workdir');
  }
  return {
    dir,
    gitBin,
    async cleanup() {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
          return;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 80));
        }
      }
    },
  };
}

async function lsRemoteHeads(ws, remoteUrl) {
  const res = await runGit(ws.gitBin, [
    'ls-remote', remoteUrl, `${LEASE_REF_PREFIX}*`, GUARD_REF,
  ]);
  if (res.spawnError || res.status !== 0) throw unreachable('ls-remote');
  const leases = new Map();
  let guardTip = null;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const sha = line.slice(0, tab).trim();
    const ref = line.slice(tab + 1).trim();
    if (!/^[0-9a-f]{40,64}$/.test(sha)) continue;
    if (ref.startsWith(LEASE_REF_PREFIX)) {
      const domainId = ref.slice(LEASE_REF_PREFIX.length);
      if (!domainId || domainId.includes('/')) continue;
      leases.set(domainId, { ref, tipSha: sha });
    } else if (ref === GUARD_REF) {
      guardTip = sha;
    }
  }
  return { leases, guardTip };
}

/**
 * Fetch an immutable snapshot of every authoritative lease ref + the guard rail
 * into the transient workspace. Returns Map<domainId,{tipSha}> and guardTip.
 */
export async function fetchSnapshot(ws, remoteUrl) {
  const heads = await lsRemoteHeads(ws, remoteUrl);
  if (heads.leases.size === 0 && !heads.guardTip) {
    return { leases: new Map(), guardTip: null };
  }
  const refspecs = [];
  const localNames = new Map();
  for (const [domainId, info] of heads.leases) {
    const local = `refs/v14/leases/${domainId}`;
    refspecs.push(`+${info.ref}:${local}`);
    localNames.set(domainId, local);
  }
  if (heads.guardTip) refspecs.push(`+${GUARD_REF}:refs/v14/guard`);
  const res = await runGit(ws.gitBin, ['fetch', '--no-tags', '--quiet', '--update-head-ok', remoteUrl, ...refspecs], { cwd: ws.dir });
  if (res.spawnError || res.status !== 0) throw unreachable('fetch');
  const leases = new Map();
  for (const [domainId, local] of localNames) {
    const rev = await runGit(ws.gitBin, ['rev-parse', '--verify', `${local}^{commit}`], { cwd: ws.dir });
    if (rev.status !== 0) throw corrupted('FETCHED_TIP_MISSING');
    leases.set(domainId, { tipSha: rev.stdout.trim(), ref: `${LEASE_REF_PREFIX}${domainId}` });
  }
  let guardTip = null;
  if (heads.guardTip) {
    const rev = await runGit(ws.gitBin, ['rev-parse', '--verify', 'refs/v14/guard^{commit}'], { cwd: ws.dir });
    if (rev.status !== 0) throw corrupted('GUARD_TIP_MISSING');
    guardTip = rev.stdout.trim();
  }
  return { leases, guardTip };
}

const tipCache = new WeakMap();

/**
 * Read and validate lease.json + commit timestamp for a fetched tip.
 * A domain commit tree must contain exactly one regular file named lease.json.
 */
export async function readTip(ws, { domainId, tipSha, repo }) {
  let cache = tipCache.get(ws);
  if (!cache) {
    cache = new Map();
    tipCache.set(ws, cache);
  }
  const key = `${domainId}:${tipSha}`;
  if (cache.has(key)) return cache.get(key);
  const files = await runGit(ws.gitBin, ['ls-tree', '-r', '--name-only', tipSha], { cwd: ws.dir });
  if (files.status !== 0) throw corrupted('TIP_UNREADABLE');
  const names = files.stdout.split(/\r?\n/).filter(Boolean);
  if (names.length !== 1 || names[0] !== 'lease.json') throw corrupted('TREE_NOT_LEASE_JSON_ONLY');
  const body = await runGit(ws.gitBin, ['show', `${tipSha}:lease.json`], { cwd: ws.dir });
  if (body.status !== 0) throw corrupted('LEASE_JSON_UNREADABLE');
  let parsed;
  try {
    parsed = JSON.parse(body.stdout);
  } catch {
    throw corrupted('LEASE_JSON_PARSE');
  }
  let record;
  try {
    record = validateLeaseRecord(parsed, { repo, domainId });
  } catch (error) {
    throw corrupted(`LEASE_RECORD_INVALID:${error.code || 'UNKNOWN'}`);
  }
  // Canonical bytes check: remote lease.json must be exactly canonical formatting.
  if (body.stdout !== serializeLeaseRecord(record)) throw corrupted('LEASE_JSON_NOT_CANONICAL');
  const meta = await runGit(ws.gitBin, ['show', '-s', '--format=%ct', tipSha], { cwd: ws.dir });
  if (meta.status !== 0) throw corrupted('COMMIT_META_UNREADABLE');
  const committedAtSec = Number(meta.stdout.trim());
  if (!Number.isFinite(committedAtSec)) throw corrupted('COMMIT_TIME_INVALID');
  const info = { record, commitTimeMs: committedAtSec * 1000, committedAtSec, tipSha };
  cache.set(key, info);
  return info;
}

async function hashObject(ws, content) {
  const res = await runGit(ws.gitBin, ['hash-object', '-w', '--stdin'], { cwd: ws.dir, input: content });
  if (res.status !== 0) throw corrupted('HASH_OBJECT_FAILED');
  const sha = res.stdout.trim();
  if (!/^[0-9a-f]{40,64}$/.test(sha)) throw corrupted('HASH_OBJECT_BAD_SHA');
  return sha;
}

async function makeTree(ws, entries) {
  const res = await runGit(ws.gitBin, ['mktree'], { cwd: ws.dir, input: entries });
  if (res.status !== 0) throw corrupted('MKTREE_FAILED');
  const sha = res.stdout.trim();
  if (!/^[0-9a-f]{40,64}$/.test(sha)) throw corrupted('MKTREE_BAD_SHA');
  return sha;
}

async function commitTree(ws, { tree, parent, message, nowMs }) {
  const args = ['commit-tree', tree];
  if (parent) args.push('-p', parent);
  args.push('-F', '-');
  const res = await runGit(ws.gitBin, args, { cwd: ws.dir, input: message.endsWith('\n') ? message : `${message}\n`, env: identityEnv(nowMs) });
  if (res.status !== 0) throw corrupted('COMMIT_TREE_FAILED');
  const sha = res.stdout.trim();
  if (!/^[0-9a-f]{40,64}$/.test(sha)) throw corrupted('COMMIT_TREE_BAD_SHA');
  return sha;
}

/**
 * Build the next append-only domain commit (parent = observed tip) and the next
 * guard commit (parent = observed guard tip), then publish both atomically with a
 * plain fast-forward push. Returns {created:true, commitSha, guardCommitSha} or
 * {created:false, conflict:true} when another writer won the CAS race.
 */
export async function publishTransition(ws, {
  remoteUrl, domainId, record, parentTip, guardParentTip, nowMs,
}) {
  const canonicalRecord = validateLeaseRecord(record);
  const body = serializeLeaseRecord(canonicalRecord);
  const blob = await hashObject(ws, body);
  const tree = await makeTree(ws, `100644 blob ${blob}\tlease.json\n`);
  const domainMessage = `lease(${domainId}): ${canonicalRecord.state} gen=${canonicalRecord.generation} purpose=${canonicalRecord.purpose}`;
  const commitSha = await commitTree(ws, { tree, parent: parentTip, message: domainMessage, nowMs });
  const emptyTree = await makeTree(ws, '');
  const guardMessage = `v14-lease-guard: ${domainId} ${canonicalRecord.state} gen=${canonicalRecord.generation}`;
  const guardCommitSha = await commitTree(ws, { tree: emptyTree, parent: guardParentTip, message: guardMessage, nowMs });
  // Plain refspecs (no '+', no --force, no --delete): receive-pack enforces fast-forward/create.
  const push = await runGit(ws.gitBin, [
    'push', '--porcelain', '--atomic', remoteUrl,
    `${commitSha}:${LEASE_REF_PREFIX}${domainId}`,
    `${guardCommitSha}:${GUARD_REF}`,
  ], { cwd: ws.dir });
  if (push.status === 0 && !push.spawnError) {
    return { created: true, commitSha, guardCommitSha };
  }
  if (push.spawnError) throw unreachable('push');
  const output = `${push.stdout}\n${push.stderr}`;
  if (/\[rejected\]|non-fast-forward|fetch first|failed to update ref|atomic push failed|already exists|cannot lock ref|failed to push some refs|stale info/i.test(output)) {
    return { created: false, conflict: true, commitSha, guardCommitSha };
  }
  throw unreachable('push');
}

/** Real commit-object existence + ancestry check for P0 resume proof. */
export async function checkAncestry({ gitBin = 'git', gitRepoDir, ancestorSha, descendantSha }) {
  if (typeof gitRepoDir !== 'string' || !gitRepoDir.trim()) {
    return { ok: false, reason: 'GIT_REPO_INVALID' };
  }
  try {
    if (!fs.statSync(gitRepoDir).isDirectory()) return { ok: false, reason: 'GIT_REPO_INVALID' };
  } catch {
    return { ok: false, reason: 'GIT_REPO_INVALID' };
  }
  const env = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  const cat = await runGit(gitBin, ['-C', gitRepoDir, 'cat-file', '-e', `${descendantSha}^{commit}`], { env });
  if (cat.spawnError || cat.status !== 0) return { ok: false, reason: 'OBJECT_MISSING' };
  const hotfix = await runGit(gitBin, ['-C', gitRepoDir, 'cat-file', '-e', `${ancestorSha}^{commit}`], { env });
  if (hotfix.spawnError || hotfix.status !== 0) return { ok: false, reason: 'HOTFIX_OBJECT_MISSING' };
  const anc = await runGit(gitBin, ['-C', gitRepoDir, 'merge-base', '--is-ancestor', ancestorSha, descendantSha], { env });
  if (anc.spawnError) return { ok: false, reason: 'GIT_EXEC_FAILED' };
  if (anc.status === 0) return { ok: true };
  return { ok: false, reason: 'NOT_DESCENDANT_OF_HOTFIX' };
}

/** Resolve one protected remote ref (e.g. refs/heads/main) live from the authority remote. */
export async function resolveRemoteRef({ gitBin = 'git', remoteUrl, ref }) {
  const res = await runGit(gitBin, ['ls-remote', remoteUrl, ref]);
  if (res.spawnError || res.status !== 0) throw unreachable('ls-remote-main');
  const line = res.stdout.split(/\r?\n/).find((l) => l.trim());
  if (!line) return null;
  const tab = line.indexOf('\t');
  if (tab < 0) return null;
  const sha = line.slice(0, tab).trim();
  const foundRef = line.slice(tab + 1).trim();
  if (foundRef !== ref || !/^[0-9a-f]{40,64}$/.test(sha)) return null;
  return sha;
}

/**
 * Fetch the current trusted main from the authority remote into ws and verify it
 * actually contains the hotfix completion commit. Both are real Git commits.
 */
export async function verifyRemoteMain({ ws, remoteUrl, mainRef, currentMainSha, hotfixMainSha }) {
  let localRef = 'refs/v14/trusted-main';
  let res = await runGit(ws.gitBin, ['fetch', '--no-tags', '--quiet', remoteUrl, `+${mainRef}:${localRef}`], { cwd: ws.dir });
  if (res.spawnError || res.status !== 0) throw unreachable('fetch-main');
  const rev = await runGit(ws.gitBin, ['rev-parse', '--verify', `${localRef}^{commit}`], { cwd: ws.dir });
  if (rev.status !== 0) return { ok: false, reason: 'MAIN_REF_MISSING' };
  const fetched = rev.stdout.trim();
  if (fetched !== currentMainSha) return { ok: false, reason: 'MAIN_MOVED_DURING_VERIFY' };
  const anc = await runGit(ws.gitBin, ['merge-base', '--is-ancestor', hotfixMainSha, currentMainSha], { cwd: ws.dir });
  if (anc.spawnError) return { ok: false, reason: 'MAIN_CHECK_FAILED' };
  if (anc.status !== 0) return { ok: false, reason: 'MAIN_DOES_NOT_CONTAIN_HOTFIX' };
  return { ok: true };
}

function sameLocalOrigin(actual, expected) {
  const normalize = (value) => {
    let v = String(value).trim();
    if (/^[a-zA-Z]:[\\/]/.test(v) || v.startsWith('\\\\') || v.startsWith('/')) {
      v = path.resolve(v);
      if (process.platform === 'win32') v = v.toLowerCase();
      return v;
    }
    return v.replace(/\/+$/, '');
  };
  return normalize(actual) === normalize(expected);
}

/**
 * Verify A's resume evidence against the protected local repository binding:
 * realpath must equal trusted repoDir; origin remote must equal trusted origin;
 * the actual local branch owner.branch must point at newBaseSha; newBaseSha must
 * descend from rebasedOnSha and still contain hotfixMainSha.
 */
export async function verifyBoundRepoEvidence({
  gitBin = 'git', binding, requestedRepoDir, ownerBranch, rebasedOnSha, newBaseSha, hotfixMainSha,
}) {
  if (!binding) return { ok: false, reason: 'REPO_NOT_BOUND' };
  let trustedRoot;
  let actualRoot;
  try {
    trustedRoot = fs.realpathSync(binding.repoDir);
    const requested = typeof requestedRepoDir === 'string' && requestedRepoDir.trim() ? requestedRepoDir : binding.repoDir;
    actualRoot = fs.realpathSync(requested);
  } catch {
    return { ok: false, reason: 'REPO_DIR_INVALID' };
  }
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (fold(actualRoot) !== fold(trustedRoot)) return { ok: false, reason: 'REPO_DIR_NOT_TRUSTED' };
  const env = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  const top = await runGit(gitBin, ['-C', actualRoot, 'rev-parse', '--show-toplevel'], { env });
  if (top.spawnError || top.status !== 0) return { ok: false, reason: 'GIT_REPO_INVALID' };
  let topReal;
  try {
    topReal = fs.realpathSync(top.stdout.trim());
  } catch {
    return { ok: false, reason: 'GIT_REPO_INVALID' };
  }
  if (fold(topReal) !== fold(trustedRoot)) return { ok: false, reason: 'REPO_ROOT_MISMATCH' };
  const origin = await runGit(gitBin, ['-C', actualRoot, 'remote', 'get-url', 'origin'], { env });
  if (origin.spawnError || origin.status !== 0) return { ok: false, reason: 'ORIGIN_MISSING' };
  if (!sameLocalOrigin(origin.stdout.trim(), binding.originUrl)) return { ok: false, reason: 'ORIGIN_MISMATCH' };
  if (typeof ownerBranch !== 'string' || !ownerBranch) return { ok: false, reason: 'INVALID_BRANCH' };
  const refCheck = await runGit(gitBin, ['-C', actualRoot, 'check-ref-format', `refs/heads/${ownerBranch}`], { env });
  if (refCheck.spawnError || refCheck.status !== 0) return { ok: false, reason: 'INVALID_BRANCH' };
  const branchTipRes = await runGit(gitBin, ['-C', actualRoot, 'rev-parse', '--verify', `refs/heads/${ownerBranch}^{commit}`], { env });
  if (branchTipRes.spawnError || branchTipRes.status !== 0) return { ok: false, reason: 'BRANCH_MISSING' };
  const branchTip = branchTipRes.stdout.trim();
  if (branchTip !== newBaseSha) return { ok: false, reason: 'BRANCH_TIP_MISMATCH' };
  for (const [name, sha] of [['rebasedOn', rebasedOnSha], ['newBase', newBaseSha], ['hotfix', hotfixMainSha]]) {
    const exists = await runGit(gitBin, ['-C', actualRoot, 'cat-file', '-e', `${sha}^{commit}`], { env });
    if (exists.spawnError || exists.status !== 0) return { ok: false, reason: `${name.toUpperCase()}_OBJECT_MISSING` };
  }
  for (const [ancestor, descendant, reason] of [
    [rebasedOnSha, newBaseSha, 'NOT_BASED_ON_REBASED_ON'],
    [hotfixMainSha, newBaseSha, 'NEW_BASE_MISSING_HOTFIX'],
  ]) {
    const anc = await runGit(gitBin, ['-C', actualRoot, 'merge-base', '--is-ancestor', ancestor, descendant], { env });
    if (anc.spawnError) return { ok: false, reason: 'GIT_EXEC_FAILED' };
    if (anc.status !== 0) return { ok: false, reason };
  }
  return { ok: true, branchTip, origin: origin.stdout.trim() };
}
