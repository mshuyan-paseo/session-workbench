import { afterEach, describe, expect, it } from "vitest";
import { RequirementService } from "../../server/requirements/service";
import { RequirementStore } from "../../server/requirements/store";
import { requirementViewOf } from "../../shared/requirements";
import { createFakePaseo } from "./helpers";

/**
 * 并发归档顺序竞态回归（metadata 架构）。
 *
 * 文件账本时代的 Q-1 竞态（UI 推送与磁盘终态背离）随订阅层移除而消失；
 * 本测试保留其核心 invariant 的 metadata 版本：upsert 与 archive 以任意顺序并发排队时，
 * 单写者串行队列保证最终 metadata 文档与排队顺序一致，且每次写入前的新鲜读不丢更新。
 *   - upsert 先排队、archive 后排队 → 终态 archivedAt 非空且保留 upsert 条目；
 *   - archive 先排队、upsert 后排队 → upsert 显式清零归档标记，终态可见；
 *   - 交替并发多轮 → 每一轮终态都与最后一个事务的语义一致。
 */

const disposables: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

async function setup() {
  const paseo = createFakePaseo();
  const store = new RequirementStore(paseo.api.agents);
  const service = new RequirementService(store);
  await service.start();
  disposables.push(() => service.dispose());
  const agentId = "agent-race";
  return { paseo, service, agentId };
}

describe("upsert 与 archive 并发排队的终态一致性", () => {
  it("upsert 先排队、archive 后排队：终态已归档且保留 upsert 条目", async () => {
    const f = await setup();
    const upserting = f.service.upsert(f.agentId, [{ title: "并发需求" }]);
    const archiving = f.service.archive(f.agentId);
    await Promise.all([upserting, archiving]);
    const doc = f.paseo.readDoc(f.agentId)!;
    expect(doc.archivedAt).toBeGreaterThan(0);
    expect(doc.items.map(item => item.title)).toEqual(["并发需求"]);
    expect(requirementViewOf(doc).visible).toBe(false);
  });

  it("archive 先排队、upsert 后排队：终态归档标记被清除且条目齐全", async () => {
    const f = await setup();
    await f.service.upsert(f.agentId, [{ title: "既有需求" }]);
    const archiving = f.service.archive(f.agentId);
    const upserting = f.service.upsert(f.agentId, [{ title: "归档后追加" }]);
    await Promise.all([archiving, upserting]);
    const doc = f.paseo.readDoc(f.agentId)!;
    expect(doc.archivedAt).toBeNull();
    expect(doc.items).toHaveLength(2);
    expect(requirementViewOf(doc).visible).toBe(true);
  });

  it("交替并发 12 轮：每一轮终态都与最后一个事务语义一致，编号绝不丢失", async () => {
    const f = await setup();
    let expectedItems = 0;
    for (let round = 0; round < 12; round += 1) {
      // 排队顺序由调用顺序决定：交替改变 upsert/archive 的入队先后。
      let upserting: Promise<unknown>, archiving: Promise<void>;
      if (round % 2 === 0) {
        upserting = f.service.upsert(f.agentId, [{ title: `需求-${round}` }]);
        archiving = f.service.archive(f.agentId);
      } else {
        archiving = f.service.archive(f.agentId);
        upserting = f.service.upsert(f.agentId, [{ title: `需求-${round}` }]);
      }
      await Promise.all([upserting, archiving]);
      expectedItems += 1;
      const doc = f.paseo.readDoc(f.agentId)!;
      expect(doc.items).toHaveLength(expectedItems);
      expect(doc.nextSeq).toBe(expectedItems + 1);
      // upsert 最后 → 可见；archive 最后 → 隐藏。
      const upsertLast = round % 2 === 1;
      expect(requirementViewOf(doc).visible).toBe(upsertLast);
      expect(doc.archivedAt === null).toBe(upsertLast);
    }
  });

  it("慢写入（setMetadata 带延迟）也不乱序：串行队列终态一致", async () => {
    const paseo = createFakePaseo();
    const originalRef = paseo.api.agents.ref.bind(paseo.api.agents);
    paseo.api.agents.ref = (agentId: string) => {
      const handle = originalRef(agentId);
      const originalSet = handle.setMetadata.bind(handle);
      handle.setMetadata = async (patch: Record<string, unknown>) => {
        await new Promise(resolve => setTimeout(resolve, 5));
        return originalSet(patch);
      };
      return handle;
    };
    const store = new RequirementStore(paseo.api.agents);
    const service = new RequirementService(store);
    await service.start();
    disposables.push(() => service.dispose());
    await Promise.all([
      service.upsert("agent-slow", [{ title: "慢写入需求" }]),
      service.archive("agent-slow"),
    ]);
    const doc = paseo.readDoc("agent-slow")!;
    expect(doc.archivedAt).toBeGreaterThan(0);
    expect(doc.items.map(item => item.title)).toEqual(["慢写入需求"]);
  });
});

describe("archive 的边界语义保持不变", () => {
  it("无文档会话：幂等零写入", async () => {
    const f = await setup();
    await f.service.archive(f.agentId);
    expect(f.paseo.readDoc(f.agentId)).toBeNull();
    expect(f.paseo.calls.setMetadata).toEqual([]);
  });

  it("已归档会话：幂等不冗余写入", async () => {
    const f = await setup();
    await f.service.upsert(f.agentId, [{ title: "需求" }]);
    await f.service.archive(f.agentId);
    const writes = f.paseo.calls.setMetadata.length;
    await f.service.archive(f.agentId);
    expect(f.paseo.calls.setMetadata.length).toBe(writes);
  });

  it("归档写入失败：错误向上抛出由钩子记录，原数据不动", async () => {
    const f = await setup();
    await f.service.upsert(f.agentId, [{ title: "需求" }]);
    f.paseo.failWrites.set(f.agentId, new Error("宿主暂时不可写"));
    await expect(f.service.archive(f.agentId)).rejects.toThrow("宿主暂时不可写");
    expect(f.paseo.readDoc(f.agentId)!.archivedAt).toBeNull();
  });
});
