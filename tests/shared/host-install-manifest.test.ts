import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("R225 宿主安装契约：SDK/manifest 精确对齐 0.23.0，运行时不再依赖 @getpaseo/client，清单 build 仍安装真实运行时依赖", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const manifest = JSON.parse(readFileSync(join(ROOT, "paseo-plugin.json"), "utf8"));
  assert.equal(pkg.dependencies?.["@getpaseo/client"], undefined, "R225 退役自举后 @getpaseo/client 不再是运行时依赖");
  assert.equal(Object.hasOwn(pkg?.dependencies ?? {}, "@getpaseo/plugin"), false, "@getpaseo/plugin 是编译期 SDK，由宿主外部提供，不写入运行时依赖");
  // R235-r2 D-B3：真实宿主已升级 0.23.1，编译 SDK 精确对齐 0.23.1；宿主 floor 仍 >=0.23.0。
  assert.equal(pkg.devDependencies?.["@getpaseo/plugin"], "0.23.1", "开发/编译 SDK 精确对齐当前宿主 0.23.1");
  assert.deepEqual(manifest.build, [["npm", "ci", "--omit=dev"]], "宿主仅在清单 build 中安装依赖；v0.3.0 缺失导致公司/家主机安装失败");
  // R225：纯 0.23.0 收敛，manifest 底线抬升；运行时仍有 markdown 解析依赖，build 不得删。
  assert.equal(manifest.requirements?.paseo, ">=0.23.0", "宿主底线抬升至 >=0.23.0");
  assert.ok(Object.keys(pkg.dependencies ?? {}).length > 0, "仍有真实运行时依赖，npm ci --omit=dev 契约必须保留");
  assert.equal(Object.keys(pkg.dependencies ?? {}).some(name => name.startsWith("@getpaseo/")), false, "不得有 @getpaseo/* 运行时依赖（宿主 external）");
  const gate = readFileSync(join(ROOT, "scripts", "check-host-compile.mjs"), "utf8");
  assert.match(gate, /const manifestPlan = readManifestBuildPlan\(PLUGIN_DIR\);/);
  assert.match(gate, /const managedLabel = executeManifestBuild\(manifestPlan, copyReal\);/);
  assert.doesNotMatch(gate, /const ciArgs = \['ci', '--omit=dev', '--no-audit', '--no-fund'\];/, "门禁不得再硬编码 npm ci 掩盖缺失 build");
});
