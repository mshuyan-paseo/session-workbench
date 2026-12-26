import { test } from "node:test";
import assert from "node:assert/strict";
import {
  actionSucceeded,
  createQaFocusFlow,
  manualLeave,
  viewChanged,
  type QaFocusFlowState,
} from "../../client/qa/qa-focus-flow.ts";

/**
 * R2 / F-01 回归：本地已完成话题墓碑（topicId → 完成时 revision）。
 * 服务端 metadata 推送滞后时，陈旧快照仍包含已完成的旧话题；连续本地完成必须记住全部墓碑，
 * 仅当快照出现 revision > completedRevision 的新回合才清除墓碑恢复可见。
 */

function revisions(entries: Record<string, number>): ReadonlyMap<string, number> {
  return new Map(Object.entries(entries));
}

function expectCompleted(state: QaFocusFlowState, expected: Record<string, number>, label: string): void {
  assert.ok(state.completedTopics instanceof Map, `${label}: 状态必须维护 completedTopics 映射`);
  assert.deepEqual([...state.completedTopics.entries()].sort((a, b) => a[0].localeCompare(b[0])), Object.entries(expected).sort((a, b) => a[0].localeCompare(b[0])), `${label}: 墓碑集合`);
}

test("R2 F-01 两话题陈旧快照连续完成 qa-1→qa-2 绝不回绕已完成旧话题，最终 leave 并清空墓碑", () => {
  const staleActive = ["qa-1", "qa-2"];
  const revs = revisions({ "qa-1": 1, "qa-2": 1 });
  let flow = createQaFocusFlow("qa-1", staleActive);
  expectCompleted(flow, {}, "初始无墓碑");

  let step = actionSucceeded(flow, {
    topicId: "qa-1", activeIds: staleActive, stillActive: false, completedRevision: 1, revisions: revs,
  });
  assert.equal(step.effect, "advance");
  assert.equal(step.nextId, "qa-2");
  assert.equal(step.state.currentId, "qa-2");
  expectCompleted(step.state, { "qa-1": 1 }, "完成 qa-1 写入 revision=1 墓碑");
  flow = step.state;

  // metadata 推送一直滞留：仍宣称 qa-1 活跃（revision=1 <= 墓碑1）。当前 qa-2 稳定不动，order/计数不含旧 qa-1。
  const staleView = viewChanged(flow, staleActive, revs);
  assert.equal(staleView.effect, "none");
  assert.equal(staleView.state.currentId, "qa-2");
  assert.deepEqual(staleView.state.order, ["qa-2"]);
  expectCompleted(staleView.state, { "qa-1": 1 }, "陈旧快照不得清除墓碑");
  flow = staleView.state;

  // 连续完成 qa-2：陈旧快照同时仍含 qa-1、qa-2。旧实现只剔除 qa-2 会错误滚回 qa-1。
  step = actionSucceeded(flow, {
    topicId: "qa-2", activeIds: staleActive, stillActive: false, completedRevision: 1, revisions: revs,
  });
  assert.equal(step.effect, "leave", "两话题均已完成，必须离开而不是跳回 qa-1");
  assert.equal(step.nextId, null);
  assert.equal(step.remainingActive, 0);
  assert.equal(step.state.terminated, true);
  expectCompleted(step.state, {}, "返回主会话清空本次专注会话墓碑");

  // 终止后迟到推送/重复回执幂等忽略。
  const late = viewChanged(step.state, staleActive, revs);
  assert.equal(late.effect, "none");
  assert.equal(late.state.currentId, "qa-2");
});

test("R2 F-01 三话题陈旧快照连刷（qa-1→qa-2→qa-3）按权威顺序推进，跳过两座旧墓碑后正确 leave", () => {
  const staleActive = ["qa-1", "qa-2", "qa-3"];
  const revs = revisions({ "qa-1": 1, "qa-2": 1, "qa-3": 1 });
  let flow = createQaFocusFlow("qa-1", staleActive);

  let step = actionSucceeded(flow, { topicId: "qa-1", activeIds: staleActive, stillActive: false, completedRevision: 1, revisions: revs });
  assert.equal(step.effect, "advance");
  assert.equal(step.nextId, "qa-2");
  assert.equal(step.state.currentId, "qa-2");
  expectCompleted(step.state, { "qa-1": 1 }, "完成 qa-1");
  flow = step.state;

  // 陈旧快照到达多次，仍含 qa-1，当前 qa-2 停留。
  flow = viewChanged(flow, staleActive, revs).state;
  assert.equal(flow.currentId, "qa-2");

  step = actionSucceeded(flow, { topicId: "qa-2", activeIds: staleActive, stillActive: false, completedRevision: 1, revisions: revs });
  assert.equal(step.effect, "advance");
  assert.equal(step.nextId, "qa-3", "完成 qa-2 后必须到 qa-3，不得回绕到已完成 qa-1");
  assert.equal(step.state.currentId, "qa-3");
  expectCompleted(step.state, { "qa-1": 1, "qa-2": 1 }, "完成 qa-2 后两座墓碑");
  flow = step.state;
  flow = viewChanged(flow, staleActive, revs).state;
  assert.equal(flow.currentId, "qa-3");

  step = actionSucceeded(flow, { topicId: "qa-3", activeIds: staleActive, stillActive: false, completedRevision: 1, revisions: revs });
  assert.equal(step.effect, "leave", "三话题全部本地完成，陈旧快照仍含三者也不得回绕任何旧话题");
  assert.equal(step.remainingActive, 0);
  assert.equal(step.state.terminated, true);
  expectCompleted(step.state, {}, "leave 清空三座墓碑");
});

test("R2 F-01 三话题连刷含同话题多卡：部分提交只停留不立墓碑，末卡完成起逐话题记 revision 并拒绝回绕", () => {
  const staleActive = ["qa-1", "qa-2", "qa-3"];
  const revs = revisions({ "qa-1": 3, "qa-2": 7, "qa-3": 2 });
  let flow = createQaFocusFlow("qa-1", staleActive);
  // qa-1 有 2 张卡：首卡提交 stillActive=true（nextTopicId 指向 qa-1），不得记完成墓碑。
  let step = actionSucceeded(flow, { topicId: "qa-1", activeIds: staleActive, stillActive: true, completedRevision: 3, revisions: revs });
  assert.equal(step.effect, "none");
  assert.equal(step.state.currentId, "qa-1");
  expectCompleted(step.state, {}, "部分提交仍活跃不写墓碑");
  flow = viewChanged(step.state, staleActive, revs).state;
  assert.equal(flow.currentId, "qa-1");
  // qa-1 末卡完成：记录完成时 revision=3。
  step = actionSucceeded(flow, { topicId: "qa-1", activeIds: staleActive, stillActive: false, completedRevision: 3, revisions: revs });
  assert.equal(step.effect, "advance");
  assert.equal(step.nextId, "qa-2");
  expectCompleted(step.state, { "qa-1": 3 }, "完成 qa-1 记 revision=3");
  flow = step.state;
  // qa-2 完成 revision=7：陈旧快照仍含 qa-1/qa-2，必须推进 qa-3。
  step = actionSucceeded(flow, { topicId: "qa-2", activeIds: staleActive, stillActive: false, completedRevision: 7, revisions: revs });
  assert.equal(step.effect, "advance");
  assert.equal(step.nextId, "qa-3");
  assert.equal(step.state.currentId, "qa-3");
  expectCompleted(step.state, { "qa-1": 3, "qa-2": 7 }, "多卡与后续话题各自墓碑保存正确 revision");
  flow = viewChanged(step.state, staleActive, revs).state;
  assert.equal(flow.currentId, "qa-3");
  // qa-3 完成：全零离开，不回 qa-1/qa-2。
  step = actionSucceeded(flow, { topicId: "qa-3", activeIds: staleActive, stillActive: false, completedRevision: 2, revisions: revs });
  assert.equal(step.effect, "leave");
  assert.equal(step.remainingActive, 0);
  expectCompleted(step.state, {}, "离开清空多卡墓碑");
});

test("R2 F-01 revision > completedRevision 的新回合自动清除墓碑恢复可见并可被顺切选中", () => {
  const staleActive = ["qa-1", "qa-2", "qa-3"];
  const revsV1 = revisions({ "qa-1": 3, "qa-2": 4, "qa-3": 2 });
  let flow = createQaFocusFlow("qa-1", staleActive);
  let step = actionSucceeded(flow, { topicId: "qa-1", activeIds: staleActive, stillActive: false, completedRevision: 3, revisions: revsV1 });
  assert.equal(step.nextId, "qa-2");
  expectCompleted(step.state, { "qa-1": 3 }, "完成 qa-1 rev3");
  flow = step.state;
  // 同 revision 的陈旧快照仍视为已完成，不清墓碑。
  const stillStale = viewChanged(flow, staleActive, revsV1);
  expectCompleted(stillStale.state, { "qa-1": 3 }, "revision==completedRevision 仍跳过");
  // 服务端推送 qa-1 新回合 revision=4 > 3：立即清除墓碑恢复可见。
  const revsNewTurn = revisions({ "qa-1": 4, "qa-2": 4, "qa-3": 2 });
  const fresh = viewChanged(stillStale.state, staleActive, revsNewTurn);
  assert.equal(fresh.effect, "none");
  assert.equal(fresh.state.currentId, "qa-2");
  expectCompleted(fresh.state, {}, "新 revision>墓碑清除 qa-1 墓碑");
  assert.deepEqual(fresh.state.order, ["qa-1", "qa-2", "qa-3"], "恢复后的 qa-1 回到权威顺序");
  flow = fresh.state;
  // 顺切从 qa-2 继续 qa-3，而非被旧墓碑干扰。
  step = actionSucceeded(flow, { topicId: "qa-2", activeIds: staleActive, stillActive: false, completedRevision: 4, revisions: revsNewTurn });
  assert.equal(step.effect, "advance");
  assert.equal(step.nextId, "qa-3");
  expectCompleted(step.state, { "qa-2": 4 }, "仅保留当前新墓碑 qa-2");
  flow = viewChanged(step.state, staleActive, revsNewTurn).state;
  // 完成 qa-3 后，队尾回绕应选中已恢复可见的新回合 qa-1。
  step = actionSucceeded(flow, { topicId: "qa-3", activeIds: staleActive, stillActive: false, completedRevision: 2, revisions: revsNewTurn });
  assert.equal(step.effect, "advance", "qa-1 新回合已恢复可见，应可被选为下一条");
  assert.equal(step.nextId, "qa-1");
  assert.equal(step.state.currentId, "qa-1");
  expectCompleted(step.state, { "qa-2": 4, "qa-3": 2 }, "新回合 qa-1 无墓碑");
});

test("R2 F-01 remainingActive 不计陈旧墓碑且手动离开清空墓碑", () => {
  const staleActive = ["qa-1", "qa-2"];
  const revs = revisions({ "qa-1": 1, "qa-2": 1 });
  const flow = createQaFocusFlow("qa-1", staleActive);
  const done = actionSucceeded(flow, { topicId: "qa-1", activeIds: staleActive, stillActive: false, completedRevision: 1, revisions: revs });
  assert.equal(done.nextId, "qa-2");
  const atSecond = done.state;
  // 服务端刷新移除当前 qa-2；陈旧 activeIds 仅剩已完成 qa-1。remainingActive 不得把 qa-1 算作剩余。
  const refreshed = viewChanged(atSecond, ["qa-1"], revs);
  assert.equal(refreshed.effect, "leave");
  assert.equal(refreshed.remainingActive, 0, "陈旧墓碑项不计入剩余活跃数");
  expectCompleted(refreshed.state, {}, "刷新离开清空墓碑");
  // 手动暂不处理/关闭：同样清空本次专注会话墓碑。
  const manual = manualLeave(atSecond);
  assert.equal(manual.effect, "leave");
  assert.equal(manual.state.terminated, true);
  expectCompleted(manual.state, {}, "手动离开清空墓碑");
});
