import { test } from "node:test";
import assert from "node:assert/strict";
import contribute from "../../index.server.ts";
import { createBareServicePaseo } from "./fake-service-paseo.ts";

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
  const settings: any[] = [];
  const server = {
    paseo: createBareServicePaseo(),
    addHook(name: string, fn: (...args: any[]) => any) {
      if (options.rejectArchiveBefore && name === "workspace.archive.before") {
        throw new Error(`Unknown lifecycle hook: ${name}`);
      }
      hooks.set(name, fn);
      return () => { removed.push(name); hooks.delete(name); };
    },
    handle(contract: { name: string }, _fn: (...args: any[]) => any) { handlers.push(contract.name); },
    registerSettings(definition: any) {
      settings.push(definition);
      return {
        read: async () => ({ status: "ready", revision: "test", values: definition.schema.parse({}) }),
        subscribe: () => () => {},
      };
    },
  };
  return { server, hooks, removed, handlers, warnings, settings };
}

test("统一入口：workspace.archive.before 注册且 dispose 时解除（重载泄漏回归）", async () => {
  const f = createFakeServer();
  const cleanup = contribute(f.server as any, {});
  assert.equal(typeof f.hooks.get("workspace.archive.before"), "function", "0.22.0 宿主注册归档前检查");
  assert.equal(typeof f.hooks.get("agent.open.before"), "function");
  assert.equal(typeof f.hooks.get("agent.turn.before"), "function");
  assert.equal(typeof f.hooks.get("agent.turn.after"), "function");
  assert.equal(typeof f.hooks.get("agent.archive.after"), "function");
  assert.equal(f.handlers.length, 16, "R225 退役 goal.wake 后原 14 个端点 + R251 整场相册清单/统一读图两个只读 RPC = 16");
  assert.equal(f.settings.length, 1, "R186/R193：仍经官方 registerSettings 保留同一宿主设置定义");
  assert.equal(f.settings[0].id, "session-workbench");
  // R193 契约更新依据：新增唯一默认关闭开关 keyboardBeacon（additive 默认值字段，旧存储 {} 安全解析为 false）；方案A无开关。
  // R265 契约更新依据：同一宿主设置 schema additive 新增 archifyProactiveMode 并默认 "proactive"（version 1 不变）；
  // R193 信标默认 false 与 R186 旧字段安全忽略语义保留，仅同步默认期望对象。
  assert.deepEqual(f.settings[0].schema.parse({}), { keyboardBeacon: false, archifyProactiveMode: "proactive" }, "R193/R265：默认设置产出关闭的信标开关与主动配图默认模式（方案A无开关）");
  assert.deepEqual(f.settings[0].schema.parse({ askWithoutCardGuard: false }), { keyboardBeacon: false, archifyProactiveMode: "proactive" }, "旧设置中的 askWithoutCardGuard 字段被安全忽略、升级不报错");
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
  assert.throws(() => contribute(f.server as any, {}), /Unknown lifecycle hook: workspace.archive.before/);
});

test("统一入口：R48 工具经真实 open.before 链提供给 Antigravity、DSH 与定时任务顶层会话（子会话/background 不附着）", async () => {
  const f = createFakeServer();
  const cleanup = contribute(f.server as any, {});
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
      assert.equal(tools.filter(tool => tool.name === "mark_qa_topic").length, 1, `${name} 应恰好获得一次 mark_qa_topic（R162）`);
      const prompts = (out?.appendSystemPrompt ?? []) as string[];
      // R112：需求提示词也硬性引用 request_user_choices（先发卡再标 waiting）；
      // 专属确认卡片指引仍必须恰好注入一次（以卡片规范抬头识别，而非仅凭工具名出现次数）。
      assert.equal(prompts.filter(prompt => prompt.includes("【确认卡片工具规范】")).length, 1, `${name} 应恰好注入一次卡片使用指引`);
      assert.ok(prompts.some(prompt => prompt.includes("【确认卡片工具规范】") && prompt.includes("request_user_choices")), `${name} 卡片指引必须点名工具`);
      assert.ok(prompts.some(prompt => prompt.includes("【需求清单工具规范】") && prompt.includes("request_user_choices")), `${name} 需求提示词必须要求先发卡再标 waiting`);
      assert.equal(prompts.filter(prompt => prompt.includes("【问答入栏标记规范】")).length, 1, `${name} 应恰好注入一次问答入栏标记规范`);
      assert.ok(prompts.some(prompt => prompt.includes("【问答入栏标记规范】") && prompt.includes("mark_qa_topic")), `${name} 问答入栏标记规范必须点名 mark_qa_topic`);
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
      assert.equal(tools.some(tool => tool.name === "mark_qa_topic"), false, `R162 不应向 ${JSON.stringify(over)} 附着问答标记工具`);
    }
    const disabledMark = await open({ request: request({ capabilities: { tools: true, appendSystemPrompt: true, disabledTools: ["mark_qa_topic"] } }) }, { paseo });
    assert.equal(((disabledMark?.tools ?? []) as Array<{ name: string }>).some(tool => tool.name === "mark_qa_topic"), false, "disabledTools 命中 mark_qa_topic 时不附着");
    assert.equal(((disabledMark?.appendSystemPrompt ?? []) as string[]).some(prompt => prompt.includes("【问答入栏标记规范】")), false, "标记工具被禁用时同步不注入标记规范");
  } finally {
    await cleanup();
  }
});
