import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createQaHarness, assistantEntry } from "./helpers.ts";

/**
 * R204 rework regression (cross-machine review MF-01 / S-01 / O-01):
 * the shared main-chat extractor must use the same hosted Markdown parser family/config as the
 * rendering pipeline instead of the old hand-written code-range scanner. These tests intentionally
 * exercise standard CommonMark containers against both the shared pure splitter and the real
 * server chatImageRead handler with an actual PNG in the trusted cwd.
 */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);

async function loadShared(): Promise<any> {
  return await import("../../shared/markdown-local-images.ts");
}

async function withHarness(
  fn: (ctx: { harness: Awaited<ReturnType<typeof createQaHarness>>; cwd: string; url: string }) => Promise<void>,
): Promise<void> {
  const base = mkdtempSync(join(tmpdir(), "sw-r204-parser-"));
  const cwd = join(base, "cwd");
  const home = join(base, "home");
  mkdirSync(cwd);
  mkdirSync(home);
  const harness = await createQaHarness({ trustedImageHome: home });
  try {
    const agent = harness.paseo.ensure("a1");
    agent.cwd = cwd;
    const imagePath = join(cwd, "real.png");
    writeFileSync(imagePath, PNG);
    await fn({ harness, cwd, url: pathToFileURL(imagePath).href });
  } finally {
    await harness.dispose();
    rmSync(base, { recursive: true, force: true });
  }
}

function setAssistantMessage(harness: Awaited<ReturnType<typeof createQaHarness>>, messageId: string, text: string): void {
  harness.paseo.setTimeline("a1", [assistantEntry("t1", 2, text, { messageId })]);
}

function protectedCommonMarkFixtures(url: string): Array<{ name: string; text: string }> {
  return [
    { name: "缩进 4 空格的代码块", text: `前言\n\n    ![缩进代码伪图](${url})\n\n结尾` },
    {
      name: "列表项内的围栏代码块",
      text: `- 外层\n  - 内层\n\n    \`\`\`md\n    ![列表围栏伪图](${url})\n    \`\`\`\n\n结尾`,
    },
    { name: "引用块内的围栏代码块", text: `> \`\`\`md\n> ![引用围栏伪图](${url})\n> \`\`\`\n\n结尾` },
    { name: "跨行行内代码", text: `前文 \`开始\n![跨行行内伪图](${url})\n结束\` 后文` },
    { name: "<pre> 块", text: `<pre>\n![pre 块伪图](${url})\n</pre>\n\n结尾` },
  ];
}

test("R204-r2 MF-01 共享拆分器：缩进代码/列表内围栏/引用内围栏/跨行行内代码/pre 块中的本地图语法全部不是图片", async () => {
  const { splitMarkdownLocalImageBlocks, hasLocalMarkdownImages } = await loadShared();
  const wronglySplit: string[] = [];
  const wronglyFlagged: string[] = [];
  for (const fixture of protectedCommonMarkFixtures("C:/repo/real.png")) {
    if (splitMarkdownLocalImageBlocks(fixture.text).length !== 0) wronglySplit.push(fixture.name);
    if (hasLocalMarkdownImages(fixture.text)) wronglyFlagged.push(fixture.name);
  }
  assert.deepEqual(wronglySplit, [], `以下受保护形态被误拆为本地图片：${wronglySplit.join("、")}`);
  assert.deepEqual(wronglyFlagged, [], `以下受保护形态被误判含本地图：${wronglyFlagged.join("、")}`);
});

test("R204-r2 MF-01 真实 chatImageRead handler：5 种 CommonMark 受保护形态均 NOT_FOUND，不读取真实 PNG", async () => {
  await withHarness(async ({ harness, url }) => {
    const wronglyRead: string[] = [];
    for (const [index, fixture] of protectedCommonMarkFixtures(url).entries()) {
      const messageId = `msg-protected-${index}`;
      setAssistantMessage(harness, messageId, fixture.text);
      const res = await harness.callChatImage({ agentId: "a1", messageId, occurrence: 0 });
      if (res.ok !== false || res.code !== "NOT_FOUND") wronglyRead.push(`${fixture.name}(${res.ok ? `ok ${res.mime}` : res.code})`);
    }
    assert.deepEqual(wronglyRead, [], `以下受保护形态被真实取图 handler 返回：${wronglyRead.join("、")}`);
  });
});

test("R204-r2 S-01 共享拆分器：引用式本地图定义与使用被代码块分隔时仍由真实解析器解析", async () => {
  const { splitMarkdownLocalImageBlocks, hasLocalMarkdownImages } = await loadShared();
  const definitionFirst = [
    "[arch-ref]: C:/repo/ref-with-space.png",
    "",
    "开头",
    "",
    "```md",
    "![代码伪图](C:/repo/fake.png)",
    "```",
    "",
    "![分隔引用图][arch-ref]",
    "",
    "结尾",
  ].join("\n");
  const parts = splitMarkdownLocalImageBlocks(definitionFirst);
  const images = parts.filter((part: any) => part.kind === "image");
  assert.equal(images.length, 1);
  assert.equal(images[0].occurrence, 0);
  assert.equal(images[0].alt, "分隔引用图");
  assert.equal(images[0].destination, "C:/repo/ref-with-space.png");
  assert.equal(definitionFirst.slice(images[0].start, images[0].end), "![分隔引用图][arch-ref]");
  assert.equal(hasLocalMarkdownImages(definitionFirst), true);

  const usageFirst = "![前置引用图][later]\n\n```\n代码分隔\n```\n\n[later]: file:///C:/repo/later.png\n";
  const forward = splitMarkdownLocalImageBlocks(usageFirst).filter((part: any) => part.kind === "image");
  assert.equal(forward.length, 1);
  assert.equal(forward[0].alt, "前置引用图");
  assert.equal(forward[0].destination, "file:///C:/repo/later.png");
});

test("R204-r2 S-01 真实 chatImageRead handler：定义先于代码块、引用图在后仍返回原 PNG", async () => {
  await withHarness(async ({ harness, url }) => {
    const text = `[arch-ref]: ${url}\n\n开头\n\n\`\`\`md\n![代码伪图](${url})\n\`\`\`\n\n![分隔引用图][arch-ref]\n\n结尾`;
    setAssistantMessage(harness, "msg-ref-separated", text);
    const res = await harness.callChatImage({ agentId: "a1", messageId: "msg-ref-separated", occurrence: 0 });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.mime, "image/png");
    assert.equal(res.base64, PNG.toString("base64"));
  });
});

test("R204-r2 O-01 边界：共享上限常量=64；真实 handler occurrence 64 可取第 65 张，occurrence 65 被契约拒绝", async () => {
  const shared = await loadShared();
  assert.equal(shared.CHAT_TIMELINE_IMAGE_MAX_OCCURRENCE, 64);
  assert.equal(shared.CHAT_TIMELINE_IMAGE_MAX_COUNT, 65);
  await withHarness(async ({ harness, url }) => {
    const text = Array.from({ length: 66 }, (_, index) => `![边界图 ${index}](${url})`).join("\n\n");
    setAssistantMessage(harness, "msg-boundary", text);
    const ok = await harness.callChatImage({ agentId: "a1", messageId: "msg-boundary", occurrence: 64 });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.mime, "image/png");
    const rejected = await harness.callChatImage({ agentId: "a1", messageId: "msg-boundary", occurrence: 65 });
    assert.deepEqual(rejected, { ok: false, code: "NOT_FOUND" });
  });
});
