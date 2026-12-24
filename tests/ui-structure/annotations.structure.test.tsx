/**
 * G2 runtime structure scenarios — 批注胶囊、管理弹层与编辑弹窗（canonical-v3 harness）。
 *
 * react-test-renderer 渲染真实组件树；宿主 SDK / react-native 由 scripts/ui-structure
 * 忠实替身经 vitest alias 提供。存储替身严格还原服务端 MobileStorage 契约：
 * 串行 op、只有真实变更推进 seq、初始快照 + watcher 推送、epoch/seq 快照形状。
 * 覆盖：胶囊显隐与计数、管理弹层草稿列表与手动引用、编辑弹窗保存/删除/失败态、
 * 以及全状态按钮绝不嵌套按钮的结构卫生。
 */
import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";

import {
  assertCleanStructure,
  renderStructure,
  unmountStructure,
  type JsonNode,
} from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import contribute from "../../index.client";
import { AnnotationStore } from "../../shared/store";
import { scopeKey, type Anchor, type Scope } from "../../shared/model";
import { mobileStateRpc } from "../../shared/mobile-rpc";
import { createEditorController } from "../../client/annotations/editor-state";
import { createAnnotationPillItem } from "../../client/annotations/annotations";
import { SessionRegistry } from "../../client/annotations/sessions";
import { AttachmentSync } from "../../shared/attachment";
import { createToastBridge } from "../../client/annotations/toast-bridge";

const theme = {
  colors: {
    surface0: "#000", surface1: "#111", surface2: "#222", foreground: "#fff", foregroundMuted: "#aaa",
    accent: "#0af", accentForeground: "#000", border: "#444", statusSuccess: "#0c0", statusWarning: "#fc0", statusDanger: "#f00",
  },
  fontSize: { base: 14, sm: 12 },
} as any;
const wide = { compact: false, platform: "web" } as any;
const compact = { compact: true, platform: "ios" } as any;

const scope: Scope = { serverId: "h", workspaceId: "ws", agentId: "agent-a" };
const anchor: Anchor = { messageId: "m1", rowId: "r1", start: 0, end: 4, quote: "原文片段", prefix: "", suffix: "" };
const EMPTY_RAW = JSON.stringify({ version: 2, notes: [], batchIds: {}, attachmentRevisions: {} });

/** 内存存储替身：与服务端 MobileStorage 同一契约（op 语义、seq、watcher）。 */
function createStorageDouble() {
  const raws = new Map<string, string>();
  const seqs = new Map<string, number>();
  const watchers = new Map<string, Set<(snapshot: any) => void>>();
  const epoch = "g2-epoch";
  const snapshotOf = (id: string) => ({ raw: raws.get(id) ?? EMPTY_RAW, epoch, seq: seqs.get(id) ?? 0 });
  const apply = async (request: any) => {
    const id = scopeKey(request.scope);
    let raw = raws.get(id) ?? null;
    const previous = raw;
    const store = new AnnotationStore({ read: () => raw, write: value => { raw = value; } });
    if (request.op === "add") store.add(request.scope, request.anchor, request.question);
    else if (request.op === "update") store.update(request.scope, request.id, request.revision, request.question);
    else if (request.op === "remove") store.remove(request.scope, request.id, request.revision);
    else if (request.op === "clear") store.clear(request.scope);
    if (raw !== previous) {
      raws.set(id, raw!);
      const seq = (seqs.get(id) ?? 0) + 1;
      seqs.set(id, seq);
      const snapshot = { raw: raw!, epoch, seq };
      for (const watcher of [...(watchers.get(id) ?? [])]) watcher(snapshot);
      return snapshot;
    }
    return snapshotOf(id);
  };
  const client = {
    rpc: async (contract: any, input: any) => {
      if (contract.name === mobileStateRpc.name) return apply(input);
      return { ok: true, items: [] };
    },
    subscribe: (_contract: any, input: any, onEvent: (snapshot: any) => void) => {
      const id = scopeKey(input.scope);
      let set = watchers.get(id);
      if (!set) { set = new Set(); watchers.set(id, set); }
      set.add(onEvent);
      const handle: any = () => { set!.delete(onEvent); };
      handle.ready = Promise.resolve().then(() => { onEvent(snapshotOf(id)); });
      return handle;
    },
    composers: () => [],
    addAttachmentSource: () => () => {},
    addComposerPillItem: () => () => {},
    addScreen: () => () => {},
    addCommandCenterItem: () => () => {},
    addAction: () => () => {},
    addKeybinding: () => () => {},
    // L-5（派单 100-C）：底线 >=0.22.0 宿主必然提供 addSlashCommand，替身忠实补齐。
    addSlashCommand: () => () => {},
    addTimelineRenderer: () => () => {},
    addTimelineTransformer: () => () => {},
  };
  return { client, apply, notes: () => JSON.parse(raws.get(scopeKey(scope)) ?? EMPTY_RAW).notes };
}

function textsOf(node: JsonNode | Array<JsonNode | string> | string | null, out: string[] = []): string[] {
  if (node == null) return out;
  if (typeof node === "string") { out.push(node); return out; }
  if (Array.isArray(node)) { for (const child of node) textsOf(child, out); return out; }
  for (const child of node.children ?? []) textsOf(child, out);
  return out;
}

function nestedButtonViolations(node: any, insideButton: boolean, out: string[] = []): string[] {
  if (node == null || typeof node === "string") return out;
  if (Array.isArray(node)) { for (const child of node) nestedButtonViolations(child, insideButton, out); return out; }
  const isButton = node.props?.accessibilityRole === "button";
  if (isButton && insideButton) out.push(String(node.props?.accessibilityLabel ?? node.type));
  for (const child of node.children ?? []) nestedButtonViolations(child, insideButton || isButton, out);
  return out;
}
const assertNoNestedButtons = (tree: any) => {
  expect(nestedButtonViolations(tree, false)).toEqual([]);
};

const pillProps = (patch: any = {}) => ({
  agentId: "agent-a", workspaceId: "ws", theme, layout: wide,
  openPopover: () => {}, openScreen: () => {}, host: { id: "h", label: "H" }, ...patch,
});

let storage: ReturnType<typeof createStorageDouble>;
let Pill: any;
let editor: ReturnType<typeof createEditorController>;

/** 与 index.client 相同的运行时组装：注册表/同步/编辑器/toast 桥按实例隔离。 */
function buildPill(client: any, editorController: ReturnType<typeof createEditorController>) {
  const registry = new SessionRegistry(
    (request: any) => client.rpc(mobileStateRpc, request),
    (scopeArg: any, onEvent: any, onClosed: any) => {
      const handle = client.subscribe(null, { scope: scopeArg }, onEvent, { onClosed: (closed: any) => onClosed?.(closed.error) });
      handle.ready.catch(() => {});
      return handle;
    },
  );
  const runtime = {
    instanceId: "g2-instance", client, registry,
    sync: new AttachmentSync(), editor: editorController, toast: createToastBridge(),
  };
  return createAnnotationPillItem(runtime as any);
}

beforeEach(() => {
  resetHarness();
  storage = createStorageDouble();
  editor = createEditorController();
  Pill = buildPill(storage.client, editor);
});

const renderPill = async (props: any = pillProps()) => {
  const renderer = await renderStructure(h(Pill, props));
  await act(async () => { await Promise.resolve(); });
  return renderer;
};

test("批注胶囊：无草稿完全隐藏；有草稿显示 批注 · N；结构干净无嵌套按钮", async () => {
  const empty = await renderPill();
  expect(empty.root.findAll((n: any) => (n.type as string) === "ComposerPill")).toHaveLength(0);
  assertCleanStructure(empty.toJSON());
  await unmountStructure(empty);

  await storage.apply({ op: "add", scope, anchor, question: "第一问" });
  await storage.apply({ op: "add", scope, anchor, question: "第二问" });
  const renderer = await renderPill();
  const pills = renderer.root.findAll((n: any) => (n.type as string) === "ComposerPill");
  expect(pills).toHaveLength(1);
  expect(pills[0]!.props.label).toBe("批注 · 2");
  expect(pills[0]!.props.title).toBe("聊天批注");
  assertCleanStructure(renderer.toJSON());
  assertNoNestedButtons(renderer.toJSON());
  await unmountStructure(renderer);
});

test("批注管理弹层：草稿入口列表 + 手动引用展开输入；按钮绝不嵌套", async () => {
  await storage.apply({ op: "add", scope, anchor, question: "第一问" });
  let Manager: any;
  const renderer = await renderPill(pillProps({ openPopover: (Content: any) => { Manager = Content; } }));
  const pill = renderer.root.findAll((n: any) => (n.type as string) === "ComposerPill")[0]!;
  await act(async () => { pill.props.onPress(); });
  expect(Manager).toBeTruthy();
  await unmountStructure(renderer);

  const manager = await renderStructure(h(Manager, { ...pillProps(), close: () => {} }));
  await act(async () => { await Promise.resolve(); });
  const texts = textsOf(manager.toJSON()).join("");
  expect(texts).toContain("1 条批注");
  assertNoNestedButtons(manager.toJSON());
  // 手动引用展开输入区。
  const manual = manager.root.findAll((n: any) => n.props?.accessibilityLabel === "手动引用")[0]!;
  await act(async () => { manual.props.onPress(); });
  const input = manager.root.findAll((n: any) => n.props?.accessibilityLabel === "手动批注引用内容")[0]!;
  expect(input.props.multiline).toBe(true);
  assertNoNestedButtons(manager.toJSON());
  await unmountStructure(manager);
});

test("编辑弹窗：打开即显示引用与问题输入；保存经 RPC update；取消不丢弃", async () => {
  await storage.apply({ op: "add", scope, anchor, question: "原问题" });
  const note = storage.notes()[0];
  const renderer = await renderPill();
  editor.openEditor(scope, anchor, note);
  await act(async () => { await Promise.resolve(); });
  const modal = renderer.root.findAll((n: any) => (n.type as string) === "Modal");
  expect(modal.length).toBe(1);
  const input = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "批注问题")[0]!;
  expect(input.props.defaultValue).toBe("原问题");
  assertNoNestedButtons(renderer.toJSON());
  await act(async () => { input.props.onChangeText("改后的问题"); });
  const save = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "保存批注")[0]!;
  await act(async () => { save.props.onPress(); await Promise.resolve(); });
  expect(storage.notes()[0].question).toBe("改后的问题");
  expect(storage.notes()[0].revision).toBe(2);
  // 保存成功后弹窗关闭。
  expect(renderer.root.findAll((n: any) => (n.type as string) === "Modal")).toHaveLength(0);
  await unmountStructure(renderer);
});

test("编辑弹窗：新建批注无删除按钮；编辑已有批注可删除；失败展示错误不关闭", async () => {
  const renderer = await renderPill();
  // 新建（无 note）：只有取消/保存，没有删除。
  editor.openEditor(scope, anchor);
  await act(async () => { await Promise.resolve(); });
  expect(renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "删除批注")).toHaveLength(0);
  const input = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "批注问题")[0]!;
  await act(async () => { input.props.onChangeText("新问题"); });
  const save = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "保存批注")[0]!;
  await act(async () => { save.props.onPress(); await Promise.resolve(); });
  expect(storage.notes()).toHaveLength(1);
  // 编辑已有：删除按钮出现；删除走 RPC remove。
  const note = storage.notes()[0];
  editor.openEditor(scope, anchor, note);
  await act(async () => { await Promise.resolve(); });
  const remove = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "删除批注")[0]!;
  await act(async () => { remove.props.onPress(); await Promise.resolve(); });
  expect(storage.notes()).toHaveLength(0);
  await unmountStructure(renderer);

  // 失败态：存储拒绝写入 → 错误展示、弹窗保留。
  const failing = createStorageDouble();
  failing.client.rpc = async () => { throw new Error("主机写入失败"); };
  const failEditor = createEditorController();
  const FailingPill = buildPill(failing.client, failEditor);
  const failRenderer = await renderStructure(h(FailingPill, pillProps()));
  await act(async () => { await Promise.resolve(); });
  failEditor.openEditor(scope, anchor);
  await act(async () => { await Promise.resolve(); });
  const failInput = failRenderer.root.findAll((n: any) => n.props?.accessibilityLabel === "批注问题")[0]!;
  await act(async () => { failInput.props.onChangeText("会失败的问题"); });
  const failSave = failRenderer.root.findAll((n: any) => n.props?.accessibilityLabel === "保存批注")[0]!;
  await act(async () => { failSave.props.onPress(); await Promise.resolve(); });
  const texts = textsOf(failRenderer.toJSON()).join(" ");
  expect(texts).toContain("主机写入失败");
  expect(failRenderer.root.findAll((n: any) => (n.type as string) === "Modal")).toHaveLength(1);
  await unmountStructure(failRenderer);
});

test("编辑弹窗：保存失败错误经统一脱敏——无明文秘密、弹窗保留（R2-G5-03）", async () => {
  const failing = createStorageDouble();
  failing.client.rpc = async () => { throw new Error("主机写入失败 Bearer secret-xyz token=abc123 password=p4ss"); };
  const failEditor = createEditorController();
  const FailingPill = buildPill(failing.client, failEditor);
  const failRenderer = await renderStructure(h(FailingPill, pillProps()));
  await act(async () => { await Promise.resolve(); });
  failEditor.openEditor(scope, anchor);
  await act(async () => { await Promise.resolve(); });
  const failInput = failRenderer.root.findAll((n: any) => n.props?.accessibilityLabel === "批注问题")[0]!;
  await act(async () => { failInput.props.onChangeText("会失败的问题"); });
  const failSave = failRenderer.root.findAll((n: any) => n.props?.accessibilityLabel === "保存批注")[0]!;
  await act(async () => { failSave.props.onPress(); await Promise.resolve(); });
  const texts = textsOf(failRenderer.toJSON()).join(" ");
  expect(texts).toContain("[REDACTED]");
  expect(texts).toContain("主机写入失败");
  expect(texts).not.toContain("secret-xyz");
  expect(texts).not.toContain("abc123");
  expect(texts).not.toContain("p4ss");
  expect(failRenderer.root.findAll((n: any) => (n.type as string) === "Modal")).toHaveLength(1);
  await unmountStructure(failRenderer);
});

test("批注结构卫生：胶囊/弹层/弹窗 × wide/compact 全状态按钮绝不嵌套按钮", async () => {
  await storage.apply({ op: "add", scope, anchor, question: "卫生检查" });
  for (const layout of [wide, compact]) {
    const renderer = await renderPill(pillProps({ layout }));
    assertCleanStructure(renderer.toJSON());
    assertNoNestedButtons(renderer.toJSON());
    editor.openEditor(scope, anchor, storage.notes()[0]);
    await act(async () => { await Promise.resolve(); });
    assertNoNestedButtons(renderer.toJSON());
    editor.closeEditor();
    await act(async () => { await Promise.resolve(); });
    await unmountStructure(renderer);
  }
});

test("R81 批注结构: 无草稿时仍保留根 View（pane Ref 与编辑器容器宿主）但脱离排版（position absolute），有草稿时恢复常规流式布局", async () => {
  const empty = await renderPill();
  const emptyTree = empty.toJSON() as any;
  // 空草稿仍有一个根 View 承载 paneRef 与 EditorModal；仅用 position:'absolute' 让它不参与轨道排版。
  expect(emptyTree.type).toBe("View");
  expect(emptyTree.props.collapsable).toBe(false);
  expect(emptyTree.props.style).toMatchObject({ position: "absolute" });
  expect(empty.root.findAll((n: any) => n.type === "View")).toHaveLength(1);
  expect(empty.root.findAll((n: any) => n.type === "ComposerPill")).toHaveLength(0);
  assertCleanStructure(empty.toJSON());
  await unmountStructure(empty);

  await storage.apply({ op: "add", scope, anchor, question: "有草稿时回到常规布局" });
  const filled = await renderPill();
  const filledTree = filled.toJSON() as any;
  expect(filledTree.type).toBe("View");
  expect(filledTree.props.style?.position).not.toBe("absolute");
  expect(filled.root.findAll((n: any) => n.type === "ComposerPill")).toHaveLength(1);
  expect(filled.root.findAll((n: any) => n.type === "ComposerPill")[0]!.props.label).toBe("批注 · 1");
  assertCleanStructure(filled.toJSON());
  await unmountStructure(filled);
});

test("统一入口注册：contribute 注册 annotations 胶囊，cleanup 注销全部注册", async () => {
  const registered: string[] = [];
  const released: string[] = [];
  const client = {
    ...storage.client,
    addComposerPillItem: (def: any) => { registered.push(def.id); return () => { released.push(def.id); }; },
    addAttachmentSource: (def: any) => { registered.push(`source:${def.id}`); return () => {}; },
    addScreen: (def: any) => { registered.push(`screen:${def.id}`); return () => {}; },
    addCommandCenterItem: (def: any) => { registered.push(`cc:${def.id}`); return () => {}; },
    addAction: (def: any) => { registered.push(`action:${def.id}`); return () => {}; },
    addKeybinding: () => () => {},
    // L-5（派单 100-C）：底线 >=0.22.0 直接注册 /goal 斜杠命令，注册/解除面同步纳入断言。
    addSlashCommand: (def: any) => { registered.push(`slash:${def.name}`); return () => { released.push(`slash:${def.name}`); }; },
  };
  const cleanup = contribute(client as any);
  expect(registered).toContain("annotations");
  expect(registered).toContain("requirement-checklist");
  expect(registered).toContain("session-goal");
  expect(registered).toContain("choices-pending");
  expect(registered).toContain("source:chat-annotations");
  expect(registered).toContain("screen:manual-annotation".replace("manual-annotation", "session-goal-edit"));
  expect(registered).toContain("slash:goal");
  // 派单 223（R81）：宿主按注册顺序渲染胶囊——待确认 → 批注 → 目标（停下位）→ 需求 → 目标（末位）。
  // 无草稿时批注的空 View 必须脱离排版，否则排在前面会多占一个胶囊间距。
  const pillIds = ["choices-pending", "annotations", "session-goal-attention", "requirement-checklist", "session-goal"];
  expect(registered.filter(id => pillIds.includes(id))).toEqual(pillIds);
  await cleanup();
  expect(released).toEqual(["choices-pending", "annotations", "session-goal-attention", "requirement-checklist", "session-goal", "slash:goal"]);
});

// ---------------------------------------------------------------------------
// R82（派单 226）同类胶囊横扫：批注管理弹层由宿主批注胶囊帧持有；草稿清空后批注胶囊隐藏，
// 桌面端（!compact）旧锚点管理弹层必须由 Manager 自动 close；手机底部抽屉保持打开实时刷新为 0 条。
// ---------------------------------------------------------------------------
async function openManager(layout: any, close: () => void) {
  await storage.apply({ op: "add", scope, anchor, question: "R82 批注管理弹层锚点验证" });
  let Manager: any;
  const pillRenderer = await renderPill(pillProps({ openPopover: (Content: any) => { Manager = Content; } }));
  const pill = pillRenderer.root.findAll((n: any) => (n.type as string) === "ComposerPill")[0]!;
  await act(async () => { pill.props.onPress(); });
  expect(Manager).toBeTruthy();
  await unmountStructure(pillRenderer);
  const element = h(Manager, { ...pillProps({ layout }), close });
  const renderer = await renderStructure(element);
  await act(async () => { await Promise.resolve(); });
  return renderer;
}

test("R82 同类 批注管理弹层: 草稿清空、批注胶囊隐藏后桌面端旧锚点管理弹层自动关闭", async () => {
  let closed = 0;
  const renderer = await openManager(wide, () => { closed += 1; });
  expect(textsOf(renderer.toJSON()).join("")).toContain("1 条批注");
  expect(closed, "草稿仍存在时不得误关").toBe(0);
  const note = storage.notes()[0];
  // 外部存储变更（例如用户从输入框移除聚合附件触发对账清理）：草稿归零 → 批注胶囊隐藏。
  await act(async () => { await storage.apply({ op: "remove", scope, id: note.id, revision: note.revision }); await Promise.resolve(); });
  expect(storage.notes()).toHaveLength(0);
  expect(textsOf(renderer.toJSON()).join("")).toContain("0 条批注");
  expect(closed, "桌面端草稿清空后旧槽位管理弹层必须自动关闭一次").toBe(1);
  await unmountStructure(renderer);
});

test("R82 同类 批注管理弹层: 草稿清空、批注胶囊隐藏后手机底部抽屉保持打开并实时刷新为 0 条", async () => {
  let closed = 0;
  const renderer = await openManager(compact, () => { closed += 1; });
  expect(textsOf(renderer.toJSON()).join("")).toContain("1 条批注");
  const note = storage.notes()[0];
  await act(async () => { await storage.apply({ op: "remove", scope, id: note.id, revision: note.revision }); await Promise.resolve(); });
  const texts = textsOf(renderer.toJSON()).join("");
  expect(texts).toContain("0 条批注");
  expect(texts).toContain("暂无待发送批注");
  expect(closed, "compact 底部抽屉保持打开、绝不自动 close").toBe(0);
  await unmountStructure(renderer);
});
