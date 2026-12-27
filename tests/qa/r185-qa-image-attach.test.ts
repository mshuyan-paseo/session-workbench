import { test } from "node:test";
import assert from "node:assert/strict";
import {
  QA_IMAGE_ACCEPT,
  QA_IMAGE_FRAME_ERROR_CODES,
  QA_IMAGE_FRAME_VERSION,
  QA_IMAGE_MAX_COUNT,
  QA_IMAGE_MAX_JSON_BYTES,
  QA_IMAGE_MAX_SOURCE_FILE_BYTES,
  QA_IMAGE_MAX_TOTAL_JSON_BYTES,
  QA_IMAGE_MESSAGES,
  QA_IMAGE_MIME_TYPES,
  addQaImageItem,
  addQaImageItems,
  clearQaImageItems,
  inferQaImageMimeFromFileName,
  isCanonicalQaImageBase64,
  normalizeQaImageMime,
  parseQaImageFrameMessage,
  qaImageFrameErrorNotice,
  qaImageJsonBytes,
  qaImagePayloadBytes,
  qaImageTotalJsonBytes,
  removeQaImageItem,
  sanitizeQaImageFileName,
  sniffQaImageMimeFromBase64,
  toHostImages,
  type QaImageInput,
  type QaImageItem,
} from "../../shared/qa-images.ts";
import {
  QA_IMAGE_MOBILE_JPEG_QUALITIES,
  QA_IMAGE_MOBILE_MAX_EDGE,
  QA_IMAGE_MOBILE_MIN_EDGE,
  buildQaImagePickerHtml,
} from "../../client/qa/image-attach/mobile-picker-html.ts";

const b64 = (value: string | Uint8Array): string => Buffer.from(value).toString("base64");
const textBytes = (value: string): number => Buffer.byteLength(value, "utf8");

/** Valid canonical base64 with unique decoded bytes, used only for pure-model tests. */
function fakeImage(n: number): QaImageInput {
  return {
    data: Buffer.from(`fake-image-bytes-${n}`).toString("base64"),
    mimeType: "image/png",
    fileName: `shot-${n}.png`,
  };
}

function makeItem(data: string, id: string, mimeType = "image/png", fileName = "x.png"): QaImageItem {
  return {
    id,
    fileName,
    mimeType: mimeType as QaImageItem["mimeType"],
    data,
    byteLength: Math.floor(data.length / 4) * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0),
    jsonBytes: qaImageJsonBytes(data, mimeType),
  };
}

test("R185 纯逻辑：类型白名单只接受 png/jpeg/webp/gif，jpg 别名归一到 jpeg", () => {
  assert.deepEqual([...QA_IMAGE_MIME_TYPES], ["image/png", "image/jpeg", "image/webp", "image/gif"]);
  assert.equal(QA_IMAGE_ACCEPT, "image/png,image/jpeg,image/webp,image/gif");
  assert.equal(normalizeQaImageMime("image/png"), "image/png");
  assert.equal(normalizeQaImageMime(" IMAGE/JPEG ; charset=binary"), "image/jpeg");
  assert.equal(normalizeQaImageMime("image/jpg"), "image/jpeg");
  assert.equal(normalizeQaImageMime("image/webp"), "image/webp");
  assert.equal(normalizeQaImageMime("image/gif"), "image/gif");
  for (const rejected of ["image/svg+xml", "image/bmp", "image/tiff", "image/heic", "text/html", "application/pdf", "", null, undefined, 42]) {
    assert.equal(normalizeQaImageMime(rejected as any), null, `必须拒绝 ${String(rejected)}`);
  }
  assert.equal(inferQaImageMimeFromFileName("a/b/c.PNG"), "image/png");
  assert.equal(inferQaImageMimeFromFileName("photo.JPeG"), "image/jpeg");
  assert.equal(inferQaImageMimeFromFileName("picture.webp"), "image/webp");
  assert.equal(inferQaImageMimeFromFileName("anim.gif"), "image/gif");
  assert.equal(inferQaImageMimeFromFileName("notes.txt"), null);
  assert.equal(inferQaImageMimeFromFileName("lib.svg"), null);
});

test("R185 纯逻辑：base64 必须是纯规范 base64，data URL/空白/URL-safe 字符一律拒绝", () => {
  assert.equal(isCanonicalQaImageBase64("AAAA"), true);
  assert.equal(isCanonicalQaImageBase64("iVBORw0KGgo="), true);
  assert.equal(isCanonicalQaImageBase64("data:image/png;base64,AAAA"), false);
  assert.equal(isCanonicalQaImageBase64("AAAA\n"), false);
  assert.equal(isCanonicalQaImageBase64("AAA"), false);
  assert.equal(isCanonicalQaImageBase64("A==="), false);
  assert.equal(isCanonicalQaImageBase64("AA=A"), false);
  assert.equal(isCanonicalQaImageBase64("AA-A"), false);
  assert.equal(isCanonicalQaImageBase64("AA_A"), false);
  assert.equal(isCanonicalQaImageBase64(""), false);
  assert.equal(isCanonicalQaImageBase64(null as any), false);
});

test("R185 纯逻辑：单张 base64 JSON 预算恰为 2.5 MiB，边界内接收、越界拒绝", () => {
  assert.equal(QA_IMAGE_MAX_JSON_BYTES, Math.floor(2.5 * 1024 * 1024));
  const overhead = textBytes(JSON.stringify({ data: "", mimeType: "image/jpeg" }));
  assert.equal(qaImageJsonBytes("", "image/jpeg"), overhead);
  assert.equal(qaImagePayloadBytes("AAAA", "image/jpeg"), 4 + overhead);

  const maxDataChars = Math.floor((QA_IMAGE_MAX_JSON_BYTES - overhead) / 4) * 4;
  const atLimit = "A".repeat(maxDataChars);
  assert.equal(qaImageJsonBytes(atLimit, "image/jpeg"), maxDataChars + overhead);
  assert.ok(qaImageJsonBytes(atLimit, "image/jpeg") <= QA_IMAGE_MAX_JSON_BYTES);
  const accepted = addQaImageItem([], { data: atLimit, mimeType: "image/jpeg", fileName: "edge.jpg" }, "edge");
  assert.equal(accepted.rejection, null);
  assert.equal(accepted.item?.jsonBytes, maxDataChars + overhead);

  const overLimit = "A".repeat(maxDataChars + 4);
  assert.ok(qaImageJsonBytes(overLimit, "image/jpeg") > QA_IMAGE_MAX_JSON_BYTES);
  const rejected = addQaImageItem([], { data: overLimit, mimeType: "image/jpeg", fileName: "big.jpg" }, "big");
  assert.equal(rejected.item, null);
  assert.equal(rejected.rejection?.code, "too_large");
  assert.equal(rejected.rejection?.message, QA_IMAGE_MESSAGES.tooLarge);
  assert.deepEqual(rejected.items, []);
});

test("R185 纯逻辑：增删清空不可变，fileName 去路径/控制字符/限制长度，派生字节数正确", () => {
  const input: QaImageInput = {
    data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64"),
    mimeType: "image/png",
    fileName: "  C:\\Users\\alice\\Pictures\\截图\u0007\u0000.png  ",
  };
  const first = addQaImageItem([], input, "id-1");
  assert.equal(first.rejection, null);
  const item = first.item!;
  assert.equal(item.id, "id-1");
  assert.equal(item.mimeType, "image/png");
  assert.equal(item.fileName, "截图.png");
  assert.equal(item.byteLength, 8);
  assert.equal(item.jsonBytes, qaImageJsonBytes(input.data, "image/png"));
  assert.equal(first.items.length, 1);
  assert.deepEqual([], [], "原数组不应被原地修改");

  const empty: QaImageItem[] = [];
  const added = addQaImageItem(empty, input, "id-1");
  assert.equal(empty.length, 0);
  assert.notEqual(added.items, empty);
  const second = addQaImageItem(added.items, fakeImage(2), "id-2");
  assert.equal(second.items.length, 2);
  assert.equal(added.items.length, 1, "旧快照不应被修改");
  const removed = removeQaImageItem(second.items, "id-1");
  assert.deepEqual(removed.map((it) => it.id), ["id-2"]);
  assert.equal(second.items.length, 2);
  assert.deepEqual(removeQaImageItem(second.items, "missing").map((it) => it.id), ["id-1", "id-2"]);
  assert.deepEqual(clearQaImageItems(), []);
  assert.equal(clearQaImageItems(second.items).length, 0);

  assert.equal(sanitizeQaImageFileName("../../etc/passwd"), "passwd");
  assert.equal(sanitizeQaImageFileName("C:\\a\\b\\photo.jpg"), "photo.jpg");
  assert.equal(sanitizeQaImageFileName(""), "图片");
  assert.equal(sanitizeQaImageFileName("   "), "图片");
  assert.equal(sanitizeQaImageFileName(".."), "图片");
  assert.equal(sanitizeQaImageFileName("x".repeat(200)).length, 80);
  assert.equal(sanitizeQaImageFileName("a\u0000b\nc.png"), "abc.png");
  assert.equal(addQaImageItem([], { data: "AAAA", mimeType: "image/png" }, "f").item?.fileName, "图片");
});

test("R185 纯逻辑：内容去重（忽略文件名与声明 MIME 差异）并给出简短中文提示", () => {
  const first = addQaImageItem([], fakeImage(1), "a");
  const sameBytes: QaImageInput = { data: first.item!.data, mimeType: "image/jpeg", fileName: "renamed.jpg" };
  const duplicate = addQaImageItem(first.items, sameBytes, "b");
  assert.equal(duplicate.item, null);
  assert.equal(duplicate.rejection?.code, "duplicate");
  assert.equal(duplicate.rejection?.message, QA_IMAGE_MESSAGES.duplicate);
  assert.equal(duplicate.items.length, 1);
  assert.equal(duplicate.items[0]!.id, "a");

  const batch = addQaImageItems([], [fakeImage(1), fakeImage(1), fakeImage(2)]);
  assert.equal(batch.items.length, 2);
  assert.deepEqual(batch.added.map((it) => it.id), [batch.items[0]!.id, batch.items[1]!.id]);
  assert.deepEqual(batch.rejected.map((r) => r.code), ["duplicate"]);
  assert.equal(batch.notice?.text, QA_IMAGE_MESSAGES.duplicate);
  assert.equal(batch.notice?.tone, "info");
});

test("R185 纯逻辑：批量部分接收，非法/不支持/重复均不拖累好图，提示不含图片原文", () => {
  const good = fakeImage(7);
  const result = addQaImageItems([], [
    good,
    { data: "data:image/png;base64,AAAA", mimeType: "image/png", fileName: "data-url.png" },
    { data: "AAAA", mimeType: "image/svg+xml", fileName: "x.svg" },
    { ...good, fileName: "again.png" },
  ]);
  assert.equal(result.items.length, 1);
  assert.equal(result.added.length, 1);
  assert.deepEqual(result.rejected.map((r) => r.code), ["invalid_data", "unsupported_type", "duplicate"]);
  for (const rejection of result.rejected) {
    assert.ok(rejection.message.length > 0 && rejection.message.length <= 60, "提示必须简短中文");
    assert.equal(/[\u0000-\u001f]/.test(rejection.message), false);
    assert.equal(rejection.message.includes(good.data), false);
    assert.equal(rejection.message.includes(good.data.slice(0, 12)), false);
  }
  assert.deepEqual(result.rejected.map((r) => r.fileName), ["data-url.png", "x.svg", "again.png"]);
  assert.ok(result.notice);
  assert.equal(result.notice!.tone, "error");
  assert.ok(result.notice!.text.includes(QA_IMAGE_MESSAGES.invalidData));
  assert.ok(result.notice!.text.includes(QA_IMAGE_MESSAGES.unsupportedType));
  assert.ok(result.notice!.text.includes(QA_IMAGE_MESSAGES.duplicate));
  assert.equal(result.notice!.text.includes(good.data), false);

  const onlyBad = addQaImageItems([], [
    { data: "AAAA", mimeType: "image/bmp", fileName: "a.bmp" },
    { data: "AAAA", mimeType: "image/bmp", fileName: "b.bmp" },
  ]);
  assert.equal(onlyBad.items.length, 0);
  assert.equal(onlyBad.notice?.text, QA_IMAGE_MESSAGES.unsupportedType, "相同提示只出现一次");
});

test("R185 纯逻辑：数量上限收紧为 10 张适配手机中继，第 11 张明确拒绝，仍远低于宿主 MAX_IMAGES_PER_PROMPT=100", () => {
  assert.equal(QA_IMAGE_MAX_COUNT, 10);
  let items: readonly QaImageItem[] = [];
  for (let i = 0; i < QA_IMAGE_MAX_COUNT; i += 1) {
    const result = addQaImageItem(items, fakeImage(i), `id-${i}`);
    assert.equal(result.rejection, null, `第 ${i + 1} 张应接收`);
    items = result.items;
  }
  assert.equal(items.length, 10);
  const overflow = addQaImageItem(items, fakeImage(1000), "overflow");
  assert.equal(overflow.item, null);
  assert.equal(overflow.rejection?.code, "max_count");
  assert.equal(overflow.rejection?.message, QA_IMAGE_MESSAGES.maxCount);
  assert.equal(overflow.rejection?.message, "最多添加 10 张图片");
  assert.equal(overflow.items.length, 10);
  assert.equal(overflow.items, items, "拒绝时保持原数组引用");
  assert.ok(QA_IMAGE_MAX_COUNT <= 10, "手机中继单次发送不得超过 10 张");
});

test("R185 纯逻辑：总量上限收紧为 12 MiB，按序列化 JSON 字节累加，避免手机中继超时或爆内存", () => {
  assert.equal(QA_IMAGE_MAX_TOTAL_JSON_BYTES, 12 * 1024 * 1024);
  assert.ok(QA_IMAGE_MAX_TOTAL_JSON_BYTES < 100 * 1024 * 1024, "必须小于宿主 WebSocket maxPayload=100 MiB");
  assert.ok(QA_IMAGE_MAX_TOTAL_JSON_BYTES <= 12 * 1024 * 1024, "手机中继总序列化上限不得超过 12 MiB");
  assert.ok(QA_IMAGE_MAX_JSON_BYTES < 4 * 1024 * 1024, "单张必须小于 HtmlFrame 4 MiB 消息上限");
  assert.ok(QA_IMAGE_MAX_SOURCE_FILE_BYTES < 48 * 1024 * 1024, "手机原始文件预检应早于宿主 64 MiB base64 源上限");

  const overhead = textBytes(JSON.stringify({ data: "", mimeType: "image/png" }));
  const maxDataChars = Math.floor((QA_IMAGE_MAX_JSON_BYTES - overhead) / 4) * 4;
  const makeNearMax = (suffix: Uint8Array): string => "A".repeat(maxDataChars - 4) + Buffer.from(suffix).toString("base64");
  let items: readonly QaImageItem[] = [];
  const perImageBytes = maxDataChars + overhead;
  const howManyFit = Math.floor(QA_IMAGE_MAX_TOTAL_JSON_BYTES / perImageBytes);
  assert.equal(howManyFit, 4, "12 MiB / 单张≈2.5 MiB 只能容纳 4 张满额图");
  for (let i = 0; i < howManyFit; i += 1) {
    const data = makeNearMax(new Uint8Array([i + 1, i + 2, i + 3]));
    const result = addQaImageItem(items, { data, mimeType: "image/png", fileName: `near-${i}.png` }, `near-${i}`);
    assert.equal(result.rejection, null, `第 ${i + 1} 张满额图应接收`);
    items = result.items;
  }
  assert.equal(qaImageTotalJsonBytes(items), howManyFit * perImageBytes);
  assert.ok(qaImageTotalJsonBytes(items) <= QA_IMAGE_MAX_TOTAL_JSON_BYTES);

  const overflow = addQaImageItem(items, { data: makeNearMax(new Uint8Array([90, 91, 92])), mimeType: "image/png", fileName: "one-too-many.png" }, "overflow");
  assert.equal(overflow.item, null);
  assert.equal(overflow.rejection?.code, "total_too_large");
  assert.equal(overflow.rejection?.message, QA_IMAGE_MESSAGES.totalTooLarge);
  assert.equal(overflow.items.length, items.length);
  assert.ok(qaImageTotalJsonBytes(items) + qaImageJsonBytes(makeNearMax(new Uint8Array([90, 91, 92])), "image/png") > QA_IMAGE_MAX_TOTAL_JSON_BYTES);

  // 小图仍可放入剩余额度；额度不足是在追加时判断，不会淘汰已有条目。
  const small = addQaImageItem(items, fakeImage(1), "small");
  assert.equal(small.rejection, null);
  assert.equal(small.items.length, howManyFit + 1);
  assert.equal(small.items[0]!.id, "near-0");
  assert.ok(qaImageTotalJsonBytes(small.items) <= QA_IMAGE_MAX_TOTAL_JSON_BYTES);

  const atTotal = addQaImageItem([
    makeItem("AAAA", "a", "image/png"),
    { ...makeItem("AAAB", "b", "image/png"), jsonBytes: QA_IMAGE_MAX_TOTAL_JSON_BYTES - qaImageJsonBytes("AAAA", "image/png") },
  ], { data: "AAAC", mimeType: "image/png" }, "c");
  assert.equal(atTotal.rejection?.code, "total_too_large");
});

test("R185 纯逻辑：toHostImages 只产出宿主 images 的 data/mimeType，不含文件名/ID/元数据，且每次为新数组", () => {
  const items = addQaImageItems([], [fakeImage(1), fakeImage(2)]).items;
  const host = toHostImages(items);
  assert.equal(host.length, 2);
  for (const [index, payload] of host.entries()) {
    assert.deepEqual(Object.keys(payload).sort(), ["data", "mimeType"]);
    assert.equal(payload.data, items[index]!.data);
    assert.equal(payload.mimeType, items[index]!.mimeType);
    assert.equal(isCanonicalQaImageBase64(payload.data), true);
  }
  assert.notEqual(host, items);
  host[0]!.data = "mutated";
  assert.notEqual(items[0]!.data, "mutated");
  assert.deepEqual(toHostImages([]), []);
  assert.deepEqual(toHostImages(clearQaImageItems(items)), []);
  // SendMessageOptions["images"] 的结构兼容：只有 data + mimeType。
  const typed: Array<{ data: string; mimeType: string }> = toHostImages(items);
  assert.equal(typed.length, 2);
});

test("R185 纯逻辑：魔数嗅探只认 PNG/JPEG/GIF/WebP（用于桌面校验损坏/伪装文件）", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const gif = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1");
  const gif87 = Buffer.from("GIF87a\x01\x00\x01\x00", "latin1");
  const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x1a, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(8)]);
  assert.equal(sniffQaImageMimeFromBase64(b64(png)), "image/png");
  assert.equal(sniffQaImageMimeFromBase64(b64(jpeg)), "image/jpeg");
  assert.equal(sniffQaImageMimeFromBase64(b64(gif)), "image/gif");
  assert.equal(sniffQaImageMimeFromBase64(b64(gif87)), "image/gif");
  assert.equal(sniffQaImageMimeFromBase64(b64(webp)), "image/webp");
  assert.equal(sniffQaImageMimeFromBase64(b64("<svg xmlns='http://www.w3.org/2000/svg'></svg>")), null);
  assert.equal(sniffQaImageMimeFromBase64(b64("not an image at all")), null);
  assert.equal(sniffQaImageMimeFromBase64(b64(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVE")]))), null);
  assert.equal(sniffQaImageMimeFromBase64("data:image/png;base64,iVBORw0KGgo="), null);
});

test("R185 帧协议：校验版本/来源 token/字段白名单/结构/类型/纯 base64/整条消息 <= 2.5 MiB", () => {
  const token = "frame_token_0123456789";
  const data = b64(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const good = { v: QA_IMAGE_FRAME_VERSION, token, type: "image", name: "C:\\pic\\图.png", mimeType: "image/png", data };
  const parsed = parseQaImageFrameMessage(good, token);
  assert.equal(parsed.kind, "image");
  if (parsed.kind === "image") {
    assert.deepEqual(parsed.input, { data, mimeType: "image/png", fileName: "图.png" });
  }
  assert.equal(parseQaImageFrameMessage({ ...good, token: "another-frame" }, token).kind, "ignore");
  assert.equal(parseQaImageFrameMessage({ ...good, token: undefined }, token).kind, "ignore");
  assert.equal(parseQaImageFrameMessage({}, token).kind, "ignore", "没有本次挂载 token 的消息一律不处理");
  assert.equal(parseQaImageFrameMessage({ token, v: 2, type: "start", total: 1 }, token).kind, "invalid");
  assert.equal(parseQaImageFrameMessage({ v: 1, token, type: "start", total: 2 }, token).kind, "start");
  assert.equal(parseQaImageFrameMessage({ v: 1, token, type: "cancel" }, token).kind, "cancel");
  for (const code of QA_IMAGE_FRAME_ERROR_CODES) {
    assert.deepEqual(parseQaImageFrameMessage({ v: 1, token, type: "error", code }, token), { kind: "error", code });
    assert.ok(qaImageFrameErrorNotice(code).length > 0);
  }
  const invalidShape: unknown[] = [
    null, undefined, "text", 42, [],
    { ...good, v: "1" },
    { ...good, type: "unknown" },
    { ...good, extra: true },
    { ...good, mimeType: "image/svg+xml" },
    { ...good, mimeType: "image/jpg" },
    { ...good, data: `data:image/png;base64,${data}` },
    { ...good, data: "not base64!" },
    { ...good, data: "" },
    { ...good, name: 42 },
    { v: 1, token, type: "start", total: 0 },
    { v: 1, token, type: "start", total: 1.5 },
    { v: 1, token, type: "start", total: 1, extra: 1 },
    { v: 1, token, type: "cancel", extra: 1 },
    { v: 1, token, type: "error", code: "nope" },
    { v: 1, token, type: "error", code: "too_large", extra: 1 },
    { v: 1, token, type: "error" },
  ];
  for (const value of invalidShape) {
    assert.equal(parseQaImageFrameMessage(value, token).kind, "invalid", `应拒绝：${JSON.stringify(value)?.slice(0, 120)}`);
  }

  // 整条消息（含 token/name/信封）不得超过 2.5 MiB；单看 data 未超也同样拒绝。
  const overhead = textBytes(JSON.stringify({ ...good, data: "" }));
  const maxDataChars = Math.floor((QA_IMAGE_MAX_JSON_BYTES - overhead) / 4) * 4;
  const atLimit = { ...good, data: "A".repeat(maxDataChars) };
  assert.ok(textBytes(JSON.stringify(atLimit)) <= QA_IMAGE_MAX_JSON_BYTES);
  assert.equal(parseQaImageFrameMessage(atLimit, token).kind, "image");
  const tooBig = { ...good, data: "A".repeat(maxDataChars + 4) };
  assert.ok(textBytes(JSON.stringify(tooBig)) > QA_IMAGE_MAX_JSON_BYTES);
  assert.equal(parseQaImageFrameMessage(tooBig, token).kind, "invalid");
  const polyglot = { ...good, data: "A".repeat(QA_IMAGE_MAX_JSON_BYTES + 100) };
  assert.equal(parseQaImageFrameMessage(polyglot, token).kind, "invalid");
});

test("R185 + v0.8.12 手机帧 HTML：label + input[type=file][multiple]，24px 细线图标 / 40px 热区（surface0 底非 accent），主题色注入且脚本可编译", () => {
  const token = "abc123_TOKEN-xyz";
  const html = buildQaImagePickerHtml({
    token,
    colors: { background: "rgb(12, 34, 56)", foreground: "rgb(240, 241, 242)", matte: "rgb(9, 8, 7)" },
  });
  assert.match(html, /<label[^>]*class="qa-pick"/);
  assert.match(html, /<input[^>]*type="file"/);
  assert.match(html, /<input[^>]*multiple/);
  assert.match(html, new RegExp(`accept="${QA_IMAGE_ACCEPT.replace(/\//g, "\\/")}"`));
  assert.match(html, /aria-label="添加图片"/);
  assert.match(html, /width:40px;height:40px/);
  assert.match(html, /svg\{width:24px;height:24px/);
  assert.ok(html.includes("rgb(12, 34, 56)"));
  assert.ok(html.includes("rgb(240, 241, 242)"));
  assert.ok(html.includes("rgb(9, 8, 7)"));
  assert.equal(html.includes("#fff"), false);
  assert.equal(html.includes("#ffffff"), false);
  assert.ok(html.includes(`"token":${JSON.stringify(token)}`));

  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  const script = scripts[0]![1]!;
  assert.doesNotThrow(() => new Function(script), "帧内脚本必须是语法合法的纯 JS");
  for (const needle of [
    "canvas", "toDataURL", "drawImage", "URL.createObjectURL", "URL.revokeObjectURL",
    "window.parent.postMessage", "image/jpeg", "image/png", "createObjectURL", "naturalWidth",
    "decode_failed", "too_large", "unsupported", "read_failed", "max_count", "cancel", "start",
    String(QA_IMAGE_MAX_JSON_BYTES), String(QA_IMAGE_MAX_SOURCE_FILE_BYTES), String(QA_IMAGE_MAX_COUNT),
    String(QA_IMAGE_MOBILE_MAX_EDGE), String(QA_IMAGE_MOBILE_MIN_EDGE),
  ]) {
    assert.ok(script.includes(needle), `帧脚本缺少 ${needle}`);
  }
  assert.ok(script.includes(JSON.stringify([...QA_IMAGE_MIME_TYPES])));
  assert.ok(QA_IMAGE_MOBILE_JPEG_QUALITIES.every((q) => q > 0 && q < 1 && script.includes(String(q))));
  assert.ok(QA_IMAGE_MOBILE_MAX_EDGE <= 2000, "手机限边上限须不超过宿主 MAX_IMAGE_DIMENSION=2000");
  assert.ok(QA_IMAGE_MOBILE_MIN_EDGE >= 320, "迭代缩小不得低于宿主/产品可用清晰度");
  assert.equal(/<\/script/i.test(script), false);
  assert.equal(/console\.(log|info|warn|error|debug)/.test(script), false, "帧脚本不得记录图片原文");

  assert.throws(() => buildQaImagePickerHtml({ token: "bad token\"", colors: { background: "#000", foreground: "#fff", matte: "#000" } }));
  assert.throws(() => buildQaImagePickerHtml({ token, colors: { background: "red;}</style><script>alert(1)</script>", foreground: "#fff", matte: "#000" } }));
});
