import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createQaHarness, validCardInput, userEntry, assistantEntry, toolEntry, markToolEntry,
} from "./helpers.ts";
import {
  QA_STAGED_METADATA_KEY, QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY,
  buildQaMarkPrompt, parseQaDocStrict, parseQaStagedDocStrict, projectQaReview,
} from "../../shared/qa-contract.ts";
import { GOAL_METADATA_KEY, goalVisible, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { parseGoalDoc } from "../../server/goal/engine.ts";
import { QaArchive } from "../../server/qa/archive.ts";
import { createQaMarkTools } from "../../server/qa/mark-tools.ts";
import { deriveUnifiedQaInbox } from "../../client/qa/qa-model.ts";

const AGENT = "a1";
const MARK_TOOL = "mark_qa_topic";
const NOW = 2_800_000_000_000;

type H = Awaited<ReturnType<typeof createQaHarness>>;

function appendTurnEntries(h: H, agentId: string, entries: any[]) {
  const prev = h.paseo.timelineEntries.get(agentId) ?? [];
  const base = prev.reduce((max, entry) => Math.max(max, entry.seqEnd ?? entry.seqStart), 0);
  const shifted = entries.map((entry, index) => ({
    ...entry, seqStart: base + index + 1, seqEnd: base + index + 1,
  }));
  h.paseo.setTimeline(agentId, [...prev, ...shifted]);
}

function qaOf(h: H, agentId = AGENT) {
  return parseQaDocStrict(h.paseo.metadataOf(agentId)[QA_TOPICS_METADATA_KEY], agentId);
}

function marksOf(h: H, agentId = AGENT) {
  return parseQaStagedDocStrict(h.paseo.metadataOf(agentId)[QA_STAGED_METADATA_KEY], agentId)?.marks ?? [];
}

function goalDoc(overrides: Partial<GoalDoc> = {}): GoalDoc {
  return { ...newGoalDoc(AGENT, "持续完成发布链路优化", NOW), ...overrides };
}

function setLive(agentId: string, patch: Record<string, unknown>) {
  const record = { waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 0 }, nextTurnPending: false, status: "idle", ...patch };
  return record;
}

async function stageAndFinishMarkedTurn(
  h: H,
  opts: {
    turnId: string;
    question: string;
    answer: string;
    mark: Record<string, unknown>;
    agentId?: string;
    configureAfterTurn?: () => void;
  },
) {
  const agentId = opts.agentId ?? AGENT;
  h.startTurn(agentId, opts.turnId);
  await h.turnBefore(agentId, opts.turnId);
  const staged = await h.callTool(MARK_TOOL, agentId, opts.mark);
  assert.equal(staged.isError, false, `mark_qa_topic 暂存不得在调用瞬间被门控拒绝: ${JSON.stringify(staged)}`);
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.state, "staged", "stageMark 只暂存，不提前判定终态");
  h.endTurn(agentId);
  opts.configureAfterTurn?.();
  appendTurnEntries(h, agentId, [
    userEntry(opts.turnId, 1, opts.question),
    markToolEntry(opts.turnId, 2, opts.mark, { callId: `call-mark-${opts.turnId}` }),
    assistantEntry(opts.turnId, 3, opts.answer),
  ]);
  await h.turnAfter(agentId, opts.turnId);
  return staged;
}

function assertAdmitted(h: H, turnId: string, agentId = AGENT) {
  const qa = qaOf(h, agentId);
  assert.ok(qa, `${turnId}: 满足前提时 mark_qa_topic 必须正常入栏`);
  assert.equal(qa!.topics["qa-1"]?.turnIds.includes(turnId), true, `${turnId}: 本轮原文归属 qa-1`);
  assert.equal(qa!.topics["qa-1"]?.unreadAssistant, true, `${turnId}: 正常点亮蓝未读`);
  assert.equal(qa!.review.unreadCount, 1, `${turnId}: review.unreadCount=1`);
  assert.equal(marksOf(h, agentId).length, 0, `${turnId}: 入栏后不残留 staged marks`);
  return qa!;
}

async function assertQuietlyIgnored(h: H, turnId: string, reason: string, agentId = AGENT) {
  const meta = h.paseo.metadataOf(agentId);
  assert.equal(qaOf(h, agentId), null, `${reason}: 不得写入 qa-1 或任何问答主题`);
  assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, `${reason}: 零 QA 面板 metadata 写入`);
  assert.equal(projectQaReview(meta[QA_TOPICS_METADATA_KEY], agentId, NOW), null, `${reason}: 零未读投影`);
  const inbox = deriveUnifiedQaInbox(meta, agentId, parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], agentId), NOW);
  assert.equal(inbox.active.length, 0, `${reason}: 问答胶囊/未读角标必须隐藏`);
  assert.equal(marksOf(h, agentId).length, 0, `${reason}: 本回合 staged.marks 必须彻底清空`);
  const archive = new QaArchive(h.archiveRoot);
  const accounted = await archive.isTurnAccounted(agentId, turnId);
  assert.equal(accounted.ignored, true, `${reason}: archive.markIgnored 必须落定`);
  assert.equal(accounted.committed, false, `${reason}: 绝不得标 committed`);
  const journal = await archive.loadJournal(agentId);
  assert.equal(journal?.pendingTurns.includes(turnId) ?? false, false, `${reason}: pendingTurnJournal 必须清理`);
}

function assertNoQaPatchWrites(h: H, reason: string) {
  const touched = new Set(h.paseo.calls.setMetadata.flatMap(call => Object.keys(call.patch)));
  assert.equal(touched.has(QA_TOPICS_METADATA_KEY), false, `${reason}: 从未写入 QA 公开面板文档`);
  assert.equal(touched.has(QA_STATE_METADATA_KEY), false, `${reason}: 从未写入 QA 私有状态`);
  assert.equal(touched.has("session-workbench-choices"), false, `${reason}: 不得触碰 choices`);
}

test("R235-01 cbbe2ccb 复现：单轮纯问答 + mark_qa_topic，无目标无等待 idle → 静默拦截不入栏、清空 staged、记 ignored、零未读", async () => {
  const h = await createQaHarness({ now: () => NOW });
  try {
    Object.assign(h.paseo.ensure(AGENT), setLive(AGENT, {
      status: "idle", activeTurn: null, waitingOn: 0, localWaitingOn: 0,
      backgroundWork: { count: 0 }, nextTurnPending: false,
    }));
    assert.equal(parseGoalDoc(h.paseo.metadataOf(AGENT), AGENT), null, "前提：无目标模式");
    const turnId = "t-cbbe2ccb";
    await stageAndFinishMarkedTurn(h, {
      turnId,
      question: "为什么这个 JSON 字段会变成字符串？",
      answer: "因为序列化时把数字转成了字符串，改回数字类型即可。",
      mark: { title: "单轮纯问答排查" },
    });
    assert.equal(qaOf(h), null, "纯问答答完即停禁止入问答面板：cbbe2ccb 旧代码会无条件误写 qa-1");
    await assertQuietlyIgnored(h, turnId, "cbbe2ccb 单轮纯问答");
    assertNoQaPatchWrites(h, "cbbe2ccb 单轮纯问答");
  } finally {
    await h.dispose();
  }
});

test("R235-01b 连续 10 轮纯问答标记均静默拦截：每轮清空 staged.marks 不占满 8 条上限、每轮 ignored、零 QA 面板", async () => {
  const h = await createQaHarness({ now: () => NOW });
  try {
    Object.assign(h.paseo.ensure(AGENT), setLive(AGENT, {
      status: "idle", activeTurn: null, waitingOn: 0, localWaitingOn: 0,
      backgroundWork: { count: 0 }, nextTurnPending: false,
    }));
    const archive = new QaArchive(h.archiveRoot);
    for (let i = 1; i <= 10; i += 1) {
      const turnId = `t-pure-${i}`;
      await stageAndFinishMarkedTurn(h, {
        turnId,
        question: `第 ${i} 个单轮纯问答问题`,
        answer: `第 ${i} 个直接回答，答完即停在聊天底部。`,
        mark: { title: `单轮纯问答 ${i}` },
      });
      assert.equal(qaOf(h), null, `第 ${i} 轮纯问答不得入栏`);
      assert.equal(marksOf(h).length, 0, `第 ${i} 轮后 staged.marks 必须为 0（不累积到 8 条上限）`);
      const accounted = await archive.isTurnAccounted(AGENT, turnId);
      assert.equal(accounted.ignored, true, `第 ${i} 轮必须记 ignored`);
      assert.equal(accounted.committed, false, `第 ${i} 轮不得 committed`);
      const journal = await archive.loadJournal(AGENT);
      assert.equal(journal?.pendingTurns.includes(turnId) ?? false, false, `第 ${i} 轮 journal 必须清理`);
    }
    assertNoQaPatchWrites(h, "连续 10 轮纯问答");
  } finally {
    await h.dispose();
  }
});

test("R235-02 生效且未暂停的目标模式：纯问答标记正常入栏", async () => {
  const h = await createQaHarness({ now: () => NOW });
  try {
    const active = goalDoc();
    h.paseo.metadataOf(AGENT)[GOAL_METADATA_KEY] = active;
    const parsed = parseGoalDoc(h.paseo.metadataOf(AGENT), AGENT);
    assert.equal(parsed?.active, true, "前提：目标 active=true");
    assert.equal(goalVisible(parsed), true, "前提：目标生效可见");
    assert.notEqual(parsed?.paused, true, "前提：目标未暂停");
    const turnId = "t-goal-active";
    await stageAndFinishMarkedTurn(h, {
      turnId, question: "目标模式下为什么需要保留回看？", answer: "后续自动续跑会刷新聊天底部。", mark: { title: "目标模式问答" },
    });
    assertAdmitted(h, turnId);
  } finally {
    await h.dispose();
  }
});

test("R235-03 目标模式已暂停且无子会话：拦截不入栏、清空 staged、记 ignored", async () => {
  const h = await createQaHarness({ now: () => NOW });
  try {
    Object.assign(h.paseo.ensure(AGENT), setLive(AGENT, {
      status: "idle", activeTurn: null, waitingOn: 0, localWaitingOn: 0,
      backgroundWork: { count: 0 }, nextTurnPending: false,
    }));
    h.paseo.metadataOf(AGENT)[GOAL_METADATA_KEY] = goalDoc({ paused: true });
    const parsed = parseGoalDoc(h.paseo.metadataOf(AGENT), AGENT);
    assert.equal(parsed?.paused, true, "前提：目标 paused=true");
    assert.equal(goalVisible(parsed), true, "前提：暂停目标仍是 active 文档");
    const turnId = "t-goal-paused";
    await stageAndFinishMarkedTurn(h, {
      turnId, question: "暂停状态下回答会被刷走吗？", answer: "不会，已暂停且无自动续跑。", mark: { title: "暂停目标问答" },
    });
    await assertQuietlyIgnored(h, turnId, "目标已暂停且无等待");
    assertNoQaPatchWrites(h, "目标已暂停");
  } finally {
    await h.dispose();
  }
});

test("R235-03b 已完成/已取消/已删除/已归档目标均不算生效目标模式：mark_qa_topic 不得入栏", async () => {
  const variants: Array<[string, GoalDoc[] | "delete"]> = [];
  for (const [name, patch] of [
    ["completed", { active: false, status: "completed" as const }],
    ["cancelled", { active: false, status: "cancelled" as const }],
    ["deleted", { active: false, status: "deleted" as const }],
    ["archived", { archivedAt: NOW }],
  ] as Array<[string, Partial<GoalDoc>]>) {
    variants.push([name, [goalDoc(patch)]]);
  }
  for (const [name, goal] of variants) {
    const h = await createQaHarness({ now: () => NOW });
    try {
      Object.assign(h.paseo.ensure(AGENT), setLive(AGENT, {
        status: "idle", activeTurn: null, waitingOn: 0, localWaitingOn: 0,
        backgroundWork: { count: 0 }, nextTurnPending: false,
      }));
      h.paseo.metadataOf(AGENT)[GOAL_METADATA_KEY] = goal[0];
      const parsed = parseGoalDoc(h.paseo.metadataOf(AGENT), AGENT);
      assert.equal(goalVisible(parsed), false, `${name}: 历史目标文档不是生效目标模式`);
      const turnId = `t-goal-${name}`;
      await stageAndFinishMarkedTurn(h, {
        turnId, question: `${name} 目标历史文档还在，算目标模式吗？`, answer: "不算，已非生效目标。", mark: { title: `${name} 历史目标` },
      });
      await assertQuietlyIgnored(h, turnId, `${name} 历史目标`);
    } finally {
      await h.dispose();
    }
  }
});

test("R235-04 同回合启动目标模式：stageMark 时无目标且 idle 不拒；turn.after 时目标已生效 → 正常入栏", async () => {
  const h = await createQaHarness({ now: () => NOW });
  try {
    Object.assign(h.paseo.ensure(AGENT), setLive(AGENT, {
      status: "idle", activeTurn: null, waitingOn: 0, localWaitingOn: 0,
      backgroundWork: { count: 0 }, nextTurnPending: false,
    }));
    const turnId = "t-goal-started-same-turn";
    await h.turnBefore(AGENT, turnId);
    const mark = { title: "同回合启动目标" };
    const staged = await h.callTool(MARK_TOOL, AGENT, mark);
    assert.equal(staged.isError, false, "stageMark 调用瞬间不得门控拒绝（同回合稍后才启动目标）");
    assert.equal(staged.ok, true, JSON.stringify(staged));
    assert.equal(parseGoalDoc(h.paseo.metadataOf(AGENT), AGENT), null, "暂存时无目标模式");
    const stagedDoc = parseQaStagedDocStrict(h.paseo.metadataOf(AGENT)[QA_STAGED_METADATA_KEY], AGENT);
    assert.equal(stagedDoc?.marks.length, 1, "暂存时保留标记等待 turn.after 判定");
    assert.equal(stagedDoc?.marks[0]?.turnId, turnId, "标记归属本回合");
    h.paseo.metadataOf(AGENT)[GOAL_METADATA_KEY] = goalDoc();
    appendTurnEntries(h, AGENT, [
      userEntry(turnId, 1, "先回答我再开始目标模式可以吗？"),
      markToolEntry(turnId, 2, mark, { callId: `call-mark-${turnId}` }),
      assistantEntry(turnId, 3, "可以，目标模式已开启，后续输出可能刷新聊天底部。"),
    ]);
    await h.turnAfter(AGENT, turnId);
    assertAdmitted(h, turnId);
  } finally {
    await h.dispose();
  }
});

test("R235-05 同回合关闭目标模式（complete 或删除）且无子会话：stageMark 时生效，turn.after 时失效 → 拦截不入栏", async () => {
  for (const variant of ["completed", "deleted"] as const) {
    const h = await createQaHarness({ now: () => NOW });
    try {
      Object.assign(h.paseo.ensure(AGENT), setLive(AGENT, {
        status: "idle", activeTurn: null, waitingOn: 0, localWaitingOn: 0,
        backgroundWork: { count: 0 }, nextTurnPending: false,
      }));
      h.paseo.metadataOf(AGENT)[GOAL_METADATA_KEY] = goalDoc();
      const turnId = `t-goal-closed-${variant}`;
      h.startTurn(AGENT, turnId);
      await h.turnBefore(AGENT, turnId);
      const mark = { title: `同回合关闭目标 ${variant}` };
      const staged = await h.callTool(MARK_TOOL, AGENT, mark);
      assert.equal(staged.ok, true, `${variant}: stageMark 时目标仍生效，应允许暂存`);
      assert.equal(goalVisible(parseGoalDoc(h.paseo.metadataOf(AGENT), AGENT)), true, `${variant}: 暂存时目标生效`);
      h.endTurn(AGENT);
      if (variant === "completed") {
        h.paseo.metadataOf(AGENT)[GOAL_METADATA_KEY] = goalDoc({ active: false, status: "completed" });
        assert.equal(goalVisible(parseGoalDoc(h.paseo.metadataOf(AGENT), AGENT)), false, "turn.after 时目标已完成");
      } else {
        delete h.paseo.metadataOf(AGENT)[GOAL_METADATA_KEY];
        assert.equal(parseGoalDoc(h.paseo.metadataOf(AGENT), AGENT), null, "turn.after 时目标已删除");
      }
      appendTurnEntries(h, AGENT, [
        userEntry(turnId, 1, "目标已经结束了，这段回答会被刷走吗？"),
        markToolEntry(turnId, 2, mark, { callId: `call-mark-${turnId}` }),
        assistantEntry(turnId, 3, "目标已经结束，且没有其他等待工作，答完即停。"),
      ]);
      await h.turnAfter(AGENT, turnId);
      await assertQuietlyIgnored(h, turnId, `同回合关闭目标(${variant})`);
    } finally {
      await h.dispose();
    }
  }
});

test("R235-06 waitingOn>0（跨机子会话，localWaitingOn=0）：正常入栏", async () => {
  const h = await createQaHarness({ now: () => NOW });
  try {
    Object.assign(h.paseo.ensure(AGENT), setLive(AGENT, {
      status: "idle", activeTurn: null, waitingOn: 2, localWaitingOn: 0,
      backgroundWork: { count: 0 }, nextTurnPending: false,
    }));
    assert.equal(parseGoalDoc(h.paseo.metadataOf(AGENT), AGENT), null, "前提：无目标模式");
    const turnId = "t-waiting-remote";
    await stageAndFinishMarkedTurn(h, {
      turnId, question: "跨机子会话还在跑，回答会被刷走吗？", answer: "会，子会话回调可能继续输出。", mark: { title: "等待跨机子会话" },
    });
    assertAdmitted(h, turnId);
  } finally {
    await h.dispose();
  }
});

test("R235-07 真实运行中后台任务（canonical waitingOn:1 + runningCount:1）：正常入栏", async () => {
  const h = await createQaHarness({ now: () => NOW });
  try {
    Object.assign(h.paseo.ensure(AGENT), setLive(AGENT, {
      // 真实 Paseo 0.23.1 canonical 快照：有在跑后台工作时 waitingOn 已包含 counted backgroundWork。
      status: "idle", activeTurn: null, waitingOn: 1, localWaitingOn: 0,
      backgroundWork: { count: 1, runningCount: 1, heartbeatCount: 0 }, nextTurnPending: false,
    }));
    const turnId = "t-background-work";
    await stageAndFinishMarkedTurn(h, {
      turnId, question: "后台任务仍在运行，回答会丢吗？", answer: "后台任务回调可能把回答顶走。", mark: { title: "后台任务问答" },
    });
    assertAdmitted(h, turnId);
  } finally {
    await h.dispose();
  }
});

test("R235-08 nextTurnPending=true 或 status=running：排队下一回合/运行态均正常入栏", async () => {
  for (const variant of ["nextTurnPending", "running"] as const) {
    const h = await createQaHarness({ now: () => NOW });
    try {
      Object.assign(h.paseo.ensure(AGENT), setLive(AGENT, {
        status: "idle", activeTurn: null, waitingOn: 0, localWaitingOn: 0,
        backgroundWork: { count: 0 }, nextTurnPending: false,
      }));
      const turnId = `t-${variant}`;
      await stageAndFinishMarkedTurn(h, {
        turnId,
        question: `${variant} 时回答是否会被后续输出刷走？`,
        answer: "下一回合或运行态会继续输出，需要保留回看。",
        mark: { title: `运行态 ${variant}` },
        configureAfterTurn: () => {
          const record = h.paseo.ensure(AGENT);
          if (variant === "nextTurnPending") record.nextTurnPending = true;
          else { record.nextTurnPending = false; record.status = "running"; }
        },
      });
      assertAdmitted(h, turnId);
    } finally {
      await h.dispose();
    }
  }
});

test("R235-09 并发竞态：预判 snapshot 满足前提，tx.run 内 fresh 变为无目标无等待 → 仍拦截并清空 staged.marks/journal，零写入", async () => {
  const h = await createQaHarness({ now: () => NOW });
  try {
    Object.assign(h.paseo.ensure(AGENT), setLive(AGENT, {
      status: "idle", activeTurn: null, waitingOn: 1, localWaitingOn: 0,
      backgroundWork: { count: 0 }, nextTurnPending: false,
    }));
    const turnId = "t-race-gate";
    h.startTurn(AGENT, turnId);
    await h.turnBefore(AGENT, turnId);
    const mark = { title: "竞态门控" };
    const staged = await h.callTool(MARK_TOOL, AGENT, mark);
    assert.equal(staged.ok, true, JSON.stringify(staged));
    h.endTurn(AGENT);
    appendTurnEntries(h, AGENT, [
      userEntry(turnId, 1, "预判时还有后台等待，事务内刚刚全部结束，回答会被刷走吗？"),
      markToolEntry(turnId, 2, mark, { callId: `call-mark-${turnId}` }),
      assistantEntry(turnId, 3, "全部工作已经结束，答完即停，不应入问答面板。"),
    ]);
    const originalRun = h.tx.run.bind(h.tx);
    let flipped = false;
    (h.tx as any).run = (agentId: string, work: (tx: any) => Promise<any>) => originalRun(agentId, async (tx: any) => {
      if (!flipped && agentId === AGENT) {
        Object.assign(h.paseo.ensure(AGENT), setLive(AGENT, {
          status: "idle", activeTurn: null, waitingOn: 0, localWaitingOn: 0,
          backgroundWork: { count: 0 }, nextTurnPending: false,
        }));
        flipped = true;
      }
      return work(tx);
    });
    await h.turnAfter(AGENT, turnId);
    assert.equal(flipped, true, "前提：tx.run 内 fresh 快照已翻转为门控 false");
    await assertQuietlyIgnored(h, turnId, "并发竞态 fresh 门控 false");
    assertNoQaPatchWrites(h, "并发竞态");
  } finally {
    await h.dispose();
  }
});

test("R235-10a 刚需通道不受门控影响：无目标且 waitingOn=0 时 request_user_choices 确认卡照常入栏", async () => {
  const h = await createQaHarness({ now: () => NOW });
  try {
    Object.assign(h.paseo.ensure(AGENT), setLive(AGENT, {
      status: "idle", activeTurn: null, waitingOn: 0, localWaitingOn: 0,
      backgroundWork: { count: 0 }, nextTurnPending: false,
    }));
    const turnId = "t-card-channel";
    const input = validCardInput({ title: "纯闲聊会话仍需确认卡" });
    h.startTurn(AGENT, turnId);
    const staged = await h.requestChoices(AGENT, input);
    assert.equal(staged.ok, true, JSON.stringify(staged));
    h.endTurn(AGENT);
    h.paseo.setTimeline(AGENT, [
      userEntry(turnId, 1, "请确认这个选择"),
      toolEntry(turnId, 2, input, { callId: "call-card-channel" }),
      assistantEntry(turnId, 3, "请确认卡片。"),
    ]);
    await h.turnAfter(AGENT, turnId);
    const qa = qaOf(h);
    assert.ok(qa, "确认卡通道不得被 mark_qa_topic 门控阻塞");
    assert.deepEqual(qa!.topics["qa-1"]?.awaiting?.cardIds, ["c-1"], "确认卡正常进入待确认");
    assert.equal(qa!.review.pendingCount, 1, "待确认计数=1");
    assert.equal(marksOf(h).length, 0);
  } finally {
    await h.dispose();
  }
});

test("R235-10b 刚需通道不受门控影响：无目标且 waitingOn=0 时专注页追问照常入栏并续写原话题", async () => {
  const h = await createQaHarness({ now: () => NOW });
  try {
    Object.assign(h.paseo.ensure(AGENT), setLive(AGENT, {
      status: "idle", activeTurn: null, waitingOn: 1, localWaitingOn: 0,
      backgroundWork: { count: 0 }, nextTurnPending: false,
    }));
    await stageAndFinishMarkedTurn(h, {
      turnId: "t-seed", question: "种子问题", answer: "种子回答", mark: { title: "专注页种子主题" },
    });
    assertAdmitted(h, "t-seed");
    Object.assign(h.paseo.ensure(AGENT), setLive(AGENT, {
      status: "idle", activeTurn: null, waitingOn: 0, localWaitingOn: 0,
      backgroundWork: { count: 0 }, nextTurnPending: false,
    }));
    assert.equal(parseGoalDoc(h.paseo.metadataOf(AGENT), AGENT), null, "前提：无目标模式");
    const followTurnId = "t-focus-followup";
    const followMessageId = "session-workbench:qa:follow:qa-1:r235focus";
    h.startTurn(AGENT, followTurnId);
    await h.turnBefore(AGENT, followTurnId);
    h.endTurn(AGENT);
    appendTurnEntries(h, AGENT, [
      userEntry(followTurnId, 1, "继续追问：为什么？", { messageId: followMessageId, clientMessageId: followMessageId }),
      assistantEntry(followTurnId, 2, "专注页追问回答，无需调用 mark_qa_topic。"),
    ]);
    await h.turnAfter(AGENT, followTurnId);
    const qa = qaOf(h);
    assert.ok(qa, "专注页追问通道不得被 mark_qa_topic 门控阻塞");
    assert.deepEqual(Object.keys(qa!.topics), ["qa-1"], "追问续写原话题不新建");
    assert.equal(qa!.topics["qa-1"]!.turnCount, 2, "qa-1 追加第二轮");
    assert.deepEqual(qa!.topics["qa-1"]!.turnIds, ["t-seed", followTurnId]);
    assert.equal(qa!.topics["qa-1"]!.unreadAssistant, true, "追问回答重新点亮未读");
    assert.equal(qa!.review.unreadCount, 1);
    assert.equal(marksOf(h).length, 0);
  } finally {
    await h.dispose();
  }
});

test("R235-11 提示词层恢复前提：buildQaMarkPrompt 与 mark_qa_topic 描述均要求目标模式/在跑等待子会话或后台任务前提，并明确纯问答答完即停严禁调用", () => {
  const prompt = buildQaMarkPrompt([MARK_TOOL]);
  assert.ok(prompt, "附着 mark_qa_topic 时必须注入问答入栏标记规范");
  const tool = createQaMarkTools(async () => ({ ok: true }))[0] as any;
  const description = String(tool?.description ?? "");
  assert.ok(description.length > 0, "mark_qa_topic 必须有工具描述");
  const requiredPremises = [
    "运行中的目标模式",
    "正在运行/等待的子会话或后台任务",
    "回答可能被后续消息刷走",
  ];
  const requiredBan = "纯问答答完即停在聊天底部时严禁调用 mark_qa_topic";
  for (const token of requiredPremises) {
    assert.ok(prompt!.includes(token), `buildQaMarkPrompt 缺前提「${token}」`);
    assert.ok(description.includes(token), `mark_qa_topic 工具描述缺前提「${token}」`);
  }
  assert.ok(prompt!.includes(requiredBan), `buildQaMarkPrompt 缺纯问答答完即停禁令「${requiredBan}」`);
  assert.ok(description.includes(requiredBan), `mark_qa_topic 工具描述缺纯问答答完即停禁令「${requiredBan}」`);
  assert.equal(buildQaMarkPrompt([]), undefined, "未附着 mark_qa_topic 时不注入规范");
});
