/**
 * 派单145-C3：共享脱敏只作用于日志/错误/显示出口，绝不改写用户正文、目标全文与需求内容。
 * 这里用三条真实持久化路径（批注草稿 AnnotationStore、目标 GoalEngine.control 事务、
 * 需求 RequirementService.upsert）往返含绝对路径/邮箱/类凭据文本的正文，断言逐字保留。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AnnotationStore } from "../../shared/store.ts";
import { parseGoalDoc, GoalEngine, type GoalPaseoApi } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { RequirementStore } from "../../server/requirements/store.ts";
import { RequirementService } from "../../server/requirements/service.ts";
import { withPages } from "../goal/helpers/timeline-pages.ts";
import { sanitizeError } from "../../shared/sanitize.ts";

const BODY = "请检查 C:\\Users\\O'Brien\\My Docs\\plan.md、/home/o'brien/private/notes.txt 与 https://example.com/a/b?x=1；PGPASSWORD=syntheticPGPassw0rd123 只是示例文本；联系 sentinel.person@example.invalid";

test("派单145-C3: 批注正文、目标全文、需求内容经真实持久化原样保留，绝不经日志/错误脱敏改写", async () => {
  // 对照：同一文本若作为日志/错误输出会被遮罩（证明下面的“原样保留”不是脱敏失效）。
  const asError = sanitizeError(new Error(BODY));
  assert.ok(!asError.includes("O'Brien") && !asError.includes("syntheticPGPassw0rd123") && !asError.includes("sentinel.person@example.invalid"), asError);

  // 1) 批注草稿：真实 AnnotationStore 写入持久化并生成汇总附件正文。
  let diskRaw: string | null = null;
  const annotations = new AnnotationStore({ read: () => diskRaw, write: value => { diskRaw = value; } }, () => "note-1", () => 7);
  const scope = { serverId: "local", agentId: "a", workspaceId: "ws" };
  const note = annotations.add(scope, { messageId: "m1", rowId: "r1", start: 0, end: 2, quote: "原文", prefix: "", suffix: "" }, BODY);
  assert.equal(note.question, BODY, "批注正文原样保留");
  assert.ok(diskRaw!.includes(JSON.stringify(BODY).slice(1, -1)), "批注落盘 JSON 保留原文（仅 JSON 转义）");
  assert.ok(annotations.submissionText(scope)?.includes(BODY), "批注汇总附件正文保留原文");

  // 2) 目标全文：真实 GoalEngine.control(set/update) 串行事务写 metadata，正文逐字保留。
  const agents = new Map<string, any>([["a", { id: "a", provider: "claude", model: "m1", status: "idle", metadata: {}, labels: {}, backgroundWork: { count: 0 }, waitingOn: 0, localWaitingOn: 0, pendingPermissions: [] }]]);
  const sends: string[] = [];
  const api: GoalPaseoApi = {
    agents: {
      ref(agentId: string) {
        return {
          async refresh() { const r = agents.get(agentId); return r ? { agent: { ...r, metadata: { ...r.metadata } } } : null; },
          async send(text: string) { sends.push(text); },
          async setMetadata(patch: Record<string, unknown>) { const r = agents.get(agentId)!; for (const [k, v] of Object.entries(patch)) { if (v === null) delete r.metadata[k]; else r.metadata[k] = v; } },
          timeline: withPages({ async refetch() { return { entries: [] }; } }),
        };
      },
      async list() { return { entries: [], pageInfo: { hasMore: false } }; },
    },
  };
  const tx = new MetadataTransactionManager(api.agents);
  const engine = new GoalEngine({ tx, paseo: api, log: () => {} });
  try {
    await engine.control({ agentId: "a", action: "set", text: BODY, notify: false });
    const setDoc = parseGoalDoc(agents.get("a")!.metadata, "a");
    assert.equal(setDoc?.text, BODY, "目标全文 set 原样保留");
    assert.equal(sends.length, 0, "notify:false 不发消息");
    const updated = BODY + "（补充：保留 /home/o'brien/private/notes.txt）";
    await engine.control({ agentId: "a", action: "update", text: updated, notify: false });
    const updateDoc = parseGoalDoc(agents.get("a")!.metadata, "a");
    assert.equal(updateDoc?.text, updated, "目标全文 update 原样保留");
    assert.equal(updateDoc?.history?.at(-1)?.text, updated, "修订历史保留原文");
  } finally {
    await engine.dispose();
    await tx.dispose();
  }

  // 3) 需求内容：真实 RequirementStore + RequirementService.upsert 写 metadata 并 includeDetail 读回。
  const records = new Map<string, Record<string, unknown>>();
  const access = {
    ref(agentId: string) {
      return {
        async refresh() { const metadata = records.get(agentId); return metadata ? { agent: { id: agentId, metadata: { ...metadata } } } : null; },
        async setMetadata(patch: Record<string, unknown>) { const metadata = records.get(agentId) ?? {}; for (const [k, v] of Object.entries(patch)) { if (v === null) delete metadata[k]; else metadata[k] = v; } records.set(agentId, metadata); },
      };
    },
  };
  const reqStore = new RequirementStore(access as any);
  const requirements = new RequirementService(reqStore);
  try {
    await requirements.start();
    const result = await requirements.upsert("a", [{ title: "正文保留", detail: BODY, doneWhen: "读回逐字一致" }]);
    assert.equal(result.ok, true);
    const listed = await requirements.list("a", "all", { includeDetail: true });
    const item = listed.items.find(entry => entry.title === "正文保留");
    assert.ok(item && "detail" in item, "includeDetail 返回完整条目");
    assert.equal(item.detail, BODY, "需求 detail 原样保留");
    const raw = JSON.stringify(records.get("a") ?? {});
    assert.ok(raw.includes("O'Brien") && raw.includes("syntheticPGPassw0rd123") && raw.includes("sentinel.person@example.invalid"), "需求 metadata 原文未被脱敏器改写");
  } finally {
    await reqStore.dispose();
  }
});
