import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createQaHarness, validCardInput, userEntry, assistantEntry, toolEntry, markToolEntry, sleep, type QaHarness } from "./helpers.ts";
import { CHOICES_METADATA_KEY, CHOICES_TOOL, buildChoicePrompt } from "../../shared/choices.ts";
import { createChoiceTools } from "../../server/choices/agent-tools.ts";
import { QA_TOPICS_METADATA_KEY, parseQaDocStrict, projectQaReview } from "../../shared/qa-contract.ts";
// @ts-ignore -- .mjs 测试资产无类型声明（真实浏览器 E2E 共用主题模块）
import { lightTheme, darkTheme } from "../host-theme.mjs";

/**
 * R166 + R167 同批根治回归（Node 真实生产模块）：
 *  - R166：用户文本 / user_action 统一清晰聊天气泡样式（明暗双主题、1px 边框、「我」标签、紧凑/桌面宽度与圆角内边距），
 *          源接线与 AI 无框 Markdown 对照；
 *  - R167：主聊无显式锚点一律独立开条（不再被 15 分钟时间窗/唯一 pending 盲合并），
 *          专注页追问 messageId、卡片提交回执 messageId、AI 显式 topicId / shortTitle 唯一匹配仍精准归并；
 *          系统提示词与工具描述同步强化话题指引。
 */

const repo = join(import.meta.dirname, "..", "..");

function parseHex(value: string): [number, number, number] {
  const m = /^#([0-9a-f]{6})$/i.exec(value.trim());
  assert.ok(m, `期望 #rrggbb 颜色: ${value}`);
  return [parseInt(m![1]!.slice(0, 2), 16), parseInt(m![1]!.slice(2, 4), 16), parseInt(m![1]!.slice(4, 6), 16)];
}
function relativeLuminance(rgb: [number, number, number]): number {
  const channel = (raw: number) => {
    const s = Math.max(0, Math.min(255, raw)) / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}
function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(parseHex(a));
  const l2 = relativeLuminance(parseHex(b));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

async function loadUserBubbleModule(): Promise<any> {
  try {
    const mod: any = await import("../../client/qa/qa-user-bubble.ts");
    assert.equal(typeof mod.resolveUserBubbleStyle, "function", "client/qa/qa-user-bubble.ts 必须导出 resolveUserBubbleStyle(theme, compact)");
    assert.equal(typeof mod.resolveUserBubbleLabelStyle, "function", "client/qa/qa-user-bubble.ts 必须导出 resolveUserBubbleLabelStyle(theme)");
    return mod;
  } catch (error) {
    assert.fail(`R166 用户气泡纯样式 helper 尚未落地（client/qa/qa-user-bubble.ts）: ${String(error)}`);
  }
}

test("R166 用户气泡样式: 浅色主题柔和浅蓝底+清晰1px蓝边框+低饱和同色系「我」标签，紧凑与桌面宽度/圆角/内边距", async () => {
  const mod = await loadUserBubbleModule();
  const compact = mod.resolveUserBubbleStyle(lightTheme, true);
  const desktop = mod.resolveUserBubbleStyle(lightTheme, false);
  const label = mod.resolveUserBubbleLabelStyle(lightTheme);
  for (const style of [compact, desktop]) {
    assert.equal(style.backgroundColor, "#EFF6FF", "浅色用户气泡柔和浅蓝底");
    assert.equal(style.borderColor, "#BFDBFE", "浅色用户气泡清晰蓝边框");
    assert.equal(style.borderWidth, 1, "明确 1px 边框");
    assert.equal(style.alignSelf, "flex-end", "用户气泡右对齐");
    assert.equal(style.borderRadius, 14, "聊天气泡圆角 14");
    assert.equal(style.borderBottomRightRadius, 4, "右下小圆角 4 像聊天气泡");
    assert.equal(style.paddingHorizontal, 12, "左右内边距 12");
    assert.equal(style.paddingVertical, 10, "上下内边距 10");
  }
  assert.equal(compact.maxWidth, "88%", "手机端紧凑气泡收窄到 88%");
  assert.equal(desktop.maxWidth, "82%", "桌面端气泡收窄到 82%");
  assert.notEqual(compact.backgroundColor, lightTheme.colors.surface0, "浅色气泡底必须区别于页面 surface0，不再与正文糊成一片");
  assert.notEqual(compact.backgroundColor, lightTheme.colors.surface1, "浅色气泡底必须区别于旧 surface1 淡底");
  assert.notEqual(compact.borderColor, compact.backgroundColor, "边框必须可辨");
  assert.equal(label.fontSize, 11, "「我」标签 11px");
  assert.equal(label.fontWeight, "600", "「我」标签字重 600");
  assert.equal(label.color, "#456B9E", "浅色「我」标签取与边框同色系的低饱和蓝灰文字");
  assert.ok(contrastRatio(label.color, compact.backgroundColor) >= 4.5, "浅色「我」标签在气泡底上对比度须 ≥4.5");
});

test("R166 用户气泡样式: 深色主题沉稳深灰蓝底+清晰1px蓝灰边框+高对比「我」标签，紧凑/桌面宽度 88%/82%", async () => {
  const mod = await loadUserBubbleModule();
  const compact = mod.resolveUserBubbleStyle(darkTheme, true);
  const desktop = mod.resolveUserBubbleStyle(darkTheme, false);
  const label = mod.resolveUserBubbleLabelStyle(darkTheme);
  for (const style of [compact, desktop]) {
    assert.equal(style.backgroundColor, "#1E293B", "深色用户气泡沉稳深灰蓝底");
    assert.equal(style.borderColor, "#3B5A82", "深色用户气泡清晰蓝灰边框");
    assert.equal(style.borderWidth, 1, "明确 1px 边框");
    assert.equal(style.alignSelf, "flex-end");
    assert.equal(style.borderRadius, 14);
    assert.equal(style.borderBottomRightRadius, 4);
    assert.equal(style.paddingHorizontal, 12);
    assert.equal(style.paddingVertical, 10);
  }
  assert.equal(compact.maxWidth, "88%");
  assert.equal(desktop.maxWidth, "82%");
  assert.notEqual(compact.backgroundColor, darkTheme.colors.surface0, "深色气泡底必须区别于页面 surface0");
  assert.notEqual(compact.backgroundColor, darkTheme.colors.surface1, "深色气泡底必须区别于旧 surface1 淡底");
  assert.notEqual(compact.borderColor, compact.backgroundColor, "边框必须可辨");
  assert.equal(label.fontSize, 11);
  assert.equal(label.fontWeight, "600");
  assert.equal(label.color, "#93B6E8", "深色「我」标签取与边框同色系的高对比浅蓝灰文字");
  assert.ok(contrastRatio(label.color, compact.backgroundColor) >= 4.5, "深色「我」标签在气泡底上对比度须 ≥4.5");
  // 明暗两套配色均追随真实宿主 surface0 明度判定，不把深色误判为浅色。
  assert.notDeepEqual(mod.resolveUserBubbleStyle(lightTheme, true), compact);
});

test("R166 源接线: 用户文本块 qa-user-message 与 user_action 保留 qa-user-action 共用统一气泡 helper 和「我」标签；AI 回复保持全宽无框 Markdown", () => {
  const focus = readFileSync(join(repo, "client/qa/qa-focus.tsx"), "utf8");
  assert.ok(focus.includes("resolveUserBubbleStyle(theme, compact)"), "用户文本与 user_action 必须共用同一个纯样式 helper resolveUserBubbleStyle(theme, compact)");
  assert.ok(focus.includes("resolveUserBubbleLabelStyle(theme)"), "「我」标签必须使用统一的用户气泡标签样式");
  assert.ok(focus.includes('testID="qa-user-message"'), "用户文本气泡稳定 testID=qa-user-message");
  assert.ok(focus.includes('testID="qa-user-action"'), "user_action 保留 testID=qa-user-action");
  assert.equal((focus.match(/resolveUserBubbleStyle\(theme, compact\)/g) ?? []).length >= 2, true, "用户文本块与 user_action 两个分支都必须接入 helper");
  assert.ok(focus.includes(">我</Text>"), "用户气泡顶部必须展示低调小标签「我」");
  // AI 文本分支保持全宽无框干净 Markdown。
  assert.ok(focus.includes('style={{ width: "100%", minWidth: 0 }}'), "AI 回复块保持全宽无框");
  assert.ok(focus.includes("<Markdown>{block.text}</Markdown>"), "AI 原文仍由官方 Markdown 全量渲染");
});

async function commitTurn(
  h: QaHarness,
  turnId: string,
  userText: string,
  aiText: string,
  card?: Record<string, unknown>,
  markInput: Record<string, unknown> | null = {},
): Promise<any> {
  // R235：历史 mark_qa_topic 入栏/拆条/归并用例代表长任务运行中、回答可能被后续输出刷走的主聊会话，补充真实运行态快照。
  h.paseo.ensure("a1").waitingOn = 1;
  h.startTurn("a1", turnId);
  let staged: any;
  let markStaged: any;
  if (card) {
    staged = await h.requestChoices("a1", card);
    assert.equal(staged.ok, true, `stage choice ${turnId}: ${JSON.stringify(staged)}`);
  } else if (markInput !== null) {
    // R162：普通主聊真实问答必须显式 mark_qa_topic 才入栏；R167 下空提示 {} 也不能再按时间窗盲合并。
    markStaged = await h.requestMark("a1", markInput);
    assert.equal(markStaged.ok, true, `stage mark ${turnId}: ${JSON.stringify(markStaged)}`);
  }
  h.endTurn("a1");
  const prev = h.paseo.timelineEntries.get("a1") ?? [];
  const base = prev.reduce((m, e) => Math.max(m, e.seqEnd ?? e.seqStart), 0);
  let seq = base;
  const entries = [userEntry(turnId, ++seq, userText)];
  if (card && staged) entries.push(toolEntry(turnId, ++seq, card, { callId: `call-${turnId}` }));
  else if (!card && markInput !== null && markStaged) entries.push(markToolEntry(turnId, ++seq, markInput, { callId: `call-mark-${turnId}` }));
  entries.push(assistantEntry(turnId, ++seq, aiText));
  h.paseo.setTimeline("a1", [...prev, ...entries]);
  await h.turnAfter("a1", turnId);
  return staged;
}

async function commitWithExplicitMessageId(h: QaHarness, turnId: string, userText: string, aiText: string, messageId: string, markInput: Record<string, unknown> | null = null): Promise<void> {
  // R235：显式 mark_qa_topic 的历史归并正控运行在长任务主聊会话（waitingOn=1）；纯问答拦截矩阵见 r235-qa-mark-gate.test.ts。
  h.paseo.ensure("a1").waitingOn = 1;
  h.startTurn("a1", turnId);
  if (markInput !== null) {
    // R162×R174：纯卡片回执与专注页追问默认都不入栏；验证「已收录回合仍按确定性 messageId 归原话题」时
    // 必须由 AI 显式 mark_qa_topic（回执用空提示 {}，追问用 topicId=qa-1）才构成可准入回合。
    const marked = await h.requestMark("a1", markInput);
    assert.equal(marked.ok, true, JSON.stringify(marked));
  }
  h.endTurn("a1");
  const prev = h.paseo.timelineEntries.get("a1") ?? [];
  const base = prev.reduce((m, e) => Math.max(m, e.seqEnd ?? e.seqStart), 0);
  let seq = base;
  const entries = [userEntry(turnId, ++seq, userText, { messageId, clientMessageId: messageId })];
  if (markInput !== null) entries.push(markToolEntry(turnId, ++seq, markInput, { callId: `call-mark-${turnId}` }));
  entries.push(assistantEntry(turnId, ++seq, aiText));
  h.paseo.setTimeline("a1", [...prev, ...entries]);
  await h.turnAfter("a1", turnId);
}

const NOW = 2_700_000_000_000;

test("R167 主聊拆条: 3 分钟内先后讨论「CPU 内存」与「会话状态」，旧话题仍待确认也不得吞并新话题，生成 2 条独立条目、标题清晰、计数为 2", async () => {
  let now = NOW;
  const h = await createQaHarness({ now: () => now, continuationWindowMs: 15 * 60_000 });
  try {
    await commitTurn(h, "t-cpu", "CPU 内存显示为什么不更新？", "先核对 CPU 内存的统计口径。", validCardInput({
      title: "CPU 内存显示口径确认", shortTitle: "CPU 内存显示", mode: "single",
      items: [{ id: "rss", label: "按进程实际占用", defaultChecked: true }, { id: "shared", label: "按共享内存合计" }],
      actions: [{ id: "confirm", label: "确认口径", kind: "primary", submitsSelections: true }],
    }));
    let qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1"]);
    assert.equal(qa.topics["qa-1"]!.title, "CPU 内存显示");
    assert.equal(qa.review.pendingCount, 1);
    // 仅过去 3 分钟（远小于旧 15 分钟窗口）；旧话题 qa-1 仍待确认。
    now += 3 * 60_000;
    await commitTurn(h, "t-status", "会话状态反馈在哪里查看？", "在会话顶部状态条可以查看**会话状态反馈**。");
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1", "qa-2"], "主聊无显式锚点的新话题必须独立开条，即使旧话题仍 pending 且仅过 3 分钟");
    assert.equal(qa.nextSeq, 2);
    assert.equal(qa.topics["qa-1"]!.title, "CPU 内存显示", "旧条目标题保持 CPU 内存显示");
    assert.equal(qa.topics["qa-2"]!.title, "会话状态反馈在哪里查看？", "新条目标题从首条真实用户文本提炼，清晰独立");
    assert.equal(qa.topics["qa-1"]!.turnCount, 1, "旧条目不得被塞入无关的会话状态回合");
    assert.deepEqual(qa.topics["qa-1"]!.turnIds, ["t-cpu"]);
    assert.equal(qa.topics["qa-2"]!.turnCount, 1);
    assert.deepEqual(qa.topics["qa-2"]!.turnIds, ["t-status"]);
    assert.equal(qa.topics["qa-2"]!.awaiting, null, "新话题不继承旧话题待确认卡");
    assert.deepEqual(qa.topics["qa-1"]!.awaiting?.cardIds, ["c-1"], "旧话题待确认卡仍留在原条目");
    assert.equal(qa.review.pendingCount, 1, "旧话题橙待确认 1 条");
    assert.equal(qa.review.unreadCount, 1, "新话题蓝未读 1 条");
    assert.equal(qa.review.actionableCount, 2, "问答胶囊计数为 2");
    assert.equal(projectQaReview(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1", now)!.actionableCount, 2);
    const gotNew = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-2" });
    assert.equal(gotNew.ok, true);
    assert.equal(gotNew.rounds.length, 1);
    const newText = JSON.stringify(gotNew);
    assert.ok(newText.includes("会话状态反馈在哪里查看？") && newText.includes("会话状态反馈"), "新条目原文只含会话状态话题");
    assert.equal(newText.includes("CPU 内存"), false, "新条目绝不混入 CPU 内存旧原文");
  } finally { await h.dispose(); }
});

test("R162×R167 联调: mark_qa_topic 第三入栏条件遵守统一路由——3 分钟内两个主聊提问各自 mark 生成 2 条独立条目绝不粘成 1 条；显式 title 唯一匹配/topicId 精确归并零削弱", async () => {
  let now = NOW;
  const h = await createQaHarness({ now: () => now, continuationWindowMs: 15 * 60_000 });
  try {
    // 主聊提问 1：mark_qa_topic 显式短标题 → 新话题 qa-1。
    await commitTurn(h, "t-mark-cpu", "CPU 内存显示为什么不更新？", "请先核对 CPU 内存的统计口径。", undefined, { title: "CPU 内存显示" });
    let qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1"], "第一个主聊提问经 mark_qa_topic 入栏为 qa-1");
    assert.equal(qa.topics["qa-1"]!.title, "CPU 内存显示", "显式 mark title 作为新条目清晰短标题");
    assert.equal(qa.review.unreadCount, 1);
    assert.equal(qa.review.pendingCount, 0);
    // 仅过 3 分钟（远小于旧 15 分钟窗口），旧 qa-1 仍是唯一且未读的活跃主题。
    now += 3 * 60_000;
    // 主聊提问 2（完全无关的话题）：mark_qa_topic 空提示 {}，标题从首条真实用户文本派生 → 必须独立 qa-2。
    await commitTurn(h, "t-mark-status", "会话状态反馈在哪里查看？", "在会话顶部状态条可以查看**会话状态反馈**。", undefined, {});
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1", "qa-2"], "R162 mark_qa_topic 第三入栏条件同样禁止时间窗/唯一活跃主题盲合并：两个 mark 必须 2 条独立");
    assert.equal(qa.nextSeq, 2, "两条 mark 问答各自占号，绝不粘成 1 条");
    assert.equal(qa.topics["qa-1"]!.title, "CPU 内存显示", "第一条标题保持显式 mark title");
    assert.equal(qa.topics["qa-2"]!.title, "会话状态反馈在哪里查看？", "第二条空提示 mark 标题取首条真实用户文本，清晰独立");
    assert.deepEqual(qa.topics["qa-1"]!.turnIds, ["t-mark-cpu"], "qa-1 只含 CPU 内存回合");
    assert.deepEqual(qa.topics["qa-2"]!.turnIds, ["t-mark-status"], "qa-2 只含会话状态回合");
    assert.equal(qa.topics["qa-1"]!.turnCount, 1);
    assert.equal(qa.topics["qa-2"]!.turnCount, 1);
    assert.equal(qa.topics["qa-1"]!.unreadAssistant, true);
    assert.equal(qa.topics["qa-2"]!.unreadAssistant, true);
    assert.equal(qa.review.pendingCount, 0);
    assert.equal(qa.review.unreadCount, 2, "两条蓝未读各自计数");
    assert.equal(qa.review.actionableCount, 2, "问答胶囊计数为 2");
    assert.equal(projectQaReview(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1", now)!.actionableCount, 2);
    const gotCpu = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(gotCpu.ok, true);
    assert.equal(gotCpu.rounds.length, 1);
    assert.equal(JSON.stringify(gotCpu).includes("会话状态反馈"), false, "CPU 条目绝不混入会话状态问答原文");
    const gotStatus = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-2" });
    assert.equal(gotStatus.ok, true);
    assert.equal(gotStatus.rounds.length, 1);
    assert.equal(JSON.stringify(gotStatus).includes("CPU 内存"), false, "会话状态条目绝不混入 CPU 内存问答原文");

    // 显式 mark title 仅大小写/空白规范化差异但唯一匹配既有 qa-1 标题 → 仍精准归并 qa-1，不改标题不新建。
    now += 1000;
    await commitTurn(h, "t-mark-cpu-again", "CPU 内存显示追问问：为什么和任务管理器不一致？", "共享内存会重复计入，按进程实际占用为准。", undefined, { title: "  cpu   内存显示 " });
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1", "qa-2"], "mark title 唯一匹配只归并既有，不新建主题");
    assert.equal(qa.nextSeq, 2);
    assert.deepEqual(qa.topics["qa-1"]!.turnIds, ["t-mark-cpu", "t-mark-cpu-again"], "mark title 归一/大小写唯一匹配 qa-1 精准归并");
    assert.equal(qa.topics["qa-1"]!.turnCount, 2);
    assert.equal(qa.topics["qa-1"]!.title, "CPU 内存显示", "已有主题标题不被 mark title 大小写/空格变体改写");
    assert.equal(qa.topics["qa-2"]!.turnCount, 1, "qa-2 不受 qa-1 追问问影响");

    // 显式 mark topicId 精确绑定既有 qa-2 → 精准归并 qa-2，不改标题不新建。
    now += 1000;
    await commitTurn(h, "t-mark-status-again", "会话状态反馈追问：多久刷新一次？", "状态条实时刷新，最近一次回报保留在反馈入口。", undefined, { topicId: "qa-2" });
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1", "qa-2"], "mark topicId 精确绑定不新建也不误并");
    assert.equal(qa.nextSeq, 2);
    assert.deepEqual(qa.topics["qa-2"]!.turnIds, ["t-mark-status", "t-mark-status-again"], "显式 mark topicId=qa-2 精准归入 qa-2");
    assert.equal(qa.topics["qa-2"]!.turnCount, 2);
    assert.equal(qa.topics["qa-2"]!.title, "会话状态反馈在哪里查看？", "已有主题标题不被追问问改写");
    assert.equal(qa.topics["qa-1"]!.turnCount, 2, "qa-1 不被显式指向 qa-2 的回合污染");
    assert.equal(qa.review.unreadCount, 2, "两条主题各有新 AI 原文未读");
    assert.equal(qa.review.actionableCount, 2);
  } finally { await h.dispose(); }
});

test("R167 主聊拆条: 旧话题已处理刚结束（唯一且 3 分钟内）时主聊新消息仍独立开条，不再被 15 分钟时间窗吞并", async () => {
  let now = NOW;
  const h = await createQaHarness({ now: () => now, continuationWindowMs: 15 * 60_000 });
  try {
    await commitTurn(h, "t-cpu-old", "CPU 内存显示怎么校准？", "已给出校准步骤。");
    let qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1"]);
    const read = await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-1", expectedRevision: qa.topics["qa-1"]!.revision });
    assert.equal(read.ok, true, JSON.stringify(read));
    await sleep(5);
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.topics["qa-1"]!.settledAt, now, "旧话题已处理结束");
    assert.equal(qa.review.actionableCount, 0);
    // 3 分钟后：唯一旧话题刚结束且远在旧 15 分钟窗口内，旧实现会把它强行归并。
    now += 3 * 60_000;
    await commitTurn(h, "t-status-new", "会话状态反馈在哪里查看？", "在会话顶部状态条查看**会话状态反馈**。");
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1", "qa-2"], "已处理的唯一旧话题也不得被时间窗盲合并");
    assert.equal(qa.nextSeq, 2);
    assert.equal(qa.topics["qa-1"]!.title, "CPU 内存显示怎么校准？");
    assert.equal(qa.topics["qa-1"]!.turnCount, 1, "旧已处理条目保持原样不被重开");
    assert.equal(qa.topics["qa-1"]!.unreadAssistant, false);
    assert.notEqual(qa.topics["qa-1"]!.settledAt, null, "旧话题仍为已处理");
    assert.equal(qa.topics["qa-2"]!.title, "会话状态反馈在哪里查看？", "新话题按首条真实用户文本提炼标题");
    assert.equal(qa.topics["qa-2"]!.turnCount, 1);
    assert.equal(qa.topics["qa-2"]!.unreadAssistant, true);
    assert.equal(qa.review.pendingCount, 0);
    assert.equal(qa.review.unreadCount, 1, "仅新话题蓝未读 1 条");
    assert.equal(qa.review.actionableCount, 1);
  } finally { await h.dispose(); }
});

test("R167 确定性归并: 多条无关主题并存时专注页追问(1a)/卡片提交回执(1b)/AI 显式 topicId(2a)/shortTitle(2b) 仍 100% 精准归入原话题", async () => {
  let now = NOW;
  const h = await createQaHarness({ now: () => now, continuationWindowMs: 15 * 60_000 });
  try {
    const cardCpu = validCardInput({
      title: "CPU 内存显示口径确认", shortTitle: "CPU 内存显示", mode: "single", allowNote: true,
      items: [{ id: "status", label: "按会话状态口径显示", defaultChecked: true }, { id: "cache", label: "只统计活跃会话" }],
      actions: [{ id: "confirm", label: "确认口径", kind: "primary", submitsSelections: true }],
    });
    await commitTurn(h, "t-cpu", "CPU 内存显示为什么不更新？", "请确认 CPU 内存显示口径。", cardCpu);
    now += 3 * 60_000;
    await commitTurn(h, "t-status", "会话状态反馈在哪里查看？", "在会话顶部状态条查看**会话状态反馈**。");
    let qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1", "qa-2"], "先形成两条独立无关主题");
    assert.equal(qa.topics["qa-1"]!.title, "CPU 内存显示");
    assert.equal(qa.topics["qa-2"]!.title, "会话状态反馈在哪里查看？");
    const choicesBefore: any = h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY];
    assert.equal(choicesBefore.cards["c-1"].title, "CPU 内存显示口径确认");
    const rev1 = qa.topics["qa-1"]!.revision;

    // 路径 1b：真实 submit_choice 产生的卡片提交回执（messageId session-workbench:choices:a1:c-1）→ 精准归入 qa-1。
    now += 1000;
    const submit = await h.callControl({ agentId: "a1", action: "submit_choice", topicId: "qa-1", cardId: "c-1", actionId: "confirm", selectedIds: ["status"], note: "以后都按这个口径", expectedRevision: rev1 });
    assert.equal(submit.ok, true, JSON.stringify(submit));
    let receiptSend: any;
    for (let i = 0; i < 100 && !receiptSend; i += 1) {
      receiptSend = h.paseo.calls.send.find((s: any) => s.messageId === "session-workbench:choices:a1:c-1");
      if (!receiptSend) await sleep(10);
    }
    assert.ok(receiptSend, "submit_choice 必须发出确定性卡片回执");
    now += 1000;
    await commitWithExplicitMessageId(h, "t-cpu-receipt", receiptSend.text, "已记录：统一按**会话进程实际占用**口径。", "session-workbench:choices:a1:c-1", {});
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(qa.topics["qa-1"]!.turnIds, ["t-cpu", "t-cpu-receipt"], "卡片回执 100% 归入 c-1 所属 qa-1");
    assert.equal(qa.topics["qa-1"]!.turnCount, 2);
    assert.equal(qa.topics["qa-2"]!.turnCount, 1, "无关的 qa-2 不受卡片回执影响");
    assert.equal(qa.nextSeq, 2, "卡片回执绝不新建主题");
    const gotReceipt = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    // R184 r2 M2: explicit submit_choice advances the consumed round watermark atomically, so get_topic hides the
    // already-consumed round 1 and returns the newly admitted receipt round. Assert by stable turnId, not old index.
    const receiptRound = gotReceipt.rounds.find((r: any) => r.turnId === "t-cpu-receipt");
    assert.ok(receiptRound, "submitted receipt round remains visible after explicit consumption");
    assert.equal(gotReceipt.rounds.some((r: any) => r.turnId === "t-cpu"), false, "consumed original card round is hidden");
    const actionBlock = receiptRound.blocks.find((b: any) => b.kind === "user_action");
    assert.ok(actionBlock, "卡片回执渲染为 user_action 气泡");
    assert.equal(actionBlock.actionLabel, "确认口径");
    assert.deepEqual(actionBlock.selectedLabels, ["按会话状态口径显示"]);
    assert.equal(actionBlock.note, "以后都按这个口径");
    assert.equal(JSON.stringify(receiptRound).includes("<session-workbench-choices submitted>"), false, "机器围栏不进原文");

    // 路径 1a：R174 后纯执行追问不再自动准入；带确定性 messageId session-workbench:qa:follow:qa-1:... 且 AI 显式
    // mark_qa_topic(topicId=qa-1) 的专注页追问回合 → 100% 归入 qa-1。
    now += 1000;
    const follow = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: "CPU 内存追问：能再详细说明吗？", clientRequestId: "r167-deterministic-follow" });
    assert.equal(follow.ok, true, JSON.stringify(follow));
    assert.match(follow.messageId, /^session-workbench:qa:follow:qa-1:/);
    now += 1000;
    await commitWithExplicitMessageId(h, "t-cpu-follow", "CPU 内存追问：能再详细说明吗？", "可以，按会话进程明细逐项核对即可。", follow.messageId, { topicId: "qa-1" });
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(qa.topics["qa-1"]!.turnIds, ["t-cpu", "t-cpu-receipt", "t-cpu-follow"], "专注页追问 100% 追加 qa-1");
    assert.equal(qa.topics["qa-1"]!.turnCount, 3);
    assert.equal(qa.topics["qa-2"]!.turnCount, 1);
    assert.equal(qa.nextSeq, 2, "专注页追问绝不新建主题");

    // 路径 2a：AI 显式 topicId 精确绑定既有 qa-2（即使同时存在多条无关主题且 qa-1 为最近更新）。
    now += 1000;
    await commitTurn(h, "t-status-explicit", "再补充一下会话状态反馈的刷新频率。", "已补充会话状态反馈刷新说明。", validCardInput({
      title: "会话状态反馈补充确认", topicId: "qa-2", mode: "text", allowNote: true, noteRequired: false,
      actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
    }));
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(qa.topics["qa-2"]!.turnIds, ["t-status", "t-status-explicit"], "显式 topicId=qa-2 精确归入 qa-2");
    assert.equal(qa.topics["qa-2"]!.turnCount, 2);
    assert.equal(qa.topics["qa-2"]!.title, "会话状态反馈在哪里查看？", "已有主题标题不改写");
    assert.equal(qa.topics["qa-1"]!.turnCount, 3, "qa-1 不被显式指向 qa-2 的回合污染");
    assert.equal(qa.nextSeq, 2);
    assert.deepEqual(qa.topics["qa-2"]!.awaiting?.cardIds, ["c-2"]);

    // 路径 2b：AI 显式 shortTitle 仅大小写/规范化差异但唯一匹配既有 qa-1 标题 → 归入 qa-1，不改标题。
    now += 1000;
    await commitTurn(h, "t-cpu-short", "关于 CPU 内存再补充一点。", "已按 CPU 内存主题补充。", validCardInput({
      title: "CPU 内存显示补充确认", shortTitle: "  cpu 内存显示  ", mode: "single",
      items: [{ id: "ok", label: "知道了", defaultChecked: true }],
      actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
    }));
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1", "qa-2"], "显式 shortTitle 唯一匹配只归并既有，不新建");
    assert.equal(qa.nextSeq, 2);
    assert.deepEqual(qa.topics["qa-1"]!.turnIds, ["t-cpu", "t-cpu-receipt", "t-cpu-follow", "t-cpu-short"], "shortTitle 归一/大小写唯一匹配 qa-1");
    assert.equal(qa.topics["qa-1"]!.turnCount, 4);
    assert.equal(qa.topics["qa-1"]!.title, "CPU 内存显示", "已有主题标题不被 shortTitle 大小写/空格变体改写");
    assert.equal(qa.topics["qa-2"]!.turnCount, 2, "qa-2 不被误并");
    assert.deepEqual(qa.topics["qa-1"]!.awaiting?.cardIds, ["c-3"]);
    assert.deepEqual(qa.topics["qa-2"]!.awaiting?.cardIds, ["c-2"]);
    assert.equal(qa.review.pendingCount, 2);
    assert.equal(qa.review.actionableCount, 2);
  } finally { await h.dispose(); }
});

const R167_TOPIC_GUIDANCE = "仅当明确延续既有问答话题时才传该话题 topicId（或相同 shortTitle）；开启新讨论话题时传精炼的 shortTitle（如「顶部资源条样式」「会话状态规划」），不要把不同话题混进同一条。";

test("R167 提示词强化: request_user_choices 系统提示词与工具描述明确仅延续既有话题才传 topicId/相同 shortTitle，新话题传精炼 shortTitle 不混条", () => {
  const prompt = buildChoicePrompt([CHOICES_TOOL])!;
  assert.ok(prompt, "附着 request_user_choices 时必须注入系统提示词");
  assert.ok(prompt.includes(R167_TOPIC_GUIDANCE), `系统提示词必须含 R167 话题指引，实际：\n${prompt}`);
  assert.equal(prompt.includes("可选 topicId/shortTitle 归并"), false, "删除把 topicId/shortTitle 仅称可选归并的旧模糊指引");
  const tools = createChoiceTools(async () => { throw new Error("not used"); });
  const desc = String(tools.find(t => t.name === CHOICES_TOOL)?.description ?? "");
  assert.ok(desc.includes(R167_TOPIC_GUIDANCE), `request_user_choices 工具描述必须同步 R167 话题指引，实际：\n${desc}`);
  assert.ok(desc.includes("<session-workbench-choices submitted>"), "工具描述保留提交回执契约");
  assert.ok(desc.includes("不要额外传 defer 次动作"), "R156 本地 defer 指引不得回退");
});
