import { createBeaconRateLimiter, type KeyboardBeaconReport } from "../shared/keyboard-beacon.ts";
import { sanitizeText } from "../shared/sanitize.ts";

/**
 * R193 键盘诊断信标服务端处理器（REQ-95）：把客户端结构化证据写进插件日志。
 * 限频（默认 10s 窗口 60 条，可注入）；detail 与整行均经 sanitizeText；绝不落用户正文。
 * 超额报告静默丢弃但仍返回 ok:true（信标是尽力而为的诊断，绝不反压客户端交互）。
 */
export function createKeyboardBeaconHandler(options: {
  log: (line: string) => void;
  now?: () => number;
  capacity?: number;
  windowMs?: number;
}): (input: KeyboardBeaconReport) => Promise<{ ok: true }> {
  const limiter = createBeaconRateLimiter({
    capacity: options.capacity ?? 60,
    windowMs: options.windowMs ?? 10_000,
    ...(options.now ? { now: options.now } : {}),
  });
  const log = options.log;
  return async (input) => {
    if (limiter.allow()) {
      const payload = {
        build: input.build,
        platform: input.platform,
        kind: input.kind,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.height !== undefined ? { height: input.height } : {}),
        ...(input.screenY !== undefined ? { screenY: input.screenY } : {}),
        ...(input.width !== undefined ? { width: input.width } : {}),
        ...(input.y !== undefined ? { y: input.y } : {}),
        ...(input.value !== undefined ? { value: input.value } : {}),
        at: input.at,
        ...(input.detail !== undefined ? { detail: sanitizeText(input.detail) } : {}),
      };
      log(`[kb-beacon] ${sanitizeText(JSON.stringify(payload))}`);
    }
    return { ok: true };
  };
}