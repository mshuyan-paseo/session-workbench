/**
 * R185 问答输入框传图模块（第二阶段已接入 client/qa/qa-curated-focus.tsx 底栏统一发送）。
 * 对外只暴露一个清晰接口：
 *   const images = useQaImages();                 // 状态/选择/粘贴/拖拽/手机帧回传/移除/清空
 *   <QaImageBar images={images} theme={theme} />  // 添加按钮 + 单行缩略图条 + 中文提示
 *   toHostImages(images.items)                    // -> [{ data, mimeType }] 供宿主 sendMessage images
 * 接线位置、成功清空/失败保留、草稿策略见同目录 WIRING.md。
 */
export { useQaImages } from "./use-qa-images.ts";
export { QaImageBar } from "./qa-image-bar.tsx";
export { toHostImages } from "../../../shared/qa-images.ts";
export type { QaImagesController } from "./use-qa-images.ts";
export type { QaImageBarProps } from "./qa-image-bar.tsx";
export type { QaHostImage, QaImageInput, QaImageItem, QaImageNotice, QaImageRejection } from "../../../shared/qa-images.ts";
