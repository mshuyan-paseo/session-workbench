import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQaHarness, userEntry, assistantEntry, markToolEntry } from "./helpers.ts";
import { QaArchive } from "../../server/qa/archive.ts";
import * as renderModule from "../../server/qa/render.ts";
import { QA_STATE_METADATA_KEY, QA_TOPICS_METADATA_KEY, parseQaDocStrict, parseQaStoredProjection } from "../../shared/qa-contract.ts";

/**
 * R244：问答图片渲染改为单轮独立预算（MAX_IMAGES_PER_ROUND = 16），
 * renderArchivedRound 默认自带全新预算、成为引用透明的纯函数；
 * renderArchivedTopic 逐轮独立渲染；imageRead 只对目标单轮调用同一个 renderArchivedRound。
 *
 * 真实故障 qa-33：第 1 轮 14 图 + 第 2 轮 2 图正好耗尽旧「整条话题共享 16 图」预算，
 * consumedUpToRoundSeq=2 时 get_topic 只渲染第 3 轮而显示 3 张图，imageRead 却对全量归档重算得到 0 张图，
 * 全部返回 NOT_FOUND（界面显示「图片不存在」）。
 */

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00,
]);
const PNG_BASE64 = PNG.toString("base64");

function fileUrl(path: string): string {
  return "file:///" + path.replace(/\\/g, "/");
}

function imagesMarkdown(label: string, files: readonly string[], from: number, count: number): string {
  const lines: string[] = [`${label} 共 ${count} 张本地图：`];
  for (let i = 0; i < count; i += 1) {
    lines.push(`![${label}-图${from + i + 1}](${fileUrl(files[from + i]!)})`);
  }
  return lines.join("\n\n");
}

function archivedRound(turnId: string, roundSeq: number, producedAt: number, assistantText: string): any {
  return {
    turnId,
    producedAt,
    roundSeq,
    hasRealUser: true,
    user: [{ text: `问题 ${turnId}` }],
    assistant: [{ text: assistantText }],
  };
}

function fakeFiles(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `C:/r244-fixture/round-image-${String(i + 1).padStart(2, "0")}.png`);
}

test("R244-01 单轮独立常量与 renderArchivedRound 默认独立预算：单轮渲染引用透明、超 16 张仅本轮降级安全占位", () => {
  // 旧实现不导出 MAX_IMAGES_PER_ROUND，且 renderArchivedRound 需要调用方传入可变 imageBudget。
  const MAX_IMAGES_PER_ROUND = (renderModule as any).MAX_IMAGES_PER_ROUND;
  assert.equal(MAX_IMAGES_PER_ROUND, 16, "必须导出单轮独立常量 MAX_IMAGES_PER_ROUND=16");
  const renderArchivedRound = renderModule.renderArchivedRound as any;
  const renderArchivedTopic = renderModule.renderArchivedTopic;

  const files = fakeFiles(20);
  const r1 = archivedRound("t-r1", 1, 1001, imagesMarkdown("第1轮", files, 0, 14));
  const r2 = archivedRound("t-r2", 2, 1002, imagesMarkdown("第2轮", files, 14, 2));
  const r3 = archivedRound("t-r3", 3, 1003, imagesMarkdown("第3轮", files, 16, 3));

  // 1) 默认 4 参调用（不传 imageBudget）必须拥有全新独立预算，且带 roundSeq/blocks/sources 完整结果。
  const single = renderArchivedRound("a1", "qa-33", r3, undefined);
  assert.equal(single.rendered.turnId, "t-r3");
  assert.equal(single.rendered.roundSeq, 3);
  assert.equal(single.rendered.blocks.filter((b: any) => b.kind === "image").length, 3, "单轮 3 图不得因其他轮次已用预算而降级");
  assert.equal(single.sources.length, 3);
  assert.deepEqual(single.sources.map((s: any) => s.turnId), ["t-r3", "t-r3", "t-r3"]);
  assert.deepEqual(single.sources.map((s: any) => s.blockIndex), single.rendered.blocks.map((b: any, i: number) => b.kind === "image" ? i : -1).filter((i: number) => i >= 0));
  // R257: render.ts consumes the shared mdast recognizer; source.dest is the decoded-once canonical path.
  assert.deepEqual(single.sources.map((s: any) => s.source.dest), [files[16]!, files[17]!, files[18]!]);
  assert.deepEqual(single.rendered.blocks.filter((b: any) => b.kind === "image").map((b: any) => b.display), ["inline", "inline", "inline"]);
  // O1：对外可变 imageBudget 第 5 参已移除——即使调用方额外传入 { remaining: 0 } 也必须被忽略，单轮仍独立完整渲染。
  const withExtraBudgetArg = renderArchivedRound("a1", "qa-33", r3, undefined, { remaining: 0 });
  assert.deepEqual(withExtraBudgetArg, single, "renderArchivedRound 签名不得再暴露可变 imageBudget：第 5 参必须无效，单轮预算固定内部全新 16");

  // 2) 引用透明：同一轮重复渲染、先后单独渲染其他超 16 图轮次后再渲染，结果逐字节一致（零共享可变预算）。
  const again = renderArchivedRound("a1", "qa-33", r3, undefined);
  assert.deepEqual(again, single, "同一轮重复渲染必须完全一致");
  renderArchivedRound("a1", "qa-33", r1, undefined);
  renderArchivedRound("a1", "qa-33", r2, undefined);
  const over = archivedRound("t-over", 4, 1004, imagesMarkdown("超限轮", files, 0, 18));
  const overRendered = renderArchivedRound("a1", "qa-33", over, undefined);
  const afterOver = renderArchivedRound("a1", "qa-33", r3, undefined);
  assert.deepEqual(afterOver, single, "渲染过 14+2+18=34 张图的其他轮次后，第 3 轮 blocks/imgRef/sources 必须原样不变");

  // 3) 单轮上限仍为 16：超出的本地图与远程/HTML 图一律纯文本安全占位，imgRef 只由轮次自身内容决定。
  assert.equal(overRendered.rendered.blocks.filter((b: any) => b.kind === "image").length, 16, "单轮最多 16 个 image 块");
  assert.equal(overRendered.sources.length, 16, "sources 与 image 块严格 1:1");
  const overText = overRendered.rendered.blocks.filter((b: any) => b.kind === "text").map((b: any) => b.text).join("\n");
  for (const forbidden of ["![", "<img", "round-image-17.png", "round-image-18.png"]) {
    assert.equal(overText.includes(forbidden), false, `超限后的文本占位不得泄漏危险原文 ${forbidden}: ${overText.slice(-400)}`);
  }
  assert.ok(overText.includes("超限轮-图17") && overText.includes("超限轮-图18"), "超限图必须降级为可读纯文本占位");
  const overMixed = archivedRound("t-mixed", 5, 1005, [
    "远端与 HTML 永远只作占位：![远程追踪](https://evil.example/r244.png) <img src=\"https://evil.example/r244.png\" onerror=\"alert(1)\">",
    "本地 17 张后仍有安全占位。",
    ...Array.from({ length: 17 }, (_, i) => `![混合本地${i + 1}](${fileUrl(files[i]!)})`),
  ].join("\n\n"));
  const mixedRendered = renderArchivedRound("a1", "qa-33", overMixed, undefined);
  assert.equal(mixedRendered.rendered.blocks.filter((b: any) => b.kind === "image").length, 16);
  const mixedText = mixedRendered.rendered.blocks.filter((b: any) => b.kind === "text").map((b: any) => b.text).join("\n");
  for (const forbidden of ["![", "<img", "evil.example/r244.png", "onerror="]) {
    assert.equal(mixedText.includes(forbidden), false, `远程/HTML 占位不得泄漏危险原文 ${forbidden}`);
  }
  assert.ok(mixedText.includes("远程追踪"), "远程图安全占位保留 alt");

  // 4) renderArchivedTopic 逐轮独立渲染：14+2+3=19 图全部保留；仅可见轮次切片与全量中的同一轮完全一致。
  const topic: any = {
    version: 1, agentId: "a1", topicId: "qa-33", allTurnIds: ["t-r1", "t-r2", "t-r3"], updatedAt: 2000,
    rounds: [r1, r2, r3],
  };
  const full = renderArchivedTopic(topic, undefined);
  assert.deepEqual(full.rounds.map((r: any) => r.turnId), ["t-r1", "t-r2", "t-r3"]);
  assert.deepEqual(full.rounds.map((r: any) => r.blocks.filter((b: any) => b.kind === "image").length), [14, 2, 3], "每轮各自最多 16 图，不得跨轮共享耗竭");
  assert.equal(full.imageSources.length, 19, "14+2+3 共 19 个 imageSources 全部保留");
  assert.deepEqual(full.imageSources.map((s: any) => s.turnId).filter((v: string, i: number, arr: string[]) => arr.indexOf(v) === i), ["t-r1", "t-r2", "t-r3"]);
  assert.deepEqual(full.rounds[2], single.rendered, "整话题渲染中的第 3 轮必须与单轮独立渲染逐字段相等");
  assert.deepEqual(full.imageSources.filter((s: any) => s.turnId === "t-r3"), single.sources);
  for (let i = 0; i < 3; i += 1) {
    const alone = renderArchivedRound("a1", "qa-33", topic.rounds[i], undefined);
    assert.deepEqual(full.rounds[i], alone.rendered, `第 ${i + 1} 轮在整话题渲染中必须与单独渲染一致`);
  }
  const slice = renderArchivedTopic({ ...topic, allTurnIds: ["t-r3"], rounds: [r3] }, undefined);
  assert.deepEqual(slice.rounds, [single.rendered], "已读水位过滤掉前两轮后，第 3 轮 blocks/imgRef/blockIndex 不得变化");
  assert.deepEqual(slice.imageSources, single.sources);

  // 5) 每轮各自封顶：17 图轮封顶 16，紧随其后的 2 图轮仍完整保留 2 张。
  const rFour = archivedRound("t-17", 1, 3001, imagesMarkdown("十七图轮", files, 0, 17));
  const rFive = archivedRound("t-2", 2, 3002, imagesMarkdown("两图轮", files, 17, 2));
  const perRoundCap = renderArchivedTopic({ version: 1, agentId: "a1", topicId: "qa-33", allTurnIds: ["t-17", "t-2"], rounds: [rFour, rFive], updatedAt: 3003 } as any, undefined);
  assert.deepEqual(perRoundCap.rounds.map((r: any) => r.blocks.filter((b: any) => b.kind === "image").length), [16, 2]);
  assert.equal(perRoundCap.imageSources.length, 18);
});

async function seedQa33(): Promise<{ h: Awaited<ReturnType<typeof createQaHarness>>; base: string; files: string[]; turnIds: string[] }> {
  const base = mkdtempSync(join(tmpdir(), "sw-r244-qa33-"));
  const cwd = join(base, "cwd");
  mkdirSync(cwd, { recursive: true });
  const files = Array.from({ length: 19 }, (_, i) => {
    const path = join(cwd, `round-${String(i + 1).padStart(2, "0")}.png`);
    writeFileSync(path, PNG);
    return path;
  });
  let now = 2_810_000_000_000;
  const h = await createQaHarness({ now: () => now });
  h.paseo.ensure("a1").cwd = cwd;
  // R235 运行态前提：长任务运行中（回答可能被后续输出刷走）才允许 mark_qa_topic 入栏。
  h.paseo.ensure("a1").waitingOn = 1;
  const turnIds = ["t-r244-r1", "t-r244-r2", "t-r244-r3"];
  const markInputs: Array<Record<string, unknown>> = [{ title: "qa-33 多轮图片主题" }, { topicId: "qa-1" }, { topicId: "qa-1" }];
  const texts = [
    imagesMarkdown("第1轮", files, 0, 14),
    imagesMarkdown("第2轮", files, 14, 2),
    imagesMarkdown("第3轮", files, 16, 3),
  ];
  let timeline: any[] = [];
  for (let i = 0; i < 3; i += 1) {
    now += 1000;
    const turnId = turnIds[i]!;
    h.startTurn("a1", turnId);
    const marked = await h.requestMark("a1", markInputs[i]);
    assert.equal(marked.ok, true, `第 ${i + 1} 轮 mark_qa_topic 暂存失败: ${JSON.stringify(marked)}`);
    h.endTurn("a1");
    const baseSeq = timeline.reduce((max, entry) => Math.max(max, entry.seqEnd ?? entry.seqStart), 0) + 1;
    timeline = [
      ...timeline,
      userEntry(turnId, baseSeq, `第 ${i + 1} 轮提问`),
      markToolEntry(turnId, baseSeq + 1, markInputs[i]!, { callId: `call-mark-${turnId}` }),
      assistantEntry(turnId, baseSeq + 2, texts[i]!),
    ];
    h.paseo.setTimeline("a1", timeline);
    await h.turnAfter("a1", turnId);
  }
  return { h, base, files, turnIds };
}

function imageBlockIndexes(round: any): number[] {
  return round.blocks.map((block: any, index: number) => block.kind === "image" ? index : -1).filter((index: number) => index >= 0);
}

async function assertImageReadable(h: Awaited<ReturnType<typeof createQaHarness>>, turnId: string, index: number, label: string) {
  const image = await h.callImage({ agentId: "a1", topicId: "qa-1", turnId, block: index, occurrence: 0, variant: "thumb" });
  assert.equal(image.ok, true, `${label}: 第 3 轮 block=${index} 必须可读，实际 ${JSON.stringify(image)}`);
  assert.equal(image.mime, "image/png");
  assert.equal(image.base64, PNG_BASE64, `${label}: 必须返回原 PNG 字节`);
}

async function disposeQa33(ctx: { h: Awaited<ReturnType<typeof createQaHarness>>; base: string }) {
  await ctx.h.dispose();
  rmSync(ctx.base, { recursive: true, force: true });
}

/** R184 起轮次水位持久化在私有 state 文档（session-workbench-qa-state），不在冻结公开 qa 文档。 */
function testSetRoundWatermark(h: Awaited<ReturnType<typeof createQaHarness>>, value: number): void {
  const meta = h.paseo.metadataOf("a1");
  const state = structuredClone(meta[QA_STATE_METADATA_KEY] as any);
  assert.ok(state?.topics?.["qa-1"], "前提：私有 state 文档必须已存在 qa-1 主题状态");
  state.topics["qa-1"].consumedUpToRoundSeq = value;
  meta[QA_STATE_METADATA_KEY] = state;
}

function hydratedTopic(h: Awaited<ReturnType<typeof createQaHarness>>): any {
  const meta = h.paseo.metadataOf("a1");
  const projection = parseQaStoredProjection(meta[QA_TOPICS_METADATA_KEY], meta[QA_STATE_METADATA_KEY], "a1", meta["session-workbench-qa-outbox"]);
  assert.ok(projection, "存储投影必须可严格解析");
  return projection!.qa.topics["qa-1"];
}

test("R244-02 qa-33 实机复现：第1轮14图+第2轮2图+第3轮3图累计19图，consumedUpToRoundSeq=2 时 get_topic 展示第3轮3图且 imageRead 全部可读（不再「图片不存在」）", async () => {
  const ctx = await seedQa33();
  const { h, turnIds } = ctx;
  try {
    const qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "QA 文档必须严格合法");
    assert.deepEqual(Object.keys(qa!.topics), ["qa-1"]);
    assert.equal(qa!.topics["qa-1"]!.turnCount, 3);
    assert.deepEqual(qa!.topics["qa-1"]!.turnIds, turnIds);
    const archived = await new QaArchive(h.archiveRoot).loadTopic("a1", "qa-1");
    assert.equal(archived?.rounds.length, 3, "三轮归档原文必须完整保留");

    // 复现实机 qa-33 水位：前两轮（14+2=16 图）已消费，仅第 3 轮可见。
    testSetRoundWatermark(h, 2);
    assert.equal(hydratedTopic(h).consumedUpToRoundSeq, 2, "前提：工作投影水位=2");

    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.deepEqual(got.rounds.map((r: any) => r.turnId), ["t-r244-r3"], "水位 2 时仅第 3 轮可见");
    const round3 = got.rounds[0]!;
    const imageIndexes = imageBlockIndexes(round3);
    assert.equal(imageIndexes.length, 3, "第 3 轮必须渲染 3 个 <QaImage>/image 块（旧实现 get_topic 为 3 张，imageRead 归零）");
    const blocks = round3.blocks.filter((b: any) => b.kind === "image");
    assert.deepEqual(blocks.map((b: any) => b.fileName ?? null), [null, null, null]);
    for (const index of imageIndexes) {
      await assertImageReadable(h, "t-r244-r3", index, `水位2(get_topic block=${index})`);
    }
  } finally {
    await disposeQa33(ctx);
  }
});

test("R244-03 水位推进竞态与分页切片不变性：第3轮在已读水位 0/2/3 下 get_topic 渲染与 imageRead 完全一致可读，越界伪造仍 NOT_FOUND", async () => {
  const ctx = await seedQa33();
  const { h, turnIds } = ctx;
  try {
    const qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;

    // 水位 0：整条话题可见，逐轮独立预算 14/2/3 共 19 张。
    const fresh = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
    assert.deepEqual(fresh.rounds.map((r: any) => r.turnId), turnIds);
    assert.deepEqual(fresh.rounds.map((r: any) => imageBlockIndexes(r).length), [14, 2, 3], "整话题渲染必须逐轮独立预算，第 3 轮保留 3 图");
    const freshRound3 = fresh.rounds[2];
    const freshIndexes = imageBlockIndexes(freshRound3);
    assert.equal(freshIndexes.length, 3);
    const freshImgRefs = freshRound3.blocks.filter((b: any) => b.kind === "image").map((b: any) => b.imgRef);

    // 水位推进到 2（模拟用户边看图边标已读推进水位）。
    testSetRoundWatermark(h, 2);
    assert.equal(hydratedTopic(h).consumedUpToRoundSeq, 2, "前提：工作投影水位=2");
    const partial = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(partial.ok, true);
    assert.deepEqual(partial.rounds.map((r: any) => r.turnId), ["t-r244-r3"]);
    assert.deepEqual(partial.rounds[0], freshRound3, "水位从 0 推进到 2 后，同一第 3 轮的 blocks/blockIndex/imgRef 必须逐字段不变");
    assert.deepEqual(partial.rounds[0].blocks.filter((b: any) => b.kind === "image").map((b: any) => b.imgRef), freshImgRefs, "imgRef 引用透明，不随水位/切片变化");

    // 水位 2 下读第 3 轮三张图（实机故障点）。
    for (const index of freshIndexes) {
      await assertImageReadable(h, "t-r244-r3", index, `水位2(渲染一致 block=${index})`);
    }

    // 真实 mark_read 推进水位到 3：第 3 轮从列表消失，但已展示图片仍可读（读图不依赖渲染时水位）。
    const expectedRevision = hydratedTopic(h).revision;
    const markedRead = await h.callControl({
      agentId: "a1", action: "mark_read", topicId: "qa-1", expectedRevision,
    });
    assert.equal(markedRead.ok, true, JSON.stringify(markedRead));
    assert.equal(hydratedTopic(h).consumedUpToRoundSeq, 3, "mark_read 必须把水位推进到第 3 轮");
    const empty = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(empty.ok, true);
    assert.deepEqual(empty.rounds, []);
    for (const index of freshIndexes) {
      await assertImageReadable(h, "t-r244-r3", index, `水位3(已读后仍可读 block=${index})`);
    }

    // 安全边界保持：不存在轮次、越界 block、指向文本块的伪位置一律 NOT_FOUND。
    const textIndex = freshRound3.blocks.findIndex((b: any) => b.kind === "text");
    assert.ok(textIndex >= 0, "第 3 轮应存在文本块");
    const probes: Array<[string, Record<string, unknown>]> = [
      ["不存在轮次", { turnId: "t-r244-missing", block: 0 }],
      ["越界 block", { turnId: "t-r244-r3", block: 999 }],
      ["文本块位置", { turnId: "t-r244-r3", block: textIndex }],
    ];
    for (const [label, probe] of probes) {
      const denied = await h.callImage({ agentId: "a1", topicId: "qa-1", turnId: probe.turnId, block: probe.block, occurrence: 0, variant: "thumb" });
      assert.deepEqual(denied, { ok: false, code: "NOT_FOUND" }, `${label} 必须 NOT_FOUND`);
    }
  } finally {
    await disposeQa33(ctx);
  }
});
