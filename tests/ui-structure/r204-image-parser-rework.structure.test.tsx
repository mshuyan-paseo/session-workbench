import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { renderStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { chatTimelineImageReadRpc } from "../../shared/qa-contract";
import { ChatRichMarkdown } from "../../client/qa/chat-rich-markdown";
import { resetQaImageCacheForTests } from "../../client/qa/qa-image";

/**
 * R204 rework (MF-01 / S-01 / O-01) shared renderer contract:
 * AST-based extraction must protect CommonMark code/HTML containers, resolve split reference
 * images, and enforce the same occurrence ceiling as the RPC without rendering an error tile.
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
async function flush() {
  await act(async () => { await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)); });
}
function installChatRpc(impl?: (input: any) => Promise<any>) {
  const calls: any[] = [];
  harness.rpcImpls[chatTimelineImageReadRpc.name] = async (input: any) => {
    calls.push(structuredClone(input));
    const parsed = chatTimelineImageReadRpc.input.safeParse(input);
    if (!parsed.success) return { ok: false, code: "NOT_FOUND" };
    if (impl) return impl(input);
    return { ok: true, mime: "image/png", byteLength: 4, base64: PNG_BASE64 };
  };
  return calls;
}
async function renderRich(text: string, messageId: string) {
  const r = await renderStructure(h(ChatRichMarkdown, { agentId: "a1", messageId, text, theme, compact: true } as any));
  await flush();
  return r;
}

beforeEach(() => {
  resetHarness();
  resetQaImageCacheForTests();
});

test("R204-r2 结构 MF-01：5 种 CommonMark 受保护容器内本地图语法全部交回宿主 Markdown，零缩略图、零灯箱、零 RPC", async () => {
  const calls = installChatRpc();
  const url = "file:///C:/repo/real.png";
  const fixtures: Array<[string, string]> = [
    ["indent-code", `前言\n\n    ![缩进代码伪图](${url})\n\n结尾`],
    ["list-fence", `- 外层\n  - 内层\n\n    \`\`\`md\n    ![列表围栏伪图](${url})\n    \`\`\`\n\n结尾`],
    ["blockquote-fence", `> \`\`\`md\n> ![引用围栏伪图](${url})\n> \`\`\`\n\n结尾`],
    ["multiline-code-span", `前文 \`开始\n![跨行行内伪图](${url})\n结束\` 后文`],
    ["pre-block", `<pre>\n![pre 块伪图](${url})\n</pre>\n\n结尾`],
  ];
  const wronglyWrapped: string[] = [];
  for (const [messageId, text] of fixtures) {
    const r = await renderRich(text, messageId);
    const markdowns = r.root.findAll((n: any) => n.type === "Markdown");
    if (markdowns.length !== 1 || markdowns[0]!.props.children !== text
      || byTestID(r, `chat-rich-markdown-${messageId}`).length !== 0
      || r.root.findAll((n: any) => typeof n.props?.testID === "string" && n.props.testID.startsWith("chat-image-")).length !== 0) {
      wronglyWrapped.push(messageId);
    }
  }
  expect(wronglyWrapped, `以下受保护容器被错误接管渲染：${wronglyWrapped.join("、")}`).toEqual([]);
  expect(calls).toEqual([]);
});

test("R204-r2 结构 S-01：引用式本地图与定义被代码块分隔仍显示可点缩略图；代码块伪图不占 occurrence", async () => {
  const calls = installChatRpc();
  const text = [
    "[arch-ref]: file:///C:/repo/ref-with-space.png",
    "",
    "开头",
    "",
    "```md",
    "![代码伪图](file:///C:/repo/fake.png)",
    "```",
    "",
    "![分隔引用图][arch-ref]",
    "",
    "结尾",
  ].join("\n");
  const r = await renderRich(text, "m-ref-separated");
  expect(calls).toEqual([{ agentId: "a1", messageId: "m-ref-separated", occurrence: 0 }]);
  expect(byTestID(r, "chat-rich-markdown-m-ref-separated")).toHaveLength(1);
  const thumbnail = byTestID(r, "chat-image-m-ref-separated-0")[0];
  expect(thumbnail).toBeTruthy();
  expect(thumbnail!.props.accessibilityRole).toBe("button");
  expect(thumbnail!.props.accessibilityLabel).toBe("查看大图：分隔引用图");
  expect(byTestID(r, "chat-image-m-ref-separated-1")).toHaveLength(0);
  const markdowns = r.root.findAll((n: any) => n.type === "Markdown").map((n: any) => String(n.props.children));
  expect(markdowns.some((segment: string) => segment.includes("![代码伪图]"))).toBe(true);
  expect(markdowns.some((segment: string) => segment.includes("![分隔引用图][arch-ref]"))).toBe(false);
});

test("R204-r2 结构 O-01 边界：第 65 张（occurrence 64）仍走位置 RPC 正常显示；第 66 张（occurrence 65）不发 RPC、按普通链接降级、绝不出现错误占位", async () => {
  const calls = installChatRpc();
  const text = Array.from({ length: 66 }, (_, index) => `![边界图 ${index}](C:/repo/boundary-${index}.png)`).join("\n\n");
  const r = await renderRich(text, "m-boundary");
  expect(calls).toHaveLength(65);
  expect(calls.map((call: any) => call.occurrence)).toEqual(Array.from({ length: 65 }, (_, index) => index));
  expect(calls.some((call: any) => call.occurrence > 64)).toBe(false);
  expect(byTestID(r, "chat-image-m-boundary-64")).toHaveLength(1);
  expect(byTestID(r, "chat-image-m-boundary-64")[0]!.props.accessibilityLabel).toBe("查看大图：边界图 64");
  expect(byTestID(r, "chat-image-m-boundary-65")).toHaveLength(0);
  expect(byTestID(r, "chat-image-error-m-boundary-65")).toHaveLength(0);
  const markdowns = r.root.findAll((n: any) => n.type === "Markdown").map((n: any) => String(n.props.children));
  const fallback = markdowns.find((segment: string) => segment.includes("边界图 65"));
  expect(fallback).toBe("[边界图 65](<C:/repo/boundary-65.png>)");
  expect(markdowns.some((segment: string) => segment.includes("![边界图 65]"))).toBe(false);
  expect(r.root.findAll((n: any) => typeof n.props?.testID === "string" && n.props.testID.startsWith("chat-image-error-"))).toHaveLength(0);
});
