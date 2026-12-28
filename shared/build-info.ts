/**
 * R193 客户端构建标识（诊断信标 revision 溯源）。
 * 返工#2（R2-MF-01/02 统一根治）：弃用 stamp-build.mjs + 单边改 release.mjs；
 * 改由共享模板原生契约 shared/version.ts::PLUGIN_VERSION 确定性构造：
 *   SW_CLIENT_BUILD = `${PLUGIN_VERSION}+r191-sheet`
 * release.mjs prepareMetadata 在发布树快照前原生更新 PLUGIN_VERSION 为目标版本，
 * 故门禁/发布树/打包产出的 SW_CLIENT_BUILD 精确一致指向发版版本；干净 checkout 直接
 * 构建/安装时上报值即当前交付源版本，无历史基线 SHA 错位、无时间戳、无构建期改写 tracked 文件。
 */
import { PLUGIN_VERSION } from "./version.ts";

export const SW_CLIENT_BUILD = `${PLUGIN_VERSION}+r191-sheet`;