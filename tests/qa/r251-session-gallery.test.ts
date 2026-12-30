import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ChatImageContract from "../../shared/chat-image-contract.ts";
import { createChatMessageImageHandler } from "../../server/chat/image-strip.ts";

/**
 * R251 服务端整场聊天记录图片索引与统一安全读图回归（先红后绿）：
 *  - 只读 list/read 两个新 RPC 契约、权限与严格输入；
 *  - scanTimeline 跨页/跨轮按旧→新汇总 assistant_message 本地栅格引用与 user_message.images[]；
 *  - 200 张有界截断保留最新且仍为正序；预算未穷尽 truncated:true；
 *  - 输出严格零路径、零用户正文；用户图 trustedAttachment 安全读图拒绝越界/越界段/非光栅/超大/非普通文件；
 *  - 30s 短 TTL 单飞元数据索引缓存（只缓存元数据不缓存图片二进制，失败不缓存，有界条数与字符预算）。
 */

const C = ChatImageContract as any;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
const PNG_ALT = Buffer.concat([PNG, Buffer.from([1, 2, 3, 4])]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0]);
const GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x1a, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(14)]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
// R257: preview read limit is 8 MiB; 8 MiB + 1 byte is the smallest rejected raster.
const HUGE = Buffer.concat([PNG, Buffer.alloc(8 * 1024 * 1024 + 1 - PNG.length)]);

interface Setup {
  root: string; cwd: string; home: string; attach: string;
  cleanup: () => void;
  cwdPosix: string;
}
function setup(): Setup {
  const root = mkdtempSync(join(tmpdir(), "sw-r251-gallery-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  const attach = join(root, "attachments");
  mkdirSync(join(cwd, "pics"), { recursive: true });
  mkdirSync(join(cwd, "稿"), { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(attach, { recursive: true });
  return { root, cwd, home, attach, cwdPosix: cwd.replace(/\\/g, "/"), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function page(entries: any[], hasOlder = false, startCursor?: any) {
  return { payload: { entries, hasOlder, ...(startCursor ? { startCursor } : {}) } };
}

function fakePaseo(agentId: string, cwd: string, responses: any[] | (() => any[]), calls: any[] = []) {
  const timeline = {
    async *pages(opts: any = {}) {
      let direction = opts.direction ?? "tail";
      let cursor = opts.cursor;
      const list = typeof responses === "function" ? responses() : responses;
      for (const v of list) {
        calls.push({ ...opts, direction, ...(cursor ? { cursor } : {}) });
        if (v instanceof Error) throw v;
        yield v;
        const payload: any = v?.payload ?? v;
        if (!payload || payload.error || payload.hasOlder !== true) return;
        if (!payload.startCursor || typeof payload.startCursor !== "object") throw new Error("timeline cursor missing while hasOlder=true");
        if (cursor && JSON.stringify(cursor) === JSON.stringify(payload.startCursor)) throw new Error("timeline cursor did not advance");
        cursor = payload.startCursor;
        direction = "before";
      }
    },
  };
  return {
    calls,
    api: {
      agents: {
        ref: (id: string) => ({
          refresh: async () => {
            if (id !== agentId) throw new Error("no agent");
            return { agent: { id: agentId, cwd } };
          },
          timeline,
        }),
      },
    },
  };
}

function userEntry(turnId: string, seq: number, messageId: string | undefined, images: any[], opts: { clientMessageId?: string; text?: string } = {}) {
  return {
    turnId, seqStart: seq,
    item: {
      type: "user_message",
      text: opts.text ?? "用户私密正文 secret body",
      ...(messageId !== undefined ? { messageId } : {}),
      ...(opts.clientMessageId !== undefined ? { clientMessageId: opts.clientMessageId } : {}),
      images,
    },
  };
}

function assistantEntry(turnId: string, seq: number, messageId: string, text: string) {
  return { turnId, seqStart: seq, item: { type: "assistant_message", messageId, text } };
}

function img(id: string, fileName: string, path: string) {
  return { id, fileName, mimeType: "image/png", size: 4, path };
}

async function loadGalleryFactory(): Promise<any> {
  const mod: any = await import("../../server/chat/session-gallery.ts");
  assert.equal(typeof mod.createChatSessionGalleryHandlers, "function", "server/chat/session-gallery.ts 必须导出 createChatSessionGalleryHandlers");
  return mod.createChatSessionGalleryHandlers;
}

test("R251-A1 契约与权限：新只读 list/read RPC 名字、strict 输入、daemon.manage 权限与 200 上限常量", () => {
  assert.equal(C.CHAT_SESSION_IMAGES_LIST_RPC_NAME, "session-workbench.chat.session.images.list");
  assert.equal(C.CHAT_SESSION_IMAGE_READ_RPC_NAME, "session-workbench.chat.session.image.read");
  assert.equal(C.CHAT_SESSION_GALLERY_MAX_ITEMS, 200);
  assert.equal(C.chatSessionImagesListRpc?.name, "session-workbench.chat.session.images.list");
  assert.equal(C.chatSessionImageReadRpc?.name, "session-workbench.chat.session.image.read");
  assert.deepEqual(C.chatSessionImagesListRpc?.permissions, ["daemon.manage"]);
  assert.deepEqual(C.chatSessionImageReadRpc?.permissions, ["daemon.manage"]);
  assert.equal(C.chatMessageImageReadRpc?.name, "session-workbench.chat.message.image.read");
  assert.deepEqual(C.chatMessageImageReadRpc?.permissions, ["daemon.manage"]);
  const listInput = C.chatSessionImagesListInputSchema;
  const readInput = C.chatSessionImageReadInputSchema;
  assert.ok(listInput, "list 输入 schema 必须导出");
  assert.ok(readInput, "read 输入 schema 必须导出");
  assert.equal(listInput.safeParse({ agentId: "a1" }).success, true);
  for (const bad of [
    null, undefined, [], {}, { agentId: "" }, { agentId: "a1", path: "C:/a.png" }, { agentId: "a1", src: "C:/a.png" },
    { agentId: "a1", cwd: "C:/" }, { agentId: "a1", roots: [] }, { agentId: "a1", messageId: "m1" }, { agentId: 1 },
  ]) assert.equal(listInput.safeParse(bad).success, false, `list 应拒绝 ${JSON.stringify(bad)}`);
  for (const good of [
    { agentId: "a1", kind: "assistant", locator: "m1", index: 0 },
    { agentId: "a1", kind: "assistant", locator: "m1", index: 7 },
    { agentId: "a1", kind: "assistant", locator: "m1", index: 199 },
    { agentId: "a1", kind: "user", locator: "u1", index: 0 },
    { agentId: "a1", kind: "user", locator: "seq:42", index: 199 },
  ]) assert.equal(readInput.safeParse(good).success, true, `read 应接受 ${JSON.stringify(good)}`);
  for (const bad of [
    null, [], {}, { agentId: "a1", kind: "assistant", locator: "m1", index: 200 },
    { agentId: "a1", kind: "assistant", locator: "m1", index: -1 },
    { agentId: "a1", kind: "assistant", locator: "m1", index: 0.5 },
    { agentId: "a1", kind: "assistant", locator: "m1", index: "0" },
    { agentId: "a1", kind: "assistant", locator: "", index: 0 },
    { agentId: "a1", kind: "assistant", locator: "m\u0000x", index: 0 },
    { agentId: "a1", kind: "other", locator: "m1", index: 0 },
    { agentId: "a1", kind: "assistant", messageId: "m1", index: 0 },
    { agentId: "a1", kind: "assistant", locator: "m1", index: 0, path: "C:/a.png" },
    { agentId: "a1", kind: "assistant", locator: "m1", index: 0, src: "C:/a.png" },
    { agentId: "a1", kind: "user", locator: "u1", index: 0, cwd: "C:/" },
    { agentId: "a1", kind: "user", locator: "u1", index: 0, roots: [] },
    { agentId: "a1", kind: "user", locator: "u1", index: 0, occurrence: 0 },
  ]) assert.equal(readInput.safeParse(bad).success, false, `read 应拒绝 ${JSON.stringify(bad)}`);
});

test("R251-A2 整场多轮正序索引：跨页旧→新汇总 AI 本地栅格与用户上传图，过滤非栅格/非法路径，零路径零正文", async () => {
  const s = setup();
  try {
    const createGallery = await loadGalleryFactory();
    for (const [name, bytes] of [["a.png", PNG], ["b.jpg", JPEG], ["c.gif", GIF], ["d.webp", WEBP]] as const) writeFileSync(join(s.cwd, "稿", name), bytes);
    writeFileSync(join(s.attach, "u1.png"), PNG);
    writeFileSync(join(s.attach, "u2.jpg"), JPEG);
    writeFileSync(join(s.attach, "u3.webp"), WEBP);
    const p = s.cwdPosix;
    const m1Text = [
      "第一轮 AI 正文：流程图",
      `![登录页](${p}/稿/a.png)`,
      `![工作台](<${p}/稿/b.jpg>) 远程 ![远程](https://x/r.png) 矢量 ![矢量](${p}/稿/v.svg) 位图 ![位图](${p}/稿/x.bmp)`,
      "`![代码伪图](" + p + "/稿/code.png)`",
      `![确认页](${p}/稿/c.gif) ![移动页](${p}/稿/d.webp)`,
    ].join("\n");
    const oldPage = [
      userEntry("t1", 1, "u1", [
        img("ui1", "我的图1.png", join(s.attach, "u1.png")),
        { id: "bad-no-path", fileName: "无路径.png" },
        img("ui2", "C:\\fakepath\\我的图2.jpg", join(s.attach, "u2.jpg")),
      ], { text: "第一轮用户私密正文 secret-user-body" }),
      assistantEntry("t1", 2, "m1", m1Text),
      userEntry("t2", 3, undefined, [img("ui3", "第三张.webp", join(s.attach, "u3.webp"))], { clientMessageId: "c2", text: "第二轮用户私密正文" }),
      assistantEntry("t2", 4, "m2", `第二轮 ![第二轮AI图](${p}/稿/a.png)`),
    ];
    const newPage = [
      userEntry("t3", 5, undefined, [img("ui4", "", join(s.attach, "u1.png"))], { text: "第三轮使用时间线 seq 定位" }),
      assistantEntry("t3", 6, "m3", `第三轮 ![第三轮AI图一](${p}/稿/c.gif) ![第三轮AI图二](${p}/稿/d.webp)`),
    ];
    const calls: any[] = [];
    const fake = fakePaseo("a1", s.cwd, [page(newPage, true, { seq: 4 }), page(oldPage, false)], calls);
    const gallery = createGallery({ getPaseo: () => fake.api, trustedImageHome: s.home });
    const out = await gallery.list({ agentId: "a1" });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.truncated, false);
    assert.equal(calls.length, 2, "应扫描两页");
    assert.equal(calls[1].direction, "before");
    assert.deepEqual(calls[1].cursor, { seq: 4 });
    assert.deepEqual(out.items.map((x: any) => [x.kind, x.messageId, x.index]), [
      ["user", "u1", 0], ["user", "u1", 1],
      ["assistant", "m1", 0], ["assistant", "m1", 1], ["assistant", "m1", 2], ["assistant", "m1", 3],
      ["user", "c2", 0], ["assistant", "m2", 0],
      ["user", "seq:5", 0],
      ["assistant", "m3", 0], ["assistant", "m3", 1],
    ]);
    const ai = out.items.filter((x: any) => x.kind === "assistant");
    assert.deepEqual(ai.slice(0, 4).map((x: any) => [x.alt, x.fileName]), [
      ["登录页", "a.png"], ["工作台", "b.jpg"], ["确认页", "c.gif"], ["移动页", "d.webp"],
    ]);
    const users = out.items.filter((x: any) => x.kind === "user");
    assert.deepEqual(users[0], { kind: "user", messageId: "u1", imageId: "ui1", index: 0, alt: "我的图1.png", fileName: "我的图1.png" });
    assert.equal(users[1].alt, "我的图2.jpg", "用户文件名仅保留安全 basename");
    assert.equal(users[1].fileName, "我的图2.jpg");
    assert.equal(users[2].imageId, "ui3");
    assert.equal(users[3].alt, "用户图片", "缺失文件名回退用户图片");
    const json = JSON.stringify(out);
    for (const leaked of [s.cwd, s.root, s.cwdPosix, s.attach, "secret-user-body", "第一轮用户私密正文", "第一轮 AI 正文"]) {
      assert.equal(json.includes(leaked), false, `输出不得泄漏路径或正文: ${leaked}`);
    }
    for (const item of out.items) {
      assert.equal("path" in item, false, "相册项绝不能携带 path 字段");
      assert.equal("destination" in item, false);
      assert.equal(JSON.stringify(item).includes(":\\") || JSON.stringify(item).includes("/"), false, `相册项不得含路径分隔符: ${JSON.stringify(item)}`);
    }
    assert.equal(C.chatSessionImagesListOutputSchema.safeParse(out).success, true, "输出必须符合 strict list schema");
  } finally { s.cleanup(); }
});

test("R251-A3 有界截断：超过 200 张只保留最新 200 张且仍按旧→新正序，truncated:true；预算未穷尽同样标记截断", async () => {
  const s = setup();
  try {
    const createGallery = await loadGalleryFactory();
    writeFileSync(join(s.attach, "one.png"), PNG);
    const entries: any[] = [];
    for (let i = 1; i <= 215; i += 1) {
      entries.push(userEntry(`t-${i}`, i * 2, `u-${i}`, [img(`img-${i}`, `图-${i}.png`, join(s.attach, "one.png"))], { text: `正文 ${i}` }));
      entries.push(assistantEntry(`t-${i}`, i * 2 + 1, `a-${i}`, `AI ${i}`));
    }
    // 以两页返回：较新的一页先到，较旧的一页后到（每页内部仍为旧→新）。
    const firstHalf = entries.slice(0, 200);
    const secondHalf = entries.slice(200);
    // 拆成三页验证跨多页尾部保留最新：最新页 secondHalf，中间页 firstHalf 后半，最旧页 firstHalf 前半。
    const fake = fakePaseo("a1", s.cwd, [
      page(secondHalf, true, { seq: 400 }),
      page(firstHalf.slice(100), true, { seq: 200 }),
      page(firstHalf.slice(0, 100), false),
    ]);
    const gallery = createGallery({ getPaseo: () => fake.api, trustedImageHome: s.home });
    const out = await gallery.list({ agentId: "a1" });
    assert.equal(out.ok, true);
    assert.equal(out.truncated, true);
    assert.equal(out.items.length, 200);
    assert.equal(out.items[0].messageId, "u-16", "旧 15 张被截掉，首项应为原第 16 张");
    assert.equal(out.items[199].messageId, "u-215", "末项应为最新一张");
    for (let i = 0; i < 200; i += 1) {
      assert.equal(out.items[i].messageId, `u-${i + 16}`, `第 ${i} 项顺序应为旧→新`);
    }
    assert.equal(C.chatSessionImagesListOutputSchema.safeParse(out).success, true);

    // 预算未穷尽（maxEntries 限制）：返回已收集项且 truncated:true，不缓存失败/不伪装完整。
    const imageEntries = Array.from({ length: 10 }, (_, i) => userEntry(`ts-${i + 1}`, i + 1, `us-${i + 1}`, [img(`is-${i + 1}`, `顺序-${i + 1}.png`, join(s.attach, "one.png"))]));
    const small = createGallery({ getPaseo: () => fakePaseo("a1", s.cwd, () => [page(imageEntries, false)]).api, trustedImageHome: s.home, maxEntries: 6 });
    const partial = await small.list({ agentId: "a1" });
    assert.equal(partial.ok, true);
    assert.equal(partial.truncated, true, "扫描预算 entries_limit 未穷尽必须 truncated:true");
    assert.equal(partial.items.length, 6);
    assert.equal(partial.items[0].messageId, "us-5", "预算命中时保留已接受的最新 6 项并正序");
    assert.equal(partial.items[5].messageId, "us-10", "预算命中时末项为最新一项");

    // 单条用户消息超过 200 张：仅保留最新 200 张并重新按 0..199 可定位，truncated:true。
    const manyImages = Array.from({ length: 205 }, (_, i) => img(`bulk-${i}`, `批量-${i}.png`, join(s.attach, "one.png")));
    const bulk = createGallery({ getPaseo: () => fakePaseo("a1", s.cwd, () => [page([userEntry("tb", 1, "ubulk", manyImages)], false)]).api, trustedImageHome: s.home });
    const bulkOut = await bulk.list({ agentId: "a1" });
    assert.equal(bulkOut.ok, true);
    assert.equal(bulkOut.truncated, true);
    assert.equal(bulkOut.items.length, 200);
    assert.deepEqual(bulkOut.items.map((x: any) => x.index), Array.from({ length: 200 }, (_, i) => i));
    assert.equal(bulkOut.items[0].imageId, "bulk-5");
    assert.equal(bulkOut.items[199].imageId, "bulk-204");
    assert.equal(C.chatSessionImagesListOutputSchema.safeParse(bulkOut).success, true);

    // 分页预算耗尽（page_limit）同样 truncated:true。
    const pageLimited = createGallery({ getPaseo: () => fakePaseo("a1", s.cwd, () => [page(entries.slice(0, 4), true, { seq: 4 })]).api, trustedImageHome: s.home, maxPages: 1 });
    const pageOut = await pageLimited.list({ agentId: "a1" });
    assert.equal(pageOut.ok, true);
    assert.equal(pageOut.truncated, true);
    assert.equal(pageOut.items.length, 2, "4 条时间线中仅 2 条用户消息含图，assistant 纯文本不产生相册项");
  } finally { s.cleanup(); }
});

test("R251-A4 统一安全读图：assistant 沿用可信根与旧 RPC 字节一致，user 走 trustedAttachment 逐文件放行；错误统一封闭四码且零路径", async () => {
  const s = setup();
  try {
    const createGallery = await loadGalleryFactory();
    for (const [name, bytes] of [["a.png", PNG], ["b.jpg", JPEG], ["c.gif", GIF], ["d.webp", WEBP]] as const) writeFileSync(join(s.cwd, "稿", name), bytes);
    writeFileSync(join(s.attach, "u1.png"), PNG);
    writeFileSync(join(s.attach, "u2.jpg"), JPEG);
    writeFileSync(join(s.attach, "u3.gif"), GIF);
    writeFileSync(join(s.attach, "u4.webp"), WEBP);
    const p = s.cwdPosix;
    // R256 / REQ-124: rare backward-compat check with a legacy pure-link message (old strip RPC reads the same four links).
    const m1Text = `四张 [甲](${p}/稿/a.png) [乙](${p}/稿/b.jpg) [丙](${p}/稿/c.gif) [丁](${p}/稿/d.webp)`;
    const entries = [
      userEntry("t1", 1, "u1", [
        img("u-0", "u1.png", join(s.attach, "u1.png")),
        img("u-1", "u2.jpg", join(s.attach, "u2.jpg")),
        img("u-2", "u3.gif", join(s.attach, "u3.gif")),
        img("u-3", "u4.webp", join(s.attach, "u4.webp")),
      ]),
      assistantEntry("t1", 2, "m1", m1Text),
    ];
    const fake = fakePaseo("a1", s.cwd, () => [page(entries, false)]);
    const gallery = createGallery({ getPaseo: () => fake.api, trustedImageHome: s.home });
    const listed = await gallery.list({ agentId: "a1" });
    assert.equal(listed.ok, true);
    assert.equal(listed.items.length, 8);

    // assistant：与旧 chatMessageImageReadRpc 读取结果逐字节统一无分叉。
    for (const [i, [mime, bytes]] of [["image/png", PNG], ["image/jpeg", JPEG], ["image/gif", GIF], ["image/webp", WEBP]].entries()) {
      const freshFake = fakePaseo("a1", s.cwd, () => [page(entries, false)]);
      const oldRead = createChatMessageImageHandler({ getPaseo: () => freshFake.api, trustedImageHome: s.home });
      const expected = await oldRead({ agentId: "a1", messageId: "m1", index: i });
      const viaNew = await gallery.read({ agentId: "a1", kind: "assistant", locator: "m1", index: i });
      assert.deepEqual(viaNew, expected, `assistant #${i} 新旧 RPC 必须逐字节一致`);
      assert.deepEqual(viaNew, { ok: true, mime, byteLength: bytes.length, base64: bytes.toString("base64") });
    }
    // user：位于可信根之外的宿主附件目录照常逐文件安全读取。
    for (const [i, [mime, bytes]] of [["image/png", PNG], ["image/jpeg", JPEG], ["image/gif", GIF], ["image/webp", WEBP]].entries()) {
      const out = await gallery.read({ agentId: "a1", kind: "user", locator: "u1", index: i });
      assert.deepEqual(out, { ok: true, mime, byteLength: bytes.length, base64: bytes.toString("base64") });
    }
    // 越界索引/未知 locator/错 kind/错 agent 均 NOT_FOUND；输出只有封闭码没有路径或栈。
    for (const input of [
      { agentId: "a1", kind: "assistant", locator: "m1", index: 4 },
      { agentId: "a1", kind: "assistant", locator: "missing", index: 0 },
      { agentId: "a1", kind: "user", locator: "u1", index: 4 },
      { agentId: "a1", kind: "user", locator: "missing", index: 0 },
      { agentId: "a1", kind: "assistant", locator: "u1", index: 0 },
      { agentId: "a1", kind: "user", locator: "m1", index: 0 },
      { agentId: "other", kind: "assistant", locator: "m1", index: 0 },
      { agentId: "a1", kind: "assistant", locator: "m1", index: 0, path: "C:/a.png" },
    ]) {
      const out = await gallery.read(input);
      assert.deepEqual(out, { ok: false, code: "NOT_FOUND" }, JSON.stringify(input));
      assert.equal(JSON.stringify(out).includes(s.root), false);
    }
    // 无 paseo / 损坏时间线 / 畸形页一律 fail-closed NOT_FOUND。
    const offline = createGallery({ getPaseo: () => null, trustedImageHome: s.home });
    assert.deepEqual(await offline.list({ agentId: "a1" }), { ok: false, code: "NOT_FOUND" });
    assert.deepEqual(await offline.read({ agentId: "a1", kind: "assistant", locator: "m1", index: 0 }), { ok: false, code: "NOT_FOUND" });
    for (const bad of [
      [page(entries, true, null as any)],
      [{ payload: { error: "boom" } }],
      [{ payload: { entries: "no" } }],
      [new Error("network")],
    ]) {
      const badGallery = createGallery({ getPaseo: () => fakePaseo("a1", s.cwd, bad).api, trustedImageHome: s.home });
      const out = await badGallery.list({ agentId: "a1" });
      assert.deepEqual(out, { ok: false, code: "NOT_FOUND" }, JSON.stringify(bad));
      assert.equal(JSON.stringify(out).includes(s.root), false);
    }
  } finally { s.cleanup(); }
});

test("R251-A5 用户图 trustedAttachment 安全拒绝：越界段/相对路径/符号链接/目录/非栅格/超大/缺失统一收口四码且不泄漏路径", async () => {
  const s = setup();
  try {
    const createGallery = await loadGalleryFactory();
    const outside = join(s.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.png"), PNG);
    writeFileSync(join(s.attach, "good.png"), PNG);
    writeFileSync(join(s.attach, "fake.png"), SVG);
    writeFileSync(join(s.attach, "huge.png"), HUGE);
    mkdirSync(join(s.attach, "dir.png"));
    let linkMade = false;
    try { symlinkSync(join(outside, "secret.png"), join(s.attach, "link.png"), "file"); linkMade = true; } catch { /* Windows may need privilege */ }
    const target = join(s.attach, "good.png");
    const images = [
      img("ok", "good.png", target),
      img("dotdot", "dotdot.png", `${join(s.attach, "sub")}/../good.png`),
      img("rel", "rel.png", "attachments/good.png"),
      img("outside-abs-but-trusted", "secret.png", join(outside, "secret.png")),
      img("fake", "fake.png", join(s.attach, "fake.png")),
      img("huge", "huge.png", join(s.attach, "huge.png")),
      img("dir", "dir.png", join(s.attach, "dir.png")),
      img("missing", "missing.png", join(s.attach, "missing.png")),
      ...(linkMade ? [img("link", "link.png", join(s.attach, "link.png"))] : []),
      img("ctrl", "ctrl.png", join(s.attach, "bad\u0000.png")),
    ];
    const entries = [userEntry("t1", 1, "u1", images)];
    const gallery = createGallery({ getPaseo: () => fakePaseo("a1", s.cwd, () => [page(entries, false)]).api, trustedImageHome: s.home });
    const listed = await gallery.list({ agentId: "a1" });
    assert.equal(listed.ok, true);
    assert.equal(listed.items.length, images.length);
    const readAt = async (index: number) => gallery.read({ agentId: "a1", kind: "user", locator: "u1", index });
    // 第 0 张正控：trustedAttachment 认可宿主登记的本机绝对路径，即便不在 cwd/home 根内。
    assert.equal((await readAt(0)).ok, true);
    assert.deepEqual(await readAt(1), { ok: false, code: "NOT_ALLOWED" }, "含 .. 路径段必须拒绝");
    assert.deepEqual(await readAt(2), { ok: false, code: "NOT_ALLOWED" }, "相对路径必须拒绝");
    // trustedAttachment 是逐文件信任：绝对路径本身可读，不开放目录（这是与旧 QA 本地路径根 containment 的既定差异）。
    assert.equal((await readAt(3)).ok, true, "trustedAttachment 仅按宿主权威登记的绝对文件逐文件放行");
    assert.deepEqual(await readAt(4), { ok: false, code: "UNSUPPORTED" }, "SVG 伪装 png 必须按魔数拒绝");
    assert.deepEqual(await readAt(5), { ok: false, code: "TOO_LARGE" }, "超过 8MiB 必须拒绝");
    assert.deepEqual(await readAt(6), { ok: false, code: "NOT_ALLOWED" }, "目录不是常规文件");
    assert.deepEqual(await readAt(7), { ok: false, code: "NOT_FOUND" }, "缺失文件");
    if (linkMade) assert.deepEqual(await readAt(8), { ok: false, code: "NOT_ALLOWED" }, "符号链接 lstat 非普通文件必须拒绝");
    assert.deepEqual(await readAt(images.length - 1), { ok: false, code: "NOT_ALLOWED" }, "控制字符路径必须拒绝");
    const all = [await readAt(1), await readAt(2), await readAt(4), await readAt(5), await readAt(6), await readAt(7)];
    for (const out of all) {
      assert.equal(out.ok, false);
      assert.ok(["NOT_FOUND", "NOT_ALLOWED", "TOO_LARGE", "UNSUPPORTED"].includes((out as any).code));
      assert.equal(JSON.stringify(out).includes(s.root) || JSON.stringify(out).includes("outside"), false);
      assert.equal(JSON.stringify(out).includes("good.png"), false);
    }
    // assistant 仍受可信根 containment 约束：使用 gallery list 后读 cwd 之外 AI 图不存在（extractor 仅识别本地路径，
    // 读取由 readSafeRasterImage roots 拒绝外部目录，统一 NOT_ALLOWED）。
    const outsidePath = join(outside, "secret.png").replace(/\\/g, "/");
    const aiEntries = [assistantEntry("t1", 1, "m-out", `![外图](${outsidePath})`)];
    const aiGallery = createGallery({ getPaseo: () => fakePaseo("a1", s.cwd, () => [page(aiEntries, false)]).api, trustedImageHome: s.home });
    const aiList = await aiGallery.list({ agentId: "a1" });
    assert.equal(aiList.ok, true);
    assert.equal(aiList.items.length, 1);
    assert.deepEqual(await aiGallery.read({ agentId: "a1", kind: "assistant", locator: "m-out", index: 0 }), { ok: false, code: "NOT_ALLOWED" });
  } finally { s.cleanup(); }
});

test("R251-A6 短 TTL 单飞元数据索引缓存：连续左右滑读图只扫一次时间线，失败不缓存、过期重扫、只缓存元数据不缓存二进制", async () => {
  const s = setup();
  try {
    const createGallery = await loadGalleryFactory();
    writeFileSync(join(s.attach, "u1.png"), PNG);
    const p = s.cwdPosix;
    writeFileSync(join(s.cwd, "稿", "a.png"), PNG);
    writeFileSync(join(s.cwd, "稿", "b.jpg"), JPEG);
    const entries = [
      userEntry("t1", 1, "u1", [img("ui1", "u1.png", join(s.attach, "u1.png"))]),
      assistantEntry("t1", 2, "m1", `两张 ![甲](${p}/稿/a.png) ![乙](${p}/稿/b.jpg)`),
    ];
    let now = 1_000_000;
    const calls: any[] = [];
    const fake = fakePaseo("a1", s.cwd, () => [page(entries.slice(0, 1), true, { seq: 1 }), page(entries.slice(1), false)], calls);
    const gallery = createGallery({ getPaseo: () => fake.api, trustedImageHome: s.home, now: () => now, cacheTtlMs: 30_000 });
    const list = await gallery.list({ agentId: "a1" });
    assert.equal(list.ok, true);
    assert.equal(calls.length, 2, "首次 list 扫描两页");
    // 连续读三张不同图（AI×2 + 用户×1）命中同一元数据索引，不再翻时间线。
    assert.equal((await gallery.read({ agentId: "a1", kind: "assistant", locator: "m1", index: 0 })).ok, true);
    assert.equal((await gallery.read({ agentId: "a1", kind: "assistant", locator: "m1", index: 1 })).ok, true);
    assert.equal((await gallery.read({ agentId: "a1", kind: "user", locator: "u1", index: 0 })).ok, true);
    assert.equal(calls.length, 2, "TTL 内连续滑动读取不同图片不得重复扫描时间线");
    // 只缓存元数据不缓存图片二进制：文件内容变更后同一路径重读返回新字节。
    const before = await gallery.read({ agentId: "a1", kind: "user", locator: "u1", index: 0 });
    assert.equal(before.ok, true);
    writeFileSync(join(s.attach, "u1.png"), PNG_ALT);
    const after = await gallery.read({ agentId: "a1", kind: "user", locator: "u1", index: 0 });
    assert.equal(after.ok, true);
    assert.equal(after.byteLength, PNG_ALT.length, "图片字节必须实时从文件读取，缓存不得包含二进制");
    assert.equal(after.base64, PNG_ALT.toString("base64"));
    assert.equal(calls.length, 2);
    // 过期后下一次请求重新扫描。
    now += 30_001;
    const expired = await gallery.list({ agentId: "a1" });
    assert.equal(expired.ok, true);
    assert.equal(calls.length, 4, "超过 30s TTL 后必须重扫");

    // 单飞：并发 list+read 共享同一在途扫描 Promise。
    const concurrentCalls: any[] = [];
    const concurrent = createGallery({ getPaseo: () => fakePaseo("a1", s.cwd, () => [page(entries, false)], concurrentCalls).api, trustedImageHome: s.home });
    const [l1, r1, r2] = await Promise.all([
      concurrent.list({ agentId: "a1" }),
      concurrent.read({ agentId: "a1", kind: "assistant", locator: "m1", index: 0 }),
      concurrent.read({ agentId: "a1", kind: "assistant", locator: "m1", index: 1 }),
    ]);
    assert.equal(l1.ok, true);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(concurrentCalls.length, 1, "并发 list/read 单飞只允许一次 pages() 扫描");

    // 失败不缓存：先失败后成功可在同一 handler 上恢复。
    let fail = true;
    const flakyCalls: any[] = [];
    const flakyProvider = () => fail ? [{ payload: { error: "temporary" } }] : [page(entries, false)];
    const flaky = createGallery({ getPaseo: () => fakePaseo("a1", s.cwd, flakyProvider, flakyCalls).api, trustedImageHome: s.home });
    assert.deepEqual(await flaky.list({ agentId: "a1" }), { ok: false, code: "NOT_FOUND" });
    fail = false;
    const recovered = await flaky.list({ agentId: "a1" });
    assert.equal(recovered.ok, true, "失败不得写入缓存，恢复后应重新扫描成功");
    assert.equal(recovered.items.length, 3);
  } finally { s.cleanup(); }
});

test("R251-A7 元数据缓存有界：条数上限与字符预算淘汰最旧且不超预算，预算内不重复扫描", async () => {
  const s = setup();
  try {
    const createGallery = await loadGalleryFactory();
    writeFileSync(join(s.attach, "u.png"), PNG);
    const entryFor = (name: string) => [userEntry("t1", 1, `u-${name}`, [img(`id-${name}`, `${name}.png`, join(s.attach, "u.png"))])];
    const scans: Record<string, number> = {};
    const makeApi = () => ({
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, cwd: s.cwd } }),
          timeline: {
            async *pages() {
              scans[id] = (scans[id] ?? 0) + 1;
              yield page(entryFor(id), false);
            },
          },
        }),
      },
    });
    const gallery = createGallery({ getPaseo: makeApi, trustedImageHome: s.home, cacheTtlMs: 60_000, maxCachedAgents: 2 });
    assert.equal((await gallery.list({ agentId: "a" })).ok, true);
    assert.equal((await gallery.list({ agentId: "b" })).ok, true);
    assert.equal((await gallery.list({ agentId: "a" })).ok, true);
    assert.equal(scans.a, 1, "a 仍在缓存内不应重扫");
    assert.equal((await gallery.list({ agentId: "c" })).ok, true, "写入 c 淘汰最旧 a");
    assert.equal((await gallery.list({ agentId: "b" })).ok, true);
    assert.equal(scans.b, 1, "b 仍在条数上限内");
    assert.equal((await gallery.list({ agentId: "a" })).ok, true);
    assert.equal(scans.a, 2, "超出 maxCachedAgents=2 后最旧的 a 已被淘汰须重扫");
    assert.equal(scans.b, 1);
    assert.equal((await gallery.list({ agentId: "b" })).ok, true);
    // 写入 a 时淘汰最旧的 b，因此 b 此处必须重扫；随后写入 b 淘汰 c。
    assert.equal(scans.b, 2);
    // 字符预算：maxCachedChars 小于单条索引权重时不缓存，每次重扫；预算内命中不重扫。
    const tinyScans: Record<string, number> = {};
    const tinyApi = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, cwd: s.cwd } }),
          timeline: {
            async *pages() {
              tinyScans[id] = (tinyScans[id] ?? 0) + 1;
              yield page(entryFor(id), false);
            },
          },
        }),
      },
    };
    const tiny = createGallery({ getPaseo: () => tinyApi, trustedImageHome: s.home, cacheTtlMs: 60_000, maxCachedChars: 16 });
    assert.equal((await tiny.list({ agentId: "big" })).ok, true);
    assert.equal((await tiny.list({ agentId: "big" })).ok, true);
    assert.equal(tinyScans.big, 2, "单条元数据超过字符预算绝不缓存");
    const roomyScans: Record<string, number> = {};
    const roomyApi = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, cwd: s.cwd } }),
          timeline: {
            async *pages() {
              roomyScans[id] = (roomyScans[id] ?? 0) + 1;
              yield page(entryFor(id), false);
            },
          },
        }),
      },
    };
    const roomy = createGallery({ getPaseo: () => roomyApi, trustedImageHome: s.home, cacheTtlMs: 60_000, maxCachedChars: 4096 });
    assert.equal((await roomy.list({ agentId: "x" })).ok, true);
    assert.equal((await roomy.list({ agentId: "y" })).ok, true);
    assert.equal((await roomy.list({ agentId: "x" })).ok, true);
    assert.equal((await roomy.list({ agentId: "y" })).ok, true);
    assert.equal(roomyScans.x, 1);
    assert.equal(roomyScans.y, 1);
  } finally { s.cleanup(); }
});

test("R251-A8 同 locator 重复消息分歧 fail-closed：重复 messageId 异图/异用户图读返回 NOT_FOUND，不猜路径", async () => {
  const s = setup();
  try {
    const createGallery = await loadGalleryFactory();
    writeFileSync(join(s.attach, "a.png"), PNG);
    writeFileSync(join(s.attach, "b.png"), PNG_ALT);
    const p = s.cwdPosix;
    writeFileSync(join(s.cwd, "稿", "a.png"), PNG);
    writeFileSync(join(s.cwd, "稿", "b.png"), PNG_ALT);
    const entries = [
      userEntry("t1", 1, "dup-u", [img("i1", "a.png", join(s.attach, "a.png"))]),
      userEntry("t2", 2, "dup-u", [img("i1", "a.png", join(s.attach, "b.png"))]),
      assistantEntry("t1", 3, "dup-m", `![甲](${p}/稿/a.png)`),
      assistantEntry("t2", 4, "dup-m", `![甲](${p}/稿/b.png)`),
    ];
    const gallery = createGallery({ getPaseo: () => fakePaseo("a1", s.cwd, () => [page(entries, false)]).api, trustedImageHome: s.home });
    const listed = await gallery.list({ agentId: "a1" });
    assert.equal(listed.ok, true);
    assert.equal(listed.items.length, 4, "同名重复/多条消息按时间顺序全部保留");
    assert.deepEqual(await gallery.read({ agentId: "a1", kind: "user", locator: "dup-u", index: 0 }), { ok: false, code: "NOT_FOUND" }, "重复 locator 指向不同文件必须 fail-closed");
    assert.deepEqual(await gallery.read({ agentId: "a1", kind: "assistant", locator: "dup-m", index: 0 }), { ok: false, code: "NOT_FOUND" });
    // 重复但同字节/同路径仍可安全读取。
    const sameEntries = [
      assistantEntry("t1", 1, "same-m", `![甲](${p}/稿/a.png)`),
      assistantEntry("t2", 2, "same-m", `![乙](${p}/稿/a.png)`),
    ];
    const sameGallery = createGallery({ getPaseo: () => fakePaseo("a1", s.cwd, () => [page(sameEntries, false)]).api, trustedImageHome: s.home });
    const sameList = await sameGallery.list({ agentId: "a1" });
    assert.equal(sameList.ok, true);
    assert.equal(sameList.items.length, 2);
    const sameRead = await sameGallery.read({ agentId: "a1", kind: "assistant", locator: "same-m", index: 0 });
    assert.equal(sameRead.ok, true);
  } finally { s.cleanup(); }
});
