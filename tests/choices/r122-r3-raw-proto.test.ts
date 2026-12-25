/**
 * R122 r3 / R-01 先红后绿负例：
 * 外部手工构造并落盘的原始 metadata 若 items 含自有 "__proto__" 键（JSON.parse 可得到），
 * Zod z.record 可能在 superRefine 前剥离该键而误判合法并静默清洗。
 * 必须在 Zod 解析前扫描原始 items 自有键；非法键与现有损坏文档同一出口：
 *  - 读路径 summarizeQaAnswers/listQaAnswers fail-closed 为零/空；
 *  - 写路径 publish_qa_answer 与控制 RPC 全部拒绝、零写盘、原字节保留。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  QA_ANSWERS_METADATA_KEY, QA_ANSWERS_RPC_NAME, QA_ANSWERS_TOOL,
  listQaAnswers, qaAnswersDocSchema, summarizeQaAnswers,
} from "../../shared/qa-answers.ts";
import { createFakePaseo, createHarness } from "./helpers.ts";

const QA_KEY = QA_ANSWERS_METADATA_KEY;
const CONTROL = QA_ANSWERS_RPC_NAME;

const validItem = {
  answerId: "qa-1",
  question: "外部原始问题",
  summary: "外部原始摘要",
  answer: "外部原始回答\n\n- 保留原字节",
  read: false,
  readAt: null,
  createdAt: 1_000,
  updatedAt: 1_001,
};

/** 原始 JSON 文本手工构造：JSON.parse 后 items 是普通对象且含自有 "__proto__" 键（不在原型链上）。 */
function rawJsonWithOwnProto(): string {
  const protoValue = {
    answerId: "qa-1",
    question: "被原型键夹带的外部值",
    answer: "若 zod 剥离该键则会被静默清洗",
    read: false,
    readAt: null,
    createdAt: 2_000,
    updatedAt: 2_001,
  };
  return `{"version":1,"agentId":"a1","seq":1,"order":["qa-1"],"items":{"qa-1":${JSON.stringify(validItem)},"__proto__":${JSON.stringify(protoValue)}}}`;
}

function rawDocWithOwnProto(): any {
  const parsed = JSON.parse(rawJsonWithOwnProto());
  assert.equal(Object.hasOwn(parsed, "__proto__"), false, "顶层不应有自有 __proto__（避免误解）");
  assert.equal(Object.hasOwn(parsed.items, "__proto__"), true, "前置条件：JSON.parse 得到的 items 必须含自有 __proto__ 键");
  assert.ok(Object.keys(parsed.items).includes("__proto__"), "Object.keys 必须能看到自有 __proto__ 键");
  return parsed;
}

function validRawJson(): string {
  return `{"version":1,"agentId":"a1","seq":1,"order":["qa-1"],"items":{"qa-1":${JSON.stringify(validItem)}}}`;
}

async function fixture(options: { now?: number } = {}) {
  const serverModule: any = await import("../../server/qa/index.ts");
  const paseo = createFakePaseo();
  const harness = createHarness(paseo.api);
  let clock = options.now ?? 1_900_000_000_000;
  const cleanup = serverModule.createQaServer(harness.server, { now: () => clock });
  const opened: any = await harness.hooks.get("agent.open.before")!({
    request: {
      background: false, purpose: "interactive", labels: {}, appendSystemPrompt: [], tools: [],
      capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
    },
  });
  const tool = opened?.tools?.find((entry: any) => entry.name === QA_ANSWERS_TOOL);
  assert.ok(tool, "publish_qa_answer 必须附着");
  const callTool = async (input: unknown) => {
    const result: any = await tool.execute(input, {
      agent: { id: "a1" }, paseo: paseo.api, notifications: {}, signal: new AbortController().signal,
    });
    const payload = result.structuredContent ?? (result.text ? JSON.parse(result.text) : {});
    return { ...payload, isError: result.isError ?? false } as any;
  };
  const callRpc = async (input: unknown) => await harness.handlers.get(CONTROL)!(input, { paseo: paseo.api } as any);
  return { paseo, callTool, callRpc, async dispose() { await cleanup?.(); } };
}

function seedRaw(f: Awaited<ReturnType<typeof fixture>>, raw: any) {
  const record = f.paseo.ensureRecord("a1");
  record.metadata[QA_KEY] = raw;
  record.metadata["other.module"] = { untouched: true };
  f.paseo.calls.setMetadata.length = 0;
}
function rawBytes(f: Awaited<ReturnType<typeof fixture>>): string {
  return JSON.stringify(f.paseo.ensureRecord("a1").metadata[QA_KEY]);
}

test("R-01 原始 JSON 自有 __proto__ 键：Zod 解析前即判损坏，schema 不静默清洗，summary/list fail-closed 为零/空；合法原始 JSON 仍通过", () => {
  const raw = rawDocWithOwnProto();
  const before = JSON.stringify(raw);
  assert.equal(qaAnswersDocSchema.safeParse(raw).success, false, "含自有 __proto__ 的原始 items 必须被 schema 拒绝（不得先剥离再成功）");
  assert.deepEqual(summarizeQaAnswers(raw, "a1"), { totalAnswers: 0, unreadCount: 0 }, "summary 对含自有 __proto__ 的原始 metadata fail-closed 为零");
  assert.deepEqual(listQaAnswers(raw, "a1"), [], "list 对含自有 __proto__ 的原始 metadata fail-closed 为空");
  assert.equal(JSON.stringify(raw), before, "校验失败不得改写调用方原始对象");
  assert.equal(Object.hasOwn(raw.items, "__proto__"), true, "校验失败不得静默删除原对象自有键");

  // 正控：没有非法自有键的同一原始 JSON 结构仍正常通过并计数 1。
  const good = JSON.parse(validRawJson());
  assert.equal(qaAnswersDocSchema.safeParse(good).success, true, "合法原始 JSON 必须通过");
  assert.deepEqual(summarizeQaAnswers(good, "a1"), { totalAnswers: 1, unreadCount: 1 });
  assert.equal(listQaAnswers(good, "a1").length, 1);
});

test("R-01 写路径 publish_qa_answer：含自有 __proto__ 的已落盘原始 metadata 判损坏，isError/ok:false、零写盘、原字节与其他模块 metadata 完好", async () => {
  const f = await fixture();
  try {
    const raw = rawDocWithOwnProto();
    seedRaw(f, raw);
    const before = rawBytes(f);
    assert.ok(before.includes('"__proto__"'), "落盘前原始字节应包含自有 __proto__ 键");
    const res = await f.callTool({ question: "尝试写入", answer: "不得清洗损坏文档" });
    assert.equal(res.isError, true, `publish 必须拒绝损坏文档: ${JSON.stringify(res)}`);
    assert.equal(res.ok, false);
    assert.match(String(res.error), /损坏|归属不符/, "应走现有损坏文档同一错误出口");
    assert.equal(rawBytes(f), before, "损坏原始 metadata 必须逐字节保留，不得静默清洗 __proto__");
    assert.equal(Object.hasOwn((f.paseo.ensureRecord("a1").metadata[QA_KEY] as any).items, "__proto__"), true);
    assert.deepEqual(f.paseo.ensureRecord("a1").metadata["other.module"], { untouched: true });
    assert.equal(f.paseo.calls.setMetadata.length, 0, "拒绝写路径 setMetadata 必须为 0");
  } finally { await f.dispose(); }
});

test("R-01 写路径控制 RPC 四动作：含自有 __proto__ 的原始 metadata 全部返回 ok:false、零写盘、原字节完好", async () => {
  const actions = ["mark_read", "mark_unread", "mark_all_read", "remove"] as const;
  const failures: string[] = [];
  for (const action of actions) {
    const f = await fixture();
    try {
      const raw = rawDocWithOwnProto();
      seedRaw(f, raw);
      const before = rawBytes(f);
      const input = action === "mark_all_read" ? { agentId: "a1", action } : { agentId: "a1", action, answerId: "qa-1" };
      const res = await f.callRpc(input);
      if (res?.ok !== false || typeof res?.error !== "string" || !/损坏|归属不符/.test(res.error)) {
        failures.push(`${action}: 未走损坏/归属不符明确 ok:false (${JSON.stringify(res).slice(0, 120)})`);
      }
      if (rawBytes(f) !== before) failures.push(`${action}: 原始 metadata 字节被清洗/改写`);
      if (Object.hasOwn((f.paseo.ensureRecord("a1").metadata[QA_KEY] as any).items, "__proto__") !== true) failures.push(`${action}: 自有 __proto__ 键被静默删除`);
      if (f.paseo.calls.setMetadata.length !== 0) failures.push(`${action}: setMetadata 调用 ${f.paseo.calls.setMetadata.length} 次`);
    } finally { await f.dispose(); }
  }
  assert.deepEqual(failures, [], failures.join(" | "));
});
