import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";
import {
  judgeRequirementWake,
  parseRequirementLabels,
  parseDeferReason,
  fingerprintEmptyFacts,
  isObservationComplete,
  sha256Hex,
  REQUIREMENT_WAKE_DEFER_PREFIX,
  REQUIREMENT_WAKE_MESSAGE_PREFIX,
  type RequirementWakeChildFact,
  type RequirementWakeFacts,
  type RequirementWakeItemFact,
} from "../../shared/requirement-wake.ts";

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const S3 = "33333333-3333-4333-8333-333333333333";
const SELF = "srv_self";

function item(id: string, over: Partial<RequirementWakeItemFact> = {}): RequirementWakeItemFact {
  return {
    id,
    title: `需求 ${id}`,
    status: "pending",
    effectiveBlockedBy: [],
    revision: 1,
    ...over,
  };
}

function child(agentId: string, status: string, labels: Record<string, string> | null = {}, over: Partial<RequirementWakeChildFact> = {}): RequirementWakeChildFact {
  return { hostId: SELF, agentId, status, labels, ...over };
}

function facts(over: Partial<RequirementWakeFacts> = {}): RequirementWakeFacts {
  return {
    goal: { visible: true, paused: false, stopped: false, lastTurnOutcome: "completed" },
    main: { settled: true },
    turn: { endedNormally: true, handledRequirementIds: [] },
    user: { justMessaged: false },
    requirements: [],
    activeChoiceCardIds: ["c-test"],
    children: [],
    observation: { directoryOk: true, localComplete: true, remotes: [] },
    previous: { remindedFingerprint: null },
    // R152：旧用例聚焦提醒正文/指纹/去重语义时默认静置已满 5 分钟且 0 在跑；静置门槛由 r152 专项覆盖。
    quietGuard: { since: 0, now: 300_000, idleThresholdMs: 300_000 },
    ...over,
  };
}

function withPrevious(prev: RequirementWakeFacts, remindedFingerprint: string | null, pendingFingerprint: string | null = null): RequirementWakeFacts {
  return { ...prev, previous: { remindedFingerprint, ...(pendingFingerprint !== null ? { pendingFingerprint } : {}) } };
}

function verdict(decision: ReturnType<typeof judgeRequirementWake>, id: string) {
  const found = decision.verdicts.find(v => v.id === id);
  assert.ok(found, `missing verdict ${id}`);
  return found;
}

// ---------------------------------------------------------------------------
// 必测反例（design-231.md「必测反例」）
// ---------------------------------------------------------------------------

test("必测反例·今天的真实场景：一条需求标 in_progress、子会话已结束，另有可开工需求 → 必须唤醒主控一次且只一次", () => {
  const f = facts({
    requirements: [
      item("R83", { title: "需求守卫", status: "in_progress", revision: 3 }),
      item("R84", { title: "小需求并行", status: "pending", revision: 1 }),
    ],
    // 子会话已结束：探针仍能看到它（idle），但已经不是 running/initializing。
    children: [child(S1, "idle", { requirement: "R83", "paseo.parent-agent-id": "main" })],
  });
  const first = judgeRequirementWake(f);
  assert.equal(first.action, "remind");
  assert.equal(first.reason, "empty_requirements");
  assert.deepEqual(first.emptyIds, ["R83", "R84"]);
  assert.equal(verdict(first, "R83").state, "empty");
  assert.equal(verdict(first, "R84").state, "empty");
  assert.ok(first.fingerprint);
  assert.equal(first.nextRememberedFingerprint, first.fingerprint);
  assert.ok(first.text?.includes("R83") && first.text?.includes("R84"));
  assert.ok(first.text?.includes("立即开工"));

  // 同一组事实再次评估（重启或下一轮都未行动）：只提醒一次。
  const again = judgeRequirementWake(withPrevious(f, first.nextRememberedFingerprint));
  assert.equal(again.action, "silent");
  assert.equal(again.reason, "dedup_same_facts");
  assert.equal(again.text, undefined);
  assert.equal(again.nextRememberedFingerprint, first.fingerprint);
});

test("必测反例·子会话在排队：仍是 running/initializing → 该需求算有人在做，不能当空着（10 分钟退出由甲调度器保证）", () => {
  // 子会话在等测试调度器名额时其宿主会话仍处于 running（排队是子会话回合内的等待，不是结束）。
  for (const status of ["running", "initializing"]) {
    const f = facts({
      requirements: [item("R83", { status: "in_progress", revision: 2 })],
      children: [child(S1, status, { requirement: "R83" })],
    });
    const d = judgeRequirementWake(f);
    assert.equal(d.action, "silent");
    assert.equal(d.reason, "no_empty");
    assert.deepEqual(d.emptyIds, []);
    assert.equal(verdict(d, "R83").state, "busy");
    assert.deepEqual(verdict(d, "R83").activeChildIds, [S1]);
    assert.equal(d.text, undefined);
  }
  // R152：只要还有子会话在跑，即使另有空着需求也静默不催派（空着事实仍可诊断）；子会话结束后才恢复提醒。
  const mixed = facts({
    requirements: [item("R83", { status: "in_progress", revision: 2 }), item("R84", { title: "另一条", status: "pending" })],
    children: [child(S1, "running", { requirement: "R83" })],
  });
  const d = judgeRequirementWake(mixed);
  assert.equal(d.action, "silent");
  assert.equal(d.reason, "empty_children_running");
  assert.equal(d.text, undefined);
  assert.deepEqual(d.emptyIds, ["R84"]);
  assert.equal(verdict(d, "R84").state, "empty");
  const afterChildEnds = judgeRequirementWake({ ...mixed, children: [child(S1, "idle", { requirement: "R83" })] });
  assert.equal(afterChildEnds.action, "remind");
  // 子会话结束（idle）后 R83 也不再有人在做，与 R84 一并重新算空着并列出。
  assert.ok(afterChildEnds.text?.includes("- R83") && afterChildEnds.text?.includes("- R84"));
});

test("必测反例·所有剩余需求都有真实依赖或在等用户 → 不提醒", () => {
  const f = facts({
    requirements: [
      item("R83", { status: "pending", effectiveBlockedBy: ["R82"] }),
      item("R84", { status: "waiting" }),
      item("R85", { status: "in_progress", effectiveBlockedBy: ["R83"] }),
    ],
  });
  const d = judgeRequirementWake(f);
  assert.equal(d.action, "silent");
  assert.equal(d.reason, "no_empty");
  assert.deepEqual(d.emptyIds, []);
  assert.equal(verdict(d, "R83").state, "blocked");
  assert.equal(verdict(d, "R84").state, "waiting_user");
  assert.equal(verdict(d, "R85").state, "blocked");
  assert.equal(d.text, undefined);
  assert.equal(d.nextRememberedFingerprint, null);
});

test("必测反例·远端主机离线 → 记未知，不误报为有人在做也不误报为空着", () => {
  const base = facts({ requirements: [item("R83", { status: "in_progress", revision: 2 })] });
  const offline = {
    ...base,
    observation: { directoryOk: true, localComplete: true, remotes: [{ serverId: "srv_home", label: "家-pc", status: "offline" as const }] },
  };
  const d1 = judgeRequirementWake(offline);
  assert.equal(d1.action, "silent");
  assert.equal(d1.reason, "observation_incomplete");
  assert.deepEqual(d1.emptyIds, []);
  assert.deepEqual(d1.unknownIds, ["R83"]);
  assert.equal(verdict(d1, "R83").state, "unknown");
  assert.equal(d1.text, undefined);

  // 不得当作有人在做：离线前已提醒的事实指纹在离线期间冻结，恢复后同一事实不重复提醒也不重置。
  const online = judgeRequirementWake(base);
  assert.equal(online.action, "remind");
  const offlineWithPrev = judgeRequirementWake(withPrevious(offline, online.fingerprint));
  assert.equal(offlineWithPrev.action, "silent");
  assert.equal(offlineWithPrev.nextRememberedFingerprint, online.fingerprint);
  const recovered = judgeRequirementWake(withPrevious(base, offlineWithPrev.nextRememberedFingerprint));
  assert.equal(recovered.action, "silent");
  assert.equal(recovered.reason, "dedup_same_facts");
});

test("必测反例·用户停止目标 → 零提醒（手动暂停同理）", () => {
  const reqs = [item("R83", { status: "in_progress" })];
  for (const [label, goal] of [
    ["手动暂停", { visible: true, paused: true, stopped: false, lastTurnOutcome: "completed" as const }],
    ["手动停止", { visible: true, paused: false, stopped: true, lastTurnOutcome: "completed" as const }],
    ["目标关闭/删除", { visible: false, paused: false, stopped: false, lastTurnOutcome: "completed" as const }],
    ["上一回合被用户中止", { visible: true, paused: false, stopped: true, lastTurnOutcome: "canceled" as const }],
  ] as const) {
    const d = judgeRequirementWake(facts({ goal, requirements: reqs, previous: { remindedFingerprint: "prev-fp" } }));
    assert.equal(d.action, "inactive", label);
    assert.equal(d.text, undefined, label);
    assert.equal(d.nextRememberedFingerprint, "prev-fp", label);
  }
  // 上一回合失败/取消且目标事实未恢复：不是「一轮正常结束」，不发。
  for (const outcome of ["failed", "canceled", "unknown", null] as const) {
    const d = judgeRequirementWake(facts({
      goal: { visible: true, paused: false, stopped: false, lastTurnOutcome: outcome },
      turn: { endedNormally: false, handledRequirementIds: [] },
      requirements: reqs,
    }));
    assert.equal(d.action, "inactive");
    assert.equal(d.reason, "turn_not_normal");
    assert.equal(d.text, undefined);
  }
  // 主控仍在运行/新一轮待处理：不允许插入提醒。
  const busyMain = judgeRequirementWake(facts({ main: { settled: false }, requirements: reqs }));
  assert.equal(busyMain.action, "inactive");
  assert.equal(busyMain.reason, "main_not_settled");
});

// ---------------------------------------------------------------------------
// 派单要求的额外必测反例
// ---------------------------------------------------------------------------

test("多需求共用一个会话：运行中同时覆盖多条；结束后一次提醒列全，且只再提醒一次", () => {
  const reqs = [
    item("R83", { status: "in_progress", revision: 2 }),
    item("R84", { status: "in_progress", revision: 1 }),
    item("R85", { status: "pending", revision: 1 }),
  ];
  const sharedRunning = facts({ requirements: reqs, children: [child(S1, "running", { requirement: "R84, R83" })] });
  const during = judgeRequirementWake(sharedRunning);
  assert.equal(during.action, "silent");
  assert.equal(during.reason, "empty_children_running");
  assert.equal(during.text, undefined);
  assert.deepEqual(during.emptyIds, ["R85"]);
  assert.equal(verdict(during, "R83").state, "busy");
  assert.equal(verdict(during, "R84").state, "busy");
  assert.deepEqual(verdict(during, "R83").activeChildIds, [S1]);

  // 共用的会话结束：R83、R84 同时变空，与新空着的 R85 一起只提醒一次。
  const sharedEnded = facts({ requirements: reqs, children: [child(S1, "idle", { requirement: "R84, R83" })] });
  const after = judgeRequirementWake(withPrevious(sharedEnded, during.nextRememberedFingerprint));
  assert.equal(after.action, "remind");
  assert.deepEqual(after.emptyIds, ["R83", "R84", "R85"]);
  assert.notEqual(after.fingerprint, during.fingerprint);
  assert.ok(after.text?.includes("R83") && after.text?.includes("R84") && after.text?.includes("R85"));
  const repeat = judgeRequirementWake(withPrevious(sharedEnded, after.nextRememberedFingerprint));
  assert.equal(repeat.action, "silent");
  assert.equal(repeat.reason, "dedup_same_facts");
});

test("会话结束与提醒发送同时发生：结束事件恰逢提醒在途/重复投递，只有一个提醒被确认；先看到运行中也不会漏", () => {
  const reqs = [item("R83", { status: "in_progress", revision: 2 })];
  const running = facts({ requirements: reqs, children: [child(S1, "running", { requirement: "R83" })] });
  const ended = facts({ requirements: reqs, children: [child(S1, "idle", { requirement: "R83" })] });

  // 时序 A：探查快照仍为 running → 本次不提醒；结束事件随后到达，下一拍提醒且只提醒一次。
  const beforeEnd = judgeRequirementWake(withPrevious(running, null));
  assert.equal(beforeEnd.action, "silent");
  assert.equal(beforeEnd.reason, "no_empty");
  const afterEnd = judgeRequirementWake(withPrevious(ended, beforeEnd.nextRememberedFingerprint));
  assert.equal(afterEnd.action, "remind");
  assert.ok(afterEnd.fingerprint);
  // 结束事件与投递完成通知几乎同时到达，触发第二次评估：同一事实指纹去重。
  const simultaneousDeliveryAck = judgeRequirementWake(withPrevious(ended, afterEnd.nextRememberedFingerprint));
  assert.equal(simultaneousDeliveryAck.action, "silent");
  assert.equal(simultaneousDeliveryAck.reason, "dedup_same_facts");

  // 时序 B：探查已看到 idle → 先落盘待发（pendingFingerprint）再发送；发送在途重启，旧事件再次触发评估。
  const claimed = judgeRequirementWake(ended);
  assert.equal(claimed.action, "remind");
  const inFlight = judgeRequirementWake(withPrevious(ended, null, claimed.nextRememberedFingerprint));
  assert.equal(inFlight.action, "silent");
  assert.equal(inFlight.reason, "already_pending");
  assert.equal(inFlight.nextRememberedFingerprint, null);
  // 确认送达后写入 remindedFingerprint；随后同一拍的重复结束事件不产生第二条提醒。
  const delivered = judgeRequirementWake(withPrevious(ended, claimed.nextRememberedFingerprint));
  assert.equal(delivered.action, "silent");
  assert.equal(delivered.reason, "dedup_same_facts");
  assert.equal(delivered.text, undefined);
});

test("探查只拿到部分主机：已探到的运行中子会话仍算有人在做，但其余需求一律未知不提醒", () => {
  const f = facts({
    requirements: [
      item("R83", { status: "in_progress" }),
      item("R84", { status: "in_progress", revision: 4 }),
    ],
    children: [child(S2, "running", { requirement: "R83" }, { hostId: "srv_cage" })],
    observation: {
      directoryOk: true,
      localComplete: true,
      remotes: [
        { serverId: "srv_cage", label: "cage", status: "complete" },
        { serverId: "srv_home", label: "家-pc", status: "failed" },
      ],
    },
  });
  const d = judgeRequirementWake(f);
  assert.equal(d.action, "silent");
  assert.equal(d.reason, "observation_incomplete");
  assert.equal(verdict(d, "R83").state, "busy");
  assert.equal(verdict(d, "R84").state, "unknown");
  assert.deepEqual(d.emptyIds, []);
  assert.deepEqual(d.unknownIds, ["R84"]);
  assert.equal(d.text, undefined);

  // 本机探查失败 / 主机目录读取失败：连一条都不能断言为空着。
  const localFailed = judgeRequirementWake(facts({
    requirements: [item("R83")],
    observation: { directoryOk: true, localComplete: false, localError: "timeout", remotes: [] },
  }));
  assert.equal(localFailed.action, "silent");
  assert.equal(localFailed.reason, "observation_incomplete");
  assert.deepEqual(localFailed.unknownIds, ["R83"]);
  const directoryFailed = judgeRequirementWake(facts({
    requirements: [item("R83")],
    observation: { directoryOk: false, localComplete: true, remotes: [] },
  }));
  assert.equal(directoryFailed.action, "silent");
  assert.deepEqual(directoryFailed.unknownIds, ["R83"]);
  // 本机 + 全部远端都完整时才算完整；远端完整探到的运行中子会话同样覆盖需求。
  assert.equal(isObservationComplete(f.observation), false);
  assert.equal(isObservationComplete({ directoryOk: true, localComplete: true, remotes: [{ serverId: "srv_home", status: "complete" }] }), true);
  const remoteOnly = judgeRequirementWake(facts({
    requirements: [item("R83")],
    observation: { directoryOk: true, localComplete: true, remotes: [{ serverId: "srv_home", label: "家-pc", status: "complete" }] },
  }));
  assert.equal(remoteOnly.action, "remind");
});

test("重启后不重复提醒：持久化的已提醒指纹经序列化恢复后抑制同一事实组；仅 revision 变化不重置，实质事实变化才再提醒", () => {
  const f = facts({
    requirements: [item("R83", { status: "in_progress", revision: 2 }), item("R84", { status: "pending", revision: 1 })],
    children: [child(S1, "idle", { requirement: "R83" })],
  });
  const beforeRestart = judgeRequirementWake(f);
  assert.equal(beforeRestart.action, "remind");
  // 模拟把 nextRememberedFingerprint 写入目标持久文档 → 插件重启 → JSON 往返读出。
  const persisted = JSON.parse(JSON.stringify({ remindedFingerprint: beforeRestart.nextRememberedFingerprint }));
  assert.equal(typeof persisted.remindedFingerprint, "string");
  const afterRestart = judgeRequirementWake(withPrevious(f, persisted.remindedFingerprint));
  assert.equal(afterRestart.action, "silent");
  assert.equal(afterRestart.reason, "dedup_same_facts");
  assert.equal(afterRestart.text, undefined);
  // 事实变化一：新增一条需求 → 新事实组，再提醒一次。
  const added = judgeRequirementWake(withPrevious({ ...f, requirements: [...f.requirements, item("R85", { status: "pending" })] }, persisted.remindedFingerprint));
  assert.equal(added.action, "remind");
  assert.deepEqual(added.emptyIds, ["R83", "R84", "R85"]);
  assert.notEqual(added.fingerprint, beforeRestart.fingerprint);
  // 事实变化二（r2-10）：仅 revision 递增（重写同值，空着集合与实质事实未变）→ 稳定语义指纹不变、仍去重静默。
  const revised = judgeRequirementWake(withPrevious({
    ...f,
    requirements: [item("R83", { status: "in_progress", revision: 3 }), item("R84", { status: "pending", revision: 1 })],
  }, persisted.remindedFingerprint));
  assert.equal(revised.action, "silent");
  assert.equal(revised.reason, "dedup_same_facts");
  assert.equal(revised.fingerprint, beforeRestart.fingerprint);
  // 事实变化三：实质事实变化（空着 R84 的剩余量 medium→large）→ 新事实组，再提醒一次。
  const substantive = judgeRequirementWake(withPrevious({
    ...f,
    requirements: [item("R83", { status: "in_progress", revision: 3 }), item("R84", { status: "pending", revision: 1, size: "large" })],
  }, persisted.remindedFingerprint));
  assert.equal(substantive.action, "remind");
  assert.notEqual(substantive.fingerprint, beforeRestart.fingerprint);
});

test("用户刚发消息时让位：有真实用户消息待处理时零提醒且不记指纹；之后主控正常结束同一事实仍能提醒", () => {
  const f = facts({
    requirements: [item("R83", { status: "in_progress", revision: 2 })],
    children: [child(S1, "idle", { requirement: "R83" })],
  });
  const yielding = judgeRequirementWake({ ...f, user: { justMessaged: true } });
  assert.equal(yielding.action, "yield_user");
  assert.equal(yielding.reason, "user_just_messaged");
  assert.equal(yielding.text, undefined);
  assert.equal(yielding.nextRememberedFingerprint, null);
  assert.equal(yielding.fingerprint, null, "让位用户时不形成空着提醒组指纹；原始 emptyIds 仍可诊断");
  assert.deepEqual(yielding.emptyIds, ["R83"]);

  // 若上一组事实已提醒过，用户插话时让位但保留原指纹，不误清空也不重复记。
  const prev = judgeRequirementWake(f);
  const yieldingWithPrev = judgeRequirementWake({ ...withPrevious(f, prev.fingerprint), user: { justMessaged: true } });
  assert.equal(yieldingWithPrev.action, "yield_user");
  assert.equal(yieldingWithPrev.text, undefined);
  assert.equal(yieldingWithPrev.nextRememberedFingerprint, prev.fingerprint);

  // 用户回合结束后，主控正常完成且仍未行动：首次（prev=null）提醒一次；若之前已提醒过同一事实则保持去重。
  const later = judgeRequirementWake(f);
  assert.equal(later.action, "remind");
  assert.equal(later.nextRememberedFingerprint, later.fingerprint);
  const laterAfterPrev = judgeRequirementWake(withPrevious(f, prev.fingerprint));
  assert.equal(laterAfterPrev.action, "silent");
  assert.equal(laterAfterPrev.reason, "dedup_same_facts");
});

// ---------------------------------------------------------------------------
// 设计稿乙节其余条目：未带标签、原因过期、主控本轮处理、状态表与指纹
// ---------------------------------------------------------------------------

test("未归属的运行中子会话（R91/R152）：有子会话在跑时不催派空着需求（诊断仍列出未归属）；R112 waiting 失联提醒仍可附带完整 agentId/主机/标题与 requirement_upsert 写法", () => {
  const untagged = child(S2, "running", { "paseo.parent-agent-id": "main" }, { title: "旧派单" });
  // 只有空着需求 R84 但有子会话在跑：R152 静默不发空着催派，未归属诊断仍保留。
  const d = judgeRequirementWake(facts({
    requirements: [item("R84", { status: "pending" })],
    children: [untagged],
  }));
  assert.equal(d.action, "silent");
  assert.equal(d.reason, "empty_children_running");
  assert.equal(d.text, undefined);
  assert.deepEqual(d.emptyIds, ["R84"]);
  assert.equal(d.unassignedRunningChildren.length, 1);
  assert.equal(d.unassignedRunningChildren[0]!.agentId, S2);
  // 未带标签的旧会话绝不会让其他需求被算作 busy。
  assert.equal(verdict(d, "R84").state, "empty");

  // R112 waiting 失联提醒独立及时发出，未归属提示与空着段无关，仍随该条提醒完整展示。
  const withWaiting = judgeRequirementWake(facts({
    requirements: [item("R84", { status: "pending" }), item("R86", { title: "等待卡已丢", status: "waiting" })],
    children: [untagged],
    activeChoiceCardIds: [],
  }));
  assert.equal(withWaiting.action, "remind");
  assert.equal(withWaiting.reason, "waiting_without_card");
  assert.ok(withWaiting.text?.includes("待确认失联") && withWaiting.text?.includes("- R86"));
  assert.ok(!withWaiting.text?.includes("【需求守卫 · 空着的需求请立即开工】"));
  assert.ok(withWaiting.text?.includes(S2), "完整 agentId");
  assert.ok(withWaiting.text?.includes(`主机 ${SELF}`) && withWaiting.text?.includes("旧派单"), "主机与标题");
  assert.ok(withWaiting.text?.includes("未归属"));
  assert.ok(withWaiting.text?.includes("requirement_upsert") && withWaiting.text?.includes("assignees"));
  assert.ok(withWaiting.text?.includes(`"id":"R86"`) && withWaiting.text?.includes(`"${S2}"`), "给出可直接照做的登记写法");
  assert.ok(withWaiting.text?.includes("不影响这些旧会话"));

  // 所有需求都忙、只剩未归属旧会话：不因提示补标签而单独打扰主控。
  const busyOnly = judgeRequirementWake(facts({
    requirements: [item("R83", { status: "in_progress" })],
    children: [child(S1, "running", { requirement: "R83" }), untagged],
  }));
  assert.equal(busyOnly.action, "silent");
  assert.equal(busyOnly.text, undefined);
  assert.equal(busyOnly.unassignedRunningChildren.length, 1);
  // 空白/只有逗号的标签等同未带标签。
  const blank = judgeRequirementWake(facts({ children: [child(S3, "running", { requirement: " , " })] }));
  assert.equal(blank.unassignedRunningChildren.some(c => c.agentId === S3), true);
});

test("原因过期：写明「暂不开工：」并引用运行中会话时暂缓；该会话结束后原因自动失效、需求重新算空着并提醒", () => {
  const note = `${REQUIREMENT_WAKE_DEFER_PREFIX}等会话 ${S1} 收尾后继续改同一处代码`;
  const reqs = [item("R83", { status: "pending", revision: 2, latestNote: note })];
  const whileRunning = facts({ requirements: reqs, children: [child(S1, "running", { "paseo.parent-agent-id": "main" })] });
  const d1 = judgeRequirementWake(whileRunning);
  assert.equal(d1.action, "silent");
  assert.equal(d1.reason, "no_empty");
  assert.equal(verdict(d1, "R83").state, "deferred");
  assert.equal(verdict(d1, "R83").reasonExpired, false);
  assert.deepEqual(verdict(d1, "R83").referencedSessionIds, [S1]);
  assert.equal(d1.nextRememberedFingerprint, null);
  // 被引用会话是未带 requirement 标签的运行中会话：仍单独列出提示补归属。
  assert.equal(d1.unassignedRunningChildren.length, 1);

  // 会话结束（idle）→ 原因自动失效 → 重新算空着 → 必须提醒，且说明原因已失效。
  const afterEnd = judgeRequirementWake(facts({ requirements: reqs, children: [child(S1, "idle", { "paseo.parent-agent-id": "main" })] }));
  assert.equal(afterEnd.action, "remind");
  assert.deepEqual(afterEnd.emptyIds, ["R83"]);
  assert.equal(verdict(afterEnd, "R83").state, "empty");
  assert.equal(verdict(afterEnd, "R83").reasonExpired, true);
  assert.ok(afterEnd.text?.includes("原因已失效"));
  assert.ok(afterEnd.text?.includes(S1.slice(0, 8)));
  // 仅提醒一次。
  const repeat = judgeRequirementWake(withPrevious(facts({ requirements: reqs, children: [child(S1, "idle")] }), afterEnd.nextRememberedFingerprint));
  assert.equal(repeat.action, "silent");
  assert.equal(repeat.reason, "dedup_same_facts");
});

test("原因过期边界：引用多个会话时任一结束即失效；引用会话在完整探查中消失视为已结束；覆盖不完整时不冒充失效也不提醒", () => {
  const note = `${REQUIREMENT_WAKE_DEFER_PREFIX}等 ${S1} 与 ${S2} 两个会话结束`;
  const reqs = [item("R83", { status: "in_progress", revision: 2, latestNote: note })];
  // 两个都在运行 → 有效暂缓。
  const bothRunning = judgeRequirementWake(facts({ requirements: reqs, children: [child(S1, "running"), child(S2, "initializing")] }));
  assert.equal(verdict(bothRunning, "R83").state, "deferred");
  assert.equal(bothRunning.text, undefined);
  // 任一结束 → 原因失效；但 R152：仍有子会话在跑（S1 running）→ 空着催派静默，失效诊断保留。
  const oneEnded = judgeRequirementWake(facts({ requirements: reqs, children: [child(S1, "running", { requirement: "R90" }), child(S2, "idle", { requirement: "R90" })] }));
  assert.equal(oneEnded.action, "silent");
  assert.equal(oneEnded.reason, "empty_children_running");
  assert.equal(oneEnded.text, undefined);
  assert.equal(verdict(oneEnded, "R83").reasonExpired, true);
  assert.deepEqual(verdict(oneEnded, "R83").referencedSessionIds, [S1, S2]);
  assert.deepEqual(verdict(oneEnded, "R83").expiredSessionIds, [S2]);
  assert.deepEqual(oneEnded.unassignedRunningChildren.map(entry => entry.agentId), [S1]);
  // 两个会话都已归档/不在快照里（完整覆盖下找不到）→ 视为结束，原因失效。
  const bothGone = judgeRequirementWake(facts({ requirements: reqs, children: [] }));
  assert.equal(bothGone.action, "remind");
  assert.equal(verdict(bothGone, "R83").reasonExpired, true);
  // oneEnded 的 expiredSessionIds 已验证只含真正失效的 S2，不含仍在运行的 S1（见上方断言）。
  // 两个都不在快照里时，二者都已失效，依据行完整点名。
  const expiredLine = bothGone.text!.split("\n").find(line => line.startsWith("- R83「"))!;
  assert.ok(expiredLine.includes(S2.slice(0, 8)));
  assert.ok(expiredLine.includes(S1.slice(0, 8)));
  assert.ok(expiredLine.includes("已结束，原因已失效"));
  // 覆盖不完整且引用会话缺失：不能确认它已结束 → 未知，不提醒。
  const partialMissing = judgeRequirementWake(facts({
    requirements: [item("R83", { status: "in_progress", revision: 2, latestNote: `${REQUIREMENT_WAKE_DEFER_PREFIX}等 ${S3}` })],
    children: [],
    observation: { directoryOk: true, localComplete: true, remotes: [{ serverId: "srv_x", status: "offline" }] },
  }));
  assert.equal(partialMissing.action, "silent");
  assert.equal(verdict(partialMissing, "R83").state, "unknown");
  assert.equal(partialMissing.text, undefined);
});

test("原因解析：只认「暂不开工：」/「暂不开工:」前缀；无会话引用的原因持续有效直到被改写；普通备注不算原因", () => {
  assert.deepEqual(parseRequirementLabels({ requirement: " R83 , R84,R83, " }), ["R83", "R84"]);
  assert.deepEqual(parseRequirementLabels({ requirement: "" }), []);
  assert.deepEqual(parseRequirementLabels({ other: "R83" }), []);
  assert.deepEqual(parseDeferReason(`${REQUIREMENT_WAKE_DEFER_PREFIX}等用户确认视觉稿`), { reason: "等用户确认视觉稿", sessionIds: [] });
  assert.deepEqual(parseDeferReason("暂不开工: 等用户确认"), { reason: "等用户确认", sessionIds: [] });
  assert.equal(parseDeferReason("暂不开工：   "), null);
  assert.equal(parseDeferReason("正在处理 R83"), null);
  assert.equal(parseDeferReason(undefined), null);

  // 无会话引用的原因：不因别的会话结束而失效，也不因每轮无人行动而重复提醒。
  const reqs = (note: string, revision: number) => [item("R83", { status: "pending", revision, latestNote: note })];
  const deferred = judgeRequirementWake(facts({ requirements: reqs("暂不开工：等用户确认视觉稿", 2), children: [child(S1, "idle")] }));
  assert.equal(deferred.action, "silent");
  assert.equal(verdict(deferred, "R83").state, "deferred");
  // 主控改写为普通进展（不再带原因前缀）→ 重新算空着并提醒。
  const overwritten = judgeRequirementWake(facts({ requirements: reqs("已拆分步骤，尚未派单", 3), children: [child(S1, "idle")] }));
  assert.equal(overwritten.action, "remind");
  assert.equal(verdict(overwritten, "R83").state, "empty");
  // 普通备注（没有原因前缀）不被误当作暂不开工原因。
  const plainNote = judgeRequirementWake(facts({ requirements: reqs("先修 A 再修 B", 2) }));
  assert.equal(plainNote.action, "remind");
});

test("原因引用会话同时该需求有带标签的运行中子会话：有人在做优先；会话结束后原因过期并重新变为空着", () => {
  const reqs = [item("R83", { status: "in_progress", revision: 2, latestNote: `${REQUIREMENT_WAKE_DEFER_PREFIX}等 ${S1}` })];
  const busy = judgeRequirementWake(facts({ requirements: reqs, children: [child(S1, "running", { requirement: "R83" })] }));
  assert.equal(busy.action, "silent");
  assert.equal(verdict(busy, "R83").state, "busy");
  const ended = judgeRequirementWake(facts({ requirements: reqs, children: [child(S1, "idle", { requirement: "R83" })] }));
  assert.equal(ended.action, "remind");
  assert.equal(verdict(ended, "R83").state, "empty");
  assert.equal(verdict(ended, "R83").reasonExpired, true);
});

test("主控本轮自己处理过的需求不算空着；其他空着照常提醒；下一轮仍无人执行会重新提醒", () => {
  const reqs = [
    item("R83", { status: "in_progress", revision: 5 }),
    item("R84", { status: "pending", revision: 1 }),
  ];
  const handled = judgeRequirementWake(facts({
    requirements: reqs,
    turn: { endedNormally: true, handledRequirementIds: ["R83"] },
  }));
  assert.equal(handled.action, "remind");
  assert.deepEqual(handled.emptyIds, ["R84"]);
  assert.equal(verdict(handled, "R83").state, "main_handled");
  assert.ok(!handled.text?.includes("R83"));

  const onlyHandled = judgeRequirementWake(facts({
    requirements: [reqs[0]!],
    turn: { endedNormally: true, handledRequirementIds: ["R83"] },
  }));
  assert.equal(onlyHandled.action, "silent");
  assert.equal(onlyHandled.reason, "no_empty");
  assert.equal(onlyHandled.nextRememberedFingerprint, null);

  // 下一轮主控没再处理 R83（也没派子会话）：重新算空着并提醒。
  const nextTurn = judgeRequirementWake(withPrevious(facts({ requirements: [reqs[0]!] }), onlyHandled.nextRememberedFingerprint));
  assert.equal(nextTurn.action, "remind");
  assert.deepEqual(nextTurn.emptyIds, ["R83"]);
});

test("状态表优先级与旧数据：closed/merged > waiting > blocked > busy > main_handled > deferred > unknown > empty", () => {
  const withNote = `${REQUIREMENT_WAKE_DEFER_PREFIX}稍后`;
  const all = [
    item("R80", { status: "done", latestNote: withNote }),
    item("R81", { status: "cancelled", mergedInto: "R80", latestNote: withNote }),
    item("R82", { status: "waiting", latestNote: withNote }),
    item("R83", { status: "pending", effectiveBlockedBy: ["R99"], latestNote: withNote }),
    item("R84", { status: "in_progress", latestNote: withNote }),
    item("R85", { status: "pending", latestNote: withNote }),
    item("R86", { status: "pending", latestNote: withNote }),
  ];
  const d = judgeRequirementWake(facts({
    requirements: all,
    children: [child(S1, "running", { requirement: "R84" }), child(S2, "running")],
    turn: { endedNormally: true, handledRequirementIds: ["R85"] },
  }));
  assert.equal(verdict(d, "R80").state, "closed");
  assert.equal(verdict(d, "R81").state, "closed");
  assert.equal(verdict(d, "R82").state, "waiting_user");
  assert.equal(verdict(d, "R83").state, "blocked");
  assert.equal(verdict(d, "R84").state, "busy");
  assert.equal(verdict(d, "R85").state, "main_handled");
  assert.equal(verdict(d, "R86").state, "deferred");
  assert.equal(d.action, "silent");
  assert.equal(d.reason, "no_empty");
  assert.deepEqual(d.emptyIds, []);
  // 生效阻塞已解除（effectiveBlockedBy=[]，例如被等需求已关闭由共享 effectiveBlockedBy 过滤掉）→ 变成空着并提醒。
  const unblocked = judgeRequirementWake(facts({
    requirements: [item("R83", { status: "pending", effectiveBlockedBy: [], revision: 2 })],
  }));
  assert.equal(verdict(unblocked, "R83").state, "empty");
  assert.equal(unblocked.action, "remind");
});

test("指纹确定性：输入顺序/标签顺序/空白不影响同一事实组；空着集合成员、状态或 size/assignees/blockedBy/原因等实质事实变化才产生新指纹（不含 revision）", () => {
  const reqs = [item("R83", { status: "in_progress", revision: 2 }), item("R84", { status: "pending", revision: 1 })];
  const a = judgeRequirementWake(facts({ requirements: reqs, children: [child(S1, "idle", { requirement: "R83" })] }));
  const b = judgeRequirementWake(facts({ requirements: [...reqs].reverse(), children: [child(S2, "idle", { requirement: "R84,R83" }), child(S1, "idle", { requirement: " R83 " })] }));
  assert.equal(a.action, "remind");
  assert.equal(a.fingerprint, b.fingerprint);
  assert.equal(a.text, b.text);
  // R2 排在 R10 前。
  const numeric = fingerprintEmptyFacts([{ id: "R10", status: "pending", revision: 1 }, { id: "R2", status: "pending", revision: 1 }]);
  const numeric2 = fingerprintEmptyFacts([{ id: "R2", status: "pending", revision: 1 }, { id: "R10", status: "pending", revision: 1 }]);
  assert.equal(numeric, numeric2);
  assert.equal(fingerprintEmptyFacts([]), null);
  // 状态变化 → 新指纹。
  const statusChanged = judgeRequirementWake(facts({
    requirements: [item("R83", { status: "pending", revision: 2 }), reqs[1]!],
    children: [],
  }));
  assert.notEqual(statusChanged.fingerprint, a.fingerprint);
  // r2-10：仅修订号递增 → 稳定语义指纹不变（绝不刷新 3 次预算）。
  const revisionChanged = judgeRequirementWake(facts({
    requirements: [item("R83", { status: "in_progress", revision: 3 }), reqs[1]!],
    children: [],
  }));
  assert.equal(revisionChanged.fingerprint, a.fingerprint);
  assert.equal(fingerprintEmptyFacts([{ id: "R84", status: "pending", revision: 1 }]), fingerprintEmptyFacts([{ id: "R84", status: "pending", revision: 99 }]));
  // 实质事实变化：剩余量 size / 登记 assignees / 依赖 blockedBy 任一变化 → 新指纹。
  for (const [label, patch] of [
    ["size", { size: "large" as const }],
    ["assignees", { assignees: [S1] }],
    ["effectiveBlockedBy", { effectiveBlockedBy: ["R82"] }],
  ] as const) {
    const substantive = judgeRequirementWake(facts({
      requirements: [item("R83", { status: "in_progress", revision: 2, ...patch }), reqs[1]!],
      children: [child(S1, "idle", { requirement: "R83" }), child(S2, "idle", { requirement: "R84,R83" })],
    }));
    assert.notEqual(substantive.fingerprint, a.fingerprint, `${label} 实质变化必须改变指纹`);
  }
});

test("提醒正文：列编号与依据、要求立即开工/设真实依赖/写原因；消息命名空间属于插件通知而非自动续跑", () => {
  const d = judgeRequirementWake(facts({
    requirements: [
      item("R83", { title: "  很长的\n标题带换行  ", status: "in_progress", revision: 2 }),
      item("R84", { title: "待办项", status: "pending", revision: 1 }),
    ],
    children: [child(S1, "idle", { requirement: "R83" })],
  }));
  assert.equal(d.action, "remind");
  const text = d.text!;
  assert.ok(text.includes("- R83「很长的 标题带换行」：in_progress，无运行中的在办子会话（assignees 未登记到本需求，也无 requirement 标签指向本需求），主控本轮未处理"));
  assert.ok(text.includes("- R84「待办项」：pending，无运行中的在办子会话（assignees 未登记到本需求，也无 requirement 标签指向本需求），主控本轮未处理"));
  assert.ok(text.includes("create_agent"));
  assert.ok(text.includes("labels 写 requirement=<编号>"));
  assert.ok(text.includes("暂不开工："));
  assert.ok(text.includes("blockedBy"));
  assert.ok(text.includes("waiting"));
  assert.ok(!/\/goal\b/.test(text), "插件文案不得含裸 /goal");
  assert.equal(REQUIREMENT_WAKE_MESSAGE_PREFIX.startsWith("session-workbench:"), true);
  assert.equal(REQUIREMENT_WAKE_MESSAGE_PREFIX.includes("goal-continue"), false);
  assert.equal(REQUIREMENT_WAKE_MESSAGE_PREFIX.includes("goal-relay"), false);
  assert.equal(REQUIREMENT_WAKE_MESSAGE_PREFIX.includes("choices"), false);
});

test("不修改入参：判定前后深拷贝一致", () => {
  const f = facts({
    requirements: [item("R84"), item("R83", { status: "in_progress", revision: 2 })],
    children: [child(S1, "idle", { requirement: "R83" }), child(S2, "running")],
  });
  const snapshot = JSON.stringify(f);
  const d = judgeRequirementWake(f);
  assert.equal(d.action, "silent");
  assert.equal(d.reason, "empty_children_running");
  assert.equal(JSON.stringify(f), snapshot);
  assert.deepEqual(d.verdicts.map(v => v.id), ["R83", "R84"]);
});

test("纯 JS SHA-256 指纹哈希：零 node 依赖且与标准向量/非 ASCII 字节一致", () => {
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const samples = [
    "R83:in_progress:2|R84:pending:1", "中文需求·守卫", "emoji-😀-𠮷", "a".repeat(1000),
    ...[0, 1, 53, 54, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129].map(n => "a".repeat(n)),
    "\ud800", "\udc00", "a\ud800b", "\ud83d", "中文\udfff尾", "\ud800\ud800\udc00",
  ];
  for (const sample of samples) {
    assert.equal(sha256Hex(sample), createHash("sha256").update(sample, "utf8").digest("hex"), sample.slice(0, 30));
  }
});

test("abandonedFingerprint：有界放弃的同一事实不自动重建提醒，事实变化或正常离开空着态后可重新开始", () => {
  const base = facts({ requirements: [item("R83", { status: "in_progress", revision: 2 })] });
  const fp = judgeRequirementWake(base).fingerprint!;
  const abandoned = judgeRequirementWake({ ...base, previous: { remindedFingerprint: null, abandonedFingerprint: fp } });
  assert.equal(abandoned.action, "silent");
  assert.equal(abandoned.reason, "abandoned_same_facts");
  assert.equal(abandoned.text, undefined);
  assert.equal(abandoned.nextRememberedFingerprint, null);
  // 事实变化（新增空着需求）→ 新指纹可正常提醒。
  const changed = judgeRequirementWake({
    ...base,
    requirements: [...base.requirements, item("R84")],
    previous: { remindedFingerprint: null, abandonedFingerprint: fp },
  });
  assert.equal(changed.action, "remind");
  assert.deepEqual(changed.emptyIds, ["R83", "R84"]);
  // 正常离开空着态（waiting）→ 清空基线，未来再空着可重新提醒。
  const left = judgeRequirementWake({
    ...base,
    requirements: [item("R83", { status: "waiting", revision: 2 })],
    previous: { remindedFingerprint: null, abandonedFingerprint: fp },
  });
  assert.equal(left.action, "silent");
  assert.equal(left.reason, "no_empty");
  assert.equal(left.nextRememberedFingerprint, null);
});
