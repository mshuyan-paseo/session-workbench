import { test } from "node:test";
import assert from "node:assert/strict";
import * as goalRuntime from "../../shared/goal/runtime.ts";
import { newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";

/**
 * R235-r2 D-C2：Paseo 0.23.1 backgroundWork canonical counted 口径横扫。
 * 真实宿主对仅挂活动计划任务/heartbeat 的会话返回 { count:1, runningCount:0, heartbeatCount:1 }，
 * 不得把 heartbeat 当成在跑后台工作；只有 runningCount（缺省回退旧 count）才计入。
 */

const NOW = 2_900_000_000_000;

function goal(over: Partial<GoalDoc> = {}): GoalDoc {
  return {
    ...newGoalDoc("a1", "持续推进", NOW),
    lastTurn: { turnId: "t-1", outcome: "completed", at: NOW },
    ...over,
  };
}

test("R235-r2 D-C2 共享 countedBackgroundWork：runningCount 优先（含显式 0），缺失才回退旧 count", () => {
  const counted = (goalRuntime as any).countedBackgroundWork;
  assert.equal(typeof counted, "function", "shared/goal/runtime.ts 必须导出唯一 countedBackgroundWork 助手");
  const table: Array<[unknown, number]> = [
    [null, 0],
    [undefined, 0],
    [{}, 0],
    [{ count: 0, runningCount: 0, heartbeatCount: 0 }, 0],
    [{ count: 1, runningCount: 0, heartbeatCount: 1 }, 0],
    [{ count: 3, runningCount: 0, heartbeatCount: 3 }, 0],
    [{ count: 1, runningCount: 1, heartbeatCount: 0 }, 1],
    [{ count: 5, runningCount: 2, heartbeatCount: 3 }, 2],
    [{ count: 1 }, 1],
    [{ count: 4, heartbeatCount: 2 }, 4],
  ];
  for (const [input, expected] of table) {
    assert.equal(counted(input), expected, `countedBackgroundWork(${JSON.stringify(input)})`);
  }
});

test("R235-r2 D-C2 hasWaitingWork / decide：heartbeat-only 不算等待后台工作，真实 runningCount 与旧 count 口径仍等待", () => {
  const doc = goal();
  const live = (backgroundWork: unknown) => ({ status: "idle", backgroundWork }) as any;
  assert.equal(
    goalRuntime.hasWaitingWork(doc, live({ count: 1, runningCount: 0, heartbeatCount: 1 })),
    false,
    "heartbeat-only 不得被判为等待后台工作",
  );
  assert.equal(goalRuntime.hasWaitingWork(doc, live({ count: 1, runningCount: 1, heartbeatCount: 0 })), true, "真实运行中后台工作仍等待");
  assert.equal(goalRuntime.hasWaitingWork(doc, live({ count: 1 })), true, "旧快照缺 runningCount 回退 count 仍等待");
  const heartbeatDecision = goalRuntime.decide({ doc, live: live({ count: 1, runningCount: 0, heartbeatCount: 1 }) }, NOW);
  assert.notEqual(heartbeatDecision.state, "waiting", "heartbeat-only 不得把目标状态误判为等待子任务");
});
