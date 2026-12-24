import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("派单154-B R53 宿主安装契约：运行时依赖 @getpaseo/client 必须由清单 build 的 npm ci --omit=dev 安装，且仓库携带 host-faithful managed-install 母版", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const manifest = JSON.parse(readFileSync(join(ROOT, "paseo-plugin.json"), "utf8"));
  assert.equal(pkg.dependencies?.["@getpaseo/client"], "0.22.4", "真实运行时依赖：wake-bootstrap 导入 @getpaseo/client/node/lean（派单173 对齐宿主 0.22.4）");
  assert.equal(pkg.devDependencies?.["@getpaseo/plugin"], "0.22.4", "开发/编译 SDK 与 runtime client 精确对齐当前宿主 0.22.4");
  assert.deepEqual(manifest.build, [["npm", "ci", "--omit=dev"]], "宿主仅在清单 build 中安装依赖；v0.3.0 缺失导致公司/家主机安装失败");
  // 派单 207-A C-03：四机稳定 0.22.4 后抬升最低宿主底线（与 shared sync-gates REQUIRED_PASEO 一致）。
  assert.equal(manifest.requirements?.paseo, ">=0.22.4", "宿主底线抬升至 >=0.22.4");
  const gate = readFileSync(join(ROOT, "scripts", "check-host-compile.mjs"), "utf8");
  assert.match(gate, /const manifestPlan = readManifestBuildPlan\(PLUGIN_DIR\);/);
  assert.match(gate, /const managedLabel = executeManifestBuild\(manifestPlan, copyReal\);/);
  assert.doesNotMatch(gate, /const ciArgs = \['ci', '--omit=dev', '--no-audit', '--no-fund'\];/, "门禁不得再硬编码 npm ci 掩盖缺失 build");
});
