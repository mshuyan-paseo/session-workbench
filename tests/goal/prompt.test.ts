import { test } from "node:test";
import assert from "node:assert/strict";
import { newGoalDoc } from "../../shared/goal/contracts.ts";
import {
  buildGoalContinuationMessage,
  buildGoalExitMessage,
  buildGoalModePrompt,
  buildGoalRelayMessage,
  buildGoalStartHint,
  buildGoalStartMessage,
  buildGoalUpdateMessage,
  buildGoalPauseMessage,
  buildGoalCompleteNoticeMessage,
  SESSION_GOAL_CANCEL_TOOL,
  SESSION_GOAL_COMPLETE_TOOL,
  SESSION_GOAL_START_TOOL,
  SESSION_GOAL_UPDATE_TOOL,
} from "../../shared/goal/prompt.ts";

/**
 * 派单 67 §4：插件提示词与消息模板零裸 /goal（agy 1.6.1 会扫描任意提示词文本中的
 * /goal 误激活原生目标循环）；续跑/接力加强自检验收纪律。
 * 静态断言：不含 /goal 的输入下，所有构造器输出零 /goal 匹配；用户自己写的
 * doc.text 原样透传不改。
 */

const BARE_GOAL = /\/goal\b/i;
const doc = newGoalDoc("a", "完成统一工作台的全部实测验证", 1);
const allTools = [SESSION_GOAL_START_TOOL, SESSION_GOAL_UPDATE_TOOL, SESSION_GOAL_COMPLETE_TOOL, SESSION_GOAL_CANCEL_TOOL];

test("提示词零裸 /goal：全部构造器在干净输入下输出零 /goal 匹配", () => {
  const outputs: Array<[string, string]> = [
    ["buildGoalStartHint", buildGoalStartHint()],
    ["buildGoalModePrompt", buildGoalModePrompt(doc, allTools)],
    ["buildGoalModePrompt（无工具）", buildGoalModePrompt(doc, [])],
    ["buildGoalUpdateMessage", buildGoalUpdateMessage(doc)],
    ["buildGoalStartMessage", buildGoalStartMessage(doc)],
    ["buildGoalRelayMessage", buildGoalRelayMessage(doc)],
    ["buildGoalContinuationMessage", buildGoalContinuationMessage(doc, 1)],
    ["buildGoalExitMessage", buildGoalExitMessage()],
    ["buildGoalPauseMessage", buildGoalPauseMessage()],
    ["buildGoalCompleteNoticeMessage", buildGoalCompleteNoticeMessage()],
  ];
  for (const [name, output] of outputs) {
    assert.ok(!BARE_GOAL.test(output), `${name} 输出含裸 /goal：${output}`);
  }
});

test("提示词零裸 /goal：用户目标文本原样透传（不改用户自己写的内容）", () => {
  const userDoc = newGoalDoc("a", "用户自己写的 /goal 字样保持原样", 1);
  const output = buildGoalModePrompt(userDoc, allTools);
  assert.ok(output.includes("用户自己写的 /goal 字样保持原样"), "doc.text 必须原样透传");
});

test("续跑与接力提示包含自检验收纪律（逐条对照成功标准、禁止凭记忆宣称完成）", () => {
  for (const output of [buildGoalContinuationMessage(doc, 2), buildGoalRelayMessage(doc)]) {
    assert.ok(output.includes("逐条"), "必须要求逐条核验");
    assert.ok(output.includes("成功标准"), "必须对照目标成功标准");
    assert.ok(output.includes("禁止凭记忆"), "必须禁止凭记忆或未实测宣称完成");
  }
});

test("派单 73-A：启动/变更/接力/续跑四条消息自包含退出契约（更新/完成/取消工具与标记）", () => {
  const outputs: Array<[string, string]> = [
    ["buildGoalStartMessage", buildGoalStartMessage(doc)],
    ["buildGoalUpdateMessage", buildGoalUpdateMessage(doc)],
    ["buildGoalRelayMessage", buildGoalRelayMessage(doc)],
    ["buildGoalContinuationMessage", buildGoalContinuationMessage(doc, 1)],
  ];
  for (const [name, output] of outputs) {
    assert.ok(output.includes(SESSION_GOAL_COMPLETE_TOOL), `${name} 必须自包含完成工具指引`);
    assert.ok(output.includes(SESSION_GOAL_UPDATE_TOOL), `${name} 必须自包含更新工具指引`);
    assert.ok(output.includes(SESSION_GOAL_CANCEL_TOOL), `${name} 必须自包含取消工具指引`);
    assert.ok(output.includes("<!-- GOAL_COMPLETE -->"), `${name} 必须自包含完成标记`);
    assert.ok(output.includes("<!-- GOAL_CANCELLED -->"), `${name} 必须自包含取消标记`);
    assert.ok(!BARE_GOAL.test(output), `${name} 零裸 /goal`);
  }
});

test("派单 74：暂停/完成通知语义明确（暂停停续跑、完成停循环）", () => {
  const pause = buildGoalPauseMessage();
  assert.ok(pause.includes("暂停"), "暂停通知必须告知已暂停");
  assert.ok(pause.includes("不再自动续跑"), "暂停通知必须要求不再自动续跑");
  assert.ok(!BARE_GOAL.test(pause), "暂停通知零裸 /goal");
  const complete = buildGoalCompleteNoticeMessage();
  assert.ok(complete.includes("标记完成"), "完成通知必须告知已标记完成");
  assert.ok(complete.includes("停止目标循环"), "完成通知必须要求停止目标循环");
  assert.ok(!BARE_GOAL.test(complete), "完成通知零裸 /goal");
});

test("派单106-A：极简 Markdown 排版规范统一接入启动提示与权威规则更新指引（零裸 /goal）", () => {
  const tokens = ["极简 Markdown", "###", "- ", "**加粗**", "空行", "宽表格", "代码块", "内部哈希"];
  const outputs: Array<[string, string]> = [
    ["buildGoalStartHint", buildGoalStartHint()],
    ["buildGoalModePrompt", buildGoalModePrompt(doc, allTools)],
  ];
  for (const [name, output] of outputs) {
    for (const token of tokens) {
      assert.ok(output.includes(token), `${name} 排版规范缺关键要素：${token}`);
    }
    assert.ok(!BARE_GOAL.test(output), `${name} 零裸 /goal`);
  }
  // 规则 6 更新指引必须携带排版规范（目标生效且注入 update 工具时）。
  const mode = buildGoalModePrompt(doc, allTools);
  const rule6 = mode.split("\n").find(line => line.startsWith("6."));
  assert.ok(rule6, "权威规则必须含规则 6 更新指引");
  assert.ok(rule6!.includes("极简 Markdown"), "规则 6 必须携带极简 Markdown 排版规范");
});

// ---- 派单 109-B（F2）：跨插件契约锁死 ----
// antigravity-accounts #recordBlockedPrompt 的文本兜底判别依赖这两套双行精确前缀；
// 未来改文案必须同步更新对侧正则，否则合成续跑会漏入闸门补发队列造成重复续跑。
test("派单 109-B F2（R57改）：续跑仅显示序号不再带/30，接力头部保持；双行头精确匹配", () => {
  const continuation = buildGoalContinuationMessage(doc, 1);
  const relay = buildGoalRelayMessage(doc);
  assert.match(continuation, /^【目标模式续跑 \d+】\r?\n会话目标仍然有效且尚未完成。/, "续跑消息双行头部契约(无总次数分母)");
  assert.ok(!continuation.includes("/30"));
  assert.match(relay, /^【目标模式接力 · 跨 Provider 续跑】\r?\n本会话已切换 Provider，但会话目标仍然有效。/, "接力消息双行头部契约");
  // 带未闭需求索引的续跑消息头部不变。
  const withIndex = buildGoalContinuationMessage(doc, 2, "<session-requirements-open>\nR1 需求\n</session-requirements-open>");
  assert.match(withIndex, /^【目标模式续跑 \d+】\r?\n会话目标仍然有效且尚未完成。/);
});
