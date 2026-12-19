import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolvePaseoHome } from "../../server/paseo-home";

/** Q-M2：PASEO_HOME 解析补 trim 与开头 `~` 展开（对齐 rws/asc）。 */
describe("resolvePaseoHome", () => {
  it("未设置或空白回退默认 ~/.paseo", () => {
    expect(resolvePaseoHome({})).toBe(join(homedir(), ".paseo"));
    expect(resolvePaseoHome({ PASEO_HOME: "" })).toBe(join(homedir(), ".paseo"));
    expect(resolvePaseoHome({ PASEO_HOME: "   " })).toBe(join(homedir(), ".paseo"));
  });

  it("首尾空白被去除", () => {
    expect(resolvePaseoHome({ PASEO_HOME: "  /data/paseo-home  " })).toBe(resolve("/data/paseo-home"));
  });

  it("`~` 与 `~/…`、`~\\…` 展开为用户主目录", () => {
    expect(resolvePaseoHome({ PASEO_HOME: "~" })).toBe(homedir());
    expect(resolvePaseoHome({ PASEO_HOME: "~/.paseo-custom" })).toBe(resolve(join(homedir(), ".paseo-custom")));
    expect(resolvePaseoHome({ PASEO_HOME: "~\\.paseo-custom" })).toBe(resolve(join(homedir(), ".paseo-custom")));
    expect(resolvePaseoHome({ PASEO_HOME: "  ~/trimmed  " })).toBe(resolve(join(homedir(), "trimmed")));
  });

  it("绝对路径原样解析；相对路径按 cwd 解析", () => {
    expect(resolvePaseoHome({ PASEO_HOME: "/srv/paseo" })).toBe(resolve("/srv/paseo"));
    expect(resolvePaseoHome({ PASEO_HOME: "relative-home" })).toBe(resolve("relative-home"));
  });
});