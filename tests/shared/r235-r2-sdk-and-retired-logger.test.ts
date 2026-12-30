import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * R235-r2 S-C3 / D-B3：
 * - 已退役千行死文件 server/local-daemon-connection.ts 删除后零生产引用；在役脱敏母版与向量校验保留。
 * - @getpaseo/* 精确对齐真实宿主 0.23.1；package.json.version 仍为 0.9.1；paseo-plugin.json floor 仍 >=0.23.0。
 */
const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("R235-r2 S-C3 退役 local-daemon-connection.ts：文件已删除，生产/在役测试零引用，脱敏母版与向量校验保留", () => {
  assert.equal(existsSync(join(repo, "server", "local-daemon-connection.ts")), false, "退役文件必须删除而非保留空壳");
  const fixMaster = readFileSync(join(repo, "tests", "shared", "fix-228m-master.test.ts"), "utf8");
  const audit = readFileSync(join(repo, "tests", "shared", "audit-r207a-email-logger.test.ts"), "utf8");
  assert.equal(fixMaster.includes("../../server/local-daemon-connection"), false, "fix-228m-master 不得再导入已退役文件");
  assert.equal(fixMaster.includes('["server/local-daemon-connection.ts", "local-daemon-connection.ts"]'), false, "fix-228m-master 不得再校验已退役文件母版");
  assert.equal(fixMaster.includes("createSanitizedSdkLogger"), false, "fix-228m-master 不应残留旧 logger 断言引用");
  assert.equal(fixMaster.includes("shared/private-text-redaction.ts"), true, "保留 shared/private-text-redaction.ts 母版字节校验");
  assert.equal(fixMaster.includes("tests/shared/path-redaction-vectors.json"), true, "保留共享向量夹具母版字节校验");
  assert.equal(audit.includes("../../server/local-daemon-connection"), false, "audit-r207a 不得再导入已退役文件");
  assert.equal(audit.includes("createSanitizedSdkLogger"), false, "audit-r207a 仅保留在役邮箱脱敏测试，已移除退役 logger 用例");
  assert.ok(audit.includes("sanitizeText(template)"), "audit-r207a 保留在役邮箱脱敏能力测试");
});

test("R235-r2 D-B3 SDK 精确对齐 0.23.1：package.json、全部 @getpaseo/* 锁条目与已安装包版本一致，version 仍 0.9.1", () => {
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  assert.equal(pkg.version, "0.9.1", "package.json.version 不得随 SDK 升级而变更");
  assert.equal(pkg.devDependencies["@getpaseo/plugin"], "0.23.1");
  const manifest = JSON.parse(readFileSync(join(repo, "paseo-plugin.json"), "utf8"));
  assert.equal(manifest.requirements.paseo, ">=0.23.0", "宿主 floor 保持 >=0.23.0");
  const lock = JSON.parse(readFileSync(join(repo, "package-lock.json"), "utf8"));
  assert.equal(lock.packages[""].devDependencies["@getpaseo/plugin"], "0.23.1");
  const paseoEntries = Object.entries(lock.packages).filter(([key, value]: [string, any]) => key.includes("node_modules/@getpaseo/") || String(value?.name ?? "").startsWith("@getpaseo/"));
  assert.ok(paseoEntries.length >= 4, `应至少锁定 client/plugin/protocol/relay 四个 @getpaseo 包，实际 ${paseoEntries.length}`);
  for (const [key, value] of paseoEntries as Array<[string, any]>) {
    assert.equal(value.version, "0.23.1", `${key}: 版本必须精确 0.23.1`);
    if (typeof value.resolved === "string") assert.ok(value.resolved.includes("-0.23.1.tgz"), `${key}: resolved 必须指向 0.23.1`);
  }
  for (const name of ["plugin", "client", "protocol", "relay"]) {
    const installedPath = join(repo, "node_modules", "@getpaseo", name, "package.json");
    assert.equal(existsSync(installedPath), true, `已安装 @getpaseo/${name} 必须存在（npm install 后验收）`);
    const installed = JSON.parse(readFileSync(installedPath, "utf8"));
    assert.equal(installed.version, "0.23.1", `已安装 @getpaseo/${name} 必须为 0.23.1`);
  }
});
