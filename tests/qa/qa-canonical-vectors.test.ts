import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { projectQaReview, parseQaDocStrict } from "../../shared/qa-contract.ts";
import { summarizePendingChoices } from "../../shared/choices.ts";
import { summarizeQaAnswers } from "../../shared/qa-answers.ts";

interface CanonicalVectorCase { now: number; expected: unknown }
interface CanonicalVector {
  id: string; description: string; raw: any; fullSchemaValid: boolean; proxy?: boolean;
  getter?: boolean; customPrototype?: boolean; symbolKey?: boolean;
  cases: CanonicalVectorCase[];
}
interface CanonicalFixture {
  schemaVersion: number; digest: string; qaMetadataKey: string; canonicalSource: string;
  limits: Record<string, number>; vectors: CanonicalVector[];
  legacySamples: Array<{ id: string; now: number; choicesDoc: any; qaAnswersDoc: any; expected: { choicesWaiting: boolean; qaAnswersUnread: boolean } }>;
  [key: string]: unknown;
}

const fixture = JSON.parse(readFileSync(resolve(process.cwd(), "tests/fixtures/qa-canonical-vectors.json"), "utf8")) as CanonicalFixture;
const EXPECTED_AGENT = "agent-canonical";
const T0 = 1_800_000_000_000;

test("R145 跨仓 canonical vectors：真实 SW Zod/projectQaReview 对拍固定 25 组 × 全时间边界，digest 与完整 schema 接受面锁定", () => {
  const { digest, ...payload } = fixture;
  const recomputed = "sha256:" + createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
  assert.equal(recomputed, digest, "向量文件 digest 必须等于规范化 payload SHA-256（R146/R147 镜像锁定同一 hash）");
  assert.equal(fixture.schemaVersion, 1);
  assert.equal(fixture.qaMetadataKey, "session-workbench-qa");
  assert.equal(fixture.vectors.length, 25);
  const byId = new Map(fixture.vectors.map(v => [v.id, v]));
  for (const required of [
    "empty-doc", "orange-1", "blue-1", "mixed-orange-blue", "same-topic-pending-and-unread",
    "orange-only-expiry-boundary", "read-history-only", "archived", "wrong-owner", "unknown-top-level-key",
    "malformed-review-counts", "emoji-title-48-codepoints", "emoji-title-49-over-limit", "too-many-active-topics",
    "proxy-throwing-getter", "missing-key",
    "topics-null", "topics-string", "topics-array", "topics-unknown-nested-key", "accessor-getter",
    "custom-prototype-class-instance", "symbol-own-key", "oversized-doc-over-64k",
  ]) assert.ok(byId.has(required), `缺少 canonical vector: ${required}`);
  for (const vector of fixture.vectors) {
    assert.ok(vector.cases.length >= 1, `${vector.id}: 至少一个时间点`);
    let raw: unknown = vector.raw;
    for (const item of vector.cases) {
      raw = vector.raw;
      let getterHits = 0;
      if (vector.proxy) {
        const target = vector.raw;
        raw = new Proxy(target, {
          get() { throw new Error("proxy get trap"); },
          ownKeys() { throw new Error("proxy ownKeys trap"); },
        });
      }
      if (vector.getter) {
        const target = vector.raw;
        raw = { ...target, get review() { getterHits += 1; return target.review; } };
      }
      if (vector.customPrototype) {
        raw = Object.assign(Object.create({ inherited: true }), vector.raw);
      }
      if (vector.symbolKey) {
        const withSymbol: any = { ...vector.raw };
        withSymbol[Symbol("hidden")] = 1;
        raw = withSymbol;
      }
      let actual: unknown;
      assert.doesNotThrow(() => { actual = projectQaReview(raw, EXPECTED_AGENT, item.now); }, `${vector.id}@${item.now}: Proxy/损坏输入绝不抛出`);
      assert.deepEqual(actual, item.expected, `${vector.id}@${item.now}: projectQaReview 与 canonical expected 不一致`);
      if (vector.getter) assert.equal(getterHits, 0, `${vector.id}@${item.now}: 读取校验不得触发 getter 副作用`);
    }
    if (vector.raw !== null && !vector.proxy) {
      const owner = typeof vector.raw?.agentId === "string" ? vector.raw.agentId : EXPECTED_AGENT;
      const accepted = parseQaDocStrict(raw, owner) !== null;
      assert.equal(accepted, vector.fullSchemaValid, `${vector.id}: 完整严格 schema 接受面与向量标注一致`);
    }
  }
  // 关键 oracle 断言（明示语义，避免仅自证生成器）：
  assert.deepEqual(projectQaReview(byId.get("mixed-orange-blue")!.raw, EXPECTED_AGENT, T0), { actionable: true, pendingCount: 2, unreadCount: 1, actionableCount: 3, earliestExpiresAt: T0 + 120_000, alertRevision: 4 });
  assert.deepEqual(projectQaReview(byId.get("mixed-orange-blue")!.raw, EXPECTED_AGENT, T0 + 120_000), { actionable: true, pendingCount: 1, unreadCount: 1, actionableCount: 2, earliestExpiresAt: T0 + 300_000, alertRevision: 4 });
  assert.deepEqual(projectQaReview(byId.get("same-topic-pending-and-unread")!.raw, EXPECTED_AGENT, T0 + 59_999), { actionable: true, pendingCount: 1, unreadCount: 0, actionableCount: 1, earliestExpiresAt: T0 + 60_000, alertRevision: 9 });
  assert.deepEqual(projectQaReview(byId.get("same-topic-pending-and-unread")!.raw, EXPECTED_AGENT, T0 + 60_000), { actionable: true, pendingCount: 0, unreadCount: 1, actionableCount: 1, earliestExpiresAt: null, alertRevision: 9 });
  assert.deepEqual(projectQaReview(byId.get("orange-only-expiry-boundary")!.raw, EXPECTED_AGENT, T0 + 60_000), { actionable: false, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, alertRevision: 1 });
  assert.equal(projectQaReview(byId.get("archived")!.raw, EXPECTED_AGENT, T0), null);
  assert.equal(projectQaReview(byId.get("wrong-owner")!.raw, EXPECTED_AGENT, T0), null);
  assert.equal(projectQaReview(byId.get("missing-key")!.raw, EXPECTED_AGENT, T0), null);
  const emoji48 = byId.get("emoji-title-48-codepoints")!.raw.topics["qa-1"].title;
  assert.equal([...emoji48].length, 48);
  assert.equal(fixture.limits.maxTitleCodePoints, 48);
});

test("R145 canonical legacy 样本：新键不存在时消费者只读兼容旧 choices awaiting / 旧 qa-answers unread，由真实旧 helper 派生", () => {
  assert.equal(fixture.legacySamples.length, 4);
  for (const sample of fixture.legacySamples) {
    const choicesWaiting = sample.choicesDoc ? summarizePendingChoices(sample.choicesDoc, sample.now, EXPECTED_AGENT).count > 0 : false;
    const qaAnswersUnread = sample.qaAnswersDoc ? summarizeQaAnswers(sample.qaAnswersDoc, EXPECTED_AGENT).unreadCount > 0 : false;
    assert.deepEqual({ choicesWaiting, qaAnswersUnread }, sample.expected, `${sample.id}: legacy 回退预期与真实旧 helper 不一致`);
  }
});
