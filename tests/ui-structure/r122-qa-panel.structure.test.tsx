import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { PendingChoicesPill, PendingChoicesPanel, registerChoicePill } from "../../client/choices/pending-choices";
import * as pendingChoicesModule from "../../client/choices/pending-choices";
import { ChoiceCardSurface } from "../../client/choices/choice-card";
import { CHOICES_METADATA_KEY } from "../../shared/choices";

/**
 * R122 UI 结构红/绿测试：分层胶囊四态 + 隐藏、官方 Markdown 渲染与详情折叠、
 * 双分区/单区、标已读/标未读/全部已读/移除 RPC、失败脱敏、最后待办提交后的自动切换/关闭。
 * 旧 v0.6.4 上不存在 QA 数据契约与双分区面板，断言逐条失败；实现后全部转绿。
 */
const QA_KEY = "session-workbench-qa-answers";
const QA_RPC = "session-workbench.qa-answers.control";

const lightTheme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "rgba(26, 26, 30, 0.063)",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { sm: 12, base: 14 },
} as any;
const darkTheme = {
  colors: { ...lightTheme.colors, surface0: "#181B1A", surface1: "#1E2120", surface2: "#272A29", foreground: "#fafafa", foregroundMuted: "#A1A5A4", statusWarning: "#c09664", statusDanger: "#d8847b" },
  fontSize: { ...lightTheme.fontSize },
} as any;
const wide = { compact: false, platform: "web" } as any;
const compact = { compact: true, platform: "ios" } as any;

beforeEach(() => { resetHarness(); (pendingChoicesModule as any).resetQaReadTombstonesForTests?.(); });

function pendingCard(cardId: string, patch: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    cardId, inputKey: `key-${cardId}`, title: `待确认 ${cardId}`, mode: "multi", allowNote: false,
    groups: [], items: [{ id: "opt-a", label: "选项 A", defaultChecked: true }],
    actions: [{ id: "send", label: "发送", kind: "primary", submitsSelections: true }],
    createdAt: now, expiresAt: now + 600_000, submission: null, resolved: null, ...patch,
  };
}
function choicesDoc(cards: Record<string, unknown>) {
  return { version: 1, agentId: "agent-a", nextSeq: Object.keys(cards).length + 1, archivedAt: null, updatedAt: Date.now(), cards };
}

interface QaDef {
  answerId?: string;
  question?: string;
  summary?: string;
  answer?: string;
  detail?: string;
  read?: boolean;
  readAt?: number | null;
  createdAt?: number;
  updatedAt?: number;
}
function qaDoc(defs: QaDef[], agentId = "agent-a") {
  const base = 1_800_000_000_000;
  const items: Record<string, any> = {};
  defs.forEach((def, index) => {
    const answerId = def.answerId ?? `qa-${index + 1}`;
    const createdAt = def.createdAt ?? base + index * 1000;
    const updatedAt = def.updatedAt ?? createdAt;
    const read = def.read === true;
    items[answerId] = {
      answerId,
      question: def.question ?? `问题 ${answerId}`,
      ...(def.summary !== undefined && def.summary.trim() ? { summary: def.summary.trim() } : {}),
      answer: def.answer ?? `回答 ${answerId}`,
      ...(def.detail !== undefined && def.detail.trim() ? { detail: def.detail.trim() } : {}),
      read,
      readAt: read ? (def.readAt ?? updatedAt) : null,
      createdAt,
      updatedAt,
    };
  });
  const seqOf = (id: string) => Number(/(\d+)$/.exec(id)?.[1] ?? 0);
  const order = Object.keys(items).sort((a, b) => (items[b].updatedAt - items[a].updatedAt) || (seqOf(b) - seqOf(a)));
  return { version: 1, agentId, seq: Math.max(0, ...Object.keys(items).map(seqOf)), order, items };
}

function setMetadata(metadata: Record<string, unknown>) {
  harness.clientState.agents = [{
    id: "agent-a", workspaceId: "ws", title: "t", status: "idle", backgroundWork: { count: 0 }, metadata,
  }] as any;
}
function setBoth(choicesCards: Record<string, unknown> | null, qa: ReturnType<typeof qaDoc> | null) {
  const metadata: Record<string, unknown> = {};
  if (choicesCards) metadata[CHOICES_METADATA_KEY] = choicesDoc(choicesCards);
  if (qa) metadata[QA_KEY] = qa;
  setMetadata(metadata);
}

const pillProps = (patch: Record<string, unknown> = {}) => ({
  agentId: "agent-a", workspaceId: "ws", theme: lightTheme, layout: wide,
  openPopover: vi.fn(), openScreen: vi.fn(), host: { id: "h", label: "H" }, ...patch,
});
const panelProps = (patch: Record<string, unknown> = {}) => ({
  ...pillProps(patch), close: vi.fn(),
});

const hostPills = (renderer: any): any[] => renderer.root.findAll((n: any) => n.type === "ComposerPill");
const nodesByTestId = (renderer: any, testID: string): any[] => renderer.root.findAll((n: any) => n.props?.testID === testID);
const firstByTestId = (renderer: any, testID: string): any => nodesByTestId(renderer, testID)[0];
const hasTestId = (renderer: any, testID: string): boolean => nodesByTestId(renderer, testID).length > 0;

function textOf(node: any): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  const children = node.children ?? node.props?.children ?? [];
  return textOf(children);
}
function textById(renderer: any, testID: string): string {
  // 同一 testID 会同时出现在自定义组件（PanelButton）与其宿主节点上；只取最深/宿主节点文本，避免重复拼接。
  const nodes = nodesByTestId(renderer, testID);
  const host = nodes.find((node: any) => typeof node.type === "string") ?? nodes[nodes.length - 1];
  return host ? textOf(host) : "";
}
function markdownNodes(renderer: any): any[] {
  return renderer.root.findAll((n: any) => n.type === "Markdown");
}
async function press(renderer: any, testID: string) {
  const nodes = renderer.root.findAll((n: any) => n.props?.testID === testID && typeof n.props?.onPress === "function");
  expect(nodes.length, `找不到可按压节点 ${testID}`).toBeGreaterThan(0);
  await act(async () => { await nodes[0].props.onPress(); });
}
async function renderIcon(icon: any, props: { size: number; color: string }) {
  const renderer = await renderStructure(h(icon, props));
  const tree = renderer.toJSON() as any;
  await unmountStructure(renderer);
  return tree;
}

async function renderPill(theme = lightTheme, layout = wide) {
  const renderer = await renderStructure(h(PendingChoicesPill, pillProps({ theme, layout })));
  const pills = hostPills(renderer);
  return { renderer, pill: pills[0], pills };
}

test("R122 胶囊分层四态 + 全零隐藏：问答 · N待答 · M新答 / 问答 · N待答 / 问答 · M新答 / 问答 / null，图标颜色按层取 statusWarning/accent/foregroundMuted", async () => {
  // 1) 待处理 + 未读新答：高亮橙
  setBoth({ "c-1": pendingCard("c-1") }, qaDoc([
    { answerId: "qa-1", read: false, updatedAt: 2000 },
    { answerId: "qa-2", read: true, updatedAt: 1000 },
  ]));
  {
    const { renderer, pill } = await renderPill();
    expect(pill.props.label).toBe("问答 · 1待答 · 1新答");
    const iconTree = await renderIcon(pill.props.icon, { size: 14, color: lightTheme.colors.foregroundMuted });
    expect(iconTree.props).toMatchObject({ name: "MessageSquareText", size: 14, color: lightTheme.colors.statusWarning });
    await unmountStructure(renderer);
  }
  // 2) 仅待处理（即使存在已读历史回答）：高亮橙
  setBoth({ "c-1": pendingCard("c-1") }, qaDoc([
    { answerId: "qa-1", read: true, updatedAt: 2000 },
    { answerId: "qa-2", read: true, updatedAt: 1000 },
  ]));
  {
    const { renderer, pill } = await renderPill();
    expect(pill.props.label).toBe("问答 · 1待答");
    expect((await renderIcon(pill.props.icon, { size: 14, color: "#000" })).props.color).toBe(lightTheme.colors.statusWarning);
    await unmountStructure(renderer);
  }
  // 3) 仅未读新答：柔和 accent
  setBoth(null, qaDoc([
    { answerId: "qa-1", read: false, updatedAt: 2000 },
    { answerId: "qa-2", read: false, updatedAt: 1000 },
  ]));
  {
    const { renderer, pill } = await renderPill();
    expect(pill.props.label).toBe("问答 · 2新答");
    expect(pill.props.title).toBeUndefined();
    expect(pill.props.style).toBeUndefined();
    expect((await renderIcon(pill.props.icon, { size: 14, color: "#000" })).props).toMatchObject({ name: "MessageSquareText", color: lightTheme.colors.accent });
    await unmountStructure(renderer);
  }
  // 4) 仅历史已读：安静常驻 foregroundMuted
  setBoth(null, qaDoc([
    { answerId: "qa-1", read: true, updatedAt: 2000 },
    { answerId: "qa-2", read: true, updatedAt: 1000 },
  ]));
  {
    const { renderer, pill } = await renderPill(darkTheme, compact);
    expect(pill.props.label).toBe("问答");
    expect((await renderIcon(pill.props.icon, { size: 14, color: "#000" })).props).toMatchObject({ name: "MessageSquareText", color: darkTheme.colors.foregroundMuted });
    await unmountStructure(renderer);
  }
  // 5) 待处理与历史回答均为 0：返回 null
  setBoth(null, null);
  {
    const renderer = await renderStructure(h(PendingChoicesPill, pillProps()));
    expect(renderer.toJSON()).toBeNull();
    expect(hostPills(renderer)).toHaveLength(0);
    await unmountStructure(renderer);
  }
  // 6) 错属 QA 文档 fail-closed 不点亮胶囊
  setBoth(null, qaDoc([{ answerId: "qa-1", read: false }], "other-agent"));
  {
    const renderer = await renderStructure(h(PendingChoicesPill, pillProps()));
    expect(renderer.toJSON()).toBeNull();
    await unmountStructure(renderer);
  }
});

test("R122 胶囊颜色 memo：同层计数变化图标组件引用稳定，状态层级切换（warning→accent→muted）才更新颜色组件", async () => {
  setBoth({ "c-1": pendingCard("c-1"), "c-2": pendingCard("c-2") }, qaDoc([{ answerId: "qa-1", read: true }]));
  const renderer = await renderStructure(h(PendingChoicesPill, pillProps()));
  const firstIcon = hostPills(renderer)[0].props.icon;
  expect(hostPills(renderer)[0].props.label).toBe("问答 · 2待答");
  await act(async () => { renderer.update(h(PendingChoicesPill, pillProps())); });
  expect(hostPills(renderer)[0].props.icon).toBe(firstIcon);
  setBoth({ "c-2": pendingCard("c-2") }, qaDoc([{ answerId: "qa-1", read: true }]));
  await act(async () => { renderer.update(h(PendingChoicesPill, pillProps())); });
  expect(hostPills(renderer)[0].props.label).toBe("问答 · 1待答");
  expect(hostPills(renderer)[0].props.icon).toBe(firstIcon);
  setBoth(null, qaDoc([{ answerId: "qa-1", read: false }]));
  await act(async () => { renderer.update(h(PendingChoicesPill, pillProps())); });
  expect(hostPills(renderer)[0].props.label).toBe("问答 · 1新答");
  const accentIcon = hostPills(renderer)[0].props.icon;
  expect(accentIcon).not.toBe(firstIcon);
  expect((await renderIcon(accentIcon, { size: 16, color: "#000" })).props).toMatchObject({ size: 16, color: lightTheme.colors.accent });
  await unmountStructure(renderer);
});

test("R122-U01 胶囊注册位保持不变 choices-pending、title 改为 问答、仍排在批注前第一位", async () => {
  const registrations: any[] = [];
  const stop = registerChoicePill({
    addComposerPillItem(item: any) { registrations.push(item); return () => {}; },
  } as any);
  expect(registrations).toHaveLength(1);
  expect(registrations[0].id).toBe("choices-pending");
  expect(registrations[0].title).toBe("问答");
  expect(typeof registrations[0].Component).toBe("function");
  stop();
});

test("R122-M01/M02/U21/U25 单条未读回答：默认展开并直接用官方 <Markdown> 渲染 answer；summary/未读强调/标已读按钮可见；detail 默认折叠、点击经 <Markdown> 渲染", async () => {
  const answer = "### 核心结论\n\n- **独立键**存储，避免污染。\n- 使用 `qa-1` 作为 ID。";
  const detail = "### 依据\n\n- choices 守卫只读 `session-workbench-choices`。";
  setBoth(null, qaDoc([{ answerId: "qa-1", question: "为什么独立存储？", summary: "独立键让两类状态互不污染。", answer, detail, read: false }]));
  harness.rpcImpls[QA_RPC] = async () => ({ ok: true, unreadCount: 0, totalCount: 1 });
  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  try {
    expect(textById(renderer, "choices-pending-title")).toBe("问答");
    expect(textById(renderer, "qa-panel-status")).toBe("1新答");
    expect(hasTestId(renderer, "qa-tab-pending")).toBe(false);
    expect(hasTestId(renderer, "qa-tab-answers")).toBe(false);
    expect(hasTestId(renderer, "qa-mark-all-read")).toBe(true);
    expect(textById(renderer, "qa-mark-all-read")).toBe("全部已读");
    expect(hasTestId(renderer, "qa-panel-close")).toBe(true);
    expect(textById(renderer, "qa-panel-close")).toBe("关闭");

    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
    expect(hasTestId(renderer, "qa-answer-unread-dot-qa-1")).toBe(true);
    expect(firstByTestId(renderer, "qa-answer-unread-dot-qa-1").props.style.backgroundColor).toBe(lightTheme.colors.accent);
    expect(textById(renderer, "qa-answer-unread-badge-qa-1")).toBe("未读");
    expect(textById(renderer, "qa-answer-summary-qa-1")).toBe("独立键让两类状态互不污染。");
    expect(textById(renderer, "qa-answer-toggle-qa-1")).toContain("为什么独立存储？");

    // 默认展开第 1 条：唯一 Markdown 是 answer，容器 minWidth:0、限宽。
    let md = markdownNodes(renderer);
    expect(md).toHaveLength(1);
    expect(md[0].props.children).toBe(answer);
    const body = firstByTestId(renderer, "qa-answer-body-qa-1");
    expect(body.props.style).toMatchObject({ minWidth: 0 });
    expect(body.props.style.maxWidth ?? "100%").toBe("100%");

    // detail 默认折叠：不存在依据 Markdown；开关可见；展开后第二处 Markdown 渲染 detail。
    expect(hasTestId(renderer, "qa-answer-detail-qa-1")).toBe(false);
    expect(textById(renderer, "qa-answer-detail-toggle-qa-1")).toBe("展开依据/详情");
    await press(renderer, "qa-answer-detail-toggle-qa-1");
    md = markdownNodes(renderer);
    expect(md).toHaveLength(2);
    expect(md[1].props.children).toBe(detail);
    expect(hasTestId(renderer, "qa-answer-detail-qa-1")).toBe(true);
    expect(textById(renderer, "qa-answer-detail-toggle-qa-1")).toBe("收起依据/详情");
    const detailToggle = renderer.root.findAll((n: any) => n.props?.testID === "qa-answer-detail-toggle-qa-1" && typeof n.props?.onPress === "function" && typeof n.type === "string")[0];
    expect(detailToggle.props.accessibilityState).toMatchObject({ expanded: true });

    // R127：唯一读态按钮「标已读」清晰可见（走 mark_read RPC，成功即移除）；彻底没有单独移除按钮。
    expect(textById(renderer, "qa-answer-mark-read-qa-1")).toBe("标已读");
    expect(hasTestId(renderer, "qa-answer-remove-qa-1")).toBe(false);
    expect(renderer.root.findAll((n: any) => typeof n.props?.testID === "string" && n.props.testID.startsWith("qa-answer-remove-"))).toHaveLength(0);
    expect(textById(renderer, "choices-pending-panel")).not.toContain("移除");
    await press(renderer, "qa-answer-mark-read-qa-1");
    expect(harness.rpcCalls.filter(call => call.name === QA_RPC)).toContainEqual({
      name: QA_RPC, input: { agentId: "agent-a", action: "mark_read", answerId: "qa-1" },
    });
  } finally {
    await unmountStructure(renderer);
  }
});

test("R122-U22/U23 无 summary/detail 的旧版已读单条残留：默认展开正文、无未读强调、无 detail 开关、仍显示全部已读按钮、唯一按钮为标已读，状态为共 N 条", async () => {
  setBoth(null, qaDoc([{ answerId: "qa-1", question: "只读回看", answer: "正文仅有 **重点**。", read: true, readAt: 1234 }]));
  const renderer = await renderStructure(h(PendingChoicesPanel, panelProps()));
  try {
    expect(textById(renderer, "choices-pending-title")).toBe("问答");
    expect(textById(renderer, "qa-panel-status")).toBe("共 1 条");
    // R127：只要 totalAnswers>0 就显示全部已读（旧 read:true 残留也绝不能卡死在列表里）。
    expect(hasTestId(renderer, "qa-mark-all-read")).toBe(true);
    expect(textById(renderer, "qa-mark-all-read")).toBe("全部已读");
    expect(markdownNodes(renderer)).toHaveLength(1);
    expect(markdownNodes(renderer)[0].props.children).toBe("正文仅有 **重点**。");
    expect(hasTestId(renderer, "qa-answer-summary-qa-1")).toBe(false);
    expect(hasTestId(renderer, "qa-answer-unread-dot-qa-1")).toBe(false);
    expect(hasTestId(renderer, "qa-answer-unread-badge-qa-1")).toBe(false);
    expect(hasTestId(renderer, "qa-answer-detail-toggle-qa-1")).toBe(false);
    // R127：旧残留也固定显示唯一「标已读」，不再出现「标未读」或单独移除按钮。
    expect(textById(renderer, "qa-answer-mark-read-qa-1")).toBe("标已读");
    expect(textById(renderer, "qa-answer-remove-qa-1")).toBe("");
    expect(renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "标未读")).toHaveLength(0);
    const toggle = renderer.root.findAll((n: any) => n.props?.testID === "qa-answer-toggle-qa-1" && typeof n.props?.onPress === "function")[0];
    expect(toggle.props.accessibilityState).toMatchObject({ expanded: true });
  } finally {
    await unmountStructure(renderer);
  }
});

test("R122-U20/U21 多条回答按 updatedAt 倒序；默认只展开第 1 条最新未读（无未读才最新 1 条），其余紧凑折叠，点击可展开/折叠", async () => {
  // 故意乱序传入：最新 qa-1 已读，qa-2 次新未读，qa-3 最老未读。
  setBoth(null, qaDoc([
    { answerId: "qa-3", question: "最老未读", answer: "回答 C", read: false, createdAt: 100, updatedAt: 100 },
    { answerId: "qa-1", question: "最新已读", answer: "回答 A", read: true, createdAt: 300, updatedAt: 300 },
    { answerId: "qa-2", question: "次新未读", answer: "回答 B", read: false, createdAt: 200, updatedAt: 200 },
  ]));
  const renderer = await renderStructure(h(PendingChoicesPanel, panelProps()));
  try {
    const toggles = renderer.root.findAll((n: any) => typeof n.props?.testID === "string" && n.props.testID.startsWith("qa-answer-toggle-") && typeof n.props?.onPress === "function");
    expect(toggles.map((n: any) => n.props.testID)).toEqual(["qa-answer-toggle-qa-1", "qa-answer-toggle-qa-2", "qa-answer-toggle-qa-3"]);
    // 默认仅展开最新未读 qa-2。
    let md = markdownNodes(renderer);
    expect(md).toHaveLength(1);
    expect(md[0].props.children).toBe("回答 B");
    expect(toggles[0].props.accessibilityState).toMatchObject({ expanded: false });
    expect(toggles[1].props.accessibilityState).toMatchObject({ expanded: true });
    expect(toggles[2].props.accessibilityState).toMatchObject({ expanded: false });

    // 点击 qa-1 展开（与已展开 qa-2 并存），再点 qa-2 折叠；已读/未读按钮仅展开态出现。
    await press(renderer, "qa-answer-toggle-qa-1");
    md = markdownNodes(renderer);
    expect(md.map((n: any) => n.props.children).sort()).toEqual(["回答 A", "回答 B"]);
    expect(hasTestId(renderer, "qa-answer-mark-read-qa-1")).toBe(true);
    expect(hasTestId(renderer, "qa-answer-mark-read-qa-2")).toBe(true);
    expect(hasTestId(renderer, "qa-answer-mark-read-qa-3")).toBe(false);
    await press(renderer, "qa-answer-toggle-qa-2");
    md = markdownNodes(renderer);
    expect(md).toHaveLength(1);
    expect(md[0].props.children).toBe("回答 A");

    // 全部已读时默认展开最新 1 条（qa-1）。
    await unmountStructure(renderer);
    setBoth(null, qaDoc([
      { answerId: "qa-1", question: "最新", answer: "回答 A", read: true, updatedAt: 300 },
      { answerId: "qa-2", question: "次新", answer: "回答 B", read: true, updatedAt: 200 },
    ]));
    const allRead = await renderStructure(h(PendingChoicesPanel, panelProps()));
    const only = markdownNodes(allRead);
    expect(only).toHaveLength(1);
    expect(only[0].props.children).toBe("回答 A");
    await unmountStructure(allRead);
  } catch (error) {
    await unmountStructure(renderer).catch(() => {});
    throw error;
  }
});

test("R122-U10/U11/U12 双分区：并存时显示紧凑分段 待我处理 (N) / AI 回答 (M) 且默认先展待处理；AI 标签有未读圆点；可一键切换互斥视图", async () => {
  setBoth({ "c-1": pendingCard("c-1") }, qaDoc([
    { answerId: "qa-1", question: "问答一", answer: "回答一", read: false, updatedAt: 2000 },
    { answerId: "qa-2", question: "问答二", answer: "回答二", read: true, updatedAt: 1000 },
  ]));
  harness.rpcImpls[QA_RPC] = async () => ({ ok: true, unreadCount: 0, totalCount: 2 });
  const renderer = await renderStructure(h(PendingChoicesPanel, panelProps()));
  try {
    expect(textById(renderer, "choices-pending-title")).toBe("问答");
    expect(textById(renderer, "qa-panel-status")).toBe("1待答 · 1新答");
    expect(textById(renderer, "qa-tab-pending")).toBe("待我处理 (1)");
    expect(textById(renderer, "qa-tab-answers")).toBe("AI 回答 (2)");
    expect(hasTestId(renderer, "qa-tab-answers-dot")).toBe(true);
    expect(hasTestId(renderer, "qa-mark-all-read")).toBe(true);

    const pendingTab = () => renderer.root.findAll((n: any) => n.props?.testID === "qa-tab-pending" && typeof n.props?.onPress === "function")[0];
    const answersTab = () => renderer.root.findAll((n: any) => n.props?.testID === "qa-tab-answers" && typeof n.props?.onPress === "function")[0];
    // 默认待处理置顶展开：保留真实 ChoiceCardSurface，不渲染回答长文。
    expect(pendingTab().props.accessibilityState).toMatchObject({ selected: true });
    expect(answersTab().props.accessibilityState).toMatchObject({ selected: false });
    expect(hasTestId(renderer, "choice-pending-card-c-1")).toBe(true);
    expect(markdownNodes(renderer)).toHaveLength(0);

    await press(renderer, "qa-tab-answers");
    expect(pendingTab().props.accessibilityState).toMatchObject({ selected: false });
    expect(answersTab().props.accessibilityState).toMatchObject({ selected: true });
    expect(hasTestId(renderer, "choice-pending-card-c-1")).toBe(false);
    expect(markdownNodes(renderer)).toHaveLength(1);
    expect(markdownNodes(renderer)[0].props.children).toBe("回答一");

    await press(renderer, "qa-tab-pending");
    expect(hasTestId(renderer, "choice-pending-card-c-1")).toBe(true);
    expect(markdownNodes(renderer)).toHaveLength(0);

    // 全部已读按钮走 QA RPC mark_all_read。
    await press(renderer, "qa-mark-all-read");
    expect(harness.rpcCalls.filter(call => call.name === QA_RPC)).toContainEqual({
      name: QA_RPC, input: { agentId: "agent-a", action: "mark_all_read" },
    });
  } finally {
    await unmountStructure(renderer);
  }
});

test("R122-U12/U26 双分区但仅旧版已读残留：仍有 待我处理 (N) / AI 回答 (M) 分段，无未读圆点、仍显示全部已读按钮；仅待处理单区时省掉标签", async () => {
  setBoth({ "c-1": pendingCard("c-1") }, qaDoc([{ answerId: "qa-1", read: true, updatedAt: 2000 }, { answerId: "qa-2", read: true, updatedAt: 1000 }]));
  {
    const renderer = await renderStructure(h(PendingChoicesPanel, panelProps()));
    try {
      expect(textById(renderer, "qa-tab-pending")).toBe("待我处理 (1)");
      expect(textById(renderer, "qa-tab-answers")).toBe("AI 回答 (2)");
      expect(hasTestId(renderer, "qa-tab-answers-dot")).toBe(false);
      // R127：旧版 read:true 残留仍有 totalAnswers=2，顶部必须显示「全部已读」供一键清空。
      expect(hasTestId(renderer, "qa-mark-all-read")).toBe(true);
      expect(textById(renderer, "qa-mark-all-read")).toBe("全部已读");
      expect(textById(renderer, "qa-panel-status")).toBe("1待答");
    } finally { await unmountStructure(renderer); }
  }
  setBoth({ "c-1": pendingCard("c-1") }, null);
  {
    const renderer = await renderStructure(h(PendingChoicesPanel, panelProps()));
    try {
      expect(hasTestId(renderer, "qa-tab-pending")).toBe(false);
      expect(hasTestId(renderer, "qa-tab-answers")).toBe(false);
      expect(hasTestId(renderer, "choice-pending-card-c-1")).toBe(true);
      expect(hasTestId(renderer, "qa-mark-all-read")).toBe(false);
      expect(textById(renderer, "qa-panel-status")).toBe("1待答");
    } finally { await unmountStructure(renderer); }
  }
});

test("R122-U24/U16 唯一标已读按钮走 mark_read RPC（无标未读/移除按钮）；失败展示脱敏错误且不锁死 UI，后续仍可重试", async () => {
  setBoth(null, qaDoc([{ answerId: "qa-1", question: "重试测试", answer: "回答正文", read: false }]));
  let calls = 0;
  harness.rpcImpls[QA_RPC] = async () => {
    calls += 1;
    throw new Error("boom token=abcdefghijklmnop alice@example.com C:\\Users\\Alice\\Private\\secret.json");
  };
  const renderer = await renderStructure(h(PendingChoicesPanel, panelProps()));
  try {
    await press(renderer, "qa-answer-mark-read-qa-1");
    expect(harness.rpcCalls.filter(call => call.name === QA_RPC)).toContainEqual({
      name: QA_RPC, input: { agentId: "agent-a", action: "mark_read", answerId: "qa-1" },
    });
    expect(hasTestId(renderer, "qa-panel-error")).toBe(true);
    const errorText = textById(renderer, "qa-panel-error");
    expect(errorText.length).toBeGreaterThan(0);
    for (const leaked of ["abcdefghijklmnop", "alice@example.com", "C:\\Users\\Alice", "secret.json"]) {
      expect(errorText).not.toContain(leaked);
    }
    // 失败后原回答仍在（未做破坏性乐观更新），按钮恢复可点并可重试。
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
    expect(markdownNodes(renderer)).toHaveLength(1);
    expect(textById(renderer, "qa-answer-mark-read-qa-1")).toBe("标已读");
    const before = calls;
    await press(renderer, "qa-answer-mark-read-qa-1");
    expect(calls).toBe(before + 1);
    // R127：旧版 read:true 残留也只有一个「标已读」按钮，点击仍固定发 mark_read；绝无标未读/remove 按钮或 RPC。
    await unmountStructure(renderer);
    setBoth(null, qaDoc([{ answerId: "qa-1", answer: "已读回答", read: true }]));
    const second = await renderStructure(h(PendingChoicesPanel, panelProps()));
    try {
      expect(textById(second, "qa-answer-mark-read-qa-1")).toBe("标已读");
      expect(hasTestId(second, "qa-answer-remove-qa-1")).toBe(false);
      expect(second.root.findAll((n: any) => n.props?.accessibilityLabel === "标未读" || n.props?.accessibilityLabel === "移除")).toHaveLength(0);
      await press(second, "qa-answer-mark-read-qa-1");
      const inputs = harness.rpcCalls.filter(call => call.name === QA_RPC).map(call => call.input);
      expect(inputs).toHaveLength(3);
      for (const input of inputs) expect(input).toEqual({ agentId: "agent-a", action: "mark_read", answerId: "qa-1" });
      expect(inputs.some(input => input.action === "mark_unread" || input.action === "remove")).toBe(false);
      expect(hasTestId(second, "qa-panel-error")).toBe(true);
    } finally { await unmountStructure(second); }
  } catch (error) {
    await unmountStructure(renderer).catch(() => {});
    throw error;
  }
});

test("R122-U14/U15 提交最后一张待确认卡：无任何 AI 回答时自动 close()；存在未读 AI 回答时保持打开并自动切到 AI 回答视图", async () => {
  // 无回答：沿用原 auto-close。
  setBoth({ "c-1": pendingCard("c-1") }, null);
  {
    const props = panelProps();
    const renderer = await renderStructure(h(PendingChoicesPanel, props));
    try {
      const surface = renderer.root.findAll((n: any) => n.type === ChoiceCardSurface)[0];
      expect(surface).toBeTruthy();
      await act(async () => { surface.props.onSubmitted("c-1"); });
      expect(props.close).toHaveBeenCalledTimes(1);
    } finally { await unmountStructure(renderer); }
  }
  // 有未读回答：不关闭，自动切到 AI 回答。
  setBoth({ "c-1": pendingCard("c-1") }, qaDoc([{ answerId: "qa-1", question: "回答还在", answer: "### 已沉淀\n\n- 不被进度顶走", read: false }]));
  {
    const props = panelProps();
    const renderer = await renderStructure(h(PendingChoicesPanel, props));
    try {
      expect(markdownNodes(renderer)).toHaveLength(0);
      const surface = renderer.root.findAll((n: any) => n.type === ChoiceCardSurface)[0];
      expect(surface).toBeTruthy();
      await act(async () => { surface.props.onSubmitted("c-1"); });
      expect(props.close).not.toHaveBeenCalled();
      const answersTab = renderer.root.findAll((n: any) => n.props?.testID === "qa-tab-answers" && typeof n.props?.onPress === "function")[0];
      expect(answersTab.props.accessibilityState).toMatchObject({ selected: true });
      expect(markdownNodes(renderer)).toHaveLength(1);
      expect(markdownNodes(renderer)[0].props.children).toBe("### 已沉淀\n\n- 不被进度顶走");
    } finally { await unmountStructure(renderer); }
  }
});

test("R122 自动关闭总闸：待处理与历史回答全为 0 时面板关闭；仅有历史已读回答时绝不误关", async () => {
  setBoth(null, qaDoc([{ answerId: "qa-1", read: true }]));
  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  await act(async () => { await Promise.resolve(); });
  expect(props.close).not.toHaveBeenCalled();
  expect(markdownNodes(renderer)).toHaveLength(1);
  await unmountStructure(renderer);

  setBoth(null, null);
  const emptyProps = panelProps();
  const empty = await renderStructure(h(PendingChoicesPanel, emptyProps));
  await act(async () => { await Promise.resolve(); });
  expect(emptyProps.close).toHaveBeenCalled();
  await unmountStructure(empty);
});
