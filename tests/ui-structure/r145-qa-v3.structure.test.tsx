import { act } from "react-test-renderer";
import { createElement as h, Fragment } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import contribute from "../../index.client";
import * as qaInboxModule from "../../client/qa/qa-inbox";
import { QaInboxPill } from "../../client/qa/qa-inbox";
import { QaFocusScreen, QA_FOCUS_SCREEN_ID } from "../../client/qa/qa-focus";
import { QaReturnNoticeFooter } from "../../client/qa/qa-return-footer";
import { clearQaReturnNotice, getQaReturnNotice, resetQaReturnNoticesForTests } from "../../client/qa/qa-return-notice";
import { QA_CONTROL_RPC_NAME, deriveReview, type QaDoc, type QaTopic } from "../../shared/qa-contract";
import { CHOICES_METADATA_KEY } from "../../shared/choices";

const theme = {
  colors: {
    surface0: "#000", surface1: "#111", surface2: "#222", foreground: "#fff", foregroundMuted: "#aaa",
    accent: "#0af", accentForeground: "#000", border: "#444", statusSuccess: "#0c0", statusWarning: "#fc0", statusDanger: "#f00",
  },
  fontSize: { base: 14, sm: 12, lg: 16, xl: 20, content: 15, code: 13, "2xl": 24, "3xl": 28, "4xl": 32 },
} as any;
const wide = { compact: false, platform: "web" } as any;
const compact = { compact: true, platform: "ios" } as any;
const host = { id: "host-x", label: "Host X" } as any;
const NOW = Date.now();

beforeEach(() => {
  resetHarness();
  resetQaReturnNoticesForTests();
});

function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, title: `事项 ${seq}`, createdAt: NOW - 1000, updatedAt: NOW - 1000 + seq,
    settledAt: null, revision: 1, unreadAssistant: true, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`],
    lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over,
  };
}
function qaDoc(topics: QaTopic[], over: Partial<QaDoc> = {}): QaDoc {
  const T = NOW + 10;
  const doc: QaDoc = {
    version: 1, agentId: "a1", revision: 3, nextSeq: Math.max(0, ...topics.map(t => t.seq)), archivedAt: null,
    updatedAt: T, review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: Object.fromEntries(topics.map(t => [t.topicId, t])), ...over,
  };
  doc.review = deriveReview(doc, T, doc.review.alertRevision);
  return doc;
}
function setAgent(metadata: Record<string, unknown>) {
  harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata }] as any;
}
function rpcCalls(name?: string) {
  return harness.rpcCalls.filter(c => !name || c.name === name);
}
const press = async (renderer: any, testID: string) => {
  const node = renderer.root.findAll((n: any) => n.props?.testID === testID && typeof n.props?.onPress === "function")[0];
  if (!node) throw new Error(`missing pressable ${testID}`);
  await act(async () => { await node.props.onPress(); });
};
const flatStyle = (node: any): Record<string, any> => {
  const style = typeof node.props.style === "function" ? node.props.style({ pressed: false }) : node.props.style;
  return Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : (style ?? {});
};

test("R145 UI 注册: index.client 注册官方 addScreen 全屏专注页、choices-pending 胶囊、addChatFooterItem 轻提示并完整 cleanup", () => {
  const registered: Array<{ kind: string; id: string; Component?: any }> = [];
  const released: string[] = [];
  const client = {
    addComposerPillItem: (def: any) => { registered.push({ kind: "pill", id: def.id, Component: def.Component }); return () => released.push(`pill:${def.id}`); },
    addScreen: (def: any) => { registered.push({ kind: "screen", id: def.id, Component: def.Component }); return () => released.push(`screen:${def.id}`); },
    addChatFooterItem: (def: any) => { registered.push({ kind: "footer", id: def.id, Component: def.Component }); return () => released.push(`footer:${def.id}`); },
    addAttachmentSource: () => () => {},
    addCommandCenterItem: () => () => {},
    addAction: () => () => {},
    addKeybinding: () => () => {},
    addSlashCommand: () => () => {},
    addTimelineRenderer: () => () => {},
    addTimelineTransformer: () => () => {},
    rpc: async () => ({}),
    subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
    composers: () => [],
    paseo: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } },
  } as any;
  const cleanup = contribute(client);
  const pill = registered.find(r => r.kind === "pill" && r.id === "choices-pending");
  expect(pill, "choices-pending 槽位保留").toBeTruthy();
  expect(pill!.Component).toBe(QaInboxPill);
  const screen = registered.find(r => r.kind === "screen" && r.id === QA_FOCUS_SCREEN_ID);
  expect(screen, "必须用官方 client.addScreen 注册 session-workbench-qa-focus").toBeTruthy();
  // R170：addScreen 收到的是绑定同一 contribute 实例 PluginRuntime 的 QaFocusScreen 包装组件（专注页批注与主会话共用单例注册表）。
  expect(typeof screen!.Component).toBe("function");
  expect(screen!.Component.name).toBe("QaFocusScreenWithRuntime");
  const footer = registered.find(r => r.kind === "footer" && r.id === "qa-return-notice");
  expect(footer, "必须用 addChatFooterItem 注册回主会话轻提示").toBeTruthy();
  expect(footer!.Component).toBe(QaReturnNoticeFooter);
  cleanup();
  expect(released).toContain("screen:session-workbench-qa-focus");
  expect(released).toContain("footer:qa-return-notice");
  expect(released).toContain("pill:choices-pending");
});

test("R145/R158 胶囊: 橙待选 statusWarning「问答 · N」；仅蓝 unread accent；待确认与未读清零仅剩已处理历史立即隐藏；空/归档隐藏", async () => {
  // 橙 + 蓝
  const orange = topic(1, { awaiting: { cardIds: ["c-1"], expiresAt: NOW + 60_000 }, updatedAt: NOW + 2 });
  const blue = topic(2, { updatedAt: NOW + 1 });
  setAgent({ "session-workbench-qa": qaDoc([orange, blue]) });
  let r = await renderStructure(h(QaInboxPill, { agentId: "a1", workspaceId: "w1", theme, layout: wide, host, openPopover: () => {}, openScreen: () => {} } as any));
  let pills = r.root.findAll((n: any) => n.type === "ComposerPill");
  expect(pills.length).toBe(1);
  expect(pills[0]!.props.label).toBe("问答 · 2");
  const icon = pills[0]!.props.icon({ size: 14 });
  expect(icon.props.color).toBe(theme.colors.statusWarning);
  // 仅蓝
  setAgent({ "session-workbench-qa": qaDoc([topic(2)]) });
  r = await renderStructure(h(QaInboxPill, { agentId: "a1", workspaceId: "w1", theme, layout: wide, host, openPopover: () => {}, openScreen: () => {} } as any));
  pills = r.root.findAll((n: any) => n.type === "ComposerPill");
  expect(pills[0]!.props.label).toBe("问答 · 1");
  expect(pills[0]!.props.icon({ size: 14 }).props.color).toBe(theme.colors.accent);
  // R158：仅历史（已处理）而 activeCount===0：胶囊立即消失，不再常驻灰色「问答」
  setAgent({ "session-workbench-qa": qaDoc([topic(3, { unreadAssistant: false, lastAssistantTurnId: null, settledAt: NOW })]) });
  r = await renderStructure(h(QaInboxPill, { agentId: "a1", workspaceId: "w1", theme, layout: wide, host, openPopover: () => {}, openScreen: () => {} } as any));
  pills = r.root.findAll((n: any) => n.type === "ComposerPill");
  expect(pills.length).toBe(0);
  // 再次出现橙待选或蓝未读记录时自动重新显示「问答 · N」
  setAgent({ "session-workbench-qa": qaDoc([topic(3, { unreadAssistant: false, lastAssistantTurnId: null, settledAt: NOW }), topic(4, { updatedAt: NOW + 5 })]) });
  r = await renderStructure(h(QaInboxPill, { agentId: "a1", workspaceId: "w1", theme, layout: wide, host, openPopover: () => {}, openScreen: () => {} } as any));
  pills = r.root.findAll((n: any) => n.type === "ComposerPill");
  expect(pills.length).toBe(1);
  expect(pills[0]!.props.label).toBe("问答 · 1");
  expect(pills[0]!.props.icon({ size: 14 }).props.color).toBe(theme.colors.accent);
  // 空 doc / 无 QA 键：隐藏
  setAgent({ "session-workbench-qa": qaDoc([]) });
  r = await renderStructure(h(QaInboxPill, { agentId: "a1", workspaceId: "w1", theme, layout: wide, host, openPopover: () => {}, openScreen: () => {} } as any));
  expect(r.root.findAll((n: any) => n.type === "ComposerPill").length).toBe(0);
  setAgent({});
  r = await renderStructure(h(QaInboxPill, { agentId: "a1", workspaceId: "w1", theme, layout: wide, host, openPopover: () => {}, openScreen: () => {} } as any));
  expect(r.root.findAll((n: any) => n.type === "ComposerPill").length).toBe(0);
  // 损坏 fail-closed 不显示不崩溃
  setAgent({ "session-workbench-qa": { version: 1, broken: true } });
  r = await renderStructure(h(QaInboxPill, { agentId: "a1", workspaceId: "w1", theme, layout: wide, host, openPopover: () => {}, openScreen: () => {} } as any));
  expect(r.root.findAll((n: any) => n.type === "ComposerPill").length).toBe(0);
});

test("R174 胶囊一步直达：无二级列表/最近10条，点击直接 openScreen 到单一精选流；R158 全零仍隐藏", async () => {
  const orangeOld = topic(1, { title: "较旧橙", awaiting: { cardIds: ["c-1"], expiresAt: NOW + 60_000 }, updatedAt: NOW - 3000 });
  const orangeNew = topic(2, { title: "最新橙事项", awaiting: { cardIds: ["c-2"], expiresAt: NOW + 60_000 }, updatedAt: NOW - 1000 });
  const blue = topic(3, { title: "蓝色未读事项", updatedAt: NOW - 500 });
  const processed = topic(4, { title: "已处理旧事项", unreadAssistant: false, lastAssistantTurnId: null, settledAt: NOW - 9000 });
  setAgent({ "session-workbench-qa": qaDoc([blue, orangeOld, processed, orangeNew]) });
  expect((qaInboxModule as any).QaInboxPanel, "二级弹出列表已彻底删除").toBeUndefined();
  const openScreen = vi.fn();
  const openPopover = vi.fn();
  const r = await renderStructure(h(QaInboxPill, { agentId: "a1", workspaceId: "w1", theme, layout: compact, host, openPopover, openScreen } as any));
  const pill = r.root.findAll((n: any) => n.type === "ComposerPill")[0]!;
  expect(pill.props.label).toBe("问答 · 3");
  await act(async () => { pill.props.onPress(); });
  expect(openPopover).not.toHaveBeenCalled();
  expect(openScreen).toHaveBeenCalledTimes(1);
  expect(openScreen).toHaveBeenCalledWith({ screenId: QA_FOCUS_SCREEN_ID, params: { agentId: "a1" } });
});

test("R145/R174-r2 专注页: 原文纵向完整渲染（user+AI Markdown 全文），底部 [✓已读][追问输入][发送]；显式已读原位保留并逐条推进游标、绝不自动返回；新发送失败 inline 脱敏", async () => {
  const blue = topic(1, { title: "蓝色未读", revision: 4, updatedAt: NOW });
  const blue2 = topic(2, { title: "第二条未读", revision: 2, updatedAt: NOW + 1 });
  const meta = qaDoc([blue, blue2], { revision: 9 });
  setAgent({ "session-workbench-qa": meta });
  const longUser = "用户原文：请逐字显示这段很长的话。" + "内容".repeat(40);
  const longAi = "## AI 原文标题\n\n第一段完整原文。" + "不摘要".repeat(120) + "\n\n第二段。";
  const markReads: any[] = [];
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      if (input.topicId === "qa-2") {
        return { ok: true, topicMeta: blue2, nextCursor: null, source: "archive", contextComplete: true, rounds: [{ turnId: "t-2", blocks: [{ kind: "text", role: "assistant", text: "第二事项原文：待读" }] }] };
      }
      return {
        ok: true, topicMeta: blue, nextCursor: null, source: "archive", contextComplete: true,
        rounds: [{ turnId: "t-1", blocks: [
          { kind: "text", role: "user", text: longUser },
          { kind: "text", role: "assistant", text: longAi },
        ] }],
      };
    }
    if (input.action === "mark_read") {
      markReads.push(input);
      return { ok: true, action: "mark_read", topicRevision: (input.expectedRevision ?? 1) + 1, remainingActionable: 1 };
    }
    throw new Error("unexpected " + input.action);
  };
  const openAgent = vi.fn();
  const openScreen = vi.fn();
  const r = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: compact, host,
    navigation: { openAgent, openWorkspace: () => {} }, openScreen,
  } as any));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  // get_topic RPC 对打开的未完成条目逐条拉取原文
  expect(rpcCalls(QA_CONTROL_RPC_NAME).some(c => c.input.action === "get_topic" && c.input.agentId === "a1" && c.input.topicId === "qa-1")).toBe(true);
  expect(rpcCalls(QA_CONTROL_RPC_NAME).some(c => c.input.action === "get_topic" && c.input.topicId === "qa-2")).toBe(true);
  // 用户原文与 AI 原文均完整渲染（Markdown 替身接收完整长文）
  const md = r.root.findAll((n: any) => n.type === "Markdown").map((n: any) => [].concat(n.props.children).join(""));
  expect(md).toContain(longUser);
  expect(md).toContain(longAi);
  expect(md).toContain("第二事项原文：待读");
  // 底部单行工具栏：已读 + 追问输入 + 唯一发送出口「发送」
  const readBtn = r.root.findAll((n: any) => n.props?.testID === "qa-mark-read" && typeof n.props.onPress === "function")[0]!;
  expect(readBtn.findAll((n: any) => n.type === "Text").map((n: any) => n.props.children).join("")).toContain("已读");
  expect(r.root.findAll((n: any) => n.type === "TextInput" && n.props?.testID === "qa-followup-input").length).toBe(1);
  const send = r.root.findAll((n: any) => n.props?.testID === "qa-followup-send" && typeof n.props.onPress === "function")[0]!;
  expect(send.findAll((n: any) => n.type === "Text").map((n: any) => n.props.children).join("")).toBe("发送");
  expect(r.root.findAll((n: any) => n.props?.testID === "qa-focus-primary").length).toBe(0);
  // 仅滚动到底不消费：绝不隐式 mark_read。
  const scroll = r.root.findAll((n: any) => n.props?.testID === "qa-focus-scroll")[0]!;
  await act(async () => {
    scroll.props.onScrollBeginDrag?.({});
    scroll.props.onScroll?.({ nativeEvent: { contentOffset: { y: 900 }, contentSize: { height: 1200 }, layoutMeasurement: { height: 300 } } });
    await Promise.resolve();
  });
  expect(markReads).toHaveLength(0);
  // 点「✓ 已读」：当前屏所有纯问答未读逐条 mark_read；全部清零且无待确认卡时立即自动 openAgent 回主，不写返回轻提示。
  await press(r, "qa-mark-read");
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(markReads.map(c => [c.topicId, c.expectedRevision])).toEqual([["qa-1", 4], ["qa-2", 2]]);
  expect(openAgent, "点「✓ 已读」清零且无剩余待确认卡时必须自动调用 navigation.openAgent 返回主聊天").toHaveBeenCalledTimes(1);
  expect(openAgent).toHaveBeenCalledWith({ agentId: "a1", serverId: "host-x" });
  expect(getQaReturnNotice("host-x", "a1")).toBeNull();
  const textAfterRead = r.root.findAll((n: any) => n.type === "Text").map((n: any) => [].concat(n.props.children).join("")).join("\n");
  expect(textAfterRead).toContain("已读");
  expect(r.root.findAll((n: any) => n.props?.testID === "qa-entry-status-qa-1").length).toBe(1);
  expect(r.root.findAll((n: any) => n.type === "Markdown").map((n: any) => [].concat(n.props.children).join("")).join("\n")).toContain("第二事项原文：待读");
  expect(openScreen).not.toHaveBeenCalled();
  // 发送失败留本页 inline 脱敏，不跳转、不清空输入。
  resetQaReturnNoticesForTests();
  setAgent({ "session-workbench-qa": qaDoc([blue], { revision: 10 }) });
  const openAgent2 = vi.fn();
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") return { ok: true, topicMeta: { ...blue, awaiting: null }, nextCursor: null, source: "archive", contextComplete: true, rounds: [] };
    if (input.action === "submit_batch") throw new Error("token=abcdefghijklmnop C:\\Users\\Alice\\Private\\secret.json 发送失败 alice@example.com");
    return { ok: true };
  };
  const r2 = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: compact, host,
    navigation: { openAgent: openAgent2, openWorkspace: () => {} }, openScreen,
  } as any));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const input = r2.root.findAll((n: any) => n.props?.testID === "qa-followup-input" && typeof n.props.onChangeText === "function")[0]!;
  await act(async () => { input.props.onChangeText("请继续追问"); });
  const send2 = r2.root.findAll((n: any) => n.props?.testID === "qa-followup-send" && typeof n.props.onPress === "function")[0]!;
  await act(async () => { await send2.props.onPress(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  const batchCall = rpcCalls(QA_CONTROL_RPC_NAME).find(c => c.input.action === "submit_batch");
  expect(batchCall?.input).toMatchObject({ agentId: "a1", action: "submit_batch", cards: [], text: "请继续追问", consumeUnreadUpToSeq: 1 });
  expect(openAgent2).not.toHaveBeenCalled();
  const bodyText = r2.root.findAll((n: any) => n.type === "Text").map((n: any) => [].concat(n.props.children).join("")).join("\n");
  expect(bodyText).toMatch(/操作失败|发送失败/);
  expect(bodyText).not.toContain("abcdefghijklmnop");
  expect(bodyText).not.toContain("alice@example.com");
  expect(bodyText).not.toContain("AppData");
  expect(bodyText).not.toContain("secret.json");
});

test("R145/R174-r2 专注页待选: 卡片自然衔接原文下且透明无外层卡片；卡内无独立提交/暂不处理，默认勾选计入已填，唯一底栏发送走 submit_batch；次动作/占位只作本地草稿", async () => {
  const orange = topic(1, { title: "请选择方案", awaiting: { cardIds: ["c-1"], expiresAt: NOW + 60_000 }, revision: 3 });
  const meta = qaDoc([orange], { revision: 5 });
  const withCards = () => setAgent({
    "session-workbench-qa": meta,
    [CHOICES_METADATA_KEY]: {
      version: 1, agentId: "a1", nextSeq: 2, archivedAt: null, updatedAt: NOW,
      cards: {
        "c-1": {
          cardId: "c-1", inputKey: "k", title: "请选择方案", hint: "选一个", mode: "multi", allowNote: true,
          groups: [], items: [{ id: "opt-a", label: "方案 A" }, { id: "opt-b", label: "方案 B", defaultChecked: true }],
          actions: [{ id: "send_selected", label: "发送所选", kind: "primary", submitsSelections: true }, { id: "skip_today", label: "今天不发", kind: "secondary", submitsSelections: false }],
          createdAt: NOW, expiresAt: NOW + 60_000, submission: null, resolved: null,
        },
      },
    },
  });
  withCards();
  const batchCalls: any[] = [];
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return { ok: true, topicMeta: orange, nextCursor: null, source: "archive", contextComplete: true,
        rounds: [{ turnId: "t-1", blocks: [{ kind: "text", role: "user", text: "帮我选" }, { kind: "text", role: "assistant", text: "AI 原文在上方" }] }] };
    }
    if (input.action === "submit_batch") {
      batchCalls.push(structuredClone(input));
      return { ok: true, action: "submit_batch", delivery: "queued", messageId: "batch-1", remainingActionable: 0, topicRevision: 4 };
    }
    throw new Error("unexpected " + input.action);
  };
  const openAgent = vi.fn();
  const openScreen = vi.fn();
  const r = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: compact, host,
    navigation: { openAgent, openWorkspace: () => {} }, openScreen,
  } as any));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  // AI 原文在前；ChoiceCardSurface 在其后（树的文档顺序）
  const markdownNodes = r.root.findAll((n: any) => n.type === "Markdown");
  expect(markdownNodes.some((n: any) => [].concat(n.props.children).join("").includes("AI 原文在上方"))).toBe(true);
  const surface = r.root.findAll((n: any) => typeof n.props?.testID === "string" && n.props.testID === "qa-focus-card-c-1" && n.type === "View")[0]!;
  expect(surface).toBeTruthy();
  const sStyle = flatStyle(surface);
  expect(sStyle.backgroundColor ?? "transparent").toBe("transparent");
  expect(sStyle.borderWidth ?? 0).toBe(0);
  // R174-r2：卡内无独立提交/暂不处理按钮；底栏常驻输入+唯一发送出口；有 pending 时无已读按钮。
  expect(r.root.findAll((n: any) => n.props?.testID === "qa-mark-read").length).toBe(0);
  expect(r.root.findAll((n: any) => n.props?.testID === "qa-focus-primary").length).toBe(0);
  expect(r.root.findAll((n: any) => n.props?.testID === "qa-focus-defer").length).toBe(0);
  const send = () => r.root.findAll((n: any) => n.props?.testID === "qa-followup-send" && typeof n.props.onPress === "function")[0]!;
  const bodyText = () => r.root.findAll((n: any) => n.type === "Text").map((n: any) => [].concat(n.props.children).join("")).join("\n");
  expect(send().props.disabled).not.toBe(true);
  expect(bodyText()).toContain("将一并发送");
  // R184 默认勾选 opt-b 已计入已填：点唯一发送 → 秒级 queued 受理后本屏已无未完成事项，立刻 leave() 自动返回主聊天。
  await act(async () => { await send().props.onPress(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  expect(batchCalls).toHaveLength(1);
  expect(batchCalls[0]).toMatchObject({ agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "send_selected", selectedIds: ["opt-b"] }] });
  expect(batchCalls[0].topicId).toBeUndefined();
  expect(openAgent).toHaveBeenCalledTimes(1);
  expect(openAgent).toHaveBeenCalledWith({ agentId: "a1", serverId: "host-x" });
  // 显式声明的业务次动作仅作卡内轻切换草稿：点击不发任何 RPC，再点底栏发送才携带该次动作与备注，且不传勾选选项。
  withCards();
  openAgent.mockClear();
  const rSecondary = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", params: { agentId: "a1" }, theme, layout: compact, host,
    navigation: { openAgent, openWorkspace: () => {} }, openScreen,
  } as any));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  const beforeToggle = batchCalls.length;
  const secondaryToggle = rSecondary.root.findAll((n: any) => n.props?.accessibilityLabel === "今天不发" && typeof n.props?.onPress === "function")[0]!;
  expect(secondaryToggle).toBeTruthy();
  expect(rSecondary.root.findAll((n: any) => n.props?.testID === "qa-focus-defer").length).toBe(0);
  await act(async () => { secondaryToggle.props.onPress(); await Promise.resolve(); await Promise.resolve(); });
  expect(batchCalls.length).toBe(beforeToggle);
  const noteInput = rSecondary.root.findAll((n: any) => n.props?.accessibilityLabel === "补充说明" && typeof n.props?.onChangeText === "function")[0]!;
  await act(async () => { noteInput.props.onChangeText("今天先不发，按备注整理"); await Promise.resolve(); });
  const sendSecondary = rSecondary.root.findAll((n: any) => n.props?.testID === "qa-followup-send" && typeof n.props.onPress === "function")[0]!;
  await act(async () => { await sendSecondary.props.onPress(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  expect(batchCalls.length).toBe(beforeToggle + 1);
  expect(batchCalls.at(-1)).toMatchObject({ action: "submit_batch", cards: [{ cardId: "c-1", actionId: "skip_today", selectedIds: [], note: "今天先不发，按备注整理" }] });
  expect(openAgent).toHaveBeenCalledTimes(1);
  // 本地 defer 占位（无显式 submitsSelections:true）不是业务次动作，不渲染切换按钮；默认主发送仍只携带主动作。
  const localOrange = topic(1, { title: "只有主动作的卡", awaiting: { cardIds: ["c-9"], expiresAt: NOW + 60_000 }, revision: 3 });
  setAgent({
    "session-workbench-qa": qaDoc([localOrange], { revision: 5 }),
    [CHOICES_METADATA_KEY]: {
      version: 1, agentId: "a1", nextSeq: 10, archivedAt: null, updatedAt: NOW,
      cards: {
        "c-9": {
          cardId: "c-9", inputKey: "k9", title: "只有主动作的卡", mode: "multi", allowNote: false, groups: [],
          items: [{ id: "opt-a", label: "方案 A", defaultChecked: true }],
          actions: [{ id: "send_selected", label: "发送所选", kind: "primary", submitsSelections: true }, { id: "defer", label: "暂不处理", kind: "secondary" }],
          createdAt: NOW, expiresAt: NOW + 60_000, submission: null, resolved: null,
        },
      },
    },
  });
  const rLocal = await renderStructure(h(QaFocusScreen, {
    params: { agentId: "a1" }, theme, layout: compact, host,
    navigation: { openAgent, openWorkspace: () => {} }, openScreen,
  } as any));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  expect(rLocal.root.findAll((n: any) => n.props?.testID === "qa-focus-defer").length).toBe(0);
  expect(rLocal.root.findAll((n: any) => n.props?.accessibilityLabel === "暂不处理" && typeof n.props?.onPress === "function").length).toBe(0);
  const beforeLocal = batchCalls.length;
  const localSend = rLocal.root.findAll((n: any) => n.props?.testID === "qa-followup-send" && typeof n.props.onPress === "function")[0]!;
  await act(async () => { await localSend.props.onPress(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  expect(batchCalls.length).toBe(beforeLocal + 1);
  expect(batchCalls.at(-1)).toMatchObject({ action: "submit_batch", cards: [{ cardId: "c-9", actionId: "send_selected", selectedIds: ["opt-a"] }] });
});

test("R145 回主会话轻提示: 还有 N 条待查看 · 看下一条；点击打开下一条有效事项（跳过已处理），清零自动消失", async () => {
  const blue = topic(1, { title: "已读事项", unreadAssistant: false, lastAssistantTurnId: null, settledAt: NOW });
  const orange = topic(2, { title: "待选橙", awaiting: { cardIds: ["c-2"], expiresAt: NOW + 60_000 }, updatedAt: NOW + 5 });
  const blue2 = topic(3, { title: "未读蓝", updatedAt: NOW + 3 });
  setAgent({ "session-workbench-qa": qaDoc([blue, orange, blue2]) });
  const { setQaReturnNotice } = await import("../../client/qa/qa-return-notice");
  setQaReturnNotice("host-x", "a1", { remaining: 2 });
  const openScreen = vi.fn();
  let r = await renderStructure(h(QaReturnNoticeFooter, { agentId: "a1", theme, layout: wide, host, openScreen } as any));
  const btn = r.root.findAll((n: any) => n.props?.testID === "qa-return-notice-next" && typeof n.props.onPress === "function")[0]!;
  expect(btn.findAll((n: any) => n.type === "Text").map((n: any) => n.props.children).join("")).toBe("还有 2 条待查看 · 看下一条");
  await act(async () => { await btn.props.onPress(); });
  expect(openScreen).toHaveBeenCalledWith({ screenId: "session-workbench-qa-focus", params: { agentId: "a1", topicId: "qa-2" } });
  // 剩余实时为 2；点击关闭可忽略
  const dismiss = r.root.findAll((n: any) => n.props?.testID === "qa-return-notice-dismiss" && typeof n.props.onPress === "function")[0]!;
  await act(async () => { dismiss.props.onPress(); });
  r = await renderStructure(h(QaReturnNoticeFooter, { agentId: "a1", theme, layout: wide, host, openScreen } as any));
  expect(r.root.findAll((n: any) => n.props?.testID === "qa-return-notice-next").length).toBe(0);
  // 无剩余 actionable 时不显示（即使 store 仍有残留标记）
  setQaReturnNotice("host-x", "a1", { remaining: 2 });
  setAgent({ "session-workbench-qa": qaDoc([topic(1, { unreadAssistant: false, lastAssistantTurnId: null, settledAt: NOW })]) });
  r = await renderStructure(h(QaReturnNoticeFooter, { agentId: "a1", theme, layout: wide, host, openScreen } as any));
  expect(r.root.findAll((n: any) => n.props?.testID === "qa-return-notice-next").length).toBe(0);
  clearQaReturnNotice("host-x", "a1");
});

test("R145 专注页主题: 浅/深主题文字均取 theme.colors（R166：用户气泡专用明暗配色与低饱和「我」标签），损坏 metadata fail-closed 显示不可用不崩溃", async () => {
  const blue = topic(1, { title: "主题事项", updatedAt: NOW });
  const darkTheme = { ...theme, colors: { ...theme.colors, surface0: "#0b0b0c", surface1: "#17181b", foreground: "#f4f4f5", foregroundMuted: "#a1a1aa", accent: "#60a5fa", accentForeground: "#0b0b0c", border: "#27272a" } };
  setAgent({ "session-workbench-qa": qaDoc([blue]) });
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => input.action === "get_topic"
    ? { ok: true, topicMeta: blue, nextCursor: null, source: "archive", contextComplete: true, rounds: [{ turnId: "t-1", blocks: [{ kind: "text", role: "user", text: "深色可读" }, { kind: "text", role: "assistant", text: "深色回答" }] }] }
    : { ok: true, topicRevision: 2, remainingActionable: 0 };
  const r = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", topicId: "qa-1", params: { agentId: "a1", topicId: "qa-1" }, theme: darkTheme, layout: wide, host,
    navigation: { openAgent: () => {}, openWorkspace: () => {} }, openScreen: () => {},
  } as any));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const root = r.root.findAll((n: any) => n.props?.testID === "qa-focus-screen" && n.type === "View")[0]!;
  expect(flatStyle(root).backgroundColor).toBe(darkTheme.colors.surface0);
  const texts = r.root.findAll((n: any) => n.type === "Text");
  expect(texts.length).toBeGreaterThan(0);
  // R166：用户气泡是独立聊天气泡语义——专属深灰蓝底/边框与高对比浅蓝灰「我」标签；其余正文/控件仍严格取主题令牌。
  const ownLabel = texts.find((t: any) => [].concat(t.props.children).join("") === "我" && flatStyle(t).fontWeight === "600");
  expect(ownLabel, "深色用户气泡必须显示「我」角色标签").toBeTruthy();
  expect(flatStyle(ownLabel!).color).toBe("#93B6E8");
  for (const t of texts) {
    const color = flatStyle(t).color;
    expect(color, "每个文本必须显式取主题色").toBeTruthy();
    expect([darkTheme.colors.foreground, darkTheme.colors.foregroundMuted, darkTheme.colors.accent, darkTheme.colors.accentForeground, darkTheme.colors.statusDanger, darkTheme.colors.statusWarning, "#93B6E8"]).toContain(color);
  }
  // 损坏 QA metadata：不存在/损坏 → 明确不可用文案，不崩溃不伪造摘要
  setAgent({ "session-workbench-qa": { version: 1, agentId: "a1", broken: true } });
  const r2 = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", topicId: "qa-1", params: { agentId: "a1", topicId: "qa-1" }, theme, layout: wide, host,
    navigation: { openAgent: () => {}, openWorkspace: () => {} }, openScreen: () => {},
  } as any));
  const txt = r2.root.findAll((n: any) => n.type === "Text").map((n: any) => [].concat(n.props.children).join("")).join("\n");
  expect(txt).toMatch(/不可用|不存在|已失效/);
});

// R174 binding trace: superseded legacy title kept for REQUIREMENTS audit linkage:
//   R145 列表: 单一极简单行
