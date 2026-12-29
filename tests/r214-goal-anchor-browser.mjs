import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

/**
 * R214（session-workbench v0.8.21）真实 Microsoft Edge UI 回归：
 * 生产 GoalPanel / goal-view / goal-panel.tsx 经与生产一致的 useRpc/useAgent 链路挂载，
 * 覆盖桌面 1280×800 弹层与 390×844 手机底部抽屉：
 * - 查看态：异文置顶「原始目标（已锁定 · AI 不可改）」+ 下方「当前阶段计划」，同文只渲染一份并附轻标签；
 * - 编辑态：同文默认同步编辑并可勾选展开分开编辑；异文直接双输入区；
 * - 分开保存：仅改原始目标/仅改阶段计划/同时修改均准确落到各自字段，不误刷新锚点；
 * - 长文本：手机抽屉可滚动、无横向溢出、无裁切，固定操作按钮始终在 390×844 可视区内。
 */
const rootDir = process.cwd();
const bundle = await build({
  entryPoints: ['tests/fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline', absWorkingDir: rootDir,
  plugins: [{
    name: 'r214-goal-anchor-browser-host',
    setup(builder) {
      builder.onResolve({ filter: /^(browser-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'r214' }));
      builder.onLoad({ filter: /.*/, namespace: 'r214' }, async () => ({ contents: await readFile('tests/browser-host.jsx', 'utf8'), loader: 'jsx', resolveDir: rootDir }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><style>body{font:16px system-ui;background:#f5f5f6;color:#252529;margin:0}main{max-width:780px;margin:40px auto;padding-bottom:300px}article{padding:20px;background:white;border-radius:12px;margin:20px 0;line-height:1.7}.composer{position:fixed;bottom:30px;width:780px;background:white;box-shadow:0 8px 40px #0002;border:1px solid #ddd;border-radius:14px;padding:14px;box-sizing:border-box}textarea{background:transparent;color:inherit;font:inherit;width:100%;border:0;resize:none}.actions{display:flex;justify-content:space-between}button{cursor:pointer}.katex-mathml{position:absolute;clip:rect(1px,1px,1px,1px);padding:0;border:0;height:1px;width:1px;overflow:hidden}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(html);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.R214_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-r214-edge');
await mkdir(evidenceDir, { recursive: true });

// R214 明确要求真实 Microsoft Edge（不使用 Playwright 自带 Chromium）。
const browser = await chromium.launch({ channel: process.env.R214_BROWSER_CHANNEL?.trim() || 'msedge', headless: true });
const browserVersion = browser.version();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.setDefaultTimeout(6000);
const errors = [];
page.on('pageerror', error => errors.push(error.stack ?? error.message));
page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
let passed = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS ${++passed}: ${name}`);
  } catch (error) {
    const reason = String(error?.stack || error).split('\n').slice(0, 4).join(' | ');
    failures.push({ name, reason: reason.slice(0, 1200) });
    console.error(`FAIL: ${name}: ${reason.slice(0, 900)}`);
  }
}

async function reset(viewport) {
  await page.setViewportSize(viewport);
  await page.evaluate(() => {
    const f = window.fixture;
    if (typeof f.unmountGoalDrawer === 'function') f.unmountGoalDrawer();
    if (typeof f.unmountGoalEdit === 'function') f.unmountGoalEdit();
    if (typeof f.unmountWorkbench === 'function') f.unmountWorkbench();
    f.removeGoal('a1');
    f.goalCalls.length = 0;
    f.setTheme('light');
  });
  await page.waitForTimeout(60);
}

async function seedAndMountDesktop(text, patch = {}) {
  await reset({ width: 1280, height: 800 });
  await page.evaluate(({ text, patch }) => {
    window.fixture.seedGoal('a1', text, patch);
    window.fixture.mountWorkbench();
  }, { text, patch });
  const panel = page.locator('[data-testid="session-goal-panel"]');
  await panel.waitFor({ state: 'visible' });
  return panel;
}

async function seedAndMountDrawer(text, patch = {}) {
  await reset({ width: 390, height: 844 });
  await page.evaluate(({ text, patch }) => {
    const f = window.fixture;
    if (typeof f.mountGoalDrawer !== 'function') throw new Error('测试夹具缺少真实手机底部抽屉挂载入口 mountGoalDrawer');
    f.seedGoal('a1', text, patch);
    f.mountGoalDrawer();
  }, { text, patch });
  const panel = page.locator('[data-testid="session-goal-panel"]');
  await panel.waitFor({ state: 'visible' });
  return panel;
}

const ORIGINAL_MD = '### 原始长期方向\n\n持续升级自检优化，不能退化成单批次任务清单：\n\n- 原始要求一：长期方向永远保留\n- **原始要求二**：不得删减或降低验收标准\n\n原始哨兵-ANCHOR-ORIGINAL';
const STAGE_MD = '### 当前阶段计划\n\n- 本批次：修复导出按钮并补充回归\n- **阶段哨兵-STAGE-PLAN**\n\n阶段完成后仍需回看原始长期方向。';
const PHONE_ORIGINAL_LONG = [
  '### 手机端原始长期目标',
  '',
  ...Array.from({ length: 18 }, (_, i) => `- 原始长期方向第 ${i + 1} 条：持续升级自检优化，保留全部用户原始要求与验收标准，绝不因为阶段计划迭代而丢失。`),
  '',
  '原始长文本尾部哨兵-ORIGINAL-END',
].join('\n');
const PHONE_STAGE_LONG = [
  '### 手机端当前阶段长计划',
  '',
  ...Array.from({ length: 22 }, (_, i) => `- 当前阶段里程碑第 ${i + 1} 条：整理本轮插单与资料，阶段计划可以继续更新，但原始目标锚点保持只读锁定。`),
  '',
  '阶段长文本尾部哨兵-STAGE-END',
].join('\n');

try {
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.fixture && !!document.querySelector('[data-testid="message-input-root"]'));

  await check('R214 Edge 桌面1280×800 查看态：异文顶部独立锁定区「原始目标（已锁定 · AI 不可改）」置顶、下方「当前阶段计划」，官方 Markdown 双区渲染且弹层不出界', async () => {
    const panel = await seedAndMountDesktop(STAGE_MD, {
      originalGoal: ORIGINAL_MD, originalGoalSetAt: Date.now() - 5000, originalGoalSource: 'user',
    });
    const original = panel.locator('[data-testid="goal-original-section"]');
    await original.waitFor({ state: 'visible' });
    const stage = panel.locator('[data-testid="goal-stage-section"]');
    await stage.waitFor({ state: 'visible' });
    const snapshot = await page.evaluate(() => {
      const panelEl = document.querySelector('[data-testid="session-goal-panel"]');
      const originalEl = panelEl.querySelector('[data-testid="goal-original-section"]');
      const stageEl = panelEl.querySelector('[data-testid="goal-stage-section"]');
      const panelRect = panelEl.getBoundingClientRect();
      const originalRect = originalEl.getBoundingClientRect();
      const stageRect = stageEl.getBoundingClientRect();
      return {
        panelText: panelEl.innerText,
        originalText: originalEl.innerText,
        stageText: stageEl.innerText,
        markdownCount: panelEl.querySelectorAll('[data-markdown="true"]').length,
        originalHeadings: [...originalEl.querySelectorAll('[data-md-block="heading"]')].map(node => node.textContent),
        stageHeadings: [...stageEl.querySelectorAll('[data-md-block="heading"]')].map(node => node.textContent),
        lockIndicator: !!originalEl.querySelector('[data-icon="Lock"]'),
        originalBeforeStage: !!(originalEl.compareDocumentPosition(stageEl) & Node.DOCUMENT_POSITION_FOLLOWING),
        originalRect: { top: originalRect.top, bottom: originalRect.bottom, left: originalRect.left, right: originalRect.right },
        stageRect: { top: stageRect.top, bottom: stageRect.bottom, left: stageRect.left, right: stageRect.right },
        panelRect: { top: panelRect.top, bottom: panelRect.bottom, left: panelRect.left, right: panelRect.right, width: panelRect.width },
        docWidth: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
        shellRect: (() => { const r = document.querySelector('[data-testid="goal-shell"]').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; })(),
      };
    });
    assert.ok(snapshot.panelText.includes('原始目标（已锁定 · AI 不可改）'), '原始目标锁定分区标题必须清晰可见');
    assert.ok(snapshot.panelText.includes('当前阶段计划'), '下方必须清晰标注当前阶段计划');
    assert.ok(snapshot.originalText.includes('原始哨兵-ANCHOR-ORIGINAL'));
    assert.ok(snapshot.originalText.includes('原始要求一：长期方向永远保留'));
    assert.ok(!snapshot.originalText.includes('阶段哨兵-STAGE-PLAN'), '原始目标区不得混入阶段计划');
    assert.ok(snapshot.stageText.includes('阶段哨兵-STAGE-PLAN'));
    assert.ok(snapshot.stageText.includes('本批次：修复导出按钮并补充回归'));
    assert.ok(!snapshot.stageText.includes('原始哨兵-ANCHOR-ORIGINAL'), '阶段计划区不得混入原始目标');
    assert.equal(snapshot.markdownCount, 2, '异文必须两区各自经官方 Markdown 渲染');
    assert.equal(snapshot.originalHeadings[0], '原始长期方向');
    assert.equal(snapshot.stageHeadings[0], '当前阶段计划');
    assert.equal(snapshot.lockIndicator, true, '原始目标区必须带锁标识');
    assert.equal(snapshot.originalBeforeStage, true, '原始目标必须在当前阶段计划之前');
    assert.ok(snapshot.originalRect.bottom <= snapshot.stageRect.top + 1, '原始目标区与阶段计划区上下分区不重叠');
    assert.ok(snapshot.originalRect.left >= snapshot.panelRect.left - 1 && snapshot.originalRect.right <= snapshot.panelRect.right + 1);
    assert.ok(snapshot.panelRect.left >= 0 && snapshot.panelRect.right <= 1280 && snapshot.panelRect.top >= 0 && snapshot.panelRect.bottom <= 800, `桌面弹层不得超出 1280×800：${JSON.stringify(snapshot.panelRect)}`);
    assert.ok(snapshot.shellRect.bottom <= 800 && snapshot.shellRect.top >= 0);
    assert.deepEqual(snapshot.docWidth, [1280, 1280], '桌面无横向溢出');
    await page.screenshot({ path: join(evidenceDir, 'r214-desktop-view.png') });
  });

  await check('R214 Edge 桌面查看态同文去重：只渲染一份目标内容并附轻标签「原始目标已锁定」，旧文档无 originalGoal 同样单份不重复', async () => {
    const SAME = '同一目标正文：持续升级自检优化，原始目标与阶段计划初始一致。唯一哨兵-SAME-ONCE';
    const panel = await seedAndMountDesktop(SAME, {
      originalGoal: SAME, originalGoalSetAt: Date.now() - 1000, originalGoalSource: 'user',
    });
    await panel.getByText('原始目标已锁定', { exact: true }).waitFor({ state: 'visible' });
    let snapshot = await page.evaluate(() => {
      const panelEl = document.querySelector('[data-testid="session-goal-panel"]');
      return {
        text: panelEl.innerText,
        markdownCount: panelEl.querySelectorAll('[data-markdown="true"]').length,
        originalSections: panelEl.querySelectorAll('[data-testid="goal-original-section"]').length,
        stageSections: panelEl.querySelectorAll('[data-testid="goal-stage-section"]').length,
        occurrences: panelEl.innerText.split('唯一哨兵-SAME-ONCE').length - 1,
      };
    });
    assert.equal(snapshot.originalSections, 0, '同文不应再拆成原始目标独立分区');
    assert.equal(snapshot.stageSections, 0);
    assert.equal(snapshot.markdownCount, 1, '同文只渲染一份官方 Markdown');
    assert.equal(snapshot.occurrences, 1, '同文目标内容只出现一次，不重复占屏');
    assert.ok(snapshot.text.includes('原始目标已锁定'), '同文附轻标签「原始目标已锁定」');
    assert.ok(!snapshot.text.includes('原始目标（已锁定 · AI 不可改）'), '同文不渲染重型双区标题');
    assert.ok(!snapshot.text.includes('当前阶段计划'), '同文不重复贴当前阶段计划标题');

    // 旧文档（无 originalGoal）无损读取：只渲染一份原正文。
    await page.evaluate(() => {
      window.fixture.seedGoal('a1', '旧文档唯一正文：未升级前的目标也能正常查看。旧哨兵-LEGACY-ONCE', {
        originalGoal: undefined, originalGoalSetAt: undefined, originalGoalSource: undefined,
      });
    });
    await page.waitForFunction(() => document.querySelector('[data-testid="session-goal-panel"]')?.innerText.includes('旧哨兵-LEGACY-ONCE'));
    snapshot = await page.evaluate(() => {
      const panelEl = document.querySelector('[data-testid="session-goal-panel"]');
      return {
        text: panelEl.innerText,
        markdownCount: panelEl.querySelectorAll('[data-markdown="true"]').length,
        originalSections: panelEl.querySelectorAll('[data-testid="goal-original-section"]').length,
        occurrences: panelEl.innerText.split('旧哨兵-LEGACY-ONCE').length - 1,
      };
    });
    assert.equal(snapshot.originalSections, 0);
    assert.equal(snapshot.markdownCount, 1);
    assert.equal(snapshot.occurrences, 1);
  });

  await check('R214 Edge 桌面编辑态异文双区：点击「编辑」出现「原始目标（锚点）」「当前阶段计划」两个输入区，分开保存分别落盘并写入 history', async () => {
    const OLD_ORIGINAL = '旧原始目标锚点：持续升级自检优化，长期方向不可丢。';
    const OLD_STAGE = '旧阶段计划：只做当前批次。';
    const NEW_ORIGINAL = '用户修订后的原始目标锚点：持续升级自检优化并保留长期验收标准。';
    const NEW_STAGE = '### 新当前阶段计划\n\n- 完成原始目标锚点与阶段计划分开保存';
    const panel = await seedAndMountDesktop(OLD_STAGE, {
      originalGoal: OLD_ORIGINAL, originalGoalSetAt: 1700000000000, originalGoalSource: 'user', revision: 3,
    });
    await page.getByRole('button', { name: '编辑会话目标', exact: true }).click();
    const originalInput = page.getByRole('textbox', { name: '原始目标（锚点）', exact: true });
    const stageInput = page.getByRole('textbox', { name: '当前阶段计划', exact: true });
    await originalInput.waitFor({ state: 'visible' });
    await stageInput.waitFor({ state: 'visible' });
    assert.equal(await originalInput.inputValue(), OLD_ORIGINAL);
    assert.equal(await stageInput.inputValue(), OLD_STAGE);
    assert.equal(await page.getByRole('textbox', { name: '会话目标全文', exact: true }).count(), 0, '异文默认直接显示两块独立输入区');
    const before = Date.now();
    await originalInput.fill(NEW_ORIGINAL);
    await stageInput.fill(NEW_STAGE);
    await page.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(({ original, stage }) => window.fixture.goalCalls.some(call => call.action === 'update' && call.originalGoal === original && call.text === stage), { original: NEW_ORIGINAL, stage: NEW_STAGE });
    await page.getByRole('button', { name: '编辑会话目标', exact: true }).waitFor({ state: 'visible' });
    const saved = await page.evaluate(() => window.fixture.goalDoc('a1'));
    assert.equal(saved.text, NEW_STAGE, '阶段计划保存到 text');
    assert.equal(saved.originalGoal, NEW_ORIGINAL, '修订后的原始目标保存到 originalGoal');
    assert.equal(saved.originalGoalSource, 'user');
    assert.ok(typeof saved.originalGoalSetAt === 'number' && saved.originalGoalSetAt >= before, '用户显式修订原始目标刷新 originalGoalSetAt');
    const lastHistory = saved.history.at(-1);
    assert.equal(lastHistory.text, NEW_STAGE);
    assert.equal(lastHistory.originalGoal, NEW_ORIGINAL, '原始目标修订写入 history 留痕');
    assert.equal(lastHistory.source, 'user');
    const viewText = await panel.innerText();
    assert.ok(viewText.includes('原始目标（已锁定 · AI 不可改）'));
    assert.ok(viewText.includes(NEW_ORIGINAL));
    assert.ok(viewText.includes('完成原始目标锚点与阶段计划分开保存'), '保存后查看态应经官方 Markdown 渲染新的阶段计划正文');
    assert.ok(!viewText.includes(OLD_ORIGINAL), '旧锚点已被用户明确修订，不再作为当前锚点显示');
    await page.screenshot({ path: join(evidenceDir, 'r214-desktop-view-after-edit.png') });
  });

  await check('R214 Edge 桌面仅改当前阶段计划：保存请求不携带 originalGoal，原锚点值/时间戳/AI 来源原样保留', async () => {
    const LOCKED = '只读锁定的 AI 自启原始目标锚点：长期方向不可改。';
    const OLD_STAGE = '旧阶段计划：待调整。';
    const NEW_STAGE = '仅调整后的当前阶段计划：新的插单已整理进来。';
    const OLD_SET_AT = 1700000000123;
    await seedAndMountDesktop(OLD_STAGE, {
      originalGoal: LOCKED, originalGoalSetAt: OLD_SET_AT, originalGoalSource: 'ai', origin: 'ai', revision: 2,
    });
    await page.getByRole('button', { name: '编辑会话目标', exact: true }).click();
    const stageInput = page.getByRole('textbox', { name: '当前阶段计划', exact: true });
    await stageInput.waitFor({ state: 'visible' });
    await stageInput.fill(NEW_STAGE);
    await page.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(stage => window.fixture.goalCalls.some(call => call.action === 'update' && call.text === stage), NEW_STAGE);
    const result = await page.evaluate(() => {
      const calls = window.fixture.goalCalls.filter(call => call.action === 'update');
      return { lastCall: calls.at(-1), doc: window.fixture.goalDoc('a1') };
    });
    assert.equal(result.lastCall.text, NEW_STAGE);
    assert.equal(Object.prototype.hasOwnProperty.call(result.lastCall, 'originalGoal'), false, '只改阶段计划时面板不得传 originalGoal 误刷新锚点');
    assert.equal(result.doc.text, NEW_STAGE);
    assert.equal(result.doc.originalGoal, LOCKED, '原始目标锚点原样保留');
    assert.equal(result.doc.originalGoalSetAt, OLD_SET_AT, '未修订原始目标不得刷新 originalGoalSetAt');
    assert.equal(result.doc.originalGoalSource, 'ai', '未修订原始目标不得改写 originalGoalSource');
    const lastHistory = result.doc.history.at(-1);
    assert.equal(lastHistory.text, NEW_STAGE);
    assert.equal(lastHistory.originalGoal, undefined, '仅阶段计划更新的 history 条目不冒充锚点修订');
  });

  await check('R214 Edge 桌面同文编辑：默认单输入框同步编辑；勾选「分开编辑原始目标与当前阶段计划」后展开两块且草稿已同步，可分别改写保存', async () => {
    const SAME = '同文初始目标：持续升级自检优化。';
    await seedAndMountDesktop(SAME, {
      originalGoal: SAME, originalGoalSetAt: 1700000000000, originalGoalSource: 'user', revision: 1,
    });
    await page.getByRole('button', { name: '编辑会话目标', exact: true }).click();
    const linked = page.getByRole('textbox', { name: '会话目标全文', exact: true });
    await linked.waitFor({ state: 'visible' });
    assert.equal(await page.getByRole('textbox', { name: '原始目标（锚点）', exact: true }).count(), 0, '同文默认同步编辑，不先拆两块');
    assert.equal(await page.getByRole('textbox', { name: '当前阶段计划', exact: true }).count(), 0);
    const toggle = page.getByRole('switch', { name: '分开编辑原始目标与当前阶段计划', exact: true });
    await toggle.waitFor({ state: 'visible' });
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    const SYNCED = '同步改写后的目标：原始目标与阶段计划起初一起更新。';
    await linked.fill(SYNCED);
    await toggle.click();
    const originalInput = page.getByRole('textbox', { name: '原始目标（锚点）', exact: true });
    const stageInput = page.getByRole('textbox', { name: '当前阶段计划', exact: true });
    await originalInput.waitFor({ state: 'visible' });
    await stageInput.waitFor({ state: 'visible' });
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    assert.equal(await originalInput.inputValue(), SYNCED, '展开分开编辑后原始目标输入框继承同步草稿');
    assert.equal(await stageInput.inputValue(), SYNCED, '展开分开编辑后阶段计划输入框继承同步草稿');
    const SEPARATE_ORIGINAL = '展开后单独修订的原始目标锚点。';
    const SEPARATE_STAGE = '展开后单独修订的当前阶段计划。';
    await originalInput.fill(SEPARATE_ORIGINAL);
    await stageInput.fill(SEPARATE_STAGE);
    await page.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(({ original, stage }) => window.fixture.goalCalls.some(call => call.action === 'update' && call.originalGoal === original && call.text === stage), { original: SEPARATE_ORIGINAL, stage: SEPARATE_STAGE });
    const doc = await page.evaluate(() => window.fixture.goalDoc('a1'));
    assert.equal(doc.originalGoal, SEPARATE_ORIGINAL);
    assert.equal(doc.text, SEPARATE_STAGE);
    assert.equal(doc.history.at(-1).originalGoal, SEPARATE_ORIGINAL);
    assert.equal(doc.history.at(-1).text, SEPARATE_STAGE);
  });

  await check('R214 Edge 手机390×844 查看态真实底部抽屉：异文双区清晰、长文本可滚到底无裁切、无横向溢出、固定按钮始终在可视区', async () => {
    const panel = await seedAndMountDrawer(PHONE_STAGE_LONG, {
      originalGoal: PHONE_ORIGINAL_LONG, originalGoalSetAt: Date.now() - 5000, originalGoalSource: 'user',
    });
    await panel.locator('[data-testid="goal-original-section"]').waitFor({ state: 'visible' });
    const initial = await page.evaluate(() => {
      const panelEl = document.querySelector('[data-testid="session-goal-panel"]');
      const scroll = panelEl.querySelector('[data-testid="goal-panel-scroll"]');
      const drawer = document.querySelector('[data-testid="goal-drawer"]');
      const rect = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      const buttonLabels = ['暂停目标模式', '编辑会话目标', '清除会话目标'];
      return {
        docWidth: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
        panel: rect(panelEl),
        drawer: drawer ? rect(drawer) : null,
        scroll: rect(scroll),
        scrollMetrics: { clientHeight: scroll.clientHeight, scrollHeight: scroll.scrollHeight, clientWidth: scroll.clientWidth, scrollWidth: scroll.scrollWidth },
        contentWidth: [scroll.querySelector('[data-scroll-content]').clientWidth, scroll.querySelector('[data-scroll-content]').scrollWidth],
        panelWidth: [panelEl.clientWidth, panelEl.scrollWidth],
        buttons: buttonLabels.map(label => { const el = panelEl.querySelector(`[aria-label="${label}"]`); return el ? { label, rect: rect(el), visibility: getComputedStyle(el).visibility } : { label, missing: true }; }),
        originalHeadings: [...panelEl.querySelectorAll('[data-testid="goal-original-section"] [data-md-block="heading"]')].map(n => n.textContent),
        stageHeadings: [...panelEl.querySelectorAll('[data-testid="goal-stage-section"] [data-md-block="heading"]')].map(n => n.textContent),
        text: panelEl.innerText,
      };
    });
    assert.deepEqual(initial.docWidth, [390, 390], '手机页面根无横向溢出');
    assert.ok(initial.drawer, '必须挂载在真实手机底部抽屉壳体内');
    assert.ok(initial.drawer.left >= -1 && initial.drawer.right <= 391 && initial.drawer.bottom <= 845 && initial.drawer.top >= 0, `手机抽屉必须在 390×844 可视区内：${JSON.stringify(initial.drawer)}`);
    assert.ok(initial.panel.left >= -1 && initial.panel.right <= 391 && initial.panel.top >= 0 && initial.panel.bottom <= 845, `目标面板不得超出 390×844：${JSON.stringify(initial.panel)}`);
    assert.ok(initial.panelWidth[1] <= initial.panelWidth[0] + 1, `面板不得横向溢出：${JSON.stringify(initial.panelWidth)}`);
    assert.ok(initial.contentWidth[1] <= initial.contentWidth[0] + 1, `滚动内容不得横向溢出：${JSON.stringify(initial.contentWidth)}`);
    assert.ok(initial.scrollMetrics.scrollWidth <= initial.scrollMetrics.clientWidth + 1);
    assert.ok(initial.scrollMetrics.clientHeight > 80, '滚动区应有可用高度，不得塌陷');
    assert.ok(initial.scrollMetrics.scrollHeight > initial.scrollMetrics.clientHeight + 20, `长文本双区必须可纵向滚动：${JSON.stringify(initial.scrollMetrics)}`);
    assert.ok(initial.text.includes('原始目标（已锁定 · AI 不可改）'));
    assert.ok(initial.text.includes('当前阶段计划'));
    assert.deepEqual(initial.originalHeadings, ['手机端原始长期目标']);
    assert.deepEqual(initial.stageHeadings, ['手机端当前阶段长计划']);
    for (const button of initial.buttons) {
      assert.ok(!button.missing, `手机查看态缺少按钮 ${button.label}`);
      assert.ok(button.rect.left >= -1 && button.rect.right <= 391 && button.rect.top >= 0 && button.rect.bottom <= 845, `按钮必须在可视区内：${button.label} ${JSON.stringify(button.rect)}`);
    }
    await page.screenshot({ path: join(evidenceDir, 'r214-mobile-view-top.png') });
    const scrolled = await page.evaluate(() => {
      const panelEl = document.querySelector('[data-testid="session-goal-panel"]');
      const scroll = panelEl.querySelector('[data-testid="goal-panel-scroll"]');
      scroll.scrollTop = scroll.scrollHeight;
      const stage = panelEl.querySelector('[data-testid="goal-stage-section"]');
      const stageRect = stage.getBoundingClientRect();
      const scrollRect = scroll.getBoundingClientRect();
      const editBtn = panelEl.querySelector('[aria-label="编辑会话目标"]').getBoundingClientRect();
      return {
        scrollTop: scroll.scrollTop,
        maxScroll: scroll.scrollHeight - scroll.clientHeight,
        stageTailVisible: stageRect.bottom <= scrollRect.bottom + 1 && stageRect.bottom > scrollRect.top,
        stageRectBottom: stageRect.bottom,
        scrollRectBottom: scrollRect.bottom,
        stageText: stage.innerText,
        editButtonRect: { top: editBtn.top, bottom: editBtn.bottom },
        docWidth: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
      };
    });
    assert.ok(scrolled.scrollTop > 0 && scrolled.scrollTop >= scrolled.maxScroll - 1, `应能真实滚动到底：${JSON.stringify(scrolled)}`);
    assert.equal(scrolled.stageTailVisible, true, `滚到底后阶段计划尾部哨兵必须落在滚动可视区内：${JSON.stringify(scrolled)}`);
    assert.ok(scrolled.stageText.includes('阶段长文本尾部哨兵-STAGE-END'));
    assert.ok(scrolled.editButtonRect.top >= 0 && scrolled.editButtonRect.bottom <= 844, '滚动后固定操作按钮仍钉在手机可视区内');
    assert.deepEqual(scrolled.docWidth, [390, 390]);
    await page.screenshot({ path: join(evidenceDir, 'r214-mobile-view-bottom.png') });
  });

  await check('R214 Edge 手机390×844 编辑态长文本：双输入区可滚动无裁切、无横向溢出，固定「取消编辑/保存会话目标」按钮不挤出可视区，保存分别落盘', async () => {
    await seedAndMountDrawer(PHONE_STAGE_LONG, {
      originalGoal: PHONE_ORIGINAL_LONG, originalGoalSetAt: 1700000000000, originalGoalSource: 'user', revision: 2,
    });
    await page.getByRole('button', { name: '编辑会话目标', exact: true }).click();
    const originalInput = page.getByRole('textbox', { name: '原始目标（锚点）', exact: true });
    const stageInput = page.getByRole('textbox', { name: '当前阶段计划', exact: true });
    await originalInput.waitFor({ state: 'visible' });
    await stageInput.waitFor({ state: 'visible' });
    assert.equal(await originalInput.inputValue(), PHONE_ORIGINAL_LONG);
    assert.equal(await stageInput.inputValue(), PHONE_STAGE_LONG);
    const layout = await page.evaluate(() => {
      const panelEl = document.querySelector('[data-testid="session-goal-panel"]');
      const scroll = panelEl.querySelector('[data-testid="goal-panel-scroll"]');
      const rect = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      const inputs = [...panelEl.querySelectorAll('textarea')].map(el => ({ label: el.getAttribute('aria-label'), rect: rect(el), valueLength: el.value.length }));
      const buttonLabels = ['取消编辑会话目标', '保存会话目标'];
      return {
        docWidth: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
        panel: rect(panelEl),
        panelWidth: [panelEl.clientWidth, panelEl.scrollWidth],
        scroll: rect(scroll),
        scrollMetrics: { clientHeight: scroll.clientHeight, scrollHeight: scroll.scrollHeight, clientWidth: scroll.clientWidth, scrollWidth: scroll.scrollWidth },
        inputs,
        buttons: buttonLabels.map(label => { const el = panelEl.querySelector(`[aria-label="${label}"]`); return el ? { label, rect: rect(el) } : { label, missing: true }; }),
        hasOldActionButton: !!panelEl.querySelector('[aria-label="暂停目标模式"]'),
      };
    });
    assert.deepEqual(layout.docWidth, [390, 390], '手机编辑态页面根无横向溢出');
    assert.ok(layout.panel.left >= -1 && layout.panel.right <= 391 && layout.panel.top >= 0 && layout.panel.bottom <= 845, `编辑面板不得超出 390×844：${JSON.stringify(layout.panel)}`);
    assert.ok(layout.panelWidth[1] <= layout.panelWidth[0] + 1, `编辑面板不得横向溢出：${JSON.stringify(layout.panelWidth)}`);
    assert.equal(layout.inputs.length, 2, '异文手机编辑态必须有两块可编辑输入区');
    for (const input of layout.inputs) {
      assert.ok(input.rect.left >= layout.panel.left - 1 && input.rect.right <= layout.panel.right + 1, `输入区不得横向超出面板：${input.label}`);
      assert.ok(input.rect.width > 200 && input.rect.height >= 96, `输入区应有可读尺寸，不得被压扁：${input.label} ${JSON.stringify(input.rect)}`);
    }
    assert.ok(layout.scrollMetrics.clientHeight > 100, '编辑态滚动区应有可用高度');
    assert.ok(layout.scrollMetrics.scrollHeight > layout.scrollMetrics.clientHeight + 20, `长文本双输入区必须撑开并由外层抽屉滚动，不得挤成不可滚动裁切：${JSON.stringify(layout.scrollMetrics)}`);
    assert.ok(layout.scrollMetrics.scrollWidth <= layout.scrollMetrics.clientWidth + 1, '编辑态滚动内容不得横向溢出');
    assert.equal(layout.hasOldActionButton, false, '编辑态头部应切换为取消编辑/保存，不同时堆叠原操作按钮');
    for (const button of layout.buttons) {
      assert.ok(!button.missing, `编辑态缺少固定按钮 ${button.label}`);
      assert.ok(button.rect.left >= -1 && button.rect.right <= 391 && button.rect.top >= 0 && button.rect.bottom <= 845, `编辑态按钮必须在可视区内：${button.label} ${JSON.stringify(button.rect)}`);
    }
    await page.screenshot({ path: join(evidenceDir, 'r214-mobile-edit-top.png') });

    const NEW_MOBILE_ORIGINAL = `${PHONE_ORIGINAL_LONG}\n\n用户手机端补充：原始锚点手动修订。`;
    const NEW_MOBILE_STAGE = `${PHONE_STAGE_LONG}\n\n用户手机端补充：阶段计划继续推进。`;
    await originalInput.fill(NEW_MOBILE_ORIGINAL);
    await stageInput.fill(NEW_MOBILE_STAGE);
    const afterFill = await page.evaluate(() => {
      const panelEl = document.querySelector('[data-testid="session-goal-panel"]');
      const scroll = panelEl.querySelector('[data-testid="goal-panel-scroll"]');
      const rect = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
      const buttons = ['取消编辑会话目标', '保存会话目标'].map(label => ({ label, rect: rect(panelEl.querySelector(`[aria-label="${label}"]`)) }));
      return {
        scrollMetrics: { clientHeight: scroll.clientHeight, scrollHeight: scroll.scrollHeight, clientWidth: scroll.clientWidth, scrollWidth: scroll.scrollWidth },
        inputs: [...panelEl.querySelectorAll('textarea')].map(el => ({ label: el.getAttribute('aria-label'), rect: rect(el), valueLength: el.value.length })),
        buttons,
        docWidth: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
        preScroll: scroll.scrollTop,
      };
    });
    assert.deepEqual(afterFill.docWidth, [390, 390]);
    assert.ok(afterFill.scrollMetrics.scrollHeight > afterFill.scrollMetrics.clientHeight + 20, '长文本填充后外层滚动器仍可滚动');
    assert.ok(afterFill.scrollMetrics.scrollWidth <= afterFill.scrollMetrics.clientWidth + 1);
    for (const input of afterFill.inputs) {
      assert.ok(input.rect.left >= layout.panel.left - 1 && input.rect.right <= layout.panel.right + 1, `长文本填充后输入区不得横向溢出：${input.label}`);
      assert.ok(input.valueLength > 900, '长文本草稿完整保留在输入区，不截断');
    }
    // 程序化滚动外层滚动器到中段/底部，验证内容可达且固定按钮不随滚动跑出视口。
    const scrolled = await page.evaluate(() => {
      const panelEl = document.querySelector('[data-testid="session-goal-panel"]');
      const scroll = panelEl.querySelector('[data-testid="goal-panel-scroll"]');
      scroll.scrollTop = Math.floor(scroll.scrollHeight / 2);
      const mid = scroll.scrollTop;
      const stageEl = [...panelEl.querySelectorAll('textarea')].find(el => el.getAttribute('aria-label') === '当前阶段计划');
      const sr = scroll.getBoundingClientRect();
      const rect = el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
      return {
        mid,
        maxScroll: scroll.scrollHeight - scroll.clientHeight,
        scrollRect: rect(scroll),
        stageRect: rect(stageEl),
        buttons: ['取消编辑会话目标', '保存会话目标'].map(label => ({ label, rect: rect(panelEl.querySelector(`[aria-label="${label}"]`)) })),
      };
    });
    assert.ok(scrolled.mid > 0 && scrolled.mid < scrolled.maxScroll, `应存在真实可滚动区间：${JSON.stringify(scrolled)}`);
    for (const button of scrolled.buttons) {
      assert.ok(button.rect.top >= 0 && button.rect.bottom <= 844 && button.rect.left >= 0 && button.rect.right <= 390, `滚动后固定按钮不得跑出 390×844 可视区：${button.label} ${JSON.stringify(button.rect)}`);
      assert.ok(button.rect.bottom <= scrolled.scrollRect.top + 1, `固定按钮应位于滚动区之上不被内容顶走：${button.label}`);
    }
    await page.screenshot({ path: join(evidenceDir, 'r214-mobile-edit-scrolled.png') });

    await page.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(({ original, stage }) => window.fixture.goalCalls.some(call => call.action === 'update' && call.originalGoal === original && call.text === stage), { original: NEW_MOBILE_ORIGINAL, stage: NEW_MOBILE_STAGE });
    await page.getByRole('button', { name: '编辑会话目标', exact: true }).waitFor({ state: 'visible' });
    const saved = await page.evaluate(() => window.fixture.goalDoc('a1'));
    assert.equal(saved.originalGoal, NEW_MOBILE_ORIGINAL, '手机端保存的原始目标完整无截断');
    assert.equal(saved.text, NEW_MOBILE_STAGE, '手机端保存的阶段计划完整无截断');
    assert.equal(saved.history.at(-1).originalGoal, NEW_MOBILE_ORIGINAL);
    assert.equal(saved.history.at(-1).text, NEW_MOBILE_STAGE);
    await page.screenshot({ path: join(evidenceDir, 'r214-mobile-view-saved.png') });
  });
} finally {
  await browser.close();
  server.close();
}

console.log(JSON.stringify({ edge: true, browserVersion, checks: passed, failures: failures.length, evidenceDir, errors }, null, 2));
if (errors.length) {
  console.error(`R214 Edge page errors: ${errors.slice(0, 5).join(' | ')}`);
  process.exit(1);
}
if (failures.length) process.exit(1);
