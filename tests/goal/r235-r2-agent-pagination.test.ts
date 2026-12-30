import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine } from "../../server/goal/engine.ts";
import {
  createRemoteProbeCache, evaluateRemoteWait, probeRequirementChildren, type RemoteProbeCache,
} from "../../server/goal/remote-probe.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { R57FakeHost, iso } from "./helpers/r57-round4-fake-host.ts";
import { createKeysetAgentPager, type KeysetAgentRow } from "../helpers/keyset-agents.ts";

/**
 * R235-r2 D-C3/S-C2：0.23.1 mutable updated_at DESC keyset pagination skip regressions for
 * goal startupScan + all three remote-probe/local enumeration helpers.
 */

const BASE = Date.parse("2026-01-01T00:00:00.000Z");
const EXPECTED_SORT = [{ key: "created_at", direction: "asc" }];

function assertImmutableSort(calls: any[], label: string, minPages = 2) {
  assert.ok(calls.length >= minPages, `${label}: 应至少请求 ${minPages} 页`);
  for (const call of calls) {
    assert.deepEqual(call.sort, EXPECTED_SORT, `${label}: 每页必须显式 created_at ASC 不可变排序`);
  }
}

test("R235-r2 D-C3 goal startupScan：第 201 个归档会话在翻页期间前移仍被完整枚举处理；不完整枚举 fail-closed 返回 false", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  const rows: KeysetAgentRow[] = [];
  for (let n = 1; n <= 201; n += 1) {
    const id = n === 201 ? "agent-201" : `agent-${String(n).padStart(3, "0")}`;
    host.addAgent(id, {
      status: "idle", provider: "claude", model: "m1", labels: {}, metadata: {},
      archived: true, archivedAt: iso(BASE - n * 1000),
    });
    rows.push({
      id, createdAt: n, updatedAt: 10_000 - n,
      payload: structuredClone(host.agents.get(id)) as Record<string, any>,
    });
  }
  const pager = createKeysetAgentPager({
    rows,
    afterPage: pageNumber => {
      if (pageNumber === 1) rows.find(row => row.id === "agent-201")!.updatedAt = 99_999;
    },
  });
  host.api.agents.list = pager.list;
  const tx = new MetadataTransactionManager(host.api.agents);
  const engine = new GoalEngine({
    tx, paseo: host.api, clock: host.clock, nonce: () => "r235-r2", log: () => {}, continuationDelayMs: 1500,
  });
  assert.equal(await engine.startupScan(), true);
  assertImmutableSort(pager.calls, "goal startupScan");
  const queueListed = host.calls.filter(call => call.method === "queue.list").map(call => call.agentId);
  assert.equal(queueListed.includes("agent-201"), true, "前移越过游标的第 201 个会话必须被 startupScan 处理");
  assert.equal(new Set(queueListed.filter(id => id?.startsWith("agent-"))).size, 201);

  // Incomplete cursor walk must be treated as failure, never success.
  const brokenHost = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  brokenHost.addAgent("a1", { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: {} });
  let brokenCalls = 0;
  brokenHost.api.agents.list = async (options: any) => {
    brokenCalls += 1;
    assert.deepEqual(options.sort, EXPECTED_SORT);
    return { entries: [{ agent: structuredClone(brokenHost.agents.get("a1")) }], pageInfo: { hasMore: true, nextCursor: null } };
  };
  const brokenEngine = new GoalEngine({
    tx: new MetadataTransactionManager(brokenHost.api.agents),
    paseo: brokenHost.api, clock: brokenHost.clock, nonce: () => "r235-r2-broken", log: () => {}, continuationDelayMs: 1500,
  });
  assert.equal(await brokenEngine.startupScan(), false, "游标缺失的不完整枚举必须 fail-closed");
  assert.equal(brokenCalls, 1);
});

function buildChildRows(prefix: string): { rows: KeysetAgentRow[]; targetId: string; mutateTarget: () => void } {
  const targetId = `${prefix}-target`;
  const rows: KeysetAgentRow[] = [];
  // Target is the oldest by updated_at (default DESC page 1 excludes it), but the newest/earliest
  // by created_at so immutable ASC catches it in page 1 before the 200-descendant guard trips.
  rows.push({
    id: targetId, createdAt: 0, updatedAt: 0,
    payload: {
      id: targetId, status: "running", labels: { "paseo.parent-agent-id": "parent-root" }, title: targetId,
      backgroundWork: { count: 0 },
    },
  });
  for (let n = 1; n <= 200; n += 1) {
    const id = `${prefix}-${String(n).padStart(3, "0")}`;
    rows.push({
      id, createdAt: n, updatedAt: 1000 + n,
      payload: {
        id, status: "idle", labels: { "paseo.parent-agent-id": "parent-root" }, title: id,
        backgroundWork: { count: 0 },
      },
    });
  }
  return {
    rows,
    targetId,
    mutateTarget: () => {
      const target = rows.find(row => row.id === targetId)!;
      target.updatedAt = 99_999;
      target.payload.updatedAt = 99_999;
    },
  };
}

function remoteHostRow(connectedAt: string) {
  return {
    registrationId: "hst_remote", serverId: "srv-remote", label: "远端开发机",
    source: { id: "local-client", key: "srv-remote" }, metadata: {}, enabled: true,
    status: "online", targetDescription: "ssh remote", lastOnlineAt: connectedAt, nextRetryAt: null,
    error: null, connectedAt, version: "0.23.1",
  };
}

test("R235-r2 D-C3 probeRemoteHostChildrenDetailed（经 evaluateRemoteWait）：第 201 个 running 子会话前移不得漏判为空闲", async () => {
  const connectedAt = iso(BASE);
  const { rows, mutateTarget } = buildChildRows("remote-probe");
  const pager = createKeysetAgentPager({
    rows,
    afterPage: pageNumber => { if (pageNumber === 1) mutateTarget(); },
  });
  let disposed = 0;
  const api: any = {
    hosts: {
      async list() { return { self: { serverId: "srv-self" }, hosts: [remoteHostRow(connectedAt)] }; },
      async client() {
        return { agents: { list: pager.list }, async dispose() { disposed += 1; } };
      },
    },
  };
  const cache: RemoteProbeCache = createRemoteProbeCache();
  const now = BASE + 10_000;
  const result = await evaluateRemoteWait(
    api, cache, "parent-root",
    { hosts: [{ serverId: "srv-remote", label: "远端开发机", connectedAt }] },
    now,
  );
  assert.equal(result.resolved, false, "第 201 个 running 子会话必须保持未解决/继续等待，绝不误判已全部结束");
  assert.equal(result.rw.childrenUnknown, undefined, "完整枚举不得标记 childrenUnknown");
  assertImmutableSort(pager.calls, "probeRemoteHostChildrenDetailed");
  assert.equal(disposed, 1, "routed client 仍恰好 dispose 一次");

  // Cursor loop → childrenUnknown fail-closed.
  const loopPager = createKeysetAgentPager({
    rows: rows.map(row => ({ ...row, payload: structuredClone(row.payload) })),
    fault: (_pageNumber, result) => ({ ...result, pageInfo: { hasMore: true, nextCursor: "loop-cursor" } }),
  });
  const loopApi: any = {
    hosts: {
      async list() { return { self: { serverId: "srv-self" }, hosts: [remoteHostRow(connectedAt)] }; },
      async client() { return { agents: { list: loopPager.list }, async dispose() {} }; },
    },
  };
  const loopResult = await evaluateRemoteWait(
    loopApi, createRemoteProbeCache(), "parent-root",
    { hosts: [{ serverId: "srv-remote", label: "远端开发机", connectedAt }] },
    now,
  );
  assert.equal(loopResult.resolved, false);
  assert.equal(loopResult.rw.childrenUnknown, true, "游标环不完整必须继续 fail-closed");
});

test("R235-r2 D-C3 probeLocalRequirementChildren + listRemoteChildrenWithClient：本机与远端第 201 行 running 子会话均完整捕获", async () => {
  const local = buildChildRows("local-child");
  const remote = buildChildRows("remote-child");
  const localPager = createKeysetAgentPager({
    rows: local.rows,
    afterPage: pageNumber => { if (pageNumber === 1) local.mutateTarget(); },
  });
  const localProbe = await probeRequirementChildren({ agents: { list: localPager.list } } as any, "parent-root");
  const localTarget = localProbe.children.find(child => child.agentId === local.targetId && child.hostId === "self");
  assert.ok(localTarget, "本机第 201 行前移的 running 子会话必须被捕获");
  assert.equal(localTarget!.status, "running");
  assertImmutableSort(localPager.calls, "probeLocalRequirementChildren");

  const remotePager = createKeysetAgentPager({
    rows: remote.rows,
    afterPage: pageNumber => { if (pageNumber === 1) remote.mutateTarget(); },
  });
  const connectedAt = iso(BASE);
  let disposed = 0;
  const api: any = {
    agents: { async list() { return { entries: [], pageInfo: { hasMore: false, nextCursor: null } }; } },
    hosts: {
      async list() { return { self: { serverId: "srv-self" }, hosts: [remoteHostRow(connectedAt)] }; },
      async client() {
        return { agents: { list: remotePager.list }, async dispose() { disposed += 1; } };
      },
    },
  };
  const probe = await probeRequirementChildren(api, "parent-root");
  const remoteTarget = probe.children.find(child => child.agentId === remote.targetId && child.hostId === "srv-remote");
  assert.ok(remoteTarget, "远端第 201 行前移的 running 子会话必须被捕获");
  assert.equal(remoteTarget!.status, "running");
  assertImmutableSort(remotePager.calls, "listRemoteChildrenWithClient");
  assert.equal(disposed, 1, "routed client 仍恰好 dispose 一次");

  // Local incomplete walk → localComplete:false fail-closed, never partial success.
  const brokenPager = createKeysetAgentPager({
    rows: local.rows.map(row => ({ ...row, payload: structuredClone(row.payload) })),
    fault: (_pageNumber, result) => ({ ...result, pageInfo: { hasMore: true, nextCursor: null } }),
  });
  const brokenProbe = await probeRequirementChildren({ agents: { list: brokenPager.list } } as any, "parent-root");
  assert.equal(brokenProbe.observation.localComplete, false, "本机缺游标不完整必须 localComplete:false");
  assert.equal(brokenProbe.children.length, 0, "不完整本机结果不得作为已观测子会话");
  assertImmutableSort(brokenPager.calls, "probeLocalRequirementChildren incomplete", 1);
});
