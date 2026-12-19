import type { PluginPaseoApi } from "@getpaseo/plugin/client";

/**
 * 目标胶囊实时执行字段观察（派单 58 §3.1 客户端降级口径）。
 *
 * useAgent 投影只含 status/backgroundWork（contracts.d.ts:81-110），拿不到
 * waitingOn/localWaitingOn/nextTurnPending。本 store 复用官方 usePaseo().agents.list({subscribe})
 * 观察的 agent_update upsert（全量 AgentSnapshotPayload）实时补齐这三字段，喂给与服务端
 * 同一个 deriveGoalRuntime。绿色/蓝色仍只由实时快照证明，铁律不破。
 *
 * 观察不可用（旧宿主/注入失败）时静默降级：get 返回 null，胶囊蓝色只能由 backgroundWork 证明。
 * 每个 contribute 实例一个 store（桌面同窗多宿主隔离），cleanup 释放观察。
 */

export interface GoalLiveFields {
  waitingOn?: number;
  localWaitingOn?: number;
  nextTurnPending?: boolean;
}

export interface GoalLiveStore {
  get(agentId: string): GoalLiveFields | null;
  start(): Promise<void>;
  stop(): void;
}

interface AgentUpdatePayload {
  kind: "upsert" | "remove";
  agent?: { id?: string; waitingOn?: number; localWaitingOn?: number; nextTurnPending?: boolean };
  agentId?: string;
}

export function createGoalLiveStore(paseo: PluginPaseoApi | null | undefined): GoalLiveStore {
  const fields = new Map<string, GoalLiveFields>();
  let unsub: (() => void) | null = null;
  let release: (() => Promise<void>) | null = null;
  let started = false;
  let stopped = false;

  const apply = (payload: AgentUpdatePayload) => {
    if (payload.kind === "remove") { if (payload.agentId) fields.delete(payload.agentId); return; }
    const agent = payload.agent;
    if (!agent?.id) return;
    fields.set(agent.id, {
      waitingOn: agent.waitingOn,
      localWaitingOn: agent.localWaitingOn,
      nextTurnPending: agent.nextTurnPending,
    });
  };

  return {
    get(agentId) { return fields.get(agentId) ?? null; },
    async start() {
      if (started || stopped || !paseo) return;
      started = true;
      try {
        const result = await paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200 }, subscribe: {} });
        for (const entry of result.entries ?? []) {
          const agent = (entry as { agent?: any }).agent;
          if (agent?.id) apply({ kind: "upsert", agent });
        }
        const subscription = result.subscription;
        if (!subscription) return;
        release = () => subscription.release();
        unsub = subscription.subscribe({
          snapshot: (snap: any) => { for (const entry of snap?.entries ?? []) apply({ kind: "upsert", agent: (entry as any).agent }); },
          update: (message: any) => { if (message?.type === "agent_update") apply(message.payload); },
        });
      } catch {
        // 观察不可用：静默降级（get 返回 null），绝不编造字段。
      }
    },
    stop() {
      stopped = true;
      unsub?.();
      unsub = null;
      void release?.().catch(() => {});
      release = null;
      fields.clear();
    },
  };
}
