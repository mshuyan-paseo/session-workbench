import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequirementChecklistServer, createRequirementHandlers } from "../../server/requirements/index";
import { REQUIREMENT_UPSERT_TOOL, REQUIREMENT_LIST_TOOL } from "../../server/requirements/agent-tools";
import { createFakePaseo, createHarness, CONTROL } from "./helpers";

const TOKEN_RE = /v14f\.\d{16}\.[0-9a-f]{32}/;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } } });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor<T>(probe: () => T, ok: (value: T) => boolean, timeoutMs = 12_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T;
  for (;;) {
    last = probe();
    if (ok(last)) return last;
    if (Date.now() >= deadline) throw new Error(`waitFor timeout, last=${JSON.stringify(last)}`);
    await sleep(120);
  }
}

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

async function setup(options: { configured?: boolean; enforce?: boolean; autoStart?: boolean; renewIntervalMs?: number; ownerError?: Error } = {}) {
  const root = mkdtempSync(join(tmpdir(), "p1-09-rw-"));
  roots.push(root);
  const bare = makeBare(root);
  const remote = { path: bare };
  const paseo = createFakePaseo();
  const alive = new Set<string>();
  const make = async () => {
    const harness = createHarness(paseo.api as any);
    const configRaw = options.configured === false ? undefined : {
      schema: "v14.lease-host/1", repo: "session-workbench", remoteUrl: remote.path, hostId: "host-test",
      enrollment: { "qa-panel": options.enforce !== false },
    };
    const cleanup = createRequirementChecklistServer(harness.server, {
      lease: {
        ...(configRaw ? { configRaw } : { configPath: join(root, "missing-lease-host.json") }),
        autoStart: options.autoStart === true,
        ...(options.renewIntervalMs !== undefined ? { renewIntervalMs: options.renewIntervalMs } : {}),
        host: {
          resolveOwner: async (agentId: string) => {
            if (options.ownerError) throw options.ownerError;
            return { hostId: "host-test", serverId: "srv-test", sessionId: agentId, branch: agentId === "agent-a" ? "feat/qa-panel" : "feat/other" };
          },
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
    root, bare, paseo, alive, remote, get current() { return current; },
    async restart() { await current.cleanup(); current = await make(); return current; },
    async dispose() { await current.cleanup(); },
  };
}

function seedLegacyOpen(f: Awaited<ReturnType<typeof setup>>, agentId: string, overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  f.paseo.seedDoc(agentId, {
    version: 1, agentId, nextSeq: 2, archivedAt: null, updatedAt: now,
    items: [{ id: "R1", title: "旧版在途条目", detail: "", status: "in_progress", revision: 1, area: "session-workbench", createdAt: now, updatedAt: now }],
  } as any);
  const doc = f.paseo.readDoc(agentId)!;
  Object.assign(doc.items[0]!, overrides);
  f.paseo.seedDoc(agentId, doc);
}

describe("P1-09 返工#1 M1：D-4 按最终状态判定 + 唯一 grandfather 豁免", () => {
  it("M1-1 两段式改 area 绕过：先未入列新建再改为入列 area 整批 DOMAIN_REQUIRED 零写零租约", async () => {
    const f = await setup();
    try {
      const c = f.current;
      const created = await c.callUpsert("agent-b", [{ title: "B重复登记问答面板", area: "docs-only" }]);
      expect(created.isError).toBeUndefined();
      const docBefore = JSON.stringify(f.paseo.readDoc("agent-b"));
      const writesBefore = f.paseo.calls.setMetadata.length;
      const bypass = await c.callUpsert("agent-b", [{ id: "R1", area: "session-workbench", status: "in_progress" }]);
      expect(bypass.isError).toBe(true);
      expect(bypass.structuredContent.leaseError.code).toBe("DOMAIN_REQUIRED");
      expect(bypass.structuredContent.leaseError.options).toEqual([{ domain: "qa-panel", description: "问答面板" }]);
      expect(JSON.stringify(f.paseo.readDoc("agent-b"))).toBe(docBefore);
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
      expect(leaseRefs(f.bare)).toEqual([]);
    } finally { await f.dispose(); }
  }, 30000);

  it("M1-2 零宽/大小写/别名/域id/全角变体新建漏传 domain 全部被拒且零写零租约", async () => {
    const f = await setup();
    try {
      const c = f.current;
      for (const area of ["session-workbench\u200b", "session-workbench\u200d", "session-workbench\ufeff", "SESSION-WORKBENCH", "QA-PANEL", "问答面板", "ｓｅｓｓｉｏｎ－ｗｏｒｋｂｅｎｃｈ"]) {
        const before = f.paseo.calls.setMetadata.length;
        const r = await c.callUpsert("agent-b", [{ title: `变体 ${area}`, area }]);
        expect(r.isError, area).toBe(true);
        expect(r.structuredContent.leaseError.code, area).toBe("DOMAIN_REQUIRED");
        expect(f.paseo.calls.setMetadata.length, area).toBe(before);
        expect(f.paseo.readDoc("agent-b"), area).toBeNull();
      }
      expect(leaseRefs(f.bare)).toEqual([]);
    } finally { await f.dispose(); }
  }, 30000);

  it("M1-3 两段零宽绕过：先以入列+零宽新建（按规范化已入列→拒），合法未入列再改回入列仍拒", async () => {
    const f = await setup();
    try {
      const c = f.current;
      const first = await c.callUpsert("agent-b", [{ title: "零宽伪装", area: "session-workbench\u200b" }]);
      expect(first.structuredContent.leaseError.code).toBe("DOMAIN_REQUIRED");
      const legacy = await c.callUpsert("agent-b", [{ title: "合法旧 area", area: "docs-only" }]);
      expect(legacy.isError).toBeUndefined();
      const docBefore = JSON.stringify(f.paseo.readDoc("agent-b"));
      const second = await c.callUpsert("agent-b", [{ id: "R1", area: "QA 面板\u2060", detail: "同时改其他字段", changeNote: "绕过尝试" }]);
      expect(second.isError).toBe(true);
      expect(second.structuredContent.leaseError.code).toBe("DOMAIN_REQUIRED");
      expect(JSON.stringify(f.paseo.readDoc("agent-b"))).toBe(docBefore);
      expect(leaseRefs(f.bare)).toEqual([]);
    } finally { await f.dispose(); }
  }, 30000);

  it("M1-4 grandfather：原本开放入列 area 无 domain 旧条目更新放行；出去再回来/reopen 失去豁免被拒", async () => {
    const f = await setup();
    try {
      const c = f.current;
      seedLegacyOpen(f, "agent-a");
      const allowed = await c.callUpsert("agent-a", [{ id: "R1", detail: "旧条目照常推进", changeNote: "旧行为" }]);
      expect(allowed.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[0]!.detail).toBe("旧条目照常推进");
      expect(f.paseo.readDoc("agent-a")!.items[0]!.domain).toBeUndefined();
      expect(leaseRefs(f.bare)).toEqual([]);
      // 规范化后 area 相同（大小写/空白变化）仍属没有改 area → 豁免保留。
      const sameKey = await c.callUpsert("agent-a", [{ id: "R1", area: "SESSION-WORKBENCH" }]);
      expect(sameKey.isError).toBeUndefined();
      expect(leaseRefs(f.bare)).toEqual([]);
      // 离开入列 area 允许（最终不在入列 area）；再回来则失去豁免。
      const leave = await c.callUpsert("agent-a", [{ id: "R1", area: "docs-only" }]);
      expect(leave.isError).toBeUndefined();
      const docBefore = JSON.stringify(f.paseo.readDoc("agent-a"));
      const returnBack = await c.callUpsert("agent-a", [{ id: "R1", area: "session-workbench" }]);
      expect(returnBack.isError).toBe(true);
      expect(returnBack.structuredContent.leaseError.code).toBe("DOMAIN_REQUIRED");
      expect(JSON.stringify(f.paseo.readDoc("agent-a"))).toBe(docBefore);
      expect(leaseRefs(f.bare)).toEqual([]);
    } finally { await f.dispose(); }
  }, 30000);

  it("M1-5 reopen（done/cancelled→开放）进入入列 area 无 domain 整批拒绝；新完成态不触发", async () => {
    const f = await setup();
    try {
      const c = f.current;
      const now = Date.now();
      f.paseo.seedDoc("agent-a", {
        version: 1, agentId: "agent-a", nextSeq: 3, archivedAt: null, updatedAt: now,
        items: [
          { id: "R1", title: "已完成入列旧条", detail: "", status: "done", revision: 1, area: "session-workbench", createdAt: now, updatedAt: now },
          { id: "R2", title: "已取消其它区旧条", detail: "", status: "cancelled", revision: 1, area: "docs-only", createdAt: now, updatedAt: now },
        ],
      } as any);
      const docBefore = JSON.stringify(f.paseo.readDoc("agent-a"));
      const reopen = await c.callUpsert("agent-a", [{ id: "R1", status: "in_progress", detail: "重启进入入列" }]);
      expect(reopen.isError).toBe(true);
      expect(reopen.structuredContent.leaseError.code).toBe("DOMAIN_REQUIRED");
      const reopenAndMove = await c.callUpsert("agent-a", [{ id: "R2", status: "pending", area: "问答面板" }]);
      expect(reopenAndMove.isError).toBe(true);
      expect(reopenAndMove.structuredContent.leaseError.code).toBe("DOMAIN_REQUIRED");
      expect(JSON.stringify(f.paseo.readDoc("agent-a"))).toBe(docBefore);
      expect(leaseRefs(f.bare)).toEqual([]);
      // 新建非开放状态（直接 done/cancelled）最终非开放：按最终状态规则不要求 domain。
      const doneNew = await c.callUpsert("agent-b", [{ title: "直接完成", area: "session-workbench", status: "done" }]);
      expect(doneNew.isError).toBeUndefined();
      expect(leaseRefs(f.bare)).toEqual([]);
    } finally { await f.dispose(); }
  }, 30000);

  it("M1-6 批量多域/合并拆回：带域合并目标异域被拒整批零写零租约；同域合并保持持有", async () => {
    const f = await setup();
    try {
      const c = f.current;
      const a = await c.callUpsert("agent-a", [{ title: "带域源", area: "session-workbench", domain: "qa-panel" }, { title: "legacy目标", area: "docs-only" }]);
      expect(a.isError).toBeUndefined();
      const docBefore = JSON.stringify(f.paseo.readDoc("agent-a"));
      const writesBefore = f.paseo.calls.setMetadata.length;
      const genBefore = showLease(f.bare)!.generation;
      const badMerge = await c.callUpsert("agent-a", [{ id: "R1", mergedInto: "R2" }, { id: "R2", detail: "合并目标完整要求", doneWhen: "目标判据" }]);
      expect(badMerge.isError).toBe(true);
      expect(badMerge.structuredContent.leaseError.code).toBe("LEASE_MERGE_DOMAIN_CONFLICT");
      expect(JSON.stringify(f.paseo.readDoc("agent-a"))).toBe(docBefore);
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
      expect(showLease(f.bare)!.generation).toBe(genBefore);
    } finally { await f.dispose(); }
  }, 60000);

  it("M1-7 拆回（mergedInto 清空恢复开放）进入入列 area 且无 domain：非豁免整批 DOMAIN_REQUIRED 零写", async () => {
    const f = await setup();
    try {
      const c = f.current;
      const now = Date.now();
      f.paseo.seedDoc("agent-a", {
        version: 1, agentId: "agent-a", nextSeq: 3, archivedAt: null, updatedAt: now,
        items: [
          { id: "R1", title: "grandfathered开放目标", detail: "", status: "in_progress", revision: 1, area: "session-workbench", createdAt: now, updatedAt: now },
          { id: "R2", title: "旧已并入待拆回", detail: "", status: "cancelled", mergedInto: "R1", mergedFromStatus: "in_progress", revision: 2, area: "session-workbench", createdAt: now, updatedAt: now },
        ],
      } as any);
      const docBefore = JSON.stringify(f.paseo.readDoc("agent-a"));
      const writesBefore = f.paseo.calls.setMetadata.length;
      const unmerge = await c.callUpsert("agent-a", [{ id: "R2", mergedInto: "" }]);
      expect(unmerge.isError).toBe(true);
      expect(unmerge.structuredContent.leaseError.code).toBe("DOMAIN_REQUIRED");
      expect(JSON.stringify(f.paseo.readDoc("agent-a"))).toBe(docBefore);
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
      expect(leaseRefs(f.bare)).toEqual([]);
    } finally { await f.dispose(); }
  }, 30000);
});

describe("P1-09 返工#1 M2：主动恢复、失败退避重试、失败期归档 pending", () => {
  it("M2-1 重启后绑定即主动恢复，空闲多个周期仍由续租定时器推进 RENEWED", async () => {
    const f = await setup({ autoStart: true, renewIntervalMs: 220 });
    try {
      let c = f.current;
      const a = await c.callUpsert("agent-a", [{ title: "空闲续租", area: "session-workbench", domain: "qa-panel" }]);
      expect(a.isError).toBeUndefined();
      const first = showLease(f.bare)!;
      expect(first.owner.sessionId).toBe("agent-a");
      f.alive.add("agent-a");
      c = await f.restart();
      await c.callList("agent-idle"); // 仅首次绑定宿主上下文，不发起任何租约动作
      const renewed = await waitFor(() => showLease(f.bare), lease => Boolean(lease && lease.owner?.sessionId === "agent-a" && lease.generation > first.generation && ["RENEWED", "ACQUIRED", "EXPIRED_TAKEOVER"].includes(lease.state)));
      expect(renewed.state).toBe("RENEWED");
      expect(renewed.owner.sessionId).toBe("agent-a");
    } finally { await f.dispose(); }
  }, 60000);

  it("M2-2 首次恢复瞬时失败不缓存为已就绪：失败期间写被拒且自锁不误报；权威恢复后自动收敛并正常写", async () => {
    const f = await setup({ autoStart: true, renewIntervalMs: 180 });
    try {
      let c = f.current;
      const a = await c.callUpsert("agent-a", [{ title: "恢复重试", area: "session-workbench", domain: "qa-panel" }]);
      expect(a.isError).toBeUndefined();
      const first = showLease(f.bare)!;
      f.alive.add("agent-a");
      const off = `${f.bare}.off`;
      renameSync(f.bare, off);
      c = await f.restart();
      await c.callList("agent-idle");
      const failed = await c.callUpsert("agent-a", [{ id: "R1", detail: "离线期间写入应失败" }]);
      expect(failed.isError).toBe(true);
      expect(failed.structuredContent.leaseError.code).toBe("LEASE_AUTHORITY_UNAVAILABLE");
      expect(f.paseo.readDoc("agent-a")!.items[0]!.detail).toBe("");
      // 本地只读视图在恢复失败时不能冒充健康受保护。
      const degradedList = await c.callList("agent-a");
      expect(degradedList.structuredContent.leaseEnforcement).toMatchObject({ state: "degraded", reason: "AUTHORITY_UNREACHABLE" });
      expect(degradedList.structuredContent.leaseEnforcement.failureCount).toBeGreaterThanOrEqual(1);
      // 权威恢复可达：不依赖人工，有界退避自动重新进入恢复并续租。
      renameSync(off, f.bare);
      const renewed = await waitFor(() => showLease(f.bare), lease => Boolean(lease && lease.generation > first.generation && lease.owner?.sessionId === "agent-a"), 20_000);
      expect(renewed.owner.sessionId).toBe("agent-a");
      const ok = await c.callUpsert("agent-a", [{ id: "R1", detail: "自动收敛后继续写" }]);
      expect(ok.isError).toBeUndefined();
      expect(ok.structuredContent.leaseActions).toEqual([expect.objectContaining({ domainId: "qa-panel", action: "REUSED" })]);
      expect(f.paseo.readDoc("agent-a")!.items[0]!.detail).toBe("自动收敛后继续写");
      const healthy = await c.callList("agent-a");
      expect(healthy.structuredContent.leaseEnforcement).toMatchObject({ state: "protected", reason: "ENFORCED" });
    } finally { await f.dispose(); }
  }, 90000);

  it("M2-3 恢复失败期间归档：本地归档成功，墓碑进 pending；恢复后补发 SESSION_ARCHIVED 墓碑", async () => {
    const f = await setup({ autoStart: true, renewIntervalMs: 220 });
    try {
      let c = f.current;
      await c.callUpsert("agent-a", [{ title: "故障期归档", area: "session-workbench", domain: "qa-panel" }]);
      f.alive.add("agent-a");
      const off = `${f.bare}.off`;
      renameSync(f.bare, off);
      c = await f.restart();
      await c.fireArchive("agent-a");
      expect(f.paseo.readDoc("agent-a")!.archivedAt).not.toBeNull();
      expect(f.paseo.readDoc("agent-a")!.items[0]!.title).toBe("故障期归档");
      renameSync(off, f.bare);
      const released = await waitFor(() => showLease(f.bare), lease => lease?.state === "RELEASED", 20_000);
      expect(released.releaseReason).toContain("SESSION_ARCHIVED");
      expect(released.owner.sessionId).toBe("agent-a");
    } finally { await f.dispose(); }
  }, 90000);

  it("M2-4 正式入口上下文绑定即 warm：不调用任何工具/租约计划，空闲续租自动推进 RENEWED", async () => {
    const f = await setup({ autoStart: true, renewIntervalMs: 220 });
    let warmed: ReturnType<typeof createRequirementHandlers> | undefined;
    try {
      const first = await f.current.callUpsert("agent-a", [{ title: "绑定即恢复", area: "session-workbench", domain: "qa-panel" }]);
      expect(first.isError).toBeUndefined();
      const baseline = showLease(f.bare)!;
      f.alive.add("agent-a");
      await f.dispose(); // 停掉旧进程运行时，模拟 daemon worker 重启后的新进程
      warmed = createRequirementHandlers({
        lease: {
          configRaw: { schema: "v14.lease-host/1", repo: "session-workbench", remoteUrl: f.bare, hostId: "host-test", enrollment: { "qa-panel": true } },
          autoStart: true,
          renewIntervalMs: 220,
          host: {
            resolveOwner: async (agentId: string) => ({ hostId: "host-test", serverId: "srv-test", sessionId: agentId, branch: agentId === "agent-a" ? "feat/qa-panel" : "feat/other" }),
            aliveAgentIds: async () => [...f.alive],
          },
        },
      });
      // 真实正式入口 index.server.ts 在 bind() 内调用该 warm；这里不再调用任何工具/列表/控制 RPC。
      warmed.warm(f.paseo.api as any);
      const renewed = await waitFor(() => showLease(f.bare), lease => Boolean(lease && lease.generation > baseline.generation && lease.state === "RENEWED" && lease.owner?.sessionId === "agent-a"));
      expect(renewed.owner.sessionId).toBe("agent-a");
      const formalEntry = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "index.server.ts"), "utf8");
      expect(formalEntry).toContain("requirements.warm(paseo);");
    } finally {
      await warmed?.dispose();
      await f.dispose();
    }
  }, 90000);
});

describe("P1-09 返工#1 M7：只读视图 DEGRADED（权威不可达/续租失效可恢复）", () => {
  it("M7-1 健康时 protected；权威断开后续租失败降级为 DEGRADED（脱敏码+计数）；恢复后回到 protected", async () => {
    const f = await setup({ autoStart: true, renewIntervalMs: 180 });
    try {
      const c = f.current;
      const a = await c.callUpsert("agent-a", [{ title: "续租降级", area: "session-workbench", domain: "qa-panel" }]);
      expect(a.isError).toBeUndefined();
      expect((await c.callList("agent-a")).structuredContent.leaseEnforcement).toMatchObject({ state: "protected", reason: "ENFORCED" });
      const off = `${f.bare}.off`;
      renameSync(f.bare, off);
      let view: any = null;
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        view = (await c.callList("agent-a")).structuredContent.leaseEnforcement;
        if (view?.state === "degraded") break;
        await sleep(120);
      }
      expect(view).toMatchObject({ state: "degraded", reason: "AUTHORITY_UNREACHABLE", protectedDomains: [] });
      expect(view.failureCount).toBeGreaterThanOrEqual(1);
      expect(Object.keys(view).sort()).toEqual(["failureCount", "protectedDomains", "reason", "state"]);
      expect(JSON.stringify(view)).not.toMatch(/v14f\.|\/|\\|https?:/);
      renameSync(off, f.bare);
      let healthy: any = null;
      const deadline2 = Date.now() + 12_000;
      while (Date.now() < deadline2) {
        healthy = (await c.callList("agent-a")).structuredContent.leaseEnforcement;
        if (healthy?.state === "protected") break;
        await sleep(120);
      }
      expect(healthy).toEqual({ state: "protected", reason: "ENFORCED", protectedDomains: ["qa-panel"] });
    } finally { await f.dispose(); }
  }, 90000);
});

describe("P1-09 返工#1 M6/M8/M9：错误契约、墓碑原因、释放回执、assignees/合并拆回", () => {
  it("M6-1 宿主 owner 解析失败：工具返回 LEASE_OWNER_UNRESOLVED + reason 枚举 + retryable:false，零写零租约", async () => {
    const f = await setup({ ownerError: new Error("serverId unavailable") });
    try {
      const c = f.current;
      const before = f.paseo.calls.setMetadata.length;
      const r = await c.callUpsert("agent-a", [{ title: "身份解析失败", area: "session-workbench", domain: "qa-panel" }]);
      expect(r.isError).toBe(true);
      expect(r.structuredContent.leaseError).toMatchObject({ code: "LEASE_OWNER_UNRESOLVED", retryable: false, domainId: "qa-panel", reason: "HOST_IDENTITY_UNAVAILABLE" });
      expect(r.text).toContain("LEASE_OWNER_UNRESOLVED");
      expect(f.paseo.calls.setMetadata.length).toBe(before);
      expect(f.paseo.readDoc("agent-a")).toBeNull();
      expect(leaseRefs(f.bare)).toEqual([]);
    } finally { await f.dispose(); }
  }, 30000);

  it("M8-1 墓碑原因按 done/cancelled 与 upsert/控制 RPC 入口细分", async () => {
    const f = await setup();
    try {
      const c = f.current;
      // upsert done
      let r = await c.callUpsert("agent-a", [{ title: "done upsert", area: "session-workbench", domain: "qa-panel" }]);
      expect(r.isError).toBeUndefined();
      r = await c.callUpsert("agent-a", [{ id: "R1", status: "done" }]);
      expect(r.isError).toBeUndefined();
      expect(showLease(f.bare)!.releaseReason).toBe("REQUIREMENT_CLOSED_DONE");
      // panel done
      r = await c.callUpsert("agent-b", [{ title: "done panel", area: "session-workbench", domain: "qa-panel" }]);
      expect(r.isError).toBeUndefined();
      await c.setStatus("agent-b", "R1", "done");
      expect(showLease(f.bare)!.releaseReason).toBe("REQUIREMENT_CLOSED_DONE_PANEL");
      // panel cancelled
      r = await c.callUpsert("agent-c", [{ title: "cancel panel", area: "session-workbench", domain: "qa-panel" }]);
      expect(r.isError).toBeUndefined();
      await c.setStatus("agent-c", "R1", "cancelled");
      expect(showLease(f.bare)!.releaseReason).toBe("REQUIREMENT_CLOSED_CANCELLED_PANEL");
      // upsert cancelled
      r = await c.callUpsert("agent-d", [{ title: "cancel upsert", area: "session-workbench", domain: "qa-panel" }]);
      expect(r.isError).toBeUndefined();
      r = await c.callUpsert("agent-d", [{ id: "R1", status: "cancelled" }]);
      expect(r.isError).toBeUndefined();
      expect(showLease(f.bare)!.releaseReason).toBe("REQUIREMENT_CLOSED_CANCELLED");
    } finally { await f.dispose(); }
  }, 120000);

  it("M9-assignees：变更/清空 assignees 不转移不释放租约，被登记为 assignee 的会话另登记同域仍被拒", async () => {
    const f = await setup();
    try {
      const c = f.current;
      const assignee = "11111111-1111-4111-8111-111111111111";
      let r = await c.callUpsert("agent-a", [{ title: "A负责", area: "session-workbench", domain: "qa-panel", status: "in_progress" }]);
      expect(r.isError).toBeUndefined();
      const baseline = showLease(f.bare)!;
      r = await c.callUpsert("agent-a", [{ id: "R1", assignees: [assignee] }]);
      expect(r.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[0]!.assignees).toEqual([assignee]);
      expect(r.structuredContent.leaseWarnings).toBeUndefined();
      expect(showLease(f.bare)!.state).not.toBe("RELEASED");
      expect(showLease(f.bare)!.owner.sessionId).toBe("agent-a");
      expect(showLease(f.bare)!.generation).toBe(baseline.generation);
      const b = await c.callUpsert(assignee, [{ title: "assignee自行登记", area: "session-workbench", domain: "qa-panel" }]);
      expect(b.isError).toBe(true);
      expect(b.structuredContent.leaseError.code).toBe("LEASE_HELD_BY_ACTIVE_WRITER");
      expect(b.structuredContent.leaseError.holder.sessionId).toBe("agent-a");
      expect(f.paseo.readDoc(assignee)).toBeNull();
      r = await c.callUpsert("agent-a", [{ id: "R1", assignees: [] }]);
      expect(r.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[0]!.assignees).toBeUndefined();
      expect(showLease(f.bare)!.owner.sessionId).toBe("agent-a");
      expect(showLease(f.bare)!.state).not.toBe("RELEASED");
    } finally { await f.dispose(); }
  }, 90000);

  it("M9-merge：同域合并保持持有；释放后他会话持有期间拆回被拒整批零写（LEASE_HELD_BY_ACTIVE_WRITER）", async () => {
    const f = await setup();
    try {
      const c = f.current;
      let r = await c.callUpsert("agent-a", [{ title: "目标", area: "session-workbench", domain: "qa-panel", status: "in_progress" }, { title: "来源", area: "session-workbench", domain: "qa-panel", status: "in_progress" }]);
      expect(r.isError).toBeUndefined();
      r = await c.callUpsert("agent-a", [{ id: "R2", mergedInto: "R1" }, { id: "R1", detail: "合并后完整要求", doneWhen: "合并后判据" }]);
      expect(r.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items[1]!).toMatchObject({ id: "R2", status: "cancelled", mergedInto: "R1", domain: "qa-panel" });
      expect(showLease(f.bare)!.state).not.toBe("RELEASED");
      expect(showLease(f.bare)!.owner.sessionId).toBe("agent-a");
      expect(r.structuredContent.leaseActions).toEqual([expect.objectContaining({ domainId: "qa-panel", action: "REUSED" })]);
      // A 关闭目标释放；B 接管。
      r = await c.callUpsert("agent-a", [{ id: "R1", status: "done" }]);
      expect(r.isError).toBeUndefined();
      expect(showLease(f.bare)!.state).toBe("RELEASED");
      r = await c.callUpsert("agent-b", [{ title: "B接管", area: "session-workbench", domain: "qa-panel" }]);
      expect(r.isError).toBeUndefined();
      expect(showLease(f.bare)!.owner.sessionId).toBe("agent-b");
      const docBefore = JSON.stringify(f.paseo.readDoc("agent-a"));
      const writesBefore = f.paseo.calls.setMetadata.length;
      const leaseBefore = showLease(f.bare)!;
      const unmerge = await c.callUpsert("agent-a", [{ id: "R2", mergedInto: "" }]);
      expect(unmerge.isError).toBe(true);
      expect(unmerge.structuredContent.leaseError.code).toBe("LEASE_HELD_BY_ACTIVE_WRITER");
      expect(unmerge.structuredContent.leaseError.holder.sessionId).toBe("agent-b");
      expect(JSON.stringify(f.paseo.readDoc("agent-a"))).toBe(docBefore);
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
      expect(showLease(f.bare)!.generation).toBe(leaseBefore.generation);
    } finally { await f.dispose(); }
  }, 120000);

  it("M9-domain 显式空串/空白/null 清 domain 或改写已绑定域：完整结构化 LEASE_BINDING_IMMUTABLE 零写；非法新域 LEASE_DOMAIN_INVALID", async () => {
    const f = await setup();
    try {
      const c = f.current;
      let r = await c.callUpsert("agent-a", [{ title: "已绑定", area: "session-workbench", domain: "qa-panel", status: "in_progress" }]);
      expect(r.isError).toBeUndefined();
      const before = JSON.stringify(f.paseo.readDoc("agent-a"));
      const writesBefore = f.paseo.calls.setMetadata.length;
      const leaseBefore = showLease(f.bare)!;
      for (const domain of ["", "   ", null, "other-domain", "QA-PANEL", "qa_panel"]) {
        const bad = await c.callUpsert("agent-a", [{ id: "R1", domain }]);
        expect(bad.isError, `clear/change ${JSON.stringify(domain)}`).toBe(true);
        expect(bad.structuredContent?.leaseError?.code, `clear/change ${JSON.stringify(domain)} => ${JSON.stringify(bad)}`).toBe("LEASE_BINDING_IMMUTABLE");
        expect(bad.structuredContent.leaseError.retryable).toBe(false);
        expect(typeof bad.text).toBe("string");
        expect(bad.text).toContain("LEASE_BINDING_IMMUTABLE");
        expect(JSON.stringify(f.paseo.readDoc("agent-a")), `unchanged ${JSON.stringify(domain)}`).toBe(before);
        expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
        expect(showLease(f.bare)!.generation).toBe(leaseBefore.generation);
      }
      for (const domain of ["", "   ", null, "UPPER", "bad domain", "not-registered"]) {
        const badNew = await c.callUpsert("agent-b", [{ title: "非法域", area: "docs-only", domain }]);
        expect(badNew.isError, `invalid new ${JSON.stringify(domain)}`).toBe(true);
        expect(badNew.structuredContent?.leaseError?.code, `invalid new ${JSON.stringify(domain)}`).toBe("LEASE_DOMAIN_INVALID");
        expect(badNew.structuredContent.leaseError.retryable).toBe(false);
        expect(f.paseo.readDoc("agent-b")).toBeNull();
      }
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
      expect(showLease(f.bare)!.owner.sessionId).toBe("agent-a");
    } finally { await f.dispose(); }
  }, 60000);
});

describe("P1-09 返工#2：Unicode 默认可忽略字符根治 / DEGRADED 不被缓存复用洗白 / 跨会话 deferred 隔离", () => {
  it("M1-8 Default_Ignorable 变体（Mn/Cf/Lo 填充符/tag/bidi）新建、更新、直接推进全部 DOMAIN_REQUIRED 零写零租约", async () => {
    const f = await setup();
    try {
      const c = f.current;
      const legacy = await c.callUpsert("agent-b", [{ title: "B先登记未入列区", area: "docs-only" }]);
      expect(legacy.isError).toBeUndefined();
      const docBefore = JSON.stringify(f.paseo.readDoc("agent-b"));
      const writesBefore = f.paseo.calls.setMetadata.length;
      // 非 Cf 的默认可忽略码点（Variation Selectors/CGJ/蒙古自由变体/韩文填充/补充变体），以及 tag/bidi/既有零宽。
      const invisible = [
        "\uFE0F", "\uFE00", "\uFE01", "\uFE0E", "\u{E0100}", "\u034F",
        "\u180B", "\u180C", "\u180D", "\u180E", "\u180F",
        "\u3164", "\u115F", "\u1160", "\u17B4", "\u2065",
        "\u{E0001}", "\u{E0020}", "\u{E0041}", "\u{E007F}",
        "\u202A", "\u202B", "\u202C", "\u202D", "\u202E", "\u2066", "\u2067", "\u2068", "\u2069", "\u061C", "\u200E", "\u200F",
        "\u200B", "\u200C", "\u200D", "\u2060", "\uFEFF", "\u00AD",
      ];
      for (const marker of invisible) {
        const area = `session-workbench${marker}`;
        const label = [...marker].map(ch => `U+${ch.codePointAt(0)!.toString(16).toUpperCase()}`).join("+");
        const directPending = await c.callUpsert("agent-b", [{ title: `新建pending ${label}`, area }]);
        expect(directPending.isError, `new pending ${label}`).toBe(true);
        expect(directPending.structuredContent.leaseError.code, `new pending ${label}`).toBe("DOMAIN_REQUIRED");
        expect(directPending.structuredContent.leaseError.options).toEqual([{ domain: "qa-panel", description: "问答面板" }]);
        const directProgress = await c.callUpsert("agent-b", [{ title: `直接推进 ${label}`, area, status: "in_progress" }]);
        expect(directProgress.isError, `new direct in_progress ${label}`).toBe(true);
        expect(directProgress.structuredContent.leaseError.code, `new direct in_progress ${label}`).toBe("DOMAIN_REQUIRED");
        const advance = await c.callUpsert("agent-b", [{ id: "R1", area, status: "in_progress", detail: `B继续推进重复需求 ${label}`, changeNote: "返工2不可见字符" }]);
        expect(advance.isError, `update/advance ${label}`).toBe(true);
        expect(advance.structuredContent.leaseError.code, `update/advance ${label}`).toBe("DOMAIN_REQUIRED");
        expect(JSON.stringify(f.paseo.readDoc("agent-b")), `zero write ${label}`).toBe(docBefore);
        expect(f.paseo.calls.setMetadata.length, `zero metadata write ${label}`).toBe(writesBefore);
        expect(leaseRefs(f.bare), `zero lease calls ${label}`).toEqual([]);
      }
      // 若多个不可见字符混用，仍按同一入列键整批拒绝；真中文/英文未入列 area 仍正常走旧行为。
      const combo = await c.callUpsert("agent-b", [{ title: "混合不可见", area: "session-workbench\uFE0F\u034F\u3164\u202E" }]);
      expect(combo.isError).toBe(true);
      expect(combo.structuredContent.leaseError.code).toBe("DOMAIN_REQUIRED");
      const chineseOutside = await c.callUpsert("agent-b", [{ title: "中文合法未入列区", area: "文档区" }]);
      expect(chineseOutside.isError, JSON.stringify(chineseOutside)).toBeUndefined();
      expect(f.paseo.readDoc("agent-b")!.items[1]!.area).toBe("文档区");
      expect(leaseRefs(f.bare)).toEqual([]);
    } finally { await f.dispose(); }
  }, 60000);

  it("M7-2 权威断开→degraded→TTL 内缓存命中 REUSED 写盘成功→立即 list 仍 degraded→恢复 renewed 才 protected", async () => {
    const f = await setup({ autoStart: true, renewIntervalMs: 200 });
    try {
      const c = f.current;
      let r = await c.callUpsert("agent-a", [{ title: "缓存复用不洗白", area: "session-workbench", domain: "qa-panel", status: "in_progress" }]);
      expect(r.isError).toBeUndefined();
      expect((await c.callList("agent-a")).structuredContent.leaseEnforcement).toMatchObject({ state: "protected", reason: "ENFORCED" });
      const off = `${f.bare}.off`;
      renameSync(f.bare, off);
      let beforeWrite: any = null;
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        beforeWrite = (await c.callList("agent-a")).structuredContent.leaseEnforcement;
        if (beforeWrite?.state === "degraded") break;
        await sleep(100);
      }
      expect(beforeWrite).toMatchObject({ state: "degraded", reason: "AUTHORITY_UNREACHABLE", protectedDomains: [] });
      // 仍然离线；本地 TTL 内缓存复用允许写，但这一成功不构成权威可达证据。
      r = await c.callUpsert("agent-a", [{ id: "R1", detail: "故障期间本地缓存写入" }]);
      expect(r.isError, JSON.stringify(r)).toBeUndefined();
      expect(r.structuredContent.leaseActions).toEqual([expect.objectContaining({ domainId: "qa-panel", action: "REUSED" })]);
      expect(f.paseo.readDoc("agent-a")!.items[0]!.detail).toBe("故障期间本地缓存写入");
      const afterWrite = (await c.callList("agent-a")).structuredContent.leaseEnforcement;
      expect(afterWrite).toMatchObject({ state: "degraded", reason: "AUTHORITY_UNREACHABLE", protectedDomains: [] });
      expect(afterWrite.failureCount).toBeGreaterThanOrEqual(1);
      expect(Object.keys(afterWrite).sort()).toEqual(["failureCount", "protectedDomains", "reason", "state"]);
      renameSync(off, f.bare);
      let healthy: any = null;
      const deadline2 = Date.now() + 15_000;
      while (Date.now() < deadline2) {
        healthy = (await c.callList("agent-a")).structuredContent.leaseEnforcement;
        if (healthy?.state === "protected") break;
        await sleep(100);
      }
      expect(healthy).toEqual({ state: "protected", reason: "ENFORCED", protectedDomains: ["qa-panel"] });
    } finally { await f.dispose(); }
  }, 90000);

  it("M2-5 跨会话同域 deferred 不互盖：A 故障期归档 + B 故障期关闭旧本地绑定，恢复后仍按 A 的 SESSION_ARCHIVED 补发墓碑", async () => {
    const f = await setup({ autoStart: true, renewIntervalMs: 220 });
    try {
      let c = f.current;
      const a = await c.callUpsert("agent-a", [{ title: "A持有并将在故障期归档", area: "session-workbench", domain: "qa-panel", status: "in_progress" }]);
      expect(a.isError).toBeUndefined();
      f.alive.add("agent-a");
      // B 是另一会话，账本里也有一条本地开放 qa-panel 旧绑定，但它不是权威持有者。
      const now = Date.now();
      f.paseo.seedDoc("agent-b", {
        version: 1, agentId: "agent-b", nextSeq: 2, archivedAt: null, updatedAt: now,
        items: [{ id: "R1", title: "B旧本地绑定", detail: "", status: "in_progress", revision: 1, area: "session-workbench", domain: "qa-panel", createdAt: now, updatedAt: now }],
      } as any);
      const off = `${f.bare}.off`;
      renameSync(f.bare, off);
      c = await f.restart();
      await c.fireArchive("agent-a");
      expect(f.paseo.readDoc("agent-a")!.archivedAt).not.toBeNull();
      // 故障期 B 面板关闭：B 的 deferRelease(qa-panel,B,REQUIREMENT_CLOSED_DONE_PANEL) 不得覆盖 A 的归档意向。
      const closed = await c.setStatus("agent-b", "R1", "done");
      expect(closed.items[0]!.status).toBe("done");
      renameSync(off, f.bare);
      const released = await waitFor(() => showLease(f.bare), lease => lease?.state === "RELEASED", 20_000);
      expect(released.releaseReason).toContain("SESSION_ARCHIVED");
      expect(released.owner.sessionId).toBe("agent-a");
    } finally { await f.dispose(); }
  }, 90000);
});
