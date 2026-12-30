import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import contribute from "../../index.server.ts";
import { scanTimeline } from "../../server/timeline-reader.ts";
import { probeChoiceTimelineDelivery } from "../../server/choices/delivery-probe.ts";
import { createChatMessageImageHandler } from "../../server/chat/image-strip.ts";
import { annotationSearchRpc } from "../../shared/attachment.ts";
import { chatMessageImageReadRpc, chatSessionImageReadRpc, chatSessionImagesListRpc } from "../../shared/chat-image-contract.ts";
import { choicesRpc } from "../../shared/choices.ts";
import { requirementLiveRpc, requirementRpc } from "../../shared/contracts.ts";
import * as goalContracts from "../../shared/goal/contracts.ts";
import { keyboardBeaconRpc } from "../../shared/keyboard-beacon.ts";
import { annotationsStateSubscription, mobileDiagnosticRpc, mobileStateRpc, webDiagnosticRpc } from "../../shared/mobile-rpc.ts";
import { qaAnswersRpc } from "../../shared/qa-answers.ts";
import { qaControlRpc, qaImageReadRpc } from "../../shared/qa-contract.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "secrets" || entry.name.startsWith(".")) continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(abs));
    else if (/\.(?:ts|tsx|mjs|js)$/.test(entry.name)) out.push(abs);
  }
  return out;
}

function productionServerFiles(): string[] {
  return [
    join(ROOT, "index.server.ts"),
    ...sourceFiles(join(ROOT, "server")),
    ...sourceFiles(join(ROOT, "shared")),
  ].filter(file => !relative(ROOT, file).replaceAll("\\", "/").startsWith("secrets/"));
}

function createServicePaseo() {
  const subscription = { ready: Promise.resolve(), subscribe: () => () => {}, release: async () => {} };
  return {
    async dispose() {},
    agents: {
      async list(options: { subscribe?: unknown } = {}) {
        return { entries: [], pageInfo: { hasMore: false, nextCursor: null }, ...(options.subscribe ? { subscription } : {}) };
      },
      ref(agentId: string) {
        return {
          id: agentId,
          async refresh() { return null; },
          async setMetadata() {},
          async send() {},
          queue: { async list() { return { items: [] }; }, async withdraw() { return { withdrawn: false }; } },
          timeline: {
            async *pages() { yield { entries: [], hasOlder: false, startCursor: null }; },
            subscribe() { const stop = (() => {}) as (() => void) & { ready: Promise<void> }; stop.ready = Promise.resolve(); return stop; },
          },
        };
      },
    },
    hosts: { async list() { return { self: { serverId: "self" }, hosts: [] }; } },
    providers: { async listUsage() { return {}; } },
  };
}

function createServer(paseo?: object) {
  const hooks = new Map<string, (...args: any[]) => any>();
  const registrations = new Map<string, { contract: any; handler: (...args: any[]) => any }>();
  const server: Record<string, unknown> = {
    ...(paseo ? { paseo } : {}),
    addHook(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); return () => { hooks.delete(name); }; },
    handle(contract: { name: string }, handler: (...args: any[]) => any) { registrations.set(contract.name, { contract, handler }); return () => { registrations.delete(contract.name); }; },
    registerSettings(definition: any) {
      return { read: async () => ({ status: "ready", revision: "test", values: definition.schema.parse({}) }), subscribe: () => () => {} };
    },
  };
  return { server, hooks, registrations };
}

test("R225 0.23.0 收敛：package/manifest/lock 对齐且不再声明运行时 @getpaseo/client", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const manifest = JSON.parse(readFileSync(join(ROOT, "paseo-plugin.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, "R225 版本一致性：package version 为稳定 semver");
  assert.equal(lock.version, pkg.version, "package-lock 顶层 version 与 package.json 一致");
  assert.equal(lock.packages?.[""]?.version, pkg.version, "package-lock 根包 version 与 package.json 一致");
  assert.ok(typeof manifest.description === "string" && manifest.description.startsWith(`v${pkg.version}`), "manifest.description 以 v${pkg.version} 开头");
  // R235-r2 D-B3：SDK/锁文件精确对齐真实宿主 0.23.1；manifest 宿主底线仍为 >=0.23.0。
  assert.equal(pkg.devDependencies?.["@getpaseo/plugin"], "0.23.1");
  assert.equal(pkg.dependencies?.["@getpaseo/client"], undefined, "运行时 @getpaseo/client 依赖已彻底移除");
  assert.equal(Object.hasOwn(pkg.dependencies ?? {}, "@getpaseo/client"), false);
  assert.equal(pkg.dependencies?.["@getpaseo/plugin"], undefined, "SDK 不应声明为宿主运行时安装依赖");
  assert.equal(manifest.requirements?.paseo, ">=0.23.0");
  assert.equal(lock.packages?.[""]?.devDependencies?.["@getpaseo/plugin"], "0.23.1");
  assert.equal(lock.packages?.[""]?.dependencies?.["@getpaseo/client"], undefined);
  assert.ok(existsSync(join(ROOT, "scripts/ui-structure/sdk-mock.ts")));
});

test("R225 SDK 根导出对齐：DirectoryFieldValueSchema 为可执行 schema 且行为与协议一致", async () => {
  const plugin = await import("@getpaseo/plugin") as Record<string, any>;
  assert.ok(plugin.DirectoryFieldValueSchema, "root entry must expose DirectoryFieldValueSchema");
  assert.equal(plugin.DirectoryFieldValueSchema.safeParse({ mode: "managed" }).success, true);
  assert.equal(plugin.DirectoryFieldValueSchema.safeParse({ mode: "custom", path: " /srv/work " }).success, true);
  assert.equal(plugin.DirectoryFieldValueSchema.safeParse({ mode: "custom", path: "   " }).success, false);
  assert.equal(plugin.DirectoryFieldValueSchema.safeParse({ mode: "other" }).success, false);
  const mock = readFileSync(join(ROOT, "scripts/ui-structure/sdk-mock.ts"), "utf8");
  assert.match(mock, /export const DirectoryFieldValueSchema = z\.discriminatedUnion\("mode", \[/);
  assert.match(mock, /z\.object\(\{ mode: z\.literal\("managed"\) \}\)/);
  assert.match(mock, /z\.object\(\{ mode: z\.literal\("custom"\), path: z\.string\(\)\.trim\(\)\.min\(1\) \}\)/);
});

test("R225 S-C1 阶段 C 退役：缺失 server.paseo 时 contribute 入口立即 fail-closed 且零注册", () => {
  const f = createServer();
  // autoWake:false 仅用于在旧代码上安全取得红基线（避免旧默认自举触碰真实本机 daemon）；
  // 新实现已无 autoWake/wakeLoop 选项。
  assert.throws(() => contribute(f.server as any, { log: () => {}, autoWake: false } as any), /server\.paseo/);
  assert.equal(f.hooks.size, 0, "不得先注册钩子再失败");
  assert.equal(f.registrations.size, 0, "不得注册任何 RPC/订阅");
  assert.equal(existsSync(join(ROOT, "server", "goal", "wake-bootstrap.ts")), false, "wake-bootstrap 必须已删除");
  const source = readFileSync(join(ROOT, "index.server.ts"), "utf8");
  assert.doesNotMatch(source, /wakeLoop|wakeAbort|createLocalGoalWake|goalWakeRpc|autoWake/);
  assert.doesNotMatch(source, /currentPaseo/);
  assert.doesNotMatch(source, /options\.paseo\s*\?\?|servicePaseo\s*\?\?/);
});

test("R225 S-C1 阶段 C 退役：goalWakeRpc 从契约导出移除，生产码不再引用 @getpaseo/client 或旧 legacy 结算回退", () => {
  assert.equal("goalWakeRpc" in (goalContracts as Record<string, unknown>), false, "goalWakeRpc 已退役");
  const wakeName = "session-workbench.goal.wake";
  const clientImport = /(?:from|import)\s*\(?\s*["']@getpaseo\/client(?:\/[^"']*)?["']/;
  const files = productionServerFiles();
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, clientImport, `${relative(ROOT, file)} 不得再依赖 @getpaseo/client`);
    assert.equal(text.includes(wakeName), false, `${relative(ROOT, file)} 不得再引用退役唤醒 RPC`);
    assert.equal(text.includes("awaitSettlementOnTimeout"), false, `${relative(ROOT, file)} 不得保留旧 legacy scoped settlement 分支`);
  }
  assert.equal(files.some(file => file.endsWith("wake-bootstrap.ts")), false);
});

test("R225 S-C3 显式权限：全部 14 个注册端点显式声明 daemon.manage，未放宽/未提高", () => {
  const contracts = [
    annotationSearchRpc,
    chatMessageImageReadRpc,
    chatSessionImagesListRpc,
    chatSessionImageReadRpc,
    choicesRpc,
    requirementRpc,
    requirementLiveRpc,
    goalContracts.goalControlRpc,
    keyboardBeaconRpc,
    mobileStateRpc,
    annotationsStateSubscription,
    mobileDiagnosticRpc,
    webDiagnosticRpc,
    qaAnswersRpc,
    qaControlRpc,
    qaImageReadRpc,
  ] as Array<{ name: string; permissions?: unknown }>;
  assert.equal(contracts.length, 16);
  assert.equal(new Set(contracts.map(contract => contract.name)).size, 16);
  for (const contract of contracts) {
    assert.deepEqual(contract.permissions, ["daemon.manage"], `${contract.name} 必须显式保持 daemon.manage 边界`);
  }
});

test("R225 0.23.0 单源注册：contribute 使用 server.paseo 只注册 14 个端点且绝不注册 goal.wake", async () => {
  const f = createServer(createServicePaseo());
  const cleanup = contribute(f.server as any, { log: () => {} });
  try {
    assert.equal(f.registrations.size, 16);
    assert.equal(f.registrations.has("session-workbench.goal.wake"), false);
    for (const { contract } of f.registrations.values()) {
      assert.deepEqual(contract.permissions, ["daemon.manage"], `${contract.name} 注册契约必须带显式权限`);
    }
    assert.equal(f.hooks.size, 5, "open.before / turn.before / turn.after / archive.after / workspace.archive.before");
  } finally {
    await cleanup();
  }
});

test("R225 0.23.0 pages() 路径：有界统一读取走 pages 且不再调用 refetch；仅有 refetch 的旧宿主不再回退", async () => {
  const calls = { pages: 0, refetch: 0 };
  const entry = { turnId: "t1", seqStart: 1, item: { type: "assistant_message", text: "ok" } };
  const modern = {
    pages: async function* (options: any) {
      calls.pages += 1;
      assert.equal(options.direction, "tail");
      assert.equal(options.limit, 200);
      assert.equal(options.wholeTurns, true);
      yield { payload: { entries: [entry], hasOlder: false, startCursor: null } };
    },
    refetch: async () => { calls.refetch += 1; throw new Error("refetch must not be used on 0.23.0"); },
  };
  const good = await scanTimeline<typeof entry>(modern as any, { timeoutMs: 1000, wholeTurns: true });
  assert.equal(good.complete, true);
  assert.equal(good.reason, undefined);
  assert.deepEqual(good.entries, [entry]);
  assert.equal(good.pages, 1);
  assert.equal(calls.pages, 1);
  assert.equal(calls.refetch, 0);

  let legacyRefetchCalls = 0;
  const legacyOnly = {
    refetch: async () => {
      legacyRefetchCalls += 1;
      return { entries: [entry], hasOlder: false, startCursor: null };
    },
  };
  const degraded = await scanTimeline<typeof entry>(legacyOnly as any, { timeoutMs: 1000 });
  assert.equal(degraded.complete, false);
  assert.equal(degraded.truncated, true);
  assert.equal(degraded.reason, "unavailable");
  assert.equal(degraded.entries.length, 0);
  assert.equal(legacyRefetchCalls, 0, "旧 refetch 回退已退役，绝不调用");
});

test("R225 0.23.0 pages() 守卫：确认卡送达探针与主聊附图条均拒绝仅有 refetch 的旧时间线且零回退调用", async () => {
  let choiceRefetchCalls = 0;
  const legacyTimeline = {
    refetch: async () => {
      choiceRefetchCalls += 1;
      return {
        entries: [{ turnId: "turn-1", seqStart: 1, item: { type: "user_message", messageId: "m1", clientMessageId: "m1", text: "x" } }],
        hasOlder: false,
        startCursor: null,
      };
    },
  };
  const paseo = {
    agents: {
      ref: (id: string) => ({
        id,
        timeline: legacyTimeline,
        queue: { list: async () => ({ items: [] }) },
        refresh: async () => ({ agent: { id, cwd: process.cwd(), metadata: {} } }),
      }),
    },
  };
  const choice = await probeChoiceTimelineDelivery(paseo, "a1", "m1");
  assert.equal(choice.status, "unknown");
  if (choice.status === "unknown") assert.equal(choice.reason, "unavailable");
  assert.equal(choiceRefetchCalls, 0, "送达探针不得回退 refetch");

  const handler = createChatMessageImageHandler({ getPaseo: () => paseo as any });
  const image = await handler({ agentId: "a1", messageId: "m1", index: 0 });
  assert.deepEqual(image, { ok: false, code: "NOT_FOUND" });
  assert.equal(choiceRefetchCalls, 0, "附图条权威原文读取不得回退 refetch");
});
