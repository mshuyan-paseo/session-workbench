import { describe, expect, it } from "vitest";
import { buildRequirementChecklistPrompt, REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL } from "../../server/requirements/agent-tools";

/**
 * 派单 169（R66）：需求清单工具规范提示词。
 * 新增排序/依赖/拆分/并行/汇报规则，删除被取代的旧句，规范总字数不增加（相对派单前实测基线）。
 */

/**
 * R152：提示词新增 1 句 wakeExempt 用法（总括父需求/等合适时机显式免催派；R189 起用户可见说法由旧文案改为「等合适时机」），
 * 以新增后的实测字符数为新上限继续锁死不膨胀；仅 list 路径未新增内容保持旧上限。
 */
// R204：单仓 area 硬约束/同子会话同批合并/area 改仓 sameArea 等权威口径入规范后的受控新上限（实测即上限，继续防膨胀）。
const LEGACY_BOTH_CHARS = 1373;
const LEGACY_ONLY_UPSERT_CHARS = 1235;
const LEGACY_ONLY_LIST_CHARS = 273;

describe("R66 需求清单工具规范提示词", () => {
  const both = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL])!;

  it("规范总长度不增加（两种工具齐备及裁剪后均不超过派单前字数）", () => {
    const onlyUpsert = buildRequirementChecklistPrompt([REQUIREMENT_UPSERT_TOOL])!;
    const onlyList = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL])!;
    console.log(`[R66-METRIC] prompt chars both=${both.length} onlyUpsert=${onlyUpsert.length} onlyList=${onlyList.length}`);
    expect(both.length).toBeLessThanOrEqual(LEGACY_BOTH_CHARS);
    expect(onlyUpsert.length).toBeLessThanOrEqual(LEGACY_ONLY_UPSERT_CHARS);
    expect(onlyList.length).toBeLessThanOrEqual(LEGACY_ONLY_LIST_CHARS);
  });

  it("立项拆分：拆到能单独上线和验收，doneWhen 写具体版本、不写会变化的“最新版”，标大小与剩余步骤", () => {
    expect(both).toContain("单独上线");
    expect(both).toContain("验收");
    expect(both).toContain("具体版本");
    expect(both).toContain("最新版");
    expect(both).toMatch(/不写[^。；\n]*最新版/);
    expect(both).toContain("size");
    expect(both).toContain("remaining");
    expect(both).toContain("small");
    expect(both).toContain("medium");
    expect(both).toContain("large");
  });

  it("依赖须先查代码：blockedBy 的 evidence 写具体代码位置/接口或同一处代码文件", () => {
    expect(both).toContain("blockedBy");
    expect(both).toContain("evidence");
    expect(both).toContain("先查代码");
    expect(both).toContain("改同一处代码");
  });

  it("状态如实、小需求立即并行、大需求先设计再拆分；R204 取消逐个小需求发版，统一同子会话同批一起开发测试审阅同批发版", () => {
    expect(both).toContain("没动手就是 pending");
    expect(both).toContain("立即并行开始");
    expect(both).toContain("不叠在大需求分支上");
    expect(both).toContain("大需求先定设计再拆分");
    expect(both).not.toContain("同插件并行开发、逐个发版");
    for (const token of [
      "同主会话同仓/同功能多个小需求优先合并进同一子会话",
      "同一 batch",
      "一起开发、测试、审查并同批发版",
      "跨仓并行",
      "原会话已进终审/发版临界不中途加塞",
      "大需求不与紧急小修复混批",
    ]) {
      expect(both, `R204 同批合并口径缺 ${token}`).toContain(token);
    }
    expect(both).toContain("userPriority");
    expect(both).toContain("userPriorityReason");
  });

  it("汇报口径：还剩几项、刚关闭哪项、下一个关闭哪项（next）", () => {
    expect(both).toContain("还剩几项");
    expect(both).toContain("刚关闭哪项");
    expect(both).toContain("下一个关闭哪项");
    expect(both).toContain("next");
  });

  it("被取代的旧句已删除：不再要求陈旧/膨胀提醒，不再按轮数催办", () => {
    expect(both).not.toContain("持续膨胀");
    expect(both).not.toContain("已停滞");
    expect(both).not.toContain("不要持续叠进旧大条");
  });

  it("追加一合并与编批：同一件事/须一起验收合并保留原话要求，同插件近完成时间编同批各自验收关闭，大小悬殊先完成先发，新需求进当前批或紧接下一版，area/batch/sameArea/mergedInto 入规范", () => {
    expect(both).toContain("同一件事或须一起验收→合并成一项");
    expect(both).toContain("保留双方原话与全部要求");
    expect(both).toContain("mergedInto");
    expect(both).toContain("未更新目标detail拒");
    expect(both).toContain("清空mergedInto可拆回原状态");
    expect(both).toContain("area标单仓/可写边界，batch标同次发版");
    for (const token of ["单仓可写边界优先于功能归类", "1 条需求只归属单个仓库/可写边界", "单 area", "严禁跨仓拼串、严禁跨仓合并", "仅同仓/无跨仓冲突可合并", "被并入项只能传id与mergedInto"]) {
      expect(both, `R204 单仓归属口径缺 ${token}`).toContain(token);
    }
    expect(both).toContain("同batch");
    expect(both).toContain("一起开发测试发版，各自验收关闭");
    expect(both).toContain("同时开发，先完成先发");
    expect(both).toContain("进当前批");
    expect(both).toContain("紧接下一版");
    expect(both).toContain("sameArea");
    expect(both).toContain("合并/编批/分开");
    // 裁剪后的规范同样携带合并/编批规则（不是只挂在两工具齐备分支）。
    const onlyUpsert = buildRequirementChecklistPrompt([REQUIREMENT_UPSERT_TOOL])!;
    expect(onlyUpsert).toContain("mergedInto");
    expect(onlyUpsert).toContain("sameArea");
  });

  it("工具裁剪边界保持：仅一种工具时不泄漏另一种工具名", () => {
    const onlyUpsert = buildRequirementChecklistPrompt([REQUIREMENT_UPSERT_TOOL])!;
    const onlyList = buildRequirementChecklistPrompt([REQUIREMENT_LIST_TOOL])!;
    expect(onlyUpsert).not.toContain(REQUIREMENT_LIST_TOOL);
    expect(onlyList).not.toContain(REQUIREMENT_UPSERT_TOOL);
    expect(buildRequirementChecklistPrompt([])).toBeUndefined();
    expect(buildRequirementChecklistPrompt(["unrelated"])).toBeUndefined();
  });
});
