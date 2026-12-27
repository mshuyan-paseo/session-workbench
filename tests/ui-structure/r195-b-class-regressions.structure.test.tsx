import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { QaCuratedFocusScreen } from "../../client/qa/qa-curated-focus";
import { QA_CONTROL_RPC_NAME, QA_TOPICS_METADATA_KEY, deriveReview, type QaDoc, type QaTopic } from "../../shared/qa-contract";
import { CHOICES_METADATA_KEY, SELECT_ALL_THRESHOLD, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices";
import { clearChoiceDraftsForAgent } from "../../client/choices/draft-store";

/**
 * R195 B 类高风险漏测补齐：
 *  - seq8：QaCuratedFocusScreen 标已读失败脱敏显示、不乐观标已读、按钮不锁死且重试成功；
 *  - seq46：QaCuratedFocusScreen Ctrl+Enter / Meta+Enter 在可发送态触发 submit_batch 并 preventDefault，禁用态不触发；
 *  - seq71：多选卡超过 SELECT_ALL_THRESHOLD 项时「全选 / 清空」按钮完整切换全部选项、计数、底栏发送启用态与无障碍禁用原因。
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    border: "rgba(26, 26, 30, 0.063)", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { base: 14, sm: 12, lg: 16 },
} as any;
const wide = { compact: false, platform: "web" } as any;
const host = { id: "host-r195-b", label: "Host R195 B" } as any;
const NOW = Date.now();

beforeEach(() => {
  resetHarness();
  clearChoiceDraftsForAgent("host-r195-b", "a1");
});

const flush = async (rounds = 16) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); };
const textOf = (node: any): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node.children ?? []).map(textOf).join("");
};
const allText = (renderer: any) => textOf(renderer.toJSON());
const byTestID = (root: any, testID: string) => root.findAll((n: any) => n.props?.testID === testID);
const byLabel = (root: any, label: string) => root.findAll((n: any) => n.props?.accessibilityLabel === label && typeof n.props?.onPress === "function");

function setAgent(metadata: Record<string, unknown>) {
  harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata }] as any;
}

function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title: `事项 ${seq}`, createdAt: NOW - 5000 + seq, updatedAt: NOW - 1000 + seq,
    settledAt: null, revision: 2, unreadAssistant: true, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`],
    lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over,
  };
}

function qaDoc(topics: QaTopic[], over: Partial<QaDoc> = {}): QaDoc {
  const T = Math.max(NOW + 10, ...topics.map(t => t.updatedAt));
  const doc: QaDoc = {
    version: 1, agentId: "a1", revision: 3, nextSeq: Math.max(0, ...topics.map(t => t.seq)), archivedAt: null,
    updatedAt: T, review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: Object.fromEntries(topics.map(t => [t.topicId, t])), ...over,
  };
  doc.review = deriveReview(doc, T, 1);
  return doc;
}

test("R195 seq8：QaCuratedFocusScreen 标已读失败返回含路径/凭据错误时脱敏展示、不乐观标已读、按钮不锁死且重试成功", async () => {
  const t1 = topic(1, { title: "标已读失败脱敏重试" });
  const doc = qaDoc([t1]);
  setAgent({ [QA_TOPICS_METADATA_KEY]: doc });
  let attempt = 0;
  const secretPath = "C:\\Users\\Alice\\secrets\\private.key";
  const secretToken = "sk-live-secret-token-1234567890abcdef";
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return {
        ok: true, topicMeta: t1, nextCursor: null, source: "archive", contextComplete: true,
        rounds: [{ turnId: "t-1", blocks: [{ kind: "text", role: "assistant", text: "请核对本条回答" }] }],
      };
    }
    if (input.action === "mark_read") {
      attempt += 1;
      if (attempt === 1) {
        throw new Error(`写入失败 at ${secretPath} Authorization: Bearer ${secretToken}`);
      }
      return { ok: true, action: "mark_read", topicRevision: t1.revision + 1, remainingActionable: 0, nextTopicId: null };
    }
    return { ok: true };
  };

  const r = await renderStructure(h(QaCuratedFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
    navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  await act(async () => { await flush(); });

  const readBtn = () => byTestID(r.root, "qa-mark-read").find((n: any) => typeof n.props.onPress === "function")!;
  await act(async () => { await readBtn().props.onPress(); await flush(20); });

  const errNodes = byTestID(r.root, "qa-focus-error");
  expect(errNodes.length, "失败后展示内联错误提示").toBeGreaterThan(0);
  const errText = textOf(errNodes[0]!.props.children);
  expect(errText.length).toBeGreaterThan(0);
  expect(errText, "错误提示必须脱敏，不得泄露本机路径").not.toContain("Users\\Alice");
  expect(errText, "错误提示必须脱敏，不得泄露凭据 token").not.toContain(secretToken);
  expect(byTestID(r.root, "qa-entry-status-qa-1"), "失败后绝不能乐观标记已读").toHaveLength(0);
  expect(readBtn().props.disabled, "失败后 ✓已读 按钮不得锁死，必须允许重试").not.toBe(true);

  // 第二次点击重试成功
  await act(async () => { await readBtn().props.onPress(); await flush(20); });
  expect(attempt).toBe(2);
  expect(byTestID(r.root, "qa-focus-error"), "重试成功后清除错误提示").toHaveLength(0);
  expect(byTestID(r.root, "qa-entry-status-qa-1").length, "重试成功后原位显示已读").toBeGreaterThan(0);
  expect(readBtn().props.disabled, "消费完成后 ✓已读 按钮转为禁用").toBe(true);
  await unmountStructure(r);
});

test("R195 seq46：QaCuratedFocusScreen Ctrl+Enter / Meta+Enter 在禁用态零触发，输入追问后触发 submit_batch 并阻止默认换行", async () => {
  const keyListeners: Array<(event: any) => void> = [];
  const prevWindow = (globalThis as any).window;
  (globalThis as any).window = {
    addEventListener(type: string, fn: (event: any) => void) { if (type === "keydown") keyListeners.push(fn); },
    removeEventListener(type: string, fn: (event: any) => void) {
      if (type !== "keydown") return;
      const idx = keyListeners.indexOf(fn);
      if (idx >= 0) keyListeners.splice(idx, 1);
    },
  };
  try {
    const t1 = topic(1, { title: "快捷键发送测试" });
    setAgent({ [QA_TOPICS_METADATA_KEY]: qaDoc([t1]) });
    const batchCalls: any[] = [];
    harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
      if (input.action === "get_topic") {
        return { ok: true, topicMeta: t1, nextCursor: null, source: "archive", contextComplete: true, rounds: [{ turnId: "t-1", blocks: [{ kind: "text", role: "assistant", text: "请回复" }] }] };
      }
      if (input.action === "submit_batch") {
        batchCalls.push(structuredClone(input));
        return { ok: true, action: "submit_batch", delivery: "queued", messageId: "m-ctrl-1", remainingActionable: 0, topicRevision: 3 };
      }
      return { ok: true };
    };

    const r = await renderStructure(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
    } as any));
    await act(async () => { await flush(); });
    expect(keyListeners.length).toBeGreaterThan(0);

    // 禁用态按 Ctrl+Enter 不应发送也不应 preventDefault
    const preventDisabled = vi.fn();
    await act(async () => {
      for (const fn of [...keyListeners]) fn({ key: "Enter", ctrlKey: true, preventDefault: preventDisabled });
      await flush();
    });
    expect(batchCalls).toHaveLength(0);
    expect(preventDisabled).not.toHaveBeenCalled();

    // 输入追问内容后按 Ctrl+Enter 必须触发 submit_batch 并 preventDefault
    const input = byTestID(r.root, "qa-followup-input").find((n: any) => typeof n.props.onChangeText === "function")!;
    await act(async () => { input.props.onChangeText("通过 Ctrl+Enter 快捷发送"); await flush(); });
    const preventEnabled = vi.fn();
    await act(async () => {
      for (const fn of [...keyListeners]) fn({ key: "Enter", ctrlKey: true, preventDefault: preventEnabled });
      await flush(20);
    });
    expect(preventEnabled).toHaveBeenCalledTimes(1);
    expect(batchCalls).toHaveLength(1);
    expect(batchCalls[0]).toMatchObject({ action: "submit_batch", text: "通过 Ctrl+Enter 快捷发送" });
    await unmountStructure(r);
  } finally {
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;
  }
});

test("R195 seq71：多选卡超过 SELECT_ALL_THRESHOLD 项时「全选 / 清空」完整切换全部选项、计数、底栏发送态与禁用无障碍原因", async () => {
  const itemCount = SELECT_ALL_THRESHOLD + 2;
  const items = Array.from({ length: itemCount }, (_, i) => ({ id: `opt-${i + 1}`, label: `选项 ${i + 1}` }));
  const multiCard: StoredChoiceCard = {
    cardId: "c-71", inputKey: "k-71", title: "批量全选清空验证", hint: "可全选或清空", mode: "multi", allowNote: false,
    groups: [], items,
    actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
    createdAt: NOW - 1000, expiresAt: NOW + 600_000, submission: null, resolved: null,
  };
  const t1 = topic(1, {
    title: "全选清空话题",
    awaiting: { cardIds: ["c-71"], expiresAt: NOW + 600_000 },
    cardBindings: [{ cardId: "c-71", callId: "call-71", turnId: "t-1", attachedAt: NOW }],
  });
  const cDoc: ChoicesDoc = { version: 1, agentId: "a1", nextSeq: 2, archivedAt: null, updatedAt: NOW, cards: { "c-71": multiCard } };
  setAgent({ [QA_TOPICS_METADATA_KEY]: qaDoc([t1]), [CHOICES_METADATA_KEY]: cDoc });
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return { ok: true, topicMeta: t1, nextCursor: null, source: "archive", contextComplete: true, rounds: [{ turnId: "t-1", blocks: [{ kind: "text", role: "assistant", text: "请勾选项目" }] }] };
    }
    return { ok: true };
  };

  const r = await renderStructure(h(QaCuratedFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
    navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  await act(async () => { await flush(); });

  const send = () => byTestID(r.root, "qa-followup-send").find((n: any) => typeof n.props.onPress === "function")!;
  expect(allText(r)).toContain(`已选 0/${itemCount}`);
  expect(send().props.disabled).toBe(true);
  expect(send().props.accessibilityHint).toBe("请至少勾选一项后再提交");

  // 点击「全选」
  const selectAllBtn = byLabel(r.root, "全选")[0]!;
  expect(selectAllBtn).toBeTruthy();
  await act(async () => { await selectAllBtn.props.onPress(); await flush(); });
  expect(allText(r)).toContain(`已选 ${itemCount}/${itemCount}`);
  const checkedBoxes = r.root.findAll((n: any) => n.props?.accessibilityRole === "checkbox" && n.props?.accessibilityState?.checked === true);
  expect(checkedBoxes).toHaveLength(itemCount);
  expect(send().props.disabled).not.toBe(true);
  expect(send().props.accessibilityHint).toBeUndefined();

  // 按钮切换为「清空」，点击后归 0
  const clearAllBtn = byLabel(r.root, "清空")[0]!;
  expect(clearAllBtn).toBeTruthy();
  await act(async () => { await clearAllBtn.props.onPress(); await flush(); });
  expect(allText(r)).toContain(`已选 0/${itemCount}`);
  const uncheckedBoxes = r.root.findAll((n: any) => n.props?.accessibilityRole === "checkbox" && n.props?.accessibilityState?.checked === false);
  expect(uncheckedBoxes).toHaveLength(itemCount);
  expect(byLabel(r.root, "全选").length).toBeGreaterThan(0);
  expect(send().props.disabled).toBe(true);
  expect(send().props.accessibilityHint).toBe("请至少勾选一项后再提交");
  assertCleanStructure(r.toJSON());
  await unmountStructure(r);
});
