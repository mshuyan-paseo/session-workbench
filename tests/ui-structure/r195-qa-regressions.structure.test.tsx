import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure, assertCleanStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { QaFocusScreen } from "../../client/qa/qa-focus";
import { QaCuratedFocusScreen } from "../../client/qa/qa-curated-focus";
import { QaInboxPill } from "../../client/qa/qa-inbox";
import { QA_CONTROL_RPC_NAME, QA_TOPICS_METADATA_KEY, deriveReview, type QaDoc, type QaTopic } from "../../shared/qa-contract";
import { CHOICES_METADATA_KEY, CHOICES_RPC_NAME, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices";
import { QA_ANSWERS_METADATA_KEY, QA_ANSWERS_RPC_NAME, type QaAnswersDoc } from "../../shared/qa-answers";
import { clearChoiceDraftsForAgent } from "../../client/choices/draft-store";

/**
 * R195 真实退化回归锁（逐项先红后绿，各断言用户可见结果）：
 *  - seq34：仅存旧版 choices / qa-answers（无 v3 键）时，提交/标已读成功且胶囊隐藏后正常自动回主，
 *    不得停留在「该问答事项不存在或暂不可用」；
 *  - seq56：页面未关时，已标「已读」的话题收到同话题新助手回合（revision/turn 增加且 unread=true）
 *    必须立即复位为未读、✓已读按钮重新可点，无需退出重开；
 *  - seq57：某张卡一旦在本窗口被看到已完成（已提交/已撤回/外部处理），收到更旧快照重放（docRevision 倒退或同帧旧 choices）
 *    不得变回待确认、不得再次提交；
 *  - seq70：默认多选/单选取消到 0 项时，底栏「发送」须带清晰禁用无障碍原因（accessibilityHint / aria-description），
 *    且卡片状态槽位保持固定占位不卸载，卡片高度在勾选与取消之间稳定不跳动。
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
const host = { id: "host-r195", label: "Host R195" } as any;
const NOW = Date.now();

beforeEach(() => {
  resetHarness();
  clearChoiceDraftsForAgent("host-r195", "a1");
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
const flatStyle = (style: any): Record<string, any> => {
  if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean).map(flatStyle));
  if (typeof style === "function") return flatStyle(style({ pressed: false }));
  return style ?? {};
};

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
    version: 1, agentId: "a1", revision: 4, nextSeq: Math.max(0, ...topics.map(t => t.seq)), archivedAt: null,
    updatedAt: T, review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: Object.fromEntries(topics.map(t => [t.topicId, t])), ...over,
  };
  doc.review = deriveReview(doc, T, 1);
  return doc;
}

function choiceCard(id: string, over: Partial<StoredChoiceCard> = {}): StoredChoiceCard {
  return {
    cardId: id, inputKey: `k-${id}`, title: `确认事项 ${id}`, hint: "请确认", mode: "multi", allowNote: false,
    groups: [],
    items: [
      { id: "opt-a", label: "选项 A", defaultChecked: true },
      { id: "opt-b", label: "选项 B" },
    ],
    actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
    createdAt: NOW - 2000, expiresAt: NOW + 600_000, submission: null, resolved: null, ...over,
  } as StoredChoiceCard;
}

function choicesDoc(cards: StoredChoiceCard[], updatedAt = NOW): ChoicesDoc {
  return {
    version: 1, agentId: "a1", nextSeq: cards.length + 1, archivedAt: null, updatedAt,
    cards: Object.fromEntries(cards.map(c => [c.cardId, c])),
  };
}

test("R195 seq34-a：仅存旧版 choices 数据（无 v3 键）提交成功且广播先到清空胶囊后，必须正常自动回主，不得卡在「该问答事项不存在或暂不可用」", async () => {
  const legacy = choiceCard("c-legacy-1");
  const initialDoc = choicesDoc([legacy]);
  setAgent({ [CHOICES_METADATA_KEY]: initialDoc });
  const submittedCard: StoredChoiceCard = {
    ...legacy,
    submission: { action: "confirm", selectedIds: ["opt-a"], messageId: "m-legacy-1", submittedAt: NOW + 50, delivery: "sent", sendFailed: false },
  };
  const openAgent = vi.fn();
  const r = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
    navigation: { openAgent, openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  await act(async () => { await flush(); });
  expect(allText(r)).toContain("确认事项 c-legacy-1");

  // 真实链路：服务端提交成功先广播更新 metadata（activeIds -> []，胶囊隐藏），随后 RPC 返回成功回执。
  harness.rpcImpls[CHOICES_RPC_NAME] = async () => {
    setAgent({ [CHOICES_METADATA_KEY]: choicesDoc([submittedCard], NOW + 60) });
    // 触发一次 re-render 模拟广播先于 RPC 回执落到前端
    await act(async () => {
      r.update(h(QaFocusScreen, {
        agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
        navigation: { openAgent, openWorkspace: () => {} }, openScreen: vi.fn(),
      } as any));
      await flush();
    });
    return { ok: true, card: { ...submittedCard, state: "submitted" } };
  };

  const primary = byTestID(r.root, "qa-focus-primary").find((n: any) => typeof n.props.onPress === "function");
  expect(primary).toBeTruthy();
  await act(async () => { await primary!.props.onPress(); await flush(20); });

  // 验证胶囊已隐藏
  const pill = await renderStructure(h(QaInboxPill, { agentId: "a1", workspaceId: "w1", theme, layout: wide, host, openScreen: vi.fn(), openPopover: vi.fn() } as any));
  expect(pill.root.findAll((n: any) => n.type === "ComposerPill")).toHaveLength(0);
  await unmountStructure(pill);

  expect(openAgent, "纯旧版 choices 提交成功后必须自动调用 navigation.openAgent 回主").toHaveBeenCalledTimes(1);
  expect(allText(r), "绝不能停留在「该问答事项不存在或暂不可用」").not.toContain("该问答事项不存在或暂不可用");
  await unmountStructure(r);
});

test("R195 seq34-b：仅存旧版 qa-answers 数据（无 v3 键）标已读成功且旧键清空后，必须正常自动回主，不得卡在「该问答事项不存在或暂不可用」", async () => {
  const answersDoc: QaAnswersDoc = {
    version: 1, agentId: "a1", seq: 1,
    order: ["qa-1"],
    items: {
      "qa-1": {
        answerId: "qa-1", question: "旧版纯问答问题", answer: "这是旧版问答回答正文",
        createdAt: NOW - 1000, updatedAt: NOW, read: false, readAt: null,
      },
    },
  };
  setAgent({ [QA_ANSWERS_METADATA_KEY]: answersDoc });
  const openAgent = vi.fn();
  const r = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
    navigation: { openAgent, openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  await act(async () => { await flush(); });
  expect(allText(r)).toContain("这是旧版问答回答正文");

  harness.rpcImpls[QA_ANSWERS_RPC_NAME] = async () => {
    // 服务端移除最后一条后广播 metadata（order/items 清空，胶囊隐藏）
    setAgent({ [QA_ANSWERS_METADATA_KEY]: { ...answersDoc, order: [], items: {} } });
    await act(async () => {
      r.update(h(QaFocusScreen, {
        agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
        navigation: { openAgent, openWorkspace: () => {} }, openScreen: vi.fn(),
      } as any));
      await flush();
    });
    return { ok: true, unreadCount: 0, totalCount: 0 };
  };

  const markReadBtn = byTestID(r.root, "qa-mark-read").find((n: any) => typeof n.props.onPress === "function");
  expect(markReadBtn).toBeTruthy();
  await act(async () => { await markReadBtn!.props.onPress(); await flush(20); });

  const pill = await renderStructure(h(QaInboxPill, { agentId: "a1", workspaceId: "w1", theme, layout: wide, host, openScreen: vi.fn(), openPopover: vi.fn() } as any));
  expect(pill.root.findAll((n: any) => n.type === "ComposerPill")).toHaveLength(0);
  await unmountStructure(pill);

  expect(openAgent, "纯旧版 qa-answers 标已读成功后必须自动调用 navigation.openAgent 回主").toHaveBeenCalledTimes(1);
  expect(allText(r), "绝不能停留在「该问答事项不存在或暂不可用」").not.toContain("该问答事项不存在或暂不可用");
  await unmountStructure(r);
});

test("R195 seq56：页面未关时，已标「已读」的话题收到同话题新助手回合（revision/turn 增加且 unread=true）必须立即复位未读、✓已读重新可点", async () => {
  const t1 = topic(1, { title: "持续讨论话题", revision: 2, turnCount: 1, lastAssistantTurnId: "t-1", unreadAssistant: true });
  let currentDoc = qaDoc([t1], { revision: 2 });
  setAgent({ [QA_TOPICS_METADATA_KEY]: currentDoc });
  const rpcCalls: any[] = [];
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    rpcCalls.push(structuredClone(input));
    if (input.action === "get_topic") {
      const cur = currentDoc.topics[input.topicId]!;
      return {
        ok: true, topicMeta: cur, nextCursor: null, source: "archive", contextComplete: true,
        rounds: cur.turnCount === 1
          ? [{ turnId: "t-1", roundSeq: 1, blocks: [{ kind: "text", role: "assistant", text: "第一回合助手回答" }] }]
          : [
              { turnId: "t-1", roundSeq: 1, blocks: [{ kind: "text", role: "assistant", text: "第一回合助手回答" }] },
              { turnId: "t-2", roundSeq: 2, blocks: [{ kind: "text", role: "assistant", text: "第二回合新助手回答" }] },
            ],
      };
    }
    if (input.action === "mark_read") {
      const cur = currentDoc.topics[input.topicId]!;
      const nextT = { ...cur, unreadAssistant: false, settledAt: NOW + 100, revision: cur.revision + 1, updatedAt: NOW + 100 };
      currentDoc = qaDoc([nextT], { revision: currentDoc.revision + 1, readUpToSeq: 1 });
      setAgent({ [QA_TOPICS_METADATA_KEY]: currentDoc });
      return { ok: true, action: "mark_read", topicRevision: nextT.revision, remainingActionable: 0, nextTopicId: null };
    }
    return { ok: true };
  };

  const r = await renderStructure(h(QaCuratedFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
    navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  await act(async () => { await flush(); });

  // 第一次点击 ✓已读
  const readBtn = () => byTestID(r.root, "qa-mark-read").find((n: any) => typeof n.props.onPress === "function")!;
  expect(readBtn().props.disabled).not.toBe(true);
  await act(async () => { await readBtn().props.onPress(); await flush(20); });
  await act(async () => {
    r.update(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
    } as any));
    await flush();
  });
  expect(byTestID(r.root, "qa-entry-status-qa-1").length, "标已读后显示已读").toBeGreaterThan(0);
  expect(readBtn().props.disabled, "标已读后按钮暂不可点").toBe(true);

  // 页面未关，服务端同话题 qa-1 收到新助手回合：revision 3->4, turnCount 1->2, lastAssistantTurnId t-2, unreadAssistant=true
  const t1NewRound = topic(1, {
    title: "持续讨论话题", revision: 4, turnCount: 2, turnIds: ["t-1", "t-2"],
    lastAssistantTurnId: "t-2", unreadAssistant: true, settledAt: null, updatedAt: NOW + 500,
  });
  currentDoc = qaDoc([t1NewRound], { revision: 4, readUpToSeq: 1 });
  setAgent({ [QA_TOPICS_METADATA_KEY]: currentDoc });
  await act(async () => {
    r.update(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
    } as any));
    await flush(24);
  });

  expect(byTestID(r.root, "qa-entry-status-qa-1"), "收到同话题新助手回合后不得继续被旧已读盖住").toHaveLength(0);
  expect(readBtn().props.disabled, "收到同话题新助手回合后 ✓已读 按钮必须立即重新可点").not.toBe(true);
  expect(allText(r)).toContain("第二回合新助手回答");

  // 再次点击 ✓已读 必须以新 revision=4 正常提交
  await act(async () => { await readBtn().props.onPress(); await flush(20); });
  const markReads = rpcCalls.filter(c => c.action === "mark_read");
  expect(markReads).toHaveLength(2);
  expect(markReads[1]).toMatchObject({ topicId: "qa-1", expectedRevision: 4 });
  await unmountStructure(r);
});

test("R195 seq57（客户端）：本窗口已观测到卡片已完成（已提交/已撤回），收到更旧快照重放不得变回待确认或允许再次提交", async () => {
  const pendingCard = choiceCard("c-57");
  const submittedCard: StoredChoiceCard = {
    ...pendingCard,
    submission: { action: "confirm", selectedIds: ["opt-a"], messageId: "m-57", submittedAt: NOW + 100, delivery: "sent", sendFailed: false },
  };
  const withdrawnCard: StoredChoiceCard = {
    ...choiceCard("c-58"),
    resolved: { at: NOW + 100, reason: "withdrawn" },
  };
  const pendingCard2 = choiceCard("c-58");

  const staleTopic = topic(1, {
    title: "旧快照待确认话题", revision: 2, unreadAssistant: true,
    awaiting: { cardIds: ["c-57", "c-58"], expiresAt: NOW + 600_000 },
    cardBindings: [
      { cardId: "c-57", callId: "call-57", turnId: "t-1", attachedAt: NOW },
      { cardId: "c-58", callId: "call-58", turnId: "t-1", attachedAt: NOW },
    ],
  });
  const staleQaDoc = qaDoc([staleTopic], { revision: 2 });
  const staleChoicesDoc = choicesDoc([pendingCard, pendingCard2], NOW);

  const settledTopic = topic(1, {
    title: "旧快照待确认话题", revision: 5, unreadAssistant: false, settledAt: NOW + 100,
    awaiting: null,
    cardBindings: staleTopic.cardBindings,
  });
  const freshQaDoc = qaDoc([settledTopic], { revision: 5 });
  const freshChoicesDoc = choicesDoc([submittedCard, withdrawnCard], NOW + 100);

  // 打开窗口时先处于待确认状态（c-57、c-58 进入 retained 列表），随后外部/本窗口完成变为 rev=5
  setAgent({ [QA_TOPICS_METADATA_KEY]: staleQaDoc, [CHOICES_METADATA_KEY]: staleChoicesDoc });
  const submitBatchCalls: any[] = [];
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return { ok: true, topicMeta: staleTopic, nextCursor: null, source: "archive", contextComplete: true, rounds: [{ turnId: "t-1", blocks: [{ kind: "text", role: "assistant", text: "请确认" }] }] };
    }
    if (input.action === "submit_batch") submitBatchCalls.push(structuredClone(input));
    return { ok: true };
  };

  const r = await renderStructure(h(QaCuratedFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
    navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  await act(async () => { await flush(); });

  // 权威新快照到达：docRevision=5，c-57 已提交、c-58 已撤回
  setAgent({ [QA_TOPICS_METADATA_KEY]: freshQaDoc, [CHOICES_METADATA_KEY]: freshChoicesDoc });
  await act(async () => {
    r.update(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
    } as any));
    await flush();
  });
  expect(allText(r)).toContain("已提交");
  expect(allText(r)).toContain("已撤回");

  // 乱序重放更旧快照（docRevision=2，c-57/c-58 均处于 awaiting 且无 submission/resolved）
  setAgent({ [QA_TOPICS_METADATA_KEY]: staleQaDoc, [CHOICES_METADATA_KEY]: staleChoicesDoc });
  await act(async () => {
    r.update(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
    } as any));
    await flush();
  });

  const checkboxes = r.root.findAll((n: any) => n.props?.accessibilityRole === "checkbox");
  expect(checkboxes, "收到更旧快照重放后，已完成/已撤回卡绝不能复活成可勾选待确认卡").toHaveLength(0);
  expect(allText(r)).toContain("已提交");
  expect(allText(r)).toContain("已撤回");
  const send = byTestID(r.root, "qa-followup-send").find((n: any) => typeof n.props.onPress === "function")!;
  expect(send.props.disabled, "旧快照重放后底栏发送按钮必须保持禁用，不得允许再次提交").toBe(true);
  expect(submitBatchCalls).toHaveLength(0);
  await unmountStructure(r);
});

test("R195 seq70：默认多选取消到 0 项时，底栏「发送」须带清晰禁用无障碍原因且卡片状态占位稳定不跳动", async () => {
  const multiCard = choiceCard("c-70", { mode: "multi", items: [{ id: "opt-a", label: "选项 A", defaultChecked: true }, { id: "opt-b", label: "选项 B" }] });
  const t1 = topic(1, {
    title: "默认多选卡片",
    awaiting: { cardIds: ["c-70"], expiresAt: NOW + 600_000 },
    cardBindings: [{ cardId: "c-70", callId: "call-70", turnId: "t-1", attachedAt: NOW }],
  });
  setAgent({ [QA_TOPICS_METADATA_KEY]: qaDoc([t1]), [CHOICES_METADATA_KEY]: choicesDoc([multiCard]) });
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return { ok: true, topicMeta: t1, nextCursor: null, source: "archive", contextComplete: true, rounds: [{ turnId: "t-1", blocks: [{ kind: "text", role: "assistant", text: "请选择" }] }] };
    }
    return { ok: true };
  };

  const r = await renderStructure(h(QaCuratedFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
    navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  await act(async () => { await flush(); });

  const send = () => byTestID(r.root, "qa-followup-send").find((n: any) => typeof n.props.onPress === "function")!;
  const statusSlot = () => byTestID(r.root, "qa-focus-card-status-slot-c-70").find((n: any) => typeof n.type === "string");
  expect(send().props.disabled).not.toBe(true);
  expect(send().props.accessibilityHint).toBeUndefined();
  expect(statusSlot(), "勾选态应存在固定高度状态槽位以防高度跳动").toBeTruthy();
  const minHeightWhenChecked = Number(flatStyle(statusSlot()!.props.style).minHeight ?? 0);
  expect(minHeightWhenChecked).toBeGreaterThanOrEqual(14);
  expect(allText(r)).toContain("将一并发送");

  // 取消默认勾选到 0 项
  const optA = byLabel(r.root, "选项 A")[0]!;
  await act(async () => { await optA.props.onPress(); await flush(); });

  expect(send().props.disabled, "0 项勾选时底栏发送禁用").toBe(true);
  expect(send().props.accessibilityHint, "0 项勾选时底栏发送必须带清晰的禁用无障碍原因").toBe("请至少勾选一项后再提交");
  expect(statusSlot(), "取消勾选到 0 项时状态槽位仍保持挂载占位，防止卡片高度塌陷跳动").toBeTruthy();
  expect(Number(flatStyle(statusSlot()!.props.style).minHeight ?? 0)).toBe(minHeightWhenChecked);
  expect(allText(r)).not.toContain("将一并发送");
  assertCleanStructure(r.toJSON());
  await unmountStructure(r);
});

test("R191 F-03 seq57 终态锁区分在途与权威终态：queued/pending 允许被权威 failed 与 sent 覆盖、绝不吞掉失败且支持同屏重试", async () => {
  const { applyMonotonicQaSnapshot, createMonotonicQaSnapshotState } = await import("../../client/qa/qa-focus-guards");
  const baseCard = choiceCard("c-59", {
    mode: "single",
    items: [{ id: "opt-a", label: "选项 A", defaultChecked: true }, { id: "opt-b", label: "选项 B" }],
  });
  const baseTopic = topic(1, {
    title: "在途失败回翻测试",
    revision: 2,
    awaiting: { cardIds: ["c-59"], expiresAt: NOW + 600_000 },
    cardBindings: [{ cardId: "c-59", callId: "call-59", turnId: "t-1", attachedAt: NOW }],
  });

  // 1) queued -> failed：不得吞掉权威 failed
  const st1 = createMonotonicQaSnapshotState("a1");
  const queuedCard = {
    ...baseCard,
    submission: { action: "confirm", selectedIds: ["opt-a"], messageId: "msg-59", submittedAt: NOW + 10, delivery: "queued" as const, sendFailed: false },
  };
  const failedCard = {
    ...baseCard,
    submission: { action: "confirm", selectedIds: ["opt-a"], messageId: "msg-59", submittedAt: NOW + 10, delivery: "failed" as const, sendFailed: true },
  };
  const queuedTopic = topic(1, { ...baseTopic, revision: 3, unreadAssistant: false, awaiting: null, settledAt: NOW + 10 });
  const failedTopic = topic(1, { ...baseTopic, revision: 4, unreadAssistant: true, awaiting: { cardIds: ["c-59"], expiresAt: NOW + 600_000 }, settledAt: null });

  applyMonotonicQaSnapshot(st1, "a1", qaDoc([queuedTopic], { revision: 3 }), choicesDoc([queuedCard], NOW + 10), NOW + 20);
  // 更旧快照（docRevision=2 退回 awaiting）仍须被拦住不复活
  const staleDuringQueue = applyMonotonicQaSnapshot(st1, "a1", qaDoc([baseTopic], { revision: 2 }), choicesDoc([baseCard], NOW), NOW + 25);
  expect(staleDuringQueue.choicesDoc?.cards["c-59"]?.submission?.delivery).toBe("queued");

  // 权威失败到达（docRevision=4）：必须真实放行 failed 与 awaiting，绝不能被 queued 吞掉
  const afterFail = applyMonotonicQaSnapshot(st1, "a1", qaDoc([failedTopic], { revision: 4 }), choicesDoc([failedCard], NOW + 30), NOW + 35);
  expect(afterFail.choicesDoc?.cards["c-59"]?.submission?.delivery, "queued -> failed 必须放行权威失败").toBe("failed");
  expect(afterFail.choicesDoc?.cards["c-59"]?.submission?.sendFailed).toBe(true);
  expect(afterFail.qaDoc?.topics["qa-1"]?.awaiting?.cardIds).toEqual(["c-59"]);

  // 2) pending -> failed：同样不得吞掉权威 failed
  const st2 = createMonotonicQaSnapshotState("a1");
  const pendingCard = {
    ...baseCard,
    submission: { action: "confirm", selectedIds: ["opt-a"], messageId: "msg-59p", submittedAt: NOW + 10, delivery: "pending" as const, sendFailed: false },
  };
  applyMonotonicQaSnapshot(st2, "a1", qaDoc([queuedTopic], { revision: 3 }), choicesDoc([pendingCard], NOW + 10), NOW + 20);
  const afterPendingFail = applyMonotonicQaSnapshot(st2, "a1", qaDoc([failedTopic], { revision: 4 }), choicesDoc([failedCard], NOW + 30), NOW + 35);
  expect(afterPendingFail.choicesDoc?.cards["c-59"]?.submission?.delivery, "pending -> failed 必须放行权威失败").toBe("failed");
  expect(afterPendingFail.choicesDoc?.cards["c-59"]?.submission?.sendFailed).toBe(true);

  // 3) queued -> sent，之后收到更旧 failed/awaiting 快照不得再退回
  const st3 = createMonotonicQaSnapshotState("a1");
  const sentCard = {
    ...baseCard,
    submission: { action: "confirm", selectedIds: ["opt-a"], messageId: "msg-59s", submittedAt: NOW + 10, delivery: "sent" as const, sendFailed: false },
  };
  const sentTopic = topic(1, { ...baseTopic, revision: 4, unreadAssistant: false, awaiting: null, settledAt: NOW + 30 });
  applyMonotonicQaSnapshot(st3, "a1", qaDoc([queuedTopic], { revision: 3 }), choicesDoc([queuedCard], NOW + 10), NOW + 20);
  const afterSent = applyMonotonicQaSnapshot(st3, "a1", qaDoc([sentTopic], { revision: 4 }), choicesDoc([sentCard], NOW + 30), NOW + 35);
  expect(afterSent.choicesDoc?.cards["c-59"]?.submission?.delivery, "queued -> sent 正常收敛终态").toBe("sent");
  const replayStaleAfterSent = applyMonotonicQaSnapshot(st3, "a1", qaDoc([baseTopic], { revision: 4 }), choicesDoc([baseCard], NOW + 35), NOW + 40);
  expect(replayStaleAfterSent.choicesDoc?.cards["c-59"]?.submission?.delivery, "权威 sent 锁定后同 revision 退回 awaiting 必须被挡住").toBe("sent");

  // 4) 真实 QaCuratedFocusScreen 端到端：先展示 awaiting → 入站 queued → 入站权威 failed → 界面清晰显示失败且同屏可点发送重试
  const retryCalls: any[] = [];
  setAgent({ [QA_TOPICS_METADATA_KEY]: qaDoc([baseTopic], { revision: 2 }), [CHOICES_METADATA_KEY]: choicesDoc([baseCard], NOW) });
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return { ok: true, topicMeta: baseTopic, nextCursor: null, source: "archive", contextComplete: true, rounds: [{ turnId: "t-1", blocks: [{ kind: "text", role: "assistant", text: "请确认" }] }] };
    }
    if (input.action === "submit_batch") {
      retryCalls.push(structuredClone(input));
      return { ok: true, action: "submit_batch", delivery: "queued", messageId: "msg-retry-1", remainingActionable: 0, topicRevision: 5 };
    }
    return { ok: true };
  };
  const r = await renderStructure(h(QaCuratedFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
    navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  await act(async () => { await flush(); });

  // 入站 queued
  setAgent({ [QA_TOPICS_METADATA_KEY]: qaDoc([queuedTopic], { revision: 3 }), [CHOICES_METADATA_KEY]: choicesDoc([queuedCard], NOW + 10) });
  await act(async () => {
    r.update(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
    } as any));
    await flush();
  });

  // 入站权威 failed：不得继续伪装「已提交」，必须显示失败提示并允许同屏点击发送重试
  setAgent({ [QA_TOPICS_METADATA_KEY]: qaDoc([failedTopic], { revision: 4 }), [CHOICES_METADATA_KEY]: choicesDoc([failedCard], NOW + 30) });
  await act(async () => {
    r.update(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
    } as any));
    await flush();
  });

  expect(allText(r), "权威 failed 回翻必须展示可重试失败提示，绝不能被 queued 终态锁吞掉").toContain("发送失败，可重新发送");
  const sendBtn = byTestID(r.root, "qa-followup-send").find((n: any) => typeof n.props.onPress === "function")!;
  expect(sendBtn.props.disabled, "失败回翻后底栏发送必须恢复可点以同屏重试").not.toBe(true);
  await act(async () => { await sendBtn.props.onPress(); await flush(16); });
  expect(retryCalls).toHaveLength(1);
  expect(retryCalls[0].cards).toEqual([{ cardId: "c-59", actionId: "confirm", selectedIds: ["opt-a"] }]);
  await unmountStructure(r);
});

test("R191 F-04 客户端冷重启恢复：重开专注页从服务端持久化账本识别未决 pending 带图提交，提供查询状态与放弃待确认出口", async () => {
  const t1 = topic(1, { title: "冷重启待确认恢复", unreadAssistant: true, revision: 2 });
  const pendingSubmissionId = "qis_cold_restart_pending_01";
  const pendingLedger = {
    version: 1,
    agentId: "a1",
    updatedAt: NOW + 20,
    submissions: [{
      submissionId: pendingSubmissionId,
      messageId: "session-workbench:qa:follow:qa-1:batch-cold-s-1234",
      contentHash: "a".repeat(64),
      kind: "image",
      status: "pending",
      createdAt: NOW + 10,
      updatedAt: NOW + 20,
      submittedAt: NOW + 10,
    }],
  };
  setAgent({
    [QA_TOPICS_METADATA_KEY]: qaDoc([t1], { revision: 2 }),
    "session-workbench-qa-image-submissions": pendingLedger,
  });
  const reconcileCalls: any[] = [];
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return { ok: true, topicMeta: t1, nextCursor: null, source: "archive", contextComplete: true, rounds: [{ turnId: "t-1", blocks: [{ kind: "text", role: "assistant", text: "请看图" }] }] };
    }
    if (input.action === "reconcile_pending_image") {
      reconcileCalls.push(structuredClone(input));
      if (input.mode === "abandon") {
        setAgent({
          [QA_TOPICS_METADATA_KEY]: qaDoc([t1], { revision: 2 }),
          "session-workbench-qa-image-submissions": {
            ...pendingLedger,
            updatedAt: NOW + 40,
            submissions: [{ ...pendingLedger.submissions[0], status: "failed", failureReason: "user_abandoned", updatedAt: NOW + 40 }],
          },
        });
        return { ok: true, action: "reconcile_pending_image", delivery: "failed", submissionId: pendingSubmissionId, topicRevision: 2, remainingActionable: 1 };
      }
      return { ok: true, action: "reconcile_pending_image", delivery: "unknown", submissionId: pendingSubmissionId, topicRevision: 2, remainingActionable: 1 };
    }
    return { ok: true };
  };

  const r = await renderStructure(h(QaCuratedFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
    navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
  } as any));
  await act(async () => { await flush(); });

  expect(byTestID(r.root, "qa-pending-notice").length, "冷重启重开后必须从服务端持久账本恢复待确认提示").toBeGreaterThan(0);
  const checkBtn = byTestID(r.root, "qa-pending-check").find((n: any) => typeof n.props.onPress === "function");
  const abandonBtn = byTestID(r.root, "qa-pending-abandon").find((n: any) => typeof n.props.onPress === "function");
  expect(checkBtn, "必须提供查询状态按钮").toBeTruthy();
  expect(abandonBtn, "必须提供受控放弃待确认按钮").toBeTruthy();

  await act(async () => { await checkBtn!.props.onPress(); await flush(12); });
  expect(reconcileCalls).toHaveLength(1);
  expect(reconcileCalls[0]).toMatchObject({ agentId: "a1", action: "reconcile_pending_image", submissionId: pendingSubmissionId, mode: "check" });

  await act(async () => { await abandonBtn!.props.onPress(); await flush(12); });
  expect(reconcileCalls).toHaveLength(2);
  expect(reconcileCalls[1]).toMatchObject({ agentId: "a1", action: "reconcile_pending_image", submissionId: pendingSubmissionId, mode: "abandon" });
  await act(async () => {
    r.update(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
      navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
    } as any));
    await flush();
  });
  expect(byTestID(r.root, "qa-pending-abandon")).toHaveLength(0);
  await unmountStructure(r);
});
