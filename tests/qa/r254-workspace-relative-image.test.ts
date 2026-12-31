import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as LocalReference from "../../shared/local-image-reference.ts";
import { extractChatStripImageCandidates } from "../../shared/chat-image-strip.ts";
import { renderArchivedRound } from "../../server/qa/render.ts";
import { createChatMessageImageHandler } from "../../server/chat/image-strip.ts";
import { createChatSessionGalleryHandlers } from "../../server/chat/session-gallery.ts";
import { chatMessageTextHash } from "../../shared/chat-image-contract.ts";
import { createQaHarness, userEntry, assistantEntry, markToolEntry } from "./helpers.ts";

/**
 * R254 / REQ-122 先红后绿回归：
 *  - 默认 decodeLocalImageDestination 仍 100% 拒绝相对路径（旧安全单测零破坏）；
 *  - 新增 decodeWorkspaceLocalImageDestination 只放行安全的工作区相对路径，拒绝 ../、协议、盘符、UNC、ADS、保留设备名、尾随空格/点、空段、控制符与非法编码；
 *  - QA renderArchivedRound + imageRead 真实读写工作区内相对路径 PNG（1/8~7/8 相对 + 8/8 file:/// 混合消息 8/8 全部成 image 块并可读原字节）；
 *  - 相对路径读取严格要求有效绝对 cwd，roots 只含 [cwd]，cwd 缺失/非绝对/符号链接逃逸一律 fail-closed NOT_ALLOWED；
 *  - 主聊附图条 extractChatStripImageCandidates + chat image read + 整场相册统一支持工作区相对路径，同时 trustedAttachment 用户上传图继续 100% 拒绝相对路径。
 */

const REF = LocalReference as any;
const decodeWorkspace = REF.decodeWorkspaceLocalImageDestination;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
const pngBytes = (tag: string) => Buffer.concat([PNG, Buffer.from(`R254:${tag}`, "utf8")]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x1a, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(14)]);
const webpBytes = (tag: string) => Buffer.concat([WEBP, Buffer.from(`R254:${tag}`, "utf8")]);

function fileUrl(path: string): string {
  return "file:///" + path.replace(/\\/g, "/");
}

function makeTempRoot(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const cwd = join(root, "project");
  const home = join(root, "home");
  const outside = join(root, "outside");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(outside, { recursive: true });
  return { root, cwd, home, outside, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function makeJunction(target: string, linkPath: string): void {
  let made = false;
  try { symlinkSync(target, linkPath, "junction"); made = true; } catch { made = false; }
  assert.equal(made, true, `必须成功创建 junction 逃逸夹具 ${linkPath}`);
}

test("R254-01 解码器：默认 absolute-only 行为不变；工作区相对路径合法正例/归一化/单次解码 + 全量拒绝反例", () => {
  assert.equal(typeof decodeWorkspace, "function", "shared/local-image-reference.ts 必须导出 decodeWorkspaceLocalImageDestination");
  assert.equal(typeof LocalReference.decodeLocalImageDestination, "function");

  // 旧解码器默认行为 100% 不变：拒绝全部相对路径。
  for (const rel of [
    "auto-route-design-v5/v5_06_split_video_direct.png",
    "./sub/a.webp",
    "sub/中文 文件.png",
    "sub/%E4%B8%AD%E6%96%87%20a.png",
  ]) {
    assert.deepEqual(LocalReference.decodeLocalImageDestination(rel), { ok: false }, `旧解码器必须继续拒绝相对路径 ${rel}`);
  }
  // 绝对路径仍由旧解码器命中，relative:false。
  const absFile = decodeWorkspace("file:///C:/Users/alice/a%20b.png");
  assert.deepEqual(absFile, { ok: true, path: "C:/Users/alice/a b.png", relative: false });
  const absWin = decodeWorkspace("D:\\work\\shots\\x.webp");
  assert.deepEqual(absWin, { ok: true, path: "D:/work/shots/x.webp", relative: false });
  assert.deepEqual(decodeWorkspace("E:/ai-workspace/杂项/auto-route-design-v5/v5_08.png"), { ok: true, path: "E:/ai-workspace/杂项/auto-route-design-v5/v5_08.png", relative: false });

  // 合法相对路径：保留原文件名语义，不做二次解码。
  const positives: Array<[unknown, string]> = [
    ["auto-route-design-v5/v5_06_split_video_direct.png", "auto-route-design-v5/v5_06_split_video_direct.png"],
    ["./sub/a.webp", "sub/a.webp"],
    ["././sub/a.webp", "sub/a.webp"],
    [".\\sub\\a.webp", "sub/a.webp"],
    ["sub\\deep\\b.JPG", "sub/deep/b.JPG"],
    ["sub/中文 文件.png", "sub/中文 文件.png"],
    ["sub/%E4%B8%AD%E6%96%87%20a.png", "sub/中文 a.png"],
    ["sub/a%2520b.png", "sub/a%20b.png"],
    ["100%25done.png", "100%done.png"],
    ["sub/.hidden/a.png", "sub/.hidden/a.png"],
    ["sub/a.b.c.PNG", "sub/a.b.c.PNG"],
    ["  ./sub/a.png  ", "sub/a.png"],
  ];
  for (const [input, expected] of positives) {
    assert.deepEqual(decodeWorkspace(input), { ok: true, path: expected, relative: true }, `应接受相对路径 ${JSON.stringify(input)}`);
  }

  // 拒绝：非字符串/空白/控制符/穿越/协议/盘符/UNC/ADS/设备名/空段/尾随空格点/非法编码/仅点段。
  const negatives: unknown[] = [
    null, undefined, 42, {}, [], true,
    "", "   ", "\t", "\n",
    "a\u0000.png", "a\u0001.png", "a\u007f.png", "sub/a\nb.png",
    "../escape.png", "a/../b.png", "a/..", "./../escape.png", "%2e%2e/escape.png", "%2E%2E/escape.png", "a/%2e%2e/b.png", "a/%2e/b.png", "a/./b.png", "a/b/.", ".", "..", "./", "././",
    "http://x/a.png", "https://x/a.png", "file://host/a.png", "file:///C:/a.png".replace("file:///C:", "file://host/C:"), "data:image/png;base64,AAAA", "javascript:alert(1)", "mailto:a@b.cn", "ftp://x/a.png", "blob:https://x/y", "ssh://x/a.png", "smb://x/a.png",
    "C:rel.png", "c:rel.png", "C:rel\a.png", "C:\\abs\\a.png:ads", "a:b.png", "sub/a:b.png", "a.png::$DATA", "a.png%3Astream", "sub/a%3Ab.png",
    "//host/share/a.png", "\\\\host\\share\\a.png", "/etc/../passwd", "/etc//../x.png", "\\..\\escape.png", "%2F%2Fhost/share/a.png", "%5C%5Chost/a.png", "%2f..%2fetc/a.png",
    "a//b.png", "a/b//", "a/b/", "a/ /b.png",
    "CON.png", "con", "sub/PRN", "Aux.txt", "NUL", "COM1.png", "com9", "sub/LPT1.jpg", "sub/CON.tar.gz", "dir/NUL.png",
    "a.png%20", "sub/a.png.", "sub/a.png%2E", "dir /a.png", "sub/trailing.png%20", "sub/trailing.png.",
    "%ZZ/a.png", "a%2.png", "a%", "sub/%E4%B8%.png", "a%00.png", "a%0a.png", "a%1f.png", "a%7f.png", "a%2F..%2Fb.png",
  ];
  for (const input of negatives) {
    assert.deepEqual(decodeWorkspace(input), { ok: false }, `必须拒绝 ${JSON.stringify(input)}`);
  }
});

test("R254-02 dedupe key：相对路径去前导 ./ 并折叠重复 /，且相对与绝对永不混淆", () => {
  const key = REF.localImageDedupeKey as (p: string) => string;
  assert.equal(typeof key, "function");
  assert.equal(key("./sub//a.png"), key("sub/a.png"), "相对路径 ./ 前缀与重复斜杠应归一到同 key");
  assert.equal(key(".\\sub\\a.png"), key("sub/a.png"));
  assert.notEqual(key("sub/a.png"), key("C:/sub/a.png"), "相对与 Windows 绝对路径必须区分");
  assert.notEqual(key("sub/a.png"), key("/sub/a.png"), "相对与 POSIX 绝对路径必须区分");
  assert.notEqual(key("sub/a.png"), key("sub/A.png"), "相对路径大小写敏感（POSIX 语义），不得误折叠");
  assert.equal(key("C:/稿//Same.png"), key("c:\\稿\\same.png"), "既有 Windows 绝对路径大小写不敏感 + 折叠不变");
  assert.equal(key("/repo//A.png"), "/repo/A.png", "既有 POSIX 绝对路径折叠且大小写敏感不变");
});

const V5_FILES = [
  "v5_01_overview.png",
  "v5_02_navigation.png",
  "v5_03_chat_list.png",
  "v5_04_message_detail.png",
  "v5_05_split_layout.png",
  "v5_06_split_video_direct.png",
  "v5_07_source_panel.png",
  "v5_08_player_autoswitch.png",
];

function mixedV5AssistantText(absoluteEighth: string): string {
  const lines: string[] = [];
  for (let i = 0; i < 7; i += 1) {
    lines.push(`![v5 设计稿 ${i + 1}/8：第${i + 1}屏](auto-route-design-v5/${V5_FILES[i]!})`);
  }
  lines.push(`![v5 设计稿 8/8：播放器自动切换](${absoluteEighth})`);
  return lines.join("\n\n");
}

test("R254-03 QA 渲染：ca26e54e 混合消息 1/8~7/8 工作区相对路径 + 8/8 绝对 file:/// 全部成为 image 块（含普通 markdown 相对链接）", () => {
  const absoluteEighth = "file:///E:/ai-workspace/杂项/auto-route-design-v5/v5_08_player_autoswitch.png";
  const text = mixedV5AssistantText(absoluteEighth);
  const round: any = {
    turnId: "t-r254-render", producedAt: 100, roundSeq: 1, hasRealUser: true,
    user: [{ text: "继续把 v5 设计稿 8 张都发出来看看" }],
    assistant: [{ text }],
  };
  const result = renderArchivedRound("a-r254", "qa-r254", round, undefined);
  const imageBlocks = result.rendered.blocks.filter((b: any) => b.kind === "image");
  assert.equal(imageBlocks.length, 8, `8/8 全部应为 image 块；实际 ${imageBlocks.length}，blocks=${JSON.stringify(result.rendered.blocks)}`);
  assert.equal(result.sources.length, 8);
  const alts = imageBlocks.map((b: any) => b.alt);
  for (let i = 1; i <= 8; i += 1) assert.ok(alts.some((alt: string) => alt.includes(`v5 设计稿 ${i}/8`)), `缺少第 ${i}/8 张 image 块 alt`);
  const dests = result.sources.map((s: any) => s.source.kind === "path" ? s.source.dest : null);
  for (let i = 0; i < 7; i += 1) assert.equal(dests[i], `auto-route-design-v5/${V5_FILES[i]!}`);
  // R257: unified mdast recognizer returns decoded-once canonical paths (no raw file:/// URL stored in sources).
  assert.equal(dests[7], "E:/ai-workspace/杂项/auto-route-design-v5/v5_08_player_autoswitch.png");
  assert.equal(result.sources[7]!.source.kind === "path" ? result.sources[7]!.source.relative : null, false);
  assert.deepEqual(imageBlocks.map((b: any) => b.display), Array.from({ length: 8 }, () => "inline"));
  const allText = result.rendered.blocks.filter((b: any) => b.kind === "text").map((b: any) => b.text).join("\n");
  for (let i = 1; i <= 7; i += 1) assert.equal(allText.includes(`[图片：v5 设计稿 ${i}/8`), false, `第 ${i}/8 张不得降级为纯文本占位`);

  // 普通 Markdown 链接指向本地栅格（非 ![] 图片语法）也使用同一解码器。
  const linked: any = {
    turnId: "t-r254-link", producedAt: 101, roundSeq: 2, user: [], assistant: [{ text: "参考：[导航图](<docs/%E5%AF%BC%E8%88%AA%20v5.png>)" }],
  };
  const linkedResult = renderArchivedRound("a-r254", "qa-r254", linked, undefined);
  const linkedImages = linkedResult.rendered.blocks.filter((b: any) => b.kind === "image");
  assert.equal(linkedImages.length, 1);
  // R257: pure local raster links are cleaned to readable text in place and collected as round-bottom strip blocks;
  // destination is decoded exactly once by the shared recognizer and carries the relative marker.
  assert.equal((linkedImages[0] as any).display, "strip");
  assert.equal((linkedImages[0] as any).alt, "导航图");
  assert.equal(linkedResult.sources[0]!.source.kind === "path" ? (linkedResult.sources[0]!.source as any).dest : null, "docs/导航 v5.png");
  assert.equal(linkedResult.sources[0]!.source.kind === "path" ? (linkedResult.sources[0]!.source as any).relative : null, true);
  const linkedText = linkedResult.rendered.blocks.filter((b: any) => b.kind === "text").map((b: any) => b.text).join("\n");
  assert.equal(linkedText, "参考：导航图", "正文保留可读链接文字，不泄漏原始链接/路径");
  assert.equal(JSON.stringify(linkedResult.rendered).includes("docs/"), false);
});

test("R254-04 QA 端到端 imageRead：工作区相对路径 PNG 1/8~7/8 + 绝对 8/8 全部读出真实字节；cwd 缺失/非绝对/符号链接逃逸一律 NOT_ALLOWED，越界相对路径不成为 image 块", async () => {
  const s = makeTempRoot("sw-r254-qa-");
  const h = await createQaHarness({ trustedImageHome: s.home });
  const prevCwd = process.cwd();
  try {
    const designDir = join(s.cwd, "auto-route-design-v5");
    mkdirSync(designDir, { recursive: true });
    const expected = new Map<string, Buffer>();
    for (const name of V5_FILES) {
      const bytes = pngBytes(name);
      writeFileSync(join(designDir, name), bytes);
      expected.set(name, bytes);
    }
    const absoluteEighth = fileUrl(join(designDir, V5_FILES[7]!));
    // 逃逸夹具：cwd 内 junction 指向 cwd 外真实 PNG；相对路径若不做 cwd 单根 realpath containment 就会泄漏。
    writeFileSync(join(s.outside, "secret.png"), pngBytes("outside-secret"));
    makeJunction(s.outside, join(s.cwd, "escape-link"));
    // 诱饵：即使当前用户受信任产物目录存在同名图，也不得成为相对路径的读取根。
    mkdirSync(join(s.home, ".paseo"), { recursive: true });
    writeFileSync(join(s.home, ".paseo", "home-secret.png"), pngBytes("home-secret"));

    const assistantText = [
      mixedV5AssistantText(absoluteEighth),
      "![逃逸](escape-link/secret.png)",
      "![越界](../outside/secret.png)",
      "![协议](https://evil.example/r254.png)",
      "![诱饵](home-secret.png)",
    ].join("\n\n");

    let now = 2_820_000_000_000;
    h.paseo.ensure("a1").cwd = s.cwd;
    h.paseo.ensure("a1").waitingOn = 1;
    const turnId = "t-r254-images";
    const markInput = { title: "R254 工作区相对路径图片" };
    h.startTurn("a1", turnId);
    const marked = await h.requestMark("a1", markInput);
    assert.equal(marked.ok, true, `mark_qa_topic 暂存失败: ${JSON.stringify(marked)}`);
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry(turnId, 1, "把 v5 设计稿 8 张都发出来看看"),
      markToolEntry(turnId, 2, markInput, { callId: "call-mark-r254" }),
      assistantEntry(turnId, 3, assistantText),
    ]);
    now += 1000;
    await h.turnAfter("a1", turnId);

    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    const round = got.rounds.find((r: any) => r.turnId === turnId);
    assert.ok(round, "归档轮次必须出现在 get_topic");
    const imageIndexes = round.blocks.map((b: any, i: number) => b.kind === "image" ? i : -1).filter((i: number) => i >= 0);
    const imageBlocks = round.blocks.filter((b: any) => b.kind === "image");
    assert.equal(imageBlocks.length, 10, `8 张合法相对/绝对图 + 1 张可解码但越界逃逸的相对图 + 1 张 cwd 内缺失/诱饵相对图 = 10 个 image 块；实际 ${imageBlocks.length}`);
    const allText = round.blocks.filter((b: any) => b.kind === "text").map((b: any) => b.text).join("\n");
    for (const forbidden of ["[图片：v5 设计稿", "escape-link/secret.png", "home-secret.png", "../outside/secret.png", "evil.example"]) {
      assert.equal(allText.includes(forbidden), false, `文本占位不得包含已拒绝/已接受图片原始路径或前 7 张的降级占位: ${forbidden}`);
    }
    assert.ok(allText.includes("逃逸") || allText.includes("越界") || allText.includes("诱饵") || allText.includes("[图片："), "被拒绝/缺失图片保留安全占位");

    // 1/8~7/8 相对路径：真实 imageRead 返回原字节；8/8 绝对 file:/// 同样可读。
    for (let i = 0; i < 8; i += 1) {
      const name = V5_FILES[i]!;
      const image: any = await h.callImage({ agentId: "a1", topicId: "qa-1", turnId, block: imageIndexes[i]!, occurrence: 0, variant: "full" });
      assert.equal(image.ok, true, `${i + 1}/8 ${name} 必须可读，实际 ${JSON.stringify(image)}`);
      assert.equal(image.mime, "image/png");
      assert.deepEqual(Buffer.from(image.base64, "base64"), expected.get(name), `${i + 1}/8 必须返回原 PNG 字节`);
      assert.equal(JSON.stringify(image).includes(s.root), false, "响应不得泄漏本机路径");
    }

    // 9th：相对路径 escape-link/secret.png 可被解码为 image 块，但 realpath 逃出 cwd → NOT_ALLOWED。
    const escaped: any = await h.callImage({ agentId: "a1", topicId: "qa-1", turnId, block: imageIndexes[8]!, occurrence: 0, variant: "full" });
    assert.deepEqual(escaped, { ok: false, code: "NOT_ALLOWED" }, "相对路径经 junction 逃出 cwd 必须 fail-closed NOT_ALLOWED");
    // 10th：home-secret.png 在受信任 home/.paseo 中存在但不在 cwd → 只允许 cwd 单根，返回 NOT_FOUND（绝不回退 home 根）。
    const decoy: any = await h.callImage({ agentId: "a1", topicId: "qa-1", turnId, block: imageIndexes[9]!, occurrence: 0, variant: "full" });
    assert.equal(decoy.ok, false, "相对路径不得回退 home/.paseo 受信任产物根");
    assert.equal(["NOT_FOUND", "NOT_ALLOWED"].includes(decoy.code), true, `诱饵图封闭错误码，实际 ${JSON.stringify(decoy)}`);
    assert.equal(JSON.stringify(decoy).includes(s.home), false);

    // cwd 缺失/空/非绝对：相对路径一律 fail-closed NOT_ALLOWED（即便文件原本真实可读）。
    for (const badCwd of ["", "relative/project", "./project"]) {
      h.paseo.ensure("a1").cwd = badCwd;
      for (const index of [0, 1, 6]) {
        const denied: any = await h.callImage({ agentId: "a1", topicId: "qa-1", turnId, block: imageIndexes[index]!, occurrence: 0, variant: "full" });
        assert.deepEqual(denied, { ok: false, code: "NOT_ALLOWED" }, `cwd=${JSON.stringify(badCwd)} 相对路径 block=${imageIndexes[index]} 必须 NOT_ALLOWED`);
      }
    }
    h.paseo.ensure("a1").cwd = s.cwd;
    const restored: any = await h.callImage({ agentId: "a1", topicId: "qa-1", turnId, block: imageIndexes[0]!, occurrence: 0, variant: "full" });
    assert.equal(restored.ok, true, "恢复有效绝对 cwd 后相对路径立即可读");
  } finally {
    h.paseo.ensure("a1").cwd = prevCwd;
    await h.dispose();
    s.cleanup();
  }
});

function fakeChatPaseo(agentId: string, getCwd: () => string, entries: any[]) {
  const timeline = {
    async *pages(_opts: any = {}) {
      yield { payload: { entries, hasOlder: false } };
    },
  };
  return {
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          if (id !== agentId) throw new Error("wrong agent");
          return { agent: { id: agentId, cwd: getCwd() } };
        },
        timeline,
      }),
    },
  };
}

function chatEntriesFromMarkdown(messageId: string, text: string, extra: any[] = []): any[] {
  return [{ item: { type: "assistant_message", messageId, text } }, ...extra];
}

test("R254-05 主聊附图条 extractChatStripImageCandidates：相对路径归一化/去重/relative 标记 + 协议/穿越/盘符/设备名/远程仍拒绝", () => {
  const markdown = [
    "[设计稿6](auto-route-design-v5/v5_06_split_video_direct.png)",
    "[重复 ./](./auto-route-design-v5/v5_06_split_video_direct.png)",
    "[编码图](<sub/%E4%B8%AD%E6%96%87%20a.webp>)",
    "[反斜杠](sub\\win.png)",
    "[绝对](file:///C:/Users/alice/a%20b.png)",
    "[越界](../escape.png)",
    "[远程](https://evil.example/r.png)",
    "[协议相对](//evil.example/r.png)",
    "[盘符](C:rel.png)",
    "[设备](sub/CON.png)",
    "[ADS](sub/a.png:stream)",
    "[控制](sub/a%01.png)",
    "[空段](sub//a.png)",
    "[尾点](sub/a.png.)",
    "[SVG](sub/vector.svg)",
  ].join("\n\n");
  const extraction = extractChatStripImageCandidates(markdown);
  assert.deepEqual(extraction.items.map(x => x.destination), [
    "auto-route-design-v5/v5_06_split_video_direct.png",
    "sub/中文 a.webp",
    "sub/win.png",
    "C:/Users/alice/a b.png",
  ], "只保留 4 个安全本地栅格候选（相对合法 + 绝对），去重后按首现排序");
  assert.deepEqual(extraction.items.map(x => (x as any).relative), [true, true, true, false], "候选必须带 relative 标记区分相对/绝对");
  assert.deepEqual(extraction.items.map(x => x.index), [0, 1, 2, 3]);
  assert.deepEqual(extraction.items.map(x => x.alt), ["设计稿6", "编码图", "反斜杠", "绝对"]);
  assert.equal(extraction.total, 4);
});

test("R254-06 主聊附图条服务端：相对路径 PNG/WebP 返回原字节；cwd 缺失/非绝对/符号链接逃逸 NOT_ALLOWED，绝对图既有 trusted roots 行为不变", async () => {
  const s = makeTempRoot("sw-r254-strip-");
  try {
    mkdirSync(join(s.cwd, "auto-route-design-v5"), { recursive: true });
    mkdirSync(join(s.cwd, "sub"), { recursive: true });
    mkdirSync(join(s.home, ".dsh"), { recursive: true });
    const png6 = pngBytes("v5_06");
    const webp7 = webpBytes("中文图");
    const absBytes = pngBytes("absolute");
    writeFileSync(join(s.cwd, "auto-route-design-v5", "v5_06_split_video_direct.png"), png6);
    writeFileSync(join(s.cwd, "sub", "中文 a.webp"), webp7);
    writeFileSync(join(s.cwd, "abs.png"), absBytes);
    writeFileSync(join(s.outside, "secret.png"), pngBytes("outside-secret"));
    writeFileSync(join(s.home, ".dsh", "home-secret.png"), pngBytes("home-secret"));
    makeJunction(s.outside, join(s.cwd, "escape-link"));

    const text = [
      "[v5 设计稿 6/8](auto-route-design-v5/v5_06_split_video_direct.png)",
      "[v5 设计稿 7/8](<sub/%E4%B8%AD%E6%96%87%20a.webp>)",
      "[绝对图](<" + fileUrl(join(s.cwd, "abs.png")) + ">)",
      "[逃逸](escape-link/secret.png)",
      "[诱饵](home-secret.png)",
      "[越界](../outside/secret.png)",
    ].join("\n\n");
    const entries = chatEntriesFromMarkdown("m-r254", text);
    let cwd: string = s.cwd;
    const api = fakeChatPaseo("a1", () => cwd, entries);
    const read = createChatMessageImageHandler({ getPaseo: () => api, trustedImageHome: s.home });

    const r0: any = await read({ agentId: "a1", messageId: "m-r254", index: 0 });
    assert.equal(r0.ok, true, `相对 PNG 必须可读: ${JSON.stringify(r0)}`);
    assert.equal(r0.mime, "image/png");
    assert.deepEqual(Buffer.from(r0.base64, "base64"), png6);
    const r1: any = await read({ agentId: "a1", messageId: "m-r254", index: 1 });
    assert.equal(r1.ok, true, `百分号编码中文空格相对 WebP 必须可读: ${JSON.stringify(r1)}`);
    assert.equal(r1.mime, "image/webp");
    assert.deepEqual(Buffer.from(r1.base64, "base64"), webp7);
    const r2: any = await read({ agentId: "a1", messageId: "m-r254", index: 2 });
    assert.equal(r2.ok, true, `绝对 file:/// 图既有 trusted roots 行为必须保持: ${JSON.stringify(r2)}`);
    assert.deepEqual(Buffer.from(r2.base64, "base64"), absBytes);
    for (const r of [r0, r1, r2]) assert.equal(JSON.stringify(r).includes(s.root), false, "成功响应不得泄漏路径");

    const r3: any = await read({ agentId: "a1", messageId: "m-r254", index: 3 });
    assert.deepEqual(r3, { ok: false, code: "NOT_ALLOWED" }, "相对路径 junction 逃出 cwd 必须 NOT_ALLOWED");
    const r4: any = await read({ agentId: "a1", messageId: "m-r254", index: 4 });
    assert.equal(r4.ok, false, "相对路径不得回退 home/.dsh 受信任产物根");
    assert.equal(["NOT_FOUND", "NOT_ALLOWED"].includes(r4.code), true, `诱饵图封闭错误码: ${JSON.stringify(r4)}`);
    assert.equal(JSON.stringify(r4).includes(s.home), false);
    // ../outside 解码阶段即被拒绝，根本不是候选 index 5。
    assert.deepEqual(await read({ agentId: "a1", messageId: "m-r254", index: 5 }), { ok: false, code: "NOT_FOUND" });

    for (const badCwd of ["", "relative/cwd"]) {
      cwd = badCwd;
      for (const index of [0, 1]) {
        const denied: any = await read({ agentId: "a1", messageId: "m-r254", index });
        assert.deepEqual(denied, { ok: false, code: "NOT_ALLOWED" }, `cwd=${JSON.stringify(badCwd)} index=${index} 相对路径必须 NOT_ALLOWED`);
      }
    }
    cwd = s.cwd;
    const restored: any = await read({ agentId: "a1", messageId: "m-r254", index: 0 });
    assert.equal(restored.ok, true, "恢复有效绝对 cwd 后相对图立即可读");
  } finally {
    s.cleanup();
  }
});

test("R254-07 整场相册：相对路径 assistant 图入索引并可读、绝对图保持；用户 trustedAttachment 相对路径继续拒绝；cwd 缺失/非绝对/逃逸 NOT_ALLOWED；清单零路径零正文", async () => {
  const s = makeTempRoot("sw-r254-gallery-");
  try {
    mkdirSync(join(s.cwd, "auto-route-design-v5"), { recursive: true });
    mkdirSync(join(s.cwd, "sub"), { recursive: true });
    const png6 = pngBytes("gallery-6");
    const webp7 = webpBytes("gallery-7");
    const absBytes = pngBytes("gallery-abs");
    writeFileSync(join(s.cwd, "auto-route-design-v5", "v5_06_split_video_direct.png"), png6);
    writeFileSync(join(s.cwd, "sub", "中文 a.webp"), webp7);
    writeFileSync(join(s.cwd, "abs.png"), absBytes);
    writeFileSync(join(s.outside, "secret.png"), pngBytes("outside-secret"));
    mkdirSync(join(s.home, ".dsh"), { recursive: true });
    writeFileSync(join(s.home, ".dsh", "home-secret.png"), pngBytes("home-secret"));
    makeJunction(s.outside, join(s.cwd, "escape-link"));

    const entries: any[] = [
      { seqStart: 1, seqEnd: 1, item: { type: "assistant_message", messageId: "m-r254-1", text: [
        "第一轮相对图：",
        "![v5 设计稿 6/8](auto-route-design-v5/v5_06_split_video_direct.png)",
        "![v5 设计稿 7/8](<sub/%E4%B8%AD%E6%96%87%20a.webp>)",
        "![重复](./auto-route-design-v5/v5_06_split_video_direct.png)",
      ].join("\n\n") } },
      { seqStart: 2, seqEnd: 2, item: { type: "user_message", messageId: "u-r254", text: "用户私密正文 R254_GALLERY_SECRET_BODY", images: [
        { id: "ui-abs", fileName: "我的绝对图.png", mimeType: "image/png", size: absBytes.length, path: join(s.cwd, "abs.png") },
        { id: "ui-rel", fileName: "我的相对图.png", mimeType: "image/png", size: 10, path: "auto-route-design-v5/v5_06_split_video_direct.png" },
      ] } },
      { seqStart: 3, seqEnd: 3, item: { type: "assistant_message", messageId: "m-r254-2", text: [
        "第二轮：",
        "![绝对图](<" + fileUrl(join(s.cwd, "abs.png")) + ">)",
        "![逃逸](escape-link/secret.png)",
        "![越界](../outside/secret.png)",
        "![诱饵](home-secret.png)",
      ].join("\n\n") } },
    ];
    let cwd: string = s.cwd;
    const api = fakeChatPaseo("a1", () => cwd, entries);
    const handlers = createChatSessionGalleryHandlers({ getPaseo: () => api, trustedImageHome: s.home });

    const listed: any = await handlers.list({ agentId: "a1" });
    assert.equal(listed.ok, true, JSON.stringify(listed));
    const firstHash = chatMessageTextHash(entries[0].item.text);
    const secondHash = chatMessageTextHash(entries[2].item.text);
    assert.deepEqual(listed.items, [
      { kind: "assistant", messageId: "m-r254-1", index: 0, alt: "v5 设计稿 6/8", fileName: "v5_06_split_video_direct.png", textHash: firstHash },
      { kind: "assistant", messageId: "m-r254-1", index: 1, alt: "v5 设计稿 7/8", fileName: "中文 a.webp", textHash: firstHash },
      { kind: "user", messageId: "u-r254", imageId: "ui-abs", index: 0, alt: "我的绝对图.png", fileName: "我的绝对图.png" },
      { kind: "user", messageId: "u-r254", imageId: "ui-rel", index: 1, alt: "我的相对图.png", fileName: "我的相对图.png" },
      { kind: "assistant", messageId: "m-r254-2", index: 0, alt: "绝对图", fileName: "abs.png", textHash: secondHash },
      { kind: "assistant", messageId: "m-r254-2", index: 1, alt: "逃逸", fileName: "secret.png", textHash: secondHash },
      { kind: "assistant", messageId: "m-r254-2", index: 2, alt: "诱饵", fileName: "home-secret.png", textHash: secondHash },
    ], "相对 assistant 图入索引（重复 ./ 去重，百分比编码中文空格仅留安全 basename），越界 ../ 不入索引，用户附件保留既有槽位由读取端拒绝相对路径");
    const listJson = JSON.stringify(listed);
    for (const secret of [s.root, s.cwd, "auto-route-design-v5", "escape-link", "R254_GALLERY_SECRET_BODY", "用户私密正文"]) {
      assert.equal(listJson.includes(secret), false, `清单不得泄漏路径/用户正文: ${secret}`);
    }

    const readAssistant = (locator: string, index: number) => handlers.read({ agentId: "a1", kind: "assistant", locator, index } as any);
    const readUser = (locator: string, index: number) => handlers.read({ agentId: "a1", kind: "user", locator, index } as any);

    const g0: any = await readAssistant("m-r254-1", 0);
    assert.equal(g0.ok, true, `相册相对 PNG 应可读: ${JSON.stringify(g0)}`);
    assert.equal(g0.mime, "image/png");
    assert.deepEqual(Buffer.from(g0.base64, "base64"), png6);
    const g1: any = await readAssistant("m-r254-1", 1);
    assert.equal(g1.ok, true, `相册相对编码 WebP 应可读: ${JSON.stringify(g1)}`);
    assert.equal(g1.mime, "image/webp");
    assert.deepEqual(Buffer.from(g1.base64, "base64"), webp7);
    const ga: any = await readAssistant("m-r254-2", 0);
    assert.equal(ga.ok, true, `相册绝对图既有行为保持: ${JSON.stringify(ga)}`);
    assert.deepEqual(Buffer.from(ga.base64, "base64"), absBytes);
    for (const r of [g0, g1, ga]) assert.equal(JSON.stringify(r).includes(s.root), false, "相册读取成功响应不得泄漏路径");

    const userAbs: any = await readUser("u-r254", 0);
    assert.equal(userAbs.ok, true, "用户绝对路径附件经 trustedAttachment 既有行为可读");
    assert.deepEqual(Buffer.from(userAbs.base64, "base64"), absBytes);
    assert.deepEqual(await readUser("u-r254", 1), { ok: false, code: "NOT_ALLOWED" }, "R251 铁律：宿主附件 trustedAttachment 相对路径 100% 继续拒绝");
    assert.deepEqual(await readAssistant("m-r254-2", 1), { ok: false, code: "NOT_ALLOWED" }, "相册相对路径 junction 逃逸 cwd 必须 NOT_ALLOWED");
    const decoyRead: any = await readAssistant("m-r254-2", 2);
    assert.equal(decoyRead.ok, false, "相册相对路径不得回退 home/.dsh 受信任产物根");
    assert.equal(["NOT_FOUND", "NOT_ALLOWED"].includes(decoyRead.code), true, `相册诱饵图封闭错误码: ${JSON.stringify(decoyRead)}`);
    assert.equal(JSON.stringify(decoyRead).includes(s.home), false);

    // cwd 缺失/非绝对：相对 assistant 图一律 fail-closed NOT_ALLOWED。
    for (const badCwd of ["", "relative/cwd"]) {
      cwd = badCwd;
      for (const index of [0, 1]) {
        assert.deepEqual(await readAssistant("m-r254-1", index), { ok: false, code: "NOT_ALLOWED" }, `相册 cwd=${JSON.stringify(badCwd)} index=${index} 必须 NOT_ALLOWED`);
      }
    }
    cwd = s.cwd;
    const restored: any = await readAssistant("m-r254-1", 0);
    assert.equal(restored.ok, true, "恢复有效绝对 cwd 后相册相对图立即可读");
  } finally {
    s.cleanup();
  }
});
