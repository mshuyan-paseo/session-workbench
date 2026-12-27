import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupFixtureRoots, fixture, seedActiveChoiceCard } from "./helpers";

/**
 * requirement_list 筛选与统计（官方 agent.metadata 架构）：
 * summary/openIds 始终基于全量清单；open 含 pending/in_progress/waiting；会话间完全隔离。
 */

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupFixtureRoots();
});

async function seededFixture() {
  const f = await fixture("req-list-");
  const seed = async (agentId: string) => {
    await f.callUpsert(agentId, [
      { title: "待办一" },
      { title: "待办二" },
      { title: "进行中" },
      { title: "已完成" },
      { title: "已取消" },
    ]);
    await f.callUpsert(agentId, [
      { id: "R3", status: "in_progress" },
      { id: "R4", status: "done" },
      { id: "R5", status: "cancelled", changeNote: "撤销" },
    ]);
  };
  return { ...f, seed };
}

describe("requirement_list 筛选与统计", () => {
  it("空会话返回 ok 与零值统计，不报错", async () => {
    const f = await seededFixture();
    try {
      const result = await f.callList("agent-empty");
      expect(result.isError).toBeUndefined();
      // 派单 77（R24）：list 始终返回 nudges（无提醒为空数组）。
      expect(result.structuredContent).toEqual({
        ok: true,
        summary: { total: 0, activeTotal: 0, pending: 0, inProgress: 0, waiting: 0, done: 0, cancelled: 0, merged: 0 },
        openIds: [],
        next: null,
        items: [],
        nudges: [],
        // V14 P1-09 D-5：需求服务始终装配租约运行时；无本机受保护配置时如实附带未受保护状态。
        leaseEnforcement: { state: "unprotected", reason: "CONFIG_MISSING", protectedDomains: [] },
      });
    } finally { await f.dispose(); }
  });

  it("默认 all 返回全部；summary 与 openIds 始终基于全量清单", async () => {
    const f = await seededFixture();
    try {
      await f.seed("agent-a");
      const result = await f.callList("agent-a");
      // 派单169 R66：未完成按剩余工作量新顺序（同为 medium：已开始 R3 先于未开始 R1/R2），已结束沉底 done→cancelled。
      expect(result.structuredContent.items.map((item: any) => item.id)).toEqual(["R3", "R1", "R2", "R4", "R5"]);
      expect(result.structuredContent.summary).toEqual({
        total: 5, activeTotal: 4, pending: 2, inProgress: 1, waiting: 0, done: 1, cancelled: 1, merged: 0,
      });
      expect(result.structuredContent.openIds).toEqual(["R3", "R1", "R2"]);
    } finally { await f.dispose(); }
  });

  it("open 返回 pending / in_progress / waiting；各状态筛选精确", async () => {
    const f = await seededFixture();
    try {
      await f.seed("agent-a");
      const ids = async (status: string) =>
        (await f.callList("agent-a", { status })).structuredContent.items.map((item: any) => item.id);
      expect(await ids("open")).toEqual(["R3", "R1", "R2"]);
      expect(await ids("pending")).toEqual(["R1", "R2"]);
      expect(await ids("in_progress")).toEqual(["R3"]);
      expect(await ids("waiting")).toEqual([]);
      expect(await ids("done")).toEqual(["R4"]);
      expect(await ids("cancelled")).toEqual(["R5"]);
      // 筛选不影响全量统计与 openIds。
      const done = await f.callList("agent-a", { status: "done" });
      expect(done.structuredContent.summary.total).toBe(5);
      expect(done.structuredContent.openIds).toEqual(["R3", "R1", "R2"]);
    } finally { await f.dispose(); }
  });

  it("waiting 条目：计入 open/openIds/activeTotal，waiting 筛选精确命中", async () => {
    const f = await seededFixture();
    try {
      await f.seed("agent-a");
      // 把一条待办改标待确认（阶段性交付后等用户拍板）。
      seedActiveChoiceCard(f.paseo, "agent-a");
      await f.callUpsert("agent-a", [{ id: "R2", status: "waiting", changeNote: "等用户确认导出格式" }]);
      const all = await f.callList("agent-a");
      expect(all.structuredContent.summary).toEqual({
        total: 5, activeTotal: 4, pending: 1, inProgress: 1, waiting: 1, done: 1, cancelled: 1, merged: 0,
      });
      expect(all.structuredContent.openIds).toEqual(["R3", "R1", "R2"]);
      const ids = async (status: string) =>
        (await f.callList("agent-a", { status })).structuredContent.items.map((item: any) => item.id);
      expect(await ids("open")).toEqual(["R3", "R1", "R2"]);
      expect(await ids("waiting")).toEqual(["R2"]);
      const waiting = (await f.callList("agent-a", { status: "waiting" })).structuredContent.items[0];
      expect(waiting).toMatchObject({ id: "R2", status: "waiting", latestNote: "等用户确认导出格式" });
    } finally { await f.dispose(); }
  });

  it("会话之间完全隔离", async () => {
    const f = await seededFixture();
    try {
      await f.seed("agent-a");
      expect((await f.callList("agent-b")).structuredContent.items).toEqual([]);
      await f.callUpsert("agent-b", [{ title: "乙的需求" }]);
      expect((await f.callList("agent-b")).structuredContent.items.map((item: any) => item.title)).toEqual(["乙的需求"]);
      expect((await f.callList("agent-a")).structuredContent.summary.total).toBe(5);
    } finally { await f.dispose(); }
  });
});
