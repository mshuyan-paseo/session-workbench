import { test } from "node:test";
import assert from "node:assert/strict";
import {
  WAITING_USER_METADATA_KEY,
  WAITING_USER_CONFIRM_TOOL,
  WAITING_USER_DEFAULT_TTL_HOURS,
  WAITING_USER_MAX_ITEMS,
  waitingUserConfirmInputSchema,
  parseWaitingUserDoc,
  deriveActiveWaitingUser,
  deriveExpiredWaitingUser,
  extractTurnInboundMessages,
  resolveClearedWaitingIds,
  buildUserConfirmationPrompt,
  type WaitingUserDoc,
  type WaitingUserItem,
} from "../../shared/waiting-user.ts";
import { CHOICES_TOOL, choiceCardInputSchema, choiceInputKey } from "../../shared/choices.ts";

function makeItem(over: Partial<WaitingUserItem> = {}): WaitingUserItem {
  return {
    id: "prompt:1",
    kind: "text_confirm",
    summary: "请确认是否发送今日日报",
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_000_000_000 + 72 * 3600_000,
    ...over,
  };
}

function makeDoc(items: WaitingUserItem[], over: Partial<WaitingUserDoc> = {}): WaitingUserDoc {
  return {
    version: 1,
    agentId: "a1",
    nextSeq: 2,
    updatedAt: 1_700_000_000_000,
    archivedAt: null,
    items,
    ...over,
  };
}

test("R50 schema: request_user_confirmation wait/clear 契约与禁止 scope:all", () => {
  assert.equal(WAITING_USER_DEFAULT_TTL_HOURS, 72);
  assert.equal(WAITING_USER_MAX_ITEMS, 20);
  assert.equal(waitingUserConfirmInputSchema.safeParse({ action: "wait", summary: "确认发版范围" }).success, true);
  assert.equal(waitingUserConfirmInputSchema.safeParse({ action: "wait", summary: "确认", ttlHours: 168 }).success, true);
  assert.equal(waitingUserConfirmInputSchema.safeParse({ action: "wait", summary: "   " }).success, false);
  assert.equal(waitingUserConfirmInputSchema.safeParse({ action: "wait", summary: "x".repeat(121) }).success, false);
  assert.equal(waitingUserConfirmInputSchema.safeParse({ action: "wait", summary: "确认", ttlHours: 0 }).success, false);
  assert.equal(waitingUserConfirmInputSchema.safeParse({ action: "wait", summary: "确认", ttlHours: 169 }).success, false);
  assert.equal(waitingUserConfirmInputSchema.safeParse({ action: "clear" }).success, true);
  assert.equal(waitingUserConfirmInputSchema.safeParse({ action: "clear", cardId: "c-1", reason: "已由用户说明" }).success, true);
  // 派单 158 修订 #4：不提供 scope:"all"
  assert.equal(waitingUserConfirmInputSchema.safeParse({ action: "clear", scope: "all" }).success, false);
});

test("R50 parse: 损坏或归属不符的 metadata 返回 null 且绝不抛错", () => {
  assert.equal(parseWaitingUserDoc(null, "a1"), null);
  assert.equal(parseWaitingUserDoc({}, "a1"), null);
  assert.equal(parseWaitingUserDoc({ [WAITING_USER_METADATA_KEY]: "corrupt" }, "a1"), null);
  assert.equal(parseWaitingUserDoc({ [WAITING_USER_METADATA_KEY]: { version: 99, agentId: "a1" } }, "a1"), null);
  assert.equal(parseWaitingUserDoc({ [WAITING_USER_METADATA_KEY]: makeDoc([], { agentId: "other" }) }, "a1"), null);
  const valid = parseWaitingUserDoc({ [WAITING_USER_METADATA_KEY]: makeDoc([makeItem()]) }, "a1");
  assert.ok(valid);
  assert.equal(valid!.items.length, 1);
});

test("R50 derive: 读侧按时间判定活跃与自然过期（归档优先屏蔽）", () => {
  const t0 = 1_700_000_000_000;
  const i1 = makeItem({ id: "card:c-1", kind: "choice_card", cardId: "c-1", summary: "卡片一", createdAt: t0, expiresAt: t0 + 10_000 });
  const i2 = makeItem({ id: "prompt:2", kind: "text_confirm", summary: "文字确认二", createdAt: t0 + 1_000, expiresAt: t0 + 30_000 });
  const doc = makeDoc([i1, i2]);

  const active1 = deriveActiveWaitingUser(doc, t0 + 5_000);
  assert.ok(active1);
  assert.equal(active1!.count, 2);
  assert.equal(active1!.summary, "文字确认二");
  assert.equal(active1!.since, t0);
  assert.equal(active1!.nextExpiryAt, t0 + 10_000);
  assert.equal(active1!.allExpireAt, t0 + 30_000);
  assert.equal(deriveExpiredWaitingUser(doc, t0 + 5_000), null);

  // i1 过期但 i2 仍活跃
  const active2 = deriveActiveWaitingUser(doc, t0 + 15_000);
  assert.ok(active2);
  assert.equal(active2!.count, 1);
  assert.equal(active2!.summary, "文字确认二");
  assert.equal(deriveExpiredWaitingUser(doc, t0 + 15_000), null);

  // 全部自然过期：读侧立即可见过期事实，不写目标文档
  assert.equal(deriveActiveWaitingUser(doc, t0 + 30_001), null);
  const exp = deriveExpiredWaitingUser(doc, t0 + 30_001);
  assert.ok(exp);
  assert.equal(exp!.expiredAt, t0 + 30_000);
  assert.equal(exp!.count, 2);

  // 归档后活跃与过期均为 null
  const archived = makeDoc([i1], { archivedAt: t0 + 1_000 });
  assert.equal(deriveActiveWaitingUser(archived, t0 + 5_000), null);
  assert.equal(deriveExpiredWaitingUser(archived, t0 + 50_000), null);
});

test("R50 inbound: 识别全部入站并严格排除子会话通知/跨会话消息/定时任务/变更请求/续跑/卡片提交", () => {
  const entries = [
    { seqStart: 1, timestamp: "2026-12-23T08:00:00.000Z", item: { type: "tool_call", callId: "paseo-agent-message:n1", name: "agent_finished" } },
    { seqStart: 2, timestamp: "2026-12-23T08:00:01.000Z", item: { type: "tool_call", callId: "paseo-agent-message:m1", name: "agent_message" } },
    { seqStart: 3, timestamp: "2026-12-23T08:00:02.000Z", item: { type: "tool_call", callId: "paseo-system:s1", name: "heartbeat" } },
    { seqStart: 4, timestamp: "2026-12-23T08:00:03.000Z", item: { type: "tool_call", callId: "paseo-change-request:pr1", name: "change_request_update" } },
    { seqStart: 5, timestamp: "2026-12-23T08:00:04.000Z", item: { type: "user_message", messageId: "session-workbench:goal-continue:a1:r1-c1:abcd", text: "续跑" } },
    { seqStart: 6, timestamp: "2026-12-23T08:00:05.000Z", item: { type: "user_message", clientMessageId: "session-workbench:choices:a1:c-1", text: "<session-workbench-choices submitted>" } },
    { seqStart: 7, timestamp: "2026-12-23T08:00:06.000Z", item: { type: "assistant_message", text: "普通回复" } },
  ];
  const inbound = extractTurnInboundMessages(entries);
  assert.equal(inbound.filter(m => m.kind === "user").length, 0);
  assert.equal(inbound.filter(m => m.kind === "plugin").length, 2);
  assert.equal(inbound.filter(m => m.kind === "non-user").length, 4);

  const cleared = resolveClearedWaitingIds([makeItem({ createdAt: Date.parse("2026-12-23T07:59:00.000Z") })], entries);
  assert.equal(cleared.size, 0);
});

test("R50 ordering: item.createdAt < 用户消息时间清除；同回合先消息后建卡保留；同刻以时间线先后为准；判不出保留", () => {
  const cardInput = choiceCardInputSchema.parse({
    title: "新卡片",
    items: [{ id: "opt-a", label: "A" }],
    actions: [{ id: "send", label: "发送", submitsSelections: true }],
  });
  const key = choiceInputKey(cardInput);
  const tMsg = Date.parse("2026-12-23T08:00:10.000Z");

  // 1) 早于用户消息 -> 清除
  const oldItem = makeItem({ id: "prompt:old", createdAt: tMsg - 1 });
  // 2) 晚于用户消息 -> 保留
  const newerItem = makeItem({ id: "card:c-new", kind: "choice_card", cardId: "c-new", inputKey: key, summary: "新卡片", createdAt: tMsg + 1 });
  const entriesNormal = [
    { seqStart: 10, timestamp: "2026-12-23T08:00:10.000Z", item: { type: "user_message", messageId: "u-1", text: "好的" } },
    { seqStart: 11, timestamp: "2026-12-23T08:00:10.001Z", item: { type: "tool_call", callId: "call_1", name: `paseo.${CHOICES_TOOL}`, mcp: { server: "paseo", tool: CHOICES_TOOL }, detail: { input: cardInput } } },
  ];
  const c1 = resolveClearedWaitingIds([oldItem, newerItem], entriesNormal);
  assert.equal(c1.has("prompt:old"), true);
  assert.equal(c1.has("card:c-new"), false);

  // 3) 同毫秒同刻：时间线上先工具后插话 -> 清除；先用户后工具 -> 保留
  const sameTsCard = makeItem({ id: "card:c-same", kind: "choice_card", cardId: "c-same", inputKey: key, summary: "新卡片", createdAt: tMsg });
  const toolBeforeUser = [
    { seqStart: 20, timestamp: "2026-12-23T08:00:10.000Z", item: { type: "tool_call", callId: "call_2", name: `mcp__paseo__${CHOICES_TOOL}`, detail: { input: cardInput } } },
    { seqStart: 21, timestamp: "2026-12-23T08:00:10.000Z", item: { type: "user_message", messageId: "u-2", text: "插话取消" } },
  ];
  assert.equal(resolveClearedWaitingIds([sameTsCard], toolBeforeUser).has("card:c-same"), true);

  const userBeforeTool = [
    { seqStart: 30, timestamp: "2026-12-23T08:00:10.000Z", item: { type: "user_message", messageId: "u-3", text: "开始吧" } },
    { seqStart: 31, timestamp: "2026-12-23T08:00:10.000Z", item: { type: "tool_call", callId: "call_3", name: `mcp__paseo__${CHOICES_TOOL}`, detail: { input: cardInput } } },
  ];
  assert.equal(resolveClearedWaitingIds([sameTsCard], userBeforeTool).has("card:c-same"), false);

  // 4) 同刻且时间线里找不到该等待项对应工具调用，或无 timestamp -> 判不出先后，保守保留
  const unknownOrder = [
    { seqStart: 40, timestamp: "2026-12-23T08:00:10.000Z", item: { type: "user_message", messageId: "u-4", text: "回复" } },
  ];
  assert.equal(resolveClearedWaitingIds([sameTsCard], unknownOrder).has("card:c-same"), false);

  const noTs = [
    { seqStart: 41, item: { type: "user_message", messageId: "u-5", text: "无时间戳回复" } },
  ];
  assert.equal(resolveClearedWaitingIds([oldItem], noTs).has("prompt:old"), false);
});

test("R50 prompt: 合并后提示词≤4行、按附着工具按需生成、含 Claude 原生提问防重说明", () => {
  assert.equal(buildUserConfirmationPrompt([]), undefined);
  const both = buildUserConfirmationPrompt([CHOICES_TOOL, WAITING_USER_CONFIRM_TOOL]);
  assert.ok(both);
  assert.ok(both!.split("\n").length <= 4, `提示词应≤4行: ${both}`);
  assert.ok(both!.includes(CHOICES_TOOL));
  assert.ok(both!.includes(WAITING_USER_CONFIRM_TOOL));
  assert.ok(both!.includes("AskUserQuestion"));

  const onlyChoice = buildUserConfirmationPrompt([CHOICES_TOOL]);
  assert.ok(onlyChoice && onlyChoice.includes(CHOICES_TOOL) && !onlyChoice.includes(WAITING_USER_CONFIRM_TOOL));

  const onlyConfirm = buildUserConfirmationPrompt([WAITING_USER_CONFIRM_TOOL]);
  assert.ok(onlyConfirm && onlyConfirm.includes(WAITING_USER_CONFIRM_TOOL) && !onlyConfirm.includes(CHOICES_TOOL));
});
