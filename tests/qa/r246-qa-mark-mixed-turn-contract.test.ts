import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as qaContract from "../../shared/qa-contract.ts";
import { createQaMarkTools } from "../../server/qa/mark-tools.ts";

/**
 * R246：mark_qa_topic 混合回合判据单一契约统一。
 *  - 服务器 shouldAdmitQaMark 确定性门控保持不动（仍由 R235 矩阵守门）。
 *  - shared/qa-contract.ts 导出唯一权威 QA_MARK_CORE_RULES，buildQaMarkPrompt 与
 *    server/qa/mark-tools.ts::TOOL_DESCRIPTION 共同消费同一常量对象，消除两处手抄漂移。
 *  - 混合回合（回答疑问 + 同轮顺手执行/纠偏/派单）以「含实质解答」优先，即使同轮顺手执行也必须标记；
 *    仅纯粹「通知一声已收到/已安排/已开始做」且不含需阅读的实质解答时才严禁调用。
 */

const MARK_TOOL = qaContract.QA_MARK_TOOL;

function surfaces() {
  const rules = (qaContract as any).QA_MARK_CORE_RULES as Record<string, unknown> | undefined;
  const prompt = qaContract.buildQaMarkPrompt([MARK_TOOL]);
  const tool = createQaMarkTools(async () => ({ ok: true }))[0] as any;
  const description = String(tool?.description ?? "");
  return { rules, prompt: String(prompt ?? ""), description };
}

test("R246-01 单一权威源：QA_MARK_CORE_RULES 导出为共享常量对象，buildQaMarkPrompt 与 mark_qa_topic 描述逐条共同消费（零手抄漂移）", () => {
  const { rules, prompt, description } = surfaces();
  assert.ok(rules && typeof rules === "object", "shared/qa-contract.ts 必须导出 QA_MARK_CORE_RULES 共享权威规则对象");
  const values = Object.values(rules!).filter((value): value is string => typeof value === "string");
  assert.ok(values.length >= 4, `QA_MARK_CORE_RULES 至少包含准入/禁令/混合回合等共享规则，实际 ${values.length} 条`);
  for (const value of values) {
    assert.ok(value.length > 0);
    assert.ok(prompt.includes(value), `buildQaMarkPrompt 未逐字消费共享权威规则「${value.slice(0, 48)}…」`);
    assert.ok(description.includes(value), `mark_qa_topic 工具描述未逐字消费共享权威规则「${value.slice(0, 48)}…」`);
  }
  assert.ok(prompt.length > 0, "附着 mark_qa_topic 时必须注入问答入栏标记规范");
  assert.ok(description.length > 0, "mark_qa_topic 必须有工具描述");
  assert.equal(qaContract.buildQaMarkPrompt([]), undefined, "未附着 mark_qa_topic 时不注入规范");
  assert.equal(qaContract.buildQaMarkPrompt(["other_tool"]), undefined, "仅附着其他工具时不注入规范");

  // O1：权威规则对象内统一用 ${QA_MARK_TOOL} 插值，不硬编码工具名字面量（输出文本保持不变）。
  const contractPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "shared", "qa-contract.ts");
  const source = readFileSync(contractPath, "utf8");
  const start = source.indexOf("export const QA_MARK_CORE_RULES = {");
  const end = source.indexOf("} as const;", start);
  assert.ok(start >= 0 && end > start, "必须存在 QA_MARK_CORE_RULES 单一权威源定义块");
  const block = source.slice(start, end);
  assert.ok(block.includes("${QA_MARK_TOOL}"), "QA_MARK_CORE_RULES 内必须用 ${QA_MARK_TOOL} 插值工具名");
  assert.equal(block.includes("mark_qa_topic"), false, "QA_MARK_CORE_RULES 内不得硬编码 mark_qa_topic 字面量");
});

test("R246-02 混合回合优先判据双端同源：含需阅读/回看/据以决策的实质解答时，即使同轮顺手派单/纠偏/修复也必须调用 mark_qa_topic；仅纯通知才严禁", () => {
  const { prompt, description } = surfaces();
  const requiredTokens = [
    "混合回合",
    "只要回复正文包含需用户专门阅读、回看或据此决定下一步的实质解答",
    "知识/原理/根因排查/排查结论/方案利弊对比",
    "即使本轮同时顺手执行了派单、纠偏或修复动作，也必须调用 mark_qa_topic",
    "混合回合以「含实质解答」优先",
    "不得因同轮顺手执行而漏标",
    "仅当回复不含需要阅读的实质解答、纯粹只是「通知一声已收到/已安排/已开始做」时，才严禁调用",
  ];
  for (const token of requiredTokens) {
    assert.ok(prompt.includes(token), `buildQaMarkPrompt 缺 R246 混合回合判据「${token}」`);
    assert.ok(description.includes(token), `mark_qa_topic 工具描述缺 R246 混合回合判据「${token}」`);
  }
  // 混合回合前提与 R235 的刷屏风险前提一致：本轮未发确认卡 + 运行中的目标模式或有正在运行/等待的子会话或后台任务。
  for (const token of ["且本轮未发确认卡", "运行中的目标模式", "正在运行/等待的子会话或后台任务", "回答可能被后续消息刷走"]) {
    assert.ok(prompt.includes(token), `buildQaMarkPrompt 混合回合缺前提「${token}」`);
    assert.ok(description.includes(token), `mark_qa_topic 工具描述混合回合缺前提「${token}」`);
  }
});

test("R246-03 既有 R162/R235 必须 token 零回归：前提、禁令、排除场景、自动入栏与零正文抄写双端完整保留", () => {
  const { prompt, description } = surfaces();
  // R235：两端均必须保留的刷屏风险前提与纯问答禁令。
  for (const token of [
    "运行中的目标模式",
    "正在运行/等待的子会话或后台任务",
    "回答可能被后续消息刷走",
    "纯问答答完即停在聊天底部时严禁调用 mark_qa_topic",
    "严禁在以下场景调用",
    "传达信息、追加需求、下指令、确认回执或普通反馈",
    "能不能 / 可不可以 / 帮我看看能不能…",
    "礼貌请求句式",
    "直接接受并开始执行",
    "通知一声已安排/已开始做",
    "用户无需阅读该回复来做决策或进一步回答",
    "不要抄写回答正文",
  ]) {
    assert.ok(prompt.includes(token), `buildQaMarkPrompt 缺既有 token「${token}」`);
    assert.ok(description.includes(token), `mark_qa_topic 工具描述缺既有 token「${token}」`);
  }
  // R162：提示词形态与完整规范 token。
  for (const token of [
    "【问答入栏标记规范】",
    "mark_qa_topic({ title })",
    "仅当用户在主聊天区明确提问求知识/原理/排查结论/方案利弊对比",
    "需要专门阅读或回看你的实质解答",
    "且本轮未发确认卡",
    "已发确认卡或专注页追问由程序自动入栏",
    "title 只填精炼问题短标题（≤80字）",
  ]) {
    assert.ok(prompt.includes(token), `buildQaMarkPrompt 缺 R162 token「${token}」`);
  }
  // R162：工具描述专属 must-token（标题/topicId 归属说明、绝不抄写、子会话禁用）。
  for (const token of [
    "绝不抄写回答正文",
    "可选 title 只填精炼问题短标题（≤80字）",
    "可选 topicId 归并到既有 qa-N 话题",
    "子会话禁用本工具",
  ]) {
    assert.ok(description.includes(token), `mark_qa_topic 工具描述缺 R162 token「${token}」`);
  }
  // 工具实体契约不变：仍以 mark_qa_topic 暴露极简入参 schema，不携带回答正文字段。
  const tool = createQaMarkTools(async () => ({ ok: true }))[0] as any;
  assert.equal(tool.name, "mark_qa_topic");
  assert.equal(tool.input.safeParse({ title: "根因排查与修复派单" }).success, true);
  assert.equal(tool.input.safeParse({ title: "x", answer: "不应接受的正文" }).success, false);
});
