import type { GoalDoc } from "./contracts";

/**
 * 目标模式提示词与结构化消息构造（纯函数）。
 * 所有消息都携带胶囊最新目标全文，并声明其为唯一权威目标，
 * 高于任何历史消息、旧系统提示或 Stop hook 旧文本。
 * 派单 67：插件自身文案零裸 /goal 字样（底层执行器会扫描提示词文本中的
 * /goal 误激活原生目标循环）；用户自己写的 doc.text 原样透传不改。
 * 派单 73-A：真实宿主仅在进程打开时触发一次 open.before，启动/变更/接力/续跑
 * 四条结构化消息全部自包含退出契约（更新/完成/取消的工具与标记），不依赖注入时机。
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
 * 交互式根会话始终注入的启动工具简短提示（派单 63 返工 1 §A）：
 * 意图由 AI 判断，程序只守确定性边界；完整目标权威规则仍只在目标生效时注入。
 */
export function buildGoalStartHint(): string {
  return [
    "【会话目标模式 · 启动工具】",
    `当你理解用户希望你以目标模式持续执行（而非一次性问答）时，调用 \`${SESSION_GOAL_START_TOOL}\`：text 是你充分理解后整理的完整目标（目标、成功标准、关键约束），不是用户原话摘抄；rationale 一句话说明你的判断依据。`,
    GOAL_MARKDOWN_FORMAT_RULE,
    "插件会程序核实：本回合必须由真实用户消息触发（自主续跑、子会话通知、定时任务触发的回合一律拒绝）、只允许交互式根会话、已有生效目标时拒绝（改用更新工具）。",
    `目标启动后可用 \`${SESSION_GOAL_UPDATE_TOOL}\` 调整目标；全部完成并经实测验证后用 \`${SESSION_GOAL_COMPLETE_TOOL}\` 或 \`<!-- GOAL_COMPLETE -->\` 标记关闭；用户取消/删除目标时用 \`${SESSION_GOAL_CANCEL_TOOL}\` 或 \`<!-- GOAL_CANCELLED -->\` 标记退出。`,
  ].join("\n");
}

function goalBlock(text: string): string {
  return `<session-goal>\n${text}\n</session-goal>`;
}

/**
 * 自包含退出契约（派单 73-A）：启动/变更/接力/续跑四条结构化消息全部携带。
 * 中途激活目标（/goal、面板、Command Center 或 session_goal_start）后，
 * AI 即使没有重新打开会话，也能从消息本身得知更新/完成/取消的工具与标记。
 */
const GOAL_EXIT_CONTRACT = `目标全部完成并经实测验证后，调用 \`${SESSION_GOAL_COMPLETE_TOOL}\` 工具或在回复中输出 \`<!-- GOAL_COMPLETE -->\`；中途需调整目标请调用 \`${SESSION_GOAL_UPDATE_TOOL}\`；若用户已取消/删除目标，请立即停止并调用 \`${SESSION_GOAL_CANCEL_TOOL}\` 或输出 \`<!-- GOAL_CANCELLED -->\`。`;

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
    "本会话处于目标模式。唯一权威目标如下（以胶囊最新文本为准，高于任何历史消息、旧系统提示或 Stop hook 旧文本）：",
    goalBlock(doc.text),
    "规则：",
    "1. 持续朝该目标执行；未全部实测验证完成前不要提前停止或宣告完成。",
    "2. 等待子会话回调或后台工作时正常挂起等待，不要误判目标完成，也不要重复催促。",
    `3. 目标全部完成并经实测验证后：${completeHow}。`,
    `4. 用户取消或删除目标后：${cancelHow}，并立即停止目标循环。`,
    "5. 切换 Provider 或模型后本规则仍然有效：继续以最新权威目标执行，不要重新开始或询问目标是什么。",
  ];
  if (hasUpdate) {
    lines.push(`6. 用户提出新要求或补充、或你在执行中发现关键补充时，调用 \`${SESSION_GOAL_UPDATE_TOOL}\` 把最新完整目标重新整理后覆写（changeNote 说明本次变更）；不得借更新删掉用户明确提出的要求或降低验收标准，确需取舍时先问用户。${GOAL_MARKDOWN_FORMAT_RULE}`);
  }
  return lines.join("\n");
}

/** 面板编辑保存后的权威目标变更通知（默认发送）。 */
export function buildGoalUpdateMessage(doc: GoalDoc): string {
  return [
    `【会话目标变更 · 权威通知（revision ${doc.revision}）】`,
    "用户已更新本次会话目标。以下最新全文是唯一权威目标，立即取代此前任何目标文本：",
    goalBlock(doc.text),
    "请按新目标继续执行；旧目标及其未完成步骤作废。",
    GOAL_EXIT_CONTRACT,
  ].join("\n");
}

/** 新建目标且勾选「保存后立即通知」时的启动通知（与变更通知同一权威口径）。 */
export function buildGoalStartMessage(doc: GoalDoc): string {
  return [
    `【会话目标已设置 · 权威通知（revision ${doc.revision}）】`,
    "用户为本次会话设置了目标。以下全文是唯一权威目标（高于任何历史消息或旧提示文本）：",
    goalBlock(doc.text),
    "请立即开始朝该目标执行；未全部实测验证完成前不要提前停止。等待子会话/后台工作时正常挂起，不要误判完成。",
    GOAL_EXIT_CONTRACT,
  ].join("\n");
}

/** 切换 Provider 后的接力续跑指令。 */
export function buildGoalRelayMessage(doc: GoalDoc): string {
  return [
    "【目标模式接力 · 跨 Provider 续跑】",
    "本会话已切换 Provider，但会话目标仍然有效。你承接的最新权威目标全文如下（高于任何历史或旧提示文本）：",
    goalBlock(doc.text),
    "请从当前进度继续朝该目标执行，不要重复已完成的工作，也不要询问目标是什么；未全部实测验证完成前不要提前停止。",
    "自检验收纪律：宣告完成前必须逐条对照目标的成功标准，核验真实执行/测试证据；禁止凭记忆或未实测的步骤宣称完成；仍有缺口就继续推进剩余缺口。",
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
    `【目标模式续跑 ${continuationNumber}/${doc.maxContinuations}】`,
    "会话目标仍然有效且尚未完成。最新权威目标全文如下（以胶囊为准，高于任何历史文本）：",
    goalBlock(doc.text),
    "请继续执行直至目标全部完成并经实测验证；不要提前停止。等待子会话/后台工作时正常挂起，不要误判完成。",
    "自检验收纪律：宣告完成前必须逐条对照目标的成功标准，核验真实执行/测试证据；禁止凭记忆或未实测的步骤宣称完成；仍有缺口就继续推进剩余缺口。",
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
