import { test } from "node:test";
import assert from "node:assert/strict";
import contribute from "../../index.server.ts";

/**
 * 统一入口生命周期回归（第 2 轮验收返工 #5）：
 * workspace.archive.before 的解除函数必须纳入统一 cleanup，
 * 否则插件重载/停止时该钩子泄漏（旧处理器继续引用已停止的存储实例）。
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
  const cleanup = contribute(f.server as any);
  assert.equal(typeof f.hooks.get("workspace.archive.before"), "function", "0.22.0 宿主注册归档前检查");
  assert.equal(typeof f.hooks.get("agent.open.before"), "function");
  assert.equal(typeof f.hooks.get("agent.turn.before"), "function");
  assert.equal(typeof f.hooks.get("agent.turn.after"), "function");
  assert.equal(typeof f.hooks.get("agent.archive.after"), "function");
  assert.equal(f.handlers.length, 7, "需求/目标/批注共 7 个 RPC 与订阅");
  await cleanup();
  for (const name of ["agent.open.before", "agent.turn.before", "agent.turn.after", "agent.archive.after", "workspace.archive.before"]) {
    assert.ok(f.removed.includes(name), `dispose 必须解除 ${name}`);
  }
  assert.equal(f.hooks.size, 0, "全部钩子解除，无泄漏");
});

test("统一入口：<0.22.0 宿主 workspace.archive.before 降级，cleanup 仍完整幂等", async () => {
  const f = createFakeServer({ rejectArchiveBefore: true });
  const cleanup = contribute(f.server as any);
  assert.equal(f.hooks.has("workspace.archive.before"), false);
  assert.equal(f.hooks.size, 4, "其余四个钩子照常注册");
  await cleanup();
  await cleanup(); // 幂等
  assert.equal(f.hooks.size, 0);
  for (const name of ["agent.open.before", "agent.turn.before", "agent.turn.after", "agent.archive.after"]) {
    assert.ok(f.removed.includes(name));
  }
});