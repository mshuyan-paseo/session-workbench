import { createHash, randomUUID } from "node:crypto";
import type { PluginHookContext, PluginHookPayload } from "@getpaseo/plugin/server";
import {
  ASK_WITHOUT_CARD_GUARD_STATE_KEY,
  ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX,
  appendAskGuardReminder,
  judgeAskWithoutCard,
  listCardIdsCreatedBetween,
  readAskGuardState,
} from "../shared/ask-without-card.ts";
import { listActiveChoiceCardIds, isChildSessionSignals } from "../shared/choices.ts";
import { sanitizeText } from "../shared/sanitize.ts";
import { isAskWithoutCardGuardEnabled, type SessionWorkbenchSettingsState } from "../shared/settings.ts";
import type { MetadataTransactionManager } from "./metadata-tx.ts";

/**
 * R125 提问未发卡守卫（服务端适配层）。
 *
 * 触发面严格限定为顶层交互式会话（非后台、无父会话/worker 等任何子会话信号）。回合结束后：
 *  1. 开关关闭 → 静默（不读时间线、不写状态）；
 *  2. 仅 outcome.kind === "completed" 且 turnId 非空（公开 SDK 规定 turnId 为 null 时无法按回合取回）；
 *  3. 新鲜 agent 快照必须仍是顶层交互式、idle/closed 且无 nextTurnPending；
 *  4. 公开 timeline.refetch({direction:"tail",limit:1,wholeTurns:true}) 只保留 turnId === 本回合的条目；
 *     取本回合最后一条 assistant_message.text，并收集入站 user_message 的 messageId/clientMessageId；
 *  5. createdAt 时间窗：回合开始时刻来自 agent.turn.before 到达时的本地时钟，并与本回合条目
 *     可解析的最早 timestamp 取较早者；结束时刻取 agent.turn.after 检查时时钟。窗口内新建过任何卡
 *     （含已提交/已撤回/已过期）即静默；
 *  6. 当前活跃卡复用 R112 唯一权威 listActiveChoiceCardIds(metadata, now, agentId)；非空即静默；
 *  7. 纯函数 judgeAskWithoutCard 判定命中后在共享 MetadataTransactionManager 事务内新鲜重读并复核
 *     卡片/去重状态，先把去重键持久化进 agent.metadata 独占键，再调用 GoalEngine 的守卫投递出口
 *     （同一 sendGoal → agent.send(queue) → messageId 归属核对通道，不写目标文档、不改 R112 行为）；
 *  8. 守卫自己的提醒消息入站触发的回合按 messageId 识别并静默，同一回合/消息键持久去重，绝不循环唤醒。
 *
 * 任何读取/解析/投递异常都只记脱敏非致命日志，绝不向宿主抛出或影响目标/需求/卡片钩子。
 */

export interface AskGuardSettingsReader {
  read(): Promise<SessionWorkbenchSettingsState>;
}

/** GoalEngine 对外暴露的最小提醒发送面（真实实现见 server/goal/engine.ts sendAskWithoutCardReminder）。 */
export interface AskGuardWakeSender {
  sendAskWithoutCardReminder(agentId: string, text: string, messageId: string): Promise<boolean>;
}

export interface AskWithoutCardGuardOptions {
  tx: MetadataTransactionManager;
  goal: AskGuardWakeSender;
  settings?: AskGuardSettingsReader;
  log?: (line: string) => void;
  now?: () => number;
  nonce?: () => string;
}

interface AskGuardAgentSnapshot {
  id?: string;
  status?: string;
  nextTurnPending?: boolean;
  archived?: unknown;
  archivedAt?: unknown;
  background?: unknown;
  parentAgentId?: unknown;
  parentAgent?: unknown;
  labels?: Readonly<Record<string, unknown>> | null;
  metadata?: Readonly<Record<string, unknown>> | null;
}

interface AskGuardTimelineEntry {
  turnId?: string | null;
  timestamp?: string;
  seqStart?: number;
  item?: {
    type?: string;
    text?: unknown;
    messageId?: unknown;
    clientMessageId?: unknown;
  } | null;
}

function isArchivedSnapshot(snapshot: AskGuardAgentSnapshot | null | undefined): boolean {
  if (!snapshot) return false;
  return snapshot.archived === true || (snapshot.archivedAt !== undefined && snapshot.archivedAt !== null);
}

function isChildOrBackground(signals: { background?: unknown; labels?: Readonly<Record<string, unknown>> | null; parentAgentId?: unknown; parentAgent?: unknown }): boolean {
  if (signals.background === true) return true;
  return isChildSessionSignals({ labels: signals.labels, parentAgentId: signals.parentAgentId, parentAgent: signals.parentAgent });
}

export class AskWithoutCardGuard {
  private readonly tx: MetadataTransactionManager;
  private readonly goal: AskGuardWakeSender;
  private readonly settings: AskGuardSettingsReader | undefined;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly nonce: () => string;
  private disposed = false;
  /** 每会话只保留最近一次 turn.before 的起始时刻（仅内存；缺失时回退时间线条目 timestamp）。 */
  private readonly baselines = new Map<string, { turnId: string | null; startedAt: number }>();
  /** 每会话串行 lane，保证同一回合重复 after 不会并发双发。 */
  private readonly lanes = new Map<string, Promise<void>>();

  constructor(options: AskWithoutCardGuardOptions) {
    this.tx = options.tx;
    this.goal = options.goal;
    this.settings = options.settings;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => Date.now());
    this.nonce = options.nonce ?? (() => randomUUID().slice(0, 8));
  }

  private fail(scope: string, error: unknown): void {
    try {
      this.log(`[session-workbench] 提问未发卡守卫${scope}失败（非致命）：${sanitizeText(error)}`);
    } catch {
      /* 日志失败不影响守卫主流程 */
    }
  }

  /** agent.turn.before：尽早记录本回合起始时钟（不读网络、不写盘、不阻塞其他钩子）。 */
  onTurnBefore(event: { agent: { id: string }; turnId: string | null }): void {
    if (this.disposed) return;
    const agentId = typeof event?.agent?.id === "string" ? event.agent.id : "";
    if (!agentId) return;
    this.baselines.set(agentId, { turnId: event.turnId ?? null, startedAt: this.now() });
  }

  /** agent.turn.after：串行执行检查；永不向宿主抛出，返回的 promise 只在本回合检查（含投递）结束后 resolve。 */
  onTurnAfter(event: PluginHookPayload<"agent.turn.after">, context: PluginHookContext): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const agentId = typeof event?.agent?.id === "string" ? event.agent.id : "";
    if (!agentId) return Promise.resolve();
    const previous = this.lanes.get(agentId) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(() => this.process(event, context))
      .catch(error => this.fail("回合后检查", error));
    const tail = run.then(() => undefined, () => undefined);
    this.lanes.set(agentId, tail);
    void tail.then(() => {
      if (this.lanes.get(agentId) === tail) this.lanes.delete(agentId);
    });
    return tail;
  }

  private async process(event: PluginHookPayload<"agent.turn.after">, context: PluginHookContext): Promise<void> {
    if (this.disposed) return;
    const agentId = event.agent.id;
    // 1) 轻量前置：仅正常完成的顶层交互式回合。
    if (event.outcome?.kind !== "completed") return;
    if (isChildOrBackground(event.agent)) return;
    const rawTurnId = typeof event.turnId === "string" ? event.turnId : "";
    if (rawTurnId.trim().length === 0) return;

    // 2) 设置开关（默认开；每次读取权威设置，不在内存缓存旧值）。
    if (this.settings) {
      try {
        const state = await this.settings.read();
        if (this.disposed) return;
        if (!isAskWithoutCardGuardEnabled(state)) return;
      } catch (error) {
        this.fail("设置读取", error);
        // 默认开启：设置读取异常不静默吞掉守卫。
      }
    }
    if (this.disposed) return;

    // 3) 新鲜宿主快照：身份、归档、终局后是否真的空闲且没有新一轮在跑、当前 metadata。
    const paseo = context?.paseo as any;
    let ref: any;
    try {
      ref = paseo?.agents?.ref?.(agentId);
      if (!ref || typeof ref.refresh !== "function") return;
    } catch (error) {
      this.fail("宿主句柄获取", error);
      return;
    }
    let snapshot: AskGuardAgentSnapshot | null | undefined;
    try {
      snapshot = ((await ref.refresh()) as { agent?: AskGuardAgentSnapshot | null } | null)?.agent;
    } catch (error) {
      this.fail("会话快照读取", error);
      return;
    }
    if (this.disposed || !snapshot) return;
    if (isArchivedSnapshot(snapshot)) return;
    if (isChildOrBackground(snapshot)) return;
    if (!(snapshot.status === "idle" || snapshot.status === "closed")) return;
    if (snapshot.nextTurnPending === true) return;

    // 4) 公开时间线读取：只取回本回合条目（SDK 保证更新回合已开始或 turnId 为 null 时为空）。
    if (!ref.timeline || typeof ref.timeline.refetch !== "function") return;
    let page: { entries?: readonly AskGuardTimelineEntry[] | null } | null | undefined;
    try {
      page = await ref.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    } catch (error) {
      this.fail("回合时间线读取", error);
      return;
    }
    if (this.disposed) return;
    if (!page || !Array.isArray(page.entries)) return;
    const entries = page.entries.filter(entry => entry && entry.turnId === rawTurnId);
    if (entries.length === 0) return;

    // 最后一条助手消息（即使其后还有工具/通知条目，也只认 assistant_message）。
    let lastAssistant: NonNullable<AskGuardTimelineEntry["item"]> | null = null;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const item = entries[index]?.item;
      if (item?.type === "assistant_message" && typeof item.text === "string") {
        lastAssistant = item;
        break;
      }
    }
    if (!lastAssistant) return;

    const inboundMessageIds: Array<string | null | undefined> = [];
    for (const entry of entries) {
      const item = entry.item;
      if (item?.type !== "user_message") continue;
      if (typeof item.messageId === "string") inboundMessageIds.push(item.messageId);
      if (typeof item.clientMessageId === "string") inboundMessageIds.push(item.clientMessageId);
    }

    // 5) 回合时间窗：before 钩子到达时刻优先，另与本回合条目最早可解析 timestamp 取较早者（防钩子到达偏晚）。
    const baseline = this.baselines.get(agentId);
    let startAt: number | null = baseline && baseline.turnId === rawTurnId ? baseline.startedAt : null;
    for (const entry of entries) {
      if (typeof entry.timestamp !== "string") continue;
      const parsed = Date.parse(entry.timestamp);
      if (!Number.isFinite(parsed)) continue;
      startAt = startAt === null ? parsed : Math.min(startAt, parsed);
    }
    if (startAt === null || !Number.isFinite(startAt)) return;
    const endAt = this.now();
    if (!Number.isFinite(endAt)) return;
    const windowLow = Math.min(startAt, endAt);
    const windowHigh = Math.max(startAt, endAt);

    const metadata = snapshot.metadata ?? {};
    const activeCardIds = listActiveChoiceCardIds(metadata, endAt, agentId);
    const createdCardIds = listCardIdsCreatedBetween(metadata, agentId, windowLow, windowHigh);
    const state = readAskGuardState(metadata);
    const assistantMessageId = typeof lastAssistant.messageId === "string" ? lastAssistant.messageId : null;
    const text = lastAssistant.text as string;
    const snapshotDecision = judgeAskWithoutCard({
      enabled: true,
      topLevelInteractive: true,
      outcomeKind: "completed",
      turnId: rawTurnId,
      lastAssistantText: text,
      assistantMessageId,
      newCardCreatedThisTurn: createdCardIds.length > 0,
      activeCardIds,
      remindedKeys: state.reminded.map(entry => entry.key),
      inboundMessageIds,
    });
    if (snapshotDecision.action !== "remind") return;

    // 6) 事务内新鲜复核并“先持久化去重键、后投递”（at-most-once：崩溃/重投也绝不重复提醒）。
    let claimedKey: string | null = null;
    let reminderText = snapshotDecision.text;
    await this.tx.run(agentId, async tx => {
      if (this.disposed) return;
      const fresh = ((await tx.refresh()) as { agent?: AskGuardAgentSnapshot | null } | null)?.agent;
      if (!fresh || isArchivedSnapshot(fresh)) return;
      if (isChildOrBackground(fresh)) return;
      const freshMetadata = fresh.metadata ?? {};
      const freshNow = this.now();
      const freshActive = listActiveChoiceCardIds(freshMetadata, freshNow, agentId);
      const freshCreated = listCardIdsCreatedBetween(freshMetadata, agentId, windowLow, windowHigh);
      const freshState = readAskGuardState(freshMetadata);
      const freshDecision = judgeAskWithoutCard({
        enabled: true,
        topLevelInteractive: true,
        outcomeKind: "completed",
        turnId: rawTurnId,
        lastAssistantText: text,
        assistantMessageId,
        newCardCreatedThisTurn: freshCreated.length > 0,
        activeCardIds: freshActive,
        remindedKeys: freshState.reminded.map(entry => entry.key),
        inboundMessageIds,
      });
      if (freshDecision.action !== "remind" || this.disposed) return;
      const next = appendAskGuardReminder(freshState, freshDecision.dedupeKey, this.now());
      await tx.write({ [ASK_WITHOUT_CARD_GUARD_STATE_KEY]: next });
      claimedKey = freshDecision.dedupeKey;
      reminderText = freshDecision.text;
    });
    if (this.disposed || claimedKey === null) return;

    // 7) 复用 GoalEngine 唯一发送出口（同一 sendGoal/queue/归属核对通道），不写目标文档。
    const dedupeKey: string = claimedKey;
    const digest = createHash("sha256").update(dedupeKey).digest("hex").slice(0, 16);
    const messageId = `${ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX}${agentId}:${digest}:${this.nonce()}`;
    try {
      await this.goal.sendAskWithoutCardReminder(agentId, reminderText, messageId);
    } catch (error) {
      // 去重键已落盘：发送失败也不重试轰炸，绝不循环唤醒。
      this.fail("提醒发送", error);
    }
  }

  /** 插件停止/重载：等待已进入的检查落定，之后不再写盘或发送。 */
  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.allSettled([...this.lanes.values()]);
    this.lanes.clear();
    this.baselines.clear();
  }
}

export function createAskWithoutCardGuard(options: AskWithoutCardGuardOptions): AskWithoutCardGuard {
  return new AskWithoutCardGuard(options);
}
