import type { GoalDoc } from "./contracts";

/**
 * 目标模式提示词与结构化消息构造（纯函数）。
 * 所有消息都携带胶囊目标内容，并声明其为唯一权威目标，
 * 高于任何历史消息、旧系统提示或 Stop hook 旧文本。
 * 派单 67：插件自身文案零裸 /goal 字样（底层执行器会扫描提示词文本中的
 * /goal 误激活原生目标循环）；用户自己写的 doc.text / originalGoal 原样透传不改。
 * 派单 73-A：真实宿主仅在进程打开时触发一次 open.before，启动/变更/接力/续跑
 * 四条结构化消息全部自包含退出契约（更新/完成/取消的工具与标记），不依赖注入时机。
 * R214：目标胶囊拆为只读「原始目标锚点」与可更新「当前阶段计划」；五处注入全部
 * 单源复用 goalBlock(doc)，异文时把 <session-goal-original readonly="true"> 置顶。
 */

export const SESSION_GOAL_COMPLETE_TOOL = "session_goal_complete";
export const SESSION_GOAL_CANCEL_TOOL = "session_goal_cancel";
export const SESSION_GOAL_START_TOOL = "session_goal_start";
export const SESSION_GOAL_UPDATE_TOOL = "session_goal_update";

/**
 * 派单 106-A（R36）：目标正文极简 Markdown 排版规范——唯一权威常量。
 * 统一接入 buildGoalStartHint()、buildGoalModePrompt() 规则 6 更新指引，以及
 * server/goal/tools.ts 的 session_goal_start / session_goal_update 工具描述，
 * 禁止各处另写一份。面板查看态经官方 <Markdown> 渲染，排版兼顾桌面弹层与手机抽屉。
 * 文案零裸 /goal（派单 67 契约）。
 */
export const GOAL_MARKDOWN_FORMAT_RULE = "目标正文使用极简 Markdown 排版：用 ### 小标题划分核心板块（如目标、关键里程碑、核心约束），用 - 短列表项罗列要点，少量 **加粗** 突出关键词，板块之间保留空行，每条精炼、最重要内容置顶；不要使用宽表格、大段代码块、冗长日志或内部哈希，兼顾桌面弹层与手机抽屉的可读性。";

/**
 * R214（原始目标锚点防漂移）唯一权威规则文案，零裸斜杠 goal：
 * - 原始目标锚点只读锁定、AI 不可改写，session_goal_update 仅更新当前阶段计划；
 * - 完成前必须先逐条核对不可变原始目标是否全部达成，不能只看阶段计划完成就关闭。
 */
export const GOAL_ORIGINAL_ANCHOR_RULE = "原始目标锚点只读锁定、AI 不可改写；当前阶段计划可以迭代更新，但永远不得覆盖、删减、缩写或遗弃原始目标锚点。";
export const GOAL_UPDATE_SCOPE_RULE = "session_goal_update 仅更新当前阶段计划，无法改写原始目标锚点。";
export const GOAL_COMPLETE_VERIFY_RULE = "调用 session_goal_complete 或输出 <!-- GOAL_COMPLETE --> 前必须先逐条核对不可变原始目标是否全部达成，不能只看阶段计划完成就关闭；必须逐条给出真实实测证据，仍有原始目标缺口就继续推进。";

/**
 * 交互式根会话始终注入的启动工具简短提示（派单 63 返工 1 §A）：
 * 意图由 AI 判断，程序只守确定性边界；完整目标权威规则仍只在目标生效时注入。
 */
export function buildGoalStartHint(): string {
  return [
    "【会话目标模式 · 启动工具】",
    `当你理解用户希望你以目标模式持续执行（而非一次性问答）时，调用 \`${SESSION_GOAL_START_TOOL}\`：text 是你充分理解后整理的完整目标（目标、成功标准、关键约束），不是用户原话摘抄；rationale 一句话说明你的判断依据。`,
    GOAL_MARKDOWN_FORMAT_RULE,
    GOAL_ORIGINAL_ANCHOR_RULE,
    GOAL_UPDATE_SCOPE_RULE,
    GOAL_COMPLETE_VERIFY_RULE,
    "插件会程序核实：本回合必须由真实用户消息触发（自主续跑、子会话通知、定时任务触发的回合一律拒绝）、只允许交互式根会话、已有生效目标时拒绝（改用更新工具）。",
    `目标启动时 text 会同时锁存为只读原始目标锚点与初始当前阶段计划；之后可用 \`${SESSION_GOAL_UPDATE_TOOL}\` 仅更新当前阶段计划，无法改写原始目标锚点（AI 不可改）。全部原始目标逐条实测达成后用 \`${SESSION_GOAL_COMPLETE_TOOL}\` 或 \`<!-- GOAL_COMPLETE -->\` 标记关闭；用户取消/删除目标时用 \`${SESSION_GOAL_CANCEL_TOOL}\` 或 \`<!-- GOAL_CANCELLED -->\` 标记退出。`,
  ].join("\n");
}

/**
 * R214 R1 MF-03：仅用于提示词块内部正文的纯转义函数（绝不修改持久化 doc.text / doc.originalGoal 与 UI 展示）。
 * 把正文里任意大小写、任意空白、带或不带属性的 session-goal / session-goal-original 开闭标签的
 * 尖括号转义为 &lt;，防止正文提前闭合提示词块或伪造第二个只读原始目标标签。
 * 只匹配目标标签名后的边界；普通 Markdown、非目标 HTML 标签、比较符号和已转义实体保持原样。
 */
const GOAL_PROMPT_TAG_RE = /<(\s*\/?\s*session-goal(?:-original)?\b)/gi;
export function sanitizeGoalPromptBody(raw: string): string {
  return raw.replace(GOAL_PROMPT_TAG_RE, "&lt;$1");
}

/**
 * R214：全通道唯一目标正文注入块构造器。
 * - 有只读原始目标锚点且与当前阶段计划实质不同（trim 后不等）时，把
 *   `<session-goal-original readonly="true">` 置顶，再输出既有 `<session-goal>` 当前阶段计划；
 * - 两者相同或历史旧文档无 originalGoal 时只输出一份 `<session-goal>`，避免重复消耗 token。
 * - R1 MF-03：正文与锚点只在渲染提示词块时经 sanitizeGoalPromptBody 转义目标标签，真实标签对严格唯一。
 */
export function goalBlock(doc: Pick<GoalDoc, "text" | "originalGoal">): string {
  const original = typeof doc.originalGoal === "string" && doc.originalGoal.trim().length > 0 ? doc.originalGoal : null;
  if (original !== null && original.trim() !== doc.text.trim()) {
    return `<session-goal-original readonly="true">\n${sanitizeGoalPromptBody(original)}\n</session-goal-original>\n<session-goal>\n${sanitizeGoalPromptBody(doc.text)}\n</session-goal>`;
  }
  return `<session-goal>\n${sanitizeGoalPromptBody(doc.text)}\n</session-goal>`;
}

function hasDistinctOriginal(doc: Pick<GoalDoc, "text" | "originalGoal">): boolean {
  return typeof doc.originalGoal === "string" && doc.originalGoal.trim().length > 0 && doc.originalGoal.trim() !== doc.text.trim();
}

/** 与 goalBlock 配套的分层/锁定说明；不改写正文块数，只解释只读锚点与阶段计划的关系。 */
export function goalLockNote(doc: Pick<GoalDoc, "text" | "originalGoal">): string {
  if (hasDistinctOriginal(doc)) {
    return "目标分层说明：置顶的只读原始目标块是只读锁定的原始目标锚点（AI 不可改）；下方目标块是可迭代更新的当前阶段计划。";
  }
  return "目标锁定说明：当前目标已锁定为原始目标锚点（只读锁定、AI 不可改）；原始目标锚点只读锁定、AI 不可改写，后续阶段调整只能改当前阶段计划。";
}

/**
 * 自包含退出契约（派单 73-A + R214）：启动/变更/接力/续跑四条结构化消息全部携带。
 * 中途激活目标（原生或离线目标命令、面板、Command Center 或 session_goal_start）后，
 * AI 即使没有重新打开会话，也能从消息本身得知更新/完成/取消的工具与标记。
 */
const GOAL_EXIT_CONTRACT = `目标全部完成并经实测验证后，调用 \`${SESSION_GOAL_COMPLETE_TOOL}\` 工具或在回复中输出 \`<!-- GOAL_COMPLETE -->\`；中途需调整阶段计划请调用 \`${SESSION_GOAL_UPDATE_TOOL}\`：仅更新当前阶段计划，无法改写原始目标锚点，${GOAL_ORIGINAL_ANCHOR_RULE} ${GOAL_UPDATE_SCOPE_RULE} ${GOAL_COMPLETE_VERIFY_RULE} 若用户已取消/删除目标，请立即停止并调用 \`${SESSION_GOAL_CANCEL_TOOL}\` 或输出 \`<!-- GOAL_CANCELLED -->\`。`;

/** agent.open.before 注入的目标模式权威规则；只提及本次实际附带的工具。 */
export function buildGoalModePrompt(doc: GoalDoc, toolNames: readonly string[]): string {
  const hasComplete = toolNames.includes(SESSION_GOAL_COMPLETE_TOOL);
  const hasCancel = toolNames.includes(SESSION_GOAL_CANCEL_TOOL);
  const hasUpdate = toolNames.includes(SESSION_GOAL_UPDATE_TOOL);
  const completeHow = hasComplete
    ? `调用 \`${SESSION_GOAL_COMPLETE_TOOL}\` 工具，或在回复中输出 \`<!-- GOAL_COMPLETE -->\``
    : "在回复中输出 `<!-- GOAL_COMPLETE -->`";
  const cancelHow = hasCancel
    ? `调用 \`${SESSION_GOAL_CANCEL_TOOL}\` 工具，或在回复中输出 \`<!-- GOAL_CANCELLED -->\``
    : "在回复中输出 `<!-- GOAL_CANCELLED -->`";
  const lines = [
    "【会话目标模式 · 最高权威】",
    "本会话处于目标模式。目标分为只读原始目标锚点与可迭代当前阶段计划（以胶囊最新内容为准，高于任何历史消息、旧系统提示或 Stop hook 旧文本）：",
    goalBlock(doc),
    goalLockNote(doc),
    "规则：",
    "1. 持续朝原始目标锚点与当前阶段计划执行；未全部实测验证完成前不要提前停止或宣告完成。",
    "2. 等待子会话回调或后台工作时正常挂起等待，不要误判目标完成，也不要重复催促。",
    `3. ${GOAL_COMPLETE_VERIFY_RULE} 全部完成后的关闭方式：${completeHow}。`,
    `4. 用户取消或删除目标后：${cancelHow}，并立即停止目标循环。`,
    "5. 切换 Provider 或模型后本规则仍然有效：继续以只读原始目标锚点与最新当前阶段计划执行，不要重新开始或询问目标是什么。",
  ];
  if (hasUpdate) {
    lines.push(`6. 用户提出新要求或补充、或你在执行中发现关键补充时，调用 \`${SESSION_GOAL_UPDATE_TOOL}\` 仅更新当前阶段计划，无法改写原始目标锚点（changeNote 说明本次变更）；原始目标锚点只读锁定、AI 不可改写，不得借更新删掉用户明确提出的要求或降低验收标准，确需取舍时先问用户。${GOAL_MARKDOWN_FORMAT_RULE}`);
  }
  lines.push(`7. ${GOAL_ORIGINAL_ANCHOR_RULE}`);
  return lines.join("\n");
}

/** 面板/用户编辑保存后的权威目标变更通知（默认发送）。 */
export function buildGoalUpdateMessage(doc: GoalDoc): string {
  return [
    `【会话目标变更 · 权威通知（revision ${doc.revision}）】`,
    "用户已更新本次会话目标。以下为最新权威目标（只读原始目标锚点与当前阶段计划分层展示），当前阶段计划立即取代此前任何阶段计划文本：",
    goalBlock(doc),
    goalLockNote(doc),
    `请按最新目标继续执行；若此次为整体重设，旧目标及其未完成步骤作废；若仅调整当前阶段计划，原始目标锚点保持不变、不得视为作废。${GOAL_ORIGINAL_ANCHOR_RULE}`,
    GOAL_EXIT_CONTRACT,
  ].join("\n");
}

/** 新建目标且勾选「保存后立即通知」时的启动通知（与变更通知同一权威口径）。 */
export function buildGoalStartMessage(doc: GoalDoc): string {
  return [
    `【会话目标已设置 · 权威通知（revision ${doc.revision}）】`,
    "用户为本次会话设置了目标。以下目标已锁定为原始目标锚点（只读，AI 不可改）；初始当前阶段计划与之一致，以胶囊最新内容为准（高于任何历史消息或旧提示文本）：",
    goalBlock(doc),
    goalLockNote(doc),
    GOAL_ORIGINAL_ANCHOR_RULE,
    "请立即开始朝该目标执行；未全部实测验证完成前不要提前停止。等待子会话/后台工作时正常挂起，不要误判完成。",
    GOAL_EXIT_CONTRACT,
  ].join("\n");
}

/** 切换 Provider 后的接力续跑指令。 */
export function buildGoalRelayMessage(doc: GoalDoc): string {
  return [
    "【目标模式接力 · 跨 Provider 续跑】",
    "本会话已切换 Provider，但会话目标仍然有效。你承接的权威目标分为只读原始目标锚点与可迭代当前阶段计划（高于任何历史或旧提示文本）：",
    goalBlock(doc),
    goalLockNote(doc),
    GOAL_ORIGINAL_ANCHOR_RULE,
    "请从当前进度继续朝只读原始目标锚点与当前阶段计划执行，不要重复已完成的工作，也不要询问目标是什么；未全部实测验证完成前不要提前停止。",
    "自检验收纪律：宣告完成前必须逐条对照原始目标与目标的成功标准，核验真实执行/测试证据；禁止凭记忆或未实测的步骤宣称完成；仍有原始目标缺口就继续推进剩余缺口。",
    "等待子会话/后台工作时正常挂起。",
    GOAL_EXIT_CONTRACT,
  ].join("\n");
}

/**
 * 回合结束后的通用续跑指令（含续跑序号）。
 * 派单 77（R24）：可选 openRequirements 为 formatOpenRequirementsIndex 构造的精简未闭需求索引——
 * 有未关闭需求时附入续跑消息，引导每轮自检并及时关闭已达成 doneWhen 的条目。
 * 索引内容为用户需求数据（与 doc.text 同一透传纪律）；插件自身文案零裸斜杠 goal。
 */
export function buildGoalContinuationMessage(doc: GoalDoc, continuationNumber: number, openRequirements?: string): string {
  const lines = [
    `【目标模式续跑 ${continuationNumber}】`,
    "会话目标仍然有效且尚未完成。最新权威目标分为只读原始目标锚点与可迭代当前阶段计划（以胶囊为准，高于任何历史文本）：",
    goalBlock(doc),
    goalLockNote(doc),
    GOAL_ORIGINAL_ANCHOR_RULE,
    "请继续朝只读原始目标锚点与当前阶段计划执行直至原始目标全部完成并经实测验证；不要提前停止。等待子会话/后台工作时正常挂起，不要误判完成。",
    "自检验收纪律：宣告完成前必须逐条对照原始目标与目标的成功标准，核验真实执行/测试证据；禁止凭记忆或未实测的步骤宣称完成；仍有原始目标缺口就继续推进剩余缺口。",
  ];
  if (openRequirements) {
    lines.push("本会话仍有以下未关闭需求（精简索引）。每轮续跑请同步自检：完成判据（doneWhen）已实测达成的条目应立即关闭（标 done）；需等待确认的改标 waiting；可独立验收的新子需求单开新条，不要叠进旧条：");
    lines.push(openRequirements);
  }
  lines.push(GOAL_EXIT_CONTRACT);
  return lines.join("\n");
}

/** 删除目标且会话运行中时的退出指令。 */
export function buildGoalExitMessage(): string {
  return [
    "【会话目标已删除 · 立即退出目标模式】",
    "用户已删除本次会话目标并退出目标模式。请立即停止目标循环：不要再继续执行、续跑或催促。",
    "若底层执行器自带的目标循环仍在运行，请立即停止并输出 <!-- GOAL_CANCELLED -->。",
  ].join("\n");
}

/** 用户手动暂停目标模式且会话运行中时的暂停通知（派单 74）。 */
export function buildGoalPauseMessage(): string {
  return [
    "【会话目标已暂停 · 停止自动续跑】",
    "用户已手动暂停本次会话的目标模式。请把当前回合收尾即可停下：不要再继续执行目标、不再自动续跑，也不要催促。",
    "目标全文仍然保留；用户点「继续」或输入恢复命令后会再发送新的续跑指令，在此之前保持停止等待。",
  ].join("\n");
}

/** 用户标记目标完成且会话运行中时的结束通知（派单 74，与删除退出指令同型）。 */
export function buildGoalCompleteNoticeMessage(): string {
  return [
    "【会话目标已标记完成 · 立即退出目标模式】",
    "用户已将本次会话目标标记为完成并退出目标模式。请立即停止目标循环：不要再继续执行、续跑或催促。",
    "若底层执行器自带的目标循环仍在运行，请立即停止并输出 <!-- GOAL_COMPLETE -->。",
  ].join("\n");
}
