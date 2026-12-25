/**
 * R128 原始需求红/绿测试：问答卡片按刷屏风险动态分流。
 *
 * 目标行为（详见仓库外 artifacts/work-240-SW-r128/checklist.md）：
 * - 纯普通一问一答/咨询会话（无活跃目标、无在跑/等待中子会话、无后台任务、无开放需求），
 *   回答完即停下等待用户、答案不会被后续消息刷掉 → 仍挂载 publish_qa_answer 工具，但提示词与工具描述明确请勿调用/不要调用；
 * - 活跃目标模式、在跑/等待中子会话、后台任务、未关闭的开放需求 → 必须同步发卡；
 * - 实时状态由 server/qa/index.ts 的可选只读 resolveScrollRisk 提供，异常/超时/损坏 fail-safe 降级，
 *   绝不阻断 agent.open.before；无提供器时只输出完整通用分流规则、不输出实时状态行；
 * - 子会话/后台会话仍彻底不挂载工具、不注入规范。
 *
 * 在未改动的 v0.7.2（6bee460）上先运行本文件落红基线（logs/r1-red-baseline.log），再实现转绿。
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as qaShared from "../../shared/qa-answers.ts";
import { CHOICES_TOOL } from "../../shared/choices.ts";
import {
  LEGACY_METADATA_KEY as LEGACY_REQUIREMENT_METADATA_KEY,
  METADATA_KEY as REQUIREMENT_METADATA_KEY,
} from "../../shared/contracts.ts";
import { GOAL_METADATA_KEY } from "../../shared/goal/contracts.ts";
import { createQaHandlers } from "../../server/qa/index.ts";
import contribute from "../../index.server.ts";
import { createFakePaseo } from "./helpers.ts";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { QaScrollRiskState } from "../../shared/qa-answers.ts";

const QA_TOOL = "publish_qa_answer";
const QA_HEADING = "【问答面板工具规范】";
const STATE_PREFIX = "当前会话状态：";

const RISK_FALSE_LINE = "当前会话状态：暂无活跃目标模式、运行中子会话或开放需求；若本轮回答完即停下等待用户、不会继续刷屏，请勿调用 publish_qa_answer（若本回合或随后新开目标/派子会话/继续执行再调用）。";
const riskLine = (reasons: string) => `当前会话状态：存在持续执行或刷屏风险（${reasons}），回答用户提问后请同步调用 publish_qa_answer，避免答案被后续消息刷掉。`;

const OLD_RULE_2 = "2. 新问答不传 answerId（程序生成 qa-N）；补充完善同一问答时传既有 answerId 原位更新并重标未读；传入不存在的 answerId 会明确报错。";
const OLD_RULE_3 = "3. 严禁把常规派单汇报、子会话回调、执行确认等非问答内容塞入面板；严禁子会话调用（仅交互式顶层根会话可用，子会话请回报父会话/主控）。";
const OLD_RULE_4 = "4. 回答卡只用于沉淀问答，严禁代替待确认卡（`request_user_choices`）或用于绑定 waiting 需求。";

function hasQaScrollRisk(state: unknown): boolean {
  const fn = (qaShared as any).hasQaScrollRisk;
  assert.equal(typeof fn, "function", "shared/qa-answers.ts 必须导出 hasQaScrollRisk");
  return fn(state) as boolean;
}

function buildPrompt(tools: readonly string[], state?: unknown): string | undefined {
  const fn = (qaShared as any).buildQaAnswerPrompt;
  assert.equal(typeof fn, "function", "shared/qa-answers.ts 必须导出 buildQaAnswerPrompt");
  return state === undefined ? fn(tools) : fn(tools, state);
}

function linesOf(prompt: string): string[] {
  return prompt.split("\n");
}

function promptOf(out: any): string {
  return ((out?.appendSystemPrompt ?? []) as string[]).find(p => p.includes(QA_HEADING)) ?? "";
}

function toolNamesOf(out: any): string[] {
  return ((out?.tools ?? []) as Array<{ name: string }>).map(t => t.name);
}

function qaToolOf(out: any): any {
  return ((out?.tools ?? []) as Array<{ name: string; description?: string }>).find(t => t.name === QA_TOOL);
}

function baseRequest(over: Record<string, unknown> = {}): PluginSessionOpenRequest {
  return {
    agentId: "a1",
    workspaceId: null,
    provider: "test",
    cwd: "",
    reason: "create",
    purpose: "interactive",
    title: null,
    background: false,
    labels: {},
    metadata: {},
    capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [], mcpServers: true },
    appendSystemPrompt: [],
    tools: [],
    env: {},
    mcpServers: [],
    ...over,
  } as unknown as PluginSessionOpenRequest;
}

function activeGoalDoc(agentId = "a1", over: Record<string, unknown> = {}) {
  const now = 1_900_000_000_000;
  return {
    version: 1,
    agentId,
    active: true,
    status: "active",
    text: "持续推进的活跃目标",
    revision: 1,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    lastActiveProvider: "test",
    lastActiveModel: null,
    nativeGoalProvider: null,
    continuationCount: 0,
    lastContinuedTurnId: null,
    ...over,
  };
}

function requirementItem(n: number, status: string, over: Record<string, unknown> = {}) {
  return {
    id: `R${n}`,
    title: `需求 ${n}`,
    detail: `需求 ${n} 的细节`,
    status,
    revision: 1,
    createdAt: 1_000 + n,
    updatedAt: 1_000 + n,
    ...over,
  };
}

function requirementDoc(agentId: string, items: unknown[], over: Record<string, unknown> = {}) {
  return {
    version: 1,
    agentId,
    nextSeq: items.length + 1,
    archivedAt: null,
    updatedAt: 2_000,
    items,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// A. 共享纯函数
// ---------------------------------------------------------------------------

test("R128-A01/A02 hasQaScrollRisk：空态/全关闭返回 false，仅命中才为 true，非布尔真值不误判", () => {
  assert.equal(hasQaScrollRisk(undefined), false);
  assert.equal(hasQaScrollRisk(null), false);
  assert.equal(hasQaScrollRisk({}), false);
  assert.equal(hasQaScrollRisk({ goalActive: false, openRequirementsCount: 0, hasActiveChildren: false }), false);
  assert.equal(hasQaScrollRisk({ openRequirementsCount: 0 }), false);
  assert.equal(hasQaScrollRisk({ openRequirementsCount: -3 }), false);
  assert.equal(hasQaScrollRisk({ openRequirementsCount: Number.NaN }), false);
  assert.equal(hasQaScrollRisk({ openRequirementsCount: "2" as any }), false, "开放需求只认 number 类型");
  assert.equal(hasQaScrollRisk({ goalActive: 1 as any }), false, "goalActive 必须严格 === true");
  assert.equal(hasQaScrollRisk({ hasActiveChildren: "yes" as any }), false, "hasActiveChildren 必须严格 === true");
});

test("R128-A03/A04/A05/A06 hasQaScrollRisk：目标/开放需求/子会话后台三条独立命中与组合命中且不改入参", () => {
  assert.equal(hasQaScrollRisk({ goalActive: true }), true);
  assert.equal(hasQaScrollRisk({ openRequirementsCount: 1 }), true);
  assert.equal(hasQaScrollRisk({ openRequirementsCount: 7 }), true);
  assert.equal(hasQaScrollRisk({ hasActiveChildren: true }), true);
  assert.equal(hasQaScrollRisk({ goalActive: true, openRequirementsCount: 0, hasActiveChildren: false }), true);
  assert.equal(hasQaScrollRisk({ goalActive: false, openRequirementsCount: 2, hasActiveChildren: false }), true);
  assert.equal(hasQaScrollRisk({ goalActive: false, openRequirementsCount: 0, hasActiveChildren: true }), true);
  const input: QaScrollRiskState = { goalActive: true, openRequirementsCount: 2, hasActiveChildren: true };
  const snapshot = structuredClone(input);
  assert.equal(hasQaScrollRisk(input), true);
  assert.deepEqual(input, snapshot, "hasQaScrollRisk 不得修改入参");
});

test("R128-A07/A08 提示词兼容：无实时态不输出状态行、未挂载工具返回 undefined、保留完整分流规则", () => {
  for (const prompt of [buildPrompt([QA_TOOL]), buildPrompt([QA_TOOL], undefined), buildPrompt([QA_TOOL], null)]) {
    assert.equal(typeof prompt, "string");
    assert.ok(prompt!.includes(QA_HEADING));
    assert.ok(prompt!.includes(QA_TOOL));
    assert.equal(prompt!.includes(STATE_PREFIX), false, "未传实时态时不得输出当前会话状态行");
    assert.match(prompt!, /刷屏/, "无实时态仍须输出完整分流规则");
  }
  assert.equal(buildPrompt([]), undefined);
  assert.equal(buildPrompt([CHOICES_TOOL]), undefined);
  assert.equal(buildPrompt([], { goalActive: true }), undefined, "未挂载工具时即使有风险态也不注入规范");
  assert.equal(buildPrompt([CHOICES_TOOL], { goalActive: true }), undefined);
});

test("R128-A09/A10/A12 提示词核心规则：会刷屏必须发卡、纯问答答完即停请勿调用、精炼规范与旧 token 零丢失", () => {
  const prompt = buildPrompt([QA_TOOL])!;
  assert.match(prompt, /【问答面板工具规范】/);
  const rule1 = linesOf(prompt)[1]!;
  assert.ok(rule1.startsWith("1. "), "核心规则第 1 条必须仍在原位且编号为 1");
  for (const token of [
    "活跃目标模式", "子会话", "后台任务", "开放需求", "多步操作", "后续消息", "刷屏",
    "明确提问", "原理", "取舍", "方案对比", "聊天批注", "正常回复", "必须调用",
    "普通一问一答", "不要调用", "停下来等用户", "标已读", "负担",
    "中途新开目标模式", "派出子会话", "继续多步执行", "同步发卡",
  ]) {
    assert.ok(rule1.includes(token), `核心规则第 1 条缺少「${token}」: ${rule1}`);
  }
  for (const token of [
    QA_TOOL, "精炼问题", "言简意赅", "突出重点", "极简 Markdown", "小标题", "短列表", "少量加粗",
    "宽表格", "大段原始日志", "可选 summary", "detail", "answer≤6000字", "用户标已读后该回答会从面板移除",
  ]) {
    assert.ok(rule1.includes(token), `核心规则第 1 条缺少既有精炼规范「${token}」: ${rule1}`);
  }
  const lines = linesOf(prompt);
  assert.equal(lines.length, 5, "无实时态 QA 规范保持标题 + 4 条 = 5 行");
  assert.ok(prompt.length <= 700, `无实时态 QA 规范仍需精炼 ≤700 字，实际 ${prompt.length}`);
});

test("R128-A11 提示词第 2/3/4 条逐字保留：原位更新、禁非问答与子会话、禁代待确认卡与 waiting", () => {
  const lines = linesOf(buildPrompt([QA_TOOL])!);
  assert.equal(lines[2], OLD_RULE_2);
  assert.equal(lines[3], OLD_RULE_3);
  assert.equal(lines[4], OLD_RULE_4);
});

test("R128-A13/A18 实时普通态：空对象与全 false 精确输出「请勿调用」当前态提示且位于末尾", () => {
  for (const state of [{}, { goalActive: false, openRequirementsCount: 0, hasActiveChildren: false }, { goalActive: false, openRequirementsCount: 0 }]) {
    assert.equal(hasQaScrollRisk(state), false);
    const prompt = buildPrompt([QA_TOOL], state)!;
    const lines = linesOf(prompt);
    assert.equal(lines.length, 6, "有实时态时在规范末尾追加一行");
    assert.equal(lines[5], RISK_FALSE_LINE);
    assert.ok(prompt.endsWith(RISK_FALSE_LINE));
    assert.equal(prompt.includes("存在持续执行或刷屏风险"), false);
    assert.ok(prompt.includes("请勿调用 publish_qa_answer"));
    assert.ok(prompt.includes("若本回合或随后新开目标/派子会话/继续执行再调用"));
    assert.ok(prompt.includes("刷屏"), "实时普通态仍保留通用分流规则");
    assert.equal(lines[2], OLD_RULE_2);
    assert.equal(lines[3], OLD_RULE_3);
    assert.equal(lines[4], OLD_RULE_4);
  }
});

test("R128-A14/A15/A16/A17 实时风险态：单因与三因组合原因文案精确、顺序稳定", () => {
  const cases: Array<[QaScrollRiskState, string]> = [
    [{ goalActive: true }, "活跃目标模式"],
    [{ openRequirementsCount: 1 }, "1 条开放需求"],
    [{ openRequirementsCount: 12 }, "12 条开放需求"],
    [{ hasActiveChildren: true }, "运行中子会话或后台任务"],
    [{ goalActive: true, hasActiveChildren: true }, "活跃目标模式 / 运行中子会话或后台任务"],
    [{ goalActive: true, openRequirementsCount: 2 }, "活跃目标模式 / 2 条开放需求"],
    [{ openRequirementsCount: 2, hasActiveChildren: true }, "运行中子会话或后台任务 / 2 条开放需求"],
    [{ goalActive: true, openRequirementsCount: 2, hasActiveChildren: true }, "活跃目标模式 / 运行中子会话或后台任务 / 2 条开放需求"],
  ];
  for (const [state, reasons] of cases) {
    assert.equal(hasQaScrollRisk(state), true);
    const prompt = buildPrompt([QA_TOOL], state)!;
    const lines = linesOf(prompt);
    assert.equal(lines.length, 6);
    assert.equal(lines[5], riskLine(reasons), `原因文案不精确: ${JSON.stringify(state)}`);
    assert.ok(lines[5]!.includes("存在持续执行或刷屏风险"));
    assert.ok(lines[5]!.includes("请同步调用 publish_qa_answer"));
    assert.ok(lines[5]!.includes("避免答案被后续消息刷掉"));
    assert.equal(prompt.includes(RISK_FALSE_LINE), false);
    assert.equal(lines[2], OLD_RULE_2);
    assert.equal(lines[3], OLD_RULE_3);
    assert.equal(lines[4], OLD_RULE_4);
  }
});

// ---------------------------------------------------------------------------
// B. createQaHandlers 直接集成
// ---------------------------------------------------------------------------

async function directOpen(
  options: Record<string, unknown> = {},
  openOptions: { context?: "paseo" | "none" | "empty"; request?: Record<string, unknown> } = {},
) {
  const paseo = createFakePaseo();
  const handlers = createQaHandlers(options as any);
  const request = baseRequest(openOptions.request);
  const mode = openOptions.context ?? "paseo";
  let out: any;
  if (mode === "none") out = await handlers.openBefore({ request });
  else if (mode === "empty") out = await handlers.openBefore({ request }, {});
  else out = await handlers.openBefore({ request }, { paseo: paseo.api } as any);
  return { out, paseo, handlers, async dispose() { await handlers.dispose(); } };
}

test("R128-B01/B02 无提供器/无 context/单参旧调用：安全降级不输出状态行，工具与通用分流规范照常", async () => {
  const f = await directOpen();
  try {
    assert.ok(toolNamesOf(f.out).includes(QA_TOOL), "交互式根会话始终挂载工具");
    const prompt = promptOf(f.out);
    assert.ok(prompt.includes(QA_HEADING));
    assert.ok(prompt.includes("普通一问一答") && prompt.includes("不要调用"), "无提供器仍输出完整通用分流规则");
    assert.equal(prompt.includes(STATE_PREFIX), false, "无提供器默认安全降级：不输出实时状态行");
    assert.equal(linesOf(prompt).length, 5);
  } finally { await f.dispose(); }

  for (const mode of ["none", "empty"] as const) {
    const f2 = await directOpen({}, { context: mode });
    try {
      assert.ok(toolNamesOf(f2.out).includes(QA_TOOL), `${mode}: 工具仍挂载`);
      const prompt = promptOf(f2.out);
      assert.ok(prompt.includes("普通一问一答") && prompt.includes("不要调用"), `${mode}: 通用分流规则完整`);
      assert.equal(prompt.includes(STATE_PREFIX), false, `${mode}: 无 paseo 上下文不输出实时状态行`);
    } finally { await f2.dispose(); }
  }
});

test("R128-B03/B04 直接注入 resolveScrollRisk：纯普通根会话仍挂载工具并注入请勿调用，实时状态随调用传递", async () => {
  const seen: Array<{ request: any; paseo: any }> = [];
  const f = await directOpen({
    resolveScrollRisk: (request: any, paseo: any) => {
      seen.push({ request, paseo });
      return { goalActive: false, openRequirementsCount: 0, hasActiveChildren: false };
    },
  });
  try {
    assert.ok(toolNamesOf(f.out).includes(QA_TOOL), "纯普通根会话仍必须挂载 publish_qa_answer");
    assert.equal(seen.length, 1, "resolveScrollRisk 应被调用一次");
    assert.equal(seen[0]!.request.agentId, "a1");
    assert.equal(seen[0]!.request.background, false);
    assert.equal(seen[0]!.paseo, f.paseo.api, "必须把 context.paseo 原样传入");
    const prompt = promptOf(f.out);
    assert.equal(linesOf(prompt)[5], RISK_FALSE_LINE);
    assert.ok(prompt.includes("请勿调用 publish_qa_answer"));
    assert.ok(qaToolOf(f.out));
  } finally { await f.dispose(); }
});

test("R128-B04/B05 同一处理器状态切换：普通态→活跃目标→开放需求→子会话后台，工具始终挂载且提示随实时状态更新", async () => {
  let state: QaScrollRiskState = { goalActive: false, openRequirementsCount: 0, hasActiveChildren: false };
  let calls = 0;
  const paseo = createFakePaseo();
  const handlers = createQaHandlers({
    resolveScrollRisk: () => { calls += 1; return state; },
  } as any);
  const open = async () => await handlers.openBefore({ request: baseRequest() }, { paseo: paseo.api } as any) as any;
  try {
    const ordinary = await open();
    assert.ok(toolNamesOf(ordinary).includes(QA_TOOL), "普通态也绝不能卸载工具（防止中途新开目标/派子会话调不到）");
    assert.equal(linesOf(promptOf(ordinary))[5], RISK_FALSE_LINE);

    state = { goalActive: true };
    const goal = await open();
    assert.ok(toolNamesOf(goal).includes(QA_TOOL));
    assert.equal(linesOf(promptOf(goal))[5], riskLine("活跃目标模式"));
    assert.equal(promptOf(goal).includes("请勿调用"), false);

    state = { goalActive: false, openRequirementsCount: 3, hasActiveChildren: false };
    const req = await open();
    assert.ok(toolNamesOf(req).includes(QA_TOOL));
    assert.equal(linesOf(promptOf(req))[5], riskLine("3 条开放需求"));

    state = { goalActive: false, openRequirementsCount: 0, hasActiveChildren: true };
    const child = await open();
    assert.ok(toolNamesOf(child).includes(QA_TOOL));
    assert.equal(linesOf(promptOf(child))[5], riskLine("运行中子会话或后台任务"));
    assert.equal(calls, 4, "每次打开都读取一次实时状态");
  } finally { await handlers.dispose(); }
});

test("R128-B06/B07/B08 提供器抛错/reject/挂起超时/null：静默降级不阻断打开，工具与通用规范仍附着", async () => {
  const scenarios: Array<{ name: string; resolver: () => any; options?: Record<string, unknown> }> = [
    { name: "同步抛错", resolver: () => { throw new Error("secret token=abc get failed"); } },
    { name: "异步 reject", resolver: async () => { throw new Error("secret token=abc reject"); } },
    { name: "挂起超时", resolver: () => new Promise(() => {}), options: { scrollRiskTimeoutMs: 25 } },
    { name: "返回 null", resolver: () => null },
    { name: "异步返回 null", resolver: async () => null },
  ];
  for (const scenario of scenarios) {
    const started = Date.now();
    const f = await directOpen({ resolveScrollRisk: scenario.resolver, ...(scenario.options ?? {}) });
    try {
      const elapsed = Date.now() - started;
      assert.ok(f.out, `${scenario.name}: open.before 不得被阻断`);
      assert.ok(toolNamesOf(f.out).includes(QA_TOOL), `${scenario.name}: 工具仍正常附着`);
      const prompt = promptOf(f.out);
      assert.ok(prompt.includes(QA_HEADING), `${scenario.name}: 仍注入 QA 规范`);
      assert.ok(prompt.includes("普通一问一答") && prompt.includes("不要调用"), `${scenario.name}: 仍输出完整通用分流规则`);
      assert.equal(prompt.includes(STATE_PREFIX), false, `${scenario.name}: 降级为 null 时不输出实时状态行`);
      assert.equal(prompt.includes("secret"), false, `${scenario.name}: 异常原文不得泄露到提示词`);
      if (scenario.name === "挂起超时") assert.ok(elapsed < 1_000, `短超时后必须尽快继续，实际 ${elapsed}ms`);
    } finally { await f.dispose(); }
  }
});

test("R128-B09 子会话/后台/历史/非交互：不挂载工具不注入规范且不触发 resolveScrollRisk 读取", async () => {
  let reads = 0;
  const options = { resolveScrollRisk: () => { reads += 1; return { goalActive: true }; } };
  const cases: Array<[string, Record<string, unknown>]> = [
    ["parent-agent-id", { labels: { "paseo.parent-agent-id": "p" } }],
    ["parent-server-id", { labels: { "paseo.parent-server-id": "srv" } }],
    ["dsh worker", { labels: { "dsh-orchestrator.role": "worker" } }],
    ["parentAgentId", { parentAgentId: "p" }],
    ["parentAgent", { parentAgent: { id: "p" } }],
    ["background", { background: true }],
    ["history", { purpose: "history" }],
    ["non-interactive", { purpose: "other" }],
  ];
  for (const [name, request] of cases) {
    const f = await directOpen(options, { request });
    try {
      assert.equal(f.out, undefined, `${name}: 不得附着 QA 工具或提示词`);
    } finally { await f.dispose(); }
  }
  assert.equal(reads, 0, "子会话/后台/历史/非交互不得触发实时状态读取");
});

test("R128-B10 工具描述分流同步：会刷屏时使用、答完即停不要调用，保留既有禁止项与 token", async () => {
  const f = await directOpen();
  try {
    const tool = qaToolOf(f.out);
    assert.ok(tool, "必须附着 publish_qa_answer");
    const description = String(tool.description ?? "");
    for (const token of [
      "会刷屏时使用", "答完即停不要调用", "目标模式", "在跑子会话", "后台任务", "开放需求",
      "答案留在聊天底部不会被刷掉", "不要调用 publish_qa_answer",
    ]) {
      assert.ok(description.includes(token), `工具描述缺少分流语义「${token}」: ${description}`);
    }
    for (const token of [
      QA_TOOL, "明确提问", "原理", "取舍", "方案对比", "聊天批注", "正常回复", "精炼问题",
      "言简意赅", "突出重点", "极简 Markdown", "小标题", "短列表", "少量加粗", "宽表格", "大段原始日志",
      "用户标已读后该回答会从面板移除", "派单汇报", "子会话", "waiting", "request_user_choices", "answerId",
    ]) {
      assert.ok(description.includes(token), `工具描述既有约束丢失「${token}」: ${description}`);
    }
    assert.equal(description.includes("供用户随时回看") || description.includes("供随时回看"), false);
  } finally { await f.dispose(); }
});

test("R128-B11 能力降级维持原契约：tools=false / appendSystemPrompt=false / disabledTools 不泄露状态行", async () => {
  let reads = 0;
  const options = { resolveScrollRisk: () => { reads += 1; return { goalActive: true }; } };
  const f = await directOpen(options, { request: { capabilities: { tools: false, appendSystemPrompt: true, disabledTools: [] } } });
  try {
    assert.equal(toolNamesOf(f.out).includes(QA_TOOL), false);
    assert.equal(promptOf(f.out), "", "无工具时不注入 QA 规范也不输出状态行");
  } finally { await f.dispose(); }
  const g = await directOpen(options, { request: { capabilities: { tools: true, appendSystemPrompt: false, disabledTools: [] } } });
  try {
    assert.ok(toolNamesOf(g.out).includes(QA_TOOL));
    assert.equal((g.out?.appendSystemPrompt ?? []).length, 0, "appendSystemPrompt=false 时不注入任何规范/状态行");
  } finally { await g.dispose(); }
  const h = await directOpen(options, { request: { capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [QA_TOOL] } } });
  try {
    assert.equal(toolNamesOf(h.out).includes(QA_TOOL), false);
    assert.equal(promptOf(h.out), "", "工具被禁用时同步不注入规范也不输出状态行");
  } finally { await h.dispose(); }
  assert.equal(reads, 0, "不会注入任何提示词/工具时无需读取实时状态");
});

// ---------------------------------------------------------------------------
// C. 统一入口 contribute 集成（真实只读派生）
// ---------------------------------------------------------------------------

function createContributePaseo(options: { supportsGet?: boolean } = {}) {
  const records = new Map<string, any>();
  const calls = {
    get: [] as string[],
    refresh: [] as string[],
    list: [] as any[],
    send: [] as any[],
    setMetadata: [] as any[],
  };
  let getFailure: Error | null = null;
  let getHang = false;
  const snapshotOf = (agentId: string) => {
    const record = records.get(agentId);
    if (!record) return null;
    const rawMetadata = record.metadata;
    const snapshotMetadata = typeof rawMetadata === "object" && rawMetadata !== null && !Array.isArray(rawMetadata)
      ? { ...rawMetadata }
      : rawMetadata;
    const snapshot: any = {
      id: agentId,
      provider: "test",
      cwd: "",
      title: null,
      labels: { ...(record.labels ?? {}) },
      parentAgentId: record.parentAgentId ?? null,
      background: record.background ?? false,
      archivedAt: record.archivedAt ?? null,
      metadata: snapshotMetadata,
    };
    if ("waitingOn" in record) snapshot.waitingOn = record.waitingOn;
    if ("localWaitingOn" in record) snapshot.localWaitingOn = record.localWaitingOn;
    if ("backgroundWork" in record) snapshot.backgroundWork = record.backgroundWork === undefined ? undefined : { ...record.backgroundWork };
    return snapshot;
  };
  const api: any = {
    agents: {
      async list(listOptions?: any) {
        calls.list.push(listOptions);
        return {
          entries: [],
          pageInfo: { hasMore: false },
          subscription: { ready: Promise.resolve(), subscribe: () => () => {}, release: async () => {} },
        };
      },
      ref(agentId: string) {
        return {
          id: agentId,
          async refresh() {
            calls.refresh.push(agentId);
            const snapshot = snapshotOf(agentId);
            return snapshot ? { agent: snapshot, project: null } : null;
          },
          async setMetadata(patch: Record<string, unknown>) {
            calls.setMetadata.push({ agentId, patch });
            const record = records.get(agentId);
            if (!record) return;
            for (const [key, value] of Object.entries(patch)) {
              if (value === null) delete record.metadata[key];
              else record.metadata[key] = value;
            }
          },
          async send(...args: any[]) { calls.send.push({ agentId, args }); },
          timeline: { async refetch() { return { entries: [], hasOlder: false, hasNewer: false, startCursor: null, endCursor: null, error: null }; } },
          queue: { async list() { return { items: [] }; } },
        };
      },
    },
  };
  if (options.supportsGet !== false) {
    api.agents.get = async (agentId: string) => {
      calls.get.push(agentId);
      if (getHang) return await new Promise(() => {});
      if (getFailure) throw getFailure;
      return snapshotOf(agentId);
    };
  }
  return {
    api, calls, records,
    seed(agentId: string, seed: Record<string, unknown> = {}) {
      const base = { metadata: {}, waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 0 } };
      const merged: any = { ...base, ...seed };
      if (seed.metadata !== undefined) {
        merged.metadata = typeof seed.metadata === "object" && seed.metadata !== null && !Array.isArray(seed.metadata)
          ? { ...(seed.metadata as Record<string, unknown>) }
          : seed.metadata;
      }
      records.set(agentId, merged);
      return merged.metadata as Record<string, unknown>;
    },
    failGet(error: Error | null) { getFailure = error; },
    hangGet(value: boolean) { getHang = value; },
  };
}

async function openThroughContribute(
  seed: Record<string, unknown>,
  openOptions: {
    supportsGet?: boolean;
    getFailure?: Error;
    getHang?: boolean;
    request?: Record<string, unknown>;
    seedId?: string;
  } = {},
) {
  const fake = createContributePaseo({ supportsGet: openOptions.supportsGet });
  const seedId = openOptions.seedId ?? "a1";
  const metadata = fake.seed(seedId, seed);
  if (openOptions.getFailure) fake.failGet(openOptions.getFailure);
  if (openOptions.getHang) fake.hangGet(true);
  const hooks = new Map<string, (...args: any[]) => any>();
  const server: any = {
    addHook(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); return () => { hooks.delete(name); }; },
    handle() {},
    registerSettings(definition: any) {
      return {
        read: async () => ({ status: "ready", revision: "test", values: definition.schema.parse({}) }),
        subscribe: () => () => {},
      };
    },
  };
  const cleanup = contribute(server, { autoWake: false, log: () => {} } as any);
  const requestMetadata = typeof metadata === "object" && metadata !== null && !Array.isArray(metadata)
    ? { ...(metadata as Record<string, unknown>) }
    : metadata;
  const request = baseRequest({ agentId: seedId, reason: "refresh", metadata: requestMetadata, ...(openOptions.request ?? {}) });
  let out: any;
  try {
    out = await hooks.get("agent.open.before")!({ request }, { paseo: fake.api });
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { out, fake, request, cleanup };
}

test("R128-C01 统一入口纯普通根会话：工具仍挂载，注入通用分流规则与请勿调用实时提示，零写盘零发送", async () => {
  const f = await openThroughContribute({ metadata: {}, waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 0 } });
  try {
    const names = toolNamesOf(f.out);
    assert.ok(names.includes(QA_TOOL), `统一入口纯普通根会话仍必须挂载 ${QA_TOOL}: ${names.join(",")}`);
    const prompt = promptOf(f.out);
    assert.ok(prompt.includes(QA_HEADING));
    assert.ok(prompt.includes("普通一问一答") && prompt.includes("不要调用"), "通用分流规则完整");
    assert.equal(linesOf(prompt)[5], RISK_FALSE_LINE, "纯普通根会话实时行必须是请勿调用");
    assert.ok(prompt.includes("请勿调用 publish_qa_answer"));
    assert.equal(f.fake.calls.get.includes("a1"), true, "应读取当前会话实时状态");
    assert.equal(f.fake.calls.get.filter(id => id === "a1").length, 1, "仅一次轻量单会话读");
    assert.equal(f.fake.calls.setMetadata.length, 0, "open.before 实时派生只读零写盘");
    assert.equal(f.fake.calls.send.length, 0, "open.before 实时派生零发送");
  } finally { await f.cleanup(); }
});

test("R128-C02 统一入口活跃目标根会话：注入存在持续执行或刷屏风险（活跃目标模式）请同步调用", async () => {
  const metadata = { [GOAL_METADATA_KEY]: activeGoalDoc("a1") };
  const f = await openThroughContribute({ metadata });
  try {
    assert.ok(toolNamesOf(f.out).includes(QA_TOOL));
    const prompt = promptOf(f.out);
    const lines = linesOf(prompt);
    assert.equal(lines.length, 6);
    assert.equal(lines[5], riskLine("活跃目标模式"));
    assert.ok(prompt.includes("存在持续执行或刷屏风险（活跃目标模式）"));
    assert.ok(prompt.includes("请同步调用 publish_qa_answer"));
    assert.equal(prompt.includes("请勿调用"), false);
    assert.equal(prompt.includes(RISK_FALSE_LINE), false);
  } finally { await f.cleanup(); }
});

test("R128-C03/C04/C05 统一入口普通根会话等待子会话或后台任务：waitingOn/localWaitingOn/backgroundWork 均命中", async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["waitingOn=1", { waitingOn: 1, localWaitingOn: 0, backgroundWork: { count: 0 } }],
    ["localWaitingOn=1", { waitingOn: 0, localWaitingOn: 1, backgroundWork: { count: 0 } }],
    ["backgroundWork.count=1", { waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 1 } }],
    ["backgroundWork.count=2 且 waitingOn 缺省", { backgroundWork: { count: 2 } }],
  ];
  for (const [name, live] of cases) {
    const f = await openThroughContribute({ metadata: {}, ...live });
    try {
      assert.ok(toolNamesOf(f.out).includes(QA_TOOL), `${name}: 工具仍挂载`);
      const prompt = promptOf(f.out);
      assert.equal(linesOf(prompt)[5], riskLine("运行中子会话或后台任务"), `${name}: 实时原因不精确`);
      assert.ok(prompt.includes("存在持续执行或刷屏风险（运行中子会话或后台任务）"));
      assert.ok(prompt.includes("请同步调用 publish_qa_answer"));
    } finally { await f.cleanup(); }
  }
});

test("R128-C06/C07 统一入口开放需求：逐状态与混合清单仅统计 open 需求并精确计数", async () => {
  const cases: Array<[string, unknown[], number]> = [
    ["仅 in_progress", [requirementItem(1, "in_progress")], 1],
    ["仅 pending", [requirementItem(1, "pending")], 1],
    ["仅 waiting", [requirementItem(1, "waiting")], 1],
    ["pending+in_progress", [requirementItem(1, "pending"), requirementItem(2, "in_progress")], 2],
    ["三态混合", [requirementItem(1, "pending"), requirementItem(2, "in_progress"), requirementItem(3, "waiting")], 3],
    [
      "含 done/cancelled/merged 不计入",
      [
        requirementItem(1, "in_progress"),
        requirementItem(2, "pending"),
        requirementItem(3, "waiting"),
        requirementItem(4, "done"),
        requirementItem(5, "cancelled"),
        requirementItem(6, "cancelled", { mergedInto: "R1" }),
      ],
      3,
    ],
    ["全部 done/cancelled/merged 无开放需求", [requirementItem(1, "done"), requirementItem(2, "cancelled"), requirementItem(3, "cancelled", { mergedInto: "R1" })], 0],
  ];
  for (const [name, items, expected] of cases) {
    const metadata = { [REQUIREMENT_METADATA_KEY]: requirementDoc("a1", items) };
    const f = await openThroughContribute({ metadata });
    try {
      assert.ok(toolNamesOf(f.out).includes(QA_TOOL), `${name}: 工具仍挂载`);
      const prompt = promptOf(f.out);
      if (expected === 0) {
        assert.equal(linesOf(prompt)[5], RISK_FALSE_LINE, `${name}: 无开放需求应判定无风险`);
      } else {
        assert.equal(linesOf(prompt)[5], riskLine(`${expected} 条开放需求`), `${name}: 开放需求计数/原因不精确`);
        assert.ok(prompt.includes(`存在持续执行或刷屏风险（${expected} 条开放需求）`));
        assert.ok(prompt.includes("请同步调用 publish_qa_answer"));
      }
    } finally { await f.cleanup(); }
  }
});

test("R128-C08/C09 统一入口暂停/停止/关闭目标不算活跃：仅暂停目标+全部 done+waitingOn=0 判定无风险请勿调用", async () => {
  const doneRequirements = requirementDoc("a1", [requirementItem(1, "done"), requirementItem(2, "done")]);
  const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    [
      "仅已暂停目标 + 全部 done 需求 + waitingOn=0",
      { [GOAL_METADATA_KEY]: activeGoalDoc("a1", { paused: true }), [REQUIREMENT_METADATA_KEY]: doneRequirements },
      { waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 0 } },
    ],
    ["已停止目标 obstruction=user_stopped", { [GOAL_METADATA_KEY]: activeGoalDoc("a1", { obstruction: { reason: "user_stopped", since: 1_900_000_000_001 } }) }, {}],
    ["受阻目标 obstruction=turn_failed", { [GOAL_METADATA_KEY]: activeGoalDoc("a1", { obstruction: { reason: "turn_failed", since: 1_900_000_000_001 } }) }, {}],
    ["已完成目标 status=completed", { [GOAL_METADATA_KEY]: activeGoalDoc("a1", { status: "completed", active: false }) }, {}],
    ["已取消目标 status=cancelled", { [GOAL_METADATA_KEY]: activeGoalDoc("a1", { status: "cancelled", active: false }) }, {}],
    ["已删除目标 status=deleted", { [GOAL_METADATA_KEY]: activeGoalDoc("a1", { status: "deleted", active: false }) }, {}],
    ["归档目标 archivedAt 非空", { [GOAL_METADATA_KEY]: activeGoalDoc("a1", { archivedAt: 1_900_000_000_002 }) }, {}],
    ["active=false 但 status 仍 active", { [GOAL_METADATA_KEY]: activeGoalDoc("a1", { active: false }) }, {}],
  ];
  for (const [name, metadata, live] of cases) {
    const f = await openThroughContribute({ metadata, waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 0 }, ...live });
    try {
      assert.ok(toolNamesOf(f.out).includes(QA_TOOL), `${name}: 工具仍挂载`);
      const prompt = promptOf(f.out);
      assert.equal(linesOf(prompt)[5], RISK_FALSE_LINE, `${name}: 不应判定为目标活跃刷屏风险`);
      assert.ok(prompt.includes("请勿调用 publish_qa_answer"));
      assert.ok(prompt.includes("存在持续执行或刷屏风险") === false);
    } finally { await f.cleanup(); }
  }
});

test("R128-C10 统一入口三因组合：原因文案精确列出活跃目标模式 / 运行中子会话或后台任务 / N 条开放需求", async () => {
  const metadata = {
    [GOAL_METADATA_KEY]: activeGoalDoc("a1"),
    [REQUIREMENT_METADATA_KEY]: requirementDoc("a1", [requirementItem(1, "in_progress"), requirementItem(2, "waiting")]),
  };
  const f = await openThroughContribute({ metadata, waitingOn: 0, localWaitingOn: 1, backgroundWork: { count: 2 } });
  try {
    assert.ok(toolNamesOf(f.out).includes(QA_TOOL));
    const prompt = promptOf(f.out);
    assert.equal(linesOf(prompt)[5], riskLine("活跃目标模式 / 运行中子会话或后台任务 / 2 条开放需求"));
    assert.ok(prompt.includes("存在持续执行或刷屏风险（活跃目标模式 / 运行中子会话或后台任务 / 2 条开放需求）"));
    assert.ok(prompt.includes("请同步调用 publish_qa_answer"));
  } finally { await f.cleanup(); }
});

test("R128-C11/C13 统一入口 fail-safe：agents.get 抛错、目标/需求 metadata 损坏或错属均降级，不阻断打开且通用规范与工具仍附着", async () => {
  const cases: Array<{ name: string; seed?: Record<string, unknown>; getFailure?: Error; supportsGet?: boolean }> = [
    { name: "agents.get 抛错", seed: { metadata: {} }, getFailure: new Error("secret transport token=xyz") },
    { name: "目标 metadata 损坏", seed: { metadata: { [GOAL_METADATA_KEY]: { version: 1, agentId: "a1", active: "yes", status: "nonsense" } } } },
    { name: "目标 metadata 为裸字符串", seed: { metadata: { [GOAL_METADATA_KEY]: "broken-goal" } } },
    { name: "目标 metadata 归属不符", seed: { metadata: { [GOAL_METADATA_KEY]: activeGoalDoc("other-agent") } } },
    { name: "需求 metadata 损坏", seed: { metadata: { [REQUIREMENT_METADATA_KEY]: { version: 1, agentId: "a1", items: "not-array" } } } },
    { name: "需求 metadata 归属不符", seed: { metadata: { [REQUIREMENT_METADATA_KEY]: requirementDoc("other-agent", [requirementItem(1, "pending")]) } } },
    { name: "metadata 本身为非对象", seed: { metadata: "corrupt-metadata" } },
  ];
  for (const scenario of cases) {
    const f = await openThroughContribute(scenario.seed ?? {}, {
      ...(scenario.getFailure ? { getFailure: scenario.getFailure } : {}),
      ...(scenario.supportsGet === false ? { supportsGet: false } : {}),
    });
    try {
      assert.ok(f.out, `${scenario.name}: open.before 不得被阻断`);
      assert.ok(toolNamesOf(f.out).includes(QA_TOOL), `${scenario.name}: 工具仍必须正常附着`);
      const prompt = promptOf(f.out);
      assert.ok(prompt.includes(QA_HEADING), `${scenario.name}: 仍注入 QA 规范`);
      assert.ok(prompt.includes("普通一问一答") && prompt.includes("不要调用"), `${scenario.name}: 仍输出完整通用分流规则`);
      assert.equal(prompt.includes(STATE_PREFIX), false, `${scenario.name}: fail-safe 降级为 null 不输出任何实时状态行`);
      assert.equal(prompt.includes("secret"), false, `${scenario.name}: 异常原文不得泄露`);
    } finally { await f.cleanup(); }
  }
});

test("R128-C12 统一入口超时 fail-safe：agents.get 挂起短超时后降级，工具与通用规范仍正常附着", async () => {
  const started = Date.now();
  const f = await openThroughContribute({ metadata: {} }, { getHang: true });
  try {
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2_000, `open.before 必须在短超时内继续，实际 ${elapsed}ms`);
    assert.ok(f.out, "超时不得阻断会话打开");
    assert.ok(toolNamesOf(f.out).includes(QA_TOOL), "超时后工具仍正常附着");
    const prompt = promptOf(f.out);
    assert.ok(prompt.includes("普通一问一答") && prompt.includes("不要调用"));
    assert.equal(prompt.includes(STATE_PREFIX), false, "超时降级为 null 不输出实时状态行");
  } finally { await f.cleanup(); }
});

test("R128-C14 统一入口 0.22.4 兼容：无 agents.get 时走单会话 ref.refresh 轻量读并派生实时状态", async () => {
  const metadata = { [GOAL_METADATA_KEY]: activeGoalDoc("a1") };
  const f = await openThroughContribute({ metadata }, { supportsGet: false });
  try {
    assert.ok(toolNamesOf(f.out).includes(QA_TOOL));
    const prompt = promptOf(f.out);
    assert.equal(linesOf(prompt)[5], riskLine("活跃目标模式"));
    assert.ok(f.fake.calls.refresh.includes("a1"), "无 agents.get 时必须使用 ref(agentId).refresh() 单会话权威新鲜读");
    assert.equal(f.fake.calls.get.length, 0, "无 agents.get 时不调用不存在的读取接口");
  } finally { await f.cleanup(); }
});

test("R128-C15 统一入口子会话与后台会话：彻底不挂载工具、不注入规范、不触发实时读取", async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["parent-agent-id", { request: { labels: { "paseo.parent-agent-id": "parent" } } }],
    ["labels parent-server-id", { request: { labels: { "paseo.parent-server-id": "srv" } } }],
    ["parentAgentId", { request: { parentAgentId: "parent" } }],
    ["background", { request: { background: true } }],
  ];
  for (const [name, opts] of cases) {
    const f = await openThroughContribute({ metadata: {} }, { supportsGet: false, ...opts });
    try {
      assert.equal(toolNamesOf(f.out).includes(QA_TOOL), false, `${name}: 不得挂载 ${QA_TOOL}`);
      assert.equal(promptOf(f.out), "", `${name}: 不得注入【问答面板工具规范】`);
      assert.equal(f.fake.calls.get.length, 0, `${name}: 不触发 agents.get`);
      assert.equal(f.fake.calls.refresh.includes("a1"), false, `${name}: 不触发实时 refresh 读取`);
    } finally { await f.cleanup(); }
  }
});

test("R128-C17 统一入口多次打开状态切换：普通→活跃目标→开放需求→运行中子会话，每次均挂载工具并注入对应实时提示", async () => {
  const fake = createContributePaseo();
  const metadata = fake.seed("a1", { metadata: {}, waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 0 } });
  const hooks = new Map<string, (...args: any[]) => any>();
  const server: any = {
    addHook(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); return () => { hooks.delete(name); }; },
    handle() {},
    registerSettings(definition: any) {
      return { read: async () => ({ status: "ready", revision: "test", values: definition.schema.parse({}) }), subscribe: () => () => {} };
    },
  };
  const cleanup = contribute(server, { autoWake: false, log: () => {} } as any);
  const open = async () => await hooks.get("agent.open.before")!
    ({ request: baseRequest({ agentId: "a1", reason: "refresh", metadata: { ...metadata } }) }, { paseo: fake.api }) as any;
  try {
    const record = fake.records.get("a1")!;
    const ordinary = await open();
    assert.ok(toolNamesOf(ordinary).includes(QA_TOOL));
    assert.equal(linesOf(promptOf(ordinary))[5], RISK_FALSE_LINE);

    record.metadata[GOAL_METADATA_KEY] = activeGoalDoc("a1");
    const goal = await open();
    assert.ok(toolNamesOf(goal).includes(QA_TOOL), "状态切换后仍挂载工具");
    assert.equal(linesOf(promptOf(goal))[5], riskLine("活跃目标模式"));

    delete record.metadata[GOAL_METADATA_KEY];
    record.metadata[REQUIREMENT_METADATA_KEY] = requirementDoc("a1", [requirementItem(1, "pending")]);
    const requirement = await open();
    assert.ok(toolNamesOf(requirement).includes(QA_TOOL));
    assert.equal(linesOf(promptOf(requirement))[5], riskLine("1 条开放需求"));

    delete record.metadata[REQUIREMENT_METADATA_KEY];
    record.waitingOn = 2;
    const child = await open();
    assert.ok(toolNamesOf(child).includes(QA_TOOL));
    assert.equal(linesOf(promptOf(child))[5], riskLine("运行中子会话或后台任务"));
  } finally { await cleanup(); }
});
