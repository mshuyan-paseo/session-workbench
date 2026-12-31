import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_IMAGE_BYTES, sniffRasterMime, decodeLocalImageDestination, readSafeRasterImage,
} from "../../server/qa/images.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x1a, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(14)]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const HTML = Buffer.from("<!doctype html><script>alert(1)</script>");
const PDF = Buffer.from("%PDF-1.7\n");

test("R145 图片: 魔数嗅探只认栅格位图（PNG/JPEG/GIF/WebP），拒绝 SVG/HTML/PDF/脚本", () => {
  assert.equal(sniffRasterMime(PNG), "image/png");
  assert.equal(sniffRasterMime(JPEG), "image/jpeg");
  assert.equal(sniffRasterMime(GIF), "image/gif");
  assert.equal(sniffRasterMime(WEBP), "image/webp");
  assert.equal(sniffRasterMime(SVG), null);
  assert.equal(sniffRasterMime(HTML), null);
  assert.equal(sniffRasterMime(PDF), null);
  assert.equal(sniffRasterMime(Buffer.from("RIFF....WAVE")), null);
  assert.equal(MAX_IMAGE_BYTES, 8 * 1024 * 1024, "R257: 单图只读预览上限放宽至 8 MiB");
});

test("R145 图片: URI 解析只接受本机栅格图片路径，拒绝远程/UNC/data/ADS/设备名/非法编码/穿越", () => {
  const okWin = decodeLocalImageDestination("file:///C:/Users/alice/shot.png");
  assert.equal(okWin.ok, true);
  if (okWin.ok) assert.match(okWin.path.replace(/\\/g, "/"), /^[A-Za-z]:\/Users\/alice\/shot\.png$/);
  const okEnc = decodeLocalImageDestination("file:///C%3A/Users/alice/a%20b.jpg");
  assert.equal(okEnc.ok, true);
  if (okEnc.ok) assert.ok(okEnc.path.includes("a b.jpg"), "合法百分号编码解码一次");
  const okRaw = decodeLocalImageDestination("D:\\work\\shots\\x.webp");
  assert.equal(okRaw.ok, true);
  const okPosix = decodeLocalImageDestination("file:///home/alice/a.png");
  assert.equal(okPosix.ok, true);
  const rejects = [
    "https://example.com/a.png", "http://127.0.0.1/a.png", "ssh://host/a.png", "smb://host/share/a.png",
    "data:image/png;base64,AAAA", "javascript:alert(1)", "blob:https://x/y", "ftp://host/a.png",
    "file://attacker/share/a.png", "//attacker/share/a.png", "\\\\attacker\\share\\a.png",
    "C:\\tmp\\a.png:ads", "C:\\tmp\\a.png::$DATA", "file:///C:/tmp/a.png%00.png", "file:///C:/tmp/%ZZ.png",
    "file:///C:/tmp/CON.png", "file:///C:/tmp/NUL", "file:///C:/tmp/a.png%20", "file:///C:/tmp/a.png.",
    "file:///C:/tmp\\..\\Windows\\win.ini", "relative/path.png", "", "file:///C:/tmp/a\u0001.png",
  ];
  for (const dest of rejects) {
    assert.equal(decodeLocalImageDestination(dest).ok, false, `必须拒绝 ${JSON.stringify(dest)}`);
  }
  // 百分号解码只一次：%252e%252e 解码后是字面 %2e%2e，不得再解码为 ..
  const once = decodeLocalImageDestination("C:\\root\\%252e%252e\\a.png");
  assert.equal(once.ok, true);
  if (once.ok) assert.ok(once.path.includes("%2e%2e"));
});

test("R145 图片: 根白名单 realpath 防穿越/符号链接逃逸/目录/设备拒绝；合法图片返回 base64 不含路径", async () => {
  const base = mkdtempSync(join(tmpdir(), "sw-qa-v3-img-"));
  const root = join(base, "cwd");
  const outside = join(base, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  const okFile = join(root, "ok.png");
  writeFileSync(okFile, PNG);
  writeFileSync(join(root, "j.jpg"), JPEG);
  writeFileSync(join(root, "x.svg"), SVG);
  writeFileSync(join(root, "page.html"), HTML);
  writeFileSync(join(outside, "secret.png"), PNG);
  mkdirSync(join(root, "sub"));
  let linkMade = false;
  try {
    symlinkSync(outside, join(root, "link-out"), "junction");
    linkMade = true;
  } catch { /* 某些 Windows 无权限创建 junction，跳过该项 */ }
  try {
    const good = await readSafeRasterImage({ path: okFile, root });
    assert.equal(good.ok, true);
    if (good.ok) {
      assert.equal(good.mime, "image/png");
      assert.equal(good.byteLength, PNG.length);
      assert.equal(Buffer.from(good.base64, "base64").equals(PNG), true);
      assert.equal(JSON.stringify(good).includes(root), false, "成功响应不得含本机路径");
    }
    const jpg = await readSafeRasterImage({ path: join(root, "j.jpg"), root });
    assert.equal(jpg.ok, true);
    if (jpg.ok) assert.equal(jpg.mime, "image/jpeg");
    // 伪装成 .png 的 SVG/HTML 必须按魔数拒绝
    for (const fake of ["x.svg", "page.html"]) {
      const r = await readSafeRasterImage({ path: join(root, fake), root });
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.code, "UNSUPPORTED");
    }
    // .. 明文/编码穿越到 root 外
    for (const p of [join(root, "..", "outside", "secret.png"), `${root}%2f..%2foutside%2fsecret.png`, join(root, "sub", "..", "..", "outside", "secret.png")]) {
      const r = await readSafeRasterImage({ path: p, root });
      assert.equal(r.ok, false);
      if (!r.ok) assert.ok(["NOT_ALLOWED", "NOT_FOUND"].includes(r.code));
    }
    // 目录 / 非普通文件
    const dir = await readSafeRasterImage({ path: join(root, "sub"), root });
    assert.equal(dir.ok, false);
    assert.equal(join(root, "sub").includes(root), true);
    // 缺失
    const missing = await readSafeRasterImage({ path: join(root, "none.png"), root });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.code, "NOT_FOUND");
    // 符号链接/junction 出根
    if (linkMade) {
      const escape = await readSafeRasterImage({ path: join(root, "link-out", "secret.png"), root });
      assert.equal(escape.ok, false, "经 junction 逃出 cwd 必须拒绝");
      if (!escape.ok) assert.equal(escape.code, "NOT_ALLOWED");
    }
    // 可信上传附件：逐文件放行，不开放整个目录；非栅格/超限拒绝
    const attach = await readSafeRasterImage({ path: join(outside, "secret.png"), trustedAttachment: true });
    assert.equal(attach.ok, true);
    const attachSvg = await readSafeRasterImage({ path: join(root, "x.svg"), trustedAttachment: true });
    assert.equal(attachSvg.ok, false);
    if (!attachSvg.ok) assert.equal(attachSvg.code, "UNSUPPORTED");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("R145 图片: 超过 8 MiB（MAX_IMAGE_BYTES）的原始字节返回 TOO_LARGE 且不回传字节", async () => {
  const base = mkdtempSync(join(tmpdir(), "sw-qa-v3-img-big-"));
  try {
    const root = realpathSync(base);
    const big = join(root, "big.png");
    writeFileSync(big, Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]));
    const r = await readSafeRasterImage({ path: big, root });
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.code, "TOO_LARGE");
      assert.equal("base64" in r, false);
    }
    // 恰好等于上限的合法 PNG 头部+填充允许
    const exact = join(root, "exact.png");
    writeFileSync(exact, Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES - PNG.length)]));
    const ok = await readSafeRasterImage({ path: exact, root });
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.byteLength, MAX_IMAGE_BYTES);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
