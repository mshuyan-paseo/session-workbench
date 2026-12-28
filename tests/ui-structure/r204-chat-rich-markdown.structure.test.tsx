import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { renderStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { chatTimelineImageReadRpc } from "../../shared/qa-contract";
import { ChatRichMarkdown } from "../../client/qa/chat-rich-markdown";
import { resetQaImageCacheForTests } from "../../client/qa/qa-image";

/**
 * R204 block 1.1 shared main-chat rich markdown renderer:
 *  - no local images => a single plain <Markdown>, no wrapper/image/RPC;
 *  - local raster images split out and loaded through the new position-only chat RPC
 *    { agentId, messageId, occurrence } (never a path);
 *  - ready thumbnail is clickable and opens the reused QaImageLightbox; close returns to chat;
 *  - error response degrades to the existing safe placeholder with localized reason + alt;
 *  - code fences / inline code / remote images stay ordinary Markdown.
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    border: "rgba(26, 26, 30, 0.063)", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { base: 14, sm: 12, lg: 16 },
} as any;

const PNG_BASE64 = "iVBORw0KGgo=";
const byTestID = (r: any, testID: string) => r.root.findAll((n: any) => n.props?.testID === testID);
const one = (r: any, testID: string) => {
  const nodes = byTestID(r, testID);
  expect(nodes.length, `${testID} should exist`).toBeGreaterThanOrEqual(1);
  return nodes[0]!;
};
const textOf = (node: any): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node.children ?? []).map(textOf).join("");
};
async function flush() {
  await act(async () => { await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)); });
}
async function press(node: any) {
  await act(async () => { await node.props.onPress(); });
}
function installChatRpc(impl?: (input: any) => Promise<any>) {
  const calls: any[] = [];
  harness.rpcImpls[chatTimelineImageReadRpc.name] = async (input: any) => {
    calls.push(structuredClone(input));
    if (impl) return impl(input);
    return { ok: true, mime: "image/png", byteLength: 4, base64: PNG_BASE64 };
  };
  return calls;
}
async function renderRich(text: string, messageId = "m-rich", agentId = "a1") {
  const r = await renderStructure(h(ChatRichMarkdown, { agentId, messageId, text, theme, compact: true } as any));
  await flush();
  return r;
}

beforeEach(() => {
  resetHarness();
  resetQaImageCacheForTests();
});

test("R204 结构 ChatRichMarkdown：无本地图/仅远程图/仅代码内伪图 → 单 <Markdown> 原样输出，零 wrapper、零图片节点、零 RPC", async () => {
  const calls = installChatRpc();
  for (const text of [
    "普通文本回复，没有图片",
    "远程图 ![remote](https://example.com/a.png) 保持原样",
    "代码 `![inline](C:/repo/a.png)` 原样",
    "```md\n![fence](C:/repo/a.png)\n```",
  ]) {
    const r = await renderRich(text, "m-plain");
    const markdowns = r.root.findAll((n: any) => n.type === "Markdown");
    expect(markdowns).toHaveLength(1);
    expect(markdowns[0].props.children).toBe(text);
    expect(byTestID(r, "chat-rich-markdown-m-plain")).toHaveLength(0);
    expect(r.root.findAll((n: any) => typeof n.props?.testID === "string" && n.props.testID.startsWith("chat-image-"))).toHaveLength(0);
    expect(r.root.findAll((n: any) => n.type === "Modal" || n.props?.testID === "qa-image-lightbox")).toHaveLength(0);
  }
  expect(calls).toEqual([]);
});

test("R204 结构 ChatRichMarkdown：本地图拆成安全缩略图（只传位置 RPC，occurrence 有序），文本分段交 Markdown，代码内伪图不当作图片", async () => {
  const calls = installChatRpc();
  const text = [
    "第一段说明文字",
    "![设计图一](C:/repo/design-a.png)",
    "中间段落继续",
    "```md",
    "![代码块伪图](C:/repo/fake-code.png)",
    "```",
    "`![行内伪图](C:/repo/fake-inline.png)`",
    "![设计图二](<C:/repo/design-b.png>)",
    "结尾 ![远程](https://example.com/remote.png)",
  ].join("\n\n");
  const r = await renderRich(text, "m-rich");
  expect(calls).toEqual([
    { agentId: "a1", messageId: "m-rich", occurrence: 0 },
    { agentId: "a1", messageId: "m-rich", occurrence: 1 },
  ]);
  for (const call of calls) {
    expect(Object.keys(call).sort()).toEqual(["agentId", "messageId", "occurrence"]);
    expect(JSON.stringify(call)).not.toContain("design-");
    expect(JSON.stringify(call)).not.toContain("C:/");
  }
  expect(one(r, "chat-rich-markdown-m-rich")).toBeTruthy();
  expect(one(r, "chat-image-m-rich-0")).toBeTruthy();
  expect(one(r, "chat-image-m-rich-1")).toBeTruthy();
  expect(byTestID(r, "chat-image-m-rich-2")).toHaveLength(0);
  expect(one(r, "chat-image-m-rich-0").props.accessibilityRole).toBe("button");
  expect(one(r, "chat-image-m-rich-0").props.accessibilityLabel).toBe("查看大图：设计图一");
  const markdownTexts = r.root.findAll((n: any) => n.type === "Markdown").map((n: any) => String(n.props.children));
  const joined = markdownTexts.join("\n");
  expect(joined).toContain("第一段说明文字");
  expect(joined).toContain("中间段落继续");
  expect(joined).toContain("![远程](https://example.com/remote.png)");
  expect(joined).toContain("![代码块伪图](C:/repo/fake-code.png)");
  expect(joined).toContain("`![行内伪图](C:/repo/fake-inline.png)`");
  expect(joined).not.toContain("design-a.png");
  expect(joined).not.toContain("design-b.png");
  // 已加载的缩略图显示正式可访问标签（结构替身无 RN Image 时仍以 alt 文本降级显示）。
  expect(textOf(one(r, "chat-image-m-rich-0"))).toContain("设计图一");
});

test("R204 结构 ChatRichMarkdown：点击本地缩略图弹出复用 QaImageLightbox（Modal 内），支持缩放/重置/关闭，关闭后回到消息", async () => {
  installChatRpc();
  const r = await renderRich("图 ![架构设计图](C:/repo/design-a.png) 结束", "m-lightbox");
  const thumbnail = one(r, "chat-image-m-lightbox-0");
  expect(byTestID(r, "qa-image-lightbox")).toHaveLength(0);
  await press(thumbnail);
  expect(r.root.findAll((n: any) => n.type === "Modal")).toHaveLength(1);
  expect(one(r, "qa-image-lightbox")).toBeTruthy();
  expect(one(r, "qa-image-preview")).toBeTruthy();
  expect(textOf(one(r, "qa-image-lightbox-caption"))).toBe("架构设计图");
  expect(textOf(one(r, "qa-image-lightbox-zoom-percent"))).toBe("100%");
  await press(one(r, "qa-image-lightbox-zoom-in"));
  expect(textOf(one(r, "qa-image-lightbox-zoom-percent"))).toBe("125%");
  await press(one(r, "qa-image-lightbox-zoom-reset"));
  expect(textOf(one(r, "qa-image-lightbox-zoom-percent"))).toBe("100%");
  await press(one(r, "qa-image-preview-close"));
  expect(byTestID(r, "qa-image-lightbox")).toHaveLength(0);
  expect(r.root.findAll((n: any) => n.type === "Modal")).toHaveLength(0);
  expect(one(r, "chat-image-m-lightbox-0")).toBeTruthy();
});

test("R204 结构 ChatRichMarkdown：服务端错误码安全降级为占位（不泄漏路径，不提供查看大图/灯箱）", async () => {
  const calls = installChatRpc(async () => ({ ok: false, code: "TOO_LARGE" }));
  const r = await renderRich("大图 ![超大设计稿](C:/repo/huge.png)", "m-error");
  expect(calls).toHaveLength(1);
  const errorNode = one(r, "chat-image-error-m-error-0");
  const content = textOf(errorNode);
  expect(content).toContain("图片过大");
  expect(content).toContain("超大设计稿");
  expect(content).not.toContain("C:/repo");
  expect(errorNode.props.accessibilityRole).toBeUndefined();
  expect(byTestID(r, "qa-image-lightbox")).toHaveLength(0);
});

test("R204 结构 ChatRichMarkdown：不同 agentId/messageId 的缓存键互相隔离，错误消息不影响同消息其他 occurrence 成功渲染", async () => {
  const calls: any[] = [];
  harness.rpcImpls[chatTimelineImageReadRpc.name] = async (input: any) => {
    calls.push(structuredClone(input));
    if (input.occurrence === 0) return { ok: false, code: "NOT_ALLOWED" };
    return { ok: true, mime: "image/jpeg", byteLength: 3, base64: "/9j/" };
  };
  const r = await renderRich("![第一张](C:/a.png)\n![第二张](C:/b.png)", "m-mixed");
  expect(calls).toEqual([
    { agentId: "a1", messageId: "m-mixed", occurrence: 0 },
    { agentId: "a1", messageId: "m-mixed", occurrence: 1 },
  ]);
  expect(textOf(one(r, "chat-image-error-m-mixed-0"))).toContain("图片不可访问");
  expect(one(r, "chat-image-m-mixed-1")).toBeTruthy();
  expect(one(r, "chat-image-m-mixed-1").props.accessibilityRole).toBe("button");
});
