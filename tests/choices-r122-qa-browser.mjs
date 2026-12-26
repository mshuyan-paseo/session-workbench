import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { sanitizeError } from '../shared/sanitize.ts';
import { scanReadability, hexToRgb, lightTheme, darkTheme } from './host-theme.mjs';

/**
 * R122/R127 真实无头 Chromium E2E：顶栏「问答」分层胶囊 + 双分区问答面板 +
 * 官方 <Markdown> 真实块级/行内渲染 + R127 标已读即直接移除/全部已读清空/无单独移除按钮跨端同步 +
 * 桌面 1280 / 手机 390 / 手机 320 × 浅/深色可读性与零横向溢出。
 *
 * 使用真实生产组件：
 *  - client/choices/pending-choices.tsx（registerChoicePill → PendingChoicesPill / PendingChoicesPanel）
 *  - client/choices/choice-card.tsx（ChoiceCardSurface，待我处理区保持原实现）
 *  - shared/qa-answers.ts（QA_ANSWERS_METADATA_KEY / QA_ANSWERS_TOOL / summarizeQaAnswers / QA_ANSWERS_RPC_NAME）
 * 宿主替身 tests/choices-host.jsx 忠实实现 localStorage metadata + 跨页 storage 广播 + QA 控制 RPC。
 */
const bundle = await build({
  entryPoints: ['tests/choices-r50-fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline',
  plugins: [{
    name: 'choices-r122-host',
    setup(builder) {
      builder.onResolve({ filter: /^(choices-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'choices-r122-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'choices-r122-test' }, async () => ({ contents: await (await import('node:fs/promises')).readFile('tests/choices-host.jsx', 'utf8'), loader: 'jsx', resolveDir: process.cwd() }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font:16px system-ui;background:#f5f5f6;color:#252529;margin:0}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
const server = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.R122_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-choices-r122-evidence');
await mkdir(evidenceDir, { recursive: true });

const browser = await launchHeadlessChromium();
let count = 0;
const errors = [];
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS ${++count}: ${name}`);
  } catch (error) {
    const message = sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error));
    failures.push({ name, message });
    console.error(`FAIL: ${name}\n  ${message}`);
  }
}

const QA_KEY = 'session-workbench-qa-answers';
const QA_RPC = 'session-workbench.qa-answers.control';
const PENDING_ID = 'plugin-composer-pill-session-workbench-choices-pending';
const rgb = hex => { const [r, g, b] = hexToRgb(hex); return `rgb(${r}, ${g}, ${b})`; };
const panel = page => page.locator('[data-testid="choices-pending-panel"]');
const pill = (page, label) => page.getByRole('button', { name: label, exact: true });
const qa = (page, id) => panel(page).locator(`[data-testid="qa-answer-card-${id}"]`);
const buttonIn = (scope, label) => scope.getByRole('button', { name: label, exact: true });

function pendingInput(title) {
  return {
    title,
    hint: '确认后继续执行；非问答内容不进入 AI 回答区',
    items: [
      { id: 'opt-a', label: '确认继续执行', defaultChecked: true },
      { id: 'opt-b', label: '补充说明事项' },
    ],
    actions: [
      { id: 'confirm', label: '确认继续', kind: 'primary', submitsSelections: true },
      { id: 'later', label: '稍后处理', kind: 'secondary', submitsSelections: false },
    ],
  };
}
function textInput(title) {
  return {
    title, hint: '补充回答后提交', mode: 'text',
    items: [{ id: 'q1', label: '按计划继续' }],
  };
}

const LONG_URL = `https://example.com/docs/${'very-long-segment-'.repeat(14)}?from=qa-panel#conclusion`;
const BARE_URL = `https://example.com/archive/${'x'.repeat(160)}`;
const RICH_PARAS = Array.from({ length: 10 }, (_, i) =>
  `第 ${i + 1} 段补充说明：这是一段有意拉长用于验证纵向滚动与可读性的正文，包含 **关键取舍** 与行内代码 \`session-workbench-qa-answers\`，确保长内容不会把底部操作区挤出面板，也不会在 320px 窄屏产生任何横向滚动。`).join('\n\n');
const RICH_ANSWER = [
  '### 发布策略结论',
  '',
  '推荐 **先灰度再全量**，原因如下：',
  '',
  '- 风险可控，可在 15 分钟内回滚',
  '- 指标齐全，便于观察真实流量',
  '- 配置项 `session-workbench-qa-answers` 与 `veryLongInlineIdentifierForNarrowViewportWrappingTest` 保持独立',
  '',
  '```ts',
  `const veryLongUrl = "${BARE_URL}";`,
  'const config = { metadataKey: "session-workbench-qa-answers", maxAnswers: 30 };',
  '```',
  '',
  `完整设计见 [发布设计文档](${LONG_URL})，或直接访问 ${BARE_URL}。`,
  '',
  RICH_PARAS,
].join('\n');
const RICH_DETAIL = [
  '### 依据与补充',
  '',
  '- **压测数据**：预发环境连续 3 轮零重复入账。',
  '- 回滚脚本：`rollback --to previous`',
  '- 独立 metadata 键：`session-workbench-qa-answers`。',
  '',
  '```sh',
  `curl -s "${LONG_URL}" | tee /tmp/qa-panel-evidence.log`,
  '```',
  '',
  '以上依据默认折叠，按需展开查看。',
].join('\n');

function qaDefsForRich(base = Date.now() - 5000) {
  return [{
    answerId: 'qa-1',
    question: '灰度发布前应该如何控制风险并保留可回滚依据？',
    summary: '先灰度 5% 观察一轮，再全量；风险与回滚依据可随时回看。',
    answer: RICH_ANSWER,
    detail: RICH_DETAIL,
    read: false,
    createdAt: base,
    updatedAt: base,
  }];
}

async function openClient({ viewport, compact, mode, isMobile = false, hasTouch = false }) {
  const context = await browser.newContext({
    viewport,
    ...(isMobile ? { isMobile: true, hasTouch: true } : {}),
    ...(hasTouch && !isMobile ? { hasTouch: true } : {}),
  });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.stack ?? error.message));
  page.setDefaultTimeout(9000);
  await page.goto(url);
  await page.evaluate(({ isCompact, themeMode }) => {
    window.fixture.setLayout({ compact: isCompact, platform: isCompact ? 'ios' : 'web' });
    window.fixture.setTheme(themeMode);
  }, { isCompact: compact, themeMode: mode });
  return { context, page };
}

async function seed(page, { choices = [], qa: qaDefs = [] } = {}) {
  await page.evaluate(({ choices: choiceDefs, qa: answerDefs }) => {
    const fixture = window.fixture;
    fixture.clearChoices('a1');
    fixture.clearQaAnswers('a1');
    fixture.clearCards();
    if (choiceDefs.length > 0) fixture.seedCards('a1', choiceDefs);
    if (answerDefs.length > 0) fixture.seedQaAnswers('a1', answerDefs, Date.now() - 50_000);
  }, { choices, qa: qaDefs });
}

async function waitPillLabel(page, label) {
  await page.waitForFunction(expected => {
    const el = document.querySelector('[data-host-composer-pill="true"]');
    return !!el && el.textContent.trim() === expected;
  }, label);
}
async function waitNoPill(page) {
  await page.waitForFunction(() => !document.querySelector('[data-host-composer-pill="true"]'));
}
async function pillIconColor(page) {
  return page.locator('[data-host-composer-pill="true"] [data-icon="MessageSquareText"]').first().evaluate(el => getComputedStyle(el).color);
}
async function openPanelViaPill(page, label) {
  await waitPillLabel(page, label);
  await pill(page, label).click();
  await panel(page).waitFor({ state: 'visible' });
}
async function closePanel(page) {
  if (await panel(page).count()) {
    await panel(page).locator('[data-testid="qa-panel-close"]').click();
    await panel(page).waitFor({ state: 'detached' });
  }
}
async function qaDoc(page) {
  return page.evaluate(agentId => window.fixture.qaDoc(agentId), 'a1');
}
async function setLayoutTheme(page, compact, mode) {
  await page.evaluate(({ isCompact, themeMode }) => {
    window.fixture.setLayout({ compact: isCompact, platform: isCompact ? 'ios' : 'web' });
    window.fixture.setTheme(themeMode);
  }, { isCompact: compact, themeMode: mode });
}

try {
  // =========================================================================
  // 1) 胶囊分层四态 + 全零隐藏（桌面浅色）
  // =========================================================================
  {
    const { context, page } = await openClient({ viewport: { width: 1280, height: 900 }, compact: false, mode: 'light' });
    try {
      await check('R122 胶囊分层四态 + 全零隐藏：文案与图标色严格按 statusWarning/accent/foregroundMuted 分层', async () => {
        const now = Date.now();
        // 待处理 + 未读新答：橙色高亮
        await seed(page, {
          choices: [{ input: pendingInput('分层一：待处理 + 未读') }],
          qa: [
            { answerId: 'qa-1', question: '未读问题', answer: '未读回答', read: false, createdAt: now - 2000, updatedAt: now - 2000 },
            { answerId: 'qa-2', question: '已读问题', answer: '已读回答', read: true, readAt: now - 1000, createdAt: now - 3000, updatedAt: now - 3000 },
          ],
        });
        await waitPillLabel(page, '问答 · 1待答 · 1新答');
        assert.equal(await pill(page, '问答 · 1待答 · 1新答').getAttribute('aria-label'), '问答 · 1待答 · 1新答');
        assert.equal(await pillIconColor(page), rgb(lightTheme.colors.statusWarning), '待处理优先：图标橙 statusWarning');
        const fit = await page.locator('[data-composer-pill-label="true"]').evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
        assert.ok(fit.sw <= fit.cw + 0.5, `最长组合文案不得省略截断: ${JSON.stringify(fit)}`);
        await page.screenshot({ path: join(evidenceDir, 'r122-pill-pending-unread-light.png'), fullPage: false });

        // 有待处理、无未读（有已读历史）：橙色仅显示待答数
        await seed(page, {
          choices: [{ input: pendingInput('分层二：只有待处理') }],
          qa: [{ answerId: 'qa-1', question: '已读历史', answer: '已读回答', read: true, readAt: now - 1000 }],
        });
        await waitPillLabel(page, '问答 · 1待答');
        assert.equal(await pillIconColor(page), rgb(lightTheme.colors.statusWarning));

        // 无待处理、有未读：柔和 accent
        await seed(page, {
          qa: [
            { answerId: 'qa-1', question: '未读一', answer: '回答一', read: false, createdAt: now - 2000, updatedAt: now - 2000 },
            { answerId: 'qa-2', question: '未读二', answer: '回答二', read: false, createdAt: now - 1000, updatedAt: now - 1000 },
          ],
        });
        await waitPillLabel(page, '问答 · 2新答');
        assert.equal(await pill(page, '问答 · 2新答').getAttribute('aria-label'), '问答 · 2新答');
        assert.equal(await pillIconColor(page), rgb(lightTheme.colors.accent), '仅未读新答：图标 accent');
        await page.screenshot({ path: join(evidenceDir, 'r122-pill-unread-only-light.png'), fullPage: false });

        // 无待处理、无未读、有历史：安静常驻 foregroundMuted
        await seed(page, {
          qa: [
            { answerId: 'qa-1', question: '已读一', answer: '回答一', read: true, readAt: now - 2000, createdAt: now - 3000, updatedAt: now - 2000 },
            { answerId: 'qa-2', question: '已读二', answer: '回答二', read: true, readAt: now - 1000, createdAt: now - 2000, updatedAt: now - 1000 },
          ],
        });
        await waitPillLabel(page, '问答');
        assert.equal(await pill(page, '问答').getAttribute('aria-label'), '问答');
        assert.equal(await pillIconColor(page), rgb(lightTheme.colors.foregroundMuted));
        // 点击安静胶囊：只有 AI 回答一个分区，直接展示，无多余分段标签。
        await pill(page, '问答').click();
        await panel(page).waitFor({ state: 'visible' });
        assert.equal((await panel(page).getByTestId('choices-pending-title').innerText()).trim(), '问答');
        assert.equal((await panel(page).getByTestId('qa-panel-status').innerText()).trim(), '共 2 条');
        assert.equal(await panel(page).locator('[data-testid="qa-tab-pending"], [data-testid="qa-tab-answers"]').count(), 0, '仅 AI 回答分区时省掉分段标签');
        assert.equal(await panel(page).locator('[data-testid^="qa-answer-card-"]').count(), 2);
        assert.ok(await panel(page).locator('[data-testid="qa-mark-all-read"]').isVisible(), 'R127：仍有旧版已读残留（totalAnswers>0）时也显示全部已读');
        assert.equal((await panel(page).locator('[data-testid="qa-mark-all-read"]').innerText()).trim(), '全部已读');
        assert.equal(await panel(page).locator('[data-testid^="qa-answer-remove-"]').count(), 0, 'R127：取消单独移除按钮');
        assert.equal(await qa(page, 'qa-2').locator('[data-markdown="true"]').count(), 1, '最新一条已读回答默认展开');
        await closePanel(page);

        // 待处理与历史回答均为 0：彻底隐藏，不占位。
        await seed(page, { choices: [], qa: [] });
        await waitNoPill(page);
        assert.equal(await page.locator('[data-testid="composer-pills"]').innerText(), '', '全零时胶囊不占位');
      });
    } finally { await context.close(); }
  }

  // =========================================================================
  // 2) 双分区切换 + 标已读/标未读/全部已读/移除 + 草稿保留
  // =========================================================================
  {
    const { context, page } = await openClient({ viewport: { width: 1280, height: 900 }, compact: false, mode: 'light' });
    try {
      await check('R122 双分区：待我处理 (1) / AI 回答 (2) 分段默认先展待处理，一键切 AI 回答；真实 Markdown/详情/折叠/标已读即移除/全部已读清空全链路（无单独移除按钮）', async () => {
        const now = Date.now();
        await seed(page, {
          choices: [{ input: { ...pendingInput('双分区：选择要汇报的内容'), allowNote: true, notePlaceholder: '补充说明（可选）' } }],
          qa: [
            { answerId: 'qa-1', question: '最新未读问题', summary: '一句话结论预览', answer: '### 最新回答\n\n- **重点**内容\n- 行内 `code`', detail: '### 依据\n\n- 详情依据列表', read: false, createdAt: now - 3000, updatedAt: now - 1000 },
            { answerId: 'qa-2', question: '较早已读问题', answer: '较早的回答正文', read: true, readAt: now - 2000, createdAt: now - 5000, updatedAt: now - 3000 },
          ],
        });
        await openPanelViaPill(page, '问答 · 1待答 · 1新答');
        try {
          assert.equal((await panel(page).getByTestId('choices-pending-title').innerText()).trim(), '问答');
          assert.equal((await panel(page).getByTestId('qa-panel-status').innerText()).trim(), '1待答 · 1新答');
          const pendingTab = panel(page).locator('[data-testid="qa-tab-pending"]');
          const answersTab = panel(page).locator('[data-testid="qa-tab-answers"]');
          assert.equal((await pendingTab.innerText()).trim(), '待我处理 (1)');
          assert.equal((await answersTab.innerText()).trim(), 'AI 回答 (2)');
          assert.equal(await pendingTab.getAttribute('aria-selected'), 'true', '默认先展待我处理');
          assert.equal(await answersTab.getAttribute('aria-selected'), 'false');
          assert.ok(await answersTab.locator('[data-testid="qa-tab-answers-dot"]').isVisible(), 'AI 标签未读圆点');
          assert.ok(await panel(page).locator('[data-testid="choice-pending-card-c-1"]').isVisible(), '待我处理保留 ChoiceCardSurface');
          assert.equal(await panel(page).locator('[data-testid^="qa-answer-card-"]').count(), 0, '待处理激活时不渲染回答长文');
          assert.ok(await panel(page).locator('[data-testid="qa-mark-all-read"]').isVisible(), '有未读时显示全部已读');

          // 待处理草稿仍由原 ChoiceCardSurface 持久化：关闭重开保留。
          const card = panel(page).locator('[data-testid="choice-pending-card-c-1"]');
          const note = card.getByRole('textbox', { name: '补充说明', exact: true });
          await note.fill('关闭重开仍保留的草稿');
          await closePanel(page);
          await openPanelViaPill(page, '问答 · 1待答 · 1新答');
          assert.equal(await panel(page).getByRole('textbox', { name: '补充说明', exact: true }).inputValue(), '关闭重开仍保留的草稿');

          // 一键切到 AI 回答：待处理让位，长 Markdown 与卡片不互相挤爆高度。
          await panel(page).locator('[data-testid="qa-tab-answers"]').click();
          await qa(page, 'qa-1').waitFor({ state: 'visible' });
          assert.equal(await pendingTab.getAttribute('aria-selected'), 'false');
          assert.equal(await answersTab.getAttribute('aria-selected'), 'true');
          assert.equal(await panel(page).locator('[data-testid="choice-pending-card-c-1"]').count(), 0, 'AI 回答视图不渲染待处理卡片');
          let noStamp = 0;
          for (let i = 0; i < 40 && noStamp < 2; i += 1) {
            if (await panel(page).locator('[data-testid="choice-card-c-1"]').count()) noStamp += 1;
            else noStamp = 0;
            await page.waitForTimeout(50);
          }
          assert.equal(await panel(page).locator('[data-testid="choice-pending-card-c-1"]').count(), 0, '待处理卡未在 AI 视图挂载');
          // 默认展开最新未读 qa-1；qa-2 折叠为紧凑问题条。
          const md = qa(page, 'qa-1').locator('[data-testid="qa-answer-body-qa-1"] [data-markdown="true"]');
          await md.waitFor({ state: 'visible' });
          assert.equal(await md.locator('[data-md-block="heading"]').first().innerText(), '最新回答');
          assert.equal(await md.locator('strong').first().innerText(), '重点');
          assert.equal(await md.locator('[data-md-block="list-item"]').count(), 2);
          assert.equal(await md.locator('code[data-md-inline="code"]').first().innerText(), 'code');
          assert.equal(await qa(page, 'qa-1').locator('[data-testid="qa-answer-summary-qa-1"]').innerText(), '一句话结论预览');
          assert.ok(await qa(page, 'qa-1').locator('[data-testid="qa-answer-unread-dot-qa-1"]').isVisible());
          assert.equal((await qa(page, 'qa-1').locator('[data-testid="qa-answer-unread-badge-qa-1"]').innerText()).trim(), '未读');
          assert.equal(await qa(page, 'qa-2').locator('[data-markdown="true"]').count(), 0, '其余回答默认折叠');
          assert.equal(await qa(page, 'qa-2').locator('[data-testid="qa-answer-toggle-qa-2"]').getAttribute('aria-expanded'), 'false');
          assert.equal(await qa(page, 'qa-2').locator('[data-testid="qa-answer-unread-dot-qa-2"]').count(), 0, '已读项无未读圆点/徽标');
          // 点击折叠条展开 qa-2，再点折叠。
          await qa(page, 'qa-2').locator('[data-testid="qa-answer-toggle-qa-2"]').click();
          await qa(page, 'qa-2').locator('[data-testid="qa-answer-body-qa-2"]').waitFor({ state: 'visible' });
          assert.ok((await qa(page, 'qa-2').locator('[data-markdown="true"]').innerText()).includes('较早的回答正文'));
          assert.equal(await qa(page, 'qa-2').locator('[data-testid="qa-answer-toggle-qa-2"]').getAttribute('aria-expanded'), 'true');
          await qa(page, 'qa-2').locator('[data-testid="qa-answer-toggle-qa-2"]').click();
          await qa(page, 'qa-2').locator('[data-testid="qa-answer-body-qa-2"]').waitFor({ state: 'detached' });
          // detail 默认折叠，点击展开经官方 Markdown 渲染。
          assert.equal(await qa(page, 'qa-1').locator('[data-testid="qa-answer-detail-qa-1"]').count(), 0);
          assert.equal((await qa(page, 'qa-1').locator('[data-testid="qa-answer-detail-toggle-qa-1"]').innerText()).trim(), '展开依据/详情');
          await qa(page, 'qa-1').locator('[data-testid="qa-answer-detail-toggle-qa-1"]').click();
          const detailMd = qa(page, 'qa-1').locator('[data-testid="qa-answer-detail-qa-1"] [data-markdown="true"]');
          await detailMd.waitFor({ state: 'visible' });
          assert.equal(await detailMd.locator('[data-md-block="heading"]').first().innerText(), '依据');
          assert.equal(await detailMd.locator('[data-md-block="list-item"]').count(), 1);
          assert.equal((await qa(page, 'qa-1').locator('[data-testid="qa-answer-detail-toggle-qa-1"]').innerText()).trim(), '收起依据/详情');

          // R127：彻底没有单独「移除」按钮；唯一读态按钮为「标已读」。
          assert.equal(await panel(page).locator('[data-testid^="qa-answer-remove-"]').count(), 0, 'R127：取消单独移除按钮');
          assert.equal(await qa(page, 'qa-1').getByRole('button', { name: '移除', exact: true }).count(), 0);
          assert.equal((await qa(page, 'qa-1').locator('[data-testid="qa-answer-mark-read-qa-1"]').innerText()).trim(), '标已读');
          // 标已读：真实 RPC → 直接从 metadata 移除 + 卡片立即消失 + 实时回退展开下一条最新回答（旧版已读残留 qa-2）。
          const readClickedAt = Date.now();
          await qa(page, 'qa-1').locator('[data-testid="qa-answer-mark-read-qa-1"]').click();
          await qa(page, 'qa-1').waitFor({ state: 'detached' });
          assert.ok(Date.now() - readClickedAt < 2000, 'R127：点击标已读后卡片应立即消失，无需确认或二次操作');
          await page.waitForFunction(() => {
            const doc = window.fixture.qaDoc('a1');
            return !!doc && !Object.hasOwn(doc.items ?? {}, 'qa-1') && Array.isArray(doc.order) && !doc.order.includes('qa-1');
          });
          const afterRead = await qaDoc(page);
          assert.equal(Object.hasOwn(afterRead.items, 'qa-1'), false, '标已读后 items 不再保留 qa-1');
          assert.deepEqual(afterRead.order, ['qa-2'], 'order 同步移除');
          assert.equal(Object.keys(afterRead.items).length, 1);
          assert.equal(afterRead.items['qa-2'].read, true, 'qa-2 为旧版已读残留');
          assert.equal(afterRead.seq, 2, '标已读移除后 seq 不回退');
          assert.ok(await panel(page).isVisible(), '仍有回答/待处理时面板保持打开');
          assert.ok(await qa(page, 'qa-2').isVisible(), '剩余旧版残留仍在列表直到用户处理');
          const legacyBody = qa(page, 'qa-2').locator('[data-testid="qa-answer-body-qa-2"] [data-markdown="true"]');
          await legacyBody.waitFor({ state: 'visible' });
          assert.ok((await legacyBody.innerText()).includes('较早的回答正文'), '移除唯一展开项后自动回退展开下一条最新回答');
          assert.equal(await qa(page, 'qa-2').locator('[data-testid="qa-answer-toggle-qa-2"]').getAttribute('aria-expanded'), 'true');
          assert.equal((await qa(page, 'qa-2').locator('[data-testid="qa-answer-mark-read-qa-2"]').innerText()).trim(), '标已读', '旧版残留仍固定显示标已读，不出现标未读');
          assert.equal(await panel(page).locator('[data-testid^="qa-answer-remove-"]').count(), 0);
          assert.equal((await panel(page).locator('[data-testid="qa-tab-answers"]').innerText()).trim(), 'AI 回答 (1)', 'AI 回答计数实时更新');
          assert.equal(await panel(page).locator('[data-testid="qa-tab-answers-dot"]').count(), 0, '无未读后 AI 标签圆点消失');
          assert.equal((await panel(page).getByTestId('qa-panel-status').innerText()).trim(), '1待答');
          await waitPillLabel(page, '问答 · 1待答');
          assert.equal(await pillIconColor(page), rgb(lightTheme.colors.statusWarning), '仍有待处理保持橙色层级');
          assert.ok(await panel(page).locator('[data-testid="qa-mark-all-read"]').isVisible(), 'R127：只要 totalAnswers>0 仍显示全部已读（即使仅剩旧已读残留）');

          // 全部已读：真实 RPC 一键清空全部（含旧版 read:true 残留），仍有待处理时面板不关、自动回到待我处理单区。
          await panel(page).locator('[data-testid="qa-mark-all-read"]').click();
          await page.waitForFunction(() => {
            const doc = window.fixture.qaDoc('a1');
            return !!doc && Object.keys(doc.items ?? {}).length === 0 && Array.isArray(doc.order) && doc.order.length === 0;
          });
          await qa(page, 'qa-2').waitFor({ state: 'detached' });
          await page.waitForFunction(() => document.querySelectorAll('[data-testid^="qa-answer-card-"]').length === 0);
          await panel(page).locator('[data-testid="choice-pending-card-c-1"]').waitFor({ state: 'visible' });
          assert.ok(await panel(page).isVisible(), '全部已读清空回答后仍有待处理卡，面板绝不误关');
          assert.equal(await panel(page).locator('[data-testid="qa-tab-pending"], [data-testid="qa-tab-answers"]').count(), 0, '仅剩待我处理单区时省掉分段标签');
          assert.equal(await panel(page).locator('[data-testid="qa-mark-all-read"]').count(), 0, '回答清空后全部已读按钮消失');
          assert.equal((await panel(page).getByTestId('qa-panel-status').innerText()).trim(), '1待答');
          const afterAllRead = await qaDoc(page);
          assert.deepEqual(afterAllRead.items, {}, '全部已读清空全部回答（含旧版 read:true 残留）');
          assert.deepEqual(afterAllRead.order, []);
          assert.equal(afterAllRead.seq, 2, '全部已读清空后 seq 不回退');
          await waitPillLabel(page, '问答 · 1待答');
          const qaCallLog = await page.evaluate(() => window.fixture.qaCalls.map(call => [call.action, call.answerId ?? null]));
          assert.deepEqual(qaCallLog.filter(call => call[0] === 'mark_read'), [['mark_read', 'qa-1']]);
          assert.equal(qaCallLog.some(call => call[0] === 'mark_all_read'), true);
          assert.equal(qaCallLog.some(call => call[0] === 'mark_unread' || call[0] === 'remove'), false, '新 UI 绝不发送标未读/单独移除 RPC');
          // choices 文档独立存在，原待处理卡与草稿未受影响。
          const storedChoices = await page.evaluate(() => window.fixture.cardDoc('a1'));
          assert.ok(storedChoices?.cards?.['c-1'], 'QA 操作后 choices 卡片仍在');
          assert.equal(storedChoices.cards['c-1'].submission, null, 'QA 操作未提交待处理卡');
        } finally { await closePanel(page); }
      });

      await check('R122-U27 标已读移除最后一条 AI 回答但仍有待处理：面板不关、分段标签消失、自动回到待我处理单区', async () => {
        await seed(page, {
          choices: [{ input: pendingInput('移除回答后仍有待处理') }],
          qa: [{ answerId: 'qa-1', question: '唯一的回答', answer: '唯一正文', read: false }],
        });
        await openPanelViaPill(page, '问答 · 1待答 · 1新答');
        try {
          await panel(page).locator('[data-testid="qa-tab-answers"]').click();
          await qa(page, 'qa-1').waitFor({ state: 'visible' });
          assert.equal(await panel(page).locator('[data-testid^="qa-answer-remove-"]').count(), 0, 'R127：没有单独移除按钮');
          assert.equal((await qa(page, 'qa-1').locator('[data-testid="qa-answer-mark-read-qa-1"]').innerText()).trim(), '标已读');
          await qa(page, 'qa-1').locator('[data-testid="qa-answer-mark-read-qa-1"]').click();
          await page.waitForFunction(() => !document.querySelector('[data-testid="qa-answer-card-qa-1"]'));
          await page.waitForFunction(() => !!document.querySelector('[data-testid="choice-pending-card-c-1"]'));
          const stored = await qaDoc(page);
          assert.deepEqual(stored.items, {});
          assert.deepEqual(stored.order, []);
          assert.equal(stored.seq, 1, '标已读移除最后一条后 seq 仍不回退');
          assert.ok(await panel(page).isVisible(), '仍有待处理卡时面板保持打开');
          assert.equal(await panel(page).locator('[data-testid="qa-tab-pending"], [data-testid="qa-tab-answers"]').count(), 0, '仅剩待处理时省掉分段标签');
          assert.equal((await panel(page).getByTestId('qa-panel-status').innerText()).trim(), '1待答');
          await waitPillLabel(page, '问答 · 1待答');
          assert.equal(await panel(page).locator('[data-testid="qa-mark-all-read"]').count(), 0);
        } finally { await closePanel(page); }
      });
    } finally { await context.close(); }
  }

  // =========================================================================
  // 3) 自动关闭/自动切换（提交最后一张待处理卡）
  // =========================================================================
  {
    const { context, page } = await openClient({ viewport: { width: 1280, height: 900 }, compact: false, mode: 'light' });
    try {
      await check('R122-U14 提交最后一张待确认卡且无任何 AI 回答：沿用原行为自动 close 并隐藏胶囊/面板', async () => {
        await page.evaluate(() => { window.fixture.sendCalls = []; });
        await seed(page, { choices: [{ input: pendingInput('只有待处理：提交后关闭') }] });
        await openPanelViaPill(page, '问答 · 1待答');
        const card = panel(page).locator('[data-testid="choice-pending-card-c-1"]');
        await card.waitFor({ state: 'visible' });
        await buttonIn(card, '确认继续').click();
        await panel(page).waitFor({ state: 'detached' });
        await waitNoPill(page);
        assert.equal(await panel(page).count(), 0);
        const sends = await page.evaluate(() => window.fixture.sendCalls);
        assert.equal(sends.length, 1);
        assert.equal(JSON.parse(sends[0].text.split('\n')[1]).action, 'confirm');
        const doc = await qaDoc(page);
        assert.equal(doc, null, '未发布任何 AI 回答时 QA metadata 保持不存在');
      });

      await check('R122-U14 提交最后一张待确认卡但存在未读 AI 回答：不关闭面板，自动切到「AI 回答」视图并实时显示 Markdown', async () => {
        await page.evaluate(() => { window.fixture.sendCalls = []; });
        await seed(page, {
          choices: [{ input: pendingInput('混合：最后一张待处理提交后切问答') }],
          qa: [{ answerId: 'qa-1', question: '用户插问的原理', summary: '核心结论预览', answer: '### 自动切到 AI 回答\n\n- **回答不会被进度顶走**', read: false }],
        });
        await openPanelViaPill(page, '问答 · 1待答 · 1新答');
        const card = panel(page).locator('[data-testid="choice-pending-card-c-1"]');
        await card.waitFor({ state: 'visible' });
        await buttonIn(card, '确认继续').click();
        await page.waitForFunction(() => {
          const choices = window.fixture.cardDoc('a1');
          return choices?.cards?.['c-1']?.submission?.sendFailed === false;
        });
        // 面板仍在，并已自动切到 AI 回答区。
        await panel(page).waitFor({ state: 'visible' });
        await qa(page, 'qa-1').locator('[data-testid="qa-answer-body-qa-1"] [data-markdown="true"]').waitFor({ state: 'visible' });
        await page.waitForFunction(() => !!document.querySelector('[data-testid="qa-answer-body-qa-1"]'));
        assert.equal(await panel(page).locator('[data-testid="qa-tab-pending"], [data-testid="qa-tab-answers"]').count(), 0, '待处理清零后仅剩 AI 回答区，标签隐藏');
        assert.equal(await panel(page).locator('[data-testid="choice-pending-card-c-1"]').count(), 0);
        assert.equal(await qa(page, 'qa-1').locator('[data-testid="qa-answer-body-qa-1"] [data-md-block="heading"]').first().innerText(), '自动切到 AI 回答');
        const strong = await qa(page, 'qa-1').locator('strong').first().innerText();
        assert.equal(strong, '回答不会被进度顶走');
        await waitPillLabel(page, '问答 · 1新答');
        assert.equal(await pillIconColor(page), rgb(lightTheme.colors.accent), '仅未读新答时图标转 accent');
        assert.equal((await panel(page).getByTestId('qa-panel-status').innerText()).trim(), '1新答');
        assert.ok(await panel(page).locator('[data-testid="qa-mark-all-read"]').isVisible());
        await page.screenshot({ path: join(evidenceDir, 'r122-auto-switch-to-answers-light.png'), fullPage: false });
        await closePanel(page);
      });

      await check('R122-U15 提交最后一张待确认卡但仅有旧版已读 AI 回答残留（totalAnswers>0）：不误关，自动切换到 AI 回答回看（R127 旧残留兼容，顶部仍可全部已读清空）', async () => {
        await seed(page, {
          choices: [{ input: pendingInput('混合：仅历史已读回答') }],
          qa: [{ answerId: 'qa-1', question: '历史已读问答', answer: '历史正文', read: true, readAt: Date.now() - 1000 }],
        });
        await openPanelViaPill(page, '问答 · 1待答');
        const card = panel(page).locator('[data-testid="choice-pending-card-c-1"]');
        await card.waitFor({ state: 'visible' });
        await buttonIn(card, '确认继续').click();
        await page.waitForFunction(() => window.fixture.cardDoc('a1')?.cards?.['c-1']?.submission?.sendFailed === false);
        await panel(page).waitFor({ state: 'visible' });
        await qa(page, 'qa-1').waitFor({ state: 'visible' });
        assert.equal((await panel(page).getByTestId('qa-panel-status').innerText()).trim(), '共 1 条');
        await waitPillLabel(page, '问答');
        // R127：旧版 read:true 残留仍计入 totalAnswers>0 → 顶部显示「全部已读」，可一键清空而不让旧残留卡死。
        const legacyAllRead = panel(page).locator('[data-testid="qa-mark-all-read"]');
        assert.ok(await legacyAllRead.isVisible(), '仅旧版已读残留时仍显示全部已读');
        assert.equal((await legacyAllRead.innerText()).trim(), '全部已读');
        assert.equal(await panel(page).locator('[data-testid^="qa-answer-remove-"]').count(), 0, 'R127：无单独移除按钮');
        assert.equal((await qa(page, 'qa-1').locator('[data-testid="qa-answer-mark-read-qa-1"]').innerText()).trim(), '标已读');
        await closePanel(page);
      });
    } finally { await context.close(); }
  }

  // =========================================================================
  // 4) 失败脱敏/不丢状态/可重试 + 移除最后一条自动收起
  // =========================================================================
  {
    const { context, page } = await openClient({ viewport: { width: 1280, height: 900 }, compact: false, mode: 'light' });
    try {
      await check('R122-U16/U24 标已读 RPC 失败：面板内脱敏提示、原回答与未读状态保留、按钮不锁死可重试成功并直接移除；旧残留标已读移除最后一条自动收起并隐藏胶囊', async () => {
        const now = Date.now();
        await seed(page, {
          qa: [
            { answerId: 'qa-1', question: '失败重试问题一', answer: '回答一正文', read: false, createdAt: now - 2000, updatedAt: now - 1000 },
            { answerId: 'qa-2', question: '失败重试问题二', answer: '回答二正文', read: true, readAt: now - 500, createdAt: now - 4000, updatedAt: now - 3000 },
          ],
        });
        await openPanelViaPill(page, '问答 · 1新答');
        await qa(page, 'qa-1').waitFor({ state: 'visible' });
        assert.equal(await panel(page).locator('[data-testid^="qa-answer-remove-"]').count(), 0, 'R127：无单独移除按钮');
        await page.evaluate(() => window.fixture.failNextQaRpc('保存失败 token=abcdefghijklmnop alice@example.com C:\\Users\\Alice\\Private\\secret.json'));
        await qa(page, 'qa-1').locator('[data-testid="qa-answer-mark-read-qa-1"]').click();
        await panel(page).locator('[data-testid="qa-panel-error"]').waitFor({ state: 'visible' });
        const errorText = await panel(page).locator('[data-testid="qa-panel-error"]').innerText();
        assert.ok(errorText.length > 0);
        for (const leaked of ['abcdefghijklmnop', 'alice@example.com', 'C:\\Users\\Alice', 'Private', 'secret.json']) {
          assert.ok(!errorText.includes(leaked), `错误提示不得泄露 ${leaked}: ${errorText}`);
        }
        assert.equal(Object.hasOwn((await qaDoc(page)).items, 'qa-1'), true, '失败不得乐观移除 qa-1');
        assert.equal((await qaDoc(page)).items['qa-1'].read, false, '失败不改写 read');
        assert.ok(await qa(page, 'qa-1').locator('[data-testid="qa-answer-unread-badge-qa-1"]').isVisible(), '失败保留未读状态');
        assert.equal((await qa(page, 'qa-1').locator('[data-testid="qa-answer-mark-read-qa-1"]').innerText()).trim(), '标已读', '失败后按钮保持可操作');
        assert.ok(await qa(page, 'qa-1').locator('[data-testid="qa-answer-body-qa-1"] [data-markdown="true"]').isVisible(), '失败不丢正文/折叠状态');
        assert.ok(await panel(page).isVisible(), '失败不关闭面板');

        // 重试成功：错误提示清除，qa-1 直接移除（不再变「标未读」留存）；旧版已读残留 qa-2 自动回退展开。
        await qa(page, 'qa-1').locator('[data-testid="qa-answer-mark-read-qa-1"]').click();
        await qa(page, 'qa-1').waitFor({ state: 'detached' });
        await page.waitForFunction(() => {
          const doc = window.fixture.qaDoc('a1');
          return !!doc && !Object.hasOwn(doc.items ?? {}, 'qa-1') && doc.items?.['qa-2']?.read === true;
        });
        await panel(page).locator('[data-testid="qa-panel-error"]').waitFor({ state: 'detached' });
        await waitPillLabel(page, '问答');
        const afterRetry = await qaDoc(page);
        assert.deepEqual(Object.keys(afterRetry.items), ['qa-2'], '重试成功直接移除 qa-1');
        assert.deepEqual(afterRetry.order, ['qa-2']);
        assert.equal(afterRetry.seq, 2, '移除 qa-1 后 seq 不回退');
        assert.equal((await panel(page).getByTestId('qa-panel-status').innerText()).trim(), '共 1 条');
        assert.ok(await qa(page, 'qa-2').isVisible(), '旧版已读残留 qa-2 仍可见且自动展开');
        const legacyBody = qa(page, 'qa-2').locator('[data-testid="qa-answer-body-qa-2"] [data-markdown="true"]');
        await legacyBody.waitFor({ state: 'visible' });
        assert.ok((await legacyBody.innerText()).includes('回答二正文'));
        assert.equal((await qa(page, 'qa-2').locator('[data-testid="qa-answer-mark-read-qa-2"]').innerText()).trim(), '标已读', '旧残留也固定显示标已读，不再出现标未读');
        assert.equal(await panel(page).locator('[data-testid^="qa-answer-remove-"]').count(), 0);
        assert.ok(await panel(page).locator('[data-testid="qa-mark-all-read"]').isVisible(), '仅剩旧版已读残留仍显示全部已读');
        // 对最后一条旧版已读残留点击「标已读」：同样直接移除；total=0 且无 pending → 自动收起、胶囊隐藏。
        await qa(page, 'qa-2').locator('[data-testid="qa-answer-mark-read-qa-2"]').click();
        await qa(page, 'qa-2').waitFor({ state: 'detached' });
        await panel(page).waitFor({ state: 'detached' });
        await waitNoPill(page);
        const doc = await qaDoc(page);
        assert.deepEqual(doc.items, {}, '旧版已读残留也被标已读直接移除');
        assert.deepEqual(doc.order, []);
        assert.equal(doc.seq, 2, '最后一条移除并自动关闭后 seq 仍不回退');
        const calls = await page.evaluate(() => window.fixture.qaCalls.map(call => [call.action, call.answerId ?? null]));
        assert.deepEqual(calls.filter(call => call[0] === 'mark_read'), [['mark_read', 'qa-1'], ['mark_read', 'qa-1'], ['mark_read', 'qa-2']]);
        assert.equal(calls.some(call => call[0] === 'mark_unread' || call[0] === 'remove' || call[0] === 'mark_all_read'), false, '新 UI 仅发送 mark_read');
      });
    } finally { await context.close(); }
  }

  // =========================================================================
  // 5) 跨页（桌面端 ↔ 手机视口）读态实时同步，metadata 持久化
  // =========================================================================
  {
    const { context, page } = await openClient({ viewport: { width: 1280, height: 900 }, compact: false, mode: 'light' });
    let second;
    try {
      await check('R122-U28 跨端同步（R127 已读即移除）：桌面页标已读 → 两端实时降为「问答」并持久化仅剩旧残留；手机页对旧残留标已读 → 两端胶囊隐藏、面板收起、seq 不回退', async () => {
        const now = Date.now();
        await seed(page, {
          qa: [
            { answerId: 'qa-1', question: '跨端未读问题', answer: '### 跨端同步\n\n- **两页共享 agent.metadata**', read: false, createdAt: now - 2000, updatedAt: now - 1000 },
            { answerId: 'qa-2', question: '跨端旧版已读残留', answer: '旧残留正文', read: true, readAt: now - 1500, createdAt: now - 4000, updatedAt: now - 3000 },
          ],
        });
        await waitPillLabel(page, '问答 · 1新答');
        // 同一 browser context 共享 localStorage（模拟 daemon metadata 权威存储）；第二页设为手机 compact 底抽屉。
        second = await context.newPage();
        second.on('pageerror', error => errors.push(error.stack ?? error.message));
        second.setDefaultTimeout(9000);
        await second.goto(url);
        await second.evaluate(() => {
          window.fixture.setLayout({ compact: true, platform: 'ios' });
          window.fixture.setTheme('dark');
        });
        await waitPillLabel(second, '问答 · 1新答');
        assert.equal(await pillIconColor(second), rgb(darkTheme.colors.accent), '手机深色同样按未读层取 accent');

        // 桌面页打开面板并标已读 → 服务端契约直接从 metadata 移除 qa-1 → 写 localStorage → 手机页 storage 事件实时更新胶囊。
        await openPanelViaPill(page, '问答 · 1新答');
        await qa(page, 'qa-1').waitFor({ state: 'visible' });
        assert.equal(await panel(page).locator('[data-testid^="qa-answer-remove-"]').count(), 0, 'R127：无单独移除按钮');
        await qa(page, 'qa-1').locator('[data-testid="qa-answer-mark-read-qa-1"]').click();
        await qa(page, 'qa-1').waitFor({ state: 'detached' });
        await page.waitForFunction(() => {
          const doc = window.fixture.qaDoc('a1');
          return !!doc && !Object.hasOwn(doc.items ?? {}, 'qa-1') && doc.items?.['qa-2']?.read === true;
        });
        await waitPillLabel(page, '问答');
        await waitPillLabel(second, '问答');
        assert.equal(await pillIconColor(second), rgb(darkTheme.colors.foregroundMuted), '手机页实时降为安静 muted（仅剩旧版只读残留，不再显示新答）');
        const persisted = await qaDoc(page);
        assert.equal(Object.hasOwn(persisted.items, 'qa-1'), false, '标已读后 qa-1 从共享 metadata 移除并持久化');
        assert.deepEqual(Object.keys(persisted.items), ['qa-2'], '仅旧版 read:true 残留 qa-2 留存待用户处理');
        assert.deepEqual(persisted.order, ['qa-2']);
        assert.equal(persisted.seq, 2, '移除后 seq 不回退');
        assert.equal(persisted.items['qa-2'].read, true);
        assert.equal(typeof persisted.items['qa-2'].readAt, 'number');
        assert.equal(persisted.agentId, 'a1');
        // 桌面页面板保持打开，剩余旧残留 qa-2 自动回退展开；仅有的读态按钮仍为标已读。
        const desktopLegacyBody = qa(page, 'qa-2').locator('[data-testid="qa-answer-body-qa-2"] [data-markdown="true"]');
        await desktopLegacyBody.waitFor({ state: 'visible' });
        assert.ok((await desktopLegacyBody.innerText()).includes('旧残留正文'), '移除 qa-1 后桌面页自动展开下一条 qa-2');
        assert.equal((await qa(page, 'qa-2').locator('[data-testid="qa-answer-mark-read-qa-2"]').innerText()).trim(), '标已读', '旧残留仍固定标已读');
        assert.ok(await panel(page).locator('[data-testid="qa-mark-all-read"]').isVisible(), '仅旧已读残留时仍显示全部已读');
        await page.screenshot({ path: join(evidenceDir, 'r122-cross-page-desktop-read-light.png'), fullPage: false });

        // 手机深色底抽屉：qa-1 已跨端实时消失，只剩旧残留 qa-2，且无单独移除按钮。
        await openPanelViaPill(second, '问答');
        const mobileQa = qa(second, 'qa-2');
        await mobileQa.waitFor({ state: 'visible' });
        assert.equal(await qa(second, 'qa-1').count(), 0, '标已读移除实时同步：手机页不再显示 qa-1');
        assert.equal(await qa(second, 'qa-2').locator('[data-testid="qa-answer-unread-badge-qa-2"]').count(), 0);
        assert.equal((await mobileQa.locator('[data-testid="qa-answer-mark-read-qa-2"]').innerText()).trim(), '标已读', '旧版残留也绝不显示标未读');
        assert.equal(await panel(second).locator('[data-testid^="qa-answer-remove-"]').count(), 0, '手机端也无单独移除按钮');
        await second.screenshot({ path: join(evidenceDir, 'r122-cross-page-mobile-legacy-dark.png'), fullPage: false });
        // 手机页对最后一条旧残留点击标已读 → 直接移除，两端实时隐藏胶囊并自动收起各自面板，seq 仍不回退。
        await mobileQa.locator('[data-testid="qa-answer-mark-read-qa-2"]').click();
        await panel(second).waitFor({ state: 'detached' });
        await waitNoPill(second);
        await waitNoPill(page);
        await panel(page).waitFor({ state: 'detached' });
        const emptied = await qaDoc(second);
        assert.deepEqual(emptied.items, {}, '旧残留 qa-2 标已读后直接移除');
        assert.deepEqual(emptied.order, []);
        assert.equal(emptied.seq, 2, '两端清空后 seq 仍不回退');
      });
    } finally {
      await second?.close().catch(() => {});
      await context.close();
    }
  }

  // =========================================================================
  // 6) 桌面 1280 / 手机 390 / 手机 320 × 浅/深色：真实 Markdown 渲染、点击流、纵向滚动、零横溢、可读性
  // =========================================================================
  const COMBOS = [
    { tag: 'desktop-1280-light', viewport: { width: 1280, height: 900 }, compact: false, mode: 'light' },
    { tag: 'desktop-1280-dark', viewport: { width: 1280, height: 900 }, compact: false, mode: 'dark' },
    { tag: 'mobile-390-light', viewport: { width: 390, height: 844 }, compact: true, mode: 'light', mobile: true },
    { tag: 'mobile-390-dark', viewport: { width: 390, height: 844 }, compact: true, mode: 'dark', mobile: true },
    { tag: 'mobile-320-light', viewport: { width: 320, height: 720 }, compact: true, mode: 'light', mobile: true },
    { tag: 'mobile-320-dark', viewport: { width: 320, height: 720 }, compact: true, mode: 'dark', mobile: true },
  ];
  for (const combo of COMBOS) {
    const { viewport, compact, mode, tag } = combo;
    const theme = mode === 'dark' ? darkTheme : lightTheme;
    const { context, page } = await openClient({ viewport, compact, mode, isMobile: Boolean(combo.mobile) });
    try {
      await seed(page, {
        choices: [{ input: pendingInput(`R122 ${tag}：待处理卡与 AI 回答同屏`) }],
        qa: qaDefsForRich(),
      });
      await check(`R122 ${tag}: 双分区默认待处理，切 AI 回答后官方 Markdown 真实渲染标题/加粗/列表/行内代码/代码块/链接，长文零横向溢出且可纵向滚动`, async () => {
        await openPanelViaPill(page, '问答 · 1待答 · 1新答');
        try {
          assert.equal((await panel(page).getByTestId('choices-pending-title').innerText()).trim(), '问答');
          assert.equal((await panel(page).getByTestId('qa-panel-status').innerText()).trim(), '1待答 · 1新答');
          assert.equal((await panel(page).locator('[data-testid="qa-tab-pending"]').innerText()).trim(), '待我处理 (1)');
          assert.equal((await panel(page).locator('[data-testid="qa-tab-answers"]').innerText()).trim(), 'AI 回答 (1)');
          const geometry = await page.evaluate(() => {
            const shell = document.querySelector('[data-testid="choices-popover-shell"]');
            const panelEl = document.querySelector('[data-testid="choices-pending-panel"]');
            const rect = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
            return { shell: rect(shell), placement: shell.getAttribute('data-placement'), panel: rect(panelEl), innerWidth, innerHeight };
          });
          assert.equal(geometry.innerWidth, viewport.width, `${tag}: 视口宽对齐`);
          assert.ok(geometry.panel.left >= -0.5 && geometry.panel.right <= viewport.width + 0.5, `${tag}: 面板不得超出视口: ${JSON.stringify(geometry.panel)}`);
          if (compact) {
            assert.equal(geometry.placement, 'bottom-sheet');
            assert.ok(Math.abs(geometry.shell.bottom - viewport.height) <= 1, `${tag}: 底抽屉贴底: ${JSON.stringify(geometry.shell)}`);
            assert.ok(geometry.shell.left >= -0.5 && geometry.shell.right <= viewport.width + 0.5, `${tag}: 底抽屉全宽不溢出`);
          } else {
            assert.equal(geometry.placement, 'popover');
            assert.ok(Math.abs(geometry.panel.width - 440) <= 1, `${tag}: 桌面弹层宽 440，实际 ${geometry.panel.width}`);
            assert.ok(geometry.panel.left >= geometry.shell.left - 1 && geometry.panel.right <= geometry.shell.right + 1, `${tag}: 面板在宿主壳体内`);
          }
          // 默认待处理：真实 ChoiceCardSurface 可见，不渲染回答长文。
          assert.ok(await panel(page).locator('[data-testid="choice-pending-card-c-1"]').isVisible());
          assert.equal(await qa(page, 'qa-1').count(), 0);
          // 切到 AI 回答。
          await panel(page).locator('[data-testid="qa-tab-answers"]').click();
          await qa(page, 'qa-1').waitFor({ state: 'visible' });
          assert.equal(await panel(page).locator('[data-testid="choice-pending-card-c-1"]').count(), 0);
          const md = qa(page, 'qa-1').locator('[data-testid="qa-answer-body-qa-1"] [data-markdown="true"]');
          await md.waitFor({ state: 'visible' });
          assert.equal(await md.locator('[data-md-block="heading"]').first().innerText(), '发布策略结论');
          assert.equal(await md.locator('strong').first().innerText(), '先灰度再全量');
          assert.ok(await md.locator('[data-md-block="list-item"]').count() >= 3, 'Markdown 列表项真实块级渲染');
          assert.equal(await md.locator('code[data-md-inline="code"]').first().innerText(), 'session-workbench-qa-answers');
          assert.ok((await md.locator('code[data-md-inline="code"]').nth(1).innerText()).startsWith('veryLongInlineIdentifier'), '长行内代码保留并断行');
          const preCode = md.locator('pre[data-md-block="code"] code');
          assert.equal(await preCode.count(), 1, '围栏代码块真实 pre>code 渲染');
          const codeText = await preCode.innerText();
          assert.ok(codeText.includes(BARE_URL) && codeText.includes('metadataKey'), '代码块保留长 URL 与代码内容');
          const links = md.locator('a[data-md-inline="link"]');
          assert.ok(await links.count() >= 2, 'Markdown 链接与裸 URL 真实 a 渲染');
          assert.ok((await links.first().innerText()).includes('发布设计文档'));
          const plainText = await md.innerText();
          for (const literal of ['### 发布策略结论', '**先灰度再全量**', '```ts', '`session-workbench-qa-answers`', `](${LONG_URL})`]) {
            assert.ok(!plainText.includes(literal), `${tag}: Markdown 标记不得字面输出「${literal.slice(0, 30)}」`);
          }
          assert.equal(await md.locator('a').first().getAttribute('href'), LONG_URL, '长链接 href 完整保留');
          assert.equal(await md.locator('[data-markdown="true"]').count(), 0);

          // 检查正文容器 minWidth:0 与全链零横向溢出。
          const measureOverflow = async () => page.evaluate(() => {
            const panelEl = document.querySelector('[data-testid="choices-pending-panel"]');
            const shell = document.querySelector('[data-testid="choices-popover-shell"]');
            const card = document.querySelector('[data-testid="qa-answer-card-qa-1"]');
            const body = document.querySelector('[data-testid="qa-answer-body-qa-1"]');
            const md = body.querySelector('[data-markdown="true"]');
            const panelRect = panelEl.getBoundingClientRect();
            const info = el => ({ tag: el.tagName, testid: el.getAttribute('data-testid'), cls: el.getAttribute('data-md-block'), sw: el.scrollWidth, cw: el.clientWidth, right: el.getBoundingClientRect().right, left: el.getBoundingClientRect().left });
            const blockEls = [panelEl, shell, card, body, md, ...body.querySelectorAll('[data-md-block], pre, pre code')];
            const blockOverflow = blockEls.filter(el => el.scrollWidth > el.clientWidth + 1).map(info);
            const outside = [...body.querySelectorAll('[data-md-block], pre, code, a, strong')].filter(el => {
              if (!(el.textContent ?? '').length && el.tagName !== 'PRE') return false;
              const r = el.getBoundingClientRect();
              return r.width > 0 && (r.right > panelRect.right + 1 || r.left < panelRect.left - 1);
            }).map(info);
            return {
              blockOverflow, outside,
              bodyMinWidth: getComputedStyle(body).minWidth,
              mdMinWidth: getComputedStyle(md).minWidth,
              docScrollWidth: document.documentElement.scrollWidth,
              innerWidth,
              panel: { sw: panelEl.scrollWidth, cw: panelEl.clientWidth },
              md: { sw: md.scrollWidth, cw: md.clientWidth },
            };
          });
          let overflow = await measureOverflow();
          assert.equal(overflow.bodyMinWidth, '0px', `${tag}: Markdown 外层容器 minWidth:0`);
          assert.equal(overflow.mdMinWidth, '0px', `${tag}: 官方 Markdown 替身根同样 minWidth:0`);
          assert.deepEqual(overflow.blockOverflow, [], `${tag}: 长代码/长 URL/正文不得横向溢出: ${JSON.stringify(overflow.blockOverflow)}`);
          assert.deepEqual(overflow.outside, [], `${tag}: Markdown 内块元素不得超出面板边界: ${JSON.stringify(overflow.outside)}`);
          assert.ok(overflow.docScrollWidth <= overflow.innerWidth + 1, `${tag}: 页面不得横向溢出: ${JSON.stringify(overflow)}`);

          // 展开默认折叠的 detail，同样经官方 Markdown 渲染。
          const detailToggle = qa(page, 'qa-1').locator('[data-testid="qa-answer-detail-toggle-qa-1"]');
          assert.equal(await qa(page, 'qa-1').locator('[data-testid="qa-answer-detail-qa-1"]').count(), 0);
          await detailToggle.click();
          const detailMd = qa(page, 'qa-1').locator('[data-testid="qa-answer-detail-qa-1"] [data-markdown="true"]');
          await detailMd.waitFor({ state: 'visible' });
          assert.equal(await detailMd.locator('[data-md-block="heading"]').first().innerText(), '依据与补充');
          assert.equal(await detailMd.locator('[data-md-block="list-item"]').count(), 3);
          assert.equal(await detailMd.locator('pre[data-md-block="code"] code').count(), 1);
          overflow = await measureOverflow();
          assert.deepEqual(overflow.blockOverflow, [], `${tag}: 展开 detail 后仍零横向溢出: ${JSON.stringify(overflow.blockOverflow)}`);
          assert.deepEqual(overflow.outside, [], `${tag}: 展开 detail 后内容不出面板: ${JSON.stringify(overflow.outside)}`);
          await page.screenshot({ path: join(evidenceDir, `r122-${tag}-markdown-open.png`), fullPage: false });

          // 长内容纵向滚动到底，操作区仍位于面板/视口内可见。
          const scroll = panel(page).locator('[data-testid="qa-answers-scroll"]');
          const metricsBefore = await scroll.evaluate(el => ({ sh: el.scrollHeight, ch: el.clientHeight, top: el.scrollTop }));
          assert.ok(metricsBefore.sh > metricsBefore.ch + 20, `${tag}: 长 Markdown 应在面板内部纵向滚动: ${JSON.stringify(metricsBefore)}`);
          await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); });
          await page.waitForTimeout(100);
          const metricsAfter = await scroll.evaluate(el => ({ sh: el.scrollHeight, ch: el.clientHeight, top: el.scrollTop }));
          assert.ok(metricsAfter.top > 0, `${tag}: 滚到底后 scrollTop 应 > 0: ${JSON.stringify(metricsAfter)}`);
          const markBtn = qa(page, 'qa-1').locator('[data-testid="qa-answer-mark-read-qa-1"]');
          assert.ok(await markBtn.isVisible(), `${tag}: 滚动到底后标已读按钮可见`);
          // R127：取消单独移除按钮，只有唯一「标已读」。
          assert.equal(await panel(page).locator('[data-testid^="qa-answer-remove-"]').count(), 0, `${tag}: 不存在任何单独移除按钮`);
          assert.equal((await markBtn.innerText()).trim(), '标已读', `${tag}: 唯一读态按钮文案为标已读`);
          const footerBox = await markBtn.boundingBox();
          const panelBox = await panel(page).boundingBox();
          const shellBox = await page.locator('[data-testid="choices-popover-shell"]').boundingBox();
          assert.ok(footerBox && footerBox.y >= panelBox.y - 0.5 && footerBox.y + footerBox.height <= panelBox.y + panelBox.height + 0.5, `${tag}: 底部按钮不得被挤出面板: ${JSON.stringify({ footerBox, panelBox })}`);
          assert.ok(footerBox.y >= -0.5 && footerBox.y + footerBox.height <= viewport.height + 0.5, `${tag}: 底部按钮保持在视口内`);
          assert.ok(shellBox.y >= -0.5 && shellBox.y + shellBox.height <= viewport.height + 0.5, `${tag}: 宿主弹层/底抽屉在视口内`);
          // 顶栏固定可见（关闭/全部已读不被正文顶出面板）。
          assert.ok(await panel(page).locator('[data-testid="choices-pending-title"]').isVisible(), `${tag}: 顶栏标题仍可见`);
          assert.ok(await panel(page).locator('[data-testid="qa-panel-close"]').isVisible(), `${tag}: 关闭按钮仍可见`);

          if (compact) {
            const short = await panel(page).locator('[role="button"]').evaluateAll(els => els.map(el => {
              const r = el.getBoundingClientRect();
              return { label: el.getAttribute('aria-label') || el.textContent?.trim().slice(0, 24), w: r.width, h: r.height };
            }).filter(x => x.w > 0 && x.h > 0 && x.h < 39.5));
            assert.deepEqual(short, [], `${tag}: 移动端所有问答面板按钮热区高度应 ≥40px: ${JSON.stringify(short)}`);
          }

          // 浅/深色真实主题可读性自动扫描（不调低阈值），扫描范围：胶囊 + 正在显示的真实 Markdown 问答面板。
          const result = await page.evaluate(scanReadability, {
            mutedRgb: hexToRgb(theme.colors.foregroundMuted),
            roots: ['[data-testid="composer-bar"]', '[data-testid="choices-popover-shell"]'],
          });
          assert.ok(result.scanned > 0, `${tag}: 应扫描到可见文字`);
          assert.deepEqual(result.violations, [], `${tag} 可读性违规: ${JSON.stringify(result.violations)}`);
          await page.screenshot({ path: join(evidenceDir, `r122-${tag}-markdown-detail-scrolled.png`), fullPage: false });

          // R127 真实点击流：标已读 → 该回答直接从 metadata 移除、卡片立即消失；仍有待处理卡 → 面板不关并自动切回待我处理。
          const clickedAt = Date.now();
          await markBtn.click();
          await qa(page, 'qa-1').waitFor({ state: 'detached' });
          assert.ok(Date.now() - clickedAt < 2000, `${tag}: 点击标已读后卡片应立即消失`);
          await page.waitForFunction(() => document.querySelectorAll('[data-testid^="qa-answer-card-"]').length === 0);
          const afterRead = await qaDoc(page);
          assert.deepEqual(afterRead.items, {}, `${tag}: 标已读后 items 不再保留 qa-1`);
          assert.deepEqual(afterRead.order, [], `${tag}: order 同步移除`);
          assert.equal(afterRead.seq, 1, `${tag}: 移除后 seq 不回退`);
          assert.ok(await panel(page).isVisible(), `${tag}: 仍有待处理卡，面板不得关闭`);
          await panel(page).locator('[data-testid="choice-pending-card-c-1"]').waitFor({ state: 'visible' });
          assert.equal(await panel(page).locator('[data-testid="qa-tab-pending"], [data-testid="qa-tab-answers"]').count(), 0, `${tag}: 回答清空后仅剩待我处理单区，标签隐藏`);
          assert.equal((await panel(page).getByTestId('qa-panel-status').innerText()).trim(), '1待答');
          assert.equal(await panel(page).locator('[data-testid="qa-mark-all-read"]').count(), 0, `${tag}: 回答清空后全部已读按钮消失`);
          await waitPillLabel(page, '问答 · 1待答');
          assert.equal(await pillIconColor(page), rgb(theme.colors.statusWarning), `${tag}: 仍有待处理保持橙色层级`);
          const comboQaCalls = await page.evaluate(() => window.fixture.qaCalls.map(call => call.action));
          assert.deepEqual(comboQaCalls.filter(action => action === 'mark_read'), ['mark_read']);
          assert.equal(comboQaCalls.some(action => action === 'mark_unread' || action === 'remove' || action === 'mark_all_read'), false, `${tag}: 仅发送 mark_read`);
          await closePanel(page);
        } finally {
          if (await panel(page).count()) await closePanel(page).catch(() => {});
        }
      });
    } finally { await context.close(); }
  }

  // =========================================================================
  // 7) R122-O-01 原位更新重标未读自动展开
  // =========================================================================
  {
    const { context, page } = await openClient({ viewport: { width: 1280, height: 900 }, compact: false, mode: 'light' });
    try {
      await check('R122-O-01 已有回答原位更新并重标未读：先折叠旧版 → metadata 原位更新 → 自动展开新版；折叠新版后同版重渲染保持折叠（R127 起标已读直接移除，不再断言已读留存）', async () => {
        const base = Date.now() - 5000;
        await seed(page, {
          qa: [{ answerId: 'qa-1', question: '原位更新问题', summary: '旧版摘要', answer: '### 旧版回答\n\n- 旧版内容', read: false, createdAt: base, updatedAt: base + 1000 }],
        });
        await openPanelViaPill(page, '问答 · 1新答');
        try {
          const card = qa(page, 'qa-1');
          const toggle = card.locator('[data-testid="qa-answer-toggle-qa-1"]');
          const body = card.locator('[data-testid="qa-answer-body-qa-1"]');
          await body.waitFor({ state: 'visible' });
          assert.equal(await body.locator('[data-md-block="heading"]').first().innerText(), '旧版回答');
          assert.equal(await toggle.getAttribute('aria-expanded'), 'true');

          // 用户折叠旧版。
          await toggle.click();
          await body.waitFor({ state: 'detached' });
          assert.equal(await toggle.getAttribute('aria-expanded'), 'false');

          // AI 通过 publish_qa_answer 原位补充完善同一 answerId：updatedAt 变更 + 重标未读，宿主广播 metadata。
          const updatedAt = await page.evaluate(() => {
            const fixture = window.fixture;
            const doc = fixture.qaDoc('a1');
            const old = doc.items['qa-1'];
            const nextUpdatedAt = Math.max(old.updatedAt + 1, Date.now() + 10_000);
            fixture.setAgentMetadata('a1', {
              'session-workbench-qa-answers': {
                ...doc,
                order: ['qa-1'],
                items: {
                  ...doc.items,
                  'qa-1': {
                    ...old,
                    summary: '新版摘要',
                    answer: '### 新版回答\n\n- **新版内容**与新的依据',
                    read: false,
                    readAt: null,
                    updatedAt: nextUpdatedAt,
                  },
                },
              },
            });
            return nextUpdatedAt;
          });
          await body.waitFor({ state: 'visible' });
          assert.equal(await toggle.getAttribute('aria-expanded'), 'true', '原位更新后应自动展开展示新版');
          const newMd = body.locator('[data-markdown="true"]');
          await newMd.waitFor({ state: 'visible' });
          assert.equal(await newMd.locator('[data-md-block="heading"]').first().innerText(), '新版回答');
          assert.equal(await newMd.locator('strong').first().innerText(), '新版内容');
          assert.equal((await card.locator('[data-testid="qa-answer-summary-qa-1"]').innerText()).trim(), '新版摘要');
          assert.ok(await card.locator('[data-testid="qa-answer-unread-badge-qa-1"]').isVisible(), '更新重标未读徽标可见');
          assert.equal((await qaDoc(page)).items['qa-1'].updatedAt, updatedAt);
          await page.screenshot({ path: join(evidenceDir, 'r122-o01-updated-answer-auto-expanded.png'), fullPage: false });

          // 用户对本次新修订主动折叠：同版重渲染不得强行展开。
          await toggle.click();
          await body.waitFor({ state: 'detached' });
          assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
          await page.evaluate((nextUpdatedAt) => {
            const fixture = window.fixture;
            const doc = fixture.qaDoc('a1');
            fixture.setAgentMetadata('a1', {
              'session-workbench-qa-answers': {
                ...doc,
                items: { ...doc.items, 'qa-1': { ...doc.items['qa-1'], updatedAt: nextUpdatedAt, read: false, readAt: null } },
              },
            });
          }, updatedAt);
          await page.waitForTimeout(120);
          assert.equal(await body.count(), 0, '同版重渲染不得把用户主动折叠的新版强行展开');
          assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
          // R127：标已读即直接移除，旧断言“标已读后仍留存变标未读、再标未读自动展开”不再属于用户可见路径；
          // 旧端 mark_unread 兼容与旧版 read:true 残留的已读→未读自动展开由下方 R127 旧残留检查与 Node 单测覆盖。
          assert.equal(await card.locator('[data-testid="qa-answer-unread-badge-qa-1"]').isVisible(), true);
          assert.equal((await qaDoc(page)).items['qa-1'].read, false, '原位更新后的未读状态保持，直到用户标已读直接移除');
        } finally {
          if (await panel(page).count()) await closePanel(page).catch(() => {});
        }
      });
    } finally { await context.close(); }
  }

  // =========================================================================
  // 8) R127 标已读即直接移除（无单独移除按钮）：桌面 1280 / 移动 390 × 浅/深色真实点击
  // =========================================================================
  const R127_COMBOS = [
    { tag: 'desktop-1280-light', viewport: { width: 1280, height: 900 }, compact: false, mode: 'light' },
    { tag: 'desktop-1280-dark', viewport: { width: 1280, height: 900 }, compact: false, mode: 'dark' },
    { tag: 'mobile-390-light', viewport: { width: 390, height: 844 }, compact: true, mode: 'light', mobile: true },
    { tag: 'mobile-390-dark', viewport: { width: 390, height: 844 }, compact: true, mode: 'dark', mobile: true },
  ];
  for (const combo of R127_COMBOS) {
    const { viewport, compact, mode, tag } = combo;
    const theme = mode === 'dark' ? darkTheme : lightTheme;
    const { context, page } = await openClient({ viewport, compact, mode, isMobile: Boolean(combo.mobile) });
    try {
      const base = Date.now() - 5000;
      await seed(page, {
        qa: [
          { answerId: 'qa-1', question: 'R127 最新待答问题', summary: '最新一条摘要', answer: '### 最新回答\n\n- **第一条**将被标已读移除', read: false, createdAt: base, updatedAt: base + 2000 },
          { answerId: 'qa-2', question: 'R127 较早待答问题', summary: '较早一条摘要', answer: '### 较早回答\n\n- 第二条应自动展开', read: false, createdAt: base + 500, updatedAt: base + 1000 },
        ],
      });
      await check(`R127 ${tag}: 点击标已读卡片立即消失且无单独移除按钮；最后一条标已读后自动关闭面板并隐藏胶囊，seq 不回退`, async () => {
        await openPanelViaPill(page, '问答 · 2新答');
        try {
          assert.equal(await panel(page).locator('[data-testid^="qa-answer-remove-"]').count(), 0, `${tag}: 取消单独移除按钮`);
          assert.equal(await qa(page, 'qa-1').getByRole('button', { name: '移除', exact: true }).count(), 0);
          assert.equal(await qa(page, 'qa-2').getByRole('button', { name: '移除', exact: true }).count(), 0);
          assert.equal((await qa(page, 'qa-1').locator('[data-testid="qa-answer-mark-read-qa-1"]').innerText()).trim(), '标已读');
          await qa(page, 'qa-1').locator('[data-testid="qa-answer-body-qa-1"] [data-markdown="true"]').waitFor({ state: 'visible' });
          assert.equal(await qa(page, 'qa-2').locator('[data-markdown="true"]').count(), 0, `${tag}: 初始仅最新一条展开`);
          const geometry = await page.evaluate(() => {
            const panelEl = document.querySelector('[data-testid="choices-pending-panel"]');
            const r = panelEl.getBoundingClientRect();
            return { left: r.left, right: r.right, width: r.width, innerWidth, docSw: document.documentElement.scrollWidth };
          });
          assert.ok(geometry.docSw <= geometry.innerWidth + 1, `${tag}: 真实视口零横向溢出: ${JSON.stringify(geometry)}`);
          assert.ok(geometry.left >= -0.5 && geometry.right <= viewport.width + 0.5, `${tag}: 面板在视口内: ${JSON.stringify(geometry)}`);
          if (compact) assert.ok(geometry.width <= viewport.width + 0.5, `${tag}: 移动底抽屉不超出视口宽度: ${JSON.stringify(geometry)}`);
          else assert.ok(Math.abs(geometry.width - 440) <= 1, `${tag}: 桌面弹层宽 440，实际 ${geometry.width}`);

          // 第一条标已读：真实点击 → metadata 直接移除 → 卡片立即消失；面板保持打开并回退展开下一条最新回答。
          const clickedAt = Date.now();
          await qa(page, 'qa-1').locator('[data-testid="qa-answer-mark-read-qa-1"]').click();
          await qa(page, 'qa-1').waitFor({ state: 'detached' });
          assert.ok(Date.now() - clickedAt < 2000, `${tag}: 点击标已读后卡片立即消失（无需确认/二次操作）`);
          let doc = await qaDoc(page);
          assert.equal(Object.hasOwn(doc.items, 'qa-1'), false, `${tag}: 真实写盘直接移除 items 条目`);
          assert.deepEqual(Object.keys(doc.items), ['qa-2']);
          assert.deepEqual(doc.order, ['qa-2']);
          assert.equal(doc.seq, 2, `${tag}: 移除第一条后 seq 不回退`);
          assert.ok(await panel(page).isVisible(), `${tag}: 还有一条回答时面板保持打开`);
          const nextBody = qa(page, 'qa-2').locator('[data-testid="qa-answer-body-qa-2"] [data-markdown="true"]');
          await nextBody.waitFor({ state: 'visible' });
          assert.equal(await nextBody.locator('[data-md-block="heading"]').first().innerText(), '较早回答', `${tag}: 自动回退展开下一条最新回答`);
          assert.equal(await qa(page, 'qa-2').locator('[data-testid="qa-answer-toggle-qa-2"]').getAttribute('aria-expanded'), 'true');
          assert.equal((await qa(page, 'qa-2').locator('[data-testid="qa-answer-mark-read-qa-2"]').innerText()).trim(), '标已读');
          await waitPillLabel(page, '问答 · 1新答');
          assert.equal(await pillIconColor(page), rgb(theme.colors.accent), `${tag}: 移除一条后仅剩未读新答保持 accent`);
          assert.equal(await panel(page).locator('[data-testid^="qa-answer-remove-"]').count(), 0, `${tag}: 移除后仍无单独移除按钮`);
          await page.screenshot({ path: join(evidenceDir, `r127-${tag}-after-first-read.png`), fullPage: false });

          // 最后一条标已读：直接移除 → 无待处理卡 → 自动关闭面板并隐藏胶囊；seq 仍不回退。
          const lastClickedAt = Date.now();
          await qa(page, 'qa-2').locator('[data-testid="qa-answer-mark-read-qa-2"]').click();
          await qa(page, 'qa-2').waitFor({ state: 'detached' });
          assert.ok(Date.now() - lastClickedAt < 2000, `${tag}: 最后一条标已读后卡片立即消失`);
          await panel(page).waitFor({ state: 'detached' });
          await waitNoPill(page);
          assert.equal(await panel(page).count(), 0, `${tag}: 最后一条移除且无待处理卡后面板自动关闭`);
          assert.equal(await page.locator('[data-host-composer-pill="true"]').count(), 0, `${tag}: 问答胶囊隐藏`);
          doc = await qaDoc(page);
          assert.deepEqual(doc.items, {}, `${tag}: 最后一条也被直接移除`);
          assert.deepEqual(doc.order, []);
          assert.equal(doc.seq, 2, `${tag}: 全部移除并关闭后 seq 仍不回退`);
          const calls = await page.evaluate(() => window.fixture.qaCalls.map(call => [call.action, call.answerId ?? null]));
          assert.deepEqual(calls, [['mark_read', 'qa-1'], ['mark_read', 'qa-2']], `${tag}: 只发送两次 mark_read，绝不发送 remove/mark_unread/mark_all_read`);
        } finally {
          if (await panel(page).count()) await closePanel(page).catch(() => {});
        }
      });
    } finally { await context.close(); }
  }

  // =========================================================================
  // 9) R127 待处理联动 + 全部已读清空；旧版 read:true 残留与 mark_unread 兼容
  // =========================================================================
  {
    const { context, page } = await openClient({ viewport: { width: 1280, height: 900 }, compact: false, mode: 'light' });
    try {
      await check('R127 标已读/全部已读联动：有待处理卡时移除最后回答或全部已读均保持面板打开并自动切回待我处理；无待处理卡时全部已读清空自动关闭并隐藏胶囊', async () => {
        const now = Date.now();
        // A) 有待处理卡 + 唯一未读回答：标已读移除最后一条 → 面板不关、自动回待我处理。
        await seed(page, {
          choices: [{ input: pendingInput('R127 联动A：最后一条标已读后回待办') }],
          qa: [{ answerId: 'qa-1', question: '唯一未读回答', answer: '唯一未读正文', read: false, createdAt: now - 2000, updatedAt: now - 1000 }],
        });
        await openPanelViaPill(page, '问答 · 1待答 · 1新答');
        assert.equal(await panel(page).locator('[data-testid^="qa-answer-remove-"]').count(), 0);
        assert.ok(await panel(page).locator('[data-testid="qa-mark-all-read"]').isVisible());
        assert.ok(await panel(page).locator('[data-testid="choice-pending-card-c-1"]').isVisible(), '默认先展待我处理');
        await panel(page).locator('[data-testid="qa-tab-answers"]').click();
        await qa(page, 'qa-1').waitFor({ state: 'visible' });
        await qa(page, 'qa-1').locator('[data-testid="qa-answer-mark-read-qa-1"]').click();
        await qa(page, 'qa-1').waitFor({ state: 'detached' });
        await panel(page).locator('[data-testid="choice-pending-card-c-1"]').waitFor({ state: 'visible' });
        assert.ok(await panel(page).isVisible(), 'A: 仍有待处理卡，移除最后一条回答后绝不误关面板');
        assert.equal(await panel(page).locator('[data-testid="qa-tab-pending"], [data-testid="qa-tab-answers"]').count(), 0, 'A: 自动切回待我处理单区并省掉标签');
        assert.equal((await panel(page).getByTestId('qa-panel-status').innerText()).trim(), '1待答');
        assert.equal(await panel(page).locator('[data-testid="qa-mark-all-read"]').count(), 0);
        await waitPillLabel(page, '问答 · 1待答');
        const qaA = await qaDoc(page);
        assert.deepEqual(qaA.items, {});
        assert.deepEqual(qaA.order, []);
        assert.equal(qaA.seq, 1, 'A: 最后一条移除后 seq 不回退');
        const choicesA = await page.evaluate(() => window.fixture.cardDoc('a1'));
        assert.ok(choicesA?.cards?.['c-1'], 'A: choices 卡片仍在');
        assert.equal(choicesA.cards['c-1'].submission, null, 'A: 待处理卡未被误提交');
        await closePanel(page);

        // B) 有待处理卡 + 未读与旧版已读残留混合：全部已读清空全部 → 面板不关、自动从 AI 回答切回待我处理。
        await page.evaluate(() => { window.fixture.qaCalls = []; });
        await seed(page, {
          choices: [{ input: pendingInput('R127 联动B：全部已读后回待办') }],
          qa: [
            { answerId: 'qa-1', question: '未读新答', answer: '未读正文', read: false, createdAt: now - 2000, updatedAt: now - 1000 },
            { answerId: 'qa-2', question: '旧版已读残留', answer: '旧残留正文', read: true, readAt: now - 1500, createdAt: now - 4000, updatedAt: now - 3000 },
          ],
        });
        await openPanelViaPill(page, '问答 · 1待答 · 1新答');
        assert.ok(await panel(page).locator('[data-testid="qa-mark-all-read"]').isVisible());
        await panel(page).locator('[data-testid="qa-tab-answers"]').click();
        await qa(page, 'qa-1').waitFor({ state: 'visible' });
        await panel(page).locator('[data-testid="qa-mark-all-read"]').click();
        await page.waitForFunction(() => {
          const doc = window.fixture.qaDoc('a1');
          return !!doc && Object.keys(doc.items ?? {}).length === 0 && Array.isArray(doc.order) && doc.order.length === 0;
        });
        await page.waitForFunction(() => document.querySelectorAll('[data-testid^="qa-answer-card-"]').length === 0);
        await panel(page).locator('[data-testid="choice-pending-card-c-1"]').waitFor({ state: 'visible' });
        assert.ok(await panel(page).isVisible(), 'B: 全部已读清空后仍有待处理卡，面板保持打开');
        assert.equal(await panel(page).locator('[data-testid="qa-tab-pending"], [data-testid="qa-tab-answers"]').count(), 0, 'B: 自动切回待我处理单区');
        assert.equal((await panel(page).getByTestId('qa-panel-status').innerText()).trim(), '1待答');
        assert.equal(await panel(page).locator('[data-testid="qa-mark-all-read"]').count(), 0);
        await waitPillLabel(page, '问答 · 1待答');
        const qaB = await qaDoc(page);
        assert.deepEqual(qaB.items, {}, 'B: 未读与旧版 read:true 残留一并清空');
        assert.deepEqual(qaB.order, []);
        assert.equal(qaB.seq, 2, 'B: 清空后 seq 不回退');
        const callsB = await page.evaluate(() => window.fixture.qaCalls.map(call => [call.action, call.answerId ?? null]));
        assert.deepEqual(callsB, [['mark_all_read', null]], 'B: 只发送 mark_all_read');
        await closePanel(page);

        // C) 无待处理卡 + 未读与旧版已读残留混合：全部已读清空 → 自动关闭面板并隐藏胶囊。
        await page.evaluate(() => { window.fixture.qaCalls = []; });
        await seed(page, {
          qa: [
            { answerId: 'qa-1', question: '未读新答', answer: '未读正文', read: false, createdAt: now - 2000, updatedAt: now - 1000 },
            { answerId: 'qa-2', question: '旧版已读残留', answer: '旧残留正文', read: true, readAt: now - 1500, createdAt: now - 4000, updatedAt: now - 3000 },
          ],
        });
        await openPanelViaPill(page, '问答 · 1新答');
        assert.equal(await panel(page).locator('[data-testid^="qa-answer-remove-"]').count(), 0);
        assert.ok(await panel(page).locator('[data-testid="qa-mark-all-read"]').isVisible(), 'C: totalAnswers>0 即显示全部已读');
        await panel(page).locator('[data-testid="qa-mark-all-read"]').click();
        await panel(page).waitFor({ state: 'detached' });
        await waitNoPill(page);
        const qaC = await qaDoc(page);
        assert.deepEqual(qaC.items, {}, 'C: 全部已读清空全部回答含旧残留');
        assert.deepEqual(qaC.order, []);
        assert.equal(qaC.seq, 2, 'C: 清空并自动关闭后 seq 仍不回退');
        const callsC = await page.evaluate(() => window.fixture.qaCalls.map(call => [call.action, call.answerId ?? null]));
        assert.deepEqual(callsC, [['mark_all_read', null]], 'C: 只发送 mark_all_read');
      });
    } finally { await context.close(); }
  }

  {
    const { context, page } = await openClient({ viewport: { width: 1280, height: 900 }, compact: false, mode: 'light' });
    try {
      await check('R127 旧版已读残留与兼容 mark_unread：全部旧已读仍显示全部已读、唯一条目按钮为标已读并可直接移除；旧端标未读恢复未读自动展开，全部已读失败脱敏可重试并清空旧残留', async () => {
        const now = Date.now();
        await seed(page, {
          qa: [
            { answerId: 'qa-1', question: '旧版已读一', answer: '### 旧版已读回答一\n\n- 旧残留一', read: true, readAt: now - 1000, createdAt: now - 5000, updatedAt: now - 2000 },
            { answerId: 'qa-2', question: '旧版已读二', answer: '### 旧版已读回答二\n\n- 旧残留二', read: true, readAt: now - 2000, createdAt: now - 6000, updatedAt: now - 3000 },
          ],
        });
        // 仅旧版 read:true 残留：胶囊安静常驻「问答」muted，面板显示共 2 条 + 全部已读（绝不让旧残留卡死）。
        await openPanelViaPill(page, '问答');
        try {
          assert.equal(await pillIconColor(page), rgb(lightTheme.colors.foregroundMuted));
          assert.equal((await panel(page).getByTestId('qa-panel-status').innerText()).trim(), '共 2 条');
          assert.equal(await panel(page).locator('[data-testid="qa-tab-pending"], [data-testid="qa-tab-answers"]').count(), 0);
          assert.equal(await panel(page).locator('[data-testid^="qa-answer-remove-"]').count(), 0, '旧残留同样无单独移除按钮');
          assert.ok(await panel(page).locator('[data-testid="qa-mark-all-read"]').isVisible(), '仅旧版已读残留（unread=0,total>0）仍显示全部已读');
          const card1 = qa(page, 'qa-1');
          const toggle1 = card1.locator('[data-testid="qa-answer-toggle-qa-1"]');
          const body1 = card1.locator('[data-testid="qa-answer-body-qa-1"]');
          await body1.waitFor({ state: 'visible' });
          assert.equal(await body1.locator('[data-md-block="heading"]').first().innerText(), '旧版已读回答一', '最新旧残留默认展开');
          assert.equal(await card1.locator('[data-testid="qa-answer-mark-read-qa-1"]').innerText(), '标已读', '旧残留固定显示标已读，不显示标未读');
          assert.equal(await panel(page).locator('[data-testid="qa-answer-mark-read-qa-1"]').getAttribute('aria-label'), '标已读');
          assert.equal(await panel(page).getByRole('button', { name: '标未读', exact: true }).count(), 0, '面板绝不出现标未读按钮');

          // 旧端仍发 mark_unread：旧版 read:true 残留翻回未读；用户此前主动折叠，已读→未读（updatedAt 不变）应重新视为新未读并自动展开。
          await toggle1.click();
          await body1.waitFor({ state: 'detached' });
          assert.equal(await toggle1.getAttribute('aria-expanded'), 'false');
          await page.evaluate(() => window.fixture.callQaRpc({ agentId: 'a1', action: 'mark_unread', answerId: 'qa-1' }));
          await page.waitForFunction(() => {
            const item = window.fixture.qaDoc('a1')?.items?.['qa-1'];
            return item?.read === false && item?.readAt === null;
          });
          await body1.waitFor({ state: 'visible' });
          assert.equal(await toggle1.getAttribute('aria-expanded'), 'true', '旧端 mark_unread 已读→未读自动重新展开');
          assert.ok(await card1.locator('[data-testid="qa-answer-unread-badge-qa-1"]').isVisible());
          assert.equal(await card1.locator('[data-testid="qa-answer-mark-read-qa-1"]').innerText(), '标已读', '兼容标未读后唯一按钮仍固定标已读');
          const afterUnread = await qaDoc(page);
          assert.equal(afterUnread.items['qa-1'].updatedAt, now - 2000, 'mark_unread 不修改 updatedAt');
          await waitPillLabel(page, '问答 · 1新答');
          assert.equal(await pillIconColor(page), rgb(lightTheme.colors.accent), '旧残留翻回未读后胶囊按未读层 accent');

          // 旧残留条目点击唯一「标已读」：同样直接移除，不发送 remove/mark_unread。
          await card1.locator('[data-testid="qa-answer-mark-read-qa-1"]').click();
          await qa(page, 'qa-1').waitFor({ state: 'detached' });
          await page.waitForFunction(() => !Object.hasOwn(window.fixture.qaDoc('a1')?.items ?? {}, 'qa-1'));
          assert.ok(await panel(page).isVisible(), '还剩一条旧残留时面板保持打开');
          await waitPillLabel(page, '问答');
          assert.equal(await pillIconColor(page), rgb(lightTheme.colors.foregroundMuted));
          const afterRemoveLegacy = await qaDoc(page);
          assert.deepEqual(Object.keys(afterRemoveLegacy.items), ['qa-2']);
          assert.deepEqual(afterRemoveLegacy.order, ['qa-2']);
          assert.equal(afterRemoveLegacy.seq, 2, '移除旧残留后 seq 不回退');
          await qa(page, 'qa-2').locator('[data-testid="qa-answer-body-qa-2"] [data-markdown="true"]').waitFor({ state: 'visible' });
          assert.equal((await qa(page, 'qa-2').locator('[data-testid="qa-answer-mark-read-qa-2"]').innerText()).trim(), '标已读');
          assert.ok(await panel(page).locator('[data-testid="qa-mark-all-read"]').isVisible(), '仅剩旧残留仍显示全部已读');

          // 全部已读 RPC 失败：错误脱敏清晰、旧残留不丢、面板不关、按钮不锁死可重试；重试成功清空旧残留并自动关闭/隐藏胶囊。
          await page.evaluate(() => window.fixture.failNextQaRpc('清空失败 token=abcdefghijklmnop alice@example.com C:\\Users\\Alice\\Private\\secret.json'));
          await panel(page).locator('[data-testid="qa-mark-all-read"]').click();
          await panel(page).locator('[data-testid="qa-panel-error"]').waitFor({ state: 'visible' });
          const errorText = await panel(page).locator('[data-testid="qa-panel-error"]').innerText();
          assert.ok(errorText.length > 0);
          for (const leaked of ['abcdefghijklmnop', 'alice@example.com', 'C:\\Users\\Alice', 'Private', 'secret.json']) {
            assert.ok(!errorText.includes(leaked), `全部已读错误提示不得泄露 ${leaked}: ${errorText}`);
          }
          assert.ok(await panel(page).isVisible(), '全部已读失败不关闭面板');
          assert.ok(await qa(page, 'qa-2').isVisible(), '全部已读失败不丢旧残留条目');
          assert.equal(await qa(page, 'qa-2').locator('[data-testid="qa-answer-mark-read-qa-2"]').innerText(), '标已读');
          const afterFail = await qaDoc(page);
          assert.deepEqual(Object.keys(afterFail.items), ['qa-2'], '失败不改写 metadata');
          assert.equal(afterFail.items['qa-2'].read, true);
          assert.equal(await panel(page).locator('[data-testid="qa-mark-all-read"]').isDisabled(), false, '失败后按钮不锁死');
          await panel(page).locator('[data-testid="qa-mark-all-read"]').click();
          await panel(page).waitFor({ state: 'detached' });
          await waitNoPill(page);
          const cleared = await qaDoc(page);
          assert.deepEqual(cleared.items, {}, '重试全部已读清空旧残留');
          assert.deepEqual(cleared.order, []);
          assert.equal(cleared.seq, 2, '旧残留全部清空并关闭后 seq 仍不回退');
          const calls = await page.evaluate(() => window.fixture.qaCalls.map(call => [call.action, call.answerId ?? null]));
          assert.deepEqual(calls, [['mark_unread', 'qa-1'], ['mark_read', 'qa-1'], ['mark_all_read', null], ['mark_all_read', null]], '仅旧端兼容 mark_unread + 新 UI mark_read/mark_all_read，绝不发送 remove');
        } finally {
          if (await panel(page).count()) await closePanel(page).catch(() => {});
        }
      });
    } finally { await context.close(); }
  }

  // =========================================================================
  // R134-S2：标已读/全部已读成功后宿主广播延迟窗口内快速双击 → 本地 tombstone 防重入
  // =========================================================================
  {
    const { context, page } = await openClient({ viewport: { width: 1280, height: 900 }, compact: false, mode: 'light' });
    try {
      await check('R134-S2 广播延迟窗口内快速双击标已读：乐观隐藏 + 本地 tombstone 仅 1 次 mark_read RPC、0 个 qa-panel-error，其他未读卡仍可操作', async () => {
        const now = Date.now();
        await seed(page, {
          qa: [
            { answerId: 'qa-1', question: '较早未读一', answer: '### 回答一\n\n较早回答正文', read: false, createdAt: now - 3000, updatedAt: now - 3000 },
            { answerId: 'qa-2', question: '较新未读二', answer: '### 回答二\n\n较新回答正文', read: false, createdAt: now - 2000, updatedAt: now - 2000 },
          ],
        });
        await openPanelViaPill(page, '问答 · 2新答');
        try {
          await qa(page, 'qa-2').locator('[data-testid="qa-answer-mark-read-qa-2"]').waitFor({ state: 'visible' });
          await page.evaluate(() => {
            window.fixture.qaCalls.length = 0;
            window.fixture.delayNextQaBroadcast(500);
          });
          // 第一次点击：RPC 成功落盘，但本页 useAgent metadata 广播 500ms 后才到。
          await panel(page).locator('[data-testid="qa-answer-mark-read-qa-2"]').click();
          await page.waitForTimeout(90);
          assert.equal(await qa(page, 'qa-2').count(), 0, 'mark_read 成功响应后即便广播未到，也必须立即乐观隐藏该条（旧实现仍显示可点卡）');
          assert.equal(await panel(page).locator('[data-testid="qa-answer-mark-read-qa-2"]').count(), 0, '广播延迟窗口内该条「标已读」不可再次点击');
          // 防双击：若旧实现仍渲染了可点按钮，模拟窗口内第二次点击复现假错；新实现此处无按钮可点。
          const staleButton = panel(page).locator('[data-testid="qa-answer-mark-read-qa-2"]');
          if (await staleButton.count()) {
            if (!(await staleButton.isDisabled())) await staleButton.click();
            await page.waitForTimeout(60);
          }
          assert.equal(await panel(page).locator('[data-testid="qa-panel-error"]').count(), 0, '广播延迟窗口内不得弹出 qa-panel-error（旧实现第二次 RPC 报“不存在”）');
          assert.equal(await page.evaluate(() => window.fixture.qaCalls.filter(call => call.action === 'mark_read' && call.answerId === 'qa-2').length), 1, '同一 answerId 只允许 1 次 mark_read RPC');
          // tombstone 仅针对该条：另一条未读回答仍可见、可展开、可标已读，不被全局锁死。
          assert.ok(await qa(page, 'qa-1').isVisible(), '另一条未读回答仍正常展示');
          if (!(await panel(page).locator('[data-testid="qa-answer-mark-read-qa-1"]').count())) {
            await panel(page).locator('[data-testid="qa-answer-toggle-qa-1"]').click();
          }
          await panel(page).locator('[data-testid="qa-answer-mark-read-qa-1"]').waitFor({ state: 'visible' });
          await panel(page).locator('[data-testid="qa-answer-mark-read-qa-1"]').click();
          await qa(page, 'qa-1').waitFor({ state: 'detached' });
          await page.waitForFunction(() => Object.keys(window.fixture.qaDoc('a1')?.items ?? {}).length === 0);
          await page.waitForTimeout(560);
          assert.equal(await panel(page).count(), 0, '两条均已标已读后自动关闭');
          assert.equal(await page.locator('[data-testid="qa-panel-error"]').count(), 0, '全程 0 个 qa-panel-error');
          const calls = await page.evaluate(() => window.fixture.qaCalls.map(call => [call.action, call.answerId ?? null]));
          assert.deepEqual(calls, [['mark_read', 'qa-2'], ['mark_read', 'qa-1']], '两条回答各只发 1 次 mark_read，第二次点同一回答被 tombstone 拦截');
          const doc = await qaDoc(page);
          assert.deepEqual(doc.items, {}, '服务端最终已清空两条回答');
          await waitNoPill(page);
        } finally {
          if (await panel(page).count()) await closePanel(page).catch(() => {});
        }
      });

      await check('R134-S2 广播延迟窗口内快速双击全部已读：本地 tombstone 仅 1 次 mark_all_read RPC、0 个 qa-panel-error', async () => {
        const now = Date.now();
        await seed(page, {
          qa: [
            { answerId: 'qa-1', question: '未读一', answer: '回答一', read: false, createdAt: now - 3000, updatedAt: now - 3000 },
            { answerId: 'qa-2', question: '已读二', answer: '回答二', read: true, readAt: now - 1500, createdAt: now - 2000, updatedAt: now - 2000 },
          ],
        });
        await openPanelViaPill(page, '问答 · 1新答');
        try {
          await panel(page).locator('[data-testid="qa-mark-all-read"]').waitFor({ state: 'visible' });
          await page.evaluate(() => {
            window.fixture.qaCalls.length = 0;
            window.fixture.delayNextQaBroadcast(500);
          });
          await panel(page).locator('[data-testid="qa-mark-all-read"]').click();
          await page.waitForTimeout(90);
          assert.equal(await panel(page).locator('[data-testid^="qa-answer-card-"]').count(), 0, 'mark_all_read 成功后乐观隐藏全部回答（含旧版已读残留）');
          assert.equal(await panel(page).locator('[data-testid="qa-mark-all-read"]').count(), 0, '全部回答已乐观隐藏后不再提供可重复点击的「全部已读」');
          const staleAll = panel(page).locator('[data-testid="qa-mark-all-read"]');
          if (await staleAll.count()) {
            if (!(await staleAll.isDisabled())) await staleAll.click();
            await page.waitForTimeout(60);
          }
          await page.waitForTimeout(560);
          assert.equal(await page.locator('[data-testid="qa-panel-error"]').count(), 0, '全部已读双击窗口内 0 个 qa-panel-error');
          const calls = await page.evaluate(() => window.fixture.qaCalls.map(call => [call.action, call.answerId ?? null]));
          assert.deepEqual(calls, [['mark_all_read', null]], '同一轮全部已读只发 1 次 mark_all_read RPC');
          assert.equal(await panel(page).count(), 0, '全部回答清空后自动关闭面板');
          const doc = await qaDoc(page);
          assert.deepEqual(doc.items, {}, '服务端最终已清空全部回答');
          await waitNoPill(page);
        } finally {
          if (await panel(page).count()) await closePanel(page).catch(() => {});
        }
      });
    } finally { await context.close(); }
  }

  // =========================================================================
  // R134 r2 / D1：tombstone 提升到面板外模块级 store —— 关闭并重开面板仍隐藏已删回答，
  // 胶囊计数同步扣除；旧实现关开面板后局部 ref 丢失，已删回答重现可点并触发第 2 次 RPC 假错。
  // =========================================================================
  {
    const { context, page } = await openClient({ viewport: { width: 1280, height: 900 }, compact: false, mode: 'light' });
    try {
      await check('R134-r2-D1 标已读成功自动关闭后重开面板（广播延迟窗内）：已删回答不再重现/不可再点，胶囊计数同步扣除，仅 1 次 mark_read、0 个 qa-panel-error', async () => {
        const now = Date.now();
        await seed(page, {
          choices: [{ input: pendingInput('D1 重开面板保留胶囊') }],
          qa: [{ answerId: 'qa-1', question: '唯一未读回答', answer: '这是唯一一条 AI 回答正文', read: false, createdAt: now - 3000, updatedAt: now - 3000 }],
        });
        await openPanelViaPill(page, '问答 · 1待答 · 1新答');
        try {
          const answersTab = panel(page).locator('[data-testid="qa-tab-answers"]');
          await answersTab.click();
          await qa(page, 'qa-1').waitFor({ state: 'visible' });
          await page.evaluate(() => {
            window.fixture.qaCalls.length = 0;
            window.fixture.delayNextQaBroadcast(1500);
          });
          await panel(page).locator('[data-testid="qa-answer-mark-read-qa-1"]').click();
          await page.waitForTimeout(110);
          // 广播尚未到：已删回答必须乐观隐藏；胶囊计数同步扣除 tombstone（未读 1→0、总数 1→0，但待处理卡仍在）。
          assert.equal(await qa(page, 'qa-1').count(), 0, 'mark_read 成功后即便广播延迟，已删回答必须立即隐藏');
          const labelAfter = (await page.locator('[data-host-composer-pill="true"]').innerText()).trim();
          assert.equal(labelAfter, '问答 · 1待答', '胶囊未读/总回答计数必须同步扣除 tombstone，只剩余待处理卡文案');
          assert.equal(await panel(page).locator('[data-testid="qa-answer-card-qa-1"]').count(), 0);
          // 真实关闭面板再重开（外层胶囊仍在，与弹层共享同一模块级 store）。
          await closePanel(page);
          await pill(page, '问答 · 1待答').click();
          await panel(page).waitFor({ state: 'visible' });
          // 广播延迟窗内重开：新实现无回答卡/无 AI 回答页签；旧实现会重现 qa-1 并可按压。
          const reopenedAnswersTab = panel(page).locator('[data-testid="qa-tab-answers"]');
          if (await reopenedAnswersTab.count()) await reopenedAnswersTab.click();
          const staleButton = panel(page).locator('[data-testid="qa-answer-mark-read-qa-1"]');
          if (await staleButton.count()) {
            if (!(await staleButton.isDisabled())) await staleButton.click();
            await page.waitForTimeout(90);
          }
          assert.equal(await panel(page).locator('[data-testid="qa-answer-card-qa-1"]').count(), 0, '关闭并重开面板后，广播延迟窗内已删回答不得重新出现');
          assert.equal(await staleButton.count(), 0, '重开面板后已删回答的标已读按钮不得重现可点');
          assert.equal(await page.locator('[data-testid="qa-panel-error"]').count(), 0, '广播延迟窗内重开/试点击不得弹出 qa-panel-error 假错');
          const calls = await page.evaluate(() => window.fixture.qaCalls.map(call => [call.action, call.answerId ?? null]));
          assert.deepEqual(calls, [['mark_read', 'qa-1']], '整段关开重开流程只允许 1 次 mark_read RPC（旧实现第 2 次报不存在）');
          // 等权威广播收敛：服务端已删、客户端仍保持一致，胶囊只剩待处理。
          await page.waitForTimeout(1550);
          assert.deepEqual(Object.keys((await qaDoc(page)).items), [], '权威广播收敛后服务端回答已清空');
          assert.equal(await panel(page).locator('[data-testid^="qa-answer-card-"]').count(), 0);
          assert.equal(await page.locator('[data-testid="qa-panel-error"]').count(), 0);
          await waitPillLabel(page, '问答 · 1待答');
        } finally {
          if (await panel(page).count()) await closePanel(page).catch(() => {});
        }
      });

      await check('R134-r2-D1 全部已读成功关闭/重开面板同样保持全部隐藏、胶囊计数扣除，仅 1 次 mark_all_read、0 个 qa-panel-error', async () => {
        const now = Date.now();
        await seed(page, {
          choices: [{ input: pendingInput('D1 全部已读保留胶囊') }],
          qa: [
            { answerId: 'qa-1', question: '未读一', answer: '回答一', read: false, createdAt: now - 3000, updatedAt: now - 3000 },
            { answerId: 'qa-2', question: '旧已读二', answer: '回答二', read: true, readAt: now - 2500, createdAt: now - 4000, updatedAt: now - 4000 },
          ],
        });
        await openPanelViaPill(page, '问答 · 1待答 · 1新答');
        try {
          await panel(page).locator('[data-testid="qa-tab-answers"]').click();
          await panel(page).locator('[data-testid="qa-mark-all-read"]').waitFor({ state: 'visible' });
          await page.evaluate(() => {
            window.fixture.qaCalls.length = 0;
            window.fixture.delayNextQaBroadcast(1500);
          });
          await panel(page).locator('[data-testid="qa-mark-all-read"]').click();
          await page.waitForTimeout(110);
          assert.equal(await panel(page).locator('[data-testid^="qa-answer-card-"]').count(), 0, 'mark_all_read 成功后广播延迟窗内全部回答已乐观隐藏');
          assert.equal((await page.locator('[data-host-composer-pill="true"]').innerText()).trim(), '问答 · 1待答', '胶囊回答计数同步扣除，仅剩余待处理');
          await closePanel(page);
          await pill(page, '问答 · 1待答').click();
          await panel(page).waitFor({ state: 'visible' });
          const reopenedAnswersTab = panel(page).locator('[data-testid="qa-tab-answers"]');
          if (await reopenedAnswersTab.count()) await reopenedAnswersTab.click();
          const staleAll = panel(page).locator('[data-testid="qa-mark-all-read"]');
          if (await staleAll.count()) {
            if (!(await staleAll.isDisabled())) await staleAll.click();
            await page.waitForTimeout(90);
          }
          assert.equal(await panel(page).locator('[data-testid^="qa-answer-card-"]').count(), 0, '重开面板后全部已删回答不得重现');
          assert.equal(await staleAll.count(), 0, '重开后全部已读按钮不得重现');
          assert.equal(await page.locator('[data-testid="qa-panel-error"]').count(), 0, '重开试点击不得弹假错');
          const calls = await page.evaluate(() => window.fixture.qaCalls.map(call => [call.action, call.answerId ?? null]));
          assert.deepEqual(calls, [['mark_all_read', null]], '整段关开重开流程只允许 1 次 mark_all_read RPC');
          await page.waitForTimeout(1550);
          assert.deepEqual(Object.keys((await qaDoc(page)).items), []);
          assert.equal(await panel(page).locator('[data-testid^="qa-answer-card-"]').count(), 0);
          assert.equal(await page.locator('[data-testid="qa-panel-error"]').count(), 0);
          await waitPillLabel(page, '问答 · 1待答');
        } finally {
          if (await panel(page).count()) await closePanel(page).catch(() => {});
        }
      });
    } finally { await context.close(); }
  }

  if (errors.length) {
    console.error('PAGE ERRORS:\n' + errors.join('\n'));
    failures.push({ name: 'pageerror', message: sanitizeError(errors.join('\n')) });
  }
  console.log(`[choices-r122-qa-browser] ${failures.length === 0 ? 'PASS' : 'FAIL'} ${count} checks, ${failures.length} failure(s) (desktop 1280 + mobile 390/320, light + dark), evidence: ${evidenceDir}`);
} catch (error) {
  console.error('[choices-r122-qa-browser] top-level error:', error);
  failures.push({ name: 'top-level', message: sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error)) });
} finally {
  const teardownNotes = [];
  const closeWithTimeout = async (label, fn, { ms = 5000, onTimeout } = {}) => {
    let timer;
    let timedOut = false;
    try {
      await Promise.race([
        Promise.resolve().then(fn),
        new Promise((_, reject) => { timer = setTimeout(() => { timedOut = true; reject(new Error(`${label} timed out after ${ms}ms`)); }, ms); }),
      ]);
    } catch (err) {
      if (timedOut && onTimeout) { try { onTimeout(); } catch { /* best-effort */ } }
      const detail = String(err instanceof Error ? err.message : err).split(homedir()).join('~');
      teardownNotes.push(`${label}: ${sanitizeError(detail)}`);
    } finally {
      clearTimeout(timer);
    }
  };
  const killBrowser = () => browser.process()?.kill('SIGKILL');
  await closeWithTimeout('browser.close', async () => {
    try { await browser.close(); } catch (err) { try { killBrowser(); } catch { /* 进程可能已退出 */ } throw err; }
  }, { onTimeout: killBrowser });
  server.closeAllConnections?.();
  await closeWithTimeout('server.close', () => new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))));
  if (teardownNotes.length > 0) console.warn(`choices-r122-qa-browser teardown diagnostics (main result unaffected): ${teardownNotes.join(' | ').slice(0, 300)}`);
  if (failures.length > 0) process.exitCode = 1;
}
