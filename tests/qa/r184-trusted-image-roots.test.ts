import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQaHarness, userEntry, assistantEntry, markToolEntry } from "./helpers.ts";
import * as imageModule from "../../server/qa/images.ts";
const { readSafeRasterImage, trustedQaImageRoots } = imageModule;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x52, 0x38, 0x34, 0x18, 0x34]);
const SECRET_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x53, 0x45, 0x43, 0x52, 0x45, 0x54]);

test("R184-n 图片信任根：cwd + ~/.gemini/antigravity-cli/brain/~/.paseo/~/.dsh 放行且只读回原字节；白名单外/穿越/符号链接逃逸全部 NOT_ALLOWED", async () => {
  const base = mkdtempSync(join(tmpdir(), "sw-r184-trusted-img-"));
  try {
    const home = join(base, "home");
    const cwd = join(base, "cwd");
    const brain = join(home, ".gemini", "antigravity-cli", "brain", "conv-r184");
    const paseoShots = join(home, ".paseo", "shots");
    const dshShots = join(home, ".dsh", "artifacts");
    const secrets = join(base, "secrets");
    for (const dir of [home, cwd, brain, paseoShots, dshShots, secrets]) mkdirSync(dir, { recursive: true });
    const preview = join(brain, "preview.png");
    const paseoImage = join(paseoShots, "shot.jpg");
    const dshImage = join(dshShots, "design.webp");
    const secret = join(secrets, "private.png");
    writeFileSync(preview, PNG);
    writeFileSync(paseoImage, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    writeFileSync(dshImage, Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x1a, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(14)]));
    writeFileSync(secret, SECRET_PNG);
    writeFileSync(join(brain, "fake.png"), Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>"));
    writeFileSync(join(brain, "bmp.png"), Buffer.from([0x42, 0x4d, 0x00, 0x00]));
    let escapeReady = false;
    try { symlinkSync(secrets, join(brain, "escape-link"), "junction"); escapeReady = true; } catch { /* environment without symlink privilege */ }
    let danglingFileReady = false;
    try { symlinkSync(join(secrets, "not-created.png"), join(brain, "dangling.png"), "file"); danglingFileReady = true; } catch { /* optional platform support */ }
    let danglingDirReady = false;
    try { symlinkSync(join(base, "not-created-outside"), join(brain, "dangling-dir"), "junction"); danglingDirReady = true; } catch { /* optional platform support */ }

    const roots = trustedQaImageRoots(cwd, home);
    assert.deepEqual(roots, [cwd, join(home, ".gemini", "antigravity-cli", "brain"), join(home, ".paseo"), join(home, ".dsh")]);
    const allowed = await readSafeRasterImage({ path: preview, roots });
    assert.equal(allowed.ok, true, `Antigravity brain artifact must be readable through trusted roots: ${JSON.stringify(allowed)}`);
    if (allowed.ok) {
      assert.equal(allowed.mime, "image/png");
      assert.equal(allowed.base64, PNG.toString("base64"), "exact original artifact bytes returned");
      assert.equal(allowed.base64.includes("preview.png"), false, "no path leaks in payload");
    }
    const paseoOk = await readSafeRasterImage({ path: paseoImage, roots });
    assert.equal(paseoOk.ok, true, JSON.stringify(paseoOk));
    if (paseoOk.ok) assert.equal(paseoOk.mime, "image/jpeg");
    const dshOk = await readSafeRasterImage({ path: dshImage, roots });
    assert.equal(dshOk.ok, true, JSON.stringify(dshOk));
    if (dshOk.ok) assert.equal(dshOk.mime, "image/webp");

    // Backward-compatible single root remains strict: cwd root does not grant artifact directories.
    const cwdOnly = await readSafeRasterImage({ path: preview, root: cwd });
    assert.deepEqual(cwdOnly, { ok: false, code: "NOT_ALLOWED" });
    // Whitelist-external, traversal, relative and missing-outside paths are all NOT_ALLOWED (no existence oracle).
    for (const forbidden of [
      secret,
      join(brain, "..", "..", "..", "..", "..", "..", "secrets", "private.png"),
      join(home, ".ssh", "id_rsa"),
      "secrets/private.png",
      ...(process.platform === "win32" ? ["C:\\Windows\\win.ini", "/etc/passwd"] : ["/etc/passwd"]),
    ]) {
      const denied = await readSafeRasterImage({ path: forbidden, roots });
      assert.equal(denied.ok, false, `forbidden path must never be read: ${forbidden}`);
      if (!denied.ok) assert.equal(denied.code, "NOT_ALLOWED", `expected NOT_ALLOWED for ${forbidden}, got ${denied.code}`);
    }
    // Real regular image under trusted root but missing sibling inside root still reports NOT_FOUND.
    const missingInside = await readSafeRasterImage({ path: join(brain, "missing.png"), roots });
    assert.deepEqual(missingInside, { ok: false, code: "NOT_FOUND" });
    // Only legal raster magic formats are accepted from trusted roots (SVG/BMP disguised as .png rejected).
    assert.deepEqual(await readSafeRasterImage({ path: join(brain, "fake.png"), roots }), { ok: false, code: "UNSUPPORTED" });
    assert.deepEqual(await readSafeRasterImage({ path: join(brain, "bmp.png"), roots }), { ok: false, code: "UNSUPPORTED" });
    if (escapeReady) {
      const escapedExisting = await readSafeRasterImage({ path: join(brain, "escape-link", "private.png"), roots });
      assert.deepEqual(escapedExisting, { ok: false, code: "NOT_ALLOWED" }, "junction escape to existing secret rejected");
      const escapedMissing = await readSafeRasterImage({ path: join(brain, "escape-link", "does-not-exist.png"), roots });
      assert.deepEqual(escapedMissing, { ok: false, code: "NOT_ALLOWED" }, "junction escape with missing target still rejected");
    }
    if (danglingFileReady) {
      const danglingLeaf = await readSafeRasterImage({ path: join(brain, "dangling.png"), roots });
      assert.deepEqual(danglingLeaf, { ok: false, code: "NOT_ALLOWED" }, "dangling leaf symlink is never reported as a plain missing file");
    }
    if (danglingDirReady) {
      const danglingChild = await readSafeRasterImage({ path: join(brain, "dangling-dir", "ghost.png"), roots });
      assert.deepEqual(danglingChild, { ok: false, code: "NOT_ALLOWED" }, "child under a dangling junction is rejected as escape");
    }
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("R184-o 端到端 imageRead：cwd 外的用户 brain 产物预览成功返回原 PNG；同回合白名单外图片仍 NOT_ALLOWED", async () => {
  const base = mkdtempSync(join(tmpdir(), "sw-r184-e2e-img-"));
  let h: Awaited<ReturnType<typeof createQaHarness>> | null = null;
  try {
    const home = join(base, "home");
    const cwd = join(base, "workspace", "project");
    const brain = join(home, ".gemini", "antigravity-cli", "brain", "design-conv-42");
    const secrets = join(base, "secrets");
    for (const dir of [cwd, brain, secrets]) mkdirSync(dir, { recursive: true });
    const allowedFile = join(brain, "preview.png");
    const forbiddenFile = join(secrets, "private.png");
    writeFileSync(allowedFile, PNG);
    writeFileSync(forbiddenFile, SECRET_PNG);
    h = await createQaHarness({ now: () => 2_520_000_000_000, trustedImageHome: home });
    h.paseo.ensure("a1").cwd = cwd;
    // R235：历史 mark_qa_topic 入栏正控代表长任务运行中（回答可能被后续输出刷走）的会话，补充真实运行态快照。
    h.paseo.ensure("a1").waitingOn = 1;
    h.startTurn("a1", "t-r184-art");
    const marked = await h.requestMark("a1", {});
    assert.equal(marked.ok, true, JSON.stringify(marked));
    h.endTurn("a1");
    const urlOf = (file: string): string => "file:///" + file.replace(/\\/g, "/").replace(/^\//, "");
    const assistantText = [
      "设计图已经生成：",
      "",
      `![Antigravity 预览](${urlOf(allowedFile)})`,
      "",
      "以下是绝不允许被读取的白名单外文件：",
      "",
      `![机密](${urlOf(forbiddenFile)})`,
    ].join("\n");
    h.paseo.setTimeline("a1", [
      userEntry("t-r184-art", 1, "请把设计图发在问答里"),
      markToolEntry("t-r184-art", 2, {}, { callId: "call-mark-t-r184-art" }),
      assistantEntry("t-r184-art", 3, assistantText),
    ]);
    await h.turnAfter("a1", "t-r184-art");
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    const round = got.rounds.find((candidate: any) => candidate.turnId === "t-r184-art");
    assert.ok(round, "archived round rendered by get_topic");
    const imageBlocks = round.blocks.map((block: any, index: number) => ({ block, index })).filter(({ block }: any) => block.kind === "image");
    assert.equal(imageBlocks.length, 2, "both local markdown images render as image blocks");
    let allowedCount = 0;
    let deniedCount = 0;
    for (const { index } of imageBlocks) {
      const image = await h.callImage({ agentId: "a1", topicId: "qa-1", turnId: "t-r184-art", block: index, occurrence: 0, variant: "thumb" });
      if (image.ok) {
        allowedCount += 1;
        assert.equal(image.mime, "image/png");
        assert.equal(image.base64, PNG.toString("base64"), "handler returned exact trusted artifact bytes through default roots");
      } else {
        deniedCount += 1;
        assert.equal(image.code, "NOT_ALLOWED", `outside-whitelist image must remain NOT_ALLOWED: ${JSON.stringify(image)}`);
      }
    }
    assert.equal(allowedCount, 1, "exactly the brain artifact is readable even though it is outside cwd");
    assert.equal(deniedCount, 1, "outside-whitelist secret remains denied");
  } finally {
    if (h) await h.dispose();
    rmSync(base, { recursive: true, force: true });
  }
});
