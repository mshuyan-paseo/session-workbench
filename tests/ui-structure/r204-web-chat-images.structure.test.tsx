import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { renderStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { chatTimelineImageReadRpc } from "../../shared/qa-contract";
import {
  CHAT_IMAGES_TIMELINE_KIND,
  registerWebChatImages,
} from "../../client/annotations/web-chat-images";

/**
 * R204 block 1.1 desktop web registration:
 *  - transformer is scoped to completed assistant_message WITH at least one local raster image;
 *  - streaming messages and ordinary no-image messages are NEVER taken over (return undefined);
 *  - renderer is a public timeline plugin renderer whose component renders the shared ChatRichMarkdown.
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    border: "rgba(26, 26, 30, 0.063)", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { base: 14, sm: 12, lg: 16 },
} as any;

function capture() {
  const renderers: any[] = [];
  const transformers: any[] = [];
  const client: any = {
    addTimelineRenderer(def: any) { renderers.push(def); return () => {}; },
    addTimelineTransformer(def: any) { transformers.push(def); return () => {}; },
  };
  const cleanup = registerWebChatImages(client);
  expect(typeof cleanup).toBe("function");
  return { renderers, transformers, cleanup };
}

beforeEach(() => resetHarness());

test("R204 Web 结构 transformer：仅已完成且含本地栅格图的 assistant_message 接管，返回稳定 plugin kind/version/data", () => {
  const { renderers, transformers, cleanup } = capture();
  try {
    expect(renderers).toHaveLength(1);
    expect(transformers).toHaveLength(1);
    expect(renderers[0].kind).toBe(CHAT_IMAGES_TIMELINE_KIND);
    expect(renderers[0].version).toBe(1);
    const t = transformers[0];
    expect(t.id).toBe(CHAT_IMAGES_TIMELINE_KIND);
    expect(t.query).toEqual({ itemType: "assistant_message" });
    const local = "设计图如下\n\n![主视觉](C:/repo/designs/main.png)\n\n说明结束";
    const streaming = t.transform({ item: { type: "assistant_message", messageId: "m-1", text: local }, phase: "streaming" });
    expect(streaming, "流式消息绝不接管").toBeUndefined();
    for (const [label, item] of [
      ["普通无图", { type: "assistant_message", messageId: "m-2", text: "普通文本回复" }],
      ["仅远程图", { type: "assistant_message", messageId: "m-3", text: "![remote](https://example.com/a.png)" }],
      ["仅代码内伪图", { type: "assistant_message", messageId: "m-4", text: "`![x](C:/repo/a.png)`\n```\n![y](C:/repo/b.png)\n```" }],
      ["无 messageId", { type: "assistant_message", text: local }],
      ["用户消息", { type: "user_message", messageId: "u-1", text: local }],
    ] as const) {
      expect(t.transform({ item, phase: "complete" }), `${label} 不应被接管`).toBeUndefined();
    }
    const result = t.transform({ item: { type: "assistant_message", messageId: "m-ok", text: local }, phase: "complete" });
    expect(result).toEqual({
      items: [{ type: "plugin", kind: CHAT_IMAGES_TIMELINE_KIND, version: 1, data: { messageId: "m-ok", text: local } }],
    });
    // 官方 renderer schema 只接受匹配的结构化数据。
    expect(renderers[0].schema.safeParse(result.items[0].data).success).toBe(true);
    expect(renderers[0].schema.safeParse({ messageId: "", text: 3 }).success).toBe(false);
    expect(renderers[0].schema.safeParse({ messageId: "m", text: "x", extra: true }).success).toBe(false);
  } finally {
    cleanup();
  }
});

test("R204 Web 结构 renderer：插件渲染器组件把 messageId/text 交给共享 ChatRichMarkdown，点击缩略图打开真实灯箱", async () => {
  harness.rpcImpls[chatTimelineImageReadRpc.name] = async () => ({ ok: true, mime: "image/png", byteLength: 4, base64: "iVBORw0KGgo=" });
  const { renderers, cleanup } = capture();
  try {
    const text = "前文\n\n![桌面设计稿](C:/repo/desktop.png)\n\n后文";
    const result = renderers[0].Component({
      agentId: "a1",
      item: { type: "plugin", kind: CHAT_IMAGES_TIMELINE_KIND, version: 1, data: { messageId: "m-desktop", text } },
      timestamp: new Date(),
      host: { id: "s1", label: "Host" },
      theme,
      layout: { compact: false, platform: "web" },
    });
    const r = await renderStructure(result);
    await act(async () => { await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(harness.rpcCalls.filter(call => call.name === chatTimelineImageReadRpc.name)).toEqual([
      { name: chatTimelineImageReadRpc.name, input: { agentId: "a1", messageId: "m-desktop", occurrence: 0 } },
    ]);
    const img = r.root.findAll((n: any) => n.props?.testID === "chat-image-m-desktop-0")[0]!;
    expect(img).toBeTruthy();
    expect(img.props.accessibilityRole).toBe("button");
    await act(async () => { await img.props.onPress(); });
    expect(r.root.findAll((n: any) => n.props?.testID === "qa-image-lightbox").length).toBeGreaterThanOrEqual(1);
  } finally {
    cleanup();
  }
});
