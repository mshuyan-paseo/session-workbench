import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractChatStripImageCandidates } from "../../shared/chat-image-strip.ts";
import { createChatMessageImageHandler } from "../../server/chat/image-strip.ts";
import { withPages } from "../goal/helpers/timeline-pages.ts";

test("R2-S-01 去重键：POSIX 大小写敏感保留两槽；Windows盘符大小写/斜杠方向与重复分隔符折叠为一槽", () => {
  const text = [
    "![大写Logo](/tmp/Logo.png)",
    "![小写logo](/tmp/logo.png)",
    "![Win首现](C:/Dir//A.png)",
    "![Win重复](c:\\\\dir\\\\a.png)",
    "![POSIX重复斜杠](/tmp//Logo.png)",
  ].join("\n\n");
  const r = extractChatStripImageCandidates(text);
  assert.deepEqual(r.items.map(x => x.destination), ["/tmp/Logo.png", "/tmp/logo.png", "C:/Dir//A.png"]);
  assert.equal(r.total, 3);
});

test("R2-S-02 缓存预算：按最旧淘汰维持总字符上限、单条超预算不入缓存、TTL过期读取顺带清扫且不挤占新条目", async () => {
  const root = mkdtempSync(join(tmpdir(), "sw-r208-r2-cache-"));
  try {
    const cwd = join(root, "p"); const home = join(root, "h"); mkdirSync(cwd); mkdirSync(home);
    writeFileSync(join(cwd, "a.png"), Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]), Buffer.from("r2-cache")]));
    const base = cwd.replace(/\\/g, "/");
    const texts: Record<string, string> = {
      m1: `![m1](${base}/a.png)`,
      m2: `![m2](${base}/a.png) 这是第二号消息`,
      m3: `![m3](${base}/a.png) 这是第三号消息，加长一些用于预算`,
    };
    const lens = Object.fromEntries(Object.entries(texts).map(([k, v]) => [k, v.length]));
    let now = 5_000_000; let refetches = 0;
    const api = { agents: { ref: (id: string) => ({
      refresh: async () => ({ agent: { id, cwd } }),
      timeline: withPages({ refetch: async () => { refetches += 1; return { payload: { entries: Object.entries(texts).map(([messageId, text]) => ({ item: { type: "assistant_message", messageId, text } })), hasOlder: false } }; } }),
    }) } };

    // Budget holds newest m2+m3 but not all three: inserting m3 evicts oldest m1; m2/m3 remain.
    const budget = lens.m2! + lens.m3!;
    const readBudget = createChatMessageImageHandler({ getPaseo: () => api, trustedImageHome: home, now: () => now, maxCachedChars: budget });
    for (const id of ["m1", "m2", "m3"]) { const r: any = await readBudget({ agentId: "a", messageId: id, index: 0 }); assert.equal(r.ok, true); }
    assert.equal(refetches, 3);
    await readBudget({ agentId: "a", messageId: "m2", index: 0 });
    await readBudget({ agentId: "a", messageId: "m3", index: 0 });
    assert.equal(refetches, 3, "m2 and m3 still fit within total character budget");
    await readBudget({ agentId: "a", messageId: "m1", index: 0 });
    assert.equal(refetches, 4, "oldest m1 was evicted to satisfy total char budget; reaccess refetches");

    // Single authoritative text larger than entire budget must never enter cache.
    let refetches2 = 0; const api2 = { agents: { ref: (id: string) => ({ refresh: async () => ({ agent: { id, cwd } }), timeline: withPages({ refetch: async () => { refetches2 += 1; return { payload: { entries: [{ item: { type: "assistant_message", messageId: "big", text: texts.m3 } }], hasOlder: false } }; } }) }) } };
    const readSmall = createChatMessageImageHandler({ getPaseo: () => api2, trustedImageHome: home, now: () => now, maxCachedChars: lens.m3! - 1 });
    await readSmall({ agentId: "a", messageId: "big", index: 0 });
    await readSmall({ agentId: "a", messageId: "big", index: 0 });
    assert.equal(refetches2, 2, "oversized single text bypasses cache entirely");

    // TTL expiry: a later access sweeps stale entries and only the fresh entry consumes budget.
    let refetches3 = 0; let clock = 9_000_000;
    const api3 = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, cwd } }),
          timeline: withPages({
            refetch: async () => {
              refetches3 += 1;
              const entries = ([["one", texts.m1], ["two", texts.m2], ["three", texts.m3]] as const)
                .map(([messageId, text]) => ({ item: { type: "assistant_message", messageId, text } }));
              return { payload: { entries, hasOlder: false } };
            },
          }),
        }),
      },
    };
    // Budget fits one long m3 or both m1+? deliberately m3 alone fits but adding fresh m3 after stale sweep must not evict itself.
    const readTtl = createChatMessageImageHandler({ getPaseo: () => api3, trustedImageHome: home, now: () => clock, maxCachedChars: lens.m3! });
    await readTtl({ agentId: "a", messageId: "one", index: 0 }); // m1 fits (len smaller than m3)
    await readTtl({ agentId: "a", messageId: "two", index: 0 }); // inserting m2 evicts m1, m2 fits alone
    assert.equal(refetches3, 2);
    clock += 30_001; // both stale; next read must sweep then cache m3 without being evicted by stale bytes
    await readTtl({ agentId: "a", messageId: "three", index: 0 });
    assert.equal(refetches3, 3);
    await readTtl({ agentId: "a", messageId: "three", index: 0 });
    assert.equal(refetches3, 3, "fresh m3 remains cached after stale sweep");
    await readTtl({ agentId: "a", messageId: "two", index: 0 });
    assert.equal(refetches3, 4, "expired m2 was not kept alive by stale entry");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
