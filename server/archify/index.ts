import type { PluginHookResult, PluginSessionOpenRequest, PluginSettings } from "@getpaseo/plugin/server";
import { ARCHIFY_PROACTIVE_MODES, sessionWorkbenchSettings, type ArchifyProactiveMode } from "../../shared/settings.ts";
import { buildArchifyPrompt } from "../../shared/archify-prompt.ts";
import { shouldInjectChoiceTools } from "../../shared/choices.ts";
import { sanitizeText } from "../../shared/sanitize.ts";

const DEFAULT_MODE: ArchifyProactiveMode = "proactive";

export type ArchifyPromptSettings = PluginSettings<typeof sessionWorkbenchSettings.schema>;

export interface ArchifyPromptHandlerOptions {
  settings: ArchifyPromptSettings;
  /** 测试可注入；生产由统一入口传入 process.platform，仅 linux 追加 sshfs 避坑规则。 */
  platform?: string;
  /** 统一入口注入脱敏日志函数；read 失败只调用一次。 */
  log?: (line: string) => void;
}

export interface ArchifyPromptHandlers {
  openBefore: (input: { request: PluginSessionOpenRequest }) => Promise<PluginHookResult<"agent.open.before">>;
  dispose: () => void;
}

function isArchifyProactiveMode(value: unknown): value is ArchifyProactiveMode {
  return typeof value === "string" && (ARCHIFY_PROACTIVE_MODES as readonly string[]).includes(value);
}

/** 只采信合法 ready 快照中的三模式值；损坏/非 ready/未知值一律安全回退默认 proactive。 */
function modeFromSettingsState(state: unknown): ArchifyProactiveMode {
  if (state && typeof state === "object") {
    const snapshot = state as { status?: unknown; values?: unknown };
    if (snapshot.status === "ready" && snapshot.values && typeof snapshot.values === "object") {
      const raw = (snapshot.values as Record<string, unknown>).archifyProactiveMode;
      if (isArchifyProactiveMode(raw)) return raw;
    }
  }
  return DEFAULT_MODE;
}

/**
 * R265：Archify 主动调用规则的服务端生命周期模块。
 *
 * 仅向交互式顶层根会话的 agent.open.before 末尾追加一条系统提示词：
 *  - 程序级硬隔离：直接复用 shouldInjectChoiceTools，子会话/后台/history 一律 undefined；
 *  - 能力尊重：appendSystemPrompt === false 直接零注入（永不触碰 tools）；
 *  - 启动竞态：构造即注册 subscribe 并立刻启动一次 read；openBefore await readyPromise 后才读取
 *    当前模式，确保重启后首条根会话尊重已保存的 off/on-demand；
 *  - 订阅优先：更晚到达的 subscribe 快照标记 hasSubscribeUpdate，慢返回的初始 read 旧值不得覆盖；
 *    read 拒绝或同步抛错同样被安全收敛，仅在尚无更新订阅时回退默认 proactive，脱敏只记一次日志，
 *    绝不产生未捕获 rejection；
 *  - dispose 幂等：置 disposed 后只取消订阅一次，之后与等待中的 openBefore 均零注入。
 */
export function createArchifyPromptHandlers(options: ArchifyPromptHandlerOptions): ArchifyPromptHandlers {
  const platform = options.platform ?? process.platform;
  const log = options.log ?? (() => {});
  let currentMode: ArchifyProactiveMode = DEFAULT_MODE;
  let disposed = false;
  let hasSubscribeUpdate = false;
  let readErrorLogged = false;
  let unsubscribe: (() => void) | undefined;
  let unsubscribeCalled = false;

  // 先注册订阅（构造时同步完成），再立刻启动一次初始 read。
  try {
    const unsubscribeRaw = options.settings.subscribe((state) => {
      if (disposed) return;
      hasSubscribeUpdate = true;
      currentMode = modeFromSettingsState(state);
    });
    if (typeof unsubscribeRaw === "function") {
      let active = true;
      unsubscribe = () => {
        if (!active) return;
        active = false;
        unsubscribeRaw();
      };
    }
  } catch (error) {
    // 订阅注册失败不阻塞首轮 read；真实宿主由 SDK 保证 subscribe 可用，此处仅防御性脱敏记录。
    log(`Archify 主动配图设置订阅注册失败（非致命）：${sanitizeText(error)}`);
  }

  const startRead = (): Promise<unknown> => {
    try {
      return Promise.resolve(options.settings.read());
    } catch (error) {
      return Promise.reject(error);
    }
  };

  // 关键不变量：readyPromise 永不 reject；订阅已更新时慢 read（成功或失败）均不得覆盖。
  const readyPromise: Promise<void> = startRead()
    .then((state) => {
      if (disposed || hasSubscribeUpdate) return;
      currentMode = modeFromSettingsState(state);
    })
    .catch((error: unknown) => {
      if (!readErrorLogged) {
        readErrorLogged = true;
        log(`Archify 主动配图设置读取失败，已回退默认 proactive（非致命）：${sanitizeText(error)}`);
      }
      if (!disposed && !hasSubscribeUpdate) currentMode = DEFAULT_MODE;
    });

  const openBefore = async ({ request }: { request: PluginSessionOpenRequest }): Promise<PluginHookResult<"agent.open.before">> => {
    if (disposed || !shouldInjectChoiceTools(request)) return undefined;
    if (request.capabilities?.appendSystemPrompt === false) return undefined;
    await readyPromise;
    if (disposed) return undefined;
    const prompt = buildArchifyPrompt(currentMode, { platform });
    if (!prompt) return undefined;
    return {
      ...request,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), prompt],
    };
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (unsubscribeCalled) return;
    unsubscribeCalled = true;
    const off = unsubscribe;
    unsubscribe = undefined;
    if (!off) return;
    try {
      off();
    } catch {
      /* 清理尽力而为： unsubscribe 异常绝不影响插件卸载 */
    }
  };

  return { openBefore, dispose };
}
