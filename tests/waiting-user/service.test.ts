import { test } from "node:test";
import assert from "node:assert/strict";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { createChoiceHandlers } from "../../server/choices/index.ts";
import { createWaitingUserHandlers } from "../../server/waiting-user/index.ts";
import { CHOICES_METADATA_KEY, CHOICES_TOOL } from "../../shared/choices.ts";
import { WAITING_USER_CONFIRM_TOOL, WAITING_USER_METADATA_KEY, type WaitingUserDoc } from "../../shared/waiting-user.ts";
import { validInput } from "../choices/helpers.ts";

interface FakeTimelineEntry {
  turnId?: string | null;
  seqStart?: number;
  timestamp?: string;
  item: Record<string, unknown>;
}

function createHarness(initialNow = Date.parse("2026-12-23T08:00:00.000Z")) {
  let now = initialNow;
  const agents = new Map<string, { metadata: Record<string, unknown>; pendingPermissions: unknown[]; archivedAt: string | null }>();
  const timelines = new Map<string, FakeTimelineEntry[]>();
  const sendCalls: Array<{ agentId: string; text: string; messageId?: string }> = [];
  let failTimelineReads = 0;
  let sendFailure: string | null = null;
  const ensure = (id: string) => {
    let rec = agents.get(id);
    if (!rec) { rec = { metadata: {}, pendingPermissions: [], archivedAt: null }; agents.set(id, rec); }
    return rec;
  };
  const paseo = {
    agents: {
      ref(agentId: string) {
        return {
          id: agentId,
          async refresh() {
            const rec = ensure(agentId);
            return {
              agent: {
                id: agentId,
                metadata: { ...rec.metadata },
                pendingPermissions: [...rec.pendingPermissions],
                archivedAt: rec.archivedAt,
              },
              project: null,
            };
          },
          async setMetadata(patch: Record<string, unknown>) {
            const rec = ensure(agentId);
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete rec.metadata[k];
              else rec.metadata[k] = v;
            }
          },
          async send(text: string, opts?: { messageId?: string; activeTurnBehavior?: string }) {
            sendCalls.push({ agentId, text, messageId: opts?.messageId });
            if (sendFailure) { const m = sendFailure; sendFailure = null; throw new Error(m); }
          },
          timeline: {
            async refetch(_opts: { direction: string; limit: number; wholeTurns: true }) {
              if (failTimelineReads > 0) {
                failTimelineReads -= 1;
                throw new Error("timeline temporarily unavailable");
              }
              return { entries: [...(timelines.get(agentId) ?? [])] };
            },
          },
        };
      },
    },
  };

  const tx = new MetadataTransactionManager(paseo.agents as any);
  const clock = { now: () => now };
  const waitingUser = createWaitingUserHandlers({ tx, clock });
  const choices = createChoiceHandlers({ tx, clock, waitingUser });

  const openRoot = async () => {
    const req = {
      agentId: "a1",
      workspaceId: "w1",
      provider: "antigravity",
      cwd: "/tmp",
      reason: "create",
      purpose: "interactive",
      title: null,
      background: false,
      labels: {},
      metadata: {},
      capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
      appendSystemPrompt: [] as string[],
      tools: [] as any[],
      env: {},
      mcpServers: {},
    };
    const r1 = await choices.openBefore({ request: req as any });
    const req2 = (r1 ?? req) as any;
    const r2 = await waitingUser.openBefore({ request: req2 });
    return (r2 ?? req2) as { tools: Array<{ name: string; execute: (input: any, ctx: any) => Promise<any> }>; appendSystemPrompt: string[] };
  };

  const toolCtx = (agentId: string) => ({ agent: { id: agentId }, paseo, notifications: {}, signal: new AbortController().signal });
  const readWaiting = (agentId: string) => (ensure(agentId).metadata[WAITING_USER_METADATA_KEY] ?? null) as WaitingUserDoc | null;
  const setTimeline = (agentId: string, entries: FakeTimelineEntry[]) => { timelines.set(agentId, entries); };

  return {
    paseo, tx, waitingUser, choices, sendCalls, ensure, readWaiting, setTimeline, openRoot, toolCtx,
    advance(ms: number) { now += ms; },
    now: () => now,
    failNextTimelineRead(times = 1) { failTimelineReads = times; },
    failNextSend(msg: string) { sendFailure = msg; },
    async dispose() { await choices.dispose(); await waitingUser.dispose(); await tx.dispose(); },
  };
}

test("R50 必测 1: 用户回复但 turn.before 读到空时间线 → 回合结束后（completed/failed/canceled）清除", async () => {
  for (const outcome of [{ kind: "completed" }, { kind: "failed", error: { message: "err" } }, { kind: "canceled", reason: "stop" }] as const) {
    const h = createHarness();
    const opened = await h.openRoot();
    const confirmTool = opened.tools.find(t => t.name === WAITING_USER_CONFIRM_TOOL)!;
    const res = await confirmTool.execute({ action: "wait", summary: "请文字确认部署窗口" }, h.toolCtx("a1"));
    assert.equal(res.structuredContent.ok, true);
    assert.equal(h.readWaiting("a1")!.items.length, 1);

    // turn.before 时时间线尚空 -> 保留等待
    h.advance(5_000);
    h.setTimeline("a1", []);
    await h.waitingUser.turnBefore({ agent: { id: "a1", metadata: h.ensure("a1").metadata } as any, turnId: "t1" }, { paseo: h.paseo as any, signal: new AbortController().signal });
    assert.equal(h.readWaiting("a1")!.items.length, 1, `${outcome.kind}: turn.before 空时间线不得误清`);

    // turn.after 时时间线出现真实用户消息 -> 清除
    const msgIso = new Date(h.now()).toISOString();
    h.setTimeline("a1", [{ turnId: "t1", seqStart: 1, timestamp: msgIso, item: { type: "user_message", messageId: "u-reply-1", text: "今晚十点发" } }]);
    await h.waitingUser.turnAfter({ agent: { id: "a1", metadata: h.ensure("a1").metadata } as any, turnId: "t1", outcome: outcome as any }, { paseo: h.paseo as any, signal: new AbortController().signal });
    assert.equal(h.readWaiting("a1")!.items.length, 0, `${outcome.kind}: turn.after 应清除等待`);
    await h.dispose();
  }
});

test("R50 必测 2: 运行中插入用户消息 → 该回合结束后清除（即使无新 turn.before）", async () => {
  const h = createHarness();
  const opened = await h.openRoot();
  const choiceTool = opened.tools.find(t => t.name === CHOICES_TOOL)!;
  const input = validInput();
  const tStart = h.now();
  // 本回合开始：用户先发 M1
  const m1Iso = new Date(tStart).toISOString();
  h.advance(1_000);
  // 回合中模型建卡 C1
  const created = await choiceTool.execute(input, h.toolCtx("a1"));
  assert.equal(created.structuredContent.ok, true);
  assert.equal(h.readWaiting("a1")!.items.length, 1);

  // 运行中用户插入 M2（不触发新 turn.before）
  h.advance(2_000);
  const m2Iso = new Date(h.now()).toISOString();
  h.setTimeline("a1", [
    { turnId: "t-steer", seqStart: 10, timestamp: m1Iso, item: { type: "user_message", messageId: "u-m1", text: "整理今日条目" } },
    { turnId: "t-steer", seqStart: 11, timestamp: new Date(tStart + 1_000).toISOString(), item: { type: "tool_call", callId: "c1", name: `paseo.${CHOICES_TOOL}`, mcp: { server: "paseo", tool: CHOICES_TOOL }, detail: { input } } },
    { turnId: "t-steer", seqStart: 12, timestamp: m2Iso, item: { type: "user_message", messageId: "u-m2", text: "算了全发不用选" } },
  ]);

  await h.waitingUser.turnAfter({ agent: { id: "a1", metadata: h.ensure("a1").metadata } as any, turnId: "t-steer", outcome: { kind: "completed" } }, { paseo: h.paseo as any, signal: new AbortController().signal });
  assert.equal(h.readWaiting("a1")!.items.length, 0, "运行中插话 M2 晚于卡片，回合结束后必须清除");
  await h.dispose();
});

test("R50 必测 3: 同一回合先收到用户消息、后新建卡片 → 卡片等待保留", async () => {
  const h = createHarness();
  const opened = await h.openRoot();
  const choiceTool = opened.tools.find(t => t.name === CHOICES_TOOL)!;
  const input = validInput();
  const m1Iso = new Date(h.now()).toISOString();
  h.setTimeline("a1", [
    { turnId: "t2", seqStart: 20, timestamp: m1Iso, item: { type: "user_message", messageId: "u-trigger", text: "帮我列选项" } },
  ]);
  await h.waitingUser.turnBefore({ agent: { id: "a1", metadata: h.ensure("a1").metadata } as any, turnId: "t2" }, { paseo: h.paseo as any, signal: new AbortController().signal });

  h.advance(500);
  const created = await choiceTool.execute(input, h.toolCtx("a1"));
  assert.equal(created.structuredContent.ok, true);
  assert.equal(h.readWaiting("a1")!.items.length, 1);

  h.setTimeline("a1", [
    { turnId: "t2", seqStart: 20, timestamp: m1Iso, item: { type: "user_message", messageId: "u-trigger", text: "帮我列选项" } },
    { turnId: "t2", seqStart: 21, timestamp: new Date(h.now()).toISOString(), item: { type: "tool_call", callId: "c2", name: `paseo.${CHOICES_TOOL}`, mcp: { server: "paseo", tool: CHOICES_TOOL }, detail: { input } } },
  ]);
  await h.waitingUser.turnAfter({ agent: { id: "a1", metadata: h.ensure("a1").metadata } as any, turnId: "t2", outcome: { kind: "completed" } }, { paseo: h.paseo as any, signal: new AbortController().signal });
  assert.equal(h.readWaiting("a1")!.items.length, 1, "同回合新建卡片晚于触发消息，结束后必须保留等待");
  await h.dispose();
});

test("R50 必测 4: 子会话通知/跨会话消息/定时任务/变更请求/续跑消息/卡片提交消息均不误清", async () => {
  const h = createHarness();
  const opened = await h.openRoot();
  const confirmTool = opened.tools.find(t => t.name === WAITING_USER_CONFIRM_TOOL)!;
  await confirmTool.execute({ action: "wait", summary: "等用户确认方案" }, h.toolCtx("a1"));
  h.advance(5_000);
  const ts = new Date(h.now()).toISOString();
  h.setTimeline("a1", [
    { turnId: "t-nonuser", seqStart: 1, timestamp: ts, item: { type: "tool_call", callId: "paseo-agent-message:sub1", name: "agent_finished" } },
    { turnId: "t-nonuser", seqStart: 2, timestamp: ts, item: { type: "tool_call", callId: "paseo-agent-message:peer1", name: "agent_message" } },
    { turnId: "t-nonuser", seqStart: 3, timestamp: ts, item: { type: "tool_call", callId: "paseo-system:sch1", name: "heartbeat" } },
    { turnId: "t-nonuser", seqStart: 4, timestamp: ts, item: { type: "tool_call", callId: "paseo-change-request:cr1", name: "change_request_update" } },
    { turnId: "t-nonuser", seqStart: 5, timestamp: ts, item: { type: "user_message", messageId: "session-workbench:goal-continue:a1:r1-c1:1234", text: "续跑" } },
    { turnId: "t-nonuser", seqStart: 6, timestamp: ts, item: { type: "user_message", clientMessageId: "session-workbench:choices:a1:c-1", text: "<session-workbench-choices submitted>" } },
  ]);
  await h.waitingUser.turnBefore({ agent: { id: "a1", metadata: h.ensure("a1").metadata } as any, turnId: "t-nonuser" }, { paseo: h.paseo as any, signal: new AbortController().signal });
  await h.waitingUser.turnAfter({ agent: { id: "a1", metadata: h.ensure("a1").metadata } as any, turnId: "t-nonuser", outcome: { kind: "completed" } }, { paseo: h.paseo as any, signal: new AbortController().signal });
  assert.equal(h.readWaiting("a1")!.items.length, 1, "全部非真实用户入站消息绝不得误清等待");
  await h.dispose();
});

test("R50 必测 5: 两张卡片提交一张另一张保留；发送失败保留、重试成功后清除", async () => {
  const h = createHarness();
  const opened = await h.openRoot();
  const choiceTool = opened.tools.find(t => t.name === CHOICES_TOOL)!;
  const c1 = await choiceTool.execute(validInput({ title: "卡片一" }), h.toolCtx("a1"));
  const c2 = await choiceTool.execute(validInput({ title: "卡片二" }), h.toolCtx("a1"));
  assert.equal(h.readWaiting("a1")!.items.length, 2);

  // 提交卡片一但发送失败 -> 仍保留 2 项
  h.failNextSend("网络波动");
  const failed = await h.choices.control({ agentId: "a1", action: "submit", cardId: c1.structuredContent.cardId, actionId: "send_selected", selectedIds: ["opt-a"] }, { paseo: h.paseo as any } as any);
  assert.equal(failed.card!.state, "send_failed");
  assert.equal(h.readWaiting("a1")!.items.length, 2, "发送失败时应保留卡片等待");

  // 重试发送卡片一成功 -> 仅移除卡片一，卡片二仍保留
  const retried = await h.choices.control({ agentId: "a1", action: "submit", cardId: c1.structuredContent.cardId, actionId: "send_selected", selectedIds: ["opt-a"] }, { paseo: h.paseo as any } as any);
  assert.equal(retried.card!.state, "submitted");
  assert.deepEqual(h.readWaiting("a1")!.items.map(i => i.cardId), [c2.structuredContent.cardId]);

  // 卡片一提交消息落入时间线也不得误清卡片二
  h.advance(1_000);
  h.setTimeline("a1", [
    { turnId: "t-c1", seqStart: 1, timestamp: new Date(h.now()).toISOString(), item: { type: "user_message", messageId: `session-workbench:choices:a1:${c1.structuredContent.cardId}`, text: "<session-workbench-choices submitted>" } },
  ]);
  await h.waitingUser.turnAfter({ agent: { id: "a1", metadata: h.ensure("a1").metadata } as any, turnId: "t-c1", outcome: { kind: "completed" } }, { paseo: h.paseo as any, signal: new AbortController().signal });
  assert.deepEqual(h.readWaiting("a1")!.items.map(i => i.cardId), [c2.structuredContent.cardId]);

  // 提交卡片二成功 -> 全部清空
  await h.choices.control({ agentId: "a1", action: "submit", cardId: c2.structuredContent.cardId, actionId: "send_selected", selectedIds: ["opt-b"] }, { paseo: h.paseo as any } as any);
  assert.equal(h.readWaiting("a1")!.items.length, 0);
  await h.dispose();
});

test("R50 修订 #3/#4: clear 默认只撤 text_confirm、撤卡须给 cardId；原生 pendingPermissions 防重不写盘", async () => {
  const h = createHarness();
  const opened = await h.openRoot();
  const choiceTool = opened.tools.find(t => t.name === CHOICES_TOOL)!;
  const confirmTool = opened.tools.find(t => t.name === WAITING_USER_CONFIRM_TOOL)!;

  // 已有原生待确认（如 Claude AskUserQuestion）时，wait 跳过不写盘
  h.ensure("a1").pendingPermissions = [{ id: "perm-q1", kind: "question" }];
  const skipped = await confirmTool.execute({ action: "wait", summary: "重复提问" }, h.toolCtx("a1"));
  assert.equal(skipped.structuredContent.ok, true);
  assert.equal(skipped.structuredContent.skipped, "native_permission_active");
  assert.equal(h.readWaiting("a1"), null);

  // 清掉原生 pendingPermissions 后正常登记 text_confirm + 1 张卡片
  h.ensure("a1").pendingPermissions = [];
  const card = await choiceTool.execute(validInput({ title: "卡片A" }), h.toolCtx("a1"));
  await confirmTool.execute({ action: "wait", summary: "文字确认B" }, h.toolCtx("a1"));
  assert.equal(h.readWaiting("a1")!.items.length, 2);

  // clear 不给 cardId：只撤 text_confirm，不动卡片A
  await confirmTool.execute({ action: "clear", reason: "不再需要文字确认" }, h.toolCtx("a1"));
  assert.deepEqual(h.readWaiting("a1")!.items.map(i => i.id), [`card:${card.structuredContent.cardId}`]);

  // clear 指定 cardId：精确撤卡片A
  await confirmTool.execute({ action: "clear", cardId: card.structuredContent.cardId }, h.toolCtx("a1"));
  assert.equal(h.readWaiting("a1")!.items.length, 0);
  await h.dispose();
});

test("R50 必测 6: 读取时间线失败保留等待并在下一次钩子补判（零轮询）；归档清除；损坏数据不抛错；与需求/目标并发写互不覆盖", async () => {
  const h = createHarness();
  const opened = await h.openRoot();
  const confirmTool = opened.tools.find(t => t.name === WAITING_USER_CONFIRM_TOOL)!;
  await confirmTool.execute({ action: "wait", summary: "等待确认" }, h.toolCtx("a1"));

  // 1) 读时间线失败 -> 保留等待不抛错
  h.advance(3_000);
  const replyIso = new Date(h.now()).toISOString();
  h.failNextTimelineRead(1);
  await h.waitingUser.turnAfter({ agent: { id: "a1", metadata: h.ensure("a1").metadata } as any, turnId: "t-fail", outcome: { kind: "completed" } }, { paseo: h.paseo as any, signal: new AbortController().signal });
  assert.equal(h.readWaiting("a1")!.items.length, 1, "读取失败时保留等待");

  // 下一次钩子到达（即便是另一回合 t-next）自动放宽补判，清除之前的漏判等待
  h.setTimeline("a1", [
    { turnId: "t-fail", seqStart: 1, timestamp: replyIso, item: { type: "user_message", messageId: "u-missed", text: "确认继续" } },
    { turnId: "t-next", seqStart: 2, timestamp: new Date(h.now() + 1_000).toISOString(), item: { type: "tool_call", callId: "paseo-system:hb", name: "heartbeat" } },
  ]);
  await h.waitingUser.turnBefore({ agent: { id: "a1", metadata: h.ensure("a1").metadata } as any, turnId: "t-next" }, { paseo: h.paseo as any, signal: new AbortController().signal });
  assert.equal(h.readWaiting("a1")!.items.length, 0, "下一次钩子补判应清除先前漏判等待");

  // 2) 归档清除
  await confirmTool.execute({ action: "wait", summary: "归档前等待" }, h.toolCtx("a1"));
  assert.equal(h.readWaiting("a1")!.items.length, 1);
  await h.waitingUser.archiveAfter({ agent: { id: "a1", metadata: h.ensure("a1").metadata } as any, archivedAt: new Date(h.now()).toISOString() }, { paseo: h.paseo as any, signal: new AbortController().signal });
  assert.equal(h.readWaiting("a1")!.items.length, 0);
  assert.ok(h.readWaiting("a1")!.archivedAt !== null);

  // 3) 损坏数据不抛错
  h.ensure("a-bad").metadata[WAITING_USER_METADATA_KEY] = { broken: true };
  await assert.doesNotReject(() => h.waitingUser.turnAfter({ agent: { id: "a-bad", metadata: h.ensure("a-bad").metadata } as any, turnId: "t1", outcome: { kind: "completed" } }, { paseo: h.paseo as any, signal: new AbortController().signal }));
  await assert.doesNotReject(() => h.waitingUser.archiveAfter({ agent: { id: "a-bad", metadata: h.ensure("a-bad").metadata } as any, archivedAt: new Date(h.now()).toISOString() }, { paseo: h.paseo as any, signal: new AbortController().signal }));

  // 4) 与需求清单、目标并发写共享 tx 不互相覆盖
  h.ensure("a-conc").metadata["session-workbench-requirements"] = { items: [{ id: "R1" }] };
  h.ensure("a-conc").metadata["session-workbench-goal"] = { active: true, text: "目标A" };
  const choiceTool = opened.tools.find(t => t.name === CHOICES_TOOL)!;
  await Promise.all([
    choiceTool.execute(validInput({ title: "并发卡" }), h.toolCtx("a-conc")),
    confirmTool.execute({ action: "wait", summary: "并发确认" }, h.toolCtx("a-conc")),
    h.tx.run("a-conc", async tx => {
      await tx.write({ "session-workbench-goal": { active: true, text: "目标A-更新" } });
    }),
    h.tx.run("a-conc", async tx => {
      await tx.write({ "session-workbench-requirements": { items: [{ id: "R1" }, { id: "R2" }] } });
    }),
  ]);
  assert.ok(h.ensure("a-conc").metadata[CHOICES_METADATA_KEY]);
  assert.equal(h.readWaiting("a-conc")!.items.length, 2);
  assert.deepEqual(h.ensure("a-conc").metadata["session-workbench-goal"], { active: true, text: "目标A-更新" });
  assert.deepEqual(h.ensure("a-conc").metadata["session-workbench-requirements"], { items: [{ id: "R1" }, { id: "R2" }] });
  await h.dispose();
});
