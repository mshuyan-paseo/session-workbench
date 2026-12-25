import React from 'react';

// 派单 106-A：浏览器 / 原生两套真实 E2E 共用的官方 <Markdown> 块级渲染替身。
// 忠实官方 Markdown 的最小块级/行内语义（CommonMark 子集，与极简排版规范对齐）：
//  · #{1,6} 小标题 → 独立块级标题（加粗、字号随级别递减）；
//  · - / * / 1. 列表项 → 独立块级列表项（圆点/序号 + 内容）；
//  · ``` 围栏代码块 → 独立 pre>code（保留换行，长行/长 URL 在容器内断行，不横向溢出）；
//  · 空行 → 板块间距块；其余连续行 → 段落（单个换行渲染为换行而非空格）；
//  · **加粗** / `行内代码` / [文字](https://…) / 裸 https://… → strong/code/a（标记不再字面输出）。
// 无任何标记的纯文本逐字原样输出（textContent 与原文完全一致），
// 保证 chat-annotations 纯文本消息的选区/引用/高亮用例零回归。
// R122：行内代码、代码块、链接与长 URL 均声明 minWidth:0/overflowWrap:anywhere，
// 供问答面板在 440px 弹层与 320/390px 底抽屉中验证真实 Markdown 渲染与零横向溢出。
// 注意：本模块只负责块级/行内渲染；data-markdown="true" 包装与原生私有选区
// attach 钩子由各自宿主的 Markdown 替身保留（native-ui.mjs 的 attach 绝不在此改动）。

const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';
const INLINE_CODE_STYLE = {
  fontFamily: MONO_FONT, fontSize: '0.92em', padding: '1px 4px', borderRadius: 4,
  backgroundColor: 'rgba(127,127,127,0.16)', overflowWrap: 'anywhere', wordBreak: 'break-word',
};
const LINK_STYLE = {
  color: 'inherit', textDecoration: 'underline', overflowWrap: 'anywhere', wordBreak: 'break-word',
};

function inlineNodes(text, keyPrefix) {
  const input = String(text ?? '');
  const out = [];
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)|https?:\/\/[^\s<]+)/g;
  let last = 0;
  let match;
  let index = 0;
  while ((match = re.exec(input)) !== null) {
    if (match.index > last) out.push(input.slice(last, match.index));
    const token = match[0];
    const key = `${keyPrefix}-i${index++}`;
    if (token.startsWith('`') && token.endsWith('`') && token.length >= 2) {
      out.push(<code key={key} data-md-inline="code" style={INLINE_CODE_STYLE}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith('**') && token.endsWith('**') && token.length >= 4) {
      out.push(<strong key={key} data-md-inline="bold" style={{ fontWeight: 700 }}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('[')) {
      const link = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(token);
      if (link) {
        out.push(<a key={key} href={link[2]} target="_blank" rel="noreferrer" data-md-inline="link" style={LINK_STYLE}>{inlineNodes(link[1], key)}</a>);
      } else {
        out.push(token);
      }
    } else {
      // 裸 URL：尾随标点保留在链接外，避免把句号/右括号吞进 href。
      const href = token.replace(/[),.;!?，。；！？]+$/u, '');
      const trail = token.slice(href.length);
      out.push(<a key={key} href={href} target="_blank" rel="noreferrer" data-md-inline="link" style={LINK_STYLE}>{href}</a>);
      if (trail) out.push(trail);
    }
    last = match.index + token.length;
  }
  if (last < input.length) out.push(input.slice(last));
  return out;
}

const HEADING_SIZE = { 1: '1.5em', 2: '1.3em', 3: '1.17em', 4: '1.05em', 5: '1em', 6: '1em' };

export function renderMarkdownBlocks(text) {
  const lines = String(text ?? '').split('\n');
  const blocks = [];
  let paragraph = [];
  const flush = () => {
    if (paragraph.length) { blocks.push({ kind: 'p', lines: paragraph }); paragraph = []; }
  };
  let fence = null;
  for (const line of lines) {
    if (fence) {
      if (/^\s*```/.test(line)) {
        blocks.push({ kind: 'code', lang: fence.lang, text: fence.lines.join('\n') });
        fence = null;
      } else {
        fence.lines.push(line);
      }
      continue;
    }
    if (/^\s*```/.test(line)) {
      flush();
      fence = { lang: line.trim().slice(3).trim(), lines: [] };
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const item = /^(?:[-*]|(\d+)[.)])\s+(.*)$/.exec(line);
    if (heading) { flush(); blocks.push({ kind: 'h', level: heading[1].length, text: heading[2] }); }
    else if (item) { flush(); blocks.push({ kind: 'li', marker: item[1] ? `${item[1]}.` : '•', text: item[2] }); }
    else if (line.trim() === '') { flush(); blocks.push({ kind: 'gap' }); }
    else paragraph.push(line);
  }
  if (fence) { flush(); blocks.push({ kind: 'code', lang: fence.lang, text: fence.lines.join('\n') }); }
  flush();
  return blocks.map((block, index) => {
    const key = `md-${index}`;
    if (block.kind === 'h') {
      return <div key={key} data-md-block="heading" data-md-level={block.level} style={{ fontWeight: 700, fontSize: HEADING_SIZE[block.level], lineHeight: 1.35, margin: '6px 0 2px', minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{inlineNodes(block.text, key)}</div>;
    }
    if (block.kind === 'li') {
      return <div key={key} data-md-block="list-item" style={{ display: 'flex', flexDirection: 'row', gap: 6, margin: '2px 0', minWidth: 0, maxWidth: '100%' }}><span aria-hidden="true" style={{ flexShrink: 0 }}>{block.marker}</span><div style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{inlineNodes(block.text, key)}</div></div>;
    }
    if (block.kind === 'code') {
      return <pre key={key} data-md-block="code" data-md-lang={block.lang || undefined} style={{ margin: '6px 0', padding: 10, borderRadius: 8, backgroundColor: 'rgba(127,127,127,0.14)', color: 'inherit', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word', maxWidth: '100%', minWidth: 0, boxSizing: 'border-box', fontFamily: MONO_FONT, fontSize: '0.9em', lineHeight: 1.55, overflow: 'hidden' }}><code style={{ display: 'block', maxWidth: '100%', minWidth: 0, fontFamily: 'inherit', fontSize: 'inherit', whiteSpace: 'inherit', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{block.text}</code></pre>;
    }
    if (block.kind === 'gap') {
      return <div key={key} data-md-block="gap" style={{ height: 8, flexShrink: 0 }} />;
    }
    const children = [];
    block.lines.forEach((line, lineIndex) => {
      if (lineIndex > 0) children.push(<br key={`${key}-br${lineIndex}`} />);
      children.push(...inlineNodes(line, `${key}-l${lineIndex}`));
    });
    return <div key={key} data-md-block="paragraph" style={{ margin: '2px 0', minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{children}</div>;
  });
}
