import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * 解析 Paseo 主目录（对齐 remote-workspaces-sidebar / archived-session-cleanup）：
 * 去除首尾空白；`~` 与 `~/…`（含 `~\…`）展开为用户主目录；其余按绝对/相对路径解析；
 * 未设置或为空时回退默认 `~/.paseo`。
 * 需求清单旧账本迁移与批注草稿目录迁移共用。
 */
export function resolvePaseoHome(env: Record<string, string | undefined> = process.env): string {
  const configured = env.PASEO_HOME?.trim();
  if (!configured) return join(homedir(), ".paseo");
  if (configured === "~") return homedir();
  if (configured.startsWith("~/") || configured.startsWith("~\\")) {
    return resolve(join(homedir(), configured.slice(2)));
  }
  return resolve(configured);
}