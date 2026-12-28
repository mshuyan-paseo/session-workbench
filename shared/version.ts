/**
 * 插件版本单一权威源（共享模板原生契约）。
 * `scripts/release.mjs`（共享模板，逐字节同步）的 prepareMetadata 在快照/发布树之前
 * 原生把本文件 PLUGIN_VERSION 更新为目标版本并纳入发布 edits，无需任何仓内发版钩子。
 * 客户端信标构建标识 SW_CLIENT_BUILD 由 shared/build-info.ts 从本常量确定性构造，
 * 始终与 package.json.version 同步；不得手改、不得写入时间戳或构建期改写已跟踪文件。
 */
export const PLUGIN_VERSION = "0.8.15";