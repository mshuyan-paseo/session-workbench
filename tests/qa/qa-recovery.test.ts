import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQaHarness, validCardInput, userEntry, assistantEntry, toolEntry, rawEntry, sleep } from "./helpers.ts";
import { CHOICES_METADATA_KEY, summarizePendingChoices } from "../../shared/choices.ts";
import { QA_STAGED_METADATA_KEY, QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, parseQaDocStrict, parseQaStagedDocStrict, parseQaStoredProjection } from "../../shared/qa-contract.ts";

function seedFrom(target: Awaited<ReturnType<typeof createQaHarness>>, source: Awaited<ReturnType<typeof createQaHarness>>, agentId: string) {
  const src = source.paseo.ensure(agentId);
  const dst = target.paseo.ensure(agentId);
  dst.metadata = structuredClone(src.metadata);
  dst.cwd = src.cwd;
  dst.status = src.status;
  dst.activeTurn = src.activeTurn ? { ...src.activeTurn } : null;
  for (const [tid, entries] of source.paseo.timelineEntries) target.paseo.timelineEntries.set(tid, structuredClone(entries));
}

test("SW-S2 崩溃恢复: 插件重建后无 turn.after 钩子、activeTurn 消失、时间线有 completed 调用 → 恢复补提交一次 orange", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-qa-recover-"));
  const now = 2_000_000_000_000;
  const first = await createQaHarness({ archiveRoot, now: () => now });
  let second: Awaited<ReturnType<typeof createQaHarness>> | undefined;
  try {
    first.startTurn("a1", "t-crash");
    const res = await first.requestChoices("a1", validCardInput({ title: "崩溃前已成功的卡" }));
    assert.equal(res.ok, true);
    first.endTurn("a1", "idle");
    first.paseo.setTimeline("a1", [
      userEntry("t-crash", 1, "崩溃前的真实提问"),
      toolEntry("t-crash", 2, validCardInput({ title: "崩溃前已成功的卡" }), { callId: "call-crash", status: "completed", error: null }),
      assistantEntry("t-crash", 3, "崩溃前已经输出的原文"),
    ]);
    // 模拟进程死亡：直接 dispose 旧实例（不再投递任何 hook）
    const metaSnapshot = structuredClone(first.paseo.metadataOf("a1"));
    const timeline = structuredClone(first.paseo.timelineEntries.get("a1"));
    await first.dispose();

    second = await createQaHarness({ archiveRoot, now: () => now });
    second.paseo.ensure("a1").metadata = metaSnapshot;
    second.paseo.setTimeline("a1", timeline!);
    const writesBefore = second.paseo.calls.setMetadata.length;
    await second.qa.recoverAll();
    const meta = second.paseo.metadataOf("a1");
    const projection = parseQaStoredProjection(meta[QA_TOPICS_METADATA_KEY], meta[QA_STATE_METADATA_KEY], "a1", meta["session-workbench-qa-outbox"]);
    const qa = projection?.qa;
    assert.ok(qa, "恢复扫描必须补提交，绝不丢卡");
    assert.equal(qa!.review.pendingCount, 1);
    assert.equal(qa!.review.alertRevision, 1, "只补提交一次");
    assert.deepEqual(qa!.topics["qa-1"]!.cardBindings, [{ cardId: "c-1", callId: "call-crash", turnId: "t-crash", attachedAt: now, roundSeq: 1 }]);
    const choices: any = meta[CHOICES_METADATA_KEY];
    assert.equal(choices.cards["c-1"].cardId, "c-1");
    assert.equal(choices.cards["c-1"].createdAt, now);
    assert.equal(parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")!.drafts.length, 0);
    assert.equal(second.paseo.calls.setMetadata.length, writesBefore + 1, "一次原子 patch");
    // 再次恢复扫描幂等零写
    await second.qa.recoverAll();
    assert.equal(second.paseo.calls.setMetadata.length, writesBefore + 1);
    // 归档原文可读
    const got = await second.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(JSON.stringify(got.rounds).includes("崩溃前已经输出的原文"), true);
  } finally {
    await first.dispose().catch(() => {});
    await second?.dispose().catch(() => {});
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test("SW-S2 恢复扫描不抢跑: agent 仍 activeTurn===draft.turnId 时保持 staged；结束后恢复成功", async () => {
  const h = await createQaHarness();
  try {
    h.startTurn("a1", "t-running");
    await h.requestChoices("a1", validCardInput({ title: "仍在生成中" }));
    h.paseo.setTimeline("a1", [
      userEntry("t-running", 1, "问题"),
      toolEntry("t-running", 2, validCardInput({ title: "仍在生成中" }), { callId: "call-running" }),
      assistantEntry("t-running", 3, "生成中已落盘的原文"),
    ]);
    await h.qa.recoverAll();
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined, "activeTurn 仍在 → 不抢跑");
    assert.equal((h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY] as any).cards["c-1"], undefined);
    assert.equal(parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!.drafts.length, 1);
    // 回合真正结束（activeTurn 消失）后恢复
    h.endTurn("a1");
    await h.qa.recoverAll();
    const qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa);
    assert.equal(qa!.review.pendingCount, 1);
  } finally { await h.dispose(); }
});

test("SW-S2 异常调用清理: 时间线 completed 调用不存在/为 failed/canceled → 丢弃草稿占号不回退，不亮卡不写 QA", async () => {
  for (const variant of ["failed", "canceled", "missing"] as const) {
    const h = await createQaHarness();
    try {
      h.startTurn("a1", `t-${variant}`);
      await h.requestChoices("a1", validCardInput());
      h.endTurn("a1");
      h.paseo.setTimeline("a1", variant === "missing"
        ? [userEntry(`t-${variant}`, 1, "只有用户行"), assistantEntry(`t-${variant}`, 2, "没有工具调用行")]
        : [userEntry(`t-${variant}`, 1, "问题"), toolEntry(`t-${variant}`, 2, validCardInput(), { callId: "call-x", status: variant, error: null }), assistantEntry(`t-${variant}`, 3, "文字回复")]);
      await h.qa.recoverAll();
      const meta = h.paseo.metadataOf("a1");
      assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, `${variant}: 不写 QA`);
      const choices: any = meta[CHOICES_METADATA_KEY];
      assert.equal(choices.cards["c-1"], undefined, `${variant}: 不晋升卡`);
      assert.equal(choices.nextSeq, 2, `${variant}: 占号不回退不复用`);
      assert.equal(summarizePendingChoices(choices, Date.now(), "a1").count, 0);
      assert.equal(parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")!.drafts.length, 0, `${variant}: 孤儿草稿丢弃`);
    } finally { await h.dispose(); }
  }
});

test("SW-S2 已开始新回合: 旧草稿的 activeTurn 已变为新回合 → 允许回读旧回合恢复；绝不把新回合当旧回合", async () => {
  const h = await createQaHarness({ retryDelaysMs: [1000] });
  try {
    h.startTurn("a1", "t-old");
    await h.requestChoices("a1", validCardInput({ title: "旧回合的卡" }));
    h.paseo.ensure("a1").activeTurn = { turnId: "t-new", startedAt: new Date().toISOString() };
    h.paseo.ensure("a1").status = "running";
    h.paseo.setTimeline("a1", [
      userEntry("t-old", 1, "旧问题"),
      toolEntry("t-old", 2, validCardInput({ title: "旧回合的卡" }), { callId: "call-old" }),
      assistantEntry("t-old", 3, "旧回答"),
      userEntry("t-new", 4, "新问题"),
      assistantEntry("t-new", 5, "新回答"),
    ]);
    await h.qa.recoverAll();
    const qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "旧回合已闭合可恢复");
    assert.deepEqual(qa!.topics["qa-1"]!.turnIds, ["t-old"]);
    assert.equal(qa!.topics["qa-1"]!.title, "旧问题");
  } finally { await h.dispose(); }
});

test("SW-S2 turnId=null: 草稿允许 null；存在多个候选回合歧义时不猜，过了孤儿 TTL 清理且脱敏告警", async () => {
  let now = 2_100_000_000_000;
  const logs: string[] = [];
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-qa-null-"));
  const h = await createQaHarness({ archiveRoot, now: () => now, stagingTtlMs: 600_000, log: (l: string) => logs.push(l) });
  try {
    // 无 activeTurn、无 turn.before 记忆 → turnId null
    h.paseo.ensure("a1").status = "idle";
    const res = await h.requestChoices("a1", validCardInput({ title: "无回合指针" }));
    assert.equal(res.ok, true, "turnId 取不到时允许暂存 null");
    const staged = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!;
    assert.equal(staged.drafts[0]!.turnId, null);
    // 两个已闭合回合都有匹配的 completed 调用 → 歧义不猜
    h.paseo.setTimeline("a1", [
      userEntry("t-a", 1, "候选一"), toolEntry("t-a", 2, validCardInput({ title: "无回合指针" }), { callId: "call-a" }), assistantEntry("t-a", 3, "答一"),
      userEntry("t-b", 4, "候选二"), toolEntry("t-b", 5, validCardInput({ title: "无回合指针" }), { callId: "call-b" }), assistantEntry("t-b", 6, "答二"),
    ]);
    await h.qa.recoverAll();
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined, "多候选不猜");
    assert.equal((h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY] as any).cards["c-1"], undefined);
    assert.equal(parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!.drafts.length, 1);
    // 10 分钟孤儿 TTL 后清理
    now += 600_000 + 1;
    await h.qa.recoverAll();
    const meta = h.paseo.metadataOf("a1");
    assert.equal(parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")!.drafts.length, 0, "过期孤儿草稿清理");
    assert.equal((meta[CHOICES_METADATA_KEY] as any).nextSeq, 2, "已占号不回退");
    assert.equal(summarizePendingChoices(meta[CHOICES_METADATA_KEY], now, "a1").count, 0);
    assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined);
    assert.ok(logs.every(l => !l.includes("C:\\") && !l.includes("/Users/")), "告警必须脱敏无路径");
  } finally {
    await h.dispose();
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test("SW-S2 TTL 清理: 时间线始终查不到回合的孤儿草稿，10 分钟内保留等待、到期清理不亮卡", async () => {
  let now = 2_200_000_000_000;
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-qa-ttl-"));
  const h = await createQaHarness({ archiveRoot, now: () => now, stagingTtlMs: 600_000, log: () => {} });
  try {
    h.startTurn("a1", "t-lost");
    await h.requestChoices("a1", validCardInput());
    h.endTurn("a1");
    h.paseo.setTimeline("a1", []);
    await h.qa.recoverAll();
    assert.equal(parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!.drafts.length, 1, "未到 TTL 保留等待回源");
    now += 599_999;
    await h.qa.recoverAll();
    assert.equal(parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!.drafts.length, 1);
    now += 2;
    await h.qa.recoverAll();
    const meta = h.paseo.metadataOf("a1");
    assert.equal(parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")!.drafts.length, 0);
    assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined);
    assert.equal((meta[CHOICES_METADATA_KEY] as any).nextSeq, 2);
  } finally {
    await h.dispose();
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test("SW-S2 归档失败不阻塞提交: 私有归档目录不可写时仍原子提交，原文可回源 timeline 读取", async () => {
  const base = mkdtempSync(join(tmpdir(), "sw-qa-archive-bad-"));
  const { writeFileSync } = await import("node:fs");
  const fileAsRoot = join(base, "not-a-dir");
  writeFileSync(fileAsRoot, "x");
  const h = await createQaHarness({ archiveRoot: fileAsRoot, log: () => {} });
  try {
    h.startTurn("a1", "t-noarchive");
    await h.requestChoices("a1", validCardInput({ title: "无归档也能用" }));
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry("t-noarchive", 1, "用户原文回源"),
      toolEntry("t-noarchive", 2, validCardInput({ title: "无归档也能用" }), { callId: "call-na" }),
      assistantEntry("t-noarchive", 3, "AI 原文回源"),
    ]);
    await h.turnAfter("a1", "t-noarchive");
    assert.ok(parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1"), "归档失败仍提交");
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.source, "timeline");
    assert.ok(JSON.stringify(got.rounds).includes("AI 原文回源"));
  } finally {
    await h.dispose();
    rmSync(base, { recursive: true, force: true });
  }
});
