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

test("R3 F-01b 外部权威刷新移出当前话题 qa-2 立即立墓碑，反复重放旧快照不污染 order，连续完成 qa-3→qa-1 必 leave 不回绕幽灵 qa-2", () => {
  const initialActive = ["qa-1", "qa-2", "qa-3"];
  const staleRevs = revisions({ "qa-1": 1, "qa-2": 1, "qa-3": 1 });
  let flow = createQaFocusFlow("qa-2", initialActive);
  flow = viewChanged(flow, initialActive, staleRevs).state;
  assert.equal(flow.currentId, "qa-2");

  // 外部权威刷新使 qa-2 结算离队（revision 1→2），allRevisions 含已结算话题 qa-2: 2。
  const settledRevs = revisions({ "qa-1": 1, "qa-2": 2, "qa-3": 1 });
  let step = viewChanged(flow, ["qa-1", "qa-3"], settledRevs);
  assert.equal(step.effect, "advance");
  assert.equal(step.nextId, "qa-3");
  assert.equal(step.state.currentId, "qa-3");
  assert.deepEqual(step.state.order, ["qa-1", "qa-3"]);
  expectCompleted(step.state, { "qa-2": 2 }, "外部移出当前话题 qa-2 必须立即立 revision=2 墓碑");
  flow = step.state;

  // 连续 4 次重放仍声称 qa-2 活跃（revision=1）的陈旧快照：不得写回 order，不得抖动或产生新状态。
  for (let i = 0; i < 4; i += 1) {
    const replay = viewChanged(flow, initialActive, staleRevs);
    assert.equal(replay.effect, "none");
    assert.equal(replay.state, flow, `第 ${i + 1} 次重放陈旧快照必须返回同一状态引用零抖动`);
    assert.deepEqual(replay.state.order, ["qa-1", "qa-3"], "重放旧快照不得把幽灵 qa-2 放回 order");
    expectCompleted(replay.state, { "qa-2": 2 }, "重放旧快照不得清除 qa-2 墓碑");
  }

  // 用户真实完成 qa-3、qa-1（即使快照仍带陈旧 qa-2 rev=1）：必须 leave 返回主会话，绝不回绕幽灵 qa-2。
  step = actionSucceeded(flow, { topicId: "qa-3", activeIds: initialActive, stillActive: false, completedRevision: 2, revisions: staleRevs });
  assert.equal(step.effect, "advance");
  assert.equal(step.nextId, "qa-1");
  expectCompleted(step.state, { "qa-2": 2, "qa-3": 2 }, "完成 qa-3 后同时保留 qa-2 与 qa-3 墓碑");
  flow = step.state;

  step = actionSucceeded(flow, { topicId: "qa-1", activeIds: initialActive, stillActive: false, completedRevision: 2, revisions: staleRevs });
  assert.equal(step.effect, "leave", "完成全部剩余话题必须 leave，绝不回绕外部已完成的幽灵 qa-2");
  assert.equal(step.nextId, null);
  assert.equal(step.remainingActive, 0);
  assert.equal(step.state.terminated, true);
  expectCompleted(step.state, {}, "leave 清空墓碑");
});

test("R3 F-01b 外部权威刷新移出排队中话题 qa-1 同样立墓碑（含无 incoming revision 时保底离队前已知 revision），重放旧快照不复活", () => {
  const initialActive = ["qa-1", "qa-2", "qa-3"];
  const staleRevs = revisions({ "qa-1": 3, "qa-2": 1, "qa-3": 1 });
  let flow = createQaFocusFlow("qa-2", initialActive);
  flow = viewChanged(flow, initialActive, staleRevs).state;

  // 场景 A：外部刷新移出排队中的 qa-1，并且 incoming revisions 甚至缺失已删/已结算的 qa-1 → 保底使用离队前已知 revision=3。
  let step = viewChanged(flow, ["qa-2", "qa-3"], revisions({ "qa-2": 1, "qa-3": 1 }));
  assert.equal(step.effect, "none");
  assert.equal(step.state.currentId, "qa-2");
  assert.deepEqual(step.state.order, ["qa-2", "qa-3"]);
  expectCompleted(step.state, { "qa-1": 3 }, "排队话题 qa-1 外部离队保底记已知 revision=3 墓碑");
  flow = step.state;

  // 重放旧快照（qa-1 rev=3 <= 3）：不得回到 order。
  const replay = viewChanged(flow, initialActive, staleRevs);
  assert.equal(replay.effect, "none");
  assert.deepEqual(replay.state.order, ["qa-2", "qa-3"]);

  // 连续完成 qa-2 → qa-3 → 必须 leave，绝不回绕已被外部移出的 qa-1。
  step = actionSucceeded(replay.state, { topicId: "qa-2", activeIds: initialActive, stillActive: false, completedRevision: 2, revisions: staleRevs });
  assert.equal(step.effect, "advance");
  assert.equal(step.nextId, "qa-3");
  step = actionSucceeded(step.state, { topicId: "qa-3", activeIds: initialActive, stillActive: false, completedRevision: 2, revisions: staleRevs });
  assert.equal(step.effect, "leave", "qa-1 已被外部移出并立墓碑，完成 qa-2/qa-3 后必须 leave");
  assert.equal(step.remainingActive, 0);
  expectCompleted(step.state, {}, "leave 清空墓碑");
});

test("R3 F-01b 外部移出后真正新回合 rev > completedRevision 自动清除墓碑复活可见；非活跃态 rev 抬升不误清墓碑", () => {
  const initialActive = ["qa-1", "qa-2", "qa-3"];
  const staleRevs = revisions({ "qa-1": 1, "qa-2": 1, "qa-3": 1 });
  let flow = viewChanged(createQaFocusFlow("qa-2", initialActive), initialActive, staleRevs).state;

  // 外部移出 qa-2（rev=2）→ 顺切 qa-3。
  flow = viewChanged(flow, ["qa-1", "qa-3"], revisions({ "qa-1": 1, "qa-2": 2, "qa-3": 1 })).state;
  assert.equal(flow.currentId, "qa-3");
  expectCompleted(flow, { "qa-2": 2 }, "qa-2 外部离队立墓碑 rev=2");

  // 若 qa-2 仍非活跃但服务端修订升至 rev=3（例如归档元数据编辑），不得误清墓碑导致随后 rev=1 旧快照复活。
  flow = viewChanged(flow, ["qa-1", "qa-3"], revisions({ "qa-1": 1, "qa-2": 3, "qa-3": 1 })).state;
  expectCompleted(flow, { "qa-2": 3 }, "非活跃态 revision 抬升只前推墓碑水位而不解封");
  const afterStale = viewChanged(flow, initialActive, staleRevs);
  assert.deepEqual(afterStale.state.order, ["qa-1", "qa-3"], "rev=1 旧快照仍被 rev=3 墓碑拦截");

  // 真正新回合（qa-2 回到活跃集且 rev=4 > 3）：清除墓碑恢复可见。
  const newTurnRevs = revisions({ "qa-1": 1, "qa-2": 4, "qa-3": 1 });
  const revived = viewChanged(afterStale.state, initialActive, newTurnRevs);
  assert.equal(revived.effect, "none");
  assert.equal(revived.state.currentId, "qa-3");
  expectCompleted(revived.state, {}, "新活跃回合 rev=4 > 3 清除 qa-2 墓碑");
  assert.deepEqual(revived.state.order, ["qa-1", "qa-2", "qa-3"]);

  // 完成 qa-3 → qa-1 → 顺切至复活的新回合 qa-2。
  let step = actionSucceeded(revived.state, { topicId: "qa-3", activeIds: initialActive, stillActive: false, completedRevision: 2, revisions: newTurnRevs });
  assert.equal(step.nextId, "qa-1");
  step = actionSucceeded(step.state, { topicId: "qa-1", activeIds: initialActive, stillActive: false, completedRevision: 2, revisions: newTurnRevs });
  assert.equal(step.effect, "advance");
  assert.equal(step.nextId, "qa-2", "真正新回合 qa-2 必须恢复可见并可被顺切选中");
});

test("R3 W-01 异常宿主回执无 topicRevision 或返回倒退 revision 时墓碑水位不倒退", () => {
  const active = ["qa-1", "qa-2"];
  const revsV3 = revisions({ "qa-1": 3, "qa-2": 1 });
  let flow = viewChanged(createQaFocusFlow("qa-1", active), active, revsV3).state;

  // 异常宿主回执省略 completedRevision（undefined），仍必须保底取已知 revision=3，不得倒退为 0。
  let step = actionSucceeded(flow, { topicId: "qa-1", activeIds: active, stillActive: false, completedRevision: undefined, revisions: revisions({ "qa-2": 1 }) });
  assert.equal(step.effect, "advance");
  assert.equal(step.nextId, "qa-2");
  expectCompleted(step.state, { "qa-1": 3 }, "缺 completedRevision 时墓碑水位保底为已知 rev=3");

  // 若陈旧快照以 rev=3 重放，仍被跳过；仅 rev=4 > 3 才清除。
  const stillStale = viewChanged(step.state, active, revsV3);
  assert.deepEqual(stillStale.state.order, ["qa-2"]);
  expectCompleted(stillStale.state, { "qa-1": 3 }, "rev=3 仍被拦截");

  // 异常宿主回执返回倒退 completedRevision=1（小于已知 rev=5）：同样不得倒退。
  const revsV5 = revisions({ "qa-1": 5, "qa-2": 5 });
  const flow2 = viewChanged(createQaFocusFlow("qa-1", active), active, revsV5).state;
  const regressed = actionSucceeded(flow2, { topicId: "qa-1", activeIds: active, stillActive: false, completedRevision: 1, revisions: revsV5 });
  expectCompleted(regressed.state, { "qa-1": 5 }, "倒退 completedRevision=1 不得压低已知水位 5");
});
