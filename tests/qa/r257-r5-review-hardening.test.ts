import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractChatGalleryAssistantCandidates,
  extractChatStripImageCandidates,
  sanitizeLinkVisibleText,
  sanitizeVisiblePathTokens,
} from "../../shared/chat-image-strip.ts";
import { renderArchivedRound } from "../../server/qa/render.ts";
import { createChatSessionGalleryHandlers } from "../../server/chat/session-gallery.ts";

/**
 * R257 r5 / company-pc R4 独立只读终审五项必修（旧生产 1c5972d5 先红后绿）：
 *  - R4-B1：三及以上 LaTeX 命令链零误伤（单反斜杠仅非数学 + 明确扩展名才接受）；源码双反斜杠 UNC
 *    在 AST 文本/图片 alt 提取层保留，真实 UNC 不被当 LaTeX，也不污染链接正文/alt/gallery/raw HTML。
 *  - R4-B2/B3：纯目录含空格绝对路径零目录尾泄漏（替换为「图片」）；已带文件扩展名立即止步；
 *    禁止 and/or 等连接词/斜杠短语/句子边界被吞；含空格文件名尾段与多路径并列精准输出。
 *  - R4-B5：整场相册对同 (messageId,textHash) 碰撞异文（不同图/同图/一份无图）一律 fail-closed；
 *    老客户端省略 textHash 遇同 locator 有图+无图异文同样 fail-closed；公开 list 零正文零路径。
 */

function roundWith(text: string): any {
  return { turnId: "t-r257-r5", producedAt: 100, roundSeq: 1, hasRealUser: false, user: [], assistant: [{ text }] };
}

function render(text: string): { blocks: any[]; text: string; sources: any[]; rendered: any } {
  const result = renderArchivedRound("a-r257-r5", "qa-r257-r5", roundWith(text), undefined);
  return {
    blocks: result.rendered.blocks as any[],
    text: result.rendered.blocks.filter((b: any) => b.kind === "text").map((b: any) => b.text).join("\n"),
    sources: result.sources as any[],
    rendered: result.rendered,
  };
}

function targetOf(source: any): string {
  return source.source.kind === "path" ? source.source.dest : source.source.path;
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
const bytes = (tag: string) => Buffer.concat([PNG, Buffer.from(tag, "utf8")]);

test("R257-r5-B1 LaTeX 三链零误伤 + 源码双反斜杠 UNC 保留：链接正文/strip alt/inline alt/gallery/raw HTML 全面保真且真 UNC 安全清洗", () => {
  // Direct lexer: any single-leading-backslash LaTeX chain (2/3/4 segments, with or without math context)
  // without an explicit safe file extension must stay byte-for-byte.
  const latexChain = String.raw`\alpha\beta\gamma`;
  for (const input of [
    latexChain,
    String.raw`$\alpha\beta\gamma$`,
    String.raw`前 $\alpha\beta\gamma$ 后`,
    String.raw`\( \alpha\beta\gamma \)`,
    String.raw`\[ \alpha\beta\gamma \]`,
    String.raw`$ \alpha\beta.png $`,
    String.raw`\( \alpha\beta.png \)`,
    String.raw`\[ \alpha\beta.png \]`,
  ]) {
    assert.equal(sanitizeVisiblePathTokens(input), input, `不得污染 LaTeX/数学原文: ${JSON.stringify(input)}`);
  }
  assert.equal(sanitizeVisiblePathTokens(String.raw`\alpha\beta.png`), "beta.png", "非数学上下文且带明确扩展名的单前导串仍按反转义 UNC 清洗");
  assert.equal(sanitizeVisiblePathTokens(String.raw`\\server\share\target`), "图片", "双前导无扩展名 UNC 是纯目录/无扩展名 → 图片（零目录名泄漏）");
  assert.equal(sanitizeVisiblePathTokens(String.raw`\\server\share\secret.png`), "secret.png");
  assert.equal(sanitizeVisiblePathTokens(String.raw`\server\share\secret.png`), "secret.png", "单前导带明确扩展名的 mdast 反转义兼容仍保留");

  const formulaLabel = String.raw`$\alpha\beta\gamma$ 公式`;
  assert.equal(sanitizeLinkVisibleText(formulaLabel), formulaLabel);
  const linkMd = `[${formulaLabel}](C:/x/b.png)`;
  const linkOut = render(linkMd);
  assert.equal(linkOut.text, formulaLabel, `普通 Markdown 链接正文不得把三链 LaTeX 变成 gamma: ${linkOut.text}`);
  assert.deepEqual(linkOut.sources.map(targetOf), ["C:/x/b.png"]);
  assertEqualsChatStrip(linkMd, "C:/x/b.png", formulaLabel);

  const imageMd = `![${formulaLabel}](shots/local.png)`;
  const gallery = extractChatGalleryAssistantCandidates(imageMd);
  assert.deepEqual(gallery.items.map(i => [i.destination, i.alt]), [["shots/local.png", formulaLabel]], "chat gallery alt 必须保留 $\\alpha\\beta\\gamma$ 定界符链");
  const imageOut = render(imageMd);
  assert.deepEqual(imageOut.blocks.filter(b => b.kind === "image").map(b => b.alt), [formulaLabel], "QA inline image alt 必须保留完整 LaTeX 链");
  assert.deepEqual(imageOut.sources.map(targetOf), ["shots/local.png"]);

  const rawHtml = `<div>\n[${formulaLabel}](shots/a.png)\n</div>`;
  const rawOut = render(rawHtml);
  assert.equal(rawOut.blocks.filter(b => b.kind === "image").length, 0);
  assert.equal(rawOut.sources.length, 0);
  assert.equal(rawOut.text, `<div>\n${formulaLabel}\n</div>`, `raw HTML label 不得把三链 LaTeX 变成 $gamma$: ${rawOut.text}`);

  // Source-level real UNC written with Markdown `\\` must be restored before sanitizing: links + images.
  const uncCases: Array<{ md: string; expected: string; destination?: string; label: string }> = [
    { md: String.raw`[\\server\share\target](C:/x/b.png)`, expected: "图片", destination: "C:/x/b.png", label: "链接无扩展名 UNC" },
    { md: String.raw`[\\server\share\secret.png](C:/x/b.png)`, expected: "secret.png", destination: "C:/x/b.png", label: "链接带扩展名 UNC" },
    { md: String.raw`[\\\\server\share\target](C:/x/b.png)`, expected: "图片", destination: "C:/x/b.png", label: "四反斜杠源码 UNC" },
    { md: String.raw`![\\server\share\target](shots/local.png)`, expected: "图片", destination: "shots/local.png", label: "inline alt 无扩展名 UNC" },
    { md: String.raw`![\\server\share\secret.png](shots/local.png)`, expected: "secret.png", destination: "shots/local.png", label: "inline alt 带扩展名 UNC" },
  ];
  for (const row of uncCases) {
    const out = render(row.md);
    assert.equal(out.text.includes("server") || out.text.includes("share") || out.text.includes("target"), false, `${row.label}: 正文不得泄漏 UNC 主机/共享/目录名: ${out.text}`);
    assert.equal(JSON.stringify(out.rendered).includes("server") || JSON.stringify(out.rendered).includes("share"), false, `${row.label}: 回合块不得泄漏 UNC 主机/共享`);
    if (row.md.startsWith("![")) {
      const gal = extractChatGalleryAssistantCandidates(row.md);
      assert.deepEqual(gal.items.map(i => [i.destination, i.alt]), [[row.destination, row.expected]], `${row.label}: chat gallery alt 必须保留真 UNC 并清洗`);
      assert.deepEqual(out.blocks.filter(b => b.kind === "image").map(b => b.alt), [row.expected], `${row.label}: QA inline alt`);
      assert.deepEqual(out.sources.map(targetOf), [row.destination!]);
    } else {
      assert.equal(out.text, row.expected, `${row.label}: QA 正文清洗结果`);
      assert.deepEqual(out.sources.map(targetOf), [row.destination!]);
      assertEqualsChatStrip(row.md, row.destination!, row.expected);
    }
  }
  // Source restore also applies when image alt/math reconstruction (flattenLabelText) runs.
  const uncMathImg = String.raw`![\\server\share\target $x$ note](shots/local.png)`;
  assert.deepEqual(extractChatGalleryAssistantCandidates(uncMathImg).items.map(i => i.alt), ["图片 $x$ note"], "flattenLabelText 路径的源码 UNC 同样恢复并清洗");
  const uncMathLink = String.raw`[\\server\share\target $x$ note](C:/x/b.png)`;
  assert.equal(render(uncMathLink).text, "图片 $x$ note", "plainTextOf + 数学原文链的源码 UNC 同样恢复并清洗");
  assertEqualsChatStrip(uncMathLink, "C:/x/b.png", "图片 $x$ note");
  // Raw HTML block source UNC (raw double backslash) also zero leak.
  const uncRaw = "<div>\n[" + String.raw`\\server\share\target` + "](C:/x/b.png)\n</div>";
  const uncRawOut = render(uncRaw);
  assert.equal(uncRawOut.text, "<div>\n图片\n</div>");
  for (const bad of ["server", "share", "target"]) assert.equal(uncRawOut.text.includes(bad), false);
});

function assertEqualsChatStrip(md: string, destination: string, alt: string): void {
  assert.deepEqual(extractChatStripImageCandidates(md).items.map(i => [i.destination, i.alt]), [[destination, alt]], `chat strip alt 不符: ${md}`);
}

test("R257-r5-B2/B3 纯目录零尾泄漏 + and/or 不吞 + 已完结文件名止步 + 含空格文件名/多路径并列/边界停用词精准清洗", () => {
  const direct: Array<[string, string]> = [
    [String.raw`C:\Program Files`, "图片"],
    [String.raw`C:\Program Files (x86)`, "图片"],
    [String.raw`see C:\Program Files here`, "see 图片 here"],
    ["see /home/alice/Private Folder here", "see 图片 here"],
    [String.raw`C:\Program Files is where tools live here`, "图片 is where tools live here"],
    [String.raw`see C:\Program Files (x86) here`, "see 图片 here"],
    ["see /home/alice/a.png and/or here", "see a.png and/or here"],
    ["see /home/alice/docs and/or here", "see 图片 and/or here"],
    [String.raw`see C:\Program Files\secret.png here`, "see secret.png here"],
    [String.raw`see C:\Program Files\secret.png and/or here`, "see secret.png and/or here"],
    ["see </home/alice/a one.png> and " + String.raw`C:\Program Files\secret.png` + " here", "see a one.png and secret.png here"],
    ["see /home/alice/docs 说明", "see 图片 说明"],
    ["see /home/alice/a.png and /var/log/b.png here", "see a.png and b.png here"],
    ["see /home/alice/a.png and/or /var/log/b.png here", "see a.png and/or b.png here"],
    ["see /home/alice/docs and then more", "see 图片 and then more"],
    ["see /home/alice/docs is here", "see 图片 is here"],
    ["see /home/alice/docs true/false here", "see 图片 true/false here"],
    [String.raw`see C:\Program Files\Sub Dir\secret.png here`, "see secret.png here"],
    [String.raw`see \\server\share\target here`, "see 图片 here"],
    ["see /home/alice/Private Folder", "see 图片"],
  ];
  for (const [input, expected] of direct) {
    assert.equal(sanitizeVisiblePathTokens(input), expected, `空格/目录清洗不符: ${JSON.stringify(input)}`);
  }

  const linkVectors: Array<[string, string]> = [
    [String.raw`see C:\Program Files here`, "see 图片 here"],
    ["see /home/alice/Private Folder here", "see 图片 here"],
    ["see /home/alice/a.png and/or here", "see a.png and/or here"],
    ["see /home/alice/docs and/or here", "see 图片 and/or here"],
    [String.raw`see C:\Program Files\secret.png here`, "see secret.png here"],
    ["see </home/alice/a one.png> and " + String.raw`C:\Program Files\secret.png` + " here", "see a one.png and secret.png here"],
    ["see /home/alice/docs 说明", "see 图片 说明"],
  ];
  for (const [label, expected] of linkVectors) {
    const md = `[${label}](C:/x/b.png)`;
    const out = render(md);
    assert.equal(out.text, expected, `普通 Markdown 链接正文清洗不符 ${JSON.stringify(label)}: ${JSON.stringify(out.text)}`);
    assert.deepEqual(out.sources.map(targetOf), ["C:/x/b.png"]);
    assertEqualsChatStrip(md, "C:/x/b.png", expected);
    for (const bad of ["Program Files", "Private Folder", "/home/alice", "and/or here"]) {
      if (expected.includes(bad)) continue;
      assert.equal(out.text.includes(bad), false, `正文不得残留 ${bad}: ${out.text}`);
    }
  }
  assert.deepEqual(extractChatGalleryAssistantCandidates(String.raw`![see C:\Program Files here](shots/local.png)`).items.map(i => i.alt), ["see 图片 here"], "inline alt 纯目录零尾泄漏");
  assert.deepEqual(extractChatGalleryAssistantCandidates("![see /home/alice/a.png and/or here](shots/local.png)").items.map(i => i.alt), ["see a.png and/or here"]);
  const inlineOut = render("![see /home/alice/a.png and/or here](shots/local.png)");
  assert.deepEqual(inlineOut.blocks.filter(b => b.kind === "image").map(b => b.alt), ["see a.png and/or here"]);
  assert.deepEqual(inlineOut.sources.map(targetOf), ["shots/local.png"]);

  const rawLines = [
    "[see /home/alice/a.png and/or here](C:/x/b.png)",
    "[see /home/alice/docs and/or here](C:/x/b.png)",
    String.raw`[see C:\Program Files here](C:/x/b.png)`,
    "[see /home/alice/Private Folder here](C:/x/b.png)",
    "[see </home/alice/a one.png> and " + String.raw`C:\Program Files\secret.png` + " here](C:/x/b.png)",
    "[see /home/alice/docs 说明](C:/x/b.png)",
  ];
  const raw = `<div>\n${rawLines.join("\n")}\n</div>`;
  const rawOut = render(raw);
  assert.equal(rawOut.blocks.filter(b => b.kind === "image").length, 0);
  assert.equal(rawOut.sources.length, 0);
  assert.equal(rawOut.text, [
    "<div>",
    "see a.png and/or here",
    "see 图片 and/or here",
    "see 图片 here",
    "see 图片 here",
    "see a one.png and secret.png here",
    "see 图片 说明",
    "</div>",
  ].join("\n"), `raw HTML 块目录/连接词清洗结果不符: ${rawOut.text}`);
  for (const bad of ["Program Files", "Private Folder", "/home/alice", "/var/log"]) {
    assert.equal(rawOut.text.includes(bad), false, `raw HTML 清洗后不得残留 ${bad}: ${rawOut.text}`);
  }
});

test("R257-r5-B5 整场相册碰撞异文 fail-closed：同 locator+同碰撞 hash 不同图/同图/一份无图全部 NOT_FOUND，老客户端无图异文同样 NOT_FOUND，公开 list 零正文零路径", async () => {
  const root = mkdtempSync(join(tmpdir(), "sw-r257-r5-collision-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  mkdirSync(join(cwd, "pics"), { recursive: true });
  mkdirSync(home, { recursive: true });
  try {
    const p = cwd.replace(/\\/g, "/");
    const imgA = bytes("R5:collision-A");
    const imgB = bytes("R5:collision-B");
    writeFileSync(join(cwd, "pics", "a.png"), imgA);
    writeFileSync(join(cwd, "pics", "b.png"), imgB);
    const collisionHash = "aaaaaaaaaaaaaaaa";
    const entry = (seq: number, messageId: string, text: string) => ({
      turnId: `t-${seq}`, seqStart: seq, item: { type: "assistant_message", messageId, text },
    });
    const entries = [
      entry(1, "col-diff", `![甲](${p}/pics/a.png)`),
      entry(2, "col-diff", `![乙](${p}/pics/b.png)`),
      entry(3, "col-same", `![丙](${p}/pics/a.png)`),
      entry(4, "col-same", `![丁](${p}/pics/a.png)`),
      entry(5, "col-mixed", `![戊](${p}/pics/a.png)`),
      entry(6, "col-mixed", "纯文字无图碰撞正文 SecretBodyCollision"),
    ];
    const timeline = {
      async *pages() { yield { payload: { entries, hasOlder: false } }; },
    };
    const api = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, cwd } }),
          timeline,
        }),
      },
    };
    const gallery = createChatSessionGalleryHandlers({
      getPaseo: () => api as any,
      trustedImageHome: home,
      hashText: () => collisionHash,
    } as any);
    const listed: any = await gallery.list({ agentId: "a1" });
    assert.equal(listed.ok, true, JSON.stringify(listed));
    const byLocator = (locator: string) => listed.items.filter((item: any) => item.kind === "assistant" && item.messageId === locator);
    assert.equal(byLocator("col-diff").length, 2, "不同图碰撞两份正文都含图，仍都列入公开清单供排查但读取必须 fail-closed");
    assert.deepEqual(byLocator("col-diff").map((item: any) => item.textHash), [collisionHash, collisionHash], "可控碰撞 hash 注入生效");
    assert.equal(byLocator("col-same").length, 2);
    assert.deepEqual(byLocator("col-same").map((item: any) => item.textHash), [collisionHash, collisionHash]);
    assert.equal(byLocator("col-mixed").length, 1, "碰撞异文中的无图正文不产生公开图片项");
    assert.deepEqual(byLocator("col-mixed").map((item: any) => item.textHash), [collisionHash]);
    const serialized = JSON.stringify(listed);
    assert.equal(serialized.includes("SecretBodyCollision"), false, "公开 list 不得泄漏碰撞正文");
    assert.equal(serialized.includes("纯文字无图"), false);
    assert.equal(serialized.includes(p), false, "公开 list 不得泄漏本机路径");
    assert.equal(serialized.includes("pics/"), false);

    const readAs = (locator: string, index: number, textHash?: string) => gallery.read({
      agentId: "a1", kind: "assistant", locator, index, ...(textHash !== undefined ? { textHash } : {}),
    } as any);
    // 1) Same locator + same colliding hash + different images.
    assert.deepEqual(await readAs("col-diff", 0, collisionHash), { ok: false, code: "NOT_FOUND" }, "碰撞异文不同图带 hash 必须 fail-closed");
    assert.deepEqual(await readAs("col-diff", 0), { ok: false, code: "NOT_FOUND" }, "碰撞异文不同图不带 hash 必须 fail-closed");
    // 2) Same locator + same colliding hash + same image path (old target dedupe would have allowed).
    assert.deepEqual(await readAs("col-same", 0, collisionHash), { ok: false, code: "NOT_FOUND" }, "碰撞异文引用同一张图也必须 fail-closed");
    assert.deepEqual(await readAs("col-same", 0), { ok: false, code: "NOT_FOUND" });
    // 3) Same locator + same colliding hash + one image one image-less body.
    assert.deepEqual(await readAs("col-mixed", 0, collisionHash), { ok: false, code: "NOT_FOUND" }, "碰撞异文一份有图一份无图带 hash 必须 fail-closed");
    assert.deepEqual(await readAs("col-mixed", 0), { ok: false, code: "NOT_FOUND" });

    // 4) Legacy omitted textHash with real distinct hashes but one image-bearing body + one image-less body at same locator.
    const legacyEntries = [
      entry(11, "legacy-mixed", `![己](${p}/pics/a.png)`),
      entry(12, "legacy-mixed", "纯文字无图 LegacyNoImageBody"),
    ];
    const legacyApi = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, cwd } }),
          timeline: { async *pages() { yield { payload: { entries: legacyEntries, hasOlder: false } }; } },
        }),
      },
    };
    const legacyGallery = createChatSessionGalleryHandlers({ getPaseo: () => legacyApi as any, trustedImageHome: home });
    const legacyList: any = await legacyGallery.list({ agentId: "a1" });
    assert.equal(legacyList.ok, true);
    assert.equal(legacyList.items.filter((item: any) => item.messageId === "legacy-mixed").length, 1);
    const legacySerialized = JSON.stringify(legacyList);
    assert.equal(legacySerialized.includes("LegacyNoImageBody"), false, "公开 list 不得泄漏无图正文");
    assert.deepEqual(await legacyGallery.read({ agentId: "a1", kind: "assistant", locator: "legacy-mixed", index: 0 } as any), { ok: false, code: "NOT_FOUND" }, "老客户端无 textHash 遇同 locator 有图+无图异文必须 fail-closed");
    // New client with exact hash of the image-bearing body still reads its own image.
    const { chatMessageTextHash } = await import("../../shared/chat-image-contract.ts");
    const precise: any = await legacyGallery.read({ agentId: "a1", kind: "assistant", locator: "legacy-mixed", index: 0, textHash: chatMessageTextHash(legacyEntries[0]!.item.text) } as any);
    assert.equal(precise.ok, true, `带精确 hash 的新客户端仍可读有图正文自己的图: ${JSON.stringify(precise)}`);
    assert.deepEqual(Buffer.from(precise.base64, "base64"), imgA);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
