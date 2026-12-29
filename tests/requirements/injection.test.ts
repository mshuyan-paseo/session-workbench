import type { PluginServerContext } from "@getpaseo/plugin/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createRequirementChecklistServer } from "../../server/requirements/index";
import { createBareServicePaseo } from "../shared/fake-service-paseo.ts";
import {
  buildRequirementChecklistPrompt,
  createRequirementTools,
  REQUIREMENT_LIST_TOOL,
  REQUIREMENT_UPSERT_TOOL,
  shouldInjectRequirementTools,
} from "../../server/requirements/agent-tools";

type HookFn = (...args: any[]) => any;

function createHarness() {
  const hooks = new Map<string, HookFn>();
  const server = {
    paseo: createBareServicePaseo(),
    addHook(name: string, fn: HookFn) { hooks.set(name, fn); return () => hooks.delete(name); },
    handle() {},
  } as unknown as PluginServerContext;
  return { hooks, server };
}

describe("注入判断 shouldInjectRequirementTools", () => {
  it("仅交互式根会话注入", () => {
    expect(shouldInjectRequirementTools({ background: false, purpose: "interactive", labels: {} })).toBe(true);
    expect(shouldInjectRequirementTools({ background: false, purpose: "interactive" })).toBe(true);
    expect(shouldInjectRequirementTools({ background: false, purpose: "interactive", labels: null })).toBe(true);
    expect(shouldInjectRequirementTools({ background: true, purpose: "interactive", labels: {} })).toBe(false);
    expect(shouldInjectRequirementTools({ background: false, purpose: "history", labels: {} })).toBe(false);
    expect(shouldInjectRequirementTools({ background: false, purpose: "interactive", labels: { "paseo.parent-agent-id": "parent-1" } })).toBe(false);
    // 空白父标签不构成子会话。
    expect(shouldInjectRequirementTools({ background: false, purpose: "interactive", labels: { "paseo.parent-agent-id": "  " } })).toBe(true);
    expect(shouldInjectRequirementTools({ background: false, purpose: "interactive", labels: { "paseo.parent-agent-id": "" } })).toBe(true);
  });
});

describe("agent.open.before 工具与提示词注入", () => {
  type Opened = { appendSystemPrompt?: string[]; tools: Array<{ name: string }> };
  const open = (hooks: Map<string, HookFn>, capabilities: unknown, appendSystemPrompt?: string[], tools: unknown[] = []) =>
    hooks.get("agent.open.before")!({
      request: { background: false, purpose: "interactive", labels: {}, appendSystemPrompt, tools, capabilities },
    }) as Promise<Opened | undefined>;
  const names = (opened: Opened | undefined) => opened?.tools.map(tool => tool.name);

  it("交互根会话获得两个工具与精简提示词，保留既有工具与提示词", async () => {
    const { hooks, server } = createHarness();
    const cleanup = createRequirementChecklistServer(server);
    try {
      const existingTool = { name: "other_tool" };
      const opened = await open(hooks, { tools: true, disabledTools: [], appendSystemPrompt: true }, ["earlier"], [existingTool]);
      expect(names(opened)).toEqual(["other_tool", REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL]);
      expect(opened!.appendSystemPrompt).toHaveLength(2);
      expect(opened!.appendSystemPrompt![0]).toBe("earlier");
      const prompt = opened!.appendSystemPrompt![1]!;
      expect(prompt).toContain(REQUIREMENT_LIST_TOOL);
      expect(prompt).toContain(REQUIREMENT_UPSERT_TOOL);
      expect(prompt).toContain("合并覆写");
      expect(prompt).toContain("openIds");
      expect(prompt).toContain("cancelled");
    } finally { await cleanup(); }
  });

  it("子会话、后台会话与非交互用途不注入", async () => {
    const { hooks, server } = createHarness();
    const cleanup = createRequirementChecklistServer(server);
    try {
      const subagent = await hooks.get("agent.open.before")!({
        request: { background: false, purpose: "interactive", labels: { "paseo.parent-agent-id": "parent-1" }, tools: [] },
      });
      expect(subagent).toBeUndefined();
      const background = await hooks.get("agent.open.before")!({
        request: { background: true, purpose: "interactive", labels: {}, tools: [] },
      });
      expect(background).toBeUndefined();
      const history = await hooks.get("agent.open.before")!({
        request: { background: false, purpose: "history", labels: {}, tools: [] },
      });
      expect(history).toBeUndefined();
    } finally { await cleanup(); }
  });

  it("尊重宿主能力：不投递工具/禁用名单/不应用提示词", async () => {
    const { hooks, server } = createHarness();
    const cleanup = createRequirementChecklistServer(server);
    try {
      // 宿主不投递插件工具：什么都不附加。
      expect(await open(hooks, { tools: false, disabledTools: [], appendSystemPrompt: true })).toBeUndefined();

      // 被策略禁用的工具不注入，也绝不出现在提示词里。
      const withoutUpsert = await open(hooks, { tools: true, disabledTools: [REQUIREMENT_UPSERT_TOOL], appendSystemPrompt: true });
      expect(names(withoutUpsert)).toEqual([REQUIREMENT_LIST_TOOL]);
      expect(withoutUpsert!.appendSystemPrompt!.at(-1)).toContain(REQUIREMENT_LIST_TOOL);
      expect(withoutUpsert!.appendSystemPrompt!.at(-1)).not.toContain(REQUIREMENT_UPSERT_TOOL);

      const withoutList = await open(hooks, { tools: true, disabledTools: [REQUIREMENT_LIST_TOOL], appendSystemPrompt: true });
      expect(names(withoutList)).toEqual([REQUIREMENT_UPSERT_TOOL]);
      expect(withoutList!.appendSystemPrompt!.at(-1)).toContain(REQUIREMENT_UPSERT_TOOL);
      expect(withoutList!.appendSystemPrompt!.at(-1)).not.toContain(REQUIREMENT_LIST_TOOL);

      // 两个都被禁用：无可附加内容。
      expect(await open(hooks, { tools: true, disabledTools: [REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL], appendSystemPrompt: true })).toBeUndefined();

      // 提供方不应用附加提示词：工具照常注入，既有提示词原样保留。
      const noPrompt = await open(hooks, { tools: true, disabledTools: [], appendSystemPrompt: false }, ["keep me"]);
      expect(names(noPrompt)).toEqual([REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL]);
      expect(noPrompt!.appendSystemPrompt).toEqual(["keep me"]);
    } finally { await cleanup(); }
  });

  it("buildRequirementChecklistPrompt 按可用工具裁剪", () => {
    expect(buildRequirementChecklistPrompt([])).toBeUndefined();
    expect(buildRequirementChecklistPrompt(["unrelated"])).toBeUndefined();
    const onlyUpsert = buildRequirementChecklistPrompt([REQUIREMENT_UPSERT_TOOL])!;
    expect(onlyUpsert).toContain(REQUIREMENT_UPSERT_TOOL);
    expect(onlyUpsert).not.toContain(REQUIREMENT_LIST_TOOL);
    const onlyList = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL])!;
    expect(onlyList).toContain(REQUIREMENT_LIST_TOOL);
    expect(onlyList).not.toContain(REQUIREMENT_UPSERT_TOOL);
    const both = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL])!;
    expect(both).toContain("第一时间");
    expect(both).toContain("不要重复建条");
    expect(both).toContain("宣告全部完成前");
  });
});

describe("状态实时同步契约", () => {
  it("双工具提示词要求开工标记、单项当轮关闭与阶段核对", () => {
    const both = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL])!;
    expect(both).toContain("in_progress");
    expect(both).toContain("done");
    // 派单169 R66/追加一精简规范：保留“达标当轮立即关单、不攒到最后”的硬约束，压缩措辞以满足总字数不增加。
    expect(both).toContain("达标当轮即标done+changeNote");
    expect(both).toContain("禁攒到最后再关");
    expect(both).toContain("阶段验收或子任务回报后");
  });

  it("双工具提示词要求需用户操作/线下配合时先发待确认卡再标 waiting 并写清事项", () => {
    const both = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL])!;
    expect(both).toContain("waiting");
    // R112 r2：需用户操作/线下配合/拍板/补信息时先发卡再标 waiting；纯外部自动等待无需用户操作保持 in_progress+remaining，勿标 waiting；篇幅仍守 R66 上限。
    expect(both).toContain("需用户操作/线下配合/拍板/补信息：先request_user_choices发待确认卡再标waiting+changeNote");
    expect(both).toContain("纯外部自动等待无需用户操作保持in_progress+remaining写明进度，勿标waiting");
    expect(both).not.toContain("外部恢复");
    expect(both).toContain("严禁只聊天");
    expect(both).toContain("勿挂in_progress");
    // 仅 upsert 可用时同样携带 waiting 规则；仅 list 可用时不泄漏 upsert 状态流转细节。
    const onlyUpsert = buildRequirementChecklistPrompt([REQUIREMENT_UPSERT_TOOL])!;
    expect(onlyUpsert).toContain("waiting");
    expect(onlyUpsert).toContain("勿挂in_progress");
  });

  it("裁剪后的提示词绝不泄漏另一个工具", () => {
    const onlyUpsert = buildRequirementChecklistPrompt([REQUIREMENT_UPSERT_TOOL])!;
    expect(onlyUpsert).not.toContain(REQUIREMENT_LIST_TOOL);
    const onlyList = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL])!;
    expect(onlyList).not.toContain(REQUIREMENT_UPSERT_TOOL);
  });

  it("真实工具描述体现先核对、开工标记与单项当轮关闭", () => {
    // 只检查工具元数据，不执行工具：ensureService 桩一旦被调用即报错。
    const tools = createRequirementTools(async () => {
      throw new Error("元数据契约测试不应执行工具");
    }, () => {
      throw new Error("元数据契约测试不应读取宿主句柄");
    });
    const listTool = tools.find(tool => tool.name === REQUIREMENT_LIST_TOOL)!;
    const upsertTool = tools.find(tool => tool.name === REQUIREMENT_UPSERT_TOOL)!;
    expect(listTool.description).toContain("阶段验收或子任务回报后");
    expect(listTool.description).toContain("宣告全部完成前先调用核对");
    expect(upsertTool.title).toBe("登记、更新与同步需求状态");
    expect(upsertTool.description).toContain("单项需求完成并验收确认后必须在当轮立即标为 done");
    expect(upsertTool.description).toContain("不要攒到全部完成再关闭");
    expect(upsertTool.description).toContain("waiting");
    expect(upsertTool.description).toContain("必须先发待确认卡片：调用 request_user_choices 发卡后再标 waiting");
    expect(upsertTool.description).toContain("严禁只聊天文字提醒");
    expect(upsertTool.description).toContain("纯外部自动等待无需用户操作保持 in_progress 并在 remaining 写明进度、勿标 waiting");
    expect(upsertTool.description).toContain("waitingCardId");
    expect(upsertTool.description).toContain("省略时自动绑定最新创建的活跃待确认卡，多卡并行建议显式传入以免绑错");
    expect(upsertTool.description).toContain("不要继续挂着 in_progress");
    const upsertInput = upsertTool.input as z.ZodObject;
    const itemsSchema = upsertInput.shape.items as z.ZodArray;
    const itemSchema = itemsSchema.element as z.ZodObject;
    const statusSchema = itemSchema.shape.status as z.ZodType;
    expect(statusSchema.description).toContain("开工标 in_progress");
    expect(statusSchema.description).toContain("单项完成验收即当轮标 done");
    expect(statusSchema.description).toContain("waiting");
    expect(statusSchema.description).toBe("pending/in_progress/waiting/done/cancelled；新增默认 pending，开工标 in_progress；需用户操作、线下配合（切换代理节点、登录账号、改本机配置、真机核验）、拍板或补充信息：先调用 request_user_choices 发待确认卡片，再当轮改标 waiting（可传 waitingCardId 精准绑定；省略时自动绑定最新创建的活跃待确认卡，多卡并行建议显式传入）并在 changeNote 写清事项，严禁只聊天文字提醒；纯外部自动等待无需用户操作保持 in_progress 并在 remaining 写明进度、勿标 waiting；单项完成验收即当轮标 done，撤销只能传 cancelled");
    // list 工具的状态筛选枚举包含 waiting，描述说明 open 的三口径。
    const listInput = listTool.input as z.ZodObject;
    const listStatus = listInput.shape.status as z.ZodType;
    expect(listStatus.description).toContain("open 返回 pending、in_progress 与 waiting");
  });
});
