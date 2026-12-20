import { defineAgentTool, type AgentToolContext, type AgentToolDefinition, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import { requirementStatusSchema } from "../../shared/contracts.ts";
import type { ListStatusFilter, RequirementService } from "./service.ts";
import { sanitizeText } from "../../shared/sanitize.ts";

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
    lines.push(`${step++}. 当用户在对话中提出新需求时，第一时间调用 \`${REQUIREMENT_UPSERT_TOOL}\`（不传 \`id\`）单开新条记入清单，并写一句话 \`doneWhen\` 完成判据（实测达成什么即标 done）；当轮已着手处理则直接设 \`status: "in_progress"\`。纯问答或闲聊咨询不入清单。新问题/新功能/可独立验收的新阶段必须单开新条，不要叠进旧条。`);
    lines.push(`${step++}. 当用户补充、修改或推翻此前需求的前提时，必须传入原需求编号 \`id\` 调用 \`${REQUIREMENT_UPSERT_TOOL}\`，把最新结论合并覆写到 \`detail\` 并填写 \`changeNote\`、清除过时假设，不要重复建条；完成判据变化时同步更新 \`doneWhen\`（传空串清空）。撤销需求只能传 \`status: "cancelled"\`（建议附 \`changeNote\`），没有删除接口。`);
    lines.push(`${step++}. 实时推进状态：开始实质处理某条需求时标为 \`status: "in_progress"\`（缺 \`doneWhen\` 时补上）；当阶段性交付后停下来等待用户确认、拍板、补充信息或外部条件恢复时，当轮回复前须改标 \`status: "waiting"\` 并在 \`changeNote\` 写清待确认事项，不要继续挂着 \`in_progress\`；每当任意一条需求完成并经实测/验收确认（含用户自行完成、AI 核验通过的情况），必须在当轮回复用户前立即调用 \`${REQUIREMENT_UPSERT_TOOL}\` 将该条标为 \`status: "done"\` 并填写 \`changeNote\`，严禁攒到全部需求完成后再统一关闭。单条 \`doneWhen\` 实测达成即当轮立即标 done。`);
  }
  if (hasList) {
    lines.push(`${step++}. 开始实质改造、长会话恢复、阶段验收或子任务回报后、以及准备宣告全部完成前，先调用 \`${REQUIREMENT_LIST_TOOL}\` 核对（默认精简回显；需要全文传 \`includeDetail: true\`，精确拉取指定编号传 \`ids\`）；若已有满足条件的条目尚未关闭，当轮同步更新；只要 \`openIds\` 非空，必须继续完成或如实向用户说明阻塞/取舍。`);
  }
  if (hasUpsert) {
    lines.push(`${step++}. 收到 \`nudges\` 提醒或 \`<session-requirements-open>\` 未闭索引时，第一时间逐条核查 \`doneWhen\`：已实测达成 → 当轮标 done 关单；需等待确认 → 改标 waiting；可独立验收的新子需求 → 单开新条，不要持续叠进旧大条。`);
  } else {
    lines.push(`${step++}. 收到 \`nudges\` 提醒或 \`<session-requirements-open>\` 未闭索引时，第一时间逐条核查完成判据与当前进展，当轮如实推进或说明阻塞。`);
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
  }).strict()).min(1).max(50).describe("1–50 条；整批校验、一次落盘，任一条非法则整批拒绝"),
}).strict();

export function createRequirementTools(
  ensureService: (paseo: AgentToolContext["paseo"]) => Promise<RequirementService>,
): AgentToolDefinition[] {
  const listTool = defineAgentTool({
    name: REQUIREMENT_LIST_TOOL,
    title: "读取需求清单",
    description:
      "只读列出当前会话的用户需求清单：summary 统计、openIds 未完成编号、items 条目与 nudges 确定性提醒。开始实质改造、长会话恢复、阶段验收或子任务回报后、以及宣告全部完成前先调用核对。默认精简回显（不含 detail）；需要全文传 includeDetail: true；精确拉取指定编号传 ids（最多 50 个）。收到 nudges 第一时间核查关单。",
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
      "把用户在对话中提出或补充的需求写入会话清单，并实时同步每条需求的状态流转（pending → in_progress → waiting/done/cancelled，1–50 条，整批校验、一次落盘）。新增不传 id 且 title 必填，写一句话 doneWhen 完成判据（实测达成什么即标 done）；新问题/新功能/可独立验收的新阶段必须单开新条，不要叠进旧条。更新必须传已存在的 id，detail 合并覆写为最新唯一要求；完成判据变化同步更新 doneWhen（传空串或纯空白清空）。阶段性交付后停下来等用户确认、拍板、补充信息或外部条件恢复时，当轮回复前改标 waiting 并在 changeNote 写清待确认事项，不要继续挂着 in_progress；单项需求完成并验收确认后必须在当轮立即标为 done，不要攒到全部完成再关闭；撤销传 status: cancelled，没有删除接口。返回精简 items（不含 detail）与 nudges 提醒，收到提醒第一时间核查关单。",
    input: upsertInputSchema,
    async execute(input, context) {
      try {
        const service = await ensureService(context.paseo);
        const result = await service.upsert(context.agent.id, input.items);
        return successResult({ ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  });

  return [listTool, upsertTool];
}
