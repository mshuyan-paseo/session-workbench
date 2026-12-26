import { test } from "node:test";
import assert from "node:assert/strict";
import {
  actionSucceeded,
  createQaFocusFlow,
  manualLeave,
  pickNextActiveId,
  receiptKeepsCurrentActive,
  viewChanged,
  type QaFocusFlowState,
  type QaFocusFlowStep,
} from "../../client/qa/qa-focus-flow.ts";

/**
 * R161 问答专注页顺切状态机单元测试（零 React/RN 依赖，直接驱动生产纯函数）。
 * 列表权威顺序由调用方从 deriveUnifiedQaInbox 采样；这里用 activeIds 序列表示。
 */

function flowAt(activeIds: string[], currentId: string): QaFocusFlowState {
  return createQaFocusFlow(currentId, activeIds);
}
function expectStep(step: QaFocusFlowStep, effect: string, currentId: string): void {
  assert.equal(step.effect, effect, `effect 应为 ${effect}`);
  assert.equal(step.state.currentId, currentId, `currentId 应为 ${currentId}`);
}
function expectStay(flow: QaFocusFlowState, activeIds: string[]): QaFocusFlowState {
  const step = viewChanged(flow, activeIds);
  assert.equal(step.effect, "none");
  assert.equal(step.state.currentId, flow.currentId);
  return step.state;
}

test("R161 不变量1 单话题多卡: 提交首卡仍待确认时留在当前话题，仅末卡完成才顺切下一条", () => {
  const active = ["qa-1", "qa-2", "qa-3"];
  let flow = flowAt(active, "qa-2");
  // 首卡提交回执：服务端确认当前话题仍活跃（nextTopicId === 当前 topicId）。
  let step = actionSucceeded(flow, { topicId: "qa-2", activeIds: active, stillActive: true });
  expectStep(step, "none", "qa-2");
  assert.equal(step.state.seenActive, true);
  flow = step.state;
  // 提交后的推送快照：当前话题 still pending（updatedAt/revision 变化），仍停留。
  flow = expectStay(flow, ["qa-1", "qa-2", "qa-3"]);
  // 末卡提交：当前话题离队，服务端回执不再指向当前 -> 按列表顺切下一条 qa-3。
  step = actionSucceeded(flow, { topicId: "qa-2", activeIds: ["qa-1", "qa-3"], stillActive: false });
  expectStep(step, "advance", "qa-3");
  assert.equal(step.nextId, "qa-3");
  assert.equal(step.state.terminated, false);
  // 推送快照到达后新当前仍活跃 -> 稳定停留，绝不误关。
  const settled = expectStay(step.state, ["qa-1", "qa-3"]);
  assert.equal(settled.currentId, "qa-3");
  // 单话题仅剩两卡时同理：首卡停留，末卡清零返回。
  let solo = flowAt(["qa-9"], "qa-9");
  let soloStep = actionSucceeded(solo, { topicId: "qa-9", activeIds: ["qa-9"], stillActive: true });
  expectStep(soloStep, "none", "qa-9");
  solo = expectStay(soloStep.state, ["qa-9"]);
  soloStep = actionSucceeded(solo, { topicId: "qa-9", activeIds: [], stillActive: false });
  expectStep(soloStep, "leave", "qa-9");
  assert.equal(soloStep.remainingActive, 0);
  assert.equal(soloStep.state.terminated, true);
});

test("R161 不变量2 顺切顺序: 按问答列表权威顺序优先当前之后，队尾回绕队首，跳过已完成与已处理", () => {
  const order = ["qa-3", "qa-2", "qa-1"]; // 橙先蓝后/updatedAt 倒序采样，只是数组顺序
  assert.equal(pickNextActiveId(order, "qa-3", order), "qa-2", "队首之后顺延到第二条");
  assert.equal(pickNextActiveId(order, "qa-2", order), "qa-1", "队中之后顺延当前之后，而不是跳回队首");
  assert.equal(pickNextActiveId(order, "qa-1", order), "qa-3", "队尾回绕到队首剩余活跃条目");
  assert.equal(pickNextActiveId(["qa-1", "qa-1", "qa-2"], "qa-1", ["qa-1", "qa-1", "qa-2"]), "qa-2", "重复 ID 与刚完成条目一律跳过");
  assert.equal(pickNextActiveId([], "qa-1", order), null);
  assert.equal(pickNextActiveId(["qa-1"], "qa-1", order), null, "只剩刚完成条目时不得把已提交项当 next");
  // 元数据快照仍陈旧（含刚完成的当前条目）时也必须剔除当前，不能跳回旧条目。
  assert.equal(pickNextActiveId(["qa-3", "qa-2", "qa-1"], "qa-2", order), "qa-1");
  // 中间条目被其他刷新跳过时继续向下找。
  assert.equal(pickNextActiveId(["qa-3", "qa-1"], "qa-2", order), "qa-1");
  // 已处理历史 topic 不在 activeIds 中，绝不会成为目标。
  assert.equal(pickNextActiveId(["qa-1", "qa-4"], "qa-2", ["qa-1", "qa-2", "qa-1", "qa-4"]), "qa-1", "非活跃历史 qa-4 排在后面也不得被选中");
});

test("R161 不变量2 离队动作: 最后一张卡/标已读/纯文字追问均自动顺切，下一话题优先于返回主会话", () => {
  const active = ["qa-1", "qa-2", "qa-3"];
  // 提交最后一张待确认卡片
  let flow = flowAt(active, "qa-1");
  let step = actionSucceeded(flow, { topicId: "qa-1", activeIds: ["qa-2", "qa-3"], stillActive: false });
  expectStep(step, "advance", "qa-2");
  // 标记已读（蓝未读）
  flow = flowAt(["qa-1", "qa-2"], "qa-2");
  step = actionSucceeded(flow, { topicId: "qa-2", activeIds: ["qa-1"], stillActive: false });
  expectStep(step, "advance", "qa-1");
  // 纯文字追问回答（follow_up）
  flow = flowAt(["qa-1", "qa-2"], "qa-1");
  step = actionSucceeded(flow, { topicId: "qa-1", activeIds: ["qa-2"], stillActive: false });
  expectStep(step, "advance", "qa-2");
  // 真实业务次动作（skip_check/skip_today）同样走 submit_choice 回执
  flow = flowAt(["qa-5", "qa-6"], "qa-6");
  step = actionSucceeded(flow, { topicId: "qa-6", activeIds: ["qa-5"], stillActive: false });
  expectStep(step, "advance", "qa-5");
});

test("R161 不变量2 全零返回: 当前是唯一活跃条目时操作成功自动关闭回主会话并清空剩余", () => {
  for (const entry of [
    { label: "最后一张卡提交", activeIds: ["qa-1"] as string[] },
    { label: "标已读", activeIds: ["qa-1"] },
    { label: "纯文字追问", activeIds: ["qa-1"] },
  ]) {
    const flow = flowAt(entry.activeIds, "qa-1");
    const step = actionSucceeded(flow, { topicId: "qa-1", activeIds: [], stillActive: false });
    assert.equal(step.effect, "leave", `${entry.label}: activeCount===0 必须返回主会话`);
    assert.equal(step.remainingActive, 0, `${entry.label}: 无剩余活跃条目`);
    assert.equal(step.state.terminated, true);
    // 已决定返回后，后续迟到快照/事件不得再次驱动顺切或二次离开。
    const after = viewChanged(step.state, ["qa-2"]);
    assert.equal(after.effect, "none");
    const again = actionSucceeded(step.state, { topicId: "qa-1", activeIds: [], stillActive: false });
    assert.equal(again.effect, "none");
  }
});

test("R161 不变量2 服务端刷新: 当前条目被外部状态刷新移出活跃队列时立即顺切，全零自动返回", () => {
  const active = ["qa-1", "qa-2", "qa-3"];
  // 当前 qa-2 因服务端刷新离开活跃队列（例如另一客户端已完成/已回答）。
  let flow = flowAt(active, "qa-2");
  let step = viewChanged(flow, ["qa-1", "qa-3"]);
  expectStep(step, "advance", "qa-3");
  assert.equal(step.nextId, "qa-3");
  flow = step.state;
  // 新当前 qa-3 保持活跃：稳定不跳。
  flow = expectStay(flow, ["qa-1", "qa-3"]);
  // 再刷新把 qa-3 也移出：qa-3 原在队尾 -> 回绕 qa-1。
  step = viewChanged(flow, ["qa-1"]);
  expectStep(step, "advance", "qa-1");
  flow = step.state;
  // 最后一个活跃条目被刷新移出 -> 返回主会话。
  step = viewChanged(flow, []);
  expectStep(step, "leave", "qa-1");
  assert.equal(step.remainingActive, 0);
  assert.equal(step.state.terminated, true);
});

test("R161 不变量3 暂不处理与手动关闭: 立即返回主会话且不顺切，当前条目仍保留在活跃队列", () => {
  const active = ["qa-1", "qa-2", "qa-3"];
  for (const via of ["defer", "close", "escape"] as const) {
    const flow = flowAt(active, "qa-1");
    const step = manualLeave(flow);
    assert.equal(step.effect, "leave", `${via}: 手动路径立即退回主会话`);
    assert.equal(step.state.terminated, true, `${via}: 终止后续自动流转`);
    assert.equal(step.state.currentId, "qa-1", `${via}: 不自动跳去 qa-2`);
    // 当前条目未消失：元数据刷新仍含 active 时不得补跳或误关。
    const after = viewChanged(step.state, active);
    assert.equal(after.effect, "none");
    assert.equal(after.state.currentId, "qa-1");
    // 幂等：重复手动离开不再产生第二次副作用。
    assert.equal(manualLeave(step.state).effect, "none");
    // 真实业务 secondary 不走 manualLeave，而是 actionSucceeded(stillActive:false) -> 顺切。
    const business = actionSucceeded(flow, { topicId: "qa-1", activeIds: ["qa-2", "qa-3"], stillActive: false });
    assert.equal(business.effect, "advance");
    assert.equal(business.state.currentId, "qa-2");
  }
});

test("R161 不变量4 回看历史: 打开已处理条目绝不自动顺切，退出或追问完成只正常返回主会话", () => {
  const active = ["qa-1", "qa-2", "qa-3"];
  // 主动点开已处理历史 qa-4：它不在 activeIds，seenActive=false。
  let flow = flowAt(active, "qa-4");
  assert.equal(flow.seenActive, false);
  // 元数据刷新（历史条目 updatedAt/revision 变化）不得触发顺切。
  let step = viewChanged(flow, active);
  assert.equal(step.effect, "none");
  assert.equal(step.state.currentId, "qa-4");
  assert.equal(step.state.seenActive, false);
  flow = step.state;
  // 手动关闭/Esc：正常返回，不跳向任何活跃条目。
  step = manualLeave(flow);
  assert.equal(step.effect, "leave");
  assert.equal(step.state.currentId, "qa-4");
  // 在历史条目上发送追问成功：它依旧不是活跃条目，只正常返回主会话；剩余活跃只用于轻提示计数。
  const historyFollow = actionSucceeded(flow, { topicId: "qa-4", activeIds: active, stillActive: false });
  assert.equal(historyFollow.effect, "leave");
  assert.equal(historyFollow.state.currentId, "qa-4");
  assert.equal(historyFollow.remainingActive, 3, "历史追问返回主会话时剩余活跃条数仅用于轻提示，绝不当成顺切目标");
  assert.equal(historyFollow.state.terminated, true);
  // 历史条目随后若真的重新变为活跃再离开，才按正常规则顺切。
  const reactivated = viewChanged(flowAt(active, "qa-4"), ["qa-1", "qa-2", "qa-3", "qa-4"]);
  assert.equal(reactivated.effect, "none");
  assert.equal(reactivated.state.seenActive, true);
  const leftAgain = actionSucceeded(reactivated.state, { topicId: "qa-4", activeIds: active, stillActive: false });
  assert.equal(leftAgain.effect, "advance");
  assert.equal(leftAgain.nextId, "qa-1", "qa-4 原在队尾，离开后回绕队首 qa-1");
});

test("R161 不变量5 防竞态A: 回执先到立即顺切，迟到推送快照不跳回旧条目也不二次顺切", () => {
  const staleActive = ["qa-1", "qa-2", "qa-3"]; // 旧快照仍把刚完成的 qa-1 当活跃
  const freshActive = ["qa-2", "qa-3"];
  let flow = flowAt(staleActive, "qa-1");
  // 动作回执先到（服务端权威 nextTopicId=qa-2；客户端 metadata 推送延迟）。
  let step = actionSucceeded(flow, { topicId: "qa-1", activeIds: staleActive, stillActive: false });
  expectStep(step, "advance", "qa-2");
  assert.equal(step.state.terminated, false);
  flow = step.state;
  // 迟到/陈旧快照（甚至仍包含旧 qa-1）到达：当前 qa-2 在活跃列表中 -> 稳定停留。
  let after = viewChanged(flow, staleActive);
  assert.equal(after.effect, "none");
  assert.equal(after.state.currentId, "qa-2");
  flow = after.state;
  // 真正新鲜的推送到达：qa-1 已归档/已处理，仅剩 qa-2、qa-3 -> 仍停留，不跳回 qa-1。
  after = viewChanged(flow, freshActive);
  assert.equal(after.effect, "none");
  assert.equal(after.state.currentId, "qa-2");
  assert.deepEqual(after.state.order, freshActive);
  // 旧动作迟到的重复回执：当前已非 qa-1，必须幂等忽略。
  const duplicate = actionSucceeded(after.state, { topicId: "qa-1", activeIds: freshActive, stillActive: false });
  assert.equal(duplicate.effect, "none");
  assert.equal(duplicate.state.currentId, "qa-2");
});

test("R161 不变量5 防竞态B: 推送快照先移除当前条目先顺切，迟到回执不重复顺切且不关闭", () => {
  const active = ["qa-1", "qa-2", "qa-3"];
  let flow = flowAt(active, "qa-2");
  // 服务端写入后的快照先到：qa-2 已离开活跃队列。
  let step = viewChanged(flow, ["qa-1", "qa-3"]);
  expectStep(step, "advance", "qa-3");
  assert.equal(step.nextId, "qa-3");
  flow = step.state;
  // RPC 回执随后才到（仍引用旧 qa-2，且可能带 remainingActionable>0）。必须忽略，不能再次顺切到 qa-1 或关闭。
  const late = actionSucceeded(flow, { topicId: "qa-2", activeIds: ["qa-1", "qa-3"], stillActive: false });
  assert.equal(late.effect, "none");
  assert.equal(late.state.currentId, "qa-3");
  assert.equal(late.state.terminated, false);
  // 后续新鲜快照继续稳定在 qa-3。
  flow = expectStay(late.state, ["qa-1", "qa-3"]);
  assert.equal(flow.currentId, "qa-3");
});

test("R161 不变量5 防竞态C: 单话题多卡提交的两种到达顺序都停留在当前话题，不被误顺切", () => {
  const active = ["qa-1", "qa-2", "qa-3"];
  // 顺序 1：回执先到（stillActive=true），推送稍后才到且 qa-2 仍待剩余卡片。
  let flowA = flowAt(active, "qa-2");
  let stepA = actionSucceeded(flowA, { topicId: "qa-2", activeIds: active, stillActive: true });
  expectStep(stepA, "none", "qa-2");
  const afterPushA = viewChanged(stepA.state, ["qa-1", "qa-2", "qa-3"]);
  assert.equal(afterPushA.effect, "none");
  assert.equal(afterPushA.state.currentId, "qa-2");
  // 顺序 2：推送快照先到（qa-2 updatedAt/revision 变化但仍 pending），回执后到。
  let flowB = flowAt(active, "qa-2");
  const afterPushB = viewChanged(flowB, ["qa-1", "qa-2", "qa-3"]);
  assert.equal(afterPushB.effect, "none");
  assert.equal(afterPushB.state.currentId, "qa-2");
  let stepB = actionSucceeded(afterPushB.state, { topicId: "qa-2", activeIds: ["qa-1", "qa-2", "qa-3"], stillActive: true });
  expectStep(stepB, "none", "qa-2");
  // 两种顺序最终都留在 qa-2，随后末卡完成才正常顺切 qa-3。
  for (const flow of [afterPushA.state, stepB.state]) {
    const done = actionSucceeded(flow, { topicId: "qa-2", activeIds: ["qa-1", "qa-3"], stillActive: false });
    expectStep(done, "advance", "qa-3");
  }
});

test("R161 不变量5 防死循环与回执判定: 同值快照/重复回执零副作用，仅 nextTopicId 指向当前时视为仍活跃", () => {
  const active = ["qa-1", "qa-2", "qa-3"];
  let flow = flowAt(active, "qa-1");
  // 同值快照重复到达返回同一状态引用，不产生额外状态迁移。
  const same = viewChanged(flow, active);
  assert.equal(same.state, flow);
  assert.equal(same.effect, "none");
  // 回执语义：nextTopicId===当前话题才代表当前仍活跃；null/缺失/指向其他话题均不能误留。
  assert.equal(receiptKeepsCurrentActive({ ok: true, action: "submit_choice", nextTopicId: "qa-2", remainingActionable: 1 }, "qa-2"), true);
  assert.equal(receiptKeepsCurrentActive({ ok: true, action: "submit_choice", nextTopicId: "qa-3", remainingActionable: 1 }, "qa-2"), false);
  assert.equal(receiptKeepsCurrentActive({ ok: true, action: "submit_choice", nextTopicId: null, remainingActionable: 0 }, "qa-2"), false);
  assert.equal(receiptKeepsCurrentActive({ ok: true, action: "mark_read", remainingActionable: 1 }, "qa-2"), false);
  assert.equal(receiptKeepsCurrentActive({ ok: false, nextTopicId: "qa-2" }, "qa-2"), false);
  assert.equal(receiptKeepsCurrentActive(null, "qa-2"), false);
  // 一次完成回执切到 qa-2，重复回执/重复完成快照永远不再推进。
  const done = actionSucceeded(flow, { topicId: "qa-1", activeIds: ["qa-2", "qa-3"], stillActive: false });
  flow = done.state;
  assert.equal(flow.currentId, "qa-2");
  for (let i = 0; i < 5; i += 1) {
    const dup = actionSucceeded(flow, { topicId: "qa-1", activeIds: ["qa-2", "qa-3"], stillActive: false });
    assert.equal(dup.effect, "none");
    assert.equal(dup.state, flow);
    const freeze = viewChanged(flow, ["qa-2", "qa-3"]);
    assert.equal(freeze.effect, "none");
    assert.equal(freeze.state.currentId, "qa-2");
    flow = freeze.state;
  }
});
