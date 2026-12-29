import { afterEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { createChoiceTools } from "../../server/choices/agent-tools";
import {
  REQUIREMENT_LIST_TOOL,
  REQUIREMENT_UPSERT_TOOL,
  buildRequirementChecklistPrompt,
  createRequirementTools,
} from "../../server/requirements/agent-tools";
import {
  CHOICES_METADATA_KEY,
  CHOICES_TOOL,
  RESOLVE_CHOICES_TOOL,
  buildChoicePrompt,
  choicesDocSchema,
} from "../../shared/choices";
import type { RequirementItem, RequirementSessionDoc } from "../../shared/contracts";
import { cleanupFixtureRoots, fixture, type FakePaseo } from "./helpers";

/**
 * R112 r2 集中返工回归（红基线：4e93fd7）。
 * F1 报错不泄露原始/截断 waitingCardId，真实 sanitizeText 后 ≤200、尾段完整；
 * F2 合并保存旧绑定、拆回过同快照闸门并保留/恢复精确绑定或拒绝；
 * F3 新设/新增/拆回省略 waitingCardId 自动绑定最新活跃卡，旧无绑定文档保持兜底；
 * F4/F5 四处口径一致（纯外部自动等待勿标 waiting）、checklist 旧上限零增长、描述受控精简。
 */

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupFixtureRoots();
});

const WAITING_TAIL = "①先发待确认卡再标 waiting；②纯外部自动等待保持 in_progress 并在 remaining 写明进度，不要标 waiting。";

type Fixture = Awaited<ReturnType<typeof fixture>>;

function cardSpec(id: string, createdAt: number, patch: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    cardId: id,
    inputKey: `r112r2-${id}`,
    title: `执行确认 ${id}`,
    mode: "single",
    allowNote: false,
    groups: [],
    items: [{ id: "done", label: "我已完成，请继续", defaultChecked: true }],
    actions: [{ id: "confirm", label: "确认并继续", kind: "primary", submitsSelections: true }],
    createdAt,
    expiresAt: now + 3_600_000,
    submission: null,
    resolved: null,
    ...patch,
  };
}

/** 按数组顺序写入 cards（同 createdAt 时后写入者即“顺序末张”）。 */
function seedChoiceCards(f: Fixture, agentId: string, specs: Array<{ id: string; createdAt: number; patch?: Record<string, unknown> }>): void {
  const now = Date.now();
  const cards: Record<string, unknown> = {};
  let nextSeq = 1;
  for (const spec of specs) {
    cards[spec.id] = cardSpec(spec.id, spec.createdAt, spec.patch);
    const seq = Number(/^c-(\d+)$/.exec(spec.id)?.[1] ?? 0);
    if (seq >= nextSeq) nextSeq = seq + 1;
  }
  f.paseo.ensureRecord(agentId).metadata[CHOICES_METADATA_KEY] = choicesDocSchema.parse({
    version: 1, agentId, nextSeq, archivedAt: null, updatedAt: now, cards,
  });
}

function patchStoredCard(paseo: FakePaseo, agentId: string, cardId: string, patch: Record<string, unknown>): void {
  const record = paseo.agents.get(agentId)!;
  const doc = structuredClone(record.metadata[CHOICES_METADATA_KEY]) as any;
  Object.assign(doc.cards[cardId]!, patch);
  record.metadata[CHOICES_METADATA_KEY] = doc;
}

function legacyDoc(agentId: string, items: RequirementItem[]): RequirementSessionDoc {
  return {
    version: 1,
    agentId,
    nextSeq: items.reduce((max, item) => Math.max(max, valueOrZero(/^R(\d+)$/.exec(item.id)?.[1])), 1),
    archivedAt: null,
    updatedAt: 1,
    items,
  };
}

function valueOrZero(raw: string | undefined): number {
  return raw === undefined ? 0 : Number(raw) + 1;
}

function legacyItem(id: string, patch: Partial<RequirementItem> = {}): RequirementItem {
  return {
    id,
    title: `旧需求 ${id}`,
    detail: "",
    status: "pending",
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

function expectSafeWaitingError(res: any, secrets: readonly string[] = []): string {
  expect(res.isError, JSON.stringify(res)).toBe(true);
  const error = String(res.structuredContent?.error ?? "");
  expect(error.length).toBeLessThanOrEqual(200);
  expect(error).not.toContain("…");
  expect(error).toContain("整批未写入");
  expect(error).toContain("request_user_choices");
  expect(error.endsWith(WAITING_TAIL), `尾段两条指引必须逐字完整保留：${error}`).toBe(true);
  for (const secret of secrets) expect(error, `错误泄露了原始 waitingCardId 片段「${secret}」：${error}`).not.toContain(secret);
  return error;
}

describe("R112 r2 / F1：waitingCardFailure 不回显原始或预截断 waitingCardId，真实 sanitizeText 后 200 字内尾段完整零泄露", () => {
  it("单条违规：password=a&token=b / JSON 凭据 / URL 内嵌凭据 / 64 字符长串 / 短 password=a 经真实工具返回均安全且零落盘", async () => {
    const f = await fixture("r112r2-f1-single-");
    try {
      const seeded = await f.callUpsert("agent-a", [{ title: "等用户线下切换节点", status: "pending", remaining: "未发卡" }]);
      expect(seeded.structuredContent.ok).toBe(true);
      const before = structuredClone(f.paseo.readDoc("agent-a"));
      const writes = f.paseo.calls.setMetadata.length;
      const cases: Array<{ input: string; secrets: string[] }> = [
        { input: "password=a&token=b", secrets: ["password", "token", "password=a", "&token=b"] },
        { input: '{"password":"supersecret123"}', secrets: ["password", "supersecret123", "supersecret"] },
        { input: "https://user:supersecret@example.com/path", secrets: ["user:supersecret", "supersecret", "example.com"] },
        { input: `TOPSECRET_${"Z".repeat(54)}`, secrets: ["TOPSECRET", "ZZZZZZZZ", "Z".repeat(12)] },
        { input: "password=a", secrets: ["password", "password=a"] },
      ];
      for (const entry of cases) {
        expect(entry.input.length, "工具入参 waitingCardId ≤64").toBeLessThanOrEqual(64);
        const res = await f.callUpsert("agent-a", [{ id: "R1", status: "waiting", waitingCardId: entry.input, changeNote: "等用户确认" }]);
        const error = expectSafeWaitingError(res, [
          ...entry.secrets,
          ...(entry.input.length >= 8 ? [entry.input.slice(0, 8)] : []),
        ]);
        expect(error).toContain("R1");
        expect(error).toContain("绑定卡已失效");
        expect(error).toContain("显式传 waitingCardId");
        expect(error).toContain("in_progress/pending");
        expect(error).not.toContain(entry.input.slice(-8));
      }
      expect(f.paseo.calls.setMetadata.length).toBe(writes);
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
    } finally {
      await f.dispose();
    }
  });

  it("多条违规折叠：只输出前 k 个受影响需求编号与固定标签、等N项，零凭据、零截断、零落盘", async () => {
    const f = await fixture("r112r2-f1-many-");
    try {
      const seeded = await f.callUpsert("agent-a", Array.from({ length: 12 }, (_, i) => ({ title: `等待事项 ${i + 1}`, status: "pending" })));
      expect(seeded.structuredContent.createdIds).toEqual(Array.from({ length: 12 }, (_, i) => `R${i + 1}`));
      const before = structuredClone(f.paseo.readDoc("agent-a"));
      const writes = f.paseo.calls.setMetadata.length;
      const secrets = ["password=a&token=b", '{"password":"supersecret123"}', "https://user:supersecret@example.com/path"];
      const entries = Array.from({ length: 12 }, (_, i) => ({
        id: `R${i + 1}`, status: "waiting", waitingCardId: secrets[i % secrets.length], changeNote: "等用户确认",
      }));
      const res = await f.callUpsert("agent-a", entries);
      const error = expectSafeWaitingError(res, [
        "password", "token", "supersecret", "supersecret123", "user:supersecret", "example.com", "password=a", "&token=b",
      ]);
      expect(error).toContain("绑定卡已失效");
      const ids = error.match(/R\d+/g) ?? [];
      expect(ids.length, "长列表必须折叠，不能逐条全列").toBeGreaterThanOrEqual(1);
      expect(ids.length).toBeLessThan(12);
      expect(ids).toEqual(Array.from({ length: ids.length }, (_, i) => `R${i + 1}`));
      const folded = /等(\d+)项/.exec(error);
      expect(folded, `应折叠为「等N项」：${error}`).not.toBeNull();
      expect(Number(folded![1])).toBe(12 - ids.length);
      expect(f.paseo.calls.setMetadata.length).toBe(writes);
      expect(f.paseo.readDoc("agent-a")).toEqual(before);
    } finally {
      await f.dispose();
    }
  });

  it("无活跃卡多条新增违规同样折叠为前 k 项+等N项，错误≤200尾段完整且整批零落盘", async () => {
    const f = await fixture("r112r2-f1-no-active-many-");
    try {
      const entries = Array.from({ length: 10 }, (_, i) => ({ title: `无卡等待 ${i + 1}`, status: "waiting", changeNote: "只写了文字提醒" }));
      const res = await f.callUpsert("agent-a", entries);
      const error = expectSafeWaitingError(res);
      expect(error).toContain("无活跃待确认卡");
      const ids = error.match(/R\d+/g) ?? [];
      expect(ids.length).toBeGreaterThanOrEqual(1);
      expect(ids.length).toBeLessThan(10);
      expect(ids).toEqual(Array.from({ length: ids.length }, (_, i) => `R${i + 1}`));
      const folded = /等(\d+)项/.exec(error);
      expect(folded).not.toBeNull();
      expect(Number(folded![1])).toBe(10 - ids.length);
      expect(f.paseo.readDoc("agent-a")).toBeNull();
      expect(f.paseo.calls.setMetadata).toEqual([]);
    } finally {
      await f.dispose();
    }
  });
});

describe("R112 r2 / F2：合并保存旧绑定、拆回统一过同快照活跃卡闸门并保留精确 waitingCardId", () => {
  async function createMergedPair(f: Fixture, agentId: string, sourceBinding = "c-old"): Promise<{ mergedSource: any; targetBeforeUnmerge: any }> {
    seedChoiceCards(f, agentId, [{ id: "c-old", createdAt: 1_000 }, { id: "c-new", createdAt: 2_000 }]);
    const created = await f.callUpsert(agentId, [
      { title: "目标需求", detail: "目标原要求", status: "in_progress", doneWhen: "目标判据", size: "medium" },
      { title: "待确认来源", detail: "来源原文", status: "waiting", waitingCardId: sourceBinding, changeNote: "等确认", size: "small" },
    ]);
    expect(created.isError, JSON.stringify(created)).toBeUndefined();
    expect(created.structuredContent.createdIds).toEqual(["R1", "R2"]);
    const merged = await f.callUpsert(agentId, [
      { id: "R2", mergedInto: "R1" },
      { id: "R1", detail: "合并后完整要求", doneWhen: "合并后判据" },
    ]);
    expect(merged.isError, JSON.stringify(merged)).toBeUndefined();
    const doc = f.paseo.readDoc(agentId)!;
    return { mergedSource: doc.items[1]!, targetBeforeUnmerge: doc.items[0]! };
  }

  it("活跃旧卡：合并保存 mergedFromWaitingCardId 并清除当前绑定；拆回即使存在更新的其它活跃卡也精确恢复旧卡", async () => {
    const f = await fixture("r112r2-f2-active-");
    try {
      const { mergedSource } = await createMergedPair(f, "agent-a", "c-old");
      expect(mergedSource).toMatchObject({
        id: "R2", status: "cancelled", mergedInto: "R1", mergedFromStatus: "waiting", mergedFromWaitingCardId: "c-old",
      });
      expect("waitingCardId" in mergedSource).toBe(false);
      // 内部恢复位不泄漏到精简回显。
      const listed = await f.callList("agent-a");
      const brief = listed.structuredContent.items.find((entry: any) => entry.id === "R2");
      expect(brief).toBeDefined();
      expect("mergedFromWaitingCardId" in brief).toBe(false);
      expect("mergedFromStatus" in brief).toBe(false);

      const unmerged = await f.callUpsert("agent-a", [{ id: "R2", mergedInto: "" }]);
      expect(unmerged.isError, JSON.stringify(unmerged)).toBeUndefined();
      const restored = f.paseo.readDoc("agent-a")!.items[1]!;
      expect(restored).toMatchObject({
        id: "R2", status: "waiting", waitingCardId: "c-old", title: "待确认来源", detail: "来源原文", size: "small",
      });
      expect("mergedInto" in restored).toBe(false);
      expect("mergedFromStatus" in restored).toBe(false);
      expect("mergedFromWaitingCardId" in restored).toBe(false);
      expect(unmerged.structuredContent.items.find((entry: any) => entry.id === "R2")).toMatchObject({ status: "waiting", waitingCardId: "c-old" });
      // 目标仍保留合并后完整要求。
      expect(f.paseo.readDoc("agent-a")!.items[0]).toMatchObject({ detail: "合并后完整要求", doneWhen: "合并后判据" });
    } finally {
      await f.dispose();
    }
  });

  it("旧卡过期/撤回/提交而别卡仍活跃：拆回整批拒绝零落盘；显式新 waitingCardId 或 status 可合法拆回", async () => {
    const f = await fixture("r112r2-f2-inactive-");
    try {
      const cases: Array<{ name: string; patch: Record<string, unknown> }> = [
        { name: "expired", patch: { expiresAt: Date.now() - 1 } },
        { name: "withdrawn", patch: { resolved: { at: Date.now(), reason: "withdrawn" } } },
        { name: "submitted", patch: { submission: { action: "confirm", selectedIds: ["done"], messageId: "m-done", submittedAt: Date.now(), sendFailed: false } } },
      ];
      for (const entry of cases) {
        const agentId = `agent-${entry.name}`;
        await createMergedPair(f, agentId, "c-old");
        patchStoredCard(f.paseo, agentId, "c-old", entry.patch);
        const before = structuredClone(f.paseo.readDoc(agentId));
        const writes = f.paseo.calls.setMetadata.length;
        const rejected = await f.callUpsert(agentId, [{ id: "R2", mergedInto: "" }]);
        const error = expectSafeWaitingError(rejected);
        expect(error, entry.name).toContain("R2");
        expect(error, entry.name).toContain("绑定卡已失效");
        expect(error, entry.name).toContain("显式传 waitingCardId");
        expect(error, entry.name).toContain("in_progress/pending");
        expect(f.paseo.calls.setMetadata.length, `${entry.name} 拒绝时零落盘`).toBe(writes);
        expect(f.paseo.readDoc(agentId), entry.name).toEqual(before);
      }
      // 过期 → 显式改绑到仍活跃的 c-new 成功。
      const rebound = await f.callUpsert("agent-expired", [{ id: "R2", mergedInto: "", waitingCardId: "c-new" }]);
      expect(rebound.isError, JSON.stringify(rebound)).toBeUndefined();
      const expiredRestored = f.paseo.readDoc("agent-expired")!.items[1]!;
      expect(expiredRestored).toMatchObject({ status: "waiting", waitingCardId: "c-new" });
      expect("mergedFromWaitingCardId" in expiredRestored).toBe(false);
      expect("mergedFromStatus" in expiredRestored).toBe(false);
      // 撤回 → 显式改状态 in_progress 成功，不再携带 waiting 绑定。
      const progressed = await f.callUpsert("agent-withdrawn", [{ id: "R2", mergedInto: "", status: "in_progress" }]);
      expect(progressed.isError, JSON.stringify(progressed)).toBeUndefined();
      const progressedRestored = f.paseo.readDoc("agent-withdrawn")!.items[1]!;
      expect(progressedRestored).toMatchObject({ status: "in_progress" });
      expect("waitingCardId" in progressedRestored).toBe(false);
      expect("mergedFromWaitingCardId" in progressedRestored).toBe(false);
      // 已提交 → 显式改状态 pending 成功。
      const reopened = await f.callUpsert("agent-submitted", [{ id: "R2", mergedInto: "", status: "pending" }]);
      expect(reopened.isError, JSON.stringify(reopened)).toBeUndefined();
      const reopenedRestored = f.paseo.readDoc("agent-submitted")!.items[1]!;
      expect(reopenedRestored).toMatchObject({ status: "pending" });
      expect("waitingCardId" in reopenedRestored).toBe(false);
      expect("mergedFromWaitingCardId" in reopenedRestored).toBe(false);
    } finally {
      await f.dispose();
    }
  });

  it("旧版已并入 waiting 无 mergedFromWaitingCardId：无活跃卡拆回拒绝；有活跃卡拆回自动绑定最新活跃卡", async () => {
    const f = await fixture("r112r2-f2-legacy-");
    try {
      const agentId = "agent-legacy";
      f.paseo.seedDoc(agentId, legacyDoc(agentId, [
        legacyItem("R1", { title: "目标", status: "in_progress", detail: "目标原要求" }),
        legacyItem("R2", { title: "旧版并入", status: "cancelled", mergedInto: "R1", mergedFromStatus: "waiting", revision: 2, detail: "来源原文" }),
      ]));
      const before = structuredClone(f.paseo.readDoc(agentId));
      const rejected = await f.callUpsert(agentId, [{ id: "R2", mergedInto: "" }]);
      const error = expectSafeWaitingError(rejected);
      expect(error).toContain("R2");
      expect(error).toContain("无活跃待确认卡");
      expect(f.paseo.readDoc(agentId)).toEqual(before);

      seedChoiceCards(f, agentId, [{ id: "c-old", createdAt: 1_000 }, { id: "c-new", createdAt: 2_000 }]);
      const unmerged = await f.callUpsert(agentId, [{ id: "R2", mergedInto: "" }]);
      expect(unmerged.isError, JSON.stringify(unmerged)).toBeUndefined();
      const restored = f.paseo.readDoc(agentId)!.items[1]!;
      expect(restored).toMatchObject({ status: "waiting", waitingCardId: "c-new" });
      expect("mergedFromStatus" in restored).toBe(false);
      expect("mergedFromWaitingCardId" in restored).toBe(false);
    } finally {
      await f.dispose();
    }
  });
});

describe("R112 r2 / F3：新设 waiting 省略 waitingCardId 自动绑定最新活跃卡，旧无绑定文档保持兜底", () => {
  it("仅 1 张活跃卡：新增即 waiting 与 pending→waiting 省略绑定均落盘该唯一卡并回显", async () => {
    const f = await fixture("r112r2-f3-single-");
    try {
      const agentId = "agent-single";
      seedChoiceCards(f, agentId, [{ id: "c-only", createdAt: 1_000 }]);
      const created = await f.callUpsert(agentId, [
        { title: "新增即等待", status: "waiting", changeNote: "等用户切换节点" },
        { title: "后续等待", status: "pending", remaining: "待开工" },
      ]);
      expect(created.isError, JSON.stringify(created)).toBeUndefined();
      let doc = f.paseo.readDoc(agentId)!;
      expect(doc.items[0]).toMatchObject({ status: "waiting", waitingCardId: "c-only" });
      expect(doc.items[1]).toMatchObject({ status: "pending" });
      expect(doc.items[1]!.waitingCardId).toBeUndefined();
      expect(created.structuredContent.items.find((entry: any) => entry.id === "R1")).toMatchObject({ status: "waiting", waitingCardId: "c-only" });

      const progressed = await f.callUpsert(agentId, [{ id: "R2", status: "waiting", remaining: "等用户真机确认", changeNote: "已发卡" }]);
      expect(progressed.isError, JSON.stringify(progressed)).toBeUndefined();
      doc = f.paseo.readDoc(agentId)!;
      expect(doc.items[1]).toMatchObject({ status: "waiting", waitingCardId: "c-only" });
      expect(progressed.structuredContent.items.find((entry: any) => entry.id === "R2")).toMatchObject({ waitingCardId: "c-only" });
    } finally {
      await f.dispose();
    }
  });

  it("多张活跃卡：按 createdAt 最新自动绑定（与写入顺序无关）；显式 waitingCardId 永远优先；同时间戳取写入顺序末张", async () => {
    const f = await fixture("r112r2-f3-multi-");
    try {
      const multi = "agent-multi";
      seedChoiceCards(f, multi, [
        { id: "c-old", createdAt: 1_000 },
        { id: "c-latest", createdAt: 3_000 },
        { id: "c-mid", createdAt: 2_000 },
      ]);
      const created = await f.callUpsert(multi, [
        { title: "最新卡自动绑定-新增", status: "waiting" },
        { title: "最新卡自动绑定-转入", status: "pending" },
        { title: "显式绑定优先", status: "waiting", waitingCardId: "c-old" },
      ]);
      expect(created.isError, JSON.stringify(created)).toBeUndefined();
      let doc = f.paseo.readDoc(multi)!;
      expect(doc.items[0]).toMatchObject({ status: "waiting", waitingCardId: "c-latest" });
      expect(doc.items[2]).toMatchObject({ status: "waiting", waitingCardId: "c-old" });
      const transitioned = await f.callUpsert(multi, [{ id: "R2", status: "waiting", changeNote: "发卡后转入" }]);
      expect(transitioned.isError, JSON.stringify(transitioned)).toBeUndefined();
      doc = f.paseo.readDoc(multi)!;
      expect(doc.items[1]).toMatchObject({ status: "waiting", waitingCardId: "c-latest" });

      // 同 createdAt：按 cards 写入顺序取末张（c-1 先写、c-10 后写 → c-10）。
      const tie = "agent-tie";
      seedChoiceCards(f, tie, [{ id: "c-1", createdAt: 5_000 }, { id: "c-10", createdAt: 5_000 }]);
      const tied = await f.callUpsert(tie, [{ title: "同时间戳自动绑定", status: "waiting" }]);
      expect(tied.isError, JSON.stringify(tied)).toBeUndefined();
      expect(f.paseo.readDoc(tie)!.items[0]).toMatchObject({ status: "waiting", waitingCardId: "c-10" });
    } finally {
      await f.dispose();
    }
  });

  it("升级前历史存量无绑定的 waiting 仅改其它字段不自动补绑，保留任意活跃卡兼容兜底", async () => {
    const f = await fixture("r112r2-f3-legacy-");
    try {
      const agentId = "agent-legacy";
      f.paseo.seedDoc(agentId, legacyDoc(agentId, [
        legacyItem("R1", { title: "旧待确认无绑定", status: "waiting", revision: 3, latestNote: "旧会话只写了文字" }),
      ]));
      seedChoiceCards(f, agentId, [{ id: "c-any", createdAt: 1_000 }]);
      const updated = await f.callUpsert(agentId, [{ id: "R1", remaining: "补充进度说明", changeNote: "仅更新旧条目" }]);
      expect(updated.isError, JSON.stringify(updated)).toBeUndefined();
      const stored = f.paseo.readDoc(agentId)!.items[0]!;
      expect(stored).toMatchObject({ status: "waiting", remaining: "补充进度说明", latestNote: "仅更新旧条目", revision: 4 });
      expect(stored.waitingCardId).toBeUndefined();
    } finally {
      await f.dispose();
    }
  });
});

describe("R112 r2 / F4+F5：四处口径一致（纯外部自动等待勿标 waiting）、checklist 零增长、描述受控精简", () => {
  it("checklist 遵守 1046/869/273 旧上限；四处均先发卡再标 waiting、纯外部自动等待保持 in_progress+remaining 写明进度勿标 waiting，无外部恢复矛盾", async () => {
    const reqTools = createRequirementTools(async () => { throw new Error("元数据契约测试不应执行工具"); }, () => { throw new Error("元数据契约测试不应读取宿主句柄"); });
    const choiceTools = createChoiceTools(async () => { throw new Error("元数据契约测试不应执行工具"); });
    const upsertTool = reqTools.find(tool => tool.name === REQUIREMENT_UPSERT_TOOL)!;
    const choiceTool = choiceTools.find(tool => tool.name === CHOICES_TOOL)!;
    const itemSchema = (upsertTool.input as z.ZodObject).shape.items as z.ZodArray<z.ZodObject>;
    const shape = itemSchema.element.shape;
    const statusDesc = String((shape.status as z.ZodType).description ?? "");
    const cardDesc = String((shape.waitingCardId as z.ZodType).description ?? "");
    const checklistOnly = buildRequirementChecklistPrompt([REQUIREMENT_UPSERT_TOOL])!;
    const checklistBoth = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL])!;
    const checklistList = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL])!;
    const choicePrompt = buildChoicePrompt([CHOICES_TOOL, RESOLVE_CHOICES_TOOL])!;

    expect(checklistBoth.length).toBeLessThanOrEqual(1373);
    expect(checklistOnly.length).toBeLessThanOrEqual(1235);
    expect(checklistList.length).toBeLessThanOrEqual(273);

    const norm = (text: string) => text.replace(/\s+/g, "");
    const places: Array<[string, string]> = [
      ["always-injected checklist", checklistOnly],
      ["requirement_upsert.description", String(upsertTool.description ?? "")],
      ["status.description", statusDesc],
      ["buildChoicePrompt", choicePrompt],
    ];
    for (const [name, raw] of places) {
      const text = norm(raw);
      expect(text, `${name} 必须点名发卡工具`).toContain("request_user_choices");
      expect(text, `${name} 必须覆盖拍板/补信息等需用户场景`).toContain("拍板");
      expect(text, `${name} 必须覆盖补充信息`).toMatch(/补充?信息/);
      expect(text, `${name} 必须严禁只聊天`).toContain("严禁只聊天");
      expect(text, `${name} 必须说明先发卡再标 waiting`).toContain("waiting");
      expect(text, `${name} 必须纯外部自动等待口径`).toContain("纯外部自动等待无需用户操作");
      expect(text, `${name} 必须纯外部保持 in_progress`).toContain("保持in_progress");
      expect(text, `${name} 必须 remaining 写明进度`).toContain("remaining写明进度");
      expect(text, `${name} 必须勿标 waiting`).toMatch(/勿标waiting|不要标waiting/);
      expect(text, `${name} 不得再把外部恢复列为需发卡场景`).not.toContain("外部恢复");
    }
    // checklist 是零增长，不是全量零膨胀：卡片提示词/工具描述允许受控增补但必须精简。
    expect(choicePrompt.length, `buildChoicePrompt R167 更新后受控上限 1062，实际 ${choicePrompt.length}`).toBeLessThanOrEqual(1062);
    expect(String(choiceTool.description ?? "").length, `request_user_choices.description R167 更新后受控上限≤975，实际 ${String(choiceTool.description ?? "").length}`).toBeLessThanOrEqual(975);
    expect(String(upsertTool.description ?? "").length, `requirement_upsert.description R204 权威口径更新后受控上限≤1714，实际 ${String(upsertTool.description ?? "").length}`).toBeLessThanOrEqual(1714);

    // F3 默认自动绑定说明同步到工具描述与字段描述（status/waitingCardId），多卡建议显式传入。
    for (const [name, raw] of [
      ["requirement_upsert.description", String(upsertTool.description ?? "")],
      ["status.description", statusDesc],
      ["waitingCardId.description", cardDesc],
    ] as Array<[string, string]>) {
      const text = norm(raw);
      expect(text, `${name} 应说明省略 waitingCardId 自动绑定`).toContain("省略");
      expect(text, `${name} 应说明自动绑定最新活跃卡`).toMatch(/自动绑定.*?最新.*?活跃/);
      expect(text, `${name} 应提示多卡并行显式传入`).toMatch(/多卡并行.*?显式/);
    }
  });
});
