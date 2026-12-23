import { describe, expect, it } from "vitest";
import {
  LEGACY_METADATA_KEY,
  METADATA_KEY,
  newRequirementSessionDoc,
  requirementItemSchema,
  requirementRpc,
  requirementSessionSchema,
  requirementStatusSchema,
  requirementSummarySchema,
  requirementViewSchema,
  type RequirementItem,
  type RequirementView,
} from "../../shared/contracts";
import {
  clearableRequirementCount,
  EMPTY_SUMMARY,
  HIDDEN_VIEW,
  openRequirementIds,
  partitionRequirements,
  requirementSessionState,
  requirementViewOf,
  summarizeRequirements,
} from "../../shared/requirements";

const item = (patch: Partial<RequirementItem> = {}): RequirementItem => ({
  id: "R1", title: "需求", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1, ...patch,
});

describe("共享契约 schema", () => {
  it("requirementStatusSchema 只接受五个状态（含 waiting，向后兼容既有四态）", () => {
    for (const status of ["pending", "in_progress", "waiting", "done", "cancelled"]) {
      expect(requirementStatusSchema.safeParse(status).success).toBe(true);
    }
    for (const bad of ["completed", "open", "", "PENDING"]) {
      expect(requirementStatusSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("requirementItemSchema 接受合法条目并拒绝越界字段", () => {
    expect(requirementItemSchema.safeParse(item()).success).toBe(true);
    expect(requirementItemSchema.safeParse(item({ latestNote: "变更说明" })).success).toBe(true);
    expect(requirementItemSchema.safeParse(item({ id: "" })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ id: "x".repeat(33) })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ title: "" })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ title: "x".repeat(161) })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ detail: "x".repeat(4001) })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ status: "completed" as never })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ revision: 0 })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ revision: -1 })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ revision: 1.5 })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ latestNote: "x".repeat(301) })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ createdAt: -1 })).success).toBe(false);
    expect(requirementItemSchema.safeParse(item({ updatedAt: 1.5 })).success).toBe(false);
  });

  it("requirementSummarySchema 与 requirementViewSchema 拒绝负数/非整数统计", () => {
    expect(requirementSummarySchema.safeParse(EMPTY_SUMMARY).success).toBe(true);
    expect(requirementSummarySchema.safeParse({ ...EMPTY_SUMMARY, total: -1 }).success).toBe(false);
    expect(requirementSummarySchema.safeParse({ ...EMPTY_SUMMARY, done: 0.5 }).success).toBe(false);
    expect(requirementSummarySchema.safeParse({ ...EMPTY_SUMMARY, waiting: -1 }).success).toBe(false);
    expect(requirementSummarySchema.safeParse({ ...EMPTY_SUMMARY, waiting: 0.5 }).success).toBe(false);
    const { waiting: _waiting, ...withoutWaiting } = EMPTY_SUMMARY;
    expect(requirementSummarySchema.safeParse(withoutWaiting).success).toBe(false);
    expect(requirementViewSchema.safeParse(HIDDEN_VIEW).success).toBe(true);
    expect(requirementViewSchema.safeParse({ ...HIDDEN_VIEW, sessionState: "closed" }).success).toBe(false);
    expect(requirementViewSchema.safeParse({ ...HIDDEN_VIEW, updatedAt: -1 }).success).toBe(false);
  });

  it("RPC 输入严格：agentId 边界、action 枚举、拒绝多余字段", () => {
    expect(requirementRpc.input.safeParse({ agentId: "a", action: "get" }).success).toBe(true);
    expect(requirementRpc.input.safeParse({ agentId: "a", action: "refresh" }).success).toBe(true);
    expect(requirementRpc.input.safeParse({ agentId: "a", action: "clear_closed" }).success).toBe(true);
    expect(requirementRpc.input.safeParse({ agentId: "a", action: "dismiss" }).success).toBe(false);
    expect(requirementRpc.input.safeParse({ agentId: "a", action: "close" }).success).toBe(false);
    expect(requirementRpc.input.safeParse({ agentId: "a", action: "CLEAR_CLOSED" }).success).toBe(false);
    expect(requirementRpc.input.safeParse({ agentId: "", action: "get" }).success).toBe(false);
    expect(requirementRpc.input.safeParse({ agentId: "x".repeat(257), action: "get" }).success).toBe(false);
    expect(requirementRpc.input.safeParse({ agentId: "a", action: "get", extra: 1 }).success).toBe(false);
    expect(requirementRpc.input.safeParse({ agentId: "a", action: "clear_closed", extra: 1 }).success).toBe(false);
    // get/refresh/clear_closed 分支不得携带 set_status 专属字段（严格判别联合）。
    expect(requirementRpc.input.safeParse({ agentId: "a", action: "get", itemId: "R1", status: "done" }).success).toBe(false);
  });

  it("set_status 判别分支：仅 done/cancelled，itemId 边界与 trim，拒绝多余字段", () => {
    expect(requirementRpc.input.safeParse({ agentId: "a", action: "set_status", itemId: "R1", status: "done" }).success).toBe(true);
    expect(requirementRpc.input.safeParse({ agentId: "a", action: "set_status", itemId: "R1", status: "cancelled" }).success).toBe(true);
    // 手动关单只能置为已结束状态；其余状态一律拒绝。
    for (const status of ["pending", "in_progress", "waiting", "completed", "DONE", ""]) {
      expect(requirementRpc.input.safeParse({ agentId: "a", action: "set_status", itemId: "R1", status }).success).toBe(false);
    }
    expect(requirementRpc.input.safeParse({ agentId: "a", action: "set_status", status: "done" }).success).toBe(false);
    expect(requirementRpc.input.safeParse({ agentId: "a", action: "set_status", itemId: "R1" }).success).toBe(false);
    expect(requirementRpc.input.safeParse({ agentId: "a", action: "set_status", itemId: "", status: "done" }).success).toBe(false);
    expect(requirementRpc.input.safeParse({ agentId: "a", action: "set_status", itemId: "   ", status: "done" }).success).toBe(false);
    expect(requirementRpc.input.safeParse({ agentId: "a", action: "set_status", itemId: "x".repeat(33), status: "done" }).success).toBe(false);
    expect(requirementRpc.input.safeParse({ agentId: "", action: "set_status", itemId: "R1", status: "done" }).success).toBe(false);
    expect(requirementRpc.input.safeParse({ agentId: "x".repeat(257), action: "set_status", itemId: "R1", status: "done" }).success).toBe(false);
    expect(requirementRpc.input.safeParse({ agentId: "a", action: "set_status", itemId: "R1", status: "done", extra: 1 }).success).toBe(false);
    // itemId 首尾空白在契约层 trim。
    const parsed = requirementRpc.input.parse({ agentId: "a", action: "set_status", itemId: " R1 ", status: "done" });
    expect(parsed).toEqual({ agentId: "a", action: "set_status", itemId: "R1", status: "done" });
  });

  it("metadata 顶层键与会话文档 schema：新键独占写入，旧键保留兼容，形状与旧文件账本完全一致", () => {
    expect(METADATA_KEY).toBe("session-workbench-requirements");
    expect(LEGACY_METADATA_KEY).toBe("requirement-checklist");
    const fresh = newRequirementSessionDoc("agent-a");
    expect(fresh).toEqual({ version: 1, agentId: "agent-a", nextSeq: 1, archivedAt: null, updatedAt: 0, items: [] });
    expect(requirementSessionSchema.safeParse(fresh).success).toBe(true);
    const doc = { ...fresh, nextSeq: 3, updatedAt: 9, items: [item()] };
    expect(requirementSessionSchema.safeParse(doc).success).toBe(true);
    expect(requirementSessionSchema.safeParse({ ...doc, version: 2 }).success).toBe(false);
    expect(requirementSessionSchema.safeParse({ ...doc, agentId: "" }).success).toBe(false);
    expect(requirementSessionSchema.safeParse({ ...doc, agentId: "x".repeat(257) }).success).toBe(false);
    expect(requirementSessionSchema.safeParse({ ...doc, nextSeq: 0 }).success).toBe(false);
    expect(requirementSessionSchema.safeParse({ ...doc, archivedAt: -1 }).success).toBe(false);
    expect(requirementSessionSchema.safeParse({ ...doc, updatedAt: 1.5 }).success).toBe(false);
    expect(requirementSessionSchema.safeParse({ ...doc, items: [item({ revision: 0 })] }).success).toBe(false);
  });
});

describe("统计口径与视图构造", () => {
  const mixed = [
    item({ id: "R1", status: "pending" }),
    item({ id: "R2", status: "in_progress" }),
    item({ id: "R3", status: "done" }),
    item({ id: "R4", status: "done" }),
    item({ id: "R5", status: "cancelled" }),
  ];

  it("activeTotal = pending + inProgress + waiting + done；total = activeTotal + cancelled", () => {
    expect(summarizeRequirements(mixed)).toEqual({
      total: 5, activeTotal: 4, pending: 1, inProgress: 1, waiting: 0, done: 2, cancelled: 1, merged: 0,
    });
    expect(summarizeRequirements([])).toEqual(EMPTY_SUMMARY);
    expect(summarizeRequirements([item({ status: "cancelled" })])).toEqual({
      total: 1, activeTotal: 0, pending: 0, inProgress: 0, waiting: 0, done: 0, cancelled: 1, merged: 0,
    });
  });

  it("waiting 计入 activeTotal 与完成分母；纯待确认会话仍是 active", () => {
    const withWaiting = [
      item({ id: "R1", status: "waiting" }),
      item({ id: "R2", status: "done" }),
      item({ id: "R3", status: "cancelled" }),
    ];
    expect(summarizeRequirements(withWaiting)).toEqual({
      total: 3, activeTotal: 2, pending: 0, inProgress: 0, waiting: 1, done: 1, cancelled: 1, merged: 0,
    });
    expect(requirementSessionState(summarizeRequirements(withWaiting))).toBe("active");
    expect(requirementSessionState(summarizeRequirements([item({ status: "waiting" })]))).toBe("active");
    // 待确认条目全部落定后才 completed。
    expect(requirementSessionState(summarizeRequirements([item({ status: "done" }), item({ id: "R2", status: "waiting" })]))).toBe("active");
  });

  it("sessionState：全部有效需求完成才 completed；全取消或空清单仍 active", () => {
    expect(requirementSessionState(summarizeRequirements(mixed))).toBe("active");
    expect(requirementSessionState(summarizeRequirements([item({ status: "done" })]))).toBe("completed");
    expect(requirementSessionState(summarizeRequirements([item({ status: "done" }), item({ id: "R2", status: "cancelled" })]))).toBe("completed");
    expect(requirementSessionState(summarizeRequirements([item({ status: "cancelled" })]))).toBe("active");
    expect(requirementSessionState(EMPTY_SUMMARY)).toBe("active");
    expect(requirementSessionState(summarizeRequirements([item({ status: "done" }), item({ id: "R2", status: "in_progress" })]))).toBe("active");
  });

  it("openIds 含 pending / in_progress / waiting，按新执行顺序输出（派单169 R66）", () => {
    // 同为默认 medium：已开始的 R2(in_progress) 先于未开始的 R1(pending)。
    expect(openRequirementIds(mixed)).toEqual(["R2", "R1"]);
    expect(openRequirementIds([])).toEqual([]);
    expect(openRequirementIds([item({ status: "done" }), item({ id: "R2", status: "cancelled" })])).toEqual([]);
    expect(openRequirementIds([
      item({ id: "R1", status: "waiting" }),
      item({ id: "R2", status: "done" }),
      item({ id: "R3", status: "in_progress" }),
      item({ id: "R4", status: "pending" }),
    ])).toEqual(["R3", "R4", "R1"]);
  });

  it("HIDDEN_VIEW 是冻结的零值视图", () => {
    expect(HIDDEN_VIEW).toEqual({
      visible: false, sessionState: "active", items: [], summary: EMPTY_SUMMARY, updatedAt: null,
    });
    expect(Object.isFrozen(HIDDEN_VIEW)).toBe(true);
  });

  it("requirementViewOf：null/归档/空清单一律隐藏，正常会话可见且口径正确", () => {
    expect(requirementViewOf(null)).toEqual(HIDDEN_VIEW);
    expect(requirementViewOf(undefined)).toEqual(HIDDEN_VIEW);
    expect(requirementViewOf({ items: [], archivedAt: null, updatedAt: 0 })).toEqual(HIDDEN_VIEW);
    expect(requirementViewOf({ items: mixed, archivedAt: 123, updatedAt: 9 })).toEqual(HIDDEN_VIEW);
    const view = requirementViewOf({ items: mixed, archivedAt: null, updatedAt: 9 });
    expect(view.visible).toBe(true);
    expect(view.sessionState).toBe("active");
    expect(view.summary).toEqual(summarizeRequirements(mixed));
    expect(view.updatedAt).toBe(9);
    expect(view.items).toEqual(mixed);
    expect(requirementViewSchema.safeParse(view).success).toBe(true);
    const completed = requirementViewOf({ items: [item({ status: "done" })], archivedAt: null, updatedAt: 2 });
    expect(completed.sessionState).toBe("completed");
  });
});

describe("clearableRequirementCount 可清理条数", () => {
  const viewOf = (items: RequirementItem[], patch: Partial<RequirementView> = {}): RequirementView => ({
    visible: items.length > 0,
    sessionState: "active",
    items,
    summary: summarizeRequirements(items),
    updatedAt: 1,
    ...patch,
  });

  it("null/undefined/隐藏视图/空清单一律为 0", () => {
    expect(clearableRequirementCount(null)).toBe(0);
    expect(clearableRequirementCount(undefined)).toBe(0);
    expect(clearableRequirementCount(HIDDEN_VIEW)).toBe(0);
    expect(clearableRequirementCount(viewOf([]))).toBe(0);
    expect(clearableRequirementCount(viewOf([item({ status: "done" })], { visible: false }))).toBe(0);
  });

  it("仅未完成项为 0；有 done/cancelled 返回合计个数", () => {
    expect(clearableRequirementCount(viewOf([item()]))).toBe(0);
    expect(clearableRequirementCount(viewOf([item({ status: "in_progress" })]))).toBe(0);
    expect(clearableRequirementCount(viewOf([item(), item({ id: "R2", status: "in_progress" })]))).toBe(0);
    expect(clearableRequirementCount(viewOf([item({ status: "done" })]))).toBe(1);
    expect(clearableRequirementCount(viewOf([item({ status: "cancelled" })]))).toBe(1);
    expect(clearableRequirementCount(viewOf([item({ status: "done" }), item({ id: "R2", status: "cancelled" })]))).toBe(2);
    expect(clearableRequirementCount(viewOf([
      item(), item({ id: "R2", status: "in_progress" }), item({ id: "R3", status: "done" }),
      item({ id: "R4", status: "done" }), item({ id: "R5", status: "cancelled" }),
    ]))).toBe(3);
  });
});

describe("partitionRequirements 未完成置顶/已结束沉底（顺序取自 sortRequirements 唯一实现）", () => {
  it("open 组可推进在前（同为 medium 时已开始先于未开始），等用户在后；closed 组 done 先于 cancelled 保持稳定", () => {
    const items = [
      item({ id: "R1", status: "pending" }),
      item({ id: "R2", status: "done" }),
      item({ id: "R3", status: "in_progress" }),
      item({ id: "R4", status: "cancelled" }),
      item({ id: "R5", status: "pending" }),
      item({ id: "R6", status: "in_progress" }),
      item({ id: "R7", status: "done" }),
      item({ id: "R8", status: "cancelled" }),
      item({ id: "R9", status: "waiting" }),
      item({ id: "R10", status: "waiting" }),
    ];
    const { open, closed } = partitionRequirements(items);
    expect(open.map(entry => entry.id)).toEqual(["R3", "R6", "R1", "R5", "R9", "R10"]);
    expect(closed.map(entry => entry.id)).toEqual(["R2", "R7", "R4", "R8"]);
  });

  it("空清单与单组边界", () => {
    expect(partitionRequirements([])).toEqual({ open: [], closed: [] });
    const onlyOpen = partitionRequirements([item({ status: "pending" }), item({ id: "R2", status: "in_progress" })]);
    expect(onlyOpen.open.map(entry => entry.id)).toEqual(["R2", "R1"]);
    expect(onlyOpen.closed).toEqual([]);
    const onlyClosed = partitionRequirements([item({ status: "cancelled" }), item({ id: "R2", status: "done" })]);
    expect(onlyClosed.open).toEqual([]);
    expect(onlyClosed.closed.map(entry => entry.id)).toEqual(["R2", "R1"]);
  });

  it("不修改入参数组", () => {
    const items = [item({ id: "R1", status: "done" }), item({ id: "R2", status: "pending" })];
    const snapshot = items.map(entry => entry.id);
    partitionRequirements(items);
    expect(items.map(entry => entry.id)).toEqual(snapshot);
  });
});
