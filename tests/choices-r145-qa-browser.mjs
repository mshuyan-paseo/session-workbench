// R174-DEPRECATED: legacy v0.8.5 multi-topic / QaInboxPanel popup suite. R174 deliberately removed the secondary popup and multi-topic focus switching, so these obsolete scenarios are retired. Replacement real-Edge coverage: tests/r174-curated-question-browser.mjs (plus updated tests/browser.mjs, choices-r80/r50 suites).
console.log('[r174] retired legacy suite: choices-r145-qa-browser.mjs (superseded by single curated stream + one-step focus)');
process.exit(0);
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { sanitizeError } from '../shared/sanitize.ts';
import { scanReadability, hexToRgb, lightTheme, darkTheme } from './host-theme.mjs';
import { createQaHarness, validCardInput, userEntry, assistantEntry, toolEntry, markToolEntry, sleep } from './qa/helpers.ts';

/**
 * R145 真实无头 Edge/Chromium E2E（真实生产 client/qa/* + ChoiceCardSurface 焦点模式 + 官方 SDK 贡献）：
 *  - 胶囊：橙 statusWarning「问答 · N」→ 蓝 accent「问答 · N」→ 待确认与未读全部清零（仅剩已处理历史）立即隐藏/归档隐藏；
 *  - 极简单列：橙先蓝后 updatedAt 倒序、单行状态点+标题、无 ID/角标/分区、已处理默认收起可展开、点行 openScreen；
 *  - 全屏专注页：完整未改写 user/AI 原文（真实官方 Markdown 替身）、本地图片懒加载缩略图/blob URL/点击大图预览/Esc 关闭；
 *  - 单行 [✓ 已读][继续追问… ↑]；追问失败 inline 脱敏不跳转；Ctrl+Enter 成功自动 openAgent + 底部轻提示；
 *  - 待选卡片自然衔接 AI 原文下、透明无外层卡片、对齐 Paseo 默认简洁层次（无背景/选项详情/展开按钮，说明自然多行零横溢）；[暂不处理][提交] 本地暂缓不写不发，显式 defer secondary 占位同样本地暂缓，真实业务 skip_today 仍提交；主提交真实携带默认勾选+备注；
 *  - 回主会话轻提示「还有 N 条待查看 · 看下一条」橙优先跳过已处理；已读清零自动消失；
 *  - 390 手机 + 1280 桌面 + 1440 宽屏 × 浅/深主题：零 console/page error、零横向溢出、可读性扫描零违规。
 */
const bundle = await build({
  entryPoints: ['tests/qa-v3-fixture.jsx'], bundle: true, write: false, format: 'iife', sourcemap: 'inline',
  plugins: [{
    name: 'r145-qa-v3-host',
    setup(builder) {
      builder.onResolve({ filter: /^(choices-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'r145-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'r145-test' }, async () => ({ contents: await readFile('tests/choices-host.jsx', 'utf8'), loader: 'jsx', resolveDir: process.cwd() }));
    },
  }],
});
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:0;width:100%;max-width:100%;}body{font:16px system-ui;background:#f5f5f6;color:#252529;} *{box-sizing:border-box;} button{font:inherit;}</style><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
const server = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const evidenceDir = process.env.R145_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-r145-evidence');
await mkdir(evidenceDir, { recursive: true });
// R166/R167 截图与日志落盘目录（仓外 artifacts，绝不写入仓库）；未指定时沿用 R145 evidence 目录。
const r166EvidenceDir = process.env.R166_R167_EVIDENCE_DIR?.trim() || evidenceDir;
await mkdir(r166EvidenceDir, { recursive: true });

/**
 * R166/R167（含 R162 精准收录）真实 Edge 回归数据源：用真实生产 server/qa/v3 引擎 + 真实 choices 暂存/提交状态机，
 * 以固定时钟在 3 分钟内于主聊天区先后讨论「CPU 内存」与「会话状态」，两个主聊提问均显式 mark_qa_topic（空提示，标题各自取首条真实用户文本），
 * 同时在同一 CPU 话题内完成卡片提交回执（R162 条件 3 显式标记后入栏）+ 专注页追问两轮真实回合，
 * 再把真实落盘的 metadata / get_topic rounds 快照交给浏览器夹具。
 * 这样 R167 胶囊计数 2 与两条标题来自真实服务端拆分结果（旧代码会在构建时真实合并为 1 条），
 * R166 专注页多轮气泡/卡片回执/Markdown 也来自真实归档渲染结果。
 */
async function buildRealR166R167Scenario() {
  // 以 5 分钟前的真实时刻为起点，整个 3 分钟脚本结束后所有 updatedAt 仍不晚于浏览器真实当前时间。
  const base = Date.now() - 5 * 60_000;
  let now = base;
  const h = await createQaHarness({ now: () => now, continuationWindowMs: 15 * 60_000 });
  const appendTimeline = (entries) => {
    const prev = h.paseo.timelineEntries.get('a1') ?? [];
    const baseSeq = prev.reduce((m, e) => Math.max(m, e.seqEnd ?? e.seqStart), 0);
    h.paseo.setTimeline('a1', [...prev, ...entries.map((entry, i) => ({ ...entry, seqStart: baseSeq + i + 1, seqEnd: baseSeq + i + 1 }))]);
  };
  try {
    // ---- 主聊第 1 个话题：CPU 内存显示（真实暂存 → 原子完稿 → 橙待确认 qa-1）----
    const cpuCard = validCardInput({
      title: 'CPU 内存显示口径确认', hint: '选择口径后我会继续更新卡片。', mode: 'single', allowNote: true,
      items: [
        { id: 'status', label: '按会话进程实际占用', defaultChecked: true, recommended: true },
        { id: 'shared', label: '按共享内存合计' },
      ],
      actions: [{ id: 'confirm', label: '确认口径', kind: 'primary', submitsSelections: true }],
    });
    const askCpuUser = 'CPU 内存显示为什么和任务管理器不一致？';
    const askCpuAi = [
      '### CPU 内存口径核对',
      '任务管理器会把共享内存重复计入，建议以**会话进程实际占用**为准：',
      '- 汇总卡片显示 `RSS 合计`',
      '- 悬停可展开各会话明细',
      '请确认采用哪个口径，我再继续调整。',
    ].join('\n');
    h.startTurn('a1', 't-cpu-ask');
    const stagedCpu = await h.requestChoices('a1', cpuCard);
    assert.equal(stagedCpu.ok, true, `真实引擎暂存 CPU 卡片失败: ${JSON.stringify(stagedCpu)}`);
    const markedCpu = await h.requestMark('a1', {});
    assert.equal(markedCpu.ok, true, `真实引擎暂存 CPU mark_qa_topic 失败: ${JSON.stringify(markedCpu)}`);
    h.endTurn('a1');
    appendTimeline([
      userEntry('t-cpu-ask', 0, askCpuUser),
      toolEntry('t-cpu-ask', 0, cpuCard, { callId: 'call-cpu-ask' }),
      markToolEntry('t-cpu-ask', 0, {}, { callId: 'call-mark-t-cpu-ask' }),
      assistantEntry('t-cpu-ask', 0, askCpuAi),
    ]);
    await h.turnAfter('a1', 't-cpu-ask');
    const afterAsk = structuredClone(h.paseo.metadataOf('a1')['session-workbench-qa']);
    const askTopic = afterAsk.topics['qa-1'];
    assert.ok(askTopic && askTopic.awaiting?.cardIds?.[0] === 'c-1', '真实引擎应把 CPU 卡片发布到 qa-1');

    // ---- 同一 CPU 话题：用户真实 submit_choice → 卡片操作回执回合（确定性 choices messageId）----
    const submitted = await h.callControl({ agentId: 'a1', action: 'submit_choice', topicId: 'qa-1', cardId: 'c-1', actionId: 'confirm', selectedIds: ['status'], note: '以后都按这个口径', expectedRevision: askTopic.revision });
    assert.equal(submitted.ok, true, `真实 submit_choice 失败: ${JSON.stringify(submitted)}`);
    let receipt = null;
    for (let i = 0; i < 100 && !receipt; i += 1) {
      receipt = h.paseo.calls.send.find(call => call.messageId === 'session-workbench:choices:a1:c-1') ?? null;
      if (!receipt) await sleep(10);
    }
    assert.ok(receipt && receipt.text.includes('<session-workbench-choices submitted>'), '真实 ChoiceService 应发出卡片提交回执');
    now += 8000;
    h.startTurn('a1', 't-cpu-receipt');
    const markedReceipt = await h.requestMark('a1', {});
    assert.equal(markedReceipt.ok, true, `真实引擎暂存回执 mark_qa_topic 失败: ${JSON.stringify(markedReceipt)}`);
    h.endTurn('a1');
    appendTimeline([
      userEntry('t-cpu-receipt', 0, receipt.text, { messageId: receipt.messageId, clientMessageId: receipt.messageId }),
      markToolEntry('t-cpu-receipt', 0, {}, { callId: 'call-mark-t-cpu-receipt' }),
      assistantEntry('t-cpu-receipt', 0, '已记录：统一按 **会话进程实际占用** 口径，并同步给值班同学。'),
    ]);
    await h.turnAfter('a1', 't-cpu-receipt');

    // ---- 同一 CPU 话题：专注页追问（确定性 follow messageId）→ 多段用户发言气泡 + AI Markdown ----
    now += 6000;
    const followUser = '如果同时开着两个会话，这个口径会分开算吗？\n\n另外请把排查步骤按优先级列给我。';
    const follow = await h.callControl({ agentId: 'a1', action: 'follow_up', topicId: 'qa-1', text: followUser, clientRequestId: 'r166-r167-demo-follow' });
    assert.equal(follow.ok, true, `真实 follow_up 失败: ${JSON.stringify(follow)}`);
    assert.match(follow.messageId, /^session-workbench:qa:follow:qa-1:/);
    now += 3000;
    const followAi = [
      '### 排查建议',
      '1. 先看 **RSS 合计** 是否超过阈值',
      '2. 两个会话会**分开统计**，互不覆盖',
    ].join('\n');
    h.startTurn('a1', 't-cpu-follow');
    h.endTurn('a1');
    appendTimeline([
      userEntry('t-cpu-follow', 0, followUser, { messageId: follow.messageId, clientMessageId: follow.messageId }),
      assistantEntry('t-cpu-follow', 0, followAi),
    ]);
    await h.turnAfter('a1', 't-cpu-follow');

    // ---- 3 分钟后（远小于旧 15 分钟窗口），主聊天区开启全新无关话题：会话状态反馈（显式 mark_qa_topic 空提示，无 topicId/title 锚点）----
    now = base + 3 * 60_000;
    const statusUser = '会话状态反馈在哪里查看？';
    const statusAi = '### 会话状态反馈\n在会话顶部状态条可以查看**运行中 / 等待输入 / 已完成**三种状态；点开右侧的反馈入口即可查看最近一次回报。';
    h.startTurn('a1', 't-status-ask');
    const markedStatus = await h.requestMark('a1', {});
    assert.equal(markedStatus.ok, true, `真实引擎暂存会话状态 mark_qa_topic 失败: ${JSON.stringify(markedStatus)}`);
    h.endTurn('a1');
    appendTimeline([
      userEntry('t-status-ask', 0, statusUser),
      markToolEntry('t-status-ask', 0, {}, { callId: 'call-mark-t-status-ask' }),
      assistantEntry('t-status-ask', 0, statusAi),
    ]);
    await h.turnAfter('a1', 't-status-ask');

    // 读取真实落盘 metadata 与每个已存在主题的真实归档渲染 rounds（旧代码此时只有 qa-1 一条；新代码应有 qa-1/qa-2 两条）。
    const metadata = structuredClone(h.paseo.metadataOf('a1'));
    const qaDoc = metadata['session-workbench-qa'];
    const rounds = {};
    for (const topicId of Object.keys(qaDoc.topics)) {
      const got = await h.callControl({ agentId: 'a1', action: 'get_topic', topicId });
      assert.equal(got.ok, true, `真实 get_topic ${topicId} 失败: ${JSON.stringify(got)}`);
      rounds[topicId] = structuredClone(got.rounds);
    }
    return { metadata, rounds, base, askCpuUser, statusUser };
  } finally {
    await h.dispose();
  }
}
const r167RealScenario = await buildRealR166R167Scenario();

const browser = await launchHeadlessChromium();
let count = 0;
const failures = [];
const runtimeErrors = [];
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS ${++count}: ${name}`);
  } catch (error) {
    const message = sanitizeError(String(error instanceof Error ? error.stack ?? error.message : error));
    failures.push({ name, message });
    console.error(`FAIL: ${name}\n  ${process.env.R145_RAW_ERROR ? String(error?.message ?? error).slice(0, 5000) : message}`);
  }
}

const VIEWPORTS = [
  { tag: 'mobile-light', viewport: { width: 390, height: 844 }, mode: 'light', compact: true, isMobile: true, hasTouch: true },
  { tag: 'mobile-dark', viewport: { width: 390, height: 844 }, mode: 'dark', compact: true, isMobile: true, hasTouch: true },
  { tag: 'desktop-light', viewport: { width: 1280, height: 900 }, mode: 'light', compact: false },
  { tag: 'desktop-dark-wide', viewport: { width: 1440, height: 900 }, mode: 'dark', compact: false },
];
const rgb = hex => { const [r, g, b] = hexToRgb(hex); return `rgb(${r}, ${g}, ${b})`; };
// R166 用户气泡明暗双主题专属配色（与 client/qa/qa-user-bubble.ts 的 resolveUserBubbleStyle 对拍）。
const R166_USER_BUBBLE = {
  light: { bg: '#EFF6FF', border: '#BFDBFE', label: '#456B9E' },
  dark: { bg: '#1E293B', border: '#3B5A82', label: '#93B6E8' },
};

const RICH_PARAS = Array.from({ length: 12 }, (_, i) =>
  `第 ${i + 1} 段核对：这是一段有意拉长的 AI 原文，用于验证专注页完整保留、纵向滚动与阅读舒适度；包含 **关键结论 ${i + 1}** 与行内代码 \`SESSION_WORKBENCH_QA_V3_ORIGINAL_TEXT_${i + 1}\`，绝不会被截断或改写成摘要。`).join('\n\n');
const RICH_AI = [
  '### 发布前核对结论',
  '',
  '可以上线，但建议 **先灰度再全量**，并保留可回滚依据：',
  '',
  '- 配置 `session-workbench-qa-v3` 与旧键完全隔离',
  '- 长标识符 `veryLongInlineIdentifierForNarrowViewportWrappingTest145` 在 390px 也必须自动换行',
  '- 所有原文逐字保留，不做摘要或标题改写',
  '',
  '```ts',
  'const release = { window: "22:00", rollback: true, qa: "v3-original-text" };',
  '```',
  '',
  RICH_PARAS,
  '',
  '最后一段核对结论：END_OF_LONG_ORIGINAL_ANSWER_R145。',
].join('\n');
const LONG_USER = [
  '请帮我核对这份发布配置是否可以直接上线：',
  '第一段：主站灰度 5%，观察十五分钟错误率和延迟。',
  '第二段：如果错误率高于基线就立即回滚，回滚脚本已经由值班同学确认。',
  '第三段：正文中的 `inline_code_should_wrap_in_narrow_mobile_viewport_without_horizontal_overflow` 与 **加粗重点** 都是用户原文的一部分。',
  '用户原文最后一句：USER_ORIGINAL_TAIL_R145。',
].join('\n\n');

function topicOf(n, opts = {}) {
  const now = Date.now();
  return {
    topicId: `qa-${n}`, seq: n, title: opts.title, createdAt: now - 20_000 + n, updatedAt: opts.updatedAt ?? now - 1000 + n,
    settledAt: opts.settledAt ?? null, revision: 1, unreadAssistant: opts.unreadAssistant ?? true,
    awaiting: opts.awaiting ?? null, turnCount: 1, turnIds: [`t-${n}`], lastAssistantTurnId: `t-${n}`, cardBindings: [],
  };
}
function cardOf(cardId, title, actions, extra = {}) {
  const now = Date.now();
  return {
    cardId, inputKey: `qa-input-${cardId}`, title, hint: extra.hint ?? '选择后提交即可继续，原文与选择会一并保留。', mode: extra.mode ?? 'multi',
    allowNote: extra.allowNote ?? true, groups: [],
    items: extra.items ?? [
      { id: 'opt-a', label: '今晚 22:00 小流量灰度', description: '先观察错误率与延迟 15 分钟' },
      { id: 'opt-b', label: '明天 10:00 直接全量', defaultChecked: true, recommended: true, description: '默认推荐窗口，值班同学全程在场' },
      { id: 'opt-c', label: '周末低峰期再发布' },
    ],
    actions, createdAt: now - 3000, expiresAt: now + 600_000, submission: null, resolved: null,
  };
}
function mainScenario() {
  const now = Date.now();
  const expiresAt = now + 600_000;
  const pendingCard = cardOf('c-2', '请选择发布窗口', [{ id: 'confirm', label: '确认并提交', kind: 'primary', submitsSelections: true }], {
    items: [
      { id: 'opt-a', label: '今晚 22:00 小流量灰度', description: '先观察错误率与延迟 15 分钟，再决定是否扩大灰度；发布前请核对监控、告警与回滚脚本均已就绪，长标识符 release_rollback_checkpoint_for_mobile_narrow_viewport_r157_should_wrap_without_overflow。', detail: 'LEGACY_ITEM_DETAIL_SHOULD_NOT_RENDER_R157' },
      { id: 'opt-b', label: '明天 10:00 直接全量', defaultChecked: true, recommended: true, description: '默认推荐窗口，值班同学全程在场；发布前请核对灰度、监控与回滚窗口，确认所有值班同学均已就位后再执行全量发布，避免在无人值守时段扩大影响面。', detail: 'LEGACY_ITEM_DETAIL_SHOULD_NOT_RENDER_R157' },
      { id: 'opt-c', label: '周末低峰期再发布' },
    ],
  });
  pendingCard.detail = 'LEGACY_CARD_DETAIL_SHOULD_NOT_RENDER_R157';
  const topics = [
    topicOf(1, { title: '回滚步骤还有哪些？', updatedAt: now - 1000 }),
    topicOf(2, { title: '这份配置能否直接上线？', updatedAt: now - 500 }),
    topicOf(3, { title: '请选择发布窗口', updatedAt: now - 200, awaiting: { cardIds: ['c-2'], expiresAt } }),
    topicOf(4, { title: '旧问题：端口应该怎么选？', updatedAt: now - 3000, unreadAssistant: false, settledAt: now - 2900 }),
    topicOf(5, { title: '旧问题：运行日志在哪里看？', updatedAt: now - 3500, unreadAssistant: false, settledAt: now - 3400 }),
  ];
  return {
    topics,
    choices: {
      version: 1, agentId: 'a1', nextSeq: 3, archivedAt: null, updatedAt: now,
      cards: { 'c-2': pendingCard },
    },
    rounds: {
      'qa-2': [{ turnId: 't-long', blocks: [{ kind: 'text', role: 'user', text: LONG_USER }, { kind: 'text', role: 'assistant', text: RICH_AI }, { kind: 'image', role: 'assistant', alt: '发布流程示意图', fileName: 'release-flow.png' }] }],
      'qa-1': [{ turnId: 't-short', blocks: [{ kind: 'text', role: 'user', text: '回滚步骤还有哪些？' }, { kind: 'text', role: 'assistant', text: '回滚分三步：**先停写流量**，再切回上一版本，最后核对监控指标恢复。' }] }],
      'qa-3': [{ turnId: 't-orange', blocks: [{ kind: 'text', role: 'user', text: '请帮我确定发布窗口。' }, { kind: 'text', role: 'assistant', text: '请选择发布窗口，我会按你的选择生成发布单和回滚检查表。' }] }],
      'qa-4': [{ turnId: 't-history', blocks: [{ kind: 'text', role: 'user', text: '旧问题：端口应该怎么选？' }, { kind: 'text', role: 'assistant', text: '历史已处理原文：**端口优先选 8080**，以下是保留回看的长原文上下文。' }] }],
    },
  };
}
function deferScenario() {
  const now = Date.now();
  const expiresAt = now + 600_000;
  return {
    topics: [topicOf(9, { title: '这份变更要不要暂缓处理？', updatedAt: now - 100, awaiting: { cardIds: ['c-9'], expiresAt } })],
    choices: {
      version: 1, agentId: 'a1', nextSeq: 10, archivedAt: null, updatedAt: now,
      cards: { 'c-9': cardOf('c-9', '这份变更要不要暂缓处理？', [{ id: 'confirm', label: '确认并提交', kind: 'primary', submitsSelections: true }, { id: 'defer', label: '暂不处理', kind: 'secondary' }], { items: [{ id: 'opt-a', label: '保持灰度', defaultChecked: true }] }) },
    },
    rounds: { 'qa-9': [{ turnId: 't-defer', blocks: [{ kind: 'text', role: 'user', text: '这份变更要不要暂缓处理？' }, { kind: 'text', role: 'assistant', text: '请你确认是保持灰度还是直接继续。' }] }] },
  };
}
function secondaryScenario() {
  const now = Date.now();
  const expiresAt = now + 600_000;
  return {
    topics: [topicOf(8, { title: '今天要不要同步给团队？', updatedAt: now - 100, awaiting: { cardIds: ['c-8'], expiresAt } })],
    choices: {
      version: 1, agentId: 'a1', nextSeq: 9, archivedAt: null, updatedAt: now,
      cards: { 'c-8': cardOf('c-8', '今天要不要同步给团队？', [{ id: 'confirm', label: '发送所选', kind: 'primary', submitsSelections: true }, { id: 'skip_today', label: '今天不发', kind: 'secondary', submitsSelections: false }], { items: [{ id: 'opt-a', label: '同步给值班群', defaultChecked: true }] }) },
    },
    rounds: { 'qa-8': [{ turnId: 't-secondary', blocks: [{ kind: 'text', role: 'user', text: '今天要不要同步给团队？' }, { kind: 'text', role: 'assistant', text: '请选择同步范围，或选择今天不发。' }] }] },
  };
}

function fiveCardsScenario() {
  const now = Date.now();
  const expiresAt = now + 600_000;
  const cardIds = ['c-21', 'c-22', 'c-23', 'c-24', 'c-25'];
  const cards = {};
  for (const cardId of cardIds) {
    cards[cardId] = cardOf(cardId, `同回合待选 ${cardId}`, [{ id: 'confirm', label: '确认并提交', kind: 'primary', submitsSelections: true }], {
      items: [{ id: `opt-${cardId}`, label: `方案 ${cardId}`, defaultChecked: true }],
    });
  }
  return {
    topics: [topicOf(30, { title: '同回合五张待选卡', updatedAt: now - 100, awaiting: { cardIds, expiresAt } })],
    choices: { version: 1, agentId: 'a1', nextSeq: 26, archivedAt: null, updatedAt: now, cards },
    rounds: { 'qa-30': [{ turnId: 't-five', blocks: [{ kind: 'text', role: 'user', text: '请一次给出五个待确认项。' }, { kind: 'text', role: 'assistant', text: '请依次查看以下五张待选卡并确认。' }] }] },
  };
}

function sixteenImagesScenario() {
  const now = Date.now();
  const blocks = [{ kind: 'text', role: 'user', text: '请一次展示十六张流程图。' }, { kind: 'text', role: 'assistant', text: '以下是十六张本地图片原文，均可点击查看大图。' }];
  for (let i = 1; i <= 16; i += 1) blocks.push({ kind: 'image', role: 'assistant', alt: `流程图 ${i}`, fileName: `diagram-${i}.png` });
  return {
    topics: [topicOf(20, { title: '十六张本地图', updatedAt: now - 100 })],
    rounds: { 'qa-20': [{ turnId: 't-imgs', blocks }] },
  };
}

/** R162：主聊经 mark_qa_topic 收录后的真实问答结果（短标题 + 用户/AI 完整原文）。 */
function r162MarkedScenario() {
  const now = Date.now();
  const question = '为什么发布流水线在 Node 24 下会卡住？\n请把原理、排查步骤和两个方案的取舍都讲清楚。R162_USER_ORIGINAL_TAIL';
  const answer = '### 原理\n\n发布流水线在 Node 24 下卡住，通常是运行时升级后依赖重编译与缓存失效叠加。\n\n- 先核对原生依赖\n- 再固定运行时\n\n末尾原文保留：R162_MARKED_ANSWER_FULL_TAIL';
  return {
    topics: [topicOf(40, { title: 'Node 24 发布卡顿排查', updatedAt: now - 100 })],
    clearChoices: true,
    rounds: { 'qa-40': [{ turnId: 't-r162', blocks: [{ kind: 'text', role: 'user', text: question }, { kind: 'text', role: 'assistant', text: answer }] }] },
  };
}

function legacyChoicesInput() {
  return {
    title: '旧版待确认：请选择发布方式', mode: 'single', allowNote: true,
    items: [{ id: 'fast', label: '快速发布', defaultChecked: true }, { id: 'safe', label: '稳妥发布' }],
    actions: [{ id: 'ok', label: '确认', kind: 'primary', submitsSelections: true }],
  };
}

async function openClient(view, pageErrors) {
  const context = await browser.newContext({
    viewport: view.viewport,
    ...(view.isMobile ? { isMobile: true, hasTouch: true } : {}),
    ...(view.hasTouch && !view.isMobile ? { hasTouch: true } : {}),
  });
  const page = await context.newPage();
  page.on('pageerror', error => pageErrors.push(`${view.tag} pageerror: ${error.stack ?? error.message}`));
  page.on('console', msg => { if (msg.type() === 'error') pageErrors.push(`${view.tag} console.error: ${msg.text()}`); });
  page.setDefaultTimeout(8000);
  await page.goto(url);
  return { context, page };
}

const pill = page => page.locator('[data-testid="qa-v3-pills"] button');
const panel = page => page.locator('[data-testid="qa-inbox-root"]');
const focus = page => page.locator('[data-testid="qa-v3-screen-host"][data-screen="session-workbench-qa-focus"]');
const toolbar = page => page.locator('[data-testid="qa-focus-toolbar"]');
async function seed(page, view, spec) {
  await page.evaluate(({ view, spec }) => {
    const fixture = window.fixture;
    fixture.resetUiHost?.();
    fixture.resetQaV3?.();
    fixture.setTheme(view.mode);
    fixture.setLayout({ compact: view.compact, platform: view.compact ? 'ios' : 'web' });
    fixture.seedQaV3('a1', spec);
  }, { view: { mode: view.mode, compact: view.compact }, spec });
}
async function iconColor(page) {
  return pill(page).evaluate(el => {
    const glyph = el.querySelector('[data-icon]');
    return glyph ? getComputedStyle(glyph).color : null;
  });
}
async function assertNoHorizontalOverflow(page, label) {
  const m = await page.evaluate(() => ({ innerWidth, docW: document.documentElement.scrollWidth, bodyW: document.body.scrollWidth, docH: document.documentElement.scrollHeight }));
  assert.ok(m.docW <= m.innerWidth + 1, `${label}: documentElement 不得横向溢出 ${JSON.stringify(m)}`);
  assert.ok(m.bodyW <= m.innerWidth + 1, `${label}: body 不得横向溢出 ${JSON.stringify(m)}`);
}
async function assertFocusToolbarInViewport(page, label) {
  const box = await toolbar(page).boundingBox();
  const vp = page.viewportSize();
  assert.ok(box && box.height >= 40, `${label}: 底部工具栏真实可见 ${JSON.stringify(box)}`);
  assert.ok(box.y >= -0.5 && box.y + box.height <= vp.height + 0.5, `${label}: 底部工具栏保持在视口底部可见 ${JSON.stringify({ box, vp })}`);
}

for (const view of VIEWPORTS) {
  const { tag, mode, viewport } = view;
  const tokens = mode === 'dark' ? darkTheme : lightTheme;
  const mutedRgb = hexToRgb(tokens.colors.foregroundMuted);
  await check(`${tag}: 主会话官方「问答」胶囊橙状态 + 单一极简列表（橙先蓝后倒序/单行/已处理收起展开/无内部 ID）+ 可读性零违规、零横向溢出`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      await seed(page, view, mainScenario());
      await pill(page).waitFor({ state: 'visible' });
      assert.equal((await pill(page).innerText()).trim(), '问答 · 3');
      assert.equal(await pill(page).getAttribute('aria-label'), '问答 · 3');
      assert.equal(await iconColor(page), rgb(tokens.colors.statusWarning), '有待选时胶囊图标取 statusWarning 橙');
      await assertNoHorizontalOverflow(page, `${tag} main`);
      let scan = await page.evaluate(scanReadability, { mutedRgb, roots: ['[data-testid="qa-v3-main"]'] });
      assert.ok(scan.scanned > 0 && scan.violations.length === 0, `${tag} main 可读性: ${JSON.stringify(scan)}`);
      await page.screenshot({ path: join(evidenceDir, `r145-${tag}-main-pill.png`) });

      await pill(page).click();
      await panel(page).waitFor({ state: 'visible' });
      const rows = panel(page).locator('[data-testid^="qa-inbox-row-"][role="button"]');
      assert.equal(await rows.count(), 3, '仅 3 条待处理可见，已处理默认收起');
      const order = await rows.evaluateAll(els => els.map(el => ({ id: el.getAttribute('data-testid'), text: el.innerText.trim(), dot: el.querySelector('[data-testid$="-dot"]') ? getComputedStyle(el.querySelector('[data-testid$="-dot"]')).backgroundColor : null })));
      assert.deepEqual(order.map(r => r.id), ['qa-inbox-row-qa-3', 'qa-inbox-row-qa-2', 'qa-inbox-row-qa-1'], '橙待选优先，其后蓝未读按 updatedAt 新→旧');
      assert.deepEqual(order.map(r => r.text), ['请选择发布窗口', '这份配置能否直接上线？', '回滚步骤还有哪些？'], '每行仅一个简短标题');
      assert.equal(order[0].dot, rgb(tokens.colors.statusWarning), '橙点 statusWarning');
      assert.equal(order[1].dot, rgb(tokens.colors.accent), '蓝点 accent');
      assert.equal(order[2].dot, rgb(tokens.colors.accent));
      const panelText = await panel(page).innerText();
      assert.ok(!panelText.includes('qa-3') && !panelText.includes('c-2'), '不显示内部 ID/角标');
      assert.ok(!panelText.includes('待我处理') && !panelText.includes('AI 回答') && !panelText.includes('待答'), '不显示旧双分区/状态角标');
      const rowTypography = await rows.first().evaluate(el => { const t = el.querySelector('span'); const cs = getComputedStyle(t); return { whiteSpace: cs.whiteSpace, lineClamp: cs.webkitLineClamp || cs.lineClamp || '', overflow: cs.overflowX, textOverflow: cs.textOverflow, height: t.getBoundingClientRect().height, lineHeight: cs.lineHeight }; });
      assert.ok(rowTypography.whiteSpace === 'nowrap' || rowTypography.lineClamp === '1' || rowTypography.lineClamp === '1px', `标题单行（nowrap 或 line-clamp:1）: ${JSON.stringify(rowTypography)}`);
      assert.equal(rowTypography.textOverflow, 'ellipsis', '超长标题省略号');
      assert.equal(rowTypography.overflow, 'hidden');
      const toggle = panel(page).locator('[data-testid="qa-inbox-processed-toggle"]');
      assert.equal((await toggle.innerText()).trim(), '已处理（最近 10 条）', '已处理入口文案');
      assert.equal(await panel(page).locator('[data-testid="qa-inbox-row-qa-4"]').count(), 0, '已处理默认收起');
      await toggle.click();
      assert.equal((await panel(page).locator('[data-testid="qa-inbox-row-qa-4"]').innerText()).trim(), '旧问题：端口应该怎么选？');
      assert.equal(await panel(page).locator('[data-testid="qa-inbox-row-qa-4"] [data-testid$="-dot"]').count(), 0, '已处理行无状态点');
      assert.equal(await panel(page).locator('[data-testid="qa-inbox-row-qa-4"]').getAttribute('role'), 'button');
      const shell = await page.locator('[data-testid="qa-v3-popover-shell"]').boundingBox();
      assert.ok(shell && shell.x >= -0.5 && shell.x + shell.width <= viewport.width + 0.5, `${tag}: 弹层不横向溢出视口 ${JSON.stringify(shell)}`);
      await assertNoHorizontalOverflow(page, `${tag} panel`);
      scan = await page.evaluate(scanReadability, { mutedRgb, roots: ['[data-testid="qa-v3-main"]', '[data-testid="qa-v3-popover-shell"]'] });
      assert.ok(scan.scanned > 0 && scan.violations.length === 0, `${tag} panel 可读性: ${JSON.stringify(scan)}`);
      await page.screenshot({ path: join(evidenceDir, `r145-${tag}-inbox-panel.png`) });
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} 首屏/列表零 console/page error: ${pageErrors.join('\n')}`);
  });

  await check(`${tag}: 专注页完整原文/真实 Markdown/图片缩略图+blob大图预览/Esc/追问失败 inline 脱敏/R161 Ctrl+Enter 追问成功原地顺切下一条不返回主会话`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      await seed(page, view, mainScenario());
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-2"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-round-t-long"]').waitFor({ state: 'visible' });
      const firstCalls = await page.evaluate(() => window.fixture.qaV3Calls.map(c => c.input));
      assert.ok(firstCalls.some(c => c.action === 'get_topic' && c.agentId === 'a1' && c.topicId === 'qa-2'), '点行经官方 openScreen 打开对应主题并 get_topic');
      const contentText = await page.locator('[data-testid="qa-focus-scroll"]').innerText();
      assert.ok(contentText.includes('请帮我核对这份发布配置是否可以直接上线：') && contentText.includes('USER_ORIGINAL_TAIL_R145'), '用户原文完整未改写（首尾均在）');
      const aiMarkers = { heading: contentText.includes('发布前核对结论'), first: contentText.includes('第 1 段核对：'), last: contentText.includes('END_OF_LONG_ORIGINAL_ANSWER_R145') };
      assert.ok(aiMarkers.heading && aiMarkers.first && aiMarkers.last, `AI 原文全文完整渲染（真实 Markdown 块级输出首尾均在）: ${JSON.stringify(aiMarkers)} len=${contentText.length} head=${contentText.slice(0, 180)} tail=${contentText.slice(-420)}`);
      assert.ok(contentText.includes('关键结论 12') && contentText.includes('SESSION_WORKBENCH_QA_V3_ORIGINAL_TEXT_12'), '长文最后段落完整无截断');
      assert.equal(await page.locator('[data-testid="qa-focus-card-c-2"]').count(), 0, '无待选时不渲染卡片');
      assert.equal(await page.locator('[data-testid="qa-focus-primary"]').count(), 0, '无待选时不出现提交主按钮');
      const toolbarText = (await toolbar(page).innerText()).replace(/\s+/g, ' ').trim();
      assert.ok(toolbarText.includes('已读') && toolbarText.includes('↑'), `底部单行 [✓已读][继续追问…↑]: ${toolbarText}`);
      await page.locator('[data-testid="qa-mark-read"]').waitFor({ state: 'visible' });
      assert.equal(await page.locator('[data-testid="qa-followup-input"]').isVisible(), true);
      assert.equal(await page.locator('[data-testid="qa-followup-send"]').isVisible(), true);
      assert.equal(await page.locator('[data-testid="qa-focus-screen"]').evaluate(el => getComputedStyle(el).backgroundColor), rgb(tokens.colors.surface0), '专注页根背景取 theme surface0');
      await assertFocusToolbarInViewport(page, tag);
      const scrollMetrics = await page.evaluate(() => { const sv = document.querySelector('[data-testid="qa-focus-scroll"]'); const content = sv.firstElementChild; return { clientW: sv.clientWidth, scrollW: sv.scrollWidth, contentClientW: content.clientWidth, contentScrollW: content.scrollWidth, clientH: sv.clientHeight, scrollH: sv.scrollHeight }; });
      assert.ok(scrollMetrics.contentScrollW <= scrollMetrics.contentClientW + 1, `${tag}: 长原文内部不得横向溢出 ${JSON.stringify(scrollMetrics)}`);
      assert.ok(scrollMetrics.scrollH > scrollMetrics.clientH, `${tag}: 长原文纵向滚动而非截断 ${JSON.stringify(scrollMetrics)}`);
      await assertNoHorizontalOverflow(page, `${tag} focus long`);
      const scan = await page.evaluate(scanReadability, { mutedRgb, roots: ['[data-testid="qa-v3-screen-host"]'] });
      assert.ok(scan.scanned > 0 && scan.violations.length === 0, `${tag} focus 长文可读性: ${JSON.stringify(scan)}`);
      await page.screenshot({ path: join(evidenceDir, `r145-${tag}-focus-long.png`) });

      // 本地图片懒加载缩略图：blob URL，真实解码
      const thumb = page.locator('[data-testid="qa-image-t-long-2"]');
      await thumb.waitFor({ state: 'visible' });
      const thumbInfo = await thumb.evaluate(el => { const img = el.querySelector('img'); return img ? { src: img.src, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight } : null; });
      assert.ok(thumbInfo && thumbInfo.src.startsWith('blob:'), `${tag}: 缩略图走 Blob URL ${JSON.stringify(thumbInfo)}`);
      assert.ok(thumbInfo.naturalWidth > 0 && thumbInfo.naturalHeight > 0, `${tag}: 缩略图真实解码 ${JSON.stringify(thumbInfo)}`);
      const imageCalls = await page.evaluate(() => window.fixture.qaImageCalls);
      assert.ok(imageCalls.some(c => c.turnId === 't-long' && c.block === 2 && c.variant === 'thumb' && c.agentId === 'a1' && c.topicId === 'qa-2'), '图片按位置 token 读取，不传路径');
      await thumb.scrollIntoViewIfNeeded();
      await thumb.click();
      const preview = page.locator('[data-testid="qa-image-preview"]');
      await preview.waitFor({ state: 'visible' });
      const previewInfo = await preview.locator('img').evaluate(img => ({ src: img.src, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, fit: getComputedStyle(img).objectFit }));
      assert.ok(previewInfo.src.startsWith('blob:') && previewInfo.naturalWidth > 0, `${tag}: 大图预览真实解码 ${JSON.stringify(previewInfo)}`);
      assert.equal(previewInfo.fit, 'contain', '大图 contain 完整展示');
      await page.screenshot({ path: join(evidenceDir, `r145-${tag}-image-preview.png`) });
      await page.keyboard.press('Escape');
      await preview.waitFor({ state: 'detached' });
      assert.equal(await focus(page).isVisible(), true, 'Esc 先关闭大图，仍留在专注页');

      // 追问失败：inline 脱敏错误，不跳转、不产生 openAgent
      const rawError = '追问发送失败：token=sk-live-secret-abcdef123456 C:\\Users\\Alice\\AppData\\secret.json alice@example.com';
      await page.evaluate(msg => window.fixture.failNextQaV3('follow_up', msg), rawError);
      const input = page.locator('[data-testid="qa-followup-input"]');
      await input.fill('请再补充回滚验证');
      await page.locator('[data-testid="qa-followup-send"]').click();
      const errBox = page.locator('[data-testid="qa-focus-error"]');
      await errBox.waitFor({ state: 'visible' });
      const errText = await errBox.innerText();
      assert.match(errText, /操作失败|发送失败/, `inline 错误可见: ${errText}`);
      for (const forbidden of ['sk-live-secret', 'abcdef123456', 'Alice', 'secret.json', 'alice@example.com']) assert.equal(errText.includes(forbidden), false, `错误脱敏不得包含 ${forbidden}: ${errText}`);
      assert.deepEqual(await page.evaluate(() => window.fixture.openAgentCalls), [], '追问失败不得自动返回主会话');
      assert.equal(await focus(page).isVisible(), true, '错误留在本页 inline');
      await assertNoHorizontalOverflow(page, `${tag} focus error`);

      // R161：Ctrl+Enter 成功 follow_up 清 qa-2 未读并离开活跃队列 → 专注页原地顺延到列表当前之后的 qa-1，不返回主会话、不写返回轻提示
      await input.fill('请把回滚步骤按顺序列给我');
      await input.press('Control+Enter');
      await page.locator('[data-testid="qa-round-t-short"]').waitFor({ state: 'visible' });
      const afterFollow = await page.evaluate(() => ({ calls: window.fixture.qaV3Calls.map(c => c.input), open: window.fixture.openAgentCalls, meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}') }));
      const followCall = afterFollow.calls.filter(c => c.action === 'follow_up').at(-1);
      assert.ok(followCall && followCall.topicId === 'qa-2' && followCall.text === '请把回滚步骤按顺序列给我', 'Ctrl+Enter 发出真实 follow_up RPC');
      assert.equal(afterFollow.meta['session-workbench-qa'].topics['qa-2'].unreadAssistant, false, '追问成功清除该主题未读');
      assert.equal(await focus(page).isVisible(), true, '仍有活跃条目时专注页保持打开');
      assert.equal(await page.locator('[data-testid="qa-v3-main"]').count(), 0, '自动顺切期间绝不闪现主会话');
      assert.deepEqual(afterFollow.open, [], '自动顺切不调用 navigation.openAgent');
      assert.equal(afterFollow.calls.filter(c => c.action === 'get_topic').at(-1).topicId, 'qa-1', '按列表顺序顺延到当前 qa-2 之后的 qa-1，并跳过刚完成条目与已处理历史');
      const scanFooter = await page.evaluate(scanReadability, { mutedRgb, roots: ['[data-testid="qa-v3-screen-host"]'] });
      assert.ok(scanFooter.scanned > 0 && scanFooter.violations.length === 0, `${tag} 顺切后专注页可读性: ${JSON.stringify(scanFooter)}`);
      await page.screenshot({ path: join(evidenceDir, `r145-${tag}-r161-auto-advance.png`) });
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} 专注页蓝主题链路零 console/page error: ${pageErrors.join('\n')}`);
  });

  await check(`${tag}: 待选自然衔接原文下且透明无外层卡片（R157 无背景/选项详情/展开按钮，说明自然多行零横溢）；[暂不处理][提交]；默认勾选+备注真实 submit_choice；R161 提交后原地顺切下一条蓝未读并逐条标已读后自动返回主会话，清零隐藏胶囊与可读性`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      await seed(page, view, mainScenario());
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-3"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-round-t-orange"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-2"]').waitFor({ state: 'visible' });
      // 原文在卡片上方（文档顺序与几何 y 均如此）
      const roundBox = await page.locator('[data-testid="qa-round-t-orange"]').boundingBox();
      const cardBox = await page.locator('[data-testid="qa-focus-card-c-2"]').boundingBox();
      assert.ok(roundBox && cardBox && roundBox.y + roundBox.height <= cardBox.y + 0.5, `卡片自然衔接在 AI 原文正下方: ${JSON.stringify({ roundBox, cardBox })}`);
      const cardStyle = await page.locator('[data-testid="qa-focus-card-c-2"]').evaluate(el => { const cs = getComputedStyle(el); return { bg: cs.backgroundColor, borderTop: cs.borderTopWidth }; });
      assert.ok(cardStyle.bg === 'rgba(0, 0, 0, 0)' || cardStyle.bg === 'transparent', `焦点卡片透明无外层底色: ${JSON.stringify(cardStyle)}`);
      assert.equal(cardStyle.borderTop, '0px', '焦点卡片无边框');
      // R157：彻底移除 R74/R120 背景/选项详情/展开按钮与历史回看；旧 detail 字段仍可解析但不再渲染。
      const pendingCardLocator = page.locator('[data-testid="qa-focus-card-c-2"]');
      assert.equal(await pendingCardLocator.locator('[data-testid="choice-background-detail"], [data-testid^="choice-detail-toggle-"], [data-testid^="choice-description-toggle-"], [data-testid="choice-history-option-review"]').count(), 0, 'R157 不再渲染任何背景/选项详情/说明展开/历史回看节点');
      const pendingText = await pendingCardLocator.innerText();
      for (const banned of ['▸ 查看背景与依据', '收起背景', '详情 ▸', '展开 ▸', '收起 ▾', '选项详情回看', 'LEGACY_CARD_DETAIL_SHOULD_NOT_RENDER_R157', 'LEGACY_ITEM_DETAIL_SHOULD_NOT_RENDER_R157']) {
        assert.ok(!pendingText.includes(banned), `R157 卡片不得出现旧详情/展开入口或旧 detail 文本: ${banned}`);
      }
      const descVisual = await pendingCardLocator.locator('[data-testid="choice-description-opt-a"]').evaluate(el => {
        const cs = getComputedStyle(el);
        return { whiteSpace: cs.whiteSpace, lineClamp: cs.webkitLineClamp, overflowWrap: cs.overflowWrap, wordBreak: cs.wordBreak, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, lineHeight: parseFloat(cs.lineHeight) || 0, text: el.innerText };
      });
      assert.ok(descVisual.text.includes('release_rollback_checkpoint_for_mobile_narrow_viewport_r157_should_wrap_without_overflow'), 'R157 选项 description 完整保留长说明与长标识符');
      assert.notEqual(descVisual.whiteSpace, 'nowrap', `R157 说明不再单行截断: ${JSON.stringify(descVisual)}`);
      assert.ok(descVisual.lineClamp === 'none' || descVisual.lineClamp === '' || descVisual.lineClamp === undefined, `R157 说明不得使用 line-clamp 截断: ${JSON.stringify(descVisual)}`);
      assert.ok(descVisual.scrollHeight > descVisual.lineHeight * 1.8 && descVisual.clientHeight >= descVisual.scrollHeight - 1, `R157 长说明自然多行且全文完整可见: ${JSON.stringify(descVisual)}`);
      assert.ok(descVisual.overflowWrap === 'anywhere' || descVisual.wordBreak === 'break-word', `R157 长标识符保留强制断词保护: ${JSON.stringify(descVisual)}`);
      assert.equal(await page.locator('[data-testid="qa-mark-read"]').count(), 0, '有待选时无已读按钮');
      assert.equal(await page.locator('[data-testid="qa-focus-followup-input"]').count(), 0, '有待选时无追问输入');
      const defer = page.locator('[data-testid="qa-focus-defer"]');
      const primary = page.locator('[data-testid="qa-focus-primary"]');
      assert.equal((await defer.innerText()).trim(), '暂不处理', '无显式 secondary 时次按钮文案');
      assert.equal((await primary.innerText()).trim(), '提交', '主按钮文案');
      await assertFocusToolbarInViewport(page, tag);
      // 默认勾选 opt-b 已选中；填写可选备注，提交携带默认选中+备注
      const boxState = await page.locator('[data-testid="choice-box-opt-b"]').evaluate(el => el.parentElement?.getAttribute('aria-checked'));
      assert.equal(boxState, 'true', '默认勾选 opt-b 在真实 DOM 为选中态');
      await page.locator('textarea[aria-label="补充说明"]').fill('希望周二上午发布');
      await assertNoHorizontalOverflow(page, `${tag} focus pending`);
      let scan = await page.evaluate(scanReadability, { mutedRgb, roots: ['[data-testid="qa-v3-screen-host"]'] });
      assert.ok(scan.scanned > 0 && scan.violations.length === 0, `${tag} 焦点待选页可读性: ${JSON.stringify(scan)}`);
      await page.screenshot({ path: join(evidenceDir, `r145-${tag}-focus-pending.png`) });
      if (tag === 'mobile-light') await pendingCardLocator.screenshot({ path: join(evidenceDir, 'r157-focus-card-390x844-mobile.png') });
      if (tag === 'desktop-light') await pendingCardLocator.screenshot({ path: join(evidenceDir, 'r157-focus-card-1280x900-desktop.png') });
      await primary.click();
      // R161：qa-3 最后一张卡提交完成、当前条目离队 → 专注页不关闭，原地顺切到下一条 qa-2（蓝未读）。
      await page.locator('[data-testid="qa-round-t-long"]').waitFor({ state: 'visible' });
      const afterSubmit = await page.evaluate(() => ({ subs: window.fixture.qaV3Submissions, calls: window.fixture.qaV3Calls.map(c => c.input), open: window.fixture.openAgentCalls, meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}') }));
      const sub = afterSubmit.subs.at(-1);
      assert.ok(sub, '真实 submit_choice 已提交');
      assert.equal(sub.topicId, 'qa-3'); assert.equal(sub.cardId, 'c-2'); assert.equal(sub.actionId, 'confirm');
      assert.deepEqual(sub.selectedIds, ['opt-b'], '提交携带默认勾选 opt-b');
      assert.equal(sub.note, '希望周二上午发布', '可选备注一并提交');
      const submitCall = afterSubmit.calls.filter(c => c.action === 'submit_choice').at(-1);
      assert.ok(submitCall && submitCall.expectedRevision === 1 && submitCall.topicId === 'qa-3');
      assert.equal(await focus(page).isVisible(), true, '提交后专注页保持打开');
      assert.equal(await page.locator('[data-testid="qa-v3-main"]').count(), 0, '顺切期间不闪现主会话');
      assert.deepEqual(afterSubmit.open, [], '仍有活跃条目时绝不调用 navigation.openAgent');
      assert.equal(afterSubmit.calls.filter(c => c.action === 'get_topic').at(-1).topicId, 'qa-2', '直接切换到下一条 qa-2 并加载其原文');
      const qaAfter = afterSubmit.meta['session-workbench-qa'];
      assert.equal(qaAfter.topics['qa-3'].awaiting, null, '阶段一原子清 QA awaiting');
      assert.ok(qaAfter.topics['qa-3'].settledAt > 0, '已提交主题 settled');
      assert.equal(qaAfter.review.pendingCount, 0); assert.equal(qaAfter.review.actionableCount, 2, '剩余 qa-2 与 qa-1 两条蓝未读');
      assert.deepEqual(afterSubmit.meta['session-workbench-choices'].cards['c-2'].submission.selectedIds, ['opt-b'], 'choices 卡记录真实提交');
      // 下一条 qa-2：已有未读长对话；✓ 已读成功 → 原地继续顺切到列表后续 qa-1。
      const longTextAfterSwitch = await page.locator('[data-testid="qa-focus-scroll"]').innerText();
      assert.ok(longTextAfterSwitch.includes('USER_ORIGINAL_TAIL_R145') && longTextAfterSwitch.includes('END_OF_LONG_ORIGINAL_ANSWER_R145'), '顺切后直接展示 qa-2 完整原文');
      await page.locator('[data-testid="qa-mark-read"]').click();
      await page.locator('[data-testid="qa-round-t-short"]').waitFor({ state: 'visible' });
      const afterReadQa2 = await page.evaluate(() => ({ calls: window.fixture.qaV3Calls.map(c => c.input), open: window.fixture.openAgentCalls, meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}') }));
      const readQa2Call = afterReadQa2.calls.filter(c => c.action === 'mark_read').at(-1);
      assert.ok(readQa2Call && readQa2Call.topicId === 'qa-2' && readQa2Call.expectedRevision === 1, 'qa-2 已读携带 topicId + expectedRevision');
      assert.equal(afterReadQa2.meta['session-workbench-qa'].topics['qa-2'].unreadAssistant, false, 'qa-2 已读落盘');
      assert.equal(await focus(page).isVisible(), true, '标已读后仍有 qa-1 活跃 → 专注页保持打开');
      assert.deepEqual(afterReadQa2.open, [], '顺切到 qa-1 之前绝不调用 openAgent');
      assert.equal(afterReadQa2.calls.filter(c => c.action === 'get_topic').at(-1).topicId, 'qa-1', '原地切换到 qa-1 并加载短对话');
      await page.locator('[data-testid="qa-round-t-short"]').waitFor({ state: 'visible' });
      const shortText = await page.locator('[data-testid="qa-focus-scroll"]').innerText();
      assert.ok(shortText.includes('回滚步骤还有哪些？') && shortText.includes('回滚分三步') && shortText.includes('先停写流量'), '短原文与 Markdown 加粗文本完整显示');
      // 最后一个活跃条目 qa-1 标已读 → activeCount===0 自动关闭专注页返回主会话。
      await page.locator('[data-testid="qa-mark-read"]').click();
      await page.locator('[data-testid="qa-v3-main"]').waitFor({ state: 'visible' });
      const afterRead = await page.evaluate(() => ({ calls: window.fixture.qaV3Calls.map(c => c.input), open: window.fixture.openAgentCalls, meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}') }));
      const readCall = afterRead.calls.filter(c => c.action === 'mark_read').at(-1);
      assert.ok(readCall && readCall.topicId === 'qa-1' && readCall.expectedRevision === 1, '已读携带 topicId + expectedRevision');
      assert.deepEqual(afterRead.open, [{ agentId: 'a1', serverId: 's1' }], '全部清零才调用一次 navigation.openAgent 返回主会话');
      assert.equal(afterRead.meta['session-workbench-qa'].review.actionableCount, 0, 'remaining 清零');
      assert.equal(await page.locator('[data-testid="qa-return-notice-next"]').count(), 0, '无待处理时轻提示自动消失');
      // R158：待确认与未读全部清零、仅剩已处理历史时，问答胶囊必须自动消失（不在 DOM 中），不再常驻灰色「问答」
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="qa-v3-pills"] button').length === 0);
      assert.equal(await page.locator('[data-testid="qa-v3-pills"] button').count(), 0, '仅剩历史已处理时问答胶囊彻底消失');
      assert.equal(await page.locator('[data-testid="qa-v3-pills"] [aria-label="问答"], [data-testid="qa-v3-pills"] [aria-label^="问答 ·"]').count(), 0, 'DOM 中不得残留灰色/任何问答胶囊');
      await assertNoHorizontalOverflow(page, `${tag} main final`);
      scan = await page.evaluate(scanReadability, { mutedRgb, roots: ['[data-testid="qa-v3-main"]'] });
      assert.ok(scan.scanned > 0 && scan.violations.length === 0, `${tag} 结束主会话可读性: ${JSON.stringify(scan)}`);
      await page.screenshot({ path: join(evidenceDir, `r145-${tag}-main-history-hidden.png`) });
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} 待选提交/已读闭环零 console/page error: ${pageErrors.join('\n')}`);
  });

  await check(`${tag}: R156 显式携带 defer secondary 占位仍为本地「暂不处理」= 本地暂缓返回（0 次 submit_choice、不消耗卡片、不写 metadata、不发消息、不产生轻提示、胶囊仍橙色）`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      await seed(page, view, deferScenario());
      await pill(page).waitFor({ state: 'visible' });
      assert.equal((await pill(page).innerText()).trim(), '问答 · 1');
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-9"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-9"]').waitFor({ state: 'visible' });
      const defer = page.locator('[data-testid="qa-focus-defer"]');
      assert.equal((await defer.innerText()).trim(), '暂不处理');
      const before = await page.evaluate(() => ({ meta: localStorage.getItem('choices.test.meta.a1'), calls: window.fixture.qaV3Calls.length, open: window.fixture.openAgentCalls.length }));
      await defer.click();
      await page.locator('[data-testid="qa-v3-main"]').waitFor({ state: 'visible' });
      const after = await page.evaluate(() => ({ meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'), calls: window.fixture.qaV3Calls.slice(), open: window.fixture.openAgentCalls.slice() }));
      assert.equal(after.calls.filter(c => c.input.action === 'submit_choice').length, 0, '暂不处理绝不调用 submit_choice');
      assert.equal(after.calls.length, before.calls, '暂不处理不产生任何新 RPC');
      assert.deepEqual(after.meta['session-workbench-qa'].topics['qa-9'].awaiting, JSON.parse(before.meta)['session-workbench-qa'].topics['qa-9'].awaiting, '橙待选保持原样');
      assert.equal(after.meta['session-workbench-choices'].cards['c-9'].submission, null, 'choices 卡保持未提交');
      assert.equal(after.open.length, before.open + 1, '仅本地 navigation.openAgent 返回');
      assert.deepEqual(after.open.at(-1), { agentId: 'a1', serverId: 's1' });
      assert.equal(await page.locator('[data-testid="qa-return-notice-next"]').count(), 0, '本地暂缓不产生轻提示');
      assert.equal((await pill(page).innerText()).trim(), '问答 · 1', '橙待选仍在胶囊计数中');
      assert.equal(await iconColor(page), rgb(tokens.colors.statusWarning), '暂缓返回后橙待选胶囊图标仍为 statusWarning 橙');
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-9"]').waitFor({ state: 'visible' });
      assert.equal((await panel(page).locator('[data-testid="qa-inbox-row-qa-9"]').innerText()).trim(), '这份变更要不要暂缓处理？', '未消耗卡片，待处理列表仍保留该事项');
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} 暂不处理零 console/page error: ${pageErrors.join('\n')}`);
  });

  if (tag === 'desktop-light' || tag === 'mobile-dark') {
    await check(`${tag}: 旧 R50 行动卡显式 secondary 保留语义——「今天不发」沿用标签并提交 skip_today（非提交动作不要求勾选）`, async () => {
      const pageErrors = [];
      const { context, page } = await openClient(view, pageErrors);
      try {
        await seed(page, view, secondaryScenario());
        await pill(page).waitFor({ state: 'visible' });
        await pill(page).click();
        await panel(page).locator('[data-testid="qa-inbox-row-qa-8"]').click();
        await focus(page).waitFor({ state: 'visible' });
        await page.locator('[data-testid="qa-focus-card-c-8"]').waitFor({ state: 'visible' });
        const defer = page.locator('[data-testid="qa-focus-defer"]');
        assert.equal((await defer.innerText()).trim(), '今天不发', '显式 secondary 动作沿用其 label');
        await defer.click();
        await page.locator('[data-testid="qa-v3-main"]').waitFor({ state: 'visible' });
        const after = await page.evaluate(() => ({ subs: window.fixture.qaV3Submissions, calls: window.fixture.qaV3Calls.map(c => c.input), open: window.fixture.openAgentCalls }));
        const sub = after.subs.at(-1);
        assert.ok(sub && sub.topicId === 'qa-8' && sub.cardId === 'c-8' && sub.actionId === 'skip_today', '显式 secondary 经 submit_choice 提交原动作 skip_today');
        assert.deepEqual(sub.selectedIds, [], '非提交动作不携带选项');
        assert.deepEqual(after.open.at(-1), { agentId: 'a1', serverId: 's1' });
        assert.equal(await page.locator('[data-testid="qa-return-notice-next"]').count(), 0, '无剩余待处理无轻提示');
        await context.close();
      } catch (error) {
        await context.close();
        throw error;
      }
      assert.deepEqual(pageErrors, [], `${tag} 显式 secondary 零 console/page error: ${pageErrors.join('\n')}`);
    });
  }

  await check(`${tag}: D5 追问草稿持有稳定 clientRequestId，响应丢失后重试幂等不重复发送（R161：在已处理历史回看条目上验证，失败留页重试成功只正常返回主会话不误顺切）`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      await seed(page, view, mainScenario());
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-processed-toggle"]').click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-4"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-round-t-history"]').waitFor({ state: 'visible' });
      const input = page.locator('[data-testid="qa-followup-input"]');
      await input.fill('请确认幂等重试不会重复发送');
      await page.evaluate(() => window.fixture.dropNextQaV3Response('follow_up'));
      await page.locator('[data-testid="qa-followup-send"]').click();
      await page.locator('[data-testid="qa-focus-error"]').waitFor({ state: 'visible' });
      const first = await page.evaluate(() => ({ sends: window.fixture.qaV3FollowSends.slice(), calls: window.fixture.qaV3Calls.map(c => c.input).filter(c => c.action === 'follow_up'), open: window.fixture.openAgentCalls.length }));
      assert.equal(first.sends.length, 1, '丢失响应前服务端已真实发送一次');
      assert.equal(first.calls.length, 1);
      assert.equal(typeof first.calls[0].clientRequestId, 'string');
      assert.ok(first.calls[0].clientRequestId.length >= 8, '追问 RPC 必须携带稳定 clientRequestId');
      assert.equal(await input.inputValue(), '请确认幂等重试不会重复发送', '失败后草稿保留');
      assert.equal(await focus(page).isVisible(), true, '响应丢失留在专注页可重试');
      assert.equal(first.open, 0, '历史条目追问失败不返回也不顺切');
      // 同一草稿直接重试：必须复用同一 clientRequestId，服务端幂等回放成功且不新增真实发送
      await page.locator('[data-testid="qa-followup-send"]').click();
      await page.locator('[data-testid="qa-v3-main"]').waitFor({ state: 'visible' });
      const after = await page.evaluate(() => ({ sends: window.fixture.qaV3FollowSends.slice(), calls: window.fixture.qaV3Calls.map(c => c.input).filter(c => c.action === 'follow_up'), open: window.fixture.openAgentCalls }));
      assert.equal(after.calls.length, 2, '重试确实再次调用 RPC');
      assert.equal(after.calls[1].clientRequestId, first.calls[0].clientRequestId, '同草稿重试 clientRequestId 稳定不变');
      assert.equal(after.sends.length, 1, '幂等重试不得产生第二次真实发送');
      assert.equal(after.sends[0].messageId, `session-workbench:qa:follow:qa-4:${first.calls[0].clientRequestId}`);
      assert.deepEqual(after.open, [{ agentId: 'a1', serverId: 's1' }], '历史条目追问成功只正常返回主会话一次，不额外跳向活跃条目');
      assert.equal((await page.locator('[data-testid="qa-return-notice-next"]').innerText()).trim(), '还有 3 条待查看 · 看下一条', '回看历史返回主会话时轻提示仍如实显示剩余 3 条活跃');

      // R145-r3 D5 修复引入双保险：响应丢失后把草稿编辑为非空新正文 B，必须生成全新 clientRequestId，真实送达 B 且 messageId 与 A 不同。
      await seed(page, view, mainScenario());
      await page.waitForFunction(() => document.querySelector('[data-testid="qa-v3-pills"] button'));
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-processed-toggle"]').click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-4"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-round-t-history"]').waitFor({ state: 'visible' });
      const editInput = page.locator('[data-testid="qa-followup-input"]');
      await editInput.fill('追问正文 A：原始问题');
      await page.evaluate(() => window.fixture.dropNextQaV3Response('follow_up'));
      await page.locator('[data-testid="qa-followup-send"]').click();
      await page.locator('[data-testid="qa-focus-error"]').waitFor({ state: 'visible' });
      const lostA = await page.evaluate(() => ({ sends: window.fixture.qaV3FollowSends.slice(), calls: window.fixture.qaV3Calls.map(c => c.input).filter(c => c.action === 'follow_up') }));
      assert.equal(lostA.sends.length, 1, 'A 在响应丢失前已真实送达一次');
      assert.equal(lostA.sends[0].text, '追问正文 A：原始问题');
      const idA = lostA.calls[0].clientRequestId;
      const msgA = lostA.sends[0].messageId;
      // 用户把失败草稿编辑为非空新正文 B
      await editInput.fill('追问正文 B：编辑后的非空新追问');
      await page.locator('[data-testid="qa-followup-send"]').click();
      await page.locator('[data-testid="qa-v3-main"]').waitFor({ state: 'visible' });
      const sentB = await page.evaluate(() => ({ sends: window.fixture.qaV3FollowSends.slice(), calls: window.fixture.qaV3Calls.map(c => c.input).filter(c => c.action === 'follow_up'), open: window.fixture.openAgentCalls }));
      assert.equal(sentB.calls.length, 2, '编辑 B 后再次发起 RPC');
      assert.notEqual(sentB.calls[1].clientRequestId, idA, '草稿正文变化必须立即换新 clientRequestId');
      assert.equal(sentB.sends.length, 2, 'A 与 B 各自真实送达一次');
      assert.equal(sentB.sends[1].text, '追问正文 B：编辑后的非空新追问', 'B 原文不得被静默吞掉');
      assert.equal(sentB.sends[1].clientRequestId, sentB.calls[1].clientRequestId);
      assert.notEqual(sentB.sends[1].messageId, msgA, 'B 的确定性 messageId 必须与 A 不同');
      assert.equal(sentB.sends[1].messageId, `session-workbench:qa:follow:qa-4:${sentB.calls[1].clientRequestId}`);
      assert.deepEqual(sentB.open, [{ agentId: 'a1', serverId: 's1' }]);
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} D5 零 console/page error: ${pageErrors.join('\n')}`);
  });

  await check(`${tag}: D6 存量 choices / qa-answers 单独存在（无 QA v3 键）仍点亮胶囊并可在专注页完成暂缓/提交/标已读`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      // ---- 存量 session-workbench-choices 单独存在 ----
      await page.evaluate(({ input, mode }) => {
        const fixture = window.fixture;
        fixture.resetUiHost?.();
        fixture.resetQaV3?.();
        fixture.setTheme(mode);
        localStorage.removeItem('choices.test.meta.a1');
        fixture.seedCards('a1', [{ input, opts: { cardId: 'c-legacy' } }]);
      }, { input: legacyChoicesInput(), mode: view.mode });
      await page.waitForFunction(() => document.querySelector('[data-testid="qa-v3-pills"] button'));
      assert.equal((await pill(page).innerText()).trim(), '问答 · 1', '仅存量 choices 待选也点亮「问答 · 1」');
      const legacyMeta = await page.evaluate(() => JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'));
      assert.equal(legacyMeta['session-workbench-qa'], undefined, '回归场景不得预置 QA v3 键');
      assert.ok(legacyMeta['session-workbench-choices'], '仅 choices 文档存在');
      await pill(page).click();
      const legacyRow = panel(page).locator('[data-testid="qa-inbox-row-legacy-choice-c-legacy"]');
      await legacyRow.waitFor({ state: 'visible' });
      assert.equal((await legacyRow.innerText()).trim(), '旧版待确认：请选择发布方式');
      await legacyRow.click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-legacy"]').waitFor({ state: 'visible' });
      assert.equal(await page.locator('[data-testid="qa-focus-primary"]').isVisible(), true);
      const defer = page.locator('[data-testid="qa-focus-defer"]');
      assert.equal((await defer.innerText()).trim(), '暂不处理');
      await defer.click();
      await page.locator('[data-testid="qa-v3-main"]').waitFor({ state: 'visible' });
      const afterDefer = await page.evaluate(() => ({ meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'), submitCalls: window.fixture.submitCalls.slice(), open: window.fixture.openAgentCalls.slice() }));
      assert.equal(afterDefer.submitCalls.filter(c => c.action === 'submit').length, 0, '存量卡暂不处理不提交');
      assert.equal(afterDefer.meta['session-workbench-choices'].cards['c-legacy'].submission, null);
      assert.equal(afterDefer.open.length, 1);
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-legacy-choice-c-legacy"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-card-c-legacy"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-focus-primary"]').click();
      await page.locator('[data-testid="qa-v3-main"]').waitFor({ state: 'visible' });
      const afterSubmit = await page.evaluate(() => ({ meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'), submitCalls: window.fixture.submitCalls.slice(), open: window.fixture.openAgentCalls.slice() }));
      const legacySubmit = afterSubmit.submitCalls.filter(c => c.action === 'submit').at(-1);
      assert.ok(legacySubmit && legacySubmit.cardId === 'c-legacy' && legacySubmit.actionId === 'ok', '存量卡经旧 choices 控制 RPC 真实提交');
      assert.deepEqual(legacySubmit.selectedIds, ['fast'], '携带默认勾选 fast');
      assert.ok(afterSubmit.meta['session-workbench-choices'].cards['c-legacy'].submission, '存量 choices 卡写入 submission');
      assert.equal(afterSubmit.meta['session-workbench-qa'], undefined, '存量兼容不伪造 QA v3 文档');
      assert.equal(afterSubmit.open.length, 2);
      assert.equal(await page.locator('[data-testid="qa-return-notice-next"]').count(), 0, '清零无轻提示');
      await page.waitForFunction(() => !document.querySelector('[data-testid="qa-v3-pills"] button'));

      // ---- 存量 session-workbench-qa-answers 未读单独存在 ----
      await page.evaluate(() => {
        const fixture = window.fixture;
        localStorage.removeItem('choices.test.meta.a1');
        fixture.seedQaAnswers('a1', [{ answerId: 'qa-1', question: '旧版问题：发布前要检查什么？', answer: '旧版回答原文：**先核对配置**，再灰度发布。', detail: '旧版依据详情', read: false }]);
      });
      await page.waitForFunction(() => document.querySelector('[data-testid="qa-v3-pills"] button'));
      assert.equal((await pill(page).innerText()).trim(), '问答 · 1', '仅存量 qa-answers 未读也点亮「问答 · 1」');
      const legacyMeta2 = await page.evaluate(() => JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'));
      assert.equal(legacyMeta2['session-workbench-qa'], undefined);
      await pill(page).click();
      const legacyAnswerRow = panel(page).locator('[data-testid="qa-inbox-row-legacy-answer-qa-1"]');
      await legacyAnswerRow.waitFor({ state: 'visible' });
      assert.equal((await legacyAnswerRow.innerText()).trim(), '旧版问题：发布前要检查什么？');
      await legacyAnswerRow.click();
      await focus(page).waitFor({ state: 'visible' });
      const legacyText = await page.locator('[data-testid="qa-focus-scroll"]').innerText();
      assert.ok(legacyText.includes('旧版问题：发布前要检查什么？') && legacyText.includes('先核对配置') && legacyText.includes('旧版依据详情'), '旧版问答原文/依据完整展示');
      await page.locator('[data-testid="qa-mark-read"]').click();
      await page.locator('[data-testid="qa-v3-main"]').waitFor({ state: 'visible' });
      const afterRead = await page.evaluate(() => ({ meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}'), qaCalls: window.fixture.qaCalls.slice(), open: window.fixture.openAgentCalls.slice() }));
      assert.ok(afterRead.qaCalls.some(c => c.action === 'mark_read' && c.answerId === 'qa-1'), '旧版问答已读走旧控制 RPC');
      assert.equal(Object.keys(afterRead.meta['session-workbench-qa-answers'].items ?? {}).length, 0, '旧版未读条目已标已读移除');
      assert.equal(afterRead.meta['session-workbench-qa'], undefined);
      assert.equal(afterRead.open.length, 3);
      await page.waitForFunction(() => !document.querySelector('[data-testid="qa-v3-pills"] button'));
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} D6 存量兼容零 console/page error: ${pageErrors.join('\n')}`);
  });

  if (tag === 'desktop-light' || tag === 'mobile-dark') {
    await check(`${tag}: D9 同回合 5 张成功卡全部可见于专注页（不截断到 4）`, async () => {
      const pageErrors = [];
      const { context, page } = await openClient(view, pageErrors);
      try {
        await seed(page, view, fiveCardsScenario());
        await page.waitForFunction(() => document.querySelector('[data-testid="qa-v3-pills"] button'));
        assert.equal((await pill(page).innerText()).trim(), '问答 · 1');
        await pill(page).click();
        await panel(page).locator('[data-testid="qa-inbox-row-qa-30"]').click();
        await focus(page).waitFor({ state: 'visible' });
        await page.locator('[data-testid="qa-focus-card-c-25"]').waitFor({ state: 'visible' });
        const cards = page.locator('[data-testid^="qa-focus-card-c-"]');
        assert.equal(await cards.count(), 5, '五张待选卡全部渲染');
        for (const id of ['c-21', 'c-22', 'c-23', 'c-24', 'c-25']) assert.equal(await page.locator(`[data-testid="qa-focus-card-${id}"]`).isVisible(), true, `${id} 可见`);
        // R161：提交首张后同一话题仍有 4 张待处理卡 → 绝不踢回主会话，原地展示下一张可交互卡 c-22。
        await page.locator('[data-testid="qa-focus-primary"]').click();
        await page.waitForFunction(() => !document.querySelector('[data-testid="qa-focus-card-c-21"]') && !!document.querySelector('[data-testid="qa-focus-card-c-22"]'));
        const afterFirst = await page.evaluate(() => ({ subs: window.fixture.qaV3Submissions.slice(), open: window.fixture.openAgentCalls.slice(), meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}') }));
        assert.equal(afterFirst.subs.at(-1).cardId, 'c-21');
        const qaAfterFirst = afterFirst.meta['session-workbench-qa'];
        assert.deepEqual(qaAfterFirst.topics['qa-30'].awaiting.cardIds, ['c-22', 'c-23', 'c-24', 'c-25'], '提交首张后保留其余四张');
        assert.equal(await focus(page).isVisible(), true, '单话题仍有多张待处理卡片时专注页保持打开');
        assert.equal(await page.locator('[data-testid="qa-v3-main"]').count(), 0, '单话题部分提交绝不回主会话');
        assert.deepEqual(afterFirst.open, [], '单话题部分提交不调用 navigation.openAgent');
        assert.equal(await page.locator('[data-testid="qa-focus-card-c-22"]').isVisible(), true, '下一张待处理卡 c-22 直接可交互展示');
        assert.equal(await page.locator('[data-testid="qa-round-t-five"]').isVisible(), true, '仍停留在原话题原文上下文');
        // 继续依次提交剩余四张：每次停留当前话题，只有最后一张完成 activeCount===0 才自动返回主会话并隐藏胶囊。
        for (const cardId of ['c-22', 'c-23', 'c-24', 'c-25']) {
          await page.locator('[data-testid="qa-focus-primary"]').click();
          const n = Number(cardId.split('-')[1]);
          if (n < 25) {
            const nextId = `c-${n + 1}`;
            await page.waitForFunction(([prevId, id]) => !document.querySelector(`[data-testid="qa-focus-card-${prevId}"]`) && !!document.querySelector(`[data-testid="qa-focus-card-${id}"]`), [cardId, nextId]);
            const mid = await page.evaluate(() => ({ subs: window.fixture.qaV3Submissions.slice(), open: window.fixture.openAgentCalls.slice() }));
            assert.equal(mid.subs.at(-1).cardId, cardId, `${cardId} 已提交`);
            assert.deepEqual(mid.open, [], `${cardId} 提交后仍有待处理卡，不回主会话`);
            assert.equal(await focus(page).isVisible(), true, `${cardId} 提交后专注页保持打开`);
            assert.equal(await page.locator(`[data-testid="qa-focus-card-${nextId}"]`).isVisible(), true, `${nextId} 直接展示`);
          } else {
            await page.locator('[data-testid="qa-v3-main"]').waitFor({ state: 'visible' });
            const done = await page.evaluate(() => ({ subs: window.fixture.qaV3Submissions.slice(), open: window.fixture.openAgentCalls.slice(), meta: JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}') }));
            assert.deepEqual(done.subs.map(s => s.cardId), ['c-21', 'c-22', 'c-23', 'c-24', 'c-25'], '五张卡依次真实提交无遗漏');
            assert.deepEqual(done.open, [{ agentId: 'a1', serverId: 's1' }], '全部提交清零才返回主会话一次');
            assert.equal(done.meta['session-workbench-qa'].topics['qa-30'].awaiting, null, '五张全部提交后 awaiting 清空');
            assert.equal(done.meta['session-workbench-qa'].review.actionableCount, 0, '活跃清零');
            await page.waitForFunction(() => document.querySelectorAll('[data-testid="qa-v3-pills"] button').length === 0);
            assert.equal(await page.locator('[data-testid="qa-return-notice-next"]').count(), 0, '清零无轻提示');
          }
        }
        await context.close();
      } catch (error) {
        await context.close();
        throw error;
      }
      assert.deepEqual(pageErrors, [], `${tag} D9 零 console/page error: ${pageErrors.join('\n')}`);
    });

    await check(`${tag}: D10 十六张图全量加载后点开第 1/8/9/16 张大图预览均正常（活跃 Blob URL 严禁被淘汰撤销）`, async () => {
      const pageErrors = [];
      const { context, page } = await openClient(view, pageErrors);
      try {
        await seed(page, view, sixteenImagesScenario());
        await pill(page).click();
        await panel(page).locator('[data-testid="qa-inbox-row-qa-20"]').click();
        await focus(page).waitFor({ state: 'visible' });
        // 同一回合前两块是 user/assistant 文本，图片位于 block 索引 2..17。
        const last = page.locator('[data-testid="qa-image-t-imgs-17"]');
        await last.waitFor({ state: 'visible' });
        const ids = [2, 9, 10, 17];
        const thumbInfos = [];
        for (const idx of ids) {
          const loc = page.locator(`[data-testid="qa-image-t-imgs-${idx}"]`);
          await loc.waitFor({ state: 'visible' });
          const info = await loc.evaluate(el => { const img = el.querySelector('img'); return img ? { src: img.src, w: img.naturalWidth, complete: img.complete } : null; });
          assert.ok(info && info.src.startsWith('blob:') && info.w > 0, `block ${idx} 缩略图 Blob URL 仍存活并已解码: ${JSON.stringify(info)}`);
          thumbInfos.push(info);
          await loc.scrollIntoViewIfNeeded();
          await loc.click();
          const preview = page.locator('[data-testid="qa-image-preview"]');
          await preview.waitFor({ state: 'visible' });
          await page.waitForFunction(() => { const img = document.querySelector('[data-testid="qa-image-preview"] img'); return !!img && img.complete && img.naturalWidth > 0; }, null, { timeout: 4000 }).catch(() => {});
          const pinfo = await preview.locator('img').evaluate(img => ({ src: img.src, w: img.naturalWidth, h: img.naturalHeight, complete: img.complete }));
          assert.ok(pinfo.src.startsWith('blob:') && pinfo.w > 0 && pinfo.h > 0, `block ${idx} 大图预览必须正常解码（URL 不得已被撤销）: ${JSON.stringify(pinfo)}`);
          await page.keyboard.press('Escape');
          await preview.waitFor({ state: 'detached' });
        }
        assert.equal(new Set(thumbInfos.map(i => i.src)).size, 4, '不同图片各自独立 Blob URL');
        assert.equal((await page.evaluate(() => window.fixture.qaImageCalls.length)), 16, '十六张图逐一按位置 token 懒加载');
        await context.close();
      } catch (error) {
        await context.close();
        throw error;
      }
      assert.deepEqual(pageErrors, [], `${tag} D10 零 console/page error: ${pageErrors.join('\n')}`);
    });
  }


  await check(`${tag}: R162 普通主聊零入栏后问答胶囊完全隐藏；mark_qa_topic 收录的真实问答按短标题出现并可读完整原文`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      await seed(page, view, mainScenario());
      await pill(page).waitFor({ state: 'visible' });
      // 服务端对普通传达/指令/纯回执直接 ignored：QA/choices/legacy 键均不存在（或全空），胶囊必须彻底隐藏。
      await page.evaluate(() => {
        window.fixture.setAgentMetadata('a1', {
          'session-workbench-qa': undefined,
          'session-workbench-choices': undefined,
          'session-workbench-qa-answers': undefined,
        });
      });
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="qa-v3-pills"] button').length === 0);
      assert.equal(await pill(page).count(), 0, '普通主聊零收口后不得残留问答胶囊');
      // 主聊真实提问经 mark_qa_topic 原子入栏后的结果：胶囊示未读，面板只列短标题，专注页完整原文。
      await seed(page, view, r162MarkedScenario());
      await pill(page).waitFor({ state: 'visible' });
      assert.equal((await pill(page).innerText()).trim(), '问答 · 1', '标记收录后仅此真实问答亮一条未读');
      await pill(page).click();
      const row = page.locator('[data-testid="qa-inbox-row-qa-40"]');
      await row.waitFor({ state: 'visible' });
      assert.ok((await row.innerText()).includes('Node 24 发布卡顿排查'), '面板显示精炼短标题');
      await assertNoHorizontalOverflow(page, `${tag} r162 panel`);
      await row.click();
      await focus(page).waitFor({ state: 'visible' });
      const screenText = await focus(page).innerText();
      assert.ok(screenText.includes('R162_USER_ORIGINAL_TAIL'), '专注页完整展示用户提问原文');
      assert.ok(screenText.includes('R162_MARKED_ANSWER_FULL_TAIL'), '专注页完整展示 AI 回答原文（非工具抄写正文）');
      await assertNoHorizontalOverflow(page, `${tag} r162 focus`);
      await page.screenshot({ path: join(evidenceDir, `r162-${tag}-marked-focus.png`) });
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} R162 零 console/page error: ${pageErrors.join('\n')}`);
  });

  await check(`${tag}: R166 用户气泡：真实多轮原文+卡片回执统一右对齐收窄气泡（88%/82%）、明暗专属底色+1px 边框+「我」标签；AI Markdown 保持全宽无框，零横溢零可读性违规`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      const palette = mode === 'dark' ? R166_USER_BUBBLE.dark : R166_USER_BUBBLE.light;
      const ratio = view.compact ? 0.88 : 0.82;
      const ratioLabel = view.compact ? '88%' : '82%';
      await page.evaluate(({ view, scenario }) => {
        const fixture = window.fixture;
        fixture.resetUiHost?.();
        fixture.resetQaV3?.();
        fixture.setTheme(view.mode);
        fixture.setLayout({ compact: view.compact, platform: view.compact ? 'ios' : 'web' });
        fixture.seedQaV3Raw('a1', scenario.metadata, scenario.rounds);
      }, { view: { mode, compact: view.compact }, scenario: r167RealScenario });
      await pill(page).waitFor({ state: 'visible' });
      await pill(page).click();
      await panel(page).locator('[data-testid="qa-inbox-row-qa-1"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-round-t-cpu-follow"]').waitFor({ state: 'visible' });
      const messages = page.locator('[data-testid="qa-user-message"]');
      const actions = page.locator('[data-testid="qa-user-action"]');
      assert.equal(await messages.count(), 2, 'CPU 话题应有两段用户文本气泡（首发 + 多段追问）');
      assert.equal(await actions.count(), 1, '卡片操作回执保留 qa-user-action 气泡');
      const bubbles = page.locator('[data-testid="qa-user-message"], [data-testid="qa-user-action"]');
      assert.equal(await bubbles.count(), 3, '两段用户文本 + 一条卡片操作回执共 3 个用户气泡');
      const styles = await bubbles.evaluateAll(els => els.map(el => {
        const cs = getComputedStyle(el);
        const label = el.querySelector('[data-testid="qa-user-label"]');
        const lcs = label ? getComputedStyle(label) : null;
        const lr = label ? label.getBoundingClientRect() : null;
        const pr = el.parentElement.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        return {
          testid: el.getAttribute('data-testid'),
          bg: cs.backgroundColor, borderTopWidth: cs.borderTopWidth, borderRightWidth: cs.borderRightWidth, borderBottomWidth: cs.borderBottomWidth, borderLeftWidth: cs.borderLeftWidth,
          borderTopColor: cs.borderTopColor, borderRightColor: cs.borderRightColor, borderBottomColor: cs.borderBottomColor, borderLeftColor: cs.borderLeftColor,
          borderTopLeftRadius: cs.borderTopLeftRadius, borderBottomRightRadius: cs.borderBottomRightRadius,
          paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom, paddingLeft: cs.paddingLeft, paddingRight: cs.paddingRight,
          maxWidth: cs.maxWidth, alignSelf: cs.alignSelf, width: r.width, parentWidth: pr.width, rightGap: pr.right - r.right,
          labelText: label ? label.textContent.trim() : null, labelFontSize: lcs ? lcs.fontSize : null, labelFontWeight: lcs ? lcs.fontWeight : null, labelColor: lcs ? lcs.color : null, labelHeight: lr ? lr.height : 0,
          text: el.innerText,
        };
      }));
      for (const s of styles) {
        const who = `${tag} ${s.testid}`;
        assert.equal(s.bg, rgb(palette.bg), `${who}: 用户气泡专属${mode === 'dark' ? '深灰蓝' : '浅蓝'}底色`);
        assert.equal(s.borderTopWidth, '1px', `${who}: 上边框 1px`);
        assert.equal(s.borderRightWidth, '1px', `${who}: 右边框 1px`);
        assert.equal(s.borderBottomWidth, '1px', `${who}: 下边框 1px`);
        assert.equal(s.borderLeftWidth, '1px', `${who}: 左边框 1px`);
        for (const side of ['Top', 'Right', 'Bottom', 'Left']) assert.equal(s[`border${side}Color`], rgb(palette.border), `${who}: ${side} 边框清晰主题色`);
        assert.equal(s.borderTopLeftRadius, '14px', `${who}: 气泡圆角 14px`);
        assert.equal(s.borderBottomRightRadius, '4px', `${who}: 右下小圆角 4px`);
        assert.equal(s.paddingTop, '10px', `${who}: 上下内边距 10px`);
        assert.equal(s.paddingBottom, '10px', `${who}: 上下内边距 10px`);
        assert.equal(s.paddingLeft, '12px', `${who}: 左右内边距 12px`);
        assert.equal(s.paddingRight, '12px', `${who}: 左右内边距 12px`);
        assert.equal(s.maxWidth, ratioLabel, `${who}: 紧凑/桌面最大宽度 ${ratioLabel}`);
        // Chromium 对新版 CSS Box Alignment 计算值可能把 flex-end 规范化为 flow-end；两者语义一致，并以真实 rightGap 断言右对齐。
        assert.ok(s.alignSelf === 'flex-end' || s.alignSelf === 'flow-end', `${who}: 用户气泡右对齐 alignSelf=${s.alignSelf}`);
        assert.ok(s.width <= s.parentWidth * ratio + 1.5, `${who}: 实际宽度受 ${ratioLabel} 收窄约束 width=${s.width} parent=${s.parentWidth}`);
        assert.ok(s.width < s.parentWidth - 4, `${who}: 不再是旧版全宽/近全宽淡块 width=${s.width} parent=${s.parentWidth}`);
        assert.ok(Math.abs(s.rightGap) <= 1.5, `${who}: 靠右对齐 gap=${s.rightGap}`);
        assert.equal(s.labelText, '我', `${who}: 顶部低调角色标签「我」`);
        assert.equal(s.labelFontSize, '11px', `${who}: 「我」标签 11px`);
        assert.equal(s.labelFontWeight, '600', `${who}: 「我」标签字重 600`);
        assert.equal(s.labelColor, rgb(palette.label), `${who}: 「我」标签与边框同色系低饱和文字`);
        assert.ok(s.labelHeight > 0, `${who}: 「我」标签真实可见`);
      }
      const actionText = await actions.first().innerText();
      assert.ok(actionText.includes('我') && actionText.includes('按会话进程实际占用') && actionText.includes('补充：以后都按这个口径'), `卡片操作回执以用户气泡展示真实选择与备注: ${actionText}`);
      const contentText = await page.locator('[data-testid="qa-focus-scroll"]').innerText();
      assert.ok(contentText.includes(r167RealScenario.askCpuUser), '首发用户原文完整');
      assert.ok(contentText.includes('如果同时开着两个会话，这个口径会分开算吗？') && contentText.includes('另外请把排查步骤按优先级列给我。'), '多段追问用户原文完整');
      assert.ok(contentText.includes('CPU 内存口径核对') && contentText.includes('排查建议') && contentText.includes('分开统计'), 'AI 回复 Markdown 完整渲染');
      assert.equal(contentText.includes('会话状态反馈在哪里查看'), false, 'R167：CPU 话题专注页不混入主聊「会话状态反馈」原文');
      // AI 回复块：全宽、透明无框、官方 Markdown 渲染，与收窄有框的用户气泡形成清晰对比。
      const aiBlocks = await page.locator('[data-testid^="qa-round-"]').evaluateAll(rounds => rounds.flatMap(round =>
        Array.from(round.children).filter(el => {
          const id = el.getAttribute('data-testid');
          return id !== 'qa-user-message' && id !== 'qa-user-action';
        }).map(el => {
          const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); const pr = el.parentElement.getBoundingClientRect();
          return { bg: cs.backgroundColor, borderTopWidth: cs.borderTopWidth, borderLeftWidth: cs.borderLeftWidth, width: r.width, parentWidth: pr.width, markdown: Boolean(el.querySelector('[data-markdown="true"]')), text: el.innerText };
        }),
      ));
      assert.equal(aiBlocks.length, 3, '三条 AI 回复块（首发核对、回执确认、追问排查建议）');
      for (const ai of aiBlocks) {
        assert.ok(ai.bg === 'rgba(0, 0, 0, 0)' || ai.bg === 'transparent', `AI 回复无底色: ${JSON.stringify(ai)}`);
        assert.equal(ai.borderTopWidth, '0px', 'AI 回复无边框');
        assert.equal(ai.borderLeftWidth, '0px', 'AI 回复无边框');
        assert.ok(ai.markdown && ai.text.trim().length > 0, `AI 回复走 Markdown: ${JSON.stringify(ai)}`);
        assert.ok(Math.abs(ai.width - ai.parentWidth) <= 1.5, `AI 回复保持全宽: ${JSON.stringify(ai)}`);
      }
      await assertFocusToolbarInViewport(page, `${tag} R166`);
      await assertNoHorizontalOverflow(page, `${tag} R166 focus`);
      const scrollMetrics = await page.evaluate(() => { const sv = document.querySelector('[data-testid="qa-focus-scroll"]'); const content = sv.firstElementChild; return { clientW: sv.clientWidth, scrollW: sv.scrollWidth, contentClientW: content.clientWidth, contentScrollW: content.scrollWidth }; });
      assert.ok(scrollMetrics.scrollW <= scrollMetrics.clientW + 1, `${tag} R166 滚动容器不得横向溢出: ${JSON.stringify(scrollMetrics)}`);
      assert.ok(scrollMetrics.contentScrollW <= scrollMetrics.contentClientW + 1, `${tag} R166 内容不得横向溢出: ${JSON.stringify(scrollMetrics)}`);
      const scan = await page.evaluate(scanReadability, { mutedRgb, roots: ['[data-testid="qa-v3-screen-host"]'] });
      assert.ok(scan.scanned > 0 && scan.violations.length === 0, `${tag} R166 用户气泡/「我」标签/AI Markdown 可读性零违规: ${JSON.stringify(scan)}`);
      await page.screenshot({ path: join(evidenceDir, `r166-r167-${tag}-focus-bubbles.png`) });
      if (tag === 'mobile-light') await page.screenshot({ path: join(r166EvidenceDir, 'r166-qa-focus-light-390.png') });
      if (tag === 'mobile-dark') await page.screenshot({ path: join(r166EvidenceDir, 'r166-qa-focus-dark-390.png') });
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} R166 用户气泡零 console/page error: ${pageErrors.join('\n')}`);
  });

  await check(`${tag}: R167 主聊严格按话题拆条真实引擎回放：3 分钟内「CPU 内存」与「会话状态反馈」独立 2 条、标题清晰、胶囊计数 2；卡片回执与专注页追问归并同条且新条目零混入`, async () => {
    const pageErrors = [];
    const { context, page } = await openClient(view, pageErrors);
    try {
      const seeded = await page.evaluate(({ view, scenario }) => {
        const fixture = window.fixture;
        fixture.resetUiHost?.();
        fixture.resetQaV3?.();
        fixture.setTheme(view.mode);
        fixture.setLayout({ compact: view.compact, platform: view.compact ? 'ios' : 'web' });
        fixture.seedQaV3Raw('a1', scenario.metadata, scenario.rounds);
        return JSON.parse(localStorage.getItem('choices.test.meta.a1') ?? '{}');
      }, { view: { mode, compact: view.compact }, scenario: r167RealScenario });
      await pill(page).waitFor({ state: 'visible' });
      assert.equal((await pill(page).innerText()).trim(), '问答 · 2', `${tag}: R167 两条独立问答条目的胶囊计数必须为 2`);
      assert.equal(await pill(page).getAttribute('aria-label'), '问答 · 2');
      assert.equal(await iconColor(page), rgb(tokens.colors.accent), '两条均为蓝未读时胶囊图标取 accent');
      await pill(page).click();
      await panel(page).waitFor({ state: 'visible' });
      const rows = panel(page).locator('[data-testid^="qa-inbox-row-"][role="button"]');
      assert.equal(await rows.count(), 2, '面板严格两条独立条目，不把会话状态塞进 CPU 内存');
      const rowInfo = await rows.evaluateAll(els => els.map(el => ({ id: el.getAttribute('data-testid'), text: el.innerText.trim() })));
      assert.deepEqual(rowInfo.map(r => r.id), ['qa-inbox-row-qa-2', 'qa-inbox-row-qa-1'], '两条蓝未读按 updatedAt 新→旧');
      assert.deepEqual(rowInfo.map(r => r.text), [r167RealScenario.statusUser, r167RealScenario.askCpuUser], '两条标题各自清晰：新话题「会话状态反馈在哪里查看？」独立成条，旧条保持 CPU 内存标题');
      const meta = seeded['session-workbench-qa'];
      assert.deepEqual(Object.keys(meta.topics).sort(), ['qa-1', 'qa-2'], '真实引擎 metadata 必须只有两条独立主题');
      assert.equal(meta.topics['qa-1'].title, r167RealScenario.askCpuUser);
      assert.equal(meta.topics['qa-2'].title, r167RealScenario.statusUser);
      assert.deepEqual(meta.topics['qa-1'].turnIds, ['t-cpu-ask', 't-cpu-receipt', 't-cpu-follow'], '同话题卡片回执 + 专注页追问两轮精准归并 qa-1');
      assert.deepEqual(meta.topics['qa-2'].turnIds, ['t-status-ask'], '新话题 qa-2 只含自己的会话状态反馈回合');
      assert.equal(meta.topics['qa-1'].turnCount, 3);
      assert.equal(meta.topics['qa-2'].turnCount, 1, '无关新话题绝不塞进旧条目累计 turnCount');
      assert.equal(meta.review.pendingCount, 0);
      assert.equal(meta.review.unreadCount, 2, '两条各自未读计数为 2');
      assert.equal(meta.review.actionableCount, 2);
      const roundsQa1 = r167RealScenario.rounds['qa-1'] ?? [];
      assert.equal(roundsQa1.length, 3, '真实归档渲染 qa-1 三轮（首发、卡片回执、专注页追问）');
      assert.ok(roundsQa1.some(r => r.blocks?.some(b => b.kind === 'user_action')), '同话题卡片回执作为 user_action 保留在 qa-1');
      assert.equal(JSON.stringify(roundsQa1).includes(r167RealScenario.statusUser), false, 'qa-1 原文不得混入新话题');
      await assertNoHorizontalOverflow(page, `${tag} R167 panel`);
      await page.screenshot({ path: join(evidenceDir, `r167-${tag}-inbox-two-topics.png`) });
      await panel(page).locator('[data-testid="qa-inbox-row-qa-2"]').click();
      await focus(page).waitFor({ state: 'visible' });
      await page.locator('[data-testid="qa-round-t-status-ask"]').waitFor({ state: 'visible' });
      const statusText = await page.locator('[data-testid="qa-focus-scroll"]').innerText();
      assert.ok(statusText.includes(r167RealScenario.statusUser) && statusText.includes('会话状态反馈') && statusText.includes('等待输入'), '新条目专注页展示会话状态反馈原文与 AI Markdown');
      assert.equal(statusText.includes('CPU 内存'), false, '新条目专注页绝不混入 CPU 内存旧原文');
      await assertNoHorizontalOverflow(page, `${tag} R167 new focus`);
      await context.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    assert.deepEqual(pageErrors, [], `${tag} R167 拆条零 console/page error: ${pageErrors.join('\n')}`);
  });
}

await browser.close();
await new Promise(resolve => server.close(resolve));

console.log(`\n[choices-r145-qa-browser] ${failures.length === 0 ? 'PASS' : 'FAIL'} ${count} checks passed, ${failures.length} failure(s), evidence: ${evidenceDir}`);
if (failures.length > 0) {
  console.error(JSON.stringify(failures.map(f => ({ name: f.name, message: f.message.slice(0, 600) })), null, 2));
  process.exit(1);
}
