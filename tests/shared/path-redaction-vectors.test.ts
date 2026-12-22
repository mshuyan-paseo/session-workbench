/**
 * Unified path-redaction acceptance vectors (dispatch 139 supplement).
 * The 20 synthetic samples live IN this repo (tests/shared/path-redaction-vectors.json)
 * — no runtime reference to any file outside the repo. Per vector: base
 * mustNotContain/mustContain/idempotent/cap, plus a long-prefix variant sized so the
 * path crosses this repo's truncation boundary (redaction precedes truncation, no
 * fragment leaks). Full-width punctuation (，。；：！？、) is a HARD path boundary.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { formatDisplayError, SANITIZE_MAX_LENGTH } from "../../shared/sanitize.ts";

const CAP = SANITIZE_MAX_LENGTH;
const funnel = (s: string) => formatDisplayError(s);
const vectors = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "path-redaction-vectors.json"), "utf8")).vectors;

const PATH_START = /(?:[A-Za-z]:[\\/]|\\\\|file:\/\/|(?<![\/:\w])\/[A-Za-z0-9])/;
function pathOffset(input: string): number {
  const m = PATH_START.exec(input);
  return m ? m.index : -1;
}
function longPrefix(input: string): string {
  const off = pathOffset(input);
  const len = off >= 0 ? Math.max(0, CAP - 6 - off) : CAP;
  return "x".repeat(len) + (off >= 0 ? " " : "");
}

for (const v of vectors) {
  test(`path-vector ${v.id}: base mustNotContain/mustContain/idempotent`, () => {
    const out = funnel(v.input);
    for (const f of v.mustNotContain) assert.ok(!out.includes(f), `${v.id}: must not contain ${f}: ${out}`);
    for (const c of v.mustContain) assert.ok(out.includes(c), `${v.id}: must contain ${c}: ${out}`);
    assert.equal(funnel(out), out, `${v.id}: idempotent`);
    assert.ok(out.length <= CAP, `${v.id}: capped (${out.length})`);
  });

  test(`path-vector ${v.id}: long prefix crosses the ${CAP}-char boundary, no fragment leaks`, () => {
    const out = funnel(longPrefix(v.input) + v.input);
    for (const f of v.mustNotContain) assert.ok(!out.includes(f), `${v.id}: long must not contain ${f}: ${out}`);
    assert.ok(out.length <= CAP, `${v.id}: long capped (${out.length})`);
    assert.equal(funnel(out), out, `${v.id}: long idempotent`);
  });
}

// Static anchors with literal names (bindable in REQUIREMENTS.md); the dynamic loop
// above covers all 20 vectors, these pin the two key rules explicitly.
test("path-redaction anchor: full-width punctuation hard boundary keeps guidance (win-cjk-guidance)", () => {
  const out = funnel("无法读取 E:\\私有目录\\a.txt，请检查权限后重试");
  assert.ok(!out.includes("私有目录") && !out.includes("a.txt"), out);
  assert.ok(out.includes("无法读取") && out.includes("请检查权限后重试"), out);
  assert.equal(funnel(out), out);
});

test("path-redaction anchor: long prefix crosses the cap boundary with no fragment (win-unquoted-space)", () => {
  const input = "failed reading C:\\Users\\bob smith\\My Docs\\a.txt now";
  const out = funnel(longPrefix(input) + input);
  for (const f of ["bob", "smith", "My Docs", "a.txt"]) assert.ok(!out.includes(f), out);
  assert.ok(out.length <= CAP, `capped: ${out.length}`);
  assert.equal(funnel(out), out);
});
