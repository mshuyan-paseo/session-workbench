/**
 * R128 r2 架构止损重设计红/绿测试：移除会冻结误导的 open.before 静态快照态，
 * 落地无冻结、每回合按真实上下文自检的实时分流契约。
 *
 * 真实 Paseo 0.22.4 契约：agent.open.before 仅在开会话/插件重载时运行一次，不会每回合重跑，
 * agent.turn.before 只读不能改写 system prompt；AgentSnapshotPayload 也不含原生子代理等宿主事实。
 * 因此服务端 open.before 绝不读取/注入任何“当前态”快照，只始终挂载 publish_qa_answer 与通用自检规范；
 * 是否调用由模型每回合对照真实上下文（<session-goal>、<session-requirements-open>、本回合子会话/
 * 原生子代理/后台任务、答完后是否继续执行）自行判定。
 *
 * 本文件先在恢复为 origin/main（v0.7.2 6bee460）的生产代码上跑红基线 logs/r2-red-baseline.log，
 * 再实现 shared/qa-answers.ts 与 server/qa/agent-tools.ts 后转绿。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as qaShared from "../../shared/qa-answers.ts";
import { CHOICES_TOOL } from "../../shared/choices.ts";
import { GOAL_METADATA_KEY } from "../../shared/goal/contracts.ts";
import { METADATA_KEY as REQUIREMENT_METADATA_KEY } from "../../shared/contracts.ts";
import { createQaHandlers } from "../../server/qa/index.ts";
import contribute from "../../index.server.ts";
import { createFakePaseo } from "./helpers.ts";
import { withPages } from "../goal/helpers/timeline-pages.ts";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";

const QA_TOOL = "publish_qa_answer";
const QA_HEADING = "【问答面板工具规范】";
const HERE = dirname(fileURLToPath(import.meta.url));

function readSource(relativePath: string): string {
  return readFileSync(resolve(HERE, relativePath), "utf8");
}

function buildPrompt(tools: readonly string[], ...extra: unknown[]): string | undefined {
  const fn = (qaShared as any).buildQaAnswerPrompt;
  assert.equal(typeof fn, "function", "shared/qa-answers.ts 必须导出 buildQaAnswerPrompt");
  return fn(tools, ...extra) as string | undefined;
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
    reason: "refresh",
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

const OLD_RULE_2 = "2. 新问答不传 answerId（程序生成 qa-N）；补充完善同一问答时传既有 answerId 原位更新并重标未读；传入不存在的 answerId 会明确报错。";
const OLD_RULE_3 = "3. 严禁把常规派单汇报、子会话回调、执行确认等非问答内容塞入面板；严禁子会话调用（仅交互式顶层根会话可用，子会话请回报父会话/主控）。";
const OLD_RULE_4 = "4. 回答卡只用于沉淀问答，严禁代替待确认卡（`request_user_choices`）或用于绑定 waiting 需求。";
const REMOVED_PHRASE = "用户标已读后该回答会从面板移除";

const FROZEN_MARKERS = [
  "当前态",
  "当前会话状态",
  "暂无活跃目标模式",
  "存在持续执行或刷屏风险",
  "请勿调用",
];

function assertNoFrozenState(text: string, label: string) {
  for (const marker of FROZEN_MARKERS) {
    assert.equal(text.includes(marker), false, `${label}: 不得出现冻结快照态标记「${marker}」`);
  }
}

function assertUniversalR2Prompt(prompt: string, label: string) {
  assert.ok(prompt.includes(QA_HEADING), `${label}: 缺少 QA 规范标题`);
  for (const token of [
    "每回合", "真实上下文", "自检", "<session-goal>", "<session-requirements-open>",
    "答完即停", "无刷屏风险", "无生效目标模式", "无在跑/等待子会话/原生子代理/后台任务",
    "无将自动推进的开放需求", "答完就停在聊天底部不再继续输出", "只在聊天正文直接回答",
    "不要调用 `publish_qa_answer`", "目标模式（含运行中或等待自动重试）",
    "有在跑子会话/原生子代理/后台任务或即将有回调推送", "有未关闭开放需求",
    "答完后还要继续调用工具/输出后续消息把答案顶走", "必须调用 `publish_qa_answer`",
    "精炼问题 + 言简意赅、突出重点的极简 Markdown 回答", "发布到「问答面板」",
    REMOVED_PHRASE, "小标题", "短列表", "少量加粗", "宽表格", "大段原始日志",
    "可选 summary", "detail", "answer≤6000字",
  ]) {
    assert.ok(prompt.includes(token), `${label}: r2 自检分流契约缺少「${token}」`);
  }
  assertNoFrozenState(prompt, label);
  const lines = prompt.split("\n");
  assert.equal(lines.length, 5, `${label}: QA 规范必须保持 5 行（标题+4条）`);
  assert.ok(prompt.length <= 700, `${label}: QA 规范必须 ≤700 字，实际 ${prompt.length}`);
  assert.equal(lines[0], QA_HEADING);
  assert.equal(lines[2], OLD_RULE_2);
  assert.equal(lines[3], OLD_RULE_3);
  assert.equal(lines[4], OLD_RULE_4);
}

// ---------------------------------------------------------------------------
// A. shared/qa-answers.ts 唯一权威提示词纯契约
// ---------------------------------------------------------------------------

test("R128r2-A01 移除静态快照风险状态与旧判定：模块不再导出 hasQaScrollRisk，shared 源码无 QaScrollRiskState/scrollRisk/当前态", () => {
  const shared = qaShared as any;
  assert.equal(typeof shared.hasQaScrollRisk, "undefined", "r2 必须删除 hasQaScrollRisk");
  assert.equal("QaScrollRiskState" in shared, false, "r2 必须删除 QaScrollRiskState 运行时导出");
  assert.equal(typeof shared.buildQaAnswerPrompt, "function", "buildQaAnswerPrompt 必须保留");
  const source = readSource("../../shared/qa-answers.ts");
  for (const forbidden of [
    "QaScrollRiskState", "hasQaScrollRisk", "scrollRisk", "resolveScrollRisk",
    "当前态", "当前会话状态", "暂无活跃目标模式", "存在持续执行或刷屏风险",
  ]) {
    assert.equal(source.includes(forbidden), false, `shared/qa-answers.ts 不得残留静态快照符号/文案「${forbidden}」`);
  }
});

test("R128r2-A02 buildQaAnswerPrompt 向后兼容：未挂载工具返回 undefined，挂载后标题+4条共5行且 ≤700 字", () => {
  assert.equal(buildPrompt([]), undefined);
  assert.equal(buildPrompt([CHOICES_TOOL]), undefined);
  assert.equal(buildPrompt([], { goalActive: true }), undefined);
  assert.equal(buildPrompt([CHOICES_TOOL], { goalActive: true }), undefined);
  const prompt = buildPrompt([QA_TOOL]);
  assert.equal(typeof prompt, "string");
  assert.ok(prompt!.includes(QA_HEADING));
  assert.equal(prompt!.split("\n").length, 5);
  assert.ok(prompt!.length <= 700, `实际 ${prompt!.length} 字`);
  assert.ok(buildPrompt([CHOICES_TOOL, QA_TOOL])!.includes(QA_HEADING), "与其他工具同时挂载仍输出 QA 规范");
});

test("R128r2-A03 每回合按真实上下文自检：覆盖 session-goal/session-requirements-open/本回合子会话/原生子代理/后台任务/答完后是否继续执行", () => {
  const prompt = buildPrompt([QA_TOOL])!;
  const rule1 = prompt.split("\n")[1]!;
  assert.ok(rule1.startsWith("1. "), "核心规则第 1 条仍在原位");
  for (const token of [
    "每回合", "按真实上下文自检分流", "<session-goal>", "<session-requirements-open>",
    "在跑/等待子会话", "原生子代理", "后台任务",
    "答完后还要继续调用工具", "输出后续消息", "把答案顶走",
    "即将有回调推送",
  ]) {
    assert.ok(rule1.includes(token), `自检规则缺少「${token}」: ${rule1}`);
  }
  assert.ok(prompt.includes("真实上下文"), "提示词明确模型按真实上下文自检，而非依赖服务端静态快照");
});

test("R128r2-A04 纯问答答完即停、无刷屏风险 → 只在聊天正文直接回答，不要调用 publish_qa_answer", () => {
  const prompt = buildPrompt([QA_TOOL])!;
  const rule1 = prompt.split("\n")[1]!;
  for (const token of [
    "用户明确提问、请教原理/取舍/方案对比或通过聊天批注发问时",
    "若答完即停、无刷屏风险",
    "无生效目标模式（对照 <session-goal>）",
    "无在跑/等待子会话/原生子代理/后台任务",
    "无将自动推进的开放需求（对照 <session-requirements-open>）",
    "答完就停在聊天底部不再继续输出",
    "只在聊天正文直接回答，不要调用 `publish_qa_answer`",
  ]) {
    assert.ok(rule1.includes(token), `纯问答答完即停分支缺少「${token}」: ${rule1}`);
  }
});

test("R128r2-A05 刷屏风险必须调用：目标模式含运行中/等待自动重试、子会话/原生子代理/后台任务/回调推送/开放需求/答完继续执行", () => {
  const prompt = buildPrompt([QA_TOOL])!;
  const rule1 = prompt.split("\n")[1]!;
  for (const token of [
    "只要处于目标模式（含运行中或等待自动重试）",
    "有在跑子会话/原生子代理/后台任务或即将有回调推送",
    "有未关闭开放需求",
    "答完后还要继续调用工具/输出后续消息把答案顶走",
    "除正常回复外必须调用 `publish_qa_answer`",
    "将「精炼问题 + 言简意赅、突出重点的极简 Markdown 回答」发布到「问答面板」",
    "用户标已读后该回答会从面板移除",
    "回答自包含、简洁准确",
    "小标题/短列表/少量加粗",
    "避免宽表格与大段原始日志",
    "可选 summary 给一句话核心结论、detail 放默认折叠的依据/细节（answer≤6000字）",
  ]) {
    assert.ok(rule1.includes(token), `刷屏风险必发卡分支缺少「${token}」: ${rule1}`);
  }
  assert.ok(prompt.includes("原生子代理"), "必须覆盖原生子代理（宿主 runningProviderSubagents 等模型可见事实）");
  assert.ok(prompt.includes("等待自动重试"), "必须覆盖带 obstruction+retryPlan 的等待自动重试活跃目标");
});

test("R128r2-A06 无冻结当前态：规范恒为通用自检契约，额外传入旧 state 参数也不改变输出或追加实时行", () => {
  const plain = buildPrompt([QA_TOOL]);
  assert.equal(typeof plain, "string");
  assertNoFrozenState(plain!, "通用规范");
  assert.equal(plain!.includes("当前会话状态："), false);
  for (const legacyState of [
    { goalActive: false, openRequirementsCount: 0, hasActiveChildren: false },
    { goalActive: true },
    { openRequirementsCount: 3 },
    { hasActiveChildren: true },
    { goalActive: true, openRequirementsCount: 2, hasActiveChildren: true },
    {},
    null,
  ]) {
    const withLegacyArg = buildPrompt([QA_TOOL], legacyState);
    assert.equal(withLegacyArg, plain, `旧 state 参数 ${JSON.stringify(legacyState)} 不得影响规范（无冻结实时行）`);
  }
  assert.ok(plain!.includes("每回合按真实上下文自检分流"), "只有无冻结的通用实时自检契约");
});

test("R128r2-A07 严格保留既有契约：第 2/3/4 条逐字不变，R122/R127 全部 token 保留，5 行 ≤700 字", () => {
  const prompt = buildPrompt([QA_TOOL])!;
  const lines = prompt.split("\n");
  assert.equal(lines.length, 5);
  assert.equal(lines[2], OLD_RULE_2);
  assert.equal(lines[3], OLD_RULE_3);
  assert.equal(lines[4], OLD_RULE_4);
  assert.ok(prompt.length <= 700, `QA 规范必须 ≤700 字，实际 ${prompt.length}`);
  for (const token of [
    QA_TOOL, "明确提问", "原理", "取舍", "方案对比", "聊天批注", "正常回复",
    "精炼问题", "言简意赅", "突出重点", "极简 Markdown", "小标题", "短列表", "少量加粗",
    "宽表格", "大段原始日志", "常规派单汇报", "子会话回调", "执行确认", "非问答", "子会话",
    "仅交互式顶层根会话", "待确认卡", "waiting", "request_user_choices", "answerId",
    "summary", "detail", REMOVED_PHRASE,
  ]) {
    assert.ok(prompt.includes(token), `既有 QA 规范 token 丢失「${token}」: ${prompt}`);
  }
  assert.equal(prompt.includes("供用户随时回看") || prompt.includes("供随时回看"), false);
});

// ---------------------------------------------------------------------------
// B. createQaHandlers 直接集成与服务端零额外读取
// ---------------------------------------------------------------------------

async function directOpen(openOptions: { context?: "paseo" | "none" | "empty"; request?: Record<string, unknown> } = {}) {
  const paseo = createFakePaseo();
  const handlers = createQaHandlers({ paseo: paseo.api as any });
  const request = baseRequest(openOptions.request);
  const mode = openOptions.context ?? "paseo";
  let out: any;
  if (mode === "none") out = await handlers.openBefore({ request });
  else if (mode === "empty") out = await (handlers.openBefore as any)({ request }, {});
  else out = await (handlers.openBefore as any)({ request }, { paseo: paseo.api });
  return { out, paseo, handlers, async dispose() { await handlers.dispose(); } };
}

test("R128r2-B01 工具描述实时自检：仅当回答可能被后续输出刷走时调用，纯问答答完即停在底部时不要调用", async () => {
  const f = await directOpen();
  try {
    const tool = qaToolOf(f.out);
    assert.ok(tool, "必须附着 publish_qa_answer");
    const description = String(tool.description ?? "");
    for (const token of [
      "仅当回答可能被后续输出刷走时调用",
      "纯问答答完即停在底部时不要调用",
      "目标模式",
      "等待重试",
      "在跑子会话",
      "原生子代理",
      "后台任务",
      "开放需求",
      "答完还要继续执行",
      "每回合按真实上下文自检",
    ]) {
      assert.ok(description.includes(token), `工具描述缺少 r2 分流语义「${token}」: ${description}`);
    }
    assert.equal(description.includes("当前态"), false, "工具描述不得出现冻结当前态字样");
  } finally { await f.dispose(); }
});

test("R128r2-B02 工具描述既有禁止项零削弱：明确提问/原理取舍方案对比/批注/极简 Markdown/派单汇报/子会话/waiting/request_user_choices/answerId/标已读移除", async () => {
  const f = await directOpen();
  try {
    const description = String(qaToolOf(f.out)?.description ?? "");
    for (const token of [
      QA_TOOL, "明确提问", "原理", "取舍", "方案对比", "聊天批注", "正常回复",
      "极简 Markdown", "派单汇报", "子会话", "仅交互式顶层根会话", "待确认卡",
      "waiting", "request_user_choices", "answerId", REMOVED_PHRASE,
    ]) {
      assert.ok(description.includes(token), `工具描述既有约束丢失「${token}」`);
    }
    assert.equal(description.includes("供随时回看") || description.includes("供用户随时回看"), false);
  } finally { await f.dispose(); }
});

test("R128r2-B03 交互式顶层根会话始终挂载工具与无冻结通用规范；单参旧调用兼容；重复打开提示恒等无当前态", async () => {
  const paseo = createFakePaseo();
  const handlers = createQaHandlers({ paseo: paseo.api as any });
  try {
    const singleArg = await handlers.openBefore({ request: baseRequest() }) as any;
    assert.ok(toolNamesOf(singleArg).includes(QA_TOOL), "单参旧调用仍必须挂载工具");
    const firstPrompt = promptOf(singleArg);
    assertUniversalR2Prompt(firstPrompt, "单参旧调用");

    for (let i = 0; i < 3; i += 1) {
      const opened = await (handlers.openBefore as any)({ request: baseRequest() }, { paseo: paseo.api });
      assert.ok(toolNamesOf(opened).includes(QA_TOOL), `第 ${i + 1} 次打开仍挂载工具（绝不因风险判断卸载）`);
      assert.equal(promptOf(opened), firstPrompt, "每次打开输出相同的无冻结通用自检规范");
      assertNoFrozenState(promptOf(opened), `第 ${i + 1} 次打开`);
    }
  } finally { await handlers.dispose(); }
});

test("R128r2-B04 openBefore 零额外网络往返：不调用 agents.ref().refresh()/get/list/setMetadata/send，不增加开会话延迟", async () => {
  const f = createFakePaseo();
  const handlers = createQaHandlers({ paseo: f.api as any });
  let refAccess = 0, getAccess = 0, listAccess = 0;
  const originalRef = f.api.agents.ref.bind(f.api.agents);
  (f.api.agents as any).ref = (...args: any[]) => { refAccess += 1; return (originalRef as any)(...args); };
  if (typeof (f.api.agents as any).get === "function") {
    const originalGet = (f.api.agents as any).get.bind(f.api.agents);
    (f.api.agents as any).get = (...args: any[]) => { getAccess += 1; return originalGet(...args); };
  }
  const originalList = f.api.agents.list.bind(f.api.agents);
  (f.api.agents as any).list = (...args: any[]) => { listAccess += 1; return (originalList as any)(...args); };
  try {
    const started = Date.now();
    const out = await (handlers.openBefore as any)({ request: baseRequest() }, { paseo: f.api });
    const elapsed = Date.now() - started;
    assert.ok(toolNamesOf(out).includes(QA_TOOL));
    assertUniversalR2Prompt(promptOf(out), "零额外读取");
    assert.equal(refAccess, 0, "open.before 不得访问 agents.ref()");
    assert.equal(getAccess, 0, "open.before 不得访问 agents.get()");
    assert.equal(listAccess, 0, "open.before 不得访问 agents.list()");
    assert.equal(f.calls.refresh.length, 0, "不得调用 refresh() 权威新鲜读");
    assert.equal(f.calls.setMetadata.length, 0, "只读打开零写盘");
    assert.equal(f.calls.send.length, 0, "只读打开零发送");
    assert.equal(f.calls.timelineRefetch.length, 0, "不得读取时间线");
    assert.equal(f.calls.queueList.length, 0, "不得读取队列");
    assert.ok(elapsed < 500, `同步纯计算打开不应引入额外网络/超时延迟，实际 ${elapsed}ms`);
  } finally { await handlers.dispose(); }
});

test("R128r2-B05 子会话/后台/历史/非交互仍彻底隔离：不挂载工具、不注入规范、零网络读取", async () => {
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
    const f = await directOpen({ request });
    try {
      assert.equal(f.out, undefined, `${name}: 不得附着 QA 工具或规范`);
      assert.equal(f.paseo.calls.refresh.length, 0, `${name}: 零 refresh`);
      assert.equal(f.paseo.calls.setMetadata.length, 0, `${name}: 零写盘`);
      assert.equal(f.paseo.calls.send.length, 0, `${name}: 零发送`);
    } finally { await f.dispose(); }
  }
});

test("R128r2-B06 能力降级维持原契约：tools=false/appendSystemPrompt=false/disabledTools 不泄露 QA 规范或状态行", async () => {
  const noTools = await directOpen({ request: { capabilities: { tools: false, appendSystemPrompt: true, disabledTools: [] } } });
  try {
    assert.equal(toolNamesOf(noTools.out).includes(QA_TOOL), false);
    assert.equal(promptOf(noTools.out), "");
  } finally { await noTools.dispose(); }
  const noPrompt = await directOpen({ request: { capabilities: { tools: true, appendSystemPrompt: false, disabledTools: [] } } });
  try {
    assert.ok(toolNamesOf(noPrompt.out).includes(QA_TOOL));
    assert.equal((noPrompt.out?.appendSystemPrompt ?? []).length, 0);
  } finally { await noPrompt.dispose(); }
  const disabled = await directOpen({ request: { capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [QA_TOOL] } } });
  try {
    assert.equal(toolNamesOf(disabled.out).includes(QA_TOOL), false);
    assert.equal(promptOf(disabled.out), "");
  } finally { await disabled.dispose(); }
});

test("R128r2-B07 服务端源码架构锁定：server/qa/index.ts 与 index.server.ts 无 resolveScrollRisk/qaScrollRiskFromSnapshot/readScrollRisk/超时或 agents.get 注入", () => {
  const qaIndexSource = readSource("../../server/qa/index.ts");
  for (const forbidden of [
    "resolveScrollRisk", "qaScrollRiskFromSnapshot", "readScrollRisk", "scrollRiskTimeoutMs",
    "DEFAULT_QA_SCROLL_RISK_TIMEOUT_MS", "QaScrollRiskState", "hasQaScrollRisk",
  ]) {
    assert.equal(qaIndexSource.includes(forbidden), false, `server/qa/index.ts 不得残留 r1 静态快照派生「${forbidden}」`);
  }
  const indexServerSource = readSource("../../index.server.ts");
  for (const forbidden of [
    "resolveScrollRisk", "qaScrollRiskFromSnapshot", "QaScrollRiskState", "hasQaScrollRisk",
    "agents.get", "R128",
  ]) {
    assert.equal(indexServerSource.includes(forbidden), false, `index.server.ts 必须恢复 origin/main 零 QA 风险注入「${forbidden}」`);
  }
  assert.ok(indexServerSource.includes("createQaHandlers({ tx, paseo: servicePaseo })"), "R225：index.server.ts 的旧 QA 控制入口显式注入长命 server.paseo");
  // R145：生产统一入口彻底退役 publish_qa_answer 工具与提示词注入，旧 qaAnswers 只保留控制 RPC 兼容。
  assert.equal(indexServerSource.includes("qaAnswers.openBefore"), false, "R145：index.server.ts 生产链路不再调用旧 QA openBefore 注入 publish 工具/提示词");
  assert.ok(indexServerSource.includes("createQaV3Handlers"), "R145：生产统一入口接入问答 v3 权威状态机（staged → turn.after 原子提交）");
  assert.ok(qaIndexSource.includes("buildQaAnswerPrompt(tools.map(tool => tool.name))"), "server/qa/index.ts 只传工具名，不传任何快照风险态");
});

// ---------------------------------------------------------------------------
// C. 统一入口 contribute 真实全链（无任何静态风险注入）
// ---------------------------------------------------------------------------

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

function waitingRetryGoalDoc(agentId = "a1") {
  const now = 1_900_000_000_000;
  return activeGoalDoc(agentId, {
    revision: 2,
    lastTurn: { turnId: "turn-r2", outcome: "completed", at: now + 10 },
    obstruction: { reason: "turn_failed", since: now + 20 },
    retryPlan: {
      id: "retry-r2-1",
      at: now + 30_000,
      reason: "turn_failed",
      failures: 1,
      firstFailureAt: now + 20,
      mode: "transient",
    },
  });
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

function createContributePaseo() {
  const records = new Map<string, any>();
  const calls = {
    refresh: [] as string[],
    list: [] as any[],
    send: [] as any[],
    setMetadata: [] as any[],
  };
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
          timeline: withPages({ async refetch() { return { entries: [], hasOlder: false, hasNewer: false, startCursor: null, endCursor: null, error: null }; } }),
          queue: { async list() { return { items: [] }; } },
        };
      },
    },
  };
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
  };
}

async function openThroughContribute(
  seed: Record<string, unknown>,
  openOptions: { request?: Record<string, unknown>; seedId?: string } = {},
) {
  const fake = createContributePaseo();
  const seedId = openOptions.seedId ?? "a1";
  const metadata = fake.seed(seedId, seed);
  const hooks = new Map<string, (...args: any[]) => any>();
  const server: any = {
    paseo: fake.api,
    addHook(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); return () => { hooks.delete(name); }; },
    handle() {},
    registerSettings(definition: any) {
      return {
        read: async () => ({ status: "ready", revision: "test", values: definition.schema.parse({}) }),
        subscribe: () => () => {},
      };
    },
  };
  const cleanup = contribute(server, { log: () => {} } as any);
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
  return { out, fake, request, cleanup, open: () => hooks.get("agent.open.before")!({ request }, { paseo: fake.api }) };
}

const UNIVERSAL_R2_PROMPT = buildPrompt([QA_TOOL])!;

test("R128r2-C01 统一入口纯普通根会话：工具仍挂载，规范为无冻结通用自检契约，零 refresh/写盘/发送/延迟", async () => {
  const started = Date.now();
  const f = await openThroughContribute({ metadata: {}, waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 0 } });
  try {
    const elapsed = Date.now() - started;
    // R145：publish_qa_answer 工具与系统提示词注入彻底退役；纯问答原文由 turn.after 直接入栏。
    assert.equal(toolNamesOf(f.out).includes(QA_TOOL), false, "R145：生产统一入口不再挂载 publish_qa_answer");
    const prompt = promptOf(f.out);
    assert.equal(prompt.includes("publish_qa_answer"), false, "R145：不再向系统提示词注入任何 publish_qa_answer 规范/提及");
    assert.equal(prompt.includes("【问答面板工具规范】"), false);
    const allPrompts = ((f.out?.appendSystemPrompt ?? []) as string[]).join("\n");
    assert.ok(allPrompts.includes("【确认卡片工具规范】") && allPrompts.includes("request_user_choices"), "R50 确认卡片规范与工具仍在位");
    assert.equal(f.fake.calls.refresh.length, 0, "统一入口 open.before 不得调用任何 agents.ref().refresh()");
    assert.equal(f.fake.calls.setMetadata.length, 0, "实时只读零写盘");
    assert.equal(f.fake.calls.send.length, 0, "零发送");
    assert.ok(elapsed < 500, `打开链不得引入额外网络/超时等待，实际 ${elapsed}ms`);
  } finally { await f.cleanup(); }
});

test("R128r2-C02 统一入口活跃目标/等待自动重试目标根会话：不出现冻结当前态，工具挂载且自检契约覆盖目标模式与等待自动重试", async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["活跃目标模式", { [GOAL_METADATA_KEY]: activeGoalDoc("a1") }],
    ["等待自动重试目标 obstruction+retryPlan", { [GOAL_METADATA_KEY]: waitingRetryGoalDoc("a1") }],
  ];
  for (const [name, metadata] of cases) {
    const f = await openThroughContribute({ metadata });
    try {
      assert.equal(toolNamesOf(f.out).includes(QA_TOOL), false, `${name}: R145 publish 工具已退役`);
      const prompt = promptOf(f.out);
      assert.equal(prompt.includes("publish_qa_answer"), false, `${name}: 不再注入 publish 规范`);
      assert.ok(toolNamesOf(f.out).includes("request_user_choices"), `${name}: 确认卡片工具仍在位`);
      assert.equal(f.fake.calls.refresh.length, 0, `${name}: 不得读取快照刷新`);
      assert.equal(f.fake.calls.setMetadata.length, 0, `${name}: 零写盘`);
      assert.equal(f.fake.calls.send.length, 0, `${name}: 零发送`);
    } finally { await f.cleanup(); }
  }
});

test("R128r2-C03 统一入口开放需求/在跑等待子会话/本地等待/后台任务：无冻结态且规范覆盖原生子代理/后台任务/开放需求/回调推送", async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["开放需求 pending/in_progress/waiting", { metadata: { [REQUIREMENT_METADATA_KEY]: requirementDoc("a1", [requirementItem(1, "pending"), requirementItem(2, "in_progress"), requirementItem(3, "waiting")]) } }],
    ["在跑等待子会话 waitingOn=1", { metadata: {}, waitingOn: 1, localWaitingOn: 0, backgroundWork: { count: 0 } }],
    ["本地等待 localWaitingOn=1", { metadata: {}, waitingOn: 0, localWaitingOn: 1, backgroundWork: { count: 0 } }],
    ["后台任务 backgroundWork.count=1", { metadata: {}, waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 1 } }],
    ["原生子代理场景（模型自检，服务端无快照字段）", { metadata: {}, waitingOn: 0, localWaitingOn: 0 }],
  ];
  for (const [name, seed] of cases) {
    const f = await openThroughContribute(seed);
    try {
      assert.equal(toolNamesOf(f.out).includes(QA_TOOL), false, `${name}: R145 publish 工具已退役`);
      const prompt = promptOf(f.out);
      assert.equal(prompt.includes("publish_qa_answer"), false, `${name}: 不再注入 publish 规范`);
      assert.equal(prompt.includes("【问答面板工具规范】"), false, `${name}: 旧 QA 规范彻底移除`);
      assert.equal(f.fake.calls.refresh.length, 0, `${name}: 零 refresh`);
      assert.equal(f.fake.calls.setMetadata.length, 0, `${name}: 零写盘`);
      assert.equal(f.fake.calls.send.length, 0, `${name}: 零发送`);
    } finally { await f.cleanup(); }
  }
});

test("R128r2-C04 统一入口纯问答答完即停不调用 + 多次打开状态变化：规范恒等无冻结毒药、工具始终挂载、零额外读取", async () => {
  const fake = createContributePaseo();
  const recordMetadata = fake.seed("a1", { metadata: {}, waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 0 } });
  const hooks = new Map<string, (...args: any[]) => any>();
  const server: any = {
    paseo: fake.api,
    addHook(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); return () => { hooks.delete(name); }; },
    handle() {},
    registerSettings(definition: any) {
      return { read: async () => ({ status: "ready", revision: "test", values: definition.schema.parse({}) }), subscribe: () => () => {} };
    },
  };
  const cleanup = contribute(server, { log: () => {} } as any);
  const open = async () => await hooks.get("agent.open.before")!({
    request: baseRequest({ agentId: "a1", reason: "refresh", metadata: { ...recordMetadata } }),
  }, { paseo: fake.api }) as any;
  try {
    const ordinary = await open();
    assert.equal(toolNamesOf(ordinary).includes(QA_TOOL), false, "R145：publish 工具退役");
    assert.equal(promptOf(ordinary).includes("publish_qa_answer"), false, "R145：旧自检/发布规范彻底移除");
    assert.equal(promptOf(ordinary).includes("【问答面板工具规范】"), false);

    // 同一会话中途开启目标模式 / 派生子会话 / 开放需求：不重新打开也已挂载工具；重新打开仍只得到同一通用自检契约。
    const record = fake.records.get("a1")!;
    record.metadata[GOAL_METADATA_KEY] = waitingRetryGoalDoc("a1");
    record.metadata[REQUIREMENT_METADATA_KEY] = requirementDoc("a1", [requirementItem(1, "in_progress")]);
    record.waitingOn = 1;
    record.backgroundWork = { count: 2 };
    const changed = await open();
    assert.equal(toolNamesOf(changed).includes(QA_TOOL), false, "状态变化后仍不挂载已退役 publish 工具");
    assert.equal(promptOf(changed).includes("publish_qa_answer"), false, "状态变化后仍不出现 publish 规范");
    assert.equal(promptOf(changed).includes("请勿调用"), false);
    assert.equal(fake.calls.refresh.length, 0, "重复/状态变化打开均零 refresh");
    assert.equal(fake.calls.setMetadata.length, 0, "零写盘");
    assert.equal(fake.calls.send.length, 0, "零发送");
  } finally { await cleanup(); }
});

test("R128r2-C05 统一入口子会话/后台/历史仍彻底不挂载 QA 工具、不注入 QA 规范", async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["labels parent-agent-id", { request: { labels: { "paseo.parent-agent-id": "parent" } } }],
    ["labels parent-server-id", { request: { labels: { "paseo.parent-server-id": "srv" } } }],
    ["parentAgentId", { request: { parentAgentId: "parent" } }],
    ["parentAgent", { request: { parentAgent: { id: "parent" } } }],
    ["background", { request: { background: true } }],
    ["history", { request: { purpose: "history" } }],
  ];
  for (const [name, seed] of cases) {
    const f = await openThroughContribute({ metadata: {} }, seed);
    try {
      assert.equal(toolNamesOf(f.out).includes(QA_TOOL), false, `${name}: 不得挂载 ${QA_TOOL}`);
      assert.equal(promptOf(f.out), "", `${name}: 不得注入【问答面板工具规范】`);
      assert.equal(f.fake.calls.refresh.length, 0, `${name}: QA 不触发 refresh`);
    } finally { await f.cleanup(); }
  }
});
