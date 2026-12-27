import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { Platform } from "react-native";
import { afterEach, expect, test, vi } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { QaImageBar, useQaImages, toHostImages } from "../../client/qa/image-attach";
// @ts-ignore -- 与既有 R166/R167 测试相同：host-theme.mjs 是浏览器/Node 共用的纯 ESM 主题夹具，无独立 .d.ts。
import { lightTheme, darkTheme } from "../host-theme.mjs";

/**
 * R185 第一阶段：缩略图条/手机 HtmlFrame 选择器的结构契约（真实 React + 仓库 RN/宿主替身）。
 * 浏览器真实渲染、iframe 执行与对比度由 tests/r185-qa-image-attach-browser.mjs 另行证明。
 */

const RAW_A = "U0VDUkVUX0lNQUdFX0RBVEFfQQ==";
const RAW_B = "U0VDUkVUX0lNQUdFX0RBVEFfQg==";
const items = [
  { id: "id-a", fileName: "a.png", mimeType: "image/png", data: RAW_A, byteLength: 17, jsonBytes: 70 },
  { id: "id-b", fileName: "b.jpg", mimeType: "image/jpeg", data: RAW_B, byteLength: 17, jsonBytes: 70 },
] as const;

function controller(extra: Record<string, unknown> = {}) {
  return {
    items: [...items],
    notice: null,
    frameToken: "frame_token_test",
    addFiles: vi.fn(async () => ({ addedCount: 0, rejected: [], notice: null })),
    pickFiles: vi.fn(async () => {}),
    remove: vi.fn(),
    clear: vi.fn(),
    acceptFrameMessage: vi.fn(),
    handleFrameError: vi.fn(),
    ...extra,
  } as any;
}

const textOf = (node: any): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node.children ?? []).map(textOf).join("");
};

const flatStyle = (node: any): Record<string, any> => {
  const style = typeof node.props.style === "function" ? node.props.style({ pressed: false }) : node.props.style;
  return Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : (style ?? {});
};

afterEach(() => {
  Platform.OS = "web";
});

test("R185 公开接口只导出 useQaImages / QaImageBar / toHostImages", async () => {
  const mod = await import("../../client/qa/image-attach/index.ts");
  expect(typeof mod.useQaImages).toBe("function");
  expect(typeof mod.QaImageBar).toBe("function");
  expect(typeof mod.toHostImages).toBe("function");
  expect(Object.keys(mod).sort()).toEqual(["QaImageBar", "toHostImages", "useQaImages"]);
});

for (const [label, theme] of [["light", lightTheme], ["dark", darkTheme]] as const) {
  test(`R185 ${label}：缩略图条单行横向 ScrollView、可移除、无障碍标签、仅用宿主主题令牌`, async () => {
    const c = controller();
    const r = await renderStructure(h(QaImageBar, { images: c, theme: theme as any }));
    try {
      const root = r.root;
      const add = root.findAll((n: any) => n.props?.testID === "qa-image-add-button" && typeof n.type === "string")[0];
      expect(add).toBeTruthy();
      expect(add.props.accessibilityLabel).toBe("添加图片");
      expect(add.props.accessibilityRole).toBe("button");
      const addStyle = flatStyle(add);
      // v0.8.12 Plan A：轻量浅色选图入口（surface0 同底色，不再 accent 深色块），热区 >= 40x40。
      expect(addStyle.minWidth).toBeGreaterThanOrEqual(40);
      expect(addStyle.minHeight).toBeGreaterThanOrEqual(40);
      expect(addStyle.backgroundColor).toBe(theme.colors.surface0);
      expect(addStyle.backgroundColor).not.toBe(theme.colors.accent);
      await act(async () => { add.props.onPress(); });
      expect(c.pickFiles).toHaveBeenCalledTimes(1);
      expect(c.pickFiles).toHaveBeenCalledWith();

      const scroll = root.findAll((n: any) => n.props?.testID === "qa-image-thumb-scroll" && typeof n.type === "string")[0];
      expect(scroll).toBeTruthy();
      expect(scroll.props.horizontal).toBe(true);
      expect(scroll.props.showsHorizontalScrollIndicator).not.toBe(true);
      expect(flatStyle(scroll).flexDirection).not.toBe("column");
      expect(JSON.stringify(scroll.props.contentContainerStyle ?? {})).not.toMatch(/wrap/);

      const removeButtons = root.findAll((n: any) => typeof n.type === "string" && typeof n.props?.testID === "string" && n.props.testID.startsWith("qa-image-remove-") && typeof n.props.onPress === "function");
      expect(removeButtons.length).toBeGreaterThanOrEqual(2);
      for (const [index, item] of items.entries()) {
        const button = removeButtons[index]!;
        expect(button.props.accessibilityRole).toBe("button");
        expect(button.props.accessibilityLabel).toBe(`移除图片：${item.fileName}`);
        const style = flatStyle(button);
        expect(style.minWidth ?? style.width).toBeGreaterThanOrEqual(44);
        expect(style.minHeight ?? style.height).toBeGreaterThanOrEqual(44);
        expect(String(button.props.accessibilityLabel).includes(RAW_A)).toBe(false);
        expect(String(button.props.accessibilityLabel).includes(RAW_B)).toBe(false);
        expect(textOf(button).includes(RAW_A)).toBe(false);
        await act(async () => { button.props.onPress(); });
        expect(c.remove).toHaveBeenLastCalledWith(item.id);
      }

      // 所有生产节点上的颜色值必须来自宿主令牌，不允许字面量颜色。
      const allowed = new Set(Object.values(theme.colors).map((value) => String(value).toLowerCase()));
      const walk = (node: any) => {
        if (!node || typeof node !== "object") return;
        if (node.props && typeof node.props === "object") {
          const style = flatStyle(node);
          for (const key of ["color", "backgroundColor", "borderColor"]) {
            if (typeof style[key] === "string") expect(allowed.has(style[key].toLowerCase()), `${key}=${style[key]} 必须来自宿主令牌`).toBe(true);
          }
          if (typeof node.props.accessibilityLabel === "string") {
            expect(node.props.accessibilityLabel.includes(RAW_A)).toBe(false);
            expect(node.props.accessibilityLabel.includes(RAW_B)).toBe(false);
          }
        }
        for (const child of node.children ?? []) walk(child);
      };
      walk(root);
    } finally {
      await unmountStructure(r);
    }
  });
}

test("R185 提示区：超限/损坏/取消中文提示可见，错误使用 statusDanger，文字不泄漏图片原文", async () => {
  for (const [tone, text, expectedColor] of [
    ["error", "图片过大，单张不能超过 2.5 MB", lightTheme.colors.statusDanger],
    ["info", "已取消选择图片", lightTheme.colors.foregroundMuted],
  ] as const) {
    const c = controller({ notice: { text, tone } });
    const r = await renderStructure(h(QaImageBar, { images: c, theme: lightTheme as any }));
    try {
      const notice = r.root.findAll((n: any) => n.props?.testID === "qa-image-notice" && typeof n.type === "string")[0];
      expect(notice).toBeTruthy();
      expect(textOf(notice)).toBe(text);
      expect(notice.props.accessibilityRole).toBe("alert");
      expect(flatStyle(notice).color).toBe(expectedColor);
      expect(JSON.stringify(notice.props).includes(RAW_A)).toBe(false);
    } finally {
      await unmountStructure(r);
    }
  }
});

test("R185 手机端：非 web 平台不渲染桌面按钮，改渲染 40px HtmlFrame 选择器（surface0 底 + foregroundMuted 细线图标）并消费回传消息", async () => {
  Platform.OS = "ios";
  const c = controller({ items: [], notice: null });
  const r = await renderStructure(h(QaImageBar, { images: c, theme: darkTheme as any }));
  try {
    const root = r.root;
    expect(root.findAll((n: any) => n.props?.testID === "qa-image-add-button" && typeof n.type === "string").length).toBe(0);
    const frame = root.findAll((n: any) => n.props?.testID === "qa-image-picker-frame" && typeof n.type === "string")[0];
    expect(frame).toBeTruthy();
    expect(frame.props.height).toBe(40);
    expect(frame.props.autoHeight).toBe(false);
    expect(frame.props.scrollEnabled).toBe(false);
    expect(typeof frame.props.onMessage).toBe("function");
    expect(typeof frame.props.onError).toBe("function");
    expect(typeof frame.props.html).toBe("string");
    expect(frame.props.html).toContain('type="file"');
    expect(frame.props.html).toContain("multiple");
    expect(frame.props.html).toContain("width:40px;height:40px");
    expect(frame.props.html).toContain("width:24px;height:24px");
    expect(frame.props.html).toContain(`background:${darkTheme.colors.surface0}`);
    expect(frame.props.html).toContain(`color:${darkTheme.colors.foregroundMuted}`);
    expect(frame.props.html).not.toContain(`background:${darkTheme.colors.accent}`);
    expect(frame.props.html).not.toContain(darkTheme.colors.accentForeground);
    const pkg = JSON.stringify(frame.props);
    expect(pkg.includes(RAW_A)).toBe(false);
    await act(async () => { frame.props.onMessage({ any: "frame-value" }); });
    expect(c.acceptFrameMessage).toHaveBeenCalledWith({ any: "frame-value" });
    await act(async () => { frame.props.onError({ type: "script", message: "boom" }); });
    expect(c.handleFrameError).toHaveBeenCalledTimes(1);
    // 错误回调不回显宿主/帧的错误原文。
    expect(c.handleFrameError.mock.calls[0]?.length ?? 0).toBe(0);
  } finally {
    await unmountStructure(r);
  }
});

test("R185 无用例依赖 DOM：useQaImages 在 node/web 替身之外可导入，toHostImages 纯转换", () => {
  expect(typeof useQaImages).toBe("function");
  expect(toHostImages(items as any)).toEqual([
    { data: RAW_A, mimeType: "image/png" },
    { data: RAW_B, mimeType: "image/jpeg" },
  ]);
});
