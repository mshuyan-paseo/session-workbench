import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChatMessageImageHandler } from "../../server/chat/image-strip.ts";
import { withPages } from "../goal/helpers/timeline-pages.ts";

const PNG = Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
const bytes = (tag: string) => Buffer.concat([PNG, Buffer.from(tag, "utf8")]);

test("R1-O-01 同消息8图并发合并为一次 timeline.refetch，30秒内命中文本缓存、过期重取且绝不缓存图片字节", async () => {
  const root = mkdtempSync(join(tmpdir(), "sw-r208-r1-cache-"));
  try {
    const cwd = join(root, "project"); const home = join(root, "home"); mkdirSync(cwd); mkdirSync(home);
    const names = Array.from({ length: 8 }, (_, i) => `cache-${i}.png`);
    for (const [i, name] of names.entries()) writeFileSync(join(cwd, name), bytes(`v1:${i}`));
    const base = cwd.replace(/\\/g, "/");
    const text = names.map((name, i) => `![图${i}](${base}/${name})`).join("\n\n");
    let now = 1_000_000;
    let refetches = 0; let refreshCalls = 0; let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => { releaseGate = resolve; });
    let nextText: string | null = null;
    const api = { agents: { ref: (id: string) => ({
      refresh: async () => { refreshCalls += 1; return { agent: { id, cwd } }; },
      timeline: withPages({ refetch: async () => {
        refetches += 1;
        await gate;
        return { payload: { entries: [{ item: { type: "assistant_message", messageId: "m-cache", text: nextText ?? text } }], hasOlder: false } };
      } }),
    }) } };
    const read = createChatMessageImageHandler({ getPaseo: () => api, trustedImageHome: home, now: () => now });
    // Eight simultaneous requests start while the single refetch is held open: all must join it.
    const pending = Promise.all(Array.from({ length: 8 }, (_, index) => read({ agentId: "a", messageId: "m-cache", index })));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(refetches, 1, "only one authoritative timeline refetch may be in flight for the same (agentId,messageId)");
    releaseGate();
    const results: any[] = await pending;
    assert.equal(refetches, 1, "eight concurrent images share exactly one authority fetch");
    for (let i = 0; i < 8; i += 1) { assert.equal(results[i].ok, true); assert.deepEqual(Buffer.from(results[i].base64, "base64"), bytes(`v1:${i}`)); }
    assert.equal(refreshCalls, 8, "O-01 caches only authority text; each call still resolves its own refreshed agent/roots");
    // Within TTL a later sequential read reuses cached text, but bytes are re-read from disk (not cached).
    now += 29_999;
    writeFileSync(join(cwd, names[0]!), bytes("v2:updated-on-disk"));
    const updated: any = await read({ agentId: "a", messageId: "m-cache", index: 0 });
    assert.equal(refetches, 1); assert.equal(updated.ok, true); assert.deepEqual(Buffer.from(updated.base64, "base64"), bytes("v2:updated-on-disk"), "image bytes must not be cached");
    // At 30s boundary the entry is expired -> a new authoritative fetch observes updated text.
    now += 2;
    nextText = `![新图](${base}/${names[0]})`;
    const afterExpiry: any = await read({ agentId: "a", messageId: "m-cache", index: 0 });
    assert.equal(refetches, 2); assert.equal(afterExpiry.ok, true); assert.deepEqual(Buffer.from(afterExpiry.base64, "base64"), bytes("v2:updated-on-disk"));
    // Different message keys never collide.
    await read({ agentId: "a", messageId: "m-other", index: 0 });
    assert.equal(refetches, 3);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
