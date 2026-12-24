/**
 * Unified path-redaction acceptance vectors (dispatch 139 supplement; dispatch 145 refresh; 228-M refresh).
 * The fixture `tests/shared/path-redaction-vectors.json` is the shared master vector set
 * synchronized byte-for-byte by scripts/sync-gates.mjs (487 vectors: original 20 + audit-142
 * findings + rework samples + later master additions through d228m-* PEM private-key blocks). It documents the shared module `shared/private-text-redaction.ts`
 * with per-vector optional `options`; the loop below mirrors the master selftest contract
 * (base redactPrivateText(input, options): mustNotContain absent, mustContain present, idempotent;
 * plus this repo's 200-char cap applied AFTER redaction). Repo-specific display behavior of
 * formatDisplayError (fs code mapping, Chinese prefix, full-width punctuation boundary, cap) is
 * pinned by the static anchors below and tests/shared/display-funnel.test.ts.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { redactPrivateText } from "../../shared/private-text-redaction.ts";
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
  // Always separate filler prose from the sample so CLI-style `--flag value` tokens stay token-aligned.
  // Dispatch 215-B: the 213-M vectors assert that email/non-email samples never fall through to the
  // credential placeholder; filler itself must therefore be ordinary prose (no >=32-char run) so
  // only the sample decides whether `[REDACTED]` may appear.
  return "pad ".repeat(Math.ceil(len / 4)).slice(0, len) + " ";
}

// 228-M：母版当前为 487 条（含 d228m-* PEM 整块脱敏与证书/公钥保留对照）；只允许随母版同步增补，绝不允许变短。
assert.ok(Array.isArray(vectors) && vectors.length >= 487, `shared vectors fixture too short: ${vectors?.length}`);

for (const v of vectors) {
  const opts = v.options ?? {};
  test(`path-vector ${v.id}: base mustNotContain/mustContain/idempotent`, () => {
    const out = redactPrivateText(v.input, opts);
    for (const f of v.mustNotContain) assert.ok(!out.includes(f), `${v.id}: must not contain ${f}: ${out}`);
    for (const c of v.mustContain) assert.ok(out.includes(c), `${v.id}: must contain ${c}: ${out}`);
    assert.equal(redactPrivateText(out, opts), out, `${v.id}: idempotent`);
    // Repo cap 200 applies strictly after redaction and stays idempotent.
    const capped = redactPrivateText(v.input, { ...opts, maxLength: CAP });
    assert.ok(capped.length <= CAP, `${v.id}: capped (${capped.length})`);
    for (const f of v.mustNotContain) assert.ok(!capped.includes(f), `${v.id}: capped must not contain ${f}: ${capped}`);
    assert.equal(redactPrivateText(capped, { ...opts, maxLength: CAP }), capped, `${v.id}: capped idempotent`);
  });

  test(`path-vector ${v.id}: long prefix crosses the ${CAP}-char boundary, no fragment leaks`, () => {
    const out = redactPrivateText(longPrefix(v.input) + v.input, { ...opts, maxLength: CAP });
    for (const f of v.mustNotContain) assert.ok(!out.includes(f), `${v.id}: long must not contain ${f}: ${out}`);
    assert.ok(out.length <= CAP, `${v.id}: long capped (${out.length})`);
    assert.equal(redactPrivateText(out, { ...opts, maxLength: CAP }), out, `${v.id}: long idempotent`);
    assert.equal(redactPrivateText(out, opts), out, `${v.id}: long idempotent without cap`);
  });
}

// Static anchors with literal names (bindable in REQUIREMENTS.md); the dynamic loop
// above covers all 487 shared vectors, these pin the two key rules explicitly for this repo's UI funnel.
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
