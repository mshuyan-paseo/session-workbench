import assert from "node:assert/strict";
import { test } from "vitest";
import {
  judgeRequirementWake,
  type RequirementWakeChildFact,
  type RequirementWakeFacts,
  type RequirementWakeItemFact,
  type RequirementWakeObservation,
} from "../../shared/requirement-wake.ts";

/**
 * 派单 240-B / R92.3：同一组空着事实，上次提醒送达后主控又正常结束新的一轮仍无人处理 → 可再次提醒，
 * 同一组事实累计最多 3 次，之后静默到事实变化；计数与轮次持久化、重启不重复发送。
 */

const S1 = "11111111-1111-4111-8111-111111111111";
const SELF = "self";
const COMPLETE: RequirementWakeObservation = { directoryOk: true, localComplete: true, remotes: [] };

function item(id: string, over: Partial<RequirementWakeItemFact> = {}): RequirementWakeItemFact {
  return { id, title: `需求 ${id}`, status: "pending", effectiveBlockedBy: [], revision: 1, ...over };
}

function child(agentId: string, status: string, labels: Record<string, string> | null = {}): RequirementWakeChildFact {
  return { hostId: SELF, agentId, status, labels };
}

function facts(over: Partial<RequirementWakeFacts> = {}): RequirementWakeFacts {
  return {
    goal: { visible: true, paused: false, stopped: false, lastTurnOutcome: "completed" },
    main: { settled: true },
    turn: { endedNormally: true, handledRequirementIds: [], turnId: "T1" },
    user: { justMessaged: false },
    requirements: [item("R84", { title: "空着的小修", status: "pending", revision: 2 })],
    activeChoiceCardIds: ["c-test"],
    children: [child(S1, "idle", { requirement: "R84" })],
    observation: COMPLETE,
    previous: { remindedFingerprint: null },
    quietGuard: { since: 0, now: 300_000, idleThresholdMs: 300_000 },
    ...over,
  };
}

interface Persisted {
  remindedFingerprint: string | null;
  remindedCount?: number;
  remindedTurnId?: string | null;
  committedTurnId?: string | null;
}

/** 模拟引擎把「提醒送达」写回持久目标文档（计数 + 送达时所处的主控回合）。 */
function delivered(prev: Persisted, decision: ReturnType<typeof judgeRequirementWake>): Persisted {
  if (decision.action !== "remind" || !decision.nextRememberedFingerprint) return prev;
  return { remindedFingerprint: decision.nextRememberedFingerprint, remindedCount: decision.nextRemindedCount, remindedTurnId: prev.committedTurnId ?? null };
}

function withPrevious(f: RequirementWakeFacts, prev: Persisted): RequirementWakeFacts {
  return { ...f, previous: { ...f.previous, ...prev } };
}

/** 主控正常结束一轮（turnId 变化）；若持久状态记录了上一轮，则同时推进「当前已完成回合」。 */
function turn(f: RequirementWakeFacts, turnId: string, over: Partial<RequirementWakeFacts> = {}): RequirementWakeFacts {
  return { ...f, turn: { endedNormally: true, handledRequirementIds: [], turnId }, ...over };
}

test("R92.3 第 1/2/3 次提醒逐轮递增，第 4 次起静默到事实变化；同一回合重复评估绝不重复提醒", () => {
  const base = facts();
  // 第 1 次：T1 正常结束，仍空着 → 提醒。
  const d1 = judgeRequirementWake(turn(base, "T1"));
  assert.equal(d1.action, "remind");
  assert.equal(d1.reason, "empty_requirements");
  assert.equal(d1.nextRemindedCount, 1);
  const fp = d1.fingerprint!;
  let state: Persisted = { remindedFingerprint: null, committedTurnId: "T1" };
  state = delivered({ ...state, committedTurnId: "T1" }, d1);
  assert.deepEqual(state, { remindedFingerprint: fp, remindedCount: 1, remindedTurnId: "T1" });
  // 同一回合 T1 的重复 reconcile（hook/choices/子会话状态更新）→ 静默去重，仍保留计数 1。
  for (let i = 0; i < 3; i += 1) {
    const same = judgeRequirementWake(withPrevious(turn(base, "T1"), state));
    assert.equal(same.action, "silent");
    assert.equal(same.reason, "dedup_same_facts");
    assert.equal(same.text, undefined);
    assert.equal(same.nextRemindedCount, 1);
  }
  // 第 2 次：主控又正常结束新的一轮 T2，同一组事实无人处理 → 再次提醒，计数 2。
  const d2 = judgeRequirementWake(withPrevious(turn(base, "T2"), state));
  assert.equal(d2.action, "remind");
  assert.equal(d2.reason, "empty_requirements");
  assert.equal(d2.fingerprint, fp);
  assert.equal(d2.nextRemindedCount, 2);
  assert.ok(d2.text?.includes("- R84"));
  state = delivered({ ...state, committedTurnId: "T2" }, d2);
  assert.equal(state.remindedCount, 2);
  assert.equal(state.remindedTurnId, "T2");
  // T2 同回合重复评估 → 静默。
  assert.equal(judgeRequirementWake(withPrevious(turn(base, "T2"), state)).action, "silent");
  // 第 3 次：T3 正常结束 → 第三次提醒，计数 3。
  const d3 = judgeRequirementWake(withPrevious(turn(base, "T3"), state));
  assert.equal(d3.action, "remind");
  assert.equal(d3.nextRemindedCount, 3);
  state = delivered({ ...state, committedTurnId: "T3" }, d3);
  assert.equal(state.remindedCount, 3);
  assert.equal(state.remindedTurnId, "T3");
  // 第 4/5 次：T4、T5 正常结束仍无人处理 → 静默到事实变化，计数保持 3 不溢出。
  for (const t of ["T4", "T5", "T6"]) {
    const silent = judgeRequirementWake(withPrevious(turn(base, t), state));
    assert.equal(silent.action, "silent", t);
    assert.equal(silent.reason, "dedup_same_facts", t);
    assert.equal(silent.text, undefined, t);
    assert.equal(silent.nextRemindedCount, 3, t);
    assert.equal(silent.nextRememberedFingerprint, fp, t);
  }
  // 事实变化：新增一条空着需求 → 新指纹，重新从第 1 次开始。
  const changedFacts = turn(base, "T7", { requirements: [...base.requirements, item("R85", { title: "新空着", status: "pending", revision: 1 })] });
  const fresh = judgeRequirementWake(withPrevious(changedFacts, state));
  assert.equal(fresh.action, "remind");
  assert.notEqual(fresh.fingerprint, fp);
  assert.equal(fresh.nextRemindedCount, 1);
  assert.ok(fresh.text?.includes("- R84") && fresh.text?.includes("- R85"));
  // r2-10：同一条需求仅 revision 变化（重写同值、无实质变化）→ 稳定语义指纹不变、上限仍封顶静默，绝不重置为第 1 次。
  const revisedFacts = turn(base, "T7", { requirements: [item("R84", { title: "空着的小修", status: "pending", revision: 3 })] });
  const revised = judgeRequirementWake(withPrevious(revisedFacts, state));
  assert.equal(revised.action, "silent");
  assert.equal(revised.reason, "dedup_same_facts");
  assert.equal(revised.fingerprint, fp);
  assert.equal(revised.nextRemindedCount, 3);
  // 实质事实变化（剩余量 size 由缺省 medium 变为 large）→ 新指纹，重新从第 1 次开始。
  const substantiveFacts = turn(base, "T8", { requirements: [item("R84", { title: "空着的小修", status: "pending", revision: 4, size: "large" })] });
  const substantive = judgeRequirementWake(withPrevious(substantiveFacts, state));
  assert.equal(substantive.action, "remind");
  assert.notEqual(substantive.fingerprint, fp);
  assert.equal(substantive.nextRemindedCount, 1);
  // 事实离开空着态（有人在做）→ 清空已提醒与计数；之后同一修订再次空着可重新从第 1 次开始。
  const busyFacts = turn(base, "T7", { children: [child(S1, "running", { requirement: "R84" })] });
  const busy = judgeRequirementWake(withPrevious(busyFacts, state));
  assert.equal(busy.action, "silent");
  assert.equal(busy.reason, "no_empty");
  assert.equal(busy.nextRememberedFingerprint, null);
  assert.equal(busy.nextRemindedCount, 0);
  const backAgain = judgeRequirementWake(withPrevious(turn(base, "T8"), { remindedFingerprint: busy.nextRememberedFingerprint }));
  assert.equal(backAgain.action, "remind");
  assert.equal(backAgain.nextRemindedCount, 1);
});

test("R92.3 重启恢复：持久化的计数与轮次经 JSON 往返后继续生效，不在重启时重复发送，也不清零", () => {
  const base = facts();
  const d1 = judgeRequirementWake(turn(base, "T1"));
  const persisted = JSON.parse(JSON.stringify(delivered({ remindedFingerprint: null, committedTurnId: "T1" }, d1))) as Persisted;
  assert.equal(persisted.remindedCount, 1);
  assert.equal(persisted.remindedTurnId, "T1");
  // 重启后同一回合 T1 的启动扫描/事件重放：静默，不重发。
  const replay = judgeRequirementWake(withPrevious(turn(base, "T1"), persisted));
  assert.equal(replay.action, "silent");
  assert.equal(replay.nextRemindedCount, 1);
  // 重启后下一轮 T2 正常结束：第 2 次提醒。
  const d2 = judgeRequirementWake(withPrevious(turn(base, "T2"), persisted));
  assert.equal(d2.action, "remind");
  assert.equal(d2.nextRemindedCount, 2);
  const persisted2 = JSON.parse(JSON.stringify(delivered({ ...persisted, committedTurnId: "T2" }, d2))) as Persisted;
  assert.equal(persisted2.remindedCount, 2);
  // 再次重启（模拟计数 2 持久）→ T2 重放静默；T3 正常结束第 3 次；再重启后 T4 仍静默。
  assert.equal(judgeRequirementWake(withPrevious(turn(base, "T2"), persisted2)).action, "silent");
  const d3 = judgeRequirementWake(withPrevious(turn(base, "T3"), persisted2));
  assert.equal(d3.action, "remind");
  assert.equal(d3.nextRemindedCount, 3);
  const persisted3 = JSON.parse(JSON.stringify(delivered({ ...persisted2, committedTurnId: "T3" }, d3))) as Persisted;
  assert.equal(persisted3.remindedCount, 3);
  const replay3 = judgeRequirementWake(withPrevious(turn(base, "T3"), persisted3));
  assert.equal(replay3.action, "silent");
  assert.equal(replay3.nextRemindedCount, 3);
  const afterRestart4 = judgeRequirementWake(withPrevious(turn(base, "T4"), persisted3));
  assert.equal(afterRestart4.action, "silent");
  assert.equal(afterRestart4.reason, "dedup_same_facts");
});

test("R92.3 旧文档只有 remindedFingerprint 没有计数/轮次：纯函数保守视为同回合不重发；读取迁移绑定旧 lastTurn 后新回合才第 2 次，累计封顶 3", () => {
  const base = facts();
  const fp = judgeRequirementWake(turn(base, "T0")).fingerprint!;
  const legacy: Persisted = { remindedFingerprint: fp };
  // 旧文档无 remindedTurnId：同一无 turnId 的评估按同回合静默（保持旧语义）。
  const legacySame = judgeRequirementWake({ ...base, turn: { endedNormally: true, handledRequirementIds: [] }, previous: { remindedFingerprint: fp } });
  assert.equal(legacySame.action, "silent");
  // r2-8：纯函数面对缺少 remindedTurnId 的旧持久状态，无论当前 turnId 是否存在都保守按同回合静默（无明确新旧回合可比）。
  for (const turnId of ["T2", "T3", null]) {
    const conservative = judgeRequirementWake(withPrevious(turn(base, turnId as any), legacy));
    assert.equal(conservative.action, "silent", `legacy no remindedTurnId turn=${turnId}`);
    assert.equal(conservative.nextRemindedCount, 1, "缺省计数兼容为 1 且不推进");
  }
  // 适配层读取迁移：旧文档未带 remindedTurnId 时绑定到当时 lastTurn 的回合（T0）并固化计数缺省 1。
  const migrated: Persisted = { ...legacy, remindedTurnId: "T0", remindedCount: 1 };
  // 旧提醒回合 T0 重放仍静默；明确进入新回合 T2 后才可再次提醒为第 2 次。
  assert.equal(judgeRequirementWake(withPrevious(turn(base, "T0"), migrated)).action, "silent");
  const d2 = judgeRequirementWake(withPrevious(turn(base, "T2"), migrated));
  assert.equal(d2.action, "remind");
  assert.equal(d2.nextRemindedCount, 2);
  // 持久化计数 2 后下一轮为第 3 次，再到上限静默。
  const state2 = delivered({ ...migrated, committedTurnId: "T2" }, d2);
  assert.equal(state2.remindedCount, 2);
  const d3 = judgeRequirementWake(withPrevious(turn(base, "T3"), state2));
  assert.equal(d3.action, "remind");
  assert.equal(d3.nextRemindedCount, 3);
  const state3 = delivered({ ...state2, committedTurnId: "T3" }, d3);
  assert.equal(judgeRequirementWake(withPrevious(turn(base, "T4"), state3)).action, "silent");
  // 旧文档字段非法计数（0/负数/超 3）也收敛到 1..3 语义，不因脏数据无限提醒。
  const dirtyHigh = judgeRequirementWake(withPrevious(turn(base, "T9"), { remindedFingerprint: fp, remindedCount: 99, remindedTurnId: "T1" }));
  assert.equal(dirtyHigh.action, "silent");
  assert.equal(dirtyHigh.nextRemindedCount, 3);
  const dirtyZero = judgeRequirementWake(withPrevious(turn(base, "T1"), { remindedFingerprint: fp, remindedCount: 0, remindedTurnId: "T1" }));
  assert.equal(dirtyZero.action, "silent");
  assert.equal(dirtyZero.nextRemindedCount, 1);
});

test("R92.3 待确认/已放弃优先于再次提醒；让位用户、探查不完整、手动停止/暂停/非正常结束等现有规则不变", () => {
  const base = facts();
  const d1 = judgeRequirementWake(turn(base, "T1"));
  const fp = d1.fingerprint!;
  const state: Persisted = { remindedFingerprint: fp, remindedCount: 1, remindedTurnId: "T1" };
  // 同一事实仍有待确认的提醒（重启/在途）→ already_pending 静默，即使已是新回合。
  const pending = judgeRequirementWake({ ...withPrevious(turn(base, "T2"), state), previous: { remindedFingerprint: fp, remindedCount: 1, remindedTurnId: "T1", pendingFingerprint: fp } });
  assert.equal(pending.action, "silent");
  assert.equal(pending.reason, "already_pending");
  assert.equal(pending.nextRemindedCount, 1);
  // 已放弃的同事实 → 仍静默，不因新回合重建。
  const abandoned = judgeRequirementWake({ ...withPrevious(turn(base, "T2"), state), previous: { remindedFingerprint: fp, remindedCount: 1, remindedTurnId: "T1", abandonedFingerprint: fp } });
  assert.equal(abandoned.action, "silent");
  assert.equal(abandoned.reason, "abandoned_same_facts");
  // 用户刚发消息优先（新回合 T2 前也有用户消息待处理）→ 让位不提醒，保留原计数。
  const yielded = judgeRequirementWake({ ...withPrevious(turn(base, "T2"), state), user: { justMessaged: true } });
  assert.equal(yielded.action, "yield_user");
  assert.equal(yielded.text, undefined);
  assert.equal(yielded.nextRememberedFingerprint, fp);
  assert.equal(yielded.nextRemindedCount, 1);
  // 用户消息处理后主控正常结束同一轮（用户消息已不是待处理）仍可按轮次再次提醒。
  const afterUser = judgeRequirementWake(withPrevious(turn(base, "T2"), state));
  assert.equal(afterUser.action, "remind");
  assert.equal(afterUser.nextRemindedCount, 2);
  // 探查不完整 → 不提醒并冻结旧指纹/计数。
  const incomplete = judgeRequirementWake(withPrevious(turn(base, "T2", {
    observation: { directoryOk: true, localComplete: true, remotes: [{ serverId: "srv_home", label: "家-pc", status: "offline" }] },
  }), state));
  assert.equal(incomplete.action, "silent");
  assert.equal(incomplete.reason, "observation_incomplete");
  assert.equal(incomplete.nextRememberedFingerprint, fp);
  assert.equal(incomplete.nextRemindedCount, 1);
  // 手动停止/暂停/目标关闭 → inactive，计数原样保留不推进。
  for (const goal of [
    { visible: true, paused: false, stopped: true, lastTurnOutcome: "completed" as const },
    { visible: true, paused: true, stopped: false, lastTurnOutcome: "completed" as const },
    { visible: false, paused: false, stopped: false, lastTurnOutcome: "completed" as const },
  ]) {
    const inactive = judgeRequirementWake(withPrevious(turn(base, "T2", { goal }), state));
    assert.equal(inactive.action, "inactive");
    assert.equal(inactive.text, undefined);
    assert.equal(inactive.nextRemindedCount, 1);
  }
  // 上一回合失败/取消/未知 → 不算主控正常结束，不提醒。
  for (const outcome of ["failed", "canceled", "unknown"] as const) {
    const notNormal = judgeRequirementWake(withPrevious(turn(base, "T2", {
      goal: { visible: true, paused: false, stopped: false, lastTurnOutcome: outcome },
      turn: { endedNormally: false, handledRequirementIds: [], turnId: "T2" },
    }), state));
    assert.equal(notNormal.action, "inactive");
    assert.equal(notNormal.nextRemindedCount, 1);
  }
  // 主控仍忙 → inactive。
  const busyMain = judgeRequirementWake(withPrevious(turn(base, "T2", { main: { settled: false } }), state));
  assert.equal(busyMain.action, "inactive");
  assert.equal(busyMain.reason, "main_not_settled");
  assert.equal(busyMain.nextRemindedCount, 1);
});

test("R92.3 主控本轮处理了部分需求导致指纹变化：按新事实组重新计为第 1 次；只剩同一事实组时沿用旧计数", () => {
  const base = facts({
    requirements: [
      item("R84", { status: "pending", revision: 2 }),
      item("R85", { status: "pending", revision: 1 }),
      item("R86", { status: "pending", revision: 1 }),
    ],
  });
  // T1：三条都空着 → 第 1 次提醒。
  const d1 = judgeRequirementWake(turn(base, "T1"));
  assert.equal(d1.action, "remind");
  assert.deepEqual(d1.emptyIds, ["R84", "R85", "R86"]);
  assert.equal(d1.nextRemindedCount, 1);
  const fp1 = d1.fingerprint!;
  let state: Persisted = delivered({ remindedFingerprint: null, committedTurnId: "T1" }, d1);
  // T2：主控本轮把 R86 改为 waiting（等用户）并更新了它 → 空着集合变成 R84、R85，新指纹重置为第 1 次。
  const handledFacts = turn(base, "T2", {
    turn: { endedNormally: true, handledRequirementIds: ["R86"], turnId: "T2" },
    requirements: [
      item("R84", { status: "pending", revision: 2 }),
      item("R85", { status: "pending", revision: 1 }),
      item("R86", { status: "waiting", revision: 2, latestNote: "等用户确认" }),
    ],
  });
  const d2 = judgeRequirementWake(withPrevious(handledFacts, state));
  assert.equal(d2.action, "remind");
  assert.deepEqual(d2.emptyIds, ["R84", "R85"]);
  assert.notEqual(d2.fingerprint, fp1);
  assert.equal(d2.nextRemindedCount, 1);
  state = delivered({ ...state, committedTurnId: "T2" }, d2);
  assert.equal(state.remindedCount, 1);
  assert.equal(state.remindedFingerprint, d2.fingerprint);
  // T3：主控未处理任何需求，空着事实与 T2 完全相同 → 同一新事实组的第 2 次提醒。
  const sameAgain = turn(base, "T3", {
    turn: { endedNormally: true, handledRequirementIds: [], turnId: "T3" },
    requirements: [
      item("R84", { status: "pending", revision: 2 }),
      item("R85", { status: "pending", revision: 1 }),
      item("R86", { status: "waiting", revision: 2, latestNote: "等用户确认" }),
    ],
  });
  const d3 = judgeRequirementWake(withPrevious(sameAgain, state));
  assert.equal(d3.action, "remind");
  assert.equal(d3.fingerprint, d2.fingerprint);
  assert.equal(d3.nextRemindedCount, 2);
});
