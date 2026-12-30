import { test } from "node:test";
import assert from "node:assert/strict";
import { buildChoiceBatchSubmitMessage, type StoredChoiceCard } from "../../shared/choices.ts";
import { extractTurnContext, parseChoiceSubmitFence } from "../../server/qa/extract.ts";
import { renderArchivedTopic } from "../../server/qa/render.ts";
import type { ArchivedRound, ArchivedTopic } from "../../server/qa/archive.ts";
import { userEntry, assistantEntry } from "./helpers.ts";

/**
 * R2 F-01（必修）：多卡批量提交的问答历史回放必须全局按序解析同一条消息内的全部提交围栏。
 *  - 纯双卡零勾选+备注：extractTurnContext → renderArchivedTopic 产生 2 个结构化 user_action，各保留 note；
 *  - 双卡含勾选+残余追问正文：2 个 user_action 保留 selectedIds/note，残余正文保留且不含真实机器围栏；
 *  - R145-r2 D4：行内反引号与围栏代码块里的字面标签逐字保留、不误解析成 userAction、不误剥示例代码。
 */

const NOW = 2_470_000_000_000;
const TTL = 3_600_000;

function card(id: string, mode: "single" | "multi", allowNote = true): StoredChoiceCard {
  return {
    cardId: id, inputKey: `r2-f01-${id}`, title: `卡片 ${id}`, hint: "请确认", mode, allowNote,
    groups: [], items: [{ id: "opt-a", label: "选项 A" }, { id: "opt-b", label: "选项 B" }, { id: "yes", label: "同意" }],
    actions: [{ id: "confirm", label: "确认并提交", kind: "primary", submitsSelections: true }],
    createdAt: NOW, expiresAt: NOW + TTL, submission: null, resolved: null,
  } as StoredChoiceCard;
}

function renderTurn(turn: ReturnType<typeof extractTurnContext>, cards: StoredChoiceCard[]) {
  const round: ArchivedRound = {
    turnId: turn.turnId, producedAt: NOW, roundSeq: 1, user: turn.user, assistant: turn.assistant, hasRealUser: turn.hasRealUser,
  };
  const topic: ArchivedTopic = {
    version: 1, agentId: "a1", topicId: "qa-1", allTurnIds: [turn.turnId], rounds: [round], updatedAt: NOW,
  };
  return renderArchivedTopic(topic, Object.fromEntries(cards.map(c => [c.cardId, c])));
}

function twoCardEntries(input: { c1Note?: string; c2Note?: string; text?: string } = {}) {
  const c1 = card("c-1", "single");
  const c2 = card("c-2", "multi");
  const entries = [
    { card: c1, submission: { action: "confirm", selectedIds: [] as string[], ...(input.c1Note !== undefined ? { note: input.c1Note } : {}), messageId: "session-workbench:choices:batch:r2-f01", submittedAt: NOW, sendFailed: false } },
    { card: c2, submission: { action: "confirm", selectedIds: [] as string[], ...(input.c2Note !== undefined ? { note: input.c2Note } : {}), messageId: "session-workbench:choices:batch:r2-f01", submittedAt: NOW, sendFailed: false } },
  ];
  return { cards: [c1, c2], message: buildChoiceBatchSubmitMessage(entries, input.text) };
}

test("R2 F-01 双卡批量零勾选+备注：extractTurnContext 解析全部 2 段围栏，renderArchivedTopic 产出 2 个结构化 user_action 且各保留 note、零原始围栏残留", () => {
  const { cards, message } = twoCardEntries({ c1Note: "单选只写备注", c2Note: "多选也只写备注" });
  assert.equal((message.match(/<session-workbench-choices submitted>/g) ?? []).length, 2, "夹具必须包含两段真实提交围栏");
  const turn = extractTurnContext([
    userEntry("t-r2-f01-dual-note", 1, message, { messageId: "session-workbench:choices:batch:r2-f01" }),
    assistantEntry("t-r2-f01-dual-note", 2, "收到两张卡的补充说明"),
  ] as any, "t-r2-f01-dual-note");

  assert.equal(turn.user.length, 2, "两段真实围栏应各自生成一个 userAction 条目，不得把第二段当正文");
  assert.deepEqual(turn.user.map(part => part.userAction?.cardId), ["c-1", "c-2"]);
  assert.deepEqual(turn.user.map(part => part.userAction?.action), ["confirm", "confirm"]);
  assert.deepEqual(turn.user.map(part => part.userAction?.selectedIds), [[], []]);
  assert.deepEqual(turn.user.map(part => part.userAction?.note), ["单选只写备注", "多选也只写备注"]);
  for (const part of turn.user) {
    assert.equal(part.text ?? "", "", "纯批量回执不得把机器 JSON 或第二段原始 XML 当用户正文");
    assert.equal((part.text ?? "").includes("<session-workbench-choices submitted>"), false);
  }

  const rendered = renderTurn(turn, cards);
  const blocks = rendered.rounds[0]!.blocks;
  const actions = blocks.filter(block => block.kind === "user_action");
  assert.equal(actions.length, 2, "渲染归档回合必须产出 2 个结构化 user_action 块");
  assert.deepEqual(actions.map(action => action.cardId), ["c-1", "c-2"]);
  assert.deepEqual(actions.map(action => action.note), ["单选只写备注", "多选也只写备注"]);
  assert.deepEqual(actions.map(action => action.selectedIds), [[], []]);
  assert.deepEqual(actions.map(action => action.actionLabel), ["确认并提交", "确认并提交"]);
  assert.equal(actions.some(action => action.textMode === true), false, "single/multi 报告不得误标 textMode");
  const renderedJson = JSON.stringify(blocks);
  assert.equal(renderedJson.includes("<session-workbench-choices submitted>"), false, "归档渲染结果零原始围栏残留");
  assert.equal(renderedJson.includes("session-workbench-choices"), false, "归档渲染结果零机器标签/JSON 残留");
  assert.equal(blocks.some(block => block.kind === "text" && block.role === "user"), false, "纯双卡回执不产生伪造的用户正文");
});

test("R2 F-01 双卡含勾选+残余追问正文：2 个 user_action 各自保留 selectedIds/note，残余追问原文保留且零真实围栏残留", () => {
  const c1 = card("c-1", "single");
  const c2 = card("c-2", "multi");
  const followup = "另外请优先处理蓝色方案，谢谢。";
  const entries = [
    { card: c1, submission: { action: "confirm", selectedIds: ["yes"], note: "第一张卡备注", messageId: "session-workbench:qa:follow:qa-1:r2-f01-mixed", submittedAt: NOW, sendFailed: false } },
    { card: c2, submission: { action: "confirm", selectedIds: ["opt-a", "opt-b"], note: "第二张卡备注", messageId: "session-workbench:qa:follow:qa-1:r2-f01-mixed", submittedAt: NOW, sendFailed: false } },
  ];
  const message = buildChoiceBatchSubmitMessage(entries, followup);
  assert.equal((message.match(/<session-workbench-choices submitted>/g) ?? []).length, 2);
  const turn = extractTurnContext([
    userEntry("t-r2-f01-mixed", 1, message, { messageId: "session-workbench:qa:follow:qa-1:r2-f01-mixed" }),
    assistantEntry("t-r2-f01-mixed", 2, "已记录"),
  ] as any, "t-r2-f01-mixed");

  const actionParts = turn.user.filter(part => part.userAction);
  assert.equal(actionParts.length, 2, "含残余正文时仍必须保留 2 个结构化 userAction 条目");
  assert.deepEqual(actionParts.map(part => part.userAction?.cardId), ["c-1", "c-2"]);
  assert.deepEqual(actionParts.map(part => part.userAction?.selectedIds), [["yes"], ["opt-a", "opt-b"]]);
  assert.deepEqual(actionParts.map(part => part.userAction?.note), ["第一张卡备注", "第二张卡备注"]);
  const residualText = turn.user.map(part => part.text ?? "").join("\n");
  assert.ok(residualText.includes(followup), `残余追问正文必须保留，实际=${JSON.stringify(residualText)}`);
  assert.equal(residualText.includes("<session-workbench-choices submitted>"), false, "真实提交围栏必须全部剥离");
  assert.equal(residualText.includes("</session-workbench-choices>"), false, "真实提交围栏关闭标签不得残留");
  assert.equal(residualText.includes("\"cardId\":\"c-2\""), false, "第二段载荷 JSON 不得泄入正文");

  const rendered = renderTurn(turn, [c1, c2]);
  const blocks = rendered.rounds[0]!.blocks;
  const actions = blocks.filter(block => block.kind === "user_action");
  assert.equal(actions.length, 2);
  assert.deepEqual(actions.map(action => action.cardId), ["c-1", "c-2"]);
  assert.deepEqual(actions.map(action => action.selectedIds), [["yes"], ["opt-a", "opt-b"]]);
  assert.deepEqual(actions.map(action => action.selectedLabels), [["同意"], ["选项 A", "选项 B"]]);
  assert.deepEqual(actions.map(action => action.note), ["第一张卡备注", "第二张卡备注"]);
  const userTexts = blocks.filter(block => block.kind === "text" && block.role === "user").map((block: any) => block.text ?? "").join("\n");
  assert.ok(userTexts.includes(followup), "渲染后的用户文本块保留残余追问原文");
  const renderedJson = JSON.stringify(blocks);
  assert.equal(renderedJson.includes("<session-workbench-choices submitted>"), false, "真实围栏不得进入任何渲染块");
  assert.equal(renderedJson.includes("</session-workbench-choices>"), false);
});

test("R2 F-01 + R145-r2 D4 代码保护：围栏代码块与行内反引号内的字面标签逐字保留、不解析为 userAction、不误剥，两段真实围栏照常解析", () => {
  const { cards, message } = twoCardEntries({ c1Note: "真实备注一", c2Note: "真实备注二" });
  const fencedExample = "```html\n<session-workbench-choices submitted>\n{\"cardId\":\"fake-fence\",\"action\":\"confirm\",\"selectedIds\":[\"x\"],\"note\":\"代码块里的示例不得解析\"}\n</session-workbench-choices>\n```";
  const inlineExample = "行内示例：`<session-workbench-choices submitted>{\"cardId\":\"fake-inline\",\"action\":\"confirm\",\"selectedIds\":[],\"note\":\"行内示例\"}</session-workbench-choices>` 结束";
  const residual = `请参考我贴的示例：\n${fencedExample}\n${inlineExample}\n真正的问题：为什么示例标签没有被当成提交？`;
  const fullMessage = `${message}\n${residual}`;
  assert.equal(parseChoiceSubmitFence(fencedExample), null, "纯代码块里的字面标签不得被 parseChoiceSubmitFence 解析");
  assert.equal(parseChoiceSubmitFence(inlineExample), null, "纯行内反引号里的字面标签不得被 parseChoiceSubmitFence 解析");

  const turn = extractTurnContext([
    userEntry("t-r2-f01-code", 1, fullMessage, { messageId: "session-workbench:qa:follow:qa-1:r2-f01-code" }),
    assistantEntry("t-r2-f01-code", 2, "示例保留"),
  ] as any, "t-r2-f01-code");

  const actionParts = turn.user.filter(part => part.userAction);
  assert.equal(actionParts.length, 2, "只能解析两段真实提交围栏，代码里的 fake-fence/fake-inline 绝不当 userAction");
  assert.deepEqual(actionParts.map(part => part.userAction?.cardId), ["c-1", "c-2"]);
  assert.deepEqual(actionParts.map(part => part.userAction?.note), ["真实备注一", "真实备注二"]);
  assert.equal(actionParts.some(part => part.userAction?.cardId?.startsWith("fake-")), false);
  const residualText = turn.user.map(part => part.text ?? "").join("\n");
  assert.ok(residualText.includes(fencedExample), "围栏代码块内字面标签必须逐字保留");
  assert.ok(residualText.includes(inlineExample), "行内反引号内字面标签必须逐字保留");
  assert.ok(residualText.includes("fake-fence") && residualText.includes("fake-inline"), "示例载荷原文保留");
  assert.ok(residualText.includes("真正的问题：为什么示例标签没有被当成提交？"), "真实追问保留");
  // 真实围栏本身（在 residual 开头之前的两段机器块）不得混入残余正文。
  assert.equal(residualText.startsWith("<session-workbench-choices submitted>"), false, "真实两段围栏已剥离，残余正文以用户示例开头");
  assert.equal(residualText.includes("\"cardId\":\"c-1\""), false, "真实第一段载荷不残留");
  assert.equal(residualText.includes("\"cardId\":\"c-2\""), false, "真实第二段载荷不残留");

  const rendered = renderTurn(turn, cards);
  const blocks = rendered.rounds[0]!.blocks;
  const actions = blocks.filter(block => block.kind === "user_action");
  assert.equal(actions.length, 2);
  assert.deepEqual(actions.map(action => action.cardId), ["c-1", "c-2"]);
  const userTexts = blocks.filter(block => block.kind === "text" && block.role === "user").map((block: any) => block.text ?? "").join("\n");
  assert.ok(userTexts.includes(fencedExample), "渲染文本块完整保留代码块示例");
  assert.ok(userTexts.includes(inlineExample), "渲染文本块完整保留行内示例");
});
