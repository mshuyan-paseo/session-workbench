import { describe, expect, it } from "vitest";
import { requirementLiveFactsSchema, requirementLiveRpc, type RequirementItem, type RequirementLiveFacts } from "../../shared/contracts";
import {
  clearableRequirementCount,
  compactRequirementDeferReason,
  deriveRequirementLiveSubline,
  mergedRequirementIdsOf,
  partitionRequirements,
  requirementViewOf,
  summarizeRequirements,
} from "../../shared/requirements";
import { cleanupFixtureRoots, fixture, seedActiveChoiceCard } from "./helpers";
import { afterEach } from "vitest";

afterEach(async () => { await cleanupFixtureRoots(); });

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const D = "44444444-4444-4444-8444-444444444444";

const item = (patch: Partial<RequirementItem> = {}): RequirementItem => ({
  id: "R1", title: "需求", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1, ...patch,
});

const facts = (patch: Partial<RequirementLiveFacts> = {}): RequirementLiveFacts => ({
  observedAt: 1_000,
  controllerRunning: false,
  activeChoiceCardIds: [],
  runningAssignees: {},
  coverage: { complete: true, timedOut: false, unobservedHosts: [] },
  ...patch,
});

describe("R174 deriveRequirementLiveSubline：六层互斥优先级", () => {
  it("契约：独立 live RPC 输入/输出严格可解析", () => {
    expect(requirementLiveRpc.name).toBe("requirement-checklist.live");
    expect(requirementLiveRpc.input.safeParse({ agentId: "a" }).success).toBe(true);
    expect(requirementLiveRpc.input.safeParse({ agentId: "a", extra: 1 }).success).toBe(false);
    expect(requirementLiveRpc.input.safeParse({ agentId: "" }).success).toBe(false);
    const value = facts({ controllerRunning: null, runningAssignees: { R1: [{ agentId: A, hostId: "self", hostLabel: "本机" }] } });
    expect(requirementLiveFactsSchema.parse(value)).toEqual(value);
    expect(requirementLiveFactsSchema.safeParse({ ...value, runningAssignees: { R1: [{ agentId: A }] } }).success).toBe(false);
  });

  it("1 阻塞最高：即使同时运行中/等待确认/豁免/主控在跑，也只显示 Clock 灰「等 R141 · 目标标题」；多个开放阻塞折叠为「等 Rx 等 N 项 · 目标标题」；已关闭依赖不算", () => {
    const byId = new Map<string, RequirementItem>([
      ["R141", item({ id: "R141", status: "in_progress" })],
      ["R142", item({ id: "R142", status: "pending" })],
      ["R143", item({ id: "R143", status: "done" })],
    ]);
    const target = item({
      id: "R1", status: "waiting", wakeExempt: "umbrella", assignees: [A], waitingCardId: "c-1",
      blockedBy: [{ id: "R141", evidence: "同一接口" }, { id: "R143", evidence: "旧依赖已关闭" }],
    });
    const live = facts({
      controllerRunning: true, activeChoiceCardIds: ["c-1"],
      runningAssignees: { R1: [{ agentId: A, hostId: "self", hostLabel: "本机" }] },
    });
    expect(deriveRequirementLiveSubline({ item: target, byId, live })).toEqual({ kind: "blocked", icon: "Clock", tone: "muted", text: "等 R141 · 需求" });
    const two = { ...target, blockedBy: [{ id: "R141", evidence: "x" }, { id: "R142", evidence: "y" }] };
    expect(deriveRequirementLiveSubline({ item: two, byId, live })).toMatchObject({ kind: "blocked", text: "等 R141 等 2 项 · 需求" });
    // items 数组可作为 byId 的替代入参；只有已关闭依赖时不再算阻塞。
    const onlyClosed = { ...target, assignees: [], blockedBy: [{ id: "R143", evidence: "已关闭" }] };
    expect(deriveRequirementLiveSubline({ item: onlyClosed, items: [...byId.values()], live })).toMatchObject({ kind: "confirm", text: "等你确认" });
  });

  it("2 运行中 assignee 次优先：单机 hostLabel / 多机 N 机 / 无标签 执行中，并压过 waiting、豁免与主控在跑", () => {
    const target = item({ id: "R1", status: "waiting", wakeExempt: "umbrella", waitingCardId: "c-1", assignees: [A, B] });
    const single = facts({ controllerRunning: true, activeChoiceCardIds: ["c-1"], runningAssignees: { R1: [{ agentId: A, hostId: "srv_a", hostLabel: "家-pc" }] } });
    expect(deriveRequirementLiveSubline({ item: target, byId: new Map(), live: single })).toEqual({ kind: "running", icon: "CircleDot", tone: "accent", text: "执行中 · 家-pc" });
    // 同一主机多个运行中 assignee 仍只显示该主机标签。
    const sameHost = facts({ runningAssignees: { R1: [{ agentId: A, hostId: "self", hostLabel: "本机" }, { agentId: B, hostId: "self", hostLabel: "本机" }] } });
    expect(deriveRequirementLiveSubline({ item: target, byId: new Map(), live: sameHost })).toMatchObject({ kind: "running", text: "执行中 · 本机" });
    const multiHost = facts({ runningAssignees: { R1: [{ agentId: A, hostId: "self", hostLabel: "本机" }, { agentId: B, hostId: "srv_b", hostLabel: "公司-pc" }] } });
    expect(deriveRequirementLiveSubline({ item: target, byId: new Map(), live: multiHost })).toMatchObject({ kind: "running", text: "执行中 · 2 机" });
    // 运行事实缺 hostLabel → 仅「执行中」；同机两个运行中只算一台。
    const noLabel = facts({ runningAssignees: { R1: [{ agentId: A, hostId: "srv_x", hostLabel: null }] } });
    expect(deriveRequirementLiveSubline({ item: target, byId: new Map(), live: noLabel })).toMatchObject({ kind: "running", text: "执行中" });
    // 一次性 live 事实可能落后于最新条目 assignees：已不在当前条目 assignees 的运行事实绝不显示执行中。
    const stale = facts({ runningAssignees: { R1: [{ agentId: C, hostId: "srv_c", hostLabel: "旧主机" }] }, activeChoiceCardIds: ["c-1"] });
    expect(deriveRequirementLiveSubline({ item: target, byId: new Map(), live: stale })).toEqual({ kind: "confirm", icon: "HelpCircle", tone: "warning", text: "等你确认" });
  });

  it("3 等你确认：waiting 本身（静态降级也显示）或非 waiting 但绑定当前有效待确认卡；压过豁免/进行中/待排期", () => {
    const waiting = item({ status: "waiting", wakeExempt: "umbrella" });
    expect(deriveRequirementLiveSubline({ item: waiting, byId: new Map() })).toEqual({ kind: "confirm", icon: "HelpCircle", tone: "warning", text: "等你确认" });
    const bound = item({ status: "pending", waitingCardId: "c-9", wakeExempt: "window_wait" });
    const active = facts({ activeChoiceCardIds: ["c-8", "c-9"] });
    expect(deriveRequirementLiveSubline({ item: bound, byId: new Map(), live: active })).toMatchObject({ kind: "confirm", text: "等你确认" });
    // 绑定卡不再有效 → 落到下一层豁免。
    expect(deriveRequirementLiveSubline({ item: bound, byId: new Map(), live: facts({ activeChoiceCardIds: ["c-8"] }) })).toEqual({ kind: "exempt_window", icon: "Hourglass", tone: "muted", text: "等合适时机" });
    // waiting 即使没有活跃卡也仍显示等你确认（状态文案），但仍可被更高优先级阻塞/运行中覆盖（上面已测）。
    expect(deriveRequirementLiveSubline({ item: waiting, byId: new Map(), live: facts({ activeChoiceCardIds: [] }) })).toMatchObject({ kind: "confirm" });
  });

  it("4 显式免催派豁免：umbrella=总括追踪、window_wait=等合适时机，均为灰图标", () => {
    const umbrella = item({ status: "pending", wakeExempt: "umbrella", assignees: [A] });
    expect(deriveRequirementLiveSubline({ item: umbrella, byId: new Map(), live: facts({ runningAssignees: {} }) })).toEqual({ kind: "exempt_umbrella", icon: "Umbrella", tone: "muted", text: "总括追踪" });
    const windowWait = item({ status: "in_progress", wakeExempt: "window_wait" });
    expect(deriveRequirementLiveSubline({ item: windowWait, byId: new Map(), live: facts({ controllerRunning: true }) })).toEqual({ kind: "exempt_window", icon: "Hourglass", tone: "muted", text: "等合适时机" });
  });

  it("5 已开工 in_progress：PauseCircle 中性灰蓝；主控真实在跑=「主控推进中」，否则=「已开工 · 暂未派单」；显式 controllerRunning 优先", () => {
    const target = item({ status: "in_progress" });
    expect(deriveRequirementLiveSubline({ item: target, byId: new Map(), live: facts({ controllerRunning: true }) })).toEqual({ kind: "controller_running", icon: "PauseCircle", tone: "neutral", text: "主控推进中" });
    expect(deriveRequirementLiveSubline({ item: target, byId: new Map(), live: facts({ controllerRunning: false }) })).toEqual({ kind: "awaiting_dispatch", icon: "PauseCircle", tone: "neutral", text: "已开工 · 暂未派单" });
    // 静态降级 / 主控状态未知(null) 都按未观测到主控在跑处理。
    expect(deriveRequirementLiveSubline({ item: target, byId: new Map() })).toMatchObject({ kind: "awaiting_dispatch", text: "已开工 · 暂未派单" });
    expect(deriveRequirementLiveSubline({ item: target, byId: new Map(), live: facts({ controllerRunning: null }) })).toMatchObject({ kind: "awaiting_dispatch" });
    expect(deriveRequirementLiveSubline({ item: target, byId: new Map(), live: facts({ controllerRunning: true }), controllerRunning: false })).toMatchObject({ kind: "awaiting_dispatch" });
    expect(deriveRequirementLiveSubline({ item: target, byId: new Map(), live: facts({ controllerRunning: false }), controllerRunning: true })).toMatchObject({ kind: "controller_running" });
    // 未登记 assignee 的 in_progress 不受运行事实影响（只认当前条目的 assignees）。
    const withOther = facts({ controllerRunning: false, runningAssignees: { R2: [{ agentId: A, hostId: "self", hostLabel: "本机" }] } });
    expect(deriveRequirementLiveSubline({ item: target, byId: new Map(), live: withOther })).toMatchObject({ kind: "awaiting_dispatch" });
  });

  it("5b 降级文案诚实：已登记 assignees 的 in_progress 只有在 live 覆盖完整且确无运行会话时才显示「已开工 · 暂未派单」；未取到/超时/覆盖不完整显示「已派单 · 状态未取到」；未登记 assignees 保持原样", () => {
    const assigned = item({ status: "in_progress", assignees: [A] });
    const unassigned = item({ status: "in_progress" });
    const unknown = { kind: "dispatch_unknown", icon: "PauseCircle", tone: "neutral", text: "已派单 · 状态未取到" };
    const awaiting = { kind: "awaiting_dispatch", icon: "PauseCircle", tone: "neutral", text: "已开工 · 暂未派单" };
    // 首次读取尚未返回（live 缺省/null）与 RPC 失败/非法响应（调用方同样传 null）：不得断言暂未派单。
    expect(deriveRequirementLiveSubline({ item: assigned, byId: new Map() })).toEqual(unknown);
    expect(deriveRequirementLiveSubline({ item: assigned, byId: new Map(), live: null })).toEqual(unknown);
    // RPC 返回失败/离线缺口：coverage.complete=false → 未知。
    expect(deriveRequirementLiveSubline({
      item: assigned,
      byId: new Map(),
      live: facts({ coverage: { complete: false, timedOut: false, unobservedHosts: [{ hostId: "srv_remote", hostLabel: "离线B", status: "offline" }] } }),
    })).toEqual(unknown);
    expect(deriveRequirementLiveSubline({
      item: assigned,
      byId: new Map(),
      live: facts({ runningAssignees: { R1: [] }, coverage: { complete: false, timedOut: false, unobservedHosts: [{ hostId: "self", hostLabel: "本机", status: "failed" }] } }),
    })).toEqual(unknown);
    // 超时：即使畸形的 complete=true，只要 timedOut=true 仍不得声称暂未派单。
    expect(deriveRequirementLiveSubline({
      item: assigned,
      byId: new Map(),
      live: facts({ coverage: { complete: false, timedOut: true, unobservedHosts: [{ hostId: "self", hostLabel: "本机", status: "unknown" }] } }),
    })).toEqual(unknown);
    expect(deriveRequirementLiveSubline({
      item: assigned,
      byId: new Map(),
      live: facts({ coverage: { complete: true, timedOut: true, unobservedHosts: [] } }),
    })).toEqual(unknown);
    // 不完整覆盖但已经观测到该 assignee 真实运行：仍按第 2 层亮蓝「执行中」。
    expect(deriveRequirementLiveSubline({
      item: assigned,
      byId: new Map(),
      live: facts({
        runningAssignees: { R1: [{ agentId: A, hostId: "srv_home", hostLabel: "家-pc" }] },
        coverage: { complete: false, timedOut: false, unobservedHosts: [{ hostId: "srv_remote", hostLabel: "离线B", status: "offline" }] },
      }),
    })).toEqual({ kind: "running", icon: "CircleDot", tone: "accent", text: "执行中 · 家-pc" });
    // 主控真实运行（已观测事实）仍按第 5 层既有口径显示「主控推进中」，不因其它主机缺口改写。
    expect(deriveRequirementLiveSubline({
      item: assigned,
      byId: new Map(),
      live: facts({ controllerRunning: true, coverage: { complete: false, timedOut: false, unobservedHosts: [{ hostId: "srv_remote", hostLabel: "离线B", status: "offline" }] } }),
    })).toEqual({ kind: "controller_running", icon: "PauseCircle", tone: "neutral", text: "主控推进中" });
    // 覆盖完整、探针确无运行中的已登记 assignee：才允许显示已开工暂未派单。
    expect(deriveRequirementLiveSubline({
      item: assigned,
      byId: new Map(),
      live: facts({ runningAssignees: { R1: [] }, coverage: { complete: true, timedOut: false, unobservedHosts: [] } }),
    })).toEqual(awaiting);
    expect(deriveRequirementLiveSubline({
      item: assigned,
      byId: new Map(),
      live: facts({ controllerRunning: false, runningAssignees: {}, coverage: { complete: true, timedOut: false, unobservedHosts: [] } }),
    })).toEqual(awaiting);
    // 完整覆盖但运行事实属于别的 assignee：同样确认该需求无运行会话 → 暂未派单。
    expect(deriveRequirementLiveSubline({
      item: assigned,
      byId: new Map(),
      live: facts({ runningAssignees: { R2: [{ agentId: B, hostId: "srv_b", hostLabel: "远端B" }] } }),
    })).toEqual(awaiting);
    // 没有登记 assignees：保持原样，首次挂载/降级/无 live 一律仍是已开工暂未派单。
    expect(deriveRequirementLiveSubline({ item: unassigned, byId: new Map() })).toEqual(awaiting);
    expect(deriveRequirementLiveSubline({ item: unassigned, byId: new Map(), live: null })).toEqual(awaiting);
    expect(deriveRequirementLiveSubline({
      item: unassigned,
      byId: new Map(),
      live: facts({ coverage: { complete: false, timedOut: true, unobservedHosts: [{ hostId: "self", hostLabel: "本机", status: "unknown" }] } }),
    })).toEqual(awaiting);
    // 空数组/纯空白登记视为未登记 assignees。
    expect(deriveRequirementLiveSubline({ item: item({ status: "in_progress", assignees: [] }), byId: new Map() })).toEqual(awaiting);
    expect(deriveRequirementLiveSubline({ item: item({ status: "in_progress", assignees: ["   "] }), byId: new Map() })).toEqual(awaiting);
  });

  it("5c R187 r2 刷新中的旧事实：只保留肯定结论（仍登记的运行 assignee / 主控推进中），不得据此新断言暂未派单或套用旧卡事实；完整覆盖的新事实才可暂未派单", () => {
    const assigned = item({ status: "in_progress", assignees: [A] });
    const unassigned = item({ status: "in_progress" });
    const awaiting = { kind: "awaiting_dispatch", icon: "PauseCircle", tone: "neutral", text: "已开工 · 暂未派单" };
    const unknown = { kind: "dispatch_unknown", icon: "PauseCircle", tone: "neutral", text: "已派单 · 状态未取到" };
    const oldRunning = facts({
      controllerRunning: false,
      runningAssignees: { R1: [{ agentId: A, hostId: "srv_home", hostLabel: "家-pc" }] },
      coverage: { complete: true, timedOut: false, unobservedHosts: [] },
    });
    // 旧事实里仍在跑、且仍登记在当前 assignees：刷新期间继续亮蓝显示执行中主机名。
    expect(deriveRequirementLiveSubline({ item: assigned, byId: new Map(), live: oldRunning, liveStale: true }))
      .toEqual({ kind: "running", icon: "CircleDot", tone: "accent", text: "执行中 · 家-pc" });
    // 旧事实里的运行 assignee 已不在当前登记：不再是肯定结论；旧事实也不得否定成暂未派单 → 未知。
    expect(deriveRequirementLiveSubline({ item: item({ status: "in_progress", assignees: [B] }), byId: new Map(), live: oldRunning, liveStale: true }))
      .toEqual(unknown);
    expect(deriveRequirementLiveSubline({ item: unassigned, byId: new Map(), live: oldRunning, liveStale: true })).toEqual(awaiting);
    // 旧事实是完整覆盖且无运行会话（新鲜时可显示暂未派单）：刷新期间属于否定结论，禁止沿用 → 已登记项未知。
    const oldCompleteIdle = facts({ controllerRunning: false, runningAssignees: { R1: [] } });
    expect(deriveRequirementLiveSubline({ item: assigned, byId: new Map(), live: oldCompleteIdle, liveStale: true })).toEqual(unknown);
    // 旧事实主控在跑：刷新期间继续主控推进中（已登记/未登记进行中项均然）。
    const oldControllerRunning = facts({ controllerRunning: true, runningAssignees: { R1: [] } });
    expect(deriveRequirementLiveSubline({ item: assigned, byId: new Map(), live: oldControllerRunning, liveStale: true }))
      .toEqual({ kind: "controller_running", icon: "PauseCircle", tone: "neutral", text: "主控推进中" });
    expect(deriveRequirementLiveSubline({ item: unassigned, byId: new Map(), live: oldControllerRunning, liveStale: true }))
      .toEqual({ kind: "controller_running", icon: "PauseCircle", tone: "neutral", text: "主控推进中" });
    // 运行中 assignee 仍压过旧主控在跑。
    expect(deriveRequirementLiveSubline({ item: assigned, byId: new Map(), live: facts({ controllerRunning: true, runningAssignees: { R1: [{ agentId: A, hostId: "srv_home", hostLabel: "家-pc" }] } }), liveStale: true }))
      .toMatchObject({ kind: "running", text: "执行中 · 家-pc" });
    // 旧 activeChoiceCardIds 不属于允许沿用的两类肯定结论：刷新期间不得据旧卡把绑定卡 pending 项显示等你确认。
    const bound = item({ id: "R8", status: "pending", waitingCardId: "c-old" });
    const oldActiveCard = facts({ activeChoiceCardIds: ["c-old"] });
    expect(deriveRequirementLiveSubline({ item: bound, byId: new Map(), live: oldActiveCard })).toMatchObject({ kind: "confirm", text: "等你确认" });
    expect(deriveRequirementLiveSubline({ item: bound, byId: new Map(), live: oldActiveCard, liveStale: true })).toMatchObject({ kind: "queued", text: "待排期" });
    expect(deriveRequirementLiveSubline({ item: item({ status: "waiting", waitingCardId: "c-old" }), byId: new Map(), live: oldActiveCard, liveStale: true })).toMatchObject({ kind: "confirm", text: "等你确认" });
    // 刷新期间无旧事实（首次读取在途/已丢弃旧事实）：已登记项未知，未登记项原样；主控旧事实显式覆盖仍有效。
    expect(deriveRequirementLiveSubline({ item: assigned, byId: new Map(), live: null, liveStale: true })).toEqual(unknown);
    expect(deriveRequirementLiveSubline({ item: unassigned, byId: new Map(), live: null, liveStale: true })).toEqual(awaiting);
    // 新事实（liveStale 缺省/false）完整覆盖且无运行仍按原口径暂未派单。
    expect(deriveRequirementLiveSubline({ item: assigned, byId: new Map(), live: oldCompleteIdle })).toEqual(awaiting);
  });

  it("6 待排期 pending：可解析暂不开工原因→「暂缓 · 简因」，否则 Circle 灰「待排期」；已关闭/已并入返回 null", () => {
    const deferred = item({ status: "pending", latestNote: "暂不开工：等 R141 修复完成后一起做完整回归验证与发版确认" });
    const result = deriveRequirementLiveSubline({ item: deferred, byId: new Map() });
    expect(result).toMatchObject({ kind: "deferred", icon: "Circle", tone: "muted" });
    expect(result!.text.startsWith("暂缓 · ")).toBe(true);
    expect(result!.text.length).toBe("暂缓 · ".length + 20);
    expect(result!.text.endsWith("…")).toBe(true);
    // 系统自动注记后的暂不开工原因同样可解析；UUID 只保留前 8 位。
    const withUuid = item({ status: "pending", latestNote: `依赖已解除：R9（已完成）已关闭。 本次说明：暂不开工：等 ${A} 收尾` });
    expect(deriveRequirementLiveSubline({ item: withUuid, byId: new Map() })).toEqual({ kind: "deferred", icon: "Circle", tone: "muted", text: "暂缓 · 等 11111111 收尾" });
    expect(compactRequirementDeferReason("  多   空白\n原因  ")).toBe("多 空白 原因");
    expect(compactRequirementDeferReason("。；")).toBe("原因未注明");
    const queued = item({ status: "pending", latestNote: "普通进展备注" });
    expect(deriveRequirementLiveSubline({ item: queued, byId: new Map(), live: facts({ controllerRunning: true }) })).toEqual({ kind: "queued", icon: "Circle", tone: "muted", text: "待排期" });
    // 豁免/阻塞/运行为空时 pending 才落到本层；有生效阻塞时不会显示暂缓。
    const blockedDeferred = { ...deferred, blockedBy: [{ id: "R141", evidence: "x" }] };
    const byId = new Map([["R141", item({ id: "R141", status: "pending" })]]);
    expect(deriveRequirementLiveSubline({ item: blockedDeferred, byId })).toMatchObject({ kind: "blocked" });
    for (const closed of [
      item({ status: "done" }), item({ status: "cancelled" }),
      item({ status: "cancelled", mergedInto: "R2" }), item({ status: "pending", mergedInto: "R2" }),
    ]) {
      expect(deriveRequirementLiveSubline({ item: closed, byId: new Map(), live: facts({ controllerRunning: true }) })).toBeNull();
    }
  });
});

describe("R174 扁平列表与清理口径：merged 不单独成行，主条目展开汇总，clearClosed 级联清孤儿", () => {
  it("partitionRequirements 过滤 merged：底部可见已关闭数 == 清理按钮数 == done + 非 merged cancelled；merged 只汇总到主条目", () => {
    const items = [
      item({ id: "R1", status: "in_progress" }),
      item({ id: "R2", status: "done" }),
      item({ id: "R3", status: "cancelled" }),
      item({ id: "R172", status: "cancelled", mergedInto: "R1" }),
      item({ id: "R173", status: "cancelled", mergedInto: " R1 " }),
      item({ id: "R174", status: "cancelled", mergedInto: "R2" }),
    ];
    const view = requirementViewOf({ items, archivedAt: null, updatedAt: 3 })!;
    const { open, closed } = partitionRequirements(items);
    expect(open.map(entry => entry.id)).toEqual(["R1"]);
    expect(closed.map(entry => entry.id)).toEqual(["R2", "R3"]);
    expect(closed.some(entry => entry.mergedInto !== undefined)).toBe(false);
    const summary = summarizeRequirements(items);
    expect(summary).toMatchObject({ done: 1, cancelled: 1, merged: 3 });
    expect(closed.length).toBe(clearableRequirementCount(view));
    expect(closed.length).toBe(summary.done + summary.cancelled);
    expect(mergedRequirementIdsOf(items, "R1")).toEqual(["R172", "R173"]);
    expect(mergedRequirementIdsOf(items, "R2")).toEqual(["R174"]);
    expect(mergedRequirementIdsOf(items, "R3")).toEqual([]);
  });

  it("clearClosed：关闭主条目被清理时同一事务删除挂在其名下的 merged；开放主条目的 attachments、以及原拒绝项自动解阻语义保留", async () => {
    const f = await fixture("r174-clear-attachments-");
    try {
      const doc = {
        version: 1 as const, agentId: "agent-a", nextSeq: 20, archivedAt: null, updatedAt: 1,
        items: [
          item({ id: "R1", title: "开放主条目", status: "in_progress", assignees: [A] }),
          item({ id: "R2", title: "挂在开放主条目下的并入源", status: "cancelled", mergedInto: "R1", detail: "原文保留" }),
          item({ id: "R3", title: "已关闭主条目", status: "done" }),
          item({ id: "R4", title: "挂在已关闭主条目下的并入源一", status: "cancelled", mergedInto: "R3", detail: "随主清除" }),
          item({ id: "R5", title: "独立完成", status: "done" }),
          item({ id: "R6", title: "独立取消", status: "cancelled" }),
          item({ id: "R7", title: "挂在已关闭主条目下的并入源二", status: "cancelled", mergedInto: " R3 " }),
          item({ id: "R8", title: "主条目已不存在的孤儿", status: "cancelled", mergedInto: "R999" }),
          item({ id: "R9", title: "等待 R5 的开放项(旧脏数据)", status: "pending", blockedBy: [{ id: "R5", evidence: "历史依赖" }] }),
        ],
      };
      f.paseo.seedDoc("agent-a", doc);
      const view = f.paseo.readDoc("agent-a")!;
      const before = requirementViewOf(view)!;
      const beforePartition = partitionRequirements(view.items);
      expect(beforePartition.closed.map(entry => entry.id)).toEqual(["R3", "R5", "R6"]);
      expect(beforePartition.closed.length).toBe(clearableRequirementCount(before));
      expect(clearableRequirementCount(before)).toBe(before.summary.done + before.summary.cancelled);
      const cleared = await f.callControl("agent-a", "clear_closed");
      // R1/R2 保留；R9 的已关闭依赖 R5 被清除并自动解阻；R3 关闭连同 R4/R7 附件、R8 孤儿、R5/R6 全清。
      expect(cleared.visible).toBe(true);
      expect(cleared.items.map(entry => entry.id)).toEqual(["R1", "R2", "R9"]);
      expect(cleared.items.find(entry => entry.id === "R2")).toMatchObject({ mergedInto: "R1", detail: "原文保留", status: "cancelled" });
      expect(cleared.items.find(entry => entry.id === "R9")).toMatchObject({ status: "pending" });
      expect(cleared.items.find(entry => entry.id === "R9")!.blockedBy).toBeUndefined();
      expect(cleared.items.find(entry => entry.id === "R9")!.latestNote).toContain("R5");
      expect(cleared.summary).toMatchObject({ total: 3, activeTotal: 2, pending: 1, inProgress: 1, done: 0, cancelled: 0, merged: 1 });
      const afterPartition = partitionRequirements(cleared.items);
      expect(afterPartition.closed).toEqual([]);
      expect(afterPartition.closed.length).toBe(clearableRequirementCount(cleared));
      expect(clearableRequirementCount(cleared)).toBe(cleared.summary.done + cleared.summary.cancelled);
      // 再清幂等不写入。
      const writes = f.paseo.calls.setMetadata.length;
      await f.callControl("agent-a", "clear_closed");
      expect(f.paseo.calls.setMetadata.length).toBe(writes);
      // 另起场景：所有主条目均已关闭 → 主条目与附件一并清空并隐藏视图。
      const f2 = await fixture("r174-clear-all-");
      try {
        f2.paseo.seedDoc("agent-a", {
          version: 1, agentId: "agent-a", nextSeq: 5, archivedAt: null, updatedAt: 1,
          items: [
            item({ id: "R1", status: "done" }), item({ id: "R2", status: "cancelled", mergedInto: "R1" }),
            item({ id: "R3", status: "cancelled" }),
          ],
        });
        const hidden = await f2.callControl("agent-a", "clear_closed");
        expect(hidden.visible).toBe(false);
        expect(f2.paseo.readDoc("agent-a")!.items).toEqual([]);
        expect(f2.paseo.readDoc("agent-a")!.nextSeq).toBe(5);
      } finally { await f2.dispose(); }
    } finally { await f.dispose(); }
  });

  it("live RPC：真实运行态只认探针观测到的 running/initializing，本机/远端带 hostLabel，离线远端降级不抛错，有效待确认卡与主控 running 同快照只读", async () => {
    const f = await fixture("r174-live-rpc-");
    try {
      const now = Date.now();
      const doc = {
        version: 1 as const, agentId: "agent-a", nextSeq: 8, archivedAt: null, updatedAt: now,
        items: [
          item({ id: "R1", title: "本机在办", status: "in_progress", assignees: [A] }),
          item({ id: "R2", title: "远端在办", status: "pending", assignees: [B] }),
          item({ id: "R3", title: "等确认", status: "waiting", assignees: [C], waitingCardId: "c-active" }),
          item({ id: "R4", title: "已完成不应查", status: "done", assignees: [D] }),
          item({ id: "R5", title: "已取消", status: "cancelled", assignees: [D] }),
        ],
      };
      f.paseo.seedDoc("agent-a", doc);
      seedActiveChoiceCard(f.paseo, "agent-a", "c-active");
      const raw = f.paseo.api as any;
      let controllerStatus: string | undefined = "running";
      const originalRef = raw.agents.ref.bind(raw.agents);
      raw.agents.ref = (id: string) => {
        const handle = originalRef(id);
        return {
          ...handle,
          refresh: async () => {
            const snap = await handle.refresh();
            if (!snap?.agent || id !== "agent-a") return snap;
            return { ...snap, agent: { ...snap.agent, status: controllerStatus, nextTurnPending: false } };
          },
        };
      };
      let remoteDisposed = 0;
      let remoteListCalls = 0;
      raw.hosts = {
        list: async () => ({
          self: { serverId: "srv_self", label: "我的主机" },
          hosts: [
            { serverId: "srv_remote", label: "远端A", status: "online", connectedAt: "2026-01-01T00:00:00.000Z", enabled: true },
            { serverId: "srv_offline", label: "离线B", status: "offline", connectedAt: null, enabled: true },
          ],
        }),
        client: async (serverId: string) => {
          expect(serverId).toBe("srv_remote");
          return {
            agents: {
              list: async (options: any) => {
                remoteListCalls += 1;
                const parent = options?.filter?.labels?.["paseo.parent-agent-id"];
                const entries = parent === "agent-a"
                  ? [
                      { agent: { id: B, status: "running", labels: { "paseo.parent-agent-id": parent } } },
                      { agent: { id: C, status: "idle", labels: { "paseo.parent-agent-id": parent } } },
                    ]
                  : [];
                return { entries, pageInfo: { hasMore: false } };
              },
            },
            dispose: async () => { remoteDisposed += 1; },
          };
        },
      };
      raw.agents.list = async (options: any) => {
        const parent = options?.filter?.labels?.["paseo.parent-agent-id"];
        const entries = parent === "agent-a"
          ? [
              { agent: { id: A, status: "running", labels: { "paseo.parent-agent-id": parent } } },
              { agent: { id: D, status: "running", labels: { "paseo.parent-agent-id": parent } } },
              { agent: { id: "44444444-4444-4444-8444-444444444449", status: "initializing", labels: { "paseo.parent-agent-id": parent } } },
            ]
          : [];
        return { entries, pageInfo: { hasMore: false } };
      };
      const writesBefore = f.paseo.calls.setMetadata.length;
      const live = async () => await f.handlers.get("requirement-checklist.live")!({ agentId: "agent-a" }, { paseo: f.paseo.api } as any) as RequirementLiveFacts;
      const result = await live();
      expect(requirementLiveFactsSchema.parse(result)).toEqual(result);
      expect(result.controllerRunning).toBe(true);
      expect(result.activeChoiceCardIds).toEqual(["c-active"]);
      expect(result.runningAssignees).toEqual({
        R1: [{ agentId: A, hostId: "self", hostLabel: "本机" }],
        R2: [{ agentId: B, hostId: "srv_remote", hostLabel: "远端A" }],
        R3: [],
      });
      expect(result.runningAssignees.R4).toBeUndefined();
      expect(result.runningAssignees.R5).toBeUndefined();
      expect(result.coverage.complete).toBe(false);
      expect(result.coverage.timedOut).toBe(false);
      expect(result.coverage.unobservedHosts).toEqual([{ hostId: "srv_offline", hostLabel: "离线B", status: "offline" }]);
      expect(remoteDisposed).toBe(1);
      expect(remoteListCalls).toBeGreaterThan(0);
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
      // 纯函数消费真实服务端事实：本机 → 执行中 · 本机；远端 → 执行中 · 远端A；idle 的 C 不冒充实跑。
      const byId = new Map(doc.items.map(entry => [entry.id, entry]));
      expect(deriveRequirementLiveSubline({ item: doc.items[0]!, byId, live: result })).toMatchObject({ icon: "CircleDot", text: "执行中 · 本机" });
      expect(deriveRequirementLiveSubline({ item: doc.items[1]!, byId, live: result })).toMatchObject({ icon: "CircleDot", text: "执行中 · 远端A" });
      expect(deriveRequirementLiveSubline({ item: doc.items[2]!, byId, live: result })).toMatchObject({ icon: "HelpCircle", text: "等你确认" });
      // 主控空闲后同一 RPC 返回 controllerRunning=false；live 只读不再写 metadata。
      controllerStatus = "idle";
      const idle = await live();
      expect(idle.controllerRunning).toBe(false);
      expect(deriveRequirementLiveSubline({ item: doc.items[0]!, byId, live: idle })).toMatchObject({ kind: "running" });
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
    } finally { await f.dispose(); }
  });
});
