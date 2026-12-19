import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { checkUiContract } from "../../scripts/check-ui-contract.mjs";

/**
 * canonical-v3（v3-r3）静态宿主设置 UI 契约门禁的单测覆盖（FAST HINT ONLY：U1/U3/U4/U5a；
 * 规范实现逐字复用，运行器适配 vitest）。本仓库客户端不使用宿主设置组件，G2 运行时结构检查 N/A。
 * 场景：① 真实源码干净；② U1/U3/U4/U5a 违规夹具按精确行号捕获；③ 合规组合与 v3 移除项无误报；
 * 本地模块可达性 / 服务端文件隔离。
 */

function makeFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "requirement-checklist-ui-contract-"));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  for (const [name, content] of Object.entries(files)) {
    const target = join(dir, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  return dir;
}

/** 1-based line of the first fixture line containing the marker. */
function lineOf(source: string, marker: string): number {
  const index = source.split("\n").findIndex((line) => line.includes(marker));
  expect(index, `marker not found in fixture: ${marker}`).toBeGreaterThanOrEqual(0);
  return index + 1;
}

describe("ui-contract gate (canonical-v3 fast hint)", () => {
  it("① 真实 requirement-checklist 客户端源码 U1/U3/U4/U5a 干净", () => {
    const result = checkUiContract();
    expect(result.violations).toEqual([]);
    expect(result.scanned.length).toBeGreaterThanOrEqual(5);
    expect(result.scanned.some((file) => file.endsWith("index.client.tsx"))).toBe(true);
    expect(result.scanned.some((file) => file.endsWith("requirement-view.ts"))).toBe(true);
    expect(result.scanned.some((file) => file.endsWith("requirement-panel.tsx"))).toBe(true);
    expect(result.scanned.some((file) => file.endsWith("card.tsx"))).toBe(true);
    expect(result.scanned.some((file) => file.endsWith("theme.ts"))).toBe(true);
  });

  it("② U1 — SettingsSection.trailing 按精确行号捕获（存在性 + 字面量行）", () => {
    const source = [
      'import { SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";',
      "export default function Fixture() {",
      "  return (",
      '    <SettingsSection title="t" trailing={<SettingsRow label="action" />}>',
      '      <SettingsCard><SettingsRow label="body" /></SettingsCard>',
      "    </SettingsSection>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    const result = checkUiContract(dir);
    expect(result.violations).toHaveLength(2);
    expect(result.violations.every((v) => v.rule === "U1")).toBe(true);
    expect(result.violations.map((v) => v.line)).toEqual([
      lineOf(source, "trailing="),
      lineOf(source, "trailing="),
    ]);
    expect(result.violations.every((v) => v.file.endsWith("index.client.tsx"))).toBe(true);
  });

  it("② U1 扩展（v3-r3）— SettingsGroup info/trailing 内的字面量卡片/行按精确行号捕获", () => {
    const source = [
      'import { SettingsCard, SettingsGroup, SettingsRow } from "@getpaseo/plugin/client/ui";',
      "export default function Fixture() {",
      "  return (",
      "    <SettingsGroup",
      '      title="g"',
      '      info={<SettingsCard><SettingsRow label="in-info" /></SettingsCard>}',
      '      trailing={<SettingsRow label="in-trailing" />}',
      "    >",
      '      <SettingsCard><SettingsRow label="body" /></SettingsCard>',
      "    </SettingsGroup>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    const result = checkUiContract(dir);
    expect(result.violations).toHaveLength(3);
    expect(result.violations.every((v) => v.rule === "U1")).toBe(true);
    expect(result.violations.map((v) => v.line)).toEqual([
      lineOf(source, "info="),
      lineOf(source, "trailing="),
      lineOf(source, "trailing="),
    ]);
  });

  it("② U3 — 空与纯空白 label 按精确行号捕获", () => {
    const source = [
      'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
      "export default function Fixture() {",
      "  return (",
      "    <SettingsCard>",
      '      <SettingsRow label="" />',
      '      <SettingsRow label="   " />',
      '      <SettingsRow label={" "} />',
      '      <SettingsRow label="ok" />',
      "    </SettingsCard>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    const result = checkUiContract(dir);
    expect(result.violations).toHaveLength(3);
    expect(result.violations.every((v) => v.rule === "U3")).toBe(true);
    expect(result.violations.map((v) => v.line)).toEqual([
      lineOf(source, 'label=""'),
      lineOf(source, 'label="   "'),
      lineOf(source, 'label={" "}'),
    ]);
  });

  it("② U4 — 任意 JSX 深度嵌套 SettingsCard 均被捕获", () => {
    const source = [
      'import { View } from "react-native";',
      'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
      "export default function Fixture() {",
      "  return (",
      "    <SettingsCard>",
      "      <View>",
      "        <SettingsCard>",
      '          <SettingsRow label="inner" />',
      "        </SettingsCard>",
      "      </View>",
      "    </SettingsCard>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    const result = checkUiContract(dir);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]!.rule).toBe("U4");
    const innerCardLine = source
      .split("\n")
      .map((line, index) => (line.includes("<SettingsCard>") ? index + 1 : 0))
      .filter((line) => line > 0)
      .at(-1)!;
    expect(result.violations[0]!.line).toBe(innerCardLine);
  });

  it("② U5a — SettingsCard 子槽中 {cond && <>两行</>} 按精确行号捕获", () => {
    const source = [
      'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
      "export default function Fixture({ cond }: { cond: boolean }) {",
      "  return (",
      "    <SettingsCard>",
      "      {cond && (",
      "        <>",
      '          <SettingsRow label="a" />',
      '          <SettingsRow label="b" />',
      "        </>",
      "      )}",
      "    </SettingsCard>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    const result = checkUiContract(dir);
    expect(result.violations).toHaveLength(1);
    const violation = result.violations[0]!;
    expect(violation.rule).toBe("U5");
    expect(violation.line).toBe(lineOf(source, "<>"));
    expect(violation.file.endsWith("index.client.tsx")).toBe(true);
    expect(violation.message).toMatch(/Fragment/);
  });

  it("② U5a — .map 回调返回带两行的 <Fragment key> 按精确行号捕获", () => {
    const source = [
      'import { Fragment } from "react";',
      'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
      "export default function Fixture({ items }: { items: string[] }) {",
      "  return (",
      "    <SettingsCard>",
      "      {items.map((item) => (",
      "        <Fragment key={item}>",
      '          <SettingsRow label={item} />',
      '          <SettingsRow label={`${item} detail`} />',
      "        </Fragment>",
      "      ))}",
      "    </SettingsCard>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    const result = checkUiContract(dir);
    expect(result.violations).toHaveLength(1);
    const violation = result.violations[0]!;
    expect(violation.rule).toBe("U5");
    expect(violation.line).toBe(lineOf(source, "<Fragment key="));
    expect(violation.file.endsWith("index.client.tsx")).toBe(true);
    expect(violation.message).toMatch(/Fragment/);
  });

  it("v3 范围 — 已移除的 U2 启发式与 U5b 组件根规则保持静态沉默", () => {
    const source = [
      'import { View } from "react-native";',
      'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
      "function TwoRows() {",
      "  return (",
      "    <>",
      '      <SettingsRow label="a" />',
      '      <SettingsRow label="b" />',
      "    </>",
      "  );",
      "}",
      "export default function Fixture() {",
      "  return (",
      "    <SettingsCard>",
      "      <View>",
      '        <SettingsRow label="embedded" />',
      "      </View>",
      "      <TwoRows />",
      "    </SettingsCard>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    expect(checkUiContract(dir).violations).toEqual([]);
  });

  it("③ 合规组合不产生误报", () => {
    const source = [
      'import { Fragment } from "react";',
      'import { Text } from "react-native";',
      'import { Icon, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch, SidebarRow } from "@getpaseo/plugin/client/ui";',
      "function CustomAction() {",
      '  return <SettingsAction label="root action" actionLabel="go" onPress={() => {}} />;',
      "}",
      "function WholeCard() {",
      "  return (",
      "    <SettingsCard>",
      '      <SettingsRow label="card row 1" />',
      '      <SettingsRow label="card row 2" />',
      "    </SettingsCard>",
      "  );",
      "}",
      "export default function Fixture({ cond, items }: { cond: boolean; items: string[] }) {",
      "  return (",
      '    <SettingsSection title="t">',
      "      <SettingsCard>",
      "        <Fragment>",
      '          {cond && <SettingsSwitch label="x" value={cond} onValueChange={() => {}} />}',
      "        </Fragment>",
      '        {cond ? <SettingsRow label="yes" /> : <SettingsRow label="no" />}',
      '        {cond && <SettingsRow label="per-row a" />}',
      '        {cond && <SettingsRow label="per-row b" />}',
      '        {cond && [<SettingsRow key="a" label="keyed a" />, <SettingsRow key="b" label="keyed b" />]}',
      '        {items.map((item) => <SettingsRow key={item} label={item} />)}',
      "        <CustomAction />",
      "      </SettingsCard>",
      "      <WholeCard />",
      '      <SidebarRow icon="Plus" trailing={<Icon name="ChevronRight" />} onPress={() => {}} />',
      "    </SettingsSection>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({ "index.client.tsx": source });
    expect(checkUiContract(dir).violations).toEqual([]);
  });

  it("本地模块可达的违规被扫描；服务端专属文件不被扫描", () => {
    const screen = [
      'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
      "export function Screen({ cond }: { cond: boolean }) {",
      "  return (",
      "    <SettingsCard>",
      "      {cond && (",
      "        <>",
      '          <SettingsRow label="a" />',
      '          <SettingsRow label="b" />',
      "        </>",
      "      )}",
      "    </SettingsCard>",
      "  );",
      "}",
      "",
    ].join("\n");
    const dir = makeFixture({
      "index.client.tsx": 'import { Screen } from "./screen";\nexport default Screen;\n',
      "screen.tsx": screen,
      "index.server.tsx": screen,
    });
    const result = checkUiContract(dir);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]!.rule).toBe("U5");
    expect(result.violations[0]!.file.endsWith("screen.tsx")).toBe(true);
    expect(result.violations[0]!.line).toBe(lineOf(screen, "<>"));
    expect(result.scanned.some((file) => file.endsWith("index.server.tsx"))).toBe(false);
  });
});