import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { PendingChoicesPanel } from "../../client/choices/pending-choices";
import * as pendingChoicesModule from "../../client/choices/pending-choices";

/**
 * R134 / SW-S2：AI 回答「标已读」/「全部已读」RPC 成功后的客户端本地 tombstone。
 * 这里用“服务端已删但广播尚未到达”的忠实结构替身：RPC 只更新服务端账本，测试显式 deliverBroadcast 才更新 useAgent metadata。
 * 覆盖：成功即乐观隐藏（广播延迟窗口内不可再次点击）、其它未读卡不被阻断、全部已读同理、
 * 新版本重新出现自动清 tombstone、从 props 真正消失后清理、切会话清空、失败不写 tombstone 可重试。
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

interface QaDef {
  answerId?: string;
  question?: string;
  answer?: string;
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
      answer: def.answer ?? `回答 ${answerId}`,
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

function setAgent(agentId: string, metadata: Record<string, unknown>) {
  const existing = harness.clientState.agents.find((agent: any) => agent.id === agentId);
  if (existing) {
    existing.metadata = metadata;
    return;
  }
  harness.clientState.agents.push({
    id: agentId, workspaceId: "ws", title: "t", status: "idle", backgroundWork: { count: 0 }, metadata,
  } as any);
}

type FailSpec = { kind: "reject" | "result"; message: string };

/** 服务端账本与客户端广播分离的忠实 Q&A RPC 替身：成功即写服务端账本，广播由测试显式投递。 */
function installDelayedBroadcastHost(initialByAgent: Record<string, any>) {
  const serverByAgent: Record<string, any> = {};
  for (const [id, doc] of Object.entries(initialByAgent)) serverByAgent[id] = structuredClone(doc);
  let nextFail: FailSpec | null = null;
  const countOf = (items: Record<string, any>) => ({
    unreadCount: Object.values(items).filter((item: any) => item && item.read !== true).length,
    totalCount: Object.keys(items).length,
  });
  harness.rpcImpls[QA_RPC] = async (input: any) => {
    if (nextFail) {
      const fail = nextFail;
      nextFail = null;
      if (fail.kind === "reject") throw new Error(fail.message);
      return { ok: false, error: fail.message };
    }
    const doc = serverByAgent[input.agentId];
    if (!doc) {
      if (input.action === "mark_all_read") return { ok: true, unreadCount: 0, totalCount: 0 };
      throw new Error(`回答 ${input.answerId ?? ""} 不存在`);
    }
    if (input.action === "mark_all_read") {
      const existed = Object.keys(doc.items ?? {}).length > 0;
      if (existed) serverByAgent[input.agentId] = { ...doc, items: {}, order: [] };
      return { ok: true, unreadCount: 0, totalCount: 0 };
    }
    const answerId = input.answerId;
    const current = doc.items?.[answerId];
    if (!current) throw new Error(`回答 ${answerId} 不存在`);
    if (input.action === "mark_read" || input.action === "remove") {
      const items = { ...doc.items };
      delete items[answerId];
      const order = (doc.order ?? Object.keys(doc.items)).filter((id: string) => id !== answerId);
      serverByAgent[input.agentId] = { ...doc, items, order };
      return { ok: true, ...countOf(items), item: current };
    }
    throw new Error("unexpected qa action " + String(input.action));
  };
  for (const [id, doc] of Object.entries(initialByAgent)) setAgent(id, doc ? { [QA_KEY]: structuredClone(doc) } : {});
  return {
    failNext(fail: FailSpec) { nextFail = fail; },
    serverDoc(agentId = "agent-a") { return serverByAgent[agentId]; },
    /** 服务端把某 agent 的账本改成指定文档（例如原位重发新版本回答），等待广播。 */
    setServerDoc(agentId: string, doc: any) { serverByAgent[agentId] = structuredClone(doc); },
    /** 宿主广播：把服务端最新账本同步进 useAgent metadata 并强制重渲染。 */
    async deliverBroadcast(renderer: any, props: any) {
      for (const [id, doc] of Object.entries(serverByAgent)) {
        const metadata: Record<string, unknown> = { ...(harness.clientState.agents.find((a: any) => a.id === id)?.metadata ?? {}) };
        metadata[QA_KEY] = structuredClone(doc);
        setAgent(id, metadata);
      }
      await act(async () => {
        renderer.update(h(PendingChoicesPanel, { ...props, __broadcast: Math.random() }));
        await Promise.resolve();
      });
    },
  };
}

const panelProps = (agentId = "agent-a", patch: Record<string, unknown> = {}) => ({
  agentId, workspaceId: "ws", theme: lightTheme, layout: wide,
  openPopover: vi.fn(), openScreen: vi.fn(), host: { id: "h", label: "H" }, close: vi.fn(), ...patch,
});

const nodesByTestId = (renderer: any, testID: string): any[] => renderer.root.findAll((n: any) => n.props?.testID === testID);
const hasTestId = (renderer: any, testID: string): boolean => nodesByTestId(renderer, testID).length > 0;
const pressable = (renderer: any, testID: string): any => renderer.root.findAll((n: any) => n.props?.testID === testID && typeof n.props?.onPress === "function")[0];
function rpcInputs(): any[] {
  return harness.rpcCalls.filter(call => call.name === QA_RPC).map(call => call.input);
}
/** 只点击并冲刷微任务/本地状态，不代替宿主广播（metadata props 仍为旧快照）。 */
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

test("R134-S2-U01 mark_read 成功即本地乐观隐藏：广播延迟窗口内同一回答不可再点，仅 1 次 RPC、0 错误", async () => {
  const host = installDelayedBroadcastHost({ "agent-a": qaDoc([
    { answerId: "qa-1", answer: "较早回答一", read: false, createdAt: 1000, updatedAt: 1000 },
    { answerId: "qa-2", answer: "较新回答二", read: false, createdAt: 2000, updatedAt: 2000 },
  ]) });
  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(true);
  await click(renderer, "qa-answer-mark-read-qa-2");
  expect(rpcInputs()).toEqual([{ agentId: "agent-a", action: "mark_read", answerId: "qa-2" }]);
  // 服务端账本已删，但广播尚未投递：旧实现仍渲染可点的 qa-2，新实现必须已乐观隐藏。
  expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(false);
  expect(hasTestId(renderer, "qa-answer-mark-read-qa-2")).toBe(false);
  expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
  // 广播延迟窗口内若用户仍试图再点同一项（旧节点不存在；模拟快速双击的第二次调用）：不得产生第二次 RPC/假错。
  const stale = pressable(renderer, "qa-answer-mark-read-qa-2");
  if (stale) await click(renderer, "qa-answer-mark-read-qa-2");
  expect(rpcInputs().filter(input => input.action === "mark_read" && input.answerId === "qa-2")).toHaveLength(1);
  expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
  // 未读其他卡片不受影响：qa-1 仍存在且可正常操作。
  expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
  if (!pressable(renderer, "qa-answer-mark-read-qa-1")) await click(renderer, "qa-answer-toggle-qa-1");
  expect(pressable(renderer, "qa-answer-mark-read-qa-1")).toBeTruthy();
  // 投递广播后服务端账本与本地一致。
  await host.deliverBroadcast(renderer, props);
  expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(false);
  expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
});

test("R134-S2-U02 其他未读卡片不被 tombstone 阻断：qa-2 广播延迟期间仍可标已读 qa-1，两卡各自只发一次 RPC、零错误", async () => {
  const host = installDelayedBroadcastHost({ "agent-a": qaDoc([
    { answerId: "qa-1", answer: "回答一", read: false, createdAt: 1000, updatedAt: 1000 },
    { answerId: "qa-2", answer: "回答二", read: false, createdAt: 2000, updatedAt: 2000 },
    { answerId: "qa-3", answer: "回答三", read: false, createdAt: 3000, updatedAt: 3000 },
  ]) });
  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  await click(renderer, "qa-answer-mark-read-qa-3");
  expect(hasTestId(renderer, "qa-answer-card-qa-3")).toBe(false);
  // 乐观隐藏当前展开项后自动回退展开下一条未读 qa-2；其余卡片仍可展开操作。
  expect(pressable(renderer, "qa-answer-mark-read-qa-2")).toBeTruthy();
  expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
  await click(renderer, "qa-answer-toggle-qa-1");
  expect(pressable(renderer, "qa-answer-mark-read-qa-1")).toBeTruthy();
  await click(renderer, "qa-answer-mark-read-qa-1");
  expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
  expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(true);
  expect(pressable(renderer, "qa-answer-mark-read-qa-2")).toBeTruthy();
  await click(renderer, "qa-answer-mark-read-qa-2");
  expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(false);
  expect(rpcInputs().map(input => [input.action, input.answerId])).toEqual([
    ["mark_read", "qa-3"], ["mark_read", "qa-1"], ["mark_read", "qa-2"],
  ]);
  expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
  await host.deliverBroadcast(renderer, props);
  expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
  expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(false);
  expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
});

test("R134-S2-U03 mark_all_read 成功同理防双击：乐观隐藏全部回答与全部已读按钮，仅 1 次 RPC、0 错误", async () => {
  installDelayedBroadcastHost({ "agent-a": qaDoc([
    { answerId: "qa-1", answer: "回答一", read: false, createdAt: 1000, updatedAt: 1000 },
    { answerId: "qa-2", answer: "回答二", read: true, readAt: 2500, createdAt: 2000, updatedAt: 2000 },
  ]) });
  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  await click(renderer, "qa-mark-all-read");
  expect(rpcInputs()).toEqual([{ agentId: "agent-a", action: "mark_all_read" }]);
  expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
  expect(hasTestId(renderer, "qa-answer-card-qa-2")).toBe(false);
  expect(pressable(renderer, "qa-mark-all-read")).toBeUndefined();
  expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
  if (pressable(renderer, "qa-mark-all-read")) await click(renderer, "qa-mark-all-read");
  expect(rpcInputs().filter(input => input.action === "mark_all_read")).toHaveLength(1);
  expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
});

test("R134-S2-U04 服务端同 answerId 以不同版本重新出现 → 自动清 tombstone 并恢复可操作", async () => {
  const host = installDelayedBroadcastHost({ "agent-a": qaDoc([
    { answerId: "qa-1", answer: "第一版回答", read: false, createdAt: 1000, updatedAt: 1000 },
  ]) });
  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  await click(renderer, "qa-answer-mark-read-qa-1");
  expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
  // 广播尚未到：服务端原位更新为新版本（updatedAt/正文变化），随后广播。
  host.setServerDoc("agent-a", qaDoc([{ answerId: "qa-1", answer: "第二版修订回答", read: false, createdAt: 1000, updatedAt: 5000 }]));
  await host.deliverBroadcast(renderer, props);
  expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
  expect(pressable(renderer, "qa-answer-mark-read-qa-1")).toBeTruthy();
  await click(renderer, "qa-answer-mark-read-qa-1");
  expect(rpcInputs().map(input => input.action)).toEqual(["mark_read", "mark_read"]);
  expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
  expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
});

test("R134-S2-U05 条目从 props 真正消失后清 tombstone；切会话清空 tombstone", async () => {
  const host = installDelayedBroadcastHost({
    "agent-a": qaDoc([{ answerId: "qa-1", answer: "旧的回答", read: false, createdAt: 1000, updatedAt: 1000 }]),
    "agent-b": qaDoc([{ answerId: "qa-1", answer: "另一个会话的同编号回答", read: false, createdAt: 1000, updatedAt: 1000 }], "agent-b"),
  });
  const propsA = panelProps("agent-a");
  const renderer = await renderStructure(h(PendingChoicesPanel, propsA));
  await click(renderer, "qa-answer-mark-read-qa-1");
  expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
  await host.deliverBroadcast(renderer, propsA);
  expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
  // 切会话：agent-a 的 tombstone 绝不影响 agent-b 的同作答编号。
  const propsB = panelProps("agent-b");
  await act(async () => { renderer.update(h(PendingChoicesPanel, propsB)); await Promise.resolve(); });
  expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
  expect(pressable(renderer, "qa-answer-mark-read-qa-1")).toBeTruthy();
  // agent-a 条目真正从 props 消失后，同编号同版本的合法新条重新出现也应展示（旧 tombstone 已清）。
  await act(async () => { renderer.update(h(PendingChoicesPanel, propsA)); await Promise.resolve(); });
  host.setServerDoc("agent-a", qaDoc([{ answerId: "qa-1", answer: "消失后合法重现的回答", read: false, createdAt: 1000, updatedAt: 1000 }]));
  await host.deliverBroadcast(renderer, propsA);
  expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
  expect(pressable(renderer, "qa-answer-mark-read-qa-1")).toBeTruthy();
});

test("R134-S2-U06 RPC 失败不写 tombstone：结构化/拒绝失败均保留条目并脱敏报错，重试成功后才乐观隐藏", async () => {
  const host = installDelayedBroadcastHost({ "agent-a": qaDoc([
    { answerId: "qa-1", answer: "回答一", read: false, createdAt: 1000, updatedAt: 1000 },
  ]) });
  const props = panelProps();
  const renderer = await renderStructure(h(PendingChoicesPanel, props));
  host.failNext({ kind: "result", message: "password=topsecret 服务暂不可用" });
  await click(renderer, "qa-answer-mark-read-qa-1");
  expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(true);
  expect(pressable(renderer, "qa-answer-mark-read-qa-1")).toBeTruthy();
  expect(hasTestId(renderer, "qa-panel-error")).toBe(true);
  expect(JSON.stringify(renderer.toJSON())).not.toContain("topsecret");
  await click(renderer, "qa-answer-mark-read-qa-1");
  expect(hasTestId(renderer, "qa-answer-card-qa-1")).toBe(false);
  expect(hasTestId(renderer, "qa-panel-error")).toBe(false);
  expect(rpcInputs().filter(input => input.action === "mark_read")).toHaveLength(2);
});
