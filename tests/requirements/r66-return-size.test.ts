import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupFixtureRoots, fixture } from "./helpers";

/**
 * 派单 169（R66）返回体积回归：14 项未完成需求（R46～R65 真实形态：10 项在办、若干停滞/膨胀旧噪声）
 * 仅改动 1 项时，requirement_upsert 只回本次改动条目 + summary/openIds/next/必要提醒（≤3）。
 * 旧实现回显全部 14 项并附带 17 条停滞/膨胀/缺判据提醒；新实现返回字节数须较旧实现减少 80% 以上。
 */

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupFixtureRoots();
});

/** 派单前（0bf1914）在同一夹具上实测的 requirement_upsert 返回 text 字节数（UTF-8）。 */
const LEGACY_14_UPDATE_1_BYTES = 7793;

const ITEMS = [
  { id: "R1", title: "多选卡片脱离续跑重构单独发版（R48+R62）", status: "in_progress", size: "small", remaining: "只差发版与实测", doneWhen: "v0.3.2 实测通过", staleTurns: 2, revision: 4, detail: "卡片独立发版", latestNote: "已合并待发" },
  { id: "R2", title: "目标续跑重构：状态机、停顿重试与单轨化（R57 等）", status: "in_progress", size: "large", remaining: "收敛续跑竞态并补回归", doneWhen: "goals 全量测试与实际续跑通过", staleTurns: 12, revision: 9, detail: "续跑重构正文", latestNote: "进行中" },
  { id: "R3", title: "需求清单按剩余工作量排序与依赖依据（R66）", status: "pending", size: "large", remaining: "实现排序、依赖与面板", doneWhen: "v0.3.2 发布并实测", staleTurns: 0, revision: 7, detail: "需求正文".repeat(220), latestNote: "等待立项" },
  { id: "R4", title: "灵动岛改用官方会话状态判定（R64）", status: "in_progress", size: "medium", remaining: "补全官方桶映射与断开恢复", doneWhen: "各状态桶测试通过", staleTurns: 9, revision: 5, detail: "灵动岛正文", latestNote: "排查中" },
  { id: "R5", title: "目标模式状态机重写（R52+R55）", status: "in_progress", size: "large", remaining: "完成切号恢复与等待检查", doneWhen: "状态机回归全绿", staleTurns: 15, revision: 8, detail: "状态机正文", latestNote: "持续施工" },
  { id: "R6", title: "目标续跑停滞重试与缓冲窗口", status: "in_progress", size: "large", remaining: "验证重试上限", doneWhen: "", staleTurns: 11, revision: 5, detail: "重试正文", latestNote: "待补判据" },
  { id: "R7", title: "侧边栏会话状态与已读未读一致", status: "in_progress", size: "medium", remaining: "核对官方快照字段", doneWhen: "侧边栏实测一致", staleTurns: 6, revision: 3, detail: "侧边栏正文", latestNote: "核对中" },
  { id: "R8", title: "同步 Paseo 0.22.3 门禁母版与依赖锁定", status: "in_progress", size: "small", remaining: "等待下次发版同步", doneWhen: "v0.3.2 门禁通过", staleTurns: 4, revision: 3, detail: "门禁正文", latestNote: "已完成主体" },
  { id: "R9", title: "错误与告警文本统一显示漏斗", status: "in_progress", size: "medium", remaining: "收尾面板错误脱敏", doneWhen: "脱敏用例通过", staleTurns: 5, revision: 4, detail: "漏斗正文", latestNote: "推进中" },
  { id: "R10", title: "跨主机派单提示词增加并行与瓶颈规则", status: "in_progress", size: "small", remaining: "等 v0.7.3 发布后补充", doneWhen: "提示词测试通过", staleTurns: 8, revision: 2, detail: "跨主机正文", latestNote: "等待上游" },
  { id: "R11", title: "手机端底抽屉需求面板滚动与静态测高", status: "in_progress", size: "medium", remaining: "补齐移动端实测", doneWhen: "", staleTurns: 3, revision: 6, detail: "移动端正文", latestNote: "待验证" },
  { id: "R12", title: "多会话隔离与并发写入回归", status: "in_progress", size: "small", remaining: "补隔离夹具", doneWhen: "", staleTurns: 7, revision: 4, detail: "并发正文", latestNote: "待补测试" },
  { id: "R13", title: "发版流程与旧版本回收清单", status: "pending", size: "medium", remaining: "整理回收项", doneWhen: "回收清单核对", staleTurns: 0, revision: 2, detail: "回收正文".repeat(230), latestNote: "待整理" },
  { id: "R14", title: "旧需求数据双键兼容与迁移演练", status: "waiting", size: "medium", remaining: "等用户确认演练窗口", doneWhen: "迁移演练通过", staleTurns: 2, revision: 6, detail: "迁移正文", latestNote: "等用户" },
] as const;

describe("R66 返回体积：14 项时改 1 项", () => {
  it("只返回本次改动条目等必要字段；返回字节数较旧实现减少 80% 以上", async () => {
    const f = await fixture("r66-return-size-");
    try {
      f.paseo.seedDoc("agent-a", {
        version: 1, agentId: "agent-a", nextSeq: 15, archivedAt: null, updatedAt: 1700000000000,
        items: ITEMS.map(entry => ({
          ...entry,
          detail: entry.detail,
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
        })),
      });
      const result = await f.callUpsert("agent-a", [{ id: "R1", remaining: "已发版待观测，余回归收尾", changeNote: "发版后更新剩余步骤" }]);
      expect(result.isError).toBeUndefined();
      const bytes = Buffer.byteLength(result.text, "utf8");
      const reduction = 1 - bytes / LEGACY_14_UPDATE_1_BYTES;
      console.log(`[R66-METRIC] return bytes old=${LEGACY_14_UPDATE_1_BYTES} new=${bytes} reduction=${(reduction * 100).toFixed(1)}%`);
      // 新契约：只回改动条目，附 summary/openIds/next/必要提醒。
      expect(result.structuredContent.items).toHaveLength(1);
      expect(result.structuredContent.items[0]).toMatchObject({ id: "R1", remaining: "已发版待观测，余回归收尾" });
      expect(result.structuredContent.summary).toMatchObject({ total: 14, activeTotal: 14, done: 0, cancelled: 0 });
      expect(result.structuredContent.openIds).toHaveLength(14);
      expect(result.structuredContent.next).toEqual({ id: "R1", title: ITEMS[0]!.title, remaining: "已发版待观测，余回归收尾" });
      expect(result.structuredContent.nudges.length).toBeLessThanOrEqual(3);
      // 需求标题本身可能含“停滞”（如“目标续跑停滞重试”）；这里锁定不再出现旧提醒文案。
      expect(result.structuredContent.nudges.some((text: string) => /已停滞|持续膨胀|停滞 \d+ 轮/.test(text))).toBe(false);
      expect(result.structuredContent.nudges.every((text: string) => text.includes("doneWhen"))).toBe(true);
      expect(bytes).toBeLessThanOrEqual(Math.floor(LEGACY_14_UPDATE_1_BYTES * 0.2));
      expect(reduction).toBeGreaterThanOrEqual(0.8);
      // text 与 structuredContent 一致，UTF-8 字节数即实际返回体积。
      expect(Buffer.byteLength(JSON.stringify(result.structuredContent), "utf8")).toBe(bytes);
    } finally { await f.dispose(); }
  });
});
