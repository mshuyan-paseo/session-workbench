/**
 * R193 止损重设计真实 Edge E2E 宿主页（仅测试）：挂载生产 QaCuratedFocusScreen / QaFocusScreen，
 * URL 开关 keyboardBeacon=1 经 @getpaseo/plugin/client 桥的 useSettings 注入；方案A无开关，
 * 由 platform=ios/android（nativeKeyboard=1）门控原生抽屉，platform=web 保持内联。
 * RN/SDK 原语来自 tests/r193-sheet-ui.jsx（choices-host + 忠实 Gorhom 抽屉 Modal 替身）。
 * QA/choices RPC 经 HTTP 桥到真实 Node 插件服务栈；信标 RPC 到真实服务端信标处理器。
 */
import React from "react";
import { createRoot } from "react-dom/client";
import { QaCuratedFocusScreen } from "../client/qa/qa-curated-focus.tsx";
import { QaFocusScreen } from "../client/qa/qa-focus.tsx";
import { scrollToY } from "../client/qa/qa-focus-shared.ts";
import { SessionRegistry } from "../client/annotations/sessions.ts";
import { AnnotationStore } from "../shared/store.ts";
import { scopeKey } from "../shared/model.ts";
import { mobileStateRpc } from "../shared/mobile-rpc.ts";
import { createInstanceId } from "../client/annotations/runtime.ts";
import { createEditorController } from "../client/annotations/editor-state.ts";
import { AttachmentSync } from "../shared/attachment.ts";
import { createToastBridge } from "../client/annotations/toast-bridge.ts";
// @ts-ignore -- shared plain ESM theme fixture used by browser tests.
import { lightTheme, darkTheme } from "./host-theme.mjs";

const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") === "dark" ? "dark" : "light";
const theme = mode === "dark" ? darkTheme : lightTheme;
const compact = params.get("compact") === "1";
const platformParam = params.get("platform");
const platform = platformParam === "web" || platformParam === "ios" || platformParam === "android"
  ? platformParam : (compact ? "ios" : "web");
const layout = { compact, platform };
const host = { id: "s1", label: "R193 Node-backed test host" };
const screenKind = params.get("screen") === "legacy" ? "legacy" : "curated";
let root = null;
const navigation = {
  openAgent(arg) {
    const api = window.__focusHost;
    if (api) {
      api.calls.push({ kind: "openAgent", arg: JSON.parse(JSON.stringify(arg ?? null)) });
      api.unmounted = true;
      root?.render(
        <div data-testid="qa-focus-e2e-unmounted" style={{ padding: 24 }}>
          已返回主会话 · 问答专注页已真实卸载
        </div>,
      );
    }
  },
  openWorkspace() {},
};

const annotationRaw = new Map();
const annotationSeq = new Map();
const annotationEpoch = "r193-e2e-annotation-epoch";
const EMPTY_ANNOTATION_RAW = JSON.stringify({ version: 2, notes: [], batchIds: {}, attachmentRevisions: {} });
const annotationCall = async (request) => {
  const key = scopeKey(request.scope);
  const store = new AnnotationStore({ read: () => annotationRaw.get(key) ?? null, write: (value) => { annotationRaw.set(key, value); } });
  if (request.op === "add") store.add(request.scope, request.anchor, request.question);
  else if (request.op === "update") store.update(request.scope, request.id, request.revision, request.question);
  else if (request.op === "remove") store.remove(request.scope, request.id, request.revision);
  else if (request.op === "clear") store.clear(request.scope);
  let seq = annotationSeq.get(key) ?? 0;
  if (request.op !== "read") { seq += 1; annotationSeq.set(key, seq); }
  return { raw: annotationRaw.get(key) ?? EMPTY_ANNOTATION_RAW, epoch: annotationEpoch, seq };
};
const annotationRuntime = {
  instanceId: createInstanceId(),
  client: { rpc(contract, input) { return contract?.name === mobileStateRpc.name ? annotationCall(input) : Promise.resolve({ ok: true }); } },
  registry: new SessionRegistry((request) => annotationCall(request), () => () => {}),
  sync: new AttachmentSync(),
  editor: createEditorController(),
  toast: createToastBridge(),
};
window.__r193E2E = { annotations: annotationRuntime, annotationRaw };
// R3-MF-01 real-Edge probe: directly exercise the production scroll helper against an untouched
// native DOM element (outer.scrollTo === Element.prototype.scrollTo), no fixture override.
window.__r210ScrollToY = scrollToY;

document.documentElement.style.background = theme.colors.surface0;
document.body.style.background = theme.colors.surface0;
document.body.style.color = theme.colors.foreground;
// 同步 choices-host 的可变 theme（抽屉替身读取它），与 URL 主题一致。
window.fixture?.setTheme?.(mode);

const Screen = screenKind === "legacy" ? QaFocusScreen : QaCuratedFocusScreen;

function App() {
  return (
    <div
      data-testid="qa-focus-e2e-host"
      data-mode={mode}
      style={{
        width: "100vw", height: "100vh", minHeight: 0, overflow: "hidden", boxSizing: "border-box",
        display: "flex", flexDirection: "column",
        background: theme.colors.surface0, color: theme.colors.foreground,
        fontFamily: "system-ui, -apple-system, 'Segoe UI', 'Microsoft YaHei', sans-serif",
      }}
    >
      <Screen
        params={{ agentId: "a1" }}
        theme={theme}
        layout={layout}
        host={host}
        navigation={navigation}
        openScreen={() => {}}
        runtime={annotationRuntime}
      />
    </div>
  );
}

root = createRoot(document.getElementById("root"));
root.render(<App />);
