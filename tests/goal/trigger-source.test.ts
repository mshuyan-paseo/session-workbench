import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import type { GoalDoc } from "../../shared/goal/contracts.ts";
import { withPages } from "./helpers/timeline-pages.ts";

/**
 * 派单 63 返工 1 §A/§D：触发来源判定专项回归（20 连跑对象）。
 * 替身条目形状取自真实宿主时间线样本（_scratch/trigger-source-evidence.md）：
 *   - 真实用户消息：user_message，messageId=clientMessageId=客户端 UUID（logs-self-400.json）；
 *   - antigravity 回放用户消息：user_message，messageId=user_message_chunk:N（logs-agy.json）；
 *   - 其他会话消息/通知：tool_call，callId=paseo-agent-message:<id>，name=agent_message/agent_finished…
 *     （logs-self-400.json 实测，与 envelope.js:333-366 投影一致）；
 *   - 定时任务：tool_call，callId=paseo-system:<id>，name=heartbeat（envelope.js:315-323）；
 *   - 本插件续跑消息：user_message，messageId=session-workbench:goal-continue:<agentId>:r<rev>-c<seq>-<turnId sha256 前 8 位>:<nonce>
 *     （派单 73-A 定长 ref；前缀识别不变）
 *     （宿主源码链 session.js:8630-8754 → agent-prompt.js:281-282 → agent-manager.js:196-207,6273-6301）。
 */

const BASE = Date.parse("2026-01-01T00:00:00Z");

function createClock() {
  let current = BASE;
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
          if (timer.at <= target && (earliest === null || timer.at < earliest.at)) earliest = { id, ...timer };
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

interface FakeAgent {
  provider: string;
  model: string | null;
  status: string;
  metadata: Record<string, unknown>;
  labels?: Record<string, string>;
  background?: boolean;
}

type FakeItem = { type: string; text?: string; messageId?: string; clientMessageId?: string; callId?: string; name?: string };
type FakeEntry = { turnId: string | null; item: FakeItem };

function createFakePaseo() {
  const agents = new Map<string, FakeAgent>();
  const timelines = new Map<string, FakeEntry[]>();
  const sends: Array<{ agentId: string; text: string; messageId: string }> = [];
  const receipts = new Map<string, string>();
  const api: GoalPaseoApi = {
    agents: {
      ref(agentId: string) {
        return {
          async refresh() {
            const record = agents.get(agentId);
            if (!record) return null;
            return { agent: { ...record, metadata: { ...record.metadata } } };
          },
          async send(text: string, options?: { messageId?: string; activeTurnBehavior?: string }) {
            const id = options?.messageId;
            if (id !== undefined) {
              if (receipts.has(id) && receipts.get(id) !== text) throw new Error("agent_request_key_conflict");
              receipts.set(id, text);
            }
            sends.push({ agentId, text, messageId: id ?? "" });
          },
          async setMetadata(patch: Record<string, unknown>) {
            const record = agents.get(agentId);
            if (!record) throw new Error(`代理 ${agentId} 不存在`);
            for (const [key, value] of Object.entries(patch)) {
              if (value === null) delete record.metadata[key];
              else record.metadata[key] = value;
            }
          },
          timeline: withPages({ async refetch() { return { entries: timelines.get(agentId) ?? [] }; } }),
        };
      },
      async list() { return { entries: [], pageInfo: { hasMore: false } }; },
    },
  };
  return {
    api, agents, timelines, sends,
    seed(agentId: string, patch: Partial<FakeAgent> = {}) {
      agents.set(agentId, { provider: "claude", model: "m1", status: "idle", metadata: {}, ...patch });
    },
    goal(agentId: string): GoalDoc | null { return parseGoalDoc(agents.get(agentId)?.metadata, agentId); },
    setTimeline(agentId: string, entries: FakeEntry[]) { timelines.set(agentId, entries); },
  };
}

function setup() {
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
  const openRequest = (agentId: string, overrides: Record<string, unknown> = {}) => ({
    agentId, provider: "claude", cwd: "/w", workspaceId: "ws", reason: "resume", purpose: "interactive", title: null,
    background: false, labels: {}, metadata: { ...(fake.agents.get(agentId)?.metadata ?? {}) },
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
    appendSystemPrompt: [] as string[], tools: [] as any[], env: {}, mcpServers: {},
    ...overrides,
  }) as any;
  const startTool = () => {
    const result = engine.onOpenBefore(openRequest("a"));
    assert.ok(result, "根会话必须拿到注入结果");
    const tool = result!.tools.find((t: any) => t.name === "session_goal_start");
    assert.ok(tool, "必须注入 session_goal_start");
    return tool!;
  };
  const context = (agentId = "a") => ({
    agent: { id: agentId, parentAgentId: null, background: false },
    paseo: fake.api, notifications: {}, signal: new AbortController().signal,
  }) as any;
  return { ...fake, engine, clock, tx, openRequest, startTool, context };
}

// ---- 真实形状夹具 ----

const UUID = "1438a8aa-bf6f-4a76-a731-3d5d2ba858e1";
const realUser = (turnId = "t1", text = "把这个任务持续做到完成"): FakeEntry => ({
  turnId, item: { type: "user_message", text, messageId: UUID, clientMessageId: UUID },
});
const chunkUser = (turnId = "t1"): FakeEntry => ({
  turnId, item: { type: "user_message", text: "这个任务你持续跟到底", messageId: "user_message_chunk:97" },
});
const pluginContinuation = (turnId = "t1"): FakeEntry => {
  // 派单 73-A 定长 ref 形状（前缀识别据此，与原始 turnId 长度无关）。
  const ref = `r1-c1-${createHash("sha256").update(turnId).digest("hex").slice(0, 8)}`;
  return {
    turnId, item: {
      type: "user_message",
      text: "【目标模式续跑 1/30】会话目标仍然有效且尚未完成……",
      messageId: `session-workbench:goal-continue:a:${ref}:n1`,
      clientMessageId: `session-workbench:goal-continue:a:${ref}:n1`,
    },
  };
};
const agentMessage = (turnId = "t1"): FakeEntry => ({
  turnId, item: {
    type: "tool_call", callId: "paseo-agent-message:4586afe2-a18f-477c-9286-6760aa0f69ef",
    name: "agent_message", status: "completed",
    text: "主控发来的消息",
  } as FakeItem,
});
const notification = (turnId = "t1", name = "agent_finished"): FakeEntry => ({
  turnId, item: {
    type: "tool_call", callId: "paseo-agent-message:99999999-9999-4999-8999-999999999999",
    name, status: "completed", text: "子会话已完成",
  } as FakeItem,
});
const heartbeat = (turnId = "t1"): FakeEntry => ({
  turnId, item: { type: "tool_call", callId: "paseo-system:abcd1234", name: "heartbeat", status: "completed", text: "定时任务" } as FakeItem,
});
const assistant = (turnId = "t1"): FakeEntry => ({ turnId, item: { type: "assistant_message", text: "普通回复" } });
const ownToolCall = (turnId = "t1"): FakeEntry => ({ turnId, item: { type: "tool_call", callId: "call_56facca139dc4bf399d51904", name: "pwsh", status: "completed" } as FakeItem });

// ---- 纯函数判定（shared/goal/parse.ts latestInboundMessage） ----

test("触发判定：真实用户消息（UUID/回放 chunk 形状）→ user", async () => {
  const { latestInboundMessage } = await import("../../shared/goal/parse.ts");
  assert.deepEqual(latestInboundMessage([realUser()]), { kind: "user", messageId: UUID, clientMessageId: UUID });
  assert.deepEqual(latestInboundMessage([chunkUser()]), { kind: "user", messageId: "user_message_chunk:97", clientMessageId: null });
});

test("触发判定：本插件续跑/接力消息（session-workbench 前缀）→ plugin", async () => {
  const { latestInboundMessage } = await import("../../shared/goal/parse.ts");
  const verdict = latestInboundMessage([pluginContinuation()]);
  assert.equal(verdict?.kind, "plugin");
  // 仅 clientMessageId 带前缀同样识别。
  const onlyClient: FakeEntry = { turnId: "t1", item: { type: "user_message", text: "续跑", clientMessageId: "session-workbench:goal-relay:a:1:n1" } };
  assert.equal(latestInboundMessage([onlyClient])?.kind, "plugin");
});

test("触发判定：agent_message/通知/heartbeat/change-request → non-user", async () => {
  const { latestInboundMessage } = await import("../../shared/goal/parse.ts");
  for (const entry of [agentMessage(), notification(), notification("t1", "agent_errored"), notification("t1", "agent_needs_permission"), notification("t1", "agent_closed"), heartbeat()]) {
    assert.equal(latestInboundMessage([entry])?.kind, "non-user", entry.item.name);
  }
  const changeRequest: FakeEntry = { turnId: "t1", item: { type: "tool_call", callId: "paseo-change-request:xyz", name: "change_request_update", status: "completed" } as FakeItem };
  assert.equal(latestInboundMessage([changeRequest])?.kind, "non-user");
});

test("触发判定：跳过 assistant/reasoning/普通工具调用，取最新入站；空页 → null", async () => {
  const { latestInboundMessage } = await import("../../shared/goal/parse.ts");
  assert.equal(latestInboundMessage([]), null);
  assert.equal(latestInboundMessage([assistant(), ownToolCall(), { turnId: "t1", item: { type: "reasoning", text: "思考" } }]), null);
  const verdict = latestInboundMessage([realUser(), assistant(), ownToolCall()]);
  assert.equal(verdict?.kind, "user", "AI 自己的输出不是入站消息");
});

test("触发判定：混合回合取最新入站（通知在后 → non-user；用户在后 → user）", async () => {
  const { latestInboundMessage } = await import("../../shared/goal/parse.ts");
  assert.equal(latestInboundMessage([realUser(), assistant(), notification()])?.kind, "non-user");
  assert.equal(latestInboundMessage([pluginContinuation(), assistant(), realUser()])?.kind, "user");
  assert.equal(latestInboundMessage([realUser(), assistant(), pluginContinuation()])?.kind, "plugin");
});

// ---- 工具级判定 ----

test("start 拒绝：本插件续跑消息触发的回合 → 拒绝且不写数据", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", [pluginContinuation(), assistant()]);
  const result = await f.startTool().execute({ text: "目标", rationale: "理由" }, f.context()) as any;
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.ok, false);
  assert.equal(f.goal("a"), null, "自主续跑中绝不自启目标");
});

test("start 拒绝：其他会话通知消息触发的回合 → 拒绝且不写数据", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", [notification(), assistant()]);
  const result = await f.startTool().execute({ text: "目标", rationale: "理由" }, f.context()) as any;
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.ok, false);
  assert.equal(f.goal("a"), null);
  // agent_message 与定时任务同样拒绝。
  for (const entry of [agentMessage(), heartbeat()]) {
    const f2 = setup();
    f2.seed("a");
    f2.setTimeline("a", [entry, assistant()]);
    const rejected = await f2.startTool().execute({ text: "目标", rationale: "理由" }, f2.context()) as any;
    assert.equal(rejected.structuredContent.ok, false, entry.item.name);
    assert.equal(f2.goal("a"), null);
  }
});

test("start 拒绝：通知 steer 进用户回合（最新入站是通知）→ 拒绝", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", [realUser(), assistant(), notification()]);
  const result = await f.startTool().execute({ text: "目标", rationale: "理由" }, f.context()) as any;
  assert.equal(result.structuredContent.ok, false);
  assert.equal(f.goal("a"), null);
});

test("start 允许：续跑之后用户新消息 steer 进来（最新入站是真实用户）→ 成功", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", [pluginContinuation(), assistant(), realUser("t1", "对了，这个任务你要一直做到全部完成")]);
  const result = await f.startTool().execute({ text: "持续完成任务直到全部验证", rationale: "用户明确要求持续做到全部完成" }, f.context()) as any;
  assert.equal(result.structuredContent.ok, true);
  assert.equal(f.goal("a")!.origin, "ai");
  assert.equal(f.goal("a")!.triggerMessageId, UUID);
});

test("start 拒绝：整页无入站消息（纯 AI 输出回合）→ 拒绝且不写数据", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", [assistant(), ownToolCall()]);
  const result = await f.startTool().execute({ text: "目标", rationale: "理由" }, f.context()) as any;
  assert.equal(result.structuredContent.ok, false);
  assert.equal(f.goal("a"), null);
});
