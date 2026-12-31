import test from "node:test";
import assert from "node:assert/strict";

/**
 * R4-B4 独立客户端兼容协调模块单元回归（旧生产 1c5972d5 上模块尚不存在 → 先红）：
 * hostId 能力缓存（unknown/supported/legacy，64 项/60s TTL）、按 hostId+agentId 共享 inFlight list 探测、
 * 真老服务端 strict throw / 旧 handler NOT_FOUND 两种降级、supported 后严禁降级、多主机隔离。
 */
async function loadCompat(): Promise<any> {
  const modPath: string = "../../client/chat/chat-image-rpc-compat.ts";
  return await import(modPath) as any;
}

const HASH_A = "0123456789abcdef";
const HASH_B = "fedcba9876543210";
const okImage = (tag: string) => ({ ok: true, mime: "image/png", base64: Buffer.from(tag).toString("base64"), bytes: Buffer.byteLength(tag) });
const NOT_FOUND = { ok: false, code: "NOT_FOUND" };

test("R4-B4-UNIT-1 legacy 直接省略 textHash；unknown 新形态成功/非 NOT_FOUND 业务码确认 supported 且零额外请求", async () => {
  const compat = await loadCompat();
  assert.equal(typeof compat.markHostTextHashSupport, "function");
  assert.equal(typeof compat.resetChatImageRpcCompatForTests, "function");
  assert.equal(typeof compat.readChatMessageImageCompat, "function");
  assert.equal(typeof compat.readChatSessionAssistantImageCompat, "function");
  compat.resetChatImageRpcCompatForTests();

  // Pre-confirmed legacy host: no probe, no textHash sent at all (both RPC shapes).
  compat.markHostTextHashSupport("host-legacy-msg", false);
  const msgCalls: any[] = [];
  const msgResult = await compat.readChatMessageImageCompat({
    hostId: "host-legacy-msg", agentId: "a1", messageId: "m1", index: 2, textHash: HASH_A,
    oldReadRpc: async (input: any) => { msgCalls.push({ ...input }); return okImage("legacy-msg"); },
  });
  assert.equal(msgResult.ok, true);
  assert.deepEqual(msgCalls, [{ agentId: "a1", messageId: "m1", index: 2 }], "legacy 主机必须直接发不带 textHash 的旧形态");

  compat.markHostTextHashSupport("host-legacy-sess", false);
  const sessCalls: any[] = [];
  const sessResult = await compat.readChatSessionAssistantImageCompat({
    hostId: "host-legacy-sess", agentId: "a1", locator: "step-9", index: 1, textHash: HASH_A,
    readRpc: async (input: any) => { sessCalls.push({ ...input }); return okImage("legacy-sess"); },
  });
  assert.equal(sessResult.ok, true);
  assert.deepEqual(sessCalls, [{ agentId: "a1", kind: "assistant", locator: "step-9", index: 1 }]);

  // Unknown host, new server accepts textHash and succeeds: mark supported, exactly one call.
  const newCalls: any[] = [];
  const newResult = await compat.readChatMessageImageCompat({
    hostId: "host-new-ok", agentId: "a1", messageId: "m2", index: 0, textHash: HASH_A,
    oldReadRpc: async (input: any) => { newCalls.push({ ...input }); return okImage("new-ok"); },
  });
  assert.equal(newResult.ok, true);
  assert.equal(newCalls.length, 1);
  assert.equal(newCalls[0].textHash, HASH_A);

  // Non-NOT_FOUND business error also proves the server accepted the new input schema -> supported.
  const bizCalls: any[] = [];
  const bizRead = async (input: any) => {
    bizCalls.push({ ...input });
    return input.messageId === "too-big" ? { ok: false, code: "TOO_LARGE" } : NOT_FOUND;
  };
  const biz = await compat.readChatMessageImageCompat({
    hostId: "host-new-biz", agentId: "a1", messageId: "too-big", index: 0, textHash: HASH_A, oldReadRpc: bizRead,
  });
  assert.deepEqual(biz, { ok: false, code: "TOO_LARGE" });
  assert.equal(bizCalls.length, 1);
  // Once supported, a later NOT_FOUND must never drop textHash (no legacy retry even if listRpc supplied).
  let listCalls = 0;
  const afterBiz = await compat.readChatMessageImageCompat({
    hostId: "host-new-biz", agentId: "a1", messageId: "missing", index: 0, textHash: HASH_A, oldReadRpc: bizRead,
    listRpc: async () => { listCalls += 1; return { ok: true, items: [], truncated: false }; },
  });
  assert.deepEqual(afterBiz, NOT_FOUND);
  assert.equal(bizCalls.length, 2);
  assert.equal(bizCalls[1].textHash, HASH_A, "supported 后 NOT_FOUND 严禁去掉 textHash 重试");
  assert.equal(listCalls, 0, "supported 后 NOT_FOUND 不再探测 list");
});

test("R4-B4-UNIT-2 strict throw 分支：未知主机降级旧形态并记忆 legacy，后续直接省略 textHash；supported 后抛错不降级；旧形态仍抛错抛原异常；AbortError 不降级", async () => {
  const compat = await loadCompat();
  compat.resetChatImageRpcCompatForTests();

  // Branch B message read: old strict server throws on unknown textHash key, legacy form works.
  const msgCalls: any[] = [];
  const msgOldRead = async (input: any) => {
    msgCalls.push({ ...input });
    if ("textHash" in input) throw new Error("Unrecognized key: textHash");
    return okImage(`legacy-${input.messageId}`);
  };
  const firstMsg = await compat.readChatMessageImageCompat({
    hostId: "host-throw-msg", agentId: "a1", messageId: "m1", index: 0, textHash: HASH_A, oldReadRpc: msgOldRead,
  });
  assert.equal(firstMsg.ok, true);
  assert.equal(msgCalls.length, 2);
  assert.equal(msgCalls[0].textHash, HASH_A);
  assert.equal("textHash" in msgCalls[1], false, "throw 后旧形态必须不含 textHash");
  await compat.readChatMessageImageCompat({
    hostId: "host-throw-msg", agentId: "a1", messageId: "m2", index: 1, textHash: HASH_A, oldReadRpc: msgOldRead,
  });
  assert.equal(msgCalls.length, 3, "已确认 legacy 的后续同主机请求直接旧形态，不再先撞 throw");
  assert.deepEqual(msgCalls[2], { agentId: "a1", messageId: "m2", index: 1 });

  // Branch B session/assistant read.
  const sessCalls: any[] = [];
  const sessRead = async (input: any) => {
    sessCalls.push({ ...input });
    if ("textHash" in input) throw new Error("Unrecognized key: textHash");
    return okImage(`sess-legacy-${input.locator}-${input.index}`);
  };
  const firstSess = await compat.readChatSessionAssistantImageCompat({
    hostId: "host-throw-sess", agentId: "a1", locator: "step-4", index: 1, textHash: HASH_B, readRpc: sessRead,
  });
  assert.equal(firstSess.ok, true);
  assert.equal(sessCalls.length, 2);
  assert.equal(sessCalls[0].kind, "assistant");
  assert.equal(sessCalls[0].textHash, HASH_B);
  assert.deepEqual(sessCalls[1], { agentId: "a1", kind: "assistant", locator: "step-4", index: 1 });
  await compat.readChatSessionAssistantImageCompat({
    hostId: "host-throw-sess", agentId: "a1", locator: "step-5", index: 0, textHash: HASH_A, readRpc: sessRead,
  });
  assert.equal(sessCalls.length, 3);
  assert.deepEqual(sessCalls[2], { agentId: "a1", kind: "assistant", locator: "step-5", index: 0 });

  // Already supported host throws: no legacy retry, propagate original error.
  compat.markHostTextHashSupport("host-sup-throw", true);
  const supCalls: any[] = [];
  const supError = new Error("server boom");
  await assert.rejects(
    () => compat.readChatMessageImageCompat({
      hostId: "host-sup-throw", agentId: "a1", messageId: "m1", index: 0, textHash: HASH_A,
      oldReadRpc: async (input: any) => { supCalls.push({ ...input }); throw supError; },
    }),
    (err: any) => err === supError,
  );
  assert.equal(supCalls.length, 1);
  assert.equal(supCalls[0].textHash, HASH_A);

  // Unknown host where both new and legacy forms throw: rethrow the ORIGINAL exception.
  const bothCalls: any[] = [];
  const originalError = new Error("Unrecognized key: textHash");
  const legacyError = new Error("legacy transport failed");
  await assert.rejects(
    () => compat.readChatSessionAssistantImageCompat({
      hostId: "host-both-throw", agentId: "a1", locator: "step-1", index: 0, textHash: HASH_A,
      readRpc: async (input: any) => {
        bothCalls.push({ ...input });
        if ("textHash" in input) throw originalError;
        throw legacyError;
      },
    }),
    (err: any) => err === originalError,
  );
  assert.equal(bothCalls.length, 2);
  assert.equal("textHash" in bothCalls[0], true);
  assert.equal("textHash" in bothCalls[1], false);

  // AbortError must never trigger a legacy retry.
  compat.resetChatImageRpcCompatForTests();
  const abortCalls: any[] = [];
  const abortError = Object.assign(new Error("aborted"), { name: "AbortError" });
  await assert.rejects(
    () => compat.readChatMessageImageCompat({
      hostId: "host-abort", agentId: "a1", messageId: "m1", index: 0, textHash: HASH_A,
      oldReadRpc: async (input: any) => { abortCalls.push({ ...input }); throw abortError; },
    }),
    (err: any) => err === abortError,
  );
  assert.equal(abortCalls.length, 1);
});

test("R4-B4-UNIT-3 NOT_FOUND+list 探测：未知主机旧服务端共享 1 次 list 探测后降级；新服务端任一合法 hash 即 supported 绝不回退；无 assistant/非法/失败不降级", async () => {
  const compat = await loadCompat();
  compat.resetChatImageRpcCompatForTests();

  // 8 concurrent strip thumbnails on an old handler returning NOT_FOUND + legacy-shaped list (all assistants lack textHash).
  const host = "host-probe-old";
  let listCalls = 0;
  const legacyList = {
    ok: true,
    items: [
      { kind: "assistant", messageId: "step-67", index: 0, alt: "旧图", fileName: "old.png", stripIndex: 0 },
      { kind: "assistant", messageId: "other", index: 0, alt: "邻图", fileName: "n.png" },
    ],
    truncated: false,
  };
  const listRpc = async (input: any) => { listCalls += 1; assert.deepEqual(input, { agentId: "a1" }); return legacyList; };
  const probeReadCalls: any[] = [];
  const oldRead = async (input: any) => {
    probeReadCalls.push({ ...input });
    if ("textHash" in input) return NOT_FOUND;
    return okImage(`legacy-${input.index}`);
  };
  const results = await Promise.all(Array.from({ length: 8 }, (_, index) => compat.readChatMessageImageCompat({
    hostId: host, agentId: "a1", messageId: "step-67", index: 0, textHash: HASH_A, oldReadRpc: oldRead, listRpc,
  })));
  for (let index = 0; index < 8; index += 1) {
    assert.equal(results[index].ok, true, `第 ${index} 张缩图应降级读出原图`);
    assert.equal(results[index].base64, Buffer.from("legacy-0").toString("base64"));
  }
  assert.equal(listCalls, 1, "8 张缩略图并发 NOT_FOUND 只能共享 1 次 list 探测（防惊群）");
  assert.equal(probeReadCalls.filter(c => "textHash" in c).length, 8);
  assert.equal(probeReadCalls.filter(c => !("textHash" in c)).length, 8);
  // Subsequent same-host request goes straight to legacy form.
  const before = probeReadCalls.length;
  const next = await compat.readChatMessageImageCompat({
    hostId: host, agentId: "a1", messageId: "step-67", index: 1, textHash: HASH_A, oldReadRpc: oldRead, listRpc,
  });
  assert.equal(next.ok, true);
  assert.equal(probeReadCalls.length, before + 1);
  assert.equal("textHash" in probeReadCalls[before], false);
  assert.equal(listCalls, 1);

  // Same NOT_FOUND + legacy list fallback for session/assistant read.
  let sessListCalls = 0;
  const sessCalls: any[] = [];
  const sessFallback = await compat.readChatSessionAssistantImageCompat({
    hostId: "host-probe-old-sess", agentId: "a1", locator: "step-67", index: 0, textHash: HASH_A,
    readRpc: async (input: any) => { sessCalls.push({ ...input }); return "textHash" in input ? NOT_FOUND : okImage("sess-legacy"); },
    listRpc: async () => { sessListCalls += 1; return legacyList; },
  });
  assert.equal(sessFallback.ok, true);
  assert.equal(sessFallback.base64, Buffer.from("sess-legacy").toString("base64"));
  assert.equal(sessListCalls, 1);
  assert.equal(sessCalls.length, 2);
  assert.equal("textHash" in sessCalls[0], true);
  assert.equal("textHash" in sessCalls[1], false);

  // New server: list contains at least one assistant item with a valid textHash -> supported, NEVER retry/fallback on NOT_FOUND.
  const newHost = "host-probe-new";
  let newListCalls = 0;
  const newReadCalls: any[] = [];
  const newRead = async (input: any) => {
    newReadCalls.push({ ...input });
    return "textHash" in input ? NOT_FOUND : okImage("LEGACY-MUST-NOT-BE-USED");
  };
  const newList = async () => {
    newListCalls += 1;
    return {
      ok: true,
      items: [
        { kind: "assistant", messageId: "step-67", index: 0, alt: "旧项无 hash", fileName: "old.png" },
        { kind: "assistant", messageId: "step-67", index: 1, alt: "新项有 hash", fileName: "new.png", textHash: HASH_B },
      ],
      truncated: false,
    };
  };
  const denied = await compat.readChatMessageImageCompat({
    hostId: newHost, agentId: "a1", messageId: "step-67", index: 0, textHash: HASH_A, oldReadRpc: newRead, listRpc: newList,
  });
  assert.deepEqual(denied, NOT_FOUND, "新服务端错 hash/碰撞 NOT_FOUND 必须原样 fail-closed");
  assert.equal(newReadCalls.length, 1);
  assert.equal("textHash" in newReadCalls[0], true);
  assert.equal(newListCalls, 1);
  const denied2 = await compat.readChatMessageImageCompat({
    hostId: newHost, agentId: "a1", messageId: "step-67", index: 1, textHash: HASH_B, oldReadRpc: newRead, listRpc: newList,
  });
  assert.deepEqual(denied2, NOT_FOUND);
  assert.equal(newReadCalls.length, 2, "supported 后仍只发新形态，绝不发送不带头旧形态");
  assert.equal(newListCalls, 1, "确认 supported 后不再重复 list 探测");
  assert.equal(newReadCalls.every(c => "textHash" in c), true);

  // Other cases: no assistant items / invalid textHash only / list failure -> unknown, no downgrade.
  for (const [tag, listImpl] of [
    ["empty", async () => ({ ok: true, items: [], truncated: false })],
    ["user-only", async () => ({ ok: true, items: [{ kind: "user", messageId: "u1", imageId: "i", index: 0, alt: "用户图" }], truncated: false })],
    ["invalid-hash", async () => ({ ok: true, items: [{ kind: "assistant", messageId: "m", index: 0, alt: "x", fileName: "x.png", textHash: "INVALID_HASH" }], truncated: false })],
    ["mixed-invalid-and-absent", async () => ({ ok: true, items: [{ kind: "assistant", messageId: "m", index: 0, alt: "x", fileName: "x.png", textHash: "short" }, { kind: "assistant", messageId: "m", index: 1, alt: "y", fileName: "y.png" }], truncated: false })],
    ["throw", async () => { throw new Error("list down"); }],
    ["not-ok", async () => NOT_FOUND],
  ] as Array<[string, () => Promise<any>]>) {
    const calls: any[] = [];
    const result = await compat.readChatMessageImageCompat({
      hostId: `host-probe-${tag}`, agentId: "a1", messageId: "m", index: 0, textHash: HASH_A,
      oldReadRpc: async (input: any) => { calls.push({ ...input }); return "textHash" in input ? NOT_FOUND : okImage("BAD-FALLBACK"); },
      listRpc: listImpl,
    });
    assert.deepEqual(result, NOT_FOUND, `${tag}: 探测未确认旧服务端绝不降级`);
    assert.equal(calls.length, 1, `${tag}: 只允许一次新形态尝试`);
    assert.equal("textHash" in calls[0], true);
  }
  // Unknown without listRpc -> no fallback.
  const noListCalls: any[] = [];
  const noList = await compat.readChatMessageImageCompat({
    hostId: "host-no-list", agentId: "a1", messageId: "m", index: 0, textHash: HASH_A,
    oldReadRpc: async (input: any) => { noListCalls.push({ ...input }); return "textHash" in input ? NOT_FOUND : okImage("BAD"); },
  });
  assert.deepEqual(noList, NOT_FOUND);
  assert.equal(noListCalls.length, 1);
});

test("R4-B4-UNIT-4 多主机能力隔离、空 textHash 直发旧形态、60s TTL 过期与 64 项有界缓存", async () => {
  const compat = await loadCompat();
  compat.resetChatImageRpcCompatForTests();

  // host-old learns legacy via strict throw; host-new stays unknown and sends textHash normally.
  const oldCalls: any[] = [];
  const newCalls: any[] = [];
  const oldRead = async (input: any) => {
    oldCalls.push({ ...input });
    if ("textHash" in input) throw new Error("Unrecognized key: textHash");
    return okImage("old-host");
  };
  const newRead = async (input: any) => { newCalls.push({ ...input }); return okImage("new-host"); };
  assert.equal((await compat.readChatMessageImageCompat({ hostId: "host-old", agentId: "a1", messageId: "m", index: 0, textHash: HASH_A, oldReadRpc: oldRead })).ok, true);
  assert.equal((await compat.readChatMessageImageCompat({ hostId: "host-new", agentId: "a1", messageId: "m", index: 0, textHash: HASH_A, oldReadRpc: newRead })).ok, true);
  assert.equal((await compat.readChatMessageImageCompat({ hostId: "host-old", agentId: "a1", messageId: "m", index: 1, textHash: HASH_B, oldReadRpc: oldRead })).ok, true);
  assert.equal((await compat.readChatMessageImageCompat({ hostId: "host-new", agentId: "a1", messageId: "m", index: 1, textHash: HASH_B, oldReadRpc: newRead })).ok, true);
  assert.equal(newCalls.every(c => "textHash" in c), true, "host-old 降级不得影响 host-new 继续携带 textHash");
  assert.equal(newCalls.map(c => c.index).join(","), "0,1");
  assert.equal(oldCalls[oldCalls.length - 1].index, 1);
  assert.equal("textHash" in oldCalls[oldCalls.length - 1], false);

  // Empty/undefined textHash always sends legacy shape immediately even on unknown host.
  const emptyCalls: any[] = [];
  await compat.readChatMessageImageCompat({
    hostId: "host-empty-hash", agentId: "a1", messageId: "m", index: 0, textHash: "",
    oldReadRpc: async (input: any) => { emptyCalls.push({ ...input }); return okImage("empty"); },
  });
  assert.deepEqual(emptyCalls, [{ agentId: "a1", messageId: "m", index: 0 }]);

  // TTL 60s: supported state expires -> unknown; a NOT_FOUND + legacy list probe may then downgrade.
  const realNow = Date.now;
  let fakeNow = 1_000_000;
  try {
    Date.now = () => fakeNow;
    compat.resetChatImageRpcCompatForTests();
    compat.markHostTextHashSupport("host-ttl", true);
    const ttlCalls: any[] = [];
    let ttlListCalls = 0;
    const ttlRead = async (input: any) => { ttlCalls.push({ ...input }); return "textHash" in input ? NOT_FOUND : okImage("ttl-legacy"); };
    const ttlList = async () => { ttlListCalls += 1; return { ok: true, items: [{ kind: "assistant", messageId: "m", index: 0, alt: "x", fileName: "x.png" }], truncated: false }; };
    const beforeExpiry = await compat.readChatMessageImageCompat({ hostId: "host-ttl", agentId: "a1", messageId: "m", index: 0, textHash: HASH_A, oldReadRpc: ttlRead, listRpc: ttlList });
    assert.deepEqual(beforeExpiry, NOT_FOUND);
    assert.equal(ttlCalls.length, 1);
    assert.equal("textHash" in ttlCalls[0], true);
    assert.equal(ttlListCalls, 0, "60s 内 confirmed supported 不允许探测/回退");
    fakeNow += 60_001;
    const afterExpiry = await compat.readChatMessageImageCompat({ hostId: "host-ttl", agentId: "a1", messageId: "m", index: 0, textHash: HASH_A, oldReadRpc: ttlRead, listRpc: ttlList });
    assert.equal(afterExpiry.ok, true);
    assert.equal(afterExpiry.base64, Buffer.from("ttl-legacy").toString("base64"));
    assert.equal(ttlListCalls, 1);
    assert.equal(ttlCalls.length, 3);
  } finally {
    Date.now = realNow;
  }

  // Bounded host cache 64 entries: oldest entry evicted, newest entries stay supported.
  compat.resetChatImageRpcCompatForTests();
  for (let i = 0; i < 70; i += 1) compat.markHostTextHashSupport(`host-cap-${i}`, true);
  const capCalls: any[] = [];
  let capListCalls = 0;
  const capRead = async (input: any) => { capCalls.push({ ...input }); return "textHash" in input ? NOT_FOUND : okImage("evicted-fallback"); };
  const capList = async () => { capListCalls += 1; return { ok: true, items: [{ kind: "assistant", messageId: "m", index: 0, alt: "x", fileName: "x.png" }], truncated: false }; };
  const evicted = await compat.readChatMessageImageCompat({ hostId: "host-cap-0", agentId: "a1", messageId: "m", index: 0, textHash: HASH_A, oldReadRpc: capRead, listRpc: capList });
  assert.equal(evicted.ok, true, "第 1 项超过 64 上限应被淘汰为 unknown，才允许经 list 确认后降级");
  assert.equal(capListCalls, 1);
  const kept = await compat.readChatMessageImageCompat({ hostId: "host-cap-69", agentId: "a1", messageId: "m", index: 0, textHash: HASH_A, oldReadRpc: capRead, listRpc: capList });
  assert.deepEqual(kept, NOT_FOUND, "最新项应保留在 64 项缓存内仍为 supported");
  assert.equal(capListCalls, 1);
});
