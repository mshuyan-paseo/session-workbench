import { test } from "node:test";
import assert from "node:assert/strict";
import { probeRequirementChildren } from "../../server/goal/remote-probe.ts";
import type { GoalPaseoApi } from "../../server/goal/engine.ts";
import { judgeRequirementWake, isObservationComplete, type RequirementWakeChildFact, type RequirementWakeFacts, type RequirementWakeItemFact } from "../../shared/requirement-wake.ts";

/**
 * 派单 240-B-r2 r2-7：需求后代探查 = 有界跨主机 BFS（同机/跨主机孙会话、环、失败降级、深度/数量上限）。
 */

const NOW = Date.parse("2026-01-24T00:00:00.000Z");
const CONNECTED_AT = new Date(NOW - 10_000).toISOString();
const MAIN = "main-root";
const SELF = "srv_self";

interface NodeSpec {
  id: string;
  parent: string | null;
  status?: string;
  labels?: Record<string, string>;
  title?: string;
  name?: string;
}

interface RemoteSpec {
  serverId: string;
  label: string;
}

function makeProbeApi(options: {
  local?: NodeSpec[];
  remotes?: Record<string, NodeSpec[]>;
  remoteLabels?: Record<string, string>;
  failLocalParents?: string[];
  failRemoteParents?: Record<string, string[]>;
} = {}) {
  const local = options.local ?? [];
  const remoteNodes = options.remotes ?? {};
  const remoteLabels = options.remoteLabels ?? {};
  const failLocal = new Set(options.failLocalParents ?? []);
  const failRemote = new Map(Object.entries(options.failRemoteParents ?? {}).map(([id, list]) => [id, new Set(list)]));
  const localParents: string[] = [];
  const remoteParents: Record<string, string[]> = {};
  const clientCalls: Record<string, number> = {};
  const disposeCalls: Record<string, number> = {};
  const entriesFor = (nodes: NodeSpec[], parent: string) => nodes
    .filter(node => node.parent === parent)
    .map(node => ({
      agent: {
        id: node.id,
        status: node.status ?? "running",
        labels: { ...(node.labels ?? {}), "paseo.parent-agent-id": parent },
        ...(node.title !== undefined ? { title: node.title } : {}),
        ...(node.name !== undefined ? { name: node.name } : {}),
      },
    }));
  const api: any = {
    agents: {
      async list(opts: any = {}) {
        const parent = String(opts?.filter?.labels?.["paseo.parent-agent-id"]);
        localParents.push(parent);
        if (failLocal.has(parent)) throw new Error(`local list failed for ${parent}`);
        // 环/异常数据模拟：保留满足 parent 的全部条目（同一 agentId 可能被不真实地挂在多个 parent 下）。
        return { entries: entriesFor(local, parent), pageInfo: { hasMore: false } };
      },
    },
    hosts: {
      async list() {
        return {
          self: { serverId: SELF },
          hosts: Object.keys(remoteNodes).map(serverId => ({
            serverId,
            label: remoteLabels[serverId] ?? serverId,
            status: "online",
            connectedAt: CONNECTED_AT,
            enabled: true,
          })),
        };
      },
      async client(serverId: string) {
        if (!(serverId in remoteNodes)) throw new Error(`unknown host ${serverId}`);
        clientCalls[serverId] = (clientCalls[serverId] ?? 0) + 1;
        const nodes = remoteNodes[serverId] ?? [];
        remoteParents[serverId] = [];
        return {
          agents: {
            async list(opts: any = {}) {
              const parent = String(opts?.filter?.labels?.["paseo.parent-agent-id"]);
              remoteParents[serverId]!.push(parent);
              if (failRemote.get(serverId)?.has(parent)) throw new Error(`remote list failed ${serverId}/${parent}`);
              return { entries: entriesFor(nodes, parent), pageInfo: { hasMore: false } };
            },
          },
          async dispose() { disposeCalls[serverId] = (disposeCalls[serverId] ?? 0) + 1; },
        };
      },
    },
  };
  return { api: api as GoalPaseoApi, localParents, remoteParents, clientCalls, disposeCalls };
}

function item(id: string, over: Partial<RequirementWakeItemFact> = {}): RequirementWakeItemFact {
  return { id, title: `需求 ${id}`, status: "pending", effectiveBlockedBy: [], revision: 1, ...over };
}

function facts(over: Partial<RequirementWakeFacts> = {}): RequirementWakeFacts {
  return {
    goal: { visible: true, paused: false, stopped: false, lastTurnOutcome: "completed" },
    main: { settled: true },
    turn: { endedNormally: true, handledRequirementIds: [], turnId: "T1" },
    user: { justMessaged: false },
    requirements: [],
    children: [],
    observation: { directoryOk: true, localComplete: true, remotes: [] },
    previous: { remindedFingerprint: null },
    quietGuard: { since: 0, now: 300_000, idleThresholdMs: 300_000 },
    ...over,
  };
}

const idsOf = (children: readonly RequirementWakeChildFact[]) => children.map(child => `${child.hostId}:${child.agentId}`).sort();

test("r2-7 同机孙会话被有界 BFS 收集：登记到 R83 的孙会话 G 被识别为有人在做", async () => {
  const mock = makeProbeApi({
    local: [
      { id: "C1", parent: MAIN, status: "running", title: "子会话" },
      { id: "G1", parent: "C1", status: "running", title: "孙会话" },
    ],
  });
  const probe = await probeRequirementChildren(mock.api, MAIN);
  assert.deepEqual(idsOf(probe.children), ["self:C1", "self:G1"]);
  assert.equal(probe.children.find(child => child.agentId === "G1")?.title, "孙会话");
  assert.equal(isObservationComplete(probe.observation), true);
  assert.ok(mock.localParents.includes("C1"), "必须继续查询直接子会话 C1 的下一层");
  const d = judgeRequirementWake(facts({
    requirements: [item("R83", { status: "in_progress", assignees: ["G1"] })],
    children: probe.children,
    observation: probe.observation,
  }));
  const verdict = d.verdicts.find(entry => entry.id === "R83")!;
  assert.equal(verdict.state, "busy");
  assert.deepEqual(verdict.activeChildIds, ["G1"]);
});

test("r2-7 未登记的孙会话进入未归属点名（完整 agentId、主机、标题）；旧实现只看到直接子会话", async () => {
  const mock = makeProbeApi({
    local: [
      { id: "C1", parent: MAIN, status: "running", title: "直接子会话" },
      { id: "G1", parent: "C1", status: "running", title: "孙会话待改派" },
    ],
  });
  const probe = await probeRequirementChildren(mock.api, MAIN);
  assert.deepEqual(idsOf(probe.children), ["self:C1", "self:G1"]);
  const d = judgeRequirementWake(facts({
    requirements: [item("R84", { status: "pending" })],
    children: probe.children,
    observation: probe.observation,
  }));
  // R152：有子会话在跑 → 空着催派静默，但未归属诊断仍完整保留（含未登记孙会话的完整 agentId/主机/标题）。
  assert.equal(d.action, "silent");
  assert.equal(d.reason, "empty_children_running");
  assert.equal(d.text, undefined);
  assert.deepEqual(d.emptyIds, ["R84"]);
  assert.deepEqual(d.unassignedRunningChildren.map(child => child.agentId).sort(), ["C1", "G1"]);
  // R112 waiting_without_card 失联提醒独立及时，未归属提示随该提醒完整展示。
  const waiting = judgeRequirementWake(facts({
    requirements: [item("R84", { status: "pending" }), item("R85", { title: "等待确认", status: "waiting" })],
    children: probe.children,
    observation: probe.observation,
  }));
  assert.equal(waiting.action, "remind");
  assert.equal(waiting.reason, "waiting_without_card");
  assert.ok(waiting.text?.includes("G1") && waiting.text?.includes("孙会话待改派"));
  assert.ok(waiting.text?.includes("C1") && waiting.text?.includes("直接子会话"));
  assert.ok(waiting.text?.includes("待确认失联") && !waiting.text?.includes("【需求守卫 · 空着的需求请立即开工】"));
});

test("r2-7 跨主机孙会话：BFS 在 self 与全部在线远端间逐层查询；每台远端只取一个 routed client 并在 finally 各 dispose 恰一次", async () => {
  const mock = makeProbeApi({
    local: [],
    remotes: {
      srvA: [{ id: "C1", parent: MAIN, status: "running", title: "A机子会话" }],
      srvB: [{ id: "G1", parent: "C1", status: "initializing", title: "B机孙会话" }],
    },
    remoteLabels: { srvA: "主机A", srvB: "主机B" },
  });
  const probe = await probeRequirementChildren(mock.api, MAIN);
  assert.deepEqual(idsOf(probe.children), ["srvA:C1", "srvB:G1"]);
  const g1 = probe.children.find(child => child.agentId === "G1")!;
  assert.equal(g1.hostId, "srvB");
  assert.equal(g1.hostLabel, "主机B");
  assert.equal(g1.title, "B机孙会话");
  assert.equal(g1.status, "initializing");
  assert.equal(isObservationComplete(probe.observation), true);
  assert.deepEqual(probe.observation.remotes.map(remote => remote.status), ["complete", "complete"]);
  assert.deepEqual(mock.clientCalls, { srvA: 1, srvB: 1 });
  assert.deepEqual(mock.disposeCalls, { srvA: 1, srvB: 1 });
  assert.ok(mock.remoteParents.srvB!.includes("C1"), "远端 B 必须在第二层按 C1 查询孙会话");
  // 跨主机孙会话登记到 R83 同样算有人在做。
  const d = judgeRequirementWake(facts({
    requirements: [item("R83", { status: "in_progress", assignees: ["G1"] })],
    children: probe.children,
    observation: probe.observation,
  }));
  assert.equal(d.verdicts.find(entry => entry.id === "R83")?.state, "busy");
});

test("r2-7 parent 标签成环：visited/expanded 防环，不死循环、不重复收集同一路径，正常完成", async () => {
  const mock = makeProbeApi({
    local: [
      { id: "A", parent: MAIN, status: "running", title: "A" },
      { id: "B", parent: "A", status: "running", title: "B" },
      { id: "A", parent: "B", status: "running", title: "循环回到A" },
    ],
  });
  const probe = await probeRequirementChildren(mock.api, MAIN);
  assert.deepEqual(idsOf(probe.children), ["self:A", "self:B"]);
  assert.equal(isObservationComplete(probe.observation), true);
  assert.ok(mock.localParents.length <= 3, `只应展开 root/A/B 三次，实际 ${mock.localParents.length}`);
  assert.deepEqual(mock.localParents.slice(0, 3), [MAIN, "A", "B"]);
});

test("r2-7 单机查询失败降为覆盖不完整：本机第二层失败 → localComplete:false；远端第二层失败 → remotes failed 且 client 仍 dispose 一次", async () => {
  const localFail = makeProbeApi({
    local: [
      { id: "C1", parent: MAIN, status: "running" },
      { id: "G1", parent: "C1", status: "running" },
    ],
    failLocalParents: ["C1"],
  });
  const p1 = await probeRequirementChildren(localFail.api, MAIN);
  assert.equal(p1.observation.localComplete, false);
  assert.equal(p1.observation.directoryOk, true);
  assert.equal(isObservationComplete(p1.observation), false);
  assert.ok(p1.children.some(child => child.agentId === "C1"), "已观测到的直接子会话仍保留诊断");

  const remoteFail = makeProbeApi({
    local: [],
    remotes: { srvA: [{ id: "C1", parent: MAIN, status: "running" }, { id: "G1", parent: "C1", status: "running" }] },
    failRemoteParents: { srvA: ["C1"] },
  });
  const p2 = await probeRequirementChildren(remoteFail.api, MAIN);
  assert.equal(p2.observation.directoryOk, true);
  assert.equal(p2.observation.localComplete, true);
  assert.deepEqual(p2.observation.remotes, [{ serverId: "srvA", label: "srvA", status: "failed" }]);
  assert.equal(isObservationComplete(p2.observation), false);
  assert.deepEqual(remoteFail.clientCalls, { srvA: 1 });
  assert.deepEqual(remoteFail.disposeCalls, { srvA: 1 }, "失败路径也必须在 finally 释放唯一 routed client");
});

test("r2-7 安全上限：后代深度最大 8、最大后代数 200；超限停止扩张并标记覆盖不完整（不是静默截断为完整）", async () => {
  const chain: NodeSpec[] = [];
  for (let depth = 1; depth <= 10; depth += 1) {
    chain.push({ id: `D${depth}`, parent: depth === 1 ? MAIN : `D${depth - 1}`, status: "running", title: `第${depth}层` });
  }
  const depthMock = makeProbeApi({ local: chain });
  const depthProbe = await probeRequirementChildren(depthMock.api, MAIN);
  assert.deepEqual(depthProbe.children.map(child => child.agentId), Array.from({ length: 8 }, (_, index) => `D${index + 1}`));
  assert.equal(isObservationComplete(depthProbe.observation), false, "存在第 9 层后代 → 超过最大深度，覆盖不完整");
  assert.ok(!depthMock.localParents.includes("D9"), "超限后不得继续扩张更深的节点");

  const wide: NodeSpec[] = Array.from({ length: 201 }, (_, index) => ({ id: `W${index + 1}`, parent: MAIN, status: "running" }));
  const wideMock = makeProbeApi({ local: wide });
  const wideProbe = await probeRequirementChildren(wideMock.api, MAIN);
  assert.equal(wideProbe.children.length, 200, "最多收集 200 个后代");
  assert.equal(wideProbe.children.some(child => child.agentId === "W201"), false);
  assert.equal(isObservationComplete(wideProbe.observation), false, "存在第 201 个后代 → 超限覆盖不完整");
});
