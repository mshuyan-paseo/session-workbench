import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";

/**
 * R185 r2 audit #5: image reads are async. Each completion must merge against the live latest items ref,
 * never write back the snapshot captured before the await. These tests drive real deferred reads out of order.
 */
const state = vi.hoisted(() => ({
  pending: new Map<string, { resolve: (value: any) => void; reject: (error: unknown) => void }>(),
}));
vi.mock("../../client/qa/image-attach/web.ts", () => ({
  isQaImageWeb: () => true,
  readQaImageFile: (file: any) => new Promise((resolve, reject) => {
    state.pending.set(String(file?.name ?? ""), { resolve, reject });
  }),
  openQaImageFilePicker: () => {},
  subscribeQaImageWebInput: () => () => {},
}));

import { useQaImages, type QaImagesController } from "../../client/qa/image-attach/use-qa-images.ts";

let controller: QaImagesController | null = null;
function Harness() {
  controller = useQaImages();
  return null;
}
function readOk(name: string, data: string) {
  return { ok: true as const, input: { data, mimeType: "image/png" as const, fileName: name } };
}
async function flushReads(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}
async function finishRead(name: string, data: string): Promise<void> {
  const waiter = state.pending.get(name);
  if (!waiter) throw new Error(`read ${name} not started yet`);
  await act(async () => {
    waiter.resolve(readOk(name, data));
    await flushReads();
  });
}

afterEach(async () => {
  state.pending.clear();
  controller = null;
});

test("R185-r2-RACE-1 慢读期间新追加的快图先完成：慢图落地不得用旧快照覆盖最新列表", async () => {
  const renderer = await renderStructure(h(Harness));
  let slowCall!: Promise<any>;
  await act(async () => { slowCall = controller!.addFiles([{ name: "slow-a.png" }]); await flushReads(2); });
  expect(state.pending.has("slow-a.png")).toBe(true);
  let fastCall!: Promise<any>;
  await act(async () => { fastCall = controller!.addFiles([{ name: "fast-b.png" }]); await flushReads(2); });
  await finishRead("fast-b.png", "QkJCQg==");
  await fastCall;
  expect(controller!.items.map(item => item.fileName)).toEqual(["fast-b.png"]);
  await finishRead("slow-a.png", "QUFBQQ==");
  const slowResult = await slowCall;
  expect(controller!.items.map(item => item.fileName)).toEqual(["fast-b.png", "slow-a.png"]);
  expect(slowResult.items.map((item: any) => item.fileName)).toEqual(["fast-b.png", "slow-a.png"]);
  expect(controller!.getItems().map(item => item.fileName)).toEqual(["fast-b.png", "slow-a.png"]);
  await unmountStructure(renderer);
});

test("R185-r2-RACE-2 读图 await 期间删除已有图：慢图完成后被删图绝不复活", async () => {
  const renderer = await renderStructure(h(Harness));
  let seedCall!: Promise<any>;
  await act(async () => { seedCall = controller!.addFiles([{ name: "seed-x.png" }]); await flushReads(2); });
  await finishRead("seed-x.png", "WFhYWA==");
  await seedCall;
  expect(controller!.items.map(item => item.fileName)).toEqual(["seed-x.png"]);
  let slowCall!: Promise<any>;
  await act(async () => { slowCall = controller!.addFiles([{ name: "slow-y.png" }]); await flushReads(2); });
  await act(async () => { controller!.remove(controller!.items[0]!.id); await flushReads(2); });
  expect(controller!.items).toEqual([]);
  await finishRead("slow-y.png", "WVlZWQ==");
  await slowCall;
  expect(controller!.items.map(item => item.fileName)).toEqual(["slow-y.png"]);
  expect(controller!.getItems().map(item => item.fileName)).toEqual(["slow-y.png"]);
  await unmountStructure(renderer);
});

test("R185-r2-RACE-3 单次批量读两张期间删除已有图：后一张完成时仍不能复活已删图或吞掉已读图", async () => {
  const renderer = await renderStructure(h(Harness));
  let seedCall!: Promise<any>;
  await act(async () => { seedCall = controller!.addFiles([{ name: "existing.png" }]); await flushReads(2); });
  await finishRead("existing.png", "RUVFRQ==");
  await seedCall;
  let batchCall!: Promise<any>;
  await act(async () => { batchCall = controller!.addFiles([{ name: "first-a.png" }, { name: "second-b.png" }]); await flushReads(2); });
  expect(state.pending.has("first-a.png")).toBe(true);
  await finishRead("first-a.png", "QUFBQQ==");
  // First image is now visible; user deletes the pre-existing image while second read is still pending.
  expect(controller!.items.map(item => item.fileName)).toEqual(["existing.png", "first-a.png"]);
  await act(async () => { controller!.remove(controller!.items[0]!.id); await flushReads(4); });
  expect(controller!.items.map(item => item.fileName)).toEqual(["first-a.png"]);
  await finishRead("second-b.png", "QkJCQg==");
  await batchCall;
  expect(controller!.items.map(item => item.fileName)).toEqual(["first-a.png", "second-b.png"]);
  expect(controller!.items.some(item => item.fileName === "existing.png")).toBe(false);
  await unmountStructure(renderer);
});

test("R185-r2-RACE-4 两张并发独立读图：先到者入列后被用户移除，后到者完成不得把先到者带回", async () => {
  const renderer = await renderStructure(h(Harness));
  let callA!: Promise<any>;
  let callB!: Promise<any>;
  await act(async () => { callA = controller!.addFiles([{ name: "parallel-a.png" }]); callB = controller!.addFiles([{ name: "parallel-b.png" }]); await flushReads(2); });
  await finishRead("parallel-a.png", "QUFBQQ==");
  await callA;
  expect(controller!.items.map(item => item.fileName)).toEqual(["parallel-a.png"]);
  await act(async () => { controller!.remove(controller!.items[0]!.id); await flushReads(2); });
  expect(controller!.items).toEqual([]);
  await finishRead("parallel-b.png", "QkJCQg==");
  await callB;
  expect(controller!.items.map(item => item.fileName)).toEqual(["parallel-b.png"]);
  await unmountStructure(renderer);
});
