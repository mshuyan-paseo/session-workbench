/**
 * 派单 226 阶段二 / 228-M 共享母版同步的仓库侧强回归（只在同步后的母版上验证）：
 * 1. PEM 私钥整块脱敏必须经本仓真实出口 sanitizeText / sanitizeError / formatDisplayError 生效：
 *    多行 BEGIN/END armour、base64 正文（含不足 32 字末行）与整块一起替换为单个 <REDACTED>/[REDACTED] 占位符，
 *    前后的普通诊断文本保留，重复脱敏幂等；证书/公钥等非私钥 PEM 不误伤。
 * 2. 共享 SDK 诊断 logger 默认 pathMode 为 "all"：未显式传 pathMode 时所有非主目录绝对路径（POSIX/Windows/UNC）
 *    与主目录分别遮为 [路径已隐藏]/~，凭据含 PEM→<REDACTED>、邮箱→[邮箱已隐藏]；显式 pathMode:"home" 才保留
 *    非主目录诊断路径（旧行为的显式 opt-in）。
 * 测试夹具全部为合成样例，不含任何真实私钥、路径或凭据。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { formatDisplayError, sanitizeError, sanitizeText } from "../../shared/sanitize.ts";
import { createSanitizedSdkLogger } from "../../server/local-daemon-connection.ts";

/** 合成"私钥"块：内容只是占位文本的 base64，不含任何真实密钥材料。 */
const SYNTHETIC_PRIVATE_PEM = [
  "-----BEGIN PRIVATE KEY-----",
  "U3ludGhldGljIFBFTSBmaXh0dXJlIGZvciBkaXNwYXRjaCAyMjgtTTsgTk9UIGEg",
  "cmVhbCBrZXkuIFN5bnRoZXRpYyBQRU0gZml4dHVyZSBmb3IgZGlzcGF0Y2ggMjI4",
  "LU07IE5PVCA=",
  "-----END PRIVATE KEY-----",
].join("\n");
const PEM_FRAGMENTS = [
  "BEGIN PRIVATE KEY",
  "END PRIVATE KEY",
  "U3ludGhldGlj",
  "cmVhbCBrZXku",
  "LU07IE5PVCA=",
];

test("228-M PEM 私钥整块脱敏：sanitizeText / sanitizeError / formatDisplayError 将多行 PEM 整块替换为单个占位符并保留前后文，幂等且不误伤证书", () => {
  const withContext = `upload failed\n${SYNTHETIC_PRIVATE_PEM}\ntail diagnostic`;
  const expected = "upload failed [REDACTED] tail diagnostic";
  const outputs = {
    sanitizeText: sanitizeText(withContext),
    sanitizeError: sanitizeError(new Error(withContext)),
    formatDisplayError: formatDisplayError(new Error(withContext)),
  };
  assert.equal(outputs.sanitizeText, expected, "sanitizeText：整块变为单个 [REDACTED]，前后诊断保留");
  assert.equal(outputs.sanitizeError, expected, "sanitizeError：整块变为单个 [REDACTED]");
  assert.equal(outputs.formatDisplayError, `操作失败：${expected}`, "formatDisplayError：脱敏后保留中文显示前缀");
  for (const [label, out] of Object.entries(outputs)) {
    for (const fragment of PEM_FRAGMENTS) assert.ok(!out.includes(fragment), `${label}: 不得残留私钥块片段 ${fragment}: ${out}`);
    assert.equal(out.split("[REDACTED]").length - 1, 1, `${label}: 整块只产生一个占位符`);
    assert.equal(out.includes("-----BEGIN"), false, `${label}: 不保留任何 armour`);
    assert.equal(out.includes("\n"), false, `${label}: 输出为单行`);
  }
  // 幂等：已脱敏文本再次经过三个出口不再变化。
  assert.equal(sanitizeText(outputs.sanitizeText), outputs.sanitizeText);
  assert.equal(sanitizeError(new Error(outputs.sanitizeText)), outputs.sanitizeText);
  assert.equal(formatDisplayError(new Error(outputs.formatDisplayError)), outputs.formatDisplayError);

  // CRLF 形态同样整块遮蔽；未闭合（截断只到正文）按母版 fail-closed 也不得残留正文或 armour。
  const crlf = `crlf:\r\n${SYNTHETIC_PRIVATE_PEM.replace(/\n/g, "\r\n")}\r\nend`;
  const crlfOut = sanitizeText(crlf);
  assert.equal(crlfOut, "crlf: [REDACTED] end");
  for (const fragment of PEM_FRAGMENTS) assert.ok(!crlfOut.includes(fragment), `CRLF: 不得残留 ${fragment}`);
  const truncated = `interrupted: ${SYNTHETIC_PRIVATE_PEM.split("\n").slice(0, 4).join("\n")}`;
  const truncatedOut = formatDisplayError(new Error(truncated));
  for (const fragment of PEM_FRAGMENTS) assert.ok(!truncatedOut.includes(fragment), `未闭合截断: 不得残留 ${fragment}: ${truncatedOut}`);

  // 正对照：证书（非私钥）不属于凭据，不能被当作私钥整块抹掉。
  const certificate = [
    "-----BEGIN CERTIFICATE-----",
    "U3ludGhldGljQ2VydExpbmU",
    "Rml4dHVyZU9ubHlOb3RSZWFs",
    "-----END CERTIFICATE-----",
  ].join("\n");
  const certOut = sanitizeText(certificate);
  assert.ok(certOut.includes("-----BEGIN CERTIFICATE-----"), `证书 armour 保留: ${certOut}`);
  assert.ok(certOut.includes("-----END CERTIFICATE-----"), "证书尾标保留");
  assert.ok(certOut.includes("U3ludGhldGljQ2VydExpbmU"), "证书正文保留");
  assert.equal(certOut.includes("[REDACTED]"), false, "证书不产生凭据占位符");
});

test("228-M SDK 诊断日志默认 mode=all：createSanitizedSdkLogger 未传 pathMode 时隐藏全部绝对路径（POSIX/Windows/UNC），主目录→~、凭据含 PEM→<REDACTED>、邮箱遮蔽；显式 pathMode=home 才保留非主目录诊断路径", () => {
  const syntheticPemInLog = `key dump: ${SYNTHETIC_PRIVATE_PEM} end`;
  const lines: Array<{ line: string; level: string }> = [];
  const logger = createSanitizedSdkLogger({ sink: (line, level) => lines.push({ line, level }), homeDir: "C:\\Users\\alice" });
  logger.warn({
    nonHomePosix: "/opt/company/private/secret.txt",
    nonHomeWin: "D:\\company-data\\private\\report.docx",
    homeWin: "C:\\Users\\alice\\secret\\token.txt",
    unc: "\\\\fileserver\\private-share\\payroll.xlsx",
    pem: syntheticPemInLog,
    email: "alice@example.com",
    token: "sk-abcdefghijklmnopqrstuvwxyz012345",
  }, "connect failed reading /var/lib/private/db.sqlite");
  assert.equal(lines.length, 1, "首次调用必记录一行");
  assert.equal(lines[0]!.level, "warn");
  const line = lines[0]!.line;
  assert.ok(line.startsWith("[sdk:warn] "), `级别前缀: ${line}`);
  assert.ok(!line.includes("\n"), "诊断日志单行");

  // 默认 "all"：消息内与对象内所有非主目录绝对路径均被替换为 [路径已隐藏]（本样例 4 处：消息 1 + 对象 3）。
  assert.equal(line.split("[路径已隐藏]").length - 1, 4, `默认 pathMode=all 应遮蔽 4 处非主目录绝对路径: ${line}`);
  for (const raw of ["/opt/company/private/secret.txt", "D:\\company-data\\private\\report.docx", "company-data", "fileserver", "private-share", "payroll.xlsx", "/var/lib/private/db.sqlite"]) {
    assert.ok(!line.includes(raw), `默认 mode:"all" 不得泄露原始绝对路径 ${raw}: ${line}`);
  }
  assert.ok(line.includes("connect failed reading [路径已隐藏]"), "消息内非主目录 POSIX 路径已遮蔽");
  assert.ok(line.includes('"homeWin":"~"'), `主目录路径遮为 ~: ${line}`);
  assert.ok(!line.includes("C:\\\\Users\\\\alice") && !line.includes("C:\\Users\\alice"), "主目录不裸打");
  assert.ok(line.includes('"pem":"key dump: <REDACTED> end"'), `PEM 整块在 SDK 日志中变为单个 <REDACTED>: ${line}`);
  assert.ok(!line.includes("BEGIN PRIVATE KEY") && !line.includes("U3ludGhldGlj") && !line.includes("LU07IE5PVCA="), "SDK 日志不得残留 PEM armour 或正文");
  assert.ok(line.includes('"token":"<REDACTED>"'), "对象中的 sk- 凭据被遮蔽");
  assert.ok(!line.includes("sk-abcdefghijklmnopqrstuvwxyz012345"), "sk- 明文不得出现");
  assert.ok(line.includes('"email":"[邮箱已隐藏]"') && !line.includes("alice@example.com"), "邮箱默认遮蔽");
  assert.ok(line.includes("<REDACTED>"), "凭据占位符存在");
  assert.equal(logger.stats().emitted, 1);

  // 显式 opt-in 旧诊断模式才保留非主目录绝对路径；主目录仍遮为 ~。
  const legacyLines: string[] = [];
  const legacy = createSanitizedSdkLogger({ sink: (line) => legacyLines.push(line), homeDir: "C:\\Users\\alice", pathMode: "home" });
  legacy.warn({
    nonHomePosix: "/opt/company/private/secret.txt",
    homeWin: "C:\\Users\\alice\\secret\\token.txt",
  }, "legacy diagnostics reading /var/lib/private/db.sqlite");
  assert.equal(legacyLines.length, 1);
  const legacyLine = legacyLines[0]!;
  assert.ok(legacyLine.includes("/var/lib/private/db.sqlite"), `显式 pathMode:"home" 保留消息内非主目录诊断路径: ${legacyLine}`);
  assert.ok(legacyLine.includes("/opt/company/private/secret.txt"), `显式 pathMode:"home" 保留对象内 POSIX 非主目录路径: ${legacyLine}`);
  assert.ok(legacyLine.includes('"homeWin":"~"'), `即使显式 home 模式，主目录仍遮为 ~: ${legacyLine}`);
  assert.equal(legacyLine.includes("[路径已隐藏]"), false, "显式 home 模式不对非主目录路径使用 all 占位符");
});

test("228-M/229-1 同步清单：本仓向量夹具为 1892 条（原 487 + 1405 条 d229-*/r141-* 等）且含 d228m-* PEM 整块/证书对照向量，同步后的母版文件与模板字节一致（LF 归一）", async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const repo = join(here, "..", "..");
  const fixture = JSON.parse(readFileSync(join(here, "path-redaction-vectors.json"), "utf8")) as { vectors: Array<{ id: string }> };
  assert.equal(fixture.vectors.length, 1892, "229-1/R141 母版向量 1892 条（保留全部 487 条基线 + 新增 1405 条）");
  const ids = new Set(fixture.vectors.map((v) => v.id));
  for (const id of [
    "d228m-pem-ec-private-key",
    "d228m-pem-dsa-private-key",
    "d228m-pem-openssh-private-key",
    "d228m-pem-encrypted-private-key-armor",
    "d228m-pem-pgp-private-key-block",
    "d228m-pem-json-escaped-newlines",
    "d228m-pem-unclosed-truncated-rsa-key",
    "d228m-pem-unclosed-truncated-openssh-payload-tail-fail-closed",
    "d228m-pem-certificate-preserved",
    "d228m-pem-public-keys-preserved",
  ]) {
    assert.ok(ids.has(id), `缺少 228-M 向量 ${id}`);
  }
  for (const id of ["d229-u1-chinese-period-suffix", "d229-p2-keep-stable", "d229-network-default-off"]) {
    assert.ok(ids.has(id), `缺少 229-1 向量 ${id}`);
  }
  // release.mjs (R141) 在 <repo>/.git/paseo-release-target-<id>/tree 中物化完整待发版树运行门禁；
  // 该场景下先回溯到真实仓根再定位兄弟 scripts/templates，其余场景保持原 join(repo, "..", "scripts", "templates")，
  // 找不到仍严格 fail-closed 报错、绝不跳过或削弱任何逐字节对比断言。
  const normalizedRepo = repo.replace(/\\/g, "/");
  const effectiveRepo = /(^|\/)\.git\/paseo-release-target-[^/]+\/tree$/.test(normalizedRepo)
    ? join(repo, "..", "..", "..")
    : repo;
  const templates = join(effectiveRepo, "..", "scripts", "templates");
  for (const [repoRel, templateName] of [
    ["shared/private-text-redaction.ts", "private-text-redaction.ts"],
    ["server/local-daemon-connection.ts", "local-daemon-connection.ts"],
    ["tests/shared/path-redaction-vectors.json", "path-redaction-vectors.json"],
  ] as const) {
    const lf = (text: string) => text.replace(/\r\n/g, "\n");
    assert.equal(lf(readFileSync(join(repo, repoRel), "utf8")), lf(readFileSync(join(templates, templateName), "utf8")), `${repoRel} 必须与 228-M 母版模板一致`);
  }
});
