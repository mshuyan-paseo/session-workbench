import test from "node:test";
import assert from "node:assert/strict";
import {
  extractChatGalleryAssistantCandidates,
  extractChatStripImageCandidates,
  sanitizeVisiblePathTokens,
} from "../../shared/chat-image-strip.ts";
import { renderArchivedRound } from "../../server/qa/render.ts";

/**
 * R257 r8 / company-pc R7 独立只读终审唯一必修 R7-B1（旧生产 f87d40ab 先红后绿）：
 *  跨空格中间目录段允许段内点号 `.`（前后均 [A-Za-z0-9_-]，如 Project.v2 / Release 1.2 / Notes.md /
 *  v1.2.3），禁止把 `Project.v2/`、`Release 1.2/`、`Notes.md\` 截断泄漏后半段；句末句号（后接空白/换行/
 *  EOF/标点/斜杠/另一个点）仍立即终止绝不跨句。覆盖直接调用 + 普通链接 + QA strip + inline alt +
 *  chat gallery + raw HTML 六面。
 */

function roundWith(text: string): any {
  return { turnId: "t-r257-r8", producedAt: 100, roundSeq: 1, hasRealUser: false, user: [], assistant: [{ text }] };
}
function render(text: string): { blocks: any[]; text: string; sources: any[]; rendered: any } {
  const result = renderArchivedRound("a-r257-r8", "qa-r257-r8", roundWith(text), undefined);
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
function assertEqualsChatStrip(md: string, destination: string, alt: string): void {
  assert.deepEqual(extractChatStripImageCandidates(md).items.map(i => [i.destination, i.alt]), [[destination, alt]], `chat strip alt 不符: ${md}`);
}
function assertAllFaces(label: string, expected: string, dest = "C:/x/b.png"): void {
  assert.equal(sanitizeVisiblePathTokens(label), expected, `直接调用不符: ${JSON.stringify(label)}`);
  const linkMd = `[${label}](${dest})`;
  assert.equal(render(linkMd).text, expected, `普通链接正文不符: ${JSON.stringify(label)}`);
  assert.deepEqual(render(linkMd).sources.map(targetOf), [dest]);
  assertEqualsChatStrip(linkMd, dest, expected);
  const imgMd = `![${label}](shots/local.png)`;
  assert.deepEqual(extractChatGalleryAssistantCandidates(imgMd).items.map(i => [i.destination, i.alt]), [["shots/local.png", expected]], `gallery alt 不符: ${JSON.stringify(label)}`);
  assert.deepEqual(render(imgMd).blocks.filter(b => b.kind === "image").map(b => b.alt), [expected], `inline alt 不符: ${JSON.stringify(label)}`);
  const rawOut = render(`<div>\n[${label}](${dest})\n</div>`);
  assert.equal(rawOut.text, `<div>\n${expected}\n</div>`, `raw HTML 不符: ${JSON.stringify(label)}`);
}

test("R257-r8-B1 跨空格含点中间目录段六面一路洗成 secret.png（POSIX/盘符混合/home/多级点目录）", () => {
  const positives = [
    "/home/alice/Documents My Notes.md/secret.png",
    "/home/alice/Documents My Project.v2/secret.png",
    "/home/alice/Projects Release 1.2/secret.png",
    String.raw`C:\Users\Alice\Documents My Notes.md\secret.png`,
    String.raw`C:\Users\Alice\Documents My Notes.md/secret.png`,
    "C:/Users/Alice/Documents My Project.v2/secret.png",
    "~/Documents My Project.v2/secret.png",
    String.raw`C:\Users\Alice\My Project.v2\Sub Dir.1.0\secret.png`,
  ];
  for (const label of positives) assertAllFaces(label, "secret.png");
});

test("R257-r8-B1 负控：句末句号绝不跨句误吞 + R6-B3 无后续分隔符目录回归六面一致", () => {
  const negatives: Array<[string, string]> = [
    ["see /home/alice/My Folder. Next /var/log/b.png", "see 图片. Next b.png"],
    [String.raw`see C:\Program Files. Next /var/log/b.png`, "see 图片. Next b.png"],
    ["see /home/alice/Documents My Notes.md here", "see 图片 here"],
    ["see /home/alice/docs contains config.yaml here", "see 图片 contains config.yaml here"],
    [String.raw`see C:\Program Files using a/b here`, "see 图片 using a/b here"],
  ];
  for (const [label, expected] of negatives) assertAllFaces(label, expected);
});
