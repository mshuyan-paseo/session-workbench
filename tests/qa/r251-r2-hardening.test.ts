import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * R251 r2 终审 F-01 + S-01 先红后绿回归：
 *  - F-01：scan.complete === false（bytes_limit/page_limit 等预算中止）绝不写入或覆盖 30s 元数据缓存；
 *    本次如实返回 { ok:true, items, truncated:true }，下一次请求立即重扫恢复完整清单（6 项 truncated:false）。
 *  - S-01：显示名先剥离首尾空白/末尾斜杠与 ASCII+Unicode 双向控制符，拒绝空/./../目录路径，
 *    返回空并回退默认安全标签（用户图片/省略 fileName），绝不残留 ".."、尾随目录段名或 U+202E。
 */

const C = (await import("../../shared/chat-image-contract.ts")) as any;
const { createChatSessionGalleryHandlers } = (await import("../../server/chat/session-gallery.ts")) as any;

interface Setup { root: string; cwd: string; home: string; attach: string; cleanup: () => void }
function setup(): Setup {
  const root = mkdtempSync(join(tmpdir(), "sw-r251-r2-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  const attach = join(root, "attachments");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(attach, { recursive: true });
  return { root, cwd, home, attach, cleanup: () => rmSync(root, { recursive: true, force: true }) };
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
        yield v;
        const payload: any = v?.payload ?? v;
        if (!payload || payload.error || payload.hasOlder !== true) return;
        if (!payload.startCursor || typeof payload.startCursor !== "object") throw new Error("timeline cursor missing while hasOlder=true");
        cursor = payload.startCursor;
        direction = "before";
      }
    },
  };
  return { calls, api: { agents: { ref: (id: string) => ({ refresh: async () => ({ agent: { id, cwd } }), timeline }) } } };
}
function userEntry(turnId: string, seq: number, messageId: string, images: any[], opts: { text?: string } = {}) {
  return {
    turnId, seqStart: seq,
    item: { type: "user_message", text: opts.text ?? "正文", messageId, images },
  };
}
function img(id: string, fileName: any, path: string) {
  return { id, fileName, mimeType: "image/png", size: 4, path };
}

test("R251-R2-F01a bytes_limit 不完整扫描严禁写缓存：返回部分截断后 provider 恢复，下一次请求立即重扫返回完整 6 项", async () => {
  const s = setup();
  try {
    const attachPath = join(s.attach, "one.png");
    writeFileSync(attachPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const PAD = "P".repeat(600);
    const buildEntries = (padded: boolean) => Array.from({ length: 6 }, (_, i) =>
      userEntry(`t-${i + 1}`, i + 1, `u-${i + 1}`, [img(`img-${i + 1}`, `图-${i + 1}.png`, attachPath)], { text: `${padded ? PAD : "正文"}-${i + 1}` }),
    );
    const paddedSizes = buildEntries(true).map(entry => Buffer.byteLength(JSON.stringify(entry), "utf8"));
    // 只够接受最新页 3 条；下一页第一条就会触发 bytes_limit，而恢复为短正文后可完整扫完 6 条。
    const newestPageBytes = paddedSizes[3]! + paddedSizes[4]! + paddedSizes[5]!;
    const maxBytes = newestPageBytes + Math.floor(paddedSizes[2]! / 2);
    let providerMode: "padded" | "plain" = "padded";
    const calls: any[] = [];
    const responses = () => {
      const entries = buildEntries(providerMode === "padded");
      return [page(entries.slice(3), true, { seq: 3 }), page(entries.slice(0, 3), false)];
    };
    const handler = createChatSessionGalleryHandlers({
      getPaseo: () => fakePaseo("a1", s.cwd, responses, calls).api,
      trustedImageHome: s.home,
      maxBytes,
    });
    const partial = await handler.list({ agentId: "a1" });
    assert.equal(partial.ok, true);
    assert.equal(partial.truncated, true, "bytes_limit 预算中止必须如实 truncated:true");
    assert.deepEqual(partial.items.map((item: any) => item.messageId), ["u-4", "u-5", "u-6"], "本次返回已接受的最新 3 条且正序");
    assert.equal(calls.length, 2, "首次部分扫描读取了最新页+触发预算的旧页");
    // provider 恢复：同一 handler 的下一请求必须立即重扫，而不是命中被污染的部分缓存。
    providerMode = "plain";
    const recovered = await handler.list({ agentId: "a1" });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.truncated, false, "预算不完整扫描绝不写缓存，恢复后应立即返回完整清单");
    assert.deepEqual(recovered.items.map((item: any) => item.messageId), ["u-1", "u-2", "u-3", "u-4", "u-5", "u-6"]);
    assert.equal(calls.length, 4, "恢复后的请求必须重新执行 pages() 扫描");
    assert.equal(C.chatSessionImagesListOutputSchema.safeParse(recovered).success, true);
  } finally { s.cleanup(); }
});

test("R251-R2-F01b 不完整扫描不得覆写先前完整缓存：旧完整 6 项缓存过期后 provider 短暂退化，恢复后立即重扫仍返回完整 6 项", async () => {
  const s = setup();
  try {
    const attachPath = join(s.attach, "one.png");
    writeFileSync(attachPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const PAD = "Q".repeat(700);
    const buildEntries = (padded: boolean) => Array.from({ length: 6 }, (_, i) =>
      userEntry(`t-${i + 1}`, i + 1, `u-${i + 1}`, [img(`img-${i + 1}`, `图-${i + 1}.png`, attachPath)], { text: `${padded ? PAD : "正文"}-${i + 1}` }),
    );
    const paddedSizes = buildEntries(true).map(entry => Buffer.byteLength(JSON.stringify(entry), "utf8"));
    const maxBytes = paddedSizes[3]! + paddedSizes[4]! + paddedSizes[5]! + Math.floor(paddedSizes[2]! / 2);
    let now = 5_000_000;
    let mode: "plain" | "padded" = "plain";
    const calls: any[] = [];
    const responses = () => {
      const entries = buildEntries(mode === "padded");
      return [page(entries.slice(3), true, { seq: 3 }), page(entries.slice(0, 3), false)];
    };
    const handler = createChatSessionGalleryHandlers({
      getPaseo: () => fakePaseo("a1", s.cwd, responses, calls).api,
      trustedImageHome: s.home,
      maxBytes,
      now: () => now,
      cacheTtlMs: 30_000,
    });
    const completeFirst = await handler.list({ agentId: "a1" });
    assert.equal(completeFirst.ok, true);
    assert.equal(completeFirst.truncated, false);
    assert.equal(completeFirst.items.length, 6);
    assert.equal(calls.length, 2, "完整扫描结果进入 30s 元数据缓存");
    const cached = await handler.list({ agentId: "a1" });
    assert.equal(cached.ok, true);
    assert.equal(cached.items.length, 6);
    assert.equal(calls.length, 2, "TTL 内命中完整缓存不重扫");
    // TTL 过期后 provider 短暂触发 bytes_limit：本次只能返回部分，且绝不能把部分结果写进/覆盖缓存。
    now += 30_001;
    mode = "padded";
    const degraded = await handler.list({ agentId: "a1" });
    assert.equal(degraded.ok, true);
    assert.equal(degraded.truncated, true);
    assert.deepEqual(degraded.items.map((item: any) => item.messageId), ["u-4", "u-5", "u-6"]);
    assert.equal(calls.length, 4);
    // 距退化请求仅 1ms 且仍在原先 30s 窗口内，provider 恢复后下一次请求必须立即重扫得到完整 6 项。
    now += 1;
    mode = "plain";
    const recovered = await handler.list({ agentId: "a1" });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.truncated, false, "部分结果不得覆盖/占据缓存槽，恢复后应立即完整");
    assert.deepEqual(recovered.items.map((item: any) => item.messageId), ["u-1", "u-2", "u-3", "u-4", "u-5", "u-6"]);
    assert.equal(calls.length, 6, "恢复后的请求必须重新扫描而非返回被缓存的部分结果");
    // 恢复后的完整结果正常缓存。
    const cachedAgain = await handler.list({ agentId: "a1" });
    assert.equal(cachedAgain.ok, true);
    assert.equal(cachedAgain.truncated, false);
    assert.equal(cachedAgain.items.length, 6);
    assert.equal(calls.length, 6);
  } finally { s.cleanup(); }
});

test("R251-R2-F01c page_limit / entries_limit 任何预算中止均不缓存部分结果：仅 scan.complete===true 才写入元数据缓存", async () => {
  const s = setup();
  try {
    const attachPath = join(s.attach, "one.png");
    writeFileSync(attachPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const buildEntries = () => Array.from({ length: 6 }, (_, i) =>
      userEntry(`t-${i + 1}`, i + 1, `u-${i + 1}`, [img(`img-${i + 1}`, `图-${i + 1}.png`, attachPath)]),
    );
    // page_limit：第一轮两页触发 page_limit；恢复为单页完整后应返回 truncated:false。
    let mode: "two-pages" | "one-page" = "two-pages";
    const pageResponses = () => {
      const entries = buildEntries();
      if (mode === "one-page") return [page(entries, false)];
      return [page(entries.slice(3), true, { seq: 3 }), page(entries.slice(0, 3), false)];
    };
    let scanCount = 0;
    const pageHandler2 = createChatSessionGalleryHandlers({
      getPaseo: () => {
        scanCount += 1;
        return fakePaseo("a1", s.cwd, pageResponses).api;
      },
      trustedImageHome: s.home,
      maxPages: 1,
    });
    const pagePartial = await pageHandler2.list({ agentId: "a1" });
    assert.equal(pagePartial.ok, true);
    assert.equal(pagePartial.truncated, true);
    assert.equal(pagePartial.items.length, 3);
    assert.equal(scanCount, 1, "首轮新建一次 provider 并触发 page_limit");
    mode = "one-page";
    const pageRecovered = await pageHandler2.list({ agentId: "a1" });
    assert.equal(pageRecovered.ok, true);
    assert.equal(pageRecovered.truncated, false, "page_limit 部分结果不得缓存，恢复为单页完整后应立即返回 6 项 truncated:false");
    assert.equal(pageRecovered.items.length, 6);
    assert.equal(scanCount, 2, "page_limit 部分结果未缓存，恢复后必须再次扫描");

    // entries_limit：首轮 provider 给 2 页（预算 3 条在第二页触发 entries_limit）；恢复为仅 3 条完整页后应 truncated:false。
    let entryMode: "over" | "exact" = "over";
    let entryScans = 0;
    const entryResponses = () => {
      const entries = buildEntries();
      if (entryMode === "exact") return [page(entries.slice(0, 3), false)];
      return [page(entries.slice(3), true, { seq: 3 }), page(entries.slice(0, 3), false)];
    };
    const entryHandler = createChatSessionGalleryHandlers({
      getPaseo: () => {
        entryScans += 1;
        return fakePaseo("a1", s.cwd, entryResponses).api;
      },
      trustedImageHome: s.home,
      maxEntries: 3,
    });
    const entryPartial = await entryHandler.list({ agentId: "a1" });
    assert.equal(entryPartial.ok, true);
    assert.equal(entryPartial.truncated, true, "entries_limit 预算中止必须 truncated:true");
    assert.equal(entryPartial.items.length, 3);
    assert.equal(entryScans, 1);
    entryMode = "exact";
    const entryRecovered = await entryHandler.list({ agentId: "a1" });
    assert.equal(entryRecovered.ok, true);
    assert.equal(entryRecovered.truncated, false, "entries_limit 部分结果不得缓存，恢复为恰好完整页后应 truncated:false");
    assert.equal(entryRecovered.items.length, 3);
    assert.equal(entryScans, 2, "entries_limit 部分结果未缓存，恢复后必须重扫");
  } finally { s.cleanup(); }
});

test("R251-R2-S01 显示名清洗：../..、a/b/、dir/sub/、纯斜杠、.、..、U+202E 双向控制符与 ASCII 控制符均安全回退或净化，零目录残留零欺骗字符", async () => {
  const s = setup();
  try {
    const target = join(s.attach, "ok.png");
    writeFileSync(target, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const entries = [
      userEntry("t1", 1, "u-1", [img("i1", "../..", target)]),
      userEntry("t2", 2, "u-2", [img("i2", "a/b/", target)]),
      userEntry("t3", 3, "u-3", [img("i3", "dir/sub/", target)]),
      userEntry("t4", 4, "u-4", [img("i4", "///", target)]),
      userEntry("t5", 5, "u-5", [img("i5", ".", target)]),
      userEntry("t6", 6, "u-6", [img("i6", "..", target)]),
      userEntry("t7", 7, "u-7", [img("i7", "evil\u202Egnp.exe", target)]),
      userEntry("t8", 8, "u-8", [img("i8", "\u202E\u2066\u200F\u061C", target)]),
      userEntry("t9", 9, "u-9", [img("i9", "bad\u0000\u001fname.png", target)]),
      userEntry("t10", 10, "u-10", [img("i10", "  dir/sub/  ", target)]),
      userEntry("t11", 11, "u-11", [img("i11", "a\\b\\", target)]),
      userEntry("t12", 12, "u-12", [img("i12", "  \u202E  ", target)]),
      userEntry("t13", 13, "u-13", [img("i13", "C:\\fakepath\\合法图.PNG", target)]),
    ];
    const handler = createChatSessionGalleryHandlers({
      getPaseo: () => fakePaseo("a1", s.cwd, [page(entries, false)]).api,
      trustedImageHome: s.home,
    });
    const out = await handler.list({ agentId: "a1" });
    assert.equal(out.ok, true);
    assert.equal(out.items.length, 13);
    const byId: Record<string, any> = Object.fromEntries(out.items.map((item: any) => [item.imageId, item]));
    for (const [id, label] of [
      ["i1", "../.."], ["i2", "a/b/"], ["i3", "dir/sub/"], ["i4", "///"], ["i5", "."], ["i6", ".."],
      ["i8", "bidi-only"], ["i10", "whitespace + trailing slash"], ["i11", "trailing backslash"], ["i12", "bidi + whitespace"],
    ] as const) {
      assert.equal(byId[id].fileName, undefined, `${label} 必须省略 fileName`);
      assert.equal(byId[id].alt, "用户图片", `${label} 必须回退默认安全标签「用户图片」`);
      assert.equal(JSON.stringify(byId[id]).includes(".."), false, `${label} 绝不残留 ".."`);
      assert.equal(JSON.stringify(byId[id]).includes("sub"), false, `${label} 绝不残留尾随目录段名`);
    }
    assert.equal(byId.i7.fileName, "evilgnp.exe", "必须过滤 U+202E");
    assert.equal(byId.i7.alt, "evilgnp.exe");
    assert.equal(byId.i7.fileName.includes("\u202E"), false);
    assert.equal(byId.i9.fileName, "badname.png", "必须过滤 ASCII 控制符");
    assert.equal(byId.i13.fileName, "合法图.PNG", "仅保留最后一个文件名段，剥离盘符/目录段");
    assert.equal(byId.i13.alt, "合法图.PNG");
    const json = JSON.stringify(out);
    for (const badChar of ["\u202E", "\u2066", "\u200F", "\u061C", "\u0000", "\u001f"]) {
      assert.equal(json.includes(badChar), false, `输出不得包含控制/双向控制字符 U+${badChar.charCodeAt(0).toString(16)}`);
    }
    assert.equal(C.chatSessionImagesListOutputSchema.safeParse(out).success, true);
  } finally { s.cleanup(); }
});
