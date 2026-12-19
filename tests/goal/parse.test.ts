import { test } from "node:test";
import assert from "node:assert/strict";
import { parseGoalCommand } from "../../shared/goal/parse.ts";

test("/goal 目标文本识别（含多行与前后空白）", () => {
  assert.deepEqual(parseGoalCommand("/goal 完成统一工作台"), { kind: "set", text: "完成统一工作台" });
  assert.deepEqual(parseGoalCommand("  /goal   多行\n目标文本  "), { kind: "set", text: "多行\n目标文本" });
  assert.deepEqual(parseGoalCommand("/GOAL 大小写不敏感"), { kind: "set", text: "大小写不敏感" });
});

test("/goal clear 与 /goal cancel 退出目标模式", () => {
  assert.deepEqual(parseGoalCommand("/goal clear"), { kind: "clear" });
  assert.deepEqual(parseGoalCommand("/goal cancel"), { kind: "clear" });
  assert.deepEqual(parseGoalCommand("/goal  CLEAR "), { kind: "clear" });
});

test("裸 /goal 与无关文本不做任何事", () => {
  assert.equal(parseGoalCommand("/goal"), null);
  assert.equal(parseGoalCommand("/goal   "), null);
  assert.equal(parseGoalCommand("请帮我 /goal 一下"), null);
  assert.equal(parseGoalCommand("/goals 其他命令"), null);
  assert.equal(parseGoalCommand("普通消息"), null);
});