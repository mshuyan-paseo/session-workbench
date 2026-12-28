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
      // R193 返工#1 S-01：逐字符串字段脱敏/限长（字段本身短，sanitizeText 不会截断），
      // 最终 JSON.stringify 后不再对整行做 200 字截断，保证落盘行恒为合法 JSON 且 detail/source 不丢。
      const payload = {
        build: sanitizeText(input.build),
        platform: sanitizeText(input.platform),
        kind: input.kind,
        ...(input.name !== undefined ? { name: sanitizeText(input.name) } : {}),
        ...(input.height !== undefined ? { height: input.height } : {}),
        ...(input.screenY !== undefined ? { screenY: input.screenY } : {}),
        ...(input.width !== undefined ? { width: input.width } : {}),
        ...(input.y !== undefined ? { y: input.y } : {}),
        ...(input.value !== undefined ? { value: input.value } : {}),
        at: input.at,
        ...(input.detail !== undefined ? { detail: sanitizeText(input.detail) } : {}),
      };
      const line = JSON.stringify(payload);
      log(`[kb-beacon] ${line}`);
    }
    return { ok: true };
  };
}
