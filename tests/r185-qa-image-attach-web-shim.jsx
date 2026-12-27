/**
 * R185 独立真实浏览器宿主页的最小 RN/宿主 UI 替身（只被 tests/r185-qa-image-attach-browser.mjs 打包使用）。
 * 不是生产代码：把生产组件用到的 View/Text/Pressable/ScrollView/Image/Platform/Icon/HtmlFrame
 * 映射到真实 DOM/iframe，让 client/qa/image-attach 的生产代码直接在 Edge 中执行。
 * HtmlFrame 替身模拟宿主行为：srcDoc 包裹 fragment、只转发 event.source === iframe.contentWindow 的消息。
 */
import React, { useEffect, useRef, useState } from "react";

const UNITLESS = new Set(["flex", "flexGrow", "flexShrink", "fontWeight", "opacity", "zIndex", "order", "flexOrder", "gridRow", "gridColumn"]);

function flattenStyle(style, pressed = false) {
  if (typeof style === "function") style = style({ pressed });
  if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean).map((part) => flattenStyle(part, pressed)));
  return style && typeof style === "object" ? style : {};
}

export function toDomStyle(style, pressed = false) {
  const source = flattenStyle(style, pressed);
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || value === null) continue;
    if (key === "paddingHorizontal") { out.paddingLeft = `${value}px`; out.paddingRight = `${value}px`; continue; }
    if (key === "paddingVertical") { out.paddingTop = `${value}px`; out.paddingBottom = `${value}px`; continue; }
    if (key === "marginHorizontal") { out.marginLeft = `${value}px`; out.marginRight = `${value}px`; continue; }
    if (key === "marginVertical") { out.marginTop = `${value}px`; out.marginBottom = `${value}px`; continue; }
    if (typeof value === "number" && !UNITLESS.has(key)) out[key] = `${value}px`;
    else out[key] = value;
  }
  return out;
}

export const Platform = {
  get OS() {
    try {
      const platform = new URLSearchParams(window.location.search).get("platform");
      return platform === "ios" || platform === "android" ? platform : "web";
    } catch {
      return "web";
    }
  },
  select(options) {
    return options?.[Platform.OS] ?? options?.default;
  },
};

export const StyleSheet = {
  create(styles) { return styles; },
  flatten(style) { return flattenStyle(style); },
};

export function View(props) {
  const { style, testID, children, accessibilityLabel, accessibilityRole, ...rest } = props;
  void rest;
  // React Native 的 View 默认 display:flex + position:relative；DOM shim 必须补上，行布局与绝对定位移除按钮才与原生一致。
  const domProps = { "data-testid": testID, style: { display: "flex", position: "relative", flexDirection: "column", ...toDomStyle(style) } };
  if (accessibilityRole === "alert") domProps.role = "alert";
  if (typeof accessibilityLabel === "string") domProps["aria-label"] = accessibilityLabel;
  return <div {...domProps}>{children}</div>;
}

export function Text(props) {
  const { style, testID, children, accessibilityRole, accessibilityLiveRegion, numberOfLines, ...rest } = props;
  void rest;
  void numberOfLines;
  const domProps = { "data-testid": testID, style: toDomStyle(style) };
  if (accessibilityRole === "alert") domProps.role = "alert";
  if (accessibilityLiveRegion === "polite") domProps["aria-live"] = "polite";
  return <span {...domProps}>{children}</span>;
}

export function Pressable(props) {
  const { style, testID, children, onPress, accessibilityRole, accessibilityLabel, disabled, hitSlop, ...rest } = props;
  void rest;
  void hitSlop;
  const [pressed, setPressed] = useState(false);
  const base = { appearance: "none", display: "flex", background: "transparent", border: "0", padding: 0, font: "inherit", margin: 0, boxSizing: "border-box", cursor: disabled ? "default" : "pointer" };
  const domStyle = { ...base, ...toDomStyle(style, pressed) };
  if (domStyle.borderWidth !== undefined && domStyle.borderStyle === undefined) domStyle.borderStyle = "solid";
  return (
    <button
      type="button"
      data-testid={testID}
      role={accessibilityRole === "button" || !accessibilityRole ? undefined : accessibilityRole}
      aria-label={accessibilityLabel}
      disabled={Boolean(disabled)}
      style={domStyle}
      onPointerDown={() => setPressed(true)}
      onPointerUp={() => setPressed(false)}
      onPointerLeave={() => setPressed(false)}
      onPointerCancel={() => setPressed(false)}
      onClick={(event) => {
        if (disabled) return;
        try { onPress?.(event); } catch (error) { setTimeout(() => { throw error; }); }
      }}
    >
      {typeof children === "function" ? children({ pressed }) : children}
    </button>
  );
}

export function ScrollView(props) {
  const { style, contentContainerStyle, horizontal, testID, children, showsHorizontalScrollIndicator, ...rest } = props;
  void rest;
  void showsHorizontalScrollIndicator;
  const outer = toDomStyle(style);
  const inner = toDomStyle(contentContainerStyle);
  const domStyle = horizontal
    ? { ...outer, display: "flex", flexDirection: "row", overflowX: "auto", overflowY: "hidden", WebkitOverflowScrolling: "touch" }
    : { ...outer, overflowY: "auto" };
  const innerStyle = horizontal
    ? { display: "flex", flexDirection: "row", alignItems: "center", flexWrap: "nowrap", whiteSpace: "nowrap", width: "max-content", minWidth: "100%", ...inner }
    : { display: "flex", flexDirection: "column", ...inner };
  return (
    <div data-testid={testID} data-orientation={horizontal ? "horizontal" : "vertical"} style={domStyle}>
      <div data-qa-scroll-content="true" style={innerStyle}>{children}</div>
    </div>
  );
}

export function Image(props) {
  const { source, style, testID, accessibilityLabel, resizeMode, ...rest } = props;
  void rest;
  return (
    <img
      data-testid={testID}
      src={source?.uri}
      alt={accessibilityLabel ?? ""}
      draggable={false}
      style={{ ...toDomStyle(style), objectFit: resizeMode === "cover" ? "cover" : "fill", display: "block" }}
    />
  );
}

/** @getpaseo/plugin/client/ui 替身：仅实现 ImagePlus 图标（宿主 Lucide 名称）。 */
export function Icon(props) {
  const { name, size = 18, color } = props;
  if (name === "ImagePlus") {
    return (
      <svg data-icon="ImagePlus" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <rect x="3" y="5" width="18" height="15" rx="3" />
        <circle cx="8.5" cy="10.5" r="1.5" />
        <path d="M4 17l4.5-4.5 3.5 3.5 2.5-2.5L20 18" />
        <path d="M19 2v5M16.5 4.5h5" />
      </svg>
    );
  }
  return <span data-icon={String(name)} style={{ display: "inline-block", width: size, height: size, borderRadius: 4, background: color }} />;
}

function wrapFrameDocument(fragment) {
  // 与 Paseo HtmlFrame 的宿主包装等价的最小版本：doctype + viewport + 基础样式 + 页面 fragment 原样。
  // 真实宿主还会前置内联脚本/CSP/bootstrap；生产 fragment 只依赖内联脚本与 blob:/data: 图片。
  return [
    "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">",
    "<style>html{-webkit-text-size-adjust:100%}html,body{margin:0;padding:0;background:transparent}*,*::before,*::after{box-sizing:border-box}</style>",
    "</head><body>",
    fragment,
    "</body></html>",
  ].join("");
}

export function HtmlFrame(props) {
  const { html, height = 44, testID, onMessage, onLoad, onError } = props;
  const frameRef = useRef(null);
  const callbacks = useRef({ onMessage, onLoad, onError });
  callbacks.current = { onMessage, onLoad, onError };
  useEffect(() => {
    function onWindowMessage(event) {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      try {
        callbacks.current.onMessage?.(event.data);
      } catch {
        callbacks.current.onError?.({ type: "message", direction: "inbound", message: "message handler failed" });
      }
    }
    window.addEventListener("message", onWindowMessage);
    return () => window.removeEventListener("message", onWindowMessage);
  }, []);
  return (
    <iframe
      ref={frameRef}
      data-testid={testID}
      title="qa-image-picker-frame"
      srcDoc={wrapFrameDocument(html)}
      onLoad={() => callbacks.current.onLoad?.()}
      onError={() => callbacks.current.onError?.({ type: "load", message: "frame load failed" })}
      style={{ width: "100%", height: `${height}px`, border: "0", display: "block", background: "transparent", colorScheme: "normal" }}
    />
  );
}
