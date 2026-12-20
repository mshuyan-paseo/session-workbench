import React from 'react';

// 派单 106-A：浏览器 / 原生两套真实 E2E 共用的官方 <Markdown> 块级渲染替身。
// 忠实官方 Markdown 的最小块级语义（CommonMark 子集，与极简排版规范对齐）：
//  · #{1,6} 小标题 → 独立块级标题（加粗、字号随级别递减）；
//  · - 列表项 → 独立块级列表项（圆点符号 + 内容）；
//  · 空行 → 板块间距块；其余连续行 → 段落（单个换行渲染为换行而非空格）；
//  · **加粗** → 行内 strong（标记本身不再字面输出）。
// 无任何标记的纯文本逐字原样输出（textContent 与原文完全一致），
// 保证 chat-annotations 纯文本消息的选区/引用/高亮用例零回归。
// 注意：本模块只负责块级/行内渲染；data-markdown="true" 包装与原生私有选区
// attach 钩子由各自宿主的 Markdown 替身保留（native-ui.mjs 的 attach 绝不在此改动）。

function inlineNodes(text, keyPrefix) {
  const out = [];
  const re = /\*\*([^*]+)\*\*/g;
  let last = 0;
  let match;
  let index = 0;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) out.push(text.slice(last, match.index));
    out.push(<strong key={`${keyPrefix}-b${index++}`}>{match[1]}</strong>);
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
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
  for (const line of lines) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const item = /^-\s+(.*)$/.exec(line);
    if (heading) { flush(); blocks.push({ kind: 'h', level: heading[1].length, text: heading[2] }); }
    else if (item) { flush(); blocks.push({ kind: 'li', text: item[1] }); }
    else if (line.trim() === '') { flush(); blocks.push({ kind: 'gap' }); }
    else paragraph.push(line);
  }
  flush();
  return blocks.map((block, index) => {
    const key = `md-${index}`;
    if (block.kind === 'h') {
      return <div key={key} data-md-block="heading" data-md-level={block.level} style={{ fontWeight: 700, fontSize: HEADING_SIZE[block.level], margin: '4px 0' }}>{inlineNodes(block.text, key)}</div>;
    }
    if (block.kind === 'li') {
      return <div key={key} data-md-block="list-item" style={{ display: 'flex', flexDirection: 'row', gap: 6, margin: '2px 0' }}><span aria-hidden="true">•</span><div style={{ flex: 1 }}>{inlineNodes(block.text, key)}</div></div>;
    }
    if (block.kind === 'gap') {
      return <div key={key} data-md-block="gap" style={{ height: 8, flexShrink: 0 }} />;
    }
    const children = [];
    block.lines.forEach((line, lineIndex) => {
      if (lineIndex > 0) children.push(<br key={`${key}-br${lineIndex}`} />);
      children.push(...inlineNodes(line, `${key}-l${lineIndex}`));
    });
    return <div key={key} data-md-block="paragraph" style={{ margin: '2px 0' }}>{children}</div>;
  });
}
