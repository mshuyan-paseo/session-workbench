import { afterEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { createChoiceServer } from "../../server/choices/index";
import {
  REQUIREMENT_UPSERT_TOOL,
  buildRequirementChecklistPrompt,
  createRequirementTools,
} from "../../server/requirements/agent-tools";
import {
  CHOICES_METADATA_KEY,
  CHOICES_RPC_NAME,
  CHOICES_TOOL,
  RESOLVE_CHOICES_TOOL,
  type ChoicesDoc,
} from "../../shared/choices";
import type { RequirementItem, RequirementSessionDoc } from "../../shared/contracts";
import { createHarness, cleanupFixtureRoots, fixture, type FakePaseo } from "./helpers";

/**
 * R112：waiting 必须绑定活跃待确认卡片（程序硬约束）+ 工具/提示词规范。
 * 红基线：未改的 ad3e515 上，waiting 可无卡落盘、waitingCardId 被 strict schema 拒绝、
 * 提示词/字段描述没有行动确认与先发卡硬规则。
 */

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupFixtureRoots();
});

const ACTION_CONFIRM_INPUT = {
  title: "请切换代理节点后确认",
  hint: "完成后点确认，主控将继续复验",
  mode: "single",
  allowNote: true,
  items: [{ id: "done", label: "我已完成，请继续", recommended: true, defaultChecked: true }],
  actions: [
    { id: "confirm", label: "确认并继续", kind: "primary" },
    { id: "defer", label: "暂不处理", kind: "secondary" },
  ],
};

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function attachChoices(f: Fixture) {
  // 需求假宿主只实现 metadata 事务面；本测试额外为真实 ChoiceService 提交闭环挂上最小 send 记录面，
  // 不污染共享 helper（r24-hooks 仍以假宿主没有 send 作为绝不发消息的证据）。
  const sent: Array<{ agentId: string; text: string; options: unknown }> = [];
  const originalRef = f.paseo.api.agents.ref.bind(f.paseo.api.agents);
  (f.paseo.api.agents as any).ref = (agentId: string) => {
    const handle = originalRef(agentId) as any;
    if (typeof handle.send !== "function") {
      handle.send = async (text: string, options: unknown) => { sent.push({ agentId, text, options }); };
    }
    return handle;
  };
  const harness = createHarness(f.paseo.api);
  const dispose = createChoiceServer(harness.server);
  const opened = await harness.hooks.get("agent.open.before")!({
    request: {
      agentId: "agent-a",
      background: false,
      purpose: "interactive",
      labels: {},
      metadata: {},
      appendSystemPrompt: [],
      tools: [],
      capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
    },
  }) as { tools: Array<{ name: string; execute: (input: unknown, context: any) => Promise<any> }> };
  const requestTool = opened.tools.find(tool => tool.name === CHOICES_TOOL)!;
  const resolveTool = opened.tools.find(tool => tool.name === RESOLVE_CHOICES_TOOL)!;
  const ctx = (agentId: string) => ({
    agent: { id: agentId },
    paseo: f.paseo.api,
    notifications: {},
    signal: new AbortController().signal,
  });
  const issue = async (agentId: string, input: Record<string, unknown> = ACTION_CONFIRM_INPUT): Promise<string> => {
    const result = await requestTool.execute(input, ctx(agentId));
    const payload = result.structuredContent ?? JSON.parse(result.text);
    expect(result.isError ?? false, JSON.stringify(payload)).toBe(false);
    expect(payload.ok).toBe(true);
    return payload.cardId as string;
  };
  const withdraw = async (agentId: string, cardId: string): Promise<void> => {
    const result = await resolveTool.execute({ cardId, reason: "withdrawn" }, ctx(agentId));
    const payload = result.structuredContent ?? JSON.parse(result.text);
    expect(result.isError ?? false, JSON.stringify(payload)).toBe(false);
    expect(payload.state).toBe("resolved");
  };
  const control = (input: Record<string, unknown>) =>
    harness.handlers.get(CHOICES_RPC_NAME)!({ ...input }, { paseo: f.paseo.api }) as Promise<any>;
  return { dispose, issue, withdraw, control, sent };
}

function storedChoices(paseo: FakePaseo, agentId: string): ChoicesDoc | undefined {
  return paseo.agents.get(agentId)?.metadata[CHOICES_METADATA_KEY] as ChoicesDoc | undefined;
}

function patchStoredCard(paseo: FakePaseo, agentId: string, cardId: string, patch: Record<string, unknown>): void {
  const record = paseo.agents.get(agentId)!;
  const doc = structuredClone(record.metadata[CHOICES_METADATA_KEY]) as ChoicesDoc;
  Object.assign(doc.cards[cardId]!, patch);
  record.metadata[CHOICES_METADATA_KEY] = doc;
}

function legacyDoc(agentId: string, items: RequirementItem[]): RequirementSessionDoc {
  return {
    version: 1,
    agentId,
    nextSeq: items.reduce((max, item) => Math.max(max, Number(/^R(\d+)$/.exec(item.id)?.[1] ?? 0) + 1), 1),
    archivedAt: null,
    updatedAt: 1,
    items,
  };
}

function item(id: string, patch: Partial<RequirementItem> = {}): RequirementItem {
  return {
    id,
    title: `需求 ${id}`,
    detail: "",
    status: "pending",
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

function assertCompactGuidance(res: any): string {
  expect(res.isError).toBe(true);
  const error = String(res.structuredContent?.error ?? "");
  expect(error).toContain("整批未写入");
  expect(error).toContain("request_user_choices");
  expect(error).toContain("waiting");
  expect(error).toContain("in_progress");
  expect(error).toContain("remaining");
  expect(error).toContain("①");
  expect(error).toContain("②");
  expect(error.endsWith("…")).toBe(false);
  expect(error.length).toBeLessThanOrEqual(200);
  return error;
}

describe("R112 层1：waiting 必须存在活跃待确认卡片（程序硬约束、整批零落盘）", () => {
  it("无活跃卡时把未关闭需求新设为 waiting：整批拒绝、零落盘、报错完整给出两条改法且不被 200 字截断", async () => {
    const f = await fixture("r112-waiting-reject-");
    try {
      const seeded = await f.callUpsert("agent-a", [{ title: "已有待办", status: "pending", remaining: "原有进度" }]);
      expect(seeded.structuredContent.ok).toBe(true);
      const before = structuredClone(f.paseo.readDoc("agent-a"));
      const writesBefore = f.paseo.calls.setMetadata.length;

      // 同批既有条目改标 waiting + 新增即 waiting + 合法普通更新：任一违规整批零写。
      const rejected = await f.callUpsert("agent-a", [
        { id: "R1", status: "waiting", changeNote: "等用户切节点", remaining: "不该落盘" },
        { title: "新增即等待", status: "waiting", changeNote: "等用户配合" },
      ]);
      assertCompactGuidance(rejected);
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
      expect(f.paseo.readDoc("agent-a")).toEqual(before);

      // 单纯新增 waiting 同样拒绝。
      const createdWaiting = await f.callUpsert("agent-a", [{ title: "新建待确认", status: "waiting" }]);
      assertCompactGuidance(createdWaiting);
      expect(f.paseo.calls.setMetadata.length).toBe(writesBefore);
      expect(f.paseo.readDoc("agent-a")).toEqual(before);

      // 同批另有普通更新也不能偷跑。
      const mixed = await f.callUpsert("agent-a", [
        { id: "R1", status: "in_progress", changeNote: "普通开工" },
        { title: "第二条", status: "waiting" },
      ]);
      assertCompactGuidance(mixed);
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
    } finally {
      await f.dispose();
    }
  });

  it("先发待确认卡再标 waiting 成功：显式 waitingCardId 精准绑定；省略则自动绑定最新活跃卡并回显落盘；同一 upsert 只刷新一次快照", async () => {
    const f = await fixture("r112-waiting-pass-");
    const choices = await attachChoices(f);
    try {
      const r1 = await f.callUpsert("agent-a", [{ title: "切换代理节点后复验", remaining: "等用户切换节点并确认" }]);
      expect(r1.structuredContent.ok).toBe(true);
      const cardId = await choices.issue("agent-a");
      expect(cardId).toBe("c-1");
      const choicesBefore = structuredClone(storedChoices(f.paseo, "agent-a"));

      f.paseo.calls.refresh.length = 0;
      f.paseo.calls.setMetadata.length = 0;
      const bound = await f.callUpsert("agent-a", [{
        id: "R1",
        status: "waiting",
        waitingCardId: cardId,
        changeNote: "等用户切代理节点",
        remaining: "等用户切换代理节点后确认继续",
      }]);
      expect(bound.isError).toBeUndefined();
      expect(bound.structuredContent.ok).toBe(true);
      expect(bound.structuredContent.items[0]).toMatchObject({ id: "R1", status: "waiting", waitingCardId: cardId });
      const stored = f.paseo.readDoc("agent-a")!.items[0]!;
      expect(stored).toMatchObject({ status: "waiting", waitingCardId: cardId, revision: 2 });
      expect(stored.latestNote).toBe("等用户切代理节点");
      // 零额外 RPC：需求读取与 choices 活跃判定来自同一次 tx.refresh() 快照。
      expect(f.paseo.calls.refresh).toEqual(["agent-a"]);
      expect(f.paseo.calls.setMetadata.length).toBe(1);
      expect(f.paseo.calls.setMetadata[0]!.patch).toEqual({ "session-workbench-requirements": expect.any(Object) });
      // 不触碰 choices 文档。
      expect(storedChoices(f.paseo, "agent-a")).toEqual(choicesBefore);

      // 新增即 waiting、不指定 cardId：R2 自动绑定当前最新活跃卡（本场景唯一卡 c-1）并实际落盘回显。
      const unbound = await f.callUpsert("agent-a", [{ title: "等待用户真机核验", status: "waiting", changeNote: "等真机" }]);
      expect(unbound.isError).toBeUndefined();
      const r2 = f.paseo.readDoc("agent-a")!.items.find(entry => entry.id === "R2")!;
      expect(r2).toMatchObject({ status: "waiting", waitingCardId: cardId });
      expect(unbound.structuredContent.items.find((entry: any) => entry.id === "R2")).toMatchObject({ waitingCardId: cardId });
    } finally {
      await choices.dispose();
      await f.dispose();
    }
  });

  it("waitingCardId 不存在/已提交/已撤回/已过期一律整批拒绝且零落盘；有其他活跃卡也不能放行失效绑定", async () => {
    const f = await fixture("r112-waiting-invalid-card-");
    const choices = await attachChoices(f);
    try {
      const cases: Array<{ agentId: string; label: string; prepare: () => Promise<string | null> }> = [
        {
          agentId: "agent-missing",
          label: "不存在的 id",
          prepare: async () => {
            await choices.issue("agent-missing"); // 存在其他活跃卡 c-1，仍不能放过 c-999。
            return "c-999";
          },
        },
        {
          agentId: "agent-submitted",
          label: "已提交",
          prepare: async () => {
            const id = await choices.issue("agent-submitted");
            const submitted = await choices.control({
              agentId: "agent-submitted", action: "submit", cardId: id, actionId: "confirm", selectedIds: ["done"],
            });
            expect(submitted.card.state).toBe("submitted");
            return id;
          },
        },
        {
          agentId: "agent-withdrawn",
          label: "已撤回",
          prepare: async () => {
            const id = await choices.issue("agent-withdrawn");
            await choices.withdraw("agent-withdrawn", id);
            return id;
          },
        },
        {
          agentId: "agent-expired",
          label: "已过期",
          prepare: async () => {
            const id = await choices.issue("agent-expired");
            patchStoredCard(f.paseo, "agent-expired", id, { expiresAt: Date.now() - 1 });
            return id;
          },
        },
      ];
      for (const entry of cases) {
        const seeded = await f.callUpsert(entry.agentId, [{ title: `等待-${entry.label}` }]);
        expect(seeded.structuredContent.ok).toBe(true);
        const before = structuredClone(f.paseo.readDoc(entry.agentId));
        const writesBefore = f.paseo.calls.setMetadata.length;
        const requested = await entry.prepare();
        const writesAfterPrepare = f.paseo.calls.setMetadata.length;
        const res = await f.callUpsert(entry.agentId, [{
          id: "R1", status: "waiting", waitingCardId: requested, changeNote: `绑定-${entry.label}`,
        }]);
        assertCompactGuidance(res);
        expect(f.paseo.calls.setMetadata.length, entry.label).toBe(writesAfterPrepare);
        expect(f.paseo.calls.setMetadata.length, entry.label).toBeGreaterThanOrEqual(writesBefore);
        expect(f.paseo.readDoc(entry.agentId), entry.label).toEqual(before);
      }
    } finally {
      await choices.dispose();
      await f.dispose();
    }
  });

  it("旧会话向后兼容：已存在 waiting 条目改 remaining/changeNote（即使仍带 status:waiting）、关闭其他需求、离开 waiting 均不被误拒", async () => {
    const f = await fixture("r112-waiting-legacy-");
    try {
      f.paseo.seedDoc("agent-a", legacyDoc("agent-a", [
        item("R1", { title: "旧待确认-无卡", status: "waiting", revision: 3, latestNote: "旧说明" }),
        item("R2", { title: "旧待确认-失联绑定", status: "waiting", revision: 2, waitingCardId: "c-old" } as any),
        item("R3", { title: "旧待办", status: "pending" }),
        item("R4", { title: "用户已处理", status: "waiting", revision: 2, waitingCardId: "c-gone" } as any),
      ]));

      const updated = await f.callUpsert("agent-a", [
        { id: "R1", remaining: "补充一句进度" },
        { id: "R2", status: "waiting", changeNote: "旧等待条目只改说明" },
        { id: "R3", status: "cancelled", changeNote: "撤销旧待办" },
        { id: "R4", status: "in_progress", changeNote: "用户已处理，恢复推进" },
      ]);
      expect(updated.isError).toBeUndefined();
      const doc = f.paseo.readDoc("agent-a")!;
      expect(doc.items.find(entry => entry.id === "R1")).toMatchObject({ status: "waiting", remaining: "补充一句进度", revision: 4 });
      expect(doc.items.find(entry => entry.id === "R2")).toMatchObject({ status: "waiting", waitingCardId: "c-old", latestNote: "旧等待条目只改说明", revision: 3 });
      expect(doc.items.find(entry => entry.id === "R3")).toMatchObject({ status: "cancelled" });
      const r4 = doc.items.find(entry => entry.id === "R4")!;
      expect(r4).toMatchObject({ status: "in_progress", revision: 3 });
      expect(r4.waitingCardId).toBeUndefined();
      expect(f.paseo.calls.setMetadata.filter(call => call.agentId === "agent-a").length).toBe(1);
    } finally {
      await f.dispose();
    }
  });

  it("已等待条目可改绑到当前活跃卡；离开 waiting 自动清绑定，再进入 waiting 无卡仍被拒", async () => {
    const f = await fixture("r112-waiting-rebind-");
    const choices = await attachChoices(f);
    try {
      f.paseo.seedDoc("agent-a", legacyDoc("agent-a", [
        item("R1", { title: "旧等待绑失效卡", status: "waiting", revision: 2, waitingCardId: "c-old" } as any),
        item("R2", { title: "旧等待无卡", status: "waiting", revision: 1 }),
      ]));
      const cardId = await choices.issue("agent-a");

      const rebound = await f.callUpsert("agent-a", [{ id: "R1", waitingCardId: cardId }]);
      expect(rebound.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items.find(entry => entry.id === "R1")).toMatchObject({ status: "waiting", waitingCardId: cardId, revision: 3 });

      // 绑定非法卡：即使条目本来就在 waiting，也拒绝且不改绑定。
      const badRebind = await f.callUpsert("agent-a", [{ id: "R1", waitingCardId: "c-404" }]);
      assertCompactGuidance(badRebind);
      expect(f.paseo.readDoc("agent-a")!.items.find(entry => entry.id === "R1")).toMatchObject({ status: "waiting", waitingCardId: cardId, revision: 3 });

      const closed = await f.callUpsert("agent-a", [{ id: "R1", status: "done", changeNote: "用户已处理完毕" }]);
      expect(closed.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-a")!.items.find(entry => entry.id === "R1")!.waitingCardId).toBeUndefined();

      // 撤走唯一活跃卡后，已关闭条目想重新进入 waiting 属于新设 waiting：必须拒绝。
      await choices.withdraw("agent-a", cardId);
      const reopened = await f.callUpsert("agent-a", [{ id: "R1", status: "waiting", changeNote: "再次等待" }]);
      assertCompactGuidance(reopened);
      expect(f.paseo.readDoc("agent-a")!.items.find(entry => entry.id === "R1")).toMatchObject({ status: "done" });
    } finally {
      await choices.dispose();
      await f.dispose();
    }
  });

  it("waitingCardId 不能用于非 waiting 条目；与其它硬约束同时违规时整批拒绝且零落盘", async () => {
    const f = await fixture("r112-waiting-field-scope-");
    const choices = await attachChoices(f);
    try {
      const seeded = await f.callUpsert("agent-a", [{ title: "已有待办", status: "pending" }]);
      expect(seeded.structuredContent.ok).toBe(true);
      const before = structuredClone(f.paseo.readDoc("agent-a"));
      const cardId = await choices.issue("agent-a");
      const writesAfterIssue = f.paseo.calls.setMetadata.length;
      const res = await f.callUpsert("agent-a", [{ title: "非法绑定", status: "in_progress", waitingCardId: cardId } as any]);
      expect(res.isError).toBe(true);
      expect(String(res.structuredContent.error)).toContain("waitingCardId");
      expect(f.paseo.calls.setMetadata.length).toBe(writesAfterIssue);
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
    } finally {
      await choices.dispose();
      await f.dispose();
    }
  });
});

describe("R112 层3：需求工具/提示词硬规则（先发卡再标 waiting、行动确认卡契约）", () => {
  it("requirement_upsert 提示词注入先发卡硬规则且篇幅不膨胀（纯外部例外与 waitingCardId 由工具字段/描述承载）", () => {
    const onlyUpsert = buildRequirementChecklistPrompt([REQUIREMENT_UPSERT_TOOL]) ?? "";
    expect(onlyUpsert.length).toBeLessThanOrEqual(1235);
    for (const token of ["request_user_choices", "发待确认卡", "waiting", "严禁只聊天", "in_progress", "remaining"]) {
      expect(onlyUpsert, `需求提示词缺少「${token}」`).toContain(token);
    }
  });

  it("requirement_upsert 工具描述与 waiting 字段描述明确硬规则、两条出路和可选精准绑定", () => {
    const tools = createRequirementTools(async () => {
      throw new Error("元数据契约测试不应执行工具");
    }, () => {
      throw new Error("元数据契约测试不应读取宿主句柄");
    });
    const upsertTool = tools.find(tool => tool.name === REQUIREMENT_UPSERT_TOOL)!;
    expect(upsertTool.description.length).toBeLessThanOrEqual(1714);
    for (const token of ["request_user_choices", "严禁只聊天", "waitingCardId", "先发", "in_progress", "remaining"]) {
      expect(upsertTool.description, `工具描述缺少「${token}」`).toContain(token);
    }
    const itemSchema = (upsertTool.input as z.ZodObject).shape.items as z.ZodArray<z.ZodObject>;
    const shape = itemSchema.element.shape;
    const statusSchema = shape.status as z.ZodType;
    const cardSchema = shape.waitingCardId as z.ZodType;
    expect(statusSchema.description).toContain("request_user_choices");
    expect(statusSchema.description).toContain("严禁只聊天文字提醒");
    expect(statusSchema.description).toContain("纯外部自动等待");
    expect(statusSchema.description).toContain("in_progress");
    expect(statusSchema.description).toContain("remaining");
    expect(statusSchema.description).toContain("waitingCardId");
    expect(cardSchema.description).toContain("活跃待确认卡片");
    expect((cardSchema as z.ZodOptional<z.ZodString>).safeParse("c-1").success).toBe(true);
    expect(cardSchema.safeParse("").success).toBe(false);
    expect(cardSchema.safeParse("x".repeat(65)).success).toBe(false);
  });
});
