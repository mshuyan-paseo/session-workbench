import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * R235-r2 S-C3 / D-B3：
 * - 已退役千行死文件 server/local-daemon-connection.ts 删除后零生产引用；在役脱敏母版与向量校验保留。
 * - @getpaseo/* 精确对齐真实宿主 0.23.1；package.json.version 为合法 semver 且与 lock 一致，并作为 paseo-plugin.json description 前缀；paseo-plugin.json floor 仍 >=0.23.0。
 */
const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const require = createRequire(import.meta.url);
// semver.org 官方稳定/预发布/构建元数据语法；发布树 bump 后仍须满足。
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
// @getpaseo/* 的 exports 不允许直接解析 package.json；经 createRequire 解析其公开入口，
// 再回溯所属包的真实 package.json（普通仓与 .git/paseo-release-target-*/tree 发布树均由 Node 向上解析到 node_modules）。
const ENTRY_SPECIFIER: Record<string, string> = {
  plugin: "@getpaseo/plugin",
  client: "@getpaseo/client",
  protocol: "@getpaseo/protocol/addresses",
  relay: "@getpaseo/relay",
};

function resolveInstalledPackageJson(name: string): string {
  const specifier = ENTRY_SPECIFIER[name] ?? `@getpaseo/${name}`;
  let dir = dirname(require.resolve(specifier));
  for (let depth = 0; depth < 12; depth += 1) {
    const candidate = join(dir, "package.json");
    if (existsSync(candidate)) {
      const data = JSON.parse(readFileSync(candidate, "utf8"));
      if (data.name === `@getpaseo/${name}`) return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`标准模块解析未能定位 @getpaseo/${name}/package.json（entry=${specifier}）`);
}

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

test("R235-r2 D-B3 SDK 精确对齐 0.23.1：package.json、全部 @getpaseo/* 锁条目与已安装包版本一致，version 为合法 semver 且跨发版 bump 一致", () => {
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  assert.equal(typeof pkg.version, "string", "package.json.version 必须为字符串");
  assert.match(pkg.version, SEMVER, "package.json.version 必须为合法 semver");
  assert.equal(pkg.devDependencies["@getpaseo/plugin"], "0.23.1");
  const manifest = JSON.parse(readFileSync(join(repo, "paseo-plugin.json"), "utf8"));
  assert.equal(manifest.requirements.paseo, ">=0.23.0", "宿主 floor 保持 >=0.23.0");
  assert.equal(typeof manifest.description, "string", "paseo-plugin.json.description 必须为字符串");
  assert.ok(manifest.description.startsWith(`v${pkg.version} · `), "paseo-plugin.json description 必须以当前 package.json.version 为版本前缀");
  const lock = JSON.parse(readFileSync(join(repo, "package-lock.json"), "utf8"));
  assert.equal(lock.version, pkg.version, "package-lock.json.version 必须与 package.json.version 一致");
  assert.equal(lock.packages[""].version, pkg.version, "package-lock.json root package version 必须与 package.json.version 一致");
  assert.equal(lock.packages[""].devDependencies["@getpaseo/plugin"], "0.23.1");
  const paseoEntries = Object.entries(lock.packages).filter(([key, value]: [string, any]) => key.includes("node_modules/@getpaseo/") || String(value?.name ?? "").startsWith("@getpaseo/"));
  assert.ok(paseoEntries.length >= 4, `应至少锁定 client/plugin/protocol/relay 四个 @getpaseo 包，实际 ${paseoEntries.length}`);
  for (const [key, value] of paseoEntries as Array<[string, any]>) {
    assert.equal(value.version, "0.23.1", `${key}: 版本必须精确 0.23.1`);
    if (typeof value.resolved === "string") assert.ok(value.resolved.includes("-0.23.1.tgz"), `${key}: resolved 必须指向 0.23.1`);
  }
  for (const name of ["plugin", "client", "protocol", "relay"]) {
    const installedPath = resolveInstalledPackageJson(name);
    assert.equal(existsSync(installedPath), true, `已安装 @getpaseo/${name} 必须存在（npm install 后验收，标准模块解析）`);
    const installed = JSON.parse(readFileSync(installedPath, "utf8"));
    assert.equal(installed.version, "0.23.1", `已安装 @getpaseo/${name} 必须为 0.23.1`);
  }
});
