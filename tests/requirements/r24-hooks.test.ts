import { afterEach, describe, expect, it, vi } from "vitest";
import { LEGACY_METADATA_KEY, METADATA_KEY, type RequirementSessionDoc } from "../../shared/contracts";
import { REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL } from "../../server/requirements/agent-tools";
import { cleanupFixtureRoots, fixture, type FakePaseo } from "./helpers";

/**
 * 派单 77（R24）先红后绿回归 · 第 2 部分：
 * agent.open.before 自动注入 <session-requirements-open> 精简未闭索引
 * （有未闭注入、无未闭不注入、超 12 条截断提示、读取失败降级不阻塞打开、
 * 工具被禁时只读提示不引导调用被禁工具）；
 * agent.turn.after 静默累计 in_progress 的 staleTurns（不改 revision/updatedAt、
 * 无 in_progress 零写入、无关会话零 RPC、封顶 999、错误非致命脱敏、绝不发消息）。
 */

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupFixtureRoots();
});

type HookFn = (...args: any[]) => any;

const docWith = (agentId: string, items: RequirementSessionDoc["items"], patch: Partial<RequirementSessionDoc> = {}): RequirementSessionDoc => ({
  version: 1, agentId, nextSeq: items.length + 1, archivedAt: null, updatedAt: 100, items, ...patch,
});

const inProgress = (id: string, patch: Record<string, unknown> = {}) => ({
  id, title: `需求${id}`, detail: "", status: "in_progress" as const, revision: 1, createdAt: 1, updatedAt: 100, ...patch,
});

/** 构造真实宿主形状的 open.before 请求（metadata 携带当前快照）。 */
function openRequest(f: { paseo: FakePaseo }, agentId: string, overrides: Record<string, unknown> = {}) {
  return {
    agentId, provider: "claude", cwd: "/w", workspaceId: "ws", reason: "resume", purpose: "interactive", title: null,
    background: false, labels: {}, metadata: { ...(f.paseo.agents.get(agentId)?.metadata ?? {}) },
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
    appendSystemPrompt: [] as string[], tools: [] as any[], env: {}, mcpServers: {},
    ...overrides,
  };
}

const fireOpen = (f: Awaited<ReturnType<typeof fixture>>, request: unknown) =>
  f.hooks.get("agent.open.before")!(request) as Promise<any>;

const fireTurnAfter = (f: Awaited<ReturnType<typeof fixture>>, agentId: string) =>
  f.hooks.get("agent.turn.after")!(
    { agent: f.paseo.hookAgent(agentId), turnId: "turn-1", outcome: { kind: "completed" } },
    f.context,
  ) as Promise<void>;

describe("R24 agent.open.before 注入未闭需求精简索引", () => {
  it("有未关闭需求：规范提示词之后追加 <session-requirements-open> 索引（派单169 R66：含编号/标题/大小/还差/等谁，不含 doneWhen 与停滞数）", async () => {
    const f = await fixture("r24-open-inject-");
    try {
      f.paseo.seedDoc("agent-a", docWith("agent-a", [
        inProgress("R1", { doneWhen: "实测导出成功", staleTurns: 2 }),
        { id: "R2", title: "待办", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 100 },
        { id: "R3", title: "已完成", detail: "", status: "done", revision: 1, createdAt: 1, updatedAt: 100 },
      ]));
      const opened = await fireOpen(f, { request: openRequest(f, "agent-a") });
      expect(opened).toBeTruthy();
      const prompts: string[] = opened.appendSystemPrompt;
      // 索引块以标签开头（规范提示词正文也会提及标签名，须按块首匹配）。
      const index = prompts.find(text => text.startsWith("<session-requirements-open>"));
      expect(index).toBeTruthy();
      expect(index).toContain("R1");
      // 派单169 R66：按新排序逐项精简输出；旧数据未填大小按 medium、未填剩余标“未填写”。
      expect(index).toContain("- R1 | 需求R1 | medium | 还差：未填写 | 等：无");
      expect(index).toContain("- R2 | 待办 | medium | 还差：未填写 | 等：无");
      expect(index!.indexOf("- R1 ")).toBeLessThan(index!.indexOf("- R2 ")); // 同为 medium 时已开始的 R1 在前
      expect(index).not.toContain("完成标准");
      expect(index).not.toContain("实测导出成功");
      expect(index).not.toContain("停滞");
      expect(index).toContain("R2");
      expect(index).not.toContain("R3"); // 已结束不进入索引
      expect(index).not.toContain("x".repeat(50));
      // 索引在需求规范之后一并注入，既有提示词保留。
      const specIndex = prompts.findIndex(text => text.includes("【需求清单工具规范】"));
      expect(specIndex).toBeGreaterThanOrEqual(0);
      expect(prompts.indexOf(index!)).toBeGreaterThan(specIndex);
      // 工具照常注入。
      expect(opened.tools.map((tool: any) => tool.name)).toEqual([REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL]);
    } finally { await f.dispose(); }
  });

  it("无未关闭需求（空会话/全结束/已归档）不注入索引", async () => {
    const f = await fixture("r24-open-none-");
    try {
      const empty = await fireOpen(f, { request: openRequest(f, "agent-empty") });
      expect((empty.appendSystemPrompt ?? []).some((text: string) => text.startsWith("<session-requirements-open>"))).toBe(false);
      f.paseo.seedDoc("agent-done", docWith("agent-done", [
        { id: "R1", title: "完成", detail: "", status: "done", revision: 1, createdAt: 1, updatedAt: 100 },
        { id: "R2", title: "取消", detail: "", status: "cancelled", revision: 1, createdAt: 1, updatedAt: 100 },
      ]));
      const done = await fireOpen(f, { request: openRequest(f, "agent-done") });
      expect((done.appendSystemPrompt ?? []).some((text: string) => text.startsWith("<session-requirements-open>"))).toBe(false);
      f.paseo.seedDoc("agent-archived", docWith("agent-archived", [inProgress("R1")], { archivedAt: 5 }));
      const archived = await fireOpen(f, { request: openRequest(f, "agent-archived") });
      expect((archived.appendSystemPrompt ?? []).some((text: string) => text.startsWith("<session-requirements-open>"))).toBe(false);
    } finally { await f.dispose(); }
  });

  it("超过 12 条未闭：索引截断并附其余 N 条指引", async () => {
    const f = await fixture("r24-open-overflow-");
    try {
      const items = Array.from({ length: 15 }, (_, index) => ({
        id: `R${index + 1}`, title: `需求${index + 1}`, detail: "", status: "pending" as const, revision: 1, createdAt: 1, updatedAt: 100,
      }));
      f.paseo.seedDoc("agent-a", docWith("agent-a", items));
      const opened = await fireOpen(f, { request: openRequest(f, "agent-a") });
      const index = (opened.appendSystemPrompt as string[]).find(text => text.startsWith("<session-requirements-open>"))!;
      expect(index).toContain("其余 3 条");
      expect(index).toContain("requirement_list");
      expect(index.split("\n").filter(line => line.startsWith("- "))).toHaveLength(12);
    } finally { await f.dispose(); }
  });

  it("metadata 损坏：脱敏 warning 降级，不注入索引但绝不阻塞会话打开（工具照常）", async () => {
    const f = await fixture("r24-open-corrupt-");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      f.paseo.ensureRecord("agent-a").metadata[METADATA_KEY] = { version: 1, items: "损坏" };
      const opened = await fireOpen(f, { request: openRequest(f, "agent-a") });
      expect(opened).toBeTruthy();
      expect(opened.tools.map((tool: any) => tool.name)).toEqual([REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL]);
      expect((opened.appendSystemPrompt ?? []).some((text: string) => text.startsWith("<session-requirements-open>"))).toBe(false);
      expect(warn.mock.calls.some(([first]) => String(first).includes("[session-workbench]"))).toBe(true);
      // 脱敏：warning 不携带原始秘密。
      f.paseo.ensureRecord("agent-b").metadata[METADATA_KEY] = { version: 1, secret: "Bearer secret-xyz token=abc123" };
      await fireOpen(f, { request: openRequest(f, "agent-b") });
      for (const [first] of warn.mock.calls) {
        expect(String(first)).not.toContain("secret-xyz");
        expect(String(first)).not.toContain("abc123");
      }
    } finally { await f.dispose(); }
  });

  it("工具被宿主禁用（capabilities.tools:false）：仅注入只读索引，不引导调用被禁工具", async () => {
    const f = await fixture("r24-open-notools-");
    try {
      const items = Array.from({ length: 13 }, (_, index) => ({
        id: `R${index + 1}`, title: `需求${index + 1}`, detail: "", status: "pending" as const, revision: 1, createdAt: 1, updatedAt: 100,
      }));
      f.paseo.seedDoc("agent-a", docWith("agent-a", items));
      const opened = await fireOpen(f, {
        request: openRequest(f, "agent-a", { capabilities: { tools: false, disabledTools: [], appendSystemPrompt: true, mcpServers: false } }),
      });
      // 边界约定（派单 77 §3.3.1）：无工具时索引仅作只读状态提示——
      // 不注入任何工具、不注入工具规范、溢出提示不引导调用 requirement_list。
      expect(opened).toBeTruthy();
      expect(opened.tools).toEqual([]);
      const prompts: string[] = opened.appendSystemPrompt;
      expect(prompts.join("\n")).not.toContain("【需求清单工具规范】");
      const index = prompts.find(text => text.startsWith("<session-requirements-open>"))!;
      expect(index).toContain("其余 1 条");
      expect(index).not.toContain("requirement_list");
      expect(index).not.toContain("requirement_upsert");
      // 无未闭需求且无工具：维持原契约什么都不附加。
      const none = await fireOpen(f, {
        request: openRequest(f, "agent-empty", { capabilities: { tools: false, disabledTools: [], appendSystemPrompt: true, mcpServers: false } }),
      });
      expect(none).toBeUndefined();
    } finally { await f.dispose(); }
  });

  it("appendSystemPrompt:false 不注入索引；旧键 metadata 同样可注入（双键兼容）", async () => {
    const f = await fixture("r24-open-caps-");
    try {
      f.paseo.seedDoc("agent-a", docWith("agent-a", [inProgress("R1", { doneWhen: "判据" })]));
      const noPrompt = await fireOpen(f, {
        request: openRequest(f, "agent-a", {
          capabilities: { tools: true, disabledTools: [], appendSystemPrompt: false, mcpServers: false },
          appendSystemPrompt: ["keep me"],
        }),
      });
      expect(noPrompt.tools.map((tool: any) => tool.name)).toEqual([REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL]);
      expect(noPrompt.appendSystemPrompt).toEqual(["keep me"]);
      // 旧键回退。
      f.paseo.ensureRecord("agent-legacy").metadata[LEGACY_METADATA_KEY] = docWith("agent-legacy", [inProgress("R1")]);
      const legacy = await fireOpen(f, { request: openRequest(f, "agent-legacy") });
      expect((legacy.appendSystemPrompt as string[]).some(text => text.startsWith("<session-requirements-open>"))).toBe(true);
    } finally { await f.dispose(); }
  });
});

describe("R24 agent.turn.after 静默累计停滞轮数", () => {
  it("in_progress 条目 staleTurns +1；不改 revision/updatedAt（条目与文档）；其他状态不动", async () => {
    const f = await fixture("r24-turn-bump-");
    try {
      f.paseo.seedDoc("agent-a", docWith("agent-a", [
        inProgress("R1"),
        inProgress("R2", { staleTurns: 3, revision: 4 }),
        { id: "R3", title: "待办", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 100 },
        { id: "R4", title: "待确认", detail: "", status: "waiting", revision: 2, staleTurns: 7, createdAt: 1, updatedAt: 100 },
        { id: "R5", title: "完成", detail: "", status: "done", revision: 1, createdAt: 1, updatedAt: 100 },
      ]));
      const before = f.paseo.readDoc("agent-a")!;
      const writesBefore = f.paseo.calls.setMetadata.length;
      await fireTurnAfter(f, "agent-a");
      const after = f.paseo.readDoc("agent-a")!;
      expect(after.items.find(entry => entry.id === "R1")!.staleTurns).toBe(1);
      expect(after.items.find(entry => entry.id === "R2")!.staleTurns).toBe(4);
      expect("staleTurns" in after.items.find(entry => entry.id === "R3")!).toBe(false);
      expect(after.items.find(entry => entry.id === "R4")!.staleTurns).toBe(7);
      expect("staleTurns" in after.items.find(entry => entry.id === "R5")!).toBe(false);
      // revision 与 updatedAt 逐条不变，文档 updatedAt 不变。
      for (const entry of after.items) {
        const prev = before.items.find(old => old.id === entry.id)!;
        expect(entry.revision).toBe(prev.revision);
        expect(entry.updatedAt).toBe(prev.updatedAt);
      }
      expect(after.updatedAt).toBe(before.updatedAt);
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore + 1);
      // 再一轮继续累计。
      await fireTurnAfter(f, "agent-a");
      expect(f.paseo.readDoc("agent-a")!.items.find(entry => entry.id === "R1")!.staleTurns).toBe(2);
    } finally { await f.dispose(); }
  });

  it("封顶 999：已达上限不再变化且不做冗余写入", async () => {
    const f = await fixture("r24-turn-cap-");
    try {
      f.paseo.seedDoc("agent-a", docWith("agent-a", [inProgress("R1", { staleTurns: 999 })]));
      const writesBefore = f.paseo.calls.setMetadata.length;
      await fireTurnAfter(f, "agent-a");
      expect(f.paseo.readDoc("agent-a")!.items[0]!.staleTurns).toBe(999);
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
      // 998 → 999 正常累计一次。
      f.paseo.seedDoc("agent-b", docWith("agent-b", [inProgress("R1", { staleTurns: 998 })]));
      await fireTurnAfter(f, "agent-b");
      expect(f.paseo.readDoc("agent-b")!.items[0]!.staleTurns).toBe(999);
    } finally { await f.dispose(); }
  });

  it("无 in_progress 条目零写入；无文档/已归档零写入；无关会话零 RPC", async () => {
    const f = await fixture("r24-turn-skip-");
    try {
      f.paseo.seedDoc("agent-open", docWith("agent-open", [
        { id: "R1", title: "待办", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 100 },
        { id: "R2", title: "完成", detail: "", status: "done", revision: 1, createdAt: 1, updatedAt: 100 },
      ]));
      const writesBefore = f.paseo.calls.setMetadata.length;
      await fireTurnAfter(f, "agent-open");
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
      // 已归档：不累计。
      f.paseo.seedDoc("agent-archived", docWith("agent-archived", [inProgress("R1")], { archivedAt: 5 }));
      await fireTurnAfter(f, "agent-archived");
      expect(f.paseo.readDoc("agent-archived")!.items[0]!.staleTurns ?? 0).toBe(0);
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
      // 无关会话（无本模块 metadata）：零 RPC。
      const refreshBefore = f.paseo.calls.refresh.length;
      await fireTurnAfter(f, "agent-none");
      expect(f.paseo.calls.refresh.length).toBe(refreshBefore);
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
    } finally { await f.dispose(); }
  });

  it("写入失败仅脱敏 warning 非致命，绝不抛出、绝不影响回合收尾", async () => {
    const f = await fixture("r24-turn-failsoft-");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      f.paseo.seedDoc("agent-a", docWith("agent-a", [inProgress("R1")]));
      f.paseo.failWrites.set("agent-a", new Error("宿主写入失败 Bearer secret-xyz token=abc123"));
      await expect(fireTurnAfter(f, "agent-a")).resolves.toBeUndefined();
      expect(warn.mock.calls.some(([first]) => String(first).includes("[session-workbench]"))).toBe(true);
      for (const [first] of warn.mock.calls) {
        expect(String(first)).not.toContain("secret-xyz");
        expect(String(first)).not.toContain("abc123");
      }
      expect(f.paseo.readDoc("agent-a")!.items[0]!.staleTurns ?? 0).toBe(0);
    } finally { await f.dispose(); }
  });

  it("静默纪律：累计全程只读快照与写 metadata，绝不向任何会话发送消息", async () => {
    const f = await fixture("r24-turn-silent-");
    try {
      f.paseo.seedDoc("agent-a", docWith("agent-a", [inProgress("R1")]));
      // 假宿主根本没有 send 面：任何发消息尝试都会立即 TypeError 使测试失败。
      expect((f.paseo.api.agents.ref("agent-a") as any).send).toBeUndefined();
      await fireTurnAfter(f, "agent-a");
      const calls = f.paseo.calls;
      expect(calls.setMetadata.every(entry => entry.agentId === "agent-a")).toBe(true);
      expect(calls.setMetadata).toHaveLength(1);
      expect(Object.keys(calls.setMetadata[0]!.patch)).toEqual([METADATA_KEY]);
    } finally { await f.dispose(); }
  });
});
