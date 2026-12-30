import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness, userEntry, assistantEntry, markToolEntry } from "./helpers.ts";
import {
  QA_STAGED_METADATA_KEY, QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY,
  parseQaDocStrict, parseQaStagedDocStrict,
} from "../../shared/qa-contract.ts";
import { GOAL_METADATA_KEY, newGoalDoc } from "../../shared/goal/contracts.ts";
import { QaArchive } from "../../server/qa/archive.ts";
import { shouldAdmitQaMark } from "../../server/qa/v3.ts";

const AGENT = "a1";
const NOW = 2_900_000_000_000;
const MARK_TOOL = "mark_qa_topic";

type H = Awaited<ReturnType<typeof createQaHarness>>;

function appendTurnEntries(h: H, turnId: string) {
  const prev = h.paseo.timelineEntries.get(AGENT) ?? [];
  const base = prev.reduce((max, entry) => Math.max(max, entry.seqEnd ?? entry.seqStart), 0);
  const entries = [
    userEntry(turnId, 1, "单轮纯问答：解释一下这个报错原因。"),
    markToolEntry(turnId, 2, { title: "R235 r2 门控" }, { callId: `call-mark-${turnId}` }),
    assistantEntry(turnId, 3, "这是直接回答，答完即停在聊天底部。"),
  ].map((entry, index) => ({ ...entry, seqStart: base + index + 1, seqEnd: base + index + 1 }));
  h.paseo.setTimeline(AGENT, [...prev, ...entries]);
}

async function stageMarkedTurn(h: H, turnId: string) {
  h.startTurn(AGENT, turnId);
  await h.turnBefore(AGENT, turnId);
  const marked = await h.callTool(MARK_TOOL, AGENT, { title: "R235 r2 门控" });
  assert.equal(marked.ok, true, JSON.stringify(marked));
  h.endTurn(AGENT);
  appendTurnEntries(h, turnId);
}

function qaOf(h: H) {
  return parseQaDocStrict(h.paseo.metadataOf(AGENT)[QA_TOPICS_METADATA_KEY], AGENT);
}

function marksLeft(h: H) {
  return parseQaStagedDocStrict(h.paseo.metadataOf(AGENT)[QA_STAGED_METADATA_KEY], AGENT)?.marks.length ?? 0;
}

async function assertAdmitted(h: H, turnId: string) {
  const qa = qaOf(h);
  assert.ok(qa, `${turnId}: 满足任一实时前提时必须正常入栏`);
  assert.equal(qa!.topics["qa-1"]?.turnIds.includes(turnId), true);
  assert.equal(qa!.topics["qa-1"]?.unreadAssistant, true);
  assert.equal(qa!.review.unreadCount, 1);
  assert.equal(marksLeft(h), 0, "入栏后 staged.marks 清空");
  assert.equal(parseQaStagedDocStrict(h.paseo.metadataOf(AGENT)[QA_STAGED_METADATA_KEY], AGENT)?.drafts.length ?? 0, 0);
}

async function assertIgnored(h: H, turnId: string, reason: string) {
  const meta = h.paseo.metadataOf(AGENT);
  assert.equal(qaOf(h), null, `${reason}: 不得写入 qa-1`);
  assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, `${reason}: 零 QA 面板写入`);
  assert.equal(marksLeft(h), 0, `${reason}: staged.marks 必须清零`);
  const archive = new QaArchive(h.archiveRoot);
  const accounted = await archive.isTurnAccounted(AGENT, turnId);
  assert.equal(accounted.ignored, true, `${reason}: 必须记 ignored`);
  assert.equal(accounted.committed, false, `${reason}: 不得 committed`);
  const journal = await archive.loadJournal(AGENT);
  assert.equal(journal?.pendingTurns.includes(turnId) ?? false, false, `${reason}: pending journal 必须清理`);
}

function assertNoQaPanelWrites(h: H, reason: string) {
  const touched = new Set(h.paseo.calls.setMetadata.flatMap(call => Object.keys(call.patch)));
  assert.equal(touched.has(QA_TOPICS_METADATA_KEY), false, `${reason}: 从未写入公开 QA 文档`);
  assert.equal(touched.has(QA_STATE_METADATA_KEY), false, `${reason}: 从未写入私有 QA 状态`);
  assert.equal(touched.has("session-workbench-choices"), false, `${reason}: 不得触碰 choices`);
}

function resetPureIdle(h: H) {
  const record = h.paseo.ensure(AGENT);
  record.status = "idle";
  record.activeTurn = null;
  record.waitingOn = 0;
  record.localWaitingOn = 0;
  record.backgroundWork = { count: 0, runningCount: 0, heartbeatCount: 0 };
  record.nextTurnPending = false;
  delete record.metadata[GOAL_METADATA_KEY];
}

test("R235-r2 D-C1 旧快照 false → tx.run 内 fresh true：running 翻转必须进入事务复核并入栏", async () => {
  const h = await createQaHarness({ now: () => NOW });
  try {
    resetPureIdle(h);
    const turnId = "t-flip-running";
    await stageMarkedTurn(h, turnId);
    const originalRun = h.tx.run.bind(h.tx);
    let flipped = 0;
    (h.tx as any).run = (agentId: string, work: (tx: any) => Promise<any>) => originalRun(agentId, async (tx: any) => {
      if (flipped === 0 && agentId === AGENT) {
        h.paseo.ensure(AGENT).status = "running";
        flipped += 1;
      }
      return work(tx);
    });
    await h.turnAfter(AGENT, turnId);
    assert.equal(flipped, 1, "事务内 fresh 复核已发生");
    await assertAdmitted(h, turnId);
  } finally {
    await h.dispose();
  }
});

test("R235-r2 D-C1 旧快照 false → tx.run 内 fresh true：nextTurnPending / waitingOn / 目标模式翻转均入栏", async () => {
  for (const variant of ["nextTurnPending", "waitingOn", "goal"] as const) {
    const h = await createQaHarness({ now: () => NOW });
    try {
      resetPureIdle(h);
      const turnId = `t-flip-${variant}`;
      await stageMarkedTurn(h, turnId);
      const originalRun = h.tx.run.bind(h.tx);
      let flipped = 0;
      (h.tx as any).run = (agentId: string, work: (tx: any) => Promise<any>) => originalRun(agentId, async (tx: any) => {
        if (flipped === 0 && agentId === AGENT) {
          if (variant === "nextTurnPending") h.paseo.ensure(AGENT).nextTurnPending = true;
          else if (variant === "waitingOn") h.paseo.ensure(AGENT).waitingOn = 1;
          else h.paseo.metadataOf(AGENT)[GOAL_METADATA_KEY] = newGoalDoc(AGENT, "事务内激活目标", NOW);
          flipped += 1;
        }
        return work(tx);
      });
      await h.turnAfter(AGENT, turnId);
      assert.equal(flipped, 1, `${variant}: 事务内 fresh 复核已发生`);
      await assertAdmitted(h, turnId);
    } finally {
      await h.dispose();
    }
  }
});

test("R235-r2 D-C1 反向 true → false 保护不回归：waitingOn 1→0 时 fresh 拒绝且 staged.marks 零泄漏、journal 清零", async () => {
  const h = await createQaHarness({ now: () => NOW });
  try {
    resetPureIdle(h);
    h.paseo.ensure(AGENT).waitingOn = 1;
    const turnId = "t-flip-true-false";
    await stageMarkedTurn(h, turnId);
    const originalRun = h.tx.run.bind(h.tx);
    let flipped = 0;
    (h.tx as any).run = (agentId: string, work: (tx: any) => Promise<any>) => originalRun(agentId, async (tx: any) => {
      if (flipped === 0 && agentId === AGENT) {
        const record = h.paseo.ensure(AGENT);
        record.waitingOn = 0;
        record.localWaitingOn = 0;
        record.backgroundWork = { count: 0, runningCount: 0, heartbeatCount: 0 };
        record.nextTurnPending = false;
        record.status = "idle";
        flipped += 1;
      }
      return work(tx);
    });
    await h.turnAfter(AGENT, turnId);
    assert.equal(flipped, 1, "事务内 fresh 已翻转为 false");
    await assertIgnored(h, turnId, "true→false 竞态");
    assertNoQaPanelWrites(h, "true→false 竞态");
  } finally {
    await h.dispose();
  }
});

test("R235-r2 D-C2 shouldAdmitQaMark canonical countedBackgroundWork：heartbeat-only 不冒充实跑，waitingOn 缺省才回退 runningCount", () => {
  const snap = (agent: Record<string, unknown>) => ({ agent, metadata: {} }) as any;
  const heartbeatOnly = { count: 1, runningCount: 0, heartbeatCount: 1 };
  assert.equal(shouldAdmitQaMark(snap({ status: "idle", waitingOn: 0, backgroundWork: heartbeatOnly, nextTurnPending: false }), AGENT), false,
    "waitingOn:0 权威为 0，runningCount:0/heartbeatCount:1 的仅计划任务不得放行");
  assert.equal(shouldAdmitQaMark(snap({ status: "idle", backgroundWork: heartbeatOnly, nextTurnPending: false }), AGENT), false,
    "waitingOn 缺省回退也只看 runningCount，heartbeat-only 不得放行");
  assert.equal(shouldAdmitQaMark(snap({ status: "idle", backgroundWork: { count: 1, runningCount: 1, heartbeatCount: 0 } }), AGENT), true,
    "waitingOn 缺省且真实后台工作 runningCount:1 仍放行");
  assert.equal(shouldAdmitQaMark(snap({ status: "idle", backgroundWork: { count: 1 } }), AGENT), true,
    "旧宿主无 runningCount 时回退 count:1 仍放行");
  assert.equal(shouldAdmitQaMark(snap({ status: "idle", waitingOn: 1, backgroundWork: { count: 1, runningCount: 1 } }), AGENT), true,
    "canonical waitingOn>0 已含 counted backgroundWork，放行");
  assert.equal(shouldAdmitQaMark(snap({ status: "idle", waitingOn: 0, backgroundWork: { count: 0, runningCount: 0, heartbeatCount: 0 } }), AGENT), false);
});

test("R235-r2 D-C2 真实 0.23.1 heartbeat-only 快照（waitingOn:0 + runningCount:0 + heartbeatCount:1）纯问答：ignored 零写入零未读", async () => {
  const h = await createQaHarness({ now: () => NOW });
  try {
    resetPureIdle(h);
    Object.assign(h.paseo.ensure(AGENT), {
      status: "idle", activeTurn: null, waitingOn: 0, localWaitingOn: 0,
      backgroundWork: { count: 1, runningCount: 0, heartbeatCount: 1 }, nextTurnPending: false,
    });
    const turnId = "t-heartbeat-only";
    await stageMarkedTurn(h, turnId);
    await h.turnAfter(AGENT, turnId);
    await assertIgnored(h, turnId, "heartbeat-only 纯问答");
    assertNoQaPanelWrites(h, "heartbeat-only 纯问答");
  } finally {
    await h.dispose();
  }
});

test("R235-r2 D-C2 真实运行中后台工作（runningCount:1）仍正常入栏；waitingOn 缺省回退与显式 waitingOn>0 均覆盖", async () => {
  for (const variant of ["fallback-runningCount", "fallback-legacy-count", "canonical-waitingOn"] as const) {
    const h = await createQaHarness({ now: () => NOW });
    try {
      resetPureIdle(h);
      const record = h.paseo.ensure(AGENT);
      if (variant === "fallback-runningCount") {
        record.waitingOn = undefined;
        record.backgroundWork = { count: 1, runningCount: 1, heartbeatCount: 2 };
      } else if (variant === "fallback-legacy-count") {
        record.waitingOn = undefined;
        record.backgroundWork = { count: 1 };
      } else {
        record.waitingOn = 1;
        record.localWaitingOn = 0;
        record.backgroundWork = { count: 1, runningCount: 1, heartbeatCount: 0 };
      }
      const turnId = `t-${variant}`;
      await stageMarkedTurn(h, turnId);
      await h.turnAfter(AGENT, turnId);
      await assertAdmitted(h, turnId);
    } finally {
      await h.dispose();
    }
  }
});

test("R235-r3 S-R2-02 completed timeline 含 mark_qa_topic、首读 staged 缺失而 staged mark 仅在 fresh 出现：仍进 tx.run 唯一 fresh 复核并入栏", async () => {
  const h = await createQaHarness({ now: () => NOW });
  try {
    resetPureIdle(h);
    // 生效实时前提：等待中的子会话/后台工作，确保唯一门控在 fresh 上为 true。
    h.paseo.ensure(AGENT).waitingOn = 1;
    const turnId = "t-fresh-only-staged-mark";
    await stageMarkedTurn(h, turnId);
    const meta = h.paseo.metadataOf(AGENT);
    const savedStaged = structuredClone(meta[QA_STAGED_METADATA_KEY]);
    const savedMarks = parseQaStagedDocStrict(savedStaged, AGENT)?.marks ?? [];
    assert.equal(savedMarks.length, 1, "夹具应已正常暂存一枚 mark");
    // 首读 snapshot 看不到任何 staged mark；该 mark 仅在事务内 fresh refresh 之前并发落盘。
    delete meta[QA_STAGED_METADATA_KEY];
    assert.equal(parseQaStagedDocStrict(h.paseo.metadataOf(AGENT)[QA_STAGED_METADATA_KEY], AGENT), null);
    const originalRun = h.tx.run.bind(h.tx);
    let injected = 0;
    (h.tx as any).run = (agentId: string, work: (tx: any) => Promise<any>) => originalRun(agentId, async (tx: any) => {
      if (injected === 0 && agentId === AGENT) {
        h.paseo.metadataOf(AGENT)[QA_STAGED_METADATA_KEY] = structuredClone(savedStaged);
        injected += 1;
      }
      return work(tx);
    });
    await h.turnAfter(AGENT, turnId);
    assert.equal(injected, 1, "含 completed mark 调用的 completed 回合必须进入 tx.run，在 fresh 前 staged mark 才落盘");
    await assertAdmitted(h, turnId);
  } finally {
    await h.dispose();
  }
});
