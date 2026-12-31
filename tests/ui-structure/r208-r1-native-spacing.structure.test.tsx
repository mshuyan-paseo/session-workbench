import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { registerNativeSurfaces } from "../../client/annotations/native.tsx";
import { ChatImageStrip } from "../../client/chat/image-strip.tsx";
import { chatMessageTextHash } from "../../shared/chat-image-contract.ts";

/** R1-S-04: native parent stack already contributes gap:6; strip adds only 2 => 8 total like Web. */
const theme = {
  colors: {
    surface0: "#f5f6f8", surface1: "#ffffff", surface2: "#f0f2f5", foreground: "#171a1f", foregroundMuted: "#666d7a",
    accent: "#1f2937", accentForeground: "#ffffff", border: "#e4e7ec",
  },
  fontSize: { base: 14, sm: 12 },
} as any;
const RPC = "session-workbench.chat.message.image.read";

beforeEach(() => {
  resetHarness();
  harness.rpcImpls[RPC] = () => new Promise(() => {}); // stable loading placeholders for structure assertion
});

test("R208/R256 R1-S-04 原生结构：纯链接附图条保持 父容器 gap6 + marginTop2 = 正文到附图条总间距8，Markdown 原文完整、strip 为兄弟", async () => {
  let nativeRenderer: any;
  const cleanup = registerNativeSurfaces({
    addScreen: () => () => {}, addCommandCenterItem: () => () => {}, addTimelineRenderer: (def: any) => { nativeRenderer = def; return () => {}; },
    addTimelineTransformer: () => () => {}, rpc: async () => ({}),
  } as any, { editor: { openEditor: () => {}, closeEditor: () => {}, getEditing: () => null }, registry: { get: () => ({ revision: 0, subscribe: () => () => {}, retain: () => () => {}, load: async () => {}, store: { drafts: () => [] } }) } } as any);
  const text = "原生正文\n\n[设计稿](C:/repo/design.png)";
  harness.clientState.agents = [{ id: "a-spacing", workspaceId: "w-spacing" } as any];
  const renderer = await renderStructure(h(nativeRenderer.Component, {
    agentId: "a-spacing", host: { id: "h-spacing", label: "H" }, theme, layout: { compact: false, platform: "web" }, timestamp: new Date(),
    item: { type: "plugin", kind: "chat-annotations", version: 1, data: { messageId: "m-spacing", text } },
  }));
  try {
    const markdowns = renderer.root.findAll((n: any) => n.type === "Markdown");
    const stack = renderer.root.findAll((n: any) => n.type === "View" && n.props?.style?.gap === 6);
    const strip = renderer.root.findAll((n: any) => n.type === "ScrollView" && n.props?.testID === "chat-image-strip");
    expect(markdowns).toHaveLength(1); expect(markdowns[0]!.props.children).toBe(text);
    expect(stack.length).toBeGreaterThan(0);
    expect(strip).toHaveLength(1);
    expect(strip[0]!.props.style.marginTop).toBe(2);
    expect(stack[0]!.props.style.gap + strip[0]!.props.style.marginTop).toBe(8);
    const loading = renderer.root.findAll((n: any) => n.type === "View" && n.props?.testID === "chat-image-strip-loading-0");
    expect(loading).toHaveLength(1);
    expect(harness.rpcCalls.filter(c => c.name === RPC).map(c => c.input)).toEqual([{ agentId: "a-spacing", messageId: "m-spacing", index: 0, textHash: chatMessageTextHash(text) }]);
  } finally { await unmountStructure(renderer); cleanup(); }
});

test("R208 R1-S-04 Web默认间距保持8：未传 topMargin 时 body 到 strip 只留8", async () => {
  const renderer = await renderStructure(h(ChatImageStrip, { agentId: "a-web", messageId: "m-web", hostId: "h-web", theme, text: "[设计稿](C:/repo/design.png)" } as any));
  try {
    const strip = renderer.root.findAll((n: any) => n.type === "ScrollView" && n.props?.testID === "chat-image-strip");
    expect(strip).toHaveLength(1);
    expect(strip[0]!.props.style.marginTop).toBe(8);
  } finally { await unmountStructure(renderer); }
});
