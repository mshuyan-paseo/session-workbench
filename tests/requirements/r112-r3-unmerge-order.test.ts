import { afterEach, describe, expect, it } from "vitest";
import { cleanupFixtureRoots, fixture } from "./helpers";

/**
 * R112 r3 / N1：拆回显式 status:"in_progress" 必须与正常更新/创建一样进入 R92.1 开工顺序硬约束。
 * 红基线 e267819：拆回分支提前 return，漏记 markedInProgressIds/newlyMarkedInProgressIds，静默绕过 R92.1。
 */

type Fixture = Awaited<ReturnType<typeof fixture>>;

afterEach(async () => {
  await cleanupFixtureRoots();
});

async function seedSmallPendingAndLargePair(f: Fixture): Promise<void> {
  const seeded = await f.callUpsert("agent-a", [
    { title: "小修复", size: "small", status: "pending", remaining: "只差回归", doneWhen: "小修复回归通过" },
    { title: "大重构来源", size: "large", status: "pending", remaining: "搭骨架", doneWhen: "大重构完成" },
    { title: "大重构合并目标", size: "large", status: "pending", remaining: "承接合并", doneWhen: "合并目标完成" },
  ]);
  expect(seeded.isError, JSON.stringify(seeded)).toBeUndefined();
  expect(seeded.structuredContent.createdIds).toEqual(["R1", "R2", "R3"]);
}

async function mergeLargeSourceIntoR3(f: Fixture): Promise<void> {
  const merged = await f.callUpsert("agent-a", [
    { id: "R2", mergedInto: "R3" },
    { id: "R3", detail: "合并 R2 后的完整要求", doneWhen: "合并后整体验收" },
  ]);
  expect(merged.isError, JSON.stringify(merged)).toBeUndefined();
  const source = f.paseo.readDoc("agent-a")!.items[1]!;
  expect(source).toMatchObject({ id: "R2", status: "cancelled", mergedInto: "R3", mergedFromStatus: "pending", size: "large" });
}

function expectR92OrderReject(res: any, targetId = "R2", smallerId = "R1"): string {
  expect(res.isError, `应被 R92.1 拒绝但实际成功：${JSON.stringify(res)}`).toBe(true);
  const error = String(res.structuredContent?.error ?? "");
  expect(error).toContain("整批未写入");
  expect(error).toContain("开工顺序");
  // 合并后沿用 v0.6.2（R91/R92 r3）的紧凑 ≤200 字拒单口径：点名本次开工目标与更小可推进 pending。
  expect(error).toContain(`开工顺序：${targetId}改in_progress`);
  expect(error).toMatch(new RegExp(`更小可推进pending [^。]*${smallerId}[^。]*无有效暂不开工原因`));
  expect(error.length).toBeLessThanOrEqual(200);
  expect(error).toContain("暂不开工");
  expect(error).toContain("userPriority");
  return error;
}

describe("R112 r3 / N1：拆回显式 in_progress 统一受 R92.1 开工顺序硬约束", () => {
  it("对照：正常更新把 R2(large) 从 pending 改为 in_progress，仍有更小可推进 pending R1 且未写暂不开工原因 → R92.1 拒绝零落盘", async () => {
    const f = await fixture("r112r3-order-normal-");
    try {
      await seedSmallPendingAndLargePair(f);
      const before = structuredClone(f.paseo.readDoc("agent-a")!);
      const writes = f.paseo.calls.setMetadata.length;
      const rejected = await f.callUpsert("agent-a", [{ id: "R2", status: "in_progress", remaining: "开始搭骨架" }]);
      expectR92OrderReject(rejected);
      expect(f.paseo.calls.setMetadata.length).toBe(writes);
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
    } finally {
      await f.dispose();
    }
  });

  it("阻断回归：合并 R2→R3 后拆回传 {id:'R2', mergedInto:'', status:'in_progress'} 同样被 R92.1 拒、整批零落盘", async () => {
    const f = await fixture("r112r3-order-unmerge-reject-");
    try {
      await seedSmallPendingAndLargePair(f);
      await mergeLargeSourceIntoR3(f);
      const before = structuredClone(f.paseo.readDoc("agent-a")!);
      const writes = f.paseo.calls.setMetadata.length;
      const rejected = await f.callUpsert("agent-a", [{ id: "R2", mergedInto: "", status: "in_progress" }]);
      expectR92OrderReject(rejected);
      // 整批零落盘：R2 仍保持已并入取消态、恢复位仍在，R1/R3 与 revision 全未动。
      expect(f.paseo.calls.setMetadata.length).toBe(writes);
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
      expect(f.paseo.readDoc("agent-a")!.items[1]).toMatchObject({ status: "cancelled", mergedInto: "R3", mergedFromStatus: "pending", revision: 2 });
      expect(f.paseo.readDoc("agent-a")!.items[0]).toMatchObject({ status: "pending", revision: 1 });
    } finally {
      await f.dispose();
    }
  });

  it("放行一：拆回 R2 显式 in_progress 时，同批给更小 pending R1 写有效「暂不开工：原因」→ 合法放行", async () => {
    const f = await fixture("r112r3-order-unmerge-defer-");
    try {
      await seedSmallPendingAndLargePair(f);
      await mergeLargeSourceIntoR3(f);
      const ok = await f.callUpsert("agent-a", [
        { id: "R2", mergedInto: "", status: "in_progress" },
        { id: "R1", changeNote: "暂不开工：先等接口稿确认后再改小项" },
      ]);
      expect(ok.isError, JSON.stringify(ok)).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items[1]).toMatchObject({ id: "R2", status: "in_progress", revision: 3 });
      expect("mergedInto" in doc.items[1]!).toBe(false);
      expect("mergedFromStatus" in doc.items[1]!).toBe(false);
      expect(doc.items[0]).toMatchObject({ id: "R1", status: "pending", latestNote: "暂不开工：先等接口稿确认后再改小项" });
      expect(doc.items[2]).toMatchObject({ id: "R3", status: "pending" });
    } finally {
      await f.dispose();
    }
  });

  it("放行二：拆回 R2 显式 in_progress 时，同批把更小 pending R1 一并开工 → 合法放行且两者均 in_progress", async () => {
    const f = await fixture("r112r3-order-unmerge-together-");
    try {
      await seedSmallPendingAndLargePair(f);
      await mergeLargeSourceIntoR3(f);
      const ok = await f.callUpsert("agent-a", [
        { id: "R2", mergedInto: "", status: "in_progress" },
        { id: "R1", status: "in_progress" },
      ]);
      expect(ok.isError, JSON.stringify(ok)).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items[0]).toMatchObject({ id: "R1", status: "in_progress" });
      expect(doc.items[1]).toMatchObject({ id: "R2", status: "in_progress", revision: 3 });
      expect("mergedInto" in doc.items[1]!).toBe(false);
      expect("mergedFromStatus" in doc.items[1]!).toBe(false);
      expect(doc.items[2]).toMatchObject({ id: "R3", status: "pending" });
    } finally {
      await f.dispose();
    }
  });

  it("R117 S-01 收严（取代 v0.6.3 不误伤口径）：原 mergedFromStatus==='in_progress' 的无参拆回恢复 in_progress 且存在更小可推进 pending 无原因 → R92.1 拒绝零落盘", async () => {
    const f = await fixture("r112r3-order-plain-restore-");
    try {
      // R1 先在无更小 pending 时合法开工；随后才加入更小 pending R3，再合并 R1。
      const started = await f.callUpsert("agent-a", [{ title: "原先已在办的大需求", size: "large", status: "in_progress", doneWhen: "大需求完成" }]);
      expect(started.isError, JSON.stringify(started)).toBeUndefined();
      const added = await f.callUpsert("agent-a", [
        { title: "合并承接目标", size: "medium", status: "pending" },
        { title: "新加入的小修复", size: "small", status: "pending", remaining: "待开工" },
      ]);
      expect(added.isError, JSON.stringify(added)).toBeUndefined();
      expect(added.structuredContent.createdIds).toEqual(["R2", "R3"]);
      const merge = () => f.callUpsert("agent-a", [
        { id: "R1", mergedInto: "R2" },
        { id: "R2", detail: "承接已在办的大需求后的完整要求", doneWhen: "合并后验收" },
      ]);
      let merged = await merge();
      expect(merged.isError, JSON.stringify(merged)).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[0]).toMatchObject({ status: "cancelled", mergedFromStatus: "in_progress", mergedInto: "R2", size: "large" });
      // R117 S-01：若最终恢复为 in_progress（包括原本就是 in_progress 后并入、期间新增了更小 pending 再拆回），
      // 统一纳入 R92.1 顺序硬约束，消除无参拆回绕过；小项 R3 仍在可推进 pending 且无暂不开工原因 → 拒绝零落盘。
      const before = structuredClone(f.paseo.readDoc("agent-a")!);
      const writes = f.paseo.calls.setMetadata.length;
      const plainRestored = await f.callUpsert("agent-a", [{ id: "R1", mergedInto: "" }]);
      expectR92OrderReject(plainRestored, "R1", "R3");
      expect(f.paseo.calls.setMetadata.length).toBe(writes);
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
      expect(f.paseo.readDoc("agent-a")!.items[0]).toMatchObject({ status: "cancelled", mergedFromStatus: "in_progress", mergedInto: "R2", revision: 2 });
      // 显式传 status:"in_progress" 同样并入 R92.1，小项仍未暂缓 → 拒绝零落盘。
      const rejected = await f.callUpsert("agent-a", [{ id: "R1", mergedInto: "", status: "in_progress" }]);
      expectR92OrderReject(rejected, "R1", "R3");
      expect(f.paseo.calls.setMetadata.length).toBe(writes);
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
    } finally {
      await f.dispose();
    }
  });
});
