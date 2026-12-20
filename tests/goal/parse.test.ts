import { test } from "node:test";
import assert from "node:assert/strict";
import { detectGoalMarker, parseGoalCommand, parseGoalSlashArgs } from "../../shared/goal/parse.ts";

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

test("detectGoalMarker：真实正文标记返回 complete/cancelled", () => {
  assert.equal(detectGoalMarker("工作完成 <!-- GOAL_COMPLETE -->"), "complete");
  assert.equal(detectGoalMarker("用户已取消 <!-- GOAL_CANCELLED -->"), "cancelled");
  assert.equal(detectGoalMarker("<!-- GOAL_COMPLETE -->\n收尾说明"), "complete");
  assert.equal(detectGoalMarker("普通回复，没有标记"), null);
  // 同时出现时完成优先（与引擎既有判定顺序一致）。
  assert.equal(detectGoalMarker("<!-- GOAL_CANCELLED --> 之后 <!-- GOAL_COMPLETE -->"), "complete");
});

test("detectGoalMarker：行内代码与围栏代码块中的标记一律返回 null", () => {
  assert.equal(detectGoalMarker("不要输出 `<!-- GOAL_COMPLETE -->`"), null);
  assert.equal(detectGoalMarker("规则：``<!-- GOAL_CANCELLED -->`` 是取消标记"), null);
  assert.equal(detectGoalMarker("示例：\n```\n<!-- GOAL_COMPLETE -->\n```"), null);
  assert.equal(detectGoalMarker("示例：\n~~~\n<!-- GOAL_CANCELLED -->\n~~~"), null);
  assert.equal(detectGoalMarker("```js\nconst marker = '<!-- GOAL_COMPLETE -->';\n```\n解释"), null);
  assert.equal(detectGoalMarker("    <!-- GOAL_COMPLETE -->\n（缩进代码块）"), null);
  // 代码块外的真实标记仍然有效。
  assert.equal(detectGoalMarker("```\n<!-- GOAL_COMPLETE -->\n```\n正文 <!-- GOAL_COMPLETE -->"), "complete");
  // 未闭合围栏不吞掉后续正文之外的内容（保守：围栏内全部视为代码）。
  assert.equal(detectGoalMarker("```\n<!-- GOAL_COMPLETE -->"), null);
});

// ---- 派单 67：客户端斜杠命令单一权威解析 ----

test("parseGoalSlashArgs：空参打开设置面板", () => {
  assert.deepEqual(parseGoalSlashArgs(""), { kind: "open" });
  assert.deepEqual(parseGoalSlashArgs("   \n "), { kind: "open" });
});

test("parseGoalSlashArgs：clear/cancel 整词忽略大小写 → delete", () => {
  for (const args of ["clear", "CLEAR", " cancel ", "Cancel"]) {
    assert.deepEqual(parseGoalSlashArgs(args), { kind: "delete" }, args);
  }
  // 非整词不触发删除，按目标文本处理。
  assert.deepEqual(parseGoalSlashArgs("clearance"), { kind: "set", text: "clearance" });
  assert.deepEqual(parseGoalSlashArgs("clear 后续要求"), { kind: "set", text: "clear 后续要求" });
});

test("parseGoalSlashArgs：resume 整词忽略大小写 → resume", () => {
  assert.deepEqual(parseGoalSlashArgs("resume"), { kind: "resume" });
  assert.deepEqual(parseGoalSlashArgs(" RESUME "), { kind: "resume" });
  assert.deepEqual(parseGoalSlashArgs("resumed"), { kind: "set", text: "resumed" });
});

test("parseGoalSlashArgs：目标文本 trim 后 set（多行保留）", () => {
  assert.deepEqual(parseGoalSlashArgs(" 完成报表 "), { kind: "set", text: "完成报表" });
  assert.deepEqual(parseGoalSlashArgs("第一行\n第二行"), { kind: "set", text: "第一行\n第二行" });
});

test("parseGoalSlashArgs：超 8000 字抛清晰中文错误（不截断不静默）", () => {
  assert.throws(() => parseGoalSlashArgs("目".repeat(8001)), /8000/);
  assert.deepEqual(parseGoalSlashArgs("目".repeat(8000)), { kind: "set", text: "目".repeat(8000) });
});

// ---- 派单 74：pause 子命令（对齐 Codex 四子命令） ----

test("parseGoalSlashArgs：pause 整词忽略大小写 → pause", () => {
  assert.deepEqual(parseGoalSlashArgs("pause"), { kind: "pause" });
  assert.deepEqual(parseGoalSlashArgs(" PAUSE "), { kind: "pause" });
  // 非整词不触发暂停，按目标文本处理。
  assert.deepEqual(parseGoalSlashArgs("paused"), { kind: "set", text: "paused" });
  assert.deepEqual(parseGoalSlashArgs("pause 后续要求"), { kind: "set", text: "pause 后续要求" });
});

test("parseGoalCommand：/goal pause 与 /goal resume → pause/resume（CLI 兜底）", () => {
  assert.deepEqual(parseGoalCommand("/goal pause"), { kind: "pause" });
  assert.deepEqual(parseGoalCommand("/GOAL PAUSE"), { kind: "pause" });
  assert.deepEqual(parseGoalCommand("/goal resume"), { kind: "resume" });
  assert.deepEqual(parseGoalCommand("/goal  RESUME "), { kind: "resume" });
  // 非整词仍是目标文本。
  assert.deepEqual(parseGoalCommand("/goal paused"), { kind: "set", text: "paused" });
});
