import { act } from "react-test-renderer";
import { createElement as h, Fragment } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Platform } from "react-native";
import { z } from "zod";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { ChatImageStrip } from "../../client/chat/image-strip.tsx";
import { ChatAssistantBody } from "../../client/chat/chat-assistant-body.tsx";
import { ChatGalleryLightbox } from "../../client/chat/chat-gallery-lightbox.tsx";
import { sha256Hex } from "../../shared/sha256.ts";
import * as qaImage from "../../client/qa/qa-image.tsx";

/**
 * R4-B4 UI 结构（旧生产 1c5972d5 先红）：
 *  - 严格复刻老服务端 v0.9.8 `.strict()` 的 chatMessageImageReadInputSchema / chatSessionImageReadInputSchema
 *    （无 textHash 键），新客户端在真实 Paseo old RPC 抛 Zod 错误或旧 handler 返回 NOT_FOUND 两种形态下，
 *    ChatImageStrip / ChatAssistantBody inline / ChatGalleryLightbox 均自动降级读出原图；后续同主机请求直接省略 textHash。
 *  - 老 handler NOT_FOUND + 旧 list 响应无 textHash：多张缩略图并发只共享 1 次 list 探测。
 *  - 新服务端 list 带合法 textHash 对错 hash/碰撞返回 NOT_FOUND：绝不发送不带头旧形态，严格 fail-closed。
 */

const webState = vi.hoisted(() => ({ seq: 0, created: [] as string[], revoked: [] as string[] }));
vi.mock("../../client/qa/web.ts", () => ({
  isQaWeb: () => true,
  createQaImageUri: (_mime: string, base64: string) => {
    const uri = `blob:r5-compat-${++webState.seq}-${base64}`;
    webState.created.push(uri);
    return uri;
  },
  revokeQaImageUri: (uri: string | undefined) => {
    if (typeof uri === "string" && uri.length > 0 && !webState.revoked.includes(uri)) webState.revoked.push(uri);
  },
  subscribeQaKeydown: () => () => {},
}));

const LIST = "session-workbench.chat.session.images.list";
const READ = "session-workbench.chat.session.image.read";
const OLD = "session-workbench.chat.message.image.read";

// Exact old server input shapes: both root schemas were `.strict()` and had no `textHash` key.
const legacyMessageInputSchema = z.object({
  agentId: z.string(),
  messageId: z.string(),
  index: z.number().int().nonnegative(),
}).strict();
const legacySessionReadInputSchema = z.discriminatedUnion("kind", [
  z.object({ agentId: z.string(), kind: z.literal("assistant"), locator: z.string(), index: z.number().int().nonnegative() }).strict(),
  z.object({ agentId: z.string(), kind: z.literal("user"), locator: z.string(), index: z.number().int().nonnegative() }).strict(),
]);
function strictOldParse(schema: z.ZodTypeAny, input: any): void {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Error("Unrecognized key: textHash");
}

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "rgba(26, 26, 30, 0.063)",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { sm: 12, base: 14, lg: 16 },
} as any;

const byTestID = (root: any, testID: string) => root.findAll((n: any) => n.props?.testID === testID);
const one = (root: any, testID: string) => {
  const nodes = byTestID(root, testID);
  expect(nodes.length, `${testID} 应至少有一个节点`).toBeGreaterThanOrEqual(1);
  return nodes[0]!;
};
const textOf = (node: any): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node.children ?? []).map(textOf).join("");
};
const flush = async (rounds = 64) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); };
const actFlush = async (rounds = 40) => { await act(async () => { await flush(rounds); }); };
const okImage = (token: string) => ({ ok: true, mime: "image/png", byteLength: 4, base64: token });
const referenceHash = (text: string) => sha256Hex(text).slice(0, 16);
const hasHashKey = (input: any) => Object.prototype.hasOwnProperty.call(input ?? {}, "textHash");
const NOT_FOUND = { ok: false, code: "NOT_FOUND" } as const;

beforeEach(() => {
  resetHarness();
  webState.seq = 0;
  webState.created.length = 0;
  webState.revoked.length = 0;
  Platform.OS = "web";
  (qaImage as any).resetQaImageCacheForTests();
});
afterEach(() => {
  Platform.OS = "web";
  (qaImage as any).resetQaImageCacheForTests();
  vi.restoreAllMocks();
});

test("R4-B4-UI-STRICT-THROW 老服务端 .strict() 对 textHash 抛 Zod 错误：ChatImageStrip / ChatAssistantBody inline / ChatGalleryLightbox 全部自动降级读出原图，后续同主机请求直接省略 textHash", async () => {
  // 1) ChatImageStrip via OLD RPC (old message image read schema throws).
  {
    const hostId = "r5-host-strip-throw";
    const stripCalls: any[] = [];
    harness.rpcImpls[LIST] = async () => ({ ok: true, items: [], truncated: false });
    harness.rpcImpls[OLD] = async (input: any) => {
      stripCalls.push({ ...input });
      strictOldParse(legacyMessageInputSchema, input);
      return okImage(`r5-strip-legacy-${input.index}`);
    };
    const text = "老服务端附图条 [甲](C:/稿/a.png)\n[乙](C:/稿/b.png)";
    const strip = await renderStructure(h(ChatImageStrip, { agentId: "a1", messageId: "m-strip-old", hostId, text, theme, layout: { compact: false, platform: "web" } } as any));
    try {
      await actFlush();
      expect(byTestID(strip.root, "chat-image-strip-item-0").some((n: any) => typeof n.props?.onPress === "function"), "老服务端下第一张缩略图必须降级后正常渲染").toBe(true);
      expect(byTestID(strip.root, "chat-image-strip-item-1").some((n: any) => typeof n.props?.onPress === "function"), "老服务端下第二张缩略图必须降级后正常渲染").toBe(true);
      expect(stripCalls.some(hasHashKey), "必须曾用新形态尝试（触发真实 .strict() throw）").toBe(true);
      const legacyCalls = stripCalls.filter(c => !hasHashKey(c));
      expect(legacyCalls.map(c => c.index).sort()).toEqual([0, 1]);
      expect(legacyCalls.every(c => c.messageId === "m-strip-old" && c.agentId === "a1" && c.index >= 0)).toBe(true);
      for (const c of legacyCalls) expect(Object.keys(c).sort(), "降级旧形态不得夹带 textHash").toEqual(["agentId", "index", "messageId"]);
      assertCleanStructure(strip.toJSON());
    } finally { await unmountStructure(strip); }

    // Subsequent same-host request skips textHash from the very first attempt.
    const before = stripCalls.length;
    const follow = await renderStructure(h(ChatImageStrip, { agentId: "a1", messageId: "m-strip-old-follow", hostId, text: "后续请求 [丙](C:/稿/c.png)", theme, layout: { compact: false, platform: "web" } } as any));
    try {
      await actFlush();
      const followCalls = stripCalls.slice(before);
      expect(followCalls.length).toBe(1);
      expect(Object.keys(followCalls[0]).sort()).toEqual(["agentId", "index", "messageId"]);
      expect(byTestID(follow.root, "chat-image-strip-item-0").some((n: any) => typeof n.props?.onPress === "function")).toBe(true);
    } finally { await unmountStructure(follow); }
    (qaImage as any).resetQaImageCacheForTests();
  }

  // 2) ChatAssistantBody inline via READ RPC (old session assistant read schema throws).
  {
    const hostId = "r5-host-inline-throw";
    const readCalls: any[] = [];
    harness.rpcImpls[LIST] = async () => ({ ok: true, items: [], truncated: false });
    harness.rpcImpls[READ] = async (input: any) => {
      readCalls.push({ ...input });
      strictOldParse(legacySessionReadInputSchema, input);
      return okImage(`r5-inline-legacy-${input.index}`);
    };
    const text = "老服务端内联 ![内联甲](C:/稿/inline.png)";
    const body = await renderStructure(h(ChatAssistantBody, { agentId: "a1", messageId: "m-inline-old", hostId, text, theme, layout: { compact: false, platform: "web" } } as any));
    try {
      await actFlush();
      const inline = byTestID(body.root, "chat-inline-image-0").find((n: any) => typeof n.props?.onPress === "function");
      expect(inline, "老服务端 strict throw 下 inline 大图必须降级成功并渲染，而非错误占位").toBeTruthy();
      expect(byTestID(body.root, "chat-inline-image-error-0")).toHaveLength(0);
      expect(readCalls.length).toBe(2);
      expect(hasHashKey(readCalls[0])).toBe(true);
      expect(readCalls[0]).toMatchObject({ agentId: "a1", kind: "assistant", locator: "m-inline-old", index: 0 });
      expect(Object.keys(readCalls[1]).sort()).toEqual(["agentId", "index", "kind", "locator"]);
      expect(readCalls[1]).toMatchObject({ agentId: "a1", kind: "assistant", locator: "m-inline-old", index: 0 });
      assertCleanStructure(body.toJSON());
    } finally { await unmountStructure(body); }
  }

  // 3) ChatGalleryLightbox via READ RPC: list returns legacy unhashed items; gallery readActive/readSlide must downgrade and render.
  {
    const hostId = "r5-host-gallery-throw";
    const readCalls: any[] = [];
    const currentText = "老服务端相册 ![当前内联](C:/稿/c.png)";
    harness.rpcImpls[LIST] = async () => ({
      ok: true, truncated: false,
      items: [
        { kind: "assistant", messageId: "m-gallery-old", index: 0, alt: "当前内联", fileName: "c.png" },
        { kind: "assistant", messageId: "m-gallery-old", index: 1, alt: "相邻内联", fileName: "d.png" },
      ],
    });
    harness.rpcImpls[READ] = async (input: any) => {
      readCalls.push({ ...input });
      strictOldParse(legacySessionReadInputSchema, input);
      return okImage(`r5-gallery-legacy-${input.index}`);
    };
    harness.rpcImpls[OLD] = async () => okImage("should-not-use-old-for-inline-gallery");
    const lightbox = await renderStructure(h(ChatGalleryLightbox, {
      agentId: "a1", messageId: "m-gallery-old", textHash: referenceHash(currentText), hostId,
      initialImage: { uri: "blob:r5-initial", mime: "image/png", byteLength: 4, alt: "当前内联", fileName: "c.png" },
      initialIndex: 0, initialMatch: "gallery", theme, layout: { compact: false, platform: "web" }, onClose: () => {},
    } as any));
    try {
      await actFlush();
      expect(byTestID(lightbox.root, "qa-image-lightbox").length).toBeGreaterThanOrEqual(1);
      expect(lightbox.root.findAll((n: any) => n.props?.testID === "qa-image-lightbox-caption").map(textOf)[0]).toBe("c.png");
      expect(readCalls.filter(hasHashKey).length, "首个新形态尝试抛错后立即记忆 legacy，相邻预载不再发送 textHash").toBe(1);
      const legacy = readCalls.filter(c => !hasHashKey(c));
      expect(legacy.length).toBeGreaterThanOrEqual(1);
      expect(legacy[0]).toMatchObject({ agentId: "a1", kind: "assistant", locator: "m-gallery-old", index: 0 });
      expect(legacy.every(c => c.kind === "assistant" && c.locator === "m-gallery-old")).toBe(true);
      assertCleanStructure(lightbox.toJSON());
    } finally { await unmountStructure(lightbox); }
  }
});

test("R4-B4-UI-NOTFOUND-PROBE 老服务端返回 NOT_FOUND + list 响应无 textHash：两张缩略图并发共享 1 次 list 探测后降级读出原图，后续直接旧形态", async () => {
  const hostId = "r5-host-notfound-probe";
  const oldCalls: any[] = [];
  const listCalls: any[] = [];
  harness.rpcImpls[LIST] = async (input: any) => {
    listCalls.push({ ...input });
    return {
      ok: true, truncated: false,
      items: [
        { kind: "assistant", messageId: "m-notfound-probe", index: 0, alt: "图甲", fileName: "a.png", stripIndex: 0 },
        { kind: "assistant", messageId: "m-notfound-probe", index: 1, alt: "图乙", fileName: "b.png", stripIndex: 1 },
      ],
    };
  };
  harness.rpcImpls[OLD] = async (input: any) => {
    oldCalls.push({ ...input });
    if (hasHashKey(input)) return NOT_FOUND;
    return okImage(`r5-probe-legacy-${input.index}`);
  };
  const strip = await renderStructure(h(ChatImageStrip, {
    agentId: "a1", messageId: "m-notfound-probe", hostId, theme, text: "老服务端探测 [图甲](C:/稿/a.png)\n[图乙](C:/稿/b.png)", layout: { compact: false, platform: "web" },
  } as any));
  try {
    await actFlush();
    expect(byTestID(strip.root, "chat-image-strip-item-0").some((n: any) => typeof n.props?.onPress === "function"), "探测旧服务端后第一张缩图必须成功渲染").toBe(true);
    expect(byTestID(strip.root, "chat-image-strip-item-1").some((n: any) => typeof n.props?.onPress === "function"), "探测旧服务端后第二张缩图必须成功渲染").toBe(true);
    expect(listCalls, "两张缩略图并发 NOT_FOUND 必须共享同一次 list 探测").toHaveLength(1);
    expect(listCalls[0]).toEqual({ agentId: "a1" });
    expect(oldCalls.filter(hasHashKey).map(c => c.index).sort()).toEqual([0, 1]);
    const legacy = oldCalls.filter(c => !hasHashKey(c));
    expect(legacy.map(c => c.index).sort()).toEqual([0, 1]);
    for (const c of legacy) expect(Object.keys(c).sort()).toEqual(["agentId", "index", "messageId"]);
    assertCleanStructure(strip.toJSON());
  } finally { await unmountStructure(strip); }

  // Same host afterwards goes straight to legacy form without another list probe.
  const oldBefore = oldCalls.length;
  const next = await renderStructure(h(ChatImageStrip, {
    agentId: "a1", messageId: "m-notfound-probe-follow", hostId, theme, text: "后续 [后续图](C:/稿/next.png)", layout: { compact: false, platform: "web" },
  } as any));
  try {
    await actFlush();
    const followCalls = oldCalls.slice(oldBefore);
    expect(followCalls.length).toBe(1);
    expect(hasHashKey(followCalls[0])).toBe(false);
    expect(listCalls).toHaveLength(1);
    expect(byTestID(next.root, "chat-image-strip-item-0").some((n: any) => typeof n.props?.onPress === "function")).toBe(true);
  } finally { await unmountStructure(next); }
});

test("R4-B4-UI-NEW-NEGATIVE 新服务端 list 带合法 textHash 且对错 hash/碰撞返回 NOT_FOUND：绝不重试无 textHash 旧形态，严格 fail-closed", async () => {
  const hostId = "r5-host-new-negative";
  const oldCalls: any[] = [];
  let listCalls = 0;
  const newHash = referenceHash("新服务端合法正文");
  harness.rpcImpls[LIST] = async () => {
    listCalls += 1;
    return {
      ok: true, truncated: false,
      items: [{ kind: "assistant", messageId: "m-new-neg", index: 0, alt: "新图", fileName: "new.png", stripIndex: 0, textHash: newHash }],
    };
  };
  harness.rpcImpls[OLD] = async (input: any) => {
    oldCalls.push({ ...input });
    if (hasHashKey(input)) return NOT_FOUND; // wrong hash / collision on a real new server
    return okImage("MUST-NEVER-BE-READ-WITHOUT-HASH");
  };
  const strip = await renderStructure(h(ChatImageStrip, {
    agentId: "a1", messageId: "m-new-neg", hostId, theme, text: "新服务端碰撞 [甲](C:/稿/a.png)\n[乙](C:/稿/b.png)", layout: { compact: false, platform: "web" },
  } as any));
  try {
    await actFlush();
    expect(byTestID(strip.root, "chat-image-strip-item-0").some((n: any) => typeof n.props?.onPress === "function"), "新服务端 NOT_FOUND 必须保持错误/隐藏，绝不能降级读出").toBe(false);
    expect(byTestID(strip.root, "chat-image-strip-item-1").some((n: any) => typeof n.props?.onPress === "function")).toBe(false);
    expect(oldCalls.length).toBeGreaterThanOrEqual(1);
    expect(oldCalls.every(hasHashKey), "新服务端 list 任一 assistant 带合法 textHash → 严禁发送无 textHash 旧形态").toBe(true);
    expect(oldCalls.some(c => !hasHashKey(c))).toBe(false);
    expect(listCalls, "并发 NOT_FOUND 的探测共享 1 次 list，确认新服务端后不再探测").toBe(1);
    assertCleanStructure(strip.toJSON());
  } finally { await unmountStructure(strip); }
});
