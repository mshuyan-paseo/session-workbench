import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import contribute from "../../index.client";
import { registerNativeSurfaces } from "../../client/annotations/native.tsx";

/**
 * R204 v0.8.19 剥离回归：主聊天不再接管本地图语法。
 *  - Web 统一入口不注册用于主聊天本地图的 timeline renderer/transformer；
 *  - native Message 把含 ![本地图](C:/...) 的整条原文一次性交给宿主 <Markdown>，不产生缩略图 wrapper；
 *  - 不调用已撤出的位置取图 RPC（即使测试替身提供成功响应也不得触发）。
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

test("R204 v0.8.19 剥离回归：主聊天含本地图语法整条原文交宿主 Markdown，不注册本地图接管、不渲染缩略图、不发任何取图 RPC", async () => {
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
  ].join("\n\n");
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
    const testIDs = renderer.root.findAll((n: any) => typeof n.props?.testID === "string").map((n: any) => n.props.testID);
    expect({
      // 既有已答卡片 choices renderer/transformer 必须保留；这里只锁定已撤出的主聊天本地图接管。
      chatLocalImageRenderers: webRenderers.map(def => `${def.kind}@${def.version}`).filter(kind => kind.includes("chat-local-images")),
      chatLocalImageTransformers: webTransformers.map(def => def.id).filter(id => typeof id === "string" && id.includes("chat-local-images")),
      markdownCount: markdowns.length,
      wholeOriginalTextUntouched: markdowns.length === 1 && markdowns[0]!.props.children === text,
      chatFeatureTestIDs: testIDs.filter(id => id.startsWith("chat-rich-markdown-") || id.startsWith("chat-image-")),
      removedChatImageRpcCalls: harness.rpcCalls.filter(call => call.name === REMOVED_CHAT_IMAGE_RPC),
    }).toEqual({
      chatLocalImageRenderers: [],
      chatLocalImageTransformers: [],
      markdownCount: 1,
      wholeOriginalTextUntouched: true,
      chatFeatureTestIDs: [],
      removedChatImageRpcCalls: [],
    });
  } finally {
    await unmountStructure(renderer);
    cleanupNative();
    cleanupWeb();
  }
});
