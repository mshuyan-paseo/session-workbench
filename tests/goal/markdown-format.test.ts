import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine, type GoalPaseoApi } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { buildGoalModePrompt, buildGoalStartHint, SESSION_GOAL_CANCEL_TOOL, SESSION_GOAL_COMPLETE_TOOL, SESSION_GOAL_START_TOOL, SESSION_GOAL_UPDATE_TOOL } from "../../shared/goal/prompt.ts";
import { newGoalDoc } from "../../shared/goal/contracts.ts";
import { withPages } from "./helpers/timeline-pages.ts";

/**
 * 派单 106-A（R36）：极简 Markdown 排版规范唯一权威常量统一接入回归。
 * 四个接入点——buildGoalStartHint()、buildGoalModePrompt() 规则 6 更新指引、
 * session_goal_start 与 session_goal_update 工具描述——必须携带同一规范文本，
 * 且全部零裸 /goal（派单 67 契约）。工具经真实 GoalEngine.onOpenBefore 注入链路取得，
 * 不直接 new 工具定义，保证断言的是真实注入产物。
 */

const BARE_GOAL = /\/goal\b/i;
const FORMAT_TOKENS = ["极简 Markdown", "###", "- ", "**加粗**", "空行", "宽表格", "代码块", "内部哈希"];
const RULE_MARKER = "目标正文使用极简 Markdown 排版：";

function createClock() {
  let current = Date.parse("2026-01-01T00:00:00Z");
  let nextId = 1;
  const timers = new Map<number, { callback: () => void; at: number }>();
  return {
    now: () => current,
    setTimer: (callback: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { callback, at: current + Math.max(0, ms) });
      return id;
    },
    clearTimer: (id: number) => timers.delete(id),
    advance: (ms: number) => {
      const target = current + ms;
      for (;;) {
        let earliest: { id: number; callback: () => void; at: number } | null = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (earliest === null || timer.at < earliest.at)) earliest = { id, callback: timer.callback, at: timer.at };
        }
        if (!earliest) break;
        current = earliest.at;
        timers.delete(earliest.id);
        earliest.callback();
      }
      current = target;
    },
    pending: () => timers.size,
  };
}

function createFakePaseo() {
  const agents = new Map<string, { provider: string; model: string | null; status: string; metadata: Record<string, unknown> }>();
  const api: GoalPaseoApi = {
    agents: {
      ref(agentId: string) {
        return {
          async refresh() {
            const record = agents.get(agentId);
            if (!record) return null;
            return { agent: { ...record, metadata: { ...record.metadata } } };
          },
          async send() {},
          async setMetadata(patch: Record<string, unknown>) {
            const record = agents.get(agentId);
            if (!record) throw new Error(`代理 ${agentId} 不存在`);
            for (const [key, value] of Object.entries(patch)) {
              if (value === null) delete record.metadata[key];
              else record.metadata[key] = value;
            }
          },
          timeline: withPages({ async refetch() { return { entries: [] }; } }),
        };
      },
      async list() { return { entries: [], pageInfo: { hasMore: false } }; },
    },
  };
  return {
    api,
    seed(agentId: string) {
      agents.set(agentId, { provider: "claude", model: "m1", status: "idle", metadata: {} });
    },
  };
}

function injectedTools() {
  const fake = createFakePaseo();
  const clock = createClock();
  const tx = new MetadataTransactionManager(fake.api.agents);
  let nonceSeq = 0;
  const engine = new GoalEngine({
    tx, paseo: fake.api, clock,
    nonce: () => `n${++nonceSeq}`,
    log: () => {},
    continuationDelayMs: 1500,
  });
  fake.seed("a");
  const openRequest = {
    agentId: "a", provider: "claude", cwd: "/w", workspaceId: "ws", reason: "resume", purpose: "interactive", title: null,
    background: false, labels: {}, metadata: {},
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
    appendSystemPrompt: [] as string[], tools: [] as any[], env: {}, mcpServers: {},
  } as any;
  const result = engine.onOpenBefore(openRequest)!;
  assert.ok(result, "交互式根会话必须注入目标工具");
  return result.tools as Array<{ name: string; description: string }>;
}

test("派单106-A：session_goal_start / session_goal_update 工具描述接入极简 Markdown 排版规范（零裸 /goal）", () => {
  const tools = injectedTools();
  const start = tools.find(tool => tool.name === SESSION_GOAL_START_TOOL)!;
  const update = tools.find(tool => tool.name === SESSION_GOAL_UPDATE_TOOL)!;
  assert.ok(start, "必须注入 session_goal_start");
  assert.ok(update, "必须注入 session_goal_update");
  for (const tool of [start, update]) {
    for (const token of FORMAT_TOKENS) {
      assert.ok(tool.description.includes(token), `${tool.name} 描述缺排版规范要素：${token}`);
    }
    assert.ok(!BARE_GOAL.test(tool.description), `${tool.name} 描述零裸 /goal`);
  }
  // 全部 4 个目标工具描述零裸 /goal（派单 67 契约横扫）。
  for (const tool of tools) {
    assert.ok(!BARE_GOAL.test(tool.description), `${tool.name} 描述零裸 /goal`);
  }
});

test("派单106-A：四处接入点共用同一权威排版规范文本（唯一常量统一接入，禁止各写一份）", () => {
  const hint = buildGoalStartHint();
  const ruleLine = hint.split("\n").find(line => line.includes(RULE_MARKER));
  assert.ok(ruleLine, "buildGoalStartHint 必须携带以「目标正文使用极简 Markdown 排版：」开头的唯一规范行");
  const rule = ruleLine!.trim();
  // 权威规则 6 更新指引。
  const doc = newGoalDoc("a", "完成统一工作台的全部实测验证", 1);
  const mode = buildGoalModePrompt(doc, [SESSION_GOAL_START_TOOL, SESSION_GOAL_UPDATE_TOOL, SESSION_GOAL_COMPLETE_TOOL, SESSION_GOAL_CANCEL_TOOL]);
  const rule6 = mode.split("\n").find(line => line.startsWith("6."));
  assert.ok(rule6, "权威规则必须含规则 6 更新指引");
  assert.ok(rule6!.includes(rule), "规则 6 必须逐字携带同一排版规范");
  // 两个工具描述。
  const tools = injectedTools();
  for (const name of [SESSION_GOAL_START_TOOL, SESSION_GOAL_UPDATE_TOOL]) {
    const tool = tools.find(candidate => candidate.name === name)!;
    assert.ok(tool.description.includes(rule), `${name} 描述必须逐字携带同一排版规范`);
  }
  assert.ok(!BARE_GOAL.test(rule), "排版规范自身零裸 /goal");
});
