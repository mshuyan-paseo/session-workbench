/**
 * Minimal CommonMark backtick-fence walker shared by the regression tests.
 * It classifies every line of a submission as inside or outside a fenced code
 * block so tests can assert structural isolation, not just substring presence:
 * - an opening fence is a run of >= 3 backticks (<= 3 leading spaces) whose
 *   info string contains no backtick;
 * - a closing fence is a run of >= opening-length backticks with nothing else
 *   on the line; while a block is open, any other line is plain content.
 */
export type FenceAnalysis = {
  /** Lines belonging to a fenced block, including its opening/closing fence lines. */
  inside: string[];
  /** Lines outside every fenced block. */
  outside: string[];
  /** True when a fence was opened but never closed. */
  unclosed: boolean;
  /** Number of fenced blocks opened and closed. */
  blocks: number;
};

export function analyzeFences(text: string): FenceAnalysis {
  const inside: string[] = [];
  const outside: string[] = [];
  let openLength: number | null = null;
  let blocks = 0;
  for (const line of text.split('\n')) {
    const stripped = line.replace(/^ {0,3}/, '');
    if (openLength === null) {
      const open = /^(`{3,})([^`]*)$/.exec(stripped);
      if (open) {
        openLength = open[1].length;
        inside.push(line);
        continue;
      }
      outside.push(line);
    } else {
      inside.push(line);
      const close = /^(`{3,})[ \t]*$/.exec(stripped);
      if (close && close[1].length >= openLength) {
        openLength = null;
        blocks++;
      }
    }
  }
  return { inside, outside, unclosed: openLength !== null, blocks };
}
