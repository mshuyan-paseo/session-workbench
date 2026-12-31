import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ChatImageContract from "../../shared/chat-image-contract.ts";
import { createChatMessageImageHandler } from "../../server/chat/image-strip.ts";
import { createChatSessionGalleryHandlers } from "../../server/chat/session-gallery.ts";
import { chatGalleryUserImageCacheKey, chatInlineImageCacheKey, chatStripImageCacheKey } from "../../client/chat/chat-image-cache-keys.ts";
import { sha256Hex } from "../../shared/sha256.ts";

/**
 * R258: Antigravity account-switch timeline can contain multiple assistant messages with the same
 * raw messageId (e.g. both `step-67`) but different text/images. A stable textHash (first 16 hex of
 * SHA-256 over authoritative message text) disambiguates them end-to-end while old clients that
 * omit textHash keep legacy fail-closed behavior on real conflicts.
 */

const C = ChatImageContract as any;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
const bytes = (tag: string) => Buffer.concat([PNG, Buffer.from(tag, "utf8")]);

function hashOf(text: string): string {
  // Reference hash computed independently so old production (missing export/schema) still yields
  // concrete RPC inputs and a clear red baseline instead of crashing on an undefined helper.
  return sha256Hex(text).slice(0, 16);
}

interface Fixture {
  root: string; cwd: string; home: string; cwdPosix: string;
  oldText: string; newText: string;
  files: { old: Buffer; newB: Buffer; newC: Buffer; newD: Buffer };
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "sw-r258-dup-id-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  mkdirSync(join(cwd, "pics"), { recursive: true });
  mkdirSync(home, { recursive: true });
  const cwdPosix = cwd.replace(/\\/g, "/");
  const files = {
    old: bytes("R258:old-A"),
    newB: bytes("R258:new-B-link"),
    newC: bytes("R258:new-C-link"),
    newD: bytes("R258:new-D-inline"),
  };
  for (const [name, data] of [["old.png", files.old], ["newB.png", files.newB], ["newC.png", files.newC], ["newD.png", files.newD]] as const) {
    writeFileSync(join(cwd, "pics", name), data);
  }
  const oldText = `旧 step-67 正文 [旧图A](${cwdPosix}/pics/old.png)`;
  // Pure links B/C join the message-bottom strip; inline ![D] is a host-rendered gallery image.
  const newText = `新 step-67 正文 [新图B](${cwdPosix}/pics/newB.png)\n[新图C](${cwdPosix}/pics/newC.png)\n![新内联D](${cwdPosix}/pics/newD.png)`;
  return { root, cwd, home, cwdPosix, oldText, newText, files, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function entriesOf(f: Fixture) {
  return [
    { turnId: "t-old", seqStart: 15604, item: { type: "assistant_message", messageId: "step-67", text: f.oldText } },
    { turnId: "t-new", seqStart: 17289, item: { type: "assistant_message", messageId: "step-67", text: f.newText } },
  ];
}

function fakePaseo(agentId: string, cwd: string, entries: any[], counters?: { scans: number }) {
  const timeline = {
    async *pages() {
      if (counters) counters.scans += 1;
      yield { payload: { entries, hasOlder: false } };
    },
  };
  return {
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          if (id !== agentId) throw new Error("no agent");
          return { agent: { id: agentId, cwd } };
        },
        timeline,
      }),
    },
  };
}

test("R258-CONTRACT 共享契约：chatMessageTextHash 固定 16 位小写十六进制 + 可选 textHash Schema 向下兼容老输入、拒绝非法值", () => {
  assert.equal(typeof C.chatMessageTextHash, "function", "必须导出纯函数 chatMessageTextHash");
  assert.equal(C.chatMessageTextHash("hello"), "2cf24dba5fb0a30e", "固定返回 sha256Hex(text).slice(0,16)");
  assert.equal(C.chatMessageTextHash("新 step-67 正文"), hashOf("新 step-67 正文"), "确定性且与 sha256Hex 前 16 位一致");
  assert.notEqual(C.chatMessageTextHash("正文甲"), C.chatMessageTextHash("正文乙"));
  assert.match(C.chatMessageTextHash("新 step-67 正文"), /^[0-9a-f]{16}$/);
  assert.equal(C.chatMessageTextHash(""), "e3b0c44298fc1c14");

  assert.ok(C.chatMessageTextHashSchema, "必须导出 chatMessageTextHashSchema");
  for (const ok of ["0123456789abcdef", "2cf24dba5fb0a30e", "ffffffffffffffff"]) {
    assert.equal(C.chatMessageTextHashSchema.safeParse(ok).success, true, `合法哈希 ${ok}`);
  }
  for (const bad of ["", "0123456789abcde", "0123456789abcdef0", "0123456789ABCDEF", "g123456789abcdef", "0123456789abcdeg", null, 123]) {
    assert.equal(C.chatMessageTextHashSchema.safeParse(bad).success, false, `非法哈希必须拒绝 ${JSON.stringify(bad)}`);
  }

  const h = hashOf("新 step-67 正文");
  // Old clients omit textHash: still valid.
  assert.equal(C.chatMessageImageReadInputSchema.safeParse({ agentId: "a1", messageId: "step-67", index: 0 }).success, true);
  assert.equal(C.chatMessageImageReadInputSchema.safeParse({ agentId: "a1", messageId: "step-67", index: 0, textHash: h }).success, true);
  assert.equal(C.chatMessageImageReadInputSchema.safeParse({ agentId: "a1", messageId: "step-67", index: 0, textHash: "BAD" }).success, false);
  assert.equal(C.chatMessageImageReadInputSchema.safeParse({ agentId: "a1", messageId: "step-67", index: 0, textHash: h, path: "C:/a.png" }).success, false);

  assert.equal(C.chatSessionImageReadInputSchema.safeParse({ agentId: "a1", kind: "assistant", locator: "step-67", index: 0 }).success, true);
  assert.equal(C.chatSessionImageReadInputSchema.safeParse({ agentId: "a1", kind: "assistant", locator: "step-67", index: 0, textHash: h }).success, true);
  assert.equal(C.chatSessionImageReadInputSchema.safeParse({ agentId: "a1", kind: "assistant", locator: "step-67", index: 0, textHash: "bad" }).success, false);
  assert.equal(C.chatSessionImageReadInputSchema.safeParse({ agentId: "a1", kind: "user", locator: "u1", index: 0 }).success, true);

  const legacyItem = { kind: "assistant", messageId: "step-67", index: 0, alt: "图", fileName: "a.png" };
  assert.equal(C.chatSessionGalleryAssistantItemSchema.safeParse(legacyItem).success, true, "旧服务端项无 textHash 仍合法");
  assert.equal(C.chatSessionGalleryAssistantItemSchema.safeParse({ ...legacyItem, textHash: h }).success, true);
  assert.equal(C.chatSessionGalleryAssistantItemSchema.safeParse({ ...legacyItem, textHash: "XYZ" }).success, false);
  assert.equal(C.chatSessionGalleryItemSchema.safeParse({ ...legacyItem, kind: "assistant", textHash: h }).success, true);
  assert.equal(C.chatSessionGalleryItemSchema.safeParse({ kind: "user", messageId: "u1", imageId: "i1", index: 0, alt: "用户图", textHash: h }).success, false, "用户项不接受 textHash");
});

test("R258-STRIP 服务端聊天附图条：同 messageId=step-67 两条不同正文按 textHash 精确读各自图片，缓存键隔离，不传 textHash 冲突仍 fail-closed", async () => {
  const f = makeFixture();
  try {
    const oldHash = hashOf(f.oldText);
    const newHash = hashOf(f.newText);
    assert.notEqual(oldHash, newHash);
    const counters = { scans: 0 };
    const api = fakePaseo("a1", f.cwd, entriesOf(f), counters);
    const read = createChatMessageImageHandler({ getPaseo: () => api as any, trustedImageHome: f.home, now: () => 1_000_000 });

    // New step-67 with its authoritative textHash reads newB/newC bytes, not NOT_FOUND from old step-67 collision.
    const new0: any = await read({ agentId: "a1", messageId: "step-67", index: 0, textHash: newHash });
    assert.equal(new0.ok, true, `带新 textHash 读新 step-67 图 B 必须成功: ${JSON.stringify(new0)}`);
    assert.deepEqual(Buffer.from(new0.base64, "base64"), f.files.newB);
    const new1: any = await read({ agentId: "a1", messageId: "step-67", index: 1, textHash: newHash });
    assert.equal(new1.ok, true, `带新 textHash 读新 step-67 图 C 必须成功: ${JSON.stringify(new1)}`);
    assert.deepEqual(Buffer.from(new1.base64, "base64"), f.files.newC);
    assert.equal(counters.scans, 1, "同一 (agentId,messageId,textHash) 复用权威文本缓存");

    // Old step-67 with its own textHash still reads old A even though newer same-id message exists.
    const old0: any = await read({ agentId: "a1", messageId: "step-67", index: 0, textHash: oldHash });
    assert.equal(old0.ok, true, `带旧 textHash 读旧 step-67 图 A 必须成功: ${JSON.stringify(old0)}`);
    assert.deepEqual(Buffer.from(old0.base64, "base64"), f.files.old);
    assert.equal(counters.scans, 2, "textHash 必须纳入权威文本缓存键，两个 step-67 不共享缓存");
    const oldAgain: any = await read({ agentId: "a1", messageId: "step-67", index: 0, textHash: oldHash });
    assert.equal(oldAgain.ok, true);
    assert.equal(counters.scans, 2, "旧 textHash 命中自己的缓存条目");

    // Old client (no textHash) encountering divergent duplicate text still fails closed.
    const legacyConflict: any = await read({ agentId: "a1", messageId: "step-67", index: 0 });
    assert.deepEqual(legacyConflict, { ok: false, code: "NOT_FOUND" }, "不传 textHash 的旧调用遇重名异文必须 fail-closed");
    assert.equal(counters.scans, 3, "冲突的旧调用不缓存 null 结果");
    // Wrong hash cannot read anything.
    assert.deepEqual(await read({ agentId: "a1", messageId: "step-67", index: 0, textHash: "0000000000000000" }), { ok: false, code: "NOT_FOUND" });
    assert.deepEqual(await read({ agentId: "a1", messageId: "step-67", index: 9, textHash: newHash }), { ok: false, code: "NOT_FOUND" });
    assert.deepEqual(await read({ agentId: "a1", messageId: "step-67", index: 0, textHash: "not-a-hash" }), { ok: false, code: "NOT_FOUND" });

    // Identical text duplicated under same messageId + same hash is NOT ambiguous.
    const sameApi = fakePaseo("a1", f.cwd, [
      { turnId: "t1", seqStart: 1, item: { type: "assistant_message", messageId: "step-67", text: f.oldText } },
      { turnId: "t2", seqStart: 2, item: { type: "assistant_message", messageId: "step-67", text: f.oldText } },
    ]);
    const sameRead = createChatMessageImageHandler({ getPaseo: () => sameApi as any, trustedImageHome: f.home });
    const sameNew: any = await sameRead({ agentId: "a1", messageId: "step-67", index: 0, textHash: oldHash });
    assert.equal(sameNew.ok, true, "同文本多条不判冲突");
    assert.deepEqual(Buffer.from(sameNew.base64, "base64"), f.files.old);
    const sameLegacy: any = await sameRead({ agentId: "a1", messageId: "step-67", index: 0 });
    assert.equal(sameLegacy.ok, true, "同文本多条老调用也保持可读");
  } finally { f.cleanup(); }
});

test("R258-GALLERY 服务端整场相册：两个 step-67 各自带 textHash，带哈希精确读新旧各自图，不传哈希存在多条不同正文同 locator 一律 fail-closed，同路径安全兼容", async () => {
  const f = makeFixture();
  try {
    const oldHash = hashOf(f.oldText);
    const newHash = hashOf(f.newText);
    assert.notEqual(oldHash, newHash);
    const api = fakePaseo("a1", f.cwd, entriesOf(f));
    const gallery = createChatSessionGalleryHandlers({ getPaseo: () => api as any, trustedImageHome: f.home, now: () => 2_000_000 });
    const listed: any = await gallery.list({ agentId: "a1" });
    assert.equal(listed.ok, true, JSON.stringify(listed));
    assert.equal(listed.truncated, false);
    const forStep = listed.items.filter((item: any) => item.kind === "assistant" && item.messageId === "step-67");
    assert.equal(forStep.length, 4, "旧 1 张 + 新纯链接 B/C 两张与 inline D 一张都必须保留");
    assert.deepEqual(forStep.map((item: any) => [item.index, item.stripIndex ?? null, item.alt, item.fileName]), [
      [0, 0, "旧图A", "old.png"],
      [0, 0, "新图B", "newB.png"],
      [1, 1, "新图C", "newC.png"],
      [2, null, "新内联D", "newD.png"],
    ]);
    assert.deepEqual(forStep.map((item: any) => item.textHash), [oldHash, newHash, newHash, newHash], "每个 assistant 项必须携带其正文 textHash");
    for (const item of forStep) assert.equal(Object.hasOwn(item, "textHash"), true);
    const serialized = JSON.stringify(listed);
    assert.equal(serialized.includes("旧 step-67 正文"), false, "公开输出不得泄漏正文");
    assert.equal(serialized.includes("新 step-67 正文"), false);
    assert.equal(serialized.includes("pics/"), false, "公开输出不得泄漏本地路径");

    // New step-67 precise reads: B (link), C (link), D (inline).
    const readAs = (index: number, textHash?: string) => gallery.read({ agentId: "a1", kind: "assistant", locator: "step-67", index, ...(textHash !== undefined ? { textHash } : {}) } as any);
    for (const [index, expected, label] of [[0, f.files.newB, "新图B"], [1, f.files.newC, "新图C"], [2, f.files.newD, "新内联D"]] as const) {
      const out: any = await readAs(index, newHash);
      assert.equal(out.ok, true, `新 step-67 带新 textHash 读 index=${index} (${label}) 必须成功: ${JSON.stringify(out)}`);
      assert.deepEqual(Buffer.from(out.base64, "base64"), expected, `新 step-67 index=${index} 字节必须精确`);
    }
    // Old step-67 precise read: A.
    const oldRead: any = await readAs(0, oldHash);
    assert.equal(oldRead.ok, true, `旧 step-67 带旧 textHash 读图 A 必须成功: ${JSON.stringify(oldRead)}`);
    assert.deepEqual(Buffer.from(oldRead.base64, "base64"), f.files.old);
    // Wrong hash fails closed.
    assert.deepEqual(await readAs(0, "0000000000000000"), { ok: false, code: "NOT_FOUND" });

    // Old client without textHash when same locator has multiple divergent texts: fail closed for every index.
    for (const index of [0, 1, 2]) {
      assert.deepEqual(await readAs(index), { ok: false, code: "NOT_FOUND" }, `不传 textHash 遇到同 locator 多条不同正文必须 fail-closed（index=${index}），不得静默错读旧图/新图`);
    }

    // Existing compatibility: duplicate locator with different text but identical safe target stays readable.
    const sameTargetEntries = [
      { turnId: "t1", seqStart: 1, item: { type: "assistant_message", messageId: "same-m", text: `![甲](${f.cwdPosix}/pics/old.png)` } },
      { turnId: "t2", seqStart: 2, item: { type: "assistant_message", messageId: "same-m", text: `![乙](${f.cwdPosix}/pics/old.png)` } },
    ];
    const sameApi = fakePaseo("a1", f.cwd, sameTargetEntries);
    const sameGallery = createChatSessionGalleryHandlers({ getPaseo: () => sameApi as any, trustedImageHome: f.home });
    const sameList: any = await sameGallery.list({ agentId: "a1" });
    assert.equal(sameList.ok, true);
    const hashes = new Set(sameList.items.map((item: any) => item.textHash));
    assert.equal(hashes.size, 2, "两条不同正文各自有独立 textHash");
    const sameNoHash: any = await sameGallery.read({ agentId: "a1", kind: "assistant", locator: "same-m", index: 0 } as any);
    assert.equal(sameNoHash.ok, true, "既有兼容：同路径同字节重复 locator 不传 textHash 仍可安全读取");
    assert.deepEqual(Buffer.from(sameNoHash.base64, "base64"), f.files.old);
    for (const hash of hashes) {
      const precise: any = await sameGallery.read({ agentId: "a1", kind: "assistant", locator: "same-m", index: 0, textHash: hash } as any);
      assert.equal(precise.ok, true, "带任一对应 textHash 均读同一安全目标");
      assert.deepEqual(Buffer.from(precise.base64, "base64"), f.files.old);
    }
  } finally { f.cleanup(); }
});

test("R258-CACHE-KEYS 前端缓存键：textHash 可选拼入，新旧 step-67 与缺省旧键互不碰撞且旧调用逐字节兼容", () => {
  const h1 = hashOf("新 step-67 正文");
  const h2 = hashOf("旧 step-67 正文");
  assert.notEqual(h1, h2);
  const legacyStrip = "chat-strip\u0000h1\u0000a1\u0000step-67\u00000";
  const legacyInline = "chat-inline\u0000h1\u0000a1\u0000step-67\u00000";

  const stripFn = chatStripImageCacheKey as (...args: any[]) => string;
  const inlineFn = chatInlineImageCacheKey as (...args: any[]) => string;
  assert.equal(stripFn("h1", "a1", "step-67", 0), legacyStrip, "不传 textHash 必须与旧键逐字节一致");
  assert.equal(stripFn("h1", "a1", "step-67", 0, undefined), legacyStrip);
  assert.equal(stripFn("h1", "a1", "step-67", 0, ""), legacyStrip, "空字符串等同缺省");
  assert.equal(inlineFn("h1", "a1", "step-67", 0), legacyInline);
  assert.equal(inlineFn("h1", "a1", "step-67", 0, undefined), legacyInline);

  const stripNew = stripFn("h1", "a1", "step-67", 0, h1);
  const stripOld = stripFn("h1", "a1", "step-67", 0, h2);
  assert.notEqual(stripNew, legacyStrip, "带 textHash 必须拼入新键");
  assert.notEqual(stripNew, stripOld, "同 messageId 不同 textHash 的纯链接缩略图缓存键必须隔离");
  assert.equal(stripFn("h1", "a1", "step-67", 0, h1), stripNew, "同参数稳定");
  assert.notEqual(stripNew, stripFn("h1", "a1", "step-67", 1, h1));

  const inlineNew = inlineFn("h1", "a1", "step-67", 2, h1);
  const inlineOld = inlineFn("h1", "a1", "step-67", 2, h2);
  assert.notEqual(inlineNew, legacyInline);
  assert.notEqual(inlineNew, inlineOld, "同 messageId 不同 textHash 的 inline 大图缓存键必须隔离");
  assert.equal(inlineFn("h1", "a1", "step-67", 2, h1), inlineNew);
  assert.notEqual(inlineNew, stripNew, "strip/inline 命名空间仍互不碰撞");
  assert.equal(chatGalleryUserImageCacheKey("a1", "step-67", "i1", 0), "chat-gallery\u0000a1\u0000user\u0000step-67\u0000i1\u00000", "用户图键不变");
});
