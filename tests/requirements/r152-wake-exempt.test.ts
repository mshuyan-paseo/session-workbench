import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  METADATA_KEY,
  requirementItemSchema,
  requirementSessionSchema,
  type RequirementItem,
} from "../../shared/contracts";
import {
  computeRequirementNudges,
  requirementViewOf,
  toRequirementBriefItem,
} from "../../shared/requirements";
import {
  judgeRequirementWake,
  type RequirementWakeFacts,
  type RequirementWakeItemFact,
} from "../../shared/requirement-wake";
import { buildRequirementChecklistPrompt, REQUIREMENT_UPSERT_TOOL } from "../../server/requirements/agent-tools";
import { RequirementService } from "../../server/requirements/service";
import { RequirementStore } from "../../server/requirements/store";
import { MetadataTransactionManager } from "../../server/metadata-tx";
import { createFakePaseo, fixture } from "./helpers";

/**
 * R152：总括父需求 / 等外部窗口需求的显式确定性免催派豁免（wakeExempt），
 * 以及 R126 跨插件投影/租约耦合彻底退役的共享契约与工具面回归。
 */

const T0 = 1_000_000;
const THRESHOLD = 300_000;

function item(id: string, over: Partial<RequirementItem> = {}): RequirementItem {
  return {
    id,
    title: `需求 ${id}`,
    detail: `需求 ${id} 的完整说明`,
    status: "pending",
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function wakeItem(id: string, over: Partial<RequirementWakeItemFact> = {}): RequirementWakeItemFact {
  return {
    id,
    title: `需求 ${id}`,
    status: "pending",
    effectiveBlockedBy: [],
    revision: 1,
    ...over,
  };
}

function facts(over: Partial<RequirementWakeFacts> = {}): RequirementWakeFacts {
  return {
    goal: { visible: true, paused: false, stopped: false, lastTurnOutcome: "completed" },
    main: { settled: true },
    turn: { endedNormally: true, handledRequirementIds: [], turnId: "T1" },
    user: { justMessaged: false },
    requirements: [],
    activeChoiceCardIds: [],
    children: [],
    observation: { directoryOk: true, localComplete: true, remotes: [] },
    previous: { remindedFingerprint: null },
    quietGuard: { since: T0, now: T0 + THRESHOLD, idleThresholdMs: THRESHOLD },
    ...over,
  };
}

describe("R152 wakeExempt 共享契约与旧数据兼容", () => {
  it("requirementItemSchema 仅接受 umbrella/window_wait；缺省旧条目自然为未豁免", () => {
    expect(requirementItemSchema.safeParse(item("R1")).success).toBe(true);
    expect(requirementItemSchema.parse(item("R1")).wakeExempt).toBeUndefined();
    expect(requirementItemSchema.parse(item("R1", { wakeExempt: "umbrella" })).wakeExempt).toBe("umbrella");
    expect(requirementItemSchema.parse(item("R2", { wakeExempt: "window_wait" })).wakeExempt).toBe("window_wait");
    expect(requirementItemSchema.safeParse({ ...item("R3"), wakeExempt: "title-guess" }).success).toBe(false);
    expect(requirementItemSchema.safeParse({ ...item("R3"), wakeExempt: "" }).success).toBe(false);
    const legacyDoc = requirementSessionSchema.parse({
      version: 1, agentId: "legacy-agent", nextSeq: 3, archivedAt: null, updatedAt: 1,
      items: [item("R1"), item("R2", { status: "waiting" })],
    });
    expect(legacyDoc.items.every(entry => entry.wakeExempt === undefined)).toBe(true);
  });

  it("toRequirementBriefItem / requirementViewOf 透出 wakeExempt（未设置不输出该键）", () => {
    const exempt = toRequirementBriefItem(item("R1", { wakeExempt: "umbrella" }));
    expect(exempt.wakeExempt).toBe("umbrella");
    const plain = toRequirementBriefItem(item("R2"));
    expect("wakeExempt" in plain).toBe(false);
    const view = requirementViewOf({
      items: [item("R1", { wakeExempt: "window_wait" }), item("R2")],
      archivedAt: null, updatedAt: 1,
    });
    expect(view.items[0]!.wakeExempt).toBe("window_wait");
    expect(view.items[1]!.wakeExempt).toBeUndefined();
  });

  it("工具 schema、工具描述与精简系统提示词同步说明 wakeExempt（不膨胀）", async () => {
    const f = await fixture("r152-prompt-");
    try {
      expect(f.upsert.input.safeParse({ items: [{ title: "总括父需求", wakeExempt: "umbrella" }] }).success).toBe(true);
      expect(f.upsert.input.safeParse({ items: [{ title: "等外部窗口", wakeExempt: "window_wait" }] }).success).toBe(true);
      expect(f.upsert.input.safeParse({ items: [{ id: "R1", wakeExempt: null }] }).success).toBe(true);
      expect(f.upsert.input.safeParse({ items: [{ title: "非法值", wakeExempt: "umbrella " }] }).success).toBe(false);
      expect(f.upsert.input.safeParse({ items: [{ title: "非法值", wakeExempt: "guess-by-title" }] }).success).toBe(false);
      expect(String((f.upsert as any).description)).toContain("wakeExempt");
      const prompt = buildRequirementChecklistPrompt(["requirement_list", REQUIREMENT_UPSERT_TOOL])!;
      expect(prompt).toContain("wakeExempt");
      expect(prompt).toContain("umbrella");
      expect(prompt).toContain("window_wait");
      // 只补一句用法说明：提示词行数/体积保持精简，不放飞成长篇。
      expect(prompt.split("\n").length).toBeLessThanOrEqual(10);
      expect(prompt.length).toBeLessThan(1600);
    } finally {
      await f.dispose();
    }
  });
});

describe("R152 wakeExempt 存储往返：设置、改类、null 清除、旧数据读取", () => {
  it("requirement_upsert 接受 wakeExempt 并落盘；requirement_list 精简回显自然透出；null 清除字段", async () => {
    const f = await fixture("r152-exempt-store-");
    try {
      const created = await f.callUpsert("agent-r152", [{ title: "总括父需求", wakeExempt: "umbrella" }]);
      expect(created.isError).toBeUndefined();
      expect(JSON.parse(created.text).items[0]).toMatchObject({ id: "R1", wakeExempt: "umbrella" });
      let doc = f.paseo.readDoc("agent-r152")!;
      expect(doc.items[0]!.wakeExempt).toBe("umbrella");

      const second = await f.callUpsert("agent-r152", [
        { title: "等外部窗口", wakeExempt: "window_wait" },
        { title: "普通需求" },
      ]);
      expect(second.isError).toBeUndefined();
      doc = f.paseo.readDoc("agent-r152")!;
      expect(doc.items.map(entry => entry.wakeExempt)).toEqual(["umbrella", "window_wait", undefined]);
      expect("wakeExempt" in doc.items[2]!).toBe(false);

      const listed = await f.callList("agent-r152");
      const listedPayload = JSON.parse(listed.text);
      const byId = new Map<string, any>(listedPayload.items.map((entry: any) => [entry.id, entry]));
      expect(byId.get("R1").wakeExempt).toBe("umbrella");
      expect(byId.get("R2").wakeExempt).toBe("window_wait");
      expect("wakeExempt" in byId.get("R3")).toBe(false);

      const changed = await f.callUpsert("agent-r152", [{ id: "R1", wakeExempt: "window_wait" }]);
      expect(changed.isError).toBeUndefined();
      expect(f.paseo.readDoc("agent-r152")!.items[0]!.wakeExempt).toBe("window_wait");

      const cleared = await f.callUpsert("agent-r152", [{ id: "R1", wakeExempt: null }]);
      expect(cleared.isError).toBeUndefined();
      const clearedItem = f.paseo.readDoc("agent-r152")!.items[0]!;
      expect(clearedItem.wakeExempt).toBeUndefined();
      expect("wakeExempt" in clearedItem).toBe(false);
      const brief = JSON.parse(cleared.text).items[0];
      expect("wakeExempt" in brief).toBe(false);
      const afterClear = JSON.parse((await f.callList("agent-r152")).text).items.find((entry: any) => entry.id === "R1");
      expect("wakeExempt" in afterClear).toBe(false);

      const full = await f.callList("agent-r152", { includeDetail: true, ids: ["R2"] });
      expect(JSON.parse(full.text).items[0].wakeExempt).toBe("window_wait");
    } finally {
      await f.dispose();
    }
  });

  it("服务层拒绝非法 wakeExempt 整批零落盘；旧存储缺省字段照常读取", async () => {
    const paseo = createFakePaseo();
    const service = new RequirementService(new RequirementStore(paseo.api.agents as any, new MetadataTransactionManager(paseo.api.agents as any)));
    try {
      await expect(service.upsert("svc-r152", [{ title: "坏值", wakeExempt: "by-title" as any }])).rejects.toThrow(/wakeExempt/);
      expect(paseo.readDoc("svc-r152")).toBeNull();
      // 旧存储数据（无 wakeExempt 字段）自然按未豁免读取。
      paseo.seedDoc("svc-r152", {
        version: 1, agentId: "svc-r152", nextSeq: 4, archivedAt: null, updatedAt: 1,
        items: [item("R1", { latestNote: "旧数据" }), item("R2", { status: "in_progress" })],
      });
      const listed = await service.list("svc-r152");
      expect(listed.items).toHaveLength(2);
      expect(listed.items.every(entry => !("wakeExempt" in entry))).toBe(true);
      const stored = paseo.readDoc("svc-r152")!;
      expect(stored.items.every(entry => entry.wakeExempt === undefined)).toBe(true);
    } finally {
      await service.dispose();
    }
  });

  it("requirement_list RPC/视图路径保留 wakeExempt 字段", () => {
    const raw = {
      [METADATA_KEY]: {
        version: 1, agentId: "view-r152", nextSeq: 2, archivedAt: null, updatedAt: 2,
        items: [item("R1", { wakeExempt: "umbrella" }), item("R2", { wakeExempt: "window_wait" })],
      },
    };
    const parsed = requirementSessionSchema.parse(raw[METADATA_KEY]);
    expect(parsed.items.map(entry => entry.wakeExempt)).toEqual(["umbrella", "window_wait"]);
  });
});

describe("R152 纯判定：wakeExempt 豁免空着需求催派，waiting 失联守卫不受影响", () => {
  it("umbrella 与 window_wait 均不进空着列表；全部剩余开放需求均豁免时彻底静默", () => {
    const d = judgeRequirementWake(facts({
      requirements: [
        wakeItem("R1", { status: "in_progress", wakeExempt: "umbrella", title: "总括父需求" }),
        wakeItem("R2", { status: "pending", wakeExempt: "window_wait", title: "等外部窗口" }),
      ],
    }));
    expect(d.action).toBe("silent");
    expect(d.emptyIds).toEqual([]);
    expect(d.verdicts.find(v => v.id === "R1")?.state).toBe("wake_exempt");
    expect(d.verdicts.find(v => v.id === "R2")?.state).toBe("wake_exempt");
    expect(d.fingerprint).toBeNull();
    expect(d.text).toBeUndefined();
  });

  it("混合情形：只对未豁免可推进需求催派并列出；标题含总括/窗口字样但无字段仍照常催派", () => {
    const exemptOnly = judgeRequirementWake(facts({
      requirements: [
        wakeItem("R1", { wakeExempt: "umbrella", title: "阶段总括" }),
        wakeItem("R2", { wakeExempt: "window_wait", title: "等待外部窗口发布" }),
      ],
    }));
    expect(exemptOnly.action).toBe("silent");
    expect(exemptOnly.emptyIds).toEqual([]);

    const mixed = judgeRequirementWake(facts({
      requirements: [
        wakeItem("R1", { status: "in_progress", wakeExempt: "umbrella" }),
        wakeItem("R2", { wakeExempt: "window_wait" }),
        wakeItem("R3", { title: "普通未豁免小项" }),
        wakeItem("R4", { title: "标题像总括但不是字段" }),
      ],
    }));
    expect(mixed.action).toBe("remind");
    expect(mixed.reason).toBe("empty_requirements");
    expect(mixed.emptyIds).toEqual(["R3", "R4"]);
    expect(mixed.text).toContain("- R3");
    expect(mixed.text).toContain("- R4");
    expect(mixed.text).not.toContain("- R1");
    expect(mixed.text).not.toContain("- R2");
  });

  it("wakeExempt 仅豁免空着催派：waiting 无活跃卡仍按 R112 立即点名", () => {
    const d = judgeRequirementWake(facts({
      requirements: [wakeItem("R9", { status: "waiting", wakeExempt: "umbrella", title: "总括但卡片已失联" })],
      activeChoiceCardIds: [],
    }));
    expect(d.action).toBe("remind");
    expect(d.reason).toBe("waiting_without_card");
    expect(d.waitingWithoutCardIds).toEqual(["R9"]);
    expect(d.text).toContain("待确认失联");
    expect(d.text).toContain("- R9");
  });
});

describe("R152 nudges 顺序提醒同步尊重 wakeExempt", () => {
  it("豁免候选不触发「有更小可推进 pending 尚未开始」误催；普通未豁免小项仍按既有规则提醒", () => {
    const nudges = computeRequirementNudges([
      item("R1", { title: "总括父需求", status: "in_progress", size: "large", wakeExempt: "umbrella" }),
      item("R2", { title: "等外部窗口", status: "pending", size: "small", wakeExempt: "window_wait" }),
      item("R3", { title: "普通小项", status: "pending", size: "small" }),
    ]);
    const order = nudges.filter(line => line.startsWith("顺序提醒"));
    expect(order).toHaveLength(1);
    expect(order[0]).toContain("R3");
    expect(order[0]).not.toContain("R2");
  });

  it("不因豁免项是更小 pending 而误催未豁免大项；普通未豁免大项+普通小项仍照常提醒", () => {
    const onlyExemptSmaller = computeRequirementNudges([
      item("R1", { status: "in_progress", size: "large" }),
      item("R2", { status: "pending", size: "small", wakeExempt: "window_wait" }),
    ]);
    expect(onlyExemptSmaller.filter(line => line.startsWith("顺序提醒"))).toEqual([]);

    const normalPairs = computeRequirementNudges([
      item("R1", { status: "in_progress", size: "large" }),
      item("R2", { status: "pending", size: "small" }),
    ]);
    expect(normalPairs.some(line => line.startsWith("顺序提醒") && line.includes("R2"))).toBe(true);
  });

  it("全量顺序视图下豁免的 in_progress 总括不会催派已豁免项", () => {
    const nudges = computeRequirementNudges([
      item("R1", { status: "in_progress", size: "large", wakeExempt: "umbrella" }),
      item("R2", { status: "pending", size: "small", wakeExempt: "window_wait" }),
    ]);
    expect(nudges.filter(line => line.startsWith("顺序提醒"))).toEqual([]);
  });
});

describe("R152 R126 物理退役：导出与生产源码不再保留投影/租约耦合", () => {
  it("shared/requirement-wake 不再导出 R126 投影/租约常量、类型构造函数与 resolver；仅保留 R152 常量", async () => {
    const mod: Record<string, unknown> = await import("../../shared/requirement-wake.ts");
    for (const retired of [
      "REQUIREMENT_WAKE_PROJECTION_METADATA_KEY",
      "REQUIREMENT_WAKE_LEASE_METADATA_KEY",
      "REQUIREMENT_WAKE_PROJECTION_SCHEMA",
      "REQUIREMENT_WAKE_LEASE_SCHEMA",
      "REQUIREMENT_WAKE_SUPPRESS_CAPABILITY",
      "REQUIREMENT_WAKE_PROJECTION_CAPABILITIES",
      "REQUIREMENT_WAKE_PROJECTION_TTL_MS",
      "REQUIREMENT_WAKE_PROJECTION_REFRESH_MARGIN_MS",
      "REQUIREMENT_WAKE_LEASE_MAX_TTL_MS",
      "REQUIREMENT_WAKE_LEASE_EXPIRY_MARGIN_MS",
      "REQUIREMENT_WAKE_LEASE_MAX_FUTURE_SKEW_MS",
      "buildRequirementWakeProjection",
      "parseRequirementWakeProjection",
      "readRequirementWakeLease",
      "normalizeStrictPlainJsonObject",
      "readSafeOwnDataProperty",
      "resolveRequirementWakeLeasePayload",
    ]) {
      expect(retired in mod, `${retired} 必须已物理删除`).toBe(false);
    }
    expect(mod.REQUIREMENT_WAKE_QUIET_GUARD_IDLE_MS).toBe(THRESHOLD);
    expect(mod.REQUIREMENT_WAKE_QUIET_IDLE_MS).toBe(THRESHOLD);
  });

  it("引擎/运行时/目标契约/需求唤醒模块源码不再出现 R126 投影键、租约键与让位死分支符号", () => {
    const sources = [
      "shared/requirement-wake.ts",
      "shared/goal/runtime.ts",
      "shared/goal/contracts.ts",
      "server/goal/engine.ts",
      "server/goal/wake-bootstrap.ts",
      "index.server.ts",
    ];
    const forbidden = [
      "session-workbench-requirement-wake",
      "cross-host-orchestrator-requirement-wake-lease",
      "REQUIREMENT_WAKE_PROJECTION",
      "REQUIREMENT_WAKE_LEASE",
      "requirementWakeLeaseUntil",
      "requirementProjectionRefreshAt",
      "leaseBlockedGuardMessageId",
      "readRequirementWakeLease",
      "resolveRequirementWakeLeasePayload",
      "downgradeMergedAskForLease",
      "hasDispatchableWork",
      "emptyWakeEligible",
      "suppressEmptyRequirements",
      "emptyRequirementsSuppressed",
      "waitingOnlyText",
      "textHasEmptySegment",
      "textHasWaitingSegment",
      "yieldRequirementWakePendingUnderLease",
      "handoffMergedAskCarrier",
      "resolveLegacyDedicatedPendingUnderLease",
      "applyRequirementLeaseToDedicatedPending",
    ];
    for (const file of sources) {
      const text = readFileSync(file, "utf8");
      for (const symbol of forbidden) {
        expect(text.includes(symbol), `${file} 不应再引用 ${symbol}`).toBe(false);
      }
    }
    const contracts = readFileSync("shared/goal/contracts.ts", "utf8");
    for (const field of ["hasEmptySegment", "hasWaitingSegment", "baseText"]) {
      expect(contracts.includes(field), `挂起契约不应再保留 R126 租约专用字段 ${field}`).toBe(false);
    }
  });
});
