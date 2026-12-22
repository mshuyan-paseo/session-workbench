/**
 * Display funnel unit coverage (dispatch 139 extension, updated by dispatch 145).
 * formatDisplayError and the log/error exits sanitizeText/sanitizeError all delegate
 * private-text redaction to the shared master module (paths/credentials/emails).
 * User-authored body text (goals/requirements/annotations) never passes through these
 * log/error exits; it is persisted verbatim by its own stores (see the body-preservation
 * regression in tests/shared/redaction-145.test.ts).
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

test("派单145-C2/C4: sanitizeText/sanitizeError 作为日志与错误出口统一遮罩路径/邮箱/凭据，不再保留绝对路径", () => {
  const body = "目标工作目录 E:\\work\\proj，与批注引用 /home/user/proj/file.md，已保存";
  for (const out of [sanitizeText(body), sanitizeError(new Error(body))]) {
    assert.ok(!out.includes("E:\\work\\proj") && !out.includes("work\\proj"), `日志/错误出口不得含 Windows 绝对路径: ${out}`);
    assert.ok(!out.includes("/home/user/proj/file.md") && !out.includes("proj/file.md"), `日志/错误出口不得含 POSIX 绝对路径: ${out}`);
    assert.ok(out.includes("[路径已隐藏]"), `保留路径占位符: ${out}`);
    assert.ok(out.includes("已保存"), `保留失败原因/说明文字: ${out}`);
  }
  // Credentials remain redacted in the same log/error funnel.
  assert.equal(sanitizeError(new Error("token=abcdefghijklmnop")), "token=[REDACTED]");
  // The display funnel redacts the same path with the same placeholder.
  assert.ok(!formatDisplayError(new Error("目标路径 E:\\work\\proj 已保存")).includes("E:\\work\\proj"));
});

test("派单145-C1 SW-Z2-01 回归: formatDisplayError 整段遮罩撇号路径、含空格括号路径、纯字母尾词，并保留原因与中文指引", () => {
  const cases: Array<{ raw: string; forbidden: string[]; keep: string[] }> = [
    { raw: "custom failure at 'C:\\Users\\O'Brien\\My Docs\\a.txt'", forbidden: ["O'Brien", "Brien", "My Docs", "a.txt"], keep: ["custom failure at", "操作失败："] },
    { raw: "failed to launch C:\\Program Files (x86)\\SecretApp\\bin\\run.exe now", forbidden: ["Program Files", "(x86)", "SecretApp", "run.exe", "bin\\run"], keep: ["failed to launch", "操作失败："] },
    { raw: "failed reading C:\\Users\\bob smith\\My Docs\\annual report now", forbidden: ["bob smith", "My Docs", "annual report", "report now"], keep: ["failed reading", "操作失败："] },
    { raw: "D:\\Secret Area\\Annual Report\\final draft now", forbidden: ["Secret Area", "Annual Report", "final draft", "draft"], keep: ["操作失败："] },
    { raw: "/home/o'brien/private/notes.txt now", forbidden: ["o'brien", "brien/private", "notes.txt"], keep: ["操作失败："] },
    { raw: "open \"\\\\fileserver\\O'Brien share\\My Docs\\plan.txt\" failed", forbidden: ["fileserver", "O'Brien share", "My Docs", "plan.txt"], keep: ["open", "failed", "操作失败："] },
    { raw: "open 'file:///E:/O'Brien Docs/private plan.txt' failed", forbidden: ["O'Brien Docs", "private plan.txt", "file:///"], keep: ["open", "failed", "操作失败："] },
    { raw: "无法读取 E:\\私有目录\\a.txt，请检查权限后重试", forbidden: ["私有目录", "a.txt"], keep: ["无法读取", "请检查权限后重试"] },
  ];
  for (const c of cases) {
    const out = formatDisplayError(new Error(c.raw));
    for (const f of c.forbidden) assert.ok(!out.includes(f), `不得残留 ${f}: ${c.raw} -> ${out}`);
    for (const k of c.keep) assert.ok(out.includes(k), `保留原因/指引 ${k}: ${out}`);
    assert.equal(formatDisplayError(out), out, `幂等: ${out}`);
    assert.ok(out.length <= SANITIZE_MAX_LENGTH);
  }
});

test("派单145-C1 凭据: formatDisplayError 遮罩带前缀变量名、撇号/空格路径内的配置与邮箱，保留失败说明", () => {
  const raw = "同步失败 C:\\Program Files (x86)\\Secret App\\conf.yaml 与 C:\\Users\\O'Brien\\My Docs\\note.txt；PGPASSWORD=syntheticPGPassw0rd123；用户token：syntheticFullWidth456；mail sentinel.person@example.invalid；Authorization: Bearer syntheticBearer789";
  const out = formatDisplayError(new Error(raw));
  for (const f of ["Program Files", "Secret App", "conf.yaml", "O'Brien", "My Docs", "note.txt", "syntheticPGPassw0rd123", "syntheticFullWidth456", "sentinel.person@example.invalid", "syntheticBearer789"]) {
    assert.ok(!out.includes(f), `不得残留 ${f}: ${out}`);
  }
  assert.ok(out.startsWith("同步失败"), `保留中文失败原因且不重复加英文前缀: ${out}`);
  assert.ok(out.includes("[REDACTED]"), out);
  assert.equal(formatDisplayError(out), out);
  assert.ok(out.length <= SANITIZE_MAX_LENGTH);
});
