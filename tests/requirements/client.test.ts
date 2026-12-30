import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 客户端测试：纯函数行为 + 组件级交互契约断言。
 * Node 环境无法加载真实 react-native，用可识别的替身组件 mock；
 * 组件函数直接调用取得 JSX 元素树，遍历断言交互元素只有：每行一个手风琴 Pressable、
 * （有已结束项时的）清理按钮、展开态未完成条目的「标记完成/取消需求」按钮。
 * v0.2.2：对齐 Paseo v0.21.4 原生「任务 / 子代理」轨道面板——
 * trackMetrics 轨道几何（4/8/8|4/44|32/8/6/16/14）、状态图标 Circle/CircleDot/CircleCheck/CircleX、
 * 无信息栏（摘要/刷新/桌面标题/关闭全部移除）、
 * 清理操作行在列表上方固定可见（ListX 14 + base 文案 + sm 行尾计数/清理中/失败文案）、
 * 滚动区 flex 1 / minHeight 0 无固定 maxHeight（派单83 双态契约）、左缘 4+8=12 与抽屉标题对齐。
 * v0.3.0：waiting 待确认状态（Clock/statusWarning 不弱化、胶囊待确认口径）、行手风琴展开
 * latestNote、未完成项手动关单（统一 busy/operating 锁、失败面板内报错）。
 * v0.3.1+（dev）：视图改经官方 useAgent 从代理 metadata 原生响应式派生（根治重启后胶囊消失），
 * 面板不再挂载 refresh；useAgent 用可控替身注入代理快照。
 * useState/useRef/useEffect 用可重渲染的替身：状态真实更新，支持清理中/失败态断言。
 */
const mocks = vi.hoisted(() => ({
  view: null as any,
  rpcView: null as any,
  rpcError: null as any,
  rpcCalls: [] as any[],
  rpcGate: null as Promise<void> | null,
  liveCalls: [] as any[],
  liveFacts: null as any,
  liveError: null as any,
  agentSnapshot: null as any,
  useRealView: false,
}));

const hooks = vi.hoisted(() => ({
  states: [] as any[],
  refs: [] as any[],
  effects: [] as any[],
  stateIndex: 0,
  refIndex: 0,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (init: any) => {
      const i = hooks.stateIndex++;
      if (!(i in hooks.states)) hooks.states[i] = typeof init === "function" ? init() : init;
      const set = (value: any) => { hooks.states[i] = typeof value === "function" ? value(hooks.states[i]) : value; };
      return [hooks.states[i], set];
    },
    useRef: (value: any) => {
      const i = hooks.refIndex++;
      if (!(i in hooks.refs)) hooks.refs[i] = { current: value };
      return hooks.refs[i];
    },
    useEffect: (fn: any) => { hooks.effects.push(fn); },
  };
});
vi.mock("react-native", () => ({
  Platform: { OS: "web" },
  Pressable: function Pressable(_props: any) { return null; },
  Text: function Text(_props: any) { return null; },
  View: function View(_props: any) { return null; },
  TextInput: function TextInput(_props: any) { return null; },
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  ComposerPill: function ComposerPill(_props: any) { return null; },
  Icon: function Icon(_props: any) { return null; },
  ScrollView: function ScrollView(_props: any) { return null; },
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: { name?: string }) => async (input: any) => {
    // R174：面板挂载时另发一次只读 live RPC；与写控制 RPC 分开计数，不污染既有写动作断言。
    if (contract?.name === "requirement-checklist.live") {
      mocks.liveCalls.push(input);
      if (mocks.liveError) throw mocks.liveError;
      return mocks.liveFacts;
    }
    mocks.rpcCalls.push(input);
    if (mocks.rpcGate) await mocks.rpcGate;
    if (mocks.rpcError) throw mocks.rpcError;
    return mocks.rpcView ?? mocks.view;
  },
  useAgent: (_ref: any, selector?: (entity: any) => any) => {
    if (mocks.agentSnapshot === null) return null;
    return selector ? selector(mocks.agentSnapshot) : mocks.agentSnapshot;
  },
}));
vi.mock("../../client/requirements/requirement-view", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../client/requirements/requirement-view")>();
  return {
    ...actual,
    useRequirementView: (agentId: string, seed?: any) =>
      mocks.useRealView ? actual.useRequirementView(agentId, seed) : mocks.view,
  };
});

import { Pressable, Text, TextInput, View } from "react-native";
import { ComposerPill, Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import contribute from "../../index.client";
import { RequirementPanel } from "../../client/requirements/requirement-panel";
import { RequirementCard } from "../../client/requirements/card";
import { EXTRA_MUTED_OPACITY, fontSizeOf, textLineHeight, trackMetrics } from "../../client/requirements/theme";
import { requirementPill, requirementViewFromMetadata } from "../../client/requirements/requirement-view";
import { METADATA_KEY, newRequirementSessionDoc, type RequirementItem, type RequirementView } from "../../shared/contracts";
import { HIDDEN_VIEW, isRequirementPillVisible, requirementSessionState, summarizeRequirements } from "../../shared/requirements";

const theme = {
  colors: {
    surface0: "#000", surface1: "#111", surface2: "#222", foreground: "#fff", foregroundMuted: "#aaa",
    accent: "#0af", accentForeground: "#000", border: "#444", statusSuccess: "#0c0", statusWarning: "#fc0", statusDanger: "#f00",
  },
  fontSize: { base: 14 },
} as any;
const layout = { compact: false, platform: "web" } as any;
const compactLayout = { compact: true, platform: "ios" } as any;

const item = (patch: Partial<RequirementItem> = {}): RequirementItem => ({
  id: "R1", title: "需求", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1, ...patch,
});
const viewOf = (items: RequirementItem[], patch: Partial<RequirementView> = {}): RequirementView => {
  const summary = summarizeRequirements(items);
  return {
    visible: items.length > 0,
    sessionState: requirementSessionState(summary),
    items, summary, updatedAt: 1, ...patch,
  };
};

/** 宿主替身组件视为叶子；其余函数组件可按需展开（仅用于无钩子的纯展示组件）。 */
const LEAF_TYPES = new Set<any>([View, Text, Pressable, TextInput, Icon, ScrollView, ComposerPill]);
/** 收集 JSX 元素树中的全部元素；expand=true 时递归调用纯展示组件函数取得其子树。 */
function collect(node: any, out: any[] = [], expand = false): any[] {
  if (node === null || node === undefined || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const child of node) collect(child, out, expand); return out; }
  if (node.type) {
    out.push(node);
    if (expand && typeof node.type === "function" && !LEAF_TYPES.has(node.type)) {
      collect(node.type(node.props), out, expand);
    } else {
      collect(node.props?.children, out, expand);
    }
  }
  return out;
}
/** 把一个 Text 元素的子节点递归展平成完整文本（含嵌套 <Text> 与 JSX 插值拆出的数组）。 */
const textContent = (el: any): string => {
  const flatten = (node: any): string => {
    if (node === null || node === undefined || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(flatten).join("");
    if (typeof node === "object" && node.props) {
      // R248：纯内联 EmphasizedText 无钩子，按真实渲染语义展开其返回的片段后再展平文本。
      if (typeof node.type === "function" && !LEAF_TYPES.has(node.type)) return flatten(node.type(node.props));
      return flatten(node.props.children);
    }
    return "";
  };
  return flatten(el.props.children);
};
const texts = (tree: any[]) => tree.filter(el => el.type === Text).map(textContent);
const pressables = (tree: any[]) => tree.filter(el => el.type === Pressable);
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

function resetHooks() {
  hooks.states.length = 0; hooks.refs.length = 0; hooks.effects.length = 0;
  hooks.stateIndex = 0; hooks.refIndex = 0;
}
/** 渲染面板并运行挂载 effect；fresh=false 保留状态与 ref，用于状态更新后的重渲染。 */
function renderPanel(props: any, fresh = true): any[] {
  if (fresh) resetHooks();
  hooks.stateIndex = 0; hooks.refIndex = 0;
  const tree = collect(RequirementPanel(props), [], true);
  for (const fn of hooks.effects.splice(0)) fn();
  return tree;
}

let warnSpy: any;
beforeEach(() => {
  mocks.view = null; mocks.rpcView = null; mocks.rpcError = null; mocks.rpcCalls.length = 0; mocks.rpcGate = null;
  mocks.liveCalls.length = 0; mocks.liveFacts = null; mocks.liveError = null;
  mocks.agentSnapshot = null;
  mocks.useRealView = false;
  resetHooks();
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => { warnSpy.mockRestore(); });

describe("胶囊注册与清理", () => {
  it("统一入口注册需求胶囊（连同目标/批注入口），cleanup 正确注销全部注册", async () => {
    const calls: string[] = [], released: string[] = [];
    const pills: any[] = [];
    const client = new Proxy({}, {
      get: (_target, prop) => {
        if (typeof prop !== "string") return undefined;
        return (...args: any[]) => {
          calls.push(prop);
          if (prop === "addComposerPillItem") pills.push(args[0]);
          return () => { released.push(prop); };
        };
      },
    });
    const cleanup = contribute(client as any);
    // 3 合 1 统一入口：三个原有胶囊 + R50「待确认 · N」胶囊 + 批注附件源/动作/快捷键 + 目标屏幕与 Command Center
    // + /goal 客户端斜杠命令接管（派单 67）+ R48 多选卡片时间线 renderer/transformer。
    // 派单 223（R81）：宿主按注册顺序渲染胶囊——待确认 → 批注 → 目标（停下位）→ 需求 → 目标（末位）。
    // 正常态目标只在末位渲染；目标不会自己继续时只在停下位渲染（同一工厂、两个注册位置，任一时刻至多一枚）。
    expect(calls).toEqual([
      // R193 契约更新依据：新增官方 addSettingsScreen「诊断」页（仅键盘信标一个默认关闭开关；方案A无开关），
      // 注册在 removers 首位并纳入统一 cleanup；其余注册顺序与胶囊顺序不变。
      "addSettingsScreen",
      "addAttachmentSource",
      // R145：问答 v3 注册官方胶囊 choices-pending + 全屏专注页 addScreen + 主会话底部轻提示 addChatFooterItem。
      "addComposerPillItem", "addScreen", "addChatFooterItem",
      // R81（派单 223）：批注 + 目标停下位 + 需求 + 目标末位，共五个胶囊注册（含上面的问答胶囊）。
      "addComposerPillItem", "addComposerPillItem", "addComposerPillItem", "addComposerPillItem",
      "addScreen", "addCommandCenterItem",
      "addSlashCommand",
      "addTimelineRenderer", "addTimelineTransformer",
      // R208: desktop Web shell registers its own parallel message-bottom strip renderer + transformer.
      "addTimelineRenderer", "addTimelineTransformer",
      "addAction", "addKeybinding",
    ]);
    const contribution = pills.find(pill => pill.id === "requirement-checklist");
    expect(contribution).toMatchObject({ id: "requirement-checklist", title: "需求清单" });
    expect(typeof contribution.Component).toBe("function");
    expect(pills.map(pill => pill.id)).toEqual(["choices-pending", "annotations", "session-goal-attention", "requirement-checklist", "session-goal"]);
    expect(pills.filter(pill => pill.id.startsWith("session-goal")).map(pill => pill.title)).toEqual(["会话目标", "会话目标"]);
    await cleanup();
    expect(released).toEqual(calls);
  });

  it("无可见需求时胶囊完全隐藏；有需求时展示 ClipboardList 胶囊并点开只读面板", () => {
    let Component: any;
    const client = new Proxy({}, {
      get: (_target, prop) => (...args: any[]) => {
        if (prop === "addComposerPillItem" && args[0].id === "requirement-checklist") Component = args[0].Component;
        return () => {};
      },
    });
    contribute(client as any);
    const openPopover = vi.fn();
    const props = { agentId: "agent-a", workspaceId: "ws", theme, layout, openPopover, openScreen: vi.fn(), host: { id: "h", label: "H" } };

    mocks.view = null;
    expect(Component(props)).toBeNull();
    mocks.view = viewOf([]);
    expect(Component(props)).toBeNull();
    mocks.view = viewOf([item()], { visible: false });
    expect(Component(props)).toBeNull();

    const view = viewOf([item(), item({ id: "R2", status: "done" })]);
    mocks.view = view;
    const pill = Component(props);
    expect(pill.type).toBe(ComposerPill);
    expect(pill.props).toMatchObject({ icon: "ClipboardList", title: "需求清单", label: "需求 · 1/2" });
    pill.props.onPress();
    expect(openPopover).toHaveBeenCalledTimes(1);
    const PopoverContent = openPopover.mock.calls[0]![0];
    const panel = PopoverContent({ ...props, close: vi.fn() });
    expect(panel.type).toBe(RequirementPanel);
    expect(panel.props.seed).toBe(view);
  });
});

describe("requirementPill 文案口径", () => {
  it("R233：隐藏/空清单/仅 1 条有效需求（各状态、全取消、仅已并入）返回 null；activeTotal>=2 时全部完成与普通进度各有文案", () => {
    expect(requirementPill(null)).toBeNull();
    expect(requirementPill(viewOf([]))).toBeNull();
    expect(requirementPill(viewOf([item()], { visible: false }))).toBeNull();
    for (const status of ["pending", "in_progress", "waiting", "done", "cancelled"] as const) {
      const single = viewOf([item({ status })]);
      expect(isRequirementPillVisible(single), `${status} 单条隐藏`).toBe(false);
      expect(requirementPill(single), `${status} 单条无胶囊`).toBeNull();
    }
    expect(requirementPill(viewOf([item({ status: "cancelled" }), item({ id: "R2", status: "cancelled" })]))).toBeNull();
    expect(requirementPill(viewOf([item({ status: "cancelled", mergedInto: "R9" })]))).toBeNull();
    expect(requirementPill(viewOf([item({ status: "done" }), item({ id: "R2", status: "cancelled" })]))).toBeNull();
    expect(requirementPill(viewOf([item({ status: "done" }), item({ id: "R2", status: "done" }), item({ id: "R3", status: "cancelled" })]))).toEqual({ title: "需求清单", label: "需求 · 已完成 2/2" });
    expect(requirementPill(viewOf([item({ status: "done" }), item({ id: "R2", status: "done" })]))).toEqual({ title: "需求清单", label: "需求 · 已完成 2/2" });
    expect(requirementPill(viewOf([item(), item({ id: "R2", status: "done" })]))).toEqual({ title: "需求清单", label: "需求 · 1/2" });
    expect(requirementPill(viewOf([item({ status: "in_progress" }), item({ id: "R2" })]))).toEqual({ title: "需求清单", label: "需求 · 0/2" });
  });

  it("R233：没有进行中、activeTotal>=2 且只剩待确认时显示「需求 · 待确认 X/Y」；仍有进行中则保持普通口径", () => {
    expect(requirementPill(viewOf([item({ status: "waiting" })]))).toBeNull();
    expect(requirementPill(viewOf([item({ status: "waiting" }), item({ id: "R2", status: "waiting" })]))).toEqual({ title: "需求清单", label: "需求 · 待确认 0/2" });
    expect(requirementPill(viewOf([item({ status: "waiting" }), item({ id: "R2", status: "done" })]))).toEqual({ title: "需求清单", label: "需求 · 待确认 1/2" });
    expect(requirementPill(viewOf([item(), item({ id: "R2", status: "waiting" }), item({ id: "R3", status: "done" })]))).toEqual({ title: "需求清单", label: "需求 · 待确认 1/3" });
    // 有进行中条目时不抢占普通进度口径。
    expect(requirementPill(viewOf([item({ status: "in_progress" }), item({ id: "R2", status: "waiting" })]))).toEqual({ title: "需求清单", label: "需求 · 0/2" });
    // 待确认未落定不算 completed。
    expect(requirementPill(viewOf([item({ status: "done" }), item({ id: "R2", status: "waiting" })]))).toEqual({ title: "需求清单", label: "需求 · 待确认 1/2" });
  });
});

describe("官方 useAgent 响应式派生（根治重启后胶囊消失）", () => {
  const docOf = (items: RequirementItem[], patch: any = {}) => ({
    ...newRequirementSessionDoc("agent-a"), nextSeq: items.length + 1, updatedAt: 5, items, ...patch,
  });
  const snapshotWith = (metadata: Record<string, unknown>) => ({ id: "agent-a", metadata });

  it("requirementViewFromMetadata：无键/损坏/归属不符一律隐藏；合法文档按口径派生", () => {
    expect(requirementViewFromMetadata(null, "agent-a")).toEqual(HIDDEN_VIEW);
    expect(requirementViewFromMetadata(undefined, "agent-a")).toEqual(HIDDEN_VIEW);
    expect(requirementViewFromMetadata({}, "agent-a")).toEqual(HIDDEN_VIEW);
    expect(requirementViewFromMetadata({ [METADATA_KEY]: { broken: true } }, "agent-a")).toEqual(HIDDEN_VIEW);
    expect(requirementViewFromMetadata({ [METADATA_KEY]: docOf([item()], { agentId: "agent-other" }) }, "agent-a")).toEqual(HIDDEN_VIEW);
    const view = requirementViewFromMetadata({ [METADATA_KEY]: docOf([item(), item({ id: "R2", status: "done" })]) }, "agent-a");
    expect(view.visible).toBe(true);
    expect(view.summary).toMatchObject({ total: 2, done: 1, activeTotal: 2 });
    // 归档文档隐藏（不泄露归档内容）。
    expect(requirementViewFromMetadata({ [METADATA_KEY]: docOf([item()], { archivedAt: 123 }) }, "agent-a")).toEqual(HIDDEN_VIEW);
    // 空清单隐藏。
    expect(requirementViewFromMetadata({ [METADATA_KEY]: docOf([]) }, "agent-a")).toEqual(HIDDEN_VIEW);
  });

  it("useRequirementView：快照未到达用种子占位；快照到达后权威派生（重启水合即恢复）", async () => {
    const actual = await vi.importActual<typeof import("../../client/requirements/requirement-view")>("../../client/requirements/requirement-view");
    const seeded = viewOf([item({ title: "种子需求" })]);
    // 快照未进入宿主缓存：面板用种子占位，胶囊暂隐藏。
    mocks.agentSnapshot = null;
    expect(actual.useRequirementView("agent-a", seeded)).toBe(seeded);
    expect(actual.useRequirementView("agent-a")).toBeNull();
    // 快照到达但无本插件键：权威隐藏（不是读取中）。
    mocks.agentSnapshot = snapshotWith({});
    expect(actual.useRequirementView("agent-a", seeded)).toEqual(HIDDEN_VIEW);
    // 快照带合法文档：立即派生可见视图——守护进程重启后宿主重新水合快照即恢复，不再永久隐藏。
    mocks.agentSnapshot = snapshotWith({ [METADATA_KEY]: docOf([item({ title: "重启后恢复" })]) });
    const view = actual.useRequirementView("agent-a", seeded);
    expect(view?.visible).toBe(true);
    expect(view?.items[0]!.title).toBe("重启后恢复");
    // 同一 hook 随快照更新实时变化（模拟宿主广播）。
    mocks.agentSnapshot = snapshotWith({ [METADATA_KEY]: docOf([item({ title: "重启后恢复" }), item({ id: "R2", status: "done" })]) });
    expect(actual.useRequirementView("agent-a")?.summary.done).toBe(1);
  });

  it("胶囊直接消费 useAgent 快照：快照更新即重渲染，无需任何插件订阅", () => {
    mocks.useRealView = true;
    let Component: any;
    const client = new Proxy({}, {
      get: (_target, prop) => (...args: any[]) => {
        if (prop === "addComposerPillItem" && args[0].id === "requirement-checklist") Component = args[0].Component;
        return () => {};
      },
    });
    contribute(client as any);
    const props = { agentId: "agent-a", workspaceId: "ws", theme, layout, openPopover: vi.fn(), openScreen: vi.fn(), host: { id: "h", label: "H" } };
    // 无快照：隐藏。
    mocks.agentSnapshot = null;
    expect(Component(props)).toBeNull();
    // 快照带需求：展示胶囊。
    mocks.agentSnapshot = snapshotWith({ [METADATA_KEY]: docOf([item(), item({ id: "R2", status: "done" })]) });
    const pill = Component(props);
    expect(pill.type).toBe(ComposerPill);
    expect(pill.props.label).toBe("需求 · 1/2");
    // 宿主广播更新快照：胶囊口径即时变化。
    mocks.agentSnapshot = snapshotWith({ [METADATA_KEY]: docOf([item({ status: "done" }), item({ id: "R2", status: "done" })]) });
    expect(Component(props).props.label).toBe("需求 · 已完成 2/2");
    // 归档：收起。
    mocks.agentSnapshot = snapshotWith({ [METADATA_KEY]: docOf([item()], { archivedAt: 9 }) });
    expect(Component(props)).toBeNull();
  });
});

describe("trackMetrics / fontSizeOf 原生令牌", () => {
  it("fontSizeOf：数字取值，缺失/非数字回退", () => {
    expect(fontSizeOf({ fontSize: { base: 16 } as any }, "base", 14)).toBe(16);
    expect(fontSizeOf({}, "base", 14)).toBe(14);
    expect(fontSizeOf({ fontSize: undefined }, "lg", 17)).toBe(17);
    expect(fontSizeOf({ fontSize: { base: "16" } as any }, "base", 14)).toBe(14);
  });

  it("trackMetrics 触屏（compact）：4/8/8/44/8/6/16/14，与原生 trackRow 同值", () => {
    expect(trackMetrics(true)).toEqual({
      rowMarginH: 4, rowPaddingH: 8, rowPaddingV: 8, rowMinHeight: 44, gap: 8, radius: 6, statusIcon: 16, actionIcon: 14,
    });
  });

  it("trackMetrics 鼠标（宽屏）：paddingVertical 4、minHeight 32，其余同值", () => {
    expect(trackMetrics(false)).toEqual({
      rowMarginH: 4, rowPaddingH: 8, rowPaddingV: 4, rowMinHeight: 32, gap: 8, radius: 6, statusIcon: 16, actionIcon: 14,
    });
  });

  it("textLineHeight = round(fontSize * 1.4)：完整换行标题的行高", () => {
    expect(textLineHeight(14)).toBe(20);
    expect(textLineHeight(15)).toBe(21);
    expect(textLineHeight(12)).toBe(17);
    expect(textLineHeight(9)).toBe(13);
  });

  it("EXTRA_MUTED_OPACITY = 0.6（foregroundExtraMuted 的近似）", () => {
    expect(EXTRA_MUTED_OPACITY).toBe(0.6);
  });
});

describe("RequirementPanel 轨道面板契约", () => {
  const panelProps = (patch: any = {}) => ({
    agentId: "agent-a", workspaceId: "ws", theme, layout, close: vi.fn(), openScreen: vi.fn(),
    host: { id: "h", label: "H" }, seed: null, ...patch,
  });
  const rootOf = (tree: any[]) => tree.find(el => el.props?.testID === "requirement-checklist-panel")!;
  const clearBtnOf = (tree: any[]) => pressables(tree).find(el => el.props.accessibilityLabel === "清理已完成和已取消的需求")!;

  it("容器：桌面 width 380 / 手机 100%，maxWidth 100%、flex 1、minHeight 0、上 4（手机 0）下 4，无背景色、无左右内边距（派单83 双态契约）", () => {
    mocks.view = viewOf([item(), item({ id: "R2", status: "in_progress" })]);
    const desktop = rootOf(renderPanel(panelProps()));
    expect(desktop.props.style.width).toBe(380);
    expect(desktop.props.style.maxWidth).toBe("100%");
    expect(desktop.props.style.flex).toBe(1);
    expect(desktop.props.style.minHeight).toBe(0);
    expect(desktop.props.style.paddingTop).toBe(4);
    expect(desktop.props.style.paddingBottom).toBe(4);
    expect(desktop.props.style.backgroundColor).toBeUndefined();
    expect(desktop.props.style.paddingHorizontal).toBeUndefined();
    const compact = rootOf(renderPanel(panelProps({ layout: compactLayout })));
    expect(compact.props.style.width).toBe("100%");
    expect(compact.props.style.paddingTop).toBe(0);
    expect(compact.props.style.paddingBottom).toBe(4);
    expect(compact.props.style.backgroundColor).toBeUndefined();
  });

  it("信息栏整体移除：无「需求清单」标题、无「已完成 x/y」摘要、无刷新/关闭按钮、无进度条", () => {
    mocks.view = viewOf([item({ status: "done" }), item({ id: "R2" }), item({ id: "R3", status: "cancelled" })]);
    for (const l of [layout, compactLayout]) {
      const tree = renderPanel(panelProps({ layout: l }));
      expect(texts(tree)).not.toContain("需求清单");
      expect(texts(tree).some(t => t.startsWith("已完成"))).toBe(false);
      expect(texts(tree).some(t => t.includes("全部已完成"))).toBe(false);
      expect(texts(tree).some(t => t.includes("已全部取消"))).toBe(false);
      expect(texts(tree).some(t => t.includes("%"))).toBe(false);
      const iconNames = tree.filter(el => el.type === Icon).map(el => el.props.name);
      expect(iconNames).not.toContain("RefreshCw");
      expect(iconNames).not.toContain("X");
      expect(tree.some(el => el.props?.accessibilityRole === "progressbar")).toBe(false);
      expect(tree.some(el => el.props?.accessibilityLabel === "刷新需求清单")).toBe(false);
      expect(tree.some(el => el.props?.accessibilityLabel === "关闭需求清单")).toBe(false);
    }
  });

  it("Pressable 数量：折叠态每行恰 1 个手风琴按钮；有可清理项再加 1 个清理行；全组件树 0 个 TextInput", () => {
    mocks.view = viewOf([item(), item({ id: "R2", status: "in_progress" })]);
    for (const l of [layout, compactLayout]) {
      const tree = renderPanel(panelProps({ layout: l }));
      expect(pressables(tree)).toHaveLength(2);
      expect(pressables(tree).every(el => el.props.accessibilityRole === "button")).toBe(true);
      expect(tree.some(el => el.type === TextInput)).toBe(false);
    }
    mocks.view = viewOf([item({ status: "done" }), item({ id: "R2", status: "cancelled" }), item({ id: "R3" })]);
    for (const l of [layout, compactLayout]) {
      const tree = renderPanel(panelProps({ layout: l }));
      expect(pressables(tree)).toHaveLength(4); // 3 行 + 1 清理行
      expect(pressables(tree).filter(el => el.props.accessibilityLabel === "清理已完成和已取消的需求")).toHaveLength(1);
      expect(tree.some(el => el.type === TextInput)).toBe(false);
    }
  });

  it("R174：挂载只发一次只读 live RPC；视图仍由官方 useAgent 原生响应式供给，不挂载 control get/refresh/写入", async () => {
    mocks.view = viewOf([item(), item({ id: "R2", status: "in_progress" })]);
    const props = panelProps();
    renderPanel(props);
    await tick();
    expect(mocks.rpcCalls).toEqual([]);
    expect(mocks.liveCalls).toEqual([{ agentId: "agent-a" }]);
  });

  it("滚动区：flex 1 / minHeight 0，无固定 maxHeight（派单83：弹性滚动器，由宿主 80% 屏高 / 440 约束）", () => {
    mocks.view = viewOf([item(), item({ id: "R2", status: "pending" })]);
    for (const l of [layout, compactLayout]) {
      const scroll = renderPanel(panelProps({ layout: l })).find(el => el.type === ScrollView)!;
      expect(scroll.props.style).toEqual({ flex: 1, minHeight: 0 });
      expect(scroll.props.style.maxHeight).toBeUndefined();
      expect(scroll.props.contentContainerStyle).toEqual({ paddingBottom: 4 });
    }
  });

  it("固定顶部（派单83）：清理操作行 / 分隔线 / 错误位 flexShrink 0，受限高度下绝不被挤压", () => {
    mocks.view = viewOf([item({ status: "done" }), item({ id: "R2" })]);
    const tree = renderPanel(panelProps());
    const clearBtn = clearBtnOf(tree);
    expect(clearBtn.props.style({ pressed: false }).flexShrink).toBe(0);
    // 清理行下分隔线（height 1 / marginVertical 4）flexShrink 0（存在性断言，避免与卡片分组分隔线顺序歧义）。
    const dividers = tree.filter(el => el.type === View && el.props?.style?.height === 1 && el.props?.style?.marginVertical === 4);
    expect(dividers.some(d => d.props.style.flexShrink === 0)).toBe(true);
  });

  it("清理行轨道几何：marginH 4 / paddingH 8 / paddingV 触屏 8 鼠标 4 / minHeight 44|32 / radius 6 / gap 8 / 居中；按下或悬停填充 surface2", () => {
    mocks.view = viewOf([item({ status: "done" }), item({ id: "R2" })]);
    const props = panelProps();
    let tree = renderPanel(props);
    const desktopBtn = clearBtnOf(tree);
    const idle = desktopBtn.props.style({ pressed: false });
    expect(idle.flexDirection).toBe("row");
    expect(idle.alignItems).toBe("center");
    expect(idle.gap).toBe(8);
    expect(idle.marginHorizontal).toBe(4);
    expect(idle.paddingHorizontal).toBe(8);
    expect(idle.paddingVertical).toBe(4);
    expect(idle.minHeight).toBe(32);
    expect(idle.borderRadius).toBe(6);
    expect(idle.backgroundColor).toBe("transparent");
    expect(desktopBtn.props.style({ pressed: true }).backgroundColor).toBe(theme.colors.surface2);
    // 鼠标悬停（onHoverIn/Out）同样填充 surface2，移出恢复透明。
    desktopBtn.props.onHoverIn();
    tree = renderPanel(props, false);
    expect(clearBtnOf(tree).props.style({ pressed: false }).backgroundColor).toBe(theme.colors.surface2);
    clearBtnOf(tree).props.onHoverOut();
    tree = renderPanel(props, false);
    expect(clearBtnOf(tree).props.style({ pressed: false }).backgroundColor).toBe("transparent");
    const compactBtn = clearBtnOf(renderPanel(panelProps({ layout: compactLayout })));
    const compactIdle = compactBtn.props.style({ pressed: false });
    expect(compactIdle.paddingVertical).toBe(8);
    expect(compactIdle.minHeight).toBe(44);
  });

  it("清理行内容：ListX 14 foregroundMuted + base foreground 文案 + sm foregroundMuted 行尾计数；三种文案", () => {
    // 仅已完成。
    mocks.view = viewOf([item({ status: "done" }), item({ id: "R2", status: "done" })]);
    let tree = renderPanel(panelProps());
    expect(texts(tree)).toContain("清理已完成");
    expect(texts(tree)).toContain("2");
    // 仅已取消。
    mocks.view = viewOf([item({ status: "cancelled" })]);
    tree = renderPanel(panelProps());
    expect(texts(tree)).toContain("清理已取消");
    expect(texts(tree)).toContain("1");
    // 已完成 + 已取消（另有未完成项）。
    mocks.view = viewOf([item({ status: "done" }), item({ id: "R2", status: "cancelled" }), item({ id: "R3" })]);
    tree = renderPanel(panelProps());
    expect(texts(tree)).toContain("清理已完成和已取消");
    expect(texts(tree)).toContain("2");
    const listX = tree.filter(el => el.type === Icon).find(el => el.props.name === "ListX")!;
    expect(listX.props.size).toBe(14);
    expect(listX.props.color).toBe(theme.colors.foregroundMuted);
    const label = tree.find(el => el.type === Text && textContent(el) === "清理已完成和已取消")!;
    expect(label.props.style.fontSize).toBe(14);
    expect(label.props.style.color).toBe(theme.colors.foreground);
    expect(label.props.style.flex).toBe(1);
    const trailing = tree.find(el => el.type === Text && textContent(el) === "2")!;
    expect(trailing.props.style.fontSize).toBe(12);
    expect(trailing.props.style.color).toBe(theme.colors.foregroundMuted);
    // 手机端行尾计数用 sm 兜底 13。
    const compactTree = renderPanel(panelProps({ layout: compactLayout }));
    const compactTrailing = compactTree.find(el => el.type === Text && textContent(el) === "2")!;
    expect(compactTrailing.props.style.fontSize).toBe(13);
  });

  it("清理行下方分隔线：仅当下面还有列表行时显示（height 1 / marginVertical 4 / border 色）", () => {
    mocks.view = viewOf([item({ status: "done" }), item({ id: "R2" })]);
    const tree = renderPanel(panelProps());
    const dividers = tree.filter(el => el.type === View && el.props.style?.height === 1 && el.props.style?.marginVertical === 4);
    // 清理行下 1 条 + open/closed 分组间 1 条。
    expect(dividers).toHaveLength(2);
    for (const d of dividers) expect(d.props.style.backgroundColor).toBe(theme.colors.border);
    // 仅已结束组：只有清理行下 1 条，无分组分隔线。
    mocks.view = viewOf([item({ status: "done" }), item({ id: "R2", status: "cancelled" })]);
    const closedOnly = renderPanel(panelProps());
    expect(closedOnly.filter(el => el.type === View && el.props.style?.height === 1 && el.props.style?.marginVertical === 4)).toHaveLength(1);
    // 无可清理项：无清理行、无分隔线。
    mocks.view = viewOf([item(), item({ id: "R2", status: "in_progress" })]);
    const openOnly = renderPanel(panelProps());
    expect(openOnly.filter(el => el.type === View && el.props.style?.height === 1)).toHaveLength(0);
  });

  it("清理中：行尾显示「清理中…」，按钮 disabled，operating 防重入", async () => {
    mocks.view = viewOf([item(), item({ id: "R2", status: "done" })]);
    let openGate!: () => void;
    mocks.rpcGate = new Promise<void>(resolve => { openGate = resolve; });
    const props = panelProps();
    let tree = renderPanel(props);
    clearBtnOf(tree).props.onPress();
    tree = renderPanel(props, false);
    expect(texts(tree)).toContain("清理中…");
    expect(clearBtnOf(tree).props.disabled).toBe(true);
    // 清理中再次按压不产生新的 RPC（operating 防重入）。
    const callsBefore = mocks.rpcCalls.length;
    clearBtnOf(tree).props.onPress();
    await tick();
    expect(mocks.rpcCalls.length).toBe(callsBefore);
    openGate();
    await tick();
    tree = renderPanel(props, false);
    expect(texts(tree)).not.toContain("清理中…");
    expect(clearBtnOf(tree).props.disabled).toBe(false);
  });

  it("清理返回仍有 >=2 条有效需求：不调用 close，原地展示剩余列表", async () => {
    mocks.view = viewOf([item(), item({ id: "R3", status: "pending" }), item({ id: "R2", status: "done" })]);
    mocks.rpcView = viewOf([item(), item({ id: "R3", status: "pending" })]);
    const props = panelProps();
    const tree = renderPanel(props);
    clearBtnOf(tree).props.onPress();
    await tick();
    expect(mocks.rpcCalls).toEqual([
      { agentId: "agent-a", action: "clear_closed" },
    ]);
    expect(props.close).not.toHaveBeenCalled();
    const after = renderPanel(props, false);
    expect(texts(after)).toContain("R1 需求");
  });

  it("清理到仅剩 1 条有效需求：R233 立即调用 close 关闭面板（桌面与 compact 一致），绝不留下悬空弹层", async () => {
    mocks.view = viewOf([item(), item({ id: "R2", status: "done" }), item({ id: "R3", status: "cancelled" })]);
    mocks.rpcView = viewOf([item()]);
    for (const layoutMode of [layout, compactLayout]) {
      mocks.rpcCalls.length = 0;
      const props = panelProps({ layout: layoutMode });
      const tree = renderPanel(props);
      clearBtnOf(tree).props.onPress();
      await tick();
      expect(mocks.rpcCalls).toEqual([{ agentId: "agent-a", action: "clear_closed" }]);
      expect(props.close).toHaveBeenCalledTimes(1);
    }
  });

  it("清理到 0（返回隐藏）：调用 close 关闭面板；全组件树零 TextInput", async () => {
    mocks.view = viewOf([item({ status: "done" }), item({ id: "R2", status: "done" })]);
    mocks.rpcView = { ...HIDDEN_VIEW };
    const props = panelProps();
    const tree = renderPanel(props);
    expect(tree.some(el => el.type === TextInput)).toBe(false);
    clearBtnOf(tree).props.onPress();
    await tick();
    expect(mocks.rpcCalls).toEqual([
      { agentId: "agent-a", action: "clear_closed" },
    ]);
    expect(props.close).toHaveBeenCalledTimes(1);
  });

  it("清理失败：不关闭面板，行尾「清理失败，点按重试」（statusWarning）+ 下方错误原文行（sm / statusWarning / 左右 12）", async () => {
    mocks.view = viewOf([item({ status: "done" }), item({ id: "R2", status: "done" })]);
    mocks.rpcError = new Error("需求清单索引无法读取");
    const props = panelProps();
    let tree = renderPanel(props);
    clearBtnOf(tree).props.onPress();
    await tick();
    expect(props.close).not.toHaveBeenCalled();
    tree = renderPanel(props, false);
    expect(texts(tree)).toContain("清理失败，点按重试");
    expect(texts(tree)).toContain("需求清单索引无法读取");
    const trailing = tree.find(el => el.type === Text && textContent(el) === "清理失败，点按重试")!;
    expect(trailing.props.style.color).toBe(theme.colors.statusWarning);
    expect(trailing.props.style.fontSize).toBe(12);
    const detail = tree.find(el => el.type === Text && textContent(el) === "需求清单索引无法读取")!;
    expect(detail.props.style.color).toBe(theme.colors.statusWarning);
    expect(detail.props.style.fontSize).toBe(12);
    expect(detail.props.style.paddingHorizontal).toBe(12);
    expect(detail.props.style.paddingBottom).toBe(4);
    expect(detail.props.accessibilityRole).toBe("alert");
    // 失败后再次按压可重试（清除错误、重新进入清理中）。
    mocks.rpcError = null;
    mocks.rpcView = viewOf([]);
    clearBtnOf(tree).props.onPress();
    await tick();
    expect(props.close).toHaveBeenCalledTimes(1); // 重试清理到 0 → 关闭
  });

  it("无视图显示「正在读取需求…」；空清单显示「暂无需求」：sm / foregroundMuted / 左右 12 上下 12 / 左对齐", () => {
    mocks.view = null;
    let tree = renderPanel(panelProps());
    const loading = tree.find(el => el.type === Text && textContent(el) === "正在读取需求…")!;
    expect(loading.props.style.fontSize).toBe(12);
    expect(loading.props.style.color).toBe(theme.colors.foregroundMuted);
    expect(loading.props.style.paddingHorizontal).toBe(12);
    expect(loading.props.style.paddingVertical).toBe(12);
    expect(loading.props.style.textAlign).toBeUndefined();
    mocks.view = viewOf([], { visible: false });
    tree = renderPanel(panelProps());
    expect(texts(tree)).toContain("暂无需求");
    expect(texts(tree)).not.toContain("已完成 0/0");
    expect(texts(tree).some(t => t.startsWith("已完成"))).toBe(false);
  });
});

describe("RequirementPanel 手风琴与手动关单", () => {
  const props = (patch: any = {}) => ({
    agentId: "agent-a", workspaceId: "ws", theme, layout, close: vi.fn(), openScreen: vi.fn(),
    host: { id: "h", label: "H" }, seed: null, ...patch,
  });
  const rowOf = (tree: any[], id: string) => pressables(tree).find(el => String(el.props.accessibilityLabel).startsWith(`${id} `))!;
  const actionBtn = (tree: any[], label: string) => pressables(tree).find(el => el.props.accessibilityLabel === label)!;
  const clearBtnOf = (tree: any[]) => pressables(tree).find(el => el.props.accessibilityLabel === "清理已完成和已取消的需求")!;

  it("点击单条原地展开 latestNote；同一时刻仅展开一条；再点收起", () => {
    mocks.view = viewOf([
      item({ id: "R1", title: "甲", latestNote: "甲的进展" }),
      item({ id: "R2", title: "乙", status: "in_progress", latestNote: "乙的进展" }),
    ]);
    const p = props();
    let tree = renderPanel(p);
    expect(texts(tree)).not.toContain("甲的进展");
    rowOf(tree, "R1").props.onPress();
    tree = renderPanel(p, false);
    expect(texts(tree)).toContain("甲的进展");
    expect(rowOf(tree, "R1").props.accessibilityState).toEqual({ expanded: true });
    expect(rowOf(tree, "R2").props.accessibilityState).toEqual({ expanded: false });
    // 展开另一条：前一条自动收起（手风琴，面板不膨胀）。
    rowOf(tree, "R2").props.onPress();
    tree = renderPanel(p, false);
    expect(texts(tree)).toContain("乙的进展");
    expect(texts(tree)).not.toContain("甲的进展");
    // 再点同一条收起。
    rowOf(tree, "R2").props.onPress();
    tree = renderPanel(p, false);
    expect(texts(tree)).not.toContain("乙的进展");
  });

  it("未完成项展开渲染「标记完成/取消需求」，点击发送 set_status 判别输入", async () => {
    mocks.view = viewOf([item({ id: "R1", title: "甲", latestNote: "进展" }), item({ id: "R2", title: "乙", status: "pending" })]);
    const p = props();
    let tree = renderPanel(p);
    rowOf(tree, "R1").props.onPress();
    tree = renderPanel(p, false);
    expect(texts(tree)).toContain("标记完成");
    expect(texts(tree)).toContain("取消需求");
    actionBtn(tree, "标记完成 R1").props.onPress();
    await tick();
    expect(mocks.rpcCalls).toContainEqual({ agentId: "agent-a", action: "set_status", itemId: "R1", status: "done" });
    // 关单成功自动收起该条（展开卫生）；再展开后取消按钮走 cancelled。
    tree = renderPanel(p, false);
    expect(texts(tree)).not.toContain("进展");
    expect(rowOf(tree, "R1").props.accessibilityState).toEqual({ expanded: false });
    rowOf(tree, "R1").props.onPress();
    tree = renderPanel(p, false);
    actionBtn(tree, "取消需求 R1").props.onPress();
    await tick();
    expect(mocks.rpcCalls).toContainEqual({ agentId: "agent-a", action: "set_status", itemId: "R1", status: "cancelled" });
  });

  it("已结束项展开只展示备注，不渲染任何关单按钮", () => {
    mocks.view = viewOf([
      item({ id: "R1", status: "done", latestNote: "验收通过" }),
      item({ id: "R2", status: "cancelled", latestNote: "用户撤销" }),
      item({ id: "R3", status: "done", title: "另一已完成" }),
    ]);
    const p = props();
    let tree = renderPanel(p);
    rowOf(tree, "R1").props.onPress();
    tree = renderPanel(p, false);
    expect(texts(tree)).toContain("验收通过");
    expect(texts(tree)).not.toContain("标记完成");
    expect(texts(tree)).not.toContain("取消需求");
    // 3 行 + 1 清理行，无额外按钮（R233：保留 2 条有效需求使面板处于可见态）。
    expect(pressables(tree)).toHaveLength(4);
    rowOf(tree, "R2").props.onPress();
    tree = renderPanel(p, false);
    expect(texts(tree)).toContain("用户撤销");
    expect(pressables(tree)).toHaveLength(4);
  });

  it("手动关单进行中：关单按钮与清理行统一 busy 禁用，operating 防重入，不误报「清理中…」", async () => {
    mocks.view = viewOf([item({ id: "R1", latestNote: "进展" }), item({ id: "R2", status: "done" })]);
    let openGate!: () => void;
    mocks.rpcGate = new Promise<void>(resolve => { openGate = resolve; });
    const p = props();
    let tree = renderPanel(p);
    rowOf(tree, "R1").props.onPress();
    tree = renderPanel(p, false);
    actionBtn(tree, "标记完成 R1").props.onPress();
    tree = renderPanel(p, false);
    expect(actionBtn(tree, "标记完成 R1").props.disabled).toBe(true);
    expect(actionBtn(tree, "取消需求 R1").props.disabled).toBe(true);
    expect(clearBtnOf(tree).props.disabled).toBe(true);
    expect(texts(tree)).not.toContain("清理中…");
    const callsBefore = mocks.rpcCalls.length;
    actionBtn(tree, "取消需求 R1").props.onPress();
    clearBtnOf(tree).props.onPress();
    await tick();
    expect(mocks.rpcCalls.length).toBe(callsBefore);
    openGate();
    await tick();
    tree = renderPanel(p, false);
    // 关单成功：自动收起该条，按钮随展开区消失；清理行锁释放。
    expect(texts(tree)).not.toContain("进展");
    expect(rowOf(tree, "R1").props.accessibilityState).toEqual({ expanded: false });
    expect(clearBtnOf(tree).props.disabled).toBe(false);
  });

  it("手动关单失败：面板内展示错误原文（alert）、不关闭面板；无清理行时也可见且不出现清理失败文案", async () => {
    mocks.view = viewOf([item({ id: "R1", latestNote: "进展" }), item({ id: "R2", title: "乙", status: "pending" })]);
    mocks.rpcError = new Error("需求清单索引无法读取");
    const p = props();
    let tree = renderPanel(p);
    rowOf(tree, "R1").props.onPress();
    tree = renderPanel(p, false);
    actionBtn(tree, "标记完成 R1").props.onPress();
    await tick();
    expect(p.close).not.toHaveBeenCalled();
    tree = renderPanel(p, false);
    expect(texts(tree)).toContain("需求清单索引无法读取");
    const alert = tree.find(el => el.props?.accessibilityRole === "alert")!;
    expect(alert.props.style.color).toBe(theme.colors.statusWarning);
    expect(alert.props.style.fontSize).toBe(12);
    expect(texts(tree)).not.toContain("清理失败，点按重试");
    // 失败不收起：保留展开态便于重试。
    expect(rowOf(tree, "R1").props.accessibilityState).toEqual({ expanded: true });
    // 失败后可重试（清除错误、重新发起）。
    mocks.rpcError = null;
    actionBtn(tree, "标记完成 R1").props.onPress();
    await tick();
    expect(mocks.rpcCalls.filter((call: any) => call.action === "set_status")).toHaveLength(2);
    tree = renderPanel(p, false);
    expect(texts(tree)).not.toContain("需求清单索引无法读取");
  });

  it("手动关单成功自动收起刚关单的条目；其余条目展开不受影响", async () => {
    mocks.view = viewOf([item({ id: "R1", latestNote: "进展甲" }), item({ id: "R2", title: "乙", latestNote: "进展乙" })]);
    const p = props();
    let tree = renderPanel(p);
    rowOf(tree, "R1").props.onPress();
    tree = renderPanel(p, false);
    expect(texts(tree)).toContain("进展甲");
    actionBtn(tree, "标记完成 R1").props.onPress();
    await tick();
    tree = renderPanel(p, false);
    expect(texts(tree)).not.toContain("进展甲");
    expect(rowOf(tree, "R1").props.accessibilityState).toEqual({ expanded: false });
    // 其余条目仍可正常展开。
    rowOf(tree, "R2").props.onPress();
    tree = renderPanel(p, false);
    expect(texts(tree)).toContain("进展乙");
    expect(rowOf(tree, "R2").props.accessibilityState).toEqual({ expanded: true });
  });

  it("清理卫生：展开项保留则维持展开；展开项被移除则复位展开态", async () => {
    // 展开项保留：R1 pending 展开，清理只移除 R2 done，仍剩 >=2 条有效需求保持面板可见。
    mocks.view = viewOf([item({ id: "R1", latestNote: "进展甲" }), item({ id: "R3", status: "pending" }), item({ id: "R2", status: "done" })]);
    mocks.rpcView = viewOf([item({ id: "R1", latestNote: "进展甲" }), item({ id: "R3", status: "pending" })]);
    const p = props();
    let tree = renderPanel(p);
    rowOf(tree, "R1").props.onPress();
    tree = renderPanel(p, false);
    clearBtnOf(tree).props.onPress();
    await tick();
    tree = renderPanel(p, false);
    expect(texts(tree)).toContain("进展甲");
    expect(rowOf(tree, "R1").props.accessibilityState).toEqual({ expanded: true });
    // 展开项被移除：R1 done 展开，清理移除 R1 后仍剩 R2、R3 两条有效需求。
    mocks.view = viewOf([item({ id: "R1", status: "done", latestNote: "验收通过" }), item({ id: "R2", title: "乙" }), item({ id: "R3", title: "丙" })]);
    mocks.rpcView = viewOf([item({ id: "R2", title: "乙" }), item({ id: "R3", title: "丙" })]);
    const q = props();
    tree = renderPanel(q);
    rowOf(tree, "R1").props.onPress();
    tree = renderPanel(q, false);
    expect(texts(tree)).toContain("验收通过");
    clearBtnOf(tree).props.onPress();
    await tick();
    tree = renderPanel(q, false);
    expect(texts(tree)).not.toContain("验收通过");
    const rowButtons = pressables(tree).filter(el => /^R\d /.test(String(el.props.accessibilityLabel)));
    expect(rowButtons.length).toBeGreaterThan(0);
    expect(rowButtons.every(el => el.props.accessibilityState.expanded === false)).toBe(true);
  });
});

describe("RequirementCard 轨道行渲染（折叠态视觉契约）", () => {
  const items = [
    item({ id: "R1", title: "待办需求" }),
    item({ id: "R2", title: "进行中需求", status: "in_progress" }),
    item({ id: "R3", title: "已完成需求", status: "done" }),
    item({ id: "R4", title: "已取消需求", status: "cancelled", detail: "最新合并要求正文", latestNote: "用户撤销" }),
    item({ id: "R5", title: "正文与标题相同", detail: "正文与标题相同" }),
    item({ id: "R6", title: "空白正文", detail: "   " }),
    item({ id: "R7", title: "待确认需求", status: "waiting", latestNote: "等用户确认导出格式" }),
  ];
  const rowOf = (tree: any[], id: string) => tree.find(el => el.props?.accessibilityRole === "button" && String(el.props.accessibilityLabel).startsWith(`${id} `))!;
  const innerRowOf = (row: any) => Array.isArray(row.props.children) ? row.props.children[0] : row.props.children;
  const iconBoxOf = (row: any) => innerRowOf(row).props.children[0];
  const titleOf = (tree: any[], text: string) => tree.find(el => el.type === Text && textContent(el) === text)!;
  /** 行框架 View：直接子节点含该编号标题行 Pressable 的 View（几何承载层）。 */
  const frameOf = (tree: any[], id: string) => tree.find(el => {
    if (el.type !== View) return false;
    const kids = Array.isArray(el.props.children) ? el.props.children : [el.props.children];
    return kids.some((k: any) => k && k.type === Pressable && String(k.props?.accessibilityLabel ?? "").startsWith(`${id} `));
  })!;

  it("折叠态（派单169 R66；R71 精简；R174 实时副行；R243 行首编号）：每行恰 1 个手风琴 Pressable，只列 [状态图标 + 行首编号内联标题]（活跃行另有唯一二级副行），不画小/中/大徽标与「还差：…」也不渲染元信息 View；无备注/关单按钮/隐藏依据", () => {
    const tree = collect(RequirementCard({ items, theme }), [], true);
    expect(pressables(tree)).toHaveLength(items.length);
    expect(pressables(tree).every(el => el.props.accessibilityRole === "button")).toBe(true);
    expect(tree.some(el => el.type === TextInput)).toBe(false);
    const all = texts(tree);
    // 新排序：进行中 R2 → 待办 R1/R5/R6 → 待确认 R7 → 已完成 R3 → 已取消 R4。
    // R71：不画默认「中」徽标/「还差：未填写」/大小/remaining；R174：活跃行（R2/R1/R5/R6/R7）第二行显示本地静态降级副文案，
    // 已关闭行 R3/R4 仍只有标题；R243：每个标题 <Text> 行首内联轻量编号（外层完整文本「R1 标题」+ 嵌套编号 Text「R1 」）。
    // 副行不是 wrap 元信息 View，也没有任何按钮。
    expect(all).toEqual([
      "R2 进行中需求",
      "R2 ",
      "已开工 · 暂未派单",
      "R1 待办需求",
      "R1 ",
      "待排期",
      "R5 正文与标题相同",
      "R5 ",
      "待排期",
      "R6 空白正文",
      "R6 ",
      "待排期",
      "R7 待确认需求",
      "R7 ",
      "等你确认",
      "R3 已完成需求",
      "R3 ",
      "R4 已取消需求",
      "R4 ",
    ]);
    expect(tree.filter(el => el.type === View && el.props.style?.flexDirection === "row" && el.props.style?.flexWrap === "wrap")).toHaveLength(0);
    expect(all).not.toContain("中");
    expect(all.some(t => t.includes("还差：") || t.includes("未填写"))).toBe(false);
    // R243：行首轻量编号可见且与标题内联（外层完整标题 + 同一 <Text> 内嵌套编号）。
    expect(all.filter(t => /^R\d+ /.test(t))).toHaveLength(items.length * 2);
    expect(all.some(t => t.includes("最新合并要求正文"))).toBe(false);
    expect(all.some(t => t.includes("变更："))).toBe(false);
    expect(all.some(t => t.includes("用户撤销"))).toBe(false);
    expect(all.some(t => t.includes("等用户确认导出格式"))).toBe(false);
    expect(all.some(t => t.includes("等待 "))).toBe(false); // 无 blockedBy 的旧数据不显示等待
    expect(all.some(t => t.includes("完成标准") || t.includes("依据："))).toBe(false);
    expect(all).not.toContain("标记完成");
    expect(all).not.toContain("取消需求");
    expect(all).not.toContain("暂无进展备注");
    expect(all).not.toContain("进行中");
    expect(all).not.toContain("已取消");
    expect(all.some(t => t.startsWith("未完成（"))).toBe(false);
    expect(all.some(t => t.startsWith("已结束（"))).toBe(false);
    expect(all.filter(t => t.includes("正文与标题相同"))).toHaveLength(1);
  });

  it("每行 accessibilityLabel 完整保留编号、标题与状态中文描述；button 角色 + expanded 无障碍状态", () => {
    const tree = collect(RequirementCard({ items, theme }), [], true);
    const rows = tree.filter(el => el.props?.accessibilityRole === "button");
    expect(rows).toHaveLength(items.length);
    const labels = rows.map(el => el.props.accessibilityLabel);
    expect(labels).toContain("R1 待办需求，待办");
    expect(labels).toContain("R2 进行中需求，进行中");
    expect(labels).toContain("R3 已完成需求，已完成");
    expect(labels).toContain("R4 已取消需求，已取消");
    expect(labels).toContain("R5 正文与标题相同，待办");
    expect(labels).toContain("R6 空白正文，待办");
    expect(labels).toContain("R7 待确认需求，待确认");
    for (const row of rows) {
      expect(row.props.accessible).toBe(true);
      expect(row.props.accessibilityState).toEqual({ expanded: false });
    }
  });

  it("状态图标与原生同名同尺寸：Circle/CircleDot/Clock/CircleCheck/CircleX size 16；待确认 statusWarning 不弱化，进行中 accent；R174 副行图标 size 12 独立绘制不替换主图标", () => {
    const tree = collect(RequirementCard({ items, theme }), [], true);
    const icons = tree.filter(el => el.type === Icon);
    // 行序：进行中 R2 → 待办 R1/R5/R6 → 待确认 R7 → 已完成 R3 → 已取消 R4。
    const statusIcons = icons.filter(el => el.props.size === 16);
    const subIcons = icons.filter(el => el.props.size === 12);
    expect(statusIcons.map(el => el.props.name)).toEqual(["CircleDot", "Circle", "Circle", "Circle", "Clock", "CircleCheck", "CircleX"]);
    expect(statusIcons[0].props.color).toBe(theme.colors.accent);
    expect(statusIcons[4].props.color).toBe(theme.colors.statusWarning);
    for (const icon of [statusIcons[1], statusIcons[2], statusIcons[3], statusIcons[5], statusIcons[6]]) expect(icon.props.color).toBe(theme.colors.foregroundMuted);
    // 副行：PauseCircle(已开工·进行中) / Circle(待排期×3) / HelpCircle(等你确认)；均为 12 号小图标。
    expect(subIcons.map(el => el.props.name)).toEqual(["PauseCircle", "Circle", "Circle", "Circle", "HelpCircle"]);
      // R174 neutral PauseCircle uses accessible foregroundMuted (theme exposes no gray-blue token); accent remains for live running.
      expect(subIcons[0].props.color).toBe(theme.colors.foregroundMuted);
    expect(subIcons[4].props.color).toBe(theme.colors.statusWarning);
    for (const icon of subIcons.slice(1, 4)) expect(icon.props.color).toBe(theme.colors.foregroundMuted);
    expect(icons).toHaveLength(statusIcons.length + subIcons.length);
    const rows = tree.filter(el => el.props?.accessibilityRole === "button");
    expect(iconBoxOf(rows[0]).props.style.opacity).toBeUndefined(); // 进行中不弱化
    expect(iconBoxOf(rows[4]).props.style.opacity).toBeUndefined(); // 待确认不弱化
    for (const index of [1, 2, 3, 5, 6]) expect(iconBoxOf(rows[index]).props.style.opacity).toBe(0.6);
    // 图标盒高度 = 标题行高：单行与文字中线对齐，多行与首行中线对齐。
    for (const row of rows) {
      expect(iconBoxOf(row).props.style.height).toBe(textLineHeight(14));
      expect(iconBoxOf(row).props.style.width).toBe(16);
      expect(iconBoxOf(row).props.style.justifyContent).toBe("center");
      expect(iconBoxOf(row).props.style.alignItems).toBe("center");
    }
  });

  it("标题字重全部 400；待办 foregroundMuted、进行中 foreground、已完成/已取消 foregroundMuted + opacity 0.6 + 删除线；无截断", () => {
    const tree = collect(RequirementCard({ items, theme }), [], true);
    for (const el of tree.filter(el => el.type === Text)) {
      if (typeof el.props.testID === "string" && el.props.testID.startsWith("requirement-title-id-")) {
        // R243：行首轻量编号次色等宽，无独立行高/截断。
        expect(el.props.style.color).toBe(theme.colors.foregroundMuted);
        expect(el.props.style.fontVariant).toEqual(["tabular-nums"]);
        expect(el.props.numberOfLines).toBeUndefined();
        continue;
      }
      expect(el.props.style.fontWeight).toBe("400");
      if (el.props.numberOfLines !== undefined) {
        // R243：仅「等 Rxxx」等副行单行尾部省略；标题 <Text> 仍不截断自然折行。
        expect(el.props.numberOfLines).toBe(1);
        expect(el.props.ellipsizeMode).toBe("tail");
        expect(el.props.style.textOverflow).toBe("ellipsis");
      } else {
        expect(el.props.style.textOverflow).toBeUndefined();
      }
    }
    expect(titleOf(tree, "R1 待办需求").props.style.color).toBe(theme.colors.foregroundMuted);
    expect(titleOf(tree, "R1 待办需求").props.style.opacity).toBeUndefined();
    expect(titleOf(tree, "R1 待办需求").props.style.textDecorationLine).toBe("none");
    expect(titleOf(tree, "R2 进行中需求").props.style.color).toBe(theme.colors.foreground);
    expect(titleOf(tree, "R2 进行中需求").props.style.textDecorationLine).toBe("none");
    expect(titleOf(tree, "R7 待确认需求").props.style.color).toBe(theme.colors.foreground);
    expect(titleOf(tree, "R7 待确认需求").props.style.opacity).toBeUndefined();
    expect(titleOf(tree, "R7 待确认需求").props.style.textDecorationLine).toBe("none");
    for (const t of ["R3 已完成需求", "R4 已取消需求"]) {
      expect(titleOf(tree, t).props.style.color).toBe(theme.colors.foregroundMuted);
      expect(titleOf(tree, t).props.style.opacity).toBe(0.6);
      expect(titleOf(tree, t).props.style.textDecorationLine).toBe("line-through");
    }
  });

  it("标题字号跟随 theme.fontSize.base，行高 round(base*1.4)；旧宿主兜底手机 15 / 桌面 14；大小字体等比缩放", () => {
    const single = [item({ id: "R1", title: "待办需求" })];
    const desktopTitle = titleOf(collect(RequirementCard({ items: single, theme }), [], true), "R1 待办需求");
    const compactTitle = titleOf(collect(RequirementCard({ items: single, theme, compact: true }), [], true), "R1 待办需求");
    expect(desktopTitle.props.style.fontSize).toBe(14);
    expect(compactTitle.props.style.fontSize).toBe(14);
    expect(desktopTitle.props.style.lineHeight).toBe(20);
    expect(compactTitle.props.style.lineHeight).toBe(20);
    const fallbackCompact = titleOf(collect(RequirementCard({ items: single, theme: { colors: theme.colors } as any, compact: true }), [], true), "R1 待办需求");
    const fallbackDesktop = titleOf(collect(RequirementCard({ items: single, theme: { colors: theme.colors } as any }), [], true), "R1 待办需求");
    expect(fallbackCompact.props.style.fontSize).toBe(15);
    expect(fallbackCompact.props.style.lineHeight).toBe(21);
    expect(fallbackDesktop.props.style.fontSize).toBe(14);
    const scaled = { ...theme, fontSize: { sm: 15, base: 18, lg: 22 } };
    const scaledTitle = titleOf(collect(RequirementCard({ items: single, theme: scaled, compact: true }), [], true), "R1 待办需求");
    expect(scaledTitle.props.style.fontSize).toBe(18);
    expect(scaledTitle.props.style.lineHeight).toBe(25);
    const small = { ...theme, fontSize: { base: 9 } };
    const smallTitle = titleOf(collect(RequirementCard({ items: single, theme: small, compact: true }), [], true), "R1 待办需求");
    expect(smallTitle.props.style.fontSize).toBe(9);
    expect(smallTitle.props.style.lineHeight).toBe(13);
  });

  it("轨道几何：行框架 View marginH 4 + paddingH 8（左缘 12 与抽屉标题对齐）、paddingV 触屏 8 鼠标 4、minHeight 44|32、justifyContent center；标题行 Pressable 内层 row / flex-start / gap 8；无行背景、无竖条", () => {
    const rows = [item({ id: "R1", title: "待办" }), item({ id: "R2", title: "进行中", status: "in_progress" })];
    const tree = collect(RequirementCard({ items: rows, theme }), [], true);
    for (const id of ["R1", "R2"]) {
      const frame = frameOf(tree, id);
      expect(frame.props.style.marginHorizontal).toBe(4);
      expect(frame.props.style.paddingHorizontal).toBe(8);
      // 左缘对齐数值：行 marginHorizontal 4 + paddingHorizontal 8 = 宿主抽屉标题 paddingHorizontal 12。
      expect(frame.props.style.marginHorizontal + frame.props.style.paddingHorizontal).toBe(12);
      expect(frame.props.style.paddingVertical).toBe(4);
      expect(frame.props.style.minHeight).toBe(32);
      expect(frame.props.style.justifyContent).toBe("center");
      expect(frame.props.style.backgroundColor).toBeUndefined();
      const row = rowOf(tree, id);
      expect(row.type).toBe(Pressable);
      const inner = innerRowOf(row);
      expect(inner.props.style.flexDirection).toBe("row");
      expect(inner.props.style.alignItems).toBe("flex-start");
      expect(inner.props.style.gap).toBe(8);
    }
    expect(tree.some(el => el.type === View && el.props.style?.position === "absolute")).toBe(false);
    const compactTree = collect(RequirementCard({ items: rows, theme, compact: true }), [], true);
    for (const id of ["R1", "R2"]) {
      const frame = frameOf(compactTree, id);
      expect(frame.props.style.paddingVertical).toBe(8);
      expect(frame.props.style.minHeight).toBe(44);
      expect(frame.props.style.marginHorizontal + frame.props.style.paddingHorizontal).toBe(12);
    }
  });

  it("未完成置顶/已结束沉底；两组均非空才出现 1 条原生分隔线（height 1 / marginVertical 4 / border 色、无缩进）；单组无分隔线", () => {
    const mixed = [
      item({ id: "R1", title: "待办" }),
      item({ id: "R2", title: "已完成", status: "done" }),
      item({ id: "R3", title: "进行中", status: "in_progress" }),
      item({ id: "R4", title: "已取消", status: "cancelled" }),
      item({ id: "R5", title: "待确认", status: "waiting" }),
    ];
    const tree = collect(RequirementCard({ items: mixed, theme }), [], true);
    const rowIds = tree.filter(el => el.props?.accessibilityRole === "button").map(el => String(el.props.accessibilityLabel).split(" ")[0]);
    // 派单169 R66：同为默认 medium，可推进的已开始 R3、待办 R1 在前，等用户 R5 在后，已结束沉底。
    expect(rowIds).toEqual(["R3", "R1", "R5", "R2", "R4"]);
    // R71：不画大小/还差元信息；R174：活跃三条各带一行本地静态降级副文案，已关闭两条只有标题；R243：行首内联编号。
    expect(texts(tree)).toEqual([
      "R3 进行中", "R3 ", "已开工 · 暂未派单",
      "R1 待办", "R1 ", "待排期",
      "R5 待确认", "R5 ", "等你确认",
      "R2 已完成", "R2 ",
      "R4 已取消", "R4 ",
    ]);
    expect(tree.filter(el => el.type === View && el.props.style?.flexDirection === "row" && el.props.style?.flexWrap === "wrap")).toHaveLength(0);
    const dividers = tree.filter(el => el.type === View && el.props.style?.height === 1);
    expect(dividers).toHaveLength(1);
    expect(dividers[0].props.style.backgroundColor).toBe(theme.colors.border);
    expect(dividers[0].props.style.marginVertical).toBe(4);
    expect(dividers[0].props.style.marginHorizontal).toBeUndefined();
    expect(dividers[0].props.style.opacity).toBeUndefined();
    expect(pressables(tree)).toHaveLength(mixed.length); // 折叠态仅每行一个手风琴按钮
    const onlyOpen = collect(RequirementCard({ items: [item(), item({ id: "R2", status: "in_progress" })], theme }), [], true);
    expect(onlyOpen.some(el => el.type === View && el.props.style?.height === 1)).toBe(false);
    const onlyClosed = collect(RequirementCard({ items: [item({ status: "done" }), item({ id: "R2", status: "cancelled" })], theme }), [], true);
    expect(onlyClosed.some(el => el.type === View && el.props.style?.height === 1)).toBe(false);
    // 触屏与鼠标分隔线间距一致（原生 MenuSeparator marginVertical 4）。
    const compactMixed = collect(RequirementCard({ items: mixed, theme, compact: true }), [], true);
    expect(compactMixed.find(el => el.type === View && el.props.style?.height === 1)!.props.style.marginVertical).toBe(4);
  });

  it("面板整体：有可清理项时 Pressable = 行数 + 1 清理行，折叠态无额外按钮、零 TextInput", () => {
    mocks.view = viewOf([
      item(), item({ id: "R2", status: "done" }), item({ id: "R3", status: "in_progress" }), item({ id: "R4", status: "cancelled" }),
    ]);
    const tree = renderPanel({ agentId: "agent-a", workspaceId: "ws", theme, layout, close: vi.fn(), openScreen: vi.fn(), host: { id: "h", label: "H" }, seed: null });
    const buttons = pressables(tree);
    expect(buttons).toHaveLength(5); // 4 行 + 1 清理行
    expect(buttons.filter(el => el.props.accessibilityLabel === "清理已完成和已取消的需求")).toHaveLength(1);
    expect(tree.some(el => el.type === TextInput)).toBe(false);
  });
});

describe("RequirementCard 展开态：备注与手动关单按钮", () => {
  const openItem = item({ id: "R1", title: "待办需求", latestNote: "已完成阶段性交付" });
  const waitingItem = item({ id: "R2", title: "待确认需求", status: "waiting", latestNote: "等用户拍板" });
  const progressItem = item({ id: "R3", title: "进行中需求", status: "in_progress" });
  const doneItem = item({ id: "R4", title: "已完成需求", status: "done", latestNote: "验收通过" });
  const cancelledItem = item({ id: "R5", title: "已取消需求", status: "cancelled", latestNote: "用户撤销" });
  const items = [openItem, waitingItem, progressItem, doneItem, cancelledItem];
  const rowOf = (tree: any[], id: string) => tree.find(el => el.props?.accessibilityRole === "button" && String(el.props.accessibilityLabel).startsWith(`${id} `))!;
  const actionBtn = (tree: any[], label: string) => tree.find(el => el.type === Pressable && el.props.accessibilityLabel === label)!;
  const expandedTree = (expandedId: string, patch: any = {}) =>
    collect(RequirementCard({ items, theme, expandedId, onToggle: () => {}, onSetStatus: () => {}, ...patch }), [], true);

  it("展开态在标题正下方展示 latestNote：左缩进 statusIcon+gap=24 对齐标题，sm/foregroundMuted", () => {
    const tree = expandedTree("R1");
    const note = tree.find(el => el.type === Text && textContent(el) === "已完成阶段性交付")!;
    expect(note.props.style.fontSize).toBe(12);
    expect(note.props.style.color).toBe(theme.colors.foregroundMuted);
    // 备注容器相对标题左缩进 16 + 8 = 24。
    const noteContainer = tree.find(el => el.type === View && el.props.style?.marginLeft === 24)!;
    expect(noteContainer).toBeTruthy();
    // 仅展开一条：其他行不展示备注。
    expect(texts(tree)).not.toContain("等用户拍板");
    expect(texts(tree)).not.toContain("验收通过");
    expect(rowOf(tree, "R1").props.accessibilityState).toEqual({ expanded: true });
    expect(rowOf(tree, "R2").props.accessibilityState).toEqual({ expanded: false });
  });

  it("无 latestNote 或纯空白备注展示「暂无进展备注」", () => {
    const tree = expandedTree("R3"); // in_progress 无 latestNote
    expect(texts(tree)).toContain("暂无进展备注");
    const blank = collect(RequirementCard({ items: [item({ id: "R9", latestNote: "   " })], theme, expandedId: "R9" }), [], true);
    expect(texts(blank)).toContain("暂无进展备注");
  });

  it("仅未完成条目（pending/in_progress/waiting）渲染「标记完成/取消需求」；已结束项展开无按钮", () => {
    for (const id of ["R1", "R2", "R3"]) {
      const tree = expandedTree(id);
      expect(texts(tree)).toContain("标记完成");
      expect(texts(tree)).toContain("取消需求");
      expect(actionBtn(tree, `标记完成 ${id}`)).toBeTruthy();
      expect(actionBtn(tree, `取消需求 ${id}`)).toBeTruthy();
    }
    for (const id of ["R4", "R5"]) {
      const tree = expandedTree(id);
      expect(texts(tree)).not.toContain("标记完成");
      expect(texts(tree)).not.toContain("取消需求");
      // 行本身仍是手风琴按钮，无额外 Pressable。
      expect(pressables(tree)).toHaveLength(items.length);
    }
  });

  it("按钮点击回调 onSetStatus(itemId, done|cancelled)；行点击回调 onToggle(itemId)；busy 时按钮 disabled", () => {
    const onSetStatus = vi.fn();
    const onToggle = vi.fn();
    const tree = collect(RequirementCard({ items, theme, expandedId: "R2", onToggle, onSetStatus }), [], true);
    actionBtn(tree, "标记完成 R2").props.onPress();
    expect(onSetStatus).toHaveBeenCalledWith("R2", "done");
    actionBtn(tree, "取消需求 R2").props.onPress();
    expect(onSetStatus).toHaveBeenCalledWith("R2", "cancelled");
    rowOf(tree, "R1").props.onPress();
    expect(onToggle).toHaveBeenCalledWith("R1");
    const busyTree = collect(RequirementCard({ items, theme, expandedId: "R2", busy: true, onSetStatus }), [], true);
    expect(actionBtn(busyTree, "标记完成 R2").props.disabled).toBe(true);
    expect(actionBtn(busyTree, "取消需求 R2").props.disabled).toBe(true);
    // disabled 由 RN 运行时阻止真实按压；并发竞态另由面板层 operating 锁兜底（见面板防重入测试）。
    expect(onSetStatus).toHaveBeenCalledTimes(2);
  });

  it("按钮克制样式：Check/X 图标 14 + sm 文案；compact 触控高度 ≥ 36，宽屏 28；按下填充 surface2", () => {
    const wide = expandedTree("R1");
    const doneBtn = actionBtn(wide, "标记完成 R1");
    const cancelBtn = actionBtn(wide, "取消需求 R1");
    const icons = wide.filter(el => el.type === Icon && (el.props.name === "Check" || el.props.name === "X"));
    expect(icons).toHaveLength(2);
    for (const icon of icons) {
      expect(icon.props.size).toBe(14);
      expect(icon.props.color).toBe(theme.colors.foregroundMuted);
    }
    const idle = doneBtn.props.style({ pressed: false });
    expect(idle.minHeight).toBe(28);
    expect(idle.flexDirection).toBe("row");
    expect(idle.borderRadius).toBe(6);
    expect(idle.backgroundColor).toBe("transparent");
    expect(doneBtn.props.style({ pressed: true }).backgroundColor).toBe(theme.colors.surface2);
    expect(cancelBtn.props.style({ pressed: false }).minHeight).toBe(28);
    const compact = collect(RequirementCard({ items, theme, compact: true, expandedId: "R1" }), [], true);
    const compactDone = actionBtn(compact, "标记完成 R1");
    const compactCancel = actionBtn(compact, "取消需求 R1");
    expect(compactDone.props.style({ pressed: false }).minHeight).toBeGreaterThanOrEqual(36);
    expect(compactCancel.props.style({ pressed: false }).minHeight).toBeGreaterThanOrEqual(36);
    // compact 文案用 sm 兜底 13。
    const label = compact.find(el => el.type === Text && textContent(el) === "标记完成")!;
    expect(label.props.style.fontSize).toBe(13);
  });

  it("结构卫生：标题行 Pressable 内绝不嵌套任何 Pressable/button；展开块是标题行的兄弟节点", () => {
    const tree = expandedTree("R1");
    const titleBtn = rowOf(tree, "R1");
    // 标题行 Pressable 子树内无任何 Pressable 或 button 角色节点（关单按钮不在其中）。
    const inside = collect(titleBtn.props.children, [], true);
    expect(inside.some(el => el.type === Pressable)).toBe(false);
    expect(inside.some(el => el.props?.accessibilityRole === "button")).toBe(false);
    // 展开块与标题行 Pressable 同在一个行框架 View 下（兄弟节点而非子节点）。
    const frame = tree.find(el => el.type === View && (Array.isArray(el.props.children) ? el.props.children : [el.props.children]).some((k: any) => k === titleBtn))!;
    expect(frame).toBeTruthy();
    const kids = Array.isArray(frame.props.children) ? frame.props.children : [frame.props.children];
    const expansion = kids.find((k: any) => k && k.type === View && k.props.style?.marginLeft === 24)!;
    expect(expansion).toBeTruthy();
    // 关单按钮位于展开块内。
    const expansionTree = collect(expansion, [], true);
    expect(expansionTree.some(el => el.type === Pressable && el.props.accessibilityLabel === "标记完成 R1")).toBe(true);
    expect(expansionTree.some(el => el.type === Pressable && el.props.accessibilityLabel === "取消需求 R1")).toBe(true);
  });

  it("点击关单按钮只触发 onSetStatus，绝不触发 onToggle（不冒泡收起）", () => {
    const onToggle = vi.fn();
    const onSetStatus = vi.fn();
    const tree = collect(RequirementCard({ items, theme, expandedId: "R2", onToggle, onSetStatus }), [], true);
    actionBtn(tree, "标记完成 R2").props.onPress();
    actionBtn(tree, "取消需求 R2").props.onPress();
    expect(onSetStatus).toHaveBeenCalledTimes(2);
    expect(onSetStatus).toHaveBeenNthCalledWith(1, "R2", "done");
    expect(onSetStatus).toHaveBeenNthCalledWith(2, "R2", "cancelled");
    expect(onToggle).not.toHaveBeenCalled();
  });
});

// R174 binding trace: superseded legacy title kept for REQUIREMENTS audit linkage:
//   折叠态（派单169 R66；派单171 R69 修订；派单176 R71 精简）：每行恰 1 个手风琴 Pressable，只列 [状态图标 + 标题]，不画小/中/大徽标与「还差：…」也不渲染元信息 View；无备注/关单按钮/隐藏依据/可见 R 前缀
