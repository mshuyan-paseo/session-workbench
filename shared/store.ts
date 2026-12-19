import { formatSubmission, scopeKey, type Anchor, type Annotation, type Scope } from './model.ts';

export interface Persistence { read(): string | null; write(value: string): void }

/**
 * version 2 drops the v0.1.x send-batch ledger: Paseo now owns sending through
 * the official composer attachment, and drafts are cleared when that attachment
 * disappears (external removal or post-send cleanup).
 * `batchIds` keeps one correlation id per draft session; `attachmentRevisions`
 * tags every aggregate attachment content change so updates can add the new
 * item before removing the old one.
 */
type State = { version: 2; notes: Annotation[]; batchIds: Record<string, string>; attachmentRevisions: Record<string, number> };
function clone<T>(value: T): T { return value === undefined ? value : JSON.parse(JSON.stringify(value)); }

/** Commit storage before changing live state, so a quota failure never loses drafts. */
export class AnnotationStore {
  private state: State;
  private disk: Persistence;
  private id: () => string;
  private now: () => number;
  private lastRaw: string | null;
  constructor(disk: Persistence, id: () => string = () => crypto.randomUUID(), now = () => Date.now()) {
    this.disk = disk; this.id = id; this.now = now;
    try {
      const raw = disk.read(); this.lastRaw = raw;
      this.state = raw ? JSON.parse(raw) : { version: 2, notes: [], batchIds: {}, attachmentRevisions: {} };
      if (this.state.version !== 2 || !Array.isArray(this.state.notes) ||
        typeof this.state.batchIds !== 'object' || this.state.batchIds === null ||
        typeof this.state.attachmentRevisions !== 'object' || this.state.attachmentRevisions === null) throw new Error();
      for (const n of this.state.notes) {
        if (!n.id || !n.serverId || !n.workspaceId || !n.agentId || !Number.isInteger(n.revision) || !Number.isFinite(n.order) ||
          typeof n.question !== 'string' || typeof n.anchor?.quote !== 'string' ||
          !Number.isInteger(n.anchor.start) || n.anchor.start < 0 || !Number.isInteger(n.anchor.end) || n.anchor.end <= n.anchor.start) throw new Error();
      }
    } catch { throw new Error('批注数据损坏或暂时无法读取。原数据已保留，请恢复存储后重新加载插件。'); }
  }
  list(scope: Scope): Annotation[] {
    return clone(this.state.notes.filter(n => scopeKey(n) === scopeKey(scope)).sort((a, b) => a.order - b.order));
  }
  /** All stored annotations are pending drafts in the attachment-based flow. */
  drafts(scope: Scope): Annotation[] { return this.list(scope); }
  batchId(scope: Scope): string | undefined { return this.state.batchIds[scopeKey(scope)]; }
  attachmentRevision(scope: Scope): number { return this.state.attachmentRevisions[scopeKey(scope)] ?? 0; }
  /** The exact text the aggregate attachment must carry for the current drafts. */
  submissionText(scope: Scope): string | undefined {
    const notes = this.drafts(scope), batchId = this.batchId(scope);
    if (!notes.length || !batchId) return undefined;
    return formatSubmission('', notes, batchId);
  }
  add(scope: Scope, anchor: Anchor, question: string): Annotation {
    if (!question.trim()) throw new Error('请输入批注问题。');
    // D-CA-01: enforce the same anchor invariants at the write boundary that the loader
    // checks (non-negative integers, end > start), so a single malformed direct RPC can
    // never persist a note that bricks the whole scope's draft storage on the next load.
    if (!Number.isInteger(anchor.start) || anchor.start < 0 || !Number.isInteger(anchor.end) || anchor.end <= anchor.start) {
      throw new Error('批注锚点无效：起始与结束偏移必须为非负整数，且结束偏移必须大于起始偏移。');
    }
    const key = scopeKey(scope);
    const note: Annotation = { ...scope, anchor: clone(anchor), question: question.trim(), id: this.id(),
      order: this.list(scope).reduce((n, a) => Math.max(n, a.order), 0) + 1, revision: 1, createdAt: this.now(), updatedAt: this.now() };
    this.commit({ ...this.state, notes: [...this.state.notes, note],
      batchIds: { ...this.state.batchIds, [key]: this.state.batchIds[key] ?? this.id() },
      attachmentRevisions: { ...this.state.attachmentRevisions, [key]: this.attachmentRevision(scope) + 1 } });
    return clone(note);
  }
  update(scope: Scope, id: string, revision: number, question: string): Annotation {
    const note = this.require(scope, id, revision);
    if (!question.trim()) throw new Error('请输入批注问题。');
    const next: Annotation = { ...note, revision: revision + 1, question: question.trim(), updatedAt: this.now() };
    this.commit(this.withRevision(scope, { ...this.state, notes: this.state.notes.map(n => n.id === id ? next : n) }));
    return clone(next);
  }
  remove(scope: Scope, id: string, revision: number): void {
    this.require(scope, id, revision);
    const notes = this.state.notes.filter(n => n.id !== id);
    const key = scopeKey(scope);
    const batchIds = { ...this.state.batchIds };
    if (!notes.some(n => scopeKey(n) === key)) delete batchIds[key];
    this.commit(this.withRevision(scope, { ...this.state, notes, batchIds }));
  }
  /** Drop every draft of one scope, e.g. after the user removed the aggregate attachment. */
  clear(scope: Scope): void {
    const key = scopeKey(scope);
    if (!this.state.notes.some(n => scopeKey(n) === key)) return;
    const batchIds = { ...this.state.batchIds }; delete batchIds[key];
    this.commit(this.withRevision(scope, { ...this.state, notes: this.state.notes.filter(n => scopeKey(n) !== key), batchIds }));
  }
  private withRevision(scope: Scope, state: State): State {
    const key = scopeKey(scope);
    return { ...state, attachmentRevisions: { ...state.attachmentRevisions, [key]: this.attachmentRevision(scope) + 1 } };
  }
  private require(scope: Scope, id: string, revision: number): Annotation {
    const note = this.list(scope).find(n => n.id === id);
    if (!note || note.revision !== revision) throw new Error('批注已改变，请重新打开后调整。'); return note;
  }
  private commit(state: State): void {
    if (this.disk.read() !== this.lastRaw) throw new Error('另一个窗口已更新批注，请稍后重新打开后调整。');
    const raw = JSON.stringify(state); this.disk.write(raw); this.lastRaw = raw; this.state = state;
  }
}
