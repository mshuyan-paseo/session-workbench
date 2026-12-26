import { Platform } from "react-native";

/**
 * R145 Web 专属适配（DOM API 只允许出现在本文件）。
 * 全部出口以 Platform.OS === "web" 门控：原生端只走 data URI / 无键盘监听，不引用 DOM 全局。
 */

export function isQaWeb(): boolean {
  return Platform?.OS === "web";
}

/** Web：base64 → Blob URL（大图预览不产生超长 data URI）；失败或原生：data URI。 */
export function createQaImageUri(mime: string, base64: string): string {
  if (isQaWeb()) {
    try {
      const g = globalThis as any;
      const atobFn = g.atob;
      if (typeof atobFn === "function" && typeof g.Uint8Array === "function" && typeof g.Blob === "function"
        && typeof g.URL === "function" && typeof g.URL.createObjectURL === "function") {
        const binary = atobFn(base64) as string;
        const bytes = new g.Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        const blob = new g.Blob([bytes], { type: mime });
        return g.URL.createObjectURL(blob) as string;
      }
    } catch { /* fall through to data uri */ }
  }
  return `data:${mime};base64,${base64}`;
}

export function revokeQaImageUri(uri: string | undefined): void {
  if (!uri || !isQaWeb() || !uri.startsWith("blob:")) return;
  try {
    const g = globalThis as any;
    if (typeof g.URL?.revokeObjectURL === "function") g.URL.revokeObjectURL(uri);
  } catch { /* best effort */ }
}

/** 专注页键盘：Esc 关闭大图/返回；Cmd/Ctrl+Enter 提交当前选择或追问。原生态无 DOM 监听。 */
export function subscribeQaKeydown(handler: (event: any) => void): () => void {
  if (!isQaWeb()) return () => {};
  try {
    const g = globalThis as any;
    const win = g.window;
    if (!win || typeof win.addEventListener !== "function" || typeof win.removeEventListener !== "function") return () => {};
    const listener = (event: any) => { try { handler(event); } catch { /* 键盘处理失败不影响页面 */ } };
    win.addEventListener("keydown", listener);
    return () => { try { win.removeEventListener("keydown", listener); } catch { /* ignore */ } };
  } catch {
    return () => {};
  }
}
