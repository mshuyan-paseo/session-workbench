import { defineAgentTool, type AgentToolContext, type AgentToolDefinition, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  REQUIREMENT_ASSIGNEE_LIMIT,
  REQUIREMENT_ASSIGNEE_PATTERN,
  requirementSizeSchema,
  requirementStatusSchema,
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
    lines.push(`${step++}. 第一时间用${REQUIREMENT_UPSERT_TOOL}建条：能单独上线验收，doneWhen写具体版本、不写会变最新版；标size（small/medium/large）、remaining；依赖先查代码，blockedBy evidence写位置/接口/改同一处代码：文件`);
    lines.push(`${step++}. 改传原id合并覆写detail、changeNote清假设，不要重复建条；doneWhen变即更新；撤销传cancelled`);
    lines.push(`${step++}. 没动手就是 pending；开工标in_progress；停下等用户确认/拍板/补信息/外部恢复，当轮改标waiting+changeNote，勿挂in_progress；达标当轮即标done+changeNote，禁攒到最后再关；用户明说优先→userPriority:true+userPriorityReason`);
    lines.push(`${step++}. 立即并行开始，不叠在大需求分支上；大需求先定设计再拆分；同插件并行开发、逐个发版`);
    lines.push(`${step++}. 同一件事或须一起验收→合并成一项：传mergedInto，保留双方原话与全部要求；目标detail+doneWhen写全（未更新目标detail拒）；清空mergedInto可拆回原状态。area标插件/模块，batch标同次发版`);
    lines.push(`${step++}. 改动近→同batch：一起开发测试发版，各自验收关闭；大小悬殊/跨area不得同batch→同时开发，先完成先发。新需求→进当前批；终测→紧接下一版。新增/首填area看sameArea合并/编批/分开`);
  }
  if (hasList) {
    lines.push(`${step++}. 实质改造/长会话恢复/阶段验收或子任务回报后及准备宣告全部完成前，先调 \`${REQUIREMENT_LIST_TOOL}\` 核对（全文 \`includeDetail:true\`，指定编号 \`ids\`）；已有满足条件条目未关闭当轮同步更新；openIds 非空就继续或说明阻塞/取舍。`);
  }
  if (hasUpsert) {
    lines.push(`${step++}. nudges：顺序→并行小项或changeNote写「暂不开工：」；分批提醒→清空/拆出更小/独立项先完成先发；依赖解除→开工；缺判据→补；达标即关单。还剩几项、刚关闭哪项、下一个关闭哪项、next。硬约束：更小可推进pending无暂不开工禁改in_progress（同批开工/写原因/优先放行）；任一新形成混批拒（仅旧同维豁免；size变化即拒，重开/拆回/改批均算）；在办传id+assignees，登记过(含关闭/并入)不回退旧标签`);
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
    status: requirementStatusSchema.optional().describe("pending/in_progress/waiting/done/cancelled；新增默认 pending，开工标 in_progress，阶段性交付后停下等用户确认/拍板/补充信息或外部条件恢复时当轮改标 waiting 并在 changeNote 写清待确认事项，单项完成验收即当轮标 done，撤销只能传 cancelled"),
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
    batch: z.string().trim().max(80).optional().describe("批次名短文本（≤80 字）：同批表示同一次发版、一起开发测试发版但各自验收关闭；同批绝不改变按剩余工作量的排序；空串清除"),
    mergedInto: z.string().trim().max(32).nullable().optional().describe("把本条并入目标需求编号：同一件事或须一起验收才合并，双方原话与全部要求保留；目标须未关闭/非自身/未被并入/不成环，且必须同一批用目标条目的 detail（和 doneWhen）写成合并后完整要求，否则整批拒绝。被并入项存储 status=cancelled+mergedInto、原文历史保留、不可再改；传空串或 null 拆回并恢复原状态"),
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
  }).strict()).min(1).max(50).describe("1–50 条；整批校验、一次落盘，任一条非法则整批拒绝"),
}).strict();

export function createRequirementTools(
  ensureService: (paseo: AgentToolContext["paseo"]) => Promise<RequirementService>,
): AgentToolDefinition[] {
  const listTool = defineAgentTool({
    name: REQUIREMENT_LIST_TOOL,
    title: "读取需求清单",
    description:
      "只读列出本会话需求清单：summary 统计（merged 单列已并入，不计完成/取消）、openIds 未完成编号（按剩余工作量顺序）、next 下一个该关闭、按同一排序的 items（精简含 assignees，无 detail）与最多 3 条可执行 nudges（顺序提醒、分批提醒、依赖已解除、缺 doneWhen）；已并入项收在已关闭区并带 mergedInto，includeDetail 可查原文/判据/历史。开始实质改造、长会话恢复、阶段验收或子任务回报后、以及宣告全部完成前先调用核对。默认精简（不含 detail）；需要全文传 includeDetail: true；精确拉取指定编号传 ids（最多 50 个）。收到 nudges 第一时间处理：分批提醒须将更小或独立模块的需求清空/拆出该 batch，先完成先发版关闭。",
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
        return errorResult(error);
      }
    },
  });

  const upsertTool = defineAgentTool({
    name: REQUIREMENT_UPSERT_TOOL,
    title: "登记、更新与同步需求状态",
    description:
      "把用户提出或补充的需求写入清单并同步状态（pending→in_progress→waiting/done/cancelled，1–50 条，整批校验、一次落盘）。新增不传 id、title 必填，写 doneWhen（达标记 done）；新问题/功能/独立验收阶段单开新条。拆到单独上线和验收，doneWhen 写具体版本，标 size 与 remaining；依赖先查代码，blockedBy [{id,evidence}] 的 evidence 必填 ≤200 字。更新传 id，detail 覆写最新要求；doneWhen 更新（空串清空）。没动手就是 pending；停等用户确认/拍板/补信息/外部恢复时，当轮回复前改标 waiting 并写清待确认事项，不要继续挂着 in_progress；单项需求完成并验收确认后必须在当轮立即标为 done，不要攒到全部完成再关闭；撤销传 status: cancelled。立即并行，不叠大需求分支；大需求先定设计再拆分；同插件并行开发、逐个发版。area 标插件/模块、batch 标同次发版：同件事或须一起验收→合并成一项（传 mergedInto 保留双方原话与全部要求，同批用目标 detail+doneWhen 写全，未更新目标 detail 拒；被并入项不可改，清空 mergedInto 可拆回原状态）；同插件近改动→同 batch 一起开发测试发版、各自验收关闭；大小悬殊或跨 area 不得同 batch→同时开发，先完成先发不互等；新需求进当前批，最后测试→紧接下一版。assignees：运行中子会话完整 UUID 数组（去重≤10，整体覆写，[] 清空）；在任一需求登记过（含已关闭/并入）就不回退旧标签，只覆盖仍未关闭且登记它的需求，会话结束后不算有人在做。硬约束（整批拒绝、零落盘）：①本次把需求改为 in_progress，结果有更小可推进 pending 无有效「暂不开工：原因」→拒绝；同批一并开工、写原因或目标 userPriority:true 放行。②任一新形成大小悬殊（small+large）或跨 area 混批→拒绝（仅旧同维豁免；size变化/重开/拆回/改批/area均管），旧同维保留提醒。返回精简 items（含 assignees，无 detail）、summary（merged 单列）、openIds、next 与最多 3 条 nudges；新增/首填area同类未完项另回sameArea（≤5条）；收到即办：分批提醒须清空/拆出更小或独立模块先完成先发。同组空着事实最多提醒3次。",
    input: upsertInputSchema,
    async execute(input, context) {
      try {
        const service = await ensureService(context.paseo);
        // r2-1：仅当本次确有开工顺序校验且更小 pending 带 UUID 暂不开工原因时才实时探查后代；无引用零 RPC。
        let guardObservation;
        if (await service.needsDeferReasonProbe(context.agent.id, input.items)) {
          guardObservation = await probeRequirementChildren(context.paseo, context.agent.id);
        }
        const result = await service.upsert(context.agent.id, input.items, guardObservation ? { guardObservation } : {});
        return successResult({ ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  });

  return [listTool, upsertTool];
}
