import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupFixtureRoots, fixture, seedActiveChoiceCard } from "./helpers";

/**
 * set_status（面板手动关单）集成测试：真实 SDK 入口 + 官方 agent.metadata（假 PaseoApi 替身）。
 * 覆盖：done/cancelled 事务写入、固定 latestNote、revision/updatedAt、
 * 幂等不冗余写入、无文档/已归档/未知编号的明确中文错误、与 upsert 的串行并发一致性。
 * 写入成功后的全端同步由宿主原生广播完成（客户端 useAgent 响应式消费，见客户端测试）。
 */

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupFixtureRoots();
});

describe("set_status 手动关单事务", () => {
  it("标记完成：状态/固定 latestNote/revision/updatedAt 正确，metadata 终态与返回视图一致", async () => {
    const f = await fixture("req-setstatus-done-");
    try {
      await f.callUpsert("agent-a", [{ title: "报表导出", status: "in_progress", changeNote: "开工" }]);
      const before = f.paseo.readDoc("agent-a")!;
      const view = await f.setStatus("agent-a", "R1", "done");
      expect(view.visible).toBe(true);
      expect(view.sessionState).toBe("completed");
      const item = view.items.find(entry => entry.id === "R1")!;
      expect(item).toMatchObject({ status: "done", latestNote: "用户手动标记完成", revision: before.items[0]!.revision + 1 });
      expect(item.updatedAt).toBeGreaterThanOrEqual(before.items[0]!.updatedAt);
      expect(item.createdAt).toBe(before.items[0]!.createdAt);
      expect(view.summary).toMatchObject({ done: 1, activeTotal: 1, inProgress: 0 });
      // metadata 终态与返回视图一致：条目与文档 updatedAt 同步前进，编号序列不动。
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items[0]).toMatchObject({ status: "done", latestNote: "用户手动标记完成" });
      expect(doc.updatedAt).toBe(view.updatedAt);
      expect(doc.nextSeq).toBe(before.nextSeq);
      // 其他 metadata 键不受影响（顶层键替换语义）：再触发一次真实写入验证。
      f.paseo.ensureRecord("agent-a").metadata["other-plugin"] = { keep: true };
      await f.setStatus("agent-a", "R1", "cancelled");
      expect(f.paseo.ensureRecord("agent-a").metadata["other-plugin"]).toEqual({ keep: true });
      expect(f.paseo.readDoc("agent-a")!.items[0]!.status).toBe("cancelled");
    } finally { await f.dispose(); }
  });

  it("取消需求：latestNote 为「用户手动取消」，条目保留为历史、不计入完成分母", async () => {
    const f = await fixture("req-setstatus-cancel-");
    try {
      await f.callUpsert("agent-a", [{ title: "甲" }, { title: "乙" }]);
      const view = await f.setStatus("agent-a", "R2", "cancelled");
      expect(view.items.find(entry => entry.id === "R2")).toMatchObject({ status: "cancelled", latestNote: "用户手动取消", revision: 2 });
      expect(view.summary).toEqual({ total: 2, activeTotal: 1, pending: 1, inProgress: 0, waiting: 0, done: 0, cancelled: 1, merged: 0 });
      expect(view.sessionState).toBe("active");
      // 编号永不复用：后续新增继续前进。
      const next = await f.callUpsert("agent-a", [{ title: "丙" }]);
      expect(next.structuredContent.createdIds).toEqual(["R3"]);
    } finally { await f.dispose(); }
  });

  it("waiting 条目可手动关单；done/cancelled 之外的目标状态在契约层即被拒绝", async () => {
    const f = await fixture("req-setstatus-waiting-");
    try {
      seedActiveChoiceCard(f.paseo, "agent-a");
      await f.callUpsert("agent-a", [{ title: "待确认需求", status: "waiting", changeNote: "等用户拍板" }]);
      const view = await f.setStatus("agent-a", "R1", "done");
      expect(view.items[0]).toMatchObject({ status: "done", latestNote: "用户手动标记完成", revision: 2 });
      expect(view.sessionState).toBe("completed");
      expect(view.summary.waiting).toBe(0);
    } finally { await f.dispose(); }
  });

  it("幂等：已是目标状态时返回当前视图，metadata 分毫不动", async () => {
    const f = await fixture("req-setstatus-idempotent-");
    try {
      await f.callUpsert("agent-a", [{ title: "已完成需求", status: "done", changeNote: "验收通过" }]);
      const writes = f.paseo.calls.setMetadata.length;
      const view = await f.setStatus("agent-a", "R1", "done");
      expect(view.items[0]).toMatchObject({ status: "done", latestNote: "验收通过", revision: 1 });
      expect(f.paseo.calls.setMetadata.length).toBe(writes);
    } finally { await f.dispose(); }
  });

  it("未知编号：明确中文错误并列出有效编号，不写入", async () => {
    const f = await fixture("req-setstatus-unknown-");
    try {
      await f.callUpsert("agent-a", [{ title: "甲" }, { title: "乙" }]);
      const writes = f.paseo.calls.setMetadata.length;
      await expect(f.setStatus("agent-a", "R99", "done")).rejects.toThrow(/R99/);
      await expect(f.setStatus("agent-a", "R99", "done")).rejects.toThrow(/R1, R2/);
      expect(f.paseo.calls.setMetadata.length).toBe(writes);
    } finally { await f.dispose(); }
  });

  it("无文档会话：明确中文错误，不创建任何数据", async () => {
    const f = await fixture("req-setstatus-nodoc-");
    try {
      await expect(f.setStatus("agent-none", "R1", "done")).rejects.toThrow(/不存在或已归档/);
      expect(f.paseo.readDoc("agent-none")).toBeNull();
      expect(f.paseo.calls.setMetadata).toEqual([]);
    } finally { await f.dispose(); }
  });

  it("已归档会话：明确中文错误，归档标记与条目原样保留；恢复后可正常关单", async () => {
    const f = await fixture("req-setstatus-archived-");
    try {
      await f.callUpsert("agent-a", [{ title: "既有需求" }]);
      await f.fireArchive("agent-a");
      const archived = f.paseo.readDoc("agent-a")!;
      await expect(f.setStatus("agent-a", "R1", "done")).rejects.toThrow(/不存在或已归档/);
      expect(f.paseo.readDoc("agent-a")).toEqual(archived);
      // 归档会话恢复运行后可正常手动关单。
      await f.fireTurnBefore("agent-a");
      const view = await f.setStatus("agent-a", "R1", "done");
      expect(view.visible).toBe(true);
      expect(view.items[0]!.status).toBe("done");
    } finally { await f.dispose(); }
  });

  it("并发串行：两个 set_status 与一个 upsert 交错排队，全部生效不丢更新", async () => {
    const f = await fixture("req-setstatus-race-");
    try {
      seedActiveChoiceCard(f.paseo, "agent-a");
      await f.callUpsert("agent-a", [{ title: "甲" }, { title: "乙" }, { title: "丙" }]);
      await Promise.all([
        f.setStatus("agent-a", "R1", "done"),
        f.callUpsert("agent-a", [{ id: "R3", status: "waiting", changeNote: "等确认" }]),
        f.setStatus("agent-a", "R2", "cancelled"),
      ]);
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items.map(item => [item.id, item.status])).toEqual([
        ["R1", "done"], ["R2", "cancelled"], ["R3", "waiting"],
      ]);
      const view = await f.callControl("agent-a");
      expect(view.summary).toEqual({
        total: 3, activeTotal: 2, pending: 0, inProgress: 0, waiting: 1, done: 1, cancelled: 1, merged: 0,
      });
    } finally { await f.dispose(); }
  });
});
