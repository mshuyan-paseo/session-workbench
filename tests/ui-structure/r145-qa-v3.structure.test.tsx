import { act } from "react-test-renderer";
import { createElement as h, Fragment } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import contribute from "../../index.client";
import { QaInboxPill, QaInboxPanel } from "../../client/qa/qa-inbox";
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

test("R145 列表: 单一极简单行（状态点+标题），橙先蓝后按 updatedAt 倒序；不显示 ID/角标/分区；点击 openScreen 官方路由", async () => {
  const orangeOld = topic(1, { title: "较旧橙", awaiting: { cardIds: ["c-1"], expiresAt: NOW + 60_000 }, updatedAt: NOW - 3000 });
  const orangeNew = topic(2, { title: "最新橙事项", awaiting: { cardIds: ["c-2"], expiresAt: NOW + 60_000 }, updatedAt: NOW - 1000 });
  const blue = topic(3, { title: "蓝色未读事项", updatedAt: NOW - 500 });
  const processed = topic(4, { title: "已处理旧事项", unreadAssistant: false, lastAssistantTurnId: null, settledAt: NOW - 9000 });
  setAgent({ "session-workbench-qa": qaDoc([blue, orangeOld, processed, orangeNew]) });
  const openScreen = vi.fn();
  const close = vi.fn();
  const r = await renderStructure(h(QaInboxPanel, { agentId: "a1", workspaceId: "w1", theme, layout: compact, host, close, openScreen } as any));
  const rows = r.root.findAll((n: any) => typeof n.props?.testID === "string" && n.props.testID.startsWith("qa-inbox-row-") && n.props.accessibilityRole === "button");
  expect(rows.map(n => n.props.testID)).toEqual(["qa-inbox-row-qa-2", "qa-inbox-row-qa-1", "qa-inbox-row-qa-3"]);
  // 每行只含状态点 + 单行标题，无内部 ID/角标/分区
  for (const row of rows) {
    const texts = row.findAll((n: any) => n.type === "Text").map((n: any) => [].concat(n.props.children).join(""));
    expect(texts.length, "每行仅一个简短标题 Text").toBe(1);
    expect(texts.join("")).not.toMatch(/qa-\d|c-\d|待答|新答|待我处理|AI 回答/);
  }
  const dots = rows.map(row => row.findAll((n: any) => typeof n.props?.testID === "string" && n.props.testID.endsWith("-dot") && n.type === "View")[0]);
  expect(flatStyle(dots[0]!).backgroundColor).toBe(theme.colors.statusWarning);
  expect(flatStyle(dots[1]!).backgroundColor).toBe(theme.colors.statusWarning);
  expect(flatStyle(dots[2]!).backgroundColor).toBe(theme.colors.accent);
  // 已处理默认收起
  expect(r.root.findAll((n: any) => n.props?.testID?.startsWith("qa-inbox-row-") && n.props.testID === "qa-inbox-row-qa-4").length).toBe(0);
  const processedToggle = r.root.findAll((n: any) => n.props?.testID === "qa-inbox-processed-toggle" && typeof n.props.onPress === "function")[0]!;
  expect(processedToggle.findAll((n: any) => n.type === "Text").map((n: any) => n.props.children).join("")).toBe("已处理（最近 10 条）");
  await act(async () => { processedToggle.props.onPress(); });
  const processedRow = r.root.findAll((n: any) => n.props?.testID === "qa-inbox-row-qa-4" && n.props.accessibilityRole === "button")[0]!;
  expect(processedRow).toBeTruthy();
  expect(processedRow.findAll((n: any) => typeof n.props?.testID === "string" && n.props.testID.endsWith("-dot")).length, "已处理行无状态圆点").toBe(0);
  // 点击任一行 → openScreen 官方全屏专注页
  await press(r, "qa-inbox-row-qa-2");
  expect(openScreen).toHaveBeenCalledWith({ screenId: "session-workbench-qa-focus", params: { agentId: "a1", topicId: "qa-2" } });
  expect(close).toHaveBeenCalled();
});

test("R145 专注页: 原文纵向完整渲染（user+AI Markdown 全文），无待选时底部单行 [✓已读][继续追问…↑]；R161 已读成功自动原地顺切下一条；全零才 openAgent 返回", async () => {
  const blue = topic(1, { title: "蓝色未读", revision: 4, updatedAt: NOW });
  const orange = topic(2, { title: "橙色待选", awaiting: { cardIds: ["c-2"], expiresAt: NOW + 60_000 }, updatedAt: NOW + 1 });
  const meta = qaDoc([blue, orange], { revision: 9 });
  setAgent({ "session-workbench-qa": meta });
  const longUser = "用户原文：请逐字显示这段很长的话。" + "内容".repeat(40);
  const longAi = "## AI 原文标题\n\n第一段完整原文。" + "不摘要".repeat(120) + "\n\n第二段。";
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      if (input.topicId === "qa-2") {
        return {
          ok: true, topicMeta: { ...orange, awaiting: null, settledAt: null }, nextCursor: null, source: "archive", contextComplete: true,
          rounds: [{ turnId: "t-2", blocks: [{ kind: "text", role: "assistant", text: "第二事项原文：橙卡待选" }] }],
        };
      }
      return {
        ok: true, topicMeta: { ...blue, awaiting: null, settledAt: null }, nextCursor: null, source: "archive", contextComplete: true,
        rounds: [{ turnId: "t-1", blocks: [
          { kind: "text", role: "user", text: longUser },
          { kind: "text", role: "assistant", text: longAi },
        ] }],
      };
    }
    if (input.action === "mark_read") {
      return { ok: true, topicRevision: 5, remainingActionable: 1, nextTopicId: "qa-2" };
    }
    throw new Error("unexpected " + input.action);
  };
  const openAgent = vi.fn();
  const openScreen = vi.fn();
  const r = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", topicId: "qa-1", params: { agentId: "a1", topicId: "qa-1" }, theme, layout: compact, host,
    navigation: { openAgent, openWorkspace: () => {} }, openScreen,
  } as any));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  // get_topic RPC 带正确位置
  expect(rpcCalls(QA_CONTROL_RPC_NAME).some(c => c.input.action === "get_topic" && c.input.agentId === "a1" && c.input.topicId === "qa-1")).toBe(true);
  // 用户原文与 AI 原文均完整渲染（Markdown 替身接收完整长文）
  const md = r.root.findAll((n: any) => n.type === "Markdown").map((n: any) => [].concat(n.props.children).join(""));
  expect(md).toContain(longUser);
  expect(md).toContain(longAi);
  // 底部单行工具栏（无待选）：已读 + 追问输入 + ↑
  const readBtn = r.root.findAll((n: any) => n.props?.testID === "qa-mark-read" && typeof n.props.onPress === "function")[0]!;
  expect(readBtn.findAll((n: any) => n.type === "Text").map((n: any) => n.props.children).join("")).toContain("已读");
  // R163：底部追问改用 @getpaseo/plugin/client/ui 宿主集成 TextInput（forwardRef 替身会同时保留包装组件与宿主 "TextInput" 节点），按宿主节点计数仍为唯一 1 个。
  expect(r.root.findAll((n: any) => n.type === "TextInput" && n.props?.testID === "qa-followup-input").length).toBe(1);
  expect(r.root.findAll((n: any) => n.props?.testID === "qa-followup-send").length).toBe(1);
  // 无待选时不得出现提交选项按钮
  expect(r.root.findAll((n: any) => n.props?.testID === "qa-focus-primary").length).toBe(0);
  // R161：点已读 → mark_read{expectedRevision:4} → 当前 qa-1 离队且仍有 qa-2 → 专注页原地切到 qa-2，不 openAgent、不写返回轻提示
  await press(r, "qa-mark-read");
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const readCall = rpcCalls(QA_CONTROL_RPC_NAME).find(c => c.input.action === "mark_read");
  expect(readCall?.input).toMatchObject({ agentId: "a1", topicId: "qa-1", expectedRevision: 4 });
  expect(openAgent, "仍有下一条活跃条目不返回主会话").not.toHaveBeenCalled();
  expect(getQaReturnNotice("host-x", "a1")).toBeNull();
  expect(r.root.findAll((n: any) => n.type === "Markdown").map((n: any) => [].concat(n.props.children).join("")).join("\n")).toContain("第二事项原文：橙卡待选");
  expect(rpcCalls(QA_CONTROL_RPC_NAME).some(c => c.input.action === "get_topic" && c.input.topicId === "qa-2")).toBe(true);
  expect(openScreen).not.toHaveBeenCalled();
  // 单活跃条目清零场景：另起一个只含 qa-1 的文档，标已读成功后自动 openAgent + 无剩余清轻提示。
  setAgent({ "session-workbench-qa": qaDoc([blue], { revision: 10 }) });
  const openAgentZero = vi.fn();
  const rZero = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", topicId: "qa-1", params: { agentId: "a1", topicId: "qa-1" }, theme, layout: compact, host,
    navigation: { openAgent: openAgentZero, openWorkspace: () => {} }, openScreen,
  } as any));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  await press(rZero, "qa-mark-read");
  expect(openAgentZero).toHaveBeenCalledWith({ agentId: "a1", serverId: "host-x" });
  expect(getQaReturnNotice("host-x", "a1")).toBeNull();
  // 失败留本页 inline 脱敏，不跳转
  resetQaReturnNoticesForTests();
  setAgent({ "session-workbench-qa": meta });
  const openAgent2 = vi.fn();
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") return { ok: true, topicMeta: { ...blue, awaiting: null }, nextCursor: null, source: "archive", contextComplete: true, rounds: [] };
    if (input.action === "follow_up") throw new Error("token=abcdefghijklmnop C:\\Users\\Alice\\Private\\secret.json 发送失败 alice@example.com");
    return { ok: true };
  };
  const r2 = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", topicId: "qa-1", params: { agentId: "a1", topicId: "qa-1" }, theme, layout: compact, host,
    navigation: { openAgent: openAgent2, openWorkspace: () => {} }, openScreen,
  } as any));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const input = r2.root.findAll((n: any) => n.props?.testID === "qa-followup-input")[0]!;
  await act(async () => { input.props.onChangeText("请继续追问"); });
  // 空/纯空白时发送禁用；有文本可用
  const send = r2.root.findAll((n: any) => n.props?.testID === "qa-followup-send" && typeof n.props.onPress === "function")[0]!;
  await act(async () => { await send.props.onPress(); });
  const followCall = rpcCalls(QA_CONTROL_RPC_NAME).find(c => c.input.action === "follow_up");
  expect(followCall?.input).toMatchObject({ agentId: "a1", topicId: "qa-1", text: "请继续追问" });
  expect(openAgent2).not.toHaveBeenCalled();
  const bodyText = r2.root.findAll((n: any) => n.type === "Text").map((n: any) => [].concat(n.props.children).join("")).join("\n");
  expect(bodyText).toMatch(/操作失败|发送失败/);
  expect(bodyText).not.toContain("abcdefghijklmnop");
  expect(bodyText).not.toContain("alice@example.com");
  expect(bodyText).not.toContain("AppData");
  expect(bodyText).not.toContain("secret.json");
});

test("R145 专注页待选: 卡片自然衔接在 AI 原文正下方、透明无外层卡片；底部安静次按钮「暂不处理」+ 主提交「提交」；暂不处理不写不发橙保持，提交走 submit_choice 成功自动返回", async () => {
  const orange = topic(1, { title: "请选择方案", awaiting: { cardIds: ["c-1"], expiresAt: NOW + 60_000 }, revision: 3 });
  const meta = qaDoc([orange], { revision: 5 });
  setAgent({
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
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return { ok: true, topicMeta: orange, nextCursor: null, source: "archive", contextComplete: true,
        rounds: [{ turnId: "t-1", blocks: [{ kind: "text", role: "user", text: "帮我选" }, { kind: "text", role: "assistant", text: "AI 原文在上方" }] }] };
    }
    if (input.action === "submit_choice") {
      return { ok: true, topicRevision: 4, remainingActionable: 0, delivery: "pending" };
    }
    throw new Error("unexpected " + input.action);
  };
  const openAgent = vi.fn();
  const openScreen = vi.fn();
  const r = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", topicId: "qa-1", params: { agentId: "a1", topicId: "qa-1" }, theme, layout: compact, host,
    navigation: { openAgent, openWorkspace: () => {} }, openScreen,
  } as any));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  // AI 原文在前；ChoiceCardSurface 在其后（树的文档顺序）
  const markdownNodes = r.root.findAll((n: any) => n.type === "Markdown");
  expect(markdownNodes.some((n: any) => [].concat(n.props.children).join("").includes("AI 原文在上方"))).toBe(true);
  // 焦点模式下的卡片无外层大卡片（透明、无边框），仅保留交互内核
  const surface = r.root.findAll((n: any) => typeof n.props?.testID === "string" && n.props.testID === "qa-focus-card-c-1" && n.type === "View")[0]!;
  expect(surface).toBeTruthy();
  const sStyle = flatStyle(surface);
  expect(sStyle.backgroundColor ?? "transparent").toBe("transparent");
  expect(sStyle.borderWidth ?? 0).toBe(0);
  // 底部不是单行已读追问工具栏，而是 暂不处理 + 提交
  expect(r.root.findAll((n: any) => n.props?.testID === "qa-mark-read").length).toBe(0);
  const defer = r.root.findAll((n: any) => n.props?.testID === "qa-focus-defer" && typeof n.props.onPress === "function")[0]!;
  const primary = r.root.findAll((n: any) => n.props?.testID === "qa-focus-primary" && typeof n.props.onPress === "function")[0]!;
  expect(defer.findAll((n: any) => n.type === "Text").map((n: any) => n.props.children).join("")).toBe("今天不发");
  expect(primary.findAll((n: any) => n.type === "Text").map((n: any) => n.props.children).join("")).toBe("提交");
  // 主提交：走 submit_choice（topicId/cardId/actionId/selectedIds），默认勾选 opt-b 携带；单活跃条目清零成功自动 openAgent
  await press(r, "qa-focus-primary");
  const sub = rpcCalls(QA_CONTROL_RPC_NAME).find(c => c.input.action === "submit_choice");
  expect(sub?.input).toMatchObject({ agentId: "a1", topicId: "qa-1", cardId: "c-1", actionId: "send_selected", selectedIds: ["opt-b"], expectedRevision: 3 });
  expect(openAgent).toHaveBeenCalledWith({ agentId: "a1", serverId: "host-x" });
  expect(getQaReturnNotice("host-x", "a1")).toBeNull();
  // 显式声明非提交 secondary 动作的旧 R50 行动卡：按钮沿用原标签「今天不发」，点击保留既有动作语义（提交 skip_today）
  openAgent.mockClear();
  const rSecondary = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", topicId: "qa-1", params: { agentId: "a1", topicId: "qa-1" }, theme, layout: compact, host,
    navigation: { openAgent, openWorkspace: () => {} }, openScreen,
  } as any));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  await press(rSecondary, "qa-focus-defer");
  const secondaryCall = rpcCalls(QA_CONTROL_RPC_NAME).filter(c => c.input.action === "submit_choice").at(-1);
  expect(secondaryCall?.input).toMatchObject({ agentId: "a1", topicId: "qa-1", cardId: "c-1", actionId: "skip_today", selectedIds: [] });
  expect(openAgent).toHaveBeenCalledWith({ agentId: "a1", serverId: "host-x" });
  // 默认新流程无显式 secondary：次按钮为「暂不处理」= 本地暂缓返回，不提交、不写 metadata、不发消息、橙保持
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
  openAgent.mockClear();
  const rLocal = await renderStructure(h(QaFocusScreen, {
    params: { agentId: "a1", topicId: "qa-1" }, theme, layout: compact, host,
    navigation: { openAgent, openWorkspace: () => {} }, openScreen,
  } as any));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const localDefer = rLocal.root.findAll((n: any) => n.props?.testID === "qa-focus-defer" && typeof n.props.onPress === "function")[0]!;
  expect(localDefer.findAll((n: any) => n.type === "Text").map((n: any) => n.props.children).join("")).toBe("暂不处理");
  const submitCallsBefore = rpcCalls(QA_CONTROL_RPC_NAME).filter(c => c.input.action === "submit_choice").length;
  const beforeMeta = JSON.stringify(harness.clientState.agents[0].metadata);
  await press(rLocal, "qa-focus-defer");
  expect(rpcCalls(QA_CONTROL_RPC_NAME).filter(c => c.input.action === "submit_choice").length).toBe(submitCallsBefore);
  expect(JSON.stringify(harness.clientState.agents[0].metadata)).toBe(beforeMeta);
  expect(openAgent).toHaveBeenCalledWith({ agentId: "a1", serverId: "host-x" });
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
