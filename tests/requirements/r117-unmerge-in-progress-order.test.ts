import { afterEach, describe, expect, it } from "vitest";
import { cleanupFixtureRoots, fixture } from "./helpers";

/**
 * R117（240-F4 终审 S-01）红基线：R92.1 顺序硬约束覆盖「拆回恢复 in_progress」全部路径。
 * v0.6.3 只拦截显式 status:"in_progress" 或由非 in_progress 恢复；原 mergedFromStatus==="in_progress"
 * 的无参拆回（尤其期间新增了更小可推进 pending）可绕过顺序硬约束。R117 收严为：拆回分支最终 status==="in_progress"
 * 一律记入本次新开工，由统一 collectOrderRuleViolations 校验；同时保留原因/同批开工/userPriority 优先放行。
 */

type Fixture = Awaited<ReturnType<typeof fixture>>;

afterEach(async () => {
  await cleanupFixtureRoots();
});

async function startLargeThenMerge(f: Fixture, priority = false): Promise<void> {
  const started = await f.callUpsert("agent-a", [{
    title: "原先已在办的大需求",
    size: "large",
    status: "in_progress",
    doneWhen: "大需求完成",
    ...(priority ? { userPriority: true, userPriorityReason: "用户明确要求先做该项" } : {}),
  }]);
  expect(started.isError, JSON.stringify(started)).toBeUndefined();
  expect(started.structuredContent.createdIds).toEqual(["R1"]);
  const target = await f.callUpsert("agent-a", [{ title: "合并承接目标", size: "large", status: "pending" }]);
  expect(target.isError, JSON.stringify(target)).toBeUndefined();
  const merged = await f.callUpsert("agent-a", [
    { id: "R1", mergedInto: "R2" },
    { id: "R2", detail: "承接已在办的大需求后的完整要求", doneWhen: "合并后验收" },
  ]);
  expect(merged.isError, JSON.stringify(merged)).toBeUndefined();
  expect(f.paseo.readDoc("agent-a")!.items[0]).toMatchObject({ status: "cancelled", mergedFromStatus: "in_progress", mergedInto: "R2", size: "large" });
}

async function addSmallPending(f: Fixture): Promise<void> {
  const added = await f.callUpsert("agent-a", [{ title: "并入期间新增的小修复", size: "small", status: "pending", remaining: "待开工" }]);
  expect(added.isError, JSON.stringify(added)).toBeUndefined();
  expect(added.structuredContent.createdIds).toEqual(["R3"]);
}

describe("R117 S-01：拆回恢复 in_progress 统一纳入 R92.1 顺序硬约束", () => {
  it("R117 S-01 原 in_progress 并入后、期间新增更小 pending 再无参拆回：恢复 in_progress 仍被拒且整批零落盘", async () => {
    const f = await fixture("r117-s01-unmerge-after-merge-");
    try {
      await startLargeThenMerge(f);
      await addSmallPending(f);
      const before = structuredClone(f.paseo.readDoc("agent-a")!);
      const writes = f.paseo.calls.setMetadata.length;
      const rejected = await f.callUpsert("agent-a", [{ id: "R1", mergedInto: "" }]);
      expect(rejected.isError, `无参拆回恢复 in_progress 且更小 pending 无原因必须被 R92.1 拒绝：${JSON.stringify(rejected)}`).toBe(true);
      const error = String(rejected.structuredContent?.error ?? "");
      expect(error.length).toBeLessThanOrEqual(200);
      expect(error).toContain("整批未写入");
      expect(error).toContain("开工顺序");
      expect(error).toContain("R1");
      expect(error).toContain("R3");
      expect(error).toContain("暂不开工");
      expect(error).toContain("userPriority");
      expect(f.paseo.calls.setMetadata.length).toBe(writes);
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
      // R1 仍保持已并入取消态与恢复位，未恢复 in_progress；修订号未增加。
      expect(f.paseo.readDoc("agent-a")!.items[0]).toMatchObject({ id: "R1", status: "cancelled", mergedInto: "R2", mergedFromStatus: "in_progress", revision: 2 });
    } finally {
      await f.dispose();
    }
  });

  it("R117 S-01 放行一：拆回恢复 in_progress 时同批给更小 pending 写有效「暂不开工：原因」→ 成功", async () => {
    const f = await fixture("r117-s01-unmerge-defer-");
    try {
      await startLargeThenMerge(f);
      await addSmallPending(f);
      const ok = await f.callUpsert("agent-a", [
        { id: "R1", mergedInto: "" },
        { id: "R3", changeNote: "暂不开工：先等接口稿确认后再改小项" },
      ]);
      expect(ok.isError, JSON.stringify(ok)).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items[0]).toMatchObject({ id: "R1", status: "in_progress", revision: 3 });
      expect("mergedInto" in doc.items[0]!).toBe(false);
      expect("mergedFromStatus" in doc.items[0]!).toBe(false);
      expect(doc.items[2]).toMatchObject({ id: "R3", status: "pending", latestNote: "暂不开工：先等接口稿确认后再改小项" });
    } finally {
      await f.dispose();
    }
  });

  it("R117 S-01 放行二：拆回恢复 in_progress 时同批把更小 pending 一并开工 → 两者均 in_progress", async () => {
    const f = await fixture("r117-s01-unmerge-together-");
    try {
      await startLargeThenMerge(f);
      await addSmallPending(f);
      const ok = await f.callUpsert("agent-a", [
        { id: "R1", mergedInto: "" },
        { id: "R3", status: "in_progress" },
      ]);
      expect(ok.isError, JSON.stringify(ok)).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items[0]).toMatchObject({ id: "R1", status: "in_progress", revision: 3 });
      expect("mergedInto" in doc.items[0]!).toBe(false);
      expect(doc.items[2]).toMatchObject({ id: "R3", status: "in_progress" });
    } finally {
      await f.dispose();
    }
  });

  it("R117 S-01 放行三：拆回目标本身 userPriority:true → 优先放行恢复 in_progress", async () => {
    const f = await fixture("r117-s01-unmerge-priority-");
    try {
      await startLargeThenMerge(f, true);
      await addSmallPending(f);
      const ok = await f.callUpsert("agent-a", [{ id: "R1", mergedInto: "" }]);
      expect(ok.isError, JSON.stringify(ok)).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items[0]).toMatchObject({ id: "R1", status: "in_progress", userPriority: true, revision: 3 });
      expect("mergedInto" in doc.items[0]!).toBe(false);
      expect(doc.items[2]).toMatchObject({ id: "R3", status: "pending" });
    } finally {
      await f.dispose();
    }
  });
});
