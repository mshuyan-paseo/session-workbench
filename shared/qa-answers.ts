import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * R122「问答面板」独立数据契约（零 Node/RN 副作用，服务端/客户端共用）。
 *
 * 与 `session-workbench-choices` 严格隔离：AI 回答只存独占键
 * `session-workbench-qa-answers`，绝不进入 choices 活跃卡集合、R112 waiting 绑定或
 * summarizePendingChoices；跨仓读取 choices 的模块无需感知本模块。
 *
 * 文档经现有 MetadataTransactionManager 按 agentId 串行原子读写：
 *   { version:1, agentId, seq, order, items: Record<answerId, QaAnswerItem> }
 * - seq：已分配过的最大 qa-N 序号（新文档 0；首条为 qa-1；移除/清空/更新不回退、永不复用已删 ID）；
 * - order：按 updatedAt 倒序（同毫秒按序号倒序）的 answerId 展示顺序；移除/清空时同步维护；
 * - read/readAt（滚动升级兼容字段）：R127 起用户标已读即直接移除该回答、全部已读即清空全部回答
 *   （包括旧版 read:true 残留），服务端不再产生新的 read:true；字段与 mark_unread 仍保留，
 *   以兼容旧端调用与历史已读数据：新建或正文更新重标未读（read:false/readAt:null），
 *   旧端 mark_unread 可将仍存在的旧已读残留翻回未读（不改 updatedAt），移除/清空始终保留 seq。
 */

export const QA_ANSWERS_METADATA_KEY = "session-workbench-qa-answers";
export const QA_ANSWERS_TOOL = "publish_qa_answer";
/** 语义化别名：仅用于调用方可读性，值与 QA_ANSWERS_TOOL 完全一致。 */
export const PUBLISH_QA_ANSWER_TOOL = QA_ANSWERS_TOOL;
export const QA_ANSWERS_RPC_NAME = "session-workbench.qa-answers.control";
export const MAX_QA_ANSWERS = 30;
export const MAX_QA_QUESTION_LENGTH = 200;
export const MAX_QA_SUMMARY_LENGTH = 300;
export const MAX_QA_ANSWER_LENGTH = 6000;
export const MAX_QA_DETAIL_LENGTH = 4000;
export const QA_ANSWERS_PROMPT_HEADING = "【问答面板工具规范】";
export const MAX_QA_AGENT_ID_LENGTH = 256;

/** R122-M-02：发布入参、控制 RPC、持久化条目/键/order 共用同一严格 answerId 规则，杜绝原型链键。 */
export const qaAnswerIdSchema = z.string().regex(/^qa-[1-9]\d{0,8}$/, "answerId 必须为 qa-1、qa-2…（qa-[1-9] 后至多 9 位数字）");
const answerIdSchema = qaAnswerIdSchema;
/** R122-M-01：agentId 必须有界、无首尾/内部空白/控制字符/路径分隔符；不自动 trim 改写原值。 */
export const qaAgentIdSchema = z.string()
  .min(1)
  .max(MAX_QA_AGENT_ID_LENGTH)
  .refine(value => value === value.trim(), "agentId 不能含首尾空白")
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, "agentId 仅允许字母/数字开头，且只含字母、数字、._:-");
const optionalBoundedText = (max: number) => z.string().trim().max(max).optional();

/**
 * Agent 工具 publish_qa_answer 入参：Zod 严格校验（未知字段整单拒绝）。
 * question/answer 每次必填并 trim；summary/detail 可选，空串/纯空白由服务落盘时按未提供处理。
 * answerId 可选：不传自动分配 qa-N；传入既有 ID 原位更新；传入不存在 ID 由服务明确报错。
 */
export const qaAnswerInputSchema = z.object({
  answerId: answerIdSchema.optional(),
  question: z.string().trim().min(1).max(MAX_QA_QUESTION_LENGTH),
  summary: optionalBoundedText(MAX_QA_SUMMARY_LENGTH),
  answer: z.string().trim().min(1).max(MAX_QA_ANSWER_LENGTH),
  detail: optionalBoundedText(MAX_QA_DETAIL_LENGTH),
}).strict();
export type QaAnswerInput = z.output<typeof qaAnswerInputSchema>;

/** 持久化 AI 回答条目（严格 schema；read 与 readAt 必须一致）。 */
export const qaAnswerItemSchema = z.object({
  answerId: answerIdSchema,
  question: z.string().trim().min(1).max(MAX_QA_QUESTION_LENGTH),
  summary: z.string().trim().max(MAX_QA_SUMMARY_LENGTH).optional(),
  answer: z.string().trim().min(1).max(MAX_QA_ANSWER_LENGTH),
  detail: z.string().trim().max(MAX_QA_DETAIL_LENGTH).optional(),
  read: z.boolean(),
  readAt: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
}).strict().superRefine((value, ctx) => {
  if (value.read) {
    if (typeof value.readAt !== "number") {
      ctx.addIssue({ code: "custom", path: ["readAt"], message: "read=true 时 readAt 必须是非负整数时间戳" });
    }
  } else if (value.readAt !== null) {
    ctx.addIssue({ code: "custom", path: ["readAt"], message: "read=false 时 readAt 必须为 null" });
  }
});
export type QaAnswerItem = z.output<typeof qaAnswerItemSchema>;

const qaAnswersDocBaseSchema = z.object({
  version: z.literal(1),
  agentId: qaAgentIdSchema,
  seq: z.number().int().nonnegative(),
  order: z.array(answerIdSchema).max(500),
  items: z.record(z.string(), qaAnswerItemSchema),
}).strict().superRefine((value, ctx) => {
  // R122-S-02：自有键必须是合法 answerId 且与条目 answerId 严格一致（拒绝 "__proto__"/"constructor" 等）。
  const itemKeys = Object.keys(value.items);
  for (const key of itemKeys) {
    if (!answerIdSchema.safeParse(key).success) {
      ctx.addIssue({ code: "custom", path: ["items", key], message: "items 含非法 answerId 键" });
    }
    const entry = value.items[key];
    if (entry && entry.answerId !== key) {
      ctx.addIssue({ code: "custom", path: ["items", key, "answerId"], message: "items 键与条目 answerId 不一致" });
    }
  }
  // R122-S-02：order 无重复、每项都是 items 自有键、与 items 键集合一一对应（长度相等且无遗漏）。
  const seen = new Set<string>();
  for (let index = 0; index < value.order.length; index += 1) {
    const id = value.order[index]!;
    if (seen.has(id)) {
      ctx.addIssue({ code: "custom", path: ["order", index], message: "order 含重复 answerId" });
      continue;
    }
    seen.add(id);
    if (!Object.hasOwn(value.items, id)) {
      ctx.addIssue({ code: "custom", path: ["order", index], message: "order 含不存在的 answerId" });
    }
  }
  for (const key of itemKeys) {
    if (!seen.has(key)) ctx.addIssue({ code: "custom", path: ["order"], message: `order 缺少 items 中的 ${key}` });
  }
  if (value.order.length !== itemKeys.length) {
    ctx.addIssue({ code: "custom", path: ["order"], message: "order 长度必须等于 items 自有键数量" });
  }
});
/**
 * R122 r4 / M3-01：单一入口归一化为纯 JSON 数据。
 * JSON.stringify 在同一次受控调用内触发全部 getter/toJSON/Proxy get/enumerable ownKeys；任何异常
 * （getter/Proxy 抛错、循环引用、BigInt、不可序列化值）与顶层 undefined/function/symbol 均返回失败。
 * JSON.parse 的产物只含普通对象/数组/字符串/数字/布尔/null，getter/Proxy/Symbol/原型链在结构上消失；
 * 自有 `"__proto__"` 键会被保留为普通自有数据键，继续交给 R-01 原始自有键扫描拒绝。
 */
export type QaRawJsonNormalization = { ok: true; value: unknown } | { ok: false };
export function normalizeQaRawJson(raw: unknown): QaRawJsonNormalization {
  try {
    const serialized = JSON.stringify(raw);
    if (typeof serialized !== "string") return { ok: false };
    return { ok: true, value: JSON.parse(serialized) as unknown };
  } catch {
    return { ok: false };
  }
}

/**
 * R122 r3 / R-01 + r4 / M3-01：对外仍是同一个 `qaAnswersDocSchema`。
 * 先归一化为纯 JSON 数据，再对纯数据的 items 做自有键扫描（含 JSON.parse 得到的自有 "__proto__"），
 * 最后才交基础 schema。任何畸形 JS 对象都在 preprocess 内转为 Zod issue，safeParse 不抛异常。
 */
export const qaAnswersDocSchema = z.preprocess((raw, ctx) => {
  const normalized = normalizeQaRawJson(raw);
  if (!normalized.ok) {
    ctx.addIssue({ code: "custom", path: [], message: "原始问答文档无法归一化为纯 JSON 数据（畸形对象/getter/Proxy/循环引用/BigInt）" });
    return z.NEVER;
  }
  if (!qaRawItemsHaveOnlyValidKeys(normalized.value)) {
    ctx.addIssue({ code: "custom", path: ["items"], message: "items 含非法自有键（仅允许 qa-N）" });
    return z.NEVER;
  }
  return normalized.value;
}, qaAnswersDocBaseSchema);
export type QaAnswersDoc = z.output<typeof qaAnswersDocSchema>;

export function newQaAnswersDoc(agentId: string): QaAnswersDoc {
  return { version: 1, agentId, seq: 0, order: [], items: {} };
}

function numericSuffix(answerId: string): number {
  return Number(/(\d+)$/.exec(answerId)?.[1] ?? 0);
}

/** 展示排序唯一口径：按最新更新倒序；同时间戳按 qa-N 数字序号倒序，保证新回答稳定在前。 */
export function orderQaAnswers<T extends Record<string, QaAnswerItem>>(items: T): QaAnswerItem[] {
  const safe: QaAnswerItem[] = [];
  for (const key of Object.keys(items)) {
    if (Object.hasOwn(items, key) && items[key]) safe.push(items[key]!);
  }
  return safe.sort((a, b) =>
    b.updatedAt - a.updatedAt
    || numericSuffix(b.answerId) - numericSuffix(a.answerId)
    || (a.answerId < b.answerId ? -1 : a.answerId > b.answerId ? 1 : 0));
}
export function orderedQaAnswerIds(items: Readonly<Record<string, QaAnswerItem>>): string[] {
  return orderQaAnswers(items as Record<string, QaAnswerItem>).map(item => item.answerId);
}

export interface QaAnswersSummary {
  totalAnswers: number;
  unreadCount: number;
}

const QA_ZERO_SUMMARY: QaAnswersSummary = Object.freeze({ totalAnswers: 0, unreadCount: 0 });

/**
 * R122 r3 / R-01：Zod 解析前的原始 items 自有键扫描。
 * `z.record` 解析含自有 `"__proto__"` 的原始对象时可能把它当原型赋值剥离，导致 `superRefine`
 * 看不到非法键而静默清洗成功。用 `Reflect.ownKeys` 检查解析前的原始对象（JSON.parse 可保留
 * 自有 `"__proto__"`）：任一自有键不是字符串或不匹配 `qaAnswerIdSchema` 即判原始文档损坏。
 * 非对象/缺 items 等结构问题交回 `qaAnswersDocSchema` 统一判错。
 */
export function qaRawItemsHaveOnlyValidKeys(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return true;
  let items: unknown;
  try {
    items = (raw as Record<string, unknown>).items;
  } catch {
    return false;
  }
  if (items === undefined || items === null || typeof items !== "object") return true;
  if (Array.isArray(items)) return false;
  try {
    for (const key of Reflect.ownKeys(items)) {
      if (typeof key !== "string" || !qaAnswerIdSchema.safeParse(key).success) return false;
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * 唯一权威原始文档解析入口（R122 r4 / M3-01 类级边界）：
 * ① 最前面 try/catch 归一化为纯 JSON 数据；任何异常直接 null；
 * ② R-01 原始自有键扫描与 Zod 只作用归一化后的纯数据；
 * ③ safeParse 外再包 try/catch 纵深防护；④ 归属核验。
 * 客户端 summary/list 与服务端 readDocLocked 共用本函数，损坏/畸形/非法键/错属同一出口返回 null，
 * 归一化结果仅用于校验与只读投影，绝不写回原始 metadata。
 */
export function parseQaAnswersDocStrict(raw: unknown, expectedAgentId?: string): QaAnswersDoc | null {
  if (raw === undefined || raw === null) return null;
  const normalized = normalizeQaRawJson(raw);
  if (!normalized.ok) return null;
  if (!qaRawItemsHaveOnlyValidKeys(normalized.value)) return null;
  let parsed: ReturnType<typeof qaAnswersDocSchema.safeParse>;
  try {
    parsed = qaAnswersDocSchema.safeParse(normalized.value);
  } catch {
    return null;
  }
  if (!parsed.success) return null;
  if (expectedAgentId !== undefined && (expectedAgentId.length === 0 || parsed.data.agentId !== expectedAgentId)) return null;
  return parsed.data;
}

/**
 * 独立响应式汇总：只读 QA_ANSWERS_METADATA_KEY 的原始值；缺失/损坏/错属 fail-closed 返回零。
 * 与 summarizePendingChoices(raw, now, agentId) 完全独立，绝不相互推断。
 */
export function summarizeQaAnswers(raw: unknown, expectedAgentId?: string): QaAnswersSummary {
  const doc = parseQaAnswersDocStrict(raw, expectedAgentId);
  if (!doc) return { ...QA_ZERO_SUMMARY };
  const items: QaAnswerItem[] = [];
  for (const key of Object.keys(doc.items)) {
    if (Object.hasOwn(doc.items, key) && doc.items[key]) items.push(doc.items[key]!);
  }
  let unreadCount = 0;
  for (const item of items) if (!item.read) unreadCount += 1;
  return { totalAnswers: items.length, unreadCount };
}

/** 客户端/测试只读列表：按 updatedAt 倒序；缺失/损坏/错属返回空数组。 */
export function listQaAnswers(raw: unknown, expectedAgentId?: string): QaAnswerItem[] {
  const doc = parseQaAnswersDocStrict(raw, expectedAgentId);
  if (!doc) return [];
  return orderQaAnswers(doc.items);
}

/**
 * 仅控制 RPC（标已读/标未读/全部已读/移除）；R127 起 mark_read 与 remove 同为直接移除、mark_all_read 清空全部回答，
 * mark_unread 仅作滚动升级兼容保留；无 get/refresh 动作，客户端经 useAgent 实时读取 metadata。
 */
export const qaControlInputSchema = z.discriminatedUnion("action", [
  z.object({ agentId: qaAgentIdSchema, action: z.literal("mark_read"), answerId: answerIdSchema }).strict(),
  z.object({ agentId: qaAgentIdSchema, action: z.literal("mark_unread"), answerId: answerIdSchema }).strict(),
  z.object({ agentId: qaAgentIdSchema, action: z.literal("mark_all_read") }).strict(),
  z.object({ agentId: qaAgentIdSchema, action: z.literal("remove"), answerId: answerIdSchema }).strict(),
]);
export type QaControlInput = z.output<typeof qaControlInputSchema>;

export const qaControlSuccessSchema = z.object({
  ok: z.literal(true),
  unreadCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
  item: qaAnswerItemSchema.nullable().optional(),
}).strict();
export const qaControlFailureSchema = z.object({
  ok: z.literal(false),
  error: z.string().min(1).max(200),
}).strict();
export const qaControlOutputSchema = z.discriminatedUnion("ok", [qaControlSuccessSchema, qaControlFailureSchema]);
export type QaControlOutput = z.output<typeof qaControlOutputSchema>;

export const qaAnswersRpc = defineRpc({
  name: QA_ANSWERS_RPC_NAME,
  input: qaControlInputSchema,
  output: qaControlOutputSchema,
});

/**
 * 系统提示词补充规范（仅 publish_qa_answer 实际附着时注入；精炼克制）。
 * 原 choices 提示词仍由 shared/choices.ts buildChoicePrompt 独立维护，本规范不改变待确认卡片语义。
 *
 * R128：按刷屏风险动态分流（纯问答答完即停不发卡；目标模式/在跑子会话/后台任务/开放需求必发卡）。
 * `scrollRisk` 为服务端实时只读事实的可选投影：未提供（undefined/null）时不输出当前态行、仍输出完整分流规则；
 * 传入对象时在规范末尾追加一行当前态提示。本函数保持纯函数，零 Node/RN 副作用。
 */
export interface QaScrollRiskState {
  /** 是否存在活跃且未暂停/未停止的目标模式 */
  goalActive?: boolean;
  /** 当前未关闭的开放需求数量 */
  openRequirementsCount?: number;
  /** 是否有在跑/等待中的子会话或后台工作 */
  hasActiveChildren?: boolean;
}

/** R128 刷屏风险确定性判定：任一事实成立即需要提示同步发卡（纯函数，零副作用）。 */
export function hasQaScrollRisk(state?: QaScrollRiskState | null): boolean {
  if (!state) return false;
  return state.goalActive === true
    || (typeof state.openRequirementsCount === "number" && state.openRequirementsCount > 0)
    || state.hasActiveChildren === true;
}

/** 实时当前态提示行：列明真实命中的中文原因；无任何原因时为纯问答请勿调用提示。 */
function buildQaScrollRiskNotice(state: QaScrollRiskState): string {
  if (!hasQaScrollRisk(state)) {
    return `当前会话状态：暂无活跃目标模式、运行中子会话或开放需求；若本轮回答完即停下等待用户、不会继续刷屏，请勿调用 ${QA_ANSWERS_TOOL}（若本回合或随后新开目标/派子会话/继续执行再调用）。`;
  }
  const reasons: string[] = [];
  if (state.goalActive === true) reasons.push("活跃目标模式");
  if (state.hasActiveChildren === true) reasons.push("运行中子会话或后台任务");
  if (typeof state.openRequirementsCount === "number" && state.openRequirementsCount > 0) {
    reasons.push(`${state.openRequirementsCount} 条开放需求`);
  }
  return `当前会话状态：存在持续执行或刷屏风险（${reasons.join(" / ")}），回答用户提问后请同步调用 ${QA_ANSWERS_TOOL}，避免答案被后续消息刷掉。`;
}

export function buildQaAnswerPrompt(toolNames: readonly string[], scrollRisk?: QaScrollRiskState | null): string | undefined {
  if (!toolNames.includes(QA_ANSWERS_TOOL)) return undefined;
  const lines = [
    QA_ANSWERS_PROMPT_HEADING,
    `1. 按刷屏风险分流是否发问答面板：当本会话处于活跃目标模式、有在跑/等待中的子会话或后台任务、有未关闭的开放需求，或回答完本条后还会继续执行多步操作/输出后续消息（可能把回答刷上去）时，面对用户明确提问、请教原理/取舍/方案对比或通过聊天批注发问，除正常回复外必须调用 \`${QA_ANSWERS_TOOL}\`，将「精炼问题 + 言简意赅、突出重点的极简 Markdown 回答」发布到「问答面板」；若为普通一问一答/咨询会话（无活跃目标、无在跑子会话/后台任务、无开放需求），且回答完这条就会停下来等用户、聊天不会继续把答案刷掉，不要调用 \`${QA_ANSWERS_TOOL}\`（避免徒增一次点「标已读」的负担）；若中途新开目标模式、派出子会话或继续多步执行，则按上条同步发卡。用户标已读后该回答会从面板移除，请确保回答自包含、简洁准确；回答只用小标题/短列表/少量加粗，避免宽表格与大段原始日志；可选 summary 给一句话核心结论、detail 放默认折叠的依据/细节（answer≤6000字）。`,
    "2. 新问答不传 answerId（程序生成 qa-N）；补充完善同一问答时传既有 answerId 原位更新并重标未读；传入不存在的 answerId 会明确报错。",
    "3. 严禁把常规派单汇报、子会话回调、执行确认等非问答内容塞入面板；严禁子会话调用（仅交互式顶层根会话可用，子会话请回报父会话/主控）。",
    "4. 回答卡只用于沉淀问答，严禁代替待确认卡（`request_user_choices`）或用于绑定 waiting 需求。",
  ];
  if (scrollRisk !== undefined && scrollRisk !== null) lines.push(buildQaScrollRiskNotice(scrollRisk));
  return lines.join("\n");
}
