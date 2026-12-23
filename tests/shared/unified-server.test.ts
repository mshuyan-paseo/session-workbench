import { test } from "node:test";
import assert from "node:assert/strict";
import contribute from "../../index.server.ts";

/**
 * 统一入口生命周期回归（第 2 轮验收返工 #5）：
 * workspace.archive.before 的解除函数必须纳入统一 cleanup，
 * 否则插件重载/停止时该钩子泄漏（旧处理器继续引用已停止的存储实例）。
 * 派单 100-C L-5：底线抬升 >=0.22.0 后移除 <0.22.0 降级分支——
 * 宿主拒绝该钩子时加载即失败（fail-fast），绝不静默降级。
 */

function createFakeServer(options: { rejectArchiveBefore?: boolean } = {}) {
  const hooks = new Map<string, (...args: any[]) => any>();
  const removed: string[] = [];
  const handlers: string[] = [];
  const warnings: string[] = [];
  const server = {
    addHook(name: string, fn: (...args: any[]) => any) {
      if (options.rejectArchiveBefore && name === "workspace.archive.before") {
        throw new Error(`Unknown lifecycle hook: ${name}`);
      }
      hooks.set(name, fn);
      return () => { removed.push(name); hooks.delete(name); };
    },
    handle(contract: { name: string }, _fn: (...args: any[]) => any) { handlers.push(contract.name); },
  };
  return { server, hooks, removed, handlers, warnings };
}

test("统一入口：workspace.archive.before 注册且 dispose 时解除（重载泄漏回归）", async () => {
  const f = createFakeServer();
  const cleanup = contribute(f.server as any, { autoWake: false });
  assert.equal(typeof f.hooks.get("workspace.archive.before"), "function", "0.22.0 宿主注册归档前检查");
  assert.equal(typeof f.hooks.get("agent.open.before"), "function");
  assert.equal(typeof f.hooks.get("agent.turn.before"), "function");
  assert.equal(typeof f.hooks.get("agent.turn.after"), "function");
  assert.equal(typeof f.hooks.get("agent.archive.after"), "function");
  assert.equal(f.handlers.length, 9, "需求/目标(含内部 goal.wake)/批注/R48 多选卡片共 9 个 RPC 与订阅");
  await cleanup();
  for (const name of ["agent.open.before", "agent.turn.before", "agent.turn.after", "agent.archive.after", "workspace.archive.before"]) {
    assert.ok(f.removed.includes(name), `dispose 必须解除 ${name}`);
  }
  assert.equal(f.hooks.size, 0, "全部钩子解除，无泄漏");
});

test("统一入口：L-5 底线 >=0.22.0——宿主拒绝 workspace.archive.before 时加载即失败（绝不静默降级）", async () => {
  // L-5 契约变更依据（派单 100-C，SELF-CHECK 兼容三分法·旧宿主降级清理）：
  // 四机已统一 0.22.1，manifest 底线 >=0.22.0 内 workspace.archive.before 必然在位；
  // 不支持的宿主由 manifest 底线拒装，代码不再吞错降级。
  const f = createFakeServer({ rejectArchiveBefore: true });
  assert.throws(() => contribute(f.server as any, { autoWake: false }), /Unknown lifecycle hook: workspace.archive.before/);
});

test("统一入口：R48 工具经真实 open.before 链提供给 Antigravity、DSH 与定时任务顶层会话（子会话/background 不附着）", async () => {
  const f = createFakeServer();
  const cleanup = contribute(f.server as any, { autoWake: false });
  const release = async () => {};
  const paseo = {
    agents: {
      async list() {
        return {
          entries: [],
          pageInfo: { hasMore: false },
          subscription: { subscribe: () => () => {}, release },
        };
      },
      ref() {
        return { refresh: async () => null, setMetadata: async () => {}, send: async () => {} };
      },
    },
  };
  const open = f.hooks.get("agent.open.before")!;
  const request = (over: Record<string, unknown> = {}) => ({
    agentId: "agent-a",
    provider: "antigravity",
    purpose: "interactive",
    background: false,
    reason: "create",
    labels: {},
    metadata: {},
    appendSystemPrompt: [],
    tools: [],
    capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
    ...over,
  });
  try {
    for (const [name, over] of [
      ["Antigravity", { provider: "antigravity" }],
      ["DSH", { provider: "dsh-managed" }],
      ["定时任务顶层会话", { provider: "antigravity", labels: { "paseo.schedule-id": "sch-daily", "paseo.schedule-run": "run-1" } }],
    ] as Array<[string, Record<string, unknown>]>) {
      const out = await open({ request: request(over) }, { paseo });
      const tools = (out?.tools ?? []) as Array<{ name: string }>;
      assert.equal(tools.filter(tool => tool.name === "request_user_choices").length, 1, `${name} 应恰好获得一次 request_user_choices`);
      assert.equal(tools.filter(tool => tool.name === "request_user_confirmation").length, 1, `${name} 应恰好获得一次 request_user_confirmation`);
      const prompts = (out?.appendSystemPrompt ?? []) as string[];
      assert.equal(prompts.filter(prompt => prompt.includes("request_user_choices")).length, 1, `${name} 应恰好注入一次合并确认指引（不重复）`);
      assert.equal(prompts.filter(prompt => prompt.includes("request_user_confirmation")).length, 1, `${name} 合并确认指引应包含 request_user_confirmation`);
      assert.ok(tools.some(tool => tool.name === "requirement_list"), `${name} 仍保留需求工具`);
    }
    for (const over of [
      { labels: { "paseo.parent-agent-id": "parent-1" } },
      { background: true },
      { purpose: "history" },
    ]) {
      const out = await open({ request: request(over) }, { paseo });
      const tools = (out?.tools ?? []) as Array<{ name: string }>;
      assert.equal(tools.some(tool => tool.name === "request_user_choices"), false, `不应向 ${JSON.stringify(over)} 附着卡片工具`);
      assert.equal(tools.some(tool => tool.name === "request_user_confirmation"), false, `不应向 ${JSON.stringify(over)} 附着文字确认工具`);
    }
  } finally {
    await cleanup();
  }
});
