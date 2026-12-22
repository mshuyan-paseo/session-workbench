/**
 * Display funnel unit coverage (dispatch 139 extension). formatDisplayError keeps
 * the same semantics as MFO/RWS; sanitizeText/sanitizeError stay body/log-safe and
 * must NOT redact functional paths in user content (goals/requirements/annotations).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { SANITIZE_MAX_LENGTH, formatDisplayError, sanitizeError, sanitizeText } from "../../shared/sanitize.ts";

const FS: Record<string, string> = {
  EACCES: "权限不足，无法读取此文件，请检查文件权限后重试。",
  EBUSY: "文件正被其他程序占用，请关闭占用程序后重试。",
  ENOENT: "文件不存在或已被移动，请刷新文件列表后重试。",
  EISDIR: "该路径是文件夹，无法作为文件预览或试听。",
};

function funnel(raw: unknown, expected: string, label: string) {
  const once = formatDisplayError(raw);
  assert.equal(once, expected, `${label}: first pass`);
  assert.equal(formatDisplayError(once), expected, `${label}: idempotent`);
  assert.ok(once.length <= SANITIZE_MAX_LENGTH, `${label}: capped`);
}

test("display-funnel: fs error codes map to Chinese without leaking the path", () => {
  funnel(new Error("EACCES: permission denied, open 'E:\\私有 目录\\机密.mp3'"), FS.EACCES, "EACCES");
  funnel(new Error("EBUSY: resource busy or locked, open 'D:\\work\\locked.docx'"), FS.EBUSY, "EBUSY");
  funnel(new Error("ENOENT: no such file or directory, open '/home/zhangsan/gone.mp3'"), FS.ENOENT, "ENOENT");
  funnel(new Error("EISDIR: illegal operation on a directory, read"), FS.EISDIR, "EISDIR");
  funnel(new Error("ELOOP: too many symbolic links, open 'E:\\loop\\a.mp3'"), "读取文件失败，请稍后重试或使用其他应用打开。", "generic");
});

test("display-funnel: unquoted absolute paths with spaces are fully redacted (R1 semantics)", () => {
  const cases: Array<[string, string[]]> = [
    ["failed reading C:\\Users\\bob smith\\My Docs\\a.txt now", ["bob smith", "My Docs", "a.txt", "C:\\", "smith\\"]],
    ["bad /home/bob/x y.txt", ["y.txt", "/home/", "bob"]],
    ["读取失败 D:\\工作 文档\\项目 报告\\最终 版.pdf 请重试", ["工作 文档", "项目 报告", "最终 版", "D:\\", ".pdf"]],
    ["open C:\\a b\\c.txt and /home/x y/z.md failed", ["a b", "c.txt", "y/z.md", "C:\\", "/home/"]],
    ["cannot access \\\\fileserver\\share name\\dir file.txt now", ["fileserver", "share name", "file.txt"]],
    ["failed file:///E:/my docs/a b.txt", ["my docs", "a b.txt", "file://"]],
    ["open 'E:\\Users\\张三\\My Documents\\secret plan.mp3'", ["张三", "secret plan", "My Documents"]],
  ];
  for (const [raw, forbidden] of cases) {
    const out = formatDisplayError(new Error(raw));
    for (const f of forbidden) assert.ok(!out.includes(f), `must redact ${f}: ${out}`);
    assert.equal(formatDisplayError(out), out, `idempotent: ${raw}`);
    assert.ok(out.length <= SANITIZE_MAX_LENGTH);
  }
});

test("display-funnel: credentials redacted, unknown gains Chinese prefix, Chinese passes through", () => {
  const secret = "Z".repeat(40);
  const out = formatDisplayError(new Error(`boom https://alice:hunter2@relay.example/f?token=secret123 Bearer abcdefghij12345 ${secret} api_key=mysecret`));
  for (const f of ["hunter2", "secret123", "abcdefghij12345", secret, "mysecret"]) assert.ok(!out.includes(f), `redact ${f}: ${out}`);
  assert.ok(out.startsWith("操作失败："), out);
  assert.equal(formatDisplayError(out), out);
  for (const zh of ["目标已保存，但通知发送失败。", "主机存储空间已满，这条批注没有保存。请稍后重试。", "设置已在别处修改"]) {
    assert.equal(formatDisplayError(zh), zh, `must not touch: ${zh}`);
  }
  assert.equal(formatDisplayError(""), "操作失败，请稍后重试。");
  assert.equal(formatDisplayError({ message: "daemon offline" }), "操作失败：daemon offline");
});

test("display-funnel: normal URLs / MIME / slash prose safe; redaction precedes truncation", () => {
  const url = formatDisplayError("Fetch failed for https://example.com/a/b?sig=abc");
  assert.ok(url.includes("https://example.com/a/b"), url);
  assert.ok(formatDisplayError("audio/mpeg").includes("audio/mpeg"));
  assert.equal(formatDisplayError("输入/输出 and/or audio/mpeg"), "输入/输出 and/or audio/mpeg");
  const long = "z".repeat(180) + " open C:\\私有 目录\\" + "q".repeat(120) + " 文件.mp3";
  const out = formatDisplayError(long);
  assert.ok(out.length <= SANITIZE_MAX_LENGTH, `capped: ${out.length}`);
  for (const f of ["私有 目录", "C:\\", ".mp3", "qqqq"]) assert.ok(!out.includes(f), `no fragment: ${f}`);
  assert.equal(formatDisplayError(out), out);
});

test("display-funnel: sanitizeText/sanitizeError keep functional paths in body/log text (display/body separation)", () => {
  // Body text sent to agents / persisted / re-matched must keep its paths.
  const body = "目标工作目录 E:\\work\\proj 与批注引用 /home/user/proj/file.md 已保存";
  assert.ok(sanitizeText(body).includes("E:\\work\\proj"), "sanitizeText must keep body paths");
  assert.ok(sanitizeText(body).includes("/home/user/proj/file.md"), "sanitizeText must keep body paths");
  assert.ok(sanitizeError(new Error("目标路径 E:\\work\\proj 已保存")).includes("E:\\work\\proj"), "sanitizeError must keep body paths");
  // Credentials are still redacted in body/log text.
  assert.equal(sanitizeError(new Error("token=abcdefghijklmnop")), "token=[REDACTED]");
  // The display funnel, by contrast, redacts the same path.
  assert.ok(!formatDisplayError(new Error("目标路径 E:\\work\\proj 已保存")).includes("E:\\work\\proj"));
});
