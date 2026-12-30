import { defineAgentTool, type AgentToolContext, type AgentToolDefinition, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  inspectRequirementWindowWaitReason,
  REQUIREMENT_ASSIGNEE_LIMIT,
  REQUIREMENT_ASSIGNEE_PATTERN,
  requirementSizeSchema,
  requirementStatusSchema,
  requirementWakeExemptSchema,
} from "../../shared/contracts.ts";
import type { ListStatusFilter, RequirementService } from "./service.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import { probeRequirementChildren } from "../goal/remote-probe.ts";

export const REQUIREMENT_LIST_TOOL = "requirement_list";
export const REQUIREMENT_UPSERT_TOOL = "requirement_upsert";

/**
 * 只为本次打开实际可用的工具生成提示词：被宿主策略禁用的工具绝不出现在提示词里，
 * 没有可用工具就没有提示词。
 */
export function buildRequirementChecklistPrompt(toolNames: readonly string[]): string | undefined {
  const hasList = toolNames.includes(REQUIREMENT_LIST_TOOL);
  const hasUpsert = toolNames.includes(REQUIREMENT_UPSERT_TOOL);
  if (!hasList && !hasUpsert) return undefined;
  const lines = ["【需求清单工具规范】"];
  let step = 1;
  if (hasUpsert) {
    // R245：三端同义对齐——blockedBy 仅限已查代码的真实文件/接口强依赖；终审/发版临界有空闲主机须立即独立克隆/worktree+新分支并行开工下一批（用新 batch 区分，合入前对齐最新 main），严禁为等发版挂 blockedBy 干等。以下为既有预算内精简定稿。
    // R245 × R248：保留真实文件/接口强依赖、空闲主机独立克隆/worktree+新分支并行开工下一批与三端同义规范；
    // 第 1 条同步「title/doneWhen/changeNote写用户大白话并用**关键词**突出1-2词」，压缩重复虚词后严守既有字符预算。
    lines.push(`${step++}. 按用户目标建条：同一件事只建1条，第一时间${REQUIREMENT_UPSERT_TOOL}；单独上线验收doneWhen写具体版本不写最新版；size(small/medium/large)、remaining；单仓可写边界优先于功能归类，1 条需求只归属单个仓库/可写边界，单 area严禁跨仓拼串、严禁跨仓合并，双会话写覆盖；先查代码：blockedBy仅限已查代码的真实文件/接口强依赖；evidence改同一处代码，前批终审/发版/上线禁写成blockedBy干等；title/doneWhen/changeNote写用户大白话并用**关键词**突出1-2词`);
    lines.push(`${step++}. 合并覆写detail/changeNote，不要重复建条；改doneWhen；撤销cancelled`);
    lines.push(`${step++}. 没动手就是 pending；需用户操作/线下配合/拍板/补信息：先request_user_choices发待确认卡再标waiting+changeNote，勿挂in_progress，严禁只聊天；纯外部自动等待无需用户操作保持in_progress+remaining写明进度，勿标waiting；达标当轮即标done+changeNote，禁攒到最后再关；userPriority:true+userPriorityReason；等合适时机标wakeExempt:umbrella/window_wait；windowWaitReason≤12字任务收尾、等你下班；等别的需求用blockedBy，等外部窗口在归档/挂门铃同轮标window_wait`);
    lines.push(`${step++}. 立即并行开始不叠在大需求分支上；大需求先定设计再拆分；同主会话同仓/同功能多个小需求优先合并进同一子会话与同一 batch 一起开发、测试、审查并同批发版；跨仓并行；原会话已进终审/发版临界不中途加塞，有空闲主机基于已过审提交开独立克隆/worktree+新分支并行开工下一批（新batch合入前对齐最新main）；大需求不与紧急小修复混批`);
    lines.push(`${step++}. 同一件事或须一起验收→合并成一项，mergedInto保留双方原话与全部要求，未更新目标detail拒；清空mergedInto可拆回原状态；仅同仓/无跨仓冲突可合并，被并入项只能传id与mergedInto；area标单仓/可写边界，batch标同次发版`);
    lines.push(`${step++}. 同batch一起开发测试发版，各自验收关闭；跨size/area不得混批→同时开发，先完成先发新项进当前批；紧接下一版sameArea（含status/assignees）合并/编批/分开`);
  }
  if (hasList) {
    lines.push(`${step++}. 实质改造/长会话恢复/阶段验收或子任务回报后及准备宣告全部完成前，先调 \`${REQUIREMENT_LIST_TOOL}\` 核对（全文 \`includeDetail:true\`，指定编号 \`ids\`）；已有满足条件条目未关闭当轮同步更新；openIds 非空就继续或说明阻塞/取舍。`);
  }
  if (hasUpsert) {
    lines.push(`${step++}. nudges：顺序→跨仓并行/同仓有空机即并行下一批，否则暂不开工；分批提醒→清空/拆出/先完成先发；同仓并发→同batch报/隔离；还剩几项、刚关闭哪项、下一个关闭哪项、next。更小pending无暂不开工原因禁改in_progress；batch/area混批拒；upsert传assignees`);
  } else {
    lines.push(`${step++}. 收到 \`nudges\` 或 \`<session-requirements-open>\` 后逐条办：分批提醒→清空/拆出冲突项，先完成先发；有空闲主机立即独立克隆/worktree+新分支并行开工下一批（新batch）；其余当轮推进或说明阻塞。`);
  }
  return lines.join("\n");
}

export interface RequirementToolInjectionRequest {
  background: boolean;
  purpose: string;
  labels?: Readonly<Record<string, unknown>> | null;
}

/** 仅交互式根会话注入：后台会话、非交互用途、含父会话标签的子会话一律不注入。 */
export function shouldInjectRequirementTools(request: RequirementToolInjectionRequest): boolean {
  if (request.background || request.purpose !== "interactive") return false;
  const parentLabel = request.labels?.["paseo.parent-agent-id"];
  return !(typeof parentLabel === "string" && parentLabel.trim().length > 0);
}

function errorResult(error: unknown): AgentToolResult {
  // R2-G5-03：工具错误与面板展示统一经唯一脱敏入口（REQ-15）。
  const message = sanitizeText(error);
  return {
    text: JSON.stringify({ ok: false, error: message }),
    structuredContent: { ok: false, error: message },
    isError: true,
  };
}

function successResult(payload: Record<string, unknown>): AgentToolResult {
  return { text: JSON.stringify(payload), structuredContent: payload };
}

const listInputSchema = z.object({
  status: z.enum(["all", "open", "pending", "in_progress", "waiting", "done", "cancelled"]).optional()
    .describe("状态筛选，默认 all；open 返回 pending、in_progress 与 waiting"),
  includeDetail: z.boolean().optional()
    .describe("是否返回 detail 全文，默认 false（精简回显，不含 detail）"),
  ids: z.array(z.string().trim().min(1).max(32)).max(50).optional()
    .describe("精确筛选指定需求编号（最多 50 个），可与 status 叠加"),
}).strict();

const upsertInputSchema = z.object({
  items: z.array(z.object({
    id: z.string().trim().min(1).max(32).optional().describe("已有需求编号（R1、R2...）；新增不传，更新必传且必须已存在"),
    title: z.string().trim().min(1).max(160).optional().describe("需求短标题；新增必填。面向用户：站在用户角度用大白话写清要解决什么问题，并用 **关键词** 突出 1–2 个核心词（禁整句加粗，禁堆仓库缩写、文件名、函数名、会话 ID 或提交哈希）"),
    detail: z.string().max(4000).optional().describe("最新合并要求正文；更新时直接覆写旧内容，清除过时假设；可独立验收的新子需求请单开新条，不要持续叠进旧条"),
    status: requirementStatusSchema.optional().describe("pending/in_progress/waiting/done/cancelled；新增默认 pending，开工标 in_progress；需用户操作、线下配合（切换代理节点、登录账号、改本机配置、真机核验）、拍板或补充信息：先调用 request_user_choices 发待确认卡片，再当轮改标 waiting（可传 waitingCardId 精准绑定；省略时自动绑定最新创建的活跃待确认卡，多卡并行建议显式传入）并在 changeNote 写清事项，严禁只聊天文字提醒；纯外部自动等待无需用户操作保持 in_progress 并在 remaining 写明进度、勿标 waiting；单项完成验收即当轮标 done，撤销只能传 cancelled"),
    waitingCardId: z.string().trim().min(1).max(64).optional().describe("可选精准绑定：waiting 需求绑定的活跃待确认卡片 cardId（须正式当前活跃，或当前回合未撤回的 staged 草稿；上一轮陈旧 staged 草稿不参与；新设 waiting 前先调用 request_user_choices 发待确认卡；省略时自动绑定最新创建的活跃待确认卡（同 createdAt 优先当轮 staged），多卡并行建议显式传入以免绑错；绑定卡撤回/提交/过期时守卫只认正式活跃卡并按绑定精确唤醒；离开 waiting 自动清除）"),
    changeNote: z.string().trim().max(300).optional().describe("面向用户的最新进展说明（≤300 字；卡片展开直接展示给用户，而非仅给 AI 核对）：站在用户视角用大白话写清做到哪一步，可用 **关键词** 突出 1–3 个关键进展；禁堆内部术语、函数名或哈希。历史仍记入需求账本供追溯"),
    doneWhen: z.string().max(300).optional().describe("面向用户的完成标准（卡片展开展示；新增强烈建议填写）：用大白话写清达到什么用户可见结果即完成，可用 **关键词** 突出 1–2 个关键词；实测达成即完成并当轮标 done；传空串或纯空白清空该字段；staleTurns 由服务端维护禁止传入"),
    size: requirementSizeSchema.optional().describe("剩余工作量大小：small/medium/large，表示还差多少，可随进展改小或改大；未填按 medium 排序"),
    remaining: z.string().trim().max(120).optional().describe("还差什么，一句话 ≤120 字；传空串或纯空白清除该字段"),
    blockedBy: z.array(z.object({
      id: z.string().trim().min(1).max(32).describe("在等的需求编号（必须存在、未关闭且不能是自身）"),
      evidence: z.string().trim().min(1).max(200).describe("等待依据（必填 ≤200 字）：写具体代码位置、接口或“改同一处代码：<文件>”；须先查代码再填"),
    }).strict()).optional().describe("在等的需求及依据 [{id,evidence}]；evidence 必填；传 [] 清空；被等需求 done/cancelled 后程序自动移除对应项"),
    userPriority: z.boolean().optional().describe("仅用户明确要求优先时设 true，且必须同时提供 userPriorityReason；传 false 取消优先并清除理由"),
    userPriorityReason: z.string().trim().max(300).optional().describe("用户明确要求优先的原话要点（userPriority:true 时必填）"),
    area: z.string().trim().max(80).optional().describe("所属单个代码仓/可写边界短文本（≤80 字；单仓限制：1 条需求只归属单个仓库/可写边界，严禁跨仓拼串与跨仓合并以防双会话写覆盖，支持 session-workbench/qa、C++ 等单仓子模块命名）；比较忽略大小写与首尾空格；新增带 area、首次填写或改仓（归一化不同）时返回新 area 未完成项 sameArea（含 status 与 assignees，≤5 条），重复相同 area 不触发不刷屏；空串清除"),
    batch: z.string().trim().max(80).optional().describe("批次名短文本（≤80 字）：同主会话同仓/同功能多个小需求用同一 batch 关联进同一子会话，一起开发、测试、审查并同批发版、各自验收关闭；跨仓并行/原会话终审临界/大需求不与紧急小修复混批属例外；跨 size 或不同非空 area 不得混批；同批绝不改变按剩余工作量的排序；空串清除"),
    mergedInto: z.string().trim().max(32).nullable().optional().describe("把本条并入目标需求编号：仅同仓/无跨仓冲突可合并；被并入项与目标项均填非空 area 且归一化后不同（分属不同仓库/模块）时严禁跨仓合并以防双会话写覆盖，整批拒绝。同一件事或须一起验收才合并，双方原话与全部要求保留；目标须未关闭/非自身/未被并入/不成环，且必须同一批用目标条目的 detail（和 doneWhen）写成合并后完整要求，否则整批拒绝。被并入项存储 status=cancelled+mergedInto、原文历史保留、不可再改：被并入项只能传 id 与 mergedInto，勿同时传 changeNote/batch 等其它字段，合并说明写在目标条 changeNote。传空串或 null 拆回并恢复原状态：原为 waiting 时拆回须仍有正式活跃待确认卡（只认 activeChoiceCardIds，旧绑定活跃则精确恢复，失效则整批拒绝），可同时传 status 或 waitingCardId 显式改状态/改绑"),
    assignees: z.array(z.string().trim().regex(REQUIREMENT_ASSIGNEE_PATTERN, "assignees 每项必须是完整 UUID 的会话 agentId"))
      .max(50)
      .superRefine((list, ctx) => {
        // r2-9：协议错误文案与服务端/描述一致——上限按去重后计数；原始数组另设 50 上限防滥用。
        const unique = new Set(list.map(id => id.trim().toLowerCase()).filter(Boolean));
        if (unique.size > REQUIREMENT_ASSIGNEE_LIMIT) {
          ctx.addIssue({ code: "custom", message: `assignees 去重后最多 ${REQUIREMENT_ASSIGNEE_LIMIT} 个会话 agentId（当前 ${unique.size} 个）` });
        }
      })
      .optional().describe("把运行中的子会话登记到本条未关闭需求：完整 UUID 的会话 agentId 数组，去重后上限 10，整体覆写（不是追加），传 [] 清空；只要在任意需求登记过（含已关闭/已并入）就绝不回退旧标签，只覆盖仍未关闭且登记它的需求，会话结束后不再算有人在做"),
    wakeExempt: requirementWakeExemptSchema.nullable().optional().describe("显式免催派豁免（确定性字段，不猜标题）：\"umbrella\"=总括父需求，\"window_wait\"=等合适时机（可配 windowWaitReason 短原因，如任务收尾、等你下班）；带豁免的需求不计入空着需求防遗忘催派，也不触发顺序误催；传 null 清除豁免并连带清除原因；旧数据缺省未豁免"),
    windowWaitReason: z.string().superRefine((value, ctx) => {
      const inspected = inspectRequirementWindowWaitReason(value);
      if (inspected.kind === "error") ctx.addIssue({ code: "custom", message: inspected.message });
    }).nullable().optional().describe("windowWaitReason：等合适时机（wakeExempt:\"window_wait\"）的可选短原因，去首尾空白后最多 12 个用户可见字符（中英文都算 1 个，禁止换行），要短，如\"任务收尾\"\"等你下班\"；仅 wakeExempt 为 window_wait 时有效，没有 window_wait 却传非空原因整批拒绝零落盘；超长整批拒绝并报上限 12 与实际长度，绝不截断；未传保留原值，传空串、纯空白或 null 清除原因；清除豁免或改为 umbrella 时自动一并清除原因"),
  }).strict()).min(1).max(50).describe("1–50 条；整批校验、一次落盘，任一条非法则整批拒绝"),
}).strict();

export function createRequirementTools(
  ensureService: () => Promise<RequirementService>,
  /** R225 S-C1: 0.23.0+ long-lived server.paseo; async probes must never retain the RPC/agent-call scoped context. */
  getServicePaseo: () => AgentToolContext["paseo"],
): AgentToolDefinition[] {
  const listTool = defineAgentTool({
    name: REQUIREMENT_LIST_TOOL,
    title: "读取需求清单",
    description:
      "只读列出本会话需求清单：summary 统计（merged 单列已并入，不计完成/取消）、openIds 未完成编号（按剩余工作量顺序）、next 下一个该关闭、按同一排序的 items（精简含 assignees、waitingCardId、wakeExempt、windowWaitReason，无 detail）与最多 3 条可执行 nudges（顺序提醒、分批提醒、同仓并发防覆盖提醒、依赖已解除、缺 doneWhen）；已并入项收在已关闭区并带 mergedInto，includeDetail 可查原文/判据/历史。开始实质改造、长会话恢复、阶段验收或子任务回报后、以及宣告全部完成前先调用核对。默认精简（不含 detail）；需要全文传 includeDetail:true；精确拉取指定编号传 ids（最多 50 个）。收到 nudges 第一时间处理：顺序提醒→同仓有空闲主机立即基于已过审提交开独立克隆/worktree+新分支并行开工下一批（新batch区分，合入前对齐最新main），勿挂blockedBy干等发版；blockedBy仅限已查代码的真实文件/接口强依赖，严禁把前批终审/发版/上线写成blockedBy干等；分批提醒须将更小或独立模块的需求清空/拆出该 batch，先完成先发版关闭；同仓并发提醒仅同 batch 或双方均未设 batch 时报（跨批并行不误报），同批冲突优先合并同一子会话，确需并行须确认独立 worktree 与分支隔离。",
    input: listInputSchema,
    async execute(input, context) {
      try {
        const service = await ensureService();
        const result = await service.list(context.agent.id, (input.status ?? "all") as ListStatusFilter, {
          includeDetail: input.includeDetail,
          ids: input.ids,
        });
        return successResult({ ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  });

  const upsertTool = defineAgentTool({
    name: REQUIREMENT_UPSERT_TOOL,
    title: "登记、更新与同步需求状态",
    description:
      "登记/更新需求并同步状态（pending→in_progress→waiting/done/cancelled，1–50条，整批校验落盘）。单仓可写边界优先于功能归类：1 条需求只归属单个仓库/可写边界；单 area，严禁跨仓拼串、严禁跨仓合并，防双会话写覆盖；跨仓分条。title/doneWhen/changeNote写用户大白话并用**关键词**突出1-2词；新增不传id，title+doneWhen必填；按用户目标建条，同一件事只建1条；拆到可单独上线验收，doneWhen写具体版本，标size与remaining；先查代码blockedBy仅限已查代码的真实文件/接口强依赖（[{id,evidence}]evidence必填≤200字），严禁把前批终审/发版/上线写成blockedBy干等。更新传原id覆写detail，doneWhen空串清空。没动手就是 pending；需用户操作、线下配合、拍板、补信息，必须先发待确认卡片：调用 request_user_choices 发卡后再标 waiting，严禁只聊天文字提醒，不要继续挂着 in_progress；纯外部自动等待无需用户操作保持 in_progress 并在 remaining 写明进度、勿标 waiting。waitingCardId可选：活跃卡或当轮未撤回staged草稿；省略时自动绑定最新创建的活跃待确认卡，多卡并行建议显式传入以免绑错。总括/等合适时机传wakeExempt:\"umbrella\"|\"window_wait\"，null清；填windowWaitReason≤12字(任务收尾/等你下班)，超长整批拒，清空豁免连带清，空串/null清。单项需求完成并验收确认后必须在当轮立即标为 done，不要攒到全部完成再关闭；撤销→cancelled。立即并行不叠大需求分支；大需求先设计再拆分；同主会话同仓/同功能小需求优先合并进同一子会话与同 batch 一起开发测试并同批发版；终审/发版临界不中途加塞，有空闲主机基于已过审提交开独立克隆/worktree+新分支并行开工下一批（新batch合入前对齐最新main）；大需求不与紧急小修复混批。同件事/须一起验收→合并成一项：传mergedInto保留双方原话与全部要求，同批用目标detail+doneWhen写全（未更新detail拒）；仅同仓/无跨仓冲突可合并，被并入项只能传id与mergedInto，合并说明写目标条changeNote；被并入项不可改，清空mergedInto拆回原状态。area标单仓/可写边界、batch标同次发版：同batch一起开发测试发版、各自验收关闭；大小悬殊/不同非空area不得同batch→同时开发先完成先发；新项进当前批，紧接下一版；改仓/首填触发sameArea（含status/assignees）。assignees：在办子会话完整UUID数组（去重≤10、整体覆写、[]清空），登记后忽略旧标签，会话结束不算在做。硬约束（整批拒、零落盘）：①改in_progress时更小可推进pending无有效「暂不开工：原因」→拒；同批开工/写原因/userPriority:true放行。②显式设batch/area新成大小悬殊（small+large）或跨area混批→拒；旧混批不拒。③新设/新增/拆回waiting无活跃卡或waitingCardId非活跃→拒；先发卡再标waiting，或改绑/改in_progress/pending；旧waiting仅改其它字段不拒。返回精简items（含assignees、waitingCardId、wakeExempt、windowWaitReason，无detail）、summary（merged单列）、openIds、next与最多3条nudges；同area未完项另回sameArea（≤5条）；收到即办：分批提醒→清空/拆出更小或独立模块先完成先发；同仓并发提醒仅同 batch 或双方均未设 batch 时报，合并同一子会话或确认独立worktree与分支隔离。",
    input: upsertInputSchema,
    async execute(input, context) {
      try {
        const service = await ensureService();
        const probePaseo = getServicePaseo();
        // r3-3：不在锁外预检/预探查；把探查回调交给 service，在 per-agent 串行写事务内基于最终结果按需取新鲜观察。
        // 仍满足 r2-1：无开工目标、无 UUID 暂不开工引用或目标 userPriority 时零探查 RPC。
        const result = await service.upsert(context.agent.id, input.items, {
          probeGuardObservation: () => probeRequirementChildren(probePaseo, context.agent.id),
        });
        return successResult({ ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  });

  return [listTool, upsertTool];
}
