import type { ArchifyProactiveMode } from "./settings.ts";

/**
 * R265（session-workbench v0.9.10）：Archify 主动配图规则块的唯一纯函数来源。
 *
 * 纯函数、零 I/O、无平台模块依赖，可跨平台单测；服务端只在交互式顶层根会话的
 * agent.open.before 末尾按宿主设置 archifyProactiveMode 决定是否注入：
 *  - off：返回 undefined（零注入，不追加任何字节）；
 *  - on-demand：精简规则块，仅用户明确要求画图/架构图/流程图/一页讲解时调用；
 *  - proactive：高信噪比精简规则块（基础块 300–420 字），明确主动触发条件与刹车线。
 *
 * 三个模式共用同一跨 Provider 入口与交付/内联预览契约：
 *  - 先读 `~/.agents/skills/archify/SKILL.md`，CLI 直接以 `node ~/.agents/skills/archify/bin/archify.mjs`
 *    运行，不依赖全局命令；
 *  - 产物落盘 `<workspace>/.archify/<topic>/` 且严禁提交进 Git，同步导出伴随 `.png`，
 *    回复正文引用本地 `.png` 路径与 `.html` 链接，以触发桌面/手机聊天消息下方本地图附图条；
 *  - 仅 platform === "linux" 追加 sshfs/共享挂载盘（如 /e/ai-workspace）先在原生 /tmp 目录
 *    完成 finalize 再把成品拷回工作区 .archify 目录的避坑规则（其余平台不追加）。
 */

const HEADING = "【Archify 可视化配图规范】";

const ENTRY_AND_DELIVERY = [
  "入口：先读`~/.agents/skills/archify/SKILL.md`；CLI用`node ~/.agents/skills/archify/bin/archify.mjs`（不依赖全局命令）。",
  "交付：产物落盘`<workspace>/.archify/<topic>/`（严禁提交Git），同步导出伴随.png，回复正文引用本地.png路径与.html链接，触发桌面/手机聊天消息下方本地图附图条。",
] as const;

const ON_DEMAND_RULES = [
  HEADING,
  "[archify explainer: on-demand]",
  "仅当用户明确要求画图/架构图/流程图/一页讲解时才调用archify，不要主动生成。",
  ...ENTRY_AND_DELIVERY,
] as const;

const PROACTIVE_RULES = [
  HEADING,
  "[archify explainer: proactive]",
  "触发：解释系统/插件架构、多组件/跨主机链路、复杂流程/状态机/时序、多阶段故障根因链、多方案深度对比取舍，结构图/一页Explainer明显比纯文字更快讲清全局与因果时主动调用archify出图。",
  "刹车线：简单问答、简短结论、状态汇报、常规小改代码、纯操作回执、用户要求“只要文字/简短回答”、子会话/后台任务，一律不主动调用。",
  ...ENTRY_AND_DELIVERY,
] as const;

/** 仅 sshfs/共享挂载盘工作区的 linux 宿主需要在原生 /tmp 完成 finalize 后拷回成品。 */
const LINUX_MOUNT_PITFALL =
  "Linux避坑：工作区位于sshfs/共享挂载盘（如`/e/ai-workspace`）时，先在原生`/tmp/...`完成finalize，再把成品.html/.svg/.png拷回工作区.archify目录。";

export function buildArchifyPrompt(
  mode: ArchifyProactiveMode,
  options?: { platform?: string },
): string | undefined {
  if (mode === "off") return undefined;
  const lines: string[] | undefined =
    mode === "on-demand"
      ? [...ON_DEMAND_RULES]
      : mode === "proactive"
        ? [...PROACTIVE_RULES]
        : undefined;
  if (!lines) return undefined;
  if (options?.platform === "linux") lines.push(LINUX_MOUNT_PITFALL);
  return lines.join("\n");
}
