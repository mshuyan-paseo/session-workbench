import { readFile, stat, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { METADATA_KEY } from "../../shared/contracts";
import { HIDDEN_VIEW } from "../../shared/requirements";
import { RequirementService } from "../../server/requirements/service";
import { MIGRATION_MARKER } from "../../server/requirements/migration";
import { cleanupFixtureRoots, fixture, seedActiveChoiceCard } from "./helpers";

/**
 * agent.metadata 架构的生命周期集成测试（真实 SDK 入口 + 假官方 PaseoApi）。
 * 覆盖：hook 注册面（open.before/turn.before/archive.after，无订阅处理器）、
 * 归档/恢复标记事务、冷态零 RPC 判定、dispose 拒绝晚到调用、并发共享一次启动、
 * clear_closed 全口径、重启后数据随代理仍在（根治重启消失的服务端基础）。
 */

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupFixtureRoots();
});

const exists = async (path: string) => { try { await stat(path); return true; } catch { return false; } };

describe("hook 注册面与冷态判定", () => {
  it("只注册 open.before/turn.before/archive.after；不注册任何订阅处理器", async () => {
    const f = await fixture("req-hooks-");
    try {
      // 派单 77（R24）：新增 agent.turn.after（静默累计 in_progress 停滞轮数），注册面同步扩展。
      expect([...f.hooks.keys()].sort()).toEqual(["agent.archive.after", "agent.open.before", "agent.turn.after", "agent.turn.before"]);
      // R174：需求面板实时副行走独立只读 RPC，与写控制 RPC 分开注册。
      expect([...f.handlers.keys()]).toEqual(["requirement-checklist.control", "requirement-checklist.live"]);
    } finally { await f.dispose(); }
  });

  it("无 metadata 且无待迁移旧账本：turn.before/archive.after 零 RPC 跳过", async () => {
    const f = await fixture("req-cold-");
    try {
      await f.fireTurnBefore("agent-none");
      await f.fireArchive("agent-none");
      expect(f.paseo.calls.refresh).toEqual([]);
      expect(f.paseo.calls.setMetadata).toEqual([]);
      expect(await exists(f.legacyRoot)).toBe(false);
    } finally { await f.dispose(); }
  });

  it("并发请求共享一次启动（迁移只跑一次）", async () => {
    const f = await fixture("req-concurrent-start-");
    try {
      const start = vi.spyOn(RequirementService.prototype, "start");
      await Promise.all([f.callControl("agent-a"), f.callControl("agent-b"), f.callControl("agent-a", "refresh")]);
      expect(start).toHaveBeenCalledTimes(1);
    } finally { await f.dispose(); }
  });
});

describe("归档、恢复与回合钩子", () => {
  it("归档写入 archivedAt 标记；turn.before 清除标记恢复展示", async () => {
    const f = await fixture("req-archive-resume-");
    try {
      await f.callUpsert("agent-a", [{ title: "需求" }]);
      await f.fireArchive("agent-a");
      expect(f.paseo.readDoc("agent-a")!.archivedAt).toBeGreaterThan(0);
      expect((await f.callControl("agent-a")).visible).toBe(false);

      // 归档会话恢复运行：清除标记（宿主广播后客户端 useAgent 自动恢复展示）。
      await f.fireTurnBefore("agent-a");
      expect(f.paseo.readDoc("agent-a")!.archivedAt).toBeNull();
      expect((await f.callControl("agent-a")).visible).toBe(true);
      // 未归档会话的 turn.before 不做多余写入。
      const writes = f.paseo.calls.setMetadata.length;
      await f.fireTurnBefore("agent-a");
      expect(f.paseo.calls.setMetadata.length).toBe(writes);
    } finally { await f.dispose(); }
  });

  it("已归档会话直接 upsert：立即清除归档标记恢复可见", async () => {
    const f = await fixture("req-archive-upsert-");
    try {
      await f.callUpsert("agent-a", [{ title: "需求" }]);
      await f.fireArchive("agent-a");
      const revived = await f.callUpsert("agent-a", [{ title: "归档后追加" }]);
      expect(revived.structuredContent.createdIds).toEqual(["R2"]);
      expect(f.paseo.readDoc("agent-a")!.archivedAt).toBeNull();
      expect((await f.callControl("agent-a")).visible).toBe(true);
    } finally { await f.dispose(); }
  });

  it("归档处置失败仅记录非致命警告，原数据不动", async () => {
    const f = await fixture("req-archive-failsoft-");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await f.callUpsert("agent-a", [{ title: "需求" }]);
      f.paseo.failWrites.set("agent-a", new Error("宿主暂时不可写"));
      await f.fireArchive("agent-a");
      expect(warn.mock.calls.some(([first]) => String(first).includes("[session-workbench]"))).toBe(true);
      expect(f.paseo.readDoc("agent-a")!.archivedAt).toBeNull();
    } finally { await f.dispose(); }
  });

  it("已归档会话重复归档：幂等不冗余写入", async () => {
    const f = await fixture("req-archive-empty-");
    try {
      await f.callUpsert("agent-a", [{ title: "需求" }]);
      const before = f.paseo.calls.setMetadata.length;
      await f.fireArchive("agent-a");
      await f.fireArchive("agent-a");
      // 第一次归档写一次，第二次已归档不冗余写。
      expect(f.paseo.calls.setMetadata.length).toBe(before + 1);
    } finally { await f.dispose(); }
  });
});

describe("重启持久与插件停止", () => {
  it("守护进程重启（服务重建）后数据随代理仍在：视图不丢失", async () => {
    const f = await fixture("req-restart-");
    try {
      await f.callUpsert("agent-a", [{ title: "跨重启需求" }]);
      await f.cleanup();
      // 同一代理 metadata 上重建服务（模拟插件/守护进程重启）。
      const harness2 = { hooks: new Map(), handlers: new Map() } as any;
      const { createRequirementChecklistServer } = await import("../../server/requirements/index");
      const server2 = {
        paseo: f.paseo.api,
        addHook(name: string, fn: any) { harness2.hooks.set(name, fn); return () => harness2.hooks.delete(name); },
        handle(contract: { name: string }, fn: any) { harness2.handlers.set(contract.name, fn); },
      } as any;
      const cleanup2 = createRequirementChecklistServer(server2);
      try {
        const view = await harness2.handlers.get("requirement-checklist.control")!(
          { agentId: "agent-a", action: "get" }, { paseo: f.paseo.api });
        expect(view.visible).toBe(true);
        expect(view.items.map((item: any) => item.title)).toEqual(["跨重启需求"]);
      } finally { await cleanup2(); }
    } finally { await f.dispose(); }
  });

  it("dispose 后晚到的 RPC 被拒绝", async () => {
    const f = await fixture("req-dispose-");
    try {
      await f.callUpsert("agent-a", [{ title: "需求" }]);
      await f.cleanup();
      await expect(f.callControl("agent-a")).rejects.toThrow(/已停止/);
    } finally { await f.dispose(); }
  });

  it("启动失败（迁移读写异常）不被半吊子复用：修复后下次调用从头启动", async () => {
    // 旧账本索引损坏但 sessions 有可读文档时迁移仍可完成；这里用写入失败制造部分迁移，
    // 验证服务照常可用且下次启动幂等重试（详见 migration.test.ts）。
    const f = await fixture("req-start-failure-", async (legacyRoot) => {
      await mkdir(join(legacyRoot, "sessions"), { recursive: true });
      const { createHash } = await import("node:crypto");
      const file = `sessions/${createHash("sha256").update("agent-a").digest("hex")}.json`;
      await writeFile(join(legacyRoot, file), JSON.stringify({
        version: 1, agentId: "agent-a", nextSeq: 2, archivedAt: null, updatedAt: 5,
        items: [{ id: "R1", title: "既有需求", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 5 }],
      }));
      await writeFile(join(legacyRoot, "index.json"), JSON.stringify({
        version: 1, sessions: { "agent-a": { file, hasItems: true, archivedAt: null, updatedAt: 5 } },
      }));
    });
    try {
      // 代理必须存在才会走到 setMetadata（不存在按已删除跳过）；注入写入失败制造部分迁移。
      f.paseo.ensureRecord("agent-a");
      f.paseo.failWrites.set("agent-a", new Error("宿主暂时不可写"));
      // 首次启动：迁移写入失败但不阻塞服务本身（失败代理下次启动重试）。
      const view = await f.callControl("agent-a");
      expect(view).toEqual(HIDDEN_VIEW);
      expect(await exists(join(f.legacyRoot, MIGRATION_MARKER))).toBe(false);
      f.paseo.failWrites.delete("agent-a");
      // 服务仍可用：新会话照常写入。
      const created = await f.callUpsert("agent-b", [{ title: "新需求" }]);
      expect(created.structuredContent.createdIds).toEqual(["R1"]);
    } finally { await f.dispose(); }
  });
});

describe("清理已结束需求 clear_closed", () => {
  it("混合条目：仅移除 done/cancelled，完整保留未完成条目，nextSeq 不重置", async () => {
    const f = await fixture("req-clear-mixed-");
    try {
      await f.callUpsert("agent-a", [
        { title: "待办" },
        { title: "进行中", status: "in_progress" },
        { title: "已完成", status: "done", detail: "合并要求正文", changeNote: "完成说明" },
        { title: "已取消", status: "cancelled" },
      ]);
      const cleared = await f.callControl("agent-a", "clear_closed");
      expect(cleared.visible).toBe(true);
      expect(cleared.items.map(item => item.id)).toEqual(["R1", "R2"]);
      expect(cleared.summary).toEqual({ total: 2, activeTotal: 2, pending: 1, inProgress: 1, waiting: 0, done: 0, cancelled: 0, merged: 0 });
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items.map(item => item.id)).toEqual(["R1", "R2"]);
      expect(doc.nextSeq).toBe(5);
      // 后续 upsert 继续单调发新号，绝不复用已清理的编号。
      const next = await f.callUpsert("agent-a", [{ title: "新需求" }]);
      expect(next.structuredContent.createdIds).toEqual(["R5"]);
      const listed = await f.callList("agent-a");
      // 派单169 R66：存储顺序不变（R1,R2,R5），list/工具返回按新执行顺序——已开始的 R2 先于未开始的 R1、R5。
      expect(listed.structuredContent.items.map((item: any) => item.id)).toEqual(["R2", "R1", "R5"]);
    } finally { await f.dispose(); }
  });

  it("清理保留 waiting：待确认条目与 pending/in_progress 一样绝不被 clear_closed 移除", async () => {
    const f = await fixture("req-clear-waiting-");
    try {
      seedActiveChoiceCard(f.paseo, "agent-a");
      await f.callUpsert("agent-a", [
        { title: "待办" },
        { title: "进行中", status: "in_progress" },
        { title: "待确认", status: "waiting", changeNote: "等用户拍板" },
        { title: "已完成", status: "done" },
        { title: "已取消", status: "cancelled" },
      ]);
      const cleared = await f.callControl("agent-a", "clear_closed");
      expect(cleared.visible).toBe(true);
      expect(cleared.items.map(item => item.id)).toEqual(["R1", "R2", "R3"]);
      expect(cleared.summary).toEqual({ total: 3, activeTotal: 3, pending: 1, inProgress: 1, waiting: 1, done: 0, cancelled: 0, merged: 0 });
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items.find(item => item.id === "R3")).toMatchObject({ status: "waiting", latestNote: "等用户拍板" });
      expect(doc.nextSeq).toBe(6);
    } finally { await f.dispose(); }
  });

  it("全部已结束：清理到 0 返回 HIDDEN_VIEW，metadata 文档保留空清单与 nextSeq", async () => {
    const cases: Array<{ prefix: string; statuses: Array<"done" | "cancelled"> }> = [
      { prefix: "req-clear-alldone-", statuses: ["done", "done"] },
      { prefix: "req-clear-mixedclosed-", statuses: ["done", "cancelled"] },
      { prefix: "req-clear-allcancelled-", statuses: ["cancelled", "cancelled"] },
    ];
    for (const { prefix, statuses } of cases) {
      const f = await fixture(prefix);
      try {
        await f.callUpsert("agent-a", statuses.map((status, index) => ({ title: `需求${index + 1}`, status })));
        expect(await f.callControl("agent-a", "clear_closed")).toEqual(HIDDEN_VIEW);
        const doc = f.paseo.readDoc("agent-a")!;
        expect(doc.items).toEqual([]);
        expect(doc.nextSeq).toBe(3);
        expect((await f.callList("agent-a")).structuredContent.items).toEqual([]);
        // 重复清理幂等：不报错、不冗余写入。
        const writes = f.paseo.calls.setMetadata.length;
        expect(await f.callControl("agent-a", "clear_closed")).toEqual(HIDDEN_VIEW);
        expect(f.paseo.calls.setMetadata.length).toBe(writes);
        // 再新增需求：单调发新号 R3，重新可见。
        const next = await f.callUpsert("agent-a", [{ title: "清理后新需求" }]);
        expect(next.structuredContent.createdIds).toEqual(["R3"]);
        expect((await f.callControl("agent-a")).visible).toBe(true);
      } finally { await f.dispose(); }
    }
  });

  it("仅未完成项、空会话、已归档会话：幂等安全且不写入", async () => {
    const f = await fixture("req-clear-idempotent-");
    try {
      // 空会话：隐藏视图，不创建任何数据。
      expect(await f.callControl("agent-none", "clear_closed")).toEqual(HIDDEN_VIEW);
      expect(f.paseo.readDoc("agent-none")).toBeNull();
      // 仅未完成项：返回当前可见视图，metadata 分毫不动。
      await f.callUpsert("agent-a", [{ title: "待办" }, { title: "进行中", status: "in_progress" }]);
      const before = f.paseo.calls.setMetadata.length;
      const view = await f.callControl("agent-a", "clear_closed");
      expect(view.visible).toBe(true);
      expect(view.items.map(item => item.id)).toEqual(["R1", "R2"]);
      expect(f.paseo.calls.setMetadata.length).toBe(before);
      // 已归档会话：幂等隐藏，不写入。
      await f.callUpsert("agent-a", [{ id: "R1", status: "done" }]);
      await f.fireArchive("agent-a");
      const archivedWrites = f.paseo.calls.setMetadata.length;
      expect(await f.callControl("agent-a", "clear_closed")).toEqual(HIDDEN_VIEW);
      expect(f.paseo.calls.setMetadata.length).toBe(archivedWrites);
    } finally { await f.dispose(); }
  });
});

describe("旧账本迁移标记与零开销跳过", () => {
  it("迁移完成后写入标记；后续启动直接跳过（零 refresh/setMetadata）", async () => {
    const f = await fixture("req-marker-", async (legacyRoot) => {
      await mkdir(join(legacyRoot, "sessions"), { recursive: true });
      const { createHash } = await import("node:crypto");
      const file = `sessions/${createHash("sha256").update("agent-a").digest("hex")}.json`;
      await writeFile(join(legacyRoot, file), JSON.stringify({
        version: 1, agentId: "agent-a", nextSeq: 2, archivedAt: null, updatedAt: 5,
        items: [{ id: "R1", title: "既有需求", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 5 }],
      }));
      await writeFile(join(legacyRoot, "index.json"), JSON.stringify({
        version: 1, sessions: { "agent-a": { file, hasItems: true, archivedAt: null, updatedAt: 5 } },
      }));
    });
    try {
      f.paseo.ensureRecord("agent-a");
      const view = await f.callControl("agent-a");
      expect(view.visible).toBe(true);
      expect(view.items.map(item => item.id)).toEqual(["R1"]);
      expect(await exists(join(f.legacyRoot, MIGRATION_MARKER))).toBe(true);
      // 旧文件原样保留。
      expect(await exists(join(f.legacyRoot, "index.json"))).toBe(true);
      // 模拟重启：同一旧目录上重建服务，迁移零开销跳过。
      await f.cleanup();
      const { createRequirementChecklistServer } = await import("../../server/requirements/index");
      const hooks = new Map(), handlers = new Map();
      const server2 = {
        paseo: f.paseo.api,
        addHook(name: string, fn: any) { hooks.set(name, fn); return () => hooks.delete(name); },
        handle(contract: { name: string }, fn: any) { handlers.set(contract.name, fn); },
      } as any;
      const paseo2 = f.paseo;
      const refreshBefore = paseo2.calls.refresh.length;
      const cleanup2 = createRequirementChecklistServer(server2);
      try {
        const again = await handlers.get("requirement-checklist.control")!({ agentId: "agent-a", action: "get" }, { paseo: paseo2.api });
        expect(again.items.map((item: any) => item.id)).toEqual(["R1"]);
        // 重启后的读取只花一次权威 refresh，没有任何迁移写入。
        expect(paseo2.calls.refresh.length).toBe(refreshBefore + 1);
      } finally { await cleanup2(); }
    } finally { await f.dispose(); }
  });

  it("标记文件内容记录迁移统计", async () => {
    const f = await fixture("req-marker-content-", async (legacyRoot) => {
      await mkdir(legacyRoot, { recursive: true });
      await writeFile(join(legacyRoot, "index.json"), JSON.stringify({ version: 1, sessions: {} }));
    });
    try {
      await f.callControl("agent-a");
      const marker = JSON.parse(await readFile(join(f.legacyRoot, MIGRATION_MARKER), "utf8"));
      expect(marker.migrated).toBe(0);
      expect(typeof marker.migratedAt).toBe("number");
    } finally { await f.dispose(); }
  });
});
