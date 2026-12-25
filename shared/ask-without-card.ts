import { z } from "zod";
import { CHOICES_METADATA_KEY, choicesDocSchema } from "./choices.ts";

/**
 * R125：提问未发卡守卫的纯判定核心（零 I/O、零定时器、零随机数、零时钟依赖）。
 *
 * 背景：R112 `waiting_without_card` 只在需求被标为 waiting 时兜底；主控边问边干、
 * 需求保持 in_progress 时，模型把“需要你/请你/方便时请……”写在聊天正文里而没有调用
 * `request_user_choices`，顶部「待确认」胶囊不会亮，用户容易漏看。
 *
 * 职责边界（确定性归程序，是否需要用户处理仍归 AI）：
 *  - 本文件只集中定义“最后一条助手消息是否在向用户提问/请求配合”的可扩充规则与纯判定；
 *  - 是否真的存在待用户处理事项由主控收到提醒后自行判断：需要就改用问答卡，无需处理则忽略；
 *  - 时间线读取、卡片 created/active 核验、持久去重与经既有守卫通道投递均在服务端适配层。
 *
 * 规则集中定义：ASK_WITHOUT_CARD_RULES（短语）+ QUESTION_PARAGRAPH_RULE_ID（问句段落）。
 * 扩充规则只需改这一处，纯函数与集成测试自动覆盖全部条目。
 */

/** 提醒消息 action：与 R112 的 goal-requirement-wake 区分，但复用同一条发送/排队通道。 */
export const ASK_WITHOUT_CARD_WAKE_ACTION = "ask-without-card-wake";
/** 提醒消息 messageId 命名空间：属于本插件守卫通知，不是 user / goal-continue / choices。 */
export const ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX = "session-workbench:ask-without-card-wake:";
/** 守卫持久去重状态在 agent.metadata 的独占顶层键（与目标/需求/卡片文档互不覆盖）。 */
export const ASK_WITHOUT_CARD_GUARD_STATE_KEY = "session-workbench-ask-guard";
/** 每会话保留最近已提醒键数（有界；滚动窗口外的旧回合即使重投也不会命中本窗口，属可接受边界）。 */
export const ASK_WITHOUT_CARD_MAX_REMEMBERED_KEYS = 64;
/** 问句段落规则 id：在规则表之外单独对段落结尾做问句判定，但同属本文件唯一规则源。 */
export const ASK_WITHOUT_CARD_QUESTION_RULE_ID = "question-paragraph";

export function isAskWithoutCardWakeMessageId(messageId: unknown): messageId is string {
  return typeof messageId === "string" && messageId.startsWith(ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX);
}

export interface AskWithoutCardRule {
  readonly id: string;
  readonly description: string;
  /** 非全局、非粘滞：同一输入永远同一结果，可安全复用。 */
  readonly pattern: RegExp;
}

/**
 * 向用户提问/请求配合的确定性短语规则（中文为主，附英文礼貌请求正控）。
 * 只列明确的“请求你/用户做点什么”的表达，不收裸“请”“需要”“你”等泛词，避免进度汇报误报；
 * 否定式（不需要你/无需你）由负向后行断言排除。
 */
export const ASK_WITHOUT_CARD_RULES: readonly AskWithoutCardRule[] = Object.freeze([
  Object.freeze({
    id: "need-you",
    description: "需要你/需要您/需要你的确认帮助：把用户作为行动或决定主体",
    pattern: /(?<![不无毋])需要(?:你|您)/u,
  }),
  Object.freeze({
    id: "please-you",
    description: "请你/请您/麻烦你/麻烦您/烦请/恳请/劳烦/有劳：直接向用户发出请求",
    pattern: /(?:请你|请您|麻烦你|麻烦您|烦请你|烦请您|恳请你|恳请您|劳烦你|劳烦您|有劳你|有劳您)/u,
  }),
  Object.freeze({
    id: "help-action",
    description: "帮忙/帮个忙/协助/配合 + 具体动作（如帮忙确认、协助核对）",
    pattern: /(?:帮忙|帮个忙|协助|配合)(?:确认|核实|核对|检查|查看|处理|操作|完成|验证|测试|切换|登录|修改|配置|决定|拍板|选择|提供|补充|回复|填写|上传|下载|重启|执行|跟进|联系|询问|问一下|看看|看一下)/u,
  }),
  Object.freeze({
    id: "polite-action",
    description: "请/烦请/恳请/麻烦/劳烦/有劳/拜托 + 可选你/您 + 具体动作（如请确认、请核实、请切换节点、请回复）",
    pattern: /(?:请|烦请|恳请|麻烦|劳烦|有劳|拜托)(?:您|你)?(?:先|再|及时|尽快|抽空|帮忙|协助)?(?:确认|核实|核对|检查|查看|查阅|回复|答复|告知|告诉|通知|提供|补充|选择|选定|决定|拍板|操作|处理|执行|切换|登录|修改|更新|配置|完成|验证|测试|同意|批准|授权|填写|输入|上传|下载|重启|重试|联系|询问|找|问一下|配合|协助|发我|发给我|帮我)/u,
  }),
  Object.freeze({
    id: "when-convenient",
    description: "方便时/有空时/抽空时（候）+ 请/再/帮/找/把/将等：非即时但明确请求用户配合",
    pattern: /(?:方便|有空|抽空)(?:的)?时(?:候)?(?:请|再|帮|找|告诉|告知|回复|处理|确认|发|看|把|将)/u,
  }),
  Object.freeze({
    id: "find-someone-ask",
    description: "请/麻烦/烦请/劳烦 + 找某人 + 问/询问/确认/核实/咨询/了解（如请找蒋澈问一下）",
    pattern: /(?:请|麻烦|烦请|劳烦|拜托)(?:您|你)?找[^。！？!?\n]{1,30}?(?:问|询问|确认|核实|咨询|了解)/u,
  }),
  Object.freeze({
    id: "you-decide",
    description: "由你决定/你来决定/你来定/你来选/你拍板/你决定吧：请用户拍板",
    pattern: /(?:由(?:你|您)(?:来)?决定|(?:你|您)来(?:决定|定|选|挑选|拍板|做主|定夺)|(?:你|您)决定(?:一下|吧|就好|就行|好了|后|哈|呢|[。！!～~…，,；;\s]|$))/u,
  }),
  Object.freeze({
    id: "waiting-on-you",
    description: "等你/等您/等待你的 + 确认/回复/决定/意见/批准等：把用户确认作为前置条件",
    pattern: /(?:等|等待|听|看|取决于)(?:你|您)(?:的)?(?:确认|回复|答复|决定|意见|指示|拍板|同意|批准|选择|安排|方便|是否)/u,
  }),
  Object.freeze({
    id: "request-modal",
    description: "能否/能不能/可否/可不可以/是否可以 + 帮我/确认/提供等：不带问号的请求式问句",
    pattern: /(?:能否|能不能|可否|可不可以|是否可以)(?:请)?(?:你|您)?(?:帮|协助|确认|核实|核对|检查|告知|告诉|回复|提供|补充|选择|决定|拍板|处理|完成|切换|登录|修改|更新|配置|发|看)/u,
  }),
  Object.freeze({
    id: "english-request",
    description: "Please/Kindly + confirm/check/provide 等英文礼貌请求；Need you to 明确请求",
    pattern: /\b(?:(?:please|kindly)\s+(?:help|confirm|verify|check|review|advise|provide|send|let me know|reply|choose|decide|switch|log\s*in|update|modify|complete|test)|need\s+you\s+to)\b/iu,
  }),
]);

export interface AskWithoutCardDetection {
  matched: boolean;
  /** 命中的规则 id（含 question-paragraph），去重保序。 */
  ruleIds: string[];
  /** 清洗代码块后按行/空行切出的非空段落（仅用于诊断/测试，不写盘不入日志）。 */
  paragraphs: string[];
}

/** 去掉 Markdown 围栏代码块/行内代码，避免示例里的问句或“请你/需要你”误报；保留段落换行边界。 */
function stripCode(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, "\n")
    .replace(/~~~[\s\S]*?~~~/g, "\n")
    .replace(/```[\s\S]*$/g, "\n")
    .replace(/`[^`\n]*`/g, " ");
}

/** 去掉段落末尾的 Markdown 强调/删除线/引用/括号等装饰，露出真正的句末字符。 */
function trimParagraphDecoration(paragraph: string): string {
  let value = paragraph.trim();
  for (;;) {
    const before = value;
    value = value.replace(/[\s*_~`]+$/u, "");
    while (value.length > 0 && "\"'”’）)】]】》」』〉".includes(value[value.length - 1]!)) {
      value = value.slice(0, -1).replace(/[\s*_~`]+$/u, "");
    }
    if (value === before) return value;
  }
}

/**
 * 问句结尾段落：清洗装饰后以 ?/？ 结尾（可带感叹号混排），
 * 或以常见疑问语气词/问法（吗/嘛/么/呢/如何/怎么样）收尾（允许省略问号）。
 * 只检查段落结尾，不在段中每个“为什么/怎么”上误报。
 */
function endsWithQuestion(paragraph: string): boolean {
  const trimmed = trimParagraphDecoration(paragraph);
  if (!trimmed) return false;
  if (/[?？][!！?？]*$/u.test(trimmed)) return true;
  return /(?:吗|嘛|么|呢|如何|怎么样)[。.!！～~…]*$/u.test(trimmed);
}

/**
 * 唯一判定入口：输入最后一条助手消息文本，输出是否在向用户提问/请求配合。
 * 非字符串/空文本/纯空白一律不命中；不修改入参、不读外部状态。
 */
export function detectAskWithoutCard(text: unknown): AskWithoutCardDetection {
  if (typeof text !== "string") return { matched: false, ruleIds: [], paragraphs: [] };
  const normalized = text.replace(/\r\n?/g, "\n");
  const plain = stripCode(normalized);
  const paragraphs = plain.split(/\n+/).map(part => part.trim()).filter(part => part.length > 0);
  const ruleIds: string[] = [];
  for (const rule of ASK_WITHOUT_CARD_RULES) {
    if (rule.pattern.test(plain)) ruleIds.push(rule.id);
  }
  if (paragraphs.some(endsWithQuestion)) ruleIds.push(ASK_WITHOUT_CARD_QUESTION_RULE_ID);
  return { matched: ruleIds.length > 0, ruleIds, paragraphs };
}

/** R125 提醒正文（唯一来源）：明确说明触发原因、改用问答卡、若确实无需用户处理就忽略。 */
export function buildAskWithoutCardReminder(): string {
  return "【提问未发卡提醒】你刚才的回复在向用户提问或请求配合，但本回合没有新建问答卡，当前也没有活跃的待确认卡片，用户可能看不到需要处理的事项。请把待用户处理的事项改用问答卡发出，若确实无需用户处理就忽略；需要发卡时请调用 request_user_choices。";
}

/** 去重键：优先回合 turnId，其次助手 messageId；两者都缺返回 null（不猜、不按文本内容去重）。 */
export function askWithoutCardDedupeKey(turnId: string | null | undefined, assistantMessageId?: string | null): string | null {
  const turn = typeof turnId === "string" ? turnId.trim() : "";
  if (turn.length > 0) return `turn:${turn}`;
  const message = typeof assistantMessageId === "string" ? assistantMessageId.trim() : "";
  if (message.length > 0) return `msg:${message}`;
  return null;
}

export type AskGuardSilentReason =
  | "disabled"
  | "not_top_level_interactive"
  | "turn_not_completed"
  | "turn_id_missing"
  | "self_triggered"
  | "assistant_message_missing"
  | "no_ask_signal"
  | "card_created_this_turn"
  | "active_card_exists"
  | "already_reminded";

export interface AskGuardFacts {
  /** 设置开关（默认 true）。 */
  enabled: boolean;
  /** 顶层交互式会话：非后台、非子会话（父会话/worker 等信号均非空则 false）。 */
  topLevelInteractive: boolean;
  /** 宿主回合终局 outcome.kind 原值；仅正常 completed 才检查。 */
  outcomeKind: string;
  turnId: string | null | undefined;
  /** 本回合最后一条 assistant_message.text；不存在为 null。 */
  lastAssistantText: string | null | undefined;
  assistantMessageId?: string | null;
  /** 本回合时间窗 [turnStart, turnEnd] 内是否新建过卡片（即使随后已提交/撤回/过期）。 */
  newCardCreatedThisTurn: boolean;
  /** 当前仍活跃（canonical awaiting）的卡片 id。 */
  activeCardIds: readonly string[];
  /** 已持久化的提醒去重键。 */
  remindedKeys: readonly string[];
  /** 本回合入站消息 id（用于识别守卫提醒自触发的回合，避免循环唤醒）。 */
  inboundMessageIds?: readonly (string | null | undefined)[];
}

export type AskGuardDecision =
  | {
    action: "remind";
    dedupeKey: string;
    matchedRuleIds: string[];
    text: string;
  }
  | {
    action: "silent";
    reason: AskGuardSilentReason;
    dedupeKey?: string;
    matchedRuleIds?: string[];
    text?: undefined;
  };

/**
 * 纯判定：只有「设置开 + 顶层交互 + completed + turnId 非空 + 非自触发 + 有最后助手消息 +
 * 命中规则 + 本回合未新建卡片 + 当前无活跃卡片 + 该回合/消息未提醒过」全部成立才提醒。
 */
export function judgeAskWithoutCard(facts: AskGuardFacts): AskGuardDecision {
  if (facts.enabled !== true) return { action: "silent", reason: "disabled" };
  if (facts.topLevelInteractive !== true) return { action: "silent", reason: "not_top_level_interactive" };
  if (facts.outcomeKind !== "completed") return { action: "silent", reason: "turn_not_completed" };
  const turnId = typeof facts.turnId === "string" ? facts.turnId.trim() : "";
  if (turnId.length === 0) return { action: "silent", reason: "turn_id_missing" };
  const inbound = Array.isArray(facts.inboundMessageIds) ? facts.inboundMessageIds : [];
  if (inbound.some(isAskWithoutCardWakeMessageId)) return { action: "silent", reason: "self_triggered" };
  if (typeof facts.lastAssistantText !== "string") return { action: "silent", reason: "assistant_message_missing" };
  const detection = detectAskWithoutCard(facts.lastAssistantText);
  if (!detection.matched) return { action: "silent", reason: "no_ask_signal" };
  if (facts.newCardCreatedThisTurn === true) return { action: "silent", reason: "card_created_this_turn", matchedRuleIds: detection.ruleIds };
  if ((facts.activeCardIds ?? []).length > 0) return { action: "silent", reason: "active_card_exists", matchedRuleIds: detection.ruleIds };
  const dedupeKey = askWithoutCardDedupeKey(turnId, facts.assistantMessageId);
  if (dedupeKey === null) return { action: "silent", reason: "turn_id_missing" };
  const reminded = new Set(facts.remindedKeys ?? []);
  if (reminded.has(dedupeKey)) return { action: "silent", reason: "already_reminded", dedupeKey, matchedRuleIds: detection.ruleIds };
  return { action: "remind", dedupeKey, matchedRuleIds: detection.ruleIds, text: buildAskWithoutCardReminder() };
}

/** 持久去重状态：只记“已发出提醒（或已决定占用该去重键）”的回合/消息键，有界滚动。 */
export const askGuardStateSchema = z.object({
  version: z.literal(1),
  reminded: z.array(z.object({
    key: z.string().min(1).max(400),
    at: z.number().int().nonnegative(),
  }).strict()).max(ASK_WITHOUT_CARD_MAX_REMEMBERED_KEYS),
}).strict();
export type AskGuardState = z.output<typeof askGuardStateSchema>;

/** 读取 agent.metadata 中本守卫独占键；缺失/损坏/归属异常 fail-safe 按空历史，写入时自愈为合法文档。 */
export function readAskGuardState(metadata: Readonly<Record<string, unknown>> | null | undefined): AskGuardState {
  const raw = metadata?.[ASK_WITHOUT_CARD_GUARD_STATE_KEY];
  if (raw === undefined || raw === null) return { version: 1, reminded: [] };
  const parsed = askGuardStateSchema.safeParse(raw);
  if (!parsed.success) return { version: 1, reminded: [] };
  return { version: 1, reminded: parsed.data.reminded.map(entry => ({ ...entry })) };
}

/** 追加已提醒键（同键幂等覆盖并移到末尾），只保留最近 N 条。 */
export function appendAskGuardReminder(state: AskGuardState, key: string, at: number): AskGuardState {
  const next = state.reminded.filter(entry => entry.key !== key);
  next.push({ key, at: Math.max(0, Math.trunc(at)) });
  while (next.length > ASK_WITHOUT_CARD_MAX_REMEMBERED_KEYS) next.shift();
  return { version: 1, reminded: next };
}

/**
 * 本回合新建卡片：从 agent.metadata 的 choices 文档按 createdAt ∈ [startInclusive, endInclusive] 判定。
 * 与 listActiveChoiceCardIds 同口径校验文档归属/未归档；仅用于“本回合是否发过卡”，不替代活跃卡状态机。
 */
export function listCardIdsCreatedBetween(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  expectedAgentId: string,
  startInclusive: number,
  endInclusive: number,
): string[] {
  if (!Number.isFinite(startInclusive) || !Number.isFinite(endInclusive) || endInclusive < startInclusive) return [];
  const raw = metadata?.[CHOICES_METADATA_KEY];
  if (raw === undefined || raw === null) return [];
  const parsed = choicesDocSchema.safeParse(raw);
  if (!parsed.success || parsed.data.archivedAt !== null || parsed.data.agentId !== expectedAgentId) return [];
  return Object.values(parsed.data.cards)
    .filter(card => card.createdAt >= startInclusive && card.createdAt <= endInclusive)
    .sort((a, b) => a.createdAt - b.createdAt || (a.cardId < b.cardId ? -1 : a.cardId > b.cardId ? 1 : 0))
    .map(card => card.cardId);
}
