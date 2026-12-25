import { describe, expect, it } from "vitest";
import {
  ASK_WITHOUT_CARD_GUARD_STATE_KEY,
  ASK_WITHOUT_CARD_MAX_DELIVERY_ATTEMPTS,
  ASK_WITHOUT_CARD_MAX_REMEMBERED_KEYS,
  abandonAskGuardPending,
  askGuardKnownKeys,
  claimAskGuardPending,
  markAskGuardDelivered,
  readAskGuardState,
  recordAskGuardAttempt,
  type AskGuardPending,
  type AskGuardState,
} from "../../shared/ask-without-card";

/**
 * R125 r2 M-5/O-1：去重状态从“仅已提醒键”升级为 pending/delivered(/abandoned) 持久状态机。
 * 旧基线 8101ee9 无这些导出/字段 → 本文件红。
 */

const BASE = 1_800_000_000_000;

function pending(patch: Partial<AskGuardPending> = {}): AskGuardPending {
  return {
    dedupeKey: "turn:t1",
    messageId: "session-workbench:ask-without-card-wake:main:digest:n1",
    text: "自检段落",
    at: BASE,
    attempts: 0,
    mode: "standalone",
    deadline: BASE + 600_000,
    ...patch,
  };
}

describe("R125 r2 持久 outbox 状态机（纯函数）", () => {
  it("claim 写入 pending 并进入已知键；markDelivered 原子清除 pending 并只追加一次已送达键", () => {
    let state: AskGuardState = readAskGuardState(undefined);
    expect(state).toEqual({ version: 1, reminded: [] });
    const p = pending();
    state = claimAskGuardPending(state, p);
    expect(state.pending).toEqual(p);
    expect(state.reminded).toEqual([]);
    expect(askGuardKnownKeys(state)).toEqual(["turn:t1"]);

    state = markAskGuardDelivered(state, "turn:t1", BASE + 10);
    expect(state.pending).toBeUndefined();
    expect(state.reminded).toEqual([{ key: "turn:t1", at: BASE + 10 }]);
    expect(askGuardKnownKeys(state)).toEqual(["turn:t1"]);

    // 幂等：重复标记不产生重复键，并刷新到末尾。
    state = claimAskGuardPending({ version: 1, reminded: [{ key: "turn:t0", at: BASE - 10 }] }, p);
    state = markAskGuardDelivered(state, "turn:t1", BASE + 20);
    state = markAskGuardDelivered(state, "turn:t1", BASE + 30);
    expect(state.pending).toBeUndefined();
    expect(state.reminded).toEqual([{ key: "turn:t0", at: BASE - 10 }, { key: "turn:t1", at: BASE + 30 }]);
  });

  it("失败按同一 messageId 累计 attempts/lastAttemptAt；未达上限保留 pending，达上限转 abandoned 不再重发", () => {
    let state = claimAskGuardPending(readAskGuardState(undefined), pending({ deadline: BASE + 600_000 }));
    // claim 不应修改 pending 的 attempts 初值；首次失败从 1 计。
    for (let attempt = 1; attempt < ASK_WITHOUT_CARD_MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      state = recordAskGuardAttempt(state, pending().messageId, BASE + attempt * 1_000);
      expect(state.pending?.attempts, `第 ${attempt} 次失败后仍 pending`).toBe(attempt);
      expect(state.pending?.lastAttemptAt).toBe(BASE + attempt * 1_000);
      expect(state.reminded).toEqual([]);
      expect(state.abandoned ?? []).toEqual([]);
      expect(askGuardKnownKeys(state)).toEqual(["turn:t1"]);
    }
    state = recordAskGuardAttempt(state, pending().messageId, BASE + 900_000);
    expect(state.pending).toBeUndefined();
    expect(state.reminded).toEqual([]);
    expect(state.abandoned).toEqual([{ key: "turn:t1", at: BASE + 900_000 }]);
    expect(askGuardKnownKeys(state)).toEqual(["turn:t1"]);

    // 未知/不匹配的 messageId 不影响现有 pending。
    const still = recordAskGuardAttempt({ version: 1, reminded: [], pending: pending() }, "other-id", BASE + 1);
    expect(still.pending).toEqual(pending());
  });

  it("超过确认窗口（deadline）即使只失败一次也转 abandoned；abandon 显式调用同样有界保留", () => {
    let state = claimAskGuardPending(readAskGuardState(undefined), pending({ deadline: BASE + 100 }));
    state = recordAskGuardAttempt(state, pending().messageId, BASE + 50);
    expect(state.pending?.attempts).toBe(1);
    state = recordAskGuardAttempt(state, pending().messageId, BASE + 101);
    expect(state.pending).toBeUndefined();
    expect(state.abandoned).toEqual([{ key: "turn:t1", at: BASE + 101 }]);

    const explicit = abandonAskGuardPending(claimAskGuardPending(readAskGuardState(undefined), pending()), pending().messageId, BASE + 5);
    expect(explicit.pending).toBeUndefined();
    expect(explicit.abandoned).toEqual([{ key: "turn:t1", at: BASE + 5 }]);
  });

  it("已送达/已放弃键各自最多保留最近 64 条滚动窗口（最旧淘汰），pending 键始终已知", () => {
    expect(ASK_WITHOUT_CARD_MAX_REMEMBERED_KEYS).toBe(64);
    let state: AskGuardState = { version: 1, reminded: [] };
    for (let i = 1; i <= 70; i += 1) state = markAskGuardDelivered(state, `turn:t${i}`, BASE + i);
    expect(state.reminded).toHaveLength(64);
    expect(state.reminded[0]).toEqual({ key: "turn:t7", at: BASE + 7 });
    expect(state.reminded[63]).toEqual({ key: "turn:t70", at: BASE + 70 });
    // 滑出窗口的极旧回合键不再已知（有界存储取舍）。
    expect(askGuardKnownKeys(state)).not.toContain("turn:t6");

    let abandonedState = claimAskGuardPending(readAskGuardState(undefined), pending({ dedupeKey: "turn:pending-key" }));
    for (let i = 1; i <= 70; i += 1) {
      const sid = `standalone-${i}`;
      abandonedState = claimAskGuardPending(abandonedState, pending({ dedupeKey: `turn:a${i}`, messageId: sid }));
      abandonedState = abandonAskGuardPending(abandonedState, sid, BASE + i);
    }
    expect(abandonedState.pending).toBeUndefined();
    expect(abandonedState.abandoned).toHaveLength(64);
    expect(abandonedState.abandoned?.[0]).toEqual({ key: "turn:a7", at: BASE + 7 });
    expect(abandonedState.abandoned?.[63]).toEqual({ key: "turn:a70", at: BASE + 70 });
  });

  it("O-1 去重文档损坏 fail-open 按空历史读取（不崩溃、可自愈覆盖），合法扩展字段完整保留", () => {
    for (const bad of [
      { [ASK_WITHOUT_CARD_GUARD_STATE_KEY]: { version: 2, reminded: [] } },
      { [ASK_WITHOUT_CARD_GUARD_STATE_KEY]: { version: 1, reminded: "oops" } },
      { [ASK_WITHOUT_CARD_GUARD_STATE_KEY]: { version: 1, reminded: [], pending: { dedupeKey: "turn:x" } } },
      { [ASK_WITHOUT_CARD_GUARD_STATE_KEY]: "corrupted" },
      { [ASK_WITHOUT_CARD_GUARD_STATE_KEY]: null },
      null,
    ]) {
      expect(readAskGuardState(bad as any)).toEqual({ version: 1, reminded: [] });
    }

    const raw = {
      version: 1 as const,
      reminded: [{ key: "turn:delivered", at: BASE }],
      abandoned: [{ key: "turn:old-abandoned", at: BASE - 1 }],
      pending: pending({ dedupeKey: "turn:pending", attempts: 2, lastAttemptAt: BASE + 2 }),
    };
    const parsed = readAskGuardState({ [ASK_WITHOUT_CARD_GUARD_STATE_KEY]: raw });
    expect(parsed).toEqual(raw);
    expect(parsed).not.toBe(raw);
    expect(askGuardKnownKeys(parsed)).toEqual(["turn:delivered", "turn:old-abandoned", "turn:pending"]);
  });
});
