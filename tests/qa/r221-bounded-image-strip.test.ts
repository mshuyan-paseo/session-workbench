import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChatMessageImageHandler } from "../../server/chat/image-strip.ts";
import { createBoundedTimeline } from "../shared/r221-faithful-host.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BIG = "y".repeat(300 * 1024);

function setup() {
  const root = mkdtempSync(join(tmpdir(), "sw-r221-image-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  mkdirSync(cwd);
  mkdirSync(home);
  writeFileSync(join(cwd, "old.png"), PNG);
  return { root, cwd, home, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function entriesWithOldImage(dest: string, fillerCount: number) {
  const entries: any[] = [{
    turnId: "t-image", seqStart: 1,
      item: { type: "assistant_message", messageId: "msg-old", text: `请看历史附图 [旧图](${dest}) 完毕` },
  }];
  for (let i = 0; i < fillerCount; i += 1) {
    entries.push({
      turnId: "t-image", seqStart: 2 + i,
      item: { type: "assistant_message", messageId: `msg-new-${i}`, text: `${BIG}${i}` },
    });
  }
  return entries;
}

function apiFor(bounded: ReturnType<typeof createBoundedTimeline>, agentId: string, cwd: string) {
  return {
    agents: {
      ref(id: string) {
        return {
          async refresh() { return id === agentId ? { agent: { id: agentId, cwd } } : null; },
          timeline: bounded.timeline,
        };
      },
    },
  };
}

test("R221 D-C5 主聊附图条：旧消息位于 60 个超大行页之前时新统一分页预算仍能定位原文并读取图片", async () => {
  const s = setup();
  try {
    const dest = `${s.cwd.replace(/\\/g, "/")}/old.png`;
    const bounded = createBoundedTimeline(entriesWithOldImage(dest, 60), { pages: true });
    const read = createChatMessageImageHandler({ getPaseo: () => apiFor(bounded, "a1", s.cwd), trustedImageHome: s.home });
    const out: any = await read({ agentId: "a1", messageId: "msg-old", index: 0 });
    assert.equal(out.ok, true, `old image should be found across bounded pages: ${JSON.stringify(out)}`);
    assert.equal(out.mime, "image/png");
    assert.deepEqual(Buffer.from(out.base64, "base64"), PNG);
    assert.ok(bounded.stats.pagesCalls >= 1, "image reader prefers pages() with unified budgets");
  } finally {
    s.cleanup();
  }
});

test("R221 D-C5 主聊附图条：预算未穷尽区分于确认无匹配，返回统一不可用并仅低频诊断不刷屏", async () => {
  const s = setup();
  try {
    const dest = `${s.cwd.replace(/\\/g, "/")}/old.png`;
    const bounded = createBoundedTimeline(entriesWithOldImage(dest, 12), { pages: true });
    const logs: string[] = [];
    const read = createChatMessageImageHandler({
      getPaseo: () => apiFor(bounded, "a1", s.cwd),
      trustedImageHome: s.home,
      maxPages: 6,
      log: line => logs.push(line),
    });
    for (let i = 0; i < 3; i += 1) {
      assert.deepEqual(await read({ agentId: "a1", messageId: "msg-old", index: 0 }), { ok: false, code: "NOT_FOUND" });
    }
    const diagnostics = logs.filter(line => line.includes("附图条") || line.includes("读取预算"));
    assert.equal(diagnostics.length, 1, `incomplete budget diagnostic must be low-frequency: ${logs.join(" | ")}`);
    assert.ok(diagnostics[0]!.includes("预算未穷尽") || diagnostics[0]!.includes("未完成"));
    // Confirmed absent is a different state and emits no budget diagnostic.
    const absent = createChatMessageImageHandler({
      getPaseo: () => apiFor(bounded, "a1", s.cwd),
      trustedImageHome: s.home,
      maxPages: 200,
      log: line => logs.push(line),
    });
    assert.deepEqual(await absent({ agentId: "a1", messageId: "msg-missing", index: 0 }), { ok: false, code: "NOT_FOUND" });
    assert.equal(logs.filter(line => line.includes("预算未穷尽") || line.includes("未完成分页")).length, 1);
  } finally {
    s.cleanup();
  }
});
