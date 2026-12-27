import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";

/**
 * R191 → v0.8.12: cancelling image selection is silent (zero "已取消选择图片" noise) while real errors remain visible.
 * Drives the real production useQaImages controller with a deferred/capturing web picker double.
 */
const state = vi.hoisted(() => ({
  pickerOptions: null as null | { onFiles?: (files: any[]) => void; onCancel?: () => void },
  opened: 0,
}));
vi.mock("../../client/qa/image-attach/web.ts", () => ({
  isQaImageWeb: () => true,
  readQaImageFile: async () => ({ ok: false as const, code: "unsupported_type" as const, fileName: "bad.svg" }),
  openQaImageFilePicker: (options: any) => { state.opened += 1; state.pickerOptions = options; },
  subscribeQaImageWebInput: () => () => {},
}));

import { useQaImages, type QaImagesController } from "../../client/qa/image-attach/use-qa-images.ts";

let controller: QaImagesController | null = null;
function Harness() {
  controller = useQaImages();
  return null;
}
const flush = async (rounds = 8) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); };

afterEach(() => {
  state.pickerOptions = null;
  state.opened = 0;
  controller = null;
});

test("V0812-CANCEL-1 Web 文件选择器取消：notice 保持 null（不再产生「已取消选择图片」）；帧内 cancel 消息同样静默", async () => {
  const renderer = await renderStructure(h(Harness));
  try {
    await act(async () => { await controller!.pickFiles(); await flush(); });
    expect(state.opened).toBe(1);
    expect(state.pickerOptions).toBeTruthy();
    await act(async () => { state.pickerOptions!.onCancel?.(); await flush(); });
    expect(controller!.notice).toBe(null);
    expect(JSON.stringify(controller!.notice)).not.toContain("已取消");

    // 手机 HtmlFrame 的 cancel 回传：只校验 token/结构，静默丢弃选择动作。
    await act(async () => {
      controller!.acceptFrameMessage({ v: 1, token: controller!.frameToken, type: "cancel" });
      await flush();
    });
    expect(controller!.notice).toBe(null);
    expect(controller!.items).toEqual([]);

    // addFiles([])（平台选择器以空列表回传取消）同样静默。
    await act(async () => { await controller!.addFiles([], "pick"); await flush(); });
    expect(controller!.notice).toBe(null);
  } finally {
    await unmountStructure(renderer);
  }
});

test("V0812-CANCEL-2 真实错误仍保留提示（不支持格式/帧 error），不因取消静默而吞掉错误", async () => {
  const renderer = await renderStructure(h(Harness));
  try {
    await act(async () => { await controller!.addFiles([{ name: "bad.svg" }], "pick"); await flush(); });
    expect(controller!.notice).toBeTruthy();
    expect(controller!.notice!.tone).toBe("error");
    expect(controller!.notice!.text.length).toBeGreaterThan(0);

    await act(async () => {
      controller!.acceptFrameMessage({ v: 1, token: controller!.frameToken, type: "error", code: "unsupported" });
      await flush();
    });
    expect(controller!.notice?.tone).toBe("error");
    expect(controller!.notice?.text).not.toContain("已取消");
  } finally {
    await unmountStructure(renderer);
  }
});
