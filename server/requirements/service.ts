import type { RequirementBriefItem, RequirementControlInput, RequirementItem, RequirementStatus, RequirementSummary, RequirementView } from "../../shared/contracts.ts";
import { newRequirementSessionDoc, type RequirementSessionDoc } from "../../shared/contracts.ts";
import { computeRequirementNudges, HIDDEN_VIEW, openRequirementIds, requirementViewOf, summarizeRequirements, toRequirementBriefItem } from "../../shared/requirements.ts";
import { RequirementStore } from "./store.ts";

/** 单会话有效/历史总条数上限（含已取消）；编号永不复用，取消不删除。 */
export const MAX_ITEMS_PER_SESSION = 200;

export interface UpsertEntry {
  id?: string;
  title?: string;
  detail?: string;
  status?: RequirementStatus;
  changeNote?: string;
  /**
   * 完成判据（派单 77 R24）：一句话写明实测达成什么即标 done。
   * 清空语义（与单测约定一致）：传 "" 或纯空白 → 删除该字段；未传（undefined）→ 保留原值；
   * 非空 → trim 后覆写。
   */
  doneWhen?: string;
}

export interface RequirementListResult {
  ok: true;
  summary: RequirementSummary;
  openIds: string[];
  /** 默认精简（RequirementBriefItem[]，不含 detail）；includeDetail:true 时为完整条目。 */
  items: Array<RequirementBriefItem | RequirementItem>;
  /** 确定性提醒（派单 77 R24）：始终返回，无提醒为空数组。 */
  nudges: string[];
}

export interface RequirementUpsertResult extends RequirementListResult {
  createdIds: string[];
  updatedIds: string[];
}

export type ListStatusFilter = "all" | "open" | RequirementStatus;

/**
 * 会话级需求服务：官方 agent.metadata 串行事务。
 *
 * v0.3.1+（dev）：持久化迁至代理 metadata 后，客户端经官方 useAgent 原生响应式读取，
 * 写入成功由宿主原生广播全端 —— 服务端不再维护订阅表/推送队列/冷启动桥接/归档恢复同步层。
 * 需求数据经 requirement_upsert 工具写入；界面与 RPC 除「清理已结束需求」(clear_closed)
 * 与未完成条目的手动关单 (set_status: done/cancelled) 外一律只读。
 *
 * 事务纪律不变：单写者串行队列 + 每次写入前新鲜读（setMetadata 无 CAS，严防并发覆写）；
 * 整批校验一次写入，任一条非法整批拒绝；损坏 fail-closed 明确报错。
 * 数据随代理存亡：代理被删除时其需求数据一并消失（修复旧文件账本永不清理已删除会话的泄漏），
 * 不再有 30 天保留期定时器。
 */
export class RequirementService {
  private disposed = false;
  private started = false;
  private migrate?: () => Promise<void>;
  private store: RequirementStore;

  constructor(store: RequirementStore, options: { migrate?: () => Promise<void> } = {}) {
    this.store = store;
    this.migrate = options.migrate;
  }

  /** 启动：执行一次性旧账本迁移（幂等；已迁移时零开销跳过）。 */
  async start(): Promise<void> {
    if (this.started || this.disposed) return;
    this.started = true;
    await this.migrate?.();
  }

  private view(agentId: string): Promise<RequirementView> {
    return this.store.readSession(agentId).then(doc => requirementViewOf(doc));
  }

  /** 控制：get 返回当前视图；refresh 重新权威读取 metadata；clear_closed 清理已结束条目；set_status 手动关单。 */
  control(input: RequirementControlInput): Promise<RequirementView> {
    if (input.action === "set_status") return this.setStatus(input.agentId, input.itemId, input.status);
    if (input.action === "clear_closed") return this.clearClosed(input.agentId);
    // get 与 refresh 同为权威新鲜读；写入后的全端同步由宿主原生广播完成，无需服务端推送。
    return this.view(input.agentId);
  }

  /**
   * 清理已完成（done）与已取消（cancelled）条目：完整保留全部未完成条目，
   * nextSeq 绝不重置（编号永不复用）。清理到 0 条时视图自动隐藏，客户端 useAgent
   * 经宿主广播同步收起 PC/移动端胶囊。空会话、已归档或无可清理条目时幂等安全，不做冗余写入。
   */
  clearClosed(agentId: string): Promise<RequirementView> {
    return this.store.transaction(agentId, async () => {
      const doc = await this.store.readSessionLocked(agentId);
      if (!doc || doc.archivedAt !== null || doc.items.length === 0) return HIDDEN_VIEW;
      const remaining = doc.items.filter(item => item.status === "pending" || item.status === "in_progress" || item.status === "waiting");
      if (remaining.length === doc.items.length) return requirementViewOf(doc);
      const next: RequirementSessionDoc = { ...doc, items: remaining, updatedAt: Date.now() };
      await this.store.writeSessionLocked(agentId, next);
      return requirementViewOf(next);
    });
  }

  /**
   * 面板手动关单（set_status）：在串行事务内新鲜读 metadata，仅允许把条目置为 done/cancelled。
   * 无文档或已归档、找不到 itemId 时抛明确中文错误；已是目标状态则幂等返回当前视图，
   * 不做冗余写入；否则置状态、写固定 latestNote、revision +1、更新条目与文档 updatedAt，
   * 写入成功后宿主原生广播全端（与 upsert 的「写后广播」对称）。
   */
  setStatus(agentId: string, itemId: string, status: "done" | "cancelled"): Promise<RequirementView> {
    return this.store.transaction(agentId, async () => {
      const doc = await this.store.readSessionLocked(agentId);
      if (!doc || doc.archivedAt !== null) {
        throw new Error(`会话 ${agentId} 的需求清单不存在或已归档，无法修改需求状态`);
      }
      const target = doc.items.find(item => item.id === itemId);
      if (!target) {
        const validIds = doc.items.map(item => item.id);
        throw new Error(`需求编号 ${itemId} 不存在，无法修改状态。当前有效编号：${validIds.length ? validIds.join(", ") : "（无）"}`);
      }
      if (target.status === status) return requirementViewOf(doc);
      const now = Date.now();
      const items = doc.items.map(item => item.id === itemId
        ? {
            ...item,
            status,
            latestNote: status === "done" ? "用户手动标记完成" : "用户手动取消",
            revision: item.revision + 1,
            updatedAt: now,
          }
        : { ...item });
      const next: RequirementSessionDoc = { ...doc, items, updatedAt: now };
      await this.store.writeSessionLocked(agentId, next);
      return requirementViewOf(next);
    });
  }

  /**
   * requirement_list 的服务端实现：summary/openIds/nudges 始终基于全量清单，items 按状态筛选。
   * 派单 77（R24）：默认精简回显（不含 detail）；includeDetail:true 返回原文；
   * ids 精确筛选指定编号（与状态筛选可叠加，保持清单顺序）；始终返回 nudges。
   */
  async list(
    agentId: string,
    status: ListStatusFilter = "all",
    options: { includeDetail?: boolean; ids?: readonly string[] } = {},
  ): Promise<RequirementListResult> {
    const doc = await this.store.readSession(agentId);
    const items = doc?.items ?? [];
    let filtered = status === "all" ? items
      : status === "open" ? items.filter(item => item.status === "pending" || item.status === "in_progress" || item.status === "waiting")
      : items.filter(item => item.status === status);
    if (options.ids !== undefined) {
      const wanted = new Set(options.ids);
      filtered = filtered.filter(item => wanted.has(item.id));
    }
    return {
      ok: true,
      summary: summarizeRequirements(items),
      openIds: openRequirementIds(items),
      items: options.includeDetail === true ? filtered.map(item => ({ ...item })) : filtered.map(toRequirementBriefItem),
      nudges: computeRequirementNudges(items),
    };
  }

  /**
   * requirement_upsert 的事务实现：先整批校验、再一次写入 metadata。
   * 任一条非法则整批拒绝，不产生半残状态；未知 id 明确报错并列出有效编号，绝不静默当新增。
   */
  upsert(agentId: string, entries: readonly UpsertEntry[]): Promise<RequirementUpsertResult> {
    return this.store.transaction(agentId, async () => {
      const doc = (await this.store.readSessionLocked(agentId)) ?? newRequirementSessionDoc(agentId);
      const byId = new Map(doc.items.map(item => [item.id, item]));
      const errors: string[] = [];
      const seen = new Set<string>();
      let creates = 0;
      entries.forEach((entry, index) => {
        const label = `第 ${index + 1} 条`;
        if (entry.id !== undefined) {
          if (!byId.has(entry.id)) errors.push(`${label}：需求编号 ${entry.id} 不存在`);
          else if (seen.has(entry.id)) errors.push(`${label}：编号 ${entry.id} 在同一批次中重复`);
          seen.add(entry.id);
          if (entry.title !== undefined && !entry.title.trim()) errors.push(`${label}：title 不能为空`);
        } else {
          creates += 1;
          if (!entry.title || !entry.title.trim()) errors.push(`${label}：新增需求必须提供非空 title`);
        }
        if (entry.doneWhen !== undefined && entry.doneWhen.length > 300) errors.push(`${label}：doneWhen 不能超过 300 字`);
      });
      if (doc.items.length + creates > MAX_ITEMS_PER_SESSION) {
        errors.push(`单会话需求总条数不能超过 ${MAX_ITEMS_PER_SESSION}（含已取消历史），当前已有 ${doc.items.length} 条、本批新增 ${creates} 条`);
      }
      if (errors.length) {
        const validIds = doc.items.map(item => item.id);
        throw new Error(`需求批量校验失败，整批未写入：${errors.join("；")}。当前有效编号：${validIds.length ? validIds.join(", ") : "（无）"}`);
      }

      const now = Date.now();
      const items = doc.items.map(item => ({ ...item }));
      let nextSeq = doc.nextSeq;
      const createdIds: string[] = [], updatedIds: string[] = [];
      for (const entry of entries) {
        // doneWhen 清空语义：""/纯空白 → 删除字段；非空 → trim 覆写；未传 → 不动。
        const doneWhen = entry.doneWhen === undefined ? undefined : entry.doneWhen.trim();
        if (entry.id === undefined) {
          const id = `R${nextSeq++}`;
          items.push({
            id,
            title: entry.title!.trim(),
            detail: entry.detail ?? "",
            status: entry.status ?? "pending",
            revision: 1,
            ...(entry.changeNote !== undefined ? { latestNote: entry.changeNote } : {}),
            ...(doneWhen ? { doneWhen } : {}),
            createdAt: now,
            updatedAt: now,
          });
          createdIds.push(id);
        } else {
          const target = items.find(item => item.id === entry.id)!;
          if (entry.title !== undefined) target.title = entry.title.trim();
          // detail 直接合并覆写为最新唯一要求，清除过时假设（不是追加）。
          if (entry.detail !== undefined) target.detail = entry.detail;
          if (entry.status !== undefined) target.status = entry.status;
          if (entry.changeNote !== undefined) target.latestNote = entry.changeNote;
          if (entry.doneWhen !== undefined) {
            if (doneWhen) target.doneWhen = doneWhen;
            else delete target.doneWhen;
          }
          // 派单 77（R24）：被触碰的条目停滞轮数归零——仅当原值非 0/未定义时清零，
          // 避免给旧条目冗余添加 staleTurns:0 字段（新增条目天然不带该字段）。
          if (target.staleTurns) target.staleTurns = 0;
          target.revision += 1;
          target.updatedAt = now;
          updatedIds.push(entry.id);
        }
      }
      // 显式清零归档标记：已归档会话被唤醒直接写入需求时，立即恢复可见状态。
      const next: RequirementSessionDoc = { ...doc, items, nextSeq, updatedAt: now, archivedAt: null };
      await this.store.writeSessionLocked(agentId, next);
      const view = requirementViewOf(next);
      return {
        ok: true,
        createdIds,
        updatedIds,
        summary: view.summary,
        openIds: openRequirementIds(items),
        // 派单 77（R24）：回显改为精简数组，绝不再回吐全量 detail（长会话输出截断根因）；
        // nudges 基于写入后的最新状态，本批触碰的条目排除陈旧提醒。
        items: items.map(toRequirementBriefItem),
        nudges: computeRequirementNudges(items, { touchedIds: new Set([...createdIds, ...updatedIds]) }),
      };
    });
  }

  /**
   * agent.turn.after 静默累计停滞轮数（派单 77 R24）：事务内新鲜读，
   * 文档存在且未归档、且有 in_progress 条目时把这些条目的 staleTurns +1（封顶 999）。
   * 不修改 revision、不修改条目与文档的 updatedAt；无 in_progress 或全部已达上限时零写入。
   * 绝不向任何会话发消息；错误由调用方按非致命脱敏警告处理。
   */
  bumpStaleTurns(agentId: string): Promise<void> {
    return this.store.transaction(agentId, async () => {
      const doc = await this.store.readSessionLocked(agentId);
      if (!doc || doc.archivedAt !== null) return;
      let changed = false;
      const items = doc.items.map(item => {
        if (item.status !== "in_progress") return { ...item };
        const next = Math.min((item.staleTurns ?? 0) + 1, 999);
        if (next === (item.staleTurns ?? 0)) return { ...item };
        changed = true;
        return { ...item, staleTurns: next };
      });
      if (!changed) return;
      await this.store.writeSessionLocked(agentId, { ...doc, items });
    });
  }

  /**
   * 目标模式联动只读面（派单 77 R24）：当前会话未关闭需求完整条目。
   * 无文档或已归档返回空数组；读取异常向上抛出由接线方安全降级。
   */
  async openItems(agentId: string): Promise<RequirementItem[]> {
    const doc = await this.store.readSession(agentId);
    if (!doc || doc.archivedAt !== null) return [];
    return doc.items.filter(item => item.status === "pending" || item.status === "in_progress" || item.status === "waiting");
  }

  /** agent.turn.before：会话有需求且曾被归档时，清除归档标记（宿主广播后客户端恢复展示）。 */
  resume(agentId: string): Promise<void> {
    return this.store.transaction(agentId, async () => {
      const doc = await this.store.readSessionLocked(agentId);
      if (!doc || doc.archivedAt === null) return;
      const next: RequirementSessionDoc = { ...doc, archivedAt: null };
      await this.store.writeSessionLocked(agentId, next);
    });
  }

  /**
   * agent.archive.after：在串行事务内新鲜读，未归档则写入归档标记（客户端 useAgent
   * 经宿主广播收到 archivedAt 文档后自动收起胶囊）。无文档或已归档时不做冗余写入。
   * 错误由调用方按非致命警告记录，绝不影响会话归档本身。
   */
  async archive(agentId: string): Promise<void> {
    await this.store.transaction(agentId, async () => {
      const doc = await this.store.readSessionLocked(agentId);
      if (doc && doc.archivedAt === null) {
        await this.store.writeSessionLocked(agentId, { ...doc, archivedAt: Date.now() });
      }
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.store.dispose();
  }
}
