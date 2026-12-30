import { test } from "node:test";
import assert from "node:assert/strict";
import { performance as nodePerformance } from "node:perf_hooks";
import { buildChoiceBatchSubmitMessage, buildChoiceSubmitMessage, type StoredChoiceCard } from "../../shared/choices.ts";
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

/**
 * R2 F-01-R2（唯一必修）：存量外发消息的 JSON note 字符串可含 `</session-workbench-choices>`、开标签、
 * 反引号、花括号、换行与转义引号；解析器必须按确定性 JSON 对象边界扫描，绝不能被字符串内的闭标签提前截断。
 */
test("R2 F-01-R2 单卡 note 含闭标签+反引号+右花括号+换行+转义引号：parseChoiceSubmitFence 与 extractTurnContext → renderArchivedTopic 完整保留 note 且零机器围栏进正文", () => {
  const c1 = card("c-1", "single");
  const trickyNote = '单卡备注：</session-workbench-choices>、开标签 <session-workbench-choices submitted>、反引号 `code`、右花括号 } 与 {、换行\n第二行含转义引号 "引号" 和反斜杠 \\ 结束';
  assert.ok(trickyNote.includes("\n") && trickyNote.includes('"') && trickyNote.includes("\\") && trickyNote.includes("}") && trickyNote.includes("`"));
  assert.ok(trickyNote.includes("</session-workbench-choices>"));
  const message = buildChoiceSubmitMessage(c1, {
    action: "confirm", selectedIds: [], note: trickyNote,
    messageId: "session-workbench:choices:r3-single-tricky", submittedAt: NOW, sendFailed: false, delivery: "sent",
  } as any);
  const parsed = parseChoiceSubmitFence(message);
  assert.ok(parsed, "含闭标签/反引号/花括号/换行的 note 仍必须解析为真实 userAction，不得因非贪婪截断返回 null");
  assert.equal(parsed.cardId, "c-1");
  assert.equal(parsed.action, "confirm");
  assert.deepEqual(parsed.selectedIds, []);
  assert.equal(parsed.note, trickyNote, "单卡 note 必须逐字一致（换行/引号/反斜杠/闭标签全部保留）");

  const turn = extractTurnContext([
    userEntry("t-r3-single-tricky", 1, message, { messageId: "session-workbench:choices:r3-single-tricky" }),
    assistantEntry("t-r3-single-tricky", 2, "收到含特殊字符的备注"),
  ] as any, "t-r3-single-tricky");
  assert.equal(turn.user.length, 1);
  assert.equal(turn.user[0]!.userAction?.note, trickyNote);
  assert.equal(turn.user[0]!.text ?? "", "", "真实单卡围栏（含 note 内特殊字符）不得泄漏到用户正文");
  assert.equal((turn.user[0]!.text ?? "").includes("session-workbench-choices"), false);

  const rendered = renderTurn(turn, [c1]);
  const blocks = rendered.rounds[0]!.blocks;
  const actions = blocks.filter(block => block.kind === "user_action");
  assert.equal(actions.length, 1);
  assert.equal((actions[0] as any).cardId, "c-1");
  assert.equal((actions[0] as any).note, trickyNote, "归档渲染 user_action 的 note 逐字一致");
  assert.equal((actions[0] as any).actionLabel, "确认并提交");
  assert.equal(blocks.some(block => block.kind === "text" && block.role === "user"), false, "单卡纯回执零用户正文块");
});

test("R2 F-01-R2 双卡批量单侧 note 含闭标签/反引号/花括号/换行/引号：两段均解析为 user_action，note 逐字一致，零机器围栏进入正文", () => {
  const trickyA = '第一张：保留 </session-workbench-choices>、反引号 `a` 与 }、换行\n第二行 "引号" 和反斜杠 \\ 结束';
  const normalB = "第二张普通备注，无特殊标签。";
  const { cards, message } = twoCardEntries({ c1Note: trickyA, c2Note: normalB });
  assert.equal((message.match(/<session-workbench-choices submitted>/g) ?? []).length, 2, "夹具真实开标签应为两段");
  const turn = extractTurnContext([
    userEntry("t-r3-dual-one", 1, message, { messageId: "session-workbench:qa:follow:qa-1:r3-dual-one" }),
    assistantEntry("t-r3-dual-one", 2, "收到两张卡"),
  ] as any, "t-r3-dual-one");

  assert.equal(turn.user.length, 2, "单侧 note 含内嵌闭标签不得截断第一段或伤害第二段");
  assert.deepEqual(turn.user.map(part => part.userAction?.cardId), ["c-1", "c-2"]);
  assert.deepEqual(turn.user.map(part => part.userAction?.note), [trickyA, normalB]);
  for (const part of turn.user) {
    assert.equal(part.text ?? "", "", "两段真实围栏均被完整剥离，机器 JSON 不得泄入用户正文");
    assert.equal((part.text ?? "").includes("session-workbench-choices"), false);
  }

  const rendered = renderTurn(turn, cards);
  const blocks = rendered.rounds[0]!.blocks;
  const actions = blocks.filter(block => block.kind === "user_action");
  assert.equal(actions.length, 2, "必须产出 2 个完整结构化 user_action 块");
  assert.deepEqual(actions.map(action => action.cardId), ["c-1", "c-2"]);
  assert.deepEqual(actions.map(action => action.note), [trickyA, normalB]);
  assert.equal(blocks.some(block => block.kind === "text" && block.role === "user"), false, "纯批量回执零用户正文块");
});

test("R2 F-01-R2 双卡批量双侧 note 均含闭标签+开标签+反引号+花括号+换行+转义引号：仍产出 2 个完整 user_action，双方 note 逐字一致，零机器围栏进入正文", () => {
  const trickyA = 'A侧：</session-workbench-choices> 与开标签 <session-workbench-choices submitted>，反引号 `a`，花括号 } {，换行\n第二行 "双引号" 与反斜杠 \\ 结束';
  const trickyB = 'B侧：内嵌 </session-workbench-choices> 两次 </session-workbench-choices> 加开标签 <session-workbench-choices submitted>，双反引号 ``b``，嵌套 } { }，换行\n第三行 "转义引号" 与反斜杠 \\ 收尾';
  for (const note of [trickyA, trickyB]) {
    assert.ok(note.includes("</session-workbench-choices>") && note.includes("<session-workbench-choices submitted>"));
    assert.ok(note.includes("`") && note.includes("}") && note.includes("\n") && note.includes('"') && note.includes("\\"));
  }
  const { cards, message } = twoCardEntries({ c1Note: trickyA, c2Note: trickyB });
  const turn = extractTurnContext([
    userEntry("t-r3-dual-both", 1, message, { messageId: "session-workbench:qa:follow:qa-1:r3-dual-both" }),
    assistantEntry("t-r3-dual-both", 2, "收到两张特殊备注"),
  ] as any, "t-r3-dual-both");

  assert.equal(turn.user.length, 2, "双侧 note 的内嵌开/闭标签均属字符串内容，真实两段围栏仍恰好解析为 2 个 userAction");
  assert.deepEqual(turn.user.map(part => part.userAction?.cardId), ["c-1", "c-2"]);
  assert.deepEqual(turn.user.map(part => part.userAction?.note), [trickyA, trickyB], "双侧 note 的闭/开标签、反引号、花括号、换行、转义引号逐字一致");
  for (const part of turn.user) {
    assert.equal(part.text ?? "", "", "真实两段围栏整体剥离，不得有截断尾巴/原始 XML 泄入正文");
    assert.equal((part.text ?? "").includes("session-workbench-choices"), false);
  }

  const rendered = renderTurn(turn, cards);
  const blocks = rendered.rounds[0]!.blocks;
  const actions = blocks.filter(block => block.kind === "user_action");
  assert.equal(actions.length, 2, "双侧特殊 note 也必须产出 2 个完整 user_action 块");
  assert.deepEqual(actions.map(action => action.cardId), ["c-1", "c-2"]);
  assert.deepEqual(actions.map(action => action.note), [trickyA, trickyB]);
  assert.deepEqual(actions.map(action => action.actionLabel), ["确认并提交", "确认并提交"]);
  assert.equal(blocks.some(block => block.kind === "text" && block.role === "user"), false, "纯双卡回执零用户正文块");
});

/**
 * R4 F-01-R3（算法性能必修）：严格 O(N) 线性化，消除重复损坏开标签/多代码区间下的 O(N²) 退化。
 * 性能断言采用宽松绝对阈值（4000 组 < 200ms）与近线性倍增上限（不按墙钟抖动误杀），
 * 同时校验尾部合法围栏功能结果完全正确。
 */
function timed<T>(fn: () => T): { value: T; ms: number } {
  const start = nodePerformance.now();
  const value = fn();
  return { value, ms: nodePerformance.now() - start };
}

test("R2 F-01-R3 性能线性：重复损坏开标签+残缺 JSON 4000 组与尾随单闭标签变体快速完成，尾部合法围栏正确解析且耗时近线性", () => {
  const c1 = card("c-1", "single");
  const tailNote = "尾部合法围栏：线性解析保留备注";
  const validFence = buildChoiceSubmitMessage(c1, {
    action: "confirm", selectedIds: [], note: tailNote,
    messageId: "session-workbench:choices:r4-tail", submittedAt: NOW, sendFailed: false, delivery: "sent",
  } as any);
  const brokenUnit = '<session-workbench-choices submitted>{"x":';
  assert.equal(brokenUnit.length, 42);
  const buildWithValid = (k: number) => brokenUnit.repeat(k) + validFence;

  const small = timed(() => parseChoiceSubmitFence(buildWithValid(2000)));
  assert.equal(small.value?.note, tailNote, "2000 组损坏前缀后尾部合法围栏必须正确解析");
  const large = timed(() => parseChoiceSubmitFence(buildWithValid(4000)));
  assert.equal(large.value?.note, tailNote, "4000 组损坏前缀后尾部合法围栏必须正确解析");
  assert.equal(large.value?.cardId, "c-1");
  assert.deepEqual(large.value?.selectedIds, []);
  assert.ok(large.ms < 200, `4000 组重复损坏标签 + 合法尾部围栏必须 <200ms，实际 ${large.ms.toFixed(2)}ms`);
  assert.ok(
    large.ms <= Math.max(40, small.ms * 3.5),
    `损坏组数翻倍耗时须近线性（~2×）而非二次方（~4×）：2000 组 ${small.ms.toFixed(2)}ms，4000 组 ${large.ms.toFixed(2)}ms`,
  );

  const tailOnlyClose = brokenUnit.repeat(4000) + "</session-workbench-choices>";
  const tailOnly = timed(() => parseChoiceSubmitFence(tailOnlyClose));
  assert.equal(tailOnly.value, null, "重复损坏前缀 + 尾部单个闭标签不得误解析出 userAction");
  assert.ok(tailOnly.ms < 200, `4000 组重复损坏标签 + 尾部单个闭标签必须 <200ms，实际 ${tailOnly.ms.toFixed(2)}ms`);

  const closeBeforeValid = brokenUnit.repeat(4000) + "</session-workbench-choices>\n" + validFence;
  const crossClose = timed(() => parseChoiceSubmitFence(closeBeforeValid));
  assert.equal(crossClose.value?.note, tailNote, "损坏前缀尾部孤闭标签之后的合法围栏仍须解析");
  assert.ok(crossClose.ms < 200, `损坏前缀+孤闭标签+合法围栏必须 <200ms，实际 ${crossClose.ms.toFixed(2)}ms`);
});

test("R2 F-01-R3 性能线性：2000 组多行内反引号代码区间 + 2000 个损坏标签 + 尾随合法围栏快速完成且不削弱代码保护", () => {
  const c1 = card("c-1", "single");
  const tailNote = "多行内反引号区间夹击后的合法尾部围栏";
  const validFence = buildChoiceSubmitMessage(c1, {
    action: "confirm", selectedIds: [], note: tailNote,
    messageId: "session-workbench:choices:r4-many-ranges", submittedAt: NOW, sendFailed: false, delivery: "sent",
  } as any);
  const groups = 2000;
  const unit = "`inline-code`<session-workbench-choices submitted>{\"x\":\n";
  const text = unit.repeat(groups) + validFence;
  const measured = timed(() => parseChoiceSubmitFence(text));
  assert.equal(measured.value?.note, tailNote, "多代码区间与损坏标签夹击下仍须正确解析尾部合法围栏");
  assert.equal(measured.value?.cardId, "c-1");
  assert.ok(measured.ms < 200, `2000 组行内反引号区间+损坏标签+合法围栏必须 <200ms，实际 ${measured.ms.toFixed(2)}ms`);
});

test("R2 F-01-R3 病理构造对抗：重复未闭合字符串/重复深嵌套花括号（含尾部单闭标签与合法围栏变体）均快速失败且不误伤后续合法围栏", () => {
  const c1 = card("c-1", "single");
  const tailNote = "病理构造之后的合法围栏备注";
  const validFence = buildChoiceSubmitMessage(c1, {
    action: "confirm", selectedIds: [], note: tailNote,
    messageId: "session-workbench:choices:r4-adversarial", submittedAt: NOW, sendFailed: false, delivery: "sent",
  } as any);
  const k = 4000;
  const patterns: Array<[string, string]> = [
    ["重复未闭合字符串", '<session-workbench-choices submitted>{"x":"'],
    ["重复深嵌套花括号", "<session-workbench-choices submitted>{{{{"],
    ["重复未闭合字符串+原始换行控制字符", '<session-workbench-choices submitted>{"x":"\n'],
  ];
  for (const [label, unit] of patterns) {
    const withValid = timed(() => parseChoiceSubmitFence(unit.repeat(k) + validFence));
    assert.equal(withValid.value?.note, tailNote, `${label}: 尾部合法围栏必须仍被正确解析`);
    assert.ok(withValid.ms < 200, `${label}+合法围栏必须 <200ms，实际 ${withValid.ms.toFixed(2)}ms`);
    const withSingleClose = timed(() => parseChoiceSubmitFence(unit.repeat(k) + "</session-workbench-choices>"));
    assert.equal(withSingleClose.value, null, `${label}+尾部单闭标签不得误解析`);
    assert.ok(withSingleClose.ms < 200, `${label}+尾部单闭标签必须 <200ms，实际 ${withSingleClose.ms.toFixed(2)}ms`);
  }
});
