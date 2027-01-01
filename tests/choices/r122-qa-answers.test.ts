/**
 * R122 原始需求红/绿测试：独立「AI 回答」metadata 契约、服务端存储/工具/RPC、
 * 子会话硬拦截、容量淘汰、脱敏与 R112/跨仓隔离红线。
 *
 * 旧代码（v0.6.4 / 79988ce）上没有 shared/qa-answers.ts 与 server/qa/，
 * 所有动态导入/断言都逐条失败并给出精确红基线；实现后必须全部转绿。
 */
import test from "node:test";
import assert from "node:assert/strict";
import contribute from "../../index.server.ts";
import { createBareServicePaseo } from "../shared/fake-service-paseo.ts";
import { createFakePaseo, createHarness } from "./helpers.ts";
import {
  CHOICES_METADATA_KEY, CHOICES_RPC_NAME, CHOICES_TOOL, RESOLVE_CHOICES_TOOL,
  buildChoicePrompt, choicesDocSchema, listActiveChoiceCardIds, summarizePendingChoices,
  type ChoicesDoc,
} from "../../shared/choices.ts";
import { METADATA_KEY as REQUIREMENT_METADATA_KEY } from "../../shared/contracts.ts";

const QA_KEY = "session-workbench-qa-answers";
const QA_TOOL = "publish_qa_answer";
const QA_RPC = "session-workbench.qa-answers.control";
const MAX_QA = 30;

async function loadShared(): Promise<any> {
  return await import("../../shared/qa-answers.ts") as any;
}
async function loadServer(): Promise<any> {
  return await import("../../server/qa/index.ts") as any;
}

function answerInput(over: Record<string, unknown> = {}) {
  return {
    question: "  为什么 AI 回答要使用独立的 metadata 键？  ",
    summary: "独立键让问答与待确认卡互不污染。",
    answer: "### 结论\n\n- **零污染**：独立键存储。\n- 用 `qa-1` 作为稳定 ID。",
    detail: "### 依据\n\n- choices 守卫只读 `session-workbench-choices`。",
    ...over,
  };
}

async function qaFixture(options: { now?: number } = {}) {
  const serverModule = await loadServer();
  const paseo = createFakePaseo();
  const harness = createHarness(paseo.api);
  let clock = options.now ?? 1_900_000_000_000;
  const cleanup = serverModule.createQaServer(harness.server, { now: () => clock });
  const opened = await harness.hooks.get("agent.open.before")!({
    request: {
      background: false, purpose: "interactive", labels: {},
      appendSystemPrompt: [], tools: [],
      capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
    },
  }) as { tools: Array<{ name: string; description?: string; execute: (input: unknown, context: any) => Promise<any> }>; appendSystemPrompt?: string[] } | undefined;
  const tool = opened?.tools?.find(entry => entry.name === QA_TOOL);
  const toolContext = (agentId: string) => ({
    agent: { id: agentId }, paseo: paseo.api, notifications: {}, signal: new AbortController().signal,
  }) as any;
  const rawTool = async (agentId: string, input: unknown) => {
    assert.ok(tool, `${QA_TOOL} 必须已附着到交互式根会话`);
    return await tool!.execute(input, toolContext(agentId)) as { text?: string; structuredContent?: any; isError?: boolean };
  };
  const callTool = async (agentId: string, input: unknown) => {
    const result = await rawTool(agentId, input);
    const payload = result.structuredContent ?? (result.text ? JSON.parse(result.text) : {});
    return { ...payload, isError: result.isError ?? false } as any;
  };
  const callRpc = (input: unknown) => harness.handlers.get(QA_RPC)!(input, { paseo: paseo.api } as any);
  return {
    paseo, harness, opened, tool, clock: () => clock, setClock(value: number) { clock = value; }, advance(ms: number) { clock += ms; },
    rawTool, callTool, callRpc, cleanup,
    async dispose() { await cleanup?.(); },
  };
}

function storedItem(n: number, patch: Record<string, unknown> = {}) {
  return {
    answerId: `qa-${n}`,
    question: `问题 ${n}`,
    answer: `回答 ${n}`,
    read: false,
    readAt: null,
    createdAt: n,
    updatedAt: n,
    ...patch,
  };
}

function storedDoc(agentId: string, entries: Array<Record<string, any>>) {
  const items = Object.fromEntries(entries.map(item => [item.answerId, item]));
  const seqOf = (id: string) => Number(/(\d+)$/.exec(id)?.[1] ?? 0);
  const order = entries.slice().sort((a, b) => (b.updatedAt - a.updatedAt) || (seqOf(b.answerId) - seqOf(a.answerId))).map(item => item.answerId);
  return { version: 1, agentId, seq: Math.max(0, ...entries.map(item => seqOf(item.answerId))), order, items };
}

function activeChoicesDoc(agentId: string, now: number, cardId = "c-1"): ChoicesDoc {
  return choicesDocSchema.parse({
    version: 1, agentId, nextSeq: 2, archivedAt: null, updatedAt: now,
    cards: {
      [cardId]: {
        cardId, inputKey: "r122-real-choice", title: "真实确认卡片", mode: "single", allowNote: false,
        groups: [], items: [{ id: "done", label: "我已完成" }],
        actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
        createdAt: now - 1000, expiresAt: now + 3_600_000, submission: null, resolved: null,
      },
    },
  });
}

function storedQa(f: Awaited<ReturnType<typeof qaFixture>>): any {
  return f.paseo.agents.get("a1")!.metadata[QA_KEY] as any;
}

// ---------------------------------------------------------------------------
// A. 共享契约
// ---------------------------------------------------------------------------
test("R122-C01/C06 常量：独立 metadata 键、工具名/RPC 名与容量硬契约，零改动 choices 常量", async () => {
  const m = await loadShared();
  assert.equal(m.QA_ANSWERS_METADATA_KEY, QA_KEY);
  assert.equal(m.QA_ANSWERS_TOOL, QA_TOOL);
  assert.equal(m.PUBLISH_QA_ANSWER_TOOL, QA_TOOL);
  assert.match(m.QA_ANSWERS_TOOL, /^[a-z][a-z0-9_]*$/);
  assert.ok(m.QA_ANSWERS_TOOL.length <= 64);
  assert.equal(m.QA_ANSWERS_RPC_NAME, QA_RPC);
  assert.equal(m.qaAnswersRpc.name, QA_RPC);
  assert.equal(m.MAX_QA_ANSWERS, MAX_QA);
  assert.equal(CHOICES_TOOL, "request_user_choices");
  assert.equal(RESOLVE_CHOICES_TOOL, "resolve_user_choices");
  assert.equal(CHOICES_RPC_NAME, "session-workbench.choices.control");
  assert.equal(CHOICES_METADATA_KEY, "session-workbench-choices");
  assert.notEqual(QA_KEY, CHOICES_METADATA_KEY);
});

test("R122-C03/C04 输入 Zod：question 1..200、answer 1..6000、summary≤300、detail≤4000，严格拒绝未知字段/空值/超限", async () => {
  const m = await loadShared();
  const schema = m.qaAnswerInputSchema;
  const minimal = schema.safeParse({ question: "  问  ", answer: "  答  " });
  assert.equal(minimal.success, true, JSON.stringify(minimal.error?.issues));
  assert.equal(minimal.data.question, "问");
  assert.equal(minimal.data.answer, "答");
  assert.equal(minimal.data.summary, undefined);
  assert.equal(minimal.data.detail, undefined);
  const max = schema.safeParse({ question: "问".repeat(200), answer: "答".repeat(6000), summary: "结".repeat(300), detail: "依".repeat(4000) });
  assert.equal(max.success, true, JSON.stringify(max.error?.issues));
  for (const bad of [
    { question: "", answer: "答" },
    { question: "   ", answer: "答" },
    { question: "问".repeat(201), answer: "答" },
    { question: "问", answer: "" },
    { question: "问", answer: " \n\t " },
    { question: "问", answer: "答".repeat(6001) },
    { question: "问", answer: "答", summary: "结".repeat(301) },
    { question: "问", answer: "答", detail: "依".repeat(4001) },
    { question: "问", answer: "答", read: false },
    { question: "问", answer: "答", extra: true },
  ]) {
    assert.equal(schema.safeParse(bad).success, false, `应拒绝非法输入: ${JSON.stringify(bad).slice(0, 120)}`);
  }
  // summary/detail 空串/纯空白按未提供处理（schema 接受，服务落盘时省略）。
  const blankOptional = schema.safeParse({ question: "问", answer: "答", summary: "   ", detail: "\n  " });
  assert.equal(blankOptional.success, true);
  assert.equal(blankOptional.data.summary, "");
  assert.equal(blankOptional.data.detail, "");

  const baseItem = storedItem(1, { read: true, readAt: 100 });
  assert.equal(m.qaAnswerItemSchema.safeParse(baseItem).success, true);
  assert.equal(m.qaAnswerItemSchema.safeParse({ ...baseItem, read: true, readAt: null }).success, false, "read=true 必须带数字 readAt");
  assert.equal(m.qaAnswerItemSchema.safeParse({ ...baseItem, read: false, readAt: 100 }).success, false, "read=false 必须 readAt=null");
  assert.equal(m.qaAnswerItemSchema.safeParse({ ...baseItem, extra: 1 }).success, false);
  assert.equal(m.qaAnswersDocSchema.safeParse({ ...storedDoc("a1", [storedItem(1, { read: true, readAt: 100 })]), extra: 1 }).success, false);
  assert.equal(m.newQaAnswersDoc("a1").version, 1);
  assert.deepEqual(m.newQaAnswersDoc("a1").items, {});
  assert.deepEqual(m.newQaAnswersDoc("a1").order, []);
});

test("R122-C02 summarizeQaAnswers(raw, agentId)：独立统计未读/总数，缺失/损坏/错属 fail-closed 为零", async () => {
  const m = await loadShared();
  const zero = { totalAnswers: 0, unreadCount: 0 };
  for (const raw of [undefined, null, "broken", { version: 1, agentId: "agent-a" }]) {
    assert.deepEqual(m.summarizeQaAnswers(raw, "agent-a"), zero, `非法输入 ${JSON.stringify(raw)}`);
  }
  const doc = m.qaAnswersDocSchema.parse(storedDoc("agent-a", [
    storedItem(1), storedItem(2, { read: true, readAt: 200 }), storedItem(3, { read: true, readAt: 300 }),
  ]));
  assert.deepEqual(m.summarizeQaAnswers(doc, "agent-a"), { totalAnswers: 3, unreadCount: 1 });
  assert.deepEqual(m.summarizeQaAnswers(doc, "agent-other"), zero, "错属文档不可泄露计数");
  assert.deepEqual(m.summarizeQaAnswers(doc), { totalAnswers: 3, unreadCount: 1 });
});

// ---------------------------------------------------------------------------
// B. 服务端发布 / 更新 / 容量 / 控制 RPC
// ---------------------------------------------------------------------------
test("R122-S01/S05 首次 publish_qa_answer：返回精确回执，程序生成 qa-1/qa-2，仅写独立键并保留其他模块 metadata", async () => {
  const f = await qaFixture();
  try {
    f.paseo.ensureRecord("a1").metadata["session-workbench-requirements"] = { keep: "requirements" };
    f.paseo.ensureRecord("a1").metadata["session-workbench-goal"] = { keep: "goal" };
    f.paseo.ensureRecord("a1").metadata[CHOICES_METADATA_KEY] = activeChoicesDoc("a1", f.clock());
    const choicesBefore = structuredClone(f.paseo.agents.get("a1")!.metadata[CHOICES_METADATA_KEY]);
    f.paseo.calls.setMetadata.length = 0;

    const first = await f.callTool("a1", answerInput());
    assert.equal(first.isError, false, JSON.stringify(first));
    assert.deepEqual(first, {
      ok: true, answerId: "qa-1", created: true, unreadCount: 1, totalCount: 1, isError: false,
    });
    const raw = await f.rawTool("a1", answerInput({ question: "第二个问题", summary: undefined, detail: undefined, answer: "第二条回答" }));
    assert.deepEqual(Object.keys(raw.structuredContent ?? {}).sort(), ["answerId", "created", "ok", "totalCount", "unreadCount"]);
    assert.equal(raw.structuredContent.answerId, "qa-2");
    assert.equal(raw.structuredContent.created, true);
    assert.equal(raw.structuredContent.unreadCount, 2);
    assert.equal(raw.structuredContent.totalCount, 2);

    const meta = f.paseo.agents.get("a1")!.metadata;
    assert.deepEqual(meta["session-workbench-requirements"], { keep: "requirements" });
    assert.deepEqual(meta["session-workbench-goal"], { keep: "goal" });
    assert.deepEqual(meta[CHOICES_METADATA_KEY], choicesBefore, "发布回答绝不改动 choices 文档");
    assert.equal(f.paseo.calls.setMetadata.length, 2);
    for (const call of f.paseo.calls.setMetadata) assert.deepEqual(Object.keys(call.patch), [QA_KEY], "只写问答独占键");

    const m = await loadShared();
    const doc = m.qaAnswersDocSchema.parse(meta[QA_KEY]);
    assert.equal(doc.version, 1);
    assert.equal(doc.agentId, "a1");
    assert.equal(doc.seq, 2);
    assert.deepEqual(doc.order, ["qa-2", "qa-1"], "最新更新的回答排前");
    assert.deepEqual(Object.keys(doc.items).sort(), ["qa-1", "qa-2"]);
    assert.equal(doc.items["qa-1"].question, "为什么 AI 回答要使用独立的 metadata 键？", "question trim");
    assert.equal(doc.items["qa-1"].answer, "### 结论\n\n- **零污染**：独立键存储。\n- 用 `qa-1` 作为稳定 ID。");
    assert.equal(doc.items["qa-1"].summary, "独立键让问答与待确认卡互不污染。");
    assert.equal(doc.items["qa-1"].detail, "### 依据\n\n- choices 守卫只读 `session-workbench-choices`。");
    assert.equal(doc.items["qa-1"].read, false);
    assert.equal(doc.items["qa-1"].readAt, null);
    assert.equal(doc.items["qa-1"].createdAt, f.clock());
    assert.equal(doc.items["qa-1"].updatedAt, f.clock());
    assert.equal("summary" in doc.items["qa-2"], false, "空/未传 summary 不落盘");
    assert.equal("detail" in doc.items["qa-2"], false, "空/未传 detail 不落盘");
  } finally { await f.dispose(); }
});

test("R122-S02/S15 传入已有 answerId 原位更新：ID/createdAt 稳定、正文更新、重标未读、更新顺序置顶；未知 answerId 明确报错零写入", async () => {
  const f = await qaFixture();
  try {
    await f.callTool("a1", answerInput());
    f.advance(100);
    await f.callTool("a1", answerInput({ question: "第二个问题", answer: "第二条回答", summary: "第二个摘要", detail: "第二个依据" }));
    f.advance(100);

    const updated = await f.callTool("a1", {
      answerId: "qa-1",
      question: "  更新后的问题  ",
      summary: "  更新后的结论  ",
      answer: "  ### 更新后的回答\n\n- 补充了 **关键取舍**。  ",
      detail: "  更新后的依据  ",
    });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.equal(updated.created, false);
    assert.equal(updated.answerId, "qa-1");
    assert.equal(updated.unreadCount, 2);
    assert.equal(updated.totalCount, 2);

    const m = await loadShared();
    const doc = m.qaAnswersDocSchema.parse(f.paseo.agents.get("a1")!.metadata[QA_KEY]);
    const item = doc.items["qa-1"];
    assert.equal(item.question, "更新后的问题");
    assert.equal(item.summary, "更新后的结论");
    assert.equal(item.answer, "### 更新后的回答\n\n- 补充了 **关键取舍**。");
    assert.equal(item.detail, "更新后的依据");
    assert.equal(item.createdAt, 1_900_000_000_000, "createdAt 保持不变");
    assert.equal(item.updatedAt, f.clock(), "updatedAt 更新");
    assert.equal(item.read, false, "正文更新后重标未读");
    assert.equal(item.readAt, null);
    assert.deepEqual(doc.order, ["qa-1", "qa-2"], "更新后的回答按最新更新倒序置顶");
    assert.equal(doc.seq, 2, "更新不递增 seq");

    // R127 滚动升级兼容：旧版本可能已把 qa-1 落盘为 read:true/readAt（历史残留），
    // 原位更新仍必须将其重标未读并推进 updatedAt（既有文档兼容，不因新“标已读即移除”契约而失效）。
    const legacyReadDoc = structuredClone(f.paseo.agents.get("a1")!.metadata[QA_KEY]) as any;
    legacyReadDoc.items["qa-1"] = { ...legacyReadDoc.items["qa-1"], read: true, readAt: f.clock() };
    f.paseo.ensureRecord("a1").metadata[QA_KEY] = legacyReadDoc;
    f.advance(100);
    const updatedAgain = await f.callTool("a1", {
      answerId: "qa-1",
      question: "旧版已读残留更新后的问题",
      answer: "旧版已读残留更新后的回答",
      summary: "更新后的结论二",
      detail: "更新后的依据二",
    });
    assert.equal(updatedAgain.ok, true, JSON.stringify(updatedAgain));
    assert.equal(updatedAgain.created, false);
    assert.equal(updatedAgain.answerId, "qa-1");
    assert.deepEqual([updatedAgain.unreadCount, updatedAgain.totalCount], [2, 2], "旧已读残留更新后重标未读");
    const refreshed = (await loadShared()).qaAnswersDocSchema.parse(f.paseo.agents.get("a1")!.metadata[QA_KEY]);
    assert.equal(refreshed.items["qa-1"].read, false, "旧版 read:true 原位更新后重标未读");
    assert.equal(refreshed.items["qa-1"].readAt, null);
    assert.equal(refreshed.items["qa-1"].createdAt, 1_900_000_000_000, "重复更新 createdAt 仍保持不变");
    assert.equal(refreshed.items["qa-1"].updatedAt, f.clock(), "updatedAt 单调推进到本次时钟");
    assert.deepEqual(refreshed.order, ["qa-1", "qa-2"]);
    assert.equal(refreshed.seq, 2, "更新旧已读残留仍不递增 seq");

    const writes = f.paseo.calls.setMetadata.length;
    const missing = await f.callTool("a1", { answerId: "qa-999", question: "不存在", answer: "不能写入" });
    assert.equal(missing.isError, true);
    assert.equal(missing.ok, false);
    assert.match(missing.error, /不存在/);
    assert.equal(f.paseo.calls.setMetadata.length, writes, "未知 answerId 不得静默新建或覆盖");
    assert.equal(storedQa(f).seq, 2);
  } finally { await f.dispose(); }
});

test("R122-S04 非法入参整批拒绝且零落盘；R122-S09 敏感错误经脱敏漏斗", async () => {
  const f = await qaFixture();
  try {
    assert.ok(f.tool);
    const writes = f.paseo.calls.setMetadata.length;
    for (const bad of [
      { question: "", answer: "答" },
      { question: "问", answer: "答".repeat(6001) },
      { question: "问", answer: "答", summary: "x".repeat(301) },
      { question: "问", answer: "答", detail: "x".repeat(4001) },
      { question: "问", answer: "答", extra: "未知" },
      { question: "问" },
    ]) {
      const res = await f.callTool("a1", bad);
      assert.equal(res.isError, true, JSON.stringify(bad).slice(0, 80));
      assert.equal(res.ok, false);
    }
    assert.equal(f.paseo.calls.setMetadata.length, writes, "非法输入不落盘");
    assert.equal(f.paseo.agents.get("a1")?.metadata?.[QA_KEY], undefined);

    // 敏感 refresh 失败：错误正文必须脱敏限长，日志出口不得出现原文。
    const secret = `token=abcdefghijklmnopqrstuvwxyz alice@example.com /opt/company/private/secret.txt C:\\Users\\Alice\\Private\\secret.json ${"detail-".repeat(80)}`;
    f.paseo.failReads.set("a1", new Error(`refresh failed ${secret}`));
    const logs: string[] = [];
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    let res: any;
    try {
      res = await f.callTool("a1", answerInput());
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
    }
    assert.equal(res.isError, true);
    assert.match(res.error, /\[REDACTED\]|已隐藏/);
    for (const leaked of ["abcdefghijklmnopqrstuvwxyz", "alice@example.com", "/opt/company/private/secret.txt", "C:\\Users\\Alice", "detail-detail-"]) {
      assert.ok(!res.error.includes(leaked), `错误回执不得泄露 ${leaked}: ${res.error}`);
      for (const line of logs) assert.ok(!line.includes(leaked), `日志不得泄露 ${leaked}: ${line}`);
    }
    assert.ok(res.error.length <= 200, `错误回执限长 ≤200，实际 ${res.error.length}`);
    assert.equal(f.paseo.calls.setMetadata.length, writes, "身份核验失败零写盘");

    // 控制 RPC 的失败出口（R122 审查起统一结构化 ok:false）同样脱敏限长，不把宿主底层错误原文返回给客户端。
    const rpcError = await f.callRpc({ agentId: "a1", action: "mark_all_read" });
    assert.equal(rpcError.ok, false, "RPC 失败应返回结构化 ok:false");
    assert.match(rpcError.error, /\[REDACTED\]|已隐藏/);
    for (const leaked of ["abcdefghijklmnopqrstuvwxyz", "alice@example.com", "/opt/company/private/secret.txt", "C:\\Users\\Alice", "detail-detail-"]) {
      assert.ok(!rpcError.error.includes(leaked), `RPC 错误不得泄露 ${leaked}: ${rpcError.error}`);
    }
    assert.ok(rpcError.error.length <= 200, `RPC 错误限长 ≤200，实际 ${rpcError.error.length}`);
    assert.equal(f.paseo.calls.setMetadata.length, writes, "RPC 读取失败零写盘");
  } finally { await f.dispose(); }
});

test("R122-C05 容量淘汰：超过 30 条优先淘汰最老的已读回答（即使存在更老未读），全未读时淘汰最老创建者", async () => {
  // 场景 1：20 条未读（createdAt 1..20）+ 10 条已读（createdAt 21..30）+ 新增第 31 条
  // → 必须淘汰已读中最老的 qa-21，而不是更老的未读 qa-1。
  const f = await qaFixture({ now: 10_000 });
  try {
    const entries = [
      ...Array.from({ length: 20 }, (_, i) => storedItem(i + 1)),
      ...Array.from({ length: 10 }, (_, i) => storedItem(21 + i, { createdAt: 21 + i, updatedAt: 21 + i, read: true, readAt: 100 + i })),
    ];
    f.paseo.ensureRecord("a1").metadata[QA_KEY] = storedDoc("a1", entries);
    const res = await f.callTool("a1", answerInput({ question: "第 31 条", answer: "容量测试正文", summary: undefined, detail: undefined }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.answerId, "qa-31");
    assert.equal(res.totalCount, MAX_QA);
    assert.equal(res.unreadCount, 21, "20 条原未读 + 新 1 条未读 = 21（被淘汰的是已读 qa-21）");
    const doc: any = storedQa(f);
    assert.equal(Object.keys(doc.items).length, 30);
    assert.equal(doc.items["qa-21"], undefined, "应淘汰最老的已读 qa-21");
    assert.ok(doc.items["qa-1"], "更老但未读的回答不得先被淘汰");
    for (let n = 22; n <= 30; n += 1) assert.ok(doc.items[`qa-${n}`], `其他已读 qa-${n} 保留`);
    assert.ok(doc.items["qa-31"], "新回答保留");
  } finally { await f.dispose(); }

  // 场景 2：30 条全部未读 → 新增第 31 条按最老创建时间淘汰 qa-1。
  const f2 = await qaFixture({ now: 20_000 });
  try {
    f2.paseo.ensureRecord("a1").metadata[QA_KEY] = storedDoc("a1", Array.from({ length: 30 }, (_, i) => storedItem(i + 1)));
    const res = await f2.callTool("a1", answerInput({ question: "第 31 条", answer: "全未读淘汰", summary: undefined, detail: undefined }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.totalCount, MAX_QA);
    const doc: any = f2.paseo.agents.get("a1")!.metadata[QA_KEY] as any;
    assert.equal(Object.keys(doc.items).length, 30);
    assert.equal(doc.items["qa-1"], undefined, "全未读时淘汰最老创建 qa-1");
    assert.ok(doc.items["qa-2"] && doc.items["qa-30"] && doc.items["qa-31"]);
    assert.equal(doc.seq, 31);
  } finally { await f2.dispose(); }
});

test("R122-S10/S11/S12/S13 控制 RPC（R127 新契约）：标已读/移除直接移除条目、全部已读清空且 seq 不回退；旧版 mark_unread 兼容幂等零写，未知 id 明确报错", async () => {
  // 一、新契约：mark_read 即移除、remove 兼容保留、mark_all_read 清空全部、seq 永不回退/复用。
  const f = await qaFixture();
  let doc: any;
  try {
    await f.callTool("a1", answerInput({ question: "问题一", answer: "回答一" }));
    f.advance(10);
    await f.callTool("a1", answerInput({ question: "问题二", answer: "回答二", summary: undefined, detail: undefined }));
    f.advance(10);
    await f.callTool("a1", answerInput({ question: "问题三", answer: "回答三", summary: undefined, detail: undefined }));
    f.advance(10);

    const writes0 = f.paseo.calls.setMetadata.length;
    const read1 = await f.callRpc({ agentId: "a1", action: "mark_read", answerId: "qa-1" });
    assert.equal(read1.ok, true);
    assert.equal(read1.unreadCount, 2, "移除已读条目后只统计剩余回答");
    assert.equal(read1.totalCount, 2);
    assert.equal(read1.item.answerId, "qa-1");
    assert.equal(read1.item.read, false, "返回被移除前原条目，不改成 read:true 留存");
    assert.equal(read1.item.readAt, null);
    doc = storedQa(f);
    assert.equal(Object.hasOwn(doc.items, "qa-1"), false, "标已读直接移除 items 条目");
    assert.equal(doc.items["qa-2"].read, false);
    assert.equal(doc.items["qa-3"].read, false);
    assert.deepEqual(doc.order, ["qa-3", "qa-2"], "order 同步移除");
    assert.equal(doc.seq, 3, "标已读移除后 seq 不回退");
    assert.equal(f.paseo.calls.setMetadata.length, writes0 + 1, "标已读必须真实写盘移除");

    const writes1 = f.paseo.calls.setMetadata.length;
    const readAgain = await f.callRpc({ agentId: "a1", action: "mark_read", answerId: "qa-1" });
    assert.equal(readAgain.ok, false, "已移除的 answerId 再标已读明确报错，不静默成功");
    assert.match(readAgain.error, /不存在/);
    assert.equal(f.paseo.calls.setMetadata.length, writes1, "未知/已移除 id 零写盘");

    // remove RPC 兼容保留：与 mark_read 同样是移除，计数/顺序/seq 规则一致。
    const removed = await f.callRpc({ agentId: "a1", action: "remove", answerId: "qa-2" });
    assert.equal(removed.ok, true);
    assert.equal(removed.unreadCount, 1);
    assert.equal(removed.totalCount, 1);
    assert.equal(removed.item.answerId, "qa-2");
    assert.equal(removed.item.read, false);
    doc = storedQa(f);
    assert.equal(Object.hasOwn(doc.items, "qa-2"), false);
    assert.deepEqual(Object.keys(doc.items), ["qa-3"]);
    assert.deepEqual(doc.order, ["qa-3"]);
    assert.equal(doc.seq, 3, "移除后 seq 不回退、不复用 ID");
    assert.equal(f.paseo.calls.setMetadata.length, writes1 + 1);

    // 已删 qa-1/qa-2 绝不复用：新回答取 qa-4。
    f.advance(10);
    const p4 = await f.callTool("a1", answerInput({ question: "问题四", answer: "回答四", summary: undefined, detail: undefined }));
    assert.equal(p4.ok, true);
    assert.equal(p4.answerId, "qa-4", "标已读/移除删过的 ID 永不复用");
    assert.deepEqual([p4.unreadCount, p4.totalCount], [2, 2]);
    doc = storedQa(f);
    assert.equal(doc.seq, 4);
    assert.deepEqual(doc.order, ["qa-4", "qa-3"]);

    // 全部已读：直接清空全部回答（items/order 归零）并保留 seq；不是逐条置 read:true。
    const writes2 = f.paseo.calls.setMetadata.length;
    const all = await f.callRpc({ agentId: "a1", action: "mark_all_read" });
    assert.equal(all.ok, true);
    assert.equal(all.unreadCount, 0);
    assert.equal(all.totalCount, 0);
    doc = storedQa(f);
    assert.deepEqual(doc.items, {}, "全部已读清空全部回答");
    assert.deepEqual(doc.order, [], "order 同步清空");
    assert.equal(doc.seq, 4, "清空后 seq 仍不回退");
    assert.equal(f.paseo.calls.setMetadata.length, writes2 + 1, "有回答时全部已读真实写盘一次");
    const writes3 = f.paseo.calls.setMetadata.length;
    const allAgain = await f.callRpc({ agentId: "a1", action: "mark_all_read" });
    assert.deepEqual([allAgain.ok, allAgain.unreadCount, allAgain.totalCount], [true, 0, 0]);
    assert.equal(f.paseo.calls.setMetadata.length, writes3, "清空后重复全部已读幂等零写");

    // 清空后新回答从 seq+1 继续，永不复用。
    f.advance(10);
    const p5 = await f.callTool("a1", answerInput({ question: "问题五", answer: "回答五", summary: undefined, detail: undefined }));
    assert.equal(p5.answerId, "qa-5", "全部已读清空后新回答取原 seq+1");
    assert.equal(storedQa(f).seq, 5);

    const writesBeforeMissing = f.paseo.calls.setMetadata.length;
    for (const input of [
      { agentId: "a1", action: "remove", answerId: "qa-2" },
      { agentId: "a1", action: "mark_read", answerId: "qa-404" },
      { agentId: "a1", action: "mark_unread", answerId: "qa-404" },
    ]) {
      const missing = await f.callRpc(input);
      assert.equal(missing.ok, false, `未知 id 必须明确 ok:false: ${JSON.stringify(input)}`);
      assert.match(missing.error, /不存在/);
    }
    assert.equal(f.paseo.calls.setMetadata.length, writesBeforeMissing, "未知 id 零写盘");

    // 无文档/空会话 mark_all_read 幂等安全返回零计数且零写。
    const writesEmpty = f.paseo.calls.setMetadata.length;
    const empty = await f.callRpc({ agentId: "empty-agent", action: "mark_all_read" });
    assert.deepEqual([empty.ok, empty.unreadCount, empty.totalCount], [true, 0, 0]);
    assert.equal(f.paseo.calls.setMetadata.filter(call => call.agentId === "empty-agent").length, 0);
    assert.equal(f.paseo.calls.setMetadata.length, writesEmpty);
  } finally { await f.dispose(); }

  // 二、滚动升级兼容：旧端仍可能发送 mark_unread；对已落盘旧 read:true 残留翻转未读并清 readAt、幂等零写。
  const legacy = await qaFixture();
  try {
    const legacyDoc = storedDoc("a1", [
      storedItem(1, { createdAt: 100, updatedAt: 200, read: true, readAt: 150 }),
      storedItem(2, { createdAt: 300, updatedAt: 100, read: false, readAt: null }),
    ]);
    legacy.paseo.ensureRecord("a1").metadata[QA_KEY] = legacyDoc;
    legacy.paseo.calls.setMetadata.length = 0;
    const unread1 = await legacy.callRpc({ agentId: "a1", action: "mark_unread", answerId: "qa-1" });
    assert.equal(unread1.ok, true);
    assert.deepEqual([unread1.unreadCount, unread1.totalCount], [2, 2], "旧 read:true 标未读恢复未读计数");
    doc = storedQa(legacy);
    assert.equal(doc.items["qa-1"].read, false);
    assert.equal(doc.items["qa-1"].readAt, null);
    assert.equal(doc.items["qa-1"].updatedAt, 200, "mark_unread 不修改 updatedAt/排序");
    assert.deepEqual(doc.order, ["qa-1", "qa-2"]);
    assert.equal(legacy.paseo.calls.setMetadata.length, 1);
    const writes2 = legacy.paseo.calls.setMetadata.length;
    const unreadAgain = await legacy.callRpc({ agentId: "a1", action: "mark_unread", answerId: "qa-1" });
    assert.deepEqual([unreadAgain.ok, unreadAgain.unreadCount, unreadAgain.totalCount], [true, 2, 2]);
    assert.equal(legacy.paseo.calls.setMetadata.length, writes2, "重复标未读幂等零写");
    const unreadAlreadyUnread = await legacy.callRpc({ agentId: "a1", action: "mark_unread", answerId: "qa-2" });
    assert.deepEqual([unreadAlreadyUnread.ok, unreadAlreadyUnread.unreadCount, unreadAlreadyUnread.totalCount], [true, 2, 2]);
    assert.equal(legacy.paseo.calls.setMetadata.length, writes2, "原本未读项标未读幂等零写");
    // 兼容面 mark_unread 之后仍可用新契约 mark_read 直接移除。
    const cleared = await legacy.callRpc({ agentId: "a1", action: "mark_read", answerId: "qa-1" });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.totalCount, 1);
    assert.equal(Object.hasOwn(storedQa(legacy).items, "qa-1"), false);
  } finally { await legacy.dispose(); }
});

test("R122-S14 控制 RPC 严格 schema；损坏/归属不符文档 fail-closed 明确报错且绝不改写原数据", async () => {
  const f = await qaFixture();
  try {
    const m = await loadShared();
    for (const bad of [
      { action: "mark_all_read" },
      { agentId: "a1", action: "unknown" },
      { agentId: "a1", action: "mark_read" },
      { agentId: "a1", action: "mark_read", answerId: "qa-1", extra: 1 },
      { agentId: "a1", action: "mark_all_read", answerId: "qa-1" },
    ]) {
      assert.equal(m.qaControlInputSchema.safeParse(bad).success, false, `应拒绝 ${JSON.stringify(bad)}`);
    }

    const corrupt = { version: 1, agentId: "a1", seq: 1, order: ["qa-1"], items: { "qa-1": { broken: true } } };
    f.paseo.ensureRecord("a1").metadata[QA_KEY] = corrupt;
    let writes = f.paseo.calls.setMetadata.length;
    const pub = await f.callTool("a1", answerInput());
    assert.equal(pub.isError, true);
    assert.match(pub.error, /损坏|归属不符/);
    assert.equal(f.paseo.calls.setMetadata.length, writes);
    assert.deepEqual(f.paseo.agents.get("a1")!.metadata[QA_KEY], corrupt);
    const corruptAll = await f.callRpc({ agentId: "a1", action: "mark_all_read" });
    assert.equal(corruptAll.ok, false);
    assert.match(corruptAll.error, /损坏|归属不符/);
    const corruptRead = await f.callRpc({ agentId: "a1", action: "mark_read", answerId: "qa-1" });
    assert.equal(corruptRead.ok, false);
    assert.match(corruptRead.error, /损坏|归属不符/);
    assert.equal(f.paseo.calls.setMetadata.length, writes);

    const wrongOwner = storedDoc("someone-else", [storedItem(1)]);
    f.paseo.ensureRecord("a1").metadata[QA_KEY] = wrongOwner;
    const wrong = await f.callTool("a1", answerInput());
    assert.equal(wrong.isError, true);
    assert.match(wrong.error, /损坏|归属不符/);
    assert.equal(f.paseo.calls.setMetadata.length, writes);
    assert.deepEqual(f.paseo.agents.get("a1")!.metadata[QA_KEY], wrongOwner);
    const wrongRemove = await f.callRpc({ agentId: "a1", action: "remove", answerId: "qa-1" });
    assert.equal(wrongRemove.ok, false);
    assert.match(wrongRemove.error, /损坏|归属不符/);
    assert.equal(f.paseo.calls.setMetadata.length, writes);
  } finally { await f.dispose(); }
});

test("R122-S06 并发发布经共享 metadata 事务串行化：同会话 Promise.all 产生 qa-1/qa-2 两条完整回答且 ID 唯一", async () => {
  const f = await qaFixture();
  try {
    const [a, b] = await Promise.all([
      f.callTool("a1", answerInput({ question: "并发一", answer: "并发回答一", summary: undefined, detail: undefined })),
      f.callTool("a1", answerInput({ question: "并发二", answer: "并发回答二", summary: undefined, detail: undefined })),
    ]);
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.equal(b.ok, true, JSON.stringify(b));
    assert.deepEqual([a.answerId, b.answerId].sort(), ["qa-1", "qa-2"]);
    const m = await loadShared();
    const doc = m.qaAnswersDocSchema.parse(f.paseo.agents.get("a1")!.metadata[QA_KEY]);
    assert.equal(Object.keys(doc.items).length, 2);
    assert.equal(doc.items["qa-1"].question, "并发一");
    assert.equal(doc.items["qa-2"].question, "并发二");
    assert.equal(doc.seq, 2);
    assert.equal(doc.order.length, 2);
  } finally { await f.dispose(); }
});

// ---------------------------------------------------------------------------
// C. 提示词 / 工具描述 / 根入口接线
// ---------------------------------------------------------------------------
test("R122-P01/P02/P03/P04 提示词与工具描述：choices 原规范保留并注明统一进入「问答」胶囊；QA 规范精炼且禁止项齐全", async () => {
  const m = await loadShared();
  const qaPrompt = m.buildQaAnswerPrompt([QA_TOOL]);
  assert.ok(qaPrompt, "附着 publish_qa_answer 时必须注入规范");
  assert.match(qaPrompt, /【问答面板工具规范】/);
  for (const token of [
    QA_TOOL, "明确提问", "原理", "取舍", "方案对比", "聊天批注", "正常回复", "精炼问题", "言简意赅", "突出重点", "极简 Markdown",
    "小标题", "短列表", "少量加粗", "宽表格", "大段原始日志", "常规派单汇报", "子会话回调", "执行确认", "非问答", "子会话", "仅交互式顶层根会话",
    "待确认卡", "waiting", "request_user_choices", "answerId", "summary", "detail",
  ]) {
    assert.ok(qaPrompt.includes(token), `QA 提示词缺少「${token}」: ${qaPrompt}`);
  }
  assert.ok(qaPrompt.split("\n").length <= 5, `QA 规范应精炼 ≤5 行，实际 ${qaPrompt.split("\n").length}`);
  assert.ok(qaPrompt.length <= 700, `QA 规范不应膨胀 token，实际 ${qaPrompt.length} 字`);
  assert.equal(m.buildQaAnswerPrompt([]), undefined);
  assert.equal(m.buildQaAnswerPrompt([CHOICES_TOOL]), undefined, "仅有 choices 工具时不注入 QA 规范");

  const choicePrompt = buildChoicePrompt([CHOICES_TOOL, RESOLVE_CHOICES_TOOL, QA_TOOL]);
  assert.ok(choicePrompt);
  assert.ok(choicePrompt!.includes("问答"), "choices 规范需注明统一进入「问答」胶囊");
  for (const token of [CHOICES_TOOL, RESOLVE_CHOICES_TOOL, "多选", "单选", "文字", "子会话", "AskUserQuestion", "<session-workbench-choices submitted>", "我已完成，请继续", "不要凑假选项"]) {
    assert.ok(choicePrompt!.includes(token), `原确认卡片规范不得丢失「${token}」`);
  }
  assert.ok(choicePrompt!.split("\n").length <= 6, "choices 原规范仍 ≤6 行");
  assert.ok(choicePrompt!.length <= 1062, `choices 原规范不得大幅膨胀（R167 话题路由指引后受控上限 ≤1062 字），实际 ${choicePrompt!.length}`);
});

test("R122-S08 根会话附着 publish_qa_answer 与规范；子会话信号/background/history/工具禁用不附着", async () => {
  const f = await qaFixture();
  try {
    assert.ok(f.tool, "交互式根会话应附着 publish_qa_answer");
    assert.equal(f.tool!.name, QA_TOOL);
    assert.match(f.tool!.name, /^[a-z][a-z0-9_]*$/);
    assert.ok(f.tool!.name.length <= 64);
    const description = String(f.tool!.description ?? "");
    for (const token of [QA_TOOL, "明确提问", "原理", "取舍", "方案对比", "聊天批注", "极简 Markdown", "派单汇报", "子会话", "waiting", "request_user_choices"]) {
      assert.ok(description.includes(token), `工具描述缺少「${token}」`);
    }
    const injected = (f.opened?.appendSystemPrompt ?? []).join("\n");
    assert.ok(injected.includes("【问答面板工具规范】") && injected.includes(QA_TOOL));

    const open = (labels: Record<string, unknown>, extra: Record<string, unknown> = {}, capabilities: Record<string, unknown> = {}) => f.harness.hooks.get("agent.open.before")!({
      request: {
        background: false, purpose: "interactive", labels, appendSystemPrompt: [], tools: [],
        capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [], ...capabilities }, ...extra,
      },
    }) as Promise<{ tools?: Array<{ name: string }>; appendSystemPrompt?: string[] } | undefined>;

    for (const [name, labels, extra] of [
      ["parent-agent-id", { "paseo.parent-agent-id": "p" }, {}],
      ["parent-server-id", { "paseo.parent-server-id": "srv" }, {}],
      ["dsh worker", { "dsh-orchestrator.role": "worker" }, {}],
      ["parentAgentId", {}, { parentAgentId: "p" }],
      ["parentAgent", {}, { parentAgent: { id: "p" } }],
      ["background", {}, { background: true }],
      ["history", {}, { purpose: "history" }],
      ["non-interactive", {}, { purpose: "other" }],
    ] as Array<[string, Record<string, unknown>, Record<string, unknown>]>) {
      const out = await open(labels, extra);
      assert.equal(out, undefined, `${name}: 不得附着 QA 工具或提示词`);
    }
    const noTools = await open({}, {}, { tools: false });
    assert.equal((noTools?.tools ?? []).some(t => t.name === QA_TOOL), false);
    assert.equal((noTools?.appendSystemPrompt ?? []).some(p => p.includes("【问答面板工具规范】")), false, "无工具时不注入 QA 规范");
    const noPrompt = await open({}, {}, { appendSystemPrompt: false });
    assert.equal((noPrompt?.appendSystemPrompt ?? []).length, 0);
    const disabled = await open({}, {}, { disabledTools: [QA_TOOL] });
    assert.equal((disabled?.tools ?? []).some(t => t.name === QA_TOOL), false, "disabledTools 命中时不附着");
    assert.equal((disabled?.appendSystemPrompt ?? []).some(p => p.includes("【问答面板工具规范】")), false, "工具被禁用时同步不注入规范");
    const otherDisabled = await open({}, {}, { disabledTools: ["some_other_tool"] });
    assert.equal((otherDisabled?.tools ?? []).some(t => t.name === QA_TOOL), true, "其他工具被禁不影响 QA 工具");
  } finally { await f.dispose(); }
});

test("R122-S07 子会话硬拦截（执行前实时核验）：五类子会话信号全部 isError、清晰拒绝、零写盘零回答", async () => {
  const childCases: Array<{ name: string; setup: (p: ReturnType<typeof createFakePaseo>, id: string) => void }> = [
    { name: "parentAgentId", setup: (p, id) => { p.ensureRecord(id).parentAgentId = "parent-1"; } },
    { name: "parentAgent object", setup: (p, id) => { p.ensureRecord(id).parentAgent = { id: "parent-1" }; } },
    { name: "labels parent-agent-id", setup: (p, id) => { p.ensureRecord(id).labels = { "paseo.parent-agent-id": "parent-1" }; } },
    { name: "labels parent-server-id", setup: (p, id) => { p.ensureRecord(id).labels = { "paseo.parent-server-id": "srv-1" }; } },
    { name: "labels dsh worker", setup: (p, id) => { p.ensureRecord(id).labels = { "dsh-orchestrator.role": "worker" }; } },
  ];
  for (const scenario of childCases) {
    const f = await qaFixture();
    try {
      const childId = "child-1";
      scenario.setup(f.paseo, childId);
      const writes = f.paseo.calls.setMetadata.length;
      const res = await f.callTool(childId, answerInput());
      assert.equal(res.isError, true, `${scenario.name}: 子会话必须被拒`);
      assert.equal(res.ok, false);
      assert.match(res.error, /子会话/, `${scenario.name}: 错误需说明子会话`);
      assert.match(res.error, /父会话|主控/, `${scenario.name}: 错误需指明回报父会话/主控`);
      assert.equal(f.paseo.calls.setMetadata.length, writes, `${scenario.name}: 零写盘`);
      assert.equal(f.paseo.agents.get(childId)?.metadata?.[QA_KEY], undefined, `${scenario.name}: 不产生问答文档`);
      // 根会话仍可正常发布，证明拦截仅针对子会话身份。
      const root = await f.callTool("root-ok", answerInput());
      assert.equal(root.ok, true, `${scenario.name}: 根会话放行`);
    } finally { await f.dispose(); }
  }
});

test("R122 统一入口接线：root contribute 注册 QA RPC、链路附着 QA 工具与规范，cleanup 完整解除（共 10 个 RPC/订阅）", async () => {
  const hooks = new Map<string, (...args: any[]) => any>();
  const handlerNames: string[] = [];
  const removed: string[] = [];
  const settings: any[] = [];
  const server = {
    paseo: createBareServicePaseo(),
    addHook(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); return () => { hooks.delete(name); removed.push(name); }; },
    handle(contract: { name: string }) { handlerNames.push(contract.name); },
    registerSettings(definition: any) {
      settings.push(definition);
      return {
        read: async () => ({ status: "ready", revision: "test", values: definition.schema.parse({}) }),
        subscribe: () => () => {},
      };
    },
  } as any;
  const cleanup = contribute(server, {});
  const paseo = {
    agents: {
      async list() {
        return { entries: [], pageInfo: { hasMore: false }, subscription: { ready: Promise.resolve(), subscribe: () => () => {}, release: async () => {} } };
      },
      ref() {
        return {
          refresh: async () => ({ agent: { id: "agent-a", metadata: {}, labels: {}, parentAgentId: null }, project: null }),
          setMetadata: async () => {},
          send: async () => {},
        };
      },
    },
  };
  try {
    assert.ok(handlerNames.includes(QA_RPC), `统一入口必须注册 ${QA_RPC}: ${handlerNames.join(",")}`);
    assert.ok(handlerNames.includes(CHOICES_RPC_NAME));
    // R145：新增 session-workbench.qa.control + session-workbench.qa.image.read；旧 qa-answers 控制 RPC 保留兼容。
    assert.ok(handlerNames.includes("session-workbench.qa.control"), `统一入口必须注册问答 v3 控制 RPC: ${handlerNames.join(",")}`);
    assert.ok(handlerNames.includes("session-workbench.qa.image.read"), `统一入口必须注册安全图片读取 RPC: ${handlerNames.join(",")}`);
    // R193 契约更新依据：新增 mobile.keyboard.beacon 信标 RPC（13→14）；设置 schema 新增唯一默认 false 开关
    // keyboardBeacon（additive 默认值字段；方案A为原生无条件完整实现、无开关）。R186 旧开关退役语义保留：askWithoutCardGuard 仍被安全忽略。
    // R208 契约更新依据：新增并列的 session-workbench.chat.message.image.read（14→15）；QA 归档读 RPC 原样保留。
    assert.ok(handlerNames.includes("session-workbench.chat.message.image.read"), `统一入口必须注册 R208 消息附图条读取 RPC: ${handlerNames.join(",")}`);
    // R251 契约更新依据：新增并列只读 session-workbench.chat.session.images.list + session-workbench.chat.session.image.read（14→16）；
    // 旧 R208 chat.message.image.read 与 QA 归档读 RPC 原样保留。
    assert.ok(handlerNames.includes("session-workbench.chat.session.images.list"), `统一入口必须注册 R251 整场相册清单 RPC: ${handlerNames.join(",")}`);
    assert.ok(handlerNames.includes("session-workbench.chat.session.image.read"), `统一入口必须注册 R251 统一安全读图 RPC: ${handlerNames.join(",")}`);
    assert.equal(handlerNames.length, 16, `R225 退役 goal.wake 后 14 个 RPC/订阅 + R251 两个只读 RPC = 16: ${handlerNames.join(",")}`);
    assert.equal(settings.length, 1, "R186/R193：仍经官方 registerSettings 保留同一宿主设置定义");
    assert.equal(settings[0].id, "session-workbench");
    // R265 契约更新依据：同一宿主设置 schema additive 新增 archifyProactiveMode 并默认 "proactive"（version 1 不变）；
    // R193 信标默认 false 与 R186 旧设置安全忽略语义逐条保留，仅同步默认期望对象。
    assert.deepEqual(settings[0].schema.parse({}), { keyboardBeacon: false, archifyProactiveMode: "proactive" }, "R193/R265：默认设置产出关闭的信标开关与主动配图默认模式");
    assert.deepEqual(settings[0].schema.parse({ askWithoutCardGuard: false }), { keyboardBeacon: false, archifyProactiveMode: "proactive" }, "旧设置关闭值被安全忽略");
    assert.deepEqual(settings[0].schema.parse({ askWithoutCardGuard: true }), { keyboardBeacon: false, archifyProactiveMode: "proactive" }, "旧设置开启值被安全忽略");
    const out = await hooks.get("agent.open.before")!({
      request: {
        agentId: "agent-a", provider: "antigravity", purpose: "interactive", background: false, reason: "create",
        labels: {}, metadata: {}, appendSystemPrompt: [], tools: [],
        capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
      },
    }, { paseo });
    const tools = (out?.tools ?? []) as Array<{ name: string }>;
    const names = tools.map(t => t.name);
    assert.equal(names.includes(QA_TOOL), false, `R145：${QA_TOOL} 工具彻底退役，绝不附着: ${names.join(",")}`);
    assert.ok(names.includes(CHOICES_TOOL), "原 request_user_choices 仍附着");
    assert.ok(names.includes(RESOLVE_CHOICES_TOOL), "原 resolve_user_choices 仍附着");
    assert.ok(names.includes("requirement_upsert"));
    const prompts = (out?.appendSystemPrompt ?? []) as string[];
    assert.equal(prompts.filter(p => p.includes("【确认卡片工具规范】")).length, 1, "原确认卡片规范仍恰好一次");
    assert.ok(prompts.some(p => p.includes("【确认卡片工具规范】") && p.includes("问答")), "原规范注明统一进入问答胶囊");
    assert.equal(prompts.filter(p => p.includes("【问答面板工具规范】")).length, 0, "R145：旧 QA 发布规范与提示词注入彻底退役");
    assert.equal(prompts.some(p => p.includes(QA_TOOL)), false, "系统提示词不再提及 publish_qa_answer");
  } finally {
    await cleanup();
  }
  for (const name of ["agent.open.before", "agent.archive.after", "workspace.archive.before"]) assert.ok(removed.includes(name), `dispose 必须解除 ${name}`);
  assert.equal(hooks.size, 0);
});

// ---------------------------------------------------------------------------
// H. R112 / 跨仓隔离红线
// ---------------------------------------------------------------------------
test("R122-I01/I02 释放隔离：仅存在 QA metadata 时待确认汇总/活跃卡集合为空；与真实 choices 并存时只返回 c-*，绝不进入活跃卡", async () => {
  const f = await qaFixture();
  try {
    await f.callTool("a1", answerInput());
    let meta = f.paseo.agents.get("a1")!.metadata;
    assert.equal(meta[CHOICES_METADATA_KEY], undefined, "发布 QA 绝不创建 choices 文档");
    assert.equal((meta[QA_KEY] as any).items["qa-1"].answerId, "qa-1");
    const now = Date.now();
    assert.deepEqual(summarizePendingChoices(meta[CHOICES_METADATA_KEY], now, "a1"), { count: 0, cardIds: [], earliestExpiresAt: null });
    assert.deepEqual(listActiveChoiceCardIds(meta, now, "a1"), [], "qa-1 绝不能进入活跃待确认卡集合");

    const choices = activeChoicesDoc("a1", f.clock());
    f.paseo.ensureRecord("a1").metadata[CHOICES_METADATA_KEY] = choices;
    meta = f.paseo.agents.get("a1")!.metadata;
    assert.deepEqual(listActiveChoiceCardIds(meta, now, "a1"), ["c-1"], "只返回 choices 文档中的真实活跃卡");
    assert.deepEqual(summarizePendingChoices(meta[CHOICES_METADATA_KEY], now, "a1").cardIds, ["c-1"]);
    assert.equal(summarizePendingChoices(meta[CHOICES_METADATA_KEY], now, "a1").count, 1);
    assert.ok(!(summarizePendingChoices(meta[CHOICES_METADATA_KEY], now, "a1").cardIds as string[]).includes("qa-1"));
    // QA 状态操作/更新也不触碰 choices：R127 起标已读即直接移除；remove RPC 仍保留且同样只动 QA 独占键。
    const choicesBefore = structuredClone(meta[CHOICES_METADATA_KEY]);
    const readRemoved = await f.callRpc({ agentId: "a1", action: "mark_read", answerId: "qa-1" });
    assert.equal(readRemoved.ok, true);
    assert.equal(Object.hasOwn(storedQa(f).items, "qa-1"), false, "标已读直接移除 QA 条目");
    const second = await f.callTool("a1", answerInput({ question: "第二个问题", answer: "第二条回答", summary: undefined, detail: undefined }));
    assert.equal(second.ok, true);
    assert.equal(second.answerId, "qa-2", "移除 qa-1 后新回答取 qa-2，不复用已删 ID");
    const removeCompat = await f.callRpc({ agentId: "a1", action: "remove", answerId: "qa-2" });
    assert.equal(removeCompat.ok, true, "remove RPC action 兼容保留");
    assert.equal(Object.hasOwn(storedQa(f).items, "qa-2"), false);
    assert.deepEqual(storedQa(f).items, {});
    assert.deepEqual(storedQa(f).order, []);
    assert.equal(storedQa(f).seq, 2);
    assert.deepEqual(f.paseo.agents.get("a1")!.metadata[CHOICES_METADATA_KEY], choicesBefore);
    assert.deepEqual(summarizePendingChoices(f.paseo.agents.get("a1")!.metadata[CHOICES_METADATA_KEY], now, "a1").cardIds, ["c-1"]);
  } finally { await f.dispose(); }
});

test("R122-I03/I04 R112 红线：requirement_upsert 拒绝 qa-1 作为 waitingCardId（即使 QA 存在/也有真实活跃卡），省略也不绑定回答卡", async () => {
  await loadShared();
  const f = await qaFixture();
  const { RequirementService } = await import("../../server/requirements/service.ts");
  const { RequirementStore } = await import("../../server/requirements/store.ts");
  const { MetadataTransactionManager } = await import("../../server/metadata-tx.ts");
  const reqTx = new MetadataTransactionManager(f.paseo.api.agents);
  const requirements = new RequirementService(new RequirementStore(f.paseo.api.agents, reqTx));
  const upsert = async (entries: any[]) => {
    try {
      return { ok: true as const, result: await requirements.upsert("a1", entries) };
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
    }
  };
  try {
    const published = await f.callTool("a1", answerInput());
    assert.equal(published.ok, true, JSON.stringify(published));
    const metadata = f.paseo.agents.get("a1")!.metadata;
    assert.ok(metadata[QA_KEY]);
    assert.equal(metadata[CHOICES_METADATA_KEY], undefined);
    assert.deepEqual(listActiveChoiceCardIds(metadata, Date.now(), "a1"), []);
    assert.equal(summarizePendingChoices(metadata[CHOICES_METADATA_KEY], Date.now(), "a1").count, 0);

    const writes = f.paseo.calls.setMetadata.length;
    const explicit = await upsert([{ title: "等待 AI 问答沉淀", status: "waiting", waitingCardId: "qa-1" }]);
    assert.equal(explicit.ok, false, "把 qa-1 当 waitingCardId 必须被 R112 拒绝");
    if (explicit.ok) throw new Error("unreachable");
    assert.match(explicit.error, /待确认卡片校验失败/);
    assert.match(explicit.error, /整批未写入/);
    assert.match(explicit.error, /绑定卡已失效/);
    assert.equal(f.paseo.calls.setMetadata.length, writes, "拒绝时零落盘");
    assert.equal(f.paseo.agents.get("a1")!.metadata[REQUIREMENT_METADATA_KEY], undefined);

    const omitted = await upsert([{ title: "省略绑定但只有问答卡", status: "waiting" }]);
    assert.equal(omitted.ok, false, "只有 QA 数据且省略 waitingCardId 必须 no_active 拒绝");
    if (omitted.ok) throw new Error("unreachable");
    assert.match(omitted.error, /无活跃待确认卡片/);
    assert.equal(f.paseo.calls.setMetadata.length, writes);
    assert.equal(f.paseo.agents.get("a1")!.metadata[REQUIREMENT_METADATA_KEY], undefined);

    // 播种真实活跃待确认卡后：省略绑定只自动绑真实卡；显式 qa-1 即使存在其他活跃卡也必须拒绝。
    f.paseo.ensureRecord("a1").metadata[CHOICES_METADATA_KEY] = activeChoicesDoc("a1", f.clock(), "c-real");
    const real = await f.paseo.api.agents.ref("a1").refresh();
    const realMeta = real!.agent.metadata!;
    assert.deepEqual(listActiveChoiceCardIds(realMeta, Date.now(), "a1"), ["c-real"]);
    const stillRejected = await upsert([{ title: "仍显式传问答 ID", status: "waiting", waitingCardId: "qa-1" }]);
    assert.equal(stillRejected.ok, false);
    if (stillRejected.ok) throw new Error("unreachable");
    assert.match(stillRejected.error, /绑定卡已失效/);
    const bound = await upsert([{ title: "真实等待确认", status: "waiting" }]);
    assert.equal(bound.ok, true, bound.ok ? "" : bound.error);
    const stored = (f.paseo.agents.get("a1")!.metadata[REQUIREMENT_METADATA_KEY] as any).items.find((item: any) => item.id === "R1");
    assert.equal(stored.status, "waiting");
    assert.equal(stored.waitingCardId, "c-real", "只能绑定真实 choices 活跃卡，绝不绑定 qa-1");
  } finally {
    await reqTx.dispose();
    await requirements.dispose();
    await f.dispose();
  }
});
