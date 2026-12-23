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
  assert.equal(f.handlers.length, 8, "需求/目标(含内部 goal.wake)/批注共 8 个 RPC 与订阅");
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
