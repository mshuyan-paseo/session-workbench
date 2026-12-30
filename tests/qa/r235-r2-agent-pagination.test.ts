import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness } from "./helpers.ts";
import { createKeysetAgentPager, type KeysetAgentRow } from "../helpers/keyset-agents.ts";
import { createChoiceHandlers } from "../../server/choices/index.ts";
import { CHOICES_METADATA_KEY, newChoicesDoc } from "../../shared/choices.ts";

/**
 * R235-r2 D-C3/S-C2：Paseo 0.23.1 agents.list 默认 updated_at DESC 可变键集分页会漏扫翻页期间
 * 前移越过游标的会话；统一枚举层必须显式 created_at ASC 不可变排序并暴露 complete。
 */

const NOW = 2_900_000_000_000;
const TARGET = "agent-201";
const EXPECTED_SORT = [{ key: "created_at", direction: "asc" }];

function buildWorstCaseRows(): { rows: KeysetAgentRow[]; mutateTarget: () => void } {
  const rows: KeysetAgentRow[] = Array.from({ length: 201 }, (_, index) => {
    const n = index + 1;
    const id = n === 201 ? TARGET : `agent-${String(n).padStart(3, "0")}`;
    const payload: Record<string, any> = {
      id, status: "idle", provider: "test", model: null, labels: {},
      metadata: { [CHOICES_METADATA_KEY]: newChoicesDoc(id) },
      archivedAt: null, backgroundWork: { count: 0, runningCount: 0, heartbeatCount: 0 },
      waitingOn: 0, localWaitingOn: 0, nextTurnPending: false, pendingPermissions: [],
    };
    // created_at ASC = n ascending. Default updated_at DESC puts row 201 last on page 1.
    return { id, createdAt: n, updatedAt: 10_000 - n, payload };
  });
  return {
    rows,
    mutateTarget: () => {
      const target = rows.find(row => row.id === TARGET)!;
      target.updatedAt = 99_999;
      target.payload.updatedAt = 99_999;
    },
  };
}

function assertAllImmutableSort(calls: any[], label: string) {
  assert.ok(calls.length >= 2, `${label}: 201 行必须翻至少两页`);
  for (const call of calls) {
    assert.deepEqual(call.sort, EXPECTED_SORT, `${label}: 每页必须显式传不可变 created_at ASC 排序`);
  }
}

test("R235-r2 D-C3 统一枚举助手：201 行最坏时序完整捕获；游标环/页上限/缺游标返回 complete:false", async () => {
  const mod: any = await import("../../server/agent-pagination.ts");
  assert.equal(typeof mod.enumerateAllAgents, "function", "必须导出统一有界全量枚举助手");
  const { rows, mutateTarget } = buildWorstCaseRows();
  const pager = createKeysetAgentPager({
    rows,
    afterPage: pageNumber => { if (pageNumber === 1) mutateTarget(); },
  });
  const result = await mod.enumerateAllAgents({
    filter: { includeArchived: false, includeBackground: true },
    limit: 200,
    maxPages: 50,
    list: (request: any) => pager.list(request),
  });
  assert.equal(result.complete, true, "完整翻完必须返回 complete:true");
  assert.equal(result.pages, 2);
  assert.equal(result.entries.length, 201, "201 行无遗漏");
  assert.equal(result.entries.some((entry: any) => entry?.agent?.id === TARGET), true, "前移越过游标的第 201 行仍被捕获");
  assertAllImmutableSort(pager.calls, "统一助手");

  const calls: any[] = [];
  const cycle = await mod.enumerateAllAgents({
    list: async (request: any) => {
      calls.push(request);
      return { entries: [{ agent: { id: `cycle-${calls.length}` } }], pageInfo: { hasMore: true, nextCursor: "same-cursor" } };
    },
  });
  assert.equal(cycle.complete, false, "游标环必须标记不完整");
  assert.equal(cycle.reason, "cursor_cycle");
  assert.equal(calls.length, 2, "重复游标应在第二页立即止损");

  const capped = await mod.enumerateAllAgents({
    maxPages: 2,
    list: async (request: any) => {
      calls.push(request);
      const pageNo = calls.length;
      return { entries: [{ agent: { id: `cap-${pageNo}` } }], pageInfo: { hasMore: true, nextCursor: `cap-cursor-${pageNo}` } };
    },
  });
  assert.equal(capped.complete, false, "达到页上限仍有下一页必须标记不完整");
  assert.equal(capped.reason, "page_cap");

  const missing = await mod.enumerateAllAgents({
    list: async (request: any) => {
      calls.push(request);
      return { entries: [{ agent: { id: "missing-cursor" } }], pageInfo: { hasMore: true, nextCursor: null } };
    },
  });
  assert.equal(missing.complete, false, "hasMore=true 却缺 nextCursor 必须标记不完整");
  assert.equal(missing.reason, "missing_cursor");

  const invalid = await mod.enumerateAllAgents({ list: async () => null });
  assert.equal(invalid.complete, false, "畸形页结果必须 fail-closed");
  assert.equal(invalid.reason, "invalid_page");
});

test("R235-r2 D-C3 QA recoverAll：默认 updated_at DESC 漏扫第 201 行 → 修复后 created_at ASC 完整扫描并处理目标", async () => {
  const h = await createQaHarness({ now: () => NOW, recoverySweepMs: 0 });
  try {
    const { rows, mutateTarget } = buildWorstCaseRows();
    const pager = createKeysetAgentPager({
      rows,
      afterPage: pageNumber => { if (pageNumber === 1) mutateTarget(); },
    });
    h.paseo.api.agents.list = pager.list as any;
    await h.qa.recoverAll();
    const refreshed = h.paseo.calls.refresh.filter(id => id.startsWith("agent-"));
    assert.equal(refreshed.length, 201, "QA 全量枚举必须刷新全部 201 个会话");
    assert.equal(refreshed.includes(TARGET), true, "被更新前移的第 201 行不得漏扫");
    assertAllImmutableSort(pager.calls, "QA recoverAll");
  } finally {
    await h.dispose();
  }
});

test("R235-r2 D-C3 choices recoverPending：统一枚举层 created_at ASC 完整捕获第 201 个待恢复候选", async () => {
  const { rows, mutateTarget } = buildWorstCaseRows();
  const pager = createKeysetAgentPager({
    rows,
    afterPage: pageNumber => { if (pageNumber === 1) mutateTarget(); },
  });
  const refreshCalls: string[] = [];
  const fakePaseo: any = {
    agents: {
      list: pager.list,
      ref(agentId: string) {
        return {
          async refresh() {
            refreshCalls.push(agentId);
            const row = rows.find(item => item.id === agentId);
            return row ? { agent: structuredClone(row.payload) } : null;
          },
          async setMetadata() {},
          async send() {},
          queue: { async list() { return { items: [] }; } },
          timeline: { async *pages() {} },
        };
      },
    },
  };
  const handlers = createChoiceHandlers({ paseo: fakePaseo } as any) as any;
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await handlers.recoverPending();
    await new Promise(resolve => setImmediate(resolve));
    const refreshed = refreshCalls.filter(id => id.startsWith("agent-"));
    assert.equal(refreshed.length, 201, "choices 启动恢复必须枚举全部 201 个候选");
    assert.equal(refreshed.includes(TARGET), true, "前移越过游标的第 201 个候选不得漏扫");
    assertAllImmutableSort(pager.calls, "choices recoverPending");
  } finally {
    console.warn = originalWarn;
    await handlers.dispose();
  }
});
