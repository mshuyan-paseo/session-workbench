import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { PendingChoicesPanel, PendingChoicesPill } from "../../client/choices/pending-choices";
import * as pendingChoicesModule from "../../client/choices/pending-choices";
import { CHOICES_METADATA_KEY } from "../../shared/choices";

/**
 * R134 r2：D1（tombstone 提升到面板外模块级按 agentId store，关开面板仍隐藏，胶囊计数扣除）
 * 与 D2（客户端按服务端权威版本回执 / 最新 ref 水位写 tombstone，并发原位更新 v2 不漏藏、真正更晚 v3 才重现）。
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

beforeEach(() => {
  resetHarness();
  (pendingChoicesModule as any).resetQaReadTombstonesForTests?.();
});

function pendingCard(cardId: string) {
  const now = Date.now();
  return {
    cardId, inputKey: `key-${cardId}`, title: `待确认 ${cardId}`, mode: "multi", allowNote: false,
    groups: [], items: [{ id: "opt-a", label: "选项 A", defaultChecked: true }],
    actions: [{ id: "send", label: "发送", kind: "primary", submitsSelections: true }],
    createdAt: now, expiresAt: now + 600_000, submission: null, resolved: null,
  };
}
function choicesDoc(cards: Record<string, unknown>) {
  return { version: 1, agentId: "agent-a", nextSeq: Object.keys(cards).length + 1, archivedAt: null, updatedAt: Date.now(), cards };
}

interface QaDef { answerId?: string; question?: string; answer?: string; read?: boolean; readAt?: number | null; createdAt?: number; updatedAt?: number; }
function qaDoc(defs: QaDef[], agentId = "agent-a") {
  const items: Record<string, any> = {};
  defs.forEach((def, index) => {
    const answerId = def.answerId ?? `qa-${index + 1}`;
    const createdAt = def.createdAt ?? (1000 + index * 1000);
    const updatedAt = def.updatedAt ?? createdAt;
    const read = def.read === true;
    items[answerId] = {
      answerId, question: def.question ?? `问题 ${answerId}`, answer: def.answer ?? `回答 ${answerId}`,
      read, readAt: read ? (def.readAt ?? updatedAt) : null, createdAt, updatedAt,
    };
  });
  const seqOf = (id: string) => Number(/(\d+)$/.exec(id)?.[1] ?? 0);
  const order = Object.keys(items).sort((a, b) => (items[b].updatedAt - items[a].updatedAt) || (seqOf(b) - seqOf(a)));
  return { version: 1, agentId, seq: Math.max(0, ...Object.keys(items).map(seqOf)), order, items };
}
function counts(items: Record<string, any>) {
  const values = Object.values(items).filter(Boolean) as any[];
  return { unreadCount: values.filter(item => item.read !== true).length, totalCount: values.length };
}
function setRawMetadata(metadata: Record<string, unknown>) {
  const existing = harness.clientState.agents.find((agent: any) => agent.id === "agent-a");
  if (existing) { existing.metadata = metadata; return; }
  harness.clientState.agents.push({ id: "agent-a", workspaceId: "ws", title: "t", status: "idle", backgroundWork: { count: 0 }, metadata } as any);
}
function rawMetadata(): Record<string, any> { return harness.clientState.agents.find((agent: any) => agent.id === "agent-a")!.metadata; }
function seedRaw(choicesCards: Record<string, unknown> | null, qa: ReturnType<typeof qaDoc>) {
  const metadata: Record<string, unknown> = {};
  if (choicesCards) metadata[CHOICES_METADATA_KEY] = choicesDoc(choicesCards);
  metadata[QA_KEY] = structuredClone(qa);
  setRawMetadata(metadata);
}
let broadcastTick = 0;
async function broadcast(renderer: any, props: any, qa: ReturnType<typeof qaDoc>) {
  setRawMetadata({ ...rawMetadata(), [QA_KEY]: structuredClone(qa) });
  broadcastTick += 1;
  await act(async () => {
    renderer.update(h(PendingChoicesPanel, { ...props, __broadcastTick: broadcastTick }));
    await Promise.resolve();
    await Promise.resolve();
  });
}

const panelProps = (patch: Record<string, unknown> = {}) => ({
  agentId: "agent-a", workspaceId: "ws", theme: lightTheme, layout: wide,
  openPopover: vi.fn(), openScreen: vi.fn(), host: { id: "h", label: "H" }, close: vi.fn(), ...patch,
});
const pillProps = (patch: Record<string, unknown> = {}) => ({
  agentId: "agent-a", workspaceId: "ws", theme: lightTheme, layout: wide,
  openPopover: vi.fn(), openScreen: vi.fn(), host: { id: "h", label: "H" }, ...patch,
});
const nodesByTestId = (renderer: any, testID: string): any[] => renderer.root.findAll((n: any) => n.props?.testID === testID);
const hasTestId = (renderer: any, testID: string): boolean => nodesByTestId(renderer, testID).length > 0;
const pressable = (renderer: any, testID: string): any => renderer.root.findAll((n: any) => n.props?.testID === testID && typeof n.props?.onPress === "function")[0];
const hostPills = (renderer: any): any[] => renderer.root.findAll((n: any) => n.type === "ComposerPill");
function rpcInputs(): any[] { return harness.rpcCalls.filter(call => call.name === QA_RPC).map(call => call.input); }
async function click(renderer: any, testID: string) {
  const node = pressable(renderer, testID);
  expect(node, `找不到可按压节点 ${testID}`).toBeTruthy();
  await act(async () => {
    node.props.onPress();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** 最简单的“服务端只删不回广播”替身：RPC 成功即写服务端账本并回权威版本表，客户端 metadata 保持旧快照直到测试手动广播。 */
function installServerOnlyHost(initial: ReturnType<typeof qaDoc>) {
  let server = structuredClone(initial);
  harness.rpcImpls[QA_RPC] = async (input: any) => {
    if (input.action === "mark_all_read") {
      const marked: Record<string, any> = {};
      for (const [id, entry] of Object.entries(server.items)) marked[id] = { createdAt: entry.createdAt, updatedAt: entry.updatedAt, read: entry.read === true };
      server = { ...server, items: {}, order: [] };
      return { ok: true, unreadCount: 0, totalCount: 0, markedVersions: marked };
    }
    const id = input.answerId;
    const current = server.items?.[id];
    if (!current) throw new Error(`回答 ${id} 不存在`);
    const items = { ...server.items };
    delete items[id];
    const order = (server.order ?? []).filter((entry: string) => entry !== id);
    server = { ...server, items, order };
    return {
      ok: true, ...counts(items), item: structuredClone(current),
      markedUpdatedAt: current.updatedAt,
      markedVersions: { [id]: { createdAt: current.createdAt, updatedAt: current.updatedAt, read: current.read === true } },
    };
  };
  return { serverDoc: () => server };
}

test("R134-r2-D1-01 mark_read 成功关闭面板后重开仍隐藏已删回答：tombstone 提升为模块级按 agentId 持久 store，胶囊计数同步扣除；旧组件残留 handler 再触发也被防重入守卫拦住（去掉守卫必发第 2 次 RPC）", async () => {
  const doc = qaDoc([{ answerId: "qa-1", question: "唯一回答", answer: "唯一正文", read: false, createdAt: 1000, updatedAt: 1000 }]);
  seedRaw(null, doc);
  const host = installServerOnlyHost(doc);
  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  try {
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
    // 先渲染胶囊：原始计数显示 1 新答。
    const beforePill = await renderStructure(h(PendingChoicesPill, pillProps()));
    expect(hostPills(beforePill)[0]?.props.label).toBe("问答 · 1新答");
    await unmountStructure(beforePill);
    // 保留首轮渲染的旧 onPress 闭包，稍后在面板重开后模拟陈旧点击。
    const staleMarkRead = pressable(renderer, "qa-answer-mark-read-qa-1").props.onPress;
    await click(renderer, "qa-answer-mark-read-qa-1");
    expect(rpcInputs().filter(input => input.action === "mark_read" && input.answerId === "qa-1")).toHaveLength(1);
    expect(props.close).toHaveBeenCalled();
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
    expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
    // 广播尚未发生：客户端 raw metadata 仍是旧快照（证明隐藏来自 store 而非广播）。
    expect(Object.keys(rawMetadata()[QA_KEY].items)).toEqual(["qa-1"]);
    // 胶囊计数同步扣除 tombstone：该条不可见后总回答/未读均为 0 → 胶囊返回 null/无 ComposerPill。
    const pillAfter = await renderStructure(h(PendingChoicesPill, pillProps()));
    expect(hostPills(pillAfter)).toHaveLength(0);
    expect(pillAfter.toJSON()).toBeNull();
    await unmountStructure(pillAfter);
    // 真实关闭面板（卸载）后重开：模块级 store 仍生效，旧广播快照下已删回答不得重现/可点。
    await unmountStructure(renderer);
    const reopened = await renderStructure(h(PendingChoicesPanel, panelProps()));
    try {
      expect(hasTestId(reopened, "qa-answer-card-qa-1")).toBe(false);
      expect(pressable(reopened, "qa-answer-mark-read-qa-1")).toBeUndefined();
      // 去防重入守卫必红：若移除 runQaAction 的 tombstone 早退，陈旧的旧闭包 handler 会重发第 2 次 mark_read 并报不存在。
      await act(async () => {
        staleMarkRead();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(rpcInputs().filter(input => input.action === "mark_read" && input.answerId === "qa-1")).toHaveLength(1);
      expect(hasTestId(reopened, "qa-panel-error")).toBe(false);
      expect(host.serverDoc().items).toEqual({}); // 服务端实际只有一次删除
      // 权威广播真正收敛（条目从 props 消失）后 tombstone 自动清理，不再影响后续新版本。
      await broadcast(reopened, panelProps(), host.serverDoc());
      expect(hasTestId(reopened, "qa-answer-card-qa-1")).toBe(false);
    } finally {
      await unmountStructure(reopened);
    }
  } finally {
    try { await unmountStructure(renderer); } catch { /* 已卸载 */ }
  }
});

test("R134-r2-D1-02 mark_all_read 同理：关闭重开后全部已读仍隐藏/胶囊全零隐藏，陈旧 handler 再触发被拦仅 1 次 RPC；有待处理卡时胶囊计数即时扣除为「问答 · 1待答」", async () => {
  const doc = qaDoc([
    { answerId: "qa-1", question: "未读一", answer: "正文一", read: false, createdAt: 1000, updatedAt: 1000 },
    { answerId: "qa-2", question: "旧已读二", answer: "正文二", read: true, readAt: 1500, createdAt: 2000, updatedAt: 2000 },
  ]);
  seedRaw({ "c-1": pendingCard("c-1") }, doc);
  const host = installServerOnlyHost(doc);
  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  try {
    // 有待处理卡 + 回答：先切到 AI 回答，再点全部已读。
    const beforePill = await renderStructure(h(PendingChoicesPill, pillProps()));
    expect(hostPills(beforePill)[0]?.props.label).toBe("问答 · 1待答 · 1新答");
    await unmountStructure(beforePill);
    const staleAll = renderer.root.findAll((n: any) => n.props?.testID === "qa-mark-all-read" && typeof n.props?.onPress === "function");
    expect(staleAll.length).toBeGreaterThan(0);
    const staleAllPress = staleAll[0].props.onPress;
    await click(renderer, "qa-mark-all-read");
    expect(rpcInputs().filter(input => input.action === "mark_all_read")).toHaveLength(1);
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
    expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(false);
    expect(hasTestId(renderer, "qa-mark-all-read")).toBe(false);
    expect(props.close).not.toHaveBeenCalled();
    expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
    // 胶囊仍有待处理卡：回答计数（新答/总数）已同步扣除 tombstone → 只显示待答。
    const pillAfter = await renderStructure(h(PendingChoicesPill, pillProps()));
    expect(hostPills(pillAfter)[0]?.props.label).toBe("问答 · 1待答");
    await unmountStructure(pillAfter);
    // 关开面板：已删回答全部保持隐藏。
    await unmountStructure(renderer);
    const reopened = await renderStructure(h(PendingChoicesPanel, panelProps()));
    try {
      expect(hasTestId(reopened, "qa-answer-card-qa-1")).toBe(false);
      expect(hasTestId(reopened, "qa-answer-card-qa-2")).toBe(false);
      expect(hasTestId(reopened, "qa-mark-all-read")).toBe(false);
      await act(async () => { staleAllPress(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(rpcInputs().filter(input => input.action === "mark_all_read")).toHaveLength(1);
      expect(hasTestId(reopened, "qa-panel-error")).toBe(false);
      await broadcast(reopened, panelProps(), host.serverDoc());
      expect(hasTestId(reopened, "qa-answer-card-qa-1")).toBe(false);
      expect(hasTestId(reopened, "qa-answer-card-qa-2")).toBe(false);
    } finally {
      await unmountStructure(reopened);
    }
  } finally {
    try { await unmountStructure(renderer); } catch { /* 已卸载 */ }
  }
});

test("R134-r2-D2-01 在途 mark_read 期间并发原位更新 v2 并先广播：客户端按服务端权威回执 markedVersions(v2) 写 tombstone，v2 立即隐藏；真正更晚的 v3 广播才重新显示并可再操作", async () => {
  const v1 = qaDoc([{ answerId: "qa-1", question: "原问题", answer: "v1 旧正文", read: false, createdAt: 1000, updatedAt: 1000 }]);
  const v2 = qaDoc([{ answerId: "qa-1", question: "原问题", answer: "v2 并发原位更新正文", read: false, createdAt: 1000, updatedAt: 5000 }]);
  const v3 = qaDoc([{ answerId: "qa-1", question: "原问题", answer: "v3 真正晚于 RPC 的新版本", read: false, createdAt: 1000, updatedAt: 9000 }]);
  seedRaw(null, v1);
  let server = structuredClone(v1);
  const firstResponse = deferred<any>();
  let call = 0;
  harness.rpcImpls[QA_RPC] = async (input: any) => {
    call += 1;
    const id = input.answerId;
    if (call === 1) await firstResponse.promise;
    const current = server.items?.[id];
    if (!current) throw new Error(`回答 ${id} 不存在`);
    const items = { ...server.items };
    delete items[id];
    server = { ...server, items, order: (server.order ?? []).filter((entry: string) => entry !== id) };
    // 新服务端契约：权威回执精确描述本次事务实际删掉的条目版本（此处为 v2 updatedAt=5000）。
    return {
      ok: true, ...counts(items), item: structuredClone(current),
      markedUpdatedAt: current.updatedAt,
      markedVersions: { [id]: { createdAt: current.createdAt, updatedAt: current.updatedAt, read: current.read === true } },
    };
  };
  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  try {
    // 点击时组件闭包持有 v1；RPC 在途。
    await click(renderer, "qa-answer-mark-read-qa-1");
    expect(call).toBe(1);
    // 服务端并发原位更新为 v2，且广播先于 RPC 响应到达：客户端 props 变为 v2，RPC 尚未完成。
    server = structuredClone(v2);
    await broadcast(renderer, props, v2);
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
    // 现在服务端事务实际读到并删除 v2，返回带 v2 权威版本的回执。
    firstResponse.resolve(undefined);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    // 关键 D2 断言：旧闭包 v1 写 tombstone 会露出 v2（旧实现红）；权威 v2 水位必须把 v2 立即隐藏。
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
    expect(pressable(renderer, "qa-answer-mark-read-qa-1")).toBeUndefined();
    expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
    expect(call).toBe(1);
    // 真正更晚于该 RPC 到达的 v3（updatedAt=9000 > v2=5000）自动放行重新显示。
    server = structuredClone(v3);
    await broadcast(renderer, props, v3);
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
    expect(pressable(renderer, "qa-answer-mark-read-qa-1")).toBeTruthy();
    await click(renderer, "qa-answer-mark-read-qa-1");
    expect(call).toBe(2);
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
    expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
  } finally {
    firstResponse.resolve(undefined);
    await unmountStructure(renderer);
  }
});

test("R134-r2-D2-02 在途 mark_all_read 遇到并发原位更新：按 markedVersions 隐藏实际被清的 v2 条目，旧闭包 v1 不再误判；v3 才重新出现", async () => {
  const v1 = qaDoc([
    { answerId: "qa-1", answer: "v1 一", read: false, createdAt: 1000, updatedAt: 1000 },
    { answerId: "qa-2", answer: "v1 二", read: true, readAt: 1500, createdAt: 2000, updatedAt: 2000 },
  ]);
  const v2 = qaDoc([
    { answerId: "qa-1", answer: "v2 一 并发更新", read: false, createdAt: 1000, updatedAt: 6000 },
    { answerId: "qa-2", answer: "v2 二 并发更新", read: false, createdAt: 2000, updatedAt: 7000 },
  ]);
  const v3 = qaDoc([{ answerId: "qa-2", answer: "v3 二 真正后来", read: false, createdAt: 2000, updatedAt: 9900 }]);
  seedRaw(null, v1);
  let server = structuredClone(v1);
  const gate = deferred<any>();
  let call = 0;
  harness.rpcImpls[QA_RPC] = async () => {
    call += 1;
    if (call === 1) await gate.promise;
    const marked: Record<string, any> = {};
    for (const [id, entry] of Object.entries(server.items)) marked[id] = { createdAt: entry.createdAt, updatedAt: entry.updatedAt, read: entry.read === true };
    server = { ...server, items: {}, order: [] };
    return { ok: true, unreadCount: 0, totalCount: 0, markedVersions: marked };
  };
  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  try {
    await click(renderer, "qa-mark-all-read");
    server = structuredClone(v2);
    await broadcast(renderer, props, v2);
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
    expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(true);
    gate.resolve(undefined);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
    expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(false);
    expect(hasTestId(renderer, "qa-mark-all-read")).toBe(false);
    expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
    expect(call).toBe(1);
    // 晚于 RPC 的 v3 新版本（updatedAt=9900 > 被删版本 7000）才重新显示。
    server = structuredClone(v3);
    await broadcast(renderer, props, v3);
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
    expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(true);
    expect(pressable(renderer, "qa-answer-mark-read-qa-2")).toBeTruthy();
  } finally {
    gate.resolve(undefined);
    await unmountStructure(renderer);
  }
});

test("R134-r2-D2-03 旧宿主回执缺 markedVersions/item 时兼取最新 ref 水位：在途期间已广播的 v2 仍被隐藏，避免退回旧闭包 v1 漏藏", async () => {
  const v1 = qaDoc([{ answerId: "qa-1", answer: "v1 旧", read: false, createdAt: 1000, updatedAt: 1000 }]);
  const v2 = qaDoc([{ answerId: "qa-1", answer: "v2 新广播", read: false, createdAt: 1000, updatedAt: 4000 }]);
  seedRaw(null, v1);
  let server = structuredClone(v1);
  const gate = deferred<any>();
  harness.rpcImpls[QA_RPC] = async (input: any) => {
    await gate.promise;
    const current = server.items?.[input.answerId];
    if (!current) throw new Error(`回答 ${input.answerId} 不存在`);
    const items = { ...server.items };
    delete items[input.answerId];
    server = { ...server, items, order: [] };
    // 旧宿主只回最简计数，不提供 item/markedUpdatedAt/markedVersions。
    return { ok: true, ...counts(items) };
  };
  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  try {
    await click(renderer, "qa-answer-mark-read-qa-1");
    server = structuredClone(v2);
    await broadcast(renderer, props, v2);
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
    gate.resolve(undefined);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
    expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
  } finally {
    gate.resolve(undefined);
    await unmountStructure(renderer);
  }
});

test("R134-r3-Y4 旧宿主缺 markedVersions 的 mark_all_read 降级只覆盖点击时已知 targetIds：在途新广播的存活 qa-2 绝不被误隐藏，目标 qa-1 并发 v2 仍按最新水位隐藏", async () => {
  const initial = qaDoc([{ answerId: "qa-1", question: "点击时已有", answer: "qa-1 v1", read: false, createdAt: 1000, updatedAt: 1000 }]);
  // 在途期间：qa-1 原位更新为 v2 且新回答 qa-2 提交；广播先于旧宿主 mark_all_read 回执到达。
  const inFlight = qaDoc([
    { answerId: "qa-1", question: "点击时已有", answer: "qa-1 并发原位 v2", read: false, createdAt: 1000, updatedAt: 5000 },
    { answerId: "qa-2", question: "点击后新提交", answer: "qa-2 存活新回答", read: false, createdAt: 3000, updatedAt: 3000 },
  ]);
  seedRaw(null, initial);
  const gate = deferred<any>();
  let call = 0;
  harness.rpcImpls[QA_RPC] = async (input: any) => {
    call += 1;
    if (call === 1) {
      await gate.promise;
      // 旧宿主只回最简计数，无 markedVersions/item/markedUpdatedAt（旧实现落到源码 latestRaw 全量兜底分支）。
      return { ok: true, unreadCount: 0, totalCount: 0 };
    }
    if (input.action === "mark_read" && input.answerId === "qa-2") {
      // 旧宿主 mark_read 仅回 item（无 markedVersions），也必须只隐藏本次明确目标 qa-2。
      return { ok: true, unreadCount: 1, totalCount: 1, item: structuredClone(inFlight.items["qa-2"]) };
    }
    throw new Error(`unexpected qa rpc ${JSON.stringify(input)}`);
  };
  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  try {
    await click(renderer, "qa-mark-all-read");
    expect(call).toBe(1);
    // 点击时客户端只认识 qa-1；RPC 在途期间 qa-1→v2、qa-2 新提交并先广播。
    await broadcast(renderer, props, inFlight);
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
    expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(true);
    // 旧宿主回执后到：没有权威表，降级只能对点击时已知的 qa-1 写 tombstone（用最新水位 v2 覆盖），绝不触碰未知新 ID qa-2。
    gate.resolve(undefined);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false); // qa-1 并发 v2 是本次点击已知目标，按最新水位隐藏
    expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(true); // 点击后新广播的存活新回答绝不被误隐藏
    expect(pressable(renderer, "qa-answer-mark-read-qa-2")).toBeTruthy();
    expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
    // qa-2 仍真实可见可操作；再标已读才隐藏它。
    await click(renderer, "qa-answer-mark-read-qa-2");
    expect(call).toBe(2);
    expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(false);
    expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
  } finally {
    gate.resolve(undefined);
    await unmountStructure(renderer);
  }
});
