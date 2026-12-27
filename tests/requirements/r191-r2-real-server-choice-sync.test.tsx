import { act } from "react-test-renderer";
import { createElement as h, Fragment } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

// 真实服务端 SDK（@getpaseo/plugin/server 在 createQaHarness 中保持真实）只运行于本主 Vitest 套件；
// 客户端展示层借用 ui-structure 的标准 React Native / 宿主替身，真实加载生产 ChoiceCard / QaInboxPill。
vi.mock("react-native", async () => await import("../../scripts/ui-structure/rn-mock.tsx"));
vi.mock("@getpaseo/plugin/client/ui", async () => await import("../../scripts/ui-structure/ui-doubles.tsx"));
vi.mock("@getpaseo/plugin/client", async () => await import("../../scripts/ui-structure/client-mock.tsx"));
vi.mock("@getpaseo/plugin", async () => await import("../../scripts/ui-structure/sdk-mock.ts"));

import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { registerChoiceTimeline } from "../../client/choices/timeline";
import { QaInboxPill } from "../../client/qa/qa-inbox";
import { CHOICES_METADATA_KEY, choiceInputKey } from "../../shared/choices";
import {
  QA_STAGED_METADATA_KEY,
  QA_TOPICS_METADATA_KEY,
  parseQaDocStrict,
  parseQaStagedDocStrict,
} from "../../shared/qa-contract";
import {
  assistantEntry,
  createQaHarness,
  sleep,
  toolEntry,
  userEntry,
  validCardInput,
} from "../qa/helpers";

/**
 * R191 r2 必修 F-242-SW-R191-01 集成回归锁（真实服务端处理器 + 真实客户端组件）：
 * 元数据全部由真实 createQaHarness（createChoiceHandlers + createQaV3Handlers + MetadataTransactionManager）
 * 的 request_user_choices / resolve_user_choices / turn.after 产生，再注入真实 registerChoiceTimeline /
 * ChoiceCard / QaInboxPill 渲染。v3 会话只认公开 QA awaiting 正向证据：
 *  - 同回合发卡后撤回（服务端只删草稿）→ 卡片保持不可点击极轻占位、胶囊不亮；
 *  - 被新卡取代：旧卡不可点击，仍 staged 的新卡也不可点击；
 *  - 回合 failed 中断：草稿清理、未提交 → 不可点击极轻占位、胶囊不亮；
 *  - 正常完稿 turn.after 原子提交 → 卡片可点击药丸与胶囊「问答 · 1」同时出现；
 *  - 真实 legacyImmediate choices 存量旧卡（无 v3 文档）→ 仍可点击直达问答专注页。
 */
const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    border: "rgba(26, 26, 30, 0.063)", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { base: 14, sm: 12 },
} as any;
const wide = { compact: false, platform: "web" } as any;
const host = { id: "host-r191-r2", label: "Host R191 r2" } as any;
const NOW = Date.now();
const QA_FOCUS = "session-workbench-qa-focus";

function setAgent(metadata: Record<string, unknown>) {
  harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "running", metadata }] as any;
}
function snapshotMetadata(h: Awaited<ReturnType<typeof createQaHarness>>): Record<string, unknown> {
  return structuredClone(h.paseo.metadataOf("a1"));
}
function captureTimeline() {
  const defs: any[] = [];
  const client: any = {
    openScreen: vi.fn(),
    addTimelineRenderer(def: any) { defs.push(def); return () => {}; },
    addTimelineTransformer() { return () => {}; },
  };
  const cleanup = registerChoiceTimeline(client);
  expect(defs.length).toBe(1);
  return { Component: defs[0].Component, cleanup, openScreen: client.openScreen };
}
function byTestID(r: any, testID: string) {
  return r.root.findAll((n: any) => n.props?.testID === testID);
}
function texts(r: any): string[] {
  return r.root.findAll((n: any) => n.type === "Text").map((n: any) => [].concat(n.props.children ?? []).join("")).filter(Boolean);
}
function pressableByLabel(r: any, label: string) {
  return r.root.findAll((n: any) => n.type === "Pressable" && n.props?.accessibilityLabel === label && typeof n.props?.onPress === "function")[0];
}
function pillOf(r: any) {
  return r.root.findAll((n: any) => n.type === "ComposerPill")[0];
}
function assertNoClickable(r: any, callId: string, label: string) {
  expect(pillOf(r), `${label}: 底部问答胶囊不得出现任何对应待办`).toBeUndefined();
  const cardRoot = byTestID(r, `choice-card-${callId}`)[0];
  expect(cardRoot, `${label}: 主聊天卡仍存在极轻占位容器`).toBeTruthy();
  expect(cardRoot.findAll((n: any) => n.type === "Pressable").length, `${label}: 不得有任何可点击按钮/药丸`).toBe(0);
  expect(pressableByLabel(r, "去问答处理 →"), `${label}: 绝无去问答处理入口`).toBeUndefined();
  expect(pressableByLabel(r, "去重试 →"), `${label}: 绝无去重试入口`).toBeUndefined();
  const joined = texts(r).join("\n");
  expect(joined).not.toContain("去问答处理 →");
  expect(joined).not.toContain("去重试 →");
  expect(joined).toContain("待本轮回复完成后进入问答");
}

function ClientHost({ Component, entries, openScreen }: { Component: any; entries: Array<{ input: any; callId: string }>; openScreen: any }) {
  return h(Fragment, null,
    h(QaInboxPill, { agentId: "a1", workspaceId: "w1", theme, layout: wide, host, openScreen, openPopover: vi.fn() } as any),
    ...entries.map(entry => h(Component, {
      key: entry.callId,
      agentId: "a1",
      item: {
        type: "plugin", kind: "session-workbench-choices", version: 1,
        data: { inputKey: choiceInputKey(entry.input), input: entry.input, callId: entry.callId },
      },
      timestamp: new Date(NOW),
      host, theme, layout: wide,
    } as any)),
  );
}

beforeEach(() => {
  resetHarness();
});
afterEach(() => {
  vi.restoreAllMocks();
});

test("R191 r2 真实服务端+客户端：同回合 request_user_choices 后 resolve_user_choices 撤回，主聊天卡保持不可点击占位且胶囊无待办", async () => {
  const qa = await createQaHarness({ now: () => NOW });
  try {
    const { Component, cleanup, openScreen } = captureTimeline();
    const input = validCardInput({ title: "同回合发卡后被撤回" });
    const callId = "call-r191-r2-withdraw";
    qa.startTurn("a1", "t-r191-r2-withdraw");
    const staged = await qa.requestChoices("a1", input);
    expect(staged.ok, JSON.stringify(staged)).toBe(true);
    expect(staged.state).toBe("staged");
    const cardId = String(staged.cardId);
    expect(cardId).toBe("c-1");

    // 撤回前：真实 staged 状态 → 不可点击占位、胶囊不亮。
    setAgent(snapshotMetadata(qa));
    const r = await renderStructure(h(ClientHost, { Component, entries: [{ input, callId }], openScreen }));
    cleanup();
    assertNoClickable(r, callId, "staged 撤回前");

    // 真实 resolve_user_choices 命中 staged 草稿：只删草稿，不写正式 choices 卡，不写公开 QA。
    const resolved = await qa.resolveChoices("a1", { cardId, reason: "withdrawn" });
    expect(resolved.ok, JSON.stringify(resolved)).toBe(true);
    expect(resolved.state).toBe("resolved");
    expect(resolved.resolved?.reason).toBe("withdrawn");
    const meta = snapshotMetadata(qa);
    expect((meta[CHOICES_METADATA_KEY] as any)?.cards?.[cardId], "撤回不写正式 choices 卡").toBeUndefined();
    expect(meta[QA_TOPICS_METADATA_KEY], "撤回不写公开 QA 文档").toBeUndefined();
    const stagedAfter = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    expect(stagedAfter?.drafts.length, "真实服务端已只删掉 staged 草稿").toBe(0);

    // 旧实现把“草稿不存在”误当可处理：此帧更新后 ChoiceCard 会错误出现可点击药丸；新实现必须保持占位。
    setAgent(meta);
    await act(async () => { r.update(h(ClientHost, { Component, entries: [{ input, callId }], openScreen })); });
    assertNoClickable(r, callId, "同回合撤回后");
    expect(openScreen).not.toHaveBeenCalled();
    await unmountStructure(r);
  } finally {
    await qa.dispose();
  }
});

test("R191 r2 真实服务端+客户端：旧卡被新卡 superseded 取代后，旧卡与新 staged 卡都不可点击且胶囊不亮", async () => {
  const qa = await createQaHarness({ now: () => NOW });
  try {
    const { Component, cleanup, openScreen } = captureTimeline();
    const oldInput = validCardInput({ title: "旧卡：将被新卡取代" });
    const newInput = validCardInput({ title: "新卡：仍在本回合暂存" });
    const oldCall = "call-r191-r2-old";
    const newCall = "call-r191-r2-new";
    qa.startTurn("a1", "t-r191-r2-superseded");
    const oldStaged = await qa.requestChoices("a1", oldInput);
    const newStaged = await qa.requestChoices("a1", newInput);
    expect(oldStaged.ok && newStaged.ok).toBe(true);
    expect([oldStaged.state, newStaged.state]).toEqual(["staged", "staged"]);
    expect([oldStaged.cardId, newStaged.cardId]).toEqual(["c-1", "c-2"]);

    const resolved = await qa.resolveChoices("a1", { cardId: oldStaged.cardId, reason: "superseded" });
    expect(resolved.ok, JSON.stringify(resolved)).toBe(true);
    expect(resolved.state).toBe("resolved");
    expect(resolved.resolved?.reason).toBe("superseded");
    const meta = snapshotMetadata(qa);
    expect((meta[CHOICES_METADATA_KEY] as any)?.cards ?? {}, "两卡都未正式入 choices").toEqual({});
    expect(meta[QA_TOPICS_METADATA_KEY]).toBeUndefined();
    expect(parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")?.drafts.map((d: any) => d.cardId)).toEqual(["c-2"]);

    setAgent(meta);
    const r = await renderStructure(h(ClientHost, {
      Component,
      entries: [{ input: oldInput, callId: oldCall }, { input: newInput, callId: newCall }],
      openScreen,
    }));
    cleanup();
    assertNoClickable(r, oldCall, "被 superseded 的旧卡");
    assertNoClickable(r, newCall, "同回合仍 staged 的新卡");
    expect(r.root.findAll((n: any) => n.type === "Pressable").length, "两张卡均无任何可点击入口").toBe(0);
    expect(openScreen).not.toHaveBeenCalled();
    await unmountStructure(r);
  } finally {
    await qa.dispose();
  }
});

test("R191 r2 真实服务端+客户端：回合 failed 出错中断未提交，草稿被清理后卡片仍只显示不可点击极轻占位且胶囊不亮", async () => {
  const qa = await createQaHarness({ now: () => NOW });
  try {
    const { Component, cleanup, openScreen } = captureTimeline();
    const input = validCardInput({ title: "回合中断：卡片未提交" });
    const callId = "call-r191-r2-interrupted";
    qa.startTurn("a1", "t-r191-r2-interrupted");
    const staged = await qa.requestChoices("a1", input);
    expect(staged.ok && staged.state === "staged").toBe(true);
    qa.endTurn("a1", "error");
    qa.paseo.setTimeline("a1", [
      userEntry("t-r191-r2-interrupted", 1, "请先确认"),
      toolEntry("t-r191-r2-interrupted", 2, input, { callId, status: "failed", error: { message: "provider crashed" } }),
      assistantEntry("t-r191-r2-interrupted", 3, "中途出错前的部分正文"),
    ]);
    await qa.turnAfter("a1", "t-r191-r2-interrupted", { kind: "failed", error: { message: "provider crashed" } });
    await sleep(20);
    const meta = snapshotMetadata(qa);
    expect(parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")?.drafts.length, "failed 回合清理未完成草稿").toBe(0);
    expect((meta[CHOICES_METADATA_KEY] as any)?.cards?.[staged.cardId], "未提交不写正式 choices 卡").toBeUndefined();
    expect(meta[QA_TOPICS_METADATA_KEY], "未提交不写公开 QA").toBeUndefined();

    setAgent(meta);
    const r = await renderStructure(h(ClientHost, { Component, entries: [{ input, callId }], openScreen }));
    cleanup();
    assertNoClickable(r, callId, "回合 failed 中断后");
    expect(openScreen).not.toHaveBeenCalled();
    await unmountStructure(r);
  } finally {
    await qa.dispose();
  }
});

test("R191 r2 真实服务端+客户端：正常完稿 turn.after 原子提交公开 awaiting 后，ChoiceCard 可点击药丸与胶囊「问答 · 1」同时出现", async () => {
  const qa = await createQaHarness({ now: () => NOW });
  try {
    const { Component, cleanup, openScreen } = captureTimeline();
    const input = validCardInput({ title: "正常完稿：卡片与胶囊同时出现" });
    const callId = "call-r191-r2-complete";
    qa.startTurn("a1", "t-r191-r2-complete");
    const staged = await qa.requestChoices("a1", input);
    expect(staged.ok && staged.state === "staged").toBe(true);
    const cardId = String(staged.cardId);
    qa.endTurn("a1");
    qa.paseo.setTimeline("a1", [
      userEntry("t-r191-r2-complete", 1, "请确认发布窗口"),
      toolEntry("t-r191-r2-complete", 2, input, { callId, status: "completed", error: null }),
      assistantEntry("t-r191-r2-complete", 3, "已准备确认卡片，请查看后选择。"),
    ]);
    await qa.turnAfter("a1", "t-r191-r2-complete", { kind: "completed" });
    const meta = snapshotMetadata(qa);
    expect((meta[CHOICES_METADATA_KEY] as any)?.cards?.[cardId]?.cardId).toBe(cardId);
    const publicQa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    expect(publicQa, "真实公开 QA 文档严格合法").toBeTruthy();
    expect(publicQa!.topics["qa-1"]!.awaiting?.cardIds).toContain(cardId);
    expect(parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")?.drafts.length).toBe(0);

    setAgent(meta);
    const r = await renderStructure(h(ClientHost, { Component, entries: [{ input, callId }], openScreen }));
    cleanup();
    const pill = pillOf(r);
    expect(pill, "公开 awaiting 完成后胶囊亮起").toBeTruthy();
    expect(pill.props.label).toBe("问答 · 1");
    const action = pressableByLabel(r, "去问答处理 →");
    expect(action, "同一 metadata 快照下 ChoiceCard 恢复可点击药丸").toBeTruthy();
    expect(texts(r).join("\n")).not.toContain("待本轮回复完成后进入问答");
    const joined = texts(r).join("\n");
    expect(joined).toContain("待确认 · 多选 2 项");
    await act(async () => { await action.props.onPress(); });
    expect(openScreen).toHaveBeenCalledWith({ screenId: QA_FOCUS, params: { agentId: "a1" } });
    await unmountStructure(r);
  } finally {
    await qa.dispose();
  }
});

test("R191 r2 真实服务端+客户端：legacyImmediate 产生的存量旧版 choices 卡（无任何 v3 QA 文档）仍可点击处理且胶囊正常", async () => {
  const qa = await createQaHarness({ now: () => NOW, legacyImmediate: true });
  try {
    const { Component, cleanup, openScreen } = captureTimeline();
    const input = validCardInput({ title: "存量旧版 choices 卡" });
    const callId = "call-r191-r2-legacy";
    qa.startTurn("a1", "t-r191-r2-legacy");
    const created = await qa.requestChoices("a1", input);
    expect(created.ok, JSON.stringify(created)).toBe(true);
    expect(created.state).toBe("awaiting_user");
    const meta = snapshotMetadata(qa);
    expect((meta[CHOICES_METADATA_KEY] as any)?.cards?.["c-1"]?.cardId).toBe("c-1");
    expect(meta[QA_TOPICS_METADATA_KEY], "legacy 会话没有公开 v3 QA 文档").toBeUndefined();
    expect(meta[QA_STAGED_METADATA_KEY], "legacy 会话没有 qa-staged").toBeUndefined();
    expect(meta["session-workbench-qa-state"], "legacy 会话没有私有 v3 state").toBeUndefined();

    setAgent(meta);
    const r = await renderStructure(h(ClientHost, { Component, entries: [{ input, callId }], openScreen }));
    cleanup();
    const pill = pillOf(r);
    expect(pill, "legacy 待确认卡照常点亮胶囊").toBeTruthy();
    expect(pill.props.label).toBe("问答 · 1");
    const action = pressableByLabel(r, "去问答处理 →");
    expect(action, "无 v3 文档的存量旧卡仍渲染可点击入口").toBeTruthy();
    expect(texts(r).join("\n")).toContain("待确认 · 多选 2 项");
    await act(async () => { await action.props.onPress(); });
    expect(openScreen).toHaveBeenCalledWith({ screenId: QA_FOCUS, params: { agentId: "a1" } });
    await unmountStructure(r);
  } finally {
    await qa.dispose();
  }
});
