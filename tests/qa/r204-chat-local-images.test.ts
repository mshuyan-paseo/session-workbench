import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createQaHarness, assistantEntry, payloadOf, rawEntry, type TimelineEntryLike } from "./helpers.ts";
import { QA_IMAGE_MAX_BYTES } from "../../shared/qa-contract.ts";
import * as qaContract from "../../shared/qa-contract.ts";

/**
 * R204 block 1: main-chat local design images.
 *  - shared pure splitter: local raster markdown images only, code blocks / inline code never mistaken;
 *  - server chatTimelineImageReadRpc: client sends {agentId,messageId,occurrence} only; authoritative
 *    timeline text resolved server-side; full server/qa/images.ts containment + magic + size checks reused.
 */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x1a, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(14)]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

async function loadSplitter(): Promise<any> {
  const mod: any = await import("../../shared/markdown-local-images.ts");
  assert.equal(typeof mod.splitMarkdownLocalImageBlocks, "function", "shared markdown splitter must export splitMarkdownLocalImageBlocks");
  assert.equal(typeof mod.hasLocalMarkdownImages, "function", "shared markdown splitter must export hasLocalMarkdownImages");
  return mod;
}

test("R204 共享拆分器：纯文本/远程图/相对路径/非栅格 SVG 不产生本地图片块（零拆分）", async () => {
  const { splitMarkdownLocalImageBlocks, hasLocalMarkdownImages } = await loadSplitter();
  for (const text of [
    "普通回复，没有任何图片",
    "远程设计图 ![preview](https://example.com/a.png)",
    "相对路径 ![local](assets/a.png)",
    "本地矢量 ![vector](C:/repo/design.svg)",
    "代码 `![inline](C:/repo/a.png)` 不应命中",
    "```md\n![fence](C:/repo/a.png)\n```",
    "~~~\n![tilde](C:/repo/a.png)\n~~~",
    "转义图片 \\![escaped](C:/repo/a.png)",
  ]) {
    assert.deepEqual(splitMarkdownLocalImageBlocks(text), [], `不应拆分: ${text}`);
    assert.equal(hasLocalMarkdownImages(text), false, `不应判为含本地图: ${text}`);
  }
});

test("R204 共享拆分器：file URL/Windows 盘符/POSIX/尖括号/嵌套 alt/title 正确切分，occurrence 只计本地栅格图", async () => {
  const { splitMarkdownLocalImageBlocks, hasLocalMarkdownImages } = await loadSplitter();
  const text = [
    "第一段 [链接保持原样](https://example.com/docs) 和远程 ![remote](https://example.com/r.png)",
    "![周报 [v2]](<file:///C:/design/a%20b.png> \"标题\")",
    "中间说明文字",
    "![第二张](D:\\design\\two.jpg)",
    "![第三张](/home/alice/three.webp)",
    "![第四张](C:/design/four.gif 'title')",
    "结尾 ![远程](https://example.com/tail.png)",
  ].join("\n\n");
  const parts = splitMarkdownLocalImageBlocks(text);
  const images = parts.filter((part: any) => part.kind === "image");
  assert.equal(images.length, 4);
  assert.deepEqual(images.map((image: any) => image.occurrence), [0, 1, 2, 3]);
  assert.deepEqual(images.map((image: any) => image.alt), ["周报 [v2]", "第二张", "第三张", "第四张"]);
  assert.match(images[0].destination, /^file:\/\/\/C:\/design\/a%20b\.png$/);
  assert.equal(images[1].destination, "D:\\design\\two.jpg");
  const visibleText = parts.filter((part: any) => part.kind === "text").map((part: any) => part.text).join("");
  assert.ok(visibleText.includes("第一段 [链接保持原样]"));
  assert.ok(visibleText.includes("远程 ![remote](https://example.com/r.png)"), "远程图原样留给 Markdown");
  assert.ok(visibleText.includes("结尾 ![远程](https://example.com/tail.png)"));
  assert.ok(visibleText.includes("中间说明文字"));
  assert.equal(hasLocalMarkdownImages(text), true);
});

test("R204 共享拆分器：围栏与行内代码中的本地图片语法永不误判（含 CRLF、嵌套反引号、闭合后真实图）", async () => {
  const { splitMarkdownLocalImageBlocks } = await loadSplitter();
  const fake = "![伪图](C:/repo/fake.png)";
  const mixed = [
    "前言 `" + fake + "` 行内代码",
    "````md",
    fake,
    "````",
    "~~~md",
    fake,
    "~~~",
    "中间 `" + fake + "` 结束",
    "真实 ![真图](C:/repo/real.png)",
  ].join("\r\n");
  const parts = splitMarkdownLocalImageBlocks(mixed);
  const images = parts.filter((part: any) => part.kind === "image");
  assert.equal(images.length, 1, "只有闭合代码区后的真实本地图被识别");
  assert.equal(images[0].occurrence, 0);
  assert.equal(images[0].alt, "真图");
  const text = parts.filter((part: any) => part.kind === "text").map((part: any) => part.text).join("");
  assert.equal((text.match(/fake\.png/g) ?? []).length, 4, "代码区里的伪图原样保留给 Markdown");
});

test("R204 共享拆分器：引用式图片定义归一化后仍按 occurrence 提取；无本地图不触碰原文", async () => {
  const { splitMarkdownLocalImageBlocks } = await loadSplitter();
  const text = "正文\n\n![架构图][arch]\n\n[arch]: C:/repo/arch.png\n";
  const parts = splitMarkdownLocalImageBlocks(text);
  const images = parts.filter((part: any) => part.kind === "image");
  assert.equal(images.length, 1);
  assert.equal(images[0].destination, "C:/repo/arch.png");
  const remoteOnly = "正文\n\n![远程][r]\n\n[r]: https://example.com/a.png\n";
  assert.deepEqual(splitMarkdownLocalImageBlocks(remoteOnly), []);
});

test("R204 RPC 契约：客户端仅传 agentId/messageId/occurrence（严格拒绝磁盘路径等额外字段）", () => {
  const rpc = (qaContract as any).chatTimelineImageReadRpc;
  assert.ok(rpc, "shared/qa-contract.ts 必须导出 chatTimelineImageReadRpc");
  assert.equal(typeof rpc.name, "string");
  assert.notEqual(rpc.name, (qaContract as any).qaImageReadRpc.name, "新 RPC 不改变旧 QA 图片 RPC");
  const ok = rpc.input.safeParse({ agentId: "a1", messageId: "m-1", occurrence: 0 });
  assert.equal(ok.success, true);
  for (const bad of [
    { agentId: "a1", messageId: "m-1", occurrence: 0, path: "C:/secret/a.png" },
    { agentId: "a1", messageId: "m-1", occurrence: 0, roots: ["C:/"] },
    { agentId: "a1", messageId: "m-1" },
    { agentId: "a1", messageId: "m-1", occurrence: -1 },
    { agentId: "a1", messageId: "m-1", occurrence: 65 },
    { agentId: "a1", messageId: "", occurrence: 0 },
  ]) {
    assert.equal(rpc.input.safeParse(bad).success, false, `必须拒绝 ${JSON.stringify(bad)}`);
  }
});

async function withImageHarness(
  fn: (ctx: { harness: Awaited<ReturnType<typeof createQaHarness>>; base: string; cwd: string; outside: string; home: string }) => Promise<void>,
): Promise<void> {
  const base = mkdtempSync(join(tmpdir(), "sw-r204-chat-img-"));
  const cwd = join(base, "cwd");
  const outside = join(base, "outside");
  const home = join(base, "home");
  mkdirSync(cwd);
  mkdirSync(outside);
  mkdirSync(home);
  const harness = await createQaHarness({ trustedImageHome: home });
  try {
    const agent = harness.paseo.ensure("a1");
    agent.cwd = cwd;
    await fn({ harness, base, cwd, outside, home });
  } finally {
    await harness.dispose();
    rmSync(base, { recursive: true, force: true });
  }
}

function setAssistantMessage(harness: Awaited<ReturnType<typeof createQaHarness>>, messageId: string, text: string, seq = 2): void {
  harness.paseo.setTimeline("a1", [assistantEntry("t1", seq, text, { messageId })]);
}

test("R204 RPC 服务端：按 agentId+messageId 从权威时间线取图，occurrence 选第二张，旧 QA 路径不依赖 choices", async () => {
  await withImageHarness(async ({ harness, cwd }) => {
    const one = join(cwd, "one.png");
    const two = join(cwd, "two.jpg");
    const three = join(cwd, "three.gif");
    const four = join(cwd, "four.webp");
    writeFileSync(one, PNG);
    writeFileSync(two, JPEG);
    writeFileSync(three, GIF);
    writeFileSync(four, WEBP);
    const text = [
      `图一 ![一](${pathToFileURL(one).href})`,
      `图二 ![二](<${two}>)`,
      `远程 ![remote](https://example.com/remote.png)`,
      `图三 ![三](${three.replace(/\\/g, "/")})`,
      `图四 ![四](${four})`,
    ].join("\n\n");
    setAssistantMessage(harness, "msg-r204-a", text);
    const expectations = [
      [0, "image/png", PNG],
      [1, "image/jpeg", JPEG],
      [2, "image/gif", GIF],
      [3, "image/webp", WEBP],
    ] as const;
    for (const [occurrence, mime, bytes] of expectations) {
      const res = await harness.callChatImage({ agentId: "a1", messageId: "msg-r204-a", occurrence });
      assert.equal(res.ok, true, `occurrence ${occurrence}: ${JSON.stringify(res)}`);
      assert.equal(res.mime, mime);
      assert.equal(res.byteLength, bytes.length);
      assert.equal(res.base64, bytes.toString("base64"));
    }
    const outOfRange = await harness.callChatImage({ agentId: "a1", messageId: "msg-r204-a", occurrence: 4 });
    assert.deepEqual(outOfRange, { ok: false, code: "NOT_FOUND" });
    const missingMessage = await harness.callChatImage({ agentId: "a1", messageId: "msg-missing", occurrence: 0 });
    assert.deepEqual(missingMessage, { ok: false, code: "NOT_FOUND" });
    const missingAgent = await harness.callChatImage({ agentId: "ghost", messageId: "msg-r204-a", occurrence: 0 });
    assert.equal(missingAgent.ok, false);
    const badInput = await harness.callChatImage({ agentId: "a1", messageId: "msg-r204-a", occurrence: 0, path: one });
    assert.deepEqual(badInput, { ok: false, code: "NOT_FOUND" });
  });
});

test("R204 RPC 服务端：代码块/行内代码里的本地路径不计入 occurrence，闭合后的真实图仍是第 0 张", async () => {
  await withImageHarness(async ({ harness, cwd }) => {
    const fake = join(cwd, "fake.png");
    const real = join(cwd, "real.png");
    writeFileSync(fake, SVG);
    writeFileSync(real, PNG);
    const codeOnly = `\`\`\`md\n![fake](${fake})\n\`\`\`\n\n行内 \`![fake2](${fake})\` 结束`;
    setAssistantMessage(harness, "msg-code-only", codeOnly);
    assert.deepEqual(await harness.callChatImage({ agentId: "a1", messageId: "msg-code-only", occurrence: 0 }), { ok: false, code: "NOT_FOUND" });

    const withReal = `${codeOnly}\n\n真实 ![real](<${real}>)`;
    setAssistantMessage(harness, "msg-code-real", withReal);
    const res = await harness.callChatImage({ agentId: "a1", messageId: "msg-code-real", occurrence: 0 });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.mime, "image/png");
    assert.equal(res.base64, PNG.toString("base64"));
  });
});

test("R204 RPC 服务端：全量复用 server/qa/images.ts 校验（越界/目录/符号链接/非栅格伪装/超大/缺失均拒绝）", async () => {
  await withImageHarness(async ({ harness, base, cwd, outside }) => {
    const ok = join(cwd, "ok.png");
    const secret = join(outside, "secret.png");
    const svgNamedPng = join(cwd, "evil.png");
    const htmlNamedJpg = join(cwd, "page.jpg");
    const big = join(cwd, "big.png");
    const dirNamedPng = join(cwd, "folder.png");
    writeFileSync(ok, PNG);
    writeFileSync(secret, PNG);
    writeFileSync(svgNamedPng, SVG);
    writeFileSync(htmlNamedJpg, Buffer.from("<!doctype html><script>alert(1)</script>"));
    writeFileSync(big, Buffer.concat([PNG, Buffer.alloc(QA_IMAGE_MAX_BYTES + 1 - PNG.length)]));
    mkdirSync(dirNamedPng);
    let linked = false;
    try {
      symlinkSync(outside, join(cwd, "escape-link"), "junction");
      linked = true;
    } catch { /* Windows may deny junction creation without privilege; other guards still asserted */ }
    const cases: Array<{ label: string; dest: string; occurrence?: number; code: string }> = [
      { label: "cwd 外文件", dest: secret, code: "NOT_ALLOWED" },
      { label: "UTF-8 字节伪装成图片", dest: svgNamedPng, code: "UNSUPPORTED" },
      { label: "HTML 伪装 jpg", dest: htmlNamedJpg, code: "UNSUPPORTED" },
      { label: "超过 4 MiB", dest: big, code: "TOO_LARGE" },
      { label: "目录", dest: dirNamedPng, code: "NOT_ALLOWED" },
      { label: "cwd 内缺失", dest: join(cwd, "missing.png"), code: "NOT_FOUND" },
      ...(linked ? [{ label: "junction 逃逸", dest: join(cwd, "escape-link", "secret.png"), code: "NOT_ALLOWED" }] : []),
    ];
    let seq = 10;
    for (const entry of cases) {
      const messageId = `msg-guard-${seq}`;
      setAssistantMessage(harness, messageId, `图 ![alt](${entry.dest})`, seq++);
      const res = await harness.callChatImage({ agentId: "a1", messageId, occurrence: entry.occurrence ?? 0 });
      assert.deepEqual(res, { ok: false, code: entry.code }, entry.label);
    }
    // 同一条消息里远程/UNC/越界语法不会生成可读本地图；受信任 cwd 内合法图仍可读。
    setAssistantMessage(harness, "msg-remote", "![bad](https://example.com/a.png)\n![unc](//attacker/share/a.png)", 50);
    assert.deepEqual(await harness.callChatImage({ agentId: "a1", messageId: "msg-remote", occurrence: 0 }), { ok: false, code: "NOT_FOUND" });
    setAssistantMessage(harness, "msg-ok", `![ok](${ok})`, 51);
    const good = await harness.callChatImage({ agentId: "a1", messageId: "msg-ok", occurrence: 0 });
    assert.equal(good.ok, true);
    assert.ok(!JSON.stringify(good).includes(base.split(/[\\/]/).pop()!), "返回值绝不泄漏磁盘路径");
  });
});

test("R204 RPC 服务端：权威时间线分页向更早回合定位 assistant_message，畸形/错误页 fail-closed", async () => {
  await withImageHarness(async ({ harness, cwd }) => {
    const old = join(cwd, "older.png");
    writeFileSync(old, PNG);
    const newer: TimelineEntryLike[] = [assistantEntry("t-new", 201, "新回合没有图", { messageId: "a-new" })];
    const older: TimelineEntryLike[] = [
      assistantEntry("t-old", 10, `旧回合设计图 ![old](${old})`, { messageId: "a-old" }),
    ];
    harness.paseo.enqueueTimeline("a1", payloadOf(newer, { hasOlder: true, startCursor: { epoch: "e1", seq: 201 } }));
    harness.paseo.enqueueTimeline("a1", payloadOf(older, { hasOlder: false, startCursor: { epoch: "e1", seq: 10 } }));
    const res = await harness.callChatImage({ agentId: "a1", messageId: "a-old", occurrence: 0 });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.mime, "image/png");
    assert.deepEqual(harness.paseo.calls.timelineRefetch.map(call => call.options), [
      { direction: "tail", limit: 200 },
      { direction: "before", cursor: { epoch: "e1", seq: 201 }, limit: 200 },
    ]);
    // malformed / error pages fail closed without leaking exception text.
    harness.paseo.enqueueTimeline("a1", { payload: { error: "boom" } });
    assert.deepEqual(await harness.callChatImage({ agentId: "a1", messageId: "a-old", occurrence: 0 }), { ok: false, code: "NOT_FOUND" });
    harness.paseo.enqueueTimeline("a1", { payload: { entries: "not-array" } });
    assert.deepEqual(await harness.callChatImage({ agentId: "a1", messageId: "a-old", occurrence: 0 }), { ok: false, code: "NOT_FOUND" });
    // user_message with same id is not an assistant message.
    harness.paseo.setTimeline("a1", [rawEntry("t1", 2, { type: "user_message", messageId: "same", text: `![x](${old})` })]);
    assert.deepEqual(await harness.callChatImage({ agentId: "a1", messageId: "same", occurrence: 0 }), { ok: false, code: "NOT_FOUND" });
  });
});
