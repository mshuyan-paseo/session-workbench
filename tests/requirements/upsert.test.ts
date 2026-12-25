import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupFixtureRoots, fixture, seedActiveChoiceCard } from "./helpers";

/**
 * requirement_upsert 事务语义（官方 agent.metadata 架构）：
 * 编号单调、合并覆写、整批校验、上限、撤销、schema 严格、waiting 流转、归档唤醒、trim。
 * 写入终态断言以假 PaseoApi 中的 metadata 文档为准（真实宿主经 setMetadata 落代理）。
 */

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupFixtureRoots();
});

const toolContext = (f: Awaited<ReturnType<typeof fixture>>, agentId: string) => ({
  agent: { id: agentId }, paseo: f.paseo.api, notifications: {}, signal: new AbortController().signal,
}) as any;

describe("requirement_upsert 事务语义", () => {
  it("新增按 R1..Rn 单调签发，默认值与 changeNote 正确", async () => {
    const f = await fixture("req-upsert-create-");
    try {
      const first = await f.callUpsert("agent-a", [{ title: "登录页改版" }, { title: "导出报表", changeNote: "用户追加" }]);
      expect(first.isError).toBeUndefined();
      expect(first.structuredContent.ok).toBe(true);
      expect(first.structuredContent.createdIds).toEqual(["R1", "R2"]);
      expect(first.structuredContent.updatedIds).toEqual([]);
      const [r1, r2] = first.structuredContent.items;
      // 派单 77（R24）：upsert 回显改为精简数组 RequirementBriefItem[]——
      // 不再回吐全量 detail/createdAt（长会话输出截断根因），全文以持久化文档/includeDetail 为准。
      expect(r1).toMatchObject({ id: "R1", title: "登录页改版", status: "pending", revision: 1 });
      expect("detail" in r1).toBe(false);
      expect("createdAt" in r1).toBe(false);
      expect(r1.latestNote).toBeUndefined();
      expect(r2.latestNote).toBe("用户追加");
      expect(r1.updatedAt).toBeGreaterThan(0);
      const createdDoc = f.paseo.readDoc("agent-a")!;
      expect(createdDoc.items[0]!.detail).toBe("");
      expect(createdDoc.items[0]!.createdAt).toBeGreaterThan(0);
      expect(createdDoc.items[0]!.updatedAt).toBe(createdDoc.items[0]!.createdAt);
      expect(first.structuredContent.nudges).toEqual([]);
      expect(first.structuredContent.summary).toMatchObject({ total: 2, activeTotal: 2, pending: 2 });
      expect(first.structuredContent.openIds).toEqual(["R1", "R2"]);
      // 第三批继续单调编号；metadata 文档 nextSeq 同步前进。
      const third = await f.callUpsert("agent-a", [{ title: "第三条" }]);
      expect(third.structuredContent.createdIds).toEqual(["R3"]);
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.nextSeq).toBe(4);
      expect(doc.items).toHaveLength(3);
      expect(doc.agentId).toBe("agent-a");
      // 返回 text 与 structuredContent 一致。
      expect(JSON.parse(third.text)).toEqual(third.structuredContent);
    } finally { await f.dispose(); }
  });

  it("按 id 合并覆写：detail 替换旧前提、revision 递增、latestNote/updatedAt 更新", async () => {
    const f = await fixture("req-upsert-merge-");
    try {
      await f.callUpsert("agent-a", [{ title: "报表导出", detail: "旧前提：只支持 CSV", changeNote: "首次提出" }]);
      const before = (await f.callList("agent-a", { includeDetail: true })).structuredContent.items[0];
      const merged = await f.callUpsert("agent-a", [{ id: "R1", detail: "最新要求：支持 CSV 与 Excel，含图表", changeNote: "用户推翻旧前提", status: "in_progress", title: "报表导出（增强）" }]);
      expect(merged.structuredContent.updatedIds).toEqual(["R1"]);
      expect(merged.structuredContent.createdIds).toEqual([]);
      const after = merged.structuredContent.items[0];
      // 派单 77（R24）：回显精简不含 detail；合并覆写语义经 includeDetail 全文核验（断言不削弱）。
      expect("detail" in after).toBe(false);
      const afterFull = (await f.callList("agent-a", { includeDetail: true })).structuredContent.items[0];
      expect(afterFull.detail).toBe("最新要求：支持 CSV 与 Excel，含图表");
      expect(afterFull.detail).not.toContain("旧前提");
      expect(after.revision).toBe(before.revision + 1);
      expect(after.latestNote).toBe("用户推翻旧前提");
      expect(after.status).toBe("in_progress");
      expect(after.title).toBe("报表导出（增强）");
      expect(after.updatedAt).toBeGreaterThanOrEqual(before.updatedAt);
      expect(afterFull.createdAt).toBe(before.createdAt);
      // 只传部分字段时其余字段保持。
      const partial = await f.callUpsert("agent-a", [{ id: "R1", status: "done" }]);
      const partialItem = partial.structuredContent.items[0];
      const partialFull = (await f.callList("agent-a", { includeDetail: true })).structuredContent.items[0];
      expect(partialFull.detail).toBe("最新要求：支持 CSV 与 Excel，含图表");
      expect(partialItem.title).toBe("报表导出（增强）");
      expect(partialItem.revision).toBe(3);
      // 未传 changeNote 时保留上一条变更说明。
      expect(partialItem.latestNote).toBe("用户推翻旧前提");
      expect(partial.structuredContent.summary).toMatchObject({ done: 1, activeTotal: 1 });
      expect(partial.structuredContent.openIds).toEqual([]);
    } finally { await f.dispose(); }
  });

  it("未知 id 整批拒绝：不产生半残写入，报错列出有效编号", async () => {
    const f = await fixture("req-upsert-unknown-");
    try {
      await f.callUpsert("agent-a", [{ title: "甲" }, { title: "乙" }]);
      const before = f.paseo.readDoc("agent-a");
      const rejected = await f.callUpsert("agent-a", [{ title: "合法新增" }, { id: "R99", detail: "幽灵更新" }]);
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent.ok).toBe(false);
      expect(rejected.structuredContent.error).toContain("R99");
      expect(rejected.structuredContent.error).toContain("R1, R2");
      expect(rejected.structuredContent.error).toContain("整批未写入");
      // 合法的那条也没有写入。
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
      expect(before!.items).toHaveLength(2);
      // 空会话里的未知 id 同样拒绝，且不创建任何数据。
      const empty = await f.callUpsert("agent-empty", [{ id: "R1", title: "幽灵" }]);
      expect(empty.isError).toBe(true);
      expect(empty.structuredContent.error).toContain("（无）");
      expect(f.paseo.readDoc("agent-empty")).toBeNull();
    } finally { await f.dispose(); }
  });

  it("同批重复 id、新增缺 title、空 title 一律整批拒绝", async () => {
    const f = await fixture("req-upsert-invalid-");
    try {
      await f.callUpsert("agent-a", [{ title: "甲" }]);
      const dup = await f.callUpsert("agent-a", [{ id: "R1", detail: "一" }, { id: "R1", detail: "二" }]);
      expect(dup.isError).toBe(true);
      expect(dup.structuredContent.error).toContain("重复");
      const noTitle = await f.callUpsert("agent-a", [{ detail: "只有正文" }]);
      expect(noTitle.isError).toBe(true);
      expect(noTitle.structuredContent.error).toContain("title");
      const emptyTitle = await f.callUpsert("agent-a", [{ title: "   " }]);
      expect(emptyTitle.isError).toBe(true);
      const blankUpdateTitle = await f.callUpsert("agent-a", [{ id: "R1", title: " " }]);
      expect(blankUpdateTitle.isError).toBe(true);
      expect((await f.callList("agent-a")).structuredContent.items).toHaveLength(1);
    } finally { await f.dispose(); }
  });

  it("单会话 200 条上限：第 201 条拒绝，满额后仍可更新", async () => {
    const f = await fixture("req-upsert-cap-");
    try {
      for (let batch = 0; batch < 4; batch += 1) {
        const created = await f.callUpsert("agent-a", Array.from({ length: 50 }, (_, index) => ({ title: `需求 ${batch * 50 + index + 1}` })));
        expect(created.isError).toBeUndefined();
      }
      const overflow = await f.callUpsert("agent-a", [{ title: "第 201 条" }]);
      expect(overflow.isError).toBe(true);
      expect(overflow.structuredContent.error).toContain("200");
      // 199 条时一次新增 2 条也拒绝（整批口径）。
      const g = await fixture("req-upsert-cap-batch-");
      try {
        for (let batch = 0; batch < 3; batch += 1) {
          await g.callUpsert("agent-b", Array.from({ length: 50 }, (_, index) => ({ title: `需求 ${batch * 50 + index + 1}` })));
        }
        await g.callUpsert("agent-b", Array.from({ length: 49 }, (_, index) => ({ title: `需求 ${150 + index + 1}` })));
        const two = await g.callUpsert("agent-b", [{ title: "甲" }, { title: "乙" }]);
        expect(two.isError).toBe(true);
        // 满额后更新不受限。
        const update = await g.callUpsert("agent-b", [{ id: "R1", status: "done" }]);
        expect(update.isError).toBeUndefined();
        expect(update.structuredContent.summary.total).toBe(199);
      } finally { await g.dispose(); }
      expect((await f.callList("agent-a")).structuredContent.summary.total).toBe(200);
    } finally { await f.dispose(); }
  });

  it("撤销只能 cancelled：条目保留、编号永不复用、不计入完成分母", async () => {
    const f = await fixture("req-upsert-cancel-");
    try {
      await f.callUpsert("agent-a", [{ title: "甲" }, { title: "乙" }, { title: "丙" }]);
      const cancelled = await f.callUpsert("agent-a", [{ id: "R2", status: "cancelled", changeNote: "用户撤销" }]);
      expect(cancelled.structuredContent.summary).toEqual({
        total: 3, activeTotal: 2, pending: 2, inProgress: 0, waiting: 0, done: 0, cancelled: 1, merged: 0,
      });
      expect(cancelled.structuredContent.openIds).toEqual(["R1", "R3"]);
      expect(cancelled.structuredContent.items.find((item: any) => item.id === "R2")).toMatchObject({ status: "cancelled", latestNote: "用户撤销" });
      // 没有删除接口：任何输入都不能移除条目；新编号继续前进而不是复用 R2。
      const next = await f.callUpsert("agent-a", [{ title: "丁" }]);
      expect(next.structuredContent.createdIds).toEqual(["R4"]);
      expect(next.structuredContent.summary.total).toBe(4);
    } finally { await f.dispose(); }
  });

  it("输入 schema 严格：1–50 条、字段边界、拒绝多余键", async () => {
    const f = await fixture("req-upsert-schema-");
    try {
      const schema = f.upsert.input;
      expect(schema.safeParse({ items: [] }).success).toBe(false);
      expect(schema.safeParse({ items: Array.from({ length: 51 }, () => ({ title: "x" })) }).success).toBe(false);
      expect(schema.safeParse({ items: Array.from({ length: 50 }, () => ({ title: "x" })) }).success).toBe(true);
      expect(schema.safeParse({ items: [{ title: "x" }], extra: 1 }).success).toBe(false);
      expect(schema.safeParse({ items: [{ title: "x", bogus: 1 }] }).success).toBe(false);
      expect(schema.safeParse({ items: [{ title: "x", status: "completed" }] }).success).toBe(false);
      expect(schema.safeParse({ items: [{ title: "x", status: "waiting" }] }).success).toBe(true);
      expect(schema.safeParse({ items: [{ title: "x".repeat(161) }] }).success).toBe(false);
      expect(schema.safeParse({ items: [{ title: "x", detail: "x".repeat(4001) }] }).success).toBe(false);
      expect(schema.safeParse({ items: [{ title: "x", changeNote: "x".repeat(301) }] }).success).toBe(false);
      expect(schema.safeParse({ items: [{ title: "x", id: "" }] }).success).toBe(false);
      expect(f.list.input.safeParse({ status: "open" }).success).toBe(true);
      expect(f.list.input.safeParse({ status: "waiting" }).success).toBe(true);
      expect(f.list.input.safeParse({ status: "bogus" }).success).toBe(false);
      expect(f.list.input.safeParse({ extra: 1 }).success).toBe(false);
    } finally { await f.dispose(); }
  });

  it("waiting 状态流转：开工 in_progress → 停下等确认 waiting → 验收 done，openIds 随状态收敛", async () => {
    const f = await fixture("req-upsert-waiting-");
    try {
      await f.callUpsert("agent-a", [{ title: "报表导出", status: "in_progress" }]);
      seedActiveChoiceCard(f.paseo, "agent-a");
      const waiting = await f.callUpsert("agent-a", [{ id: "R1", status: "waiting", changeNote: "阶段性交付完成，等用户确认导出格式" }]);
      expect(waiting.isError).toBeUndefined();
      expect(waiting.structuredContent.items[0]).toMatchObject({ status: "waiting", latestNote: "阶段性交付完成，等用户确认导出格式", revision: 2 });
      expect(waiting.structuredContent.summary).toMatchObject({ activeTotal: 1, waiting: 1, inProgress: 0 });
      expect(waiting.structuredContent.openIds).toEqual(["R1"]);
      const done = await f.callUpsert("agent-a", [{ id: "R1", status: "done", changeNote: "用户确认格式，验收通过" }]);
      expect(done.structuredContent.summary).toMatchObject({ activeTotal: 1, waiting: 0, done: 1 });
      expect(done.structuredContent.openIds).toEqual([]);
    } finally { await f.dispose(); }
  });

  it("已归档会话直接 upsert：archivedAt 显式清零、视图立即恢复可见", async () => {
    const f = await fixture("req-upsert-revive-");
    try {
      await f.callUpsert("agent-a", [{ title: "既有需求" }]);
      await f.fireArchive("agent-a");
      const hidden = await f.callControl("agent-a");
      expect(hidden.visible).toBe(false);
      expect(f.paseo.readDoc("agent-a")!.archivedAt).toBeGreaterThan(0);

      const revived = await f.callUpsert("agent-a", [{ title: "唤醒追加" }]);
      expect(revived.isError).toBeUndefined();
      expect(revived.structuredContent.createdIds).toEqual(["R2"]);
      const view = await f.callControl("agent-a");
      expect(view.visible).toBe(true);
      expect(view.items).toHaveLength(2);
      expect(f.paseo.readDoc("agent-a")!.archivedAt).toBeNull();
    } finally { await f.dispose(); }
  });

  it("入参 trim：带首尾空白的 id 正常命中，title/changeNote 规范化，纯空白 title/id 拒收", async () => {
    const f = await fixture("req-upsert-trim-");
    try {
      await f.callUpsert("agent-a", [{ title: "甲" }]);
      // 宿主按 schema 解析后再交给 execute：trim 在契约层生效。
      const parsed = f.upsert.input.parse({ items: [{ id: " R1 ", title: " 乙 ", changeNote: " 推翻旧前提 " }] }) as { items: any[] };
      expect(parsed.items[0]).toEqual({ id: "R1", title: "乙", changeNote: "推翻旧前提" });
      const merged = await f.upsert.execute(parsed, toolContext(f, "agent-a")) as any;
      expect(merged.isError).toBeUndefined();
      expect(merged.structuredContent.updatedIds).toEqual(["R1"]);
      expect(merged.structuredContent.items[0]).toMatchObject({ id: "R1", title: "乙", latestNote: "推翻旧前提", revision: 2 });
      // 纯空白 title 与 id 在 schema 层即拒收。
      expect(f.upsert.input.safeParse({ items: [{ title: "   " }] }).success).toBe(false);
      expect(f.upsert.input.safeParse({ items: [{ id: "  ", title: "x" }] }).success).toBe(false);
      // 纯空白 changeNote 规范为空字符串（与「未提供变更说明」展示一致）。
      const blankNote = f.upsert.input.parse({ items: [{ title: "丙", changeNote: "   " }] }) as { items: any[] };
      expect(blankNote.items[0].changeNote).toBe("");
      // 新增标题同样 trim。
      const created = f.upsert.input.parse({ items: [{ title: "  丁  " }] }) as { items: any[] };
      expect(created.items[0].title).toBe("丁");
    } finally { await f.dispose(); }
  });

  it("每次成功 upsert 恰好一次 metadata 写入；整批拒绝零写入（宿主广播代替旧订阅推送）", async () => {
    const f = await fixture("req-upsert-write-");
    try {
      await f.callUpsert("agent-a", [{ title: "甲" }, { title: "乙" }]);
      expect(f.paseo.calls.setMetadata).toHaveLength(1);
      expect(f.paseo.readDoc("agent-a")!.items.map(item => item.id)).toEqual(["R1", "R2"]);
      await f.callUpsert("agent-a", [{ id: "R1", status: "done" }]);
      expect(f.paseo.calls.setMetadata).toHaveLength(2);
      expect(f.paseo.readDoc("agent-a")!.items[0]!.status).toBe("done");
      // 整批拒绝不写入。
      await f.callUpsert("agent-a", [{ id: "R99" }]);
      expect(f.paseo.calls.setMetadata).toHaveLength(2);
    } finally { await f.dispose(); }
  });

  it("存储异常时工具错误经统一脱敏——无明文秘密、保留可读提示（R2-G5-03）", async () => {
    const f = await fixture("req-upsert-sanitize-");
    try {
      f.paseo.failWrites.set("agent-a", new Error("宿主写入失败 Bearer secret-xyz token=abc123 password=p4ss"));
      const result = await f.callUpsert("agent-a", [{ title: "会失败的写入" }]);
      expect(result.isError).toBe(true);
      const error = String(result.structuredContent.error);
      expect(error).toContain("[REDACTED]");
      expect(error).toContain("宿主写入失败");
      expect(error).not.toContain("secret-xyz");
      expect(error).not.toContain("abc123");
      expect(error).not.toContain("p4ss");
      // text 与 structuredContent 一致脱敏。
      expect(result.text).not.toContain("secret-xyz");
      expect(f.paseo.readDoc("agent-a")).toBeNull();
    } finally { await f.dispose(); }
  });
});
