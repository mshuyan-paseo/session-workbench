import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import { CHOICES_METADATA_KEY, summarizePendingChoices } from "../../shared/choices.ts";

/**
 * 目标胶囊实时执行字段观察（派单 58 §3.1 客户端降级口径）。
 *
 * useAgent 投影只含 status/backgroundWork（contracts.d.ts:81-110），拿不到
 * waitingOn/localWaitingOn/nextTurnPending。本 store 复用官方 usePaseo().agents.list({subscribe})
 * 观察的 agent_update upsert（全量 AgentSnapshotPayload）实时补齐这三字段，喂给与服务端
 * 同一个 deriveGoalRuntime。绿色/蓝色仍只由实时快照证明，铁律不破。
 *
 * 返工 1 §2：标准外部 store —— subscribe(listener) + getSnapshot(agentId)，同一 agentId
 * 值未变化时返回同一引用；客户端经 useSyncExternalStore 读取，store 更新即通知 React，
 * 不再依赖碰巧的 useAgent 重渲染。只在值真正变化时通知订阅者。
 *
 * 观察不可用（旧宿主/注入失败）时静默降级：getSnapshot 返回 null，胶囊按等待字段未知规则处理。
 * 每个 contribute 实例一个 store（桌面同窗多宿主隔离），cleanup 释放观察。
 */

export interface GoalLiveFields {
  waitingOn?: number;
  localWaitingOn?: number;
  nextTurnPending?: boolean;
  /** 派单 143-B：未处理的权限请求/显式确认数量（宿主完整快照 pendingPermissions）。 */
  pendingPermissions?: number;
  /** 派单 196：全量快照携带的 agent.metadata（供与 useAgent 投影合并重算待确认卡片状态）。 */
  metadata?: Readonly<Record<string, unknown>> | null;
  /** 派单 196：经唯一权威 summarizePendingChoices(metadata?.[CHOICES_METADATA_KEY], now) 派生的待确认数量。 */
  pendingChoicesCount?: number;
  /** 派单 196：最早到期待确认卡 expiresAt；无则 null。 */
  pendingChoicesEarliestExpiresAt?: number | null;
}

export interface GoalLiveStore {
  /** 兼容旧读法（等价 getSnapshot）。 */
  get(agentId: string): GoalLiveFields | null;
  getSnapshot(agentId: string): GoalLiveFields | null;
  subscribe(listener: () => void): () => void;
  start(): Promise<void>;
  stop(): void;
}

/** store 缺省时的空外部 store（订阅无操作、快照恒 null），保证 hook 顺序稳定。 */
export const EMPTY_GOAL_LIVE_STORE: GoalLiveStore = {
  get: () => null,
  getSnapshot: () => null,
  subscribe: () => () => {},
  start: async () => {},
  stop: () => {},
};

interface AgentUpdatePayload {
  kind: "upsert" | "remove";
  agent?: {
    id?: string;
    waitingOn?: number;
    localWaitingOn?: number;
    nextTurnPending?: boolean;
    pendingPermissions?: unknown;
    metadata?: unknown;
  };
  agentId?: string;
}

function metadataRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : null;
}

/** 仅比较本模块关心的待确认元数据内容，内容一致的新对象更新不触发无谓通知。 */
function choicesSignature(metadata: Readonly<Record<string, unknown>> | null | undefined): string {
  try {
    const raw = metadata?.[CHOICES_METADATA_KEY];
    return raw === undefined ? "" : (JSON.stringify(raw) ?? "");
  } catch {
    return "";
  }
}

function sameFields(a: GoalLiveFields | null, b: GoalLiveFields | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.waitingOn === b.waitingOn && a.localWaitingOn === b.localWaitingOn && a.nextTurnPending === b.nextTurnPending && a.pendingPermissions === b.pendingPermissions
    && (a.metadata != null) === (b.metadata != null)
    && choicesSignature(a.metadata) === choicesSignature(b.metadata);
}

export function createGoalLiveStore(paseo: PluginPaseoApi | null | undefined): GoalLiveStore {
  const fields = new Map<string, GoalLiveFields>();
  const listeners = new Set<() => void>();
  let unsub: (() => void) | null = null;
  let release: (() => Promise<void>) | null = null;
  let started = false;
  let stopped = false;

  const notify = () => { for (const listener of [...listeners]) listener(); };

  const apply = (payload: AgentUpdatePayload) => {
    if (payload.kind === "remove") {
      if (payload.agentId && fields.delete(payload.agentId)) notify();
      return;
    }
    const agent = payload.agent;
    if (!agent?.id) return;
    const prev = fields.get(agent.id) ?? null;
    const incomingMetadata = metadataRecord(agent.metadata);
    // 优先最新有效数据：部分 upsert 未携带 metadata 时保留既有有效元数据，不丢失待确认状态。
    const metadata = incomingMetadata ?? prev?.metadata ?? null;
    const pendingChoices = summarizePendingChoices(metadata?.[CHOICES_METADATA_KEY], Date.now());
    const next: GoalLiveFields = {
      waitingOn: agent.waitingOn,
      localWaitingOn: agent.localWaitingOn,
      nextTurnPending: agent.nextTurnPending,
      ...(metadata !== null
        ? {
            metadata,
            pendingChoicesCount: pendingChoices.count,
            pendingChoicesEarliestExpiresAt: pendingChoices.earliestExpiresAt,
          }
        : {}),
    };
    if (Array.isArray(agent.pendingPermissions)) next.pendingPermissions = agent.pendingPermissions.length;
    else if (typeof agent.pendingPermissions === "number") next.pendingPermissions = agent.pendingPermissions;
    if (sameFields(prev, next)) return; // 值未变化：保持同一引用，不通知。
    fields.set(agent.id, next);
    notify();
  };

  return {
    get(agentId) { return fields.get(agentId) ?? null; },
    getSnapshot(agentId) { return fields.get(agentId) ?? null; },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async start() {
      if (started || stopped || !paseo) return;
      started = true;
      try {
        const result = await paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200 }, subscribe: {} });
        const subscription = result.subscription;
        // SW-06：await 期间已 stop 则立刻释放订阅句柄，防止泄漏且绝不写入已清空状态。
        if (stopped) {
          void subscription?.release().catch(() => {});
          return;
        }
        for (const entry of result.entries ?? []) {
          const agent = (entry as { agent?: any }).agent;
          if (agent?.id) apply({ kind: "upsert", agent });
        }
        if (!subscription) return;
        release = () => subscription.release();
        unsub = subscription.subscribe({
          snapshot: (snap: any) => { for (const entry of snap?.entries ?? []) apply({ kind: "upsert", agent: (entry as any).agent }); },
          update: (message: any) => { if (message?.type === "agent_update") apply(message.payload); },
        });
      } catch {
        // 观察不可用：静默降级（getSnapshot 返回 null），绝不编造字段。
      }
    },
    stop() {
      stopped = true;
      unsub?.();
      unsub = null;
      void release?.().catch(() => {});
      release = null;
      fields.clear();
      listeners.clear();
    },
  };
}
