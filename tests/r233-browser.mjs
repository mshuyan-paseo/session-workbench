import { build } from "esbuild";
import { createServer } from "node:http";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { launchHeadlessChromium } from "./launch-chromium.mjs";
import { sanitizeError } from "../shared/sanitize.ts";

/**
 * R233 真实无头 Edge UI 验收（真实生产 index.client -> RequirementPill ->
 * RequirementPanel -> useRequirementView/useRpc；仅宿主 API/RPC 用忠实替身）：
 * - 单条有效需求隐藏胶囊（pending/in_progress/waiting/done/cancelled/仅已并入）；
 * - 2 条有效需求显示胶囊；
 * - 点真实胶囊打开面板，清理已结束项至仅剩 1 条有效需求后胶囊隐藏且弹层自动关闭，
 *   不新增 live 请求、不再留下悬空弹层。
 */
const root = process.cwd();
const bundle = await build({
  entryPoints: ["tests/fixture.jsx"],
  bundle: true,
  write: false,
  format: "iife",
  sourcemap: "inline",
  absWorkingDir: root,
  plugins: [{
    name: "r233-browser-host",
    setup(builder) {
      builder.onResolve({ filter: /^(browser-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: "host", namespace: "r233-browser" }));
      builder.onLoad({ filter: /.*/, namespace: "r233-browser" }, async () => {
        const { readFile } = await import("node:fs/promises");
        return { contents: await readFile("tests/browser-host.jsx", "utf8"), loader: "jsx", resolveDir: root };
      });
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><style>body{font:16px system-ui;background:#f5f5f6;color:#252529;margin:0}main{max-width:780px;margin:40px auto;padding-bottom:300px}article{padding:20px;background:white;border-radius:12px;margin:20px 0;line-height:1.7}.composer{position:fixed;bottom:30px;width:780px;background:white;box-shadow:0 8px 40px #0002;border:1px solid #ddd;border-radius:14px;padding:14px;box-sizing:border-box}textarea{background:transparent;color:inherit;font:inherit;width:100%;height:70px;border:0;resize:none}.actions{display:flex;justify-content:space-between}button{cursor:pointer}.katex-mathml{position:absolute;clip:rect(1px,1px,1px,1px);padding:0;border:0;height:1px;width:1px;overflow:hidden}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll("</script", "<\\/script")}</script>`;
const server = createServer((_req, res) => { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end(html); });
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const browser = await launchHeadlessChromium();
let page;
try {
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.stack ?? error.message));
  page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const evidenceDir = process.env.CA_EVIDENCE_DIR?.trim() || join(tmpdir(), "r233-requirements-browser-evidence");
  const pillSel = '[data-testid="plugin-composer-pill-session-workbench-requirement-checklist"]';
  const panelSel = '[data-testid="requirement-checklist-panel"]';
  const pill = () => page.locator(pillSel);
  const panel = () => page.locator(panelSel);
  let count = 0;
  const check = async (name, fn) => { await fn(); console.log(`PASS ${++count}: ${name}`); };

  await page.goto(url);
  await page.waitForSelector("[data-ca-scope]");
  await page.evaluate(() => {
    const f = window.fixture;
    f.removeGoal("a1");
    f.removeRequirements("a1");
    f.resetRequirementLive();
    f.setTheme("light");
  });

  await check("R233 真实 Edge：1 条有效需求隐藏胶囊（各状态与仅已并入），2 条有效需求显示胶囊", async () => {
    const statuses = ["pending", "in_progress", "waiting", "done", "cancelled"];
    for (const status of statuses) {
      await page.evaluate(() => {
        window.fixture.seedRequirements("a1", [
          { title: "有效一", status: "pending" },
          { title: "有效二", status: "in_progress" },
        ]);
      });
      await pill().waitFor({ state: "visible" });
      assert.equal((await pill().textContent() ?? "").trim(), "需求 · 0/2", "2 条有效需求显示进度胶囊");
      assert.equal(await panel().count(), 0, "未点胶囊时不应出现面板");

      await page.evaluate(statusValue => {
        window.fixture.seedRequirements("a1", [{ title: "唯一有效需求 " + statusValue, status: statusValue }]);
      }, status);
      await pill().waitFor({ state: "detached" });
      assert.equal(await pill().count(), 0, `仅 1 条 ${status} 有效需求必须隐藏胶囊`);
      assert.equal(await panel().count(), 0, `仅 1 条 ${status} 时不得悬空显示面板`);
    }
    // 仅剩已并入项：activeTotal=0 && merged>0 同样不单独显示胶囊。
    await page.evaluate(() => {
      window.fixture.seedRequirements("a1", [
        { title: "有效一", status: "pending" },
        { title: "有效二", status: "in_progress" },
      ]);
    });
    await pill().waitFor({ state: "visible" });
    await page.evaluate(() => {
      window.fixture.seedRequirements("a1", [{ title: "仅已并入来源", status: "cancelled", mergedInto: "R9" }]);
    });
    await pill().waitFor({ state: "detached" });
    assert.equal(await pill().count(), 0, "仅剩已并入项（activeTotal=0, merged>0）不得显示胶囊");
  });

  await check("R233 真实 Edge：打开面板清理已结束项至仅剩 1 条有效需求——胶囊隐藏、弹层自动关闭、零额外 live/悬空", async () => {
    await page.evaluate(() => {
      const f = window.fixture;
      f.removeRequirements("a1");
      f.resetRequirementLive();
      f.seedRequirements("a1", [
        { title: "保留的唯一待办", status: "pending" },
        { title: "已完成待清理", status: "done" },
        { title: "已取消待清理", status: "cancelled" },
      ]);
    });
    await pill().waitFor({ state: "visible" });
    assert.equal((await pill().textContent() ?? "").trim(), "需求 · 1/2", "2 条有效需求（1 待办 + 1 已完成）显示进度，已取消不计");
    const pillBox = await pill().boundingBox();
    assert.ok(pillBox && pillBox.width > 0 && pillBox.height > 0, "胶囊真实可见");
    await pill().click();
    await panel().waitFor({ state: "visible" });
    await page.waitForFunction(() => window.fixture.requirementLiveCalls.length === 1);
    assert.equal(await page.locator(panelSel).count(), 1, "真实弹层携带需求面板");
    assert.equal(await page.getByRole("button", { name: "清理已完成和已取消的需求", exact: true }).count(), 1, "清理按钮可见");
    await mkdir(evidenceDir, { recursive: true });
    await page.screenshot({ path: join(evidenceDir, "r233-cleanup-before.png") });

    await page.getByRole("button", { name: "清理已完成和已取消的需求", exact: true }).click();
    // 写入真实落盘（替身 metadata）：只剩 1 条有效待办，已结束项全部移除。
    await page.waitForFunction(() => {
      const doc = window.fixture.requirementDoc("a1");
      return Boolean(doc && doc.items.length === 1 && doc.items[0].title === "保留的唯一待办" && doc.items[0].status === "pending");
    });
    await panel().waitFor({ state: "detached" });
    await pill().waitFor({ state: "detached" });
    assert.equal(await page.locator(panelSel).count(), 0, "清理到仅剩 1 条有效需求后桌面弹层必须自动关闭，绝无悬空面板");
    assert.equal(await page.locator(pillSel).count(), 0, "清理到仅剩 1 条有效需求后胶囊必须隐藏");
    assert.equal(await page.locator('[data-ca-popover="true"][data-host-pill-popover="true"]').count(), 0, "宿主胶囊弹层容器已收起");
    await page.waitForTimeout(180);
    assert.equal(await page.evaluate(() => window.fixture.requirementLiveCalls.length), 1, "胶囊隐藏后不发多余 live 请求（仅打开时 1 次）");
    const calls = await page.evaluate(() => window.fixture.requirementCalls.map(call => call.action));
    assert.deepEqual(calls.filter(action => action === "clear_closed"), ["clear_closed"], "只发 1 次显式清理 RPC，无额外控制/轮询");
    await page.screenshot({ path: join(evidenceDir, "r233-cleanup-after.png") });
  });

  await page.evaluate(() => {
    const f = window.fixture;
    f.removeRequirements("a1");
    f.resetRequirementLive();
  });
  assert.deepEqual(errors, [], `真实 Edge 页零 pageerror/console.error: ${sanitizeError(errors)}`);
  console.log(`R233_EDGE_OK ${count} checks`);
} finally {
  if (page) await page.close();
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
