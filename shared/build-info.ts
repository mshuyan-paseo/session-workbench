/**
 * R193 客户端构建标识（诊断信标 revision 溯源）。
 * 返工#1 S-02：版本 + Git short SHA 由 scripts/stamp-build.mjs 自动注入 shared/build-revision.ts
 * （发版流程 release.mjs 调用；非 git 环境兜底 nogit），不再手改常量，消除漂移错报。
 */
import { BUILD_VERSION, BUILD_REVISION } from "./build-revision.ts";

export const SW_CLIENT_BUILD = `${BUILD_VERSION}+${BUILD_REVISION}`;