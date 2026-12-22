/**
 * Wiring lock (dispatch 139 extension): every user-facing error display exit in the
 * client must go through the display funnel `formatDisplayError` (shared/sanitize.ts).
 * A future `toast.error(err.message)` / `setError(sanitizeError(e))` / raw `.textContent`
 * that bypasses the funnel turns this test RED. sanitizeText/sanitizeError remain the
 * body/log funnel (they keep functional paths) and must NOT be used for display.
 *
 * Deterministic static scan of client/ — no renderer, no host.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(p);
  }
  return out;
}
const clientDir = join(process.cwd(), "client");
const files = walk(clientDir);

function callArg(src: string, openParen: number): string {
  let depth = 0;
  for (let i = openParen; i < src.length; i += 1) {
    if (src[i] === "(") depth += 1;
    else if (src[i] === ")") { depth -= 1; if (depth === 0) return src.slice(openParen + 1, i).trim(); }
  }
  return src.slice(openParen + 1).trim();
}
function assignRhs(src: string, afterEq: number): string {
  const semi = src.indexOf(";", afterEq);
  return src.slice(afterEq, semi < 0 ? src.length : semi).trim();
}
function lineOf(src: string, index: number): number {
  return src.slice(0, index).split("\n").length;
}
function isPureChineseLiteral(arg: string): boolean {
  return /^["'`]/.test(arg) && /[\u4e00-\u9fff]/.test(arg) && !/\$\{/.test(arg);
}
function isEmptyClear(arg: string): boolean {
  const t = arg.trim();
  return /^(['"`])\1$/.test(t) || t === "null" || t === "undefined";
}
function funneled(arg: string): boolean {
  if (isEmptyClear(arg)) return true; // clearing an error to '' is not a display bypass
  if (isPureChineseLiteral(arg)) return true;
  return /formatDisplayError\s*\(/.test(arg);
}

test("wiring: every client error-display exit uses formatDisplayError (no raw/body-funnel bypass)", () => {
  const violations: string[] = [];
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    // Call sinks: toast.error(, toast.notify(, setError(
    const callRe = /(?:toast\.error|toast\.notify|setError)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = callRe.exec(src)) !== null) {
      const arg = callArg(src, m.index + m[0].length - 1);
      if (!funneled(arg)) violations.push(`${file}:${lineOf(src, m.index)} ${m[0]}${arg.slice(0, 70)}`);
    }
    // Assignment sinks: this.error = and the error element's error.textContent =
    // (NOT style/label/quote textContent, which are not error display).
    const assignRe = /(?:this\.error|\berror\.textContent)\s*=\s*/g;
    while ((m = assignRe.exec(src)) !== null) {
      const rhs = assignRhs(src, m.index + m[0].length);
      if (!funneled(rhs)) violations.push(`${file}:${lineOf(src, m.index)} ${m[0]}${rhs.slice(0, 70)}`);
    }
  }
  assert.deepEqual(violations, [], `error-display exits bypass formatDisplayError:\n${violations.join("\n")}`);
});

test("wiring: display sinks never use the body/log funnel sanitizeError/sanitizeText", () => {
  const violations: string[] = [];
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    const re = /(?:toast\.error|toast\.notify|setError|this\.error\s*=|\berror\.textContent\s*=)[^;\n]*sanitize(?:Error|Text)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) violations.push(`${file}:${lineOf(src, m.index)} ${m[0].slice(0, 80)}`);
  }
  assert.deepEqual(violations, [], `display exits must not use sanitizeError/sanitizeText (no path redaction):\n${violations.join("\n")}`);
});
