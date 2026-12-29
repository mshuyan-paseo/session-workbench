import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChatMessageImageHandler } from "../../server/chat/image-strip.ts";
import { withPages } from "../goal/helpers/timeline-pages.ts";

/** R1-MF-01 red-first: Markdown -> AST url -> decodeLocalImageDestination exactly ONCE. */
const PNG = Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
const bytes = (tag: string) => Buffer.concat([PNG, Buffer.from(`R208-r1-mf01:${tag}`, "utf8")]);

test("R1-MF-01 整条链只解码一次：%2520/%25/%2525 原文读取字面文件而非二次解码诱饵", async () => {
  const root = mkdtempSync(join(tmpdir(), "sw-r208-r1-decode-"));
  try {
    const cwd = join(root, "project"); const home = join(root, "home"); mkdirSync(cwd); mkdirSync(home);
    const files = new Map<string, string>([
      // raw Markdown destination -> expected literal file on disk
      ["a%2520b.png", "a%20b.png"], // once: %20 literal; old code decoded twice to "a b.png"
      ["a%20b.png", "a b.png"],
      ["100%25done.png", "100%done.png"], // once: literal %; old second decode failed on lone/invalid %
      ["pct%2525name.png", "pct%25name.png"], // once: %25 literal; old decoded twice toward lone %
      ["slash%252Fname.png", "slash%2Fname.png"], // once keeps %2F literal inside filename, not a separator
    ]);
    for (const [i, name] of [...files.values()].entries()) writeFileSync(join(cwd, name), bytes(`${i}:${name}`));
    const base = cwd.replace(/\\/g, "/");
    const refs = [...files.keys()];
    const markdown = refs.map((raw, i) => `![用例${i}](${base}/${raw})`).join("\n");
    const calls: any[] = [];
    const api = { agents: { ref: (id: string) => ({
      refresh: async () => ({ agent: { id, cwd } }),
      timeline: withPages({ refetch: async (opts: any) => { calls.push(opts); return { payload: { entries: [{ item: { type: "assistant_message", messageId: "m-decode", text: markdown } }], hasOlder: false } }; } }),
    }) } };
    const read = createChatMessageImageHandler({ getPaseo: () => api, trustedImageHome: home });
    for (let index = 0; index < refs.length; index += 1) {
      const expectedName = files.get(refs[index]!)!;
      const expected = bytes(`${[...files.values()].indexOf(expectedName)}:${expectedName}`);
      const result: any = await read({ agentId: "a", messageId: "m-decode", index });
      assert.equal(result.ok, true, `raw ${refs[index]} should read literal ${expectedName}: ${JSON.stringify(result)}`);
      assert.deepEqual(Buffer.from(result.base64, "base64"), expected, `raw ${refs[index]} must return literal ${expectedName} bytes, never twice-decoded decoy`);
    }
    assert.equal(calls.length, 1, "same message images share one authoritative pages() fetch");
    assert.equal(calls[0].direction, "tail");
    assert.equal(calls[0].limit, 200);
    assert.equal(calls[0].timeoutMs, 15_000);
    assert.ok(calls[0].signal instanceof AbortSignal);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
