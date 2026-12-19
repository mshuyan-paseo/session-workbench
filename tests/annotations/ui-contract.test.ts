import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { checkUiContract } from "../../scripts/check-ui-contract.mjs";

/**
 * COMMON-R6 §6 / canonical-v3 (v3-r3) unit coverage for the static host-settings UI contract
 * gate (FAST HINT ONLY: U1/U3/U4/U5a; canonical implementation reused verbatim). v3-r3 extends
 * U1 to SettingsGroup and to literal SettingsCard/Settings* rows inside info/trailing. The U2
 * ancestor heuristic and the U5b component-root rule were removed in v3 — structural
 * correctness is proven by scripts/ui-structure runtime tests in applicable repos; this repo
 * is N/A for G2 (its client code uses no host settings components). Scenarios: ① real source
 * clean; ② U1/U3/U4/U5a violating fixtures caught with exact lines; ③ compliant compositions
 * and the v3 removals produce no static violations; local-module reachability / server-only
 * isolation.
 */

async function makeFixture(t: TestContext, files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "chat-annotations-ui-contract-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  for (const [name, content] of Object.entries(files)) {
    const target = join(dir, name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  return dir;
}

/** 1-based line of the first fixture line containing the marker. */
function lineOf(source: string, marker: string): number {
  const index = source.split("\n").findIndex((line) => line.includes(marker));
  assert.ok(index >= 0, `marker not found in fixture: ${marker}`);
  return index + 1;
}

test("ui-contract: ① real session-workbench client source is U1/U3/U4/U5a clean (v3 fast hint)", () => {
  const result = checkUiContract();
  assert.deepEqual(result.violations, []);
  assert.ok(result.scanned.length >= 3, "client entry graph must include the annotation screens");
  assert.ok(result.scanned.some((file) => file.endsWith("index.client.tsx")));
  assert.ok(result.scanned.some((file) => file.endsWith("annotations.tsx")));
  assert.ok(result.scanned.some((file) => file.endsWith("native.tsx")));
});

test("ui-contract: ② U1 — SettingsSection.trailing is caught with its exact line (presence + literal row)", async (t) => {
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
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  // v3-r3: trailing presence AND literal Settings* rows inside trailing are both U1.
  assert.equal(result.violations.length, 2);
  assert.ok(result.violations.every((v) => v.rule === "U1"));
  assert.deepEqual(
    result.violations.map((v) => v.line),
    [lineOf(source, "trailing="), lineOf(source, "trailing=")],
  );
  assert.ok(result.violations.every((v) => v.file.endsWith("index.client.tsx")));
});

test("ui-contract: ② U1 extension (v3-r3) — SettingsGroup info/trailing with literal cards/rows are caught with exact lines", async (t) => {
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
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  // info containing a literal card+row (1 U1), trailing presence (1 U1), trailing row (1 U1).
  assert.equal(result.violations.length, 3);
  assert.ok(result.violations.every((v) => v.rule === "U1"));
  assert.deepEqual(
    result.violations.map((v) => v.line),
    [lineOf(source, "info="), lineOf(source, "trailing="), lineOf(source, "trailing=")],
  );
});

test("ui-contract: ② U3 — empty and whitespace-only labels are caught with exact lines", async (t) => {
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
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 3);
  assert.ok(result.violations.every((v) => v.rule === "U3"));
  assert.deepEqual(
    result.violations.map((v) => v.line),
    [lineOf(source, 'label=""'), lineOf(source, 'label="   "'), lineOf(source, 'label={" "}')],
  );
});

test("ui-contract: ② U4 — nested SettingsCard is caught at any JSX depth", async (t) => {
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
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  // v3 keeps U4 (same-file JSX nesting). The inner row's position is no longer statically
  // judged (U2 removed); only the nested card is reported.
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0]!.rule, "U4");
  const innerCardLine = source
    .split("\n")
    .map((line, index) => (line.includes("<SettingsCard>") ? index + 1 : 0))
    .filter((line) => line > 0)
    .at(-1)!;
  assert.equal(result.violations[0]!.line, innerCardLine);
});

test("ui-contract: ② U5a — {cond && <>two rows</>} in a SettingsCard child slot is caught with its exact line", async (t) => {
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
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 1);
  const violation = result.violations[0]!;
  assert.equal(violation.rule, "U5");
  assert.equal(violation.line, lineOf(source, "<>"));
  assert.ok(violation.file.endsWith("index.client.tsx"));
  assert.match(violation.message, /Fragment/);
});

test("ui-contract: ② U5a — a .map callback returning <Fragment key> with two rows is caught with its exact line", async (t) => {
  const source = [
    'import { Fragment } from "react";',
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture({ items }: { items: string[] }) {",
    "  return (",
    "    <SettingsCard>",
    "      {items.map((item) => (",
    "        <Fragment key={item}>",
    "          <SettingsRow label={item} />",
    '          <SettingsRow label={`${item} detail`} />',
    "        </Fragment>",
    "      ))}",
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 1);
  const violation = result.violations[0]!;
  assert.equal(violation.rule, "U5");
  assert.equal(violation.line, lineOf(source, "<Fragment key="));
  assert.ok(violation.file.endsWith("index.client.tsx"));
  assert.match(violation.message, /Fragment/);
});

test("ui-contract: v3 scope — the removed U2 heuristic and U5b component-root rule stay statically silent", async (t) => {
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
  const dir = await makeFixture(t, { "index.client.tsx": source });
  // Under v2 this fixture produced U2 (row inside View) + U5b (TwoRows root fragment). v3
  // removed both static rules (runtime G2 covers the harmful call-site-dependent cases), so
  // the fast hint must report nothing here. Pins the v3 contract against accidental re-adds.
  const result = checkUiContract(dir);
  assert.deepEqual(result.violations, []);
});

test("ui-contract: ③ compliant compositions produce no false positives", async (t) => {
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
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  assert.deepEqual(result.violations, []);
});

test("ui-contract: violations reachable through local modules are scanned; server-only files are not", async (t) => {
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
  const dir = await makeFixture(t, {
    "index.client.tsx": 'import { Screen } from "./screen";\nexport default Screen;\n',
    "screen.tsx": screen,
    // A server-only file with the same violation must NOT be scanned by the UI gate.
    "index.server.tsx": screen,
  });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0]!.rule, "U5");
  assert.ok(result.violations[0]!.file.endsWith("screen.tsx"));
  assert.equal(result.violations[0]!.line, lineOf(screen, "<>"));
  assert.ok(!result.scanned.some((file) => file.endsWith("index.server.tsx")));
});