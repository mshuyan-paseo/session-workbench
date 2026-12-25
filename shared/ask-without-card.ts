import { z } from "zod";
import { CHOICES_METADATA_KEY, choicesDocSchema } from "./choices.ts";

/**
 * R125 r2：提问未发卡守卫的纯判定核心（零 I/O、零定时器、零随机数、零时钟依赖）。
 *
 * 设计（主控 r2 定稿）：程序做高精度粗筛 + 主控（AI）做最终判断。
 *  - 精度优先，宁可漏报（漏报仍有提示词硬规则兜底），不要误报（误报给用户多一轮噪音）；
 *  - 只判定主控当前、直接面向用户的话：先剥离代码块/缩进块/引用块/成对引号内容/转述句；
 *  - 按句子/子句判定，不整篇子串匹配；排除过去完成时、否定范围、“只是需要你了解/供参考”告知句；
 *  - 提醒是自检：“如果你刚才向用户提出了…请改用问答卡发出；若没有，忽略本提醒即可。”模糊情况由 AI 判断。
 *
 * 规则唯一集中表：ASK_WITHOUT_CARD_RULES（每条带正例/负例注释与示例字段，便于扩充）。
 * 服务端适配层（server/ask-without-card-guard.ts）只负责读取宿主事实与短超时/并发控制；
 * GoalEngine 单一协调本回合所有提醒（普通目标续跑 / R112 / 独立 ask 自检）与 pending 重试投递。
 */

/** 提醒消息 action：与 R112 goal-requirement-wake / 目标续跑严格区分。 */
export const ASK_WITHOUT_CARD_WAKE_ACTION = "ask-without-card-wake";
/** 独立 ask 提醒 messageId 命名空间。合并进其他载体时沿用载体 messageId，但正文仍带自检标识。 */
export const ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX = "session-workbench:ask-without-card-wake:";
/** 守卫持久状态在 agent.metadata 的独占顶层键（与目标/需求/卡片文档互不覆盖）。 */
export const ASK_WITHOUT_CARD_GUARD_STATE_KEY = "session-workbench-ask-guard";
/** 已送达/已放弃键各自保留最近 N 条（有界滚动窗口；pending 不占该预算且同轮只允许一个）。 */
export const ASK_WITHOUT_CARD_MAX_REMEMBERED_KEYS = 64;
/** 独立 ask 提醒可重试上限 / 确认窗口（与 R112 专用提醒同节奏；重试复用同一 messageId）。 */
export const ASK_WITHOUT_CARD_MAX_DELIVERY_ATTEMPTS = 6;
export const ASK_WITHOUT_CARD_DELIVERY_WINDOW_MS = 10 * 60_000;
/** 兼容旧测试/诊断：问句段落规则 id（现在是规则表中 kind=question 的条目之一）。 */
export const ASK_WITHOUT_CARD_QUESTION_RULE_ID = "question-mark";

/** 自检提醒正文（唯一来源）：标题是自触发身份标识；核心句逐字对齐主控定稿。 */
export const ASK_WITHOUT_CARD_REMINDER_TITLE = "【提问未发卡 · 自检】";
export const ASK_WITHOUT_CARD_SELF_CHECK_SENTENCE = "如果你刚才向用户提出了需要其处理、确认或线下配合的事项，请改用问答卡发出；若没有，忽略本提醒即可。";
export const ASK_WITHOUT_CARD_REMINDER_TEXT = `${ASK_WITHOUT_CARD_REMINDER_TITLE}${ASK_WITHOUT_CARD_SELF_CHECK_SENTENCE}需要发卡时请调用 request_user_choices。`;

export function isAskWithoutCardWakeMessageId(messageId: unknown): messageId is string {
  return typeof messageId === "string" && messageId.startsWith(ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX);
}

/**
 * 合并正文身份识别：ask 自检段可能被并入普通目标续跑（messageId 是 goal-continue）或 R112 专用提醒。
 * 入站 user_message 只要携带自检标题/核心句，就说明该回合是由我们的自检提醒触发的，必须静默防循环。
 */
export function isAskWithoutCardWakeText(text: unknown): text is string {
  return typeof text === "string" && (text.includes(ASK_WITHOUT_CARD_REMINDER_TITLE) || text.includes(ASK_WITHOUT_CARD_SELF_CHECK_SENTENCE));
}

export type AskRuleKind = "request" | "question";
export type AskRuleScope = "clause" | "sentence";

export interface AskWithoutCardRule {
  readonly id: string;
  /** 中文说明。 */
  readonly description: string;
  /** request=向用户提出请求/提供选择，套用过去/否定/告知排除；question=直接问句，套用自问自答/过去已确认排除。 */
  readonly kind: AskRuleKind;
  /** clause=按子句匹配；sentence=仅按整句尾判定（问号/语气词）。 */
  readonly scope: AskRuleScope;
  readonly pattern: RegExp;
  /** 正例/负例注释与可执行示例（测试校验非空，语料矩阵逐句验证）。 */
  readonly positiveExample: string;
  readonly negativeExample: string;
}

/**
 * 规则总表（唯一权威，扩充只改这里）。所有 pattern 非全局/非粘滞。
 * 说明：request 规则会在命中位置检查“过去完成时前缀 / 否定范围 / 否定后置 / 告知句”上下文；
 * question 规则先经引号/转述剥离，并排除自问自答与过去已确认的反问。
 */
export const ASK_WITHOUT_CARD_RULES: readonly AskWithoutCardRule[] = Object.freeze([
  Object.freeze({
    id: "need-you",
    description: "需要你/需要您 + 行动（排除“需要你了解/知悉/参考”告知句与否定式）",
    kind: "request" as const,
    scope: "clause" as const,
    // 正例：需要你帮忙确认两件事。 负例：目前没有需要你处理的事项 / 不需要你处理 / 只是需要你了解。
    pattern: /(?<![不无非未毋])需要(?:你|您)(?!了解|知悉|知晓|参考|放心|知会|知道)/u,
    positiveExample: "需要你帮忙确认两件事。",
    negativeExample: "目前没有需要你处理的事项。",
  }),
  Object.freeze({
    id: "please-you",
    description: "请你/请您/烦请你/恳请你等直接请求（不含“麻烦/辛苦+你”客套，后者必须带动作；告知句另排除）",
    kind: "request" as const,
    scope: "clause" as const,
    // 正例：请你把配置再核对一遍。 负例：请你知悉，今晚维护 / 麻烦你了，东西已收到。
    pattern: /(?<![申邀聘提请])(?:请你|请您|烦请你|烦请您|恳请你|恳请您|有劳你|有劳您)/u,
    positiveExample: "请你把配置再核对一遍。",
    negativeExample: "请你知悉，今晚 23 点会进行例行维护。",
  }),
  Object.freeze({
    id: "help-me",
    description: "帮我/帮我们/帮忙/协助/配合 + 具体动作（看看/确认/发一下/核对/处理…）",
    kind: "request" as const,
    scope: "clause" as const,
    // 正例：帮我看看日志里有没有报错 / 帮忙确认本地服务是否已启动。 负例：已按你的要求完成，无需再确认。
    pattern: /(?:帮我|帮我们|帮忙|帮个忙|协助|配合)(?:先|再|抽空|直接|一起|尽快|及时|好好)?(?:看看|看一下|看下|看一看|确认|核实|核对|检查|查看|查一下|查下|查一查|处理|操作|完成|验证|测试|切换|登录|修改|配置|决定|拍板|选择|提供|补充|回复|填写|上传|下载|重启|执行|跟进|联系|询问|问一下|问问|找一下|找|跑一趟|跑个腿|走一趟|打包|同步|整理|发(?:一下|下|给|到|我|送)?)/u,
    positiveExample: "帮我看看日志里有没有报错。",
    negativeExample: "已按你的要求完成，无需再确认。",
  }),
  Object.freeze({
    id: "polite-action",
    description: "请/烦请/麻烦/辛苦/拜托 + 可选你/您/了 + 可选修饰 + 动作（请确认、麻烦你切换、辛苦你跑一趟…）",
    kind: "request" as const,
    scope: "clause" as const,
    // 正例：麻烦你切换一下代理节点 / 辛苦你帮忙核对真机按钮。 负例：麻烦你了，东西已收到 / 辛苦你了，先休息吧。
    pattern: /(?<![申邀聘提请])(?:烦请|恳请|麻烦|劳烦|有劳|拜托|辛苦|请)(?:您|你)?(?:了)?(?:先|再|及时|尽快|抽空|直接|帮忙|协助|帮我|帮我们|把|将|逐项|逐条|一并|顺便|现在|马上)*?(?:确认|核实|核对|检查|查看|查阅|看一下|看看|看下|回复|答复|告知|告诉|通知|提供|补充|选择|选定|决定|拍板|操作|处理|执行|切换|登录|修改|更新|配置|完成|验证|测试|同意|批准|授权|填写|输入|上传|下载|重启|重试|联系|询问|找|问一下|配合|协助|发我|发给我|发一下|发下|帮我|打包|同步|整理|跑一趟|跑个腿|走一趟|把|将)/u,
    positiveExample: "麻烦你切换一下代理节点。",
    negativeExample: "辛苦你了，先休息吧。",
  }),
  Object.freeze({
    id: "when-convenient",
    description: "方便时/有空时/抽空时（候）+ 请/再/帮/找/把/将等（非即时但明确请求配合）",
    kind: "request" as const,
    scope: "clause" as const,
    // 正例：方便时请找蒋澈问一下。 负例：方便的时候我已经处理好了。
    pattern: /(?:方便|有空|抽空)(?:的)?时(?:候)?(?:请|再|帮|找|告诉|告知|回复|处理|确认|发|看|把|将)/u,
    positiveExample: "方便时请把日志目录打包发我。",
    negativeExample: "方便的时候我已经处理好了。",
  }),
  Object.freeze({
    id: "find-someone-ask",
    description: "请/麻烦/烦请等 + 找某人 + 问/询问/确认/核实/咨询/了解（如请找蒋澈问一下）",
    kind: "request" as const,
    scope: "clause" as const,
    // 正例：请找蒋澈问一下设备的接线方式。 负例：同事问：“这一步要不要现在切换？”（引号+转述先剥离）。
    pattern: /(?<![申邀聘提请])(?:请|麻烦|烦请|劳烦|拜托)(?:您|你)?找[^。！？!?，,；;\n]{1,30}?(?:问|询问|确认|核实|咨询|了解)/u,
    positiveExample: "请找蒋澈问一下设备的接线方式。",
    negativeExample: "同事问：“这一步要不要现在切换？”",
  }),
  Object.freeze({
    id: "you-decide",
    description: "由你决定/由你拍板/你来决定/你来定/你来选/你拍板/你决定吧（不误伤“已按你决定的方案”）",
    kind: "request" as const,
    scope: "clause" as const,
    // 正例：由你拍板 / 你来定就好。 负例：已按你决定的方案完成上线准备。
    pattern: /(?:由(?:你|您)(?:来)?(?:决定|拍板|定|选|做主|定夺)|(?:你|您)来(?:决定|定|选|挑选|拍板|做主|定夺)|(?:你|您)拍板(?:决定)?|(?:你|您)决定(?:一下|吧|就好|就行|好了|后|哈|呢|[。！!～~…，,；;\s]|$))/u,
    positiveExample: "今晚先发哪一版，你来定。",
    negativeExample: "已按你决定的方案完成上线准备。",
  }),
  Object.freeze({
    id: "waiting-on-you",
    description: "等你/等您/等待你的 + 确认/回复/决定/意见/批准等（把用户确认作为前置）",
    kind: "request" as const,
    scope: "clause" as const,
    // 正例：本地都处理完了，等你确认后再继续上线。 负例：已收到你的回复，继续执行。
    pattern: /(?:等|等待|听|看|取决于)(?:你|您)(?:的)?(?:确认|回复|答复|决定|意见|指示|拍板|同意|批准|选择|安排|方便|是否)/u,
    positiveExample: "本地部分我都处理完了，等你确认后我再继续上线。",
    negativeExample: "已收到你的回复，继续执行。",
  }),
  Object.freeze({
    id: "request-modal",
    description: "能否/能不能/可否/可不可以/是否可以 + 可选请/你 + 动作（不带问号的请求式问句）",
    kind: "request" as const,
    scope: "clause" as const,
    // 正例：能否请你发一下最新版安装包。 负例：已验证该方案可用。
    pattern: /(?:能否|能不能|可否|可不可以|是否可以|能不能麻烦|可不可以麻烦)(?:请)?(?:你|您)?(?:帮|协助|确认|核实|核对|检查|告知|告诉|回复|提供|补充|选择|决定|拍板|处理|完成|切换|登录|修改|更新|配置|发|看|打包|同步|重置)/u,
    positiveExample: "能否请你发一下最新版安装包？",
    negativeExample: "已验证该方案可用。",
  }),
  Object.freeze({
    id: "offer-to-do",
    description: "要不要我（直接/现在/顺便…）+ 动作、需要我（直接/顺便…）+ 帮你…（含省略号、无问号）",
    kind: "request" as const,
    scope: "clause" as const,
    // 正例：要不要我直接帮你重启服务…… / 需要我顺便帮你改配置吗。 负例：不需要我直接处理，我已安排。
    pattern: /(?:(?:要不要|需不需要|用不用)我[^，,。！？!?；;\n]{0,16}?(?:帮|替|给|把|直接|先|顺便|现在|马上|立刻|改|删|发|重启|切换|执行|跑|装|清理|处理|发布|覆盖|继续|试)|需要我[^，,。！？!?；;\n]{0,16}?(?:帮|替|给|把|直接|先|顺便|现在|马上|立刻|清理|处理|发布|重启|切换|执行|改|删|发))/u,
    positiveExample: "要不要我直接帮你重启服务……",
    negativeExample: "不需要我直接处理，我已经安排好了。",
  }),
  Object.freeze({
    id: "english-request",
    description: "Please/Kindly + confirm/check/provide/send 等英文礼貌请求；Need you to 明确请求",
    kind: "request" as const,
    scope: "clause" as const,
    // 正例：Please send me the latest log file. 负例：Please refer to the attached report.
    pattern: /\b(?:(?:please|kindly)\s+(?:help|confirm|verify|check|review|advise|provide|send|let me know|reply|choose|decide|switch|log\s*in|update|modify|complete|test)|need\s+you\s+to)\b/iu,
    positiveExample: "Please send me the latest log file.",
    negativeExample: "Please refer to the attached report.",
  }),
  Object.freeze({
    id: "you-think-question",
    description: "你看/您看/你觉得… + 行不行/行吗/怎么样/如何/是否可行/可以吗等（直接征询用户意见）",
    kind: "question" as const,
    scope: "clause" as const,
    // 正例：你看这样行吗 / 你看这样处理行不行 / 你觉得按方案二执行怎么样。 负例：产品文档已更新。
    pattern: /(?:你看|您看|你觉得|您觉得)[^，,。！？!?；;\n]{0,14}?(?:行不行|行吗|行么|可以吗|可以么|好不好|好么|怎么样|如何|是否(?:可行|可以|合适|妥当|没问题)?|能行吗|可行吗|合适吗|妥当吗)/u,
    positiveExample: "你看这样处理行不行？",
    negativeExample: "产品文档已更新。",
  }),
  Object.freeze({
    id: "feasibility-question",
    description: "是否可行/是否合适/是否妥当/是否同意/是否批准（独立征询判断；排除“正在验证是否可行”类自述进度）",
    kind: "question" as const,
    scope: "clause" as const,
    // 正例：改到明天下午发布是否可行。 负例：目前正在验证方案是否可行 / 我会先确认一下是否可行。
    pattern: /(?:是否可行|是否合适|是否妥当|是否同意|是否批准)/u,
    positiveExample: "改到明天下午发布是否可行",
    negativeExample: "目前正在验证方案是否可行。",
  }),
  Object.freeze({
    id: "question-mark",
    description: "直接问句以 ?/？ 结尾（可带感叹号混排）；排除过去已确认反问与自问自答的“为什么/怎么…”",
    kind: "question" as const,
    scope: "sentence" as const,
    // 正例：这两个方案你更倾向哪一个？ 负例：为什么测试会失败？我已经定位并修复。
    pattern: /[?？][!！?？]*$/u,
    positiveExample: "这两个方案你更倾向哪一个？",
    negativeExample: "为什么测试会失败？我已经定位并修复。",
  }),
  Object.freeze({
    id: "question-particle",
    description: "直接问句以吗/嘛/么/呢/如何/怎么样等疑问语气收尾（可省略问号）；排除过去已确认反问",
    kind: "question" as const,
    scope: "sentence" as const,
    // 正例：我先按方案一准备，这样安排可以吗。 负例：本地部分已经全部完成。
    pattern: /(?:吗|嘛|么|呢|如何|怎么样)[。.!！～~…]*$/u,
    positiveExample: "我先按方案一准备，这样安排可以吗",
    negativeExample: "本地部分已经全部完成。",
  }),
]);

const GLOBAL_REQUEST_RULES: ReadonlyArray<{ rule: AskWithoutCardRule; pattern: RegExp }> = ASK_WITHOUT_CARD_RULES
  .filter(rule => rule.kind === "request")
  .map(rule => ({ rule, pattern: new RegExp(rule.pattern.source, rule.pattern.flags.includes("g") ? rule.pattern.flags : `${rule.pattern.flags}g`) }));

// ---------------------------------------------------------------------------
// 预处理：剥离代码块/缩进块/引用块/行内代码/成对引号内容，再按句子/子句判定
// ---------------------------------------------------------------------------

const QUOTE_PLACEHOLDER = "⟦引述⟧";
const PAIRED_QUOTE_PATTERNS: readonly RegExp[] = [
  /“[\s\S]*?”/g,
  /‘[\s\S]*?’/g,
  /「[\s\S]*?」/g,
  /『[\s\S]*?』/g,
  /"[^"\n]*"/g,
  /(?<![A-Za-z])'[^'\n]*'(?![A-Za-z])/g,
];

/** 逐行剥离围栏代码块（```/~~~，含未闭合保守吞尾）、四空格/Tab 缩进代码行、Markdown 引用块 `>`。 */
function stripBlocks(text: string): string {
  const out: string[] = [];
  let fence: { char: string; len: number } | null = null;
  for (const line of text.split("\n")) {
    if (fence) {
      const close = new RegExp(`^[ \\t]*${fence.char}{${fence.len},}[ \\t]*$`);
      if (close.test(line)) fence = null;
      continue;
    }
    if (/^(?: {4,}|\t)/.test(line)) continue; // 四空格/Tab 缩进块（日志、代码、粘贴原文）整体忽略
    if (/^ {0,3}>/.test(line)) continue; // Markdown 引用块整行忽略（含 > > 嵌套）
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (open) {
      const run = open[1]!;
      if (!(run[0] === "`" && line.slice(open[0].length).includes("`"))) {
        fence = { char: run[0]!, len: run.length };
        continue;
      }
    }
    out.push(line);
  }
  return out.join("\n");
}

/** 剥离成对中英文引号里的内容（引用日志/客户邮件/转述都不算主控自己的当前请求）。 */
function stripPairedQuotes(text: string): string {
  let value = text;
  for (let pass = 0; pass < 4; pass += 1) {
    let changed = false;
    for (const pattern of PAIRED_QUOTE_PATTERNS) {
      const next = value.replace(pattern, QUOTE_PLACEHOLDER);
      if (next !== value) { value = next; changed = true; }
    }
    if (!changed) break;
  }
  return value;
}

/** 转述/引用引入句：整句都不算主控“当前、直接对用户”的请求。 */
const REPORTED_SPEECH_CUE = /(?:你(?:刚才|刚刚|之前)?(?:说|问)|用户(?:刚才|之前|刚刚)?(?:说|问)|同事(?:刚才)?(?:说|问)|客户(?:邮件|消息)?(?:回复|说|反馈)|对方(?:回复|说)|子会话(?:之前|刚才)?(?:回报|回复|说)|子任务(?:之前)?(?:回报|回复)|(?:原文|日志|记录|引用|转述|引述)(?:里|中|原文)?\s*[：:]|日志原文|邮件里(?:说|写)|消息里(?:说|写)|他说|她说)/u;

const SENTENCE_SPLIT = /(?<=[。！？!?；;\n])/u;
const CLAUSE_SPLIT = /[，,：:；;。！？!?、]/u;

// ---------------------------------------------------------------------------
// r3 子句语用过滤：空事项、历史/自动完成定语、客观载体/第三人称、第一人称自述、句间闭环
// 规则只负责“像请求/问句”；下面这层负责把日常汇报里同形但语用非请求的句式剥掉。
// ---------------------------------------------------------------------------

/** 客观载体 + 冒号引述：冒号后的内容是界面/日志/接口等在“说”，不是主控当前直接请求。 */
const OBJECTIVE_CARRIER_COLON = /(?:用户|你刚才|对方团队|对方|客户|同事|评审|审查|子会话|系统|旧版|新版|弹窗|对话框|提示框|界面|页面|按钮|文案|提示语|提示文本|提示|日志|报错|错误信息|错误|输出|终端|命令行|接口|响应|返回|文档|说明|注释|示例|例子|模板|测试用例|测试|用例|截图|邮件|回信|工单)[^。！？!\n：:]{0,12}[：:]/u;

/** 无引号第三人称转述：句首第三方/载体 + 回信/留言/反馈/提示/显示/返回等报告动词。 */
const THIRD_PARTY_REPORT_CUE = /^(?:(?:刚才|刚刚|今天|昨天|上午|下午|另外|此外|补充一下|顺带一提)[，,]?\s*)?(?:客户|同事|对方团队|对方|用户|子会话|上游|下游|产品(?:同学|团队|部门)?|测试(?:报告|同学|团队|人员|用例)?|接口|系统|邮件|工单|消息|评审|审查|日志|文档|说明|示例|模板|截图|旧版|新版|弹窗|对话框|提示框|界面|页面)[^。！？!\n]{0,16}?(?:回信|回复|来信|留言|邮件|反馈|提问|问|说|提到|要求|提示|显示|返回|报|通知|写明|写着|标注|说明)/u;

/** 类1：空事项/零待办声明（后置空值）——只剥声明本身，保留同句可能的其他直接请求。 */
const EMPTY_DECLARATION = /(?:需要你|待你|请你|由你)[^。！？!\n：:]{0,20}?(?:事项|问题|内容|清单|条目)?\s*[：:]\s*(?:无|暂无|没有|0\s*项?|空)(?=$|[。；;，,\s])/u;

/** 类2：历史/过去/自动完成/已解决谓语（仅在定语名词短语语境作为非请求证据）。 */
const RESOLVED_HISTORICAL_CONTEXT = /(?:原先|原本|起初|本来|此前|先前|曾经|刚才|刚刚|上午|昨天|之前|现已|其实|后来|早已|早就|已经|已(?:自动|全部|完成|解决|处理|补齐|确认|核对|校验|更新|归档|合并|迁移|就绪|准备|决定|采用|经|生成|推导|恢复|转为|改为)|均已|全部已|已全部|全部自动|自动(?:生成|推导|确认|补齐|处理|核对|校验|完成|恢复)|(?:都|均|已经|已|现已)[^。！？!\n]{0,8}?(?:处理完|核对完|确认完|校验完|补齐|归档|解决|改完|修复完|准备好|齐了|好了|定了|完成|落地)|无需|不再需要)/u;

/** 类2：“需要你确认的 XX / 请你确认的 XX”这类定语名词短语。 */
const ATTRIBUTIVE_REQUEST = /(?:需要|待|请|由)(?:你|您)(?:帮忙|协助|抽空|先|再|亲自)?(?:确认|拍板|处理|配合|核对|决定|选择|选|定|提供|补充|检查|查看|回复|解决|整理|完成|修改|改|填|填写)(?:一下|下)?的/u;

/** 明确的当前待办列表引入（冒号后非空）；仅这类定语结构可放行，如“需要你确认的两件事：A 和 B”。 */
const ATTRIBUTIVE_LIST_WITH_CONTENT = /的[^。！？!\n：:]{0,12}[：:]\s*\S/u;
const ATTRIBUTIVE_LIST_COLON_AT_END = /的[^。！？!\n：:]{0,12}[：:]\s*$/u;
const EMPTY_LIST_PREFIX = /^(?:无|暂无|没有|0\s*项?|空)(?:$|[。；;，,、\s])/u;

/** 类4：第一人称/自身行动前缀 + 调查/判断动词 + 征询词（“我先看看…是否可行”是主控自述）。 */
const SELF_INVESTIGATION = "(?:我先|我去|我来|我将|我会|我正在|我准备|我打算|我计划|我再|我继续|我接下来|下一步我|接下来我|正在|准备|接着|先)(?:先去|先来|先|再去|再来|再|去|来|会|将|要|准备|正在|接着|继续|顺便|抽空)?(?:看看|看一看|看一下|看下|看|查查|查一下|查下|查|检查|验证|测试|评估|确认|试试|排查|核对|核查|判断|研究)";
const SELF_DELIBERATION_ENDING = "(?:是否可行|行不行|行吗|要不要|能否|可不可行|是否合适|是否妥当)";
const SELF_DIRECTED_LOCAL = new RegExp(`${SELF_INVESTIGATION}[^。！？!\\n，,；;]{0,24}?${SELF_DELIBERATION_ENDING}`, "u");
const SELF_DIRECTED_BROAD = new RegExp(`${SELF_INVESTIGATION}[^。！？!\\n]{0,24}?${SELF_DELIBERATION_ENDING}`, "u");
const SECOND_PERSON_DIRECT_ADDRESS = /(?:你看|您看|你觉得|您觉得|你这边|您这边|请问|请你|请您|麻烦你|麻烦您|辛苦你|辛苦您|帮我|帮我们|能否请你|可否请你|是否可以请)/u;
/** 类4：问句后的自答词。 */
const SELF_ANSWER_CUE = /(?:答案是|结论是|原因是|其实|实际上|经过核实|结果是|已经验证|验证结果|实测结果|已确认)/u;
const SELF_ANSWER_NEXT = /^(?:答案|结论|原因|结果|其实|实际上|经过核实|已经验证|验证结果|实测结果|已确认)/u;

/** 类5：主控自行闭环完成态（同句后半段或紧邻下一句）。 */
const CLOSED_LOOP = /(?:(?:我(?:这边)?|这边|系统|程序|脚本)(?:已经|已)|已经自动|已自动)[^。！？!\n]{0,16}?(?:确认|处理|回复|解决|改完|改掉|替换|关闭|补齐|完成|导出|修复|归档|决定|选定|采用|核对|验证通过)|(?:我已|我已经)将其/u;

const PAST_BEFORE = /(?:原先|原本|起初|本来|之前|以前|先前|此前|早先|刚才|刚刚|上午|下午|昨天|昨晚|前天|上周|上次|早些时候|曾经|曾|已经|已)[^，,。！？!?；;\n]{0,16}$/u;
// 过去完成体紧跟请求动作（如“请你确认过的配置”“需要你帮忙核对过了”）；不把“确认之前发过的版本”误判为过去请求。
const PAST_AFTER_MATCH = /^(?:先|再|帮忙|协助|帮我)?(?:确认|核实|核对|检查|查看|回复|答复|告知|提供|选择|决定|拍板|操作|处理|执行|切换|登录|修改|更新|配置|完成|验证|测试|同意|批准|发|看|了解|讨论|问|说)?(?:一下|下)?过(?:的|了)/u;
const NEGATION_BEFORE = /(?:没有|没|无|无需|毋需|不需要|不用|不必|并非|不是|并未|未|未曾|从没|从来没|不再|别|勿|莫|不|非|难以|暂不|尚不|并不|不存在|尚未|还未|不一定|不确定|尚不确定|不知道|不清楚|是否|能否|可否)[^，,。！？!?；;\n]{0,10}$/u;
const NEGATION_AFTER = /^\s*(?:不要|不用|不必|无需|毋需|别|勿|莫)/u;
const INFORMATIONAL_CLAUSE = /(?:(?:只是|仅|仅仅|只|主要|不过|仅为|仅供|供)(?:是|需要|需|让|要|供)?(?:你|您)?|(?:需要|请|麻烦|辛苦)(?:你|您)?)(?:花时间)?(?:了解|知悉|知晓|参考|放心|知会|知道)(?:一下|下|即可|就好|就行|便可)?$/u;

function isNegatedRequest(clause: string, matchIndex: number): boolean {
  return NEGATION_BEFORE.test(clause.slice(0, matchIndex));
}

function isPastRequest(clause: string, matchIndex: number, matchedText: string): boolean {
  if (PAST_BEFORE.test(clause.slice(0, matchIndex))) return true;
  return PAST_AFTER_MATCH.test(clause.slice(matchIndex + matchedText.length));
}

function isInformationalClause(clause: string): boolean {
  return INFORMATIONAL_CLAUSE.test(clause.trim());
}

function isNegatedAfterMatch(clause: string, matchEnd: number): boolean {
  return NEGATION_AFTER.test(clause.slice(matchEnd));
}

const PAST_SETTLED_QUESTION = /(?:确认|问|说|提|处理|完成|解决|检查|核对|回复|发|做|改|看|讨论|沟通)过/u;
const SELF_RHETORICAL_QUESTION = /^(?:为什么|为何|怎么|怎样|如何|什么|哪里|哪儿|哪个|谁|何时|什么时候)[^。！？!?]{0,48}(?:会|了|过|失败|报错|出错|错误|异常|这样|原因|回事)/u;
const FEASIBILITY_PROGRESS = /(?:验证|评估|确认|检查|测试|判断|研究|考察|核对)[^，,。！？!?；;\n]{0,16}是否可行/u;
const FEASIBILITY_DIRECT_ADDRESS = /(?:请你|请您|麻烦你|麻烦您|辛苦你|辛苦您|需要你|需要您|你看|您看|你觉得|您觉得|你这边|您这边|请问|帮我|帮我们|能否|可否|是否可以|由你|由您|你来|您来)/u;
const FEASIBILITY_STANDALONE_TAIL = /(?:是否可行|是否合适|是否妥当|是否同意|是否批准)[\s。.!！~…]*$/u;
const FEASIBILITY_UNCERTAIN_MODAL = /(?:不确定|不清楚|还不知道|不好说|有待|待定|还需要(?:评估|验证|确认|研究|观察)|尚需(?:评估|验证|确认))/u;

/** 剥离客观载体冒号后的整段引述（保留冒号前的说明前缀，供其中可能的显式请求继续被识别）。 */
function stripObjectiveCarrierQuotes(sentence: string): string {
  const found = OBJECTIVE_CARRIER_COLON.exec(sentence);
  if (!found) return sentence;
  return `${sentence.slice(0, found.index + found[0].length)} `;
}

/** 剥离空事项/零待办声明本身（最多处理数个并列声明），不吞掉同句后面真正的直接请求。 */
function stripEmptyDeclarations(sentence: string): string {
  let value = sentence;
  for (let pass = 0; pass < 4; pass += 1) {
    const found = EMPTY_DECLARATION.exec(value);
    if (!found) break;
    value = `${value.slice(0, found.index)} ${value.slice(found.index + found[0].length)}`;
  }
  return value;
}

function hasExplicitNonEmptyAttributiveList(sentence: string, nextSentence: string | undefined): boolean {
  if (EMPTY_DECLARATION.test(sentence)) return false;
  if (ATTRIBUTIVE_LIST_WITH_CONTENT.test(sentence)) return true;
  if (!ATTRIBUTIVE_LIST_COLON_AT_END.test(sentence)) return false;
  const next = nextSentence?.trim() ?? "";
  return next.length > 0 && !EMPTY_LIST_PREFIX.test(next);
}

/** 纯自我思量句：有自身调查前缀，且没有“你看/你觉得/请问…”等把问题交给用户的直接称呼。 */
function isSelfDirectedSentence(sentence: string): boolean {
  return SELF_DIRECTED_BROAD.test(sentence) && !SECOND_PERSON_DIRECT_ADDRESS.test(sentence);
}

function isSelfAnswered(sentence: string, matchEnd: number, nextSentence: string | undefined): boolean {
  if (SELF_ANSWER_CUE.test(sentence.slice(matchEnd))) return true;
  return !!nextSentence && SELF_ANSWER_NEXT.test(nextSentence.trim());
}

function isClosedLoopAfter(sentence: string, matchEnd: number, nextSentence: string | undefined): boolean {
  if (CLOSED_LOOP.test(sentence.slice(matchEnd))) return true;
  return !!nextSentence && CLOSED_LOOP.test(nextSentence);
}

/** 去掉句尾 Markdown 装饰（强调/删除线/代码标记）便于判断问号/语气词结尾。 */
function cleanSentenceTail(sentence: string): string {
  return sentence.trim().replace(/[\s*_~`]+$/u, "");
}

function isPastSettledQuestion(sentence: string): boolean {
  const hasPast = /(?:之前|以前|先前|此前|早先|刚才|刚刚|上午|下午|昨天|昨晚|前天|上周|上次|早些时候|曾经|曾|已经|已)/u.test(sentence);
  if (!hasPast) return false;
  return PAST_SETTLED_QUESTION.test(sentence) || /(?:已经|已)[^。！？!?]{0,16}(?:了|完成|结束)/u.test(sentence);
}

function sentenceQuestionMatched(rule: AskWithoutCardRule, sentence: string, nextSentence: string | undefined): boolean {
  const tail = cleanSentenceTail(sentence);
  if (!rule.pattern.test(tail)) return false;
  if (isPastSettledQuestion(sentence)) return false;
  if (rule.id === "question-mark" && SELF_RHETORICAL_QUESTION.test(tail)) return false;
  if (isSelfDirectedSentence(sentence)) return false;
  if (isSelfAnswered(sentence, sentence.length, nextSentence)) return false;
  if (isClosedLoopAfter(sentence, sentence.length, nextSentence)) return false;
  return true;
}

function clauseQuestionMatched(rule: AskWithoutCardRule, clause: string, sentence: string, nextSentence: string | undefined, clauseOffset: number): boolean {
  const found = rule.pattern.exec(clause);
  if (!found) return false;
  if (SELF_DIRECTED_LOCAL.test(clause) || isSelfDirectedSentence(sentence)) return false;
  if (rule.id === "feasibility-question") {
    const hasDirectAddress = FEASIBILITY_DIRECT_ADDRESS.test(clause);
    if (FEASIBILITY_PROGRESS.test(clause) && !hasDirectAddress) return false;
    if (!hasDirectAddress) {
      // 无称呼的裸“是否可行”只允许位于回复末尾的独立短问句（如 P05）；第一人称自述/不确定/已解决一律不命中。
      const tailSentence = cleanSentenceTail(sentence);
      if (!FEASIBILITY_STANDALONE_TAIL.test(tailSentence)) return false;
      if (/[，,；;]/.test(tailSentence) || tailSentence.length > 30) return false;
      if (FEASIBILITY_UNCERTAIN_MODAL.test(tailSentence) || RESOLVED_HISTORICAL_CONTEXT.test(tailSentence)) return false;
    }
  }
  const absoluteEnd = clauseOffset + found.index + found[0].length;
  if (isSelfAnswered(sentence, absoluteEnd, nextSentence)) return false;
  if (isClosedLoopAfter(sentence, absoluteEnd, nextSentence)) return false;
  return true;
}

/** 请求规则单次命中的语用闸门：时态/否定/告知/定语已解决/自答/闭环。 */
function requestMatchAllowed(rule: AskWithoutCardRule, clause: string, sentence: string, matchIndex: number, matchedText: string, nextSentence: string | undefined, clauseOffset: number): boolean {
  if (isInformationalClause(clause)) return false;
  if (isNegatedRequest(clause, matchIndex)) return false;
  if (isNegatedAfterMatch(clause, matchIndex + matchedText.length)) return false;
  if (isPastRequest(clause, matchIndex, matchedText)) return false;
  if (ATTRIBUTIVE_REQUEST.test(clause)) {
    if (RESOLVED_HISTORICAL_CONTEXT.test(sentence)) return false;
    if (!hasExplicitNonEmptyAttributiveList(sentence, nextSentence)) return false;
  }
  const absoluteEnd = clauseOffset + matchIndex + matchedText.length;
  if (isSelfAnswered(sentence, absoluteEnd, nextSentence)) return false;
  if (isClosedLoopAfter(sentence, absoluteEnd, nextSentence)) return false;
  return true;
}

export interface AskWithoutCardDetection {
  matched: boolean;
  /** 命中的规则 id（去重保序）。 */
  ruleIds: string[];
  /** 剥离代码/引用/引号转述后的非空句子/段落，仅用于诊断/测试，不写盘不入日志。 */
  paragraphs: string[];
}

/**
 * 仅供确定性自检/红绿回归的选项；生产调用一律不传，默认完整启用所有过滤层。
 * disableQuoteStrippingForSelfCheck 用于证明纯成对引号隔离负例确实由引号剥离阶段单独杀伤。
 */
export interface DetectAskWithoutCardOptions {
  disableQuoteStrippingForSelfCheck?: boolean;
}

/**
 * 唯一粗筛入口：输入最后一条助手消息文本，输出是否在“当前、直接”向用户提问/请求配合。
 * 管道：块/行内代码/成对引号剥离 → 客观载体冒号引述与第三人称转述剔除 → 空事项声明剥离 →
 * 句/子句语用闸门（历史定语、自述自答、句间闭环、否定/过去/告知）→ 直接规则匹配。
 * 非字符串/空文本/纯空白不命中；不修改入参、不读外部状态。
 */
export function detectAskWithoutCard(text: unknown, options: DetectAskWithoutCardOptions = {}): AskWithoutCardDetection {
  if (typeof text !== "string") return { matched: false, ruleIds: [], paragraphs: [] };
  const normalized = text.replace(/\r\n?/g, "\n");
  const withoutBlocks = stripBlocks(normalized);
  const withoutInlineCode = withoutBlocks.replace(/(`+)[\s\S]*?\1/g, " ");
  const cleaned = options.disableQuoteStrippingForSelfCheck === true ? withoutInlineCode : stripPairedQuotes(withoutInlineCode);
  const sentences = cleaned.split(SENTENCE_SPLIT).map(part => part.trim()).filter(part => part.length > 0);
  const directSentences: string[] = [];
  for (const raw of sentences) {
    let sentence = stripObjectiveCarrierQuotes(raw).trim();
    sentence = stripEmptyDeclarations(sentence).trim();
    if (sentence.length === 0) continue;
    if (REPORTED_SPEECH_CUE.test(sentence) || THIRD_PARTY_REPORT_CUE.test(sentence)) continue;
    directSentences.push(sentence);
  }
  const paragraphs = directSentences.map(sentence => sentence.replace(new RegExp(QUOTE_PLACEHOLDER, "g"), "").trim()).filter(part => part.length > 0);
  const matched = new Set<string>();

  for (let sentenceIndex = 0; sentenceIndex < directSentences.length; sentenceIndex += 1) {
    const sentence = directSentences[sentenceIndex]!;
    const nextSentence = directSentences[sentenceIndex + 1];
    // 纯第一人称自述/自问句（无第二人称直接称呼）整句不参与任何规则命中。
    if (isSelfDirectedSentence(sentence)) continue;
    // 1) 整句级问句规则（保留句尾问号/语气词）。
    for (const rule of ASK_WITHOUT_CARD_RULES) {
      if (rule.scope !== "sentence" || matched.has(rule.id)) continue;
      if (sentenceQuestionMatched(rule, sentence, nextSentence)) matched.add(rule.id);
    }
    // 2) 子句级规则：请求按每个匹配位置检查时态/否定/告知上下文；问句按子句征询语气判断。
    const clauses = sentence.split(CLAUSE_SPLIT).map(part => part.trim()).filter(part => part.length > 0);
    let clauseSearchFrom = 0;
    for (const clause of clauses) {
      // 记录子句在原句中的绝对起点：闭环/自答只能看命中点之后的内容，绝不能用子句内相对下标去切整句误伤前文。
      const clauseOffset = Math.max(0, sentence.indexOf(clause, clauseSearchFrom));
      clauseSearchFrom = clauseOffset + clause.length;
      for (const rule of ASK_WITHOUT_CARD_RULES) {
        if (rule.scope !== "clause" || matched.has(rule.id)) continue;
        if (rule.kind === "question") {
          if (clauseQuestionMatched(rule, clause, sentence, nextSentence, clauseOffset)) matched.add(rule.id);
          continue;
        }
        const entry = GLOBAL_REQUEST_RULES.find(item => item.rule.id === rule.id)!;
        entry.pattern.lastIndex = 0;
        for (;;) {
          const found = entry.pattern.exec(clause);
          if (!found) break;
          const matchIndex = found.index;
          const matchedText = found[0];
          if (matchedText.length === 0) { entry.pattern.lastIndex += 1; continue; }
          if (!requestMatchAllowed(rule, clause, sentence, matchIndex, matchedText, nextSentence, clauseOffset)) continue;
          matched.add(rule.id);
          break;
        }
      }
    }
  }
  const ruleIds = ASK_WITHOUT_CARD_RULES.map(rule => rule.id).filter(id => matched.has(id));
  return { matched: ruleIds.length > 0, ruleIds, paragraphs };
}

/** R125 r2 自检提醒正文（唯一来源）：模糊情况由主控自行判断是否需要改发问答卡。 */
export function buildAskWithoutCardReminder(): string {
  return ASK_WITHOUT_CARD_REMINDER_TEXT;
}

/**
 * 去重键：只认回合 turnId（`turn:<trim(turnId)>`）。
 * O-1：SDK 对 turnId=null 明确返回空回合条目，assistantMessageId 回退键在本流程不可达，故已删除。
 */
export function askWithoutCardDedupeKey(turnId: string | null | undefined): string | null {
  const turn = typeof turnId === "string" ? turnId.trim() : "";
  return turn.length > 0 ? `turn:${turn}` : null;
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
  enabled: boolean;
  topLevelInteractive: boolean;
  outcomeKind: string;
  turnId: string | null | undefined;
  lastAssistantText: string | null | undefined;
  /** 兼容旧调用保留但不再参与去重键；见 askWithoutCardDedupeKey 注释。 */
  assistantMessageId?: string | null;
  newCardCreatedThisTurn: boolean;
  activeCardIds: readonly string[];
  /** 已送达 + 已放弃 + pending 的已知键（由 askGuardKnownKeys 得到）。 */
  remindedKeys: readonly string[];
  /** 本回合入站 user_message 的 messageId/clientMessageId（识别独立 ask/R112 自触发）。 */
  inboundMessageIds?: readonly (string | null | undefined)[];
  /** 本回合入站 user_message 文本（识别合并进目标续跑/R112 正文的自检段，覆盖合并后身份）。 */
  inboundTexts?: readonly (string | null | undefined)[];
}

export type AskGuardDecision =
  | { action: "remind"; dedupeKey: string; matchedRuleIds: string[]; text: string }
  | { action: "silent"; reason: AskGuardSilentReason; dedupeKey?: string; matchedRuleIds?: string[]; text?: undefined };

export function judgeAskWithoutCard(facts: AskGuardFacts): AskGuardDecision {
  if (facts.enabled !== true) return { action: "silent", reason: "disabled" };
  if (facts.topLevelInteractive !== true) return { action: "silent", reason: "not_top_level_interactive" };
  if (facts.outcomeKind !== "completed") return { action: "silent", reason: "turn_not_completed" };
  const turnId = typeof facts.turnId === "string" ? facts.turnId.trim() : "";
  if (turnId.length === 0) return { action: "silent", reason: "turn_id_missing" };
  const inboundIds = Array.isArray(facts.inboundMessageIds) ? facts.inboundMessageIds : [];
  const inboundTexts = Array.isArray(facts.inboundTexts) ? facts.inboundTexts : [];
  if (inboundIds.some(isAskWithoutCardWakeMessageId) || inboundTexts.some(isAskWithoutCardWakeText)) {
    return { action: "silent", reason: "self_triggered" };
  }
  if (typeof facts.lastAssistantText !== "string") return { action: "silent", reason: "assistant_message_missing" };
  const detection = detectAskWithoutCard(facts.lastAssistantText);
  if (!detection.matched) return { action: "silent", reason: "no_ask_signal" };
  if (facts.newCardCreatedThisTurn === true) return { action: "silent", reason: "card_created_this_turn", matchedRuleIds: detection.ruleIds };
  if ((facts.activeCardIds ?? []).length > 0) return { action: "silent", reason: "active_card_exists", matchedRuleIds: detection.ruleIds };
  const dedupeKey = askWithoutCardDedupeKey(turnId);
  if (dedupeKey === null) return { action: "silent", reason: "turn_id_missing" };
  if (new Set(facts.remindedKeys ?? []).has(dedupeKey)) return { action: "silent", reason: "already_reminded", dedupeKey, matchedRuleIds: detection.ruleIds };
  return { action: "remind", dedupeKey, matchedRuleIds: detection.ruleIds, text: buildAskWithoutCardReminder() };
}

// ---------------------------------------------------------------------------
// 持久 outbox 状态：reminded=已送达 / abandoned=有界放弃 / pending=待确认（可重试）
// ---------------------------------------------------------------------------

const askGuardEntrySchema = z.object({
  key: z.string().min(1).max(400),
  at: z.number().int().nonnegative(),
}).strict();

export const askGuardPendingSchema = z.object({
  dedupeKey: z.string().min(1).max(400),
  messageId: z.string().min(1).max(400),
  /** 仅自检段正文；合并进目标续跑/R112 时载体完整正文由载体自身 pending 保存，重试复用载体原文。 */
  text: z.string().min(1).max(4000),
  at: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative().optional(),
  lastAttemptAt: z.number().int().nonnegative().optional(),
  deadline: z.number().int().nonnegative().optional(),
  mode: z.enum(["standalone", "merged"]),
}).strict();
export type AskGuardPending = z.output<typeof askGuardPendingSchema>;

/**
 * 兼容 8101ee9 已写入的 v1 仅 reminded 文档：新增 abandoned/pending 均为可选字段，version 仍为 1。
 * O-1 fail-open：缺失或任何字段损坏的文档按空历史读取（不崩溃；下一次合法 claim 会覆盖自愈），不阻塞主流程。
 */
export const askGuardStateSchema = z.object({
  version: z.literal(1),
  reminded: z.array(askGuardEntrySchema).max(ASK_WITHOUT_CARD_MAX_REMEMBERED_KEYS),
  abandoned: z.array(askGuardEntrySchema).max(ASK_WITHOUT_CARD_MAX_REMEMBERED_KEYS).optional(),
  pending: askGuardPendingSchema.optional(),
}).strict();
export type AskGuardState = z.output<typeof askGuardStateSchema>;

export function readAskGuardState(metadata: Readonly<Record<string, unknown>> | null | undefined): AskGuardState {
  const raw = metadata?.[ASK_WITHOUT_CARD_GUARD_STATE_KEY];
  if (raw === undefined || raw === null) return { version: 1, reminded: [] };
  const parsed = askGuardStateSchema.safeParse(raw);
  if (!parsed.success) return { version: 1, reminded: [] };
  return {
    version: 1,
    reminded: parsed.data.reminded.map(entry => ({ ...entry })),
    ...(parsed.data.abandoned !== undefined ? { abandoned: parsed.data.abandoned.map(entry => ({ ...entry })) } : {}),
    ...(parsed.data.pending !== undefined ? { pending: { ...parsed.data.pending } } : {}),
  };
}

/** 已知键 = 已送达 ∪ 已放弃 ∪ 当前 pending；用于纯判定去重（同键不再新建提醒）。 */
export function askGuardKnownKeys(state: AskGuardState): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const entry of [...state.reminded, ...(state.abandoned ?? []), ...(state.pending ? [{ key: state.pending.dedupeKey }] : [])]) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    keys.push(entry.key);
  }
  return keys;
}

function trimOldest<T>(entries: readonly T[], max: number): T[] {
  return entries.length > max ? entries.slice(entries.length - max) : [...entries];
}

export function claimAskGuardPending(state: AskGuardState, pending: AskGuardPending): AskGuardState {
  return { ...state, version: 1, reminded: [...state.reminded], ...(state.abandoned !== undefined ? { abandoned: [...state.abandoned] } : {}), pending: { ...pending } };
}

/** 已送达：追加/刷新 reminded 键（最近 64 条滚动），清除同键 pending；不保留同键 abandoned。 */
export function markAskGuardDelivered(state: AskGuardState, dedupeKey: string, at: number): AskGuardState {
  const nextReminded = state.reminded.filter(entry => entry.key !== dedupeKey);
  nextReminded.push({ key: dedupeKey, at: Math.max(0, Math.trunc(at)) });
  const nextAbandoned = (state.abandoned ?? []).filter(entry => entry.key !== dedupeKey);
  const pending = state.pending && state.pending.dedupeKey !== dedupeKey ? { ...state.pending } : undefined;
  return {
    version: 1,
    reminded: trimOldest(nextReminded, ASK_WITHOUT_CARD_MAX_REMEMBERED_KEYS),
    ...(nextAbandoned.length > 0 ? { abandoned: trimOldest(nextAbandoned, ASK_WITHOUT_CARD_MAX_REMEMBERED_KEYS) } : {}),
    ...(pending !== undefined ? { pending } : {}),
  };
}

/** 显式放弃 pending（有界 abandoned 滚动 64 条），用于撤回/用户优先/载体消失且确认未送达。 */
export function abandonAskGuardPending(state: AskGuardState, messageId: string, at: number): AskGuardState {
  const pending = state.pending;
  if (!pending || pending.messageId !== messageId) return state;
  const nextAbandoned = (state.abandoned ?? []).filter(entry => entry.key !== pending.dedupeKey);
  nextAbandoned.push({ key: pending.dedupeKey, at: Math.max(0, Math.trunc(at)) });
  return {
    version: 1,
    reminded: [...state.reminded],
    abandoned: trimOldest(nextAbandoned, ASK_WITHOUT_CARD_MAX_REMEMBERED_KEYS),
  };
}

/**
 * 记录一次可重试失败：attempts+1、lastAttemptAt=now；达到最大次数或超过 deadline 时原子转 abandoned。
 * 不匹配的 messageId 或无 pending 时原样返回。
 */
export function recordAskGuardAttempt(state: AskGuardState, messageId: string, now: number): AskGuardState {
  const pending = state.pending;
  if (!pending || pending.messageId !== messageId) return state;
  const at = Math.max(0, Math.trunc(now));
  const attempts = (pending.attempts ?? 0) + 1;
  const deadline = pending.deadline ?? pending.at + ASK_WITHOUT_CARD_DELIVERY_WINDOW_MS;
  if (attempts >= ASK_WITHOUT_CARD_MAX_DELIVERY_ATTEMPTS || at >= deadline) {
    return abandonAskGuardPending(state, messageId, at);
  }
  return { ...state, version: 1, reminded: [...state.reminded], ...(state.abandoned !== undefined ? { abandoned: [...state.abandoned] } : {}), pending: { ...pending, attempts, lastAttemptAt: at } };
}

/** 兼容旧调用名：等价于 markAskGuardDelivered。 */
export function appendAskGuardReminder(state: AskGuardState, dedupeKey: string, at: number): AskGuardState {
  return markAskGuardDelivered(state, dedupeKey, at);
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
