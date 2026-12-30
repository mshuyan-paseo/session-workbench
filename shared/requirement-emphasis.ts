/**
 * R248：需求标题 / 完成标准 / 最新进展的轻量关键词强调解析（零依赖，服务端、Web、iOS/Android 共用）。
 *
 * 唯一支持的标记是成对的 `**关键词**`：
 *  - 仅当两对 `**` 之间的内容 `inner.trim().length > 0` 且不含换行（\n / \r）时解析为高亮片段，
 *    高亮片段保留 inner 原文（含首尾空格），普通片段按原顺序保留；
 *  - 未闭合的孤立 `**`、空 `****`、纯空白 `**  **`、内含换行的 `**a\nb**` 一律安全降级为字面文本，
 *    不丢字、不抛错、不猜测 Markdown 的其它语法；
 *  - 相邻普通片段天然落在同一段 `text.slice(plainStart, ...)` 中自动合并，不产生碎裂节点；
 *  - 指针 i 只向前移动：命中成对标记后直接跳到闭合标记之后；非法/空对同样跳过这一对闭合标记，
 *    因此每段字符最多被扫描常数次，严格 O(N) 线性，重复的 `**x ` 或 `** ` 压力输入不会回溯或卡死。
 */
export interface RequirementEmphasisSegment {
  readonly text: string;
  readonly highlighted: boolean;
}

const STAR = 42; // "*"

/**
 * 把带可选 `**关键词**` 标记的原文本解析为展示片段序列。永不抛错，永不丢字：
 * 合法高亮仅移除成对的 4 个标记字符，其余所有字符都按原顺序进入某个片段。
 */
export function parseRequirementEmphasis(text: string): RequirementEmphasisSegment[] {
  if (text.length === 0) return [];
  const segments: RequirementEmphasisSegment[] = [];
  const length = text.length;
  let plainStart = 0;
  let i = 0;
  while (i < length - 1) {
    if (text.charCodeAt(i) !== STAR || text.charCodeAt(i + 1) !== STAR) {
      i += 1;
      continue;
    }
    const close = text.indexOf("**", i + 2);
    if (close === -1) break; // 余下全部是未闭合字面文本
    const inner = text.slice(i + 2, close);
    const valid = inner.trim().length > 0
      && inner.indexOf("\n") === -1 && inner.indexOf("\r") === -1
      && inner.indexOf("\u2028") === -1 && inner.indexOf("\u2029") === -1;
    if (valid) {
      if (i > plainStart) segments.push({ text: text.slice(plainStart, i), highlighted: false });
      segments.push({ text: inner, highlighted: true });
      i = close + 2;
      plainStart = i; // 下一段普通文本从闭合标记之后开始；与上一段普通片段自动合并
      continue;
    }
    // 空 / 纯空白 / 跨行等非法标记：与中间内容一起原样留在普通片段里，跳过闭合标记继续向后扫描。
    i = close + 2;
  }
  if (length > plainStart) segments.push({ text: text.slice(plainStart), highlighted: false });
  return segments;
}

/**
 * 展示纯文本 / 摘要 / 无障碍名称的唯一真源：严格由 parseRequirementEmphasis 拼接，
 * 成对标记被去除且绝不残留 `**` 源码；未闭合/非法标记按字面保留，与可见文本 100% 一致。
 */
export function stripRequirementEmphasis(text: string): string {
  return parseRequirementEmphasis(text).map(segment => segment.text).join("");
}
