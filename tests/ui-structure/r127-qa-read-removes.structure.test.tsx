import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { PendingChoicesPill, PendingChoicesPanel } from "../../client/choices/pending-choices";
import * as pendingChoicesModule from "../../client/choices/pending-choices";
import { CHOICES_METADATA_KEY } from "../../shared/choices";

/**
 * R127 UI 结构红/绿测试：问答卡「标已读即移除、取消单独移除按钮」。
 * 覆盖：完全删除移除按钮/onRemove/danger、唯一标已读按钮固定 mark_read、旧 read:true 残留同样标已读并直接移除、
 * 顶部 totalAnswers>0 即显示全部已读、多条移除回退展开下一条、最后一条自动切区/自动关闭隐藏胶囊、
 * 全部已读清空后的切区/关闭、结构化失败与 reject 失败脱敏不丢条目且可重试。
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
const wide = { compact: false, platform: "web" } as any;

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
function metadata(): Record<string, any> {
  return harness.clientState.agents[0].metadata as Record<string, any>;
}
function qaMeta(): any {
  return metadata()[QA_KEY];
}
function updateMetadata(patch: Record<string, unknown>) {
  harness.clientState.agents[0].metadata = { ...metadata(), ...patch };
}

type FailSpec = { kind: "reject" | "result"; message: string };
/**
 * 忠实新服务端契约的 UI 结构宿主持有状态替身：
 * mark_read/remove 同逻辑移除 items/order 并保留 seq；mark_all_read 清空全部（含旧 read:true 残留）保留 seq，空 items 零写；
 * mark_unread 仅作旧端兼容。可注入一次 reject 或结构化 {ok:false,error} 失败。
 */
function installQaHost() {
  let nextFail: FailSpec | null = null;
  const countOf = (items: Record<string, any>) => ({
    unreadCount: Object.values(items).filter(item => item && item.read !== true).length,
    totalCount: Object.keys(items).length,
  });
  harness.rpcImpls[QA_RPC] = async (input: any) => {
    if (nextFail) {
      const fail = nextFail;
      nextFail = null;
      if (fail.kind === "reject") throw new Error(fail.message);
      return { ok: false, error: fail.message };
    }
    const doc = qaMeta();
    if (!doc) {
      if (input.action === "mark_all_read") return { ok: true, unreadCount: 0, totalCount: 0 };
      throw new Error(`回答 ${input.answerId ?? ""} 不存在`);
    }
    if (input.action === "mark_all_read") {
      if (Object.keys(doc.items ?? {}).length === 0) return { ok: true, unreadCount: 0, totalCount: 0 };
      updateMetadata({ [QA_KEY]: { ...doc, items: {}, order: [] } });
      return { ok: true, unreadCount: 0, totalCount: 0 };
    }
    const answerId = input.answerId;
    const current = doc.items?.[answerId];
    if (!current) throw new Error(`回答 ${answerId} 不存在`);
    if (input.action === "mark_read" || input.action === "remove") {
      const items = { ...doc.items };
      delete items[answerId];
      const order = (doc.order ?? Object.keys(doc.items)).filter((id: string) => id !== answerId);
      updateMetadata({ [QA_KEY]: { ...doc, items, order } });
      return { ok: true, ...countOf(items), item: current };
    }
    if (input.action === "mark_unread") {
      if (current.read !== true) return { ok: true, ...countOf(doc.items) };
      const items = { ...doc.items, [answerId]: { ...current, read: false, readAt: null } };
      updateMetadata({ [QA_KEY]: { ...doc, items } });
      return { ok: true, ...countOf(items), item: items[answerId] };
    }
    throw new Error("unexpected qa action " + String(input.action));
  };
  return {
    failNext(fail: FailSpec) { nextFail = fail; },
  };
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
const allTestIds = (renderer: any): string[] => renderer.root
  .findAll((n: any) => typeof n.props?.testID === "string")
  .map((n: any) => n.props.testID);
const markdownNodes = (renderer: any): any[] => renderer.root.findAll((n: any) => n.type === "Markdown");
const markdownTexts = (renderer: any): string[] => markdownNodes(renderer).map((n: any) => n.props.children);

function textOf(node: any): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  const children = node.children ?? node.props?.children ?? [];
  return textOf(children);
}
function textById(renderer: any, testID: string): string {
  const nodes = nodesByTestId(renderer, testID);
  const host = nodes.find((node: any) => typeof node.type === "string") ?? nodes[nodes.length - 1];
  return host ? textOf(host) : "";
}
function rpcInputs(): any[] {
  return harness.rpcCalls.filter(call => call.name === QA_RPC).map(call => call.input);
}
let broadcastTick = 0;
/** 统一按压并冲刷异步 RPC/finally setState/effects。 */
async function press(renderer: any, testID: string) {
  const nodes = renderer.root.findAll((n: any) => n.props?.testID === testID && typeof n.props?.onPress === "function");
  expect(nodes.length, `找不到可按压节点 ${testID}`).toBeGreaterThan(0);
  await act(async () => {
    nodes[0].props.onPress();
    await Promise.resolve();
    await Promise.resolve();
  });
  // 结构测试替身的 useAgent 不做外部订阅：RPC 成功后按宿主广播语义强制重渲染（保留同一份 props/close spy），
  // 让 metadata 新值进入组件；真实浏览器由 localStorage/storage 事件或宿主广播驱动。
  const root = renderer.root.findAll((n: any) => n.type === PendingChoicesPanel)[0];
  if (root) {
    const originalProps = root.props;
    await act(async () => {
      broadcastTick += 1;
      renderer.update(h(PendingChoicesPanel, {
        ...originalProps,
        // 真实宿主每次 popover 渲染回调身份可变化；保留对原始 close spy 的转发，便于验证自动关闭。
        close: (...args: any[]) => (originalProps.close as any)?.(...args),
        __r127Broadcast: broadcastTick,
      }));
      await Promise.resolve();
    });
    await act(async () => {
      broadcastTick += 1;
      renderer.update(h(PendingChoicesPanel, {
        ...originalProps,
        close: (...args: any[]) => (originalProps.close as any)?.(...args),
        __r127Broadcast: broadcastTick,
      }));
      await Promise.resolve();
    });
  }
}
/** 只触发按压并冲刷微任务，不代替宿主广播重渲染（供测试自行模拟 metadata 更新后的宿主广播）。 */
async function clickOnly(renderer: any, testID: string) {
  const nodes = renderer.root.findAll((n: any) => n.props?.testID === testID && typeof n.props?.onPress === "function");
  expect(nodes.length, `找不到可按压节点 ${testID}`).toBeGreaterThan(0);
  await act(async () => {
    nodes[0].props.onPress();
    await Promise.resolve();
    await Promise.resolve();
  });
}
async function renderPill() {
  const renderer = await renderStructure(h(PendingChoicesPill, pillProps()));
  const pills = hostPills(renderer);
  return { renderer, pill: pills[0], pills };
}

// ---------------------------------------------------------------------------
// U01/U02/U03：按钮结构契约
// ---------------------------------------------------------------------------
test("R127-U01 彻底删除单独移除按钮：任意回答卡均无 qa-answer-remove-*、无 danger/移除文案；源码不再存在 onRemove prop/危险色移除按钮", async () => {
  installQaHost();
  setBoth(null, qaDoc([
    { answerId: "qa-1", answer: "回答一", read: false, createdAt: 1000, updatedAt: 1000 },
    { answerId: "qa-2", answer: "回答二", read: true, readAt: 1500, createdAt: 2000, updatedAt: 2000 },
    { answerId: "qa-3", answer: "回答三", read: false, createdAt: 3000, updatedAt: 3000 },
  ]));
  const renderer = await renderStructure(h(PendingChoicesPanel, panelProps()));
  try {
    // 三条全部展开，确认任意展开态回答卡都不存在单独移除按钮。
    await press(renderer, "qa-answer-toggle-qa-2");
    await press(renderer, "qa-answer-toggle-qa-1");
    expect(markdownTexts(renderer).sort()).toEqual(["回答一", "回答三", "回答二"].sort());
    for (const id of ["qa-1", "qa-2", "qa-3"]) {
      expect(hasTestId(renderer, `qa-answer-card-${id}`)).toBe(true);
      expect(textById(renderer, `qa-answer-mark-read-${id}`)).toBe("标已读");
    }
    expect(allTestIds(renderer).filter(id => id.startsWith("qa-answer-remove-"))).toEqual([]);
    expect(renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "移除")).toHaveLength(0);
    expect(textById(renderer, "choices-pending-panel")).not.toContain("移除");
  } finally {
    await unmountStructure(renderer);
  }
  // 源码级：卡片不再声明 onRemove/移除 testID/移除文案，PanelButton 不再有危险色分支。
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(resolve(here, "../../client/choices/pending-choices.tsx"), "utf8");
  expect(source).not.toContain("qa-answer-remove-");
  expect(source).not.toContain("onRemove");
  expect(source).not.toContain('label="移除"');
  expect(source).not.toMatch(/\bdanger\b/);
});

test("R127-U02 唯一标已读按钮：固定 testID/label 与 mark_read RPC；旧版残留 read:true 历史条同样显示标已读并直接移除，绝不出现标未读或 remove RPC", async () => {
  installQaHost();
  setBoth(null, qaDoc([
    { answerId: "qa-2", question: "较早未读", answer: "未读回答正文", read: false, createdAt: 1000, updatedAt: 1000 },
    { answerId: "qa-1", question: "旧版已读残留", answer: "旧已读回答正文", read: true, readAt: 1500, createdAt: 2000, updatedAt: 2000 },
  ]));
  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  try {
    // 默认展开最新未读 qa-2；展开旧版已读残留 qa-1 后两条都应显示唯一「标已读」。
    expect(markdownTexts(renderer)).toEqual(["未读回答正文"]);
    await press(renderer, "qa-answer-toggle-qa-1");
    expect(markdownTexts(renderer).sort()).toEqual(["未读回答正文", "旧已读回答正文"].sort());
    expect(hasTestId(renderer, "qa-answer-mark-read-qa-1")).toBe(true);
    expect(hasTestId(renderer, "qa-answer-mark-read-qa-2")).toBe(true);
    expect(textById(renderer, "qa-answer-mark-read-qa-1")).toBe("标已读");
    expect(textById(renderer, "qa-answer-mark-read-qa-2")).toBe("标已读");
    expect(renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "标未读")).toHaveLength(0);
    expect(textById(renderer, "choices-pending-panel")).not.toContain("标未读");
    expect(allTestIds(renderer).filter(id => id.startsWith("qa-answer-remove-"))).toEqual([]);

    // 点击旧版 read:true 条目的「标已读」：固定发 mark_read（绝不发 mark_unread/remove），并立即从列表移除。
    await press(renderer, "qa-answer-mark-read-qa-1");
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
    expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(true);
    expect(rpcInputs()).toEqual([{ agentId: "agent-a", action: "mark_read", answerId: "qa-1" }]);
    expect(props.close).not.toHaveBeenCalled();
    const doc = qaMeta();
    expect(Object.hasOwn(doc.items, "qa-1")).toBe(false);
    expect(Object.keys(doc.items)).toEqual(["qa-2"]);
    expect(doc.order).toEqual(["qa-2"]);
    expect(doc.seq).toBe(2);
    expect(markdownTexts(renderer)).toEqual(["未读回答正文"]);
  } finally {
    await unmountStructure(renderer);
  }
});

test("R127-U03 顶部全部已读按钮：只要 totalAnswers>0（含全为旧已读残留）即展示，点击固定发 mark_all_read；无回答时不展示", async () => {
  installQaHost();
  // 全部为旧版 read:true 残留：unreadCount=0 但 totalAnswers=2，顶部必须展示「全部已读」。
  setBoth(null, qaDoc([
    { answerId: "qa-1", read: true, readAt: 1500, updatedAt: 2000 },
    { answerId: "qa-2", read: true, readAt: 1200, updatedAt: 1000 },
  ]));
  const props = panelProps();
  const first = await renderStructure(h(PendingChoicesPanel, props));
  try {
    expect(textById(first, "qa-panel-status")).toBe("共 2 条");
    expect(hasTestId(first, "qa-mark-all-read")).toBe(true);
    expect(textById(first, "qa-mark-all-read")).toBe("全部已读");
    await press(first, "qa-mark-all-read");
    expect(rpcInputs()).toEqual([{ agentId: "agent-a", action: "mark_all_read" }]);
    expect(qaMeta()).toEqual({ version: 1, agentId: "agent-a", seq: 2, order: [], items: {} });
    expect(hasTestId(first, "qa-mark-all-read")).toBe(false);
    expect(allTestIds(first).filter(id => id.startsWith("qa-answer-card-"))).toEqual([]);
  } finally {
    await unmountStructure(first);
  }

  // 无任何 AI 回答（仅有待处理卡）时不展示。
  setBoth({ "c-1": pendingCard("c-1") }, null);
  const second = await renderStructure(h(PendingChoicesPanel, panelProps()));
  try {
    expect(hasTestId(second, "qa-mark-all-read")).toBe(false);
    expect(textById(second, "qa-panel-status")).toBe("1待答");
  } finally {
    await unmountStructure(second);
  }
});

// ---------------------------------------------------------------------------
// U04..U07：移除/清空后的展开回退、分区、自动关闭与胶囊隐藏
// ---------------------------------------------------------------------------
test("R127-U04 多条回答标已读立即移除：面板保持打开，唯一展开项被删后回退展开下一条最新回答（未读优先），其余条目与计数更新", async () => {
  // 用不自行改 metadata 的 RPC 桩 + 显式宿主广播重渲染，验证真实广播到达后组件的移除回退 effect。
  harness.rpcImpls[QA_RPC] = async () => ({ ok: true, unreadCount: 2, totalCount: 2 });
  setBoth(null, qaDoc([
    { answerId: "qa-1", question: "最旧旧版已读", answer: "回答 A", read: true, readAt: 900, createdAt: 1000, updatedAt: 1000 },
    { answerId: "qa-2", question: "次新未读", answer: "回答 B", read: false, createdAt: 2000, updatedAt: 2000 },
    { answerId: "qa-3", question: "最新未读", answer: "回答 C", read: false, createdAt: 3000, updatedAt: 3000 },
  ]));
  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  try {
    expect(textById(renderer, "qa-panel-status")).toBe("2新答");
    expect(markdownTexts(renderer)).toEqual(["回答 C"]);
    const toggle = (id: string) => renderer.root.findAll((n: any) => n.props?.testID === `qa-answer-toggle-${id}` && typeof n.props?.onPress === "function")[0];
    expect(toggle("qa-3").props.accessibilityState).toMatchObject({ expanded: true });

    const before = qaMeta();
    const nextItems = { ...before.items };
    delete nextItems["qa-3"];
    await clickOnly(renderer, "qa-answer-mark-read-qa-3");
    expect(rpcInputs()).toEqual([{ agentId: "agent-a", action: "mark_read", answerId: "qa-3" }]);
    // 服务端 mark_read 直接移除 qa-3 → 宿主广播新的 metadata → 面板收到新列表。
    updateMetadata({ [QA_KEY]: { ...before, items: nextItems, order: ["qa-2", "qa-1"] } });
    await act(async () => {
      renderer.update(h(PendingChoicesPanel, panelProps({ close: props.close })));
      await Promise.resolve();
    });
    // 被点条目立即消失，面板不关闭；其余条目仍在。
    expect(hasTestId(renderer, "qa-answer-card-qa-3")).toBe(false);
    expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(true);
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
    expect(props.close).not.toHaveBeenCalled();
    // 原唯一展开项被删后，自动回退展开下一条最新回答 qa-2；qa-1 保持折叠。
    expect(toggle("qa-2").props.accessibilityState).toMatchObject({ expanded: true });
    expect(toggle("qa-1").props.accessibilityState).toMatchObject({ expanded: false });
    expect(markdownTexts(renderer)).toEqual(["回答 B"]);
    expect(textById(renderer, "qa-panel-status")).toBe("1新答");
    expect(textById(renderer, "qa-mark-all-read")).toBe("全部已读");
    expect(textById(renderer, "qa-answer-summary-qa-2")).toBe(""); // 无 summary 优雅省略
    const doc = qaMeta();
    expect(Object.hasOwn(doc.items, "qa-3")).toBe(false);
    expect(doc.order).toEqual(["qa-2", "qa-1"]);
    expect(doc.seq).toBe(3);
    expect(doc.items["qa-2"].read).toBe(false);
    expect(doc.items["qa-1"].read).toBe(true);
  } finally {
    await unmountStructure(renderer);
  }
});

test("R127-U05 移除最后一条 AI 回答且仍有待处理卡：不关闭面板、自动切回待我处理分区并保留真实待确认卡", async () => {
  installQaHost();
  setBoth({ "c-1": pendingCard("c-1") }, qaDoc([
    { answerId: "qa-1", question: "最后一条回答", answer: "最后一条正文", read: false, updatedAt: 2000 },
  ]));
  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  try {
    expect(textById(renderer, "qa-panel-status")).toBe("1待答 · 1新答");
    expect(hasTestId(renderer, "choice-pending-card-c-1")).toBe(true);
    await press(renderer, "qa-tab-answers");
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
    expect(markdownTexts(renderer)).toEqual(["最后一条正文"]);
    expect(hasTestId(renderer, "choice-pending-card-c-1")).toBe(false);

    await press(renderer, "qa-answer-mark-read-qa-1");
    expect(props.close).not.toHaveBeenCalled();
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
    // 仅剩待处理单区：省掉分段标签，自动回待我处理并渲染真实 ChoiceCardSurface。
    expect(hasTestId(renderer, "qa-tab-pending")).toBe(false);
    expect(hasTestId(renderer, "qa-tab-answers")).toBe(false);
    expect(hasTestId(renderer, "choice-pending-card-c-1")).toBe(true);
    expect(markdownNodes(renderer)).toHaveLength(0);
    expect(textById(renderer, "qa-panel-status")).toBe("1待答");
    expect(hasTestId(renderer, "qa-mark-all-read")).toBe(false);
    // 胶囊实时回退为待答层。
    const pill = await renderPill();
    expect(pill.pills).toHaveLength(1);
    expect(pill.pill.props.label).toBe("问答 · 1待答");
    await unmountStructure(pill.renderer);
    // 数据面：QA 清空保留 seq，choices 文档与待处理卡零改动。
    expect(qaMeta()).toEqual({ version: 1, agentId: "agent-a", seq: 1, order: [], items: {} });
    const choices = metadata()[CHOICES_METADATA_KEY];
    expect(choices.cards["c-1"]).toBeTruthy();
    expect(choices.cards["c-1"].submission).toBeNull();
  } finally {
    await unmountStructure(renderer);
  }
});

test("R127-U06 移除最后一条 AI 回答且无待处理卡：自动 close() 且胶囊组件返回 null/无 ComposerPill 隐藏", async () => {
  installQaHost();
  setBoth(null, qaDoc([{ answerId: "qa-1", question: "唯一未读", answer: "唯一正文", read: false, updatedAt: 2000 }]));
  const before = await renderPill();
  expect(before.pills).toHaveLength(1);
  expect(before.pill.props.label).toBe("问答 · 1新答");
  await unmountStructure(before.renderer);

  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  try {
    expect(markdownTexts(renderer)).toEqual(["唯一正文"]);
    await press(renderer, "qa-answer-mark-read-qa-1");
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
    expect(props.close).toHaveBeenCalled();
    expect(qaMeta()).toEqual({ version: 1, agentId: "agent-a", seq: 1, order: [], items: {} });
  } finally {
    await unmountStructure(renderer);
  }
  // 持久化移除后胶囊全零隐藏。
  const after = await renderPill();
  expect(after.pills).toHaveLength(0);
  expect(after.renderer.toJSON()).toBeNull();
  await unmountStructure(after.renderer);
});

test("R127-U07 全部已读清空后的联动：无待处理卡自动关闭并隐藏胶囊；有待处理卡保持打开自动切回待我处理分区", async () => {
  installQaHost();
  // A) 无待处理卡：未读 + 旧已读残留混合，一键全部已读后全清、自动关闭、胶囊隐藏。
  setBoth(null, qaDoc([
    { answerId: "qa-1", answer: "未读一", read: false, updatedAt: 2000 },
    { answerId: "qa-2", answer: "旧已读二", read: true, readAt: 1200, updatedAt: 1000 },
  ]));
  const propsA = panelProps();
  const panelA = await renderStructure(h(PendingChoicesPanel, propsA));
  try {
    expect(textById(panelA, "qa-mark-all-read")).toBe("全部已读");
    await press(panelA, "qa-mark-all-read");
    expect(rpcInputs()).toEqual([{ agentId: "agent-a", action: "mark_all_read" }]);
    expect(propsA.close).toHaveBeenCalled();
    expect(qaMeta()).toEqual({ version: 1, agentId: "agent-a", seq: 2, order: [], items: {} });
    expect(hasTestId(panelA, "qa-mark-all-read")).toBe(false);
  } finally {
    await unmountStructure(panelA);
  }
  const pillA = await renderPill();
  expect(pillA.pills).toHaveLength(0);
  expect(pillA.renderer.toJSON()).toBeNull();
  await unmountStructure(pillA.renderer);

  // B) 有待处理卡：全部为旧版已读残留也能一键清空，面板不关并自动切回待我处理。
  harness.rpcCalls.length = 0;
  setBoth({ "c-1": pendingCard("c-1") }, qaDoc([
    { answerId: "qa-1", answer: "旧已读一", read: true, readAt: 1500, updatedAt: 2000 },
    { answerId: "qa-2", answer: "旧已读二", read: true, readAt: 1200, updatedAt: 1000 },
  ]));
  const propsB = panelProps();
  const panelB = await renderStructure(h(PendingChoicesPanel, propsB));
  try {
    expect(textById(panelB, "qa-panel-status")).toBe("1待答");
    expect(hasTestId(panelB, "qa-mark-all-read")).toBe(true);
    await press(panelB, "qa-tab-answers");
    expect(hasTestId(panelB, "qa-answer-card-qa-1")).toBe(true);
    expect(hasTestId(panelB, "choice-pending-card-c-1")).toBe(false);
    await press(panelB, "qa-mark-all-read");
    expect(rpcInputs()).toEqual([{ agentId: "agent-a", action: "mark_all_read" }]);
    expect(propsB.close).not.toHaveBeenCalled();
    expect(qaMeta()).toEqual({ version: 1, agentId: "agent-a", seq: 2, order: [], items: {} });
    expect(hasTestId(panelB, "qa-tab-pending")).toBe(false);
    expect(hasTestId(panelB, "qa-tab-answers")).toBe(false);
    expect(hasTestId(panelB, "choice-pending-card-c-1")).toBe(true);
    expect(markdownNodes(panelB)).toHaveLength(0);
    expect(textById(panelB, "qa-panel-status")).toBe("1待答");
    expect(hasTestId(panelB, "qa-mark-all-read")).toBe(false);
    expect(metadata()[CHOICES_METADATA_KEY].cards["c-1"].submission).toBeNull();
    const pillB = await renderPill();
    expect(pillB.pills).toHaveLength(1);
    expect(pillB.pill.props.label).toBe("问答 · 1待答");
    await unmountStructure(pillB.renderer);
  } finally {
    await unmountStructure(panelB);
  }
});

// ---------------------------------------------------------------------------
// U08：RPC 失败脱敏、不丢条目、不关面板、不锁死可重试
// ---------------------------------------------------------------------------
test("R127-U08 标已读/全部已读 RPC 失败：脱敏错误提示清晰、不乐观移除条目、不关闭面板、按钮恢复可重试且重试成功后正常移除", async () => {
  const host = installQaHost();
  const secret = "保存失败 token=abcdefghijklmnop alice@example.com C:\\Users\\Alice\\Private\\secret.json";
  const assertSanitized = (errorText: string) => {
    expect(errorText.length).toBeGreaterThan(0);
    for (const leaked of ["abcdefghijklmnop", "alice@example.com", "C:\\Users\\Alice", "Private", "secret.json"]) {
      expect(errorText).not.toContain(leaked);
    }
  };
  setBoth(null, qaDoc([
    { answerId: "qa-1", question: "旧版已读残留", answer: "回答一", read: true, readAt: 1500, createdAt: 1000, updatedAt: 1000 },
    { answerId: "qa-2", question: "未读待处理", answer: "回答二", read: false, createdAt: 2000, updatedAt: 2000 },
  ]));
  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  try {
    expect(markdownTexts(renderer)).toEqual(["回答二"]);
    // 1) 结构化 {ok:false,error}：标已读失败，不丢条目、不关面板、错误脱敏。
    host.failNext({ kind: "result", message: secret });
    await press(renderer, "qa-answer-mark-read-qa-2");
    expect(hasTestId(renderer, "qa-panel-error")).toBe(true);
    assertSanitized(textById(renderer, "qa-panel-error"));
    expect(rpcInputs()).toEqual([{ agentId: "agent-a", action: "mark_read", answerId: "qa-2" }]);
    expect(props.close).not.toHaveBeenCalled();
    let doc = qaMeta();
    expect(Object.keys(doc.items).sort()).toEqual(["qa-1", "qa-2"]);
    expect(doc.items["qa-2"].read).toBe(false);
    expect(doc.items["qa-2"].readAt).toBeNull();
    expect(doc.order).toEqual(["qa-2", "qa-1"]);
    expect(doc.seq).toBe(2);
    expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(true);
    expect(textById(renderer, "qa-answer-mark-read-qa-2")).toBe("标已读");
    expect(markdownTexts(renderer)).toEqual(["回答二"]);
    expect(hasTestId(renderer, "qa-answer-unread-badge-qa-2")).toBe(true);

    // 2) 按钮未锁死：重试成功，错误提示清除，qa-2 被移除，旧残留 qa-1 自动展开且唯一按钮仍为标已读。
    await press(renderer, "qa-answer-mark-read-qa-2");
    expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
    expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(false);
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
    expect(markdownTexts(renderer)).toEqual(["回答一"]);
    expect(textById(renderer, "qa-answer-mark-read-qa-1")).toBe("标已读");
    expect(textById(renderer, "choices-pending-panel")).not.toContain("标未读");
    doc = qaMeta();
    expect(Object.keys(doc.items)).toEqual(["qa-1"]);
    expect(doc.order).toEqual(["qa-1"]);
    expect(doc.seq).toBe(2);
    expect(props.close).not.toHaveBeenCalled();
    expect(rpcInputs()).toEqual([
      { agentId: "agent-a", action: "mark_read", answerId: "qa-2" },
      { agentId: "agent-a", action: "mark_read", answerId: "qa-2" },
    ]);

    // 3) reject 失败：全部已读报错脱敏，全部条目（含旧残留）仍在、面板不关。
    host.failNext({ kind: "reject", message: secret });
    await press(renderer, "qa-mark-all-read");
    expect(hasTestId(renderer, "qa-panel-error")).toBe(true);
    assertSanitized(textById(renderer, "qa-panel-error"));
    expect(rpcInputs()).toEqual([
      { agentId: "agent-a", action: "mark_read", answerId: "qa-2" },
      { agentId: "agent-a", action: "mark_read", answerId: "qa-2" },
      { agentId: "agent-a", action: "mark_all_read" },
    ]);
    doc = qaMeta();
    expect(Object.keys(doc.items)).toEqual(["qa-1"]);
    expect(doc.items["qa-1"].read).toBe(true);
    expect(doc.order).toEqual(["qa-1"]);
    expect(doc.seq).toBe(2);
    expect(props.close).not.toHaveBeenCalled();
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
    expect(markdownTexts(renderer)).toEqual(["回答一"]);
    expect(textById(renderer, "qa-mark-all-read")).toBe("全部已读");

    // 4) 重试全部已读成功：清空含旧残留、自动关闭（无待处理卡）且胶囊隐藏。
    await press(renderer, "qa-mark-all-read");
    expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
    expect(props.close).toHaveBeenCalled();
    expect(qaMeta()).toEqual({ version: 1, agentId: "agent-a", seq: 2, order: [], items: {} });
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
    expect(rpcInputs().map(input => input.action)).toEqual(["mark_read", "mark_read", "mark_all_read", "mark_all_read"]);
    expect(rpcInputs().some(input => input.action === "remove" || input.action === "mark_unread")).toBe(false);
  } finally {
    await unmountStructure(renderer);
  }
  const after = await renderPill();
  expect(after.pills).toHaveLength(0);
  expect(after.renderer.toJSON()).toBeNull();
  await unmountStructure(after.renderer);
});
