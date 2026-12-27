/**
 * R185 独立测试宿主页（仅测试打包，不是生产入口，也不接入 QA 专注页）。
 * 页面通过真实 Edge 加载生产模块 client/qa/image-attach/index.ts + shared/qa-images.ts，
 * react-native 与 @getpaseo/plugin/client/ui 由 tests/r185-qa-image-attach-web-shim.jsx 映射为 DOM/iframe。
 * 查询参数：mode=light|dark、platform=web|ios、compact=1。
 */
import React, { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Platform } from "react-native";
import { QaImageBar, toHostImages, useQaImages } from "../client/qa/image-attach/index.ts";
import {
  QA_IMAGE_MAX_COUNT,
  QA_IMAGE_MAX_JSON_BYTES,
  QA_IMAGE_MAX_SOURCE_FILE_BYTES,
  QA_IMAGE_MAX_TOTAL_JSON_BYTES,
  QA_IMAGE_MESSAGES,
} from "../shared/qa-images.ts";
// @ts-ignore -- 纯 ESM 主题夹具，无声明文件；仅测试宿主使用。
import { lightTheme, darkTheme } from "./host-theme.mjs";

const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") === "dark" ? "dark" : "light";
const theme = mode === "dark" ? darkTheme : lightTheme;
const compact = params.get("compact") === "1";

const fixture = (window.__QA_FIXTURE__ = {
  mode,
  events: [],
  sendCount: 0,
  limits: {
    maxJsonBytes: QA_IMAGE_MAX_JSON_BYTES,
    maxCount: QA_IMAGE_MAX_COUNT,
    maxTotalJsonBytes: QA_IMAGE_MAX_TOTAL_JSON_BYTES,
    maxSourceFileBytes: QA_IMAGE_MAX_SOURCE_FILE_BYTES,
  },
  messages: QA_IMAGE_MESSAGES,
});

function App() {
  const images = useQaImages();
  const [draft, setDraft] = useState("");
  const textareaRef = useRef(null);

  fixture.controller = images;
  fixture.theme = theme;
  fixture.platform = Platform.OS;
  fixture.snapshot = () => ({
    platform: Platform.OS,
    mode,
    compact,
    itemCount: images.items.length,
    items: images.items.map((item) => ({
      id: item.id,
      fileName: item.fileName,
      mimeType: item.mimeType,
      dataLength: item.data.length,
      byteLength: item.byteLength,
      jsonBytes: item.jsonBytes,
      prefix: item.data.slice(0, 12),
      hasDataUrlPrefix: item.data.startsWith("data:"),
      canonicalBase64: /^[A-Za-z0-9+/]+={0,2}$/.test(item.data) && item.data.length % 4 === 0,
    })),
    notice: images.notice ? { text: images.notice.text, tone: images.notice.tone } : null,
    frameToken: images.frameToken,
    hostImages: toHostImages(images.items).map((payload) => ({
      mimeType: payload.mimeType,
      dataLength: payload.data.length,
      keys: Object.keys(payload).sort(),
      hasDataUrlPrefix: payload.data.startsWith("data:"),
    })),
    limits: fixture.limits,
    messages: fixture.messages,
    textareaValue: textareaRef.current ? textareaRef.current.value : "",
  });
  fixture.hostImages = () => toHostImages(images.items);

  return (
    <div
      data-testid="host-page"
      data-theme={mode}
      style={{ minHeight: "100vh", background: theme.colors.surface0, color: theme.colors.foreground, fontFamily: "system-ui, 'Segoe UI', 'Microsoft YaHei', sans-serif" }}
    >
      <main style={{ maxWidth: "600px", margin: "0 auto", padding: "24px 16px", boxSizing: "border-box" }}>
        <p data-testid="host-meta" style={{ margin: "0 0 12px", color: theme.colors.foregroundMuted, fontSize: "12px", lineHeight: "18px" }}>
          {`R185 独立测试宿主页 · ${mode} · ${Platform.OS} · 非生产界面`}
        </p>
        <div
          data-testid="qa-composer-shell"
          style={{ background: theme.colors.surface0, border: `1px solid ${theme.colors.border}`, borderRadius: "14px", padding: "10px", boxSizing: "border-box" }}
        >
          <div data-testid="qa-image-slot" style={{ marginBottom: "8px" }}>
            <QaImageBar images={images} theme={theme} compact={compact} />
          </div>
          <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
            <textarea
              ref={textareaRef}
              data-testid="host-composer-input"
              aria-label="模拟输入框"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              rows={2}
              placeholder="输入文字…（纯文字粘贴/拖拽不拦截）"
              style={{
                flex: 1, minWidth: 0, background: theme.colors.surface0, color: theme.colors.foreground,
                border: `1px solid ${theme.colors.border}`, borderRadius: "10px", padding: "9px 12px",
                font: "inherit", resize: "none", boxSizing: "border-box",
              }}
            />
            <button
              type="button"
              data-testid="host-send"
              onClick={() => {
                fixture.lastSendMeta = { text: draft, imageCount: images.items.length, keys: toHostImages(images.items).flatMap((payload) => Object.keys(payload)) };
                fixture.sendCount += 1;
              }}
              style={{
                minHeight: "44px", padding: "0 14px", borderRadius: "10px", border: `1px solid ${theme.colors.accent}`,
                background: theme.colors.accent, color: theme.colors.accentForeground, fontWeight: 600, font: "inherit", cursor: "pointer",
              }}
            >
              发送
            </button>
          </div>
        </div>
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<App />);
