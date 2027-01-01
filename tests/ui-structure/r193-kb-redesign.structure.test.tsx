import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { Keyboard, Platform } from "react-native";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { QaCuratedFocusScreen } from "../../client/qa/qa-curated-focus";
import { QaFocusScreen } from "../../client/qa/qa-focus";
import { DiagnosticsSettingsScreen } from "../../client/settings/diagnostics-settings";
import { QA_CONTROL_RPC_NAME, deriveReview, type QaDoc, type QaTopic } from "../../shared/qa-contract";
import { CHOICES_METADATA_KEY, CHOICES_RPC_NAME, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices";
import { clearChoiceDraftsForAgent, choiceDraftKey, defaultChoiceDraft, setChoiceDraft } from "../../client/choices/draft-store";
import { sessionWorkbenchSettings } from "../../shared/settings";
import { SW_CLIENT_BUILD } from "../../shared/build-info";

/**
 * R193 止损重设计（REQ-95/REQ-96，方案A经用户拍板为完整实现）结构回归：
 *  - 方案A仅原生 iOS/Android：底栏只作入口，点按打开 SDK Modal 底部抽屉编辑同一草稿；
 *    发送仍走唯一 submit_batch/follow_up 结构化通道；成功关抽屉并自动回主；抽屉关闭再开草稿不丢。
 *  - 桌面/移动 Web：保持 v0.8.13 内联输入，行为逐字不变（无抽屉）。
 *  - 诊断信标：仅设置 keyboardBeacon=true 时上报结构化证据；默认关闭零上报；卸载静默。
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    border: "rgba(26, 26, 30, 0.063)", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { base: 14, sm: 12, lg: 16 },
} as any;
const iosLayout = { compact: true, platform: "ios" } as any;
const webLayout = { compact: true, platform: "web" } as any;
const host = { id: "host-r193", label: "Host R193" } as any;
const NOW = Date.now();

beforeEach(() => {
  resetHarness();
  clearChoiceDraftsForAgent("host-r193", "a1");
  Platform.OS = "web";
});

function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title: `事项 ${seq}`, createdAt: NOW - 5000 + seq, updatedAt: NOW - 1000 + seq,
    settledAt: null, revision: 1, unreadAssistant: true, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`],
    lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over,
  };
}
function qaDoc(topics: QaTopic[]): QaDoc {
  const T = NOW + 10;
  const doc: QaDoc = {
    version: 1, agentId: "a1", revision: 3, nextSeq: Math.max(0, ...topics.map(t => t.seq)), archivedAt: null,
    updatedAt: T, review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: Object.fromEntries(topics.map(t => [t.topicId, t])),
  };
  doc.review = deriveReview(doc, T, 1);
  return doc;
}
function card(id: string, over: Partial<StoredChoiceCard> = {}): StoredChoiceCard {
  return {
    cardId: id, inputKey: `k-${id}`, title: `卡片 ${id}`, hint: "请确认", mode: "multi", allowNote: true,
    groups: [], items: [{ id: "x", label: "选项 X" }, { id: "y", label: "选项 Y" }],
    actions: [{ id: "confirm", label: "确认发送", kind: "primary", submitsSelections: true }],
    createdAt: NOW, expiresAt: NOW + 600_000, submission: null, resolved: null, ...over,
  } as StoredChoiceCard;
}
function choicesDoc(cards: StoredChoiceCard[]): ChoicesDoc {
  return { version: 1, agentId: "a1", nextSeq: cards.length + 1, archivedAt: null, updatedAt: NOW, cards: Object.fromEntries(cards.map(c => [c.cardId, c])) };
}
function setAgent(metadata: Record<string, unknown>) {
  harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata }] as any;
}
const flush = async (rounds = 16) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); };
const byTestID = (root: any, testID: string) => root.findAll((n: any) => n.props?.testID === testID);
const hostNode = (renderer: ReactTestRenderer, testID: string) =>
  renderer.root.findAll((n: any) => n.props?.testID === testID && typeof n.type === "string")[0];

function settingsState(values: { keyboardBeacon?: boolean; archifyProactiveMode?: "proactive" | "on-demand" | "off" }, saveSpy?: (values: any, revision: string) => Promise<boolean>) {
  return {
    status: "ready",
    // R265：宿主设置新增 archifyProactiveMode（默认 proactive）；此旧回归只驱动信标开关，完整保留两字段形状。
    values: { keyboardBeacon: false, archifyProactiveMode: "proactive", ...values },
    revision: "1",
    saving: false,
    saveError: null,
    save: saveSpy ?? (async () => true),
    reset: async () => true,
    reload: async () => {},
  } as any;
}

function setupRpc(topics: QaTopic[], submitCalls: any[], followCalls: any[] = []) {
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return {
        ok: true, topicMeta: topics.find(t => t.topicId === input.topicId),
        rounds: [{ turnId: `t-${input.topicId}`, blocks: [{ kind: "text", role: "assistant", text: `原文 ${input.topicId}` }] }],
        nextCursor: null, source: "archive", contextComplete: true,
      };
    }
    if (input.action === "submit_batch") {
      submitCalls.push(structuredClone(input));
      return { ok: true, delivery: "sent", resolvedSupersededCardIds: [] };
    }
    if (input.action === "follow_up") {
      followCalls.push(structuredClone(input));
      return { ok: true, topicRevision: 2, nextTopicId: null };
    }
    return { ok: true };
  };
}

async function mountCurated(options: { settings?: any; platform?: "ios" | "web" } = {}) {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Platform.OS = options.platform ?? "web";
  if (options.settings) harness.settingsOverride = options.settings;
  let renderer!: ReactTestRenderer;
  const navigation = { openAgent: vi.fn(), openWorkspace: () => {} };
  await act(async () => {
    renderer = create(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: Platform.OS === "ios" ? iosLayout : webLayout, host,
      navigation, openScreen: () => {},
    } as any), {
      createNodeMock: (element: any) => {
        if (element?.props?.testID === "qa-focus-scroll") return { scrollTo: () => {}, scrollToEnd: () => {} };
        return {};
      },
    });
  });
  await act(async () => { await flush(); });
  return { renderer, navigation };
}

async function unmount(renderer: ReactTestRenderer) {
  await act(async () => { renderer.unmount(); });
}

test("R193-STRUCT-BEACON-1 信标默认关闭零上报；开启后上报构建标识/平台/键盘事件/根布局，客户端限频，卸载后静默", async () => {
  const reports: any[] = [];
  harness.rpcImpls["mobile.keyboard.beacon"] = async (input: any) => { reports.push(structuredClone(input)); return { ok: true }; };
  const t = topic(1);
  setAgent({ "session-workbench-qa": qaDoc([t]) });
  setupRpc([t], []);
  const off = await mountCurated({ platform: "ios" });
  await act(async () => { (Keyboard as any).emit("keyboardWillShow", { endCoordinates: { height: 336, screenY: 464 } }); await flush(); });
  expect(reports, "默认关闭时信标绝不发任何 RPC").toHaveLength(0);
  await unmount(off.renderer);
  const on = await mountCurated({ platform: "ios", settings: settingsState({ keyboardBeacon: true }) });
  await act(async () => { await flush(); });
  const open = reports.find(r => r.kind === "open");
  expect(open, "开启后专注页挂载即上报 open").toBeTruthy();
  expect(open.build).toBe(SW_CLIENT_BUILD);
  expect(open.platform).toBe("ios");
  const before = reports.length;
  await act(async () => {
    for (let i = 0; i < 30; i += 1) (Keyboard as any).emit("keyboardWillShow", { endCoordinates: { height: 336, screenY: 464 } });
    await flush();
  });
  const willShow = reports.slice(before).filter(r => r.kind === "keyboard" && r.name === "keyboardWillShow");
  expect(willShow.length, "同名事件高频到达必须客户端限频").toBeGreaterThan(0);
  expect(willShow.length).toBeLessThanOrEqual(2);
  expect(willShow[0]).toMatchObject({ height: 336, screenY: 464, platform: "ios", build: SW_CLIENT_BUILD });
  const root = hostNode(on.renderer, "qa-focus-screen");
  await act(async () => { root.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 810 } } }); await flush(); });
  expect(reports.some(r => r.kind === "layout" && r.name === "qa-focus-screen" && r.height === 810)).toBe(true);
  const countAtUnmount = reports.length;
  await unmount(on.renderer);
  await act(async () => { (Keyboard as any).emit("keyboardDidShow", { endCoordinates: { height: 336, screenY: 464 } }); await flush(); });
  expect(reports.length, "卸载后信标订阅必须释放，不再上报").toBe(countAtUnmount);
});

test("R193-STRUCT-SHEET-1 原生方案A：底栏只作入口，点按打开 SDK Modal 抽屉编辑同一草稿，发送仍走唯一 submit_batch，成功后抽屉关闭并自动回主", async () => {
  const t = topic(1);
  setAgent({ "session-workbench-qa": qaDoc([t]) });
  const submitCalls: any[] = [];
  setupRpc([t], submitCalls);
  const { renderer, navigation } = await mountCurated({ platform: "ios" });
  const entry = hostNode(renderer, "qa-followup-input");
  expect(entry, "底栏入口节点保留原 testID").toBeTruthy();
  expect(typeof entry.props.onPress, "原生底栏输入区必须是入口 Pressable").toBe("function");
  expect(entry.props.onChangeText, "原生底栏不再直接键入").toBeUndefined();
  expect(byTestID(renderer.root, "qa-followup-sheet-input"), "初始抽屉关闭").toHaveLength(0);
  await act(async () => { entry.props.onPress(); await flush(); });
  const sheetInput = hostNode(renderer, "qa-followup-sheet-input");
  expect(sheetInput, "点按入口后 SDK Modal 抽屉内出现 TextInput").toBeTruthy();
  expect(renderer.root.findAll((n: any) => n.type === "Modal").length, "抽屉必须是 SDK Modal").toBeGreaterThan(0);
  await act(async () => { sheetInput.props.onChangeText("抽屉里的追问"); await flush(); });
  const done = hostNode(renderer, "qa-followup-sheet-done");
  expect(done.props.accessibilityLabel, "抽屉按钮文案为完成").toBe("完成");
  expect(done.props.disabled, "完成永不因空内容禁用").not.toBe(true);
  await act(async () => { await done.props.onPress(); await flush(32); });
  expect(submitCalls, "完成绝不触发发送").toHaveLength(0);
  expect(byTestID(renderer.root, "qa-followup-sheet-input"), "完成后抽屉关闭").toHaveLength(0);
  expect(navigation.openAgent, "完成不自动回主").not.toHaveBeenCalled();
  expect(String(hostNode(renderer, "qa-followup-input").props.children?.props?.children), "底栏预览显示刚输入文字").toContain("抽屉里的追问");
  await act(async () => { await hostNode(renderer, "qa-followup-send").props.onPress(); await flush(32); });
  expect(submitCalls).toHaveLength(1);
  expect(submitCalls[0]).toMatchObject({ agentId: "a1", action: "submit_batch", text: "抽屉里的追问" });
  expect(navigation.openAgent, "底栏发送后自动回主语义保持不变").toHaveBeenCalled();
  await unmount(renderer);
});

test("R193-STRUCT-SHEET-2 桌面/移动 Web 保持 v0.8.13 内联输入（方案A仅原生），无抽屉", async () => {
  const t = topic(1);
  setAgent({ "session-workbench-qa": qaDoc([t]) });
  const submitCalls: any[] = [];
  setupRpc([t], submitCalls);
  const { renderer } = await mountCurated({ platform: "web" });
  const input = hostNode(renderer, "qa-followup-input");
  expect(typeof input.props.onChangeText, "Web 仍可直接键入").toBe("function");
  await act(async () => { input.props.onChangeText("底栏直接输入"); await flush(); });
  const send = hostNode(renderer, "qa-followup-send");
  await act(async () => { await send.props.onPress(); await flush(32); });
  expect(submitCalls).toHaveLength(1);
  expect(submitCalls[0].text).toBe("底栏直接输入");
  expect(byTestID(renderer.root, "qa-followup-sheet-input"), "Web 无抽屉").toHaveLength(0);
  await unmount(renderer);
});

test("R193-STRUCT-SHEET-3 原生卡片文字回答入口打开抽屉编辑同一草稿，结构化提交 cardId/actionId/selectedIds/note 语义不变", async () => {
  const textCard = card("c-1", { mode: "text", items: [], allowNote: false, actions: [{ id: "send", label: "发送回答", kind: "primary", submitsSelections: false }] });
  const t = topic(1, { awaiting: { cardIds: ["c-1"], expiresAt: NOW + 600_000 } });
  setAgent({ "session-workbench-qa": qaDoc([t]), [CHOICES_METADATA_KEY]: choicesDoc([textCard]) });
  const submitCalls: any[] = [];
  setupRpc([t], submitCalls);
  const { renderer } = await mountCurated({ platform: "ios" });
  const entries = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "回答内容" && typeof n.props?.onPress === "function");
  expect(entries.length, "原生文字回答输入成为抽屉入口").toBeGreaterThan(0);
  expect(entries[0].props.onChangeText).toBeUndefined();
  await act(async () => { entries[0].props.onPress(); await flush(); });
  const sheetInput = hostNode(renderer, "choice-text-sheet-input");
  expect(sheetInput, "卡片回答抽屉内 TextInput").toBeTruthy();
  await act(async () => { sheetInput.props.onChangeText("结构化回答正文"); await flush(); });
  const done = hostNode(renderer, "choice-sheet-done");
  await act(async () => { done.props.onPress(); await flush(); });
  await act(async () => { await hostNode(renderer, "qa-followup-send").props.onPress(); await flush(32); });
  expect(submitCalls).toHaveLength(1);
  expect(submitCalls[0].cards).toHaveLength(1);
  expect(submitCalls[0].cards[0]).toMatchObject({ cardId: "c-1", actionId: "send", selectedIds: [], note: "结构化回答正文" });
  await unmount(renderer);
});

test("R193-STRUCT-SHEET-5 原生 legacy 卡片专注页底栏成入口、抽屉编辑草稿；v0.8.13 语义保留（legacy-choice 路由追问本就不发 RPC，卡片提交仍走 choices 结构化通道）", async () => {
  const legacy = card("c-9", { mode: "single", allowNote: false, items: [{ id: "fast", label: "快速发布", defaultChecked: true }, { id: "safe", label: "稳妥发布" }], actions: [{ id: "ok", label: "确认", kind: "primary", submitsSelections: true }] });
  setAgent({ [CHOICES_METADATA_KEY]: choicesDoc([legacy]) });
  const submitCalls: any[] = [];
  const followCalls: any[] = [];
  const choiceCalls: any[] = [];
  setupRpc([], submitCalls, followCalls);
  harness.rpcImpls[CHOICES_RPC_NAME] = async (input: any) => { choiceCalls.push(structuredClone(input)); return { card: { ...legacy, state: "submitted" } }; };
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Platform.OS = "ios";
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(h(QaFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: iosLayout, host,
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: () => {},
    } as any), { createNodeMock: (el: any) => (el?.props?.testID === "qa-focus-scroll" ? { scrollTo: () => {}, scrollToEnd: () => {} } : {}) });
  });
  await act(async () => { await flush(); });
  const entry = hostNode(renderer, "qa-followup-input");
  expect(typeof entry.props.onPress, "原生 legacy 底栏同样成为入口").toBe("function");
  expect(entry.props.onChangeText).toBeUndefined();
  await act(async () => { entry.props.onPress(); await flush(); });
  const sheetInput = hostNode(renderer, "qa-followup-sheet-input");
  expect(sheetInput).toBeTruthy();
  await act(async () => { sheetInput.props.onChangeText("legacy 抽屉追问"); await flush(); });
  const sheetDone = hostNode(renderer, "qa-followup-sheet-done");
  expect(sheetDone.props.accessibilityLabel).toBe("完成");
  await act(async () => { await sheetDone.props.onPress(); await flush(32); });
  expect(followCalls, "legacy-choice 路由追问语义与 v0.8.13 一致（topic=null 不发 follow_up）").toHaveLength(0);
  expect(submitCalls, "不得误走 v3 submit_batch").toHaveLength(0);
  const primary = byTestID(renderer.root, "qa-focus-primary").find((n: any) => typeof n.props.onPress === "function")!;
  expect(primary).toBeTruthy();
  await act(async () => { await primary.props.onPress(); await flush(32); });
  expect(choiceCalls).toHaveLength(1);
  expect(choiceCalls[0]).toMatchObject({ agentId: "a1", action: "submit", cardId: "c-9", actionId: "ok", selectedIds: ["fast"] });
  await unmount(renderer);
});

test("R193-STRUCT-SETTINGS-1 诊断设置页用宿主 SettingsSwitch（MF-02）：label/value/onValueChange(boolean) 契约 + 默认关闭 + save 持久化", async () => {
  // R265 契约更新依据：同一宿主设置 schema additive 新增 archifyProactiveMode 默认 "proactive"（version 1 不变）；
  // SettingsSelect 由既有 ui-structure 替身（scripts/ui-structure/ui-doubles.tsx）完整提供，本测试仍锁定唯一 SettingsSwitch 与信标默认关闭语义。
  expect(sessionWorkbenchSettings.schema.parse({})).toEqual({ keyboardBeacon: false, archifyProactiveMode: "proactive" });
  const saved: any[] = [];
  harness.settingsOverride = settingsState({}, async (values: any, revision: string) => { saved.push({ values, revision }); return true; });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(h(DiagnosticsSettingsScreen, { theme, layout: iosLayout, host } as any));
  });
  await act(async () => { await flush(); });
  const switches = renderer.root.findAll((n: any) => n.type === "SettingsSwitch");
  expect(switches.length, "仅信标一个设置开关（方案A无开关）").toBe(1);
  expect(String(switches[0].props.label)).toContain("键盘诊断信标");
  expect(switches[0].props.value).toBe(false);
  expect(typeof switches[0].props.onValueChange).toBe("function");
  expect(renderer.root.findAll((n: any) => n.type === "Toggle").length, "不得误用作曲家 Toggle").toBe(0);
  expect(renderer.root.findAll((n: any) => n.props?.["data-spike"] === "SettingsSection").length, "SettingsSection 包裹").toBeGreaterThan(0);
  await act(async () => { await switches[0].props.onValueChange(true); await flush(); });
  expect(saved).toHaveLength(1);
  expect(saved[0].values).toMatchObject({ keyboardBeacon: true });
  expect(saved[0].revision).toBe("1");
  await unmount(renderer);
});

test("R193-STRUCT-INFLIGHT-MAIN 底栏在途发送期间重开抽屉必须停留可编辑、成功真实停留本页（v0.8.16 抽屉仅完成不发送）", async () => {
  // 真实停留场景（返工#2 R2-S-01）：t1 带已填待办卡 c-1 + t2 纯未读；发送消费 t1 后 t2 未读仍在 →
  // 真实宿主 shouldAutoLeave=false 停留本页（不依赖 openAgent 空桩不卸载）。
  const c1 = card("c-1", { mode: "multi", allowNote: true, items: [{ id: "x", label: "选项 X", defaultChecked: true }, { id: "y", label: "选项 Y" }] });
  const t1 = topic(1, { awaiting: { cardIds: ["c-1"], expiresAt: NOW + 600_000 } });
  const t2 = topic(2, { unreadAssistant: true });
  setAgent({ "session-workbench-qa": qaDoc([t1, t2]), [CHOICES_METADATA_KEY]: choicesDoc([c1]) });
  setChoiceDraft(choiceDraftKey("host-r193", "a1", "c-1"), { ...defaultChoiceDraft("multi", c1.items), touched: true, selectedIds: ["x"] });
  let resolveSend!: (v: any) => void;
  const deferred = new Promise<any>(res => { resolveSend = res; });
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") return { ok: true, topicMeta: [t1, t2].find(t => t.topicId === input.topicId), rounds: [{ turnId: `t-${input.topicId}`, blocks: [{ kind: "text", role: "assistant", text: "原文" }] }], nextCursor: null, source: "archive", contextComplete: true };
    if (input.action === "submit_batch") return deferred;
    return { ok: true };
  };
  const { renderer, navigation } = await mountCurated({ platform: "ios" });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText("在途追问"); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-done").props.onPress(); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-send").props.onPress(); await flush(); });
  expect(byTestID(renderer.root, "qa-followup-sheet-input"), "完成后抽屉关闭、底栏在途发送").toHaveLength(0);
  // 请求落定成功；t2 未读仍在 → 真实停留，不回主。
  await act(async () => { resolveSend({ ok: true, delivery: "sent", resolvedSupersededCardIds: [] }); await flush(32); });
  expect(navigation.openAgent, "仍有未读待办 → 真实停留本页，不自动回主").not.toHaveBeenCalled();
  // 再次点入口：必须保持打开可编辑，绝不被过期标记立即弹掉。
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  const reopened = hostNode(renderer, "qa-followup-sheet-input");
  expect(reopened, "MF-01：再开抽屉必须停留可编辑").toBeTruthy();
  expect(typeof reopened.props.onChangeText).toBe("function");
  await unmount(renderer);
});

test("R193-STRUCT-S05（R210 校正）原生独立抽屉打开/关闭不调用背景页 onInputFocus/onInputBlur；宿主负责抽屉键盘避让", async () => {
  const c1 = card("c-1", { allowNote: true });
  const focusCalls: string[] = [];
  const blurCalls: string[] = [];
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Platform.OS = "ios";
  let renderer!: ReactTestRenderer;
  const { ChoiceCardSurface } = await import("../../client/choices/choice-card");
  const view = { ...deriveViewFor(c1), state: "awaiting" } as any;
  await act(async () => {
    renderer = create(h(ChoiceCardSurface, {
      agentId: "a1", hostId: "host-r193", view, interactive: true, testID: "s05-card", theme, layout: { compact: true },
      onInputFocus: () => focusCalls.push("focus"), onInputBlur: () => blurCalls.push("blur"),
    } as any));
  });
  await act(async () => { await flush(); });
  const noteEntry = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "补充说明" && typeof n.props?.onPress === "function")[0]!;
  await act(async () => { noteEntry.props.onPress(); await flush(); });
  expect(hostNode(renderer, "choice-note-sheet-input"), "点入口真实打开原生独立备注抽屉").toBeTruthy();
  expect(focusCalls, "R210：独立模态抽屉不通知背景问答页聚焦（不触发背景滚动/键盘留白）").toEqual([]);
  expect(blurCalls).toEqual([]);
  const done = hostNode(renderer, "choice-sheet-done");
  await act(async () => { done.props.onPress(); await flush(); });
  expect(blurCalls, "Done 关闭不通知背景页失焦").toEqual([]);
  // 遮罩/宿主 dismiss 关闭 likewise blur。
  await act(async () => { noteEntry.props.onPress(); await flush(); });
  const modal = renderer.root.findAll((n: any) => n.type === "Modal")[0]!;
  await act(async () => { modal.props.onOpenChange(false); await flush(); });
  expect(blurCalls, "遮罩关闭同样不通知背景页").toEqual([]);
  await unmount(renderer);
});

function deriveViewFor(c: StoredChoiceCard): any {
  return { cardId: c.cardId, inputKey: c.inputKey, title: c.title, hint: c.hint, mode: c.mode, allowNote: c.allowNote, groups: c.groups, items: c.items, actions: c.actions, createdAt: c.createdAt, expiresAt: c.expiresAt, state: "awaiting", submission: null, resolved: null };
}

test("R193-STRUCT-IME-3 重开首帧同步派生守卫（源码契约无延迟派生 + 重开 defaultValue；v0.8.15 返工#2 R2-S-01 纠偏）", async () => {
  // 返工#2 R2-S-01 纠偏：旧版 IME-3 包 await act 会冲刷 passive effects，在缺陷父提交上仍 PASS（无效守卫）。
  // 改为直接断言「渲染期同步派生」源码契约（无 useEffect 延迟派生）+ 重开 defaultValue 行为，二者在 b0d81c07 上真红。
  const { readFileSync } = await import("node:fs");
  const { join, dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const sheetSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../client/qa/qa-composer-sheet.tsx"), "utf8");
  // MF-01 根因是「useState+useEffect 延迟派生初值/key」；v0.8.17 的 useEffect 仅用于自动聚焦兜底，属合法。
  expect(sheetSrc.includes("setInitialText") || sheetSrc.includes("setSessionKey"), "抽屉不得用 useState/useEffect 延迟派生挂载 key/初值（MF-01 根因）").toBe(false);
  expect(sheetSrc.includes("if (open && !prevOpenRef.current)"), "必须渲染期同步派生 open 转换").toBe(true);
  expect(sheetSrc.includes("resetSeq !== prevResetSeqRef.current"), "必须渲染期同步派生 resetSeq 转换").toBe(true);
  const t = topic(1);
  setAgent({ "session-workbench-qa": qaDoc([t]) });
  setupRpc([t], []);
  const { renderer } = await mountCurated({ platform: "ios" });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText("首帧草稿"); await flush(); });
  const modal = renderer.root.findAll((n: any) => n.type === "Modal")[0]!;
  await act(async () => { modal.props.onOpenChange(false); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  expect(hostNode(renderer, "qa-followup-sheet-input").props.defaultValue, "重开即最新草稿").toBe("首帧草稿");
  await unmount(renderer);
});

// 返工#2 R2-S-01 如实定位：备注抽屉首轮即无「文本清空重挂」逻辑，本用例为删空稳定性守卫（父提交亦 PASS）；
// 真正区分 MF-02 的是 Edge IME-BACKSPACE 与下方 IME-5/IME-6 的 curated/legacy 挂载身份不变量。
test("R193-STRUCT-IME-4 备注抽屉删空稳定性守卫（首轮已满足）：defaultValue 保持打开初值、非受控", async () => {
  const c1 = card("c-1", { allowNote: true });
  const t = topic(1, { awaiting: { cardIds: ["c-1"], expiresAt: NOW + 600_000 } });
  setAgent({ "session-workbench-qa": qaDoc([t]), [CHOICES_METADATA_KEY]: choicesDoc([c1]) });
  setupRpc([t], []);
  const { renderer } = await mountCurated({ platform: "ios" });
  const entry = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "补充说明" && typeof n.props?.onPress === "function")[0]!;
  await act(async () => { entry.props.onPress(); await flush(); });
  const n0 = hostNode(renderer, "choice-note-sheet-input");
  await act(async () => { n0.props.onChangeText("abc"); await flush(); });
  await act(async () => { hostNode(renderer, "choice-sheet-done").props.onPress(); await flush(); });
  await act(async () => { entry.props.onPress(); await flush(); });
  expect(hostNode(renderer, "choice-note-sheet-input").props.defaultValue, "重开取最新草稿").toBe("abc");
  await act(async () => { hostNode(renderer, "choice-note-sheet-input").props.onChangeText("ab"); await flush(); });
  await act(async () => { hostNode(renderer, "choice-note-sheet-input").props.onChangeText(""); await flush(); });
  const n1 = hostNode(renderer, "choice-note-sheet-input");
  expect(n1.props.defaultValue, "用户删到空绝不重挂：defaultValue 保持打开初值 abc").toBe("abc");
  expect(n1.props.value).toBeUndefined();
  await unmount(renderer);
});

test("R193-STRUCT-MF03-LATE 带图 unknown 待确认期间追加正文，迟到 sent 清理保留追加稿不重挂（v0.8.15 返工#1 MF-03）", async () => {
  const t = topic(1);
  setAgent({ "session-workbench-qa": qaDoc([t]) });
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") return { ok: true, topicMeta: t, rounds: [], nextCursor: null, source: "archive", contextComplete: true };
    if (input.action === "submit_batch") return { ok: true, delivery: "unknown", submissionId: input.submissionId };
    if (input.action === "reconcile_pending_image") return { ok: true, delivery: "sent", submissionId: input.submissionId, resolvedSupersededCardIds: [] };
    return { ok: true };
  };
  const { renderer } = await mountCurated({ platform: "ios" });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText("原始草稿"); await flush(); });
  let modal = renderer.root.findAll((n: any) => n.type === "Modal")[0]!;
  await act(async () => { modal.props.onOpenChange(false); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  // 抽屉内选图（真实 acceptFrameMessage 信封）。
  const frame = hostNode(renderer, "qa-image-picker-frame");
  const token = /qa_img_[A-Za-z0-9]+/.exec(String(frame.props.html ?? ""))?.[0] ?? "";
  await act(async () => { frame.props.onMessage({ v: 1, token, type: "image", name: "a.png", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" }); await flush(); });
  await act(async () => { await hostNode(renderer, "qa-followup-send").props.onPress(); await flush(32); });
  expect(byTestID(renderer.root, "qa-sheet-pending-notice").length, "unknown 待确认横幅在抽屉内").toBeGreaterThan(0);
  const before = hostNode(renderer, "qa-followup-sheet-input");
  expect(before.props.defaultValue).toBe("原始草稿");
  // 待确认期间用户追加正文（只更新 ref，父 state 停在发送时旧稿）。
  await act(async () => { before.props.onChangeText("原始草稿+追加"); await flush(); });
  // 迟到 sent（reconcile check）→ 清理只清原图/原发送稿，保留追加稿、不重挂。
  await act(async () => { await hostNode(renderer, "qa-pending-check").props.onPress(); await flush(32); });
  const after = hostNode(renderer, "qa-followup-sheet-input");
  expect(after.props.defaultValue, "迟到 sent 不得重挂清空非受控输入（defaultValue 保持打开初值）").toBe("原始草稿");
  expect(after.props.value).toBeUndefined();
  modal = renderer.root.findAll((n: any) => n.type === "Modal")[0]!;
  await act(async () => { modal.props.onOpenChange(false); await flush(); });
  const preview = hostNode(renderer, "qa-followup-input").props.children?.props?.children;
  expect(String(preview), "关闭后预览=保留的追加稿").toContain("原始草稿+追加");
  await unmount(renderer);
});

test("R193-STRUCT-SEND-LEGACY legacy 原生底栏右下角直发不弹抽屉 + sendDisabled 语义 + onPress 直接 followUp 源码契约（v0.8.15 返工#2 R2-S-02 加固）", async () => {
  // 加固（R2-S-02）：sendDisabled 正/负语义 + 直发不弹抽屉 + legacy-choice v0.8.13 语义（topic=null 追问早退）
  // + 源码契约断言右下角 onPress 直接 followUp（非开抽屉）。真实 follow_up 载荷正向断言见 curated SEND-2
  // （legacy 路由 topic 恒 null，schema 不接受 legacy id 键入的 v3 topic，故 legacy 无真实 follow_up 载荷可达）。
  const legacy = card("c-9", { mode: "single", allowNote: false, items: [{ id: "fast", label: "快速发布", defaultChecked: true }], actions: [{ id: "ok", label: "确认", kind: "primary", submitsSelections: true }] });
  setAgent({ [CHOICES_METADATA_KEY]: choicesDoc([legacy]) });
  const followCalls: any[] = [];
  const submitCalls: any[] = [];
  setupRpc([], submitCalls, followCalls);
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Platform.OS = "ios";
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(h(QaFocusScreen, { agentId: "a1", params: { agentId: "a1" }, theme, layout: iosLayout, host, navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: () => {} } as any), { createNodeMock: (el: any) => (el?.props?.testID === "qa-focus-scroll" ? { scrollTo: () => {}, scrollToEnd: () => {} } : {}) });
  });
  await act(async () => { await flush(); });
  expect(hostNode(renderer, "qa-followup-send").props.disabled, "空草稿 sendDisabled=true").toBe(true);
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText("legacy 直发草稿"); await flush(); });
  const modal = renderer.root.findAll((n: any) => n.type === "Modal")[0]!;
  await act(async () => { modal.props.onOpenChange(false); await flush(); });
  expect(hostNode(renderer, "qa-followup-send").props.disabled, "有草稿 sendDisabled=false").toBe(false);
  await act(async () => { await hostNode(renderer, "qa-followup-send").props.onPress(); await flush(32); });
  expect(byTestID(renderer.root, "qa-followup-sheet-input"), "legacy 右下角发送绝不弹抽屉").toHaveLength(0);
  expect(followCalls, "legacy-choice topic=null 追问早退（v0.8.13 语义保留）").toHaveLength(0);
  expect(submitCalls, "不得误走 v3 submit_batch").toHaveLength(0);
  const { readFileSync } = await import("node:fs");
  const { join, dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../client/qa/qa-focus.tsx"), "utf8");
  expect(/testID="qa-followup-send"[\s\S]{0,220}?onPress=\{\(\) => \{ void followUp\(\); \}\}/.test(src), "legacy 右下角 onPress 必须直接 followUp（非开抽屉/非空实现）").toBe(true);
  await unmount(renderer);
});

test("R193-STRUCT-IME-5 curated 追问抽屉键入→删空挂载身份不变（v0.8.15 返工#2 R2-S-01 结构层 MF-02 守卫）", async () => {
  const t = topic(1);
  setAgent({ "session-workbench-qa": qaDoc([t]) });
  setupRpc([t], []);
  const { renderer } = await mountCurated({ platform: "ios" });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  const n0 = hostNode(renderer, "qa-followup-sheet-input");
  await act(async () => { n0.props.onChangeText("已有草稿"); await flush(); });
  let modal = renderer.root.findAll((n: any) => n.type === "Modal")[0]!;
  await act(async () => { modal.props.onOpenChange(false); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  expect(hostNode(renderer, "qa-followup-sheet-input").props.defaultValue, "重开取最新草稿").toBe("已有草稿");
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText("已有"); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText(""); await flush(); });
  expect(hostNode(renderer, "qa-followup-sheet-input").props.defaultValue, "curated 删到空不重挂：defaultValue 保持打开初值（旧启发式会重挂置空）").toBe("已有草稿");
  await unmount(renderer);
});

test("R193-STRUCT-IME-6 legacy 追问抽屉键入→删空挂载身份不变（v0.8.15 返工#2 R2-S-01 结构层 MF-02 守卫）", async () => {
  const legacy = card("c-9", { mode: "single", allowNote: false, items: [{ id: "fast", label: "快速发布", defaultChecked: true }], actions: [{ id: "ok", label: "确认", kind: "primary", submitsSelections: true }] });
  setAgent({ [CHOICES_METADATA_KEY]: choicesDoc([legacy]) });
  setupRpc([], [], []);
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Platform.OS = "ios";
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(h(QaFocusScreen, { agentId: "a1", params: { agentId: "a1" }, theme, layout: iosLayout, host, navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: () => {} } as any), { createNodeMock: (el: any) => (el?.props?.testID === "qa-focus-scroll" ? { scrollTo: () => {}, scrollToEnd: () => {} } : {}) });
  });
  await act(async () => { await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  const n0 = hostNode(renderer, "qa-followup-sheet-input");
  await act(async () => { n0.props.onChangeText("已有草稿"); await flush(); });
  const modal = renderer.root.findAll((n: any) => n.type === "Modal")[0]!;
  await act(async () => { modal.props.onOpenChange(false); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  expect(hostNode(renderer, "qa-followup-sheet-input").props.defaultValue, "重开取最新草稿").toBe("已有草稿");
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText("已有"); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText(""); await flush(); });
  expect(hostNode(renderer, "qa-followup-sheet-input").props.defaultValue, "legacy 删到空不重挂：defaultValue 保持打开初值").toBe("已有草稿");
  await unmount(renderer);
});

test("R193-STRUCT-DONE-IMAGES 抽屉完成保留文字+已选图片回底栏，底栏发送才带图 submit_batch（v0.8.16）", async () => {
  const t = topic(1);
  setAgent({ "session-workbench-qa": qaDoc([t]) });
  const submitCalls: any[] = [];
  setupRpc([t], submitCalls);
  const { renderer } = await mountCurated({ platform: "ios" });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText("带图完成"); await flush(); });
  const frame = hostNode(renderer, "qa-image-picker-frame");
  const token = /qa_img_[A-Za-z0-9]+/.exec(String(frame.props.html ?? ""))?.[0] ?? "";
  await act(async () => { frame.props.onMessage({ v: 1, token, type: "image", name: "a.png", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" }); await flush(); });
  await act(async () => { await hostNode(renderer, "qa-followup-sheet-done").props.onPress(); await flush(32); });
  expect(submitCalls, "完成绝不发送").toHaveLength(0);
  expect(byTestID(renderer.root, "qa-followup-sheet-input"), "完成后抽屉关闭").toHaveLength(0);
  expect(byTestID(renderer.root, "qa-image-thumb-scroll").length, "底栏保留已选缩略图条").toBeGreaterThan(0);
  expect(String(hostNode(renderer, "qa-followup-input").props.children?.props?.children), "底栏预览保留文字").toContain("带图完成");
  await act(async () => { await hostNode(renderer, "qa-followup-send").props.onPress(); await flush(32); });
  expect(submitCalls).toHaveLength(1);
  expect(submitCalls[0].text).toBe("带图完成");
  expect(submitCalls[0].images).toHaveLength(1);
  await unmount(renderer);
});

test("R193-STRUCT-DONE-EMPTY 空草稿点完成也允许关抽屉回问答页（不清空禁用、无发送误导文案；v0.8.16）", async () => {
  const t = topic(1);
  setAgent({ "session-workbench-qa": qaDoc([t]) });
  const submitCalls: any[] = [];
  setupRpc([t], submitCalls);
  const { renderer } = await mountCurated({ platform: "ios" });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  const done = hostNode(renderer, "qa-followup-sheet-done");
  expect(done.props.disabled, "空草稿完成不禁用").not.toBe(true);
  expect(done.props.accessibilityLabel).toBe("完成");
  const sheetTexts = renderer.root.findAll((n: any) => n.type === "Text").map((n: any) => String(n.props.children ?? ""));
  expect(sheetTexts.some(s => s.includes("后再发送")), "抽屉内不得残留「…后再发送」误导文案").toBe(false);
  await act(async () => { await done.props.onPress(); await flush(32); });
  expect(submitCalls).toHaveLength(0);
  expect(byTestID(renderer.root, "qa-followup-sheet-input"), "空草稿完成亦关抽屉").toHaveLength(0);
  await unmount(renderer);
});

test("R193-STRUCT-AUTOFOCUS-1 追问抽屉弹出即自动聚焦（autoFocus=open&&editable + 打开当次补 focus；v0.8.17）", async () => {
  const t = topic(1);
  setAgent({ "session-workbench-qa": qaDoc([t]) });
  setupRpc([t], []);
  const { renderer } = await mountCurated({ platform: "ios" });
  expect(byTestID(renderer.root, "qa-followup-sheet-input"), "关闭时不挂载不抢焦点").toHaveLength(0);
  const focusBefore = harness.inputHandleCalls.filter(c => c.method === "focus").length;
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  const input = hostNode(renderer, "qa-followup-sheet-input");
  expect(input.props.autoFocus, "open&&editable 时 autoFocus=true").toBe(true);
  await act(async () => { await new Promise(r => setTimeout(r, 200)); await flush(); });
  const focusAfter = harness.inputHandleCalls.filter(c => c.method === "focus").length;
  expect(focusAfter, "打开当次补一次 focus 兜底（iOS present 过渡）").toBeGreaterThan(focusBefore);
  // 打字/删空期间绝不重复 focus（不绑 text/value）。
  await act(async () => { input.props.onChangeText("中"); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText("中文"); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText(""); await flush(); });
  await act(async () => { await new Promise(r => setTimeout(r, 200)); await flush(); });
  expect(harness.inputHandleCalls.filter(c => c.method === "focus").length, "输入期间不重复 focus").toBe(focusAfter);
  await unmount(renderer);
});

test("R193-STRUCT-AUTOFOCUS-2 备注抽屉弹出即自动聚焦；不可编辑时绝不聚焦（v0.8.17）", async () => {
  const c1 = card("c-1", { allowNote: true });
  const t = topic(1, { awaiting: { cardIds: ["c-1"], expiresAt: NOW + 600_000 } });
  setAgent({ "session-workbench-qa": qaDoc([t]), [CHOICES_METADATA_KEY]: choicesDoc([c1]) });
  setupRpc([t], []);
  const { renderer } = await mountCurated({ platform: "ios" });
  const entry = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "补充说明" && typeof n.props?.onPress === "function")[0]!;
  await act(async () => { entry.props.onPress(); await flush(); });
  expect(hostNode(renderer, "choice-note-sheet-input").props.autoFocus, "备注抽屉 open&&editable autoFocus=true").toBe(true);
  await act(async () => { hostNode(renderer, "choice-sheet-done").props.onPress(); await flush(); });
  await unmount(renderer);
  // 不可编辑（interactive=false）时打开抽屉绝不 autoFocus。
  const { ChoiceCardSurface } = await import("../../client/choices/choice-card");
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Platform.OS = "ios";
  let r2!: ReactTestRenderer;
  await act(async () => {
    r2 = create(h(ChoiceCardSurface, { agentId: "a1", hostId: "host-r193", view: { ...deriveViewFor(c1), state: "awaiting" }, interactive: false, testID: "af-card", theme, layout: { compact: true } } as any));
  });
  await act(async () => { await flush(); });
  const entry2 = r2.root.findAll((n: any) => n.props?.accessibilityLabel === "补充说明" && typeof n.props?.onPress === "function")[0]!;
  await act(async () => { entry2.props.onPress(); await flush(); });
  expect(hostNode(r2, "choice-note-sheet-input").props.autoFocus, "editable=false 绝不 autoFocus").not.toBe(true);
  await unmount(r2);
});

test("R193-STRUCT-AF-GUARD3-QA 追问抽屉：打开已聚焦后 120ms 窗口内用户主动 blur，兜底绝不重抢（v0.8.17 返工#1 MF-01）", async () => {
  const t = topic(1);
  setAgent({ "session-workbench-qa": qaDoc([t]) });
  setupRpc([t], []);
  const { renderer } = await mountCurated({ platform: "ios" });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  const input = hostNode(renderer, "qa-followup-sheet-input");
  const handle = harness.textInputHandles[harness.textInputHandles.length - 1];
  // 模拟首帧 autoFocus 已成功（生产 onFocus 置 focusedInOpenRef 并取消兜底）。
  await act(async () => { input.props.onFocus?.({}); await flush(); });
  const focusBefore = harness.inputHandleCalls.filter(c => c.method === "focus").length;
  // 用户在 120ms 窗口内主动收起键盘/切走焦点。
  await act(async () => { handle.blur(); await flush(); });
  await act(async () => { await new Promise(r => setTimeout(r, 200)); await flush(); });
  expect(harness.inputHandleCalls.filter(c => c.method === "focus").length, "窗口内用户 blur 后兜底绝不重抢 focus").toBe(focusBefore);
  expect(handle.isFocused(), "终态保持失焦").toBe(false);
  await unmount(renderer);
});

test("R193-STRUCT-AF-GUARD3-NOTE 备注抽屉：打开已聚焦后 120ms 窗口内用户主动 blur，兜底绝不重抢（v0.8.17 返工#1 MF-01）", async () => {
  const c1 = card("c-1", { allowNote: true });
  const t = topic(1, { awaiting: { cardIds: ["c-1"], expiresAt: NOW + 600_000 } });
  setAgent({ "session-workbench-qa": qaDoc([t]), [CHOICES_METADATA_KEY]: choicesDoc([c1]) });
  setupRpc([t], []);
  const { renderer } = await mountCurated({ platform: "ios" });
  const entry = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "补充说明" && typeof n.props?.onPress === "function")[0]!;
  await act(async () => { entry.props.onPress(); await flush(); });
  const input = hostNode(renderer, "choice-note-sheet-input");
  const handle = harness.textInputHandles[harness.textInputHandles.length - 1];
  await act(async () => { input.props.onFocus?.({}); await flush(); });
  const focusBefore = harness.inputHandleCalls.filter(c => c.method === "focus").length;
  await act(async () => { handle.blur(); await flush(); });
  await act(async () => { await new Promise(r => setTimeout(r, 200)); await flush(); });
  expect(harness.inputHandleCalls.filter(c => c.method === "focus").length, "备注窗口内用户 blur 后兜底绝不重抢").toBe(focusBefore);
  expect(handle.isFocused(), "终态保持失焦").toBe(false);
  await unmount(renderer);
});

test("R193-STRUCT-AF-FALLBACK 首帧从未聚焦时 120ms 兜底仍正常触发一次 focus（v0.8.17 返工#1 正向保持）", async () => {
  const t = topic(1);
  setAgent({ "session-workbench-qa": qaDoc([t]) });
  setupRpc([t], []);
  const { renderer } = await mountCurated({ platform: "ios" });
  const focusBefore = harness.inputHandleCalls.filter(c => c.method === "focus").length;
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  const handle = harness.textInputHandles[harness.textInputHandles.length - 1];
  expect(handle.isFocused(), "首帧未聚焦（替身模拟宿主 present 吞掉 autoFocus）").toBe(false);
  await act(async () => { await new Promise(r => setTimeout(r, 200)); await flush(); });
  expect(harness.inputHandleCalls.filter(c => c.method === "focus").length, "首帧未聚焦兜底触发一次").toBe(focusBefore + 1);
  expect(handle.isFocused(), "兜底后已聚焦").toBe(true);
  await unmount(renderer);
});

function failedOutboxMetadata(base: Record<string, unknown>, recoveryText: string): Record<string, unknown> {
  return {
    ...base,
    "session-workbench-qa-outbox": {
      version: 1, agentId: "a1", nextSeq: 1, updatedAt: NOW,
      jobs: [{
        jobId: "qj-1", order: 1, kind: "text", messageId: "session-workbench:qa:follow:qa-1:batch-recover-1",
        queuedPayloadText: recoveryText, createdAt: NOW - 1000, submittedAt: NOW - 999,
        status: "failed", attempts: 1, cardIds: [], topicEffects: [],
        recovery: { followText: recoveryText }, failureReason: "host_rejected", failedAt: NOW - 10,
      }],
    },
  };
}

test("R193-STRUCT-RECOVERY-THROTTLED 节流新稿并发 live failed-outbox recovery 不得截断实时 ref（v0.8.15 返工#2 R2-MF-01）", async () => {
  const t = topic(1);
  const base = { "session-workbench-qa": qaDoc([t]) };
  setAgent(base);
  const submitCalls: any[] = [];
  setupRpc([t], submitCalls);
  const { renderer } = await mountCurated({ platform: "ios" });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText("新"); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText("新稿"); await flush(); });
  // 实时元数据推送 failed outbox recovery（state 节流停在「新」，ref 为「新稿」）。
  setAgent(failedOutboxMetadata(base, "服务器恢复旧稿"));
  await act(async () => { renderer.update(h(QaCuratedFocusScreen, { agentId: "a1", params: { agentId: "a1" }, theme, layout: iosLayout, host, navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: () => {} } as any)); await flush(32); });
  await act(async () => { await hostNode(renderer, "qa-followup-send").props.onPress(); await flush(32); });
  expect(submitCalls[submitCalls.length - 1].text, "live recovery 不得截断实时 ref：发送完整新稿").toBe("新稿");
  await unmount(renderer);
});

test("R193-STRUCT-RECOVERY-EMPTY 空稿时 live failed-outbox recovery 恢复文本且已开抽屉当帧显示（v0.8.15 返工#2 R2-MF-01）", async () => {
  const t = topic(1);
  const base = { "session-workbench-qa": qaDoc([t]) };
  setAgent(base);
  const submitCalls: any[] = [];
  setupRpc([t], submitCalls);
  const { renderer } = await mountCurated({ platform: "ios" });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  expect(hostNode(renderer, "qa-followup-sheet-input").props.defaultValue).toBe("");
  setAgent(failedOutboxMetadata(base, "服务器恢复旧稿"));
  await act(async () => { renderer.update(h(QaCuratedFocusScreen, { agentId: "a1", params: { agentId: "a1" }, theme, layout: iosLayout, host, navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: () => {} } as any)); await flush(32); });
  expect(hostNode(renderer, "qa-followup-sheet-input").props.defaultValue, "空稿恢复后已开抽屉当帧显示恢复稿").toBe("服务器恢复旧稿");
  await act(async () => { await hostNode(renderer, "qa-followup-send").props.onPress(); await flush(32); });
  expect(submitCalls[submitCalls.length - 1].text, "恢复稿可完整发送").toBe("服务器恢复旧稿");
  await unmount(renderer);
});

test("R193-STRUCT-NOTE-CARRY-CARD 备注经完成关闭后完整带入卡片动作提交（v0.8.15 返工#1 S-01）", async () => {
  const c1 = card("c-1", { allowNote: true });
  const choiceCalls: any[] = [];
  harness.rpcImpls[CHOICES_RPC_NAME] = async (input: any) => { choiceCalls.push(input); return { ok: true }; };
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Platform.OS = "ios";
  const { ChoiceCardSurface } = await import("../../client/choices/choice-card");
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(h(ChoiceCardSurface, {
      agentId: "a1", hostId: "host-r193", view: { ...deriveViewFor(c1), state: "awaiting" }, interactive: true, testID: "carry-card", theme, layout: { compact: true },
    } as any));
  });
  await act(async () => { await flush(); });
  const entry = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "补充说明" && typeof n.props?.onPress === "function")[0]!;
  await act(async () => { entry.props.onPress(); await flush(); });
  await act(async () => { hostNode(renderer, "choice-note-sheet-input").props.onChangeText("完成备注"); await flush(); });
  await act(async () => { hostNode(renderer, "choice-sheet-done").props.onPress(); await flush(); });
  const opt = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "选项 X" && typeof n.props?.onPress === "function")[0]!;
  await act(async () => { opt.props.onPress(); await flush(); });
  const confirm = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "确认发送" && typeof n.props?.onPress === "function")[0]!;
  await act(async () => { await confirm.props.onPress(); await flush(32); });
  expect(choiceCalls.some(c => c.action === "submit" && c.cardId === "c-1" && c.note === "完成备注"), `卡片提交带完成备注: ${JSON.stringify(choiceCalls)}`).toBe(true);
  await unmount(renderer);
});

test("R193-STRUCT-NOTE-CARRY-BAR 备注经遮罩关闭后完整带入主底栏统一发送且不弹追问抽屉（v0.8.15 返工#1 S-01）", async () => {
  const c1 = card("c-1", { allowNote: true });
  const t = topic(1, { awaiting: { cardIds: ["c-1"], expiresAt: NOW + 600_000 } });
  setAgent({ "session-workbench-qa": qaDoc([t]), [CHOICES_METADATA_KEY]: choicesDoc([c1]) });
  const submitCalls: any[] = [];
  setupRpc([t], submitCalls);
  const { renderer } = await mountCurated({ platform: "ios" });
  const entry = () => renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "补充说明" && typeof n.props?.onPress === "function")[0]!;
  await act(async () => { entry().props.onPress(); await flush(); });
  await act(async () => { hostNode(renderer, "choice-note-sheet-input").props.onChangeText("遮罩备注"); await flush(); });
  const modal = renderer.root.findAll((n: any) => n.type === "Modal")[0]!;
  await act(async () => { modal.props.onOpenChange(false); await flush(); });
  await act(async () => { await hostNode(renderer, "qa-followup-send").props.onPress(); await flush(32); });
  const batch = submitCalls[submitCalls.length - 1];
  expect(batch.cards?.[0]?.note, "主底栏统一发送带遮罩备注").toBe("遮罩备注");
  expect(byTestID(renderer.root, "qa-followup-sheet-input"), "主底栏发送不弹追问抽屉").toHaveLength(0);
  await unmount(renderer);
});

test("R193-STRUCT-IME-1 抽屉 TextInput 非受控（v0.8.15 真机中文 IME）：无 value prop、defaultValue+稳定挂载，输入期间不重挂不回绑", async () => {
  const t = topic(1);
  setAgent({ "session-workbench-qa": qaDoc([t]) });
  setupRpc([t], []);
  const { renderer } = await mountCurated({ platform: "ios" });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  const input0 = hostNode(renderer, "qa-followup-sheet-input");
  expect(input0.props.value, "不得传受控 value（iOS 拼音组合态会被覆盖打断）").toBeUndefined();
  expect(typeof input0.props.defaultValue, "必须非受控 defaultValue").toBe("string");
  const initialDefault = input0.props.defaultValue;
  // 模拟中文拼音组合态连续按键：父级可刷新但绝不重挂/回绑受控 value。
  await act(async () => { input0.props.onChangeText("zhong"); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText("zhong'wen"); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText("中文"); await flush(); });
  const input1 = hostNode(renderer, "qa-followup-sheet-input");
  expect(input1.props.value, "输入期间仍无受控 value").toBeUndefined();
  expect(input1.props.defaultValue, "输入期间挂载稳定：defaultValue 保持打开时初值，不随按键重挂").toBe(initialDefault);
  // 关闭再开：以最新草稿为新 defaultValue 重挂，草稿不丢。
  const modal = renderer.root.findAll((n: any) => n.type === "Modal")[0]!;
  await act(async () => { modal.props.onOpenChange(false); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  const reopened = hostNode(renderer, "qa-followup-sheet-input");
  expect(reopened.props.value).toBeUndefined();
  expect(reopened.props.defaultValue, "重开以最新草稿为 defaultValue").toBe("中文");
  await unmount(renderer);
});

test("R193-STRUCT-IME-2 卡片备注抽屉 TextInput 非受控（v0.8.15 真机中文 IME）：无 value、defaultValue+稳定挂载、关闭再开不丢", async () => {
  const c1 = card("c-1", { allowNote: true });
  const t = topic(1, { awaiting: { cardIds: ["c-1"], expiresAt: NOW + 600_000 } });
  setAgent({ "session-workbench-qa": qaDoc([t]), [CHOICES_METADATA_KEY]: choicesDoc([c1]) });
  setupRpc([t], []);
  const { renderer } = await mountCurated({ platform: "ios" });
  const entry = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "补充说明" && typeof n.props?.onPress === "function")[0]!;
  await act(async () => { entry.props.onPress(); await flush(); });
  const note0 = hostNode(renderer, "choice-note-sheet-input");
  expect(note0.props.value, "备注抽屉不得传受控 value").toBeUndefined();
  expect(typeof note0.props.defaultValue).toBe("string");
  const initialDefault = note0.props.defaultValue;
  await act(async () => { note0.props.onChangeText("bei"); await flush(); });
  await act(async () => { hostNode(renderer, "choice-note-sheet-input").props.onChangeText("备注中文"); await flush(); });
  const note1 = hostNode(renderer, "choice-note-sheet-input");
  expect(note1.props.value).toBeUndefined();
  expect(note1.props.defaultValue, "输入期间挂载稳定").toBe(initialDefault);
  await act(async () => { hostNode(renderer, "choice-sheet-done").props.onPress(); await flush(); });
  await act(async () => { entry.props.onPress(); await flush(); });
  expect(hostNode(renderer, "choice-note-sheet-input").props.defaultValue, "关闭再开备注不丢").toBe("备注中文");
  await unmount(renderer);
});

test("R193-STRUCT-SEND-2 原生底栏右下角发送直接 sendBatch 不弹抽屉（v0.8.15 真机反馈2）", async () => {
  const t = topic(1);
  setAgent({ "session-workbench-qa": qaDoc([t]) });
  const submitCalls: any[] = [];
  setupRpc([t], submitCalls);
  const { renderer } = await mountCurated({ platform: "ios" });
  // 先在抽屉写草稿再关闭（同步草稿），随后点右下角发送应直接提交且不弹抽屉。
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText("直接发送草稿"); await flush(); });
  const modal = renderer.root.findAll((n: any) => n.type === "Modal")[0]!;
  await act(async () => { modal.props.onOpenChange(false); await flush(); });
  await act(async () => { await hostNode(renderer, "qa-followup-send").props.onPress(); await flush(32); });
  expect(submitCalls, "右下角发送直接走 submit_batch").toHaveLength(1);
  expect(submitCalls[0].text).toBe("直接发送草稿");
  expect(byTestID(renderer.root, "qa-followup-sheet-input"), "点右下角发送绝不弹输入抽屉").toHaveLength(0);
  await unmount(renderer);
});

test("R193-STRUCT-INFLIGHT-FAIL 底栏在途发送失败→重开抽屉保留草稿可重试（v0.8.16 抽屉仅完成不发送）", async () => {
  const t = topic(1);
  setAgent({ "session-workbench-qa": qaDoc([t]) });
  let resolveSend!: (v: any) => void;
  const deferred = new Promise<any>(res => { resolveSend = res; });
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") return { ok: true, topicMeta: t, rounds: [], nextCursor: null, source: "archive", contextComplete: true };
    if (input.action === "submit_batch") return deferred;
    return { ok: true };
  };
  const { renderer } = await mountCurated({ platform: "ios" });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText("失败保留草稿"); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-done").props.onPress(); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-send").props.onPress(); await flush(); });
  await act(async () => { resolveSend({ ok: false, error: "发送失败" }); await flush(32); });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  const reopened = hostNode(renderer, "qa-followup-sheet-input");
  expect(reopened, "失败后重开抽屉可见").toBeTruthy();
  expect(reopened.props.defaultValue, "失败后重开草稿保留可重试（非受控 defaultValue）").toBe("失败保留草稿");
  await unmount(renderer);
});

test("R193-STRUCT-DONE-LEGACY legacy 抽屉完成仅关抽屉不发送、重开草稿不丢（v0.8.16）", async () => {
  const legacy = card("c-9", { mode: "single", allowNote: false, items: [{ id: "fast", label: "快速发布", defaultChecked: true }], actions: [{ id: "ok", label: "确认", kind: "primary", submitsSelections: true }] });
  setAgent({ [CHOICES_METADATA_KEY]: choicesDoc([legacy]) });
  setupRpc([], [], []);
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Platform.OS = "ios";
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(h(QaFocusScreen, { agentId: "a1", params: { agentId: "a1" }, theme, layout: iosLayout, host, navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: () => {} } as any), { createNodeMock: (el: any) => (el?.props?.testID === "qa-focus-scroll" ? { scrollTo: () => {}, scrollToEnd: () => {} } : {}) });
  });
  await act(async () => { await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText("legacy 草稿"); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-done").props.onPress(); await flush(32); });
  expect(byTestID(renderer.root, "qa-followup-sheet-input"), "完成后抽屉关闭").toHaveLength(0);
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  const reopened = hostNode(renderer, "qa-followup-sheet-input");
  expect(reopened, "MF-01 legacy：重开必须停留").toBeTruthy();
  expect(reopened.props.defaultValue).toBe("legacy 草稿");
  // 手动关闭再重开 likewise 停留。
  const modal = renderer.root.findAll((n: any) => n.type === "Modal")[0]!;
  await act(async () => { modal.props.onOpenChange(false); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  expect(hostNode(renderer, "qa-followup-sheet-input"), "手动关后再开停留").toBeTruthy();
  await unmount(renderer);
});

test("R193-STRUCT-SHEET-4 原生抽屉关闭再打开草稿不丢：追问 + 卡片备注双草稿、切换卡片不丢（S-04）", async () => {
  const c1 = card("c-1", { allowNote: true });
  const c2 = card("c-2", { allowNote: true });
  const t = topic(1, { awaiting: { cardIds: ["c-1", "c-2"], expiresAt: NOW + 600_000 } });
  setAgent({ "session-workbench-qa": qaDoc([t]), [CHOICES_METADATA_KEY]: choicesDoc([c1, c2]) });
  setupRpc([t], []);
  const { renderer } = await mountCurated({ platform: "ios" });
  // 追问草稿：开→写→关→再开仍在。
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-sheet-input").props.onChangeText("暂存草稿追问"); await flush(); });
  let modal = renderer.root.findAll((n: any) => n.type === "Modal")[0]!;
  await act(async () => { modal.props.onOpenChange(false); await flush(); });
  await act(async () => { hostNode(renderer, "qa-followup-input").props.onPress(); await flush(); });
  expect(hostNode(renderer, "qa-followup-sheet-input").props.defaultValue, "追问草稿关闭再开不丢（非受控 defaultValue）").toBe("暂存草稿追问");
  modal = renderer.root.findAll((n: any) => n.type === "Modal")[0]!;
  await act(async () => { modal.props.onOpenChange(false); await flush(); });
  // 卡片备注双草稿：c-1 写 note1 关；c-2 写 note2 关；重开 c-1 仍 note1、重开 c-2 仍 note2。
  const noteEntries = () => renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "补充说明" && typeof n.props?.onPress === "function");
  await act(async () => { noteEntries()[0].props.onPress(); await flush(); });
  await act(async () => { hostNode(renderer, "choice-note-sheet-input").props.onChangeText("备注一"); await flush(); });
  await act(async () => { hostNode(renderer, "choice-sheet-done").props.onPress(); await flush(); });
  await act(async () => { noteEntries()[1].props.onPress(); await flush(); });
  await act(async () => { hostNode(renderer, "choice-note-sheet-input").props.onChangeText("备注二"); await flush(); });
  await act(async () => { hostNode(renderer, "choice-sheet-done").props.onPress(); await flush(); });
  await act(async () => { noteEntries()[0].props.onPress(); await flush(); });
  expect(hostNode(renderer, "choice-note-sheet-input").props.defaultValue, "切换卡片后 c-1 备注不丢（非受控 defaultValue）").toBe("备注一");
  await act(async () => { hostNode(renderer, "choice-sheet-done").props.onPress(); await flush(); });
  await act(async () => { noteEntries()[1].props.onPress(); await flush(); });
  expect(hostNode(renderer, "choice-note-sheet-input").props.defaultValue, "切换卡片后 c-2 备注不丢（非受控 defaultValue）").toBe("备注二");
  await unmount(renderer);
});
