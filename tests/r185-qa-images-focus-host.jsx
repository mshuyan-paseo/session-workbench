/**
 * R185 phase 2 REAL browser E2E host page (test-only): mounts the production `QaCuratedFocusScreen`
 * with the real `useQaImages` / `QaImageBar` / `toHostImages` bottom composer. The `@getpaseo/plugin/client`
 * module is mapped by esbuild to a tiny HTTP bridge so every RPC goes to the real Node plugin service stack
 * (real MetadataTransactionManager + ChoiceService + QA v3 handlers) started by the test runner.
 * react-native / @getpaseo/plugin/client/ui primitives come from tests/choices-host.jsx.
 */
import React from "react";
import { createRoot } from "react-dom/client";
import { QaCuratedFocusScreen } from "../client/qa/qa-curated-focus.tsx";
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
const host = { id: "s1", label: "R185 Node-backed test host" };
let root = null;
const navigation = {
  openAgent(arg) {
    const api = window.__focusHost;
    if (api) {
      api.calls.push({ kind: "openAgent", arg: JSON.parse(JSON.stringify(arg ?? null)) });
      // R185 r2 audit #1: model the real host navigation truthfully — returning to the main conversation
      // UNMOUNTS the focus screen, so any image/text/annotation left in component memory would be lost.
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

/* Real production AnnotationSession/store wiring for the "批注 + 图片" E2E path. Storage is an in-page
   memory double exposed only through the same mobile-state RPC port used by the annotation fixture. */
const annotationRaw = new Map();
const annotationSeq = new Map();
const annotationEpoch = "r185-e2e-annotation-epoch";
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
window.__r185E2E = {
  annotations: annotationRuntime,
  annotationRaw,
  seedAnnotation(scope, anchor, question) {
    return annotationCall({ op: "add", scope, anchor, question });
  },
  annotationDrafts(scope) {
    const key = scopeKey(scope);
    const raw = annotationRaw.get(key);
    if (!raw) return [];
    try { return new AnnotationStore({ read: () => raw, write: () => {} }).drafts(scope).map((n) => ({ id: n.id, revision: n.revision, question: n.question })); } catch { return []; }
  },
};

document.documentElement.style.background = theme.colors.surface0;
document.body.style.background = theme.colors.surface0;
document.body.style.color = theme.colors.foreground;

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
      <QaCuratedFocusScreen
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
