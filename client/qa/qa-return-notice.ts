import { useSyncExternalStore } from "react";

/**
 * R145 回主会话轻提示 store（仅客户端内存，不写盘/不发消息）。
 * 专注页操作成功后若仍有未处理条：写入 {remaining} 并自动 navigation.openAgent 返回主会话；
 * 主会话底部 addChatFooterItem 订阅本 store + 实时 QA metadata，显示「还有 N 条待查看 · 看下一条」。
 */
export interface QaReturnNotice {
  remaining: number;
}

const notices = new Map<string, QaReturnNotice>();
const listeners = new Set<() => void>();

function keyOf(hostId: string, agentId: string): string {
  return `${hostId ?? "web"}\u0000${agentId}`;
}

function emit(): void {
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* 单个订阅方异常不影响其他订阅者 */ }
  }
}

export function setQaReturnNotice(hostId: string, agentId: string, notice: QaReturnNotice): void {
  const key = keyOf(hostId, agentId);
  const existing = notices.get(key);
  if (existing && existing.remaining === notice.remaining) return;
  notices.set(key, { remaining: Math.max(0, Math.trunc(notice.remaining)) });
  emit();
}

export function clearQaReturnNotice(hostId: string, agentId: string): void {
  const key = keyOf(hostId, agentId);
  if (!notices.has(key)) return;
  notices.delete(key);
  emit();
}

export function getQaReturnNotice(hostId: string, agentId: string): QaReturnNotice | null {
  return notices.get(keyOf(hostId, agentId)) ?? null;
}

export function subscribeQaReturnNotice(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function resetQaReturnNoticesForTests(): void {
  notices.clear();
  emit();
}

export function useQaReturnNotice(hostId: string, agentId: string): QaReturnNotice | null {
  return useSyncExternalStore(
    subscribeQaReturnNotice,
    () => getQaReturnNotice(hostId, agentId),
    () => getQaReturnNotice(hostId, agentId),
  );
}
