import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { assistantEntry, createQaHarness, toolEntry, userEntry, validCardInput } from "../qa/helpers";
import { QaCuratedFocusScreen } from "../../client/qa/qa-curated-focus";
import { QA_CONTROL_RPC_NAME, QA_TOPICS_METADATA_KEY } from "../../shared/qa-contract";
import { CHOICES_METADATA_KEY } from "../../shared/choices";
import { clearChoiceDraftsForAgent } from "../../client/choices/draft-store";

vi.mock("react-native", async () => {
  const mod = await import("../../scripts/ui-structure/rn-mock.tsx");
  return { ...mod, Keyboard: undefined, Dimensions: undefined };
});
vi.mock("@getpaseo/plugin/client/ui", async () => await import("../../scripts/ui-structure/ui-doubles.tsx"));
vi.mock("@getpaseo/plugin/client", async () => await import("../../scripts/ui-structure/client-mock.tsx"));
vi.mock("@getpaseo/plugin", async () => await import("../../scripts/ui-structure/sdk-mock.ts"));

/**
 * R195 seq35（B 类高风险回归）：
 * 真实服务端 createQaHarness 同回合连续发出 5 张确认卡并 turn.after 完稿提交后，
 * 真实客户端 QaCuratedFocusScreen 必须完整渲染全部 5 张卡片，无截断、无丢卡。
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    border: "rgba(26, 26, 30, 0.063)", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { base: 14, sm: 12, lg: 16 },
} as any;
const wide = { compact: false, platform: "web" } as any;
const host = { id: "host-seq35", label: "Host seq35" } as any;

beforeEach(() => {
  resetHarness();
  clearChoiceDraftsForAgent("host-seq35", "a1");
});

const textOf = (node: any): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node.children ?? []).map(textOf).join("");
};
const flush = async (rounds = 16) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); };

test("R195 seq35：真实服务端同回合发出 5 张确认卡完稿后，QaCuratedFocusScreen 必须完整渲染全部 5 张卡片且全部可交互", async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const server = await createQaHarness();
  let renderer: ReactTestRenderer | null = null;
  try {
    server.paseo.ensure("a1");
    server.startTurn("a1", "t-five-cards");
    const inputs = Array.from({ length: 5 }, (_, idx) => validCardInput({
      title: `同回合确认卡 #${idx + 1}`,
      items: [
        { id: `opt-${idx + 1}-a`, label: `方案 ${idx + 1}A` },
        { id: `opt-${idx + 1}-b`, label: `方案 ${idx + 1}B` },
      ],
    }));
    const stagedIds: string[] = [];
    for (const input of inputs) {
      const res = await server.requestChoices("a1", input);
      expect(res.ok).toBe(true);
      stagedIds.push(res.cardId);
    }
    expect(stagedIds).toHaveLength(5);

    server.paseo.setTimeline("a1", [
      userEntry("t-five-cards", 1, "请把这五个决定一次性发确认卡给我"),
      assistantEntry("t-five-cards", 2, "已为你整理 5 项独立确认，请逐项勾选。"),
      ...inputs.map((input, idx) => toolEntry("t-five-cards", 3 + idx, input, { callId: `call-5-${idx + 1}` })),
    ]);
    await server.turnAfter("a1", "t-five-cards", { kind: "completed" });

    const meta = server.paseo.metadataOf("a1");
    const choices = meta[CHOICES_METADATA_KEY] as any;
    const qa = meta[QA_TOPICS_METADATA_KEY] as any;
    expect(Object.keys(choices?.cards ?? {})).toHaveLength(5);
    const topicIds = Object.keys(qa?.topics ?? {});
    expect(topicIds.length).toBeGreaterThanOrEqual(1);
    const allAwaitingCardIds = topicIds.flatMap(id => qa.topics[id]?.awaiting?.cardIds ?? []);
    expect(allAwaitingCardIds).toEqual(stagedIds);

    harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata: structuredClone(meta) }] as any;
    harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => await server.callControl(input);

    await act(async () => {
      renderer = create(h(QaCuratedFocusScreen, {
        agentId: "a1", params: { agentId: "a1" }, theme, layout: wide, host,
        navigation: { openAgent: vi.fn(), openWorkspace: () => {} }, openScreen: vi.fn(),
      } as any));
    });
    await act(async () => { await flush(24); });

    const renderedText = textOf(renderer!.toJSON());
    for (let idx = 0; idx < 5; idx += 1) {
      const cardId = stagedIds[idx]!;
      const cardNodes = renderer!.root.findAll((n: any) => n.props?.testID === `qa-focus-choices-${cardId}`);
      expect(cardNodes.length, `第 ${idx + 1} 张卡 ${cardId} 必须在专注页可见`).toBeGreaterThan(0);
      expect(renderedText).toContain(`同回合确认卡 #${idx + 1}`);
      expect(renderedText).toContain(`方案 ${idx + 1}A`);
    }
    const checkboxes = renderer!.root.findAll((n: any) => n.props?.accessibilityRole === "checkbox");
    expect(checkboxes.length, "5 张卡 × 2 个选项 = 10 个可交互 checkbox 全部可见").toBe(10);
  } finally {
    if (renderer) await act(async () => { renderer!.unmount(); });
    await server.dispose();
  }
});
