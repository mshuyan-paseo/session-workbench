import { test } from "node:test";
import assert from "node:assert/strict";
import { MetadataTransactionManager, type AgentMetadataAccess } from "../../server/metadata-tx.ts";
import { RequirementService } from "../../server/requirements/service.ts";
import { RequirementStore } from "../../server/requirements/store.ts";
import { GoalEngine } from "../../server/goal/engine.ts";
import { GOAL_METADATA_KEY } from "../../shared/goal/contracts.ts";
import { METADATA_KEY } from "../../shared/contracts.ts";

/** 内存版官方 agents 访问面：refresh 权威新鲜读，setMetadata 顶层键替换。 */
function createAccess() {
  const agents = new Map<string, Record<string, unknown>>();
  const writes: Array<{ agentId: string; patch: Record<string, unknown> }> = [];
  const failWrites = new Map<string, Error>();
  const access: AgentMetadataAccess = {
    ref(agentId: string) {
      return {
        async refresh() {
          const metadata = agents.get(agentId);
          if (!metadata) return null;
          return { agent: { metadata: { ...metadata }, provider: "claude", model: "m1", status: "idle" } };
        },
        async setMetadata(patch: Record<string, unknown>) {
          const failure = failWrites.get(agentId);
          if (failure) throw failure;
          writes.push({ agentId, patch });
          const target = agents.get(agentId) ?? {};
          for (const [key, value] of Object.entries(patch)) {
            if (value === null) delete target[key];
            else target[key] = value;
          }
          agents.set(agentId, target);
        },
      };
    },
  };
  return { access, agents, writes, failWrites };
}

test("同会话并发读改写串行：20 个事务递增计数不丢更新", async () => {
  const { access, agents } = createAccess();
  const tx = new MetadataTransactionManager(access);
  agents.set("a", { counter: 0 });
  await Promise.all(Array.from({ length: 20 }, () =>
    tx.run("a", async t => {
      const snapshot = await t.refresh();
      const counter = (snapshot?.agent?.metadata?.counter as number) ?? 0;
      await t.write({ counter: counter + 1 });
    })));
  assert.equal(agents.get("a")!.counter, 20);
  await tx.dispose();
});

test("目标与需求共享同一管理器：并发写同一会话互不覆盖", async () => {
  const { access, agents } = createAccess();
  const tx = new MetadataTransactionManager(access);
  const store = new RequirementStore(access, tx);
  const service = new RequirementService(store);
  await service.start();
  const engine = new GoalEngine({ tx, paseo: { agents: access } as any });
  try {
    // 交错并发：目标 set/update 与需求 upsert 同时排队。
    await Promise.all([
      engine.control({ agentId: "a", action: "set", text: "目标甲" }),
      service.upsert("a", [{ title: "需求一" }]),
      engine.control({ agentId: "a", action: "update", text: "目标乙", notify: false }),
      service.upsert("a", [{ title: "需求二" }]),
      engine.control({ agentId: "a", action: "update", text: "目标丙", notify: false }),
      service.upsert("a", [{ id: "R1", detail: "合并更新" }]),
    ]);
    const metadata = agents.get("a")!;
    const goal = metadata[GOAL_METADATA_KEY] as { text: string; revision: number };
    const requirements = metadata[METADATA_KEY] as { items: Array<{ id: string; title: string; detail: string; revision: number }> };
    assert.equal(goal.text, "目标丙");
    assert.equal(goal.revision, 3);
    assert.equal(requirements.items.length, 2);
    assert.equal(requirements.items[0]!.detail, "合并更新");
    assert.equal(requirements.items[0]!.revision, 2);
    assert.equal(requirements.items[1]!.title, "需求二");
  } finally {
    await service.dispose();
    await engine.dispose();
    await tx.dispose();
  }
});

test("单次事务失败不毒化队列：后续事务照常，错误向上抛出", async () => {
  const { access, agents, failWrites } = createAccess();
  const tx = new MetadataTransactionManager(access);
  agents.set("a", {});
  await assert.rejects(tx.run("a", async t => {
    await t.refresh();
    failWrites.set("a", new Error("宿主暂时不可写"));
    await t.write({ x: 1 });
  }), /宿主暂时不可写/);
  failWrites.delete("a");
  await tx.run("a", async t => { await t.write({ x: 2 }); });
  assert.equal(agents.get("a")!.x, 2);
  await tx.dispose();
});

test("事务内新鲜读能看到两次事务之间的外部写入", async () => {
  const { access, agents } = createAccess();
  const tx = new MetadataTransactionManager(access);
  agents.set("a", { items: ["甲"] });
  await tx.run("a", async t => {
    const snapshot = await t.refresh();
    const items = snapshot?.agent?.metadata?.items as string[];
    await t.write({ items: [...items, "乙"] });
  });
  // 外部写者（宿主广播路径）在两次事务之间写入。
  agents.get("a")!.items = ["甲", "乙", "外部"];
  await tx.run("a", async t => {
    const snapshot = await t.refresh();
    const items = snapshot?.agent?.metadata?.items as string[];
    await t.write({ items: [...items, "丙"] });
  });
  assert.deepEqual(agents.get("a")!.items, ["甲", "乙", "外部", "丙"]);
  await tx.dispose();
});

test("不同会话互不阻塞：慢会话不挡住快会话", async () => {
  const { access, agents } = createAccess();
  const tx = new MetadataTransactionManager(access);
  agents.set("slow", {});
  agents.set("fast", {});
  const order: string[] = [];
  const slow = tx.run("slow", async t => {
    await new Promise(resolve => setTimeout(resolve, 30));
    await t.write({ done: true });
    order.push("slow");
  });
  const fast = tx.run("fast", async t => {
    await t.write({ done: true });
    order.push("fast");
  });
  await Promise.all([slow, fast]);
  assert.deepEqual(order, ["fast", "slow"]);
  await tx.dispose();
});

test("dispose 后拒绝新事务，等待在途事务落定", async () => {
  const { access, agents } = createAccess();
  const tx = new MetadataTransactionManager(access);
  agents.set("a", {});
  let finished = false;
  const running = tx.run("a", async t => {
    await new Promise(resolve => setTimeout(resolve, 10));
    await t.write({ done: true });
    finished = true;
  });
  await tx.dispose();
  assert.equal(finished, true);
  await running;
  await assert.rejects(tx.run("a", async t => { await t.write({ x: 1 }); }), /已停止/);
});

test("未绑定宿主上下文时事务明确报错", async () => {
  const tx = new MetadataTransactionManager();
  await assert.rejects(tx.run("a", async () => {}), /尚未绑定/);
  const { access } = createAccess();
  tx.bind(access);
  await tx.run("a", async t => { await t.write({ ok: true }); });
  await tx.dispose();
});