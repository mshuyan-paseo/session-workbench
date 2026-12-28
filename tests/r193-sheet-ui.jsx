/**
 * R193 方案A 真实 Edge 测试专用 SDK-ui 桥（仅测试，不入生产 bundle）：
 * 复用 tests/choices-host.jsx 的全部 RN/SDK 原语，仅把 SDK `Modal` 替换为忠实于
 * Paseo v0.22.4 宿主 Gorhom 底部抽屉契约的替身：
 *
 * 宿主契约一手来源（只读核实）：
 *  - packages/app/src/plugins/react-native/modal.tsx:68-84 → AdaptiveModalSheet；
 *  - packages/app/src/components/adaptive-modal-sheet.tsx:955-990 compact 底部抽屉
 *    keyboardBehavior=getCompactSheetKeyboardBehavior(...)（:725-733 iOS 恒 "extend"）、
 *    keyboardBlurBehavior="restore"、backdropOpacity 0.45、enablePanDownToClose；
 *  - packages/app/src/components/ui/isolated-bottom-sheet-modal/index.tsx:168-183
 *    GorhomBottomSheetModal 内 BottomSheetScope；
 *  - packages/app/src/components/ui/text-input/sheet-aware.tsx:7-23 仅 sheet 内且原生时
 *    BottomSheetTextInput（聚焦登记给 sheet，由 sheet 把输入抬进可视区）。
 *
 * 替身建模：底部锚定 + 背景遮罩点击关闭 + 键盘增高时抽屉底边抬到键盘上沿（extend）+
 * 聚焦输入登记并滚入抽屉可视区 + 收起恢复（restore）。不建模手势/动画细节。
 */
import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
// 注意：本文件经 esbuild onLoad 以 resolveDir=仓库根 加载，相对导入必须按仓库根书写。
import { Keyboard, theme } from "./tests/choices-host.jsx";

export * from "./tests/choices-host.jsx";

const SHEET_EVENTS = ["keyboardWillShow", "keyboardDidShow", "keyboardWillChangeFrame", "keyboardDidChangeFrame", "keyboardWillHide", "keyboardDidHide"];

function useSheetKeyboardHeight() {
  const [nativeHeight, setNativeHeight] = useState(0);
  const [webObscured, setWebObscured] = useState(0);
  useEffect(() => {
    const subs = SHEET_EVENTS.map(name => Keyboard.addListener(name, (event) => {
      if (name === "keyboardWillHide" || name === "keyboardDidHide") { setNativeHeight(0); return; }
      const coords = event?.endCoordinates;
      const screenH = window.innerHeight || 844;
      const raw = Number(coords?.height);
      const screenY = Number(coords?.screenY);
      let h = Number.isFinite(raw) && raw > 0 ? raw : 0;
      if (Number.isFinite(screenY) && screenY >= 0) {
        const covered = Math.max(0, screenH - screenY);
        h = h > 0 ? Math.min(h, covered) : covered;
      }
      setNativeHeight(Math.max(0, Math.min(screenH, h)));
    }));
    const vv = window.visualViewport;
    const onWebResize = () => {
      if (!vv) return;
      setWebObscured(Math.max(0, window.innerHeight - (vv.height + vv.offsetTop)));
    };
    vv?.addEventListener?.("resize", onWebResize);
    onWebResize();
    return () => {
      for (const sub of subs) sub?.remove?.();
      vv?.removeEventListener?.("resize", onWebResize);
    };
  }, []);
  return Math.max(nativeHeight, webObscured);
}

function SheetModal({ open, title, children, onOpenChange }) {
  const keyboardHeight = useSheetKeyboardHeight();
  const contentRef = useRef(null);
  const [focusRegistrations, setFocusRegistrations] = useState(0);
  useEffect(() => {
    if (!open) return undefined;
    const node = contentRef.current;
    if (!node) return undefined;
    const onFocusIn = (event) => {
      const target = event.target;
      if (!target || (target.tagName !== "TEXTAREA" && target.tagName !== "INPUT")) return;
      // BottomSheetTextInput 聚焦登记：sheet 把正在聚焦的输入抬进可视区。
      setFocusRegistrations(count => count + 1);
      target.scrollIntoView?.({ block: "center" });
    };
    node.addEventListener("focusin", onFocusIn);
    // v0.8.17：autoFocus 可能在监听器挂载前已聚焦（宿主 present 当帧）；登记当前已聚焦输入，等价 sheet 接管焦点。
    const active = document.activeElement;
    if (active && node.contains(active) && (active.tagName === "TEXTAREA" || active.tagName === "INPUT")) {
      setFocusRegistrations(count => count + 1);
      active.scrollIntoView?.({ block: "center" });
    }
    return () => node.removeEventListener("focusin", onFocusIn);
  }, [open]);
  useEffect(() => {
    window.__r193Sheet = { focusRegistrations, keyboardHeight, open: !!open };
  }, [focusRegistrations, keyboardHeight, open]);
  if (!open) return null;
  const c = theme.colors;
  const dismiss = () => onOpenChange?.(false);
  return createPortal(
    <div data-testid="plugin-modal-root" style={{ position: "fixed", inset: 0, zIndex: 500 }}>
      <div
        data-testid="plugin-modal-backdrop"
        onClick={dismiss}
        style={{ position: "absolute", inset: 0, background: "rgba(0,0,0,0.45)" }}
      />
      <div
        data-testid="plugin-modal"
        data-sheet="bottom"
        data-keyboard-behavior="extend"
        data-keyboard-blur-behavior="restore"
        data-keyboard-height={keyboardHeight}
        role="dialog"
        aria-label={title}
        style={{
          position: "absolute", left: 0, right: 0, bottom: keyboardHeight,
          maxHeight: `calc(100vh - ${keyboardHeight}px - 24px)`,
          display: "flex", flexDirection: "column", minHeight: 0,
          background: c.surface0, color: c.foreground,
          borderTopLeftRadius: 16, borderTopRightRadius: 16,
          borderTop: `1px solid ${c.border}`, borderLeft: `1px solid ${c.border}`, borderRight: `1px solid ${c.border}`,
          boxShadow: "0 -8px 32px rgba(0,0,0,0.25)",
          boxSizing: "border-box",
        }}
      >
        <div style={{ display: "flex", justifyContent: "center", paddingTop: 8 }}>
          <div style={{ width: 40, height: 4, borderRadius: 2, background: c.border }} />
        </div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 16px 6px" }}>
          <strong style={{ fontSize: 15, color: c.foreground }}>{title}</strong>
          <button
            data-testid="plugin-modal-close"
            aria-label="关闭"
            onClick={dismiss}
            style={{ border: `1px solid ${c.border}`, background: c.surface1, color: c.foreground, borderRadius: 8, minWidth: 32, minHeight: 32, cursor: "pointer" }}
          >
            ×
          </button>
        </div>
        <div
          ref={contentRef}
          data-testid="plugin-modal-content"
          style={{ overflowY: "auto", padding: 16, display: "flex", flexDirection: "column", gap: 12, minHeight: 0, flex: 1 }}
        >
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}

SheetModal.Content = function SheetContent({ children }) {
  return <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>{children}</div>;
};

export const Modal = SheetModal;

// R193 返工#1 S-03：原生选图 HtmlFrame 替身保真——对 testID="qa-image-picker-frame" 渲染可见 40×40
// 选图触发器（真实宿主为 react-native-webview），点击回传合法 qa_img_* image 信封（exact keys
// v/token/type/name/mimeType/data，data 为纯 base64 真实 1×1 PNG），供 acceptFrameMessage 校验入库。
// 其余 HtmlFrame 保持 null（与 choices-host 一致）。
const R193_PNG_1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
export function HtmlFrame(props) {
  if (props?.testID !== "qa-image-picker-frame") return null;
  const tokenMatch = /qa_img_[A-Za-z0-9]+/.exec(String(props?.html ?? ""));
  const token = tokenMatch ? tokenMatch[0] : "";
  return (
    <button
      data-testid="qa-image-picker-frame"
      aria-label="添加图片"
      onClick={() => props?.onMessage?.({ v: 1, token, type: "image", name: "r193-test.png", mimeType: "image/png", data: R193_PNG_1x1 })}
      style={{ width: 40, height: 40, minWidth: 40, minHeight: 40, borderRadius: 10, border: "1px solid rgba(128,128,128,0.4)", background: "transparent", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", padding: 0 }}
    >
      <span aria-hidden="true" style={{ fontSize: 18, lineHeight: "18px", opacity: 0.7 }}>🖼</span>
    </button>
  );
}
