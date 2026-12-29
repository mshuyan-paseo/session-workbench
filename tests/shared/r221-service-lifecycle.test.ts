import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import contribute from "../../index.server.ts";
import { createAnnotationsHandlers } from "../../server/annotations/index.ts";
import { MobileStorage } from "../../server/annotations/mobile-storage.ts";
import { goalControlRpc } from "../../shared/goal/contracts.ts";
import { mobileStateRpc } from "../../shared/mobile-rpc.ts";
import {
  CALL_SCOPE_ENDED_MESSAGE,
  DAEMON_CLIENT_CLOSED_MESSAGE,
  createScopedPaseo,
} from "./r221-faithful-host.ts";

const flush = async (rounds = 40): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setTimeout(resolve, 0));
};
const waitUntil = async (predicate: () => boolean | Promise<boolean>, message: string, timeoutMs = 3000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) assert.fail(message);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

/** Long-lived 0.23.0-style service backend with observable agents.list categories. */
function createBackend() {
  const calls = {
    observationList: 0,
    startupList: 0,
    recoveryLists: 0,
    sweepLists: 0,
    refresh: [] as string[],
    setMetadata: [] as Array<{ agentId: string; patch: Record<string, unknown> }>,
    send: [] as Array<{ agentId: string; text: string; messageId?: string }>,
  };
  const agents = new Map<string, { id: string; provider: string; model: string; status: string; metadata: Record<string, unknown>; labels: Record<string, string>; archivedAt: string | null; background: boolean }>();
  agents.set("a", { id: "a", provider: "dsh-managed", model: "deepseek-v4.1-flash-1214", status: "idle", metadata: {}, labels: {}, archivedAt: null, background: false });
  const subscription = { ready: Promise.resolve(), subscribe: () => () => {}, release: async () => {} };
  const snapshot = (id: string) => {
    const record = agents.get(id);
    return record ? { ...record, metadata: structuredClone(record.metadata), labels: { ...record.labels } } : null;
  };
  const service = {
    agents: {
      async list(options: any = {}) {
        if (options?.subscribe) calls.observationList += 1;
        else if (options?.filter?.includeArchived === true && options?.filter?.includeBackground === true) calls.sweepLists += 1;
        else if (options?.filter?.includeArchived === true) calls.startupList += 1;
        else if (options?.filter?.includeBackground === true) calls.recoveryLists += 1;
        else calls.startupList += 1;
        const entries = [...agents.keys()].map(id => ({ agent: snapshot(id) })).filter(item => {
          if (options?.filter?.includeArchived !== true && item.agent?.archivedAt) return false;
          return true;
        });
        return { entries, pageInfo: { hasMore: false, nextCursor: null }, ...(options?.subscribe ? { subscription } : {}) };
      },
      ref(agentId: string) {
        return {
          id: agentId,
          async refresh() {
            calls.refresh.push(agentId);
            const agent = snapshot(agentId);
            return agent ? { agent } : null;
          },
          async send(text: string, options: { messageId?: string } = {}) {
            calls.send.push({ agentId, text, ...(options.messageId ? { messageId: options.messageId } : {}) });
          },
          async setMetadata(patch: Record<string, unknown>) {
            const record = agents.get(agentId);
            if (!record) throw new Error("missing agent");
            calls.setMetadata.push({ agentId, patch: structuredClone(patch) });
            for (const [key, value] of Object.entries(patch)) {
              if (value === null || value === undefined) delete record.metadata[key];
              else record.metadata[key] = structuredClone(value);
            }
          },
          queue: { async list() { return { items: [] }; }, async withdraw() { return { withdrawn: false, reason: "not_found" }; } },
          timeline: {
            async refetch() { return { entries: [], hasOlder: false, startCursor: null, error: null }; },
            async *pages() { yield { entries: [], hasOlder: false, startCursor: null, error: null }; },
          },
        };
      },
    },
  };
  return { agents, calls, service };
}

function fakeServer(paseo?: object) {
  const hooks = new Map<string, (...args: any[]) => any>();
  const handlers = new Map<string, (...args: any[]) => any>();
  const server: Record<string, unknown> = {
    ...(paseo ? { paseo } : {}),
    addHook(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); return () => { hooks.delete(name); }; },
    handle(contract: { name: string }, fn: (...args: any[]) => any) { handlers.set(contract.name, fn); return () => { handlers.delete(contract.name); }; },
    registerSettings(definition: any) {
      return { read: async () => ({ status: "ready", revision: "test", values: definition.schema.parse({}) }), subscribe: () => () => {} };
    },
  };
  return { server, hooks, handlers };
}

test("R221 D-C1/C6/C2 忠实作用域替身：handler 返回即销毁，在途调用以 Daemon client closed 拒绝，新调用抛精确作用域错误", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const base = {
    agents: {
      async list() { return { entries: [], pageInfo: { hasMore: false } }; },
      ref(id: string) {
        return {
          id,
          async refresh() { await gate; return { agent: { id, metadata: {} } }; },
          async setMetadata() {},
        };
      },
    },
  };
  const scoped = createScopedPaseo(base);
  const disposable = scoped.openScoped();
  const pending = disposable.paseo.agents.ref("a").refresh();
  const pendingRejected = assert.rejects(pending, (error: Error) => error.message === DAEMON_CLIENT_CLOSED_MESSAGE);
  await disposable.dispose();
  await pendingRejected;
  assert.throws(() => disposable.paseo.agents.list(), (error: Error) => error.message === CALL_SCOPE_ENDED_MESSAGE);
  release();
  // The long-lived service handle is never poisoned by a disposed caller scope.
  const fresh = scoped.openScoped();
  assert.deepEqual((await fresh.paseo.agents.ref("a").refresh() as any).agent.id, "a");
  await fresh.dispose();
});

test("R221 D-C1 0.23.0 server.paseo 单源启动：不依赖 wake/RPC，立即启动观察/扫描/待发恢复，且 RPC 返回后第二次更新仍走长命 service", async () => {
  const backend = createBackend();
  const scoped = createScopedPaseo(backend.service);
  const f = fakeServer(backend.service);
  const logs: string[] = [];
  const cleanup = contribute(f.server as any, { autoWake: false, log: line => logs.push(line) }) as unknown as () => Promise<void>;
  try {
    // 0.23.0 branch does not register the private self-wake RPC and never self-connects.
    assert.equal(f.handlers.has("session-workbench.goal.wake"), false, "0.23.0 service path must not register/use goalWakeRpc");
    await waitUntil(() => backend.calls.observationList === 1 && backend.calls.startupList >= 1 && backend.calls.recoveryLists >= 2,
      `immediate service startup did not run: ${JSON.stringify(backend.calls)}`);
    assert.ok(f.hooks.has("agent.turn.after"));
    const control = f.handlers.get(goalControlRpc.name)!;
    // Each RPC receives a fresh caller-scoped API that is disposed in the real host's finally.
    const first = await scoped.invoke(ctx => control({ agentId: "a", action: "set", text: "目标 A", notify: false }, ctx as any));
    assert.equal(first.goal?.text, "目标 A", JSON.stringify(first));
    // A brand new handler scope arrives; the previous scope is gone. A cached first-caller API would now fail.
    const second = await scoped.invoke(ctx => control({ agentId: "a", action: "update", text: "目标 B", notify: false }, ctx as any));
    assert.equal(second.goal?.text, "目标 B", `second RPC after prior scope disposal must succeed via service: ${JSON.stringify(second)}`);
    assert.equal((backend.agents.get("a")!.metadata["session-workbench-goal"] as any)?.text, "目标 B");
    await flush();
    assert.equal(logs.some(line => line.includes("Caller-scoped") || line.includes("Daemon client closed")), false, `scope leaks in logs: ${logs.join(" | ")}`);
    assert.equal(logs.some(line => /\[session-workbench\]\s+\[session-workbench\]/.test(line)), false, "no double prefix");
  } finally {
    await cleanup();
  }
});

test("R221 D-C6 批注归档 sweep 使用注入的长命 servicePaseo：scoped 上下文缺失/已销毁不再导致 Daemon client closed，并在 dispose 等待在途清理", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sw-r221-ann-"));
  try {
    const storage = new MobileStorage(join(dir, "store"));
    const scope = { serverId: "s1", workspaceId: "w1", agentId: "archived-one" };
    const anchor = { messageId: "m1", rowId: "", start: 0, end: 2, quote: "原文", prefix: "", suffix: "" };
    await storage.action({ op: "add", scope, anchor, question: "归档后应清理" });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started = false;
    const service = {
      agents: {
        async list() {
          started = true;
          await gate;
          return { entries: [{ agent: { id: "archived-one", archivedAt: "2026-01-01T00:00:00.000Z" } }], pageInfo: { hasMore: false, nextCursor: null } };
        },
      },
    };
    const warnings: string[] = [];
    const handlers = createAnnotationsHandlers({ warn: (line: string) => warnings.push(line) }, storage, { paseo: service as any });
    const rpc = handlers.mobileState as any;
    const read = await rpc({ op: "read", scope }, undefined);
    assert.ok(JSON.parse(read.raw).notes.length === 1);
    await waitUntil(() => started, "sweep must start from injected service even without handler context");
    // Dispose must wait for the in-flight sweep rather than abandoning it into a closed scoped client.
    let disposed = false;
    const disposing = Promise.resolve(handlers.dispose()).then(() => { disposed = true; });
    await flush(4);
    assert.equal(disposed, false, "dispose waits for in-flight sweep");
    release();
    await disposing;
    assert.equal(disposed, true);
    assert.deepEqual(warnings, [], `no Daemon client closed warning expected: ${warnings.join(" | ")}`);
    const after = await storage.action({ op: "read", scope });
    assert.equal(JSON.parse(after.raw).notes.length, 0, "confirmed archived draft is cleaned exactly by the long-lived service");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R221 D-C6/D-C8 annotations sweep failure is throttled and recovery emits one summary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sw-r221-ann-throttle-"));
  try {
    const storage = new MobileStorage(join(dir, "store"));
    const scope = { serverId: "s1", workspaceId: "w1", agentId: "a1" };
    const anchor = { messageId: "m1", rowId: "", start: 0, end: 2, quote: "原文", prefix: "", suffix: "" };
    await storage.action({ op: "add", scope, anchor, question: "保留草稿" });
    let listCalls = 0;
    const service = {
      agents: {
        async list() {
          listCalls += 1;
          if (listCalls < 4) throw new Error("host offline at C:\\private\\secret.txt");
          return { entries: [{ agent: { id: "a1", archivedAt: "2026-01-01T00:00:00.000Z" } }], pageInfo: { hasMore: false, nextCursor: null } };
        },
      },
    };
    const warnings: string[] = [];
    const handlers = createAnnotationsHandlers({ warn: (line: string) => warnings.push(line) }, storage, { paseo: service as any });
    const rpc = handlers.mobileState as any;
    await rpc({ op: "read", scope }, undefined);
    await waitUntil(() => listCalls === 1, "first sweep failure");
    await flush();
    await rpc({ op: "read", scope }, undefined);
    await flush();
    await rpc({ op: "read", scope }, undefined);
    await flush();
    assert.equal(listCalls, 3, "each failed RPC retries once");
    const failures = warnings.filter(line => line.includes("清理已结束会话的批注草稿失败"));
    assert.equal(failures.length, 1, `three failures inside throttle window must emit only first: ${warnings.join(" | ")}`);
    assert.ok(failures[0]!.includes("累计失败 1 次"), failures[0]);
    assert.ok(!failures[0]!.includes("secret.txt") && !failures[0]!.includes("C:\\private"), "sanitized failure log");
    // Fourth attempt succeeds: state clears and exactly one recovery summary is emitted.
    await rpc({ op: "read", scope }, undefined);
    await waitUntil(() => listCalls === 4, "recovery attempt");
    await waitUntil(() => warnings.some(line => line.includes("已恢复")), `recovery summary missing: ${warnings.join(" | ")}`);
    assert.equal(warnings.filter(line => line.includes("已恢复")).length, 1);
    assert.ok(warnings.find(line => line.includes("已恢复"))!.includes("累计失败 3 次"));
    await handlers.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Keep the exact real-host scope error texts in this regression suite searchable.
void [CALL_SCOPE_ENDED_MESSAGE, DAEMON_CLIENT_CLOSED_MESSAGE, mobileStateRpc];
