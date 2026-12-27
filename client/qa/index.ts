import type { PluginClientContext } from "@getpaseo/plugin/client";
import { createElement } from "react";
import { QA_FOCUS_SCREEN_ID } from "../../shared/qa-contract.ts";
import { QaInboxPill } from "./qa-inbox.tsx";
import { QaFocusScreen } from "./qa-focus.tsx";
import { QaReturnNoticeFooter } from "./qa-return-footer.tsx";
import type { PluginRuntime } from "../annotations/runtime.ts";

/**
 * R145 问答面板 v3 官方贡献注册（桌面/移动同一公开 API）：
 *  - 胶囊：保留宿主槽位 choices-pending（官方 ComposerPill，「问答 · N」/安静「问答」）；
 *  - 全屏专注页：client.addScreen({ id: session-workbench-qa-focus }) → openScreen 官方路由；
 *    R170：把同一 contribute 实例的 PluginRuntime（SessionRegistry/editor/sync）注入专注页，
 *    与主会话批注胶囊、原生选区菜单共用唯一运行时和草稿源（未传 runtime 的旧单测仍优雅降级）；
 *  - 主会话底部轻提示：client.addChatFooterItem({ id: qa-return-notice })。
 * 返回统一解除函数，供 index.client 重载/dispose 完整清理。
 */
export function registerQaV3(client: PluginClientContext, runtime?: PluginRuntime): () => void {
  const removers: Array<() => void> = [];
  // SDK >=0.22.4 三项均在位；对旧替身/极旧宿主缺方法时优雅跳过单项，绝不拖垮其它既有面板注册。
  const anyClient = client as any;
  if (typeof anyClient.addComposerPillItem === "function") {
    removers.push(anyClient.addComposerPillItem({ id: "choices-pending", title: "问答", Component: QaInboxPill }));
  }
  if (typeof anyClient.addScreen === "function") {
    const BoundQaFocusScreen = runtime
      ? function QaFocusScreenWithRuntime(props: any) { return createElement(QaFocusScreen as any, { ...props, runtime }); }
      : QaFocusScreen;
    removers.push(anyClient.addScreen({ id: QA_FOCUS_SCREEN_ID, title: "问答", Component: BoundQaFocusScreen as any }));
  }
  if (typeof anyClient.addChatFooterItem === "function") {
    removers.push(anyClient.addChatFooterItem({ id: "qa-return-notice", Component: QaReturnNoticeFooter }));
  }
  return () => {
    for (const remove of removers) {
      try { remove(); } catch { /* 解除失败不阻断其它清理 */ }
    }
  };
}

export { QaInboxPill, QaFocusScreen, QaReturnNoticeFooter, QA_FOCUS_SCREEN_ID };
export { openQaFocus, qaFocusOpenRequest, type QaFocusOpenRequest } from "./open-focus.ts";
