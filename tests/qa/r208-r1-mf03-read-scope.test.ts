import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChatMessageImageHandler } from "../../server/chat/image-strip.ts";
import { withPages } from "../goal/helpers/timeline-pages.ts";

/**
 * R1-MF-03: Paseo 0.22.4 PluginHandlerContext has no caller identity; this is a read-only,
 * already-authenticated UI RPC. Reading does not apply QA control guards (those describe where
 * interactive QA controls are allowed, not a security boundary). Safety is trusted roots +
 * realpath containment + raster magic only, uniformly for root/child/archived/background chats.
 */
const PNG = Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]), Buffer.from("R208-r1-mf03-original-bytes")]);

test("R1-MF-03 读取范围：子会话/归档会话/后台会话可读原字节；越界/非栅格/越界链接/UNC/.. 在任何会话均拒绝；错配NOT_FOUND", async () => {
  const root = mkdtempSync(join(tmpdir(), "sw-r208-r1-scope-"));
  try {
    const cwd = join(root, "project"); const home = join(root, "home"); const outside = join(root, "outside");
    mkdirSync(cwd); mkdirSync(home); mkdirSync(outside);
    writeFileSync(join(cwd, "design.png"), PNG);
    writeFileSync(join(cwd, "notes.txt"), "not a raster");
    writeFileSync(join(outside, "secret.png"), PNG);
    let escapedLink = false;
    try { symlinkSync(outside, join(cwd, "escape-link"), "junction"); escapedLink = true; } catch {}
    const base = cwd.replace(/\\/g, "/");
    const sessions: Array<[string, any]> = [
      ["root", { id: "root", cwd }],
      ["child", { id: "child", cwd, parentAgentId: "root", background: false, status: "idle" }],
      ["archived", { id: "archived", cwd, archived: true, archivedAt: "2026-12-01T00:00:00.000Z" }],
      ["background", { id: "background", cwd, background: true, parentAgentId: "root" }],
    ];
    for (const [agentId, agent] of sessions) {
      const makeApi = (messageId: string, text: string) => ({ agents: { ref: (id: string) => ({
        refresh: async () => id === agentId ? { agent } : Promise.reject(new Error("wrong agent")),
        timeline: withPages({ refetch: async () => ({ payload: { entries: [{ item: { type: "assistant_message", messageId, text } }], hasOlder: false } }) }),
      }) } });
      const readWith = (api: any, now = 1000) => createChatMessageImageHandler({ getPaseo: () => api, trustedImageHome: home, now: () => now });
      const okRead = readWith(makeApi("ok", `![设计稿](${base}/design.png)`));
      const ok: any = await okRead({ agentId, messageId: "ok", index: 0 });
      assert.equal(ok.ok, true, `${agentId} session must read in-root raster`);
      assert.deepEqual(Buffer.from(ok.base64, "base64"), PNG, `${agentId} returns original bytes`);
      const deniedCases: Array<[string, string, string[]]> = [
        ["outside-cwd", `![越界](${outside.replace(/\\/g, "/")}/secret.png)`, ["NOT_ALLOWED", "NOT_FOUND"]],
        ["non-raster", `![文本](${base}/notes.txt)`, ["NOT_FOUND", "UNSUPPORTED"]],
        ["UNC", "![UNC](\\\\evil.invalid\\share\\secret.png)", ["NOT_FOUND", "NOT_ALLOWED"]],
        ["dotdot", `![穿越](${base}/../outside/secret.png)`, ["NOT_FOUND", "NOT_ALLOWED"]],
        ...(escapedLink ? [["escape-link", `![逃逸链接](${base}/escape-link/secret.png)`, ["NOT_ALLOWED"]] as [string, string, string[]]] : []),
      ];
      for (const [label, text, allowedCodes] of deniedCases) {
        const read = readWith(makeApi(`bad-${label}`, text));
        const res: any = await read({ agentId, messageId: `bad-${label}`, index: 0 });
        assert.equal(res.ok, false, `${agentId}/${label} must deny`);
        assert.equal(allowedCodes.includes(res.code), true, `${agentId}/${label} closed code: ${res.code}`);
        assert.deepEqual(Object.keys(res).sort(), ["code", "ok"], "only closed error two-field shape, no path/name");
        assert.equal(JSON.stringify(res).includes(root), false);
      }
      const normal = readWith(makeApi("ok", `![设计稿](${base}/design.png)`));
      assert.deepEqual(await normal({ agentId, messageId: "other-message", index: 0 }), { ok: false, code: "NOT_FOUND" }, `${agentId}: messageId mismatch NOT_FOUND`);
      assert.deepEqual(await normal({ agentId: "different-agent", messageId: "ok", index: 0 }), { ok: false, code: "NOT_FOUND" }, `${agentId}: agentId mismatch NOT_FOUND`);
      assert.equal(escapedLink, true, "Windows junction escape fixture created for every session family");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
