import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

/**
 * R214（session-workbench v0.8.21）真实 Microsoft Edge UI 回归（返工后最终边界）：
 * - GoalPanel（胶囊弹层）严格恪守 R36 只读：永远仅暂停/继续 + 清除两个正交按钮，无编辑按钮/Pencil/输入框/开关；
 *   R214 只读双层：异文 Lock+「原始目标（已锁定 · AI 不可改）」+ 官方 Markdown 置顶、分隔线、Target+「当前阶段计划」+ Markdown；
 *   同文单份 Markdown + goal-anchor-badge「原始目标已锁定」；历史旧文档无 originalGoal 与 v0.8.20 完全一致仅一份 Markdown。
 * - GoalEditScreen（Command Center 全屏编辑屏）承载全部 R214 双字段手动编辑：同文默认同步 + 开关展开分开、
 *   异文直接双输入、仅改阶段不传 originalGoal、改锚点传 originalGoal、空白锚点拦截、SW-1 远程更新防丢双草稿、
 *   RPC 失败脱敏并保留双草稿；桌面 1280×800 与手机 390×844 真实 Edge 两入口全部实测。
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
page.setDefaultTimeout(6500);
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
    if (typeof f.unmountR214GoalEdit === 'function') f.unmountR214GoalEdit();
    if (typeof f.unmountGoalDrawer === 'function') f.unmountGoalDrawer();
    if (typeof f.unmountGoalEdit === 'function') f.unmountGoalEdit();
    if (typeof f.unmountWorkbench === 'function') f.unmountWorkbench();
    f.removeGoal('a1');
    f.goalCalls.length = 0;
    f.setTheme('light');
  });
  await page.waitForTimeout(70);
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

async function seedAndMountEdit(viewport, text, patch = {}) {
  await reset(viewport);
  await page.evaluate(({ text, patch }) => {
    const f = window.fixture;
    if (typeof f.mountR214GoalEdit !== 'function') throw new Error('测试夹具缺少 Command Center GoalEditScreen 挂载入口 mountR214GoalEdit');
    f.seedGoal('a1', text, patch);
    f.mountR214GoalEdit();
  }, { text, patch });
  const host = page.locator('[data-testid="r214-goal-edit-host"]');
  await host.waitFor({ state: 'visible' });
  return host;
}

const rectOf = async (locator) => locator.evaluate(el => {
  const r = el.getBoundingClientRect();
  return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
});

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
const DESKTOP_LONG_ORIGINAL = `${PHONE_ORIGINAL_LONG}\n\n${Array.from({ length: 12 }, (_, i) => `- 桌面原始长文追加第 ${i + 1} 条：长期方向不因交付批次结束而关闭。`).join('\n')}\n\n桌面原始尾部-ORIGINAL-DESKTOP-END`;
const DESKTOP_LONG_STAGE = `${PHONE_STAGE_LONG}\n\n${Array.from({ length: 14 }, (_, i) => `- 桌面阶段长文追加第 ${i + 1} 条：阶段计划持续整理，仍须回到原始目标逐条核对。`).join('\n')}\n\n桌面阶段尾部-STAGE-DESKTOP-END`;

async function assertPanelReadOnlyButtons(panel, tag) {
  const labels = await panel.locator('[role="button"]').evaluateAll(nodes => nodes.map(el => el.getAttribute('aria-label')));
  assert.deepEqual(labels, ['暂停目标模式', '清除会话目标'], `${tag}: R36 只读面板顶部必须严格仅 2 个正交按钮（暂停/继续、清除）`);
  assert.equal(await panel.locator('[aria-label="编辑会话目标"]').count(), 0, `${tag}: 反向断言绝无「编辑会话目标」按钮`);
  assert.equal(await panel.locator('[data-icon="Pencil"]').count(), 0, `${tag}: 反向断言绝无 Pencil 图标（编辑入口已收回）`);
  assert.equal(await panel.locator('textarea').count(), 0, `${tag}: 只读面板零输入框`);
  assert.equal(await panel.locator('[role="switch"]').count(), 0, `${tag}: 只读面板零开关`);
  assert.equal(await panel.locator('[aria-label="保存会话目标"], [aria-label="取消编辑会话目标"]').count(), 0, `${tag}: 只读面板零保存/取消编辑按钮`);
}

try {
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.fixture && !!document.querySelector('[data-testid="message-input-root"]'));

  // ===================== GoalPanel（胶囊弹层）R36 只读 + R214 双层只读展示 =====================
  await check('R214 Edge 桌面1280×800 GoalPanel只读：异文 Lock+「原始目标（已锁定 · AI 不可改）」+Markdown 置顶、分隔线、Target+「当前阶段计划」+Markdown；严格仅暂停/清除两按钮，无编辑按钮/Pencil/输入框/开关', async () => {
    const panel = await seedAndMountDesktop(STAGE_MD, {
      originalGoal: ORIGINAL_MD, originalGoalSetAt: Date.now() - 5000, originalGoalSource: 'user',
    });
    const original = panel.locator('[data-testid="goal-original-section"]');
    await original.waitFor({ state: 'visible' });
    const stage = panel.locator('[data-testid="goal-stage-section"]');
    await stage.waitFor({ state: 'visible' });
    await assertPanelReadOnlyButtons(panel, '桌面弹层');
    const snapshot = await page.evaluate(() => {
      const panelEl = document.querySelector('[data-testid="session-goal-panel"]');
      const originalEl = panelEl.querySelector('[data-testid="goal-original-section"]');
      const stageEl = panelEl.querySelector('[data-testid="goal-stage-section"]');
      const dividerEl = panelEl.querySelector('[data-testid="goal-stage-divider"]');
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
        targetIndicator: !!stageEl.querySelector('[data-icon="Target"]'),
        originalBeforeDivider: !!dividerEl && !!(originalEl.compareDocumentPosition(dividerEl) & Node.DOCUMENT_POSITION_FOLLOWING),
        dividerBeforeStage: !!dividerEl && !!(dividerEl.compareDocumentPosition(stageEl) & Node.DOCUMENT_POSITION_FOLLOWING),
        originalRect: { top: originalRect.top, bottom: originalRect.bottom, left: originalRect.left, right: originalRect.right },
        stageRect: { top: stageRect.top, bottom: stageRect.bottom, left: stageRect.left, right: stageRect.right },
        panelRect: { top: panelRect.top, bottom: panelRect.bottom, left: panelRect.left, right: panelRect.right, width: panelRect.width },
        docWidth: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
        shellRect: (() => { const r = document.querySelector('[data-testid="goal-shell"]').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; })(),
        buttonCount: panelEl.querySelectorAll('[data-testid="goal-panel-header"] [role="button"]').length,
      };
    });
    assert.equal(snapshot.buttonCount, 2, '顶部操作栏严格只有 2 个正交按钮');
    assert.ok(snapshot.panelText.includes('原始目标（已锁定 · AI 不可改）'), '原始目标锁定分区标题必须清晰可见');
    assert.ok(snapshot.panelText.includes('当前阶段计划'), '下方必须清晰标注当前阶段计划');
    assert.ok(snapshot.originalText.includes('原始哨兵-ANCHOR-ORIGINAL'));
    assert.ok(snapshot.originalText.includes('原始要求一：长期方向永远保留'));
    assert.ok(!snapshot.originalText.includes('阶段哨兵-STAGE-PLAN'), '原始目标区不得混入阶段计划');
    assert.ok(snapshot.stageText.includes('阶段哨兵-STAGE-PLAN'));
    assert.ok(snapshot.stageText.includes('本批次：修复导出按钮并补充回归'));
    assert.ok(!snapshot.stageText.includes('原始哨兵-ANCHOR-ORIGINAL'), '阶段计划区不得混入原始目标');
    assert.equal(snapshot.markdownCount, 2, '异文只读双区必须各自经官方 Markdown 渲染');
    assert.deepEqual(snapshot.originalHeadings, ['原始长期方向']);
    assert.deepEqual(snapshot.stageHeadings, ['当前阶段计划']);
    assert.equal(snapshot.lockIndicator, true, '原始目标区必须带 Lock 标识');
    assert.equal(snapshot.targetIndicator, true, '当前阶段计划区必须带 Target 标识');
    assert.equal(snapshot.originalBeforeDivider, true, '原始目标必须在分隔线之前');
    assert.equal(snapshot.dividerBeforeStage, true, '分隔线必须在当前阶段计划之前');
    assert.ok(snapshot.originalRect.bottom <= snapshot.stageRect.top + 1, '原始目标区与阶段计划区上下分区不重叠');
    assert.ok(snapshot.originalRect.left >= snapshot.panelRect.left - 1 && snapshot.originalRect.right <= snapshot.panelRect.right + 1);
    assert.ok(snapshot.panelRect.left >= 0 && snapshot.panelRect.right <= 1280 && snapshot.panelRect.top >= 0 && snapshot.panelRect.bottom <= 800, `桌面弹层不得超出 1280×800：${JSON.stringify(snapshot.panelRect)}`);
    assert.ok(snapshot.shellRect.bottom <= 800 && snapshot.shellRect.top >= 0);
    assert.deepEqual(snapshot.docWidth, [1280, 1280], '桌面无横向溢出');
    await page.screenshot({ path: join(evidenceDir, 'r214-desktop-goalpanel-dual-readonly.png') });
  });

  await check('R214 Edge 桌面 GoalPanel同文/旧文档只读：同文仅一份 Markdown + goal-anchor-badge「原始目标已锁定」；历史旧文档无 originalGoal 仅一份原生 Markdown，不出现锚点标签；两态均仅两按钮', async () => {
    const SAME = '同一目标正文：持续升级自检优化，原始目标与阶段计划初始一致。唯一哨兵-SAME-ONCE';
    const panel = await seedAndMountDesktop(SAME, {
      originalGoal: SAME, originalGoalSetAt: Date.now() - 1000, originalGoalSource: 'user',
    });
    const badge = panel.locator('[data-testid="goal-anchor-badge"]');
    await badge.waitFor({ state: 'visible' });
    assert.equal((await badge.innerText()).trim(), '原始目标已锁定');
    await assertPanelReadOnlyButtons(panel, '桌面同文');
    let snapshot = await page.evaluate(() => {
      const panelEl = document.querySelector('[data-testid="session-goal-panel"]');
      const scrollContent = panelEl.querySelector('[data-scroll-content]');
      return {
        text: panelEl.innerText,
        markdownCount: panelEl.querySelectorAll('[data-markdown="true"]').length,
        originalSections: panelEl.querySelectorAll('[data-testid="goal-original-section"]').length,
        stageSections: panelEl.querySelectorAll('[data-testid="goal-stage-section"]').length,
        occurrences: panelEl.innerText.split('唯一哨兵-SAME-ONCE').length - 1,
        scrollChildCount: scrollContent.children.length,
        scrollFirstTag: scrollContent.children[0]?.getAttribute('data-testid'),
      };
    });
    assert.equal(snapshot.originalSections, 0, '同文不应拆成原始目标独立分区');
    assert.equal(snapshot.stageSections, 0);
    assert.equal(snapshot.markdownCount, 1, '同文只渲染一份官方 Markdown');
    assert.equal(snapshot.occurrences, 1, '同文目标内容只出现一次，不重复占屏');
    assert.ok(snapshot.text.includes('原始目标已锁定'), '同文附轻标签「原始目标已锁定」');
    assert.ok(!snapshot.text.includes('原始目标（已锁定 · AI 不可改）'), '同文不渲染重型双区标题');
    assert.ok(!snapshot.text.includes('当前阶段计划'), '同文不重复贴当前阶段计划标题');
    assert.equal(snapshot.scrollChildCount, 1);
    assert.equal(snapshot.scrollFirstTag, 'goal-single-section');

    // 历史旧文档（无 originalGoal）无损读取：只渲染一份裸 Markdown，直接位于 ScrollView 内容容器，与 v0.8.20 一致。
    await page.evaluate(() => {
      window.fixture.seedGoal('a1', '旧文档唯一正文：未升级前的目标也能正常查看。旧哨兵-LEGACY-ONCE', {
        originalGoal: undefined, originalGoalSetAt: undefined, originalGoalSource: undefined,
      });
    });
    await page.waitForFunction(() => document.querySelector('[data-testid="session-goal-panel"]')?.innerText.includes('旧哨兵-LEGACY-ONCE'));
    await assertPanelReadOnlyButtons(panel, '桌面旧文档');
    snapshot = await page.evaluate(() => {
      const panelEl = document.querySelector('[data-testid="session-goal-panel"]');
      const scrollContent = panelEl.querySelector('[data-scroll-content]');
      return {
        text: panelEl.innerText,
        markdownCount: panelEl.querySelectorAll('[data-markdown="true"]').length,
        originalSections: panelEl.querySelectorAll('[data-testid="goal-original-section"]').length,
        badgeCount: panelEl.querySelectorAll('[data-testid="goal-anchor-badge"]').length,
        singleSectionCount: panelEl.querySelectorAll('[data-testid="goal-single-section"]').length,
        occurrences: panelEl.innerText.split('旧哨兵-LEGACY-ONCE').length - 1,
        scrollChildCount: scrollContent.children.length,
        scrollFirstMarkdown: scrollContent.children[0]?.getAttribute('data-markdown'),
        scrollFirstText: scrollContent.children[0]?.textContent,
      };
    });
    assert.equal(snapshot.originalSections, 0);
    assert.equal(snapshot.badgeCount, 0, '旧文档无 originalGoal 不显示已锁定标签');
    assert.equal(snapshot.singleSectionCount, 0, '旧文档不包 goal-single-section 壳，保持 v0.8.20 原始结构');
    assert.equal(snapshot.markdownCount, 1);
    assert.equal(snapshot.occurrences, 1);
    assert.equal(snapshot.scrollChildCount, 1, '旧文档 ScrollView 内仅一份 Markdown 正文');
    assert.equal(snapshot.scrollFirstMarkdown, 'true');
    assert.ok(snapshot.scrollFirstText.includes('旧哨兵-LEGACY-ONCE'));
  });

  await check('R214 Edge 桌面 GoalPanel只读长文：异文双长区在 440px 有界弹层可滚到底无溢出/裁切，顶部严格两按钮与底部元信息钉住，全程无编辑入口', async () => {
    const panel = await seedAndMountDesktop(DESKTOP_LONG_STAGE, {
      originalGoal: DESKTOP_LONG_ORIGINAL, originalGoalSetAt: Date.now() - 5000, originalGoalSource: 'user',
    });
    await panel.locator('[data-testid="goal-original-section"]').waitFor({ state: 'visible' });
    await panel.locator('[data-testid="goal-stage-section"]').waitFor({ state: 'visible' });
    await assertPanelReadOnlyButtons(panel, '桌面长文');
    const before = await page.evaluate(() => {
      const panelEl = document.querySelector('[data-testid="session-goal-panel"]');
      const scroll = panelEl.querySelector('[data-testid="goal-panel-scroll"]');
      return {
        shellHeight: document.querySelector('[data-testid="goal-shell"]').getBoundingClientRect().height,
        scrollHeight: scroll.scrollHeight, clientHeight: scroll.clientHeight,
        scrollWidth: scroll.scrollWidth, clientWidth: scroll.clientWidth,
        panelWidth: [panelEl.clientWidth, panelEl.scrollWidth],
        docWidth: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
      };
    });
    assert.ok(Math.abs(before.shellHeight - 440) <= 1, `长文弹层应恰好钳制 440px：${before.shellHeight}`);
    assert.ok(before.scrollHeight > before.clientHeight + 50, `异文长文必须溢出可滚：${JSON.stringify(before)}`);
    assert.ok(before.scrollWidth <= before.clientWidth + 1);
    assert.ok(before.panelWidth[1] <= before.panelWidth[0] + 1);
    assert.deepEqual(before.docWidth, [1280, 1280]);
    const after = await page.evaluate(() => {
      const panelEl = document.querySelector('[data-testid="session-goal-panel"]');
      const scroll = panelEl.querySelector('[data-testid="goal-panel-scroll"]');
      scroll.scrollTop = scroll.scrollHeight;
      const stageEl = panelEl.querySelector('[data-testid="goal-stage-section"]');
      const sr = scroll.getBoundingClientRect();
      const st = stageEl.getBoundingClientRect();
      const rect = label => { const r = panelEl.querySelector(`[aria-label="${label}"]`).getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
      return {
        scrollTop: scroll.scrollTop, maxScroll: scroll.scrollHeight - scroll.clientHeight,
        stageTailInside: st.bottom <= sr.bottom + 1 && st.bottom > sr.top,
        stageText: stageEl.innerText,
        pause: rect('暂停目标模式'), clear: rect('清除会话目标'),
        metaText: panelEl.querySelector('[data-testid="goal-panel-meta"]').innerText,
        metaRect: (() => { const r = panelEl.querySelector('[data-testid="goal-panel-meta"]').getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; })(),
        panelRect: (() => { const r = panelEl.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; })(),
      };
    });
    assert.ok(after.scrollTop > 0 && after.scrollTop >= after.maxScroll - 2, `桌面只读长文应可滚到底：${JSON.stringify(after)}`);
    assert.equal(after.stageTailInside, true, '滚到底后台阶段尾部哨兵落在弹层可见区内');
    assert.ok(after.stageText.includes('桌面阶段尾部-STAGE-DESKTOP-END'));
    for (const [name, r] of [['暂停', after.pause], ['清除', after.clear]]) {
      assert.ok(r.top >= after.panelRect.top - 1 && r.bottom <= after.panelRect.bottom + 1 && r.top >= 0 && r.bottom <= 800, `${name}按钮滚动后仍钉在弹层可视区：${JSON.stringify(r)}`);
    }
    assert.ok(after.metaRect.top >= after.panelRect.top && after.metaRect.bottom <= after.panelRect.bottom && after.metaRect.bottom <= 800);
    assert.ok(after.metaText.startsWith('状态：进行中'));
    await assertPanelReadOnlyButtons(panel, '桌面长文滚底后');
    await page.screenshot({ path: join(evidenceDir, 'r214-desktop-goalpanel-long-bottom.png') });
  });

  await check('R214 Edge 手机390×844 GoalPanel真实底部抽屉只读：异文 Lock/Target 双区清晰、超长双区可滚到底无裁切/无横溢、严格仅暂停/清除两按钮且全程钉在可视区，无编辑入口/Pencil/输入框/开关', async () => {
    const panel = await seedAndMountDrawer(PHONE_STAGE_LONG, {
      originalGoal: PHONE_ORIGINAL_LONG, originalGoalSetAt: Date.now() - 5000, originalGoalSource: 'user',
    });
    await panel.locator('[data-testid="goal-original-section"]').waitFor({ state: 'visible' });
    await assertPanelReadOnlyButtons(panel, '手机抽屉');
    const initial = await page.evaluate(() => {
      const panelEl = document.querySelector('[data-testid="session-goal-panel"]');
      const scroll = panelEl.querySelector('[data-testid="goal-panel-scroll"]');
      const drawer = document.querySelector('[data-testid="goal-drawer"]');
      const rect = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      return {
        docWidth: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
        panel: rect(panelEl), drawer: drawer ? rect(drawer) : null, scroll: rect(scroll),
        scrollMetrics: { clientHeight: scroll.clientHeight, scrollHeight: scroll.scrollHeight, clientWidth: scroll.clientWidth, scrollWidth: scroll.scrollWidth },
        contentWidth: [scroll.querySelector('[data-scroll-content]').clientWidth, scroll.querySelector('[data-scroll-content]').scrollWidth],
        panelWidth: [panelEl.clientWidth, panelEl.scrollWidth],
        originalHeadings: [...panelEl.querySelectorAll('[data-testid="goal-original-section"] [data-md-block="heading"]')].map(n => n.textContent),
        stageHeadings: [...panelEl.querySelectorAll('[data-testid="goal-stage-section"] [data-md-block="heading"]')].map(n => n.textContent),
        lock: !!panelEl.querySelector('[data-testid="goal-original-section"] [data-icon="Lock"]'),
        target: !!panelEl.querySelector('[data-testid="goal-stage-section"] [data-icon="Target"]'),
        divider: !!panelEl.querySelector('[data-testid="goal-stage-divider"]'),
        markdownCount: panelEl.querySelectorAll('[data-markdown="true"]').length,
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
    assert.equal(initial.lock, true);
    assert.equal(initial.target, true);
    assert.equal(initial.divider, true);
    assert.equal(initial.markdownCount, 2);
    for (const label of ['暂停目标模式', '清除会话目标']) {
      const r = await rectOf(panel.locator(`[aria-label="${label}"]`));
      assert.ok(r.left >= -1 && r.right <= 391 && r.top >= 0 && r.bottom <= 845, `手机只读按钮必须在可视区内：${label} ${JSON.stringify(r)}`);
    }
    await page.screenshot({ path: join(evidenceDir, 'r214-mobile-goalpanel-dual-top.png') });
    const scrolled = await page.evaluate(() => {
      const panelEl = document.querySelector('[data-testid="session-goal-panel"]');
      const scroll = panelEl.querySelector('[data-testid="goal-panel-scroll"]');
      scroll.scrollTop = scroll.scrollHeight;
      const stage = panelEl.querySelector('[data-testid="goal-stage-section"]');
      const stageRect = stage.getBoundingClientRect();
      const scrollRect = scroll.getBoundingClientRect();
      const rect = label => { const r = panelEl.querySelector(`[aria-label="${label}"]`).getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
      return {
        scrollTop: scroll.scrollTop, maxScroll: scroll.scrollHeight - scroll.clientHeight,
        stageTailVisible: stageRect.bottom <= scrollRect.bottom + 1 && stageRect.bottom > scrollRect.top,
        stageRectBottom: stageRect.bottom, scrollRectBottom: scrollRect.bottom, stageText: stage.innerText,
        pause: rect('暂停目标模式'), clear: rect('清除会话目标'),
        docWidth: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
      };
    });
    assert.ok(scrolled.scrollTop > 0 && scrolled.scrollTop >= scrolled.maxScroll - 1, `手机抽屉应能真实滚动到底：${JSON.stringify(scrolled)}`);
    assert.equal(scrolled.stageTailVisible, true, `滚到底后阶段计划尾部哨兵必须落在滚动可视区内：${JSON.stringify(scrolled)}`);
    assert.ok(scrolled.stageText.includes('阶段长文本尾部哨兵-STAGE-END'));
    for (const [name, r] of [['暂停', scrolled.pause], ['清除', scrolled.clear]]) {
      assert.ok(r.left >= -1 && r.right <= 391 && r.top >= 0 && r.bottom <= 845, `手机阅读长文滚底后${name}按钮仍钉在可视区：${JSON.stringify(r)}`);
    }
    assert.deepEqual(scrolled.docWidth, [390, 390]);
    await assertPanelReadOnlyButtons(panel, '手机抽屉滚底后');
    await page.screenshot({ path: join(evidenceDir, 'r214-mobile-goalpanel-dual-bottom.png') });
  });

  await check('R214 Edge 手机390×844 GoalPanel同文/旧文档只读：同文单份 Markdown + goal-anchor-badge；旧文档仅一份裸 Markdown 无标签；两态严格两按钮无编辑入口', async () => {
    const SAME_MOBILE = '手机同文唯一正文：持续升级自检优化。唯一哨兵-MOBILE-SAME-ONCE';
    const panel = await seedAndMountDrawer(SAME_MOBILE, {
      originalGoal: SAME_MOBILE, originalGoalSetAt: Date.now() - 1000, originalGoalSource: 'user',
    });
    const badge = panel.locator('[data-testid="goal-anchor-badge"]');
    await badge.waitFor({ state: 'visible' });
    assert.equal((await badge.innerText()).trim(), '原始目标已锁定');
    await assertPanelReadOnlyButtons(panel, '手机同文');
    let snapshot = await page.evaluate(() => {
      const panelEl = document.querySelector('[data-testid="session-goal-panel"]');
      return {
        text: panelEl.innerText,
        markdownCount: panelEl.querySelectorAll('[data-markdown="true"]').length,
        originalSections: panelEl.querySelectorAll('[data-testid="goal-original-section"]').length,
        occurrences: panelEl.innerText.split('唯一哨兵-MOBILE-SAME-ONCE').length - 1,
      };
    });
    assert.equal(snapshot.markdownCount, 1);
    assert.equal(snapshot.originalSections, 0);
    assert.equal(snapshot.occurrences, 1);
    assert.ok(snapshot.text.includes('原始目标已锁定'));
    await page.evaluate(() => {
      window.fixture.seedGoal('a1', '手机旧文档唯一正文：无原始锚点字段无损兼容。旧哨兵-MOBILE-LEGACY-ONCE', {
        originalGoal: undefined, originalGoalSetAt: undefined, originalGoalSource: undefined,
      });
    });
    await page.waitForFunction(() => document.querySelector('[data-testid="session-goal-panel"]')?.innerText.includes('旧哨兵-MOBILE-LEGACY-ONCE'));
    await assertPanelReadOnlyButtons(panel, '手机旧文档');
    snapshot = await page.evaluate(() => {
      const panelEl = document.querySelector('[data-testid="session-goal-panel"]');
      const scrollContent = panelEl.querySelector('[data-scroll-content]');
      return {
        markdownCount: panelEl.querySelectorAll('[data-markdown="true"]').length,
        badgeCount: panelEl.querySelectorAll('[data-testid="goal-anchor-badge"]').length,
        originalSections: panelEl.querySelectorAll('[data-testid="goal-original-section"]').length,
        occurrences: panelEl.innerText.split('旧哨兵-MOBILE-LEGACY-ONCE').length - 1,
        scrollChildCount: scrollContent.children.length,
        scrollFirstMarkdown: scrollContent.children[0]?.getAttribute('data-markdown'),
        docWidth: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
      };
    });
    assert.equal(snapshot.markdownCount, 1);
    assert.equal(snapshot.badgeCount, 0);
    assert.equal(snapshot.originalSections, 0);
    assert.equal(snapshot.occurrences, 1);
    assert.equal(snapshot.scrollChildCount, 1);
    assert.equal(snapshot.scrollFirstMarkdown, 'true');
    assert.deepEqual(snapshot.docWidth, [390, 390]);
  });

  // ===================== GoalEditScreen（Command Center 全屏编辑屏）R214 双字段手动编辑 =====================
  await check('R214 Edge 桌面 GoalEditScreen同文默认同步编辑：单输入框更新两字段草稿；切「分开编辑」开关展开双输入且草稿继承同步文本；空白/纯空白锚点禁用保存且零 RPC；有效双字段保存分别落盘并写 history', async () => {
    const SAME = '同文初始目标：持续升级自检优化。';
    const host = await seedAndMountEdit({ width: 1280, height: 800 }, SAME, {
      originalGoal: SAME, originalGoalSetAt: 1700000000000, originalGoalSource: 'user', revision: 1,
    });
    const linked = host.getByRole('textbox', { name: '会话目标全文', exact: true });
    await linked.waitFor({ state: 'visible' });
    assert.equal(await host.getByRole('textbox', { name: '原始目标（锚点）', exact: true }).count(), 0, '同文默认同步编辑，不先拆两块');
    assert.equal(await host.getByRole('textbox', { name: '当前阶段计划', exact: true }).count(), 0);
    const toggle = host.getByRole('switch', { name: '分开编辑原始目标与当前阶段计划', exact: true });
    await toggle.waitFor({ state: 'visible' });
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    const SYNCED = '同步改写后的目标：原始目标与阶段计划起初一起更新。';
    await linked.fill(SYNCED);
    await toggle.click();
    const originalInput = host.getByRole('textbox', { name: '原始目标（锚点）', exact: true });
    const stageInput = host.getByRole('textbox', { name: '当前阶段计划', exact: true });
    await originalInput.waitFor({ state: 'visible' });
    await stageInput.waitFor({ state: 'visible' });
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    assert.equal(await originalInput.inputValue(), SYNCED, '展开分开编辑后原始目标输入框继承同步草稿');
    assert.equal(await stageInput.inputValue(), SYNCED, '展开分开编辑后阶段计划输入框继承同步草稿');
    const save = host.getByRole('button', { name: '保存会话目标', exact: true });
    assert.equal(await save.isDisabled(), false);
    await originalInput.fill('');
    assert.equal(await save.isDisabled(), true, '空白原始目标锚点必须禁用保存');
    await originalInput.fill('   ');
    assert.equal(await save.isDisabled(), true, '纯空白原始目标锚点必须禁用保存');
    assert.equal(await page.evaluate(() => window.fixture.goalCalls.filter(call => call.action === 'update').length), 0, '空白锚点拦截期间零 update RPC');
    const VALID_ORIGINAL = '展开后单独修订的原始目标锚点：长期方向保持只读锁定。';
    const VALID_STAGE = '展开后单独修订的当前阶段计划：本批次已完成拆分。';
    await originalInput.fill(VALID_ORIGINAL);
    await stageInput.fill(VALID_STAGE);
    assert.equal(await save.isDisabled(), false);
    await save.click();
    await page.waitForFunction(({ original, stage }) => window.fixture.goalCalls.some(call => call.action === 'update' && call.originalGoal === original && call.text === stage), { original: VALID_ORIGINAL, stage: VALID_STAGE });
    const doc = await page.evaluate(() => window.fixture.goalDoc('a1'));
    assert.equal(doc.originalGoal, VALID_ORIGINAL);
    assert.equal(doc.text, VALID_STAGE);
    assert.equal(doc.originalGoalSource, 'user');
    assert.equal(doc.history.at(-1).originalGoal, VALID_ORIGINAL);
    assert.equal(doc.history.at(-1).text, VALID_STAGE);
    assert.ok((await host.innerText()).includes('目标已保存，已通知会话按新目标执行。'));
    await page.screenshot({ path: join(evidenceDir, 'r214-desktop-goaledit-same-after-save.png') });
  });

  await check('R214 Edge 桌面 GoalEditScreen异文直接双输入：无同步单框，分开编辑开关锁定开启并提示「内容已不同需分别编辑」，初始各显其文；同时修订原始目标锚点与当前阶段计划后分别保存、刷新锚点时间来源并写 history', async () => {
    const OLD_ORIGINAL = '旧原始目标锚点：持续升级自检优化，长期方向不可丢。';
    const OLD_STAGE = '旧阶段计划：只做当前批次。';
    const NEW_ORIGINAL = '用户修订后的原始目标锚点：持续升级自检优化并保留长期验收标准。';
    const NEW_STAGE = '### 新当前阶段计划\n\n- 完成原始目标锚点与阶段计划分开保存';
    const host = await seedAndMountEdit({ width: 1280, height: 800 }, OLD_STAGE, {
      originalGoal: OLD_ORIGINAL, originalGoalSetAt: 1700000000000, originalGoalSource: 'user', revision: 3,
    });
    const originalInput = host.getByRole('textbox', { name: '原始目标（锚点）', exact: true });
    const stageInput = host.getByRole('textbox', { name: '当前阶段计划', exact: true });
    await originalInput.waitFor({ state: 'visible' });
    await stageInput.waitFor({ state: 'visible' });
    assert.equal(await originalInput.inputValue(), OLD_ORIGINAL);
    assert.equal(await stageInput.inputValue(), OLD_STAGE);
    assert.equal(await host.getByRole('textbox', { name: '会话目标全文', exact: true }).count(), 0, '异文 GoalEditScreen 默认直接显示两块独立输入区');
    const lockedSwitch = host.getByRole('switch', { name: '分开编辑原始目标与当前阶段计划', exact: true });
    assert.equal(await lockedSwitch.count(), 1, '异文直接处于分开编辑态并显示开关供用户确认边界');
    assert.equal(await lockedSwitch.getAttribute('aria-checked'), 'true');
    assert.equal(await lockedSwitch.getAttribute('aria-disabled'), 'true', '异文两端内容不同，开关必须锁定开启');
    assert.ok((await host.innerText()).includes('原始目标与当前阶段计划内容已不同，需分别编辑'));
    const before = Date.now();
    await originalInput.fill(NEW_ORIGINAL);
    await stageInput.fill(NEW_STAGE);
    await host.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(({ original, stage }) => window.fixture.goalCalls.some(call => call.action === 'update' && call.originalGoal === original && call.text === stage), { original: NEW_ORIGINAL, stage: NEW_STAGE });
    const saved = await page.evaluate(() => window.fixture.goalDoc('a1'));
    assert.equal(saved.text, NEW_STAGE, '阶段计划保存到 text');
    assert.equal(saved.originalGoal, NEW_ORIGINAL, '修订后的原始目标保存到 originalGoal');
    assert.equal(saved.originalGoalSource, 'user');
    assert.ok(typeof saved.originalGoalSetAt === 'number' && saved.originalGoalSetAt >= before, '用户显式修订原始目标刷新 originalGoalSetAt');
    const lastHistory = saved.history.at(-1);
    assert.equal(lastHistory.text, NEW_STAGE);
    assert.equal(lastHistory.originalGoal, NEW_ORIGINAL, '原始目标修订写入 history 留痕');
    assert.equal(lastHistory.source, 'user');
  });

  await check('R214 Edge 桌面 GoalEditScreen仅改当前阶段计划：保存请求不携带 originalGoal，原锚点值/时间戳/AI 来源原样保留，history 不冒充锚点修订', async () => {
    const LOCKED = '只读锁定的 AI 自启原始目标锚点：长期方向不可改。';
    const OLD_STAGE = '旧阶段计划：待调整。';
    const NEW_STAGE = '仅调整后的当前阶段计划：新的插单已整理进来。';
    const OLD_SET_AT = 1700000000123;
    const host = await seedAndMountEdit({ width: 1280, height: 800 }, OLD_STAGE, {
      originalGoal: LOCKED, originalGoalSetAt: OLD_SET_AT, originalGoalSource: 'ai', origin: 'ai', revision: 2,
    });
    const stageInput = host.getByRole('textbox', { name: '当前阶段计划', exact: true });
    await stageInput.waitFor({ state: 'visible' });
    await stageInput.fill(NEW_STAGE);
    await host.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(stage => window.fixture.goalCalls.some(call => call.action === 'update' && call.text === stage), NEW_STAGE);
    const result = await page.evaluate(() => {
      const calls = window.fixture.goalCalls.filter(call => call.action === 'update');
      return { lastCall: calls.at(-1), doc: window.fixture.goalDoc('a1') };
    });
    assert.equal(result.lastCall.text, NEW_STAGE);
    assert.equal(Object.prototype.hasOwnProperty.call(result.lastCall, 'originalGoal'), false, '只改阶段计划时控制 RPC 不得携带 originalGoal 误刷新锚点');
    assert.equal(result.doc.text, NEW_STAGE);
    assert.equal(result.doc.originalGoal, LOCKED, '原始目标锚点原样保留');
    assert.equal(result.doc.originalGoalSetAt, OLD_SET_AT, '未修订原始目标不得刷新 originalGoalSetAt');
    assert.equal(result.doc.originalGoalSource, 'ai', '未修订原始目标不得改写 originalGoalSource');
    const lastHistory = result.doc.history.at(-1);
    assert.equal(lastHistory.text, NEW_STAGE);
    assert.equal(lastHistory.originalGoal, undefined, '仅阶段计划更新的 history 条目不冒充锚点修订');
  });

  await check('R214 Edge 桌面 GoalEditScreen仅修订原始目标锚点：保存请求携带 originalGoal 且 text 保持当前阶段计划不变，刷新 setAt/source=user 并写入 history.originalGoal', async () => {
    const OLD_ORIGINAL = '旧原始目标锚点：需要用户手动澄清长期方向。';
    const STAGE = '当前阶段计划保持不动。';
    const NEW_ORIGINAL = '用户仅修订原始目标锚点：长期方向澄清为持续升级自检优化。';
    const OLD_SET_AT = 1700000000222;
    const host = await seedAndMountEdit({ width: 1280, height: 800 }, STAGE, {
      originalGoal: OLD_ORIGINAL, originalGoalSetAt: OLD_SET_AT, originalGoalSource: 'ai', origin: 'ai', revision: 4,
    });
    const originalInput = host.getByRole('textbox', { name: '原始目标（锚点）', exact: true });
    await originalInput.waitFor({ state: 'visible' });
    const before = Date.now();
    await originalInput.fill(NEW_ORIGINAL);
    await host.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(original => window.fixture.goalCalls.some(call => call.action === 'update' && call.originalGoal === original), NEW_ORIGINAL);
    const result = await page.evaluate(() => {
      const calls = window.fixture.goalCalls.filter(call => call.action === 'update');
      return { lastCall: calls.at(-1), doc: window.fixture.goalDoc('a1') };
    });
    assert.equal(result.lastCall.originalGoal, NEW_ORIGINAL);
    assert.equal(result.lastCall.text, STAGE, '仅修订锚点时仍提交完整当前阶段计划正文');
    assert.equal(result.doc.originalGoal, NEW_ORIGINAL);
    assert.equal(result.doc.text, STAGE);
    assert.equal(result.doc.originalGoalSource, 'user', '用户手动修订锚点来源刷新为 user');
    assert.ok(result.doc.originalGoalSetAt >= before && result.doc.originalGoalSetAt !== OLD_SET_AT, 'originalGoalSetAt 刷新为本次 now');
    const entry = result.doc.history.at(-1);
    assert.equal(entry.originalGoal, NEW_ORIGINAL);
    assert.equal(entry.text, STAGE);
    assert.equal(entry.source, 'user');
  });

  await check('R214 Edge 桌面 GoalEditScreen远程 revision 更新 SW-1：已修改的双字段草稿均保留并显示温和提示；保存后提示清空；未修改草稿时双字段静默同步最新远程内容', async () => {
    const OLD_ORIGINAL = '远程更新前原始目标锚点：旧长期方向。';
    const OLD_STAGE = '远程更新前阶段计划：旧批次。';
    const host = await seedAndMountEdit({ width: 1280, height: 800 }, OLD_STAGE, {
      originalGoal: OLD_ORIGINAL, originalGoalSetAt: 1700000000000, originalGoalSource: 'user', revision: 1,
    });
    const originalInput = host.getByRole('textbox', { name: '原始目标（锚点）', exact: true });
    const stageInput = host.getByRole('textbox', { name: '当前阶段计划', exact: true });
    await originalInput.waitFor({ state: 'visible' });
    await stageInput.waitFor({ state: 'visible' });
    const DRAFT_ORIGINAL = '用户正在编辑的原始目标锚点草稿：尚未保存。';
    const DRAFT_STAGE = '用户正在编辑的当前阶段计划草稿：尚未保存。';
    await originalInput.fill(DRAFT_ORIGINAL);
    await stageInput.fill(DRAFT_STAGE);
    // 远程 revision+1 广播：同时改写锚点与阶段计划。
    await page.evaluate(() => {
      const current = window.fixture.goalDoc('a1');
      window.fixture.seedGoal('a1', '远程新阶段计划：来自另一客户端。', {
        originalGoal: '远程新原始目标锚点：来自另一客户端。', originalGoalSetAt: Date.now(), originalGoalSource: 'user', revision: current.revision + 1,
      });
    });
    const notice = host.locator('[aria-label="目标远程更新提示"]');
    await notice.waitFor({ state: 'visible' });
    assert.ok((await notice.innerText()).includes('目标已被更新，已保留你的当前草稿，保存将覆盖最新正文。'));
    assert.equal(await originalInput.inputValue(), DRAFT_ORIGINAL, 'SW-1：远程 revision 更新不得丢失未保存的原始目标锚点草稿');
    assert.equal(await stageInput.inputValue(), DRAFT_STAGE, 'SW-1：远程 revision 更新不得丢失未保存的当前阶段计划草稿');
    assert.equal(await host.locator('textarea').count(), 2, '远程更新不得 remount 或丢失双字段编辑器');
    await page.screenshot({ path: join(evidenceDir, 'r214-desktop-goaledit-remote-draft-preserved.png') });
    await host.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(({ original, stage }) => window.fixture.goalCalls.some(call => call.action === 'update' && call.originalGoal === original && call.text === stage), { original: DRAFT_ORIGINAL, stage: DRAFT_STAGE });
    await notice.waitFor({ state: 'hidden' });
    let doc = await page.evaluate(() => window.fixture.goalDoc('a1'));
    assert.equal(doc.originalGoal, DRAFT_ORIGINAL);
    assert.equal(doc.text, DRAFT_STAGE);
    assert.ok((await host.innerText()).includes('目标已保存，已通知会话按新目标执行。'));
    // 保存后基线已刷新：再次远程 revision+1，且本地未修改 -> 双字段静默同步最新远程内容且无温和提示。
    await page.evaluate(() => {
      const current = window.fixture.goalDoc('a1');
      window.fixture.seedGoal('a1', '第二次远程新阶段计划：静默同步。', {
        originalGoal: '第二次远程新原始目标锚点：静默同步。', originalGoalSetAt: Date.now(), originalGoalSource: 'ai', origin: 'ai', revision: current.revision + 1,
      });
    });
    await page.waitForFunction(() => {
      const inputs = [...document.querySelectorAll('[data-testid="r214-goal-edit-host"] textarea')];
      const values = inputs.map(el => el.value);
      return values.includes('第二次远程新原始目标锚点：静默同步。') && values.includes('第二次远程新阶段计划：静默同步。');
    });
    assert.equal(await originalInput.inputValue(), '第二次远程新原始目标锚点：静默同步。');
    assert.equal(await stageInput.inputValue(), '第二次远程新阶段计划：静默同步。');
    assert.equal(await host.locator('[aria-label="目标远程更新提示"]').count(), 0, '未修改草稿静默同步后不显示草稿保留提示');
    doc = await page.evaluate(() => window.fixture.goalDoc('a1'));
    assert.equal(doc.originalGoalSource, 'ai');
  });

  await check('R214 Edge 桌面 GoalEditScreen保存 RPC 失败：展示脱敏错误且双字段草稿均保留不丢；再次保存成功后错误清空并正确落盘', async () => {
    const host = await seedAndMountEdit({ width: 1280, height: 800 }, '旧阶段计划：失败前。', {
      originalGoal: '旧原始目标锚点：失败前。', originalGoalSetAt: 1700000000000, originalGoalSource: 'user', revision: 1,
    });
    const originalInput = host.getByRole('textbox', { name: '原始目标（锚点）', exact: true });
    const stageInput = host.getByRole('textbox', { name: '当前阶段计划', exact: true });
    await originalInput.waitFor({ state: 'visible' });
    await stageInput.waitFor({ state: 'visible' });
    const FAIL_ORIGINAL = '失败时保留的原始目标锚点草稿。';
    const FAIL_STAGE = '失败时保留的当前阶段计划草稿。';
    await originalInput.fill(FAIL_ORIGINAL);
    await stageInput.fill(FAIL_STAGE);
    await page.evaluate(() => window.fixture.failNextGoalRpc('宿主暂时不可写 token=abcdefghijklmnop'));
    await host.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await host.getByText('[REDACTED]').waitFor({ state: 'visible' });
    const hostText = await host.innerText();
    assert.ok(hostText.includes('[REDACTED]'), '失败必须展示脱敏错误标记');
    assert.ok(!hostText.includes('abcdefghijklmnop'), '脱敏错误绝不回显原始令牌');
    assert.equal(await originalInput.inputValue(), FAIL_ORIGINAL, 'RPC 失败后原始目标锚点草稿保留不丢');
    assert.equal(await stageInput.inputValue(), FAIL_STAGE, 'RPC 失败后当前阶段计划草稿保留不丢');
    assert.equal(await host.locator('textarea').count(), 2, '失败保留编辑器挂载');
    const save = host.getByRole('button', { name: '保存会话目标', exact: true });
    assert.equal(await save.isDisabled(), false, '失败后恢复可重试保存');
    await save.click();
    await page.waitForFunction(({ original, stage }) => window.fixture.goalCalls.some(call => call.action === 'update' && call.originalGoal === original && call.text === stage), { original: FAIL_ORIGINAL, stage: FAIL_STAGE });
    await host.getByText('[REDACTED]').waitFor({ state: 'hidden' });
    const doc = await page.evaluate(() => window.fixture.goalDoc('a1'));
    assert.equal(doc.originalGoal, FAIL_ORIGINAL);
    assert.equal(doc.text, FAIL_STAGE);
  });

  await check('R214 Edge 手机390×844 GoalEditScreen同文默认同步+分开编辑：全屏入口无横溢，单输入驱动双草稿，切开关展开双输入继承同步文本，保存按钮在可视区且可用', async () => {
    const SAME = '手机同文初始目标：持续升级自检优化。';
    const host = await seedAndMountEdit({ width: 390, height: 844 }, SAME, {
      originalGoal: SAME, originalGoalSetAt: 1700000000000, originalGoalSource: 'user', revision: 1,
    });
    const linked = host.getByRole('textbox', { name: '会话目标全文', exact: true });
    await linked.waitFor({ state: 'visible' });
    const layout = await page.evaluate(() => {
      const hostEl = document.querySelector('[data-testid="r214-goal-edit-host"]');
      const textarea = hostEl.querySelector('textarea');
      const button = hostEl.querySelector('[aria-label="保存会话目标"]');
      const r = el => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height }; };
      return {
        docWidth: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
        host: r(hostEl), textarea: r(textarea), button: r(button),
        hasScroll: !!hostEl.querySelector('[data-testid="goal-edit-scroll"]'),
      };
    });
    assert.deepEqual(layout.docWidth, [390, 390], '手机 GoalEditScreen 无横向溢出');
    assert.equal(layout.hasScroll, true, 'GoalEditScreen 必须提供唯一可滚动正文容器');
    assert.ok(layout.host.left >= -1 && layout.host.right <= 391 && layout.host.top >= -1 && layout.host.bottom <= 845, `GoalEditScreen 全屏宿主应在 390×844 内：${JSON.stringify(layout.host)}`);
    assert.ok(layout.textarea.left >= 0 && layout.textarea.right <= 390 && layout.textarea.width > 250, `同步单输入框不得横向溢出：${JSON.stringify(layout.textarea)}`);
    assert.ok(layout.button.left >= 0 && layout.button.right <= 390 && layout.button.top >= 0 && layout.button.bottom <= 844, `手机保存按钮必须在可视区：${JSON.stringify(layout.button)}`);
    const toggle = host.getByRole('switch', { name: '分开编辑原始目标与当前阶段计划', exact: true });
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    const SYNCED = '手机同步改写后的目标：原始锚点与阶段计划一起更新。';
    await linked.fill(SYNCED);
    await toggle.click();
    const originalInput = host.getByRole('textbox', { name: '原始目标（锚点）', exact: true });
    const stageInput = host.getByRole('textbox', { name: '当前阶段计划', exact: true });
    await originalInput.waitFor({ state: 'visible' });
    await stageInput.waitFor({ state: 'visible' });
    assert.equal(await originalInput.inputValue(), SYNCED);
    assert.equal(await stageInput.inputValue(), SYNCED);
    const split = await page.evaluate(() => {
      const hostEl = document.querySelector('[data-testid="r214-goal-edit-host"]');
      const inputs = [...hostEl.querySelectorAll('textarea')];
      const r = el => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width }; };
      const button = hostEl.querySelector('[aria-label="保存会话目标"]');
      return {
        inputs: inputs.map(el => ({ label: el.getAttribute('aria-label'), rect: r(el) })),
        button: r(button),
        docWidth: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
      };
    });
    assert.equal(split.inputs.length, 2);
    for (const input of split.inputs) assert.ok(input.rect.left >= 0 && input.rect.right <= 390 && input.rect.width > 250, `${input.label} 分开编辑输入框不得横向溢出`);
    assert.ok(split.button.top >= 0 && split.button.bottom <= 844 && split.button.left >= 0 && split.button.right <= 390, '手机分开编辑态保存按钮仍在可视区');
    assert.deepEqual(split.docWidth, [390, 390]);
    await page.screenshot({ path: join(evidenceDir, 'r214-mobile-goaledit-same-separated.png') });
    const NEW_ORIGINAL = '手机展开后单独修订的原始目标锚点。';
    const NEW_STAGE = '手机展开后单独修订的当前阶段计划。';
    await originalInput.fill(NEW_ORIGINAL);
    await stageInput.fill(NEW_STAGE);
    await host.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(({ original, stage }) => window.fixture.goalCalls.some(call => call.action === 'update' && call.originalGoal === original && call.text === stage), { original: NEW_ORIGINAL, stage: NEW_STAGE });
    const doc = await page.evaluate(() => window.fixture.goalDoc('a1'));
    assert.equal(doc.originalGoal, NEW_ORIGINAL);
    assert.equal(doc.text, NEW_STAGE);
    assert.equal(doc.history.at(-1).originalGoal, NEW_ORIGINAL);
    assert.equal(doc.history.at(-1).text, NEW_STAGE);
  });

  await check('R214 Edge 手机390×844 GoalEditScreen异文长文本：双字段随内容自然撑高由外层 ScrollView 滚动、无横溢/无内部裁切、固定保存按钮始终在可视区；RPC 失败脱敏固定可见并完整保留双长草稿；仅改阶段重试成功不传 originalGoal、锚点原样保留', async () => {
    const OLD_SET_AT = 1700000000000;
    const host = await seedAndMountEdit({ width: 390, height: 844 }, PHONE_STAGE_LONG, {
      originalGoal: PHONE_ORIGINAL_LONG, originalGoalSetAt: OLD_SET_AT, originalGoalSource: 'user', revision: 2,
    });
    const originalInput = host.getByRole('textbox', { name: '原始目标（锚点）', exact: true });
    const stageInput = host.getByRole('textbox', { name: '当前阶段计划', exact: true });
    await originalInput.waitFor({ state: 'visible' });
    await stageInput.waitFor({ state: 'visible' });
    assert.equal(await originalInput.inputValue(), PHONE_ORIGINAL_LONG);
    assert.equal(await stageInput.inputValue(), PHONE_STAGE_LONG);
    const layout = await page.evaluate(() => {
      const hostEl = document.querySelector('[data-testid="r214-goal-edit-host"]');
      const r = el => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height }; };
      return {
        docWidth: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
        host: r(hostEl),
        hostWidth: [hostEl.clientWidth, hostEl.scrollWidth],
        scroll: (() => { const el = hostEl.querySelector('[data-testid="goal-edit-scroll"]'); return el ? { rect: r(el), clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, clientWidth: el.clientWidth, scrollWidth: el.scrollWidth } : null; })(),
        inputs: [...hostEl.querySelectorAll('textarea')].map(el => ({ label: el.getAttribute('aria-label'), rect: r(el), valueLength: el.value.length, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, overflowY: getComputedStyle(el).overflowY })),
        save: r(hostEl.querySelector('[aria-label="保存会话目标"]')),
        switches: [...hostEl.querySelectorAll('[role="switch"]')].map(el => ({ label: el.getAttribute('aria-label'), checked: el.getAttribute('aria-checked'), disabled: el.getAttribute('aria-disabled') })),
      };
    });
    assert.deepEqual(layout.docWidth, [390, 390], '手机编辑长文无页面横向溢出');
    assert.ok(layout.host.left >= -1 && layout.host.right <= 391 && layout.host.top >= -1 && layout.host.bottom <= 845, `GoalEditScreen 全屏宿主应在 390×844 内：${JSON.stringify(layout.host)}`);
    assert.ok(layout.hostWidth[1] <= layout.hostWidth[0] + 1, `GoalEditScreen 宿主不得横向溢出：${JSON.stringify(layout.hostWidth)}`);
    assert.equal(layout.inputs.length, 2, '异文手机 GoalEditScreen 直接双输入区');
    assert.ok(layout.scroll, '手机长文 GoalEditScreen 必须挂载外层滚动容器');
    assert.ok(layout.scroll.clientHeight > 200, `滚动区应有充足可用高度：${JSON.stringify(layout.scroll)}`);
    assert.ok(layout.scroll.scrollHeight > layout.scroll.clientHeight + 150, `长文双输入应自然撑高并让外层 ScrollView 真实可滚：${JSON.stringify(layout.scroll)}`);
    assert.ok(layout.scroll.scrollWidth <= layout.scroll.clientWidth + 1, '长文滚动区不得横向溢出');
    for (const input of layout.inputs) {
      assert.ok(input.rect.left >= 0 && input.rect.right <= 390 && input.rect.width > 250, `${input.label} 不得横向溢出：${JSON.stringify(input.rect)}`);
      assert.ok(input.rect.height >= 300, `${input.label} 长文应自然撑高展示完整内容而非压成小窗：${JSON.stringify(input.rect)}`);
      assert.ok(input.scrollHeight <= input.clientHeight + 2, `${input.label} 输入框不得内部滚动裁切长文：scrollHeight=${input.scrollHeight} clientHeight=${input.clientHeight}`);
      assert.equal(input.overflowY, 'hidden', `${input.label} 滚动应交由外层唯一 ScrollView，输入框自身不内部滚动`);
      assert.ok(input.valueLength > 900, `${input.label} 长文本完整载入不截断`);
    }
    assert.ok(layout.inputs[0].rect.top >= layout.scroll.rect.top - 1 && layout.inputs[0].rect.top < layout.scroll.rect.bottom, '第一个长输入区初始可见');
    const separateSwitch = layout.switches.find(item => item.label === '分开编辑原始目标与当前阶段计划');
    assert.ok(separateSwitch, '异文手机编辑态同样显示分开编辑开关以明示锁定状态');
    assert.equal(separateSwitch.checked, 'true');
    assert.equal(separateSwitch.disabled, 'true', '异文手机长文两端不同，分开编辑开关必须锁定开启');
    assert.ok((await host.innerText()).includes('原始目标与当前阶段计划内容已不同，需分别编辑'), '异文锁定提示文案必须清晰可见');
    assert.ok(layout.save.left >= 0 && layout.save.right <= 390 && layout.save.top >= 0 && layout.save.bottom <= 844, `手机长文编辑态保存按钮必须固定可见不被顶出：${JSON.stringify(layout.save)}`);
    assert.ok(layout.save.top >= layout.scroll.rect.bottom - 1, '固定保存按钮位于滚动区之外的下方，不随长文滚动跑走');
    await page.screenshot({ path: join(evidenceDir, 'r214-mobile-goaledit-long-distinct.png') });
    // 程序化滚到外层 ScrollView 底部：阶段计划长文尾部应真实可见，固定保存按钮位置不变仍在视口内。
    const scrolledLong = await page.evaluate(() => {
      const hostEl = document.querySelector('[data-testid="r214-goal-edit-host"]');
      const scroll = hostEl.querySelector('[data-testid="goal-edit-scroll"]');
      scroll.scrollTop = scroll.scrollHeight;
      const sr = scroll.getBoundingClientRect();
      const stageEl = [...hostEl.querySelectorAll('textarea')].find(el => el.getAttribute('aria-label') === '当前阶段计划');
      const st = stageEl.getBoundingClientRect();
      const save = hostEl.querySelector('[aria-label="保存会话目标"]').getBoundingClientRect();
      return {
        scrollTop: scroll.scrollTop, maxScroll: scroll.scrollHeight - scroll.clientHeight,
        stageTailInView: st.bottom <= sr.bottom + 1 && st.bottom > sr.top,
        stageValueTail: stageEl.value.slice(-80),
        save: { top: save.top, bottom: save.bottom, left: save.left, right: save.right },
        docWidth: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
      };
    });
    assert.ok(scrolledLong.scrollTop > 0 && scrolledLong.scrollTop >= scrolledLong.maxScroll - 1, `手机 GoalEditScreen 长文外层应可滚到底：${JSON.stringify(scrolledLong)}`);
    assert.equal(scrolledLong.stageTailInView, true, '滚到底后阶段计划长文尾部完整可见无裁切');
    assert.ok(scrolledLong.stageValueTail.includes('手机端补充') || scrolledLong.stageValueTail.includes('阶段长文本尾部哨兵-STAGE-END'));
    assert.ok(scrolledLong.save.top >= 0 && scrolledLong.save.bottom <= 844 && scrolledLong.save.left >= 0 && scrolledLong.save.right <= 390, `长文滚底后固定保存按钮仍在 390×844 可视区：${JSON.stringify(scrolledLong.save)}`);
    assert.deepEqual(scrolledLong.docWidth, [390, 390]);

    const UPDATED_STAGE = `${PHONE_STAGE_LONG}\n\n手机端补充：当前阶段计划继续推进。`;
    await stageInput.fill(UPDATED_STAGE);
    await page.evaluate(() => window.fixture.failNextGoalRpc('手机端宿主暂时不可写 token=abcdefghijklmnop'));
    await host.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await host.getByText('[REDACTED]').waitFor({ state: 'visible' });
    const failed = await page.evaluate(() => {
      const hostEl = document.querySelector('[data-testid="r214-goal-edit-host"]');
      const r = el => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }; };
      return {
        text: hostEl.innerText,
        values: [...hostEl.querySelectorAll('textarea')].map(el => el.value),
        save: r(hostEl.querySelector('[aria-label="保存会话目标"]')),
        docWidth: [document.documentElement.clientWidth, document.documentElement.scrollWidth],
      };
    });
    assert.ok(failed.text.includes('[REDACTED]'));
    assert.ok(!failed.text.includes('abcdefghijklmnop'));
    assert.deepEqual(failed.values, [PHONE_ORIGINAL_LONG, UPDATED_STAGE], '手机 RPC 失败后双字段长草稿均完整保留');
    assert.ok(failed.text.includes('手机端宿主暂时不可写'), '长文滚到阶段计划处保存失败时，脱敏错误固定区仍立即可见');
    assert.ok(failed.save.left >= 0 && failed.save.right <= 390 && failed.save.top >= 0 && failed.save.bottom <= 844, `错误提示出现后保存按钮仍须在可视区：${JSON.stringify(failed.save)}`);
    assert.deepEqual(failed.docWidth, [390, 390]);
    await page.screenshot({ path: join(evidenceDir, 'r214-mobile-goaledit-long-error.png') });

    await host.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(stage => window.fixture.goalCalls.some(call => call.action === 'update' && call.text === stage), UPDATED_STAGE);
    await host.getByText('[REDACTED]').waitFor({ state: 'hidden' });
    const result = await page.evaluate(() => ({
      call: window.fixture.goalCalls.filter(c => c.action === 'update').at(-1),
      doc: window.fixture.goalDoc('a1'),
    }));
    assert.equal(Object.prototype.hasOwnProperty.call(result.call, 'originalGoal'), false, '手机仅改阶段计划保存请求也不得携带 originalGoal');
    assert.equal(result.doc.originalGoal, PHONE_ORIGINAL_LONG, '手机长文仅改阶段后原始目标锚点完整原样保留');
    assert.equal(result.doc.originalGoalSetAt, OLD_SET_AT, '未修订锚点不得刷新时间戳');
    assert.equal(result.doc.originalGoalSource, 'user');
    assert.equal(result.doc.text, UPDATED_STAGE, '手机长阶段计划完整保存无截断');
    assert.equal(result.doc.history.at(-1).text, UPDATED_STAGE);
    assert.equal(result.doc.history.at(-1).originalGoal, undefined);
    await page.screenshot({ path: join(evidenceDir, 'r214-mobile-goaledit-long-saved.png') });
  });

  // ===================== R1 终审必修 MF-01 / MF-02（GoalEditScreen 双字段草稿边界） =====================
  const SEPARATE_LABEL = '分开编辑原始目标与当前阶段计划';
  const LOCKED_HINT = '原始目标与当前阶段计划内容已不同，需分别编辑';

  await check('R214 R1 MF-01a Edge 桌面 GoalEditScreen同文开分开后仅改阶段计划为C：开关锁定开启并显示提示，强制触发也不得关回覆盖锚点A；保存请求不传 originalGoal，落盘锚点A/阶段C且 history 不记锚点修订', async () => {
    const A = '同文初始目标A：持续升级自检优化。';
    const C = '仅修改当前阶段计划C：本批次整理完毕，但原始锚点A绝不能被阶段计划覆盖。';
    const OLD_SET_AT = 1700000000333;
    const host = await seedAndMountEdit({ width: 1280, height: 800 }, A, {
      originalGoal: A, originalGoalSetAt: OLD_SET_AT, originalGoalSource: 'user', revision: 1,
    });
    const linked = host.getByRole('textbox', { name: '会话目标全文', exact: true });
    await linked.waitFor({ state: 'visible' });
    const toggle = host.getByRole('switch', { name: SEPARATE_LABEL, exact: true });
    await toggle.click();
    const originalInput = host.getByRole('textbox', { name: '原始目标（锚点）', exact: true });
    const stageInput = host.getByRole('textbox', { name: '当前阶段计划', exact: true });
    await originalInput.waitFor({ state: 'visible' });
    await stageInput.fill(C);
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    assert.equal(await toggle.getAttribute('aria-disabled'), 'true', 'MF-01a：两端草稿 A≠C 时开关必须锁定开启');
    assert.ok((await host.innerText()).includes(LOCKED_HINT), 'MF-01a：开关下方必须显示内容已不同需分别编辑的提示');
    await page.screenshot({ path: join(evidenceDir, 'r214-r1-mf01-locked-toggle-stage-only-changed.png') });
    await toggle.evaluate(el => el.click()); // 即使强行触发 DOM click，硬守卫也不得折叠/覆写
    await page.waitForTimeout(60);
    assert.equal(await originalInput.count(), 1, 'MF-01a：强制触发后仍保持分开编辑，原始目标输入区不消失');
    assert.equal(await originalInput.inputValue(), A, 'MF-01a：原始目标锚点草稿 A 绝不能被阶段计划 C 覆盖');
    assert.equal(await stageInput.inputValue(), C);
    assert.equal(await host.getByRole('textbox', { name: '会话目标全文', exact: true }).count(), 0, 'MF-01a：草稿分歧时绝不可关回同步单输入框');
    await host.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(stage => window.fixture.goalCalls.some(call => call.action === 'update' && call.text === stage), C);
    const result = await page.evaluate(() => ({
      call: window.fixture.goalCalls.filter(call => call.action === 'update').at(-1),
      doc: window.fixture.goalDoc('a1'),
    }));
    assert.equal(Object.prototype.hasOwnProperty.call(result.call, 'originalGoal'), false, 'MF-01a：仅改阶段计划保存请求绝不携带被覆盖的 originalGoal=C');
    assert.equal(result.doc.originalGoal, A, 'MF-01a：落盘原始目标锚点保持 A');
    assert.equal(result.doc.text, C);
    assert.equal(result.doc.originalGoalSetAt, OLD_SET_AT, 'MF-01a：未修订锚点不得刷新 originalGoalSetAt');
    assert.equal(result.doc.history.at(-1).text, C);
    assert.equal(result.doc.history.at(-1).originalGoal, undefined, 'MF-01a：阶段计划修订的 history 不冒充锚点修订');
  });

  await check('R214 R1 MF-01b Edge 桌面 GoalEditScreen分开后锚点改B、阶段改C：开关锁定开启，强制触发不丢失锚点草稿B；保存分别落盘 originalGoal=B / text=C 并留痕 history', async () => {
    const A = '同文初始目标A：长期方向。';
    const B = '用户修订原始目标锚点B：长期方向澄清并保留全部原始要求。';
    const C = '用户修订当前阶段计划C：本批次交付内容。';
    const host = await seedAndMountEdit({ width: 1280, height: 800 }, A, {
      originalGoal: A, originalGoalSetAt: 1700000000444, originalGoalSource: 'user', revision: 1,
    });
    const toggle = host.getByRole('switch', { name: SEPARATE_LABEL, exact: true });
    await toggle.click();
    const originalInput = host.getByRole('textbox', { name: '原始目标（锚点）', exact: true });
    const stageInput = host.getByRole('textbox', { name: '当前阶段计划', exact: true });
    await originalInput.waitFor({ state: 'visible' });
    await originalInput.fill(B);
    await stageInput.fill(C);
    assert.equal(await toggle.getAttribute('aria-disabled'), 'true', 'MF-01b：B≠C 时开关锁定开启');
    assert.ok((await host.innerText()).includes(LOCKED_HINT));
    await toggle.evaluate(el => el.click());
    await page.waitForTimeout(60);
    assert.equal(await originalInput.count(), 1, 'MF-01b：分开编辑双输入区必须保持');
    assert.equal(await originalInput.inputValue(), B, 'MF-01b：锚点草稿 B 绝不能丢失或被阶段计划 C 覆盖');
    assert.equal(await stageInput.inputValue(), C);
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    const before = Date.now();
    await host.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(({ original, stage }) => window.fixture.goalCalls.some(call => call.action === 'update' && call.originalGoal === original && call.text === stage), { original: B, stage: C });
    const doc = await page.evaluate(() => window.fixture.goalDoc('a1'));
    assert.equal(doc.originalGoal, B, 'MF-01b：保存后锚点为 B');
    assert.equal(doc.text, C, 'MF-01b：保存后阶段计划为 C');
    assert.equal(doc.originalGoalSource, 'user');
    assert.ok(doc.originalGoalSetAt >= before, 'MF-01b：用户修订锚点刷新时间戳');
    assert.equal(doc.history.at(-1).originalGoal, B);
    assert.equal(doc.history.at(-1).text, C);
  });

  await check('R214 R1 MF-01c Edge 桌面 GoalEditScreen分开后仅改锚点B：阶段仍A，两端B≠A开关锁定开启，强制触发不丢失草稿B；保存 originalGoal=B / text=A 并留痕 history', async () => {
    const A = '同文初始目标A：阶段计划保持此内容。';
    const B = '用户仅修订原始目标锚点B：长期方向更清晰，阶段计划暂不改。';
    const host = await seedAndMountEdit({ width: 1280, height: 800 }, A, {
      originalGoal: A, originalGoalSetAt: 1700000000555, originalGoalSource: 'user', revision: 1,
    });
    const toggle = host.getByRole('switch', { name: SEPARATE_LABEL, exact: true });
    await toggle.click();
    const originalInput = host.getByRole('textbox', { name: '原始目标（锚点）', exact: true });
    const stageInput = host.getByRole('textbox', { name: '当前阶段计划', exact: true });
    await originalInput.waitFor({ state: 'visible' });
    await originalInput.fill(B);
    assert.equal(await stageInput.inputValue(), A);
    assert.equal(await toggle.getAttribute('aria-disabled'), 'true', 'MF-01c：B≠A 时开关锁定开启');
    assert.ok((await host.innerText()).includes(LOCKED_HINT));
    await toggle.evaluate(el => el.click());
    await page.waitForTimeout(60);
    assert.equal(await originalInput.count(), 1);
    assert.equal(await originalInput.inputValue(), B, 'MF-01c：仅改锚点 B 后强制触发也不能静默丢失 B');
    assert.equal(await stageInput.inputValue(), A, 'MF-01c：阶段计划草稿仍为 A');
    const before = Date.now();
    await host.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(original => window.fixture.goalCalls.some(call => call.action === 'update' && call.originalGoal === original), B);
    const result = await page.evaluate(() => ({
      call: window.fixture.goalCalls.filter(call => call.action === 'update').at(-1),
      doc: window.fixture.goalDoc('a1'),
    }));
    assert.equal(result.call.originalGoal, B);
    assert.equal(result.call.text, A, 'MF-01c：仅改锚点时仍提交当前阶段计划 A');
    assert.equal(result.doc.originalGoal, B);
    assert.equal(result.doc.text, A);
    assert.ok(result.doc.originalGoalSetAt >= before);
    assert.equal(result.doc.history.at(-1).originalGoal, B);
    assert.equal(result.doc.history.at(-1).text, A);
  });

  await check('R214 R1 MF-01d Edge 桌面 GoalEditScreen两端草稿相等时可安全关回同步：D=D 开关解锁恢复可用，关回后单输入框为D且无丢失；再同步改写E后重新展开双输入均继承E', async () => {
    const A = '同文初始目标A：可安全往返同步编辑。';
    const D = '两端分别改成相同内容D：此时才允许安全回到同步单输入框。';
    const E = '关回同步后单栏改写为E：原始目标与阶段计划重新一起同步更新。';
    const host = await seedAndMountEdit({ width: 1280, height: 800 }, A, {
      originalGoal: A, originalGoalSetAt: 1700000000666, originalGoalSource: 'user', revision: 1,
    });
    const toggle = host.getByRole('switch', { name: SEPARATE_LABEL, exact: true });
    await toggle.click();
    const originalInput = host.getByRole('textbox', { name: '原始目标（锚点）', exact: true });
    const stageInput = host.getByRole('textbox', { name: '当前阶段计划', exact: true });
    await originalInput.waitFor({ state: 'visible' });
    await stageInput.fill(D);
    await originalInput.fill(D);
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    assert.notEqual(await toggle.getAttribute('aria-disabled'), 'true', 'MF-01d：D=D 两端相等时开关必须解锁可安全关回同步');
    assert.ok(!(await host.innerText()).includes(LOCKED_HINT), 'MF-01d：两端相等后不再显示锁定提示');
    await toggle.click();
    const linked = host.getByRole('textbox', { name: '会话目标全文', exact: true });
    await linked.waitFor({ state: 'visible' });
    assert.equal(await linked.inputValue(), D, 'MF-01d：安全关回后同步单输入框保留共同草稿 D');
    assert.equal(await originalInput.count(), 0);
    assert.equal(await stageInput.count(), 0);
    await linked.fill(E);
    await toggle.click();
    await originalInput.waitFor({ state: 'visible' });
    assert.equal(await originalInput.inputValue(), E, 'MF-01d：重新展开后锚点草稿继承同步更新 E');
    assert.equal(await stageInput.inputValue(), E, 'MF-01d：重新展开后阶段计划草稿继承同步更新 E');
    await host.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(stage => window.fixture.goalCalls.some(call => call.action === 'update' && call.text === stage), E);
    const doc = await page.evaluate(() => window.fixture.goalDoc('a1'));
    assert.equal(doc.originalGoal, E);
    assert.equal(doc.text, E);
    assert.equal(doc.history.at(-1).originalGoal, E);
    assert.equal(doc.history.at(-1).text, E);
  });

  await check('R214 R1 MF-02 Edge 桌面 GoalEditScreen历史无锚点旧文档单栏改字：不显示分开编辑/锚点输入区，保存 RPC 载荷严格仅 action/agentId/notify/text、不含 originalGoal，不提前冻结锚点', async () => {
    const OLD_LEGACY_TEXT = '历史旧文档无锚点的原始正文：旧单栏整体目标。';
    const NEW_LEGACY_TEXT = '历史旧文档单栏改字后的新正文：仅更新 text，不偷偷冻结 originalGoal。';
    const host = await seedAndMountEdit({ width: 1280, height: 800 }, OLD_LEGACY_TEXT, {
      originalGoal: undefined, originalGoalSetAt: undefined, originalGoalSource: undefined, revision: 5,
    });
    const linked = host.getByRole('textbox', { name: '会话目标全文', exact: true });
    await linked.waitFor({ state: 'visible' });
    assert.equal(await linked.inputValue(), OLD_LEGACY_TEXT);
    assert.equal(await host.getByRole('textbox', { name: '原始目标（锚点）', exact: true }).count(), 0, 'MF-02：旧文档无锚点只显示单栏，不出现双字段输入区');
    assert.equal(await host.getByRole('textbox', { name: '当前阶段计划', exact: true }).count(), 0);
    assert.equal(await host.getByRole('switch', { name: SEPARATE_LABEL, exact: true }).count(), 0, 'MF-02：旧文档无原始锚点不提供分开编辑开关');
    await linked.fill(NEW_LEGACY_TEXT);
    await host.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(text => window.fixture.goalCalls.some(call => call.action === 'update' && call.text === text), NEW_LEGACY_TEXT);
    const result = await page.evaluate(() => ({
      call: window.fixture.goalCalls.filter(call => call.action === 'update').at(-1),
      doc: window.fixture.goalDoc('a1'),
    }));
    assert.equal(result.call.text, NEW_LEGACY_TEXT);
    assert.equal(Object.prototype.hasOwnProperty.call(result.call, 'originalGoal'), false, 'MF-02：旧文档单栏改字保存 RPC 载荷严格不得含 originalGoal 字段');
    // 夹具 goalCalls 额外记录来源 hostId（非 RPC 输入字段）；排除该审计字段后真实 update 输入严格只有 action/agentId/notify/text。
    assert.deepEqual(Object.keys(result.call).filter(key => key !== 'hostId').sort(), ['action', 'agentId', 'notify', 'text'], 'MF-02：旧文档单栏 update 载荷只能是 action/agentId/notify/text');
    assert.equal(result.doc.text, NEW_LEGACY_TEXT);
    assert.equal(result.doc.originalGoal, undefined, 'MF-02：旧文档保存后不得被提前冻结 originalGoal');
    assert.equal(result.doc.originalGoalSetAt, undefined);
    assert.equal(result.doc.originalGoalSource, undefined);
    assert.equal(result.doc.history.at(-1).text, NEW_LEGACY_TEXT);
    assert.equal(result.doc.history.at(-1).originalGoal, undefined, 'MF-02：旧单栏修订 history 不写 originalGoal');
    await page.screenshot({ path: join(evidenceDir, 'r214-r1-mf02-legacy-single-field.png') });
  });

  // ===================== R2 复审唯一必修 R2-MF-01：旧无锚点脏草稿 × AI 首次冻结锚点并发边界 =====================
  const freezeLegacyAnchorFromRemote = async () => {
    const frozen = await page.evaluate(() => {
      const current = window.fixture.goalDoc('a1');
      const doc = window.fixture.seedGoal('a1', 'AI_STAGE', {
        originalGoal: 'OLD', originalGoalSetAt: Date.now(), originalGoalSource: 'ai', origin: 'ai', revision: current.revision + 1,
      });
      return { originalGoal: doc.originalGoal, originalGoalSetAt: doc.originalGoalSetAt, originalGoalSource: doc.originalGoalSource, text: doc.text, revision: doc.revision };
    });
    assert.equal(frozen.originalGoal, 'OLD');
    assert.equal(frozen.text, 'AI_STAGE');
    assert.equal(frozen.originalGoalSource, 'ai');
    return frozen;
  };
  const waitAutoSeparatedLegacyDraft = async () => page.waitForFunction(() => {
    const hostEl = document.querySelector('[data-testid="r214-goal-edit-host"]');
    if (!hostEl) return false;
    const inputs = [...hostEl.querySelectorAll('textarea')];
    const values = new Map(inputs.map(el => [el.getAttribute('aria-label'), el.value]));
    return inputs.length === 2 && values.get('原始目标（锚点）') === 'OLD' && values.get('当前阶段计划') === 'DRAFT_1';
  }, { timeout: 2500 }).then(() => true).catch(() => false);

  await check('R214 R2 R2-MF-01A Edge 桌面 GoalEditScreen旧无锚点脏草稿DRAFT_1遇AI首次冻结锚点OLD并广播阶段AI_STAGE：自动展开双输入并锁定（锚点OLD/阶段DRAFT_1不丢）；继续键入DRAFT_2保存RPC严格不含originalGoal仅更新text，锚点OLD与来源ai/时间均完好', async () => {
    const host = await seedAndMountEdit({ width: 1280, height: 800 }, 'OLD', {
      originalGoal: undefined, originalGoalSetAt: undefined, originalGoalSource: undefined, revision: 7,
    });
    const linked = host.getByRole('textbox', { name: '会话目标全文', exact: true });
    await linked.waitFor({ state: 'visible' });
    assert.equal(await linked.inputValue(), 'OLD');
    assert.equal(await host.getByRole('switch', { name: SEPARATE_LABEL, exact: true }).count(), 0, 'R2-MF-01A：旧无锚点初始只有单栏');
    await linked.fill('DRAFT_1');
    const frozen = await freezeLegacyAnchorFromRemote();
    const autoSeparated = await waitAutoSeparatedLegacyDraft();
    assert.equal(autoSeparated, true, 'R2-MF-01A：远端首次冻结原锚点且用户已有脏草稿时，必须自动切换为分开编辑双输入（锚点=OLD、阶段=DRAFT_1），不得继续伪装同步单栏');
    const originalInput = host.getByRole('textbox', { name: '原始目标（锚点）', exact: true });
    const stageInput = host.getByRole('textbox', { name: '当前阶段计划', exact: true });
    assert.equal(await originalInput.inputValue(), 'OLD', 'R2-MF-01A：刚冻结的原始目标锚点 OLD 必须完整显示在锚点输入区');
    assert.equal(await stageInput.inputValue(), 'DRAFT_1', 'R2-MF-01A：用户正在输入的阶段草稿 DRAFT_1 不得丢失');
    assert.equal(await host.getByRole('textbox', { name: '会话目标全文', exact: true }).count(), 0, 'R2-MF-01A：自动切换后不再显示同步单栏');
    const toggle = host.getByRole('switch', { name: SEPARATE_LABEL, exact: true });
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    assert.equal(await toggle.getAttribute('aria-disabled'), 'true', 'R2-MF-01A：锚点 OLD 与阶段草稿 DRAFT_1 不同，自动分开后开关必须锁定开启');
    assert.ok((await host.innerText()).includes(LOCKED_HINT), 'R2-MF-01A：锁定态必须清晰提示两端内容已不同需分别编辑');
    assert.ok((await host.innerText()).includes('目标已被更新，已保留你的当前草稿'), 'R2-MF-01A：仍保留 SW-1 温和远程更新提示，不静默丢弃用户草稿');
    assert.ok(!(await host.innerText()).includes('原始目标锚点与当前阶段计划当前一致，默认同步编辑'), 'R2-MF-01A：不得错误提示当前一致默认同步编辑');
    await page.screenshot({ path: join(evidenceDir, 'r214-r2-mf01-a-auto-separated-anchor-locked.png') });
    // 用户在已自动展开的阶段框继续键入 DRAFT_2（不再通过同步单栏写入锚点）。
    await stageInput.fill('DRAFT_2');
    assert.equal(await originalInput.inputValue(), 'OLD', 'R2-MF-01A：继续在阶段框键入 DRAFT_2 后锚点草稿仍为 OLD');
    assert.equal(await stageInput.inputValue(), 'DRAFT_2');
    assert.equal(await toggle.getAttribute('aria-disabled'), 'true');
    await host.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(text => window.fixture.goalCalls.some(call => call.action === 'update' && call.text === text), 'DRAFT_2');
    const result = await page.evaluate(() => ({
      call: window.fixture.goalCalls.filter(call => call.action === 'update').at(-1),
      doc: window.fixture.goalDoc('a1'),
    }));
    assert.equal(result.call.text, 'DRAFT_2');
    assert.equal(Object.prototype.hasOwnProperty.call(result.call, 'originalGoal'), false, 'R2-MF-01A：仅改阶段草稿 DRAFT_2 的保存 RPC 严格不得含 originalGoal，绝不把 AI 刚冻结的 OLD 覆写成 DRAFT_2');
    assert.deepEqual(Object.keys(result.call).filter(key => key !== 'hostId').sort(), ['action', 'agentId', 'notify', 'text'], 'R2-MF-01A：保存真实 RPC 输入仅 action/agentId/notify/text');
    assert.equal(result.doc.text, 'DRAFT_2', 'R2-MF-01A：阶段计划正确落盘 DRAFT_2');
    assert.equal(result.doc.originalGoal, 'OLD', 'R2-MF-01A：AI 首次冻结的原始目标锚点 OLD 完好无损');
    assert.equal(result.doc.originalGoalSource, 'ai', 'R2-MF-01A：未修订锚点不得篡改来源 ai');
    assert.equal(result.doc.originalGoalSetAt, frozen.originalGoalSetAt, 'R2-MF-01A：未修订锚点不得刷新冻结时间戳');
    assert.equal(result.doc.history.at(-1).text, 'DRAFT_2');
    assert.equal(result.doc.history.at(-1).originalGoal, undefined, 'R2-MF-01A：阶段修订 history 不得冒充锚点修订');
  });

  await check('R214 R2 R2-MF-01B Edge 桌面 GoalEditScreen旧无锚点脏草稿遇AI首次冻结后自动分开，用户继续键入阶段DRAFT_2并主动把锚点OLD改为USER_ANCHOR保存：RPC正确携带originalGoal=USER_ANCHOR与text=DRAFT_2并刷新user来源与history', async () => {
    const host = await seedAndMountEdit({ width: 1280, height: 800 }, 'OLD', {
      originalGoal: undefined, originalGoalSetAt: undefined, originalGoalSource: undefined, revision: 9,
    });
    const linked = host.getByRole('textbox', { name: '会话目标全文', exact: true });
    await linked.waitFor({ state: 'visible' });
    await linked.fill('DRAFT_1');
    const frozen = await freezeLegacyAnchorFromRemote();
    assert.equal(await waitAutoSeparatedLegacyDraft(), true, 'R2-MF-01B：并发首次冻结后同样先自动进入分开双输入并保留 DRAFT_1');
    const originalInput = host.getByRole('textbox', { name: '原始目标（锚点）', exact: true });
    const stageInput = host.getByRole('textbox', { name: '当前阶段计划', exact: true });
    const toggle = host.getByRole('switch', { name: SEPARATE_LABEL, exact: true });
    assert.equal(await originalInput.inputValue(), 'OLD');
    assert.equal(await stageInput.inputValue(), 'DRAFT_1');
    assert.equal(await toggle.getAttribute('aria-disabled'), 'true');
    await stageInput.fill('DRAFT_2');
    await originalInput.fill('USER_ANCHOR');
    assert.equal(await originalInput.inputValue(), 'USER_ANCHOR');
    assert.equal(await stageInput.inputValue(), 'DRAFT_2');
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    assert.equal(await toggle.getAttribute('aria-disabled'), 'true', 'R2-MF-01B：用户主动修订锚点后两端仍不同，开关保持锁定');
    await page.screenshot({ path: join(evidenceDir, 'r214-r2-mf01-b-user-anchor-revised.png') });
    const before = Date.now();
    await host.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await page.waitForFunction(() => window.fixture.goalCalls.some(call => call.action === 'update' && call.originalGoal === 'USER_ANCHOR' && call.text === 'DRAFT_2'));
    const result = await page.evaluate(() => ({
      call: window.fixture.goalCalls.filter(call => call.action === 'update').at(-1),
      doc: window.fixture.goalDoc('a1'),
    }));
    assert.equal(result.call.originalGoal, 'USER_ANCHOR', 'R2-MF-01B：用户主动把锚点改为 USER_ANCHOR 后保存必须携带 originalGoal=USER_ANCHOR');
    assert.equal(result.call.text, 'DRAFT_2', 'R2-MF-01B：同时保存继续键入后的阶段草稿 DRAFT_2');
    assert.deepEqual(Object.keys(result.call).filter(key => key !== 'hostId').sort(), ['action', 'agentId', 'notify', 'originalGoal', 'text']);
    assert.equal(result.doc.originalGoal, 'USER_ANCHOR');
    assert.equal(result.doc.text, 'DRAFT_2');
    assert.equal(result.doc.originalGoalSource, 'user', 'R2-MF-01B：用户显式修订锚点后来源刷新为 user');
    assert.ok(result.doc.originalGoalSetAt >= before && result.doc.originalGoalSetAt >= frozen.originalGoalSetAt, 'R2-MF-01B：用户修订锚点刷新 originalGoalSetAt');
    assert.equal(result.doc.history.at(-1).originalGoal, 'USER_ANCHOR', 'R2-MF-01B：history 留痕用户新锚点');
    assert.equal(result.doc.history.at(-1).text, 'DRAFT_2');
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
