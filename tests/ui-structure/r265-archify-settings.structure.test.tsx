import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { SettingsSection } from "@getpaseo/plugin/client/ui";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { DiagnosticsSettingsScreen } from "../../client/settings/diagnostics-settings";

/**
 * R265 结构回归：真实 DiagnosticsSettingsScreen（官方 SettingsSection + SettingsSelect + SettingsSwitch）。
 *  - 新增「Archify 主动配图」设置节位于「诊断」上方，默认 proactive、三项选项文案/值精确；
 *  - 切换 Archify 模式保存携带 keyboardBeacon 与 revision，不丢信标开关；
 *  - 切换 keyboardBeacon 保留非默认 archifyProactiveMode:"off" 与 revision；
 *  - 未 ready 时两个控件禁用且不触发保存；既有 sw-beacon-switch 仍是唯一 SettingsSwitch。
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    border: "rgba(26, 26, 30, 0.063)", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { base: 14, sm: 12, lg: 16 },
} as any;
const compactLayout = { compact: true, platform: "ios" } as any;
const host = { id: "host-r265", label: "Host R265" } as any;

beforeEach(() => {
  resetHarness();
});

const flush = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};

function settingsState(
  values: Record<string, unknown>,
  revision: string,
  saveSpy?: (values: any, revision: string) => Promise<boolean>,
) {
  return {
    status: "ready",
    values: { keyboardBeacon: false, archifyProactiveMode: "proactive", ...values },
    revision,
    saving: false,
    saveError: null,
    save: saveSpy ?? (async () => true),
    reset: async () => true,
    reload: async () => {},
  } as any;
}

async function mountSettings(override?: any) {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  if (override !== undefined) harness.settingsOverride = override;
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(h(DiagnosticsSettingsScreen, { theme, layout: compactLayout, host } as any));
  });
  await act(async () => { await flush(); });
  return renderer;
}

async function unmount(renderer: ReactTestRenderer) {
  await act(async () => { renderer.unmount(); });
}

const selects = (renderer: ReactTestRenderer) => renderer.root.findAll((n: any) => n.type === "SettingsSelect");
const switches = (renderer: ReactTestRenderer) => renderer.root.findAll((n: any) => n.type === "SettingsSwitch");

test("R265-UI-DEFAULT 设置页默认 proactive、三项选项文案/值精确、Archify 节位于诊断上方且仅一个 SettingsSwitch", async () => {
  // 未注入 override：走真实 useSettings(sessionWorkbenchSettings) + schema.parse({}) 默认值。
  const renderer = await mountSettings();
  try {
    const sections = renderer.root.findAll((n: any) => n.type === SettingsSection);
    expect(sections.map((section: any) => section.props.title)).toEqual(["Archify 主动配图", "诊断"]);
    expect(sections[0].props.testID).toBe("sw-archify-section");

    const archifySelects = selects(renderer);
    expect(archifySelects).toHaveLength(1);
    const select = archifySelects[0];
    expect(select.props.testID).toBe("sw-archify-mode-select");
    expect(select.props.label).toBe("调用模式");
    expect(select.props.value).toBe("proactive");
    expect(select.props.disabled).toBe(false);
    expect(typeof select.props.onValueChange).toBe("function");
    expect(select.props.options).toEqual([
      { label: "主动配图（推荐）", value: "proactive" },
      { label: "仅按需生成", value: "on-demand" },
      { label: "关闭注入", value: "off" },
    ]);
    expect(select.props.options).toHaveLength(3);

    const beaconSwitches = switches(renderer);
    expect(beaconSwitches).toHaveLength(1);
    expect(beaconSwitches[0].props.testID).toBe("sw-beacon-switch");
    expect(beaconSwitches[0].props.label).toBe("键盘诊断信标");
    expect(beaconSwitches[0].props.value).toBe(false);
    expect(beaconSwitches[0].props.disabled).toBe(false);
    expect(renderer.root.findAll((n: any) => n.type === "Toggle")).toHaveLength(0);
  } finally {
    await unmount(renderer);
  }
});

test("R265-UI-SAVE-ARCHIFY 切换 Archify 模式保存携带 keyboardBeacon 与 revision", async () => {
  const saved: Array<{ values: any; revision: string }> = [];
  harness.settingsOverride = settingsState(
    { keyboardBeacon: true, archifyProactiveMode: "proactive" },
    "rev-r265-a",
    async (values: any, revision: string) => { saved.push({ values: structuredClone(values), revision }); return true; },
  );
  const renderer = await mountSettings(harness.settingsOverride);
  try {
    const select = selects(renderer)[0];
    expect(select.props.value).toBe("proactive");
    await act(async () => { await select.props.onValueChange("off"); await flush(); });
    expect(saved).toHaveLength(1);
    expect(saved[0].revision).toBe("rev-r265-a");
    expect(saved[0].values).toEqual({ keyboardBeacon: true, archifyProactiveMode: "off" });

    await act(async () => { await select.props.onValueChange("on-demand"); await flush(); });
    expect(saved).toHaveLength(2);
    expect(saved[1].revision).toBe("rev-r265-a");
    expect(saved[1].values).toEqual({ keyboardBeacon: true, archifyProactiveMode: "on-demand" });
  } finally {
    await unmount(renderer);
  }
});

test("R265-UI-SAVE-BEACON 切换 keyboardBeacon 时保留非默认 archifyProactiveMode=off 与 revision", async () => {
  const saved: Array<{ values: any; revision: string }> = [];
  harness.settingsOverride = settingsState(
    { keyboardBeacon: false, archifyProactiveMode: "off" },
    "rev-r265-b",
    async (values: any, revision: string) => { saved.push({ values: structuredClone(values), revision }); return true; },
  );
  const renderer = await mountSettings(harness.settingsOverride);
  try {
    const select = selects(renderer)[0];
    expect(select.props.value).toBe("off");
    const beacon = switches(renderer);
    expect(beacon).toHaveLength(1);
    expect(beacon[0].props.value).toBe(false);
    await act(async () => { await beacon[0].props.onValueChange(true); await flush(); });
    expect(saved).toHaveLength(1);
    expect(saved[0].revision).toBe("rev-r265-b");
    expect(saved[0].values).toEqual({ keyboardBeacon: true, archifyProactiveMode: "off" });
  } finally {
    await unmount(renderer);
  }
});

test("R265-UI-NOT-READY 设置未 ready 时禁用 Archify 模式与信标控件且不触发保存", async () => {
  const saved: any[] = [];
  harness.settingsOverride = {
    status: "loading",
    values: undefined,
    revision: "",
    saving: false,
    saveError: null,
    save: async (values: any, revision: string) => { saved.push({ values, revision }); return true; },
    reset: async () => true,
    reload: async () => {},
  } as any;
  const renderer = await mountSettings(harness.settingsOverride);
  try {
    const select = selects(renderer)[0];
    const beacon = switches(renderer)[0];
    expect(select).toBeTruthy();
    expect(beacon).toBeTruthy();
    expect(select.props.disabled).toBe(true);
    expect(beacon.props.disabled).toBe(true);
    expect(select.props.value).toBe("proactive");
    expect(beacon.props.value).toBe(false);
    await act(async () => {
      await select.props.onValueChange("off");
      await beacon.props.onValueChange(true);
      await flush();
    });
    expect(saved).toHaveLength(0);
  } finally {
    await unmount(renderer);
  }
});
