import { act } from "react-test-renderer";
import { createElement as h, Fragment } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Platform } from "react-native";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { ChatImageStrip } from "../../client/chat/image-strip.tsx";
import { ChatAssistantBody } from "../../client/chat/chat-assistant-body.tsx";
import { QaCuratedFocusScreen } from "../../client/qa/qa-curated-focus";
import { QaFocusScreen } from "../../client/qa/qa-focus";
import { QaImageLightbox } from "../../client/qa/qa-image-lightbox";
import { QA_CONTROL_RPC_NAME, QA_IMAGE_READ_RPC_NAME, QA_TOPICS_METADATA_KEY, deriveReview, type QaDoc, type QaTopic } from "../../shared/qa-contract";
import { clearChoiceDraftsForAgent } from "../../client/choices/draft-store";
import * as qaImage from "../../client/qa/qa-image.tsx";
import { chatMessageTextHash } from "../../shared/chat-image-contract.ts";

const webState = vi.hoisted(() => ({ seq: 0, created: [] as string[], revoked: [] as string[] }));
vi.mock("../../client/qa/web.ts", () => ({
  isQaWeb: () => true,
  createQaImageUri: (_mime: string, base64: string) => {
    const uri = `blob:r251-${++webState.seq}-${base64}`;
    webState.created.push(uri);
    return uri;
  },
  revokeQaImageUri: (uri: string | undefined) => {
    if (typeof uri === "string" && uri.length > 0 && !webState.revoked.includes(uri)) webState.revoked.push(uri);
  },
  subscribeQaKeydown: (handler: (event: any) => void) => {
    const win = (globalThis as any).window;
    if (!win || typeof win.addEventListener !== "function") return () => {};
    const listener = (event: any) => handler(event);
    win.addEventListener("keydown", listener);
    return () => { try { win.removeEventListener("keydown", listener); } catch { /* ignore */ } };
  },
}));

/**
 * R251 主聊天整场相册控制器与问答面板多轮队列结构回归（先红后绿）：
 *  - 点击附图零延迟打开既有缓存图；整场清单异步返回后自动定位当前图并进入多图模式；
 *  - 仅当前图按需 RPC + 最多预载相邻 ±1，绝不批量拉全会话；快速连滑乱序响应不回写覆盖当前图；
 *  - 清单失败/仅 1 张平滑保持单图灯箱不报错；空 uri 不 pin；切换/关闭 pin–unpin 与缓存硬上界不变；
 *  - QaCuratedFocusScreen 与 QaFocusScreen 汇总同主题已加载多轮图片队列，支持点击/方向键无缝切换。
 */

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
    await flush(32);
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
const hintText = (root: any) => {
  const nodes = byTestID(root, "qa-image-lightbox-source-hint");
  return nodes.length ? textOf(nodes[0]) : null;
};
function deferred<T = any>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: any) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const okImage = (token: string) => ({ ok: true, mime: "image/png", byteLength: 4, base64: token });

// R256 / REQ-124: pure-link local images form the bottom strip; inline `![...]` are host big images and excluded.
const CHAT_TEXT = "正文\n[当前消息图一](C:/稿/m2a.png)\n[当前消息图二](C:/稿/m2b.png)";
const FULL_ITEMS = [
  { kind: "assistant", messageId: "m1", index: 0, alt: "轮一图一", fileName: "r1a.png" },
  { kind: "assistant", messageId: "m1", index: 1, alt: "轮一图二", fileName: "r1b.png" },
  { kind: "user", messageId: "u1", imageId: "ui-1", index: 0, alt: "用户上传图", fileName: "mine.png" },
  { kind: "assistant", messageId: "m2", index: 0, alt: "当前消息图一", fileName: "m2a.png" },
  { kind: "assistant", messageId: "m2", index: 1, alt: "当前消息图二", fileName: "m2b.png" },
];

function installOldRead() {
  harness.rpcImpls[OLD] = async (input: any) => okImage(`old-${input.messageId}-${input.index}`);
}
function safeRpcStats(): any {
  return (qaImage as any).getQaImageCacheStatsForTests();
}

beforeEach(() => {
  resetHarness();
  webState.seq = 0;
  webState.created.length = 0;
  webState.revoked.length = 0;
  Platform.OS = "web";
  clearChoiceDraftsForAgent("host-r251", "a1");
  (qaImage as any).resetQaImageCacheForTests();
});
afterEach(() => {
  Platform.OS = "web";
  (qaImage as any).resetQaImageCacheForTests();
  vi.restoreAllMocks();
});

describe("R251 主聊天整场相册控制器", () => {
  test("R251-chat-1 点击附图零延迟开图，整场清单返回后跨多轮定位当前图；仅按需+相邻预载，不批量拉全会话", async () => {
    installOldRead();
    const listDeferred = deferred<any>();
    const readDeferred = deferred<any>();
    const readCalls: any[] = [];
    harness.rpcImpls[LIST] = (input: any) => {
      expect(input).toEqual({ agentId: "a1" });
      return listDeferred.promise;
    };
    harness.rpcImpls[READ] = (input: any) => {
      readCalls.push(input);
      if (input.kind === "user") return readDeferred.promise;
      return Promise.resolve(okImage(`session-${input.kind}-${input.locator}-${input.index}`));
    };
    const r = await renderStructure(h(ChatImageStrip, {
      agentId: "a1", messageId: "m2", hostId: "h1", theme, text: CHAT_TEXT, layout: { compact: false, platform: "web", safeAreaInsets: { top: 0 } },
    } as any));
    try {
      await actFlush();
      expect(harness.rpcCalls.filter(c => c.name === OLD).map(c => c.input.index)).toEqual([0, 1]);
      const statsBefore = safeRpcStats();
      expect(statsBefore.pinnedKeys).toBe(2);
      expect(statsBefore.pinnedUris).toBe(0);
      // 点击第 2 张（消息 m2 index1）：清单尚未返回时立即显示初始已加载图，单图无计数胶囊、无报错等待。
      const tile = byTestID(r.root, "chat-image-strip-item-1").find((n: any) => typeof n.props?.onPress === "function");
      expect(tile).toBeTruthy();
      await press(tile);
      expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(1);
      expect(surfaceLabel(r.root)).toBe("当前消息图二");
      expect(captionText(r.root), "清单返回前保持单图既有 alt 标题，零延迟显示当前图").toBe("当前消息图二");
      expect(counterText(r.root)).toBeNull();
      expect(byTestID(r.root, "qa-image-lightbox-next")).toHaveLength(0);
      expect(safeRpcStats().pinnedKeyCounts, "初始已缓存图打开即按精确 cacheKey pin").toBe(1);
      expect(safeRpcStats().pinnedUris, "有 cacheKey 时不依赖 URI 兜底 pin").toBe(0);
      // 清单返回 5 张跨多轮：自动定位到索引 4（5 / 5），来源提示 AI 附图。
      await act(async () => {
        listDeferred.resolve({ ok: true, items: FULL_ITEMS, truncated: false });
        await flush(48);
      });
      expect(counterText(r.root)).toBe("5 / 5");
      expect(hintText(r.root)).toBe("AI 附图");
      expect(surfaceLabel(r.root)).toBe("当前消息图二");
      expect(byTestID(r.root, "qa-image-lightbox-prev").length).toBe(1);
      expect(byTestID(r.root, "qa-image-lightbox-next").length).toBe(1);
      // R256 ±2 预载：初始位于末张（index4），只预载相邻 index2/3（index3 m2 idx0 已由附图条缓存命中），仅发起用户图1次。
      expect(readCalls).toEqual([{ agentId: "a1", kind: "user", locator: "u1", index: 0 }]);
      // 上一张 → 索引 3（当前消息图一，已缓存），并预载新邻居 index2（用户图，唯一请求）。
      await press(one(r.root, "qa-image-lightbox-prev"));
      expect(counterText(r.root)).toBe("4 / 5");
      expect(surfaceLabel(r.root)).toBe("当前消息图一");
      expect(readCalls).toEqual([
        { agentId: "a1", kind: "user", locator: "u1", index: 0 },
        { agentId: "a1", kind: "assistant", locator: "m1", index: 1 },
      ]);
      // 再上一张 → 索引 2 用户图：预载在途，显示加载占位（空 uri 不 pin），解析后显示用户图与来源提示。
      await press(one(r.root, "qa-image-lightbox-prev"));
      expect(counterText(r.root)).toBe("3 / 5");
      expect(byTestID(r.root, "qa-image-lightbox-loading")).toHaveLength(1);
      expect(textOf(one(r.root, "qa-image-lightbox-loading"))).toMatch(/加载中/);
      expect(safeRpcStats().pinnedKeyCounts, "加载占位空 uri 绝不 pin 空串/未展示 key").toBe(0);
      expect(safeRpcStats().pinnedUris).toBe(0);
      await act(async () => {
        readDeferred.resolve(okImage("session-user-u1-0"));
        await flush(48);
      });
      expect(surfaceLabel(r.root)).toBe("用户上传图");
      expect(captionText(r.root)).toBe("mine.png");
      expect(hintText(r.root)).toBe("我的图片");
      expect(counterText(r.root)).toBe("3 / 5");
      expect(safeRpcStats().pinnedKeyCounts).toBe(1);
      // ±2 邻域：index2 的 ±2 覆盖 index0..4（index3 已缓存、index1 已预载、index0 m1 idx0 为当前最远邻居）。
      expect(readCalls).toContainEqual({ agentId: "a1", kind: "assistant", locator: "m1", index: 1 });
      expect(readCalls).toContainEqual({ agentId: "a1", kind: "assistant", locator: "m1", index: 0 });
      expect(new Set(readCalls.map(c => `${c.kind}:${c.locator}:${c.index}`)).size).toBeLessThanOrEqual(3);
      // 继续向左切到索引 1/0 才按需加载更早历史图，证明可跨多轮滑动到更早图片。
      await press(one(r.root, "qa-image-lightbox-prev"));
      await press(one(r.root, "qa-image-lightbox-prev"));
      await actFlush();
      expect(counterText(r.root)).toBe("1 / 5");
      expect(surfaceLabel(r.root)).toBe("轮一图一");
      expect(captionText(r.root)).toBe("r1a.png");
      expect(one(r.root, "qa-image-lightbox-prev").props.disabled).toBe(true);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
    expect(safeRpcStats().pinnedKeyCounts, "卸载关闭后零 pin 泄漏").toBe(0);
    expect(safeRpcStats().pinnedUris).toBe(0);
  });

  test("R251-chat-2 快速连滑乱序竞态：先切到慢图再切快图，慢响应迟到不得覆盖当前图；pin/unpin 与缓存硬上界维持", async () => {
    installOldRead();
    const pendingRead = new Map<string, any>();
    const readCalls: any[] = [];
    const items = [
      { kind: "assistant", messageId: "m-open", index: 0, alt: "起始图", fileName: "start.png" },
      { kind: "assistant", messageId: "m-slow", index: 0, alt: "慢图二", fileName: "slow2.png" },
      { kind: "assistant", messageId: "m-fast", index: 0, alt: "快图三", fileName: "fast3.png" },
      { kind: "assistant", messageId: "m-last", index: 0, alt: "图四", fileName: "four4.png" },
    ];
    harness.rpcImpls[LIST] = async () => ({ ok: true, items, truncated: false });
    harness.rpcImpls[READ] = (input: any) => {
      readCalls.push(input);
      const key = `${input.locator}:${input.index}`;
      const d = deferred<any>();
      pendingRead.set(key, d);
      return d.promise;
    };
    const r = await renderStructure(h(ChatImageStrip, {
      agentId: "a1", messageId: "m-open", hostId: "h1", theme, text: "[起始图](C:/稿/start.png)",
    } as any));
    try {
      await actFlush();
      const tile = byTestID(r.root, "chat-image-strip-item-0").find((n: any) => typeof n.props?.onPress === "function");
      await press(tile);
      await actFlush();
      expect(counterText(r.root)).toBe("1 / 4");
      expect(surfaceLabel(r.root)).toBe("起始图");
      // R256 ±2 预载：清单返回后只预载 index1（m-slow）与 index2（m-fast），请求在途，仍不触碰 index3。
      expect(readCalls.map(c => `${c.locator}:${c.index}`)).toEqual(["m-slow:0", "m-fast:0"]);
      // 连滑两次：先到 index1（慢图，仍在途），立刻到 index2（快图）。
      await press(one(r.root, "qa-image-lightbox-next"));
      expect(counterText(r.root)).toBe("2 / 4");
      expect(byTestID(r.root, "qa-image-lightbox-loading")).toHaveLength(1);
      expect(safeRpcStats().pinnedKeyCounts).toBe(0);
      await press(one(r.root, "qa-image-lightbox-next"));
      expect(counterText(r.root)).toBe("3 / 4");
      expect(byTestID(r.root, "qa-image-lightbox-loading")).toHaveLength(1);
      expect(readCalls.map(c => `${c.locator}:${c.index}`)).toEqual(["m-slow:0", "m-fast:0", "m-last:0"]);
      // 快图先返回：显示快图三并 pin。
      await act(async () => {
        pendingRead.get("m-fast:0")!.resolve(okImage("session-fast-3"));
        await flush(48);
      });
      expect(surfaceLabel(r.root)).toBe("快图三");
      expect(captionText(r.root)).toBe("fast3.png");
      expect(counterText(r.root)).toBe("3 / 4");
      expect(safeRpcStats().pinnedKeyCounts).toBe(1);
      // 慢图（旧序号）迟到返回：绝不能把当前图回写成慢图二。
      await act(async () => {
        pendingRead.get("m-slow:0")!.resolve(okImage("session-slow-2"));
        await flush(48);
      });
      expect(surfaceLabel(r.root), "迟到旧请求不得回写覆盖当前图").toBe("快图三");
      expect(captionText(r.root)).toBe("fast3.png");
      expect(counterText(r.root)).toBe("3 / 4");
      expect(byTestID(r.root, "qa-image-lightbox-loading")).toHaveLength(0);
      // 迟到末图预载也不改写当前显示；缓存硬上界不变。
      await act(async () => {
        pendingRead.get("m-last:0")?.resolve(okImage("session-last-4"));
        await flush(32);
      });
      expect(surfaceLabel(r.root)).toBe("快图三");
      const stats = safeRpcStats();
      expect(stats.maxEntries).toBe(32);
      expect(stats.maxBytes).toBe(80 * 1024 * 1024);
      expect(stats.size).toBeLessThanOrEqual(32);
      expect(stats.pinnedKeyCounts).toBe(1);
      // 关闭后灯箱 unpin、释放挂载 key，只剩附图条自身 1 个 pinned key。
      await press(one(r.root, "qa-image-preview-close"));
      expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(0);
      const afterClose = safeRpcStats();
      expect(afterClose.pinnedKeyCounts).toBe(0);
      expect(afterClose.pinnedUris).toBe(0);
      expect(afterClose.pinnedKeys).toBe(1);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
    expect(safeRpcStats().pinnedKeyCounts).toBe(0);
    expect(safeRpcStats().pinnedUris).toBe(0);
    expect(safeRpcStats().pinnedKeys).toBe(0);
  });

  test("R251-chat-3 清单失败/异常/仅含当前一张：平滑保持单图灯箱不报错，关闭与既有缓存链路不变", async () => {
    for (const [label, impl] of [
      ["ok:false", async () => ({ ok: false, code: "NOT_FOUND" })],
      ["throw", async () => { throw new Error("network down"); }],
      ["malformed", async () => ({ ok: true, items: "not-array" })],
      ["only-current", async () => ({ ok: true, items: [FULL_ITEMS[4]], truncated: false })],
    ] as const) {
      resetHarness();
      (qaImage as any).resetQaImageCacheForTests();
      installOldRead();
      harness.rpcImpls[LIST] = impl as any;
      const r = await renderStructure(h(ChatImageStrip, {
        agentId: "a1", messageId: "m2", hostId: "h1", theme, text: CHAT_TEXT, compact: false,
      } as any));
      try {
        await actFlush();
        const tile = byTestID(r.root, "chat-image-strip-item-1").find((n: any) => typeof n.props?.onPress === "function");
        await press(tile);
        await actFlush();
        expect(byTestID(r.root, "qa-image-lightbox"), label).toHaveLength(1);
        expect(surfaceLabel(r.root), label).toBe("当前消息图二");
        expect(captionText(r.root), `${label}: 单图回退保持既有 alt 标题`).toBe("当前消息图二");
        expect(counterText(r.root), `${label}: 失败/单图应保持单图 UI`).toBeNull();
        expect(byTestID(r.root, "qa-image-lightbox-prev"), label).toHaveLength(0);
        expect(byTestID(r.root, "qa-image-lightbox-next"), label).toHaveLength(0);
        expect(byTestID(r.root, "qa-image-lightbox-error"), label).toHaveLength(0);
        expect(harness.rpcCalls.filter(c => c.name === READ), `${label}: 单图回退不得调用新读图 RPC`).toEqual([]);
        await press(one(r.root, "qa-image-preview-close"));
        expect(byTestID(r.root, "qa-image-lightbox"), label).toHaveLength(0);
        assertCleanStructure(r.toJSON());
      } finally { await unmountStructure(r); }
    }
  });

  test("R251-chat-4 失败/加载切换：某张图读图失败显示中文提示且仍可继续左右滑到下一张成功图与关闭", async () => {
    installOldRead();
    const items = [
      { kind: "assistant", messageId: "m-open", index: 0, alt: "起始图", fileName: "start.png" },
      { kind: "user", messageId: "u-bad", imageId: "bad", index: 0, alt: "坏图", fileName: "bad.png" },
      { kind: "assistant", messageId: "m-good", index: 0, alt: "好图", fileName: "good.png" },
    ];
    const readCalls: any[] = [];
    harness.rpcImpls[LIST] = async () => ({ ok: true, items, truncated: false });
    harness.rpcImpls[READ] = async (input: any) => {
      readCalls.push(input);
      if (input.locator === "u-bad") return { ok: false, code: "TOO_LARGE" };
      return okImage(`session-${input.locator}-${input.index}`);
    };
    const r = await renderStructure(h(ChatImageStrip, {
      agentId: "a1", messageId: "m-open", hostId: "h1", theme, text: "[起始图](C:/稿/start.png)",
    } as any));
    try {
      await actFlush();
      await press(byTestID(r.root, "chat-image-strip-item-0").find((n: any) => typeof n.props?.onPress === "function"));
      await actFlush();
      await press(one(r.root, "qa-image-lightbox-next"));
      await actFlush();
      expect(counterText(r.root)).toBe("2 / 3");
      expect(byTestID(r.root, "qa-image-lightbox-error")).toHaveLength(1);
      expect(textOf(one(r.root, "qa-image-lightbox-error"))).toMatch(/图片过大/);
      expect(safeRpcStats().pinnedKeyCounts, "失败空 uri 不 pin").toBe(0);
      expect(one(r.root, "qa-image-preview-close")).toBeTruthy();
      // 失败态继续切换到下一张成功图。
      await press(one(r.root, "qa-image-lightbox-next"));
      await actFlush();
      expect(counterText(r.root)).toBe("3 / 3");
      expect(surfaceLabel(r.root)).toBe("好图");
      expect(captionText(r.root)).toBe("good.png");
      expect(byTestID(r.root, "qa-image-lightbox-error")).toHaveLength(0);
      expect(readCalls).toContainEqual({ agentId: "a1", kind: "user", locator: "u-bad", index: 0 });
      expect(readCalls).toContainEqual({ agentId: "a1", kind: "assistant", locator: "m-good", index: 0 });
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R255-qa-curated-cross-topic 真实 QaCuratedFocusScreen：按可见话题顺序汇总全部已加载话题图片，点开任意话题图可跨话题滑切并精确定位", async () => {
    Platform.OS = "web";
    const t1 = topic(1, { title: "主题一", turnIds: ["t1-r1", "t1-r2"], lastAssistantTurnId: "t1-r2", turnCount: 2 });
    const t2 = topic(2, { title: "主题二", turnIds: ["t2-r1", "t2-r2"], lastAssistantTurnId: "t2-r2", turnCount: 2 });
    const roundsByTopic: Record<string, any[]> = {
      "qa-1": [
        { turnId: "t1-r1", blocks: [
          { kind: "text", role: "assistant", text: "主题一第一轮" },
          { kind: "image", role: "assistant", imgRef: "img:t1a", alt: "主题一图A", fileName: "a.png", mimeType: "image/png", size: 4 },
        ] },
        { turnId: "t1-r2", blocks: [
          { kind: "image", role: "assistant", imgRef: "img:t1b", alt: "主题一图B", fileName: "b.png", mimeType: "image/png", size: 4 },
        ] },
      ],
      "qa-2": [
        { turnId: "t2-r1", blocks: [
          { kind: "image", role: "user", imgRef: "img:t2c", alt: "主题二图C", fileName: "c.png", mimeType: "image/png", size: 4 },
        ] },
        { turnId: "t2-r2", blocks: [
          { kind: "image", role: "assistant", imgRef: "img:t2d", alt: "主题二图D", fileName: "d.png", mimeType: "image/png", size: 4 },
        ] },
      ],
    };
    const calls: any[] = [];
    harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
      if (input?.action === "get_topic") {
        const meta = input.topicId === "qa-2" ? t2 : t1;
        return { ok: true, topicMeta: meta, nextCursor: null, source: "archive", contextComplete: true, rounds: roundsByTopic[input.topicId] ?? [] };
      }
      return { ok: true };
    };
    harness.rpcImpls[QA_IMAGE_READ_RPC_NAME] = async (input: any) => {
      calls.push(input);
      return okImage(`r255-${input.topicId}-${input.turnId}-${input.block}-${input.variant ?? "x"}`);
    };
    harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata: { [QA_TOPICS_METADATA_KEY]: qaDoc([t1, t2]) } }] as any;
    const r = await renderStructure(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: { compact: false, platform: "web" }, host: { id: "host-r255", label: "Host R255" },
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
    } as any));
    try {
      await actFlush(80);
      // 两个话题的缩略图均已加载（共 4 张）。
      for (const id of ["qa-image-t1-r1-1", "qa-image-t1-r2-0", "qa-image-t2-r1-0", "qa-image-t2-r2-0"]) {
        expect(byTestID(r.root, id).find((n: any) => typeof n.props?.onPress === "function"), id).toBeTruthy();
      }
      // 从较早话题 qa-1 的第二张图打开：队列应为 [qa-1 图A, qa-1 图B, qa-2 图C, qa-2 图D]，精确定位 2 / 4。
      await press(byTestID(r.root, "qa-image-t1-r2-0").find((n: any) => typeof n.props?.onPress === "function"));
      expect(counterText(r.root)).toBe("2 / 4");
      expect(surfaceLabel(r.root)).toBe("主题一图B");
      expect(captionText(r.root)).toBe("b.png");
      // 下一张跨话题进入 qa-2 的用户图 C。
      await press(one(r.root, "qa-image-lightbox-next"));
      expect(counterText(r.root)).toBe("3 / 4");
      expect(surfaceLabel(r.root)).toBe("主题二图C");
      expect(captionText(r.root)).toBe("c.png");
      expect(hintText(r.root)).toBe("我的图片");
      // 再下一张到 qa-2 的最后一张 AI 图 D。
      await press(one(r.root, "qa-image-lightbox-next"));
      expect(counterText(r.root)).toBe("4 / 4");
      expect(surfaceLabel(r.root)).toBe("主题二图D");
      expect(hintText(r.root)).toBe("AI 附图");
      expect(one(r.root, "qa-image-lightbox-next").props.disabled).toBe(true);
      // 上一张跨回 qa-1 图B、再上一张到 qa-1 首图 A。
      await press(one(r.root, "qa-image-lightbox-prev"));
      expect(counterText(r.root)).toBe("3 / 4");
      await press(one(r.root, "qa-image-lightbox-prev"));
      expect(counterText(r.root)).toBe("2 / 4");
      expect(surfaceLabel(r.root)).toBe("主题一图B");
      await press(one(r.root, "qa-image-lightbox-prev"));
      expect(counterText(r.root)).toBe("1 / 4");
      expect(surfaceLabel(r.root)).toBe("主题一图A");
      expect(one(r.root, "qa-image-lightbox-prev").props.disabled).toBe(true);
      await press(one(r.root, "qa-image-preview-close"));
      // 从较晚话题 qa-2 的第一张图重新打开：初始定位仍精确到跨话题队列第 3 张。
      await press(byTestID(r.root, "qa-image-t2-r1-0").find((n: any) => typeof n.props?.onPress === "function"));
      expect(counterText(r.root)).toBe("3 / 4");
      expect(surfaceLabel(r.root)).toBe("主题二图C");
      expect(calls.length).toBe(4);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R255-r2-modal-neighbors 原生 QaCuratedFocusScreen 与 QaFocusScreen：灯箱一律包进 RN Modal overFullScreen 隔离宿主侧栏右滑，并向分页器透传 ±1 相邻图 URI/alt", async () => {
    Platform.OS = "ios";
    const { calls, topic: t } = installQaRpc();
    harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata: { [QA_TOPICS_METADATA_KEY]: qaDoc([t]) } }] as any;
    const layout = { compact: true, platform: "ios", width: 390, height: 844, safeAreaInsets: { top: 59 } };
    for (const screen of ["curated", "legacy"] as const) {
      const props = screen === "curated"
        ? { agentId: "a1", params: { agentId: "a1" }, theme, layout, host: { id: "host-r255-r2", label: "Host R255 r2" }, navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn() }
        : { agentId: "a1", topicId: "qa-1", params: { agentId: "a1", topicId: "qa-1" }, theme, layout, host: { id: "host-r255-r2", label: "Host R255 r2" }, navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn() };
      const r = await renderStructure(h(screen === "curated" ? QaCuratedFocusScreen : QaFocusScreen, props as any));
      try {
        await actFlush(80);
        const thumb = byTestID(r.root, "qa-image-t-r2-0").find((n: any) => typeof n.props?.onPress === "function");
        expect(thumb, `${screen} 应渲染多轮图片缩略图`).toBeTruthy();
        await press(thumb);
        await actFlush(64);
        expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(1);
        const modals = r.root.findAll((n: any) => n.type === "Modal");
        expect(modals.length, `${screen} 原生灯箱必须包进 RN Modal 以隔绝宿主 Drawer 侧滑`).toBe(1);
        const modal = modals[0]!;
        expect(modal.props.visible).toBe(true);
        expect(modal.props.transparent).toBe(true);
        expect(modal.props.animationType).toBe("none");
        expect(modal.props.presentationStyle).toBe("overFullScreen");
        expect(modal.props.statusBarTranslucent).toBe(true);
        expect(typeof modal.props.onRequestClose).toBe("function");
        expect(modal.findAll((n: any) => n.props?.testID === "qa-image-lightbox").length, `${screen} 灯箱必须位于 Modal 子树内`).toBe(1);
        const lightboxes = r.root.findAllByType(QaImageLightbox as any);
        expect(lightboxes.length, `${screen} 应挂载 QaImageLightbox`).toBeGreaterThanOrEqual(1);
        const lb = lightboxes[0]!;
        expect(lb.props.prevAlt, `${screen} 上一张 alt`).toBe("图一");
        expect(lb.props.nextAlt, `${screen} 下一张 alt`).toBe("图三");
        expect(typeof lb.props.prevUri, `${screen} 应透传已缓存上一张 URI`).toBe("string");
        expect(lb.props.prevUri.length).toBeGreaterThan(0);
        expect(typeof lb.props.nextUri, `${screen} 应透传已缓存下一张 URI`).toBe("string");
        expect(lb.props.nextUri.length).toBeGreaterThan(0);
        expect(one(r.root, "qa-image-lightbox-pager").props.pagingEnabled).toBe(true);
        expect(calls.length, `${screen} 相邻图复用既有缓存与 ±1 预载，零额外 RPC`).toBe(4);
        await press(one(r.root, "qa-image-lightbox-bottom-close"));
        expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(0);
        assertCleanStructure(r.toJSON());
      } finally { await unmountStructure(r); }
    }
  });

  test("R256-assistant-inline-filmstrip 含 2 张连续 ![Image] 的聊天消息只渲染全宽 chat-inline-image-*、零重复 chat-image-strip；点击大图进入 ChatGalleryLightbox 多图连滑+胶片条，filmstrip 仅 ±2 预载不批量拉全、点击第 7 张直跳并同步高亮", async () => {
    Platform.OS = "ios";
    const items = [
      { kind: "assistant", messageId: "m1", index: 0, alt: "旧图零", fileName: "old0.png" },
      { kind: "assistant", messageId: "m1", index: 1, alt: "旧图一", fileName: "old1.png" },
      { kind: "assistant", messageId: "m1", index: 2, alt: "旧图二", fileName: "old2.png" },
      { kind: "assistant", messageId: "m1", index: 3, alt: "旧图三", fileName: "old3.png" },
      { kind: "assistant", messageId: "ma", index: 0, alt: "大图一", fileName: "a.png" },
      { kind: "assistant", messageId: "ma", index: 1, alt: "大图二", fileName: "b.png" },
      { kind: "assistant", messageId: "m2", index: 0, alt: "旧图六", fileName: "old6.png" },
      { kind: "assistant", messageId: "m2", index: 1, alt: "旧图七", fileName: "old7.png" },
    ];
    const readCalls: any[] = [];
    harness.rpcImpls[LIST] = async () => ({ ok: true, items, truncated: false });
    harness.rpcImpls[READ] = async (input: any) => {
      readCalls.push(input);
      return okImage(`r256-${input.kind}-${input.locator}-${input.index}`);
    };
    harness.rpcImpls[OLD] = async (input: any) => okImage(`r256-old-${input.messageId}-${input.index}`);
    const text = "说明文字\n![大图一](C:/稿/a.png)\n![大图二](C:/稿/b.png)";
    const r = await renderStructure(h(ChatAssistantBody, {
      agentId: "a1", messageId: "ma", hostId: "h1", theme, text, layout: { compact: false, platform: "web", safeAreaInsets: { top: 0 } },
    } as any));
    try {
      await actFlush();
      expect(byTestID(r.root, "chat-inline-image-0")).toHaveLength(1);
      expect(byTestID(r.root, "chat-inline-image-1")).toHaveLength(1);
      expect(byTestID(r.root, "chat-image-strip"), "已由宿主/插件渲染的 ![Image] 大图绝不再重复挂缩略图条").toHaveLength(0);
      expect(readCalls.map(c => ({ k: c.kind, l: c.locator, i: c.index }))).toEqual([
        { k: "assistant", l: "ma", i: 0 }, { k: "assistant", l: "ma", i: 1 },
      ]);
      // 点击第一张大图直接弹出我们自己的多图灯箱，精确定位到 gallery index 4（全局第5张）。
      const first = byTestID(r.root, "chat-inline-image-0").find((n: any) => typeof n.props?.onPress === "function");
      expect(first).toBeTruthy();
      await press(first);
      expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(1);
      expect(counterText(r.root)).toBe("5 / 8");
      expect(surfaceLabel(r.root)).toBe("大图一");
      expect(byTestID(r.root, "qa-image-lightbox-pager")).toHaveLength(1);
      expect(one(r.root, "qa-image-lightbox-filmstrip").type).toBe("ScrollView");
      expect(byTestID(r.root, "qa-image-lightbox-filmstrip").length).toBe(1);
      for (let i = 0; i < 8; i += 1) expect(byTestID(r.root, `qa-image-lightbox-filmstrip-item-${i}`), `filmstrip item ${i}`).toHaveLength(1);
      const item4 = one(r.root, "qa-image-lightbox-filmstrip-item-4");
      expect(item4.props.accessibilityRole).toBe("button");
      expect(item4.props.accessibilityLabel).toBe("查看第 5 张：大图一");
      expect(item4.props.accessibilityState).toEqual({ selected: true });
      const style4 = Array.isArray(item4.props.style) ? Object.assign({}, ...item4.props.style) : item4.props.style;
      expect(style4.borderWidth).toBe(2);
      expect(style4.borderColor).toBe(theme.colors.accent);
      expect(style4.height).toBeGreaterThanOrEqual(44);
      expect(style4.width).toBeGreaterThanOrEqual(52);
      expect(one(r.root, "qa-image-lightbox-filmstrip-item-3").props.accessibilityState).toEqual({ selected: false });
      // 仅按需读当前（已由大图缓存命中）+ ±2 邻居（最多4张相邻）：总 READ 仅 5 次，绝不为 filmstrip 批量拉全 8 张。
      expect(readCalls.length).toBe(5);
      const requested = readCalls.map(c => `${c.kind}:${c.locator}:${c.index}`).sort();
      expect(requested).toEqual([
        "assistant:m1:2", "assistant:m1:3", "assistant:m2:0", "assistant:ma:0", "assistant:ma:1",
      ]);
      expect(requested.includes("assistant:m1:0")).toBe(false);
      expect(requested.includes("assistant:m1:1")).toBe(false);
      expect(requested.includes("assistant:m2:1")).toBe(false);
      // 命中缓存的相邻 ±2 缩略图显示真实微缩图；远端未缓存位置显示轻量编号卡片，不发起 RPC。
      expect(byTestID(r.root, "qa-image-lightbox-filmstrip-fallback-4")).toHaveLength(0);
      expect(byTestID(r.root, "qa-image-lightbox-filmstrip-fallback-0")).toHaveLength(1);
      expect(textOf(one(r.root, "qa-image-lightbox-filmstrip-fallback-0"))).toBe("1");
      expect(byTestID(r.root, "qa-image-lightbox-filmstrip-fallback-2")).toHaveLength(0);
      // 点第 7 张缩略图（index6）→ 立即直跳 7/8、当前高亮切换、不关闭灯箱；并立即预载其新 ±2 邻居。
      const callsBeforeJump = readCalls.length;
      const item6 = byTestID(r.root, "qa-image-lightbox-filmstrip-item-6").find((n: any) => typeof n.props?.onPress === "function");
      expect(item6).toBeTruthy();
      await press(item6);
      expect(counterText(r.root)).toBe("7 / 8");
      expect(surfaceLabel(r.root)).toBe("旧图六");
      expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(1);
      expect(one(r.root, "qa-image-lightbox-filmstrip-item-6").props.accessibilityState).toEqual({ selected: true });
      expect(one(r.root, "qa-image-lightbox-filmstrip-item-4").props.accessibilityState).toEqual({ selected: false });
      const style6 = one(r.root, "qa-image-lightbox-filmstrip-item-6").props.style;
      const flat6 = Array.isArray(style6) ? Object.assign({}, ...style6) : style6;
      expect(flat6.borderColor).toBe(theme.colors.accent);
      const readAfterJump = readCalls.slice(callsBeforeJump).map(c => `${c.kind}:${c.locator}:${c.index}`).sort();
      expect(readAfterJump).toEqual(["assistant:m2:1"]);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R256-link-strip-mixed 同消息混排 ![大图] + 2 条纯链接：大图与链接缩略图同时存在且不重复；点击大图按 galleryIndex 定位第1张，点击链接缩略图按 stripIndex 精确跳到第2张（绝不被同消息 index0 大图错配），不误关闭", async () => {
    const mixedItems = [
      { kind: "assistant", messageId: "mixed", index: 0, alt: "大图甲", fileName: "a.png" },
      { kind: "assistant", messageId: "mixed", index: 1, alt: "链接乙", fileName: "b.png", stripIndex: 0 },
      { kind: "assistant", messageId: "mixed", index: 2, alt: "链接丙", fileName: "c.png", stripIndex: 1 },
    ];
    const readCalls: any[] = [];
    const oldCalls: any[] = [];
    harness.rpcImpls[LIST] = async () => ({ ok: true, items: mixedItems, truncated: false });
    harness.rpcImpls[READ] = async (input: any) => {
      readCalls.push(input);
      return okImage(`r256-mixed-${input.kind}-${input.locator}-${input.index}`);
    };
    harness.rpcImpls[OLD] = async (input: any) => {
      oldCalls.push(input);
      return okImage(`r256-old-link-${input.messageId}-${input.index}`);
    };
    const text = "开场 ![大图甲](C:/稿/a.png)\n[链接乙](C:/稿/b.png)\n[链接丙](C:/稿/c.png)";
    const r = await renderStructure(h(ChatAssistantBody, {
      agentId: "a1", messageId: "mixed", hostId: "h1", theme, text, layout: { compact: false, platform: "web" },
    } as any));
    try {
      await actFlush();
      expect(byTestID(r.root, "chat-inline-image-0")).toHaveLength(1);
      expect(byTestID(r.root, "chat-image-strip")).toHaveLength(1);
      expect(byTestID(r.root, "chat-image-strip-item-0")).toHaveLength(1);
      expect(byTestID(r.root, "chat-image-strip-item-1")).toHaveLength(1);
      // 大图甲的 galleryIndex=0 不占链接 strip 索引；strip 只发 OLD 0/1，inline 大图只发 READ gallery index0。
      expect(oldCalls.map(c => c.index).sort()).toEqual([0, 1]);
      expect(readCalls.map(c => `${c.kind}:${c.locator}:${c.index}`)).toEqual(["assistant:mixed:0"]);
      // 点击链接乙缩略图（stripIndex 0，但服务端 gallery index 是1）：优先 stripIndex 精确定位 → 2/3 链接乙。
      const tile0 = byTestID(r.root, "chat-image-strip-item-0").find((n: any) => typeof n.props?.onPress === "function");
      await press(tile0);
      expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(1);
      expect(counterText(r.root)).toBe("2 / 3");
      expect(surfaceLabel(r.root)).toBe("链接乙");
      expect(byTestID(r.root, "qa-image-lightbox-filmstrip")).toHaveLength(1);
      expect(one(r.root, "qa-image-lightbox-filmstrip-item-1").props.accessibilityState).toEqual({ selected: true });
      // 点击胶片第1张（大图甲）→ 1/3；关闭；再点大图本体同样精确到 1/3（gallery 匹配，不被 stripIndex 错配）。
      await press(byTestID(r.root, "qa-image-lightbox-filmstrip-item-0").find((n: any) => typeof n.props?.onPress === "function"));
      expect(counterText(r.root)).toBe("1 / 3");
      expect(surfaceLabel(r.root)).toBe("大图甲");
      await press(one(r.root, "qa-image-preview-close"));
      expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(0);
      const inline = byTestID(r.root, "chat-inline-image-0").find((n: any) => typeof n.props?.onPress === "function");
      await press(inline);
      expect(counterText(r.root)).toBe("1 / 3");
      expect(surfaceLabel(r.root)).toBe("大图甲");
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R256-r2-MF03 生产调用形态不显式传 compact：移动原生自动紧凑，纯链接瓦片 72×56，点击打开紧凑多图底栏含 ‹/› 与原生底部关闭、无左右悬浮箭头", async () => {
    Platform.OS = "ios";
    const oldCalls: any[] = [];
    const readCalls: any[] = [];
    harness.rpcImpls[LIST] = async () => ({
      ok: true, truncated: false, items: [
        { kind: "assistant", messageId: "m-native", index: 0, alt: "原生链接一", fileName: "pc-a.png", stripIndex: 0 },
        { kind: "assistant", messageId: "m-native", index: 1, alt: "原生链接二", fileName: "pc-b.png", stripIndex: 1 },
      ],
    });
    harness.rpcImpls[OLD] = async (input: any) => { oldCalls.push(input); return okImage(`pc-old-${input.index}`); };
    harness.rpcImpls[READ] = async (input: any) => { readCalls.push(input); return okImage(`pc-read-${input.index}`); };
    const text = "请看两份交付稿：\n[链接甲](C:/稿/pc-a.png)\n[链接乙](C:/稿/pc-b.png)";
    const r = await renderStructure(h(ChatAssistantBody, {
      agentId: "a1", messageId: "m-native", hostId: "h1", theme, text,
      layout: { compact: false, platform: "web", safeAreaInsets: { top: 59 } },
    } as any));
    try {
      await actFlush();
      const tile = byTestID(r.root, "chat-image-strip-item-0").find((n: any) => typeof n.props?.onPress === "function");
      expect(tile).toBeTruthy();
      const rawStyle = typeof tile.props.style === "function" ? tile.props.style({ pressed: false }) : tile.props.style;
      const tileStyle = Array.isArray(rawStyle) ? Object.assign({}, ...rawStyle.filter(Boolean)) : rawStyle;
      expect(tileStyle.width, "原生生产调用不传 compact 时瓦片必须自动为紧凑 72 宽").toBe(72);
      expect(tileStyle.height, "原生生产调用不传 compact 时瓦片必须自动为紧凑 56 高").toBe(56);
      expect(oldCalls.map(c => c.index).sort()).toEqual([0, 1]);
      await press(tile);
      // ScrollView 夹具实例退化为普通节点；通过测试树中的真实 Pressable 点击同款链接瓦片并验证打开紧凑灯箱。
      const tileNodes = r.root.findAll((n: any) => n.props?.testID === "chat-image-strip-item-0" && typeof n.props?.onPress === "function");
      expect(tileNodes.length).toBeGreaterThanOrEqual(1);
      if (byTestID(r.root, "qa-image-lightbox").length === 0) {
        // react-native ScrollView mock may render children as data props; Pressable onPress still exists on tile composite.
        await press(tileNodes[0]);
      }
      expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(1);
      expect(counterText(r.root)).toBe("1 / 2");
      const swipeControls = one(r.root, "qa-image-lightbox-swipe-controls");
      expect(swipeControls.findAll((n: any) => n.props?.testID === "qa-image-lightbox-prev").length).toBeGreaterThanOrEqual(1);
      expect(swipeControls.findAll((n: any) => n.props?.testID === "qa-image-lightbox-next").length).toBeGreaterThanOrEqual(1);
      expect(byTestID(r.root, "qa-image-lightbox-prev").length).toBe(1);
      expect(byTestID(r.root, "qa-image-lightbox-next").length).toBe(1);
      expect(byTestID(r.root, "qa-image-lightbox-bottom-close").length, "原生紧凑灯箱包含拇指可达底部关闭按钮").toBe(1);
      // Compact native bottom buttons are 44x44 and controls sit at the native compact safe inset (34).
      const controls = one(r.root, "qa-image-lightbox-controls");
      const controlsStyle = Array.isArray(controls.props.style) ? Object.assign({}, ...controls.props.style.filter(Boolean)) : controls.props.style;
      expect(controlsStyle.bottom).toBe(34);
      const prevStyleRaw = one(r.root, "qa-image-lightbox-prev").props.style;
      const prevStyle = Array.isArray(prevStyleRaw) ? Object.assign({}, ...prevStyleRaw.filter(Boolean)) : prevStyleRaw;
      expect(prevStyle.width).toBe(44);
      expect(prevStyle.height).toBe(44);
      expect(byTestID(r.root, "qa-image-lightbox-prev").some((n: any) => n.props?.testID === "qa-image-lightbox-prev" && n.props?.style?.position === "absolute" && n.props?.style?.left === 16)).toBe(false);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R256-r2-S03 纯 inline 多消息缓存命名空间统一：两条消息大图已由 ChatAssistantBody 缓存，打开任一 inline 多图相册时另一消息相邻大图零新增 READ RPC、不占双份缓存", async () => {
    Platform.OS = "ios";
    const text1 = "消息一\n![内联甲](C:/稿/il1.png)";
    const text2 = "消息二\n![内联乙](C:/稿/il2.png)";
    const items = [
      { kind: "assistant", messageId: "m-il1", index: 0, alt: "内联甲", fileName: "il1.png", textHash: chatMessageTextHash(text1) },
      { kind: "assistant", messageId: "m-il2", index: 0, alt: "内联乙", fileName: "il2.png", textHash: chatMessageTextHash(text2) },
    ];
    const readCalls: any[] = [];
    harness.rpcImpls[LIST] = async () => ({ ok: true, items, truncated: false });
    harness.rpcImpls[READ] = async (input: any) => {
      readCalls.push(input);
      return okImage(`r256r2-s03-${input.locator}-${input.index}`);
    };
    harness.rpcImpls[OLD] = async () => okImage("should-not-call-old");
    const r = await renderStructure(h(Fragment, null,
      h(ChatAssistantBody, { agentId: "a1", messageId: "m-il1", hostId: "h1", theme, text: text1, layout: { compact: false, platform: "web" } } as any),
      h(ChatAssistantBody, { agentId: "a1", messageId: "m-il2", hostId: "h1", theme, text: text2, layout: { compact: false, platform: "web" } } as any),
    ));
    try {
      await actFlush();
      expect(readCalls.map(c => `${c.kind}:${c.locator}:${c.index}`).sort()).toEqual(["assistant:m-il1:0", "assistant:m-il2:0"]);
      const firstInline = byTestID(r.root, "chat-inline-image-0").find((n: any) => typeof n.props?.onPress === "function");
      expect(firstInline).toBeTruthy();
      await press(firstInline);
      expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(1);
      expect(counterText(r.root)).toBe("1 / 2");
      await actFlush();
      // Gallery neighbor m-il2#0 is preloaded under the same inline namespace already cached by its body: no extra READ.
      expect(readCalls.map(c => `${c.kind}:${c.locator}:${c.index}`).sort()).toEqual(["assistant:m-il1:0", "assistant:m-il2:0"]);
      expect(safeRpcStats().pinnedKeyCounts).toBe(1);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R256-r2-S03b 新服务端带 stripIndex 的链接入口打开整场相册：所有非 stripBacked 助手项统一复用 inline 命名空间，纯 inline 邻图零新增 READ RPC", async () => {
    Platform.OS = "ios";
    const linkText = "链接消息\n[链接首图](C:/稿/link0.png)";
    const il1Text = "消息一\n![内联甲](C:/稿/il1.png)";
    const il2Text = "消息二\n![内联乙](C:/稿/il2.png)";
    const items = [
      { kind: "assistant", messageId: "m-link", index: 0, alt: "链接首图", fileName: "link0.png", stripIndex: 0, textHash: chatMessageTextHash(linkText) },
      { kind: "assistant", messageId: "m-il1", index: 0, alt: "内联甲", fileName: "il1.png", textHash: chatMessageTextHash(il1Text) },
      { kind: "assistant", messageId: "m-il2", index: 0, alt: "内联乙", fileName: "il2.png", textHash: chatMessageTextHash(il2Text) },
    ];
    const readCalls: any[] = [];
    const oldCalls: any[] = [];
    harness.rpcImpls[LIST] = async () => ({ ok: true, items, truncated: false });
    harness.rpcImpls[READ] = async (input: any) => { readCalls.push(input); return okImage(`r256r2-s03b-${input.locator}-${input.index}`); };
    harness.rpcImpls[OLD] = async (input: any) => { oldCalls.push(input); return okImage(`r256r2-s03b-old-${input.messageId}-${input.index}`); };
    const body = (messageId: string, text: string) => h(ChatAssistantBody, { agentId: "a1", messageId, hostId: "h1", theme, text, layout: { compact: false, platform: "web" } } as any);
    const r = await renderStructure(h(Fragment, null,
      body("m-link", linkText),
      body("m-il1", il1Text),
      body("m-il2", il2Text),
    ));
    try {
      await actFlush();
      expect(oldCalls.map(c => `${c.messageId}:${c.index}`)).toEqual(["m-link:0"]);
      expect(readCalls.map(c => `${c.kind}:${c.locator}:${c.index}`).sort()).toEqual(["assistant:m-il1:0", "assistant:m-il2:0"]);
      const tile = byTestID(r.root, "chat-image-strip-item-0").find((n: any) => typeof n.props?.onPress === "function");
      expect(tile).toBeTruthy();
      await press(tile);
      expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(1);
      expect(counterText(r.root)).toBe("1 / 3");
      await actFlush();
      expect(readCalls.map(c => `${c.kind}:${c.locator}:${c.index}`).sort(), "new-server strip entry must reuse already cached inline keys for all non-stripBacked neighbors").toEqual(["assistant:m-il1:0", "assistant:m-il2:0"]);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R256-r2-O01 纯文字/仅 inline 消息不挂载 ChatImageStrip（单次预计算提取，不重复解析/无多余订阅）；纯链接消息透传同一预计算 extraction 给 ChatImageStrip", async () => {
    harness.rpcImpls[OLD] = async (input: any) => okImage(`r256r2-o01-old-${input.index}`);
    harness.rpcImpls[READ] = async (input: any) => okImage(`r256r2-o01-read-${input.index}`);
    harness.rpcImpls[LIST] = async () => ({ ok: true, items: [], truncated: false });
    const pure = await renderStructure(h(ChatAssistantBody, {
      agentId: "a1", messageId: "m-pure", hostId: "h1", theme, text: "纯文字消息，没有任何本地图片。", layout: { compact: false, platform: "web" },
    } as any));
    try {
      await actFlush();
      expect(pure.root.findAllByType(ChatImageStrip), "纯文字消息不渲染/不订阅 ChatImageStrip").toHaveLength(0);
      expect(byTestID(pure.root, "chat-image-strip")).toHaveLength(0);
    } finally { await unmountStructure(pure); }
    const inlineOnly = await renderStructure(h(ChatAssistantBody, {
      agentId: "a1", messageId: "m-inline-only", hostId: "h1", theme, text: "仅内联大图\n![仅内联](C:/稿/o01-inline.png)", layout: { compact: false, platform: "web" },
    } as any));
    try {
      await actFlush();
      expect(byTestID(inlineOnly.root, "chat-inline-image-0")).toHaveLength(1);
      expect(inlineOnly.root.findAllByType(ChatImageStrip), "仅 inline 大图消息没有纯链接，不挂载 ChatImageStrip").toHaveLength(0);
    } finally { await unmountStructure(inlineOnly); }
    const links = await renderStructure(h(ChatAssistantBody, {
      agentId: "a1", messageId: "m-links-only", hostId: "h1", theme, text: "纯链接\n[链接一](C:/稿/o01-l1.png)\n[链接二](C:/稿/o01-l2.png)", layout: { compact: false, platform: "web" },
    } as any));
    try {
      await actFlush();
      const strips = links.root.findAllByType(ChatImageStrip);
      expect(strips).toHaveLength(1);
      expect(strips[0].props.extraction, "ChatAssistantBody 必须把预计算 extraction 透传给 ChatImageStrip，避免二次解析").toBeTruthy();
      expect(strips[0].props.extraction.items).toHaveLength(2);
      expect(byTestID(links.root, "chat-image-strip-item-0")).toHaveLength(1);
      expect(byTestID(links.root, "chat-image-strip-item-1")).toHaveLength(1);
    } finally { await unmountStructure(links); }
  });
});

/* ------------------------- 问答多轮图片队列 ------------------------- */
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
const QA_ROUNDS = [
  { turnId: "t-r1", blocks: [
    { kind: "text", role: "assistant", text: "第一轮回复" },
    { kind: "image", role: "assistant", imgRef: "img:r1", alt: "图一", fileName: "one.png", mimeType: "image/png", size: 4 },
  ] },
  { turnId: "t-r2", blocks: [
    { kind: "image", role: "user", imgRef: "img:r2a", alt: "图二", fileName: "two.png", mimeType: "image/png", size: 4 },
    { kind: "text", role: "assistant", text: "第二轮说明" },
    { kind: "image", role: "assistant", imgRef: "img:r2b", alt: "图三", fileName: "three.png", mimeType: "image/png", size: 4 },
  ] },
  { turnId: "t-r3", blocks: [
    { kind: "image", role: "assistant", imgRef: "img:r3", alt: "图四", fileName: "four.png", mimeType: "image/png", size: 4 },
  ] },
];

function installQaRpc() {
  const calls: any[] = [];
  const t = topic(1, { title: "多轮图片主题", turnIds: ["t-r1", "t-r2", "t-r3"], lastAssistantTurnId: "t-r3", turnCount: 3 });
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input?.action === "get_topic") {
      return {
        ok: true, topicMeta: t, nextCursor: null, source: "archive", contextComplete: true, rounds: QA_ROUNDS,
      };
    }
    return { ok: true };
  };
  harness.rpcImpls[QA_IMAGE_READ_RPC_NAME] = async (input: any) => {
    calls.push(input);
    return okImage(`qa-${input.turnId}-${input.block}-${input.variant ?? "x"}`);
  };
  return { calls, topic: t };
}

describe("R251 问答面板同主题多轮图片队列", () => {
  test("R251-qa-curated 真实 QaCuratedFocusScreen：汇总已加载多轮图片队列，点击定位后按钮/方向键无缝切换并可关闭", async () => {
    Platform.OS = "web";
    const { calls, topic: t } = installQaRpc();
    harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata: { [QA_TOPICS_METADATA_KEY]: qaDoc([t]) } }] as any;
    const r = await renderStructure(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: { compact: false, platform: "web" }, host: { id: "host-r251", label: "Host R251" },
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
    } as any));
    try {
      await actFlush(64);
      const thumbIds = ["qa-image-t-r1-1", "qa-image-t-r2-0", "qa-image-t-r2-2", "qa-image-t-r3-0"];
      for (const id of thumbIds) expect(byTestID(r.root, id).find((n: any) => typeof n.props?.onPress === "function"), id).toBeTruthy();
      expect(calls.filter(c => c.variant === "thumb").length).toBe(4);
      // 点击第二轮第一张图（队列第 2 张）：灯箱应以当前主题已加载全部 4 张多轮图为队列。
      await press(byTestID(r.root, "qa-image-t-r2-0").find((n: any) => typeof n.props?.onPress === "function"));
      expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(1);
      expect(counterText(r.root)).toBe("2 / 4");
      expect(surfaceLabel(r.root)).toBe("图二");
      expect(captionText(r.root)).toBe("two.png");
      expect(hintText(r.root)).toBe("我的图片");
      expect(one(r.root, "qa-image-lightbox-prev").props.disabled).toBe(false);
      expect(one(r.root, "qa-image-lightbox-next").props.disabled).toBe(false);
      // 点击下一张 → 图三（同一轮第二张）。
      await press(one(r.root, "qa-image-lightbox-next"));
      expect(counterText(r.root)).toBe("3 / 4");
      expect(surfaceLabel(r.root)).toBe("图三");
      expect(captionText(r.root)).toBe("three.png");
      expect(hintText(r.root)).toBe("AI 附图");
      // 键盘 ArrowRight → 图四（下一轮）。
      await act(async () => { one(r.root, "qa-image-lightbox").props.onKeyDown({ key: "ArrowRight", preventDefault: vi.fn() }); });
      expect(counterText(r.root)).toBe("4 / 4");
      expect(surfaceLabel(r.root)).toBe("图四");
      expect(captionText(r.root)).toBe("four.png");
      expect(one(r.root, "qa-image-lightbox-next").props.disabled).toBe(true);
      // 连续 ArrowLeft/点击上一张回到更早多轮图一并禁用首张。
      await act(async () => { one(r.root, "qa-image-lightbox").props.onKeyDown({ key: "ArrowLeft", preventDefault: vi.fn() }); });
      expect(counterText(r.root)).toBe("3 / 4");
      await press(one(r.root, "qa-image-lightbox-prev"));
      expect(counterText(r.root)).toBe("2 / 4");
      await press(one(r.root, "qa-image-lightbox-prev"));
      expect(counterText(r.root)).toBe("1 / 4");
      expect(surfaceLabel(r.root)).toBe("图一");
      expect(captionText(r.root)).toBe("one.png");
      expect(one(r.root, "qa-image-lightbox-prev").props.disabled).toBe(true);
      // 缩略图已进既有缓存：切换全程零新增 QA_IMAGE_READ RPC（复用缓存而非重复读取）。
      expect(calls.length, "全部队列图片应复用既有 QA 图片缓存命中").toBe(4);
      // 关闭灯箱，预览状态清空。
      await press(one(r.root, "qa-image-preview-close"));
      expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(0);
      expect(byTestID(r.root, "qa-image-t-r2-0").length).toBeGreaterThanOrEqual(1);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });

  test("R251-qa-legacy 旧 QaFocusScreen：同样汇总当前主题多轮图片队列并支持按钮/方向键切换，保留 R249 安全区关闭", async () => {
    Platform.OS = "ios";
    const { calls, topic: t } = installQaRpc();
    harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata: { [QA_TOPICS_METADATA_KEY]: qaDoc([t]) } }] as any;
    const layout = { compact: true, platform: "ios", width: 390, height: 844, safeAreaInsets: { top: 59 } };
    const r = await renderStructure(h(QaFocusScreen, {
      agentId: "a1", topicId: "qa-1", params: { agentId: "a1", topicId: "qa-1" }, theme, layout, host: { id: "host-r251", label: "Host R251" },
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
    } as any));
    try {
      await actFlush(64);
      const thumb = byTestID(r.root, "qa-image-t-r2-2").find((n: any) => typeof n.props?.onPress === "function");
      expect(thumb, "旧专注页应渲染多轮图片缩略图").toBeTruthy();
      await press(thumb);
      expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(1);
      expect(counterText(r.root)).toBe("3 / 4");
      expect(surfaceLabel(r.root)).toBe("图三");
      // 原生紧凑多图：计数器与关闭同一 closeTop=71pt 安全区避让；R255 底栏新增 44×44 prev/next 点按入口，底栏拇指关闭保留。
      const closeTop = (() => {
        const style = one(r.root, "qa-image-lightbox-close").props.style;
        return Array.isArray(style) ? Object.assign({}, ...style).top : style.top;
      })();
      const counterStyle = one(r.root, "qa-image-lightbox-counter").props.style;
      const counterTop = Array.isArray(counterStyle) ? Object.assign({}, ...counterStyle).top : counterStyle.top;
      expect(closeTop).toBe(71);
      expect(counterTop).toBe(71);
      expect(byTestID(r.root, "qa-image-lightbox-prev").length).toBeGreaterThanOrEqual(1);
      expect(byTestID(r.root, "qa-image-lightbox-next").length).toBeGreaterThanOrEqual(1);
      expect(flatMin(one(r.root, "qa-image-lightbox-prev"))).toBeGreaterThanOrEqual(44);
      expect(flatMin(one(r.root, "qa-image-lightbox-next"))).toBeGreaterThanOrEqual(44);
      expect(flatMin(one(r.root, "qa-image-lightbox-bottom-close"))).toBeGreaterThanOrEqual(44);
      // R255 r2：原生多图水平滑动归外层原生分页器（不再走被 UIScrollView 吞掉的 stage onTouch*）：
      // 先实测页宽 390，再模拟停稳在左页（下一张图四）→ 4/4，停稳在右页（上一张回图三）→ 3/4。
      const pager = () => one(r.root, "qa-image-lightbox-pager");
      await act(async () => { pager().props.onLayout({ nativeEvent: { layout: { width: 390, height: 844 } } }); });
      const slotStyle = one(r.root, "qa-image-lightbox-slot-current").props.style;
      const flatSlot = Array.isArray(slotStyle) ? Object.assign({}, ...slotStyle) : slotStyle;
      const pageWidth = Number(flatSlot.width);
      expect(pageWidth).toBe(390);
      await act(async () => {
        pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 780, y: 0 } } });
        await flush(16);
      });
      expect(counterText(r.root)).toBe("4 / 4");
      expect(surfaceLabel(r.root)).toBe("图四");
      await act(async () => {
        pager().props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0, y: 0 } } });
        await flush(16);
      });
      expect(counterText(r.root)).toBe("3 / 4");
      expect(surfaceLabel(r.root)).toBe("图三");
      expect(calls.length).toBe(4);
      // 底部拇指关闭仍可关闭整个预览。
      await press(one(r.root, "qa-image-lightbox-bottom-close"));
      expect(byTestID(r.root, "qa-image-lightbox")).toHaveLength(0);
      assertCleanStructure(r.toJSON());
    } finally { await unmountStructure(r); }
  });
});

function flatMin(node: any): number {
  const style = typeof node.props.style === "function" ? node.props.style({ pressed: false }) : node.props.style;
  const flat = Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : (style ?? {});
  return flat.minWidth ?? 0;
}
