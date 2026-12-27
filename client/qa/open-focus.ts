import { QA_FOCUS_SCREEN_ID } from "../../shared/qa-contract.ts";

/** R183：打开当前会话问答专注页的唯一官方 openScreen 请求形状。 */
export interface QaFocusOpenRequest {
  screenId: typeof QA_FOCUS_SCREEN_ID;
  params: { agentId: string };
}

export function qaFocusOpenRequest(agentId: string): QaFocusOpenRequest {
  return { screenId: QA_FOCUS_SCREEN_ID, params: { agentId } };
}

/**
 * R183：一步直达当前 agentId 的问答专注页。openScreen 来自注册工厂捕获的 client.openScreen；
 * 极端老宿主缺少 openScreen / 非函数 / 宿主路由抛错时一律安全返回 false，绝不拖垮时间线渲染。
 */
export function openQaFocus(openScreen: unknown, agentId: string): boolean {
  if (typeof openScreen !== "function") return false;
  if (typeof agentId !== "string" || agentId.length === 0) return false;
  try {
    (openScreen as (input: QaFocusOpenRequest) => void)(qaFocusOpenRequest(agentId));
    return true;
  } catch {
    return false;
  }
}
