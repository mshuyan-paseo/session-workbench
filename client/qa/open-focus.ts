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
 * 极端老宿主缺少 openScreen / 非函数 / 纯空白 agentId / 宿主路由同步抛错时一律安全返回 false，绝不拖垮时间线渲染。
 * R183 r2：若宿主 openScreen 返回 thenable（异步路由 Promise 等），拒绝会被内部捕获，绝不产生未处理拒绝；
 * 读取 then 或构造 thenable 链时的敌意抛错同样被隔离，调用本身仍按已派发返回 true。
 */
export function openQaFocus(openScreen: unknown, agentId: string): boolean {
  if (typeof openScreen !== "function") return false;
  if (typeof agentId !== "string" || agentId.trim().length === 0) return false;
  try {
    const result = (openScreen as (input: QaFocusOpenRequest) => unknown)(qaFocusOpenRequest(agentId));
    try {
      if (result !== null && (typeof result === "object" || typeof result === "function")) {
        const then = (result as { then?: unknown }).then;
        if (typeof then === "function") {
          Promise.resolve(result as PromiseLike<unknown>).then(() => undefined, () => undefined);
        }
      }
    } catch {
      /* 敌意 then getter 或 thenable 构造异常不拖垮调用方 */
    }
    return true;
  } catch {
    return false;
  }
}
