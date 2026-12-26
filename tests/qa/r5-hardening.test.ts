import { test } from "node:test";
import assert from "node:assert/strict";
import { renderArchivedTopic } from "../../server/qa/render.ts";

function renderAssistant(text: string) {
  const now = Date.now();
  const topic: any = {
    version: 1, agentId: "a1", topicId: "qa-1", allTurnIds: ["t-cm"], updatedAt: now,
    rounds: [{ turnId: "t-cm", producedAt: now, user: [{ text: "CommonMark 边界" }], assistant: [{ text }], hasRealUser: true }],
  };
  return renderArchivedTopic(topic, undefined).rounds[0]!.blocks.filter((b: any) => b.kind === "text").map((b: any) => b.text).join("\n");
}

test("R145-r5 D11 CommonMark §6.3 括号式链接 title：单层/嵌套平衡括号远程图全部识别净化，引号与尖括号/折行/嵌套 alt 保持", () => {
  for (const title of ["(a title)", "(a (nested) title)", "(outer (mid (deep)) end)"]) {
    const raw = `前缀 ![x](https://evil.example/paren.png ${title}) 后缀真实文字`;
    const out = renderAssistant(raw);
    assert.equal(out.includes("paren.png"), false, `括号 title ${title} 远程图不得泄漏 URL`);
    assert.equal(out.includes("![x]"), false, `括号 title ${title} 不得保留原始 Markdown 图片语法`);
    assert.ok(out.includes("[图片：x]"), `括号 title ${title} 应降级为安全占位: ${out}`);
    assert.ok(out.includes("前缀") && out.includes("后缀真实文字"), "真实前后文字保留");
  }
  // 干扰负例：未闭合/不平衡的括号 title 不是合法图片语法；真实出现的合法平衡 title 仍必须净化
  const quoted = renderAssistant(`![q](https://evil.example/dq.png "double (title)") ![s](https://evil.example/sq.png 'single title')`);
  assert.equal(quoted.includes("dq.png") || quoted.includes("sq.png"), false, "双/单引号 title 仍净化");
  assert.ok(quoted.includes("[图片：q]") && quoted.includes("[图片：s]"));
  const mixed = renderAssistant("![多层 [nested [alt]]]( \n <https://evil.example/mix.png> \n (括号 title (inner)) )");
  assert.equal(mixed.includes("mix.png"), false, "折行 + 尖括号 URL + 多层嵌套 alt + 括号 title 组合仍净化");
  assert.equal(mixed.includes("![多层"), false);
  assert.ok(mixed.includes("[图片：多层 nested alt]") || mixed.includes("[图片：多层 [nested [alt]]]"), "嵌套 alt 可读保留");
  const now = Date.now();
  const localRendered = renderArchivedTopic({
    version: 1, agentId: "a1", topicId: "qa-1", allTurnIds: ["t-local"], updatedAt: now,
    rounds: [{ turnId: "t-local", producedAt: now, user: [{ text: "本地图" }], assistant: [{ text: "![本地图](file:///C:/tmp/allowed-title.png (local title))" }], hasRealUser: true }],
  } as any, undefined);
  const localImage = localRendered.rounds[0]!.blocks.find((b: any) => b.kind === "image") as any;
  assert.equal(localImage?.alt, "本地图", "本地安全图也按合法括号 title 解析为 image 块（不降级为危险原文）");
  assert.equal(JSON.stringify(localRendered.rounds).includes("allowed-title.png"), false, "客户端展示 rounds 块不泄漏本地路径（路径仅留服务端私有 imageSources）");
});

test("R145-r5 D11 转义反引号不开启 inline code：奇数反斜杠后 <img>/远程图仍净化，偶数反斜杠后 code span 原文保真", () => {
  const escapedImg = "\\`<img src=x onerror=alert(1)>\\`";
  const outImg = renderAssistant(escapedImg);
  assert.equal(outImg.includes("<img"), false, "被转义反引号包裹的 <img> 不得当代码保护而透传");
  assert.equal(outImg.includes("onerror"), false);
  assert.ok(outImg.includes("[图片："), "危险 img 应替换为安全占位");
  const escapedRemote = "\\`![远程转义反引号](https://evil.example/bt-remote.png)\\` 尾随文字";
  const outRemote = renderAssistant(escapedRemote);
  assert.equal(outRemote.includes("bt-remote.png"), false, "被转义反引号包裹的远程 Markdown 图仍必须净化");
  assert.equal(outRemote.includes("![远程转义反引号]"), false);
  assert.ok(outRemote.includes("[图片：远程转义反引号]"));
  assert.ok(outRemote.includes("尾随文字"));

  // 偶数个反斜杠：反引号正常开启 inline code，其中原文逐字保真且不被 HTML/图片净化
  const evenSpan = "\\\\`<svg onload=alert(9)></svg> ![code [x]](https://evil.example/even-code.png)`";
  const outEven = renderAssistant(`前缀 ${evenSpan} 后缀`);
  assert.ok(outEven.includes("<svg onload=alert(9)></svg>"), "偶数反斜杠的 inline code 内 SVG 原文保真");
  assert.ok(outEven.includes("![code [x]](https://evil.example/even-code.png)"), "偶数反斜杠的 inline code 内 Markdown 图原文保真");
  assert.ok(outEven.includes(evenSpan), "整个偶数反斜杠 inline code span 原文逐字保留");
  // 三反斜杠：前两转义为字面反斜杠，第三个转义反引号仍为奇数 → 不开启 code span，后文净化
  const triple = "\\\\\\`<img src=x onerror=alert(3)>\`";
  const outTriple = renderAssistant(triple);
  assert.equal(outTriple.includes("<img"), false, "三反斜杠后的反引号仍被转义，不得开启 inline code");
  assert.ok(outTriple.includes("[图片："));
});

test("R145-r5 D11 CommonMark §4.5 围栏 info string：反引号围栏 info 含 ` 不开启代码块危险正文全净化；波浪线与合法反引号围栏保真", () => {
  const badDoc = "```txt`bad\n<img src=x onerror=alert(1)>\n![远程坏围栏](https://evil.example/invalid-fence.png)\n尾随真实文字";
  const badOut = renderAssistant(badDoc);
  assert.equal(badOut.includes("<img"), false, "非法反引号 info 围栏不得开启代码块保护 <img>");
  assert.equal(badOut.includes("onerror"), false);
  assert.equal(badOut.includes("invalid-fence.png"), false, "非法围栏后的远程 Markdown 图必须净化");
  assert.equal(badOut.includes("![远程坏围栏]"), false);
  assert.ok(badOut.includes("[图片：远程坏围栏]"));
  assert.ok(badOut.includes("尾随真实文字"));

  // 四反引号同样：info string 含反引号（含单个）非法，不开启围栏
  const fourBad = "````lang`bad\n<img src=x onerror=alert(2)>\n![四反引号坏围栏](https://evil.example/four-bad.png)";
  const fourOut = renderAssistant(fourBad);
  assert.equal(fourOut.includes("<img"), false);
  assert.equal(fourOut.includes("four-bad.png"), false);
  assert.ok(fourOut.includes("[图片：四反引号坏围栏]"));

  // 波浪线围栏 info string 允许反引号：合法代码块原文保真，围栏外后续危险内容净化
  const tildeCode = "~~~txt`allowed\n<img src=https://example.com/tilde-inside.png>\n~~~";
  const tildeDoc = `${tildeCode}\n<img src=x onerror=alert(4)>\n![远程波浪后](https://evil.example/after-tilde.png)`;
  const tildeOut = renderAssistant(tildeDoc);
  assert.ok(tildeOut.includes(tildeCode), "波浪线围栏含反引号 info 仍合法，代码块原文逐字保真");
  const tildeProse = tildeOut.replace(tildeCode, "");
  assert.equal(tildeProse.includes("<img"), false);
  assert.equal(tildeProse.includes("after-tilde.png"), false);
  assert.ok(tildeProse.includes("[图片：远程波浪后]"));

  // 合法反引号围栏 ```ts（info 无任何反引号）仍正常开启并保真其中原文，围栏外净化
  const validCode = "```ts\n<img src=https://example.com/valid-inside.png>\n![inside](https://example.com/valid-inside-markdown.png)\n```";
  const validDoc = `${validCode}\n<img src=x onerror=alert(5)>\n![远程合法围栏后](https://evil.example/after-valid.png)`;
  const validOut = renderAssistant(validDoc);
  assert.ok(validOut.includes(validCode), "合法 ```ts 围栏代码块原文逐字保真（含内部 img/Markdown 图语法）");
  const validProse = validOut.replace(validCode, "");
  assert.equal(validProse.includes("<img"), false);
  assert.equal(validProse.includes("after-valid.png"), false);
  assert.ok(validProse.includes("[图片：远程合法围栏后]"));
});
