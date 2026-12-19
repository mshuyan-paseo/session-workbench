import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { AnnotationStore } from '../../shared/store.ts';
import { scopeKey, type Scope } from '../../shared/model.ts';
import type { MobileRequest, MobileStateSnapshot } from '../../shared/mobile-rpc.ts';
import { resolvePaseoHome } from '../paseo-home.ts';
import { DRAFT_DIR } from './migration.ts';

const EMPTY_RAW = JSON.stringify({ version: 2, notes: [], batchIds: {}, attachmentRevisions: {} });

/**
 * The agents a stored draft belongs to: v2 drafts carry them in notes and in the scope keys of
 * `batchIds` / `attachmentRevisions` (`serverId:workspaceId:agentId`); v0.1.x ledgers in notes and
 * batches. An unparseable or ownerless file yields an empty set and is never removed.
 */
export function draftOwnerAgentIds(raw: string): Set<string> {
  const owners = new Set<string>();
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return owners; }
  if (typeof parsed !== 'object' || parsed === null) return owners;
  const record = parsed as Record<string, unknown>;
  for (const list of [record.notes, record.batches]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const agentId = (item as { agentId?: unknown } | null)?.agentId;
      if (typeof agentId === 'string' && agentId) owners.add(agentId);
    }
  }
  for (const map of [record.batchIds, record.attachmentRevisions]) {
    if (typeof map !== 'object' || map === null || Array.isArray(map)) continue;
    for (const key of Object.keys(map)) {
      const last = key.split(':').at(-1);
      if (!last) continue;
      try { owners.add(decodeURIComponent(last)); } catch { /* malformed key: ignore */ }
    }
  }
  return owners;
}

/**
 * Unsent draft annotations per workspace in one stored draft file. v2 notes are all
 * pending drafts; v1 notes stay drafts until their batch is accepted (`state: 'sent'`),
 * and the v0.1.x batch ledger carries no unsent content beyond those notes, so only
 * notes are counted. An unparseable or note-less file yields an empty map.
 */
export function draftWorkspaceCounts(raw: string): Map<string, number> {
  const counts = new Map<string, number>();
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return counts; }
  if (typeof parsed !== 'object' || parsed === null) return counts;
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.notes)) return counts;
  for (const item of record.notes) {
    if (typeof item !== 'object' || item === null) continue;
    const note = item as { workspaceId?: unknown; state?: unknown };
    if (note.state === 'sent') continue;
    if (typeof note.workspaceId !== 'string' || !note.workspaceId) continue;
    counts.set(note.workspaceId, (counts.get(note.workspaceId) ?? 0) + 1);
  }
  return counts;
}

export class MobileStorage {
  /** One epoch per storage instance (daemon/plugin lifetime); a restart rotates it so clients accept the seq reset. */
  readonly epoch = randomUUID();
  private queue: Promise<unknown> = Promise.resolve();
  private folder: string;
  /** Monotonic per-scope change counter; only an actual, persisted change advances it. */
  private seq = new Map<string, number>();
  private watchers = new Map<string, Set<(snapshot: MobileStateSnapshot) => void>>();
  /** Atomic-replace seam: defaults to fs rename; tests may inject a failing rename. */
  private renameFile: typeof rename;
  constructor(folder = join(resolvePaseoHome(), 'plugin-data', DRAFT_DIR), fsOps: { rename?: typeof rename } = {}) { this.folder = folder; this.renameFile = fsOps.rename ?? rename; }
  action(request: MobileRequest): Promise<MobileStateSnapshot> {
    const work = () => this.run(request);
    const result = this.queue.then(work, work); this.queue = result.catch(() => {}); return result;
  }
  /**
   * Register a watcher atomically inside the serial queue: the initial snapshot
   * is read in the same queued turn as the registration, so writes that happened
   * before the subscribe are already contained in it and no later actual change
   * can slip through the gap. `ready` resolves once the initial snapshot was
   * delivered (it rejects when the draft cannot be read); `unsubscribe` is
   * idempotent and also cancels a registration that has not run yet.
   */
  watch(scope: Scope, listener: (snapshot: MobileStateSnapshot) => void): { ready: Promise<void>; unsubscribe: () => void } {
    const id = scopeKey(scope);
    let cancelled = false;
    const work = async () => {
      const snapshot = await this.run({ op: 'read', scope });
      if (cancelled) return;
      let listeners = this.watchers.get(id);
      if (!listeners) { listeners = new Set(); this.watchers.set(id, listeners); }
      listeners.add(listener);
      listener(snapshot);
    };
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => {});
    return {
      ready: result.then(() => {}),
      unsubscribe: () => {
        cancelled = true;
        const listeners = this.watchers.get(id);
        if (listeners) { listeners.delete(listener); if (listeners.size === 0) this.watchers.delete(id); }
      },
    };
  }
  private async run(request: MobileRequest): Promise<MobileStateSnapshot> {
    const id = scopeKey(request.scope);
    const key = createHash('sha256').update(id).digest('hex');
    // version 2 drafts live in `${key}.v2.json`, isolated from the v0.1.x `${key}.json`
    // ledger the way the web client used to isolate `paseo.chat-annotations.v2`. The legacy
    // file is only read (never modified or removed): a valid version 2 draft written by v0.2.0
    // before this split is adopted as the starting state, while version 1 or unparseable files
    // keep their bytes and start an empty v2 store.
    const file = join(this.folder, `${key}.v2.json`);
    const legacy = join(this.folder, `${key}.json`);
    let raw: string | null = await this.readIfExists(file);
    if (raw === null) {
      const legacyRaw = await this.readIfExists(legacy);
      if (legacyRaw !== null && this.isVersion2(legacyRaw)) raw = legacyRaw;
    }
    const previous = raw;
    const store = new AnnotationStore({ read: () => raw, write: value => { raw = value; } }, randomUUID, Date.now);
    if (request.op === 'add') store.add(request.scope, request.anchor, request.question);
    else if (request.op === 'update') store.update(request.scope, request.id, request.revision, request.question);
    else if (request.op === 'remove') store.remove(request.scope, request.id, request.revision);
    else if (request.op === 'clear') store.clear(request.scope);
    if (raw !== previous) {
      await mkdir(this.folder, { recursive: true });
      const temporary = `${file}.${randomUUID()}.tmp`;
      try { await writeFile(temporary, raw!, 'utf8'); await this.renameFile(temporary, file); }
      catch (error) { await unlink(temporary).catch(() => {}); throw error; }
      // Only a persisted change advances seq and notifies the scope's watchers.
      const seq = (this.seq.get(id) ?? 0) + 1;
      this.seq.set(id, seq);
      const snapshot: MobileStateSnapshot = { raw: raw!, epoch: this.epoch, seq };
      const listeners = this.watchers.get(id);
      if (listeners) for (const listener of [...listeners]) listener(snapshot);
      return snapshot;
    }
    return { raw: raw ?? EMPTY_RAW, epoch: this.epoch, seq: this.seq.get(id) ?? 0 };
  }
  /**
   * Removes the stored drafts (v2 and legacy v0.1.x files) whose owning agents ALL match
   * `isGone`, e.g. archived or deleted sessions. Runs inside the serial queue, so it never races a
   * draft write; returns the number of removed files.
   */
  forgetAgents(isGone: (agentId: string) => boolean): Promise<number> {
    const work = async () => {
      let names: string[];
      try { names = await readdir(this.folder); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw e; }
      let removed = 0;
      for (const name of names) {
        if (!/^[0-9a-f]{64}(?:\.v2)?\.json$/.test(name)) continue;
        const file = join(this.folder, name);
        const raw = await this.readIfExists(file).catch(() => null);
        if (raw === null) continue;
        const owners = draftOwnerAgentIds(raw);
        if (owners.size === 0 || ![...owners].every(isGone)) continue;
        try { await unlink(file); removed++; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      }
      return removed;
    };
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => {});
    return result;
  }
  forgetAgent(agentId: string): Promise<number> { return this.forgetAgents(id => id === agentId); }
  /**
   * Unsent draft annotations stored for one workspace, for the archive-before warning.
   * Read-only, and serialized with writes so it never races a draft change. A scope's
   * v2 file wins over its legacy twin (mirrors run()), so a migrated draft is never
   * double-counted; a missing storage folder is already clean.
   */
  countWorkspaceDrafts(workspaceId: string): Promise<number> {
    const work = async () => {
      let names: string[];
      try { names = await readdir(this.folder); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw e; }
      const v2Present = new Set(names.filter(name => /^[0-9a-f]{64}\.v2\.json$/.test(name)));
      let total = 0;
      for (const name of names) {
        const match = /^([0-9a-f]{64})(\.v2)?\.json$/.exec(name);
        if (!match) continue;
        if (!match[2] && v2Present.has(`${match[1]}.v2.json`)) continue;
        const raw = await this.readIfExists(join(this.folder, name)).catch(() => null);
        if (raw === null) continue;
        total += draftWorkspaceCounts(raw).get(workspaceId) ?? 0;
      }
      return total;
    };
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => {});
    return result;
  }
  private async readIfExists(file: string): Promise<string | null> {
    try { return await readFile(file, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; return null; }
  }
  /** Structural pre-check only; AnnotationStore still validates every field of the adopted draft. */
  private isVersion2(raw: string): boolean {
    try { const parsed: unknown = JSON.parse(raw); return typeof parsed === 'object' && parsed !== null && (parsed as { version?: unknown }).version === 2; } catch { return false; }
  }
}
