import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequirementChecklistServer } from "../../server/requirements/index";
import { REQUIREMENT_UPSERT_TOOL, REQUIREMENT_LIST_TOOL } from "../../server/requirements/agent-tools";
import { METADATA_KEY } from "../../shared/contracts";
import { createFakePaseo, createHarness, CONTROL } from "./helpers";

const TOKEN_RE = /v14f\.\d{16}\.[0-9a-f]{32}/;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } } });

function makeBare(root: string): string {
  const bare = join(root, "authority.git");
  execFileSync("git", ["init", "--bare", "--quiet", bare]);
  execFileSync("git", ["--git-dir", bare, "config", "receive.denyNonFastForwards", "true"]);
  execFileSync("git", ["--git-dir", bare, "config", "receive.denyDeletes", "true"]);
  return bare;
}

function showLease(bare: string, domain = "qa-panel"): any | null {
  const res = spawnSync("git", ["--git-dir", bare, "show", `refs/heads/v14-leases/${domain}:lease.json`], { encoding: "utf8" });
  return res.status === 0 ? JSON.parse(res.stdout) : null;
}

function leaseRefs(bare: string): string[] {
  const res = spawnSync("git", ["--git-dir", bare, "for-each-ref", "--format=%(refname)", "refs/heads/v14-leases/*"], { encoding: "utf8" });
  return res.stdout.split(/\r?\n/).filter(Boolean);
}

async function setup(options: { configured?: boolean; enforce?: boolean; bare?: string; brokenRemote?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "p1-09-sw-"));
  roots.push(root);
  const bare = options.bare ?? makeBare(root);
  const paseo = createFakePaseo();
  const alive = new Set<string>();
  const make = async () => {
    const harness = createHarness(paseo.api as any);
    const configRaw = options.configured === false ? undefined : {
      schema: "v14.lease-host/1", repo: "session-workbench", remoteUrl: options.brokenRemote ? join(root, "missing-authority.git") : bare, hostId: "host-test",
      enrollment: { "qa-panel": options.enforce !== false },
    };
    const cleanup = createRequirementChecklistServer(harness.server, {
      lease: {
        ...(configRaw ? { configRaw } : { configPath: join(root, "missing-lease-host.json") }),
        autoStart: false,
        host: {
          resolveOwner: async (agentId: string) => ({ hostId: "host-test", serverId: "srv-test", sessionId: agentId, branch: agentId === "agent-a" ? "feat/qa-panel" : "feat/other" }),
          aliveAgentIds: async () => [...alive],
        },
      },
    });
    const opened = await harness.hooks.get("agent.open.before")!({
      request: { background: false, purpose: "interactive", labels: {}, appendSystemPrompt: [], tools: [], agentId: "agent-a", metadata: {} },
    }) as { tools: Array<{ name: string; execute: (input: unknown, context: any) => Promise<any> }> };
    const upsert = opened.tools.find(t => t.name === REQUIREMENT_UPSERT_TOOL)!;
    const list = opened.tools.find(t => t.name === REQUIREMENT_LIST_TOOL)!;
    const ctx = (agentId: string) => ({ agent: { id: agentId }, paseo: paseo.api, notifications: {}, signal: new AbortController().signal });
    return {
      harness, cleanup, upsert, list, bare,
      callUpsert: (agentId: string, items: unknown[]) => upsert.execute({ items }, ctx(agentId)) as Promise<any>,
      callList: (agentId: string, input: unknown = {}) => list.execute(input, ctx(agentId)) as Promise<any>,
      setStatus: (agentId: string, itemId: string, status: "done" | "cancelled") => harness.handlers.get(CONTROL)!({ agentId, action: "set_status", itemId, status }, harness.context as any),
      fireArchive: (agentId: string) => harness.hooks.get("agent.archive.after")!({ agent: paseo.hookAgent(agentId), archivedAt: new Date().toISOString() }, harness.context),
    };
  };
  let current = await make();
  return {
    root, bare, paseo, alive, get current() { return current; },
    async restart() { await current.cleanup(); current = await make(); return current; },
    async dispose() { await current.cleanup(); },
  };
}

describe("V14 P1-09 需求工具租约强制（真实 Git 权威 + 忠实 metadata 替身）", () => {
  it("D-4 入列 area 新建漏传 domain 整批拒绝 DOMAIN_REQUIRED 且零写零租约；未入列 area 旧行为", async () => {
    const f = await setup();
    try {
      const c = f.current;
      const before = f.paseo.calls.setMetadata.length;
      const rejected = await c.callUpsert("agent-a", [{ title: "问答面板新需求", area: "session-workbench" }]);
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent.leaseError.code).toBe("DOMAIN_REQUIRED");
      expect(rejected.structuredContent.leaseError.options).toEqual([{ domain: "qa-panel", description: "问答面板" }]);
      expect(rejected.text).not.toMatch(TOKEN_RE);
      expect(f.paseo.calls.setMetadata.length).toBe(before);
      expect(f.paseo.readDoc("agent-a")).toBeNull();
      expect(leaseRefs(f.bare)).toEqual([]);
      const legacy = await c.callUpsert("agent-a", [{ title: "文档任务", area: "docs-only" }]);
      expect(legacy.isError).toBeUndefined();
      expect(legacy.structuredContent.ok).toBe(true);
      expect(leaseRefs(f.bare)).toEqual([]);
      expect(f.paseo.readDoc("agent-a")!.items[0]!.domain).toBeUndefined();
    } finally { await f.dispose(); }
  }, 30000);

  it("A 首次登记入列域获得租约；B 同域被拒且整批零写；A done 释放后 B 成功", async () => {
    const f = await setup();
    try {
      const c = f.current;
      const a = await c.callUpsert("agent-a", [{ title: "问答面板恢复", area: "session-workbench", domain: "qa-panel", status: "in_progress" }]);
      expect(a.isError).toBeUndefined();
      expect(a.structuredContent.ok).toBe(true);
      expect(a.structuredContent.items[0].domain).toBe("qa-panel");
      expect(a.structuredContent.leaseActions).toEqual([expect.objectContaining({ domainId: "qa-panel", action: "HELD", generation: 1 })]);
      expect(JSON.stringify(a)).not.toMatch(TOKEN_RE);
      const docA = f.paseo.readDoc("agent-a")!;
      expect(docA.items[0]!.domain).toBe("qa-panel");
      expect(JSON.stringify(docA)).not.toMatch(TOKEN_RE);
      expect(JSON.stringify(docA)).not.toContain("fencingToken");
      let lease = showLease(f.bare)!;
      expect(lease.state).toBe("ACQUIRED");
      expect(lease.generation).toBe(1);
      expect(lease.owner).toMatchObject({ hostId: "host-test", serverId: "srv-test", sessionId: "agent-a", branch: "feat/qa-panel" });

      const bBefore = f.paseo.calls.setMetadata.length;
      const b = await c.callUpsert("agent-b", [{ title: "重复登记问答面板", area: "session-workbench", domain: "qa-panel" }]);
      expect(b.isError).toBe(true);
      expect(b.structuredContent.leaseError.code).toBe("LEASE_HELD_BY_ACTIVE_WRITER");
      expect(b.structuredContent.leaseError.holder).toMatchObject({ hostId: "host-test", serverId: "srv-test", sessionId: "agent-a", branch: "feat/qa-panel", domainId: "qa-panel", state: "ACQUIRED", purpose: "NORMAL", generation: 1 });
      expect(typeof b.structuredContent.leaseError.holder.expiresAt).toBe("number");
      expect(b.structuredContent.leaseError.guidance).toContain("agent-a");
      expect(b.text).not.toMatch(TOKEN_RE);
      expect(f.paseo.calls.setMetadata.length).toBe(bBefore);
      expect(f.paseo.readDoc("agent-b")).toBeNull();
      // 混合批次：合法 legacy 新增 + 同域条目 → 整批零写。
      const bMixed = await c.callUpsert("agent-b", [{ title: "无关旧条目", area: "docs-only" }, { title: "重复", area: "session-workbench", domain: "qa-panel" }]);
      expect(bMixed.structuredContent.leaseError.code).toBe("LEASE_HELD_BY_ACTIVE_WRITER");
      expect(f.paseo.calls.setMetadata.length).toBe(bBefore);
      expect(f.paseo.readDoc("agent-b")).toBeNull();
      expect(showLease(f.bare)!.generation).toBe(1);

      // A 同会话再次更新同域复用，不追加权威历史。
      const a2 = await c.callUpsert("agent-a", [{ id: "R1", changeNote: "同会话更新", detail: "继续" }]);
      expect(a2.isError).toBeUndefined();
      expect(a2.structuredContent.leaseActions).toEqual([expect.objectContaining({ domainId: "qa-panel", action: "REUSED", generation: 1 })]);
      expect(showLease(f.bare)!.generation).toBe(1);

      // A done → 释放墓碑；B 立即成功。
      const done = await c.callUpsert("agent-a", [{ id: "R1", status: "done" }]);
      expect(done.isError).toBeUndefined();
      expect(done.structuredContent.leaseActions).toEqual([expect.objectContaining({ domainId: "qa-panel", action: "RELEASED" })]);
      lease = showLease(f.bare)!;
      expect(lease.state).toBe("RELEASED");
      expect(lease.releaseReason).toContain("REQUIREMENT_CLOSED");
      expect(f.paseo.readDoc("agent-a")!.items[0]!.status).toBe("done");
      const b2 = await c.callUpsert("agent-b", [{ title: "接续问答面板", area: "session-workbench", domain: "qa-panel" }]);
      expect(b2.isError).toBeUndefined();
      const leaseB = showLease(f.bare)!;
      expect(leaseB.owner.sessionId).toBe("agent-b");
      expect(leaseB.state).toBe("ACQUIRED");
      expect(leaseB.generation).toBeGreaterThan(lease.generation);
      expect(b2.structuredContent.leaseActions).toEqual([expect.objectContaining({ domainId: "qa-panel", action: "HELD" })]);
    } finally { await f.dispose(); }
  }, 60000);

  it("旧无域条目更新放行；首次补 domain 进入租约流程；控制RPC set_status 释放", async () => {
    const f = await setup();
    try {
      const c = f.current;
      const now = Date.now();
      f.paseo.seedDoc("agent-a", {
        version: 1, agentId: "agent-a", nextSeq: 2, archivedAt: null, updatedAt: now,
        items: [{ id: "R1", title: "R191 在途旧条目", detail: "", status: "in_progress", revision: 1, area: "session-workbench", createdAt: now, updatedAt: now }],
      } as any);
      const legacyUpdate = await c.callUpsert("agent-a", [{ id: "R1", detail: "旧条目继续推进", changeNote: "不带 domain" }]);
      expect(legacyUpdate.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[0]!.domain).toBeUndefined();
      expect(leaseRefs(f.bare)).toEqual([]);
      const stamp = await c.callUpsert("agent-a", [{ id: "R1", domain: "qa-panel" }]);
      expect(stamp.isError).toBeUndefined();
      expect(stamp.structuredContent.leaseActions).toEqual([expect.objectContaining({ domainId: "qa-panel", action: "HELD" })]);
      expect(f.paseo.readDoc("agent-a")!.items[0]!.domain).toBe("qa-panel");
      expect(showLease(f.bare)!.state).toBe("ACQUIRED");
      // 已绑定条目改/清 domain 整批拒绝零写。
      const before = JSON.stringify(f.paseo.readDoc("agent-a"));
      const bad = await c.callUpsert("agent-a", [{ id: "R1", domain: "other-domain" }]);
      expect(bad.isError).toBe(true);
      expect(bad.structuredContent.leaseError.code).toBe("LEASE_BINDING_IMMUTABLE");
      expect(JSON.stringify(f.paseo.readDoc("agent-a"))).toBe(before);
      // 面板手动关单（最后一条）→ 释放。
      await c.setStatus("agent-a", "R1", "done");
      expect(showLease(f.bare)!.state).toBe("RELEASED");
      const after = await c.callUpsert("agent-b", [{ title: "接续", area: "session-workbench", domain: "qa-panel" }]);
      expect(after.isError).toBeUndefined();
    } finally { await f.dispose(); }
  }, 60000);

  it("插件重启后租约仍在：本机存活会话恢复原租约可继续写，B 仍被拒", async () => {
    const f = await setup();
    try {
      let c = f.current;
      const a = await c.callUpsert("agent-a", [{ title: "重启恢复", area: "session-workbench", domain: "qa-panel" }]);
      expect(a.isError).toBeUndefined();
      const before = showLease(f.bare)!;
      f.alive.add("agent-a");
      c = await f.restart();
      const a2 = await c.callUpsert("agent-a", [{ id: "R1", detail: "重启后继续推进" }]);
      expect(a2.isError).toBeUndefined();
      expect(a2.structuredContent.leaseActions).toEqual([expect.objectContaining({ domainId: "qa-panel", action: "REUSED", generation: before.generation })]);
      expect(f.paseo.readDoc("agent-a")!.items[0]!.detail).toBe("重启后继续推进");
      expect(showLease(f.bare)!.generation).toBe(before.generation);
      const b = await c.callUpsert("agent-b", [{ title: "重启后抢占", area: "session-workbench", domain: "qa-panel" }]);
      expect(b.structuredContent.leaseError.code).toBe("LEASE_HELD_BY_ACTIVE_WRITER");
      expect(f.paseo.readDoc("agent-b")).toBeNull();
    } finally { await f.dispose(); }
  }, 60000);

  it("归档立即释放且原文保留；新 runtime 对不在存活集的僵尸释放；权限注入键被 strict schema 拒绝", async () => {
    const f = await setup();
    try {
      const c = f.current;
      await c.callUpsert("agent-a", [{ title: "归档", area: "session-workbench", domain: "qa-panel" }]);
      await c.fireArchive("agent-a");
      expect(showLease(f.bare)!.state).toBe("RELEASED");
      expect(showLease(f.bare)!.releaseReason).toContain("SESSION_ARCHIVED");
      expect(f.paseo.readDoc("agent-a")!.archivedAt).not.toBeNull();
      expect(f.paseo.readDoc("agent-a")!.items[0]!.title).toBe("归档");
      const b = await c.callUpsert("agent-b", [{ title: "归档后接续", area: "session-workbench", domain: "qa-panel" }]);
      expect(b.isError).toBeUndefined();
      // 注入键：schema 严格拒绝，不触碰任何租约/账本。
      for (const key of ["trustPolicy", "registry", "includeCapabilities", "authority", "fencingToken", "p0Ticket", "releaseTicket", "remoteUrl", "owner"]) {
        const before = f.paseo.calls.setMetadata.length;
        const bad = await c.callUpsert("agent-a", [{ title: "x", domain: "qa-panel", [key]: "attack" }]);
        expect(bad.isError).toBe(true);
        expect(f.paseo.calls.setMetadata.length).toBe(before);
      }
      expect(showLease(f.bare)!.owner.sessionId).toBe("agent-b");
    } finally { await f.dispose(); }
  }, 60000);

  it("未启用/未配置时旧行为完全不变，并如实报告未受保护", async () => {
    const f = await setup({ configured: false });
    try {
      const c = f.current;
      const list = await c.callList("agent-a");
      expect(list.structuredContent.leaseEnforcement).toMatchObject({ state: "unprotected", protectedDomains: [] });
      const legacy = await c.callUpsert("agent-a", [{ title: "未受保护也能新建", area: "session-workbench" }]);
      expect(legacy.isError).toBeUndefined();
      expect(leaseRefs(f.bare)).toEqual([]);
    } finally { await f.dispose(); }
  }, 30000);

  it("租约已取得但本地落盘失败：补偿释放墓碑、零登记、不留下无租分裂；修复后 B 可登记", async () => {
    const f = await setup();
    try {
      const c = f.current;
      f.paseo.failWrites.set("agent-a", new Error("local metadata rejected"));
      const failed = await c.callUpsert("agent-a", [{ title: "落盘失败", area: "session-workbench", domain: "qa-panel" }]);
      expect(failed.isError).toBe(true);
      expect(failed.structuredContent.leaseError.code).toBe("LEASE_WRITE_FAILED");
      expect(failed.structuredContent.leaseError.retryable).toBe(true);
      expect(failed.structuredContent.leaseError.compensation).toBe("RELEASED");
      expect(failed.text).not.toMatch(TOKEN_RE);
      expect(f.paseo.readDoc("agent-a")).toBeNull();
      const lease = showLease(f.bare)!;
      expect(lease.state).toBe("RELEASED");
      expect(lease.releaseReason).toContain("LOCAL_LEDGER_WRITE_FAILED");
      f.paseo.failWrites.clear();
      const b = await c.callUpsert("agent-b", [{ title: "补偿后接续", area: "session-workbench", domain: "qa-panel" }]);
      expect(b.isError).toBeUndefined();
      expect(showLease(f.bare)!.owner.sessionId).toBe("agent-b");
    } finally { await f.dispose(); }
  }, 60000);

  it("权威不可达：失败关闭 LEASE_AUTHORITY_UNAVAILABLE，零本地写入、零伪造本地锁", async () => {
    const f = await setup({ brokenRemote: true });
    try {
      const c = f.current;
      const before = f.paseo.calls.setMetadata.length;
      const failed = await c.callUpsert("agent-a", [{ title: "断网登记", area: "session-workbench", domain: "qa-panel" }]);
      expect(failed.isError).toBe(true);
      expect(failed.structuredContent.leaseError.code).toBe("LEASE_AUTHORITY_UNAVAILABLE");
      expect(failed.structuredContent.leaseError.retryable).toBe(true);
      expect(failed.text).not.toMatch(TOKEN_RE);
      expect(failed.text).not.toContain("missing-authority");
      expect(f.paseo.calls.setMetadata.length).toBe(before);
      expect(f.paseo.readDoc("agent-a")).toBeNull();
      expect(leaseRefs(f.bare)).toEqual([]);
    } finally { await f.dispose(); }
  }, 30000);
});
