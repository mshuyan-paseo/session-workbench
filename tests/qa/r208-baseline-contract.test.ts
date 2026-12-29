import test from "node:test";
import assert from "node:assert/strict";

/**
 * R208 black-box red/green contract probe. Uses ONLY dynamic imports of the new modules so it can
 * be copied alone onto the untouched v0.8.19 baseline: missing functionality fails as an
 * AssertionError from each acceptance assertion (not as a module-link/import error).
 * It remains part of the normal unit suite as a lightweight post-change smoke check.
 */
async function optionalModule(specifier: string): Promise<any | null> {
  try { return await import(specifier); } catch (error: any) {
    if (error?.code === "ERR_MODULE_NOT_FOUND" || error?.code === "MODULE_NOT_FOUND") return null;
    throw error;
  }
}

test("R208 先红后绿黑盒：共享保守识别器存在且可识别本地栅格、排除代码伪图", async () => {
  const scanner = await optionalModule("../../shared/chat-image-strip.ts");
  assert.ok(scanner, "v0.8.19 基线缺少 shared/chat-image-strip.ts：消息下方附图条尚未实现");
  assert.equal(typeof scanner.extractChatStripImageCandidates, "function", "必须导出共享纯识别器");
  const result = scanner.extractChatStripImageCandidates("正文 ![终稿](C:/稿/a.png)\n`![代码伪图](C:/稿/fake.png)`");
  assert.deepEqual(result.items?.map((x: any) => [x.index, x.destination, x.alt]), [[0, "C:/稿/a.png", "终稿"]]);
});

test("R208 先红后绿黑盒：并列 RPC 契约存在、严格三键、只允许 index 0..7、不复活旧名", async () => {
  const contract = await optionalModule("../../shared/chat-image-contract.ts");
  assert.ok(contract, "v0.8.19 基线缺少 shared/chat-image-contract.ts：尚无消息附图条并列 RPC");
  assert.equal(contract.CHAT_MESSAGE_IMAGE_READ_RPC_NAME, "session-workbench.chat.message.image.read");
  assert.equal(typeof contract.chatMessageImageReadInputSchema?.safeParse, "function");
  assert.equal(contract.chatMessageImageReadInputSchema.safeParse({ agentId: "a", messageId: "m", index: 0 }).success, true);
  assert.equal(contract.chatMessageImageReadInputSchema.safeParse({ agentId: "a", messageId: "m", index: 8 }).success, false);
  assert.equal(contract.chatMessageImageReadInputSchema.safeParse({ agentId: "a", messageId: "m", index: 0, path: "C:/稿/a.png" }).success, false);
  assert.notEqual(contract.CHAT_MESSAGE_IMAGE_READ_RPC_NAME, "session-workbench.qa.image.read");
});

test("R208 先红后绿黑盒：服务端 handler 工厂存在，旧 QA 图片 reader 仅行为保持重导出", async () => {
  const handler = await optionalModule("../../server/chat/image-strip.ts");
  assert.ok(handler, "v0.8.19 基线缺少 server/chat/image-strip.ts：服务端尚无权威重算/取图 handler");
  assert.equal(typeof handler.createChatMessageImageHandler, "function", "必须导出可注入宿主的安全 handler 工厂");
  const qaImages = await optionalModule("../../server/qa/images.ts");
  assert.ok(qaImages, "既有 QA images 模块必须仍可加载");
  assert.equal(typeof qaImages.decodeLocalImageDestination, "function", "旧解码器导出必须保持");
  assert.equal(typeof qaImages.readSafeRasterImage, "function");
  assert.equal(typeof qaImages.trustedQaImageRoots, "function");
});
