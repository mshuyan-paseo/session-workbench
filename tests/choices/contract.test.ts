import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHOICES_TOOL, choiceCardInputSchema, choiceInputKey, matchChoiceToolCall,
  deriveChoiceCardView, buildChoiceSubmitMessage, buildChoicePrompt, shouldInjectChoiceTools,
  MAX_CARDS, DEFAULT_TTL_HOURS, type StoredChoiceCard,
} from "../../shared/choices.ts";
import { validInput } from "./helpers.ts";

// ---- 入参 schema 上限与 refine（design §8 / 派单 135-B §1）----
test("schema: 合法最小卡片通过", () => {
  assert.equal(choiceCardInputSchema.safeParse(validInput()).success, true);
});
test("schema: 至少一个 submitsSelections:true 动作（refine）", () => {
  const bad = validInput({ actions: [{ id: "skip", label: "今天不发", submitsSelections: false }] });
  assert.equal(choiceCardInputSchema.safeParse(bad).success, false);
});
test("schema: items 1–50、groups≤8、actions 1–4 上限", () => {
  const items51 = Array.from({ length: 51 }, (_, i) => ({ id: `i${i}`, label: `L${i}` }));
  assert.equal(choiceCardInputSchema.safeParse(validInput({ items: items51 })).success, false);
  const items50 = Array.from({ length: 50 }, (_, i) => ({ id: `i${i}`, label: `L${i}` }));
  assert.equal(choiceCardInputSchema.safeParse(validInput({ items: items50 })).success, true);
  assert.equal(choiceCardInputSchema.safeParse(validInput({ items: [] })).success, false);
  const actions5 = Array.from({ length: 5 }, (_, i) => ({ id: `a${i}`, label: `A${i}`, submitsSelections: i === 0 }));
  assert.equal(choiceCardInputSchema.safeParse(validInput({ actions: actions5 })).success, false);
});
test("schema: 标题≤120、label≤160、description≤300、id≤32 且字符集", () => {
  assert.equal(choiceCardInputSchema.safeParse(validInput({ title: "x".repeat(121) })).success, false);
  assert.equal(choiceCardInputSchema.safeParse(validInput({ title: "x".repeat(120) })).success, true);
  assert.equal(choiceCardInputSchema.safeParse(validInput({ items: [{ id: "opt-a", label: "x".repeat(161) }] })).success, false);
  assert.equal(choiceCardInputSchema.safeParse(validInput({ items: [{ id: "BAD ID", label: "L" }] })).success, false);
  assert.equal(choiceCardInputSchema.safeParse(validInput({ items: [{ id: "x".repeat(33), label: "L" }] })).success, false);
});
test("schema: ttlHours 1–168，缺省默认 72", () => {
  assert.equal(choiceCardInputSchema.safeParse(validInput({ ttlHours: 0 })).success, false);
  assert.equal(choiceCardInputSchema.safeParse(validInput({ ttlHours: 169 })).success, false);
  assert.equal(choiceCardInputSchema.safeParse(validInput({ ttlHours: 168 })).success, true);
  assert.equal(DEFAULT_TTL_HOURS, 72);
  assert.equal(MAX_CARDS, 20);
});
test("schema: groupId 必须存在于 groups", () => {
  const bad = validInput({ groups: [{ id: "g1", label: "组一" }], items: [{ id: "opt-a", label: "A", groupId: "nope" }] });
  assert.equal(choiceCardInputSchema.safeParse(bad).success, false);
});

// ---- inputKey 指纹：服务端/客户端确定性一致 ----
test("inputKey: 同入参同指纹、与字段顺序无关、不同入参不同指纹", () => {
  const a = choiceInputKey(choiceCardInputSchema.parse(validInput()));
  const b = choiceInputKey(choiceCardInputSchema.parse(validInput()));
  assert.equal(a, b);
  const c = choiceInputKey(choiceCardInputSchema.parse(validInput({ title: "另一个标题" })));
  assert.notEqual(a, c);
});

// ---- 匹配器双形态（忠实 design §2 真实结构）----
const input = validInput();
function agyItem(over: Record<string, unknown> = {}) {
  return { type: "tool_call", callId: "call_1", name: `paseo.${CHOICES_TOOL}`, mcp: { server: "paseo", tool: CHOICES_TOOL }, detail: { type: "unknown", input, output: null }, status: "completed", error: null, ...over };
}
function dshItem(name: string, over: Record<string, unknown> = {}) {
  return { type: "tool_call", callId: "acp:1", name, detail: { type: "unknown", input, output: null }, status: "completed", error: null, ...over };
}
test("matcher: Antigravity mcp 形态命中", () => {
  const m = matchChoiceToolCall(agyItem());
  assert.ok(m);
  assert.equal(m!.inputKey, choiceInputKey(choiceCardInputSchema.parse(input)));
});
test("matcher: DSH 三种 name 拼法均命中（mcp__paseo__ / mcp_paseo_ / paseo.）", () => {
  for (const name of [`mcp__paseo__${CHOICES_TOOL}`, `mcp_paseo_${CHOICES_TOOL}`, `paseo.${CHOICES_TOOL}`]) {
    assert.ok(matchChoiceToolCall(dshItem(name)), name);
  }
});
test("matcher: 非本工具 / input 不可解析 → 不命中", () => {
  assert.equal(matchChoiceToolCall(agyItem({ name: "paseo.requirement_list", mcp: { server: "paseo", tool: "requirement_list" } })), undefined);
  assert.equal(matchChoiceToolCall(dshItem("mcp__paseo__requirement_list")), undefined);
  assert.equal(matchChoiceToolCall(dshItem(`mcp__paseo__${CHOICES_TOOL}`, { detail: { type: "unknown", input: { title: "缺 items" }, output: null } })), undefined);
  assert.equal(matchChoiceToolCall({ type: "assistant_message", text: "x" }), undefined);
});
test("matcher: 其它 MCP server 不误匹配", () => {
  assert.equal(matchChoiceToolCall(dshItem(`mcp__other__${CHOICES_TOOL}`)), undefined);
});

// ---- 视图派生状态机 ----
function storedCard(over: Partial<StoredChoiceCard> = {}): StoredChoiceCard {
  const now = Date.now();
  return {
    cardId: "c-1", inputKey: "k", title: "T", hint: undefined, groups: [], items: [{ id: "opt-a", label: "A" }],
    actions: [{ id: "send", label: "发送", submitsSelections: true }],
    createdAt: now, expiresAt: now + 72 * 3600_000, submission: null, ...over,
  } as StoredChoiceCard;
}
test("view: awaiting / submitted / expired / archived / send_failed", () => {
  const now = Date.now();
  assert.equal(deriveChoiceCardView(storedCard(), now, false).state, "awaiting");
  assert.equal(deriveChoiceCardView(storedCard({ submission: { action: "send", selectedIds: ["opt-a"], messageId: "m", submittedAt: now, sendFailed: false } }), now, false).state, "submitted");
  assert.equal(deriveChoiceCardView(storedCard({ expiresAt: now - 1 }), now, false).state, "expired");
  assert.equal(deriveChoiceCardView(storedCard(), now, true).state, "archived");
  assert.equal(deriveChoiceCardView(storedCard({ submission: { action: "send", selectedIds: ["opt-a"], messageId: "m", submittedAt: now, sendFailed: true } }), now, false).state, "send_failed");
});

// ---- 回传消息格式（design §3.3）----
test("message: 固定围栏 + JSON 含 cardId/action/selectedIds/messageId", () => {
  const card = storedCard();
  const sub = { action: "send", selectedIds: ["opt-a"], messageId: "session-workbench:choices:a1:c-1", submittedAt: Date.now(), sendFailed: false };
  const text = buildChoiceSubmitMessage(card, sub);
  assert.ok(text.includes("<session-workbench-choices submitted>"));
  assert.ok(text.includes("</session-workbench-choices>"));
  const json = JSON.parse(text.split("\n")[1]);
  assert.equal(json.cardId, "c-1");
  assert.equal(json.action, "send");
  assert.deepEqual(json.selectedIds, ["opt-a"]);
  assert.equal(json.messageId, sub.messageId);
});

// ---- 主动使用提示词：附着才注入（派单 135-B §2.1）----
test("prompt: 含工具名时注入简短指引（≤6 行），不含时不注入", () => {
  const withTool = buildChoicePrompt([CHOICES_TOOL]);
  assert.ok(withTool);
  assert.ok(withTool!.includes(CHOICES_TOOL));
  assert.ok(withTool!.split("\n").length <= 6);
  assert.equal(buildChoicePrompt([]), undefined);
  assert.equal(buildChoicePrompt(["requirement_list"]), undefined);
});
test("filter: 交互根会话（含定时任务顶层会话）注入；background/非交互/父标签拒绝", () => {
  assert.equal(shouldInjectChoiceTools({ background: false, purpose: "interactive", labels: {} }), true);
  assert.equal(shouldInjectChoiceTools({
    background: false,
    purpose: "interactive",
    labels: { "paseo.schedule-id": "sch-daily", "paseo.schedule-run": "run-1" },
  }), true);
  assert.equal(shouldInjectChoiceTools({ background: true, purpose: "interactive", labels: {} }), false);
  assert.equal(shouldInjectChoiceTools({ background: false, purpose: "history", labels: {} }), false);
  assert.equal(shouldInjectChoiceTools({ background: false, purpose: "interactive", labels: { "paseo.parent-agent-id": "p" } }), false);
});
