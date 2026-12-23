import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 派单 137-B 测试资产健壮性契约锁（SW-R46-03/05/06，先红后绿）：
 * 确定性静态回归，锁定 E2E 资产的证据路径/有界收尾/ catch 诊断保护契约，防同类回退。
 * 真实行为另由 verify:ui 全绿与有界收尾最坏时序探针（证据目录）验证，本锁不作 UI 验收依据。
 */
const root = join(import.meta.dirname, "..", "..");
const browser = readFileSync(join(root, "tests", "browser.mjs"), "utf8");
const native = readFileSync(join(root, "tests", "native-ui.mjs"), "utf8");
const choicesBrowser = readFileSync(join(root, "tests", "choices-browser.mjs"), "utf8");
const choicesNative = readFileSync(join(root, "tests", "choices-native.mjs"), "utf8");

test("SW-R46-03: 默认证据目录收回 tmpdir，绝不默认覆写仓外 choice-card-135", () => {
  for (const [name, src] of [
    ["browser", browser],
    ["native-ui", native],
    ["choices-browser", choicesBrowser],
    ["choices-native", choicesNative],
  ] as Array<[string, string]>) {
    assert.match(src, /R1_EVIDENCE_DIR\?\.trim\(\) \|\| join\(tmpdir\(\)/, `${name} 默认 R1 证据目录须为 tmpdir`);
    assert.ok(!src.includes("'choice-card-135'"), `${name} 不得默认写仓外战役证据目录`);
  }
  for (const [name, src] of [["choices-browser", choicesBrowser], ["choices-native", choicesNative]] as Array<[string, string]>) {
    assert.match(src, /CHOICES_EVIDENCE_DIR\?\.trim\(\) \|\| join\(tmpdir\(\)/, `${name} 默认 CHOICES 证据目录须为 tmpdir`);
  }
});

test("SW-R46-05: native-ui 收尾移植 SW-01 有界模式（5s 帽+SIGKILL+closeAllConnections+故障隔离）", () => {
  assert.match(native, /closeWithTimeout/, "native-ui 须有有界收尾助手");
  assert.match(native, /SIGKILL/, "native-ui 超时须强杀残留浏览器进程");
  assert.match(native, /closeAllConnections/, "native-ui 须关闭 keep-alive 连接防 server.close 不回调");
  assert.match(native, /5000/, "native-ui 收尾须 5s 有限超时");
});

test("SW-R46-05-choices: choices-browser/choices-native 收尾同步 SW-01 有界模式（5s 帽+SIGKILL+closeAllConnections+故障隔离）", () => {
  for (const [name, src] of [["choices-browser", choicesBrowser], ["choices-native", choicesNative]] as Array<[string, string]>) {
    assert.match(src, /closeWithTimeout/, `${name} 须有有界收尾助手`);
    assert.match(src, /SIGKILL/, `${name} 超时须强杀残留浏览器进程`);
    assert.match(src, /closeAllConnections/, `${name} 须关闭 keep-alive 连接防 server.close 不回调`);
    assert.match(src, /5000/, `${name} 收尾须 5s 有限超时`);
  }
});

test("SW-R46-06: browser catch 诊断 page.evaluate 包 try/catch，页面已死不覆盖原始主错误", () => {
  assert.match(browser, /SW-R46-06/, "browser catch 诊断须有保护标记");
  assert.match(browser, /catch \(diagError\)/, "诊断 evaluate 须独立 try/catch 隔离");
});
