import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import contribute from "../../index.client";
import { registerNativeSurfaces } from "../../client/annotations/native.tsx";

/**
 * R204 v0.8.19 剥离回归（R1-O-02 澄清）：锁定的是已退役的“原位接管/拆分 Markdown”实现，
 * 不是禁止后续独立需求。R208 起主聊天新增并列的下方附图条（独立 RPC + 完整原文交宿主后加
 * 兄弟组件），因此本测试明确分开：
 *  - Web 永不注册被撤出的 chat-local-images renderer/transformer；不复活旧位置 RPC；
 *  - native 仍把含 ![本地图](C:/...) 的整条原文一次性交给宿主 <Markdown>，不产生旧的
 *    chat-rich-markdown/旧原位缩略段；R208 的独立 strip 属于正文兄弟而非旧原位实现；
 *  - 已撤出的旧位置取图 RPC 即使替身提供成功响应也绝不调用。
 */

const REMOVED_CHAT_IMAGE_RPC = "session-workbench.chat.timeline.image.read";
const theme = {
  colors: {
    surface0: "#000", surface1: "#111", surface2: "#222", foreground: "#fff", foregroundMuted: "#aaa",
    accent: "#0af", accentForeground: "#000", border: "#444", statusSuccess: "#0c0", statusWarning: "#fc0", statusDanger: "#f00",
  },
  fontSize: { base: 14, sm: 12 },
} as any;

beforeEach(() => {
  resetHarness();
  harness.rpcImpls[REMOVED_CHAT_IMAGE_RPC] = async () => ({
    ok: true, mime: "image/png", byteLength: 4, base64: "iVBORw0KGgo=",
  });
});

test("R204/R256 旧原位接管实现退役回归（R1-O-02）：旧 chat-local-images 永不注册/旧位置 RPC 永不调用；合法 ![大图] 由共享 ChatAssistantBody 全宽渲染，纯链接独立附图条仅作正文兄弟", async () => {
  const webRenderers: any[] = [];
  const webTransformers: any[] = [];
  const cleanupWeb = contribute({
    addComposerPillItem: () => () => {},
    addAttachmentSource: () => () => {},
    addScreen: () => () => {},
    addCommandCenterItem: () => () => {},
    addAction: () => () => {},
    addKeybinding: () => () => {},
    addSlashCommand: () => () => {},
    addTimelineRenderer: (def: any) => { webRenderers.push(def); return () => {}; },
    addTimelineTransformer: (def: any) => { webTransformers.push(def); return () => {}; },
    rpc: async () => ({}),
    subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
    composers: () => [],
  } as any);

  let nativeRenderer: any;
  const cleanupNative = registerNativeSurfaces({
    addScreen: () => () => {},
    addCommandCenterItem: () => () => {},
    addTimelineRenderer: (def: any) => { nativeRenderer = def; return () => {}; },
    addTimelineTransformer: () => () => {},
    rpc: async () => ({}),
  } as any, {
    editor: { openEditor: () => {}, closeEditor: () => {}, getEditing: () => null },
    registry: {
      get: () => ({
        revision: 0,
        subscribe: () => () => {},
        retain: () => () => {},
        load: async () => {},
        store: { drafts: () => [] },
      }),
    },
  } as any);

  const text = [
    "主聊天说明文字",
    "![本地设计稿](C:/repo/design.png)",
    "`![行内伪图](C:/repo/inline.png)` 与远程图 ![remote](https://example.com/r.png) 均保持原文",
    "[纯链接设计稿](C:/repo/link.png)",
  ].join("\n\n");
  // Keep R208 strip in its stable loading state so this structural assertion does not depend on image bytes.
  harness.rpcImpls["session-workbench.chat.message.image.read"] = () => new Promise(() => {});
  harness.clientState.agents = [{ id: "a1", workspaceId: "w1" } as any];
  const renderer = await renderStructure(h(nativeRenderer.Component, {
    agentId: "a1",
    host: { id: "h1", label: "H1" },
    theme,
    layout: { compact: false, platform: "web" },
    timestamp: new Date(),
    item: { type: "plugin", kind: "chat-annotations", version: 1, data: { messageId: "m-strip", text } },
  }));
  try {
    const markdowns = renderer.root.findAll((n: any) => n.type === "Markdown");
    const markdownText = markdowns.map((n: any) => n.props.children).join("");
    const testIDs = renderer.root.findAll((n: any) => typeof n.props?.testID === "string").map((n: any) => n.props.testID);
    const r208Strip = renderer.root.findAll((n: any) => n.type === "ScrollView" && n.props?.testID === "chat-image-strip");
    const inlineImages = testIDs.filter(id => id.startsWith("chat-inline-image-"));
    expect({
      // 既有已答卡片 choices renderer/transformer 必须保留；这里只锁定已撤出的旧原位接管名。
      chatLocalImageRenderers: webRenderers.map(def => `${def.kind}@${def.version}`).filter(kind => kind.includes("chat-local-images")),
      chatLocalImageTransformers: webTransformers.map(def => def.id).filter(id => typeof id === "string" && id.includes("chat-local-images")),
      r208IndependentRegistration: [
        ...webRenderers.map(def => `${def.kind}@${def.version}`).filter(kind => kind === "chat-image-strip@1"),
        ...webTransformers.map(def => def.id).filter(id => id === "chat-image-strip"),
      ],
      markdownCount: markdowns.length,
      // R256 / REQ-124: the legal local inline image is split out for the shared clickable full-width renderer;
      // code/remote Markdown stays untouched and the pure local link stays in Markdown for the strip.
      nonInlineMarkdownPreserved: markdownText.includes("主聊天说明文字") && markdownText.includes("`![行内伪图](C:/repo/inline.png)` 与远程图 ![remote](https://example.com/r.png) 均保持原文") && markdownText.includes("[纯链接设计稿](C:/repo/link.png)") && !markdownText.includes("![本地设计稿]"),
      inlineBigImageCount: inlineImages.filter(id => ["chat-inline-image-0", "chat-inline-image-loading-0", "chat-inline-image-error-0"].includes(id)).length,
      legacyInPlaceTestIDs: testIDs.filter(id => id.startsWith("chat-rich-markdown-") || id.startsWith("chat-timeline-image-") || id === "chat-image"),
      r208IndependentSiblingCount: r208Strip.length,
      removedChatImageRpcCalls: harness.rpcCalls.filter(call => call.name === REMOVED_CHAT_IMAGE_RPC),
    }).toEqual({
      chatLocalImageRenderers: [],
      chatLocalImageTransformers: [],
      r208IndependentRegistration: ["chat-image-strip@1", "chat-image-strip"],
      markdownCount: 2,
      nonInlineMarkdownPreserved: true,
      inlineBigImageCount: 1,
      legacyInPlaceTestIDs: [],
      r208IndependentSiblingCount: 1,
      removedChatImageRpcCalls: [],
    });
  } finally {
    await unmountStructure(renderer);
    cleanupNative();
    cleanupWeb();
  }
});
