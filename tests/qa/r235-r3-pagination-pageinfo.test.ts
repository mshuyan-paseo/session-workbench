import { test } from "node:test";
import assert from "node:assert/strict";
import { enumerateAllAgents } from "../../server/agent-pagination.ts";
import { createRemoteProbeCache, evaluateRemoteWait, probeRequirementChildren } from "../../server/goal/remote-probe.ts";

/**
 * R235-r3 F-R2-01：0.23.1 agents.list 的 pageInfo 必须严格为纯对象且 hasMore 严格为 boolean。
 * 缺失/null/数组/缺 hasMore/字符串 "true" 一律 invalid_page，返回空 entries 且 complete:false，
 * 消费者（远端等待探针、需求子会话探针）必须 fail-closed，绝不把半截页视为完整。
 */

const BASE = Date.parse("2026-01-01T00:00:00.000Z");
const SORT = [{ key: "created_at", direction: "asc" }] as const;

type MalformedKind = "missing" | "null" | "array" | "missing-hasMore" | "string-hasMore";

const MALFORMED: Array<{ kind: MalformedKind; label: string }> = [
  { kind: "missing", label: "pageInfo 缺失" },
  { kind: "null", label: "pageInfo:null" },
  { kind: "array", label: "pageInfo 为非纯对象数组" },
  { kind: "missing-hasMore", label: "pageInfo 缺 hasMore" },
  { kind: "string-hasMore", label: "pageInfo.hasMore 为字符串 \"true\"" },
];

function malformedPage(kind: MalformedKind, child: Record<string, any>): any {
  const entries = [{ agent: child }];
  if (kind === "missing") return { entries };
  if (kind === "null") return { entries, pageInfo: null };
  if (kind === "array") return { entries, pageInfo: [] };
  if (kind === "missing-hasMore") return { entries, pageInfo: { nextCursor: null } };
  return { entries, pageInfo: { hasMore: "true", nextCursor: "cursor-next" } };
}

test("R235-r3 F-R2-01 enumerateAllAgents 严格校验 pageInfo：missing/null/数组/缺 hasMore/字符串 hasMore 均 invalid_page 且零半截条目泄漏", async () => {
  for (const variant of MALFORMED) {
    const calls: any[] = [];
    const result = await enumerateAllAgents({
      list: async (request: any) => {
        calls.push(request);
        return malformedPage(variant.kind, { id: "partial-agent", status: "running", labels: {}, metadata: {} });
      },
    });
    assert.deepEqual(
      result,
      { entries: [], complete: false, pages: 1, reason: "invalid_page" },
      `${variant.label}: 必须 fail-closed、不泄漏半截 entries、不误报 complete`,
    );
    assert.equal(calls.length, 1, `${variant.label}: 应立即止损，不继续翻页`);
    assert.deepEqual(calls[0].sort, SORT, `${variant.label}: 仍须显式不可变排序`);
  }
});

const REMOTE_HOST = {
  registrationId: "hst_remote", serverId: "srv-remote", label: "远端开发机",
  source: { id: "local-client", key: "srv-remote" }, metadata: {}, enabled: true,
  status: "online", targetDescription: "ssh remote", lastOnlineAt: new Date(BASE).toISOString(),
  nextRetryAt: null, error: null, connectedAt: new Date(BASE).toISOString(), version: "0.23.1",
};

test("R235-r3 F-R2-01 evaluateRemoteWait 对畸形 pageInfo fail-closed：不得把半截列表当完整并漏判远端等待", async () => {
  for (const variant of MALFORMED) {
    const child = {
      id: "remote-child-idle", status: "idle", title: "remote-child-idle",
      labels: { "paseo.parent-agent-id": "parent-root" }, backgroundWork: { count: 0 },
    };
    let disposed = 0;
    const api: any = {
      hosts: {
        async list() { return { self: { serverId: "srv-self" }, hosts: [REMOTE_HOST] }; },
        async client() {
          return {
            agents: { list: async (request: any) => { assert.deepEqual(request.sort, SORT); return malformedPage(variant.kind, child); } },
            async dispose() { disposed += 1; },
          };
        },
      },
    };
    const result = await evaluateRemoteWait(
      api,
      createRemoteProbeCache(),
      "parent-root",
      { hosts: [{ serverId: "srv-remote", label: "远端开发机", connectedAt: new Date(BASE).toISOString() }] },
      BASE + 10_000,
    );
    assert.equal(result.resolved, false, `${variant.label}: 非法分页绝不能判为远端等待已解除`);
    assert.equal(result.rw.childrenUnknown, true, `${variant.label}: 必须标记 childrenUnknown 走未知保守态`);
    assert.equal(disposed, 1, `${variant.label}: routed client 仍须恰好 dispose 一次`);
  }
});

test("R235-r3 F-R2-01 probeRequirementChildren 对畸形 pageInfo fail-closed：localComplete=false 且零半截子会话", async () => {
  for (const variant of MALFORMED) {
    const child = {
      id: "local-child-running", status: "running", title: "local-child-running",
      labels: { "paseo.parent-agent-id": "parent-root" }, backgroundWork: { count: 1, runningCount: 1 },
    };
    const api: any = {
      agents: {
        list: async (request: any) => {
          assert.deepEqual(request.sort, SORT);
          assert.deepEqual(request.filter?.labels, { "paseo.parent-agent-id": "parent-root" });
          return malformedPage(variant.kind, child);
        },
      },
    };
    const probe = await probeRequirementChildren(api, "parent-root");
    assert.equal(probe.observation.localComplete, false, `${variant.label}: 非法 pageInfo 不得报本机观察完整`);
    assert.equal(probe.children.length, 0, `${variant.label}: 不完整本机结果不得泄漏半截子会话事实`);
  }
});
