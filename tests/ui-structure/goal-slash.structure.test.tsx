/**
 * G2 runtime structure scenarios — 派单 67：客户端 addSlashCommand("goal") 全权接管。
 * 用真实 contribute 入口 + 忠实宿主替身验证：注册契约（name/context/description/argumentHint）、
 * 空参开面板、clear/cancel→delete、resume→resume、文本→set(notify:true)、超 8000 拒绝、
 * L-5 底线 >=0.22.0 无 addSlashCommand 加载即失败（派单 100-C）、cleanup 正确解除。
 */
import { expect, test } from "vitest";
import contribute from "../../index.client";
import { goalControlRpc } from "../../shared/goal/contracts";

function slashClient(options: { withSlash?: boolean } = {}) {
  const registered: any[] = [];
  const removed: string[] = [];
  const rpcCalls: Array<{ name: string; input: any }> = [];
  const screens: Array<{ screenId: string; params: any }> = [];
  const client: any = {
    addAttachmentSource: () => () => {},
    addComposerPillItem: () => () => {},
    addScreen: () => () => {},
    addCommandCenterItem: () => () => {},
    addAction: () => () => {},
    addKeybinding: () => () => {},
    addTimelineRenderer: () => () => {},
    addTimelineTransformer: () => () => {},
    rpc: async (contract: any, input: any) => { rpcCalls.push({ name: contract.name, input }); return { goal: null }; },
    subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
    composers: () => [],
    openScreen: (input: any) => { screens.push(input); },
    paseo: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } },
  };
  if (options.withSlash !== false) {
    client.addSlashCommand = (def: any) => { registered.push(def); return () => { removed.push(def.name); }; };
  }
  return { client, registered, removed, rpcCalls, screens };
}

const submit = (def: any, args: string, f: ReturnType<typeof slashClient>, agentId = "agent-a") =>
  def.onSubmit({ args, context: "agent", agent: { id: agentId }, rpc: f.client.rpc, openScreen: f.client.openScreen });

test("slash 注册契约：name goal、context agent、description 与 argumentHint 按派单 67/74", () => {
  const f = slashClient();
  const cleanup = contribute(f.client);
  expect(f.registered.length).toBe(1);
  const def = f.registered[0];
  expect(def.name).toBe("goal");
  expect(def.context).toBe("agent");
  expect(def.description).toBe("设置、恢复或清除当前会话目标（由会话工作台统一接管）");
  expect(def.argumentHint).toBe("<目标内容> | pause | resume | clear（留空打开面板）");
  expect(typeof def.onSubmit).toBe("function");
  cleanup();
});

test("slash 空参打开设置面板（openScreen session-goal-edit + agentId）", async () => {
  const f = slashClient();
  const cleanup = contribute(f.client);
  await submit(f.registered[0], "   ", f);
  expect(f.screens).toEqual([{ screenId: "session-goal-edit", params: { agentId: "agent-a" } }]);
  expect(f.rpcCalls.length).toBe(0);
  cleanup();
});

test("slash clear/cancel 整词忽略大小写 → RPC delete；resume → RPC resume", async () => {
  const f = slashClient();
  const cleanup = contribute(f.client);
  const def = f.registered[0];
  for (const args of ["clear", "CANCEL", " Cancel "]) {
    await submit(def, args, f);
  }
  await submit(def, "resume", f);
  await submit(def, "RESUME", f);
  expect(f.rpcCalls.map(c => c.input.action)).toEqual(["delete", "delete", "delete", "resume", "resume"]);
  for (const call of f.rpcCalls) {
    expect(call.name).toBe(goalControlRpc.name);
    expect(call.input.agentId).toBe("agent-a");
  }
  expect(f.screens.length).toBe(0);
  cleanup();
});

test("slash 目标文本 → RPC set notify:true；超 8000 字拒绝且不截断不静默", async () => {
  const f = slashClient();
  const cleanup = contribute(f.client);
  const def = f.registered[0];
  await submit(def, " 完成季度报表 ", f);
  expect(f.rpcCalls.at(-1)!.input).toEqual({ agentId: "agent-a", action: "set", text: "完成季度报表", notify: true });
  const before = f.rpcCalls.length;
  await expect(submit(def, "目".repeat(8001), f)).rejects.toThrow(/8000/);
  expect(f.rpcCalls.length).toBe(before); // 超长拒绝绝不写入
  cleanup();
});

test("slash L-5 底线 >=0.22.0：无 addSlashCommand 的宿主加载即失败；cleanup 正确解除注册", () => {
  // L-5 契约变更依据（派单 100-C，SELF-CHECK 兼容三分法·旧宿主降级清理）：
  // addSlashCommand 自 0.22.0 在位、四机统一 0.22.1，底线 >=0.22.0 内必然可用；
  // 移除缺失守卫后，缺失即加载失败（fail-fast），不再静默降级。
  const legacy = slashClient({ withSlash: false });
  expect(() => contribute(legacy.client)).toThrow();

  const f = slashClient();
  const cleanup = contribute(f.client);
  expect(f.removed.length).toBe(0);
  cleanup();
  expect(f.removed).toContain("goal");
});

test("slash pause 整词忽略大小写 → RPC pause（派单 74）", async () => {
  const f = slashClient();
  const cleanup = contribute(f.client);
  const def = f.registered[0];
  for (const args of ["pause", "PAUSE", " Pause "]) {
    await submit(def, args, f);
  }
  expect(f.rpcCalls.map((c) => c.input.action)).toEqual(["pause", "pause", "pause"]);
  for (const call of f.rpcCalls) {
    expect(call.name).toBe(goalControlRpc.name);
    expect(call.input.agentId).toBe("agent-a");
  }
  expect(f.screens.length).toBe(0);
  cleanup();
});
