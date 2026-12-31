import { act } from "react-test-renderer";
import { createElement as h, Fragment } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Platform } from "react-native";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { ChatImageStrip } from "../../client/chat/image-strip.tsx";
import { ChatAssistantBody } from "../../client/chat/chat-assistant-body.tsx";
import { findAssistantGalleryIndex, parseChatSessionGalleryListResponse } from "../../client/chat/chat-gallery-lightbox.tsx";
import * as ChatImageContract from "../../shared/chat-image-contract.ts";
import { sha256Hex } from "../../shared/sha256.ts";
import * as qaImage from "../../client/qa/qa-image.tsx";

/**
 * R258 UI structure: duplicate assistant messageId `step-67` (Antigravity account switch) must be
 * disambiguated by authoritative textHash through RPCs, gallery positioning and frontend cache keys.
 */

const webState = vi.hoisted(() => ({ seq: 0, created: [] as string[], revoked: [] as string[] }));
vi.mock("../../client/qa/web.ts", () => ({
  isQaWeb: () => true,
  createQaImageUri: (_mime: string, base64: string) => {
    const uri = `blob:r258-${++webState.seq}-${base64}`;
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
const flush = async (rounds = 48) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); };
const actFlush = async (rounds = 32) => { await act(async () => { await flush(rounds); }); };
const press = async (node: any) => {
  await act(async () => {
    await node.props.onPress?.();
    await flush(40);
  });
};
const surfaceLabel = (root: any) => one(root, "qa-image-lightbox-surface").props.accessibilityLabel;
const captionText = (root: any) => {
  const nodes = byTestID(root, "qa-image-lightbox-caption");
  return nodes.length ? textOf(nodes[0]) : "";
};
const counterText = (root: any) => {
  const nodes = byTestID(root, "qa-image-lightbox-counter-text");
  return nodes.length ? textOf(nodes[0]) : null;
};
const okImage = (token: string) => ({ ok: true, mime: "image/png", byteLength: 4, base64: token });
const referenceHash = (text: string) => sha256Hex(text).slice(0, 16);

const OLD_TEXT = "旧 step-67 正文 [旧图A](C:/稿/oldA.png)";
const NEW_TEXT = "新 step-67 正文 [新图B](C:/稿/newB.png)\n[新图C](C:/稿/newC.png)\n![新内联D](C:/稿/newD.png)";
const oldHash = referenceHash(OLD_TEXT);
const newHash = referenceHash(NEW_TEXT);
const HASHED_ITEMS = [
  { kind: "assistant", messageId: "step-67", index: 0, alt: "旧图A", fileName: "oldA.png", stripIndex: 0, textHash: oldHash },
  { kind: "assistant", messageId: "step-67", index: 0, alt: "新图B", fileName: "newB.png", stripIndex: 0, textHash: newHash },
  { kind: "assistant", messageId: "step-67", index: 1, alt: "新图C", fileName: "newC.png", stripIndex: 1, textHash: newHash },
  { kind: "assistant", messageId: "step-67", index: 2, alt: "新内联D", fileName: "newD.png", textHash: newHash },
];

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

test("R258-UI-GALLERY-INDEX 共享 textHash 纯函数、列表解析保留/校验 textHash、findAssistantGalleryIndex 优先 (messageId,textHash) 精确匹配且旧无哈希兼容", () => {
  expect(typeof (ChatImageContract as any).chatMessageTextHash, "共享契约必须导出 chatMessageTextHash").toBe("function");
  expect((ChatImageContract as any).chatMessageTextHash(NEW_TEXT)).toBe(newHash);
  expect(oldHash).not.toBe(newHash);

  // Defensive list parser preserves valid assistant textHash and rejects malformed values.
  const parsed = parseChatSessionGalleryListResponse({ ok: true, items: HASHED_ITEMS, truncated: false });
  expect(parsed).not.toBeNull();
  expect(parsed!.items.map((item: any) => item.textHash)).toEqual([oldHash, newHash, newHash, newHash]);
  for (const badHash of ["BAD", "0123456789ABCDEF", "short", 123]) {
    const badItems = [{ ...HASHED_ITEMS[1], textHash: badHash }];
    expect(parseChatSessionGalleryListResponse({ ok: true, items: badItems, truncated: false }), `非法 textHash=${String(badHash)} 应使解析降级`).toBeNull();
  }

  // Precise match picks the new step-67 (position 1), old hash picks the old one (position 0).
  expect(findAssistantGalleryIndex(HASHED_ITEMS as any, "step-67", 0, "strip", newHash)).toBe(1);
  expect(findAssistantGalleryIndex(HASHED_ITEMS as any, "step-67", 0, "strip", oldHash)).toBe(0);
  expect(findAssistantGalleryIndex(HASHED_ITEMS as any, "step-67", 2, "gallery", newHash)).toBe(3);
  expect(findAssistantGalleryIndex(HASHED_ITEMS as any, "step-67", 2, "gallery", oldHash), "旧哈希没有 inline index 2，绝不回退错配新图").toBe(-1);
  // Legacy caller without hash keeps old behavior (first messageId match).
  expect(findAssistantGalleryIndex(HASHED_ITEMS as any, "step-67", 0, "strip")).toBe(0);
  // Legacy server gallery items without textHash stay compatible.
  const legacyItems = HASHED_ITEMS.map(({ textHash: _drop, ...rest }) => rest);
  expect(findAssistantGalleryIndex(legacyItems as any, "step-67", 0, "strip", newHash)).toBe(0);
});

test("R258-UI-RPC ChatImageStrip/ChatAssistantBody 以权威 text 计算并透传 textHash 到 OLD/READ RPC，新旧 step-67 图片条和大图均正常加载", async () => {
  const oldCalls: any[] = [];
  const readCalls: any[] = [];
  harness.rpcImpls[OLD] = async (input: any) => {
    oldCalls.push(input);
    if (input.messageId === "step-67" && input.textHash === newHash) return okImage(`r258-new-link-${input.index}`);
    if (input.messageId === "step-67" && input.textHash === oldHash) return okImage(`r258-old-link-${input.index}`);
    return { ok: false, code: "NOT_FOUND" };
  };
  harness.rpcImpls[READ] = async (input: any) => {
    readCalls.push(input);
    if (input.kind === "assistant" && input.locator === "step-67" && input.textHash === newHash) return okImage(`r258-new-inline-${input.index}`);
    if (input.kind === "assistant" && input.locator === "step-67" && input.textHash === oldHash) return okImage(`r258-old-inline-${input.index}`);
    return { ok: false, code: "NOT_FOUND" };
  };

  // 1) Message-bottom strip for the new step-67: hash-scoped reads succeed instead of NOT_FOUND -> strip hidden.
  const strip = await renderStructure(h(ChatImageStrip, {
    agentId: "a1", messageId: "step-67", hostId: "h1", theme, text: NEW_TEXT, layout: { compact: false, platform: "web" },
  } as any));
  try {
    await actFlush();
    expect(oldCalls).toHaveLength(2);
    expect(oldCalls.map(c => c.index).sort()).toEqual([0, 1]);
    for (const call of oldCalls) {
      expect(call.messageId).toBe("step-67");
      expect(call.textHash, "ChatImageStrip 必须把权威 text 的 textHash 透传到 chatMessageImageReadRpc").toBe(newHash);
    }
    expect(byTestID(strip.root, "chat-image-strip").length).toBeGreaterThanOrEqual(1);
    expect(byTestID(strip.root, "chat-image-strip-item-0").some((n: any) => typeof n.props?.onPress === "function"), "新 step-67 附图条必须正常渲染而非静默消失").toBe(true);
    expect(byTestID(strip.root, "chat-image-strip-item-1").some((n: any) => typeof n.props?.onPress === "function")).toBe(true);
    assertCleanStructure(strip.toJSON());
  } finally { await unmountStructure(strip); }

  // 2) Old step-67 with its own text loads under oldHash.
  oldCalls.length = 0;
  const oldStrip = await renderStructure(h(ChatImageStrip, {
    agentId: "a1", messageId: "step-67", hostId: "h1", theme, text: OLD_TEXT, layout: { compact: false, platform: "web" },
  } as any));
  try {
    await actFlush();
    expect(oldCalls).toHaveLength(1);
    expect(oldCalls[0].textHash).toBe(oldHash);
    expect(oldCalls[0].index).toBe(0);
    expect(byTestID(oldStrip.root, "chat-image-strip-item-0").some((n: any) => typeof n.props?.onPress === "function")).toBe(true);
  } finally { await unmountStructure(oldStrip); }

  // 3) Shared body: inline image D + pure-link strip B/C both carry the same authoritative textHash.
  (qaImage as any).resetQaImageCacheForTests();
  oldCalls.length = 0;
  readCalls.length = 0;
  const body = await renderStructure(h(ChatAssistantBody, {
    agentId: "a1", messageId: "step-67", hostId: "h1", theme, text: NEW_TEXT, layout: { compact: false, platform: "web" },
  } as any));
  try {
    await actFlush();
    expect(oldCalls.map(c => c.index).sort()).toEqual([0, 1]);
    for (const call of oldCalls) expect(call.textHash).toBe(newHash);
    expect(readCalls).toHaveLength(1);
    expect(readCalls[0]).toMatchObject({ agentId: "a1", kind: "assistant", locator: "step-67", index: 2, textHash: newHash });
    expect(byTestID(body.root, "chat-inline-image-2").length).toBeGreaterThanOrEqual(1);
    expect(byTestID(body.root, "chat-image-strip-item-0").some((n: any) => typeof n.props?.onPress === "function")).toBe(true);
    assertCleanStructure(body.toJSON());
  } finally { await unmountStructure(body); }
});

test("R258-UI-GALLERY 点新 step-67 精确检索新项定位 2/4、缓存键按 textHash 隔离复用，切到旧项按旧哈希读旧图", async () => {
  const oldCalls: any[] = [];
  const readCalls: any[] = [];
  harness.rpcImpls[LIST] = async () => ({ ok: true, items: HASHED_ITEMS, truncated: false });
  harness.rpcImpls[OLD] = async (input: any) => {
    oldCalls.push(input);
    if (input.messageId === "step-67" && input.textHash === newHash) return okImage(`r258-gallery-new-link-${input.index}`);
    return { ok: false, code: "NOT_FOUND" };
  };
  harness.rpcImpls[READ] = async (input: any) => {
    readCalls.push(input);
    if (input.kind === "assistant" && input.locator === "step-67" && input.textHash === newHash) return okImage(`r258-gallery-new-read-${input.index}`);
    if (input.kind === "assistant" && input.locator === "step-67" && input.textHash === oldHash) return okImage(`r258-gallery-old-read-${input.index}`);
    return { ok: false, code: "NOT_FOUND" };
  };

  const r = await renderStructure(h(ChatAssistantBody, {
    agentId: "a1", messageId: "step-67", hostId: "h1", theme, text: NEW_TEXT, layout: { compact: false, platform: "web" },
  } as any));
  try {
    await actFlush();
    expect(oldCalls.map(c => c.index).sort()).toEqual([0, 1]);
    expect(oldCalls.every(c => c.textHash === newHash)).toBe(true);
    expect(readCalls.map(c => `${c.textHash}:${c.index}`)).toEqual([`${newHash}:2`]);
    // Click new step-67 strip tile B (stripIndex 0). Old naive matcher would land on old step-67 (1/4).
    const tile = byTestID(r.root, "chat-image-strip-item-0").find((n: any) => typeof n.props?.onPress === "function");
    expect(tile).toBeTruthy();
    await press(tile);
    await actFlush();
    expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(1);
    expect(counterText(r.root), "必须定位到新 step-67 的 B 项（全局第 2 张），不是旧 step-67 的第 1 张").toBe("2 / 4");
    expect(surfaceLabel(r.root)).toBe("新图B");
    expect(captionText(r.root)).toBe("newB.png");
    // Current new B/C reuse their hashed strip-tile cache keys; new inline D reuses its hashed inline key.
    // The only extra READ is old step-67 item A preloaded via its own oldHash key (cache isolation, no collision).
    const afterOpen = readCalls.map(c => `${c.textHash}:${c.index}`).sort();
    expect(afterOpen).toEqual([`${oldHash}:0`, `${newHash}:2`].sort());
    expect(oldCalls, "已缓存的 B/C 不再重复请求 OLD RPC").toHaveLength(2);
    for (const call of readCalls) expect(typeof call.textHash).toBe("string");
    assertCleanStructure(r.toJSON());

    // Swipe to new C and new inline D: both cached under newHash, no new READ.
    await press(one(r.root, "qa-image-lightbox-next"));
    expect(counterText(r.root)).toBe("3 / 4");
    expect(surfaceLabel(r.root)).toBe("新图C");
    await press(one(r.root, "qa-image-lightbox-next"));
    expect(counterText(r.root)).toBe("4 / 4");
    expect(surfaceLabel(r.root)).toBe("新内联D");
    expect(readCalls, "新 step-67 的 B/C/D 均命中带 textHash 的前端缓存，无额外 READ").toHaveLength(2);

    // Navigate back to old step-67 A at position 1/4: its key is isolated by oldHash and image is old A, not new B.
    await press(one(r.root, "qa-image-lightbox-prev"));
    await press(one(r.root, "qa-image-lightbox-prev"));
    await press(one(r.root, "qa-image-lightbox-prev"));
    expect(counterText(r.root)).toBe("1 / 4");
    expect(surfaceLabel(r.root)).toBe("旧图A");
    expect(captionText(r.root)).toBe("oldA.png");
    expect(readCalls).toHaveLength(2);
    expect(readCalls.some(c => c.textHash === oldHash && c.index === 0)).toBe(true);
  } finally { await unmountStructure(r); }
});
