import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ChatImageContract from "../../shared/chat-image-contract.ts";
import {
  extractChatStripImageCandidates,
  extractChatGalleryAssistantCandidates,
  splitChatAssistantBlocks,
  CHAT_IMAGE_STRIP_MAX_INDEX,
} from "../../shared/chat-image-strip.ts";
import { chatGalleryUserImageCacheKey, chatInlineImageCacheKey, chatStripImageCacheKey } from "../../client/chat/chat-image-cache-keys.ts";

/**
 * R256 / REQ-124 (red-first): main-chat dedupe + pure-link strip + whole-message gallery candidates
 * + inline-image split AST + shared cache-key namespacing. Security/code/html/math exclusions stay.
 */

const C = ChatImageContract as any;

test("R256-N1 附图条去重：![...] 大图不进 strip；纯本地链接 [文字](local) 聚成候选；同路径大图/链接去重；相对路径与引用链接支持；代码/HTML/斜杠数学/远程/越界/非光栅全拒收", () => {
  const md = [
    "正文 ![大图一](C:/稿/a.png) 和 ![大图二](file:///C:/稿/b.png)",
    "链接 [链接一](C:/稿/c.png) 与 [链接二](C:/稿/d.png)，重复大图 [重复大图](C:/稿/a.png)",
    "同路径链接 [同图](file:///C:/稿/b.png) 和真正重复 [又一张c](C:/稿/c.png)",
    "相对链接 [相对图](assets/rel.png) 与引用链接 [引用链][picref]",
    "远程 [远程](https://x.invalid/r.png) 矢量 [矢量](C:/稿/v.svg) 越界 [越界](C:/稿/../secret.png)",
    "行内代码 `![代码大图](C:/稿/code.png) [代码链](C:/稿/code-link.png)`",
    "",
    "```md",
    "![围栏大图](C:/稿/fence.png)",
    "[围栏链](C:/稿/fence-link.png)",
    "```",
    "",
    "<span>![HTML伪图](C:/稿/html.png) [HTML伪链](C:/稿/html-link.png)</span>",
    "",
    "\\( [公式伪链](C:/稿/math.png) \\)",
    "",
    "[picref]: C:/稿/e.png",
  ].join("\n");
  const strip = extractChatStripImageCandidates(md);
  assert.deepEqual(strip.items.map(i => i.destination), ["C:/稿/c.png", "C:/稿/d.png", "assets/rel.png", "C:/稿/e.png"]);
  assert.deepEqual(strip.items.map(i => i.alt), ["链接一", "链接二", "相对图", "引用链"]);
  assert.deepEqual(strip.items.map(i => i.relative), [false, false, true, false]);
  assert.deepEqual(strip.items.map(i => i.index), [0, 1, 2, 3]);
  assert.equal(strip.total, 4);
  assert.equal(strip.countCapped, false);
  // Inline-only message: host already renders big images, strip stays empty (no duplicate single tile).
  assert.deepEqual(extractChatStripImageCandidates("![一](C:/稿/a.png)\n![二](C:/稿/b.jpg)"), { items: [], total: 0, countCapped: false });
  // Same path both inline and link: excluded from strip.
  assert.deepEqual(extractChatStripImageCandidates("![一](C:/稿/a.png)\n[一](C:/稿/a.png)").items, []);
});

test("R256-N2 整场相册助手候选：同时收录 ![大图] 与 [链接] 按文档顺序去重，链接候选精确带 stripIndex，纯大图/重复不带 stripIndex", () => {
  const md = [
    "![大图一](C:/稿/a.png)",
    "[链接一](C:/稿/c.png)",
    "![大图二](C:/稿/b.png)",
    "[链接二](C:/稿/d.png)",
    "[重复链接一](file:///C:/稿/c.png)",
    "![重复大图一](C:/稿/a.png)",
    "![相对大图](assets/inline.png)",
    "[相对链接](assets/link.png)",
  ].join("\n");
  const gallery = extractChatGalleryAssistantCandidates(md);
  assert.deepEqual(gallery.items.map(i => i.destination), [
    "C:/稿/a.png", "C:/稿/c.png", "C:/稿/b.png", "C:/稿/d.png", "assets/inline.png", "assets/link.png",
  ]);
  assert.deepEqual(gallery.items.map(i => i.index), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(gallery.items.map(i => i.alt), ["大图一", "链接一", "大图二", "链接二", "相对大图", "相对链接"]);
  assert.equal(gallery.items[0].stripIndex, undefined);
  assert.equal(gallery.items[1].stripIndex, 0);
  assert.equal(gallery.items[2].stripIndex, undefined);
  assert.equal(gallery.items[3].stripIndex, 1);
  assert.equal(gallery.items[4].stripIndex, undefined);
  assert.equal(gallery.items[5].stripIndex, 2);
  assert.equal(Object.hasOwn(gallery.items[0], "stripIndex"), false, "inline image must omit stripIndex");
  const strip = extractChatStripImageCandidates(md);
  assert.deepEqual(strip.items.map(i => i.destination), ["C:/稿/c.png", "C:/稿/d.png", "assets/link.png"]);
  // Security/math/code/html inline images never enter gallery either.
  const hostile = "`![code](C:/稿/x.png)`\n\n```md\n![fence](C:/稿/y.png)\n```\n\n<span>![html](C:/稿/z.png) [html链](C:/稿/h.png)</span>\n\n\\( ![math](C:/稿/m.png) \\)\n\n![real](C:/稿/real.png)";
  assert.deepEqual(extractChatGalleryAssistantCandidates(hostile).items.map(i => i.destination), ["C:/稿/real.png"]);
});

test("R256-N3 splitChatAssistantBlocks：纯文字/无合法本地大图零拆分；仅在合法本地栅格 ![..] 位置拆分，保留链接在 Markdown，galleryIndex 全局文档顺序，相对路径支持，错误容器不拆", () => {
  const plain = "普通文字 **加粗** 与 [远程](https://x.invalid/a.png) 和 `![代码](C:/稿/code.png)`";
  assert.deepEqual(splitChatAssistantBlocks(plain), [{ kind: "markdown", text: plain, startOffset: 0 }]);
  assert.deepEqual(splitChatAssistantBlocks(""), [{ kind: "markdown", text: "", startOffset: 0 }]);
  const md = "前文 ![大图一](C:/稿/a.png) 中段 [链接](C:/稿/c.png)\n![大图二](assets/b.png) 后文";
  const blocks = splitChatAssistantBlocks(md);
  assert.deepEqual(blocks, [
    { kind: "markdown", text: "前文 ", startOffset: 0 },
    { kind: "inline_image", galleryIndex: 0, alt: "大图一", fileName: "a.png" },
    { kind: "markdown", text: " 中段 [链接](C:/稿/c.png)\n", startOffset: md.indexOf(" 中段") },
    { kind: "inline_image", galleryIndex: 2, alt: "大图二", fileName: "b.png" },
    { kind: "markdown", text: " 后文", startOffset: md.indexOf(" 后文") },
  ]);
  // Hostile containers stay whole markdown (never split/render as big image).
  const hostile = "`![code](C:/稿/a.png)`\n\n```md\n![fence](C:/稿/b.png)\n```\n\n<div>![html](C:/稿/c.png)</div>\n\n\\( ![math](C:/稿/d.png) \\)";
  assert.deepEqual(splitChatAssistantBlocks(hostile), [{ kind: "markdown", text: hostile, startOffset: 0 }]);
});

test("R256-N4 契约与共享缓存键：assistant gallery index 可到 199、stripIndex 可选且仅接受 0..7；assistant read index 扩到 199；内联/链接/用户缓存键命名空间互不碰撞", () => {
  const ok = C.chatSessionGalleryAssistantItemSchema.safeParse({ kind: "assistant", messageId: "m1", index: 199, alt: "图", fileName: "x.png", stripIndex: 7 });
  assert.equal(ok.success, true);
  const noStrip = C.chatSessionGalleryAssistantItemSchema.safeParse({ kind: "assistant", messageId: "m1", index: 9, alt: "图", fileName: "x.png" });
  assert.equal(noStrip.success, true);
  for (const bad of [-1, 8, 1.5, "0"]) {
    const r = C.chatSessionGalleryAssistantItemSchema.safeParse({ kind: "assistant", messageId: "m1", index: 0, alt: "图", fileName: "x.png", stripIndex: bad });
    assert.equal(r.success, false, `stripIndex=${String(bad)} must reject`);
  }
  assert.equal(C.chatSessionGalleryAssistantItemSchema.safeParse({ kind: "assistant", messageId: "m1", index: 200, alt: "图", fileName: "x.png" }).success, false);
  assert.equal(C.chatSessionImageReadInputSchema.safeParse({ agentId: "a1", kind: "assistant", locator: "m1", index: 199 }).success, true);
  assert.equal(C.chatSessionImageReadInputSchema.safeParse({ agentId: "a1", kind: "assistant", locator: "m1", index: 200 }).success, false);
  assert.equal(C.chatMessageImageReadInputSchema.safeParse({ agentId: "a1", messageId: "m1", index: CHAT_IMAGE_STRIP_MAX_INDEX }).success, true);
  assert.equal(C.chatMessageImageReadInputSchema.safeParse({ agentId: "a1", messageId: "m1", index: CHAT_IMAGE_STRIP_MAX_INDEX + 1 }).success, false);
  const inlineKey = chatInlineImageCacheKey("h1", "a1", "m1", 0);
  const stripKey = chatStripImageCacheKey("h1", "a1", "m1", 0);
  const userKey = chatGalleryUserImageCacheKey("a1", "u1", "img-1", 0);
  assert.notEqual(inlineKey, stripKey);
  assert.notEqual(inlineKey, userKey);
  assert.notEqual(stripKey, userKey);
  assert.notEqual(chatInlineImageCacheKey("h1", "a1", "m1", 1), inlineKey);
});

test("R256-N5 服务端整场相册：同消息混排大图与链接时按文档顺序返回全部图，链接项带 stripIndex 且索引不等的消息不会错位；旧消息纯链接路径仍兼容；输出不含路径/正文", async () => {
  const mod: any = await import("../../server/chat/session-gallery.ts");
  assert.equal(typeof mod.createChatSessionGalleryHandlers, "function");
  const root = mkdtempSync(join(tmpdir(), "sw-r256-gallery-"));
  try {
    const cwd = join(root, "project");
    const home = join(root, "home");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home, { recursive: true });
    const mixed = "开场 ![大图甲](C:/稿/a.png)\n[链接乙](C:/稿/b.png)\n继续 ![大图丙](C:/稿/c.png)\n[链接丁](C:/稿/d.png)";
    const pages = [{
      payload: {
        entries: [
          { turnId: "t1", seqStart: 1, item: { type: "assistant_message", messageId: "m-mixed", text: mixed } },
          { turnId: "t2", seqStart: 2, item: { type: "assistant_message", messageId: "m-plain-inline", text: "![只有大图](C:/稿/only-inline.png)\n![第二张大图](C:/稿/only-inline-2.png)" } },
        ],
        hasOlder: false,
      },
    }];
    const timeline = {
      async *pages() { for (const p of pages) yield p; },
    };
    const api = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, cwd } }),
          timeline,
        }),
      },
    };
    const handlers = mod.createChatSessionGalleryHandlers({ getPaseo: () => api, trustedImageHome: home });
    const listed = await handlers.list({ agentId: "a1" });
    assert.equal(listed.ok, true);
    assert.equal(listed.truncated, false);
    const forMixed = listed.items.filter((it: any) => it.kind === "assistant" && it.messageId === "m-mixed");
    assert.deepEqual(forMixed.map((it: any) => it.index), [0, 1, 2, 3]);
    assert.deepEqual(forMixed.map((it: any) => it.fileName), ["a.png", "b.png", "c.png", "d.png"]);
    assert.equal(forMixed[0].stripIndex, undefined);
    assert.equal(forMixed[1].stripIndex, 0);
    assert.equal(forMixed[2].stripIndex, undefined);
    assert.equal(forMixed[3].stripIndex, 1);
    // A second message's gallery order does NOT reset/collide with first message's strip indexes.
    const forInlineOnly = listed.items.filter((it: any) => it.kind === "assistant" && it.messageId === "m-plain-inline");
    assert.deepEqual(forInlineOnly.map((it: any) => it.index), [0, 1]);
    assert.equal(forInlineOnly[0].stripIndex, undefined);
    assert.equal(forInlineOnly[1].stripIndex, undefined);
    const serialized = JSON.stringify(listed);
    assert.equal(serialized.includes("C:/稿"), false, "public list must never leak local paths");
    assert.equal(serialized.includes("开场"), false, "public list must never leak user/assistant body text");
    // Read contract accepts gallery index 1 (link item) and resolves it via session reader (missing file -> NOT_FOUND, never crash).
    const missingRead = await handlers.read({ agentId: "a1", kind: "assistant", locator: "m-mixed", index: 1 });
    assert.equal(missingRead.ok, false);
    assert.ok(["NOT_FOUND", "NOT_ALLOWED"].includes(missingRead.code));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R256-N6 回归边界：R208 原有代码/HTML/数学/越界拒收对纯链接同样生效，且旧 R1-MF-01 单次解码仍保持（链接路径不二次解码）", () => {
  const literal = "[字面](C:/稿/a%2520b.png)";
  const strip = extractChatStripImageCandidates(literal);
  assert.deepEqual(strip.items.map(i => i.destination), ["C:/稿/a%20b.png"]);
  const weird = [
    "`[代码内](C:/稿/code.png)`",
    "```\n[围栏](C:/稿/fence.png)\n```",
    "<pre>[pre](C:/稿/pre.png)</pre>",
    "\\( [math](C:/稿/math.png) \\)",
    "$$ [dollar](C:/稿/dollar.png) $$",
    "[远程](https://example.invalid/a.png) [协议](javascript:alert(1)) [非图](C:/稿/x.txt) [穿越](C:/稿/../outside.png)",
  ].join("\n\n");
  assert.deepEqual(extractChatStripImageCandidates(weird).items, []);
  assert.deepEqual(extractChatGalleryAssistantCandidates(weird).items, []);
});
