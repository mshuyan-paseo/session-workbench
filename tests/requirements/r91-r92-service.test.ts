import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  requirementBriefItemSchema,
  requirementItemSchema,
  type RequirementItem,
  type RequirementSessionDoc,
} from "../../shared/contracts";
import { toRequirementBriefItem } from "../../shared/requirements";
import { legacySessionFileFor } from "../../server/requirements/store";
import { cleanupFixtureRoots, fixture, seedActiveChoiceCard } from "./helpers";

/**
 * 派单 240-B：R91 归属登记（assignees）与 R92 需求 upsert 硬约束（整批拒绝、零落盘）。
 */

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupFixtureRoots();
});

/** 生成合法完整 UUID（小写）。 */
const uid = (n: number): string => `${n.toString(16).padStart(8, "0")}-aaaa-4bbb-8ccc-${n.toString(16).padStart(12, "0")}`;
const U1 = uid(1);
const U2 = uid(2);
const U3 = uid(3);

const storedItem = (id: string, patch: Partial<RequirementItem> = {}): RequirementItem => ({
  id,
  title: `需求 ${id}`,
  detail: "",
  status: "pending",
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  ...patch,
});

const docWith = (agentId: string, items: RequirementItem[]): RequirementSessionDoc => ({
  version: 1,
  agentId,
  nextSeq: items.reduce((max, item) => Math.max(max, Number(/^R(\d+)$/.exec(item.id)?.[1] ?? 0) + 1), 1),
  archivedAt: null,
  updatedAt: 1,
  items,
});

const fixMethodCount = (text: string): number => ["①", "②", "③", "④", "⑤"].filter(mark => text.includes(mark)).length;

// ---------------------------------------------------------------------------
// R91：assignees 契约、存储、精简回显、旧数据与迁移
// ---------------------------------------------------------------------------

describe("R91 assignees 契约与存储", () => {
  it("旧数据无 assignees 照常解析；合法完整 UUID 数组可选；非法格式/超 10 个被 schema 拒绝", () => {
    const legacy = requirementItemSchema.parse(storedItem("R1"));
    expect(legacy.assignees).toBeUndefined();
    expect(requirementBriefItemSchema.parse({ id: "R1", title: "旧条目", status: "pending", revision: 1, updatedAt: 1 }).assignees).toBeUndefined();
    const withAssignees = requirementItemSchema.parse(storedItem("R1", { assignees: [U1, U2] }));
    expect(withAssignees.assignees).toEqual([U1, U2]);
    expect(requirementBriefItemSchema.parse({ id: "R1", title: "x", status: "pending", revision: 1, updatedAt: 1, assignees: [U1] }).assignees).toEqual([U1]);
    expect(requirementItemSchema.safeParse(storedItem("R1", { assignees: ["not-a-uuid"] })).success).toBe(false);
    expect(requirementItemSchema.safeParse(storedItem("R1", { assignees: ["11111111-1111-4111-8111-11111111111"] })).success).toBe(false);
    expect(requirementItemSchema.safeParse(storedItem("R1", { assignees: "11111111-1111-4111-8111-111111111111" as any })).success).toBe(false);
    expect(requirementItemSchema.safeParse(storedItem("R1", { assignees: Array.from({ length: 10 }, (_, i) => uid(i + 1)) })).success).toBe(true);
    expect(requirementItemSchema.safeParse(storedItem("R1", { assignees: Array.from({ length: 11 }, (_, i) => uid(i + 1)) })).success).toBe(false);
  });

  it("精简回显保留 assignees（无值/空数组不出现），仍不泄漏 detail 与未知字段", () => {
    const full = storedItem("R1", { detail: "很长的正文", assignees: [U1, U2], createdAt: 9, unknownField: "x" } as any);
    const brief = toRequirementBriefItem(full);
    expect(brief.assignees).toEqual([U1, U2]);
    expect("detail" in brief).toBe(false);
    expect("createdAt" in brief).toBe(false);
    expect("unknownField" in brief).toBe(false);
    expect(requirementBriefItemSchema.safeParse(brief).success).toBe(true);
    expect(toRequirementBriefItem(storedItem("R2", { assignees: [] })).assignees).toBeUndefined();
    expect(toRequirementBriefItem(storedItem("R3"))).not.toHaveProperty("assignees");
  });

  it("新增/更新 assignees：完整覆写、去重、小写规范化、[] 清空；只改其他字段时保留；精简与全文回显同步", async () => {
    const f = await fixture("r91-assignees-crud-");
    try {
      const created = await f.callUpsert("agent-a", [{ title: "需求一", assignees: [U1.toUpperCase(), U1, U2] }]);
      expect(created.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[0]!.assignees).toEqual([U1, U2]);
      expect(created.structuredContent.items[0].assignees).toEqual([U1, U2]);
      // 未传 assignees 的更新保留原值。
      const progressed = await f.callUpsert("agent-a", [{ id: "R1", remaining: "下一步" }]);
      expect(progressed.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[0]!.assignees).toEqual([U1, U2]);
      // 整体覆写（不是追加）。
      const overwritten = await f.callUpsert("agent-a", [{ id: "R1", assignees: [U3, U3] }]);
      expect(overwritten.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[0]!.assignees).toEqual([U3]);
      expect(overwritten.structuredContent.items[0].assignees).toEqual([U3]);
      // 默认精简与 includeDetail 均回显。
      const listed = await f.callList("agent-a");
      expect(listed.structuredContent.items[0].assignees).toEqual([U3]);
      const detailed = await f.callList("agent-a", { includeDetail: true });
      expect(detailed.structuredContent.items[0].assignees).toEqual([U3]);
      // [] 清空字段（存储中不再残留空数组）。
      const cleared = await f.callUpsert("agent-a", [{ id: "R1", assignees: [] }]);
      expect(cleared.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[0]).not.toHaveProperty("assignees");
      expect(cleared.structuredContent.items[0]).not.toHaveProperty("assignees");
      expect((await f.callList("agent-a")).structuredContent.items[0]).not.toHaveProperty("assignees");
    } finally { await f.dispose(); }
  });

  it("assignees 校验：非完整 UUID、非数组、去重后超过 10 个一律整批拒绝零落盘；10 个通过", async () => {
    const f = await fixture("r91-assignees-invalid-");
    try {
      const seed = await f.callUpsert("agent-a", [{ title: "已存在需求", size: "large", status: "pending" }]);
      expect(seed.isError).toBeUndefined();
      const before = structuredClone(f.paseo.readDoc("agent-a")!);
      for (const bad of [
        [{ title: "坏登记", assignees: ["not-a-uuid"] }],
        [{ title: "坏登记", assignees: [U1, "123"] }],
        [{ title: "坏登记", assignees: U1 }],
        [{ id: "R1", assignees: ["short-id"] }],
        [{ id: "R1", assignees: Array.from({ length: 11 }, (_, i) => uid(i + 1)) }],
        [{ title: "合法但夹带坏项", assignees: [U1] }, { title: "坏项", assignees: ["zzzzzzzz-aaaa-4bbb-8ccc-111111111111"] }],
      ] as any[]) {
        const callsBefore = f.paseo.calls.setMetadata.length;
        const result = await f.callUpsert("agent-a", bad);
        expect(result.isError, JSON.stringify(bad)).toBe(true);
        expect(result.structuredContent.error).toContain("assignees");
        expect(f.paseo.calls.setMetadata.length).toBe(callsBefore);
        expect(f.paseo.readDoc("agent-a")).toEqual(before);
      }
      // 10 个去重后的完整 UUID 通过；重复项去重后不超过 10 个也通过。
      const ten = Array.from({ length: 10 }, (_, i) => uid(i + 20));
      const ok = await f.callUpsert("agent-a", [{ title: "满额登记", assignees: ten }]);
      expect(ok.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[1]!.assignees).toEqual(ten);
      const deduped = await f.callUpsert("agent-a", [{ id: "R2", assignees: [...ten, ...ten] }]);
      expect(deduped.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[1]!.assignees).toEqual(ten);
    } finally { await f.dispose(); }
  });

  it("旧文档（无 assignees 字段）读取/列表/更新照常；被并入项不可改 assignees，合并时也不能夹带 assignees", async () => {
    const f = await fixture("r91-assignees-legacy-");
    try {
      const legacy = docWith("agent-a", [
        storedItem("R1", { title: "旧条目一", size: "small", batch: "old", area: "core" }),
        storedItem("R2", { title: "旧条目二", detail: "原文", mergedInto: "R1", status: "cancelled", mergedFromStatus: "pending" }),
      ]);
      legacy.nextSeq = 3;
      f.paseo.seedDoc("agent-a", legacy);
      const listed = await f.callList("agent-a");
      expect(listed.isError).toBeUndefined();
      expect(listed.structuredContent.items.find((item: any) => item.id === "R1").assignees).toBeUndefined();
      const updated = await f.callUpsert("agent-a", [{ id: "R1", assignees: [U1] }]);
      expect(updated.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[0]!.assignees).toEqual([U1]);
      // 被并入项不能直接改 assignees（也不得夹带在合并请求里）。
      const locked = await f.callUpsert("agent-a", [{ id: "R2", assignees: [U2] }]);
      expect(locked.isError).toBe(true);
      const created = await f.callUpsert("agent-a", [{ title: "新条目", detail: "新正文", assignees: [U3] }]);
      expect(created.isError).toBeUndefined();
      const mergeWithAssignees = await f.callUpsert("agent-a", [
        { id: "R3", mergedInto: "R1", assignees: [U2] },
        { id: "R1", detail: "合并后正文" },
      ]);
      expect(mergeWithAssignees.isError).toBe(true);
      expect(f.paseo.readDoc("agent-a")!.items.find(item => item.id === "R3")!.mergedInto).toBeUndefined();
      // 不带 assignees 的正常合并仍可成功。
      const merged = await f.callUpsert("agent-a", [
        { id: "R3", mergedInto: "R1" },
        { id: "R1", detail: "合并后正文" },
      ]);
      expect(merged.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[0]!.assignees).toEqual([U1]);
    } finally { await f.dispose(); }
  });

  it("工具入参 schema 收录 assignees 并拒绝畸形输入", async () => {
    const f = await fixture("r91-assignees-schema-");
    try {
      const ok = (entry: unknown) => f.upsert.input.safeParse({ items: [entry] }).success;
      expect(ok({ id: "R1", assignees: [U1] })).toBe(true);
      expect(ok({ id: "R1", assignees: [] })).toBe(true);
      expect(ok({ title: "新需求", assignees: [U1, U2] })).toBe(true);
      expect(ok({ id: "R1", assignees: "not-array" })).toBe(false);
      expect(ok({ id: "R1", assignees: ["not-uuid"] })).toBe(false);
      expect(ok({ id: "R1", assignees: Array.from({ length: 11 }, (_, i) => uid(i + 1)) })).toBe(false);
      expect(ok({ id: "R1", assignees: [1] })).toBe(false);
    } finally { await f.dispose(); }
  });

  it("旧账本迁移无损保留 assignees，同时旧数据（无该字段）照常可读", async () => {
    const legacyA = docWith("agent-old", [storedItem("R1", { title: "旧数据", status: "pending" })]);
    const legacyB = docWith("agent-newfield", [
      storedItem("R1", { title: "带登记", status: "in_progress", assignees: [U1, U2] }),
      storedItem("R2", { title: "待办", status: "pending" }),
    ]);
    legacyB.nextSeq = 3;
    const f = await fixture("r91-migrate-", async root => {
      await mkdir(join(root, "sessions"), { recursive: true });
      const sessions: Record<string, unknown> = {};
      for (const doc of [legacyA, legacyB]) {
        const file = legacySessionFileFor(doc.agentId);
        await writeFile(join(root, file), JSON.stringify(doc));
        sessions[doc.agentId] = { file, hasItems: doc.items.length > 0, archivedAt: doc.archivedAt, updatedAt: doc.updatedAt };
      }
      await writeFile(join(root, "index.json"), JSON.stringify({ version: 1, sessions }));
    });
    try {
      f.paseo.ensureRecord("agent-old");
      f.paseo.ensureRecord("agent-newfield");
      const oldView = await f.callControl("agent-old");
      expect(oldView.items[0]).not.toHaveProperty("assignees");
      expect(f.paseo.readDoc("agent-old")).toEqual(legacyA);
      const newView = await f.callControl("agent-newfield");
      expect(newView.items[0]!.assignees).toEqual([U1, U2]);
      expect(f.paseo.readDoc("agent-newfield")).toEqual(legacyB);
      expect(f.paseo.readDoc("agent-newfield")!.items[1]).not.toHaveProperty("assignees");
      const listed = await f.callList("agent-newfield");
      expect(listed.structuredContent.items.find((item: any) => item.id === "R1").assignees).toEqual([U1, U2]);
      // 迁移后继续可写，编号从 R3 续发。
      const next = await f.callUpsert("agent-newfield", [{ title: "迁移后新增", assignees: [U3] }]);
      expect(next.structuredContent.createdIds).toEqual(["R3"]);
      expect(f.paseo.readDoc("agent-newfield")!.items[2]!.assignees).toEqual([U3]);
    } finally { await f.dispose(); }
  });
});

// ---------------------------------------------------------------------------
// R92.1 开工顺序硬约束
// ---------------------------------------------------------------------------

describe("R92.1 开工顺序硬约束（整批拒绝、零落盘）", () => {
  const seedLargeSmall = async (f: Awaited<ReturnType<typeof fixture>>) => {
    const seeded = await f.callUpsert("agent-a", [
      { title: "小修复", size: "small", status: "pending", remaining: "只差回归" },
      { title: "大重构", size: "large", status: "pending", remaining: "搭骨架" },
    ]);
    expect(seeded.isError).toBeUndefined();
    expect(seeded.structuredContent.createdIds).toEqual(["R1", "R2"]);
  };

  it("本次把大需求从 pending 改为 in_progress，仍有更小可推进 pending 且未写明原因 → 拒绝并点名编号与三类改法，整批零落盘", async () => {
    const f = await fixture("r92-order-reject-");
    try {
      await seedLargeSmall(f);
      const before = structuredClone(f.paseo.readDoc("agent-a")!);
      const writesBefore = f.paseo.calls.setMetadata.length;
      const rejected = await f.callUpsert("agent-a", [
        { id: "R2", status: "in_progress", remaining: "开始搭骨架" },
        { title: "同批合法新条目", size: "large" },
      ]);
      expect(rejected.isError).toBe(true);
      const error: string = rejected.structuredContent.error;
      expect(error).toContain("整批未写入");
      expect(error).toContain("R2");
      expect(error).toContain("R1");
      expect(error).toContain("暂不开工");
      expect(error).toContain("userPriority");
      expect(error).toContain("一并改为 in_progress");
      expect(fixMethodCount(error)).toBe(3);
      // 整批零落盘：被拒批次里的合法新条目、更新说明、revision 全未写入，metadata 写入次数不变。
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
      expect(f.paseo.readDoc("agent-a")!.nextSeq).toBe(3);
      expect(f.paseo.readDoc("agent-a")!.items[1]).toMatchObject({ status: "pending", revision: 1 });
      // 之后仍可按正确方式开工：同批让更小项一并开工，或为它写明暂不开工原因。
      const ok = await f.callUpsert("agent-a", [
        { id: "R2", status: "in_progress", changeNote: "已补齐" },
        { id: "R1", changeNote: "暂不开工：先验证顺序硬约束" },
      ]);
      expect(ok.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[1]!.status).toBe("in_progress");
      expect(f.paseo.readDoc("agent-a")!.items[0]!.status).toBe("pending");
    } finally { await f.dispose(); }
  });

  it("放行一：同一次调用把更小 pending 一并改为 in_progress", async () => {
    const f = await fixture("r92-order-same-batch-");
    try {
      await seedLargeSmall(f);
      const ok = await f.callUpsert("agent-a", [
        { id: "R2", status: "in_progress", doneWhen: "大重构完成" },
        { id: "R1", status: "in_progress", doneWhen: "小修复验收" },
      ]);
      expect(ok.isError).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items.map(item => item.status)).toEqual(["in_progress", "in_progress"]);
    } finally { await f.dispose(); }
  });

  it("放行二：同一次调用给更小 pending 写明「暂不开工：原因」；此前已写明的有效原因同样放行", async () => {
    const f = await fixture("r92-order-defer-");
    try {
      await seedLargeSmall(f);
      const sameCall = await f.callUpsert("agent-a", [
        { id: "R2", status: "in_progress", doneWhen: "大重构完成" },
        { id: "R1", changeNote: "暂不开工：等用户确认视觉稿后再改小项" },
      ]);
      expect(sameCall.isError).toBeUndefined();
      let doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items[1]!.status).toBe("in_progress");
      expect(doc.items[0]!.latestNote).toBe("暂不开工：等用户确认视觉稿后再改小项");
      // 回到 pending 的小项保留有效原因，再次把大需求改为 in_progress 仍放行。
      const back = await f.callUpsert("agent-a", [{ id: "R1", status: "pending" }]);
      expect(back.isError).toBeUndefined();
      const again = await f.callUpsert("agent-a", [{ id: "R2", status: "pending" }]);
      expect(again.isError).toBeUndefined();
      const restarted = await f.callUpsert("agent-a", [{ id: "R2", status: "in_progress" }]);
      expect(restarted.isError).toBeUndefined();
      doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items[1]!.status).toBe("in_progress");
      expect(doc.items[0]!.status).toBe("pending");
    } finally { await f.dispose(); }
  });

  it("放行三：目标需求 userPriority:true（同批设置或此前已持久化）即放行", async () => {
    const f = await fixture("r92-order-priority-");
    try {
      await seedLargeSmall(f);
      const sameCall = await f.callUpsert("agent-a", [
        { id: "R2", status: "in_progress", userPriority: true, userPriorityReason: "用户明确要求先做大重构" },
      ]);
      expect(sameCall.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[1]).toMatchObject({ status: "in_progress", userPriority: true });
      // 已持久化优先：后续再次显式传 in_progress 不重复要求理由，仍放行。
      const persisted = await f.callUpsert("agent-a", [{ id: "R2", status: "in_progress", remaining: "下一步" }]);
      expect(persisted.isError).toBeUndefined();
      // 另一组：先给目标持久化 userPriority（仍为 pending），之后单独开工无需再传。
      const g = await fixture("r92-order-priority2-");
      try {
        await seedLargeSmall(g);
        const marked = await g.callUpsert("agent-a", [{ id: "R2", userPriority: true, userPriorityReason: "用户指定先做" }]);
        expect(marked.isError).toBeUndefined();
        const started = await g.callUpsert("agent-a", [{ id: "R2", status: "in_progress" }]);
        expect(started.isError).toBeUndefined();
        expect(g.paseo.readDoc("agent-a")!.items[1]!.status).toBe("in_progress");
      } finally { await g.dispose(); }
    } finally { await f.dispose(); }
  });

  it("无效原因（空原因/无前缀）不算写明；被阻塞或 waiting 的更小 pending 不阻挡；同尺寸与更大 pending 不阻挡", async () => {
    const f = await fixture("r92-order-boundaries-");
    try {
      // 空原因/普通备注不豁免。
      await f.callUpsert("agent-a", [
        { title: "小修复", size: "small", status: "pending", changeNote: "暂不开工：" },
        { title: "大重构", size: "large", status: "pending" },
      ]);
      const blankReason = await f.callUpsert("agent-a", [{ id: "R2", status: "in_progress" }]);
      expect(blankReason.isError).toBe(true);
      expect(blankReason.structuredContent.error).toContain("R1");
      const plainNote = await f.callUpsert("agent-a", [{ id: "R1", changeNote: "只是补一句进展" }, { id: "R2", status: "in_progress" }]);
      expect(plainNote.isError).toBe(true);
      // 写明真实原因（同批覆盖掉普通备注）后放行。
      const deferred = await f.callUpsert("agent-a", [
        { id: "R1", changeNote: "暂不开工：等用户拍板" },
        { id: "R2", status: "in_progress" },
      ]);
      expect(deferred.isError).toBeUndefined();
    } finally { await f.dispose(); }

    const g = await fixture("r92-order-not-advanceable-");
    try {
      seedActiveChoiceCard(g.paseo, "agent-a");
      const seeded = await g.callUpsert("agent-a", [
        { title: "被等的大前置", size: "large", status: "pending" },
        { title: "受阻小修", size: "small", status: "pending", blockedBy: [{ id: "R1", evidence: "改同一处代码：shared/a.ts" }] },
        { title: "等用户小项", size: "small", status: "waiting" },
        { title: "大重构", size: "large", status: "pending" },
        { title: "同尺寸大项", size: "large", status: "pending" },
      ]);
      expect(seeded.isError).toBeUndefined();
      // 更小 pending 只有 R2（受阻）与 R3（waiting），均不可推进；R5 与目标同尺寸不算更小 → 放行。
      const ok = await g.callUpsert("agent-a", [{ id: "R4", status: "in_progress" }]);
      expect(ok.isError).toBeUndefined();
      expect(g.paseo.readDoc("agent-a")!.items[3]!.status).toBe("in_progress");
    } finally { await g.dispose(); }
  });

  it("新建即 in_progress 的大需求、从 done 重开为 in_progress 同样受约束；已是 in_progress 的继续更新不触发", async () => {
    const f = await fixture("r92-order-new-and-existing-");
    try {
      const seeded = await f.callUpsert("agent-a", [
        { title: "小修复", size: "small", status: "pending" },
        { title: "已完成大项", size: "large", status: "done" },
      ]);
      expect(seeded.isError).toBeUndefined();
      // 新建即开工的大需求被拒，且该新条目也零落盘。
      const rejectedNew = await f.callUpsert("agent-a", [
        { title: "大重构", size: "large", status: "in_progress" },
        { title: "合法小项", size: "small", status: "pending" },
      ]);
      expect(rejectedNew.isError).toBe(true);
      expect(rejectedNew.structuredContent.error).toContain("R3");
      expect(rejectedNew.structuredContent.error).toContain("R1");
      expect(f.paseo.readDoc("agent-a")!.items.map(item => item.title)).toEqual(["小修复", "已完成大项"]);
      // 从 done 重开为 in_progress。
      const reopened = await f.callUpsert("agent-a", [{ id: "R2", status: "in_progress" }]);
      expect(reopened.isError).toBe(true);
      expect(reopened.structuredContent.error).toContain("R2");
      expect(f.paseo.readDoc("agent-a")!.items[1]!.status).toBe("done");
      // 先合法开工大项（无更小 pending），之后再产生更小 pending；已是 in_progress 的普通更新/重复传 in_progress 不触发。
      const g = await fixture("r92-order-already-");
      try {
        expect((await g.callUpsert("agent-a", [{ title: "大重构", size: "large", status: "in_progress" }])).isError).toBeUndefined();
        expect((await g.callUpsert("agent-a", [{ title: "新到小修复", size: "small", status: "pending" }])).isError).toBeUndefined();
        const progressed = await g.callUpsert("agent-a", [{ id: "R1", status: "in_progress", remaining: "补进展" }]);
        expect(progressed.isError).toBeUndefined();
        expect(progressed.structuredContent.nudges.some((text: string) => text.startsWith("顺序提醒："))).toBe(true);
        expect(g.paseo.readDoc("agent-a")!.items[0]!.remaining).toBe("补进展");
      } finally { await g.dispose(); }
    } finally { await f.dispose(); }
  });

  it("多个更小 pending 中只要有一个未写明原因就拒绝，错误只点名未解决者并给出三种以内改法", async () => {
    const f = await fixture("r92-order-multiple-");
    try {
      await f.callUpsert("agent-a", [
        { title: "小修复A", size: "small", status: "pending" },
        { title: "小修复B", size: "small", status: "pending", changeNote: "暂不开工：等接口就绪" },
        { title: "中修复", size: "medium", status: "pending" },
        { title: "大重构", size: "large", status: "pending" },
      ]);
      const rejected = await f.callUpsert("agent-a", [{ id: "R4", status: "in_progress" }]);
      expect(rejected.isError).toBe(true);
      const error: string = rejected.structuredContent.error;
      expect(error).toContain("R4");
      expect(error).toContain("R1");
      expect(error).toContain("R3");
      expect(error).not.toContain("R2");
      expect(fixMethodCount(error)).toBe(3);
      expect(f.paseo.readDoc("agent-a")!.items[3]!.status).toBe("pending");
    } finally { await f.dispose(); }
  });
});

// ---------------------------------------------------------------------------
// R92.2 分批硬约束
// ---------------------------------------------------------------------------

describe("R92.2 分批硬约束（整批拒绝、零落盘）", () => {
  it("显式把 large 放进已有 small 的 batch → 新形成大小悬殊混批，拒绝并点名批次与编号，整批零落盘", async () => {
    const f = await fixture("r92-batch-size-reject-");
    try {
      expect((await f.callUpsert("agent-a", [
        { title: "小修", size: "small", status: "pending", area: "core", batch: "v1" },
      ])).isError).toBeUndefined();
      const before = structuredClone(f.paseo.readDoc("agent-a")!);
      const writesBefore = f.paseo.calls.setMetadata.length;
      const rejected = await f.callUpsert("agent-a", [
        { title: "大重构", size: "large", status: "pending", area: "core", batch: "v1" },
        { title: "无关合法新项", size: "small", status: "pending", area: "other", batch: "v2" },
      ]);
      expect(rejected.isError).toBe(true);
      const error: string = rejected.structuredContent.error;
      expect(error).toContain("整批未写入");
      expect(error).toContain("v1");
      expect(error).toContain("R1");
      expect(error).toContain("R2");
        expect(error).toContain("small");
      expect(error).toContain("large");
      expect(fixMethodCount(error)).toBe(3);
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
      expect(f.paseo.readDoc("agent-a")!.items).toHaveLength(1);
    } finally { await f.dispose(); }
  });

  it("显式把不同 area 的条目放进同一 batch → 新形成跨 area 混批，拒绝；area 比较忽略大小写与首尾空格", async () => {
    const f = await fixture("r92-batch-area-reject-");
    try {
      expect((await f.callUpsert("agent-a", [
        { title: "核心小项", size: "small", status: "pending", area: "Core", batch: "v1" },
        { title: "核心中项", size: "medium", status: "pending", area: "  core  ", batch: "v1" },
      ])).isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items.map(item => item.area)).toEqual(["Core", "core"]);
      const before = structuredClone(f.paseo.readDoc("agent-a")!);
      const rejected = await f.callUpsert("agent-a", [
        { title: "另一模块中项", size: "medium", status: "pending", area: "Other", batch: "v1" },
      ]);
      expect(rejected.isError).toBe(true);
      const error: string = rejected.structuredContent.error;
      expect(error).toContain("v1");
      expect(error).toContain("跨 area");
      expect(error).toContain("R1");
      expect(error).toContain("R2");
      expect(error).toContain("Other");
      expect(fixMethodCount(error)).toBe(3);
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
    } finally { await f.dispose(); }
  });

  it("显式 batch 把既有条目移入另一批造成新混批、或显式 area 改写既有条目造成跨 area → 拒绝", async () => {
    const f = await fixture("r92-batch-move-");
    try {
      await f.callUpsert("agent-a", [
        { title: "批内小项", size: "small", status: "pending", area: "core", batch: "v1" },
        { title: "批内中项", size: "medium", status: "pending", area: "core", batch: "v1" },
        { title: "批外大项", size: "large", status: "pending", area: "core" },
      ]);
      // 移动大项进 v1：新形成 small+large。
      const movedIn = await f.callUpsert("agent-a", [{ id: "R3", batch: "v1" }]);
      expect(movedIn.isError).toBe(true);
      expect(movedIn.structuredContent.error).toContain("v1");
      expect(movedIn.structuredContent.error).toContain("R1");
      expect(movedIn.structuredContent.error).toContain("R3");
      expect(f.paseo.readDoc("agent-a")!.items[2]!.batch).toBeUndefined();
      // 显式改写既有条目 area → 跨 area。
      const areaChanged = await f.callUpsert("agent-a", [{ id: "R2", area: "other" }]);
      expect(areaChanged.isError).toBe(true);
      expect(areaChanged.structuredContent.error).toContain("跨 area");
      expect(areaChanged.structuredContent.error).toContain("R2");
      expect(f.paseo.readDoc("agent-a")!.items[1]!.area).toBe("core");
      // 新建条目显式写入既有 batch 同样受约束（中项 medium 进 v1 与 large 不冲突；若写 small 则冲突）。
      const newSmall = await f.callUpsert("agent-a", [{ title: "新小项", size: "small", area: "core", batch: "v1", status: "pending" }]);
      // v1 现有 small+medium，加入 small 仍只是 small+medium（rank 差 1），不冲突 → 通过。
      expect(newSmall.isError).toBeUndefined();
    } finally { await f.dispose(); }

    const g = await fixture("r92-batch-new-conflict-");
    try {
      await g.callUpsert("agent-a", [
        { title: "批内中项", size: "medium", status: "pending", area: "core", batch: "v1" },
        { title: "批内小项", size: "small", status: "pending", area: "core", batch: "v1" },
      ]);
      // 新增强制进 v1 的 large → 新形成 small+large，拒绝。
      const rejected = await g.callUpsert("agent-a", [{ title: "新大项", size: "large", area: "core", batch: "v1", status: "pending" }]);
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent.error).toContain("v1");
      expect(g.paseo.readDoc("agent-a")!.items).toHaveLength(2);
    } finally { await g.dispose(); }
  });

  it("放行一：此前已存在的混批不拒绝（命中旧批、追加同类或显式重设旧 batch 值均保留原提醒）", async () => {
    const f = await fixture("r92-batch-preexisting-");
    try {
      // 规则上线前的旧数据：v1 已经同时含 small+large 且跨 area；v2 已经跨 area。
      f.paseo.seedDoc("agent-a", docWith("agent-a", [
        storedItem("R1", { title: "旧批小项", size: "small", area: "core", batch: "v1", status: "pending" }),
        storedItem("R2", { title: "旧批大项", size: "large", area: "other", batch: "v1", status: "pending" }),
        storedItem("R3", { title: "旧批中项", size: "medium", area: "third", batch: "v2", status: "pending" }),
        storedItem("R4", { title: "旧批中项二", size: "medium", area: "another", batch: "v2", status: "pending" }),
      ]));
      // 命中旧混批的普通更新。
      const touched = await f.callUpsert("agent-a", [{ id: "R1", remaining: "更新进展" }]);
      expect(touched.isError).toBeUndefined();
      expect(touched.structuredContent.updatedIds).toEqual(["R1"]);
      expect(touched.structuredContent.nudges.some((text: string) => text.startsWith("分批提醒：") && text.includes("v1"))).toBe(true);
      // 显式追加进已存在混批 v1：仍不拒绝。
      const appended = await f.callUpsert("agent-a", [{ title: "追加小项", size: "small", area: "core", status: "pending", batch: "v1" }]);
      expect(appended.isError).toBeUndefined();
      expect(appended.structuredContent.createdIds).toEqual(["R5"]);
      expect(appended.structuredContent.nudges.some((text: string) => text.startsWith("分批提醒：") && text.includes("v1"))).toBe(true);
      // 显式重设旧 batch 值（值未变）且改写旧批成员的 area：旧混批仍不拒绝。
      const reset = await f.callUpsert("agent-a", [{ id: "R2", batch: "v1", area: "fourth" }]);
      expect(reset.isError).toBeUndefined();
      expect(reset.structuredContent.updatedIds).toEqual(["R2"]);
      // 只命中已跨 area 的旧混批 v2 的显式 area 改写同样保留提醒、不拒绝。
      const v2 = await f.callUpsert("agent-a", [{ id: "R3", area: "fifth" }]);
      expect(v2.isError).toBeUndefined();
      expect(v2.structuredContent.nudges.some((text: string) => text.startsWith("分批提醒：") && text.includes("v2"))).toBe(true);
      expect(f.paseo.readDoc("agent-a")!.items[1]!.area).toBe("fourth");
    } finally { await f.dispose(); }
  });

  it("r2 合同变更：仅 size 随进展从 medium 变为 large 新形成 small+large 混批同样拒绝且零落盘（不再以未显式写 batch/area 豁免）；显式同值重设也不放行新维度", async () => {
    const f = await fixture("r92-batch-size-progress-");
    try {
      await f.callUpsert("agent-a", [
        { title: "小项", size: "small", status: "pending", area: "core", batch: "v1" },
        { title: "中项", size: "medium", status: "pending", area: "core", batch: "v1" },
      ]);
      const before = structuredClone(f.paseo.readDoc("agent-a")!);
      // 仅改 size（不显式动 batch/area）→ 新形成 small+large 新维度 → 拒绝、零落盘。
      const grown = await f.callUpsert("agent-a", [{ id: "R2", size: "large", remaining: "越做越大" }]);
      expect(grown.isError).toBe(true);
      expect(grown.structuredContent.error).toContain("整批未写入");
      expect(grown.structuredContent.error).toContain("small+large");
      expect(grown.structuredContent.error).toContain("v1");
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
      expect(f.paseo.readDoc("agent-a")!.items[1]).toMatchObject({ size: "medium" });
      // 同批显式重设相同 batch/area 也不能洗白由 size 新引入的维度 → 仍拒绝。
      const withSame = await f.callUpsert("agent-a", [{ id: "R2", size: "large", batch: "v1", area: "core", remaining: "继续大改" }]);
      expect(withSame.isError).toBe(true);
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
      // 旧数据中已经存在的 size 混批（仅该既有维度）被普通更新时仍放行并保留分批提醒；缩回合理范围属移除冲突，也放行。
      const legacy = await fixture("r92-batch-size-legacy-");
      try {
        legacy.paseo.seedDoc("agent-a", docWith("agent-a", [
          storedItem("R1", { title: "旧批小项", size: "small", status: "pending", area: "core", batch: "v1" }),
          storedItem("R2", { title: "旧批大项", size: "large", status: "pending", area: "core", batch: "v1" }),
        ]));
        const touched = await legacy.callUpsert("agent-a", [{ id: "R2", remaining: "旧混批上普通进展" }]);
        expect(touched.isError).toBeUndefined();
        expect(touched.structuredContent.nudges.filter((text: string) => text.startsWith("分批提醒："))).toHaveLength(1);
        const shrink = await legacy.callUpsert("agent-a", [{ id: "R2", size: "medium", remaining: "缩回合理范围" }]);
        expect(shrink.isError).toBeUndefined();
        expect(shrink.structuredContent.nudges.filter((text: string) => text.startsWith("分批提醒："))).toEqual([]);
      } finally { await legacy.dispose(); }
    } finally { await f.dispose(); }
  });

  it("放行三：无关更新、合理编批（同 area 大小相近）、清空/移出 batch 均不受影响", async () => {
    const f = await fixture("r92-batch-unrelated-");
    try {
      const reasonable = await f.callUpsert("agent-a", [
        { title: "核心小项", size: "small", status: "pending", area: "Core", batch: "v1" },
        { title: "核心中项", size: "medium", status: "pending", area: "core", batch: "v1" },
        { title: "另一批中项", size: "medium", status: "pending", area: "Other", batch: "v2" },
        { title: "无批小项", size: "small", status: "pending", area: "Other" },
      ]);
      expect(reasonable.isError).toBeUndefined();
      expect(reasonable.structuredContent.nudges.filter((text: string) => text.startsWith("分批提醒："))).toEqual([]);
      // 无关更新（无 batch/area 字段）不触发。
      const unrelated = await f.callUpsert("agent-a", [{ id: "R1", remaining: "更新一下" }]);
      expect(unrelated.isError).toBeUndefined();
      // 仅对 unrelated 批加条目（size/area 合理）通过。
      const otherBatch = await f.callUpsert("agent-a", [{ title: "合理大项", size: "large", status: "pending", area: "other", batch: "v3" }]);
      expect(otherBatch.isError).toBeUndefined();
      const mediumNoBatch = await f.callUpsert("agent-a", [{ title: "无批中项", size: "medium", status: "pending", area: "CORE" }]);
      expect(mediumNoBatch.isError).toBeUndefined();
      // 清空 batch（移出）永远不算新形成混批。
      const cleared = await f.callUpsert("agent-a", [{ id: "R2", batch: "" }]);
      expect(cleared.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[1]).not.toHaveProperty("batch");
      // 把 medium 中项显式编入 v1（与 small 同 area core）：rank 差 1 不冲突。
      const fine = await f.callUpsert("agent-a", [{ id: "R6", batch: "v1" }]);
      expect(fine.isError).toBeUndefined();
      expect(fine.structuredContent.nudges.filter((text: string) => text.startsWith("分批提醒："))).toEqual([]);
    } finally { await f.dispose(); }
  });
});

describe("R92 两条硬约束同时命中", () => {
  it("同一批既把大项改 in_progress 又显式编入混批：整批零落盘，脱敏限长内同时点名两类编号/批次并给三种改法", async () => {
    const f = await fixture("r92-both-rules-");
    try {
      const seeded = await f.callUpsert("agent-a", [
        { title: "小修", size: "small", status: "pending", area: "core", batch: "v1" },
        { title: "大重构", size: "large", status: "pending", area: "core" },
      ]);
      expect(seeded.isError).toBeUndefined();
      const before = structuredClone(f.paseo.readDoc("agent-a")!);
      const writesBefore = f.paseo.calls.setMetadata.length;
      const rejected = await f.callUpsert("agent-a", [
        { id: "R2", status: "in_progress", batch: "v1", area: "core" },
      ]);
      expect(rejected.isError).toBe(true);
      const error: string = rejected.structuredContent.error;
      expect(error.length).toBeLessThanOrEqual(200);
      expect(error).toContain("整批未写入");
      expect(error).toContain("R2");
      expect(error).toContain("R1");
      expect(error).toContain("v1");
      expect(error).toContain("in_progress");
      expect(error).toContain("small+large");
      expect(error).toContain("userPriority");
      expect(fixMethodCount(error)).toBe(3);
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
    } finally { await f.dispose(); }
  });
});

// ---------------------------------------------------------------------------
// 并发 upsert
// ---------------------------------------------------------------------------

describe("并发 upsert：串行事务、整批硬约束与 assignees 整体覆写不丢更新", () => {
  it("并发登记不同需求的 assignees 全部保留；同一需求并发整体覆写按队列顺序收敛为最后一次", async () => {
    const f = await fixture("r91-concurrent-assignees-");
    try {
      await f.callUpsert("agent-a", [
        { title: "需求一", size: "small", status: "pending", area: "core", batch: "v1" },
        { title: "需求二", size: "medium", status: "pending", area: "core", batch: "v1" },
      ]);
      const [a, b] = await Promise.all([
        f.callUpsert("agent-a", [{ id: "R1", assignees: [U1] }]),
        f.callUpsert("agent-a", [{ id: "R2", assignees: [U2] }]),
      ]);
      expect(a.isError).toBeUndefined();
      expect(b.isError).toBeUndefined();
      let doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items[0]!.assignees).toEqual([U1]);
      expect(doc.items[1]!.assignees).toEqual([U2]);
      expect(doc.items.map(item => item.revision)).toEqual([2, 2]);
      // 同一需求并发整体覆写：后入队的一次整体生效，不出现混合/追加。
      const first = f.callUpsert("agent-a", [{ id: "R1", assignees: [U1, U2], remaining: "第一次" }]);
      const second = f.callUpsert("agent-a", [{ id: "R1", assignees: [U3], remaining: "第二次" }]);
      const [r1, r2] = await Promise.all([first, second]);
      expect(r1.isError).toBeUndefined();
      expect(r2.isError).toBeUndefined();
      doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items[0]!.assignees).toEqual([U3]);
      expect(doc.items[0]!.remaining).toBe("第二次");
      expect(doc.items[0]!.revision).toBe(4);
      expect(doc.items[1]!.assignees).toEqual([U2]);
    } finally { await f.dispose(); }
  });

  it("并发 upsert 中一笔违反硬约束整批拒绝零落盘，另一笔合法写入照常生效", async () => {
    const f = await fixture("r92-concurrent-guard-");
    try {
      await f.callUpsert("agent-a", [
        { title: "小修复", size: "small", status: "pending" },
        { title: "大重构", size: "large", status: "pending" },
      ]);
      const rejected = f.callUpsert("agent-a", [
        { id: "R2", status: "in_progress" },
        { title: "被拒批次的新条目", size: "large" },
      ]);
      const valid = f.callUpsert("agent-a", [
        { id: "R1", remaining: "合法小步更新" },
      ]);
      const [rBad, rGood] = await Promise.all([rejected, valid]);
      expect(rBad.isError).toBe(true);
      expect(rGood.isError).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items).toHaveLength(2);
      expect(doc.items[0]).toMatchObject({ status: "pending", remaining: "合法小步更新", revision: 2 });
      expect(doc.items[1]).toMatchObject({ status: "pending", revision: 1 });
      expect(doc.items[1]).not.toHaveProperty("remaining");
      expect(doc.nextSeq).toBe(3);
      // 被拒批次没有留下任何半成品。
      expect(doc.items.some(item => item.title === "被拒批次的新条目")).toBe(false);
      expect(doc.items[1]!.status).not.toBe("in_progress");
    } finally { await f.dispose(); }
  });
});
