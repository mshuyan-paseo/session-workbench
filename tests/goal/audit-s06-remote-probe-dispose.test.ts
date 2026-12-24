/**
 * 派单 207-A S-06：probeRemoteHostChildren 对 hosts.client 套 3s 超时后，若 routed API 迟到建成，
 * 必须立即 dispose() 防止悬空句柄累积到插件停止。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRemoteProbeCache, evaluateRemoteWait, GOAL_REMOTE_QUERY_TIMEOUT_MS } from "../../server/goal/remote-probe.ts";
import type { GoalRemoteWait } from "../../shared/goal/contracts.ts";

const CONNECTED_AT = "2026-01-22T23:59:00.000Z";
const NOW = Date.parse("2026-01-23T00:00:00.000Z");

function rwFor(serverId: string): GoalRemoteWait {
  return { hosts: [{ serverId, label: "慢主机", connectedAt: CONNECTED_AT }] };
}

function directoryFor(serverId: string) {
  return {
    self: { serverId: "srv-self" },
    hosts: [{ serverId, label: "慢主机", status: "online", connectedAt: CONNECTED_AT }],
  };
}

test("S-06 超时后迟到路由 API 立即释放：hosts.client 超过 3s 未返回 → fail-closed childrenUnknown；迟到 resolve 后 dispose 恰一次", { timeout: 8000 }, async () => {
  let resolveClient!: (value: any) => void;
  const pendingClient = new Promise<any>(resolve => { resolveClient = resolve; });
  let disposeCalls = 0;
  let listCalls = 0;
  const api: any = {
    agents: { ref() { throw new Error("not used"); }, async list() { return { entries: [], pageInfo: { hasMore: false } }; } },
    hosts: {
      async list() { return directoryFor("srv-slow"); },
      client() { return pendingClient; },
    },
  };
  const startedAt = Date.now();
  const result = await evaluateRemoteWait(api, createRemoteProbeCache(), "p", rwFor("srv-slow"), NOW);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= GOAL_REMOTE_QUERY_TIMEOUT_MS - 100, `必须等待有界 3s 超时后才放弃，实际 ${elapsed}ms`);
  assert.ok(elapsed < GOAL_REMOTE_QUERY_TIMEOUT_MS + 1500, `超时有界，实际 ${elapsed}ms`);
  assert.equal(result.resolved, false);
  assert.equal(result.rw.childrenUnknown, true, "超时结果 fail-closed：主机在线但子会话状态未知，不误放行续跑");
  assert.equal(disposeCalls, 0, "超时当时路由尚未建成，无句柄可释放");

  // 路由迟到建成：无人再持有探针结果，必须立刻释放 routed client / route scope。
  resolveClient({
    agents: { async list() { listCalls += 1; return { entries: [], pageInfo: { hasMore: false } }; } },
    dispose: async () => { disposeCalls += 1; },
  });
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.equal(disposeCalls, 1, "迟到建成的 routed API 必须立即 dispose 且恰好一次");
  assert.equal(listCalls, 0, "已放弃的探针不得继续使用迟到路由查询");
});

test("S-06 正常快速路径：hosts.client 立即返回时用完即 dispose 一次（零回归）", async () => {
  let disposeCalls = 0;
  let listCalls = 0;
  const api: any = {
    agents: { async list() { return { entries: [], pageInfo: { hasMore: false } }; } },
    hosts: {
      async list() { return directoryFor("srv-fast"); },
      async client() {
        return {
          agents: {
            async list() {
              listCalls += 1;
              return { entries: [{ agent: { id: "child", status: "idle", labels: { "paseo.parent-agent-id": "p" } } }], pageInfo: { hasMore: false } };
            },
          },
          dispose: async () => { disposeCalls += 1; },
        };
      },
    },
  };
  const result = await evaluateRemoteWait(api, createRemoteProbeCache(), "p", rwFor("srv-fast"), NOW);
  assert.equal(result.resolved, true, "无运行远端子会话且探测成功 → 放行");
  assert.equal(result.rw.childrenUnknown, undefined);
  assert.equal(listCalls, 1);
  assert.equal(disposeCalls, 1, "正常路径仍只释放一次");
});
