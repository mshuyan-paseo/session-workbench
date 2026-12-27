import { useSyncExternalStore } from "react";

/**
 * R50 未提交草稿客户端运行时内存 Map：键 `${hostId}:${agentId}:${cardId}`。
 * 严禁使用任何浏览器持久化存储 / DOM 存储（跨平台 UI 契约）；关闭抽屉再打开不丢，
 * 仅在提交成功、卡片被撤回/过期或会话归档时清理（由 pruneChoiceDrafts 统一执行）。
 */
export interface ChoiceDraft {
  selectedIds: string[];
  /** text 模式的主回答输入框内容。 */
  text: string;
  /** multi/single 模式可选补充说明输入框内容。 */
  note: string;
  /**
   * R174 r2: locally toggled non-primary business secondary action (e.g. revise_only). Null means the card's
   * default primary confirm action is the pending draft choice. This is draft state only — never an RPC.
   */
  selectedSecondaryActionId: string | null;
  /** 草稿所属卡片内容签名（同 cardId 被重建/换模式时自动作废旧草稿）。 */
  signature: string;
  /**
   * R191 F-02：用户是否显式交互过此卡（点选/取消选项、输入备注/回答、点快捷推荐、切换业务次动作）。
   * 仅由 defaultChecked 预选但未触碰的默认草稿为 false：只发底栏追问/批注/图片时不得顺手带走该卡；
   * 底栏无追问内容直接点发送时仍保留一键确认默认卡。
   */
  touched?: boolean;
}

const drafts = new Map<string, ChoiceDraft>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

export function choiceDraftKey(hostId: string, agentId: string, cardId: string): string {
  return `${hostId}:${agentId}:${cardId}`;
}

export function defaultChoiceDraft(mode: string | undefined, items: ReadonlyArray<{ id: string; defaultChecked?: boolean }>, signature = ""): ChoiceDraft {
  let selectedIds: string[] = [];
  if (mode === "single") {
    const first = items.find(item => item.defaultChecked === true);
    selectedIds = first ? [first.id] : [];
  } else if (!mode || mode === "multi") {
    selectedIds = items.filter(item => item.defaultChecked === true).map(item => item.id);
  }
  return { selectedIds, text: "", note: "", selectedSecondaryActionId: null, signature, touched: false };
}

export function subscribeChoiceDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getChoiceDraft(key: string): ChoiceDraft | undefined {
  return drafts.get(key);
}

function sameDraft(a: ChoiceDraft, b: ChoiceDraft): boolean {
  if (a === b) return true;
  if (a.selectedIds.length !== b.selectedIds.length) return false;
  for (let i = 0; i < a.selectedIds.length; i += 1) if (a.selectedIds[i] !== b.selectedIds[i]) return false;
  return a.text === b.text && a.note === b.note && (a.selectedSecondaryActionId ?? null) === (b.selectedSecondaryActionId ?? null) && a.signature === b.signature && Boolean(a.touched) === Boolean(b.touched);
}

export function setChoiceDraft(key: string, draft: ChoiceDraft): void {
  const previous = drafts.get(key);
  if (previous && sameDraft(previous, draft)) return;
  drafts.set(key, {
    selectedIds: [...draft.selectedIds],
    text: draft.text,
    note: draft.note,
    selectedSecondaryActionId: draft.selectedSecondaryActionId ?? null,
    signature: draft.signature,
    touched: Boolean(draft.touched),
  });
  emit();
}

export function updateChoiceDraft(key: string, base: ChoiceDraft, updater: (current: ChoiceDraft) => ChoiceDraft): void {
  const current = drafts.get(key) ?? base;
  setChoiceDraft(key, updater(current));
}

export function clearChoiceDraft(key: string): void {
  if (drafts.delete(key)) emit();
}

export function clearChoiceDraftsForAgent(hostId: string, agentId: string): void {
  const prefix = `${hostId}:${agentId}:`;
  let changed = false;
  for (const key of [...drafts.keys()]) {
    if (key.startsWith(prefix)) { drafts.delete(key); changed = true; }
  }
  if (changed) emit();
}

/** 只清理已不可能再作答的卡：提交已记录（发送中 pending/已送达/发送失败）、撤回/已解决、过期或会话归档。 */
export function pruneChoiceDrafts(
  hostId: string,
  agentId: string,
  doc: { archivedAt: number | null; cards: Readonly<Record<string, { submission: unknown; resolved?: unknown; expiresAt: number }>> } | null,
  now: number,
): void {
  if (!doc) return;
  const prefix = `${hostId}:${agentId}:`;
  let changed = false;
  for (const key of [...drafts.keys()]) {
    if (!key.startsWith(prefix)) continue;
    const cardId = key.slice(prefix.length);
    const card = doc.cards[cardId];
    const stale = doc.archivedAt !== null
      || !card
      || card.submission !== null
      || card.resolved != null
      || !(card.expiresAt > now);
    if (stale) { drafts.delete(key); changed = true; }
  }
  if (changed) emit();
}

/** 仅测试/诊断读取，不暴露任何存储键到 DOM 存储。 */
export function listChoiceDraftKeys(): string[] {
  return [...drafts.keys()];
}

export function useChoiceDraft(key: string): ChoiceDraft | undefined {
  return useSyncExternalStore(
    subscribeChoiceDrafts,
    () => drafts.get(key),
    () => drafts.get(key),
  );
}
