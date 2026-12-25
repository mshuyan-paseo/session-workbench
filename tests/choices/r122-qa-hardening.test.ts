/**
 * R122 独立审查（240-F4）先红后绿负例：
 *  - M-02 answerId 统一严格 answerIdSchema + 原型键污染（__proto__/constructor/toString/qa-0）
 *  - S-01 refresh() 实时身份守卫 fail-closed（畸形/错配/后台/子会话）+ 零写盘
 *  - S-02 qaAnswersDocSchema 键值/order 自洽 + 损坏文档零写盘
 *  - M-01 控制 RPC agentId 严格校验 + 目标会话存在/非归档/非子会话/非后台/文档归属守卫 + ok:false
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  QA_ANSWERS_METADATA_KEY, QA_ANSWERS_RPC_NAME, QA_ANSWERS_TOOL,
  qaAnswerInputSchema, qaAnswersDocSchema, qaControlInputSchema, summarizeQaAnswers,
} from "../../shared/qa-answers.ts";
import { createFakePaseo, createHarness } from "./helpers.ts";

async function loadServer(): Promise<any> {
  return await import("../../server/qa/index.ts") as any;
}
const CONTROL = QA_ANSWERS_RPC_NAME;
const QA_KEY = QA_ANSWERS_METADATA_KEY;

function answerInput(over: Record<string, unknown> = {}) {
  return { question: "审查负例问题", answer: "审查负例回答", ...over };
}

function item(n: number, patch: Record<string, unknown> = {}) {
  return {
    answerId: `qa-${n}`,
    question: `问题 ${n}`,
    answer: `回答 ${n}`,
    read: false,
    readAt: null,
    createdAt: 1_000 + n,
    updatedAt: 1_000 + n,
    ...patch,
  };
}

function makeDoc(agentId: string, entries: Array<Record<string, any>>) {
  const items = Object.fromEntries(entries.map(entry => [entry.answerId, entry]));
  const order = entries.slice().sort((a, b) => (b.updatedAt - a.updatedAt) || (Number(/(\d+)$/.exec(b.answerId)?.[1] ?? 0) - Number(/(\d+)$/.exec(a.answerId)?.[1] ?? 0))).map(entry => entry.answerId);
  return { version: 1, agentId, seq: entries.length, order, items };
}
function validDoc(agentId = "a1") {
  return makeDoc(agentId, [item(1, { createdAt: 1_001, updatedAt: 1_001 })]);
}

async function fixture(options: { now?: number } = {}) {
  const serverModule = await loadServer();
  const paseo = createFakePaseo();
  const harness = createHarness(paseo.api);
  let clock = options.now ?? 1_900_000_000_000;
  const cleanup = serverModule.createQaServer(harness.server, { now: () => clock });
  const opened = await harness.hooks.get("agent.open.before")!({
    request: {
      background: false, purpose: "interactive", labels: {}, appendSystemPrompt: [], tools: [],
      capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
    },
  }) as any;
  const tool = opened?.tools?.find((entry: any) => entry.name === QA_ANSWERS_TOOL);
  const toolContext = (agentId: string) => ({
    agent: { id: agentId }, paseo: paseo.api, notifications: {}, signal: new AbortController().signal,
  }) as any;
  const callTool = async (agentId: string, input: unknown) => {
    assert.ok(tool, `${QA_ANSWERS_TOOL} 必须已附着`);
    const result = await tool.execute(input, toolContext(agentId)) as { text?: string; structuredContent?: any; isError?: boolean };
    const payload = result.structuredContent ?? (result.text ? JSON.parse(result.text) : {});
    return { ...payload, isError: result.isError ?? false } as any;
  };
  const callControlRaw = async (input: unknown) => await harness.handlers.get(CONTROL)!(input, { paseo: paseo.api } as any);
  return { paseo, harness, tool, callTool, callControlRaw, cleanup, async dispose() { await cleanup?.(); } };
}

function seed(f: Awaited<ReturnType<typeof fixture>>, agentId: string, doc: unknown) {
  f.paseo.ensureRecord(agentId).metadata[QA_KEY] = doc;
  f.paseo.calls.setMetadata.length = 0;
}
function rawDoc(f: Awaited<ReturnType<typeof fixture>>, agentId: string): string {
  return JSON.stringify(f.paseo.ensureRecord(agentId).metadata[QA_KEY]);
}

// ---------------------------------------------------------------------------
// M-02：answerId 统一严格 schema + 原型链键安全
// ---------------------------------------------------------------------------
test("M-02 schema: publish_qa_answer 入参与控制 RPC 三动作的 answerId 统一强制 ^qa-[1-9]\\d{0,8}$，拒绝原型链键与 qa-0", () => {
  const badIds = ["__proto__", "constructor", "toString", "valueOf", "hasOwnProperty", "qa-0", "qa-01", "qa-", "qa-abc", "qa-1234567890", " qa-1", "qa-1 "];
  const failures: string[] = [];
  for (const bad of badIds) {
    if (qaAnswerInputSchema.safeParse(answerInput({ answerId: bad })).success) failures.push(`publish input 接受 ${JSON.stringify(bad)}`);
    for (const action of ["mark_read", "mark_unread", "remove"] as const) {
      if (qaControlInputSchema.safeParse({ agentId: "a1", action, answerId: bad }).success) failures.push(`${action} 接受 ${JSON.stringify(bad)}`);
    }
  }
  assert.deepEqual(failures, [], `严格 answerIdSchema 未覆盖: ${failures.join("; ")}`);
  for (const good of ["qa-1", "qa-2", "qa-30", "qa-999999999"]) {
    assert.equal(qaAnswerInputSchema.safeParse(answerInput({ answerId: good })).success, true, `合法 ${good} 应通过 publish input`);
    assert.equal(qaControlInputSchema.safeParse({ agentId: "a1", action: "mark_read", answerId: good }).success, true, `合法 ${good} 应通过 mark_read`);
  }
});

test("M-02 publish_qa_answer: 传入 __proto__/constructor/toString/qa-0 均确定性拒绝、零写盘、原 QA 文档逐字节完好", async () => {
  const badIds = ["__proto__", "constructor", "toString", "valueOf", "qa-0"];
  const failures: string[] = [];
  for (const bad of badIds) {
    const f = await fixture();
    try {
      const original = validDoc("a1");
      seed(f, "a1", original);
      const before = rawDoc(f, "a1");
      const beforeMetadata = JSON.stringify(f.paseo.ensureRecord("a1").metadata);
      const res = await f.callTool("a1", answerInput({ answerId: bad, question: "恶意更新", answer: "恶意正文" }));
      if (res.isError !== true || res.ok !== false) failures.push(`${bad}: 未拒绝 ok=${res.ok} isError=${res.isError}`);
      if (rawDoc(f, "a1") !== before) failures.push(`${bad}: QA 文档被改写`);
      if (JSON.stringify(f.paseo.ensureRecord("a1").metadata) !== beforeMetadata) failures.push(`${bad}: metadata 被污染`);
      if (f.paseo.calls.setMetadata.length !== 0) failures.push(`${bad}: setMetadata 调用 ${f.paseo.calls.setMetadata.length} 次`);
      // 后续正常发布仍必须成功（文档未毒化）。
      const good = await f.callTool("a1", answerInput({ question: "后续正常问题", answer: "后续正常回答" }));
      if (good.ok !== true || good.answerId !== "qa-2") failures.push(`${bad}: 后续正常发布失败 ${JSON.stringify(good)}`);
    } finally { await f.dispose(); }
  }
  assert.deepEqual(failures, [], failures.join(" | "));
});

test("M-02 控制 RPC: mark_read/mark_unread/remove 对 __proto__/constructor/toString/qa-0 均返回 ok:false 且零写盘原文档逐字节完好", async () => {
  const badIds = ["__proto__", "constructor", "toString", "valueOf", "qa-0"];
  const failures: string[] = [];
  for (const bad of badIds) {
    for (const action of ["mark_read", "mark_unread", "remove"] as const) {
      const f = await fixture();
      try {
        const original = validDoc("a1");
        seed(f, "a1", original);
        const before = rawDoc(f, "a1");
        const beforeMetadata = JSON.stringify(f.paseo.ensureRecord("a1").metadata);
        let outcome: any;
        try {
          const res = await f.callControlRaw({ agentId: "a1", action, answerId: bad });
          outcome = { resolved: true, res };
        } catch (error) {
          outcome = { resolved: false, error: error instanceof Error ? error.message : String(error) };
        }
        if (!outcome.resolved) failures.push(`${action}/${bad}: 抛出而非返回明确 ok:false (${outcome.error.slice(0, 60)})`);
        else if (outcome.res?.ok !== false || typeof outcome.res?.error !== "string" || outcome.res.error.length === 0) {
          failures.push(`${action}/${bad}: 未返回 ok:false/error (${JSON.stringify(outcome.res).slice(0, 100)})`);
        }
        if (rawDoc(f, "a1") !== before) failures.push(`${action}/${bad}: QA 文档被改写`);
        if (JSON.stringify(f.paseo.ensureRecord("a1").metadata) !== beforeMetadata) failures.push(`${action}/${bad}: metadata 被污染`);
        if (f.paseo.calls.setMetadata.length !== 0) failures.push(`${action}/${bad}: setMetadata 调用 ${f.paseo.calls.setMetadata.length} 次`);
      } finally { await f.dispose(); }
    }
  }
  assert.deepEqual(failures, [], failures.join(" | "));
});

// ---------------------------------------------------------------------------
// S-01：refresh 实时身份守卫 fail-closed + 拒绝后台/子会话
// ---------------------------------------------------------------------------
test("S-01 实时身份守卫: refresh 返回 {}、{agent:null}、{agent:42}、{project:{}}、null、错配 id、background:true、parent-agent-id 全部拒绝且零写盘", async () => {
  const cases: Array<{ label: string; raw: unknown; override?: boolean }> = [
    { label: "{}", raw: {} },
    { label: "{agent:null}", raw: { agent: null, project: null } },
    { label: "{agent:42}", raw: { agent: 42, project: null } },
    { label: "{project:{}}", raw: { project: {} } },
    { label: "null", raw: null },
    { label: "数组响应", raw: [] },
    { label: "agent 空 id", raw: { agent: { id: "   ", metadata: {}, labels: {}, background: false }, project: null } },
    { label: "id 错配", raw: { agent: { id: "other-agent", metadata: {}, labels: {}, background: false, archivedAt: null }, project: null } },
    { label: "background:true", raw: { agent: { id: "a1", metadata: {}, labels: {}, background: true, archivedAt: null }, project: null } },
    { label: "paseo.parent-agent-id", raw: { agent: { id: "a1", metadata: {}, labels: { "paseo.parent-agent-id": "parent-1" }, background: false, archivedAt: null }, project: null } },
    { label: "parentAgentId", raw: { agent: { id: "a1", metadata: {}, labels: {}, parentAgentId: "parent-1", background: false, archivedAt: null }, project: null } },
  ];
  const failures: string[] = [];
  for (const scenario of cases) {
    const f = await fixture();
    try {
      const original = validDoc("a1");
      seed(f, "a1", original);
      const before = rawDoc(f, "a1");
      const originalRef = f.paseo.api.agents.ref.bind(f.paseo.api.agents);
      (f.paseo.api.agents as any).ref = (agentId: string) => {
        const handle = originalRef(agentId);
        return { ...handle, refresh: async () => scenario.raw };
      };
      const res = await f.callTool("a1", answerInput({ question: "守卫负例", answer: "不应写入" }));
      if (res.isError !== true || res.ok !== false) failures.push(`${scenario.label}: 未拒绝 ok=${res.ok} isError=${res.isError}`);
      if (typeof res.error !== "string" || res.error.length === 0 || res.error.length > 200) failures.push(`${scenario.label}: 错误提示不清晰/未限长 ${JSON.stringify(res.error)?.slice(0, 120)}`);
      if (rawDoc(f, "a1") !== before) failures.push(`${scenario.label}: 原文档被改写`);
      if (f.paseo.calls.setMetadata.length !== 0) failures.push(`${scenario.label}: setMetadata 调用 ${f.paseo.calls.setMetadata.length} 次`);
    } finally { await f.dispose(); }
  }
  assert.deepEqual(failures, [], failures.join(" | "));

  // 正控：真实契约 {agent:{id:"a1",...}} 且非子会话/非后台仍可发布。
  const okFixture = await fixture();
  try {
    seed(okFixture, "a1", null);
    const res = await okFixture.callTool("a1", answerInput({ question: "正控", answer: "正控回答" }));
    assert.equal(res.ok, true, `有效根会话应放行: ${JSON.stringify(res)}`);
  } finally { await okFixture.dispose(); }
});

// ---------------------------------------------------------------------------
// S-02：文档 schema 键值与 order 自洽
// ---------------------------------------------------------------------------
test("S-02 qaAnswersDocSchema: 拒绝 items 键值错配、非法自有键、order 重复/悬空/缺失，summarize fail-closed", () => {
  const mismatch = { version: 1, agentId: "a1", seq: 1, order: ["qa-1"], items: { "qa-1": item(2) } };
  const badKey = { version: 1, agentId: "a1", seq: 1, order: ["qa-1"], items: { "constructor": item(1) } };
  const duplicateOrder = { version: 1, agentId: "a1", seq: 2, order: ["qa-1", "qa-1"], items: { "qa-1": item(1), "qa-2": item(2) } };
  const danglingOrder = { version: 1, agentId: "a1", seq: 2, order: ["qa-1", "qa-999"], items: { "qa-1": item(1) } };
  const missingOrder = { version: 1, agentId: "a1", seq: 2, order: ["qa-1"], items: { "qa-1": item(1), "qa-2": item(2) } };
  const emptyOrder = { version: 1, agentId: "a1", seq: 1, order: [], items: { "qa-1": item(1) } };
  const failures: string[] = [];
  for (const [label, candidate] of Object.entries({ mismatch, badKey, duplicateOrder, danglingOrder, missingOrder, emptyOrder })) {
    if (qaAnswersDocSchema.safeParse(candidate).success) failures.push(`${label}: schema 错误接受不自洽文档`);
  }
  assert.deepEqual(failures, [], failures.join(" | "));
  assert.equal(qaAnswersDocSchema.safeParse(validDoc("a1")).success, true, "合法文档必须通过");
  assert.deepEqual(summarizeQaAnswers(mismatch, "a1"), { totalAnswers: 0, unreadCount: 0 }, "错配文档 summarize fail-closed");
  assert.deepEqual(summarizeQaAnswers(duplicateOrder, "a1"), { totalAnswers: 0, unreadCount: 0 }, "重复 order summarize fail-closed");
});

test("S-02 服务写盘前自洽守卫: 错配/重复 order 文档被拒绝且原文档逐字节保留；合法 30 条满容量仍可收敛并新增到 30 条", async () => {
  const corruptCases: Array<{ label: string; doc: unknown }> = [
    { label: "键值错配", doc: { version: 1, agentId: "a1", seq: 1, order: ["qa-1"], items: { "qa-1": item(2) } } },
    { label: "重复 order", doc: { version: 1, agentId: "a1", seq: 2, order: ["qa-1", "qa-1"], items: { "qa-1": item(1), "qa-2": item(2) } } },
    { label: "悬空 order", doc: { version: 1, agentId: "a1", seq: 1, order: ["qa-1", "qa-999"], items: { "qa-1": item(1) } } },
    { label: "缺失 order", doc: { version: 1, agentId: "a1", seq: 2, order: ["qa-1"], items: { "qa-1": item(1), "qa-2": item(2) } } },
  ];
  const failures: string[] = [];
  for (const testCase of corruptCases) {
    const f = await fixture();
    try {
      seed(f, "a1", testCase.doc);
      const before = rawDoc(f, "a1");
      const res = await f.callTool("a1", answerInput({ question: "不应写入损坏文档", answer: "不应写入" }));
      if (res.isError !== true || res.ok !== false) failures.push(`${testCase.label}: publish 未拒绝`);
      if (rawDoc(f, "a1") !== before) failures.push(`${testCase.label}: 损坏文档被改写`);
      if (f.paseo.calls.setMetadata.length !== 0) failures.push(`${testCase.label}: publish setMetadata ${f.paseo.calls.setMetadata.length} 次`);
      let outcome: any;
      try { outcome = await f.callControlRaw({ agentId: "a1", action: "mark_all_read" }); }
      catch (error) { outcome = { thrown: true, error: error instanceof Error ? error.message : String(error) }; }
      if (outcome.thrown) failures.push(`${testCase.label}: mark_all_read 抛出而非 ok:false`);
      else if (outcome.ok !== false) failures.push(`${testCase.label}: mark_all_read 未返回 ok:false`);
      if (rawDoc(f, "a1") !== before) failures.push(`${testCase.label}: mark_all_read 改写了损坏文档`);
      if (f.paseo.calls.setMetadata.length !== 0) failures.push(`${testCase.label}: 控制 RPC setMetadata ${f.paseo.calls.setMetadata.length} 次`);
    } finally { await f.dispose(); }
  }
  assert.deepEqual(failures, [], failures.join(" | "));

  // 正控：30 条合法文档发布第 31 条 → 淘汰最老已读/最老创建，确定收敛到 30，不丢更新。
  const ok = await fixture({ now: 50_000 });
  try {
    const entries = Array.from({ length: 30 }, (_, i) => item(i + 1, { createdAt: i + 1, updatedAt: i + 1 }));
    seed(ok, "a1", makeDoc("a1", entries));
    const res = await ok.callTool("a1", answerInput({ question: "第 31 条", answer: "合法收敛" }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.totalCount, 30);
    const stored = ok.paseo.ensureRecord("a1").metadata[QA_KEY] as any;
    assert.equal(Object.keys(stored.items).length, 30);
    assert.equal(stored.items["qa-1"], undefined, "全未读时淘汰最老创建 qa-1");
    assert.ok(stored.items["qa-31"], "新条保留");
    assert.equal(qaAnswersDocSchema.safeParse(stored).success, true, "写盘结果必须自洽");
  } finally { await ok.dispose(); }
});

// ---------------------------------------------------------------------------
// M-01：控制 RPC agentId 严格校验 + 目标会话守卫 + 文档归属 + ok:false
// ---------------------------------------------------------------------------
test("M-01 schema: 控制 RPC agentId 非空、无首尾/内部空白、无控制字符/路径分隔符、限长 256；合法 Paseo UUID 等通过", () => {
  const badAgentIds = ["", "   ", " a1", "a1 ", "a 1", "a\t1", "a\n1", "../a1", "a/b", "a\\b", "a1\u0000", "-a1", "_a1", "a1".repeat(129), "a1".repeat(200)];
  const failures: string[] = [];
  for (const agentId of badAgentIds) {
    for (const action of ["mark_read", "mark_unread", "mark_all_read", "remove"] as const) {
      const input = action === "mark_all_read" ? { agentId, action } : { agentId, action, answerId: "qa-1" };
      if (qaControlInputSchema.safeParse(input).success) failures.push(`${action} 接受非法 agentId ${JSON.stringify(agentId).slice(0, 40)}`);
    }
  }
  assert.deepEqual(failures, [], failures.join(" | "));
  for (const agentId of ["a1", "agent-a", "root_ok", "550e8400-e29b-41d4-a716-446655440000", "host:agent.1"]) {
    for (const action of ["mark_read", "mark_unread", "mark_all_read", "remove"] as const) {
      const input = action === "mark_all_read" ? { agentId, action } : { agentId, action, answerId: "qa-1" };
      assert.equal(qaControlInputSchema.safeParse(input).success, true, `${action} 应接受合法 agentId ${agentId}`);
    }
  }
});

test("M-01 控制 RPC 目标守卫: 四种动作对不存在/已归档/子会话/后台/畸形 refresh/跨属/损坏文档全部返回 ok:false 且零写盘", async () => {
  type Scenario = {
    label: string;
    prepare: (f: Awaited<ReturnType<typeof fixture>>, agentId: string) => void;
    doc: (agentId: string) => unknown;
  };
  const scenarios: Scenario[] = [
    { label: "不存在会话", prepare: (f, id) => { f.paseo.ensureRecord(id).deleted = true; }, doc: id => validDoc(id) },
    { label: "已归档会话", prepare: (f, id) => { f.paseo.ensureRecord(id).archivedAt = new Date().toISOString(); }, doc: id => validDoc(id) },
    { label: "子会话(parent-agent-id)", prepare: (f, id) => { f.paseo.ensureRecord(id).labels = { "paseo.parent-agent-id": "parent-1" }; }, doc: id => validDoc(id) },
    { label: "子会话(parentAgentId)", prepare: (f, id) => { f.paseo.ensureRecord(id).parentAgentId = "parent-1"; }, doc: id => validDoc(id) },
    { label: "后台会话", prepare: (f, id) => { f.paseo.ensureRecord(id).background = true; }, doc: id => validDoc(id) },
    { label: "错属文档", prepare: () => {}, doc: () => validDoc("other-agent") },
    { label: "损坏文档", prepare: () => {}, doc: id => ({ version: 1, agentId: id, seq: 1, order: ["qa-1"], items: { "qa-1": { broken: true } } }) },
    { label: "键值错配文档", prepare: () => {}, doc: id => ({ version: 1, agentId: id, seq: 1, order: ["qa-1"], items: { "qa-1": item(2) } }) },
  ];
  const actions = ["mark_read", "mark_unread", "mark_all_read", "remove"] as const;
  const failures: string[] = [];
  for (const scenario of scenarios) {
    const f = await fixture();
    try {
      const target = "a1";
      scenario.prepare(f, target);
      const original = structuredClone(scenario.doc(target));
      for (const action of actions) {
        seed(f, target, structuredClone(original));
        // 非存在/子会话/归档/后台等若被错误放行写盘，setMetadata 记录会增加；每次动作前清零计数。
        f.paseo.calls.setMetadata.length = 0;
        const before = rawDoc(f, target);
        const input = action === "mark_all_read" ? { agentId: target, action } : { agentId: target, action, answerId: "qa-1" };
        let outcome: any;
        try {
          const res = await f.callControlRaw(input);
          outcome = { resolved: true, res };
        } catch (error) {
          outcome = { resolved: false, error: error instanceof Error ? error.message : String(error) };
        }
        if (!outcome.resolved) failures.push(`${scenario.label}/${action}: 抛出而非 ok:false (${outcome.error.slice(0, 60)})`);
        else if (outcome.res?.ok !== false || typeof outcome.res?.error !== "string" || outcome.res.error.length === 0) {
          failures.push(`${scenario.label}/${action}: 未返回明确 ok:false/error (${JSON.stringify(outcome.res).slice(0, 100)})`);
        }
        if (rawDoc(f, target) !== before) failures.push(`${scenario.label}/${action}: 原 QA 文档被改写`);
        if (f.paseo.calls.setMetadata.length !== 0) failures.push(`${scenario.label}/${action}: setMetadata ${f.paseo.calls.setMetadata.length} 次`);
      }
    } finally { await f.dispose(); }
  }
  assert.deepEqual(failures, [], failures.join(" | "));

  // 畸形 refresh 响应（无法核验目标存在/身份）对四种动作同样 fail-closed。
  const malformed = await fixture();
  try {
    seed(malformed, "a1", validDoc("a1"));
    const before = rawDoc(malformed, "a1");
    const originalRef = malformed.paseo.api.agents.ref.bind(malformed.paseo.api.agents);
    (malformed.paseo.api.agents as any).ref = (agentId: string) => ({ ...originalRef(agentId), refresh: async () => ({ agent: null, project: null }) });
    for (const action of actions) {
      const input = action === "mark_all_read" ? { agentId: "a1", action } : { agentId: "a1", action, answerId: "qa-1" };
      const res = await malformed.callControlRaw(input);
      assert.equal(res.ok, false, `畸形 refresh/${action} 必须 ok:false`);
      assert.equal(typeof res.error, "string");
      assert.equal(rawDoc(malformed, "a1"), before);
      assert.equal(malformed.paseo.calls.setMetadata.length, 0);
    }
  } finally { await malformed.dispose(); }
});

test("M-01 合法会话无合法 QA 文档: mark_all_read 明确无变更 ok:true 零计数且零写盘；其余三动作 ok:false 零写盘，绝不凭空制造空文档", async () => {
  const f = await fixture();
  try {
    // 合法、未归档、非子会话、非后台，但尚无 QA 文档。
    f.paseo.ensureRecord("a1");
    f.paseo.calls.setMetadata.length = 0;
    const all = await f.callControlRaw({ agentId: "a1", action: "mark_all_read" });
    assert.deepEqual([all.ok, all.unreadCount, all.totalCount], [true, 0, 0], `无文档 mark_all_read 应明确无变更: ${JSON.stringify(all)}`);
    for (const action of ["mark_read", "mark_unread", "remove"] as const) {
      const res = await f.callControlRaw({ agentId: "a1", action, answerId: "qa-1" });
      assert.equal(res.ok, false, `${action} 无文档必须 ok:false`);
      assert.equal(typeof res.error, "string");
    }
    assert.equal(f.paseo.calls.setMetadata.length, 0, "四种动作均不得凭空写盘/制造空文档");
    assert.equal(f.paseo.ensureRecord("a1").metadata[QA_KEY], undefined, "QA metadata 键必须保持不存在");
  } finally { await f.dispose(); }
});
