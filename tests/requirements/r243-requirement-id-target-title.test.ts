import { describe, expect, it } from "vitest";
import type { RequirementItem } from "../../shared/contracts";
import { deriveRequirementLiveSubline } from "../../shared/requirements";

/**
 * R243：「等 Rxxx」副行带被等目标标题（用户 c-156 拍板 both_id_and_title）。
 *  - 单项：`等 R1 · 目标标题`；多项：`等 R1 等 N 项 · 目标标题`（总数固定在长标题之前，尾部省略绝不丢编号/总数）。
 *  - 标题 trim；R174 既有契约 effectiveBlockedBy 先滤掉不在 byId 或已关闭的目标，真实不存在的目标不参与阻塞，
 *    开放 pending 项按常规层显示「待排期」（不在本函数改阻塞语义）。
 *  - 只有已判定开放的阻塞目标 title 为空/纯空白/缺字段，或极端异步下标题解析瞬间 byId 查不到已判定开放目标时，
 *    才防御性回退旧文案 `等 R1` / `等 R1 等 N 项`，绝不输出孤立 `·`。
 */

const item = (patch: Partial<RequirementItem> = {}): RequirementItem => ({
  id: "R1", title: "需求", detail: "", status: "pending", revision: 1, createdAt: 1, updatedAt: 1, ...patch,
});

describe("R243 deriveRequirementLiveSubline：等 Rxxx 副行携带目标标题", () => {
  it("单项开放阻塞：展示「等 R1 · 目标标题」，目标标题前后空白被 trim", () => {
    const target = item({ id: "R1", title: "准备发布材料", status: "in_progress" });
    const blocked = item({ id: "R9", title: "等待发布", status: "pending", blockedBy: [{ id: "R1", evidence: "同发布批次" }] });
    const byId = new Map<string, RequirementItem>([[target.id, target], [blocked.id, blocked]]);
    expect(deriveRequirementLiveSubline({ item: blocked, byId })).toEqual({
      kind: "blocked", icon: "Clock", tone: "muted", text: "等 R1 · 准备发布材料",
    });

    const padded = { ...target, title: "  准备发布材料  " };
    const withPadded = new Map<string, RequirementItem>([[padded.id, padded], [blocked.id, blocked]]);
    expect(deriveRequirementLiveSubline({ item: blocked, byId: withPadded })).toMatchObject({
      kind: "blocked", text: "等 R1 · 准备发布材料",
    });
  });

  it("多项开放阻塞：展示「等 R_first 等 N 项 · 目标标题」，编号与总数位于标题之前，长标题不会吞掉总数", () => {
    const longTitle = "完成跨端全链路真实浏览器回归并核对所有边界条件、门禁日志与发布说明的最终版本后再统一收口";
    const first = item({ id: "R12", title: longTitle, status: "in_progress" });
    const second = item({ id: "R3", title: "另一个前置", status: "waiting" });
    const closed = item({ id: "R4", title: "已关闭依赖", status: "done" });
    const blocked = item({
      id: "R99", title: "多项等待", status: "pending",
      blockedBy: [
        { id: "R12", evidence: "先做" },
        { id: "R4", evidence: "已关闭不算" },
        { id: "R3", evidence: "后做" },
      ],
    });
    const byId = new Map<string, RequirementItem>([[first.id, first], [second.id, second], [closed.id, closed], [blocked.id, blocked]]);
    const subline = deriveRequirementLiveSubline({ item: blocked, byId });
    expect(subline).toEqual({
      kind: "blocked", icon: "Clock", tone: "muted", text: `等 R12 等 2 项 · ${longTitle}`,
    });
    expect(subline!.text.startsWith("等 R12 等 2 项 · ")).toBe(true);
    expect(subline!.text.endsWith(longTitle)).toBe(true);
    // 总数不是尾部 token：即使 UI 单行尾部省略，前缀「等 R12 等 2 项 · 」仍完整保留。
    expect(subline!.text.slice(0, "等 R12 等 2 项 · ".length)).toBe("等 R12 等 2 项 · ");
  });

  it("回退：已判定开放的阻塞目标 title 为空/纯空白/缺字段时单项回退「等 R1」，多项回退「等 R1 等 N 项」，无孤立分隔符", () => {
    for (const emptyTitle of ["", "   ", "\t\n"]) {
      const target = item({ id: "R1", title: emptyTitle, status: "pending" });
      const single = item({ id: "R9", title: "等待", status: "pending", blockedBy: [{ id: "R1", evidence: "x" }] });
      const byId = new Map<string, RequirementItem>([[target.id, target], [single.id, single]]);
      expect(deriveRequirementLiveSubline({ item: single, byId }), `单项空白标题 ${JSON.stringify(emptyTitle)}`).toEqual({
        kind: "blocked", icon: "Clock", tone: "muted", text: "等 R1",
      });

      const second = item({ id: "R2", title: "第二个目标", status: "in_progress" });
      const multi = item({
        id: "R10", title: "多项等待", status: "pending",
        blockedBy: [{ id: "R1", evidence: "x" }, { id: "R2", evidence: "y" }],
      });
      const byIdMulti = new Map<string, RequirementItem>([[target.id, target], [second.id, second], [multi.id, multi]]);
      expect(deriveRequirementLiveSubline({ item: multi, byId: byIdMulti }), `多项首位空白标题 ${JSON.stringify(emptyTitle)}`).toEqual({
        kind: "blocked", icon: "Clock", tone: "muted", text: "等 R1 等 2 项",
      });
    }

    const missingTitleTarget = item({ id: "R1", status: "pending" } as Partial<RequirementItem> as RequirementItem);
    delete (missingTitleTarget as any).title;
    const blocked = item({ id: "R9", title: "等待", status: "pending", blockedBy: [{ id: "R1", evidence: "x" }] });
    expect(deriveRequirementLiveSubline({ item: blocked, byId: new Map([[missingTitleTarget.id, missingTitleTarget]]) })).toEqual({
      kind: "blocked", icon: "Clock", tone: "muted", text: "等 R1",
    });
  });

  it("回退：极端异步下标题解析瞬间 byId 查不到已判定开放的目标（防御性缺失）仍保留「等 R1」/「等 R1 等 N 项」不崩溃，不产生孤立分隔符", () => {
    const first = item({ id: "R1", title: "目标标题", status: "in_progress" });
    const second = item({ id: "R2", title: "第二目标", status: "pending" });
    const single = item({ id: "R9", title: "等待", status: "pending", blockedBy: [{ id: "R1", evidence: "x" }] });
    const singleMap = new Map<string, RequirementItem>([[first.id, first]]);
    const originalGet = singleMap.get.bind(singleMap);
    let lookups = 0;
    singleMap.get = ((key: string) => {
      lookups += 1;
      // 第 1 次是 effectiveBlockedBy 判定开放；第 2 次是标题解析，模拟目标缺失。
      return lookups >= 2 && key === "R1" ? undefined : originalGet(key);
    }) as typeof singleMap.get;
    expect(deriveRequirementLiveSubline({ item: single, byId: singleMap })).toEqual({
      kind: "blocked", icon: "Clock", tone: "muted", text: "等 R1",
    });

    const multi = item({
      id: "R10", title: "多项等待", status: "pending",
      blockedBy: [{ id: "R1", evidence: "x" }, { id: "R2", evidence: "y" }],
    });
    const multiMap = new Map<string, RequirementItem>([[first.id, first], [second.id, second]]);
    const originalMultiGet = multiMap.get.bind(multiMap);
    let multiLookups = 0;
    multiMap.get = ((key: string) => {
      multiLookups += 1;
      // 前 2 次是 effectiveBlockedBy 判定两个阻塞开放；第 3 次标题解析模拟目标缺失。
      return multiLookups >= 3 && key === "R1" ? undefined : originalMultiGet(key);
    }) as typeof multiMap.get;
    expect(deriveRequirementLiveSubline({ item: multi, byId: multiMap })).toEqual({
      kind: "blocked", icon: "Clock", tone: "muted", text: "等 R1 等 2 项",
    });
  });

  it("边界不变（S-01 校准）：R174 effectiveBlockedBy 先滤掉真实不存在/已关闭目标，开放 pending 项按原优先级落回「待排期」；开放目标空标题回退「等 Rxxx」不拼孤立分隔符", () => {
    const closed = item({ id: "R1", title: "已完成目标", status: "done" });
    const waiting = item({ id: "R2", title: "等待目标", status: "waiting", blockedBy: [{ id: "R1", evidence: "旧依赖" }, { id: "R404", evidence: "缺失" }] });
    const byId = new Map<string, RequirementItem>([[closed.id, closed], [waiting.id, waiting]]);
    expect(deriveRequirementLiveSubline({ item: waiting, byId })).toEqual({
      kind: "confirm", icon: "HelpCircle", tone: "warning", text: "等你确认",
    });
    const pending = item({ id: "R3", title: "待排期项", status: "pending", blockedBy: [{ id: "R1", evidence: "旧依赖" }] });
    expect(deriveRequirementLiveSubline({ item: pending, items: [closed, pending] })).toEqual({
      kind: "queued", icon: "Circle", tone: "muted", text: "待排期",
    });
    // 真实不存在的目标（不在 byId）与已关闭目标一样被 effectiveBlockedBy 先滤除：绝不输出「等 R404」/孤立 `·`，按待排期展示。
    const missingTarget = item({ id: "R4", title: "引用不存在依赖", status: "pending", blockedBy: [{ id: "R404", evidence: "陈旧依赖" }] });
    expect(deriveRequirementLiveSubline({ item: missingTarget, byId: new Map([[missingTarget.id, missingTarget]]) })).toEqual({
      kind: "queued", icon: "Circle", tone: "muted", text: "待排期",
    });
    // 对照：目标存在且开放但标题为纯空白时，才进入防御性回退，保留「等 R5」且无孤立 `·`。
    const blankTarget = item({ id: "R5", title: "   ", status: "in_progress" });
    const waitingBlank = item({ id: "R6", title: "等待空标题", status: "pending", blockedBy: [{ id: "R5", evidence: "异步占位" }] });
    const blankSuffix = deriveRequirementLiveSubline({ item: waitingBlank, byId: new Map([[blankTarget.id, blankTarget]]) });
    expect(blankSuffix).toEqual({ kind: "blocked", icon: "Clock", tone: "muted", text: "等 R5" });
    expect(blankSuffix!.text.endsWith("·")).toBe(false);
  });
});
