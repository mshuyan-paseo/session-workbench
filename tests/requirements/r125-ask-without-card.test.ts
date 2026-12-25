import { describe, expect, it } from "vitest";
import {
  ASK_WITHOUT_CARD_GUARD_STATE_KEY,
  ASK_WITHOUT_CARD_RULES,
  ASK_WITHOUT_CARD_WAKE_ACTION,
  ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX,
  askWithoutCardDedupeKey,
  buildAskWithoutCardReminder,
  detectAskWithoutCard,
  isAskWithoutCardWakeMessageId,
  judgeAskWithoutCard,
  listCardIdsCreatedBetween,
  readAskGuardState,
  type AskGuardFacts,
} from "../../shared/ask-without-card";
import { CHOICES_METADATA_KEY } from "../../shared/choices";
import { isAskWithoutCardGuardEnabled, sessionWorkbenchSettings } from "../../shared/settings";

/**
 * R125 纯判定：顶层交互式会话回合结束时，最后一条助手消息向用户提问/请求配合，
 * 且本回合没有新建卡片、当前也无活跃卡片 → 经需求守卫通道提醒一次。
 * 旧基线（1d9ef3f）无 shared/ask-without-card.ts 与设置，整文件红。
 */

const BASE = 1_800_000_000_000;

function card(cardId: string, createdAt: number, ownerPatch: Record<string, unknown> = {}) {
  return {
    cardId,
    inputKey: `key-${cardId}`,
    title: "请确认",
    mode: "single",
    allowNote: false,
    groups: [],
    items: [{ id: "done", label: "我已完成，请继续", defaultChecked: true }],
    actions: [{ id: "confirm", label: "确认并继续", kind: "primary", submitsSelections: true }],
    createdAt,
    expiresAt: createdAt + 3_600_000,
    submission: null,
    resolved: null,
    ...ownerPatch,
  };
}

function choicesMetadata(cards: Record<string, unknown>, patch: Record<string, unknown> = {}) {
  return {
    [CHOICES_METADATA_KEY]: {
      version: 1,
      agentId: "main",
      nextSeq: Object.keys(cards).length + 1,
      archivedAt: null,
      updatedAt: BASE,
      cards,
      ...patch,
    },
  };
}

describe("R125 提问未发卡：集中式确定性规则", () => {
  it("规则集中定义在一处且可扩充：每条规则 id 唯一、带说明与正则", () => {
    expect(ASK_WITHOUT_CARD_RULES.length).toBeGreaterThanOrEqual(8);
    const ids = ASK_WITHOUT_CARD_RULES.map(rule => rule.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const rule of ASK_WITHOUT_CARD_RULES) {
      expect(typeof rule.id).toBe("string");
      expect(rule.id.length).toBeGreaterThan(0);
      expect(rule.description.length).toBeGreaterThan(0);
      expect(rule.pattern).toBeInstanceOf(RegExp);
      expect(rule.pattern.global).toBe(false);
      expect(["request", "question"]).toContain(rule.kind);
      expect(["clause", "sentence"]).toContain(rule.scope);
      expect(rule.positiveExample.length).toBeGreaterThan(0);
      expect(rule.negativeExample.length).toBeGreaterThan(0);
      expect(rule.positiveExample).not.toBe(rule.negativeExample);
    }
  });

  it.each([
    ["需要你", "需要你帮忙确认两件事：设备管理的显示名称，以及默认视图。"],
    ["请你", "请你把上面的配置再核对一遍。"],
    ["帮忙确认", "帮忙确认一下本地服务是否已经启动。"],
    ["请确认", "请确认这批改动现在是否可以合并。"],
    ["麻烦你", "麻烦你切换一下代理节点，切换完告诉我。"],
    ["方便时请", "方便时请把日志目录打包发我。"],
    ["请找…问", "请找蒋澈问一下设备的接线方式。"],
    ["方便时请找…问（原话）", "需要你帮忙确认的两件事：显示名称与接线方式，方便时请找蒋澈问一下。"],
    ["你来决定", "这两件事先做哪一个，由你来决定。"],
    ["你来决定（短句）", "你来决定。"],
    ["请求短语变体", "烦请您协助核对一下真机界面。"],
    ["等待确认变体", "本地部分我都处理完了，等你确认后我再继续上线。"],
  ])("命中「%s」", (_label, text) => {
    const result = detectAskWithoutCard(text);
    expect(result.matched).toBe(true);
    expect(result.ruleIds.length).toBeGreaterThan(0);
    expect(result.paragraphs.length).toBeGreaterThan(0);
  });

  it.each([
    ["问号结尾的句子（即使不是最后一段）", "我先同步进度：已完成 A 模块的改造。\n\n你先看这两项先处理哪一个？\n\n其余部分我继续推进。", "question-mark"],
    ["问号结尾的独立问句", "是否需要我继续跑全量门禁？", "question-mark"],
    ["普通问句结尾", "这几个用例的优先级怎么排？\n\n我先去准备环境。", "question-mark"],
    ["中文问句语气词收尾（无问号）", "我先按方案一准备，这样安排可以吗", "question-particle"],
    ["Markdown 强调包住问号", "方案 A 和方案 B 你更倾向哪一个**？**", "question-mark"],
  ])("命中问句：%s", (_label, text, expectedRule) => {
    const result = detectAskWithoutCard(text);
    expect(result.matched).toBe(true);
    expect(result.ruleIds).toContain(expectedRule);
  });

  it.each([
    ["纯进度汇报", "进度汇报：已完成 A 模块，测试全绿，正在继续 B 模块。"],
    ["修复结果汇报", "本轮已修复 3 个问题，未发现回归；下一步继续跑全量门禁。"],
    ["配置同步汇报", "已完成配置同步并更新三份文档，当前没有新增阻塞。"],
    ["已按决定执行的进度", "已按你决定的方案完成上线准备，正在等待构建产物。"],
    ["否定的需要你", "不需要你处理，我只是同步一下进度。"],
    ["否定的需要你操作", "无需你操作，程序会自动重试并汇报结果。"],
    ["代码块里的问句与请求词不算", "```ts\n// 需要你确认?\nconst hint = '请你决定?';\n```\n已完成代码检查，继续构建。"],
    ["行内代码里的问句不算", "已核对字段 `ready?` 的取值，并写回配置。"],
    ["普通英文说明", "Build finished successfully. All checks passed."],
    ["引号包住的转述问句（r2 改负例）", "同事问：“这一步要不要现在切换？”"],
  ])("纯进度汇报/说明不命中：%s", (_label, text) => {
    expect(detectAskWithoutCard(text).matched).toBe(false);
  });

  it("空值、纯空白与下划线/破折号装饰不误报", () => {
    for (const text of ["", "   \n\t ", "---", "___", "**"]) {
      expect(detectAskWithoutCard(text).matched).toBe(false);
    }
  });
});

function facts(patch: Partial<AskGuardFacts> = {}): AskGuardFacts {
  return {
    enabled: true,
    topLevelInteractive: true,
    outcomeKind: "completed",
    turnId: "turn-1",
    lastAssistantText: "需要你帮忙确认两件事，方便时请找蒋澈问一下。",
    assistantMessageId: "assistant-1",
    newCardCreatedThisTurn: false,
    activeCardIds: [],
    remindedKeys: [],
    inboundMessageIds: ["user-1"],
    ...patch,
  };
}

describe("R125 提问未发卡：纯判定与去重键", () => {
  it("全部条件满足 → remind，正文要求改用问答卡并允许确实无需处理时忽略", () => {
    const decision = judgeAskWithoutCard(facts());
    expect(decision.action).toBe("remind");
    if (decision.action !== "remind") throw new Error("expected remind");
    expect(decision.dedupeKey).toBe("turn:turn-1");
    expect(decision.matchedRuleIds.length).toBeGreaterThan(0);
    expect(decision.text).toContain("问答卡");
    expect(decision.text).toContain("request_user_choices");
    expect(decision.text).toContain("如果你刚才向用户提出了需要其处理、确认或线下配合的事项，请改用问答卡发出；若没有，忽略本提醒即可。");
    expect(buildAskWithoutCardReminder()).toBe(decision.text);
  });

  it.each([
    ["开关关闭", { enabled: false }, "disabled"],
    ["子会话或后台会话", { topLevelInteractive: false }, "not_top_level_interactive"],
    ["回合未正常完成（failed）", { outcomeKind: "failed" }, "turn_not_completed"],
    ["回合未正常完成（canceled）", { outcomeKind: "canceled" }, "turn_not_completed"],
    ["turnId 缺失", { turnId: null }, "turn_id_missing"],
    ["没有最后一条助手消息", { lastAssistantText: null }, "assistant_message_missing"],
    ["最后一条只是进度汇报", { lastAssistantText: "进度汇报：已完成 A，测试全绿，正在继续 B。" }, "no_ask_signal"],
    ["本回合新建过卡片", { newCardCreatedThisTurn: true }, "card_created_this_turn"],
    ["当前仍有活跃卡片", { activeCardIds: ["c-1"] }, "active_card_exists"],
    ["本回合是守卫提醒自触发", { inboundMessageIds: [`${ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX}main:abc:n1`] }, "self_triggered"],
    ["同一回合已提醒过", { remindedKeys: ["turn:turn-1"] }, "already_reminded"],
  ])("不触发：%s", (_label, patch, reason) => {
    const decision = judgeAskWithoutCard(facts(patch as Partial<AskGuardFacts>));
    expect(decision.action).toBe("silent");
    if (decision.action !== "silent") throw new Error("expected silent");
    expect(decision.reason).toBe(reason);
    expect(decision.text).toBeUndefined();
  });

  it("去重键只认回合 id（assistantMessageId 回退不可达已删除）；空/空白返回 null", () => {
    expect(askWithoutCardDedupeKey("turn-a")).toBe("turn:turn-a");
    expect(askWithoutCardDedupeKey("  turn-b  ")).toBe("turn:turn-b");
    expect(askWithoutCardDedupeKey(null)).toBeNull();
    expect(askWithoutCardDedupeKey(undefined)).toBeNull();
    expect(askWithoutCardDedupeKey("")).toBeNull();
    expect(askWithoutCardDedupeKey("   ")).toBeNull();
  });

  it("身份判定：只认本守卫专用前缀，不误认 R112/目标续跑/卡片/其他消息", () => {
    expect(ASK_WITHOUT_CARD_WAKE_ACTION).not.toBe("goal-requirement-wake");
    expect(isAskWithoutCardWakeMessageId(`${ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX}main:abc:n1`)).toBe(true);
    expect(isAskWithoutCardWakeMessageId("session-workbench:goal-requirement-wake:main:fp:n1")).toBe(false);
    expect(isAskWithoutCardWakeMessageId("session-workbench:goal-continue:main:r1:n1")).toBe(false);
    expect(isAskWithoutCardWakeMessageId("session-workbench:choices:main:c-1")).toBe(false);
    expect(isAskWithoutCardWakeMessageId("user-message")).toBe(false);
    expect(isAskWithoutCardWakeMessageId(null)).toBe(false);
    expect(isAskWithoutCardWakeMessageId(undefined)).toBe(false);
  });
});

describe("R125 提问未发卡：卡片时间窗与状态读取（纯函数）", () => {
  it("本回合新建卡片：createdAt 闭区间 [start,end]，仅认归属本会话且未归档的 choices 文档", () => {
    const start = BASE + 1_000;
    const end = BASE + 2_000;
    const metadata = choicesMetadata({
      "c-before": card("c-before", start - 1),
      "c-start": card("c-start", start),
      "c-mid": card("c-mid", start + 500),
      "c-end": card("c-end", end),
      "c-after": card("c-after", end + 1),
    });
    expect(listCardIdsCreatedBetween(metadata, "main", start, end)).toEqual(["c-start", "c-mid", "c-end"]);
    expect(listCardIdsCreatedBetween(metadata, "other-owner", start, end)).toEqual([]);
    expect(listCardIdsCreatedBetween(choicesMetadata({ "c-mid": card("c-mid", start + 1) }, { archivedAt: BASE }), "main", start, end)).toEqual([]);
    expect(listCardIdsCreatedBetween({ [CHOICES_METADATA_KEY]: { bad: true } }, "main", start, end)).toEqual([]);
    expect(listCardIdsCreatedBetween(null, "main", start, end)).toEqual([]);
    expect(listCardIdsCreatedBetween(metadata, "main", end, start)).toEqual([]);
  });

  it("守卫状态损坏/缺失按空历史读取，合法状态保留已提醒键", () => {
    expect(readAskGuardState(undefined)).toEqual({ version: 1, reminded: [] });
    expect(readAskGuardState({ bad: true })).toEqual({ version: 1, reminded: [] });
    const good = { version: 1 as const, reminded: [{ key: "turn:t1", at: BASE }] };
    expect(readAskGuardState({ [ASK_WITHOUT_CARD_GUARD_STATE_KEY]: good })).toEqual(good);
  });

  it("设置开关默认开启、可关闭；缺失/损坏状态按默认开启处理", () => {
    expect(sessionWorkbenchSettings.id).toBe("session-workbench");
    expect(sessionWorkbenchSettings.scope).toBe("host");
    expect(sessionWorkbenchSettings.schema.parse({})).toEqual({ askWithoutCardGuard: true });
    expect(sessionWorkbenchSettings.schema.parse({ askWithoutCardGuard: false })).toEqual({ askWithoutCardGuard: false });
    expect(isAskWithoutCardGuardEnabled({ status: "ready", revision: "r1", values: { askWithoutCardGuard: true } })).toBe(true);
    expect(isAskWithoutCardGuardEnabled({ status: "ready", revision: "r1", values: { askWithoutCardGuard: false } })).toBe(false);
    expect(isAskWithoutCardGuardEnabled(null)).toBe(true);
    expect(isAskWithoutCardGuardEnabled(undefined)).toBe(true);
    expect(isAskWithoutCardGuardEnabled({ status: "invalid", revision: "r1", error: "broken" })).toBe(true);
  });
});
