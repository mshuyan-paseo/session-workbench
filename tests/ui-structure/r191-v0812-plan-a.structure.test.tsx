import { act, create } from "react-test-renderer";
import { createElement as h } from "react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { Platform } from "react-native";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { QaCuratedFocusScreen } from "../../client/qa/qa-curated-focus";
import { QaImageBar } from "../../client/qa/image-attach/index.ts";
import { QA_CONTROL_RPC_NAME, deriveReview, type QaDoc, type QaTopic } from "../../shared/qa-contract";
import { CHOICES_METADATA_KEY, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices";
import { clearChoiceDraftsForAgent } from "../../client/choices/draft-store";
// @ts-ignore -- shared plain ESM theme fixture.
import { lightTheme as theme, darkTheme } from "../host-theme.mjs";

/**
 * R191 → v0.8.12 Plan A bottom bar structure (red baseline before production implementation).
 *  - web picker is a light surface0 icon button inside the SAME bordered composer box as TextInput;
 *  - pure unread row = [✓ 已读(width 64)] [composer box] [发送]; pending cards hide ✓已读 entirely;
 *  - thumbnail strip exists only with images, compact 48px; zero images renders no placeholder View;
 *  - native MobileQaImagePicker HtmlFrame uses surface0/foregroundMuted, 40x40 hit area;
 *  - v0.8.13 R191 native iOS keyboard: Paseo's real keyboard mechanism is not exposed to plugin screens,
 *    so production plugin UI uses the public RN Keyboard events and applies the real height to the fixed
 *    bottom composer. It must never delegate to an inert KeyboardAvoidingView double again.
 */

const NOW = Date.now();
const TTL = 600_000;

function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title: over.title ?? `事项 ${seq}`, createdAt: NOW - 5000 + seq, updatedAt: NOW - 1000 + seq,
    settledAt: null, revision: 1, unreadAssistant: true, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`],
    lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over,
  } as QaTopic;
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

function card(id: string): StoredChoiceCard {
  return {
    cardId: id, inputKey: `k-${id}`, title: `卡片 ${id}`, hint: "请确认", mode: "single", allowNote: true,
    groups: [], items: [{ id: "x", label: "选项 X", defaultChecked: true }, { id: "y", label: "选项 Y" }],
    actions: [{ id: "confirm", label: "确认发送", kind: "primary", submitsSelections: true }],
    createdAt: NOW, expiresAt: NOW + TTL, submission: null, resolved: null,
  } as StoredChoiceCard;
}

function choicesDoc(cards: StoredChoiceCard[]): ChoicesDoc {
  return { version: 1, agentId: "a1", nextSeq: cards.length + 1, archivedAt: null, updatedAt: NOW, cards: Object.fromEntries(cards.map(c => [c.cardId, c])) };
}

function setAgent(metadata: Record<string, unknown>) {
  harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata }] as any;
}

const flush = async (rounds = 12) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); };
const hostNode = (renderer: any, testID: string) =>
  renderer.root.findAll((n: any) => n.props?.testID === testID && typeof n.type === "string")[0];
const flatStyle = (style: any): Record<string, any> => {
  if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean).map(flatStyle));
  if (typeof style === "function") return flatStyle(style({ pressed: false }));
  return style ?? {};
};

function rpcFor(topics: QaTopic[]) {
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      const t = topics.find(item => item.topicId === input.topicId) ?? topics[0];
      return {
        ok: true, topicMeta: t, nextCursor: null, source: "archive", contextComplete: true,
        rounds: [{ turnId: `t-${t.topicId}`, blocks: [{ kind: "text", role: "assistant", text: `正文 ${t.topicId}` }] }],
      };
    }
    return { ok: true };
  };
}

async function mountScreen(options: { layout?: any; runtime?: any; createNodeMock?: (element: any) => any } = {}) {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  let renderer!: any;
  await act(async () => {
    renderer = create(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: options.layout ?? { compact: true, platform: "web" },
      host: { id: "host-v0812", label: "Host V0812" },
      navigation: { openAgent: () => {}, openWorkspace: () => {} }, openScreen: () => {},
      ...(options.runtime ? { keyboardInsetRuntime: options.runtime } : {}),
    } as any), options.createNodeMock ? { createNodeMock: options.createNodeMock } : undefined);
  });
  await act(async () => { await flush(); });
  return renderer;
}

beforeEach(() => {
  resetHarness();
  clearChoiceDraftsForAgent("host-v0812", "a1");
  Platform.OS = "web";
});
afterEach(() => { Platform.OS = "web"; });

test("V0812-PLANA-1 纯问答未读 390 手机宽主行：[✓ 已读(64)] [同边框盒 picker+输入] [发送]，缩略图区不存在", async () => {
  Platform.OS = "web";
  const t1 = topic(1, { title: "纯问答未读" });
  setAgent({ "session-workbench-qa": qaDoc([t1]) });
  rpcFor([t1]);
  const renderer = await mountScreen();
  try {
    const row = hostNode(renderer, "qa-focus-followup-row");
    expect(row).toBeTruthy();
    const rowStyle = flatStyle(row.props.style);
    expect(rowStyle.flexDirection).toBe("row");
    expect(rowStyle.flexWrap ?? "nowrap").toBe("nowrap");
    const childIds = (row.children as any[]).filter(c => c && typeof c === "object").map(c => c.props?.testID);
    expect(childIds).toEqual(["qa-mark-read", "qa-followup-composer-box", "qa-followup-send"]);

    const markRead = hostNode(renderer, "qa-mark-read");
    const markStyle = flatStyle(markRead.props.style);
    expect(markStyle.width).toBe(64);
    expect(markStyle.minWidth ?? markStyle.width).toBe(64);
    expect(markStyle.minHeight ?? markStyle.height).toBeGreaterThanOrEqual(44);
    expect(markStyle.flexShrink).toBe(0);
    const markText = markRead.findAll((n: any) => n.type === "Text")[0];
    expect(markText.props.numberOfLines).toBe(1);

    const composer = hostNode(renderer, "qa-followup-composer-box");
    const cStyle = flatStyle(composer.props.style);
    expect(cStyle.flexDirection).toBe("row");
    expect(cStyle.alignItems).toBe("flex-end");
    expect(cStyle.borderRadius).toBe(12);
    expect(cStyle.borderWidth).toBe(1);
    expect(cStyle.borderColor).toBe(theme.colors.border);
    expect(cStyle.backgroundColor).toBe(theme.colors.surface0);
    expect(cStyle.minWidth).toBe(0);
    const cChildIds = composer.findAll((n: any) => typeof n.type === "string" && typeof n.props?.testID === "string" && n.props.testID !== "qa-followup-composer-box").map((n: any) => n.props.testID);
    expect(cChildIds).toEqual(["qa-image-add-button", "qa-followup-input"]);

    const picker = hostNode(renderer, "qa-image-add-button");
    const pStyle = flatStyle(picker.props.style);
    expect(picker.props.accessibilityLabel).toBe("添加图片");
    expect(pStyle.width).toBeGreaterThanOrEqual(40);
    expect(pStyle.height).toBeGreaterThanOrEqual(40);
    expect(pStyle.backgroundColor).toBe(theme.colors.surface0);
    expect(pStyle.backgroundColor).not.toBe(theme.colors.accent);
    expect(pStyle.backgroundColor).not.toBe("#20744A");
    expect(pStyle.flexShrink).toBe(0);
    // 浅灰细线图标：未选图时 foregroundMuted，而非深色底上的白色 accentForeground。
    const iconNode = picker.findAll((n: any) => n.props?.name === "ImagePlus" || n.props?.icon === "ImagePlus")[0];
    if (iconNode) expect(iconNode.props.color).toBe(theme.colors.foregroundMuted);

    const input = hostNode(renderer, "qa-followup-input");
    const iStyle = flatStyle(input.props.style);
    expect(iStyle.flex).toBe(1);
    expect(iStyle.minWidth).toBe(0);
    expect(iStyle.borderWidth ?? 0).toBe(0);
    expect(iStyle.backgroundColor === "transparent" || iStyle.backgroundColor === theme.colors.surface0).toBe(true);

    expect(hostNode(renderer, "qa-focus-error")).toBeFalsy();
    expect(renderer.root.findAll((n: any) => n.props?.testID === "qa-image-thumb-scroll" && typeof n.type === "string")).toHaveLength(0);
    expect(renderer.root.findAll((n: any) => n.props?.testID === "qa-image-attach-bar" && typeof n.type === "string")).toHaveLength(0);
    expect(JSON.stringify(renderer.toJSON())).not.toContain("已取消选择图片");
  } finally {
    await act(async () => { renderer.unmount(); });
  }
});

test("V0812-PLANA-2 有待处理卡片时隐藏 ✓已读（即使同屏另有纯未读）；主行仅 composer box + 发送", async () => {
  Platform.OS = "web";
  const c1 = card("c-1");
  const t1 = topic(1, { title: "纯未读陪跑" });
  const t2 = topic(2, {
    title: "有待处理卡", unreadAssistant: true, awaiting: { cardIds: ["c-1"], expiresAt: NOW + TTL },
    cardBindings: [{ cardId: "c-1", callId: "call-1", turnId: "t-2", attachedAt: NOW }],
  });
  setAgent({ "session-workbench-qa": qaDoc([t1, t2]), [CHOICES_METADATA_KEY]: choicesDoc([c1]) });
  rpcFor([t1, t2]);
  const renderer = await mountScreen();
  try {
    expect(hostNode(renderer, "qa-mark-read")).toBeFalsy();
    const row = hostNode(renderer, "qa-focus-followup-row");
    const childIds = (row.children as any[]).filter(c => c && typeof c === "object").map(c => c.props?.testID);
    expect(childIds).toEqual(["qa-followup-composer-box", "qa-followup-send"]);
    expect(hostNode(renderer, "qa-focus-card-c-1")).toBeTruthy();
  } finally {
    await act(async () => { renderer.unmount(); });
  }
});

test("V0812-PLANA-3 QaImageBar(showPicker=false)：0 图与无提示时不渲染任何占位 View；有图时仅渲染紧凑 48px 横向缩略图条", async () => {
  const emptyController: any = { items: [], notice: null, frameToken: "t", remove: () => {}, clear: () => {}, pickFiles: async () => {}, addFiles: async () => ({}), acceptFrameMessage: () => {}, handleFrameError: () => {} };
  const empty = await renderStructure(h(QaImageBar, { images: emptyController, theme, compact: true, showPicker: false } as any));
  try {
    expect(empty.toJSON()).toBe(null);
  } finally { await unmountStructure(empty); }

  const items = [
    { id: "id-a", fileName: "a.png", mimeType: "image/png", data: "U0VDUkVUX0lNQUdFX0RBVEFfQQ==", byteLength: 17, jsonBytes: 70 },
    { id: "id-b", fileName: "b.jpg", mimeType: "image/jpeg", data: "U0VDUkVUX0lNQUdFX0RBVEFfQg==", byteLength: 17, jsonBytes: 70 },
  ];
  const filled: any = { ...emptyController, items };
  const bar = await renderStructure(h(QaImageBar, { images: filled, theme, compact: true, showPicker: false } as any));
  try {
    const root = bar.root;
    expect(root.findAll((n: any) => n.props?.testID === "qa-image-add-button" && typeof n.type === "string")).toHaveLength(0);
    const scroll = root.findAll((n: any) => n.props?.testID === "qa-image-thumb-scroll" && typeof n.type === "string")[0];
    expect(scroll).toBeTruthy();
    expect(scroll.props.horizontal).toBe(true);
    const sStyle = flatStyle(scroll.props.style);
    expect(sStyle.height).toBe(48);
    expect(sStyle.flexGrow).toBe(0);
    const wrap = root.findAll((n: any) => n.props?.testID === "qa-image-attach-bar" && typeof n.type === "string")[0];
    expect(flatStyle(wrap.props.style).height ?? "auto").not.toBe(48 + 44);
    for (const item of items) {
      const thumb = root.findAll((n: any) => n.props?.testID === `qa-image-thumb-${item.id}` && typeof n.type === "string")[0];
      expect(thumb).toBeTruthy();
      expect(flatStyle(thumb.props.style).width).toBe(48);
      expect(flatStyle(thumb.props.style).height).toBe(48);
      const remove = root.findAll((n: any) => n.props?.testID === `qa-image-remove-${item.id}` && typeof n.type === "string")[0];
      expect(remove.props.accessibilityLabel).toBe(`移除图片：${item.fileName}`);
      const rStyle = flatStyle(remove.props.style);
      expect(rStyle.width ?? rStyle.minWidth).toBeGreaterThanOrEqual(40);
      expect(rStyle.height ?? rStyle.minHeight).toBeGreaterThanOrEqual(40);
    }
  } finally { await unmountStructure(bar); }
});

test("V0813-NATIVE-KB-1 iOS 生产入口：MobileQaImagePicker 40x40 HtmlFrame 保持，不再用 KeyboardAvoidingView；真实 Keyboard 事件按高度驱动根 paddingBottom，收起归零", async () => {
  Platform.OS = "ios";
  const t1 = topic(1, { title: "iOS 键盘" });
  setAgent({ "session-workbench-qa": qaDoc([t1]) });
  rpcFor([t1]);
  const listeners = new Map<string, Set<(event: any) => void>>();
  const keyboard = {
    addListener(name: string, fn: (event: any) => void) {
      let set = listeners.get(name); if (!set) { set = new Set(); listeners.set(name, set); }
      set.add(fn); return { remove() { set!.delete(fn); } };
    },
    emit(name: string, event: any) { for (const fn of [...(listeners.get(name) ?? [])]) fn(event); },
  };
  // Paseo host BottomSafeAreaInset already reserves the 34px home-indicator inset below the plugin surface.
  // The plugin measures its own root bottom in window coordinates and subtracts that inset exactly once.
  const containerRect = { x: 0, y: 0, width: 390, height: 810 };
  const renderer = await mountScreen({
    layout: { compact: true, platform: "ios" },
    runtime: { platform: "ios", keyboard, windowObject: null, windowHeight: 844, screenHeight: 844 },
    createNodeMock: (element: any) => {
      if (element?.props?.testID === "qa-focus-screen") {
        return { measureInWindow: (cb: (x: number, y: number, w: number, h: number) => void) => cb(containerRect.x, containerRect.y, containerRect.width, containerRect.height) };
      }
      if (element?.props?.testID === "qa-focus-scroll") return { scrollTo() {}, scrollToEnd() {} };
      return {};
    },
  });
  try {
    expect(hostNode(renderer, "qa-image-add-button")).toBeFalsy();
    const frame = hostNode(renderer, "qa-image-picker-frame");
    expect(frame).toBeTruthy();
    expect(frame.props.height).toBe(40);
    expect(frame.props.autoHeight).toBe(false);
    expect(frame.props.scrollEnabled).toBe(false);
    expect(frame.props.html).toContain(`background:${theme.colors.surface0}`);
    expect(frame.props.html).toContain(`color:${theme.colors.foregroundMuted}`);
    expect(frame.props.html).not.toContain(`background:${theme.colors.accent}`);
    expect(frame.props.html).not.toContain(`color:${theme.colors.accentForeground}`);
    expect(frame.props.html).toContain("width:40px;height:40px");
    const pickerWrap = frame.parent;
    expect(pickerWrap).toBeTruthy();
    const wStyle = flatStyle((pickerWrap as any).props?.style);
    expect(wStyle.width).toBe(40);
    expect(wStyle.height).toBe(40);
    const composer = hostNode(renderer, "qa-followup-composer-box");
    expect(composer.findAll((n: any) => n.props?.testID === "qa-image-picker-frame" && typeof n.type === "string")).toHaveLength(1);

    expect(renderer.root.findAll((n: any) => n.type === "KeyboardAvoidingView" || n.props?.testID === "qa-focus-keyboard-avoider")).toHaveLength(0);
    const root = hostNode(renderer, "qa-focus-screen");
    const padding = () => Number(flatStyle(root.props.style).paddingBottom ?? 0);
    const rootLayout = root.props.onLayout;
    await act(async () => { rootLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 810 } } }); });
    expect(padding()).toBe(0);
    await act(async () => { keyboard.emit("keyboardWillShow", { endCoordinates: { height: 336, screenY: 508 } }); });
    expect(padding(), "336px keyboard minus 34px host safe area already below plugin = 302px real lift").toBe(302);
    await act(async () => { keyboard.emit("keyboardDidShow", { endCoordinates: { height: 336, screenY: 508 } }); });
    expect(padding(), "didShow after willShow must remain the same real lift, never doubled").toBe(302);
    await act(async () => { keyboard.emit("keyboardWillChangeFrame", { endCoordinates: { height: 380, screenY: 464 } }); });
    expect(padding(), "keyboard frame growth tracks real height 380 - 34 = 346").toBe(346);
    await act(async () => { keyboard.emit("keyboardWillHide", { endCoordinates: { height: 0, screenY: 844 } }); });
    expect(padding(), "hide clears the entire inset immediately").toBe(0);
  } finally {
    await act(async () => { renderer.unmount(); });
  }
});

test("V0813-NATIVE-KB-2 iOS 生产路径：screenHeight=0 时真实 Keyboard 336px 仍生效；实测底边仍被覆盖绝不误清零；只有宿主真实收缩才让位", async () => {
  Platform.OS = "ios"; // 与真机一致：不是 web visualViewport，也不经任何 KeyboardAvoidingView 互斥旁路
  const t1 = topic(1, { title: "iOS hook 防误清零" });
  setAgent({ "session-workbench-qa": qaDoc([t1]) });
  rpcFor([t1]);
  const listeners = new Map<string, Set<(event: any) => void>>();
  const keyboard = {
    addListener(name: string, fn: (event: any) => void) {
      let set = listeners.get(name); if (!set) { set = new Set(); listeners.set(name, set); }
      set.add(fn); return { remove() { set!.delete(fn); } };
    },
    emit(name: string, event: any) { for (const fn of [...(listeners.get(name) ?? [])]) fn(event); },
  };
  // 外层 SafeAreaView 留 34px：容器 y=0 height=810 → measureInWindow bottom=810，窗口 844。
  let containerRect = { x: 0, y: 0, width: 390, height: 810 };
  const renderer = await mountScreen({
    layout: { compact: true, platform: "ios" },
    runtime: { platform: "ios", keyboard, windowObject: null, windowHeight: 844, screenHeight: 0 },
    createNodeMock: (element: any) => {
      if (element?.props?.testID === "qa-focus-screen") {
        return { measureInWindow: (cb: (x: number, y: number, w: number, h: number) => void) => cb(containerRect.x, containerRect.y, containerRect.width, containerRect.height) };
      }
      if (element?.props?.testID === "qa-focus-scroll") return { scrollTo() {}, scrollToEnd() {} };
      return {};
    },
  });
  try {
    const root = hostNode(renderer, "qa-focus-screen");
    const padding = () => Number(flatStyle(root.props.style).paddingBottom ?? 0);
    await act(async () => { root.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 810 } } }); });
    // screenHeight 运行时为 0（Bug 1）：event height=336/screenY=508 仍必须得到有效遮挡；safeArea 实测 34 → 302。
    await act(async () => { keyboard.emit("keyboardWillShow", { endCoordinates: { height: 336, screenY: 508 } }); });
    expect(padding(), "screenHeight=0 不得归零键盘高度；34px 安全区只扣一次 → 302").toBe(302);
    // Bug 2：模拟根 padding 反作用导致 onLayout 回读表观收缩到 508，但 measureInWindow 实测底边仍在 810（键盘顶 508 之下）。
    await act(async () => { root.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 508 } } }); });
    expect(padding(), "实测底边 810 仍被键盘覆盖时，表观收缩绝不误判 alreadyAdjusted，paddingBottom 不得被清 0").toBe(302);
    // 真实系统收缩：外层容器底边确实上移到 508（键盘顶部）。此时才允许让位 padding=0，避免双倍顶起。
    containerRect = { x: 0, y: 0, width: 390, height: 508 };
    await act(async () => { keyboard.emit("keyboardDidShow", { endCoordinates: { height: 336, screenY: 508 } }); });
    expect(padding(), "真实系统已收缩到键盘顶部以上才 alreadyAdjusted 归零").toBe(0);
    await act(async () => { keyboard.emit("keyboardWillHide", { endCoordinates: { height: 0, screenY: 844 } }); });
    expect(padding()).toBe(0);
  } finally {
    await act(async () => { renderer.unmount(); });
  }
});
