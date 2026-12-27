import { useAgent } from "@getpaseo/plugin/client";
import { LEGACY_METADATA_KEY, METADATA_KEY, requirementSessionSchema, type RequirementView } from "../../shared/contracts";
import { HIDDEN_VIEW, requirementViewOf } from "../../shared/requirements";

/**
 * 需求视图的官方原生响应式读取（v0.3.1+ dev，根治守护进程重启后胶囊永久消失）。
 *
 * 旧实现经插件私有订阅（useSubscription）取视图：守护进程重启后订阅进入 closed/error
 * 即永久隐藏胶囊。现改为官方 useAgent 直接读代理快照的 metadata[METADATA_KEY]：
 * 宿主客户端状态缓存由宿主自己维护并在重连后重新水合，视图随代理快照原生响应式更新，
 * 插件不再持有任何订阅生命周期。
 *
 * 语义：
 *   - 代理快照尚未进入宿主缓存（useAgent 返回 null）→ 返回种子视图（面板显示读取中，
 *     胶囊暂隐藏），快照到达后自动切换为权威视图；
 *   - 快照存在但无本插件键 / 文档损坏 / 归属不符 → HIDDEN_VIEW（不泄露伪造状态）；
 *   - 文档存在 → requirementViewOf 派生（归档/空清单自动隐藏，口径与旧实现完全一致）。
 */

/** 纯函数：从代理 metadata 派生需求视图（可单测；损坏/归属不符一律隐藏）。
 * 无损双键兼容：优先新键，新键不存在时无缝回退旧 requirement-checklist 键。 */
export function requirementViewFromMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  agentId: string,
): RequirementView {
  const raw = metadata?.[METADATA_KEY] ?? metadata?.[LEGACY_METADATA_KEY];
  if (raw === undefined || raw === null) return HIDDEN_VIEW;
  const parsed = requirementSessionSchema.safeParse(raw);
  if (!parsed.success || parsed.data.agentId !== agentId) return HIDDEN_VIEW;
  return requirementViewOf(parsed.data);
}

/**
 * 一个会话的需求视图：官方 useAgent 选择器只取本插件 metadata 键，
 * 代理快照更新（写入广播/重连水合）即自动重渲染。seed 仅用于快照未到达时的面板占位。
 */
export function useRequirementView(agentId: string, seed?: RequirementView | null): RequirementView | null {
  // 选择整个 metadata：代理快照不存在时 useAgent 返回 null（快照未到达，用种子占位）；
  // 快照存在时 metadata 必为对象，键缺失/损坏/归属不符由派生函数统一判为隐藏。
  const metadata = useAgent(agentId, (agent) => agent.metadata);
  if (metadata === null) return seed ?? null;
  return requirementViewFromMetadata(metadata, agentId);
}

/**
 * 242-SW 热修：需求面板 live 读取的视图指纹。
 * 面板打开期间只有需求视图身份变化（顶层 updatedAt，或条目 revision / updatedAt / 状态 / assignees 变化）
 * 才重读一次 live；同一指纹重渲染不重复请求。不读时钟、无副作用。
 */
export function requirementLiveViewKey(view: RequirementView | null): string {
  if (!view) return "view:none";
  return JSON.stringify([
    view.visible,
    view.updatedAt,
    view.items.map(item => [item.id, item.revision, item.updatedAt, item.status, item.assignees ?? []]),
  ]);
}

/** 胶囊文案：没有可见需求时完全隐藏；全部取消、全部完成、纯待确认与进行中各有口径。 */
export function requirementPill(view: RequirementView | null): { title: string; label: string } | null {
  if (!view?.visible || view.items.length === 0) return null;
  const summary = view.summary;
  // 派单169 追加一：仅剩已并入项时胶囊明确显示已并入数量（不计完成/取消）。
  if (summary.activeTotal === 0 && summary.merged > 0) {
    return { title: "需求清单", label: `需求 · 已并入 ${summary.merged}` };
  }
  if (summary.activeTotal === 0 && summary.cancelled > 0) {
    return { title: "需求清单", label: "需求 · 已取消" };
  }
  if (view.sessionState === "completed") {
    return { title: "需求清单", label: `需求 · 已完成 ${summary.done}/${summary.activeTotal}` };
  }
  // 没有进行中、只剩待确认条目时，胶囊明示「待确认」，提醒用户回来拍板。
  if (summary.inProgress === 0 && summary.waiting > 0) {
    return { title: "需求清单", label: `需求 · 待确认 ${summary.done}/${summary.activeTotal}` };
  }
  return { title: "需求清单", label: `需求 · ${summary.done}/${summary.activeTotal}` };
}
