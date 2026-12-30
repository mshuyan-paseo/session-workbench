import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatStripOverflowLabel, extractChatStripImageCandidates, CHAT_IMAGE_STRIP_MAX_TRACKED } from "../../shared/chat-image-strip.ts";
import { chatMessageImageReadInputSchema, chatMessageImageReadRpc, CHAT_MESSAGE_IMAGE_READ_RPC_NAME } from "../../shared/chat-image-contract.ts";
import { QA_IMAGE_READ_RPC_NAME } from "../../shared/qa-contract.ts";
import { createChatMessageImageHandler } from "../../server/chat/image-strip.ts";
import { readSafeRasterImage, trustedQaImageRoots } from "../../server/qa/images.ts";

const PNG = Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,0x0d,0x49,0x48,0x44,0x52,0,0,0,1,0,0,0,1,8,6,0,0,0]);
const JPEG = Buffer.from([0xff,0xd8,0xff,0xe0,0,0x10,0x4a,0x46,0x49,0x46,0]);
const GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1");
const WEBP = Buffer.concat([Buffer.from("RIFF"),Buffer.from([0x1a,0,0,0]),Buffer.from("WEBPVP8 "),Buffer.alloc(14)]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

function candidates(text: string) { return extractChatStripImageCandidates(text); }

test("R208/R256 识别器：纯链接 [文字](本地图) 裸目标/尖括号/file URL/标题，仅本地栅格，R254 合法工作区相对路径纳入；远程/SVG/转义仍排除", () => {
  const text = [
    "远程 [r](https://x/a.png) 相对 [rel](assets/a.png) 矢量 [v](C:/a.svg) 普通 [link](C:/a.png)",
    '[登录页终稿](<file:///C:/设计稿/a%20b.png> "标题") 与 [工作台](D:\\design\\two.jpg \'t\') 和 [移动](C:/three.webp)',
    "末尾 `[code](C:/fake.png)`。",
    "转义 \\[esc](C:/a.png)",
  ].join("\n");
  const r = candidates(text);
  // R254 / REQ-122：assets/a.png 是合法工作区相对栅格路径，按出现顺序纳入并标记 relative。
  // R256 / REQ-124：普通 [link](C:/a.png) 纯链接现在进入消息底部附图条。
  assert.deepEqual(r.items.map(x => x.alt), ["rel", "link", "登录页终稿", "工作台", "移动"]);
  assert.deepEqual(r.items.map(x => x.index), [0, 1, 2, 3, 4]);
  assert.equal(r.total, 5);
  assert.equal(r.items[0]!.destination, "assets/a.png");
  assert.equal(r.items[0]!.relative, true);
  assert.equal(r.items[1]!.destination, "C:/a.png");
  assert.equal(r.items[2]!.destination, "C:/设计稿/a b.png");
  assert.equal(r.items[2]!.relative, false);
  assert.equal(r.items[3]!.destination, "D:/design/two.jpg");
});

test("R208 识别器：引用式 full/collapsed/shortcut、定义先后与首定义、去重按规范路径首现定序", () => {
  const text = [
    "先看 [总览][Hero] 与 [图注][hero] 和 [Hero][]。",
    "[唯一入口] 后面紧接 [别名](C:/稿/a.png)。",
    "[重复编码](<file:///C:/稿/a%2Epng>)",
    "",
    "[HERO]: C:/稿/主视觉.png \"title\"",
    "[hero]: C:/稿/不应覆盖.png",
    "[唯一入口]: <C:/稿/one.png>",
  ].join("\n");
  const r = candidates(text);
  // All three first-line references resolve to HERO's first definition => one deduped entry.
  assert.deepEqual(r.items.map(x => x.alt), ["总览", "唯一入口", "别名"]);
  assert.deepEqual(r.items.map(x => x.destination), ["C:/稿/主视觉.png", "C:/稿/one.png", "C:/稿/a.png"]);
  assert.equal(r.total, 3);
});

test("R208 识别器：围栏/缩进/多行行内代码/HTML/公式里的伪图不进候选，区间外真图仍在", () => {
  const fake = "[伪图](C:/repo/fake.png)";
  const cases = [
    "```md\n" + fake + "\n```",
    "~~~\n" + fake + "\n~~~",
    "- 列表项\n  ````md\n  " + fake + "\n  ````",
    "> 引用\n> ```md\n> " + fake + "\n> ```",
    "    " + fake,
    "`单` ``" + fake + "`` 多反引号\n跨行 `" + fake + "\n仍在code` 后面",
    "<!-- " + fake + " -->",
    "<pre>" + fake + "</pre>",
    "<code>" + fake + "</code>",
    "<script>const x='" + fake + "';</script>",
    // R1-MF-02: real mdast/math nodes replace the former handwritten masks. Canonical
    // micromark-extension-math defines `$…$`, same-line `$$…$$` and block `$$` math nodes.
    "$$\n" + fake + "\n$$",
    "$$" + fake + "$$",
    "$" + fake + "$",
    // R1B: the host also treats LaTeX slash delimiters as math, so these expectations are mandatory.
    "\\[" + fake + "\\]",
    "\\(" + fake + "\\)",
    '<img src="C:/repo/raw.png" alt="x">',
  ];
  for (const text of cases) {
    assert.deepEqual(candidates(text).items, [], "应保守屏蔽/不支持: " + text);
  }
  const mixed = "``" + fake + "``\n<pre>" + fake + "</pre>\n真图 [真图](C:/repo/real.png)";
  assert.deepEqual(candidates(mixed).items.map(x => [x.index, x.alt, x.destination]), [[0, "真图", "C:/repo/real.png"]]);
});

test("R208 识别器：CRLF/转义斜杠与8张上限、超8统计+N及有界计数，绝不改写原文", () => {
  const refs = Array.from({ length: 11 }, (_, i) => `[图${i + 1}](C:/稿/${i + 1}.png)`).join("\r\n");
  const frozen = refs;
  const r = candidates(refs);
  assert.equal(frozen, refs);
  assert.equal(r.items.length, 8);
  assert.deepEqual(r.items.map(x => x.index), [0,1,2,3,4,5,6,7]);
  assert.equal(r.total, 11);
  assert.equal(r.countCapped, false);
  assert.equal(chatStripOverflowLabel(r), "+3");
  assert.equal(chatStripOverflowLabel(candidates(refs.split("\r\n").slice(0,8).join("\n"))), null);
  const many = Array.from({ length: 70 }, (_, i) => `[g${i}](C:/稿/overflow-${i}.png)`).join("\n");
  const capped = candidates(many);
  assert.equal(capped.items.length, 8);
  assert.equal(capped.total, CHAT_IMAGE_STRIP_MAX_TRACKED);
  assert.equal(capped.countCapped, true);
  assert.equal(chatStripOverflowLabel(capped), "+56+");
  assert.equal(candidates("").total, 0);
});

test("R208 RPC 契约：新并列方法，严格只收 agentId/messageId/index 0..7，输出沿用QA封闭码", () => {
  assert.equal(CHAT_MESSAGE_IMAGE_READ_RPC_NAME, "session-workbench.chat.message.image.read");
  assert.notEqual(CHAT_MESSAGE_IMAGE_READ_RPC_NAME, QA_IMAGE_READ_RPC_NAME);
  assert.equal(chatMessageImageReadRpc.name, CHAT_MESSAGE_IMAGE_READ_RPC_NAME);
  for (let index = 0; index <= 7; index += 1) assert.equal(chatMessageImageReadInputSchema.safeParse({ agentId: "a1", messageId: "m1", index }).success, true);
  const invalid: any[] = [
    { agentId: "a1", messageId: "m1", index: -1 }, { agentId: "a1", messageId: "m1", index: 8 }, { agentId: "a1", messageId: "m1", index: 65 },
    { agentId: "a1", messageId: "m1", index: 1.5 }, { agentId: "a1", messageId: "m1", index: "0" }, { agentId: "a1", messageId: "", index: 0 },
    { agentId: "a1", messageId: "m1", index: 0, path: "C:/a.png" }, { agentId: "a1", messageId: "m1", index: 0, src: "C:/a.png" },
    { agentId: "a1", messageId: "m1", index: 0, cwd: "C:/" }, { agentId: "a1", messageId: "m1", index: 0, roots: [] },
    { agentId: "a1", messageId: "m1", occurrence: 0 }, { agentId: "a1", messageId: "m1", index: 0, variant: "full" }, null, [],
  ];
  for (const input of invalid) assert.equal(chatMessageImageReadInputSchema.safeParse(input).success, false, JSON.stringify(input));
});

interface Setup { root: string; cwd: string; home: string; cleanup: () => void; pages: (text: string, messageId?: string, extra?: any[]) => any[]; }
function setup(): Setup {
  const root = mkdtempSync(join(tmpdir(), "sw-r208-strip-"));
  const cwd = join(root, "project"); const home = join(root, "home");
  mkdirSync(join(cwd, "稿"), { recursive: true }); mkdirSync(home, { recursive: true });
  return { root, cwd, home, cleanup: () => rmSync(root, { recursive: true, force: true }), pages: (text, messageId = "msg-1", extra = []) => {
    const entries = [{ item: { type: "assistant_message", messageId, text } }, ...extra.map(item => ({ item }))];
    return [{ payload: { entries, hasOlder: false } }];
  } };
}
function fakePaseo(agentId: string, cwd: string, responses: any[], calls: any[] = []) {
  const timeline = {
    async *pages(opts: any = {}) {
      let direction = opts.direction ?? "tail";
      let cursor = opts.cursor;
      for (let pageNo = 0; pageNo < 1000; pageNo += 1) {
        calls.push({ ...opts, direction, ...(cursor ? { cursor } : {}) });
        const v = responses.shift();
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
  return { calls, api: { agents: { ref: (id: string) => ({ refresh: async () => { if (id !== agentId) throw new Error("no agent"); return { agent: { id: agentId, cwd } }; }, timeline }) } } };
}

test("R208 服务端：权威原文重算 index，按原字节返回PNG/JPEG/GIF/WebP；旧QA reader契约不变", async () => {
  const s = setup(); try {
    for (const [name, bytes] of [["a.png", PNG],["b.jpg", JPEG],["c.gif", GIF],["d.webp", WEBP]] as const) writeFileSync(join(s.cwd, "稿", name), bytes);
    const p = s.cwd.replace(/\\/g, "/");
    const text = `前 [甲](<${p}/稿/a.png>) 中 [乙](${p}/稿/b.jpg) [丙](${p}/稿/c.gif) [丁](${p}/稿/d.webp) 后`;
    for (const [i, [mime, bytes]] of [["image/png",PNG],["image/jpeg",JPEG],["image/gif",GIF],["image/webp",WEBP]].entries()) {
      const fake = fakePaseo("agent-1", s.cwd, s.pages(text));
      const read = createChatMessageImageHandler({ getPaseo: () => fake.api, trustedImageHome: s.home });
      const out = await read({ agentId: "agent-1", messageId: "msg-1", index: i });
      assert.deepEqual(out, { ok: true, mime, byteLength: bytes.length, base64: bytes.toString("base64") });
    }
    const fake = fakePaseo("agent-1", s.cwd, s.pages(text));
    const read = createChatMessageImageHandler({ getPaseo: () => fake.api, trustedImageHome: s.home });
    assert.deepEqual(await read({ agentId: "agent-1", messageId: "msg-1", index: 4 }), { ok: false, code: "NOT_FOUND" });
    assert.equal(JSON.stringify(await read({ agentId: "agent-1", messageId: "msg-1", index: 0, path: join(s.cwd,"稿","a.png") })).includes(s.cwd), false);
  } finally { s.cleanup(); }
});

test("R208 服务端：时间线向前分页、重复messageId异文/畸形/错误页/错agent/user_message 全部fail-closed", async () => {
  const s = setup(); try {
    writeFileSync(join(s.cwd,"real.png"), PNG);
    const realDest = s.cwd.replace(/\\/g, "/") + "/real.png";
    let r = s.pages(`[real](${realDest})`);
    r = [{ payload: { entries: [{ item: { type: "text", text: "newer" } }], hasOlder: true, startCursor: { id: "c1" } } }, ...r];
    let fake = fakePaseo("a", s.cwd, r);
    let read = createChatMessageImageHandler({ getPaseo: () => fake.api, trustedImageHome: s.home });
    assert.equal((await read({ agentId:"a", messageId:"msg-1", index:0 })).ok, true);
    assert.equal(fake.calls[1].direction, "before");
    assert.deepEqual(fake.calls[1].cursor, { id: "c1" });
    assert.equal(fake.calls[1].limit, 200);
    assert.equal(typeof fake.calls[1].timeoutMs, "number");
    assert.ok(fake.calls[1].signal instanceof AbortSignal);
    assert.deepEqual(await read({ agentId:"a", messageId:"missing", index:0 }), { ok:false, code:"NOT_FOUND" });
    // user_message with colliding id is never authoritative
    fake = fakePaseo("a", s.cwd, s.pages(`[real](${realDest})`).map(p => ({ payload: { ...p.payload, entries: [{ item: { type:"user_message", messageId:"msg-1", text:p.payload.entries[0].item.text } }] } })));
    read = createChatMessageImageHandler({ getPaseo: () => fake.api, trustedImageHome: s.home });
    assert.deepEqual(await read({ agentId:"a", messageId:"msg-1", index:0 }), { ok:false, code:"NOT_FOUND" });
    for (const bad of [
      [{ payload: { entries: [], hasOlder: true, startCursor: null } }],
      [{ payload: { entries: [], hasOlder: true, startCursor: { id: "same" } } }, { payload: { entries: [], hasOlder: true, startCursor: { id: "same" } } }],
      [{ payload: { entries: [], hasOlder: true, startCursor: { id: "x" } } }, { payload: { entries: [], hasOlder: true, startCursor: { id: "y" } } }, { payload: { entries: [], hasOlder: false } }],
      [{ payload: { error: "boom" } }], [{ payload: { entries: "no" } }], [new Error("network")],
      [{ payload: { entries: [{ item:{ type:"assistant_message", messageId:"msg-1", text:`[x](${realDest})` } }, { item:{ type:"assistant_message", messageId:"msg-1", text:`[y](${realDest}) other` } }], hasOlder:false } }],
    ]) {
      fake = fakePaseo("a", s.cwd, bad);
      read = createChatMessageImageHandler({ getPaseo: () => fake.api, trustedImageHome: s.home });
      assert.deepEqual(await read({ agentId:"a", messageId:"msg-1", index:0 }), { ok:false, code:"NOT_FOUND" }, JSON.stringify(bad));
    }
    fake = fakePaseo("other", s.cwd, []);
    read = createChatMessageImageHandler({ getPaseo: () => fake.api, trustedImageHome: s.home });
    assert.deepEqual(await read({ agentId:"a", messageId:"msg-1", index:0 }), { ok:false, code:"NOT_FOUND" });
  } finally { s.cleanup(); }
});

test("R208 服务端安全：复用现行reader——越界/悬空链接拒绝，目录/SVG伪装/BMP/超大拒绝，根内link指向根内普通文件按现行放行", async () => {
  const s = setup(); try {
    const project = s.cwd;
    const outside = join(s.root, "outside"); mkdirSync(outside);
    writeFileSync(join(outside, "secret.png"), PNG); writeFileSync(join(project, "good.png"), PNG);
    writeFileSync(join(project, "fake.png"), SVG); writeFileSync(join(project, "pic.bmp"), Buffer.from("BM......"));
    // R257: preview limit raised from 4 MiB to 8 MiB; exact 8 MiB remains accepted, 8 MiB + 1 byte TOO_LARGE.
    writeFileSync(join(project, "huge.png"), Buffer.concat([PNG, Buffer.alloc(8 * 1024 * 1024 + 1 - PNG.length)]));
    const exact = Buffer.concat([PNG, Buffer.alloc(8 * 1024 * 1024 - PNG.length)]); writeFileSync(join(project, "exact.png"), exact);
    mkdirSync(join(project, "dir.png"));
    let junctionMade = false; try { symlinkSync(outside, join(project, "escape-link"), "junction"); junctionMade = true; } catch {}
    let insideLinkMade = false; try { symlinkSync(join(project, "good.png"), join(project, "inside-link.png"), "file"); insideLinkMade = true; } catch {}
    const base = "C:/";
    const text = [
      `[outside](${outside.replace(/\\/g,"/")}/secret.png)`, `[sv](${project.replace(/\\/g,"/")}/fake.png)`, `[bmp](${project.replace(/\\/g,"/")}/pic.bmp)`,
      `[huge](${project.replace(/\\/g,"/")}/huge.png)`, `[exact](${project.replace(/\\/g,"/")}/exact.png)`, `[dir](${project.replace(/\\/g,"/")}/dir.png)`,
      ...(junctionMade ? [`[escape](${project.replace(/\\/g,"/")}/escape-link/secret.png)`] : []),
      `[insideLink](${project.replace(/\\/g,"/")}/inside-link.png)`,
    ].join("\n");
    const results: any[] = []; for (let i=0;i<8;i++) {
      const fake = fakePaseo("a", project, s.pages(text));
      const read = createChatMessageImageHandler({ getPaseo: () => fake.api, trustedImageHome: s.home });
      results.push(await read({agentId:"a",messageId:"msg-1",index:i}));
    }
    const extracted = candidates(text);
    const byAlt = Object.fromEntries(extracted.items.map((c,i) => [c.alt, results[i]]));
    assert.ok(byAlt.outside, `outside candidate missing: ${JSON.stringify(extracted.items.map(x => x.alt))}`);
    assert.equal(byAlt.outside.ok, false); assert.equal((byAlt.outside as any).code, "NOT_ALLOWED");
    assert.equal((byAlt.sv as any).code, "UNSUPPORTED"); assert.equal((byAlt.huge as any).code, "TOO_LARGE");
    // .bmp is not on the local raster extension allowlist, so it never becomes a candidate/RPC slot.
    assert.equal((byAlt.bmp as any)?.ok, undefined);
    assert.equal(byAlt.exact.ok, true); assert.equal((byAlt.exact as any).byteLength, 8 * 1024 * 1024);
    assert.equal((byAlt.dir as any).ok, false);
    if (junctionMade) { assert.equal((byAlt.escape as any).ok, false); assert.equal((byAlt.escape as any).code, "NOT_ALLOWED"); }
    // Main-controller ruling: same trusted-root containment semantics as QA; in-root link to in-root regular raster is allowed.
    if (insideLinkMade) {
      assert.equal((await import("node:fs")).lstatSync(join(project, "inside-link.png")).isSymbolicLink(), true);
      assert.equal((byAlt.insideLink as any).ok, true);
    }
    const dirResult = await readSafeRasterImage({ path: join(project, "dir.png"), roots: trustedQaImageRoots(project, s.home) });
    assert.equal(dirResult.ok, false);
    for (const out of results) assert.equal(JSON.stringify(out).includes(s.root) || JSON.stringify(out).includes("outsider"), false);
  } finally { s.cleanup(); }
});
