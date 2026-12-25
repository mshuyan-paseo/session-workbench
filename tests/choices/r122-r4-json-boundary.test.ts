/**
 * R122 r4 / M3-01 先红后绿回归：入口统一归一化为纯 JSON 数据，关掉整类畸形 JS 对象。
 *
 * 负例形状：
 *  A. items 合法键 qa-2 为抛错 getter（order 含 qa-1/qa-2）
 *  B. 顶层 version 为抛错 getter
 *  C. items["qa-1"].answer 为抛错 getter
 *  D. 顶层 Proxy get 陷阱在读取 version 时抛错
 *  E. items Proxy get 陷阱在读取合法键 qa-1 时抛错
 *  F. 循环引用（item.self 指向自身）
 *  G. BigInt 字段（JSON.stringify 抛 TypeError）
 *
 * 断言：schema.safeParse 不抛且 success=false；parseQaAnswersDocStrict=null；
 * summary 零 / list 空；写路径与四控制动作拒绝 ok:false/零写盘/原对象引用保留/响应脱敏。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  QA_ANSWERS_METADATA_KEY, QA_ANSWERS_RPC_NAME, QA_ANSWERS_TOOL,
  listQaAnswers, parseQaAnswersDocStrict, qaAnswersDocSchema, summarizeQaAnswers,
} from "../../shared/qa-answers.ts";
import { createFakePaseo, createHarness } from "./helpers.ts";

const QA_KEY = QA_ANSWERS_METADATA_KEY;
const CONTROL = QA_ANSWERS_RPC_NAME;
const SECRET = "m301-secret-token-abc123";
const PRIVATE_EMAIL = "m301.owner@example.com";
const PRIVATE_PATH = "/opt/company/private/m301-secret.txt";
const BOOM = `getter/proxy boomed ${SECRET} ${PRIVATE_EMAIL} ${PRIVATE_PATH}`;

function item(id: string, patch: Record<string, unknown> = {}) {
  return {
    answerId: id,
    question: `原始问题 ${id}`,
    answer: `原始回答 ${id}`,
    read: false,
    readAt: null,
    createdAt: 1_000,
    updatedAt: 1_001,
    ...patch,
  };
}
function pureDoc(two = false): any {
  const entries = two ? [item("qa-1"), item("qa-2", { createdAt: 1_001, updatedAt: 1_002 })] : [item("qa-1")];
  return JSON.parse(JSON.stringify({
    version: 1,
    agentId: "a1",
    seq: entries.length,
    order: entries.map(entry => entry.answerId),
    items: Object.fromEntries(entries.map(entry => [entry.answerId, entry])),
  }));
}
function throwingGetter(): never {
  throw new Error(BOOM);
}
function defineThrowingGetter(target: any, key: string) {
  Object.defineProperty(target, key, { enumerable: true, configurable: true, get: throwingGetter });
}

type Shape = { name: string; make: () => any };
const SHAPES: Shape[] = [
  {
    name: "items合法键qa-2抛错getter",
    make: () => {
      const raw = pureDoc(true);
      defineThrowingGetter(raw.items, "qa-2");
      assert.deepEqual(Object.keys(raw.items), ["qa-1", "qa-2"]);
      assert.equal(typeof Object.getOwnPropertyDescriptor(raw.items, "qa-2")?.get, "function");
      return raw;
    },
  },
  {
    name: "顶层version抛错getter",
    make: () => {
      const raw = pureDoc();
      defineThrowingGetter(raw, "version");
      return raw;
    },
  },
  {
    name: "items[qa-1].answer抛错getter",
    make: () => {
      const raw = pureDoc();
      defineThrowingGetter(raw.items["qa-1"], "answer");
      return raw;
    },
  },
  {
    name: "顶层Proxy get陷阱抛错",
    make: () => {
      const raw = pureDoc();
      return new Proxy(raw, {
        get(target, prop, receiver) {
          if (prop === "version") throw new Error(`proxy get boom ${BOOM}`);
          return Reflect.get(target, prop, receiver);
        },
      });
    },
  },
  {
    name: "items Proxy get陷阱读取qa-1抛错",
    make: () => {
      const raw = pureDoc();
      raw.items = new Proxy(raw.items, {
        get(target, prop, receiver) {
          if (prop === "qa-1") throw new Error(`proxy items get boom ${BOOM}`);
          return Reflect.get(target, prop, receiver);
        },
      });
      return raw;
    },
  },
  {
    name: "循环引用",
    make: () => {
      const raw = pureDoc();
      raw.items["qa-1"].self = raw.items["qa-1"];
      return raw;
    },
  },
  {
    name: "BigInt字段",
    make: () => {
      const raw = pureDoc();
      raw.seq = 1n;
      return raw;
    },
  },
];

function capture<T>(fn: () => T): { threw: boolean; value?: T; error?: string } {
  try {
    return { threw: false, value: fn() };
  } catch (error) {
    return { threw: true, error: error instanceof Error ? error.message : String(error) };
  }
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
type Fixture = Awaited<ReturnType<typeof fixture>>;
function seedRaw(f: Fixture, raw: any) {
  const record = f.paseo.ensureRecord("a1");
  record.metadata[QA_KEY] = raw;
  record.metadata["other.module"] = { untouched: true };
  f.paseo.calls.setMetadata.length = 0;
}
function assertSanitizedBoundaryError(label: string, error: unknown, failures: string[]) {
  if (typeof error !== "string" || error.length === 0) {
    failures.push(`${label}: error 非非空字符串`);
    return;
  }
  if (error.length > 200) failures.push(`${label}: error 长度 ${error.length} > 200`);
  if (!/损坏|归属不符/.test(error)) failures.push(`${label}: 未走既有损坏/归属不符出口 (${error.slice(0, 90)})`);
  for (const leaked of [SECRET, PRIVATE_EMAIL, PRIVATE_PATH]) {
    if (error.includes(leaked)) failures.push(`${label}: error 泄露敏感原文 ${leaked}`);
  }
}

test("M3-01 读入口统一纯JSON归一化：七种畸形对象下 schema.safeParse 不抛且失败、strict=null、summary零、list空", () => {
  const failures: string[] = [];
  for (const shape of SHAPES) {
    const raw = shape.make();
    const schemaOutcome = capture(() => qaAnswersDocSchema.safeParse(raw));
    if (schemaOutcome.threw) failures.push(`${shape.name}: qaAnswersDocSchema.safeParse 抛出 ${schemaOutcome.error}`);
    else if (schemaOutcome.value?.success !== false) failures.push(`${shape.name}: safeParse 未 fail-closed`);

    const strictOutcome = capture(() => parseQaAnswersDocStrict(raw, "a1"));
    if (strictOutcome.threw) failures.push(`${shape.name}: parseQaAnswersDocStrict 抛出 ${strictOutcome.error}`);
    else if (strictOutcome.value !== null) failures.push(`${shape.name}: strict 未返回 null`);

    const summaryOutcome = capture(() => summarizeQaAnswers(raw, "a1"));
    if (summaryOutcome.threw) failures.push(`${shape.name}: summarizeQaAnswers 抛出 ${summaryOutcome.error}`);
    else if (summaryOutcome.value?.totalAnswers !== 0 || summaryOutcome.value?.unreadCount !== 0) {
      failures.push(`${shape.name}: summary 未 fail-closed 为零 (${JSON.stringify(summaryOutcome.value)})`);
    }

    const listOutcome = capture(() => listQaAnswers(raw, "a1"));
    if (listOutcome.threw) failures.push(`${shape.name}: listQaAnswers 抛出 ${listOutcome.error}`);
    else if (!Array.isArray(listOutcome.value) || listOutcome.value.length !== 0) {
      failures.push(`${shape.name}: list 未 fail-closed 为空 (${JSON.stringify(listOutcome.value)})`);
    }
  }
  // 正控：纯 JSON 合法原始文档与既有 R-01 自有 __proto__ 非法键在归一化后仍分别通过/拒绝。
  const good = pureDoc();
  assert.equal(qaAnswersDocSchema.safeParse(good).success, true, "纯 JSON 合法文档必须通过");
  assert.deepEqual(summarizeQaAnswers(good, "a1"), { totalAnswers: 1, unreadCount: 1 });
  assert.equal(listQaAnswers(good, "a1").length, 1);
  const rawProto = JSON.parse('{"version":1,"agentId":"a1","seq":1,"order":["qa-1"],"items":{"qa-1":' + JSON.stringify(item("qa-1")) + ',"__proto__":' + JSON.stringify(item("qa-1")) + '}}');
  assert.equal(Object.hasOwn(rawProto.items, "__proto__"), true);
  assert.equal(qaAnswersDocSchema.safeParse(rawProto).success, false, "归一化保留自有 __proto__，仍须被 R-01 扫描拒绝");
  assert.equal(parseQaAnswersDocStrict(rawProto, "a1"), null);
  assert.deepEqual(failures, [], failures.join(" | "));
});

test("M3-01 写路径 publish_qa_answer：七种畸形原始对象全部走损坏出口拒绝、脱敏、零写盘且原对象引用/other metadata 保留", async () => {
  const failures: string[] = [];
  for (const shape of SHAPES) {
    const f = await fixture();
    try {
      const raw = shape.make();
      seedRaw(f, raw);
      const record = f.paseo.ensureRecord("a1");
      const res = await f.callTool({ question: "尝试写入畸形来源", answer: "不得写入或回写归一化数据" });
      if (res.isError !== true || res.ok !== false) failures.push(`${shape.name}: publish 未 isError/ok:false (${JSON.stringify(res).slice(0, 110)})`);
      assertSanitizedBoundaryError(`${shape.name}/publish`, res.error, failures);
      if (record.metadata[QA_KEY] !== raw) failures.push(`${shape.name}: 原始对象引用被替换/归一化结果被写回`);
      if (JSON.stringify(record.metadata["other.module"]) !== '{"untouched":true}') failures.push(`${shape.name}: 其他模块 metadata 被改写`);
      if (f.paseo.calls.setMetadata.length !== 0) failures.push(`${shape.name}: publish setMetadata ${f.paseo.calls.setMetadata.length} 次`);
    } finally { await f.dispose(); }
  }
  assert.deepEqual(failures, [], failures.join(" | "));
});

test("M3-01 控制 RPC 四动作：七种畸形原始对象全部返回 ok:false 损坏出口、脱敏、零写盘且原对象保留", async () => {
  const actions = ["mark_read", "mark_unread", "mark_all_read", "remove"] as const;
  const failures: string[] = [];
  for (const shape of SHAPES) {
    for (const action of actions) {
      const f = await fixture();
      try {
        const raw = shape.make();
        seedRaw(f, raw);
        const record = f.paseo.ensureRecord("a1");
        const input = action === "mark_all_read" ? { agentId: "a1", action } : { agentId: "a1", action, answerId: "qa-1" };
        const res = await f.callRpc(input);
        if (res?.ok !== false) failures.push(`${shape.name}/${action}: 未返回 ok:false (${JSON.stringify(res).slice(0, 110)})`);
        assertSanitizedBoundaryError(`${shape.name}/${action}`, res?.error, failures);
        if (record.metadata[QA_KEY] !== raw) failures.push(`${shape.name}/${action}: 原始对象引用被替换/归一化结果被写回`);
        if (JSON.stringify(record.metadata["other.module"]) !== '{"untouched":true}') failures.push(`${shape.name}/${action}: 其他模块 metadata 被改写`);
        if (f.paseo.calls.setMetadata.length !== 0) failures.push(`${shape.name}/${action}: setMetadata ${f.paseo.calls.setMetadata.length} 次`);
      } finally { await f.dispose(); }
    }
  }
  assert.deepEqual(failures, [], failures.join(" | "));
});
