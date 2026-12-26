import assert from "node:assert/strict";
import { test } from "vitest";
import {
  judgeRequirementWake,
  type RequirementWakeChildFact,
  type RequirementWakeFacts,
  type RequirementWakeItemFact,
} from "../../shared/requirement-wake.ts";

/**
 * 派单 240-B / R91：归属登记 assignees 覆盖旧标签、未登记回退标签、未归属会话明细。
 */

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const S3 = "33333333-3333-4333-8333-333333333333";
const SELF = "self";
const REMOTE = "srv_home";

function item(id: string, over: Partial<RequirementWakeItemFact> = {}): RequirementWakeItemFact {
  return { id, title: `需求 ${id}`, status: "pending", effectiveBlockedBy: [], revision: 1, ...over };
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
    quietGuard: { since: 0, now: 300_000, idleThresholdMs: 300_000 },
    ...over,
  };
}

function verdict(decision: ReturnType<typeof judgeRequirementWake>, id: string) {
  const found = decision.verdicts.find(v => v.id === id);
  assert.ok(found, `missing verdict ${id}`);
  return found;
}

test("R91 登记覆盖旧标签：运行中子会话登记在未关闭需求上，只按登记算，旧标签指向的另一需求变空着", () => {
  const d = judgeRequirementWake(facts({
    requirements: [
      item("R83", { title: "真正在做的", status: "in_progress", assignees: [S1], revision: 2 }),
      item("R84", { title: "旧标签指的", status: "pending", revision: 1 }),
    ],
    children: [child(S1, "running", { requirement: "R84" }, { title: "老会话" })],
  }));
  assert.equal(verdict(d, "R83").state, "busy");
  assert.deepEqual(verdict(d, "R83").activeChildIds, [S1]);
  assert.equal(verdict(d, "R84").state, "empty");
  assert.deepEqual(d.emptyIds, ["R84"]);
  // R152：子会话仍在跑 → 静默不催派；会话结束（idle）后只提醒真正空着的 R84。
  assert.equal(d.action, "silent");
  assert.equal(d.reason, "empty_children_running");
  assert.equal(d.text, undefined);
  const afterEnd = judgeRequirementWake(facts({
    requirements: [
      item("R83", { title: "真正在做的", status: "in_progress", assignees: [S1], revision: 2 }),
      item("R84", { title: "旧标签指的", status: "pending", revision: 1 }),
    ],
    children: [child(S1, "idle", { requirement: "R84" }, { title: "老会话" })],
  }));
  assert.equal(afterEnd.action, "remind");
  assert.ok(afterEnd.text?.includes("- R84"));
  // 会话结束后登记仍在 R83 上但已无人在做：R83 与 R84 都重新算空着，一并列出。
  assert.ok(afterEnd.text?.includes("- R83"));
  assert.deepEqual(d.unassignedRunningChildren, [], "已登记的会话不算未归属");
});

test("R91 登记覆盖旧标签：登记到多个未关闭需求同时覆盖；登记匹配忽略大小写", () => {
  const d = judgeRequirementWake(facts({
    requirements: [
      item("R83", { status: "in_progress", assignees: [S1.toUpperCase()] }),
      item("R84", { status: "in_progress", assignees: [S1] }),
      item("R85", { status: "pending" }),
    ],
    children: [child(S1, "running", { requirement: "R85" })],
  }));
  assert.equal(verdict(d, "R83").state, "busy");
  assert.equal(verdict(d, "R84").state, "busy");
  assert.equal(verdict(d, "R85").state, "empty");
  assert.deepEqual(d.emptyIds, ["R85"]);
});

test("R91 没登记的仍按标签算；在任一需求登记过（含已关闭）绝不回退旧标签：旧标签指向未关闭需求也不算有人在做，归入未归属点名", () => {
  const byTag = judgeRequirementWake(facts({
    requirements: [
      item("R82", { status: "done", assignees: [S2] }),
      item("R83", { status: "in_progress" }),
      item("R84", { status: "pending" }),
    ],
    children: [
      // S1 未登记，按标签覆盖 R83。
      child(S1, "running", { requirement: "R83" }),
      // r2-6：S2 曾登记在已关闭的 R82 上 → 严禁回退旧标签 R84；登记所在需求均已关闭，覆盖为空，按未归属点名。
      child(S2, "running", { requirement: "R84" }),
    ],
  }));
  assert.equal(verdict(byTag, "R83").state, "busy");
  assert.deepEqual(verdict(byTag, "R83").activeChildIds, [S1]);
  assert.equal(verdict(byTag, "R84").state, "empty");
  assert.deepEqual(verdict(byTag, "R84").activeChildIds, []);
  assert.equal(verdict(byTag, "R82").state, "closed");
  assert.equal(byTag.action, "silent");
  assert.equal(byTag.reason, "empty_children_running");
  assert.equal(byTag.text, undefined);
  assert.deepEqual(byTag.emptyIds, ["R84"]);
  assert.deepEqual(byTag.unassignedRunningChildren.map(entry => entry.agentId), [S2]);
});

test("R91 会话结束后不再算有人在做：登记仍在但子会话 idle/closed/missing → 需求重新变空并提醒", () => {
  const requirements = [item("R83", { title: "收尾中的需求", status: "in_progress", assignees: [S1], revision: 2 })];
  for (const status of ["idle", "closed", "error"]) {
    const d = judgeRequirementWake(facts({ requirements, children: [child(S1, status, { requirement: "R84" })] }));
    assert.equal(verdict(d, "R83").state, "empty", status);
    assert.deepEqual(verdict(d, "R83").activeChildIds, [], status);
    assert.deepEqual(d.emptyIds, ["R83"], status);
    assert.equal(d.action, "remind", status);
    assert.ok(d.text?.includes("- R83"), status);
    assert.deepEqual(d.unassignedRunningChildren, [], `${status} 非运行中不算未归属`);
  }
  const gone = judgeRequirementWake(facts({ requirements, children: [] }));
  assert.equal(verdict(gone, "R83").state, "empty");
  assert.equal(gone.action, "remind");
  // 同一会话重新运行（续跑下一回合）→ 又算有人在做。
  const revived = judgeRequirementWake(facts({ requirements, children: [child(S1, "initializing", { requirement: "R84" })] }));
  assert.equal(verdict(revived, "R83").state, "busy");
  assert.equal(revived.action, "silent");
});

test("R91 同名会话在远端：按完整 agentId 登记覆盖远端子会话的旧标签；本机与远端同名 ID 都按登记算", () => {
  const d = judgeRequirementWake(facts({
    requirements: [
      item("R83", { status: "in_progress", assignees: [S1] }),
      item("R84", { status: "pending" }),
    ],
    children: [
      child(S1, "running", { requirement: "R84" }, { hostId: REMOTE, title: "远端旧标签会话" }),
      child(S1, "running", { requirement: "R84" }, { hostId: "srv_cage", title: "另一台同名会话" }),
    ],
    observation: { directoryOk: true, localComplete: true, remotes: [{ serverId: REMOTE, label: "家-pc", status: "complete" }, { serverId: "srv_cage", label: "cage", status: "complete" }] },
  }));
  assert.equal(verdict(d, "R83").state, "busy");
  assert.deepEqual(verdict(d, "R83").activeChildIds, [S1], "同一 agentId 在 activeChildIds 中去重");
  assert.equal(verdict(d, "R84").state, "empty");
  assert.deepEqual(d.unassignedRunningChildren, []);
});

test("R91 标签指向已关闭需求或写错：运行中子会话算未归属（诊断保留完整 agentId/主机/标题）；R152 空着催派静默，R112 waiting 失联提醒仍可附带该未归属点名", () => {
  const requirements = [
    item("R82", { title: "早已关闭", status: "done", revision: 3 }),
    item("R84", { title: "空着的需求", status: "pending", revision: 1 }),
  ];
  const children = [
    child(S1, "running", { requirement: "R82" }, { hostId: SELF, title: "收尾会话" }),
    child(S2, "running", { requirement: "R999" }, { hostId: REMOTE, title: "标签写错的会话" }),
    child(S3, "idle", { requirement: "R82" }, { hostId: SELF, title: "已结束的老会话" }),
  ];
  const observation = { directoryOk: true, localComplete: true, remotes: [{ serverId: REMOTE, label: "家-pc", status: "complete" as const }] };
  const d = judgeRequirementWake(facts({ requirements, children, observation }));
  assert.equal(d.action, "silent");
  assert.equal(d.reason, "empty_children_running");
  assert.equal(d.text, undefined);
  assert.deepEqual(d.emptyIds, ["R84"]);
  assert.equal(d.unassignedRunningChildren.length, 2);
  const waiting = judgeRequirementWake(facts({
    requirements: [...requirements, item("R85", { title: "等待确认卡失联", status: "waiting", revision: 1 })],
    children,
    observation,
    activeChoiceCardIds: [],
  }));
  assert.equal(waiting.action, "remind");
  assert.equal(waiting.reason, "waiting_without_card");
  const text = waiting.text!;
  assert.ok(text.includes("待确认失联") && text.includes("- R85"));
  assert.ok(!text.includes("【需求守卫 · 空着的需求请立即开工】"));
  assert.ok(text.includes(S1), "完整 agentId（不是短 ID）");
  assert.ok(text.includes(S2));
  assert.ok(!text.includes(S3), "非运行中会话不列入未归属");
  assert.ok(text.includes(SELF) && text.includes(REMOTE), "主机");
  assert.ok(text.includes("收尾会话") && text.includes("标签写错的会话"), "标题");
  assert.ok(text.includes("requirement_upsert"), "给出可直接照做的工具名");
  assert.ok(text.includes("assignees"), "给出可直接照做的字段");
  assert.ok(text.includes(`"id":"R85"`) && text.includes(`"${S1}"`), "示例可直接照抄：需求 id 与完整 assignees");
  assert.ok(text.includes("已关闭") && text.includes("写错"), "解释指向已关闭/写错标签也算未归属");
});

test("R91 未归属会话：未登记且标签空白/逗号/指向不存在需求；登记到未关闭需求后立即不再列入", () => {
  const requirements = [item("R84", { status: "pending" })];
  const blank = judgeRequirementWake(facts({ requirements, children: [child(S1, "running", { requirement: " , " }, { title: null })] }));
  assert.equal(blank.unassignedRunningChildren.length, 1);
  assert.equal(blank.unassignedRunningChildren[0]!.title, null);
  assert.equal(blank.action, "silent");
  assert.equal(blank.reason, "empty_children_running");
  assert.equal(blank.text, undefined);
  const typo = judgeRequirementWake(facts({ requirements, children: [child(S2, "running", {}, { hostId: REMOTE })] }));
  assert.deepEqual(typo.unassignedRunningChildren.map(c => c.agentId), [S2]);
  // 登记到未关闭需求后：不算未归属，且该需求算有人在做 → 不再提醒。
  const registered = judgeRequirementWake(facts({
    requirements: [item("R84", { status: "pending", assignees: [S1, S2] })],
    children: [child(S1, "running", { requirement: " , " }), child(S2, "running", {}, { hostId: REMOTE })],
  }));
  assert.deepEqual(registered.unassignedRunningChildren, []);
  assert.equal(registered.action, "silent");
  assert.equal(verdict(registered, "R84").state, "busy");
});

test("R91/R152 只要有子会话在跑（已归属或未归属）就不催派空着需求；未归属仅作诊断不单独打扰", () => {
  const busyOnly = judgeRequirementWake(facts({
    requirements: [item("R83", { status: "in_progress", assignees: [S1] })],
    children: [child(S1, "running", { requirement: "R84" }), child(S2, "running", { requirement: "R999" }, { title: "杂项" })],
  }));
  assert.equal(busyOnly.action, "silent");
  assert.equal(busyOnly.text, undefined);
  assert.equal(busyOnly.unassignedRunningChildren.length, 1);
  // 有未归属会话且有运行中子会话：即使另有空着需求也静默一条（不另发），空着事实仍记录在 emptyIds。
  const mixed = judgeRequirementWake(facts({
    requirements: [item("R83", { status: "in_progress", assignees: [S1] }), item("R84", { status: "pending" })],
    children: [child(S1, "running", { requirement: "R84" }), child(S2, "running", {}, { title: "旧派单" })],
  }));
  assert.equal(mixed.action, "silent");
  assert.equal(mixed.reason, "empty_children_running");
  assert.equal(mixed.text, undefined);
  assert.deepEqual(mixed.emptyIds, ["R84"]);
  assert.equal(mixed.unassignedRunningChildren.length, 1);
});
