import { test } from "node:test";
import assert from "node:assert/strict";
import { createRemoteProbeCache, evaluateRemoteWait, probeRequirementChildren } from "../../server/goal/remote-probe.ts";
import type { GoalPaseoApi } from "../../server/goal/engine.ts";

/**
 * 派单 245-R88 F-03 回归：远端/本机探针遇到畸形条目必须严格 fail-closed。
 * 远端 → 既有 evaluateRemoteWait 必须 childrenUnknown/resolved:false，守卫 observation.remotes=status:"failed"；
 * 本机 → observation.localComplete:false；目录行畸形 → observation.directoryOk:false。
 */

const NOW = Date.parse("2026-01-24T00:00:00.000Z");
const OLD_CONNECTED = new Date(NOW - 10_000).toISOString();
const PARENT = "main-root";
const PARENT_LABEL = { "paseo.parent-agent-id": PARENT };

function makeApi(options: {
  localEntries?: unknown[];
  remoteEntries?: Record<string, unknown[]>;
  localError?: Error;
  hosts?: Array<any>;
} = {}): GoalPaseoApi {
  const remotes = options.remoteEntries ?? {};
  const api: any = {
    agents: {
      async list() {
        if (options.localError) throw options.localError;
        return { entries: options.localEntries ?? [], pageInfo: { hasMore: false } };
      },
    },
    hosts: {
      async list() {
        return {
          self: { serverId: "srv_self" },
          hosts: options.hosts ?? [{ serverId: "srv_r", label: "r", status: "online", connectedAt: OLD_CONNECTED }],
        };
      },
      async client(serverId: string) {
        if (!(serverId in remotes)) throw new Error(`unknown host ${serverId}`);
        return {
          agents: {
            async list() {
              return { entries: remotes[serverId], pageInfo: { hasMore: false } };
            },
          },
          async dispose() { /* routed client disposed */ },
        };
      },
    },
  };
  return api;
}

function remoteWaitFor(serverId: string, label = "r") {
  return { hosts: [{ serverId, label, connectedAt: OLD_CONNECTED }], since: NOW - 20_000 };
}

test("F-03 远端畸形条目严格 fail-closed：{agent: undefined}/null、缺 id、缺 status、畸形 labels 均判 failed/childrenUnknown", async () => {
  const malformed: Array<[string, unknown]> = [
    ["agent undefined", {}],
    ["agent null", { agent: null }],
    ["缺少 id 的运行中", { agent: { status: "running", labels: { ...PARENT_LABEL, requirement: "R84" } } }],
    ["缺少 status", { agent: { id: "child-x", labels: { ...PARENT_LABEL, requirement: "R84" } } }],
    ["未知 status", { agent: { id: "child-x", status: "weird", labels: PARENT_LABEL } }],
    ["labels 非字符串值", { agent: { id: "child-x", status: "running", labels: { ...PARENT_LABEL, requirement: 42 } } }],
    ["entry 为 null", null],
  ];
  for (const [label, entry] of malformed) {
    const api = makeApi({ localEntries: [], remoteEntries: { srv_r: [entry] } });
    const probe = await probeRequirementChildren(api, PARENT);
    assert.equal(probe.observation.directoryOk, true, label);
    assert.equal(probe.observation.localComplete, true, label);
    assert.deepEqual(probe.observation.remotes, [{ serverId: "srv_r", label: "r", status: "failed" }], `${label}: 守卫侧必须 failed 不完整`);
    assert.deepEqual(probe.children, [], label);
    const evaluated = await evaluateRemoteWait(api, createRemoteProbeCache(), PARENT, remoteWaitFor("srv_r"), NOW);
    assert.equal(evaluated.resolved, false, `${label}: evaluateRemoteWait 不得误判可续跑`);
    assert.equal(evaluated.rw.childrenUnknown, true, `${label}: 必须 childrenUnknown`);
  }
});

test("F-03 远端正常规范条目行为不变：running 阻塞等待、idle 放行且覆盖 complete", async () => {
  const apiRunning = makeApi({ localEntries: [], remoteEntries: { srv_r: [{ agent: { id: "c1", status: "running", labels: { ...PARENT_LABEL, requirement: "R84" } } }] } });
  const runningProbe = await probeRequirementChildren(apiRunning, PARENT);
  assert.deepEqual(runningProbe.observation.remotes, [{ serverId: "srv_r", label: "r", status: "complete" }]);
  assert.equal(runningProbe.children.length, 1);
  assert.equal(runningProbe.children[0]!.labels?.requirement, "R84");
  const waiting = await evaluateRemoteWait(apiRunning, createRemoteProbeCache(), PARENT, remoteWaitFor("srv_r"), NOW);
  assert.equal(waiting.resolved, false);
  assert.equal(waiting.rw.childrenUnknown, undefined);

  const apiIdle = makeApi({ localEntries: [], remoteEntries: { srv_r: [{ agent: { id: "c1", status: "idle", labels: { ...PARENT_LABEL, requirement: "R84" } } }] } });
  const idleEval = await evaluateRemoteWait(apiIdle, createRemoteProbeCache(), PARENT, remoteWaitFor("srv_r"), NOW);
  assert.equal(idleEval.resolved, true);
  assert.equal(idleEval.rw.childrenUnknown, undefined);
});

test("F-03 本机畸形/缺 id 条目严格 fail-closed：localComplete:false 且不静默忽略运行中子会话", async () => {
  const malformed: Array<[string, unknown]> = [
    ["agent undefined", {}],
    ["agent null", { agent: null }],
    ["缺 id 的运行中带需求标签", { agent: { status: "running", labels: { ...PARENT_LABEL, requirement: "R84" } } }],
    ["缺 status", { agent: { id: "child-local", labels: PARENT_LABEL } }],
    ["未知 status", { agent: { id: "child-local", status: "weird", labels: PARENT_LABEL } }],
    ["labels 畸形", { agent: { id: "child-local", status: "running", labels: "bad" } }],
  ];
  for (const [label, entry] of malformed) {
    const api = makeApi({ localEntries: [entry], remoteEntries: {} });
    const probe = await probeRequirementChildren(api, PARENT);
    assert.equal(probe.observation.localComplete, false, `${label}: 本机必须判不完整`);
    assert.equal(probe.observation.directoryOk, true);
    assert.deepEqual(probe.children, [], label);
  }
  // 正常本机条目仍完整读回。
  const ok = await probeRequirementChildren(makeApi({ localEntries: [{ agent: { id: "child-local", status: "running", labels: { ...PARENT_LABEL, requirement: "R84" } } }], remoteEntries: {} }), PARENT);
  assert.equal(ok.observation.localComplete, true);
  assert.equal(ok.children.length, 1);
  assert.equal(ok.children[0]!.hostId, "self");
  assert.equal(ok.children[0]!.labels?.requirement, "R84");
});

test("F-03 主机目录行畸形（缺 serverId 等）不得静默跳过：observation.directoryOk:false 判不完整", async () => {
  for (const badRow of [{ label: "broken", status: "online", connectedAt: OLD_CONNECTED }, null, "bad-row"]) {
    const api = makeApi({ localEntries: [], remoteEntries: {}, hosts: [badRow as any] });
    const probe = await probeRequirementChildren(api, PARENT);
    assert.equal(probe.observation.directoryOk, false, `directory row ${JSON.stringify(badRow)}`);
    assert.deepEqual(probe.children, []);
  }
  // 目录读取异常仍按旧契约 directoryOk:false。
  const failing: any = makeApi({ localEntries: [], remoteEntries: {} });
  failing.hosts.list = async () => { throw new Error("hosts directory down"); };
  const failed = await probeRequirementChildren(failing, PARENT);
  assert.equal(failed.observation.directoryOk, false);
});
