/**
 * 派单 226 阶段二 / 228-M 共享母版同步的仓库侧强回归（只在同步后的母版上验证）：
 * 1. PEM 私钥整块脱敏必须经本仓真实出口 sanitizeText / sanitizeError / formatDisplayError 生效：
 *    多行 BEGIN/END armour、base64 正文（含不足 32 字末行）与整块一起替换为单个 <REDACTED>/[REDACTED] 占位符，
 *    前后的普通诊断文本保留，重复脱敏幂等；证书/公钥等非私钥 PEM 不误伤。
 * 2. 共享脱敏母版/向量夹具与仓外母版模板逐字节一致（LF 归一）；R235-r2 S-C3 起
 *    server/local-daemon-connection.ts 已退役删除，不再校验其母版副本。
 * 测试夹具全部为合成样例，不含任何真实私钥、路径或凭据。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { formatDisplayError, sanitizeError, sanitizeText } from "../../shared/sanitize.ts";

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
    ["tests/shared/path-redaction-vectors.json", "path-redaction-vectors.json"],
  ] as const) {
    const lf = (text: string) => text.replace(/\r\n/g, "\n");
    assert.equal(lf(readFileSync(join(repo, repoRel), "utf8")), lf(readFileSync(join(templates, templateName), "utf8")), `${repoRel} 必须与 228-M 母版模板一致`);
  }
});
