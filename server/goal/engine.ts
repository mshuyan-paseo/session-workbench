import { randomUUID } from "node:crypto";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  GOAL_METADATA_KEY,
  goalDocSchema,
  goalVisible,
  newGoalDoc,
  type GoalControlInput,
  type GoalControlOutput,
  type GoalDoc,
} from "../../shared/goal/contracts.ts";
import { detectGoalMarker, parseGoalCommand, type GoalCommand } from "../../shared/goal/parse.ts";
import {
  buildGoalContinuationMessage,
  buildGoalExitMessage,
  buildGoalModePrompt,
  buildGoalRelayMessage,
  buildGoalStartMessage,
  buildGoalUpdateMessage,
} from "../../shared/goal/prompt.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import type { MetadataTransactionManager } from "../metadata-tx.ts";
import { createGoalTools } from "./tools.ts";

/**
 * 跨 Provider 会话目标引擎。
 *
 * 职责：
 *   - agent.turn.before / agent.turn.after 识别 /goal 与 /goal clear|cancel；
 *   - agent.open.before 向交互根会话注入目标模式权威规则与完成/取消工具；
 *   - Provider 切换后短延迟检查空闲并接力续跑；同 Provider 切模型/非原生
 *     Provider 的回合完成后通用续跑；原生 antigravity 同段不与其 Stop hook 抢跑；
 *   - 切号重启/会话重开（同 Provider agent.open.before reason resume/create）：
 *     agy 原生 /goal Stop hook 随重启丢失（本地会话 DB 无独立持久化），立即清空
 *     nativeGoalProvider，由插件接管接力与回合续跑（2026-12-20 线上实测）；
 *   - 等待活跃子会话/后台工作时绝不续跑；canceled/failed 回合绝不续跑；
 *   - 达到 maxContinuations 自动停止续跑；
 *   - 所有 send 携带唯一 messageId（agentId + action + revision/turnId + 随机后缀），
 *     绝不触发 Paseo 0.22.0 agent_request_key_conflict；
 *   - 后台 Promise 统一捕获 + 脱敏记录，dispose 取消全部定时器，零 unhandledRejection。
 */

/** 引擎所需的最小代理快照面（真实 PaseoAgent 结构满足）。 */
export interface GoalAgentSnapshot {
  provider: string;
  model: string | null;
  status: string;
  metadata?: Readonly<Record<string, unknown>> | null;
  backgroundWork?: { count: number } | null;
  nextTurnPending?: boolean;
  /** 等待子会话回调数（含跨主机远程子会话）；等待时 status 仍可为 idle（0.22.0 agent-projections 契约）。 */
  waitingOn?: number;
  localWaitingOn?: number;
}

export interface GoalTimelineEntry {
  turnId?: string | null;
  item?: { type?: string; text?: unknown } | null;
}

/** 引擎所需的最小官方 PaseoApi 面（真实 PaseoApi 结构满足，方法双变）。 */
export interface GoalPaseoApi {
  agents: {
    ref(agentId: string): {
      refresh(): Promise<{ agent: GoalAgentSnapshot | null } | null>;
      send(text: string, options?: { messageId?: string; activeTurnBehavior?: string }): Promise<void>;
      setMetadata(patch: Record<string, unknown>): Promise<void>;
      timeline: {
        refetch(options: { direction: "tail"; limit: number; wholeTurns: true }): Promise<{ entries?: readonly GoalTimelineEntry[] | null } | null>;
      };
    };
    list(options: {
      filter: { labels: Record<string, string>; includeBackground?: boolean };
      page?: { limit: number };
    }): Promise<{ entries: ReadonlyArray<{ agent: { status: string } }>; pageInfo: { hasMore: boolean; nextCursor?: string | null } }>;
  };
}

export interface GoalClock {
  now(): number;
  setTimer(callback: () => void, ms: number): number;
  clearTimer(handle: number): void;
}

const realClock: GoalClock = {
  now: () => Date.now(),
  setTimer: (callback, ms) => setTimeout(callback, ms) as unknown as number,
  clearTimer: handle => clearTimeout(handle),
};

export interface GoalEngineOptions {
  tx: MetadataTransactionManager;
  paseo?: GoalPaseoApi;
  clock?: GoalClock;
  nonce?: () => string;
  log?: (message: string) => void;
  /** Provider 切换后的接力检查延迟（默认 1500ms，可注入时钟单测）。 */
  continuationDelayMs?: number;
}

/** 解析 metadata 中的目标文档：损坏/归属不符一律按无目标处理（读路径 fail-closed 隐藏）。 */
export function parseGoalDoc(metadata: Readonly<Record<string, unknown>> | null | undefined, agentId: string): GoalDoc | null {
  const raw = metadata?.[GOAL_METADATA_KEY];
  if (raw === undefined || raw === null) return null;
  const parsed = goalDocSchema.safeParse(raw);
  if (!parsed.success || parsed.data.agentId !== agentId) return null;
  return parsed.data;
}

/** 本轮 user_message 文本（tail wholeTurns 页内最后一条）。 */
export function lastUserMessageText(entries: readonly GoalTimelineEntry[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const item = entries[index]?.item;
    if (item?.type === "user_message" && typeof item.text === "string") return item.text;
  }
  return null;
}

export class GoalEngine {
  private options: GoalEngineOptions;
  private paseo: GoalPaseoApi | undefined;
  private clock: GoalClock;
  private nonce: () => string;
  private log: (message: string) => void;
  private delayMs: number;
  private disposed = false;
  private relayTimers = new Map<string, number>();
  private inFlight = new Set<string>();
  /** 原生 /goal 段之后是否发生过重开/切换：重开后插件接管续跑。 */
  private reopened = new Set<string>();
  private background = new Set<Promise<unknown>>();

  constructor(options: GoalEngineOptions) {
    this.options = options;
    this.paseo = options.paseo;
    this.clock = options.clock ?? realClock;
    this.nonce = options.nonce ?? (() => randomUUID().slice(0, 8));
    this.log = options.log ?? (() => {});
    this.delayMs = options.continuationDelayMs ?? 1500;
  }

  /** 首个宿主上下文绑定；后续幂等忽略。 */
  bind(paseo: GoalPaseoApi): void {
    if (!this.paseo) this.paseo = paseo;
  }

  private api(): GoalPaseoApi {
    if (!this.paseo) throw new Error("目标引擎尚未绑定宿主上下文");
    return this.paseo;
  }

  /** 跟踪后台 Promise：统一捕获，dispose 时等待落定，零 unhandledRejection。 */
  private track(work: Promise<unknown>): void {
    const settled = work.catch(() => {});
    this.background.add(settled);
    void settled.then(() => { this.background.delete(settled); });
  }

  private fail(scope: string, error: unknown): void {
    this.log(`[session-workbench] 目标引擎${scope}失败（非致命）：${sanitizeText(error)}`);
  }

  /** 权威新鲜读目标（只读，不入事务队列）。 */
  async readGoal(agentId: string): Promise<GoalDoc | null> {
    const snapshot = await this.api().agents.ref(agentId).refresh();
    return parseGoalDoc(snapshot?.agent?.metadata, agentId);
  }

  private async sendGoal(agentId: string, text: string, action: string, ref: string): Promise<void> {
    const messageId = `session-workbench:${action}:${agentId}:${ref}:${this.nonce()}`;
    await this.api().agents.ref(agentId).send(text, { messageId, activeTurnBehavior: "steer" });
  }

  private cancelRelay(agentId: string): void {
    const timer = this.relayTimers.get(agentId);
    if (timer !== undefined) {
      this.clock.clearTimer(timer);
      this.relayTimers.delete(agentId);
    }
  }

  // ---- 控制 RPC（面板 / Command Center / 工具共用） ----

  async control(input: GoalControlInput): Promise<GoalControlOutput> {
    if (this.disposed) throw new Error("会话工作台插件已停止");
    const agentId = input.agentId;
    if (input.action === "get") return { goal: await this.readGoal(agentId) };

    if (input.action === "set") {
      const doc = await this.options.tx.run(agentId, async tx => {
        const snapshot = await tx.refresh();
        const existing = parseGoalDoc(snapshot?.agent?.metadata, agentId);
        const now = this.clock.now();
        const next: GoalDoc = {
          ...(existing ?? newGoalDoc(agentId, input.text, now)),
          text: input.text,
          active: true,
          status: "active",
          archivedAt: null,
          revision: existing ? existing.revision + 1 : 1,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          continuationCount: 0,
          lastContinuedTurnId: null,
          nativeGoalProvider: null,
          lastActiveProvider: snapshot?.agent?.provider ?? existing?.lastActiveProvider ?? null,
          lastActiveModel: snapshot?.agent?.model ?? null,
        };
        await tx.write({ [GOAL_METADATA_KEY]: next });
        return next;
      });
      this.reopened.delete(agentId);
      this.cancelRelay(agentId);
      // 界面默认勾选「保存后立即通知会话按新目标执行」：notify === true 时发送启动通知，
      // 让空闲会话的新建目标立即生效；缺省/false 仅保存胶囊。发送失败与 update 同语义。
      if (input.notify === true) {
        try {
          await this.sendGoal(agentId, buildGoalStartMessage(doc), "goal-set", String(doc.revision));
        } catch (error) {
          throw new Error(`目标已保存，但通知发送失败：${sanitizeText(error)}`);
        }
      }
      return { goal: doc };
    }

    if (input.action === "update") {
      const doc = await this.options.tx.run(agentId, async tx => {
        const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
        if (!existing) throw new Error(`会话 ${agentId} 没有会话目标，无法编辑`);
        const next: GoalDoc = { ...existing, text: input.text, revision: existing.revision + 1, active: true, status: "active", archivedAt: null, updatedAt: this.clock.now() };
        await tx.write({ [GOAL_METADATA_KEY]: next });
        return next;
      });
      // 默认发送权威变更通知；关闭开关则只更新胶囊。发送失败向上报错（目标已保存）。
      if (input.notify !== false) {
        try {
          await this.sendGoal(agentId, buildGoalUpdateMessage(doc), "goal-update", String(doc.revision));
        } catch (error) {
          throw new Error(`目标已保存，但变更通知发送失败：${sanitizeText(error)}`);
        }
      }
      return { goal: doc };
    }

    // delete / complete / cancel：关闭目标并取消待发续跑。
    const status = input.action === "delete" ? "deleted" : input.action === "complete" ? "completed" : "cancelled";
    const doc = await this.closeGoal(agentId, status);
    if (input.action === "delete" && doc) {
      const snapshot = await this.api().agents.ref(agentId).refresh();
      if (snapshot?.agent?.status === "running") {
        await this.sendGoal(agentId, buildGoalExitMessage(), "goal-exit", String(doc.revision));
      }
    }
    return { goal: doc };
  }

  /** 关闭目标（幂等）：写状态、取消续跑定时器；无目标时返回 null。 */
  private async closeGoal(agentId: string, status: "completed" | "cancelled" | "deleted"): Promise<GoalDoc | null> {
    const doc = await this.options.tx.run(agentId, async tx => {
      const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!existing) return null;
      if (!existing.active && existing.status === status) return existing;
      const next: GoalDoc = { ...existing, active: false, status, updatedAt: this.clock.now() };
      await tx.write({ [GOAL_METADATA_KEY]: next });
      return next;
    });
    this.cancelRelay(agentId);
    return doc;
  }

  // ---- /goal 命令应用（turn.before 与 turn.after 共用，幂等） ----

  private async applyCommand(agentId: string, command: GoalCommand, provider: string, model: string | null): Promise<void> {
    if (command.kind === "clear") {
      await this.closeGoal(agentId, "cancelled");
      return;
    }
    await this.options.tx.run(agentId, async tx => {
      const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      const now = this.clock.now();
      // 同一目标已激活：只同步 Provider/模型跟踪，不重复 bump revision。
      if (existing && existing.active && existing.archivedAt === null && existing.text === command.text) {
        if (existing.lastActiveProvider !== provider || existing.lastActiveModel !== model) {
          await tx.write({ [GOAL_METADATA_KEY]: { ...existing, lastActiveProvider: provider, lastActiveModel: model, updatedAt: now } });
        }
        return;
      }
      const next: GoalDoc = {
        ...(existing ?? newGoalDoc(agentId, command.text, now)),
        text: command.text,
        active: true,
        status: "active",
        archivedAt: null,
        revision: existing ? existing.revision + 1 : 1,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        continuationCount: 0,
        lastContinuedTurnId: null,
        lastActiveProvider: provider,
        lastActiveModel: model,
        nativeGoalProvider: provider === "antigravity" ? "antigravity" : null,
      };
      await tx.write({ [GOAL_METADATA_KEY]: next });
    });
    // 新的 /goal 段开始：清除重开标记（原生段内不抢跑）。
    this.reopened.delete(agentId);
    this.cancelRelay(agentId);
  }

  /** 读取本轮 tail wholeTurns 时间线页；turnId 为 null 时不做归属过滤。 */
  private async turnEntries(agentId: string, turnId: string | null): Promise<readonly GoalTimelineEntry[]> {
    const page = await this.api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const entries = page?.entries ?? [];
    return turnId === null ? entries : entries.filter(entry => entry.turnId === turnId);
  }

  // ---- 生命周期钩子 ----

  async onTurnBefore(event: { agent: { id: string; provider: string }; turnId: string | null }): Promise<void> {
    if (this.disposed) return;
    try {
      const entries = await this.turnEntries(event.agent.id, event.turnId);
      const text = lastUserMessageText(entries);
      const command = text === null ? null : parseGoalCommand(text);
      if (!command) return;
      const snapshot = await this.api().agents.ref(event.agent.id).refresh();
      await this.applyCommand(event.agent.id, command, event.agent.provider, snapshot?.agent?.model ?? null);
    } catch (error) {
      this.fail("回合前处理", error);
    }
  }

  async onTurnAfter(event: { agent: { id: string; provider: string }; turnId: string | null; outcome: { kind: string } }): Promise<void> {
    if (this.disposed) return;
    try {
      const agentId = event.agent.id;
      const entries = await this.turnEntries(agentId, event.turnId);
      // /goal 识别（与 turn.before 幂等：同文本已激活时不重复 bump）。
      const text = lastUserMessageText(entries);
      const command = text === null ? null : parseGoalCommand(text);
      if (command) {
        const snapshot = await this.api().agents.ref(agentId).refresh();
        await this.applyCommand(agentId, command, event.agent.provider, snapshot?.agent?.model ?? null);
      }
      // 完成/取消标记：仅在非代码正文中识别（代码块/行内代码引用不误关闭），
      // 命中立即关闭目标并隐藏胶囊。
      const assistantText = entries
        .filter(entry => entry.item?.type === "assistant_message" && typeof entry.item.text === "string")
        .map(entry => entry.item!.text as string)
        .join("\n");
      const marker = detectGoalMarker(assistantText);
      if (marker === "complete") {
        await this.closeGoal(agentId, "completed");
        return;
      }
      if (marker === "cancelled") {
        await this.closeGoal(agentId, "cancelled");
        return;
      }
      // 绝不因用户手动 Stop（canceled）或失败（failed）盲目续跑。
      if (event.outcome.kind !== "completed") return;
      await this.maybeContinue(agentId, event.agent.provider, event.turnId);
    } catch (error) {
      this.fail("回合后处理", error);
    }
  }

  /** agent.open.before：注入权威规则与工具；检测真实 Provider 切换并安排接力。 */
  onOpenBefore(request: PluginSessionOpenRequest): PluginSessionOpenRequest | undefined {
    if (this.disposed) return undefined;
    if (request.background || request.purpose !== "interactive") return undefined;
    const parentLabel = request.labels?.["paseo.parent-agent-id"];
    if (typeof parentLabel === "string" && parentLabel.trim().length > 0) return undefined;
    const goal = parseGoalDoc(request.metadata, request.agentId);
    if (!goalVisible(goal)) return undefined;

    // 任何重开都打破原生 /goal 同段假设：插件接管后续续跑。
    this.reopened.add(request.agentId);

    const providerChanged = goal.lastActiveProvider !== null && request.provider !== goal.lastActiveProvider;
    // 切号重启/会话重开（2026-12-20 线上实测）：agy 本地会话 DB 无独立 /goal 持久化表，
    // 原生 /goal Stop hook 存于进程内存，随 antigravity-accounts 切号 server restart 丢失。
    // 同 Provider 的 resume/create 重开与真实 Provider 切换一样：立即清空 nativeGoalProvider，
    // 由插件接管短延迟空闲接力检查与 agent.turn.after 回合续跑。
    const reopenedSession = request.reason === "resume" || request.reason === "create";
    if (providerChanged || reopenedSession) {
      // 钩子内绝不 await 对正在打开的代理的写入（会等待 open 完成而超时）：
      // 记录待接力状态异步落盘，失败只记脱敏日志。
      this.track(this.options.tx.run(request.agentId, async tx => {
        const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, request.agentId);
        if (!fresh || !fresh.active) return;
        await tx.write({
          [GOAL_METADATA_KEY]: {
            ...fresh,
            lastActiveProvider: request.provider,
            nativeGoalProvider: null,
            updatedAt: this.clock.now(),
          },
        });
      }).catch(error => this.fail("接力状态记录", error)));
      this.scheduleRelay(request.agentId);
    }

    const capabilities = request.capabilities;
    const disabled = new Set(capabilities?.disabledTools ?? []);
    const tools = capabilities?.tools === false ? [] : createGoalTools(this).filter(tool => !disabled.has(tool.name));
    const prompt = capabilities?.appendSystemPrompt === false
      ? undefined
      : buildGoalModePrompt(goal, tools.map(tool => tool.name));
    if (!tools.length && !prompt) return undefined;
    return {
      ...request,
      tools: [...request.tools, ...tools],
      ...(prompt ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), prompt] } : {}),
    };
  }

  /** 会话归档：目标文档打归档标记，胶囊隐藏（数据保留）。 */
  async archive(agentId: string): Promise<void> {
    if (this.disposed) return;
    await this.options.tx.run(agentId, async tx => {
      const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (existing && existing.archivedAt === null) {
        await tx.write({ [GOAL_METADATA_KEY]: { ...existing, archivedAt: this.clock.now() } });
      }
    });
    this.cancelRelay(agentId);
  }

  // ---- 续跑引擎 ----

  private scheduleRelay(agentId: string): void {
    if (this.disposed) return;
    this.cancelRelay(agentId);
    const timer = this.clock.setTimer(() => {
      this.relayTimers.delete(agentId);
      this.track(this.relay(agentId).catch(error => this.fail("接力续跑", error)));
    }, this.delayMs);
    this.relayTimers.set(agentId, timer);
  }

  /** 是否存在活跃子会话或后台工作（保守判定：读不全/读失败一律视为有，绝不催促）。 */
  private async hasActiveWork(agentId: string, snapshot: GoalAgentSnapshot): Promise<boolean> {
    // 真实 Paseo 0.22.0 agent-projections：等待远程（或本机）子会话回调时 status 仍 idle、
    // backgroundWork 为空、本机 agents.list 查不到远程子会话；waitingOn/localWaitingOn 才是权威。
    if ((snapshot.waitingOn ?? 0) > 0 || (snapshot.localWaitingOn ?? 0) > 0) return true;
    if ((snapshot.backgroundWork?.count ?? 0) > 0) return true;
    try {
      const result = await this.api().agents.list({
        filter: { labels: { "paseo.parent-agent-id": agentId }, includeBackground: true },
        page: { limit: 200 },
      });
      if (result.pageInfo.hasMore) return true;
      return result.entries.some(({ agent }) => agent.status === "running" || agent.status === "initializing");
    } catch {
      return true;
    }
  }

  /** Provider 切换后的空闲接力：目标仍 active、会话 idle、无等待工作时发送接力指令。 */
  private async relay(agentId: string): Promise<void> {
    if (this.disposed || this.inFlight.has(agentId)) return;
    const snapshot = await this.api().agents.ref(agentId).refresh();
    const snap = snapshot?.agent;
    if (!snap || snap.status !== "idle" || snap.nextTurnPending) return;
    const goal = await this.readGoal(agentId);
    if (!goalVisible(goal)) return;
    if (goal.continuationCount >= goal.maxContinuations) return;
    if (await this.hasActiveWork(agentId, snap)) return;
    this.inFlight.add(agentId);
    try {
      await this.sendGoal(agentId, buildGoalRelayMessage(goal), "goal-relay", String(goal.revision));
      await this.options.tx.run(agentId, async tx => {
        const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
        if (!fresh || !fresh.active) return;
        await tx.write({
          [GOAL_METADATA_KEY]: {
            ...fresh,
            continuationCount: fresh.continuationCount + 1,
            lastActiveProvider: snap.provider,
            lastActiveModel: snap.model,
            updatedAt: this.clock.now(),
          },
        });
      });
    } finally {
      this.inFlight.delete(agentId);
    }
  }

  /** 回合完成后的通用续跑决策与原子计数。 */
  private async maybeContinue(agentId: string, provider: string, turnId: string | null): Promise<void> {
    if (this.disposed || turnId === null || this.inFlight.has(agentId)) return;
    const goal = await this.readGoal(agentId);
    if (!goalVisible(goal)) return;
    if (goal.lastContinuedTurnId === turnId) return;
    if (goal.continuationCount >= goal.maxContinuations) return;
    const snapshot = await this.api().agents.ref(agentId).refresh();
    const snap = snapshot?.agent;
    if (!snap || snap.status !== "idle" || snap.nextTurnPending) return;
    if (await this.hasActiveWork(agentId, snap)) return;
    // 原生 antigravity /goal 同段（Provider/模型未变且未重开）：不与 agy Stop hook 抢跑。
    if (goal.nativeGoalProvider === "antigravity" && provider === "antigravity"
      && snap.model === goal.lastActiveModel && !this.reopened.has(agentId)) return;
    this.inFlight.add(agentId);
    try {
      await this.sendGoal(agentId, buildGoalContinuationMessage(goal, goal.continuationCount + 1), "goal-continue", turnId);
      await this.options.tx.run(agentId, async tx => {
        const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
        if (!fresh || !fresh.active || fresh.lastContinuedTurnId === turnId) return;
        await tx.write({
          [GOAL_METADATA_KEY]: {
            ...fresh,
            continuationCount: fresh.continuationCount + 1,
            lastContinuedTurnId: turnId,
            lastActiveProvider: provider,
            lastActiveModel: snap.model,
            // 插件一旦接管续跑即持续负责该目标后续回合：清空原生段，
            // 否则下一回合模型名相等时会命中“原生同段”条件而静默停跑。
            nativeGoalProvider: null,
            updatedAt: this.clock.now(),
          },
        });
      });
    } finally {
      this.inFlight.delete(agentId);
    }
  }

  /** 取消全部定时器与在途标志，等待后台 Promise 落定。 */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const timer of this.relayTimers.values()) this.clock.clearTimer(timer);
    this.relayTimers.clear();
    await Promise.all([...this.background]);
  }
}