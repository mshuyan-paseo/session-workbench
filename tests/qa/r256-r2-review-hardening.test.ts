import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { mathFromMarkdown } from "mdast-util-math";
import { gfmTable } from "micromark-extension-gfm-table";
import { math } from "micromark-extension-math";
import {
  extractChatStripImageCandidates,
  extractChatGalleryAssistantCandidates,
  splitChatAssistantBlocks,
} from "../../shared/chat-image-strip.ts";
import { attachSelectionMenu } from "../../client/annotations/native-selection-menu.ts";

/**
 * R256 r2 independent review hardening (red-first):
 *  - MF-01: splitChatAssistantBlocks promotes ONLY direct children of a top-level paragraph;
 *    list/ordered/blockquote/GFM table/link/reference-link/strong/emphasis/heading stay whole.
 *  - MF-02: a link/reference-link containing an image/imageReference is never a pure local link.
 *  - S-01: markdown blocks carry exact startOffset; native multi-host selection maps local->global.
 *  - MF-08: R208 A/B copy count is asserted exactly from the authoritative original fixture text.
 */

function parse(markdown: string): any {
  return fromMarkdown(markdown, {
    extensions: [gfmTable(), math()],
    mdastExtensions: [gfmTableFromMarkdown(), mathFromMarkdown()],
  });
}

function nodeTypes(root: any): string[] {
  const out: string[] = [];
  const stack: any[] = [root];
  while (stack.length) {
    const node = stack.pop();
    out.push(node.type);
    for (const child of node.children ?? []) stack.push(child);
  }
  return out;
}

test("R256-r2-MF01 splitChatAssistantBlocks 只提升顶层段落直接子图；列表/有序/引用/GFM表格/内联链接包图/引用链接包图/strong/emphasis/标题一律整块保真且不拆坏容器", () => {
  const cases: Array<{ name: string; markdown: string; container: string; image: string }> = [
    { name: "无序列表", markdown: "- 列表项 ![列表图](C:/稿/list.png) 末尾", container: "list", image: "C:/稿/list.png" },
    { name: "有序列表", markdown: "1. 有序项 ![有序图](C:/稿/ordered.png) 收尾", container: "list", image: "C:/稿/ordered.png" },
    { name: "引用块", markdown: "> 引用内容 ![引用图](C:/稿/quote.png) 结尾", container: "blockquote", image: "C:/稿/quote.png" },
    { name: "GFM 表格", markdown: "| 场景 | 图示 |\n| --- | --- |\n| 表格项 | ![表图](C:/稿/table.png) |", container: "table", image: "C:/稿/table.png" },
    { name: "内联链接包图", markdown: "[![内联链接缩略图](C:/稿/inline-link.png)](C:/稿/outer.png)", container: "link", image: "C:/稿/inline-link.png" },
    { name: "引用式链接包图", markdown: "[![引用链接缩略图](C:/稿/ref-link.png)][view]\n\n[view]: C:/稿/outer-ref.png", container: "linkReference", image: "C:/稿/ref-link.png" },
    { name: "strong 强调", markdown: "**加粗包图 ![加粗图](C:/稿/strong.png) 加粗尾**", container: "strong", image: "C:/稿/strong.png" },
    { name: "emphasis 斜体", markdown: "*斜体包图 ![斜体图](C:/稿/em.png) 斜体尾*", container: "emphasis", image: "C:/稿/em.png" },
    { name: "标题含图", markdown: "## 标题含图 ![标题图](C:/稿/heading.png) 收尾", container: "heading", image: "C:/稿/heading.png" },
  ];
  for (const item of cases) {
    const blocks = splitChatAssistantBlocks(item.markdown);
    assert.deepEqual(
      blocks,
      [{ kind: "markdown", text: item.markdown, startOffset: 0 }],
      `${item.name}: nested image must stay inside the untouched original markdown block`,
    );
    const originalTypes = nodeTypes(parse(item.markdown));
    assert.ok(originalTypes.includes(item.container), `${item.name}: fixture really contains ${item.container}`);
    const reparsed: string[] = [];
    for (const block of blocks) if (block.kind === "markdown") reparsed.push(...nodeTypes(parse(block.text)));
    assert.deepEqual(reparsed, originalTypes, `${item.name}: reparsing produced blocks preserves every original container/node type`);
    const renderedMarkdown = blocks.filter((block): block is any => block.kind === "markdown").map(block => block.text).join("");
    assert.equal(renderedMarkdown, item.markdown, `${item.name}: zero stray [ / ]( fragments`);
    // Nested legal local image still belongs to the whole-message gallery, never to the pure-link strip.
    const gallery = extractChatGalleryAssistantCandidates(item.markdown);
    assert.equal(gallery.items.length >= 1, true, `${item.name}: nested inline image remains in gallery`);
    assert.ok(gallery.items.some(entry => entry.destination.replaceAll("\\", "/").endsWith(item.image.slice("C:/稿/".length))), `${item.name}: inner positive image retained in gallery`);
    assert.equal(extractChatStripImageCandidates(item.markdown).items.length, 0, `${item.name}: nested/link-wrapped inline image never becomes strip thumbnail`);
  }
});

test("R256-r2-MF01 顶层段落直接子图正例：仍可拆分 inline_image，galleryIndex 连续且 markdown 段保留精确起始偏移", () => {
  const md = "第一段 ![顶图一](C:/稿/one.png) 中段 ![顶图二](C:/稿/two.png) 尾段";
  const blocks = splitChatAssistantBlocks(md);
  assert.equal(blocks.length, 5);
  assert.deepEqual(blocks.map(block => block.kind), ["markdown", "inline_image", "markdown", "inline_image", "markdown"]);
  assert.equal(blocks[0].kind === "markdown" && blocks[0].text, "第一段 ");
  assert.equal(blocks[0].kind === "markdown" && blocks[0].startOffset, 0);
  assert.equal(blocks[1].kind === "inline_image" && blocks[1].galleryIndex, 0);
  assert.equal(blocks[2].kind === "markdown" && blocks[2].text, " 中段 ");
  assert.equal(blocks[2].kind === "markdown" && blocks[2].startOffset, md.indexOf(" 中段 "));
  assert.equal(blocks[3].kind === "inline_image" && blocks[3].galleryIndex, 1);
  assert.equal(blocks[4].kind === "markdown" && blocks[4].text, " 尾段");
  assert.equal(blocks[4].kind === "markdown" && blocks[4].startOffset, md.indexOf(" 尾段"));
});

test("R256-r2-MF02 链接包裹图片 [![缩略图](x.png)](y.png) 与远程外链两种形态：strip 为空、gallery 只收内层正图 x、绝不收外层 y、split 保留完整单段", () => {
  const localOuter = "[![缩略图](C:/稿/x.png)](C:/稿/y.png)";
  const remoteOuter = "[![缩略图](C:/稿/x.png)](https://example.invalid/view)";
  for (const [label, md] of [["本地外层 y", localOuter], ["远程外层", remoteOuter]] as const) {
    const strip = extractChatStripImageCandidates(md);
    assert.deepEqual(strip.items, [], `${label}: no pure-link strip candidate from image-wrapped link`);
    const gallery = extractChatGalleryAssistantCandidates(md);
    assert.equal(gallery.items.length, 1, `${label}: only the inner positive image enters gallery`);
    assert.ok(gallery.items[0]!.destination.replaceAll("\\", "/").endsWith("/x.png"), `${label}: gallery keeps inner x.png`);
    assert.equal(gallery.items.some(entry => entry.destination.replaceAll("\\", "/").endsWith("/y.png")), false, `${label}: outer href y.png never enters gallery`);
    assert.equal(gallery.items[0]!.alt, "缩略图");
    assert.deepEqual(splitChatAssistantBlocks(md), [{ kind: "markdown", text: md, startOffset: 0 }], `${label}: link-wrapped image keeps outer link intact`);
  }
  const refOuter = "[![引用缩略图](C:/稿/xr.png)][view]\n\n[view]: C:/稿/yr.png";
  assert.deepEqual(extractChatStripImageCandidates(refOuter).items, [], "reference outer y must not enter strip");
  const refGallery = extractChatGalleryAssistantCandidates(refOuter);
  assert.equal(refGallery.items.length, 1);
  assert.ok(refGallery.items[0]!.destination.replaceAll("\\", "/").endsWith("/xr.png"));
  assert.deepEqual(splitChatAssistantBlocks(refOuter), [{ kind: "markdown", text: refOuter, startOffset: 0 }]);
});

function multiHostView(blocks: ReadonlyArray<{ markdown: string; node: any }>): { view: any; hosts: any[] } {
  const hosts: any[] = [];
  const hostFibers: any[] = [];
  let root: any;
  for (const entry of blocks) {
    const props = { markdown: entry.markdown, contextMenuItems: [], onContextMenuItemPress: undefined };
    const hostNode = entry.node;
    const canonical: any = {
      publicInstance: { setNativeProps(next: any) { hostNode.__nativeProps = { ...(hostNode.__nativeProps ?? {}), ...next }; } },
      viewConfig: { validAttributes: { contextMenuItems: true, onContextMenuItemPress: true } },
      currentProps: props,
    };
    const hostFiber: any = { memoizedProps: props, stateNode: { canonical }, child: null, sibling: null };
    hostFibers.push(hostFiber);
    hosts.push(canonical);
  }
  root = { stateNode: {} }; root.stateNode.current = root;
  const probe: any = { return: root, child: hostFibers[0], stateNode: {} };
  for (let i = 0; i < hostFibers.length; i += 1) {
    hostFibers[i]!.return = probe;
    hostFibers[i]!.sibling = hostFibers[i + 1] ?? null;
  }
  const view: any = { childNodes: [], __internalInstanceHandle: probe };
  return { view, hosts };
}

test("R256-r2-S01 原生多 Markdown 宿主选区偏移：split 记录精确 startOffset，双宿主局部选区分别还原为整条消息全局偏移；单块 startOffset=0 行为不变", () => {
  const md = "前情第一段 ![大图](C:/稿/a.png) 后情第二段";
  const blocks = splitChatAssistantBlocks(md) as any[];
  const markdownBlocks = blocks.filter(block => block.kind === "markdown");
  assert.equal(markdownBlocks.length, 2);
  assert.equal(markdownBlocks[0].startOffset, 0);
  const secondOffset = md.indexOf(" 后情第二段");
  assert.equal(markdownBlocks[1].startOffset, secondOffset);
  const offsets = new Map<string, number>(markdownBlocks.map(block => [block.text, block.startOffset]));
  const selected: Array<{ start: number; end: number; quote: string }> = [];
  const { view, hosts } = multiHostView(markdownBlocks.map(block => ({ markdown: block.text, node: {} })));
  const handle = attachSelectionMenu(view, selection => selected.push(selection), {
    selectionOffsetForMarkdown: (markdown: string) => offsets.get(markdown),
  } as any);
  try {
    assert.ok(handle, "two Markdown hosts attach the selection menu");
    // First host local 0..2 ("前情") stays global 0..2.
    hosts[0].currentProps.onContextMenuItemPress({ nativeEvent: { itemText: "批注", selection: { start: 0, end: 2 }, text: "前情" } });
    // Second host local 1..3 ("后情" inside " 后情第二段") becomes startOffset + local.
    hosts[1].currentProps.onContextMenuItemPress({ nativeEvent: { itemText: "批注", selection: { start: 1, end: 3 }, text: "后情" } });
    assert.deepEqual(selected, [
      { start: 0, end: 2, quote: "前情" },
      { start: secondOffset + 1, end: secondOffset + 3, quote: "后情" },
    ]);
    // Local invalid selection is still rejected before any offset mapping.
    hosts[1].currentProps.onContextMenuItemPress({ nativeEvent: { itemText: "批注", selection: { start: 1, end: 4 }, text: "后情" } });
    assert.equal(selected.length, 2);
  } finally { handle?.cleanup(); }
  // Single-block pure text: startOffset 0 and the same resolver (missing/undefined -> 0) keeps exact local offsets.
  const pure = "纯文字单块选区";
  const pureBlocks = splitChatAssistantBlocks(pure) as any[];
  assert.deepEqual(pureBlocks, [{ kind: "markdown", text: pure, startOffset: 0 }]);
  const singleSelected: any[] = [];
  const single = multiHostView([{ markdown: pure, node: {} }]);
  const singleHandle = attachSelectionMenu(single.view, selection => singleSelected.push(selection), {
    selectionOffsetForMarkdown: () => undefined,
  } as any);
  try {
    assert.ok(singleHandle);
    single.hosts[0].currentProps.onContextMenuItemPress({ nativeEvent: { itemText: "批注", selection: { start: 2, end: 4 }, text: "文字" } });
    assert.deepEqual(singleSelected, [{ start: 2, end: 4, quote: "文字" }]);
  } finally { singleHandle?.cleanup(); }
});

test("R256-r3-S01 重复相同文本多宿主按文档渲染顺序 hostIndex 一一绑定偏移：同![一](a.png)同 两个“同”宿主分别映射全局0与12", () => {
  const md = "同![一](a.png)同";
  const blocks = splitChatAssistantBlocks(md) as any[];
  const markdownBlocks = blocks.filter(block => block.kind === "markdown");
  assert.equal(markdownBlocks.length, 2);
  assert.deepEqual(markdownBlocks.map(block => block.text), ["同", "同"], "both hosts have identical Markdown text");
  assert.deepEqual(markdownBlocks.map(block => block.startOffset), [0, 12], "second identical text host starts at global offset 12");
  const offsetsByHost = markdownBlocks.map(block => block.startOffset);
  const selected: Array<{ start: number; end: number; quote: string }> = [];
  const { view, hosts } = multiHostView(markdownBlocks.map(block => ({ markdown: block.text, node: {} })));
  const handle = attachSelectionMenu(view, selection => selected.push(selection), {
    selectionOffsetForHost: (hostIndex: number) => offsetsByHost[hostIndex],
  } as any);
  try {
    assert.ok(handle);
    // Document order: first host is the leading "同" -> global 0..1.
    hosts[0].currentProps.onContextMenuItemPress({ nativeEvent: { itemText: "批注", selection: { start: 0, end: 1 }, text: "同" } });
    // Second host has the SAME "同" text but is the trailing one -> global 12..13, never colliding with first-seen offset 0.
    hosts[1].currentProps.onContextMenuItemPress({ nativeEvent: { itemText: "批注", selection: { start: 0, end: 1 }, text: "同" } });
    assert.deepEqual(selected, [
      { start: 0, end: 1, quote: "同" },
      { start: 12, end: 13, quote: "同" },
    ]);
  } finally { handle?.cleanup(); }
});

test("R256-r2-MF08 R208 A/B 对比脚本恢复由权威 fixture 原文计算的精确复制字符数断言（251），不再允许 >200 静默截断", () => {
  const source = readFileSync(resolve("tests/r208-web-strip-compare-browser.mjs"), "utf8");
  assert.equal(/copiedShell\.chars\s*>\s*200/.test(source), false, "lenient >200 assertion must be removed");
  assert.match(source, /expectedCopyChars:\s*original\.selectedTextLength/);
  assert.match(source, /assert\.equal\(results\.originalVsShell\.copiedShell\.chars,\s*results\.originalVsShell\.expectedCopyChars/);
  assert.match(source, /assert\.equal\(results\.originalVsShell\.expectedCopyChars,\s*251\b/);
});
