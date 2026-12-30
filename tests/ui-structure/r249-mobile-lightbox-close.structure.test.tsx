import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Platform } from "react-native";
import * as ReactNative from "react-native";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { QaImageLightbox } from "../../client/qa/qa-image-lightbox";
import { resetQaImageCacheForTests } from "../../client/qa/qa-image";
import { QaCuratedFocusScreen } from "../../client/qa/qa-curated-focus";
import { ChatImageStrip } from "../../client/chat/image-strip";
import { QA_CONTROL_RPC_NAME, QA_IMAGE_READ_RPC_NAME, QA_TOPICS_METADATA_KEY, deriveReview, type QaDoc, type QaTopic } from "../../shared/qa-contract";
import { clearChoiceDraftsForAgent } from "../../client/choices/draft-store";

/**
 * R249 手机灯箱关闭按钮安全区 UI 结构回归（先红后绿）：
 *  - iPhone 原生紧凑：右上角关闭 top = 顶部安全区 + 12（默认 62+12=74pt，宿主 59 -> 71pt），
 *    layout 为 0/异常时绝不回落 0；Android 按 layout/StatusBar.currentHeight/36 兜底；
 *    ScrollView 原生上下对称安全内边距保证图片居中不被按钮遮挡；
 *    nativeMode && compact 时底部控制栏在 −/百分比/＋ 右侧新增 44×44 拇指关闭按钮；
 *  - Web/桌面：右上角保持 18/12，底部栏严格 3 键，原有内边距不变；
 *  - 真实入口：QaCuratedFocusScreen 透传 layout，ChatImageStrip 走原生默认安全区兜底并可直接关闭。
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "rgba(26, 26, 30, 0.063)",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { sm: 12, base: 14, lg: 16 },
} as any;
const URI = "data:image/png;base64,iVBORw0KGgo=";
const RN: any = ReactNative;
const CHAT_IMAGE_READ_RPC = "session-workbench.chat.message.image.read";
const IMAGE_OK = { ok: true, mime: "image/png", byteLength: 4, base64: "iVBORw0KGgo=" };

const byTestID = (root: any, testID: string) => root.findAll((n: any) => n.props?.testID === testID);
const one = (root: any, testID: string) => {
  const nodes = byTestID(root, testID);
  expect(nodes.length, `${testID} 应恰有一个/至少一个节点`).toBeGreaterThanOrEqual(1);
  return nodes[0]!;
};
const textOf = (node: any): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node.children ?? []).map(textOf).join("");
};
const flatStyle = (node: any): Record<string, any> => {
  const style = typeof node.props.style === "function" ? node.props.style({ pressed: false }) : node.props.style;
  if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean).map((item: any) => flatStyle({ props: { style: item } })));
  return style ?? {};
};
const flush = async (rounds = 32) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); };
const press = async (node: any) => {
  await act(async () => {
    await node.props.onPress();
    await flush(8);
  });
};
function installStatusBar(value: unknown): void {
  Object.defineProperty(RN, "StatusBar", { configurable: true, enumerable: true, writable: true, value });
}
function removeStatusBar(): void {
  try { delete RN.StatusBar; } catch { /* best effort */ }
}

beforeEach(() => {
  resetHarness();
  resetQaImageCacheForTests();
  clearChoiceDraftsForAgent("host-r249", "a1");
  Platform.OS = "web";
  removeStatusBar();
});
afterEach(() => {
  Platform.OS = "web";
  removeStatusBar();
  resetQaImageCacheForTests();
  vi.restoreAllMocks();
});

describe("R249 手机原生灯箱结构", () => {
  test("R249 结构：iOS/Android 原生紧凑右上角关闭 top≥70pt 完整避开安全区，底部控制栏仅原生紧凑出现 44×44 拇指关闭并可触发 onClose；原生内容上下对称留白", async () => {
    const compactScenarios = [
      { name: "iOS 默认（灵动岛兜底 62+12=74）", platform: "ios", compact: true, extra: {}, top: 74, pad: 126 },
      { name: "iOS 宿主 safeAreaInsets.top=59（59+12=71）", platform: "ios", compact: true, extra: { layout: { safeAreaInsets: { top: 59 } } }, top: 71, pad: 123 },
      { name: "iOS 宿主 layout top=0 必须回落 62（不回落 0）", platform: "ios", compact: true, extra: { layout: { safeAreaInsets: { top: 0 } } }, top: 74, pad: 126 },
      { name: "iOS 宿主 layout 异常值 NaN 回落 62", platform: "ios", compact: true, extra: { layout: { safeAreaInsets: { top: NaN } } }, top: 74, pad: 126 },
      { name: "iOS 显式 safeAreaTop=59 优先（59+12=71）", platform: "ios", compact: true, extra: { safeAreaTop: 59, layout: { safeAreaInsets: { top: 80 } } }, top: 71, pad: 123 },
      // R256 r2 MF-04: native compact single caption occupancy = captionBottom(34+44+16=94) + reserved caption height(>=28) = 122pt.
      { name: "Android 默认兜底 36+12=48", platform: "android", compact: true, extra: {}, top: 48, pad: 122 },
      { name: "Android 宿主 StatusBar.currentHeight=44（44+12=56）", platform: "android", compact: true, extra: { rnStatusBarHeight: 44 }, top: 56, pad: 122 },
      { name: "Android 显式 safeAreaTop=24（24+12=36）", platform: "android", compact: true, extra: { safeAreaTop: 24 }, top: 36, pad: 122 },
    ] as const;
    for (const s of compactScenarios) {
      removeStatusBar();
      if ("rnStatusBarHeight" in s.extra) installStatusBar({ currentHeight: (s.extra as any).rnStatusBarHeight });
      const onClose = vi.fn();
      const r = await renderStructure(h(QaImageLightbox, { uri: URI, alt: "R249 图", theme, compact: s.compact, platform: s.platform, onClose, ...(s.extra as any) } as any));
      try {
        const root = r.root;
        const closeFrame = flatStyle(one(root, "qa-image-lightbox-close"));
        expect(closeFrame.top, `${s.name}：右上角关闭 top`).toBe(s.top);
        if (s.platform === "ios") expect(closeFrame.top, `${s.name}：iPhone 关闭 top 必须 ≥70pt 避开状态栏`).toBeGreaterThanOrEqual(70);
        else expect(closeFrame.top, `${s.name}：Android 关闭 top 必须 ≥ 顶部安全区 36pt`).toBeGreaterThanOrEqual(36);
        expect([closeFrame.position, closeFrame.right, closeFrame.width, closeFrame.height]).toEqual(["absolute", 12, 44, 44]);
        const closeInner = one(root, "qa-image-preview-close");
        expect(closeInner.props.accessibilityLabel).toBe("关闭大图预览");
        expect(closeInner.props.hitSlop).toBe(8);
        expect([flatStyle(closeInner).width, flatStyle(closeInner).height]).toEqual([44, 44]);

        // 底部栏仍为 −/百分比/＋，其右侧紧接唯一一颗拇指关闭；桌面/Web 没有这颗按钮。
        expect(one(root, "qa-image-lightbox-controls").type).toBe("View");
        const controls = one(root, "qa-image-lightbox-controls");
        const controlButtons = controls.findAll((n: any) => n.type === "Pressable");
        expect(controlButtons.map((n: any) => n.props.testID)).toEqual([
          "qa-image-lightbox-zoom-out", "qa-image-lightbox-zoom-reset", "qa-image-lightbox-zoom-in", "qa-image-lightbox-bottom-close",
        ]);
        expect(byTestID(root, "qa-image-lightbox-bottom-close")).toHaveLength(1);
        const bottomClose = one(root, "qa-image-lightbox-bottom-close");
        expect(bottomClose.props.accessibilityRole).toBe("button");
        expect(bottomClose.props.accessibilityLabel).toBe("关闭");
        expect(typeof bottomClose.props.onPress).toBe("function");
        expect(textOf(bottomClose)).toBe("×");
        const bottomStyle = flatStyle(bottomClose);
        expect(bottomStyle.minWidth, `${s.name} 底部关闭宽 ≥44`).toBeGreaterThanOrEqual(44);
        expect(bottomStyle.minHeight, `${s.name} 底部关闭高 ≥44`).toBeGreaterThanOrEqual(44);
        expect(bottomStyle.marginLeft).toBe(4);
        // 与缩放栏同源视觉令牌：圆角 10、1px 边框、surface1 底、foreground 字。
        expect([bottomStyle.borderRadius, bottomStyle.borderWidth, bottomStyle.borderColor, bottomStyle.backgroundColor, bottomStyle.justifyContent, bottomStyle.alignItems])
          .toEqual([10, 1, theme.colors.border, theme.colors.surface1, "center", "center"]);
        expect(flatStyle(bottomClose.findAll((n: any) => n.type === "Text")[0]).color).toBe(theme.colors.foreground);
        // 底部栏仍避让 Home Indicator，原有 34pt 不下沉。
        expect(flatStyle(controls).bottom).toBe(34);

        // ScrollView 内容区上下对称留白：top=bottom=max(基础12, closeTop+44+8)，图片居中且不被上下按钮遮住。
        const scroll = one(root, "qa-image-lightbox-scroll");
        const contentStyle = scroll.props.contentContainerStyle;
        expect(contentStyle.paddingTop, `${s.name} paddingTop`).toBe(s.pad);
        expect(contentStyle.paddingBottom, `${s.name} paddingBottom 对称`).toBe(s.pad);

        // 拇指按钮真实复用 handleClose：触发 onClose，并保持 44×44/百分比/捏合属性原样。
        expect(scroll.props.minimumZoomScale).toBe(1);
        expect(scroll.props.maximumZoomScale).toBe(4);
        expect(scroll.props.pinchGestureEnabled).toBe(true);
        await press(bottomClose);
        expect(onClose, `${s.name} 底部关闭触发 onClose`).toHaveBeenCalledTimes(1);
        assertCleanStructure(r.toJSON());
      } finally {
        await unmountStructure(r);
        removeStatusBar();
      }
    }
  });

  test("R249 r2 S1：iOS 紧凑小安全区（safeAreaTop=0 或 layout.top=8）舞台上下留白同时覆盖顶部关闭与底栏占位，paddingBottom≥controlsBottom+44+8", async () => {
    for (const s of [
      { name: "显式 safeAreaTop=0", props: { safeAreaTop: 0 }, closeTop: 12 },
      { name: "layout.insets.top=8", props: { layout: { insets: { top: 8 } } }, closeTop: 20 },
    ] as const) {
      const r = await renderStructure(h(QaImageLightbox, {
        uri: URI, alt: "R249 小安全区", theme, compact: true, platform: "ios", onClose: vi.fn(), ...(s.props as any),
      } as any));
      try {
        const root = r.root;
        expect(flatStyle(one(root, "qa-image-lightbox-close")).top, `${s.name} 顶部关闭仍按显式/布局安全区定位`).toBe(s.closeTop);
        const controls = one(root, "qa-image-lightbox-controls");
        const controlsBottom = Number(flatStyle(controls).bottom);
        const controlHeight = 44;
        expect(controlsBottom, `${s.name} 底部控制栏仍避让 Home Indicator`).toBe(34);
        const controlsChromeOccupancy = controlsBottom + controlHeight + 8;
        expect(controlsChromeOccupancy, `${s.name} 底栏 chrome 占位 = 34 + 44 + 8 = 86pt`).toBe(86);
        const captionBottom = controlsBottom + controlHeight + 16;
        const bottomBarOccupancy = Math.max(controlsChromeOccupancy, captionBottom + 28);
        expect(captionBottom, `${s.name} caption 距底 = 34 + 44 + 16 = 94pt`).toBe(94);
        expect(bottomBarOccupancy, `${s.name} 含 caption 自身占位 max(86, 94+28) = 122pt`).toBe(122);
        const contentStyle = one(root, "qa-image-lightbox-scroll").props.contentContainerStyle;
        expect(contentStyle.paddingBottom, `${s.name} paddingBottom 不得低于底栏占位 86pt，避免舞台与 78pt 高底栏重叠`).toBeGreaterThanOrEqual(bottomBarOccupancy);
        expect(contentStyle.paddingTop, `${s.name} paddingTop 对称同步提升`).toBe(contentStyle.paddingBottom);
        expect([contentStyle.paddingTop, contentStyle.paddingBottom], `${s.name} 上下均为 max(12, closeTop+44+8, 含caption底栏占位122)=122pt`).toEqual([122, 122]);
        // 顶部关闭 44×44 仍有 8pt 余量：safeAreaTop=0 时 12+44+8=64、顶部关闭占位最高72，均小于含 caption 底栏占位 122。
        expect(Number(contentStyle.paddingTop), `${s.name} 仍不小于顶部关闭避让 ${s.closeTop + 44 + 8}`).toBeGreaterThanOrEqual(s.closeTop + 44 + 8);
        assertCleanStructure(r.toJSON());
      } finally {
        await unmountStructure(r);
      }
    }
  });

  test("R249 结构：原生常规（非紧凑）仍避让安全区并对称留白，但不渲染底部拇指关闭；右上角关闭触发 onClose", async () => {
    const close = vi.fn();
    const r = await renderStructure(h(QaImageLightbox, { uri: URI, alt: "R249 常规", theme, compact: false, platform: "ios", onClose: close } as any));
    try {
      const root = r.root;
      const frame = flatStyle(one(root, "qa-image-lightbox-close"));
      expect(frame.top).toBe(80);
      expect(frame.right).toBe(24);
      const scroll = one(root, "qa-image-lightbox-scroll");
      expect(scroll.props.contentContainerStyle.paddingTop).toBe(132);
      expect(scroll.props.contentContainerStyle.paddingBottom).toBe(132);
      expect(byTestID(root, "qa-image-lightbox-bottom-close")).toHaveLength(0);
      const controlButtons = one(root, "qa-image-lightbox-controls").findAll((n: any) => n.type === "Pressable");
      expect(controlButtons.map((n: any) => n.props.testID)).toEqual([
        "qa-image-lightbox-zoom-out", "qa-image-lightbox-zoom-reset", "qa-image-lightbox-zoom-in",
      ]);
      await press(one(root, "qa-image-preview-close"));
      expect(close).toHaveBeenCalledTimes(1);
      assertCleanStructure(r.toJSON());
    } finally {
      await unmountStructure(r);
    }
  });

  test("R249 结构：桌面/Web 零回归——关闭保持 18px（Web 紧凑 12px），底部栏严格 3 键无拇指关闭，caption 自身占位纳入 MF-04 底部 padding", async () => {
    for (const s of [
      // R256 r2 MF-04: Web bottom padding also reserves the caption's own line height + spacing (desktop 24+40+14+28=106, compact 16+44+16+28=104).
      { name: "桌面/Web 常规", platform: "web", compact: false, top: 18, right: 24, controlsBottom: 24, padTop: 24, padBottom: 106 },
      { name: "Web 紧凑", platform: "web", compact: true, top: 12, right: 12, controlsBottom: 16, padTop: 12, padBottom: 104 },
      { name: "desktop 显式平台", platform: "desktop", compact: false, top: 18, right: 24, controlsBottom: 24, padTop: 24, padBottom: 106 },
    ] as const) {
      const onClose = vi.fn();
      const r = await renderStructure(h(QaImageLightbox, { uri: URI, alt: "R249 Web", theme, compact: s.compact, platform: s.platform, onClose, layout: { safeAreaInsets: { top: 59 } } } as any));
      try {
        const root = r.root;
        const frame = flatStyle(one(root, "qa-image-lightbox-close"));
        expect([frame.top, frame.right], `${s.name} 右上角关闭位置`).toEqual([s.top, s.right]);
        expect(byTestID(root, "qa-image-lightbox-bottom-close"), `${s.name} 不得出现底部关闭`).toHaveLength(0);
        const controls = one(root, "qa-image-lightbox-controls");
        expect(flatStyle(controls).bottom).toBe(s.controlsBottom);
        const controlButtons = controls.findAll((n: any) => n.type === "Pressable");
        expect(controlButtons.map((n: any) => n.props.testID), `${s.name} 底部严格保持 −/100%/＋ 三键`).toEqual([
          "qa-image-lightbox-zoom-out", "qa-image-lightbox-zoom-reset", "qa-image-lightbox-zoom-in",
        ]);
        const contentStyle = one(root, "qa-image-lightbox-scroll").props.contentContainerStyle;
        expect([contentStyle.paddingTop, contentStyle.paddingBottom], `${s.name} 原内边距不变`).toEqual([s.padTop, s.padBottom]);
        await press(one(root, "qa-image-preview-close"));
        expect(onClose).toHaveBeenCalledTimes(1);
        assertCleanStructure(r.toJSON());
      } finally {
        await unmountStructure(r);
      }
    }
  });
});

/** 与 R192 相同的最小权威 QA 文档夹具，供真实 QaCuratedFocusScreen 渲染读取。 */
const NOW = Date.now();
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

describe("R249 真实入口接线", () => {
  test("R249 入口 qa-curated-focus：真实 QaCuratedFocusScreen 打开原生图片灯箱时透传 layout.safeAreaInsets.top=59，右上角关闭 59+12=71pt 且底部拇指关闭可关闭预览", async () => {
    Platform.OS = "ios";
    const t = topic(1, { title: "R249 灯箱入口", turnIds: ["t-r249"], lastAssistantTurnId: "t-r249" });
    harness.clientState.agents = [{
      id: "a1", workspaceId: "w1", title: "会话", status: "idle",
      metadata: { [QA_TOPICS_METADATA_KEY]: qaDoc([t]) },
    }] as any;
    harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
      if (input?.action === "get_topic") {
        return {
          ok: true, topicMeta: t, nextCursor: null, source: "archive", contextComplete: true,
          rounds: [{ turnId: "t-r249", blocks: [
            { kind: "text", role: "assistant", text: "请看大图" },
            { kind: "image", role: "assistant", imgRef: "img:r249:1:0", alt: "R249 流程图", fileName: "r249.png", mimeType: "image/png", size: 4 },
          ] }],
        };
      }
      return { ok: true };
    };
    harness.rpcImpls[QA_IMAGE_READ_RPC_NAME] = async () => IMAGE_OK;
    const host = { id: "host-r249", label: "Host R249" } as any;
    const layout = { compact: true, platform: "ios", width: 390, height: 844, safeAreaInsets: { top: 59 } };
    const r = await renderStructure(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout, host,
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
    } as any));
    try {
      await act(async () => { await flush(40); });
      const thumb = byTestID(r.root, "qa-image-t-r249-1").find((n: any) => typeof n.props?.onPress === "function");
      expect(thumb, "真实问答专注页应完成图片缩略图加载并渲染可点入口").toBeTruthy();
      expect(harness.rpcCalls.some(c => c.name === QA_IMAGE_READ_RPC_NAME)).toBe(true);
      await press(thumb);
      expect(byTestID(r.root, "qa-image-lightbox").length).toBe(1);
      const frame = flatStyle(one(r.root, "qa-image-lightbox-close"));
      expect(frame.top, "QaCuratedFocusScreen 透传 layout 后关闭按钮应为 59+12=71pt").toBe(71);
      expect(flatStyle(one(r.root, "qa-image-lightbox-close")).right).toBe(12);
      const scroll = one(r.root, "qa-image-lightbox-scroll");
      expect(scroll.props.contentContainerStyle.paddingTop).toBe(123);
      expect(scroll.props.contentContainerStyle.paddingBottom).toBe(123);
      const bottomClose = one(r.root, "qa-image-lightbox-bottom-close");
      expect(bottomClose.props.accessibilityLabel).toBe("关闭");
      expect(flatStyle(bottomClose).minWidth).toBeGreaterThanOrEqual(44);
      expect(flatStyle(bottomClose).minHeight).toBeGreaterThanOrEqual(44);
      await press(bottomClose);
      expect(byTestID(r.root, "qa-image-lightbox").length, "点击底部关闭应撤销预览").toBe(0);
    } finally {
      await unmountStructure(r);
    }
  });

  test("R249 入口 chat/image-strip：聊天附图条原生紧凑打开真实 QaImageLightbox 无需改接口，默认兜底 62+12=74pt 并显示可关闭预览的底部拇指按钮", async () => {
    Platform.OS = "ios";
    harness.rpcImpls[CHAT_IMAGE_READ_RPC] = async () => IMAGE_OK;
    const r = await renderStructure(h(ChatImageStrip, {
      agentId: "a-ios", messageId: "m-r249", hostId: "host-r249", theme, text: "[设计稿](C:/repo/design.png)",
    } as any));
    try {
      await act(async () => { await flush(32); });
      const tile = byTestID(r.root, "chat-image-strip-item-0").find((n: any) => typeof n.props?.onPress === "function");
      expect(tile, "聊天附图条应加载出可点缩略图").toBeTruthy();
      expect(harness.rpcCalls.some(c => c.name === CHAT_IMAGE_READ_RPC)).toBe(true);
      await press(tile);
      expect(byTestID(r.root, "qa-image-lightbox").length).toBe(1);
      const frame = flatStyle(one(r.root, "qa-image-lightbox-close"));
      expect(frame.top, "聊天附图条入口走原生默认兜底 62+12=74pt").toBe(74);
      expect(frame.right).toBe(12);
      const scroll = one(r.root, "qa-image-lightbox-scroll");
      expect(scroll.props.contentContainerStyle.paddingTop).toBe(126);
      expect(scroll.props.contentContainerStyle.paddingBottom).toBe(126);
      const bottomClose = one(r.root, "qa-image-lightbox-bottom-close");
      expect(bottomClose.props.accessibilityLabel).toBe("关闭");
      expect(flatStyle(bottomClose).minWidth).toBeGreaterThanOrEqual(44);
      expect(flatStyle(bottomClose).minHeight).toBeGreaterThanOrEqual(44);
      await press(bottomClose);
      expect(byTestID(r.root, "qa-image-lightbox").length, "聊天附图条底部关闭应撤销预览").toBe(0);
    } finally {
      await unmountStructure(r);
    }
  });
});
