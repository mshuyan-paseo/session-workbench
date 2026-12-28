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
import { isRequirementLeaseToolError, type LeaseErrorPayload } from "./lease-errors.ts";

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
    lines.push(`${step++}. 第一时间${REQUIREMENT_UPSERT_TOOL}建条：单独上线验收，doneWhen写具体版本、不写最新版；size(small/medium/large)、remaining；先查代码，blockedBy evidence位置/接口/改同一处代码`);
    lines.push(`${step++}. id合并覆写detail、changeNote清假设，不要重复建条；doneWhen变更新；撤销cancelled`);
    lines.push(`${step++}. 没动手就是 pending；开工标in_progress；需用户操作/线下配合/拍板/补信息：先request_user_choices发待确认卡再标waiting+changeNote，勿挂in_progress，严禁只聊天；纯外部自动等待无需用户操作保持in_progress+remaining写明进度，勿标waiting；达标当轮即标done+changeNote，禁攒到最后再关；优先→userPriority:true+userPriorityReason；总括/等合适时机标wakeExempt:"umbrella"/"window_wait"免空着催派；后者windowWaitReason≤8字如任务收尾、等你下班`);
    lines.push(`${step++}. 立即并行开始不叠在大需求分支上；大需求先定设计再拆分；同插件并行开发、逐个发版`);
    lines.push(`${step++}. 同一件事或须一起验收→合并成一项，mergedInto保留双方原话与全部要求，未更新目标detail拒；清空mergedInto可拆回原状态；area标插件/模块，batch标同次发版`);
    lines.push(`${step++}. 同batch一起开发测试发版，各自验收关闭；跨size/area不得混批→同时开发，先完成先发。新项进当前批；末次发版紧接下一版。新增/首填area看sameArea合并/编批/分开`);
  }
  if (hasList) {
    lines.push(`${step++}. 实质改造/长会话恢复/阶段验收或子任务回报后及准备宣告全部完成前，先调 \`${REQUIREMENT_LIST_TOOL}\` 核对（全文 \`includeDetail:true\`，指定编号 \`ids\`）；已有满足条件条目未关闭当轮同步更新；openIds 非空就继续或说明阻塞/取舍。`);
  }
  if (hasUpsert) {
    lines.push(`${step++}. nudges：顺序→并行或changeNote「暂不开工：原因」；分批提醒→清空/拆出/先完成先发；解阻开工；缺判据补；达标关。还剩几项、刚关闭哪项、下一个关闭哪项、next。硬约束更小可推进pending无暂不开工原因禁改in_progress；batch/area混批拒；${REQUIREMENT_UPSERT_TOOL}传id+assignees，旧标签失效`);
  } else {
    lines.push(`${step++}. 收到 \`nudges\` 或 \`<session-requirements-open>\` 后逐条办：分批提醒→清空/拆出冲突项，先完成先发；其余当轮推进或说明阻塞。`);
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

/** V14 P1-09：租约拒绝的结构化安全投影；旧普通校验错误仍走 errorResult 字符串形态。 */
function leaseErrorResult(payload: LeaseErrorPayload): AgentToolResult {
  return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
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
    title: z.string().trim().min(1).max(160).optional().describe("需求短标题；新增必填"),
    detail: z.string().max(4000).optional().describe("最新合并要求正文；更新时直接覆写旧内容，清除过时假设；可独立验收的新子需求请单开新条，不要持续叠进旧条"),
    status: requirementStatusSchema.optional().describe("pending/in_progress/waiting/done/cancelled；新增默认 pending，开工标 in_progress；需用户操作、线下配合（切换代理节点、登录账号、改本机配置、真机核验）、拍板或补充信息：先调用 request_user_choices 发待确认卡片，再当轮改标 waiting（可传 waitingCardId 精准绑定；省略时自动绑定最新创建的活跃待确认卡，多卡并行建议显式传入）并在 changeNote 写清事项，严禁只聊天文字提醒；纯外部自动等待无需用户操作保持 in_progress 并在 remaining 写明进度、勿标 waiting；单项完成验收即当轮标 done，撤销只能传 cancelled"),
    waitingCardId: z.string().trim().min(1).max(64).optional().describe("可选精准绑定：waiting 需求绑定的活跃待确认卡片 cardId（须当前活跃；新设 waiting 前先调用 request_user_choices 发待确认卡；省略时自动绑定最新创建的活跃待确认卡，多卡并行建议显式传入以免绑错；绑定卡撤回/提交/过期时守卫按绑定精确唤醒；离开 waiting 自动清除）"),
    changeNote: z.string().trim().max(300).optional().describe("本次变更说明（保留在需求账本历史中供 AI 核对）"),
    doneWhen: z.string().max(300).optional().describe("一句话完成判据：实测达成什么即标 done；新增强烈建议填写；传空串或纯空白清空该字段；staleTurns 由服务端维护禁止传入"),
    size: requirementSizeSchema.optional().describe("剩余工作量大小：small/medium/large，表示还差多少，可随进展改小或改大；未填按 medium 排序"),
    remaining: z.string().trim().max(120).optional().describe("还差什么，一句话 ≤120 字；传空串或纯空白清除该字段"),
    blockedBy: z.array(z.object({
      id: z.string().trim().min(1).max(32).describe("在等的需求编号（必须存在、未关闭且不能是自身）"),
      evidence: z.string().trim().min(1).max(200).describe("等待依据（必填 ≤200 字）：写具体代码位置、接口或“改同一处代码：<文件>”；须先查代码再填"),
    }).strict()).optional().describe("在等的需求及依据 [{id,evidence}]；evidence 必填；传 [] 清空；被等需求 done/cancelled 后程序自动移除对应项"),
    userPriority: z.boolean().optional().describe("仅用户明确要求优先时设 true，且必须同时提供 userPriorityReason；传 false 取消优先并清除理由"),
    userPriorityReason: z.string().trim().max(300).optional().describe("用户明确要求优先的原话要点（userPriority:true 时必填）"),
    area: z.string().trim().max(80).optional().describe("所属插件或模块短文本（≤80 字）；比较忽略大小写与首尾空格；新增或首次填写时返回同 area 未完成项 sameArea，空串清除"),
    // 返工 #1 M9：不再由 zod 用旧字符串错误抢先拒绝非法/清空 domain；统一交纯规划器输出完整结构化码
    // （已绑定清空/改写→LEASE_BINDING_IMMUTABLE；非法/未登记/空白→LEASE_DOMAIN_INVALID），仍整批零写。
    domain: z.union([z.string(), z.null()]).optional().describe("V14 受管功能域（如 qa-panel）：只对已入列的 area/仓生效；新建入列 area 条目必须显式声明，缺失整批拒绝 DOMAIN_REQUIRED；旧条目可不传按旧行为；一旦绑定不可改写或清除（清空/改写 LEASE_BINDING_IMMUTABLE，非法 LEASE_DOMAIN_INVALID）。程序据此申请跨主机租约，第二个负责会话会被 LEASE_HELD_BY_ACTIVE_WRITER 整批拒绝，须把新要求转给持有者"),
    batch: z.string().trim().max(80).optional().describe("批次名短文本（≤80 字）：同批表示同一次发版、一起开发测试发版但各自验收关闭；同批绝不改变按剩余工作量的排序；空串清除"),
    mergedInto: z.string().trim().max(32).nullable().optional().describe("把本条并入目标需求编号：同一件事或须一起验收才合并，双方原话与全部要求保留；目标须未关闭/非自身/未被并入/不成环，且必须同一批用目标条目的 detail（和 doneWhen）写成合并后完整要求，否则整批拒绝。被并入项存储 status=cancelled+mergedInto、原文历史保留、不可再改；传空串或 null 拆回并恢复原状态：原为 waiting 时拆回须仍有活跃待确认卡（旧绑定活跃则精确恢复，失效则整批拒绝），可同时传 status 或 waitingCardId 显式改状态/改绑"),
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
    }).nullable().optional().describe("windowWaitReason：等合适时机（wakeExempt:\"window_wait\"）的可选短原因，去首尾空白后最多 8 个用户可见字符（中英文都算 1 个，禁止换行），要短，如\"任务收尾\"\"等你下班\"；仅 wakeExempt 为 window_wait 时有效，没有 window_wait 却传非空原因整批拒绝零落盘；超长整批拒绝并报上限 8 与实际长度，绝不截断；未传保留原值，传空串、纯空白或 null 清除原因；清除豁免或改为 umbrella 时自动一并清除原因"),
  }).strict()).min(1).max(50).describe("1–50 条；整批校验、一次落盘，任一条非法则整批拒绝"),
}).strict();

export function createRequirementTools(
  ensureService: (paseo: AgentToolContext["paseo"]) => Promise<RequirementService>,
): AgentToolDefinition[] {
  const listTool = defineAgentTool({
    name: REQUIREMENT_LIST_TOOL,
    title: "读取需求清单",
    description:
      "只读列出本会话需求清单：summary 统计（merged 单列已并入，不计完成/取消）、openIds 未完成编号（按剩余工作量顺序）、next 下一个该关闭、按同一排序的 items（精简含 assignees、waitingCardId、wakeExempt、windowWaitReason，无 detail）与最多 3 条可执行 nudges（顺序提醒、分批提醒、依赖已解除、缺 doneWhen）；已并入项收在已关闭区并带 mergedInto，includeDetail 可查原文/判据/历史。开始实质改造、长会话恢复、阶段验收或子任务回报后、以及宣告全部完成前先调用核对。默认精简（不含 detail）；需要全文传 includeDetail: true；精确拉取指定编号传 ids（最多 50 个）。收到 nudges 第一时间处理：分批提醒须将更小或独立模块的需求清空/拆出该 batch，先完成先发版关闭。",
    input: listInputSchema,
    async execute(input, context) {
      try {
        const service = await ensureService(context.paseo);
        const result = await service.list(context.agent.id, (input.status ?? "all") as ListStatusFilter, {
          includeDetail: input.includeDetail,
          ids: input.ids,
        });
        return successResult({ ...result });
      } catch (error) {
        if (isRequirementLeaseToolError(error)) return leaseErrorResult(error.toPayload());
        return errorResult(error);
      }
    },
  });

  const upsertTool = defineAgentTool({
    name: REQUIREMENT_UPSERT_TOOL,
    title: "登记、更新与同步需求状态",
    description:
      "登记/更新会话需求并同步状态（pending→in_progress→waiting/done/cancelled，1–50条，整批校验一次落盘）。新增不传id，title+doneWhen必填；新问题/新功能/可独立验收阶段单开新条：拆到可单独上线验收，doneWhen写具体版本，标size与remaining；依赖先查代码，blockedBy [{id,evidence}] evidence必填≤200字。更新传原id覆写detail，doneWhen空串清空。没动手就是 pending；凡需用户操作、线下配合（如切节点、改配置、真机核验）、拍板、补信息，必须先发待确认卡片：调用 request_user_choices 发卡后再标 waiting，严禁只聊天文字提醒，不要继续挂着 in_progress；纯外部自动等待无需用户操作保持 in_progress 并在 remaining 写明进度、勿标 waiting。waitingCardId可选；省略时自动绑定最新创建的活跃待确认卡，多卡并行建议显式传入以免绑错。总括/等合适时机传wakeExempt:\"umbrella\"|\"window_wait\"免空着催派，null清；后者填windowWaitReason短因≤8字（任务收尾、等你下班），超长整批拒，清空豁免连带清，空串/null清。单项需求完成并验收确认后必须在当轮立即标为 done，不要攒到全部完成再关闭；撤销→cancelled。立即并行开始，不叠大需求分支；大需求先设计再拆分；同插件并行开发、逐个发版。同件事/须一起验收→合并成一项：传mergedInto保留双方原话与全部要求，同批用目标detail+doneWhen写全（未更新detail拒）；被并入项不可改，清空mergedInto拆回原状态。area标插件/模块、batch标同次发版：近改动同batch一起开发测试发版、各自验收关闭；大小悬殊/跨area不得同batch→同时开发先完成先发；新项进当前批，末次发版紧接下一版。assignees：在办子会话完整UUID数组（去重≤10、整体覆写、[]清空），登记后忽略旧标签，会话结束不算在做。硬约束（整批拒、零落盘）：①改为in_progress时仍有更小可推进pending且无有效「暂不开工：原因」→拒；同批开工/写原因/userPriority:true放行。②显式设batch/area新成大小悬殊（small+large）或跨area混批→拒；旧混批不拒。③新设/新增/拆回waiting无活跃卡或waitingCardId非活跃（含拆回旧绑定失效）→拒；先发卡再标waiting，或改绑/改in_progress/pending；旧waiting仅改其它字段不拒。返回精简items（含assignees、waitingCardId、wakeExempt、windowWaitReason，无detail）、summary（merged单列）、openIds、next与最多3条nudges；同area未完项另回sameArea（≤5条）；收到即办：分批提醒须清空/拆出更小或独立模块先完成先发。",
    input: upsertInputSchema,
    async execute(input, context) {
      try {
        const service = await ensureService(context.paseo);
        // r3-3：不在锁外预检/预探查；把探查回调交给 service，在 per-agent 串行写事务内基于最终结果按需取新鲜观察。
        // 仍满足 r2-1：无开工目标、无 UUID 暂不开工引用或目标 userPriority 时零探查 RPC。
        // 显式 null 清域与空串同义进入纯规划器，由租约绑定规则返回结构化错误（而不是底层 trim 异常）。
        const items = input.items.map(entry => ({ ...entry, domain: entry.domain === null ? "" : entry.domain }));
        const result = await service.upsert(context.agent.id, items, {
          probeGuardObservation: () => probeRequirementChildren(context.paseo, context.agent.id),
        });
        return successResult({ ...result });
      } catch (error) {
        if (isRequirementLeaseToolError(error)) return leaseErrorResult(error.toPayload());
        return errorResult(error);
      }
    },
  });

  return [listTool, upsertTool];
}
